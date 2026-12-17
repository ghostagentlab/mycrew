// Files: the content is in src/store.ts, everything else about them in the database.
import { push } from "./rooms";
import { DEFAULT_CAP_BYTES, storage } from "./store";
import type { Stored } from "./store";
import { bad, body, json, newId, notFound, nowIso } from "./util";
import type { Env } from "./util";

export const MAX_FILE_BYTES = 100 * 1024 * 1024; // Cloudflare's per-request upload limit

// /api/files/<id>[/versions | /play | /view | /flag]
export async function fileApi(req: Request, env: Env, me: string, id: string, action?: string): Promise<Response> {
  const db = env.DB, m = req.method;
  if (action === "versions" && m === "GET") {
    return json((await db.prepare("SELECT id, size, created_by, created_at, replaced_by, replaced_at FROM file_versions WHERE file_id = ?1 ORDER BY replaced_at DESC").bind(id).all()).results);
  }
  if (action === "play" && m === "GET") return playFile(req, env, id);
  if (action === "view" && m === "GET") return viewImage(env, id);
  if (action === "flag" && m === "POST") return flagFile(env, id, !!(await body(req)).flagged, me);
  if (!action && m === "GET") return downloadFile(env, id);
  if (!action && m === "DELETE") {   // its old versions go too
    const f = await db.prepare("SELECT r2_key, project_id FROM files WHERE id = ?1").bind(id).first<{ r2_key: string; project_id: string }>();
    if (!f) return notFound("No such file.");
    const { results: vs } = await db.prepare("SELECT r2_key FROM file_versions WHERE file_id = ?1").bind(id).all<{ r2_key: string }>();
    await storage(env).delete([f.r2_key, ...vs.map((v) => v.r2_key)]);
    await db.batch([db.prepare("DELETE FROM file_versions WHERE file_id = ?1").bind(id), db.prepare("DELETE FROM files WHERE id = ?1").bind(id)]);
    await push(env, f.project_id, "files");
    return json({ ok: true });
  }
  return notFound();
}

// GET /api/versions/<id> = download that old version. POST .../restore = it becomes the current one; the current one is kept.
export async function versionApi(req: Request, env: Env, me: string, id: string, action?: string): Promise<Response> {
  const v = await env.DB.prepare("SELECT v.file_id, v.r2_key, v.created_at, f.name FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.id = ?1")
    .bind(id).first<{ file_id: string; r2_key: string; created_at: string; name: string }>();
  if (!v) return notFound("No such version.");
  if (!action && req.method === "GET") {
    const dot = v.name.lastIndexOf("."), stamp = v.created_at.slice(0, 16).replace("T", " ").replace(":", "h");
    return downloadObject(env, v.r2_key, dot > 0 ? `${v.name.slice(0, dot)} (${stamp})${v.name.slice(dot)}` : `${v.name} (${stamp})`);
  }
  if (action === "restore" && req.method === "POST") {
    const obj = await storage(env).get(v.r2_key);
    if (!obj) return notFound("That version is missing from storage.");
    return replaceContent(env, v.file_id, obj.body, obj.size, me);
  }
  return notFound();
}

export async function listFiles(env: Env, projectId: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT id, name, size, created_by, created_at, flagged_by, flagged_at, " +
      "(SELECT COUNT(*) FROM file_versions v WHERE v.file_id = files.id) AS versions " +
      "FROM files WHERE project_id = ?1 ORDER BY created_at DESC",
  ).bind(projectId).all();
  return json(results);
}

// Raw request body = the file. Name comes URL-encoded in the X-File-Name header.
export async function uploadFile(req: Request, env: Env, projectId: string, by: string): Promise<Response> {
  let fileName = "";
  try { fileName = cleanFileName(decodeURIComponent(req.headers.get("X-File-Name") || "")); } catch { /* bad encoding */ }
  if (!fileName) return json({ error: "The file needs a name." }, 400);

  const size = Number(req.headers.get("Content-Length"));
  if (!req.body || !Number.isFinite(size) || size <= 0) return json({ error: "Empty file, or size unknown." }, 400);
  if (size > MAX_FILE_BYTES) return json({ error: "Files can be up to 100 MB." }, 413);
  return saveFile(env, projectId, fileName, req.body, size, by);
}

export const cleanFileName = (s: string) => s.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200);

export async function saveFile(env: Env, projectId: string, fileName: string, content: ReadableStream | Uint8Array, size: number,
                               by: string, id = newId(8)): Promise<Response> {
  const store = storage(env);
  const project = await env.DB.prepare("SELECT id FROM projects WHERE id = ?1").bind(projectId).first();
  if (!project) return json({ error: "No such project." }, 404);
  const cap = Number(env.STORAGE_CAP_BYTES) || DEFAULT_CAP_BYTES(env);
  if ((await storageUsed(env)) + size > cap) {
    return json({ error: `Storage is full (MyCrew stops at ${cap / 1024 ** 3} GB to stay free). Delete some files first.` }, 507);
  }

  const key = `projects/${projectId}/files/${id}`;
  const obj = await store.put(key, content);
  try {
    await env.DB.prepare(
      "INSERT INTO files (id, project_id, r2_key, name, size, created_by, created_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    ).bind(id, projectId, key, fileName, obj.size, by, nowIso()).run();
  } catch (e) {
    await store.delete([key]); // keep storage and the list in step
    throw e;
  }
  await push(env, projectId, "files");
  return json({ ok: true, id, name: fileName, size: obj.size });
}

// Bytes stored: current files plus the old versions kept of them.
async function storageUsed(env: Env): Promise<number> {
  const r = await env.DB.prepare(
    "SELECT (SELECT COALESCE(SUM(size), 0) FROM files) + (SELECT COALESCE(SUM(size), 0) FROM file_versions) AS n",
  ).first<{ n: number }>();
  return r?.n ?? 0;
}

// R2 needs a stream of known length; one read back from storage is wrapped to say so.
function sized(body: ReadableStream, size: number): ReadableStream {
  const { readable, writable } = new FixedLengthStream(size);
  body.pipeTo(writable);
  return readable;
}

// New content for a file. The current content is first kept as an old version, so any
// change (an agent's edit, or a restore) can be undone from the file's versions.
export async function replaceContent(env: Env, id: string, body: ReadableStream, size: number,
                                     by: string): Promise<Response> {
  const store = storage(env);
  const f = await env.DB.prepare(
    "SELECT project_id, r2_key, size, created_by, created_at FROM files WHERE id = ?1",
  ).bind(id).first<{ project_id: string; r2_key: string; size: number; created_by: string; created_at: string }>();
  if (!f) return json({ error: "No such file." }, 404);
  const cap = Number(env.STORAGE_CAP_BYTES) || DEFAULT_CAP_BYTES(env);
  if ((await storageUsed(env)) + size > cap) {
    return json({ error: `Storage is full (MyCrew stops at ${cap / 1024 ** 3} GB to stay free). Delete some files first.` }, 507);
  }
  const old = await store.get(f.r2_key);
  if (old) {
    const vid = newId(8);
    const vkey = `projects/${f.project_id}/versions/${vid}`;
    await store.put(vkey, sized(old.body, old.size));
    await env.DB.prepare(
      "INSERT INTO file_versions (id, file_id, r2_key, size, created_by, created_at, replaced_by, replaced_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    ).bind(vid, id, vkey, old.size, f.created_by, f.created_at, by, nowIso()).run();
  }
  const obj = await store.put(f.r2_key, sized(body, size));
  await env.DB.prepare(
    "UPDATE files SET size = ?1, created_by = ?2, created_at = ?3 WHERE id = ?4",
  ).bind(obj.size, by, nowIso(), id).run();
  await push(env, f.project_id, "files");
  return json({ ok: true, id, size: obj.size });
}

// Always a download, never shown inside MyCrew (an uploaded web page must not run here).
export async function downloadFile(env: Env, id: string): Promise<Response> {
  const f = await env.DB.prepare("SELECT r2_key, name FROM files WHERE id = ?1")
    .bind(id).first<{ r2_key: string; name: string }>();
  if (!f) return json({ error: "No such file." }, 404);
  return downloadObject(env, f.r2_key, f.name);
}

export async function flagFile(env: Env, id: string, flagged: boolean, by: string): Promise<Response> {
  const f = await env.DB.prepare("SELECT project_id FROM files WHERE id = ?1").bind(id).first<{ project_id: string }>();
  if (!f) return json({ error: "No such file." }, 404);
  await env.DB.prepare("UPDATE files SET flagged_by = ?1, flagged_at = ?2 WHERE id = ?3")
    .bind(flagged ? by : null, flagged ? nowIso() : null, id).run();
  await push(env, f.project_id, "files");
  return json({ ok: true });
}

// Sound and video files the page can play inline. Safari/iPhone need the right type + byte ranges.
const MEDIA: Record<string, string> = {
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg", flac: "audio/flac", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
};

export async function playFile(req: Request, env: Env, id: string): Promise<Response> {
  const f = await env.DB.prepare("SELECT r2_key, name FROM files WHERE id = ?1")
    .bind(id).first<{ r2_key: string; name: string }>();
  if (!f) return json({ error: "No such file." }, 404);
  const type = MEDIA[(f.name.split(".").pop() || "").toLowerCase()];
  if (!type) return bad("Not a sound or video file.");
  const ranged = req.headers.has("range");
  let obj: Stored | null;
  try {
    obj = await storage(env).get(f.r2_key, ranged ? req.headers : undefined);
  } catch {
    return new Response(null, { status: 416 });
  }
  if (!obj) return json({ error: "File is missing from storage." }, 404);
  const h: Record<string, string> = {
    "content-type": type, "accept-ranges": "bytes", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox", "cache-control": "private, no-store",
  };
  if (obj.range) {
    const { offset, length } = obj.range;
    h["content-range"] = `bytes ${offset}-${offset + length - 1}/${obj.size}`;
    h["content-length"] = String(length);
    return new Response(obj.body, { status: 206, headers: h });
  }
  h["content-length"] = String(obj.size);
  return new Response(obj.body, { headers: h });
}

// Pictures the chat can show. No SVG: it can carry scripts.
export const IMAGES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp",
};

export async function viewImage(env: Env, id: string): Promise<Response> {
  const f = await env.DB.prepare("SELECT r2_key, name FROM files WHERE id = ?1")
    .bind(id).first<{ r2_key: string; name: string }>();
  if (!f) return json({ error: "No such file." }, 404);
  const type = IMAGES[(f.name.split(".").pop() || "").toLowerCase()];
  if (!type) return bad("Not a picture.");
  const obj = await storage(env).get(f.r2_key);
  if (!obj) return json({ error: "File is missing from storage." }, 404);
  return new Response(obj.body, {
    headers: {
      "content-type": type, "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox", "cache-control": "private, no-store",
      "content-length": String(obj.size),
    },
  });
}

export async function downloadObject(env: Env, key: string, name: string): Promise<Response> {
  const obj = await storage(env).get(key);
  if (!obj) return json({ error: "File is missing from storage." }, 404);
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return new Response(obj.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
      "content-length": String(obj.size),
    },
  });
}

// The text of a Word, Excel or PowerPoint file (each is a zip with XML files in it). null = not readable this way.
export async function officeText(ext: string, buf: ArrayBuffer): Promise<string | null> {
  const clean = (xml: string) => xml.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
  const number = (n: string) => Number(n.match(/(\d+)\.xml$/)?.[1] ?? 0);
  if (ext === "docx") {
    const x = (await unzip(buf, (n) => n === "word/document.xml"))?.get("word/document.xml");
    return x === undefined ? null : clean(x.replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*>/g, "\n").replace(/<\/w:p>\s*<\/w:tc>/g, " | ").replace(/<\/w:(p|tr)>/g, "\n"));
  }
  if (ext === "pptx") {
    const z = await unzip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    return z && [...z].sort((a, b) => number(a[0]) - number(b[0])).map(([, x], i) => `Slide ${i + 1}:\n${clean(x.replace(/<\/a:p>/g, "\n"))}`).join("\n\n");
  }
  const z = await unzip(buf, (n) => /^xl\/(sharedStrings|workbook|worksheets\/sheet\d+)\.xml$/.test(n));
  if (!z) return null;
  const shared = [...(z.get("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => clean(m[1]));
  const titles = [...(z.get("xl/workbook.xml") ?? "").matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => clean(m[1]));
  return [...z].filter(([n]) => n.includes("worksheets")).sort((a, b) => number(a[0]) - number(b[0])).map(([, x], i) => `Sheet "${titles[i] ?? i + 1}":\n` +
    [...x.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => [...r[1].matchAll(/<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
      const v = c[3]?.match(/<v>([\s\S]*?)<\/v>/)?.[1], f = c[3]?.match(/<f[^>]*>([\s\S]*?)<\/f>/)?.[1];
      const text = /t="s"/.test(c[2]) && v !== undefined ? shared[Number(v)] : v !== undefined ? clean(v) : clean(c[3]?.match(/<is>([\s\S]*?)<\/is>/)?.[1] ?? "");
      return text || f ? `${c[1]}: ${text}${f ? ` (=${clean(f)})` : ""}` : "";
    }).filter(Boolean).join(" | ")).filter(Boolean).join("\n")).join("\n\n");
}

// The wanted files inside a zip, as text. null = not a zip, or far too big once unpacked.
async function unzip(buf: ArrayBuffer, want: (name: string) => boolean): Promise<Map<string, string> | null> {
  const found = new Map<string, string>(), MAX = 20 * 1024 * 1024;
  let total = 0;
  const v = new DataView(buf), bytes = new Uint8Array(buf);
  let end = buf.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) return null;
  let at = v.getUint32(end + 16, true);
  for (let i = v.getUint16(end + 10, true); i > 0 && v.getUint32(at, true) === 0x02014b50; i--) {
    const method = v.getUint16(at + 10, true), packed = v.getUint32(at + 20, true), full = v.getUint32(at + 24, true);
    const nameLen = v.getUint16(at + 28, true), local = v.getUint32(at + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen));
    if (want(name)) {
      if (full > MAX) return null;
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true), data = bytes.slice(start, start + packed);
      const reader = (method ? new Response(data).body!.pipeThrough(new DecompressionStream("deflate-raw")) : new Response(data).body!).getReader(), out: Uint8Array[] = [];
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        if ((total += r.value.length) > MAX) return null;   // the header lied about the size
        out.push(r.value);
      }
      found.set(name, await new Response(new Blob(out)).text());
    }
    at += 46 + nameLen + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  return found;
}
