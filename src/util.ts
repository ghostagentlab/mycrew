// Small things every part of MyCrew uses.
import type { Moma } from "./moma";
import type { Room } from "./rooms";
import type { Blobs } from "./store";

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  BLOBS: DurableObjectNamespace<Blobs>;
  FILES?: R2Bucket;          // optional: more room for files (see src/store.ts)
  ROOMS: DurableObjectNamespace<Room>;
  MOMA: DurableObjectNamespace<Moma>;
  SETUP_CODE: string;        // secret: opens the set-up page, and is the key MyCrew signs and seals with
  STORAGE_CAP_BYTES?: string; // optional override (tests); see src/store.ts
}

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const MAX_MESSAGE = 500_000; // characters; D1 holds 2 MB per row and a character can take 3 bytes

export const enc = new TextEncoder();
export const hex = (buf: ArrayBuffer | Uint8Array) => [...new Uint8Array(buf as ArrayBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
export const b64url = (s: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(s as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
export const newId = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export const nowIso = () => new Date().toISOString();

// A request that can't be done, with the reason in plain words for the person or agent who asked.
export class Refused extends Error {
  constructor(msg: string, readonly status = 400) { super(msg); }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}
export const bad = (msg: string) => json({ error: msg }, 400);
export const notFound = (msg = "Not found.") => json({ error: msg }, 404);

export async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

// Trimmed string, or null if missing, empty or too long.
export function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s && s.length <= max ? s : null;
}

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const TIME_RE = /^\d{2}:\d{2}$/;

// ---------- Signing and sealing, both from SETUP_CODE (a different key for each use) ----------
export const MIN_CODE = 16;
export const codeOk = (env: Env) => typeof env.SETUP_CODE === "string" && env.SETUP_CODE.trim().length >= MIN_CODE;

export async function sign(env: Env, use: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(`${use}:${env.SETUP_CODE.trim()}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}
export function same(a: string, b: string): boolean {
  const x = enc.encode(a), y = enc.encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

const sealKey = async (env: Env) =>
  crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", enc.encode("seal:" + env.SETUP_CODE.trim())), "AES-GCM", false, ["encrypt", "decrypt"]);
export async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return `${b64url(iv)}.${b64url(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(env), enc.encode(text)))}`;
}
// null = it was sealed with another SETUP_CODE.
export async function unseal(env: Env, sealed: string): Promise<string | null> {
  const [iv, data] = sealed.split(".").map(fromB64url);
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await sealKey(env), data));
  } catch {
    return null;
  }
}

// ---------- Settings ----------
export const DEFAULTS = { workspace: "MyCrew", timezone: "UTC", agent_name: "Moma", agent_rules: "", ai_provider: "", ai_base: "", ai_model: "", ai_key: "", search_key: "" };
export type Settings = typeof DEFAULTS;
export async function settings(env: Env): Promise<Settings> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  return { ...DEFAULTS, ...Object.fromEntries(results.map((r) => [r.key, r.value])) };
}
export const saveSettings = (env: Env, s: Partial<Settings>) =>
  Object.entries(s).map(([k, v]) => env.DB.prepare("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2").bind(k, v));

// ---------- People and names ----------
export type Person = { id: string; name: string; color: string; owner: number; last_seen: string | null; removed_at: string | null };
export const COLORS = ["#4a86b4", "#3a9688", "#b4694a", "#8a9a3f", "#b04f7d", "#5f74c4", "#a8843a", "#4f9a5b"];
export const people = async (env: Env) =>
  (await env.DB.prepare("SELECT id, name, color, owner, last_seen, removed_at FROM people ORDER BY created_at").all<Person>()).results;

export const isPerson = (by: string) => /^u[0-9a-f]+$/.test(by);
export const isBot = (by: string) => by.startsWith("bot:");

// Everyone who can be named, and the words that name them: full name, or first name if only one person has it.
export type Names = { people: Person[]; agent: string; bots: string[]; of: (by: string | null) => string };
export async function names(env: Env): Promise<Names> {
  const [all, s, bots] = await Promise.all([people(env), settings(env),
    env.DB.prepare("SELECT name FROM agents WHERE accepted_at IS NOT NULL").all<{ name: string }>()]);
  const byId = new Map(all.map((p) => [p.id, p.name]));
  return {
    people: all.filter((p) => !p.removed_at), agent: s.agent_name, bots: bots.results.map((b) => b.name),
    of: (by) => by === "moma" ? s.agent_name : by === "system" ? "MyCrew" : byId.get(by ?? "") ?? (by ?? "").replace(/^bot:/, ""),
  };
}

// Who a message is for: the ids behind its @names ("moma", "bot:<name>", or a person's id).
export function mentions(text: string, n: Names): Set<string> {
  const words = new Map<string, string>([["moma", "moma"], [n.agent.toLowerCase(), "moma"]]);
  for (const b of n.bots) words.set(b.toLowerCase(), `bot:${b}`);
  for (const p of n.people) {
    const first = p.name.split(/\s+/)[0].toLowerCase();
    if (!words.has(first) && n.people.filter((q) => q.name.split(/\s+/)[0].toLowerCase() === first).length === 1) words.set(first, p.id);
    words.set(p.name.toLowerCase(), p.id);
  }
  const any = [...words.keys()].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const found = text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_@])@(${any})(?![\\p{L}\\p{N}_])`, "giu"));
  return new Set([...found].map((m) => words.get(m[1].toLowerCase())!));
}

// A name nobody else in the workspace has yet (people, agents and the project manager share one set of @names).
export async function nameFree(env: Env, name: string, except = ""): Promise<boolean> {
  const n = await names(env), low = name.toLowerCase();
  if (["moma", "mycrew", "agent", "bot", "system", "everyone", "all", n.agent.toLowerCase()].includes(low)) return false;
  if (n.people.some((p) => p.id !== except && p.name.toLowerCase() === low)) return false;
  return !(await env.DB.prepare("SELECT 1 FROM agents WHERE lower(name) = ?1").bind(low).first());
}
