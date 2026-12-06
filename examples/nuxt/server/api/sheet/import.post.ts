/** Menerima payload ekspor dari FortuneSheet, memvalidasi aturan bisnis, lalu menyimpan ke database aplikasi ini. */
export default defineEventHandler(async (event) => {
  const user = requireUser(event);
  const payload = await readBody(event);
  try {
    // Hanya mengembalikan sukses SETELAH transaksi database berhasil di-commit.
    return await importProducts(db, payload, user.id);
  } catch (e) {
    if (e instanceof ImportRejected) {
      throw createError({ statusCode: 422, statusMessage: e.message, data: { issues: e.issues } });
    }
    console.error("impor gagal:", (e as Error).message);
    throw createError({ statusCode: 500, statusMessage: "Impor gagal; tidak ada data yang disimpan." });
  }
});
