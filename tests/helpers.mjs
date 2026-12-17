// Starts a fresh local MyCrew (its own empty database, thrown away afterwards) and pretends to be people with phones.
import { spawn, spawnSync } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CODE = "test-setup-code-not-a-real-one";
const ROOT = new URL("..", import.meta.url).pathname;

export async function start(port, vars = {}) {
  const state = mkdtempSync(join(tmpdir(), "mycrew-test-")), base = `http://localhost:${port}`;
  const m = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } });
  if (m.status) throw new Error(m.stdout + m.stderr);
  const all = { SETUP_CODE: CODE, ...vars };
  const p = spawn("npx", ["wrangler", "dev", "--port", String(port), "--persist-to", state, ...Object.entries(all).flatMap(([k, v]) => ["--var", `${k}:${v}`])],
    { cwd: ROOT, detached: true, env: { ...process.env, CI: "1" } });
  let log = "";
  p.stdout.on("data", (d) => { log += d; });
  p.stderr.on("data", (d) => { log += d; });
  for (let i = 0; ; i++) {
    if (i > 120 || p.exitCode !== null) throw new Error("MyCrew didn't start:\n" + log);
    try { if ((await fetch(base + "/api/setup")).status) break; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  return { base, log: () => log, stop: () => { process.kill(-p.pid, "SIGTERM"); rmSync(state, { recursive: true, force: true }); } };
}

// ---------- A pretend phone ----------
const b64 = (b) => Buffer.from(b).toString("base64url");
const sha = (b) => createHash("sha256").update(b).digest();
function cbor(v) {
  const head = (major, n) => n < 24 ? Buffer.from([major << 5 | n]) : n < 256 ? Buffer.from([major << 5 | 24, n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export class Device {
  constructor(base) { this.base = base; this.origin = new URL(base).origin; this.rp = new URL(base).hostname; this.cookies = {}; }

  async call(method, path, data, headers = {}) {
    const raw = data instanceof Uint8Array || typeof data === "string";
    const r = await fetch(this.base + path, { method, redirect: "manual", body: data === undefined ? undefined : raw ? data : JSON.stringify(data),
      headers: { cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join("; "), ...(data !== undefined && !raw ? { "content-type": "application/json" } : {}), ...headers } });
    for (const c of r.headers.getSetCookie()) { const [k, ...v] = c.split(";")[0].split("="); this.cookies[k] = v.join("="); }
    const text = await r.text();
    let d = text;
    try { d = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, d, headers: r.headers };
  }

  clientData(type, challenge) { return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false })); }

  // Answers "make a passkey" the way a phone does.
  make(options) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), jwk = publicKey.export({ format: "jwk" });
    this.key = privateKey; this.id = randomBytes(16);
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
    const auth = Buffer.concat([sha(this.rp), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 16]), this.id, cose]);
    return { id: b64(this.id), rawId: b64(this.id), type: "public-key", clientExtensionResults: {}, response: {
      clientDataJSON: b64(this.clientData("webauthn.create", options.challenge)), transports: ["internal"],
      attestationObject: b64(cbor(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", auth]]))) } };
  }

  async signIn() {
    const { d } = await this.call("GET", "/api/passkey/login");
    const auth = Buffer.concat([sha(this.rp), Buffer.from([0x05, 0, 0, 0, 0])]), client = this.clientData("webauthn.get", d.options.challenge);
    return this.call("POST", "/api/passkey/login", { response: { id: b64(this.id), rawId: b64(this.id), type: "public-key", clientExtensionResults: {}, response: {
      clientDataJSON: b64(client), authenticatorData: b64(auth), signature: b64(createSign("sha256").update(Buffer.concat([auth, sha(client)])).sign(this.key)) } } });
  }

  // Set-up or invite: the question, the phone's answer, done. Returns the last reply.
  async enter(door, data) {
    const q = await this.call("POST", `/api/${door}/start`, data);
    if (q.status !== 200) return q;
    return this.call("POST", `/api/${door}/finish`, { ...data, response: this.make(q.d), label: "Test phone" });
  }
}

export async function crew(base) {
  const sam = new Device(base), robin = new Device(base);
  const a = await sam.enter("setup", { code: CODE, name: "Sam", workspace: "Test crew", timezone: "Europe/London" });
  if (a.status !== 200) throw new Error("set-up failed: " + JSON.stringify(a.d));
  const link = (await sam.call("POST", "/api/people")).d.link;
  const b = await robin.enter("join", { token: link.split("#")[1], name: "Robin Lee" });
  if (b.status !== 200) throw new Error("joining failed: " + JSON.stringify(b.d));
  return { sam, robin, link };
}
