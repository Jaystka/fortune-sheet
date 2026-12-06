import crypto from "crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ObjectId } from "mongodb";
import type { Config } from "./config";
import type { Database, EmbedSessionDoc, SpreadsheetDoc } from "./db";
import { badRequest, forbidden, HttpError, notFound, unauthorized } from "./errors";

/** Claims of a short-lived, document-scoped embed token. */
export type EmbedClaims = {
  jti: string;
  doc: string;
  perm: "view" | "edit";
  origin: string;
  exp: number; // unix seconds
  iat: number;
  sub?: string;
  name?: string;
  wh: boolean;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      embed?: EmbedClaims;
    }
  }
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString("base64url");

/** Token = base64url(header).base64url(claims).base64url(HMAC-SHA256). */
export function signEmbedToken(secret: string, claims: EmbedClaims): string {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "FSE" }));
  const body = b64(JSON.stringify(claims));
  const sig = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64(sig)}`;
}

export function verifyEmbedToken(secret: string, token: string, now = Date.now()): EmbedClaims | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    if (head.alg !== "HS256" || head.typ !== "FSE") return null;
    const c = JSON.parse(Buffer.from(parts[1], "base64url").toString()) as EmbedClaims;
    if (typeof c.exp !== "number" || c.exp * 1000 <= now) return null;
    if (typeof c.jti !== "string" || typeof c.doc !== "string" || !["view", "edit"].includes(c.perm)) return null;
    return c;
  } catch {
    return null;
  }
}

export function isAllowedOrigin(config: Config, origin: string): boolean {
  return config.embedAllowedOrigins.includes(origin);
}

export function requireEmbedEnabled(config: Config): RequestHandler {
  return (_req, _res, next) => {
    if (!config.embedEnabled) return next(notFound("Mode embed tidak aktif."));
    next();
  };
}

export type IssueOptions = {
  permission: "view" | "edit";
  origin: string;
  ttlSeconds?: number;
  subject?: string;
  name?: string;
  allowWebhook?: boolean;
};

export async function issueEmbedSession(db: Database, config: Config, doc: SpreadsheetDoc, o: IssueOptions) {
  if (!config.embedEnabled) throw notFound("Mode embed tidak aktif.");
  if (!isAllowedOrigin(config, o.origin)) throw forbidden("Origin tidak ada dalam EMBED_ALLOWED_ORIGINS.");
  const ttl = Math.min(o.ttlSeconds ?? config.embedTokenTtlSeconds, config.embedTokenTtlSeconds);
  const now = Date.now();
  const jti = crypto.randomUUID();
  const claims: EmbedClaims = {
    jti,
    doc: doc._id.toHexString(),
    perm: o.permission,
    origin: o.origin,
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + ttl,
    ...(o.subject ? { sub: o.subject.slice(0, 100) } : {}),
    ...(o.name ? { name: o.name.slice(0, 100) } : {}),
    wh: !!o.allowWebhook,
  };
  const rec: EmbedSessionDoc = {
    _id: jti,
    documentId: doc._id,
    permission: o.permission,
    origin: o.origin,
    subject: claims.sub,
    name: claims.name,
    allowWebhook: claims.wh,
    createdAt: new Date(now),
    expiresAt: new Date(claims.exp * 1000),
  };
  await db.embedSessions.insertOne(rec);
  return { token: signEmbedToken(config.embedTokenSecret, claims), expiresAt: rec.expiresAt, claims };
}

/** Validates signature, expiry, revocation and the allowed-origin list (the list may shrink after issuance). */
export async function resolveEmbedToken(db: Database, config: Config, token: string): Promise<EmbedClaims | null> {
  if (!config.embedEnabled) return null;
  const c = verifyEmbedToken(config.embedTokenSecret, token);
  if (!c || !isAllowedOrigin(config, c.origin)) return null;
  const rec = await db.embedSessions.findOne({ _id: c.jti });
  if (!rec || rec.revoked || rec.documentId.toHexString() !== c.doc || rec.permission !== c.perm) return null;
  return c;
}

export function bearerToken(req: { get(n: string): string | undefined }): string | null {
  const h = req.get("authorization");
  const m = h && /^Bearer\s+([A-Za-z0-9_\-.]+)$/.exec(h);
  return m ? m[1] : null;
}

/** Attaches req.embed when a valid Bearer embed token is present. Never throws on a missing token. */
export function embedAuthMiddleware(db: Database, config: Config): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const t = config.embedEnabled ? bearerToken(req) : null;
      if (t) {
        const c = await resolveEmbedToken(db, config, t);
        if (!c) return next(new HttpError(401, "invalid_embed_token", "Token embed tidak valid atau sudah kedaluwarsa."));
        req.embed = c;
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

export const requireEmbed: RequestHandler = (req, _res, next) => {
  if (!req.embed) return next(unauthorized("Token embed diperlukan."));
  next();
};

export async function loadEmbedDoc(db: Database, req: Request, need: "view" | "edit" = "view") {
  const c = req.embed!;
  if (need === "edit" && c.perm !== "edit") throw forbidden("Sesi embed ini hanya-baca.");
  const doc = await db.documents.findOne({ _id: new ObjectId(c.doc) });
  if (!doc) throw notFound("Dokumen tidak ditemukan.");
  return doc;
}

export function requireOrigin(v: unknown): string {
  if (typeof v !== "string") throw badRequest("`origin` wajib diisi.");
  try {
    return new URL(v).origin;
  } catch {
    throw badRequest("`origin` tidak valid.");
  }
}

/** `frame-ancestors` value for embed pages. */
export function frameAncestors(config: Config): string {
  return ["'self'", ...config.embedAllowedOrigins].join(" ");
}
