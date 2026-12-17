"use client";
import { useEffect, useMemo, useState } from "react";
import { api, askStream, fmtMs, PHOENIX, shortModel } from "@/lib/api";
import SpeechControls, { newSpeaker, useSpeechPrefs } from "../SpeechControls";
import type { ControlResult, Persona, RunSettings, StreamEvent } from "@/lib/types";
import { AnswerText } from "../RunResult";
import CostBreakdown, { fmtCost } from "../control/CostBreakdown";

type Tab = "architecture" | "control" | "experiment" | "documents" | "build";
type StageState = { status: "running" | "done" | "skipped" | "blocked"; ms?: number; detail?: string };

/** The questions offered as a start: each shows a different part of the system. */
const EXAMPLES: { label: string; question: string; persona: string; options?: RunSettings; why: string }[] = [
  { label: "A policy question", question: "How many weeks of paid parental leave do I get?", persona: "employee",
    why: "A plain question over the HR handbook: every step runs." },
  { label: "Restricted data", question: "What are the salary bands for level 5?", persona: "employee",
    why: "Run it as Employee, then as HR partner: the same question, different documents, different answers." },
  { label: "An ops question", question: "kubectl CrashLoopBackOff fix", persona: "employee", options: { corpus: "ops" },
    why: "Exact error terms over Kubernetes docs and Acme's runbooks: watch search and reranking." },
];

const COLLECTIONS = [
  ["Policy desk", "GitLab's public handbook and fictional Acme HR pages"],
  ["Ops copilot", "Kubernetes documentation and Acme runbooks"],
  ["Filings analyst", "Three Ubiquiti 10-K annual reports (PDF)"],
  ["Theme explorer", "250 Wikipedia articles on renewable energy"],
  ["HotpotQA", "Questions that need two lookups"],
];

type Step = {
  n: number; title: string; stages: string[]; explain: string; card: string;
  what: (r: ControlResult) => string | null;
};

const list = (xs: string[], n = 3) => xs.slice(0, n).join("; ") + (xs.length > n ? `; and ${xs.length - n} more` : "");
const uniq = (xs: string[]) => [...new Set(xs)];

const STEPS: Step[] = [
  {
    n: 1, title: "Identity", stages: ["access"], card: "access-filter-before-retrieval",
    explain: "Who is asking? Their company (tenant) and groups decide which documents exist for them. Postgres row-level security applies this inside every search, so a document they may not read is never even a candidate.",
    what: (r) => {
      const a = r.access; if (!a) return null;
      if (r.blocked && r.blocked_by !== "limit") return "No identity: refused before anything was searched.";
      const p = r.persona;
      const scope = `${p.name}: tenant ${p.tenant ?? "none"}, groups ${p.groups.join(", ") || "none"}.`;
      const counts = a.chunks_allowed != null && a.chunks_in_index != null
        ? ` May read ${a.chunks_allowed.toLocaleString()} of ${a.chunks_in_index.toLocaleString()} passages; ${(a.chunks_hidden ?? 0).toLocaleString()} are hidden.` : "";
      const hid = a.hidden_documents?.length ? ` Hidden for example: ${list(a.hidden_documents.map((d) => d.title), 2)}.` : "";
      return scope + counts + hid;
    },
  },
  {
    n: 2, title: "Request guards", stages: ["request"], card: "permission-aware-cache",
    explain: "Before any work: refuse requests that are too large (a cost and denial-of-service control), and if someone with the same access asked the same or a very similar question, return the stored answer for free.",
    what: (r) => {
      if (r.blocked && r.blocked_by === "limit") return `Refused: ${r.answer.replace(/^Request refused before any search ran: /, "")}`;
      const c = r.guards?.cache ?? r.cache;
      const lim = r.guards?.limits?.length ? ` Limits applied: ${r.guards.limits.join("; ")}.` : " Within the limits.";
      if (!c) return "Answer cache off for this run, so the full pipeline runs." + lim;
      if (c.hit) return `Answered from the cache (${c.match === "semantic" ? `a ${Math.round((c.similarity ?? 0) * 100)}% similar question: “${c.matched_question}”` : "the same question"}). Every later step was skipped.`;
      return `Cache miss${c.nearest_question ? ` (closest stored question ${Math.round((c.similarity ?? 0) * 100)}% similar, needs ${Math.round((c.threshold ?? 0.9) * 100)}%)` : ""}: the full pipeline runs, and the answer is stored for next time.` + lim;
    },
  },
  {
    n: 3, title: "Embed the question", stages: ["embed_query"], card: "embeddings",
    explain: "Turn the question into a vector: 1,024 numbers that capture its meaning, so passages that mean the same thing in other words sit close to it.",
    what: (r) => {
      const e = r.scale?.embed_cache;
      const model = (r.config as unknown as RunSettings)?.embed_model;
      return `${model ? `Model ${model}. ` : ""}${e ? (e.hits ? `Embedding cache hit: reused the stored vector, saving ${fmtMs(e.ms_saved)}.` : "Embedding cache miss: computed and stored.") : ""}`;
    },
  },
  {
    n: 4, title: "Search", stages: ["retrieve"], card: "hybrid-search-and-rrf",
    explain: "Find candidate passages two ways: by meaning (vector search) and by exact words (keyword search), then merge the two ranked lists with reciprocal rank fusion. Only passages this person may read take part.",
    what: (r) => {
      const b = r.board; if (!b) return null;
      const lists = (b.lists || []).map((l) => `${l.name} found ${l.items.length}`);
      const top = (b.fused?.used ? b.fused.items : b.lists?.[0]?.items || []).slice(0, 3).map((i) => `${i.title} › ${i.heading}`);
      return `${b.retriever ? `${b.retriever} search: ` : ""}${lists.join(", ")}${b.fused?.used ? `, fused into one list` : ""}. Top of the list: ${list(top)}.`;
    },
  },
  {
    n: 5, title: "Rerank", stages: ["rerank"], card: "reranking",
    explain: "A cross-encoder reads the question together with each of the top candidates and scores how well that passage answers it. It is slower than search but far more precise, so it only sees the top 15.",
    what: (r) => {
      const rr = r.board?.reranked; if (!rr) return null;
      const moved = rr.items.filter((i) => i.was !== i.rank).length;
      const up = rr.items.filter((i) => i.was > i.rank).sort((a, b) => (b.was - b.rank) - (a.was - a.rank))[0];
      return `${rr.model} re-scored ${rr.items.length} passages and moved ${moved}.${up ? ` Biggest climb: “${up.title} › ${up.heading}” from ${up.was} to ${up.rank}.` : ""} The top 5 go on.`;
    },
  },
  {
    n: 6, title: "Make the passages safe", stages: ["assemble", "guard"], card: "indirect-prompt-injection",
    explain: "Before Claude sees anything: drop passages that carry instructions aimed at the model (a planted page saying \"ignore your rules\"), and mask names, emails and phone numbers the person has no need to see.",
    what: (r) => {
      const g = r.guards || {};
      const inj = g.injection?.length ? `Removed ${g.injection.length} passage${g.injection.length > 1 ? "s" : ""} carrying instructions (${list(uniq(g.injection.map((x) => x.title)), 2)}).` : "Injection scan: nothing found.";
      const pii = g.pii ? (g.pii.skipped ? ` PII masking skipped: ${g.pii.skipped}.` : ` Masked ${g.pii.masked} personal detail${g.pii.masked === 1 ? "" : "s"}${g.pii.by_type ? ` (${Object.entries(g.pii.by_type).map(([k, v]) => `${v} ${k.toLowerCase().replace(/_/g, " ")}`).join(", ")})` : ""}.`) : "";
      const sent = r.retrieved?.length ? ` ${r.retrieved.length} passages go into the prompt.` : "";
      return inj + pii + sent;
    },
  },
  {
    n: 7, title: "Generate a cited answer", stages: ["route_model", "prompt", "generate"], card: "citations-and-provenance",
    explain: "A small, cheap call to Claude Haiku decides whether the question is easy (one stated fact) or hard. Easy goes to Claude Haiku, hard to Claude Sonnet. Claude writes the answer only from the passages, ties each sentence to the text it quotes, and says \"I don't know\" when they don't answer it.",
    what: (r) => {
      if (!r.model) return null;
      const rt = r.scale?.routing;
      const route = rt ? `Routing judged it ${rt.label} (“${rt.reason}”), so ${shortModel(r.model)} answered${rt.label === "easy" && rt.chosen !== r.model ? ` instead of ${shortModel(rt.chosen)}` : ""}. ` : `${shortModel(r.model)} answered. `;
      const pcu = r.scale?.prompt_cache || {};
      const cr = pcu.cache_read_tokens || 0, cw = pcu.cache_write_tokens || 0;
      const tokensIn = r.usage.input_tokens + cr + cw;
      const pc = cr ? ` Prompt cache: ${cr.toLocaleString()} of them read from the cache at a tenth of the price.`
        : cw ? ` Prompt cache: ${cw.toLocaleString()} of them written to the cache, so the next question reuses them.` : "";
      const cites = r.refused ? "It said it doesn't know: the passages don't answer the question." : `${r.citations.length} citation${r.citations.length === 1 ? "" : "s"} to ${uniq(r.citations.map((c) => c.title)).length} document${uniq(r.citations.map((c) => c.title)).length === 1 ? "" : "s"}.`;
      return `${route}${tokensIn.toLocaleString()} tokens in, ${r.usage.output_tokens.toLocaleString()} out.${pc} ${cites}`;
    },
  },
  {
    n: 8, title: "Check and record", stages: ["check"], card: "audit-log",
    explain: "Inspect the finished answer: remove links to sites not on the allow-list and any HTML, and block it if it repeats the hidden marker from the system prompt. Then record who asked what and which passages they saw (audit log), every step with timings (trace), and what it cost.",
    what: (r) => {
      const o = r.guards?.output;
      const chk = o ? (o.findings.length ? `Output check removed: ${o.findings.map((f) => f.detail).join("; ")}.` : "Output check: clean.") : "Output check off.";
      const au = r.access?.audit?.id ? ` Audit entry #${r.access.audit.id}.` : "";
      return `${chk}${au} Total ${fmtMs(r.timings.total_ms || 0)}, ${fmtCost(r.costs?.total_usd ?? r.usage.cost_usd)}.`;
    },
  },
];

export default function OverviewTab({ onGo, onOpenCard }: { onGo: (t: Tab) => void; onOpenCard: (cardId: string) => void }) {
  const [production, setProduction] = useState<RunSettings | null>(null);
  const [stageTitles, setStageTitles] = useState<Record<string, string>>({});
  const [stageList, setStageList] = useState<Parameters<typeof CostBreakdown>[0]["stages"]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [fatal, setFatal] = useState<string | null>(null);
  const [ex, setEx] = useState(0);
  const [question, setQuestion] = useState(EXAMPLES[0].question);
  const [speech, setSpeech] = useSpeechPrefs();
  const [persona, setPersona] = useState(EXAMPLES[0].persona);
  const [useCache, setUseCache] = useState(false);
  const [state, setState] = useState<Record<string, StageState>>({});
  const [stream, setStream] = useState("");
  const [result, setResult] = useState<ControlResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    Promise.all([api.architecture(), api.stages(), api.personas()])
      .then(([a, s, p]) => {
        setProduction({ ...s.defaults, ...a.production.options });
        setStageTitles(Object.fromEntries(s.stages.map((x) => [x.stage, x.title])));
        setStageList(s.stages);
        setPersonas(p.personas);
      })
      .catch((e) => setFatal((e as Error).message));
  }, []);

  const byId = useMemo(() => new Map(personas.map((p) => [p.id, p])), [personas]);

  const pickExample = (i: number) => {
    setEx(i);
    setQuestion(EXAMPLES[i].question);
    setPersona(EXAMPLES[i].persona);
  };

  const run = async (spoken?: string) => {
    const q = (spoken ?? question).trim();
    if (!production || !q) return;
    setRunning(true); setResult(null); setError(null); setState({}); setStream("");
    const voice = newSpeaker(speech);      // null unless "read answers aloud" is on
    const config: RunSettings = { ...production, ...(EXAMPLES[ex]?.question === q ? EXAMPLES[ex].options || {} : {}),
                                  ...(useCache ? {} : { cache: "off" }) };
    try {
      const res = await askStream({ question: q, persona, config }, (e: StreamEvent) => {
        if (e.type !== "stage" || e.stage === "index") return;
        if (e.status === "token") { voice?.feed(e.text || ""); setStream((s) => s + e.text); return; }
        const status: StageState["status"] = e.status === "start" ? "running" : e.status === "blocked" ? "blocked"
          : e.status === "skipped" || e.detail?.startsWith("skipped") ? "skipped" : "done";
        setState((st) => ({ ...st, [e.stage]: { status, ms: e.ms, detail: e.detail } }));
      });
      setResult(res);
      voice?.finish(res.answer);
    } catch (e) {
      setError((e as Error).message);
    }
    setRunning(false);
  };

  if (fatal) return <div className="error" style={{ margin: 20 }}>Can&apos;t load the overview: {fatal}</div>;

  const stepStatus = (s: Step): "waiting" | "running" | "done" | "skipped" | "blocked" => {
    const sts = s.stages.map((k) => state[k]?.status).filter(Boolean);
    if (sts.includes("blocked")) return "blocked";
    if (sts.includes("running")) return "running";
    if (sts.length && sts.every((x) => x === "skipped")) return "skipped";
    if (sts.length) return running && !result ? (sts.length < s.stages.length ? "running" : "done") : "done";
    if (result) return "skipped";
    return "waiting";
  };
  const stepCost = (s: Step) => {
    const rows = (result?.costs?.stages || []).filter((c) => s.stages.includes(c.stage));
    if (!rows.length) return null;
    return { ms: rows.reduce((a, c) => a + c.ms, 0), usd: rows.reduce((a, c) => a + c.total_usd, 0) };
  };

  return (
    <div className="ov col" style={{ gap: 18 }}>
      <section className="card card-pad col" style={{ gap: 10 }}>
        <h2 style={{ margin: 0 }}>An AI assistant that answers from your company&apos;s own documents</h2>
        <p style={{ margin: 0 }}>
          This lab is a working <b>retrieval-augmented generation (RAG)</b> system. Claude does not answer from memory:
          the system first finds the few passages, out of thousands, that answer the question and that this person is
          allowed to read, and Claude writes the answer from those passages and cites them. Every part of it can be
          changed live, measured, and removed to show what it does.
        </p>
        <div className="ov-facts">
          <div><b>5</b><span>document collections</span></div>
          <div><b>8</b><span>personas with different access</span></div>
          <div><b>8</b><span>steps for every question</span></div>
          <div><b>75</b><span>concepts, each with a live demo</span></div>
        </div>
        <details>
          <summary className="small muted">The collections and the personas</summary>
          <div className="ov-two">
            <table className="tbl small">
              <tbody>{COLLECTIONS.map(([n, d]) => <tr key={n}><td><b>{n}</b></td><td>{d}</td></tr>)}</tbody>
            </table>
            <table className="tbl small">
              <tbody>{personas.map((p) => (
                <tr key={p.id}><td><b>{p.name}</b></td><td>{p.tenant ? `${p.tenant} · ${p.groups.join(", ")}` : "no identity"}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </details>
      </section>

      <section className="card card-pad col" style={{ gap: 12 }}>
        <div className="col" style={{ gap: 2 }}>
          <h3 style={{ margin: 0 }}>Follow one question through the system</h3>
          <span className="small muted">Pick a question and who is asking. It runs through the full production setup
            (the same one the Architecture tab draws), and each step below fills in with what it did for this question.</span>
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {EXAMPLES.map((e, i) => (
            <button key={e.label} className={`btn small ${ex === i && question === e.question ? "" : "ghost"}`} title={e.why}
              onClick={() => pickExample(i)} disabled={running}>{e.label}</button>
          ))}
        </div>
        {EXAMPLES[ex]?.question === question && <div className="tiny muted">{EXAMPLES[ex].why}</div>}
        <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
          <input style={{ flex: "1 1 360px" }} value={question} onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !running) run(); }} placeholder="Ask a question, or dictate it" />
          <select style={{ width: "auto" }} value={persona} onChange={(e) => setPersona(e.target.value)} disabled={running}>
            {personas.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <label className="row tiny" style={{ gap: 4 }} title="With the cache on, asking the same question twice returns the stored answer and skips every later step">
            <input type="checkbox" style={{ width: "auto" }} checked={useCache} onChange={(e) => setUseCache(e.target.checked)} /> answer cache
          </label>
          <button className="btn" onClick={() => run()} disabled={running || !production}>
            {running ? <><span className="spinner" /> Running</> : "Run"}
          </button>
        </div>
        <SpeechControls prefs={speech} setPrefs={setSpeech} onText={setQuestion} onSend={(t) => run(t)} disabled={running || !production} />
        {byId.get(persona) && (
          <div className="tiny muted">
            Asking as <b>{byId.get(persona)!.name}</b>
            {byId.get(persona)!.tenant ? ` (${byId.get(persona)!.tenant} · ${byId.get(persona)!.groups.join(", ")})` : " (no identity)"}.
          </div>
        )}

        <ol className="ov-steps">
          {STEPS.map((s) => {
            const st = stepStatus(s);
            const live = s.stages.map((k) => state[k]?.detail).filter(Boolean).join(" · ");
            const what = result ? s.what(result) : null;
            const c = stepCost(s);
            return (
              <li key={s.n} className={`ov-step ${st}`}>
                <div className="ov-num">{s.n}</div>
                <div className="col" style={{ gap: 4, minWidth: 0 }}>
                  <div className="row wrap" style={{ gap: 8 }}>
                    <b>{s.title}</b>
                    <span className="tiny faint">{s.stages.map((k) => stageTitles[k] || k).join(" + ")}</span>
                    <span className="spacer" />
                    {st === "running" && <span className="tiny muted row" style={{ gap: 4 }}><span className="spinner" /> running</span>}
                    {st === "skipped" && <span className="pill">skipped</span>}
                    {st === "blocked" && <span className="pill bad">stopped here</span>}
                    {c && <span className="tiny mono">{fmtMs(c.ms)} · {fmtCost(c.usd)}</span>}
                  </div>
                  <div className="small">{s.explain}</div>
                  {(what || live) && st !== "skipped" && (
                    <div className="ov-what small"><span className="tiny muted">This question: </span>{what || live}</div>
                  )}
                  <button className="link tiny" style={{ alignSelf: "flex-start" }} onClick={() => onOpenCard(s.card)}>
                    See this step on its own →
                  </button>
                </div>
              </li>
            );
          })}
        </ol>

        {error && <div className="error">{error}</div>}
        {!result && stream && <div className="answer-box streaming">{stream}<span className="caret" /></div>}
        {result && (
          <div className="col" style={{ gap: 8 }}>
            <h4 style={{ margin: 0 }}>The answer</h4>
            <div className={`answer-box ${result.blocked ? "blocked" : result.refused ? "refused" : ""}`}>
              <AnswerText text={result.answer} citations={result.citations} />
            </div>
            {result.citations.length > 0 && (
              <ol className="small ov-sources">
                {result.citations.map((c) => (
                  <li key={c.n} value={c.n}><b>{c.title}</b> › {c.heading}{c.cited_text ? <span className="muted"> — “{c.cited_text.slice(0, 160)}{c.cited_text.length > 160 ? "…" : ""}”</span> : null}</li>
                ))}
              </ol>
            )}
            <CostBreakdown costs={result.costs} stages={stageList} />
            {result.trace_id && (
              <a className="tiny" href={result.phoenix_url || PHOENIX} target="_blank" rel="noreferrer">
                Every step of this run is in Phoenix as trace {result.trace_id.slice(0, 12)}… ↗
              </a>
            )}
          </div>
        )}
      </section>

      <section className="col" style={{ gap: 8 }}>
        <h3 style={{ margin: 0 }}>Where to go next</h3>
        <div className="ov-next">
          <button className="card card-pad" onClick={() => onGo("build")}>
            <b>Build →</b>
            <span className="small muted">Choose documents or upload your own, choose every setting (chunking, embedding model, search, reranker, model…), build the index and ask questions against it.</span>
          </button>
          <button className="card card-pad" onClick={() => onGo("architecture")}>
            <b>Architecture →</b>
            <span className="small muted">The same system drawn as production layers. Remove any layer and see what breaks, what it costs and what it prevents.</span>
          </button>
          <button className="card card-pad" onClick={() => onGo("control")}>
            <b>Control room →</b>
            <span className="small muted">All 75 concepts, each a live demo, with personas side by side and three guided tours (interview, security, scale).</span>
          </button>
          <button className="card card-pad" onClick={() => onGo("experiment")}>
            <b>Measure →</b>
            <span className="small muted">Change a setting and measure it on a whole question set, so a change ships on numbers, not on one example.</span>
          </button>
          <button className="card card-pad" onClick={() => onGo("documents")}>
            <b>Data →</b>
            <span className="small muted">The collections and what each is for, who can read what, how each document was split into passages, and uploads.</span>
          </button>
        </div>
      </section>
    </div>
  );
}
