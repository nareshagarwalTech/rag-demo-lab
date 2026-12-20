import type {
  Architecture, Scorecard, Preset, Tour, Measured, LiveHnsw, QuantRow, IndexRow, LiveShards, Alias, CostBoard,
  AskResult, AuditEntry, ConceptCatalog, GoldenExplain, JudgeBias, MetricsExplain, PoisonResult, ForgetResult, RedTeamResult, Config, ControlResult, Doc, DocChunks, Persona, RunSettings, StageSchema,
  StreamEvent, DraftResult, EvalListItem, EvalResult, Experiment, ExperimentSummary,
  GoldenQ, GoldenQuestion, GoldenSet, GoldenSetSummary, IndexStatus, Job, NamedConfig, Options,
  EditResult, EmbeddingMap, LabUser, LabAccount, EvalVariant, OcrDemo, ParseCompare, Playground, AccessChange,
} from "./types";

export const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
export const PHOENIX = process.env.NEXT_PUBLIC_PHOENIX_URL || "http://localhost:6006";
/** The raw-data viewer (Adminer), opened on the lab database with the read-only lab_viewer login. */
export const ADMINER = (process.env.NEXT_PUBLIC_ADMINER_URL || "http://localhost:8080") + "/?pgsql=db&username=lab_viewer&db=rag&ns=public";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(API + path, { credentials: "include", ...init });
  } catch {
    throw new Error(`Can't reach the lab API at ${API}. Is \`docker compose up\` running?`);
  }
  const body = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith("/auth/")) window.dispatchEvent(new Event("lab:signin"));
  if (!r.ok) {
    const d = (body as { detail?: unknown }).detail;
    throw new Error(typeof d === "string" ? d : `${r.status} ${r.statusText}`);
  }
  return body as T;
}

const post = <T,>(path: string, data: unknown) =>
  req<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const put = <T,>(path: string, data: unknown) =>
  req<T>(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const del = (path: string) => req(path, { method: "DELETE" });

export const indexKey = (c: Config) => `${c.chunker}-${c.chunk_chars}-${c.chunk_overlap}|${c.embed_model}`;

export const api = {
  options: () => req<Options>("/options"),
  documents: () => req<Doc[]>("/documents"),
  document: (slug: string, c: Config) =>
    req<DocChunks>(
      `/documents/${encodeURIComponent(slug)}?` +
        new URLSearchParams({ chunker: c.chunker, chunk_chars: String(c.chunk_chars), chunk_overlap: String(c.chunk_overlap), embed_model: c.embed_model }),
    ),
  upload: (file: File, label?: { tenant: string; groups: string[] } | null) => {
    const fd = new FormData();
    fd.append("file", file);
    if (label) { fd.append("tenant", label.tenant); fd.append("groups", label.groups.join(",")); }
    return req<Job>("/documents", { method: "POST", body: fd });
  },
  inspect: (body: Record<string, unknown>) => post<import("./types").Inspect>("/inspect", body),
  accessScopes: () => req<{ tenants: string[]; groups: string[]; personas: Persona[] }>("/access/scopes"),
  setAccess: (slug: string, tenant: string, groups: string[]) =>
    put<AccessChange>(`/documents/${encodeURIComponent(slug)}/access`, { tenant, groups }),
  resetAccess: (slug: string) =>
    req<AccessChange>(`/documents/${encodeURIComponent(slug)}/access`, { method: "DELETE" }),
  deleteDocument: (slug: string) => req(`/documents/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  indexStatus: (c: Config, docs?: string[] | null) => post<IndexStatus>("/indexes/status", { ...c, docs: docs || null }),
  buildIndex: (c: Config, docs?: string[] | null) => post<Job>("/indexes", { ...c, docs: docs || null }),
  ask: (question: string, config: Config, docs: string[] | null, golden_id?: string | null, golden_set_id?: number | null,
        score = true, judge_model?: string) =>
    post<AskResult>("/ask", {
      question, config, docs: docs && docs.length ? docs : null, golden_id: golden_id || null,
      golden_set_id: golden_set_id ?? null, score, judge_model,
    }),
  golden: (setId?: number | null) => req<GoldenQ[]>(`/golden${setId ? `?set_id=${setId}` : ""}`),

  goldenSets: () => req<GoldenSetSummary[]>("/golden-sets"),
  goldenSet: (id: number, docs?: string[]) =>
    req<GoldenSet>(`/golden-sets/${id}${docs && docs.length ? `?docs=${encodeURIComponent(docs.join(","))}` : ""}`),
  createGoldenSet: (body: { name: string; docs: string[] | null; questions: GoldenQuestion[]; source?: string }) =>
    post<GoldenSet>("/golden-sets", body),
  updateGoldenSet: (id: number, body: { name: string; docs: string[] | null; questions: GoldenQuestion[] }) =>
    put<GoldenSet>(`/golden-sets/${id}`, body),
  deleteGoldenSet: (id: number) => del(`/golden-sets/${id}`),
  uploadGoldenSet: (file: File, name: string, docs: string[]) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("name", name);
    fd.append("docs", docs.join(","));
    return req<GoldenSet>("/golden-sets/upload", { method: "POST", body: fd });
  },
  draftGolden: (docs: string[], n: number, model?: string) => post<Job<DraftResult>>("/golden-sets/draft", { docs, n, model }),
  templateUrl: () => `${API}/golden-sets/template.csv`,

  experiments: () => req<ExperimentSummary[]>("/experiments"),
  experiment: (id: number) => req<Experiment>(`/experiments/${id}`),
  createExperiment: (body: { name: string; docs: string[]; golden_set_id: number | null; configs: NamedConfig[] }) =>
    post<Experiment>("/experiments", body),
  updateExperiment: (id: number, body: { name: string; docs: string[]; golden_set_id: number | null; configs: NamedConfig[] }) =>
    put<Experiment>(`/experiments/${id}`, body),
  deleteExperiment: (id: number) => del(`/experiments/${id}`),
  runExperiment: (id: number, kind: "load" | "retrieval" | "answers", judge_model?: string, only?: string[]) =>
    post<Job>(`/experiments/${id}/run`, { kind, judge_model, only }),
  evalRetrieval: (c: Config) => post<Job>("/eval/retrieval", c),
  evalAnswers: (c: Config, judgeModel?: string) =>
    post<Job>(`/eval/answers${judgeModel ? `?judge_model=${encodeURIComponent(judgeModel)}` : ""}`, c),
  evals: () => req<EvalListItem[]>("/evals"),
  evalById: <R,>(id: number) => req<EvalResult<R>>(`/evals/${id}`),
  job: <R,>(id: string) => req<Job<R>>(`/jobs/${id}`),

  stages: () => req<{ stages: StageSchema[]; defaults: RunSettings }>("/stages"),
  personas: () => req<{ default: string; pinned?: boolean; personas: Persona[] }>("/personas"),
  me: () => req<{ auth: "on" | "off"; user: LabUser | null }>("/auth/me"),
  login: (username: string, password: string) =>
    post<{ auth: "on" | "off"; user?: LabUser }>("/auth/login", { username, password }),
  logout: (everywhere = false) => post<{ signed_out: boolean }>(`/auth/logout${everywhere ? "?everywhere=true" : ""}`, {}),
  users: () => req<LabAccount[]>("/auth/users"),
  addUser: (u: { username: string; password: string; persona: string; is_admin: boolean }) => post<{ ok: boolean }>("/auth/users", u),
  setPassword: (username: string, password: string) =>
    post<{ ok: boolean }>(`/auth/users/${encodeURIComponent(username)}/password`, { password }),
  deleteUser: (username: string) => del(`/auth/users/${encodeURIComponent(username)}`),
  concepts: () => req<ConceptCatalog>("/concepts"),
  audit: (limit = 20) => req<AuditEntry[]>(`/audit?limit=${limit}`),
  corpora: () => req<{ corpora: { corpus: string; documents: number; chars: number }[]; loading: Record<string, unknown> }>("/corpora"),
  playground: (sentences: string[], model?: string, dims = 0) => post<Playground>("/embed/playground", { sentences, model, dims }),
  map: (options: RunSettings, questions: string[], persona?: string) => post<EmbeddingMap>("/map", { options, questions, persona }),
  docChunks: (slug: string, options: RunSettings) =>
    req<DocChunks>(`/documents/${encodeURIComponent(slug)}?` + new URLSearchParams(
      Object.fromEntries(["chunker", "chunk_chars", "chunk_overlap", "embed_model"].filter((k) => options[k] !== undefined)
        .map((k) => [k, String(options[k])])))),
  editDoc: (slug: string, find: string, replace: string, options: RunSettings) =>
    post<EditResult>(`/documents/${encodeURIComponent(slug)}/edit`, { find, replace, options }),
  restoreDoc: (slug: string, options: RunSettings) => post<EditResult>(`/documents/${encodeURIComponent(slug)}/restore`, options),
  parseCompare: (slug?: string, page?: number) =>
    req<ParseCompare>(`/parse/compare?` + new URLSearchParams({ ...(slug ? { slug } : {}), ...(page ? { page: String(page) } : {}) })),
  ocrDemo: (slug?: string) => post<OcrDemo>("/ocr/demo", slug ? { slug } : {}),
  measure: (body: { base: RunSettings; change: RunSettings; golden_set_id?: number | null; persona?: string; answers?: number }) =>
    post<Job & { estimate_usd: number }>("/measure", body),
  cacheClear: () => post<{ cleared: number }>("/guard/cache/clear", {}),
  poison: (body: { action: "status" | "upload" | "rollback"; allowlist?: string; checksums?: string }) =>
    post<PoisonResult>("/guard/poison", body),
  forget: (action: "status" | "erase" | "restore") => post<ForgetResult>("/guard/forget", { action }),
  redteam: () => req<{ model: string; last: RedTeamResult | null; attacks: unknown[] }>("/guard/redteam"),
  redteamRun: () => post<Job>("/guard/redteam", {}),
  scorecard: () => req<{ suites: { pattern: string; card: string; data: string; metric_label: string; questions: number }[];
                         last: Scorecard | null }>("/patterns/scorecard"),
  scorecardRun: (patterns?: string[]) => post<Job>("/patterns/scorecard", { patterns: patterns || null }),
  graphBuild: (body: { corpus: string; persona: string; mode: string }) => post<Job>("/graph/build", body),
  // Phase 6: scale and FinOps
  presets: () => req<Record<string, Preset>>("/presets"),
  tours: () => req<Record<string, Tour>>("/tours"),
  architecture: () => req<Architecture>("/architecture"),
  measured: () => req<Measured>("/scale/results"),
  liveHnsw: (body: { m: number; ef_construction: number; ef_search: number }) => post<LiveHnsw>("/scale/live/hnsw", body),
  liveQuant: (candidates = 40) => post<{ n: number; types: QuantRow[] }>(`/scale/live/quant?candidates=${candidates}`, {}),
  liveIndexes: (nprobe = 8) => post<{ n: number; nprobe: number; indexes: IndexRow[] }>(`/scale/live/indexes?nprobe=${nprobe}`, {}),
  liveShards: () => post<LiveShards>("/scale/live/shards", {}),
  loadtest: (body: { users: number; seconds: number; mode: string }) => post<Job>("/scale/loadtest", body),
  alias: () => req<Alias>("/scale/alias"),
  bluegreen: (embed_model: string) => post<Job>("/scale/bluegreen", { embed_model }),
  cost: () => req<CostBoard>("/scale/cost"),
  costSample: (preset: string) => post<Job>(`/scale/cost/sample?preset=${encodeURIComponent(preset)}`, {}),
  routingBatch: (on: boolean) => post<Job>(`/scale/routing?model_routing=${on ? "on" : "off"}`, {}),
  goldenExplain: (golden_set_id: number | null, options: RunSettings) => post<GoldenExplain>("/golden/explain", { golden_set_id, options }),
  metricsExplain: (body: { golden_set_id: number | null; question_id: string; k: number; options: RunSettings; persona?: string }) =>
    post<MetricsExplain>("/metrics/explain", body),
  judgeBias: (body: { question?: string; short?: string; long?: string; model?: string }) => post<JudgeBias>("/judge/bias", body),
  feedback: (body: { question: string; answer: string; rating: "up" | "down"; comment?: string; persona?: string;
                     trace_id?: string; config?: RunSettings }) =>
    post<{ recorded: boolean; added_to_golden_set: number | null; golden_set?: string; n?: number; duplicate?: boolean }>("/feedback", body),
  evalCompare: (variants: { label: string; options: RunSettings }[], golden_set_id?: number | null) =>
    post<{ golden_set_id: number; golden_set: string; variants: EvalVariant[] }>("/eval/compare", { variants, golden_set_id }),
};

/** One run through POST /ask/stream: calls onEvent as each stage starts and ends, and
 *  resolves with the result (or rejects with the run's error). */
export async function askStream(
  body: { question: string; config: RunSettings; persona: string; score?: boolean; history?: string[]; docs?: string[] },
  onEvent: (e: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<ControlResult> {
  let r: Response;
  try {
    r = await fetch(API + "/ask/stream", {
      method: "POST", credentials: "include", headers: { "content-type": "application/json" },
      body: JSON.stringify({ score: false, ...body }), signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new Error(`Can't reach the lab API at ${API}. Is \`docker compose up\` running?`);
  }
  if (!r.ok || !r.body) {
    const b = (await r.json().catch(() => ({}))) as { detail?: unknown };
    throw new Error(typeof b.detail === "string" ? b.detail : `${r.status} ${r.statusText}`);
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let result: ControlResult | null = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const line = buf.slice(0, i).split("\n").find((l) => l.startsWith("data: "));
      buf = buf.slice(i + 2);
      if (!line) continue;
      const e = JSON.parse(line.slice(6)) as StreamEvent;
      onEvent(e);
      if (e.type === "result") result = e.result;
      if (e.type === "error") throw new Error(e.error);
    }
  }
  if (!result) throw new Error("The run ended without a result");
  return result;
}

/** Poll a background job until it finishes; returns its result or throws its error. */
export async function waitJob<R>(job: Job, onProgress?: (j: Job<R>) => void): Promise<R> {
  let j = job as Job<R>;
  while (j.status === "running") {
    await new Promise((res) => setTimeout(res, 800));
    j = await api.job<R>(job.id);
    onProgress?.(j);
  }
  if (j.status === "error") throw new Error(j.error || "job failed");
  return j.result as R;
}

/** Build whatever the config's index lacks (chunk + embed), reporting progress. */
export async function ensureIndex(c: Config, onProgress?: (j: Job) => void): Promise<IndexStatus> {
  const s = await api.indexStatus(c);
  if (s.ready) return s;
  const job = await api.buildIndex(c);
  onProgress?.(job);
  await waitJob(job, onProgress);
  return api.indexStatus(c);
}

/** Rough cost of grading every question once with this config (answer + grader call). */
export function estimateGrading(c: Config, judge: string, options: Options, n = 30) {
  const price = (m: string) => options.models.find((x) => x.id === m) || { input_per_mtok: 0, output_per_mtok: 0 };
  const inTok = 400 + c.top_k * Math.min(800, c.chunk_chars / 3.6);
  const a = price(c.model), j = price(judge);
  const answer = (n * (inTok * a.input_per_mtok + 320 * a.output_per_mtok)) / 1e6;
  const grade = (n * ((inTok + 500) * j.input_per_mtok + 350 * j.output_per_mtok)) / 1e6;
  return { answer, grade, total: answer + grade };
}

export const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
export const fmtUsd = (u: number) => (u < 0.01 ? `$${u.toFixed(4)}` : `$${u.toFixed(3)}`);
export const shortModel = (m: string) => m.replace("claude-", "").replace(/-(\d)-(\d)/, " $1.$2");
