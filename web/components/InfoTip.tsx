"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { OptionSchema } from "@/lib/types";

const GAP = 6, MARGIN = 8;

/** An ⓘ that shows its content on hover or keyboard focus. The body is drawn at the top level of the
 *  page (a portal) with fixed position, placed below or above the icon and kept inside the window, so a
 *  scrolling list, drawer or card can never clip it. */
export default function InfoTip({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number; width: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    const a = anchor.current; if (!a) return;
    const r = a.getBoundingClientRect(), vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.min(wide ? 460 : 300, vw - 2 * MARGIN);
    const left = Math.max(MARGIN, Math.min(r.right - width + 10, vw - width - MARGIN));
    const below = vh - r.bottom - GAP - MARGIN, above = r.top - GAP - MARGIN;
    setPos(below >= 260 || below >= above
      ? { left, top: r.bottom + GAP, maxHeight: below, width }
      : { left, bottom: vh - r.top + GAP, maxHeight: above, width });
  }, [wide]);
  const hide = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setPos(null), 120);
  }, []);

  useEffect(() => {
    if (!pos) return;
    const close = (e: Event) => {
      if (e.target instanceof Element && e.target.closest(".infotip-body")) return;  // scrolling the tooltip itself
      setPos(null);
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => { window.removeEventListener("scroll", close, true); window.removeEventListener("resize", close); };
  }, [pos]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  return (
    <span ref={anchor} className="infotip" tabIndex={0} onClick={(e) => e.preventDefault()}
      onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}>
      <span className="infotip-i" aria-hidden>i</span>
      {pos && typeof document !== "undefined" && createPortal(
        <span className="infotip-body open" role="tooltip"
          style={{ position: "fixed", left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }}
          onMouseEnter={() => { if (timer.current) clearTimeout(timer.current); }} onMouseLeave={hide}
          onWheel={(e) => e.stopPropagation()}>
          {children}
        </span>, document.body)}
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
