"""The pipeline as the UI sees it: every stage, in order, with the settings its class declares.
The options drawer is built from stage_schemas(); the API checks configs with check_config()."""
from __future__ import annotations

from .config import RunConfig
from .retrieval import ContextBuilder, QueryTransformer, Reranker, Retriever
from .generation import Generator, PromptBuilder
from .guards import OutputGuard, PassageGuard, RequestGuard
from .patterns import AdaptiveRouter, AgentLoop, CragGrader, PageImages, SelfChecker, SqlTool
from .scale import ModelRouter, QueryEmbedCache
from .stages import (AccessFilter, Chunker, MarkdownParser, OllamaEmbedder,
                     Option)

PIPELINE = (
    # (stage, class, title, runs in, what it does)
    ("parse", MarkdownParser, "Parse", "ingest", "Markdown as is; PDFs through Docling or the plain text layer"),
    ("chunk", Chunker, "Chunk", "ingest", "Cut each document into pieces"),
    ("embed", OllamaEmbedder, "Embed", "ingest", "One vector per chunk (Ollama, local)"),
    ("index", None, "Index", "ingest", "Postgres: pgvector for vectors, full-text for keywords; each chunk keeps "
                                      "its access labels"),
    ("access", AccessFilter, "Access", "query", "The persona's tenant and groups; no identity is refused here"),
    ("request", RequestGuard, "Request guards", "query", "Size limits, then the answer cache (shared or scoped "
                                                        "by tenant and groups)"),
    ("route", AdaptiveRouter, "Route", "query", "Adaptive RAG: no retrieval, one search, or decomposition"),
    ("sql", SqlTool, "SQL tool", "query", "Claude writes one SELECT; Postgres runs it as the persona"),
    ("transform", QueryTransformer, "Transform question", "query", "Condense, rewrite, expand or route the question"),
    ("embed_query", QueryEmbedCache, "Embed question", "query", "The question as a vector, same model as the index; "
                                                                "from the embedding cache when it was embedded before"),
    ("retrieve", Retriever, "Retrieve", "query", "Candidates by vector, keyword or SPLADE, fused; only among chunks "
                                                 "the persona may read"),
    ("agent", AgentLoop, "Agent", "query", "Plan, search, read, search again, up to a step limit"),
    ("rerank", Reranker, "Rerank", "query", "Re-order candidates by reading question and passage together"),
    ("grade", CragGrader, "Grade passages", "query", "Corrective RAG: grade each passage; rewrite or search the web "
                                                     "when none is relevant"),
    ("assemble", ContextBuilder, "Assemble", "query", "Pick, expand, compress and order the passages"),
    ("guard", PassageGuard, "Guard passages", "query", "Drop passages that carry instructions; mask names, emails "
                                                       "and phone numbers; planted attack pages"),
    ("route_model", ModelRouter, "Route model", "query", "Model routing: Claude Haiku labels the question easy or "
                                                         "hard; easy ones go to Claude Haiku"),
    ("prompt", PromptBuilder, "Prompt", "query", "Template, token budget and refusal threshold: the exact request "
                                                 "the model reads (see the Prompt X-ray)"),
    ("vision", PageImages, "Page images", "query", "Send the retrieved document's page images with the text"),
    ("generate", Generator, "Generate + cite", "query", "The model answers, cites its sources, as text or JSON"),
    ("self_check", SelfChecker, "Self-check", "query", "Check each sentence against the passages; revise what isn't "
                                                       "supported"),
    ("check", OutputGuard, "Check output", "query", "Strip unsafe links and markup; block a leaked canary"),
)


def stage_options() -> list[Option]:
    seen, out = set(), []
    for _s, cls, *_rest in PIPELINE:
        for o in getattr(cls, "OPTIONS", ()) if cls else ():
            if o.key not in seen:
                seen.add(o.key)
                out.append(o)
    return out


def stage_schemas(dynamic: dict) -> list[dict]:
    """Every stage with the settings it declares, for the options drawer."""
    out, seen = [], set()
    for stage, cls, title, runs_in, about in PIPELINE:
        opts = [o for o in (getattr(cls, "OPTIONS", ()) if cls else ()) if o.key not in seen]
        seen.update(o.key for o in opts)
        out.append({"stage": stage, "title": title, "runs_in": runs_in, "about": about,
                    "class": cls.__name__ if cls else None, "options": [o.schema(dynamic) for o in opts]})
    return out


def check_config(cfg: RunConfig, dynamic: dict) -> list[str]:
    """Problems with a config, judged by the settings each stage declares."""
    return [e for o in stage_options() if (e := o.check(getattr(cfg, o.key), dynamic))]
