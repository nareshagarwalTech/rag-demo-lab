"use client";
import { useMemo, useState } from "react";
import type { Concept, ConceptCatalog } from "@/lib/types";

/** All 75 concepts, searchable, grouped by the eight stages. Live cards load into the run area;
 *  the rest show what the plan says about them and the phase that builds them. */
export default function Catalog({ catalog, selected, onPick }: {
  catalog: ConceptCatalog;
  selected: string | null;
  onPick: (c: Concept | null) => void;
}) {
  const [q, setQ] = useState("");
  const [liveOnly, setLiveOnly] = useState(false);
  const [closed, setClosed] = useState<Record<number, boolean>>({});
  const total = catalog.stages.reduce((n, s) => n + s.concepts.length, 0);

  const stages = useMemo(() => {
    const t = q.trim().toLowerCase();
    return catalog.stages.map((s) => ({
      ...s,
      concepts: s.concepts.filter((c) =>
        (!liveOnly || c.card) &&
        (!t || `${c.name} ${c.demo} ${c.options} ${c.watch}`.toLowerCase().includes(t))),
    }));
  }, [catalog, q, liveOnly]);

  return (
    <div className="cr-catalog col">
      <div className="row">
        <h3 className="grow">Concepts</h3>
        <span className="tiny muted">{catalog.live} live · {total}</span>
      </div>
      <input placeholder="Search 75 concepts…" value={q} onChange={(e) => setQ(e.target.value)} />
      <label className="row tiny muted" style={{ cursor: "pointer" }}>
        <input type="checkbox" checked={liveOnly} style={{ width: "auto" }} onChange={(e) => setLiveOnly(e.target.checked)} />
        Live cards only
      </label>
      <button className={`concept free ${selected === null ? "active" : ""}`} onClick={() => onPick(null)}>
        <span className="grow">Free run</span>
        <span className="tiny muted">your own question</span>
      </button>
      {stages.map((s) =>
        s.concepts.length === 0 ? null : (
          <div key={s.stage} className="col" style={{ gap: 2 }}>
            <button className="stage-head" onClick={() => setClosed({ ...closed, [s.stage]: !closed[s.stage] })}>
              <span>{closed[s.stage] ? "▸" : "▾"}</span>
              <span className="grow">{s.stage}. {s.name}</span>
              <span className="tiny muted">{s.concepts.length}</span>
            </button>
            {!closed[s.stage] && s.concepts.map((c) => (
              <button key={c.id} className={`concept ${c.card ? "live" : ""} ${selected === c.id ? "active" : ""}`}
                title={c.demo} onClick={() => onPick(c)}>
                <span className="grow ellipsis">{c.name}</span>
                {c.role && <span className="role-dot" title="Changes when you switch persona">●</span>}
                {c.card ? <span className="pill good">live</span> : <span className="tiny faint">P{c.phase}</span>}
              </button>
            ))}
          </div>
        ),
      )}
      <div className="tiny faint">● changes with persona · P<i>n</i>: the phase that builds the card</div>
    </div>
  );
}
