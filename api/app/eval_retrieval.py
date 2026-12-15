"""Retrieval-only evaluation over the golden set, from the command line (no model calls).
The same evaluation runs from the lab UI's Evaluate tab.

    docker compose exec api python -m app.eval_retrieval [--k 5] [--chunker fixed] [--chunk-chars 1200]
"""
import argparse

from .config import DEFAULT_CONFIG
from .evaluation import retrieval_eval
from . import golden
from .pipeline import ensure_index, setup
from .store import connect


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--k", type=int, default=None)
    ap.add_argument("--chunker", default=None)
    ap.add_argument("--chunk-chars", type=int, default=None)
    ap.add_argument("--chunk-overlap", type=int, default=None)
    ap.add_argument("--embed-model", default=None)
    a = ap.parse_args()
    cfg = DEFAULT_CONFIG.with_overrides(top_k=a.k, chunker=a.chunker, chunk_chars=a.chunk_chars,
                                        chunk_overlap=a.chunk_overlap, embed_model=a.embed_model)
    setup()
    gs = golden.get(connect(), None)  # the built-in handbook set, over its own documents
    ensure_index(cfg, docs=gs["docs"])
    res = retrieval_eval(cfg, gs, gs["docs"])
    k = cfg.top_k
    print(f"\nRetrieval: {cfg.retriever}, top_k={k}; index: {cfg.index_key}\n")
    for r in res["rows"]:
        mark = "ok " if r["hit"] else ("½  " if r["recall"] else "MISS")
        print(f"  {mark} {r['id']}  rank={r['first_rank'] or '-':<3} best={r['best_rank'] or '-':<4} {r['question'][:60]}")
    print(f"\n  {'tag':<14}{'n':>3}  recall@{k}  hit@{k}   MRR")
    for tag in sorted(res["summary"], key=lambda t: (t == "ALL", t)):
        s = res["summary"][tag]
        print(f"  {tag:<14}{s['n']:>3}   {s['recall']:.2f}     {s['hit']:.2f}   {s['rr']:.2f}")


if __name__ == "__main__":
    main()
