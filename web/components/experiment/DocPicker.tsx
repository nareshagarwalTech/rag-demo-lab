"use client";
import { useRef, useState } from "react";
import { api, waitJob } from "@/lib/api";
import type { Doc, Job } from "@/lib/types";
import { COLLECTIONS } from "@/lib/collections";

type Props = {
  docs: Doc[];
  selected: string[];
  onChange: (s: string[]) => void;
  reloadDocs: () => Promise<Doc[]> | void;
};

/** Step 1: which documents the experiment runs over, plus upload. */
export default function DocPicker({ docs, selected, onChange, reloadDocs }: Props) {
  const [upload, setUpload] = useState<{ job: Job | null; error: string | null; name?: string }>({ job: null, error: null });
  const [over, setOver] = useState(false);
  const [filter, setFilter] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const uploads = docs.filter((d) => d.source === "upload");
  const [coll, setColl] = useState("handbook");
  const library = docs.filter((d) => d.source === coll);
  const present = COLLECTIONS.filter((c) => c.id !== "upload" && docs.some((d) => d.source === c.id));
  const sel = new Set(selected);
  const chars = docs.filter((d) => sel.has(d.slug)).reduce((a, d) => a + d.chars, 0);

  const doUpload = async (files: FileList | File[]) => {
    const added: string[] = [];
    for (const f of Array.from(files)) {
      setUpload({ job: null, error: null, name: f.name });
      try {
        const job = await api.upload(f);
        setUpload({ job, error: null, name: f.name });
        const res = await waitJob<{ slug: string }>(job, (j) => setUpload({ job: j, error: null, name: f.name }));
        added.push(res.slug);
      } catch (e) {
        setUpload({ job: null, error: (e as Error).message, name: f.name });
        return;
      }
    }
    await reloadDocs();
    onChange(Array.from(new Set([...selected, ...added])));
    setUpload({ job: null, error: null });
  };

  const toggle = (slug: string, on: boolean) => onChange(on ? [...selected, slug] : selected.filter((s) => s !== slug));
  const group = (title: React.ReactNode, list: Doc[]) => {
    const shown = list.filter((d) => (d.title + d.slug).toLowerCase().includes(filter.toLowerCase()));
    const all = list.length > 0 && list.every((d) => sel.has(d.slug));
    return (
      <div className="col" style={{ gap: 4, minWidth: 0 }}>
        <div className="row small">
          <b className="grow">{title} ({list.length})</b>
          {list.length > 0 && (
            <button className="btn small ghost" onClick={() =>
              onChange(all ? selected.filter((s) => !list.some((d) => d.slug === s))
                           : Array.from(new Set([...selected, ...list.map((d) => d.slug)])))}>
              {all ? "Clear" : "Select all"}
            </button>
          )}
        </div>
        <div className="doclist" style={{ maxHeight: 220 }}>
          {shown.slice(0, 400).map((d) => (
            <label key={d.slug} className={`docitem ${sel.has(d.slug) ? "active" : ""}`}>
              <input type="checkbox" checked={sel.has(d.slug)} onChange={(e) => toggle(d.slug, e.target.checked)} />
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="ellipsis small"><b>{d.title}</b></div>
                <div className="tiny muted ellipsis">
                  {d.kind.toUpperCase()} · {(d.chars / 1000).toFixed(1)}k chars
                  {d.kind === "pdf" && d.meta.pages ? ` · ${d.meta.pages} pages · ${d.meta.tables ?? 0} tables` : ""}
                </div>
              </div>
            </label>
          ))}
          {!list.length && <div className="tiny muted">None yet.</div>}
        </div>
      </div>
    );
  };

  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="grid2" style={{ gridTemplateColumns: "260px 1fr 1fr", alignItems: "start" }}>
        <div className="col" style={{ gap: 8 }}>
          <div
            className={`dropzone ${over ? "over" : ""}`}
            onClick={() => fileRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) doUpload(e.dataTransfer.files); }}
          >
            <b>Upload documents</b>
            <div className="small">Drop PDF or Markdown files, or click to choose</div>
            <input ref={fileRef} type="file" accept=".pdf,.md,.markdown,.txt" multiple hidden
              onChange={(e) => { if (e.target.files?.length) doUpload(e.target.files); e.target.value = ""; }} />
          </div>
          {upload.job && (
            <div className="note row"><span className="spinner" />
              <span className="grow ellipsis">{upload.name}: {upload.job.progress.detail || "uploading"}</span>
            </div>
          )}
          {upload.error && <div className="error">{upload.name}: {upload.error}</div>}
          <input type="text" placeholder="Filter documents…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="small">
            <b>{selected.length}</b> selected · {(chars / 1000).toFixed(0)}k characters
          </div>
        </div>
        {group("Your uploads", uploads)}
        {group(
          <select value={coll} onChange={(e) => setColl(e.target.value)} style={{ width: "auto", fontWeight: 600 }}>
            {present.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>, library)}
      </div>
    </div>
  );
}
