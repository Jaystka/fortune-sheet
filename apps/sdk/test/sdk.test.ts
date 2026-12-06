import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const ORIGIN = "https://sheet.example.com";

function setup() {
  const dom = new JSDOM(`<!doctype html><div id="c"></div>`, { url: "https://app.example.com/" });
  const g = globalThis as any;
  g.window = dom.window;
  g.document = dom.window.document;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  delete require.cache[require.resolve("../src/index")];
  const sdk = require("../src/index") as typeof import("../src/index");
  return { dom, sdk };
}

/** Records what the SDK sends to the iframe (with the targetOrigin it used). */
function spy(editor: any) {
  const sent: { msg: any; target: string }[] = [];
  editor.iframe.contentWindow.postMessage = (msg: any, target: string) => sent.push({ msg, target });
  return sent;
}

function fromIframe(dom: JSDOM, editor: any, data: unknown, origin = ORIGIN, source: any = editor.iframe.contentWindow) {
  dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data, origin, source }));
}

const env = (o: any) => ({ ns: "fortune-sheet-embed", v: 1, ...o });
const tick = () => new Promise((r) => setTimeout(r, 5));

test("constructor validates options and builds an iframe without the token in the URL", () => {
  const { sdk } = setup();
  assert.throws(() => new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: "ftp://x", documentId: "d", sessionToken: "t" }), /http/);
  assert.throws(() => new sdk.FortuneSheetEmbed({ container: "#nope", baseUrl: ORIGIN, documentId: "d", sessionToken: "t" }), /Container/);
  assert.throws(() => new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "d" }), /sessionToken/);
  const e = new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "abc 123", sessionToken: "SECRET.TOKEN.X" });
  assert.equal(e.iframe.src, `${ORIGIN}/embed/abc%20123`);
  assert.ok(!e.iframe.src.includes("SECRET"));
  e.destroy();
});

test("hello -> init is sent to the exact origin, ready resolves, no wildcard is ever used", async () => {
  const { dom, sdk } = setup();
  const e: any = new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "doc1", sessionToken: "TOK", theme: "dark", mode: "view" });
  const sent = spy(e);
  fromIframe(dom, e, env({ kind: "event", event: "hello" }));
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].target, ORIGIN);
  assert.equal(sent[0].msg.method, "init");
  assert.equal(sent[0].msg.params.sessionToken, "TOK");
  assert.equal(sent[0].msg.params.theme, "dark");
  // answer init, then announce ready
  fromIframe(dom, e, env({ kind: "response", id: sent[0].msg.id, ok: true, result: {} }));
  fromIframe(dom, e, env({ kind: "event", event: "ready", payload: { documentId: "doc1", revision: 1 } }));
  await e.ready();
  assert.ok(sent.every((s) => s.target !== "*"));
  e.destroy();
});

test("messages from a wrong origin, wrong window or bad schema are ignored", async () => {
  const { dom, sdk } = setup();
  const e: any = new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "d", sessionToken: "T" });
  const events: any[] = [];
  e.on("saved", (p: any) => events.push(p));
  fromIframe(dom, e, env({ kind: "event", event: "saved", payload: { revision: 1 } }), "https://evil.example");
  fromIframe(dom, e, env({ kind: "event", event: "saved", payload: { revision: 2 } }), ORIGIN, dom.window); // not our iframe
  fromIframe(dom, e, { kind: "event", event: "saved", payload: { revision: 3 } }); // no namespace
  fromIframe(dom, e, { ...env({ kind: "event", event: "saved", payload: { revision: 4 } }), v: 2 }); // wrong version
  fromIframe(dom, e, env({ kind: "event", event: "unknown-evt" }));
  assert.equal(events.length, 0);
  fromIframe(dom, e, env({ kind: "event", event: "saved", payload: { revision: 5 } }));
  assert.deepEqual(events, [{ revision: 5 }]);
  e.destroy();
});

async function readyEditor(extra: any = {}) {
  const { dom, sdk } = setup();
  const e: any = new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "d", sessionToken: "T", timeoutMs: 80, ...extra });
  const sent = spy(e);
  fromIframe(dom, e, env({ kind: "event", event: "ready", payload: {} }));
  await e.ready();
  return { dom, sdk, e, sent };
}

test("requests carry unique ids, resolve on a matching response and ignore unknown/duplicate ids", async () => {
  const { dom, e, sent } = await readyEditor();
  const p1 = e.getSheets();
  const p2 = e.getData();
  await tick();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].msg.id, sent[1].msg.id);
  fromIframe(dom, e, env({ kind: "response", id: "unknown", ok: true, result: 1 }));
  fromIframe(dom, e, env({ kind: "response", id: sent[1].msg.id, ok: true, result: { revision: 9 } }));
  fromIframe(dom, e, env({ kind: "response", id: sent[0].msg.id, ok: true, result: [{ name: "Sheet1" }] }));
  assert.deepEqual(await p1, [{ name: "Sheet1" }]);
  assert.deepEqual(await p2, { revision: 9 });
  // a second answer for a settled id is a no-op
  fromIframe(dom, e, env({ kind: "response", id: sent[0].msg.id, ok: false, error: { code: "x", message: "y" } }));
  e.destroy();
});

test("error responses reject with code; missing responses time out; malformed responses are ignored", async () => {
  const { dom, e, sent } = await readyEditor();
  const p = e.setReadOnly(false);
  await tick();
  fromIframe(dom, e, env({ kind: "response", id: sent[0].msg.id, ok: false, error: { code: "forbidden", message: "nope" } }));
  await assert.rejects(p, (err: any) => err.code === "forbidden" && /nope/.test(err.message));

  const t = e.getData();
  await tick();
  fromIframe(dom, e, env({ kind: "response", id: sent[1].msg.id, ok: "yes" })); // ok must be boolean
  await assert.rejects(t, (err: any) => err.code === "timeout");
  e.destroy();
});

test("export: a promise-returning handler reports success/failure back to the editor", async () => {
  const { dom, e, sent } = await readyEditor();
  const payload = { exportId: "exp_1", idempotencyKey: "exp_1", documentId: "d", documentRevision: 3, sheetName: "S", range: "A1:B2", schemaVersion: 1, records: [{ a: 1 }] };
  const h1 = async (p: any) => {
    assert.equal(p.exportId, "exp_1");
    return { hostRef: "batch-7" };
  };
  e.on("export", h1);
  fromIframe(dom, e, env({ kind: "event", event: "export", payload }));
  await tick();
  const ok = sent.find((s) => s.msg.method === "completeExport")!;
  assert.deepEqual({ ...ok.msg.params }, { exportId: "exp_1", ok: true, message: undefined, hostRef: "batch-7" });

  e.off("export", h1);
  e.on("export", async () => {
    throw new Error("DB down");
  });
  fromIframe(dom, e, env({ kind: "event", event: "export", payload: { ...payload, exportId: "exp_2" } }));
  await tick();
  const bad = sent.filter((s) => s.msg.method === "completeExport").at(-1)!;
  assert.equal(bad.msg.params.ok, false);
  assert.match(bad.msg.params.message, /DB down|menolak/);
  e.destroy();
});

test("export without a promise handler waits for completeExport (never auto-succeeds)", async () => {
  const { dom, e, sent } = await readyEditor();
  e.on("export", () => undefined);
  fromIframe(dom, e, env({ kind: "event", event: "export", payload: { exportId: "exp_3", records: [] } }));
  await tick();
  assert.equal(sent.filter((s) => s.msg.method === "completeExport").length, 0);
  e.destroy();
});

test("tokenRequest triggers getSessionToken + setToken", async () => {
  let n = 0;
  const { dom, e, sent } = await readyEditor({ getSessionToken: async () => `NEW${(n += 1)}` });
  fromIframe(dom, e, env({ kind: "event", event: "tokenRequest", payload: { reason: "expiring" } }));
  await tick();
  const m = sent.find((s) => s.msg.method === "setToken")!;
  assert.equal(m.msg.params.token, "NEW1");
  assert.equal(m.target, ORIGIN);
  e.destroy();
});

test("destroy rejects pending requests, removes the iframe and stops listening", async () => {
  const { dom, e } = await readyEditor();
  const p = e.getData();
  await tick();
  e.destroy();
  await assert.rejects(p, (err: any) => err.code === "destroyed");
  assert.equal(dom.window.document.querySelector("iframe"), null);
  await assert.rejects(e.getData(), (err: any) => err.code === "destroyed");
});

test("ready() rejects when the editor never answers", async () => {
  const { sdk } = setup();
  const e = new sdk.FortuneSheetEmbed({ container: "#c", baseUrl: ORIGIN, documentId: "d", sessionToken: "T", readyTimeoutMs: 30 });
  await assert.rejects(e.ready(), (err: any) => err.code === "ready_timeout");
  e.destroy();
});
