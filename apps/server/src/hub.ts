import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";
import { WebSocket, WebSocketServer } from "ws";
import type { Config } from "./config";
import { ObjectId } from "mongodb";
import { AuthUser, isSameOrigin, resolveSession } from "./auth";
import { resolveEmbedToken } from "./embed";
import type { Database } from "./db";
import { accessOf, parseId, saveContent, Access } from "./documents";
import { HttpError } from "./errors";
import { errFields, log } from "./logger";
import { validateOps } from "./sheets";

type Presence = Record<string, unknown>;

type Client = {
  ws: WebSocket;
  id: string;
  docId: string;
  user: AuthUser;
  sessionId: string;
  sessionExpires: number;
  access: Access;
  presences: Presence[];
  alive: boolean;
  /** Set for iframe sessions authenticated with a short-lived embed token. */
  embed?: { jti: string };
};

let seq = 0;

function send(ws: WebSocket, msg: unknown) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

export class Hub {
  private wss: WebSocketServer;
  private rooms = new Map<string, Set<Client>>();
  private timer: NodeJS.Timeout;

  constructor(private db: Database, private config: Config) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: config.maxDocumentBytes + 1024 * 1024,
      handleProtocols: (protocols) => (protocols.has("fs-embed") ? "fs-embed" : false),
    });
    this.timer = setInterval(() => this.heartbeat(), 30000);
    this.timer.unref();
  }

  attach(server: Server) {
    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head).catch((e) => {
        log.error("ws upgrade failed", errFields(e));
        reject(socket, 500, "Internal Server Error");
      });
    });
  }

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname !== "/ws") return reject(socket, 404, "Not Found");

    const origin = req.headers.origin;
    const getter = { get: (n: string) => (req.headers[n.toLowerCase()] as string | undefined) };
    if (!origin || !isSameOrigin(this.config, getter, origin)) return reject(socket, 403, "Forbidden");

    // Embed sessions authenticate with the token in Sec-WebSocket-Protocol ("fs-embed, <token>"), never in the URL.
    const protocols = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const embedToken = protocols[0] === "fs-embed" ? protocols[1] : undefined;
    const claims = embedToken ? await resolveEmbedToken(this.db, this.config, embedToken) : null;
    if (embedToken && !claims) return reject(socket, 401, "Unauthorized");
    const session = claims ? null : await resolveSession(this.db, this.config, req.headers.cookie);
    if (!session && !claims) return reject(socket, 401, "Unauthorized");

    const docId = url.searchParams.get("doc") || "";
    if (claims && claims.doc !== docId) return reject(socket, 403, "Forbidden");
    let access: Access | null = null;
    try {
      const doc = await this.db.documents.findOne(
        { _id: parseId(docId) },
        { projection: { ownerId: 1, collaborators: 1 } }
      );
      if (doc && claims) access = claims.perm === "edit" ? "editor" : "viewer";
      else if (doc && session) access = accessOf(doc, session.user);
    } catch {
      /* invalid id */
    }
    if (!access) return reject(socket, 404, "Not Found");

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const client: Client = {
        ws,
        id: `c${(seq += 1)}`,
        docId,
        user: claims
          ? { _id: new ObjectId(), email: `embed:${claims.sub || claims.jti}`, name: claims.name || "Tamu", role: "user" }
          : session!.user,
        sessionId: claims ? claims.jti : session!.sessionId,
        sessionExpires: claims ? claims.exp * 1000 : session!.expiresAt.getTime(),
        embed: claims ? { jti: claims.jti } : undefined,
        access: access as Access,
        presences: [],
        alive: true,
      };
      this.join(client);
    });
  }

  private join(c: Client) {
    let room = this.rooms.get(c.docId);
    if (!room) {
      room = new Set();
      this.rooms.set(c.docId, room);
    }
    room.add(c);
    log.info("ws connected", { client: c.id, doc: c.docId, user: c.user.email, access: c.access });

    c.ws.on("pong", () => {
      c.alive = true;
    });
    c.ws.on("message", (data) => {
      this.onMessage(c, data.toString()).catch((e) => {
        log.error("ws message failed", { client: c.id, ...errFields(e) });
        send(c.ws, { req: "error", message: "Terjadi kesalahan server." });
      });
    });
    c.ws.on("close", () => this.leave(c));
    c.ws.on("error", (e) => log.warn("ws error", { client: c.id, ...errFields(e) }));
  }

  private leave(c: Client) {
    const room = this.rooms.get(c.docId);
    if (!room) return;
    room.delete(c);
    if (c.presences.length) this.broadcast(c, { req: "removePresences", data: c.presences });
    if (room.size === 0) this.rooms.delete(c.docId);
    log.info("ws closed", { client: c.id, doc: c.docId });
  }

  private broadcast(from: Client | null, msg: unknown, docId = from?.docId) {
    const room = docId ? this.rooms.get(docId) : undefined;
    if (!room) return;
    const raw = JSON.stringify(msg);
    for (const o of room) {
      if (o !== from && o.ws.readyState === WebSocket.OPEN) o.ws.send(raw);
    }
  }

  /** Everything below the session expiry must be re-checked, a socket can outlive a logout. */
  private async stillValid(c: Client): Promise<boolean> {
    if (Date.now() > c.sessionExpires) return false;
    if (c.embed) {
      const rec = await this.db.embedSessions.findOne({ _id: c.embed.jti }, { projection: { revoked: 1 } });
      return !!rec && !rec.revoked;
    }
    const s = await this.db.sessions.findOne({ _id: c.sessionId }, { projection: { _id: 1 } });
    return !!s;
  }

  private async onMessage(c: Client, raw: string) {
    let msg: { req?: string; [k: string]: any };
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(c.ws, { req: "error", message: "Pesan tidak valid." });
    }
    if (c.embed && msg.req === "refreshToken") {
      const claims = typeof msg.token === "string" ? await resolveEmbedToken(this.db, this.config, msg.token) : null;
      if (!claims || claims.doc !== c.docId || claims.perm !== (c.access === "viewer" ? "view" : "edit")) {
        send(c.ws, { req: "error", code: "token_invalid", message: "Token embed tidak valid." });
        return c.ws.close(4401, "invalid token");
      }
      c.embed = { jti: claims.jti };
      c.sessionId = claims.jti;
      c.sessionExpires = claims.exp * 1000;
      return send(c.ws, { req: "tokenRefreshed", expiresAt: c.sessionExpires });
    }
    if (!(await this.stillValid(c))) {
      if (c.embed && Date.now() > c.sessionExpires) {
        // keep the socket: the host can still send a fresh token
        return send(c.ws, { req: "error", code: "token_expired", message: "Token embed kedaluwarsa." });
      }
      send(c.ws, { req: "error", code: "unauthorized", message: "Sesi berakhir." });
      return c.ws.close(4401, "session expired");
    }

    switch (msg.req) {
      case "getData": {
        const doc = await this.db.documents.findOne({ _id: parseId(c.docId) });
        if (!doc) return c.ws.close(4404, "not found");
        const room = this.rooms.get(c.docId);
        const presences: Presence[] = [];
        room?.forEach((o) => {
          if (o !== c) presences.push(...o.presences);
        });
        send(c.ws, {
          req: "getData",
          data: doc.sheets,
          revision: doc.revision,
          name: doc.name,
          access: c.access,
          updatedAt: doc.updatedAt,
        });
        send(c.ws, { req: "addPresences", data: presences });
        return;
      }
      case "op": {
        if (c.access === "viewer") return send(c.ws, { req: "error", code: "forbidden", message: "Anda hanya dapat melihat." });
        try {
          validateOps(msg.data);
        } catch (e) {
          return send(c.ws, { req: "error", message: (e as Error).message });
        }
        this.broadcast(c, { req: "op", data: msg.data });
        return;
      }
      case "addPresences": {
        if (!Array.isArray(msg.data)) return;
        c.presences = msg.data.slice(0, 5).map((p: any) => ({
          sheetId: String(p?.sheetId ?? ""),
          selection: p?.selection,
          color: typeof p?.color === "string" ? p.color.slice(0, 20) : undefined,
          // identity always comes from the session, never from the client
          userId: c.user._id.toHexString(),
          username: c.user.name || c.user.email,
        }));
        this.broadcast(c, { req: "addPresences", data: c.presences });
        return;
      }
      case "removePresences": {
        if (c.presences.length) this.broadcast(c, { req: "removePresences", data: c.presences });
        c.presences = [];
        return;
      }
      case "save": {
        const saveId = msg.saveId;
        if (c.access === "viewer") {
          return send(c.ws, { req: "saveRejected", saveId, reason: "forbidden", message: "Anda hanya dapat melihat." });
        }
        try {
          const res = await saveContent(
            this.db,
            this.config,
            parseId(c.docId),
            msg.sheets,
            Number(msg.baseRevision),
            "live"
          );
          send(c.ws, { req: "saved", saveId, revision: res.revision, updatedAt: res.updatedAt });
          this.broadcast(c, { req: "revision", revision: res.revision, updatedAt: res.updatedAt });
          // whole-workbook replacement (e.g. host setData): other editors must reload instead of merging
          if (msg.replace === true) this.broadcast(c, { req: "reload", revision: res.revision });
        } catch (e) {
          if (e instanceof HttpError) {
            const reason = e.status === 409 ? "conflict" : e.status === 413 ? "too_large" : "invalid";
            send(c.ws, {
              req: "saveRejected",
              saveId,
              reason,
              message: e.message,
              revision: (e.details as { currentRevision?: number } | undefined)?.currentRevision,
            });
          } else throw e;
        }
        return;
      }
      default:
        return send(c.ws, { req: "error", message: "Perintah tidak dikenal." });
    }
  }

  /** Content replaced through REST (import/restore): live editors must reload. */
  notifyReload(docId: string, revision: number) {
    this.broadcast(null, { req: "reload", revision }, docId);
  }

  notifyRenamed(docId: string, name: string) {
    this.broadcast(null, { req: "renamed", name }, docId);
  }

  closeDocument(docId: string) {
    this.rooms.get(docId)?.forEach((c) => c.ws.close(4404, "document deleted"));
  }

  /** Re-evaluate permissions for everybody connected to a document. */
  async refreshAccess(docId: string) {
    const room = this.rooms.get(docId);
    if (!room) return;
    const doc = await this.db.documents.findOne({ _id: parseId(docId) }, { projection: { ownerId: 1, collaborators: 1 } });
    for (const c of [...room]) {
      const access = doc ? accessOf(doc, c.user) : null;
      if (!access) c.ws.close(4403, "access revoked");
      else if (access !== c.access) {
        c.access = access;
        send(c.ws, { req: "access", access });
      }
    }
  }

  disconnectUser(userId: string) {
    for (const room of this.rooms.values()) {
      for (const c of room) if (c.user._id.toHexString() === userId) c.ws.close(4401, "user changed");
    }
  }

  disconnectSession(sessionId: string) {
    for (const room of this.rooms.values()) {
      for (const c of room) if (c.sessionId === sessionId) c.ws.close(4401, "logged out");
    }
  }

  private heartbeat() {
    for (const room of this.rooms.values()) {
      for (const c of room) {
        if (!c.alive) {
          c.ws.terminate();
          continue;
        }
        c.alive = false;
        c.ws.ping();
      }
    }
  }

  async close() {
    clearInterval(this.timer);
    for (const room of this.rooms.values()) for (const c of room) c.ws.close(1001, "server shutting down");
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

function reject(socket: Duplex, status: number, text: string) {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}
