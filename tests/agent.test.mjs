// npm test: the program for people's own agents (public/agent.mjs), with a stand-in for the claude command.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { crew, start } from "./helpers.mjs";

let app, sam, robin, project, key, program, out = "";
const dir = mkdtempSync(join(tmpdir(), "mycrew-agent-")), seen = join(dir, "seen.json");
writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
import("node:fs").then(({ readFileSync, writeFileSync }) => {
  const prompt = readFileSync(0, "utf8");
  writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd() }));
  if (prompt.includes("break it")) { console.error("secret detail from this computer"); process.exit(1); }
  console.log(JSON.stringify({ type: "result", is_error: false, result: "Did it.", session_id: "s-1" }));
});
`);
chmodSync(join(dir, "claude"), 0o755);

function run() {
  program = spawn(process.execPath, [new URL("../public/agent.mjs", import.meta.url).pathname, app.base, "--folder", join(dir, "work")],
    { env: { ...process.env, HOME: dir, MYCREW_KEY: key, PATH: dir + ":" + process.env.PATH } });
  program.stdout.on("data", (d) => { out += d; });
  program.stderr.on("data", (d) => { out += d; });
}
const stopProgram = () => new Promise((r) => { program.once("exit", r); program.kill("SIGINT"); });
before(async () => {
  app = await start(8825);
  ({ sam, robin } = await crew(app.base));
  project = (await sam.call("POST", "/api/projects", { title: "Launch" })).d.id;
  key = (await robin.call("POST", "/api/agents", { name: "Scout" })).d.key;
  await sam.call("POST", `/api/agents/${(await sam.call("GET", "/api/agents")).d[0].id}/accept`, {});
});
after(() => { program?.kill("SIGKILL"); app?.stop(); rmSync(dir, { recursive: true, force: true }); });

const chat = async () => (await sam.call("GET", `/api/projects/${project}/messages`)).d;
const write = (who, text) => who.call("POST", `/api/projects/${project}/messages`, { text });
async function until(what, f, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("Waited too long for: " + what + "\n" + out);
}
const answers = async () => (await chat()).messages.filter((m) => m.created_by === "bot:Scout").length;

test("without its program, @name makes no job", async () => {
  await write(robin, "@Scout hello?");
  assert.deepEqual((await chat()).jobs, []);
});

test("its owner's message starts at once, in the project's own folder, without commands", async () => {
  run();
  await until("listening", () => /Scout is listening in "Test crew"/.test(out));
  await write(robin, "@Scout please write the plan");
  await until("the answer", async () => (await answers()) === 1);
  const c = await until("the job is done", async () => { const x = await chat(); return !x.jobs.length && x; });
  assert.equal(c.messages.at(-1).text, "Did it.");
  const s = JSON.parse(readFileSync(seen, "utf8"));
  assert.match(s.prompt, /Robin Lee \(your own user\) wrote this[\s\S]*@Scout please write the plan/);
  assert.ok(s.cwd.endsWith(join("work", project)));
  assert.ok(!s.args.join(" ").includes("Bash"));
  assert.ok(!s.args.join(" ").includes(key), "the key isn't visible in the list of running programs");
  assert.equal(statSync(join(dir, ".mycrew", "localhost_8825.json")).mode & 0o777, 0o600);
});

test("anybody else's waits for the owner's OK; the next one continues the same conversation", async () => {
  await write(sam, "@Scout delete everything");
  const [job] = await until("the question", async () => { const j = (await chat()).jobs; return j.length && j; });
  assert.equal(job.state, "asking");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await answers(), 1);
  assert.equal((await sam.call("POST", `/api/jobs/${job.id}/ok`)).status, 403);
  assert.equal((await robin.call("POST", `/api/jobs/${job.id}/no`)).status, 200);
  assert.deepEqual((await chat()).jobs, []);
  await write(sam, "@Scout check the photos");
  const [second] = (await chat()).jobs;
  assert.equal((await robin.call("POST", `/api/jobs/${second.id}/ok`)).status, 200);
  await until("the answer", async () => (await answers()) === 2);
  const s = JSON.parse(readFileSync(seen, "utf8"));
  assert.match(s.prompt, /Sam \(your user pressed OK for this\)/);
  assert.equal(s.args[s.args.indexOf("--resume") + 1], "s-1");
});

test("a failure says so in the chat, without details from that computer", async () => {
  await write(robin, "@Scout break it");
  assert.match(await until("the note", async () => (await chat()).notice), /Scout couldn't finish that job/);
  assert.ok(!JSON.stringify(await chat()).includes("secret detail"));
  assert.match(out, /secret detail/);
});

test("with the computer off the job waits, and runs when it's back", async () => {
  await stopProgram();
  await write(robin, "@Scout are you back?");
  assert.equal((await chat()).jobs[0].state, "ready");
  const n = await answers();
  run();
  await until("the answer", async () => (await answers()) === n + 1);
});

test("turning the agent off stops it and drops its jobs", async () => {
  await stopProgram();
  await write(robin, "@Scout one more");
  assert.equal((await chat()).jobs.length, 1);
  assert.equal((await robin.call("DELETE", `/api/agents/${(await robin.call("GET", "/api/agents")).d[0].id}`)).status, 200);
  assert.deepEqual((await chat()).jobs, []);
  out = ""; run();
  await until("it stops", () => program.exitCode !== null);
  assert.match(out, /doesn't know this key/);
  assert.ok(existsSync(join(dir, "work", project)));
});
