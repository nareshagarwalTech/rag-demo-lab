"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, askStream, waitJob } from "@/lib/api";
import { COLLECTIONS, collectionName } from "@/lib/collections";
import type { Config, ControlResult, Doc, IndexStatus, Job, Persona, RunSettings, StageSchema, StreamEvent } from "@/lib/types";
import AccessEditor, { AccessExplainer, LabelPicker, loadScopes, readersOf } from "../AccessEditor";
import InfoTip from "../InfoTip";
import RunColumn, { type Run, type StageState } from "../control/RunColumn";
import SettingsGrid from "./SettingsGrid";

const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.max(1, Math.round(n / 1000))}k`);
const STEP_WORDS: Record<string, string> = { parse: "parsing", chunk: "chunking", embed: "embedding", "mask PII": "masking PII in", context: "adding context to" };
type Scopes = Awaited<ReturnType<typeof loadScopes>>;

/** One full-width step that collapses to a one-line summary. */
function Section({ n, title, summary, open, onToggle, tip, children }: {
  n: number; title: string; summary: ReactNode; open: boolean; onToggle: () => void; tip?: ReactNode; children: ReactNode;
}) {
  return (
    <section className={`card build-sec ${open ? "open" : ""}`}>
      <div className="build-sec-head" role="button" tabIndex={0} onClick={onToggle}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }}>
        <span className="chev">{open ? "▾" : "▸"}</span>
        <span className="step-num small-num">{n}</span>
        <h3 style={{ margin: 0 }}>{title}</h3>
        {tip && <span onClick={(e) => e.stopPropagation()}>{tip}</span>}
        <span className="grow small muted ellipsis" style={{ marginLeft: 8 }}>{summary}</span>
      </div>
      {open && <div className="build-sec-body">{children}</div>}
    </section>
  );
}

/** Pick documents (or upload your own, with who may read them), choose every setting the pipeline
 *  declares, build the index over exactly those documents, then ask questions against it. */
export default function BuildTab({ docs, reloadDocs }: { docs: Doc[]; reloadDocs: () => Promise<Doc[]> | void }) {
  const [stages, setStages] = useState<StageSchema[]>([]);
  const [defaults, setDefaults] = useState<RunSettings>({});
  const [production, setProduction] = useState<RunSettings>({});
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [scopes, setScopes] = useState<Scopes | null>(null);
  const [settings, setSettings] = useState<RunSettings>({});
  const [preset, setPreset] = useState<"defaults" | "production">("defaults");
  const [open, setOpen] = useState<Record<string, boolean>>({ docs: true, settings: false, build: true, ask: true });
  const [selected, setSelected] = useState<string[]>([]);
  const [coll, setColl] = useState<string>("handbook");
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [upTenant, setUpTenant] = useState("acme");
  const [upGroups, setUpGroups] = useState<string[]>(["all-staff"]);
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
    Promise.all([api.stages(), api.architecture(), api.personas(), loadScopes()]).then(([s, a, p, sc]) => {
      setStages(s.stages);
      setDefaults(s.defaults);
      setProduction({ ...s.defaults, ...a.production.options });
      setSettings(s.defaults);
      setPersonas(p.personas);
      setScopes(sc);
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
  const nChanged = Object.keys(settings).filter((x) => String(settings[x]) !== String(base[x])).length;
  const editDoc = docs.find((d) => d.slug === editing);
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));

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
        const job = await api.upload(f, { tenant: upTenant, groups: upGroups });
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
  const restrictedChosen = selDocs.filter((d) => (d.access_groups || []).join(",") !== "all-staff" || d.tenant !== "acme").length;

  return (
    <div className="build col" style={{ gap: 12 }}>
      <div className="card card-pad row wrap" style={{ gap: 8 }}>
        <div className="grow">
          <h2 style={{ margin: 0 }}>Build your own pipeline</h2>
          <div className="small muted">Four steps, top to bottom. Click a step&apos;s title to open or close it.</div>
        </div>
        <button className="btn small ghost" onClick={() => setOpen({ docs: true, settings: true, build: true, ask: true })}>Open all</button>
        <button className="btn small ghost" onClick={() => setOpen({ docs: false, settings: false, build: false, ask: false })}>Close all</button>
      </div>

      {/* ---------------- 1. documents */}
      <Section n={1} title="Documents" open={!!open.docs} onToggle={() => toggle("docs")}
        summary={<>{selected.length.toLocaleString()} chosen · {k(chars)} chars{restrictedChosen ? ` · ${restrictedChosen} restricted` : ""}</>}
        tip={<InfoTip wide><b>Documents</b><span className="tip-row">What the assistant may answer from. The index is built over exactly
          these, and every question searches only these. Each document also carries an access label: who may read it.</span></InfoTip>}>
        <div className="build-docs">
          <div className="col" style={{ gap: 8, minWidth: 0 }}>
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
            <div className="doclist" style={{ maxHeight: 380 }}>
              {shown.slice(0, 400).map((d) => {
                const restricted = (d.access_groups || []).join(",") !== "all-staff" || d.tenant !== "acme";
                return (
                  <div key={d.slug} className={`docitem ${sel.has(d.slug) ? "active" : ""} ${editing === d.slug ? "editing" : ""}`}>
                    <input type="checkbox" checked={sel.has(d.slug)}
                      onChange={(e) => setSelected(e.target.checked ? [...selected, d.slug] : selected.filter((s) => s !== d.slug))} />
                    <div className="grow" style={{ minWidth: 0 }}>
                      <div className="ellipsis small"><b>{d.title}</b></div>
                      <div className="tiny muted ellipsis">{collectionName(d.source)} · {d.kind.toUpperCase()} · {k(d.chars)} chars
                        {d.kind === "pdf" && d.meta.pages ? ` · ${d.meta.pages} pages` : ""}</div>
                    </div>
                    <button className={`btn small ${restricted ? "" : "ghost"} access-btn`} onClick={() => setEditing(editing === d.slug ? null : d.slug)}
                      title={`Readable by ${d.tenant} · ${(d.access_groups || []).join(", ")}. Click to change who may read it.`}>
                      {restricted ? "🔒 " : ""}{(d.access_groups || []).join(", ")}{d.tenant !== "acme" ? ` @${d.tenant}` : ""}
                    </button>
                  </div>
                );
              })}
              {shown.length > 400 && <div className="tiny muted">First 400 of {shown.length.toLocaleString()} shown: filter to find more.</div>}
              {!shown.length && <div className="tiny muted">{coll === "upload" ? "No uploads yet." : "Nothing matches."}</div>}
            </div>
          </div>

          <div className="col" style={{ gap: 10, minWidth: 0 }}>
            {editDoc ? (
              <>
                <div className="row small"><b className="grow ellipsis">{editDoc.title}</b>
                  <button className="btn small ghost" onClick={() => setEditing(null)}>Close</button></div>
                <AccessEditor doc={editDoc} onSaved={() => { reloadDocs(); }} />
              </>
            ) : (
              <div className="card card-pad col" style={{ gap: 8 }}>
                <div className="row" style={{ gap: 8 }}>
                  <b className="grow">Upload documents</b>
                  <InfoTip wide><b>Upload</b><span className="tip-row">PDFs go through Docling (layout and tables); Markdown and text are read as they are.
                    The file is added to “Your uploads” and chosen. Choose who may read it first: the label is stored with the document and copied to every chunk.</span></InfoTip>
                </div>
                <div className="small muted">1. Choose who may read the files. 2. Drop them below.</div>
                {scopes && <LabelPicker tenant={upTenant} groups={upGroups} scopes={scopes} onChange={(t, g) => { setUpTenant(t); setUpGroups(g); }} />}
                <div className={`dropzone ${over ? "over" : ""}`} onClick={() => upGroups.length && fileRef.current?.click()}
                  onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
                  onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length && upGroups.length) doUpload(e.dataTransfer.files); }}>
                  <b>Drop PDF or Markdown files, or click to choose</b>
                  <div className="small">Readable by: {scopes ? readersOf(scopes.personas, upTenant, upGroups).map((x) => x.name).join(", ") || "nobody" : "…"}</div>
                  <input ref={fileRef} type="file" accept=".pdf,.md,.markdown,.txt" multiple hidden
                    onChange={(e) => { if (e.target.files?.length) doUpload(e.target.files); e.target.value = ""; }} />
                </div>
                {upload.job && <div className="note row"><span className="spinner" /><span className="grow ellipsis">{upload.name}: {upload.job.progress.detail || "uploading"}</span></div>}
                {upload.error && <div className="error">{upload.name}: {upload.error}</div>}
                <div className="tiny muted">To change who may read an existing document, click its access button in the list.</div>
                <AccessExplainer />
              </div>
            )}
          </div>
        </div>
      </Section>

      {/* ---------------- 2. settings */}
      <Section n={2} title="Settings" open={!!open.settings} onToggle={() => toggle("settings")}
        summary={<>{preset === "production" ? "production setup" : "lab defaults"}{nChanged ? ` · ${nChanged} changed` : ""} · chunker {String(settings.chunker)},
          {" "}{String(settings.chunk_chars)} chars · {String(settings.embed_model)} · {String(settings.retriever)} · reranker {String(settings.reranker)} · {String(settings.model)}</>}
        tip={<InfoTip wide><b>Settings</b><span className="tip-row">Every option each pipeline step declares (60 across 20 steps). Ingest settings decide how
          the index is built; query settings apply to each question.</span></InfoTip>}>
        <div className="row" style={{ gap: 8, marginBottom: 10 }}>
          <span className="small">Start from</span>
          <select value={preset} style={{ width: "auto" }}
            onChange={(e) => { const v = e.target.value as "defaults" | "production"; setPreset(v); setSettings(v === "production" ? production : defaults); }}>
            <option value="defaults">Lab defaults: plain RAG, every extra off</option>
            <option value="production">Production setup: hybrid, reranker, guards and caches on</option>
          </select>
          <button className="btn small ghost" disabled={!nChanged} onClick={() => setSettings(base)}>Reset changes</button>
        </div>
        <SettingsGrid stages={[...ingestStages, ...queryStages]} settings={settings} base={base} onChange={setSettings} />
      </Section>

      {/* ---------------- 3. build */}
      <Section n={3} title="Build the index" open={!!open.build} onToggle={() => toggle("build")}
        summary={status ? (status.ready ? `ready · ${status.chunks.toLocaleString()} chunks` : `${status.indexed_documents} of ${status.documents} documents built`) : "choose documents first"}
        tip={<InfoTip wide><b>Build the index</b><span className="tip-row">The ingest pipeline: parse each document, cut it into chunks, embed each chunk
          into a vector, and store chunks, vectors and keywords in Postgres with the document&apos;s access label. One index per combination of ingest settings,
          named by its key; documents already built with the same settings are reused.</span></InfoTip>}>
        <div className="col" style={{ gap: 8 }}>
          <div className="small">Runs {ingestStages.map((s) => s.title).join(" → ")} over the {selected.length.toLocaleString()} chosen
            document{selected.length === 1 ? "" : "s"}. Local and free.</div>
          {status && (
            <div className="row wrap small" style={{ gap: 8 }}>
              <span className={`pill ${status.ready ? "good" : "warn"}`}>{status.ready ? "ready" : `${status.indexed_documents} of ${status.documents} documents built`}</span>
              <span>{status.chunks.toLocaleString()} chunks</span>
              <span className="mono tiny faint" title="The index these settings use: chunker-size-overlap|embedding model">{status.key}</span>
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
      </Section>

      {/* ---------------- 4. ask */}
      <Section n={4} title="Ask" open={!!open.ask} onToggle={() => toggle("ask")}
        summary={run?.result ? `last: ${run.persona.name} · ${run.result.refused ? "I don't know" : `${run.result.citations.length} citations`}` : "ask a question as any persona"}
        tip={<InfoTip wide><b>Ask</b><span className="tip-row">Runs the query pipeline: searches only the chosen documents, only the parts the
          chosen persona may read, with the settings above. Ask the same question as two personas to see access control at work.</span></InfoTip>}>
        <div className="col" style={{ gap: 8 }}>
          <textarea rows={2} value={question} placeholder="Ask a question about the chosen documents"
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }} />
          <div className="row" style={{ gap: 8 }}>
            <select value={persona} onChange={(e) => setPersona(e.target.value)} style={{ width: "auto" }}>
              {personas.map((x) => <option key={x.id} value={x.id}>as {x.name}{x.tenant ? ` (${x.tenant} · ${x.groups.join(", ")})` : " (no identity)"}</option>)}
            </select>
            <span className="grow" />
            <button className="btn primary" disabled={!question.trim() || !selected.length || (!!run && !run.result && !run.error)} onClick={ask}>
              {run && !run.result && !run.error ? <><span className="spinner" /> Running</> : "Run"}
            </button>
          </div>
          {run && <RunColumn run={run} stages={queryStages} focus={[]} explain={false} selected={false} onSelect={() => undefined} settings={settings} />}
        </div>
      </Section>
    </div>
  );
}
