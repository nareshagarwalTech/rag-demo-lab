# RAG demo lab

A glass-box RAG lab (plan: <https://claude.ai/artifact/3pKRB9sWyCo1h558GopCFu>). Phase 0 of the plan
is the **Policy desk** use case with the POC preset: one handbook corpus, a naive pipeline, a
30-question tagged golden set, and every stage traced in Arize Phoenix. On top of that sits the **lab
UI**: set two configs side by side, load a document (Markdown or PDF), ask, and see what each change
does to retrieval, the answer, cost and time, then measure it over the whole golden set.

Phase 1 adds the **control room** (a concept catalog, an options drawer built from the settings each
stage declares, and a pipeline strip that lights up live) and **personas with access control**: the
same question gives each persona a different, correct answer, because retrieval runs under Postgres
row-level security.

```
parse → chunk (heading-aware, ≤1800 chars / 200 overlap) → embed (Qwen3-Embedding 0.6B, Ollama)
      → index (Postgres + pgvector, exact cosine search; each chunk keeps its access labels)
      → access (the persona's tenant + groups) → retrieve (dense top-5, under row-level security)
      → assemble (chunks as document blocks) → generate + cite (Claude Sonnet 5.5, citations API)
```

## Run it

Ollama runs natively on the Mac (Homebrew service, uses the GPU); everything else is Docker Compose.

```bash
brew services start ollama && ollama pull qwen3-embedding:0.6b   # once
cp .env.example .env    # then put your ANTHROPIC_API_KEY in .env
docker compose up -d --build                      # first build pulls Docling's models (~4 GB image)
open http://localhost:3100                        # the lab UI
curl -X POST localhost:8000/ingest                # 26 handbook pages + 3 Acme docs → 691 chunks, ~30 s (?chunker=fixed for the old way)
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

Five tabs at http://localhost:3100. The **Control room** is the default.

### Control room (Phase 1)

- **Top bar:** the persona switcher, which shows the persona's tenant and access groups. **Compare
  personas** runs the same question as 2–4 personas side by side. **Explain** puts a short note on
  every panel. The maturity preset and Guided tour arrive in Phase 6.
- **Concept catalog (left):** all 75 concepts from the plan, searchable and grouped by the eight
  stages. Four cards are live: *Access filter before retrieval*, *Multi-tenancy, fail closed*, *Audit
  log* and *Tracing*. Picking one loads its saved question, personas and options, and shows what to
  watch. Each other concept shows its demo as the plan describes it, plus the phase that builds it
  (`data/concepts/catalog.json`, cards in `data/concepts/cards.yml`).
- **Run area (centre):** the question box. Each persona gets a pipeline strip that lights up stage by
  stage as the run streams (`POST /ask/stream`, server-sent events), then the answer with its
  citations.
- **Options drawer (right):** every setting of every stage, built only from `GET /stages`. Each
  stage class declares its settings as `OPTIONS` in `stages.py`, and the API validates run configs
  against the same declarations. The card's stages sit on top, changed options turn orange, and
  Reset goes back to the card's settings.
- **Inspector (bottom):** four tabs.
  - **Access view:** chunks readable and hidden, each hidden document with the rule that hid it,
    the top-k an unfiltered search would have returned (**See as admin** greys out what the policy
    removed), and the audit entry.
  - **Retrieved chunks.**
  - **Audit log:** who asked, as which persona, chunks used and filtered.
  - **Trace:** per-stage times and the Phoenix link.

  The other inspector tabs in the plan arrive in Phases 2–3.

### Personas and access control

The personas are in `data/access/personas.yml`, as in the plan: employee, people manager, HR
partner, SRE, finance analyst, contractor, Globex employee and no identity. The document labels are
in `data/access/labels.yml`. The handbook pages are `all-staff` in tenant `acme`. Three planted Acme
documents in `data/acme/` are restricted:

- **Salary bands:** `hr-confidential`.
- **Managers' pay guide:** `managers`.
- **Contractor handbook:** `contractors`.

The acceptable-use and anti-harassment pages are also readable by contractors. Labels are re-applied
to documents and chunks every time the API starts.

How it's enforced: each chunk row carries `tenant` and `access_groups`. Retrieval runs inside
`access.as_persona()`, which does `SET LOCAL ROLE lab_reader` and puts the persona's claims in
transaction-local settings (`app.tenant`, `app.groups`). The row-level security policy on `chunks`
and `documents` then removes every row the claims don't cover, inside the vector search and before
ranking. `lab_reader` is neither a superuser nor the table owner, so the app can't skip the policy
by mistake. If no claims are set, nothing matches. A request with no identity is refused at the
access stage, before any search. If nothing the persona may read matches, no model call is made.

Phase 1 gate, "What are the salary bands for level 5?" (card *Access filter before retrieval*):

| Persona | Answer |
|---|---|
| Employee | No bands in what they can read; ranges sit around a midpoint (cites the compensation page) |
| HR partner | The L5 bands: Engineering $188k–$254k (midpoint $221k), Support, People (cites the salary bands) |
| Contractor | Salary bands and levels apply to employees only (cites the contractor handbook) |
| People manager | Managers don't see band tables; ask the HR partner (cites the managers' guide) |
| Globex employee | Nothing readable; no model call |
| No identity | Refused at the access stage; no search |

The Ask, Evaluate and Experiment tabs and `scripts/ask.sh` run as the default persona (employee).
The employee can read exactly the 26 handbook pages, so the retrieval baseline below is unchanged.

```bash
curl -s localhost:8000/personas                      # personas and their claims
curl -s localhost:8000/access/labels                 # every document's tenant and groups
curl -s localhost:8000/audit?limit=5                 # who asked what, chunks used and filtered
curl -s -X POST localhost:8000/ask -H 'content-type: application/json' \
  -d '{"question":"What are the salary bands for level 5?","persona":"hr","score":false}'
```

### The other tabs

- **Experiment** (the demo flow): 1) pick or upload the documents (PDF or Markdown); 2) pick, upload
  (CSV/JSONL, template provided) or have Claude **draft** a golden set from those documents, then
  review and edit it (each evidence quote is checked against the text); 3) define 2–4 named configs
  side by side (chunker, chunk size, overlap, embedding model, top-k, Claude model, effort; presets
  change one thing at a time and cells that differ from config A turn orange); 4) **Load** every
  config (builds its index over just those documents), **Score retrieval** (free) and **Grade
  answers** (paid, with a cost estimate first); 5) results: a leaderboard with every KPI, what each
  change fixed or broke compared with A, recall by question type, quality vs cost, a quality profile
  of all KPIs, and a question-by-config grid. Experiments are saved.
- **Ask (A vs B):** one question through two configs. Each answer gets a **quality scorecard**
  (below) with a diagnosis of where it went wrong, a claim-by-claim check, relevance labels on the
  retrieved chunks, and a Phoenix trace; with compare on, **What changed** shows every KPI for A
  and B side by side.
- **Documents:** upload, chunk boundaries and overlaps under config A or B, chunk-size histogram.
- **Evaluate (A vs B):** the same evaluations for two configs on the built-in handbook set.

### Quality KPIs

| Stage | KPI | Measured by |
|---|---|---|
| Retrieval | Expected passage found, its rank | golden set evidence quote in a top-k chunk (free) |
| Retrieval | Recall@k, MRR, evidence precision | golden set (free) |
| Retrieval | Context relevance | grader labels each chunk relevant / partial / irrelevant |
| Retrieval | Top similarity, score margin | the vector search (free) |
| Context use | Attention (context utilization) | share of relevant chunks the answer cited or drew a claim from. Claude's internal attention weights aren't exposed, so this measures use |
| Context use | Citation coverage | share of answer sentences with a citation (free) |
| Generation | Groundedness | share of the answer's claims supported by the passages (grader) |
| Generation | Faithfulness | share of claims that don't contradict the passages (grader) |
| Generation | Answer relevance | grader, 1–5 scaled to 0–100% |
| Generation | Correctness | grader vs the expected answer (golden questions) |
| Operations | Cost, tokens, latency per stage | the run itself |

The grader is one Claude call per answer (default Opus 5.5 for evaluations, Sonnet 5.5 for live
Ask scoring; both selectable), traced as an `evaluate` span with the KPIs as `lab.kpi.*`
attributes. The in-app guide ("How quality is measured…") explains each KPI and what a low value
tells you to change.

Chunk and embedding settings each need their own index (built on demand; indexes are kept side by
side in Postgres, keyed like `heading-1800-200|qwen3-embedding:0.6b`). Retrieval and answer
settings apply instantly. Claude calls use the server-side refusal fallback where the model has
one (Sonnet 5.5, Opus 5.5). Embedding models: `qwen3-embedding:0.6b` (default) and `bge-m3`.

### Example: handbook experiment (retrieval, 26 answerable questions, free)

| Config | Change | Chunks | Recall@k | MRR | Evidence precision |
|---|---|---|---|---|---|
| Baseline | heading-aware 1800/200, qwen3, top 5 | 686 | 92% | 0.81 | 20% |
| Small chunks | fixed 500/50 | 1,496 | 87% | 0.71 | 21% |
| bge-m3 | embedding model | 686 | 77% | 0.72 | 18% |
| Top 12 | top-k 12 | 686 | 98% | 0.82 | 9% |

More context finds more of the evidence but dilutes it; on this corpus neither smaller chunks nor
bge-m3 beat the baseline.

## Layout

- `api/app/stages.py` — the stage engine: one small class per stage, each emitting an OpenInference span and declaring its settings (`OPTIONS`; `GET /stages`)
- `api/app/access.py` — personas, access labels, the `lab_reader` role and row-level security policies, the Access view report, the audit log
- `api/app/pipeline.py` — ingestion and query pipelines; every run is also written to the `runs` table
- `api/app/config.py` — `RunConfig`: a run is a config plus a question. Later phases add switches here
- `api/app/evaluation.py` — retrieval eval (recall@k, hit@k, MRR, precision by tag) and answer eval
- `api/app/quality.py` — the quality scorecard: grader call, KPIs and diagnosis
- `api/app/golden.py` — golden sets: built-in, upload (CSV/JSONL), Claude drafts, evidence checks
- `api/app/jobs.py` — background jobs for index builds, uploads and evals (the UI polls them)
- `api/app/eval_retrieval.py` — the retrieval eval from the command line
- `parser/` — Docling PDF → Markdown service (CPU only, not published to the Mac)
- `web/` — the lab UI (Next.js 16, Plotly), built and run in Docker
- `data/handbook/` — 26 GitLab Handbook pages (CC BY-SA 4.0, see `LICENSE`), pinned to the commit in `COMMIT`; refetch with `scripts/fetch_handbook.sh`
- `data/golden/policy_desk.jsonl` — 30 questions: expected answer, evidence as *(doc, verbatim quote)*, and tags
- `data/acme/` — three planted, access-restricted Acme documents (invented data for the access demo)
- `data/access/` — `personas.yml` (the claims each persona carries) and `labels.yml` (who may read which document)
- `data/concepts/` — the 75-concept catalog from the plan, and the live demo cards
- `web/components/control/` — the control room: catalog, options drawer, run columns with the live strip, inspector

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
