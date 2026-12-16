"""Behind the scenes: one question followed through what is stored, what is queried and how it matches.

POST /inspect runs the same SQL the retriever runs (retrieval.Retriever.dense and .keyword), under the
same row-level security, and returns every intermediate value: the stored chunk rows with their vectors,
the question's vector and tsquery, the exact statements and plan, each list's scores, the RRF arithmetic,
the cosine broken down by dimension, and what the access policy hid. Local only: no Claude calls."""
from __future__ import annotations

import re
import time

import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import access
from .access import READER_ROLE, as_persona
from .pipeline import index_status
from .retrieval import _COLS
from .stages import QWEN_QUERY_INSTRUCT, OllamaEmbedder
from .store import connect, corpus_docs

router = APIRouter()


class InspectReq(BaseModel):
    question: str
    persona: str | None = None
    options: dict | None = None
    docs: list[str] | None = None
    top_n: int = 8
    chunk_id: int | None = None


def _vec(x) -> np.ndarray:
    return np.asarray(x.to_numpy() if hasattr(x, "to_numpy") else x, dtype=np.float64)


def _r(v: np.ndarray, n: int | None = None, d: int = 4) -> list[float]:
    return [round(float(x), d) for x in (v if n is None else v[:n])]


def _show_sql(sql: str, params: list) -> str:
    """The statement with its parameters written in, for reading (vectors and long lists abbreviated)."""
    out = sql
    for p in params:
        if isinstance(p, np.ndarray):
            s = f"'[{', '.join(f'{x:.4f}' for x in p[:4])}, … {len(p)} numbers]'::vector"
        elif isinstance(p, list):
            s = f"ARRAY[{len(p)} document slugs]" if len(p) > 3 else "ARRAY[" + ", ".join(f"'{x}'" for x in p) + "]"
        elif p is None:
            s = "NULL"
        elif isinstance(p, (int, float)):
            s = str(p)
        else:
            s = "'" + str(p).replace("'", "''") + "'"
        out = out.replace("%s", s, 1)
    return "\n".join(line.strip() for line in out.strip().splitlines())


def _short_plan(line: str) -> str:
    """A plan line with the literal vector and slug list shortened."""
    line = re.sub(r"'\[([-0-9.e]+),([-0-9.e]+),[^\]]*\]'::vector",
                  lambda m: f"'[{float(m.group(1)):.4f}, {float(m.group(2)):.4f}, … ]'::vector", line)
    return re.sub(r"'\{([^}]*)\}'::text\[\]",
                  lambda m: f"'{{{m.group(1).count(',') + 1} document slugs}}'::text[]" if m.group(1).count(",") > 2
                  else m.group(0), line)


@router.post("/inspect")
def inspect(req: InspectReq):
    from .lab import _cfg
    q = req.question.strip()
    if not q:
        raise HTTPException(400, "type a question")
    n = max(3, min(req.top_n, 20))
    cfg = _cfg(req.options)
    conn = connect()
    scope = req.docs or corpus_docs(conn, cfg.corpus, cfg.planted)
    st = index_status(conn, cfg, scope)
    if not st["ready"]:
        raise HTTPException(409, f"the index {cfg.index_key} isn't built for these documents yet "
                                 f"({st['indexed_documents']} of {st['documents']}): build it in the Build tab, step 3")
    p = access.get_persona(req.persona)
    t: dict[str, int] = {}

    # ---------------------------------------------------------------- 1. the question becomes a query
    emb = OllamaEmbedder(cfg.embed_model)
    ins = QWEN_QUERY_INSTRUCT.get(cfg.corpus, QWEN_QUERY_INSTRUCT["all"])
    prefix = f"Instruct: {ins}\nQuery: " if "qwen3-embedding" in cfg.embed_model else (
        "search_query: " if "nomic-embed" in cfg.embed_model else "")
    t0 = time.perf_counter()
    qv = np.asarray(emb.embed_query(q, cfg.corpus), dtype=np.float64)
    t["embed_ms"] = round((time.perf_counter() - t0) * 1000)
    words = [{"word": r[0], "kind": r[1], "lexemes": list(r[2]) if r[2] is not None else None}
             for r in conn.execute("SELECT token, alias, lexemes FROM ts_debug('english', %s) "
                                   "WHERE alias NOT IN ('blank')", (q,)).fetchall()]
    and_q, or_q = conn.execute("SELECT plainto_tsquery('english', %s)::text, "
                               "replace(plainto_tsquery('english', %s)::text, '&', '|')", (q, q)).fetchone()
    q_lexemes = sorted({lx for w in words for lx in (w["lexemes"] or [])})

    # ---------------------------------------------------------------- 2. the statements, exactly as run
    dense_sql = f"""SELECT {_COLS}, 1 - ((c.embedding <=> %s)) AS score FROM chunks c JOIN documents d ON d.id = c.doc_id
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s))
                  ORDER BY (c.embedding <=> %s) LIMIT %s"""
    dense_params = [qv.astype(np.float32), cfg.index_key, scope, scope, qv.astype(np.float32), n]
    kw_sql = f"""WITH q AS (SELECT replace(plainto_tsquery('english', %s)::text, '&', '|')::tsquery AS q)
                  SELECT {_COLS}, ts_rank_cd(c.tsv, q.q, 32) AS score
                  FROM chunks c JOIN documents d ON d.id = c.doc_id, q
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s)) AND c.tsv @@ q.q
                  ORDER BY score DESC LIMIT %s"""
    kw_params = [q, cfg.index_key, scope, scope, n]
    policy = conn.execute("SELECT qual FROM pg_policies WHERE tablename = 'chunks' AND policyname = 'persona_read'"
                          ).fetchone()
    with as_persona(conn, p):
        t0 = time.perf_counter()
        dense = conn.execute(dense_sql, dense_params).fetchall()
        t["vector_ms"] = round((time.perf_counter() - t0) * 1000)
        t0 = time.perf_counter()
        kw = conn.execute(kw_sql, kw_params).fetchall() if or_q else []
        t["keyword_ms"] = round((time.perf_counter() - t0) * 1000)
        plan = [_short_plan(r[0]) for r in conn.execute("EXPLAIN (COSTS OFF) " + dense_sql, dense_params).fetchall()]
        readable = conn.execute("SELECT count(*) FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.index_key = %s "
                                "AND (%s::text[] IS NULL OR d.slug = ANY(%s))", (cfg.index_key, scope, scope)).fetchone()[0]
    total = conn.execute("SELECT count(*) FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.index_key = %s "
                         "AND (%s::text[] IS NULL OR d.slug = ANY(%s))", (cfg.index_key, scope, scope)).fetchone()[0]

    # the same vector search as the table owner, whom the policy does not apply to: what was hidden
    admin = conn.execute(dense_sql, [*dense_params[:5], n * 3]).fetchall()
    seen = {r[0] for r in dense}
    hidden, rank_seen = [], 0
    for i, r in enumerate(admin, 1):
        if r[0] in seen:
            rank_seen += 1
            continue
        if len(hidden) < n and rank_seen < n:
            rule = conn.execute("SELECT access_rule FROM documents WHERE id = %s", (r[10],)).fetchone()[0]
            hidden.append({"id": r[0], "rank": i, "doc": r[1], "title": r[2], "heading": r[4],
                           "score": round(float(r[-1]), 4), "tenant": r[8], "groups": list(r[9] or []),
                           "why": access.why_hidden(p, r[8], list(r[9] or []), rule)})

    # ---------------------------------------------------------------- 3. scores and fusion
    matched = {}
    if kw:
        for cid, arr in conn.execute(
                "SELECT c.id, ARRAY(SELECT unnest(tsvector_to_array(c.tsv)) INTERSECT SELECT unnest(%s::text[])) "
                "FROM chunks c WHERE c.id = ANY(%s)", (q_lexemes, [r[0] for r in kw])).fetchall():
            matched[cid] = sorted(arr)

    def row(r, rank, kind):
        return {"id": r[0], "rank": rank, "doc": r[1], "title": r[2], "heading": r[4], "score": round(float(r[-1]), 5),
                "preview": r[5][:220], "tenant": r[8], "groups": list(r[9] or []),
                **({"matched": matched.get(r[0], [])} if kind == "keyword" else {})}

    vec_list = [row(r, i, "vector") for i, r in enumerate(dense, 1)]
    kw_list = [row(r, i, "keyword") for i, r in enumerate(kw, 1)]
    k = cfg.rrf_k
    fused: dict[int, dict] = {}
    for name, lst in (("vector", vec_list), ("keyword", kw_list)):
        for it in lst:
            f = fused.setdefault(it["id"], {"id": it["id"], "doc": it["doc"], "title": it["title"],
                                            "heading": it["heading"], "parts": []})
            f["parts"].append({"list": name, "rank": it["rank"], "rrf": round(1 / (k + it["rank"]), 6)})
    fusion = sorted(fused.values(), key=lambda f: -sum(x["rrf"] for x in f["parts"]))
    for i, f in enumerate(fusion, 1):
        f["score"] = round(sum(x["rrf"] for x in f["parts"]), 6)
        f["rank"] = i

    # ---------------------------------------------------------------- 4. one stored row, in full
    cid = req.chunk_id or (fusion[0]["id"] if fusion else None)
    stored = None
    if cid:
        cols = [r[0] for r in conn.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_name = 'chunks' ORDER BY ordinal_position"
        ).fetchall()]
        types = dict(conn.execute("SELECT column_name, data_type FROM information_schema.columns "
                                  "WHERE table_name = 'chunks'").fetchall())
        with as_persona(conn, p):
            rec = conn.execute("SELECT c.*, d.slug, d.title, d.access_rule, length(c.text), "
                               "array_length(tsvector_to_array(c.tsv), 1), c.tsv::text "
                               "FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.id = %s", (cid,)).fetchone()
        if rec:
            vals = dict(zip(cols, rec[:len(cols)]))
            cv = _vec(vals["embedding"])
            uq, uc = qv / (np.linalg.norm(qv) + 1e-12), cv / (np.linalg.norm(cv) + 1e-12)
            prod = uq * uc
            order = np.argsort(-prod)
            cos = float(prod.sum())
            neighbours = conn.execute("SELECT ord, id, left(text, 90) FROM chunks WHERE index_key = %s AND doc_id = %s "
                                      "AND ord BETWEEN %s AND %s ORDER BY ord",
                                      (vals["index_key"], vals["doc_id"], vals["ord"] - 1, vals["ord"] + 1)).fetchall()
            stored = {
                "id": cid, "slug": rec[len(cols)], "title": rec[len(cols) + 1], "rule": rec[len(cols) + 2],
                "chars": rec[len(cols) + 3], "approx_tokens": round(rec[len(cols) + 3] / 4),
                "columns": [{"name": c, "type": types.get(c, ""),
                             "value": (f"vector({len(cv)})" if c == "embedding" else
                                       (rec[len(cols) + 5][:600] + (" …" if len(rec[len(cols) + 5]) > 600 else ""))
                                       if c == "tsv" else vals[c] if not isinstance(vals[c], (list, tuple)) else list(vals[c]))}
                            for c in cols],
                "lexeme_count": rec[len(cols) + 4],
                "vector": _r(cv), "norm": round(float(np.linalg.norm(cv)), 4),
                "neighbours": [{"ord": a, "id": b, "text": c} for a, b, c in neighbours],
                "cosine": round(cos, 5),
                "top_dims": [{"dim": int(i), "q": round(float(uq[i]), 4), "c": round(float(uc[i]), 4),
                              "product": round(float(prod[i]), 5)} for i in order[:10]],
                "bottom_dims": [{"dim": int(i), "q": round(float(uq[i]), 4), "c": round(float(uc[i]), 4),
                                 "product": round(float(prod[i]), 5)} for i in order[::-1][:5]],
                "positive_sum": round(float(prod[prod > 0].sum()), 5),
                "negative_sum": round(float(prod[prod < 0].sum()), 5),
                "products": _r(prod, d=5),
            }

    hit_vectors = []
    for r in vec_list[:6]:
        v = conn.execute("SELECT embedding FROM chunks WHERE id = %s", (r["id"],)).fetchone()[0]
        hit_vectors.append({"id": r["id"], "label": r["title"], "score": r["score"], "first": _r(_vec(v), 96, 3)})

    return {
        "question": q, "persona": p.as_dict(), "index_key": cfg.index_key, "embed_model": cfg.embed_model,
        "chunker": {"chunker": cfg.chunker, "chunk_chars": cfg.chunk_chars, "chunk_overlap": cfg.chunk_overlap},
        "rrf_k": k, "top_n": n, "timings": t,
        "counts": {"documents": st["documents"], "chunks": total, "readable": readable},
        "query": {"prefix": prefix, "embedded_text": prefix + q, "dims": len(qv), "norm": round(float(np.linalg.norm(qv)), 4),
                  "vector": _r(qv), "words": words, "tsquery_and": and_q, "tsquery_or": or_q, "lexemes": q_lexemes},
        "sql": {
            "session": ["BEGIN;", f"SET LOCAL ROLE {READER_ROLE};",
                        f"SELECT set_config('app.tenant', '{p.tenant or ''}', true), "
                        f"set_config('app.groups', '{','.join(p.groups)}', true);"],
            "policy": policy[0] if policy else None,
            "vector": _show_sql(dense_sql, dense_params),
            "keyword": _show_sql(kw_sql, kw_params),
            "plan": plan,
        },
        "vector_hits": vec_list, "keyword_hits": kw_list, "fusion": fusion[:n], "hidden": hidden,
        "stored": stored, "hit_vectors": hit_vectors,
    }
