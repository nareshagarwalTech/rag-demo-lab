"""Postgres + pgvector: documents, chunk indexes (one per chunking + embedding config), runs, evals.

Several indexes live side by side so two configs can be compared without rebuilding.
Each chunk row carries its index_key; retrieval filters on it. The embedding column has
no fixed dimension so models with different sizes can share the table. At lab scale
(a few thousand chunks per index) exact search takes milliseconds; approximate indexes
(HNSW, IVF, quantization) are their own module (M4/M16)."""
import json

import psycopg
from pgvector.psycopg import register_vector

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
        """
    )


def upsert_document(conn, slug, title, url, content, source="handbook", kind="md", meta=None) -> int:
    """Insert or update a document. If its text changed, its chunks in every index are dropped."""
    row = conn.execute("SELECT id, content FROM documents WHERE slug=%s", (slug,)).fetchone()
    if row:
        if row[1] != content:
            conn.execute("DELETE FROM chunks WHERE doc_id=%s", (row[0],))
        conn.execute("""UPDATE documents SET title=%s, url=%s, content=%s, source=%s, kind=%s, meta=%s
                        WHERE id=%s""", (title, url, content, source, kind, json.dumps(meta or {}), row[0]))
        return row[0]
    return conn.execute(
        """INSERT INTO documents (slug, title, url, content, source, kind, meta)
           VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
        (slug, title, url, content, source, kind, json.dumps(meta or {}))).fetchone()[0]
