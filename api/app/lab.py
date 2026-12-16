"""Endpoints behind the Phase 2 cards that are not one question through the pipeline: the
embeddings playground, the embedding map, live document edits (incremental indexing), parser and
OCR comparisons, and retrieval evals across several settings at once."""
from __future__ import annotations

import base64
import re
import threading
import time
from pathlib import Path

import httpx
import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import access, golden
from .config import DEFAULT_CONFIG, SETTINGS, RunConfig
from .evaluation import retrieval_eval
from .pipeline import (ACME_DIR, FILINGS_DIR, LOADING, OPS_DIR, doc_version, ensure_index, front_matter,
                       index_status)
from .stages import MarkdownParser, OllamaEmbedder
from .store import CORPORA, connect, corpus_docs, upsert_document

router = APIRouter()


def _cfg(options: dict | None) -> RunConfig:
    from .main import ConfigIn  # the same checks as every other route
    return ConfigIn(**(options or {})).to_config()


# ---------------------------------------------------------------- corpora


@router.get("/corpora")
def corpora():
    conn = connect()
    out = []
    for name, sources in CORPORA.items():
        n, chars = conn.execute("SELECT count(*), coalesce(sum(length(content)), 0) FROM documents "
                                "WHERE source = ANY(%s)", (list(sources),)).fetchone()
        out.append({"corpus": name, "sources": list(sources), "documents": n, "chars": chars})
    return {"corpora": out, "loading": LOADING}


# ---------------------------------------------------------------- embeddings playground


class Playground(BaseModel):
    sentences: list[str]
    model: str | None = None
    dims: int = 0


@router.post("/embed/playground")
def embed_playground(req: Playground):
    """Embed a few sentences and compare every pair, by cosine, Euclidean distance and dot product."""
    sents = [s.strip() for s in req.sentences if s.strip()][:12]
    if len(sents) < 2:
        raise HTTPException(400, "type at least two sentences")
    model = req.model or DEFAULT_CONFIG.embed_model
    t = time.perf_counter()
    v = np.array(OllamaEmbedder(model).embed(sents))
    ms = round((time.perf_counter() - t) * 1000)
    full = v.shape[1]
    if req.dims and req.dims < full:
        v = v[:, :req.dims]
    norms = np.linalg.norm(v, axis=1)
    u = v / norms[:, None]
    cos = u @ u.T
    l2 = np.linalg.norm(v[:, None, :] - v[None, :, :], axis=2)
    dot = v @ v.T
    return {"model": model, "dims": v.shape[1], "full_dims": full, "ms": ms, "sentences": sents,
            "norms": [round(float(x), 4) for x in norms],
            "preview": [[round(float(x), 4) for x in row[:10]] for row in v],
            "cosine": np.round(cos, 4).tolist(), "l2": np.round(l2, 4).tolist(), "dot": np.round(dot, 4).tolist()}


# ---------------------------------------------------------------- embedding map

_MAPS: dict = {}
_MAP_LOCK = threading.Lock()


class MapReq(BaseModel):
    options: dict | None = None
    questions: list[str] = []
    persona: str | None = None


def _project(cfg: RunConfig, scope_key: str, ids, vecs):
    with _MAP_LOCK:
        key = (cfg.index_key, scope_key)
        if key not in _MAPS:
            import umap  # imported here: numba compiles on first use (a few seconds, once)
            reducer = umap.UMAP(n_neighbors=15, min_dist=0.1, metric="cosine", random_state=7)
            xy = reducer.fit_transform(vecs)
            _MAPS[key] = (reducer, ids, xy)
        return _MAPS[key]


@router.post("/map")
def embedding_map(req: MapReq):
    """Every chunk of the index (in the corpus) placed in 2D with UMAP, plus where each question lands.
    Chunks the persona may not read are flagged, so the map can grey them out."""
    cfg = _cfg(req.options)
    conn = connect()
    scope = corpus_docs(conn, cfg.corpus, cfg.planted)
    if not index_status(conn, cfg, scope)["ready"]:
        ensure_index(cfg, None, scope)
    rows = conn.execute(
        """SELECT c.id, d.slug, d.title, coalesce(c.heading, ''), d.source, c.tenant, c.access_groups, c.embedding
           FROM chunks c JOIN documents d ON d.id = c.doc_id
           WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s)) ORDER BY c.id LIMIT 3000""",
        (cfg.index_key, scope, scope)).fetchall()
    if len(rows) < 10:
        raise HTTPException(409, "too few chunks to map")
    vecs = np.array([np.asarray(r[7].to_numpy() if hasattr(r[7], "to_numpy") else r[7], dtype=np.float32)
                     for r in rows])
    t = time.perf_counter()
    reducer, ids, xy = _project(cfg, cfg.corpus, [r[0] for r in rows], vecs)
    fit_ms = round((time.perf_counter() - t) * 1000)
    p = access.get_persona(req.persona)
    emb = OllamaEmbedder(cfg.embed_model)
    qs = []
    for q in req.questions[:4]:
        qv = np.array(emb.embed_query(q, cfg.corpus), dtype=np.float32)
        qxy = reducer.transform(qv[None, :])[0]
        sims = (vecs @ qv) / (np.linalg.norm(vecs, axis=1) * np.linalg.norm(qv) + 1e-9)
        near = [int(rows[i][0]) for i in np.argsort(-sims)[:cfg.top_k]]
        qs.append({"question": q, "x": float(qxy[0]), "y": float(qxy[1]), "nearest": near})
    pos = {i: k for k, i in enumerate(ids)}
    return {"index_key": cfg.index_key, "corpus": cfg.corpus, "fit_ms": fit_ms, "questions": qs,
            "points": [{"id": r[0], "x": round(float(xy[pos[r[0]]][0]), 4), "y": round(float(xy[pos[r[0]]][1]), 4),
                        "doc": r[1], "title": r[2], "heading": r[3], "source": r[4],
                        "visible": bool(p.has_identity and r[5] == p.tenant and set(r[6] or []) & set(p.groups))}
                       for r in rows if r[0] in pos]}


# ---------------------------------------------------------------- live edits: incremental indexing


def _source_file(slug: str) -> tuple[Path, str] | None:
    for d, src in ((Path(SETTINGS.corpus_dir), "handbook"), (ACME_DIR, "acme"), (OPS_DIR, "ops")):
        f = d / f"{slug}.md"
        if f.exists():
            return f, src
    return None


class Edit(BaseModel):
    find: str
    replace: str
    options: dict | None = None


def _reindex(slug: str, cfg: RunConfig) -> dict:
    t = time.perf_counter()
    res = ensure_index(cfg, None, [slug])
    full = index_status(connect(), cfg)
    return {"reindexed_documents": res.get("built_now", 0), "chunks_added": res.get("chunks_added", 0),
            "seconds": round(time.perf_counter() - t, 2), "index_documents": full["documents"],
            "index_chunks": full["chunks"]}


@router.post("/documents/{slug}/edit")
def edit_document(slug: str, req: Edit):
    """Change text in one document. Its chunks are dropped from every index, and the index in use
    re-chunks and re-embeds only this document: the next question sees the new text."""
    conn = connect()
    row = conn.execute("SELECT title, url, content, source, kind, meta FROM documents WHERE slug=%s", (slug,)).fetchone()
    if not row:
        raise HTTPException(404, "no such document")
    title, url, content, source, kind, meta = row
    n = content.count(req.find)
    if not req.find or n == 0:
        raise HTTPException(400, f"{req.find!r} is not in {slug}")
    upsert_document(conn, slug, title, url, content.replace(req.find, req.replace), source, kind,
                    {**(meta or {}), "edited": True})
    return {"slug": slug, "replaced": n, **_reindex(slug, _cfg(req.options))}


@router.post("/documents/{slug}/restore")
def restore_document(slug: str, options: dict | None = None):
    """Put a document back to the text on disk and re-index it."""
    found = _source_file(slug)
    if not found:
        raise HTTPException(404, "no source file for this document")
    f, src = found
    raw = f.read_text(encoding="utf-8")
    parser = MarkdownParser()
    doc = parser.parse(f) if src == "handbook" else parser.parse_text(f.stem, raw, "")
    conn = connect()
    old = conn.execute("SELECT url, kind, meta FROM documents WHERE slug=%s", (slug,)).fetchone()
    meta = {k: v for k, v in ((old and old[2]) or {}).items() if k != "edited"}
    if src == "acme":
        meta.update(front_matter(raw))
    upsert_document(conn, slug, doc.title, doc.url if src == "handbook" else (old[0] if old else ""), doc.content,
                    src, "md", meta)
    return {"slug": slug, "restored": True, **_reindex(slug, _cfg(options))}


# ---------------------------------------------------------------- parsing and OCR


def _filing(conn, slug: str):
    row = conn.execute("SELECT id, meta FROM documents WHERE slug=%s AND kind='pdf'", (slug,)).fetchone()
    if not row:
        raise HTTPException(404, "no such PDF (the filings may still be loading: GET /corpora)")
    return row[0], FILINGS_DIR / row[1]["filename"]


def _page_text(text: str, starts: list[int], page: int) -> str:
    if not starts:
        return text[:6000]
    a = starts[page - 1] if page - 1 < len(starts) else len(text)
    b = starts[page] if page < len(starts) else len(text)
    return text[a:b]


@router.get("/parse/compare")
def parse_compare(slug: str = "filings__ui-10k-fy2024", find: str = "Consolidated Statements of Operations",
                  page: int | None = None):
    """One page of a PDF as the plain text layer gives it and as Docling gives it. Without `page`,
    the first page (after the contents) where Docling's text contains `find` and a table."""
    conn = connect()
    doc_id, path = _filing(conn, slug)
    out = {}
    for parser in ("docling", "plain"):
        t = time.perf_counter()
        text, starts = doc_version(conn, doc_id, path, parser, "off")
        out[parser] = {"text": text, "starts": starts, "ms": round((time.perf_counter() - t) * 1000)}
    d = out["docling"]
    if page is None:
        page = 1
        for i in range(len(d["starts"])):
            pt = _page_text(d["text"], d["starts"], i + 1)
            if find.lower() in pt.lower() and pt.count("|") > 40 and i > 5:
                page = i + 1
                break
    meta = {r[0]: r[1] for r in conn.execute("SELECT parser, meta FROM doc_versions WHERE doc_id=%s AND ocr='off'",
                                             (doc_id,)).fetchall()}
    return {"slug": slug, "page": page, "pages": len(d["starts"]),
            "versions": {p: {"page_text": _page_text(v["text"], v["starts"], page), "chars": len(v["text"]),
                             "tables": (meta.get(p) or {}).get("tables"), "parse_seconds": (meta.get(p) or {}).get("seconds")}
                         for p, v in out.items()}}


class OcrDemo(BaseModel):
    slug: str = "acme__vacation-allowance"


@router.post("/ocr/demo")
def ocr_demo(req: OcrDemo):
    """Print a policy page to an image-only PDF (a "scan"), then parse it three ways: the text layer
    (nothing: a scan has none), Docling without OCR, and Docling with OCR."""
    conn = connect()
    row = conn.execute("SELECT title, content FROM documents WHERE slug=%s", (req.slug,)).fetchone()
    if not row:
        raise HTTPException(404, "no such document")
    body = re.sub(r"[*_`#]", "", row[1])[:2200]
    r = httpx.post(f"{SETTINGS.parser_url}/scan", data={"text": body, "title": row[0]}, timeout=120)
    if r.status_code != 200:
        raise HTTPException(502, f"scan failed: {r.text[:200]}")
    pdf = r.content
    out = {}
    for name, parser, ocr in (("text_layer", "plain", "false"), ("docling", "docling", "false"),
                              ("docling_ocr", "docling", "true")):
        p = httpx.post(f"{SETTINGS.parser_url}/parse", files={"file": ("scan.pdf", pdf, "application/pdf")},
                       data={"parser": parser, "ocr": ocr}, timeout=600)
        if p.status_code != 200:
            raise HTTPException(502, f"parse failed: {p.text[:200]}")
        j = p.json()
        out[name] = {"text": j["markdown"].strip(), "seconds": j.get("seconds"), "chars": len(j["markdown"].strip())}
    return {"slug": req.slug, "title": row[0], "original": body, "pdf_b64": base64.b64encode(pdf).decode(),
            "results": out}


# ---------------------------------------------------------------- retrieval evals side by side


class Variant(BaseModel):
    label: str
    options: dict | None = None


class EvalCompare(BaseModel):
    variants: list[Variant]
    golden_set_id: int | None = None


@router.post("/eval/compare")
def eval_compare(req: EvalCompare):
    """The golden set's retrieval metrics under each variant (no Claude calls, except where a variant
    turns on a query transform)."""
    conn = connect()
    gs = golden.get(conn, req.golden_set_id)
    out = []
    for v in req.variants[:6]:
        cfg = _cfg(v.options)
        ensure_index(cfg)
        t = time.perf_counter()
        res = retrieval_eval(cfg, gs)
        sec = time.perf_counter() - t
        n = res["summary"]["ALL"]["n"]
        out.append({"label": v.label, "options": v.options or {}, "index_key": cfg.index_key,
                    "summary": res["summary"]["ALL"], "chunks": res["chunks"], "seconds": round(sec, 2),
                    "by_tag": {t: v for t, v in res["summary"].items() if t != "ALL"},
                    "ms_per_question": round(sec * 1000 / max(n, 1), 1),
                    "rows": [{k: r[k] for k in ("id", "question", "hit", "first_rank", "best_rank")} for r in res["rows"]]})
    return {"golden_set_id": gs["id"], "golden_set": gs["name"], "variants": out}


# ---------------------------------------------------------------- measure a change (Phase 3 gate)


class MeasureIn(BaseModel):
    base: dict | None = None        # the card's settings (or the drawer's before the change)
    change: dict                    # the same, with the option(s) changed
    golden_set_id: int | None = None
    persona: str | None = None
    answers: int = 0                # 0 = retrieval only (free); n = also grade n answers under each config


@router.post("/measure")
def measure_change(req: MeasureIn):
    """Before-and-after numbers for one change, as a job: GET /jobs/{id} for progress and the result."""
    from . import jobs
    from .access import get_persona
    from .measure import estimate, measure
    base, change = _cfg(req.base), _cfg({**(req.base or {}), **req.change})
    conn = connect()
    gs = golden.get(conn, req.golden_set_id)
    if gs is None:
        raise HTTPException(404, "no such golden set")
    persona = get_persona(req.persona)
    n = max(0, min(req.answers, 30))
    label = ", ".join(f"{k}={v}" for k, v in req.change.items())
    job = jobs.start("measure", lambda p: measure(base, change, gs, persona, n, p), label=label)
    return {**job, "estimate_usd": estimate(n) if n else 0.0}
