import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError, DocSummary, formatBytes, formatDate } from "../api";
import { useAuth } from "../auth";

const Dashboard: React.FC = () => {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    setError("");
    api<{ documents: DocSummary[] }>("GET", `/documents${showAll ? "?all=1" : ""}`)
      .then((r) => setDocs(r.documents))
      .catch((e: ApiError) => setError(e.message));
  }, [showAll]);
  useEffect(load, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const create = () =>
    act(async () => {
      const name = window.prompt("Nama spreadsheet baru:", "Spreadsheet tanpa judul");
      if (!name) return;
      const r = await api<{ document: DocSummary }>("POST", "/documents", { name });
      nav(`/d/${r.document.id}`);
    });

  const rename = (d: DocSummary) =>
    act(async () => {
      const name = window.prompt("Nama baru:", d.name);
      if (!name || name === d.name) return;
      await api("PATCH", `/documents/${d.id}`, { name });
      load();
    });

  const duplicate = (d: DocSummary) =>
    act(async () => {
      await api("POST", `/documents/${d.id}/duplicate`, {});
      setNotice(`"${d.name}" berhasil diduplikasi.`);
      load();
    });

  const remove = (d: DocSummary) =>
    act(async () => {
      if (!window.confirm(`Hapus "${d.name}" secara permanen?`)) return;
      await api("DELETE", `/documents/${d.id}`);
      load();
    });

  const onImport = (file?: File) => {
    if (!file) return;
    act(async () => {
      if (file.size > 25 * 1024 * 1024) throw new Error("File terlalu besar (maksimal 25 MB).");
      const { importXlsx } = await import("../excel");
      const sheets = await importXlsx(file);
      const name = file.name.replace(/\.xlsx$/i, "");
      const r = await api<{ document: DocSummary }>("POST", "/documents", { name, sheets });
      nav(`/d/${r.document.id}`);
    });
    if (fileRef.current) fileRef.current.value = "";
  };

  const filtered = docs?.filter((d) => d.name.toLowerCase().includes(query.toLowerCase()));

  return (
    <div className="page">
      <header className="topbar">
        <Link to="/" className="brand">FortuneSheet</Link>
        <span className="grow" />
        {user?.role === "admin" && <Link to="/users" className="btn">Pengguna</Link>}
        <span className="muted hide-sm">{user?.email}</span>
        <button className="btn" onClick={logout}>Keluar</button>
      </header>
      <main className="content">
        <div className="toolbar">
          <h2>Dokumen saya</h2>
          <span className="grow" />
          <input className="search" placeholder="Cari…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Cari dokumen" />
          {user?.role === "admin" && (
            <label className="check">
              <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Semua dokumen
            </label>
          )}
          <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(e) => onImport(e.target.files?.[0])} />
          <button className="btn" disabled={busy} onClick={() => fileRef.current?.click()}>Impor .xlsx</button>
          <button className="btn primary" disabled={busy} onClick={create}>+ Spreadsheet baru</button>
        </div>
        {error && <div className="alert error" role="alert">{error} <button className="btn link" onClick={load}>Coba lagi</button></div>}
        {notice && <div className="alert ok" role="status">{notice}</div>}
        {!docs && !error && <p className="muted">Memuat dokumen…</p>}
        {docs && docs.length === 0 && (
          <div className="card empty">
            <h3>Belum ada spreadsheet</h3>
            <p className="muted">Buat spreadsheet baru atau impor file Excel (.xlsx) untuk memulai.</p>
            <button className="btn primary" onClick={create}>+ Spreadsheet baru</button>
          </div>
        )}
        {filtered && filtered.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Nama</th><th>Sheet</th><th>Ukuran</th><th>Dibuat</th><th>Terakhir diubah</th><th /></tr>
              </thead>
              <tbody>
                {filtered.map((d) => (
                  <tr key={d.id}>
                    <td>
                      <Link to={`/d/${d.id}`} className="doc-link">{d.name}</Link>
                      {d.access !== "owner" && <span className="badge">{d.access === "editor" ? "Dibagikan (edit)" : "Dibagikan (lihat)"}</span>}
                      {showAll && d.ownerEmail && <div className="muted small-text">{d.ownerEmail}</div>}
                    </td>
                    <td>{d.sheetCount}</td>
                    <td>{formatBytes(d.sizeBytes)}</td>
                    <td>{formatDate(d.createdAt)}</td>
                    <td>{formatDate(d.updatedAt)}</td>
                    <td className="actions">
                      <Link className="btn small" to={`/d/${d.id}`}>Buka</Link>
                      {d.access === "owner" && <button className="btn small" disabled={busy} onClick={() => rename(d)}>Ubah nama</button>}
                      <button className="btn small" disabled={busy} onClick={() => duplicate(d)}>Duplikat</button>
                      {d.access === "owner" && <button className="btn small danger" disabled={busy} onClick={() => remove(d)}>Hapus</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {docs && docs.length > 0 && filtered?.length === 0 && <p className="muted">Tidak ada dokumen yang cocok.</p>}
      </main>
    </div>
  );
};

export default Dashboard;
