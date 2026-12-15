"""Lab API. POST /ingest builds the index; POST /ask runs one question end to end."""
import anthropic
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from . import tracing  # noqa: F401  (registers the Phoenix tracer provider at startup)
from .config import DEFAULT_CONFIG, SETTINGS
from .pipeline import ask, ingest
from .store import connect

app = FastAPI(title="RAG demo lab", version="0.1.0")


class AskRequest(BaseModel):
    question: str
    top_k: int | None = None
    model: str | None = None
    effort: str | None = None


@app.get("/health")
def health():
    conn = connect()
    try:
        chunks = conn.execute("SELECT count(*) FROM chunks").fetchone()[0]
    except Exception:
        chunks = 0
    return {"ok": True, "chunks": chunks, "default_config": DEFAULT_CONFIG.as_dict(),
            "phoenix": SETTINGS.phoenix_public_url}


@app.post("/ingest")
def ingest_route(chunker: str | None = None):
    """Rebuild the index. ?chunker=fixed|heading overrides the default for this build."""
    try:
        return ingest(DEFAULT_CONFIG.with_overrides(chunker=chunker))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/ask")
def ask_route(req: AskRequest):
    cfg = DEFAULT_CONFIG.with_overrides(top_k=req.top_k, model=req.model, effort=req.effort)
    try:
        return ask(req.question, cfg)
    except anthropic.AuthenticationError:
        raise HTTPException(status_code=503, detail="Claude rejected the credentials: check ANTHROPIC_API_KEY in .env")
    except TypeError as e:
        if "authentication" in str(e).lower() or "api_key" in str(e).lower():
            raise HTTPException(status_code=503, detail="No Claude credentials: set ANTHROPIC_API_KEY in .env, "
                                "then `docker compose up -d api`")
        raise
    except RuntimeError as e:
        raise HTTPException(status_code=502, detail=str(e))
