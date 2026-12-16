"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import type { AccessChange, Doc, Persona } from "@/lib/types";
import InfoTip from "./InfoTip";

type Scopes = { tenants: string[]; groups: string[]; personas: Persona[] };
let scopesCache: Promise<Scopes> | null = null;
export const loadScopes = () => (scopesCache ??= api.accessScopes());

/** Who may read a label: the same rule Postgres row-level security applies. */
export const readersOf = (personas: Persona[], tenant: string, groups: string[]) =>
  personas.filter((p) => p.tenant && p.tenant === tenant && p.groups.some((g) => groups.includes(g)));

/** Common labels, so nobody has to think in group names for the usual cases. */
export const PRESETS: { label: string; tenant: string; groups: string[] }[] = [
  { label: "All Acme staff", tenant: "acme", groups: ["all-staff"] },
  { label: "Managers and HR", tenant: "acme", groups: ["managers", "hr-confidential"] },
  { label: "HR only", tenant: "acme", groups: ["hr-confidential"] },
  { label: "Engineering", tenant: "acme", groups: ["engineering"] },
  { label: "Finance", tenant: "acme", groups: ["finance"] },
  { label: "Staff and contractors", tenant: "acme", groups: ["all-staff", "contractors"] },
  { label: "Globex staff", tenant: "globex", groups: ["all-staff"] },
];

/** Tenant + group picker with a live "who can read it" preview. Used for uploads and existing documents. */
export function LabelPicker({ tenant, groups, onChange, scopes }: {
  tenant: string; groups: string[]; onChange: (tenant: string, groups: string[]) => void; scopes: Scopes;
}) {
  const readers = readersOf(scopes.personas, tenant, groups);
  const blocked = scopes.personas.filter((p) => !readers.includes(p));
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 6 }}>
        {PRESETS.map((p) => {
          const on = p.tenant === tenant && p.groups.length === groups.length && p.groups.every((g) => groups.includes(g));
          return <button key={p.label} className={`btn small ${on ? "" : "ghost"}`} onClick={() => onChange(p.tenant, p.groups)}>{p.label}</button>;
        })}
      </div>
      <div className="row wrap" style={{ gap: 10, alignItems: "flex-start" }}>
        <label className="field" style={{ minWidth: 120 }}>
          <span>Company (tenant)</span>
          <select value={tenant} onChange={(e) => onChange(e.target.value, groups)}>
            {scopes.tenants.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <div className="field">
          <span>Groups that may read it (any one is enough)</span>
          <div className="row wrap" style={{ gap: 8 }}>
            {scopes.groups.map((g) => (
              <label key={g} className="row tiny" style={{ gap: 4 }}>
                <input type="checkbox" style={{ width: "auto" }} checked={groups.includes(g)}
                  onChange={(e) => onChange(tenant, e.target.checked ? [...groups, g] : groups.filter((x) => x !== g))} />{g}
              </label>
            ))}
          </div>
        </div>
      </div>
      <div className="small">
        {groups.length === 0 ? <span className="error">Choose at least one group: nobody could read it.</span> : <>
          <span className="pill good">can read</span> {readers.map((p) => p.name).join(", ") || "nobody"}
          {blocked.length > 0 && <> · <span className="pill">gets “I don&apos;t know”</span> {blocked.map((p) => p.name).join(", ")}</>}
        </>}
      </div>
    </div>
  );
}

/** How access works, in the terms you would use in an interview. */
export function AccessExplainer() {
  return (
    <details className="small">
      <summary>How this works technically</summary>
      <ol className="small" style={{ margin: "6px 0 0", paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 }}>
        <li><b>Label.</b> Every document has a <code>tenant</code> and an <code>access_groups</code> array (Postgres columns).
          Labels come from rules in <code>data/access/labels.yml</code>; a label set here is stored in <code>label_overrides</code> and wins over the rules, including after a restart.</li>
        <li><b>Copied down.</b> When the document is chunked, every chunk (and every summary) gets the same two columns, so the label travels with the text into every index.
          Changing a label updates the document, all its chunks in every index and its summaries in one transaction.</li>
        <li><b>Identity per request.</b> For each question the API opens a transaction, switches to the <code>lab_reader</code> role and sets
          <code> app.tenant</code> and <code>app.groups</code> from the persona (<code>SET LOCAL</code>, so it ends with the transaction).</li>
        <li><b>Row-level security.</b> A policy on <code>chunks</code> allows a row only if <code>tenant = app.tenant</code> and
          <code> access_groups &amp;&amp; app.groups</code> (the arrays share at least one group). The vector, keyword and SPLADE searches all run under it,
          so a restricted chunk is never a candidate: it cannot be ranked, sent to Claude or cited. This is pre-filtering, done by the database, not by the app or the prompt.</li>
        <li><b>Caches.</b> The answer cache is scoped by tenant and groups, and a label change drops every cached answer built from that document.</li>
        <li><b>Audit.</b> Each question logs the persona, groups, chunks used and chunks filtered (the Control room's Audit log).</li>
      </ol>
    </details>
  );
}

/** Edit an existing document's label. */
export default function AccessEditor({ doc, onSaved }: { doc: Doc; onSaved: () => void }) {
  const [scopes, setScopes] = useState<Scopes | null>(null);
  const [tenant, setTenant] = useState(doc.tenant || "acme");
  const [groups, setGroups] = useState<string[]>(doc.access_groups || []);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AccessChange | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { loadScopes().then(setScopes).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => { setTenant(doc.tenant || "acme"); setGroups(doc.access_groups || []); setResult(null); setError(null); }, [doc.slug, doc.tenant, doc.access_groups]);

  const dirty = tenant !== doc.tenant || groups.slice().sort().join() !== (doc.access_groups || []).slice().sort().join();
  const byHand = (doc.access_rule || "").startsWith("set by hand");
  const go = async (fn: () => Promise<AccessChange>) => {
    setBusy(true); setError(null);
    try { setResult(await fn()); onSaved(); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };

  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <h3 className="grow" style={{ margin: 0 }}>Who may read this document</h3>
        <InfoTip wide>
          <b>Access label</b>
          <span className="tip-row">A person sees this document only if it belongs to their company and they hold at least one of its groups.
            Others search as if it did not exist, so the same question gives them a different answer, or “I don&apos;t know”.</span>
        </InfoTip>
      </div>
      <div className="small muted">
        Now: <b>{doc.tenant}</b> · {(doc.access_groups || []).join(", ")} <span className="faint">({doc.access_rule || "default label"})</span>
      </div>
      {scopes && <LabelPicker tenant={tenant} groups={groups} scopes={scopes} onChange={(t, g) => { setTenant(t); setGroups(g); }} />}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn primary small" disabled={!dirty || !groups.length || busy} onClick={() => go(() => api.setAccess(doc.slug, tenant, groups))}>
          {busy ? <><span className="spinner" /> Saving</> : "Save access"}</button>
        {byHand && <button className="btn small ghost" disabled={busy} onClick={() => go(() => api.resetAccess(doc.slug))}
          title="Remove the label set here; the rule in data/access/labels.yml decides again">Reset to the rule</button>}
        {result && <span className="small muted">Saved: {result.chunks_updated} chunks relabelled
          {result.cached_answers_dropped ? `, ${result.cached_answers_dropped} cached answers dropped` : ""}. Applies to the next question.</span>}
      </div>
      {error && <div className="error">{error}</div>}
      <AccessExplainer />
    </div>
  );
}
