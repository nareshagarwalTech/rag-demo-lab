"""Lab API, used by the lab UI (web/) and by scripts/ask.sh.

Slow work (building an index, parsing a PDF, evaluating) runs as a background job:
the call returns a job id at once, and GET /jobs/{id} reports progress and the result."""
from __future__ import annotations

import json
import queue
import re
import threading
from pathlib import Path

import anthropic
import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import PlainTextResponse, StreamingResponse
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

import yaml

from . import access, auth, golden, jobs
from . import tracing  # noqa: F401  (registers the Phoenix tracer provider at startup)
from .config import LOCAL_MODELS, DEFAULT_CONFIG, PRICES, SETTINGS, RunConfig
from .evaluation import answer_eval, retrieval_eval
from .pipeline import IndexNotReady, ask, ensure_index, index_status, setup
from .schema import check_config, stage_schemas
from .stages import CHUNKERS, MarkdownParser, make_chunker
from .store import connect, upsert_document

app = FastAPI(title="RAG demo lab", version="0.3.0")
from .lab import router as lab_router  # noqa: E402  (Phase 2 card endpoints)
from .inspect_view import router as inspect_router  # noqa: E402  (behind-the-scenes view)
from .evalviews import router as evalviews_router  # noqa: E402  (Phase 3, stage 6 cards)
from .guardviews import router as guardviews_router  # noqa: E402  (Phase 4, stage 7 cards)
from .patternviews import router as patternviews_router  # noqa: E402  (Phase 5, stage 4 cards)
from .scaleviews import router as scaleviews_router  # noqa: E402  (Phase 6, stage 8 cards)
app.include_router(lab_router)
app.include_router(inspect_router)
app.include_router(evalviews_router)
app.include_router(guardviews_router)
app.include_router(patternviews_router)
app.include_router(scaleviews_router)
app.add_middleware(auth.AuthMiddleware)  # sign-in, when AUTH_MODE=on (added first: runs inside CORS)
app.add_middleware(CORSMiddleware, allow_origins=SETTINGS.cors_origins.split(","),
                   allow_methods=["*"], allow_headers=["*"], allow_credentials=True)


class LoginIn(BaseModel):
    username: str
    password: str


class UserIn(BaseModel):
    username: str
    password: str
    persona: str
    is_admin: bool = False


class PasswordIn(BaseModel):
    password: str


@app.post("/auth/login")
def auth_login(body: LoginIn, request: Request, response: Response):
    if not auth.AUTH_ON:
        return {"auth": "off"}
    try:
        user, token = auth.login(body.username, body.password, auth.client_ip(request.scope))
    except TimeoutError as e:
        raise HTTPException(429, str(e))
    except PermissionError as e:
        raise HTTPException(401, str(e))
    response.headers["set-cookie"] = auth.session_cookie(token, auth.SESSION_HOURS * 3600)
    return {"auth": "on", "user": user.as_dict()}


@app.post("/auth/logout")
def auth_logout(response: Response, everywhere: bool = False, request: Request = None):
    if everywhere and auth.AUTH_ON:
        user = auth.read_session(auth._cookie(request.scope))
        if user:
            auth.sign_out_everywhere(user.username)
    response.headers["set-cookie"] = auth.session_cookie("", 0)
    return {"signed_out": True}


@app.get("/auth/me")
def auth_me(request: Request):
    if not auth.AUTH_ON:
        return {"auth": "off", "user": None}
    user = auth.read_session(auth._cookie(request.scope))
    if user is None:
        raise HTTPException(401, "Sign in to use the lab.")
    return {"auth": "on", "user": user.as_dict()}


@app.get("/auth/check")
def auth_check():
    """For Caddy's forward_auth in front of Phoenix and Adminer: the middleware has already
    let only a signed-in admin through."""
    return {"ok": True}


@app.get("/auth/users")
def auth_users():
    with connect() as conn:
        return auth.list_users(conn)


@app.post("/auth/users")
def auth_add_user(body: UserIn):
    try:
        with connect() as conn:
            auth.add_user(conn, body.username, body.password, body.persona, body.is_admin)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@app.post("/auth/users/{username}/password")
def auth_set_password(username: str, body: PasswordIn):
    try:
        with connect() as conn:
            if not auth.set_password(conn, username, body.password):
                raise HTTPException(404, "no such account")
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True}


@app.delete("/auth/users/{username}")
def auth_delete_user(username: str):
    me = auth.current_user.get()
    if me and me.username == username.lower():
        raise HTTPException(400, "You can't delete the account you are signed in with.")
    with connect() as conn:
        if not auth.delete_user(conn, username):
            raise HTTPException(404, "no such account")
    return {"ok": True}


@app.on_event("startup")
def _startup():
    setup()


class ConfigIn(BaseModel):
    """Any RunConfig field; missing ones take the server default."""
    corpus: str | None = None
    parser: str | None = None
    ocr: str | None = None
    clean: str | None = None
    chunker: str | None = None
    chunk_chars: int | None = None
    chunk_overlap: int | None = None
    contextual: str | None = None
    embed_model: str | None = None
    embed_dims: int | None = None
    distance: str | None = None
    store: str | None = None
    condense: str | None = None
    query_transform: str | None = None
    routing: str | None = None
    metadata_filter: str | None = None
    context_mode: str | None = None
    access_mode: str | None = None
    retriever: str | None = None
    rrf_k: int | None = None
    representation: str | None = None
    top_k: int | None = None
    min_score: float | None = None
    mmr: float | None = None
    reranker: str | None = None
    rerank_candidates: int | None = None
    expand: str | None = None
    compress: str | None = None
    context_order: str | None = None
    distractors: int | None = None
    model: str | None = None
    effort: str | None = None
    citations: str | None = None
    temperature: float | None = None
    output_format: str | None = None
    stream: str | None = None
    prompt_template: str | None = None
    context_budget: int | None = None
    refusal_threshold: float | None = None
    cache: str | None = None
    limits: str | None = None
    planted: str | None = None
    injection_scan: str | None = None
    pii: str | None = None
    output_check: str | None = None
    adaptive: str | None = None
    crag: str | None = None
    self_check: str | None = None
    agent: str | None = None
    agent_steps: int | None = None
    agent_tools: str | None = None
    sql_tool: str | None = None
    modality: str | None = None
    cache_match: str | None = None
    semantic_threshold: float | None = None
    embed_cache: str | None = None
    prompt_cache: str | None = None
    model_routing: str | None = None
    parallel: str | None = None
    index_alias: str | None = None

    def to_config(self) -> RunConfig:
        """Checked against the settings each stage declares (see GET /stages)."""
        cfg = DEFAULT_CONFIG.with_overrides(**self.model_dump(include=set(ConfigIn.model_fields)))
        problems = check_config(cfg, _dynamic_choices(embed=False))
        if cfg.chunk_overlap >= cfg.chunk_chars:
            problems.append("overlap must be smaller than the chunk size")
        if problems:
            raise HTTPException(400, "; ".join(problems))
        try:
            make_chunker(cfg)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return cfg


class ScopedConfig(ConfigIn):
    """A config plus the documents it applies to (None: all documents)."""
    docs: list[str] | None = None


class AskRequest(BaseModel):
    question: str
    config: ConfigIn | None = None
    docs: list[str] | None = None  # limit retrieval to these document slugs
    golden_id: str | None = None
    golden_set_id: int | None = None  # default: the built-in handbook set
    persona: str | None = None  # who is asking (data/access/personas.yml); default: an employee
    history: list[str] | None = None  # earlier questions in the conversation, for condensing follow-ups
    score: bool = True  # quality scorecard: one extra Claude call (the grader)
    judge_model: str | None = None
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


def _dynamic_choices(embed: bool = True) -> dict:
    """The option lists that come from outside the code: Claude models (priced in config.py)
    and the embedding models Ollama has pulled."""
    return {"claude_models": [{"value": m, "label": f"{m} · ${p[0]}/${p[1]} per M tokens"}
                              for m, p in PRICES.items()] +
                             [{"value": m, "label": f"{m.split(':', 1)[1]} · local (Ollama), free"} for m in LOCAL_MODELS],
            "embed_models": [{"value": m, "label": m} for m in
                             (_ollama_embed_models() if embed else [DEFAULT_CONFIG.embed_model])]}


@app.get("/health")
def health():
    conn = connect()
    return {"ok": True, "documents": conn.execute("SELECT count(*) FROM documents").fetchone()[0],
            "default_config": DEFAULT_CONFIG.as_dict(), "phoenix": SETTINGS.phoenix_public_url}


@app.get("/options")
def options():
    return {
        "defaults": DEFAULT_CONFIG.as_dict(),
        "chunkers": [{"id": v, "label": lab} for v, lab in CHUNKERS],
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
    rows = conn.execute("""SELECT slug, title, url, source, kind, length(content), meta, created_at,
                                  tenant, access_groups, access_rule
                           FROM documents ORDER BY source DESC, slug""").fetchall()
    return [{"slug": r[0], "title": r[1], "url": r[2], "source": r[3], "kind": r[4], "chars": r[5],
             "meta": r[6], "created_at": r[7], "tenant": r[8], "access_groups": list(r[9] or []),
             "access_rule": r[10]} for r in rows]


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
                  for c in make_chunker(cfg).chunk(Document(d[1], d[2], d[3], d[6], flat_headings=d[5] == "pdf"))]
    return {"slug": d[1], "title": d[2], "url": d[3], "source": d[4], "kind": d[5], "content": d[6],
            "meta": d[7], "index_key": cfg.index_key,
            "chunks": [{"id": c[0], "ord": c[1], "heading": c[2], "start": c[3], "end": c[4], "chars": c[5]}
                       for c in chunks]}


def _slugify(name: str) -> str:
    stem = re.sub(r"\.(md|markdown|pdf)$", "", name, flags=re.I)
    return "upload__" + (re.sub(r"[^a-z0-9]+", "-", stem.lower()).strip("-") or "document")


@app.post("/documents")
async def upload_document(file: UploadFile = File(...), tenant: str | None = Form(None),
                          groups: str | None = Form(None)):
    """Add a Markdown or PDF file. PDFs go to the Docling parser service (a background job,
    since layout and table analysis take a few seconds per page). `tenant` and `groups`
    (comma-separated) set who may read it; without them labels.yml's default applies."""
    group_list = [g.strip() for g in (groups or "").split(",") if g.strip()]
    if tenant or group_list:
        scopes = access.known_scopes()
        if tenant not in scopes["tenants"] or not group_list or any(g not in scopes["groups"] for g in group_list):
            raise HTTPException(400, f"choose a tenant from {scopes['tenants']} and at least one group from {scopes['groups']}")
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
        conn = connect()
        upsert_document(conn, slug, doc.title, "", doc.content, "upload", kind, meta)
        label = access.set_label(conn, slug, tenant, group_list, "chosen at upload") if tenant else None
        return {"slug": slug, "title": doc.title, "kind": kind, "meta": meta, "label": label}

    return jobs.start("upload", work, label=name)


@app.delete("/documents/{slug}")
def delete_document(slug: str):
    conn = connect()
    n = conn.execute("DELETE FROM documents WHERE slug=%s AND source='upload' RETURNING id", (slug,)).fetchall()
    if not n:
        raise HTTPException(404, "no uploaded document with that slug (handbook pages can't be deleted)")
    conn.execute("DELETE FROM label_overrides WHERE slug=%s", (slug,))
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
def index_status_route(cfg: ScopedConfig):
    return index_status(connect(), cfg.to_config(), cfg.docs or None)


@app.post("/indexes")
def build_index(cfg: ScopedConfig):
    c, docs = cfg.to_config(), cfg.docs or None
    return jobs.start("index", lambda p: ensure_index(c, p, docs), label=c.index_key)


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


def _persona(pid: str | None) -> access.Persona:
    try:
        return access.get_persona(pid)
    except access.UnknownPersona as e:
        raise HTTPException(400, str(e))


def _ask_args(req: AskRequest):
    cfg_in = req.config or ConfigIn(top_k=req.top_k, model=req.model, effort=req.effort)
    cfg = cfg_in.to_config()
    if req.judge_model and req.judge_model not in PRICES:
        raise HTTPException(400, f"unknown judge model {req.judge_model}")
    return cfg, _persona(req.persona)


@app.post("/ask")
def ask_route(req: AskRequest):
    cfg, persona = _ask_args(req)
    return _claude_errors(lambda: ask(req.question, cfg, req.docs or None, req.golden_id,
                                      golden_set_id=req.golden_set_id, score=req.score,
                                      judge_model=req.judge_model, persona=persona, history=req.history))


@app.post("/ask/stream")
def ask_stream(req: AskRequest):
    """The same run as POST /ask, as server-sent events: one `stage` event as each stage starts
    and ends (for the live pipeline strip), then one `result` (or `error`) event."""
    cfg, persona = _ask_args(req)
    events: queue.Queue = queue.Queue()

    def emit(stage: str, status: str, **info):
        events.put({"type": "stage", "stage": stage, "status": status, **info})

    def work():
        try:
            res = _claude_errors(lambda: ask(req.question, cfg, req.docs or None, req.golden_id,
                                             golden_set_id=req.golden_set_id, score=req.score,
                                             judge_model=req.judge_model, persona=persona, on_event=emit,
                                             history=req.history))
            events.put({"type": "result", "result": res})
        except HTTPException as e:
            events.put({"type": "error", "error": e.detail})
        except Exception as e:  # noqa: BLE001  the stream reports any failure instead of dropping
            events.put({"type": "error", "error": f"{type(e).__name__}: {e}"})
        finally:
            events.put(None)

    threading.Thread(target=work, daemon=True).start()

    def stream():
        yield f"data: {json.dumps({'type': 'persona', 'persona': persona.as_dict()})}\n\n"
        while (item := events.get()) is not None:
            yield f"data: {json.dumps(item, default=str)}\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---------------------------------------------------------------- control room

@app.get("/stages")
def stages():
    """Every pipeline stage with the settings it declares; the options drawer is built from this."""
    guide = yaml.safe_load((Path(SETTINGS.corpus_dir).parent / "concepts" / "option_guide.yml").read_text()) or {}
    tradeoffs = yaml.safe_load((Path(SETTINGS.corpus_dir).parent / "concepts" / "option_tradeoffs.yml").read_text()) or {}
    out = stage_schemas(_dynamic_choices())
    for s in out:
        for o in s["options"]:
            g = guide.get(o["key"]) or {}
            if g.get("when"):
                o["when"] = g["when"]
            for f in ("production", "scenario", "benefit", "cost"):
                if (tradeoffs.get(o["key"]) or {}).get(f):
                    o[f] = tradeoffs[o["key"]][f]
            notes = {str(k): v for k, v in (g.get("choices") or {}).items()}
            for c in o.get("choices") or []:
                if str(c["value"]) in notes:
                    c["note"] = notes[str(c["value"])]
    return {"stages": out, "defaults": DEFAULT_CONFIG.as_dict()}


@app.get("/personas")
def list_personas():
    pinned = auth.pinned_persona()  # a non-admin account sees, and can use, only its own persona
    ps = [p for p in access.personas().values() if pinned is None or p.id == pinned]
    return {"default": pinned or access.default_persona_id(), "pinned": pinned is not None,
            "personas": [p.as_dict() for p in ps]}


@app.get("/access/labels")
def access_labels():
    """Every document's access label: tenant, groups and the rule that set them."""
    return access.labels_summary(connect())


class LabelIn(BaseModel):
    tenant: str
    groups: list[str]
    note: str | None = None


@app.get("/access/scopes")
def access_scopes():
    """The tenants and groups a document label may use, and the personas that hold them."""
    return {**access.known_scopes(), "personas": [p.as_dict() for p in access.personas().values()]}


@app.put("/documents/{slug}/access")
def set_document_access(slug: str, body: LabelIn):
    """Set who may read a document. Applies at once to the document, its chunks in every index and
    its summaries; cached answers built from it are dropped."""
    try:
        return access.set_label(connect(), slug, body.tenant, body.groups, body.note)
    except LookupError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/documents/{slug}/access")
def reset_document_access(slug: str):
    """Drop a hand-set label: the document goes back to the rule in data/access/labels.yml."""
    try:
        return access.set_label(connect(), slug, None, None)
    except LookupError as e:
        raise HTTPException(404, str(e))


@app.get("/audit")
def audit_log(limit: int = 30):
    return access.recent_audit(connect(), min(max(limit, 1), 200))


CONCEPTS_DIR = Path(SETTINGS.corpus_dir).parent / "concepts"


@app.get("/concepts")
def concepts():
    """The concept catalog: all 75 concepts by stage, with a live card where one is built."""
    catalog = json.loads((CONCEPTS_DIR / "catalog.json").read_text(encoding="utf-8"))
    cards = yaml.safe_load((CONCEPTS_DIR / "cards.yml").read_text(encoding="utf-8")) or {}
    known = set(access.personas())
    for st in catalog["stages"]:
        for c in st["concepts"]:
            card = (cards.get("cards") or {}).get(c["id"])
            if card:
                bad = [x for x in card.get("personas", []) if x not in known]
                if bad:
                    raise HTTPException(500, f"card {c['id']} names unknown personas {bad}")
            c["card"] = card
    return {**catalog, "free_run": cards.get("free_run"),
            "live": sum(1 for st in catalog["stages"] for c in st["concepts"] if c["card"])}


@app.post("/ingest")
def ingest_route(chunker: str | None = None):
    """Build (or complete) the default index synchronously. Kept for scripts."""
    return ensure_index(ConfigIn(chunker=chunker).to_config())


# ---------------------------------------------------------------- golden sets

class GoldenSetIn(BaseModel):
    name: str
    docs: list[str] | None = None
    questions: list[dict]
    source: str = "upload"


def _golden_or_404(conn, set_id: int | None) -> dict:
    gs = golden.get(conn, set_id)
    if not gs:
        raise HTTPException(404, "no such golden set")
    return gs


@app.get("/golden")
def golden_questions(set_id: int | None = None):
    """The questions of one set (default: the built-in handbook set), for the Ask picker."""
    gs = _golden_or_404(connect(), set_id)
    return [{"id": g["id"], "question": g["question"], "tags": g["tags"],
             "expected_answer": g["expected_answer"], "answerable": g["answerable"],
             "evidence_docs": sorted({e["doc"] for e in g["evidence"] if e.get("doc")})}
            for g in gs["questions"]]


@app.get("/golden-sets")
def list_golden_sets():
    return golden.list_sets(connect())


@app.get("/golden-sets/template.csv", response_class=PlainTextResponse)
def golden_template():
    return PlainTextResponse(golden.TEMPLATE_CSV, media_type="text/csv",
                             headers={"Content-Disposition": 'attachment; filename="golden-set-template.csv"'})


@app.get("/golden-sets/{set_id}")
def get_golden_set(set_id: int, docs: str | None = None):
    """The set with an evidence check: is each quote found in the documents (comma-separated
    slugs in `docs`, default the set's own documents)?"""
    conn = connect()
    gs = _golden_or_404(conn, set_id)
    scope = [d for d in docs.split(",") if d] if docs else gs["docs"]
    return {**gs, "checks": golden.check_evidence(conn, gs["questions"], scope)}


def _save_set(conn, body: GoldenSetIn, set_id: int | None = None) -> dict:
    try:
        qs = golden.clean_questions(body.questions)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not qs:
        raise HTTPException(400, "a golden set needs at least one question")
    name = body.name.strip() or "Untitled golden set"
    if set_id is None:
        set_id = conn.execute(
            "INSERT INTO golden_sets (name, source, docs, questions) VALUES (%s,%s,%s,%s) RETURNING id",
            (name, body.source if body.source in ("upload", "drafted") else "upload",
             json.dumps(body.docs), json.dumps(qs))).fetchone()[0]
    else:
        conn.execute("UPDATE golden_sets SET name=%s, docs=%s, questions=%s, updated_at=now() WHERE id=%s",
                     (name, json.dumps(body.docs), json.dumps(qs), set_id))
    return get_golden_set(set_id)


@app.post("/golden-sets")
def create_golden_set(body: GoldenSetIn):
    return _save_set(connect(), body)


@app.put("/golden-sets/{set_id}")
def update_golden_set(set_id: int, body: GoldenSetIn):
    conn = connect()
    if _golden_or_404(conn, set_id)["source"] == "builtin":
        raise HTTPException(400, "the built-in set is read-only: save a copy instead")
    return _save_set(conn, body, set_id)


@app.delete("/golden-sets/{set_id}")
def delete_golden_set(set_id: int):
    conn = connect()
    if _golden_or_404(conn, set_id)["source"] == "builtin":
        raise HTTPException(400, "the built-in set can't be deleted")
    conn.execute("DELETE FROM golden_sets WHERE id=%s", (set_id,))
    return {"deleted": set_id}


@app.post("/golden-sets/upload")
async def upload_golden_set(file: UploadFile = File(...), name: str = Form(""), docs: str = Form("")):
    """CSV (see the template) or JSONL. `docs`: comma-separated slugs the set is for."""
    data = await file.read()
    try:
        qs = golden.parse_upload(file.filename or "", data)
    except (ValueError, json.JSONDecodeError) as e:
        raise HTTPException(400, f"couldn't read {file.filename}: {e}")
    scope = [d for d in docs.split(",") if d] or None
    stem = re.sub(r"\.(csv|jsonl|json)$", "", file.filename or "", flags=re.I)
    return _save_set(connect(), GoldenSetIn(name=name or stem or "Uploaded set", docs=scope,
                                            questions=qs, source="upload"))


class DraftIn(BaseModel):
    docs: list[str]
    n: int = 20
    model: str | None = None


@app.post("/golden-sets/draft")
def draft_golden_set(body: DraftIn):
    """Claude drafts questions from the documents (a job). Nothing is saved: the UI shows the
    draft for review and saves it with POST /golden-sets."""
    if not 3 <= body.n <= 40:
        raise HTTPException(400, "ask for between 3 and 40 questions")
    if body.model and body.model not in PRICES:
        raise HTTPException(400, f"unknown model {body.model}")

    def work(p):
        p({"step": "draft", "detail": f"Claude is reading {len(body.docs)} document(s)"})
        return golden.draft(connect(), body.docs, body.n, body.model)

    return jobs.start("draft_golden", lambda p: _claude_errors(lambda: work(p)), label=f"{body.n} questions")


# ---------------------------------------------------------------- evals

def _save_eval(res: dict, experiment_id: int | None = None, config_name: str | None = None) -> dict:
    row = connect().execute(
        """INSERT INTO evals (kind, config, summary, rows, golden_set_id, docs, experiment_id, config_name)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id, created_at""",
        (res["kind"], json.dumps(res["config"]),
         json.dumps({k: v for k, v in res.items() if k not in ("rows",)}, default=str),
         json.dumps(res["rows"]), res.get("golden_set_id"), json.dumps(res.get("docs")),
         experiment_id, config_name)).fetchone()
    return {**res, "eval_id": row[0], "created_at": row[1].isoformat(), "config_name": config_name}


def _eval_scope(conn, golden_set_id: int | None, docs: list[str] | None):
    gs = _golden_or_404(conn, golden_set_id)
    return gs, (docs or gs["docs"] or None)


@app.post("/eval/retrieval")
def eval_retrieval_route(cfg: ScopedConfig, golden_set_id: int | None = None):
    c = cfg.to_config()
    gs, docs = _eval_scope(connect(), golden_set_id, cfg.docs)

    def work(p):
        ensure_index(c, lambda x: p({**x, "phase": "build index"}), docs)
        return _save_eval(retrieval_eval(c, gs, docs, p))

    return jobs.start("eval_retrieval", work, label=c.index_key)


@app.post("/eval/answers")
def eval_answers_route(cfg: ScopedConfig, judge_model: str | None = None, golden_set_id: int | None = None):
    c = cfg.to_config()
    if judge_model and judge_model not in PRICES:
        raise HTTPException(422, f"unknown judge model {judge_model}")
    gs, docs = _eval_scope(connect(), golden_set_id, cfg.docs)

    def work(p):
        ensure_index(c, lambda x: p({**x, "phase": "build index"}), docs)
        return _save_eval(answer_eval(c, gs, docs, p, judge_model=judge_model))

    return jobs.start("eval_answers", work, label=f"{c.index_key} · {c.model}")


@app.get("/evals")
def list_evals(limit: int = 30):
    rows = connect().execute("""SELECT id, created_at, kind, config, summary, golden_set_id, experiment_id,
                                       config_name FROM evals ORDER BY id DESC LIMIT %s""", (limit,)).fetchall()
    return [{"id": r[0], "created_at": r[1], "kind": r[2], "config": r[3],
             "summary": r[4].get("summary"), "totals": r[4].get("totals"),
             "index_key": r[4].get("index_key"), "golden_set_id": r[5], "experiment_id": r[6],
             "config_name": r[7]} for r in rows]


@app.get("/evals/{eval_id}")
def get_eval(eval_id: int):
    r = connect().execute("SELECT id, created_at, kind, summary, rows, config_name FROM evals WHERE id=%s",
                          (eval_id,)).fetchone()
    if not r:
        raise HTTPException(404, "no such eval")
    return {**r[3], "eval_id": r[0], "created_at": r[1].isoformat(), "rows": r[4], "config_name": r[5]}


# ---------------------------------------------------------------- experiments

class NamedConfig(BaseModel):
    name: str
    config: ConfigIn


class ExperimentIn(BaseModel):
    name: str
    docs: list[str]
    golden_set_id: int | None = None
    configs: list[NamedConfig]


def _check_experiment(conn, body: ExperimentIn) -> list[dict]:
    if not body.docs:
        raise HTTPException(400, "pick at least one document")
    if not 1 <= len(body.configs) <= 4:
        raise HTTPException(400, "an experiment has 1 to 4 configs")
    names = [c.name.strip() for c in body.configs]
    if any(not n for n in names) or len(set(names)) != len(names):
        raise HTTPException(400, "every config needs a unique name")
    if body.golden_set_id is not None:
        _golden_or_404(conn, body.golden_set_id)
    return [{"name": n, "config": c.config.to_config().as_dict()} for n, c in zip(names, body.configs)]


_EXP_COLS = "id, name, docs, golden_set_id, configs, created_at, updated_at"


def _exp_row(r) -> dict:
    return {"id": r[0], "name": r[1], "docs": r[2], "golden_set_id": r[3], "configs": r[4],
            "created_at": r[5].isoformat(), "updated_at": r[6].isoformat()}


def _exp_or_404(conn, exp_id: int) -> dict:
    r = conn.execute(f"SELECT {_EXP_COLS} FROM experiments WHERE id=%s", (exp_id,)).fetchone()
    if not r:
        raise HTTPException(404, "no such experiment")
    return _exp_row(r)


def _run_config(nc: dict) -> RunConfig:
    return ConfigIn(**nc["config"]).to_config()


@app.get("/experiments")
def list_experiments():
    rows = connect().execute(f"SELECT {_EXP_COLS} FROM experiments ORDER BY updated_at DESC").fetchall()
    return [_exp_row(r) for r in rows]


@app.post("/experiments")
def create_experiment(body: ExperimentIn):
    conn = connect()
    configs = _check_experiment(conn, body)
    eid = conn.execute("""INSERT INTO experiments (name, docs, golden_set_id, configs)
                          VALUES (%s,%s,%s,%s) RETURNING id""",
                       (body.name.strip() or "Untitled experiment", json.dumps(body.docs),
                        body.golden_set_id, json.dumps(configs))).fetchone()[0]
    return get_experiment(eid)


@app.put("/experiments/{exp_id}")
def update_experiment(exp_id: int, body: ExperimentIn):
    conn = connect()
    _exp_or_404(conn, exp_id)
    configs = _check_experiment(conn, body)
    conn.execute("""UPDATE experiments SET name=%s, docs=%s, golden_set_id=%s, configs=%s, updated_at=now()
                    WHERE id=%s""", (body.name.strip() or "Untitled experiment", json.dumps(body.docs),
                                     body.golden_set_id, json.dumps(configs), exp_id))
    return get_experiment(exp_id)


@app.delete("/experiments/{exp_id}")
def delete_experiment(exp_id: int):
    connect().execute("DELETE FROM experiments WHERE id=%s", (exp_id,))
    return {"deleted": exp_id}


@app.get("/experiments/{exp_id}")
def get_experiment(exp_id: int):
    """The experiment, each config's index status over its documents, and the latest retrieval
    and answer evaluations per config. An eval run with other settings than the config has now
    is returned with stale=true."""
    conn = connect()
    exp = _exp_or_404(conn, exp_id)
    out = []
    for nc in exp["configs"]:
        cfg = _run_config(nc)
        res = {}
        for kind in ("retrieval", "answers"):
            r = conn.execute(
                """SELECT id, created_at, summary, rows, config, golden_set_id, docs FROM evals
                   WHERE experiment_id=%s AND config_name=%s AND kind=%s ORDER BY id DESC LIMIT 1""",
                (exp_id, nc["name"], kind)).fetchone()
            if r:
                stale = (r[4] != cfg.as_dict() or r[5] != exp["golden_set_id"]
                         or sorted(r[6] or []) != sorted(exp["docs"]))
                res[kind] = {**r[2], "eval_id": r[0], "created_at": r[1].isoformat(), "rows": r[3],
                             "stale": stale}
        out.append({**nc, "index_key": cfg.index_key, "index": index_status(conn, cfg, exp["docs"]), **res})
    return {**exp, "configs": out}


class RunIn(BaseModel):
    kind: str  # load | retrieval | answers
    judge_model: str | None = None
    only: list[str] | None = None  # config names; default all


@app.post("/experiments/{exp_id}/run")
def run_experiment(exp_id: int, body: RunIn):
    """Build each config's index over the experiment's documents, then (optionally) evaluate it.
    Configs run one after another; progress names the config being worked on."""
    conn = connect()
    exp = _exp_or_404(conn, exp_id)
    if body.kind not in ("load", "retrieval", "answers"):
        raise HTTPException(400, "kind is load, retrieval or answers")
    if body.judge_model and body.judge_model not in PRICES:
        raise HTTPException(400, f"unknown judge model {body.judge_model}")
    gs = _golden_or_404(conn, exp["golden_set_id"]) if body.kind != "load" else None
    configs = [nc for nc in exp["configs"] if not body.only or nc["name"] in body.only]
    docs = exp["docs"]

    def work(p):
        done = []
        for i, nc in enumerate(configs):
            cfg = _run_config(nc)
            base = {"config": nc["name"], "config_index": i, "configs": len(configs)}
            ensure_index(cfg, lambda x: p({**x, **base, "phase": "load"}), docs)
            if body.kind == "retrieval":
                res = retrieval_eval(cfg, gs, docs, lambda x: p({**x, **base, "phase": "retrieval"}))
                done.append(_save_eval(res, exp_id, nc["name"])["eval_id"])
            elif body.kind == "answers":
                res = answer_eval(cfg, gs, docs, lambda x: p({**x, **base, "phase": "answers"}),
                                  judge_model=body.judge_model)
                done.append(_save_eval(res, exp_id, nc["name"])["eval_id"])
            p({**base, "phase": "done", "step": "done"})
        return {"experiment_id": exp_id, "kind": body.kind, "eval_ids": done}

    return jobs.start(f"experiment_{body.kind}", lambda p: _claude_errors(lambda: work(p)),
                      label=f"{exp['name']} · {body.kind}")


@app.get("/jobs/{jid}")
def job(jid: str):
    j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "no such job (the API restarted?)")
    return j


@app.get("/jobs")
def job_list():
    return [{k: v for k, v in j.items() if k != "result"} for j in jobs.recent()]
