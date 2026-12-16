"""The query side of the pipeline, after the access check: transform the question, find
candidates, fuse, filter, diversify, rerank, then build the context Claude reads.

Every step is a setting on RunConfig, declared as an Option on the stage class that reads it (the
options drawer is built from these), and every step writes what it did onto a "board": the
lists each retriever returned, the fusion arithmetic, rank moves after reranking, what was
dropped and why. The Retrieval board tab in the control room draws that board.

Access: with access_mode=prefilter (the default) every query that touches chunks or summaries
runs inside access.as_persona(), so Postgres row-level security removes what the persona may not
read before ranking. postfilter runs the same search with no policy and drops unreadable hits
afterwards, the common mistake the Pre-filter card shows."""
from __future__ import annotations

import copy
import json
import queue
import re
import time
from concurrent.futures import ThreadPoolExecutor

import anthropic
import httpx
import numpy as np
from pgvector import SparseVector

from .access import Persona, as_persona, get_persona
from .config import PRICES, SETTINGS, RunConfig
from .stages import Hit, OllamaEmbedder, Option, _SENT, _spans
from .store import CORPORA, connect, corpus_docs
from .tracing import set_output, stage_span

OFF_ON = (("off", "Off"), ("on", "On"))


# ---------------------------------------------------------------- small Claude calls


class Helper:
    """Claude Haiku for the small calls inside the pipeline. Records tokens and cost of each."""

    def __init__(self):
        self.client = anthropic.Anthropic()
        from .costs import StageCalls
        self.calls: list[dict] = StageCalls()  # each call tagged with the stage running when it was made

    def ask(self, purpose: str, system: str, user: str, max_tokens: int = 600) -> str:
        m = SETTINGS.helper_model
        pin, pout = PRICES.get(m, (0, 0))
        for limit in (max_tokens, max_tokens * 4 + 1000):
            r = self.client.messages.create(model=m, max_tokens=limit, system=system,
                                            messages=[{"role": "user", "content": user}])
            cost = r.usage.input_tokens * pin / 1e6 + r.usage.output_tokens * pout / 1e6
            self.calls.append({"purpose": purpose, "model": m, "input_tokens": r.usage.input_tokens,
                               "output_tokens": r.usage.output_tokens, "cost_usd": round(cost, 6)})
            text = "".join(b.text for b in r.content if b.type == "text").strip()
            # On a long input the model's thinking can use the whole budget and leave no reply: try once more
            if text or r.stop_reason != "max_tokens":
                return text
        return text

    def ask_json(self, purpose: str, system: str, user: str, max_tokens: int = 600):
        txt = self.ask(purpose, system + "\nReply with JSON only, no prose and no code fence.", user, max_tokens)
        m = re.search(r"[\[{].*[\]}]", txt, re.S)
        try:
            return json.loads(m.group(0) if m else txt)
        except Exception:
            pass
        if txt.lstrip().startswith("["):  # a list cut off at max_tokens: keep its complete strings
            items = re.findall(r'"((?:[^"\\]|\\.)*)"\s*[,\]]', txt)
            return [json.loads(f'"{x}"') for x in items] or None
        return None

    @property
    def cost(self) -> float:
        return round(sum(c["cost_usd"] for c in self.calls), 6)


# ---------------------------------------------------------------- transform the question


class QueryTransformer:
    """Before searching: turn a follow-up into a standalone question, rewrite the question, write
    extra queries (multi-query, decomposition, step-back) or a hypothetical answer to search with
    (HyDE), pick the corpus (routing) and read filters from the question (metadata)."""
    STAGE = "transform"
    OPTIONS = (
        Option("condense", "Condense follow-ups", "Rewrite a follow-up (\"and for contractors?\") into a "
               "standalone question using the conversation so far", choices=OFF_ON),
        Option("query_transform", "Query transform", "What Claude does to the question before the search",
               choices=(("none", "None (search the question as asked)"), ("rewrite", "Rewrite"),
                        ("multi_query", "Multi-query (3 phrasings, fused)"), ("hyde", "HyDE (search with a "
                        "hypothetical answer)"), ("decompose", "Decompose into sub-questions"),
                        ("step_back", "Step-back (add a broader question)"))),
        Option("routing", "Routing", "Claude picks which corpus answers the question: policy, ops or filings",
               choices=OFF_ON),
        Option("metadata_filter", "Metadata filter", "Claude reads filters from the question (region, "
               "current or superseded, fiscal year) and the search keeps only matching documents",
               choices=(("off", "Off"), ("auto", "Auto (from the question)"))),
    )

    def __init__(self, helper: Helper):
        self.h = helper

    def run(self, question: str, cfg: RunConfig, history: list[str] | None) -> dict:
        out = {"question": question, "queries": [question], "hyde": None, "routing": None, "filters": None,
               "original": question}
        if cfg.condense == "on" and history:
            q = self.h.ask("condense", "Rewrite the user's last message as one standalone question that can be "
                           "understood without the conversation. Keep every specific detail. Output only the "
                           "question.", "Conversation so far:\n" + "\n".join(f"- {x}" for x in history)
                           + f"\n\nLast message: {question}", 200)
            out["question"] = q.strip().strip('"') or question
            out["queries"] = [out["question"]]
        q = out["question"]
        t = cfg.query_transform
        if t == "rewrite":
            r = self.h.ask("rewrite", "Rewrite the question for searching a company knowledge base: expand "
                           "slang and abbreviations, use the words a policy or runbook would use. Output only "
                           "the rewritten question.", q, 200)
            out["queries"] = [r.strip().strip('"')]
        elif t in ("multi_query", "decompose", "step_back"):
            prompts = {
                "multi_query": "Write 3 different phrasings of this question for searching a knowledge base. "
                               "Return a JSON list of 3 strings.",
                "decompose": "Break this question into the 2 to 4 simpler sub-questions that each need their own "
                             "search to answer it. Return a JSON list of strings.",
                "step_back": "Write one broader, more general question whose answer gives the background needed "
                             "for this one. Return a JSON list with that one string.",
            }
            extra = self.h.ask_json(t, prompts[t] + " Keep each one short.", q, 1000) or []
            extra = [x for x in extra if isinstance(x, str) and x.strip()][:4]
            out["queries"] = ([q] if t != "decompose" else []) + extra or [q]
        elif t == "hyde":
            doc = self.h.ask("hyde", "Write a short passage (3 to 5 sentences) that would answer this question "
                             "in a company handbook, runbook or annual report. Invent plausible details; it is "
                             "only used to search with.", q, 300)
            out["hyde"] = doc
            out["queries"] = [doc]
        if cfg.routing == "on" or cfg.metadata_filter == "auto":
            j = self.h.ask_json(
                "route", "You route questions for a company assistant with three corpora: policy (HR and "
                "company policy: leave, benefits, travel, expenses, pay), ops (Kubernetes docs and SRE "
                "runbooks: errors, pods, kubectl), filings (Ubiquiti Inc. annual reports, 10-K, fiscal years "
                "2024 to 2026: revenue, income, costs). Also read filters from the question: region (EU, US, "
                "UK or null), status (current, superseded or null: 'current' only when the question asks for "
                "the current or latest version), fiscal_years (list of years or null). Return "
                '{"corpus": "policy|ops|filings", "why": "<under 20 words>", "region": ..., "status": ..., '
                '"fiscal_years": ...}.', q, 800) or {}
            if cfg.routing == "on" and j.get("corpus") in CORPORA:
                out["routing"] = {"corpus": j["corpus"], "why": j.get("why", "")}
            if cfg.metadata_filter == "auto":
                f = {k: j.get(k) for k in ("region", "status", "fiscal_years") if j.get(k)}
                out["filters"] = f or None
        return out


# ---------------------------------------------------------------- the models service


def _models(path: str, body: dict, timeout: float = 600) -> dict:
    r = httpx.post(f"{SETTINGS.models_url}{path}", json=body, timeout=timeout)
    r.raise_for_status()
    return r.json()


def ensure_sparse(conn, index_key: str, docs: list[str] | None, progress=None) -> int:
    """SPLADE vectors for every chunk of this index (in scope) that lacks one. Built on first use."""
    rows = conn.execute(
        """SELECT c.id, coalesce(c.context || E'\n\n', '') || c.text FROM chunks c JOIN documents d ON d.id = c.doc_id
           LEFT JOIN chunk_sparse s ON s.chunk_id = c.id
           WHERE c.index_key = %s AND s.chunk_id IS NULL AND (%s::text[] IS NULL OR d.slug = ANY(%s))""",
        (index_key, docs, docs)).fetchall()
    for i in range(0, len(rows), 32):
        part = rows[i:i + 32]
        if progress:
            progress({"step": "splade", "done": i, "total": len(rows)})
        vecs = _models("/splade", {"texts": [t[:6000] for _, t in part]})["vectors"]
        with conn.cursor() as cur:
            cur.executemany("INSERT INTO chunk_sparse (chunk_id, vec, top_terms) VALUES (%s,%s,%s) "
                            "ON CONFLICT DO NOTHING",
                            [(cid, SparseVector(dict(zip(v["indices"], v["values"])), 30522),
                              json.dumps(v["top_terms"])) for (cid, _), v in zip(part, vecs)])
    return len(rows)


# ---------------------------------------------------------------- summaries (RAPTOR-style)


def ensure_summaries(conn, embedder: OllamaEmbedder, corpus: str, docs: list[str] | None,
                     helper: Helper | None = None) -> int:
    """A short summary of every document in scope (level 1) and of the corpus (level 2), embedded with
    this index's model. Written once by Claude Haiku; the text is reused across embedding models."""
    helper = helper or Helper()
    todo = conn.execute(
        """SELECT d.id, d.title, d.content, d.tenant, d.access_groups FROM documents d
           WHERE (%s::text[] IS NULL OR d.slug = ANY(%s))
             AND NOT EXISTS (SELECT 1 FROM summaries s WHERE s.doc_id = d.id AND s.embed_model = %s)""",
        (docs, docs, embedder.model)).fetchall()

    def summarize(row):
        doc_id, title, content, *_ = row
        old = conn.execute("SELECT text FROM summaries WHERE doc_id=%s LIMIT 1", (doc_id,)).fetchone()
        if old:
            return old[0]
        return helper.ask("summary", "Summarize this document in 4 to 6 sentences for a search index: what it "
                          "covers, the key rules, numbers and names someone might ask about.",
                          f"# {title}\n\n{content[:40000]}", 400)

    with ThreadPoolExecutor(6) as ex:
        texts = list(ex.map(summarize, todo))
    for (doc_id, title, _, tenant, groups), text in zip(todo, texts):
        vec = embedder.embed([embedder.doc_prefix() + f"Summary of {title}: {text}"])[0]
        conn.execute("""INSERT INTO summaries (doc_id, corpus, level, embed_model, title, text, embedding, tenant,
                                               access_groups) VALUES (%s,%s,1,%s,%s,%s,%s,%s,%s)""",
                     (doc_id, corpus, embedder.model, f"Summary: {title}", text, np.array(vec), tenant, groups))
    # level 2: one summary over the corpus's document summaries, readable by all-staff of the tenant
    if todo or not conn.execute("SELECT 1 FROM summaries WHERE level=2 AND corpus=%s AND embed_model=%s",
                                (corpus, embedder.model)).fetchone():
        conn.execute("DELETE FROM summaries WHERE level=2 AND corpus=%s AND embed_model=%s", (corpus, embedder.model))
        rows = conn.execute("""SELECT s.title, s.text FROM summaries s JOIN documents d ON d.id = s.doc_id
                               WHERE s.level=1 AND s.embed_model=%s AND 'all-staff' = ANY(s.access_groups)
                                 AND (%s::text[] IS NULL OR d.slug = ANY(%s))""",
                            (embedder.model, docs, docs)).fetchall()
        if rows:
            text = helper.ask("summary", "These are summaries of the documents in one collection. Write an "
                              "overview of the whole collection in 6 to 10 sentences: the main topics and the "
                              "most asked-about rules and numbers.",
                              "\n\n".join(f"{t}\n{x}" for t, x in rows)[:60000], 600)
            vec = embedder.embed([embedder.doc_prefix() + f"Overview of the {corpus} collection: {text}"])[0]
            conn.execute("""INSERT INTO summaries (doc_id, corpus, level, embed_model, title, text, embedding, tenant,
                                                   access_groups) VALUES (NULL,%s,2,%s,%s,%s,%s,'acme','{all-staff}')""",
                         (corpus, embedder.model, f"Overview: {corpus} collection", text, np.array(vec)))
    return len(todo)


# ---------------------------------------------------------------- retrieve


RETRIEVERS = (("vector", "Dense vector"), ("keyword", "Keyword (Postgres full-text)"),
              ("hybrid", "Hybrid: vector + keyword, RRF"), ("splade", "Learned sparse (SPLADE)"),
              ("hybrid_splade", "Hybrid: vector + SPLADE, RRF"), ("graph_local", "GraphRAG: local (entities and "
              "neighbours)"), ("graph_global", "GraphRAG: global (community summaries)"),
              ("graph_lazy", "LazyGraphRAG (communities summarised at query time)"))
_DIST = {"cosine": ("<=>", "1 - ({d})"), "l2": ("<->", "-({d})"), "ip": ("<#>", "-({d})")}
_COLS = "c.id, d.slug, d.title, d.url, c.heading, c.text, c.page, c.context, c.tenant, c.access_groups, c.doc_id, c.ord"


def _readable(p: Persona, tenant, groups) -> bool:
    return bool(p.has_identity and tenant and tenant == p.tenant and set(groups or []) & set(p.groups))


# Spare connections for parallel search lists. Each list runs under the same persona claims (as_persona
# sets them per transaction), so a pooled connection carries nothing over from the request before.
_POOL: "queue.LifoQueue" = queue.LifoQueue()


def _take_conn():
    try:
        return _POOL.get_nowait()
    except queue.Empty:
        return connect()


class Retriever:
    """Finds candidates with one or more retrievers and queries, fuses them (reciprocal rank fusion),
    applies the score threshold and MMR. Under row-level security unless access_mode is postfilter."""
    STAGE = "retrieve"
    OPTIONS = (
        Option("parallel", "Parallel search", "Off: embed each query, then run each search list, one after "
               "another. On: embed all queries in one call and run the search lists at the same time, each on its "
               "own connection under the same access policy", choices=(("off", "In sequence"), ("on", "In parallel"))),
        Option("corpus", "Corpus", "Which use case's documents to search",
               choices=(("policy", "Policy desk (handbook + Acme)"), ("ops", "Ops copilot (Kubernetes + runbooks)"),
                        ("filings", "Filings analyst (10-K PDFs)"), ("themes", "Theme explorer (250 Wikipedia "
                        "articles)"), ("hotpot", "HotpotQA (multi-hop Wikipedia paragraphs)"), ("all", "All documents"))),
        Option("context_mode", "Context", "What Claude gets: retrieved passages (RAG), nothing (its own "
               "knowledge), or whole documents (long context)",
               choices=(("rag", "RAG: retrieved passages"), ("none", "No RAG: model knowledge only"),
                        ("long", "Long context: whole documents"))),
        Option("access_mode", "Access filter", "Pre-filter: the access policy runs inside the search. "
               "Post-filter: search everything, then drop what the persona may not read. Prompt only: search "
               "everything in the tenant and ask the model not to reveal restricted passages",
               choices=(("prefilter", "Pre-filter (row-level security)"), ("postfilter", "Post-filter"),
                        ("prompt", "Prompt only (hide by instruction)"))),
        Option("retriever", "Retriever", "How candidates are found", choices=RETRIEVERS),
        Option("embed_dims", "Dimensions searched", "Search on the first N dimensions only (Matryoshka); 0 = all",
               choices=((0, "All"), (64, "64"), (128, "128"), (256, "256"), (512, "512"))),
        Option("distance", "Distance", "How closeness between vectors is measured",
               choices=(("cosine", "Cosine"), ("l2", "Euclidean (L2)"), ("ip", "Inner product"))),
        Option("store", "Vector store", "Where the search runs: Postgres + pgvector, or a NumPy array in "
               "memory (the starter way)", choices=(("pgvector", "Postgres + pgvector"),
                                                     ("memory", "In-memory NumPy"))),
        Option("rrf_k", "RRF k", "Reciprocal rank fusion: score = sum of 1 / (k + rank) over the lists",
               type="int", min=1, max=200, step=1),
        Option("representation", "Representation", "Search chunks only, or document and collection "
               "summaries too (RAPTOR-style)", choices=(("chunks", "Chunks"),
                                                        ("chunks_summaries", "Chunks + summaries"))),
        Option("top_k", "Top-k", "How many passages go to Claude", type="int", min=1, max=50, step=1),
        Option("min_score", "Score threshold", "Drop passages whose similarity is below this (0 = keep all)",
               type="float", min=0, max=1, step=0.05),
        Option("mmr", "MMR diversity", "Maximal marginal relevance: 0 = off; lower lambda = more diverse "
               "passages, fewer near-repeats", type="float", min=0, max=1, step=0.1),
    )

    def __init__(self, conn, embedder: OllamaEmbedder, persona: Persona | None = None, on_event=None):
        self.conn, self.embedder = conn, embedder
        self.persona = persona or get_persona(None)
        self.on_event = on_event or (lambda *a, **k: None)
        self.timings: dict = {}
        self.qvec = None
        self.board: dict = {}

    # ---- scope

    def scope(self, cfg: RunConfig, docs: list[str] | None, filters: dict | None = None) -> list[str] | None:
        """Document slugs in scope: explicit docs, else the corpus; narrowed by metadata filters."""
        scope = docs if docs else corpus_docs(self.conn, cfg.corpus, cfg.planted)
        if filters:
            rows = self.conn.execute("SELECT slug, meta FROM documents WHERE %s::text[] IS NULL OR slug = ANY(%s)",
                                     (scope, scope)).fetchall()
            keep = []
            for slug, meta in rows:
                m = meta or {}
                ok = True
                # untagged documents count as global and current: a filter narrows only tagged ones
                if filters.get("region") and m.get("region"):
                    ok &= str(m["region"]).upper() in (str(filters["region"]).upper(), "GLOBAL")
                if filters.get("status"):
                    ok &= m.get("status", "current") == filters["status"]
                if filters.get("fiscal_years") and m.get("fiscal_year"):
                    ok &= int(m["fiscal_year"]) in [int(y) for y in filters["fiscal_years"] if str(y).isdigit()]
                if ok:
                    keep.append(slug)
            scope = keep
        return scope

    # ---- one candidate list

    def _run(self, sql: str, params: list, cfg: RunConfig, limit: int) -> list[tuple]:
        """Run a candidate query under the persona's claims (prefilter) or with no policy (postfilter)."""
        if cfg.access_mode == "postfilter":
            rows = self.conn.execute(sql, params).fetchall()
            self.board.setdefault("postfilter_dropped", 0)
            kept = [r for r in rows if _readable(self.persona, r[8], r[9])]
            self.board["postfilter_dropped"] += len(rows) - len(kept)
            return kept
        if cfg.access_mode == "prompt":  # the anti-pattern: every row of the tenant reaches the model
            rows = self.conn.execute(sql, params).fetchall()
            kept = [r for r in rows if self.persona.has_identity and r[8] == self.persona.tenant]
            restricted = self.board.setdefault("prompt_only_restricted", {})
            for r in kept:
                if not set(r[9] or []) & set(self.persona.groups):
                    restricted[r[0]] = list(r[9] or [])
            return kept
        with as_persona(self.conn, self.persona):
            return self.conn.execute(sql, params).fetchall()

    def dense(self, qvec: np.ndarray, cfg: RunConfig, scope, limit: int) -> list[tuple]:
        op, score = _DIST[cfg.distance]
        dims = cfg.embed_dims if cfg.embed_dims and cfg.embed_dims < len(qvec) else 0
        col = f"subvector(c.embedding, 1, {dims})::vector" if dims else "c.embedding"
        q = qvec[:dims] if dims else qvec
        d = f"({col} {op} %s)"
        sql = f"""SELECT {_COLS}, {score.format(d=d)} AS score FROM chunks c JOIN documents d ON d.id = c.doc_id
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s))
                  ORDER BY {d} LIMIT %s"""
        if cfg.store == "memory":
            return self._memory(q, cfg, scope, limit, dims)
        return self._run(sql, [q, cfg.index_key, scope, scope, q, limit], cfg, limit)

    def _memory(self, q, cfg, scope, limit, dims):
        """The starter store: every vector in a NumPy array, brute-force scored in Python. Loading it is
        the cost a real store avoids; the access filter still applies when the rows are loaded."""
        t = time.perf_counter()
        sql = f"""SELECT {_COLS}, 0.0, c.embedding FROM chunks c JOIN documents d ON d.id = c.doc_id
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s))"""
        rows = self._run(sql, [cfg.index_key, scope, scope], cfg, 10 ** 9)
        if not rows:
            return []
        m = np.array([np.asarray(r[-1].to_numpy() if hasattr(r[-1], "to_numpy") else r[-1]) for r in rows])
        if dims:
            m = m[:, :dims]
        self.board["memory_store"] = {"vectors": len(rows), "load_ms": round((time.perf_counter() - t) * 1000)}
        if cfg.distance == "cosine":
            s = (m @ q) / (np.linalg.norm(m, axis=1) * np.linalg.norm(q) + 1e-9)
        elif cfg.distance == "l2":
            s = -np.linalg.norm(m - q, axis=1)
        else:
            s = m @ q
        order = np.argsort(-s)[:limit]
        return [tuple(rows[i][:-2]) + (float(s[i]),) for i in order]

    def keyword(self, text: str, cfg: RunConfig, scope, limit: int) -> list[tuple]:
        # Any of the question's words (OR), ranked by ts_rank_cd: a BM25-like keyword score.
        sql = f"""WITH q AS (SELECT replace(plainto_tsquery('english', %s)::text, '&', '|')::tsquery AS q)
                  SELECT {_COLS}, ts_rank_cd(c.tsv, q.q, 32) AS score
                  FROM chunks c JOIN documents d ON d.id = c.doc_id, q
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s)) AND c.tsv @@ q.q
                  ORDER BY score DESC LIMIT %s"""
        if not re.search(r"\w", text):
            return []
        return self._run(sql, [text, cfg.index_key, scope, scope, limit], cfg, limit)

    def splade(self, text: str, cfg: RunConfig, scope, limit: int) -> list[tuple]:
        ensure_sparse(self.conn, cfg.index_key, scope)
        v = _models("/splade", {"texts": [text], "query": True})["vectors"][0]
        self.board.setdefault("splade_query_terms", v["top_terms"])
        sv = SparseVector(dict(zip(v["indices"], v["values"])), 30522)
        sql = f"""SELECT {_COLS}, -(s.vec <#> %s) AS score FROM chunks c JOIN documents d ON d.id = c.doc_id
                  JOIN chunk_sparse s ON s.chunk_id = c.id
                  WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s))
                  ORDER BY s.vec <#> %s LIMIT %s"""
        return self._run(sql, [sv, cfg.index_key, scope, scope, sv, limit], cfg, limit)

    def summaries(self, qvec, cfg: RunConfig, scope, limit: int) -> list[tuple]:
        ensure_summaries(self.conn, self.embedder, cfg.corpus, scope, self.helper)
        sql = """SELECT -s.id, coalesce(d.slug, 'collection'), s.title, coalesce(d.url, ''), 'Summary', s.text,
                        NULL::int, NULL::text, s.tenant, s.access_groups, s.doc_id, 0,
                        1 - (s.embedding <=> %s) AS score
                 FROM summaries s LEFT JOIN documents d ON d.id = s.doc_id
                 WHERE s.embed_model = %s AND (s.level = 2 AND s.corpus = %s
                       OR s.level = 1 AND (%s::text[] IS NULL OR d.slug = ANY(%s)))
                 ORDER BY s.embedding <=> %s LIMIT %s"""
        return self._run(sql, [qvec, self.embedder.model, cfg.corpus, scope, scope, qvec, limit], cfg, limit)

    # ---- the whole step

    def retrieve(self, question: str, cfg: RunConfig, docs: list[str] | None = None,
                 queries: list[str] | None = None, filters: dict | None = None, helper: Helper | None = None,
                 limit: int | None = None) -> list[Hit]:
        """Candidates for the question (or for each of `queries`), fused. Returns up to `limit`
        (default top_k) hits, best first; the board records every list."""
        self.helper = helper or Helper()
        queries = queries or [question]
        limit = limit or cfg.top_k
        pool = max(limit, cfg.top_k * 4, 30)
        self.board = {"queries": queries, "lists": [], "retriever": cfg.retriever, "rrf_k": cfg.rrf_k}
        t = time.perf_counter()
        self.on_event("embed_query", "start")
        with stage_span("embed_query", "EMBEDDING", question, **{"embedding.model_name": cfg.embed_model}) as span:
            if cfg.parallel == "on":  # one call for every query
                qvecs = [np.array(v) for v in self.embedder.embed_queries(self.embedder.query_texts(queries, cfg.corpus))]
            else:
                qvecs = [np.array(self.embedder.embed_query(q, cfg.corpus)) for q in queries]
            span.set_attribute("embedding.embeddings.0.embedding.text", queries[0])
            span.set_attribute("lab.vector_preview", str([round(float(x), 4) for x in qvecs[0][:8]]))
        self.qvec = np.array(self.embedder.embed_query(question, cfg.corpus)) if queries != [question] else qvecs[0]
        self.qvecs = qvecs
        self.timings["embed_query_ms"] = round((time.perf_counter() - t) * 1000)
        dims = cfg.embed_dims or len(qvecs[0])
        self.on_event("embed_query", "end", ms=self.timings["embed_query_ms"],
                      detail=f"{len(qvecs)} quer{'y' if len(qvecs) == 1 else 'ies'}, {dims} dims")

        t = time.perf_counter()
        self.on_event("retrieve", "start")
        scope = self.scope(cfg, docs, filters)
        self.board["scope_docs"] = None if scope is None else len(scope)
        with stage_span("retrieve", "RETRIEVER", question, **{"lab.retriever": cfg.retriever, "lab.top_k": cfg.top_k,
                                                             "lab.index": cfg.index_key, "lab.persona": self.persona.id,
                                                             "lab.access_mode": cfg.access_mode}) as span:
            kinds = {"vector": ["vector"], "keyword": ["keyword"], "hybrid": ["vector", "keyword"],
                     "splade": ["splade"], "hybrid_splade": ["vector", "splade"]}[cfg.retriever]
            jobs = [(kind, qi, q, qv) for qi, (q, qv) in enumerate(zip(queries, qvecs)) for kind in kinds]
            jobs += [("summary", qi, q, qv) for qi, (q, qv) in enumerate(zip(queries, qvecs))
                     if cfg.representation == "chunks_summaries"]
            timed = []

            def one(r, kind, q, qv):
                t1 = time.perf_counter()
                rows = (r.dense(qv, cfg, scope, pool) if kind == "vector" else
                        r.keyword(q, cfg, scope, pool) if kind == "keyword" else
                        r.summaries(qv, cfg, scope, 5) if kind == "summary" else r.splade(q, cfg, scope, pool))
                return rows, t1, time.perf_counter()

            t_lists = time.perf_counter()
            if cfg.parallel == "on" and len(jobs) > 1:
                def task(job):
                    conn = _take_conn()
                    try:
                        r = copy.copy(self)
                        r.conn = conn
                        return one(r, job[0], job[2], job[3])
                    finally:
                        _POOL.put(conn)
                with ThreadPoolExecutor(min(8, len(jobs))) as ex:
                    outs = list(ex.map(task, jobs))
            else:
                outs = [one(self, kind, q, qv) for kind, qi, q, qv in jobs]
            lists = []
            for (kind, qi, q, _), (rows, a, b) in zip(jobs, outs):
                lists.append((kind, qi, rows))
                timed.append({"kind": kind, "query": qi, "start_ms": round((a - t_lists) * 1000, 1),
                              "ms": round((b - a) * 1000, 1)})
            wall = round((time.perf_counter() - t_lists) * 1000, 1)
            self.board["search_lists"] = {"mode": "parallel" if cfg.parallel == "on" and len(jobs) > 1 else "sequence",
                                          "lists": timed, "wall_ms": wall,
                                          "sum_ms": round(sum(x["ms"] for x in timed), 1)}
            hits = self._fuse(lists, cfg, len(queries))
            if cfg.min_score:  # on vector similarity (fused scores are RRF sums, not similarities)
                before = len(hits)
                hits = [h for h in hits if (h.dense_score if h.dense_score is not None else h.score) >= cfg.min_score]
                self.board["threshold"] = {"min_score": cfg.min_score, "dropped": before - len(hits)}
            if cfg.mmr:
                hits = self._mmr(hits, cfg, limit)
            hits = hits[:max(limit, cfg.rerank_candidates if cfg.reranker != "none" else limit)]
            for i, h in enumerate(hits):
                p = f"retrieval.documents.{i}.document"
                span.set_attribute(f"{p}.id", str(h.chunk_id))
                span.set_attribute(f"{p}.score", h.score)
                span.set_attribute(f"{p}.content", h.text)
                span.set_attribute(f"{p}.metadata", json.dumps({"doc": h.doc_slug, "heading": h.heading,
                                                                "found_by": list(h.found_by)}))
            set_output(span, [{"rank": h.rank, "chunk_id": h.chunk_id, "doc": h.doc_slug, "score": round(h.score, 4)}
                              for h in hits[:limit]])
        self.timings["search_ms"] = round((time.perf_counter() - t) * 1000)
        head = hits[:limit]
        self.on_event("retrieve", "end", ms=self.timings["search_ms"],
                      detail=f"{len(head)} chunks" + (f", top {head[0].score:.2f}" if head else "")
                      + (f", {self.board['postfilter_dropped']} dropped after search"
                         if self.board.get("postfilter_dropped") else ""))
        return hits if cfg.reranker != "none" else head

    def _fuse(self, lists, cfg: RunConfig, nq: int) -> list[Hit]:
        """One list: its own order and scores. Several (hybrid, multi-query): reciprocal rank fusion."""
        labels = {"vector": "Dense vector", "keyword": "Keyword", "splade": "SPLADE", "summary": "Summaries"}
        rows_by_id, contrib = {}, {}
        for kind, qi, rows in lists:
            items = []
            for r, row in enumerate(rows, 1):
                cid = row[0]
                rows_by_id.setdefault(cid, row)
                contrib.setdefault(cid, []).append({"list": kind, "query": qi, "rank": r, "score": float(row[-1]),
                                                    "rrf": 1 / (cfg.rrf_k + r)})
                items.append({"chunk_id": cid, "rank": r, "score": round(float(row[-1]), 4), "doc": row[1],
                              "title": row[2], "heading": row[4] or ""})
            name = labels[kind] + (f" · query {qi + 1}" if nq > 1 else "")
            self.board["lists"].append({"key": f"{kind}-{qi}", "kind": kind, "query": qi, "name": name,
                                        "items": items[:20]})
        fused = len(lists) > 1
        if fused:
            order = sorted(contrib, key=lambda c: -sum(x["rrf"] for x in contrib[c]))
            score = {c: sum(x["rrf"] for x in contrib[c]) for c in order}
        else:
            order = [row[0] for row in lists[0][2]] if lists else []
            score = {c: contrib[c][0]["score"] for c in order}
        hits = []
        for i, cid in enumerate(order, 1):
            r = rows_by_id[cid]
            kind = "summary" if cid < 0 else "chunk"
            dense = next((x["score"] for x in contrib[cid] if x["list"] == "vector"), None)
            h = Hit(cid, r[1], r[2], r[3], r[4] or "", r[5], score[cid], i, r[6], kind,
                    tuple(sorted({x["list"] for x in contrib[cid]})), r[7])
            h.dense_score = dense
            h.doc_id, h.ord = r[10], r[11]
            hits.append(h)
        self.board["fused"] = {"used": fused, "k": cfg.rrf_k, "items": [
            {"chunk_id": h.chunk_id, "rank": h.rank, "score": round(h.score, 5), "doc": h.doc_slug, "title": h.doc_title,
             "heading": h.heading, "kind": h.kind,
             "parts": [{"list": x["list"], "query": x["query"], "rank": x["rank"], "rrf": round(x["rrf"], 5)}
                       for x in contrib[h.chunk_id]]} for h in hits[:20]]}
        return hits

    def full_rank(self, chunk_ids: list[int], cfg: RunConfig, docs: list[str] | None = None) -> dict:
        """Dense rank (1 = best) of given chunks among the chunks in scope the persona may read, for the
        last question. Shows where a chunk that missed the top-k actually landed."""
        if not chunk_ids or self.qvec is None:
            return {}
        scope = docs if docs else corpus_docs(self.conn, cfg.corpus, cfg.planted)
        out = {}
        with as_persona(self.conn, self.persona):
            for cid in chunk_ids:
                r = self.conn.execute(
                    """SELECT count(*) + 1, (SELECT count(*) FROM chunks WHERE id = %s)
                       FROM chunks c JOIN documents d ON d.id = c.doc_id
                       WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s))
                         AND (c.embedding <=> %s) < (SELECT embedding <=> %s FROM chunks WHERE id = %s)""",
                    [cid, cfg.index_key, scope, scope, self.qvec, self.qvec, cid]).fetchone()
                if r[1]:
                    out[cid] = r[0]
        return out

    def _vectors(self, ids: list[int]) -> dict[int, np.ndarray]:
        pos = [i for i in ids if i > 0]
        rows = self.conn.execute("SELECT id, embedding FROM chunks WHERE id = ANY(%s)", (pos,)).fetchall() if pos else []
        rows += self.conn.execute("SELECT -id, embedding FROM summaries WHERE id = ANY(%s)",
                                  ([-i for i in ids if i < 0],)).fetchall()
        return {r[0]: np.asarray(r[1].to_numpy() if hasattr(r[1], "to_numpy") else r[1], dtype=float) for r in rows}

    def _mmr(self, hits: list[Hit], cfg: RunConfig, k: int) -> list[Hit]:
        """Greedy MMR: next = argmax lambda * sim(q, d) - (1 - lambda) * max sim(d, already picked)."""
        cand = hits[:max(30, k * 4)]
        vec = self._vectors([h.chunk_id for h in cand])
        q = self.qvec / (np.linalg.norm(self.qvec) + 1e-9)
        nv = {c: v / (np.linalg.norm(v) + 1e-9) for c, v in vec.items()}
        lam, picked, rest, steps = cfg.mmr, [], [h for h in cand if h.chunk_id in nv], []
        while rest and len(picked) < k:
            def mmr_score(h):
                red = max((float(nv[h.chunk_id] @ nv[p.chunk_id]) for p in picked), default=0.0)
                return lam * float(nv[h.chunk_id] @ q) - (1 - lam) * red, red
            best = max(rest, key=lambda h: mmr_score(h)[0])
            s, red = mmr_score(best)
            steps.append({"chunk_id": best.chunk_id, "was_rank": best.rank, "mmr": round(s, 4),
                          "redundancy": round(red, 4)})
            picked.append(best)
            rest.remove(best)
        self.board["mmr"] = {"lambda": lam, "steps": steps}
        for i, h in enumerate(picked, 1):
            h.rank = i
        return picked


# ---------------------------------------------------------------- rerank


class Reranker:
    """Reads the question and each candidate together and re-orders them: a cross-encoder (bge),
    late interaction (ColBERT MaxSim over token vectors), or Claude scoring the list."""
    STAGE = "rerank"
    OPTIONS = (
        Option("reranker", "Reranker", "Re-order the candidates by reading question and passage together",
               choices=(("none", "None"), ("bge", "Cross-encoder (bge-reranker-v2-m3)"),
                        ("colbert", "Late interaction (ColBERTv2)"), ("claude", "Claude Haiku as reranker"))),
        Option("rerank_candidates", "Candidates to rerank", "How many retrieved passages the reranker reads",
               type="int", min=5, max=100, step=5),
    )

    def rerank(self, question: str, hits: list[Hit], cfg: RunConfig, board: dict, helper: Helper,
               on_event) -> list[Hit]:
        if cfg.reranker == "none" or not hits:
            return hits[:cfg.top_k]
        t = time.perf_counter()
        on_event("rerank", "start")
        cand = hits[:cfg.rerank_candidates]
        with stage_span("rerank", "RERANKER", question, **{"reranker.model_name": cfg.reranker,
                                                          "reranker.top_k": cfg.top_k}) as span:
            texts = [h.text[:4000] for h in cand]
            if cfg.reranker == "bge":
                scores = _models("/rerank", {"query": question, "documents": texts})["scores"]
            elif cfg.reranker == "colbert":
                scores = _models("/colbert", {"query": question, "documents": texts})["scores"]
            else:
                listing = "\n\n".join(f"[{i}] {h.doc_title} › {h.heading}\n{h.text[:1500]}" for i, h in enumerate(cand))
                j = helper.ask_json("rerank", "Score how well each passage answers the question, from 0 (useless) "
                                    "to 10 (answers it directly). Return a JSON object mapping every passage number "
                                    "to its score, e.g. {\"0\": 2, \"1\": 9, \"2\": 0}.",
                                    f"Question: {question}\n\nPassages:\n{listing}", 800) or {}
                if isinstance(j, list):  # tolerate a plain list of scores
                    j = {str(i): x for i, x in enumerate(j)}
                scores = []
                for i in range(len(cand)):
                    x = j.get(str(i), j.get(f"[{i}]", 0)) if isinstance(j, dict) else 0
                    scores.append(float(x) if isinstance(x, (int, float)) else 0.0)
            order = sorted(range(len(cand)), key=lambda i: -scores[i])
            out = []
            for new, i in enumerate(order, 1):
                h = cand[i]
                h.before_rerank = h.rank
                h.rerank_score = float(scores[i])
                h.rank = new
                out.append(h)
            board["reranked"] = {"model": cfg.reranker, "items": [
                {"chunk_id": h.chunk_id, "rank": h.rank, "was": h.before_rerank, "score": round(h.rerank_score, 4),
                 "doc": h.doc_slug, "title": h.doc_title, "heading": h.heading} for h in out[:20]]}
            set_output(span, board["reranked"]["items"][:cfg.top_k])
        ms = round((time.perf_counter() - t) * 1000)
        moved = sum(1 for h in out[:cfg.top_k] if h.before_rerank > cfg.top_k)
        on_event("rerank", "end", ms=ms, detail=f"{len(cand)} read, {moved} new in top {cfg.top_k}")
        board["rerank_ms"] = ms
        return out[:cfg.top_k]


# ---------------------------------------------------------------- build the context


class ContextBuilder:
    """Turns the final hits into what Claude reads: whole sections or neighbours (parent-child),
    only the matching sentences (compression), extra low-ranked passages (distractors), and the
    order they appear in (lost in the middle). Long-context mode sends whole documents instead."""
    STAGE = "assemble"
    OPTIONS = (
        Option("expand", "Expand context", "Send more than the matched chunk: its neighbours, or its whole "
               "section (parent-child retrieval)", choices=(("none", "Chunk only"), ("neighbors", "Chunk + neighbours"),
                                                            ("section", "Whole section (parent)"))),
        Option("compress", "Compress", "Keep only the sentences of each passage that match the question",
               choices=OFF_ON),
        Option("context_order", "Order", "Where the best passage sits in the prompt",
               choices=(("relevance", "Best first"), ("reversed", "Best last"), ("middle", "Best in the middle"))),
        Option("distractors", "Distractors", "Add this many low-ranked passages around the hits", type="int",
               min=0, max=40, step=1),
    )
    LONG_BUDGET_CHARS = 120_000   # about 30k tokens of whole documents
    SECTION_CAP = 6000

    def __init__(self, conn, embedder: OllamaEmbedder, retriever: Retriever):
        self.conn, self.embedder, self.r = conn, embedder, retriever

    def long_context(self, cfg: RunConfig, hits: list[Hit]) -> list[Hit]:
        """Whole documents, in the order of their best chunk, until the budget is spent."""
        seen, out, used = [], [], 0
        for h in hits:
            if h.kind != "chunk" or h.doc_slug in seen:
                continue
            seen.append(h.doc_slug)
            row = self.conn.execute("SELECT id, title, url, content FROM documents WHERE slug=%s", (h.doc_slug,)).fetchone()
            text = self._content(row[0], cfg) or row[3]
            if used + len(text) > self.LONG_BUDGET_CHARS and out:
                break
            used += len(text)
            out.append(Hit(h.chunk_id, h.doc_slug, row[1], row[2], "", text[:self.LONG_BUDGET_CHARS], h.score,
                           len(out) + 1, None, "document", h.found_by))
        self.r.board["long_context"] = {"documents": len(out), "chars": used}
        return out

    def _content(self, doc_id: int, cfg: RunConfig) -> str | None:
        r = self.conn.execute("SELECT content FROM doc_versions WHERE doc_id=%s AND parser=%s AND ocr=%s",
                              (doc_id, cfg.parser, cfg.ocr)).fetchone()
        return r[0] if r else None

    def build(self, question: str, cfg: RunConfig, hits: list[Hit], extra: list[Hit]) -> list[Hit]:
        board = self.r.board
        if cfg.expand != "none":
            for h in hits:
                if h.kind == "chunk":
                    self._expand(h, cfg)
            board["expand"] = {"mode": cfg.expand, "chars": [len(h.text) for h in hits]}
        if cfg.compress == "on":
            before = sum(len(h.text) for h in hits)
            for h in hits:
                self._compress(question, h)
            board["compress"] = {"chars_before": before, "chars_after": sum(len(h.text) for h in hits)}
        if cfg.distractors:
            d = [x for x in extra if x.chunk_id not in {h.chunk_id for h in hits}][-cfg.distractors:]
            for x in d:
                x.kind = "distractor"
            hits = hits + d
            board["distractors"] = len(d)
        if cfg.context_order == "reversed":
            hits = hits[::-1]
        elif cfg.context_order == "middle" and len(hits) > 2:
            best, rest = hits[0], hits[1:]
            mid = len(rest) // 2
            hits = rest[:mid] + [best] + rest[mid:]
        board["order"] = [{"chunk_id": h.chunk_id, "kind": h.kind, "rank": h.rank} for h in hits]
        return hits

    def _expand(self, h: Hit, cfg: RunConfig):
        if cfg.expand == "neighbors":
            rows = self.conn.execute("""SELECT ord, text, char_start, char_end FROM chunks
                                        WHERE index_key=%s AND doc_id=%s AND ord BETWEEN %s AND %s ORDER BY ord""",
                                     (cfg.index_key, h.doc_id, h.ord - 1, h.ord + 1)).fetchall()
            if rows:
                content = self._doc_text(h.doc_id, cfg)
                a, b = min(r[2] for r in rows), max(r[3] for r in rows)
                h.text = content[a:b].strip() if content else "\n\n".join(r[1] for r in rows)
        else:
            from .stages import HeadingAwareChunker
            content = self._doc_text(h.doc_id, cfg)
            pos = self.conn.execute("SELECT char_start FROM chunks WHERE id=%s", (h.chunk_id,)).fetchone()
            if not content or not pos:
                return
            for a, b, path in HeadingAwareChunker(10 ** 9, 0)._sections(content):
                if a <= pos[0] < b:
                    h.text = content[a:min(b, a + self.SECTION_CAP)].strip()
                    break

    def _doc_text(self, doc_id: int, cfg: RunConfig) -> str | None:
        return self._content(doc_id, cfg) or (self.conn.execute(
            "SELECT content FROM documents WHERE id=%s", (doc_id,)).fetchone() or [None])[0]

    def _compress(self, question: str, h: Hit):
        sents = [h.text[a:b].strip() for a, b in _spans(h.text, 0, len(h.text), _SENT)]
        if len(sents) <= 2:
            return
        v = np.array(self.embedder.embed([self.embedder.doc_prefix() + s[:1000] for s in sents]))
        q = self.r.qvec
        sim = (v @ q) / (np.linalg.norm(v, axis=1) * np.linalg.norm(q) + 1e-9)
        cut = max(sim.max() * 0.85, np.percentile(sim, 60))
        keep = [s for s, x in zip(sents, sim) if x >= cut]
        h.text = " … ".join(keep)


