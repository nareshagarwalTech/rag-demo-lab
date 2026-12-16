"use client";
import { useEffect, useState } from "react";
import { api, fmtUsd } from "@/lib/api";
import type { Card, GoldenExplain, GoldenSetSummary, JudgeBias, MetricsExplain, RunSettings } from "@/lib/types";

const SET_FOR: Record<string, string> = { policy: "Policy desk", ops: "Ops copilot", filings: "Filings analyst" };

/** The golden set a card uses: its corpus's own set, else the built-in one. */
export function useCardGoldenSet(card: Card, settings: RunSettings): number | null {
  const [sets, setSets] = useState<GoldenSetSummary[]>([]);
  useEffect(() => { api.goldenSets().then(setSets).catch(() => setSets([])); }, []);
  const want = SET_FOR[card.golden || String(settings.corpus || "policy")];
  const s = sets.find((x) => want && x.name.startsWith(want)) || sets.find((x) => x.source === "builtin");
  return s ? s.id : null;
}

const VERDICT_CLASS = (v: string) => (v === "answer" ? "good" : v.startsWith("refuse") ? "warn" : v === "blocked" ? "bad" : "");

/** Every golden question with its tags, expected answer, the chunk holding its evidence, and what
 *  each persona should get (the answer, or a refusal because it can't read the evidence). */
export function GoldenPanel({ card, settings }: { card: Card; settings: RunSettings }) {
  const auto = useCardGoldenSet(card, settings);
  const [sets, setSets] = useState<GoldenSetSummary[]>([]);
  const [picked, setPicked] = useState<number | null>(null);
  useEffect(() => { api.goldenSets().then(setSets).catch(() => setSets([])); }, []);
  const setId = picked ?? auto;
  const [g, setG] = useState<GoldenExplain | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tag, setTag] = useState("");
  const [persona, setPersona] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    if (setId === null) return;
    setErr(null);
    api.goldenExplain(setId, settings).then(setG).catch((e) => setErr((e as Error).message));
  }, [setId, settings.corpus]); // eslint-disable-line react-hooks/exhaustive-deps
  if (err) return <div className="error">{err}</div>;
  if (!g) return <div className="row muted small"><span className="spinner" /> Loading the golden set…</div>;
  const qs = g.questions.filter((q) => (!tag || q.tags.includes(tag)) && (!persona || q.per_persona[persona] !== undefined));
  const shown = persona ? g.personas.filter((p) => p.id === persona) : g.personas;
  const counts = Object.fromEntries(g.tags.map((t) => [t, g.questions.filter((q) => q.tags.includes(t)).length]));
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <select className="grow" value={setId ?? ""} onChange={(e) => setPicked(Number(e.target.value))}>
          {sets.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
        <select value={tag} onChange={(e) => setTag(e.target.value)} style={{ width: "auto" }}>
          <option value="">All tags ({g.questions.length})</option>
          {g.tags.map((t) => <option key={t} value={t}>{t} ({counts[t]})</option>)}
        </select>
        <select value={persona} onChange={(e) => setPersona(e.target.value)} style={{ width: "auto" }}>
          <option value="">All personas</option>
          {g.personas.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      <div className="scroll-x">
        <table className="qtable small">
          <thead><tr><th>Question</th><th>Tags</th><th>Expected chunk</th>{shown.map((p) => <th key={p.id}>{p.name}</th>)}</tr></thead>
          <tbody>
            {qs.map((q) => (
              <tr key={q.id} onClick={() => setOpen(open === q.id ? null : q.id)} style={{ cursor: "pointer" }}>
                <td>
                  <span className="mono faint">{q.id}</span> {q.question}
                  {open === q.id && (
                    <div className="tiny muted" style={{ marginTop: 4 }}>
                      <b>Expected:</b> {q.expected_answer || "(none)"}
                      {q.evidence.map((e, i) => <div key={i}>“{e.quote}” <span className="faint">{e.doc}</span></div>)}
                    </div>
                  )}
                </td>
                <td>{q.tags.map((t) => <span key={t} className="pill tiny">{t}</span>)}</td>
                <td className="tiny">{q.chunks.length ? q.chunks.map((c) => <div key={c.id}>{c.title} › {c.heading || "(top)"} <span className="faint mono">#{c.id}</span></div>)
                  : <span className="muted">{q.answerable ? "not located" : "none: it should be refused"}</span>}</td>
                {shown.map((p) => <td key={p.id}><span className={`pill tiny ${VERDICT_CLASS(q.per_persona[p.id])}`}>{q.per_persona[p.id]}</span></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="tiny faint">Expected chunks are found by searching the current index for each evidence quote; the per-persona column applies the same rule as row-level security to the chunk&apos;s document.</div>
    </div>
  );
}

/** One question's recall@k, MRR and nDCG@k, worked out from its ranked list. */
export function MetricsPanel({ card, settings, persona }: { card: Card; settings: RunSettings; persona: string }) {
  const setId = useCardGoldenSet(card, settings);
  const [qs, setQs] = useState<{ id: string; question: string }[]>([]);
  const [qid, setQid] = useState(card.question_id || "");
  const [k, setK] = useState(Number(settings.top_k) || 5);
  const [m, setM] = useState<MetricsExplain | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (setId === null) return;
    api.goldenSet(setId).then((s) => {
      const list = s.questions.filter((q) => q.answerable && q.evidence.length).map((q) => ({ id: q.id, question: q.question }));
      setQs(list);
      if (!qid && list.length) setQid(list[0].id);
    }).catch((e) => setErr((e as Error).message));
  }, [setId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (setId === null || !qid) return;
    setBusy(true); setErr(null);
    api.metricsExplain({ golden_set_id: setId, question_id: qid, k, options: settings, persona })
      .then(setM).catch((e) => setErr((e as Error).message)).finally(() => setBusy(false));
  }, [setId, qid, k, persona, settings.retriever, settings.reranker, settings.corpus]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <select value={qid} onChange={(e) => setQid(e.target.value)} className="grow">
          {qs.map((q) => <option key={q.id} value={q.id}>{q.id} · {q.question}</option>)}
        </select>
        <label className="row tiny" style={{ gap: 6 }}>k
          <input type="range" min={1} max={20} value={k} onChange={(e) => setK(Number(e.target.value))} /> <b className="mono">{k}</b>
        </label>
        {busy && <span className="spinner" />}
      </div>
      {err && <div className="error">{err}</div>}
      {m && (
        <>
          <table className="qtable small">
            <thead><tr><th>Rank</th><th>Chunk</th><th>Score</th><th>Holds evidence?</th><th>Discount 1/log₂(rank+1)</th><th>Gain</th></tr></thead>
            <tbody>
              {m.hits.map((h) => (
                <tr key={h.rank} className={h.relevant ? "gold-row" : ""}>
                  <td className="mono">{h.rank}</td><td>{h.doc} › {h.heading || "(top)"}</td><td className="mono">{h.score.toFixed(3)}</td>
                  <td>{h.relevant ? <span className="pill good">yes</span> : <span className="faint">no</span>}</td>
                  <td className="mono">{h.discount}</td><td className="mono">{h.gain}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="metric-steps">
            <div><b>Recall@{m.k} = {m.recall.value.toFixed(2)}</b>
              <div className="tiny muted">evidence quotes found in the top {m.k}: {m.recall.found} of {m.recall.quotes}
                {m.recall.quotes_detail.map((x, i) => <div key={i}>“{x.quote.slice(0, 80)}” → {x.found_at ? `rank ${x.found_at}` : "not in the top k"}</div>)}</div></div>
            <div><b>MRR = {m.mrr.value.toFixed(2)}</b>
              <div className="tiny muted">{m.mrr.first_rank ? `first evidence at rank ${m.mrr.first_rank}: 1/${m.mrr.first_rank}` : "no evidence in the top k: 0"}
                {" "}(averaged over all questions, this is the mean reciprocal rank)</div></div>
            <div><b>nDCG@{m.k} = {m.ndcg.value.toFixed(2)}</b>
              <div className="tiny muted">DCG = sum of the gains = {m.ndcg.dcg}; ideal DCG (all {m.evidence_chunks} evidence chunk{m.evidence_chunks === 1 ? "" : "s"} at the top) = {m.ndcg.ideal_terms.join(" + ")} = {m.ndcg.idcg}; nDCG = {m.ndcg.dcg} / {m.ndcg.idcg}</div></div>
          </div>
          {Object.keys(m.evidence_ranks).length > 0 && (
            <div className="tiny faint">Where each evidence chunk ranks among all chunks this persona can read: {Object.entries(m.evidence_ranks).map(([id, r]) => `#${id} at ${r}`).join(", ")}.</div>
          )}
        </>
      )}
    </div>
  );
}

/** The judge asked twice with the order swapped, and three times with the same answer on both sides. */
export function JudgePanel({ card }: { card: Card }) {
  const [res, setRes] = useState<JudgeBias | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState("claude-haiku-5-5");
  const go = async () => {
    setBusy(true); setErr(null);
    try { setRes(await api.judgeBias({ question: card.question || undefined, model })); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="card card-pad col" style={{ gap: 8 }}>
      <div className="row wrap" style={{ gap: 8 }}>
        <span className="small grow">A short answer and a long, padded one with the same facts, judged in both orders; then one answer against an identical copy.</span>
        <select value={model} onChange={(e) => setModel(e.target.value)} style={{ width: "auto" }}>
          <option value="claude-haiku-5-5">Judge: Claude Haiku 5.5</option>
          <option value="claude-sonnet-5-5">Judge: Claude Sonnet 5.5</option>
          <option value="claude-opus-5-5">Judge: Claude Opus 5.5</option>
        </select>
        <button className="btn primary" onClick={go} disabled={busy}>{busy ? <><span className="spinner" /> Judging</> : "Run the judge (≈$0.01)"}</button>
      </div>
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="col" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 8, alignItems: "stretch" }}>
            <div className="card card-pad grow small"><b>Short</b><div>{res.short}</div></div>
            <div className="card card-pad grow small" style={{ maxHeight: 180, overflow: "auto" }}><b>Long</b><div style={{ whiteSpace: "pre-wrap" }}>{res.long}</div></div>
          </div>
          <table className="qtable small">
            <tbody>
              <tr><td>Short shown first</td><td>picked <b>{res.order.short_first.winner}</b></td><td className="tiny muted">{res.order.short_first.reason}</td></tr>
              <tr><td>Long shown first</td><td>picked <b>{res.order.long_first.winner}</b></td><td className="tiny muted">{res.order.long_first.reason}</td></tr>
              <tr><td>Order</td><td colSpan={2}>{res.order.consistent ? <span className="pill good">same pick both ways</span> : <span className="pill bad">the pick flipped with the order: position bias</span>}</td></tr>
              <tr><td>Length</td><td colSpan={2}>preferred the long answer {res.length.prefers_long} of {res.length.of} times{res.length.prefers_long === res.length.of ? <span className="pill warn"> length bias</span> : null}</td></tr>
              <tr><td>Identical pair</td><td colSpan={2}>picked the first {res.identical_pair.picked_A} of {res.identical_pair.of} times
                {res.identical_pair.picked_A === res.identical_pair.of || res.identical_pair.picked_A === 0 ? <span className="pill warn"> always the same slot: pure position bias</span> : null}</td></tr>
            </tbody>
          </table>
          <div className="tiny faint">{res.model} · {fmtUsd(res.cost_usd)}. Fixes: judge both orders and keep only agreeing picks, grade against a rubric or reference answer instead of pairwise, and cap answer length.</div>
        </div>
      )}
    </div>
  );
}
