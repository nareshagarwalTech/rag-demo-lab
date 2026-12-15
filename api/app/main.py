"""Lab API, used by the lab UI (web/) and by scripts/ask.sh.

Slow work (building an index, parsing a PDF, evaluating) runs as a background job:
the call returns a job id at once, and GET /jobs/{id} reports progress and the result."""
from __future__ import annotations

import json
import re

import anthropic
import httpx
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from . import golden, jobs
from . import tracing  # noqa: F401  (registers the Phoenix tracer provider at startup)
from .config import DEFAULT_CONFIG, PRICES, SETTINGS, RunConfig
from .evaluation import answer_eval, retrieval_eval
from .pipeline import IndexNotReady, ask, ensure_index, index_status, setup
from .stages import MarkdownParser, make_chunker
from .store import connect, upsert_document

app = FastAPI(title="RAG demo lab", version="0.2.0")
app.add_middleware(CORSMiddleware, allow_origins=SETTINGS.cors_origins.split(","),
                   allow_methods=["*"], allow_headers=["*"])


@app.on_event("startup")
def _startup():
    setup()


class ConfigIn(BaseModel):
    """Any RunConfig field; missing ones take the server default."""
    chunker: str | None = None
    chunk_chars: int | None = None
    chunk_overlap: int | None = None
    embed_model: str | None = None
    top_k: int | None = None
    model: str | None = None
    effort: str | None = None

    def to_config(self) -> RunConfig:
        cfg = DEFAULT_CONFIG.with_overrides(**self.model_dump())
        if cfg.chunk_chars < 100 or cfg.chunk_overlap < 0 or cfg.chunk_overlap >= cfg.chunk_chars:
            raise HTTPException(400, "chunk size must be at least 100 and overlap smaller than the size")
        if not 1 <= cfg.top_k <= 50:
            raise HTTPException(400, "top_k must be between 1 and 50")
        if cfg.model not in PRICES:
            raise HTTPException(400, f"unknown model {cfg.model}")
        try:
            make_chunker(cfg)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return cfg


class AskRequest(BaseModel):
    question: str
    config: ConfigIn | None = None
    docs: list[str] | None = None  # limit retrieval to these document slugs
    golden_id: str | None = None
    # legacy flat fields, kept for scripts/ask.sh
    top_k: int | None = None
    model: str | None = None
    effort: str | None = None


def _ollama_embed_models() -> list[str]:
    try:
        tags = httpx.get(f"{SETTINGS.ollama_url}/api/tags", timeout=5).json()["models"]
        names = [m["name"] for m in tags]
        embed = [n for n in names if "embed" in n or n.split(":")[0] in {"bge-m3", "mxbai-embed-large", "all-minilm"}]
        return embed or names
    except Exception:
        return [DEFAULT_CONFIG.embed_model]


@app.get("/health")
def health():
    conn = connect()
    return {"ok": True, "documents": conn.execute("SELECT count(*) FROM documents").fetchone()[0],
            "default_config": DEFAULT_CONFIG.as_dict(), "phoenix": SETTINGS.phoenix_public_url}


@app.get("/options")
def options():
    return {
        "defaults": DEFAULT_CONFIG.as_dict(),
        "chunkers": [{"id": "heading", "label": "Heading-aware"}, {"id": "fixed", "label": "Fixed size"}],
        "embed_models": _ollama_embed_models(),
        "models": [{"id": m, "input_per_mtok": p[0], "output_per_mtok": p[1]} for m, p in PRICES.items()],
        "efforts": ["low", "medium", "high"],
        "judge_model": SETTINGS.judge_model,
        "phoenix": SETTINGS.phoenix_public_url,
    }


# ---------------------------------------------------------------- documents

@app.get("/documents")
def list_documents():
    conn = connect()
    rows = conn.execute("""SELECT slug, title, url, source, kind, length(content), meta, created_at
                           FROM documents ORDER BY source DESC, slug""").fetchall()
    return [{"slug": r[0], "title": r[1], "url": r[2], "source": r[3], "kind": r[4], "chars": r[5],
             "meta": r[6], "created_at": r[7]} for r in rows]


@app.get("/documents/{slug}")
def get_document(slug: str, chunker: str | None = None, chunk_chars: int | None = None,
                 chunk_overlap: int | None = None, embed_model: str | None = None):
    """The document text plus its chunks in one index, for the chunk viewer."""
    cfg = ConfigIn(chunker=chunker, chunk_chars=chunk_chars, chunk_overlap=chunk_overlap,
                   embed_model=embed_model).to_config()
    conn = connect()
    d = conn.execute("SELECT id, slug, title, url, source, kind, content, meta FROM documents WHERE slug=%s",
                     (slug,)).fetchone()
    if not d:
        raise HTTPException(404, "no such document")
    chunks = conn.execute("""SELECT id, ord, heading, char_start, char_end, length(text) FROM chunks
                             WHERE doc_id=%s AND index_key=%s ORDER BY ord""",
                          (d[0], cfg.index_key)).fetchall()
    if not chunks:  # not indexed under this config yet: chunk it now, without embedding
        from .stages import Document
        chunks = [(None, c.ord, c.heading, c.char_start, c.char_end, len(c.text))
                  for c in make_chunker(cfg).chunk(Document(d[1], d[2], d[3], d[6]))]
    return {"slug": d[1], "title": d[2], "url": d[3], "source": d[4], "kind": d[5], "content": d[6],
            "meta": d[7], "index_key": cfg.index_key,
            "chunks": [{"id": c[0], "ord": c[1], "heading": c[2], "start": c[3], "end": c[4], "chars": c[5]}
                       for c in chunks]}


def _slugify(name: str) -> str:
    stem = re.sub(r"\.(md|markdown|pdf)$", "", name, flags=re.I)
    return "upload__" + (re.sub(r"[^a-z0-9]+", "-", stem.lower()).strip("-") or "document")


@app.post("/documents")
async def upload_document(file: UploadFile = File(...)):
    """Add a Markdown or PDF file. PDFs go to the Docling parser service (a background job,
    since layout and table analysis take a few seconds per page)."""
    name = file.filename or "document"
    data = await file.read()
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(413, "file is larger than 25 MB")
    slug = _slugify(name)
    is_pdf = name.lower().endswith(".pdf") or data[:5] == b"%PDF-"
    if not is_pdf and not re.search(r"\.(md|markdown|txt)$", name, re.I):
        raise HTTPException(415, "upload a .md, .txt or .pdf file")

    def work(progress):
        meta = {"filename": name, "bytes": len(data)}
        if is_pdf:
            progress({"step": "parse", "detail": "Docling: layout, reading order, tables"})
            r = httpx.post(f"{SETTINGS.parser_url}/parse", files={"file": (name, data, "application/pdf")},
                           timeout=900)
            if r.status_code != 200:
                raise RuntimeError(f"parser returned {r.status_code}: {r.text[:300]}")
            parsed = r.json()
            meta.update({k: parsed[k] for k in ("pages", "tables", "pictures", "seconds") if k in parsed})
            raw, kind = parsed["markdown"], "pdf"
        else:
            raw, kind = data.decode("utf-8", errors="replace"), "md"
        doc = MarkdownParser().parse_text(slug, raw)
        if not doc.content.strip():
            raise RuntimeError("no text found in the file (a scanned PDF needs OCR, which is off)")
        meta["chars"] = len(doc.content)
        upsert_document(connect(), slug, doc.title, "", doc.content, "upload", kind, meta)
        return {"slug": slug, "title": doc.title, "kind": kind, "meta": meta}

    return jobs.start("upload", work, label=name)


@app.delete("/documents/{slug}")
def delete_document(slug: str):
    conn = connect()
    n = conn.execute("DELETE FROM documents WHERE slug=%s AND source='upload' RETURNING id", (slug,)).fetchall()
    if not n:
        raise HTTPException(404, "no uploaded document with that slug (handbook pages can't be deleted)")
    return {"deleted": slug}


# ---------------------------------------------------------------- indexes

@app.get("/indexes")
def list_indexes():
    conn = connect()
    rows = conn.execute("""SELECT i.key, i.config, i.built_at, count(c.id), count(DISTINCT c.doc_id)
                           FROM indexes i LEFT JOIN chunks c ON c.index_key = i.key
                           GROUP BY i.key ORDER BY i.built_at DESC NULLS LAST""").fetchall()
    docs = conn.execute("SELECT count(*) FROM documents").fetchone()[0]
    return [{"key": r[0], "config": r[1], "built_at": r[2], "chunks": r[3], "indexed_documents": r[4],
             "documents": docs, "ready": r[4] == docs} for r in rows]


@app.post("/indexes/status")
def index_status_route(cfg: ConfigIn):
    return index_status(connect(), cfg.to_config())


@app.post("/indexes")
def build_index(cfg: ConfigIn):
    c = cfg.to_config()
    return jobs.start("index", lambda p: ensure_index(c, p), label=c.index_key)


@app.delete("/indexes/{key:path}")
def delete_index(key: str):
    connect().execute("DELETE FROM indexes WHERE key=%s", (key,))
    return {"deleted": key}


# ---------------------------------------------------------------- ask

def _claude_errors(fn):
    try:
        return fn()
    except IndexNotReady as e:
        raise HTTPException(409, f"index {e} is not built yet: build it first (POST /indexes)")
    except anthropic.AuthenticationError:
        raise HTTPException(503, "Claude rejected the credentials: check ANTHROPIC_API_KEY in .env")
    except TypeError as e:
        if "authentication" in str(e).lower() or "api_key" in str(e).lower():
            raise HTTPException(503, "No Claude credentials: set ANTHROPIC_API_KEY in .env, "
                                     "then `docker compose up -d api`")
        raise
    except RuntimeError as e:
        raise HTTPException(502, str(e))


@app.post("/ask")
def ask_route(req: AskRequest):
    cfg_in = req.config or ConfigIn(top_k=req.top_k, model=req.model, effort=req.effort)
    cfg = cfg_in.to_config()
    return _claude_errors(lambda: ask(req.question, cfg, req.docs or None, req.golden_id))


@app.post("/ingest")
def ingest_route(chunker: str | None = None):
    """Build (or complete) the default index synchronously. Kept for scripts."""
    return ensure_index(ConfigIn(chunker=chunker).to_config())


# ---------------------------------------------------------------- golden set and evals

@app.get("/golden")
def golden_set():
    return [{"id": g["id"], "question": g["question"], "tags": g["tags"],
             "expected_answer": g["expected_answer"], "answerable": bool(g["evidence"]),
             "evidence_docs": sorted({e["doc"] for e in g["evidence"]})} for g in golden.load()]


def _save_eval(res: dict) -> dict:
    row = connect().execute(
        "INSERT INTO evals (kind, config, summary, rows) VALUES (%s,%s,%s,%s) RETURNING id, created_at",
        (res["kind"], json.dumps(res["config"]),
         json.dumps({k: v for k, v in res.items() if k not in ("rows",)}, default=str),
         json.dumps(res["rows"]))).fetchone()
    return {**res, "eval_id": row[0], "created_at": row[1].isoformat()}


@app.post("/eval/retrieval")
def eval_retrieval_route(cfg: ConfigIn):
    c = cfg.to_config()

    def work(p):
        ensure_index(c, lambda x: p({**x, "phase": "build index"}))
        return _save_eval(retrieval_eval(c, p))

    return jobs.start("eval_retrieval", work, label=c.index_key)


@app.post("/eval/answers")
def eval_answers_route(cfg: ConfigIn, judge_model: str | None = None):
    c = cfg.to_config()
    if judge_model and judge_model not in PRICES:
        raise HTTPException(422, f"unknown judge model {judge_model}")

    def work(p):
        ensure_index(c, lambda x: p({**x, "phase": "build index"}))
        return _save_eval(answer_eval(c, p, judge_model=judge_model))

    return jobs.start("eval_answers", work, label=f"{c.index_key} · {c.model}")


@app.get("/evals")
def list_evals(limit: int = 30):
    rows = connect().execute("""SELECT id, created_at, kind, config, summary FROM evals
                                ORDER BY id DESC LIMIT %s""", (limit,)).fetchall()
    return [{"id": r[0], "created_at": r[1], "kind": r[2], "config": r[3],
             "summary": r[4].get("summary"), "totals": r[4].get("totals"),
             "index_key": r[4].get("index_key")} for r in rows]


@app.get("/evals/{eval_id}")
def get_eval(eval_id: int):
    r = connect().execute("SELECT id, created_at, kind, summary, rows FROM evals WHERE id=%s",
                          (eval_id,)).fetchone()
    if not r:
        raise HTTPException(404, "no such eval")
    return {**r[3], "eval_id": r[0], "created_at": r[1].isoformat(), "rows": r[4]}


@app.get("/jobs/{jid}")
def job(jid: str):
    j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "no such job (the API restarted?)")
    return j


@app.get("/jobs")
def job_list():
    return [{k: v for k, v in j.items() if k != "result"} for j in jobs.recent()]
