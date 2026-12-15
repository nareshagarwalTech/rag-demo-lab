"use client";
import type { AskResult, GoldenQ, Slot } from "@/lib/types";
import DiffPanel from "./DiffPanel";
import RunResult from "./RunResult";

export type AskState = {
  question: string;
  goldenId: string | null;
  running: boolean;
  phase: string;
  results: Partial<Record<Slot, AskResult>>;
  errors: Partial<Record<Slot, string>>;
};

type Props = {
  state: AskState;
  setState: (s: AskState) => void;
  golden: GoldenQ[];
  compare: boolean;
  scope: string[];
  onClearScope: () => void;
  onRun: () => void;
};

export default function AskTab({ state, setState, golden, compare, scope, onClearScope, onRun }: Props) {
  const { results, errors } = state;
  const tags = Array.from(new Set(golden.map((g) => g.tags[0])));
  const slots: Slot[] = compare ? ["A", "B"] : ["A"];
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="card card-pad col" style={{ gap: 10 }}>
        <div className="row">
          <h2 className="grow">Ask</h2>
          <select
            style={{ width: 360 }}
            value={state.goldenId || ""}
            onChange={(e) => {
              const g = golden.find((x) => x.id === e.target.value);
              setState({ ...state, goldenId: g?.id || null, question: g ? g.question : state.question });
            }}
          >
            <option value="">Pick a golden-set question…</option>
            {tags.map((t) => (
              <optgroup key={t} label={t}>
                {golden.filter((g) => g.tags[0] === t).map((g) => (
                  <option key={g.id} value={g.id}>{g.id} · {g.question.slice(0, 70)}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        <textarea
          value={state.question}
          placeholder="Ask anything about the loaded documents…"
          onChange={(e) => {
            const g = golden.find((x) => x.question === e.target.value);
            setState({ ...state, question: e.target.value, goldenId: g?.id || null });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !state.running) onRun();
          }}
        />
        <div className="row wrap">
          {scope.length ? (
            <span className="pill warn">
              Searching {scope.length} selected document{scope.length > 1 ? "s" : ""} only
              <button className="btn ghost small" style={{ padding: "0 4px" }} onClick={onClearScope}>✕</button>
            </span>
          ) : (
            <span className="pill">Searching all documents</span>
          )}
          {state.goldenId && <span className="pill good">golden {state.goldenId}: the expected passage will be marked</span>}
          <span className="grow" />
          {state.running && <span className="small muted row"><span className="spinner" /> {state.phase}</span>}
          <button className="btn primary" disabled={state.running || !state.question.trim()} onClick={onRun}>
            {compare ? "Run A and B" : "Run"} <span className="tiny" style={{ opacity: 0.7 }}>⌘↵</span>
          </button>
        </div>
      </div>

      {slots.some((s) => errors[s]) && (
        <div className="col">
          {slots.map((s) => errors[s] && <div key={s} className="error"><b>{s}:</b> {errors[s]}</div>)}
        </div>
      )}

      {compare && results.A && results.B && <DiffPanel a={results.A} b={results.B} />}

      <div className={`results ${compare ? "two" : ""}`}>
        {slots.map((s) => results[s] && <RunResult key={s} slot={s} r={results[s]!} />)}
      </div>

      {!results.A && !state.running && (
        <div className="note">
          Set config A on the left (and turn on B to compare), pick or type a question, and press Run. A config whose index
          isn&apos;t built yet is built first: chunking and embedding all documents takes about 30 seconds.
        </div>
      )}
    </div>
  );
}
