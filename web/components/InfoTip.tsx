"use client";
import type { ReactNode } from "react";
import type { OptionSchema } from "@/lib/types";

/** An ⓘ that shows its content on hover or keyboard focus. */
export default function InfoTip({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <span className="infotip" tabIndex={0} onClick={(e) => e.preventDefault()}>
      <span className="infotip-i" aria-hidden>i</span>
      <span className={`infotip-body ${wide ? "wide" : ""}`} role="tooltip">{children}</span>
    </span>
  );
}

/** The tooltip for one setting: what it does, when to use it, and what each choice means. */
export function OptionTip({ o, value }: { o: OptionSchema; value?: string | number }) {
  const notes = (o.choices || []).filter((c) => c.note);
  return (
    <InfoTip wide>
      <b>{o.label}</b>
      <span className="tip-row"><span className="tip-k">What</span>{o.help}</span>
      {o.when && <span className="tip-row"><span className="tip-k">When</span>{o.when}</span>}
      {o.production && <span className="tip-row"><span className="tip-k">In production</span>{o.production}</span>}
      {o.scenario && <span className="tip-row"><span className="tip-k">Scenario</span>{o.scenario}</span>}
      {o.benefit && <span className="tip-row"><span className="tip-k good-text">Benefit</span>{o.benefit}</span>}
      {o.cost && <span className="tip-row"><span className="tip-k bad-text">Cost</span>{o.cost}</span>}
      {o.type !== "choice" && (o.min !== undefined || o.max !== undefined) && (
        <span className="tip-row"><span className="tip-k">Range</span>{o.min} to {o.max}</span>
      )}
      {notes.length > 0 && (
        <span className="tip-choices">
          {notes.map((c) => (
            <span key={c.value} className={`tip-choice ${String(c.value) === String(value) ? "on" : ""}`}>
              <b>{c.label}</b>{String(c.value) === String(value) ? " (selected)" : ""}: {c.note}
            </span>
          ))}
        </span>
      )}
      {o.rebuilds_index && <span className="tip-row faint">Changing it needs a new index (built in the Build step, free).</span>}
    </InfoTip>
  );
}

/** The production view of one setting, shown inline: what it does in production, a scenario,
 *  what you gain and what you pay. */
export function OptionExplain({ o }: { o: OptionSchema }) {
  if (!o.production && !o.benefit) return null;
  return (
    <span className="opt-explain">
      {o.production && <span><b>In production.</b> {o.production}</span>}
      {o.scenario && <span><b>Scenario.</b> {o.scenario}</span>}
      <span className="opt-tradeoff">
        {o.benefit && <span className="opt-benefit"><b>Benefit</b>{o.benefit}</span>}
        {o.cost && <span className="opt-cost"><b>Cost</b>{o.cost}</span>}
      </span>
    </span>
  );
}
