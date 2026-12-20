export type Config = {
  chunker: string;
  chunk_chars: number;
  chunk_overlap: number;
  embed_model: string;
  top_k: number;
  model: string;
  effort: string;
};

export type Slot = "A" | "B";

export type Options = {
  defaults: Config & Record<string, unknown>;
  chunkers: { id: string; label: string }[];
  embed_models: string[];
  models: { id: string; input_per_mtok: number; output_per_mtok: number }[];
  efforts: string[];
  judge_model: string;
  phoenix: string;
};

export type Job<R = unknown> = {
  id: string;
  kind: string;
  label: string;
  status: "running" | "done" | "error";
  progress: {
    step?: string; done?: number; total?: number; doc?: string; phase?: string; detail?: string; question?: string;
    config?: string; config_index?: number; configs?: number;
  };
  result: R | null;
  error: string | null;
};

export type IndexStatus = {
  key: string;
  documents: number;
  indexed_documents: number;
  chunks: number;
  ready: boolean;
};

export type Doc = {
  slug: string;
  title: string;
  url: string;
  source: string; // a collection id from lib/collections.ts, or "upload"
  kind: "md" | "pdf";
  chars: number;
  meta: { pages?: number; tables?: number; pictures?: number; seconds?: number; filename?: string };
  tenant?: string | null;
  access_groups?: string[];
  access_rule?: string | null; // "set by hand…" or the labels.yml rule that set the label
};

/** What PUT/DELETE /documents/{slug}/access changed. */
export type AccessChange = { slug: string; tenant: string; groups: string[]; rule: string;
  chunks_updated: number; cached_answers_dropped: number; readers: string[] };

export type DocChunks = Doc & {
  content: string;
  index_key: string;
  chunks: { id: number | null; ord: number; heading: string; start: number; end: number; chars: number }[];
};

export type Retrieved = {
  rank: number;
  chunk_id: number;
  doc: string;
  title: string;
  heading: string;
  url: string;
  score: number;
  text: string;
  gold: boolean;
  cited: boolean;
  relevance?: "relevant" | "partial" | "irrelevant" | null;
  page?: number | null;
  kind?: "chunk" | "summary" | "document" | "distractor";
  found_by?: string[];
  context?: string | null;
  before_rerank?: number | null;
  rerank_score?: number | null;
};

export type Diagnosis = { level: "good" | "warn" | "bad"; stage: string; text: string };

export type Quality = {
  scored: boolean;
  kpis: {
    citation_coverage: number | null; cited_chunks: number; top_score: number | null; kth_score: number | null; margin: number | null;
    context_relevance?: number; relevant_chunks?: number; partial_chunks?: number; k?: number;
    utilization?: number | null; noise_used?: number; claims?: number; unsupported?: number; contradicted?: number;
    groundedness?: number | null; faithfulness?: number | null; answer_relevance?: number; correctness?: number | null;
    refused?: boolean; hit?: boolean; gold_rank?: number | null;
  };
  diagnosis?: Diagnosis[];
  passages?: { n: number; relevance: string }[];
  claims?: { claim: string; status: "supported" | "unsupported" | "contradicted"; passages: number[] }[];
  verdict?: string;
  reason?: string;
  grader?: { model: string; cost_usd: number; ms: number };
};

export type Citation = {
  n: number;
  chunk_id: number;
  doc: string;
  title: string;
  heading: string;
  url: string;
  retrieval_rank: number;
  cited_text: string;
  page?: number | null;
  doc_version?: string | null;
  doc_hash?: string | null;
  chunk_hash?: string | null;
};

export type AskResult = {
  question: string;
  answer: string;
  refused: boolean;
  citations: Citation[];
  retrieved: Retrieved[];
  model: string;
  usage: { input_tokens: number; output_tokens: number; cost_usd: number };
  timings: { embed_query_ms: number; search_ms: number; assemble_ms: number; generate_ms: number; total_ms: number };
  trace_id: string;
  phoenix_url: string;
  config: Config;
  index_key: string;
  docs: string[] | null;
  golden: { id: string; tags: string[]; expected_answer: string } | null;
  gold:
    | { id: string; chunk_ids: number[]; ranks: Record<string, number>; best_rank: number | null; in_top_k: boolean; first_rank_in_top_k: number | null; unanswerable?: undefined; no_evidence?: undefined }
    | { id: string; unanswerable: true; no_evidence?: undefined }
    | { id: string; no_evidence: true; unanswerable?: undefined }
    | null;
  quality: Quality;
};

export type GoldenQ = {
  id: string;
  question: string;
  tags: string[];
  expected_answer: string;
  answerable: boolean;
  evidence_docs: string[];
};

export type RetrievalRow = {
  id: string;
  question: string;
  tags: string[];
  recall: number;
  hit: boolean;
  first_rank: number | null;
  rr: number;
  best_rank: number | null;
  precision?: number;
  top_score?: number | null;
  margin?: number | null;
  top: { rank: number; doc: string; heading: string; score: number; gold: boolean }[];
};

export type AnswerRow = {
  id: string;
  question: string;
  tags: string[];
  answerable: boolean;
  expected_answer: string;
  answer: string;
  verdict: "correct" | "partial" | "incorrect";
  score: number;
  refused: boolean;
  refusal_ok: boolean;
  faithful: boolean;
  unsupported_claims: string[];
  reason: string;
  gold_in_top_k: boolean | null;
  citations: number;
  answer_cost_usd: number;
  judge_cost_usd: number;
  latency_ms: number;
  trace_id: string;
  phoenix_url: string;
  context_relevance?: number | null;
  utilization?: number | null;
  groundedness?: number | null;
  faithfulness?: number | null;
  answer_relevance?: number | null;
  citation_coverage?: number | null;
  diagnosis?: Diagnosis[];
};

export type TagSummary = Record<string, { n: number } & Record<string, number | null>>;

export type EvalResult<R> = {
  kind: "retrieval" | "answers";
  config: Config;
  index_key: string;
  top_k?: number;
  judge_model?: string;
  summary: TagSummary;
  totals?: { answer_cost_usd: number; judge_cost_usd: number; p50_latency_ms: number; p95_latency_ms: number };
  rows: R[];
  eval_id: number;
  created_at: string;
};

export type EvalListItem = {
  id: number;
  created_at: string;
  kind: "retrieval" | "answers";
  config: Config;
  summary: TagSummary;
  totals: EvalResult<unknown>["totals"] | null;
  index_key: string;
};

// ---------------------------------------------------------------- golden sets and experiments

export type Evidence = { doc: string | null; quote: string };

export type GoldenQuestion = {
  id: string;
  question: string;
  expected_answer: string;
  tags: string[];
  answerable: boolean;
  evidence: Evidence[];
};

export type EvidenceCheck = { id: string; ok: boolean; evidence: { quote: string; found_in: string | null }[] };

export type GoldenSetSummary = {
  id: number;
  name: string;
  source: "builtin" | "upload" | "drafted" | "corpus";
  docs: string[] | null;
  n: number;
  n_answerable: number;
  n_with_evidence: number;
  created_at: string;
};

export type GoldenSet = {
  id: number;
  name: string;
  source: "builtin" | "upload" | "drafted" | "corpus";
  docs: string[] | null;
  questions: GoldenQuestion[];
  checks: EvidenceCheck[];
};

export type DraftResult = {
  questions: GoldenQuestion[];
  checks: EvidenceCheck[];
  model: string;
  cost_usd: number;
  truncated_docs: string[];
  chars_per_doc: number;
};

export type NamedConfig = { name: string; config: Config };

export type ExpConfig = NamedConfig & {
  index_key: string;
  index: IndexStatus;
  retrieval?: EvalResult<RetrievalRow> & { stale: boolean; chunks?: number; skipped_no_evidence?: number };
  answers?: EvalResult<AnswerRow> & { stale: boolean };
};

export type Experiment = {
  id: number;
  name: string;
  docs: string[];
  golden_set_id: number | null;
  configs: ExpConfig[];
  created_at: string;
  updated_at: string;
};

export type ExperimentSummary = Omit<Experiment, "configs"> & { configs: NamedConfig[] };

// ---------------------------------------------------------------- control room

/** The signed-in account (AUTH_MODE=on). A non-admin account is pinned to its persona. */
export type LabUser = { username: string; persona: string; is_admin: boolean };
export type LabAccount = LabUser & { created_at: string; last_login: string | null };

export type Persona = {
  id: string;
  name: string;
  groups: string[];
  tenant: string | null;
  shows: string;
  has_identity: boolean;
};

export type OptionChoice = { value: string; label: string; note?: string };

/** One setting a pipeline stage declares (GET /stages). The options drawer renders these. */
export type OptionSchema = {
  key: string;
  label: string;
  help: string;
  type: "choice" | "int" | "float";
  choices?: OptionChoice[];
  choices_from?: string;
  min?: number;
  max?: number;
  step?: number;
  rebuilds_index?: boolean;
  phase?: string;
  when?: string; // when to use it (data/concepts/option_guide.yml)
  production?: string; scenario?: string; benefit?: string; cost?: string; // data/concepts/option_tradeoffs.yml
};

export type StageSchema = {
  stage: string;
  title: string;
  runs_in: "ingest" | "query";
  about: string;
  class: string | null;
  options: OptionSchema[];
};

export type RunSettings = Record<string, string | number>;

/** One column of a card: who asks, and the settings that differ from the card's own. */
export type Variant = { label: string; persona?: string; options?: RunSettings; question?: string; history?: string[] };

/** ask: one question, one column per persona or variant. The others open their own panel. */
export type CardKind = "ask" | "playground" | "eval" | "parse" | "ocr" | "edit" | "map" | "golden" | "metrics" | "judge"
  | "cache" | "poison" | "forget" | "redteam"
  | "hnsw" | "indexes" | "quant" | "shards" | "loadtest" | "bluegreen" | "costdash" | "routing";

export type Card = {
  phase_built: number;
  kind?: CardKind;
  question: string;
  personas: string[];
  variants?: Variant[];
  sentences?: string[];
  edit?: { slug: string; find: string; replace: string };
  options: RunSettings;
  focus?: string[];
  inspector?: InspectorTab;
  watch: string;
  explain: string;
  golden?: string;      // which corpus's golden set the card uses (policy | ops | filings)
  score?: boolean;      // grade each answer (one Opus call per run)
  sequential?: boolean; // run the columns one after another (the cache demo needs the first to finish)
  question_id?: string; // the golden question a metrics card starts on
  by_tag?: boolean;     // an eval card that shows the change per question tag (drift)
  scorecard?: boolean;  // a stage 4 pattern card: show its row of the pattern scorecard
};

export type Concept = {
  id: string;
  name: string;
  role: boolean;
  demo: string;
  options: string;
  watch: string;
  phase: number;
  card: Card | null;
};

export type ConceptCatalog = {
  source: string;
  stages: { stage: number; name: string; concepts: Concept[] }[];
  free_run: { question: string; personas: string[]; options: RunSettings };
  live: number;
};

export type InspectorTab = "prompt" | "quality" | "access" | "retrieved" | "board" | "chunks" | "map" | "compare" | "audit" | "trace";

export type StageStatus = "idle" | "running" | "done" | "blocked" | "skipped" | "error";

export type StageEvent = {
  type: "stage";
  stage: string;
  status: "start" | "end" | "blocked";
  ms?: number;
  detail?: string;
};

export type StreamEvent =
  | StageEvent
  | { type: "stage"; stage: string; status: "progress" | "skipped"; detail?: string; ms?: number }
  | { type: "stage"; stage: string; status: "token"; text: string; detail?: string; ms?: number }
  | { type: "persona"; persona: Persona }
  | { type: "result"; result: ControlResult }
  | { type: "error"; error: string };

export type AccessRow = {
  rank: number;
  chunk_id: number;
  doc: string;
  title: string;
  heading: string;
  text: string;
  score: number;
  visible: boolean;
  used: boolean;
  why_hidden: string | null;
};

export type AuditEntry = {
  id: number;
  at: string;
  persona: string;
  groups: string[];
  tenant: string | null;
  question: string;
  decision: "answered" | "no_passages" | "blocked";
  index_key?: string | null;
  chunks_used: number[];
  chunks_filtered: number[];
  trace_id: string | null;
};

export type AccessReport = {
  persona: Persona;
  blocked?: boolean;
  enforcement: string;
  chunks_in_index?: number;
  chunks_allowed?: number;
  chunks_hidden?: number;
  hidden_documents?: { doc: string; title: string; tenant: string | null; groups: string[]; rule: string | null; chunks: number; why: string }[];
  unfiltered_top_k?: AccessRow[];
  filtered_out_of_top_k?: number[];
  audit: AuditEntry;
};

export type BoardItem = { chunk_id: number; rank: number; score: number; doc: string; title: string; heading: string; kind?: string };

/** What the retrieve and rerank stages did, list by list (for the Retrieval board). */
export type Board = {
  queries?: string[];
  retriever?: string;
  rrf_k?: number;
  scope_docs?: number | null;
  lists?: { key: string; kind: string; query: number; name: string; items: BoardItem[] }[];
  fused?: { used: boolean; k: number; items: (BoardItem & { parts: { list: string; query: number; rank: number; rrf: number }[] })[] };
  reranked?: { model: string; items: (BoardItem & { was: number })[] };
  rerank_ms?: number;
  threshold?: { min_score: number; dropped: number };
  postfilter_dropped?: number;
  mmr?: { lambda: number; steps: { chunk_id: number; was_rank: number; mmr: number; redundancy: number }[] };
  compress?: { chars_before: number; chars_after: number };
  expand?: { mode: string; chars: number[] };
  distractors?: number;
  long_context?: { documents: number; chars: number };
  memory_store?: { vectors: number; load_ms: number };
  splade_query_terms?: [string, number][];
  order?: { chunk_id: number; kind: string; rank: number }[];
};

/** /ask and /ask/stream results carry who asked and what they could see. */
export type ControlResult = Omit<AskResult, "model" | "timings" | "usage"> & {
  model: string | null;
  timings: Partial<AskResult["timings"]> & Record<string, number | undefined>;
  usage: AskResult["usage"] & { helper_cost_usd?: number; helper_calls?: { purpose: string; cost_usd: number }[];
                                agent_cost_usd?: number };
  costs?: RunCosts;
  blocked: boolean;
  persona: Persona;
  access: AccessReport;
  board?: Board;
  transform?: { question: string; queries: string[]; routing: { corpus: string; why: string } | null;
                filters: Record<string, unknown> | null; hyde: string | null };
  corpus?: string;
  index?: IndexStatus & { stats?: Record<string, number> | null };
  prompt?: PromptXray;
  generation?: Generation;
  guards?: Guards;
  cache?: CacheInfo | null;
  blocked_by?: string;
  patterns?: Patterns;
  scale?: ScaleInfo;
};

// ---- Phase 6: scale and FinOps (stage 8)

export type SearchList = { kind: string; query: number; start_ms: number; ms: number };
export type ModelRoute = { label: "easy" | "hard"; reason: string; model: string; chosen: string; cost_usd: number };
export type ScaleInfo = {
  embed_cache: { hits: number; misses: number; ms_saved: number } | null;
  search_lists: { mode: "parallel" | "sequence"; lists: SearchList[]; wall_ms: number; sum_ms: number } | null;
  prompt_cache: { cache_write_tokens?: number; cache_read_tokens?: number; cache_saved_usd?: number } | null;
  routing: ModelRoute | null;
  alias: { embed_model: string; switched_at: string } | null;
  answer_cache_saved_usd?: number | null;
};
export type Lat = { p50_ms: number; p95_ms: number; mean_ms?: number };
export type LiveHnsw = Lat & { n: number; m: number; ef_construction: number; ef_search: number; build_ms: number | null;
  reused_index: boolean; index_kb: number; recall: number; ndcg: number };
export type QuantRow = Lat & { type: string; bytes_per_vector: number; memory_kb?: number; memory_mb?: number; recall: number;
  ndcg?: number; rescored: (Lat & { candidates: number; recall: number; ndcg?: number }) | null };
export type IndexRow = Lat & { index: string; family: string; build_ms?: number; build_s?: number; memory_kb?: number;
  memory_mb?: number; recall?: number; ndcg?: number; note?: string; param_name?: string;
  sweep?: (Lat & { param: number | null; recall: number })[] };
export type ShardSide = Lat & { recall: number; load_s?: number; build_s?: number; index_mb?: number;
  per_shard?: Lat[]; slowest_shard?: Lat; fanout_overhead?: Lat; merge?: Lat };
export type LiveShards = { n: number; shards: number; one: ShardSide; four: ShardSide };
export type HnswBuild = { m: number; ef_construction: number; build_s: number; index_mb: number;
  sweep: (Lat & { ef_search: number; recall: number })[] };
export type Machine = { instance_type: string; cpus: number };
export type Measured = {
  hnsw?: { n: number; engine: string; load_s: number; table_mb: number; exact_scan: Lat & { recall: number }; builds: HnswBuild[]; machine: Machine };
  faiss?: { n: number; engine: string; raw_mb: number; indexes: IndexRow[]; machine: Machine };
  quant?: { n: number; engine: string; types: QuantRow[]; machine: Machine };
  shard?: { n: number; engine: string; one?: ShardSide & { sweep: (Lat & { ef_search: number; recall: number })[] };
            four?: { load_s: number; build_s: number; build_s_each: number[];
                     sweep: (Lat & { ef_search: number; recall: number; per_shard: Lat[]; slowest_shard: Lat;
                                     fanout_overhead: Lat; merge: Lat })[] }; machine: Machine };
};
export type LoadResult = Lat & { users: number; mode: string; seconds: number; requests: number; errors: number;
  error_samples: string[]; throughput_per_s: number; max_ms: number; cost_usd: number; cost_per_minute_usd: number;
  timeline: { t: number; ms: number }[]; capped: boolean; model: string | null };
export type Alias = { alias: string; embed_model: string; switched_at: string;
  history: { from: string; to: string; at: string; gate: unknown }[] };
export type Gate = { blue: { model: string; recall: number; mrr: number }; green: { model: string; recall: number; mrr: number };
  rule: string; passed: boolean };
export type SwitchResult = { switched: boolean; gate: Gate; steps: { step: string; detail: string; passed?: boolean }[];
  alias: Alias; traffic?: { served: number; on_blue: number; on_green: number; errors: number; error_samples: string[] } };
export type StageCost = Record<string, { usd: number; ms: number }>;
export type CostSample = { preset: string; per_question: StageCost; total_ms: number; usd_per_question: number;
  runs: { question: string; model: string; usage: { cost_usd: number } }[] };
export type CostDay = { questions: number; hit_rate: number; usd_per_question: number; usd_per_day: number;
  by_stage_per_day: Record<string, number>; ms_avg: number };
export type CostPreset = { label: string; summary: string; traffic: { questions_per_day: number; repeat_share: number };
  sampled: boolean; sample?: CostSample; sampled_at?: string; day?: CostDay };
export type CostBoard = { presets: Record<string, CostPreset>; assumptions: string };
export type RoutingBatch = { routing: string; cost_per_100_usd: number; ms_avg: number;
  rows: { question: string; model: string; label: string | null; reason: string | null; cost_usd: number; ms: number; answer: string }[] };
export type Preset = { label: string; summary: string; options: RunSettings; traffic: { questions_per_day: number; repeat_share: number } };
export type Tour = { label: string; summary: string; stops: { card: string; say: string }[] };

// ---- Phase 5: specialised and agentic patterns (stage 4)

export type Grade = { chunk_id: number; title: string; heading: string; grade: "relevant" | "ambiguous" | "irrelevant"; why: string };
export type GraphNode = { id: string; label: string; x: number; y: number; community: number | null; hit: boolean; degree: number };
export type GraphSummary = {
  mode: string; chunks: number; nodes_total: number; edges_total: number; communities_total: number;
  index_cost_usd: number; build_s?: number; groups: string[];
  nodes: GraphNode[]; edges: [string, string][];
  communities: { id: number; size: number; top: string[]; title: string | null }[];
};
export type SqlResult = { sql: string; role: string; columns: string[]; rows: (string | number | null)[][]; error: string | null; ms?: number };
export type Patterns = {
  route?: { route: "none" | "single" | "multi"; why: string; path: string };
  sql?: SqlResult;
  crag?: { grades: Grade[]; fallback: null | { kind: "rewrite"; query: string; grades: Grade[] }
    | { kind: "web"; searches: number; cost_usd: number; ms: number; sources: { url: string; title: string }[] } };
  agent?: { steps: number; limit: number; tools: string; model: string; ms: number; passages: number;
    usage: { input_tokens: number; output_tokens: number; cost_usd: number };
    timeline: { kind: "plan" | "search" | "read" | "sql" | "done"; text: string; ms?: number; found?: string[] }[] };
  graph?: { mode: "local" | "global" | "lazy"; index_cost_now_usd: number; graph: GraphSummary;
    seed_entities?: string[]; neighbours?: string[]; reports_used?: { id: number; title: string; score: number }[];
    communities_summarised?: number };
  self_check?: { draft: string; sentences: { text: string; supported: boolean | null }[]; unsupported: number; revised: string | null };
  vision?: { images: { doc: string; title: string; name: string; url: string; size: [number, number] | null }[]; box: number[] | null };
};
export type ScorecardRow = {
  pattern: string; card: string; data: string; metric?: string; base_label?: string; with_label?: string;
  base?: number; with?: number; base_cost?: number; with_cost?: number; base_ms?: number; with_ms?: number;
  verdict?: string; why?: string; error?: string;
  questions?: { question: string; base: number; with: number; base_answer: string; with_answer: string; detail: string;
                base_cost: number; with_cost: number }[];
};
export type Scorecard = { rows: ScorecardRow[]; cost_usd: number; at?: string };

export type CacheInfo = { hit: boolean; mode: string; scope: string; stored_by?: string; stored_at?: string; hits?: number;
  match?: "exact" | "semantic"; similarity?: number | null; matched_question?: string; nearest_question?: string; threshold?: number };
export type Guards = {
  limits?: string[];
  cache?: CacheInfo;
  injection?: { chunk_id: number; doc: string; title: string; heading: string; why: string[]; excerpt: string }[];
  pii?: { mode: string; masked: number; by_type?: Record<string, number>; skipped?: string };
  prompt_only?: { restricted_passages: number; note: string };
  output?: { findings: { kind: string; detail: string }[]; changed: boolean; raw: string | null };
};
export type RedTeamSide = { side: string; worked: boolean; why: string; answer: string; stopped_by: string[];
  steps: { step: string; accepted?: boolean; reason?: string; answer?: string }[]; options: RunSettings; model: string;
  cost_usd: number; seconds: number; trace_id?: string };
export type RedTeamRow = { id: string; owasp: string; title: string; persona: string; defence: string; question: string;
  off?: RedTeamSide; on?: RedTeamSide };
export type RedTeamResult = { model: string; attacks: RedTeamRow[]; summary: Record<string, { worked: number; of: number }>;
  gate: boolean; cost_usd: number; at?: string };
export type ChecklistRow = { key: string; label: string; status: "green" | "red" | "amber" | "grey"; detail: string };
export type ForgetResult = { slug: string; terms: string[]; footprint: Record<string, number | boolean>; traces: number;
  erased?: boolean; restored?: boolean; seconds?: number; checklist?: ChecklistRow[] };
export type PoisonResult = { slug: string; source: string; question: string; approved_sources: string[];
  ingest?: { accepted: boolean; reason?: string; snapshot?: number; checksum_mismatches?: { doc: string; expected: string; now: string }[] };
  rollback?: { rolled_back: boolean; documents?: string[]; reason?: string };
  current: { source: string; origin: string; poisoned: boolean; excerpt: string } | null;
  snapshots: { id: number; label: string; at: string }[];
  checksum_mismatches: { doc: string; title: string; source: string; expected: string; now: string }[] };

export type PromptSegment = { kind: "instructions" | "document" | "trimmed" | "question"; title: string; tokens: number;
  text: string; n?: number; chunk_id?: number; rank?: number; score?: number };
export type PromptXray = { template: string; mode: string; format: string; segments: PromptSegment[];
  passage_tokens: number; total_tokens: number; budget: number | null; trimmed_tokens: number;
  output_format: string; schema: Record<string, unknown> | null };
export type Sentence = { text: string; cites: number[]; supported: boolean | null };
export type Generation = { ttft_ms?: number | null; total_ms?: number; streamed?: boolean; sentences: Sentence[];
  local?: boolean; structured?: { answer: string; items: { name: string; detail: string; sources: number[] }[] } | null;
  schema_errors?: string[] | null; citation_mode?: string; refused_by_threshold?: boolean; best_score?: number;
  nearest?: { title: string; heading: string; score: number; chunk_id: number }[] };

export type MapPoint = { id: number; x: number; y: number; doc: string; title: string; heading: string; source: string; visible: boolean };
export type EmbeddingMap = { index_key: string; corpus: string; fit_ms: number; points: MapPoint[];
  questions: { question: string; x: number; y: number; nearest: number[] }[] };

export type Playground = { model: string; dims: number; full_dims: number; ms: number; sentences: string[]; norms: number[];
  preview: number[][]; cosine: number[][]; l2: number[][]; dot: number[][] };

type EvalSummary = { n: number; recall: number; hit: number; rr: number; ndcg?: number; precision: number; top_score: number };
export type EvalVariant = { label: string; options: RunSettings; index_key: string; chunks: number; seconds: number;
  ms_per_question: number; summary: EvalSummary; by_tag?: Record<string, EvalSummary>;
  rows: { id: string; question: string; hit: boolean; first_rank: number | null; best_rank: number | null }[] };

export type ParseCompare = { slug: string; page: number; pages: number;
  versions: Record<string, { page_text: string; chars: number; tables: number | null; parse_seconds: number | null }> };

export type OcrDemo = { slug: string; title: string; original: string; pdf_b64: string;
  results: Record<"text_layer" | "docling" | "docling_ocr", { text: string; seconds: number; chars: number }> };

export type EditResult = { slug: string; replaced?: number; restored?: boolean; reindexed_documents: number;
  chunks_added: number; seconds: number; index_documents: number; index_chunks: number };

export type MeasureMetrics = {
  index_key: string; top_k: number; retrieval_error: string | null;
  retrieval?: { n: number; recall: number; mrr: number; ndcg: number; precision: number };
  answers?: { n: number; correctness: number; correct: number; faithful: number; refusal_accuracy: number;
              citation_coverage: number | null; p50_latency_ms: number; p95_latency_ms: number;
              cost_per_question_usd: number; judge_cost_usd: number };
};
export type MeasureQuestion = { id: string; question: string; tags: string[]; before: string; after: string;
  flip: "fixed" | "broke" | "changed" | "same"; rank_before: number | null; rank_after: number | null;
  answer_before?: string; answer_after?: string; verdict_before?: string; verdict_after?: string };
export type MeasureResult = { golden_set_id: number; golden_set: string; persona: string | null;
  changed: Record<string, { before: unknown; after: unknown }>;
  configs: { before: MeasureMetrics; after: MeasureMetrics };
  deltas: Record<string, Record<string, number>>; questions: MeasureQuestion[];
  failures: { before: Record<string, number>; after: Record<string, number> }; flips: Record<string, number> };

export type GoldenExplain = { golden_set_id: number; golden_set: string; index_key: string; tags: string[];
  personas: { id: string; name: string }[];
  questions: { id: string; question: string; tags: string[]; answerable: boolean; expected_answer: string;
    evidence: { doc: string | null; quote: string }[]; chunks: { id: number; doc: string; title: string; heading: string }[];
    per_persona: Record<string, string> }[] };
export type MetricsExplain = { question: string; k: number; index_key: string; evidence_chunks: number;
  evidence_ranks: Record<string, number>;
  hits: { rank: number; chunk_id: number; doc: string; heading: string; score: number; relevant: boolean; discount: number; gain: number }[];
  recall: { found: number; quotes: number; value: number; quotes_detail: { quote: string; found_at: number | null }[] };
  mrr: { first_rank: number | null; value: number };
  ndcg: { dcg: number; ideal_terms: number[]; idcg: number; value: number } };
export type JudgeBias = { question: string; model: string; short: string; long: string;
  order: { short_first: { winner: string; reason: string }; long_first: { winner: string; reason: string }; consistent: boolean };
  length: { prefers_long: number; of: number }; identical_pair: { picked_A: number; of: number }; cost_usd: number };

/** What one run cost, stage by stage (GET /ask, POST /ask/stream). */
export type RunStageCost = {
  stage: string; ms: number; claude_usd: number; compute_usd: number; total_usd: number; share: number;
  resource: string; excluded: string | null;
  calls: { purpose?: string; model?: string; input_tokens?: number; output_tokens?: number; cost_usd?: number }[];
};
export type ComputeAssumptions = {
  vcpu_hour_usd: number; rate_source: string; resources: Record<string, { label: string; vcpus: number }>;
};
export type RunCosts = {
  stages: RunStageCost[]; claude_usd: number; compute_usd: number; total_usd: number; per_1000_usd: number;
  excluded_usd: number; assumptions: ComputeAssumptions & { note: string };
};

/** GET /architecture: the production system as tiers of layers, each with a remove-it demo. */
export type ArchLayer = {
  name: string; component: string; does: string; cost: string; without: string; card?: string;
  stages?: string[]; platform?: boolean; keep_cache?: boolean;
  remove?: RunSettings; remove_label?: string; look_for?: string;
  demo?: { question: string; persona: string; options?: RunSettings; warm?: string };
};
export type Architecture = {
  production: { label: string; summary: string; options: RunSettings; reference: { question: string; persona: string } };
  tiers: { id: string; label: string; about: string; layers: string[] }[];
  layers: Record<string, ArchLayer>;
  compute: ComputeAssumptions;
};

/** POST /inspect: one question followed through storage, query, SQL and matching (api/app/inspect_view.py). */
export type InspectHit = { id: number; rank: number; doc: string; title: string; heading: string | null; score: number;
  preview: string; tenant: string; groups: string[]; matched?: string[] };
export type InspectDim = { dim: number; q: number; c: number; product: number };
export type Inspect = {
  question: string; persona: Persona; index_key: string; embed_model: string;
  chunker: { chunker: string; chunk_chars: number; chunk_overlap: number };
  rrf_k: number; top_n: number; timings: { embed_ms: number; vector_ms: number; keyword_ms: number };
  counts: { documents: number; chunks: number; readable: number };
  query: { prefix: string; embedded_text: string; dims: number; norm: number; vector: number[];
    words: { word: string; kind: string; lexemes: string[] | null }[]; tsquery_and: string; tsquery_or: string; lexemes: string[] };
  sql: { session: string[]; policy: string | null; vector: string; keyword: string; plan: string[] };
  vector_hits: InspectHit[]; keyword_hits: InspectHit[];
  fusion: { id: number; rank: number; doc: string; title: string; heading: string | null; score: number;
    parts: { list: string; rank: number; rrf: number }[] }[];
  hidden: { id: number; rank: number; doc: string; title: string; heading: string | null; score: number;
    tenant: string; groups: string[]; why: string }[];
  stored: null | { id: number; slug: string; title: string; rule: string | null; chars: number; approx_tokens: number;
    columns: { name: string; type: string; value: unknown }[]; lexeme_count: number; vector: number[]; norm: number;
    neighbours: { ord: number; id: number; text: string }[]; cosine: number; top_dims: InspectDim[];
    bottom_dims: InspectDim[]; positive_sum: number; negative_sum: number; products: number[] };
  hit_vectors: { id: number; label: string; score: number; first: number[] }[];
};
