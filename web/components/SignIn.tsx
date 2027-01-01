"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { LabAccount, LabUser, Persona } from "@/lib/types";

/** The lab's sign-in page (shown when the API runs with AUTH_MODE=on). */
export function SignIn({ onSignedIn }: { onSignedIn: (u: LabUser) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const r = await api.login(username, password);
      if (r.user) onSignedIn(r.user);
    } catch (x) {
      setErr((x as Error).message);
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="signin-page">
      <form className="card signin-card" onSubmit={submit}>
        <div className="brand"><span className="dot" /> RAG Lab</div>
        <h2>Sign in</h2>
        <p className="muted small">
          Your account decides which persona you ask as, so the answers you get are the ones your role may see.
        </p>
        <label className="field">
          <span>Username</span>
          <input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" autoComplete="current-password" value={password}
            onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {err && <p className="error small" role="alert">{err}</p>}
        <button className="btn primary" type="submit" disabled={busy || !username || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        <p className="muted tiny">Session lasts 12 hours. Five wrong passwords lock the account for 15 minutes.</p>
      </form>
    </div>
  );
}

/** Admins only: the sign-in accounts and the persona each one is pinned to. */
export function AccountsPanel({ me, onClose }: { me: LabUser; onClose: () => void }) {
  const [rows, setRows] = useState<LabAccount[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [form, setForm] = useState({ username: "", password: "", persona: "employee", is_admin: false });

  const load = () => api.users().then(setRows).catch((e) => setErr((e as Error).message));
  useEffect(() => {
    load();
    api.personas().then((p) => setPersonas(p.personas)).catch(() => {});
  }, []);

  const run = async (f: () => Promise<unknown>, done: string) => {
    setErr(null); setMsg(null);
    try { await f(); setMsg(done); load(); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="card modal accounts" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h3>Accounts</h3><span className="spacer" />
          <button className="btn small ghost" onClick={onClose}>Close</button>
        </div>
        <p className="muted small">
          A non-admin account always asks as its persona: the server ignores any other persona the page sends,
          and the persona pickers show only that one. Admins may switch personas, change documents and see
          Phoenix and the raw data.
        </p>
        <table className="tbl small">
          <thead><tr><th>Account</th><th>Persona</th><th>Role</th><th>Last sign-in</th><th /></tr></thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.username}>
                <td>{u.username}</td>
                <td>{personas.find((p) => p.id === u.persona)?.name || u.persona}</td>
                <td>{u.is_admin ? "admin" : "user"}</td>
                <td className="muted">{u.last_login ? new Date(u.last_login).toLocaleString() : "never"}</td>
                <td className="row" style={{ gap: 4 }}>
                  <button className="btn small" onClick={() => {
                    const pw = window.prompt(`New password for ${u.username} (10+ characters). This signs them out everywhere.`);
                    if (pw) run(() => api.setPassword(u.username, pw), `Password changed for ${u.username}.`);
                  }}>Reset password</button>
                  {u.username !== me.username && (
                    <button className="btn small" onClick={() => {
                      if (window.confirm(`Delete the account ${u.username}? They are signed out at once.`))
                        run(() => api.deleteUser(u.username), `Deleted ${u.username}.`);
                    }}>Delete</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form className="row wrap" style={{ gap: 8, marginTop: 12 }} onSubmit={(e) => {
          e.preventDefault();
          run(() => api.addUser(form), `Account ${form.username.toLowerCase()} is ready.`)
            .then(() => setForm({ ...form, username: "", password: "" }));
        }}>
          <input placeholder="username" value={form.username} style={{ width: 140 }}
            onChange={(e) => setForm({ ...form, username: e.target.value })} required />
          <input placeholder="password (10+ characters)" type="password" autoComplete="new-password" value={form.password}
            style={{ width: 200 }} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={10} />
          <select value={form.persona} style={{ width: "auto" }} onChange={(e) => setForm({ ...form, persona: e.target.value })}>
            {personas.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <label className="row small" style={{ gap: 4 }}>
            <input type="checkbox" checked={form.is_admin} onChange={(e) => setForm({ ...form, is_admin: e.target.checked })} /> admin
          </label>
          <button className="btn primary small" type="submit">Add account</button>
        </form>
        {msg && <p className="small" style={{ color: "var(--success)" }}>{msg}</p>}
        {err && <p className="error small">{err}</p>}
      </div>
    </div>
  );
}
