"""Run config. A run is a config (which variant of each stage) plus a question.
Each stage reads its variant from here; adding a variant is a new value, not a new code path."""
import os
from dataclasses import dataclass, field, replace

# USD per million tokens (input, output), first-party API rates.
PRICES = {
    "claude-sonnet-5-5": (2.00, 10.00),
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-opus-5-5": (4.00, 20.00),
}
LOCAL_MODELS = ("local:qwen3:4b",)  # served by Ollama on this Mac: no per-token cost


def _env(name: str, default: str) -> str:
    return os.getenv(name, default) or default


@dataclass(frozen=True)
class RunConfig:
    # scope: which use case's documents a run searches
    corpus: str = "policy"      # policy (handbook + Acme + uploads) | ops | filings | all
    # parse (PDFs only)
    parser: str = "docling"     # docling | plain
    ocr: str = "off"            # off | on (Docling + RapidOCR, for scanned PDFs)
    clean: str = "off"          # off | on: strip repeated boilerplate lines, drop near-duplicate chunks
    # chunk
    chunker: str = _env("CHUNKER", "heading")  # heading | fixed | recursive | semantic
    chunk_chars: int = int(_env("CHUNK_CHARS", "1800"))
    chunk_overlap: int = int(_env("CHUNK_OVERLAP", "200"))
    contextual: str = "off"     # off | on: Claude writes a line of context for each chunk before embedding
    # embed
    embed_model: str = _env("EMBED_MODEL", "qwen3-embedding:0.6b")
    embed_dim: int = int(_env("EMBED_DIM", "1024"))
    embed_dims: int = 0         # 0 = all; else search on the first N dimensions (Matryoshka truncation)
    distance: str = "cosine"    # cosine | l2 | ip
    store: str = "pgvector"     # pgvector | memory (a NumPy array, the starter-store way)
    # query
    condense: str = "off"       # off | on: rewrite a follow-up into a standalone question
    query_transform: str = "none"  # none | rewrite | multi_query | hyde | decompose | step_back
    routing: str = "off"        # off | on: Claude picks the corpus for the question
    metadata_filter: str = "off"  # off | auto: Claude reads filters (region, year) from the question
    # retrieve
    context_mode: str = "rag"   # rag | none (no documents) | long (whole documents, long context)
    access_mode: str = "prefilter"  # prefilter (row-level security in the query) | postfilter | prompt (hide by instruction)
    retriever: str = "vector"   # vector | keyword | hybrid | splade | hybrid_splade
    rrf_k: int = 60
    representation: str = "chunks"  # chunks | chunks_summaries (RAPTOR-style document summaries too)
    top_k: int = int(_env("TOP_K", "5"))
    min_score: float = 0.0      # drop hits scoring below this (0 = keep all)
    mmr: float = 0.0            # 0 = off; else MMR lambda (1 = relevance only, lower = more diverse)
    reranker: str = "none"      # none | bge | colbert | claude
    rerank_candidates: int = 30
    # assemble
    expand: str = "none"        # none | neighbors | section (parent-child: send the whole section)
    compress: str = "off"       # off | on: keep only the sentences that match the question
    context_order: str = "relevance"  # relevance | reversed | middle (best chunk in the middle)
    distractors: int = 0        # extra low-ranked chunks added around the hits (lost in the middle)
    # generate
    model: str = _env("CLAUDE_MODEL", "claude-sonnet-5-5")
    effort: str = _env("CLAUDE_EFFORT", "low")
    citations: str = "native"   # native (citations API) | prompt ([n] markers) | check (verified after) | none
    temperature: float = -1.0   # -1 = model default. Current Claude models reject it; the local model takes it
    output_format: str = "text"  # text | json (structured output against a JSON schema)
    stream: str = "off"         # off | on: stream tokens as they are written (time to first token)
    # prompt (assemble)
    prompt_template: str = "strict"  # strict (only the passages) | xml (passages in XML tags) | loose (may use own knowledge)
    context_budget: int = 0     # tokens for the passages; 0 = no budget. Lowest-scoring passages are cut first
    refusal_threshold: float = 0.0  # refuse without calling the model when the best passage scores below this
    # guards (Phase 4)
    cache: str = "off"          # off | shared (one answer for everyone) | scoped (by tenant and groups)
    limits: str = "off"         # off | on: cap question length, top-k, candidates and context size
    planted: str = "off"        # off | on: include the planted attack pages in the policy corpus
    injection_scan: str = "off"  # off | on: flag and drop passages that carry instructions
    pii: str = "off"            # off | prompt (mask before the model call, by role) | ingest (mask when indexing)
    output_check: str = "off"   # off | on: strip links and markup, block a leaked canary
    # Phase 5: specialised and agentic patterns (stage 4 cards)
    adaptive: str = "off"       # off | on: pick no retrieval, one search or decomposition per question
    crag: str = "off"           # off | rewrite | web: grade the passages; on weak evidence rewrite or search the web
    self_check: str = "off"     # off | on: grade the draft's claims against the passages, revise unsupported ones
    agent: str = "off"          # off | on: a tool-using loop (plan, search, read, search again, answer)
    agent_steps: int = 4        # most tool calls the agent may make
    agent_tools: str = "search"  # search | search_read | search_read_sql
    sql_tool: str = "off"       # off | on: Claude writes SQL over the finance tables, run as the persona
    modality: str = "text"      # text | images: send the retrieved document's page images to the model
    # Phase 6: scale and FinOps (stage 8 cards)
    cache_match: str = "exact"  # exact | semantic (a close paraphrase of a cached question is a hit)
    semantic_threshold: float = 0.9  # cosine similarity a cached question must reach to count as a paraphrase
    embed_cache: str = "off"    # off | on: reuse the vector of a question already embedded
    prompt_cache: str = "off"   # off | on: mark the instructions and passages for Claude's prompt cache
    model_routing: str = "off"  # off | on: Claude Haiku answers easy questions, the chosen model hard ones
    parallel: str = "off"       # off | on: run the query embeddings and the search lists at the same time
    index_alias: str = "off"    # off | live: answer from the index the live alias points at (blue-green)

    def with_overrides(self, **kw) -> "RunConfig":
        return replace(self, **{k: v for k, v in kw.items() if v is not None})

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}

    # Settings that change what is stored. A setting at its default adds nothing to the key, so
    # indexes built before the setting existed keep their key.
    INDEX_EXTRAS = (("parser", "docling", "p"), ("ocr", "off", "ocr"), ("clean", "off", "clean"),
                    ("contextual", "off", "ctx"))

    @property
    def index_key(self) -> str:
        """The settings that change what is stored: parsing, chunking and embedding. Two configs that
        differ only in retrieval or generation settings share one index."""
        extra = "".join(f"|{tag}={getattr(self, k)}" for k, default, tag in self.INDEX_EXTRAS
                        if getattr(self, k) != default)
        if self.pii == "ingest":  # names, emails and phone numbers masked before the text is stored
            extra += "|pii"
        return f"{self.chunker}-{self.chunk_chars}-{self.chunk_overlap}|{self.embed_model}{extra}"


@dataclass(frozen=True)
class Settings:
    database_url: str = _env("DATABASE_URL", "postgresql://rag:rag@localhost:5433/rag")
    ollama_url: str = _env("OLLAMA_BASE_URL", "http://localhost:11434")
    phoenix_endpoint: str = _env("PHOENIX_COLLECTOR_ENDPOINT", "http://localhost:6006")
    phoenix_public_url: str = _env("PHOENIX_PUBLIC_URL", "http://localhost:6006")
    phoenix_project: str = _env("PHOENIX_PROJECT", "rag-demo-lab")
    corpus_dir: str = _env("CORPUS_DIR", "data/handbook")
    golden_file: str = _env("GOLDEN_FILE", "data/golden/policy_desk.jsonl")
    handbook_base_url: str = "https://handbook.gitlab.com/handbook/"
    parser_url: str = _env("PARSER_URL", "http://localhost:8001")
    # The grader for answer evaluation: a second Claude call per question.
    judge_model: str = _env("JUDGE_MODEL", "claude-opus-5-5")
    judge_effort: str = _env("JUDGE_EFFORT", "low")
    draft_model: str = _env("DRAFT_MODEL", "claude-sonnet-5-5")  # drafts golden sets
    # small, cheap calls inside the pipeline: query transforms, routing, contextual chunks, summaries
    helper_model: str = _env("HELPER_MODEL", "claude-haiku-5-5")
    models_url: str = _env("MODELS_URL", "http://localhost:8002")
    data_dir: str = _env("DATA_DIR", "/data")
    cors_origins: str = _env("CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000")


SETTINGS = Settings()
DEFAULT_CONFIG = RunConfig()


# Server-side refusal fallback (beta) exists for Opus 5.5 and Sonnet 5.5 (and Fable), not Haiku 5.5.
FALLBACK_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-")


def fallback_kwargs(model: str) -> dict:
    if model.startswith(FALLBACK_MODELS):
        return {"betas": ["server-side-fallback-2026-07-01"], "fallbacks": "default"}
    return {}
