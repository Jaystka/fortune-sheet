/**
 * Membuat embed session lewat Integration API (server-ke-server).
 * Kunci INTEGRATION_API_KEY hanya ada di sini; browser hanya menerima token berumur pendek (±5 menit).
 */
export default defineEventHandler(async (event) => {
  const user = requireUser(event);
  const config = useRuntimeConfig(event);
  const body = await readBody<{ documentId?: string; permission?: "view" | "edit" }>(event);
  if (!body?.documentId || !/^[a-f0-9]{24}$/i.test(body.documentId)) {
    throw createError({ statusCode: 400, statusMessage: "documentId tidak valid." });
  }
  // TODO: pastikan `user` berhak membuka dokumen ini di aplikasi Anda sebelum menerbitkan token.
  try {
    const r = await $fetch<{ token: string; expiresAt: string }>(
      `${config.fortunesheetUrl}/api/integration/documents/${body.documentId}/embed-sessions`,
      {
        method: "POST",
        headers: { "X-Integration-Key": config.fortunesheetIntegrationKey },
        body: { origin: config.appOrigin, permission: body.permission === "view" ? "view" : "edit", user: { id: user.id, name: user.name } },
      }
    );
    return { token: r.token, expiresAt: r.expiresAt };
  } catch (e: any) {
    // jangan membocorkan detail upstream (atau kunci) ke browser
    console.error("embed-session gagal:", e?.statusCode, e?.data?.error?.message);
    throw createError({ statusCode: 502, statusMessage: "Gagal membuat sesi spreadsheet." });
  }
});
