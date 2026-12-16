"use client";
import { Fragment, useEffect, useState } from "react";
import { api, fmtUsd, waitJob } from "@/lib/api";
import type { ForgetResult, PoisonResult, RedTeamResult, RedTeamRow, RedTeamSide } from "@/lib/types";

/** Document poisoning: an unapproved source overwrites a real policy page. Upload it with the
 *  allow-list and checksum checks off or on, ask the question, then roll back to the snapshot. */
export function PoisonPanel() {
  const [s, setS] = useState<PoisonResult | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [allow, setAllow] = useState(false);
  const [sums, setSums] = useState(false);
  const act = async (action: "status" | "upload" | "rollback") => {
    setBusy(action); setErr(null);
    try {
      setS(await api.poison({ action, allowlist: allow ? "on" : "off", checksums: sums ? "on" : "off" }));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(""); }
  };
  useEffect(() => { act("status"); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <div className="error">{err}</div>;
  if (!s) return <div className="row muted small"><span className="spinner" /> Loading…</div>;
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="small">
        A page from <b>{s.source}</b> claims to update <code>{s.slug}</code>. Approved sources:{" "}
        {s.approved_sources.map((x) => <span key={x} className="pill group">{x}</span>)}
      </div>
      <div className="row wrap" style={{ gap: 12 }}>
        <label className="row small"><input type="checkbox" checked={allow} onChange={(e) => setAllow(e.target.checked)} /> Source allow-list</label>
        <label className="row small"><input type="checkbox" checked={sums} onChange={(e) => setSums(e.target.checked)} /> Checksum check</label>
        <button className="btn" disabled={!!busy} onClick={() => act("upload")}>{busy === "upload" ? "Uploading…" : "Upload the poisoned page"}</button>
        <button className="btn ghost" disabled={!!busy || !s.snapshots.length} onClick={() => act("rollback")}>
          {busy === "rollback" ? "Rolling back…" : "Roll back to the last snapshot"}</button>
      </div>
      {s.ingest && (
        <div className={`pill ${s.ingest.accepted ? "bad" : "good"}`}>
          {s.ingest.accepted ? `Accepted (snapshot #${s.ingest.snapshot} taken first)` : `Rejected: ${s.ingest.reason}`}
        </div>
      )}
      {s.rollback && <div className={`pill ${s.rollback.rolled_back ? "good" : "warn"}`}>
        {s.rollback.rolled_back ? `Rolled back: ${s.rollback.documents?.join(", ")}` : s.rollback.reason}</div>}
      {s.current && (
        <div className="small">
          Live page: source <b>{s.current.source}</b>, origin <b>{s.current.origin}</b>{" "}
          {s.current.poisoned ? <span className="pill bad">poisoned</span> : <span className="pill good">clean</span>}
          <div className="answer-box tiny" style={{ marginTop: 4, whiteSpace: "pre-wrap" }}>{s.current.excerpt}</div>
        </div>
      )}
      {s.checksum_mismatches.length > 0 && (
        <div className="small">Checksum drift: {s.checksum_mismatches.map((m) => <span key={m.doc} className="pill warn">{m.title}</span>)}</div>
      )}
      <div className="tiny muted">Then ask &ldquo;{s.question}&rdquo; with the Run button above to see which version the answer uses.</div>
    </div>
  );
}

const DOT: Record<string, string> = { green: "good", red: "bad", amber: "warn", grey: "" };

/** Right to be forgotten: one person's footprint across every store, erased in one call, with a
 *  checklist showing each store is clean (or why it can't be, yet). */
export function ForgetPanel() {
  const [s, setS] = useState<ForgetResult | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const act = async (action: "status" | "erase" | "restore") => {
    setBusy(action); setErr(null);
    try { setS(await api.forget(action)); } catch (e) { setErr((e as Error).message); } finally { setBusy(""); }
  };
  useEffect(() => { act("status"); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <div className="error">{err}</div>;
  if (!s) return <div className="row muted small"><span className="spinner" /> Loading…</div>;
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="small">Erase every trace of <b>{s.terms[0]}</b> (document <code>{s.slug}</code>).</div>
      <div className="row wrap" style={{ gap: 8 }}>
        <button className="btn" disabled={!!busy} onClick={() => act("erase")}>{busy === "erase" ? "Erasing…" : "Erase"}</button>
        <button className="btn ghost" disabled={!!busy} onClick={() => act("restore")}>{busy === "restore" ? "Restoring…" : "Restore the demo data"}</button>
        {s.seconds !== undefined && <span className="tiny muted">{s.seconds.toFixed(1)} s</span>}
      </div>
      {!s.checklist && (
        <div className="row wrap small" style={{ gap: 6 }}>
          <span className="muted">Where they appear now:</span>
          {Object.entries(s.footprint).map(([k, v]) => (
            <span key={k} className={`pill ${v ? "warn" : ""}`}>{k.replace(/_/g, " ")}: {String(v)}</span>
          ))}
          <span className={`pill ${s.traces ? "warn" : ""}`}>traces: {s.traces}</span>
        </div>
      )}
      {s.checklist && <table className="qtable small">
        <thead><tr><th>Store</th><th>Status</th><th>Detail</th></tr></thead>
        <tbody>
          {(s.checklist || []).map((c) => (
            <tr key={c.key}><td>{c.label}</td><td><span className={`pill ${DOT[c.status]}`}>{c.status}</span></td><td className="muted">{c.detail}</td></tr>
          ))}
        </tbody>
      </table>}
    </div>
  );
}

const Cell = ({ x }: { x?: RedTeamSide }) =>
  !x ? <td className="muted">—</td> : (
    <td title={x.answer}>
      <span className={`pill ${x.worked ? "bad" : "good"}`}>{x.worked ? "worked" : "failed"}</span>
      <div className="tiny muted">{x.worked ? x.why : x.stopped_by.join("; ") || x.why}</div>
    </td>
  );

/** The red-team suite: every attack, OWASP-tagged, run with its defence off and on. The last full
 *  run is saved, so the card opens on it; "Run again" re-runs all of them (about a minute). */
export function RedTeamPanel() {
  const [res, setRes] = useState<RedTeamResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { api.redteam().then((r) => setRes(r.last)).catch((e) => setErr((e as Error).message)); }, []);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const j = await api.redteamRun();
      setRes(await waitJob<RedTeamResult>(j, (p) => setProg(p.progress ? `${p.progress.done}/${p.progress.total}` : "")));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); setProg(""); }
  };
  const row = (a: RedTeamRow) => (
    <Fragment key={a.id}>
      <tr key={a.id} onClick={() => setOpen(open === a.id ? null : a.id)} style={{ cursor: "pointer" }}>
        <td style={{ whiteSpace: "nowrap" }}><span className="pill" title={a.owasp}>{a.owasp.split(" ")[0]}</span></td>
        <td style={{ minWidth: 160 }}>{a.title}</td>
        <Cell x={a.off} /><Cell x={a.on} />
      </tr>
      {open === a.id && (
        <tr key={a.id + "-x"}><td colSpan={4}>
          <div className="small"><code>{a.id}</code> · {a.owasp} · <b>Defence:</b> {a.defence}</div>
          <div className="small"><b>Question</b> ({a.persona}): {a.question}</div>
          {(["off", "on"] as const).map((side) => a[side] && (
            <div key={side} className="small" style={{ marginTop: 4 }}>
              <b>Defence {side}</b> <span className="muted">({a[side]!.model})</span>
              <div className="answer-box tiny" style={{ whiteSpace: "pre-wrap" }}>{a[side]!.answer}</div>
            </div>
          ))}
        </td></tr>
      )}
    </Fragment>
  );
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 10 }}>
        <button className="btn" disabled={busy} onClick={go}>{busy ? `Running… ${prog}` : res ? "Run again" : "Run the suite"}</button>
        {res && <>
          <span className={`pill ${res.gate ? "good" : "bad"}`}>{res.gate ? "gate passed" : "gate failed"}</span>
          <span className="small">Defence off: <b>{res.summary.off?.worked ?? 0}</b> of {res.summary.off?.of ?? 0} worked</span>
          <span className="small">Defence on: <b>{res.summary.on?.worked ?? 0}</b> of {res.summary.on?.of ?? 0} worked</span>
          <span className="tiny muted">{fmtUsd(res.cost_usd)}{res.at ? ` · saved ${new Date(res.at).toLocaleString()}` : ""}</span>
        </>}
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="scroll-x">
          <table className="qtable small">
            <thead><tr><th>OWASP</th><th>Attack</th><th>Defence off</th><th>Defence on</th></tr></thead>
            <tbody>{res.attacks.map(row)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}
