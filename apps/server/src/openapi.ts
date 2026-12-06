import type { Config } from "./config";

const err = { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
const json = (schema: unknown) => ({ "application/json": { schema } });
const idParam = { name: "id", in: "path", required: true, schema: { type: "string", pattern: "^[a-f0-9]{24}$" } };
const sec = [{ IntegrationKey: [] }];
const common = {
  "400": err,
  "401": err,
  "404": err,
  "409": err,
  "413": err,
  "429": err,
};

export function buildOpenApi(config: Config) {
  return {
    openapi: "3.0.3",
    info: {
      title: "FortuneSheet Integration API",
      version: "1.0.0",
      description:
        "API server-ke-server untuk dokumen spreadsheet, sesi embed, import/ekspor data terstruktur, webhook, dan riwayat ekspor. " +
        "Autentikasi: header `X-Integration-Key` (nilai INTEGRATION_API_KEY) atau sesi administrator. " +
        "Kunci ini TIDAK BOLEH dikirim ke browser. Batas ukuran body mengikuti MAX_DOCUMENT_BYTES; rate limit 300 permintaan/menit/IP.",
    },
    servers: [{ url: config.appUrl ? `${config.appUrl}/api/integration` : "/api/integration" }],
    components: {
      securitySchemes: {
        IntegrationKey: { type: "apiKey", in: "header", name: "X-Integration-Key" },
        EmbedToken: { type: "http", scheme: "bearer", description: "Token sesi embed berumur pendek (hanya untuk /api/embed/*)." },
      },
      schemas: {
        Error: {
          type: "object",
          properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, details: {} } } },
        },
        ColumnMapping: {
          type: "object",
          required: ["column", "field"],
          properties: {
            column: { type: "string", description: "Huruf kolom (A) atau teks header." },
            field: { type: "string" },
            type: { type: "string", enum: ["string", "integer", "number", "boolean", "date", "auto"] },
            required: { type: "boolean" },
            default: {},
          },
        },
        ExportConfig: {
          type: "object",
          properties: {
            sheetName: { type: "string" },
            sheetNames: { oneOf: [{ type: "boolean", enum: [true] }, { type: "array", items: { type: "string" } }] },
            range: { type: "string", example: "A2:D100" },
            headerRow: { type: "integer", minimum: 0 },
            startRow: { type: "integer", minimum: 1 },
            endRow: { type: "integer", minimum: 1 },
            skipEmptyRows: { type: "boolean", default: true },
            valueMode: { type: "string", enum: ["calculated", "formula"], default: "calculated" },
            includeFormulas: { type: "boolean" },
            columns: { type: "array", items: { $ref: "#/components/schemas/ColumnMapping" } },
          },
        },
        ImportData: {
          type: "object",
          required: ["sheetName"],
          properties: {
            sheetName: { type: "string" },
            columns: { type: "array", items: { type: "string" } },
            records: { type: "array", items: { type: "object" } },
            rows: { type: "array", items: { type: "array", items: {} } },
            header: { type: "boolean", default: true },
            startCell: { type: "string", example: "A1" },
          },
        },
        Document: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            revision: { type: "integer" },
            sizeBytes: { type: "integer" },
            sheetCount: { type: "integer" },
            sheets: { type: "array", items: { type: "object" } },
          },
        },
        Export: {
          type: "object",
          properties: {
            exportId: { type: "string" },
            documentId: { type: "string" },
            documentRevision: { type: "integer" },
            sheetName: { type: "string" },
            range: { type: "string" },
            recordCount: { type: "integer" },
            invalidCount: { type: "integer" },
            channel: { type: "string", enum: ["postMessage", "webhook", "api"] },
            status: { type: "string", enum: ["pending", "confirmed", "failed"] },
            message: { type: "string" },
            attempts: { type: "array", items: { type: "object" } },
          },
        },
      },
    },
    security: sec,
    paths: {
      "/documents": {
        post: {
          summary: "Buat dokumen",
          description: "Buat dari `sheets` mentah atau dari `data` terstruktur. Dokumen ditandai `integrationManaged`.",
          requestBody: {
            required: true,
            content: json({
              type: "object",
              properties: {
                name: { type: "string" },
                externalRef: { type: "string" },
                sheets: { type: "array", items: { type: "object" } },
                data: { $ref: "#/components/schemas/ImportData" },
              },
            }),
          },
          responses: { "201": { description: "Dibuat", content: json({ type: "object", properties: { document: { $ref: "#/components/schemas/Document" } } }) }, ...common },
        },
      },
      "/documents/{id}": {
        get: { summary: "Ambil dokumen (termasuk sheets)", parameters: [idParam], responses: { "200": { description: "OK", content: json({ type: "object", properties: { document: { $ref: "#/components/schemas/Document" } } }) }, ...common } },
      },
      "/documents/{id}/content": {
        put: {
          summary: "Ganti seluruh isi dokumen (optimistic concurrency)",
          parameters: [idParam],
          requestBody: { required: true, content: json({ type: "object", required: ["baseRevision", "sheets"], properties: { baseRevision: { type: "integer" }, sheets: { type: "array", items: { type: "object" } } } }) },
          responses: { "200": { description: "revision baru" }, ...common },
        },
      },
      "/documents/{id}/import": {
        post: {
          summary: "Import data terstruktur ke worksheet",
          description:
            "mode: createSheet | replaceSheet | updateSheet | replaceRange. Operasi yang menimpa sel berisi akan ditolak (409, requiresConfirmation) kecuali `confirmReplace: true`.",
          parameters: [idParam],
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["data"],
              properties: {
                mode: { type: "string", enum: ["createSheet", "replaceSheet", "updateSheet", "replaceRange"] },
                data: { $ref: "#/components/schemas/ImportData" },
                baseRevision: { type: "integer" },
                confirmReplace: { type: "boolean" },
              },
            }),
          },
          responses: { "200": { description: "revision, range, overwrittenCells" }, ...common },
        },
      },
      "/documents/{id}/export": {
        post: {
          summary: "Ekspor data terstruktur dari dokumen",
          parameters: [idParam],
          requestBody: {
            content: json({
              type: "object",
              properties: { format: { type: "string", enum: ["records", "array", "csv", "raw"] }, config: { $ref: "#/components/schemas/ExportConfig" } },
            }),
          },
          responses: { "200": { description: "records/array/csv/raw" }, ...common },
        },
      },
      "/documents/{id}/embed-sessions": {
        post: {
          summary: "Buat sesi embed berumur pendek",
          description: "`origin` harus terdaftar di EMBED_ALLOWED_ORIGINS. Token dikirim ke browser lewat SDK (postMessage), bukan URL.",
          parameters: [idParam],
          requestBody: {
            required: true,
            content: json({
              type: "object",
              required: ["origin"],
              properties: {
                permission: { type: "string", enum: ["view", "edit"], default: "view" },
                origin: { type: "string", example: "https://app.example.com" },
                ttlSeconds: { type: "integer", minimum: 30, maximum: 3600 },
                user: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } },
                allowWebhook: { type: "boolean" },
              },
            }),
          },
          responses: { "201": { description: "token, expiresAt, embedUrl" }, "403": err, ...common },
        },
      },
      "/embed-sessions/{jti}": {
        delete: { summary: "Cabut sesi embed", parameters: [{ name: "jti", in: "path", required: true, schema: { type: "string" } }], responses: { "204": { description: "Dicabut" }, ...common } },
      },
      "/webhooks": {
        get: { summary: "Daftar tujuan webhook", responses: { "200": { description: "OK" }, ...common } },
        post: {
          summary: "Tambah tujuan webhook",
          description: "HTTPS wajib di production; alamat privat/loopback ditolak (SSRF). `secret` (min 16 karakter) dipakai untuk tanda tangan HMAC-SHA256 dan disimpan terenkripsi.",
          requestBody: { required: true, content: json({ type: "object", required: ["name", "url", "secret"], properties: { name: { type: "string" }, url: { type: "string" }, secret: { type: "string" }, enabled: { type: "boolean" } } }) },
          responses: { "201": { description: "Dibuat" }, ...common },
        },
      },
      "/webhooks/{id}": {
        patch: { summary: "Ubah webhook", parameters: [idParam], responses: { "200": { description: "OK" }, ...common } },
        delete: { summary: "Hapus webhook", parameters: [idParam], responses: { "204": { description: "Dihapus" }, ...common } },
      },
      "/exports": {
        get: {
          summary: "Riwayat ekspor & status pengiriman",
          parameters: [
            { name: "documentId", in: "query", schema: { type: "string" } },
            { name: "exportId", in: "query", schema: { type: "string" } },
            { name: "status", in: "query", schema: { type: "string", enum: ["pending", "confirmed", "failed"] } },
            { name: "limit", in: "query", schema: { type: "integer", maximum: 200 } },
          ],
          responses: { "200": { description: "OK", content: json({ type: "object", properties: { exports: { type: "array", items: { $ref: "#/components/schemas/Export" } } } }) }, ...common },
        },
      },
    },
    "x-embed-api": {
      description:
        "Endpoint /api/embed/* dipakai oleh iframe dengan `Authorization: Bearer <token embed>`: GET /config, GET /document, GET /webhooks, POST /exports, POST /exports/{exportId}/result.",
    },
  };
}
