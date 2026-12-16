"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, askStream, fmtUsd } from "@/lib/api";
import type { Concept, ConceptCatalog, InspectorTab, Persona, Preset, RunSettings, StageSchema, StreamEvent, Tour, Variant } from "@/lib/types";
import { BlueGreenPanel, CostPanel, HnswPanel, IndexesPanel, LoadTestPanel, QuantPanel, RoutingPanel, ShardsPanel } from "./Stage8Panels";
import { EditPanel, EvalPanel, OcrPanel, ParsePanel, PlaygroundPanel } from "./CardPanels";
import Catalog from "./Catalog";
import Inspector from "./Inspector";
import MeasurePanel from "./MeasurePanel";
import { GoldenPanel, JudgePanel, MetricsPanel } from "./Stage6Panels";
import { ForgetPanel, PoisonPanel, RedTeamPanel } from "./Stage7Panels";
import { ScorecardPanel } from "./Stage4Panels";
import OptionsDrawer from "./OptionsDrawer";
import { fmtCost } from "./CostBreakdown";
import RunColumn, { type Run, type StageState } from "./RunColumn";


/** One screen for the whole demo: concept catalog (left), run area with the live pipeline
 *  strip (centre), options drawer built from the stage schemas (right), inspector (bottom). */
export default function ControlRoom({ openCard }: { openCard?: { id: string; n: number } } = {}) {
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
  const [presets, setPresets] = useState<Record<string, Preset>>({});
  const [tours, setTours] = useState<Record<string, Tour>>({});
  const [tour, setTour] = useState<{ id: string; step: number } | null>(null);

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
    api.presets().then(setPresets).catch(() => undefined);
    api.tours().then(setTours).catch(() => undefined);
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
    const b = { ...defaults, ...(presets[preset]?.options || {}), ...(src.options || {}) };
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
  const kind = card?.kind || "ask";
  // Columns: the card's variants (settings that differ), else one per persona.
  const columns: Variant[] = card?.variants && kind !== "eval"
    ? card.variants.map((v) => ({ ...v, persona: v.persona || card.personas[0] || persona }))
    : who.map((pid) => ({ label: "", persona: pid }));
  const asks = ["ask", "parse", "edit", "map", "cache", "poison", "forget", "routing", "bluegreen"].includes(kind);

  const conceptById = (id: string) => catalog?.stages.flatMap((s) => s.concepts).find((c) => c.id === id) || null;
  // another tab asked for a card (the Architecture tab's "Open its card")
  useEffect(() => {
    if (!openCard || !catalog) return;
    const c = conceptById(openCard.id);
    if (c) pick(c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openCard?.n, catalog]);
  const choosePreset = (id: string) => {
    setPreset(id);
    const src = card || catalog?.free_run;
    const b = { ...defaults, ...(presets[id]?.options || {}), ...(src?.options || {}) };
    setBase(b);
    setSettings(b);
  };
  const goTour = (id: string, step: number) => {
    const t = tours[id];
    if (!t || step < 0 || step >= t.stops.length) return;
    setTour({ id, step });
    pick(conceptById(t.stops[step].card));
  };
  const stop = tour ? tours[tour.id]?.stops[tour.step] : null;

  const run = async () => {
    if (!stages || !question.trim() || running) return;
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setRunning(true);
    setSelected(0);
    const fresh = (v: Variant): Run => ({ persona: byId.get(v.persona!)!, label: v.label || undefined, question: v.question,
      stages: {}, result: null, error: null });
    let current: Run[] = columns.map(fresh);
    const update = (i: number, f: (r: Run) => Run) => {
      current = current.map((r, j) => (j === i ? f(r) : r));
      setRuns(current);
    };
    setRuns(current);

    const onEvent = (i: number) => (e: StreamEvent) => {
      if (e.type !== "stage") return;
      if (e.stage === "index") { // the run builds the index it needs first (chunk + embed, free)
        update(i, (r) => ({ ...r, note: e.status === "end" ? undefined : `Building the index for these settings: ${e.detail || ""}` }));
        return;
      }
      if (e.status === "token") { // streamed answer text: shown as it is written
        update(i, (r) => ({ ...r, streamText: (r.streamText || "") + e.text,
          stages: { ...r.stages, [e.stage]: { status: "running", detail: "streaming…" } } }));
        return;
      }
      const status: StageState["status"] =
        e.status === "start" ? "running" : e.status === "blocked" ? "blocked" : e.detail?.startsWith("skipped") ? "skipped" : "done";
      update(i, (r) => ({ ...r, stages: { ...r.stages, [e.stage]: { status, ms: e.ms, detail: e.detail } } }));
    };
    if (kind === "cache") await api.cacheClear().catch(() => undefined); // each demo starts from an empty cache
    const one = (v: Variant, i: number) =>
        askStream({ question: v.question || question, config: { ...settings, ...(v.options || {}) }, persona: v.persona!,
                    history: v.history, score: !!card?.score }, onEvent(i), ac.signal)
          .then((res) => update(i, (r) => {
            const st = { ...r.stages };
            for (const s of queryStages) if (!st[s.stage]) st[s.stage] = { status: "skipped" };
            return { ...r, stages: st, result: res };
          }))
          .catch((e) => update(i, (r) => ({ ...r, error: (e as Error).message })));
    if (card?.sequential || kind === "cache") {
      for (let i = 0; i < columns.length; i++) await one(columns[i], i);
    } else {
      await Promise.allSettled(columns.map(one));
    }
    setRunning(false);
    setAuditTick((t) => t + 1);
  };

  if (fatal)
    return <div className="error" style={{ margin: 20 }}>Can&apos;t load the control room: {fatal}</div>;
  if (!stages || !catalog)
    return <div className="row muted" style={{ padding: 24 }}><span className="spinner" /> Loading the control room…</div>;

  const cost = runs.reduce((n, r) => n + (r.result?.usage.cost_usd || 0), 0);
  const compute = runs.reduce((a, r) => a + (r.result?.costs?.compute_usd || 0), 0);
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
          <input type="checkbox" style={{ width: "auto" }} checked={compare} disabled={!!card?.variants}
            onChange={(e) => setCompare(e.target.checked)} /> Compare personas
        </label>
        <label className="row small" style={{ cursor: "pointer" }} title="A short note on every panel, for audiences new to RAG">
          <input type="checkbox" style={{ width: "auto" }} checked={explain} onChange={(e) => setExplain(e.target.checked)} /> Explain
        </label>
        <select value={preset} onChange={(e) => choosePreset(e.target.value)} style={{ width: "auto" }}
          title={presets[preset]?.summary || "Maturity preset: a whole set of options at once"}>
          {(Object.keys(presets).length ? Object.entries(presets) : [["poc", { label: "POC" }] as const]).map(([id, p]) =>
            <option key={id} value={id}>{p.label}</option>)}
        </select>
        <select value={tour?.id || ""} onChange={(e) => (e.target.value ? goTour(e.target.value, 0) : setTour(null))}
          style={{ width: "auto" }} title="A guided tour walks through a set of cards in order, with a line to say at each">
          <option value="">Guided tour…</option>
          {Object.entries(tours).map(([id, t]) => <option key={id} value={id}>{t.label} ({t.stops.length} stops)</option>)}
        </select>
      </div>
      <Catalog catalog={catalog} selected={concept?.id ?? null} onPick={pick} />

      <div className="cr-center col">
        {tour && stop && (
          <div className="tour-bar row">
            <span className="pill">{tours[tour.id].label} · stop {tour.step + 1} of {tours[tour.id].stops.length}</span>
            <span className="grow" />
            <span className="small tour-say">{stop.say}</span>
            <button className="btn small ghost" disabled={tour.step === 0} onClick={() => goTour(tour.id, tour.step - 1)}>← Back</button>
            <button className="btn small primary" disabled={tour.step + 1 >= tours[tour.id].stops.length}
              onClick={() => goTour(tour.id, tour.step + 1)}>Next →</button>
            <button className="btn small ghost" onClick={() => setTour(null)}>End tour</button>
          </div>
        )}
        {preset !== "poc" && presets[preset] && (
          <div className="tiny muted" >
            <b>{presets[preset].label} preset</b>: {presets[preset].summary} The card&apos;s own options still win where they set the same thing.
          </div>
        )}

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

        {card && kind === "playground" && <PlaygroundPanel card={card} settings={settings} />}
        {card && kind === "eval" && <EvalPanel card={card} settings={settings} />}
        {card && kind === "ocr" && <OcrPanel />}
        {card && kind === "parse" && <ParsePanel />}
        {card && kind === "edit" && <EditPanel card={card} settings={settings} onRun={run} />}
        {card && kind === "golden" && <GoldenPanel card={card} settings={settings} />}
        {card && kind === "metrics" && <MetricsPanel card={card} settings={settings} persona={persona} />}
        {card && kind === "judge" && <JudgePanel card={card} />}
        {card && kind === "poison" && <PoisonPanel />}
        {card && kind === "forget" && <ForgetPanel />}
        {card && kind === "redteam" && <RedTeamPanel />}
        {card && kind === "hnsw" && <HnswPanel />}
        {card && kind === "indexes" && <IndexesPanel />}
        {card && kind === "quant" && <QuantPanel />}
        {card && kind === "shards" && <ShardsPanel />}
        {card && kind === "loadtest" && <LoadTestPanel />}
        {card && kind === "bluegreen" && <BlueGreenPanel />}
        {card && kind === "costdash" && <CostPanel />}
        {card && kind === "routing" && <RoutingPanel />}
        {card && card.scorecard && concept && <ScorecardPanel cardId={concept.id} />}

        {asks && (
          <div className="row">
            <input className="grow question" value={question} placeholder="Ask a question…"
              onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => e.key === "Enter" && run()} />
            <button className="btn primary" disabled={running || !question.trim()} onClick={run}>
              {running ? <><span className="spinner" /> Running</> : columns.length > 1 ? `Run ${columns.length} columns` : "Run"}
            </button>
          </div>
        )}
        {asks && card?.variants && (
          <div className="row wrap tiny" style={{ gap: 6 }}>
            <span className="muted">Columns:</span>
            {columns.map((v, i) => (
              <span key={i} className="pill" title={JSON.stringify(v.options || {})}>
                {v.label}{v.persona && card.personas.length > 1 ? ` · ${byId.get(v.persona)?.name}` : ""}
              </span>
            ))}
            <span className="faint">each column = the options on the right plus its own changes</span>
          </div>
        )}
        {explain && (
          <div className="tiny muted">
            Each persona runs the full pipeline. The access stage sets its tenant and groups on the database session;
            retrieval then searches only the chunks those claims may read.
          </div>
        )}

        {!asks ? null : runs.length === 0 ? (
          <div className="note">Pick a live card on the left, or ask your own question as {compare ? "these personas" : byId.get(persona)?.name}.</div>
        ) : (
          <div className="run-cols" style={{ gridTemplateColumns: `repeat(${runs.length}, minmax(0, 1fr))` }}>
            {runs.map((r, i) => (
              <RunColumn key={i} run={r} stages={queryStages} focus={focus} explain={explain} settings={settings}
                selected={runs.length > 1 && i === selected} onSelect={() => setSelected(i)} />
            ))}
          </div>
        )}
        {runs.some((r) => r.result) && <div className="tiny faint">This run cost {fmtUsd(cost)} in Claude calls{compute > 0 ? <> and {fmtCost(compute)} of compute, {fmtCost(cost + compute)} in all</> : null}.</div>}

        {asks && <Inspector runs={runs} selected={selected} onSelect={setSelected} tab={tab} setTab={setTab} auditTick={auditTick} />}
      </div>

      <OptionsDrawer stages={stages} settings={settings} base={base} focus={focus} explain={explain}
        onChange={setSettings} onReset={() => setSettings(base)}>
        <MeasurePanel base={base} settings={settings} persona={persona} />
      </OptionsDrawer>
    </div>
  );
}
