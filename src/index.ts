// MyCrew: one workspace for your people and your AI agents, on your own Cloudflare account.
// This file decides who may reach what; the work is in the other files.
import { currentSession, join, logout, owner, passkeys, peopleAdmin, setup, zoneOk } from "./auth";
import { aiFrom, ask, baseOf, models, PROVIDERS, tavily } from "./ai";
import { chatApi, chatMarkdown, moma } from "./chat";
import { draftApi } from "./drafts";
import { oldCopies, readDoc, sheetOf } from "./docs";
import { fileApi, listFiles, uploadFile, versionApi } from "./files";
import { agentKeys, guestMcp, useFileLink } from "./guests";
import { agentLive, jobApi } from "./jobs";
import { room } from "./rooms";
import { bad, body, DATE_RE, json, nameFree, newId, notFound, nowIso, people, Refused, saveSettings, seal, settings, str, TIME_RE } from "./util";
import type { ToolDef } from "./ai";
import type { Env, Person, Settings } from "./util";

export { Moma } from "./moma";
export { Room } from "./rooms";
export { Blobs } from "./store";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.message }, e.status);
      throw e;
    }
  },
} satisfies ExportedHandler<Env>;

// The only things reachable without signing in: these pages, and the ways to sign in or join.
const OPEN_PAGES = ["/agent.mjs", "/login", "/setup", "/join", "/passkey.js", "/style.css", "/icon.svg"];

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url), path = url.pathname;
  if (OPEN_PAGES.includes(path)) return env.ASSETS.fetch(req);
  if (path === "/api/setup" || path.startsWith("/api/setup/")) return setup(req, env, url);
  if (path === "/api/join" || path.startsWith("/api/join/")) return join(req, env, url);
  if (path === "/api/passkey" || path.startsWith("/api/passkey/")) return passkeys(req, env, url);   // checks the session itself
  // People's own AI agents: their own door, with their own keys.
  if (path === "/mcp") return guestMcp(req, env, url.origin);
  if (path === "/agent-live" || path.startsWith("/agent-live/")) return agentLive(req, env, path);
  if (path.startsWith("/agent-file/")) return useFileLink(req, env, path);

  const session = await currentSession(req, env);
  if (!session) {
    if (path.startsWith("/api/")) return json({ error: "Not signed in." }, 401);
    return Response.redirect(new URL((await owner(env)) ? "/login" : "/setup", url).toString(), 302);
  }
  if (path === "/api/logout" && req.method === "POST") return logout(req, env);
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(req);
  const me = (await env.DB.prepare("UPDATE people SET last_seen = ?1 WHERE id = ?2 RETURNING *").bind(nowIso(), session.person_id).first<Person>())!;
  return api(req, env, me, url);
}

async function api(req: Request, env: Env, me: Person, url: URL): Promise<Response> {
  const m = req.method, [, kind, id, part, ...more] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (more.length) return notFound();
  if (kind === "me" && !id && m === "GET") {
    const s = await settings(env);
    return json({ id: me.id, owner: !!me.owner, people: await people(env), workspace: s.workspace, timezone: s.timezone,
      agent: { name: s.agent_name, on: !!s.ai_key } });
  }
  if (kind === "people") return peopleAdmin(req, env, me, url, id, part);
  if (kind === "agents") return agentKeys(req, env, me, id, part);
  if (kind === "history") return oldCopies(req, env, me.id, id, part);
  if (kind === "files" && id) return fileApi(req, env, me.id, id, part);
  if (kind === "jobs" && id) return jobApi(req, env, me.id, id, part);
  if (kind === "drafts" && id) return draftApi(req, env, id, part);
  if (kind === "versions" && id) return versionApi(req, env, me.id, id, part);
  if (kind === "todos" && !part) return todos(req, env, me.id, id);
  if (kind === "events" && !part) return events(req, env, me.id, url, id);
  if (kind === "settings" && !part) return settingsApi(req, env, me, id);
  if (kind === "projects") return projects(req, env, me.id, id, part);
  return notFound();
}

// Title and description, plus what the AI project manager should know (rules).
function projectFields(b: Record<string, unknown>): [string, string, string] {
  const title = str(b.title, 100), text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (!title) throw new Refused("A title is needed (up to 100 characters).");
  if (text(b.description).length > 2000) throw new Refused("The description can be up to 2,000 characters.");
  if (text(b.rules).length > 20_000) throw new Refused("The rules can be up to 20,000 characters. Put longer material in Files.");
  return [title, text(b.description), text(b.rules)];
}

async function projects(req: Request, env: Env, me: string, id?: string, part?: string): Promise<Response> {
  const db = env.DB, m = req.method;
  if (!id && m === "GET") return json((await db.prepare("SELECT id, title, description, rules, created_by, created_at FROM projects ORDER BY created_at").all()).results);
  if (!id && m === "POST") {
    const pid = "p" + newId(5);
    await db.prepare("INSERT INTO projects (id, title, description, rules, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(pid, ...projectFields(await body(req)), me, nowIso()).run();
    return json({ id: pid });
  }
  const p = await db.prepare("SELECT id FROM projects WHERE id = ?1").bind(id ?? "").first<{ id: string }>();
  if (!p) return notFound("No such project.");
  if (!part && m === "PATCH") {
    await db.prepare("UPDATE projects SET title = ?1, description = ?2, rules = ?3 WHERE id = ?4").bind(...projectFields(await body(req)), p.id).run();
    return json({ ok: true });
  }
  if (part === "messages") return chatApi(req, env, me, p.id);
  if (part === "stop" && m === "POST") {
    await moma(env, p.id).stop(me);
    return json({ ok: true });
  }
  if (part === "files" && m === "GET") return listFiles(env, p.id);
  if (part === "files" && m === "PUT") return uploadFile(req, env, p.id, me);
  if (part === "factsheet" && m === "GET") {
    const d = await readDoc(env, p.id, "factsheet");
    return json({ title: d.title, at: d.at, by: d.by, sheet: sheetOf(d.text) });
  }
  if (part === "chat.md" && m === "GET") {
    const c = await chatMarkdown(env, p.id);
    return new Response(c.text, { headers: {
      "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="chat.md"; filename*=UTF-8''${encodeURIComponent(`Chat - ${c.title}.md`)}`,
    } });
  }
  // WebSocket: told the moment something in this project changes.
  if (part === "live" && m === "GET") return req.headers.get("Upgrade") === "websocket" ? room(env, `project:${p.id}`).fetch(req) : bad("WebSocket only.");
  return notFound();
}

// ---------- The Today page ----------
async function todos(req: Request, env: Env, me: string, id?: string): Promise<Response> {
  const db = env.DB, m = req.method;
  if (!id && m === "GET") return json((await db.prepare("SELECT * FROM todos ORDER BY done, id").all()).results);
  if (!id && m === "POST") {
    const text = str((await body(req)).text, 500);
    if (!text) return bad("Write something first (up to 500 characters).");
    await db.prepare("INSERT INTO todos (text, created_by, created_at) VALUES (?1, ?2, ?3)").bind(text, me, nowIso()).run();
  } else if (id && m === "PATCH") await db.prepare("UPDATE todos SET done = ?1 WHERE id = ?2").bind((await body(req)).done ? 1 : 0, Number(id)).run();
  else if (id && m === "DELETE") await db.prepare("DELETE FROM todos WHERE id = ?1").bind(Number(id)).run();
  else return notFound();
  return json({ ok: true });
}

async function events(req: Request, env: Env, me: string, url: URL, id?: string): Promise<Response> {
  const db = env.DB, m = req.method;
  if (!id && m === "GET") {
    const from = url.searchParams.get("from") || "", to = url.searchParams.get("to") || "";
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) return bad("from/to must be YYYY-MM-DD.");
    return json((await db.prepare("SELECT * FROM events WHERE date >= ?1 AND date <= ?2 ORDER BY date, time IS NOT NULL, time, id").bind(from, to).all()).results);
  }
  if (!id && m === "POST") {
    const b = await body(req), title = str(b.title, 200), date = String(b.date ?? ""), time = b.time ? String(b.time) : null;
    if (!title || !DATE_RE.test(date) || (time && !TIME_RE.test(time))) return bad("An event needs a title (up to 200 characters) and a date.");
    await db.prepare("INSERT INTO events (date, time, title, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(date, time, title, me, nowIso()).run();
  } else if (id && m === "DELETE") await db.prepare("DELETE FROM events WHERE id = ?1").bind(Number(id)).run();
  else return notFound();
  return json({ ok: true });
}

// ---------- Settings (owner only) ----------
async function settingsApi(req: Request, env: Env, me: Person, what?: string): Promise<Response> {
  if (!me.owner) return json({ error: "Only the owner can do this." }, 403);
  const s = await settings(env);
  if (what === "ai") return aiSettings(req, env, s);
  if (what) return notFound();
  if (req.method === "GET") return json({ ...s, ai_key: undefined, search_key: undefined, has_key: !!s.ai_key, has_search: !!s.search_key, providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, name: p.name })) });   // the key itself never leaves the server
  if (req.method !== "PATCH") return notFound();
  const b = await body(req), save: Partial<Settings> = {};
  if (b.workspace !== undefined && !(save.workspace = str(b.workspace, 60) ?? "")) return bad("The workspace needs a name (up to 60 characters).");
  if (b.timezone !== undefined) {
    if (!zoneOk(String(b.timezone))) return bad("I don't know that time zone. It looks like Europe/London.");
    save.timezone = String(b.timezone);
  }
  if (b.agent_name !== undefined && b.agent_name !== s.agent_name) {
    const name = str(b.agent_name, 24);
    if (!name || !/^\p{L}[\p{L}\p{M}\p{N}_-]*$/u.test(name)) return bad("The name must be one word: letters and numbers, up to 24.");
    if (name !== "Moma" && !(await nameFree(env, name))) return bad("Someone here already has that name.");
    save.agent_name = name;
  }
  if (b.agent_rules !== undefined) {
    if (String(b.agent_rules).length > 20_000) return bad("The rules can be up to 20,000 characters.");
    save.agent_rules = String(b.agent_rules).trim();
  }
  await env.DB.batch([env.DB.prepare("SELECT 1"), ...saveSettings(env, save)]);
  return json({ ok: true });
}

// /api/settings/ai: POST {provider, base, key?} = the service's models. PUT {provider, base, key?, model} = try it, then save.
// DELETE = switch the AI project manager off. An empty key means: use the one that's saved (only for the same service).
async function aiSettings(req: Request, env: Env, s: Settings): Promise<Response> {
  if (req.method === "DELETE") {
    await env.DB.batch(saveSettings(env, { ai_key: "", search_key: "" }));
    await env.DB.prepare("UPDATE agent_status SET working = 0, rest_why = NULL, rest_until = NULL").run();
    return json({ ok: true });
  }
  const b = await body(req), provider = String(b.provider ?? ""), base = baseOf(provider, String(b.base ?? ""));
  const typed = str(b.key, 500), sameService = !!s.ai_key && provider === s.ai_provider && base === baseOf(s.ai_provider, s.ai_base);
  if (!typed && !sameService) return bad("Paste your key for this service.");
  const search = str(b.search, 500), key = typed ?? (await aiFrom(env, s)).key, model = str(b.model, 200) ?? "";
  try {
    if (req.method === "POST") return json({ models: await models({ base, key, model }) });
    if (req.method !== "PUT") return notFound();
    if (!model) return bad("Pick a model.");
    const test: ToolDef = { type: "function", function: { name: "ready", description: "Say you're ready.", parameters: { type: "object", properties: {} } } };
    const r = await ask({ base, key, model }, [{ role: "user", content: "Use the ready tool now." }], [test], AbortSignal.timeout(60_000));
    if (search) await tavily(search, "hello");
    if (!r.tool_calls) return bad("That model answers, but it can't use tools, so it can't do this job. Pick another one.");
  } catch (e) {
    if (e instanceof Refused) throw e;
    return bad("The AI service said no. " + (e instanceof Error ? e.message : String(e)));
  }
  await env.DB.batch(saveSettings(env, { ai_provider: provider, ai_base: provider === "other" ? base : "", ai_model: model, ai_key: await seal(env, key), ...(search ? { search_key: await seal(env, search) } : {}) }));
  const { results } = await env.DB.prepare("SELECT project_id FROM agent_status WHERE rest_why IS NOT NULL").all<{ project_id: string }>();
  await Promise.all(results.map((r) => moma(env, r.project_id).retry()));      // anything that waited for a working key
  return json({ ok: true });
}
