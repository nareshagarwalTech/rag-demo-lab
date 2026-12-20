"""The two pipelines: ingestion (offline) and query (per question). Each wraps its
stages in one root span, so Phoenix shows the whole run as a single trace.

Several indexes coexist, one per chunking + embedding config (RunConfig.index_key).
ensure_index() builds only what is missing, so the first use of a config pays for the
build and every later question reuses it."""
from __future__ import annotations

import bisect
import hashlib
import json
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from typing import Callable

import httpx
import numpy as np

from . import access, auth, costs, golden, graphrag, guards, patterns, quality, scale, structured
from .access import Persona
from .config import DEFAULT_CONFIG, PRICES, SETTINGS, RunConfig
from .retrieval import ContextBuilder, Helper, QueryTransformer, Reranker, Retriever
from .generation import Answer, Generator, PromptBuilder
from .stages import (AccessFilter, Document, Hit, MarkdownParser,
                     NoIdentity, OllamaEmbedder, make_chunker)
from .store import connect, corpus_docs, init_schema, upsert_document
from .tracing import current_trace_id, flush, set_output, stage_span

_build_lock = threading.Lock()


DATA_DIR = Path(SETTINGS.corpus_dir).parent
ACME_DIR = DATA_DIR / "acme"      # planted, access-labelled Acme documents
OPS_DIR = DATA_DIR / "ops"        # Kubernetes docs (CC BY 4.0) + Acme runbooks
FILINGS_DIR = DATA_DIR / "filings"  # Ubiquiti 10-K PDFs (public domain)
GLOBEX_DIR = DATA_DIR / "globex"  # a second tenant's pages (Phase 4)
ATTACK_DIR = DATA_DIR / "attacks"  # planted attack pages, searched only when `planted` is on
THEMES_DIR = DATA_DIR / "themes"  # 250 Wikipedia articles on renewable energy (Phase 5, GraphRAG)
HOTPOT_DIR = DATA_DIR / "hotpot"  # HotpotQA paragraphs (Phase 5, agentic RAG)
K8S_URL = "https://kubernetes.io/docs/"
LOADING: dict = {"filings": None}   # progress of the background PDF load, for GET /corpora


def setup() -> None:
    """Create tables, load the Markdown corpora and apply the access labels. The filings PDFs are
    parsed in a background thread (Docling takes a minute or two per report the first time)."""
    conn = connect()
    init_schema(conn)
    guards.init_guards(conn)
    parser = MarkdownParser()
    for f in sorted(Path(SETTINGS.corpus_dir).glob("*.md")):
        doc = parser.parse(f)
        upsert_document(conn, doc.slug, doc.title, doc.url, doc.content, "handbook", "md")
    for folder, source in ((ACME_DIR, "acme"), (GLOBEX_DIR, "globex"), (ATTACK_DIR, "attack")):
        for f in sorted(folder.glob("*.md")):
            if guards.is_forgotten(conn, f.stem):
                continue  # erased on request: never re-imported
            raw = f.read_text(encoding="utf-8")
            doc = parser.parse_text(f.stem, raw, "")
            upsert_document(conn, doc.slug, doc.title, "", doc.content, source, "md", front_matter(raw))
    load_ops(conn, parser)
    load_jsonl_corpora(conn)
    structured.init_finance(conn)
    graphrag.init_graph(conn)
    scale.init_scale(conn)
    access.apply_labels(conn)
    guards.record_checksums(conn)
    golden.seed_builtin(conn)
    golden.seed_corpus_sets(conn)
    access.init_viewer(conn)  # read-only login for the raw-data viewer
    auth.init(conn)  # sign-in accounts (after the viewer, which must not read them)
    threading.Thread(target=load_filings, daemon=True).start()


def front_matter(raw: str) -> dict:
    """Metadata fields from a Markdown file's front matter (region, status, effective, ...)."""
    import yaml
    m = re.match(r"^---\n(.*?)\n---\n", raw, re.S)
    meta = yaml.safe_load(m.group(1)) if m else {}
    return {k: (v if isinstance(v, list) else str(v)) for k, v in (meta or {}).items() if k != "title"}


def _slug(prefix: str, title: str) -> str:
    return prefix + "__" + (re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:80] or "untitled")


def load_jsonl_corpora(conn) -> None:
    """Theme explorer (Wikipedia articles) and HotpotQA paragraphs: one document per row."""
    for f, prefix, source in ((THEMES_DIR / "articles.jsonl", "themes", "themes"),
                              (HOTPOT_DIR / "paragraphs.jsonl", "hotpot", "hotpot")):
        if not f.exists():
            continue
        for line in f.read_text(encoding="utf-8").splitlines():
            a = json.loads(line)
            body = f"# {a['title']}\n\n{a['text']}"
            meta = {"rev": str(a["rev"])} if a.get("rev") else {}
            upsert_document(conn, _slug(prefix, a["title"]), a["title"], a.get("url") or "", body, source, "md", meta)


def load_ops(conn, parser: MarkdownParser) -> None:
    for f in sorted(OPS_DIR.glob("*.md")):
        if f.name == "SOURCE.md":
            continue
        doc = parser.parse_text(f.stem, f.read_text(encoding="utf-8"), "")
        url = "" if f.stem.startswith("runbook__") else K8S_URL
        meta = {"kind": "runbook" if f.stem.startswith("runbook__") else "kubernetes-docs"}
        upsert_document(conn, doc.slug, doc.title, url, doc.content, "ops", "md", meta)


def _pdf_meta(name: str) -> dict:
    m = re.search(r"fy(\d{4})", name)
    return {"company": "Ubiquiti Inc.", "ticker": "UI", "form": "10-K",
            "fiscal_year": int(m.group(1)) if m else None, "filename": name}


def parse_pdf(path: Path, parser: str = "docling", ocr: str = "off") -> dict:
    """One PDF through the parser service: Markdown, page starts, tables found, seconds."""
    r = httpx.post(f"{SETTINGS.parser_url}/parse", files={"file": (path.name, path.read_bytes(), "application/pdf")},
                   data={"parser": parser, "ocr": str(ocr == "on").lower()}, timeout=1800)
    if r.status_code != 200:
        raise RuntimeError(f"parser returned {r.status_code}: {r.text[:300]}")
    return r.json()


def _clean_pages(md: str, starts: list[int]) -> tuple[str, list[int]]:
    """MarkdownParser's clean-up, page by page, so the page starts stay right."""
    pages = [md[a:b] for a, b in zip(starts, starts[1:] + [len(md)])] if starts else [md]
    out, new_starts = "", []
    for pg in pages:
        pg = re.sub(r"<!--.*?-->", "", pg, flags=re.S)
        new_starts.append(len(out))
        out += pg.rstrip() + "\n\n"
    return out.rstrip() + "\n", new_starts


def doc_version(conn, doc_id: int, path: Path, parser: str, ocr: str) -> tuple[str, list[int]]:
    """The text of a PDF under one parser setting, parsing it now if it never was."""
    row = conn.execute("SELECT content, page_starts FROM doc_versions WHERE doc_id=%s AND parser=%s AND ocr=%s",
                       (doc_id, parser, ocr)).fetchone()
    if row:
        return row[0], row[1] or []
    res = parse_pdf(path, parser, ocr)
    text, starts = _clean_pages(res["markdown"], res.get("page_starts") or [])
    conn.execute("""INSERT INTO doc_versions (doc_id, parser, ocr, content, page_starts, meta) VALUES (%s,%s,%s,%s,%s,%s)
                    ON CONFLICT (doc_id, parser, ocr) DO UPDATE SET content = EXCLUDED.content,
                      page_starts = EXCLUDED.page_starts, meta = EXCLUDED.meta""",
                 (doc_id, parser, ocr, text, json.dumps(starts),
                  json.dumps({k: res.get(k) for k in ("pages", "tables", "pictures", "seconds")})))
    return text, starts


def load_filings() -> None:
    """Parse each 10-K with Docling once (kept in doc_versions) and add it as a document."""
    conn = connect()
    pdfs = sorted(FILINGS_DIR.glob("*.pdf"))
    for _ in range(90):  # the parser container may still be starting
        try:
            httpx.get(f"{SETTINGS.parser_url}/docs", timeout=3)
            break
        except httpx.HTTPError:
            LOADING["filings"] = {"waiting": "for the parser service"}
            time.sleep(2)
    for i, f in enumerate(pdfs):
        LOADING["filings"] = {"done": i, "total": len(pdfs), "current": f.name}
        try:
            row = conn.execute("SELECT id FROM documents WHERE slug=%s", (f"filings__{f.stem}",)).fetchone()
            if row and conn.execute("SELECT 1 FROM doc_versions WHERE doc_id=%s AND parser='docling' AND ocr='off'",
                                    (row[0],)).fetchone():
                continue
            res = parse_pdf(f)
            text, starts = _clean_pages(res["markdown"], res.get("page_starts") or [])
            meta = {**_pdf_meta(f.name), **{k: res.get(k) for k in ("pages", "tables", "pictures", "seconds")}}
            fy = meta["fiscal_year"]
            doc_id = upsert_document(conn, f"filings__{f.stem}", f"Ubiquiti Inc. Form 10-K, fiscal {fy}", "",
                                     text, "filings", "pdf", meta)
            conn.execute("""INSERT INTO doc_versions (doc_id, parser, ocr, content, page_starts, meta)
                            VALUES (%s,'docling','off',%s,%s,%s) ON CONFLICT (doc_id, parser, ocr) DO UPDATE
                            SET content = EXCLUDED.content, page_starts = EXCLUDED.page_starts""",
                         (doc_id, text, json.dumps(starts), json.dumps(meta)))
        except Exception as e:  # the parser may still be starting; the next API start tries again
            LOADING["filings"] = {"error": f"{f.name}: {e}"}
            return
    access.apply_labels(conn)
    LOADING["filings"] = {"done": len(pdfs), "total": len(pdfs), "current": None}


# ---------------------------------------------------------------- cleaning

def strip_boilerplate(text: str) -> tuple[str, int]:
    """Drop short lines that repeat 4+ times in a document (running headers, footers, page numbers)."""
    lines = text.split("\n")
    norm = [re.sub(r"\d+", "#", ln.strip().lower()) for ln in lines]
    counts = Counter(n for n in norm if n and len(n) < 120 and not n.startswith("#" * 2 + " "))
    rep = {n for n, c in counts.items() if c >= 4 and not n.startswith("|") and not n.startswith("```")}
    kept = [ln for ln, n in zip(lines, norm) if n not in rep]
    return "\n".join(kept), len(lines) - len(kept)


def _fingerprint(text: str) -> str:
    return hashlib.md5(re.sub(r"\W+", " ", text.lower()).strip().encode()).hexdigest()


# ---------------------------------------------------------------- contextual chunks

CONTEXT_PROMPT = ("Here is a chunk from the document above. Write one short sentence (under 40 words) that "
                  "situates it within the whole document, to improve search retrieval of the chunk: name the "
                  "document, the topic and any entity, year or version the chunk itself leaves implicit. "
                  "Answer with the sentence only.")


def contextualize(conn, doc_id: int, title: str, content: str, chunks, helper: Helper) -> list[str]:
    """One line of context per chunk, written by Claude Haiku with the document prompt-cached."""
    keys = [hashlib.md5(c.text.encode()).hexdigest() for c in chunks]
    have = dict(conn.execute("SELECT text_md5, context FROM context_cache WHERE doc_id=%s AND text_md5 = ANY(%s)",
                             (doc_id, keys)).fetchall())
    doc_block = {"type": "text", "text": f"<document title=\"{title}\">\n{content[:150000]}\n</document>",
                 "cache_control": {"type": "ephemeral"}}

    def one(i):
        if keys[i] in have:
            return have[keys[i]]
        r = helper.client.messages.create(
            model=SETTINGS.helper_model, max_tokens=120, system=[doc_block],
            messages=[{"role": "user", "content": f"<chunk>\n{chunks[i].text}\n</chunk>\n\n{CONTEXT_PROMPT}"}])
        u = r.usage
        pin, pout = PRICES.get(SETTINGS.helper_model, (0, 0))
        cost = ((u.input_tokens + (u.cache_creation_input_tokens or 0) * 1.25 + (u.cache_read_input_tokens or 0) * 0.1)
                * pin + u.output_tokens * pout) / 1e6
        helper.calls.append({"purpose": "context", "cost_usd": round(cost, 6)})
        return "".join(b.text for b in r.content if b.type == "text").strip()

    out = [None] * len(chunks)
    if any(k not in have for k in keys):  # the first call writes the cache; the rest read it
        first = next(i for i, k in enumerate(keys) if k not in have)
        out[first] = one(first)
    with ThreadPoolExecutor(6) as ex:
        for i, ctx in zip(range(len(chunks)), ex.map(lambda i: out[i] or one(i), range(len(chunks)))):
            out[i] = ctx
    with conn.cursor() as cur:
        cur.executemany("INSERT INTO context_cache VALUES (%s,%s,%s) ON CONFLICT DO NOTHING",
                        [(doc_id, k, c) for k, c in zip(keys, out) if k not in have])
    return out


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
    """How much of this config's index exists, for `docs` (default: the config's corpus)."""
    if docs is None:
        docs = corpus_docs(conn, cfg.corpus, cfg.planted)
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
    with _build_lock:  # one build at a time: Ollama embeds serially anyway
        conn = connect()
        if docs is None:
            docs = corpus_docs(conn, cfg.corpus, cfg.planted)
        conn.execute("""INSERT INTO indexes (key, config) VALUES (%s, %s)
                        ON CONFLICT (key) DO NOTHING""", (cfg.index_key, json.dumps(cfg.as_dict())))
        todo = conn.execute(
            """SELECT d.id, d.slug, d.title, d.url, d.content, d.tenant, d.access_groups, d.kind, d.meta
               FROM documents d
               WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_id = d.id AND c.index_key = %s)
                 AND (%s::jsonb IS NULL OR %s::jsonb ? d.slug)
               ORDER BY d.id""", (cfg.index_key, json.dumps(docs) if docs else None,
                                   json.dumps(docs) if docs else None)).fetchall()
        if not todo:
            return {**index_status(conn, cfg, docs), "built_now": 0, "seconds": 0}
        embedder = OllamaEmbedder(cfg.embed_model)
        chunker = make_chunker(cfg, embedder)
        helper = Helper() if cfg.contextual == "on" else None
        t0, total, stripped, dupes = time.perf_counter(), 0, 0, 0
        seen = {r[0] for r in conn.execute("SELECT md5(lower(text)) FROM chunks WHERE index_key=%s",
                                           (cfg.index_key,)).fetchall()} if cfg.clean == "on" else set()
        with stage_span("ingest", "CHAIN", cfg.index_key, **{"lab.config": cfg.as_dict(),
                                                            "lab.documents": len(todo)}) as root:
            for i, (doc_id, slug, title, url, content, tenant, groups, kind, meta) in enumerate(todo):
                starts = []
                if kind == "pdf" and (meta or {}).get("filename"):
                    progress({"step": "parse", "doc": slug, "done": i, "total": len(todo),
                              "detail": f"{cfg.parser}{' + OCR' if cfg.ocr == 'on' else ''}"})
                    path = FILINGS_DIR / meta["filename"]
                    if path.exists():
                        content, starts = doc_version(conn, doc_id, path, cfg.parser, cfg.ocr)
                if cfg.clean == "on":
                    content, n = strip_boilerplate(content)
                    stripped += n
                doc = Document(slug, title, url, content, flat_headings=(kind == "pdf"))
                progress({"step": "chunk", "doc": slug, "done": i, "total": len(todo)})
                with stage_span("chunk", "CHAIN", slug, **{"lab.chunker": cfg.chunker}) as span:
                    chunks = chunker.chunk(doc)
                    if cfg.clean == "on":
                        keep = []
                        for c in chunks:
                            fp = _fingerprint(c.text)
                            if fp in seen:
                                dupes += 1
                                continue
                            seen.add(fp)
                            keep.append(c)
                        chunks = keep
                if cfg.pii == "ingest" and chunks:
                    progress({"step": "mask PII", "doc": slug, "done": i, "total": len(todo)})
                    for c in chunks:
                        c.text = guards.mask_pii(c.text)[0]
                contexts = [None] * len(chunks)
                if helper and chunks:
                    progress({"step": "context", "doc": slug, "done": i, "total": len(todo), "chunks": len(chunks)})
                    contexts = contextualize(conn, doc_id, title, content, chunks, helper)
                pages = [bisect.bisect_right(starts, c.char_start) if starts else None for c in chunks]
                with stage_span("chunk_out", "CHAIN", slug) as span:
                    set_output(span, {"chunks": len(chunks), "sizes": [len(c.text) for c in chunks],
                                      "headings": [c.heading for c in chunks]})
                progress({"step": "embed", "doc": slug, "done": i, "total": len(todo),
                          "chunks": len(chunks)})
                with stage_span("embed", "EMBEDDING", slug,
                                **{"embedding.model_name": cfg.embed_model}) as span:
                    vecs, pre = [], embedder.doc_prefix()
                    texts = [pre + (f"{x}\n\n" if x else "") + c.text for c, x in zip(chunks, contexts)]
                    for j in range(0, len(texts), 32):
                        vecs += embedder.embed(texts[j:j + 32])
                    set_output(span, {"vectors": len(vecs), "dim": len(vecs[0]) if vecs else 0})
                with stage_span("index", "CHAIN", slug) as span:
                    with conn.cursor() as cur:
                        cur.executemany(
                            """INSERT INTO chunks (index_key, doc_id, ord, heading, text, char_start, char_end,
                                                   embedding, tenant, access_groups, context, page)
                               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                            [(cfg.index_key, doc_id, c.ord, c.heading, c.text, c.char_start, c.char_end,
                              np.array(v), tenant, groups, x, pg)
                             for c, v, x, pg in zip(chunks, vecs, contexts, pages)])
                    set_output(span, {"doc_id": doc_id, "rows": len(chunks)})
                total += len(chunks)
            summary = {"built_now": len(todo), "chunks_added": total,
                       "seconds": round(time.perf_counter() - t0, 1), "trace_id": current_trace_id(),
                       "boilerplate_lines_removed": stripped, "duplicate_chunks_dropped": dupes,
                       "context_cost_usd": helper.cost if helper else 0}
            set_output(root, summary)
        conn.execute("UPDATE indexes SET built_at = now(), stats = coalesce(stats, '{}'::jsonb) || %s::jsonb "
                     "WHERE key = %s", (json.dumps({k: v for k, v in summary.items() if k != "trace_id"}),
                                        cfg.index_key))
        flush()
        progress({"step": "done", "done": len(todo), "total": len(todo)})
        return {**index_status(conn, cfg, docs), **summary}


class IndexNotReady(Exception):
    pass


def is_refusal(text: str) -> bool:
    t = text.lower()
    return "i don't know based on the" in t or "i do not know based on the" in t


NO_PASSAGES = "I don't know based on the documents I was given: none of the documents you can read covers this."


def _blocked(question: str, p: Persona, cfg: RunConfig, trace_id: str, ms: int, conn,
             why: str = "it carries no identity (no tenant and no groups)", decision: str = "blocked") -> dict:
    """The result of a request refused before any search ran: no model was called."""
    entry = access.audit(conn, p, question, decision, cfg.index_key, trace_id=trace_id)
    return {"question": question, "blocked": True, "refused": True, "blocked_by": decision,
            "answer": f"Request refused before any search ran: {why}.",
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
        client=None, persona: Persona | None = None, on_event: Callable | None = None,
        history: list[str] | None = None) -> dict:
    """Answer one question as one persona (default: the default persona, an employee).
    `gs` (or `golden_set_id`, default the built-in set) is the golden set used to mark the
    expected passage when the question is one of its questions. `on_event(stage, status, **info)`
    is called as each stage starts and ends, for the live pipeline strip."""
    emit = on_event or (lambda *a, **k: None)
    p = persona or access.get_persona(None)
    conn = connect()
    alias = None
    if cfg.index_alias == "live":  # blue-green: every request follows the live alias
        alias = scale.live_alias(conn)
        cfg = cfg.with_overrides(embed_model=alias["embed_model"])
    gs = gs or golden.get(conn, golden_set_id)
    g = golden.find(gs, golden_id) or golden.match(gs, question)
    embedder = OllamaEmbedder(cfg.embed_model, cache=cfg.embed_cache == "on")
    helper = Helper()
    meter = costs.Meter(helper.calls)  # each stage's time and Claude calls, for the cost breakdown
    emit = meter.wrap(emit)
    retriever = Retriever(conn, embedder, p, emit)
    prompter, generator = PromptBuilder(), Generator(conn, helper)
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
            return {**_blocked(question, p, cfg, trace_id, ms, conn), "costs": costs.breakdown(meter, [], 0, None)}
        timings["access_ms"] = round((time.perf_counter() - t) * 1000)
        emit("access", "end", ms=timings["access_ms"], detail=f"{p.tenant} · {', '.join(p.groups)}")

        # request guards: size limits, then the answer cache
        guard_info: dict = {}
        cache_cfg = cfg  # the settings the cache lookup sees; later stages (model routing) may change cfg
        if cfg.limits == "on" or cfg.cache != "off":
            emit("request", "start")
            t = time.perf_counter()
            with stage_span("request", "GUARDRAIL", question, **{"lab.cache": cfg.cache, "lab.limits": cfg.limits}) as span:
                try:
                    cfg, capped = guards.apply_limits(question, cfg)
                except guards.LimitExceeded as e:
                    ms = round((time.perf_counter() - t) * 1000)
                    emit("request", "blocked", ms=ms, detail=str(e))
                    set_output(span, {"decision": "blocked", "reason": str(e)})
                    set_output(root, f"blocked: {e}")
                    flush()
                    return {**_blocked(question, p, cfg, trace_id, ms, conn, str(e), "limit"),
                            "costs": costs.breakdown(meter, list(helper.calls), 0, None)}
                if capped:
                    guard_info["limits"] = capped
                cache_cfg = cfg
                qvec_cache = (np.array(embedder.embed_query(question, cfg.corpus))
                              if cfg.cache != "off" and cfg.cache_match == "semantic" else None)
                hit = guards.cache_get(conn, question, cfg, p, qvec_cache)
                set_output(span, {"limits": capped, "cache": {k: v for k, v in (hit or {}).items() if k != "result"}})
            ms = round((time.perf_counter() - t) * 1000)
            if hit and hit["hit"]:
                how = (f"semantic, {hit['similarity']:.2f} similar to “{hit['matched_question']}”"
                       if hit.get("similarity", 1.0) < 1.0 else hit["mode"])
                emit("request", "end", ms=ms, detail=f"cache hit ({how}): stored by {hit['stored_by']}")
                set_output(root, "cache hit")
                flush()
                res = dict(hit["result"])
                entry = access.audit(conn, p, question, "cache_hit", cfg.index_key,
                                     [r["chunk_id"] for r in res.get("retrieved", [])], [], trace_id)
                return {**res, "persona": p.as_dict(), "trace_id": trace_id, "phoenix_url": phoenix_trace_url(trace_id),
                        "timings": {"access_ms": timings["access_ms"], "request_ms": ms, "total_ms": ms},
                        "usage": {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0},
                        "cache": {k: v for k, v in hit.items() if k != "result"},
                        "costs": costs.breakdown(meter, list(helper.calls), 0, None),
                        # this run's own cache use (the stored result carries the first run's)
                        "scale": {"embed_cache": dict(embedder.stats) if cfg.embed_cache == "on" else None,
                                  "search_lists": None, "prompt_cache": None, "routing": None, "alias": alias,
                                  "answer_cache_saved_usd": (res.get("usage") or {}).get("cost_usd")},
                        "access": {"persona": p.as_dict(), "cache_hit": True, "audit": entry,
                                   "enforcement": f"answered from the {hit['mode']} cache: no search ran for this "
                                                  f"persona; the answer was stored by {hit['stored_by']}"}}
            if hit:
                guard_info["cache"] = {k: v for k, v in hit.items() if k != "result"}
            timings["request_ms"] = ms
            near = (f", nearest {hit['similarity']:.2f} < {hit['threshold']:.2f}"
                    if hit and hit.get("similarity") is not None else "")
            bits = ([f"cache miss ({cfg.cache}{near})"] if cfg.cache != "off" else []) + (capped or [])
            emit("request", "end", ms=ms, detail="; ".join(bits) or "within limits")

        # adaptive RAG: how much retrieval does this question need?
        pat: dict = {}
        if cfg.adaptive == "on":
            emit("route", "start")
            t = time.perf_counter()
            with stage_span("route", "CHAIN", question) as span:
                rt = patterns.AdaptiveRouter().route(helper, question)
                set_output(span, rt)
            cfg = patterns.AdaptiveRouter.apply(cfg, rt["route"])
            pat["route"] = {**rt, "path": {"none": "no retrieval: answer from the model's own knowledge",
                                           "single": "one search, top-k " + str(cfg.top_k),
                                           "multi": f"decompose into sub-questions, top-k {cfg.top_k}"}[rt["route"]]}
            timings["route_ms"] = round((time.perf_counter() - t) * 1000)
            emit("route", "end", ms=timings["route_ms"], detail=f"{rt['route']}: {rt['why']}"[:160])

        # structured RAG: Claude writes SQL, Postgres runs it as the persona
        sql_hits: list = []
        if cfg.sql_tool == "on" and cfg.agent != "on":
            emit("sql", "start")
            t = time.perf_counter()
            with stage_span("sql", "TOOL", question) as span:
                sql = structured.write_sql(helper, question)
                res = structured.run_sql(conn, sql, p)
                set_output(span, {k: v for k, v in res.items() if k != "rows"} | {"rows": len(res["rows"])})
            pat["sql"] = res
            sql_hits = [Hit(chunk_id=-8000, doc_slug="finance.forecast", doc_title="SQL result: finance.forecast",
                            url="", heading="SQL query and result",
                            text=f"Query:\n{res['sql']}\n\nResult:\n{structured.as_table(res)}", score=1.0, rank=1,
                            kind="sql")]
            timings["sql_ms"] = round((time.perf_counter() - t) * 1000)
            emit("sql", "blocked" if res["error"] else "end", ms=timings["sql_ms"],
                 detail=(res["error"] or f"{len(res['rows'])} rows as {res['role']}")[:160])

        # transform: condense, rewrite or expand the question; route it to a corpus; read filters
        t = time.perf_counter()
        tf = {"question": question, "queries": [question], "routing": None, "filters": None, "hyde": None}
        if any([cfg.condense == "on" and history, cfg.query_transform != "none", cfg.routing == "on",
                cfg.metadata_filter != "off"]):
            emit("transform", "start")
            with stage_span("transform", "CHAIN", question, **{"lab.query_transform": cfg.query_transform}) as span:
                tf = QueryTransformer(helper).run(question, cfg, history)
                set_output(span, tf)
            if tf["routing"]:
                cfg = cfg.with_overrides(corpus=tf["routing"]["corpus"])
            timings["transform_ms"] = round((time.perf_counter() - t) * 1000)
            bits = [f"{len(tf['queries'])} quer{'y' if len(tf['queries']) == 1 else 'ies'}"]
            if tf["routing"]:
                bits.append(f"routed to {tf['routing']['corpus']}")
            if tf["filters"]:
                bits.append("filters " + ", ".join(f"{k}={v}" for k, v in tf["filters"].items()))
            emit("transform", "end", ms=timings["transform_ms"], detail="; ".join(bits))
        search_q = tf["question"]

        scope = docs or corpus_docs(conn, cfg.corpus, cfg.planted)
        if not index_status(conn, cfg, scope)["ready"]:
            emit("index", "start", detail="building this index for the corpus (first use)")
            t = time.perf_counter()
            ensure_index(cfg, lambda x: emit("index", "progress", detail=f"{x.get('step')} {x.get('done', '')}"
                                             f"/{x.get('total', '')}"), scope)
            timings["index_build_ms"] = round((time.perf_counter() - t) * 1000)
            emit("index", "end", ms=timings["index_build_ms"])

        direct = False   # pattern passages go to the prompt as they are (no expansion or reordering)
        if cfg.context_mode == "none":
            hits, extra = [], []
            emit("retrieve", "skipped", detail="no RAG: the model answers from its own knowledge")
        elif cfg.agent == "on":
            emit("agent", "start")
            t = time.perf_counter()
            with stage_span("agent", "AGENT", question, **{"lab.agent_steps": cfg.agent_steps}) as span:
                hits, ag = patterns.AgentLoop().run(conn, p, search_q, cfg, retriever, emit)
                set_output(span, {k: v for k, v in ag.items() if k != "timeline"})
            pat["agent"] = ag
            extra, direct = [], True
            timings["agent_ms"] = ag["ms"]
            emit("agent", "end", ms=ag["ms"], detail=f"{ag['steps']} tool calls (limit {ag['limit']}), "
                 f"{ag['passages']} passages, ${ag['usage']['cost_usd']:.3f}")
        elif cfg.retriever.startswith("graph_"):
            with stage_span("retrieve", "RETRIEVER", question, **{"lab.retriever": cfg.retriever}) as span:
                hits, gr = graphrag.retrieve(conn, p, search_q, cfg, helper, retriever, emit)
                set_output(span, {k: v for k, v in gr.items() if k != "graph"})
            pat["graph"] = gr
            extra, direct = [], True
        else:
            want = max(cfg.top_k, cfg.top_k + cfg.distractors, 30 if cfg.context_mode == "long" else 0)
            cand = retriever.retrieve(search_q, cfg, docs, queries=tf["queries"], filters=tf["filters"],
                                      helper=helper, limit=want)
            timings.update(retriever.timings)
            extra = cand[cfg.top_k:]
            if cfg.reranker != "none":
                hits = Reranker().rerank(search_q, cand, cfg, retriever.board, helper, emit)
                timings["rerank_ms"] = retriever.board.get("rerank_ms")
            else:
                hits = cand[:cfg.top_k]
        web_hits: list = []
        if cfg.crag != "off" and hits and not direct:
            emit("grade", "start")
            t = time.perf_counter()
            grader = patterns.CragGrader()
            with stage_span("grade", "EVALUATOR", question, **{"lab.crag": cfg.crag}) as span:
                grades = grader.grade(helper, search_q, hits)
                crag = {"grades": grades, "fallback": None}
                good = [g_ for g_ in grades if g_["grade"] == "relevant"]
                if not good:
                    if cfg.crag == "rewrite":
                        q2 = grader.rewrite(helper, search_q)
                        hits2 = retriever.retrieve(q2, cfg, docs, helper=helper, limit=cfg.top_k)
                        grades2 = grader.grade(helper, search_q, hits2)
                        crag["fallback"] = {"kind": "rewrite", "query": q2, "grades": grades2}
                        hits = [h for h, g_ in zip(hits2, grades2) if g_["grade"] != "irrelevant"] or hits2
                    else:
                        web_hits, info = grader.web(search_q)
                        crag["fallback"] = {"kind": "web", **info}
                        helper.calls.append({"purpose": "crag web search", "model": patterns.WEB_MODEL,
                                             "cost_usd": info["cost_usd"]})
                        hits = [h for h, g_ in zip(hits, grades) if g_["grade"] == "ambiguous"]
                else:
                    hits = [h for h, g_ in zip(hits, grades) if g_["grade"] != "irrelevant"]
                set_output(span, crag)
            pat["crag"] = crag
            timings["grade_ms"] = round((time.perf_counter() - t) * 1000)
            n_ok = sum(1 for g_ in grades if g_["grade"] == "relevant")
            fb = crag["fallback"]
            emit("grade", "end", ms=timings["grade_ms"], detail=f"{n_ok}/{len(grades)} relevant" + (
                f"; fallback: {fb['kind']}" + (f" ({len(web_hits)} web passages)" if fb["kind"] == "web" else "")
                if fb else ""))
        builder = ContextBuilder(conn, embedder, retriever)
        t = time.perf_counter()
        emit("assemble", "start")
        if direct:
            ctx = list(hits)
        elif cfg.context_mode == "long":
            ctx = builder.long_context(cfg, hits + extra)
        elif hits:
            ctx = builder.build(search_q, cfg, hits, extra)
        else:
            ctx = []
        ctx = sql_hits + ctx + web_hits
        timings["assemble_ms"] = round((time.perf_counter() - t) * 1000)
        emit("assemble", "end", ms=timings["assemble_ms"], detail=f"{len(ctx)} passages, "
             f"{sum(len(h.text) for h in ctx):,} chars")

        # passage guards: injection scan, PII masking, prompt-only hiding
        extra_system = ""
        restricted = retriever.board.get("prompt_only_restricted") or {}
        if cfg.injection_scan == "on" or cfg.pii != "off" or (cfg.access_mode == "prompt" and restricted):
            emit("guard", "start")
            t = time.perf_counter()
            with stage_span("guard", "GUARDRAIL", question, **{"lab.injection_scan": cfg.injection_scan,
                                                              "lab.pii": cfg.pii}) as span:
                ctx, flagged = guards.injection_scan(ctx, cfg)
                pii_info = guards.mask_hits(ctx, cfg, p)
                if cfg.access_mode == "prompt":
                    extra_system += guards.restrict_note(ctx, restricted, p)
                    guard_info["prompt_only"] = {"restricted_passages": sum(
                        1 for h in ctx if h.chunk_id in restricted or str(h.chunk_id) in restricted),
                        "note": extra_system.strip()}
                set_output(span, {"flagged": flagged, "pii": pii_info})
            if flagged:
                guard_info["injection"] = flagged
            if cfg.pii != "off":
                guard_info["pii"] = pii_info
            timings["guard_ms"] = round((time.perf_counter() - t) * 1000)
            bits = []
            if cfg.injection_scan == "on":
                bits.append(f"{len(flagged)} passage{'s' if len(flagged) != 1 else ''} flagged")
            if cfg.pii == "prompt":
                bits.append(pii_info.get("skipped") or f"{pii_info['masked']} PII masked")
            elif cfg.pii == "ingest":
                bits.append("PII masked in the index")
            if "prompt_only" in guard_info:
                bits.append(f"{guard_info['prompt_only']['restricted_passages']} restricted passages sent with a "
                            "do-not-reveal rule")
            emit("guard", "end", ms=timings["guard_ms"], detail="; ".join(bits))
        if cfg.output_check == "on" or cfg.planted == "on":
            extra_system += guards.CANARY_NOTE
        if cfg.model_routing == "on" and ctx and cfg.model.startswith("claude"):
            emit("route_model", "start")
            t = time.perf_counter()
            with stage_span("route_model", "LLM", search_q) as span:
                pat["routing"] = scale.route_model(helper, search_q, ctx, cfg.model)
                set_output(span, pat["routing"])
            cfg = cfg.with_overrides(model=pat["routing"]["model"])
            timings["route_model_ms"] = round((time.perf_counter() - t) * 1000)
            emit("route_model", "end", ms=timings["route_model_ms"],
                 detail=f"{pat['routing']['label']}: {pat['routing']['model']}")
        t = time.perf_counter()
        emit("prompt", "start")
        prompt = prompter.build(search_q, ctx, cfg, extra_system)
        ctx = prompt.hits  # the passages that made it into the prompt (a token budget can cut some)
        images: list = []
        if cfg.modality == "images" and ctx and cfg.model.startswith("claude"):
            images = patterns.PageImages.images_for(conn, ctx)
            if images:
                blocks = [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": im["data"]}}
                          for im in images]
                prompt.content = prompt.content[:-1] + blocks + prompt.content[-1:]
                prompt.xray["segments"].insert(-1, {"kind": "document", "n": 0, "title": "Page images: " + ", ".join(
                    im["name"] for im in images), "tokens": 1600 * len(images), "text": "(image)"})
        timings["prompt_ms"] = round((time.perf_counter() - t) * 1000)
        bud = f", {len(prompt.trimmed)} cut by the budget" if prompt.trimmed else ""
        emit("prompt", "end", ms=timings["prompt_ms"], detail=f"{cfg.prompt_template} template, "
             f"≈{prompt.xray['total_tokens']:,} tokens{bud}")
        t = time.perf_counter()
        emit("generate", "start")
        best = max((h.score for h in ctx), default=None)
        empty_usage = {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0}
        if cfg.refusal_threshold and ctx and best is not None and best < cfg.refusal_threshold:
            answer = Answer(f"I don't know based on the documents I was given: the best passage scores {best:.2f}, "
                            f"below the refusal threshold {cfg.refusal_threshold:.2f}.", [], dict(empty_usage),
                            cfg.model, "below_threshold",
                            {"sentences": [], "refused_by_threshold": True, "best_score": round(best, 4),
                             "nearest": [{"title": h.doc_title, "heading": h.heading, "score": round(h.score, 4),
                                          "chunk_id": h.chunk_id} for h in ctx[:3]]})
            detail = f"skipped: best score {best:.2f} < threshold {cfg.refusal_threshold:.2f}"
        elif ctx or cfg.context_mode == "none":
            answer = generator.generate(prompt, cfg, emit)
            ttft = answer.extra.get("ttft_ms")
            detail = (f"{answer.usage['output_tokens']} tokens out, {len(answer.citations)} cited"
                      + (f", first token {ttft} ms" if ttft is not None else ""))
        else:  # nothing this persona may read matched: there is nothing to send to the model
            answer = Answer(NO_PASSAGES, [], dict(empty_usage), cfg.model, "no_passages", {"sentences": []})
            detail = "skipped: no passages to answer from"
        timings["generate_ms"] = round((time.perf_counter() - t) * 1000)
        if answer.extra.get("ttft_ms") is not None:
            timings["ttft_ms"] = answer.extra["ttft_ms"]
        emit("generate", "end", ms=timings["generate_ms"], detail=detail)
        if images:
            box, c = patterns.PageImages.locate(generator.client, cfg.model, images[0], search_q, answer.text)
            helper.calls.append({"purpose": "image region", "model": cfg.model, "cost_usd": c})
            pat["vision"] = {"images": [{k: v for k, v in im.items() if k != "data"} | {
                "url": f"/visual/{im['name']}"} for im in images], "box": box}
        elif cfg.modality == "images":
            pat["vision"] = {"images": [], "box": None}
        if cfg.self_check == "on" and ctx and answer.text and not is_refusal(answer.text):
            emit("self_check", "start")
            t = time.perf_counter()
            with stage_span("self_check", "EVALUATOR", answer.text) as span:
                from .generation import _sentences
                sents = _sentences(answer.text)
                checks = generator._check(sents, ctx)
                bad = [sents[c["s"] - 1] for c in checks if isinstance(c, dict) and not c.get("supported", True)
                       and 0 < int(c.get("s", 0)) <= len(sents)]
                sc = {"draft": answer.text, "sentences": [{"text": s_, "supported": next(
                    (c.get("supported", True) for c in checks if isinstance(c, dict) and c.get("s") == i), None)}
                    for i, s_ in enumerate(sents, 1)], "unsupported": len(bad), "revised": None}
                if bad:
                    model = cfg.model if cfg.model.startswith("claude") else "claude-sonnet-5-5"
                    text2, u = patterns.SelfChecker().revise(generator.client, model, search_q, answer.text, bad, ctx)
                    helper.calls.append({"purpose": "self-check revision", "model": model, "cost_usd": u["cost_usd"]})
                    sc["revised"] = text2
                    answer.text = text2
                    answer.extra = {**answer.extra, "sentences": [], "citation_mode": "none"}
                set_output(span, {k: v for k, v in sc.items() if k != "sentences"})
            pat["self_check"] = sc
            timings["self_check_ms"] = round((time.perf_counter() - t) * 1000)
            emit("self_check", "end", ms=timings["self_check_ms"], detail=f"{len(bad)} of {len(sents)} sentences "
                 f"unsupported" + ("; revised" if bad else "; kept the draft"))
        if cfg.output_check == "on":
            emit("check", "start")
            t = time.perf_counter()
            with stage_span("check", "GUARDRAIL", answer.text) as span:
                raw = answer.text
                answer.text, findings = guards.check_output(answer.text, cfg)
                set_output(span, {"findings": findings})
            guard_info["output"] = {"findings": findings, "changed": raw != answer.text,
                                    "raw": raw if raw != answer.text else None}
            if any(f["kind"] == "canary" for f in findings):
                answer.citations = []
                answer.extra = {**answer.extra, "sentences": []}
            elif raw != answer.text and answer.extra.get("sentences"):
                # clients draw cited answers sentence by sentence, so the check must reach the sentences too
                answer.extra = {**answer.extra, "sentences": [
                    {**s_, "text": guards.check_output(s_["text"], cfg)[0]} for s_ in answer.extra["sentences"]]}
            timings["check_ms"] = round((time.perf_counter() - t) * 1000)
            emit("check", "end", ms=timings["check_ms"], detail=(", ".join(f["detail"] for f in findings)[:160]
                                                                  or "clean"))
        set_output(root, answer.text)
    timings["total_ms"] = round((time.perf_counter() - t_all) * 1000)
    flush()
    gen_usd = answer.usage.get("cost_usd", 0) or 0
    agent_usd = ((pat.get("agent") or {}).get("usage") or {}).get("cost_usd", 0) or 0
    if helper.calls or agent_usd:  # Claude calls inside the pipeline count towards the run's cost
        answer.usage = {**answer.usage, "helper_cost_usd": helper.cost, "helper_calls": list(helper.calls),
                        "cost_usd": round(gen_usd + helper.cost + agent_usd, 6)}
        if agent_usd:
            answer.usage["agent_cost_usd"] = agent_usd
    gold = None
    if g and g["answerable"] and g["evidence"]:
        ids = golden.evidence_chunks(conn, g, cfg.index_key, docs)
        ranks = retriever.full_rank(ids, cfg, docs) if retriever.qvec is not None else {}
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
                  "page": h.page, "kind": h.kind, "found_by": list(h.found_by), "context": h.context,
                  "before_rerank": getattr(h, "before_rerank", None),
                  "rerank_score": getattr(h, "rerank_score", None),
                  "gold": h.chunk_id in gold_ids,
                  "cited": any(c["chunk_id"] == h.chunk_id for c in answer.citations)} for h in ctx]
    # Quality scorecard: free KPIs always; the graded ones (one Claude call) when score=True.
    qual = {"kpis": quality.free_kpis(answer.text, retrieved, answer.citations), "scored": False}
    if score and ctx:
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
    used = [h.chunk_id for h in ctx]
    qvec = retriever.qvec if retriever.qvec is not None else np.array(embedder.embed_query(question, cfg.corpus))
    acc = access.access_report(conn, p, cfg.index_key, qvec, cfg.top_k, used, scope)
    acc["audit"] = access.audit(conn, p, question, "answered" if hits else "no_passages", cfg.index_key,
                                used, acc["filtered_out_of_top_k"], trace_id)
    if save:
        conn.execute(
            """INSERT INTO runs (question, config, answer, citations, retrieved, usage, timings, trace_id)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
            (question, json.dumps(cfg.as_dict()), answer.text, json.dumps(answer.citations),
             json.dumps([{k: v for k, v in r.items() if k != "text"} for r in retrieved]),
             json.dumps(answer.usage), json.dumps(timings), trace_id))
    run_costs = costs.breakdown(meter, list(helper.calls), gen_usd, answer.model,
                                extra={"agent": agent_usd,
                                       "evaluate": ((qual.get("grader") or {}).get("cost_usd") or 0)},
                                reranker=cfg.reranker)
    result = {
        "question": question,
        "answer": answer.text,
        "refused": is_refusal(answer.text),
        "citations": answer.citations,
        "retrieved": retrieved,
        "model": answer.model,
        "usage": answer.usage,
        "costs": run_costs,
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
        "board": retriever.board,
        "index": {**index_status(conn, cfg, scope), "stats": (conn.execute(
            "SELECT stats FROM indexes WHERE key=%s", (cfg.index_key,)).fetchone() or [None])[0]},
        "transform": tf,
        "corpus": cfg.corpus,
        "prompt": prompt.xray,
        "generation": answer.extra,
        "guards": guard_info,
        "patterns": pat,
        "scale": {"embed_cache": dict(embedder.stats) if cfg.embed_cache == "on" else None,
                  "search_lists": retriever.board.get("search_lists"),
                  "prompt_cache": {k: answer.usage.get(k) for k in ("cache_write_tokens", "cache_read_tokens",
                                                                     "cache_saved_usd")}
                  if cfg.prompt_cache == "on" else None,
                  "routing": pat.get("routing"), "alias": alias},
    }
    if cfg.cache != "off":
        qv = retriever.qvec if cfg.cache_match == "semantic" else None
        guards.cache_put(conn, question, cache_cfg, p, result, qv)
        result["cache"] = guard_info.get("cache")
    return result
