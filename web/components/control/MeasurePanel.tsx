"use client";
import { useEffect, useMemo, useState } from "react";
import { api, fmtMs, fmtUsd, waitJob } from "@/lib/api";
import type { GoldenSetSummary, Job, MeasureResult, RunSettings } from "@/lib/types";

const CORPUS_SET: Record<string, string> = { policy: "Policy desk", ops: "Ops copilot", filings: "Filings analyst" };

const pct = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${Math.round(v * 100)}%`);

/** Phase 3 gate: before-and-after numbers for whatever the drawer changed, on a golden set.
 *  Retrieval metrics are free; graded answers cost about $0.04 a question for each side. */
export default function MeasurePanel({ base, settings, persona }: { base: RunSettings; settings: RunSettings; persona: string }) {
  const [sets, setSets] = useState<GoldenSetSummary[]>([]);
  const [setId, setSetId] = useState<number | null>(null);
  const [answers, setAnswers] = useState(0);
  const [job, setJob] = useState<Job | null>(null);
  const [res, setRes] = useState<MeasureResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const change = useMemo(
    () => Object.fromEntries(Object.entries(settings).filter(([k, v]) => String(v) !== String(base[k]))),
    [settings, base],
  );
  const corpus = String(settings.corpus || "policy");

  useEffect(() => { api.goldenSets().then(setSets).catch(() => setSets([])); }, []);
  useEffect(() => { // default to the corpus's own set
    const want = CORPUS_SET[corpus];
    const s = sets.find((x) => want && x.name.startsWith(want)) || sets.find((x) => x.source === "builtin");
    if (s) setSetId(s.id);
  }, [sets, corpus]);

  const n = Object.keys(change).length;
  const est = answers * 2 * 0.042;

  const go = async () => {
    setErr(null); setRes(null);
    try {
      const j = await api.measure({ base, change, golden_set_id: setId, persona, answers });
      setJob(j);
      setRes(await waitJob<MeasureResult>(j, setJob));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setJob(null);
    }
  };

  if (!n && !res) return null;
  const b = res?.configs.before, a = res?.configs.after;
  const row = (label: string, bv: number | undefined, av: number | undefined, fmt: (v: number | undefined) => string, higher = true) => {
    const d = bv !== undefined && av !== undefined ? av - bv : undefined;
    const good = d === undefined || Math.abs(d) < 1e-9 ? "" : (d > 0) === higher ? "good" : "bad";
    return (
      <tr key={label}>
        <td>{label}</td><td className="mono">{fmt(bv)}</td><td className="mono">{fmt(av)}</td>
        <td className={`mono ${good}`}>{d === undefined || Math.abs(d) < 1e-9 ? "·" : `${d > 0 ? "+" : ""}${fmt === pct ? Math.round(d * 100) + " pts" : fmt === fmtMsU ? fmtMs(d) : fmt === usd ? fmtUsd(d) : d.toFixed(2)}`}</td>
      </tr>
    );
  };
  const qs = res ? (showAll ? res.questions : res.questions.filter((q) => q.flip !== "same")) : [];

  return (
    <div className="measure col">
      <div className="row"><b className="grow">Measure this change</b>{n > 0 && <span className="tiny muted">{n} option{n > 1 ? "s" : ""}</span>}</div>
      {n > 0 && <div className="tiny mono muted">{Object.entries(change).map(([k, v]) => `${k}: ${String(base[k])} → ${String(v)}`).join(" · ")}</div>}
      <label className="field"><span>Golden set</span>
        <select value={setId ?? ""} onChange={(e) => setSetId(Number(e.target.value))}>
          {sets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>
      <label className="field"><span>Graded answers per side</span>
        <select value={answers} onChange={(e) => setAnswers(Number(e.target.value))}>
          <option value={0}>None: retrieval only (free)</option>
          <option value={6}>6 questions (≈{fmtUsd(6 * 2 * 0.042)})</option>
          <option value={12}>12 questions (≈{fmtUsd(12 * 2 * 0.042)})</option>
          <option value={30}>30 questions (≈{fmtUsd(30 * 2 * 0.042)})</option>
        </select>
      </label>
      <button className="btn small" disabled={!n || !!job || setId === null} onClick={go}>
        {job ? <><span className="spinner" /> {job.progress?.config ? `${job.progress.config}: ` : ""}{job.progress?.step || "starting"} {job.progress?.done ?? ""}{job.progress?.total ? `/${job.progress.total}` : ""}</>
          : `Measure before vs after${answers ? ` (≈${fmtUsd(est)})` : " (free)"}`}
      </button>
      {err && <div className="error small">{err}</div>}
      {res && b && a && (
        <div className="col" style={{ gap: 8 }}>
          <div className="tiny muted">{res.golden_set}{res.persona ? ` · as ${res.persona}` : ""}</div>
          {(b.retrieval_error || a.retrieval_error) && <div className="note tiny">{b.retrieval_error || a.retrieval_error}</div>}
          <table className="measure-table tiny">
            <thead><tr><th></th><th>before</th><th>after</th><th>change</th></tr></thead>
            <tbody>
              {b.retrieval && a.retrieval && [
                row(b.top_k === a.top_k ? `Recall@${b.top_k}` : `Recall@k (${b.top_k} → ${a.top_k})`, b.retrieval.recall, a.retrieval.recall, pct),
                row("MRR", b.retrieval.mrr, a.retrieval.mrr, num0),
                row(b.top_k === a.top_k ? `nDCG@${b.top_k}` : `nDCG@k (${b.top_k} → ${a.top_k})`, b.retrieval.ndcg, a.retrieval.ndcg, num0),
              ]}
              {b.answers && a.answers && [
                row("Correct", b.answers.correct, a.answers.correct, pct),
                row("Faithful", b.answers.faithful, a.answers.faithful, pct),
                row("Refusal accuracy", b.answers.refusal_accuracy, a.answers.refusal_accuracy, pct),
                row("p50 latency", b.answers.p50_latency_ms, a.answers.p50_latency_ms, fmtMsU, false),
                row("p95 latency", b.answers.p95_latency_ms, a.answers.p95_latency_ms, fmtMsU, false),
                row("Cost / question", b.answers.cost_per_question_usd, a.answers.cost_per_question_usd, usd, false),
              ]}
            </tbody>
          </table>
          <div className="row wrap tiny" style={{ gap: 6 }}>
            {res.flips.fixed ? <span className="pill good">{res.flips.fixed} fixed</span> : null}
            {res.flips.broke ? <span className="pill bad">{res.flips.broke} broke</span> : null}
            {res.flips.changed ? <span className="pill warn">{res.flips.changed} changed</span> : null}
            <span className="pill">{res.flips.same || 0} same</span>
          </div>
          <div className="tiny">
            <b>Failure breakdown</b>
            {(["before", "after"] as const).map((t) => (
              <div key={t} className="row wrap" style={{ gap: 6 }}>
                <span className="muted" style={{ width: 40 }}>{t}</span>
                {Object.entries(res.failures[t]).sort((x, y) => y[1] - x[1]).map(([k, v]) => (
                  <span key={k} className={`pill ${k === "ok" ? "good" : ""}`}>{k} {v}</span>
                ))}
              </div>
            ))}
          </div>
          <div className="col tiny" style={{ gap: 3 }}>
            {qs.map((q) => (
              <div key={q.id} className={`mq ${q.flip}`} title={q.answer_after || ""}>
                <span className="mono faint">{q.id}</span> {q.question}
                <div className="muted">{q.before} → <b>{q.after}</b>
                  {q.rank_before !== q.rank_after ? ` · evidence rank ${q.rank_before ?? "–"} → ${q.rank_after ?? "–"}` : ""}</div>
              </div>
            ))}
            {res.questions.length > qs.length || showAll ? (
              <button className="btn small ghost" onClick={() => setShowAll(!showAll)}>
                {showAll ? "Only questions that changed" : `All ${res.questions.length} questions`}
              </button>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function num0(v: number | undefined) { return v === undefined ? "–" : v.toFixed(2); }
function fmtMsU(v: number | undefined) { return v === undefined ? "–" : fmtMs(v); }
function usd(v: number | undefined) { return v === undefined ? "–" : fmtUsd(v); }
