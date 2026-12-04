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
  createdAt: Date;
  updatedAt: Date;
};

export type Database = {
  client: MongoClient;
  db: Db;
  users: Collection<UserDoc>;
  sessions: Collection<SessionDoc>;
  documents: Collection<SpreadsheetDoc>;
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
    ping: async () => {
      await db.command({ ping: 1 });
    },
    close: () => client.close(),
  };
}
