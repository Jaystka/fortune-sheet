import { useCallback, useEffect, useRef, useState } from "react";
import type { Op, Sheet } from "@fortune-sheet/core";
import type { WorkbookInstance } from "@fortune-sheet/react";
import { api, ApiError, Collaborator, getEmbedToken } from "./api";

export type Conn = "connecting" | "live" | "offline";
export type SaveStatus = "saved" | "dirty" | "saving" | "failed" | "conflict";
export type Access = "owner" | "editor" | "viewer";

export type LoadedDoc = {
  name: string;
  access: Access;
  sheets: Sheet[];
  collaborators: Collaborator[];
  /** bumped whenever the whole workbook must be re-mounted with new data */
  version: number;
};

const DEBOUNCE_MS = 1500;
const MAX_WAIT_MS = 8000;

export function toStored(sheets: Sheet[]): any[] {
  return sheets.map((s: any) => {
    const { data, ...rest } = s;
    if (Array.isArray(data)) {
      const celldata: any[] = [];
      for (let r = 0; r < data.length; r += 1) {
        const row = data[r];
        if (!row) continue;
        for (let c = 0; c < row.length; c += 1) if (row[c] != null) celldata.push({ r, c, v: row[c] });
      }
      return { ...rest, celldata };
    }
    return s;
  });
}

type Pending = { resolve: (v: any) => void; reject: (e: any) => void; timer: number };

export type SyncOptions = {
  /** Iframe mode: bearer-token auth, token-based WebSocket, no REST content endpoint. */
  embed?: { onTokenNeeded: () => void };
  events?: {
    onSaved?: (e: { revision: number }) => void;
    onSaveError?: (e: { code: string; message: string }) => void;
  };
};

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

export function useDocumentSync(id: string, opts: SyncOptions = {}) {
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const embedMode = !!opts.embed;
  const [load, setLoad] = useState<{ state: "loading" | "ready" | "error"; error: string }>({ state: "loading", error: "" });
  const [doc, setDoc] = useState<LoadedDoc | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  const [save, setSave] = useState<{ status: SaveStatus; message?: string; at?: Date }>({ status: "saved" });
  const workbookRef = useRef<WorkbookInstance>(null);

  const r = useRef({
    base: 0,
    dirty: false,
    editSeq: 0,
    firstDirtyAt: 0,
    latest: null as Sheet[] | null,
    inflight: false,
    timer: 0 as number,
    retryTimer: 0 as number,
    retries: 0,
    ws: null as WebSocket | null,
    seq: 0,
    pending: new Map<number, Pending>(),
    access: "viewer" as Access,
    remoteQueue: [] as { req: string; data: any }[],
    conflictRev: 0,
    disposed: false,
    reconnectTimer: 0 as number,
    reconnectDelay: 1000,
    version: 0,
    replaceNext: false,
    lastError: null as { code: string; message: string } | null,
    workbookRef: (() => null) as () => WorkbookInstance | null,
  });

  const applyServerState = useCallback((sheets: Sheet[], revision: number, extra: Partial<LoadedDoc> = {}) => {
    const s = r.current;
    window.clearTimeout(s.timer);
    window.clearTimeout(s.retryTimer);
    s.base = revision;
    s.dirty = false;
    s.latest = null;
    s.retries = 0;
    s.version += 1;
    setDoc((d) => ({
      name: d?.name ?? "",
      access: d?.access ?? s.access,
      collaborators: d?.collaborators ?? [],
      ...extra,
      sheets,
      version: s.version,
    }));
    setSave({ status: "saved" });
  }, []);

  // ---- saving ----
  const wsSave = useCallback((sheets: any[], base: number) => {
    const s = r.current;
    return new Promise<{ revision: number }>((resolve, reject) => {
      const ws = s.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new ApiError(0, "offline", "offline"));
      s.seq += 1;
      const saveId = s.seq;
      const timer = window.setTimeout(() => {
        s.pending.delete(saveId);
        reject(new ApiError(0, "timeout", "Server tidak merespons."));
      }, 20000);
      s.pending.set(saveId, { resolve, reject, timer });
      ws.send(JSON.stringify({ req: "save", saveId, baseRevision: base, sheets, ...(s.replaceNext ? { replace: true } : {}) }));
    });
  }, []);

  const doSave = useCallback(async () => {
    const s = r.current;
    window.clearTimeout(s.timer);
    if (!s.dirty || s.inflight || s.access === "viewer" || !s.latest || s.disposed) return;
    if (s.conflictRev) return; // wait for the user's decision
    const seqAtStart = s.editSeq;
    s.inflight = true;
    setSave({ status: "saving" });
    try {
      const payload = toStored(s.latest);
      let revision: number;
      if (s.ws && s.ws.readyState === WebSocket.OPEN) {
        revision = (await wsSave(payload, s.base)).revision;
      } else if (embedMode) {
        throw new ApiError(0, "offline", "Koneksi ke server belum tersedia.");
      } else {
        revision = (await api<{ revision: number }>("PUT", `/documents/${id}/content`, { baseRevision: s.base, sheets: payload })).revision;
      }
      s.base = Math.max(s.base, revision);
      s.inflight = false;
      s.retries = 0;
      s.replaceNext = false;
      s.lastError = null;
      optsRef.current.events?.onSaved?.({ revision });
      if (s.editSeq === seqAtStart) {
        s.dirty = false;
        if (!s.disposed) setSave({ status: "saved", at: new Date() });
      } else {
        s.timer = window.setTimeout(doSave, 300);
        if (!s.disposed) setSave({ status: "dirty" });
      }
    } catch (e: any) {
      s.inflight = false;
      if (s.disposed) return;
      const reason = e?.reason || e?.code;
      s.lastError = { code: String(reason || "error"), message: e?.message || "Gagal menyimpan." };
      optsRef.current.events?.onSaveError?.(s.lastError);
      if (reason === "conflict" || e?.status === 409) {
        s.conflictRev = e.revision || e.details?.currentRevision || s.base + 1;
        setSave({ status: "conflict", message: e.message });
      } else if (reason === "too_large" || reason === "invalid" || e?.status === 413 || e?.status === 400) {
        setSave({ status: "failed", message: e.message });
      } else if (reason === "forbidden" || e?.status === 403) {
        setSave({ status: "failed", message: "Anda tidak memiliki izin untuk menyimpan dokumen ini." });
      } else {
        s.retries += 1;
        setSave({ status: "failed", message: e?.message || "Gagal menyimpan." });
        s.retryTimer = window.setTimeout(doSave, Math.min(30000, 3000 * 2 ** Math.min(s.retries, 4)));
      }
    }
  }, [id, wsSave]);

  const schedule = useCallback(() => {
    const s = r.current;
    window.clearTimeout(s.timer);
    const wait = Math.max(0, Math.min(DEBOUNCE_MS, s.firstDirtyAt + MAX_WAIT_MS - Date.now()));
    s.timer = window.setTimeout(doSave, wait);
  }, [doSave]);

  const onOp = useCallback(
    (ops: Op[]) => {
      const s = r.current;
      if (s.access === "viewer") return;
      if (!s.dirty) s.firstDirtyAt = Date.now();
      s.dirty = true;
      s.editSeq += 1;
      if (!s.conflictRev) setSave((p) => (p.status === "saving" ? p : { status: "dirty" }));
      if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ req: "op", data: ops }));
      schedule();
    },
    [schedule]
  );

  const onChange = useCallback((sheets: Sheet[]) => {
    r.current.latest = sheets;
  }, []);

  const sendSelection = useCallback((sheetId: string, selection: { r: number; c: number }, color: string) => {
    const ws = r.current.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ req: "addPresences", data: [{ sheetId, selection, color }] }));
    }
  }, []);

  // ---- initial load ----
  useEffect(() => {
    const s = r.current;
    s.disposed = false;
    let cancelled = false;
    api<{ document: any }>("GET", embedMode ? "/embed/document" : `/documents/${id}`)
      .then(({ document: d }) => {
        if (cancelled) return;
        s.access = d.access;
        applyServerState(d.sheets, d.revision, {
          name: d.name,
          access: d.access,
          collaborators: d.collaborators || [],
        });
        setLoad({ state: "ready", error: "" });
        connect();
      })
      .catch((e: ApiError) => {
        if (!cancelled) setLoad({ state: "error", error: e.status === 404 ? "Dokumen tidak ditemukan atau Anda tidak memiliki akses." : e.message });
      });

    function connect() {
      if (s.disposed) return;
      setConn("connecting");
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}/ws?doc=${encodeURIComponent(id)}`;
      const ws = embedMode ? new WebSocket(wsUrl, ["fs-embed", getEmbedToken() || ""]) : new WebSocket(wsUrl);
      s.ws = ws;
      ws.onopen = () => {
        s.reconnectDelay = 1000;
        setConn("live");
        ws.send(JSON.stringify({ req: "getData" }));
        if (s.dirty) schedule();
      };
      ws.onmessage = (ev) => handle(JSON.parse(ev.data));
      ws.onclose = (ev) => {
        if (s.ws === ws) s.ws = null;
        s.pending.forEach((p) => {
          window.clearTimeout(p.timer);
          p.reject(new ApiError(0, "offline", "Koneksi terputus."));
        });
        s.pending.clear();
        if (s.disposed) return;
        setConn("offline");
        if (ev.code === 4401 && embedMode) optsRef.current.embed?.onTokenNeeded();
        else if (ev.code === 4401) return void window.location.reload();
        if (ev.code === 4403 || ev.code === 4404) {
          setLoad({ state: "error", error: ev.code === 4404 ? "Dokumen telah dihapus." : "Akses Anda ke dokumen ini telah dicabut." });
          return;
        }
        s.reconnectTimer = window.setTimeout(connect, s.reconnectDelay);
        s.reconnectDelay = Math.min(15000, s.reconnectDelay * 2);
      };
    }

    function deliver(m: { req: string; data: any }) {
      const wb = s.workbookRef();
      if (!wb) return void s.remoteQueue.push(m);
      if (m.req === "op") wb.applyOp(m.data);
      else if (m.req === "addPresences") wb.addPresences(m.data);
      else if (m.req === "removePresences") wb.removePresences(m.data);
    }

    function handle(msg: any) {
      switch (msg.req) {
        case "getData": {
          if (msg.access) s.access = msg.access;
          if (msg.revision === s.base) return;
          if (s.dirty) {
            s.conflictRev = msg.revision;
            setSave({ status: "conflict", message: "Dokumen di server berubah saat Anda offline." });
          } else {
            applyServerState(msg.data, msg.revision, { name: msg.name, access: msg.access });
          }
          return;
        }
        case "op":
        case "addPresences":
        case "removePresences":
          return deliver(msg);
        case "saved": {
          const p = s.pending.get(msg.saveId);
          if (p) (window.clearTimeout(p.timer), s.pending.delete(msg.saveId), p.resolve({ revision: msg.revision }));
          return;
        }
        case "saveRejected": {
          const p = s.pending.get(msg.saveId);
          if (p) (window.clearTimeout(p.timer), s.pending.delete(msg.saveId), p.reject({ reason: msg.reason, message: msg.message, revision: msg.revision }));
          return;
        }
        case "revision":
          s.base = Math.max(s.base, msg.revision);
          return;
        case "reload":
          s.ws?.send(JSON.stringify({ req: "getData" }));
          return;
        case "renamed":
          setDoc((d) => (d ? { ...d, name: msg.name } : d));
          return;
        case "access":
          s.access = msg.access;
          setDoc((d) => (d ? { ...d, access: msg.access } : d));
          return;
        case "tokenRefreshed":
          return;
        case "error":
          if (msg.code === "token_expired") optsRef.current.embed?.onTokenNeeded();
          console.warn("ws:", msg.message);
      }
    }

    // flush remote ops queued before the workbook mounted
    s.workbookRef = () => workbookRef.current;

    const onHide = () => {
      if (document.visibilityState === "hidden") doSave();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (s.dirty || s.inflight) {
        doSave();
        e.preventDefault();
        e.returnValue = "";
      }
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("beforeunload", onBeforeUnload);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
      // last-chance flush when leaving the editor
      if (s.dirty && s.latest && s.access !== "viewer" && !s.conflictRev && s.ws?.readyState === WebSocket.OPEN) {
        s.ws.send(JSON.stringify({ req: "save", saveId: -1, baseRevision: s.base, sheets: toStored(s.latest) }));
      }
      s.disposed = true;
      window.clearTimeout(s.timer);
      window.clearTimeout(s.retryTimer);
      window.clearTimeout(s.reconnectTimer);
      const ws = s.ws;
      s.ws = null;
      if (ws) window.setTimeout(() => ws.close(), 1500);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // deliver ops that arrived before the workbook existed
  useEffect(() => {
    const s = r.current;
    const wb = workbookRef.current;
    if (!wb || !s.remoteQueue.length) return;
    const q = s.remoteQueue.splice(0);
    q.forEach((m) => {
      if (m.req === "op") wb.applyOp(m.data);
      else if (m.req === "addPresences") wb.addPresences(m.data);
      else wb.removePresences(m.data);
    });
  }, [doc?.version]);

  const resolveConflict = useCallback(
    async (choice: "reload" | "overwrite") => {
      const s = r.current;
      try {
        if (choice === "reload") {
          const { document: d } = await api<{ document: any }>("GET", embedMode ? "/embed/document" : `/documents/${id}`);
          s.conflictRev = 0;
          applyServerState(d.sheets, d.revision, { name: d.name, access: d.access, collaborators: d.collaborators || [] });
        } else {
          if (!s.latest) return;
          setSave({ status: "saving" });
          const res = await api<{ revision: number }>("PUT", `/documents/${id}/content`, {
            baseRevision: s.conflictRev,
            sheets: toStored(s.latest),
          });
          s.base = res.revision;
          s.conflictRev = 0;
          s.dirty = false;
          setSave({ status: "saved", at: new Date() });
        }
      } catch (e: any) {
        if (e?.status === 409) {
          s.conflictRev = e.details?.currentRevision || s.conflictRev;
          setSave({ status: "conflict", message: "Dokumen berubah lagi. Coba lagi." });
        } else setSave({ status: "failed", message: e.message });
      }
    },
    [applyServerState, id]
  );

  const saveNow = useCallback(() => void doSave(), [doSave]);
  const setName = useCallback((name: string) => setDoc((d) => (d ? { ...d, name } : d)), []);
  const setCollaborators = useCallback((collaborators: Collaborator[]) => setDoc((d) => (d ? { ...d, collaborators } : d)), []);
  const getLatest = useCallback(() => r.current.latest, []);

  /** Save pending edits and wait until the server has acknowledged them. Rejects if saving fails. */
  const flush = useCallback(async () => {
    const s = r.current;
    for (let i = 0; i < 150; i += 1) {
      if (s.conflictRev) throw new Error("Konflik versi: selesaikan konflik terlebih dahulu.");
      if (!s.dirty && !s.inflight) return;
      if (!s.inflight) await doSave();
      else await sleep(100);
      if (!s.inflight && s.dirty && s.lastError && s.lastError.code !== "conflict") {
        throw new Error(s.lastError.message);
      }
    }
    throw new Error("Penyimpanan belum selesai (timeout).");
  }, [doSave]);

  const getRevision = useCallback(() => r.current.base, []);

  /** Replace the whole workbook locally (host setData) and persist it. */
  const replaceAll = useCallback(
    (sheets: Sheet[]) => {
      const s = r.current;
      applyServerState(sheets, s.base);
      s.latest = sheets;
      s.dirty = true;
      s.replaceNext = true;
      s.editSeq += 1;
      s.firstDirtyAt = Date.now();
      setSave({ status: "dirty" });
      schedule();
    },
    [applyServerState, schedule]
  );

  const refreshToken = useCallback((token: string) => {
    const ws = r.current.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ req: "refreshToken", token }));
  }, []);

  return { flush, getRevision, replaceAll, refreshToken, load, doc, conn, save, workbookRef, onOp, onChange, sendSelection, resolveConflict, saveNow, setName, setCollaborators, getLatest };
}
