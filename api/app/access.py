"""Who may read what: personas, access labels, row-level security and the audit log.

The rule the lab teaches: permissions are enforced in the retrieval query, before ranking,
never by asking the model to keep a secret. Every chunk carries its document's access labels
(`tenant`, `access_groups`). Retrieval runs inside `as_persona()`, which switches to the
`lab_reader` role and sets the persona's claims as transaction-local settings; the row-level
security policy on `chunks` and `documents` then hides every row the persona may not read.
`lab_reader` is not a superuser and does not own the tables, so the app cannot skip the
policy even by mistake. With no claims set, the policy matches nothing (fail closed)."""
from __future__ import annotations

import fnmatch
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path

import yaml

from .config import SETTINGS

READER_ROLE = "lab_reader"
ACCESS_DIR = Path(SETTINGS.corpus_dir).parent / "access"

# The visibility test, written once. The policy reads the claims from settings; the
# admin-side queries (Access view, "see as admin") pass the same claims as parameters.
_POLICY = """tenant IS NOT NULL
             AND tenant = nullif(current_setting('app.tenant', true), '')
             AND access_groups && coalesce(string_to_array(nullif(current_setting('app.groups', true), ''), ','),
                                           '{}'::text[])"""


@dataclass(frozen=True)
class Persona:
    id: str
    name: str
    groups: tuple[str, ...]
    tenant: str | None
    shows: str = ""

    @property
    def has_identity(self) -> bool:
        return bool(self.tenant) and bool(self.groups)

    def as_dict(self) -> dict:
        return {**asdict(self), "groups": list(self.groups), "has_identity": self.has_identity}


class UnknownPersona(ValueError):
    pass


def _load(name: str) -> dict:
    return yaml.safe_load((ACCESS_DIR / name).read_text(encoding="utf-8")) or {}


def personas() -> dict[str, Persona]:
    data = _load("personas.yml")
    return {p["id"]: Persona(p["id"], p["name"], tuple(p.get("groups") or ()), p.get("tenant"), p.get("shows", ""))
            for p in data["personas"]}


def default_persona_id() -> str:
    return _load("personas.yml").get("default", "employee")


def get_persona(pid: str | None) -> Persona:
    """Every request resolves its persona here. A signed-in non-admin account is pinned to its
    own persona, whatever the request asks for (see auth.py)."""
    from .auth import pinned_persona
    all_ = personas()
    pid = pinned_persona() or pid or default_persona_id()
    if pid not in all_:
        raise UnknownPersona(f"unknown persona {pid!r}; choose from {sorted(all_)}")
    return all_[pid]


# ---------------------------------------------------------------- labels

def label_for(slug: str, rules: dict | None = None, conn=None) -> dict:
    """The access label of a document: tenant, groups, and the rule that set them.
    A label set by hand on the document (label_overrides, from the Data or Build tab) wins over
    labels.yml; pass `conn` to look it up, or `rules["_overrides"]` when labelling many at once."""
    rules = rules or _load("labels.yml")
    overrides = rules.get("_overrides")
    if overrides is None and conn is not None:
        row = conn.execute("SELECT tenant, groups, note FROM label_overrides WHERE slug=%s", (slug,)).fetchone()
        overrides = {slug: row} if row else {}
    if overrides and slug in overrides:
        t, g, note = overrides[slug]
        return {"tenant": t, "groups": list(g), "rule": f"set by hand{': ' + note if note else ''}"}
    for r in rules.get("rules", []):
        if fnmatch.fnmatch(slug, r["match"]):
            return {"tenant": r.get("tenant", rules["default"]["tenant"]), "groups": list(r["groups"]),
                    "rule": f"{r['match']}: {r.get('why', '')}".strip(": ")}
    d = rules["default"]
    return {"tenant": d["tenant"], "groups": list(d["groups"]), "rule": "default label"}


def init_access(conn) -> None:
    """Label columns, the reader role, the row-level security policies and the audit log."""
    conn.execute(
        f"""
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS tenant TEXT;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS access_groups TEXT[] NOT NULL DEFAULT '{{}}';
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS access_rule TEXT;
        ALTER TABLE chunks ADD COLUMN IF NOT EXISTS tenant TEXT;
        ALTER TABLE chunks ADD COLUMN IF NOT EXISTS access_groups TEXT[] NOT NULL DEFAULT '{{}}';
        CREATE INDEX IF NOT EXISTS chunks_access ON chunks USING gin (access_groups);

        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{READER_ROLE}') THEN
            CREATE ROLE {READER_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS;
          END IF;
        END $$;
        GRANT USAGE ON SCHEMA public TO {READER_ROLE};
        GRANT SELECT ON documents, chunks TO {READER_ROLE};

        ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
        ALTER TABLE chunks ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS persona_read ON documents;
        DROP POLICY IF EXISTS persona_read ON chunks;
        CREATE POLICY persona_read ON documents FOR SELECT TO {READER_ROLE} USING ({_POLICY});
        CREATE POLICY persona_read ON chunks FOR SELECT TO {READER_ROLE} USING ({_POLICY});

        CREATE TABLE IF NOT EXISTS label_overrides (   -- labels set by hand; they win over labels.yml
            slug TEXT PRIMARY KEY,
            tenant TEXT NOT NULL,
            groups TEXT[] NOT NULL,
            note TEXT,
            set_at TIMESTAMPTZ DEFAULT now()
        );

        CREATE TABLE IF NOT EXISTS audit_log (
            id SERIAL PRIMARY KEY,
            at TIMESTAMPTZ DEFAULT now(),
            persona TEXT NOT NULL,
            groups TEXT[] NOT NULL,
            tenant TEXT,
            question TEXT NOT NULL,
            decision TEXT NOT NULL,            -- answered | no_passages | blocked
            index_key TEXT,
            chunks_used INT[] NOT NULL DEFAULT '{{}}',
            chunks_filtered INT[] NOT NULL DEFAULT '{{}}',
            trace_id TEXT
        );
        """)
    conn.execute("ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS username TEXT")  # the signed-in account


def apply_labels(conn) -> dict:
    """Set every document's label from labels.yml, then copy labels onto its chunks."""
    rules = _load("labels.yml")
    rules["_overrides"] = {r[0]: (r[1], r[2], r[3]) for r in conn.execute(
        "SELECT slug, tenant, groups, note FROM label_overrides").fetchall()}
    changed = 0
    for doc_id, slug, tenant, groups in conn.execute(
            "SELECT id, slug, tenant, access_groups FROM documents").fetchall():
        lab = label_for(slug, rules)
        if tenant != lab["tenant"] or list(groups or []) != lab["groups"]:
            changed += 1
        conn.execute("UPDATE documents SET tenant=%s, access_groups=%s, access_rule=%s WHERE id=%s",
                     (lab["tenant"], lab["groups"], lab["rule"], doc_id))
    synced = conn.execute(
        """UPDATE chunks c SET tenant = d.tenant, access_groups = d.access_groups
           FROM documents d WHERE d.id = c.doc_id
             AND (c.tenant IS DISTINCT FROM d.tenant OR c.access_groups IS DISTINCT FROM d.access_groups)""").rowcount
    conn.execute("""UPDATE summaries s SET tenant = d.tenant, access_groups = d.access_groups
                    FROM documents d WHERE d.id = s.doc_id
                      AND (s.tenant IS DISTINCT FROM d.tenant OR s.access_groups IS DISTINCT FROM d.access_groups)""")
    return {"documents_relabelled": changed, "chunks_synced": synced}


def known_scopes() -> dict:
    """The tenants and access groups a label may use: every one a persona holds or labels.yml names."""
    tenants, groups = set(), set()
    for p in personas().values():
        if p.tenant:
            tenants.add(p.tenant)
        groups.update(p.groups)
    rules = _load("labels.yml")
    tenants.add(rules["default"]["tenant"])
    groups.update(rules["default"]["groups"])
    for r in rules.get("rules", []):
        if r.get("tenant"):
            tenants.add(r["tenant"])
        groups.update(r["groups"])
    return {"tenants": sorted(tenants), "groups": sorted(groups)}


def set_label(conn, slug: str, tenant: str | None, groups: list[str] | None, note: str | None = None) -> dict:
    """Set a document's access label by hand (tenant and groups), or with tenant None clear the hand-set
    label so labels.yml decides again. The document, its chunks in every index and its summaries change
    in one transaction, and cached answers built from the document are dropped, so no reader keeps an
    answer they could not get now."""
    if tenant is not None:
        scopes = known_scopes()
        if tenant not in scopes["tenants"]:
            raise ValueError(f"unknown tenant {tenant!r}; choose from {scopes['tenants']}")
        groups = sorted(set(groups or []))
        if not groups:
            raise ValueError("choose at least one group; a document no group may read is invisible to everyone")
        bad = [g for g in groups if g not in scopes["groups"]]
        if bad:
            raise ValueError(f"unknown group {bad[0]!r}; choose from {scopes['groups']}")
    with conn.transaction():
        doc = conn.execute("SELECT id FROM documents WHERE slug=%s", (slug,)).fetchone()
        if not doc:
            raise LookupError(f"no document {slug!r}")
        if tenant is None:
            conn.execute("DELETE FROM label_overrides WHERE slug=%s", (slug,))
        else:
            conn.execute("""INSERT INTO label_overrides (slug, tenant, groups, note) VALUES (%s, %s, %s, %s)
                            ON CONFLICT (slug) DO UPDATE SET tenant=EXCLUDED.tenant, groups=EXCLUDED.groups,
                                                             note=EXCLUDED.note, set_at=now()""",
                         (slug, tenant, groups, note))
        lab = label_for(slug, conn=conn)
        conn.execute("UPDATE documents SET tenant=%s, access_groups=%s, access_rule=%s WHERE id=%s",
                     (lab["tenant"], lab["groups"], lab["rule"], doc[0]))
        chunks = conn.execute("UPDATE chunks SET tenant=%s, access_groups=%s WHERE doc_id=%s",
                              (lab["tenant"], lab["groups"], doc[0])).rowcount
        conn.execute("UPDATE summaries SET tenant=%s, access_groups=%s WHERE doc_id=%s",
                     (lab["tenant"], lab["groups"], doc[0]))
        cached = conn.execute("DELETE FROM answer_cache WHERE %s = ANY(doc_slugs)", (slug,)).rowcount
    readers = [p.name for p in personas().values()
               if p.tenant and p.tenant == lab["tenant"] and set(p.groups) & set(lab["groups"])]
    return {**lab, "slug": slug, "chunks_updated": chunks, "cached_answers_dropped": cached, "readers": readers}


# ---------------------------------------------------------------- enforcement

@contextmanager
def as_persona(conn, p: Persona):
    """Run the enclosed queries as `lab_reader` with the persona's claims. Everything the
    persona may not read is invisible to them: the policy filters inside the query."""
    with conn.transaction():
        conn.execute(f"SET LOCAL ROLE {READER_ROLE}")
        conn.execute("SELECT set_config('app.tenant', %s, true), set_config('app.groups', %s, true)",
                     (p.tenant or "", ",".join(p.groups)))
        yield conn


def why_hidden(p: Persona, tenant: str | None, groups: list[str], rule: str | None) -> str:
    if not p.has_identity:
        return "no identity: the request carries no tenant or groups"
    if tenant != p.tenant:
        return f"tenant {tenant} ≠ your tenant {p.tenant}"
    return (f"needs one of [{', '.join(groups)}]; {p.name} has [{', '.join(p.groups)}]"
            + (f" (rule {rule})" if rule else ""))


def access_report(conn, p: Persona, index_key: str, qvec, top_k: int, used: list[int],
                  docs: list[str] | None = None) -> dict:
    """What the persona could and could not see for this question. Runs as the table owner
    (admin side), which the policy does not apply to: this is the demo's "see as admin"."""
    scope, sp = ("AND d.slug = ANY(%s)", [docs]) if docs else ("", [])
    visible = "(c.tenant = %s AND c.access_groups && %s::text[])"
    vp = [p.tenant, list(p.groups)]
    total, allowed = conn.execute(
        f"""SELECT count(*), count(*) FILTER (WHERE {visible}) FROM chunks c JOIN documents d ON d.id = c.doc_id
            WHERE c.index_key = %s {scope}""", [*vp, index_key, *sp]).fetchone()
    by_doc = conn.execute(
        f"""SELECT d.slug, d.title, d.tenant, d.access_groups, d.access_rule, count(*)
            FROM chunks c JOIN documents d ON d.id = c.doc_id
            WHERE c.index_key = %s {scope} AND NOT {visible}
            GROUP BY d.slug, d.title, d.tenant, d.access_groups, d.access_rule ORDER BY count(*) DESC""",
        [index_key, *sp, *vp]).fetchall()
    # The top-k an all-access search would have returned, marking what the policy removed.
    rows = conn.execute(
        f"""SELECT c.id, d.slug, d.title, c.heading, c.text, 1 - (c.embedding <=> %s) AS score,
                   d.tenant, d.access_groups, d.access_rule, {visible} AS ok
            FROM chunks c JOIN documents d ON d.id = c.doc_id
            WHERE c.index_key = %s {scope}
            ORDER BY c.embedding <=> %s LIMIT %s""",
        [qvec, *vp, index_key, *sp, qvec, top_k]).fetchall()
    unfiltered = [{"rank": i + 1, "chunk_id": r[0], "doc": r[1], "title": r[2], "heading": r[3] or "",
                   "text": r[4], "score": round(float(r[5]), 4), "visible": bool(r[9]),
                   "used": r[0] in used,
                   "why_hidden": None if r[9] else why_hidden(p, r[6], list(r[7]), r[8])}
                  for i, r in enumerate(rows)]
    return {
        "persona": p.as_dict(),
        "chunks_in_index": total,
        "chunks_allowed": allowed,
        "chunks_hidden": total - allowed,
        "hidden_documents": [{"doc": r[0], "title": r[1], "tenant": r[2], "groups": list(r[3]), "rule": r[4],
                              "chunks": r[5], "why": why_hidden(p, r[2], list(r[3]), r[4])} for r in by_doc],
        "unfiltered_top_k": unfiltered,
        "filtered_out_of_top_k": [u["chunk_id"] for u in unfiltered if not u["visible"]],
        "enforcement": "Postgres row-level security on chunks and documents, as role "
                       f"{READER_ROLE}, before ranking",
    }


def audit(conn, p: Persona, question: str, decision: str, index_key: str | None = None,
          used: list[int] | None = None, filtered: list[int] | None = None,
          trace_id: str | None = None) -> dict:
    from .auth import current_user
    u = current_user.get()
    row = conn.execute(
        """INSERT INTO audit_log (persona, groups, tenant, question, decision, index_key, chunks_used,
                                  chunks_filtered, trace_id, username)
           VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id, at""",
        (p.id, list(p.groups), p.tenant, question, decision, index_key, used or [], filtered or [],
         trace_id, u.username if u else None)).fetchone()
    return {"id": row[0], "at": row[1].isoformat(), "persona": p.id, "groups": list(p.groups),
            "tenant": p.tenant, "question": question, "decision": decision, "chunks_used": used or [],
            "chunks_filtered": filtered or [], "trace_id": trace_id}


def recent_audit(conn, limit: int = 50) -> list[dict]:
    rows = conn.execute(
        """SELECT id, at, persona, groups, tenant, question, decision, index_key, chunks_used,
                  chunks_filtered, trace_id, username FROM audit_log ORDER BY id DESC LIMIT %s""", (limit,)).fetchall()
    keys = ["id", "at", "persona", "groups", "tenant", "question", "decision", "index_key", "chunks_used",
            "chunks_filtered", "trace_id", "username"]
    return [dict(zip(keys, r)) | {"at": r[1].isoformat()} for r in rows]


def labels_summary(conn) -> list[dict]:
    rows = conn.execute("""SELECT slug, title, tenant, access_groups, access_rule FROM documents
                           ORDER BY access_groups::text, slug""").fetchall()
    return [{"doc": r[0], "title": r[1], "tenant": r[2], "groups": list(r[3]), "rule": r[4]} for r in rows]



VIEWER_ROLE = "lab_viewer"


def init_viewer(conn) -> None:
    """A read-only login for the raw-data viewer (Adminer). It sees every row (BYPASSRLS: the point is
    to look at what is stored, restricted rows included) and can change nothing. Created only when
    VIEWER_DB_PASSWORD is set; the password is never logged."""
    import os
    from psycopg import sql
    password = os.environ.get("VIEWER_DB_PASSWORD", "")
    if not password:
        return
    conn.execute(f"""
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{VIEWER_ROLE}') THEN
            CREATE ROLE {VIEWER_ROLE} LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
          END IF;
        END $$;""")
    conn.execute(sql.SQL("ALTER ROLE {} WITH LOGIN BYPASSRLS PASSWORD {}").format(
        sql.Identifier(VIEWER_ROLE), sql.Literal(password)))
    conn.execute(f"""
        ALTER ROLE {VIEWER_ROLE} SET default_transaction_read_only = on;
        GRANT CONNECT ON DATABASE rag TO {VIEWER_ROLE};
        GRANT USAGE ON SCHEMA public TO {VIEWER_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO {VIEWER_ROLE};
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO {VIEWER_ROLE};""")
