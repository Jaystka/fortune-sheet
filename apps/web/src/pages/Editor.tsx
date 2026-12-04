import React, { useCallback, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { colors, Selection, Sheet } from "@fortune-sheet/core";
import { Workbook } from "@fortune-sheet/react";
import { api, Collaborator } from "../api";
import { useAuth } from "../auth";
import { useDocumentSync } from "../useDocumentSync";

function hash(str: string) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  return h;
}

const ShareDialog: React.FC<{
  id: string;
  initial: Collaborator[];
  onClose: () => void;
  onSaved: (c: Collaborator[]) => void;
}> = ({ id, initial, onClose, onSaved }) => {
  const [list, setList] = useState(initial.map((c) => ({ email: c.email, role: c.role })));
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"editor" | "viewer">("editor");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const add = () => {
    const e = email.trim().toLowerCase();
    if (!e) return;
    setList((l) => [...l.filter((x) => x.email !== e), { email: e, role }]);
    setEmail("");
  };
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ collaborators: Collaborator[] }>("PUT", `/documents/${id}/collaborators`, { collaborators: list });
      onSaved(r.collaborators);
      onClose();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Bagikan dokumen">
      <div className="card modal">
        <h3>Bagikan dokumen</h3>
        <p className="muted small-text">Hanya pengguna yang sudah terdaftar di aplikasi ini yang dapat ditambahkan.</p>
        <div className="inline-form">
          <input type="email" placeholder="Email pengguna" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
          <select value={role} onChange={(e) => setRole(e.target.value as any)}>
            <option value="editor">Dapat mengedit</option>
            <option value="viewer">Hanya melihat</option>
          </select>
          <button className="btn" onClick={add}>Tambah</button>
        </div>
        <ul className="collab-list">
          {list.length === 0 && <li className="muted">Belum dibagikan ke siapa pun.</li>}
          {list.map((c) => (
            <li key={c.email}>
              <span className="grow">{c.email}</span>
              <select value={c.role} onChange={(e) => setList((l) => l.map((x) => (x.email === c.email ? { ...x, role: e.target.value as any } : x)))}>
                <option value="editor">Edit</option>
                <option value="viewer">Lihat</option>
              </select>
              <button className="btn small danger" onClick={() => setList((l) => l.filter((x) => x.email !== c.email))}>Hapus</button>
            </li>
          ))}
        </ul>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>Batal</button>
          <button className="btn primary" disabled={busy} onClick={submit}>Simpan</button>
        </div>
      </div>
    </div>
  );
};

const SAVE_LABEL: Record<string, string> = {
  saved: "Tersimpan",
  dirty: "Perubahan belum disimpan…",
  saving: "Menyimpan…",
  failed: "Gagal menyimpan",
  conflict: "Konflik versi",
};

const Editor: React.FC = () => {
  const { id = "" } = useParams();
  const { user } = useAuth();
  const sync = useDocumentSync(id);
  const { doc, load, conn, save } = sync;
  const [sharing, setSharing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const lastSel = useRef<{ r: number; c: number } | null>(null);

  const me = useMemo(() => user?.id ?? "anon", [user]);
  const color = colors[Math.abs(hash(me)) % colors.length];

  const afterSelectionChange = useCallback(
    (sheetId: string, selection: Selection) => {
      const s = { r: selection.row[0], c: selection.column[0] };
      if (lastSel.current?.r === s.r && lastSel.current?.c === s.c) return;
      lastSel.current = s;
      sync.sendSelection(sheetId, s, color);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [color, sync.sendSelection]
  );
  const hooks = useMemo(() => ({ afterSelectionChange }), [afterSelectionChange]);

  const rename = async () => {
    if (!doc) return;
    const name = window.prompt("Nama baru:", doc.name);
    if (!name || name === doc.name) return;
    try {
      await api("PATCH", `/documents/${id}`, { name });
      sync.setName(name);
    } catch (e: any) {
      window.alert(e.message);
    }
  };

  const doExport = async () => {
    if (!doc) return;
    setExporting(true);
    try {
      const { exportXlsx } = await import("../excel");
      await exportXlsx((sync.getLatest() || doc.sheets) as any, doc.name);
    } catch (e: any) {
      window.alert(`Gagal mengekspor: ${e.message}`);
    } finally {
      setExporting(false);
    }
  };

  if (load.state === "loading") return <div className="center">Memuat dokumen…</div>;
  if (load.state === "error" || !doc) {
    return (
      <div className="center">
        <div className="card">
          <div className="alert error" role="alert">{load.error}</div>
          <Link className="btn" to="/">← Kembali ke daftar dokumen</Link>
        </div>
      </div>
    );
  }

  const readOnly = doc.access === "viewer";
  return (
    <div className="editor">
      <header className="topbar compact">
        <Link to="/" className="btn small" title="Kembali ke daftar dokumen">←</Link>
        <button className="doc-title" onClick={rename} disabled={doc.access !== "owner"} title={doc.access === "owner" ? "Ubah nama" : undefined}>
          {doc.name}
        </button>
        {readOnly && <span className="badge">Hanya lihat</span>}
        <span className="grow" />
        <span className={`status ${save.status}`} role="status" aria-live="polite" title={save.message}>
          {SAVE_LABEL[save.status]}
          {save.status === "saved" && save.at ? ` ${save.at.toLocaleTimeString("id-ID", { timeStyle: "short" })}` : ""}
        </span>
        {save.status === "failed" && <button className="btn small" onClick={sync.saveNow}>Coba lagi</button>}
        <span className={`conn ${conn}`} title="Status koneksi kolaborasi real-time">
          {conn === "live" ? "● Terhubung" : conn === "connecting" ? "○ Menghubungkan…" : "○ Terputus"}
        </span>
        {doc.access === "owner" && <button className="btn small" onClick={() => setSharing(true)}>Bagikan</button>}
        <button className="btn small" disabled={exporting} onClick={doExport}>{exporting ? "Mengekspor…" : "Ekspor .xlsx"}</button>
      </header>

      {save.status === "conflict" && (
        <div className="alert warn banner" role="alertdialog">
          <span className="grow">
            {save.message || "Dokumen diubah di tempat lain."} Pilih versi yang dipertahankan:
          </span>
          <button className="btn small" onClick={() => sync.resolveConflict("reload")}>Muat versi server (buang perubahan saya)</button>
          <button className="btn small danger" onClick={() => sync.resolveConflict("overwrite")}>Timpa dengan versi saya</button>
        </div>
      )}
      {save.status === "failed" && save.message && <div className="alert error banner" role="alert">{save.message}</div>}

      <div className="sheet-area">
        <Workbook
          key={doc.version}
          ref={sync.workbookRef}
          data={doc.sheets as Sheet[]}
          onChange={sync.onChange}
          onOp={sync.onOp}
          hooks={hooks}
          allowEdit={!readOnly}
        />
      </div>

      {sharing && (
        <ShareDialog id={id} initial={doc.collaborators} onClose={() => setSharing(false)} onSaved={sync.setCollaborators} />
      )}
    </div>
  );
};

export default Editor;
