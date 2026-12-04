import { ObjectId } from "mongodb";
import type { Config } from "./config";
import type { AuthUser } from "./auth";
import type { Database, DocRole, SheetData, SpreadsheetDoc } from "./db";
import { badRequest, conflict, forbidden, notFound, tooLarge } from "./errors";
import { assertSize, defaultSheets, normalizeSheets } from "./sheets";

export type Access = "owner" | DocRole;

export function parseId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/i.test(id)) throw notFound("Dokumen tidak ditemukan.");
  return new ObjectId(id);
}

export function accessOf(doc: Pick<SpreadsheetDoc, "ownerId" | "collaborators">, user: AuthUser): Access | null {
  if (user.role === "admin" || doc.ownerId.equals(user._id)) return "owner";
  const c = doc.collaborators.find((x) => x.userId.equals(user._id));
  return c ? c.role : null;
}

export async function loadDoc(db: Database, id: string, user: AuthUser, need: "viewer" | "editor" | "owner") {
  const doc = await db.documents.findOne({ _id: parseId(id) });
  // 404 (not 403) for documents the user cannot see, to avoid leaking existence.
  if (!doc) throw notFound("Dokumen tidak ditemukan.");
  const access = accessOf(doc, user);
  if (!access) throw notFound("Dokumen tidak ditemukan.");
  const rank = { viewer: 1, editor: 2, owner: 3 } as const;
  if (rank[access] < rank[need]) throw forbidden("Anda tidak memiliki izin untuk tindakan ini.");
  return { doc, access };
}

export function summary(doc: SpreadsheetDoc, access: Access, ownerEmail?: string) {
  return {
    id: doc._id.toHexString(),
    name: doc.name,
    access,
    ownerId: doc.ownerId.toHexString(),
    ...(ownerEmail ? { ownerEmail } : {}),
    revision: doc.revision,
    sizeBytes: doc.sizeBytes,
    sheetCount: doc.sheets?.length ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export async function createDocument(
  db: Database,
  config: Config,
  user: AuthUser,
  name: string,
  rawSheets?: unknown
): Promise<SpreadsheetDoc> {
  const sheets = rawSheets === undefined ? defaultSheets() : normalizeSheets(rawSheets, config.maxDocumentBytes);
  const now = new Date();
  const doc: SpreadsheetDoc = {
    _id: new ObjectId(),
    name,
    ownerId: user._id,
    collaborators: [],
    sheets,
    revision: 1,
    resetRevision: 1,
    sizeBytes: assertSize(sheets, config.maxDocumentBytes),
    createdAt: now,
    updatedAt: now,
  };
  await insertGuarded(db, doc);
  return doc;
}

async function insertGuarded(db: Database, doc: SpreadsheetDoc) {
  try {
    await db.documents.insertOne(doc);
  } catch (e) {
    throw mapMongoSize(e);
  }
}

function mapMongoSize(e: unknown): unknown {
  const code = (e as { code?: number }).code;
  if (code === 10334 || code === 17419 || /BSONObjectTooLarge|too large/i.test(String((e as Error)?.message))) {
    return tooLarge("Dokumen melebihi batas ukuran MongoDB (16 MB).");
  }
  return e;
}

export async function duplicateDocument(db: Database, source: SpreadsheetDoc, user: AuthUser, name: string) {
  const now = new Date();
  const doc: SpreadsheetDoc = {
    _id: new ObjectId(),
    name,
    ownerId: user._id,
    collaborators: [],
    sheets: source.sheets,
    revision: 1,
    resetRevision: 1,
    sizeBytes: source.sizeBytes,
    createdAt: now,
    updatedAt: now,
  };
  await insertGuarded(db, doc);
  return doc;
}

/** Per-document promise chain so saves for one document never interleave. */
const chains = new Map<string, Promise<unknown>>();
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}

export type SaveResult = { revision: number; updatedAt: Date; sizeBytes: number };

/**
 * strict: REST PUT. Succeeds only when baseRevision equals the stored revision (optimistic concurrency).
 *         The resulting revision becomes the new resetRevision so live editors must resync.
 * live:   WebSocket autosave. Accepted unless an out-of-band replace happened after baseRevision.
 */
export function saveContent(
  db: Database,
  config: Config,
  id: ObjectId,
  rawSheets: unknown,
  baseRevision: number,
  mode: "strict" | "live"
): Promise<SaveResult> {
  const sheets = normalizeSheets(rawSheets, config.maxDocumentBytes);
  const sizeBytes = assertSize(sheets, config.maxDocumentBytes);
  return serialize(id.toHexString(), async () => {
    const now = new Date();
    let updated: SpreadsheetDoc | null;
    try {
      if (mode === "strict") {
        updated = await db.documents.findOneAndUpdate(
          { _id: id, revision: baseRevision },
          [
            {
              $set: {
                sheets: { $literal: sheets },
                sizeBytes,
                updatedAt: now,
                revision: { $add: ["$revision", 1] },
                resetRevision: { $add: ["$revision", 1] },
              },
            },
          ],
          { returnDocument: "after", projection: { revision: 1, updatedAt: 1, sizeBytes: 1 } }
        );
      } else {
        updated = await db.documents.findOneAndUpdate(
          { _id: id, resetRevision: { $lte: baseRevision } },
          { $set: { sheets: sheets as SheetData[], sizeBytes, updatedAt: now }, $inc: { revision: 1 } },
          { returnDocument: "after", projection: { revision: 1, updatedAt: 1, sizeBytes: 1 } }
        );
      }
    } catch (e) {
      throw mapMongoSize(e);
    }
    if (!updated) {
      const cur = await db.documents.findOne({ _id: id }, { projection: { revision: 1 } });
      if (!cur) throw notFound("Dokumen tidak ditemukan.");
      throw conflict("Dokumen telah diubah di tempat lain. Muat ulang untuk mendapatkan versi terbaru.", {
        currentRevision: cur.revision,
      });
    }
    return { revision: updated.revision, updatedAt: updated.updatedAt, sizeBytes: updated.sizeBytes };
  });
}

export function validateName(v: unknown): string {
  if (typeof v !== "string") throw badRequest("Nama dokumen wajib diisi.");
  const n = v.trim();
  if (!n || n.length > 200) throw badRequest("Nama dokumen harus 1–200 karakter.");
  return n;
}
