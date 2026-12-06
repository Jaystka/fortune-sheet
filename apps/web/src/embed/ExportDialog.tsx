import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  canonicalJson,
  ColumnMapping,
  detectColumns,
  ExportConfig,
  exportSheet,
  FieldType,
  SheetExport,
  SheetLike,
} from "@engine/export-engine";
import type { ExportSettings } from "./protocol";
import { newExportId, sha256Hex } from "./sha256";

export type SubmitRequest = {
  exportId: string;
  sheetName: string;
  config: ExportConfig;
  previewHash: string;
  channel: "postMessage" | "webhook";
  webhookId?: string;
};
export type SubmitResult = { ok: boolean; message: string };

type Row = { column: string; header: string; field: string; type: FieldType; required: boolean; include: boolean };
const TYPES: FieldType[] = ["auto", "string", "integer", "number", "boolean", "date"];

type Props = {
  getSheets: () => SheetLike[];
  currentSheet?: string;
  settings: ExportSettings;
  webhooks: { id: string; name: string }[];
  onSubmit: (r: SubmitRequest) => Promise<SubmitResult>;
  onClose: () => void;
};

const ExportDialog: React.FC<Props> = ({ getSheets, currentSheet, settings, webhooks, onSubmit, onClose }) => {
  const [tick, setTick] = useState(0);
  const sheets = useMemo(() => getSheets(), [getSheets, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const names = sheets.map((s) => s.name);
  const [sheetName, setSheetName] = useState(
    [settings.sheetName, currentSheet].find((n) => n && names.includes(n)) || names[0] || ""
  );
  const [headerRow, setHeaderRow] = useState(settings.headerRow ?? 1);
  const [range, setRange] = useState(settings.range || "");
  const [channel, setChannel] = useState<"postMessage" | "webhook">("postMessage");
  const [webhookId, setWebhookId] = useState(webhooks[0]?.id || "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const [hash, setHash] = useState("");
  const idRef = useRef<{ hash: string; id: string }>({ hash: "", id: newExportId() });

  const sheet = sheets.find((s) => s.name === sheetName);
  const detected = useMemo(() => {
    if (!sheet) return [];
    try {
      return detectColumns(sheet, { range: range || undefined, headerRow });
    } catch {
      return [];
    }
  }, [sheet, range, headerRow]);

  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    const preset = settings.columns && sheetName === (settings.sheetName || sheetName) ? settings.columns : null;
    if (preset) {
      setRows(
        preset.map((c) => {
          const d = detected.find((x) => x.column.toLowerCase() === c.column.toLowerCase() || x.header.toLowerCase() === c.column.toLowerCase());
          return { column: d?.column || c.column, header: d?.header || "", field: c.field, type: (c.type as FieldType) || "auto", required: !!c.required, include: true };
        })
      );
    } else {
      setRows(detected.map((d) => ({ column: d.column, header: d.header, field: d.field, type: "auto", required: false, include: !!d.header || headerRow === 0 })));
    }
  }, [detected, settings.columns, settings.sheetName, sheetName, headerRow]);

  const config: ExportConfig = useMemo(
    () => ({
      sheetName,
      range: range || undefined,
      headerRow,
      skipEmptyRows: true,
      columns: rows.filter((r) => r.include && r.field).map<ColumnMapping>((r) => ({ column: r.column, field: r.field, type: r.type, required: r.required })),
    }),
    [sheetName, range, headerRow, rows]
  );

  const { exp, error } = useMemo((): { exp: SheetExport | null; error: string } => {
    if (!sheet) return { exp: null, error: "Worksheet tidak ditemukan." };
    if (!config.columns?.length) return { exp: null, error: rows.length ? "Pilih minimal satu kolom." : "" };
    try {
      return { exp: exportSheet(sheet, config), error: "" };
    } catch (e: any) {
      return { exp: null, error: e.message };
    }
  }, [sheet, config, rows.length]);

  useEffect(() => {
    let live = true;
    setHash("");
    if (exp) sha256Hex(canonicalJson(exp.records)).then((h) => live && setHash(h));
    return () => {
      live = false;
    };
  }, [exp]);

  const canSend = !!exp && exp.invalidCount === 0 && exp.validCount > 0 && !!hash && !busy && (channel === "postMessage" || !!webhookId);
  const hostDefinesMapping = !!settings.columns && !!settings.hideMapping;

  const send = async () => {
    if (!exp || !canSend) return;
    // a retry of the same payload keeps its exportId (idempotency); changed data gets a new one
    if (idRef.current.hash !== hash) idRef.current = { hash, id: newExportId() };
    setBusy(true);
    setResult(null);
    try {
      const r = await onSubmit({ exportId: idRef.current.id, sheetName, config, previewHash: hash, channel, webhookId: channel === "webhook" ? webhookId : undefined });
      setResult(r);
      if (r.ok) idRef.current = { hash: "", id: newExportId() }; // next deliberate export is a new one
    } catch (e: any) {
      setResult({ ok: false, message: e.message || "Pengiriman gagal." });
    } finally {
      setBusy(false);
      setTick((t) => t + 1); // refresh preview: the data may have changed meanwhile
    }
  };

  const update = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={settings.buttonLabel || "Kirim ke Aplikasi"}>
      <div className="card modal export-modal">
        <h3>{settings.buttonLabel || "Kirim ke Aplikasi"}</h3>
        <div className="export-grid">
          <label>
            Worksheet
            <select value={sheetName} onChange={(e) => setSheetName(e.target.value)} disabled={busy}>
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          {!hostDefinesMapping && (
            <>
              <label>
                Rentang sel (kosong = semua)
                <input value={range} placeholder="A1:D100" onChange={(e) => setRange(e.target.value.trim())} disabled={busy} />
              </label>
              <label>
                Baris header (0 = tanpa)
                <input type="number" min={0} value={headerRow} onChange={(e) => setHeaderRow(Math.max(0, Number(e.target.value) || 0))} disabled={busy} />
              </label>
            </>
          )}
          {webhooks.length > 0 && (
            <label>
              Tujuan
              <select value={channel === "webhook" ? `w:${webhookId}` : "app"} onChange={(e) => (e.target.value === "app" ? setChannel("postMessage") : (setChannel("webhook"), setWebhookId(e.target.value.slice(2))))} disabled={busy}>
                <option value="app">Aplikasi induk (postMessage)</option>
                {webhooks.map((w) => (
                  <option key={w.id} value={`w:${w.id}`}>Webhook: {w.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>

        {!hostDefinesMapping && rows.length > 0 && (
          <div className="table-wrap map-wrap">
            <table>
              <thead>
                <tr><th>Kirim</th><th>Kolom</th><th>Header</th><th>Nama field</th><th>Tipe</th><th>Wajib</th></tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.column}>
                    <td><input type="checkbox" aria-label={`Sertakan kolom ${r.column}`} checked={r.include} onChange={(e) => update(i, { include: e.target.checked })} disabled={busy} /></td>
                    <td>{r.column}</td>
                    <td>{r.header || <span className="muted">—</span>}</td>
                    <td><input value={r.field} aria-label={`Field kolom ${r.column}`} onChange={(e) => update(i, { field: e.target.value.replace(/\s+/g, "_") })} disabled={busy} /></td>
                    <td>
                      <select value={r.type} aria-label={`Tipe kolom ${r.column}`} onChange={(e) => update(i, { type: e.target.value as FieldType })} disabled={busy}>
                        {TYPES.map((t) => <option key={t}>{t}</option>)}
                      </select>
                    </td>
                    <td><input type="checkbox" aria-label={`Kolom ${r.column} wajib`} checked={r.required} onChange={(e) => update(i, { required: e.target.checked })} disabled={busy} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {error && <div className="alert error" role="alert">{error}</div>}
        {exp && (
          <>
            <div className="export-counts" role="status">
              <span className="badge ok">Valid: {exp.validCount}</span>
              <span className={`badge ${exp.invalidCount ? "bad" : ""}`}>Tidak valid: {exp.invalidCount}</span>
              <span className="badge">Rentang: {exp.range}</span>
              <button className="btn small" onClick={() => setTick((t) => t + 1)} disabled={busy}>Segarkan pratinjau</button>
            </div>
            {exp.issues.length > 0 && (
              <div className="alert error" role="alert">
                <strong>Perbaiki {exp.invalidCount} baris sebelum mengirim:</strong>
                <ul className="issues">
                  {exp.issues.slice(0, 50).map((i, k) => (
                    <li key={k}>Baris {i.row}, kolom {i.column}: {i.message}</li>
                  ))}
                  {exp.issues.length > 50 && <li>…dan {exp.issues.length - 50} masalah lain.</li>}
                </ul>
              </div>
            )}
            {exp.skippedEmpty > 0 && <p className="muted small-text">{exp.skippedEmpty} baris kosong dilewati.</p>}
            <details open>
              <summary>Pratinjau JSON ({Math.min(10, exp.records.length)} dari {exp.records.length} record)</summary>
              <pre className="json-preview" tabIndex={0}>{JSON.stringify(exp.records.slice(0, 10), null, 2)}</pre>
            </details>
          </>
        )}

        {result && <div className={`alert ${result.ok ? "ok" : "error"}`} role="alert">{result.message}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose} disabled={busy}>{result?.ok ? "Tutup" : "Batal"}</button>
          <button className="btn primary" disabled={!canSend} onClick={send}>
            {busy ? "Mengirim…" : result && !result.ok ? "Coba lagi" : "Kirim"}
          </button>
        </div>
      </div>
    </div>
  );
};

export default ExportDialog;
