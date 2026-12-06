# Integration API (server-ke-server)

Dipakai backend aplikasi Anda untuk mengelola dokumen, impor/ekspor, sesi embed, dan webhook. Spesifikasi lengkap: `GET /api/integration/openapi.json`.

## Autentikasi

Kirim header `X-Integration-Key: <INTEGRATION_API_KEY>` (minimal 32 karakter). Simpan hanya di server. Bila `INTEGRATION_API_KEY` kosong, API hanya dapat dipakai oleh administrator yang login.

## Endpoint (prefix `/api/integration`)

| Method | Path | Fungsi |
|---|---|---|
| GET | `/openapi.json` | Spesifikasi OpenAPI |
| POST | `/documents` | Membuat dokumen |
| GET | `/documents/:id` | Metadata dokumen |
| PUT | `/documents/:id/content` | Mengganti isi dokumen |
| POST | `/documents/:id/import` | Mengimpor data ke range tertentu |
| POST | `/documents/:id/export` | Mengekspor data (records/array/csv/raw/xlsx) |
| POST | `/documents/:id/embed-sessions` | Membuat token embed (`origin`, `permission`, `user`) |
| DELETE | `/embed-sessions/:jti` | Mencabut token |
| GET / POST | `/webhooks` | Daftar / buat webhook |
| PATCH / DELETE | `/webhooks/:id` | Ubah / hapus webhook |
| GET | `/exports` | Riwayat ekspor |

Contoh membuat sesi embed:

```bash
curl -X POST "$SHEET_URL/api/integration/documents/$DOC_ID/embed-sessions" \
  -H "X-Integration-Key: $INTEGRATION_API_KEY" -H "content-type: application/json" \
  -d '{"origin":"https://app.example.com","permission":"edit","user":{"id":"u1","name":"Budi"}}'
```

## Webhook

Event `spreadsheet.export` dikirim lewat POST JSON dengan header:

- `X-FortuneSheet-Event-Id`
- `X-FortuneSheet-Timestamp` (detik)
- `X-FortuneSheet-Signature: v1=<hex>`

Tanda tangan = HMAC-SHA256 atas `"<timestamp>.<eventId>.<body mentah>"` dengan secret webhook. Tolak permintaan bila selisih timestamp lebih dari 300 detik, dan bandingkan tanda tangan dengan perbandingan waktu-konstan. Fungsi acuan: `verifyWebhookSignature` di `apps/server/src/webhooks.ts`.

Perilaku pengiriman: timeout `WEBHOOK_TIMEOUT_MS`; retry untuk 5xx, 408, dan 429; tidak retry untuk 4xx lain. Secret disimpan terenkripsi, dan riwayat pengiriman disimpan di MongoDB. URL webhook dicek terhadap SSRF (alamat privat dan `http://` ditolak, kecuali `WEBHOOK_ALLOW_INSECURE=true` untuk development).

Receiver sebaiknya idempoten berdasarkan `eventId`, karena retry bisa mengirim event yang sama lebih dari sekali.

## Riwayat ekspor

Menyimpan jumlah baris dan hash, bukan data yang diekspor.
