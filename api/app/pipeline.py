"""The two pipelines: ingestion (offline) and query (per question). Each wraps its
stages in one root span, so Phoenix shows the whole run as a single trace."""
from __future__ import annotations

import json
import time
from pathlib import Path

import numpy as np

from .config import DEFAULT_CONFIG, SETTINGS, RunConfig
from .stages import (ClaudeGenerator, DocumentBlockAssembler, MarkdownParser,
                     OllamaEmbedder, VectorRetriever, make_chunker)
from .store import connect, init_schema, reset_corpus
from .tracing import current_trace_id, flush, set_output, stage_span


def ingest(cfg: RunConfig = DEFAULT_CONFIG, corpus_dir: str | None = None) -> dict:
    corpus = Path(corpus_dir or SETTINGS.corpus_dir)
    files = sorted(corpus.glob("*.md"))
    conn = connect()
    init_schema(conn, cfg.embed_dim)
    embedder = OllamaEmbedder(cfg.embed_model)
    chunker = make_chunker(cfg)
    parser = MarkdownParser()
    cfg_tag = f"{cfg.chunker}-{cfg.chunk_chars}-{cfg.chunk_overlap}|{cfg.embed_model}"
    t0 = time.perf_counter()
    with stage_span("ingest", "CHAIN", str(corpus), **{"lab.config": cfg.as_dict()}) as root:
        reset_corpus(conn)
        total_chunks = 0
        for f in files:
            with stage_span("parse", "CHAIN", f.name) as span:
                doc = parser.parse(f)
                set_output(span, {"title": doc.title, "chars": len(doc.content), "url": doc.url})
            with stage_span("chunk", "CHAIN", doc.slug, **{"lab.chunker": cfg.chunker}) as span:
                chunks = chunker.chunk(doc)
                set_output(span, {"chunks": len(chunks), "sizes": [len(c.text) for c in chunks],
                                  "headings": [c.heading for c in chunks]})
            with stage_span("embed", "EMBEDDING", doc.slug,
                            **{"embedding.model_name": cfg.embed_model}) as span:
                vecs = []
                for i in range(0, len(chunks), 32):
                    vecs += embedder.embed([c.text for c in chunks[i:i + 32]])
                set_output(span, {"vectors": len(vecs), "dim": len(vecs[0]) if vecs else 0})
            with stage_span("index", "CHAIN", doc.slug) as span:
                doc_id = conn.execute(
                    "INSERT INTO documents (slug, title, url, content) VALUES (%s,%s,%s,%s) RETURNING id",
                    (doc.slug, doc.title, doc.url, doc.content)).fetchone()[0]
                with conn.cursor() as cur:
                    cur.executemany(
                        """INSERT INTO chunks (doc_id, ord, heading, text, char_start, char_end, embedding, config)
                           VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                        [(doc_id, c.ord, c.heading, c.text, c.char_start, c.char_end,
                          np.array(v), cfg_tag) for c, v in zip(chunks, vecs)])
                set_output(span, {"doc_id": doc_id, "rows": len(chunks)})
            total_chunks += len(chunks)
        summary = {"documents": len(files), "chunks": total_chunks,
                   "seconds": round(time.perf_counter() - t0, 1), "config": cfg_tag,
                   "trace_id": current_trace_id()}
        set_output(root, summary)
    flush()
    return summary


def ask(question: str, cfg: RunConfig = DEFAULT_CONFIG) -> dict:
    conn = connect()
    retriever = VectorRetriever(conn, OllamaEmbedder(cfg.embed_model))
    assembler, generator = DocumentBlockAssembler(), ClaudeGenerator()
    timings = {}
    with stage_span("rag_query", "CHAIN", question, **{"lab.config": cfg.as_dict()}) as root:
        trace_id = current_trace_id()
        t = time.perf_counter()
        hits = retriever.retrieve(question, cfg)
        timings["retrieve_ms"] = round((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        content = assembler.assemble(question, hits)
        timings["assemble_ms"] = round((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        answer = generator.generate(content, hits, cfg)
        timings["generate_ms"] = round((time.perf_counter() - t) * 1000)
        set_output(root, answer.text)
    flush()
    retrieved = [{"rank": h.rank, "chunk_id": h.chunk_id, "doc": h.doc_slug, "heading": h.heading,
                  "score": round(h.score, 4)} for h in hits]
    conn.execute(
        """INSERT INTO runs (question, config, answer, citations, retrieved, usage, timings, trace_id)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
        (question, json.dumps(cfg.as_dict()), answer.text, json.dumps(answer.citations),
         json.dumps(retrieved), json.dumps(answer.usage), json.dumps(timings), trace_id))
    return {
        "question": question,
        "answer": answer.text,
        "citations": answer.citations,
        "retrieved": retrieved,
        "model": answer.model,
        "usage": answer.usage,
        "timings": timings,
        "trace_id": trace_id,
        "phoenix_url": f"{SETTINGS.phoenix_public_url}/projects  (project: {SETTINGS.phoenix_project}, trace {trace_id})",
        "config": cfg.as_dict(),
    }
