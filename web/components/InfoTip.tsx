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
    <InfoTip wide={notes.length > 2}>
      <b>{o.label}</b>
      <span className="tip-row"><span className="tip-k">What</span>{o.help}</span>
      {o.when && <span className="tip-row"><span className="tip-k">When</span>{o.when}</span>}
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
