"""Stage 8: scale and FinOps.

Two kinds of evidence, side by side on every card:
- live: the same experiment on the 5,183 SciFact abstracts, run on this machine in a few seconds (pgvector HNSW,
  faiss IVF-PQ, int8 and binary quantization, four shards), with recall against exact search and nDCG against
  SciFact's human relevance labels;
- measured: the full-size runs from a rented cloud machine (1 million and 10 million vectors), stored as JSON in
  data/scale/results by scale/bench.py.

Also here: the stages the pipeline gained for this phase (model routing, the query-embedding cache), the live
index alias for blue-green switches, and the cost model behind the cost dashboard.
"""
from __future__ import annotations

import json
import math
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path

import numpy as np

from .config import DEFAULT_CONFIG, PRICES, SETTINGS
from .stages import Option
from .store import connect

DATA = Path(SETTINGS.corpus_dir).parent
SCIFACT = DATA / "scifact"
RESULTS = DATA / "scale" / "results"
K = 10
DIM = 256
EASY_MODEL = "claude-haiku-5-5"


# ---------------------------------------------------------------- pipeline stages added in Phase 6

class QueryEmbedCache:
    """The question's vector: from the embedding cache when it has been embedded before."""
    STAGE = "embed_query"
    OPTIONS = (
        Option("embed_cache", "Embedding cache", "Keep the vector of every question embedded; the same question "
               "again skips the embedding model", choices=(("off", "Off"), ("on", "On"))),
    )


class ModelRouter:
    """Model routing: a cheap model decides how hard the question is; easy ones go to the cheap model."""
    STAGE = "route_model"
    OPTIONS = (
        Option("model_routing", "Model routing", "Claude Haiku labels each question easy or hard first; easy ones are "
               "answered by Claude Haiku, hard ones by the model chosen in Generate",
               choices=(("off", "Off: always the chosen model"), ("on", "On: Claude Haiku for easy questions"))),
    )


ROUTE_SYSTEM = """You route questions to a model. Label the question "easy" or "hard" by what it asks for.
easy: it asks for one fact, number, name, date or yes/no, and a passage states it directly. Other figures in other
passages (another company's policy, an older version) don't make it hard.
hard: it asks to compare or rank things, combine several facts, calculate, explain why, or give advice or judgement.
Reply with JSON only: {"label": "easy" | "hard", "reason": "<at most 12 words>"}"""


def route_model(helper, question: str, ctx, chosen: str) -> dict:
    passages = "\n".join(f"[{i}] {h.text[:300]}" for i, h in enumerate(ctx[:6], 1))
    before = helper.cost
    out = helper.ask_json("model routing", ROUTE_SYSTEM, f"Question: {question}\n\nPassages:\n{passages}",
                          max_tokens=400) or {}
    label = out.get("label") if out.get("label") in ("easy", "hard") else "hard"
    model = EASY_MODEL if label == "easy" else chosen
    return {"label": label, "reason": out.get("reason", ""), "model": model, "chosen": chosen,
            "cost_usd": round(helper.cost - before, 6)}


# ---------------------------------------------------------------- blue-green: the live index alias

def init_scale(conn) -> None:
    conn.execute("""
        CREATE TABLE IF NOT EXISTS index_alias (
            alias TEXT PRIMARY KEY,
            embed_model TEXT NOT NULL,
            switched_at TIMESTAMPTZ DEFAULT now(),
            history JSONB NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS cost_samples (
            preset TEXT PRIMARY KEY,
            created_at TIMESTAMPTZ DEFAULT now(),
            sample JSONB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scifact_vec (
            id INT PRIMARY KEY,
            doc_id TEXT NOT NULL,
            shard INT NOT NULL,
            embedding vector(256) NOT NULL
        );""")
    conn.execute("INSERT INTO index_alias (alias, embed_model) VALUES ('live', %s) ON CONFLICT DO NOTHING",
                 (DEFAULT_CONFIG.embed_model,))
    if not conn.execute("SELECT 1 FROM scifact_vec LIMIT 1").fetchone():
        d = scifact()
        with conn.cursor() as cur, cur.copy("COPY scifact_vec (id, doc_id, shard, embedding) FROM STDIN") as cp:
            for i, (doc, v) in enumerate(zip(d["doc_ids"], d["docs"])):
                cp.write_row((i, doc, i % 4, "[" + ",".join(f"{x:.5f}" for x in v) + "]"))
        conn.execute("ANALYZE scifact_vec")


def live_alias(conn) -> dict:
    row = conn.execute("SELECT embed_model, switched_at, history FROM index_alias WHERE alias='live'").fetchone()
    return {"alias": "live", "embed_model": row[0], "switched_at": row[1].isoformat(), "history": row[2]}


def set_alias(conn, embed_model: str, gate: dict) -> dict:
    with conn.transaction():  # one row, one statement: every request after the commit reads the new index
        conn.execute("""UPDATE index_alias SET history = history || jsonb_build_array(jsonb_build_object(
                          'from', embed_model, 'to', %s::text, 'at', now(), 'gate', %s::jsonb)),
                        embed_model = %s, switched_at = now() WHERE alias = 'live'""",
                     (embed_model, json.dumps(gate), embed_model))
    return live_alias(conn)


# ---------------------------------------------------------------- SciFact, locally

@lru_cache(maxsize=1)
def scifact() -> dict:
    z = np.load(SCIFACT / "vectors_256.npz")
    docs, qs = z["docs"].astype(np.float32), z["queries"].astype(np.float32)
    doc_ids, query_ids = [str(x) for x in z["doc_ids"]], [str(x) for x in z["query_ids"]]
    qrels: dict[str, set] = {}
    for line in (SCIFACT / "qrels_test.jsonl").read_text().splitlines():
        r = json.loads(line)
        qrels.setdefault(str(r["query-id"]), set()).add(str(r["corpus-id"]))
    exact = np.argsort(-(qs @ docs.T), axis=1)[:, :K]
    return {"docs": docs, "queries": qs, "doc_ids": doc_ids, "query_ids": query_ids, "qrels": qrels, "exact": exact}


def _recall(found: list, exact: np.ndarray) -> float:
    return float(np.mean([len(set(f[:K]) & set(e)) / K for f, e in zip(found, exact)]))


def _ndcg(found: list, d: dict) -> float:
    """nDCG@10 against SciFact's human labels: is the search finding the abstracts people marked relevant?"""
    out = []
    for qi, f in enumerate(found):
        rel = d["qrels"].get(d["query_ids"][qi], set())
        if not rel:
            continue
        dcg = sum(1 / math.log2(r + 2) for r, i in enumerate(f[:K]) if d["doc_ids"][i] in rel)
        ideal = sum(1 / math.log2(r + 2) for r in range(min(len(rel), K)))
        out.append(dcg / ideal)
    return float(np.mean(out))


def _lat(ms: list[float]) -> dict:
    a = np.array(ms)
    return {"p50_ms": round(float(np.percentile(a, 50)), 3), "p95_ms": round(float(np.percentile(a, 95)), 3)}


_hnsw_lock = threading.Lock()


def live_hnsw(m: int = 16, ef_construction: int = 64, ef_search: int = 40) -> dict:
    """Build an HNSW index on the SciFact vectors with these settings and query it with the 300 claims."""
    d = scifact()
    with _hnsw_lock:  # one build at a time; a build with the same settings is reused
        conn = connect()
        name = f"scifact_hnsw_m{m}_e{ef_construction}"
        built = conn.execute("SELECT 1 FROM pg_indexes WHERE indexname=%s", (name,)).fetchone()
        build_ms = None
        if not built:
            for (old,) in conn.execute("SELECT indexname FROM pg_indexes WHERE tablename='scifact_vec' "
                                       "AND indexname LIKE 'scifact_hnsw_%'").fetchall():
                conn.execute(f"DROP INDEX {old}")
            t = time.perf_counter()
            conn.execute(f"CREATE INDEX {name} ON scifact_vec USING hnsw (embedding vector_ip_ops) "
                         f"WITH (m={int(m)}, ef_construction={int(ef_construction)})")
            build_ms = round((time.perf_counter() - t) * 1000)
        size = conn.execute("SELECT pg_relation_size(%s::regclass)", (name,)).fetchone()[0]
        found, ms = [], []
        with conn.transaction():
            conn.execute(f"SET LOCAL hnsw.ef_search = {int(ef_search)}")
            for q in d["queries"]:
                t = time.perf_counter()
                rows = conn.execute("SELECT id FROM scifact_vec ORDER BY embedding <#> %s LIMIT 10", (q,)).fetchall()
                ms.append((time.perf_counter() - t) * 1000)
                found.append([r[0] for r in rows])
    return {"n": len(d["docs"]), "m": m, "ef_construction": ef_construction, "ef_search": ef_search,
            "build_ms": build_ms, "reused_index": build_ms is None, "index_kb": round(size / 1024),
            "recall": round(_recall(found, d["exact"]), 4), "ndcg": round(_ndcg(found, d), 4), **_lat(ms)}


def live_quant(candidates: int = 40) -> dict:
    """float32, int8 and binary copies of the same vectors, each scanned in full (so only the quantization
    differs), with and without rescoring the top candidates against the float32 vectors."""
    d = scifact()
    X, Q = d["docs"], d["queries"]
    out = []

    def run(score_fn, rescore: int | None):
        found, ms = [], []
        for q in Q:
            t = time.perf_counter()
            s = score_fn(q)
            if rescore:
                cand = np.argpartition(-s, rescore)[:rescore]
                top = cand[np.argsort(-(X[cand] @ q))][:K]
            else:
                top = np.argpartition(-s, K)[:K]
                top = top[np.argsort(-s[top])]
            ms.append((time.perf_counter() - t) * 1000)
            found.append(list(top))
        return found, ms

    found, ms = run(lambda q: X @ q, None)
    out.append({"type": "float32", "bytes_per_vector": DIM * 4, "memory_kb": round(X.nbytes / 1024),
                "recall": round(_recall(found, d["exact"]), 4), "ndcg": round(_ndcg(found, d), 4), **_lat(ms),
                "rescored": None})
    lo, hi = X.min(axis=0), X.max(axis=0)
    scale = (hi - lo) / 255
    X8 = np.round((X - lo) / scale).astype(np.uint8)
    deq = X8.astype(np.float32) * scale + lo  # what an int8 index reads back
    row = {"type": "int8 (scalar quantization)", "bytes_per_vector": DIM, "memory_kb": round(X8.nbytes / 1024)}
    found, ms = run(lambda q: deq @ q, None)
    row.update(recall=round(_recall(found, d["exact"]), 4), ndcg=round(_ndcg(found, d), 4), **_lat(ms))
    found, ms = run(lambda q: deq @ q, candidates)
    row["rescored"] = {"candidates": candidates, "recall": round(_recall(found, d["exact"]), 4),
                       "ndcg": round(_ndcg(found, d), 4), **_lat(ms)}
    out.append(row)
    XB = np.packbits(X > 0, axis=1)
    pop = np.array([bin(i).count("1") for i in range(256)], dtype=np.uint8)

    def hamming_score(q):
        qb = np.packbits(q > 0)
        return -pop[np.bitwise_xor(XB, qb)].sum(axis=1).astype(np.float32)

    row = {"type": "binary (1 bit per dimension)", "bytes_per_vector": DIM // 8, "memory_kb": round(XB.nbytes / 1024)}
    found, ms = run(hamming_score, None)
    row.update(recall=round(_recall(found, d["exact"]), 4), ndcg=round(_ndcg(found, d), 4), **_lat(ms))
    found, ms = run(hamming_score, candidates * 2)
    row["rescored"] = {"candidates": candidates * 2, "recall": round(_recall(found, d["exact"]), 4),
                       "ndcg": round(_ndcg(found, d), 4), **_lat(ms)}
    out.append(row)
    return {"n": len(X), "types": out}


def live_indexes(nprobe: int = 8) -> dict:
    """faiss index families on the SciFact vectors: graph (HNSW), clustered (IVF-Flat), compressed (IVF-PQ),
    and IVF-PQ with an exact re-score of its top candidates (what a DiskANN-style index does from disk)."""
    import faiss
    d = scifact()
    X, Q = np.ascontiguousarray(d["docs"]), np.ascontiguousarray(d["queries"])
    faiss.omp_set_num_threads(1)
    out = []

    def measure(name, family, make, set_param, note=""):
        t = time.perf_counter()
        idx = make()
        if not idx.is_trained:
            idx.train(X)
        idx.add(X)
        build_ms = round((time.perf_counter() - t) * 1000)
        if set_param:
            set_param(idx)
        found, ms = [], []
        for q in Q:
            t = time.perf_counter()
            _, I = idx.search(q[None, :], K)
            ms.append((time.perf_counter() - t) * 1000)
            found.append(list(I[0]))
        mem = len(faiss.serialize_index(idx))
        out.append({"index": name, "family": family, "build_ms": build_ms, "memory_kb": round(mem / 1024),
                    "recall": round(_recall(found, d["exact"]), 4), "ndcg": round(_ndcg(found, d), 4),
                    **_lat(ms), "note": note})

    nlist = 64
    measure("Exact (flat)", "exact", lambda: faiss.IndexFlatIP(DIM), None)
    measure("HNSW (m=32)", "graph", lambda: faiss.IndexHNSWFlat(DIM, 32, faiss.METRIC_INNER_PRODUCT),
            lambda i: setattr(i.hnsw, "efSearch", 64))
    measure(f"IVF-Flat ({nlist} lists, nprobe {nprobe})", "clustered",
            lambda: faiss.IndexIVFFlat(faiss.IndexFlatIP(DIM), DIM, nlist, faiss.METRIC_INNER_PRODUCT),
            lambda i: setattr(i, "nprobe", nprobe))
    measure(f"IVF-PQ (32 bytes per vector, nprobe {nprobe})", "compressed",
            lambda: faiss.IndexIVFPQ(faiss.IndexFlatIP(DIM), DIM, nlist, 32, 6, faiss.METRIC_INNER_PRODUCT),
            lambda i: setattr(i, "nprobe", nprobe))

    def refine():
        base = faiss.IndexIVFPQ(faiss.IndexFlatIP(DIM), DIM, nlist, 32, 6, faiss.METRIC_INNER_PRODUCT)
        r = faiss.IndexRefineFlat(base)
        r.k_factor = 8
        return r

    measure(f"IVF-PQ + exact re-score of the top {K * 8}", "compressed", refine,
            lambda i: setattr(faiss.downcast_index(i.base_index), "nprobe", nprobe),
            note="keeps the full vectors to re-score (in memory here; on SSD in a DiskANN-style index)")
    return {"n": len(X), "nprobe": nprobe, "indexes": out}


def live_shards(shards: int = 4) -> dict:
    """The same 300 claims against one table, then against four shards searched at the same time and merged."""
    d = scifact()
    conn = connect()
    one, found1 = [], []
    for q in d["queries"]:
        t = time.perf_counter()
        rows = conn.execute("SELECT id FROM scifact_vec ORDER BY embedding <#> %s LIMIT 10", (q,)).fetchall()
        one.append((time.perf_counter() - t) * 1000)
        found1.append([r[0] for r in rows])
    conns = [connect() for _ in range(shards)]
    for c in conns:  # exact scans in each shard, so recall stays comparable with the single table
        c.execute("SET enable_indexscan = off")
    total, slowest, merge, found = [], [], [], []
    per = [[] for _ in range(shards)]

    def search(i, q):
        t = time.perf_counter()
        rows = conns[i].execute("SELECT id, embedding <#> %s AS s FROM scifact_vec WHERE shard=%s "
                                "ORDER BY embedding <#> %s LIMIT 10", (q, i, q)).fetchall()
        return rows, (time.perf_counter() - t) * 1000

    with ThreadPoolExecutor(shards) as ex:
        for q in d["queries"]:
            t = time.perf_counter()
            parts = list(ex.map(lambda i: search(i, q), range(shards)))
            m0 = time.perf_counter()
            top = sorted((r for rows, _ in parts for r in rows), key=lambda r: r[1])[:K]
            m1 = time.perf_counter()
            total.append((m1 - t) * 1000)
            merge.append((m1 - m0) * 1000)
            slowest.append(max(ms for _, ms in parts))
            for i, (_, ms) in enumerate(parts):
                per[i].append(ms)
            found.append([r[0] for r in top])
    return {"n": len(d["docs"]), "shards": shards,
            "one": {"recall": round(_recall(found1, d["exact"]), 4), **_lat(one)},
            "four": {"recall": round(_recall(found, d["exact"]), 4), **_lat(total),
                     "per_shard": [_lat(x) for x in per], "slowest_shard": _lat(slowest),
                     "fanout_overhead": _lat(list(np.array(total) - np.array(slowest))), "merge": _lat(merge)}}


def measured() -> dict:
    """The cloud runs (scale/bench.py), if they have been copied into data/scale/results."""
    out = {}
    if RESULTS.exists():
        for p in sorted(RESULTS.glob("*.json")):
            out[p.stem] = json.loads(p.read_text())
    return out


# ---------------------------------------------------------------- cost model

def per_question(rows: list[dict]) -> dict:
    """Average cost and time per question, split by stage, from sample runs of one preset."""
    stages: dict[str, dict] = {}

    def add(stage, usd=0.0, ms=0.0):
        s = stages.setdefault(stage, {"usd": 0.0, "ms": 0.0})
        s["usd"] += usd
        s["ms"] += ms

    for r in rows:
        u, t = r.get("usage") or {}, r.get("timings") or {}
        helper = sum(c.get("cost_usd", 0) for c in u.get("helper_calls", []))
        add("generate", u.get("cost_usd", 0) - helper, t.get("generate_ms") or 0)
        for c in u.get("helper_calls", []):
            add(_stage_of(c.get("purpose", "")), c.get("cost_usd", 0))
        for k, v in t.items():
            if k.endswith("_ms") and k not in ("generate_ms", "total_ms", "ttft_ms") and v:
                add(k[:-3], 0, v)
    n = max(len(rows), 1)
    return {k: {"usd": round(v["usd"] / n, 6), "ms": round(v["ms"] / n)} for k, v in stages.items()}


def _stage_of(purpose: str) -> str:
    p = purpose.lower()
    for key, stage in (("rout", "route_model"), ("rerank", "rerank"), ("grade", "grade"), ("crag", "grade"),
                       ("rewrite", "transform"), ("hyde", "transform"), ("multi", "transform"),
                       ("condense", "transform"), ("decompos", "transform"), ("self-check", "self_check"),
                       ("check", "self_check"), ("context", "index"), ("pii", "guard")):
        if key in p:
            return stage
    return "other"


def simulate_day(sample: dict, questions: int, repeat_share: float, cache: str, cache_match: str,
                 paraphrase_share: float = 0.5) -> dict:
    """A day of traffic: `repeat_share` of questions were asked before (half of those as paraphrases). An exact
    cache answers word-for-word repeats; a semantic cache answers paraphrases too. Hits cost nothing."""
    if cache == "off":
        hit_rate = 0.0
    elif cache_match == "semantic":
        hit_rate = repeat_share
    else:
        hit_rate = repeat_share * (1 - paraphrase_share)
    per = sample["per_question"]
    usd_miss = sum(v["usd"] for v in per.values())
    ms_miss = sample.get("total_ms") or sum(v["ms"] for v in per.values())
    misses = questions * (1 - hit_rate)
    return {"questions": questions, "hit_rate": round(hit_rate, 3), "usd_per_question": round(usd_miss * (1 - hit_rate), 6),
            "usd_per_day": round(usd_miss * misses, 2), "by_stage_per_day": {
                k: round(v["usd"] * misses, 2) for k, v in per.items()},
            "ms_avg": round(ms_miss * (1 - hit_rate) + 5 * hit_rate)}


def price_table() -> dict:
    return {m: {"input_per_mtok": p[0], "output_per_mtok": p[1]} for m, p in PRICES.items()}
