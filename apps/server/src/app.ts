import express, { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from "express";
import { ObjectId } from "mongodb";
import path from "path";
import fs from "fs";
import { z } from "zod";
import type { Config } from "./config";
import {
  authMiddleware,
  createSession,
  COOKIE_NAME,
  cookieOptions,
  originCheck,
  publicUser,
  requireAdmin,
  requireAuth,
} from "./auth";
import type { Database, UserDoc } from "./db";
import {
  accessOf,
  createDocument,
  duplicateDocument,
  loadDoc,
  parseId,
  saveContent,
  summary,
  validateName,
} from "./documents";
import { embedAuthMiddleware, frameAncestors, issueEmbedSession, requireOrigin } from "./embed";
import { createEmbedRouter, createIntegrationRouter } from "./integration";
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from "./errors";
import type { Hub } from "./hub";
import { errFields, log } from "./logger";
import { hashPassword, RateLimiter, verifyPassword } from "./security";

const wrap =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw badRequest("Data yang dikirim tidak valid.", r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  return r.data;
}

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const passwordSchema = z.string().min(10, "Password minimal 10 karakter").max(200);
const nameSchema = z.string().trim().min(1).max(100);

// A hash to compare against when the account does not exist (keeps login timing uniform).
let dummyHash: Promise<string> | null = null;

export function createApp(db: Database, config: Config, hubRef: { hub?: Hub }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  // request logging
  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      if (req.path === "/health" || req.path === "/ready") return;
      log.info("http", {
        method: req.method,
        path: req.originalUrl.split("?")[0],
        status: res.statusCode,
        ms: Number(process.hrtime.bigint() - start) / 1e6,
        ip: req.ip,
        user: req.user?.email,
      });
    });
    next();
  });

  const isEmbedPage = (p: string) => p === "/embed" || p.startsWith("/embed/");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (config.embedEnabled && isEmbedPage(req.path)) {
      // Embeddable page: framing is allowed ONLY for the configured origins (no X-Frame-Options, it cannot express a list).
      res.setHeader("Content-Security-Policy", `frame-ancestors ${frameAncestors(config)}`);
    } else {
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    }
    res.setHeader("Referrer-Policy", "same-origin");
    if (config.appUrl?.startsWith("https://")) {
      res.setHeader("Strict-Transport-Security", "max-age=15552000");
    }
    next();
  });

  // ---- health ----
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", uptime: process.uptime() });
  });
  app.get("/ready", async (_req, res) => {
    try {
      await db.ping();
      res.json({ status: "ready", mongodb: "up" });
    } catch (e) {
      log.error("readiness failed", errFields(e));
      res.status(503).json({ status: "unavailable", mongodb: "down" });
    }
  });

  const api = express.Router();
  const smallJson = express.json({ limit: "100kb" });
  const bigJson = express.json({ limit: config.maxDocumentBytes + 1024 * 1024 });

  api.use(originCheck(config));
  api.use(authMiddleware(db, config));
  api.use(embedAuthMiddleware(db, config));
  api.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  // ---- auth ----
  const loginLimiter = new RateLimiter(10, 15 * 60 * 1000);
  const ipLimiter = new RateLimiter(60, 15 * 60 * 1000);

  api.get("/auth/config", (_req, res) => {
    res.json({ allowRegistration: config.allowRegistration });
  });

  api.get("/auth/me", (req, res) => {
    if (!req.user) throw unauthorized();
    res.json({ user: publicUser(req.user) });
  });

  api.post(
    "/auth/login",
    smallJson,
    wrap(async (req, res) => {
      const body = parse(z.object({ email: emailSchema, password: z.string().min(1).max(200) }), req.body);
      if (!ipLimiter.check(`ip:${req.ip}`) || !loginLimiter.check(`${req.ip}:${body.email}`)) {
        throw new HttpError(429, "too_many_requests", "Terlalu banyak percobaan login. Coba lagi beberapa menit lagi.");
      }
      const user = await db.users.findOne({ email: body.email });
      dummyHash ||= hashPassword("dummy-password-for-timing");
      const ok = await verifyPassword(body.password, user ? user.passwordHash : await dummyHash);
      if (!user || !ok || user.disabled) throw unauthorized("Email atau password salah.");
      await createSession(db, config, user._id, req, res);
      log.info("login", { user: user.email });
      res.json({ user: publicUser(user) });
    })
  );

  api.post(
    "/auth/logout",
    wrap(async (req, res) => {
      if (req.sessionId) {
        await db.sessions.deleteOne({ _id: req.sessionId });
        hubRef.hub?.disconnectSession(req.sessionId);
      }
      res.clearCookie(COOKIE_NAME, cookieOptions(config, req));
      res.json({ ok: true });
    })
  );

  api.post(
    "/auth/register",
    smallJson,
    wrap(async (req, res) => {
      if (!config.allowRegistration) throw forbidden("Pendaftaran publik dinonaktifkan.");
      const body = parse(z.object({ email: emailSchema, password: passwordSchema, name: nameSchema }), req.body);
      if (!ipLimiter.check(`reg:${req.ip}`)) throw new HttpError(429, "too_many_requests", "Terlalu banyak permintaan.");
      const user = await insertUser(db, body.email, body.name, body.password, "user");
      await createSession(db, config, user._id, req, res);
      res.status(201).json({ user: publicUser(user) });
    })
  );

  api.post(
    "/auth/password",
    requireAuth,
    smallJson,
    wrap(async (req, res) => {
      const body = parse(z.object({ currentPassword: z.string().max(200), newPassword: passwordSchema }), req.body);
      const user = await db.users.findOne({ _id: req.user!._id });
      if (!user || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
        throw forbidden("Password saat ini salah.");
      }
      await db.users.updateOne(
        { _id: user._id },
        { $set: { passwordHash: await hashPassword(body.newPassword), updatedAt: new Date() } }
      );
      // sign out every other session
      await db.sessions.deleteMany({ userId: user._id, _id: { $ne: req.sessionId } });
      res.json({ ok: true });
    })
  );

  // ---- users (admin) ----
  api.get(
    "/users",
    requireAdmin,
    wrap(async (_req, res) => {
      const users = await db.users.find({}, { projection: { passwordHash: 0 } }).sort({ createdAt: 1 }).toArray();
      res.json({ users: users.map((u) => publicUser(u as UserDoc)) });
    })
  );

  api.post(
    "/users",
    requireAdmin,
    smallJson,
    wrap(async (req, res) => {
      const body = parse(
        z.object({
          email: emailSchema,
          password: passwordSchema,
          name: nameSchema,
          role: z.enum(["admin", "user"]).default("user"),
        }),
        req.body
      );
      const user = await insertUser(db, body.email, body.name, body.password, body.role);
      res.status(201).json({ user: publicUser(user) });
    })
  );

  api.patch(
    "/users/:id",
    requireAdmin,
    smallJson,
    wrap(async (req, res) => {
      const id = parseUserId(req.params.id);
      const body = parse(
        z.object({
          name: nameSchema.optional(),
          role: z.enum(["admin", "user"]).optional(),
          disabled: z.boolean().optional(),
          password: passwordSchema.optional(),
        }),
        req.body
      );
      const target = await db.users.findOne({ _id: id });
      if (!target) throw notFound("Pengguna tidak ditemukan.");
      if (id.equals(req.user!._id) && (body.role === "user" || body.disabled)) {
        throw badRequest("Anda tidak dapat menurunkan atau menonaktifkan akun sendiri.");
      }
      const set: Partial<UserDoc> = { updatedAt: new Date() };
      if (body.name !== undefined) set.name = body.name;
      if (body.role !== undefined) set.role = body.role;
      if (body.disabled !== undefined) set.disabled = body.disabled;
      if (body.password !== undefined) set.passwordHash = await hashPassword(body.password);
      await db.users.updateOne({ _id: id }, { $set: set });
      if (body.disabled || body.password !== undefined || body.role !== undefined) {
        await db.sessions.deleteMany({ userId: id });
        hubRef.hub?.disconnectUser(id.toHexString());
      }
      const updated = await db.users.findOne({ _id: id }, { projection: { passwordHash: 0 } });
      res.json({ user: publicUser(updated as UserDoc) });
    })
  );

  api.delete(
    "/users/:id",
    requireAdmin,
    wrap(async (req, res) => {
      const id = parseUserId(req.params.id);
      if (id.equals(req.user!._id)) throw badRequest("Anda tidak dapat menghapus akun sendiri.");
      const target = await db.users.findOne({ _id: id });
      if (!target) throw notFound("Pengguna tidak ditemukan.");
      // never destroy data: hand documents over to the administrator performing the delete
      await db.documents.updateMany({ ownerId: id }, { $set: { ownerId: req.user!._id } });
      await db.documents.updateMany({}, { $pull: { collaborators: { userId: id } } });
      await db.sessions.deleteMany({ userId: id });
      await db.users.deleteOne({ _id: id });
      hubRef.hub?.disconnectUser(id.toHexString());
      res.status(204).end();
    })
  );

  // ---- documents ----
  api.get(
    "/documents",
    requireAuth,
    wrap(async (req, res) => {
      const user = req.user!;
      const all = req.query.all === "1" && user.role === "admin";
      const filter = all ? {} : { $or: [{ ownerId: user._id }, { "collaborators.userId": user._id }] };
      const rows = await db.documents
        .aggregate([
          { $match: filter },
          { $sort: { updatedAt: -1 } },
          { $limit: 1000 },
          { $lookup: { from: "users", localField: "ownerId", foreignField: "_id", as: "owner" } },
          {
            $project: {
              name: 1,
              ownerId: 1,
              collaborators: 1,
              revision: 1,
              sizeBytes: 1,
              createdAt: 1,
              updatedAt: 1,
              sheetCount: { $size: { $ifNull: ["$sheets", []] } },
              ownerEmail: { $arrayElemAt: ["$owner.email", 0] },
            },
          },
        ])
        .toArray();
      res.json({
        documents: rows.map((d) => ({
          id: d._id.toHexString(),
          name: d.name,
          access: accessOf(d as never, user),
          ownerId: d.ownerId.toHexString(),
          ownerEmail: d.ownerEmail,
          revision: d.revision,
          sizeBytes: d.sizeBytes,
          sheetCount: d.sheetCount,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        })),
      });
    })
  );

  api.post(
    "/documents",
    requireAuth,
    bigJson,
    wrap(async (req, res) => {
      const name = validateName(req.body?.name ?? "Spreadsheet tanpa judul");
      const doc = await createDocument(db, config, req.user!, name, req.body?.sheets);
      res.status(201).json({ document: summary(doc, "owner") });
    })
  );

  api.get(
    "/documents/:id",
    requireAuth,
    wrap(async (req, res) => {
      const { doc, access } = await loadDoc(db, req.params.id, req.user!, "viewer");
      res.json({
        document: {
          ...summary(doc, access),
          sheets: doc.sheets,
          collaborators: await collaboratorList(db, doc.collaborators),
        },
      });
    })
  );

  api.put(
    "/documents/:id/content",
    requireAuth,
    bigJson,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "editor");
      const baseRevision = req.body?.baseRevision;
      if (!Number.isInteger(baseRevision)) throw badRequest("`baseRevision` wajib diisi (integer).");
      const result = await saveContent(db, config, doc._id, req.body?.sheets, baseRevision, "strict");
      hubRef.hub?.notifyReload(doc._id.toHexString(), result.revision);
      res.json(result);
    })
  );

  api.patch(
    "/documents/:id",
    requireAuth,
    smallJson,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "owner");
      const name = validateName(req.body?.name);
      await db.documents.updateOne({ _id: doc._id }, { $set: { name, updatedAt: new Date() } });
      hubRef.hub?.notifyRenamed(doc._id.toHexString(), name);
      res.json({ ok: true, name });
    })
  );

  api.post(
    "/documents/:id/duplicate",
    requireAuth,
    smallJson,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "viewer");
      const name = req.body?.name ? validateName(req.body.name) : `Salinan ${doc.name}`.slice(0, 200);
      const copy = await duplicateDocument(db, doc, req.user!, name);
      res.status(201).json({ document: summary(copy, "owner") });
    })
  );

  api.put(
    "/documents/:id/collaborators",
    requireAuth,
    smallJson,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "owner");
      const body = parse(
        z.object({
          collaborators: z
            .array(z.object({ email: emailSchema, role: z.enum(["editor", "viewer"]) }))
            .max(100),
        }),
        req.body
      );
      const collaborators = [];
      for (const c of body.collaborators) {
        const u = await db.users.findOne({ email: c.email, disabled: { $ne: true } });
        if (!u) throw badRequest(`Pengguna tidak ditemukan: ${c.email}`);
        if (u._id.equals(doc.ownerId)) continue;
        collaborators.push({ userId: u._id, role: c.role });
      }
      await db.documents.updateOne({ _id: doc._id }, { $set: { collaborators } });
      await hubRef.hub?.refreshAccess(doc._id.toHexString());
      res.json({ collaborators: await collaboratorList(db, collaborators) });
    })
  );

  api.delete(
    "/documents/:id",
    requireAuth,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "owner");
      await db.documents.deleteOne({ _id: doc._id });
      hubRef.hub?.closeDocument(doc._id.toHexString());
      res.status(204).end();
    })
  );

  api.post(
    "/documents/:id/embed-session",
    requireAuth,
    smallJson,
    wrap(async (req, res) => {
      const { doc } = await loadDoc(db, req.params.id, req.user!, "owner");
      const body = parse(
        z.object({ permission: z.enum(["view", "edit"]).default("view"), origin: z.string().max(300) }),
        req.body
      );
      const s = await issueEmbedSession(db, config, doc, {
        permission: body.permission,
        origin: requireOrigin(body.origin),
        subject: req.user!._id.toHexString(),
        name: req.user!.name,
      });
      res.status(201).json({ token: s.token, expiresAt: s.expiresAt });
    })
  );

  api.use("/integration", createIntegrationRouter(db, config, hubRef));
  api.use("/embed", createEmbedRouter(db, config));

  api.use((_req, _res, next) => next(notFound("Endpoint tidak ditemukan.")));
  app.use("/api", api);

  // ---- static frontend ----
  const staticDir = config.staticDir ? path.resolve(config.staticDir) : "";
  if (staticDir && fs.existsSync(path.join(staticDir, "index.html"))) {
    app.use(
      "/assets",
      express.static(path.join(staticDir, "assets"), { immutable: true, maxAge: "1y", fallthrough: false })
    );
    // public, non-sensitive SDK bundle: loadable cross-origin as an ES module from the host website
    app.use("/sdk", (_req, res, next) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      next();
    });
    app.use(express.static(staticDir, { index: false, maxAge: "1h" }));
    app.get(["/embed", "/embed/*"], (_req, res, next) => {
      if (!config.embedEnabled) return next(notFound("Mode embed tidak aktif."));
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(staticDir, "index.html"));
    });
    app.get("*", (req, res, next) => {
      if (!req.accepts("html")) return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(staticDir, "index.html"));
    });
  } else {
    log.warn("static frontend directory not found; only the API is served", { staticDir });
  }

  app.use((_req, _res, next) => next(notFound("Halaman tidak ditemukan.")));

  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    if (res.headersSent) return;
    const anyErr = err as { type?: string; status?: number };
    if (anyErr.type === "entity.too.large") {
      return void res.status(413).json({ error: { code: "payload_too_large", message: "Data terlalu besar." } });
    }
    if (anyErr.type === "entity.parse.failed") {
      return void res.status(400).json({ error: { code: "bad_request", message: "JSON tidak valid." } });
    }
    if (err instanceof HttpError) {
      return void res
        .status(err.status)
        .json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (typeof anyErr.status === "number" && anyErr.status >= 400 && anyErr.status < 500) {
      return void res.status(anyErr.status).json({ error: { code: "not_found", message: "Tidak ditemukan." } });
    }
    log.error("unhandled error", { method: req.method, path: req.path, ...errFields(err) });
    res.status(500).json({ error: { code: "internal_error", message: "Terjadi kesalahan pada server." } });
  };
  app.use(errorHandler);

  return app;
}

function parseUserId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) throw notFound("Pengguna tidak ditemukan.");
  return new ObjectId(id);
}

async function collaboratorList(db: Database, cs: { userId: ObjectId; role: string }[]) {
  if (!cs.length) return [];
  const users = await db.users.find({ _id: { $in: cs.map((c) => c.userId) } }).toArray();
  return cs.flatMap((c) => {
    const u = users.find((x) => x._id.equals(c.userId));
    return u ? [{ userId: u._id.toHexString(), email: u.email, name: u.name, role: c.role }] : [];
  });
}

export async function insertUser(
  db: Database,
  email: string,
  name: string,
  password: string,
  role: "admin" | "user"
): Promise<UserDoc> {
  const now = new Date();
  const user: UserDoc = {
    _id: new ObjectId(),
    email,
    name,
    passwordHash: await hashPassword(password),
    role,
    disabled: false,
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.users.insertOne(user);
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw conflict("Email sudah terdaftar.");
    throw e;
  }
  return user;
}
