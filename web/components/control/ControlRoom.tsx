"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, askStream, ensureIndex, fmtUsd } from "@/lib/api";
import type { Concept, ConceptCatalog, Config, InspectorTab, Persona, RunSettings, StageSchema, StreamEvent } from "@/lib/types";
import Catalog from "./Catalog";
import Inspector from "./Inspector";
import OptionsDrawer from "./OptionsDrawer";
import RunColumn, { type Run, type StageState } from "./RunColumn";

const PRESETS = [
  { id: "poc", label: "POC", ready: true },
  { id: "enterprise", label: "Enterprise (Phase 6)", ready: false },
  { id: "hyperscale", label: "Hyperscale (Phase 6)", ready: false },
];

/** One screen for the whole demo: concept catalog (left), run area with the live pipeline
 *  strip (centre), options drawer built from the stage schemas (right), inspector (bottom). */
export default function ControlRoom() {
  const [stages, setStages] = useState<StageSchema[] | null>(null);
  const [defaults, setDefaults] = useState<RunSettings>({});
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [catalog, setCatalog] = useState<ConceptCatalog | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  const [concept, setConcept] = useState<Concept | null>(null);
  const [question, setQuestion] = useState("");
  const [persona, setPersona] = useState("employee");
  const [compare, setCompare] = useState(false);
  const [comparePersonas, setComparePersonas] = useState<string[]>(["employee", "hr", "contractor"]);
  const [base, setBase] = useState<RunSettings>({});
  const [settings, setSettings] = useState<RunSettings>({});
  const [explain, setExplain] = useState(false);
  const [preset, setPreset] = useState("poc");

  const [runs, setRuns] = useState<Run[]>([]);
  const [selected, setSelected] = useState(0);
  const [tab, setTab] = useState<InspectorTab>("access");
  const [running, setRunning] = useState(false);
  const [auditTick, setAuditTick] = useState(0);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    Promise.all([api.stages(), api.personas(), api.concepts()])
      .then(([s, p, c]) => {
        setStages(s.stages);
        setDefaults(s.defaults);
        setPersonas(p.personas);
        setPersona(p.default);
        setCatalog(c);
        const free = c.free_run;
        const b = { ...s.defaults, ...(free?.options || {}) };
        setBase(b);
        setSettings(b);
        setQuestion(free?.question || "");
        setPersona(free?.personas?.[0] || p.default);
      })
      .catch((e) => setFatal((e as Error).message));
  }, []);

  const byId = useMemo(() => new Map(personas.map((p) => [p.id, p])), [personas]);
  const queryStages = useMemo(() => (stages || []).filter((s) => s.runs_in === "query"), [stages]);
  const card = concept?.card || null;
  const focus = card?.focus || [];

  const pick = (c: Concept | null) => {
    setConcept(c);
    const k = c?.card;
    if (c && !k) return; // a concept without a live card yet: show what it will do, keep the run area as is
    const src = k || catalog?.free_run;
    if (!src) return;
    const b = { ...defaults, ...(src.options || {}) };
    setBase(b);
    setSettings(b);
    setQuestion(src.question);
    if (src.personas.length > 1) {
      setCompare(true);
      setComparePersonas(src.personas);
    } else {
      setCompare(false);
      setPersona(src.personas[0]);
    }
    if (k?.inspector) setTab(k.inspector);
    setRuns([]);
  };

  const who = compare ? comparePersonas : [persona];

  const run = async () => {
    if (!stages || !question.trim() || running) return;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setRunning(true);
    setSelected(0);
    const fresh = (pid: string): Run => ({ persona: byId.get(pid)!, stages: {}, result: null, error: null });
    let current: Run[] = who.map(fresh);
    const update = (i: number, f: (r: Run) => Run) => {
      current = current.map((r, j) => (j === i ? f(r) : r));
      setRuns(current);
    };
    setRuns(current);

    // An index for these chunk + embedding settings must exist first (built once, free).
    try {
      await ensureIndex(settings as unknown as Config, (j) =>
        current.forEach((_, i) => update(i, (r) => ({ ...r, note: `Building index: ${j.progress.done || 0}/${j.progress.total || "?"} documents` }))));
      current.forEach((_, i) => update(i, (r) => ({ ...r, note: undefined })));
    } catch (e) {
      current.forEach((_, i) => update(i, (r) => ({ ...r, note: undefined, error: (e as Error).message })));
      setRunning(false);
      return;
    }

    const onEvent = (i: number) => (e: StreamEvent) => {
      if (e.type !== "stage") return;
      const status: StageState["status"] =
        e.status === "start" ? "running" : e.status === "blocked" ? "blocked" : e.detail?.startsWith("skipped") ? "skipped" : "done";
      update(i, (r) => ({ ...r, stages: { ...r.stages, [e.stage]: { status, ms: e.ms, detail: e.detail } } }));
    };
    await Promise.allSettled(
      who.map((pid, i) =>
        askStream({ question, config: settings, persona: pid }, onEvent(i), ac.signal)
          .then((res) => update(i, (r) => {
            const st = { ...r.stages };
            for (const s of queryStages) if (!st[s.stage]) st[s.stage] = { status: "skipped" };
            return { ...r, stages: st, result: res };
          }))
          .catch((e) => update(i, (r) => ({ ...r, error: (e as Error).message }))),
      ),
    );
    setRunning(false);
    setAuditTick((t) => t + 1);
  };

  if (fatal)
    return <div className="error" style={{ margin: 20 }}>Can&apos;t load the control room: {fatal}</div>;
  if (!stages || !catalog)
    return <div className="row muted" style={{ padding: 24 }}><span className="spinner" /> Loading the control room…</div>;

  const cost = runs.reduce((n, r) => n + (r.result?.usage.cost_usd || 0), 0);
  const togglePersona = (id: string) =>
    setComparePersonas((xs) => (xs.includes(id) ? (xs.length > 1 ? xs.filter((x) => x !== id) : xs) : xs.length >= 4 ? xs : [...xs, id]));

  return (
    <div className="cr">
      <div className="cr-bar">
        {!compare ? (
          <label className="row persona-pick">
            <span className="tiny muted">Persona</span>
            <select value={persona} onChange={(e) => setPersona(e.target.value)} style={{ width: "auto" }}>
              {personas.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <span className="tiny muted">{byId.get(persona)?.tenant ?? "no tenant"}</span>
            {(byId.get(persona)?.groups || []).map((g) => <span key={g} className="pill group">{g}</span>)}
            {byId.get(persona) && !byId.get(persona)!.has_identity && <span className="pill bad">no identity</span>}
          </label>
        ) : (
          <div className="row wrap" style={{ gap: 4 }}>
            <span className="tiny muted">Personas</span>
            {personas.map((p) => (
              <button key={p.id} className={`chip ${comparePersonas.includes(p.id) ? "on" : ""}`} onClick={() => togglePersona(p.id)}
                title={`${p.tenant ?? "no tenant"} · ${p.groups.join(", ") || "no groups"}\n${p.shows}`}>{p.name}</button>
            ))}
          </div>
        )}
        <span className="grow" />
        <label className="row small" style={{ cursor: "pointer" }} title="Run the same question as several personas side by side">
          <input type="checkbox" style={{ width: "auto" }} checked={compare} onChange={(e) => setCompare(e.target.checked)} /> Compare personas
        </label>
        <label className="row small" style={{ cursor: "pointer" }} title="A short note on every panel, for audiences new to RAG">
          <input type="checkbox" style={{ width: "auto" }} checked={explain} onChange={(e) => setExplain(e.target.checked)} /> Explain
        </label>
        <select value={preset} onChange={(e) => setPreset(e.target.value)} style={{ width: "auto" }} title="Maturity preset">
          {PRESETS.map((p) => <option key={p.id} value={p.id} disabled={!p.ready}>{p.label}</option>)}
        </select>
        <button className="btn small ghost" disabled title="Guided tours arrive in Phase 6">Guided tour</button>
      </div>

      <Catalog catalog={catalog} selected={concept?.id ?? null} onPick={pick} />

      <div className="cr-center col">
        {concept && (
          <div className="card card-pad col concept-card" style={{ gap: 6 }}>
            <div className="row">
              <span className="tiny muted">Stage {catalog.stages.find((s) => s.concepts.some((c) => c.id === concept.id))?.stage}</span>
              <h3 className="grow">{concept.name}</h3>
              {card ? <span className="pill good">live card</span> : <span className="pill">built in Phase {concept.phase}</span>}
            </div>
            {card ? (
              <>
                <div className="small"><b>Watch:</b> {card.watch}</div>
                {explain && <div className="insight">{card.explain}</div>}
              </>
            ) : (
              <div className="small col" style={{ gap: 4 }}>
                <div><b>Demo:</b> {concept.demo}</div>
                <div><b>Options to flip:</b> {concept.options}</div>
                <div><b>What changes:</b> {concept.watch}</div>
                <div className="tiny faint">This card isn&apos;t built yet. You can still run your own question below.</div>
              </div>
            )}
          </div>
        )}

        <div className="row">
          <input className="grow question" value={question} placeholder="Ask the handbook…"
            onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => e.key === "Enter" && run()} />
          <button className="btn primary" disabled={running || !question.trim()} onClick={run}>
            {running ? <><span className="spinner" /> Running</> : compare ? `Run as ${who.length}` : "Run"}
          </button>
        </div>
        {explain && (
          <div className="tiny muted">
            Each persona runs the full pipeline. The access stage sets its tenant and groups on the database session;
            retrieval then searches only the chunks those claims may read.
          </div>
        )}

        {runs.length === 0 ? (
          <div className="note">Pick a live card on the left, or ask your own question as {compare ? "these personas" : byId.get(persona)?.name}.</div>
        ) : (
          <div className="run-cols" style={{ gridTemplateColumns: `repeat(${runs.length}, minmax(0, 1fr))` }}>
            {runs.map((r, i) => (
              <RunColumn key={i} run={r} stages={queryStages} focus={focus} explain={explain}
                selected={runs.length > 1 && i === selected} onSelect={() => setSelected(i)} />
            ))}
          </div>
        )}
        {runs.some((r) => r.result) && <div className="tiny faint">This run cost {fmtUsd(cost)} in Claude calls.</div>}

        <Inspector runs={runs} selected={selected} onSelect={setSelected} tab={tab} setTab={setTab} auditTick={auditTick} />
      </div>

      <OptionsDrawer stages={stages} settings={settings} base={base} focus={focus} explain={explain}
        onChange={setSettings} onReset={() => setSettings(base)} />
    </div>
  );
}
