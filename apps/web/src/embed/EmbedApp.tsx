import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import type { Selection, Sheet } from "@fortune-sheet/core";
import { Workbook } from "@fortune-sheet/react";
import {
  canonicalJson,
  ExportConfig,
  exportSheet,
  exportWorkbook,
  ImportData,
  ImportMode,
  importIntoSheets,
  indexToCol,
  SheetLike,
  toCsv,
} from "@engine/export-engine";
import { api, ApiError, setEmbedToken } from "../api";
import { toStored, useDocumentSync } from "../useDocumentSync";
import ExportDialog, { SubmitRequest, SubmitResult } from "./ExportDialog";
import { sha256Hex } from "./sha256";
import { useEmbedBridge } from "./useEmbedBridge";

const SAVE_LABEL: Record<string, string> = {
  saved: "Tersimpan",
  dirty: "Belum disimpan…",
  saving: "Menyimpan…",
  failed: "Gagal menyimpan",
  conflict: "Konflik versi",
};

class CodedError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

function rangeToA1(sel: { row: number[]; column: number[] }) {
  const a = `${indexToCol(sel.column[0])}${sel.row[0] + 1}`;
  const b = `${indexToCol(sel.column[1])}${sel.row[1] + 1}`;
  return a === b ? a : `${a}:${b}`;
}

const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => <div className="embed-root center">{children}</div>;

const EmbedApp: React.FC = () => {
  const { documentId } = useParams();
  const { state, emit, handlers } = useEmbedBridge(documentId);

  useEffect(() => {
    document.documentElement.dataset.theme = state.status === "ready" ? state.init.theme : "light";
  }, [state]);

  if (state.status === "waiting") return <Shell><div role="status">Menghubungkan ke aplikasi…</div></Shell>;
  if (state.status === "error") {
    return (
      <Shell>
        <div className="card"><div className="alert error" role="alert">{state.error}</div></div>
      </Shell>
    );
  }
  return <EmbedEditor state={state} emit={emit} handlers={handlers} />;
};

type EditorProps = {
  state: Extract<ReturnType<typeof useEmbedBridge>["state"], { status: "ready" }>;
  emit: ReturnType<typeof useEmbedBridge>["emit"];
  handlers: ReturnType<typeof useEmbedBridge>["handlers"];
};

const EmbedEditor: React.FC<EditorProps> = ({ state, emit, handlers }) => {
  const { init, docId, tokenExp } = state;
  const lastTokenReq = useRef(0);
  const requestToken = useCallback(
    (reason: string) => {
      if (Date.now() - lastTokenReq.current < 5000) return;
      lastTokenReq.current = Date.now();
      emit("tokenRequest", { reason });
    },
    [emit]
  );

  const sync = useDocumentSync(docId, {
    embed: { onTokenNeeded: () => requestToken("expired") },
    events: {
      onSaved: (e) => emit("saved", e),
      onSaveError: (e) => emit("error", { code: e.code, message: e.message, source: "save" }),
    },
  });
  const { doc, load, save, workbookRef } = sync;

  const [theme, setTheme] = useState(init.theme);
  const [forcedReadOnly, setForcedReadOnly] = useState(init.mode === "view");
  const [showExport, setShowExport] = useState(false);
  const [webhooks, setWebhooks] = useState<{ id: string; name: string }[]>([]);
  const [confirm, setConfirm] = useState<{ message: string; resolve: (ok: boolean) => void } | null>(null);
  const [tokenWarn, setTokenWarn] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // ask the host for a fresh token shortly before the current one expires
  useEffect(() => {
    setTokenWarn(false);
    const ms = tokenExp - Date.now() - 60000;
    const t = window.setTimeout(() => requestToken("expiring"), Math.max(ms, 0));
    const t2 = window.setTimeout(() => setTokenWarn(true), Math.max(tokenExp - Date.now(), 0));
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(t2);
    };
  }, [tokenExp, requestToken]);

  const serverReadOnly = doc?.access === "viewer";
  const readOnly = serverReadOnly || forcedReadOnly;
  const docRef = useRef(doc);
  docRef.current = doc;

  const liveSheets = useCallback((): SheetLike[] => {
    const wb = workbookRef.current;
    const s = (wb?.getAllSheets() as unknown as SheetLike[] | undefined) || (sync.getLatest() as unknown as SheetLike[]) || (docRef.current?.sheets as unknown as SheetLike[]) || [];
    return s;
  }, [workbookRef, sync]);

  useEffect(() => {
    if (!load || load.state !== "ready") return;
    api<{ webhooks: { id: string; name: string }[] }>("GET", "/embed/webhooks")
      .then((r) => setWebhooks(r.webhooks))
      .catch(() => undefined);
    emit("ready", { documentId: docId, revision: sync.getRevision(), permission: init.mode, readOnly });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load.state]);

  // change events (local edits only), debounced
  const changeTimer = useRef(0);
  const onOp = useCallback(
    (ops: any[]) => {
      sync.onOp(ops);
      window.clearTimeout(changeTimer.current);
      changeTimer.current = window.setTimeout(() => emit("change", { documentId: docId, dirty: true }), 300);
    },
    [sync, emit, docId]
  );
  const hooks = useMemo(
    () => ({
      afterSelectionChange: (sheetId: string, selection: Selection) => {
        const sheet = (workbookRef.current?.getAllSheets() as any[] | undefined)?.find((s) => s.id === sheetId);
        emit("selectionChange", { sheetName: sheet?.name, range: rangeToA1(selection) });
      },
    }),
    [emit, workbookRef]
  );

  // ---------- export orchestration ----------
  const waiters = useRef(new Map<string, (r: { ok: boolean; message?: string; hostRef?: string }) => void>());
  const exportCfg = init.export || {};

  const performExport = useCallback(
    async (req: SubmitRequest): Promise<SubmitResult> => {
      try {
        await sync.flush(); // revision below must include everything the user sees
      } catch (e: any) {
        return { ok: false, message: `Data belum tersimpan: ${e.message}` };
      }
      const sheet = liveSheets().find((s) => s.name === req.sheetName);
      if (!sheet) return { ok: false, message: "Worksheet tidak ditemukan." };
      const exp = exportSheet(sheet, req.config);
      if (exp.invalidCount > 0) return { ok: false, message: `Masih ada ${exp.invalidCount} baris tidak valid.` };
      const hash = await sha256Hex(canonicalJson(exp.records));
      if (hash !== req.previewHash) return { ok: false, message: "Data berubah sejak pratinjau dibuat. Pratinjau diperbarui; periksa lalu kirim lagi." };
      const documentRevision = sync.getRevision();
      let created: any;
      try {
        created = await api<any>("POST", "/embed/exports", {
          exportId: req.exportId,
          documentRevision,
          sheetName: exp.sheetName,
          range: exp.range,
          schemaVersion: 1,
          recordCount: exp.records.length,
          invalidCount: 0,
          payloadHash: hash,
          channel: req.channel,
          webhookId: req.webhookId,
          records: req.channel === "webhook" ? exp.records : undefined,
        });
      } catch (e) {
        if (e instanceof ApiError && e.status === 502) return { ok: false, message: e.details ? String(e.details) : "Pengiriman webhook gagal setelah beberapa percobaan." };
        if (e instanceof ApiError && e.status === 409) return { ok: false, message: e.message };
        throw e;
      }
      if (created.duplicate) return { ok: true, message: "Ekspor ini sudah pernah dikonfirmasi sebelumnya; tidak dikirim ulang." };
      if (req.channel === "webhook") return { ok: true, message: `${exp.records.length} record terkirim ke webhook dan dikonfirmasi.` };

      const payload = {
        exportId: req.exportId,
        idempotencyKey: req.exportId,
        documentId: docId,
        documentRevision,
        sheetName: exp.sheetName,
        range: exp.range,
        schemaVersion: 1,
        records: exp.records,
      };
      const outcome = await new Promise<{ ok: boolean; message?: string; hostRef?: string }>((resolve) => {
        const timer = window.setTimeout(() => {
          waiters.current.delete(req.exportId);
          resolve({ ok: false, message: "Aplikasi induk tidak memberikan konfirmasi tepat waktu. Data belum dianggap tersimpan." });
        }, exportCfg.confirmTimeoutMs ?? 60000);
        waiters.current.set(req.exportId, (r) => {
          window.clearTimeout(timer);
          resolve(r);
        });
        emit("export", payload);
      });
      await api("POST", `/embed/exports/${encodeURIComponent(req.exportId)}/result`, {
        status: outcome.ok ? "confirmed" : "failed",
        message: outcome.message?.slice(0, 500),
        hostRef: outcome.hostRef?.slice(0, 200),
      }).catch(() => undefined);
      return outcome.ok
        ? { ok: true, message: outcome.message || `${exp.records.length} record berhasil disimpan di aplikasi.` }
        : { ok: false, message: outcome.message || "Aplikasi induk menolak data." };
    },
    [sync, liveSheets, docId, emit, exportCfg.confirmTimeoutMs]
  );

  // ---------- host-callable methods ----------
  const ask = useCallback((message: string) => new Promise<boolean>((resolve) => setConfirm({ message, resolve })), []);

  useEffect(() => {
    const requireDoc = () => {
      if (!docRef.current) throw new CodedError("not_ready", "Dokumen belum dimuat.");
    };
    const h = handlers.current;
    h.setToken = async ({ token }) => {
      setEmbedToken(token);
      sync.refreshToken(token);
    };
    h.getData = async () => {
      requireDoc();
      return { documentId: docId, revision: sync.getRevision(), name: docRef.current!.name, sheets: clone(toStored(liveSheets() as unknown as Sheet[])) };
    };
    h.getSheets = async () => {
      requireDoc();
      return liveSheets().map((s: any, i) => ({ id: s.id, name: s.name, index: i, rows: s.data?.length ?? s.row, columns: s.data?.[0]?.length ?? s.column }));
    };
    h.getSheetData = async ({ sheetName, config }) => {
      requireDoc();
      const sheet = liveSheets().find((s) => s.name === sheetName);
      if (!sheet) throw new CodedError("not_found", `Worksheet "${sheetName}" tidak ditemukan.`);
      return exportSheet(sheet, { headerRow: 1, ...(config || {}) });
    };
    h.getSelectedRange = async () => {
      requireDoc();
      const wb = workbookRef.current;
      const sel = wb?.getSelection();
      const sheet = wb?.getSheet() as any;
      if (!sel?.length || !sheet) return null;
      return { sheetName: sheet.name, range: rangeToA1(sel[0] as any), ranges: sel.map((s) => rangeToA1(s as any)) };
    };
    h.exportData = async (p: { format?: string; config?: ExportConfig }) => {
      requireDoc();
      const format = p.format || "records";
      if (format === "raw") return { revision: sync.getRevision(), sheets: clone(toStored(liveSheets() as unknown as Sheet[])) };
      let results;
      try {
        results = exportWorkbook(liveSheets(), { headerRow: 1, ...(p.config || {}) });
      } catch (e: any) {
        throw new CodedError("bad_config", e.message);
      }
      if (format === "csv") return { csv: toCsv(results[0]), ...summaryOf(results[0]) };
      if (format === "xlsx") {
        const ExcelJS = (await import("exceljs")).default;
        const wb = new ExcelJS.Workbook();
        results.forEach((r) => {
          const ws = wb.addWorksheet(r.sheetName.slice(0, 31));
          ws.addRow(r.headers);
          r.rows.forEach((row) => ws.addRow(row as any[]));
        });
        const buf = await wb.xlsx.writeBuffer();
        let bin = "";
        new Uint8Array(buf as ArrayBuffer).forEach((b) => {
          bin += String.fromCharCode(b);
        });
        return { base64: btoa(bin), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
      }
      const view = (r: (typeof results)[number]) => (format === "array" ? { headers: r.headers, rows: r.rows } : { records: r.records, rowNumbers: r.rowNumbers });
      return {
        documentId: docId,
        documentRevision: sync.getRevision(),
        sheets: results.map((r) => ({ ...summaryOf(r), ...view(r) })),
      };
    };
    h.save = async () => {
      requireDoc();
      await sync.flush();
      return { revision: sync.getRevision() };
    };
    h.setReadOnly = async ({ readOnly: ro }) => {
      if (typeof ro !== "boolean") throw new CodedError("bad_request", "`readOnly` harus boolean.");
      if (!ro && serverReadOnly) throw new CodedError("forbidden", "Sesi embed ini hanya-baca; izin tidak dapat dinaikkan dari browser.");
      setForcedReadOnly(ro);
      return { readOnly: ro };
    };
    h.setTheme = async ({ theme: t }) => {
      if (t !== "light" && t !== "dark") throw new CodedError("bad_request", "theme harus light atau dark.");
      setTheme(t);
      return { theme: t };
    };
    h.setData = async (raw) => {
      const p = raw as ImportData & { mode?: ImportMode; skipConfirm?: boolean };
      requireDoc();
      if (readOnly) throw new CodedError("forbidden", "Dokumen dalam mode hanya-baca.");
      if (!p || typeof p.sheetName !== "string" || !p.sheetName.trim()) throw new CodedError("bad_request", "`sheetName` wajib diisi.");
      if (!Array.isArray(p.records) && !Array.isArray(p.rows)) throw new CodedError("bad_request", "`records` atau `rows` wajib berupa array.");
      const current = toStored(liveSheets() as unknown as Sheet[]) as SheetLike[];
      const exists = current.some((s) => s.name === p.sheetName);
      const mode: ImportMode = p.mode || (exists ? "replaceSheet" : "createSheet");
      let out;
      try {
        out = importIntoSheets(current, p, mode, () => crypto.randomUUID());
      } catch (e: any) {
        throw new CodedError("bad_request", e.message);
      }
      if (out.overwritten > 0 && mode !== "createSheet" && !p.skipConfirm) {
        const ok = await ask(`Aplikasi akan menimpa ${out.overwritten} sel di worksheet "${p.sheetName}". Lanjutkan?`);
        if (!ok) throw new CodedError("cancelled", "Pengguna membatalkan penggantian data.");
      }
      sync.replaceAll(out.sheets as unknown as Sheet[]);
      await sync.flush();
      return { revision: sync.getRevision(), range: out.range, overwrittenCells: out.overwritten, rows: out.rows, created: out.created };
    };
    h.completeExport = async ({ exportId, ok, message, hostRef }) => {
      const w = waiters.current.get(String(exportId));
      if (!w) throw new CodedError("not_found", "Tidak ada ekspor yang menunggu konfirmasi dengan exportId tersebut.");
      waiters.current.delete(String(exportId));
      w({ ok: !!ok, message: typeof message === "string" ? message : undefined, hostRef: typeof hostRef === "string" ? hostRef : undefined });
      return { ok: true };
    };
  });

  // ---------- render ----------
  const toolbarRef = useRef<() => void>(() => undefined);
  toolbarRef.current = () => setShowExport(true);
  const label = exportCfg.buttonLabel || "Kirim ke Aplikasi";
  const customToolbarItems = useMemo(
    () =>
      exportCfg.enabled === false
        ? []
        : [{ key: "send-to-app", tooltip: label, children: <span className="send-btn">{label}</span>, onClick: () => toolbarRef.current() }],
    [exportCfg.enabled, label]
  );

  if (load.state === "loading") return <Shell><div role="status">Memuat dokumen…</div></Shell>;
  if (load.state === "error" || !doc) {
    return (
      <Shell>
        <div className="card"><div className="alert error" role="alert">{load.error || "Gagal memuat dokumen."}</div></div>
      </Shell>
    );
  }

  return (
    <div className="embed-root">
      {tokenWarn && <div className="alert warn banner" role="alert">Sesi embed berakhir. Menunggu aplikasi induk memperbarui token…</div>}
      {save.status === "conflict" && (
        <div className="alert warn banner" role="alertdialog">
          <span className="grow">{save.message || "Dokumen diubah di tempat lain."}</span>
          <button className="btn small" onClick={() => sync.resolveConflict("reload")}>Muat versi server</button>
        </div>
      )}
      {save.status === "failed" && save.message && (
        <div className="alert error banner" role="alert">
          <span className="grow">{save.message}</span>
          <button className="btn small" onClick={sync.saveNow}>Coba lagi</button>
        </div>
      )}
      <div className="sheet-area embed-sheet">
        <Workbook
          key={doc.version}
          ref={workbookRef}
          data={doc.sheets as Sheet[]}
          onChange={sync.onChange}
          onOp={onOp}
          hooks={hooks}
          allowEdit={!readOnly}
          customToolbarItems={customToolbarItems}
        />
      </div>
      <div className={`embed-status ${save.status}`} role="status" aria-live="polite">
        {readOnly ? "Hanya lihat · " : ""}
        {SAVE_LABEL[save.status]}
      </div>

      {showExport && (
        <ExportDialog
          getSheets={liveSheets}
          currentSheet={(workbookRef.current?.getSheet() as any)?.name}
          settings={exportCfg}
          webhooks={webhooks}
          onSubmit={performExport}
          onClose={() => setShowExport(false)}
        />
      )}
      {confirm && (
        <div className="modal-backdrop" role="alertdialog" aria-modal="true" aria-label="Konfirmasi penggantian data">
          <div className="card modal">
            <h3>Konfirmasi</h3>
            <p>{confirm.message}</p>
            <div className="modal-actions">
              <button className="btn" onClick={() => { confirm.resolve(false); setConfirm(null); }}>Batal</button>
              <button className="btn danger" onClick={() => { confirm.resolve(true); setConfirm(null); }}>Ganti data</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function summaryOf(r: ReturnType<typeof exportSheet>) {
  return { sheetName: r.sheetName, range: r.range, validCount: r.validCount, invalidCount: r.invalidCount, skippedEmpty: r.skippedEmpty, issues: r.issues };
}

export default EmbedApp;
