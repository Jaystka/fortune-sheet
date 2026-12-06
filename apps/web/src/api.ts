export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) {
    super(message);
  }
}

export type User = { id: string; email: string; name: string; role: "admin" | "user"; disabled?: boolean; createdAt?: string };
export type DocSummary = {
  id: string;
  name: string;
  access: "owner" | "editor" | "viewer";
  ownerId: string;
  ownerEmail?: string;
  revision: number;
  sizeBytes: number;
  sheetCount: number;
  createdAt: string;
  updatedAt: string;
};
export type Collaborator = { userId: string; email: string; name: string; role: "editor" | "viewer" };

// Embedded mode authenticates with a short-lived bearer token held only in memory (never in the URL or storage).
let embedToken: string | null = null;
export const setEmbedToken = (t: string | null) => {
  embedToken = t;
};
export const getEmbedToken = () => embedToken;

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(embedToken ? { Authorization: `Bearer ${embedToken}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "network", "Tidak dapat terhubung ke server. Periksa koneksi Anda.");
  }
  if (res.status === 204) return undefined as T;
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code || "error", e?.message || `Permintaan gagal (${res.status})`, e?.details);
  }
  return data as T;
}

export function formatDate(v: string | Date) {
  return new Date(v).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
