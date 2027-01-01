# RAG demo lab

A teaching and interview lab for retrieval-augmented generation: a FastAPI pipeline over Postgres +
pgvector, a Next.js UI with 75 live concept cards, and personas whose access is enforced by Postgres
row-level security. `README.md` is the full reference (every tab, card, measured result and decision);
this file is the short version for working on the code.

## Run, build and check

Everything runs in Docker Compose (Colima on this Mac). Ollama runs natively on the Mac
(`brew services start ollama`) for the GPU; containers reach it at `host.docker.internal:11434`.
Docker commands need to run outside Claude Code's sandbox (the Colima socket is blocked inside it).

```bash
docker compose up -d --build                       # everything; UI http://localhost:3100, API :8000, Phoenix :6006, Adminer :8080
docker compose build api && docker compose up -d api   # after any change in api/ (code is baked into the image, no reload)
docker compose build web && docker compose up -d web   # after any change in web/; this build is also the type check
curl -sf localhost:8000/health                     # wait for the API after a restart (setup runs at startup)
```

There is no linter and no unit-test suite. These are the checks:

| Check | Command | Cost |
|---|---|---|
| Web type check | `docker compose build web`, then grep its output for `error` (`next build` runs `tsc`; `web/` has no local `node_modules`) | free |
| Retrieval eval on the golden set | `docker compose exec api python -m app.eval_retrieval [--k 5] [--chunker fixed]`; baseline recall@5 0.923, MRR 0.813 on the default index | free |
| Chunk heading labels | `docker compose exec api python -m app.check_chunks [--chunker heading\|fixed]` | free |
| End to end, one question | `scripts/ask.sh "How many weeks of paid parental leave does GitLab provide?"`: cited answer and a trace link | ~1 cent |
| Access control | `/ask` with `"question":"What are the salary bands for level 5?"` as `hr` (gets the bands) and `contractor` ("I don't know") | ~2 cents |
| Build every index the cards use | `scripts/warm.sh` (first run ~15 min and ~$0.43; then ~1 min) | Claude calls |

Anything that answers questions calls Claude on the key in `.env`. Say what a check will cost before
running the paid ones, and prefer the free ones.

## How the code is organized

- `api/app/` — the FastAPI service (`main.py` holds the routes; most `*views.py` files add routers).
  - `config.py` — `RunConfig`: a run is a config plus a question. Every switch is a field here.
  - `stages.py` — the stage engine: one class per pipeline step, each declaring its settings in
    `OPTIONS` (`Option(key, label, help, type, choices, ..., rebuilds_index)`). `GET /stages` serves
    them and the UI builds every settings control from them; the API validates configs against them.
  - `pipeline.py` — startup setup (`setup()`: schema, corpora, labels, roles), ingestion and the query
    pipeline. `store.py` — schema and document upserts. `retrieval.py` — search, fusion, rerankers.
    `generation.py` — prompts, Claude or local model, citations, streaming.
  - `access.py` — personas, access labels, the `lab_reader` role, row-level security policies, the
    audit log and the read-only `lab_viewer` login.
  - `guards.py`, `patterns.py`, `graphrag.py`, `structured.py`, `scale.py`, `costs.py` — the phase 4–6
    features (guards, agentic patterns, GraphRAG, SQL tool, scale and caching, cost per stage).
- `web/` — Next.js UI. `app/page.tsx` is the shell with the tabs (Overview, Build, Under the hood,
  Architecture, Control room, Measure, Data); each tab lives in `components/<tab>/`. `lib/api.ts` is the
  API client (including the SSE stream), `lib/types.ts` the shared types, `lib/speech.ts` dictation and
  read-aloud.
- `parser/` (Docling PDF service) and `models/` (fastembed: reranker, SPLADE, ColBERT) are reached only
  by the API.
- `data/` — corpora, golden sets (`golden/`), access rules (`access/personas.yml`, `access/labels.yml`),
  attack pages, and `concepts/` (the catalog, cards, tours, presets, and the per-setting help in
  `option_guide.yml` and `option_tradeoffs.yml`).
- `deploy/aws/` + `scripts/deploy_aws.sh` — the one-machine AWS deployment at rag.ai-lab.globalsmartit.com
  behind Caddy (HTTPS) and the lab's sign-in page. `scale/bench.py` — the cloud vector benchmark.

## Conventions and gotchas

- **Adding a setting:** add the field to `RunConfig`, an `Option` to the stage's `OPTIONS`, and an entry
  in both `data/concepts/option_guide.yml` (when, per-choice notes) and `option_tradeoffs.yml`
  (production, scenario, benefit, cost). Quote any YAML value that contains `: `.
- **Access is enforced in the database.** Query `chunks`, `documents` or `summaries` for a person only
  inside `access.as_persona(conn, persona)`; never filter restricted rows in Python or the prompt.
  Changing a document's label goes through `access.set_label`, which also relabels chunks and drops
  cached answers.
- **Golden-set evidence is stored as quotes, not chunk ids**, so it survives re-chunking. Keep it that way.
- **Each chunking + embedding combination is its own index** (`index_key`, e.g.
  `heading-1800-200|qwen3-embedding:0.6b`); options marked `rebuilds_index` need a build, not just a query.
- **Sign-in (`api/app/auth.py`) is off locally and on for AWS.** With it on, a non-admin account is
  pinned to its persona inside `access.get_persona`, and admin-only routes are listed in
  `ADMIN_WRITE_PREFIXES`; a new route that changes shared state belongs there. Test it locally on
  `localhost:3100`, not `127.0.0.1`.
- **`NEXT_PUBLIC_*` values are baked in at build time** (`web/Dockerfile`); change them by rebuilding web.
- **In browser checks, every tab is mounted at once**, so buttons and fields with the same label exist
  in several tabs. Scope selectors to the tab being tested.
- **Measured numbers in the README and the plan doc come from real runs.** If a change moves them,
  re-measure rather than edit the figure.

## Secrets and approvals

- Never print or echo `ANTHROPIC_API_KEY` or anything else from `.env`, `deploy/aws/.secrets` or
  `deploy/aws/rag-lab-key`. All three are git-ignored; keep them that way.
- Ask before installing anything new (Python or npm packages, Docker images, Ollama models).
- The AWS machine (us-east-2, details in `README.md` → Running on AWS) is left **stopped** when idle and
  costs money while running. Starting it, deploying to it or creating AWS resources needs the user's
  go-ahead.
- Commit locally, and ask before pushing to GitHub.

## Interface: Standard UI

Every screen follows the Standard UI design system. Use the `standard-ui` skill for any interface work.

- Colours, radii, shadows and type sizes come from tokens: `bg-card`, `text-muted-foreground`, `border-border`,
  `var(--primary)`. Never a raw colour or a Tailwind palette class such as `bg-blue-600`.
- `web/app/standard-ui/` is a copy of https://github.com/nareshagarwalTech/standard-ui. Do not edit it: change the design
  there and run its `scripts/sync.mjs`.
- This app has no Tailwind. `web/app/globals.css` holds its own classes and uses the token variables; `web/app/layout.tsx` imports `standard-ui/standard-ui.css` before it. `<html data-theme="dark">` switches the theme.
- Category colours: A `--primary`, B `--orange`, C `--info`, D `--violet`. Plotly and canvas drawings read the token values from the page, because they cannot use CSS variables.
- `npm --prefix web run ui:check` lists anything that is not a token. Keep it at 0 errors.
