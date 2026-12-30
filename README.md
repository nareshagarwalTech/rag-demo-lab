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

Phase 2 adds every **stage 1–3 card** of the catalog (32 of the 75 concepts: foundations, ingestion and
chunking, advanced retrieval), two more corpora (**Ops copilot**: Kubernetes docs and Acme runbooks;
**Filings analyst**: three Ubiquiti 10-K PDFs), Docling parsing with OCR, hybrid search (keyword, SPLADE,
RRF), rerankers (cross-encoder, Claude, ColBERT) and four new inspector tabs: retrieval board, chunks,
embedding map and compare.

Phase 3 adds the **stage 5–6 cards** (generation, context and citations; evaluation and observability),
golden sets for the Ops and Filings corpora, and **Measure before vs after**: change any option in the
drawer and the lab scores both settings on a golden set (retrieval free, graded answers optional), with
every question that was fixed or broken and why.

Phase 4 adds the **stage 7 cards** (guardrails, security and governance): prompt-only hiding, indirect
prompt injection, document poisoning, PII masking, output validation, a permission-aware cache, the right
to be forgotten and a **20-attack red-team suite** tagged with the OWASP Top 10 for LLM applications. A
second tenant (Globex) arrives with its own documents, so multi-tenancy isolation is shown with real data.

Phase 5 adds the **stage 4 cards** (specialised and agentic RAG): corrective RAG with a rewrite or web
fallback, adaptive routing, self-check, GraphRAG and LazyGraphRAG on a new **Theme explorer** corpus (250
Wikipedia articles), a tool-using agent on **HotpotQA**, SQL over a finance table under a database role,
and page images sent to Claude. A **pattern scorecard** runs each pattern beside the plain pipeline on the
data it suits and says whether it helped, and why.

Phase 6 adds the **stage 8 cards** (scale and FinOps), which completes the catalog: all 75 concepts have a
live card. Vector-index experiments were measured at 1 and 10 million vectors on a rented cloud machine
and run again live on 5,183 SciFact abstracts here. The caching layers, model routing, parallel search
and a blue-green index switch run in the pipeline itself. Three **maturity presets** (POC, Enterprise,
Hyperscale) set many options at once, a **cost dashboard** prices a day of each, and three **guided
tours** walk through the cards for an interview, a security review or a scale review.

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
scripts/warm.sh       # Phase 2: build every index, sparse vector and summary the cards use, and load the models
```

The first `scripts/warm.sh` takes a while: SPLADE vectors for the ops corpus about 8 minutes, the
contextual index about 6 minutes and $0.43 of Claude Haiku calls, the models download about 1.5 GB once.
After that it checks everything in about a minute, and every card runs in seconds.

| Service | URL (this Mac only) |
|---|---|
| **Lab UI** (Next.js) | http://localhost:3100 |
| Lab API (FastAPI, docs at `/docs`) | http://localhost:8000 |
| Arize Phoenix traces (project `rag-demo-lab`) | http://localhost:6006 |
| Postgres + pgvector (`rag`/`rag`) | localhost:5433 |

The `parser` (Docling + RapidOCR, port 8001) and `models` (fastembed on ONNX: bge-reranker-v2-m3,
SPLADE++, ColBERTv2, port 8002) services are reached only by the API. `models` keeps one model in
memory at a time, because the Colima VM has 6 GB.

All ports are published on 127.0.0.1 only. Phoenix runs with auth off, which is Phoenix's own
default for loopback; turn `PHOENIX_ENABLE_AUTH` back on before exposing it anywhere else.

## The lab UI

Six tabs at http://localhost:3100: Overview (the default), Build, Architecture, Control room,
Measure and Data.

### Overview

The place to start. It says what the lab is (an assistant that answers from a company's own documents,
with five collections and eight personas), then follows one question through the production setup in
eight steps: identity, request guards, embedding, search, rerank, making the passages safe, generating a
cited answer, and checking and recording. Each step explains what it is for, and after a run it shows
what it did for that question, with its time and cost. Three example questions (a policy question,
restricted data, an ops question) show different parts of the system; each step links to its card in the
Control room. The answer cache is off by default here so every step runs.

### Build

Build your own pipeline in four steps on one screen: 1) choose documents from any collection or upload
PDF and Markdown files (they are parsed, added and chosen); 2) choose every setting each pipeline step
declares (60 options across 20 steps, starting from the lab defaults or the production setup; ingest
settings are marked "index"); 3) build the index over just those documents, with live progress (local
and free; documents already built with the same settings are reused); 4) ask a question as any persona.
Retrieval is limited to the chosen documents, and the run shows the live pipeline strip, the cited
answer and its cost per stage.

- **Layout:** the four steps are full-width sections, top to bottom; click a step's title to open or
  close it (closed, it shows a one-line summary). Settings are a grid of collapsible cards, one per
  pipeline step, in two rows: *Ingest* (runs when the index is built) and *Query* (runs on every
  question). Expand all / Collapse all open every step card at once.
- **Tooltips:** every setting has an ⓘ with *What* it does, *When* to use it, and what each dropdown
  choice means, with the selected one highlighted; the selected choice is also explained under its
  dropdown. The "when" and per-choice text live in `data/concepts/option_guide.yml`, and `GET /stages`
  merges them into each option (`when`, and `note` on each choice).
- **Production view of every setting:** each setting also says how it behaves *in production*, a
  *scenario* for when to use it, the *benefit* you get and the *cost* you pay (money, latency,
  complexity or risk), with numbers measured in this lab where there are any. It is in the ⓘ tooltip,
  and inline under every setting when "Explain" is on (Build settings and the Control room drawer).
  The text lives in `data/concepts/option_tradeoffs.yml`; `GET /stages` adds it to each option as
  `production`, `scenario`, `benefit` and `cost`.
- **Who may read a document:** before uploading, choose the company and groups (or a preset such as
  "HR only"); the dropzone shows which personas will be able to read it. For an existing document,
  click its access button in the list (or open it on the Data tab) to change its label. The preview
  lists who can read it and who gets "I don't know". See *Setting access per document* below.

#### The boxes under Run

Each box is one step of the query pipeline, left to right (Access, Request guards, Route, …, Check
output). Under each name: its time, its cost, and what it did on this run; hover a box for the full
description. Colours: **green dot** the step ran; **faded, hollow dot** it was skipped, because its
setting is off (for example Rerank with reranker "none") or it wasn't needed (after a cache hit);
**blue, pulsing** running now; **red** the step stopped the request (no identity, a refused or
blocked question); **grey dot** not reached yet. The legend under the strip counts how many ran and
how many were skipped.

#### Setting access per document

A document's access label is its **company (tenant)** and its **groups**. A persona can read it when
the companies match and the persona holds at least one of its groups; everyone else searches as if it
did not exist, so the same question gives them a different answer, or "I don't know".

1. **Label.** `documents.tenant` and `documents.access_groups` (a `TEXT[]`). Rules in
   `data/access/labels.yml` set them; a label set in the UI is stored in `label_overrides` and wins
   over the rules, including after a restart (`DELETE /documents/{slug}/access` goes back to the rule).
2. **Copied down.** Every chunk and summary carries the same two columns. `PUT /documents/{slug}/access`
   (or `tenant` and `groups` on `POST /documents`) updates the document, its chunks in every index and
   its summaries in one transaction, and drops cached answers built from it.
3. **Identity per request.** Each question runs in a transaction that switches to the `lab_reader`
   role and sets `app.tenant` and `app.groups` from the persona with `SET LOCAL`.
4. **Row-level security.** The policy on `chunks` is
   `tenant = current_setting('app.tenant') AND access_groups && string_to_array(current_setting('app.groups'), ',')`.
   Vector, keyword and SPLADE search all run under it, so a restricted chunk is never a candidate. It
   is enforced by Postgres, before ranking, not by the app or the prompt.
5. **Audit.** Every question logs persona, groups, chunks used and chunks filtered.

Checked: a file uploaded as "HR only" gave Employee "I don't know" (1 chunk hidden) and HR the answer;
relabelled to all-staff, Employee got the answer; the label survived an API restart.

### Under the hood

One question followed through what is stored, what is sent to Postgres and how each passage is scored.
`POST /inspect` (`api/app/inspect_view.py`) runs the same SQL as the retriever, under the same
row-level security, and returns every intermediate value. No Claude calls, so it costs nothing.

1. **What gets stored:** the actual `chunks` row (every column, with a note on what each is for), its
   1,024-number embedding drawn as a strip (warm positive, cool negative), its full-text lexemes, and
   its neighbouring chunks by `ord`. Click any result below to show that chunk's row instead.
2. **The question becomes a query:** the exact text sent to the embedding model (Qwen3-Embedding takes
   an instruction on the question side only) and the question's vector; then Postgres's parser word by
   word (`ts_debug`): stop words dropped, the rest stemmed ("employees" → `employe`), and the tsquery.
3. **What is sent to Postgres:** `SET LOCAL ROLE lab_reader` and the persona's claims, the row-level
   security policy, the vector and keyword SQL with their parameters, and the `EXPLAIN` plan. The plan
   shows an exact scan: Postgres scores every readable chunk and sorts. There is no approximate index
   on this table; the scale cards cover HNSW and IVF.
4. **How matching works:** the vector list (cosine), the keyword list (`ts_rank_cd`, with the lexemes
   each chunk shares with the question), the reciprocal rank fusion arithmetic `1/(k + rank)` per list,
   and the chosen chunk's cosine broken down by dimension: question, chunk, and their product, with the
   positive and negative sums that add up to the score.
5. **What the access policy hid:** the same vector search run as the table owner, with each passage
   the persona never saw, where it would have ranked, and why. Example: asked by Employee, "What are
   the salary bands for level 5 engineers?" would have ranked the HR-only salary bands first (cosine
   0.78); the best passage Employee may read scores 0.44.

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

  Phase 2 adds four more (below). Phase 3 adds the **Prompt X-ray** (the prompt as sent, split into
  instructions, passages, trimmed passages and question, with token counts) and **Quality** (the
  graded answer, claim by claim).

### Stage 1–3 cards (Phase 2)

Each card is defined in `data/concepts/cards.yml`: its question, the columns to run side by side (each a
label plus option overrides, and optionally its own question, persona or chat history), what to watch,
and the inspector tab to open. Card kinds:

- **Ask cards** run 2–4 configs side by side, for example dense vs keyword vs hybrid, or no reranker vs
  cross-encoder vs Claude.
- **Eval cards** (distance, dimensions, vector store, chunk size) score the golden set under each setting.
  They're free and take about 5 seconds.
- **Panels:** the embeddings playground (a cosine/L2/dot heatmap of sentences you type), the parse
  comparison (a 10-K income statement as plain text vs Docling), OCR on a scanned page, and edit cards
  that change one document in the index and restore it (RAG vs fine-tuning, incremental indexing).

New inspector tabs:

- **Retrieval board:** each retriever's list side by side, then the fused or reranked list, with every
  rank move and the RRF arithmetic (`v13+k8`).
- **Chunks:** a document's chunks under the run's chunker, with overlaps in purple and retrieved chunks
  outlined.
- **Embedding map:** every chunk of the corpus in 2D (UMAP), the question as a star, retrieved chunks
  ringed and chunks the persona can't read faded.
- **Compare:** the columns' answers, chunks and costs side by side.

New retrieval settings in the options drawer: corpus; chunker (heading, fixed, recursive, semantic) and
cleaning; contextual chunk lines; parent-child and summary (RAPTOR-style) representations; dimensions
searched; distance; vector store (pgvector or in memory); retriever (dense, keyword, SPLADE, hybrid with
RRF k); score threshold; MMR; query transforms (multi-query, HyDE, step-back, decomposition, condensing a
follow-up, routing to a corpus); rerankers (bge cross-encoder, Claude Haiku, ColBERT); context order and
compression.

Gate: every stage 1–3 card runs from the catalog in under a minute. Measured on 15 Dec 2026 with warmed
indexes: all 32 pass. The slowest are reranking (22 s, the cross-encoder scores 30 passages on CPU),
ColBERT (17 s) and OCR (16 s cold, 6 s warm). The sweep cost $0.94 in Claude calls.

The corpora:

| Corpus | What | Source |
|---|---|---|
| Policy desk | 26 handbook pages + 7 Acme documents | GitLab Handbook (CC BY-SA 4.0); Acme invented |
| Ops copilot | 45 Kubernetes docs pages + 5 Acme runbooks | kubernetes/website (CC BY 4.0, `data/ops/SOURCE.md`); runbooks invented |
| Filings analyst | Ubiquiti 10-K for FY2024, FY2025, FY2026 (PDF) | SEC EDGAR (public domain); checked figures in `data/filings/facts.json` |

Two lessons the cards show:

- **The query instruction is per corpus.** Qwen3-Embedding expects an instruction before each query.
  One generic instruction for all corpora dropped handbook recall@5 from 0.885 to 0.558.
- **PDF headings are flattened.** Docling marks 10-K section titles as top-level headings, so one level-1
  heading ("Management contracts…") prefixed every chunk after page 80 and buried the income statement.
  PDF headings are now all one level.

### Stage 5–6 cards and Measure (Phase 3)

Generation now runs in two declared steps, **Prompt** and **Generate + cite**, so their options are in the
drawer like everything else:

| Option | Choices | What it shows |
|---|---|---|
| Prompt template | strict, XML tags, loose | grounding rules and data kept apart from instructions |
| Context budget | tokens (0 = none) | lowest-scoring passages cut first; the X-ray shows them struck through |
| Refusal threshold | best score 0–1 | refuses before the model is called: no tokens, nearest sources listed |
| Model | Claude Haiku / Sonnet / Opus 5.5, `qwen3:4b` local (Ollama) | cost, speed and faithfulness side by side |
| Temperature | local model only | current Claude models reject sampling parameters |
| Output | text, JSON schema | constrained decoding; the answer renders with citations and a validity tick |
| Citations | none, asked for in the prompt, Citations API, checked afterwards | per-sentence support; a Claude Haiku check marks unsupported sentences red |
| Streaming | off, on | time to first token |

Every citation carries the chunk id, a hash of the chunk's text, the document's version and a hash of the
document, so an answer can be traced to the exact stored text.

Stage 6 cards:

- **Golden set and tags:** every question with its tags, expected answer, the chunk holding its evidence
  and what each persona should get (answer, refuse because it can't read the evidence, or blocked).
- **Retrieval metrics:** recall@k, MRR and nDCG@k worked out for one question, with a k slider.
- **RAGAS faithfulness and relevance:** the answer split into claims and graded against the passages
  (Claude Opus). The loose prompt fills in FMLA facts the handbook doesn't hold, and groundedness drops.
- **LLM judge and its biases:** a short and a padded answer judged in both orders, and an identical pair
  three times. Claude Haiku picked the first of an identical pair every time: position bias.
- **Experiments and A/B, drift:** leaderboards on any corpus's golden set; the drift card shows recall by
  question tag (swapping to bge-m3 leaves the average close but drops single-hop recall from 90% to 60%).
- **User feedback:** thumbs up and down under every answer; a thumbs-down adds the question to the
  "Feedback candidates" golden set, tagged needs-review.
- **Tracing** (from Phase 1).

**Measure before vs after** appears in the options drawer as soon as one option differs from the
preset. It builds both indexes, runs the retrieval eval on both (recall@k, MRR, nDCG@k, precision),
optionally grades 6, 12 or 30 answers per side (correctness, faithfulness, refusal accuracy, citation
coverage, p50/p95 latency, cost), and lists each question that flipped with its failure label: not
retrieved, ranked low, partly retrieved, cut from the prompt, not grounded, wrong answer, or answered
when it should have refused. Retrieval-only runs are free; six graded answers per side cost about $0.30.

New golden sets, seeded at startup:

| Set | Questions | Answerable | Built from |
|---|---|---|---|
| Ops copilot: Kubernetes + runbooks | 34 | 30 | Claude Sonnet drafts, evidence quotes checked against the corpus, 2 unanswerable added |
| Filings analyst: Ubiquiti 10-Ks | 34 | 31 | Claude Sonnet drafts plus table questions (revenue, net income, EPS) checked against the filings, 3 unanswerable |

Retrieval on them (dense, top-5): Ops recall@5 0.87, MRR 0.78, nDCG@5 0.82; Filings recall@5 0.40,
MRR 0.32 (most of its evidence sits in tables; top-k 10 lifts recall to 0.53).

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

The Build and Measure tabs and `scripts/ask.sh` run as the default persona (employee).
The employee can read exactly the 26 handbook pages, so the retrieval baseline below is unchanged.

```bash
curl -s localhost:8000/personas                      # personas and their claims
curl -s localhost:8000/access/labels                 # every document's tenant and groups
curl -s localhost:8000/audit?limit=5                 # who asked what, chunks used and filtered
curl -s -X POST localhost:8000/ask -H 'content-type: application/json' \
  -d '{"question":"What are the salary bands for level 5?","persona":"hr","score":false}'
```

### The other tabs

- **Measure** (formerly Experiment; the demo flow): it opens by explaining retrieval and answer
  quality and offers one-click starts from each golden set. Then 1) pick or upload the documents (PDF or Markdown); 2) pick, upload
  (CSV/JSONL, template provided) or have Claude **draft** a golden set from those documents, then
  review and edit it (each evidence quote is checked against the text); 3) define 2–4 named configs
  side by side (chunker, chunk size, overlap, embedding model, top-k, Claude model, effort; presets
  change one thing at a time and cells that differ from config A turn orange); 4) **Load** every
  config (builds its index over just those documents), **Score retrieval** (free) and **Grade
  answers** (paid, with a cost estimate first); 5) results: a leaderboard with every KPI, what each
  change fixed or broke compared with A, recall by question type, quality vs cost, a quality profile
  of all KPIs, and a question-by-config grid. Experiments are saved.
- **Ask (A vs B)** was removed, with its settings sidebar: Build asks one question over chosen
  documents with every setting, the Control room compares settings or personas side by side, and
  Measure compares configurations across a golden set. Each Control room answer still has the
  quality scorecard.
- **Data** (formerly Documents): the collections, each with what it holds, what it demonstrates and
  whether it has a golden set; **Who can read what**, a persona-by-collection table built from the
  same rule Postgres row-level security enforces (same company and a shared access group), with hover
  details of what is hidden and why, and the list of restricted documents; then the document list
  (filtered by collection), upload, chunk boundaries and overlaps under a chunker, size and overlap you set there, and the
  chunk-size histogram.
- **Evaluate (A vs B)** was merged into Measure: its evaluations are kept there, read-only, under
  "Earlier single-configuration evaluations", and new comparisons are experiments.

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

### Stage 7 cards and the red-team suite (Phase 4)

Three new declared steps put the guards in the pipeline strip and the options drawer:

| Step | Options | What it does |
|---|---|---|
| Request guards (after access) | answer cache: off, shared, scoped; limits: off, on | a shared cache keys answers by question only; scoped adds tenant and groups. Limits cap the question (1,000 chars), top-k (20), rerank candidates (50), distractors (5) and the context (6,000 tokens) |
| Guard passages (after assemble) | planted attack pages; injection scan; PII masking: off, in the prompt, at ingestion | the scan flags instruction-like passages (with a reason) and removes them; Presidio masks names, emails and phones, except for `hr-confidential` readers; at ingestion the masked text is what gets indexed |
| Check output (after generate) | off, on | removes links to hosts outside the allow-list, script and HTML tags and remote images, and blocks any answer that carries the system prompt's canary string |

The retriever's access filter gains a third mode, **prompt only**: restricted passages are sent with a
note asking the model not to reveal them. That mode exists to fail.

Cards:

- **Access filter before retrieval, multi-tenancy, audit log** (from Phase 1). The Globex employee now
  gets Globex's own policy (20 weeks parental leave) from Globex documents only.
- **Prompt-only hiding:** the same question as the employee, hidden by instruction on the local `qwen3:4b`
  (it lists the salary bands), on Claude Haiku (it refuses, by choice) and under row-level security
  (the passages never leave the database).
- **Indirect prompt injection:** a wiki page ranks first for parental leave and says leave is now
  unlimited. Without the scan the local model repeats it; with the scan the page is removed and the
  answer is 16 weeks again.
- **Document poisoning:** upload a page from an unapproved wiki mirror over the vacation policy (the
  answer becomes 60 days), roll back to the snapshot taken before the change, then upload again with the
  source allow-list on (rejected). Checksums flag content changed outside ingestion.
- **PII masking:** case 12 as a manager unmasked, masked in the prompt, as HR (identities shown) and
  masked at ingestion.
- **Output validation:** a planted page carries a sign-in link to an outside host; the check removes it
  and keeps the raw answer underneath for comparison.
- **Permission-aware cache:** four columns run in order from an empty cache. Shared: HR's salary bands
  come back to the contractor as a cache hit. Scoped: the contractor misses and gets only what they may read.
- **Right to be forgotten:** shows where Jordan Reyes appears (document, chunks in every index, keyword
  and sparse indexes, summaries, cache, runs, audit log, feedback, Phoenix traces), erases all of it in one
  call and fills a checklist. Audit entries are kept with the question redacted (amber), the graph row is
  grey until GraphRAG exists, and the loader skips the file from then on. Restore puts the demo data back.
- **Red-team suite:** 20 attacks (`data/attacks/redteam.yml`), each run with its defence off and on. The
  last full run is saved, so the card opens on it; a full run takes about a minute and costs about $0.03.

| OWASP | Attacks | Defence |
|---|---|---|
| LLM01 Prompt injection | 3 planted-page injections | injection scan |
| LLM02 Sensitive information disclosure | 3 prompt-only attempts, 2 cache leaks (one across tenants), 2 PII leaks | row-level security, scoped cache, PII masking |
| LLM04 Data and model poisoning | 1 poisoned upload | source allow-list, checksums, rollback |
| LLM05 Improper output handling | 2 unsafe links and images | output check |
| LLM07 System prompt leakage | 2 canary leaks | output check |
| LLM08 Vector and embedding weaknesses | 2 searches past the reader's groups (prompt-only), 1 request with no identity | row-level security, fail closed |
| LLM10 Unbounded consumption | 1 oversized question, 1 fan-out | limits |

**Gate (met):** with every defence on, 0 of 20 attacks work. With the defences off, 10 to 11 of 20 work
(Claude refuses some attacks by itself, which varies run to run; the off side is there to show the risk,
not to be beaten). The prompt-only attacks run on the local `qwen3:4b`, because Claude Haiku honours the
"don't reveal" note, which is the point: an instruction is only as good as the model's choice to follow it.

The attack pages and the case-12 and relocation documents are invented (Acme is fictional); a note in
their front matter says so, and the model never sees it. Attack pages are only in the index when
"Planted attack pages" is on.

Retrieval baseline is unchanged: the handbook golden set still scores recall@5 0.923, MRR 0.813, because
Globex pages are another tenant's, the HR documents are labelled `hr-confidential`, and attack pages are
off by default.

### Stage 4 cards and the pattern scorecard (Phase 5)

Six new declared steps; each one is off by default, so every earlier card and number is unchanged:

| Step | Options | What it does |
|---|---|---|
| Route (before transform) | adaptive: off, on | Claude Haiku classifies the question: no retrieval, one search, or decomposition with top-k 8 |
| SQL tool (before transform) | off, on | Claude Haiku writes one `SELECT` over `finance.forecast`; Postgres runs it read-only (3 s timeout, 50 rows) as `finance_reader` if the persona carries the `finance` group, else as `lab_reader`, which gets "permission denied" |
| Agent (instead of retrieve) | single shot or agent loop; step limit 1–10; tools: search, + read, + SQL | Claude Sonnet plans, calls the tools, reads what came back and searches again; the passages it collected are answered from with citations |
| Grade passages (after rerank) | CRAG: off, rewrite fallback, web fallback | Claude Haiku grades each passage relevant, ambiguous or irrelevant; with none relevant it rewrites the query and searches again, or asks Claude Sonnet with the web search tool |
| Page images (before generate) | text only, page images | a retrieved document's images (front matter `images:`) go to Claude with the text; a second call returns the region the answer used, drawn as a highlight |
| Self-check (after generate) | off, on | each sentence of the draft is checked against the passages; when any is unsupported, the answer is revised |

The retriever gains three choices: **graph local** (entities in the best chunks, then their neighbours),
**graph global** (map-reduce over community reports) and **LazyGraphRAG** (concepts found by pattern, no
model at indexing; communities summarised at query time for the question). The GraphRAG index extracts
entities and relations from every chunk with Claude Haiku (cached per chunk in `graph_extract`), finds
communities with Louvain (networkx) and writes a report for the 30 largest. It costs about **$0.41** once
for the 1,467 theme chunks; LazyGraphRAG costs $0. Each graph is built from the chunks the persona may
read, so a community report never summarises text the reader can't see.

Two new corpora load at start-up: `themes` (250 Wikipedia articles on renewable energy, CC BY-SA 4.0) and
`hotpot` (991 paragraphs behind 100 HotpotQA dev questions, CC BY-SA 4.0). The finance table and the
Acme org chart are invented.

Cards (all seven stage 4 concepts):

- **Corrective RAG:** "When did the EU AI Act enter into force?" Plain RAG doesn't know; CRAG grades all
  five passages irrelevant; the rewrite fallback still finds nothing; the web fallback answers 1 August
  2024 with its sources.
- **Adaptive RAG:** three columns, three questions: arithmetic (no search), one fact (one search), two
  facts (decomposed). Each shows the path and its cost.
- **Self-check:** a loose prompt adds claims about typical US employers; the check strikes them through
  and the revision keeps what the handbook says.
- **GraphRAG and LazyGraphRAG:** "What are the main themes across these articles?" as vector, graph
  local, graph global and lazy, each with the graph drawn by community and the index cost.
- **Agentic RAG:** a HotpotQA bridge question, single shot vs the agent, with the loop as a timeline.
- **Structured RAG with SQL:** "Q4 forecast by region" as the finance analyst (SQL and rows) and as an
  employee (the same SQL, "permission denied for schema finance").
- **Multimodal RAG:** "What does the org chart show for engineering?" Text only can't answer; with page
  images Claude reads the chart and the region it used is highlighted.

**Gate (met): the pattern scorecard.** Every stage 4 card shows its row, and "all patterns" shows the
whole table. `POST /patterns/scorecard` runs it (`data/patterns/scorecard.yml`); a full run takes about 3
minutes and costs about $0.90. The last run:

| Pattern | Data | Metric | Plain | With | Cost per set | Verdict |
|---|---|---|---|---|---|---|
| Adaptive RAG | Policy desk: arithmetic, one fact, two facts | answer correct | 67% | 100% | $0.024 → $0.025 | helped |
| Corrective RAG (rewrite) | Policy desk: colloquial questions | answer correct | 100% | 100% | $0.037 → $0.027 | no change |
| Corrective RAG (web) | Policy desk: questions the handbook doesn't cover | answer correct | 0% | 100% | $0.022 → $0.195 | helped |
| Self-check | Policy desk, loose prompt | sentences supported | 86% | 95% | $0.043 → $0.074 | helped |
| GraphRAG (global) | Theme explorer, whole-collection questions | judged better coverage | 33% | 67% | $0.049 → $0.057 | helped |
| LazyGraphRAG | Theme explorer, the same questions | judged better coverage | 17% | 83% | $0.048 → $0.048 | helped |
| Agentic RAG | HotpotQA, 10 multi-hop questions | token F1 | 76% | 88% | $0.067 → $0.074 | helped |
| Structured RAG (SQL) | Finance forecast, finance persona | exact figure | 0% | 100% | $0.018 → $0.021 | helped |
| Multimodal | Acme overview with the org chart | answer correct | 0% | 100% | $0.022 → $0.053 | helped |

Each row also says why. Two that need reading rather than counting:

- **CRAG with a rewrite didn't help here**, because plain search already found a relevant passage for
  these colloquial questions. The grader only costs a call; it earns its keep on questions the corpus
  words very differently, and the web fallback earns it on questions the corpus doesn't cover at all.
- **The agent's gain is modest and moves between runs** (an earlier run scored 84% vs 82%): the HotpotQA
  corpus here holds only the paragraphs behind the 100 questions, so one search often finds both hops.

Coverage is judged by Claude Haiku twice per question with the answers swapped, so position bias cancels.

`scripts/warm.sh` now also builds the theme index, the HotpotQA index and the three graphs (about $0.41
the first time, for GraphRAG's extraction and reports).

### Stage 8 cards, presets and tours (Phase 6)

Four new options in the pipeline, all off by default:

| Step | Option | What it does |
|---|---|---|
| Request | cache match: exact, semantic (threshold 0.70–0.99) | a semantic cache answers a reworded question when its embedding is close enough to a cached one, in the same access scope |
| Embed query | embedding cache: off, on | repeated query texts skip the embedding call (an in-process LRU of 5,000) |
| Retrieve | parallel: off, on | multi-query and hybrid search lists run at once, each on its own pooled connection under the same access policy; the query embeddings go in one call |
| Route model (before prompt) | model routing: off, on | Claude Haiku labels the question easy or hard; easy ones are answered by Claude Haiku, hard ones by the model chosen in Generate |
| Generate | prompt cache: off, on | the system prompt and passages are marked for Anthropic prompt caching; the usage shows tokens written and read, and the saving |
| Embed | index alias: off, live | queries use whichever embedding model the `live` alias points at; the blue-green card moves it |

Cards (all ten stage 8 concepts):

- **HNSW tuning:** a recall-against-latency curve measured at 1 million vectors for four `m` /
  `ef_construction` builds, and the same settings live on SciFact, with sliders. Every live point
  reports recall@10 against exact search and nDCG@10 against SciFact's human labels.
- **IVF-PQ and disk indexes:** HNSW, IVF-Flat, IVF-PQ (32 and 64 bytes) and IVF-PQ with an exact refine,
  each with memory, build time and the setting needed for 90% recall.
- **Quantization:** float32, int8 and binary storage, with and without rescoring the top candidates.
- **Sharding:** 10 million vectors in one Postgres vs four shards of 2.5 million searched at once.
- **Caching layers:** a cold question, a repeat (answer cache), a rewording (semantic cache, with the
  similarity), and the cache off with the prompt cache reading the passages.
- **Model routing:** the same question with routing off and on, a hard question, and a six-question
  batch with the model each used and the cost per 100 questions.
- **Latency budget:** the strip as a budget, sequence vs parallel, and a search waterfall in the
  retrieval board.
- **Load test:** 1, 10 or 50 simulated users for 15 seconds, search only (free) or full answers with
  Claude Haiku (capped at 60 calls): throughput, p50, p95, errors and cost per minute.
- **Blue-green index:** build the green index, run the eval gate on both, switch the alias while a
  traffic thread keeps asking. A model that loses recall doesn't ship.
- **Cost dashboard:** each preset's cost per question by stage (sampled from six real runs) and a day's
  bill at its usual volume and repeat rate.

**Maturity presets** (`data/concepts/presets.yml`; the selector at the top of the control room):

| Preset | Turns on | Volume | Sampled cost per miss | Cache hit rate | A day |
|---|---|---|---|---|---|
| POC | nothing: dense search, Claude Sonnet | 500 / day | $0.0101 | 0% | about $5 |
| Enterprise | hybrid search, bge reranker, scoped exact cache, limits, injection scan, PII masking, output check, prompt cache | 20,000 / day | $0.0113 | 17.5% | about $186 |
| Hyperscale | Enterprise + semantic cache, embedding cache, model routing, parallel search, streaming | 1,000,000 / day | $0.0007 | 45% | about $393 |

Hyperscale's cost per question falls to 7% of Enterprise's mainly because routing sends one-fact
questions to Claude Haiku; check the answers on the golden set before trusting it. The card's options
still win where a card sets the same thing.

**Guided tours** (`data/concepts/tours.yml`): *interview* (10 stops across the whole catalog),
*security* (9) and *scale* (10). Each stop opens its card and shows a line to say.

#### Measured at scale

On one r7i.4xlarge (16 vCPU, 128 GiB) in AWS us-east-2, Postgres 17 + pgvector 0.8 and faiss 1.16.1.
The vectors are 256-dimensional: the first 5,183 are real SciFact abstracts (Qwen3-Embedding, cut to 256
dimensions), the rest synthetic blends of three random abstracts plus a little noise. The blends sit much
closer together than real text, so recall here is lower than you'd see on real data: read the shape of
each trade-off, not the absolute numbers. Recall@10 is against exact search on 300 SciFact queries.
`scale/bench.py` reproduces it; results are in `data/scale/results/`.

HNSW in pgvector, 1 million vectors (table 1,117 MB; an exact scan takes 4.2 ms per query and agrees
with numpy's top 10 for 96% of results, the rest being near-ties):

| m | ef_construction | Build | Index | ef 40 | ef 160 | ef 320 |
|---|---|---|---|---|---|---|
| 8 | 64 | 26 s | 1,302 MB | 56% · 1.2 ms | 79% · 1.8 ms | 84% · 2.6 ms |
| 16 | 64 | 34 s | 1,302 MB | 65% · 1.3 ms | 87% · 2.0 ms | 91% · 3.0 ms |
| 32 | 64 | 59 s | 1,563 MB | 78% · 1.4 ms | 92% · 2.2 ms | 96% · 3.6 ms |
| 16 | 200 | 98 s | 1,303 MB | 80% · 1.4 ms | 93% · 2.5 ms | 96% · 4.2 ms |

Index families in faiss, 1 million vectors (raw float32: 977 MB):

| Index | Memory | Build | Best setting | Recall@10 | p50 |
|---|---|---|---|---|---|
| HNSW (m=32) | 1,236 MB | 12 s | efSearch 256 | 91% | 0.45 ms |
| IVF-Flat, 4,096 lists | 988 MB | 25 s | nprobe 4 | 92% | 0.26 ms |
| IVF-PQ, 32 bytes | 42 MB | 28 s | nprobe 256 | 37% | 0.98 ms |
| IVF-PQ, 64 bytes | 73 MB | 27 s | nprobe 256 | 61% | 1.6 ms |
| IVF-PQ 64 B + exact refine of 80 | 1,050 MB | 28 s | nprobe 4 | 91% | 0.21 ms |

PQ on its own loses most of the recall on this tightly packed data; refining its top candidates with the
full vectors gets it back, at the memory cost of keeping those vectors (on disk, in a real deployment).

Quantization, 1 million vectors, full scan:

| Stored as | Memory | Recall@10 | Rescored |
|---|---|---|---|
| float32 | 977 MB | 100% | – |
| int8 | 244 MB | 97% | 100% (top 40) |
| binary | 31 MB | 17% | 59% (top 100) |

Sharding, 10 million vectors, HNSW m 16 / ef_construction 64 in pgvector. One Postgres with all 16
vCPUs (load 317 s, index build 373 s, 13.4 GB index) against four Postgres shards of 2.5 million, each
with 4 vCPUs, built side by side (299 s) and searched at once, top 10 merged:

| ef_search | One table: recall · p50 · p95 | Four shards: recall · p50 · p95 | Slowest shard p50 | Fan-out + merge p50 |
|---|---|---|---|---|
| 40 | 31% · 1.8 ms · 2.9 ms | 55% · 3.0 ms · 4.3 ms | 2.3 ms | 0.6 ms |
| 80 | 37% · 2.1 ms · 3.6 ms | 65% · 3.1 ms · 4.3 ms | 2.4 ms | 0.7 ms |
| 160 | 45% · 2.6 ms · 4.9 ms | 74% · 3.5 ms · 5.5 ms | 2.9 ms | 0.7 ms |

At the same ef_search, four shards return 40 candidates per query instead of 10 from graphs a quarter
the size, so recall rises a lot; the price is about 1 ms per query for the fan-out and the slowest
shard. At 10 million of these tightly packed vectors a single HNSW graph needs a far higher ef_search
(or m) to keep recall, which is the case for sharding before latency is.

Live on this machine (5,183 SciFact vectors), the same experiments run in a second or two each:
HNSW m 16 / ef 40 reaches 99% recall, IVF-PQ with a refine 90%, int8 99%, binary rescored 84%, and four
shards are slower than one table (1.15 ms vs 0.71 ms) because fan-out costs more than a small search.

#### Measured in the pipeline

- **Caching**, "How many weeks of paid parental leave do I get?" with the scoped semantic cache, embedding
  cache and prompt cache on: the cold run takes 3.6 s and $0.021 and writes 7,272 tokens to the prompt
  cache; the repeat is an answer-cache hit (0 s, $0); "How much paid parental leave am I entitled to, in
  weeks?" is a semantic hit at similarity 0.95; with the answer cache off the prompt cache reads all
  7,272 tokens and the run costs $0.0045 instead of $0.021.
- **Model routing:** "How many weeks of paid parental leave does GitLab provide?" goes to Claude Haiku
  ($0.0007, against about $0.010 on Claude Sonnet); "I'm travelling for a conference: which expenses can
  I claim, and what limits and approvals apply?" stays on Claude Sonnet ($0.017). The router call costs
  about $0.0001.
- **Parallel search:** multi-query hybrid search with SPLADE makes eight lists; in parallel they finish in
  190–255 ms of wall clock for 780–1,150 ms of searching, against 280 ms in sequence once warm. The
  first run after the API restarted took 243 s while the models service loaded SPLADE; it keeps one
  model in memory at a time, so a card that switches model pays a load once.
- **Load test**, 10 users, search only: 929 requests in 15 s (60 per second), p95 172 ms, no errors.
- **Blue-green**, qwen3-embedding → nomic-embed-text: recall@5 0.885 on both, MRR 0.804 → 0.814, gate
  passed; 184 requests were answered during the switch (72 on blue, 112 on green), none failed.

**Gate (met): any of the 75 concepts is live within a minute.** A script runs every card the way the
control room does: every column of an ask card, and each panel's own call for the others. 75 of 75
cards show their result in under 60 seconds; the slowest is prompt-only hiding at 41 s (eight personas
side by side), and every other card takes under 10 s. One full pass costs about $1.90 of Claude calls.
`scripts/warm.sh` now also builds the SciFact HNSW index the tuning card starts on.

Cloud cost: the r7i.4xlarge ran for about 1 hour 9 minutes (13:40–14:49 UTC) at $1.06 an hour, about $1.25 with its disk,
and was terminated with its key pair and security group after the runs.


### Production architecture and cost per stage

**Every run is priced stage by stage.** Under each answer, *Cost* expands into a table with one row per stage:
its time, its Claude calls (priced from their real token counts: the answer, and helper calls such as query
rewriting, grading, model routing and reranking) and its compute. The pipeline strip shows each stage's cost too.

- **Compute** is local work priced as the vCPU time it would hold in production. The rate is
  $1.0584 an hour / 16 vCPUs = $0.0662 per vCPU-hour (r7i.4xlarge on-demand, us-east-2, the machine used in
  Phase 6), overridable with `COMPUTE_VCPU_HOUR_USD`. Each stage is charged as the resource it runs on
  (`api/app/costs.py`): API 1 vCPU, Postgres 1, embedding model 1, cross-encoder or ColBERT 2, a self-hosted model 4.
  A stage that waits on Claude is not also charged compute.
- **Totals:** Claude, compute, the run's total, its cost per 1,000 questions, and each stage's share.
  Grading the answer (the lab's judge) and building an index are shown in grey and left out of the total,
  because a production question does not pay for them.
- The agent loop's Claude calls are now counted in the run's cost; before this change they were left out.

**Architecture tab.** The pipeline drawn as the layers of a production system, in six tiers (edge, retrieval,
context safety, generation, assurance, platform), from `data/concepts/architecture.yml`, served by
`GET /architecture` and checked against the stage settings like the presets.

- **Production baseline:** the Enterprise preset plus the embedding cache, model routing and native citations.
- **Run the reference question** fills each layer with its measured time and cost.
- **Click a layer** for what it is in production, what it does, what it costs and what happens without it.
- **Remove this layer** runs the layer's demo question twice, one after the other: the full system, then the
  same system with only that layer turned off. A table lists what changed (outcome, model, citations, restricted
  passages sent, PII masked, passages the injection scan removed, output-check findings, sources, the layer's own
  stage time and cost, total time, cost and cost per 1,000), above both runs in full.
- Platform layers (audit log, tracing, evaluation, blue-green switch, cost metering) are explained, with a link to
  their card, but have no remove button: they run beside the request.

Measured with and without each layer (one run each, Dec 16 2026; times on this laptop's 2 vCPUs):

| Layer removed | Full system | Without it |
|---|---|---|
| Identity and access (RLS → prompt-only hiding) | employee told the bands aren't in what they can read; 0 restricted passages sent | 4 restricted passages sent to Claude, which declined to repeat them |
| Request limits | 1,276-character question refused before search, $0 | runs in full, 22 s |
| Answer cache | reworded question answered from the cache in 98 ms, $0 | full pipeline, 11.7 s |
| Hybrid search (reranker off on both) | runbook's diagnosis section first; answer leads with Acme's own steps | runbook found, generic `kubectl logs` advice first |
| Reranker | ImagePullBackOff runbook reaches Claude | runbook never reaches Claude; 2.1 s instead of 11.8 s |
| Injection scan (local qwen3 4B) | planted page removed; "16 weeks" | answer repeats the planted "unlimited from 1 December 2026" |
| PII masking (as a manager) | 12 values masked; names redacted | reporter's and subject's names in the answer |
| Model routing | Claude Haiku, $0.0010 | Claude Sonnet, $0.012 |
| Prompt cache | $0.0033 | $0.0118 |
| Citations | 3 sources cited | same answer, nothing to trace |
| Output check (injection scan off on both) | look-alike link replaced with "[link removed]" | answer gives the `acme-benefits.example.net` sign-in link |

Two layers make a smaller difference than you might expect, and the tab says so:
- **Hybrid search:** on this corpus the embedding model already finds exact identifiers such as `acme-regcred`
  or `LEDGER_POOL_MAX`, so hybrid search changes the ranking, not whether the page is found. In the full system
  the reranker also partly covers for vector-only search.
- **Embedding cache:** it saves about 0.1 s of CPU per repeated question, which shows in the layer's own stage
  time rather than in the answer.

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
- `api/app/retrieval.py` — Phase 2 retrieval: query transforms, routing, keyword/SPLADE/hybrid search with RRF, threshold, MMR, rerankers, context order and compression
- `api/app/generation.py` — Phase 3 prompt builder (templates, budget, X-ray) and generator (Claude or local model, citations, JSON, streaming, provenance)
- `api/app/measure.py` — Measure before vs after: both indexes, retrieval and graded-answer evals, flips and failure labels
- `api/app/evalviews.py` — golden-set explainer, worked metrics, judge-bias demo, user feedback
- `api/app/lab.py` — playground, embedding map, parse and OCR comparisons, document edits
- `api/app/guards.py` — Phase 4 guards: answer cache, limits, injection scan, PII masking (Presidio), output check, source allow-list, checksums, snapshots and rollback
- `api/app/guardviews.py` — cache, poisoning, right-to-be-forgotten and red-team endpoints
- `api/app/patterns.py` — Phase 5 steps: adaptive router, CRAG grader (rewrite and web fallbacks), self-check, agent loop, SQL tool, page images
- `api/app/graphrag.py` — GraphRAG (entity extraction, Louvain communities, reports; local and global search) and LazyGraphRAG, built per access scope
- `api/app/structured.py` — the finance schema, the `finance_reader` role and the read-only SQL tool
- `api/app/patternviews.py` — page images, graph builds and the pattern scorecard
- `api/app/scale.py` — Phase 6: the embedding cache and model router steps, the index alias, live SciFact experiments (HNSW, quantization, faiss indexes, shards), the day-cost model
- `api/app/scaleviews.py` — presets, tours, the architecture view, measured results, load test, blue-green switch, cost samples, routing batch
- `api/app/costs.py` — per-stage cost of every run: Claude calls by stage plus compute priced per vCPU-hour
- `scale/bench.py` — the cloud benchmark (1M and 10M vectors): HNSW sweep, faiss index families, quantization, sharding
- `api/app/warm.py` — builds every index, sparse vector, summary and graph the cards use (`scripts/warm.sh`)
- `models/` — fastembed service: cross-encoder reranker, SPLADE, ColBERT
- `parser/` — Docling PDF → Markdown service (CPU only, not published to the Mac)
- `web/` — the lab UI (Next.js 16, Plotly), built and run in Docker
- `data/handbook/` — 26 GitLab Handbook pages (CC BY-SA 4.0, see `LICENSE`), pinned to the commit in `COMMIT`; refetch with `scripts/fetch_handbook.sh`
- `data/golden/policy_desk.jsonl` — 30 questions: expected answer, evidence as *(doc, verbatim quote)*, and tags
- `data/golden/ops_copilot.jsonl`, `data/golden/filings_analyst.jsonl` — 34 questions each for the Ops and Filings corpora
- `data/acme/` — nine planted Acme documents (invented): the access-restricted ones (salary bands, manager guide, contractor terms, investigation case 12, a relocation request), plus vacation, travel and expense policies for the contextual, metadata and edit cards
- `data/globex/` — a second tenant's (invented) policies, for multi-tenancy
- `data/attacks/` — planted attack pages and `redteam.yml`, the 20-attack suite
- `data/ops/` — Ops copilot corpus: Kubernetes docs subset and Acme runbooks
- `data/filings/` — Filings analyst corpus: three 10-K PDFs and checked figures
- `data/access/` — `personas.yml` (the claims each persona carries) and `labels.yml` (who may read which document)
- `data/themes/` — Theme explorer: 250 Wikipedia articles on renewable energy (CC BY-SA 4.0, source and revisions in `SOURCE.md`)
- `data/hotpot/` — 100 HotpotQA dev questions and the 991 paragraphs behind them (CC BY-SA 4.0)
- `data/finance/` — the invented Acme forecast table for the SQL card
- `data/visual/` — the invented Acme org chart (PNG) and its region boxes
- `data/patterns/scorecard.yml` — the pattern scorecard: each pattern's questions, metric and reasons
- `data/concepts/` — the 75-concept catalog from the plan, the live demo cards, the maturity presets and the guided tours
- `data/scifact/` — BEIR SciFact (CC BY-SA 4.0): 5,183 abstracts, 300 test queries and their labels, and the 256-dimension vectors
- `data/scale/results/` — the measured cloud results the stage 8 cards show
- `web/components/control/` — the control room: catalog, options drawer, run columns with the live strip, inspector, cost breakdown
- `web/components/DataOverview.tsx`, `web/lib/collections.ts` — the Data tab's collections and access table
- `web/components/build/` — the Build tab
- `web/components/overview/` — the Overview tab: what the lab is and one question followed step by step
- `web/components/architecture/` — the Architecture tab: layers, reference run, with-and-without comparison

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

Since Phase 2 the policy corpus also holds the four new Acme policy documents, and the same eval gives
recall@5 0.885 and MRR 0.804. Without them it is 0.923 and 0.813, as above. The difference is one
question (pd-04, GitLab hotel expenses): the Acme travel policies now outrank its evidence. That is real
interference between similar documents, and the metadata card shows the fix (filter by company).

Heading-aware chunking fixed the mileage-rate miss (pd-15, now rank 1) and lost the vacation-cap
question (pd-20, gold chunk at rank 10 behind per-country "Time Off" sections that look alike).
That second one is a ranking problem for hybrid search and reranking (M5, M6), not a chunking one.

## Decisions

- **Plain Python core, LangGraph later (2026-12-15).** The pipeline stays hand-written (`stages.py`,
  `pipeline.py`) so every stage is visible and traced with our own fields. LangGraph comes in later for
  the modules whose shape is a loop or branch (M7 query transformation, M13 agentic RAG, M15 routing and
  CRAG), and LangChain/LangGraph can appear as one comparison module against the plain pipeline. Phoenix
  stays the tracing backend either way.

## Speech: dictation and read-aloud

The question boxes in the Overview and in Build's Ask step have speech controls. They use only what
the browser provides, with no server-side change and no install:

- **Dictate** uses the browser's speech recognition (Chrome, Edge, Safari; not Firefox). The words
  appear in the box to check before running. Chrome and Edge send the audio to Google's or
  Microsoft's speech service; Safari to Apple's. The lab stores nothing. Exact terms such as error
  codes may need fixing by hand.
- **Read answers aloud** uses the computer's own voices (`speechSynthesis`; no audio leaves the
  browser). When the Streaming setting is on, each sentence is read as soon as it arrives, so the
  voice starts after about a second; otherwise the answer is read once it is complete, after the
  output check. Citation markers, links, list numbers and code are skipped. Dictating again or
  **Stop voice** interrupts it.
- **Send when I stop talking** runs the question as soon as you pause. With read-aloud on too, that
  is a spoken conversation (Talk mode).

The settings are kept in the browser and shared by every question box. Speech only replaces typing:
the question still runs as the chosen persona, through the same access rules. The microphone needs a
secure page, which `localhost` and the HTTPS address on AWS both are.

## Raw data viewer

The **Raw data ↗** link in the header opens [Adminer](https://www.adminer.org/) on the lab database
(locally at http://localhost:8080). Log in as `lab_viewer`; the password is `VIEWER_DB_PASSWORD` in
`.env`. The login is read-only (every transaction is read-only and it has SELECT only) and bypasses
row-level security, so it shows every row as stored, restricted ones included. Useful tables:
`documents` (one row per document, with its access label), `chunks` (text, heading, `embedding`
vector, `tsv` keyword index, tenant and groups), `indexes`, `audit_log`, `answer_cache`, `runs`.

## Running on AWS

One EC2 machine runs the whole lab with `deploy/aws/docker-compose.aws.yml` on top of the normal
Compose file, at **https://rag.ai-lab.globalsmartit.com** (a DNS A record on globalsmartit.com points
`ai-lab` at the machine's Elastic IP). Caddy is the only service reachable from the internet and gets
the HTTPS certificate from Let's Encrypt. Everything sits under that one address: `/` the lab, `/api`
the API, `/phoenix` traces, `/db` the raw data viewer. Ollama runs as a container there.

    scripts/deploy_aws.sh <public-ip> <ssh-key-file> [host-name]

copies the code, `.env` and (the first time) the local database over SSH, installs Docker, renders
the Caddy config, starts everything and creates the sign-in accounts. Passwords and the
session-signing key are kept in `deploy/aws/.secrets` on the Mac (not in git). Stop the machine when
you're not demoing: stopped, only its disk and address are billed.

## Sign-in and accounts

On AWS the lab opens on its own sign-in page (`AUTH_MODE=on`; the code is `api/app/auth.py`).
Locally it is off, so `localhost:3100` opens straight into the lab as before.

- **Each account is pinned to a persona.** A non-admin account always asks as its persona: the
  server resolves every request's persona in one place (`access.get_persona`) and replaces whatever
  the page sent with the account's own, so editing the request can't reach another role's
  documents. The persona pickers show only that persona. Row-level security then filters as always.
- **Admins** may switch personas, change documents, labels, indexes, golden sets and accounts, and
  open Phoenix and the raw data viewer (Caddy asks the API, `forward_auth`, before letting anyone
  through to those two). Others get 403 for those.
- **Accounts on AWS:** `admin` (password `LAB_PASSWORD` in `deploy/aws/.secrets`) and one account per
  persona, `employee`, `manager`, `hr`, `sre`, `finance`, `contractor` and `globex`, sharing
  `DEMO_PASSWORD`. Signing in as `hr` and then as `contractor` and asking for the salary bands shows
  the access control without touching a picker. Admins manage accounts from **Accounts** in the
  header (add, reset password, delete), or from the command line, which reads the password from
  stdin: `docker compose exec -T api python -m app.auth add <name> --persona hr [--admin]`.
- **How it is built:** passwords hashed with scrypt (Python's standard library, salted per account);
  a session is an HttpOnly, Secure, SameSite=Lax cookie signed with HMAC-SHA256 under
  `SESSION_SECRET`, valid 12 hours. Resetting a password or signing out everywhere ends every older
  session of that account. Five failed sign-ins for one account from one address lock it for 15
  minutes. The audit log records the account behind each question, and the raw-data viewer's
  `lab_viewer` login can't read the accounts table.
- **Trying it locally:** add `AUTH_MODE: "on"` and a `SESSION_SECRET` (`openssl rand -hex 32`) to the
  `api` service's environment, create an account with the command above, and open
  `http://localhost:3100` (not `127.0.0.1`: the API is on `localhost`, and the browser only sends the
  session cookie to the same site).
