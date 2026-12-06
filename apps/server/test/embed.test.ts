import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { AddressInfo } from "net";
import { WebSocket } from "ws";
import { loadConfig, Config } from "../src/config";
import { connectDb, Database } from "../src/db";
import { createApp } from "../src/app";
import { ensureAdmin } from "../src/bootstrap";
import { Hub } from "../src/hub";
import { setLogLevel } from "../src/logger";
import { signEmbedToken } from "../src/embed";
import { canonicalJson } from "../src/shared/export-engine";
import { sha256 } from "../src/security";
import { verifyWebhookSignature } from "../src/webhooks";

const URI = process.env.MONGODB_URI_TEST;
const skip = !URI;

const ORIGIN = "https://app.example.com";
const KEY = "k".repeat(48);
const SECRET = "e".repeat(48);
const HOOK_SECRET = "hook-secret-hook-secret";
const ADMIN = { email: "admin@example.com", password: "admin-password-123" };

let db: Database;
let config: Config;
let server: http.Server;
let hub: Hub;
let base = "";
let dbName = "";
let staticDir = "";
let receiver: http.Server;
let receiverUrl = "";
const received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let receiverStatuses: number[] = [];

async function call(method: string, p: string, o: { body?: unknown; headers?: Record<string, string>; cookie?: string } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}
const integ = (m: string, p: string, body?: unknown) => call(m, `/api/integration${p}`, { body, headers: { "x-integration-key": KEY } });
const embed = (m: string, p: string, token: string, body?: unknown) => call(m, `/api/embed${p}`, { body, headers: { authorization: `Bearer ${token}` } });

async function newDoc(data?: unknown) {
  const r = await integ("POST", "/documents", {
    name: "Stok",
    data: data ?? {
      sheetName: "Sheet1",
      columns: ["Code", "Product", "Quantity", "Price"],
      records: [
        { Code: "P001", Product: "Book", Quantity: 20, Price: 5000 },
        { Code: "P002", Product: "Pencil", Quantity: 50, Price: 2000 },
      ],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.document.id as string;
}
async function session(id: string, permission: "view" | "edit" = "edit", extra: object = {}) {
  const r = await integ("POST", `/documents/${id}/embed-sessions`, { origin: ORIGIN, permission, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.token as string;
}

function openWs(docId: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws?doc=${docId}`, ["fs-embed", token], { origin: base });
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_r, res) => reject(new Error(`status ${res.statusCode}`)));
    ws.once("error", reject);
  });
}
function wsRequest(ws: WebSocket, msg: object, expect: string[]): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("ws timeout")), 4000);
    const on = (raw: any) => {
      const m = JSON.parse(raw.toString());
      if (expect.includes(m.req)) {
        clearTimeout(t);
        ws.off("message", on);
        resolve(m);
      }
    };
    ws.on("message", on);
    ws.send(JSON.stringify(msg));
  });
}

before(async () => {
  if (skip) return;
  setLogLevel("error");
  dbName = `fortune_embed_test_${Date.now()}`;
  staticDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-static-"));
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>t</title>");
  fs.mkdirSync(path.join(staticDir, "assets"));
  config = loadConfig({
    MONGODB_URI: URI,
    MONGODB_DATABASE: dbName,
    SESSION_SECRET: "x".repeat(48),
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    LOG_LEVEL: "error",
    STATIC_DIR: staticDir,
    EMBED_ENABLED: "true",
    EMBED_ALLOWED_ORIGINS: ORIGIN,
    EMBED_TOKEN_SECRET: SECRET,
    EMBED_TOKEN_TTL_SECONDS: "300",
    INTEGRATION_API_KEY: KEY,
    WEBHOOK_ALLOW_INSECURE: "true",
    WEBHOOK_TIMEOUT_MS: "2000",
  } as NodeJS.ProcessEnv);
  db = await connectDb(config);
  await ensureAdmin(db, config);
  const ref: { hub?: Hub } = {};
  server = http.createServer(createApp(db, config, ref));
  hub = new Hub(db, config);
  ref.hub = hub;
  hub.attach(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = receiverStatuses.shift() ?? 200;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
});

after(async () => {
  if (skip) return;
  await hub.close();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await new Promise((r) => receiver.close(r));
  await db.db.dropDatabase();
  await db.close();
  fs.rmSync(staticDir, { recursive: true, force: true });
});

test("framing: standalone pages forbid framing, /embed allows ONLY the configured origins", { skip }, async () => {
  const root = await call("GET", "/");
  assert.equal(root.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.equal(root.headers.get("content-security-policy"), "frame-ancestors 'self'");
  const e = await call("GET", "/embed/abc");
  assert.equal(e.status, 200);
  assert.equal(e.headers.get("x-frame-options"), null);
  assert.equal(e.headers.get("content-security-policy"), `frame-ancestors 'self' ${ORIGIN}`);
  assert.equal((await call("GET", "/embed")).status, 200);
  const cfg = await call("GET", "/api/embed/config");
  assert.deepEqual(cfg.json, { enabled: true, allowedOrigins: [ORIGIN] });
});

test("embed disabled: /embed and the embed API are 404 and sessions cannot be issued", { skip }, async () => {
  const off = loadConfig({ ...process.env, MONGODB_URI: URI, SESSION_SECRET: "x".repeat(48), STATIC_DIR: staticDir, INTEGRATION_API_KEY: KEY, LOG_LEVEL: "error" } as NodeJS.ProcessEnv);
  const s = http.createServer(createApp(db, off, {}));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${b}/embed/x`)).status, 404);
    assert.equal((await (await fetch(`${b}/api/embed/config`)).json() as any).enabled, false);
    assert.equal((await fetch(`${b}/api/embed/document`, { headers: { authorization: "Bearer abc.def.ghi" } })).status, 404);
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test("integration API requires the API key; browsers/other credentials are rejected", { skip }, async () => {
  assert.equal((await call("GET", "/api/integration/exports")).status, 401);
  assert.equal((await call("GET", "/api/integration/exports", { headers: { "x-integration-key": "wrong".repeat(10) } })).status, 401);
  assert.equal((await integ("GET", "/exports")).status, 200);
  const spec = await call("GET", "/api/integration/openapi.json");
  assert.equal(spec.status, 200);
  assert.equal(spec.json.openapi, "3.0.3");
  assert.ok(spec.json.paths["/documents/{id}/embed-sessions"]);
});

test("embed session: allowed origin only, document-scoped, validated payloads", { skip }, async () => {
  const id = await newDoc();
  const bad = await integ("POST", `/documents/${id}/embed-sessions`, { origin: "https://evil.example", permission: "edit" });
  assert.equal(bad.status, 403);
  assert.equal((await integ("POST", `/documents/${id}/embed-sessions`, { origin: "not a url" })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/embed-sessions`, { origin: ORIGIN, permission: "root" })).status, 400);
  assert.equal((await integ("POST", `/documents/zzz/embed-sessions`, { origin: ORIGIN })).status, 404);

  const token = await session(id, "edit");
  const doc = await embed("GET", "/document", token);
  assert.equal(doc.status, 200);
  assert.equal(doc.json.document.id, id);
  assert.equal(doc.json.document.access, "editor");
  assert.equal(doc.json.session.permission, "edit");
  assert.ok(!JSON.stringify(doc.json).includes(SECRET));
});

test("embed tokens: missing, malformed, tampered, expired, revoked and wrong-secret tokens are rejected", { skip }, async () => {
  const id = await newDoc();
  const token = await session(id);
  assert.equal((await call("GET", "/api/embed/document")).status, 401);
  assert.equal((await embed("GET", "/document", "abc.def.ghi")).status, 401);
  const [h, p, s] = token.split(".");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, perm: "edit", doc: "a".repeat(24) })).toString("base64url");
  assert.equal((await embed("GET", "/document", `${h}.${forged}.${s}`)).status, 401);
  const expired = signEmbedToken(SECRET, { ...claims, exp: Math.floor(Date.now() / 1000) - 5 });
  assert.equal((await embed("GET", "/document", expired)).status, 401);
  // validly signed but never issued (no session record) => rejected
  const unissued = signEmbedToken(SECRET, { ...claims, jti: "never-issued" });
  assert.equal((await embed("GET", "/document", unissued)).status, 401);
  // signed for an origin that is not (or no longer) allowed
  const rec = await db.embedSessions.insertOne({ _id: "o1", documentId: (await db.documents.findOne({}, { projection: { _id: 1 } }))!._id, permission: "edit", origin: "https://evil.example", allowWebhook: false, createdAt: new Date(), expiresAt: new Date(Date.now() + 60000) });
  assert.ok(rec.acknowledged);
  assert.equal((await embed("GET", "/document", signEmbedToken(SECRET, { ...claims, jti: "o1", origin: "https://evil.example" }))).status, 401);
  // revocation
  assert.equal((await embed("GET", "/document", token)).status, 200);
  assert.equal((await integ("DELETE", `/embed-sessions/${claims.jti}`)).status, 204);
  assert.equal((await embed("GET", "/document", token)).status, 401);
  // token TTL is capped by EMBED_TOKEN_TTL_SECONDS
  const long = await integ("POST", `/documents/${id}/embed-sessions`, { origin: ORIGIN, ttlSeconds: 3600 });
  const c2 = JSON.parse(Buffer.from(long.json.token.split(".")[1], "base64url").toString());
  assert.ok(c2.exp - c2.iat <= 300);
  // an embed token grants nothing on the standalone API
  assert.equal((await call("GET", "/api/documents", { headers: { authorization: `Bearer ${long.json.token}` } })).status, 401);
});

test("document permissions: the API key only reaches integration-managed documents", { skip }, async () => {
  const admin = (await call("POST", "/api/auth/login", { body: ADMIN })).headers.get("set-cookie")!.split(";")[0];
  await call("POST", "/api/users", { cookie: admin, body: { email: "u@example.com", password: "user-password-1", name: "U" } });
  const u = (await call("POST", "/api/auth/login", { body: { email: "u@example.com", password: "user-password-1" } })).headers.get("set-cookie")!.split(";")[0];
  const mine = (await call("POST", "/api/documents", { cookie: u, body: { name: "Pribadi" } })).json.document.id;
  assert.equal((await integ("GET", `/documents/${mine}`)).status, 404);
  assert.equal((await integ("POST", `/documents/${mine}/embed-sessions`, { origin: ORIGIN })).status, 404);
  // an ordinary user cannot use the integration API with a session cookie
  assert.equal((await call("GET", "/api/integration/exports", { cookie: u })).status, 401);
  // owner can mint an embed session for their own document from the app, other users cannot
  const ok = await call("POST", `/api/documents/${mine}/embed-session`, { cookie: u, body: { origin: ORIGIN, permission: "view" } });
  assert.equal(ok.status, 201);
  const other = (await call("POST", "/api/documents", { cookie: admin, body: { name: "Admin doc" } })).json.document.id;
  assert.equal((await call("POST", `/api/documents/${other}/embed-session`, { cookie: u, body: { origin: ORIGIN } })).status, 404);
});

test("realtime/autosave over WebSocket with the token: scoped to its document, viewers cannot write, content persists in MongoDB", { skip }, async () => {
  const id = await newDoc();
  const other = await newDoc();
  const editTok = await session(id, "edit", { user: { id: "42", name: "Budi" } });
  const viewTok = await session(id, "view");
  await assert.rejects(openWs(other, editTok), /403/);
  await assert.rejects(openWs(id, "forged.token.here"), /401/);
  // no token in the URL, plain connection without cookie/token is refused
  await assert.rejects(new Promise((res, rej) => { const w = new WebSocket(`${base.replace("http", "ws")}/ws?doc=${id}`, { origin: base }); w.once("open", res); w.once("unexpected-response", (_r, r) => rej(new Error(String(r.statusCode)))); w.once("error", rej); }), /401/);

  const ws = await openWs(id, editTok);
  const first = await wsRequest(ws, { req: "getData" }, ["getData"]);
  assert.equal(first.access, "editor");
  const sheets = first.data;
  sheets[0].celldata.push({ r: 5, c: 0, v: { v: "ZZZ", m: "ZZZ" } });
  const saved = await wsRequest(ws, { req: "save", saveId: 1, baseRevision: first.revision, sheets }, ["saved", "saveRejected"]);
  assert.equal(saved.req, "saved");
  ws.close();
  const persisted = await integ("GET", `/documents/${id}`);
  assert.ok(persisted.json.document.sheets[0].celldata.some((c: any) => c.v.v === "ZZZ"));
  assert.equal(persisted.json.document.revision, saved.revision);

  const vws = await openWs(id, viewTok);
  const vd = await wsRequest(vws, { req: "getData" }, ["getData"]);
  assert.equal(vd.access, "viewer");
  const rej = await wsRequest(vws, { req: "save", saveId: 2, baseRevision: vd.revision, sheets: vd.data }, ["saveRejected"]);
  assert.equal(rej.reason, "forbidden");
  vws.close();

  // revoked sessions stop working on a live socket
  const rt = await session(id, "edit");
  const rws = await openWs(id, rt);
  const claims = JSON.parse(Buffer.from(rt.split(".")[1], "base64url").toString());
  await integ("DELETE", `/embed-sessions/${claims.jti}`);
  const closed = new Promise<number>((r) => rws.once("close", (c) => r(c)));
  rws.send(JSON.stringify({ req: "getData" }));
  assert.equal(await closed, 4401);
});

test("structured import: create/replace/update/range with explicit confirmation and stale-revision protection", { skip }, async () => {
  const id = await newDoc();
  const data = { sheetName: "Sheet1", columns: ["code", "qty"], records: [{ code: "A", qty: 1 }] };
  // destructive replace needs confirmation
  const need = await integ("POST", `/documents/${id}/import`, { mode: "replaceSheet", data });
  assert.equal(need.status, 409);
  assert.equal(need.json.error.details.requiresConfirmation, true);
  assert.ok(need.json.error.details.overwrittenCells > 0);
  const cur = (await integ("GET", `/documents/${id}`)).json.document;
  assert.equal(cur.sheets[0].celldata.length > 4, true, "nothing was overwritten");
  // stale revision
  assert.equal((await integ("POST", `/documents/${id}/import`, { mode: "replaceSheet", confirmReplace: true, baseRevision: cur.revision + 5, data })).status, 409);
  const ok = await integ("POST", `/documents/${id}/import`, { mode: "replaceSheet", confirmReplace: true, data });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.revision, cur.revision + 1);
  // new sheet needs no confirmation; duplicate name is a conflict
  const inv = { sheetName: "Inventory", columns: ["code"], records: [{ code: "X" }] };
  assert.equal((await integ("POST", `/documents/${id}/import`, { mode: "createSheet", data: inv })).status, 200);
  assert.equal((await integ("POST", `/documents/${id}/import`, { mode: "createSheet", data: inv })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/import`, { mode: "updateSheet", data: { sheetName: "Nope", rows: [[1]] } })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/import`, { data: { sheetName: "S" } })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/import`, { mode: "bogus", data: inv })).status, 400);
  const after = (await integ("GET", `/documents/${id}`)).json.document;
  assert.deepEqual(after.sheets.map((s: any) => s.name), ["Sheet1", "Inventory"]);
});

test("structured export through the API: records, calculated formulas, csv and errors", { skip }, async () => {
  const id = await newDoc();
  const cur = (await integ("GET", `/documents/${id}`)).json.document;
  cur.sheets[0].celldata.push(
    { r: 3, c: 0, v: { v: "P003", m: "P003" } }, { r: 3, c: 2, v: { v: 7, m: "7", f: "=3+4" } }, { r: 3, c: 3, v: { v: "#DIV/0!", m: "#DIV/0!", f: "=1/0" } }
  );
  assert.equal((await integ("PUT", `/documents/${id}/content`, { baseRevision: cur.revision, sheets: cur.sheets })).status, 200);
  const cfg = {
    headerRow: 1, startRow: 2,
    columns: [
      { column: "A", field: "code", type: "string", required: true }, { column: "B", field: "product", type: "string" },
      { column: "C", field: "quantity", type: "integer" }, { column: "D", field: "price", type: "number" },
    ],
  };
  const r = await integ("POST", `/documents/${id}/export`, { format: "records", config: cfg });
  assert.equal(r.status, 200);
  const sh = r.json.sheets[0];
  assert.deepEqual(sh.records[0], { code: "P001", product: "Book", quantity: 20, price: 5000 });
  assert.equal(sh.records[2].quantity, 7);
  assert.equal(sh.invalidCount, 1);
  assert.equal(sh.issues[0].code, "formula_error");
  const csv = await fetch(`${base}/api/integration/documents/${id}/export`, { method: "POST", headers: { "x-integration-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ format: "csv", config: { headerRow: 1 } }) });
  assert.match(await csv.text(), /^code,product,quantity,price\r\nP001,Book,20,5000/);
  assert.equal((await integ("POST", `/documents/${id}/export`, { config: { range: "D5:A1" } })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/export`, { config: { columns: [{ column: "A" }] } })).status, 400);
  assert.equal((await integ("POST", `/documents/${id}/export`, { format: "raw" })).json.sheets[0].name, "Sheet1");
});

function exportBody(id: string, revision: number, records: any[], over: object = {}) {
  return {
    exportId: `exp_${Math.random().toString(36).slice(2)}_test`,
    documentRevision: revision,
    sheetName: "Sheet1",
    range: "A2:D3",
    schemaVersion: 1,
    recordCount: records.length,
    invalidCount: 0,
    payloadHash: sha256(canonicalJson(records)),
    channel: "postMessage",
    ...over,
  };
}

test("postMessage export lifecycle: pending -> host confirmation, idempotent, immutable once confirmed, stale protected", { skip }, async () => {
  const id = await newDoc();
  const tok = await session(id, "edit");
  const rev = (await embed("GET", "/document", tok)).json.document.revision;
  const records = [{ code: "P001" }];
  const body = exportBody(id, rev, records);

  const created = await embed("POST", "/exports", tok, body);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.export.status, "pending");
  assert.ok(!JSON.stringify(created.json).includes("P001"), "records are never persisted/echoed");
  // retry while pending is allowed and does not duplicate the record
  assert.equal((await embed("POST", "/exports", tok, body)).status, 201);
  assert.equal(await db.exports.countDocuments({ exportId: body.exportId }), 1);
  // same id with different data is refused
  assert.equal((await embed("POST", "/exports", tok, { ...body, payloadHash: sha256("other") })).status, 409);
  // host says failure => failed, then a retry (same id) is allowed
  const failed = await embed("POST", `/exports/${body.exportId}/result`, tok, { status: "failed", message: "DB down" });
  assert.equal(failed.json.export.status, "failed");
  assert.equal((await embed("POST", "/exports", tok, body)).status, 201);
  const done = await embed("POST", `/exports/${body.exportId}/result`, tok, { status: "confirmed", hostRef: "batch-1" });
  assert.equal(done.json.export.status, "confirmed");
  // confirmed => never sent twice, status cannot be flipped back
  const dup = await embed("POST", "/exports", tok, body);
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  const flip = await embed("POST", `/exports/${body.exportId}/result`, tok, { status: "failed" });
  assert.equal(flip.json.export.status, "confirmed");
  assert.equal((await embed("POST", `/exports/nonexistent-id/result`, tok, { status: "confirmed" })).status, 404);

  // stale revision: someone saved after the preview was built
  const cur = (await integ("GET", `/documents/${id}`)).json.document;
  await integ("PUT", `/documents/${id}/content`, { baseRevision: cur.revision, sheets: cur.sheets });
  const stale = await embed("POST", "/exports", tok, exportBody(id, rev, records));
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.details.code, "stale_revision");
  // validation
  assert.equal((await embed("POST", "/exports", tok, { ...exportBody(id, rev + 5, records), exportId: "short" })).status, 400);
  assert.equal((await embed("POST", "/exports", tok, { ...exportBody(id, rev + 5, records), channel: "ftp" })).status, 400);

  const hist = await integ("GET", `/exports?documentId=${id}`);
  assert.equal(hist.json.exports.find((e: any) => e.exportId === body.exportId).status, "confirmed");
  assert.equal(hist.json.exports.find((e: any) => e.exportId === body.exportId).hostRef, "batch-1");
});

test("a token for document A cannot read or export for document B", { skip }, async () => {
  const a = await newDoc();
  const b = await newDoc();
  const tokA = await session(a);
  assert.equal((await embed("GET", "/document", tokA)).json.document.id, a);
  const revB = (await integ("GET", `/documents/${b}`)).json.document.revision;
  await embed("POST", "/exports", tokA, exportBody(b, revB, []));
  assert.equal(await db.exports.countDocuments({ documentId: new (require("mongodb").ObjectId)(b) }), 0);
});

test("webhooks: admin-managed destinations, SSRF/https validation, HMAC signature, retries, delivery history", { skip }, async () => {
  assert.equal((await integ("POST", "/webhooks", { name: "x", url: "ftp://a.b/c", secret: HOOK_SECRET })).status, 400);
  assert.equal((await integ("POST", "/webhooks", { name: "x", url: "https://u:p@a.b/c", secret: HOOK_SECRET })).status, 400);
  assert.equal((await integ("POST", "/webhooks", { name: "x", url: receiverUrl, secret: "short" })).status, 400);
  const created = await integ("POST", "/webhooks", { name: "erp", url: receiverUrl, secret: HOOK_SECRET });
  assert.equal(created.status, 201);
  assert.ok(!JSON.stringify(created.json).includes(HOOK_SECRET));
  assert.equal((await integ("POST", "/webhooks", { name: "erp", url: receiverUrl, secret: HOOK_SECRET })).status, 409);
  const hookId = created.json.webhook.id;
  const stored = await db.webhooks.findOne({});
  assert.ok(!JSON.stringify(stored).includes(HOOK_SECRET), "secret is encrypted at rest");

  const id = await newDoc();
  const plain = await session(id, "edit");
  const wh = await session(id, "edit", { allowWebhook: true });
  assert.deepEqual((await embed("GET", "/webhooks", plain)).json.webhooks, []);
  assert.deepEqual((await embed("GET", "/webhooks", wh)).json.webhooks, [{ id: hookId, name: "erp" }]);
  const rev = (await embed("GET", "/document", wh)).json.document.revision;
  const records = [{ code: "P001", quantity: 20 }];

  // sessions without the webhook claim cannot use the channel
  assert.equal((await embed("POST", "/exports", plain, exportBody(id, rev, records, { channel: "webhook", webhookId: hookId, records }))).status, 403);
  // records must match the declared hash
  assert.equal((await embed("POST", "/exports", wh, exportBody(id, rev, records, { channel: "webhook", webhookId: hookId, records: [{ code: "tampered" }] }))).status, 400);

  // first attempt 500 then 200 => retried and confirmed
  received.length = 0;
  receiverStatuses = [500, 200];
  const body = exportBody(id, rev, records, { channel: "webhook", webhookId: hookId, records });
  const ok = await embed("POST", "/exports", wh, body);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.export.status, "confirmed");
  assert.equal(ok.json.export.attempts.length, 2);
  assert.equal(received.length, 2);
  const r = received[1];
  assert.equal(r.headers["idempotency-key"], body.exportId);
  assert.ok(verifyWebhookSignature(HOOK_SECRET, { timestamp: String(r.headers["x-fortunesheet-timestamp"]), eventId: String(r.headers["x-fortunesheet-event-id"]), signature: String(r.headers["x-fortunesheet-signature"]) }, r.body));
  const parsed = JSON.parse(r.body);
  assert.equal(parsed.eventId, r.headers["x-fortunesheet-event-id"]);
  assert.equal(parsed.documentRevision, rev);
  assert.deepEqual(parsed.records, records);
  assert.notEqual(received[0].headers["x-fortunesheet-event-id"], undefined);
  // delivering again after success is a no-op
  received.length = 0;
  assert.equal((await embed("POST", "/exports", wh, body)).json.duplicate, true);
  assert.equal(received.length, 0);

  // permanent 4xx => not retried, recorded as failed with status
  receiverStatuses = [400];
  received.length = 0;
  const bad = await embed("POST", "/exports", wh, exportBody(id, rev, records, { channel: "webhook", webhookId: hookId, records }));
  assert.equal(bad.status, 502);
  assert.equal(bad.json.export.status, "failed");
  assert.equal(received.length, 1);

  // disabling a destination removes it from the browser's list
  await integ("PATCH", `/webhooks/${hookId}`, { enabled: false });
  assert.deepEqual((await embed("GET", "/webhooks", wh)).json.webhooks, []);
  assert.equal((await integ("DELETE", `/webhooks/${hookId}`)).status, 204);
});

test("autosave never writes business records: no export is created by saving", { skip }, async () => {
  const id = await newDoc();
  const before = await db.exports.countDocuments({});
  const cur = (await integ("GET", `/documents/${id}`)).json.document;
  await integ("PUT", `/documents/${id}/content`, { baseRevision: cur.revision, sheets: cur.sheets });
  assert.equal(await db.exports.countDocuments({}), before);
});
