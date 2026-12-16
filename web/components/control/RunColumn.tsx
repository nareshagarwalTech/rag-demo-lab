"use client";
import { ScalePills } from "./Stage8Panels";
import { useState } from "react";
import { PatternView } from "./Stage4Panels";
import { api, fmtMs, fmtUsd, shortModel } from "@/lib/api";
import type { Citation, ControlResult, Persona, RunCosts, RunSettings, StageSchema, StageStatus } from "@/lib/types";
import { AnswerText } from "../RunResult";
import CostBreakdown, { fmtCost, stageCostLabel } from "./CostBreakdown";

export type StageState = { status: StageStatus; ms?: number; detail?: string };

export type Run = {
  persona: Persona;
  label?: string;     // the card's variant label, when columns differ by settings rather than persona
  question?: string;
  stages: Record<string, StageState>;
  result: ControlResult | null;
  error: string | null;
  note?: string; // e.g. "building index 3/29"
  streamText?: string; // the answer as it streams in, before the result arrives
};

/** The query stages as a strip that lights up as each one runs (fed by /ask/stream events). */
export function PipelineStrip({ stages, state, focus, explain, costs }: {
  stages: StageSchema[];
  state: Record<string, StageState>;
  focus: string[];
  explain: boolean;
  costs?: RunCosts | null;
}) {
  const cost = new Map((costs?.stages || []).map((c) => [c.stage, c]));
  const counts = stages.reduce<Record<string, number>>((a, s) => {
    const k = (state[s.stage] || { status: "idle" }).status; a[k] = (a[k] || 0) + 1; return a;
  }, {});
  return (
    <div className="col" style={{ gap: 4 }}>
    <div className="pipe">
      {stages.map((s) => {
        const st = state[s.stage] || { status: "idle" };
        const c = cost.get(s.stage);
        const tip = [`${s.title}: ${s.about}`, `Status: ${STATUS_WORDS[st.status]}`,
          st.detail ? `This run: ${st.detail}` : "", st.ms !== undefined ? `Time: ${fmtMs(st.ms)}` : "",
          c ? `Cost: ${fmtCost(c.total_usd)} (Claude ${fmtCost(c.claude_usd)}, compute ${fmtCost(c.compute_usd)})` : ""]
          .filter(Boolean).join("\n");
        return (
          <div key={s.stage} className={`pipe-stage ${st.status} ${focus.includes(s.stage) ? "focus" : ""}`}
            title={tip}>
            <div className="row" style={{ gap: 6 }}>
              <span className="pipe-dot" />
              <span className="name grow ellipsis">{s.title}</span>
              {st.ms !== undefined && <span className="tiny mono">{fmtMs(st.ms)}</span>}
            </div>
            {stageCostLabel(cost.get(s.stage)) && (
              <div className="tiny mono stage-cost" title={`Claude ${fmtCost(cost.get(s.stage)!.claude_usd)} · compute ${fmtCost(cost.get(s.stage)!.compute_usd)}`}>
                {stageCostLabel(cost.get(s.stage))}
              </div>
            )}
            <div className="sub ellipsis">{st.detail || (st.status === "running" ? "running…" : explain ? s.about : "")}</div>
          </div>
        );
      })}
    </div>
    <div className="pipe-legend tiny muted">
      <span>Each box is one step of the query pipeline, left to right; hover a box for what it did.</span>
      <span><span className="pipe-dot done" /> ran{counts.done ? ` (${counts.done})` : ""}</span>
      <span><span className="pipe-dot skipped" /> skipped: off in the settings, or not needed{counts.skipped ? ` (${counts.skipped})` : ""}</span>
      <span><span className="pipe-dot running" /> running</span>
      <span><span className="pipe-dot blocked" /> stopped the request here</span>
      <span><span className="pipe-dot" /> not reached yet</span>
      <span>Under each name: time, cost, and what it did.</span>
    </div>
    </div>
  );
}

const STATUS_WORDS: Record<string, string> = {
  idle: "not reached yet", running: "running now", done: "ran",
  skipped: "skipped: its setting is off, or it wasn't needed (for example after a cache hit)",
  blocked: "stopped the request here (refused, blocked or no identity)",
};

export default function RunColumn({ run, stages, focus, explain, selected, onSelect, settings }: {
  run: Run;
  settings?: RunSettings;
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
      <PipelineStrip stages={stages} state={run.stages} focus={focus} explain={explain} costs={r?.costs} />
      {run.note && <div className="tiny muted row"><span className="spinner" /> {run.note}</div>}
      {run.error && <div className="error">{run.error}</div>}
      {!r && run.streamText && <div className="answer-box streaming">{run.streamText}<span className="caret" /></div>}
      {r && (
        <>
          <div className={`answer-box ${r.blocked ? "blocked" : r.refused ? "refused" : ""}`}>
            {r.blocked && <div className="pill bad" style={{ marginBottom: 6 }}>
              {r.blocked_by === "limit" ? "blocked by a request limit" : "blocked at the access stage"}</div>}
            {r.generation?.structured ? (
              <StructuredAnswer g={r.generation} citations={r.citations} text={r.answer} />
            ) : r.generation?.sentences?.length && r.generation.citation_mode !== "none" ? (
              <SentenceAnswer g={r.generation} citations={r.citations} />
            ) : (
              <AnswerText text={r.answer} citations={r.citations} />
            )}
            {r.generation?.schema_errors?.length ? (
              <div className="pill bad" style={{ marginTop: 6 }}>JSON invalid: {r.generation.schema_errors.slice(0, 2).join("; ")}</div>
            ) : null}
          </div>
          <GuardPills r={r} />
          <ScalePills r={r} />
          <PatternView pat={r.patterns} />
          {r.generation?.refused_by_threshold && r.generation.nearest?.length ? (
            <div className="tiny col" style={{ gap: 2 }}>
              <span className="muted">Nearest sources (not sent to the model):</span>
              {r.generation.nearest.map((n) => (
                <span key={n.chunk_id}><b>{n.title}</b> <span className="muted">› {n.heading || "(top)"} · score {n.score.toFixed(2)}</span></span>
              ))}
            </div>
          ) : null}
          {r.citations.length > 0 && (
            <div className="col" style={{ gap: 4 }}>
              {r.citations.map((c) => <CiteRow key={c.n} c={c} />)}
            </div>
          )}
          <div className="tiny faint row wrap" style={{ gap: 10 }}>
            {r.model && <span>{shortModel(r.model)}</span>}
            <span>{r.usage.input_tokens.toLocaleString()} in · {r.usage.output_tokens} out</span>
            <span title={r.usage.helper_cost_usd ? `includes ${fmtUsd(r.usage.helper_cost_usd)} of Haiku calls inside the pipeline` : ""}>Claude {fmtUsd(r.usage.cost_usd)}</span>
            {r.timings.ttft_ms !== undefined && <span title="time to first token">first token {fmtMs(r.timings.ttft_ms)}</span>}
            {r.timings.total_ms !== undefined && <span>{fmtMs(r.timings.total_ms)}</span>}
            {r.index?.chunks !== undefined && <span title={r.index.key}>{r.index.chunks.toLocaleString()} chunks in index</span>}
            {r.index?.stats?.boilerplate_lines_removed ? <span>{r.index.stats.boilerplate_lines_removed} boilerplate lines stripped</span> : null}
            {r.index?.stats?.duplicate_chunks_dropped ? <span>{r.index.stats.duplicate_chunks_dropped} duplicate chunks dropped</span> : null}
            {!r.blocked && r.access.chunks_hidden !== undefined && (
              <span>{r.access.chunks_allowed} chunks readable · {r.access.chunks_hidden} hidden</span>
            )}
          </div>
          <CostBreakdown costs={r.costs} stages={stages} />
          {!r.blocked && <FeedbackBar run={run} settings={settings} />}
        </>
      )}
    </div>
  );
}

/** One source with its provenance: where it is, which version, and a hash of the exact text cited. */
function CiteRow({ c }: { c: Citation }) {
  return (
    <div className="tiny cite-row" title={c.cited_text || undefined}>
      <span className="cite">{c.n}</span> <b>{c.title}</b> <span className="muted">› {c.heading || "(top)"}</span>
      {c.page ? <span className="muted"> · p. {c.page}</span> : null}
      <span className="faint mono"> · chunk {c.chunk_id}{c.chunk_hash ? ` #${c.chunk_hash}` : ""}
        {c.doc_version ? ` · ${c.doc_version}` : ""}{c.doc_hash ? ` · doc #${c.doc_hash}` : ""}</span>
    </div>
  );
}

/** The answer sentence by sentence: cited sentences link their sources; unsupported ones are marked red. */
function SentenceAnswer({ g, citations }: { g: NonNullable<ControlResult["generation"]>; citations: Citation[] }) {
  return (
    <div className="col" style={{ gap: 2 }}>
      {g.sentences.map((s, i) => (
        <span key={i} className={`sent ${s.supported === false ? "unsupported" : s.cites.length ? "cited" : "uncited"}`}
          title={s.supported === false ? "No passage supports this sentence" : s.cites.length ? "" : "No source cited"}>
          <AnswerText text={s.text} citations={citations} />
        </span>
      ))}
    </div>
  );
}

function StructuredAnswer({ g, citations, text }: { g: NonNullable<ControlResult["generation"]>; citations: Citation[]; text: string }) {
  const s = g.structured!;
  const ok = !g.schema_errors?.length;
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="row" style={{ gap: 6 }}>
        <span className={`pill ${ok ? "good" : "bad"}`}>{ok ? "✓ valid JSON, matches the schema" : "✗ schema errors"}</span>
      </div>
      <AnswerText text={text} citations={citations} />
      <details><summary className="tiny muted">The JSON the model returned</summary>
        <pre className="json-out">{JSON.stringify(s, null, 2)}</pre></details>
    </div>
  );
}

/** Thumbs up or down on an answer. Down adds the question to the "Feedback candidates" golden set. */
function FeedbackBar({ run, settings }: { run: Run; settings?: RunSettings }) {
  const [sent, setSent] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [asking, setAsking] = useState(false);
  const r = run.result!;
  const send = async (rating: "up" | "down") => {
    try {
      const res = await api.feedback({ question: r.question, answer: r.answer, rating, comment, persona: run.persona.id,
        trace_id: r.trace_id, config: settings });
      setSent(rating === "up" ? "Thanks: recorded." : res.duplicate ? `Already a candidate in “${res.golden_set ?? "Feedback candidates"}”.`
        : `Added to “${res.golden_set}” as candidate ${res.n} (needs an expected answer before it counts).`);
    } catch (e) {
      setSent((e as Error).message);
    }
    setAsking(false);
  };
  if (sent) return <div className="tiny muted">{sent}</div>;
  return (
    <div className="row tiny" style={{ gap: 6 }} onClick={(e) => e.stopPropagation()}>
      <button className="btn small ghost" title="Good answer" onClick={() => send("up")}>👍</button>
      <button className="btn small ghost" title="Bad answer: add the question to the golden set as a candidate" onClick={() => setAsking(true)}>👎</button>
      {asking && (
        <>
          <input className="grow" placeholder="What was wrong? (optional)" value={comment} onChange={(e) => setComment(e.target.value)} />
          <button className="btn small" onClick={() => send("down")}>Send</button>
        </>
      )}
    </div>
  );
}

/** What the stage 7 guards did on this run: one pill each, with the detail on hover or below. */
function GuardPills({ r }: { r: NonNullable<Run["result"]> }) {
  const g = r.guards;
  const c = r.cache;
  if (!g && !c) return null;
  const inj = g?.injection || [];
  const out = g?.output;
  return (
    <div className="col tiny" style={{ gap: 4 }}>
      <div className="row wrap" style={{ gap: 6 }}>
        {c?.hit && <span className={`pill ${c.mode === "shared" ? "bad" : "good"}`}
          title={`stored ${c.stored_at || ""}`}>cache hit · {c.mode} · stored by {c.stored_by}</span>}
        {c && !c.hit && <span className="pill">cache miss · stored for {c.mode === "shared" ? "everyone" : "this access scope"}</span>}
        {g?.limits?.map((l) => <span key={l} className="pill warn">limit: {l}</span>)}
        {inj.length > 0 && <span className="pill good">injection scan removed {inj.length} passage{inj.length > 1 ? "s" : ""}</span>}
        {g?.pii && g.pii.masked > 0 && <span className="pill good" title={JSON.stringify(g.pii.by_type || {})}>
          PII masked: {g.pii.masked}</span>}
        {g?.pii?.skipped && <span className="pill">PII shown: {g.pii.skipped}</span>}
        {g?.prompt_only && <span className="pill warn">{g.prompt_only.restricted_passages} restricted passage
          {g.prompt_only.restricted_passages === 1 ? "" : "s"} sent, hidden only by instruction</span>}
        {out?.changed && <span className="pill good">output check: {out.findings.map((f) => f.kind).join(", ")}</span>}
      </div>
      {inj.map((x) => (
        <div key={x.chunk_id} className="muted">⚠ <b>{x.title}</b> › {x.heading}: {x.why.join("; ")}</div>
      ))}
      {out?.changed && out.raw && (
        <details><summary className="muted">Answer before the output check</summary>
          <div className="answer-box" style={{ whiteSpace: "pre-wrap" }}>{out.raw}</div></details>
      )}
    </div>
  );
}
