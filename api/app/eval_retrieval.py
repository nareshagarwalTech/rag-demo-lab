"""Retrieval-only evaluation over the golden set: no model calls, runs in seconds.

Evidence is stored as (doc, verbatim quote), not chunk ids, so the golden set stays
valid when chunking changes. A retrieved chunk "covers" a quote when it contains it.

    docker compose exec api python -m app.eval_retrieval [--k 5]
"""
import argparse
import json
import re
from collections import defaultdict

from .config import DEFAULT_CONFIG, SETTINGS
from .stages import OllamaEmbedder, VectorRetriever
from .store import connect


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip().lower()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--k", type=int, default=DEFAULT_CONFIG.top_k)
    args = ap.parse_args()
    cfg = DEFAULT_CONFIG.with_overrides(top_k=args.k)

    golden = [json.loads(l) for l in open(SETTINGS.golden_file) if l.strip()]
    conn = connect()
    docs = {slug: norm(content) for slug, content in conn.execute("SELECT slug, content FROM documents")}

    # 1. Every evidence quote must exist in its document, or the golden set is wrong.
    bad = [(g["id"], e["doc"]) for g in golden for e in g["evidence"]
           if norm(e["quote"]) not in docs.get(e["doc"], "")]
    if bad:
        print("Evidence quotes not found in corpus:", bad)
        raise SystemExit(1)

    index_cfg = ", ".join(r[0] for r in conn.execute("SELECT DISTINCT config FROM chunks"))
    n_chunks = conn.execute("SELECT count(*) FROM chunks").fetchone()[0]
    retriever = VectorRetriever(conn, OllamaEmbedder(cfg.embed_model))
    by_tag = defaultdict(lambda: {"n": 0, "recall": 0.0, "hit": 0, "mrr": 0.0})
    rows = []
    for g in golden:
        if not g["evidence"]:
            continue  # unanswerable: nothing to retrieve; judged at generation time
        hits = retriever.retrieve(g["question"], cfg)
        texts = [norm(h.text) for h in hits]
        covered = [any(norm(e["quote"]) in t for t in texts) for e in g["evidence"]]
        first = next((i + 1 for i, t in enumerate(texts)
                      if any(norm(e["quote"]) in t for e in g["evidence"])), None)
        recall = sum(covered) / len(covered)
        rr = 1 / first if first else 0.0
        rows.append((g["id"], recall, first, g["question"][:60]))
        for tag in g["tags"] + ["ALL"]:
            s = by_tag[tag]
            s["n"] += 1; s["recall"] += recall; s["hit"] += recall == 1.0; s["mrr"] += rr

    print(f"\nRetrieval: {cfg.retriever}, top_k={cfg.top_k}; index: {index_cfg} ({n_chunks} chunks)\n")
    for qid, recall, first, q in rows:
        mark = "ok " if recall == 1.0 else ("½  " if recall else "MISS")
        print(f"  {mark} {qid}  rank={first or '-':<3} {q}")
    print(f"\n  {'tag':<14}{'n':>3}  recall@{cfg.top_k}  hit@{cfg.top_k}   MRR")
    for tag in sorted(by_tag, key=lambda t: (t == "ALL", t)):
        s = by_tag[tag]
        print(f"  {tag:<14}{s['n']:>3}   {s['recall']/s['n']:.2f}     {s['hit']/s['n']:.2f}   {s['mrr']/s['n']:.2f}")


if __name__ == "__main__":
    main()
