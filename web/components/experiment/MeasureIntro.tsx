"use client";
import { useEffect, useState } from "react";
import { api, shortModel } from "@/lib/api";
import type { EvalListItem, GoldenSetSummary } from "@/lib/types";

const pct = (x: number | null | undefined) => (x == null ? "–" : `${Math.round(x * 100)}%`);

/** The top of the Measure tab: why measure, what the numbers mean, and one-click starting points. */
export default function MeasureIntro({ sets, onTemplate }: { sets: GoldenSetSummary[]; onTemplate: (s: GoldenSetSummary) => void }) {
  const ready = sets.filter((s) => s.docs?.length && s.n_with_evidence > 0);
  return (
    <div className="card card-pad col" style={{ gap: 10 }}>
      <div>
        <h2 style={{ margin: 0 }}>Measure a change before you ship it</h2>
        <div className="small muted">
          One good answer proves nothing. Here every configuration answers the same set of questions with known answers
          (a golden set), so a change is judged on numbers across all of them.
        </div>
      </div>
      <div className="measure-kinds">
        <div>
          <b>Retrieval quality</b> <span className="pill good">free</span>
          <div className="small">Did search put the passage that holds the answer into the top results?
            <b> Recall@k</b>: share of questions whose evidence was found. <b>MRR</b>: how high it ranked (1.0 means always first).</div>
        </div>
        <div>
          <b>Answer quality</b> <span className="pill">calls Claude</span>
          <div className="small">Each answer is graded against the expected answer: correct, partial or wrong, and whether every
            claim is supported by the passages. Failures are labelled by cause, so you know whether to fix search or the prompt.</div>
        </div>
      </div>
      {ready.length > 0 && (
        <div className="col" style={{ gap: 6 }}>
          <span className="small"><b>Start from a golden set:</b> sets up a new experiment with its documents and two configurations to compare.</span>
          <div className="row wrap" style={{ gap: 8 }}>
            {ready.map((s) => (
              <button key={s.id} className="btn small ghost" onClick={() => onTemplate(s)} title={`${s.n} questions over ${s.docs!.length} documents`}>
                {s.name}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Single-config evaluations saved before experiments existed (the old Evaluate tab), kept as read-only history. */
export function EarlierEvaluations() {
  const [rows, setRows] = useState<EvalListItem[] | null>(null);
  useEffect(() => { api.evals().then(setRows).catch(() => setRows([])); }, []);
  if (!rows?.length) return null;
  return (
    <details className="card card-pad">
      <summary><b>Earlier single-configuration evaluations</b> <span className="small muted">({rows.length}, read-only)</span></summary>
      <div className="small muted" style={{ margin: "6px 0" }}>
        Saved by the old Evaluate tab, one configuration at a time. New comparisons belong in an experiment above.
      </div>
      <table className="t">
        <thead><tr><th>#</th><th>When</th><th>Kind</th><th>Index</th><th className="num">top-k</th><th>Model</th><th className="num">Result</th></tr></thead>
        <tbody>
          {rows.map((h) => {
            const a = h.summary?.ALL || {};
            return (
              <tr key={h.id}>
                <td className="mono">{h.id}</td>
                <td className="small">{new Date(h.created_at).toLocaleString()}</td>
                <td>{h.kind}</td>
                <td className="mono tiny">{h.index_key}</td>
                <td className="num">{h.config.top_k}</td>
                <td className="small">{h.kind === "answers" ? shortModel(h.config.model) : "–"}</td>
                <td className="num">{h.kind === "retrieval"
                  ? `recall ${pct(a.recall as number)} · MRR ${(a.rr as number | null)?.toFixed(2) ?? "–"}`
                  : `${pct(a.correct as number)} correct`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}
