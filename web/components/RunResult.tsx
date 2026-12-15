"use client";
import { Fragment, useState } from "react";
import { fmtMs, fmtUsd, shortModel } from "@/lib/api";
import type { AskResult, Citation, Slot } from "@/lib/types";
import QualityCard from "./QualityCard";

/** Light Markdown: paragraphs, bullet lists, **bold**, and [n] citation markers as pills. */
export function AnswerText({ text, citations }: { text: string; citations: Citation[] }) {
  const byN = new Map(citations.map((c) => [c.n, c]));
  const inline = (s: string, key: string) => {
    const parts = s.split(/(\*\*[^*]+\*\*|\[\d+\])/g);
    return parts.map((p, i) => {
      const k = `${key}-${i}`;
      if (/^\*\*[^*]+\*\*$/.test(p)) return <strong key={k}>{p.slice(2, -2)}</strong>;
      const m = p.match(/^\[(\d+)\]$/);
      if (m) {
        const c = byN.get(Number(m[1]));
        return (
          <span key={k} className="cite" title={c ? `${c.title} › ${c.heading}\n\n“${c.cited_text}”` : ""}>
            {m[1]}
          </span>
        );
      }
      return <Fragment key={k}>{p}</Fragment>;
    });
  };
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={`ul-${blocks.length}`}>
          {list.map((li, i) => <li key={i}>{inline(li, `li-${blocks.length}-${i}`)}</li>)}
        </ul>,
      );
      list = [];
    }
  };
  text.split("\n").forEach((line, i) => {
    const b = line.match(/^\s*[-*]\s+(.*)$/);
    if (b) return void list.push(b[1]);
    flush();
    if (line.trim()) blocks.push(<p key={`p-${i}`}>{inline(line, `p-${i}`)}</p>);
  });
  flush();
  return <div className="answer">{blocks}</div>;
}

function GoldLine({ r }: { r: AskResult }) {
  const g = r.gold;
  if (!g) return <div className="goldline neutral">Not a golden-set question: no known right passage to check against.</div>;
  if (g.unanswerable)
    return (
      <div className={`goldline ${r.refused ? "good" : "bad"}`}>
        {g.id}: the handbook doesn't cover this. {r.refused ? "Claude correctly said it didn't know." : "Claude answered anyway: check for invented facts."}
      </div>
    );
  if (g.no_evidence)
    return <div className="goldline neutral">{g.id}: this golden question has no evidence quote, so retrieval can&apos;t be checked against it.</div>;
  const k = r.config.top_k;
  if (g.in_top_k)
    return (
      <div className="goldline good">
        {g.id}: the expected passage is at rank <b>{g.first_rank_in_top_k}</b> of {k}, so Claude saw it.
      </div>
    );
  return (
    <div className="goldline bad">
      {g.id}: the expected passage is at rank <b>{g.best_rank ?? "?"}</b>, outside the top {k}. Claude never saw it: a <b>retrieval</b> failure.
    </div>
  );
}

export default function RunResult({ slot, r }: { slot: Slot; r: AskResult }) {
  const [open, setOpen] = useState<number | null>(null);
  const t = r.timings;
  const maxScore = Math.max(...r.retrieved.map((x) => x.score), 0.0001);
  return (
    <div className={`card card-pad slot-${slot} col`} style={{ gap: 12, minWidth: 0 }}>
      <div className="row wrap">
        <span className={`slot-tag ${slot}`}>{slot}</span>
        <span className="pill">{r.config.chunker} · {r.config.chunk_chars}/{r.config.chunk_overlap}</span>
        <span className="pill">top {r.config.top_k}</span>
        <span className="pill">{shortModel(r.model)} · {r.config.effort}</span>
        {r.docs && <span className="pill warn">{r.docs.length} doc{r.docs.length > 1 ? "s" : ""} in scope</span>}
        <span className="grow" />
        <a className="small" href={r.phoenix_url} target="_blank" rel="noreferrer">Trace in Phoenix ↗</a>
      </div>

      <div className="strip">
        <div className="stage" title="The question turned into a vector by the embedding model">
          <div className="name">Embed question</div>
          <div className="val">{fmtMs(t.embed_query_ms)}</div>
          <div className="sub ellipsis">{r.config.embed_model}</div>
        </div>
        <div className="stage" title="Nearest chunks by cosine similarity">
          <div className="name">Search</div>
          <div className="val">{fmtMs(t.search_ms)}</div>
          <div className="sub">top {r.retrieved.length} · best {r.retrieved[0]?.score.toFixed(2) ?? "–"}</div>
        </div>
        <div className="stage" title="Chunks packed into the prompt as documents">
          <div className="name">Assemble</div>
          <div className="val">{r.usage.input_tokens.toLocaleString()}</div>
          <div className="sub">tokens in</div>
        </div>
        <div className="stage" title="Claude writes the answer">
          <div className="name">Generate</div>
          <div className="val">{fmtMs(t.generate_ms)}</div>
          <div className="sub">{r.usage.output_tokens} out · {fmtUsd(r.usage.cost_usd)}</div>
        </div>
        <div className="stage" title="Quotes Claude used, mapped back to chunks">
          <div className="name">Cite</div>
          <div className="val">{r.citations.length}</div>
          <div className="sub">{r.refused ? "said “don't know”" : `of ${r.retrieved.length} chunks used`}</div>
        </div>
      </div>

      <GoldLine r={r} />

      <QualityCard r={r} />

      <div>
        <h4 style={{ marginBottom: 6 }}>Answer</h4>
        <AnswerText text={r.answer} citations={r.citations} />
        {r.golden && (
          <details>
            <summary>Expected answer ({r.golden.id})</summary>
            <div className="note" style={{ marginTop: 6 }}>{r.golden.expected_answer}</div>
          </details>
        )}
      </div>

      <div className="col" style={{ gap: 6 }}>
        <h4>Retrieved chunks</h4>
        {r.retrieved.map((h) => (
          <div key={h.chunk_id} className={`chunk-item ${h.gold ? "gold" : ""}`}>
            <div className="row" style={{ cursor: "pointer" }} onClick={() => setOpen(open === h.chunk_id ? null : h.chunk_id)}>
              <b style={{ width: 18 }}>{h.rank}</b>
              <div className="scorebar" title={`similarity ${h.score}`}><div style={{ width: `${(h.score / maxScore) * 100}%` }} /></div>
              <span className="mono small">{h.score.toFixed(3)}</span>
              <span className="grow ellipsis small" title={`${h.title} › ${h.heading}`}>
                <b>{h.title}</b> <span className="muted">› {h.heading || "(top of page)"}</span>
              </span>
              {h.relevance && (
                <span className={`pill ${h.relevance === "relevant" ? "good" : h.relevance === "partial" ? "warn" : "bad"}`}
                  title="Grader's label for this chunk">{h.relevance}</span>
              )}
              {h.gold && <span className="pill good">expected</span>}
              {h.cited && <span className="pill a">cited</span>}
            </div>
            {open === h.chunk_id && <div className="text">{h.text}</div>}
          </div>
        ))}
      </div>
      <div className="tiny faint">
        Total {fmtMs(t.total_ms)} · trace <span className="mono">{r.trace_id.slice(0, 12)}…</span>
      </div>
    </div>
  );
}
