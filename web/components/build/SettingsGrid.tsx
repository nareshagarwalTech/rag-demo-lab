"use client";
import { useState } from "react";
import type { OptionSchema, RunSettings, StageSchema } from "@/lib/types";
import { OptionExplain, OptionTip } from "../InfoTip";

/** Every setting, one collapsible card per pipeline step, laid out side by side in two groups:
 *  ingest (runs when the index is built) and query (runs on every question). */
export default function SettingsGrid({ stages, settings, base, onChange }: {
  stages: StageSchema[]; settings: RunSettings; base: RunSettings; onChange: (s: RunSettings) => void;
}) {
  const withOptions = stages.filter((s) => s.options.length);
  const [open, setOpen] = useState<Set<string>>(() => new Set(["chunk", "embed", "retrieve", "rerank", "generate"]));
  const [explain, setExplain] = useState(false);
  const changed = (o: OptionSchema) => String(settings[o.key]) !== String(base[o.key]);
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const control = (o: OptionSchema) => {
    const v = settings[o.key];
    if (o.type === "int" || o.type === "float")
      return <input type="number" min={o.min} max={o.max} step={o.step ?? (o.type === "float" ? 0.05 : 1)} value={v ?? ""}
        onChange={(e) => onChange({ ...settings, [o.key]: Number(e.target.value) })} />;
    const choices = o.choices || [];
    const list = choices.some((c) => String(c.value) === String(v)) || v === undefined ? choices : [{ value: String(v), label: String(v) }, ...choices];
    return (
      <select value={String(v ?? "")} disabled={list.length < 2}
        onChange={(e) => {
          const c = list.find((x) => String(x.value) === e.target.value);
          onChange({ ...settings, [o.key]: c ? c.value : e.target.value });
        }}>
        {list.map((c) => <option key={String(c.value)} value={String(c.value)}>{c.label}</option>)}
      </select>
    );
  };

  const group = (title: string, sub: string, list: StageSchema[]) => (
    <div className="col" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}>
        <b>{title}</b><span className="small muted">{sub}</span>
      </div>
      <div className={`set-grid ${explain ? "wide" : ""}`}>
        {list.map((s) => {
          const n = s.options.filter(changed).length;
          const isOpen = open.has(s.stage);
          return (
            <div key={s.stage} className={`set-card ${isOpen ? "open" : ""} ${n ? "has-changes" : ""}`}>
              <button className="set-head" onClick={() => toggle(s.stage)} aria-expanded={isOpen}>
                <span className="chev">{isOpen ? "▾" : "▸"}</span>
                <b className="grow">{s.title}</b>
                {n > 0 && <span className="pill warn">{n} changed</span>}
                <span className="tiny faint">{s.options.length}</span>
              </button>
              {isOpen && (
                <div className="set-body">
                  <div className="tiny muted">{s.about}</div>
                  {s.options.map((o) => {
                    const cur = (o.choices || []).find((c) => String(c.value) === String(settings[o.key]));
                    return (
                      <label key={o.key} className={`field ${changed(o) ? "changed" : ""}`}>
                        <span className="row" style={{ gap: 6 }}>
                          <span className="grow">{o.label}</span>
                          {o.rebuilds_index && <span className="tiny faint" title="Changing this needs a new index">index</span>}
                          <OptionTip o={o} value={settings[o.key]} />
                        </span>
                        {control(o)}
                        {cur?.note && <span className="tiny muted">{cur.note}</span>}
                        {explain && <OptionExplain o={o} />}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  const ingest = withOptions.filter((s) => s.runs_in === "ingest");
  const query = withOptions.filter((s) => s.runs_in === "query");
  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <span className="small muted grow">Click a step to open it. Hover <span className="infotip-i inline">i</span> for what a setting does,
          when to use it and what each choice means; the selected choice is explained under its dropdown.</span>
        <label className="row small" style={{ gap: 5 }} title="Show, under every setting, its production impact, a scenario, the benefit and the cost">
          <input type="checkbox" style={{ width: "auto" }} checked={explain} onChange={(e) => setExplain(e.target.checked)} />
          Explain: production impact, scenario, benefit and cost</label>
        <button className="btn small ghost" onClick={() => setOpen(new Set(withOptions.map((s) => s.stage)))}>Expand all</button>
        <button className="btn small ghost" onClick={() => setOpen(new Set())}>Collapse all</button>
      </div>
      {group("Ingest", "runs once, when you build the index. Settings marked “index” need a rebuild.", ingest)}
      {group("Query", "runs on every question. Changes apply to the next question, no rebuild.", query)}
    </div>
  );
}
