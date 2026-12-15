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


def _env(name: str, default: str) -> str:
    return os.getenv(name, default) or default


@dataclass(frozen=True)
class RunConfig:
    # chunk
    chunker: str = _env("CHUNKER", "heading")  # heading | fixed
    chunk_chars: int = int(_env("CHUNK_CHARS", "1800"))
    chunk_overlap: int = int(_env("CHUNK_OVERLAP", "200"))
    # embed
    embed_model: str = _env("EMBED_MODEL", "qwen3-embedding:0.6b")
    embed_dim: int = int(_env("EMBED_DIM", "1024"))
    # retrieve
    retriever: str = "vector"
    top_k: int = int(_env("TOP_K", "5"))
    # generate
    model: str = _env("CLAUDE_MODEL", "claude-sonnet-5-5")
    effort: str = _env("CLAUDE_EFFORT", "low")
    citations: str = "native"  # Anthropic citations API on document blocks

    def with_overrides(self, **kw) -> "RunConfig":
        return replace(self, **{k: v for k, v in kw.items() if v is not None})

    def as_dict(self) -> dict:
        return {k: getattr(self, k) for k in self.__dataclass_fields__}

    @property
    def index_key(self) -> str:
        """The settings that change what is stored: chunking and embedding. Two configs that
        differ only in retrieval or generation settings share one index."""
        return f"{self.chunker}-{self.chunk_chars}-{self.chunk_overlap}|{self.embed_model}"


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
    cors_origins: str = _env("CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000")


SETTINGS = Settings()
DEFAULT_CONFIG = RunConfig()


# Server-side refusal fallback (beta) exists for Opus 5.5 and Sonnet 5.5 (and Fable), not Haiku 5.5.
FALLBACK_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-")


def fallback_kwargs(model: str) -> dict:
    if model.startswith(FALLBACK_MODELS):
        return {"betas": ["server-side-fallback-2026-07-01"], "fallbacks": "default"}
    return {}
