import type { AskResult, Config, Doc, DocChunks, EvalListItem, EvalResult, GoldenQ, IndexStatus, Job, Options } from "./types";

export const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";
export const PHOENIX = process.env.NEXT_PUBLIC_PHOENIX_URL || "http://localhost:6006";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(API + path, init);
  } catch {
    throw new Error(`Can't reach the lab API at ${API}. Is \`docker compose up\` running?`);
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const d = (body as { detail?: unknown }).detail;
    throw new Error(typeof d === "string" ? d : `${r.status} ${r.statusText}`);
  }
  return body as T;
}

const post = <T,>(path: string, data: unknown) =>
  req<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

export const indexKey = (c: Config) => `${c.chunker}-${c.chunk_chars}-${c.chunk_overlap}|${c.embed_model}`;

export const api = {
  options: () => req<Options>("/options"),
  documents: () => req<Doc[]>("/documents"),
  document: (slug: string, c: Config) =>
    req<DocChunks>(
      `/documents/${encodeURIComponent(slug)}?` +
        new URLSearchParams({ chunker: c.chunker, chunk_chars: String(c.chunk_chars), chunk_overlap: String(c.chunk_overlap), embed_model: c.embed_model }),
    ),
  upload: (file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return req<Job>("/documents", { method: "POST", body: fd });
  },
  deleteDocument: (slug: string) => req(`/documents/${encodeURIComponent(slug)}`, { method: "DELETE" }),
  indexStatus: (c: Config) => post<IndexStatus>("/indexes/status", c),
  buildIndex: (c: Config) => post<Job>("/indexes", c),
  ask: (question: string, config: Config, docs: string[] | null, golden_id?: string | null) =>
    post<AskResult>("/ask", { question, config, docs: docs && docs.length ? docs : null, golden_id: golden_id || null }),
  golden: () => req<GoldenQ[]>("/golden"),
  evalRetrieval: (c: Config) => post<Job>("/eval/retrieval", c),
  evalAnswers: (c: Config, judgeModel?: string) =>
    post<Job>(`/eval/answers${judgeModel ? `?judge_model=${encodeURIComponent(judgeModel)}` : ""}`, c),
  evals: () => req<EvalListItem[]>("/evals"),
  evalById: <R,>(id: number) => req<EvalResult<R>>(`/evals/${id}`),
  job: <R,>(id: string) => req<Job<R>>(`/jobs/${id}`),
};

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

export const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
export const fmtUsd = (u: number) => (u < 0.01 ? `$${u.toFixed(4)}` : `$${u.toFixed(3)}`);
export const shortModel = (m: string) => m.replace("claude-", "").replace(/-(\d)-(\d)/, " $1.$2");
