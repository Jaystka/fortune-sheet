import type { H3Event } from "h3";

/**
 * GANTI dengan autentikasi aplikasi Anda (session cookie, JWT, dsb.) dan periksa bahwa pengguna
 * memang berhak atas dokumen ini. Contoh ini hanya menolak permintaan tanpa header demo.
 */
export function requireUser(event: H3Event): { id: string; name: string } {
  const demo = getHeader(event, "x-demo-user") || getCookie(event, "demo_user") || "demo";
  if (!demo) throw createError({ statusCode: 401, statusMessage: "Silakan login." });
  return { id: demo, name: demo };
}
