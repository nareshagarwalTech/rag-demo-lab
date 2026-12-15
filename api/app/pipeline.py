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

from . import golden
from .config import DEFAULT_CONFIG, SETTINGS, RunConfig
from .stages import (ClaudeGenerator, Document, DocumentBlockAssembler, MarkdownParser,
                     OllamaEmbedder, VectorRetriever, make_chunker)
from .store import connect, init_schema, upsert_document
from .tracing import current_trace_id, flush, set_output, stage_span

_build_lock = threading.Lock()


def setup() -> None:
    """Create tables and load the handbook corpus into the documents table."""
    conn = connect()
    init_schema(conn)
    parser = MarkdownParser()
    for f in sorted(Path(SETTINGS.corpus_dir).glob("*.md")):
        doc = parser.parse(f)
        upsert_document(conn, doc.slug, doc.title, doc.url, doc.content, "handbook", "md")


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


def index_status(conn, cfg: RunConfig) -> dict:
    docs = conn.execute("SELECT count(*) FROM documents").fetchone()[0]
    done, chunks = conn.execute(
        "SELECT count(DISTINCT doc_id), count(*) FROM chunks WHERE index_key=%s",
        (cfg.index_key,)).fetchone()
    return {"key": cfg.index_key, "documents": docs, "indexed_documents": done, "chunks": chunks,
            "ready": docs > 0 and done == docs}


def ensure_index(cfg: RunConfig, progress: Callable[[dict], None] | None = None) -> dict:
    """Chunk, embed and store every document that this config's index lacks."""
    progress = progress or (lambda _: None)
    make_chunker(cfg)  # fail fast on an unknown chunker
    with _build_lock:  # one build at a time: Ollama embeds serially anyway
        conn = connect()
        conn.execute("""INSERT INTO indexes (key, config) VALUES (%s, %s)
                        ON CONFLICT (key) DO NOTHING""", (cfg.index_key, json.dumps(cfg.as_dict())))
        todo = conn.execute(
            """SELECT d.id, d.slug, d.title, d.url, d.content FROM documents d
               WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_id = d.id AND c.index_key = %s)
               ORDER BY d.id""", (cfg.index_key,)).fetchall()
        if not todo:
            return {**index_status(conn, cfg), "built_now": 0, "seconds": 0}
        embedder, chunker = OllamaEmbedder(cfg.embed_model), make_chunker(cfg)
        t0, total = time.perf_counter(), 0
        with stage_span("ingest", "CHAIN", cfg.index_key, **{"lab.config": cfg.as_dict(),
                                                            "lab.documents": len(todo)}) as root:
            for i, (doc_id, slug, title, url, content) in enumerate(todo):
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
                                                   char_start, char_end, embedding)
                               VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                            [(cfg.index_key, doc_id, c.ord, c.heading, c.text, c.char_start,
                              c.char_end, np.array(v)) for c, v in zip(chunks, vecs)])
                    set_output(span, {"doc_id": doc_id, "rows": len(chunks)})
                total += len(chunks)
            summary = {"built_now": len(todo), "chunks_added": total,
                       "seconds": round(time.perf_counter() - t0, 1), "trace_id": current_trace_id()}
            set_output(root, summary)
        conn.execute("UPDATE indexes SET built_at = now() WHERE key = %s", (cfg.index_key,))
        flush()
        progress({"step": "done", "done": len(todo), "total": len(todo)})
        return {**index_status(conn, cfg), **summary}


class IndexNotReady(Exception):
    pass


def ask(question: str, cfg: RunConfig = DEFAULT_CONFIG, docs: list[str] | None = None,
        golden_id: str | None = None, save: bool = True) -> dict:
    conn = connect()
    if not index_status(conn, cfg)["ready"]:
        raise IndexNotReady(cfg.index_key)
    g = golden.by_id(golden_id) or golden.match(question)
    retriever = VectorRetriever(conn, OllamaEmbedder(cfg.embed_model))
    assembler, generator = DocumentBlockAssembler(), ClaudeGenerator()
    timings = {}
    t_all = time.perf_counter()
    with stage_span("rag_query", "CHAIN", question, **{"lab.config": cfg.as_dict()}) as root:
        trace_id = current_trace_id()
        hits = retriever.retrieve(question, cfg, docs)
        timings.update(retriever.timings)
        t = time.perf_counter()
        content = assembler.assemble(question, hits)
        timings["assemble_ms"] = round((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        answer = generator.generate(content, hits, cfg)
        timings["generate_ms"] = round((time.perf_counter() - t) * 1000)
        set_output(root, answer.text)
    timings["total_ms"] = round((time.perf_counter() - t_all) * 1000)
    flush()

    gold = None
    if g and g["evidence"]:
        ids = golden.evidence_chunks(conn, g, cfg.index_key)
        ranks = retriever.full_rank(ids, cfg, docs)
        in_top = [h.rank for h in hits if h.chunk_id in ids]
        gold = {"id": g["id"], "chunk_ids": ids, "ranks": ranks,
                "best_rank": min(ranks.values()) if ranks else None,
                "in_top_k": bool(in_top), "first_rank_in_top_k": min(in_top) if in_top else None}
    elif g:
        gold = {"id": g["id"], "unanswerable": True}

    gold_ids = gold.get("chunk_ids", []) if gold else []
    retrieved = [{"rank": h.rank, "chunk_id": h.chunk_id, "doc": h.doc_slug, "title": h.doc_title,
                  "heading": h.heading, "url": h.url, "score": round(h.score, 4), "text": h.text,
                  "gold": h.chunk_id in gold_ids,
                  "cited": any(c["chunk_id"] == h.chunk_id for c in answer.citations)} for h in hits]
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
        "refused": "i don't know based on the handbook" in answer.text.lower(),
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
    }
