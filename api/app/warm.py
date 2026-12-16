"""Build everything the concept cards need ahead of a demo, so each card runs in seconds.

    docker compose exec api python -m app.warm      (or scripts/warm.sh)

For every card and every column it builds the index (chunk + embed, free), the SPLADE vectors
and the document summaries a column uses, loads the reranker models once and fits the embedding
map. Already-built pieces are skipped, so a second run takes seconds. Costs: summaries and
contextual chunk lines are written by Claude Haiku the first time (about $0.50 in all)."""
from __future__ import annotations

import time

import httpx
import yaml

from .main import CONCEPTS_DIR, ConfigIn
from .pipeline import ensure_index
from .retrieval import _models, ensure_sparse, ensure_summaries
from .stages import OllamaEmbedder
from .store import connect, corpus_docs


def configs() -> list[tuple[str, dict]]:
    cards = (yaml.safe_load((CONCEPTS_DIR / "cards.yml").read_text(encoding="utf-8")) or {}).get("cards") or {}
    out, seen = [], set()
    for cid, c in cards.items():
        for v in c.get("variants") or [{}]:
            opts = {**(c.get("options") or {}), **(v.get("options") or {})}
            key = repr(sorted(opts.items()))
            if key not in seen:
                seen.add(key)
                out.append((f"{cid} · {v.get('label', 'default')}", opts))
    return out


def main() -> None:
    t0 = time.time()
    conn = connect()
    done_keys = set()
    for label, opts in configs():
        cfg = ConfigIn(**opts).to_config()
        docs = corpus_docs(conn, cfg.corpus, cfg.planted)
        tag = (cfg.index_key, cfg.corpus)
        if tag not in done_keys:
            t = time.time()
            res = ensure_index(cfg)
            done_keys.add(tag)
            print(f"index  {cfg.index_key:60} {cfg.corpus:8} {res.get('chunks', '?'):>6} chunks "
                  f"{time.time() - t:6.1f}s  ({label})", flush=True)
        if cfg.retriever in ("splade", "hybrid_splade"):
            t = time.time()
            n = ensure_sparse(conn, cfg.index_key, docs)
            print(f"splade {cfg.index_key:60} {n} new vectors {time.time() - t:6.1f}s", flush=True)
        if cfg.representation == "chunks_summaries":
            t = time.time()
            n = ensure_summaries(conn, OllamaEmbedder(cfg.embed_model), cfg.corpus, docs)
            print(f"summaries {cfg.corpus} {n} new {time.time() - t:6.1f}s", flush=True)
    t = time.time()
    # Downloads each model once. The models container holds one model in memory at a time, so the
    # cross-encoder goes last: it is the one the tours and the Enterprise preset use.
    for path in ("/colbert", "/rerank"):
        _models(path, {"query": "warm up", "documents": ["warm up"]})
    print(f"models  reranker and ColBERT loaded {time.time() - t:6.1f}s", flush=True)
    t = time.time()
    for corpus in ("policy", "ops"):  # the map is cached in the API process, so fit it there
        httpx.post("http://localhost:8000/map", json={"persona": "employee", "options": {"corpus": corpus},
                                                      "questions": []}, timeout=900).raise_for_status()
    print(f"map     policy and ops fitted {time.time() - t:6.1f}s", flush=True)
    t = time.monotonic()
    for mode in ("lazy", "local", "global"):  # graphs are cached in the API process too; extraction is in the DB
        job = httpx.post("http://localhost:8000/graph/build", json={"corpus": "themes", "persona": "employee",
                                                                     "mode": mode}, timeout=60).json()
        while True:
            j = httpx.get(f"http://localhost:8000/jobs/{job['id']}", timeout=60).json()
            if j["status"] != "running":
                break
            time.sleep(3)
        r = j.get("result") or {}
        print(f"graph   themes {mode:6} {r.get('nodes_total', '?')} nodes, {r.get('communities_total', '?')} communities, "
              f"index cost ${r.get('index_cost_usd', 0):.2f} {j['status']} {time.monotonic() - t:6.1f}s", flush=True)
    t = time.time()  # stage 8: the SciFact HNSW index the tuning card starts on (built once, then reused)
    r = httpx.post("http://localhost:8000/scale/live/hnsw", json={"m": 16, "ef_construction": 64, "ef_search": 40},
                   timeout=300).json()
    print(f"scifact HNSW m16 efc64 recall {r.get('recall')} {time.time() - t:6.1f}s", flush=True)
    print(f"warm in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
