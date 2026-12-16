"use client";
import type { ReactNode } from "react";

/** One full-width step that collapses to a one-line summary. */
export default function Section({ n, title, summary, open, onToggle, tip, children }: {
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

