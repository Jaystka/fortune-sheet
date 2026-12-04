import type { Request, Response, NextFunction, RequestHandler } from "express";
import { ObjectId } from "mongodb";
import type { Config } from "./config";
import type { Database, UserDoc } from "./db";
import { forbidden, unauthorized } from "./errors";
import { newToken, parseCookies, sha256, signToken, unsignToken } from "./security";

export const COOKIE_NAME = "fs_session";

export type AuthUser = Pick<UserDoc, "_id" | "email" | "name" | "role">;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionId?: string;
    }
  }
}

export function publicUser(u: Pick<UserDoc, "_id" | "email" | "name" | "role"> & Partial<UserDoc>) {
  return {
    id: u._id.toHexString(),
    email: u.email,
    name: u.name,
    role: u.role,
    ...(u.disabled !== undefined ? { disabled: u.disabled } : {}),
    ...(u.createdAt ? { createdAt: u.createdAt } : {}),
  };
}

/** Resolve a session from a Cookie header. Returns null when missing/expired/disabled. */
export async function resolveSession(
  db: Database,
  config: Config,
  cookieHeader: string | undefined
): Promise<{ user: AuthUser; sessionId: string; expiresAt: Date } | null> {
  const token = unsignToken(parseCookies(cookieHeader)[COOKIE_NAME], config.sessionSecret);
  if (!token) return null;
  const sessionId = sha256(token);
  const session = await db.sessions.findOne({ _id: sessionId });
  if (!session || session.expiresAt.getTime() <= Date.now()) return null;
  const user = await db.users.findOne({ _id: session.userId });
  if (!user || user.disabled) return null;
  return {
    user: { _id: user._id, email: user.email, name: user.name, role: user.role },
    sessionId,
    expiresAt: session.expiresAt,
  };
}

export async function createSession(
  db: Database,
  config: Config,
  userId: ObjectId,
  req: Request,
  res: Response
): Promise<void> {
  const token = newToken();
  const maxAgeMs = config.sessionTtlHours * 3600 * 1000;
  const now = new Date();
  await db.sessions.insertOne({
    _id: sha256(token),
    userId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + maxAgeMs),
    ip: req.ip,
    userAgent: (req.get("user-agent") || "").slice(0, 200),
  });
  res.cookie(COOKIE_NAME, signToken(token, config.sessionSecret), cookieOptions(config, req, maxAgeMs));
}

export function cookieOptions(config: Config, req: Request, maxAge?: number) {
  const https = req.secure || (config.appUrl?.startsWith("https://") ?? false);
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: https,
    path: "/",
    ...(maxAge !== undefined ? { maxAge } : {}),
  };
}

export function authMiddleware(db: Database, config: Config): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const s = await resolveSession(db, config, req.headers.cookie);
      if (s) {
        req.user = s.user;
        req.sessionId = s.sessionId;
      }
      next();
    } catch (e) {
      next(e);
    }
  };
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  next();
};

export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  if (req.user.role !== "admin") return next(forbidden("Hanya administrator yang dapat melakukan ini."));
  next();
};

/** Same-origin check for state-changing requests (CSRF defence in addition to SameSite=Lax). */
export function allowedHosts(config: Config, req: { get(name: string): string | undefined }): Set<string> {
  const hosts = new Set<string>();
  const host = req.get("host");
  if (host) hosts.add(host.toLowerCase());
  if (config.trustProxy) {
    const xfh = req.get("x-forwarded-host");
    if (xfh) xfh.split(",").forEach((h) => hosts.add(h.trim().toLowerCase()));
  }
  if (config.appUrl) hosts.add(new URL(config.appUrl).host.toLowerCase());
  return hosts;
}

export function isSameOrigin(config: Config, req: { get(name: string): string | undefined }, origin: string): boolean {
  try {
    return allowedHosts(config, req).has(new URL(origin).host.toLowerCase());
  } catch {
    return false;
  }
}

export function originCheck(config: Config): RequestHandler {
  return (req, _res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.get("origin");
    if (origin && !isSameOrigin(config, req, origin)) {
      return next(forbidden("Origin tidak diizinkan."));
    }
    next();
  };
}
