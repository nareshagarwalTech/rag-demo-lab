"use client";
import { Fragment, useEffect, useMemo, useState } from "react";
import { api, fmtUsd, waitJob } from "@/lib/api";
import type {
  Alias, ControlResult, CostBoard, IndexRow, Job, LiveHnsw, LiveShards, LoadResult, Measured, QuantRow, RoutingBatch,
  SwitchResult,
} from "@/lib/types";

/* Stage 8: scale and FinOps. Every experiment shows two kinds of evidence: measured on a rented cloud machine at
   1 or 10 million vectors (data/scale/results), and live on the 5,183 SciFact abstracts on this machine. */

// Chart series: a validated categorical palette (light and dark steps in globals.css), in fixed order.
const SERIES = ["var(--primary)", "var(--orange)", "var(--success)", "var(--warning)"];
const pct = (x: number | null | undefined) => (x == null ? "–" : `${(x * 100).toFixed(1)}%`);
const ms = (x: number | null | undefined) => (x == null ? "–" : x < 10 ? `${x.toFixed(2)} ms` : `${Math.round(x)} ms`);
const mem = (r: { memory_kb?: number; memory_mb?: number }) =>
  r.memory_mb != null ? `${r.memory_mb.toLocaleString()} MB` : r.memory_kb != null ? `${r.memory_kb.toLocaleString()} KB` : "–";

function useMeasured() {
  const [m, setM] = useState<Measured | null>(null);
  useEffect(() => { api.measured().then(setM).catch(() => setM({})); }, []);
  return m;
}

function MeasuredNote({ m }: { m?: { n: number; engine: string; machine: { instance_type: string; cpus: number } } }) {
  if (!m) return <div className="tiny muted">No cloud run copied into data/scale/results yet: the live run below still works.</div>;
  return (
    <div className="tiny muted">
      Measured on {m.machine.instance_type} ({m.machine.cpus} vCPU) · {m.n.toLocaleString()} vectors · {m.engine}. The vectors
      beyond the first 5,183 are synthetic blends of real SciFact abstracts, which makes neighbours closer together than
      in most real text: read the shape of the curves, not the absolute recall.
    </div>
  );
}

/* ---------------------------------------------------------------- a small line chart: one y axis, hover tooltips */

type Pt = { x: number; y: number; tip: string; mark?: string };
type Series = { label: string; points: Pt[] };

function LineChart({ series, xLabel, yLabel, highlight, logX }: {
  series: Series[]; xLabel: string; yLabel: string; highlight?: Pt | null; logX?: boolean;
}) {
  const W = 360, H = 200, L = 40, R = 14, T = 22, B = 30;
  const all = series.flatMap((s) => s.points).concat(highlight ? [highlight] : []);
  if (!all.length) return <div className="muted tiny">Nothing measured yet.</div>;
  const fx = (v: number) => (logX ? Math.log10(Math.max(v, 1e-3)) : v);
  const xs = all.map((p) => fx(p.x));
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  if (x1 - x0 < 1e-6) { const pad = Math.abs(x0) * 0.5 || 1; x0 -= pad; x1 += pad; } // one point: centre it
  const ys = all.map((p) => p.y);
  const y0 = Math.max(0, Math.floor(Math.min(...ys) * 10) / 10), y1 = 1;
  const sx = (v: number) => L + ((fx(v) - x0) / (x1 - x0 || 1)) * (W - L - R);
  const sy = (v: number) => T + (1 - (v - y0) / (y1 - y0 || 1)) * (H - T - B);
  const ticks = [y0, (y0 + y1) / 2, y1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={`${yLabel} against ${xLabel}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - R} y1={sy(t)} y2={sy(t)} className="grid" />
          <text x={L - 6} y={sy(t) + 4} textAnchor="end" className="axis">{Math.round(t * 100)}%</text>
        </g>
      ))}
      <text x={L} y={H - 6} className="axis">{xLabel}{logX ? " (log scale)" : ""} →</text>
      <text x={L - 34} y={12} className="axis">{yLabel} ↑</text>
      {series.map((s, i) => {
        const pts = [...s.points].sort((a, b) => a.x - b.x);
        const last = pts[pts.length - 1];
        return (
          <g key={s.label}>
            <polyline fill="none" stroke={SERIES[i % 4]} strokeWidth={2} points={pts.map((p) => `${sx(p.x)},${sy(p.y)}`).join(" ")} />
            {pts.map((p, j) => (
              <g key={j}>
                <circle cx={sx(p.x)} cy={sy(p.y)} r={4} fill={SERIES[i % 4]} stroke="var(--card)" strokeWidth={2} />
                <circle cx={sx(p.x)} cy={sy(p.y)} r={10} fill="transparent"><title>{`${s.label}\n${p.tip}`}</title></circle>
                {p.mark && <text x={sx(p.x)} y={sy(p.y) + 16} textAnchor="middle" className="axis">{p.mark}</text>}
              </g>
            ))}
            {series.length === 1 && last && <text x={sx(last.x)} y={sy(last.y) + 20} textAnchor="middle" className="label">{s.label}</text>}
          </g>
        );
      })}
      {highlight && (
        <g>
          <circle cx={sx(highlight.x)} cy={sy(highlight.y)} r={7} fill="none" stroke="var(--foreground)" strokeWidth={2} />
          <circle cx={sx(highlight.x)} cy={sy(highlight.y)} r={12} fill="transparent"><title>{highlight.tip}</title></circle>
        </g>
      )}
    </svg>
  );
}

function Legend({ labels }: { labels: string[] }) {
  if (labels.length < 2) return null;
  return (
    <div className="row wrap tiny" style={{ gap: 10 }}>
      {labels.map((l, i) => (
        <span key={l} className="row" style={{ gap: 4 }}><span className="swatch" style={{ background: SERIES[i % 4] }} />{l}</span>
      ))}
    </div>
  );
}

/* ---------------------------------------------------------------- HNSW tuning */

export function HnswPanel() {
  const m = useMeasured();
  const [p, setP] = useState({ m: 16, ef_construction: 64, ef_search: 40 });
  const [live, setLive] = useState<LiveHnsw[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async (q = p) => {
    setBusy(true); setErr(null);
    try { const r = await api.liveHnsw(q); setLive((xs) => [...xs.filter((x) => !(x.m === r.m && x.ef_construction === r.ef_construction && x.ef_search === r.ef_search)), r]); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  useEffect(() => { run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const h = m?.hnsw;
  const measured: Series[] = (h?.builds || []).map((b) => ({
    label: `m ${b.m}, efc ${b.ef_construction}`,
    points: b.sweep.map((s) => ({ x: s.p50_ms, y: s.recall,
      mark: b.m === p.m && b.ef_construction === p.ef_construction && (s.ef_search === 10 || s.ef_search === 320) ? `ef ${s.ef_search}` : undefined,
      tip: `ef_search ${s.ef_search}: recall ${pct(s.recall)}, p50 ${ms(s.p50_ms)}, p95 ${ms(s.p95_ms)}\nbuild ${b.build_s} s, index ${b.index_mb} MB` })),
  }));
  const near = h?.builds.find((b) => b.m === p.m && b.ef_construction === p.ef_construction)?.sweep.find((s) => s.ef_search === p.ef_search);
  const groups = useMemo(() => {
    const g = new Map<string, LiveHnsw[]>();
    for (const r of live) { const k = `m ${r.m}, efc ${r.ef_construction}`; g.set(k, [...(g.get(k) || []), r]); }
    return [...g.entries()].map(([label, rs]) => ({ label, points: rs.map((r) => ({ x: r.p50_ms, y: r.recall,
      tip: `ef_search ${r.ef_search}: recall ${pct(r.recall)}, nDCG ${r.ndcg.toFixed(3)}, p50 ${ms(r.p50_ms)}` })) }));
  }, [live]);
  const cur = live.find((x) => x.m === p.m && x.ef_construction === p.ef_construction && x.ef_search === p.ef_search);
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <div className="row wrap" style={{ gap: 14 }}>
        <label className="small col">m (links per node)
          <select value={p.m} onChange={(e) => setP({ ...p, m: +e.target.value, ef_construction: Math.max(p.ef_construction, 2 * +e.target.value) })}>
            {[4, 8, 16, 32].map((v) => <option key={v}>{v}</option>)}</select></label>
        <label className="small col">ef_construction
          <select value={p.ef_construction} onChange={(e) => setP({ ...p, ef_construction: +e.target.value })}>
            {[16, 32, 64, 128, 200].filter((v) => v >= 2 * p.m).map((v) => <option key={v}>{v}</option>)}</select></label>
        <label className="small col grow">ef_search: {p.ef_search}
          <input type="range" min={10} max={320} step={10} value={p.ef_search} onChange={(e) => setP({ ...p, ef_search: +e.target.value })} /></label>
        <button className="btn primary" disabled={busy} onClick={() => run()}>{busy ? "Running…" : "Run live"}</button>
      </div>
      {err && <div className="error">{err}</div>}
      <div className="col" style={{ gap: 14 }}>
        <div className="col" style={{ gap: 4 }}>
          <b className="small">Measured: {h ? `${(h.n / 1e6).toFixed(0)} million vectors, pgvector` : "cloud run"}</b>
          <LineChart series={measured} xLabel="p50 latency per query" yLabel="recall@10" logX
            highlight={near ? { x: near.p50_ms, y: near.recall, tip: `your setting: recall ${pct(near.recall)}, p50 ${ms(near.p50_ms)}` } : null} />
          <Legend labels={measured.map((s) => s.label)} />
          {!near && h && <div className="tiny faint">Your setting isn&apos;t one of the measured points; the live run is.</div>}
        </div>
        <div className="col" style={{ gap: 4 }}>
          <b className="small">Live: 5,183 SciFact abstracts, pgvector here</b>
          <LineChart series={groups} xLabel="p50 latency per query" yLabel="recall@10"
            highlight={cur ? { x: cur.p50_ms, y: cur.recall, tip: "current setting" } : null} />
          <Legend labels={groups.map((s) => s.label)} />
        </div>
      </div>
      {cur && (
        <div className="row wrap small" style={{ gap: 6 }}>
          <span className="pill">recall@10 {pct(cur.recall)}</span>
          <span className="pill">nDCG@10 vs human labels {cur.ndcg.toFixed(3)}</span>
          <span className="pill">p50 {ms(cur.p50_ms)} · p95 {ms(cur.p95_ms)}</span>
          <span className="pill">{cur.reused_index ? "index reused" : `built in ${cur.build_ms} ms`} · {cur.index_kb.toLocaleString()} KB</span>
        </div>
      )}
      <MeasuredNote m={h} />
      {h && (
        <details><summary className="tiny muted">Measured table</summary>
          <table className="tbl tiny"><thead><tr><th>m</th><th>ef_construction</th><th>build</th><th>index</th>
            {h.builds[0].sweep.map((s) => <th key={s.ef_search}>ef {s.ef_search}</th>)}</tr></thead>
            <tbody>{h.builds.map((b) => (
              <tr key={`${b.m}-${b.ef_construction}`}><td>{b.m}</td><td>{b.ef_construction}</td><td>{b.build_s} s</td><td>{b.index_mb} MB</td>
                {b.sweep.map((s) => <td key={s.ef_search}>{pct(s.recall)} · {ms(s.p50_ms)}</td>)}</tr>))}
            </tbody></table>
          <div className="tiny muted">Exact scan of the {h.n.toLocaleString()} vectors: p50 {ms(h.exact_scan.p50_ms)}.</div>
        </details>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- index families */

export function IndexesPanel() {
  const m = useMeasured();
  const [live, setLive] = useState<{ nprobe: number; indexes: IndexRow[] } | null>(null);
  const [nprobe, setNprobe] = useState(8);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { setLive(await api.liveIndexes(nprobe)); } finally { setBusy(false); } };
  useEffect(() => { run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const f = m?.faiss;
  const best = (r: IndexRow) => r.sweep?.find((s) => s.recall >= 0.9) || r.sweep?.[r.sweep.length - 1];
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <b className="small">Measured: {f ? `${(f.n / 1e6).toFixed(0)} million vectors, ${f.engine}` : "cloud run"}</b>
      {f ? (
        <table className="tbl small"><thead><tr><th>Index</th><th>Memory</th><th>Build</th><th>Setting for ≥ 90% recall (or the best)</th><th>Recall@10</th><th>p50</th></tr></thead>
          <tbody>{f.indexes.map((r) => { const b = best(r); return (
            <tr key={r.index} title={r.note}><td>{r.index}</td><td>{mem(r)}</td><td>{r.build_s} s</td>
              <td>{b ? `${r.param_name} ${b.param}` : "–"}</td><td>{pct(b?.recall)}</td><td>{ms(b?.p50_ms)}</td></tr>); })}
            <tr className="faint"><td>Raw float32 vectors</td><td>{f.raw_mb} MB</td><td colSpan={4}></td></tr>
          </tbody></table>
      ) : <MeasuredNote />}
      {f && <MeasuredNote m={f} />}
      <div className="row" style={{ gap: 10 }}>
        <b className="small grow">Live: 5,183 SciFact abstracts, faiss here</b>
        <label className="small row">nprobe <select value={nprobe} onChange={(e) => setNprobe(+e.target.value)}>
          {[1, 2, 4, 8, 16, 32, 64].map((v) => <option key={v}>{v}</option>)}</select></label>
        <button className="btn" disabled={busy} onClick={run}>{busy ? "Running…" : "Run live"}</button>
      </div>
      {live && (
        <table className="tbl small"><thead><tr><th>Index</th><th>Family</th><th>Memory</th><th>Build</th><th>Recall@10</th><th>nDCG@10</th><th>p50</th></tr></thead>
          <tbody>{live.indexes.map((r) => (
            <tr key={r.index} title={r.note}><td>{r.index}</td><td>{r.family}</td><td>{mem(r)}</td><td>{r.build_ms} ms</td>
              <td>{pct(r.recall)}</td><td>{r.ndcg?.toFixed(3)}</td><td>{ms(r.p50_ms)}</td></tr>))}</tbody></table>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- quantization */

function QuantTable({ rows, unit }: { rows: QuantRow[]; unit: string }) {
  const top = Math.max(...rows.map((r) => r.bytes_per_vector));
  return (
    <table className="tbl small"><thead><tr><th>Stored as</th><th>Memory ({unit})</th><th>Recall@10</th><th>Rescored</th><th>p50</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.type}><td>{r.type}</td>
          <td><div className="row" style={{ gap: 6 }}><div className="membar" style={{ width: `${(r.bytes_per_vector / top) * 120}px` }}
            title={`${r.bytes_per_vector} bytes per vector`} /><span>{mem(r)}</span></div></td>
          <td>{pct(r.recall)}</td>
          <td>{r.rescored ? `${pct(r.rescored.recall)} (top ${r.rescored.candidates})` : "–"}</td>
          <td>{ms(r.p50_ms)}{r.rescored ? ` → ${ms(r.rescored.p50_ms)}` : ""}</td></tr>))}</tbody></table>
  );
}

export function QuantPanel() {
  const m = useMeasured();
  const [live, setLive] = useState<QuantRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { setLive((await api.liveQuant()).types); } finally { setBusy(false); } };
  useEffect(() => { run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <b className="small">Measured: {m?.quant ? `${(m.quant.n / 1e6).toFixed(0)} million vectors` : "cloud run"}</b>
      {m?.quant ? <QuantTable rows={m.quant.types} unit="1M vectors" /> : <MeasuredNote />}
      {m?.quant && <MeasuredNote m={m.quant} />}
      <div className="row"><b className="small grow">Live: 5,183 SciFact abstracts</b>
        <button className="btn" disabled={busy} onClick={run}>{busy ? "Running…" : "Run live"}</button></div>
      {live && <QuantTable rows={live} unit="5,183 vectors" />}
      <div className="tiny muted">Each type is scanned in full, so only the storage differs. Rescored: the top candidates by the
        compressed copy, re-ranked with the float32 vectors.</div>
    </div>
  );
}

/* ---------------------------------------------------------------- sharding */

export function ShardsPanel() {
  const m = useMeasured();
  const [live, setLive] = useState<LiveShards | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { setLive(await api.liveShards()); } finally { setBusy(false); } };
  useEffect(() => { run(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const s = m?.shard;
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <b className="small">Measured: {s ? `${(s.n / 1e6).toFixed(0)} million vectors, ${s.engine}` : "cloud run"}</b>
      {s?.one && s?.four ? (
        <table className="tbl small"><thead><tr><th>ef_search</th><th>One shard: recall · p50 · p95</th><th>Four shards: recall · p50 · p95</th>
          <th>Slowest shard p50</th><th>Fan-out + merge p50</th></tr></thead>
          <tbody>{s.four.sweep.map((f, i) => { const o = s.one!.sweep[i]; return (
            <tr key={f.ef_search}><td>{f.ef_search}</td><td>{pct(o?.recall)} · {ms(o?.p50_ms)} · {ms(o?.p95_ms)}</td>
              <td>{pct(f.recall)} · {ms(f.p50_ms)} · {ms(f.p95_ms)}</td><td>{ms(f.slowest_shard.p50_ms)}</td><td>{ms(f.fanout_overhead.p50_ms)}</td></tr>); })}
          </tbody></table>
      ) : <div className="tiny muted">{s?.one ? "The four-shard run hasn't finished." : "No cloud run copied in yet."}</div>}
      {s?.one && s?.four && (
        <div className="tiny muted">Build: one index of {(s.n / 1e6).toFixed(0)}M took {s.one.build_s} s ({s.one.index_mb?.toLocaleString()} MB);
          four of 2.5M built side by side in {s.four.build_s} s. Each shard had 4 of the 16 vCPUs.</div>)}
      {s && <MeasuredNote m={s} />}
      <div className="row"><b className="small grow">Live: four shards of SciFact, searched at once</b>
        <button className="btn" disabled={busy} onClick={run}>{busy ? "Running…" : "Run live"}</button></div>
      {live && (
        <div className="row wrap small" style={{ gap: 6 }}>
          <span className="pill">one table: p50 {ms(live.one.p50_ms)}, recall {pct(live.one.recall)}</span>
          <span className="pill">four shards: p50 {ms(live.four.p50_ms)}, recall {pct(live.four.recall)}</span>
          <span className="pill">slowest shard p50 {ms(live.four.slowest_shard?.p50_ms)}</span>
          <span className="pill">fan-out + merge p50 {ms(live.four.fanout_overhead?.p50_ms)}</span>
        </div>
      )}
      <div className="tiny muted">At 5,183 vectors one table is already fast and exact, so the fan-out is pure overhead here. At 10
        million, four shards find far more of the true top 10 at the same ef_search, for about 1 ms more per query.</div>
    </div>
  );
}

/* ---------------------------------------------------------------- load test */

export function LoadTestPanel() {
  const [mode, setMode] = useState("retrieval");
  const [runs, setRuns] = useState<LoadResult[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const start = async (users: number) => {
    setErr(null);
    try {
      const j = await api.loadtest({ users, seconds: 15, mode });
      setJob(j);
      const r = await waitJob<LoadResult>(j, setJob);
      setRuns((xs) => [...xs, r]);
    } catch (e) { setErr((e as Error).message); } finally { setJob(null); }
  };
  const p = job?.progress as { done?: number; errors?: number; elapsed?: number } | undefined;
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <div className="row wrap" style={{ gap: 10 }}>
        <select value={mode} onChange={(e) => setMode(e.target.value)} style={{ width: "auto" }}>
          <option value="retrieval">Search only (free)</option>
          <option value="answers">Full answers with Claude Haiku (≤ 60 calls, a few cents)</option>
        </select>
        {[1, 10, 50].map((u) => <button key={u} className="btn" disabled={!!job} onClick={() => start(u)}>{u} user{u > 1 ? "s" : ""}</button>)}
        {job && <span className="small row"><span className="spinner" /> {p?.elapsed ?? 0}s · {p?.done ?? 0} done · {p?.errors ?? 0} errors</span>}
      </div>
      {err && <div className="error">{err}</div>}
      {runs.length > 0 && (
        <table className="tbl small"><thead><tr><th>Users</th><th>Mode</th><th>Requests</th><th>Throughput</th><th>p50</th><th>p95</th><th>Max</th><th>Errors</th><th>Cost / min</th></tr></thead>
          <tbody>{runs.map((r, i) => (
            <tr key={i}><td>{r.users}</td><td>{r.mode}</td><td>{r.requests}{r.capped ? " (capped)" : ""}</td><td>{r.throughput_per_s}/s</td>
              <td>{ms(r.p50_ms)}</td><td>{ms(r.p95_ms)}</td><td>{ms(r.max_ms)}</td>
              <td className={r.errors ? "bad" : ""} title={r.error_samples.join("\n")}>{r.errors}</td>
              <td>{r.mode === "answers" ? fmtUsd(r.cost_per_minute_usd) : "$0"}</td></tr>))}</tbody></table>
      )}
      <div className="tiny muted">Each simulated user asks golden-set questions back to back for 15 seconds as the employee persona.</div>
    </div>
  );
}

/* ---------------------------------------------------------------- blue-green */

const EMBED_MODELS = ["qwen3-embedding:0.6b", "nomic-embed-text", "bge-m3"];

export function BlueGreenPanel() {
  const [alias, setAlias] = useState<Alias | null>(null);
  const [target, setTarget] = useState("nomic-embed-text");
  const [res, setRes] = useState<SwitchResult | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => api.alias().then((a) => { setAlias(a); setTarget(EMBED_MODELS.find((m) => m !== a.embed_model) || ""); });
  useEffect(() => { load().catch((e) => setErr((e as Error).message)); }, []);
  const go = async () => {
    setErr(null); setRes(null);
    try { const j = await api.bluegreen(target); setJob(j); setRes(await waitJob<SwitchResult>(j, setJob)); await load(); }
    catch (e) { setErr((e as Error).message); } finally { setJob(null); }
  };
  const p = job?.progress as { step?: string; detail?: string } | undefined;
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      {alias && (
        <div className="small">Live alias → <span className="pill good">{alias.embed_model}</span>{" "}
          <span className="tiny muted">since {new Date(alias.switched_at).toLocaleString()}</span></div>
      )}
      <div className="row wrap" style={{ gap: 10 }}>
        <span className="small">Switch to</span>
        <select value={target} onChange={(e) => setTarget(e.target.value)} style={{ width: "auto" }}>
          {EMBED_MODELS.filter((m) => m !== alias?.embed_model).map((m) => <option key={m}>{m}</option>)}</select>
        <button className="btn primary" disabled={!!job || !target} onClick={go}>{job ? "Working…" : "Build, gate and switch"}</button>
        {job && <span className="small row"><span className="spinner" /> {p?.step} {p?.detail}</span>}
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="col" style={{ gap: 6 }}>
          <table className="tbl small"><thead><tr><th></th><th>Embedding model</th><th>Recall@5</th><th>MRR</th></tr></thead>
            <tbody>
              <tr><td>Blue (live)</td><td>{res.gate.blue.model}</td><td>{pct(res.gate.blue.recall)}</td><td>{res.gate.blue.mrr.toFixed(3)}</td></tr>
              <tr><td>Green (new)</td><td>{res.gate.green.model}</td><td>{pct(res.gate.green.recall)}</td><td>{res.gate.green.mrr.toFixed(3)}</td></tr>
            </tbody></table>
          <div className={`pill ${res.gate.passed ? "good" : "bad"}`}>Eval gate {res.gate.passed ? "passed" : "failed"}: {res.gate.rule}</div>
          <ol className="small" style={{ margin: 0 }}>{res.steps.map((s, i) => <li key={i}><b>{s.step}</b>: {s.detail}</li>)}</ol>
          {res.traffic && (
            <div className={`pill ${res.traffic.errors ? "bad" : "good"}`}>{res.traffic.served} requests during the switch:
              {" "}{res.traffic.on_blue} on blue, {res.traffic.on_green} on green, {res.traffic.errors} errors</div>)}
          {!res.switched && <div className="small muted">The alias stays on {res.alias.embed_model}: a model that loses recall doesn&apos;t ship.</div>}
        </div>
      )}
      {alias && alias.history.length > 0 && (
        <details><summary className="tiny muted">Switch history ({alias.history.length})</summary>
          <ul className="tiny">{alias.history.map((h, i) => <li key={i}>{new Date(h.at).toLocaleString()}: {h.from} → {h.to}</li>)}</ul></details>
      )}
      <div className="tiny muted">Then ask the question above: it runs with the index alias set to live, so it uses whichever index the alias points at.</div>
    </div>
  );
}

/* ---------------------------------------------------------------- model routing batch */

export function RoutingPanel() {
  const [res, setRes] = useState<Record<string, RoutingBatch>>({});
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (on: boolean) => {
    setErr(null);
    try { const j = await api.routingBatch(on); setJob(j); const r = await waitJob<RoutingBatch>(j, setJob); setRes((x) => ({ ...x, [r.routing]: r })); }
    catch (e) { setErr((e as Error).message); } finally { setJob(null); }
  };
  const off = res.off, on = res.on;
  const p = job?.progress as { done?: number; total?: number } | undefined;
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <b className="small grow">Six mixed questions (three easy, three hard)</b>
        <button className="btn" disabled={!!job} onClick={() => run(false)}>Run with routing off</button>
        <button className="btn" disabled={!!job} onClick={() => run(true)}>Run with routing on</button>
        {job && <span className="small row"><span className="spinner" /> {p?.done ?? 0}/{p?.total ?? 6}</span>}
      </div>
      {err && <div className="error">{err}</div>}
      {(off || on) && (
        <table className="tbl small"><thead><tr><th>Question</th><th>Routing off</th><th>Routing on</th></tr></thead>
          <tbody>{(on || off)!.rows.map((r, i) => (
            <tr key={i}><td>{r.question}</td>
              <td>{off ? `${off.rows[i].model} · ${fmtUsd(off.rows[i].cost_usd)}` : "–"}</td>
              <td title={on?.rows[i].reason || ""}>{on ? `${on.rows[i].label}: ${on.rows[i].model} · ${fmtUsd(on.rows[i].cost_usd)}` : "–"}</td></tr>))}
            <tr><td><b>Cost per 100 questions</b></td><td><b>{off ? fmtUsd(off.cost_per_100_usd) : "–"}</b></td>
              <td><b>{on ? fmtUsd(on.cost_per_100_usd) : "–"}</b></td></tr>
          </tbody></table>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- cost dashboard */

const STAGE_ORDER = ["generate", "route_model", "transform", "rerank", "grade", "self_check", "guard", "other"];

export function CostPanel() {
  const [b, setB] = useState<CostBoard | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = () => api.cost().then(setB).catch((e) => setErr((e as Error).message));
  useEffect(() => { load(); }, []);
  const sample = async (preset: string) => {
    setErr(null);
    try { const j = await api.costSample(preset); setJob(j); await waitJob(j, setJob); await load(); }
    catch (e) { setErr((e as Error).message); } finally { setJob(null); }
  };
  if (!b) return <div className="row muted small"><span className="spinner" /> Loading…</div>;
  const entries = Object.entries(b.presets);
  const stages = STAGE_ORDER.filter((s) => entries.some(([, p]) => (p.sample?.per_question[s]?.usd || 0) > 0));
  const top = Math.max(...entries.map(([, p]) => p.sample?.usd_per_question || 0), 1e-9);
  const p = job?.progress as { done?: number; total?: number } | undefined;
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      {err && <div className="error">{err}</div>}
      <div className="col" style={{ gap: 6 }}>
        <b className="small">Cost per question, by stage (a cache miss)</b>
        {entries.map(([id, pr]) => (
          <div key={id} className="row" style={{ gap: 8 }}>
            <span className="small" style={{ width: 90 }}>{pr.label}</span>
            {pr.sample ? (
              <div className="row stackbar" style={{ width: `${Math.max(4, (pr.sample.usd_per_question / top) * 100) * 3}px` }}>
                {stages.map((s, i) => { const v = pr.sample!.per_question[s]?.usd || 0; return v > 0 && (
                  <div key={s} style={{ flex: v, background: SERIES[i % 4] }} title={`${s}: ${fmtUsd(v)}`} />); })}
              </div>
            ) : <span className="tiny muted">not sampled</span>}
            <span className="small">{pr.sample ? fmtUsd(pr.sample.usd_per_question) : ""}</span>
            <button className="btn small ghost" disabled={!!job} onClick={() => sample(id)}
              title="Runs six golden questions with this preset's settings (cache off) to measure a miss">
              {job && (job.label || "").includes(id) ? `${p?.done ?? 0}/${p?.total ?? 6}` : pr.sample ? "Re-sample" : "Sample"}</button>
          </div>
        ))}
        {stages.length > 1 && <Legend labels={stages} />}
      </div>
      <table className="tbl small"><thead><tr><th>Preset</th><th>Questions / day</th><th>Repeats</th><th>Cache hit rate</th><th>Avg per question</th><th>Per day</th><th>Avg latency</th></tr></thead>
        <tbody>{entries.map(([id, pr]) => (
          <tr key={id}><td title={pr.summary}>{pr.label}</td><td>{pr.traffic.questions_per_day.toLocaleString()}</td><td>{pct(pr.traffic.repeat_share)}</td>
            <td>{pr.day ? pct(pr.day.hit_rate) : "–"}</td><td>{pr.day ? fmtUsd(pr.day.usd_per_question) : "–"}</td>
            <td><b>{pr.day ? `$${pr.day.usd_per_day.toLocaleString()}` : "–"}</b></td><td>{pr.day ? ms(pr.day.ms_avg) : "–"}</td></tr>))}</tbody></table>
      <div className="tiny muted">{b.assumptions}</div>
      <details><summary className="tiny muted">What each preset turns on</summary>
        <ul className="tiny">{entries.map(([id, pr]) => <li key={id}><b>{pr.label}</b>: {pr.summary}</li>)}</ul></details>
    </div>
  );
}

/* ---------------------------------------------------------------- run-column pills and the search waterfall */

export function ScalePills({ r }: { r: ControlResult }) {
  const s = r.scale;
  const c = r.cache;
  if (!s && !c) return null;
  const pc = s?.prompt_cache;
  return (
    <div className="row wrap tiny" style={{ gap: 6 }}>
      {c?.hit && c.similarity != null && c.similarity < 1 && (
        <span className="pill good" title={`matched “${c.matched_question}”`}>semantic hit · {c.similarity.toFixed(2)} ≥ {c.threshold}</span>)}
      {c && !c.hit && c.similarity != null && (
        <span className="pill" title={`nearest: “${c.nearest_question}”`}>nearest cached {c.similarity.toFixed(2)} &lt; {c.threshold}</span>)}
      {c?.hit && s?.answer_cache_saved_usd != null && <span className="pill good">saved {fmtUsd(s.answer_cache_saved_usd)} and a full run</span>}
      {s?.embed_cache && s.embed_cache.hits > 0 && <span className="pill good">embedding cache hit · {s.embed_cache.ms_saved} ms saved</span>}
      {s?.embed_cache && s.embed_cache.hits === 0 && <span className="pill">embedding cache miss</span>}
      {pc && (pc.cache_read_tokens || 0) > 0 && <span className="pill good">prompt cache read {pc.cache_read_tokens?.toLocaleString()} tokens · saved {fmtUsd(pc.cache_saved_usd || 0)}</span>}
      {pc && !pc.cache_read_tokens && (pc.cache_write_tokens || 0) > 0 && <span className="pill">prompt cache written {pc.cache_write_tokens?.toLocaleString()} tokens</span>}
      {pc && !pc.cache_read_tokens && !pc.cache_write_tokens && <span className="pill">prompt too short to cache</span>}
      {s?.routing && <span className={`pill ${s.routing.label === "easy" ? "good" : ""}`} title={s.routing.reason}>
        routed: {s.routing.label} → {s.routing.model}</span>}
      {s?.alias && <span className="pill">index alias → {s.alias.embed_model}</span>}
    </div>
  );
}

export function SearchWaterfall({ r }: { r: ControlResult }) {
  const sl = r.scale?.search_lists;
  if (!sl || !sl.lists.length) return null;
  const end = Math.max(...sl.lists.map((l) => l.start_ms + l.ms), 1);
  const queries = r.transform?.queries || [];
  return (
    <div className="col" style={{ gap: 3 }}>
      <b className="small">Search lists, {sl.mode === "parallel" ? "in parallel" : "in sequence"}: {ms(sl.wall_ms)} wall clock for {ms(sl.sum_ms)} of searching</b>
      {sl.lists.map((l, i) => (
        <Fragment key={i}>
          <div className="row tiny" style={{ gap: 6 }}>
            <span style={{ width: 170 }} className="muted" title={queries[l.query]}>{l.kind} · query {l.query + 1}</span>
            <div className="grow wf-track">
              <div className="wf-bar" style={{ marginLeft: `${(l.start_ms / end) * 100}%`, width: `${Math.max(1, (l.ms / end) * 100)}%`,
                background: l.kind === "keyword" ? SERIES[1] : SERIES[0] }} title={`${ms(l.ms)}, started at ${ms(l.start_ms)}`} />
            </div>
            <span style={{ width: 60 }}>{ms(l.ms)}</span>
          </div>
        </Fragment>
      ))}
    </div>
  );
}
