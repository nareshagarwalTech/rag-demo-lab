"""Specialised and agentic RAG patterns (Phase 5, stage 4 cards): adaptive routing, corrective RAG with a
rewrite or web fallback, self-check and revision, a tool-using agent, the SQL tool and page images.

Each one is a declared step, so it appears in the pipeline strip and its options in the drawer."""
from __future__ import annotations

import base64
import json
import re
import time
from pathlib import Path

import anthropic

from . import structured
from .access import Persona
from .config import PRICES, SETTINGS, RunConfig
from .stages import Hit, Option

VISUAL_DIR = Path(SETTINGS.corpus_dir).parent / "visual"
WEB_MODEL = "claude-sonnet-5-5"


def _cost(model: str, usage) -> float:
    pin, pout = PRICES.get(model, (0, 0))
    return round(usage.input_tokens * pin / 1e6 + usage.output_tokens * pout / 1e6, 6)


# ---------------------------------------------------------------- adaptive RAG

class AdaptiveRouter:
    """Before searching: decide how much retrieval this question needs."""
    STAGE = "route"
    OPTIONS = (
        Option("adaptive", "Adaptive RAG", "Classify each question first: no retrieval (general knowledge or small "
               "talk), one search, or decomposition into sub-questions with a deeper search",
               choices=(("off", "Off: the same pipeline for every question"), ("on", "On: pick a path per question"))),
    )

    SYSTEM = ("Classify how much document retrieval a question to a company assistant needs. 'none': small talk, "
              "arithmetic or general knowledge that no company document would change. 'single': one fact or policy, "
              "one search finds it. 'multi': it combines several facts, compares things, or needs a chain of "
              "lookups. Reply as JSON {\"route\": \"none|single|multi\", \"why\": \"one short sentence\"}.")

    def route(self, helper, question: str) -> dict:
        out = helper.ask_json("adaptive route", self.SYSTEM, question, max_tokens=200) or {}
        r = out.get("route") if out.get("route") in ("none", "single", "multi") else "single"
        return {"route": r, "why": str(out.get("why") or "")[:200]}

    @staticmethod
    def apply(cfg: RunConfig, route: str) -> RunConfig:
        if route == "none":
            return cfg.with_overrides(context_mode="none")
        if route == "multi":
            return cfg.with_overrides(query_transform="decompose", top_k=max(cfg.top_k, 8))
        return cfg


# ---------------------------------------------------------------- corrective RAG

class CragGrader:
    """After retrieval: grade each passage; if none is clearly relevant, rewrite and search again, or search
    the web (Claude's web search tool)."""
    STAGE = "grade"
    OPTIONS = (
        Option("crag", "Corrective RAG", "Grade each retrieved passage as relevant, ambiguous or irrelevant. When no "
               "passage is relevant, fall back: rewrite the question and search again, or search the web",
               choices=(("off", "Off"), ("rewrite", "On, fall back to a rewritten search"),
                        ("web", "On, fall back to web search"))),
    )

    SYSTEM = ("Grade how well each passage answers the question. 'relevant': it states the answer or a needed part "
              "of it. 'ambiguous': on topic but does not state the answer. 'irrelevant': off topic. Reply as JSON list "
              "[{\"n\": passage number, \"grade\": \"relevant|ambiguous|irrelevant\", \"why\": \"a few words\"}].")

    def grade(self, helper, question: str, hits: list[Hit]) -> list[dict]:
        if not hits:
            return []
        ps = "\n\n".join(f"<passage n=\"{i}\">\n{h.text[:1500]}\n</passage>" for i, h in enumerate(hits, 1))
        out = helper.ask_json("crag grade", self.SYSTEM, f"<question>{question}</question>\n\n{ps}", max_tokens=1200)
        by_n = {int(x.get("n", 0)): x for x in (out or []) if isinstance(x, dict)}
        return [{"chunk_id": h.chunk_id, "title": h.doc_title, "heading": h.heading,
                 "grade": (by_n.get(i) or {}).get("grade", "ambiguous"), "why": (by_n.get(i) or {}).get("why", "")}
                for i, h in enumerate(hits, 1)]

    def rewrite(self, helper, question: str) -> str:
        return helper.ask("crag rewrite", "The search for this question found nothing relevant. Rewrite it as a "
                          "search query: name the specific topic, use the words a policy document would use, drop "
                          "filler. Reply with the query only.", question, max_tokens=100).strip().strip('"')

    def web(self, question: str) -> tuple[list[Hit], dict]:
        """Claude with the web search tool. The cited snippets become passages, with their URLs."""
        client = anthropic.Anthropic()
        t = time.perf_counter()
        r = client.messages.create(
            model=WEB_MODEL, max_tokens=1500,
            system="Search the web and answer briefly, citing your sources. Prefer official sources.",
            tools=[{"type": "web_search_20260318", "name": "web_search", "max_uses": 2}],
            messages=[{"role": "user", "content": question}])
        # With dynamic filtering the search runs inside code execution: no citation blocks come back, so the
        # passage is Claude's written web answer, and the sources are the result URLs it saw or linked.
        text = "".join(b.text for b in r.content if b.type == "text").strip()
        sources: dict[str, str] = {}
        for b in r.content:
            if b.type == "web_search_tool_result" and isinstance(getattr(b, "content", None), list):
                for x in b.content:
                    if getattr(x, "url", None):
                        sources.setdefault(x.url, getattr(x, "title", None) or x.url)
        for title, url in re.findall(r"\[([^\]]+)\]\((https?://[^)\s]+)\)", text):
            sources.setdefault(url, title)
        for url in re.findall(r"(?<!\()https?://[^\s)\]]+", text):
            sources.setdefault(url.rstrip(".,"), url)
        hits = []
        if text:
            first = next(iter(sources), "")
            hits.append(Hit(chunk_id=-9000, doc_slug="web", doc_title="Web search: " + (sources.get(first) or "results"),
                            url=first, heading="web search answer", text=text, score=0.5, rank=1, kind="web"))
        searches = getattr(getattr(r.usage, "server_tool_use", None), "web_search_requests", 0) or 0
        cost = _cost(WEB_MODEL, r.usage) + searches * 0.01
        return hits[:6], {"searches": searches, "cost_usd": round(cost, 6), "ms": round((time.perf_counter() - t) * 1000),
                          "sources": [{"url": u, "title": t} for u, t in list(sources.items())[:8]]}


# ---------------------------------------------------------------- self-check

class SelfChecker:
    """After the answer: check each sentence against the passages and revise what isn't supported."""
    STAGE = "self_check"
    OPTIONS = (
        Option("self_check", "Self-check", "Grade every sentence of the draft against the passages; when any claim is "
               "unsupported, the model revises the answer to drop or correct it",
               choices=(("off", "Off"), ("on", "On: check, then revise"))),
    )

    REVISE = ("You wrote the draft answer below from the passages. A checker marked some sentences as not supported "
              "by any passage. Rewrite the answer so every sentence is supported by the passages: drop or correct the "
              "unsupported claims, keep the supported ones and their [n] citation markers. If nothing supported is "
              "left, say the documents don't say. Reply with the revised answer only.")

    def revise(self, client, model: str, question: str, draft: str, bad: list[str], hits: list[Hit]) -> tuple[str, dict]:
        ps = "\n\n".join(f"[{i}] {h.doc_title}\n{h.text}" for i, h in enumerate(hits, 1))
        msg = (f"Passages:\n\n{ps}\n\nQuestion: {question}\n\nDraft answer:\n{draft}\n\nUnsupported sentences:\n"
               + "\n".join(f"- {s}" for s in bad))
        r = client.messages.create(model=model, max_tokens=3000, system=self.REVISE,
                                   messages=[{"role": "user", "content": msg}])
        text = "".join(b.text for b in r.content if b.type == "text").strip()
        return text, {"input_tokens": r.usage.input_tokens, "output_tokens": r.usage.output_tokens,
                      "cost_usd": _cost(model, r.usage)}


# ---------------------------------------------------------------- agentic RAG

class AgentLoop:
    """Instead of one search: Claude plans, calls search (and read or SQL) tools, looks at what came back and
    searches again, up to a step limit. The passages it collects are then answered from with citations."""
    STAGE = "agent"
    OPTIONS = (
        Option("agent", "Agentic RAG", "Single shot: one search, then answer. Agent: Claude decides what to search, "
               "reads the results and searches again until it has enough",
               choices=(("off", "Single shot"), ("on", "Agent loop"))),
        Option("agent_steps", "Step limit", "Most tool calls the agent may make before it must answer",
               type="int", min=1, max=10, step=1),
        Option("agent_tools", "Tools allowed", "What the agent may call",
               choices=(("search", "Search"), ("search_read", "Search and read a whole document"),
                        ("search_read_sql", "Search, read and SQL (finance tables)"))),
    )

    SYSTEM = ("You answer questions by researching a document collection with tools. Before each tool call, say in "
              "one short sentence what you need next and why. Search with short, specific queries; when a result "
              "names something you need to know more about, search for it. Stop calling tools as soon as the results "
              "you have contain everything needed, then reply with a one-sentence summary of what you found (the "
              "final answer is written from the passages afterwards).")

    def tools(self, allowed: str) -> list[dict]:
        t = [{"name": "search", "description": "Search the document collection. Returns the 4 best passages, each "
              "with an id, title and text.", "input_schema": {"type": "object", "properties": {
                  "query": {"type": "string", "description": "a short search query"}}, "required": ["query"]}}]
        if "read" in allowed:
            t.append({"name": "read", "description": "Read the whole document a passage came from (up to 6,000 "
                      "characters), by the passage's document slug.", "input_schema": {"type": "object", "properties": {
                          "doc": {"type": "string", "description": "the doc slug shown with a passage"}},
                          "required": ["doc"]}})
        if "sql" in allowed:
            t.append({"name": "sql", "description": "Run one read-only SELECT on the finance tables. "
                      + structured.SCHEMA_DOC, "input_schema": {"type": "object", "properties": {
                          "query": {"type": "string", "description": "one PostgreSQL SELECT"}}, "required": ["query"]}})
        return t

    def run(self, conn, p: Persona, question: str, cfg: RunConfig, retriever, emit) -> tuple[list[Hit], dict]:
        client = anthropic.Anthropic()
        model = cfg.model if cfg.model.startswith("claude") else "claude-sonnet-5-5"
        messages: list = [{"role": "user", "content": question}]
        timeline: list[dict] = []
        collected: dict[int, Hit] = {}
        usage = {"input_tokens": 0, "output_tokens": 0, "cost_usd": 0.0}
        steps = 0
        t_all = time.perf_counter()
        while True:
            t = time.perf_counter()
            last = steps >= cfg.agent_steps
            r = client.messages.create(model=model, max_tokens=2000, system=self.SYSTEM + (
                "\n\nYou have used every tool call you are allowed: stop and summarise now." if last else ""),
                tools=self.tools(cfg.agent_tools), messages=messages)
            usage["input_tokens"] += r.usage.input_tokens
            usage["output_tokens"] += r.usage.output_tokens
            usage["cost_usd"] = round(usage["cost_usd"] + _cost(model, r.usage), 6)
            ms = round((time.perf_counter() - t) * 1000)
            said = " ".join(b.text for b in r.content if b.type == "text").strip()
            calls = [b for b in r.content if b.type == "tool_use"]
            if said:
                timeline.append({"kind": "plan" if calls else "done", "text": said[:400], "ms": ms})
            if not calls or last:
                break
            messages.append({"role": "assistant", "content": r.content})
            results = []
            for c in calls:
                steps += 1
                t = time.perf_counter()
                if c.name == "search":
                    q = str(c.input.get("query", ""))[:300]
                    hits = retriever.retrieve(q, cfg.with_overrides(retriever="hybrid" if cfg.retriever.startswith(
                        "graph") else cfg.retriever), None, limit=4)
                    for h in hits:
                        collected.setdefault(h.chunk_id, h)
                    out = "\n\n".join(f"<passage id=\"{h.chunk_id}\" doc=\"{h.doc_slug}\" title=\"{h.doc_title}\">\n"
                                      f"{h.text[:1200]}\n</passage>" for h in hits) or "No passages found."
                    timeline.append({"kind": "search", "text": q, "ms": round((time.perf_counter() - t) * 1000),
                                     "found": [f"{h.doc_title} › {h.heading}" if h.heading else h.doc_title
                                               for h in hits]})
                elif c.name == "read":
                    slug = str(c.input.get("doc", ""))
                    from .access import as_persona
                    with as_persona(conn, p):
                        rows = conn.execute(
                            """SELECT c.id, d.slug, d.title, d.url, c.heading, c.text FROM chunks c JOIN documents d
                               ON d.id = c.doc_id WHERE d.slug = %s AND c.index_key = %s ORDER BY c.ord""",
                            (slug, cfg.index_key)).fetchall()
                    text = "\n\n".join(r_[5] for r_ in rows)[:6000]
                    for r_ in rows[:6]:
                        collected.setdefault(r_[0], Hit(chunk_id=r_[0], doc_slug=r_[1], doc_title=r_[2],
                                                         url=r_[3] or "", heading=r_[4] or "", text=r_[5], score=0.4,
                                                         rank=0, found_by=("read",)))
                    out = text or "No such document, or you may not read it."
                    timeline.append({"kind": "read", "text": slug, "ms": round((time.perf_counter() - t) * 1000),
                                     "found": [f"{len(rows)} chunks"]})
                elif c.name == "sql":
                    res = structured.run_sql(conn, str(c.input.get("query", "")), p)
                    out = structured.as_table(res)
                    if not res["error"]:
                        h = Hit(chunk_id=-(8000 + steps), doc_slug="finance.forecast", doc_title="SQL: finance.forecast",
                                url="", heading="SQL query and result", text=f"Query:\n{res['sql']}\n\nResult:\n{out}",
                                score=1.0, rank=0, kind="sql")
                        collected[h.chunk_id] = h
                    timeline.append({"kind": "sql", "text": res["sql"], "ms": res.get("ms"),
                                     "found": [res["error"] or f"{len(res['rows'])} rows as {res['role']}"]})
                else:
                    out = "Unknown tool."
                emit("agent", "progress", detail=f"step {steps}: {c.name}")
                results.append({"type": "tool_result", "tool_use_id": c.id, "content": out})
            messages.append({"role": "user", "content": results})
        hits = list(collected.values())
        for i, h in enumerate(hits, 1):
            h.rank = i
        return hits[:10], {"steps": steps, "limit": cfg.agent_steps, "tools": cfg.agent_tools, "timeline": timeline,
                           "usage": usage, "ms": round((time.perf_counter() - t_all) * 1000), "model": model,
                           "passages": len(hits)}


# ---------------------------------------------------------------- structured RAG with SQL

class SqlTool:
    STAGE = "sql"
    OPTIONS = (
        Option("sql_tool", "SQL tool", "Claude writes one SELECT over the finance tables and Postgres runs it as the "
               "persona. Only the finance_reader role may read them", choices=(("off", "Off"), ("on", "On"))),
    )


# ---------------------------------------------------------------- multimodal

class PageImages:
    STAGE = "vision"
    OPTIONS = (
        Option("modality", "Modality", "Text only: the parsed text of each document. Page images: when a retrieved "
               "document has page images (a chart, a scan), they are sent to the model too",
               choices=(("text", "Text only"), ("images", "Page images"))),
    )

    @staticmethod
    def images_for(conn, hits: list[Hit]) -> list[dict]:
        slugs = list(dict.fromkeys(h.doc_slug for h in hits))
        rows = conn.execute("SELECT slug, title, meta->'images' FROM documents WHERE slug = ANY(%s)", (slugs,)).fetchall()
        out = []
        for slug, title, imgs in rows:
            for name in imgs or []:
                f = VISUAL_DIR / name
                if f.exists():
                    boxes = VISUAL_DIR / (f.stem + ".boxes.json")
                    size = json.loads(boxes.read_text())["size"] if boxes.exists() else None
                    out.append({"doc": slug, "title": title, "name": name, "size": size,
                                "data": base64.b64encode(f.read_bytes()).decode()})
        return out

    @staticmethod
    def locate(client, model: str, img: dict, question: str, answer: str) -> tuple[list[float] | None, float]:
        """Ask the model where on the image the answer comes from, as fractions of width and height."""
        r = client.messages.create(
            model=model, max_tokens=300,
            system="Reply with JSON only: {\"box\": [x0, y0, x1, y1]} giving the smallest rectangle of the image "
                   "that holds the information the answer uses, as fractions of the image width and height (0 to 1).",
            messages=[{"role": "user", "content": [
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": img["data"]}},
                {"type": "text", "text": f"Question: {question}\n\nAnswer: {answer}"}]}])
        txt = "".join(b.text for b in r.content if b.type == "text")
        try:
            box = json.loads(txt[txt.index("{"): txt.rindex("}") + 1])["box"]
            box = [max(0.0, min(1.0, float(v))) for v in box][:4]
            return (box if len(box) == 4 and box[2] > box[0] and box[3] > box[1] else None), _cost(model, r.usage)
        except Exception:  # noqa: BLE001
            return None, _cost(model, r.usage)
