"""Evaluation over the golden set, at two levels.

retrieval_eval: no model calls. For each answerable question, did the top-k hold the
evidence, and at what rank? Also where the best evidence chunk landed in the full
ranking, which tells "not retrieved at all" apart from "ranked just below the cut".

answer_eval: runs the full pipeline on every question, then a Claude grader scores each
answer against the expected answer and the passages it was given. Costs money: one
answer call plus one grading call per question."""
from __future__ import annotations

import math

from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

import anthropic

from . import golden
from .config import PRICES, SETTINGS, RunConfig, fallback_kwargs
from .pipeline import ask, index_status
from .retrieval import Retriever
from .stages import OllamaEmbedder
from .store import connect, corpus_docs


def _summarize(rows: list[dict], metrics: list[str]) -> dict:
    """Mean of each metric per tag (and ALL), over the rows where the metric applies (not None)."""
    sums = defaultdict(lambda: defaultdict(float))
    counts = defaultdict(lambda: defaultdict(int))
    n = defaultdict(int)
    for r in rows:
        for tag in r["tags"] + ["ALL"]:
            n[tag] += 1
            for m in metrics:
                v = r.get(m)
                if v is not None:
                    sums[tag][m] += float(v)
                    counts[tag][m] += 1
    return {tag: {"n": n[tag], **{m: (round(sums[tag][m] / counts[tag][m], 3) if counts[tag][m] else None)
                                  for m in metrics}} for tag in n}


def retrieval_eval(cfg: RunConfig, gs: dict, docs: list[str] | None = None,
                   progress: Callable[[dict], None] | None = None, persona=None) -> dict:
    """Retrieval metrics over the golden set's answerable questions that have evidence quotes."""
    progress = progress or (lambda _: None)
    conn = connect()
    if not index_status(conn, cfg, docs or corpus_docs(conn, cfg.corpus, cfg.planted))["ready"]:
        raise RuntimeError(f"index {cfg.index_key} is not built")
    retriever = Retriever(conn, OllamaEmbedder(cfg.embed_model), persona)
    qs = [g for g in gs["questions"] if g["answerable"] and g["evidence"]]
    if not qs:
        raise RuntimeError("this golden set has no answerable questions with evidence quotes, "
                           "so retrieval can't be scored (answer grading still works)")
    rows = []
    for i, g in enumerate(qs):
        progress({"step": "retrieve", "done": i, "total": len(qs), "question": g["id"]})
        hits = retriever.retrieve(g["question"], cfg, docs)
        covered = [any(golden.norm(e["quote"]) in golden.norm(h.text) for h in hits)
                   for e in g["evidence"]]
        first = next((h.rank for h in hits if golden.covers(h.text, g)), None)
        ranks = retriever.full_rank(golden.evidence_chunks(conn, g, cfg.index_key, docs), cfg, docs)
        recall = sum(covered) / len(covered)
        n_gold = sum(golden.covers(h.text, g) for h in hits)
        # nDCG@k with binary relevance: a hit holding evidence counts 1, discounted by log2(rank + 1)
        dcg = sum(1 / math.log2(h.rank + 1) for h in hits if golden.covers(h.text, g))
        ideal = sum(1 / math.log2(r + 1) for r in range(1, min(max(len(ranks), 1), len(hits) or 1) + 1))
        rows.append({"id": g["id"], "question": g["question"], "tags": g["tags"],
                     "recall": round(recall, 3), "hit": recall == 1.0, "first_rank": first,
                     "rr": round(1 / first, 3) if first else 0.0,
                     "ndcg": round(dcg / ideal, 3) if ideal else 0.0,
                     # share of the top k that holds evidence (context precision against the golden set)
                     "precision": round(n_gold / len(hits), 3) if hits else 0.0,
                     "top_score": round(hits[0].score, 4) if hits else None,
                     "margin": round(hits[0].score - hits[-1].score, 4) if len(hits) > 1 else None,
                     "best_rank": min(ranks.values()) if ranks else None,
                     "top": [{"rank": h.rank, "doc": h.doc_slug, "heading": h.heading,
                              "score": round(h.score, 4), "gold": golden.covers(h.text, g)} for h in hits]})
    summary = _summarize(rows, ["recall", "hit", "rr", "ndcg", "precision", "top_score", "margin"])
    n_chunks = index_status(conn, cfg, docs)["chunks"]
    return {"kind": "retrieval", "config": cfg.as_dict(), "index_key": cfg.index_key,
            "top_k": cfg.top_k, "chunks": n_chunks, "golden_set_id": gs["id"], "docs": docs,
            "skipped_no_evidence": sum(1 for g in gs["questions"] if g["answerable"] and not g["evidence"]),
            "summary": summary, "rows": rows}


def answer_eval(cfg: RunConfig, gs: dict, docs: list[str] | None = None,
                progress: Callable[[dict], None] | None = None,
                workers: int = 4, judge_model: str | None = None, persona=None,
                questions: list[dict] | None = None) -> dict:
    judge_model = judge_model or SETTINGS.judge_model
    progress = progress or (lambda _: None)
    qs = list(questions if questions is not None else gs["questions"])
    client = anthropic.Anthropic()
    done = [0]

    def one(g):
        # One answer call plus one grader call: the grader returns the whole quality scorecard.
        run = ask(g["question"], cfg, docs, golden_id=g["id"], save=False, gs=gs,
                  score=True, judge_model=judge_model, client=client, persona=persona)
        q, m = run["quality"], run["quality"]["kpis"]
        done[0] += 1
        progress({"step": "grade", "done": done[0], "total": len(qs), "question": g["id"]})
        verdict = q["verdict"] if q["verdict"] != "n/a" else None
        return {
            "id": g["id"], "question": g["question"], "tags": g["tags"], "answerable": g["answerable"],
            "expected_answer": g["expected_answer"], "answer": run["answer"],
            "verdict": verdict or "partial", "graded": verdict is not None,
            "correct": (verdict == "correct") if verdict else None,
            "score": m["correctness"],
            "refused": m["refused"],
            "refusal_ok": (m["refused"] == (not g["answerable"])),
            "faithful": not m["unsupported"] and not m["contradicted"],
            "unsupported_claims": [c["claim"] for c in q["claims"] if c["status"] != "supported"],
            "reason": q["reason"],
            "gold_in_top_k": (run["gold"] or {}).get("in_top_k"),
            "citations": len(run["citations"]),
            # scorecard KPIs (None where they don't apply)
            "context_relevance": m["context_relevance"], "utilization": m["utilization"],
            "groundedness": m["groundedness"], "faithfulness": m["faithfulness"],
            "answer_relevance": None if m["refused"] else m["answer_relevance"],
            "citation_coverage": m["citation_coverage"],
            "diagnosis": q["diagnosis"],
            "answer_cost_usd": run["usage"]["cost_usd"], "judge_cost_usd": q["grader"]["cost_usd"],
            "latency_ms": run["timings"]["total_ms"], "trace_id": run["trace_id"],
            "gold_best_rank": (run["gold"] or {}).get("best_rank"),
            "trimmed": len([s for s in (run.get("prompt") or {}).get("segments", []) if s["kind"] == "trimmed"]),
            "phoenix_url": run["phoenix_url"],
        }

    progress({"step": "grade", "done": 0, "total": len(qs)})
    with ThreadPoolExecutor(max_workers=workers) as pool:
        rows = list(pool.map(one, qs))
    summary = _summarize(rows, ["score", "correct", "refusal_ok", "faithful", "context_relevance", "utilization",
                                "groundedness", "faithfulness", "answer_relevance", "citation_coverage"])
    lat = sorted(r["latency_ms"] for r in rows)
    totals = {"answer_cost_usd": round(sum(r["answer_cost_usd"] for r in rows), 4),
              "judge_cost_usd": round(sum(r["judge_cost_usd"] for r in rows), 4),
              "p50_latency_ms": lat[len(lat) // 2], "p95_latency_ms": lat[int(len(lat) * 0.95) - 1]}
    return {"kind": "answers", "config": cfg.as_dict(), "index_key": cfg.index_key,
            "golden_set_id": gs["id"], "docs": docs, "judge_model": judge_model, "summary": summary, "totals": totals, "rows": rows}
