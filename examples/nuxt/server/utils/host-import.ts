/**
 * CONTOH KODE APLIKASI HOST (bukan bagian dari server produksi FortuneSheet).
 *
 * Logika impor yang divalidasi + idempoten. Bebas framework & bebas teknologi database: semua akses data lewat
 * `DatabaseAdapter`. Ganti `MemoryAdapter` dengan implementasi PostgreSQL / MySQL / Prisma / dsb. (lihat INTEGRATION.md).
 * Hanya memakai sintaks TypeScript yang bisa dijalankan langsung oleh Node 22+ (type stripping).
 */

export interface ExportPayload {
  exportId: string;
  documentId: string;
  documentRevision: number;
  sheetName: string;
  range?: string;
  schemaVersion: number;
  records: Record<string, unknown>[];
}

export interface Product {
  code: string;
  product: string;
  quantity: number;
  price: number;
}

export interface ImportLogEntry {
  exportId: string;
  documentId: string;
  documentRevision: number;
  importedBy: string;
  inserted: number;
  updated: number;
  at: string;
}

/** Operasi di dalam SATU transaksi database. Semua-atau-tidak-sama-sekali. */
export interface Tx {
  findImport(exportId: string): Promise<ImportLogEntry | null>;
  insertImport(entry: ImportLogEntry): Promise<void>;
  /** INSERT ... ON CONFLICT (code) DO UPDATE ... */
  upsertProduct(p: Product): Promise<"created" | "updated">;
}

export interface DatabaseAdapter {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  listProducts(): Promise<Product[]>;
}

export interface ValidationIssue {
  index: number;
  field: string;
  message: string;
}

export class ImportRejected extends Error {
  issues: ValidationIssue[];
  constructor(message: string, issues: ValidationIssue[]) {
    super(message);
    this.issues = issues;
  }
}

/** Aturan bisnis HOST. FortuneSheet hanya memvalidasi tipe/format; aturan bisnis selalu di sini. */
export function validatePayload(payload: unknown): Product[] {
  const p = payload as Partial<ExportPayload> | null;
  if (!p || typeof p !== "object") throw new ImportRejected("Payload tidak valid.", []);
  if (typeof p.exportId !== "string" || p.exportId.length < 8) throw new ImportRejected("exportId wajib diisi.", []);
  if (p.schemaVersion !== 1) throw new ImportRejected(`schemaVersion ${String(p.schemaVersion)} tidak didukung.`, []);
  if (!Array.isArray(p.records) || p.records.length === 0) throw new ImportRejected("records kosong.", []);
  if (p.records.length > 5000) throw new ImportRejected("Maksimal 5000 baris per impor.", []);

  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  const out: Product[] = [];
  p.records.forEach((r, index) => {
    const bad = (field: string, message: string) => issues.push({ index, field, message });
    const code = typeof r.code === "string" ? r.code.trim() : "";
    if (!code) bad("code", "Kode wajib diisi.");
    else if (code.length > 32) bad("code", "Kode maksimal 32 karakter.");
    else if (seen.has(code)) bad("code", `Kode ${code} muncul lebih dari sekali.`);
    seen.add(code);
    const product = typeof r.product === "string" ? r.product.trim() : "";
    if (!product) bad("product", "Nama produk wajib diisi.");
    if (!Number.isInteger(r.quantity) || (r.quantity as number) < 0) bad("quantity", "Stok harus bilangan bulat >= 0.");
    if (typeof r.price !== "number" || !Number.isFinite(r.price) || r.price < 0) bad("price", "Harga harus angka >= 0.");
    out.push({ code, product, quantity: r.quantity as number, price: r.price as number });
  });
  if (issues.length) throw new ImportRejected(`${issues.length} masalah validasi; tidak ada data yang disimpan.`, issues);
  return out;
}

/**
 * Impor idempoten dalam satu transaksi. Pengiriman ulang exportId yang sama TIDAK menulis ulang data.
 * Kembalian dipakai sebagai konfirmasi ke FortuneSheet: hanya kembalikan sukses setelah COMMIT.
 */
export async function importProducts(db: DatabaseAdapter, payload: unknown, importedBy: string) {
  const records = validatePayload(payload);
  const p = payload as ExportPayload;
  return db.transaction(async (tx) => {
    const prev = await tx.findImport(p.exportId);
    if (prev) return { status: "duplicate" as const, inserted: prev.inserted, updated: prev.updated, hostRef: p.exportId };
    let inserted = 0;
    let updated = 0;
    for (const rec of records) {
      if ((await tx.upsertProduct(rec)) === "created") inserted += 1;
      else updated += 1;
    }
    await tx.insertImport({
      exportId: p.exportId,
      documentId: p.documentId,
      documentRevision: p.documentRevision,
      importedBy,
      inserted,
      updated,
      at: new Date().toISOString(),
    });
    return { status: "imported" as const, inserted, updated, hostRef: p.exportId };
  });
}

/** Adapter memori untuk demo/tes. Transaksi = salinan kerja yang di-commit hanya bila fungsi sukses. */
export class MemoryAdapter implements DatabaseAdapter {
  products = new Map<string, Product>();
  imports = new Map<string, ImportLogEntry>();

  async transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const products = new Map(this.products);
    const imports = new Map(this.imports);
    const tx: Tx = {
      findImport: async (id) => imports.get(id) ?? null,
      insertImport: async (e) => void imports.set(e.exportId, e),
      upsertProduct: async (p) => {
        const existed = products.has(p.code);
        products.set(p.code, p);
        return existed ? "updated" : "created";
      },
    };
    const result = await fn(tx); // bila melempar error, perubahan dibuang (rollback)
    this.products = products;
    this.imports = imports;
    return result;
  }

  async listProducts() {
    return [...this.products.values()];
  }
}
