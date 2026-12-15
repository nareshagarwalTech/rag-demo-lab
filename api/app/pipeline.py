"""The two pipelines: ingestion (offline) and query (per question). Each wraps its
stages in one root span, so Phoenix shows the whole run as a single trace.

Several indexes coexist, one per chunking + embedding config (RunConfig.index_key).
ensure_index() builds only what is missing, so the first use of a config pays for the
build and every later question reuses it."""
from __future__ import annotations

import json
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import Callable

import httpx
import numpy as np

from . import access, golden, quality
from .access import Persona
from .config import DEFAULT_CONFIG, SETTINGS, RunConfig
from .stages import (AccessFilter, Answer, ClaudeGenerator, Document, DocumentBlockAssembler, MarkdownParser,
                     NoIdentity, OllamaEmbedder, VectorRetriever, make_chunker)
from .store import connect, init_schema, upsert_document
from .tracing import current_trace_id, flush, set_output, stage_span

_build_lock = threading.Lock()


ACME_DIR = Path(SETTINGS.corpus_dir).parent / "acme"  # planted, access-labelled Acme documents


def setup() -> None:
    """Create tables, load the handbook and the Acme documents, and apply the access labels."""
    conn = connect()
    init_schema(conn)
    parser = MarkdownParser()
    for f in sorted(Path(SETTINGS.corpus_dir).glob("*.md")):
        doc = parser.parse(f)
        upsert_document(conn, doc.slug, doc.title, doc.url, doc.content, "handbook", "md")
    for f in sorted(ACME_DIR.glob("*.md")):
        doc = parser.parse_text(f.stem, f.read_text(encoding="utf-8"), "")
        upsert_document(conn, doc.slug, doc.title, "", doc.content, "acme", "md")
    access.apply_labels(conn)
    golden.seed_builtin(conn)


@lru_cache(maxsize=1)
def _phoenix_project_id() -> str | None:
    try:
        r = httpx.get(f"{SETTINGS.phoenix_endpoint}/v1/projects", timeout=5)
        return next(p["id"] for p in r.json()["data"] if p["name"] == SETTINGS.phoenix_project)
    except Exception:
        return None


def phoenix_trace_url(trace_id: str | None) -> str | None:
    pid = _phoenix_project_id()
    if not (pid and trace_id):
        return SETTINGS.phoenix_public_url
    return f"{SETTINGS.phoenix_public_url}/projects/{pid}/traces/{trace_id}"


def index_status(conn, cfg: RunConfig, docs: list[str] | None = None) -> dict:
    """How much of this config's index exists, for all documents or only `docs`."""
    scope, params = ("WHERE slug = ANY(%s)", [docs]) if docs else ("", [])
    n = conn.execute(f"SELECT count(*) FROM documents {scope}", params).fetchone()[0]
    done, chunks = conn.execute(
        f"""SELECT count(DISTINCT c.doc_id), count(*) FROM chunks c JOIN documents d ON d.id = c.doc_id
            WHERE c.index_key=%s {scope.replace('WHERE', 'AND').replace('slug', 'd.slug')}""",
        [cfg.index_key, *params]).fetchone()
    return {"key": cfg.index_key, "documents": n, "indexed_documents": done, "chunks": chunks,
            "ready": n > 0 and done == n}


def ensure_index(cfg: RunConfig, progress: Callable[[dict], None] | None = None,
                 docs: list[str] | None = None) -> dict:
    """Chunk, embed and store every document (or every one of `docs`) this config's index lacks."""
    progress = progress or (lambda _: None)
    make_chunker(cfg)  # fail fast on an unknown chunker
    with _build_lock:  # one build at a time: Ollama embeds serially anyway
        conn = connect()
        conn.execute("""INSERT INTO indexes (key, config) VALUES (%s, %s)
                        ON CONFLICT (key) DO NOTHING""", (cfg.index_key, json.dumps(cfg.as_dict())))
        todo = conn.execute(
            """SELECT d.id, d.slug, d.title, d.url, d.content, d.tenant, d.access_groups FROM documents d
               WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_id = d.id AND c.index_key = %s)
                 AND (%s::jsonb IS NULL OR %s::jsonb ? d.slug)
               ORDER BY d.id""", (cfg.index_key, json.dumps(docs) if docs else None,
                                   json.dumps(docs) if docs else None)).fetchall()
        if not todo:
            return {**index_status(conn, cfg, docs), "built_now": 0, "seconds": 0}
        embedder, chunker = OllamaEmbedder(cfg.embed_model), make_chunker(cfg)
        t0, total = time.perf_counter(), 0
        with stage_span("ingest", "CHAIN", cfg.index_key, **{"lab.config": cfg.as_dict(),
                                                            "lab.documents": len(todo)}) as root:
            for i, (doc_id, slug, title, url, content, tenant, groups) in enumerate(todo):
                doc = Document(slug, title, url, content)
                progress({"step": "chunk", "doc": slug, "done": i, "total": len(todo)})
                with stage_span("chunk", "CHAIN", slug, **{"lab.chunker": cfg.chunker}) as span:
                    chunks = chunker.chunk(doc)
                    set_output(span, {"chunks": len(chunks), "sizes": [len(c.text) for c in chunks],
                                      "headings": [c.heading for c in chunks]})
                progress({"step": "embed", "doc": slug, "done": i, "total": len(todo),
                          "chunks": len(chunks)})
                with stage_span("embed", "EMBEDDING", slug,
                                **{"embedding.model_name": cfg.embed_model}) as span:
                    vecs = []
                    for j in range(0, len(chunks), 32):
                        vecs += embedder.embed([c.text for c in chunks[j:j + 32]])
                    set_output(span, {"vectors": len(vecs), "dim": len(vecs[0]) if vecs else 0})
                with stage_span("index", "CHAIN", slug) as span:
                    with conn.cursor() as cur:
                        cur.executemany(
                            """INSERT INTO chunks (index_key, doc_id, ord, heading, text,
                                                   char_start, char_end, embedding, tenant, access_groups)
                               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                            [(cfg.index_key, doc_id, c.ord, c.heading, c.text, c.char_start,
                              c.char_end, np.array(v), tenant, groups) for c, v in zip(chunks, vecs)])
                    set_output(span, {"doc_id": doc_id, "rows": len(chunks)})
                total += len(chunks)
            summary = {"built_now": len(todo), "chunks_added": total,
                       "seconds": round(time.perf_counter() - t0, 1), "trace_id": current_trace_id()}
            set_output(root, summary)
        conn.execute("UPDATE indexes SET built_at = now() WHERE key = %s", (cfg.index_key,))
        flush()
        progress({"step": "done", "done": len(todo), "total": len(todo)})
        return {**index_status(conn, cfg, docs), **summary}


class IndexNotReady(Exception):
    pass


def is_refusal(text: str) -> bool:
    t = text.lower()
    return "i don't know based on the" in t or "i do not know based on the" in t


NO_PASSAGES = "I don't know based on the documents I was given: none of the documents you can read covers this."


def _blocked(question: str, p: Persona, cfg: RunConfig, trace_id: str, ms: int, conn) -> dict:
    """The result of a request refused at the access stage: no search ran, no model was called."""
    entry = access.audit(conn, p, question, "blocked", cfg.index_key, trace_id=trace_id)
    return {"question": question, "blocked": True, "refused": True,
            "answer": "Request refused before any search ran: it carries no identity (no tenant and no groups).",
            "citations": [], "retrieved": [], "model": None,
            "usage": {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0}, "timings": {"total_ms": ms},
            "trace_id": trace_id, "phoenix_url": phoenix_trace_url(trace_id), "config": cfg.as_dict(),
            "index_key": cfg.index_key, "docs": None, "golden": None, "gold": None,
            "quality": {"kpis": {}, "scored": False}, "persona": p.as_dict(),
            "access": {"persona": p.as_dict(), "blocked": True, "audit": entry,
                       "enforcement": "refused at the access stage, before retrieval"}}


def ask(question: str, cfg: RunConfig = DEFAULT_CONFIG, docs: list[str] | None = None,
        golden_id: str | None = None, save: bool = True, gs: dict | None = None,
        golden_set_id: int | None = None, score: bool = False, judge_model: str | None = None,
        client=None, persona: Persona | None = None, on_event: Callable | None = None) -> dict:
    """Answer one question as one persona (default: the default persona, an employee).
    `gs` (or `golden_set_id`, default the built-in set) is the golden set used to mark the
    expected passage when the question is one of its questions. `on_event(stage, status, **info)`
    is called as each stage starts and ends, for the live pipeline strip."""
    emit = on_event or (lambda *a, **k: None)
    p = persona or access.get_persona(None)
    conn = connect()
    if not index_status(conn, cfg, docs)["ready"]:
        raise IndexNotReady(cfg.index_key)
    gs = gs or golden.get(conn, golden_set_id)
    g = golden.find(gs, golden_id) or golden.match(gs, question)
    retriever = VectorRetriever(conn, OllamaEmbedder(cfg.embed_model), p, emit)
    assembler, generator = DocumentBlockAssembler(), ClaudeGenerator()
    timings = {}
    t_all = time.perf_counter()
    with stage_span("rag_query", "CHAIN", question, **{"lab.config": cfg.as_dict(),
                                                      "lab.persona": p.id}) as root:
        trace_id = current_trace_id()
        emit("access", "start")
        t = time.perf_counter()
        try:
            AccessFilter().check(question, p)
        except NoIdentity:
            ms = round((time.perf_counter() - t) * 1000)
            emit("access", "blocked", ms=ms, detail="no identity: refused")
            set_output(root, "blocked: no identity")
            flush()
            return _blocked(question, p, cfg, trace_id, ms, conn)
        timings["access_ms"] = round((time.perf_counter() - t) * 1000)
        emit("access", "end", ms=timings["access_ms"], detail=f"{p.tenant} · {', '.join(p.groups)}")
        hits = retriever.retrieve(question, cfg, docs)
        timings.update(retriever.timings)
        t = time.perf_counter()
        emit("assemble", "start")
        content = assembler.assemble(question, hits)
        timings["assemble_ms"] = round((time.perf_counter() - t) * 1000)
        emit("assemble", "end", ms=timings["assemble_ms"], detail=f"{len(hits)} document blocks")
        t = time.perf_counter()
        emit("generate", "start")
        if hits:
            answer = generator.generate(content, hits, cfg)
            detail = f"{answer.usage['output_tokens']} tokens out, {len(answer.citations)} cited"
        else:  # nothing this persona may read matched: there is nothing to send to the model
            answer = Answer(NO_PASSAGES, [], {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0},
                            cfg.model, "no_passages")
            detail = "skipped: no passages to answer from"
        timings["generate_ms"] = round((time.perf_counter() - t) * 1000)
        emit("generate", "end", ms=timings["generate_ms"], detail=detail)
        set_output(root, answer.text)
    timings["total_ms"] = round((time.perf_counter() - t_all) * 1000)
    flush()

    gold = None
    if g and g["answerable"] and g["evidence"]:
        ids = golden.evidence_chunks(conn, g, cfg.index_key, docs)
        ranks = retriever.full_rank(ids, cfg, docs)
        in_top = [h.rank for h in hits if h.chunk_id in ids]
        gold = {"id": g["id"], "chunk_ids": ids, "ranks": ranks,
                "best_rank": min(ranks.values()) if ranks else None,
                "in_top_k": bool(in_top), "first_rank_in_top_k": min(in_top) if in_top else None}
    elif g and not g["answerable"]:
        gold = {"id": g["id"], "unanswerable": True}
    elif g:
        gold = {"id": g["id"], "no_evidence": True}

    gold_ids = gold.get("chunk_ids", []) if gold else []
    retrieved = [{"rank": h.rank, "chunk_id": h.chunk_id, "doc": h.doc_slug, "title": h.doc_title,
                  "heading": h.heading, "url": h.url, "score": round(h.score, 4), "text": h.text,
                  "gold": h.chunk_id in gold_ids,
                  "cited": any(c["chunk_id"] == h.chunk_id for c in answer.citations)} for h in hits]
    # Quality scorecard: free KPIs always; the graded ones (one Claude call) when score=True.
    qual = {"kpis": quality.free_kpis(answer.text, retrieved, answer.citations), "scored": False}
    if score and hits:
        emit("evaluate", "start")
        with stage_span("evaluate", "EVALUATOR", question,
                        **{"lab.judge_model": judge_model or SETTINGS.judge_model}) as span:
            qual = {**quality.scorecard(question, answer.text, retrieved, answer.citations, gold, cfg.top_k,
                                        expected=g and g["expected_answer"] or None,
                                        answerable=g["answerable"] if g else None,
                                        model=judge_model, client=client), "scored": True}
            for k, v in qual["kpis"].items():
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    span.set_attribute(f"lab.kpi.{k}", v)
            set_output(span, {"kpis": qual["kpis"], "diagnosis": [x["text"] for x in qual["diagnosis"]]})
        flush()
        rel = {x["n"]: x["relevance"] for x in qual["passages"]}
        for r in retrieved:
            r["relevance"] = rel.get(r["rank"])
        emit("evaluate", "end", detail="scorecard ready")

    # Access view: what this persona could not see, and the audit entry.
    used = [h.chunk_id for h in hits]
    acc = access.access_report(conn, p, cfg.index_key, retriever.qvec, cfg.top_k, used, docs)
    acc["audit"] = access.audit(conn, p, question, "answered" if hits else "no_passages", cfg.index_key,
                                used, acc["filtered_out_of_top_k"], trace_id)
    if save:
        conn.execute(
            """INSERT INTO runs (question, config, answer, citations, retrieved, usage, timings, trace_id)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
            (question, json.dumps(cfg.as_dict()), answer.text, json.dumps(answer.citations),
             json.dumps([{k: v for k, v in r.items() if k != "text"} for r in retrieved]),
             json.dumps(answer.usage), json.dumps(timings), trace_id))
    return {
        "question": question,
        "answer": answer.text,
        "refused": is_refusal(answer.text),
        "citations": answer.citations,
        "retrieved": retrieved,
        "model": answer.model,
        "usage": answer.usage,
        "timings": timings,
        "trace_id": trace_id,
        "phoenix_url": phoenix_trace_url(trace_id),
        "config": cfg.as_dict(),
        "index_key": cfg.index_key,
        "docs": docs,
        "golden": g and {"id": g["id"], "tags": g["tags"], "expected_answer": g["expected_answer"]},
        "gold": gold,
        "quality": qual,
        "blocked": False,
        "persona": p.as_dict(),
        "access": acc,
    }
