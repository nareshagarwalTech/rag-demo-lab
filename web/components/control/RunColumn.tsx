"use client";
import { fmtMs, fmtUsd, shortModel } from "@/lib/api";
import type { ControlResult, Persona, StageSchema, StageStatus } from "@/lib/types";
import { AnswerText } from "../RunResult";

export type StageState = { status: StageStatus; ms?: number; detail?: string };

export type Run = {
  persona: Persona;
  label?: string;     // the card's variant label, when columns differ by settings rather than persona
  question?: string;
  stages: Record<string, StageState>;
  result: ControlResult | null;
  error: string | null;
  note?: string; // e.g. "building index 3/29"
};

/** The query stages as a strip that lights up as each one runs (fed by /ask/stream events). */
export function PipelineStrip({ stages, state, focus, explain }: {
  stages: StageSchema[];
  state: Record<string, StageState>;
  focus: string[];
  explain: boolean;
}) {
  return (
    <div className="pipe">
      {stages.map((s) => {
        const st = state[s.stage] || { status: "idle" };
        return (
          <div key={s.stage} className={`pipe-stage ${st.status} ${focus.includes(s.stage) ? "focus" : ""}`}
            title={s.about}>
            <div className="row" style={{ gap: 6 }}>
              <span className="pipe-dot" />
              <span className="name grow ellipsis">{s.title}</span>
              {st.ms !== undefined && <span className="tiny mono">{fmtMs(st.ms)}</span>}
            </div>
            <div className="sub ellipsis">{st.detail || (st.status === "running" ? "running…" : explain ? s.about : "")}</div>
          </div>
        );
      })}
    </div>
  );
}

export default function RunColumn({ run, stages, focus, explain, selected, onSelect }: {
  run: Run;
  stages: StageSchema[];
  focus: string[];
  explain: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const r = run.result;
  const p = run.persona;
  return (
    <div className={`card card-pad col run-col ${selected ? "selected" : ""}`} onClick={onSelect} style={{ gap: 10, minWidth: 0 }}>
      {run.label && <div className="run-label">{run.label}</div>}
      <div className="row wrap" style={{ gap: 6 }}>
        <b>{p.name}</b>
        <span className="tiny muted">{p.tenant ?? "no tenant"}</span>
        {p.groups.length ? p.groups.map((g) => <span key={g} className="pill group">{g}</span>) : <span className="pill bad">no groups</span>}
      </div>
      <PipelineStrip stages={stages} state={run.stages} focus={focus} explain={explain} />
      {run.note && <div className="tiny muted row"><span className="spinner" /> {run.note}</div>}
      {run.error && <div className="error">{run.error}</div>}
      {r && (
        <>
          <div className={`answer-box ${r.blocked ? "blocked" : r.refused ? "refused" : ""}`}>
            {r.blocked && <div className="pill bad" style={{ marginBottom: 6 }}>blocked at the access stage</div>}
            <AnswerText text={r.answer} citations={r.citations} />
          </div>
          {r.citations.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              {r.citations.map((c) => (
                <div key={c.n} className="tiny cite-row" title={c.cited_text}>
                  <span className="cite">{c.n}</span> <b>{c.title}</b> <span className="muted">› {c.heading || "(top)"}</span>
                  {(c as { page?: number | null }).page ? <span className="muted"> · p. {(c as { page?: number }).page}</span> : null}
                </div>
              ))}
            </div>
          )}
          <div className="tiny faint row wrap" style={{ gap: 10 }}>
            {r.model && <span>{shortModel(r.model)}</span>}
            <span>{r.usage.input_tokens.toLocaleString()} in · {r.usage.output_tokens} out</span>
            <span title={r.usage.helper_cost_usd ? `includes ${fmtUsd(r.usage.helper_cost_usd)} of Haiku calls inside the pipeline` : ""}>{fmtUsd(r.usage.cost_usd)}</span>
            {r.timings.total_ms !== undefined && <span>{fmtMs(r.timings.total_ms)}</span>}
            {r.index?.chunks !== undefined && <span title={r.index.key}>{r.index.chunks.toLocaleString()} chunks in index</span>}
            {r.index?.stats?.boilerplate_lines_removed ? <span>{r.index.stats.boilerplate_lines_removed} boilerplate lines stripped</span> : null}
            {r.index?.stats?.duplicate_chunks_dropped ? <span>{r.index.stats.duplicate_chunks_dropped} duplicate chunks dropped</span> : null}
            {!r.blocked && r.access.chunks_hidden !== undefined && (
              <span>{r.access.chunks_allowed} chunks readable · {r.access.chunks_hidden} hidden</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
