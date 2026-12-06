/** postMessage protocol between the host page (SDK) and the embedded editor. Version 1. */
export const NS = "fortune-sheet-embed";
export const PROTOCOL_VERSION = 1;

export type Envelope = {
  ns: typeof NS;
  v: number;
  kind: "request" | "response" | "event";
  id?: string;
  method?: string;
  params?: Record<string, any>;
  ok?: boolean;
  result?: unknown;
  error?: { code: string; message: string };
  event?: string;
  payload?: unknown;
};

/** Methods the host may call. Anything else is rejected. */
export const HOST_METHODS = new Set([
  "init",
  "setToken",
  "getData",
  "setData",
  "getSheets",
  "getSheetData",
  "getSelectedRange",
  "exportData",
  "save",
  "setReadOnly",
  "setTheme",
  "completeExport",
]);

/** Strict structural validation; returns null for anything that is not a well-formed v1 envelope. */
export function parseEnvelope(data: unknown): Envelope | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  if (d.ns !== NS || d.v !== PROTOCOL_VERSION) return null;
  if (d.kind !== "request" && d.kind !== "response" && d.kind !== "event") return null;
  if (d.id !== undefined && (typeof d.id !== "string" || d.id.length > 100)) return null;
  if (d.kind === "request") {
    if (typeof d.id !== "string" || typeof d.method !== "string" || !HOST_METHODS.has(d.method)) return null;
    if (d.params !== undefined && (typeof d.params !== "object" || d.params === null || Array.isArray(d.params))) return null;
  }
  return d as unknown as Envelope;
}

export type ExportSettings = {
  /** Hide the "Kirim ke Aplikasi" button entirely. */
  enabled?: boolean;
  buttonLabel?: string;
  /** Predefined mapping; the user can still edit it unless hideMapping is true. */
  sheetName?: string;
  headerRow?: number;
  range?: string;
  columns?: { column: string; field: string; type?: string; required?: boolean; default?: any }[];
  hideMapping?: boolean;
  /** Wait this long for the host to confirm (ms). */
  confirmTimeoutMs?: number;
};

export type InitParams = {
  sessionToken: string;
  mode: "edit" | "view";
  theme: "light" | "dark";
  documentId?: string;
  export?: ExportSettings;
};

export type TokenClaims = { doc: string; origin: string; exp: number; perm: "view" | "edit"; wh?: boolean };

/** Decode (NOT verify) the token payload: the server is the only party that verifies the signature. */
export function decodeClaims(token: string): TokenClaims | null {
  try {
    const part = token.split(".")[1];
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const c = JSON.parse(json);
    if (typeof c.doc !== "string" || typeof c.origin !== "string" || typeof c.exp !== "number") return null;
    return c;
  } catch {
    return null;
  }
}
