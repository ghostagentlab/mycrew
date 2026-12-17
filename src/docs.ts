import { IMAGES } from "./files";
import { push } from "./rooms";
import { DATE_RE, DAY, isBot, json, MAX_MESSAGE, names, nowIso, Refused, str, TIME_RE } from "./util";
import type { Env } from "./util";

// ---------- Fact sheet, Status box and the Today page: shared by the page, the AI project manager and people's own agents ----------
// "version" = when the text was last written. Agents must send the one they read, so nobody overwrites
// a change they haven't seen. The replaced text is always kept in history.
export type Doc = "factsheet" | "overview";

export async function readDoc(env: Env, pid: string, kind: Doc): Promise<{ title: string; text: string | null; at: string | null; by: string | null }> {
  const p = await env.DB.prepare(`SELECT title, ${kind} AS text, ${kind}_at AS at, ${kind}_by AS by FROM projects WHERE id = ?1`)
    .bind(pid).first<{ title: string; text: string | null; at: string | null; by: string | null }>();
  if (!p) throw new Refused("No such project.", 404);
  return p;
}

export async function saveDoc(env: Env, pid: string, kind: Doc, text: string, by: string, version: string | null): Promise<string> {
  const now = nowIso(), where = `id = ?1 AND ${kind}_at IS ?2`;
  const [, done] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO history (kind, ref, content, by, at, replaced_by, replaced_at) SELECT '${kind}', id, ${kind}, ${kind}_by, ${kind}_at, ?3, ?4 ` +
      `FROM projects WHERE ${where} AND ${kind} IS NOT NULL AND ${kind} <> ''`).bind(pid, version, by, now),
    env.DB.prepare(`UPDATE projects SET ${kind} = ?3, ${kind}_at = ?4, ${kind}_by = ?5 WHERE ${where}`).bind(pid, version, text, now, by),
  ]);
  if (!done.meta.changes) {
    const d = await readDoc(env, pid, kind);
    throw new Refused(`It was changed by ${(await names(env)).of(d.by)} since you last read it. Read it again, then make your change to that version.`, 409);
  }
  await push(env, pid, kind === "factsheet" ? "factsheet" : "chat");
  return now;
}
const MAX_OVERVIEW = 4000;
export function overviewText(v: unknown): string {
  const text = typeof v === "string" ? v.trim() : "";
  if (text.length > MAX_OVERVIEW) throw new Refused(`The Status box holds up to ${MAX_OVERVIEW} characters; that's ${text.length}. Make it shorter: details go on the fact sheet.`);
  return text;
}

// The fact sheet: each person's to-dos (by person id) and the facts. Agents name people, the database keeps ids.
export type SheetTodo = { text: string; done: boolean; due?: string };
export type Sheet = { todos: Record<string, SheetTodo[]>; facts: string };
export const sheetOf = (text: string | null): Sheet => (text ? JSON.parse(text) : { todos: {}, facts: "" });
export async function sheetForAgent(env: Env, text: string | null) {
  const s = sheetOf(text), n = await names(env);
  return { todos: n.people.map((p) => ({ person: p.name, items: s.todos[p.id] ?? [] })), facts: s.facts };
}
const sheetPictures = (facts: string) => [...facts.matchAll(/^\s*!\[[^\]]*\]\((.+)\)\s*$/gm)].map((m) => m[1].replace(/^file:/, ""));
// What an agent sends -> the new sheet. todos = [{person, items}]: the people named get a new list, the others keep theirs.
export async function sheetText(env: Env, pid: string, b: Record<string, unknown>, current: string | null): Promise<string> {
  const was = sheetOf(current), now: Sheet = { todos: { ...was.todos }, facts: was.facts };
  const todo = (v: unknown) => (Array.isArray(v) ? v : []).map((x: Record<string, unknown>) => {
    if (x?.due && !DATE_RE.test(String(x.due))) throw new Refused(`due must be YYYY-MM-DD, not ${x.due}.`);
    return { text: String(x?.text ?? "").trim(), done: !!x?.done, ...(x?.due ? { due: String(x.due) } : {}) };
  }).filter((x) => x.text);
  if (b.todos === undefined && b.facts === undefined) throw new Refused("Give todos, facts, or both.");
  if (b.todos !== undefined) {
    const n = await names(env);
    for (const t of Array.isArray(b.todos) ? b.todos as Record<string, unknown>[] : []) {
      const who = String(t?.person ?? "").trim().toLowerCase(), p = n.people.find((x) => x.name.toLowerCase() === who);
      if (!p) throw new Refused(`There's nobody called "${t?.person}" here. People: ${n.people.map((x) => x.name).join(", ")}.`);
      now.todos[p.id] = todo(t.items);
    }
  }
  if (typeof b.facts === "string") now.facts = b.facts.trim();
  const facts = now.facts;
  // Only pictures that are new here: one that was deleted from Files since mustn't block other changes.
  const had = new Set(sheetPictures(was.facts));
  const ids = [...new Set(sheetPictures(facts))].filter((i) => !had.has(i));
  if (ids.length) {
    const { results } = await env.DB.prepare("SELECT id, name FROM files WHERE project_id = ?1 AND id IN (SELECT value FROM json_each(?2))")
      .bind(pid, JSON.stringify(ids)).all<{ id: string; name: string }>();
    const good = new Set(results.filter((f) => IMAGES[(f.name.split(".").pop() || "").toLowerCase()]).map((f) => f.id));
    const wrong = ids.filter((i) => !good.has(i));
    if (wrong.length) throw new Refused("Not a picture in this project's Files: " + wrong.join(", "));
  }
  const text = JSON.stringify(now);
  if (text.length > MAX_MESSAGE) throw new Refused(`The fact sheet is too long (up to ${MAX_MESSAGE.toLocaleString("en")} characters).`);
  return text;
}

// The Today page for agents: read, add, change, delete. Every change or delete keeps the old item.
type Todo = { id: number; text: string; done: number; created_by: string; created_at: string; updated_by: string | null; updated_at: string | null };
type Event_ = { id: number; date: string; time: string | null; title: string; created_by: string; created_at: string; updated_by: string | null; updated_at: string | null };
export const TODAY_ACTIONS = ["read_today", "save_todo", "delete_todo", "save_event", "delete_event"];

export async function today(env: Env, by: string, action: string, a: Record<string, unknown>, spend?: (chars: number) => Promise<void>): Promise<unknown> {
  const db = env.DB, now = nowIso();
  if (action === "read_today") {
    const from = String(a.from || new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10)), to = String(a.to || "9999-12-31");
    if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw new Refused("from and to must be YYYY-MM-DD.");
    const todos = (await db.prepare("SELECT id, text, done, created_by, updated_by, updated_at FROM todos ORDER BY done, id").all<Todo>()).results;
    const events = (await db.prepare("SELECT id, date, time, title, created_by, updated_by, updated_at FROM events WHERE date >= ?1 AND date <= ?2 ORDER BY date, time").bind(from, to).all<Event_>()).results;
    const n = await names(env), person = (by: string) => n.of(by) + (isBot(by) ? " (AI agent)" : "");
    const named = <T extends { created_by: string; updated_by: string | null }>(x: T) => ({ ...x, created_by: person(x.created_by), updated_by: x.updated_by && person(x.updated_by) });
    return { todos: todos.map((t) => ({ ...named(t), done: !!t.done })), events: events.map(named), events_from: from };
  }
  const isTodo = action.endsWith("todo"), table = isTodo ? "todos" : "events", kind = isTodo ? "todo" : "event", id = Number(a.id) || 0;
  const old = id ? await db.prepare(`SELECT * FROM ${table} WHERE id = ?1`).bind(id).first<Todo & Event_>() : null;
  if ((id || action.startsWith("delete")) && !old) throw new Refused(`No ${isTodo ? "to-do" : "event"} with that id. See read_today.`, 404);
  const keep = (deleted: number) => db.prepare("INSERT INTO history (kind, ref, content, by, at, replaced_by, replaced_at, deleted) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
    .bind(kind, String(id), JSON.stringify(old), old!.updated_by || old!.created_by, old!.updated_at || old!.created_at, by, now, deleted);
  if (action.startsWith("delete")) {
    await spend?.(JSON.stringify(old).length);
    await db.batch([keep(1), db.prepare(`DELETE FROM ${table} WHERE id = ?1`).bind(id)]);
    return { deleted: id };
  }
  let sets: Record<string, unknown>;
  if (isTodo) {
    const text = a.text === undefined && old ? old.text : str(a.text, 500);
    if (!text) throw new Refused("A to-do needs text (up to 500 characters).");
    sets = { text, done: a.done === undefined ? old?.done ?? 0 : a.done ? 1 : 0 };
  } else {
    const title = a.title === undefined && old ? old.title : str(a.title, 200);
    const date = a.date === undefined && old ? old.date : String(a.date ?? "");
    const time = a.time === undefined ? old?.time ?? null : a.time ? String(a.time) : null;
    if (!title || !DATE_RE.test(date) || (time && !TIME_RE.test(time))) throw new Refused("An event needs a title (up to 200 characters), a date (YYYY-MM-DD) and, if you give one, a time (HH:MM).");
    sets = { title, date, time };
  }
  await spend?.(JSON.stringify(sets).length + (old ? JSON.stringify(old).length : 0));
  const cols = Object.keys(sets), vals = Object.values(sets);
  if (old) {
    await db.batch([keep(0), db.prepare(`UPDATE ${table} SET ${cols.map((c, i) => `${c} = ?${i + 1}`).join(", ")}, updated_by = ?${cols.length + 1}, updated_at = ?${cols.length + 2} WHERE id = ?${cols.length + 3}`)
      .bind(...vals, by, now, id)]);
    return { saved: id };
  }
  const r = await db.prepare(`INSERT INTO ${table} (${cols.join(", ")}, created_by, created_at) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")}, ?${cols.length + 1}, ?${cols.length + 2}) RETURNING id`)
    .bind(...vals, by, now).first<{ id: number }>();
  return { saved: r?.id };
}

// Old copies, for people: GET /api/history?kind=factsheet|overview&ref=<project> or ?kind=today,
// GET /api/history/<id>, POST /api/history/<id>/restore. A restore keeps what it replaces too.
export async function oldCopies(req: Request, env: Env, me: string, id: string | undefined, action: string | undefined): Promise<Response> {
  const db = env.DB;
  if (!id && req.method === "GET") {
    const u = new URL(req.url).searchParams, isToday = u.get("kind") === "today";
    const { results } = await db.prepare(
      "SELECT id, kind, ref, by, at, replaced_by, replaced_at, deleted, CASE WHEN kind = 'factsheet' THEN '' ELSE content END AS content FROM history WHERE " +
        (isToday ? "kind IN ('todo', 'event')" : "kind = ?1 AND ref = ?2") + " ORDER BY id DESC",
    ).bind(...(isToday ? [] : [u.get("kind") || "", u.get("ref") || ""])).all();
    return json(results);
  }
  const h = await db.prepare("SELECT * FROM history WHERE id = ?1").bind(Number(id) || 0)
    .first<{ id: number; kind: string; ref: string; content: string; by: string; at: string }>();
  if (!h) return json({ error: "No such old copy." }, 404);
  if (!action && req.method === "GET") return json(h);
  if (action !== "restore" || req.method !== "POST") return json({ error: "Not found." }, 404);
  if (h.kind === "factsheet" || h.kind === "overview") {
    await saveDoc(env, h.ref, h.kind, h.content, me, (await readDoc(env, h.ref, h.kind)).at);
    return json({ ok: true });
  }
  const table = h.kind === "todo" ? "todos" : "events", o = JSON.parse(h.content) as Record<string, unknown>, now = nowIso();
  const cur = await db.prepare(`SELECT * FROM ${table} WHERE id = ?1`).bind(Number(h.ref)).first<Record<string, unknown>>();
  const row: Record<string, unknown> = { ...o, updated_by: me, updated_at: now }, cols = Object.keys(row);
  await db.batch([
    ...(cur ? [db.prepare("INSERT INTO history (kind, ref, content, by, at, replaced_by, replaced_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(h.kind, h.ref, JSON.stringify(cur), cur.updated_by || cur.created_by, cur.updated_at || cur.created_at, me, now)] : []),
    db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(", ")})`).bind(...Object.values(row)),
  ]);
  return json({ ok: true });
}
