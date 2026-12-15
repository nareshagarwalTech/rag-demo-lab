"use client";
import { useEffect, useState } from "react";
import { api, indexKey, shortModel } from "@/lib/api";
import type { Config, IndexStatus, Job, Options, Slot } from "@/lib/types";

type Props = {
  slot: Slot;
  config: Config;
  other?: Config | null; // the other slot's config, to highlight what differs
  options: Options;
  onChange: (c: Config) => void;
  build: { job: Job | null; error: string | null };
  onBuild: () => void;
  refreshKey: number; // bump to re-check index status (after an upload or build)
  extra?: React.ReactNode;
};

const FIELD_HELP: Record<keyof Config, string> = {
  chunker: "How documents are cut: at headings, or every N characters",
  chunk_chars: "Largest chunk, in characters (about 4 per token)",
  chunk_overlap: "Characters repeated between neighbouring pieces",
  embed_model: "Turns text into vectors (local, via Ollama)",
  top_k: "How many chunks go to Claude",
  model: "The Claude model that writes the answer",
  effort: "How hard Claude thinks before answering",
};

export default function ConfigCard({ slot, config, other, options, onChange, build, onBuild, refreshKey, extra }: Props) {
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const key = indexKey(config);

  useEffect(() => {
    let live = true;
    setStatus(null);
    const t = setTimeout(() => {
      api.indexStatus(config).then((s) => live && setStatus(s)).catch(() => live && setStatus(null));
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, refreshKey, build.job?.status]);

  const set = <K extends keyof Config>(k: K, v: Config[K]) => onChange({ ...config, [k]: v });
  const changed = (k: keyof Config) => (other ? other[k] !== config[k] : false);
  const f = (k: keyof Config, label: string, input: React.ReactNode) => (
    <label className={`field ${changed(k) ? "changed" : ""}`} title={FIELD_HELP[k]}>
      <span>{label}</span>
      {input}
    </label>
  );
  const running = build.job?.status === "running";
  const p = build.job?.progress;
  const pct = p?.total ? Math.round(((p.done || 0) / p.total) * 100) : 0;

  return (
    <div className={`card card-pad slot-${slot} col`} style={{ gap: 10 }}>
      <div className="row">
        <span className={`slot-tag ${slot}`}>{slot}</span>
        <h3 className="grow">Config {slot}</h3>
        {extra}
      </div>

      <h4>Chunk + embed</h4>
      {f(
        "chunker",
        "Chunker",
        <select value={config.chunker} onChange={(e) => set("chunker", e.target.value)}>
          {options.chunkers.map((c) => (
            <option key={c.id} value={c.id}>{c.label}</option>
          ))}
        </select>,
      )}
      <div className="grid2">
        {f(
          "chunk_chars",
          "Chunk size (chars)",
          <input type="number" min={100} step={100} value={config.chunk_chars}
            onChange={(e) => set("chunk_chars", Number(e.target.value))} />,
        )}
        {f(
          "chunk_overlap",
          "Overlap (chars)",
          <input type="number" min={0} step={50} value={config.chunk_overlap}
            onChange={(e) => set("chunk_overlap", Number(e.target.value))} />,
        )}
      </div>
      {f(
        "embed_model",
        "Embedding model",
        <select value={config.embed_model} onChange={(e) => set("embed_model", e.target.value)}>
          {Array.from(new Set([config.embed_model, ...options.embed_models])).map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>,
      )}

      <div className="small row" style={{ gap: 6 }}>
        {status ? (
          status.ready ? (
            <span className="pill good">Index ready · {status.chunks} chunks</span>
          ) : (
            <span className="pill warn">
              {status.indexed_documents ? `Index partial · ${status.indexed_documents}/${status.documents} docs` : "Index not built"}
            </span>
          )
        ) : (
          <span className="pill">Checking index…</span>
        )}
        <span className="grow" />
        {status && !status.ready && !running && (
          <button className="btn small" onClick={onBuild}>Build</button>
        )}
      </div>
      {running && (
        <div className="col" style={{ gap: 4 }}>
          <div className="progress"><div style={{ width: `${pct}%` }} /></div>
          <div className="tiny muted ellipsis">
            {p?.step === "embed" ? "Embedding" : p?.step === "chunk" ? "Chunking" : "Starting"} {p?.doc || ""} · {p?.done || 0}/{p?.total || "?"} docs
          </div>
        </div>
      )}
      {build.error && <div className="error">{build.error}</div>}

      <h4 style={{ marginTop: 4 }}>Retrieve + answer</h4>
      <div className="grid2">
        {f(
          "top_k",
          "Top-k chunks",
          <input type="number" min={1} max={50} value={config.top_k}
            onChange={(e) => set("top_k", Number(e.target.value))} />,
        )}
        {f(
          "effort",
          "Effort",
          <select value={config.effort} onChange={(e) => set("effort", e.target.value)}>
            {options.efforts.map((x) => (
              <option key={x} value={x}>{x}</option>
            ))}
          </select>,
        )}
      </div>
      {f(
        "model",
        "Claude model",
        <select value={config.model} onChange={(e) => set("model", e.target.value)}>
          {options.models.map((m) => (
            <option key={m.id} value={m.id}>
              {shortModel(m.id)} · ${m.input_per_mtok}/${m.output_per_mtok} per M tokens
            </option>
          ))}
        </select>,
      )}
      <div className="tiny faint mono ellipsis" title={key}>index: {key}</div>
    </div>
  );
}
