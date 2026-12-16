"""Postgres + pgvector: documents, chunk indexes (one per chunking + embedding config), runs, evals.

Several indexes live side by side so two configs can be compared without rebuilding.
Each chunk row carries its index_key; retrieval filters on it. The embedding column has
no fixed dimension so models with different sizes can share the table. At lab scale
(a few thousand chunks per index) exact search takes milliseconds; approximate indexes
(HNSW, IVF, quantization) are their own module (M4/M16)."""
import json

import psycopg
from pgvector.psycopg import register_vector

from .access import READER_ROLE, _POLICY, init_access, label_for
from .config import SETTINGS


def connect() -> psycopg.Connection:
    conn = psycopg.connect(SETTINGS.database_url, autocommit=True)
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    register_vector(conn)
    return conn


def init_schema(conn: psycopg.Connection) -> None:
    # Phase-1 chunk table (one index, fixed 1024 dims, column "config") is replaced; it rebuilds on demand.
    old = conn.execute("""SELECT 1 FROM information_schema.columns
                          WHERE table_name='chunks' AND column_name='config'""").fetchone()
    if old:
        conn.execute("DROP TABLE chunks")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS documents (
            id SERIAL PRIMARY KEY,
            slug TEXT UNIQUE NOT NULL,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            content TEXT NOT NULL
        );
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'handbook';
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'md';
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}';
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

        CREATE TABLE IF NOT EXISTS indexes (
            key TEXT PRIMARY KEY,
            config JSONB NOT NULL,
            built_at TIMESTAMPTZ
        );
        CREATE TABLE IF NOT EXISTS chunks (
            id SERIAL PRIMARY KEY,
            index_key TEXT NOT NULL REFERENCES indexes(key) ON DELETE CASCADE,
            doc_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            ord INT NOT NULL,
            heading TEXT,
            text TEXT NOT NULL,
            char_start INT NOT NULL,
            char_end INT NOT NULL,
            embedding vector NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chunks_index_doc ON chunks (index_key, doc_id);

        CREATE TABLE IF NOT EXISTS runs (
            id SERIAL PRIMARY KEY,
            created_at TIMESTAMPTZ DEFAULT now(),
            question TEXT NOT NULL,
            config JSONB NOT NULL,
            answer TEXT,
            citations JSONB,
            retrieved JSONB,
            usage JSONB,
            timings JSONB,
            trace_id TEXT
        );
        CREATE TABLE IF NOT EXISTS evals (
            id SERIAL PRIMARY KEY,
            created_at TIMESTAMPTZ DEFAULT now(),
            kind TEXT NOT NULL,
            config JSONB NOT NULL,
            summary JSONB NOT NULL,
            rows JSONB NOT NULL
        );
        ALTER TABLE evals ADD COLUMN IF NOT EXISTS golden_set_id INT;
        ALTER TABLE evals ADD COLUMN IF NOT EXISTS docs JSONB;
        ALTER TABLE evals ADD COLUMN IF NOT EXISTS experiment_id INT;
        ALTER TABLE evals ADD COLUMN IF NOT EXISTS config_name TEXT;

        -- A golden set: questions with expected answers and evidence quotes, for a set of documents.
        CREATE TABLE IF NOT EXISTS golden_sets (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            source TEXT NOT NULL DEFAULT 'upload',      -- builtin | upload | drafted
            docs JSONB,                                 -- document slugs it was written for
            questions JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now()
        );

        -- An experiment: documents + golden set + 2-4 named configs, evaluated side by side.
        CREATE TABLE IF NOT EXISTS experiments (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            docs JSONB NOT NULL,
            golden_set_id INT REFERENCES golden_sets(id) ON DELETE SET NULL,
            configs JSONB NOT NULL,                     -- [{"name": ..., "config": {...}}]
            created_at TIMESTAMPTZ DEFAULT now(),
            updated_at TIMESTAMPTZ DEFAULT now()
        );
        """
    )
    init_access(conn)  # access labels, row-level security, audit log
    conn.execute(
        f"""
        ALTER TABLE indexes ADD COLUMN IF NOT EXISTS stats JSONB;
        -- Phase 2. Keyword search: Postgres full-text over heading, context line and text.
        ALTER TABLE chunks ADD COLUMN IF NOT EXISTS context TEXT;      -- contextual retrieval line
        ALTER TABLE chunks ADD COLUMN IF NOT EXISTS page INT;          -- PDF page the chunk starts on
        ALTER TABLE chunks ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS
            (to_tsvector('english', coalesce(heading, '') || ' ' || coalesce(context, '') || ' ' || text)) STORED;
        CREATE INDEX IF NOT EXISTS chunks_tsv ON chunks USING gin (tsv);

        -- One parsed text per (PDF, parser, OCR setting): the parse stage's output, kept so the
        -- parser can be switched without parsing again. documents.content is the default parse.
        CREATE TABLE IF NOT EXISTS doc_versions (
            doc_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            parser TEXT NOT NULL,
            ocr TEXT NOT NULL,
            content TEXT NOT NULL,
            page_starts JSONB,
            meta JSONB NOT NULL DEFAULT '{{}}',
            PRIMARY KEY (doc_id, parser, ocr)
        );
        -- SPLADE vectors (learned sparse), one per chunk, built on first use.
        CREATE TABLE IF NOT EXISTS chunk_sparse (
            chunk_id INT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
            vec sparsevec(30522) NOT NULL,
            top_terms JSONB
        );
        -- Contextual retrieval: the line Claude wrote for a chunk, cached by its text.
        CREATE TABLE IF NOT EXISTS context_cache (
            doc_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            text_md5 TEXT NOT NULL,
            context TEXT NOT NULL,
            PRIMARY KEY (doc_id, text_md5)
        );
        -- RAPTOR-style summaries: one per document (level 1) and one per corpus (level 2), embedded.
        CREATE TABLE IF NOT EXISTS summaries (
            id SERIAL PRIMARY KEY,
            doc_id INT REFERENCES documents(id) ON DELETE CASCADE,
            corpus TEXT NOT NULL,
            level INT NOT NULL,
            embed_model TEXT NOT NULL,
            title TEXT NOT NULL,
            text TEXT NOT NULL,
            embedding vector NOT NULL,
            tenant TEXT,
            access_groups TEXT[] NOT NULL DEFAULT '{{}}'
        );
        GRANT SELECT ON chunk_sparse, summaries TO {READER_ROLE};
        ALTER TABLE summaries ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS persona_read ON summaries;
        CREATE POLICY persona_read ON summaries FOR SELECT TO {READER_ROLE} USING ({_POLICY});
        """)


# Which documents each use case searches. Uploads join the policy desk, as before Phase 2.
# Globex (a second tenant) joins the policy desk too; row-level security keeps the tenants apart.
CORPORA = {"policy": ("handbook", "acme", "upload", "globex"), "ops": ("ops",), "filings": ("filings",),
           "themes": ("themes",), "hotpot": ("hotpot",)}


def corpus_docs(conn, corpus: str, planted: str = "off") -> list[str] | None:
    """The slugs of a corpus ("all": None, meaning every document). The planted attack pages
    (source "attack") join the policy desk only when `planted` is on."""
    if corpus not in CORPORA and corpus != "all":
        return None
    sources = [s for c in (CORPORA if corpus == "all" else {corpus: CORPORA[corpus]}).values() for s in c]
    sources += ["upload"] if corpus == "all" else []
    if planted == "on" and corpus in ("policy", "all"):
        sources.append("attack")
    if corpus == "all" and planted != "on":
        return [r[0] for r in conn.execute("SELECT slug FROM documents WHERE source <> 'attack' ORDER BY id")]
    return [r[0] for r in conn.execute("SELECT slug FROM documents WHERE source = ANY(%s) ORDER BY id",
                                       (sources,)).fetchall()]


def upsert_document(conn, slug, title, url, content, source="handbook", kind="md", meta=None) -> int:
    """Insert or update a document. If its text changed, its chunks in every index are dropped.
    Its access label (tenant, groups) comes from data/access/labels.yml."""
    lab = label_for(slug, conn=conn)
    row = conn.execute("SELECT id, content FROM documents WHERE slug=%s", (slug,)).fetchone()
    if row:
        if row[1] != content:
            conn.execute("DELETE FROM chunks WHERE doc_id=%s", (row[0],))
        conn.execute("""UPDATE documents SET title=%s, url=%s, content=%s, source=%s, kind=%s, meta=%s,
                               tenant=%s, access_groups=%s, access_rule=%s
                        WHERE id=%s""", (title, url, content, source, kind, json.dumps(meta or {}),
                                         lab["tenant"], lab["groups"], lab["rule"], row[0]))
        return row[0]
    return conn.execute(
        """INSERT INTO documents (slug, title, url, content, source, kind, meta, tenant, access_groups, access_rule)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (slug, title, url, content, source, kind, json.dumps(meta or {}), lab["tenant"], lab["groups"],
         lab["rule"])).fetchone()[0]
