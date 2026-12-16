"use client";
import type { ReactNode } from "react";
import type { OptionSchema, RunSettings, StageSchema } from "@/lib/types";
import { OptionExplain, OptionTip } from "../InfoTip";

/** Every option of every stage, built only from what each stage declares (GET /stages).
 *  Options the current card focuses on sit on top; changed options are marked. */
export default function OptionsDrawer({ stages, settings, base, focus, explain, onChange, onReset, children }: {
  stages: StageSchema[];
  settings: RunSettings;
  base: RunSettings; // the card's defaults: a value that differs is "changed"
  focus: string[];
  explain: boolean;
  onChange: (s: RunSettings) => void;
  onReset: () => void;
  children?: ReactNode; // shown under the header: the "measure this change" panel
}) {
  const withOptions = stages.filter((s) => s.options.length);
  const ordered = [...withOptions.filter((s) => focus.includes(s.stage)), ...withOptions.filter((s) => !focus.includes(s.stage))];
  const changed = (o: OptionSchema) => String(settings[o.key]) !== String(base[o.key]);
  const nChanged = withOptions.flatMap((s) => s.options).filter(changed).length;
  const rebuild = withOptions.flatMap((s) => s.options).some((o) => o.rebuilds_index && changed(o));

  const control = (o: OptionSchema) => {
    const v = settings[o.key];
    if (o.type === "int" || o.type === "float")
      return (
        <input type="number" min={o.min} max={o.max} step={o.step ?? (o.type === "float" ? 0.05 : 1)} value={v ?? ""}
          onChange={(e) => onChange({ ...settings, [o.key]: Number(e.target.value) })} />
      );
    const choices = o.choices || [];
    const list = choices.some((c) => c.value === v) || v === undefined ? choices : [{ value: String(v), label: String(v) }, ...choices];
    return (
      <select value={String(v ?? "")} disabled={list.length < 2}
        onChange={(e) => onChange({ ...settings, [o.key]: e.target.value })}>
        {list.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
      </select>
    );
  };

  return (
    <div className="cr-drawer col">
      <div className="row">
        <h3 className="grow">Options</h3>
        {nChanged > 0 && <span className="pill warn">{nChanged} changed</span>}
        <button className="btn small ghost" disabled={!nChanged} onClick={onReset} title="Back to the card's settings">Reset</button>
      </div>
      {children}
      {rebuild && <div className="note">A changed chunk or embedding setting needs its own index: the next run builds it first (about 30 s, free).</div>}
      {ordered.map((s) => (
        <div key={s.stage} className={`drawer-stage ${focus.includes(s.stage) ? "focus" : ""}`}>
          <div className="row">
            <b className="grow">{s.title}</b>
            <span className="tiny faint mono">{s.class}</span>
          </div>
          {explain && <div className="tiny muted">{s.about}</div>}
          {s.options.map((o) => (
            <label key={o.key} className={`field ${changed(o) ? "changed" : ""}`}>
              <span className="row" style={{ gap: 6 }}>
                <span className="grow">{o.label}</span>
                {o.rebuilds_index && <span className="tiny faint" title="Changing this needs a new index">index</span>}
                <OptionTip o={o} value={settings[o.key]} />
              </span>
              {control(o)}
              {explain && <span className="tiny muted">{o.help}</span>}
              {explain && <OptionExplain o={o} />}
              {o.phase && <span className="tiny faint">{o.phase}</span>}
            </label>
          ))}
        </div>
      ))}
      <div className="tiny faint">
        Stages with nothing to set yet: {stages.filter((s) => !s.options.length).map((s) => s.title).join(", ")}.
        The persona is set in the bar above.
      </div>
    </div>
  );
}
