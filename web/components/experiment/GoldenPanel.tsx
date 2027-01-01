"use client";
import { useEffect, useRef, useState } from "react";
import { api, fmtUsd, shortModel, waitJob } from "@/lib/api";
import type { DraftResult, EvidenceCheck, GoldenQuestion, GoldenSet, GoldenSetSummary, Job, Options } from "@/lib/types";

type Props = {
  sets: GoldenSetSummary[];
  reloadSets: () => Promise<GoldenSetSummary[]>;
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  docs: string[];
  docTitle: (slug: string) => string;
  options: Options;
};

type Editing = { setId: number | null; name: string; source: string; questions: GoldenQuestion[]; checks?: EvidenceCheck[]; note?: string };

const TAG_HELP = "single-hop, paraphrase, numeric, keyword-exact, multi-hop, unanswerable";

function EvidenceCell({ q, check, docTitle }: { q: GoldenQuestion; check?: EvidenceCheck; docTitle: (s: string) => string }) {
  if (!q.answerable) return <span className="pill">not covered: expects “don&apos;t know”</span>;
  if (!q.evidence.length) return <span className="pill warn" title="Retrieval can't be scored for this question; answers still can">no quote</span>;
  return (
    <div className="col" style={{ gap: 2 }}>
      {q.evidence.map((e, i) => {
        const f = check?.evidence[i];
        return (
          <div key={i} className="tiny" title={f?.found_in ? `found in ${docTitle(f.found_in)}` : "not found in the selected documents"}>
            <span className={f ? (f.found_in ? "delta-up" : "delta-down") : "muted"}>{f ? (f.found_in ? "✓" : "✗") : "•"}</span>{" "}
            <span className="muted">“{e.quote.length > 90 ? e.quote.slice(0, 90) + "…" : e.quote}”</span>
          </div>
        );
      })}
    </div>
  );
}

/** Step 2: the golden set. Pick one, upload one, or have Claude draft one; review and edit before saving. */
export default function GoldenPanel({ sets, reloadSets, selectedId, onSelect, docs, docTitle, options }: Props) {
  const [detail, setDetail] = useState<GoldenSet | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(15);
  const [draftModel, setDraftModel] = useState("claude-sonnet-5-5");
  const fileRef = useRef<HTMLInputElement>(null);
  const docsKey = docs.join(",");

  useEffect(() => {
    let live = true;
    setDetail(null);
    if (selectedId == null) return;
    api.goldenSet(selectedId, docs).then((d) => live && setDetail(d)).catch((e) => live && setError((e as Error).message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, docsKey]);

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };

  const upload = (f: File) => run(`Reading ${f.name}`, async () => {
    const gs = await api.uploadGoldenSet(f, "", docs);
    await reloadSets();
    onSelect(gs.id);
  });

  const draft = () => run("Claude is drafting questions", async () => {
    const job = await api.draftGolden(docs, n, draftModel);
    const res = await waitJob<DraftResult>(job as Job, (j) => setBusy(j.progress.detail || "Claude is drafting questions"));
    const first = docTitle(docs[0]);
    setEditing({
      setId: null, source: "drafted", questions: res.questions, checks: res.checks,
      name: `Drafted: ${first}${docs.length > 1 ? ` + ${docs.length - 1} more` : ""}`,
      note: `Drafted by ${shortModel(res.model)} for ${fmtUsd(res.cost_usd)}. ${res.checks.filter((c) => !c.ok).length} question(s) have a quote that isn't in the documents: fix or delete them.` +
        (res.truncated_docs.length ? ` Long documents were cut to their first ${Math.round(res.chars_per_doc / 1000)}k characters for drafting.` : ""),
    });
  });

  const save = (asNew: boolean) => editing && run("Saving", async () => {
    const body = { name: editing.name, docs, questions: editing.questions, source: editing.source };
    const gs = editing.setId && !asNew ? await api.updateGoldenSet(editing.setId, body) : await api.createGoldenSet(body);
    await reloadSets();
    setEditing(null);
    onSelect(gs.id);
    setDetail(gs);
  });

  const editQ = (i: number, patch: Partial<GoldenQuestion>) =>
    editing && setEditing({ ...editing, questions: editing.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)) });

  const selected = sets.find((s) => s.id === selectedId);
  const checks = new Map((detail?.checks || []).map((c) => [c.id, c]));
  const bad = detail ? detail.checks.filter((c) => !c.ok).length : 0;

  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="row wrap">
        <select style={{ width: 380 }} value={selectedId ?? ""} onChange={(e) => { setEditing(null); onSelect(e.target.value ? Number(e.target.value) : null); }}>
          <option value="">Choose a golden set…</option>
          {sets.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} · {s.n} questions{s.source === "builtin" ? " (built in)" : s.source === "drafted" ? " (drafted)" : ""}
            </option>
          ))}
        </select>
        <button className="btn" onClick={() => fileRef.current?.click()} disabled={!!busy}>Upload CSV / JSONL</button>
        <a className="small" href={api.templateUrl()}>Download template</a>
        <input ref={fileRef} type="file" accept=".csv,.jsonl,.json" hidden
          onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
        <span className="grow" />
        <span className="small muted">Draft</span>
        <input type="number" min={3} max={40} value={n} style={{ width: 64 }} onChange={(e) => setN(Number(e.target.value))} />
        <span className="small muted">questions with</span>
        <select style={{ width: 120 }} value={draftModel} onChange={(e) => setDraftModel(e.target.value)}>
          {options.models.map((m) => <option key={m.id} value={m.id}>{shortModel(m.id)}</option>)}
        </select>
        <button className="btn primary" disabled={!docs.length || !!busy} onClick={draft}
          title={docs.length ? "Claude reads the selected documents and writes questions with verbatim evidence quotes (about 1–10¢)" : "Pick documents first"}>
          Draft with Claude
        </button>
      </div>
      {busy && <div className="note row"><span className="spinner" /> {busy}…</div>}
      {error && <div className="error">{error}</div>}

      {editing ? (
        <div className="col" style={{ gap: 8 }}>
          <div className="row">
            <input type="text" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} style={{ fontWeight: 600 }} />
            <button className="btn" onClick={() => setEditing(null)}>Cancel</button>
            {editing.setId && <button className="btn" onClick={() => save(true)}>Save as new set</button>}
            <button className="btn primary" onClick={() => save(false)}>{editing.setId ? "Save changes" : "Save golden set"}</button>
          </div>
          {editing.note && <div className="note">{editing.note}</div>}
          <div className="scroll-x">
            <table className="qtable">
              <thead>
                <tr><th style={{ width: 28 }}>#</th><th>Question</th><th>Expected answer</th><th>Evidence quotes (one per line, copied verbatim)</th>
                  <th style={{ width: 130 }} title={TAG_HELP}>Tags</th><th style={{ width: 70 }}>Covered?</th><th /></tr>
              </thead>
              <tbody>
                {editing.questions.map((q, i) => {
                  const c = editing.checks?.[i];
                  return (
                    <tr key={i} style={c && !c.ok ? { background: "var(--destructive-soft)" } : undefined}>
                      <td className="tiny muted">{i + 1}</td>
                      <td><textarea value={q.question} onChange={(e) => editQ(i, { question: e.target.value })} /></td>
                      <td><textarea value={q.expected_answer} onChange={(e) => editQ(i, { expected_answer: e.target.value })} /></td>
                      <td>
                        <textarea value={q.evidence.map((e) => e.quote).join("\n")} disabled={!q.answerable}
                          onChange={(e) => editQ(i, {
                            evidence: e.target.value.split("\n").map((quote) => ({ quote, doc: q.evidence.find((x) => x.quote === quote)?.doc ?? null })),
                          })} />
                        {c && !c.ok && <div className="tiny delta-down">A quote isn&apos;t in the documents</div>}
                      </td>
                      <td><input type="text" value={q.tags.join(", ")} title={TAG_HELP}
                        onChange={(e) => editQ(i, { tags: e.target.value.split(",").map((t) => t.trim()).filter(Boolean) })} /></td>
                      <td>
                        <label className="row tiny"><input type="checkbox" style={{ width: "auto" }} checked={q.answerable}
                          onChange={(e) => editQ(i, { answerable: e.target.checked, evidence: e.target.checked ? q.evidence : [] })} /> yes</label>
                      </td>
                      <td><button className="btn small ghost" onClick={() => setEditing({ ...editing, questions: editing.questions.filter((_, j) => j !== i), checks: editing.checks?.filter((_, j) => j !== i) })}>✕</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="row">
            <button className="btn small" onClick={() => setEditing({
              ...editing, checks: undefined,
              questions: [...editing.questions, { id: `q-${editing.questions.length + 1}`, question: "", expected_answer: "", tags: ["single-hop"], answerable: true, evidence: [] }],
            })}>+ Add question</button>
            <span className="tiny faint">Evidence quotes are how retrieval is scored: a chunk that contains the quote counts as “the right passage”.</span>
          </div>
        </div>
      ) : detail ? (
        <div className="col" style={{ gap: 8 }}>
          <div className="row wrap">
            <span className="pill">{detail.questions.length} questions</span>
            <span className="pill">{detail.questions.filter((q) => q.answerable && q.evidence.length).length} scored for retrieval</span>
            <span className="pill">{detail.questions.filter((q) => !q.answerable).length} unanswerable</span>
            {bad > 0 ? <span className="pill bad">{bad} with quotes not in the selected documents</span> : <span className="pill good">all quotes found in the documents</span>}
            <span className="grow" />
            <button className="btn small" onClick={() => setEditing({
              setId: detail.source === "builtin" ? null : detail.id, source: detail.source === "builtin" ? "upload" : detail.source,
              name: detail.source === "builtin" ? `${detail.name} (copy)` : detail.name, questions: detail.questions, checks: detail.checks,
            })}>{detail.source === "builtin" ? "Copy and edit" : "Edit"}</button>
            {detail.source !== "builtin" && (
              <button className="btn small ghost" onClick={() => run("Deleting", async () => {
                await api.deleteGoldenSet(detail.id); await reloadSets(); onSelect(null);
              })}>Delete set</button>
            )}
          </div>
          {bad > 0 && (
            <div className="note">
              Questions marked ✗ point at text that isn&apos;t in the experiment&apos;s documents, so they can&apos;t be found by any config. Pick the
              documents the set was written for{selected?.docs?.length ? ` (${selected.docs.length})` : ""}, or edit the set.
            </div>
          )}
          <div className="scroll-x" style={{ maxHeight: 380, overflowY: "auto" }}>
            <table className="qtable">
              <thead><tr><th>id</th><th>Question</th><th>Expected answer</th><th>Tags</th><th>Evidence</th></tr></thead>
              <tbody>
                {detail.questions.map((q) => (
                  <tr key={q.id}>
                    <td className="mono tiny">{q.id}</td>
                    <td>{q.question}</td>
                    <td className="muted">{q.expected_answer}</td>
                    <td className="tiny">{q.tags.join(", ")}</td>
                    <td style={{ maxWidth: 360 }}><EvidenceCell q={q} check={checks.get(q.id)} docTitle={docTitle} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="note">
          A golden set is the exam every config sits: questions, the answer you expect, and the exact sentence in the documents that
          answers each one. Upload yours (CSV or JSONL; download the template for the columns) or let Claude draft one from the
          selected documents, then review it here before saving.
        </div>
      )}
    </div>
  );
}
