"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, estimateGrading, fmtUsd, shortModel, waitJob } from "@/lib/api";
import type { Doc, Experiment, ExperimentSummary, GoldenSetSummary, Job, NamedConfig, Options } from "@/lib/types";
import ConfigMatrix from "./ConfigMatrix";
import DocPicker from "./DocPicker";
import GoldenPanel from "./GoldenPanel";
import Results from "./Results";
import MeasureIntro, { EarlierEvaluations } from "./MeasureIntro";

type Props = { options: Options; docs: Doc[]; reloadDocs: () => Promise<Doc[]>; theme: string };
type Draft = { name: string; docs: string[]; golden_set_id: number | null; configs: NamedConfig[] };
type Kind = "load" | "retrieval" | "answers";

const fresh = (o: Options): Draft => {
  const d = {
    chunker: o.defaults.chunker, chunk_chars: o.defaults.chunk_chars, chunk_overlap: o.defaults.chunk_overlap,
    embed_model: o.defaults.embed_model, top_k: o.defaults.top_k, model: o.defaults.model, effort: o.defaults.effort,
  };
  return {
    name: "New experiment", docs: [], golden_set_id: null,
    configs: [
      { name: "Baseline", config: d },
      { name: "Small chunks", config: { ...d, chunker: "fixed", chunk_chars: 500, chunk_overlap: 50 } },
    ],
  };
};
const toDraft = (e: Experiment | ExperimentSummary): Draft => ({
  name: e.name, docs: e.docs, golden_set_id: e.golden_set_id,
  configs: e.configs.map((c) => ({ name: c.name, config: c.config })),
});
const same = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);

function Step({ n, title, sub, done, children }: { n: number; title: string; sub?: string; done?: boolean; children: React.ReactNode }) {
  return (
    <div className="step">
      <div className={`step-num ${done ? "done" : ""}`}>{done ? "✓" : n}</div>
      <div className="card card-pad col" style={{ gap: 10, minWidth: 0 }}>
        <div><h2>{title}</h2>{sub && <div className="small muted">{sub}</div>}</div>
        {children}
      </div>
    </div>
  );
}

export default function ExperimentTab({ options, docs, reloadDocs, theme }: Props) {
  const [list, setList] = useState<ExperimentSummary[]>([]);
  const [sets, setSets] = useState<GoldenSetSummary[]>([]);
  const [expId, setExpId] = useState<number | null>(null);
  const [saved, setSaved] = useState<Experiment | null>(null);
  const [draft, setDraft] = useState<Draft>(() => fresh(options));
  const [job, setJob] = useState<{ kind: Kind; job: Job } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [judge, setJudge] = useState(options.judge_model);
  const [tick, setTick] = useState(0);

  const reloadList = useCallback(() => api.experiments().then((l) => { setList(l); return l; }), []);
  const reloadSets = useCallback(() => api.goldenSets().then((s) => { setSets(s); return s; }), []);
  const loadExp = useCallback(async (id: number) => {
    const e = await api.experiment(id);
    setSaved(e);
    setExpId(id);
    setDraft(toDraft(e));
    return e;
  }, []);

  useEffect(() => {
    reloadSets();
    reloadList().then((l) => { if (l.length) loadExp(l[0].id).catch(() => {}); });
  }, [reloadList, reloadSets, loadExp]);

  const dirty = !saved || !same(draft, toDraft(saved));
  const docTitle = useCallback((slug: string) => docs.find((d) => d.slug === slug)?.title || slug, [docs]);

  const save = async (): Promise<number | null> => {
    setError(null);
    try {
      const e = expId ? await api.updateExperiment(expId, draft) : await api.createExperiment(draft);
      setSaved(e);
      setExpId(e.id);
      setDraft(toDraft(e));
      reloadList();
      return e.id;
    } catch (err) {
      setError((err as Error).message);
      return null;
    }
  };

  const run = async (kind: Kind) => {
    const id = dirty ? await save() : expId;
    if (!id) return;
    setError(null);
    try {
      const j = await api.runExperiment(id, kind, kind === "answers" ? judge : undefined);
      setJob({ kind, job: j });
      let lastCfg = -1;
      await waitJob(j, (x) => {
        setJob({ kind, job: x });
        const ci = x.progress.config_index ?? -1;
        if (ci !== lastCfg) { lastCfg = ci; setTick((t) => t + 1); }
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setJob(null);
      setTick((t) => t + 1);
      if (id) await loadExp(id);
    }
  };

  const nGolden = sets.find((s) => s.id === draft.golden_set_id)?.n ?? 0;
  const estimate = useMemo(
    () => draft.configs.map((c) => estimateGrading(c.config, judge, options, nGolden || 1)),
    [draft.configs, judge, options, nGolden],
  );
  const p = job?.job.progress;
  const progressText = p
    ? `${p.config ? `${p.config} (${(p.config_index ?? 0) + 1}/${p.configs})` : "Starting"} · ` +
      (p.phase === "load" ? `${p.step === "embed" ? "embedding" : p.step === "chunk" ? "chunking" : "loading"} ${p.doc || ""} ${p.done ?? 0}/${p.total ?? "?"} docs`
        : p.phase === "retrieval" ? `scoring retrieval ${p.done ?? 0}/${p.total ?? "?"}`
        : p.phase === "answers" ? `answering and grading ${p.done ?? 0}/${p.total ?? "?"}` : p.phase || "")
    : "";
  const ready = draft.docs.length > 0 && draft.golden_set_id != null && draft.configs.length > 0;
  const results = saved;
  const hasResults = !!results?.configs.some((c) => c.retrieval || c.answers);

  return (
    <div className="col" style={{ gap: 16, maxWidth: 1400 }}>
      <MeasureIntro sets={sets} onTemplate={(g) => {
        const f = fresh(options);
        setExpId(null); setSaved(null);
        setDraft({ ...f, name: `${g.name.split(":")[0]}: baseline vs small chunks`, docs: g.docs || [], golden_set_id: g.id });
      }} />
      <div className="card card-pad row wrap">
        <select style={{ width: 260 }} value={expId ?? ""} onChange={(e) => {
          if (e.target.value) loadExp(Number(e.target.value));
          else { setExpId(null); setSaved(null); setDraft(fresh(options)); }
        }}>
          <option value="">+ New experiment</option>
          {list.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        <input type="text" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          style={{ maxWidth: 360, fontWeight: 600 }} />
        <span className="grow" />
        {dirty ? <span className="pill warn">unsaved changes</span> : <span className="pill good">saved</span>}
        <button className="btn" disabled={!dirty} onClick={save}>Save</button>
        {expId && (
          <button className="btn ghost" onClick={async () => {
            if (!window.confirm(`Delete the experiment “${draft.name}”? Its saved results stay in Past runs.`)) return;
            await api.deleteExperiment(expId);
            setExpId(null); setSaved(null); setDraft(fresh(options));
            reloadList();
          }}>Delete</button>
        )}
      </div>
      {error && <div className="error">{error}</div>}

      <Step n={1} title="Documents" done={draft.docs.length > 0}
        sub="What the assistant may answer from. Every config is loaded over exactly these documents.">
        <DocPicker docs={docs} selected={draft.docs} onChange={(d) => setDraft({ ...draft, docs: d })} reloadDocs={reloadDocs} />
      </Step>

      <Step n={2} title="Golden set" done={draft.golden_set_id != null}
        sub="The questions every config is scored on, with the answer you expect and where in the documents it is.">
        <GoldenPanel sets={sets} reloadSets={reloadSets} selectedId={draft.golden_set_id}
          onSelect={(id) => {
            const s = sets.find((x) => x.id === id);
            // Picking a set with no documents chosen yet selects the documents it was written for.
            setDraft({ ...draft, golden_set_id: id, docs: !draft.docs.length && s?.docs ? s.docs : draft.docs });
          }}
          docs={draft.docs} docTitle={docTitle} options={options} />
      </Step>

      <Step n={3} title="Configurations" done={draft.configs.length > 1}
        sub="Two to four ways to build the pipeline. Change one thing per column to see what that one thing does.">
        <ConfigMatrix configs={draft.configs} onChange={(c) => setDraft({ ...draft, configs: c })} options={options}
          docs={draft.docs} refreshKey={tick} />
      </Step>

      <Step n={4} title="Run" done={hasResults}
        sub="Load builds each config's index over the documents (free, local). Scoring retrieval is free; grading answers calls Claude.">
        <div className="row wrap">
          <button className="btn" disabled={!draft.docs.length || !!job} onClick={() => run("load")}>1 · Load documents into every config</button>
          <button className="btn" disabled={!ready || !!job} onClick={() => run("retrieval")}>2 · Score retrieval (free)</button>
          <button className="btn primary" disabled={!ready || !!job} onClick={() => setConfirm(true)}>3 · Grade answers…</button>
          {!ready && <span className="small muted">Pick documents and a golden set first.</span>}
        </div>
        {job && <div className="note row"><span className="spinner" /> {progressText}</div>}
      </Step>

      <Step n={5} title="Results" done={false}
        sub={results ? `${results.name}: latest run per config${dirty ? " (for the last saved version)" : ""}` : undefined}>
        {results ? <Results exp={results} theme={theme} /> : <div className="note">Save and run the experiment to see results.</div>}
      </Step>

      <EarlierEvaluations />

      {confirm && (
        <div className="modal-bg" onClick={() => setConfirm(false)}>
          <div className="card card-pad col modal" style={{ gap: 12, width: "min(620px, 92vw)" }} onClick={(e) => e.stopPropagation()}>
            <h2>Grade answers</h2>
            <div className="small muted">
              Every one of the {nGolden} questions goes through each of the {draft.configs.length} configs, then Claude grades each answer:
              {" "}{nGolden * draft.configs.length * 2} Claude calls in all.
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
                {draft.configs.map((c, i) => (
                  <tr key={i}>
                    <td>{c.name} <span className="muted small">({shortModel(c.config.model)}, top {c.config.top_k})</span></td>
                    <td className="num">{fmtUsd(estimate[i].answer)}</td><td className="num">{fmtUsd(estimate[i].grade)}</td>
                    <td className="num">~{fmtUsd(estimate[i].total)}</td>
                  </tr>
                ))}
                <tr><td colSpan={3}><b>Total</b></td><td className="num"><b>~{fmtUsd(estimate.reduce((a, e) => a + e.total, 0))}</b></td></tr>
              </tbody>
            </table>
            <div className="tiny faint">An estimate from chunk size and top-k; the actual cost is shown in the results.</div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setConfirm(false)}>Cancel</button>
              <button className="btn primary" onClick={() => { setConfirm(false); run("answers"); }}>Run grading</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
