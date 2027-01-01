"use client";
// Phase 5, stage 4 cards: what each pattern did in one run (inside a column), and the scorecard
// of which pattern helped which data (under the card).
import { Fragment, useEffect, useState } from "react";
import { API, api, fmtUsd, waitJob } from "@/lib/api";
import type { GraphSummary, Patterns, Scorecard, ScorecardRow } from "@/lib/types";

const GRADE: Record<string, string> = { relevant: "good", ambiguous: "warn", irrelevant: "bad" };
// The category tokens, in an order that keeps neighbours apart. Communities past the tenth reuse them.
const PALETTE = ["var(--primary)", "var(--orange)", "var(--success)", "var(--violet)", "var(--warning)", "var(--info)", "var(--highlight)", "var(--lime)", "var(--destructive)", "var(--muted-foreground)"];

export function PatternView({ pat }: { pat?: Patterns }) {
  if (!pat || !Object.keys(pat).length) return null;
  return (
    <div className="col" style={{ gap: 8 }}>
      {pat.route && (
        <div className="small"><span className="pill">route: {pat.route.route}</span> {pat.route.path}
          <div className="tiny muted">{pat.route.why}</div></div>
      )}
      {pat.sql && <SqlView s={pat.sql} />}
      {pat.crag && (
        <div className="col" style={{ gap: 3 }}>
          <div className="tiny muted">Passage grades</div>
          {pat.crag.grades.map((g, i) => (
            <div key={i} className="tiny row" style={{ gap: 6 }}>
              <span className={`pill ${GRADE[g.grade]}`}>{g.grade}</span>
              <span><b>{g.title}</b>{g.heading ? ` › ${g.heading}` : ""} <span className="muted">{g.why}</span></span>
            </div>
          ))}
          {pat.crag.fallback?.kind === "rewrite" && (
            <div className="tiny"><span className="pill warn">fallback: rewrite</span> searched again for <i>“{pat.crag.fallback.query}”</i>
              {" "}({pat.crag.fallback.grades.filter((g) => g.grade === "relevant").length}/{pat.crag.fallback.grades.length} relevant)</div>
          )}
          {pat.crag.fallback?.kind === "web" && (
            <div className="tiny"><span className="pill warn">fallback: web search</span> {pat.crag.fallback.searches} search(es),
              {" "}{fmtUsd(pat.crag.fallback.cost_usd)}, {(pat.crag.fallback.ms / 1000).toFixed(1)} s
              <ul style={{ margin: "2px 0 0 16px", padding: 0 }}>
                {pat.crag.fallback.sources.slice(0, 5).map((s) => <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer">{s.title}</a></li>)}
              </ul></div>
          )}
          {!pat.crag.fallback && <div className="tiny muted">At least one passage was relevant: no fallback.</div>}
        </div>
      )}
      {pat.agent && <AgentTimeline a={pat.agent} />}
      {pat.graph && <GraphView g={pat.graph} />}
      {pat.vision && <VisionView v={pat.vision} />}
      {pat.self_check && (
        <details open={!!pat.self_check.revised}>
          <summary className="small"><span className={`pill ${pat.self_check.unsupported ? "warn" : "good"}`}>
            self-check: {pat.self_check.unsupported} of {pat.self_check.sentences.length} unsupported</span>
            {pat.self_check.revised ? " the answer above is the revision" : " draft kept"}</summary>
          <div className="tiny muted" style={{ marginTop: 4 }}>The draft, sentence by sentence:</div>
          <div className="answer-box tiny">
            {pat.self_check.sentences.map((s, i) => (
              <span key={i} style={s.supported === false ? { background: "var(--destructive-soft)", textDecoration: "line-through" } : undefined}>
                {s.text}{" "}</span>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function SqlView({ s }: { s: NonNullable<Patterns["sql"]> }) {
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="tiny muted">SQL written by Claude, run as <code>{s.role}</code>{s.ms != null ? ` in ${s.ms} ms` : ""}</div>
      <pre className="tiny" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{s.sql}</pre>
      {s.error ? <div className="pill bad">{s.error}</div> : (
        <table className="tiny"><thead><tr>{s.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
          <tbody>{s.rows.slice(0, 12).map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{String(v)}</td>)}</tr>)}</tbody></table>
      )}
    </div>
  );
}

function AgentTimeline({ a }: { a: NonNullable<Patterns["agent"]> }) {
  const icon: Record<string, string> = { plan: "plan", search: "search", read: "read", sql: "sql", done: "answer" };
  return (
    <div className="col" style={{ gap: 3 }}>
      <div className="tiny muted">Agent loop: {a.steps} tool call(s) of {a.limit}, {a.passages} passages, {fmtUsd(a.usage.cost_usd)},
        {" "}{(a.ms / 1000).toFixed(1)} s ({a.model})</div>
      <ol style={{ margin: 0, paddingLeft: 18 }}>
        {a.timeline.map((e, i) => (
          <li key={i} className="tiny" style={{ marginBottom: 2 }}>
            <span className={`pill ${e.kind === "done" ? "good" : e.kind === "plan" ? "" : "group"}`}>{icon[e.kind] || e.kind}</span>{" "}
            {e.kind === "search" ? <i>“{e.text}”</i> : e.kind === "sql" ? <code>{e.text}</code> : e.text}
            {e.found?.length ? <div className="muted">→ {e.found.slice(0, 4).join(" · ")}</div> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function GraphView({ g }: { g: NonNullable<Patterns["graph"]> }) {
  const s = g.graph;
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="tiny muted">
        Graph {g.mode}: {s.nodes_total.toLocaleString()} {g.mode === "lazy" ? "concepts" : "entities"}, {s.edges_total.toLocaleString()} links,
        {" "}{s.communities_total} communities from {s.chunks.toLocaleString()} chunks this persona may read ({s.groups.join(", ")}).
        {" "}Index cost {s.index_cost_usd ? fmtUsd(s.index_cost_usd) : "$0 (no model at indexing)"}.
      </div>
      <GraphSvg s={s} />
      {g.seed_entities && <div className="tiny"><b>Start entities:</b> {g.seed_entities.join(", ")}
        {g.neighbours?.length ? <span className="muted"> · neighbours: {g.neighbours.slice(0, 8).join(", ")}</span> : null}</div>}
      {g.reports_used && <div className="tiny"><b>Community reports used:</b> {g.reports_used.map((r) => `${r.title} (${Math.round(r.score * 100)})`).join(" · ")}</div>}
      {g.communities_summarised != null && <div className="tiny"><b>Communities summarised now:</b> {g.communities_summarised}</div>}
    </div>
  );
}

function GraphSvg({ s }: { s: GraphSummary }) {
  if (!s.nodes.length) return null;
  const W = 320, H = 200, pad = 12;
  const xs = s.nodes.map((n) => n.x), ys = s.nodes.map((n) => n.y);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const px = (x: number) => pad + ((x - x0) / (x1 - x0 || 1)) * (W - 2 * pad);
  const py = (y: number) => pad + ((y - y0) / (y1 - y0 || 1)) * (H - 2 * pad);
  const at = new Map(s.nodes.map((n) => [n.id, n]));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxWidth: 420, background: "var(--card)", borderRadius: "var(--radius-md)" }}>
      {s.edges.map(([a, b], i) => {
        const na = at.get(a), nb = at.get(b);
        return na && nb ? <line key={i} x1={px(na.x)} y1={py(na.y)} x2={px(nb.x)} y2={py(nb.y)} stroke="var(--input)" strokeOpacity={0.25} /> : null;
      })}
      {s.nodes.map((n) => (
        <g key={n.id}>
          <circle cx={px(n.x)} cy={py(n.y)} r={n.hit ? 4.5 : 3} fill={n.community == null ? "var(--input)" : PALETTE[n.community % PALETTE.length]}
            stroke={n.hit ? "var(--foreground)" : "none"} strokeWidth={1}><title>{n.label}</title></circle>
          {n.hit && <text x={px(n.x) + 5} y={py(n.y) + 3} fontSize={7}>{n.label.slice(0, 22)}</text>}
        </g>
      ))}
    </svg>
  );
}

function VisionView({ v }: { v: NonNullable<Patterns["vision"]> }) {
  if (!v.images.length) return <div className="tiny muted">No retrieved document had a page image, so only text was sent.</div>;
  const im = v.images[0];
  const b = v.box;
  return (
    <div className="col" style={{ gap: 4 }}>
      <div className="tiny muted">Page image sent with the text: <b>{im.title}</b> ({im.name}). The highlight is where the model says the answer comes from.</div>
      <div style={{ position: "relative", width: "100%", maxWidth: 460 }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`${API}${im.url}`} alt={im.title} style={{ width: "100%", display: "block", borderRadius: 4 }} />
        {b && (
          <div style={{ position: "absolute", left: `${b[0] * 100}%`, top: `${b[1] * 100}%`, width: `${(b[2] - b[0]) * 100}%`,
            height: `${(b[3] - b[1]) * 100}%`, border: "2px solid var(--orange)", background: "var(--orange-soft)", borderRadius: "var(--radius-sm)" }} />
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- scorecard

const pct = (x?: number) => (x == null ? "—" : `${Math.round(x * 100)}%`);
const VERDICT: Record<string, string> = { helped: "good", hurt: "bad", "no change": "" };

export function ScorecardPanel({ cardId }: { cardId: string }) {
  const [sc, setSc] = useState<Scorecard | null>(null);
  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { api.scorecard().then((r) => setSc(r.last)).catch((e) => setErr((e as Error).message)); }, []);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const j = await api.scorecardRun();
      setSc(await waitJob<Scorecard>(j, (p) => setProg(p.progress ? `${(p.progress as { step?: string }).step ?? ""} ${p.progress.done}/${p.progress.total}` : "")));
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); setProg(""); }
  };
  const rows = (sc?.rows || []).filter((r) => all || r.card === cardId);
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 10 }}>
        <b className="small">Pattern scorecard</b>
        <span className="tiny muted">Each pattern beside the plain pipeline, on the data it is meant for.
          {sc?.at ? ` Last run ${new Date(sc.at).toLocaleString()}, ${fmtUsd(sc.cost_usd)}.` : ""}</span>
        <label className="tiny row" style={{ cursor: "pointer", gap: 4 }}>
          <input type="checkbox" style={{ width: "auto" }} checked={all} onChange={(e) => setAll(e.target.checked)} /> all patterns</label>
        <button className="btn" disabled={busy} onClick={go}>{busy ? `Running… ${prog}` : sc ? "Run again (~$0.90)" : "Run the scorecard (~$0.90)"}</button>
      </div>
      {err && <div className="error">{err}</div>}
      {!sc && !busy && <div className="tiny muted">Not run yet.</div>}
      {rows.length > 0 && (
        <table className="small">
          <thead><tr><th>Pattern</th><th>Data</th><th>Metric</th><th>Plain</th><th>With</th><th>Cost per set</th><th>Verdict</th></tr></thead>
          <tbody>
            {rows.map((r) => <ScoreRow key={r.pattern} r={r} open={open === r.pattern} onToggle={() => setOpen(open === r.pattern ? null : r.pattern)} />)}
          </tbody>
        </table>
      )}
    </div>
  );
}

function ScoreRow({ r, open, onToggle }: { r: ScorecardRow; open: boolean; onToggle: () => void }) {
  if (r.error) return <tr><td>{r.pattern}</td><td colSpan={6} className="error">{r.error}</td></tr>;
  const v = (r.verdict || "").split(" (")[0];
  return (
    <Fragment>
      <tr onClick={onToggle} style={{ cursor: "pointer" }}>
        <td><b>{r.pattern}</b></td>
        <td className="tiny">{r.data}</td>
        <td className="tiny">{r.metric}</td>
        <td title={r.base_label}>{pct(r.base)}</td>
        <td title={r.with_label}><b>{pct(r.with)}</b></td>
        <td className="tiny">{fmtUsd(r.base_cost || 0)} → {fmtUsd(r.with_cost || 0)}</td>
        <td><span className={`pill ${VERDICT[v] ?? ""}`}>{r.verdict}</span></td>
      </tr>
      <tr><td colSpan={7} className="tiny" style={{ paddingTop: 0 }}><b>Why:</b> {r.why}</td></tr>
      {open && r.questions && (
        <tr><td colSpan={7}>
          <div className="tiny muted">{r.base_label} vs {r.with_label}</div>
          {r.questions.map((q, i) => (
            <div key={i} className="tiny" style={{ marginTop: 6 }}>
              <b>{q.question}</b> <span className="muted">({pct(q.base)} → {pct(q.with)}; {q.detail})</span>
              <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                <div className="answer-box grow" style={{ whiteSpace: "pre-wrap" }}>{q.base_answer}</div>
                <div className="answer-box grow" style={{ whiteSpace: "pre-wrap" }}>{q.with_answer}</div>
              </div>
            </div>
          ))}
        </td></tr>
      )}
    </Fragment>
  );
}
