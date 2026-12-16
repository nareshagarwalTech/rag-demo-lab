"""Phase 3 gate: before-and-after numbers for any option.

measure(base, change) runs the golden set under both configs. Retrieval metrics (recall@k, MRR,
nDCG@k) cost nothing; graded answers (correctness, faithfulness, refusal accuracy, latency, cost)
run on a sample when asked. Each question gets a failure label, so the change's effect is shown
both as numbers and as which questions it fixed or broke."""
from __future__ import annotations

from typing import Callable

from .config import RunConfig
from .evaluation import answer_eval, retrieval_eval
from .pipeline import ensure_index

# A graded run costs about one answer call plus one Opus judge call per question.
EST_ANSWER_USD = 0.012
EST_JUDGE_USD = 0.03


def changed(base: RunConfig, change: RunConfig) -> dict:
    b, c = base.as_dict(), change.as_dict()
    return {k: {"before": b.get(k), "after": v} for k, v in c.items() if b.get(k) != v}


def estimate(n_answers: int, configs: int = 2) -> float:
    return round(n_answers * configs * (EST_ANSWER_USD + EST_JUDGE_USD), 2)


def failure(r: dict | None, a: dict | None, top_k: int) -> str:
    """Why a question went wrong, first cause first (or "ok")."""
    if a is not None:
        if not a["answerable"]:
            return "ok" if a["refused"] else "answered when it should have refused"
        if a["refused"]:
            return "refused when it should have answered"
    if r is not None:
        best = r.get("best_rank")
        if best is None:
            return "not retrieved"
        if not r["hit"]:
            return "ranked low" if best > top_k else "partly retrieved"
    if a is not None:
        if a.get("trimmed") and not a.get("gold_in_top_k"):
            return "cut from the prompt"
        if not a["faithful"]:
            return "not grounded"
        if a["correct"] is False:
            return "wrong answer"
    return "ok"


def _retrieval(cfg, gs, persona, progress, tag):
    try:
        res = retrieval_eval(cfg, gs, persona=persona,
                             progress=lambda p: progress({**p, "config": tag}))
    except RuntimeError as e:  # e.g. a golden set without evidence quotes
        return None, str(e)
    return res, None


def measure(base: RunConfig, change: RunConfig, gs: dict, persona=None, answers: int = 0,
            progress: Callable[[dict], None] | None = None) -> dict:
    progress = progress or (lambda _: None)
    for tag, cfg in (("before", base), ("after", change)):
        progress({"step": "index", "config": tag})
        ensure_index(cfg, lambda p, t=tag: progress({**p, "step": "index", "config": t}))

    out = {"golden_set_id": gs["id"], "golden_set": gs["name"], "changed": changed(base, change),
           "persona": getattr(persona, "id", None), "configs": {}}
    rows: dict[str, dict] = {}
    for tag, cfg in (("before", base), ("after", change)):
        res, err = _retrieval(cfg, gs, persona, progress, tag)
        summ = {"index_key": cfg.index_key, "top_k": cfg.top_k, "retrieval_error": err}
        if res:
            a = res["summary"]["ALL"]
            summ["retrieval"] = {"n": a["n"], "recall": a["recall"], "mrr": a["rr"], "ndcg": a["ndcg"],
                                 "precision": a["precision"]}
            for r in res["rows"]:
                rows.setdefault(r["id"], {"id": r["id"], "question": r["question"], "tags": r["tags"]})[f"r_{tag}"] = r
        out["configs"][tag] = summ

    if answers:
        # the same sample for both: answerable questions first, then the ones it should refuse
        qs = gs["questions"]
        pick = ([q for q in qs if q["answerable"]][:max(1, answers - max(1, answers // 5))] +
                [q for q in qs if not q["answerable"]][:max(1, answers // 5)])[:answers]
        for tag, cfg in (("before", base), ("after", change)):
            res = answer_eval(cfg, gs, persona=persona, questions=pick,
                              progress=lambda p, t=tag: progress({**p, "config": t}))
            s, t = res["summary"]["ALL"], res["totals"]
            n = max(len(res["rows"]), 1)
            out["configs"][tag]["answers"] = {
                "n": len(res["rows"]), "correctness": s["score"], "correct": s["correct"],
                "faithful": s["faithful"], "refusal_accuracy": s["refusal_ok"],
                "citation_coverage": s.get("citation_coverage"),
                "p50_latency_ms": t["p50_latency_ms"], "p95_latency_ms": t["p95_latency_ms"],
                "cost_per_question_usd": round(t["answer_cost_usd"] / n, 5),
                "judge_cost_usd": t["judge_cost_usd"]}
            for r in res["rows"]:
                rows.setdefault(r["id"], {"id": r["id"], "question": r["question"], "tags": r["tags"]})[f"a_{tag}"] = r

    # per question: the failure label before and after, and what flipped
    qrows = []
    for q in rows.values():
        lab = {t: failure(q.get(f"r_{t}"), q.get(f"a_{t}"), (base if t == "before" else change).top_k)
               for t in ("before", "after")}
        flip = ("fixed" if lab["before"] != "ok" and lab["after"] == "ok" else
                "broke" if lab["before"] == "ok" and lab["after"] != "ok" else
                "changed" if lab["before"] != lab["after"] else "same")
        rb, ra = q.get("r_before") or {}, q.get("r_after") or {}
        ab, aa = q.get("a_before") or {}, q.get("a_after") or {}
        qrows.append({"id": q["id"], "question": q["question"], "tags": q["tags"], "before": lab["before"],
                      "after": lab["after"], "flip": flip,
                      "rank_before": rb.get("first_rank"), "rank_after": ra.get("first_rank"),
                      "answer_before": ab.get("answer"), "answer_after": aa.get("answer"),
                      "verdict_before": ab.get("verdict"), "verdict_after": aa.get("verdict")})
    order = {"broke": 0, "fixed": 1, "changed": 2, "same": 3}
    qrows.sort(key=lambda r: (order[r["flip"]], r["id"]))
    out["questions"] = qrows
    out["failures"] = {t: _count(r[t] for r in qrows) for t in ("before", "after")}
    out["flips"] = _count(r["flip"] for r in qrows)
    out["deltas"] = _deltas(out["configs"])
    return out


def _count(xs) -> dict:
    d: dict = {}
    for x in xs:
        d[x] = d.get(x, 0) + 1
    return d


def _deltas(c: dict) -> dict:
    out = {}
    for group in ("retrieval", "answers"):
        b, a = c.get("before", {}).get(group), c.get("after", {}).get(group)
        if b and a:
            out[group] = {k: round(a[k] - b[k], 4) for k in a
                          if k != "n" and isinstance(a.get(k), (int, float)) and isinstance(b.get(k), (int, float))}
    return out

