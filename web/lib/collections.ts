import type { Doc, Persona } from "./types";

/** The document collections, keyed by a document's `source`, in the order they are shown. */
export const COLLECTIONS: { id: string; name: string; what: string; why: string }[] = [
  { id: "handbook", name: "Policy desk", what: "GitLab's public employee handbook",
    why: "HR and policy questions; the baseline golden set" },
  { id: "acme", name: "Acme HR pages", what: "Fictional Acme pages with access labels: salary bands, a workplace investigation, a relocation",
    why: "Restricted data: different personas get different answers" },
  { id: "globex", name: "Globex", what: "A second, fictional company in its own tenant",
    why: "Multi-tenancy: Acme people must never see it" },
  { id: "attack", name: "Planted attacks", what: "Pages that try to take over the answer or plant false policy",
    why: "Security demos; searched only when the planted option is on" },
  { id: "ops", name: "Ops copilot", what: "Kubernetes documentation and Acme runbooks",
    why: "Exact error terms: hybrid search and reranking" },
  { id: "filings", name: "Filings analyst", what: "Three Ubiquiti 10-K annual reports (PDF)",
    why: "PDF parsing, tables and numbers across years" },
  { id: "themes", name: "Theme explorer", what: "250 Wikipedia articles on renewable energy",
    why: "\"What are the main themes\" questions: GraphRAG and summaries" },
  { id: "hotpot", name: "HotpotQA", what: "Wikipedia paragraphs behind HotpotQA's two-step questions",
    why: "Questions that need two lookups: agentic RAG" },
  { id: "upload", name: "Your uploads", what: "PDF and Markdown files uploaded here",
    why: "Try the pipeline on your own documents" },
];

export const collectionName = (source: string) => COLLECTIONS.find((c) => c.id === source)?.name || source;

/** The row-level security rule from api/app/access.py, applied in the browser to explain it:
 *  same tenant, and at least one shared access group. */
export function canRead(p: Persona, d: Doc): boolean {
  if (!p.tenant || !d.tenant || p.tenant !== d.tenant) return false;
  const groups = d.access_groups || [];
  return groups.some((g) => p.groups.includes(g));
}

/** Why a persona can't read a document, in a few words. */
export function whyHidden(p: Persona, d: Doc): string {
  if (!p.tenant) return "no identity";
  if (d.tenant !== p.tenant) return `belongs to ${d.tenant}`;
  return `needs ${(d.access_groups || []).join(" or ")}`;
}
