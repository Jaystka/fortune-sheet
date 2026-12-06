import test from "node:test";
import assert from "node:assert/strict";
import { ImportRejected, importProducts, MemoryAdapter } from "./host-import.ts";

const payload = (records: unknown[], exportId = "exp_00000001") => ({
  exportId, documentId: "d1", documentRevision: 3, sheetName: "Sheet1", schemaVersion: 1, records,
});
const good = [
  { code: "P001", product: "Book", quantity: 20, price: 5000 },
  { code: "P002", product: "Pencil", quantity: 50, price: 2000 },
];

test("imports valid records in one transaction", async () => {
  const db = new MemoryAdapter();
  const r = await importProducts(db, payload(good), "budi");
  assert.deepEqual([r.status, r.inserted, r.updated], ["imported", 2, 0]);
  assert.equal((await db.listProducts()).length, 2);
});

test("the same exportId is never imported twice (idempotent)", async () => {
  const db = new MemoryAdapter();
  await importProducts(db, payload(good), "budi");
  const again = await importProducts(db, payload([{ ...good[0], quantity: 999 }]), "budi");
  assert.equal(again.status, "duplicate");
  assert.equal(db.products.get("P001")!.quantity, 20);
});

test("a new exportId updates existing rows (upsert)", async () => {
  const db = new MemoryAdapter();
  await importProducts(db, payload(good), "budi");
  const r = await importProducts(db, payload([{ ...good[0], quantity: 25 }], "exp_00000002"), "budi");
  assert.deepEqual([r.inserted, r.updated], [0, 1]);
  assert.equal(db.products.get("P001")!.quantity, 25);
});

test("invalid business data rejects the whole batch with row-level issues; nothing is stored", async () => {
  const db = new MemoryAdapter();
  await assert.rejects(
    importProducts(db, payload([good[0], { code: "P001", product: "", quantity: -1, price: "x" }]), "budi"),
    (e: any) => e instanceof ImportRejected && e.issues.some((i: any) => i.field === "code") && e.issues.some((i: any) => i.field === "quantity") && e.issues.every((i: any) => i.index === 1)
  );
  assert.equal((await db.listProducts()).length, 0);
});

test("a failure inside the transaction rolls everything back", async () => {
  const db = new MemoryAdapter();
  await assert.rejects(db.transaction(async (tx) => {
    await tx.upsertProduct(good[0]);
    throw new Error("koneksi putus");
  }), /koneksi putus/);
  assert.equal((await db.listProducts()).length, 0);
});

test("rejects unsupported schema versions and oversized batches", async () => {
  const db = new MemoryAdapter();
  await assert.rejects(importProducts(db, { ...payload(good), schemaVersion: 2 }, "x"), /schemaVersion/);
  await assert.rejects(importProducts(db, payload(Array.from({ length: 5001 }, (_, i) => ({ ...good[0], code: `C${i}` }))), "x"), /5000/);
});
