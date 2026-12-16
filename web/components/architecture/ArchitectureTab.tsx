"use client";
import { useEffect, useMemo, useState } from "react";
import { api, askStream, fmtMs, shortModel } from "@/lib/api";
import type { ArchLayer, Architecture, ControlResult, Persona, RunSettings, StageSchema, StreamEvent } from "@/lib/types";
import CostBreakdown, { fmtCost } from "../control/CostBreakdown";
import RunColumn, { type Run, type StageState } from "../control/RunColumn";

/** The lab drawn as a production RAG system: tiers of layers, what each does and costs, and a
 *  side-by-side run of the full system against the same system without one layer. */
export default function ArchitectureTab({ onOpenCard }: { onOpenCard: (cardId: string) => void }) {
  const [arch, setArch] = useState<Architecture | null>(null);
  const [stages, setStages] = useState<StageSchema[]>([]);
  const [defaults, setDefaults] = useState<RunSettings>({});
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [layerId, setLayerId] = useState<string | null>(null);
  const [reference, setReference] = useState<Run | null>(null);
  const [pair, setPair] = useState<{ layer: string; runs: Run[]; phase: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([api.architecture(), api.stages(), api.personas()])
      .then(([a, s, p]) => {
        setArch(a);
        setStages(s.stages.filter((x) => x.runs_in === "query"));
        setDefaults(s.defaults);
        setPersonas(p.personas);
      })
      .catch((e) => setFatal((e as Error).message));
  }, []);

  const byId = useMemo(() => new Map(personas.map((p) => [p.id, p])), [personas]);
  const refCosts = useMemo(() => new Map((reference?.result?.costs?.stages || []).map((s) => [s.stage, s])), [reference]);

  if (fatal) return <div className="error" style={{ margin: 20 }}>Can&apos;t load the architecture: {fatal}</div>;
  if (!arch || !stages.length) return <div className="row muted" style={{ padding: 24 }}><span className="spinner" /> Loading…</div>;

  const production: RunSettings = { ...defaults, ...arch.production.options };
  const layer = layerId ? arch.layers[layerId] : null;

  /** One streamed run, kept in a Run so RunColumn can draw it as it goes. */
  const stream = (question: string, persona: string, config: RunSettings, set: (f: (r: Run) => Run) => void) =>
    askStream({ question, persona, config }, (e: StreamEvent) => {
      if (e.type !== "stage" || e.stage === "index") return;
      if (e.status === "token") {
        set((r) => ({ ...r, streamText: (r.streamText || "") + e.text }));
        return;
      }
      const status: StageState["status"] = e.status === "start" ? "running" : e.status === "blocked" ? "blocked" : "done";
      set((r) => ({ ...r, stages: { ...r.stages, [e.stage]: { status, ms: e.ms, detail: e.detail } } }));
    }).then((res: ControlResult) => {
      set((r) => {
        const st = { ...r.stages };
        for (const s of stages) if (!st[s.stage]) st[s.stage] = { status: "skipped" };
        return { ...r, stages: st, result: res };
      });
      return res;
    }).catch((e) => {
      set((r) => ({ ...r, error: (e as Error).message }));
      return null;
    });

  const blank = (persona: string, label: string, question: string): Run =>
    ({ persona: byId.get(persona) || { id: persona, name: persona, tenant: null, groups: [] } as unknown as Persona,
       label, question, stages: {}, result: null, error: null });

  const runReference = async () => {
    setBusy(true);
    const { question, persona } = arch.production.reference;
    setReference(blank(persona, arch.production.label, question));
    await stream(question, persona, { ...production, cache: "off" }, (f) => setReference((r) => (r ? f(r) : r)));
    setBusy(false);
  };

  const removeLayer = async (id: string, l: ArchLayer) => {
    if (!l.demo || !l.remove) return;
    setBusy(true);
    const d = l.demo;
    const withCfg: RunSettings = { ...production, ...(l.keep_cache ? {} : { cache: "off" }), ...(d.options || {}) };
    const withoutCfg: RunSettings = { ...withCfg, ...l.remove };
    const runs = [blank(d.persona, `Full production system`, d.question),
                  blank(d.persona, `Without: ${l.remove_label || l.name}`, d.question)];
    setPair({ layer: id, runs, phase: "" });
    const set = (i: number) => (f: (r: Run) => Run) =>
      setPair((p) => (p && p.layer === id ? { ...p, runs: p.runs.map((r, j) => (j === i ? f(r) : r)) } : p));
    if (l.keep_cache) await api.cacheClear().catch(() => undefined); // the cache demo starts empty
    if (d.warm) {
      setPair((p) => (p ? { ...p, phase: `Warming up: asking “${d.warm}” once so the cache has something to reuse…` } : p));
      await askStream({ question: d.warm, persona: d.persona, config: withCfg }, () => undefined).catch(() => null);
    }
    // one after the other, so neither side's latency includes the other's work
    setPair((p) => (p ? { ...p, phase: "Running the full system…" } : p));
    await stream(d.question, d.persona, withCfg, set(0));
    setPair((p) => (p ? { ...p, phase: "Running without the layer…" } : p));
    await stream(d.question, d.persona, withoutCfg, set(1));
    setPair((p) => (p ? { ...p, phase: "" } : p));
    setBusy(false);
  };

  const requestTiers = arch.tiers.filter((t) => t.id !== "platform");
  const platform = arch.tiers.find((t) => t.id === "platform");

  const layerBox = (id: string) => {
    const l = arch.layers[id];
    const st = (l.stages || []).map((s) => refCosts.get(s)).filter(Boolean);
    const ms = st.reduce((a, s) => a + (s?.ms || 0), 0);
    const usd = st.reduce((a, s) => a + (s?.total_usd || 0), 0);
    const shared = Object.entries(arch.layers)
      .filter(([k, o]) => k !== id && (o.stages || []).some((x) => (l.stages || []).includes(x)))
      .map(([, o]) => o.name).join(", ");
    return (
      <button key={id} className={`arch-layer ${layerId === id ? "selected" : ""} ${l.platform ? "platform" : ""}`}
        onClick={() => setLayerId(layerId === id ? null : id)}>
        <b>{l.name}</b>
        <span className="tiny muted">{l.component}</span>
        {st.length > 0 && (
          <span className="tiny mono arch-metric" title={shared ? `${(l.stages || []).join(", ")} stage, shared with ${shared}` : ""}>
            {fmtMs(ms)} · {fmtCost(usd)}{shared && <span className="faint"> · shared stage</span>}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="arch col" style={{ gap: 16 }}>
      <div className="card card-pad col" style={{ gap: 8 }}>
        <div className="row wrap" style={{ gap: 10 }}>
          <h2 style={{ margin: 0 }}>Production architecture</h2>
          <span className="spacer" />
          <button className="btn" disabled={busy} onClick={runReference}>
            {busy && reference && !reference.result ? <><span className="spinner" /> Running</> : "Run the reference question"}
          </button>
        </div>
        <p className="muted" style={{ margin: 0 }}>{arch.production.summary}</p>
        <div className="tiny faint">
          Click a layer for what it does, what it costs, and what happens without it. The reference question
          (“{arch.production.reference.question}”, as {byId.get(arch.production.reference.persona)?.name || arch.production.reference.persona})
          fills in each layer&apos;s measured time and cost.
        </div>
        {reference?.result?.costs && (
          <div className="row wrap tiny" style={{ gap: 12 }}>
            <b>Reference run: {fmtCost(reference.result.costs.total_usd)}</b>
            <span>{fmtMs(reference.result.timings.total_ms || 0)}</span>
            {reference.result.model && <span>answered by {shortModel(reference.result.model)}</span>}
            <span>${reference.result.costs.per_1000_usd.toFixed(2)} per 1,000 questions</span>
          </div>
        )}
        {reference?.error && <div className="error">{reference.error}</div>}
        {reference?.result?.costs && <CostBreakdown costs={reference.result.costs} stages={stages} />}
      </div>

      <div className="arch-grid">
        <div className="col" style={{ gap: 0 }}>
          <div className="arch-flow-label tiny muted">Every request flows down through these layers</div>
          {requestTiers.map((t, i) => (
            <div key={t.id} className="col" style={{ gap: 0 }}>
              <div className="arch-tier">
                <div className="arch-tier-label"><b>{t.label}</b><span className="tiny muted">{t.about}</span></div>
                <div className="arch-layers">{t.layers.map(layerBox)}</div>
              </div>
              {i < requestTiers.length - 1 && <div className="arch-arrow" aria-hidden>↓</div>}
            </div>
          ))}
          {platform && (
            <div className="arch-tier platform-tier">
              <div className="arch-tier-label"><b>{platform.label}</b><span className="tiny muted">{platform.about}</span></div>
              <div className="arch-layers">{platform.layers.map(layerBox)}</div>
            </div>
          )}
        </div>

        <div className="card card-pad col arch-detail" style={{ gap: 10 }}>
          {!layer && <div className="muted">Pick a layer on the left.</div>}
          {layer && layerId && (
            <>
              <div className="col" style={{ gap: 2 }}>
                <h3 style={{ margin: 0 }}>{layer.name}</h3>
                <span className="tiny muted">{layer.component}</span>
              </div>
              <Section title="What it does">{layer.does}</Section>
              <Section title="What it costs">{layer.cost}</Section>
              <Section title="Without it">{layer.without}</Section>
              {layer.look_for && <Section title="In the comparison, look at">{layer.look_for}</Section>}
              <div className="row wrap" style={{ gap: 8 }}>
                {layer.remove && layer.demo && (
                  <button className="btn" disabled={busy} onClick={() => removeLayer(layerId, layer)}>
                    Remove this layer: {layer.remove_label || "off"}
                  </button>
                )}
                {layer.card && <button className="btn ghost" onClick={() => onOpenCard(layer.card!)}>Open its card</button>}
              </div>
              {layer.demo && (
                <div className="tiny faint">
                  Asks “{layer.demo.question.length > 140 ? layer.demo.question.slice(0, 140) + "…" : layer.demo.question}” as{" "}
                  {byId.get(layer.demo.persona)?.name || layer.demo.persona}
                  {layer.demo.options && Object.keys(layer.demo.options).length > 0 &&
                    <>, with {Object.entries(layer.demo.options).map(([k, v]) => `${k} ${v}`).join(", ")} on both sides</>}
                  {!layer.keep_cache && <>; the answer cache is bypassed on both sides so both compute</>}.
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {pair && (
        <div className="card card-pad col" style={{ gap: 10 }}>
          <div className="row wrap" style={{ gap: 8 }}>
            <h3 style={{ margin: 0 }}>With and without: {arch.layers[pair.layer].name}</h3>
            {pair.phase && <span className="tiny muted row" style={{ gap: 6 }}><span className="spinner" /> {pair.phase}</span>}
          </div>
          <Changes runs={pair.runs} layer={arch.layers[pair.layer]} />
          <div className="arch-pair">
            {pair.runs.map((r, i) => (
              <RunColumn key={i} run={r} stages={stages} focus={arch.layers[pair.layer].stages || []}
                explain={false} selected={false} onSelect={() => undefined} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="col" style={{ gap: 2 }}>
      <span className="tiny muted" style={{ textTransform: "uppercase", letterSpacing: ".04em" }}>{title}</span>
      <span>{children}</span>
    </div>
  );
}

/** What differs between the full system and the system without the layer, as a short table. */
function Changes({ runs, layer }: { runs: Run[]; layer: ArchLayer }) {
  const [a, b] = runs.map((r) => r.result);
  if (!a || !b) return null;
  const outcome = (r: ControlResult) =>
    r.blocked ? `refused: ${r.blocked_by === "limit" ? "over a request limit" : "no identity"}`
      : r.cache?.hit ? "answered from the cache" : r.refused ? "said it doesn't know" : "answered";
  const injected = (r: ControlResult) => r.guards?.injection?.length || 0;
  const outFindings = (r: ControlResult) => r.guards?.output?.findings?.map((f) => f.kind).join(", ") || "none";
  const rows: [string, string, string, boolean][] = [];
  const add = (label: string, x: string, y: string, always = false) => {
    if (always || x !== y) rows.push([label, x, y, x !== y]);
  };
  add("Outcome", outcome(a), outcome(b), true);
  add("Answered by", a.model ? shortModel(a.model) : "no model", b.model ? shortModel(b.model) : "no model");
  add("Sources cited", String(a.citations.length), String(b.citations.length));
  add("Restricted passages sent to the model", String(a.guards?.prompt_only?.restricted_passages || 0),
      String(b.guards?.prompt_only?.restricted_passages || 0));
  add("PII values masked", String(a.guards?.pii?.masked || 0), String(b.guards?.pii?.masked || 0));
  add("Passages removed by the injection scan", String(injected(a)), String(injected(b)));
  add("Output check findings", outFindings(a), outFindings(b));
  const docs = (r: ControlResult) => [...new Set(r.retrieved.map((x) => x.title))].slice(0, 4).join("; ") || "none";
  add("Sources read", docs(a), docs(b));
  if (layer.stages?.length) {
    const own = (r: ControlResult) => {
      const st = (r.costs?.stages || []).filter((x) => layer.stages!.includes(x.stage));
      if (!st.length) return "did not run";
      return `${fmtMs(st.reduce((n, x) => n + x.ms, 0))} · ${fmtCost(st.reduce((n, x) => n + x.total_usd, 0))}`;
    };
    add("This layer's own stages (time · cost)", own(a), own(b), true);
  }
  add("Time", fmtMs(a.timings.total_ms || 0), fmtMs(b.timings.total_ms || 0), true);
  const ca = a.costs?.total_usd ?? a.usage.cost_usd, cb = b.costs?.total_usd ?? b.usage.cost_usd;
  add("Cost of the request", fmtCost(ca), fmtCost(cb), true);
  add("Per 1,000 such questions", `$${(ca * 1000).toFixed(2)}`, `$${(cb * 1000).toFixed(2)}`, true);
  return (
    <table className="tbl arch-changes">
      <thead><tr><th /><th>Full production system</th><th>Without: {layer.remove_label || layer.name}</th></tr></thead>
      <tbody>
        {rows.map(([label, x, y, diff]) => (
          <tr key={label} className={diff ? "changed" : ""}><td>{label}</td><td>{x}</td><td>{y}</td></tr>
        ))}
      </tbody>
    </table>
  );
}
