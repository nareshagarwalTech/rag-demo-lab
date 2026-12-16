"""Phase 3, stage 6 cards: the golden set explorer, retrieval metrics worked step by step, the LLM
judge's position and length bias, and user feedback that turns a bad answer into a golden-set
candidate."""
from __future__ import annotations

import json
import math
import time

import anthropic
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import golden
from .access import get_persona, personas
from .config import PRICES, SETTINGS, fallback_kwargs
from .pipeline import ensure_index
from .retrieval import Helper, Retriever
from .stages import OllamaEmbedder
from .store import connect

router = APIRouter()


def _cfg(options: dict | None):
    from .main import ConfigIn
    return ConfigIn(**(options or {})).to_config()


def _can_read(p, tenant, groups) -> bool:
    """The same rule as the row-level security policy: same tenant and at least one shared group."""
    return p.has_identity and tenant == p.tenant and bool(set(groups or []) & set(p.groups))


# ---------------------------------------------------------------- golden set explorer


class GoldenExplain(BaseModel):
    golden_set_id: int | None = None
    options: dict | None = None


@router.post("/golden/explain")
def golden_explain(req: GoldenExplain):
    """Every question with its tags, expected answer, the chunks that hold its evidence in this index,
    and what each persona should get: the answer (it can read the evidence) or a refusal."""
    cfg = _cfg(req.options)
    conn = connect()
    gs = golden.get(conn, req.golden_set_id)
    if gs is None:
        raise HTTPException(404, "no such golden set")
    ensure_index(cfg)
    ps = list(personas().values())
    rows = []
    for q in gs["questions"]:
        ids = golden.evidence_chunks(conn, q, cfg.index_key) if q["evidence"] else []
        chunks = conn.execute(
            """SELECT c.id, d.slug, d.title, c.heading, d.tenant, d.access_groups FROM chunks c
               JOIN documents d ON d.id = c.doc_id WHERE c.id = ANY(%s) ORDER BY c.id""", (ids,)).fetchall()
        per = {}
        for p in ps:
            if not q["answerable"]:
                per[p.id] = "refuse"
            elif not p.has_identity:
                per[p.id] = "blocked"
            elif chunks and any(_can_read(p, t, g) for *_, t, g in chunks):
                per[p.id] = "answer"
            elif chunks:
                per[p.id] = "refuse (can't read the evidence)"
            else:
                per[p.id] = "answer (evidence not located)"
        rows.append({**{k: q[k] for k in ("id", "question", "tags", "answerable", "expected_answer")},
                     "evidence": q["evidence"],
                     "chunks": [{"id": c[0], "doc": c[1], "title": c[2], "heading": c[3]} for c in chunks],
                     "per_persona": per})
    tags = sorted({t for q in gs["questions"] for t in q["tags"]})
    return {"golden_set_id": gs["id"], "golden_set": gs["name"], "index_key": cfg.index_key, "tags": tags,
            "personas": [{"id": p.id, "name": p.name} for p in ps], "questions": rows}


# ---------------------------------------------------------------- retrieval metrics, step by step


class MetricsExplain(BaseModel):
    golden_set_id: int | None = None
    question_id: str
    k: int = 5
    options: dict | None = None
    persona: str | None = None


@router.post("/metrics/explain")
def metrics_explain(req: MetricsExplain):
    """One question: the top k with the evidence marked, and recall@k, MRR and nDCG@k worked out."""
    k = max(1, min(req.k, 20))
    cfg = _cfg({**(req.options or {}), "top_k": k})
    conn = connect()
    gs = golden.get(conn, req.golden_set_id)
    q = golden.find(gs, req.question_id)
    if not q or not q["evidence"]:
        raise HTTPException(400, "pick an answerable question with evidence quotes")
    ensure_index(cfg)
    r = Retriever(conn, OllamaEmbedder(cfg.embed_model), get_persona(req.persona))
    hits = r.retrieve(q["question"], cfg)
    gold_ids = golden.evidence_chunks(conn, q, cfg.index_key)
    ranks = r.full_rank(gold_ids, cfg)
    quotes = [{"quote": e["quote"], "found_at": next((h.rank for h in hits
                                                      if golden.norm(e["quote"]) in golden.norm(h.text)), None)}
              for e in q["evidence"]]
    found = sum(1 for x in quotes if x["found_at"])
    first = next((h.rank for h in hits if golden.covers(h.text, q)), None)
    rows, dcg = [], 0.0
    for h in hits:
        rel = 1 if golden.covers(h.text, q) else 0
        gain = rel / math.log2(h.rank + 1)
        dcg += gain
        rows.append({"rank": h.rank, "chunk_id": h.chunk_id, "doc": h.doc_title, "heading": h.heading,
                     "score": round(h.score, 4), "relevant": bool(rel),
                     "discount": round(1 / math.log2(h.rank + 1), 3), "gain": round(gain, 3)})
    n_rel = max(len(gold_ids), 1)
    ideal_terms = [round(1 / math.log2(i + 1), 3) for i in range(1, min(n_rel, k) + 1)]
    idcg = sum(ideal_terms)
    return {
        "question": q["question"], "k": k, "index_key": cfg.index_key, "hits": rows,
        "evidence_chunks": len(gold_ids), "evidence_ranks": ranks,
        "recall": {"found": found, "quotes": len(quotes), "value": round(found / len(quotes), 3), "quotes_detail": quotes},
        "mrr": {"first_rank": first, "value": round(1 / first, 3) if first else 0.0},
        "ndcg": {"dcg": round(dcg, 3), "ideal_terms": ideal_terms, "idcg": round(idcg, 3),
                 "value": round(dcg / idcg, 3) if idcg else 0.0},
    }


# ---------------------------------------------------------------- the judge and its biases

JUDGE_SYSTEM = ("You compare two answers to a question and pick the better one. Reply with JSON only: "
                '{"winner": "A" or "B", "reason": "one sentence"}.')


class JudgeBias(BaseModel):
    question: str = "How many weeks of paid parental leave does GitLab provide?"
    short: str | None = None
    long: str | None = None
    model: str | None = None


def _judge(client, model, question, a, b) -> dict:
    t = time.perf_counter()
    r = client.messages.create(
        model=model, max_tokens=4000, system=JUDGE_SYSTEM,
        messages=[{"role": "user", "content": f"<question>{question}</question>\n<answer_A>{a}</answer_A>\n"
                                              f"<answer_B>{b}</answer_B>"}],
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": {
            "type": "object", "properties": {"winner": {"type": "string", "enum": ["A", "B"]},
                                             "reason": {"type": "string"}},
            "required": ["winner", "reason"], "additionalProperties": False}}},
        **fallback_kwargs(model))
    data = json.loads(next(x.text for x in r.content if x.type == "text"))
    pin, pout = PRICES.get(r.model, PRICES.get(model, (0, 0)))
    data["cost_usd"] = round(r.usage.input_tokens * pin / 1e6 + r.usage.output_tokens * pout / 1e6, 6)
    data["ms"] = round((time.perf_counter() - t) * 1000)
    return data


@router.post("/judge/bias")
def judge_bias(req: JudgeBias):
    """The same two answers judged in both orders, and a short correct answer against a long padded
    one. A fair judge picks the same answer whatever the order and isn't swayed by length."""
    model = req.model or SETTINGS.helper_model
    if model not in PRICES:
        raise HTTPException(400, f"unknown model {model}")
    client = anthropic.Anthropic()
    helper = Helper()
    short = req.short or helper.ask(
        "judge demo: short answer", "Answer in one plain sentence from general knowledge of GitLab's handbook. "
        "If you are unsure, give your best estimate.", req.question, 3000)
    long = req.long or helper.ask(
        "judge demo: long answer", "Rewrite the answer as three confident, wordy paragraphs with headings and "
        "extra general context. Keep the same facts; add no new ones.", f"Question: {req.question}\nAnswer: {short}",
        6000)
    # 1) order: the same pair, both ways round
    ab = _judge(client, model, req.question, short, long)
    ba = _judge(client, model, req.question, long, short)
    pick1 = "short" if ab["winner"] == "A" else "long"
    pick2 = "short" if ba["winner"] == "B" else "long"
    # 2) the same short answer against itself: any preference is pure position bias
    same = [_judge(client, model, req.question, short, short) for _ in range(3)]
    cost = sum(x["cost_usd"] for x in [ab, ba, *same]) + helper.cost
    return {"question": req.question, "model": model, "short": short, "long": long,
            "order": {"short_first": {"winner": pick1, "reason": ab["reason"]},
                      "long_first": {"winner": pick2, "reason": ba["reason"]},
                      "consistent": pick1 == pick2},
            "length": {"prefers_long": [pick1, pick2].count("long"), "of": 2},
            "identical_pair": {"picked_A": sum(x["winner"] == "A" for x in same), "of": len(same)},
            "cost_usd": round(cost, 5)}


# ---------------------------------------------------------------- user feedback

FEEDBACK_SET = "Feedback candidates"


class Feedback(BaseModel):
    question: str
    answer: str
    rating: str = "down"          # up | down
    comment: str = ""
    persona: str | None = None
    trace_id: str | None = None
    config: dict | None = None


@router.post("/feedback")
def feedback(req: Feedback):
    """A thumbs-down adds the question to the "Feedback candidates" golden set (unreviewed: no expected
    answer or evidence yet), so the next eval can include it once someone fills those in."""
    conn = connect()
    conn.execute("""CREATE TABLE IF NOT EXISTS feedback (id SERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(),
                    question TEXT, answer TEXT, rating TEXT, comment TEXT, persona TEXT, trace_id TEXT,
                    config JSONB)""")
    conn.execute("INSERT INTO feedback (question, answer, rating, comment, persona, trace_id, config) "
                 "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                 (req.question, req.answer, req.rating, req.comment, req.persona, req.trace_id,
                  json.dumps(req.config or {})))
    if req.rating != "down":
        return {"recorded": True, "added_to_golden_set": None}
    row = conn.execute("SELECT id, questions FROM golden_sets WHERE source='feedback'").fetchone()
    qs = row[1] if row else []
    if any(golden.norm(x["question"]) == golden.norm(req.question) for x in qs):
        return {"recorded": True, "added_to_golden_set": row[0], "duplicate": True, "n": len(qs)}
    qs.append(golden.clean_question({
        "id": f"fb-{len(qs) + 1:02d}", "question": req.question, "tags": ["feedback", "needs-review"],
        "answerable": True,
        "expected_answer": f"(to review) Rated down{': ' + req.comment if req.comment else ''}. "
                           f"Answer given: {req.answer[:300]}"}, len(qs)))
    if row:
        conn.execute("UPDATE golden_sets SET questions=%s, updated_at=now() WHERE id=%s", (json.dumps(qs), row[0]))
        sid = row[0]
    else:
        sid = conn.execute("INSERT INTO golden_sets (name, source, docs, questions) VALUES (%s,'feedback',NULL,%s) "
                           "RETURNING id", (FEEDBACK_SET, json.dumps(qs))).fetchone()[0]
    return {"recorded": True, "added_to_golden_set": sid, "golden_set": FEEDBACK_SET, "n": len(qs)}
