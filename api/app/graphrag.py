"""GraphRAG and LazyGraphRAG (Phase 5).

GraphRAG: Claude Haiku extracts entities and relations from every chunk (cached per chunk, so it is paid
once), networkx builds the graph and finds communities (Louvain), and Haiku writes a short report per
community. Local search starts from the entities of the best-matching chunks and walks to their
neighbours; global search map-reduces over the community reports.

LazyGraphRAG: no model at indexing. Concepts are noun phrases found with patterns (capitalised phrases and
frequent bigrams), the graph is their co-occurrence, and communities are summarised only at query time,
only the ones the question touches.

Each graph is built from the chunks the persona may read (the build runs under row-level security), so a
persona never gets a community report written from text they can't see. Builds are cached by that scope."""
from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor

import networkx as nx

from . import access
from .access import Persona
from .stages import Hit
from .store import corpus_docs

_lock = threading.Lock()
_GRAPHS: dict = {}   # scope key -> built graph, kept in the API process

EXTRACT_SYSTEM = (
    "Extract the named entities (people, organisations, places, technologies, policies, projects, concepts that "
    "the text treats as a named thing) and the relations between them from the passages. Use the canonical "
    "English name, singular, with normal capitalisation. Reply as JSON: {\"chunks\": [{\"id\": chunk id, "
    "\"entities\": [{\"name\": \"...\", \"type\": \"person|organisation|place|technology|policy|concept|other\", "
    "\"description\": \"one short clause from the text\"}], \"relations\": [{\"source\": \"name\", \"target\": "
    "\"name\", \"description\": \"how they are related, a few words\"}]}]}. At most 8 entities and 8 relations "
    "per chunk.")

REPORT_SYSTEM = (
    "You write a short report on one community of a knowledge graph built from encyclopedia articles. From "
    "its entities and relations write a title (at most 8 words) and a summary of 80 to 120 words naming the "
    "main entities and what connects them. Reply as JSON {\"title\": \"...\", \"summary\": \"...\"}.")


def init_graph(conn) -> None:
    conn.execute("""CREATE TABLE IF NOT EXISTS graph_extract (
        chunk_id bigint PRIMARY KEY, result jsonb NOT NULL, cost_usd double precision DEFAULT 0)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS graph_reports (
        key text PRIMARY KEY, title text, summary text, cost_usd double precision DEFAULT 0)""")


def _visible_chunks(conn, p: Persona, index_key: str, docs: list[str] | None) -> list[tuple]:
    with access.as_persona(conn, p):
        return conn.execute(
            """SELECT c.id, d.slug, d.title, d.url, c.heading, c.text FROM chunks c JOIN documents d ON d.id = c.doc_id
               WHERE c.index_key = %s AND (%s::text[] IS NULL OR d.slug = ANY(%s)) ORDER BY c.id""",
            (index_key, docs, docs)).fetchall()


def _norm(name: str) -> str:
    return re.sub(r"\s+", " ", name.strip()).strip(".,;:").lower()


# ---------------------------------------------------------------- GraphRAG: extraction with Claude

def _extract(conn, helper, rows: list[tuple], progress=None) -> float:
    """Entities and relations for every chunk not yet extracted. Returns the new cost."""
    have = {r[0] for r in conn.execute("SELECT chunk_id FROM graph_extract WHERE chunk_id = ANY(%s)",
                                       ([r[0] for r in rows],)).fetchall()}
    todo = [r for r in rows if r[0] not in have]
    batches = [todo[i:i + 4] for i in range(0, len(todo), 4)]
    spent = [0.0]
    done = [0]

    def one(batch):
        text = "\n\n".join(f"<chunk id=\"{r[0]}\" title=\"{r[2]}\">\n{r[5][:2200]}\n</chunk>" for r in batch)
        own = type(helper)()   # one helper per batch: threads must not count each other's calls
        out = own.ask_json("graph extraction", EXTRACT_SYSTEM, text, max_tokens=2500) or {}
        c = own.cost
        spent[0] += c
        by_id = {int(x.get("id", -1)): x for x in (out.get("chunks") or []) if isinstance(x, dict)}
        res = []
        for r in batch:
            x = by_id.get(r[0]) or {"entities": [], "relations": []}
            res.append((r[0], json.dumps({"entities": x.get("entities") or [], "relations": x.get("relations") or []}),
                        c / len(batch)))
        return res

    with ThreadPoolExecutor(8) as ex:
        for res in ex.map(one, batches):
            with conn.cursor() as cur:
                cur.executemany("INSERT INTO graph_extract (chunk_id, result, cost_usd) VALUES (%s, %s, %s) "
                                "ON CONFLICT (chunk_id) DO NOTHING", res)
            done[0] += 1
            if progress:
                progress({"step": "extract entities", "done": done[0], "total": len(batches)})
    if todo:
        helper.calls.append({"purpose": "graph extraction", "calls": len(batches), "cost_usd": round(spent[0], 6)})
    return round(spent[0], 6)


def _graph_from_extractions(conn, rows: list[tuple]) -> tuple[nx.Graph, dict]:
    ids = [r[0] for r in rows]
    ext = {r[0]: r[1] for r in conn.execute("SELECT chunk_id, result FROM graph_extract WHERE chunk_id = ANY(%s)",
                                             (ids,)).fetchall()}
    G = nx.Graph()
    info: dict = {}
    for cid in ids:
        x = ext.get(cid) or {}
        names = []
        for e in x.get("entities") or []:
            if not isinstance(e, dict) or not e.get("name"):
                continue
            k = _norm(e["name"])
            if len(k) < 2:
                continue
            names.append(k)
            n = info.setdefault(k, {"name": e["name"].strip(), "type": e.get("type") or "other", "descriptions": [],
                                    "chunks": set()})
            if e.get("description") and len(n["descriptions"]) < 4:
                n["descriptions"].append(str(e["description"])[:200])
            n["chunks"].add(cid)
            G.add_node(k)
        for rel in x.get("relations") or []:
            if not isinstance(rel, dict):
                continue
            a, b = _norm(str(rel.get("source", ""))), _norm(str(rel.get("target", "")))
            if a in info and b in info and a != b:
                w = G[a][b]["weight"] + 1 if G.has_edge(a, b) else 1
                G.add_edge(a, b, weight=w, description=str(rel.get("description", ""))[:120])
        for a, b in zip(names, names[1:]):  # entities in one chunk are related, weakly
            if a != b and not G.has_edge(a, b):
                G.add_edge(a, b, weight=0.3, description="mentioned together")
    return G, info


def _communities(G: nx.Graph) -> list[list[str]]:
    if G.number_of_nodes() == 0:
        return []
    comms = nx.community.louvain_communities(G, weight="weight", resolution=1.0, seed=42)
    return sorted((sorted(c) for c in comms if len(c) >= 3), key=len, reverse=True)


def _report(conn, helper, G, info, members: list[str]) -> dict:
    top = sorted(members, key=lambda k: -G.degree(k, weight="weight"))[:25]
    key = hashlib.sha256("|".join(sorted(members)).encode()).hexdigest()[:24]
    row = conn.execute("SELECT title, summary, cost_usd FROM graph_reports WHERE key=%s", (key,)).fetchone()
    if row:
        return {"key": key, "title": row[0], "summary": row[1], "cost_usd": 0.0, "cached": True}
    ents = "\n".join(f"- {info[k]['name']} ({info[k]['type']}): {'; '.join(info[k]['descriptions'][:2])}" for k in top)
    rels = "\n".join(f"- {info[a]['name']} — {info[b]['name']}: {d.get('description', '')}"
                     for a, b, d in G.subgraph(top).edges(data=True) if d.get("weight", 0) >= 1)[:4000]
    own = type(helper)()
    out = own.ask_json("community report", REPORT_SYSTEM, f"Entities:\n{ents}\n\nRelations:\n{rels}",
                       max_tokens=500) or {}
    cost = own.cost
    helper.calls.append({"purpose": "community report", "cost_usd": cost})
    title, summary = str(out.get("title") or info[top[0]]["name"]), str(out.get("summary") or "")
    conn.execute("INSERT INTO graph_reports (key, title, summary, cost_usd) VALUES (%s,%s,%s,%s) "
                 "ON CONFLICT (key) DO NOTHING", (key, title, summary, cost))
    return {"key": key, "title": title, "summary": summary, "cost_usd": cost, "cached": False}


# ---------------------------------------------------------------- LazyGraphRAG: concepts without a model

_STOP = set("the a an and or of in on at to for with by from as is are was were be been this that these those it "
            "its their his her they we you i he she which who whom whose what when where why how also such than "
            "into over under about after before between during most more many much other some any each every "
            "first second new one two three not no can may will would could should has have had do does did".split())
_CAPS = re.compile(r"\b([A-Z][a-zA-Z0-9\-]+(?:\s+(?:of|and|de|the)?\s*[A-Z][a-zA-Z0-9\-]+){0,3})\b")
_WORD = re.compile(r"[a-z][a-z\-]{2,}")


def _concepts(text: str) -> list[str]:
    out = [c.lower() for c in _CAPS.findall(text) if c.lower() not in _STOP and len(c) > 3]
    words = [w for w in _WORD.findall(text.lower()) if w not in _STOP]
    out += [f"{a} {b}" for a, b in zip(words, words[1:])]
    return out


def _lazy_graph(rows: list[tuple]) -> tuple[nx.Graph, dict]:
    per_chunk = {r[0]: _concepts(r[5]) for r in rows}
    df = Counter(c for cs in per_chunk.values() for c in set(cs))
    keep = {c for c, n in df.items() if 3 <= n <= max(30, len(rows) // 8)}
    G = nx.Graph()
    chunks_of: dict = defaultdict(set)
    for cid, cs in per_chunk.items():
        top = [c for c, _ in Counter(c for c in cs if c in keep).most_common(12)]
        for c in top:
            chunks_of[c].add(cid)
            G.add_node(c)
        for i, a in enumerate(top):
            for b in top[i + 1:]:
                G.add_edge(a, b, weight=G[a][b]["weight"] + 1 if G.has_edge(a, b) else 1)
    return G, {"chunks_of": chunks_of, "per_chunk": {k: [c for c in v if c in keep] for k, v in per_chunk.items()}}


# ---------------------------------------------------------------- build (cached per access scope)

def build(conn, p: Persona, cfg, helper, mode: str, progress=None) -> dict:
    """The graph for this corpus, index and persona's visible chunks."""
    docs = corpus_docs(conn, cfg.corpus, cfg.planted)
    rows = _visible_chunks(conn, p, cfg.index_key, docs)
    scope = hashlib.sha256((cfg.index_key + "|" + ",".join(str(r[0]) for r in rows)).encode()).hexdigest()[:16]
    key = f"{mode}:{scope}"
    with _lock:
        if key in _GRAPHS:
            return _GRAPHS[key]
    t = time.perf_counter()
    g: dict = {"key": key, "mode": mode, "chunks": len(rows), "groups": list(p.groups), "tenant": p.tenant,
               "rows": {r[0]: r for r in rows}}
    if mode == "lazy":
        G, aux = _lazy_graph(rows)
        g.update(G=G, aux=aux, info={}, index_cost_usd=0.0)
    else:
        cost = _extract(conn, helper, rows, progress)
        G, info = _graph_from_extractions(conn, rows)
        total = conn.execute("SELECT coalesce(sum(cost_usd),0) FROM graph_extract WHERE chunk_id = ANY(%s)",
                             ([r[0] for r in rows],)).fetchone()[0]
        g.update(G=G, info=info, new_extract_cost_usd=cost, index_cost_usd=float(total))
    comms = _communities(G)
    g["communities"] = comms
    node_comm = {n: i for i, c in enumerate(comms) for n in c}
    g["node_comm"] = node_comm
    if mode == "global":  # reports for the 30 largest communities, written once and cached
        reps = []
        with ThreadPoolExecutor(6) as ex:
            for i, r in enumerate(ex.map(lambda m: _report(conn, helper, G, g["info"], m), comms[:30])):
                reps.append({"id": i, **r, "size": len(comms[i])})
                if progress:
                    progress({"step": "community reports", "done": i + 1, "total": min(30, len(comms))})
        g["reports"] = reps
        rc = conn.execute("SELECT coalesce(sum(cost_usd),0) FROM graph_reports WHERE key = ANY(%s)",
                          ([r["key"] for r in reps],)).fetchone()[0]
        g["index_cost_usd"] = round(g["index_cost_usd"] + float(rc), 4)
    g["build_s"] = round(time.perf_counter() - t, 1)
    g["nodes"], g["edges"] = G.number_of_nodes(), G.number_of_edges()
    with _lock:
        _GRAPHS[key] = g
    return g


def summary(g: dict, highlight: set | None = None, limit: int = 60) -> dict:
    """A small picture of the graph for the UI: the top nodes with a layout, their edges, the communities."""
    G = g["G"]
    hl = highlight or set()
    ranked = sorted(G.nodes, key=lambda n: (n not in hl, -G.degree(n, weight="weight")))[:limit]
    H = G.subgraph(ranked)
    pos = nx.spring_layout(H, seed=7, weight="weight") if H.number_of_nodes() else {}
    name = (lambda n: g["info"][n]["name"]) if g["info"] else (lambda n: n)
    return {
        "mode": g["mode"], "chunks": g["chunks"], "nodes_total": g["nodes"], "edges_total": g["edges"],
        "communities_total": len(g["communities"]), "index_cost_usd": round(g.get("index_cost_usd", 0), 4),
        "build_s": g.get("build_s"), "groups": g["groups"],
        "nodes": [{"id": n, "label": name(n), "x": round(float(pos[n][0]), 3), "y": round(float(pos[n][1]), 3),
                   "community": g["node_comm"].get(n), "hit": n in hl, "degree": round(G.degree(n, weight="weight"), 1)}
                  for n in H.nodes],
        "edges": [[a, b] for a, b, d in H.edges(data=True) if d.get("weight", 0) >= 1][:200],
        "communities": [{"id": i, "size": len(c), "top": [name(n) for n in
                         sorted(c, key=lambda n: -G.degree(n, weight="weight"))[:6]],
                         "title": (g.get("reports") or [{}] * 31)[i].get("title") if i < len(g.get("reports") or [])
                         else None} for i, c in enumerate(g["communities"][:12])],
    }


def _hit(i: int, title: str, text: str, score: float, kind: str = "summary") -> Hit:
    return Hit(chunk_id=-(i + 1), doc_slug=f"graph-community-{i}", doc_title=title, url="", heading="community report",
               text=text, score=score, rank=i + 1, kind=kind)


# ---------------------------------------------------------------- query

def retrieve(conn, p: Persona, question: str, cfg, helper, retriever, emit) -> tuple[list[Hit], dict]:
    """Passages for the question from the graph. Returns hits and a report for the UI."""
    mode = cfg.retriever.split("_", 1)[1]           # local | global | lazy
    t = time.perf_counter()
    emit("retrieve", "start", detail=f"graph {mode}: building or loading the graph")
    n0 = len(helper.calls)
    g = build(conn, p, cfg, helper, mode,
              lambda x: emit("retrieve", "progress", detail=f"{x['step']} {x['done']}/{x['total']}"))
    index_cost_now = round(sum(c["cost_usd"] for c in helper.calls[n0:]), 6)
    del helper.calls[n0:]   # building the index is not part of this answer's cost
    rep: dict = {"mode": mode, "index_cost_now_usd": index_cost_now}
    hits: list[Hit] = []
    if mode == "global":
        reports = g.get("reports") or []
        listing = "\n\n".join(f"<report id=\"{r['id']}\" title=\"{r['title']}\">{r['summary']}</report>" for r in reports)
        pick = helper.ask_json(
            "global map", "Rate how useful each community report is for answering the question, 0 to 100. Reply as "
            "a compact JSON list with every report: [{\"id\": n, \"score\": 0-100}].",
            f"<question>{question}</question>\n\n{listing}", max_tokens=1500) or []
        pick = pick if isinstance(pick, list) else []
        scored = sorted((x for x in pick if isinstance(x, dict) and float(x.get("score", 0) or 0) >= 30),
                        key=lambda x: -x.get("score", 0))[:8]
        by_id = {r["id"]: r for r in reports}
        for j, x in enumerate(scored):
            r = by_id.get(int(x["id"]))
            if r:
                hits.append(_hit(r["id"], r["title"], r["summary"], x["score"] / 100))
                hits[-1].rank = j + 1
        rep["reports_used"] = [{"id": h.chunk_id, "title": h.doc_title, "score": h.score} for h in hits]
        hl = {n for h in hits for n in g["communities"][-h.chunk_id - 1][:15]}
    else:
        base = retriever.retrieve(question, cfg.with_overrides(retriever="vector"),
                                  corpus_docs(conn, cfg.corpus, cfg.planted), limit=40 if mode == "lazy" else 8)
        if mode == "local":
            seeds = Counter()
            for h in base:
                for n, inf in g["info"].items():
                    if h.chunk_id in inf["chunks"]:
                        seeds[n] += 1
            seed = [n for n, _ in seeds.most_common(8)]
            near = Counter()
            for n in seed:
                for m in g["G"].neighbors(n):
                    near[m] += g["G"][n][m].get("weight", 1)
            ents = seed + [n for n, _ in near.most_common(12) if n not in seed]
            score = Counter()
            for n in ents:
                for cid in g["info"][n]["chunks"]:
                    score[cid] += 2 if n in seed else 1
            rows = g["rows"]
            for j, (cid, s) in enumerate(score.most_common(cfg.top_k)):
                r = rows.get(cid)
                if r:
                    hits.append(Hit(chunk_id=r[0], doc_slug=r[1], doc_title=r[2], url=r[3] or "", heading=r[4] or "",
                                    text=r[5], score=round(s / max(score.values()), 3), rank=j + 1, kind="chunk",
                                    found_by=("graph",)))
            ent_lines = "\n".join(f"- {g['info'][n]['name']}: {'; '.join(g['info'][n]['descriptions'][:2])}"
                                  for n in ents[:12])
            if ent_lines:
                hits.insert(0, _hit(990, "Entities around the question", ent_lines, 1.0, "summary"))
            rep["seed_entities"] = [g["info"][n]["name"] for n in seed]
            rep["neighbours"] = [g["info"][n]["name"] for n in ents[len(seed):]]
            hl = set(ents)
        else:  # lazy: the communities the best chunks fall in, summarised now for this question
            votes = Counter()
            members: dict = defaultdict(list)
            for h in base:
                cs = [g["node_comm"][c] for c in g["aux"]["per_chunk"].get(h.chunk_id, []) if c in g["node_comm"]]
                if cs:
                    top = Counter(cs).most_common(1)[0][0]
                    votes[top] += h.score
                    members[top].append(h)
            chosen = [c for c, _ in votes.most_common(5)]

            def summarise(c):
                text = "\n\n".join(f"[{x.doc_title}] {x.text[:1200]}" for x in members[c][:6])
                return helper.ask_json(
                    "lazy community summary", "Summarise what these passages say that bears on the question, 60 to "
                    "100 words, naming the main entities. Reply as JSON {\"title\": \"at most 8 words\", \"summary\": "
                    "\"...\"}.", f"<question>{question}</question>\n\n{text}", max_tokens=400) or {}
            with ThreadPoolExecutor(5) as ex:
                outs = list(ex.map(summarise, chosen))
            for j, (c, o) in enumerate(zip(chosen, outs)):
                if o.get("summary"):
                    hits.append(_hit(c, str(o.get("title") or f"Community {c}"), str(o["summary"]),
                                     round(votes[c] / max(votes.values()), 3)))
                    hits[-1].rank = j + 1
            rep["communities_summarised"] = len(hits)
            hl = {n for c in chosen for n in g["communities"][c][:15]}
    rep["graph"] = summary(g, hl)
    ms = round((time.perf_counter() - t) * 1000)
    emit("retrieve", "end", ms=ms, detail=f"graph {mode}: {g['nodes']:,} nodes, {len(g['communities'])} communities, "
         f"{len(hits)} passages; index cost ${g.get('index_cost_usd', 0):.2f}")
    return hits, rep
