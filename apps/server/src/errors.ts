export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
  }
}
export const badRequest = (m: string, d?: unknown) => new HttpError(400, "bad_request", m, d);
export const unauthorized = (m = "Silakan login terlebih dahulu.") => new HttpError(401, "unauthorized", m);
export const forbidden = (m = "Anda tidak memiliki akses.") => new HttpError(403, "forbidden", m);
export const notFound = (m = "Data tidak ditemukan.") => new HttpError(404, "not_found", m);
export const conflict = (m: string, d?: unknown) => new HttpError(409, "conflict", m, d);
export const tooLarge = (m: string) => new HttpError(413, "payload_too_large", m);
