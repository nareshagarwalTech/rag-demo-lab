"use client";
import { useEffect, useState } from "react";
import { api, fmtMs, PHOENIX } from "@/lib/api";
import type { AuditEntry, InspectorTab } from "@/lib/types";
import type { Run } from "./RunColumn";
import { BoardView, ChunksView, CompareView, MapView, PromptXrayView, QualityView } from "./InspectorViews";

const TABS: { id: InspectorTab; label: string }[] = [
  { id: "retrieved", label: "Retrieved chunks" },
  { id: "prompt", label: "Prompt X-ray" },
  { id: "quality", label: "Quality" },
  { id: "board", label: "Retrieval board" },
  { id: "chunks", label: "Chunks" },
  { id: "map", label: "Embedding map" },
  { id: "compare", label: "Compare" },
  { id: "access", label: "Access view" },
  { id: "audit", label: "Audit log" },
  { id: "trace", label: "Trace" },
];

function AccessView({ run, asAdmin, setAsAdmin }: { run: Run; asAdmin: boolean; setAsAdmin: (v: boolean) => void }) {
  const [showAll, setShowAll] = useState(false);
  const r = run.result;
  if (!r) return <div className="muted small">Run a question to see what {run.persona.name} could and couldn&apos;t read.</div>;
  const a = r.access;
  if (r.blocked)
    return (
      <div className="col">
        <div className="error">Refused at the access stage: the request carries no tenant and no groups, so no search ran and no model was called.</div>
        <AuditLine e={a.audit} />
      </div>
    );
  const rows = (a.unfiltered_top_k || []).filter((x) => asAdmin || x.visible);
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <span className="pill good">{a.chunks_allowed} chunks readable</span>
        <span className="pill bad">{a.chunks_hidden} hidden</span>
        {(a.filtered_out_of_top_k?.length ?? 0) > 0 && (
          <span className="pill warn">{a.filtered_out_of_top_k!.length} of the unfiltered top {r.config.top_k} removed</span>
        )}
        <span className="grow" />
        <label className="row small" style={{ cursor: "pointer" }} title="Demo only: shows what the policy hid, greyed out. Users never see this.">
          <input type="checkbox" style={{ width: "auto" }} checked={asAdmin} onChange={(e) => setAsAdmin(e.target.checked)} /> See as admin
        </label>
      </div>
      <div className="tiny muted">Enforced by {a.enforcement}. Claims: tenant <b>{a.persona.tenant}</b>, groups <b>{a.persona.groups.join(", ")}</b>.</div>

      {a.hidden_documents && a.hidden_documents.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <h4>Hidden from {a.persona.name}</h4>
          {(a.hidden_documents.length > 6 && !showAll ? a.hidden_documents.slice(0, 6) : a.hidden_documents).map((d) => (
            <div key={d.doc} className="small row hidden-doc">
              <b className="ellipsis" style={{ maxWidth: 280 }} title={d.doc}>{d.title}</b>
              <span className="muted">{d.chunks} chunk{d.chunks > 1 ? "s" : ""}</span>
              <span className="grow tiny muted">{d.why}</span>
            </div>
          ))}
          {a.hidden_documents.length > 6 && (
            <button className="btn small ghost" style={{ alignSelf: "start" }} onClick={() => setShowAll(!showAll)}>
              {showAll ? "Show fewer" : `and ${a.hidden_documents.length - 6} more documents`}
            </button>
          )}
        </div>
      )}

      <div className="col" style={{ gap: 4 }}>
        <h4>{asAdmin ? `Top ${r.config.top_k} with no access filter` : `Top ${r.config.top_k} ${a.persona.name} could reach`}</h4>
        {rows.length === 0 && <div className="small muted">Nothing.</div>}
        {rows.map((x) => (
          <div key={x.chunk_id} className={`access-row ${x.visible ? "" : "hidden"}`}>
            <div className="row">
              <b style={{ width: 18 }}>{x.rank}</b>
              <span className="mono tiny">{x.score.toFixed(3)}</span>
              <span className="grow ellipsis small" title={x.heading}><b>{x.title}</b> <span className="muted">› {x.heading || "(top)"}</span></span>
              {x.visible ? (x.used ? <span className="pill a">sent to Claude</span> : <span className="pill">readable</span>)
                : <span className="pill bad">hidden by policy</span>}
            </div>
            {!x.visible && <div className="tiny why-hidden">{x.why_hidden}</div>}
          </div>
        ))}
        {!asAdmin && (a.filtered_out_of_top_k?.length ?? 0) > 0 && (
          <div className="tiny faint">Tick “See as admin” to show the {a.filtered_out_of_top_k!.length} nearer chunks the policy removed.</div>
        )}
      </div>
      <AuditLine e={a.audit} />
    </div>
  );
}

function AuditLine({ e }: { e: AuditEntry }) {
  return (
    <div className="note mono tiny">
      audit #{e.id} · {new Date(e.at).toLocaleTimeString()} · persona={e.persona} tenant={e.tenant ?? "none"} groups=[{e.groups.join(",")}]
      · decision={e.decision} · used=[{e.chunks_used.join(",")}] · filtered=[{e.chunks_filtered.join(",")}]
    </div>
  );
}

function AuditLog({ tick }: { tick: number }) {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api.audit(20).then(setRows).catch((e) => setErr((e as Error).message)); }, [tick]);
  if (err) return <div className="error">{err}</div>;
  if (!rows) return <div className="muted small">Loading…</div>;
  return (
    <table className="qtable">
      <thead><tr><th>#</th><th>When</th><th>Persona</th><th>Groups</th><th>Question</th><th>Decision</th><th>Used</th><th>Filtered</th></tr></thead>
      <tbody>
        {rows.map((e) => (
          <tr key={e.id}>
            <td>{e.id}</td><td>{new Date(e.at).toLocaleTimeString()}</td><td>{e.persona}</td>
            <td className="tiny">{e.tenant ?? "–"} · {e.groups.join(", ") || "none"}</td>
            <td className="ellipsis" style={{ maxWidth: 260 }} title={e.question}>{e.question}</td>
            <td><span className={`pill ${e.decision === "answered" ? "good" : e.decision === "blocked" ? "bad" : "warn"}`}>{e.decision}</span></td>
            <td className="mono tiny">{e.chunks_used.length}</td><td className="mono tiny">{e.chunks_filtered.length}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function Inspector({ runs, selected, onSelect, tab, setTab, auditTick }: {
  runs: Run[];
  selected: number;
  onSelect: (i: number) => void;
  tab: InspectorTab;
  setTab: (t: InspectorTab) => void;
  auditTick: number;
}) {
  const [asAdmin, setAsAdmin] = useState(false);
  const run = runs[selected];
  const r = run?.result;
  return (
    <div className="card cr-inspector">
      <div className="row inspector-tabs">
        {TABS.map((t) => (
          <button key={t.id} className={`tab ${tab === t.id ? "active" : ""}`} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
        <span className="grow" />
        {runs.length > 1 && tab !== "audit" && tab !== "compare" && (
          <select value={selected} style={{ width: "auto" }} onChange={(e) => onSelect(Number(e.target.value))}>
            {runs.map((x, i) => <option key={i} value={i}>{x.label || x.persona.name}</option>)}
          </select>
        )}
      </div>
      <div className="card-pad">
        {tab === "audit" && <AuditLog tick={auditTick} />}
        {tab !== "audit" && !run && <div className="muted small">Run a question first.</div>}
        {tab === "access" && run && <AccessView run={run} asAdmin={asAdmin} setAsAdmin={setAsAdmin} />}
        {tab === "board" && run && <BoardView run={run} />}
        {tab === "prompt" && run && <PromptXrayView run={run} />}
        {tab === "quality" && run && <QualityView run={run} />}
        {tab === "chunks" && run && <ChunksView run={run} />}
        {tab === "map" && run && <MapView runs={runs} selected={selected} />}
        {tab === "compare" && run && <CompareView runs={runs} />}
        {tab === "retrieved" && run && (
          !r ? <div className="muted small">No result yet.</div> : r.retrieved.length === 0 ? (
            <div className="muted small">{r.blocked ? "No search ran." : `No chunk ${run.persona.name} may read matched.`}</div>
          ) : (
            <div className="col" style={{ gap: 4 }}>
              {r.retrieved.map((h) => (
                <details key={h.chunk_id} className="chunk-item">
                  <summary className="row">
                    <b style={{ width: 18 }}>{h.rank}</b>
                    <span className="mono tiny">{h.score.toFixed(3)}</span>
                    <span className="grow ellipsis small"><b>{h.title}</b> <span className="muted">› {h.heading || "(top)"}</span></span>
                    {h.kind && h.kind !== "chunk" && <span className="pill">{h.kind}</span>}
                    {h.page ? <span className="tiny muted">p. {h.page}</span> : null}
                    {(h.found_by?.length ?? 0) > 1 && <span className="tiny muted" title="Found by these retrievers">{h.found_by!.join(" + ")}</span>}
                    {h.before_rerank != null && h.before_rerank !== h.rank && (
                      <span className={`tiny mono ${h.before_rerank > h.rank ? "up" : "down"}`} title="Rank before reranking">was #{h.before_rerank}</span>
                    )}
                    {h.cited && <span className="pill a">cited</span>}
                    {h.gold && <span className="pill good">expected</span>}
                  </summary>
                  {h.context && <div className="tiny insight">Context line (embedded with the chunk): {h.context}</div>}
                  <div className="text">{h.text}</div>
                </details>
              ))}
            </div>
          )
        )}
        {tab === "trace" && run && (
          !r ? <div className="muted small">No result yet.</div> : (
            <div className="col" style={{ gap: 8 }}>
              <a href={r.phoenix_url || PHOENIX} target="_blank" rel="noreferrer">Open this run in Phoenix ↗</a>
              <div className="small mono">trace {r.trace_id}</div>
              <table className="qtable" style={{ maxWidth: 460 }}>
                <tbody>
                  {Object.entries(run.stages).map(([k, v]) => (
                    <tr key={k}><td>{k}</td><td>{v.status}</td><td className="mono">{v.ms !== undefined ? fmtMs(v.ms) : ""}</td><td className="tiny muted">{v.detail}</td></tr>
                  ))}
                  <tr><td><b>total</b></td><td /><td className="mono">{r.timings.total_ms !== undefined ? fmtMs(r.timings.total_ms) : ""}</td><td /></tr>
                </tbody>
              </table>
            </div>
          )
        )}
      </div>
    </div>
  );
}
