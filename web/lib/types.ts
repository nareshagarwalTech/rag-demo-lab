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
  source: "handbook" | "upload" | "acme";
  kind: "md" | "pdf";
  chars: number;
  meta: { pages?: number; tables?: number; pictures?: number; seconds?: number; filename?: string };
  tenant?: string | null;
  access_groups?: string[];
};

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
  source: "builtin" | "upload" | "drafted";
  docs: string[] | null;
  n: number;
  n_answerable: number;
  n_with_evidence: number;
  created_at: string;
};

export type GoldenSet = {
  id: number;
  name: string;
  source: "builtin" | "upload" | "drafted";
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

export type Persona = {
  id: string;
  name: string;
  groups: string[];
  tenant: string | null;
  shows: string;
  has_identity: boolean;
};

export type OptionChoice = { value: string; label: string };

/** One setting a pipeline stage declares (GET /stages). The options drawer renders these. */
export type OptionSchema = {
  key: string;
  label: string;
  help: string;
  type: "choice" | "int";
  choices?: OptionChoice[];
  choices_from?: string;
  min?: number;
  max?: number;
  step?: number;
  rebuilds_index?: boolean;
  phase?: string;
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

export type Card = {
  phase_built: number;
  question: string;
  personas: string[];
  options: RunSettings;
  focus?: string[];
  inspector?: InspectorTab;
  watch: string;
  explain: string;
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

export type InspectorTab = "access" | "retrieved" | "audit" | "trace";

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

/** /ask and /ask/stream results carry who asked and what they could see. */
export type ControlResult = Omit<AskResult, "model" | "timings"> & {
  model: string | null;
  timings: Partial<AskResult["timings"]> & { access_ms?: number };
  blocked: boolean;
  persona: Persona;
  access: AccessReport;
};
