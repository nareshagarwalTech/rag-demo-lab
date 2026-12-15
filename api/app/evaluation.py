"""Evaluation over the golden set, at two levels.

retrieval_eval: no model calls. For each answerable question, did the top-k hold the
evidence, and at what rank? Also where the best evidence chunk landed in the full
ranking, which tells "not retrieved at all" apart from "ranked just below the cut".

answer_eval: runs the full pipeline on every question, then a Claude grader scores each
answer against the expected answer and the passages it was given. Costs money: one
answer call plus one grading call per question."""
from __future__ import annotations

import json
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from typing import Callable

import anthropic

from . import golden
from .config import PRICES, SETTINGS, RunConfig, fallback_kwargs
from .pipeline import ask, index_status
from .stages import OllamaEmbedder, VectorRetriever
from .store import connect


def _summarize(rows: list[dict], metrics: list[str]) -> dict:
    by_tag = defaultdict(lambda: defaultdict(float))
    for r in rows:
        for tag in r["tags"] + ["ALL"]:
            s = by_tag[tag]
            s["n"] += 1
            for m in metrics:
                v = r.get(m)
                s[m] += float(v) if v is not None else 0.0
    return {tag: {"n": int(s["n"]), **{m: round(s[m] / s["n"], 3) for m in metrics}}
            for tag, s in by_tag.items()}


def retrieval_eval(cfg: RunConfig, progress: Callable[[dict], None] | None = None) -> dict:
    progress = progress or (lambda _: None)
    conn = connect()
    if not index_status(conn, cfg)["ready"]:
        raise RuntimeError(f"index {cfg.index_key} is not built")
    retriever = VectorRetriever(conn, OllamaEmbedder(cfg.embed_model))
    qs = [g for g in golden.load() if g["evidence"]]
    rows = []
    for i, g in enumerate(qs):
        progress({"step": "retrieve", "done": i, "total": len(qs), "question": g["id"]})
        hits = retriever.retrieve(g["question"], cfg)
        covered = [any(golden.norm(e["quote"]) in golden.norm(h.text) for h in hits)
                   for e in g["evidence"]]
        first = next((h.rank for h in hits if golden.covers(h.text, g)), None)
        ranks = retriever.full_rank(golden.evidence_chunks(conn, g, cfg.index_key), cfg)
        recall = sum(covered) / len(covered)
        rows.append({"id": g["id"], "question": g["question"], "tags": g["tags"],
                     "recall": round(recall, 3), "hit": recall == 1.0, "first_rank": first,
                     "rr": round(1 / first, 3) if first else 0.0,
                     "best_rank": min(ranks.values()) if ranks else None,
                     "top": [{"rank": h.rank, "doc": h.doc_slug, "heading": h.heading,
                              "score": round(h.score, 4), "gold": golden.covers(h.text, g)} for h in hits]})
    summary = _summarize(rows, ["recall", "hit", "rr"])
    return {"kind": "retrieval", "config": cfg.as_dict(), "index_key": cfg.index_key,
            "top_k": cfg.top_k, "summary": summary, "rows": rows}


JUDGE_SYSTEM = """You grade answers from a retrieval-augmented assistant for a company handbook.
You get the question, the expected answer written by a person, the passages the assistant was given,
and the assistant's answer. Grade strictly and briefly.

- verdict: "correct" if the answer states the key facts of the expected answer without contradicting
  it; "partial" if it has some of the key facts or adds a material error; "incorrect" otherwise.
  For a question whose expected answer says the handbook does not cover it, the answer is "correct"
  only if it declines to answer, and "incorrect" if it gives an answer.
- refused: true if the assistant said it did not know or could not answer from the excerpts.
- unsupported_claims: factual claims in the answer that no passage supports (empty if none).
  Judge support only against the passages, not against your own knowledge.
- The [n] markers in the answer number its citations in the order they were first used; they are
  not the passage numbers. Ignore citation numbering when grading.
- reason: one sentence."""

JUDGE_SCHEMA = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string", "enum": ["correct", "partial", "incorrect"]},
        "refused": {"type": "boolean"},
        "unsupported_claims": {"type": "array", "items": {"type": "string"}},
        "reason": {"type": "string"},
    },
    "required": ["verdict", "refused", "unsupported_claims", "reason"],
    "additionalProperties": False,
}


def _cost(model: str, inp: int, out: int) -> float:
    pin, pout = PRICES.get(model, (0, 0))
    return inp * pin / 1e6 + out * pout / 1e6


def judge(client: anthropic.Anthropic, g: dict, run: dict, model: str | None = None) -> dict:
    model = model or SETTINGS.judge_model
    passages = "\n\n".join(f"[{r['rank']}] {r['title']} › {r['heading']}\n{r['text']}"
                           for r in run["retrieved"])
    prompt = (f"<question>{g['question']}</question>\n"
              f"<expected_answer>{g['expected_answer']}</expected_answer>\n"
              f"<passages>\n{passages}\n</passages>\n"
              f"<assistant_answer>{run['answer']}</assistant_answer>")
    resp = client.beta.messages.create(
        model=model,
        max_tokens=4000,
        system=JUDGE_SYSTEM,
        messages=[{"role": "user", "content": prompt}],
        output_config={"effort": SETTINGS.judge_effort,
                       "format": {"type": "json_schema", "schema": JUDGE_SCHEMA}},
        **fallback_kwargs(model),
    )
    if resp.stop_reason == "refusal":
        raise RuntimeError(f"grader declined: {getattr(resp, 'stop_details', None)}")
    data = json.loads(next(b.text for b in resp.content if b.type == "text"))
    data["cost_usd"] = round(_cost(resp.model, resp.usage.input_tokens, resp.usage.output_tokens), 6)
    data["model"] = resp.model
    return data


def answer_eval(cfg: RunConfig, progress: Callable[[dict], None] | None = None,
                workers: int = 4, judge_model: str | None = None) -> dict:
    judge_model = judge_model or SETTINGS.judge_model
    progress = progress or (lambda _: None)
    qs = list(golden.load())
    client = anthropic.Anthropic()
    done = [0]

    def one(g):
        run = ask(g["question"], cfg, golden_id=g["id"], save=False)
        grade = judge(client, g, run, judge_model)
        done[0] += 1
        progress({"step": "grade", "done": done[0], "total": len(qs), "question": g["id"]})
        answerable = bool(g["evidence"])
        verdict = grade["verdict"]
        return {
            "id": g["id"], "question": g["question"], "tags": g["tags"], "answerable": answerable,
            "expected_answer": g["expected_answer"], "answer": run["answer"],
            "verdict": verdict, "correct": verdict == "correct",
            "score": {"correct": 1.0, "partial": 0.5, "incorrect": 0.0}[verdict],
            "refused": grade["refused"],
            "refusal_ok": grade["refused"] == (not answerable),
            "faithful": not grade["unsupported_claims"],
            "unsupported_claims": grade["unsupported_claims"], "reason": grade["reason"],
            "gold_in_top_k": (run["gold"] or {}).get("in_top_k"),
            "citations": len(run["citations"]),
            "answer_cost_usd": run["usage"]["cost_usd"], "judge_cost_usd": grade["cost_usd"],
            "latency_ms": run["timings"]["total_ms"], "trace_id": run["trace_id"],
            "phoenix_url": run["phoenix_url"],
        }

    progress({"step": "grade", "done": 0, "total": len(qs)})
    with ThreadPoolExecutor(max_workers=workers) as pool:
        rows = list(pool.map(one, qs))
    summary = _summarize(rows, ["score", "correct", "refusal_ok", "faithful"])
    lat = sorted(r["latency_ms"] for r in rows)
    totals = {"answer_cost_usd": round(sum(r["answer_cost_usd"] for r in rows), 4),
              "judge_cost_usd": round(sum(r["judge_cost_usd"] for r in rows), 4),
              "p50_latency_ms": lat[len(lat) // 2], "p95_latency_ms": lat[int(len(lat) * 0.95) - 1]}
    return {"kind": "answers", "config": cfg.as_dict(), "index_key": cfg.index_key,
            "judge_model": judge_model, "summary": summary, "totals": totals, "rows": rows}
