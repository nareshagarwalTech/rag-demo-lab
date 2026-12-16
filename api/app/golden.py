"""Golden sets: questions with expected answers and verbatim evidence quotes.

Evidence is (doc, quote), not chunk ids, so it stays valid when chunking changes:
a chunk "covers" a quote when it contains it (whitespace and case ignored). The doc is
optional; without it the quote may be found in any document in scope.

Sets live in the golden_sets table. The handbook set ships with the repo (data/golden)
and is loaded as the built-in set; others are uploaded (CSV or JSONL) or drafted by
Claude from the documents, then reviewed and saved."""
from __future__ import annotations

import csv
import io
import json
import re
from functools import lru_cache

import anthropic

from .config import SETTINGS, fallback_kwargs

BUILTIN_NAME = "Policy desk: GitLab handbook (30 questions)"
TAGS = ["single-hop", "numeric", "keyword-exact", "paraphrase", "multi-hop", "unanswerable"]


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip().lower()


# ---------------------------------------------------------------- shape

def clean_question(q: dict, i: int) -> dict:
    """One question in the stored shape; raises ValueError on a bad row."""
    text = str(q.get("question") or "").strip()
    if not text:
        raise ValueError(f"question {i + 1}: the question is empty")
    evidence = []
    for e in q.get("evidence") or []:
        if isinstance(e, str):
            e = {"quote": e}
        quote = str(e.get("quote") or "").strip()
        if quote:
            evidence.append({"doc": (e.get("doc") or None), "quote": quote})
    tags = q.get("tags") or []
    if isinstance(tags, str):
        tags = [t.strip() for t in re.split(r"[;,|]", tags) if t.strip()]
    answerable = q.get("answerable")
    if isinstance(answerable, str):
        answerable = answerable.strip().lower() not in {"no", "false", "0", "n"}
    if answerable is None:
        answerable = bool(evidence) or "unanswerable" not in tags
    if not answerable and "unanswerable" not in tags:
        tags.append("unanswerable")
    return {"id": str(q.get("id") or f"q-{i + 1:02d}"), "question": text,
            "expected_answer": str(q.get("expected_answer") or "").strip(),
            "tags": tags or ["untagged"], "answerable": bool(answerable), "evidence": evidence}


def clean_questions(qs: list[dict]) -> list[dict]:
    out = [clean_question(q, i) for i, q in enumerate(qs)]
    seen = set()
    for i, q in enumerate(out):  # ids must be unique within a set
        if q["id"] in seen:
            q["id"] = f"q-{i + 1:02d}"
        seen.add(q["id"])
    return out


# ---------------------------------------------------------------- upload formats

TEMPLATE_CSV = (
    "question,expected_answer,evidence_quote,evidence_doc,tags,answerable\n"
    '"How many weeks of paid parental leave do we provide?","16 weeks of paid parental leave.",'
    '"provides 16 weeks of paid Parental Leave",,single-hop,yes\n'
    '"What are the stipends in Germany and the UK?","EUR 1,050 in Germany and GBP 950 in the UK.",'
    '"EUR 1,050 || GBP 950",,multi-hop;numeric,yes\n'
    '"Does the company offer pet insurance?","Not covered by the documents: the assistant should say it does not know.",'
    ',,unanswerable,no\n'
)


def parse_upload(filename: str, data: bytes) -> list[dict]:
    """CSV (template columns) or JSONL / JSON array (stored shape, or flat with evidence_quote)."""
    text = data.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise ValueError("the file is empty")
    rows: list[dict]
    if filename.lower().endswith((".jsonl", ".json")) or text[0] in "[{":
        if text[0] == "[":
            rows = json.loads(text)
        else:
            rows = [json.loads(l) for l in text.splitlines() if l.strip()]
    else:
        rows = list(csv.DictReader(io.StringIO(text)))
        if rows and "question" not in rows[0]:
            raise ValueError("the CSV needs a 'question' column (download the template)")
    out = []
    for r in rows:
        r = {(k or "").strip().lower(): v for k, v in r.items()}
        if "evidence" not in r or not r["evidence"]:
            quotes = [x.strip() for x in str(r.get("evidence_quote") or "").split("||") if x.strip()]
            doc = (r.get("evidence_doc") or "").strip() or None
            r["evidence"] = [{"doc": doc, "quote": x} for x in quotes]
        out.append(r)
    return clean_questions(out)


# ---------------------------------------------------------------- storage

@lru_cache(maxsize=1)
def _builtin_file() -> tuple:
    return tuple(json.loads(l) for l in open(SETTINGS.golden_file) if l.strip())


def seed_builtin(conn) -> None:
    qs = clean_questions([{**g, "answerable": bool(g["evidence"])} for g in _builtin_file()])
    docs = sorted({e["doc"] for q in qs for e in q["evidence"]} |
                  {r[0] for r in conn.execute("SELECT slug FROM documents WHERE source='handbook'")})
    row = conn.execute("SELECT id FROM golden_sets WHERE source='builtin'").fetchone()
    if row:
        conn.execute("UPDATE golden_sets SET name=%s, docs=%s, questions=%s WHERE id=%s",
                     (BUILTIN_NAME, json.dumps(docs), json.dumps(qs), row[0]))
    else:
        conn.execute("INSERT INTO golden_sets (name, source, docs, questions) VALUES (%s,'builtin',%s,%s)",
                     (BUILTIN_NAME, json.dumps(docs), json.dumps(qs)))


# Golden sets for the other corpora (Phase 3), seeded like the built-in one: (file, name, corpus)
CORPUS_SETS = (("ops_copilot.jsonl", "Ops copilot: Kubernetes + runbooks", "ops"),
               ("filings_analyst.jsonl", "Filings analyst: Ubiquiti 10-Ks", "filings"))


def seed_corpus_sets(conn) -> None:
    from pathlib import Path

    from .store import corpus_docs
    folder = Path(SETTINGS.golden_file).parent  # next to the built-in set
    for fname, name, corpus in CORPUS_SETS:
        try:
            raw = [json.loads(l) for l in open(folder / fname) if l.strip()]
        except FileNotFoundError:
            continue
        qs = clean_questions(raw)
        full = f"{name} ({len(qs)} questions)"
        docs = corpus_docs(conn, corpus)
        row = conn.execute("SELECT id FROM golden_sets WHERE source='corpus' AND name LIKE %s",
                           (name + "%",)).fetchone()
        if row:
            conn.execute("UPDATE golden_sets SET name=%s, docs=%s, questions=%s WHERE id=%s",
                         (full, json.dumps(docs), json.dumps(qs), row[0]))
        else:
            conn.execute("INSERT INTO golden_sets (name, source, docs, questions) VALUES (%s,'corpus',%s,%s)",
                         (full, json.dumps(docs), json.dumps(qs)))


def for_corpus(conn, corpus: str) -> dict | None:
    """The seeded golden set for a corpus (the built-in one for policy)."""
    if corpus == "policy":
        return get(conn, None)
    name = next((n for _, n, c in CORPUS_SETS if c == corpus), None)
    if not name:
        return None
    r = conn.execute(f"SELECT {_COLS} FROM golden_sets WHERE source='corpus' AND name LIKE %s", (name + "%",)).fetchone()
    return _row(r) if r else None


def _row(r) -> dict:
    return {"id": r[0], "name": r[1], "source": r[2], "docs": r[3], "questions": r[4],
            "created_at": r[5].isoformat() if r[5] else None, "updated_at": r[6].isoformat() if r[6] else None}


_COLS = "id, name, source, docs, questions, created_at, updated_at"


def get(conn, set_id: int | None) -> dict | None:
    """A set by id; with no id, the built-in handbook set."""
    if set_id is None:
        r = conn.execute(f"SELECT {_COLS} FROM golden_sets WHERE source='builtin'").fetchone()
    else:
        r = conn.execute(f"SELECT {_COLS} FROM golden_sets WHERE id=%s", (set_id,)).fetchone()
    return _row(r) if r else None


def list_sets(conn) -> list[dict]:
    rows = conn.execute(f"SELECT {_COLS} FROM golden_sets ORDER BY source='builtin' DESC, id DESC").fetchall()
    out = []
    for r in rows:
        s = _row(r)
        qs = s.pop("questions")
        s["n"] = len(qs)
        s["n_answerable"] = sum(q["answerable"] for q in qs)
        s["n_with_evidence"] = sum(bool(q["evidence"]) for q in qs if q["answerable"])
        out.append(s)
    return out


def find(gs: dict | None, qid: str | None) -> dict | None:
    return next((q for q in gs["questions"] if q["id"] == qid), None) if gs and qid else None


def match(gs: dict | None, question: str) -> dict | None:
    q = norm(question)
    return next((g for g in gs["questions"] if norm(g["question"]) == q), None) if gs else None


# ---------------------------------------------------------------- evidence

def covers(text: str, g: dict) -> bool:
    t = norm(text)
    return any(norm(e["quote"]) in t for e in g["evidence"])


def evidence_chunks(conn, g: dict, index_key: str, docs: list[str] | None = None) -> list[int]:
    """Ids of the chunks in an index that contain any of the question's evidence quotes."""
    ids: list[int] = []
    for e in g["evidence"]:
        if e.get("doc"):
            where, params = "d.slug = %s", [e["doc"]]
        elif docs:
            where, params = "d.slug = ANY(%s)", [docs]
        else:
            where, params = "TRUE", []
        rows = conn.execute(
            f"""SELECT c.id, c.text FROM chunks c JOIN documents d ON d.id = c.doc_id
                WHERE c.index_key = %s AND {where}""", [index_key, *params]).fetchall()
        q = norm(e["quote"])
        ids += [cid for cid, text in rows if q in norm(text) and cid not in ids]
    return ids


def check_evidence(conn, questions: list[dict], docs: list[str] | None) -> list[dict]:
    """For each question: is every evidence quote found verbatim in the documents in scope?"""
    rows = conn.execute("SELECT slug, content FROM documents" + (" WHERE slug = ANY(%s)" if docs else ""),
                        ([docs] if docs else [])).fetchall()
    texts = {slug: norm(content) for slug, content in rows}
    out = []
    for q in questions:
        found = []
        for e in q["evidence"]:
            qn = norm(e["quote"])
            where = [e["doc"]] if e.get("doc") else list(texts)
            hit = next((s for s in where if s in texts and qn in texts[s]), None)
            found.append({"quote": e["quote"], "found_in": hit})
        out.append({"id": q["id"], "evidence": found,
                    "ok": (not q["answerable"]) or (bool(found) and all(f["found_in"] for f in found))})
    return out


# ---------------------------------------------------------------- draft with Claude

DRAFT_SYSTEM = """You write evaluation questions (a "golden set") for a retrieval-augmented assistant that
answers only from the documents given to you. The set will measure how well different retrieval
configurations find the right passage, so make questions a real user would ask.

Write a mix:
- single-hop: the answer is in one passage, asked in the document's own words.
- paraphrase: same kind of fact, asked in everyday words that differ from the document's wording.
- numeric: the answer is a number, amount, date or limit.
- keyword-exact: hinges on an exact name, code, table row or term.
- multi-hop: needs two passages (two evidence quotes), possibly from different documents.
- unanswerable: plausible for these documents but NOT covered by them (about 15% of the set).
  Its expected answer says the documents do not cover it; it has no evidence and answerable=false.

For every answerable question give one evidence quote per fact: 5 to 25 words copied EXACTLY,
character for character, from one document (no ellipses, no paraphrase, no Markdown symbols you
would need to change), plus that document's slug. Expected answers are one or two sentences."""


def _draft_schema(slugs: list[str]) -> dict:
    return {
        "type": "object",
        "properties": {"questions": {"type": "array", "items": {
            "type": "object",
            "properties": {
                "question": {"type": "string"},
                "expected_answer": {"type": "string"},
                "tags": {"type": "array", "items": {"type": "string", "enum": TAGS}},
                "answerable": {"type": "boolean"},
                "evidence": {"type": "array", "items": {
                    "type": "object",
                    "properties": {"doc": {"type": "string", "enum": slugs}, "quote": {"type": "string"}},
                    "required": ["doc", "quote"], "additionalProperties": False}},
            },
            "required": ["question", "expected_answer", "tags", "answerable", "evidence"],
            "additionalProperties": False}}},
        "required": ["questions"],
        "additionalProperties": False,
    }


def draft(conn, docs: list[str], n: int, model: str | None = None, budget_chars: int = 160_000) -> dict:
    """Ask Claude for n questions over the documents; quotes are checked against the text."""
    model = model or SETTINGS.draft_model
    rows = conn.execute("SELECT slug, title, content FROM documents WHERE slug = ANY(%s) ORDER BY slug",
                        (docs,)).fetchall()
    if not rows:
        raise ValueError("pick at least one document")
    per_doc = max(4000, budget_chars // len(rows))
    truncated = [slug for slug, _, c in rows if len(c) > per_doc]
    corpus = "\n\n".join(f'<document slug="{slug}" title="{title}">\n{content[:per_doc]}\n</document>'
                         for slug, title, content in rows)
    client = anthropic.Anthropic()
    resp = client.beta.messages.create(
        model=model, max_tokens=16000, system=DRAFT_SYSTEM,
        messages=[{"role": "user", "content": f"{corpus}\n\nWrite {n} questions."}],
        output_config={"effort": "medium",
                       "format": {"type": "json_schema", "schema": _draft_schema([r[0] for r in rows])}},
        **fallback_kwargs(model),
    )
    if resp.stop_reason == "refusal":
        raise RuntimeError(f"Claude declined to draft: {getattr(resp, 'stop_details', None)}")
    if resp.stop_reason == "max_tokens":
        raise RuntimeError("the draft was cut off: ask for fewer questions")
    data = json.loads(next(b.text for b in resp.content if b.type == "text"))
    qs = clean_questions(data["questions"])
    from .config import PRICES
    pin, pout = PRICES.get(resp.model, (0, 0))
    cost = resp.usage.input_tokens * pin / 1e6 + resp.usage.output_tokens * pout / 1e6
    return {"questions": qs, "checks": check_evidence(conn, qs, docs), "model": resp.model,
            "cost_usd": round(cost, 4), "truncated_docs": truncated, "chars_per_doc": per_doc}
