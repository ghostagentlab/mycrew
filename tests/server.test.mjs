// npm test: the server, against a fresh local copy.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { CODE, crew, Device, start } from "./helpers.mjs";

let app, sam, robin, link, project;
before(async () => { app = await start(8821); });
after(() => app?.stop());
const ids = async (who) => Object.fromEntries((await who.call("GET", "/api/me")).d.people.map((p) => [p.name, p.id]));

test("a new workspace sends people to set-up, and nothing else opens", async () => {
  const x = new Device(app.base);
  const home = await x.call("GET", "/");
  assert.equal(home.status, 302);
  assert.match(home.headers.get("location"), /\/setup$/);
  for (const p of ["/api/me", "/api/projects", "/api/settings", "/api/people", "/api/agents", "/api/files/abc"]) assert.equal((await x.call("GET", p)).status, 401, p);
});

test("a wrong set-up code is refused, and locked out after five tries", async () => {
  const x = new Device(app.base), from = { "CF-Connecting-IP": "203.0.113.9" };
  const tries = [];
  for (let i = 0; i < 7; i++) tries.push((await x.call("POST", "/api/setup/start", { code: "wrong", name: "Eve" }, from)).status);
  assert.equal(tries[0], 401);
  // Locally Cloudflare sets the address itself, so count from the end.
  assert.equal(tries.at(-1), 429);
  app.stop();
  app = await start(8821);   // a clean start for the rest
});

test("set-up, then an invite, each with a passkey", async () => {
  ({ sam, robin, link } = await crew(app.base));
  const me = (await sam.call("GET", "/api/me")).d;
  assert.equal(me.owner, true);
  assert.equal(me.workspace, "Test crew");
  assert.deepEqual(me.people.map((p) => p.name), ["Sam", "Robin Lee"]);
  assert.notEqual(me.people[0].color, me.people[1].color);
  assert.equal((await robin.call("GET", "/api/me")).d.owner, false);
});

test("a used invite, a made-up invite and a second set-up are refused", async () => {
  const x = new Device(app.base);
  assert.equal((await x.enter("join", { token: link.split("#")[1], name: "Eve" })).status, 403);
  assert.equal((await x.enter("join", { token: "nope", name: "Eve" })).status, 403);
  assert.equal((await x.call("POST", "/api/setup/start", { code: "nope", name: "Eve" })).status, 401);
  assert.equal((await ids(sam)).Eve, undefined);
});

test("names must be new", async () => {
  const token = (await sam.call("POST", "/api/people")).d.link.split("#")[1], x = new Device(app.base);
  for (const name of ["sam", "Moma", "robin lee", "", "<b>x</b>"]) assert.equal((await x.enter("join", { token, name })).status, 400, name);
  assert.equal((await x.enter("join", { token, name: "Kim" })).status, 200);
});

test("signing in again works; another phone's answer doesn't", async () => {
  assert.equal((await robin.call("POST", "/api/logout")).status, 200);
  assert.equal((await robin.call("GET", "/api/me")).status, 401);
  assert.equal((await robin.signIn()).status, 200);
  assert.equal((await robin.call("GET", "/api/me")).status, 200);
  const fake = new Device(app.base);
  fake.make({ challenge: "x" });
  fake.id = robin.id;      // Robin's passkey name, somebody else's key
  assert.equal((await fake.signIn()).status, 401);
});

test("only the owner can invite, remove people and open settings", async () => {
  const p = await ids(sam);
  assert.equal((await robin.call("POST", "/api/people")).status, 403);
  assert.equal((await robin.call("DELETE", `/api/people/${p.Sam}`)).status, 403);
  assert.equal((await robin.call("GET", "/api/settings")).status, 403);
  assert.equal((await robin.call("PATCH", "/api/settings", { workspace: "Mine" })).status, 403);
  assert.equal((await sam.call("DELETE", `/api/people/${p.Sam}`)).status, 400);
});

test("projects and chat", async () => {
  project = (await sam.call("POST", "/api/projects", { title: "Launch", description: "The launch", rules: "Be brief." })).d.id;
  assert.match(project, /^p[0-9a-f]{10}$/);
  assert.equal((await robin.call("POST", `/api/projects/${project}/messages`, { text: "Hello <b>Sam</b>" })).status, 200);
  const c = (await sam.call("GET", `/api/projects/${project}/messages`)).d;
  assert.equal(c.messages.at(-1).text, "Hello <b>Sam</b>");
  assert.equal(c.messages.at(-1).created_by, (await ids(sam))["Robin Lee"]);
  assert.equal((await sam.call("GET", "/api/projects/p0000000000/messages")).status, 404);
  assert.equal((await sam.call("POST", `/api/projects/${project}/messages`, { text: " " })).status, 400);
  const md = await sam.call("GET", `/api/projects/${project}/chat.md`);
  assert.match(md.d, /\*\*Robin Lee\*\*/);
});

test("files: upload, old versions, flag, delete", async () => {
  const put = (text) => robin.call("PUT", `/api/projects/${project}/files`, new TextEncoder().encode(text), { "X-File-Name": encodeURIComponent("plän.txt") });
  const f = (await put("one")).d;
  assert.equal(f.name, "plän.txt");
  const got = await sam.call("GET", `/api/files/${f.id}`);
  assert.equal(String(got.d), "one");
  assert.match(got.headers.get("content-disposition"), /^attachment/);
  assert.equal((await sam.call("POST", `/api/files/${f.id}/flag`, { flagged: true })).status, 200);
  assert.equal((await sam.call("GET", `/api/projects/${project}/files`)).d[0].flagged_by, (await ids(sam)).Sam);
  assert.equal((await sam.call("POST", `/api/projects/${project}/messages`, { text: "", files: [f.id] })).status, 200);
  assert.equal((await sam.call("DELETE", `/api/files/${f.id}`)).status, 200);
  assert.equal((await sam.call("GET", `/api/projects/${project}/messages`)).d.messages.at(-1).files[0].gone, 1);
});

test("big files come back whole, and sound and video can be played from the middle", async () => {
  const big = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => (i * 7 + (i >> 12)) & 255);
  const f = (await sam.call("PUT", `/api/projects/${project}/files`, big, { "X-File-Name": "song.mp3" })).d;
  const get = (path, range) => fetch(app.base + path, { headers: { cookie: Object.entries(sam.cookies).map(([k, v]) => `${k}=${v}`).join("; "), ...(range ? { range } : {}) } });
  const same = (a, from, to) => Buffer.from(a).equals(Buffer.from(big.slice(from, to)));
  assert.ok(same(await (await get(`/api/files/${f.id}`)).arrayBuffer(), 0, big.length));
  const mid = await get(`/api/files/${f.id}/play`, "bytes=1048570-1048589");
  assert.equal(mid.status, 206);
  assert.equal(mid.headers.get("content-range"), `bytes 1048570-1048589/${big.length}`);
  assert.ok(same(await mid.arrayBuffer(), 1048570, 1048590));
  const end = await get(`/api/files/${f.id}/play`, "bytes=-100");
  assert.ok(same(await end.arrayBuffer(), big.length - 100, big.length));
  assert.equal((await get(`/api/files/${f.id}/play`, `bytes=${big.length}-`)).status, 416);
  assert.equal((await sam.call("DELETE", `/api/files/${f.id}`)).status, 200);
});

test("the Today page", async () => {
  await robin.call("POST", "/api/todos", { text: "Book the room" });
  const t = (await sam.call("GET", "/api/todos")).d[0];
  await sam.call("PATCH", `/api/todos/${t.id}`, { done: true });
  assert.equal((await robin.call("GET", "/api/todos")).d[0].done, 1);
  assert.equal((await sam.call("POST", "/api/events", { title: "Demo", date: "2027-01-05", time: "10:00" })).status, 200);
  assert.equal((await robin.call("GET", "/api/events?from=2027-01-01&to=2027-01-31")).d[0].title, "Demo");
  assert.equal((await sam.call("POST", "/api/events", { title: "Bad", date: "tomorrow" })).status, 400);
});

// ---------- People's own AI agents ----------
let key;
const mcp = async (method, params, k = key) => {
  const r = await fetch(app.base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${k}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, d: await r.json().catch(() => null) };
};
const tool = async (name, args = {}) => { const r = (await mcp("tools/call", { name, arguments: args })).d.result; return { error: !!r.isError, text: r.content[0].text }; };

test("an agent can do nothing until the owner accepts it", async () => {
  const made = (await robin.call("POST", "/api/agents", { name: "Scout" })).d;
  key = made.key;
  assert.equal(made.accepted, false);
  assert.equal((await mcp("tools/list")).status, 403);
  assert.equal((await mcp("tools/list", {}, "x".repeat(48))).status, 401);
  const id = (await sam.call("GET", "/api/agents")).d[0].id;
  assert.equal((await robin.call("POST", `/api/agents/${id}/accept`, {})).status, 403);
  assert.equal((await sam.call("POST", `/api/agents/${id}/accept`, {})).status, 200);
  assert.equal((await mcp("tools/list")).d.result.tools.length, 17);
  assert.match((await mcp("initialize", { protocolVersion: "2025-11-25" })).d.result.instructions, /Sam, Robin Lee, Kim/);
});

test("an agent's key opens nothing but its own door", async () => {
  const r = await fetch(app.base + "/api/projects", { headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 401);
});

test("an agent chats, saves files and changes the fact sheet by people's names", async () => {
  assert.match((await tool("post_message", { project: "Launch", text: "Hi from Scout" })).text, /Posted/);
  assert.equal((await sam.call("GET", `/api/projects/${project}/messages`)).d.messages.at(-1).created_by, "bot:Scout");
  assert.match((await tool("read_chat", { project })).text, /Scout \(AI agent\)/);
  assert.match((await tool("add_file", { project, name: "notes.md", content: "# Notes" })).text, /Saved notes\.md/);
  const read = JSON.parse((await tool("read_fact_sheet", { project })).text);
  assert.deepEqual(read.todos.map((t) => t.person), ["Sam", "Robin Lee", "Kim"]);
  const ok = await tool("update_fact_sheet", { project, version: read.version, facts: "## Date\n5 January", todos: [{ person: "robin lee", items: [{ text: "Send invites", due: "2027-01-02" }] }] });
  assert.equal(ok.error, false, ok.text);
  const sheet = (await sam.call("GET", `/api/projects/${project}/factsheet`)).d.sheet;
  assert.equal(sheet.todos[(await ids(sam))["Robin Lee"]][0].text, "Send invites");
  const stale = await tool("update_fact_sheet", { project, version: read.version, facts: "old" });
  assert.equal(stale.error, true);
  assert.match(stale.text, /changed by Scout/);
  assert.equal((await tool("update_fact_sheet", { project, version: "", todos: [{ person: "Nobody", items: [] }] })).error, true);
});

test("an agent's upload link works once signed, not when changed", async () => {
  const url = (await tool("get_upload_link", { project, name: "a.pdf" })).text.match(/http\S+/)[0];
  assert.equal((await fetch(url, { method: "PUT", body: "pdf" })).status, 200);
  assert.equal((await fetch(url.slice(0, -2) + "xx", { method: "PUT", body: "pdf" })).status, 403);
});

test("an old copy can be put back", async () => {
  const v = JSON.parse((await tool("read_status_box", { project })).text).version;
  const first = (await tool("update_status_box", { project, version: v, text: "First" })).text.match(/now (\S+)/)[1];
  await tool("update_status_box", { project, version: first, text: "Second" });
  const old = (await robin.call("GET", `/api/history?kind=overview&ref=${project}`)).d[0];
  assert.equal(old.content, "First");
  assert.equal((await robin.call("POST", `/api/history/${old.id}/restore`, {})).status, 200);
  assert.equal((await sam.call("GET", `/api/projects/${project}/messages`)).d.overview, "First");
});

test("removing a person signs them out, turns off their agent and keeps their name", async () => {
  const id = (await ids(sam))["Robin Lee"];
  assert.equal((await sam.call("DELETE", `/api/people/${id}`)).status, 200);
  assert.equal((await robin.call("GET", "/api/me")).status, 401);
  assert.equal((await robin.signIn()).status, 401);
  assert.equal((await mcp("tools/list")).status, 401);
  assert.ok((await sam.call("GET", "/api/me")).d.people.find((p) => p.id === id).removed_at);
});

test("someone who lost every device gets back in with a new link", async () => {
  const id = (await ids(sam)).Kim, token = (await sam.call("POST", `/api/people/${id}/link`)).d.link.split("#")[1], phone = new Device(app.base);
  assert.equal((await phone.enter("join", { token })).status, 200);
  assert.equal((await phone.call("GET", "/api/me")).d.id, id);
});

test("the owner gets back in with the set-up code, and the old device is signed out", async () => {
  const phone = new Device(app.base), was = (await ids(sam)).Sam;
  assert.equal((await phone.enter("setup", { code: CODE })).status, 200);
  const me = (await phone.call("GET", "/api/me")).d;
  assert.equal(me.id, was);
  assert.equal(me.owner, true);
  assert.equal((await sam.call("GET", "/api/me")).status, 401);
  assert.equal((await sam.signIn()).status, 401);
});
