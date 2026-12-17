// Project chats: one thread per project.
import { makeJobs, openJobs } from "./jobs";
import { push } from "./rooms";
import { bad, body, isPerson, json, MAX_MESSAGE, mentions, MIN, names, notFound, nowIso, settings } from "./util";
import type { Env } from "./util";

const WORKING_MAX_MS = 20 * MIN; // a "working" note older than this is ignored

// A chat message's text and attached files ([ids] -> stored as [{id, name}]). Returns an error text if something's wrong.
export async function messageParts(env: Env, b: Record<string, unknown>, projectId: string): Promise<{ text: string; files: string | null } | string> {
  const text = typeof b.text === "string" ? b.text.trim() : "";
  if (text.length > MAX_MESSAGE) return `That's too long (up to ${MAX_MESSAGE.toLocaleString("en")} characters).`;
  const ids = Array.isArray(b.files) ? [...new Set(b.files.map(String))] : [];
  if (!text && !ids.length) return "Write something first.";
  if (!ids.length) return { text, files: null };
  const { results } = await env.DB.prepare("SELECT f.id, f.name FROM json_each(?1) j JOIN files f ON f.id = j.value WHERE f.project_id = ?2 ORDER BY j.key")
    .bind(JSON.stringify(ids), projectId).all();
  if (results.length !== ids.length) return "One of those files isn't there any more.";
  return { text, files: JSON.stringify(results) };
}

// SQL for a message's files as they are now; a deleted one is marked gone.
export const MSG_FILES = "(SELECT json_group_array(json_object('id', json_extract(j.value, '$.id'), " +
  "'name', COALESCE(f.name, json_extract(j.value, '$.name')), 'size', f.size, 'gone', f.id IS NULL AND d.id IS NULL, 'making', d.id IS NOT NULL)) " +
  "FROM json_each(messages.files) j LEFT JOIN files f ON f.id = json_extract(j.value, '$.id') LEFT JOIN drafts d ON d.id = json_extract(j.value, '$.id')) AS files";
export const withFiles = (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, files: r.files ? JSON.parse(String(r.files)) : [] }));

export async function addMessage(env: Env, project: string, by: string, text: string, files: string | null = null): Promise<number> {
  const r = await env.DB.prepare("INSERT INTO messages (project_id, text, created_by, created_at, files) VALUES (?1, ?2, ?3, ?4, ?5) RETURNING id")
    .bind(project, text, by, nowIso(), files).first<{ id: number }>();
  await push(env, project);
  return r!.id;
}

// /api/projects/<id>/messages: GET ?after=<message id> (the newest 500 if none), POST {text, files?: [ids]}
export async function chatApi(req: Request, env: Env, me: string, project: string): Promise<Response> {
  const db = env.DB;
  if (req.method === "GET") {
    const after = Number(new URL(req.url).searchParams.get("after")) || 0;
    const [rows, status, box, jobs] = await db.batch<Record<string, unknown>>([
      db.prepare(`SELECT * FROM (SELECT id, text, created_by, created_at, ${MSG_FILES} FROM messages WHERE project_id = ?1 AND id > ?2 ORDER BY id DESC LIMIT 500) ORDER BY id`).bind(project, after),
      db.prepare("SELECT working, updated_at, rest_why, rest_until, notice FROM agent_status WHERE project_id = ?1").bind(project),
      db.prepare("SELECT overview, overview_at, overview_by FROM projects WHERE id = ?1").bind(project),
      openJobs(env, project),
    ]);
    const s = status.results[0];
    return json({
      messages: withFiles(rows.results), ...box.results[0], jobs: jobs.results,
      agent_working: !!s?.working && Date.now() - Date.parse(String(s.updated_at)) < WORKING_MAX_MS,
      agent_rest: s?.rest_why ? { why: s.rest_why, until: s.rest_until } : null, notice: s?.notice ?? null,
    });
  }
  if (req.method === "POST") {
    const msg = await messageParts(env, await body(req), project);
    if (typeof msg === "string") return bad(msg);
    await db.prepare("UPDATE agent_status SET notice = NULL WHERE project_id = ?1").bind(project).run();
    const id = await addMessage(env, project, me, msg.text, msg.files);
    await wakeMoma(env, project, id, me, msg.text);
    await makeJobs(env, project, id, me, msg.text);
    return json({ ok: true, id });
  }
  return notFound();
}

// The whole chat as a Markdown file.
export async function chatMarkdown(env: Env, project: string): Promise<{ title: string; text: string }> {
  const p = await env.DB.prepare("SELECT title FROM projects WHERE id = ?1").bind(project).first<{ title: string }>();
  const { results } = await env.DB.prepare(`SELECT text, created_by, created_at, ${MSG_FILES} FROM messages WHERE project_id = ?1 ORDER BY id`).bind(project).all();
  const n = await names(env), zone = { timeZone: (await settings(env)).timezone };
  const out = [`# ${p!.title}: chat`, "", `Times are in ${zone.timeZone}.`];
  let day = "";
  for (const m of withFiles(results) as { text: string; created_by: string; created_at: string; files: { name: string }[] }[]) {
    const at = new Date(m.created_at), d = at.toLocaleDateString("en-GB", { ...zone, weekday: "long", day: "numeric", month: "long", year: "numeric" });
    if (d !== day) { day = d; out.push("", `## ${d}`); }
    out.push("", `**${n.of(m.created_by)}** ${at.toLocaleTimeString("en-GB", { ...zone, hour: "2-digit", minute: "2-digit" })}`);
    if (m.text) out.push("", m.text);
    if (m.files.length) out.push("", "Files: " + m.files.map((f) => f.name).join(", "));
  }
  return { title: p!.title, text: out.join("\n") + "\n" };
}

// Shown under the project's chat until a person writes something.
export async function chatNotice(env: Env, project: string, text: string): Promise<void> {
  await env.DB.prepare("INSERT INTO agent_status (project_id, working, updated_at, notice) VALUES (?1, 0, ?2, ?3) ON CONFLICT(project_id) DO UPDATE SET notice = ?3")
    .bind(project, nowIso(), text).run();
  await push(env, project);
}

// A line from MyCrew itself in the chat that was used last (e.g. "Sam accepted Scout").
export async function lastChat(env: Env): Promise<string | null> {
  return (await env.DB.prepare("SELECT p.id FROM projects p LEFT JOIN messages m ON m.project_id = p.id GROUP BY p.id ORDER BY MAX(m.id) DESC, p.created_at DESC LIMIT 1")
    .first<{ id: string }>())?.id ?? null;
}
export async function portalNote(env: Env, text: string): Promise<void> {
  const project = await lastChat(env);
  if (project) await addMessage(env, project, "system", text);
}

// Tells the AI project manager that somebody wrote. A person's message without any @name, or with hers, is for her;
// another AI agent's only if it names her.
export const moma = (env: Env, project: string) => env.MOMA.get(env.MOMA.idFromName(project));
export async function wakeMoma(env: Env, project: string, id: number, by: string, text: string): Promise<void> {
  if (!(await settings(env)).ai_key) return;
  const to = mentions(text, await names(env));
  await moma(env, project).message(project, id, by, to.has("moma") || (!to.size && isPerson(by)));
}
