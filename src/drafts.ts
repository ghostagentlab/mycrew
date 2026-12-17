// Word, Excel, PowerPoint and PDF files. Making one takes more work than Cloudflare's free plan allows per request, so
// the AI project manager leaves the content here (a draft) and the first open page turns it into a file (documents.js).
// Nobody has MyCrew open? Then it's made the next time somebody opens that chat.
import { addMessage } from "./chat";
import { cleanFileName, MAX_FILE_BYTES, replaceContent, saveFile } from "./files";
import { push } from "./rooms";
import { body, json, MIN, newId, notFound, nowIso, Refused, str } from "./util";
import type { Env } from "./util";

const TAKE_MS = 2 * MIN;        // a page that takes a draft has this long; then another page may try
const MAX_TRIES = 3;
const EXT = { word: "docx", excel: "xlsx", powerpoint: "pptx", pdf: "pdf" } as const;
type Kind = keyof typeof EXT;

// Chinese, Japanese, Korean, Arabic, Hebrew, Thai and Indian scripts aren't in the PDF font.
const NOT_IN_PDF = /[֐-ࣿऀ-෿฀-๿぀-ヿ㐀-鿿가-힯豈-﫿]/;

// Checks what she wrote and keeps it. Returns the id the finished file will have.
export async function addDraft(env: Env, project: string, a: Record<string, unknown>, pictureId: (name: string) => Promise<string>): Promise<{ id: string; name: string }> {
  const kind = String(a.kind) as Kind, ext = EXT[kind];
  if (!ext) throw new Refused("kind must be word, excel, powerpoint or pdf.");
  const base = cleanFileName(String(a.name ?? "")).replace(/\.[a-z0-9]{2,5}$/i, "");
  if (!base) throw new Refused("The file needs a name.");
  let spec: Record<string, unknown>;
  if (kind === "word" || kind === "pdf") {
    let content = typeof a.content === "string" ? a.content.trim() : "";
    if (!content) throw new Refused(`A ${kind} file needs content (simple Markdown).`);
    if (kind === "pdf" && NOT_IN_PDF.test(content)) throw new Refused("A PDF can't show this alphabet here. Make a Word file instead, and say so.");
    for (const [whole, start, file, end] of content.matchAll(/^(\s*!\[[^\]]*\]\()(.+)(\)\s*)$/gm)) content = content.replace(whole, `${start}file:${await pictureId(file)}${end}`);
    spec = { content };
  } else if (kind === "excel") {
    const seen = new Set<string>(), sheets = (Array.isArray(a.sheets) ? a.sheets : []).map((s: Record<string, unknown>, i) => {
      let name = String(s?.name ?? "").replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || `Sheet ${i + 1}`;
      while (seen.has(name.toLowerCase())) name = `${name.slice(0, 27)} ${i + 1}`;
      seen.add(name.toLowerCase());
      return { name, rows: (Array.isArray(s?.rows) ? s.rows : []).map((r: unknown) => (Array.isArray(r) ? r : [r])) };
    });
    if (!sheets.length || sheets.some((s) => !s.rows.length)) throw new Refused("An excel file needs sheets, each with a name and rows (a list of lists; the first row is the headings).");
    spec = { sheets };
  } else {
    const slides = [];
    for (const s of (Array.isArray(a.slides) ? a.slides : []) as Record<string, unknown>[]) {
      slides.push({ title: String(s?.title ?? ""), bullets: (Array.isArray(s?.bullets) ? s.bullets : []).map(String), notes: String(s?.notes ?? ""), picture: s?.picture ? await pictureId(String(s.picture)) : null });
    }
    if (!slides.length) throw new Refused("A powerpoint file needs slides, each with a title and bullets.");
    spec = { slides };
  }
  const text = JSON.stringify(spec), id = newId(8), name = `${base}.${ext}`;
  if (text.length > 600_000) throw new Refused("That's too much for one file. Split it into two.");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM drafts WHERE project_id = ?1 AND lower(name) = lower(?2) AND message_id IS NULL").bind(project, name),   // a second try in the same job
    env.DB.prepare("INSERT INTO drafts (id, project_id, name, kind, spec, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(id, project, name, kind, text, nowIso()),
  ]);
  return { id, name };
}

// /api/drafts/<id>/take, PUT /api/drafts/<id> (the finished file), /api/drafts/<id>/failed
export async function draftApi(req: Request, env: Env, id: string, action?: string): Promise<Response> {
  const db = env.DB, now = Date.now();
  if (action === "take" && req.method === "POST") {
    const d = await db.prepare("UPDATE drafts SET taken_at = ?1, tries = tries + 1 WHERE id = ?2 AND message_id IS NOT NULL AND (taken_at IS NULL OR taken_at < ?3) RETURNING name, kind, spec")
      .bind(now, id, now - TAKE_MS).first<{ name: string; kind: string; spec: string }>();
    return d ? json({ name: d.name, kind: d.kind, ...JSON.parse(d.spec) }) : json({ busy: true });
  }
  const d = await db.prepare("SELECT * FROM drafts WHERE id = ?1 AND taken_at IS NOT NULL").bind(id).first<{ project_id: string; name: string; message_id: number; tries: number }>();
  if (!d) return notFound("That document isn't waiting any more.");
  if (!action && req.method === "PUT") {
    const size = Number(req.headers.get("Content-Length"));
    if (!req.body || !(size > 0) || size > MAX_FILE_BYTES) throw new Refused("Empty file, or too big.");
    // Deleted first, so it can only be saved once.
    if (!(await db.prepare("DELETE FROM drafts WHERE id = ?1").bind(id).run()).meta.changes) return notFound("That document isn't waiting any more.");
    const old = await db.prepare("SELECT id FROM files WHERE project_id = ?1 AND lower(name) = lower(?2) ORDER BY created_at DESC LIMIT 1").bind(d.project_id, d.name).first<{ id: string }>();
    const r = old ? await replaceContent(env, old.id, req.body, size, "moma") : await saveFile(env, d.project_id, d.name, req.body, size, "moma", id);
    if (r.ok && old) await db.prepare("UPDATE messages SET files = replace(files, ?1, ?2) WHERE id = ?3").bind(`"${id}"`, `"${old.id}"`, d.message_id).run();
    await push(env, d.project_id, "files");
    return r;
  }
  if (action === "failed" && req.method === "POST") {
    console.error("document failed", d.name, str((await body(req)).why, 500));
    if (d.tries >= MAX_TRIES) {
      await db.prepare("DELETE FROM drafts WHERE id = ?1").bind(id).run();
      await addMessage(env, d.project_id, "system", `${d.name} couldn't be made.`);
      await push(env, d.project_id, "files");
    } else await db.prepare("UPDATE drafts SET taken_at = ?1 WHERE id = ?2").bind(now - TAKE_MS + 10_000, id).run();   // again in 10 seconds
    return json({ ok: true });
  }
  return notFound();
}
