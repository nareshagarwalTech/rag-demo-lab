"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, waitJob } from "@/lib/api";
import type { Config, Doc, DocChunks, Job, Options } from "@/lib/types";
import Plot, { slotColor, themedLayout } from "./Plot";
import DataOverview from "./DataOverview";
import { collectionName } from "@/lib/collections";
import AccessEditor from "./AccessEditor";

type Props = {
  docs: Doc[];
  reloadDocs: () => Promise<Doc[]> | void;
  options: Options;
  theme: string;
};

/** The document text with chunk boundaries coloured over it; overlaps are shaded darker. */
function ChunkViewer({ d }: { d: DocChunks }) {
  const segments = useMemo(() => {
    const cuts = new Set<number>([0, d.content.length]);
    d.chunks.forEach((c) => { cuts.add(Math.max(0, c.start)); cuts.add(Math.min(d.content.length, c.end)); });
    const pts = Array.from(cuts).sort((x, y) => x - y);
    const out: { a: number; b: number; cover: number[] }[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      out.push({ a, b, cover: d.chunks.filter((c) => c.start <= a && c.end >= b).map((c) => c.ord) });
    }
    return out;
  }, [d]);
  const starts = new Map(d.chunks.map((c) => [c.start, c]));
  return (
    <div className="viewer">
      {segments.map((s) => {
        const startChunk = starts.get(s.a);
        const cls = s.cover.length > 1 ? "seg-ov" : s.cover.length === 1 ? (s.cover[0] % 2 ? "seg-2" : "seg-1") : "";
        return (
          <span key={s.a} className={cls}>
            {startChunk && (
              <span className="chunk-mark" title={`${startChunk.heading || "(top of page)"} · ${startChunk.chars} chars`}>
                #{startChunk.ord}
              </span>
            )}
            {d.content.slice(s.a, s.b)}
          </span>
        );
      })}
    </div>
  );
}

function stats(d: DocChunks) {
  const sizes = d.chunks.map((c) => c.chars).sort((a, b) => a - b);
  const med = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
  return { n: sizes.length, med, min: sizes[0] || 0, max: sizes[sizes.length - 1] || 0, tiny: sizes.filter((s) => s < 200).length };
}

export default function DocumentsTab({ docs, reloadDocs, options, theme }: Props) {
  const o = options.defaults;
  const [cfg, setCfg] = useState<Config>({ chunker: o.chunker, chunk_chars: o.chunk_chars, chunk_overlap: o.chunk_overlap,
    embed_model: o.embed_model, top_k: o.top_k, model: o.model, effort: o.effort });
  const [sel, setSel] = useState<string | null>(null);
  const [cur, setCur] = useState<DocChunks | null>(null);
  const [filter, setFilter] = useState("");
  const [collection, setCollection] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ job: Job | null; error: string | null; name?: string }>({ job: null, error: null });
  const [over, setOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!sel && docs.length) setSel(docs[0].slug);
  }, [docs, sel]);

  useEffect(() => {
    if (!sel) return;
    let live = true;
    const t = setTimeout(() => {
      api.document(sel, cfg).then((d) => live && setCur(d)).catch(() => live && setCur(null));
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [sel, cfg]);

  const doUpload = async (f: File) => {
    setUpload({ job: null, error: null, name: f.name });
    try {
      const job = await api.upload(f);
      setUpload({ job, error: null, name: f.name });
      const res = await waitJob<{ slug: string }>(job, (j) => setUpload({ job: j, error: null, name: f.name }));
      reloadDocs();
      setSel(res.slug);
      setUpload({ job: null, error: null });
    } catch (e) {
      setUpload({ job: null, error: (e as Error).message, name: f.name });
    }
  };

  const inColl = collection ? docs.filter((d) => d.source === collection) : docs;
  const shown = inColl.filter((d) => (d.title + d.slug).toLowerCase().includes(filter.toLowerCase())).slice(0, 400);
  const doc = docs.find((d) => d.slug === sel);

  return (
    <div className="col" style={{ gap: 14 }}>
    <DataOverview docs={docs} collection={collection} onCollection={(c) => {
      setCollection(c);
      const first = c ? docs.find((d) => d.source === c) : null;
      if (first) setSel(first.slug);
    }} />
    <div className="docs-layout">
      <div className="card card-pad col" style={{ gap: 10 }}>
        <div
          className={`dropzone ${over ? "over" : ""}`}
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault(); setOver(false);
            const f = e.dataTransfer.files[0];
            if (f) doUpload(f);
          }}
        >
          <b>Load a document</b>
          <div className="small">Drop a PDF or Markdown file, or click to choose</div>
          <input ref={fileRef} type="file" accept=".pdf,.md,.markdown,.txt" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) doUpload(f); e.target.value = ""; }} />
        </div>
        {upload.job && (
          <div className="note row">
            <span className="spinner" />
            <span className="grow ellipsis">{upload.name}: {upload.job.progress.detail || "uploading"}</span>
          </div>
        )}
        {upload.error && <div className="error">{upload.name}: {upload.error}</div>}

        <input type="text" placeholder="Filter documents…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <div className="row small">
          <span className="grow muted">
            {collection ? <><b>{collectionName(collection)}</b> · {inColl.length.toLocaleString()} documents{" "}
              <button className="link tiny" onClick={() => setCollection(null)}>show all</button></>
              : `${docs.length.toLocaleString()} documents`}
            {shown.length === 400 ? " · first 400 shown, filter to find more" : ""}</span>
        </div>
        <div className="doclist">
          {shown.map((d) => (
            <div key={d.slug} className={`docitem ${sel === d.slug ? "active" : ""}`} onClick={() => setSel(d.slug)}>
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="ellipsis small"><b>{d.title}</b></div>
                <div className="tiny muted ellipsis">{d.source === "upload" ? `uploaded ${d.kind.toUpperCase()}` : collectionName(d.source)} · {(d.chars / 1000).toFixed(1)}k chars
                  {d.tenant && d.tenant !== "acme" && <> · <span className="pill">{d.tenant}</span></>}
                  {d.access_groups && d.access_groups.join(",") !== "all-staff" && <> · <span className="pill warn" title="Access groups that may read it">{d.access_groups.join(", ")}</span></>}</div>
              </div>
              {d.source === "upload" && <span className="pill b">{d.kind}</span>}
            </div>
          ))}
        </div>
      </div>

      <div className="col" style={{ gap: 14, minWidth: 0 }}>
        {doc && (
          <div className="card card-pad col" style={{ gap: 10 }}>
            <div className="row wrap">
              <h2 className="grow">{doc.title}</h2>
              {doc.url && <a className="small" href={doc.url} target="_blank" rel="noreferrer">Source ↗</a>}
              {doc.source === "upload" && (
                <button className="btn small" onClick={async () => { await api.deleteDocument(doc.slug); setSel(null); reloadDocs(); }}>
                  Remove
                </button>
              )}
            </div>
            {doc.kind === "pdf" && (
              <div className="row wrap">
                <span className="pill">PDF · {doc.meta.pages} pages</span>
                <span className="pill">{doc.meta.tables} tables found</span>
                <span className="pill">{doc.meta.pictures} pictures (not described yet)</span>
                <span className="pill">parsed by Docling in {doc.meta.seconds}s</span>
              </div>
            )}
            <AccessEditor doc={doc} onSaved={() => { reloadDocs(); }} />
            <div className="row wrap chunk-ctl" style={{ gap: 10, alignItems: "flex-end" }}>
              <label className="field"><span>Chunker</span>
                <select value={cfg.chunker} onChange={(e) => setCfg({ ...cfg, chunker: e.target.value })}>
                  {options.chunkers.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                </select></label>
              <label className="field"><span>Chunk size (chars)</span>
                <input type="number" min={200} max={8000} step={100} value={cfg.chunk_chars}
                  onChange={(e) => setCfg({ ...cfg, chunk_chars: Number(e.target.value) })} /></label>
              <label className="field"><span>Overlap (chars)</span>
                <input type="number" min={0} max={2000} step={50} value={cfg.chunk_overlap}
                  onChange={(e) => setCfg({ ...cfg, chunk_overlap: Number(e.target.value) })} /></label>
              <span className="tiny muted grow">Change these to see how this document would be split. To build and ask with them, use the Build tab.</span>
            </div>
            {cur && (() => { const st = stats(cur); return (
              <div className="kpis">
                <div className="kpi" style={{ borderLeft: `3px solid ${slotColor("A")}` }}>
                  <div className="v">{st.n} chunks</div>
                  <div className="l">median {st.med}, min {st.min}, max {st.max} chars · {st.tiny} under 200</div>
                </div>
              </div>); })()}
            <Plot
              key={theme}
              data={cur ? [{
                type: "histogram",
                x: cur.chunks.map((c) => c.chars),
                name: "chunks",
                opacity: 0.8,
                marker: { color: slotColor("A") },
                xbins: { size: 100 },
              }] : []}
              layout={themedLayout({ height: 200, barmode: "overlay", xaxis: { title: { text: "chunk size (chars)" } }, yaxis: { title: { text: "chunks" } } })}
              config={{ displayModeBar: false, responsive: true }}
              style={{ width: "100%" }}
            />
          </div>
        )}
        {cur && (
          <div className="card card-pad col" style={{ gap: 8 }}>
            <div className="row wrap">
              <h3 className="grow">Chunk boundaries</h3>
            </div>
            <div className="tiny muted">
              Alternating tints are separate chunks; the darker violet is overlap (text stored in two chunks).
              <span className="chunk-mark" style={{ marginLeft: 6 }}>#n</span> marks where chunk n starts; hover it for its heading.
              {cur.chunks.length && cur.chunks[0].id === null ? " Not embedded under this config yet: boundaries computed on the fly." : ""}
            </div>
            <ChunkViewer d={cur} />
          </div>
        )}
      </div>
    </div>
    </div>
  );
}
