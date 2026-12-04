import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import { AddressInfo } from "net";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config";
import { connectDb, Database } from "../src/db";
import { createApp } from "../src/app";
import { ensureAdmin } from "../src/bootstrap";
import { Hub } from "../src/hub";
import { setLogLevel } from "../src/logger";

const URI = process.env.MONGODB_URI_TEST;
const skip = !URI;

let db: Database;
let server: http.Server;
let hub: Hub;
let base = "";
let dbName = "";

const ADMIN = { email: "admin@example.com", password: "admin-password-123" };

async function call(method: string, path: string, opts: { body?: unknown; cookie?: string; origin?: string } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.origin ? { origin: opts.origin } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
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

async function login(email: string, password: string) {
  const r = await call("POST", "/api/auth/login", { body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const set = r.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly/i);
  return set.split(";")[0];
}

before(async () => {
  if (skip) return;
  setLogLevel("error");
  dbName = `fortune_test_${Date.now()}`;
  const config = loadConfig({
    MONGODB_URI: URI,
    MONGODB_DATABASE: dbName,
    SESSION_SECRET: "x".repeat(48),
    ADMIN_EMAIL: ADMIN.email,
    ADMIN_PASSWORD: ADMIN.password,
    MAX_DOCUMENT_BYTES: String(200 * 1024),
    LOG_LEVEL: "error",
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
});

after(async () => {
  if (skip) return;
  await hub.close();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await db.db.dropDatabase();
  await db.close();
});

test("health and readiness", { skip }, async () => {
  assert.equal((await call("GET", "/health")).status, 200);
  const r = await call("GET", "/ready");
  assert.equal(r.status, 200);
  assert.equal(r.json.mongodb, "up");
});

test("auth: unauthenticated access is rejected, registration disabled", { skip }, async () => {
  assert.equal((await call("GET", "/api/documents")).status, 401);
  assert.equal((await call("GET", "/api/auth/me")).status, 401);
  assert.equal((await call("POST", "/api/auth/register", { body: { email: "a@b.co", password: "longpassword1", name: "A" } })).status, 403);
  assert.equal((await call("POST", "/api/auth/login", { body: { email: ADMIN.email, password: "nope" } })).status, 401);
  assert.equal((await call("POST", "/api/auth/login", { body: { email: ADMIN.email, password: ADMIN.password }, origin: "https://evil.example" })).status, 403);
});

test("document lifecycle, optimistic concurrency, permissions", { skip }, async () => {
  const admin = await login(ADMIN.email, ADMIN.password);
  const me = await call("GET", "/api/auth/me", { cookie: admin });
  assert.equal(me.json.user.role, "admin");

  // admin creates two users
  for (const n of ["alice", "bob"]) {
    const r = await call("POST", "/api/users", { cookie: admin, body: { email: `${n}@example.com`, password: `${n}-password-1`, name: n } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }
  const alice = await login("alice@example.com", "alice-password-1");
  const bob = await login("bob@example.com", "bob-password-1");
  assert.equal((await call("GET", "/api/users", { cookie: alice })).status, 403);

  // create / list / get
  const created = await call("POST", "/api/documents", { cookie: alice, body: { name: "Laporan" } });
  assert.equal(created.status, 201);
  const id = created.json.document.id;
  assert.equal((await call("GET", "/api/documents", { cookie: alice })).json.documents.length, 1);
  assert.equal((await call("GET", "/api/documents", { cookie: bob })).json.documents.length, 0);
  // non-collaborator: 404, not 403
  assert.equal((await call("GET", `/api/documents/${id}`, { cookie: bob })).status, 404);
  assert.equal((await call("DELETE", `/api/documents/${id}`, { cookie: bob })).status, 404);

  const got = await call("GET", `/api/documents/${id}`, { cookie: alice });
  assert.equal(got.json.document.revision, 1);
  const sheets = got.json.document.sheets;
  sheets[0].celldata = [{ r: 0, c: 0, v: { v: 42, m: "42", f: "=40+2" } }];

  // strict save
  const ok = await call("PUT", `/api/documents/${id}/content`, { cookie: alice, body: { baseRevision: 1, sheets } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.revision, 2);
  // stale save is rejected, nothing overwritten
  const stale = await call("PUT", `/api/documents/${id}/content`, { cookie: alice, body: { baseRevision: 1, sheets: [{ id: "z", name: "Z", celldata: [] }] } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.details.currentRevision, 2);
  const again = await call("GET", `/api/documents/${id}`, { cookie: alice });
  assert.equal(again.json.document.sheets[0].celldata[0].v.v, 42);

  // size limit
  const big = [{ id: "b", name: "Big", celldata: [{ r: 0, c: 0, v: { v: "x".repeat(300 * 1024) } }] }];
  assert.equal((await call("PUT", `/api/documents/${id}/content`, { cookie: alice, body: { baseRevision: 2, sheets: big } })).status, 413);
  // invalid
  assert.equal((await call("PUT", `/api/documents/${id}/content`, { cookie: alice, body: { baseRevision: 2, sheets: "x" } })).status, 400);

  // sharing: viewer can read but not write/rename/delete
  const share = await call("PUT", `/api/documents/${id}/collaborators`, { cookie: alice, body: { collaborators: [{ email: "bob@example.com", role: "viewer" }] } });
  assert.equal(share.status, 200);
  assert.equal((await call("GET", `/api/documents/${id}`, { cookie: bob })).status, 200);
  assert.equal((await call("PUT", `/api/documents/${id}/content`, { cookie: bob, body: { baseRevision: 2, sheets } })).status, 403);
  assert.equal((await call("PATCH", `/api/documents/${id}`, { cookie: bob, body: { name: "x" } })).status, 403);
  assert.equal((await call("DELETE", `/api/documents/${id}`, { cookie: bob })).status, 403);
  await call("PUT", `/api/documents/${id}/collaborators`, { cookie: alice, body: { collaborators: [{ email: "bob@example.com", role: "editor" }] } });
  assert.equal((await call("PUT", `/api/documents/${id}/content`, { cookie: bob, body: { baseRevision: 2, sheets } })).status, 200);

  // rename + duplicate + admin sees all
  assert.equal((await call("PATCH", `/api/documents/${id}`, { cookie: alice, body: { name: "Baru" } })).status, 200);
  const dup = await call("POST", `/api/documents/${id}/duplicate`, { cookie: bob, body: {} });
  assert.equal(dup.status, 201);
  assert.equal(dup.json.document.access, "owner");
  assert.equal((await call("GET", "/api/documents?all=1", { cookie: admin })).json.documents.length, 2);

  // persisted in mongo
  const raw = await db.documents.findOne({ name: "Baru" });
  assert.equal((raw!.sheets[0].celldata as any[])[0].v.f, "=40+2");

  assert.equal((await call("DELETE", `/api/documents/${id}`, { cookie: alice })).status, 204);
  assert.equal((await call("GET", `/api/documents/${id}`, { cookie: alice })).status, 404);

  // logout invalidates the session
  assert.equal((await call("POST", "/api/auth/logout", { cookie: bob })).status, 200);
  assert.equal((await call("GET", "/api/documents", { cookie: bob })).status, 401);
});

function openWs(docId: string, cookie?: string, origin?: string) {
  const url = base.replace("http", "ws") + `/ws?doc=${docId}`;
  return new WebSocket(url, { headers: { ...(cookie ? { cookie } : {}), origin: origin ?? base } });
}

function collect(ws: WebSocket) {
  const msgs: any[] = [];
  const waiters: { pred: (m: any) => boolean; res: (m: any) => void }[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString());
    msgs.push(m);
    waiters.filter((w) => w.pred(m)).forEach((w) => w.res(m));
  });
  return {
    msgs,
    next: (req: string, where: (m: any) => boolean = () => true) =>
      new Promise<any>((res, rej) => {
        const pred = (m: any) => m.req === req && where(m);
        const found = msgs.find(pred);
        if (found) return res(found);
        const t = setTimeout(() => rej(new Error("timeout waiting for " + req)), 3000);
        waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
      }),
  };
}

const opened = (ws: WebSocket) => new Promise<void>((res, rej) => { ws.once("open", res); ws.once("error", rej); ws.once("unexpected-response", (_q, r) => rej(new Error(`HTTP ${r.statusCode}`))); });

test("websocket: auth, permissions, relay, live save, reload", { skip }, async () => {
  const admin = await login(ADMIN.email, ADMIN.password);
  const carol = await call("POST", "/api/users", { cookie: admin, body: { email: "carol@example.com", password: "carol-password-1", name: "Carol" } });
  assert.equal(carol.status, 201);
  const dave = await call("POST", "/api/users", { cookie: admin, body: { email: "dave@example.com", password: "dave-password-12", name: "Dave" } });
  assert.equal(dave.status, 201);
  const c1 = await login("carol@example.com", "carol-password-1");
  const c2 = await login("dave@example.com", "dave-password-12");
  const d = (await call("POST", "/api/documents", { cookie: c1, body: { name: "Collab" } })).json.document;
  await call("PUT", `/api/documents/${d.id}/collaborators`, { cookie: c1, body: { collaborators: [{ email: "dave@example.com", role: "viewer" }] } });

  // unauthenticated / wrong origin / unknown doc
  await assert.rejects(opened(openWs(d.id)), /401/);
  await assert.rejects(opened(openWs(d.id, c1, "https://evil.example")), /403/);
  await assert.rejects(opened(openWs("0".repeat(24), c1)), /404/);

  const a = openWs(d.id, c1);
  const b = openWs(d.id, c2);
  await Promise.all([opened(a), opened(b)]);
  const ca = collect(a);
  const cb = collect(b);
  a.send(JSON.stringify({ req: "getData" }));
  b.send(JSON.stringify({ req: "getData" }));
  const init = await ca.next("getData");
  assert.equal(init.revision, 1);
  assert.equal((await cb.next("getData")).access, "viewer");

  // editor op is relayed; viewer op is refused
  const op = [{ op: "replace", id: init.data[0].id, path: ["data", 0, 0], value: { v: 1 } }];
  a.send(JSON.stringify({ req: "op", data: op }));
  assert.deepEqual((await cb.next("op")).data, op);
  b.send(JSON.stringify({ req: "op", data: op }));
  assert.equal((await cb.next("error")).code, "forbidden");

  // presence identity is server-assigned
  a.send(JSON.stringify({ req: "addPresences", data: [{ sheetId: "s", selection: { r: 0, c: 0 }, color: "#fff", username: "spoof", userId: "spoof" }] }));
  const pres = await cb.next("addPresences", (m) => m.data.length > 0);
  assert.equal(pres.data[0].username, "Carol");

  // live save persists and bumps revision; viewer cannot save
  const sheets = [{ ...init.data[0], celldata: [{ r: 0, c: 0, v: { v: 1 } }] }];
  a.send(JSON.stringify({ req: "save", saveId: 1, baseRevision: 1, sheets }));
  const saved = await ca.next("saved");
  assert.equal(saved.revision, 2);
  assert.equal((await cb.next("revision")).revision, 2);
  b.send(JSON.stringify({ req: "save", saveId: 2, baseRevision: 2, sheets }));
  assert.equal((await cb.next("saveRejected")).reason, "forbidden");
  assert.equal((await db.documents.findOne({ name: "Collab" }))!.revision, 2);

  // REST replace -> live clients are told to reload; later stale live save is a conflict
  const rep = await call("PUT", `/api/documents/${d.id}/content`, { cookie: c1, body: { baseRevision: 2, sheets: [{ ...init.data[0], celldata: [] }] } });
  assert.equal(rep.status, 200);
  assert.equal((await ca.next("reload")).revision, 3);
  a.send(JSON.stringify({ req: "save", saveId: 3, baseRevision: 2, sheets }));
  await new Promise((r) => setTimeout(r, 200));
  const rej = ca.msgs.filter((m) => m.req === "saveRejected" && m.saveId === 3)[0];
  assert.equal(rej.reason, "conflict");

  // reconnect and resync returns persisted state
  a.close();
  const a2 = openWs(d.id, c1);
  await opened(a2);
  const ca2 = collect(a2);
  a2.send(JSON.stringify({ req: "getData" }));
  const re = await ca2.next("getData");
  assert.equal(re.revision, 3);
  assert.deepEqual(re.data[0].celldata, []);

  // revoking access closes the socket
  const closed = new Promise<number>((r) => b.once("close", r));
  await call("PUT", `/api/documents/${d.id}/collaborators`, { cookie: c1, body: { collaborators: [] } });
  assert.equal(await closed, 4403);

  // logout kills live sockets
  const closed2 = new Promise<number>((r) => a2.once("close", r));
  await call("POST", "/api/auth/logout", { cookie: c1 });
  assert.equal(await closed2, 4401);
});
