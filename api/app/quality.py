"""Quality scorecard for one RAG run: the KPIs a team uses to decide what to fix.

Some KPIs are free (computed from the run itself); the rest come from one grader call to
Claude that labels each retrieved passage and each claim in the answer. From those labels:

Retrieval
  context_relevance   share of retrieved chunks relevant to the question (partial = 0.5)
  hit / gold rank     the expected passage is in the top k, at this rank (golden questions only)
  top_score, margin   similarity of the best chunk, and its lead over the k-th chunk
Context use ("attention")
  utilization         share of the relevant chunks the answer actually drew on. Claude's real
                      attention weights are not exposed by the API, so this is measured from
                      what the answer cites and the grader's claim-to-passage links.
  noise_used          chunks the answer drew on that the grader judged irrelevant
  citation_coverage   share of answer sentences that carry a citation
Generation
  groundedness        share of the answer's claims stated in (or directly implied by) a passage
  faithfulness        share of claims that do not contradict a passage (catches distortions;
                      an unsupported claim lowers groundedness, a contradicted one both)
  answer_relevance    how directly the answer addresses the question (1-5 scaled to 0-1)
  correctness         against the expected answer (golden questions only; partial = 0.5)

The diagnosis turns these into "where did it go wrong" lines: retrieval, context or generation.
"""
from __future__ import annotations

import json
import re
import time

import anthropic

from .config import PRICES, SETTINGS, fallback_kwargs

GRADER_SYSTEM = """You audit one answer from a retrieval-augmented assistant that must answer only from
the passages it retrieved. You get the question, sometimes the expected answer, the numbered passages,
and the assistant's answer. Be strict and brief.

- passages: for EVERY passage number, its relevance to the question: "relevant" (contains information
  needed for the answer), "partial" (related, a little useful information), "irrelevant".
- claims: split the answer into atomic factual claims. Skip statements that the assistant does not
  know, offers of help, and filler. For each claim: status "supported" (stated in or directly implied
  by a passage), "unsupported" (not in any passage), or "contradicted" (a passage says otherwise),
  plus the numbers of the passages that support it (empty if none).
- answer_relevance: 1-5. 5 = answers exactly what was asked, 3 = answers it with much off-topic
  material or only partly, 1 = does not address the question.
- refused: true if the assistant said it did not know or could not answer from the passages.
- verdict: only when an expected answer is given, else "n/a". "correct" if the answer states the key
  facts of the expected answer without contradicting it; "partial" if it has some of them or adds a
  material error; "incorrect" otherwise. When the question is marked not answerable, "correct" only
  if the assistant declined to answer.
- The [n] markers in the answer number its citations in order of first use; they are NOT passage
  numbers. Ignore citation numbering.
- reason: one sentence on the most important problem, or why it is good."""

GRADER_SCHEMA = {
    "type": "object",
    "properties": {
        "passages": {"type": "array", "items": {
            "type": "object",
            "properties": {"n": {"type": "integer"},
                           "relevance": {"type": "string", "enum": ["relevant", "partial", "irrelevant"]}},
            "required": ["n", "relevance"], "additionalProperties": False}},
        "claims": {"type": "array", "items": {
            "type": "object",
            "properties": {"claim": {"type": "string"},
                           "status": {"type": "string", "enum": ["supported", "unsupported", "contradicted"]},
                           "passages": {"type": "array", "items": {"type": "integer"}}},
            "required": ["claim", "status", "passages"], "additionalProperties": False}},
        "answer_relevance": {"type": "integer"},
        "refused": {"type": "boolean"},
        "verdict": {"type": "string", "enum": ["correct", "partial", "incorrect", "n/a"]},
        "reason": {"type": "string"},
    },
    "required": ["passages", "claims", "answer_relevance", "refused", "verdict", "reason"],
    "additionalProperties": False,
}


def _cost(model: str, inp: int, out: int) -> float:
    pin, pout = PRICES.get(model, (0, 0))
    return inp * pin / 1e6 + out * pout / 1e6


def free_kpis(answer: str, retrieved: list[dict], citations: list[dict]) -> dict:
    """KPIs that need no model call."""
    sentences = [s for s in re.split(r"(?<=[.!?])\s+|\n+", answer) if len(s.strip()) > 15]
    cited = [s for s in sentences if re.search(r"\[\d+\]", s)]
    scores = [r["score"] for r in retrieved]
    return {
        "citation_coverage": round(len(cited) / len(sentences), 3) if sentences else None,
        "cited_chunks": len({c["chunk_id"] for c in citations}),
        "top_score": round(scores[0], 4) if scores else None,
        "kth_score": round(scores[-1], 4) if scores else None,
        "margin": round(scores[0] - scores[-1], 4) if len(scores) > 1 else None,
    }


def grade(question: str, answer: str, retrieved: list[dict], expected: str | None = None,
          answerable: bool | None = None, model: str | None = None,
          client: anthropic.Anthropic | None = None) -> dict:
    """One grader call; returns its raw labels plus cost and time."""
    model = model or SETTINGS.judge_model
    client = client or anthropic.Anthropic()
    passages = "\n\n".join(f"<passage n=\"{r['rank']}\" title=\"{r['title']} › {r['heading']}\">\n{r['text']}\n</passage>"
                           for r in retrieved)
    parts = [f"<question>{question}</question>"]
    if expected:
        parts.append(f"<expected_answer>{expected}</expected_answer>")
    if answerable is not None:
        parts.append(f"<answerable>{'yes' if answerable else 'no: the documents do not cover it'}</answerable>")
    parts += [f"<passages>\n{passages}\n</passages>", f"<assistant_answer>{answer}</assistant_answer>"]
    t = time.perf_counter()
    resp = client.beta.messages.create(
        model=model, max_tokens=8000, system=GRADER_SYSTEM,
        messages=[{"role": "user", "content": "\n".join(parts)}],
        output_config={"effort": SETTINGS.judge_effort, "format": {"type": "json_schema", "schema": GRADER_SCHEMA}},
        **fallback_kwargs(model),
    )
    if resp.stop_reason == "refusal":
        raise RuntimeError(f"grader declined: {getattr(resp, 'stop_details', None)}")
    data = json.loads(next(b.text for b in resp.content if b.type == "text"))
    data["model"] = resp.model
    data["cost_usd"] = round(_cost(resp.model, resp.usage.input_tokens, resp.usage.output_tokens), 6)
    data["ms"] = round((time.perf_counter() - t) * 1000)
    return data


def kpis(g: dict, retrieved: list[dict], citations: list[dict], gold: dict | None) -> dict:
    """Combine grader labels with the run into the scorecard numbers (0-1, None = not applicable)."""
    k = len(retrieved) or 1
    rel = {p["n"]: p["relevance"] for p in g["passages"]}
    relevant = {n for n, v in rel.items() if v in ("relevant", "partial")}
    n_rel = sum(v == "relevant" for v in rel.values())
    n_part = sum(v == "partial" for v in rel.values())
    claims = g["claims"]
    sup = sum(c["status"] == "supported" for c in claims)
    con = sum(c["status"] == "contradicted" for c in claims)
    rank_of = {r["chunk_id"]: r["rank"] for r in retrieved}
    used = {rank_of[c["chunk_id"]] for c in citations if c["chunk_id"] in rank_of}
    used |= {n for c in claims if c["status"] == "supported" for n in c["passages"]}
    out = {
        "context_relevance": round((n_rel + 0.5 * n_part) / k, 3),
        "relevant_chunks": n_rel, "partial_chunks": n_part, "k": len(retrieved),
        "utilization": round(len(used & relevant) / len(relevant), 3) if relevant and not g["refused"] else None,
        "noise_used": len(used - relevant),
        "claims": len(claims), "unsupported": sum(c["status"] == "unsupported" for c in claims), "contradicted": con,
        "groundedness": round(sup / len(claims), 3) if claims else None,
        "faithfulness": round(1 - con / len(claims), 3) if claims else None,
        "answer_relevance": round((min(5, max(1, g["answer_relevance"])) - 1) / 4, 3),
        "correctness": {"correct": 1.0, "partial": 0.5, "incorrect": 0.0}.get(g["verdict"]),
        "refused": g["refused"],
    }
    if gold and not gold.get("unanswerable") and not gold.get("no_evidence"):
        out["hit"] = bool(gold.get("in_top_k"))
        out["gold_rank"] = gold.get("best_rank")
    return out


def diagnose(m: dict, gold: dict | None, top_k: int) -> list[dict]:
    """Turn the KPIs into decisions: which stage is the problem, and what to try."""
    d: list[dict] = []
    unanswerable = bool(gold and gold.get("unanswerable"))
    if unanswerable:
        d.append({"level": "good" if m["refused"] else "bad", "stage": "generation",
                  "text": "Correctly said it doesn't know: the documents don't cover this." if m["refused"]
                  else "Answered a question the documents don't cover: tighten the prompt or check for invented facts."})
        return d
    if gold and "hit" in m and not m["hit"]:
        d.append({"level": "bad", "stage": "retrieval",
                  "text": f"The expected passage ranked {m.get('gold_rank') or '?'}, outside the top {top_k}: "
                          "Claude never saw it. Try more context (top-k), hybrid search, reranking or a different chunk size."})
    if m["relevant_chunks"] + m["partial_chunks"] == 0:
        d.append({"level": "bad", "stage": "retrieval",
                  "text": "None of the retrieved chunks is relevant to the question: a retrieval failure."})
    elif m["context_relevance"] < 0.5:
        d.append({"level": "warn", "stage": "retrieval",
                  "text": f"Only {m['relevant_chunks']} of {m['k']} chunks are relevant: the context is mostly noise. "
                          "Fewer chunks (lower top-k), smaller chunks or reranking would cut it."})
    if m["refused"] and m["relevant_chunks"] > 0:
        d.append({"level": "warn", "stage": "generation",
                  "text": "Said it doesn't know although relevant chunks were retrieved: the answer may be split across chunks, "
                          "or the prompt is too cautious."})
    if m["contradicted"]:
        d.append({"level": "bad", "stage": "generation",
                  "text": f"{m['contradicted']} claim(s) contradict the passages: the answer distorts its sources."})
    if m["unsupported"]:
        d.append({"level": "warn" if (m["groundedness"] or 0) >= 0.7 else "bad", "stage": "generation",
                  "text": f"{m['unsupported']} of {m['claims']} claims aren't in the passages: the model added facts "
                          "(hallucination risk)."})
    if m["utilization"] is not None and m["utilization"] < 0.5:
        d.append({"level": "warn", "stage": "context",
                  "text": "The answer used under half of the relevant chunks: useful information was left out "
                          "(the answer may be incomplete)."})
    if m["noise_used"]:
        d.append({"level": "warn", "stage": "context",
                  "text": f"The answer drew on {m['noise_used']} chunk(s) the grader judged irrelevant: off-topic material leaked in."})
    if m["answer_relevance"] < 0.75 and not m["refused"]:
        d.append({"level": "warn", "stage": "generation",
                  "text": "The answer drifts from the question (low answer relevance)."})
    if m.get("correctness") == 0.0 and not any(x["level"] == "bad" for x in d):
        d.append({"level": "bad", "stage": "generation", "text": "The answer doesn't match the expected answer."})
    if not d:
        d.append({"level": "good", "stage": "all",
                  "text": "Healthy run: relevant context, grounded and faithful answer, on topic."})
    return d


def scorecard(question: str, answer: str, retrieved: list[dict], citations: list[dict], gold: dict | None,
              top_k: int, expected: str | None = None, answerable: bool | None = None,
              model: str | None = None, client: anthropic.Anthropic | None = None) -> dict:
    g = grade(question, answer, retrieved, expected, answerable, model, client)
    m = {**kpis(g, retrieved, citations, gold), **free_kpis(answer, retrieved, citations)}
    return {
        "kpis": m,
        "diagnosis": diagnose(m, gold, top_k),
        "passages": g["passages"],
        "claims": g["claims"],
        "verdict": g["verdict"],
        "reason": g["reason"],
        "grader": {"model": g["model"], "cost_usd": g["cost_usd"], "ms": g["ms"]},
    }
