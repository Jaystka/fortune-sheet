import test from "node:test";
import assert from "node:assert/strict";
import {
  applyImport,
  canonicalJson,
  detectColumns,
  exportSheet,
  exportWorkbook,
  ExportConfigError,
  importIntoSheets,
  parseRange,
  toCsv,
} from "../src/shared/export-engine";
import { encryptSecret, decryptSecret, isPrivateAddress, signWebhook, validateDestinationUrl, verifyWebhookSignature } from "../src/webhooks";
import { loadConfig } from "../src/config";
import { signEmbedToken, verifyEmbedToken } from "../src/embed";

const c = (v: unknown, extra: object = {}) => ({ v, m: String(v), ...extra });
const sheet = {
  name: "Sheet1",
  celldata: [
    { r: 0, c: 0, v: c("Code") }, { r: 0, c: 1, v: c("Product") }, { r: 0, c: 2, v: c("Quantity") }, { r: 0, c: 3, v: c("Price") },
    { r: 1, c: 0, v: c("P001") }, { r: 1, c: 1, v: c("Book") }, { r: 1, c: 2, v: c(20) }, { r: 1, c: 3, v: c(5000) },
    { r: 2, c: 0, v: c("P002") }, { r: 2, c: 1, v: c("Pencil") }, { r: 2, c: 2, v: c(50) }, { r: 2, c: 3, v: c(2000) },
  ],
};

test("auto-mapping from the header row yields the documented structured JSON", () => {
  const r = exportSheet(sheet, { headerRow: 1 });
  assert.deepEqual(r.records, [
    { code: "P001", product: "Book", quantity: 20, price: 5000 },
    { code: "P002", product: "Pencil", quantity: 50, price: 2000 },
  ]);
  assert.equal(r.validCount, 2);
  assert.equal(r.range, "A1:D3");
});

test("explicit column mapping, types, required and startRow", () => {
  const r = exportSheet(sheet, {
    headerRow: 1, startRow: 2, skipEmptyRows: true,
    columns: [
      { column: "A", field: "code", type: "string", required: true },
      { column: "B", field: "product", type: "string" },
      { column: "C", field: "quantity", type: "integer" },
      { column: "D", field: "price", type: "number" },
    ],
  });
  assert.equal(r.records.length, 2);
  assert.deepEqual(r.records[1], { code: "P002", product: "Pencil", quantity: 50, price: 2000 });
  assert.deepEqual(r.rowNumbers, [2, 3]);
  // header-text mapping works too
  const h = exportSheet(sheet, { headerRow: 1, columns: [{ column: "Price", field: "harga", type: "number" }] });
  assert.deepEqual(h.records, [{ harga: 5000 }, { harga: 2000 }]);
  assert.throws(() => exportSheet(sheet, { headerRow: 1, columns: [{ column: "Nope1", field: "x" }] }), ExportConfigError);
});

test("invalid types and missing required values are reported, never dropped silently", () => {
  const s = {
    name: "S",
    celldata: [
      { r: 0, c: 0, v: c("code") }, { r: 0, c: 1, v: c("qty") },
      { r: 1, c: 0, v: c("A") }, { r: 1, c: 1, v: c("dua puluh") },
      { r: 2, c: 1, v: c(5) },
      { r: 3, c: 0, v: c("C") }, { r: 3, c: 1, v: c(2.5) },
    ],
  };
  const r = exportSheet(s, {
    headerRow: 1,
    columns: [{ column: "A", field: "code", required: true }, { column: "B", field: "qty", type: "integer" }],
  });
  assert.equal(r.records.length, 3, "invalid rows stay in the result");
  assert.equal(r.invalidCount, 3);
  assert.deepEqual(r.issues.map((i) => [i.row, i.column, i.code]), [[2, "B", "type"], [3, "A", "required"], [4, "B", "type"]]);
});

test("empty rows are skipped (and counted) unless disabled", () => {
  const s = { name: "S", celldata: [{ r: 0, c: 0, v: c("a") }, { r: 1, c: 0, v: c("x") }, { r: 3, c: 0, v: c("y") }] };
  const on = exportSheet(s, { headerRow: 1 });
  assert.equal(on.records.length, 2);
  assert.equal(on.skippedEmpty, 1);
  const off = exportSheet(s, { headerRow: 1, skipEmptyRows: false });
  assert.equal(off.records.length, 3);
});

test("formulas export calculated values; originals optional; errors and uncalculated cells are explicit", () => {
  const s = {
    name: "F",
    celldata: [
      { r: 0, c: 0, v: c("a") }, { r: 0, c: 1, v: c("b") },
      { r: 1, c: 0, v: { v: 42, m: "42", f: "=40+2" } }, { r: 1, c: 1, v: { v: "#DIV/0!", m: "#DIV/0!", f: "=1/0" } },
      { r: 2, c: 0, v: { f: "=SUM(1,2)" } }, { r: 2, c: 1, v: c(7) },
    ],
  };
  const r = exportSheet(s, { headerRow: 1, includeFormulas: true, columns: [{ column: "A", field: "a", type: "number" }, { column: "B", field: "b", type: "number" }] });
  assert.equal(r.records[0].a, 42);
  assert.deepEqual(r.records[0]._formulas, { a: "=40+2", b: "=1/0" });
  assert.deepEqual(r.issues.map((i) => [i.row, i.column, i.code]), [[2, "B", "formula_error"], [3, "A", "formula_not_calculated"]]);
  assert.equal(r.invalidCount, 2);
  const f = exportSheet(s, { headerRow: 1, valueMode: "formula", columns: [{ column: "A", field: "a" }] });
  assert.equal(f.records[0].a, "=40+2");
});

test("live editor matrices (`data`) take precedence over stale celldata", () => {
  const r = exportSheet({ name: "L", celldata: [{ r: 0, c: 0, v: c("old") }], data: [[c("h")], [c("new")]] }, { headerRow: 1 });
  assert.deepEqual(r.records, [{ h: "new" }]);
});

test("ranges: A1 parsing, sub-range export, workbook and sheet selection", () => {
  assert.deepEqual(parseRange("A2:D100"), { r1: 1, c1: 0, r2: 99, c2: 3 });
  assert.throws(() => parseRange("D5:A1"), ExportConfigError);
  const r = exportSheet(sheet, { range: "B1:C3", headerRow: 1 });
  assert.deepEqual(r.records[0], { product: "Book", quantity: 20 });
  const w = exportWorkbook([sheet, { ...sheet, name: "Two" }], { sheetNames: true, headerRow: 1 });
  assert.equal(w.length, 2);
  assert.throws(() => exportWorkbook([sheet], { sheetName: "Missing" }), ExportConfigError);
});

test("csv output escapes properly and can neutralise formula injection", () => {
  const csv = toCsv({ headers: ["a", "b"], rows: [["x,y", 'he said "hi"'], ["=cmd()", null]] }, { safe: true });
  assert.equal(csv, 'a,b\r\n"x,y","he said ""hi"""\r\n\'=cmd(),');
});

test("canonicalJson is key-order independent", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test("detectColumns suggests letters and field names", () => {
  assert.deepEqual(detectColumns(sheet, { headerRow: 1 }).map((d) => [d.column, d.field]), [["A", "code"], ["B", "product"], ["C", "quantity"], ["D", "price"]]);
});

test("import: records become cells; text is never interpreted as a formula; overwrite is counted", () => {
  const created = importIntoSheets([], { sheetName: "Inventory", columns: ["code", "qty"], records: [{ code: "=HYPERLINK(1)", qty: 2 }] }, "createSheet", () => "id1");
  assert.equal(created.sheets.length, 1);
  const cell = created.sheets[0].celldata!.find((x) => x.r === 1 && x.c === 0)!.v as any;
  assert.equal(cell.v, "=HYPERLINK(1)");
  assert.equal(cell.f, undefined);
  const again = importIntoSheets(created.sheets, { sheetName: "Inventory", columns: ["code", "qty"], records: [{ code: "z", qty: 1 }] }, "replaceSheet", () => "x");
  assert.equal(again.overwritten, 4);
  assert.throws(() => importIntoSheets(created.sheets, { sheetName: "Inventory", records: [] }, "createSheet", () => "x"), /sudah ada/);
  // replaceRange keeps cells outside the target
  const rr = applyImport({ name: "S", celldata: [{ r: 9, c: 9, v: c("keep") }, { r: 0, c: 0, v: c("old") }] }, { sheetName: "S", rows: [["new"]] }, "replaceRange");
  assert.equal(rr.celldata.length, 2);
  assert.equal(rr.overwritten, 1);
});

test("embed tokens: signature, expiry and tampering", () => {
  const secret = "s".repeat(40);
  const claims = { jti: "j1", doc: "d".repeat(24), perm: "edit" as const, origin: "https://a.example", iat: 1, exp: Math.floor(Date.now() / 1000) + 60, wh: false };
  const t = signEmbedToken(secret, claims);
  assert.equal(verifyEmbedToken(secret, t)?.jti, "j1");
  assert.equal(verifyEmbedToken("x".repeat(40), t), null, "wrong secret");
  assert.equal(verifyEmbedToken(secret, t, Date.now() + 61_000), null, "expired");
  const [h, , s] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ ...claims, perm: "edit", doc: "e".repeat(24) })).toString("base64url");
  assert.equal(verifyEmbedToken(secret, `${h}.${forged}.${s}`), null, "payload tampering");
  assert.equal(verifyEmbedToken(secret, "garbage"), null);
  assert.equal(verifyEmbedToken(secret, `${h}.${Buffer.from('{"alg":"none"}').toString("base64url")}.`), null);
});

test("config: embed settings are validated", () => {
  const base = { MONGODB_URI: "mongodb://x", SESSION_SECRET: "y".repeat(40) } as NodeJS.ProcessEnv;
  assert.throws(() => loadConfig({ ...base, EMBED_ENABLED: "true" }), /EMBED_TOKEN_SECRET/);
  assert.throws(() => loadConfig({ ...base, EMBED_ENABLED: "true", EMBED_TOKEN_SECRET: "z".repeat(40), EMBED_ALLOWED_ORIGINS: "https://a.example/path" }), /tidak valid/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: "production", EMBED_ENABLED: "true", EMBED_TOKEN_SECRET: "z".repeat(40), EMBED_ALLOWED_ORIGINS: "http://a.example" }), /https/);
  assert.throws(() => loadConfig({ ...base, INTEGRATION_API_KEY: "short" }), /INTEGRATION_API_KEY/);
  const ok = loadConfig({ ...base, EMBED_ENABLED: "true", EMBED_TOKEN_SECRET: "z".repeat(40), EMBED_ALLOWED_ORIGINS: "https://a.example, https://b.example/" });
  assert.deepEqual(ok.embedAllowedOrigins, ["https://a.example", "https://b.example"]);
  assert.equal(ok.embedTokenTtlSeconds, 300);
});

test("webhook: SSRF guard, https requirement, signature + replay window, secret encryption", () => {
  const cfg = loadConfig({ MONGODB_URI: "mongodb://x", SESSION_SECRET: "y".repeat(40) } as NodeJS.ProcessEnv);
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);
  assert.throws(() => validateDestinationUrl(cfg, "http://example.com/hook"), /https/);
  assert.throws(() => validateDestinationUrl(cfg, "https://127.0.0.1/hook"), /privat/);
  assert.throws(() => validateDestinationUrl(cfg, "https://localhost/hook"), /tidak diizinkan/);
  assert.throws(() => validateDestinationUrl(cfg, "https://user:pw@example.com/"), /kredensial/);
  assert.throws(() => validateDestinationUrl(cfg, "file:///etc/passwd"), /https/);
  assert.ok(validateDestinationUrl(cfg, "https://example.com/hook"));

  const ts = Math.floor(Date.now() / 1000);
  const body = '{"a":1}';
  const sig = signWebhook("topsecret-topsecret", ts, "evt1", body);
  const h = { timestamp: String(ts), eventId: "evt1", signature: `v1=${sig}` };
  assert.ok(verifyWebhookSignature("topsecret-topsecret", h, body));
  assert.ok(!verifyWebhookSignature("topsecret-topsecret", h, body + " "), "body tampering");
  assert.ok(!verifyWebhookSignature("other-secret-other", h, body), "wrong secret");
  assert.ok(!verifyWebhookSignature("topsecret-topsecret", h, body, 300, Date.now() + 10 * 60_000), "replay outside window");
  assert.ok(!verifyWebhookSignature("topsecret-topsecret", { ...h, eventId: "evt2" }, body), "event id is signed");

  const enc = encryptSecret(cfg, "hunter2-hunter2");
  assert.ok(!enc.includes("hunter2"));
  assert.equal(decryptSecret(cfg, enc), "hunter2-hunter2");
});
