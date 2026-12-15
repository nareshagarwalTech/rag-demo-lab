"""The golden set: questions with expected answers and verbatim evidence quotes.

Evidence is (doc, quote), not chunk ids, so it stays valid when chunking changes:
a chunk "covers" a quote when it contains it (whitespace and case ignored)."""
import json
import re
from functools import lru_cache

from .config import SETTINGS


def norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip().lower()


@lru_cache(maxsize=1)
def load() -> tuple:
    return tuple(json.loads(l) for l in open(SETTINGS.golden_file) if l.strip())


def by_id(qid: str | None) -> dict | None:
    return next((g for g in load() if g["id"] == qid), None) if qid else None


def match(question: str) -> dict | None:
    q = norm(question)
    return next((g for g in load() if norm(g["question"]) == q), None)


def covers(text: str, g: dict) -> bool:
    t = norm(text)
    return any(norm(e["quote"]) in t for e in g["evidence"])


def evidence_chunks(conn, g: dict, index_key: str) -> list[int]:
    """Ids of the chunks in an index that contain any of the question's evidence quotes."""
    ids = []
    for e in g["evidence"]:
        rows = conn.execute(
            """SELECT c.id, c.text FROM chunks c JOIN documents d ON d.id = c.doc_id
               WHERE c.index_key = %s AND d.slug = %s""", (index_key, e["doc"])).fetchall()
        q = norm(e["quote"])
        ids += [cid for cid, text in rows if q in norm(text) and cid not in ids]
    return ids
