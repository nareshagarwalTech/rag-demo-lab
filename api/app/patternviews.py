"""Phase 5 endpoints: page images, graph builds, and the pattern scorecard (which pattern helped which
data, and why). The scorecard runs each pattern beside the plain pipeline on questions chosen for it
(data/patterns/scorecard.yml) and keeps the last full run."""
from __future__ import annotations

import json
import re
import string
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import yaml
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel

from . import access, graphrag, jobs
from .config import DEFAULT_CONFIG, SETTINGS
from .patterns import VISUAL_DIR
from .retrieval import Helper
from .store import connect

router = APIRouter()
SCORECARD = Path(SETTINGS.corpus_dir).parent / "patterns" / "scorecard.yml"


@router.get("/visual/{name}")
def visual(name: str):
    f = VISUAL_DIR / name
    if not re.fullmatch(r"[\w.\-]+\.png", name) or not f.exists():
        raise HTTPException(404, "no such image")
    return Response(f.read_bytes(), media_type="image/png", headers={"Cache-Control": "max-age=3600"})


class GraphIn(BaseModel):
    corpus: str = "themes"
    persona: str = "employee"
    mode: str = "global"   # local | global | lazy


@router.post("/graph/build")
def graph_build(req: GraphIn):
    """Build (or load) a graph ahead of a demo. Entity extraction is cached per chunk."""
    if req.mode not in ("local", "global", "lazy"):
        raise HTTPException(400, "mode is local, global or lazy")
    p = access.get_persona(req.persona)
    cfg = DEFAULT_CONFIG.with_overrides(corpus=req.corpus, retriever=f"graph_{req.mode}")

    def work(progress):
        from .pipeline import ensure_index
        ensure_index(cfg)
        helper = Helper()
        g = graphrag.build(connect(), p, cfg, helper, req.mode, progress)
        return {**graphrag.summary(g), "cost_now_usd": helper.cost}

    return jobs.start("graph_build", work, label=f"{req.mode} graph · {req.corpus} · {req.persona}")


# ---------------------------------------------------------------- scorecard

def _norm(s: str) -> str:
    s = s.lower()
    s = "".join(ch for ch in s if ch not in set(string.punctuation))
    return " ".join(w for w in s.split() if w not in ("a", "an", "the"))


def _f1(pred: str, gold: str) -> float:
    p, g = _norm(pred).split(), _norm(gold).split()
    common = sum((Counter(p) & Counter(g)).values())
    if not common:
        return 0.0
    prec, rec = common / len(p), common / len(g)
    return 2 * prec * rec / (prec + rec)


SHORT = ("Answer the question in as few words as possible from what you found: a name, a number, a date, or "
         "yes/no. Reply with the short answer only.")


def _short_answer(helper: Helper, question: str, answer: str) -> str:
    return helper.ask("hotpot short answer", SHORT, f"Question: {question}\n\nFull answer: {answer}", max_tokens=60)


def _contains(answer: str, expect: list[str]) -> bool:
    a = answer.lower()
    return any(e.lower() in a for e in expect)


def _judge_coverage(helper: Helper, question: str, a: str, b: str) -> float:
    """Share of two orderings in which answer a was judged to cover the topic better (position bias cancels)."""
    sysm = ("Two answers to a broad question. Which one covers more of the distinct main themes, accurately? "
            "Reply with JSON {\"better\": \"1\" or \"2\", \"why\": \"a few words\"}.")
    wins = 0.0
    for first, second, a_is in ((a, b, "1"), (b, a, "2")):
        out = helper.ask_json("coverage judge", sysm, f"Question: {question}\n\nAnswer 1:\n{first}\n\nAnswer 2:\n{second}",
                              max_tokens=200) or {}
        wins += 1.0 if str(out.get("better")) == a_is else 0.0
    return wins / 2


def _run(question: str, persona: str, opts: dict) -> dict:
    from .main import ConfigIn
    from .pipeline import ask
    cfg = ConfigIn(**opts).to_config()
    t = time.perf_counter()
    r = ask(question, cfg, persona=access.get_persona(persona), save=False)
    return {"answer": r["answer"], "cost": (r.get("usage") or {}).get("cost_usd", 0) or 0,
            "ms": round((time.perf_counter() - t) * 1000), "refused": r.get("refused"), "patterns": r.get("patterns"),
            "trace_id": r.get("trace_id")}


def _score_suite(s: dict, helper: Helper) -> dict:
    qs = s["questions"]
    base_opts, with_opts = s.get("base") or {}, {**(s.get("base") or {}), **s["with"]}
    persona = s.get("persona", "employee")

    def both(q):
        return _run(q["q"], q.get("persona", persona), base_opts), _run(q["q"], q.get("persona", persona), with_opts)

    with ThreadPoolExecutor(3) as ex:
        pairs = list(ex.map(both, qs))
    rows, m_base, m_with = [], [], []
    for q, (b, w) in zip(qs, pairs):
        if s["metric"] == "contains" and "expect_all" in q:
            vb = float(all(_contains(b["answer"], [e]) for e in q["expect_all"]))
            vw = float(all(_contains(w["answer"], [e]) for e in q["expect_all"]))
        elif s["metric"] == "contains":
            vb, vw = float(_contains(b["answer"], q["expect"])), float(_contains(w["answer"], q["expect"]))
        elif s["metric"] == "f1":
            sb, sw = _short_answer(helper, q["q"], b["answer"]), _short_answer(helper, q["q"], w["answer"])
            vb, vw = _f1(sb, q["gold"]), _f1(sw, q["gold"])
            b["short"], w["short"] = sb, sw
        elif s["metric"] == "coverage":
            vw = _judge_coverage(helper, q["q"], w["answer"], b["answer"])
            vb = 1 - vw
        elif s["metric"] == "supported":
            sc = (w.get("patterns") or {}).get("self_check") or {}
            n = max(1, len(sc.get("sentences") or []))
            vb = 1 - (sc.get("unsupported", 0) / n)
            vw = 1.0 if not sc.get("revised") else _recheck(helper, w["answer"], sc)
        else:
            raise ValueError(s["metric"])
        m_base.append(vb)
        m_with.append(vw)
        rows.append({"question": q["q"], "base": round(vb, 3), "with": round(vw, 3),
                     "base_answer": b["answer"][:400], "with_answer": w["answer"][:400],
                     "base_cost": b["cost"], "with_cost": w["cost"], "base_ms": b["ms"], "with_ms": w["ms"],
                     "detail": _detail(w.get("patterns") or {})})
    avg = lambda xs: round(sum(xs) / len(xs), 3) if xs else 0.0  # noqa: E731
    mb, mw = avg(m_base), avg(m_with)
    cb, cw = round(sum(r["base_cost"] for r in rows), 4), round(sum(r["with_cost"] for r in rows), 4)
    tb, tw = round(sum(r["base_ms"] for r in rows) / len(rows)), round(sum(r["with_ms"] for r in rows) / len(rows))
    if mw > mb + 0.05:
        verdict = "helped"
    elif mw < mb - 0.05:
        verdict = "hurt"
    elif s.get("cost_matters") and cw < cb * 0.85:
        verdict = "helped (same quality, cheaper)"
    else:
        verdict = "no change"
    why = s.get("why", {}).get(verdict.split(" ")[0], "") or s.get("why", {}).get("default", "")
    return {"pattern": s["pattern"], "card": s.get("card"), "data": s["data"], "metric": s["metric_label"],
            "base_label": s.get("base_label", "plain pipeline"), "with_label": s.get("with_label", s["pattern"]),
            "base": mb, "with": mw, "base_cost": cb, "with_cost": cw, "base_ms": tb, "with_ms": tw,
            "verdict": verdict, "why": why, "questions": rows}


def _recheck(helper: Helper, revised: str, sc: dict) -> float:
    """Share of the revised answer's sentences that the checker now finds supported."""
    from .generation import _sentences
    sents = _sentences(revised)
    if not sents:
        return 1.0
    draft_ok = [x["text"] for x in sc.get("sentences") or [] if x.get("supported")]
    bad = 0
    for s_ in sents:
        if not any(_f1(s_, d) > 0.6 for d in draft_ok):
            out = helper.ask_json("self-check recheck", "Does this sentence only restate or narrow claims the reference "
                                  "sentences make, or admit not knowing? Reply JSON {\"ok\": true|false}.",
                                  f"Reference sentences:\n" + "\n".join(draft_ok) + f"\n\nSentence: {s_}", max_tokens=60)
            bad += 0 if (out or {}).get("ok") else 1
    return 1 - bad / len(sents)


def _detail(pat: dict) -> str:
    bits = []
    if "route" in pat:
        bits.append(f"route {pat['route']['route']}")
    if "crag" in pat:
        g = pat["crag"]["grades"]
        bits.append(f"{sum(1 for x in g if x['grade'] == 'relevant')}/{len(g)} relevant")
        if pat["crag"].get("fallback"):
            bits.append(f"fallback {pat['crag']['fallback']['kind']}")
    if "agent" in pat:
        bits.append(f"{pat['agent']['steps']} tool calls")
    if "graph" in pat:
        bits.append(f"graph {pat['graph']['mode']}")
    if "sql" in pat:
        bits.append(pat["sql"]["error"] or f"{len(pat['sql']['rows'])} rows")
    if "self_check" in pat:
        bits.append(f"{pat['self_check']['unsupported']} unsupported in draft")
    if "vision" in pat:
        bits.append(f"{len(pat['vision']['images'])} page image(s)")
    return ", ".join(bits)


@router.get("/patterns/scorecard")
def scorecard_get():
    conn = connect()
    conn.execute("CREATE TABLE IF NOT EXISTS pattern_scorecards (id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), "
                 "result JSONB NOT NULL)")
    row = conn.execute("SELECT at, result FROM pattern_scorecards ORDER BY id DESC LIMIT 1").fetchone()
    suites = yaml.safe_load(SCORECARD.read_text(encoding="utf-8"))["suites"]
    return {"suites": [{k: s.get(k) for k in ("pattern", "card", "data", "metric_label")} | {"questions": len(s["questions"])}
                       for s in suites],
            "last": {"at": row[0].isoformat(), **row[1]} if row else None}


class ScoreIn(BaseModel):
    patterns: list[str] | None = None   # by name; default every suite


@router.post("/patterns/scorecard")
def scorecard_run(req: ScoreIn):
    suites = yaml.safe_load(SCORECARD.read_text(encoding="utf-8"))["suites"]
    if req.patterns:
        suites = [s for s in suites if s["pattern"] in req.patterns]

    def work(progress):
        helper = Helper()
        out = []
        for i, s in enumerate(suites):
            progress({"step": s["pattern"], "done": i, "total": len(suites)})
            try:
                out.append(_score_suite(s, helper))
            except Exception as e:  # noqa: BLE001 - one failing suite shouldn't lose the others
                out.append({"pattern": s["pattern"], "card": s.get("card"), "data": s["data"], "error": str(e)[:300]})
        total = round(sum((r.get("base_cost", 0) or 0) + (r.get("with_cost", 0) or 0) for r in out) + helper.cost, 4)
        result = {"rows": out, "cost_usd": total}
        if not req.patterns:
            conn = connect()
            scorecard_get()
            conn.execute("INSERT INTO pattern_scorecards (result) VALUES (%s)", (json.dumps(result, default=str),))
        return result

    return jobs.start("scorecard", work, label="pattern scorecard")
