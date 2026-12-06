# Menyematkan Editor (iframe) di Aplikasi Lain

Editor FortuneSheet dapat disematkan di website lain lewat iframe dan dikendalikan dengan SDK `@fortune-sheet/embed-sdk` (folder `apps/sdk`). Komunikasi memakai `postMessage` dengan protokol berversi.

## 1. Konfigurasi server

Isi variabel berikut (lihat `.env.example`):

| Variabel | Keterangan |
|---|---|
| `EMBED_ENABLED=true` | Mengaktifkan `/embed/:documentId` dan `/api/embed/*`. |
| `EMBED_ALLOWED_ORIGINS` | Daftar origin yang boleh menyematkan editor, dipisah koma, tanpa slash akhir. Dipakai untuk CSP `frame-ancestors`, validasi `postMessage`, dan penerbitan token. |
| `EMBED_TOKEN_SECRET` | Minimal 32 karakter acak (`openssl rand -hex 32`). Wajib bila embed aktif. |
| `EMBED_TOKEN_TTL_SECONDS` | Masa berlaku token, 30-3600 detik (default 300). SDK memperbarui token otomatis. |
| `INTEGRATION_API_KEY` | Kunci server-ke-server untuk membuat sesi embed (lihat `INTEGRATION.md`). Jangan pernah dikirim ke browser. |

Hanya halaman `/embed*` yang boleh di-frame oleh origin tersebut. Semua halaman lain tetap `X-Frame-Options: SAMEORIGIN`.

## 2. Alur token

1. Browser pengguna meminta token ke **backend aplikasi Anda**.
2. Backend Anda memanggil `POST /api/integration/documents/:id/embed-sessions` dengan header `X-Integration-Key` (lihat `INTEGRATION.md`).
3. Backend mengembalikan hanya token berumur pendek ke browser.
4. SDK mengirim token ke iframe lewat `postMessage`. Token tidak pernah ada di URL. Untuk WebSocket, token dikirim lewat header `Sec-WebSocket-Protocol`.

Token terikat pada satu dokumen, satu origin, dan satu mode (`edit` atau `view`), serta bisa dicabut.

## 3. Memakai SDK

```ts
import { FortuneSheetEmbed } from "@fortune-sheet/embed-sdk";

const embed = new FortuneSheetEmbed({
  container: "#sheet",
  baseUrl: "https://sheet.example.com",
  documentId: "DOC_ID",
  getSessionToken: () => fetch("/api/sheet/session", { method: "POST" }).then(r => r.json()).then(j => j.token),
  mode: "edit",
  theme: "light",
  export: {
    buttonLabel: "Kirim ke Aplikasi",
    headerRow: 1,
    columns: [
      { column: "A", field: "sku", type: "string", required: true },
      { column: "B", field: "stock", type: "integer" },
    ],
  },
});

embed.on("export", async (payload) => {
  // Kirim ke backend Anda. Resolve = sukses dilaporkan ke editor, reject = gagal dilaporkan.
  await fetch("/api/sheet/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
});

await embed.ready();
```

Buat instance hanya di browser (mis. `onMounted` / `useEffect`), bukan saat SSR.

### Opsi

`container`, `baseUrl`, `documentId`, `sessionToken` atau `getSessionToken` (salah satu wajib), `mode`, `theme`, `export`, `timeoutMs` (15000), `readyTimeoutMs` (30000), `iframeTitle`, `iframeClassName`.

### Method

`ready()`, `destroy()`, `getData()`, `setData(params)`, `getSheets()`, `getSheetData(sheetName, config?)`, `getSelectedRange()`, `exportData(config?)`, `save()`, `setReadOnly(bool)`, `setTheme(theme)`, `completeExport(exportId, result)`, `setSessionToken(token)`.

### Event

`ready`, `change`, `saved`, `export`, `error`, `selectionChange`, `tokenRequest`.

## 4. Keamanan

- Pesan keluar selalu memakai origin editor yang persis sebagai `targetOrigin`, tidak pernah `"*"`.
- Pesan masuk harus berasal dari window iframe kita dan origin editor, serta lolos validasi skema.
- Setiap permintaan punya id unik, dicocokkan dengan responsnya, dan memiliki timeout.
- Origin yang tidak ada di `EMBED_ALLOWED_ORIGINS` ditolak oleh CSP dan oleh penerbitan token.

## 5. Keterbatasan

- **Tema gelap:** area sheet hanya diinversi warnanya, karena editor tidak punya mode gelap bawaan.
- **`setData` dan kolaborasi langsung:** `setData` untuk seluruh workbook mengganti dokumen dan membuat editor live lain memuat ulang. Perubahan tidak digabung.

## 6. Contoh

- `examples/vue3`: aplikasi Vue 3 dengan backend contoh (`server/host-api.ts`).
- `examples/nuxt`: contoh Nuxt (belum diverifikasi build-nya).
- `examples/shared`: komponen Vue dan logika impor (`DatabaseAdapter`) yang dipakai bersama.
