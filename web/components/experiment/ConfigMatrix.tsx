"use client";
import { useEffect, useState } from "react";
import { api, indexKey, shortModel } from "@/lib/api";
import type { Config, IndexStatus, NamedConfig, Options } from "@/lib/types";
import { CFG_LETTERS } from "../Plot";

type Props = {
  configs: NamedConfig[];
  onChange: (c: NamedConfig[]) => void;
  options: Options;
  docs: string[];
  refreshKey: number;
};

const PRESETS: { label: string; name: string; patch: Partial<Config> }[] = [
  { label: "Small fixed chunks (500 / 50)", name: "Small chunks", patch: { chunker: "fixed", chunk_chars: 500, chunk_overlap: 50 } },
  { label: "Tiny fixed chunks (200 / 0)", name: "Tiny chunks", patch: { chunker: "fixed", chunk_chars: 200, chunk_overlap: 0 } },
  { label: "Large chunks (4000 / 400)", name: "Large chunks", patch: { chunker: "heading", chunk_chars: 4000, chunk_overlap: 400 } },
  { label: "bge-m3 embeddings", name: "bge-m3", patch: { embed_model: "bge-m3:latest" } },
  { label: "More context (top 12)", name: "Top 12", patch: { top_k: 12 } },
  { label: "Less context (top 2)", name: "Top 2", patch: { top_k: 2 } },
  { label: "Haiku 5.5 answers", name: "Haiku", patch: { model: "claude-haiku-5-5" } },
];

const ROWS: { key: keyof Config; label: string; help: string }[] = [
  { key: "chunker", label: "Chunker", help: "Cut at headings, or every N characters" },
  { key: "chunk_chars", label: "Chunk size (chars)", help: "Largest chunk; about 4 characters per token" },
  { key: "chunk_overlap", label: "Overlap (chars)", help: "Text repeated between neighbouring pieces" },
  { key: "embed_model", label: "Embedding model", help: "Turns text into vectors (local, Ollama)" },
  { key: "top_k", label: "Top-k chunks", help: "How many chunks go to Claude" },
  { key: "model", label: "Claude model", help: "Writes the answer" },
  { key: "effort", label: "Effort", help: "How hard Claude thinks" },
];

function useIndexStatus(c: Config, docs: string[], refreshKey: number) {
  const [s, setS] = useState<IndexStatus | null>(null);
  const key = indexKey(c) + "|" + docs.join(",");
  useEffect(() => {
    let live = true;
    setS(null);
    if (!docs.length) return;
    const t = setTimeout(() => api.indexStatus(c, docs).then((x) => live && setS(x)).catch(() => {}), 300);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refreshKey]);
  return s;
}

function StatusCell({ c, docs, refreshKey }: { c: Config; docs: string[]; refreshKey: number }) {
  const s = useIndexStatus(c, docs, refreshKey);
  if (!docs.length) return <span className="tiny muted">pick documents</span>;
  if (!s) return <span className="pill">checking…</span>;
  if (s.ready) return <span className="pill good">loaded · {s.chunks} chunks</span>;
  return <span className="pill warn">{s.indexed_documents ? `${s.indexed_documents}/${s.documents} docs` : "not loaded"}</span>;
}

/** Step 3: configs as columns, settings as rows; a cell that differs from the first config turns orange. */
export default function ConfigMatrix({ configs, onChange, options, docs, refreshKey }: Props) {
  const base = configs[0]?.config;
  const set = (i: number, patch: Partial<Config>) =>
    onChange(configs.map((c, j) => (j === i ? { ...c, config: { ...c.config, ...patch } } : c)));
  const rename = (i: number, name: string) => onChange(configs.map((c, j) => (j === i ? { ...c, name } : c)));
  const add = (name: string, patch: Partial<Config>) => {
    if (configs.length >= 4) return;
    let n = name, k = 2;
    while (configs.some((c) => c.name === n)) n = `${name} ${k++}`;
    onChange([...configs, { name: n, config: { ...(configs[0]?.config || options.defaults), ...patch } as Config }]);
  };

  const input = (i: number, key: keyof Config) => {
    const c = configs[i].config;
    const num = (v: string) => set(i, { [key]: Number(v) } as Partial<Config>);
    switch (key) {
      case "chunker":
        return <select value={c.chunker} onChange={(e) => set(i, { chunker: e.target.value })}>
          {options.chunkers.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select>;
      case "embed_model":
        return <select value={c.embed_model} onChange={(e) => set(i, { embed_model: e.target.value })}>
          {Array.from(new Set([c.embed_model, ...options.embed_models])).map((m) => <option key={m} value={m}>{m}</option>)}</select>;
      case "model":
        return <select value={c.model} onChange={(e) => set(i, { model: e.target.value })}>
          {options.models.map((m) => <option key={m.id} value={m.id}>{shortModel(m.id)}</option>)}</select>;
      case "effort":
        return <select value={c.effort} onChange={(e) => set(i, { effort: e.target.value })}>
          {options.efforts.map((x) => <option key={x} value={x}>{x}</option>)}</select>;
      default:
        return <input type="number" value={c[key] as number}
          min={key === "top_k" ? 1 : key === "chunk_chars" ? 100 : 0}
          step={key === "top_k" ? 1 : key === "chunk_chars" ? 100 : 50}
          onChange={(e) => num(e.target.value)} />;
    }
  };

  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="scroll-x">
        <table className="matrix">
          <thead>
            <tr>
              <th className="rowhead" />
              {configs.map((c, i) => (
                <th key={i} className="colhead" style={{ borderTopColor: `var(--${"abcd"[i]})`, minWidth: 170 }}>
                  <div className="row" style={{ gap: 6 }}>
                    <span className={`slot-tag ${CFG_LETTERS[i]}`}>{CFG_LETTERS[i]}</span>
                    <input type="text" value={c.name} onChange={(e) => rename(i, e.target.value)} style={{ fontWeight: 600 }} />
                  </div>
                  <div className="tiny faint" style={{ textAlign: "left", marginTop: 2, fontWeight: 400 }}>
                    {i === 0 ? "baseline: others are compared to this" : ""}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ROWS.map((r) => (
              <tr key={r.key}>
                <th className="rowhead" title={r.help}>{r.label}</th>
                {configs.map((c, i) => (
                  <td key={i} className={`cell ${i > 0 && base && c.config[r.key] !== base[r.key] ? "diff" : ""}`}>{input(i, r.key)}</td>
                ))}
              </tr>
            ))}
            <tr>
              <th className="rowhead">Index over the docs</th>
              {configs.map((c, i) => <td key={i}><StatusCell c={c.config} docs={docs} refreshKey={refreshKey} /></td>)}
            </tr>
            <tr>
              <th className="rowhead" />
              {configs.map((c, i) => (
                <td key={i}>
                  <div className="row">
                    <button className="btn small ghost" disabled={configs.length >= 4}
                      onClick={() => onChange([...configs.slice(0, i + 1), { name: `${c.name} copy`, config: { ...c.config } }, ...configs.slice(i + 1)])}>
                      Duplicate
                    </button>
                    {configs.length > 1 && (
                      <button className="btn small ghost" onClick={() => onChange(configs.filter((_, j) => j !== i))}>Remove</button>
                    )}
                  </div>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {configs.length < 4 && (
        <div className="row wrap">
          <span className="small muted">Add a config:</span>
          {PRESETS.filter((p) => !p.patch.embed_model || options.embed_models.includes(p.patch.embed_model)).map((p) => (
            <button key={p.label} className="btn small" onClick={() => add(p.name, p.patch)}>+ {p.label}</button>
          ))}
        </div>
      )}
      <div className="tiny faint">
        Presets start from config A and change one thing, so each column tests one idea. Chunk and embedding settings need their
        own index (“load”); retrieval and answer settings don&apos;t.
      </div>
    </div>
  );
}
