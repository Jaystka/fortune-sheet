# Panduan Deployment (Bahasa Indonesia)

Panduan ini menjelaskan cara men-deploy **FortuneSheet self-hosted** (aplikasi spreadsheet + API + WebSocket kolaborasi) ke **Dokploy** langsung dari GitHub, memakai `Dockerfile` di root repositori dan MongoDB.

Ringkasan arsitektur:

```
Browser ──HTTPS──> Traefik (Dokploy) ──HTTP :3000──> container "app" ──> MongoDB (jaringan internal)
                  (TLS + WebSocket)     UI + /api + /ws
```

Satu container, satu port (3000), satu origin: halaman web, REST API (`/api/*`), dan WebSocket (`/ws`). Data tersimpan di MongoDB — bukan di container aplikasi — sehingga aman dari restart, rebuild, dan redeploy.

---

## 1. Push repositori ke GitHub

```bash
git checkout -b self-hosted          # atau langsung di master
git add -A
git status                           # pastikan tidak ada .env / rahasia
git commit -m "Self-hosted FortuneSheet app"
git remote -v                        # pastikan remote origin = repo GitHub Anda
git push -u origin self-hosted       # atau: git push origin master
```

Catatan:
- File `.env` sudah ada di `.gitignore`. **Jangan pernah** commit password/secret. Hanya `.env.example` yang boleh masuk repo.
- Jika repo bersifat private, pasang GitHub App Dokploy atau deploy key agar Dokploy dapat membacanya (Settings → Git di Dokploy).

## 2. Membuat service MongoDB di Dokploy

1. Buka project Dokploy Anda → **Create Service → Database → MongoDB**.
2. Isi:
   - **Name**: `fortune-mongo` (bebas)
   - **App Name**: mis. `fortune-mongo` (ini menjadi hostname internal)
   - **Database User**: mis. `fortune`
   - **Database Password**: password kuat. Gunakan karakter huruf/angka saja (mis. `openssl rand -hex 24`) supaya tidak perlu URL-encode.
   - **Docker Image**: `mongo:7` (atau versi 6/8)
3. Klik **Create**, lalu **Deploy**. Tunggu status *Running*.
4. **Jangan** isi External Port / jangan publikasikan port 27017 ke internet. Aplikasi mengakses MongoDB lewat jaringan internal Dokploy.

Volume data MongoDB dibuat otomatis oleh Dokploy dan tetap ada ketika aplikasi di-redeploy.

## 3. Mengambil Internal Connection URL

Pada halaman service MongoDB → tab **General** (bagian *Internal Credentials* / *Internal Connection URL*). Bentuknya kurang lebih:

```
mongodb://fortune:PASSWORD@fortune-mongo:27017
```

Untuk aplikasi ini, tambahkan nama database dan `authSource`:

```
MONGODB_URI=mongodb://fortune:PASSWORD@fortune-mongo:27017/fortune?authSource=admin
MONGODB_DATABASE=fortune
```

> Hostname (`fortune-mongo`) = *App Name* service MongoDB. Aplikasi dan MongoDB harus berada di jaringan Dokploy yang sama (default: `dokploy-network`, sudah otomatis).

## 4. Membuat Application di Dokploy

1. Project yang sama → **Create Service → Application**.
2. Name: `fortune-sheet`.
3. Tab **General → Provider**:
   - **Source**: GitHub (pilih akun/repo Anda dan branch yang di-push)
   - **Build Type**: `Dockerfile`
   - **Build Path**: `/`
   - **Dockerfile Path**: `./Dockerfile`
   - Klik **Save**.

## 5. Environment variables

Tab **Environment** pada Application, tempel dan sesuaikan (contoh lengkap ada di `.env.example`):

```env
NODE_ENV=production
HOST=0.0.0.0
PORT=3000
APP_URL=https://sheet.example.com
TRUST_PROXY=true

MONGODB_URI=mongodb://fortune:PASSWORD@fortune-mongo:27017/fortune?authSource=admin
MONGODB_DATABASE=fortune

ADMIN_EMAIL=admin@perusahaan.com
ADMIN_PASSWORD=<minimal 12 karakter>
SESSION_SECRET=<hasil: openssl rand -hex 32>
ALLOW_REGISTRATION=false
```

| Variabel | Wajib | Keterangan |
|---|---|---|
| `MONGODB_URI` | ya | Connection string MongoDB (lihat bagian 3). |
| `MONGODB_DATABASE` | tidak (`fortune`) | Nama database. |
| `SESSION_SECRET` | ya | Minimal 32 karakter; dipakai menandatangani cookie sesi. Mengganti nilainya akan me-logout semua pengguna. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | startup pertama | Membuat akun administrator jika belum ada. Password minimal 12 karakter. Aplikasi menolak start bila belum ada admin dan variabel ini kosong. |
| `ALLOW_REGISTRATION` | tidak (`false`) | `true` = pendaftaran mandiri di halaman login. |
| `APP_URL` | disarankan | URL publik `https://…` (tanpa slash akhir). Dipakai untuk cookie `Secure`, HSTS, dan pemeriksaan origin. |
| `TRUST_PROXY` | disarankan `true` di Dokploy | Mempercayai header `X-Forwarded-*` dari Traefik. |
| `HOST` / `PORT` | tidak (`0.0.0.0` / `3000`) | Alamat dan port listen. |
| `SESSION_TTL_HOURS` | tidak (`168`) | Masa berlaku sesi. |
| `MAX_DOCUMENT_BYTES` | tidak (`12582912`) | Batas ukuran dokumen (batas MongoDB 16 MiB). |
| `LOG_LEVEL` | tidak (`info`) | `debug`/`info`/`warn`/`error`. |

> Secret hanya diisi di Dokploy; tidak ada nilai rahasia di repositori.

## 6. Domain dan HTTPS

Tab **Domains → Add Domain**:

- **Host**: `sheet.example.com` (A record DNS harus mengarah ke IP server Dokploy)
- **Path**: `/`
- **Container Port**: `3000`
- **HTTPS**: aktif, **Certificate**: `Let's Encrypt`

Traefik menangani TLS dan otomatis meneruskan WebSocket (`/ws`) — tidak perlu konfigurasi tambahan. Browser memakai `wss://` otomatis ketika halaman dibuka lewat HTTPS.

Kemudian klik **Deploy**. Opsional: aktifkan **Auto Deploy** (tab General/Deployments) agar setiap `git push` ke branch tersebut otomatis build ulang dan redeploy (webhook GitHub).

Verifikasi: buka `https://sheet.example.com/health` → `{"status":"ok"}` dan `https://sheet.example.com/ready` → `{"status":"ready","mongodb":"up"}`.

## 7. Inisialisasi akun administrator

1. Pada deploy pertama, aplikasi membaca `ADMIN_EMAIL` dan `ADMIN_PASSWORD` lalu membuat akun admin di MongoDB (lihat log: `initial administrator created`).
2. Buka `https://sheet.example.com`, login dengan kredensial tersebut.
3. Menu **Pengguna** (khusus admin) untuk menambah pengguna, mengubah peran, menonaktifkan, atau mereset password.
4. Setelah admin terbentuk, `ADMIN_PASSWORD` **tidak** dipakai lagi (mengubahnya di env tidak mengubah password akun yang sudah ada). Anda boleh mengosongkan `ADMIN_PASSWORD` setelah login pertama; gunakan menu Pengguna untuk reset password.

## 8. Backup dan restore MongoDB

**Backup** (jalankan di server Dokploy, ganti nama container dengan hasil `docker ps | grep fortune-mongo`):

```bash
docker exec fortune-mongo-container sh -c \
  'mongodump --uri "mongodb://fortune:PASSWORD@localhost:27017/fortune?authSource=admin" --archive --gzip' \
  > fortune-$(date +%F).archive.gz
```

**Restore**:

```bash
docker exec -i fortune-mongo-container sh -c \
  'mongorestore --uri "mongodb://fortune:PASSWORD@localhost:27017/?authSource=admin" --archive --gzip --drop' \
  < fortune-2026-01-01.archive.gz
```

`--drop` mengganti koleksi yang ada. Hentikan aplikasi (atau pastikan tidak ada yang sedang mengedit) saat restore.

Alternatif: gunakan fitur **Backups** pada service MongoDB di Dokploy (jadwal otomatis ke S3). Simpan backup di luar server. Uji restore secara berkala.

## 9. Update aplikasi tanpa kehilangan data

Data ada di MongoDB (volume terpisah dari container aplikasi), jadi update aman:

1. `git push` perubahan ke GitHub → Dokploy build ulang (otomatis bila Auto Deploy aktif, atau klik **Deploy**).
2. Container lama dihentikan dengan graceful shutdown (SIGTERM), container baru start dan memakai data MongoDB yang sama.
3. Pengguna yang sedang membuka editor akan tersambung ulang otomatis; perubahan yang belum tersimpan akan dikirim saat koneksi pulih.

Jangan menghapus service/volume MongoDB saat mengganti aplikasi. Sebelum update besar, lakukan backup (bagian 8).

## 10. Menjalankan dengan Docker Compose (di luar Dokploy)

```bash
cp .env.example .env     # isi MONGO_ROOT_PASSWORD, ADMIN_*, SESSION_SECRET, APP_URL
docker compose up -d --build
```

`docker-compose.yml` menjalankan aplikasi + MongoDB (volume `mongo-data`, jaringan internal, tanpa port MongoDB ke host). Aplikasi tersedia di `http://localhost:3000`.

Hanya aplikasi dengan MongoDB eksternal: `docker compose -f docker-compose.app-only.yml up -d --build` (butuh `MONGODB_URI` di `.env`).

> Tanpa reverse proxy HTTPS, biarkan `TRUST_PROXY=false` dan `APP_URL=http://…`. Jangan expose aplikasi ke internet tanpa HTTPS karena cookie sesi dan password dikirim lewat jaringan.

## 10b. Mode embed dan Integration API (opsional)

Untuk menyematkan editor di aplikasi lain, tambahkan variabel berikut di tab **Environment** (penjelasan di `EMBEDDING.md` dan `INTEGRATION.md`):

```env
EMBED_ENABLED=true
EMBED_ALLOWED_ORIGINS=https://app.example.com
EMBED_TOKEN_SECRET=<openssl rand -hex 32>
INTEGRATION_API_KEY=<openssl rand -hex 32>
```

Pastikan reverse proxy tidak menimpa header `Content-Security-Policy` / `X-Frame-Options` untuk path `/embed*`, dan meneruskan header `Sec-WebSocket-Protocol`. Bundle SDK ikut ter-build di Dockerfile.

## 11. Pemecahan masalah

| Gejala | Penyebab & solusi |
|---|---|
| Container langsung berhenti, log: `Konfigurasi tidak valid` | Variabel wajib kosong/terlalu pendek. Periksa `MONGODB_URI`, `SESSION_SECRET` (≥32), `ADMIN_PASSWORD` (≥12). |
| Log: `Belum ada akun administrator` | Database baru tetapi `ADMIN_EMAIL`/`ADMIN_PASSWORD` kosong. Isi lalu redeploy. |
| `MongoServerSelectionError` / `ENOTFOUND fortune-mongo` | Hostname salah (harus *App Name* service MongoDB) atau service MongoDB belum *Running*. Cek `/ready` (503 = MongoDB tidak terjangkau). |
| `Authentication failed` | User/password salah atau lupa `?authSource=admin`. Password dengan karakter khusus harus di-URL-encode (`@`→`%40`, `:`→`%3A`, `/`→`%2F`). |
| 502 / 504 Bad Gateway dari Traefik | Container Port di Domains bukan `3000`, atau aplikasi crash/belum sehat. Lihat tab **Logs**. |
| Login berhasil tetapi langsung kembali ke halaman login | `APP_URL` memakai `https` tetapi akses lewat `http` (cookie `Secure` tidak terkirim), atau `TRUST_PROXY` salah. Akses lewat HTTPS dan set `TRUST_PROXY=true`. |
| Error 403 "Origin tidak diizinkan" | Domain yang diakses tidak sama dengan `APP_URL`/Host. Samakan `APP_URL` dengan domain di Dokploy. |
| Indikator "Terputus" di editor, WebSocket gagal | Proxy lain di depan Traefik (mis. Cloudflare) menolak WebSocket, atau `APP_URL` berbeda dengan domain. Pastikan WebSockets aktif di Cloudflare. Editor tetap menyimpan lewat REST saat WebSocket putus. |
| "Konflik versi" di editor | Dokumen diganti dari tempat lain (mis. impor) saat Anda offline. Pilih memuat versi server atau menimpa dengan versi Anda. |
| Error 413 saat menyimpan | Dokumen melebihi `MAX_DOCUMENT_BYTES`/16 MiB MongoDB. Kurangi data atau pecah dokumen. |
| Build gagal `yarn install` / kehabisan memori | Build membutuhkan ±2 GB RAM. Tambah RAM/swap server build. |
| Lupa password admin | Buat admin lain lewat database: hapus user admin lama di koleksi `users` lalu redeploy dengan `ADMIN_EMAIL`/`ADMIN_PASSWORD` baru, atau minta admin lain mereset lewat menu Pengguna. |

Log aplikasi berformat JSON satu baris per kejadian (`level`, `msg`, `time`, …) dan tersedia di tab **Logs** Dokploy.
