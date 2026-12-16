"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, askStream, waitJob } from "@/lib/api";
import { COLLECTIONS, collectionName } from "@/lib/collections";
import type { Config, ControlResult, Doc, IndexStatus, Job, Persona, RunSettings, StageSchema, StreamEvent } from "@/lib/types";
import OptionsDrawer from "../control/OptionsDrawer";
import RunColumn, { type Run, type StageState } from "../control/RunColumn";

const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.max(1, Math.round(n / 1000))}k`);
const STEP_WORDS: Record<string, string> = { parse: "parsing", chunk: "chunking", embed: "embedding", "mask PII": "masking PII in", context: "adding context to" };

/** Pick documents (or upload your own), choose every setting the pipeline declares, build the index
 *  over exactly those documents, then ask questions against it. */
export default function BuildTab({ docs, reloadDocs }: { docs: Doc[]; reloadDocs: () => Promise<Doc[]> | void }) {
  const [stages, setStages] = useState<StageSchema[]>([]);
  const [defaults, setDefaults] = useState<RunSettings>({});
  const [production, setProduction] = useState<RunSettings>({});
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [settings, setSettings] = useState<RunSettings>({});
  const [preset, setPreset] = useState<"defaults" | "production">("defaults");
  const [selected, setSelected] = useState<string[]>([]);
  const [coll, setColl] = useState<string>("handbook");
  const [filter, setFilter] = useState("");
  const [upload, setUpload] = useState<{ job: Job | null; error: string | null; name?: string }>({ job: null, error: null });
  const [over, setOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [build, setBuild] = useState<{ job: Job | null; error: string | null; seconds?: number } | null>(null);
  const [question, setQuestion] = useState("");
  const [persona, setPersona] = useState("hr");
  const [run, setRun] = useState<Run | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api.stages(), api.architecture(), api.personas()]).then(([s, a, p]) => {
      setStages(s.stages);
      setDefaults(s.defaults);
      setProduction({ ...s.defaults, ...a.production.options });
      setSettings(s.defaults);
      setPersonas(p.personas);
    }).catch((e) => setFatal((e as Error).message));
  }, []);

  const base = preset === "production" ? production : defaults;
  const byId = useMemo(() => new Map(personas.map((p) => [p.id, p])), [personas]);
  const sel = useMemo(() => new Set(selected), [selected]);
  const selDocs = docs.filter((d) => sel.has(d.slug));
  const chars = selDocs.reduce((a, d) => a + d.chars, 0);
  const present = COLLECTIONS.filter((c) => docs.some((d) => d.source === c.id));
  const inColl = coll === "*" ? docs : docs.filter((d) => d.source === coll);
  const shown = inColl.filter((d) => (d.title + d.slug).toLowerCase().includes(filter.toLowerCase()));
  const ingestKeys = new Set(stages.filter((s) => s.runs_in === "ingest").flatMap((s) => s.options.map((o) => o.key)));
  const ingestKey = JSON.stringify([...ingestKeys].sort().map((x) => settings[x]));

  // How much of the index these settings need already exists for the chosen documents.
  useEffect(() => {
    if (!selected.length || !Object.keys(settings).length) { setStatus(null); return; }
    let live = true;
    api.indexStatus(settings as unknown as Config, selected).then((s) => live && setStatus(s)).catch(() => live && setStatus(null));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, ingestKey, build?.job?.status]);

  const doUpload = async (files: FileList | File[]) => {
    const added: string[] = [];
    for (const f of Array.from(files)) {
      setUpload({ job: null, error: null, name: f.name });
      try {
        const job = await api.upload(f);
        setUpload({ job, error: null, name: f.name });
        const res = await waitJob<{ slug: string }>(job, (j) => setUpload({ job: j, error: null, name: f.name }));
        added.push(res.slug);
      } catch (e) {
        setUpload({ job: null, error: (e as Error).message, name: f.name });
        return;
      }
    }
    await reloadDocs();
    setSelected((s) => Array.from(new Set([...s, ...added])));
    setColl("upload");
    setUpload({ job: null, error: null });
  };

  const runBuild = async () => {
    const t0 = Date.now();
    setBuild({ job: null, error: null });
    try {
      const job = await api.buildIndex(settings as unknown as Config, selected);
      setBuild({ job, error: null });
      await waitJob(job, (j) => setBuild({ job: j, error: null }));
      setBuild({ job: { ...job, status: "done" }, error: null, seconds: (Date.now() - t0) / 1000 });
    } catch (e) {
      setBuild({ job: null, error: (e as Error).message });
    }
  };

  const ask = async () => {
    if (!question.trim() || !selected.length) return;
    const p = byId.get(persona)!;
    let cur: Run = { persona: p, question, stages: {}, result: null, error: null };
    const set = (fn: (r: Run) => Run) => { cur = fn(cur); setRun(cur); };
    setRun(cur);
    try {
      const res: ControlResult = await askStream({ question, persona, config: settings, docs: selected }, (e: StreamEvent) => {
        if (e.type !== "stage") return;
        if (e.stage === "index") { set((r) => ({ ...r, note: e.detail || "building the index" })); return; }
        if (e.status === "token") { set((r) => ({ ...r, streamText: (r.streamText || "") + e.text })); return; }
        const status: StageState["status"] = e.status === "start" ? "running" : e.status === "blocked" ? "blocked" : "done";
        set((r) => ({ ...r, stages: { ...r.stages, [e.stage]: { status, ms: e.ms, detail: e.detail } } }));
      });
      set((r) => {
        const st = { ...r.stages };
        for (const s of stages) if (s.runs_in === "query" && !st[s.stage]) st[s.stage] = { status: "skipped" };
        return { ...r, stages: st, result: res, note: undefined };
      });
    } catch (e) {
      set((r) => ({ ...r, error: (e as Error).message }));
    }
  };

  if (fatal) return <div className="error" style={{ margin: 20 }}>Can&apos;t load the build view: {fatal}</div>;
  const building = build?.job?.status === "running" || (build && !build.job && !build.error);
  const p = build?.job?.progress;
  const queryStages = stages.filter((s) => s.runs_in === "query");
  const ingestStages = stages.filter((s) => s.runs_in === "ingest");
  const allIn = shown.length > 0 && shown.every((d) => sel.has(d.slug));

  return (
    <div className="build col" style={{ gap: 14 }}>
      <div className="card card-pad">
        <h2 style={{ margin: 0 }}>Build your own pipeline</h2>
        <div className="small muted">
          Choose the documents (or upload your own), choose every setting, build the index over just those documents, then ask
          questions against it. The ingest side (parse → chunk → embed → store) runs when you build; the query side runs on every question.
        </div>
      </div>

      <div className="build-grid">
        {/* ---------------- 1. documents */}
        <div className="card card-pad col" style={{ gap: 8, minWidth: 0 }}>
          <div className="row"><span className="step-num small-num">1</span><h3 className="grow" style={{ margin: 0 }}>Documents</h3>
            <span className="small"><b>{selected.length}</b> chosen · {k(chars)} chars</span></div>
          <div className={`dropzone ${over ? "over" : ""}`} onClick={() => fileRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) doUpload(e.dataTransfer.files); }}>
            <b>Upload documents</b>
            <div className="small">Drop PDF or Markdown files, or click to choose. They are parsed, added and chosen.</div>
            <input ref={fileRef} type="file" accept=".pdf,.md,.markdown,.txt" multiple hidden
              onChange={(e) => { if (e.target.files?.length) doUpload(e.target.files); e.target.value = ""; }} />
          </div>
          {upload.job && <div className="note row"><span className="spinner" /><span className="grow ellipsis">{upload.name}: {upload.job.progress.detail || "uploading"}</span></div>}
          {upload.error && <div className="error">{upload.name}: {upload.error}</div>}
          <div className="row" style={{ gap: 6 }}>
            <select value={coll} onChange={(e) => setColl(e.target.value)} style={{ width: "auto" }}>
              <option value="*">All collections ({docs.length.toLocaleString()})</option>
              {present.map((c) => <option key={c.id} value={c.id}>{c.name} ({docs.filter((d) => d.source === c.id).length})</option>)}
            </select>
            <input type="text" placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          </div>
          <div className="row small">
            <button className="btn small ghost" disabled={!shown.length}
              onClick={() => setSelected(allIn ? selected.filter((s) => !shown.some((d) => d.slug === s))
                                               : Array.from(new Set([...selected, ...shown.map((d) => d.slug)])))}>
              {allIn ? "Unchoose these" : `Choose all ${shown.length.toLocaleString()} shown`}</button>
            <span className="grow" />
            {selected.length > 0 && <button className="btn small ghost" onClick={() => setSelected([])}>Clear all</button>}
          </div>
          <div className="doclist" style={{ maxHeight: 420 }}>
            {shown.slice(0, 400).map((d) => (
              <label key={d.slug} className={`docitem ${sel.has(d.slug) ? "active" : ""}`}>
                <input type="checkbox" checked={sel.has(d.slug)}
                  onChange={(e) => setSelected(e.target.checked ? [...selected, d.slug] : selected.filter((s) => s !== d.slug))} />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="ellipsis small"><b>{d.title}</b></div>
                  <div className="tiny muted ellipsis">{collectionName(d.source)} · {d.kind.toUpperCase()} · {k(d.chars)} chars
                    {d.kind === "pdf" && d.meta.pages ? ` · ${d.meta.pages} pages` : ""}
                    {d.access_groups && d.access_groups.join(",") !== "all-staff" ? ` · ${d.access_groups.join(", ")}` : ""}</div>
                </div>
              </label>
            ))}
            {shown.length > 400 && <div className="tiny muted">First 400 of {shown.length.toLocaleString()} shown: filter to find more.</div>}
            {!shown.length && <div className="tiny muted">{coll === "upload" ? "No uploads yet: drop a file above." : "Nothing matches."}</div>}
          </div>
        </div>

        {/* ---------------- 2. settings */}
        <div className="card card-pad col" style={{ gap: 8, minWidth: 0 }}>
          <div className="row"><span className="step-num small-num">2</span><h3 className="grow" style={{ margin: 0 }}>Settings</h3>
            <select value={preset} style={{ width: "auto" }} title="Start from a preset, then change anything"
              onChange={(e) => { const v = e.target.value as "defaults" | "production"; setPreset(v); setSettings(v === "production" ? production : defaults); }}>
              <option value="defaults">Start from: lab defaults</option>
              <option value="production">Start from: production setup</option>
            </select></div>
          <div className="tiny muted">
            Every option each pipeline step declares. <b>Ingest</b> settings (marked “index”) decide how the index is built;
            the rest apply to each question and need no rebuild.
          </div>
          <div className="build-drawer">
            <OptionsDrawer stages={[...ingestStages, ...queryStages]} settings={settings} base={base}
              focus={ingestStages.map((s) => s.stage)} explain={false}
              onChange={setSettings} onReset={() => setSettings(base)} />
          </div>
        </div>

        {/* ---------------- 3 + 4. build and ask */}
        <div className="col" style={{ gap: 14, minWidth: 0 }}>
          <div className="card card-pad col" style={{ gap: 8 }}>
            <div className="row"><span className="step-num small-num">3</span><h3 className="grow" style={{ margin: 0 }}>Build the index</h3></div>
            <div className="small">
              Runs the ingest pipeline over the {selected.length.toLocaleString()} chosen document{selected.length === 1 ? "" : "s"}:
              {" "}{ingestStages.map((s) => s.title).join(" → ")}. Local and free; documents already built with these settings are reused.
            </div>
            {status && (
              <div className="row wrap small" style={{ gap: 8 }}>
                <span className={`pill ${status.ready ? "good" : "warn"}`}>
                  {status.ready ? "ready" : `${status.indexed_documents} of ${status.documents} documents built`}
                </span>
                <span>{status.chunks.toLocaleString()} chunks</span>
                <span className="mono tiny faint" title="The index these settings use">{status.key}</span>
              </div>
            )}
            <div className="row" style={{ gap: 8 }}>
              <button className="btn primary" disabled={!selected.length || !!building || status?.ready} onClick={runBuild}>
                {building ? <><span className="spinner" /> Building</> : status?.ready ? "Built" : "Build index"}
              </button>
              {!selected.length && <span className="small muted">Choose documents first.</span>}
              {build?.seconds != null && !building && <span className="small muted">Finished in {build.seconds.toFixed(0)} s.</span>}
            </div>
            {building && p && (
              <div className="note small">
                {p.step ? `${STEP_WORDS[p.step] || p.step} ${p.doc || ""}` : p.detail || "starting"}
                {p.total ? ` · ${p.done ?? 0} of ${p.total} documents` : ""}
                {p.total ? <div className="bar"><div style={{ width: `${Math.round(((p.done ?? 0) / p.total) * 100)}%` }} /></div> : null}
              </div>
            )}
            {build?.error && <div className="error">{build.error}</div>}
          </div>

          <div className="card card-pad col" style={{ gap: 8 }}>
            <div className="row"><span className="step-num small-num">4</span><h3 className="grow" style={{ margin: 0 }}>Ask</h3></div>
            <div className="small muted">Searches only the chosen documents, with the settings above, as the persona you pick.
              An index that isn&apos;t built yet is built first.</div>
            <textarea rows={2} value={question} placeholder="Ask a question about the chosen documents"
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }} />
            <div className="row" style={{ gap: 8 }}>
              <select value={persona} onChange={(e) => setPersona(e.target.value)} style={{ width: "auto" }}>
                {personas.map((x) => <option key={x.id} value={x.id}>as {x.name}</option>)}
              </select>
              <span className="grow" />
              <button className="btn primary" disabled={!question.trim() || !selected.length || (!!run && !run.result && !run.error)} onClick={ask}>
                {run && !run.result && !run.error ? <><span className="spinner" /> Running</> : "Run"}
              </button>
            </div>
            {run && (
              <RunColumn run={run} stages={queryStages} focus={[]} explain={false} selected={false} onSelect={() => undefined} settings={settings} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
