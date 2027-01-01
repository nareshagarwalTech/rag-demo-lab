"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { Inspect, InspectHit, Persona, StageSchema } from "@/lib/types";
import InfoTip from "../InfoTip";
import Section from "../Section";

const EXAMPLES: { label: string; q: string; persona: string; corpus: string }[] = [
  { label: "Policy question", q: "How many days of paid sick leave do employees get?", persona: "employee", corpus: "policy" },
  { label: "Restricted data", q: "What are the salary bands for level 5 engineers?", persona: "employee", corpus: "policy" },
  { label: "Exact error string", q: "Pods stuck in ImagePullBackOff with x509 certificate signed by unknown authority", persona: "sre", corpus: "ops" },
];

/** What each column of the chunks table holds, and why it is there. */
const COLUMN_NOTES: Record<string, string> = {
  id: "Primary key. Citations, the audit log and the answer cache refer to chunks by this id.",
  index_key: "Which index this chunk belongs to: chunker-size-overlap|embedding model. Each combination of ingest settings is its own index, side by side in one table.",
  doc_id: "The document it was cut from (documents.id).",
  ord: "Its position in the document: 0 for the first chunk, 1 for the next…",
  heading: "The heading path above it (heading-aware chunking). Kept with the chunk so a passage still says what it is about.",
  text: "The passage itself: what Claude reads and what gets cited.",
  char_start: "Where the chunk starts in the document text (characters). With char_end, used to show chunk boundaries and to expand to neighbours.",
  char_end: "Where it ends. Overlap means the next chunk's start is before this chunk's end.",
  embedding: "The vector: the passage's meaning as a list of numbers from the embedding model. Vector search compares the question's vector with this.",
  tenant: "Access label copied from the document: which company owns it.",
  access_groups: "Access label copied from the document: who may read it. Row-level security compares this with the persona's groups.",
  context: "Contextual retrieval: a line Claude wrote placing the chunk in its document (empty unless that setting is on).",
  page: "PDF page number, for PDFs.",
  tsv: "Postgres full-text vector, computed from heading + context + text: each word stemmed to a lexeme, with its positions. Keyword search matches the question's lexemes against this (GIN index).",
};

const fmt = (x: number, d = 4) => (Math.abs(x) < 1e-4 && x !== 0 ? x.toExponential(1) : x.toFixed(d));

/** A vector drawn as one cell per dimension: warm = positive, cool = negative, faint = near zero. */
function VectorStrip({ values, height = 18, label, scale }: { values: number[]; height?: number; label?: string; scale?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const max = scale ?? Math.max(1e-9, ...values.map(Math.abs));
  useEffect(() => {
    const c = ref.current; if (!c) return;
    const ctx = c.getContext("2d")!;
    c.width = values.length; c.height = 1;
    ctx.clearRect(0, 0, c.width, 1);
    // A canvas cannot read a CSS variable while it paints, so the two token colours are read once as "r,g,b".
    const styles = getComputedStyle(c);
    const channels = (token: string) => {
      const hex = styles.getPropertyValue(token).trim().replace("#", "");
      return [0, 2, 4].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",");
    };
    const warm = channels("--warning");
    const cool = channels("--primary");
    values.forEach((v, i) => {
      const a = Math.min(1, Math.abs(v) / max);
      ctx.fillStyle = v >= 0 ? `rgba(${warm},${a})` : `rgba(${cool},${a})`;
      ctx.fillRect(i, 0, 1, 1);
    });
  }, [values, max]);
  return (
    <div className="col" style={{ gap: 2, minWidth: 0 }}>
      {label && <div className="tiny muted row"><span className="grow">{label}</span>
        <span className="mono">{hover !== null ? `dim ${hover} = ${fmt(values[hover])}` : `${values.length} numbers`}</span></div>}
      <canvas ref={ref} className="vstrip" style={{ height }}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.min(values.length - 1, Math.floor(((e.clientX - r.left) / r.width) * values.length))); }}
        onMouseLeave={() => setHover(null)} />
    </div>
  );
}

function Code({ children }: { children: string }) {
  return <pre className="insp-code">{children}</pre>;
}

function HitList({ title, hits, onPick, picked, kind, tip }: {
  title: string; hits: InspectHit[]; onPick: (id: number) => void; picked?: number; kind: "vector" | "keyword"; tip: string;
}) {
  const max = Math.max(1e-9, ...hits.map((h) => h.score));
  return (
    <div className="card card-pad col" style={{ gap: 6, minWidth: 0 }}>
      <div className="row"><b className="grow">{title}</b><InfoTip wide><span className="tip-row">{tip}</span></InfoTip></div>
      {!hits.length && <div className="small muted">No chunk contains any of the question&apos;s lexemes.</div>}
      {hits.map((h) => (
        <button key={h.id} className={`insp-hit ${picked === h.id ? "on" : ""}`} onClick={() => onPick(h.id)} title="Show this chunk's stored row">
          <span className="mono tiny faint">#{h.rank}</span>
          <span className="grow" style={{ minWidth: 0 }}>
            <span className="ellipsis small" style={{ display: "block" }}><b>{h.title}</b>{h.heading ? ` · ${h.heading}` : ""}</span>
            <span className="insp-bar"><span style={{ width: `${(h.score / max) * 100}%` }} className={kind} /></span>
            {kind === "keyword" && h.matched && <span className="row wrap" style={{ gap: 3, marginTop: 2 }}>
              {h.matched.map((m) => <span key={m} className="pill tiny">{m}</span>)}</span>}
          </span>
          <span className="mono small">{fmt(h.score, kind === "vector" ? 4 : 3)}</span>
        </button>
      ))}
    </div>
  );
}

/** One question, followed through what is stored, what is queried and how the match is scored. */
export default function InspectTab() {
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [stages, setStages] = useState<StageSchema[]>([]);
  const [defaults, setDefaults] = useState<Record<string, unknown>>({});
  const [question, setQuestion] = useState(EXAMPLES[0].q);
  const [persona, setPersona] = useState("employee");
  const [opts, setOpts] = useState<Record<string, unknown>>({});
  const [topN, setTopN] = useState(8);
  const [data, setData] = useState<Inspect | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({ stored: true, query: true, sql: false, match: true, hidden: true });

  useEffect(() => {
    Promise.all([api.personas(), api.stages()]).then(([p, s]) => {
      setPersonas(p.personas); setStages(s.stages); setDefaults(s.defaults);
      setOpts({ corpus: s.defaults.corpus, chunker: s.defaults.chunker, chunk_chars: s.defaults.chunk_chars,
                chunk_overlap: s.defaults.chunk_overlap, embed_model: s.defaults.embed_model, rrf_k: s.defaults.rrf_k });
    }).catch((e) => setError((e as Error).message));
  }, []);

  const run = async (chunkId?: number, override?: Partial<{ q: string; persona: string; opts: Record<string, unknown> }>) => {
    setBusy(true); setError(null);
    try {
      setData(await api.inspect({ question: override?.q ?? question, persona: override?.persona ?? persona,
        options: { ...defaults, ...(override?.opts ?? opts) }, top_n: topN, chunk_id: chunkId ?? null }));
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  const choice = (key: string) => stages.flatMap((s) => s.options).find((o) => o.key === key);
  const sel = (key: string, label: string) => {
    const o = choice(key);
    return (
      <label className="field" style={{ minWidth: 150 }}>
        <span>{label}</span>
        {o?.type === "int"
          ? <input type="number" min={o.min} max={o.max} step={o.step ?? 1} value={String(opts[key] ?? "")} onChange={(e) => setOpts({ ...opts, [key]: Number(e.target.value) })} />
          : <select value={String(opts[key] ?? "")} onChange={(e) => {
              const c = o?.choices?.find((x) => String(x.value) === e.target.value);
              setOpts({ ...opts, [key]: c ? c.value : e.target.value });
            }}>{(o?.choices || []).map((c) => <option key={String(c.value)} value={String(c.value)}>{c.label}</option>)}</select>}
      </label>
    );
  };
  const toggle = (id: string) => setOpen((o) => ({ ...o, [id]: !o[id] }));
  const s = data?.stored;
  const picked = s?.id;
  const shared = data ? Math.max(1e-9, ...data.query.vector.map(Math.abs), ...(s?.vector || []).map(Math.abs)) : 1;

  return (
    <div className="build col" style={{ gap: 12 }}>
      <div className="card card-pad col" style={{ gap: 10 }}>
        <div>
          <h2 style={{ margin: 0 }}>Under the hood</h2>
          <div className="small muted">Follow one question through what is stored, what is sent to Postgres and how each passage is
            scored. It runs the same SQL as the real search, under the same access policy. Local only: no Claude calls, no cost.</div>
        </div>
        <div className="row wrap" style={{ gap: 6 }}>
          {EXAMPLES.map((x) => (
            <button key={x.label} className="btn small ghost" onClick={() => {
              const o = { ...opts, corpus: x.corpus }; setQuestion(x.q); setPersona(x.persona); setOpts(o);
              run(undefined, { q: x.q, persona: x.persona, opts: o });
            }}>{x.label}</button>
          ))}
        </div>
        <textarea rows={2} value={question} onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); run(); } }} />
        <div className="row wrap" style={{ gap: 10, alignItems: "flex-end" }}>
          <label className="field" style={{ minWidth: 220 }}><span>Asked by</span>
            <select value={persona} onChange={(e) => setPersona(e.target.value)}>
              {personas.map((p) => <option key={p.id} value={p.id}>{p.name}{p.tenant ? ` (${p.tenant} · ${p.groups.join(", ")})` : " (no identity)"}</option>)}
            </select></label>
          {sel("corpus", "Collection")}
          {sel("chunker", "Chunker")}
          {sel("chunk_chars", "Chunk size")}
          {sel("embed_model", "Embedding model")}
          {sel("rrf_k", "RRF k")}
          <label className="field" style={{ width: 90 }}><span>Results</span>
            <input type="number" min={3} max={20} value={topN} onChange={(e) => setTopN(Number(e.target.value))} /></label>
          <button className="btn primary" disabled={busy || !question.trim()} onClick={() => run()}>
            {busy ? <><span className="spinner" /> Running</> : "Inspect"}</button>
        </div>
        {error && <div className="error">{error}</div>}
        {data && (
          <div className="row wrap small" style={{ gap: 8 }}>
            <span className="pill">index <span className="mono">{data.index_key}</span></span>
            <span className="pill">{data.counts.documents} documents · {data.counts.chunks.toLocaleString()} chunks</span>
            <span className="pill good">{data.persona.name} may read {data.counts.readable.toLocaleString()}</span>
            {data.counts.chunks > data.counts.readable && <span className="pill">{data.counts.chunks - data.counts.readable} hidden by the policy</span>}
            <span className="muted">embed {data.timings.embed_ms} ms · vector search {data.timings.vector_ms} ms · keyword search {data.timings.keyword_ms} ms</span>
          </div>
        )}
      </div>

      {data && <>
        {/* ---------------- 1. stored */}
        <Section n={1} title="What gets stored" open={!!open.stored} onToggle={() => toggle("stored")}
          summary={s ? <>chunk #{s.id} of “{s.title}” · {s.chars.toLocaleString()} chars (~{s.approx_tokens} tokens) · vector({s.vector.length}) · {s.lexeme_count} lexemes</> : "no chunk"}
          tip={<InfoTip wide><b>One row of the chunks table</b><span className="tip-row">At ingest each document is cut into chunks; each chunk becomes one row
            holding its text, where it came from, its access label, its embedding vector and its full-text lexemes. This is the actual row,
            read from Postgres. Click any result further down to show that chunk instead.</span></InfoTip>}>
          {s && (
            <div className="insp-grid">
              <div className="col" style={{ gap: 6, minWidth: 0 }}>
                <div className="small muted">Table <span className="mono">chunks</span>, row <span className="mono">id = {s.id}</span>. Hover a column name for what it is for.</div>
                <table className="insp-table">
                  <thead><tr><th>Column</th><th>Type</th><th>Value</th></tr></thead>
                  <tbody>{s.columns.map((c) => (
                    <tr key={c.name}>
                      <td className="mono" title={COLUMN_NOTES[c.name] || ""}><span className="dotted">{c.name}</span></td>
                      <td className="mono tiny muted">{c.type === "USER-DEFINED" ? "vector" : c.type === "ARRAY" ? "text[]" : c.type}</td>
                      <td className={c.name === "text" || c.name === "tsv" ? "insp-long" : "mono small"}>
                        {c.value === null || c.value === "" ? <span className="faint">null</span>
                          : Array.isArray(c.value) ? `{${(c.value as string[]).join(", ")}}` : String(c.value)}
                      </td>
                    </tr>))}</tbody>
                </table>
              </div>
              <div className="col" style={{ gap: 10, minWidth: 0 }}>
                <div className="card card-pad col" style={{ gap: 6 }}>
                  <b>The embedding column</b>
                  <div className="small muted">{s.vector.length} numbers from {data.embed_model}. Each number is one learned feature; no single one means anything
                    on its own. What matters is the direction of the whole list: passages about similar things point in similar directions.
                    Length (norm) {s.norm}{Math.abs(s.norm - 1) < 0.01 ? ", already normalised, so cosine and dot product give the same ranking" : ""}.</div>
                  <VectorStrip values={s.vector} label="This chunk, all dimensions (hover for values)" scale={shared} height={26} />
                  <div className="mono tiny muted">[{s.vector.slice(0, 8).map((x) => fmt(x)).join(", ")}, … ]</div>
                  <div className="tiny muted row" style={{ gap: 10 }}>
                    <span><span className="swatch warm" /> positive</span><span><span className="swatch cool" /> negative</span><span>pale = near zero</span>
                  </div>
                </div>
                <div className="card card-pad col" style={{ gap: 6 }}>
                  <b>Where it sits in its document</b>
                  <div className="small muted">Neighbouring chunks by <span className="mono">ord</span>: chunk boundaries come from the chunker
                    ({data.chunker.chunker}, {data.chunker.chunk_chars} chars, {data.chunker.chunk_overlap} overlap).</div>
                  {s.neighbours.map((nb) => (
                    <div key={nb.id} className={`insp-nb ${nb.id === s.id ? "on" : ""}`}>
                      <span className="mono tiny">ord {nb.ord} · #{nb.id}</span> <span className="small">{nb.text}…</span>
                    </div>))}
                </div>
                <div className="tiny muted">Access label from <span className="mono">{s.rule || "default label"}</span>; copied onto every chunk of the document.</div>
              </div>
            </div>
          )}
        </Section>

        {/* ---------------- 2. the question becomes a query */}
        <Section n={2} title="The question becomes a query" open={!!open.query} onToggle={() => toggle("query")}
          summary={<>vector({data.query.dims}) · tsquery {data.query.tsquery_or || "(no lexemes)"}</>}
          tip={<InfoTip wide><b>Two forms of the question</b><span className="tip-row">For vector search the question is embedded by the same model as
            the chunks, so both live in the same space. For keyword search Postgres parses it into lexemes (stems, stop words dropped)
            and builds a tsquery.</span></InfoTip>}>
          <div className="insp-grid">
            <div className="card card-pad col" style={{ gap: 6, minWidth: 0 }}>
              <b>For vector search: an embedding</b>
              <div className="small muted">The exact text sent to the embedding model. {data.query.prefix
                ? "The model expects an instruction on the question side only; chunks are embedded without it."
                : "No prefix for this model."}</div>
              <Code>{data.query.embedded_text}</Code>
              <VectorStrip values={data.query.vector} label={`The question: ${data.query.dims} numbers, norm ${data.query.norm}`} scale={shared} height={26} />
              {s && <VectorStrip values={s.vector} label={`Chunk #${s.id}, for comparison`} scale={shared} height={26} />}
              <div className="mono tiny muted">[{data.query.vector.slice(0, 8).map((x) => fmt(x)).join(", ")}, … ]</div>
            </div>
            <div className="card card-pad col" style={{ gap: 6, minWidth: 0 }}>
              <b>For keyword search: lexemes</b>
              <div className="small muted">Postgres&apos;s English parser, word by word (<span className="mono">ts_debug</span>). Stop words carry no lexeme
                and are ignored; the rest are stemmed, so “employees” and “employee” match the same lexeme.</div>
              <table className="insp-table">
                <thead><tr><th>Word</th><th>Lexeme</th></tr></thead>
                <tbody>{data.query.words.map((w, i) => (
                  <tr key={i}><td className="mono">{w.word}</td>
                    <td className="mono">{w.lexemes === null ? <span className="faint">not a word</span> : w.lexemes.length ? w.lexemes.join(", ") : <span className="faint">stop word</span>}</td></tr>))}</tbody>
              </table>
              <div className="small">tsquery as searched (any lexeme, OR):</div>
              <Code>{data.query.tsquery_or || "(empty)"}</Code>
            </div>
          </div>
        </Section>

        {/* ---------------- 3. sql */}
        <Section n={3} title="What is sent to Postgres" open={!!open.sql} onToggle={() => toggle("sql")}
          summary={<>as role lab_reader · tenant {data.persona.tenant || "none"} · groups {data.persona.groups.join(", ") || "none"} · exact scan of {data.counts.readable} readable chunks</>}
          tip={<InfoTip wide><b>The statements, as run</b><span className="tip-row">Every search runs inside a transaction that first switches to the
            restricted role and sets the persona&apos;s claims. The row-level security policy is then added to every query on the chunks
            table by Postgres itself.</span></InfoTip>}>
          <div className="col" style={{ gap: 10 }}>
            <div className="insp-grid">
              <div className="col" style={{ gap: 4, minWidth: 0 }}>
                <b className="small">1. Identity for this request</b>
                <Code>{data.sql.session.join("\n")}</Code>
                <b className="small">2. Row-level security policy on chunks (added by Postgres to every SELECT)</b>
                <Code>{data.sql.policy || ""}</Code>
              </div>
              <div className="col" style={{ gap: 4, minWidth: 0 }}>
                <b className="small">5. Query plan for the vector search (EXPLAIN)</b>
                <Code>{data.sql.plan.join("\n")}</Code>
                <div className="tiny muted">Read bottom-up: find the documents in scope, fetch their chunks in this index, keep only rows the policy
                  allows, compute the distance to every one, sort, take the top {data.top_n}. That is an exact search over {data.counts.readable} chunks.
                  At millions of chunks an approximate index (HNSW, IVF) replaces the full sort: see the scale cards in the Control room.</div>
              </div>
            </div>
            <div className="insp-grid">
              <div className="col" style={{ gap: 4, minWidth: 0 }}>
                <b className="small">3. Vector search: <span className="mono">&lt;=&gt;</span> is pgvector&apos;s cosine distance; score = 1 − distance</b>
                <Code>{data.sql.vector}</Code>
              </div>
              <div className="col" style={{ gap: 4, minWidth: 0 }}>
                <b className="small">4. Keyword search: <span className="mono">@@</span> matches the tsquery; <span className="mono">ts_rank_cd</span> scores by how often and how close the lexemes occur</b>
                <Code>{data.sql.keyword}</Code>
              </div>
            </div>
          </div>
        </Section>

        {/* ---------------- 4. matching */}
        <Section n={4} title="How matching works" open={!!open.match} onToggle={() => toggle("match")}
          summary={<>{data.vector_hits.length} vector hits · {data.keyword_hits.length} keyword hits · fused with RRF (k = {data.rrf_k}) · top: {data.fusion[0]?.title}</>}
          tip={<InfoTip wide><b>Two lists, then fusion</b><span className="tip-row">Vector search ranks by meaning (cosine similarity), keyword search by
            shared lexemes. Their scores are on different scales, so hybrid search ignores the scores and fuses the ranks: each list gives a
            chunk 1 / (k + rank), and the sums decide the final order (reciprocal rank fusion).</span></InfoTip>}>
          <div className="col" style={{ gap: 12 }}>
            <div className="insp-grid three">
              <HitList title="Vector search: cosine similarity" hits={data.vector_hits} kind="vector" picked={picked} onPick={(id) => run(id)}
                tip="Cosine similarity between the question's vector and each chunk's vector: 1 = same direction, 0 = unrelated. Finds passages that mean the same thing in other words." />
              <HitList title="Keyword search: ts_rank_cd" hits={data.keyword_hits} kind="keyword" picked={picked} onPick={(id) => run(id)}
                tip="Chunks containing any of the question's lexemes, ranked by how many and how close together. The chips are the lexemes each chunk shares with the question." />
              <div className="card card-pad col" style={{ gap: 6, minWidth: 0 }}>
                <div className="row"><b className="grow">Fused: reciprocal rank fusion</b>
                  <InfoTip wide><span className="tip-row">score = Σ 1 / (k + rank) over the lists the chunk appears in, with k = {data.rrf_k}. A chunk
                    near the top of both lists beats one at the top of only one.</span></InfoTip></div>
                <table className="insp-table">
                  <thead><tr><th>#</th><th>Chunk</th><th>Arithmetic</th><th>Score</th></tr></thead>
                  <tbody>{data.fusion.map((f) => (
                    <tr key={f.id} className={picked === f.id ? "on" : ""} onClick={() => run(f.id)} style={{ cursor: "pointer" }}>
                      <td className="mono">{f.rank}</td>
                      <td className="small"><b>{f.title}</b>{f.heading ? <span className="muted"> · {f.heading}</span> : null}</td>
                      <td className="mono tiny">{f.parts.map((p) => `1/(${data.rrf_k}+${p.rank}) ${p.list === "vector" ? "vec" : "kw"}`).join(" + ")}</td>
                      <td className="mono small">{f.score.toFixed(5)}</td>
                    </tr>))}</tbody>
                </table>
              </div>
            </div>

            {s && (
              <div className="card card-pad col" style={{ gap: 8 }}>
                <div className="row"><b className="grow">Why chunk #{s.id} scored {s.cosine.toFixed(4)}: cosine, dimension by dimension</b>
                  <InfoTip wide><span className="tip-row">Both vectors are scaled to length 1, then multiplied dimension by dimension and summed:
                    cos = Σ qᵢ·cᵢ. Where both are positive or both negative the product adds to the score; where they disagree it subtracts.
                    No single dimension decides: the score is the sum of {s.products.length} small agreements.</span></InfoTip></div>
                <VectorStrip values={data.query.vector} label="Question" height={16} />
                <VectorStrip values={s.vector} label={`Chunk #${s.id}`} height={16} />
                <VectorStrip values={s.products} label="Product qᵢ·cᵢ (warm adds to the score, cool subtracts)" height={22} />
                <div className="small">
                  Sum of positive products <b className="mono">{s.positive_sum.toFixed(4)}</b> + sum of negative products <b className="mono">{s.negative_sum.toFixed(4)}</b>
                  {" "}= cosine <b className="mono">{s.cosine.toFixed(4)}</b>
                </div>
                <div className="insp-grid">
                  <table className="insp-table">
                    <thead><tr><th>Dimension</th><th>Question</th><th>Chunk</th><th>Adds</th></tr></thead>
                    <tbody>{s.top_dims.map((d) => <tr key={d.dim}><td className="mono">{d.dim}</td><td className="mono">{fmt(d.q)}</td><td className="mono">{fmt(d.c)}</td>
                      <td className="mono good-text">+{fmt(d.product, 5)}</td></tr>)}</tbody>
                  </table>
                  <table className="insp-table">
                    <thead><tr><th>Dimension</th><th>Question</th><th>Chunk</th><th>Subtracts</th></tr></thead>
                    <tbody>{s.bottom_dims.map((d) => <tr key={d.dim}><td className="mono">{d.dim}</td><td className="mono">{fmt(d.q)}</td><td className="mono">{fmt(d.c)}</td>
                      <td className="mono bad-text">{fmt(d.product, 5)}</td></tr>)}</tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="card card-pad col" style={{ gap: 6 }}>
              <div className="row"><b className="grow">The question next to the top vector hits (first 96 dimensions)</b>
                <InfoTip wide><span className="tip-row">Each row is a vector, one cell per dimension. Rows that look like the question&apos;s row
                  score higher. Click a row to inspect that chunk.</span></InfoTip></div>
              <VectorStrip values={data.query.vector.slice(0, 96)} label="Question" height={14} />
              {data.hit_vectors.map((h) => (
                <div key={h.id} className={`insp-vrow ${picked === h.id ? "on" : ""}`} onClick={() => run(h.id)}>
                  <VectorStrip values={h.first} label={`#${h.id} ${h.label} · cosine ${h.score.toFixed(4)}`} height={14} />
                </div>))}
            </div>
          </div>
        </Section>

        {/* ---------------- 5. hidden */}
        <Section n={5} title="What the access policy hid" open={!!open.hidden} onToggle={() => toggle("hidden")}
          summary={data.hidden.length ? `${data.hidden.length} passages ${data.persona.name} would otherwise have got` : `nothing hidden from ${data.persona.name} for this question`}
          tip={<InfoTip wide><b>Seen as admin</b><span className="tip-row">The same vector search run as the table owner, whom the policy does not apply to.
            These passages would have ranked where shown, but for this persona they never existed: not ranked, not sent to Claude, not citable.</span></InfoTip>}>
          {data.hidden.length ? (
            <table className="insp-table">
              <thead><tr><th>Would rank</th><th>Passage</th><th>Cosine</th><th>Label</th><th>Why hidden</th></tr></thead>
              <tbody>{data.hidden.map((h) => (
                <tr key={h.id}><td className="mono">#{h.rank}</td><td className="small"><b>{h.title}</b>{h.heading ? <span className="muted"> · {h.heading}</span> : null}</td>
                  <td className="mono">{h.score.toFixed(4)}</td><td className="mono tiny">{h.tenant} · {h.groups.join(", ")}</td><td className="small">{h.why}</td></tr>))}</tbody>
            </table>
          ) : <div className="small muted">Every passage that would have ranked in the top {data.top_n} is readable by {data.persona.name}. Try “Restricted data”.</div>}
        </Section>
      </>}
    </div>
  );
}
