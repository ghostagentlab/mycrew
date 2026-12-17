import { DurableObject } from "cloudflare:workers";
import type { Env } from "./util";

// ---------- Live rooms ----------
// Instead of every open chat page asking "anything new?" every few seconds, they keep a
// WebSocket open to a room and get a push the moment something changes. One room per project
// (its open chat pages).
// A push carries only the project id; the page then fetches what's new through the normal
// signed-in API calls, so the room never holds or sends any chat content. Rooms with no traffic
// hibernate and cost nothing; the keep-alive "ping" is answered without waking them.
export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade") === "websocket") {   // already signed in: checked by the Worker
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    const note = await req.text();                     // a push from the Worker
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(note); } catch { /* already closing */ }
    }
    return new Response("ok");
  }

  async webSocketMessage(): Promise<void> { /* pages only listen */ }

  async webSocketClose(ws: WebSocket): Promise<void> {
    try { ws.close(1000); } catch { /* already closed */ }
  }
}

export const room = (env: Env, name: string) => env.ROOMS.get(env.ROOMS.idFromName(name));

export async function push(env: Env, projectId: string, what: "chat" | "files" | "factsheet" = "chat"): Promise<void> {
  try {
    await room(env, `project:${projectId}`).fetch("https://room/push", { method: "POST", body: JSON.stringify({ project: projectId, what }) });
  } catch (e) { console.log("push failed:", String(e)); }   // pages also check by themselves every minute
}
