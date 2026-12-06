import crypto from "crypto";
import express, { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import type { Config } from "./config";
import type { Database, ExportDoc, SheetData, SpreadsheetDoc } from "./db";
import { createDocument, parseId, saveContent, summary } from "./documents";
import {
  issueEmbedSession,
  loadEmbedDoc,
  requireEmbed,
  requireEmbedEnabled,
  requireOrigin,
} from "./embed";
import { badRequest, conflict, forbidden, HttpError, notFound, unauthorized } from "./errors";
import type { Hub } from "./hub";
import { buildOpenApi } from "./openapi";
import { RateLimiter, sha256 } from "./security";
import { defaultSheets } from "./sheets";
import {
  applyImport,
  canonicalJson,
  ExportConfigError,
  exportWorkbook,
  importIntoSheets,
  ImportMode,
  toCsv,
} from "./shared/export-engine";
import { decryptSecret, deliverWebhook, encryptSecret, findWebhook, publicWebhook, validateDestinationUrl } from "./webhooks";
import type { AuthUser } from "./auth";

const wrap =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw badRequest(
      "Data yang dikirim tidak valid.",
      r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
    );
  }
  return r.data;
}

function rateLimit(limiter: RateLimiter, keyOf: (req: Request) => string): RequestHandler {
  return (req, _res, next) =>
    limiter.check(keyOf(req)) ? next() : next(new HttpError(429, "too_many_requests", "Terlalu banyak permintaan."));
}

// ---------- shared zod schemas ----------
const columnMapping = z.object({
  column: z.string().min(1).max(100),
  field: z.string().min(1).max(100),
  type: z.enum(["string", "integer", "number", "boolean", "date", "auto"]).optional(),
  required: z.boolean().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});

export const exportConfigSchema = z.object({
  sheetName: z.string().max(255).optional(),
  sheetNames: z.union([z.literal(true), z.array(z.string().max(255)).max(200)]).optional(),
  range: z.string().max(50).optional(),
  headerRow: z.number().int().min(0).max(1000000).optional(),
  startRow: z.number().int().min(1).max(1048576).optional(),
  endRow: z.number().int().min(1).max(1048576).optional(),
  skipEmptyRows: z.boolean().optional(),
  columns: z.array(columnMapping).max(500).optional(),
  valueMode: z.enum(["calculated", "formula"]).optional(),
  includeFormulas: z.boolean().optional(),
});

const importSchema = z.object({
  sheetName: z.string().trim().min(1).max(255),
  columns: z.array(z.string().max(200)).max(1000).optional(),
  records: z.array(z.record(z.unknown())).max(200000).optional(),
  rows: z.array(z.array(z.unknown())).max(200000).optional(),
  header: z.boolean().optional(),
  startCell: z.string().max(20).optional(),
});

const importModes = ["createSheet", "replaceSheet", "updateSheet", "replaceRange"] as const;

// ---------- document helpers ----------
export async function importIntoDocument(
  db: Database,
  config: Config,
  hub: Hub | undefined,
  doc: SpreadsheetDoc,
  data: z.infer<typeof importSchema>,
  mode: ImportMode,
  opts: { baseRevision?: number; confirmReplace?: boolean }
) {
  if (opts.baseRevision !== undefined && opts.baseRevision !== doc.revision) {
    throw conflict("Dokumen telah diubah. Muat ulang untuk mendapatkan revisi terbaru.", { currentRevision: doc.revision });
  }
  if (!data.records && !data.rows) throw badRequest("`records` atau `rows` wajib diisi.");
  let outcome;
  try {
    outcome = importIntoSheets(doc.sheets as never, data, mode, () => crypto.randomUUID());
  } catch (e) {
    if (e instanceof ExportConfigError) throw badRequest(e.message);
    throw e;
  }
  const destructive = mode === "replaceSheet" || mode === "replaceRange" || mode === "updateSheet";
  if (destructive && outcome.overwritten > 0 && !opts.confirmReplace) {
    throw conflict("Operasi ini menimpa data yang sudah ada. Kirim `confirmReplace: true` untuk melanjutkan.", {
      requiresConfirmation: true,
      overwrittenCells: outcome.overwritten,
    });
  }
  const sheets = outcome.sheets as SheetData[];
  const result = { rows: outcome.rows, range: outcome.range, overwritten: outcome.overwritten };
  const saved = await saveContent(db, config, doc._id, sheets, doc.revision, "strict");
  hub?.notifyReload(doc._id.toHexString(), saved.revision);
  return { revision: saved.revision, range: result.range, overwrittenCells: result.overwritten, rows: result.rows };
}

function exportView(e: ExportDoc) {
  return {
    exportId: e.exportId,
    documentId: e.documentId.toHexString(),
    documentRevision: e.documentRevision,
    sheetName: e.sheetName,
    range: e.range,
    schemaVersion: e.schemaVersion,
    recordCount: e.recordCount,
    invalidCount: e.invalidCount,
    channel: e.channel,
    status: e.status,
    message: e.message,
    hostRef: e.hostRef,
    webhookId: e.webhookId?.toHexString(),
    attempts: e.attempts.map((a) => ({ at: a.at, status: a.status, error: a.error, ms: a.ms })),
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

// ---------- integration (server-to-server) ----------
type Principal = { kind: "key" } | { kind: "admin"; user: AuthUser };

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: Principal;
    }
  }
}

function integrationAuth(config: Config): RequestHandler {
  const expected = config.integrationApiKey ? crypto.createHash("sha256").update(config.integrationApiKey).digest() : null;
  const failLimiter = new RateLimiter(20, 15 * 60 * 1000);
  return (req, _res, next) => {
    const supplied = req.get("x-integration-key");
    if (supplied) {
      if (!expected) return next(forbidden("Integration API tidak diaktifkan (INTEGRATION_API_KEY kosong)."));
      const got = crypto.createHash("sha256").update(supplied).digest();
      if (!crypto.timingSafeEqual(got, expected)) {
        // only failures count toward the brute-force limit
        if (!failLimiter.check(`fail:${req.ip}`)) return next(new HttpError(429, "too_many_requests", "Terlalu banyak percobaan."));
        return next(unauthorized("API key tidak valid."));
      }
      req.principal = { kind: "key" };
      return next();
    }
    if (req.user?.role === "admin") {
      req.principal = { kind: "admin", user: req.user };
      return next();
    }
    next(unauthorized("Sertakan header X-Integration-Key."));
  };
}

async function ownerForIntegration(db: Database, config: Config, req: Request): Promise<AuthUser> {
  if (req.principal?.kind === "admin") return req.principal.user;
  const admin = await db.users.findOne(
    config.adminEmail ? { email: config.adminEmail } : { role: "admin", disabled: { $ne: true } }
  );
  if (!admin) throw new HttpError(500, "internal_error", "Akun pemilik dokumen integrasi tidak ditemukan.");
  return { _id: admin._id, email: admin.email, name: admin.name, role: admin.role };
}

async function integrationDoc(db: Database, req: Request, id: string): Promise<SpreadsheetDoc> {
  const doc = await db.documents.findOne({ _id: parseId(id) });
  if (!doc) throw notFound("Dokumen tidak ditemukan.");
  // The API key only reaches documents that were created through the integration API.
  if (req.principal?.kind === "key" && !doc.integrationManaged) throw notFound("Dokumen tidak ditemukan.");
  return doc;
}

export function createIntegrationRouter(db: Database, config: Config, hubRef: { hub?: Hub }): Router {
  const r = express.Router();
  const json = express.json({ limit: config.maxDocumentBytes + 1024 * 1024 });
  const small = express.json({ limit: "100kb" });
  const limiter = new RateLimiter(300, 60 * 1000);

  r.get("/openapi.json", (_req, res) => {
    res.json(buildOpenApi(config));
  });

  r.use(rateLimit(limiter, (req) => `int:${req.ip}`));
  r.use(integrationAuth(config));

  r.post(
    "/documents",
    json,
    wrap(async (req, res) => {
      const body = parse(
        z.object({
          name: z.string().trim().min(1).max(200).default("Spreadsheet tanpa judul"),
          externalRef: z.string().max(200).optional(),
          sheets: z.array(z.record(z.unknown())).max(200).optional(),
          data: importSchema.optional(),
        }),
        req.body
      );
      const owner = await ownerForIntegration(db, config, req);
      let sheets: unknown = body.sheets;
      if (!sheets && body.data) {
        const out = applyImport(undefined, body.data, "createSheet");
        sheets = [
          {
            ...defaultSheets()[0],
            name: body.data.sheetName,
            celldata: out.celldata,
            row: Math.max(84, out.rows + 20),
            column: Math.max(60, out.columns + 5),
          },
        ];
      }
      const doc = await createDocument(db, config, owner, body.name, sheets);
      await db.documents.updateOne(
        { _id: doc._id },
        { $set: { integrationManaged: true, ...(body.externalRef ? { externalRef: body.externalRef } : {}) } }
      );
      res.status(201).json({ document: summary(doc, "owner") });
    })
  );

  r.get(
    "/documents/:id",
    wrap(async (req, res) => {
      const doc = await integrationDoc(db, req, req.params.id);
      res.json({ document: { ...summary(doc, "owner"), externalRef: doc.externalRef, sheets: doc.sheets } });
    })
  );

  r.put(
    "/documents/:id/content",
    json,
    wrap(async (req, res) => {
      const doc = await integrationDoc(db, req, req.params.id);
      const baseRevision = req.body?.baseRevision;
      if (!Number.isInteger(baseRevision)) throw badRequest("`baseRevision` wajib diisi (integer).");
      const out = await saveContent(db, config, doc._id, req.body?.sheets, baseRevision, "strict");
      hubRef.hub?.notifyReload(doc._id.toHexString(), out.revision);
      res.json(out);
    })
  );

  r.post(
    "/documents/:id/import",
    json,
    wrap(async (req, res) => {
      const doc = await integrationDoc(db, req, req.params.id);
      const body = parse(
        z.object({
          mode: z.enum(importModes).default("replaceSheet"),
          data: importSchema,
          baseRevision: z.number().int().optional(),
          confirmReplace: z.boolean().optional(),
        }),
        req.body
      );
      res.json(await importIntoDocument(db, config, hubRef.hub, doc, body.data, body.mode, body));
    })
  );

  r.post(
    "/documents/:id/export",
    small,
    wrap(async (req, res) => {
      const doc = await integrationDoc(db, req, req.params.id);
      const body = parse(
        z.object({
          format: z.enum(["records", "array", "csv", "raw"]).default("records"),
          config: exportConfigSchema.default({}),
        }),
        req.body
      );
      if (body.format === "raw") return void res.json({ revision: doc.revision, sheets: doc.sheets });
      let results;
      try {
        results = exportWorkbook(doc.sheets as never, body.config);
      } catch (e) {
        if (e instanceof ExportConfigError) throw badRequest(e.message);
        throw e;
      }
      if (body.format === "csv") {
        res.type("text/csv; charset=utf-8").send(toCsv(results[0]));
        return;
      }
      res.json({
        documentId: doc._id.toHexString(),
        documentRevision: doc.revision,
        schemaVersion: 1,
        sheets: results.map((x) => ({
          sheetName: x.sheetName,
          range: x.range,
          validCount: x.validCount,
          invalidCount: x.invalidCount,
          skippedEmpty: x.skippedEmpty,
          issues: x.issues,
          ...(body.format === "array" ? { headers: x.headers, rows: x.rows } : { records: x.records, rowNumbers: x.rowNumbers }),
        })),
      });
    })
  );

  r.post(
    "/documents/:id/embed-sessions",
    small,
    wrap(async (req, res) => {
      const doc = await integrationDoc(db, req, req.params.id);
      const body = parse(
        z.object({
          permission: z.enum(["view", "edit"]).default("view"),
          origin: z.string().max(300),
          ttlSeconds: z.number().int().min(30).max(3600).optional(),
          user: z.object({ id: z.string().max(100).optional(), name: z.string().max(100).optional() }).optional(),
          allowWebhook: z.boolean().optional(),
        }),
        req.body
      );
      const s = await issueEmbedSession(db, config, doc, {
        permission: body.permission,
        origin: requireOrigin(body.origin),
        ttlSeconds: body.ttlSeconds,
        subject: body.user?.id,
        name: body.user?.name,
        allowWebhook: body.allowWebhook,
      });
      res.status(201).json({
        token: s.token,
        expiresAt: s.expiresAt,
        documentId: doc._id.toHexString(),
        permission: body.permission,
        embedUrl: `${config.appUrl || ""}/embed/${doc._id.toHexString()}`,
      });
    })
  );

  r.delete(
    "/embed-sessions/:jti",
    wrap(async (req, res) => {
      await db.embedSessions.updateOne({ _id: req.params.jti }, { $set: { revoked: true } });
      res.status(204).end();
    })
  );

  // ---- webhook destinations (administrator-managed) ----
  const hookBody = z.object({
    name: z.string().trim().min(1).max(100),
    url: z.string().max(2000),
    secret: z.string().min(16).max(200),
    enabled: z.boolean().default(true),
  });
  r.get(
    "/webhooks",
    wrap(async (_req, res) => {
      res.json({ webhooks: (await db.webhooks.find().sort({ createdAt: 1 }).toArray()).map(publicWebhook) });
    })
  );
  r.post(
    "/webhooks",
    small,
    wrap(async (req, res) => {
      const b = parse(hookBody, req.body);
      validateDestinationUrl(config, b.url);
      const now = new Date();
      const doc = { _id: new ObjectId(), name: b.name, url: b.url, secretEnc: encryptSecret(config, b.secret), enabled: b.enabled, createdAt: now, updatedAt: now };
      try {
        await db.webhooks.insertOne(doc);
      } catch (e) {
        if ((e as { code?: number }).code === 11000) throw conflict("Nama webhook sudah dipakai.");
        throw e;
      }
      res.status(201).json({ webhook: publicWebhook(doc) });
    })
  );
  r.patch(
    "/webhooks/:id",
    small,
    wrap(async (req, res) => {
      const b = parse(hookBody.partial(), req.body);
      const hook = await findWebhook(db, req.params.id);
      if (!hook) throw notFound("Webhook tidak ditemukan.");
      if (b.url !== undefined) validateDestinationUrl(config, b.url);
      const set: Record<string, unknown> = { updatedAt: new Date() };
      if (b.name !== undefined) set.name = b.name;
      if (b.url !== undefined) set.url = b.url;
      if (b.enabled !== undefined) set.enabled = b.enabled;
      if (b.secret !== undefined) set.secretEnc = encryptSecret(config, b.secret);
      await db.webhooks.updateOne({ _id: hook._id }, { $set: set });
      res.json({ webhook: publicWebhook((await db.webhooks.findOne({ _id: hook._id }))!) });
    })
  );
  r.delete(
    "/webhooks/:id",
    wrap(async (req, res) => {
      const hook = await findWebhook(db, req.params.id);
      if (!hook) throw notFound("Webhook tidak ditemukan.");
      await db.webhooks.deleteOne({ _id: hook._id });
      res.status(204).end();
    })
  );

  // ---- export history ----
  r.get(
    "/exports",
    wrap(async (req, res) => {
      const q = parse(
        z.object({
          documentId: z.string().optional(),
          exportId: z.string().max(200).optional(),
          status: z.enum(["pending", "confirmed", "failed"]).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        req.query
      );
      const filter: Record<string, unknown> = {};
      if (q.documentId) {
        const doc = await integrationDoc(db, req, q.documentId);
        filter.documentId = doc._id;
      } else if (req.principal?.kind === "key") {
        const ids = await db.documents.find({ integrationManaged: true }, { projection: { _id: 1 } }).toArray();
        filter.documentId = { $in: ids.map((d) => d._id) };
      }
      if (q.exportId) filter.exportId = q.exportId;
      if (q.status) filter.status = q.status;
      const rows = await db.exports.find(filter).sort({ createdAt: -1 }).limit(q.limit).toArray();
      res.json({ exports: rows.map(exportView) });
    })
  );

  r.use((_req, _res, next) => next(notFound("Endpoint tidak ditemukan.")));
  return r;
}

// ---------- embed API (browser iframe, bearer embed token) ----------
export function createEmbedRouter(db: Database, config: Config): Router {
  const r = express.Router();
  const small = express.json({ limit: "100kb" });
  const big = express.json({ limit: "5mb" });
  const exportLimiter = new RateLimiter(30, 60 * 1000);

  r.get("/config", (_req, res) => {
    res.json({ enabled: config.embedEnabled, allowedOrigins: config.embedEnabled ? config.embedAllowedOrigins : [] });
  });

  r.use(requireEmbedEnabled(config));

  r.get(
    "/document",
    requireEmbed,
    wrap(async (req, res) => {
      const doc = await loadEmbedDoc(db, req, "view");
      res.json({
        document: {
          ...summary(doc, req.embed!.perm === "edit" ? "editor" : "viewer"),
          sheets: doc.sheets,
          collaborators: [],
        },
        session: { permission: req.embed!.perm, expiresAt: req.embed!.exp * 1000, origin: req.embed!.origin, allowWebhook: req.embed!.wh },
      });
    })
  );

  r.get(
    "/webhooks",
    requireEmbed,
    wrap(async (req, res) => {
      if (!req.embed!.wh) return void res.json({ webhooks: [] });
      const rows = await db.webhooks.find({ enabled: true }).sort({ name: 1 }).toArray();
      res.json({ webhooks: rows.map((w) => ({ id: w._id.toHexString(), name: w.name })) });
    })
  );

  r.post(
    "/exports",
    requireEmbed,
    big,
    rateLimit(exportLimiter, (req) => `exp:${req.embed?.jti}`),
    wrap(async (req, res) => {
      const body = parse(
        z.object({
          exportId: z.string().min(8).max(100).regex(/^[A-Za-z0-9._:-]+$/),
          documentRevision: z.number().int().min(0),
          sheetName: z.string().max(255),
          range: z.string().max(50).optional(),
          schemaVersion: z.number().int().min(1).default(1),
          recordCount: z.number().int().min(0),
          invalidCount: z.number().int().min(0).default(0),
          payloadHash: z.string().length(64),
          channel: z.enum(["postMessage", "webhook"]),
          webhookId: z.string().optional(),
          records: z.array(z.record(z.unknown())).max(50000).optional(),
        }),
        req.body
      );
      const doc = await loadEmbedDoc(db, req, "view");
      if (body.documentRevision < doc.revision) {
        throw conflict("Data sudah berubah sejak pratinjau dibuat. Perbarui pratinjau lalu coba lagi.", {
          currentRevision: doc.revision,
          code: "stale_revision",
        });
      }
      if (body.records && sha256(canonicalJson(body.records)) !== body.payloadHash) {
        throw badRequest("payloadHash tidak cocok dengan records.");
      }
      let hook = null;
      if (body.channel === "webhook") {
        if (!req.embed!.wh) throw forbidden("Sesi ini tidak diizinkan memakai webhook.");
        hook = body.webhookId ? await findWebhook(db, body.webhookId) : null;
        if (!hook || !hook.enabled) throw notFound("Tujuan webhook tidak ditemukan.");
        if (!body.records) throw badRequest("`records` wajib untuk channel webhook.");
      }
      const now = new Date();
      const fresh: ExportDoc = {
        _id: new ObjectId(),
        exportId: body.exportId,
        documentId: doc._id,
        documentRevision: body.documentRevision,
        sheetName: body.sheetName,
        range: body.range,
        schemaVersion: body.schemaVersion,
        recordCount: body.recordCount,
        invalidCount: body.invalidCount,
        payloadHash: body.payloadHash,
        channel: body.channel,
        status: "pending",
        webhookId: hook?._id,
        attempts: [],
        sessionId: req.embed!.jti,
        createdAt: now,
        updatedAt: now,
      };
      let exp: ExportDoc = fresh;
      try {
        await db.exports.insertOne(fresh);
      } catch (e) {
        if ((e as { code?: number }).code !== 11000) throw e;
        const prev = await db.exports.findOne({ documentId: doc._id, exportId: body.exportId });
        if (!prev) throw e;
        if (prev.payloadHash !== body.payloadHash || prev.channel !== body.channel) {
          throw conflict("exportId sudah dipakai untuk data yang berbeda.");
        }
        // Same export again: a confirmed one is never re-sent (idempotency); pending/failed may be retried.
        if (prev.status === "confirmed") return void res.json({ duplicate: true, export: exportView(prev) });
        await db.exports.updateOne({ _id: prev._id }, { $set: { status: "pending", updatedAt: now, message: undefined } });
        exp = { ...prev, status: "pending" };
      }

      if (hook && body.records) {
        const out = await deliverWebhook(config, hook, exp.exportId, {
          exportId: exp.exportId,
          documentId: doc._id.toHexString(),
          documentRevision: exp.documentRevision,
          sheetName: exp.sheetName,
          range: exp.range,
          schemaVersion: exp.schemaVersion,
          records: body.records,
        });
        const status = out.ok ? "confirmed" : "failed";
        const message = out.ok ? undefined : `Webhook gagal (${out.status ?? out.attempts.at(-1)?.error ?? "tidak ada respons"}).`;
        await db.exports.updateOne(
          { _id: exp._id },
          { $set: { status, message, updatedAt: new Date() }, $push: { attempts: { $each: out.attempts } } }
        );
        const saved = (await db.exports.findOne({ _id: exp._id }))!;
        return void res.status(out.ok ? 201 : 502).json({ duplicate: false, export: exportView(saved) });
      }
      res.status(201).json({ duplicate: false, export: exportView(exp) });
    })
  );

  r.post(
    "/exports/:exportId/result",
    requireEmbed,
    small,
    wrap(async (req, res) => {
      const body = parse(
        z.object({
          status: z.enum(["confirmed", "failed"]),
          message: z.string().max(500).optional(),
          hostRef: z.string().max(200).optional(),
        }),
        req.body
      );
      const doc = await loadEmbedDoc(db, req, "view");
      const upd = await db.exports.findOneAndUpdate(
        { documentId: doc._id, exportId: req.params.exportId, channel: "postMessage", status: { $ne: "confirmed" } },
        { $set: { status: body.status, message: body.message, hostRef: body.hostRef, updatedAt: new Date() } },
        { returnDocument: "after" }
      );
      if (!upd) {
        const cur = await db.exports.findOne({ documentId: doc._id, exportId: req.params.exportId });
        if (!cur) throw notFound("Export tidak ditemukan.");
        return void res.json({ export: exportView(cur) }); // already confirmed: immutable
      }
      res.json({ export: exportView(upd) });
    })
  );

  r.use((_req, _res, next) => next(notFound("Endpoint tidak ditemukan.")));
  return r;
}

