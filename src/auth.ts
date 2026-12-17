// Getting in: first-time set-up, invite links, and signing in with Face ID, fingerprint or a screen lock (passkeys).
// There are no passwords. A passkey only works on the web address it was made for.
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, AuthenticatorTransport, RegistrationResponseJSON } from "@simplewebauthn/server";
import { b64url, body, codeOk, COLORS, DAY, DEFAULTS, enc, fromB64url, json, MIN, MIN_CODE, nameFree, newId, notFound, nowIso, people, randomToken, Refused, same, saveSettings, settings, sha256, sign, str } from "./util";
import type { Env, Person } from "./util";

const COOKIE = "mycrew_session";
const CHALLENGE_COOKIE = "mycrew_passkey";
const SESSION_DAYS = 30;
const CHALLENGE_MS = 5 * MIN;      // how long the phone's Face ID question stays valid
const VERIFIED_MS = 5 * MIN;       // adding or removing a device needs a face or finger this recently
const INVITE_DAYS = 7;
const IP_MAX_FAILS = 5;            // wrong set-up codes per address in 15 minutes
const ALL_MAX_FAILS = 30;          // and from everyone together in 1 hour
const ALGORITHMS = [-7, -257];     // the two every phone, Mac and Windows PC knows

const cookie = (req: Request, name: string) =>
  (req.headers.get("cookie") || "").split(/;\s*/).find((c) => c.startsWith(name + "="))?.slice(name.length + 1) ?? "";

// ---------- Sessions ----------
export type Session = { token_hash: string; person_id: string; passkey_id: string; verified_at: number };
export async function currentSession(req: Request, env: Env): Promise<Session | null> {
  const token = cookie(req, COOKIE);
  if (!token) return null;
  return env.DB.prepare("SELECT token_hash, person_id, passkey_id, verified_at FROM sessions WHERE token_hash = ?1 AND expires > ?2")
    .bind(await sha256(token), Date.now()).first<Session>();
}

// Signs this device in (and its old session out). Returns the statements to run and the cookie to send.
async function newSession(req: Request, env: Env, person: string, passkey: string): Promise<{ run: D1PreparedStatement[]; cookie: string }> {
  const now = Date.now(), token = randomToken(), old = cookie(req, COOKIE);
  return {
    run: [
      env.DB.prepare("INSERT INTO sessions (token_hash, person_id, passkey_id, expires, verified_at) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(await sha256(token), person, passkey, now + SESSION_DAYS * DAY, now),
      env.DB.prepare("DELETE FROM sessions WHERE expires < ?1 OR token_hash = ?2").bind(now, old ? await sha256(old) : ""),
    ],
    cookie: `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`,
  };
}

export async function logout(req: Request, env: Env): Promise<Response> {
  const token = cookie(req, COOKIE);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(await sha256(token)).run();
  return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
}

// ---------- Challenges ----------
// The challenge travels in a signed cookie, so nobody can fill the database without signing in. `use` says what it
// is for, so one made for signing in can't be used to add a device.
async function challengeCookie(env: Env, use: string, challenge: string): Promise<Record<string, string>> {
  const payload = `${use}|${challenge}|${Date.now() + CHALLENGE_MS}`;
  return { "cache-control": "no-store",
    "set-cookie": `${CHALLENGE_COOKIE}=${payload}|${await sign(env, "passkey", payload)}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${CHALLENGE_MS / 1000}` };
}
type Challenge = { use: string; challenge: string; expires: number };
async function readChallenge(req: Request, env: Env, useStart: string): Promise<Challenge> {
  const c = cookie(req, CHALLENGE_COOKIE), cut = c.lastIndexOf("|"), payload = c.slice(0, Math.max(cut, 0));
  const [use, challenge, expires] = payload.split("|");
  if (!same(await sign(env, "passkey", payload), c.slice(cut + 1)) || !use.startsWith(useStart) || Date.now() > Number(expires)) {
    throw new Refused("That took too long. Please try again.");
  }
  return { use, challenge, expires: Number(expires) };
}
// Each challenge works once.
async function useUp(env: Env, c: Challenge): Promise<void> {
  const r = await env.DB.prepare("INSERT OR IGNORE INTO used_challenges (challenge, expires) VALUES (?1, ?2)").bind(c.challenge, c.expires).run();
  if (!r.meta.changes) throw new Refused("That sign-in was already used. Please try again.");
  await env.DB.prepare("DELETE FROM used_challenges WHERE expires < ?1").bind(Date.now()).run();
}

// ---------- Passkeys ----------
type Passkey = { id: string; person_id: string; public_key: string; counter: number; transports: string | null; label: string; created_at: string; last_used: string };
const hints = (p: Passkey) => ({ id: p.id, transports: p.transports ? JSON.parse(p.transports) as AuthenticatorTransport[] : undefined });

// The question a device needs to make a passkey for this person.
async function askNew(env: Env, url: URL, use: string, person: { id: string; name: string }, have: Passkey[] = []): Promise<Response> {
  const options = await generateRegistrationOptions({
    rpName: (await settings(env)).workspace, rpID: url.hostname, userName: person.name, timeout: CHALLENGE_MS, attestationType: "none",
    userID: enc.encode(person.id), authenticatorSelection: { residentKey: "required", userVerification: "required" },
    supportedAlgorithmIDs: ALGORITHMS, excludeCredentials: have.map(hints),
  });
  return json(options, 200, await challengeCookie(env, use, options.challenge));
}
// Checks the device's answer. Returns the passkey's id and the statement that saves it.
async function checkNew(env: Env, url: URL, c: Challenge, b: Record<string, unknown>, person: string): Promise<{ id: string; save: D1PreparedStatement }> {
  let k;
  try {
    const r = await verifyRegistrationResponse({
      response: b.response as RegistrationResponseJSON, expectedChallenge: c.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname,
      requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS,
    });
    if (!r.verified) throw new Error("not verified");
    k = r.registrationInfo.credential;
  } catch (e) {
    console.log("passkey set-up refused:", String(e));
    throw new Refused("That didn't work. Please try again.");
  }
  await useUp(env, c);
  return { id: k.id, save: env.DB.prepare("INSERT INTO passkeys (id, person_id, public_key, counter, transports, label, created_at, last_used) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)")
    .bind(k.id, person, b64url(k.publicKey), k.counter, k.transports ? JSON.stringify(k.transports) : null, str(b.label, 40) ?? "Device", nowIso()) };
}

const personName = async (env: Env, v: unknown): Promise<string> => {
  const name = str(v, 40)?.replace(/\s+/g, " ");
  if (!name || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’-]*$/u.test(name)) throw new Refused("Please type a name (letters and numbers, up to 40).");
  if (!(await nameFree(env, name))) throw new Refused("Someone here already has that name. Please add a last name or initial.");
  return name;
};
const addPerson = (env: Env, id: string, name: string, color: string, owner: boolean) =>
  env.DB.prepare("INSERT INTO people (id, name, color, owner, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(id, name, color, owner ? 1 : 0, nowIso());
const signOutEverywhere = (env: Env, person: string) => [
  env.DB.prepare("DELETE FROM sessions WHERE person_id = ?1").bind(person),
  env.DB.prepare("DELETE FROM passkeys WHERE person_id = ?1").bind(person),
];

// ---------- Set-up ----------
// First time: whoever knows SETUP_CODE becomes the owner. After that, the same code only lets the owner back in with
// a new device (if they lost all of theirs): their old devices are signed out.
export const owner = (env: Env) => env.DB.prepare("SELECT * FROM people WHERE owner = 1").first<Person>();

async function checkCode(req: Request, env: Env, code: unknown): Promise<void> {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown", now = Date.now();
  const n = await env.DB.prepare("SELECT SUM(ip = ?1 AND at > ?2) AS mine, COUNT(*) AS everyone FROM setup_failures WHERE at > ?3")
    .bind(ip, now - 15 * MIN, now - 60 * MIN).first<{ mine: number | null; everyone: number }>();
  if ((n?.mine ?? 0) >= IP_MAX_FAILS || (n?.everyone ?? 0) >= ALL_MAX_FAILS) throw new Refused("Too many wrong tries. Wait a while and try again.", 429);
  if (same(await sign(env, "code", String(code ?? "").trim()), await sign(env, "code", env.SETUP_CODE.trim()))) return;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO setup_failures (ip, at) VALUES (?1, ?2)").bind(ip, now),
    env.DB.prepare("DELETE FROM setup_failures WHERE at < ?1").bind(now - DAY),
  ]);
  throw new Refused("That's not the set-up code.", 401);
}

export async function setup(req: Request, env: Env, url: URL): Promise<Response> {
  if (!codeOk(env)) return json({ error: `MyCrew needs a SETUP_CODE of at least ${MIN_CODE} characters. See the README.` }, 503);
  const what = url.pathname.slice("/api/setup".length), boss = await owner(env);
  if (!what && req.method === "GET") return json({ done: !!boss });
  if (req.method !== "POST") return notFound();
  const b = await body(req);
  if (what === "/start") {
    await checkCode(req, env, b.code);
    const person = boss ?? { id: "u" + newId(5), name: await personName(env, b.name) };
    return askNew(env, url, `setup:${person.id}`, person);
  }
  if (what === "/finish") {
    const c = await readChallenge(req, env, "setup:"), id = c.use.slice("setup:".length);
    if (boss && boss.id !== id) throw new Refused("This workspace is already set up.", 403);
    const key = await checkNew(env, url, c, b, id), session = await newSession(req, env, id, key.id);
    const zone = str(b.timezone, 60);
    await env.DB.batch([
      ...(boss ? signOutEverywhere(env, id) : [
        addPerson(env, id, await personName(env, b.name), COLORS[0], true),     // only one owner can ever be added (people_owner)
        ...saveSettings(env, { workspace: str(b.workspace, 60) ?? DEFAULTS.workspace, timezone: zone && zoneOk(zone) ? zone : DEFAULTS.timezone }),
      ]),
      key.save, ...session.run,
    ]);
    return json({ ok: true }, 200, { "set-cookie": session.cookie });
  }
  return notFound();
}
export function zoneOk(zone: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; } catch { return false; }
}

// ---------- Invite links ----------
// The secret sits after the # in the link, so it never reaches server logs. One use, 7 days.
type Invite = { id: string; person_id: string | null; expires: number };
export async function join(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "POST" || !codeOk(env)) return notFound();
  const what = url.pathname.slice("/api/join".length), b = await body(req);
  const inv = await env.DB.prepare("SELECT id, person_id, expires FROM invites WHERE token_hash = ?1 AND expires > ?2").bind(await sha256(String(b.token ?? "")), Date.now()).first<Invite>();
  if (!inv) throw new Refused("This link has been used or has run out. Ask for a new one.", 403);
  const all = await people(env), again = inv.person_id ? all.find((p) => p.id === inv.person_id && !p.removed_at) : null;
  if (inv.person_id && !again) throw new Refused("This link has been used or has run out. Ask for a new one.", 403);
  if (!what) return json({ workspace: (await settings(env)).workspace, by: all.find((p) => p.owner)?.name, name: again?.name ?? null });
  if (what === "/start") {
    const person = again ?? { id: "u" + newId(5), name: await personName(env, b.name) };
    return askNew(env, url, `join:${inv.id}:${person.id}`, person);
  }
  if (what === "/finish") {
    const c = await readChallenge(req, env, `join:${inv.id}:`), id = c.use.split(":")[2], name = again ? "" : await personName(env, b.name);
    const key = await checkNew(env, url, c, b, id), session = await newSession(req, env, id, key.id);
    // Taken off first: two people opening the same link at once can't both get in.
    if (!(await env.DB.prepare("DELETE FROM invites WHERE id = ?1").bind(inv.id).run()).meta.changes) throw new Refused("This link has just been used. Ask for a new one.", 403);
    await env.DB.batch([
      ...(again ? signOutEverywhere(env, id) : [addPerson(env, id, name, COLORS[all.length % COLORS.length], false)]),
      key.save, ...session.run,
    ]);
    return json({ ok: true }, 200, { "set-cookie": session.cookie });
  }
  return notFound();
}

// The owner's People window: /api/people (invites), /api/people/<id> (remove), /api/people/<id>/link (lost every device).
export async function peopleAdmin(req: Request, env: Env, me: Person, url: URL, id?: string, action?: string): Promise<Response> {
  if (!me.owner) return json({ error: "Only the owner can do this." }, 403);
  const db = env.DB, invite = async (person: string | null) => {
    const token = randomToken();
    await db.batch([
      db.prepare("DELETE FROM invites WHERE expires < ?1 OR person_id = ?2").bind(Date.now(), person),
      db.prepare("INSERT INTO invites (id, token_hash, person_id, created_at, expires) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind(newId(8), await sha256(token), person, nowIso(), Date.now() + INVITE_DAYS * DAY),
    ]);
    return json({ link: `${url.origin}/join#${token}`, days: INVITE_DAYS }, 200, { "cache-control": "no-store" });
  };
  if (!id && req.method === "GET") return json((await db.prepare("SELECT id, person_id, created_at, expires FROM invites WHERE expires > ?1 ORDER BY created_at").bind(Date.now()).all()).results);
  if (!id && req.method === "POST") return invite(null);
  if (id === "invites" && action && req.method === "DELETE") {
    await db.prepare("DELETE FROM invites WHERE id = ?1").bind(action).run();
    return json({ ok: true });
  }
  const who = await db.prepare("SELECT * FROM people WHERE id = ?1 AND removed_at IS NULL").bind(id ?? "").first<Person>();
  if (!who) return notFound("No such person.");
  if (who.owner) throw new Refused("That's you. Use Devices for your own devices.");
  if (action === "link" && req.method === "POST") return invite(who.id);
  if (!action && req.method === "DELETE") {
    await db.batch([
      ...signOutEverywhere(env, who.id),
      db.prepare("DELETE FROM invites WHERE person_id = ?1").bind(who.id),
      db.prepare("DELETE FROM agents WHERE owner = ?1").bind(who.id),                      // their AI agents go with them
      db.prepare("UPDATE people SET removed_at = ?1 WHERE id = ?2").bind(nowIso(), who.id),
    ]);
    return json({ ok: true });
  }
  return notFound();
}

// ---------- Signing in, and your own devices ----------
export async function passkeys(req: Request, env: Env, url: URL): Promise<Response> {
  if (!codeOk(env)) return json({ error: "MyCrew isn't set up yet." }, 503);
  const db = env.DB, m = req.method, what = url.pathname.slice("/api/passkey".length);

  // Signing in (no session needed). GET = the question for the device, POST = its answer.
  if (what === "/login" && m === "GET") {
    const options = await generateAuthenticationOptions({ rpID: url.hostname, userVerification: "required", timeout: CHALLENGE_MS });
    return json({ options }, 200, await challengeCookie(env, "login", options.challenge));
  }
  if (what === "/login" && m === "POST") {
    const c = await readChallenge(req, env, "login"), response = (await body(req)).response as AuthenticationResponseJSON | undefined;
    const p = await db.prepare("SELECT * FROM passkeys WHERE id = ?1").bind(String(response?.id ?? "")).first<Passkey>();
    if (!p) return json({ error: "This device isn't known here (it may have been removed). Ask for a new link." }, 401);
    let counter: number;
    try {
      const r = await verifyAuthenticationResponse({
        response: response!, expectedChallenge: c.challenge, expectedOrigin: url.origin, expectedRPID: url.hostname, requireUserVerification: true,
        credential: { ...hints(p), publicKey: fromB64url(p.public_key), counter: p.counter },
      });
      if (!r.verified) throw new Error("not verified");
      counter = r.authenticationInfo.newCounter;
    } catch (e) {
      console.log("passkey sign-in refused:", String(e));
      return json({ error: "That didn't work. Please try again." }, 401);
    }
    await useUp(env, c);
    const session = await newSession(req, env, p.person_id, p.id);
    await db.batch([db.prepare("UPDATE passkeys SET counter = ?1, last_used = ?2 WHERE id = ?3").bind(counter, nowIso(), p.id), ...session.run]);
    return json({ id: p.person_id }, 200, { "set-cookie": session.cookie });
  }

  const me = await currentSession(req, env);
  if (!me) return json({ error: "Not signed in." }, 401);
  const verified = Date.now() - me.verified_at < VERIFIED_MS;
  const mine = (await db.prepare("SELECT * FROM passkeys WHERE person_id = ?1 ORDER BY created_at").bind(me.person_id).all<Passkey>()).results;
  if (!what && m === "GET") {
    return json({ verified, keys: mine.map((p) => ({ id: p.id, label: p.label, created_at: p.created_at, last_used: p.last_used, here: p.id === me.passkey_id })) });
  }
  if (!verified) return json({ error: "Show your face or finger first." }, 403);
  if (what === "/new" && m === "GET") {
    return askNew(env, url, `new:${me.person_id}`, (await people(env)).find((p) => p.id === me.person_id)!, mine);
  }
  if (what === "/new" && m === "POST") {
    const key = await checkNew(env, url, await readChallenge(req, env, `new:${me.person_id}`), await body(req), me.person_id);
    await key.save.run();
    return json({ ok: true });
  }
  if (what.length > 1 && m === "DELETE") {
    const id = decodeURIComponent(what.slice(1));
    if (!mine.some((p) => p.id === id)) return notFound("No such device.");
    if (id === me.passkey_id) throw new Refused("You're using this one right now. Remove it from another device.");
    await db.batch([db.prepare("DELETE FROM sessions WHERE passkey_id = ?1").bind(id), db.prepare("DELETE FROM passkeys WHERE id = ?1").bind(id)]);
    return json({ ok: true });
  }
  return notFound();
}
