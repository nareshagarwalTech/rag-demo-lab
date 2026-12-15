"use client";
import { Fragment, useEffect, useState } from "react";
import { api, fmtMs, fmtUsd, indexKey, shortModel, waitJob } from "@/lib/api";
import type { AnswerRow, Config, EvalListItem, EvalResult, Job, Options, RetrievalRow, Slot } from "@/lib/types";
import Plot, { slotColor, themedLayout } from "./Plot";

type R = EvalResult<RetrievalRow>;
type A = EvalResult<AnswerRow>;
export type EvalState = {
  retrieval: Partial<Record<Slot, R>>;
  answers: Partial<Record<Slot, A>>;
};

type Props = {
  state: EvalState;
  setState: (fn: (s: EvalState) => EvalState) => void;
  configs: Record<Slot, Config>;
  compare: boolean;
  options: Options;
  theme: string;
  onIndexChange?: () => void;
};

const pct = (x: number | null | undefined) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const num = (x: number | null | undefined, d = 2) => (x == null ? "–" : x.toFixed(d));

function DeltaCell({ a, b, fmt = pct }: { a?: number | null; b?: number | null; fmt?: (x: number) => string }) {
  if (a == null || b == null) return <td className="num">–</td>;
  const d = b - a;
  if (Math.abs(d) < 0.0005) return <td className="num muted">0</td>;
  return <td className={`num ${d > 0 ? "delta-up" : "delta-down"}`}>{d > 0 ? "+" : "−"}{fmt(Math.abs(d))}</td>;
}

export function retrievalCell(r?: RetrievalRow) {
  if (!r) return <div className="qcell na">–</div>;
  if (r.hit) return <div className={`qcell ${r.first_rank === 1 ? "hit1" : "hit"}`} title={`expected passage at rank ${r.first_rank}`}>#{r.first_rank}</div>;
  if (r.recall > 0) return <div className="qcell partial" title={`${Math.round(r.recall * 100)}% of the evidence found; first at rank ${r.first_rank}`}>½ #{r.first_rank}</div>;
  return <div className="qcell miss" title={`not in the top k; best evidence chunk ranked ${r.best_rank}`}>miss · {r.best_rank ?? "?"}</div>;
}

export function failureLabel(r: AnswerRow) {
  if (!r.answerable) return r.refused ? "" : "answered an unanswerable question";
  if (r.verdict === "correct") return "";
  if (r.refused) return r.gold_in_top_k ? "refused although the passage was there" : "refused: passage not retrieved";
  if (r.gold_in_top_k === false) return "passage not retrieved";
  if (!r.faithful) return "unsupported claims";
  return "generation: passage retrieved but answer wrong";
}

export function answerCell(r?: AnswerRow) {
  if (!r) return <div className="qcell na">–</div>;
  const cls = r.verdict === "correct" ? "hit" : r.verdict === "partial" ? "partial" : "miss";
  return (
    <div className={`qcell ${cls}`} title={`${r.reason}${r.unsupported_claims.length ? "\nUnsupported: " + r.unsupported_claims.join("; ") : ""}`}>
      {r.verdict}{!r.faithful ? " ⚠" : ""}
    </div>
  );
}

function estimate(c: Config, judge: string, options: Options) {
  const price = (m: string) => options.models.find((x) => x.id === m) || { input_per_mtok: 0, output_per_mtok: 0 };
  const inTok = 400 + c.top_k * 800; // prompt grows with the number of chunks
  const a = price(c.model), j = price(judge);
  const answer = 30 * (inTok * a.input_per_mtok + 320 * a.output_per_mtok) / 1e6;
  const grade = 30 * ((inTok + 500) * j.input_per_mtok + 350 * j.output_per_mtok) / 1e6;
  return { answer, grade, total: answer + grade };
}

export default function EvalTab({ state, setState, configs, compare, options, theme, onIndexChange }: Props) {
  const slots: Slot[] = compare ? ["A", "B"] : ["A"];
  const [jobs, setJobs] = useState<Partial<Record<string, Job>>>({});
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [history, setHistory] = useState<EvalListItem[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [judge, setJudge] = useState(options.judge_model);

  const loadHistory = () => api.evals().then(setHistory).catch(() => {});
  useEffect(() => { loadHistory(); }, []);

  const run = async (kind: "retrieval" | "answers", s: Slot) => {
    const id = `${kind}-${s}`;
    setErrors((e) => ({ ...e, [id]: undefined }));
    try {
      const job = kind === "retrieval" ? await api.evalRetrieval(configs[s]) : await api.evalAnswers(configs[s], judge);
      setJobs((j) => ({ ...j, [id]: job }));
      const res = await waitJob<R | A>(job, (j) => setJobs((x) => ({ ...x, [id]: j })));
      setState((st) => ({ ...st, [kind]: { ...st[kind], [s]: res } }) as EvalState);
      loadHistory();
    } catch (e) {
      setErrors((x) => ({ ...x, [id]: (e as Error).message }));
    } finally {
      setJobs((j) => ({ ...j, [id]: undefined }));
      onIndexChange?.();
    }
  };

  const loadInto = async (item: EvalListItem, s: Slot) => {
    const res = await api.evalById<RetrievalRow | AnswerRow>(item.id);
    setState((st) => ({ ...st, [item.kind]: { ...st[item.kind], [s]: res } }) as EvalState);
  };

  const R = state.retrieval, Ans = state.answers;
  const rTags = Array.from(new Set(slots.flatMap((s) => Object.keys(R[s]?.summary || {})))).sort((a, b) => (a === "ALL" ? 1 : b === "ALL" ? -1 : a.localeCompare(b)));
  const aTags = Array.from(new Set(slots.flatMap((s) => Object.keys(Ans[s]?.summary || {})))).sort((a, b) => (a === "ALL" ? 1 : b === "ALL" ? -1 : a.localeCompare(b)));
  const rIds = Array.from(new Set(slots.flatMap((s) => (R[s]?.rows || []).map((r) => r.id))));
  const aIds = Array.from(new Set(slots.flatMap((s) => (Ans[s]?.rows || []).map((r) => r.id))));
  const rRow = (s: Slot, id: string) => R[s]?.rows.find((r) => r.id === id);
  const aRow = (s: Slot, id: string) => Ans[s]?.rows.find((r) => r.id === id);
  const stale = (s: Slot, res?: { index_key: string; config: Config }) =>
    res && (res.index_key !== indexKey(configs[s]) || res.config.top_k !== configs[s].top_k || res.config.model !== configs[s].model);

  const busy = (kind: string, s: Slot) => jobs[`${kind}-${s}`];
  const progressText = (j?: Job) => {
    if (!j) return "";
    const p = j.progress;
    if (p.phase === "build index") return `building index ${p.done || 0}/${p.total || "?"} docs`;
    return `${p.step || "starting"} ${p.done ?? 0}/${p.total ?? "?"}`;
  };

  const answerHist = history.filter((h) => h.kind === "answers" && h.totals);

  return (
    <div className="col" style={{ gap: 16 }}>
      {/* ---------------- retrieval */}
      <div className="card card-pad col" style={{ gap: 12 }}>
        <div className="row wrap">
          <div className="grow">
            <h2>Retrieval quality</h2>
            <div className="small muted">
              For the 26 answerable golden questions: is the passage that answers it in the top k, and how high? No Claude calls, free, about 15 seconds per config.
            </div>
          </div>
          {slots.map((s) => (
            <button key={s} className="btn" disabled={!!busy("retrieval", s)} onClick={() => run("retrieval", s)}>
              {busy("retrieval", s) ? <><span className="spinner" /> {progressText(busy("retrieval", s))}</> : <>Run for <span className={`slot-tag ${s}`}>{s}</span></>}
            </button>
          ))}
        </div>
        {slots.map((s) => errors[`retrieval-${s}`] && <div key={s} className="error">{s}: {errors[`retrieval-${s}`]}</div>)}

        {slots.some((s) => R[s]) && (
          <>
            <div className="kpis">
              {slots.map((s) => R[s] && (
                <div key={s} className="kpi" style={{ borderLeft: `3px solid var(--${s.toLowerCase()})` }}>
                  <div className="v">{pct(R[s]!.summary.ALL.recall)} recall@{R[s]!.top_k}</div>
                  <div className="l">
                    Config {s}: MRR {num(R[s]!.summary.ALL.rr)} · {R[s]!.rows.filter((r) => !r.hit).length} questions not fully found
                    {stale(s, R[s]) ? " · ran with different settings" : ""}
                  </div>
                </div>
              ))}
            </div>

            <div className="grid2" style={{ alignItems: "start" }}>
              <table className="t">
                <thead>
                  <tr>
                    <th>Question type</th><th className="num">n</th>
                    {slots.map((s) => <th key={s} className="num">recall {s}</th>)}
                    {compare && <th className="num">Δ</th>}
                    {slots.map((s) => <th key={s} className="num">MRR {s}</th>)}
                    {compare && <th className="num">Δ</th>}
                  </tr>
                </thead>
                <tbody>
                  {rTags.map((t) => (
                    <tr key={t} style={t === "ALL" ? { fontWeight: 700 } : undefined}>
                      <td>{t === "ALL" ? "All" : t}</td>
                      <td className="num">{(R.A || R.B)?.summary[t]?.n}</td>
                      {slots.map((s) => <td key={s} className="num">{pct(R[s]?.summary[t]?.recall)}</td>)}
                      {compare && <DeltaCell a={R.A?.summary[t]?.recall} b={R.B?.summary[t]?.recall} />}
                      {slots.map((s) => <td key={s} className="num">{num(R[s]?.summary[t]?.rr)}</td>)}
                      {compare && <DeltaCell a={R.A?.summary[t]?.rr} b={R.B?.summary[t]?.rr} fmt={(x) => x.toFixed(2)} />}
                    </tr>
                  ))}
                </tbody>
              </table>
              <Plot
                key={`r-${theme}`}
                data={slots.filter((s) => R[s]).map((s) => ({
                  type: "bar",
                  name: `Config ${s}`,
                  x: rTags,
                  y: rTags.map((t) => R[s]!.summary[t]?.recall ?? null),
                  marker: { color: slotColor(s) },
                }))}
                layout={themedLayout({ height: 260, barmode: "group", yaxis: { range: [0, 1.05], tickformat: ".0%", title: { text: "recall@k" } } })}
                config={{ displayModeBar: false, responsive: true }}
                style={{ width: "100%" }}
              />
            </div>

            <details open>
              <summary>Every question, config by config (the if/else view)</summary>
              <div className="qgrid" style={{ gridTemplateColumns: `60px 1fr 110px ${slots.map(() => "120px").join(" ")} ${compare ? "90px" : ""}`, marginTop: 8 }}>
                <b className="tiny muted">id</b><b className="tiny muted">question</b><b className="tiny muted">type</b>
                {slots.map((s) => <b key={s} className="tiny muted" style={{ textAlign: "center" }}>Config {s}</b>)}
                {compare && <b className="tiny muted">change</b>}
                {rIds.map((id) => {
                  const a = rRow("A", id), b = rRow("B", id);
                  const base = a || b!;
                  const change = compare && a && b ? (a.hit && !b.hit ? "broke" : !a.hit && b.hit ? "fixed" : (b.first_rank || 99) < (a.first_rank || 99) ? "up" : (b.first_rank || 99) > (a.first_rank || 99) ? "down" : "") : "";
                  return (
                    <div key={id} style={{ display: "contents" }}>
                      <span className="mono tiny">{id}</span>
                      <span className="small ellipsis" title={base.question}>{base.question}</span>
                      <span className="tiny muted ellipsis">{base.tags.join(", ")}</span>
                      {slots.map((s) => <div key={s}>{retrievalCell(rRow(s, id))}</div>)}
                      {compare && <span className={`tiny ${change === "fixed" || change === "up" ? "delta-up" : change ? "delta-down" : ""}`}>{change === "up" ? "ranked higher" : change === "down" ? "ranked lower" : change}</span>}
                    </div>
                  );
                })}
              </div>
              <div className="tiny faint" style={{ marginTop: 6 }}>
                #n: rank of the first chunk containing the expected passage. miss · N: not in the top k; the best such chunk ranked N overall.
              </div>
            </details>
          </>
        )}
      </div>

      {/* ---------------- answers */}
      <div className="card card-pad col" style={{ gap: 12 }}>
        <div className="row wrap">
          <div className="grow">
            <h2>Answer quality</h2>
            <div className="small muted">
              All 30 questions through the full pipeline, then a Claude grader compares each answer with the expected one and with the passages it was given. Costs money: you confirm first.
            </div>
          </div>
          <button className="btn primary" disabled={slots.some((s) => busy("answers", s))} onClick={() => setConfirm(true)}>
            {slots.some((s) => busy("answers", s))
              ? <><span className="spinner" /> {slots.map((s) => busy("answers", s) && `${s}: ${progressText(busy("answers", s))}`).filter(Boolean).join(" · ")}</>
              : "Grade answers…"}
          </button>
        </div>
        {slots.map((s) => errors[`answers-${s}`] && <div key={s} className="error">{s}: {errors[`answers-${s}`]}</div>)}

        {slots.some((s) => Ans[s]) && (
          <>
            <div className="kpis">
              {slots.map((s) => {
                const a = Ans[s];
                if (!a) return null;
                const un = a.rows.filter((r) => !r.answerable);
                return (
                  <div key={s} className="kpi" style={{ borderLeft: `3px solid var(--${s.toLowerCase()})` }}>
                    <div className="v">{pct(a.summary.ALL.correct)} correct</div>
                    <div className="l">
                      Config {s}: score {num(a.summary.ALL.score)} · faithful {pct(a.summary.ALL.faithful)} · refusals right {un.filter((r) => r.refusal_ok).length}/{un.length}
                      <br />{fmtUsd(a.totals!.answer_cost_usd)} answers + {fmtUsd(a.totals!.judge_cost_usd)} grading ({shortModel(a.judge_model || "")}) · p50 {fmtMs(a.totals!.p50_latency_ms)}
                      {stale(s, a) ? " · ran with different settings" : ""}
                    </div>
                  </div>
                );
              })}
            </div>

            <table className="t">
              <thead>
                <tr>
                  <th>Question type</th><th className="num">n</th>
                  {slots.map((s) => <th key={s} className="num">correct {s}</th>)}
                  {compare && <th className="num">Δ</th>}
                  {slots.map((s) => <th key={s} className="num">faithful {s}</th>)}
                  {compare && <th className="num">Δ</th>}
                </tr>
              </thead>
              <tbody>
                {aTags.map((t) => (
                  <tr key={t} style={t === "ALL" ? { fontWeight: 700 } : undefined}>
                    <td>{t === "ALL" ? "All" : t}</td>
                    <td className="num">{(Ans.A || Ans.B)?.summary[t]?.n}</td>
                    {slots.map((s) => <td key={s} className="num">{pct(Ans[s]?.summary[t]?.correct)}</td>)}
                    {compare && <DeltaCell a={Ans.A?.summary[t]?.correct} b={Ans.B?.summary[t]?.correct} />}
                    {slots.map((s) => <td key={s} className="num">{pct(Ans[s]?.summary[t]?.faithful)}</td>)}
                    {compare && <DeltaCell a={Ans.A?.summary[t]?.faithful} b={Ans.B?.summary[t]?.faithful} />}
                  </tr>
                ))}
              </tbody>
            </table>

            <details open>
              <summary>Every question: verdict and why it failed</summary>
              <div className="qgrid" style={{ gridTemplateColumns: `60px 1fr ${slots.map(() => "100px 210px").join(" ")}`, marginTop: 8 }}>
                <b className="tiny muted">id</b><b className="tiny muted">question</b>
                {slots.map((s) => <Fragment key={s}><b className="tiny muted" style={{ textAlign: "center" }}>Config {s}</b><b className="tiny muted">failure type</b></Fragment>)}
                {aIds.map((id) => {
                  const base = (aRow("A", id) || aRow("B", id))!;
                  return (
                    <div key={id} style={{ display: "contents" }}>
                      <span className="mono tiny">{id}</span>
                      <span className="small ellipsis" title={`${base.question}\n\nExpected: ${base.expected_answer}`}>{base.question}</span>
                      {slots.map((s) => {
                        const r = aRow(s, id);
                        return (
                          <div key={s} style={{ display: "contents" }}>
                            <a href={r?.phoenix_url} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>{answerCell(r)}</a>
                            <span className="tiny muted ellipsis" title={r?.reason}>{r ? failureLabel(r) : ""}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
              <div className="tiny faint" style={{ marginTop: 6 }}>
                Hover a verdict for the grader&apos;s reason; click it to open that run&apos;s trace. ⚠ marks answers with claims no passage supports.
              </div>
            </details>
          </>
        )}

        {answerHist.length > 1 && (
          <Plot
            key={`q-${theme}`}
            data={[{
              type: "scatter",
              mode: "text+markers",
              x: answerHist.map((h) => h.totals!.answer_cost_usd / 30),
              y: answerHist.map((h) => h.summary.ALL.correct),
              text: answerHist.map((h) => `#${h.id}`),
              textposition: "top center",
              hovertext: answerHist.map((h) => `#${h.id} ${h.index_key} · top ${h.config.top_k} · ${shortModel(h.config.model)}`),
              hoverinfo: "text",
              marker: { size: 11, color: slotColor("A") },
            }]}
            layout={themedLayout({ height: 260, title: { text: "Quality vs cost, all graded runs", font: { size: 13 } }, xaxis: { title: { text: "answer cost per question ($)" } }, yaxis: { title: { text: "correct" }, tickformat: ".0%" } })}
            config={{ displayModeBar: false, responsive: true }}
            style={{ width: "100%" }}
          />
        )}
      </div>

      {/* ---------------- history */}
      <div className="card card-pad col" style={{ gap: 8 }}>
        <h2>Past runs</h2>
        <div className="small muted">Every evaluation is saved. Load one into A or B to compare it with something else.</div>
        <table className="t">
          <thead>
            <tr><th>#</th><th>When</th><th>Kind</th><th>Index</th><th className="num">top-k</th><th>Model</th><th className="num">Headline</th><th /></tr>
          </thead>
          <tbody>
            {history.map((h) => (
              <tr key={h.id}>
                <td className="mono">{h.id}</td>
                <td className="small">{new Date(h.created_at).toLocaleString()}</td>
                <td>{h.kind}</td>
                <td className="mono tiny">{h.index_key}</td>
                <td className="num">{h.config.top_k}</td>
                <td className="small">{h.kind === "answers" ? shortModel(h.config.model) : "–"}</td>
                <td className="num">{h.kind === "retrieval" ? `${pct(h.summary.ALL.recall)} recall` : `${pct(h.summary.ALL.correct)} correct`}</td>
                <td className="row" style={{ justifyContent: "flex-end" }}>
                  <button className="btn small" onClick={() => loadInto(h, "A")}>→ A</button>
                  {compare && <button className="btn small" onClick={() => loadInto(h, "B")}>→ B</button>}
                </td>
              </tr>
            ))}
            {!history.length && <tr><td colSpan={8} className="muted small">No evaluations yet.</td></tr>}
          </tbody>
        </table>
      </div>

      {confirm && (
        <div className="modal-bg" onClick={() => setConfirm(false)}>
          <div className="card card-pad col modal" style={{ gap: 12 }} onClick={(e) => e.stopPropagation()}>
            <h2>Grade answers</h2>
            <div className="small muted">
              Runs all 30 golden questions through {slots.length === 2 ? "configs A and B" : "config A"}, then grades each answer.
              That&apos;s {slots.length * 60} Claude calls.
            </div>
            <label className="field">
              <span>Grader model</span>
              <select value={judge} onChange={(e) => setJudge(e.target.value)}>
                {options.models.map((m) => <option key={m.id} value={m.id}>{shortModel(m.id)}</option>)}
              </select>
            </label>
            <table className="t">
              <thead><tr><th>Config</th><th className="num">Answers</th><th className="num">Grading</th><th className="num">Estimate</th></tr></thead>
              <tbody>
                {slots.map((s) => {
                  const e = estimate(configs[s], judge, options);
                  return (
                    <tr key={s}>
                      <td><span className={`slot-tag ${s}`}>{s}</span> {shortModel(configs[s].model)}, top {configs[s].top_k}</td>
                      <td className="num">{fmtUsd(e.answer)}</td><td className="num">{fmtUsd(e.grade)}</td>
                      <td className="num"><b>~{fmtUsd(e.total)}</b></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="tiny faint">Estimates assume about 800 tokens per chunk; actual cost is shown when the run ends. A missing index is built first (free).</div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setConfirm(false)}>Cancel</button>
              <button className="btn primary" onClick={() => { setConfirm(false); slots.forEach((s) => run("answers", s)); }}>
                Run grading
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
