import React, { FormEvent, useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, formatDate, User } from "../api";
import { useAuth } from "../auth";

const Users: React.FC = () => {
  const { user: me } = useAuth();
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", email: "", password: "", role: "user" });

  const load = useCallback(() => {
    api<{ users: User[] }>("GET", "/users").then((r) => setUsers(r.users)).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      load();
    } catch (e: any) {
      setError(e.message);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api("POST", "/users", form);
      setForm({ name: "", email: "", password: "", role: "user" });
    });
  };

  return (
    <div className="page">
      <header className="topbar">
        <Link to="/" className="brand">FortuneSheet</Link>
        <span className="grow" />
        <Link to="/" className="btn">← Dokumen</Link>
      </header>
      <main className="content">
        <h2>Manajemen pengguna</h2>
        {error && <div className="alert error" role="alert">{error}</div>}
        <form className="card inline-form" onSubmit={create}>
          <input placeholder="Nama" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          <input type="email" placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          <input type="password" placeholder="Password (min. 10 karakter)" minLength={10} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required autoComplete="new-password" />
          <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="user">Pengguna</option>
            <option value="admin">Administrator</option>
          </select>
          <button className="btn primary">Tambah</button>
        </form>
        {!users ? (
          <p className="muted">Memuat…</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Nama</th><th>Email</th><th>Peran</th><th>Dibuat</th><th>Status</th><th /></tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.email}</td>
                    <td>{u.role === "admin" ? "Administrator" : "Pengguna"}</td>
                    <td>{u.createdAt ? formatDate(u.createdAt) : "-"}</td>
                    <td>{u.disabled ? "Nonaktif" : "Aktif"}</td>
                    <td className="actions">
                      {u.id !== me?.id && (
                        <>
                          <button className="btn small" onClick={() => run(() => api("PATCH", `/users/${u.id}`, { disabled: !u.disabled }))}>
                            {u.disabled ? "Aktifkan" : "Nonaktifkan"}
                          </button>
                          <button className="btn small" onClick={() => run(() => api("PATCH", `/users/${u.id}`, { role: u.role === "admin" ? "user" : "admin" }))}>
                            Jadikan {u.role === "admin" ? "pengguna" : "admin"}
                          </button>
                          <button className="btn small" onClick={() => {
                            const p = window.prompt(`Password baru untuk ${u.email} (min. 10 karakter):`);
                            if (p) run(() => api("PATCH", `/users/${u.id}`, { password: p }));
                          }}>Reset password</button>
                          <button className="btn small danger" onClick={() => {
                            if (window.confirm(`Hapus ${u.email}? Dokumen miliknya akan dipindahkan ke akun Anda.`)) run(() => api("DELETE", `/users/${u.id}`));
                          }}>Hapus</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
};

export default Users;
