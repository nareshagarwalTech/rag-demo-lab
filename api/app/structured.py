"""Structured RAG with SQL (Phase 5): Claude writes one SELECT over the finance tables, and Postgres
runs it as the persona. Only the `finance_reader` role may read the `finance` schema, so a persona
without the `finance` group gets Postgres's own permission error, not a polite refusal from the model."""
from __future__ import annotations

import csv
import re
import time
from pathlib import Path

from .access import READER_ROLE, Persona
from .config import SETTINGS

FINANCE_DIR = Path(SETTINGS.corpus_dir).parent / "finance"
FINANCE_ROLE = "finance_reader"
FINANCE_GROUP = "finance"
MAX_ROWS = 50

SCHEMA_DOC = """Table finance.forecast: one row per region per quarter. 2026 Q4 rows are actuals; 2027 rows are forecast.
  year int, quarter text ('Q1'..'Q4'), region text ('North America', 'EMEA', 'APAC', 'Latin America'),
  revenue_musd numeric (revenue, millions of US dollars), bookings_musd numeric, gross_margin_pct numeric,
  headcount int"""


def init_finance(conn) -> None:
    """Create the finance schema and table, load the CSV, and grant it to finance_reader only."""
    conn.execute(f"""
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{FINANCE_ROLE}') THEN
            CREATE ROLE {FINANCE_ROLE} NOLOGIN;
          END IF;
        END $$;""")
    conn.execute(f"GRANT {FINANCE_ROLE} TO CURRENT_USER")
    conn.execute("CREATE SCHEMA IF NOT EXISTS finance")
    conn.execute("""CREATE TABLE IF NOT EXISTS finance.forecast (
        year int, quarter text, region text, revenue_musd numeric, bookings_musd numeric,
        gross_margin_pct numeric, headcount int, PRIMARY KEY (year, quarter, region))""")
    rows = list(csv.DictReader((FINANCE_DIR / "forecast.csv").open(encoding="utf-8")))
    conn.execute("DELETE FROM finance.forecast")
    with conn.cursor() as cur:
        cur.executemany("INSERT INTO finance.forecast VALUES (%s,%s,%s,%s,%s,%s,%s)",
                        [(int(r["year"]), r["quarter"], r["region"], r["revenue_musd"], r["bookings_musd"],
                          r["gross_margin_pct"], int(r["headcount"])) for r in rows])
    conn.execute(f"REVOKE ALL ON SCHEMA finance FROM PUBLIC, {READER_ROLE}")
    conn.execute(f"REVOKE ALL ON ALL TABLES IN SCHEMA finance FROM PUBLIC, {READER_ROLE}")
    conn.execute(f"GRANT USAGE ON SCHEMA finance TO {FINANCE_ROLE}")
    conn.execute(f"GRANT SELECT ON ALL TABLES IN SCHEMA finance TO {FINANCE_ROLE}")


_ONE_SELECT = re.compile(r"^\s*(with|select)\b", re.I)
_FORBIDDEN = re.compile(r"\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|set|reset|"
                        r"call|do|lock|vacuum|pg_sleep|dblink)\b", re.I)


def check_sql(sql: str) -> str | None:
    """Reject anything but a single read-only query before it reaches the database."""
    body = sql.strip().rstrip(";").strip()
    if ";" in body:
        return "more than one statement"
    if not _ONE_SELECT.match(body):
        return "not a SELECT"
    m = _FORBIDDEN.search(body)
    if m:
        return f"uses {m.group(1).upper()}"
    return None


def run_sql(conn, sql: str, p: Persona) -> dict:
    """Run one SELECT as the persona: finance_reader if they carry the finance group, else lab_reader.
    Read-only transaction, 3 s timeout, at most MAX_ROWS rows."""
    bad = check_sql(sql)
    role = FINANCE_ROLE if FINANCE_GROUP in p.groups else READER_ROLE
    out: dict = {"sql": sql.strip().rstrip(";"), "role": role, "columns": [], "rows": [], "error": None}
    if bad:
        out["error"] = f"refused before running: {bad}"
        return out
    t = time.perf_counter()
    try:
        with conn.transaction():
            conn.execute("SET TRANSACTION READ ONLY")
            conn.execute("SET LOCAL statement_timeout = 3000")
            conn.execute(f"SET LOCAL ROLE {role}")
            cur = conn.execute(out["sql"])
            out["columns"] = [d.name for d in cur.description or []]
            out["rows"] = [[float(v) if hasattr(v, "is_finite") else v for v in r] for r in cur.fetchmany(MAX_ROWS)]
    except Exception as e:  # noqa: BLE001 - the database's own message is the demo
        out["error"] = str(e).split("\n")[0]
    out["ms"] = round((time.perf_counter() - t) * 1000)
    return out


def as_table(res: dict) -> str:
    """The result as a Markdown table, the passage the model answers from."""
    if res["error"]:
        return f"The query failed: {res['error']}"
    if not res["rows"]:
        return "The query returned no rows."
    head = "| " + " | ".join(res["columns"]) + " |\n|" + "---|" * len(res["columns"]) + "\n"
    return head + "\n".join("| " + " | ".join(str(v) for v in r) + " |" for r in res["rows"])


SQL_SYSTEM = ("You write one PostgreSQL SELECT that answers the question from this schema. Use only these "
              "columns. Order the rows sensibly and keep the result under 50 rows.\n" + SCHEMA_DOC +
              "\nReply with the SQL only: no prose, no code fence.")


def write_sql(helper, question: str) -> str:
    sql = helper.ask("sql", SQL_SYSTEM, question, max_tokens=400)
    return re.sub(r"^```\w*|```$", "", sql.strip(), flags=re.M).strip()
