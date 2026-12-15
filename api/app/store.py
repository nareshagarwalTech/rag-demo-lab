"""Postgres + pgvector run store and chunk index."""
import psycopg
from pgvector.psycopg import register_vector

from .config import SETTINGS


def connect() -> psycopg.Connection:
    conn = psycopg.connect(SETTINGS.database_url, autocommit=True)
    conn.execute("CREATE EXTENSION IF NOT EXISTS vector")
    register_vector(conn)
    return conn


def init_schema(conn: psycopg.Connection, dim: int) -> None:
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS documents (
            id SERIAL PRIMARY KEY,
            slug TEXT UNIQUE NOT NULL,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            content TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS chunks (
            id SERIAL PRIMARY KEY,
            doc_id INT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            ord INT NOT NULL,
            heading TEXT,
            text TEXT NOT NULL,
            char_start INT NOT NULL,
            char_end INT NOT NULL,
            embedding vector({dim}) NOT NULL,
            config TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw
            ON chunks USING hnsw (embedding vector_cosine_ops);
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
        """
    )


def reset_corpus(conn: psycopg.Connection) -> None:
    conn.execute("TRUNCATE chunks, documents RESTART IDENTITY")
