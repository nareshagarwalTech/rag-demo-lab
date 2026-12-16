"use client";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import { canRead, COLLECTIONS, whyHidden } from "@/lib/collections";
import type { Doc, GoldenSetSummary, Persona } from "@/lib/types";

const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);

/** The top of the Data tab: the collections, then who can read what. */
export default function DataOverview({ docs, collection, onCollection }: {
  docs: Doc[]; collection: string | null; onCollection: (c: string | null) => void;
}) {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [sets, setSets] = useState<GoldenSetSummary[]>([]);
  useEffect(() => {
    api.personas().then((p) => setPersonas(p.personas)).catch(() => {});
    api.goldenSets().then(setSets).catch(() => {});
  }, []);

  const bySource = useMemo(() => {
    const m = new Map<string, Doc[]>();
    docs.forEach((d) => m.set(d.source, [...(m.get(d.source) || []), d]));
    return m;
  }, [docs]);
  const cols = COLLECTIONS.filter((c) => bySource.has(c.id) || c.id === "upload");
  const setFor = (id: string) => {
    const slugs = new Set((bySource.get(id) || []).map((d) => d.slug));
    return sets.find((s) => s.docs?.length && s.docs.filter((x) => slugs.has(x)).length > s.docs.length / 2);
  };
  const restricted = docs.filter((d) => (d.access_groups || []).join(",") !== "all-staff" || d.tenant !== "acme");

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="card card-pad col" style={{ gap: 10 }}>
        <div>
          <h2 style={{ margin: 0 }}>The data</h2>
          <div className="small muted">
            {docs.length.toLocaleString()} documents in {cols.filter((c) => bySource.has(c.id)).length} collections. Each collection
            exists to show a different part of RAG. Every document carries a company (tenant) and access groups, and the
            database only lets a search see the documents the asker may read. Click a collection to list its documents below.
          </div>
        </div>
        <div className="coll-grid">
          {cols.map((c) => {
            const list = bySource.get(c.id) || [];
            const gs = setFor(c.id);
            return (
              <button key={c.id} className={`coll ${collection === c.id ? "active" : ""}`}
                onClick={() => onCollection(collection === c.id ? null : c.id)}>
                <div className="row" style={{ gap: 6 }}>
                  <b className="grow">{c.name}</b>
                  <span className="tiny mono">{list.length.toLocaleString()} docs · {k(list.reduce((a, d) => a + d.chars, 0))} chars</span>
                </div>
                <span className="small">{c.what}</span>
                <span className="tiny muted">{c.why}</span>
                {gs && <span className="tiny"><span className="pill good">golden set</span> {gs.n} questions with known answers</span>}
              </button>
            );
          })}
        </div>
      </div>

      <div className="card card-pad col" style={{ gap: 8 }}>
        <div>
          <h3 style={{ margin: 0 }}>Who can read what</h3>
          <div className="small muted">
            The rule, enforced by Postgres row-level security inside every search: a person reads a document only if it
            belongs to <b>their company</b> and shares <b>at least one access group</b> with them. Each cell counts the
            documents that persona can read; hover a cell to see what is hidden and why.
          </div>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="t access-matrix">
            <thead>
              <tr>
                <th>Persona</th>
                {cols.filter((c) => bySource.has(c.id)).map((c) => <th key={c.id} className="num">{c.name}</th>)}
                <th className="num">Can read</th>
              </tr>
            </thead>
            <tbody>
              {personas.map((p) => {
                let total = 0;
                return (
                  <tr key={p.id}>
                    <td style={{ minWidth: 150 }}><b>{p.name}</b>
                      <div className="tiny muted">{p.tenant ? `${p.tenant} · ${p.groups.join(", ")}` : "no identity"}</div></td>
                    {cols.filter((c) => bySource.has(c.id)).map((c) => {
                      const list = bySource.get(c.id)!;
                      const ok = list.filter((d) => canRead(p, d));
                      total += ok.length;
                      const hidden = list.filter((d) => !canRead(p, d));
                      const cls = ok.length === list.length ? "all" : ok.length === 0 ? "none" : "some";
                      return (
                        <td key={c.id} className={`num cell-${cls}`}
                          title={hidden.length ? `Hidden from ${p.name}:\n` + hidden.slice(0, 8).map((d) => `• ${d.title} (${whyHidden(p, d)})`).join("\n") + (hidden.length > 8 ? `\n…and ${hidden.length - 8} more` : "") : "Reads all of it"}>
                          {ok.length === list.length ? "all" : `${ok.length.toLocaleString()} of ${list.length.toLocaleString()}`}
                        </td>
                      );
                    })}
                    <td className="num"><b>{total.toLocaleString()}</b></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {restricted.length > 0 && (
          <details>
            <summary className="small">The {restricted.length} documents with a restricted label</summary>
            <table className="t" style={{ marginTop: 6 }}>
              <thead><tr><th>Document</th><th>Company</th><th>Groups that may read it</th><th>Who can</th></tr></thead>
              <tbody>
                {restricted.map((d) => (
                  <tr key={d.slug}>
                    <td className="small"><b>{d.title}</b></td>
                    <td className="small">{d.tenant}</td>
                    <td className="small">{(d.access_groups || []).join(", ")}</td>
                    <td className="small">{personas.filter((p) => canRead(p, d)).map((p) => p.name).join(", ") || "nobody"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </div>
    </div>
  );
}
