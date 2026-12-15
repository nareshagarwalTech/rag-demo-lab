"use client";
import { useState } from "react";
import { fmtMs, fmtUsd, shortModel } from "@/lib/api";
import { fmtKpi, KPI, KPIS, kpiLevel, type KpiKey } from "@/lib/kpis";
import type { AskResult } from "@/lib/types";

const GROUPS = ["Retrieval", "Context use", "Generation"] as const;

export function KpiTile({ k, v, sub }: { k: KpiKey; v: number | boolean | null | undefined; sub?: string }) {
  const def = KPI[k];
  const lvl = kpiLevel(def, v);
  return (
    <div className={`kpi kpi-${lvl}`} title={`${def.what}\n\nHow: ${def.how}\n\nIf low: ${def.decide}`}>
      <div className="v">{fmtKpi(def, v)}</div>
      <div className="l">{def.label}</div>
      {sub && <div className="tiny faint">{sub}</div>}
    </div>
  );
}

/** Values for one run, keyed like the KPI definitions. */
export function runKpis(r: AskResult): Partial<Record<KpiKey, number | boolean | null>> {
  const q = r.quality?.kpis;
  const gold = r.gold && !r.gold.unanswerable && !r.gold.no_evidence ? r.gold : null;
  const nGold = r.retrieved.filter((x) => x.gold).length;
  return {
    hit: gold ? gold.in_top_k : null,
    context_relevance: q?.context_relevance ?? null,
    precision: gold ? nGold / Math.max(1, r.retrieved.length) : null,
    top_score: q?.top_score ?? null,
    margin: q?.margin ?? null,
    utilization: q?.utilization ?? null,
    citation_coverage: q?.citation_coverage ?? null,
    groundedness: q?.groundedness ?? null,
    faithfulness: q?.faithfulness ?? null,
    answer_relevance: q?.refused ? null : (q?.answer_relevance ?? null),
    correctness: q?.correctness ?? null,
  };
}

export default function QualityCard({ r }: { r: AskResult }) {
  const [showClaims, setShowClaims] = useState(false);
  const q = r.quality;
  const v = runKpis(r);
  const gold = r.gold && !r.gold.unanswerable && !r.gold.no_evidence ? r.gold : null;
  const sub: Partial<Record<KpiKey, string>> = {
    hit: gold ? `rank ${gold.best_rank ?? "?"} of all chunks` : undefined,
    context_relevance: q.kpis.k != null ? `${q.kpis.relevant_chunks} relevant, ${q.kpis.partial_chunks} partial of ${q.kpis.k}` : undefined,
    groundedness: q.kpis.claims != null ? `${q.kpis.claims! - (q.kpis.unsupported || 0) - (q.kpis.contradicted || 0)} of ${q.kpis.claims} claims` : undefined,
    faithfulness: q.kpis.contradicted ? `${q.kpis.contradicted} contradicted` : undefined,
    utilization: q.kpis.noise_used ? `${q.kpis.noise_used} irrelevant chunk(s) used` : undefined,
  };
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row">
        <h4 className="grow">Quality scorecard</h4>
        {q.grader && <span className="tiny faint">graded by {shortModel(q.grader.model)} · {fmtMs(q.grader.ms)} · {fmtUsd(q.grader.cost_usd)}</span>}
      </div>
      {q.diagnosis && (
        <div className="col" style={{ gap: 4 }}>
          {q.diagnosis.map((d, i) => (
            <div key={i} className={`goldline ${d.level === "good" ? "good" : d.level === "bad" ? "bad" : "warnline"}`}>
              <b style={{ textTransform: "capitalize" }}>{d.stage === "all" ? "Verdict" : d.stage}:</b> {d.text}
            </div>
          ))}
        </div>
      )}
      {GROUPS.map((g) => {
        const defs = KPIS.filter((d) => d.group === g && (q.scored || !d.graded) && v[d.key] !== null);
        if (!defs.length) return null;
        return (
          <div key={g} className="col" style={{ gap: 4 }}>
            <div className="tiny muted" style={{ fontWeight: 600 }}>{g}</div>
            <div className="kpis">{defs.map((d) => <KpiTile key={d.key} k={d.key} v={v[d.key]} sub={sub[d.key]} />)}</div>
          </div>
        );
      })}
      {!q.scored && <div className="tiny faint">Turn on “Score quality” to add the graded KPIs (relevance, attention, groundedness, faithfulness, answer relevance, correctness).</div>}
      {q.claims && q.claims.length > 0 && (
        <div>
          <button className="btn small ghost" onClick={() => setShowClaims(!showClaims)}>
            {showClaims ? "Hide" : "Show"} the claim-by-claim check ({q.claims.length})
          </button>
          {showClaims && (
            <div className="col" style={{ gap: 3, marginTop: 6 }}>
              {q.claims.map((c, i) => (
                <div key={i} className="small row" style={{ alignItems: "flex-start" }}>
                  <span className={`pill ${c.status === "supported" ? "good" : c.status === "contradicted" ? "bad" : "warn"}`}>{c.status}</span>
                  <span className="grow">{c.claim}</span>
                  <span className="tiny faint">{c.passages.length ? `chunks ${c.passages.join(", ")}` : "no source"}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="tiny faint">Hover any number for what it means, how it&apos;s measured, and what to do when it&apos;s low.</div>
    </div>
  );
}

/** The scoring guide: every KPI, how it's measured, and the decision it drives. */
export function KpiGuide() {
  return (
    <details className="card card-pad">
      <summary><b>How quality is measured, and what each number tells you to do</b></summary>
      <div className="col" style={{ gap: 12, marginTop: 10 }}>
        <div className="small muted">
          A RAG answer can fail in three places, and each KPI points at one of them. <b>Retrieval</b>: did the right text come
          back? <b>Context use</b>: did the answer actually use it? <b>Generation</b>: is the answer true to its sources and to
          the question? Free KPIs come from the run itself; graded ones come from one extra Claude call that labels each chunk
          and each claim.
        </div>
        {GROUPS.map((g) => (
          <div key={g}>
            <h4 style={{ marginBottom: 4 }}>{g}</h4>
            <table className="t">
              <thead><tr><th style={{ width: 170 }}>KPI</th><th>What it says</th><th>How it&apos;s measured</th><th>When it&apos;s low</th><th className="num">Green at</th></tr></thead>
              <tbody>
                {KPIS.filter((k) => k.group === g).map((k) => (
                  <tr key={k.key}>
                    <td><b>{k.label}</b>{k.graded && <span className="pill" style={{ marginLeft: 6 }}>graded</span>}</td>
                    <td className="small">{k.what}</td>
                    <td className="small muted">{k.how}</td>
                    <td className="small">{k.decide}</td>
                    <td className="num small">{k.key === "hit" ? "found" : k.pct ? `≥ ${Math.round(k.good * 100)}%` : `≥ ${k.good}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        <div className="small">
          <b>Reading them together.</b> High groundedness with low correctness: the answer is true to what it saw, but it saw the
          wrong text, so fix retrieval. Low groundedness with relevant context: the model is adding facts, so fix the prompt or
          the model. Low attention with high relevance: the context was there but went unused, so send fewer, cleaner chunks.
          Cost and time are the price of each fix.
        </div>
      </div>
    </details>
  );
}
