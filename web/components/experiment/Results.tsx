"use client";
import { Fragment } from "react";
import { fmtMs, fmtUsd, shortModel } from "@/lib/api";
import type { Config, ExpConfig, Experiment } from "@/lib/types";
import { answerCell, failureLabel, retrievalCell } from "../EvalTab";
import Plot, { CFG_LETTERS, cfgColor, themedLayout } from "../Plot";
import { KPI, kpiLevel, type KpiKey } from "@/lib/kpis";
import { KpiGuide } from "../QualityCard";

const LABELS: Record<keyof Config, string> = {
  chunker: "chunker", chunk_chars: "size", chunk_overlap: "overlap", embed_model: "embeddings",
  top_k: "top-k", model: "model", effort: "effort",
};
const pct = (x?: number | null) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const nn = (x: number | null | undefined) => (x == null ? undefined : x);

function diffText(c: ExpConfig, base: ExpConfig) {
  const keys = (Object.keys(LABELS) as (keyof Config)[]).filter((k) => c.config[k] !== base.config[k]);
  if (!keys.length) return "same as A";
  return keys.map((k) => `${LABELS[k]} ${k === "model" ? shortModel(String(c.config[k])) : c.config[k]}`).join(", ");
}

function Tag({ i }: { i: number }) {
  return <span className={`slot-tag ${CFG_LETTERS[i]}`}>{CFG_LETTERS[i]}</span>;
}

export default function Results({ exp, theme }: { exp: Experiment; theme: string }) {
  const cs = exp.configs;
  const hasR = cs.some((c) => c.retrieval);
  const hasA = cs.some((c) => c.answers);
  if (!hasR && !hasA)
    return <div className="note">No results yet. Load the configs, then score retrieval (free) and, if you want, grade answers.</div>;

  // ---- leaderboard values and the best in each column
  const val = {
    recall: cs.map((c) => nn(c.retrieval?.summary.ALL?.recall)),
    mrr: cs.map((c) => nn(c.retrieval?.summary.ALL?.rr)),
    precision: cs.map((c) => nn(c.retrieval?.summary.ALL?.precision)),
    correct: cs.map((c) => nn(c.answers?.summary.ALL?.correct)),
    score: cs.map((c) => nn(c.answers?.summary.ALL?.score)),
    faithful: cs.map((c) => nn(c.answers?.summary.ALL?.faithful)),
    refusal: cs.map((c) => nn(c.answers?.summary.ALL?.refusal_ok)),
    context_relevance: cs.map((c) => nn(c.answers?.summary.ALL?.context_relevance)),
    utilization: cs.map((c) => nn(c.answers?.summary.ALL?.utilization)),
    groundedness: cs.map((c) => nn(c.answers?.summary.ALL?.groundedness)),
    faithfulness: cs.map((c) => nn(c.answers?.summary.ALL?.faithfulness)),
    answer_relevance: cs.map((c) => nn(c.answers?.summary.ALL?.answer_relevance)),
    cost: cs.map((c) => (c.answers ? c.answers.totals!.answer_cost_usd / Math.max(1, c.answers.rows.length) : undefined)),
    p50: cs.map((c) => c.answers?.totals?.p50_latency_ms),
  };
  const bestOf = (xs: (number | undefined)[], lower = false) => {
    const v = xs.filter((x): x is number => x != null);
    if (v.length < 2) return null;
    return lower ? Math.min(...v) : Math.max(...v);
  };
  const cell = (x: number | undefined, best: number | null, fmt: (x: number) => string, kpi?: KpiKey) => (
    <td className={`num ${best != null && x === best ? "best" : ""}`}
      title={kpi ? `${KPI[kpi].what}\nIf low: ${KPI[kpi].decide}` : undefined}>
      {x == null ? "–" : <span className={kpi ? `lvl-${kpiLevel(KPI[kpi], x)}` : ""}>{fmt(x)}</span>}
    </td>
  );

  // ---- what each config fixed or broke compared with A
  const insights = cs.slice(1).map((c, k) => {
    const i = k + 1, a = cs[0];
    const out: string[] = [];
    if (a.retrieval && c.retrieval) {
      const ar = new Map(a.retrieval.rows.map((r) => [r.id, r]));
      const fixed = c.retrieval.rows.filter((r) => r.hit && ar.get(r.id) && !ar.get(r.id)!.hit).map((r) => r.id);
      const broke = c.retrieval.rows.filter((r) => !r.hit && ar.get(r.id)?.hit).map((r) => r.id);
      const d = ((c.retrieval.summary.ALL.recall ?? 0) - (a.retrieval.summary.ALL.recall ?? 0)) * 100;
      out.push(`retrieval ${d >= 0 ? "+" : "−"}${Math.abs(Math.round(d))} pts recall` +
        (fixed.length ? `, finds ${fixed.length} more (${fixed.slice(0, 5).join(", ")}${fixed.length > 5 ? "…" : ""})` : "") +
        (broke.length ? `, loses ${broke.length} (${broke.slice(0, 5).join(", ")}${broke.length > 5 ? "…" : ""})` : ""));
    }
    if (a.answers && c.answers) {
      const d = ((c.answers.summary.ALL.score ?? 0) - (a.answers.summary.ALL.score ?? 0)) * 100;
      const ca = c.answers.totals!.answer_cost_usd, aa = a.answers.totals!.answer_cost_usd;
      out.push(`answers ${d >= 0 ? "+" : "−"}${Math.abs(Math.round(d))} pts correct at ${ca > aa ? "+" : "−"}${Math.abs(Math.round(((ca - aa) / (aa || 1)) * 100))}% cost`);
    }
    return { i, c, text: out.join("; ") };
  });

  const tags = Array.from(new Set(cs.flatMap((c) => Object.keys(c.retrieval?.summary || {})))).filter((t) => t !== "ALL").sort();
  const ids = Array.from(new Set(cs.flatMap((c) => [...(c.retrieval?.rows || []).map((r) => r.id), ...(c.answers?.rows || []).map((r) => r.id)])));
  const qtext = new Map(cs.flatMap((c) => [...(c.retrieval?.rows || []), ...(c.answers?.rows || [])].map((r) => [r.id, r.question] as const)));
  const stale = cs.filter((c) => c.retrieval?.stale || c.answers?.stale);

  return (
    <div className="col" style={{ gap: 16 }}>
      {stale.length > 0 && (
        <div className="note">
          {stale.map((c) => c.name).join(", ")}: these results were run with different settings, documents or golden set than the
          experiment has now. Run again to refresh them.
        </div>
      )}

      <div className="scroll-x">
        <table className="t">
          <thead>
            <tr>
              <th>Config</th><th>Differs from A</th>
              {hasR && <><th className="num">Chunks</th><th className="num">Recall@k</th><th className="num">MRR</th><th className="num">Evidence precision</th></>}
              {hasA && <><th className="num">Correct</th><th className="num">Context relevance</th><th className="num">Attention</th>
                <th className="num">Grounded</th><th className="num">Faithful</th><th className="num">Answer relevance</th>
                <th className="num">Refusal errors</th><th className="num">$ / question</th><th className="num">p50 time</th></>}
            </tr>
          </thead>
          <tbody>
            {cs.map((c, i) => (
              <tr key={c.name}>
                <td><div className="row"><Tag i={i} /><b>{c.name}</b></div></td>
                <td className="small muted">{i === 0 ? "baseline" : diffText(c, cs[0])}</td>
                {hasR && <>
                  <td className="num">{c.retrieval?.chunks ?? c.index.chunks}</td>
                  {cell(val.recall[i], bestOf(val.recall), pct)}
                  {cell(val.mrr[i], bestOf(val.mrr), (x) => x.toFixed(2))}
                  {cell(val.precision[i], bestOf(val.precision), pct, "precision")}
                </>}
                {hasA && <>
                  {cell(val.score[i], bestOf(val.score), pct, "correctness")}
                  {cell(val.context_relevance[i], bestOf(val.context_relevance), pct, "context_relevance")}
                  {cell(val.utilization[i], bestOf(val.utilization), pct, "utilization")}
                  {cell(val.groundedness[i], bestOf(val.groundedness), pct, "groundedness")}
                  {cell(val.faithfulness[i], bestOf(val.faithfulness), pct, "faithfulness")}
                  {cell(val.answer_relevance[i], bestOf(val.answer_relevance), pct, "answer_relevance")}
                  {(() => {
                    const rows = c.answers?.rows || [];
                    const wrongRefusal = rows.filter((r) => r.answerable && r.refused).length;
                    const invented = rows.filter((r) => !r.answerable && !r.refused).length;
                    const errs = rows.length ? wrongRefusal + invented : undefined;
                    const all = cs.map((x) => (x.answers ? x.answers.rows.filter((r) => !r.refusal_ok).length : undefined));
                    return (
                      <td className={`num ${errs != null && errs === bestOf(all, true) ? "best" : ""}`}
                        title={`Said “don't know” to ${wrongRefusal} answerable question(s); answered ${invented} question(s) the documents don't cover.`}>
                        {errs == null ? "–" : <span className={errs ? "lvl-warn" : "lvl-good"}>{errs}</span>}
                      </td>
                    );
                  })()}
                  {cell(val.cost[i], bestOf(val.cost, true), fmtUsd)}
                  {cell(val.p50[i], bestOf(val.p50, true), fmtMs)}
                </>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="tiny faint">
        Recall@k: share of the evidence found in each config&apos;s top k. MRR: how high the first right chunk ranks (1.0 = always first).
        Correct: graded against the expected answer (partial counts half). The graded KPIs are averages over the questions they
        apply to; colours follow the thresholds in the guide below, and a bold green value is the best in its column.
      </div>

      {insights.some((x) => x.text) && (
        <div className="col" style={{ gap: 6 }}>
          <h3>What each change did, compared with A</h3>
          {insights.map(({ i, c, text }) => text && (
            <div key={c.name} className="insight" style={{ borderLeftColor: `var(--${"abcd"[i]})` }}>
              <b>{c.name}</b> <span className="muted">({diffText(c, cs[0])})</span>: {text}.
            </div>
          ))}
        </div>
      )}

      <div className="grid2" style={{ alignItems: "start" }}>
        {hasR && (
          <Plot
            key={`r-${theme}-${exp.id}`}
            data={cs.map((c, i) => ({
              type: "bar", name: `${CFG_LETTERS[i]} · ${c.name}`, x: [...tags, "ALL"],
              y: [...tags, "ALL"].map((t) => c.retrieval?.summary[t]?.recall ?? null), marker: { color: cfgColor(i) },
            }))}
            layout={themedLayout({ height: 290, barmode: "group", title: { text: "Retrieval recall by question type", font: { size: 13 } },
              yaxis: { range: [0, 1.05], tickformat: ".0%" } })}
            config={{ displayModeBar: false, responsive: true }} style={{ width: "100%" }}
          />
        )}
        {hasA ? (
          <Plot
            key={`a-${theme}-${exp.id}`}
            data={cs.map((c, i) => c.answers && ({
              type: "scatter", mode: "text+markers", name: c.name,
              x: [val.cost[i]], y: [val.score[i]], text: [CFG_LETTERS[i]], textposition: "top center",
              hovertext: [`${c.name}: ${pct(val.score[i])} correct, ${fmtUsd(val.cost[i] || 0)} per question`], hoverinfo: "text",
              marker: { size: 16, color: cfgColor(i) },
            })).filter(Boolean)}
            layout={themedLayout({ height: 290, title: { text: "Answer quality vs cost", font: { size: 13 } },
              xaxis: { title: { text: "cost per question ($)" }, rangemode: "tozero" },
              yaxis: { title: { text: "correct" }, tickformat: ".0%", range: [0, 1.08] } })}
            config={{ displayModeBar: false, responsive: true }} style={{ width: "100%" }}
          />
        ) : hasR ? (
          <Plot
            key={`m-${theme}-${exp.id}`}
            data={[{ type: "bar", x: cs.map((c, i) => `${CFG_LETTERS[i]} · ${c.name}`), y: val.mrr,
              marker: { color: cs.map((_, i) => cfgColor(i)) } }]}
            layout={themedLayout({ height: 290, title: { text: "MRR: how high the right chunk ranks", font: { size: 13 } },
              yaxis: { range: [0, 1.05] }, showlegend: false })}
            config={{ displayModeBar: false, responsive: true }} style={{ width: "100%" }}
          />
        ) : null}
      </div>

      {hasA && (
        <Plot
          key={`k-${theme}-${exp.id}`}
          data={cs.map((c, i) => {
            const keys: (keyof typeof val)[] = ["recall", "context_relevance", "utilization", "groundedness", "faithfulness", "answer_relevance", "score"];
            return {
              type: "bar", name: `${CFG_LETTERS[i]} · ${c.name}`,
              x: ["Recall@k", "Context relevance", "Attention", "Groundedness", "Faithfulness", "Answer relevance", "Correctness"],
              y: keys.map((k) => (val[k][i] ?? null)), marker: { color: cfgColor(i) },
            };
          })}
          layout={themedLayout({ height: 300, barmode: "group", title: { text: "Quality profile: every KPI, every config (retrieval → context use → generation)", font: { size: 13 } },
            yaxis: { range: [0, 1.05], tickformat: ".0%" } })}
          config={{ displayModeBar: false, responsive: true }} style={{ width: "100%" }}
        />
      )}

      <KpiGuide />

      <details open>
        <summary>Every question, config by config</summary>
        <div className="scroll-x">
          <div className="qgrid" style={{
            gridTemplateColumns: `56px minmax(220px, 1fr) ${cs.map(() => (hasR ? "86px " : "") + (hasA ? "96px" : "")).join(" ")}`, marginTop: 8,
          }}>
            <b className="tiny muted">id</b><b className="tiny muted">question</b>
            {cs.map((c, i) => (
              <Fragment key={c.name}>
                {hasR && <b className="tiny" style={{ textAlign: "center", color: `var(--${"abcd"[i]})` }}>{CFG_LETTERS[i]} retrieval</b>}
                {hasA && <b className="tiny" style={{ textAlign: "center", color: `var(--${"abcd"[i]})` }}>{CFG_LETTERS[i]} answer</b>}
              </Fragment>
            ))}
            {ids.map((id) => (
              <Fragment key={id}>
                <span className="mono tiny">{id}</span>
                <span className="small ellipsis" title={qtext.get(id)}>{qtext.get(id)}</span>
                {cs.map((c) => {
                  const rr = c.retrieval?.rows.find((r) => r.id === id);
                  const ar = c.answers?.rows.find((r) => r.id === id);
                  return (
                    <Fragment key={c.name}>
                      {hasR && <div>{rr ? retrievalCell(rr) : <div className="qcell na" title="not scored for retrieval (no evidence quote, or unanswerable)">–</div>}</div>}
                      {hasA && (
                        <a href={ar?.phoenix_url} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}
                          title={ar ? `${failureLabel(ar) || "correct"}\n${ar.reason}${ar.diagnosis ? "\n\n" + ar.diagnosis.map((d) => `• ${d.stage}: ${d.text}`).join("\n") : ""}` : ""}>{answerCell(ar)}</a>
                      )}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </div>
        </div>
        <div className="tiny faint" style={{ marginTop: 6 }}>
          Retrieval: #n is the rank of the first chunk holding the evidence; “miss · N” means it fell outside the top k (best rank N).
          Answers: hover for the grader&apos;s reason and failure type, click to open the trace in Phoenix.
        </div>
      </details>
    </div>
  );
}
