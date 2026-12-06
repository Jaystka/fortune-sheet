import { MongoClient, Db, Collection, ObjectId } from "mongodb";
import type { Config } from "./config";
import { log } from "./logger";

export type Role = "admin" | "user";
export type DocRole = "editor" | "viewer";

export type UserDoc = {
  _id: ObjectId;
  email: string;
  name: string;
  passwordHash: string;
  role: Role;
  disabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type SessionDoc = {
  _id: string; // sha256 of the token
  userId: ObjectId;
  createdAt: Date;
  expiresAt: Date;
  ip?: string;
  userAgent?: string;
};

export type Collaborator = { userId: ObjectId; role: DocRole };

export type SheetData = Record<string, unknown> & { id: string; name: string };

export type SpreadsheetDoc = {
  _id: ObjectId;
  name: string;
  ownerId: ObjectId;
  collaborators: Collaborator[];
  /** Worksheets in FortuneSheet `celldata` format. */
  sheets: SheetData[];
  /** Increments on every content save. */
  revision: number;
  /** Revision of the last out-of-band replace (REST PUT, import, duplicate). Live saves based on an older revision are rejected. */
  resetRevision: number;
  sizeBytes: number;
  /** Created/managed through the server-to-server integration API. */
  integrationManaged?: boolean;
  /** Free-form reference to a record in the host application. */
  externalRef?: string;
  createdAt: Date;
  updatedAt: Date;
};

export type EmbedSessionDoc = {
  _id: string; // jti
  documentId: ObjectId;
  permission: "view" | "edit";
  origin: string;
  subject?: string;
  name?: string;
  allowWebhook: boolean;
  createdAt: Date;
  expiresAt: Date;
  revoked?: boolean;
};

export type WebhookDoc = {
  _id: ObjectId;
  name: string;
  url: string;
  /** AES-256-GCM encrypted HMAC secret (see webhooks.ts). */
  secretEnc: string;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type DeliveryAttempt = { at: Date; status?: number; error?: string; ms: number };

export type ExportDoc = {
  _id: ObjectId;
  /** Idempotency key supplied by the client (unique per document). */
  exportId: string;
  documentId: ObjectId;
  documentRevision: number;
  sheetName: string;
  range?: string;
  schemaVersion: number;
  recordCount: number;
  invalidCount: number;
  /** sha256 of the canonical records JSON; the records themselves are NOT stored. */
  payloadHash: string;
  channel: "postMessage" | "webhook" | "api";
  status: "pending" | "confirmed" | "failed";
  message?: string;
  hostRef?: string;
  webhookId?: ObjectId;
  attempts: DeliveryAttempt[];
  sessionId?: string;
  createdAt: Date;
  updatedAt: Date;
};

export type Database = {
  client: MongoClient;
  db: Db;
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  documents: Collection<SpreadsheetDoc>;
  embedSessions: Collection<EmbedSessionDoc>;
  webhooks: Collection<WebhookDoc>;
  exports: Collection<ExportDoc>;
  ping: () => Promise<void>;
  close: () => Promise<void>;
};

export async function connectDb(config: Config): Promise<Database> {
  const client = new MongoClient(config.mongodbUri, {
    serverSelectionTimeoutMS: 10000,
    appName: "fortune-sheet-app",
  });
  await client.connect();
  const db = client.db(config.mongodbDatabase);
  await db.command({ ping: 1 });

  const users = db.collection<UserDoc>("users");
  const sessions = db.collection<SessionDoc>("sessions");
  const documents = db.collection<SpreadsheetDoc>("documents");

  const embedSessions = db.collection<EmbedSessionDoc>("embed_sessions");
  const webhooks = db.collection<WebhookDoc>("webhooks");
  const exports = db.collection<ExportDoc>("exports");
  await embedSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 3600 });
  await embedSessions.createIndex({ documentId: 1 });
  await exports.createIndex({ documentId: 1, exportId: 1 }, { unique: true });
  await exports.createIndex({ documentId: 1, createdAt: -1 });
  await webhooks.createIndex({ name: 1 }, { unique: true });
  await users.createIndex({ email: 1 }, { unique: true });
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await sessions.createIndex({ userId: 1 });
  await documents.createIndex({ ownerId: 1, updatedAt: -1 });
  await documents.createIndex({ "collaborators.userId": 1 });
  log.info("mongodb connected", { database: config.mongodbDatabase });

  return {
    client,
    db,
    users,
    sessions,
    documents,
    embedSessions,
    webhooks,
    exports,
    ping: async () => {
      await db.command({ ping: 1 });
    },
    close: () => client.close(),
  };
}
