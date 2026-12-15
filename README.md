# RAG demo lab

A glass-box RAG lab (plan: <https://claude.ai/artifact/3pKRB9sWyCo1h558GopCFu>). Phase 1 is the
**Policy desk** use case with the POC preset: one handbook corpus, a naive pipeline, a 30-question
tagged golden set, and every stage traced in Arize Phoenix. On top of that sits the **lab UI**: set
two configs side by side, load a document (Markdown or PDF), ask, and see what each change does to
retrieval, the answer, cost and time, then measure it over the whole golden set.

```
parse → chunk (heading-aware, ≤1800 chars / 200 overlap) → embed (Qwen3-Embedding 0.6B, Ollama)
      → index (Postgres + pgvector, exact cosine search) → retrieve (dense top-5)
      → assemble (chunks as document blocks) → generate + cite (Claude Sonnet 5.5, citations API)
```

## Run it

Ollama runs natively on the Mac (Homebrew service, uses the GPU); everything else is Docker Compose.

```bash
brew services start ollama && ollama pull qwen3-embedding:0.6b   # once
cp .env.example .env    # then put your ANTHROPIC_API_KEY in .env
docker compose up -d --build                      # first build pulls Docling's models (~4 GB image)
open http://localhost:3100                        # the lab UI
curl -X POST localhost:8000/ingest                # 26 pages → 686 chunks, ~30 s (?chunker=fixed for the old way)
scripts/ask.sh "How many weeks of paid parental leave does GitLab provide?"
docker compose exec api python -m app.eval_retrieval   # golden-set retrieval metrics, no LLM calls
docker compose exec api python -m app.check_chunks     # are chunk heading labels true? (--chunker fixed to compare)
```

| Service | URL (this Mac only) |
|---|---|
| **Lab UI** (Next.js) | http://localhost:3100 |
| Lab API (FastAPI, docs at `/docs`) | http://localhost:8000 |
| Arize Phoenix traces (project `rag-demo-lab`) | http://localhost:6006 |
| Postgres + pgvector (`rag`/`rag`) | localhost:5433 |

All ports are published on 127.0.0.1 only. Phoenix runs with auth off, which is Phoenix's own
default for loopback; turn `PHOENIX_ENABLE_AUTH` back on before exposing it anywhere else.

## The lab UI

Three tabs, with configs A and B in the sidebar (tick **Compare A vs B**; changed fields turn orange):

- **Ask:** pick a golden question or type one, optionally limited to documents ticked in the
  Documents tab. Each config shows its pipeline strip (embed, search, assemble, generate, cite with
  time, tokens and cost), whether the expected passage was retrieved and at what rank, the answer
  with citation pills, the retrieved chunks, and a Phoenix trace link. With compare on, **What
  changed** lists the differing settings, a verdict ("B fixes retrieval…"), the deltas, and which
  chunks entered or left the top k.
- **Documents:** upload Markdown or PDF (PDFs go through Docling in the `parser` service: layout,
  reading order, tables kept as Markdown tables; OCR is off, so scanned PDFs come back empty and
  images aren't described yet). See each document's chunk boundaries and overlaps under config A
  or B, and the chunk-size histogram.
- **Evaluate:** *Retrieval quality* (free, ~15 s): recall@k and MRR by question type for A and B,
  plus a question-by-config grid showing which questions each change fixed or broke. *Answer
  quality* (paid, confirmed first with a cost estimate): all 30 questions answered, then graded by
  Claude (default Opus 5.5, choosable) for correctness, faithfulness to the passages, and correct
  refusals, with a failure type per question. Every evaluation is saved under *Past runs*.

Chunk and embedding settings each need their own index (built on demand, ~30 s, free; indexes are
kept side by side in Postgres, keyed like `heading-1800-200|qwen3-embedding:0.6b`). Retrieval and
answer settings apply instantly.

Claude calls use the server-side refusal fallback where the model has one (Sonnet 5.5, Opus 5.5).

## Layout

- `api/app/stages.py` — the stage engine: one small class per stage, each emitting an OpenInference span
- `api/app/pipeline.py` — ingestion and query pipelines; every run is also written to the `runs` table
- `api/app/config.py` — `RunConfig`: a run is a config plus a question. Later phases add switches here
- `api/app/evaluation.py` — retrieval eval (recall@k, hit@k, MRR by tag) and answer eval (Claude grader)
- `api/app/jobs.py` — background jobs for index builds, uploads and evals (the UI polls them)
- `api/app/eval_retrieval.py` — the retrieval eval from the command line
- `parser/` — Docling PDF → Markdown service (CPU only, not published to the Mac)
- `web/` — the lab UI (Next.js 16, Plotly), built and run in Docker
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
