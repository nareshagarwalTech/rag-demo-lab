"""Routes for the stage 8 cards: live scale experiments, measured cloud results, the load test, the blue-green
switch with its eval gate, the cost dashboard, maturity presets and guided tours."""
from __future__ import annotations

import json
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import yaml
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import access, evaluation, golden, jobs, scale
from .config import DEFAULT_CONFIG, SETTINGS
from .pipeline import ask, ensure_index, index_status
from .retrieval import Retriever
from .stages import OllamaEmbedder
from .store import connect, corpus_docs

router = APIRouter()
CONCEPTS = Path(SETTINGS.corpus_dir).parent / "concepts"


def _yaml(name: str) -> dict:
    return yaml.safe_load((CONCEPTS / name).read_text(encoding="utf-8")) or {}


# ---------------------------------------------------------------- presets and tours

@router.get("/presets")
def presets():
    from .main import ConfigIn  # checked like any run config, so a typo in presets.yml fails loudly
    out = _yaml("presets.yml")["presets"]
    for pid, p in out.items():
        try:
            ConfigIn(**p["options"]).to_config()
        except HTTPException as e:
            raise HTTPException(500, f"preset {pid}: {e.detail}")
    return out


@router.get("/architecture")
def architecture():
    """The production architecture view: tiers, layers, and each layer's remove-it demo."""
    from .costs import RATE_SOURCE, RESOURCES, VCPU_HOUR_USD
    from .main import ConfigIn
    a = _yaml("architecture.yml")
    cards = _yaml("cards.yml").get("cards") or {}
    base = a["production"]["options"]

    def check(where: str, opts: dict) -> None:
        try:
            ConfigIn(**opts).to_config()
        except HTTPException as e:
            raise HTTPException(500, f"architecture {where}: {e.detail}")

    check("production", base)
    for lid, layer in a["layers"].items():
        if layer.get("card") and layer["card"] not in cards:
            raise HTTPException(500, f"architecture layer {lid}: no card {layer['card']}")
        if not layer.get("platform"):
            demo = layer.get("demo") or {}
            check(f"layer {lid}", {**base, **(demo.get("options") or {}), **layer["remove"]})
    for t in a["tiers"]:
        missing = [x for x in t["layers"] if x not in a["layers"]]
        if missing:
            raise HTTPException(500, f"architecture tier {t['id']}: unknown layers {missing}")
    return {**a, "compute": {"vcpu_hour_usd": VCPU_HOUR_USD, "rate_source": RATE_SOURCE, "resources": RESOURCES}}


@router.get("/tours")
def tours():
    cards = _yaml("cards.yml").get("cards") or {}
    out = _yaml("tours.yml")["tours"]
    for tid, t in out.items():
        missing = [s["card"] for s in t["stops"] if s["card"] not in cards]
        if missing:
            raise HTTPException(500, f"tour {tid} stops at concepts with no live card: {missing}")
    return out


# ---------------------------------------------------------------- live experiments and measured results

class HnswIn(BaseModel):
    m: int = 16
    ef_construction: int = 64
    ef_search: int = 40


@router.get("/scale/results")
def scale_results():
    return scale.measured()


@router.post("/scale/live/hnsw")
def live_hnsw(req: HnswIn):
    if not (4 <= req.m <= 64 and 16 <= req.ef_construction <= 400 and 1 <= req.ef_search <= 1000):
        raise HTTPException(400, "m 4–64, ef_construction 16–400, ef_search 1–1000")
    if req.ef_construction < 2 * req.m:
        raise HTTPException(400, "ef_construction must be at least 2 × m")
    return scale.live_hnsw(req.m, req.ef_construction, req.ef_search)


@router.post("/scale/live/quant")
def live_quant(candidates: int = 40):
    return scale.live_quant(min(max(candidates, 10), 200))


@router.post("/scale/live/indexes")
def live_indexes(nprobe: int = 8):
    return scale.live_indexes(min(max(nprobe, 1), 64))


@router.post("/scale/live/shards")
def live_shards():
    return scale.live_shards(4)


# ---------------------------------------------------------------- load test

class LoadIn(BaseModel):
    users: int = 10
    seconds: int = 15
    mode: str = "retrieval"   # retrieval (search only, free) | answers (full pipeline, Claude Haiku)
    persona: str = "employee"


MAX_ANSWERS = 60  # a cap on Claude calls per load test, so a 50-user answers run costs cents


@router.post("/scale/loadtest")
def loadtest(req: LoadIn):
    if req.users not in (1, 10, 50) or not 5 <= req.seconds <= 30 or req.mode not in ("retrieval", "answers"):
        raise HTTPException(400, "users 1, 10 or 50; seconds 5–30; mode retrieval or answers")
    p = access.get_persona(req.persona)
    conn = connect()
    qs = [g["question"] for g in golden.get(conn, None)["questions"] if g["answerable"]]
    cfg = DEFAULT_CONFIG.with_overrides(model="claude-haiku-5-5", effort="low")

    def work(progress):
        lock = threading.Lock()
        lat, errors, cost, started, done = [], [], [0.0], [0], [0]
        t_end = time.monotonic() + req.seconds
        timeline = []

        def user(uid: int):
            rnd = random.Random(uid)
            c = connect()
            r = Retriever(c, OllamaEmbedder(cfg.embed_model), p)
            while time.monotonic() < t_end:
                with lock:
                    if req.mode == "answers" and started[0] >= MAX_ANSWERS:
                        return
                    started[0] += 1
                q = rnd.choice(qs)
                t = time.perf_counter()
                try:
                    if req.mode == "retrieval":
                        r.retrieve(q, cfg)
                        usd = 0.0
                    else:
                        res = ask(q, cfg, persona=p, save=False)
                        usd = res["usage"]["cost_usd"]
                    ms = (time.perf_counter() - t) * 1000
                    with lock:
                        lat.append(ms)
                        cost[0] += usd
                        done[0] += 1
                        timeline.append({"t": round(time.monotonic() - t0, 2), "ms": round(ms)})
                except Exception as e:  # noqa: BLE001 — every failure counts as an error
                    with lock:
                        errors.append(f"{type(e).__name__}: {str(e)[:120]}")

        t0 = time.monotonic()
        with ThreadPoolExecutor(req.users) as ex:
            futs = [ex.submit(user, i) for i in range(req.users)]
            while any(not f.done() for f in futs):
                time.sleep(0.5)
                with lock:
                    progress({"step": "running", "done": done[0], "errors": len(errors),
                              "elapsed": round(time.monotonic() - t0, 1), "total_seconds": req.seconds})
        wall = time.monotonic() - t0
        a = np.array(lat) if lat else np.array([0.0])
        return {"users": req.users, "mode": req.mode, "seconds": round(wall, 1), "requests": done[0],
                "errors": len(errors), "error_samples": errors[:3], "throughput_per_s": round(done[0] / wall, 2),
                "p50_ms": round(float(np.percentile(a, 50))), "p95_ms": round(float(np.percentile(a, 95))),
                "max_ms": round(float(a.max())), "cost_usd": round(cost[0], 4),
                "cost_per_minute_usd": round(cost[0] / wall * 60, 4), "timeline": timeline[-400:],
                "capped": req.mode == "answers" and started[0] >= MAX_ANSWERS,
                "model": cfg.model if req.mode == "answers" else None}

    return jobs.start("loadtest", work, label=f"load test · {req.users} users · {req.mode}")


# ---------------------------------------------------------------- blue-green index switch

class SwitchIn(BaseModel):
    embed_model: str
    max_recall_drop: float = 0.02   # the gate: the new index may lose at most this much recall@k
    max_mrr_drop: float = 0.03


@router.get("/scale/alias")
def alias():
    return scale.live_alias(connect())


@router.post("/scale/bluegreen")
def bluegreen(req: SwitchIn):
    conn = connect()
    blue_model = scale.live_alias(conn)["embed_model"]
    if req.embed_model == blue_model:
        raise HTTPException(400, f"the live alias already points at {blue_model}")
    blue = DEFAULT_CONFIG.with_overrides(embed_model=blue_model)
    green = DEFAULT_CONFIG.with_overrides(embed_model=req.embed_model)
    persona = access.get_persona("employee")

    def work(progress):
        c = connect()
        docs = corpus_docs(c, green.corpus, green.planted)
        steps = []
        progress({"step": "build", "detail": f"green index {green.index_key}"})
        st = index_status(c, green, docs)
        if not st["ready"]:
            ensure_index(green, progress, docs)
        steps.append({"step": "build green", "detail": f"{green.index_key}: "
                      f"{index_status(c, green, docs)['chunks']} chunks" + ("" if not st["ready"] else " (already built)")})
        gs = golden.get(c, None)
        progress({"step": "eval", "detail": "blue"})
        eb = evaluation.retrieval_eval(blue, gs, persona=persona)["summary"]
        progress({"step": "eval", "detail": "green"})
        eg = evaluation.retrieval_eval(green, gs, persona=persona)["summary"]
        rb, rg = eb["ALL"]["recall"], eg["ALL"]["recall"]
        mb, mg = eb["ALL"]["rr"], eg["ALL"]["rr"]
        gate = {"blue": {"model": blue_model, "recall": rb, "mrr": mb},
                "green": {"model": req.embed_model, "recall": rg, "mrr": mg},
                "rule": f"green recall@{blue.top_k} ≥ blue − {req.max_recall_drop} and MRR ≥ blue − {req.max_mrr_drop}",
                "passed": rg >= rb - req.max_recall_drop and mg >= mb - req.max_mrr_drop}
        steps.append({"step": "eval gate", "detail": gate["rule"], "passed": gate["passed"]})
        if not gate["passed"]:
            return {"switched": False, "gate": gate, "steps": steps, "alias": scale.live_alias(c)}
        # live traffic through the alias while it switches: every request must succeed
        stop, served, errors = threading.Event(), [], []
        qs = [g["question"] for g in gs["questions"] if g["answerable"]][:10]

        def traffic():
            cc = connect()
            i = 0
            while not stop.is_set():
                q = qs[i % len(qs)]
                i += 1
                try:
                    model = scale.live_alias(cc)["embed_model"]
                    cfg = DEFAULT_CONFIG.with_overrides(embed_model=model)
                    Retriever(cc, OllamaEmbedder(model), persona).retrieve(q, cfg)
                    served.append({"t": time.monotonic(), "model": model})
                except Exception as e:  # noqa: BLE001
                    errors.append(f"{type(e).__name__}: {str(e)[:120]}")

        progress({"step": "switch", "detail": "traffic running through the alias"})
        th = threading.Thread(target=traffic, daemon=True)
        th.start()
        time.sleep(3)
        t_switch = time.monotonic()
        after = scale.set_alias(c, req.embed_model, gate)
        time.sleep(3)
        stop.set()
        th.join(timeout=30)
        before_n = sum(1 for s in served if s["t"] < t_switch)
        steps.append({"step": "switch alias", "detail": f"live → {req.embed_model}; {len(served)} requests served "
                      f"during the switch ({before_n} on blue, {len(served) - before_n} on green), "
                      f"{len(errors)} errors"})
        return {"switched": True, "gate": gate, "steps": steps, "alias": after,
                "traffic": {"served": len(served), "on_blue": before_n, "on_green": len(served) - before_n,
                            "errors": len(errors), "error_samples": errors[:3]}}

    return jobs.start("bluegreen", work, label=f"blue-green → {req.embed_model}")


# ---------------------------------------------------------------- cost dashboard

SAMPLE_QUESTIONS = 6


@router.get("/scale/cost")
def cost(questions_per_day: int | None = None):
    """Each preset's cost per question by stage (from its sample runs) and a simulated day of traffic."""
    conn = connect()
    presets_ = _yaml("presets.yml")["presets"]
    out = {}
    for pid, p in presets_.items():
        row = conn.execute("SELECT sample, created_at FROM cost_samples WHERE preset=%s", (pid,)).fetchone()
        opts = {**DEFAULT_CONFIG.as_dict(), **p["options"]}
        entry = {"label": p["label"], "summary": p["summary"], "traffic": p["traffic"], "sampled": bool(row)}
        if row:
            sample = row[0]
            q = questions_per_day or p["traffic"]["questions_per_day"]
            entry.update(sample=sample, sampled_at=row[1].isoformat(),
                         day=scale.simulate_day(sample, q, p["traffic"]["repeat_share"], opts["cache"],
                                                opts.get("cache_match", "exact")))
        out[pid] = entry
    return {"presets": out, "prices": scale.price_table(),
            "assumptions": "A day's questions: the preset's usual volume. Repeat share: how many were asked before "
                           "(half of those reworded). An exact cache answers only word-for-word repeats; a semantic "
                           "cache answers the rewordings too. Cache hits cost nothing. Each preset's cost per "
                           f"question is the average of {SAMPLE_QUESTIONS} real runs of its settings."}


@router.post("/scale/cost/sample")
def cost_sample(preset: str):
    presets_ = _yaml("presets.yml")["presets"]
    if preset not in presets_:
        raise HTTPException(404, f"no preset {preset}")
    from .main import ConfigIn
    # cache off while sampling: the sample measures what a miss costs; the day simulation applies the hit rate
    cfg = ConfigIn(**{**presets_[preset]["options"], "cache": "off"}).to_config()
    persona = access.get_persona("employee")

    def work(progress):
        conn = connect()
        gs = golden.get(conn, None)
        qs = [g for g in gs["questions"] if g["answerable"]][:SAMPLE_QUESTIONS]
        rows = []
        for i, g in enumerate(qs):
            progress({"step": "run", "done": i, "total": len(qs), "question": g["question"]})
            r = ask(g["question"], cfg, persona=persona, save=False)
            rows.append({"question": g["question"], "usage": r["usage"], "timings": r["timings"],
                         "model": r["model"], "routing": (r.get("patterns") or {}).get("routing")})
        per = scale.per_question(rows)
        sample = {"preset": preset, "config": cfg.as_dict(), "runs": rows, "per_question": per,
                  "total_ms": round(sum(r["timings"].get("total_ms", 0) for r in rows) / len(rows)),
                  "usd_per_question": round(sum(v["usd"] for v in per.values()), 6)}
        conn.execute("""INSERT INTO cost_samples (preset, sample) VALUES (%s, %s)
                        ON CONFLICT (preset) DO UPDATE SET sample = EXCLUDED.sample, created_at = now()""",
                     (preset, json.dumps(sample, default=str)))
        return sample

    return jobs.start("cost_sample", work, label=f"cost sample · {preset}")


# ---------------------------------------------------------------- model routing over a mixed batch

ROUTING_MIX = [
    "How many weeks of paid parental leave does GitLab provide?",
    "What is the per diem for meals when travelling?",
    "Who approves expenses over the limit?",
    "I'm travelling for a conference: which expenses can I claim, and what limits and approvals apply?",
    "How should a manager handle an employee who keeps missing deadlines, using the handbook's guidance?",
    "What's the difference between paid time off and sick leave, and when should I use each?",
]


@router.post("/scale/routing")
def routing_batch(model_routing: str = "on"):
    """The same six questions (three easy, three hard) with routing off or on: the model each one used and the
    cost per 100 questions."""
    if model_routing not in ("on", "off"):
        raise HTTPException(400, "model_routing on or off")
    routing = model_routing
    cfg = DEFAULT_CONFIG.with_overrides(model_routing=model_routing)
    persona = access.get_persona("employee")

    def work(progress):
        rows = []
        for i, q in enumerate(ROUTING_MIX):
            progress({"step": "run", "done": i, "total": len(ROUTING_MIX), "question": q})
            r = ask(q, cfg, persona=persona, save=False)
            rt = (r.get("patterns") or {}).get("routing")
            rows.append({"question": q, "model": r["model"], "label": rt and rt["label"],
                         "reason": rt and rt["reason"], "cost_usd": r["usage"]["cost_usd"],
                         "ms": r["timings"].get("total_ms"), "answer": r["answer"][:400]})
        total = sum(x["cost_usd"] for x in rows)
        return {"routing": routing, "rows": rows, "cost_per_100_usd": round(total / len(rows) * 100, 3),
                "ms_avg": round(sum(x["ms"] or 0 for x in rows) / len(rows))}

    return jobs.start("routing", work, label=f"model routing {routing}")
