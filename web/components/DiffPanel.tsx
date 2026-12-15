"use client";
import { fmtMs, fmtUsd } from "@/lib/api";
import type { AskResult, Config } from "@/lib/types";
import { fmtKpi, KPIS, kpiLevel } from "@/lib/kpis";
import { runKpis } from "./QualityCard";

const LABELS: Record<keyof Config, string> = {
  chunker: "Chunker",
  chunk_chars: "Chunk size",
  chunk_overlap: "Overlap",
  embed_model: "Embedding model",
  top_k: "Top-k",
  model: "Claude model",
  effort: "Effort",
};

function Delta({ a, b, better = "lower", fmt = (x: number) => String(x) }: { a: number; b: number; better?: "lower" | "higher"; fmt?: (x: number) => string }) {
  if (a === b) return <span className="muted">same</span>;
  const good = better === "lower" ? b < a : b > a;
  const pct = a ? Math.round(((b - a) / a) * 100) : 0;
  return (
    <span className={good ? "delta-up" : "delta-down"}>
      {b > a ? "+" : "−"}
      {fmt(Math.abs(b - a))}
      {a ? ` (${pct > 0 ? "+" : ""}${pct}%)` : ""}
    </span>
  );
}

export default function DiffPanel({ a, b }: { a: AskResult; b: AskResult }) {
  const changed = (Object.keys(LABELS) as (keyof Config)[]).filter((k) => a.config[k] !== b.config[k]);
  const key = (r: AskResult["retrieved"][number]) => `${r.doc}|${r.heading}|${r.text.slice(0, 80)}`;
  const aKeys = new Map(a.retrieved.map((r) => [key(r), r]));
  const bKeys = new Map(b.retrieved.map((r) => [key(r), r]));
  const entered = b.retrieved.filter((r) => !aKeys.has(key(r)));
  const left = a.retrieved.filter((r) => !bKeys.has(key(r)));
  const goldRank = (r: AskResult) => (r.gold && "best_rank" in r.gold ? r.gold.best_rank : null);
  const ga = goldRank(a), gb = goldRank(b);

  let verdict = "";
  if (ga != null && gb != null) {
    const inA = ga <= a.config.top_k, inB = gb <= b.config.top_k;
    if (!inA && inB)
      verdict = ga === gb
        ? `B fixes retrieval: the expected passage is still at rank ${gb}, but B's top ${b.config.top_k} now includes it, so it reaches Claude.`
        : `B fixes retrieval: the expected passage moves from rank ${ga} to ${gb} and now reaches Claude.`;
    else if (inA && !inB)
      verdict = ga === gb
        ? `B breaks retrieval: the expected passage is still at rank ${gb}, but B's top ${b.config.top_k} cuts it off.`
        : `B breaks retrieval: the expected passage drops from rank ${ga} to ${gb}, out of Claude's view.`;
    else if (gb < ga) verdict = `B ranks the expected passage higher (${ga} → ${gb}).`;
    else if (gb > ga) verdict = `B ranks the expected passage lower (${ga} → ${gb}).`;
    else verdict = `Same rank for the expected passage (${ga}) in both.`;
  }

  return (
    <div className="card card-pad col" style={{ gap: 12 }}>
      <div className="row wrap">
        <h2>What changed</h2>
        {changed.length ? (
          changed.map((k) => (
            <span key={k} className="pill b">
              {LABELS[k]}: {String(a.config[k])} → {String(b.config[k])}
            </span>
          ))
        ) : (
          <span className="pill">Same settings: differences are run-to-run variation</span>
        )}
      </div>
      {verdict && <div className={`goldline ${verdict.includes("fixes") || verdict.includes("higher") ? "good" : verdict.includes("breaks") || verdict.includes("lower") ? "bad" : "neutral"}`}>{verdict}</div>}

      <table className="t">
        <thead>
          <tr><th>Quality KPI</th><th className="num">A</th><th className="num">B</th><th className="num">B vs A</th></tr>
        </thead>
        <tbody>
          {KPIS.map((k) => {
            const va = runKpis(a)[k.key], vb = runKpis(b)[k.key];
            if (va == null && vb == null) return null;
            const na = typeof va === "boolean" ? (va ? 1 : 0) : va, nb = typeof vb === "boolean" ? (vb ? 1 : 0) : vb;
            const d = na != null && nb != null ? nb - na : null;
            return (
              <tr key={k.key} title={`${k.what}\nIf low: ${k.decide}`}>
                <td>{k.label}</td>
                <td className={`num lvl-${kpiLevel(k, va)}`}>{fmtKpi(k, va)}</td>
                <td className={`num lvl-${kpiLevel(k, vb)}`}>{fmtKpi(k, vb)}</td>
                <td className={`num ${d == null || Math.abs(d) < 0.005 ? "muted" : d > 0 ? "delta-up" : "delta-down"}`}>
                  {d == null ? "–" : Math.abs(d) < 0.005 ? "same" : `${d > 0 ? "+" : "−"}${k.pct ? `${Math.round(Math.abs(d) * 100)} pts` : Math.abs(d).toFixed(3)}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <table className="t">
        <thead>
          <tr><th>Measure</th><th className="num">A</th><th className="num">B</th><th className="num">B vs A</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>Expected passage rank</td>
            <td className="num">{ga ?? "–"}</td><td className="num">{gb ?? "–"}</td>
            <td className="num">{ga != null && gb != null ? <Delta a={ga} b={gb} /> : "–"}</td>
          </tr>
          <tr>
            <td>Top similarity score</td>
            <td className="num">{a.retrieved[0]?.score.toFixed(3)}</td><td className="num">{b.retrieved[0]?.score.toFixed(3)}</td>
            <td className="num"><Delta a={a.retrieved[0]?.score || 0} b={b.retrieved[0]?.score || 0} better="higher" fmt={(x) => x.toFixed(3)} /></td>
          </tr>
          <tr>
            <td>Prompt tokens</td>
            <td className="num">{a.usage.input_tokens.toLocaleString()}</td><td className="num">{b.usage.input_tokens.toLocaleString()}</td>
            <td className="num"><Delta a={a.usage.input_tokens} b={b.usage.input_tokens} fmt={(x) => x.toLocaleString()} /></td>
          </tr>
          <tr>
            <td>Cost</td>
            <td className="num">{fmtUsd(a.usage.cost_usd)}</td><td className="num">{fmtUsd(b.usage.cost_usd)}</td>
            <td className="num"><Delta a={a.usage.cost_usd} b={b.usage.cost_usd} fmt={fmtUsd} /></td>
          </tr>
          <tr>
            <td>Total time</td>
            <td className="num">{fmtMs(a.timings.total_ms)}</td><td className="num">{fmtMs(b.timings.total_ms)}</td>
            <td className="num"><Delta a={a.timings.total_ms} b={b.timings.total_ms} fmt={fmtMs} /></td>
          </tr>
          <tr>
            <td>Citations</td>
            <td className="num">{a.citations.length}</td><td className="num">{b.citations.length}</td>
            <td className="num"><Delta a={a.citations.length} b={b.citations.length} better="higher" /></td>
          </tr>
          <tr>
            <td>Said “don't know”</td>
            <td className="num">{a.refused ? "yes" : "no"}</td><td className="num">{b.refused ? "yes" : "no"}</td><td />
          </tr>
        </tbody>
      </table>

      <div className="grid2">
        <div className="col" style={{ gap: 4 }}>
          <h4>Only in B&apos;s top {b.config.top_k} ({entered.length})</h4>
          {entered.length ? entered.map((r) => (
            <div key={r.chunk_id} className="small ellipsis">
              <span className="pill b">#{r.rank}</span> {r.title} <span className="muted">› {r.heading}</span> {r.gold && <span className="pill good">expected</span>}
            </div>
          )) : <span className="small muted">none</span>}
        </div>
        <div className="col" style={{ gap: 4 }}>
          <h4>Only in A&apos;s top {a.config.top_k} ({left.length})</h4>
          {left.length ? left.map((r) => (
            <div key={r.chunk_id} className="small ellipsis">
              <span className="pill a">#{r.rank}</span> {r.title} <span className="muted">› {r.heading}</span> {r.gold && <span className="pill good">expected</span>}
            </div>
          )) : <span className="small muted">none</span>}
        </div>
      </div>
      <div className="tiny faint">
        Chunks are matched by document, section and text, since chunk ids differ between indexes. A single question shows what moved; the Evaluate tab shows whether it holds across all 30.
      </div>
    </div>
  );
}
