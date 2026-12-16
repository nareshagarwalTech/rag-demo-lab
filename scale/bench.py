"""Phase 6 scale benchmarks, run once on a rented cloud machine (r7i.4xlarge: 16 vCPU, 128 GiB).

The results land in results/*.json; the lab's stage 8 cards show them as measured curves and run a small
live version locally. Everything here is reproducible with:

    python bench.py gen            # 10M vectors around the real SciFact abstracts, plus exact top-10 ground truth
    python bench.py hnsw           # pgvector HNSW at 1M: m, ef_construction, ef_search
    python bench.py faiss          # faiss at 1M: HNSW, IVF-Flat, IVF-PQ (with and without refine)
    python bench.py quant          # faiss at 1M: float32, int8 (SQ8), binary, each with and without rescoring
    python bench.py shard          # pgvector at 10M: one shard vs four shards queried in parallel

Vectors: Qwen3-Embedding 0.6B, cut to the first 256 dimensions (Matryoshka) and normalised; cosine = inner
product. The first 5,183 vectors are the real SciFact abstracts; each of the rest mixes three random abstracts
(Dirichlet weights) plus a little noise, so the data spreads across the same space as real text embeddings instead
of piling up in tight copies of each abstract. Queries are the 300 real SciFact test claims.
Recall@10 is measured against exact search over the same vectors (how much the index loses, not retrieval
quality, which the lab measures elsewhere).
"""
from __future__ import annotations

import json
import os
import platform
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

HOME = Path.home()
DATA = HOME / "data"
OUT = HOME / "results"
DIM = 256
N10 = 10_000_000
N1 = 1_000_000
K = 10
DATA.mkdir(exist_ok=True)
OUT.mkdir(exist_ok=True)


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def save(name: str, obj: dict) -> None:
    obj = {**obj, "machine": machine(), "dim": DIM, "queries": 300, "k": K, "saved_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    (OUT / f"{name}.json").write_text(json.dumps(obj, indent=1, default=float))  # Postgres sums come back as Decimal
    log("saved", name)


def machine() -> dict:
    try:
        itype = subprocess.run(["cloud-init", "query", "ds.meta_data.instance-type"], capture_output=True, text=True).stdout.strip()
    except Exception:  # noqa: BLE001
        itype = ""
    return {"instance_type": itype or "r7i.4xlarge", "cpus": os.cpu_count(), "python": platform.python_version()}


def norm(x: np.ndarray) -> np.ndarray:
    return (x / np.linalg.norm(x, axis=1, keepdims=True)).astype(np.float32)


def base(n: int) -> np.ndarray:
    return np.load(DATA / "base_10m.npy", mmap_mode="r")[:n]


def queries() -> np.ndarray:
    return np.load(DATA / "queries.npy")


def gt(n: int) -> np.ndarray:
    return np.load(DATA / f"gt_{n}.npy")


def recall(found: np.ndarray, truth: np.ndarray) -> float:
    return float(np.mean([len(set(f[:K]) & set(t[:K])) / K for f, t in zip(found, truth)]))


def pct(ms: list[float]) -> dict:
    a = np.array(ms)
    return {"p50_ms": round(float(np.percentile(a, 50)), 3), "p95_ms": round(float(np.percentile(a, 95)), 3),
            "mean_ms": round(float(a.mean()), 3)}


# ---------------------------------------------------------------- data

def cmd_gen():
    import faiss
    docs = norm(np.load(DATA / "scifact_docs.npy")[:, :DIM])
    qs = norm(np.load(DATA / "scifact_queries.npy")[:, :DIM])
    np.save(DATA / "queries.npy", qs)
    rng = np.random.default_rng(42)
    out = np.lib.format.open_memmap(DATA / "base_10m.npy", mode="w+", dtype=np.float32, shape=(N10, DIM))
    out[: len(docs)] = docs
    step = 500_000
    for s in range(len(docs), N10, step):
        e = min(N10, s + step)
        n = e - s
        w = rng.dirichlet([0.6, 0.6, 0.6], n).astype(np.float32)
        v = sum(w[:, i:i + 1] * docs[rng.integers(0, len(docs), n)] for i in range(3))
        out[s:e] = norm(v + rng.normal(0, 0.02, (n, DIM)).astype(np.float32))
    out.flush()
    log("generated", N10)
    faiss.omp_set_num_threads(os.cpu_count())
    for n in (N1, N10):
        idx = faiss.IndexFlatIP(DIM)
        X = base(n)
        for s in range(0, n, 1_000_000):
            idx.add(np.ascontiguousarray(X[s:s + 1_000_000]))
        t = time.time()
        _, I = idx.search(qs, K)
        np.save(DATA / f"gt_{n}.npy", I)
        log("ground truth", n, round(time.time() - t, 1), "s")
        del idx


# ---------------------------------------------------------------- Postgres helpers

def pg_start(name: str, port: int, cpus: int | None, mem_gb: int, image: str = "pgvector/pgvector:pg17") -> None:
    subprocess.run(["sudo", "docker", "rm", "-f", name], capture_output=True)
    workers = max(1, (cpus or os.cpu_count()) - 1)
    args = ["sudo", "docker", "run", "-d", "--name", name, "-p", f"127.0.0.1:{port}:5432", "-e", "POSTGRES_PASSWORD=bench",
            "--shm-size", f"{mem_gb}g"]
    if cpus:
        args += ["--cpus", str(cpus)]
    args += [image, "-c", f"shared_buffers={mem_gb // 2}GB", "-c", f"maintenance_work_mem={mem_gb // 2}GB",
             "-c", f"max_parallel_maintenance_workers={workers}", "-c", f"max_parallel_workers={workers + 1}",
             "-c", f"max_worker_processes={workers + 4}", "-c", "work_mem=64MB", "-c", "jit=off",
             "-c", "synchronous_commit=off", "-c", "max_wal_size=16GB", "-c", "checkpoint_timeout=30min"]
    subprocess.run(args, check=True, capture_output=True)
    for _ in range(60):
        try:
            pg(port).close()
            return
        except Exception:  # noqa: BLE001
            time.sleep(2)
    raise RuntimeError(f"{name} did not start")


def pg(port: int):
    import psycopg
    from pgvector.psycopg import register_vector
    conn = psycopg.connect(f"host=127.0.0.1 port={port} user=postgres password=bench dbname=postgres", autocommit=True)
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    register_vector(conn)
    return conn


def pg_load(port: int, table: str, X: np.ndarray, id0: int = 0, parts: int = 4) -> float:
    c = pg(port)
    c.execute(f"DROP TABLE IF EXISTS {table}")
    c.execute(f"CREATE UNLOGGED TABLE {table} (id int PRIMARY KEY, embedding vector({DIM}))")
    c.close()
    t = time.time()
    n = len(X)
    bounds = np.linspace(0, n, parts + 1, dtype=int)

    def part(i):
        conn = pg(port)
        with conn.cursor() as cur, cur.copy(f"COPY {table} (id, embedding) FROM STDIN WITH (FORMAT BINARY)") as cp:
            cp.set_types(["int4", "vector"])
            for j in range(bounds[i], bounds[i + 1]):
                cp.write_row((id0 + j, np.asarray(X[j])))
        conn.close()

    with ThreadPoolExecutor(parts) as ex:
        list(ex.map(part, range(parts)))
    c = pg(port)
    c.execute(f"VACUUM ANALYZE {table}")
    c.close()
    return round(time.time() - t, 1)


def pg_query(conn, table: str, qs: np.ndarray, ef: int | None, extra_set: str = "") -> tuple[np.ndarray, list[float]]:
    if ef:
        conn.execute(f"SET hnsw.ef_search = {ef}")
    if extra_set:
        conn.execute(extra_set)
    for q in qs[:20]:  # warm up
        conn.execute(f"SELECT id FROM {table} ORDER BY embedding <=> %s LIMIT {K}", (q,)).fetchall()
    found, ms = [], []
    for q in qs:
        t = time.perf_counter()
        rows = conn.execute(f"SELECT id FROM {table} ORDER BY embedding <=> %s LIMIT {K}", (q,)).fetchall()
        ms.append((time.perf_counter() - t) * 1000)
        found.append([r[0] for r in rows])
    return np.array(found), ms


# ---------------------------------------------------------------- pgvector HNSW at 1M

def cmd_hnsw():
    qs, truth = queries(), gt(N1)
    pg_start("pg1", 55432, None, 64)
    load_s = pg_load(55432, "items", base(N1))
    log("loaded 1M", load_s, "s")
    conn = pg(55432)
    builds = []
    for m, efc in ((8, 64), (16, 64), (32, 64), (16, 200)):
        conn.execute("DROP INDEX IF EXISTS items_hnsw")
        t = time.time()
        conn.execute(f"CREATE INDEX items_hnsw ON items USING hnsw (embedding vector_cosine_ops) WITH (m={m}, ef_construction={efc})")
        build_s = round(time.time() - t, 1)
        size = conn.execute("SELECT pg_relation_size('items_hnsw')").fetchone()[0]
        sweep = []
        for ef in (10, 20, 40, 80, 160, 320):
            found, ms = pg_query(conn, "items", qs, ef)
            sweep.append({"ef_search": ef, "recall": round(recall(found, truth), 4), **pct(ms)})
            log(f"hnsw m={m} efc={efc} ef={ef}", sweep[-1])
        builds.append({"m": m, "ef_construction": efc, "build_s": build_s, "index_mb": round(size / 2**20, 1), "sweep": sweep})
    conn.execute("SET enable_indexscan = off")
    found, ms = pg_query(conn, "items", qs, None)
    exact = {"recall": round(recall(found, truth), 4), **pct(ms)}
    table_mb = round(conn.execute("SELECT pg_relation_size('items')").fetchone()[0] / 2**20, 1)
    save("hnsw", {"n": N1, "engine": "pgvector 0.8 (Postgres 17)", "load_s": load_s, "table_mb": table_mb,
                  "exact_scan": exact, "builds": builds})


# ---------------------------------------------------------------- faiss index families at 1M

def faiss_measure(index, qs, truth, set_param=None, values=(None,), refine=False, X=None):
    import faiss
    out = []
    for v in values:
        if set_param and v is not None:
            set_param(index, v)
        faiss.omp_set_num_threads(1)
        index.search(qs[:20], K)
        ms, found = [], []
        for q in qs:
            t = time.perf_counter()
            _, I = index.search(q[None, :], K)
            ms.append((time.perf_counter() - t) * 1000)
            found.append(I[0])
        out.append({"param": v, "recall": round(recall(np.array(found), truth), 4), **pct(ms)})
        log(type(index).__name__, v, out[-1])
    faiss.omp_set_num_threads(os.cpu_count())
    return out


def index_mb(index) -> float:
    import faiss
    return round(len(faiss.serialize_index(index)) / 2**20, 1)


def cmd_faiss():
    import faiss
    X = np.ascontiguousarray(base(N1))
    qs, truth = queries(), gt(N1)
    res = []

    def built(name, make, train=True):
        faiss.omp_set_num_threads(os.cpu_count())
        t = time.time()
        idx = make()
        if train and not idx.is_trained:
            idx.train(X[:200_000])
        idx.add(X)
        return idx, round(time.time() - t, 1)

    idx, s = built("hnsw", lambda: faiss.IndexHNSWFlat(DIM, 32, faiss.METRIC_INNER_PRODUCT))
    sweep = faiss_measure(idx, qs, truth, lambda i, v: setattr(i.hnsw, "efSearch", v), (16, 32, 64, 128, 256))
    res.append({"index": "HNSW (m=32, in memory)", "family": "graph", "build_s": s, "memory_mb": index_mb(idx),
                "param_name": "efSearch", "sweep": sweep})
    del idx
    q = faiss.IndexFlatIP(DIM)
    idx, s = built("ivf", lambda: faiss.IndexIVFFlat(q, DIM, 4096, faiss.METRIC_INNER_PRODUCT))
    sweep = faiss_measure(idx, qs, truth, lambda i, v: setattr(i, "nprobe", v), (1, 4, 16, 64, 256))
    res.append({"index": "IVF-Flat (4,096 lists)", "family": "clustered", "build_s": s, "memory_mb": index_mb(idx),
                "param_name": "nprobe", "sweep": sweep})
    del idx
    for mbytes in (32, 64):
        q = faiss.IndexFlatIP(DIM)
        idx, s = built("ivfpq", lambda: faiss.IndexIVFPQ(q, DIM, 4096, mbytes, 8, faiss.METRIC_INNER_PRODUCT))
        sweep = faiss_measure(idx, qs, truth, lambda i, v: setattr(i, "nprobe", v), (4, 16, 64, 256))
        res.append({"index": f"IVF-PQ ({mbytes} bytes per vector)", "family": "compressed", "build_s": s,
                    "memory_mb": index_mb(idx), "param_name": "nprobe", "sweep": sweep})
        q2 = faiss.IndexFlatIP(DIM)
        ref, s = built("ivfpq_refine", lambda: faiss.IndexRefineFlat(
            faiss.IndexIVFPQ(q2, DIM, 4096, mbytes, 8, faiss.METRIC_INNER_PRODUCT)))
        ref.k_factor = 8
        sweep = faiss_measure(ref, qs, truth, lambda i, v: setattr(faiss.downcast_index(i.base_index), "nprobe", v),
                              (4, 16, 64, 256))
        res.append({"index": f"IVF-PQ ({mbytes} B) + exact refine of top 80", "family": "compressed",
                    "build_s": s, "memory_mb": round(index_mb(idx) + X.nbytes / 2**20, 1),
                    "param_name": "nprobe", "sweep": sweep,
                    "note": "refine keeps the full vectors to re-score candidates (in RAM here; on disk in a DiskANN-style index)"})
        del idx, ref
    save("faiss", {"n": N1, "engine": f"faiss {faiss.__version__}", "raw_mb": round(X.nbytes / 2**20, 1), "indexes": res})


# ---------------------------------------------------------------- quantization at 1M

def cmd_quant():
    import faiss
    X = np.ascontiguousarray(base(N1))
    qs, truth = queries(), gt(N1)
    res = []

    def rescored(q, cand):
        cand = cand[cand >= 0]
        return cand[np.argsort(-(X[cand] @ q))[:K]]

    def timed_search(fn):
        faiss.omp_set_num_threads(1)
        ms, rows = [], []
        for q in qs:
            t = time.perf_counter()
            rows.append(fn(q))
            ms.append((time.perf_counter() - t) * 1000)
        faiss.omp_set_num_threads(os.cpu_count())
        return np.array(rows), ms

    flat = faiss.IndexFlatIP(DIM)
    flat.add(X)
    I, ms = timed_search(lambda q: flat.search(q[None], K)[1][0])
    res.append({"type": "float32", "bytes_per_vector": DIM * 4, "memory_mb": round(N1 * DIM * 4 / 2**20, 1),
                "recall": round(recall(I, truth), 4), **pct(ms), "rescored": None})
    del flat
    sq = faiss.IndexScalarQuantizer(DIM, faiss.ScalarQuantizer.QT_8bit, faiss.METRIC_INNER_PRODUCT)
    sq.train(X[:200_000])
    sq.add(X)
    I, ms = timed_search(lambda q: sq.search(q[None], K)[1][0])
    I2, ms2 = timed_search(lambda q: rescored(q, sq.search(q[None], 40)[1][0]))
    res.append({"type": "int8 (scalar quantization)", "bytes_per_vector": DIM, "memory_mb": round(N1 * DIM / 2**20, 1),
                "recall": round(recall(I, truth), 4), **pct(ms),
                "rescored": {"candidates": 40, "recall": round(recall(I2, truth), 4), **pct(ms2)}})
    del sq
    bits = np.packbits(X > 0, axis=1)
    qb = np.packbits(qs > 0, axis=1)
    bi = faiss.IndexBinaryFlat(DIM)
    bi.add(bits)
    order = list(range(len(qs)))

    def run(k, rerank):
        faiss.omp_set_num_threads(1)
        ms, rows = [], []
        for i in order:
            t = time.perf_counter()
            cand = bi.search(qb[i][None], k)[1][0]
            if rerank:
                s = X[cand] @ qs[i]
                cand = cand[np.argsort(-s)[:K]]
            rows.append(cand[:K])
            ms.append((time.perf_counter() - t) * 1000)
        faiss.omp_set_num_threads(os.cpu_count())
        return np.array(rows), ms

    I, ms = run(K, False)
    I2, ms2 = run(100, True)
    res.append({"type": "binary (1 bit per dimension)", "bytes_per_vector": DIM // 8,
                "memory_mb": round(N1 * DIM / 8 / 2**20, 1), "recall": round(recall(I, truth), 4), **pct(ms),
                "rescored": {"candidates": 100, "recall": round(recall(I2, truth), 4), **pct(ms2)}})
    for r in res:
        log(r["type"], r["recall"], r.get("rescored"))
    save("quant", {"n": N1, "engine": f"faiss {faiss.__version__} (exact scans, so only quantization differs)",
                   "types": res})


# ---------------------------------------------------------------- DiskANN-style index (pgvectorscale)

def cmd_diskann():
    qs, truth = queries(), gt(N1)
    image = "timescale/timescaledb-ha:pg17"
    pg_start("pgd", 55440, None, 64, image)
    c = pg(55440)
    c.execute("CREATE EXTENSION IF NOT EXISTS vectorscale CASCADE")
    c.close()
    load_s = pg_load(55440, "items", base(N1))
    conn = pg(55440)
    t = time.time()
    conn.execute("CREATE INDEX items_diskann ON items USING diskann (embedding vector_cosine_ops)")
    build_s = round(time.time() - t, 1)
    size = conn.execute("SELECT pg_relation_size('items_diskann')").fetchone()[0]
    sweep = []
    for rescore in (0, 50, 115, 400):
        found, ms = pg_query(conn, "items", qs, None, f"SET diskann.query_rescore = {rescore}")
        sweep.append({"param": rescore, "recall": round(recall(found, truth), 4), **pct(ms)})
        log("diskann rescore", rescore, sweep[-1])
    ver = conn.execute("SELECT extversion FROM pg_extension WHERE extname='vectorscale'").fetchone()[0]
    save("diskann", {"n": N1, "engine": f"pgvectorscale {ver} StreamingDiskANN (SBQ-compressed graph, rescored from the table)",
                     "load_s": load_s, "build_s": build_s, "index_mb": round(size / 2**20, 1),
                     "param_name": "query_rescore", "sweep": sweep})
    subprocess.run(["sudo", "docker", "rm", "-f", "pgd"], capture_output=True)


# ---------------------------------------------------------------- sharding at 10M

def cmd_shard():
    qs, truth = queries(), gt(N10)
    X = base(N10)
    out: dict = {"n": N10, "engine": "pgvector 0.8 (Postgres 17), HNSW m=16 ef_construction=64"}
    # one shard: all 10M in one Postgres with all 16 vCPUs
    pg_start("pg1", 55432, None, 96)
    out["one"] = {"load_s": pg_load(55432, "items", X, parts=8)}
    conn = pg(55432)
    t = time.time()
    conn.execute("CREATE INDEX ON items USING hnsw (embedding vector_cosine_ops) WITH (m=16, ef_construction=64)")
    out["one"]["build_s"] = round(time.time() - t, 1)
    out["one"]["index_mb"] = round(conn.execute("SELECT sum(pg_relation_size(indexrelid)) FROM pg_index WHERE indrelid='items'::regclass").fetchone()[0] / 2**20, 1)
    out["one"]["sweep"] = []
    for ef in (40, 80, 160):
        found, ms = pg_query(conn, "items", qs, ef)
        out["one"]["sweep"].append({"ef_search": ef, "recall": round(recall(found, truth), 4), **pct(ms)})
        log("one shard", ef, out["one"]["sweep"][-1])
    conn.close()
    subprocess.run(["sudo", "docker", "rm", "-f", "pg1"], capture_output=True)
    save("shard", out)
    # four shards: 2.5M each, 4 vCPUs each, queried in parallel and merged
    ports = [55441, 55442, 55443, 55444]
    for i, p in enumerate(ports):
        pg_start(f"shard{i}", p, 4, 24)
    per = N10 // 4
    t = time.time()
    with ThreadPoolExecutor(4) as ex:
        loads = list(ex.map(lambda i: pg_load(ports[i], "items", X[i * per:(i + 1) * per], id0=i * per, parts=2), range(4)))
    t = time.time()

    def build(i):
        c = pg(ports[i])
        s = time.time()
        c.execute("CREATE INDEX ON items USING hnsw (embedding vector_cosine_ops) WITH (m=16, ef_construction=64)")
        return round(time.time() - s, 1)

    with ThreadPoolExecutor(4) as ex:
        builds = list(ex.map(build, range(4)))
    out["four"] = {"load_s": max(loads), "build_s_each": builds, "build_s": round(time.time() - t, 1), "sweep": []}
    conns = [pg(p) for p in ports]
    for ef in (40, 80, 160):
        for c in conns:
            c.execute(f"SET hnsw.ef_search = {ef}")
        pool = ThreadPoolExecutor(4)

        def one(c, q):
            s = time.perf_counter()
            rows = c.execute(f"SELECT id, embedding <=> %s FROM items ORDER BY embedding <=> %s LIMIT {K}", (q, q)).fetchall()
            return rows, (time.perf_counter() - s) * 1000

        for q in qs[:20]:
            list(pool.map(lambda c: one(c, q), conns))
        found, total, shard_ms, merge_ms = [], [], [[] for _ in ports], []
        for q in qs:
            s = time.perf_counter()
            parts = list(pool.map(lambda c: one(c, q), conns))
            m0 = time.perf_counter()
            rows = sorted((r for rs, _ in parts for r in rs), key=lambda r: r[1])[:K]
            m1 = time.perf_counter()
            total.append((m1 - s) * 1000)
            merge_ms.append((m1 - m0) * 1000)
            for i, (_, ms) in enumerate(parts):
                shard_ms[i].append(ms)
            found.append([r[0] for r in rows])
        pool.shutdown()
        slowest = np.max(np.array(shard_ms), axis=0)
        out["four"]["sweep"].append({"ef_search": ef, "recall": round(recall(np.array(found), truth), 4), **pct(total),
                                     "per_shard": [pct(x) for x in shard_ms], "slowest_shard": pct(list(slowest)),
                                     "fanout_overhead": pct(list(np.array(total) - slowest)), "merge": pct(merge_ms)})
        log("four shards", ef, out["four"]["sweep"][-1]["recall"], out["four"]["sweep"][-1]["p50_ms"])
    save("shard", out)
    for i in range(4):
        subprocess.run(["sudo", "docker", "rm", "-f", f"shard{i}"], capture_output=True)


if __name__ == "__main__":
    {"gen": cmd_gen, "hnsw": cmd_hnsw, "faiss": cmd_faiss, "quant": cmd_quant, "diskann": cmd_diskann,
     "shard": cmd_shard}[sys.argv[1]]()
