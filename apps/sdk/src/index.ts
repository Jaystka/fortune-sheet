/**
 * @fortune-sheet/embed-sdk
 *
 * Embeds the FortuneSheet editor in an iframe and talks to it over a versioned postMessage protocol.
 * Security properties:
 *  - every outbound message uses the editor's exact origin as targetOrigin (never "*");
 *  - every inbound message must come from OUR iframe window AND the editor's origin, and must pass schema validation;
 *  - requests carry unique ids, are matched to a response, and time out;
 *  - the session token travels via postMessage, never in the iframe URL.
 */

export const NS = "fortune-sheet-embed";
export const PROTOCOL_VERSION = 1;

export type Theme = "light" | "dark";
export type Mode = "edit" | "view";
export type FieldType = "string" | "integer" | "number" | "boolean" | "date" | "auto";

export interface ColumnMapping {
  /** Column letter ("A") or header text. */
  column: string;
  field: string;
  type?: FieldType;
  required?: boolean;
  default?: string | number | boolean | null;
}

export interface ExportSettings {
  /** false hides the "Kirim ke Aplikasi" toolbar button. */
  enabled?: boolean;
  buttonLabel?: string;
  sheetName?: string;
  headerRow?: number;
  range?: string;
  columns?: ColumnMapping[];
  /** Hide the mapping editor; the host-provided `columns` are used as-is. */
  hideMapping?: boolean;
  /** How long the editor waits for the host to confirm an export (ms). Default 60000. */
  confirmTimeoutMs?: number;
}

export interface ExportConfig {
  sheetName?: string;
  sheetNames?: string[] | true;
  range?: string;
  headerRow?: number;
  startRow?: number;
  endRow?: number;
  skipEmptyRows?: boolean;
  columns?: ColumnMapping[];
  valueMode?: "calculated" | "formula";
  includeFormulas?: boolean;
  format?: "records" | "array" | "csv" | "raw" | "xlsx";
}

export interface ExportIssue {
  row: number;
  column: string;
  field?: string;
  code: "required" | "type" | "formula_error" | "formula_not_calculated";
  message: string;
  value?: unknown;
}

export interface SheetExport {
  sheetName: string;
  range: string;
  headers: string[];
  fields: string[];
  records: Record<string, unknown>[];
  rowNumbers: number[];
  rows: unknown[][];
  issues: ExportIssue[];
  validCount: number;
  invalidCount: number;
  skippedEmpty: number;
}

export interface SetDataParams {
  sheetName: string;
  columns?: string[];
  records?: Record<string, unknown>[];
  rows?: unknown[][];
  header?: boolean;
  startCell?: string;
  /** Default: replaceSheet when the sheet exists, createSheet otherwise. */
  mode?: "createSheet" | "replaceSheet" | "updateSheet" | "replaceRange";
  /** Skip the user's confirmation dialog for destructive replacements. */
  skipConfirm?: boolean;
}

export interface ExportPayload {
  exportId: string;
  idempotencyKey: string;
  documentId: string;
  documentRevision: number;
  sheetName: string;
  range: string;
  schemaVersion: number;
  records: Record<string, unknown>[];
}

export interface ExportResult {
  ok: boolean;
  message?: string;
  /** Optional identifier from the host's database (e.g. batch id). */
  hostRef?: string;
}

export interface EventMap {
  ready: { documentId: string; revision: number; permission: Mode; readOnly: boolean };
  change: { documentId: string; dirty: boolean };
  saved: { revision: number };
  export: ExportPayload;
  error: { code: string; message: string; source?: string };
  selectionChange: { sheetName?: string; range: string };
  tokenRequest: { reason: string };
}
export type EventName = keyof EventMap;
/** An `export` handler may return a promise: it resolves => success is reported, rejects => failure is reported. */
export type Handler<K extends EventName> = (payload: EventMap[K]) => unknown;

export interface FortuneSheetEmbedOptions {
  container: string | HTMLElement;
  /** Origin (and optional path prefix) of the FortuneSheet server, e.g. https://sheet.example.com */
  baseUrl: string;
  documentId: string;
  /** Short-lived token created by YOUR backend via POST /api/integration/documents/:id/embed-sessions. */
  sessionToken?: string;
  /** Called to obtain the first token (when sessionToken is omitted) and every refresh. */
  getSessionToken?: () => Promise<string>;
  mode?: Mode;
  theme?: Theme;
  export?: ExportSettings;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
  /** How long ready() waits for the editor (default 30000). */
  readyTimeoutMs?: number;
  iframeTitle?: string;
  iframeClassName?: string;
}

export class FortuneSheetEmbedError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "FortuneSheetEmbedError";
  }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; method: string };

const randomId = (): string => {
  const c: Crypto | undefined = typeof globalThis !== "undefined" ? (globalThis as any).crypto : undefined;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b);
  else for (let i = 0; i < b.length; i += 1) b[i] = Math.floor(Math.random() * 256);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

const EVENTS = new Set<string>(["ready", "change", "saved", "export", "error", "selectionChange", "tokenRequest"]);

export class FortuneSheetEmbed {
  readonly iframe: HTMLIFrameElement;
  readonly origin: string;
  private opts: FortuneSheetEmbedOptions;
  private pending = new Map<string, Pending>();
  private handlers = new Map<string, Set<(p: any) => unknown>>();
  private readyPromise: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (e: Error) => void;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private inited = false;
  private initializing = false;
  private destroyed = false;
  private isReady = false;
  private onMessage = (ev: MessageEvent) => this.handleMessage(ev);

  constructor(options: FortuneSheetEmbedOptions) {
    if (typeof document === "undefined") throw new FortuneSheetEmbedError("no_dom", "FortuneSheetEmbed harus dibuat di browser (mis. di onMounted/useEffect).");
    if (!options.documentId) throw new FortuneSheetEmbedError("bad_options", "documentId wajib diisi.");
    if (!options.sessionToken && !options.getSessionToken) throw new FortuneSheetEmbedError("bad_options", "sessionToken atau getSessionToken wajib diisi.");
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new FortuneSheetEmbedError("bad_options", "baseUrl tidak valid.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new FortuneSheetEmbedError("bad_options", "baseUrl harus http(s).");
    this.origin = url.origin;
    this.opts = { mode: "edit", theme: "light", timeoutMs: 15000, readyTimeoutMs: 30000, ...options };

    const el = typeof options.container === "string" ? document.querySelector<HTMLElement>(options.container) : options.container;
    if (!el) throw new FortuneSheetEmbedError("bad_options", `Container tidak ditemukan: ${String(options.container)}`);

    this.readyPromise = new Promise<void>((res, rej) => {
      this.resolveReady = res;
      this.rejectReady = rej;
    });
    this.readyPromise.catch(() => undefined); // avoid unhandled-rejection noise when nobody awaits ready()
    this.readyTimer = setTimeout(
      () => this.rejectReady(new FortuneSheetEmbedError("ready_timeout", "Editor tidak merespons. Periksa EMBED_ALLOWED_ORIGINS, CSP frame-ancestors, dan baseUrl.")),
      this.opts.readyTimeoutMs
    );

    // listen BEFORE the iframe starts loading so the editor's first "hello" is never missed
    window.addEventListener("message", this.onMessage);

    const iframe = document.createElement("iframe");
    iframe.title = options.iframeTitle || "Spreadsheet Editor";
    if (options.iframeClassName) iframe.className = options.iframeClassName;
    iframe.style.cssText = "width:100%;height:100%;border:0;display:block;";
    iframe.setAttribute("allow", "clipboard-read; clipboard-write");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.src = `${this.origin}${url.pathname.replace(/\/+$/, "")}/embed/${encodeURIComponent(options.documentId)}`;
    el.appendChild(iframe);
    this.iframe = iframe;
  }

  // ---------- lifecycle ----------
  ready(): Promise<void> {
    return this.readyPromise;
  }

  on<K extends EventName>(event: K, handler: Handler<K>): () => void {
    if (!EVENTS.has(event)) throw new FortuneSheetEmbedError("bad_event", `Event tidak dikenal: ${event}`);
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(handler as any);
    return () => this.off(event, handler);
  }

  off<K extends EventName>(event: K, handler: Handler<K>): void {
    this.handlers.get(event)?.delete(handler as any);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    window.removeEventListener("message", this.onMessage);
    if (this.readyTimer) clearTimeout(this.readyTimer);
    const err = new FortuneSheetEmbedError("destroyed", "Embed telah dihancurkan.");
    this.rejectReady(err);
    this.pending.forEach((p) => {
      clearTimeout(p.timer);
      p.reject(err);
    });
    this.pending.clear();
    this.handlers.clear();
    this.iframe.remove();
  }

  // ---------- public API ----------
  getData(): Promise<{ documentId: string; revision: number; name: string; sheets: any[] }> {
    return this.call("getData");
  }
  setData(params: SetDataParams): Promise<{ revision: number; range: string; overwrittenCells: number; rows: number; created: boolean }> {
    return this.call("setData", { ...params }, 60000);
  }
  getSheets(): Promise<{ id: string; name: string; index: number; rows: number; columns: number }[]> {
    return this.call("getSheets");
  }
  getSheetData(sheetName: string, config?: ExportConfig): Promise<SheetExport> {
    return this.call("getSheetData", { sheetName, config });
  }
  getSelectedRange(): Promise<{ sheetName: string; range: string; ranges: string[] } | null> {
    return this.call("getSelectedRange");
  }
  exportData(config: ExportConfig = {}): Promise<any> {
    const { format, ...rest } = config;
    return this.call("exportData", { format: format || "records", config: rest }, 60000);
  }
  save(): Promise<{ revision: number }> {
    return this.call("save", {}, 60000);
  }
  /** Can only restrict: a read-only session can never be upgraded from the browser. */
  setReadOnly(readOnly: boolean): Promise<{ readOnly: boolean }> {
    return this.call("setReadOnly", { readOnly });
  }
  setTheme(theme: Theme): Promise<{ theme: Theme }> {
    return this.call("setTheme", { theme });
  }
  /** Report the host backend's outcome for an `export` event (not needed when your handler returns a promise). */
  completeExport(exportId: string, result: ExportResult): Promise<{ ok: boolean }> {
    return this.call("completeExport", { exportId, ...result });
  }
  /** Give the editor a fresh token (called automatically when `getSessionToken` is configured). */
  setSessionToken(token: string): Promise<{ ok: boolean }> {
    return this.call("setToken", { token });
  }

  // ---------- internals ----------
  private post(msg: Record<string, unknown>): void {
    const win = this.iframe.contentWindow;
    if (!win || this.destroyed) throw new FortuneSheetEmbedError("destroyed", "Embed tidak aktif.");
    win.postMessage({ ns: NS, v: PROTOCOL_VERSION, ...msg }, this.origin); // explicit target origin, never "*"
  }

  private call<T = any>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.destroyed) return Promise.reject(new FortuneSheetEmbedError("destroyed", "Embed telah dihancurkan."));
    const needsReady = method !== "init";
    const run = (): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const id = randomId();
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new FortuneSheetEmbedError("timeout", `Permintaan "${method}" melewati batas waktu.`));
        }, timeoutMs ?? this.opts.timeoutMs);
        this.pending.set(id, { resolve, reject, timer, method });
        try {
          this.post({ kind: "request", id, method, params: params ?? {} });
        } catch (e) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(e as Error);
        }
      });
    return needsReady ? this.readyPromise.then(run) : run();
  }

  private emit<K extends EventName>(event: K, payload: EventMap[K]): unknown[] {
    const out: unknown[] = [];
    this.handlers.get(event)?.forEach((h) => {
      try {
        out.push(h(payload));
      } catch (e) {
        out.push(Promise.reject(e));
      }
    });
    return out;
  }

  private handleMessage(ev: MessageEvent): void {
    if (this.destroyed) return;
    if (ev.source !== this.iframe.contentWindow || ev.origin !== this.origin) return;
    const d = ev.data;
    if (!d || typeof d !== "object" || d.ns !== NS || d.v !== PROTOCOL_VERSION) return;

    if (d.kind === "response") {
      if (typeof d.id !== "string" || typeof d.ok !== "boolean") return;
      const p = this.pending.get(d.id);
      if (!p) return; // unknown or already-settled id
      this.pending.delete(d.id);
      clearTimeout(p.timer);
      if (d.ok) p.resolve(d.result);
      else {
        const e = d.error || {};
        p.reject(new FortuneSheetEmbedError(typeof e.code === "string" ? e.code : "error", typeof e.message === "string" ? e.message : "Permintaan gagal."));
      }
      return;
    }
    if (d.kind !== "event" || typeof d.event !== "string") return;

    if (d.event === "hello") {
      void this.initialize();
      return;
    }
    if (!EVENTS.has(d.event)) return;
    const payload = d.payload;
    if (d.event === "ready") {
      this.isReady = true;
      if (this.readyTimer) clearTimeout(this.readyTimer);
      this.resolveReady();
    }
    if (d.event === "tokenRequest") void this.refreshToken();
    if (d.event === "export") void this.dispatchExport(payload as ExportPayload);
    else this.emit(d.event as EventName, payload);
  }

  private async initialize(): Promise<void> {
    if (this.inited || this.initializing) return;
    this.initializing = true;
    try {
      const token = this.opts.sessionToken || (await this.opts.getSessionToken!());
      if (this.destroyed) return;
      await this.call("init", {
        sessionToken: token,
        documentId: this.opts.documentId,
        mode: this.opts.mode,
        theme: this.opts.theme,
        export: this.opts.export,
      });
      this.inited = true;
      this.opts.sessionToken = undefined; // never keep a stale token around
    } catch (e) {
      if (!this.destroyed) {
        if (this.readyTimer) clearTimeout(this.readyTimer);
        this.rejectReady(e as Error);
        this.emit("error", { code: (e as FortuneSheetEmbedError).code || "init_failed", message: (e as Error).message, source: "init" });
      }
    } finally {
      this.initializing = false;
    }
  }

  private async refreshToken(): Promise<void> {
    if (!this.opts.getSessionToken) {
      this.emit("tokenRequest", { reason: "expiring" });
      return;
    }
    try {
      await this.setSessionToken(await this.opts.getSessionToken());
    } catch (e) {
      this.emit("error", { code: "token_refresh_failed", message: (e as Error).message, source: "token" });
    }
  }

  private async dispatchExport(payload: ExportPayload): Promise<void> {
    const results = this.emit("export", payload);
    const promises = results.filter((r): r is Promise<unknown> => !!r && typeof (r as any).then === "function");
    if (!promises.length) return; // host will call completeExport() itself
    try {
      const settled = await Promise.all(promises);
      const first = settled.find((s) => s && typeof s === "object") as { message?: string; hostRef?: string; ok?: boolean } | undefined;
      await this.completeExport(payload.exportId, { ok: first?.ok !== false, message: first?.message, hostRef: first?.hostRef });
    } catch (e) {
      try {
        await this.completeExport(payload.exportId, { ok: false, message: (e as Error)?.message || "Aplikasi induk menolak data." });
      } catch {
        /* editor already timed the export out */
      }
    }
  }

  /** @internal test helper */
  get _ready(): boolean {
    return this.isReady;
  }
}

export default FortuneSheetEmbed;
