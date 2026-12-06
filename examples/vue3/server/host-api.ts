/**
 * CONTOH backend aplikasi host (menempel ke dev server Vite). Pisahkan dari server produksi FortuneSheet.
 *   POST /api/sheet/session  -> membuat embed session lewat Integration API (server-ke-server)
 *   POST /api/sheet/import   -> memvalidasi payload ekspor & menyimpannya ke database MILIK APLIKASI INI
 */
import type { Plugin } from "vite";
import { ImportRejected, importProducts, MemoryAdapter } from "../../shared/host-import.ts";

const db = new MemoryAdapter(); // ganti dengan adapter PostgreSQL/MySQL/Prisma Anda

export function hostApi(env: Record<string, string>): Plugin {
  const sheetUrl = env.FORTUNESHEET_URL || "http://localhost:3000";
  const apiKey = env.FORTUNESHEET_INTEGRATION_KEY || ""; // rahasia: hanya ada di server ini
  const documentId = env.FORTUNESHEET_DOCUMENT_ID || "";
  const appOrigin = env.APP_ORIGIN || "http://localhost:5174";

  const readJson = (req: any) =>
    new Promise<any>((resolve, reject) => {
      let b = "";
      req.on("data", (c: Buffer) => (b += c));
      req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch (e) { reject(e); } });
    });
  const send = (res: any, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  };

  return {
    name: "host-api",
    configureServer(server) {
      server.middlewares.use("/api/sheet/session", async (req, res) => {
        if (req.method !== "POST") return send(res, 405, { error: "method" });
        // TODO: autentikasi pengguna aplikasi Anda & pastikan ia boleh membuka dokumen ini.
        const r = await fetch(`${sheetUrl}/api/integration/documents/${documentId}/embed-sessions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-integration-key": apiKey },
          body: JSON.stringify({ origin: appOrigin, permission: "edit", user: { id: "demo", name: "Demo" } }),
        });
        const j: any = await r.json();
        if (!r.ok) return send(res, 502, { error: j?.error?.message || "Gagal membuat sesi embed." });
        send(res, 200, { token: j.token }); // hanya token berumur pendek yang dikirim ke browser
      });

      server.middlewares.use("/api/sheet/import", async (req, res) => {
        if (req.method !== "POST") return send(res, 405, { error: "method" });
        try {
          const result = await importProducts(db, await readJson(req), "demo");
          send(res, 200, result);
        } catch (e) {
          if (e instanceof ImportRejected) return send(res, 422, { error: e.message, issues: e.issues });
          send(res, 500, { error: "Kesalahan server." });
        }
      });

      server.middlewares.use("/api/products", async (_req, res) => send(res, 200, await db.listProducts()));
    },
  };
}
