// Real-browser end-to-end test: host page (origin A) embeds FortuneSheet (origin B) through the SDK.
// Requires: MONGODB_URI_E2E, built apps/server/dist, apps/web/dist, apps/sdk/dist, and Google Chrome (CHROME_PATH).
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("puppeteer-core");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const MONGO = process.env.MONGODB_URI_E2E;
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
if (!MONGO) throw new Error("MONGODB_URI_E2E wajib diisi");

const SHEET_PORT = 3100;
const HOST_PORT = 4100;
const EVIL_PORT = 4101;
const SHEET = `http://127.0.0.1:${SHEET_PORT}`;
const HOST = `http://localhost:${HOST_PORT}`;
const EVIL = `http://127.0.0.1:${EVIL_PORT}`;
const KEY = "k".repeat(48);
const results = [];
const step = async (name, fn) => {
  try {
    await fn();
    results.push(["PASS", name]);
    console.log("PASS", name);
  } catch (e) {
    results.push(["FAIL", name, e.message]);
    console.log("FAIL", name, "\n   ", e.stack?.split("\n").slice(0, 4).join("\n    "));
  }
};

const server = spawn("node", [path.join(root, "apps/server/dist/index.js")], {
  env: {
    ...process.env, NODE_ENV: "development", PORT: String(SHEET_PORT), HOST: "127.0.0.1", APP_URL: SHEET, MONGODB_URI: MONGO,
    MONGODB_DATABASE: `fortune_e2e_${Date.now()}`, SESSION_SECRET: "s".repeat(48), ADMIN_EMAIL: "admin@example.com", ADMIN_PASSWORD: "admin-password-123",
    EMBED_ENABLED: "true", EMBED_ALLOWED_ORIGINS: HOST, EMBED_TOKEN_SECRET: "t".repeat(48), EMBED_TOKEN_TTL_SECONDS: "300", INTEGRATION_API_KEY: KEY, LOG_LEVEL: "warn",
  },
  stdio: ["ignore", "inherit", "inherit"],
});

const hostPage = (origin) => `<!doctype html><html><body style="margin:0"><div id="sheet" style="width:100vw;height:100vh"></div>
<script type="module">
import { FortuneSheetEmbed } from "/sdk/index.js";
window.FortuneSheetEmbed = FortuneSheetEmbed;
window.exports = [];
window.start = async (cfg) => {
  window.editor = new FortuneSheetEmbed({ container: "#sheet", baseUrl: "${SHEET}", readyTimeoutMs: cfg.readyTimeoutMs || 20000, ...cfg });
  window.editor.on("export", (p) => { window.exports.push(p); return window.exportHandler(p); });
  window.events = [];
  for (const n of ["saved","change","error","selectionChange","ready"]) window.editor.on(n, (p) => window.events.push([n, p]));
  await window.editor.ready();
};
window.exportHandler = async () => ({ hostRef: "batch-1" });
window.appReady = true;
</script></body></html>`;

function staticHost(port, bind = "localhost") {
  const s = http.createServer((req, res) => {
    if (req.url.startsWith("/sdk/")) {
      res.setHeader("content-type", "text/javascript");
      return res.end(fs.readFileSync(path.join(root, "apps/sdk/dist/esm", req.url.slice(5))));
    }
    res.setHeader("content-type", "text/html");
    res.end(hostPage());
  });
  return new Promise((r) => s.listen(port, bind, () => r(s)));
}

async function api(method, p, body) {
  const r = await fetch(SHEET + p, { method, headers: { "content-type": "application/json", "x-integration-key": KEY }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const embedFrame = (page) => page.frames().find((f) => f.url().startsWith(`${SHEET}/embed/`));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser;
const servers = [];
try {
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${SHEET}/health`)).ok) break; } catch { /* starting */ }
    await sleep(500);
    if (i === 59) throw new Error("server tidak start");
  }
  servers.push(await staticHost(HOST_PORT), await staticHost(EVIL_PORT, "127.0.0.1"));
  browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-site-isolation-trials", "--disable-features=IsolateOrigins,site-per-process"] });

  const mkDoc = async () => {
    const d = await api("POST", "/api/integration/documents", { name: "E2E", data: { sheetName: "Sheet1", columns: ["Code", "Product", "Quantity", "Price"], records: [{ Code: "P001", Product: "Book", Quantity: 20, Price: 5000 }, { Code: "P002", Product: "Pencil", Quantity: 50, Price: 2000 }] } });
    return d.json.document.id;
  };
  const token = async (id, permission = "edit") => (await api("POST", `/api/integration/documents/${id}/embed-sessions`, { origin: HOST, permission })).json.token;

  const id = await mkDoc();
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(e.message));
  await page.goto(HOST);
  await page.waitForFunction("window.appReady");

  await step("embedded editor loads via SDK (token never in URL)", async () => {
    await page.evaluate(async (id, t) => window.start({ container: "#sheet", documentId: id, sessionToken: t, theme: "light", export: { buttonLabel: "Kirim ke Aplikasi" } }), id, await token(id));
    const src = await page.$eval("iframe", (f) => f.src);
    assert.equal(src, `${SHEET}/embed/${id}`);
    const frame = embedFrame(page);
    await frame.waitForSelector(".fortune-container", { timeout: 15000 });
    await frame.waitForSelector(".fortune-toolbar");
    assert.equal(await frame.$(".topbar"), null, "no standalone header/nav");
    const label = await frame.$eval(".send-btn", (e) => e.textContent);
    assert.equal(label, "Kirim ke Aplikasi");
    const sheets = await page.evaluate(() => window.editor.getSheets());
    assert.deepEqual(sheets.map((s) => s.name), ["Sheet1"]);
  });

  await step("SDK reads: getData / getSheetData / exportData (calculated values & mapping)", async () => {
    const data = await page.evaluate(() => window.editor.getData());
    assert.equal(data.documentId, id);
    const sd = await page.evaluate(() => window.editor.getSheetData("Sheet1"));
    assert.deepEqual(sd.records, [{ code: "P001", product: "Book", quantity: 20, price: 5000 }, { code: "P002", product: "Pencil", quantity: 50, price: 2000 }]);
    const ex = await page.evaluate(() => window.editor.exportData({ format: "records", sheetName: "Sheet1", headerRow: 1, columns: [{ column: "A", field: "code", type: "string", required: true }, { column: "C", field: "quantity", type: "integer" }, { column: "D", field: "price", type: "number" }] }));
    assert.deepEqual(ex.sheets[0].records[0], { code: "P001", quantity: 20, price: 5000 });
    const csv = await page.evaluate(() => window.editor.exportData({ format: "csv", headerRow: 1 }));
    assert.match(csv.csv, /^code,product,quantity,price/);
    const bad = await page.evaluate(() => window.editor.getSheetData("Nope").then(() => "ok", (e) => e.code));
    assert.equal(bad, "not_found");
  });

  await step("editing in the iframe autosaves to MongoDB and emits saved/change", async () => {
    const frame = embedFrame(page);
    // type into cell A4 by clicking the grid then typing
    const box = await (await frame.$("#fortune-sheet-container, .fortune-sheet-container, .fortune-container")).boundingBox();
    await page.mouse.click(box.x + 80, box.y + 160);
    await page.keyboard.type("P003");
    await page.keyboard.press("Enter");
    await page.evaluate(() => window.editor.save());
    const doc = await api("GET", `/api/integration/documents/${id}`);
    assert.ok(JSON.stringify(doc.json.document.sheets).includes("P003"), "typed value persisted");
    await page.waitForFunction(() => window.events.some((e) => e[0] === "change"), { timeout: 5000 });
    const names = (await page.evaluate(() => window.events.map((e) => e[0])));
    assert.ok(names.includes("saved") && names.includes("change"), names.join(","));
  });

  await step("setData: structured import requires the user's confirmation before replacing", async () => {
    const frame = embedFrame(page);
    const p = page.evaluate(() => window.editor.setData({ sheetName: "Sheet1", columns: ["code", "qty"], records: [{ code: "X1", qty: 3 }] }).then((r) => r, (e) => ({ err: e.code })));
    await frame.waitForSelector('[role="alertdialog"]');
    const [btn] = await frame.$$('[role="alertdialog"] button.danger');
    await btn.click();
    const r = await p;
    assert.ok(!r.err, JSON.stringify(r));
    assert.ok(r.overwrittenCells > 0);
    const sd = await page.evaluate(() => window.editor.getSheetData("Sheet1"));
    assert.deepEqual(sd.records, [{ code: "X1", qty: 3 }]);
    const doc = await api("GET", `/api/integration/documents/${id}`);
    assert.ok(JSON.stringify(doc.json.document.sheets).includes("X1"));
    // cancelling keeps the data
    const p2 = page.evaluate(() => window.editor.setData({ sheetName: "Sheet1", rows: [["boom"]] }).then(() => "done", (e) => e.code));
    await frame.waitForSelector('[role="alertdialog"]');
    await (await frame.$$('[role="alertdialog"] button'))[0].click();
    assert.equal(await p2, "cancelled");
    assert.deepEqual((await page.evaluate(() => window.editor.getSheetData("Sheet1"))).records, [{ code: "X1", qty: 3 }]);
  });

  await step("export dialog: preview, validation counts, host confirmation -> success; host failure -> error", async () => {
    await page.evaluate(() => window.editor.setData({ sheetName: "Sheet1", skipConfirm: true, columns: ["code", "quantity"], records: [{ code: "P1", quantity: 5 }, { code: "P2", quantity: "abc" }] }));
    const frame = embedFrame(page);
    await frame.click(".send-btn");
    await frame.waitForSelector(".export-modal");
    // map quantity as integer -> the 'abc' row is invalid
    await frame.waitForFunction(() => document.querySelectorAll('select[aria-label^="Tipe kolom"]').length === 2);
    const selects = await frame.$$('select[aria-label^="Tipe kolom"]');
    await selects[1].select("integer");
    await frame.waitForFunction(() => document.querySelector(".export-counts")?.textContent.includes("Tidak valid: 1"));
    assert.ok(await frame.$eval(".issues", (e) => e.textContent.includes("Baris 3")));
    assert.equal(await frame.$eval(".export-modal .btn.primary", (b) => b.disabled), true, "cannot send invalid rows");
    // fix the data through the host and refresh the preview
    await page.evaluate(() => window.editor.setData({ sheetName: "Sheet1", skipConfirm: true, columns: ["code", "quantity"], records: [{ code: "P1", quantity: 5 }, { code: "P2", quantity: 7 }] }));
    await frame.waitForSelector(".export-modal", { hidden: false }).catch(() => undefined);
  });

  await step("export flow end-to-end through postMessage (success then failure)", async () => {
    let frame = embedFrame(page);
    // dialog may still be open from the previous step; reopen cleanly
    if (await frame.$(".export-modal")) await frame.click(".export-modal .modal-actions .btn:not(.primary)");
    await page.evaluate(() => { window.exports.length = 0; });
    await frame.click(".send-btn");
    await frame.waitForSelector(".export-modal");
    await frame.waitForFunction(() => /Valid: 2/.test(document.querySelector(".export-counts")?.textContent || ""), { timeout: 8000 });
    await frame.click(".export-modal .btn.primary");
    await frame.waitForSelector(".export-modal .alert.ok", { timeout: 10000 });
    const sent = await page.evaluate(() => window.exports[0]);
    assert.equal(sent.documentId, id);
    assert.equal(sent.schemaVersion, 1);
    assert.deepEqual(sent.records, [{ code: "P1", quantity: 5 }, { code: "P2", quantity: 7 }]);
    assert.ok(sent.exportId && sent.documentRevision >= 1 && sent.range);
    let hist = await api("GET", `/api/integration/exports?documentId=${id}`);
    assert.equal(hist.json.exports[0].status, "confirmed");
    assert.equal(hist.json.exports[0].hostRef, "batch-1");
    // failure: host backend rejects
    await frame.click(".export-modal .modal-actions .btn:not(.primary)");
    await page.evaluate(() => { window.exportHandler = async () => { throw new Error("Validasi bisnis gagal: stok negatif"); }; });
    await frame.click(".send-btn");
    await frame.waitForSelector(".export-modal");
    await frame.waitForFunction(() => /Valid: 2/.test(document.querySelector(".export-counts")?.textContent || ""));
    await frame.click(".export-modal .btn.primary");
    await frame.waitForSelector(".export-modal .alert.error", { timeout: 10000 });
    assert.match(await frame.$eval(".export-modal .alert.error", (e) => e.textContent), /stok negatif/);
    hist = await api("GET", `/api/integration/exports?documentId=${id}`);
    assert.equal(hist.json.exports[0].status, "failed");
    assert.equal(await frame.$eval(".export-modal .alert.ok", () => 1).catch(() => 0), 0, "failure is never reported as success");
  });

  await step("theme and read-only controls", async () => {
    await page.evaluate(() => window.editor.setTheme("dark"));
    const frame = embedFrame(page);
    assert.equal(await frame.evaluate(() => document.documentElement.dataset.theme), "dark");
    assert.deepEqual(await page.evaluate(() => window.editor.setReadOnly(true)), { readOnly: true });
    await page.evaluate(() => window.editor.setReadOnly(false));
    const bad = await page.evaluate(() => window.editor.setTheme("neon").then(() => "ok", (e) => e.code));
    assert.equal(bad, "bad_request");
  });

  await step("view-only session cannot be upgraded or write", async () => {
    const id2 = await mkDoc();
    const p2 = await browser.newPage();
    await p2.goto(HOST);
    await p2.waitForFunction("window.appReady");
    await p2.evaluate(async (id, t) => window.start({ container: "#sheet", documentId: id, sessionToken: t, mode: "edit" }), id2, await token(id2, "view"));
    assert.equal(await p2.evaluate(() => window.editor.setReadOnly(false).then(() => "ok", (e) => e.code)), "forbidden");
    assert.equal(await p2.evaluate(() => window.editor.setData({ sheetName: "Sheet1", rows: [[1]], skipConfirm: true }).then(() => "ok", (e) => e.code)), "forbidden");
    await p2.close();
  });

  await step("token for another document is rejected by the editor", async () => {
    const idA = await mkDoc(); const idB = await mkDoc();
    const p3 = await browser.newPage();
    await p3.goto(HOST);
    await p3.waitForFunction("window.appReady");
    const err = await p3.evaluate(async (a, t) => window.start({ container: "#sheet", documentId: a, sessionToken: t, readyTimeoutMs: 8000 }).then(() => "ok", (e) => e.code), idA, await token(idB));
    assert.equal(err, "document_mismatch");
    await p3.close();
  });

  await step("expired token is rejected", async () => {
    const idA = await mkDoc();
    const p4 = await browser.newPage();
    await p4.goto(HOST);
    await p4.waitForFunction("window.appReady");
    const forged = (await token(idA)).split(".");
    const claims = JSON.parse(Buffer.from(forged[1], "base64url").toString());
    claims.exp = Math.floor(Date.now() / 1000) - 10;
    forged[1] = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const err = await p4.evaluate(async (a, t) => window.start({ container: "#sheet", documentId: a, sessionToken: t, readyTimeoutMs: 8000 }).then(() => "ok", (e) => e.code), idA, forged.join("."));
    assert.equal(err, "token_expired");
    await p4.close();
  });

  await step("unauthorized embedding origin is blocked (CSP frame-ancestors) and never becomes ready", async () => {
    const idA = await mkDoc();
    const p5 = await browser.newPage();
    await p5.goto(EVIL);
    await p5.waitForFunction("window.appReady");
    const res = await p5.evaluate(async (a, t) => window.start({ container: "#sheet", documentId: a, sessionToken: t, readyTimeoutMs: 4000 }).then(() => "ok", (e) => e.code), idA, await token(idA));
    assert.equal(res, "ready_timeout");
    // the framed document never rendered the editor
    const frames = p5.frames().filter((f) => f.url().startsWith(SHEET));
    for (const f of frames) assert.equal(await f.$(".fortune-container").catch(() => null), null);
    await p5.close();
  });

  await step("standalone mode regression: login page renders and the app cannot be framed by others", async () => {
    const p6 = await browser.newPage();
    await p6.goto(`${SHEET}/login`);
    await p6.waitForSelector("input[type=password]");
    const r = await fetch(`${SHEET}/login`);
    assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN");
    // log in and open the standalone editor
    await p6.type("input[type=email]", "admin@example.com");
    await p6.type("input[type=password]", "admin-password-123");
    await p6.click("button[type=submit], .btn.primary");
    await p6.waitForSelector(".topbar", { timeout: 10000 });
    await p6.goto(`${SHEET}/d/${id}`);
    await p6.waitForSelector(".fortune-container", { timeout: 15000 });
    assert.ok(await p6.$(".topbar.compact"));
    await p6.close();
  });
} finally {
  await browser?.close();
  servers.forEach((s) => s.close());
  server.kill("SIGTERM");
}
const failed = results.filter((r) => r[0] === "FAIL");
console.log(`\nE2E: ${results.length - failed.length}/${results.length} lulus`);
process.exit(failed.length ? 1 : 0);
