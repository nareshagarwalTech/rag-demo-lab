"use client";
import { useCardGoldenSet } from "./Stage6Panels";
import { useState } from "react";
import { api, fmtMs } from "@/lib/api";
import type { Card, EditResult, EvalVariant, OcrDemo, ParseCompare, Playground, RunSettings } from "@/lib/types";

const heat = (v: number, lo: number, hi: number) => {
  const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1)));
  return `color-mix(in srgb, var(--primary) ${Math.round((0.06 + t * 0.6) * 100)}%, transparent)`;
};

/** Type sentences, embed them, and see how close each pair is under three measures. */
export function PlaygroundPanel({ card, settings }: { card: Card; settings: RunSettings }) {
  const [text, setText] = useState((card.sentences || []).join("\n"));
  const [dims, setDims] = useState(0);
  const [measure, setMeasure] = useState<"cosine" | "l2" | "dot">("cosine");
  const [res, setRes] = useState<Playground | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await api.playground(text.split("\n"), String(settings.embed_model || ""), dims));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  const m = res ? res[measure] : null;
  const off = m ? m.flatMap((row, i) => row.filter((_, j) => j !== i)) : [];
  const [lo, hi] = off.length ? [Math.min(...off), Math.max(...off)] : [0, 1];
  const better = measure === "l2" ? "smaller = closer" : "bigger = closer";
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row" style={{ alignItems: "start", gap: 10 }}>
        <textarea className="grow" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="One sentence per line" />
        <div className="col" style={{ gap: 6, width: 190 }}>
          <label className="field"><span className="tiny muted">Dimensions</span>
            <select value={dims} onChange={(e) => setDims(Number(e.target.value))}>
              {[0, 512, 256, 128, 64, 16].map((d) => <option key={d} value={d}>{d ? `first ${d}` : "all"}</option>)}
            </select></label>
          <label className="field"><span className="tiny muted">Measure</span>
            <select value={measure} onChange={(e) => setMeasure(e.target.value as typeof measure)}>
              <option value="cosine">Cosine similarity</option><option value="l2">Euclidean distance</option><option value="dot">Dot product</option>
            </select></label>
          <button className="btn primary" onClick={go} disabled={busy}>{busy ? <><span className="spinner" /> Embedding</> : "Embed"}</button>
        </div>
      </div>
      {err && <div className="error">{err}</div>}
      {res && m && (
        <>
          <div className="tiny muted">{res.model}: {res.dims} of {res.full_dims} dimensions, {res.sentences.length} sentences in {fmtMs(res.ms)}. {better}. Vector lengths: {res.norms.map((n) => n.toFixed(2)).join(", ")}.</div>
          <div style={{ overflowX: "auto" }}>
            <table className="qtable heat">
              <thead><tr><th />{res.sentences.map((_, j) => <th key={j}>{j + 1}</th>)}</tr></thead>
              <tbody>
                {res.sentences.map((s, i) => (
                  <tr key={i}>
                    <td className="ellipsis small" style={{ maxWidth: 300 }} title={s}><b>{i + 1}</b> {s}</td>
                    {m[i].map((v, j) => {
                      const k = measure === "l2" ? hi - v + lo : v;
                      return <td key={j} className="mono tiny" style={{ background: i === j ? "transparent" : heat(k, lo, hi) }}>{i === j ? "–" : v.toFixed(3)}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details><summary className="tiny muted">First 10 numbers of each vector</summary>
            <div className="mono tiny col">{res.preview.map((p, i) => <span key={i}>{i + 1}: [{p.join(", ")}, …]</span>)}</div>
          </details>
        </>
      )}
    </div>
  );
}

/** The golden set's retrieval metrics under each variant: no Claude calls. */
export function EvalPanel({ card, settings }: { card: Card; settings: RunSettings }) {
  const setId = useCardGoldenSet(card, settings);
  const [res, setRes] = useState<EvalVariant[] | null>(null);
  const [setName, setSetName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.evalCompare((card.variants || []).map((v) => ({ label: v.label, options: { ...settings, ...(v.options || {}) } })), setId);
      setRes(r.variants);
      setSetName(r.golden_set);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  const best = res ? Math.max(...res.map((v) => v.summary.rr)) : 0;
  const tags = res && card.by_tag ? Object.keys(res[0].by_tag || {}).sort() : [];
  const pts = (a?: number, b?: number) => (a === undefined || b === undefined ? "" : `${b - a >= 0 ? "+" : ""}${Math.round((b - a) * 100)}`);
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row">
        <span className="small grow">Scores retrieval under each setting on the golden set&apos;s answerable questions with evidence quotes. Free: no Claude calls.</span>
        <button className="btn primary" onClick={go} disabled={busy || setId === null}>{busy ? <><span className="spinner" /> Evaluating</> : `Run ${card.variants?.length || 0} evals`}</button>
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <>
          <div className="tiny muted">{setName} · {res[0].summary.n} questions</div>
          <table className="qtable">
            <thead><tr><th>Setting</th><th>Recall@k</th><th>Hit rate</th><th>MRR</th><th>nDCG@k</th><th>Precision</th><th>Search time / question</th><th>Chunks</th></tr></thead>
            <tbody>
              {res.map((v) => (
                <tr key={v.label}>
                  <td><b>{v.label}</b></td>
                  <td className="mono">{(v.summary.recall * 100).toFixed(0)}%</td>
                  <td className="mono">{(v.summary.hit * 100).toFixed(0)}%</td>
                  <td className="mono">{v.summary.rr === best ? <b>{v.summary.rr.toFixed(2)}</b> : v.summary.rr.toFixed(2)}</td>
                  <td className="mono">{v.summary.ndcg !== undefined ? v.summary.ndcg.toFixed(2) : "–"}</td>
                  <td className="mono">{(v.summary.precision * 100).toFixed(0)}%</td>
                  <td className="mono">{v.ms_per_question} ms</td>
                  <td className="mono">{v.chunks.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {tags.length > 0 && (
            <>
              <b className="small">Recall@k by question tag (change against “{res[0].label}”, in points)</b>
              <table className="qtable small">
                <thead><tr><th>Tag</th><th>n</th>{res.map((v) => <th key={v.label}>{v.label}</th>)}</tr></thead>
                <tbody>
                  {tags.map((t) => (
                    <tr key={t}>
                      <td>{t}</td><td className="mono">{res[0].by_tag?.[t]?.n}</td>
                      {res.map((v, i) => {
                        const a = res[0].by_tag?.[t]?.recall, b = v.by_tag?.[t]?.recall;
                        const d = a !== undefined && b !== undefined ? b - a : 0;
                        return (
                          <td key={v.label} className="mono">
                            {b !== undefined ? `${Math.round(b * 100)}%` : "–"}
                            {i > 0 && Math.abs(d) > 1e-9 ? <span className={d > 0 ? "good" : "bad"}> ({pts(a, b)})</span> : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** One 10-K page as the plain text layer reads it and as Docling reads it. */
export function ParsePanel() {
  const [res, setRes] = useState<ParseCompare | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async (page?: number) => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await api.parseCompare(undefined, page));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap">
        <span className="small grow">The same page of Ubiquiti&apos;s FY2024 10-K, from the PDF&apos;s text layer and from Docling (layout + table structure).</span>
        {res && <button className="btn small ghost" disabled={busy || res.page <= 1} onClick={() => go(res.page - 1)}>‹ page</button>}
        {res && <span className="tiny mono">p. {res.page} / {res.pages}</span>}
        {res && <button className="btn small ghost" disabled={busy || res.page >= res.pages} onClick={() => go(res.page + 1)}>page ›</button>}
        <button className="btn" onClick={() => go()} disabled={busy}>{busy ? <><span className="spinner" /> Parsing</> : res ? "Income statement page" : "Show the income statement page"}</button>
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="two-col">
          {(["plain", "docling"] as const).map((k) => (
            <div key={k} className="col" style={{ gap: 4, minWidth: 0 }}>
              <b className="small">{k === "plain" ? "Plain text layer (pypdfium2)" : "Docling"}</b>
              <span className="tiny muted">{res.versions[k].chars.toLocaleString()} chars in the whole report
                {res.versions[k].tables != null ? ` · ${res.versions[k].tables} tables found` : ""}
                {res.versions[k].parse_seconds != null ? ` · parsed in ${res.versions[k].parse_seconds} s` : ""}</span>
              <pre className="parse-page">{res.versions[k].page_text || "(no text on this page)"}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A policy page printed to an image-only PDF, then read three ways. */
export function OcrPanel() {
  const [res, setRes] = useState<OcrDemo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await api.ocrDemo());
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  };
  const L = { text_layer: "Text layer only", docling: "Docling, OCR off", docling_ocr: "Docling + OCR (RapidOCR)" } as const;
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row">
        <span className="small grow">Prints the Acme vacation policy to a slightly skewed, image-only PDF (a scan has no text layer), then parses it three ways.</span>
        <button className="btn primary" onClick={go} disabled={busy}>{busy ? <><span className="spinner" /> Scanning and reading</> : "Scan and parse"}</button>
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="three-col">
          <div className="col" style={{ gap: 4 }}>
            <b className="small">The scan</b>
            <iframe title="scan" src={`data:application/pdf;base64,${res.pdf_b64}`} style={{ width: "100%", height: 300, border: "1px solid var(--border)" }} />
          </div>
          {(Object.keys(L) as (keyof typeof L)[]).map((k) => (
            <div key={k} className="col" style={{ gap: 4, minWidth: 0 }}>
              <b className="small">{L[k]}</b>
              <span className="tiny muted">{res.results[k].chars} chars · {res.results[k].seconds ?? "?"} s</span>
              <pre className="parse-page" style={{ height: 280 }}>{res.results[k].text || "(no text found)"}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Change a fact in one document; only that document is re-chunked and re-embedded. */
export function EditPanel({ card, settings, onRun }: { card: Card; settings: RunSettings; onRun: () => void }) {
  const e = card.edit!;
  const [find, setFind] = useState(e.find);
  const [repl, setRepl] = useState(e.replace);
  const [res, setRes] = useState<EditResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (f: () => Promise<EditResult>) => {
    setBusy(true);
    setErr(null);
    try {
      setRes(await f());
      onRun();
    } catch (x) {
      setErr((x as Error).message);
    }
    setBusy(false);
  };
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 6 }}>
        <span className="tiny muted">In <b className="mono">{e.slug}</b>, replace</span>
        <input value={find} onChange={(x) => setFind(x.target.value)} style={{ width: 220 }} />
        <span className="tiny muted">with</span>
        <input value={repl} onChange={(x) => setRepl(x.target.value)} style={{ width: 220 }} />
        <button className="btn primary" disabled={busy} onClick={() => act(() => api.editDoc(e.slug, find, repl, settings))}>Edit, re-index, ask again</button>
        <button className="btn ghost" disabled={busy} onClick={() => act(() => api.restoreDoc(e.slug, settings))}>Restore the original</button>
        {busy && <span className="spinner" />}
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="note small">
          {res.restored ? "Restored from disk. " : `Replaced ${res.replaced} occurrence${res.replaced === 1 ? "" : "s"}. `}
          Re-indexed <b>{res.reindexed_documents} document</b> ({res.chunks_added} chunks) in <b>{res.seconds} s</b>; the other {res.index_documents - res.reindexed_documents} documents
          ({(res.index_chunks - res.chunks_added).toLocaleString()} chunks) were left as they were. No model was retrained: the next answer reads the new text.
        </div>
      )}
    </div>
  );
}
