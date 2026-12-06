import { useCallback, useEffect, useRef, useState } from "react";
import { setEmbedToken } from "../api";
import { decodeClaims, Envelope, InitParams, NS, parseEnvelope, PROTOCOL_VERSION } from "./protocol";

export type Handler = (params: Record<string, any>) => Promise<unknown> | unknown;
export type BridgeState =
  | { status: "waiting" }
  | { status: "error"; error: string }
  | { status: "ready"; init: InitParams; docId: string; tokenExp: number; tokenOrigin: string };

class BridgeError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const jsonSafe = (v: unknown) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));

/**
 * Parent <-> iframe channel. Every inbound message must come from `window.parent`, from an origin listed in
 * EMBED_ALLOWED_ORIGINS and (after init) from the exact origin the session token was issued for.
 * Every outbound message uses that explicit origin as targetOrigin: there is no wildcard.
 */
export function useEmbedBridge(routeDocId: string | undefined) {
  const [state, setState] = useState<BridgeState>({ status: "waiting" });
  const handlers = useRef<Record<string, Handler>>({});
  const origin = useRef<string | null>(null);
  const allowed = useRef<string[]>([]);
  const routeDoc = useRef(routeDocId);
  routeDoc.current = routeDocId;

  const emit = useCallback((event: string, payload?: unknown) => {
    if (!origin.current) return;
    const msg: Envelope = { ns: NS, v: PROTOCOL_VERSION, kind: "event", event, payload: jsonSafe(payload) };
    window.parent.postMessage(msg, origin.current);
  }, []);

  useEffect(() => {
    if (window.parent === window) {
      setState({ status: "error", error: "Halaman ini hanya dapat dibuka di dalam iframe." });
      return undefined;
    }
    let stopped = false;
    let helloTimer = 0;

    const respond = (to: string, id: string, ok: boolean, result?: unknown, error?: { code: string; message: string }) => {
      const msg: Envelope = { ns: NS, v: PROTOCOL_VERSION, kind: "response", id, ok, ...(ok ? { result: jsonSafe(result) } : { error }) };
      window.parent.postMessage(msg, to);
    };

    const handleInit = (ev: MessageEvent, m: Envelope) => {
      if (origin.current) throw new BridgeError("already_initialized", "Editor sudah diinisialisasi.");
      const p = m.params || {};
      if (typeof p.sessionToken !== "string" || !p.sessionToken) throw new BridgeError("bad_request", "sessionToken wajib diisi.");
      const claims = decodeClaims(p.sessionToken);
      if (!claims) throw new BridgeError("invalid_token", "Format token tidak valid.");
      if (claims.origin !== ev.origin) throw new BridgeError("origin_mismatch", "Token tidak diterbitkan untuk origin ini.");
      if (claims.exp * 1000 <= Date.now()) throw new BridgeError("token_expired", "Token sudah kedaluwarsa.");
      if (routeDoc.current && routeDoc.current !== claims.doc) throw new BridgeError("document_mismatch", "Token bukan untuk dokumen ini.");
      if (p.documentId && p.documentId !== claims.doc) throw new BridgeError("document_mismatch", "documentId tidak cocok dengan token.");
      const init: InitParams = {
        sessionToken: p.sessionToken,
        mode: p.mode === "view" || claims.perm === "view" ? "view" : "edit",
        theme: p.theme === "dark" ? "dark" : "light",
        export: typeof p.export === "object" && p.export ? p.export : undefined,
      };
      origin.current = ev.origin;
      window.clearInterval(helloTimer);
      setEmbedToken(init.sessionToken);
      setState({ status: "ready", init, docId: claims.doc, tokenExp: claims.exp * 1000, tokenOrigin: ev.origin });
      return { protocol: PROTOCOL_VERSION };
    };

    const onMessage = async (ev: MessageEvent) => {
      if (ev.source !== window.parent) return;
      if (!allowed.current.includes(ev.origin)) return;
      if (origin.current && ev.origin !== origin.current) return;
      const m = parseEnvelope(ev.data);
      if (!m || m.kind !== "request" || !m.id || !m.method) return;
      try {
        let result: unknown;
        if (m.method === "init") result = handleInit(ev, m);
        else if (!origin.current) throw new BridgeError("not_initialized", "Kirim `init` terlebih dahulu.");
        else if (m.method === "setToken") {
          const t = m.params?.token;
          const c = typeof t === "string" ? decodeClaims(t) : null;
          if (!c || c.origin !== origin.current) throw new BridgeError("invalid_token", "Token tidak valid.");
          setEmbedToken(t);
          setState((s) => (s.status === "ready" ? { ...s, tokenExp: c.exp * 1000 } : s));
          await handlers.current.setToken?.({ token: t });
          result = { ok: true };
        } else {
          const h = handlers.current[m.method];
          if (!h) throw new BridgeError("not_ready", "Editor belum siap.");
          result = await h(m.params || {});
        }
        respond(ev.origin, m.id, true, result);
      } catch (e: any) {
        respond(ev.origin, m.id, false, undefined, { code: e?.code || "error", message: String(e?.message || e).slice(0, 500) });
      }
    };
    window.addEventListener("message", onMessage);

    fetch("/api/embed/config", { credentials: "omit" })
      .then((r) => r.json())
      .then((cfg: { enabled: boolean; allowedOrigins: string[] }) => {
        if (stopped) return;
        if (!cfg.enabled) return setState({ status: "error", error: "Mode embed tidak diaktifkan di server." });
        allowed.current = cfg.allowedOrigins;
        // The parent origin is not known yet: say hello to each allowed origin explicitly (narrowed by ancestorOrigins where supported).
        const anc = (window.location as any).ancestorOrigins as DOMStringList | undefined;
        const targets = anc && anc.length ? cfg.allowedOrigins.filter((o) => o === anc[0]) : cfg.allowedOrigins;
        if (!targets.length) return setState({ status: "error", error: "Origin halaman induk tidak diizinkan (EMBED_ALLOWED_ORIGINS)." });
        let n = 0;
        const hello = () => {
          n += 1;
          if (origin.current || n > 150) return window.clearInterval(helloTimer);
          for (const t of targets) window.parent.postMessage({ ns: NS, v: PROTOCOL_VERSION, kind: "event", event: "hello" } as Envelope, t);
        };
        hello();
        helloTimer = window.setInterval(hello, 400);
      })
      .catch(() => !stopped && setState({ status: "error", error: "Tidak dapat memuat konfigurasi embed." }));

    return () => {
      stopped = true;
      window.clearInterval(helloTimer);
      window.removeEventListener("message", onMessage);
      setEmbedToken(null);
    };
  }, []);

  return { state, emit, handlers };
}
