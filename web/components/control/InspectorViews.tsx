"use client";
import { SearchWaterfall } from "./Stage8Panels";
import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { BoardItem, ControlResult, DocChunks, EmbeddingMap, RunSettings } from "@/lib/types";
import type { Run } from "./RunColumn";

const LIST_COLOR: Record<string, string> = { vector: "var(--primary)", keyword: "var(--orange)", splade: "var(--violet)", summary: "var(--info)" };

/** Chunks that made it into the final context, and the expected (golden) ones, for marking lists. */
function marks(r: ControlResult) {
  const final = new Set(r.retrieved.map((h) => h.chunk_id));
  const gold = new Set(r.gold && "chunk_ids" in r.gold ? (r.gold.chunk_ids as number[]) : []);
  return { final, gold };
}

function Item({ it, final, gold, extra }: { it: BoardItem; final: Set<number>; gold: Set<number>; extra?: React.ReactNode }) {
  return (
    <div className={`board-item ${final.has(it.chunk_id) ? "final" : ""}`} title={`${it.title} › ${it.heading}\nchunk ${it.chunk_id}`}>
      <b className="mono">{it.rank}</b>
      <span className="grow ellipsis"><b>{it.title}</b> <span className="muted">› {it.heading || "(top)"}</span></span>
      {gold.has(it.chunk_id) && <span className="pill good">expected</span>}
      {extra}
      <span className="mono tiny">{it.score.toFixed(it.score < 0.1 ? 4 : 3)}</span>
    </div>
  );
}

/** Every candidate list the retrieve stage produced, then fusion, then the reranker's re-order. */
export function BoardView({ run }: { run: Run }) {
  const r = run.result;
  if (!r) return <div className="muted small">No result yet.</div>;
  const b = r.board;
  if (!b || !b.lists) return <div className="muted small">{r.blocked ? "No search ran." : "This run did not search (no RAG)."}</div>;
  const { final, gold } = marks(r);
  const t = r.transform;
  return (
    <div className="col" style={{ gap: 10 }}>
      <SearchWaterfall r={r} />
      {t && t.queries.length && (t.queries.length > 1 || t.queries[0] !== r.question) && (
        <div className="note small col" style={{ gap: 2 }}>
          <b>Searched with {t.queries.length} quer{t.queries.length > 1 ? "ies" : "y"}</b>
          {t.question !== r.question && <span>Standalone question: “{t.question}”</span>}
          {t.queries.map((q, i) => <span key={i} className="tiny">{i + 1}. {q.length > 260 ? q.slice(0, 260) + "…" : q}</span>)}
          {t.routing && <span>Routed to <b>{t.routing.corpus}</b>: {t.routing.why}</span>}
          {t.filters && <span>Filters read from the question: {Object.entries(t.filters).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}</span>}
        </div>
      )}
      <div className="row wrap tiny" style={{ gap: 8 }}>
        {b.scope_docs != null && <span className="pill">{b.scope_docs} documents in scope</span>}
        {b.postfilter_dropped != null && <span className="pill bad">post-filter dropped {b.postfilter_dropped} candidates after the search</span>}
        {b.threshold && <span className="pill warn">threshold {b.threshold.min_score}: dropped {b.threshold.dropped}</span>}
        {b.memory_store && <span className="pill">in-memory store: loaded {b.memory_store.vectors} vectors in {b.memory_store.load_ms} ms</span>}
        {b.compress && <span className="pill">compressed {b.compress.chars_before.toLocaleString()} → {b.compress.chars_after.toLocaleString()} chars</span>}
        {b.expand && <span className="pill">expanded to {b.expand.mode}: {b.expand.chars.map((c) => c.toLocaleString()).join(", ")} chars</span>}
        {b.distractors ? <span className="pill">{b.distractors} distractors added</span> : null}
        {b.long_context && <span className="pill">long context: {b.long_context.documents} whole documents, {b.long_context.chars.toLocaleString()} chars</span>}
        <span className="grow" />
        <span className="faint">highlighted = sent to Claude</span>
      </div>
      {b.splade_query_terms && (
        <div className="row wrap tiny" style={{ gap: 4 }}>
          <span className="muted">SPLADE expanded the question to:</span>
          {b.splade_query_terms.slice(0, 16).map(([w, s]) => <span key={w} className="pill" style={{ opacity: 0.4 + Math.min(s / 2.5, 0.6) }}>{w} {s.toFixed(2)}</span>)}
        </div>
      )}
      <div className="board">
        {b.lists.map((l) => (
          <div key={l.key} className="board-col">
            <div className="board-head" style={{ borderColor: LIST_COLOR[l.kind] }}>{l.name}</div>
            {l.items.slice(0, 10).map((it) => <Item key={it.chunk_id} it={it} final={final} gold={gold} />)}
            {!l.items.length && <div className="tiny muted">No matches.</div>}
          </div>
        ))}
        {b.fused?.used && (
          <div className="board-col">
            <div className="board-head" style={{ borderColor: "var(--foreground)" }}>Fused (RRF, k = {b.fused.k})</div>
            {b.fused.items.slice(0, 10).map((it) => (
              <Item key={it.chunk_id} it={it} final={final} gold={gold}
                extra={<span className="tiny mono faint" title="1 / (k + rank) in each list, summed">
                  {it.parts.map((p) => `${p.list[0]}${p.rank}`).join("+")}</span>} />
            ))}
            <div className="tiny faint">score = Σ 1 / ({b.fused.k} + rank); v = vector, k = keyword, s = SPLADE or summaries.</div>
          </div>
        )}
        {b.mmr && (
          <div className="board-col">
            <div className="board-head" style={{ borderColor: "var(--info)" }}>MMR picks (λ = {b.mmr.lambda})</div>
            {b.mmr.steps.map((s, i) => (
              <div key={s.chunk_id} className={`board-item ${final.has(s.chunk_id) ? "final" : ""}`}>
                <b className="mono">{i + 1}</b><span className="grow tiny">chunk {s.chunk_id}, was rank {s.was_rank}</span>
                <span className="tiny mono" title="Similarity to chunks already picked">redundancy {s.redundancy.toFixed(2)}</span>
              </div>
            ))}
          </div>
        )}
        {b.reranked && (
          <div className="board-col">
            <div className="board-head" style={{ borderColor: "var(--success)" }}>Reranked ({b.reranked.model}{b.rerank_ms ? `, ${b.rerank_ms} ms` : ""})</div>
            {b.reranked.items.slice(0, 10).map((it) => {
              const mv = it.was - it.rank;
              return (
                <Item key={it.chunk_id} it={it} final={final} gold={gold}
                  extra={<span className={`tiny mono ${mv > 0 ? "up" : mv < 0 ? "down" : "faint"}`} title={`was rank ${it.was}`}>
                    {mv > 0 ? `▲${mv}` : mv < 0 ? `▼${-mv}` : "="}</span>} />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** One document cut into chunks under the run's settings; the retrieved chunks are outlined. */
export function ChunksView({ run }: { run: Run }) {
  const r = run.result;
  const hits = (r?.retrieved || []).filter((h) => h.kind !== "summary" && h.kind !== "document");
  const docs = useMemo(() => [...new Set(hits.map((h) => h.doc))], [hits]);
  const [doc, setDoc] = useState<string | null>(null);
  const [data, setData] = useState<DocChunks | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const slug = doc && docs.includes(doc) ? doc : docs[0];
  const opts = (r?.config || {}) as RunSettings;
  useEffect(() => {
    if (!slug) return;
    setData(null);
    setErr(null);
    api.docChunks(slug, opts).then(setData).catch((e) => setErr((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, opts.chunker, opts.chunk_chars, opts.chunk_overlap, opts.embed_model]);
  if (!r) return <div className="muted small">No result yet.</div>;
  if (!slug) return <div className="muted small">No chunks were retrieved in this run.</div>;
  const used = new Set(hits.map((h) => h.chunk_id));
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 6 }}>
        <span className="tiny muted">Document</span>
        <select value={slug} onChange={(e) => setDoc(e.target.value)} style={{ width: "auto", maxWidth: 420 }}>
          {docs.map((d) => <option key={d} value={d}>{hits.find((h) => h.doc === d)?.title || d}</option>)}
        </select>
        {data && <span className="tiny muted">{data.chunks.length} chunks · {String(opts.chunker)} {String(opts.chunk_chars)}/{String(opts.chunk_overlap)} · purple = overlap · outlined = retrieved</span>}
      </div>
      {err && <div className="error">{err}</div>}
      {!data && !err && <div className="muted small"><span className="spinner" /> Loading…</div>}
      {data && <ChunkedText data={data} used={used} />}
    </div>
  );
}

function ChunkedText({ data, used }: { data: DocChunks; used: Set<number> }) {
  // Show the retrieved chunks with one chunk of context either side, not the whole document.
  const idx = data.chunks.map((c, i) => (c.id !== null && used.has(c.id) ? i : -1)).filter((i) => i >= 0);
  const show = new Set(idx.flatMap((i) => [i - 1, i, i + 1]).filter((i) => i >= 0 && i < data.chunks.length));
  const list = show.size ? [...show].sort((a, b) => a - b) : data.chunks.slice(0, 4).map((_, i) => i);
  return (
    <div className="col chunked" style={{ gap: 6 }}>
      {list.map((i, j) => {
        const c = data.chunks[i];
        const prev = data.chunks[i - 1];
        const ov = prev && prev.end > c.start ? prev.end - c.start : 0;
        const text = data.content.slice(c.start, c.end);
        const gap = j > 0 && list[j - 1] !== i - 1;
        return (
          <div key={i}>
            {gap && <div className="tiny faint">⋯</div>}
            <div className={`chunk-block ${c.id !== null && used.has(c.id) ? "used" : ""}`} style={{ background: i % 2 ? "var(--chunk-2)" : "var(--chunk-1)" }}>
              <div className="tiny muted row"><b>chunk {c.ord}</b><span>{c.heading || "(top)"}</span><span className="grow" /><span className="mono">{c.chars} chars{ov ? ` · ${ov} overlap` : ""}</span></div>
              <div className="text small">
                {ov > 0 && <span style={{ background: "var(--overlap)" }}>{text.slice(0, ov)}</span>}
                {text.slice(ov, 1400)}{text.length > 1400 ? "…" : ""}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const PALETTE = ["var(--primary)", "var(--orange)", "var(--info)", "var(--violet)", "var(--warning)", "var(--highlight)", "var(--success)", "var(--lime)"];

/** The index in 2D (UMAP): each dot a chunk, coloured by document; stars are the questions. */
export function MapView({ runs, selected }: { runs: Run[]; selected: number }) {
  const run = runs[selected];
  const r = run?.result;
  const [m, setM] = useState<EmbeddingMap | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const opts = (r?.config || {}) as RunSettings;
  const qs = useMemo(() => [...new Set(runs.map((x) => x.result?.transform?.question || x.result?.question).filter(Boolean) as string[])], [runs]);
  useEffect(() => {
    if (!r) return;
    setM(null);
    setErr(null);
    api.map(opts, qs, run.persona.id).then(setM).catch((e) => setErr((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r?.trace_id, qs.join("|")]);
  if (!r) return <div className="muted small">No result yet.</div>;
  if (err) return <div className="error">{err}</div>;
  if (!m) return <div className="muted small"><span className="spinner" /> Projecting the index to 2D (UMAP; the first map of an index takes a few seconds)…</div>;
  const xs = m.points.map((p) => p.x).concat(m.questions.map((q) => q.x));
  const ys = m.points.map((p) => p.y).concat(m.questions.map((q) => q.y));
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const W = 760, H = 380, pad = 14;
  const sx = (x: number) => pad + ((x - x0) / (x1 - x0 || 1)) * (W - 2 * pad);
  const sy = (y: number) => pad + ((y - y0) / (y1 - y0 || 1)) * (H - 2 * pad);
  const docs = [...new Set(m.points.map((p) => p.doc))];
  const top = docs.map((d) => [d, m.points.filter((p) => p.doc === d).length] as const).sort((a, b) => b[1] - a[1]).slice(0, PALETTE.length - 1).map(([d]) => d);
  const color = (d: string) => PALETTE[top.indexOf(d)] ?? "var(--muted-foreground)";
  const used = new Set(r.retrieved.map((h) => h.chunk_id));
  const near = new Set(m.questions.flatMap((q) => q.nearest));
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="tiny muted">
        {m.points.length} chunks of the {m.corpus} corpus, index {m.index_key}. Close dots have similar meaning. Rings: chunks this run sent to Claude.
        Faded: chunks {run.persona.name} may not read.{hover ? <b> · {hover}</b> : null}
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width: "100%", maxHeight: 420, background: "var(--muted)", borderRadius: 8 }}>
        {m.points.map((p) => (
          <circle key={p.id} cx={sx(p.x)} cy={sy(p.y)} r={used.has(p.id) ? 4.5 : 2.6} fill={color(p.doc)}
            opacity={p.visible ? (near.has(p.id) || used.has(p.id) ? 0.95 : 0.55) : 0.12}
            stroke={used.has(p.id) ? "var(--foreground)" : "none"} strokeWidth={1.4}
            onMouseEnter={() => setHover(`${p.title} › ${p.heading || "(top)"}`)} onMouseLeave={() => setHover(null)} />
        ))}
        {m.questions.map((q, i) => (
          <g key={i} transform={`translate(${sx(q.x)},${sy(q.y)})`} onMouseEnter={() => setHover(`question: ${q.question}`)} onMouseLeave={() => setHover(null)}>
            <path d="M0,-9 L2.6,-2.8 9,-2.8 3.8,1.2 5.8,8 0,4 -5.8,8 -3.8,1.2 -9,-2.8 -2.6,-2.8Z" fill="var(--foreground)" stroke="var(--card)" strokeWidth={1.5} />
            <text x={11} y={4} fontSize={11} fill="var(--foreground)">{q.question.length > 40 ? q.question.slice(0, 40) + "…" : q.question}</text>
          </g>
        ))}
      </svg>
      <div className="row wrap tiny" style={{ gap: 8 }}>
        {top.map((d) => (
          <span key={d} className="row" style={{ gap: 4 }}>
            <span style={{ width: 9, height: 9, borderRadius: 9, background: color(d), display: "inline-block" }} />
            {m.points.find((p) => p.doc === d)?.title}
          </span>
        ))}
        {docs.length > top.length && <span className="faint">grey: {docs.length - top.length} other documents</span>}
      </div>
    </div>
  );
}

/** Columns side by side: which chunks each one used, and what each answer cost. */
export function CompareView({ runs }: { runs: Run[] }) {
  const done = runs.filter((x) => x.result);
  if (done.length < 2) return <div className="muted small">Compare needs two or more columns: pick a card with variants, or tick Compare personas.</div>;
  const ids: { id: number; title: string; heading: string }[] = [];
  for (const x of done)
    for (const h of x.result!.retrieved)
      if (!ids.some((y) => y.id === h.chunk_id)) ids.push({ id: h.chunk_id, title: h.title, heading: h.heading });
  const label = (x: Run) => x.label || x.persona.name;
  const sets = done.map((x) => new Set(x.result!.retrieved.map((h) => h.chunk_id)));
  const jacc = (a: Set<number>, b: Set<number>) => {
    const i = [...a].filter((v) => b.has(v)).length;
    const u = new Set([...a, ...b]).size;
    return u ? i / u : 1;
  };
  return (
    <div className="col" style={{ gap: 10 }}>
      <table className="qtable">
        <thead><tr><th /> {done.map((x, i) => <th key={i}>{label(x)}</th>)}</tr></thead>
        <tbody>
          <tr><td>Answer</td>{done.map((x, i) => <td key={i} className="small" style={{ maxWidth: 320 }}>{x.result!.answer.slice(0, 220)}{x.result!.answer.length > 220 ? "…" : ""}</td>)}</tr>
          <tr><td>Citations</td>{done.map((x, i) => <td key={i}>{x.result!.citations.length}</td>)}</tr>
          <tr><td>Input tokens</td>{done.map((x, i) => <td key={i} className="mono">{x.result!.usage.input_tokens.toLocaleString()}</td>)}</tr>
          <tr><td>Cost</td>{done.map((x, i) => <td key={i} className="mono">${x.result!.usage.cost_usd.toFixed(4)}</td>)}</tr>
          <tr><td>Latency</td>{done.map((x, i) => <td key={i} className="mono">{x.result!.timings.total_ms ?? "–"} ms</td>)}</tr>
          <tr><td>Overlap with first</td>{done.map((x, i) => <td key={i} className="mono">{i === 0 ? "–" : `${Math.round(jacc(sets[0], sets[i]) * 100)}%`}</td>)}</tr>
        </tbody>
      </table>
      <table className="qtable">
        <thead><tr><th>Chunk sent to Claude</th>{done.map((x, i) => <th key={i}>{label(x)}</th>)}</tr></thead>
        <tbody>
          {ids.map((c) => (
            <tr key={c.id}>
              <td className="ellipsis small" style={{ maxWidth: 360 }} title={`${c.title} › ${c.heading}`}><b>{c.title}</b> <span className="muted">› {c.heading || "(top)"}</span></td>
              {done.map((x, i) => {
                const h = x.result!.retrieved.find((y) => y.chunk_id === c.id);
                return <td key={i} className="mono">{h ? <span className={h.gold ? "pill good" : h.cited ? "pill a" : ""}>#{h.rank}</span> : <span className="faint">–</span>}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="tiny faint">#rank in each column; green = expected passage, blue = cited.</div>
    </div>
  );
}

/** The exact request the model reads: each segment, its size, the budget, and what the budget cut. */
export function PromptXrayView({ run }: { run: Run }) {
  const x = run.result?.prompt;
  const [open, setOpen] = useState<number | null>(null);
  if (!x) return <div className="muted small">This run sent no prompt (it was refused before the model).</div>;
  const total = x.segments.reduce((n, s) => n + s.tokens, 0) || 1;
  const cap = Math.max(total, x.budget || 0);
  const real = run.result?.usage.input_tokens;
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row wrap small" style={{ gap: 12 }}>
        <span>Template <b>{x.template}</b></span>
        <span>Passages as <b>{x.format}</b></span>
        <span>Output <b>{x.output_format}</b></span>
        <span>≈{x.total_tokens.toLocaleString()} tokens sent{real ? ` (the model counted ${real.toLocaleString()})` : ""}</span>
        {x.budget ? <span>Budget <b>{x.budget.toLocaleString()}</b> tokens for passages, {x.passage_tokens.toLocaleString()} used{x.trimmed_tokens ? `, ${x.trimmed_tokens.toLocaleString()} cut` : ""}</span> : <span className="muted">no token budget</span>}
      </div>
      <div className="xray-bar" title="Each segment's share of the prompt; grey = cut by the budget">
        {x.segments.map((s, i) => (
          <span key={i} className={`k-${s.kind}`} style={{ width: `${(100 * s.tokens) / cap}%`, opacity: open === null || open === i ? 1 : 0.5 }}
            title={`${s.title}: ≈${s.tokens} tokens`} onClick={() => setOpen(i)} />
        ))}
      </div>
      <div className="row tiny muted" style={{ gap: 12 }}>
        <span><span className="k-instructions" style={{ display: "inline-block", width: 9, height: 9 }} /> instructions</span>
        <span><span className="k-document" style={{ display: "inline-block", width: 9, height: 9 }} /> passages</span>
        <span><span className="k-question" style={{ display: "inline-block", width: 9, height: 9 }} /> question</span>
        <span><span className="k-trimmed" style={{ display: "inline-block", width: 9, height: 9 }} /> cut by the budget (lowest score first)</span>
      </div>
      {x.segments.map((s, i) => (
        <div key={i} className={`xray-seg ${s.kind}`} onClick={() => setOpen(open === i ? null : i)} style={{ cursor: "pointer" }}>
          <div className="row" style={{ gap: 8 }}>
            <span className={`k-${s.kind}`} style={{ width: 9, height: 9, borderRadius: 2 }} />
            <span className="xray-title grow small"><b>{s.n ? `[${s.n}] ` : ""}{s.title}</b>{s.kind === "trimmed" ? " (cut)" : ""}</span>
            {s.score !== undefined && <span className="tiny mono muted">score {s.score.toFixed(3)}</span>}
            <span className="tiny mono">≈{s.tokens}</span>
          </div>
          {open === i && <pre>{s.text}</pre>}
        </div>
      ))}
      {x.schema && <details><summary className="tiny muted">The JSON schema the answer must match</summary>
        <pre className="json-out">{JSON.stringify(x.schema, null, 2)}</pre></details>}
    </div>
  );
}

/** RAGAS-style scores for a graded run: the answer split into claims, each marked supported or not,
 *  and the scores built from them. Runs are graded when the card asks for it. */
export function QualityView({ run }: { run: Run }) {
  const q = run.result?.quality;
  if (!q) return <div className="muted small">No result yet.</div>;
  const k = q.kpis;
  const pct = (v: number | null | undefined) => (v === null || v === undefined ? "–" : `${Math.round(v * 100)}%`);
  if (!q.scored)
    return (
      <div className="col small" style={{ gap: 6 }}>
        <div className="muted">This run wasn&apos;t graded (grading is one Claude Opus call; the RAGAS card turns it on). Free scores:</div>
        <div className="row wrap" style={{ gap: 10 }}>
          <span>Citation coverage <b>{pct(k.citation_coverage)}</b></span>
          <span>Cited chunks <b>{k.cited_chunks}</b></span>
          <span>Top score <b>{k.top_score?.toFixed(3) ?? "–"}</b></span>
        </div>
      </div>
    );
  return (
    <div className="col" style={{ gap: 8 }}>
      <div className="row wrap small" style={{ gap: 12 }}>
        <span title="RAGAS faithfulness: claims a passage supports ÷ all claims">Groundedness <b>{pct(k.groundedness)}</b></span>
        <span title="Claims no passage contradicts ÷ all claims">No contradictions <b>{pct(k.faithfulness)}</b></span>
        <span>Answer relevance <b>{pct(k.answer_relevance)}</b></span>
        <span>Context relevance <b>{pct(k.context_relevance)}</b></span>
        <span>Correctness <b>{pct(k.correctness)}</b></span>
        <span>Citation coverage <b>{pct(k.citation_coverage)}</b></span>
        {q.verdict && <span className={`pill ${q.verdict === "correct" ? "good" : q.verdict === "wrong" ? "bad" : "warn"}`}>{q.verdict}</span>}
      </div>
      {q.reason && <div className="tiny muted">{q.reason}</div>}
      <b className="small">Claims in the answer</b>
      {(q.claims || []).map((c, i) => (
        <div key={i} className={`sent ${c.status === "supported" ? "cited" : "unsupported"}`}>
          <span className={`pill tiny ${c.status === "supported" ? "good" : "bad"}`}>{c.status}</span> {c.claim}
          {c.passages.length ? <span className="tiny faint"> · passages {c.passages.join(", ")}</span> : null}
        </div>
      ))}
      <div className="tiny faint">Groundedness (RAGAS calls it faithfulness) = supported claims ÷ all claims; an unsupported claim lowers it, a contradicted one also lowers “no contradictions”. Graded by {q.grader?.model} for {q.grader ? `$${q.grader.cost_usd.toFixed(4)}` : "–"}.</div>
    </div>
  );
}
