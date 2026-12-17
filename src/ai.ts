// Talking to the AI service. Every service here speaks the same language (OpenAI's chat completions), so there is one
// way of asking. The key is the workspace owner's own.
import { Refused, unseal } from "./util";
import type { Env, Settings } from "./util";

export const PROVIDERS: Record<string, { name: string; base: string }> = {
  openrouter: { name: "OpenRouter", base: "https://openrouter.ai/api/v1" },
  anthropic: { name: "Anthropic", base: "https://api.anthropic.com/v1" },
  openai: { name: "OpenAI", base: "https://api.openai.com/v1" },
  gemini: { name: "Google Gemini", base: "https://generativelanguage.googleapis.com/v1beta/openai" },
  xai: { name: "xAI (Grok)", base: "https://api.x.ai/v1" },
  other: { name: "Another service (OpenAI format)", base: "" },
};

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } } | { type: "file"; file: { filename: string; file_data: string } };
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type Msg = { role: "system" | "user" | "assistant" | "tool"; content: string | Part[] | null; tool_calls?: ToolCall[]; tool_call_id?: string };
export type ToolDef = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type Ai = { base: string; model: string; key: string };

// Why the AI can't answer now. key = the owner must do something; limit and busy pass by themselves.
export class AiError extends Error {
  constructor(readonly why: "key" | "limit" | "busy" | "refused", msg: string, readonly retryMs = 5 * 60_000) { super(msg); }
}

export async function aiFrom(env: Env, s: Settings): Promise<Ai> {
  const key = s.ai_key ? await unseal(env, s.ai_key) : null;
  if (!key) throw new AiError("key", "There's no AI key, or SETUP_CODE was changed since it was saved.");
  return { base: baseOf(s.ai_provider, s.ai_base), model: s.ai_model, key };
}
export function baseOf(provider: string, own: string): string {
  const p = PROVIDERS[provider];
  if (!p) throw new Refused("Pick an AI service.");
  const base = (p.base || own.trim()).replace(/\/+$/, "");
  if (!/^https:\/\/[^\s/]+/.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1):\d+/.test(base)) throw new Refused("The service's address must start with https://");
  return base;
}

async function call(ai: Ai, path: string, init: RequestInit): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(ai.base + path, { ...init, headers: { authorization: `Bearer ${ai.key}`, "content-type": "application/json" } });
  } catch (e) {
    if ((init.signal as AbortSignal | undefined)?.aborted) throw e;
    throw new AiError("busy", `No connection to the AI service (${e}).`);
  }
  if (r.ok) return r;
  const text = await r.text();
  let said = text;
  try { const d = JSON.parse(text), e = (Array.isArray(d) ? d[0] : d).error; said = e?.metadata?.raw || e?.message || text; } catch { /* not JSON */ }
  throw errorFor(r.status, said, Number(r.headers.get("retry-after")));
}
function errorFor(status: number, said: string, retryAfter = 0): AiError {
  const msg = `${status}: ${said.slice(0, 500)}`;
  if ([401, 402, 403].includes(status)) return new AiError("key", msg, 30 * 60_000);
  if (status === 429) return new AiError("limit", msg, retryAfter > 0 ? retryAfter * 1000 : undefined);
  if (status >= 500 || status === 408) return new AiError("busy", msg);
  return new AiError("refused", msg);
}

export async function ask(ai: Ai, messages: Msg[], tools: ToolDef[], signal: AbortSignal): Promise<Msg> {
  const r = await call(ai, "/chat/completions", { method: "POST", signal, body: JSON.stringify({ model: ai.model, messages, ...(tools.length ? { tools } : {}) }) });
  const d = (await r.json()) as { choices?: { message?: Msg; finish_reason?: string }[]; error?: { code?: number; message?: string }; usage?: Record<string, unknown> };
  if (d.error) throw errorFor(Number(d.error.code) || 500, d.error.message ?? "unknown error");   // some services say 200 and then this
  const m = d.choices?.[0]?.message;
  if (!m) throw new AiError("busy", "The AI service sent an empty answer.");
  console.log("ai:", ai.model, JSON.stringify(d.usage ?? {}));
  return { role: "assistant", content: typeof m.content === "string" ? m.content : "", ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) };
}

// The service's own list of models, for the Settings window.
export async function models(ai: Ai): Promise<string[]> {
  const d = (await (await call(ai, "/models", {})).json()) as { data?: { id: string; supported_parameters?: string[] }[] };
  return (d.data ?? []).filter((m) => !m.supported_parameters || m.supported_parameters.includes("tools")).map((m) => m.id.replace(/^models\//, "")).sort();
}

// ---------- Web search ----------
// OpenRouter has it built in, on the same key. With any other service it needs a Tavily key (free for 1,000 searches a month).
export const canSearch = (s: Settings) => s.ai_provider === "openrouter" || !!s.search_key;
export type Found = { title: string; url: string; text: string };
const EXCERPT = 3000;        // characters per result; she can open the page for more

export async function searchWeb(env: Env, s: Settings, query: string): Promise<Found[]> {
  if (s.ai_provider === "openrouter") {
    const ai = await aiFrom(env, s), r = await call(ai, "/chat/completions", { method: "POST", signal: AbortSignal.timeout(60_000), body: JSON.stringify({
      model: ai.model, tools: [{ type: "openrouter:web_search", parameters: { engine: "parallel", max_results: 6 } }],
      messages: [{ role: "user", content: `Search the web once for the text between the lines, then answer with just the word: done\n---\n${query}\n---` }] }) });
    const d = (await r.json()) as { choices?: { message?: { annotations?: { url_citation?: { title?: string; url: string; content?: string } }[] } }[]; usage?: unknown };
    console.log("ai search:", JSON.stringify(d.usage ?? {}));
    const found = (d.choices?.[0]?.message?.annotations ?? []).flatMap((a) => (a.url_citation ? [a.url_citation] : []));
    return found.map((f) => ({ title: f.title ?? f.url, url: f.url, text: (f.content ?? "").trim().slice(0, EXCERPT) }));
  }
  const key = s.search_key ? await unseal(env, s.search_key) : null;
  if (!key) throw new Refused("Web search isn't set up. The owner can add a key in Settings.");
  return tavily(key, query);
}

export async function tavily(key: string, query: string): Promise<Found[]> {
  const r = await fetch("https://api.tavily.com/search", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ query, max_results: 6 }), signal: AbortSignal.timeout(30_000) });
  if ([401, 403].includes(r.status)) throw new Refused("Tavily doesn't accept that search key.");
  if (!r.ok) throw new Refused(`The search service answered ${r.status}` + (r.status === 429 || r.status === 432 ? ": its limit is reached." : "."));
  const d = (await r.json()) as { results?: { title: string; url: string; content: string }[] };
  return (d.results ?? []).map((x) => ({ title: x.title, url: x.url, text: x.content.slice(0, EXCERPT) }));
}
