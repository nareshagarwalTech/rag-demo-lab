/** The quality KPIs, defined once for every view (scorecard, compare, leaderboards, guide). */
export type KpiKey =
  | "hit" | "context_relevance" | "precision" | "top_score" | "margin"
  | "utilization" | "citation_coverage"
  | "groundedness" | "faithfulness" | "answer_relevance" | "correctness";

export type KpiDef = {
  key: KpiKey;
  label: string;
  group: "Retrieval" | "Context use" | "Generation";
  what: string;          // one line for tooltips and the guide
  how: string;           // how it is measured
  decide: string;        // what a low value tells you to do
  good: number;          // >= good: green
  ok: number;            // >= ok: amber, else red
  pct?: boolean;
  graded?: boolean;      // needs the grader call
};

export const KPIS: KpiDef[] = [
  { key: "hit", label: "Expected passage found", group: "Retrieval", pct: true, good: 1, ok: 1,
    what: "Is the passage that answers the question in the top k?",
    how: "Golden questions only: a top-k chunk contains the evidence quote.",
    decide: "Missed: raise top-k, try other chunk sizes or embeddings, add hybrid search or reranking." },
  { key: "context_relevance", label: "Context relevance", group: "Retrieval", pct: true, good: 0.6, ok: 0.3, graded: true,
    what: "How much of what was retrieved is relevant to the question.",
    how: "The grader labels each retrieved chunk relevant / partial / irrelevant (partial counts half).",
    decide: "Low: the context is noise. Fewer or smaller chunks, reranking, or better embeddings." },
  { key: "precision", label: "Evidence precision", group: "Retrieval", pct: true, good: 0.4, ok: 0.2,
    what: "Share of the top k that contains the expected evidence.",
    how: "Golden set, no model call: chunks containing an evidence quote / k.",
    decide: "Low with a hit: the right chunk is buried among others. Lower top-k or rerank." },
  { key: "top_score", label: "Top similarity", group: "Retrieval", good: 0.6, ok: 0.45,
    what: "Cosine similarity of the best chunk to the question.",
    how: "From the vector search. Only comparable within one embedding model.",
    decide: "Low: the question is phrased unlike the documents. Query rewriting or another embedding model." },
  { key: "margin", label: "Score margin", group: "Retrieval", good: 0.1, ok: 0.04,
    what: "How far the best chunk leads the k-th: does the search clearly prefer something?",
    how: "Top score minus the k-th score.",
    decide: "Tiny: many look-alike chunks compete (e.g. per-country sections). Reranking or metadata filters." },
  { key: "utilization", label: "Attention (context use)", group: "Context use", pct: true, good: 0.8, ok: 0.5, graded: true,
    what: "Share of the relevant chunks the answer actually drew on.",
    how: "Relevant chunks that are cited or that support a claim, / relevant chunks. Claude's internal attention weights aren't exposed by the API, so this measures use, not attention weights.",
    decide: "Low: useful context was ignored, so the answer may be incomplete. Fewer, cleaner chunks, or a prompt that asks for completeness." },
  { key: "citation_coverage", label: "Citation coverage", group: "Context use", pct: true, good: 0.7, ok: 0.4,
    what: "Share of the answer's sentences that carry a citation.",
    how: "No model call: sentences with a [n] marker / sentences.",
    decide: "Low: much of the answer can't be traced to a source. Check groundedness." },
  { key: "groundedness", label: "Groundedness", group: "Generation", pct: true, good: 0.9, ok: 0.7, graded: true,
    what: "Share of the answer's claims that the retrieved passages state or directly imply.",
    how: "The grader splits the answer into claims and checks each against the passages.",
    decide: "Low: the model adds facts (hallucination). Stricter prompt, better context, or a stronger model." },
  { key: "faithfulness", label: "Faithfulness", group: "Generation", pct: true, good: 1, ok: 0.9, graded: true,
    what: "Share of claims that don't contradict the passages.",
    how: "Claims the grader marks “contradicted” count against it; unsupported ones don't.",
    decide: "Below 100%: the answer distorts its sources, the most serious failure. Inspect the claims." },
  { key: "answer_relevance", label: "Answer relevance", group: "Generation", pct: true, good: 0.75, ok: 0.5, graded: true,
    what: "How directly the answer addresses the question.",
    how: "The grader rates 1–5, scaled to 0–100%.",
    decide: "Low: the answer drifts, usually because the context was off-topic. Fix retrieval first." },
  { key: "correctness", label: "Correctness", group: "Generation", pct: true, good: 1, ok: 0.5, graded: true,
    what: "Does the answer match the expected answer?",
    how: "Golden questions only: correct = 100%, partial = 50%, incorrect = 0%.",
    decide: "Low with high groundedness: the right passage wasn't retrieved. Low with low groundedness: generation." },
];

export const KPI = Object.fromEntries(KPIS.map((k) => [k.key, k])) as Record<KpiKey, KpiDef>;

export function kpiLevel(def: KpiDef, v: number | null | undefined | boolean): "good" | "warn" | "bad" | "na" {
  if (v == null) return "na";
  const x = typeof v === "boolean" ? (v ? 1 : 0) : v;
  return x >= def.good ? "good" : x >= def.ok ? "warn" : "bad";
}

export function fmtKpi(def: KpiDef, v: number | null | undefined | boolean): string {
  if (v == null) return "–";
  if (typeof v === "boolean") return v ? "yes" : "no";
  return def.pct ? `${Math.round(v * 100)}%` : v.toFixed(def.key === "margin" ? 3 : 2);
}
