// "@Scout, can you build this?": jobs for people's own AI agents. A small program (public/agent.mjs) on the agent owner's
// computer keeps a connection open, picks jobs up and runs them there, on the owner's own AI plan. It only dials out.
// A job from the agent's owner is ready at once. Anyone else's waits until the owner says OK, so nobody can make
// things run on another person's computer. Computer off? The job waits.
import { chatNotice } from "./chat";
import { bot, guestByKey, guestMayCall } from "./guests";
import { push, room } from "./rooms";
import { bad, body, json, mentions, names, newId, notFound, nowIso } from "./util";
import type { Env } from "./util";

const STALE_MS = 2 * 60 * 60_000;     // a job taken this long ago and never finished isn't shown as running any more

// Somebody wrote: a job for every agent that is named and has its program set up.
export async function makeJobs(env: Env, project: string, message: number, by: string, text: string): Promise<void> {
  if (!text.includes("@")) return;
  const to = [...mentions(text, await names(env))].filter((x) => x.startsWith("bot:") && x !== by).map((x) => x.slice(4));
  if (!to.length) return;
  const { results } = await env.DB.prepare("SELECT id, name, owner FROM agents WHERE accepted_at IS NOT NULL AND listens = 1 AND name IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(to)).all<{ id: string; name: string; owner: string }>();
  for (const a of results) {
    await env.DB.prepare("INSERT INTO agent_jobs (id, agent_id, project_id, message_id, asked_by, state, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(newId(8), a.id, project, message, by, by === a.owner ? "ready" : "asking", nowIso()).run();
    await nudge(env, a.id);
  }
  if (results.length) await push(env, project);
}
const nudge = async (env: Env, agent: string) => {
  try { await room(env, `agent:${agent}`).fetch("https://room/push", { method: "POST", body: '{"what":"job"}' }); } catch (e) { console.log("nudge failed:", String(e)); }
};

// Jobs that aren't finished, shown under the chat.
export const openJobs = (env: Env, project: string) => env.DB.prepare(
  "SELECT j.id, j.state, j.asked_by, a.name, a.owner, a.live_at, m.text FROM agent_jobs j JOIN agents a ON a.id = j.agent_id JOIN messages m ON m.id = j.message_id " +
    "WHERE j.project_id = ?1 AND (j.state IN ('asking', 'ready') OR (j.state = 'taken' AND j.taken_at > ?2)) ORDER BY j.created_at").bind(project, new Date(Date.now() - STALE_MS).toISOString());

// POST /api/jobs/<id>/ok or /no: the agent's owner decides. Whoever asked can also take it back (no).
export async function jobApi(req: Request, env: Env, me: string, id: string, action?: string): Promise<Response> {
  if (req.method !== "POST" || (action !== "ok" && action !== "no")) return notFound();
  const j = await env.DB.prepare("SELECT j.agent_id, j.project_id, j.asked_by, a.owner FROM agent_jobs j JOIN agents a ON a.id = j.agent_id WHERE j.id = ?1 AND j.state IN ('asking', 'ready')")
    .bind(id).first<{ agent_id: string; project_id: string; asked_by: string; owner: string }>();
  if (!j) return notFound("That job isn't waiting any more.");
  if (me !== j.owner && !(action === "no" && me === j.asked_by)) return json({ error: "Only the agent's owner can decide that." }, 403);
  if (action === "ok") {
    await env.DB.prepare("UPDATE agent_jobs SET state = 'ready' WHERE id = ?1 AND state = 'asking'").bind(id).run();
    await nudge(env, j.agent_id);
  } else await env.DB.prepare("DELETE FROM agent_jobs WHERE id = ?1 AND state IN ('asking', 'ready')").bind(id).run();
  await push(env, j.project_id);
  return json({ ok: true });
}

// The program's own door, with the agent's key: /agent-live (WebSocket), /agent-live/start, /take, /done.
export async function agentLive(req: Request, env: Env, path: string): Promise<Response> {
  const g = await guestByKey(env, req), db = env.DB, what = path.slice("/agent-live".length);
  if (!g) return json({ error: "Bad or switched-off agent key." }, 401);
  if (!g.accepted_at) return json({ error: `${g.name} is waiting for the owner of this workspace to accept it.` }, 403);
  if (!(await guestMayCall(env, g))) return json({ error: "Daily limit reached: try again tomorrow." }, 429);
  if (!what && req.headers.get("Upgrade") === "websocket") return room(env, `agent:${g.id}`).fetch(req);
  if (req.method !== "POST") return notFound();
  await db.prepare("UPDATE agents SET listens = 1, live_at = ?1 WHERE id = ?2").bind(nowIso(), g.id).run();
  if (what === "/start") {      // the program has just started: whatever it was doing was cut off
    await db.prepare("UPDATE agent_jobs SET state = 'ready' WHERE agent_id = ?1 AND state = 'taken'").bind(g.id).run();
    return json({ name: g.name, workspace: (await db.prepare("SELECT value FROM settings WHERE key = 'workspace'").first<{ value: string }>())?.value ?? "MyCrew" });
  }
  if (what === "/take") {
    const j = await db.prepare("UPDATE agent_jobs SET state = 'taken', taken_at = ?1 WHERE id = (SELECT id FROM agent_jobs WHERE agent_id = ?2 AND state = 'ready' ORDER BY created_at LIMIT 1) RETURNING id, project_id, message_id, asked_by")
      .bind(nowIso(), g.id).first<{ id: string; project_id: string; message_id: number; asked_by: string }>();
    if (!j) return json({ job: null });
    const [p, m] = await db.batch<Record<string, string>>([db.prepare("SELECT title FROM projects WHERE id = ?1").bind(j.project_id), db.prepare("SELECT text FROM messages WHERE id = ?1").bind(j.message_id)]);
    await push(env, j.project_id);
    return json({ job: { id: j.id, project: j.project_id, title: p.results[0].title, message: j.message_id, from: (await names(env)).of(j.asked_by), mine: j.asked_by === g.owner, text: m.results[0].text } });
  }
  if (what === "/done") {
    const b = await body(req), j = await db.prepare("DELETE FROM agent_jobs WHERE id = ?1 AND agent_id = ?2 AND state = 'taken' RETURNING project_id").bind(String(b.id ?? ""), g.id).first<{ project_id: string }>();
    if (!j) return bad("No such job.");
    if (b.failed) await chatNotice(env, j.project_id, `${g.name} couldn't finish that job. ${g.name}'s owner can see why in the program on their computer.`);
    else await push(env, j.project_id);
    console.log("job done:", bot(g), b.failed ? "failed" : "ok");
    return json({ ok: true });
  }
  return notFound();
}
