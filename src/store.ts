// Where files' contents are kept. Without any set-up: in Durable Objects, one per file, cut into pieces. That's free up to
// 5 GB and needs no payment card. With an R2 bucket bound as FILES (see the README): there, with room for more.
// Both look the same from outside. Files saved before R2 was switched on stay readable.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./util";

const PIECE = 1024 * 1024;
export const DEFAULT_CAP_BYTES = (env: Env) => (env.FILES ? 8 : 4) * 1024 ** 3;      // a hard stop, well under the free amounts

export type Stored = { body: ReadableStream; size: number; range?: { offset: number; length: number }; arrayBuffer(): Promise<ArrayBuffer> };
export interface Store {
  put(key: string, content: ReadableStream | Uint8Array): Promise<{ size: number }>;
  get(key: string, range?: Headers): Promise<Stored | null>;      // range = the request's headers, for playing sound and video
  delete(keys: string[]): Promise<void>;
}

export const storage = (env: Env): Store => {
  const own = inObjects(env), r2 = env.FILES;
  if (!r2) return own;
  return {
    async put(key, content) { return { size: (await r2.put(key, content))!.size }; },
    async get(key, range) {
      const o = await r2.get(key, range ? { range } : undefined);
      if (!o) return own.get(key, range);
      const r = o.range as { offset?: number; length?: number; suffix?: number } | undefined, offset = r?.suffix !== undefined ? o.size - r.suffix : r?.offset ?? 0;
      return { body: o.body, size: o.size, arrayBuffer: () => o.arrayBuffer(), ...(range && r ? { range: { offset, length: r.suffix ?? r.length ?? o.size - offset } } : {}) };
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += 1000) await r2.delete(keys.slice(i, i + 1000));      // R2 takes 1,000 at a time
      await own.delete(keys);
    },
  };
};

function inObjects(env: Env): Store {
  const file = (key: string) => env.BLOBS.get(env.BLOBS.idFromName(key));
  return {
    async put(key, content) {
      const r = await file(key).fetch("https://file/", { method: "PUT", body: content });
      if (!r.ok) throw new Error("file not saved: " + (await r.text()));
      return r.json();
    },
    async get(key, range) {
      const want = range?.get("range"), r = await file(key).fetch("https://file/", want ? { headers: { range: want } } : undefined);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("range not available");
      const [size, offset, length] = r.headers.get("x-file")!.split(" ").map(Number);
      return { body: r.body!, size, arrayBuffer: () => r.arrayBuffer(), ...(r.status === 206 ? { range: { offset, length } } : {}) };
    },
    async delete(keys) { for (const k of keys) await file(k).fetch("https://file/", { method: "DELETE" }); },
  };
}

// One file. New content is written beside the old and takes over only when it's complete, so a broken upload changes nothing.
export class Blobs extends DurableObject<Env> {
  async fetch(req: Request): Promise<Response> {
    const { storage: s } = this.ctx, sql = s.sql;
    if (req.method === "DELETE") { await s.deleteAll(); return new Response(); }
    const now = await s.get<{ gen: number; size: number }>("file");
    if (req.method === "PUT") {
      const gen = Date.now(), reader = req.body!.getReader();
      sql.exec("CREATE TABLE IF NOT EXISTS pieces (gen INTEGER, n INTEGER, data BLOB, PRIMARY KEY (gen, n))");
      let n = 0, size = 0, filled = 0, piece = new Uint8Array(PIECE);
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        for (let at = 0; at < r.value.length;) {
          const part = r.value.subarray(at, at + PIECE - filled);
          piece.set(part, filled);
          at += part.length; filled += part.length; size += part.length;
          if (filled === PIECE) { sql.exec("INSERT INTO pieces VALUES (?, ?, ?)", gen, n++, piece); piece = new Uint8Array(PIECE); filled = 0; }
        }
      }
      if (filled) sql.exec("INSERT INTO pieces VALUES (?, ?, ?)", gen, n, piece.slice(0, filled));
      await s.put("file", { gen, size });
      sql.exec("DELETE FROM pieces WHERE gen <> ?", gen);
      return Response.json({ size });
    }
    if (!now) return new Response(null, { status: 404 });
    const m = (req.headers.get("range") ?? "").match(/^bytes=(\d*)-(\d*)$/), ranged = !!m && (m[1] !== "" || m[2] !== "");
    const start = !ranged ? 0 : m[1] === "" ? Math.max(0, now.size - Number(m[2])) : Number(m[1]);
    const end = !ranged || m[1] === "" || m[2] === "" ? now.size : Math.min(now.size, Number(m[2]) + 1);
    if (ranged && start >= end) return new Response(null, { status: 416 });
    let at = start;
    const out = new ReadableStream({
      pull(c) {
        if (at >= end) return c.close();
        const n = Math.floor(at / PIECE), row = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM pieces WHERE gen = ? AND n = ?", now.gen, n).toArray()[0];
        if (!row) return c.error(new Error("the file was replaced while it was being read"));
        const part = new Uint8Array(row.data).subarray(at - n * PIECE, Math.min(PIECE, end - n * PIECE));
        at += part.length;
        c.enqueue(part);
      },
    });
    return new Response(out, { status: ranged ? 206 : 200, headers: { "x-file": `${now.size} ${start} ${end - start}` } });
  }
}
