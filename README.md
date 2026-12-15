# RAG demo lab — phase 1

A glass-box RAG lab (plan: <https://claude.ai/artifact/3pKRB9sWyCo1h558GopCFu>). Phase 1 is the
**Policy desk** use case with the POC preset: one handbook corpus, a naive pipeline, a 30-question
tagged golden set, and every stage traced in Arize Phoenix.

```
parse → chunk (heading-aware, ≤1800 chars / 200 overlap) → embed (Qwen3-Embedding 0.6B, Ollama)
      → index (Postgres + pgvector, HNSW) → retrieve (dense top-5)
      → assemble (chunks as document blocks) → generate + cite (Claude Sonnet 5.5, citations API)
```

## Run it

Ollama runs natively on the Mac (Homebrew service, uses the GPU); everything else is Docker Compose.

```bash
brew services start ollama && ollama pull qwen3-embedding:0.6b   # once
cp .env.example .env    # then put your ANTHROPIC_API_KEY in .env
docker compose up -d --build
curl -X POST localhost:8000/ingest                # 26 pages → 686 chunks, ~30 s (?chunker=fixed for the old way)
scripts/ask.sh "How many weeks of paid parental leave does GitLab provide?"
docker compose exec api python -m app.eval_retrieval   # golden-set retrieval metrics, no LLM calls
docker compose exec api python -m app.check_chunks     # are chunk heading labels true? (--chunker fixed to compare)
```

| Service | URL (this Mac only) |
|---|---|
| Lab API (FastAPI, docs at `/docs`) | http://localhost:8000 |
| Arize Phoenix traces (project `rag-demo-lab`) | http://localhost:6006 |
| Postgres + pgvector (`rag`/`rag`) | localhost:5433 |

All ports are published on 127.0.0.1 only. Phoenix runs with auth off, which is Phoenix's own
default for loopback; turn `PHOENIX_ENABLE_AUTH` back on before exposing it anywhere else.

## Layout

- `api/app/stages.py` — the stage engine: one small class per stage, each emitting an OpenInference span
- `api/app/pipeline.py` — ingestion and query pipelines; every run is also written to the `runs` table
- `api/app/config.py` — `RunConfig`: a run is a config plus a question. Later phases add switches here
- `api/app/eval_retrieval.py` — recall@k, hit@k and MRR on the golden set, sliced by tag
- `data/handbook/` — 26 GitLab Handbook pages (CC BY-SA 4.0, see `LICENSE`), pinned to the commit in `COMMIT`; refetch with `scripts/fetch_handbook.sh`
- `data/golden/policy_desk.jsonl` — 30 questions: expected answer, evidence as *(doc, verbatim quote)*, and tags

Evidence is stored as quotes, not chunk ids, so the golden set survives any change of chunking.

## Golden set

| Tag | Questions |
|---|---|
| single-hop | 10 |
| keyword-exact | 6 |
| paraphrase | 6 |
| multi-hop | 4 |
| unanswerable | 4 |
| numeric (secondary tag) | 5 |

The conflicting-versions, restricted and injection tags need planted documents (edited policy pages,
an HR-only page, a poisoned page); they arrive with the modules that test them (M12, M14).

## Chunking: heading-aware (default) vs fixed

`CHUNKER=heading` splits on Markdown headings, so each chunk sits inside one section and is labelled
with that section's full heading path. Small child sections merge into their parent's chunk while
they fit, and long sections are cut into overlapping windows that keep the section's label.
`CHUNKER=fixed` (the first version) cuts 1,800-character windows and labels each with the heading in force
where it starts, so a chunk that runs into the next section keeps the old label: that produced
citations like UK maternity leave labelled "Bike to Work/Tax Saver Commuter Scheme".

| | fixed | heading |
|---|---|---|
| Chunks | 420 | 686 |
| Median size | 1,795 chars | 928 chars |
| Chunks with a wrong heading label (`app.check_chunks`) | 295 (70%) | 0 |

## Retrieval baseline (dense top-5, 26 answerable questions)

| Tag | recall@5 fixed | recall@5 heading | MRR fixed | MRR heading |
|---|---|---|---|---|
| keyword-exact | 0.83 | 1.00 | 0.83 | 0.92 |
| multi-hop | 0.75 | 0.75 | 1.00 | 0.88 |
| numeric | 0.70 | 0.90 | 0.80 | 1.00 |
| paraphrase | 1.00 | 0.83 | 0.87 | 0.83 |
| single-hop | 1.00 | 1.00 | 0.63 | 0.72 |
| **all** | **0.92** | **0.92** | **0.79** | **0.81** |

Heading-aware chunking fixed the mileage-rate miss (pd-15, now rank 1) and lost the vacation-cap
question (pd-20, gold chunk at rank 10 behind per-country "Time Off" sections that look alike).
That second one is a ranking problem for hybrid search and reranking (M5, M6), not a chunking one.

## Decisions

- **Plain Python core, LangGraph later (2026-12-15).** The pipeline stays hand-written (`stages.py`,
  `pipeline.py`) so every stage is visible and traced with our own fields. LangGraph comes in later for
  the modules whose shape is a loop or branch (M7 query transformation, M13 agentic RAG, M15 routing and
  CRAG), and LangChain/LangGraph can appear as one comparison module against the plain pipeline. Phoenix
  stays the tracing backend either way.
