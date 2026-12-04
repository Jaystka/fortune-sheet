import test from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword, signToken, unsignToken, parseCookies } from "../src/security";
import { loadConfig } from "../src/config";
import { normalizeSheets, validateOps } from "../src/sheets";

test("password hashing round trip", async () => {
  const h = await hashPassword("correct horse battery");
  assert.ok(h.startsWith("scrypt$"));
  assert.equal(await verifyPassword("correct horse battery", h), true);
  assert.equal(await verifyPassword("wrong", h), false);
  assert.notEqual(h, await hashPassword("correct horse battery"));
});

test("cookie signing detects tampering", () => {
  const v = signToken("abc", "s".repeat(32));
  assert.equal(unsignToken(v, "s".repeat(32)), "abc");
  assert.equal(unsignToken(v + "x", "s".repeat(32)), null);
  assert.equal(unsignToken(v, "t".repeat(32)), null);
  assert.equal(parseCookies("a=1; b=hello%20x").b, "hello x");
});

test("config requires secrets", () => {
  assert.throws(() => loadConfig({ MONGODB_URI: "mongodb://x" } as NodeJS.ProcessEnv), /SESSION_SECRET/);
  assert.throws(
    () => loadConfig({ MONGODB_URI: "mongodb://x", SESSION_SECRET: "a".repeat(40), ADMIN_EMAIL: "a@b.co", ADMIN_PASSWORD: "short" } as NodeJS.ProcessEnv),
    /ADMIN_PASSWORD/
  );
  const c = loadConfig({ MONGODB_URI: "mongodb://x", SESSION_SECRET: "a".repeat(40) } as NodeJS.ProcessEnv);
  assert.equal(c.allowRegistration, false);
  assert.equal(c.port, 3000);
});

test("normalizeSheets converts matrix and rejects bad input", () => {
  const out = normalizeSheets([{ name: "A", data: [[null, { v: 1 }], [null, null]] }], 1e6);
  assert.deepEqual(out[0].celldata, [{ r: 0, c: 1, v: { v: 1 } }]);
  assert.equal((out[0] as any).data, undefined);
  assert.ok(out[0].id);
  assert.throws(() => normalizeSheets([], 1e6));
  assert.throws(() => normalizeSheets([{ name: "A", celldata: [{ r: 0, c: 0, v: { $where: 1 } }] }], 1e6));
  assert.throws(() => normalizeSheets([{ name: "A", celldata: [] }], 10), /melebihi batas/);
});

test("validateOps", () => {
  validateOps([{ op: "replace", path: ["data", 0, 0], value: 1, id: "x" }]);
  assert.throws(() => validateOps([{ op: "evil", path: [] }]));
  assert.throws(() => validateOps("x"));
});
