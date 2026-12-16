"use client";
import { useCallback, useEffect, useState } from "react";
import AskTab, { type AskState } from "@/components/AskTab";
import ConfigCard from "@/components/ConfigCard";
import ControlRoom from "@/components/control/ControlRoom";
import ArchitectureTab from "@/components/architecture/ArchitectureTab";
import OverviewTab from "@/components/overview/OverviewTab";
import DocumentsTab from "@/components/DocumentsTab";
import EvalTab, { type EvalState } from "@/components/EvalTab";
import ExperimentTab from "@/components/experiment/ExperimentTab";
import { api, ensureIndex, PHOENIX } from "@/lib/api";
import type { AskResult, Config, Doc, GoldenQ, GoldenSetSummary, Job, Options, Slot } from "@/lib/types";

type Tab = "overview" | "control" | "architecture" | "experiment" | "ask" | "documents" | "evaluate";
type Build = { job: Job | null; error: string | null };

const pick = (d: Options["defaults"]): Config => ({
  chunker: d.chunker, chunk_chars: d.chunk_chars, chunk_overlap: d.chunk_overlap,
  embed_model: d.embed_model, top_k: d.top_k, model: d.model, effort: d.effort,
});

export default function Home() {
  const [tab, setTab] = useState<Tab>("overview");
  const [openCard, setOpenCard] = useState<{ id: string; n: number } | undefined>(undefined);
  const [theme, setTheme] = useState("light");
  const [options, setOptions] = useState<Options | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [configs, setConfigs] = useState<Record<Slot, Config> | null>(null);
  const [compare, setCompare] = useState(false);
  const [builds, setBuilds] = useState<Record<Slot, Build>>({ A: { job: null, error: null }, B: { job: null, error: null } });
  const [docs, setDocs] = useState<Doc[]>([]);
  const [docsVersion, setDocsVersion] = useState(0);
  const [indexTick, setIndexTick] = useState(0); // bumped when a run or eval may have built an index
  const [scope, setScope] = useState<string[]>([]);
  const [golden, setGolden] = useState<GoldenQ[]>([]);
  const [goldenSets, setGoldenSets] = useState<GoldenSetSummary[]>([]);
  const [goldenSetId, setGoldenSetId] = useState<number | null>(null);
  const [ask, setAsk] = useState<AskState>({ score: true, judge: "claude-sonnet-5-5", question: "", goldenId: null, running: false, phase: "", results: {}, errors: {} });
  const [evals, setEvals] = useState<EvalState>({ retrieval: {}, answers: {} });

  useEffect(() => {
    setTheme(document.documentElement.dataset.theme || "light");
    api.goldenSets().then(setGoldenSets).catch(() => {});
    Promise.all([api.options(), api.golden()])
      .then(([o, g]) => {
        setOptions(o);
        setGolden(g);
        const d = pick(o.defaults);
        setConfigs({ A: d, B: { ...d } });
      })
      .catch((e) => setFatal((e as Error).message));
  }, []);

  const reloadDocs = useCallback(
    () => api.documents().then((d) => { setDocs(d); setDocsVersion((v) => v + 1); return d; }).catch(() => [] as Doc[]),
    [],
  );
  useEffect(() => { reloadDocs(); }, [reloadDocs]);

  const pickGoldenSet = (id: number | null) => {
    setGoldenSetId(id);
    setAsk((a) => ({ ...a, goldenId: null }));
    api.golden(id).then(setGolden).catch(() => setGolden([]));
  };

  const toggleTheme = () => {
    const t = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = t;
    localStorage.setItem("rag-lab-theme", t);
    setTheme(t);
  };

  const build = async (s: Slot) => {
    if (!configs) return;
    setBuilds((b) => ({ ...b, [s]: { job: null, error: null } }));
    try {
      await ensureIndex(configs[s], (j) => setBuilds((b) => ({ ...b, [s]: { job: j, error: null } })));
      setBuilds((b) => ({ ...b, [s]: { job: null, error: null } }));
    } catch (e) {
      setBuilds((b) => ({ ...b, [s]: { job: null, error: (e as Error).message } }));
    }
  };

  const run = async () => {
    if (!configs) return;
    const slots: Slot[] = compare ? ["A", "B"] : ["A"];
    const base = { ...ask, running: true, errors: {}, results: {} as Partial<Record<Slot, AskResult>> };
    setAsk({ ...base, phase: "Checking indexes" });
    // Build any missing index first (same key for A and B is built once).
    const keys = new Set<string>();
    for (const s of slots) {
      const c = configs[s];
      const k = JSON.stringify([c.chunker, c.chunk_chars, c.chunk_overlap, c.embed_model]);
      if (keys.has(k)) continue;
      keys.add(k);
      try {
        await ensureIndex(c, (j) => {
          setBuilds((b) => ({ ...b, [s]: { job: j, error: null } }));
          setAsk({ ...base, phase: `Building index ${s}: ${j.progress.done || 0}/${j.progress.total || "?"} docs` });
        });
        setBuilds((b) => ({ ...b, [s]: { job: null, error: null } }));
      } catch (e) {
        setAsk({ ...base, running: false, phase: "", errors: { [s]: (e as Error).message } });
        return;
      }
    }
    setAsk({ ...base, phase: compare ? "Running A and B" : "Running" });
    const out = await Promise.allSettled(slots.map((s) => api.ask(ask.question, configs[s], scope, ask.goldenId, goldenSetId, ask.score, ask.judge)));
    const results: Partial<Record<Slot, AskResult>> = {};
    const errors: Partial<Record<Slot, string>> = {};
    out.forEach((r, i) => {
      if (r.status === "fulfilled") results[slots[i]] = r.value;
      else errors[slots[i]] = (r.reason as Error).message;
    });
    setAsk({ ...base, running: false, phase: "", results, errors });
    setIndexTick((t) => t + 1);
  };

  if (fatal)
    return (
      <div style={{ padding: 40, maxWidth: 640 }}>
        <h2>Can&apos;t start the lab</h2>
        <p className="error" style={{ marginTop: 12 }}>{fatal}</p>
        <p className="muted">Start the stack with <code>docker compose up -d</code>, then reload.</p>
      </div>
    );
  if (!options || !configs)
    return <div style={{ padding: 40 }} className="row muted"><span className="spinner" /> Loading the lab…</div>;

  return (
    <div className={`shell ${tab === "experiment" || tab === "control" || tab === "architecture" || tab === "overview" ? "no-side" : ""} ${tab === "control" ? "full" : ""}`}>
      <header className="topbar">
        <div className="brand"><span className="dot" /> RAG Lab</div>
        <nav className="tabs">
          {(["overview", "architecture", "control", "experiment", "ask", "documents", "evaluate"] as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? "active" : ""}`}
              onClick={() => { setTab(t); if (t === "ask") api.goldenSets().then(setGoldenSets).catch(() => {}); }}>
              {t === "overview" ? "Overview" : t === "control" ? "Control room" : t === "architecture" ? "Architecture" : t === "experiment" ? "Experiment" : t === "ask" ? "Ask (A vs B)" : t === "documents" ? `Documents (${docs.length})` : "Evaluate (A vs B)"}
            </button>
          ))}
        </nav>
        <span className="spacer" />
        <a className="small" href={PHOENIX} target="_blank" rel="noreferrer">Phoenix traces ↗</a>
        <button className="icon-btn" onClick={toggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}>
          {theme === "dark" ? "☀" : "☾"}
        </button>
      </header>

      <aside className="sidebar">
        <label className="row card card-pad" style={{ cursor: "pointer", gap: 10 }}>
          <input type="checkbox" checked={compare} style={{ width: "auto" }} onChange={(e) => setCompare(e.target.checked)} />
          <div>
            <b>Compare A vs B</b>
            <div className="tiny muted">Run the same question through two configs and see what changed</div>
          </div>
        </label>
        {(compare ? (["A", "B"] as Slot[]) : (["A"] as Slot[])).map((s) => (
          <ConfigCard
            key={s}
            slot={s}
            config={configs[s]}
            other={compare ? configs[s === "A" ? "B" : "A"] : null}
            options={options}
            onChange={(c) => setConfigs({ ...configs, [s]: c })}
            build={builds[s]}
            onBuild={() => build(s)}
            refreshKey={docsVersion * 1000 + indexTick}
            extra={
              compare && s === "B" ? (
                <button className="btn small ghost" title="Copy A's settings into B" onClick={() => setConfigs({ ...configs, B: { ...configs.A } })}>
                  ← copy A
                </button>
              ) : undefined
            }
          />
        ))}
        <div className="tiny faint">
          Chunk and embedding settings need their own index (chunk + embed every document, about 30 s, free).
          Retrieval and answer settings apply instantly.
        </div>
      </aside>

      <main className="main">
        <div hidden={tab !== "control"} className="cr-host"><ControlRoom openCard={openCard} /></div>
        <div hidden={tab !== "overview"}>
          <OverviewTab onGo={(t) => setTab(t)}
            onOpenCard={(id) => { setOpenCard((o) => ({ id, n: (o?.n || 0) + 1 })); setTab("control"); }} />
        </div>
        <div hidden={tab !== "architecture"}>
          <ArchitectureTab onOpenCard={(id) => { setOpenCard((o) => ({ id, n: (o?.n || 0) + 1 })); setTab("control"); }} />
        </div>
        {tab === "experiment" && <ExperimentTab options={options} docs={docs} reloadDocs={reloadDocs} theme={theme} />}
        {tab === "ask" && (
          <AskTab state={ask} setState={setAsk} golden={golden} compare={compare} scope={scope}
            goldenSets={goldenSets} goldenSetId={goldenSetId} onGoldenSet={pickGoldenSet} options={options}
            onClearScope={() => setScope([])} onRun={run} />
        )}
        {tab === "documents" && (
          <DocumentsTab docs={docs} reloadDocs={reloadDocs} configs={configs} compare={compare}
            scope={scope} setScope={setScope} theme={theme} />
        )}
        {tab === "evaluate" && (
          <EvalTab state={evals} setState={setEvals} onIndexChange={() => setIndexTick((t) => t + 1)} configs={configs} compare={compare} options={options} theme={theme} />
        )}
      </main>
    </div>
  );
}
