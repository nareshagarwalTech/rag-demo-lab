"""What one run costs, stage by stage: the Claude calls each stage made, plus the compute it would
need in production for the work this lab does locally (embedding, search, the cross-encoder, a
local model).

Claude calls are priced from their real token counts. Local work is priced as vCPU time: the
stage's milliseconds times the vCPUs it would occupy times a per-vCPU rate. The rate comes from the
r7i.4xlarge the Phase 6 benchmarks rented (us-east-2 on-demand, $1.0584 an hour for 16 vCPUs).
That is an assumption, shown with every breakdown and set by COMPUTE_VCPU_HOUR_USD: a busy
production fleet shares its machines, so real per-request compute is usually lower; a GPU for
embeddings or a self-hosted model changes the picture."""
import os
import threading
import time

VCPU_HOUR_USD = float(os.getenv("COMPUTE_VCPU_HOUR_USD", str(round(1.0584 / 16, 5))))
RATE_SOURCE = "r7i.4xlarge on-demand, us-east-2: $1.0584 an hour / 16 vCPUs"

# Where each stage's local work would run in production, and how many vCPUs it would hold.
RESOURCES = {
    "app": {"label": "API servers", "vcpus": 1},
    "db": {"label": "Postgres + pgvector", "vcpus": 1},
    "embed": {"label": "Embedding model (CPU)", "vcpus": 1},
    "rerank": {"label": "Cross-encoder / ColBERT (CPU)", "vcpus": 2},
    "llm": {"label": "Self-hosted model (qwen3 4B)", "vcpus": 4},
}
STAGE_RESOURCE = {
    "access": "db", "request": "db", "route": "app", "sql": "db", "transform": "app", "embed_query": "embed",
    "retrieve": "db", "agent": "app", "rerank": "rerank", "grade": "app", "assemble": "app", "guard": "app",
    "route_model": "app", "prompt": "app", "vision": "app", "generate": "llm", "self_check": "app",
    "check": "app", "evaluate": "app", "index": "app",
}
# Shown, never counted in what one production question costs
EXCLUDED = {"evaluate": "lab only: grading the answer", "index": "one-off: building the index, not per question"}


class StageCalls(list):
    """The Helper's call log. Each call is tagged with the stage that was running when it was made."""

    def __init__(self):
        super().__init__()
        self.stage = "other"
        self._lock = threading.Lock()

    def append(self, call: dict) -> None:  # noqa: D102
        with self._lock:
            super().append({"stage": self.stage, **call} if "stage" not in call else call)


class Meter:
    """Wraps the run's on_event callback: records each stage's time and which stage is running."""

    def __init__(self, calls: StageCalls | None = None):
        self.ms: dict[str, int] = {}
        self.order: list[str] = []
        self.calls = calls
        self._t: dict[str, float] = {}

    def wrap(self, emit):
        def wrapped(stage: str, status: str, **info):
            if status == "start":
                self._t[stage] = time.perf_counter()
                if stage not in self.order:
                    self.order.append(stage)
                if self.calls is not None:
                    self.calls.stage = stage
            elif status in ("end", "blocked", "skipped"):
                ms = info.get("ms")
                if ms is None and stage in self._t:
                    ms = round((time.perf_counter() - self._t[stage]) * 1000)
                if ms is not None:
                    self.ms[stage] = self.ms.get(stage, 0) + int(ms)
                if stage not in self.order:
                    self.order.append(stage)
            emit(stage, status, **info)
        return wrapped


def compute_usd(stage: str, ms: float) -> float:
    vcpus = RESOURCES[STAGE_RESOURCE.get(stage, "app")]["vcpus"]
    return ms / 3_600_000 * vcpus * VCPU_HOUR_USD


def breakdown(meter: Meter, calls: list[dict], generate_usd: float, generate_model: str | None,
              extra: dict[str, float] | None = None, reranker: str = "none") -> dict:
    """Cost of each stage that ran, the run's totals and the price of 1,000 such questions.

    A stage that waits on Claude is charged for the Claude calls only (the API servers are idle
    while they wait); a stage that does its own work is charged its compute time. The answer
    itself is the generate stage's Claude cost, or compute when a self-hosted model wrote it."""
    stages: dict[str, dict] = {}

    def row(stage: str) -> dict:
        if stage not in stages:
            stages[stage] = {"stage": stage, "ms": meter.ms.get(stage, 0), "claude_usd": 0.0, "compute_usd": 0.0,
                             "calls": [], "resource": RESOURCES[STAGE_RESOURCE.get(stage, "app")]["label"],
                             "excluded": EXCLUDED.get(stage)}
        return stages[stage]

    for s in meter.order:
        row(s)
    for c in calls:
        r = row(c.get("stage") or "other")
        r["claude_usd"] += c.get("cost_usd", 0) or 0
        r["calls"].append({k: c.get(k) for k in ("purpose", "model", "input_tokens", "output_tokens", "cost_usd")
                           if c.get(k) is not None})
    for s, usd in (extra or {}).items():
        if usd:
            row(s)["claude_usd"] += usd
    local_model = bool(generate_model) and not generate_model.startswith("claude")
    if "generate" in stages or generate_usd:
        g = row("generate")
        g["claude_usd"] += generate_usd
        if generate_usd and generate_model:
            g["calls"].insert(0, {"purpose": "answer", "model": generate_model, "cost_usd": round(generate_usd, 6)})
    for s, r in stages.items():
        local = (not r["calls"] and not r["claude_usd"]) or (s == "rerank" and reranker in ("bge", "colbert")) \
            or (s == "generate" and local_model)
        if local:
            r["compute_usd"] = compute_usd(s, r["ms"])
        r["claude_usd"] = round(r["claude_usd"], 6)
        r["compute_usd"] = round(r["compute_usd"], 7)
        r["total_usd"] = round(r["claude_usd"] + r["compute_usd"], 7)  # same precision as compute, so shares add up
    counted = [r for r in stages.values() if not r["excluded"]]
    claude = sum(r["claude_usd"] for r in counted)
    compute = sum(r["compute_usd"] for r in counted)
    total = claude + compute
    for r in stages.values():
        r["share"] = round(r["total_usd"] / total, 4) if total and not r["excluded"] else 0.0
    return {"stages": list(stages.values()), "claude_usd": round(claude, 6), "compute_usd": round(compute, 7),
            "total_usd": round(total, 7), "per_1000_usd": round(total * 1000, 3),
            "excluded_usd": round(sum(r["total_usd"] for r in stages.values() if r["excluded"]), 6),
            "assumptions": {"vcpu_hour_usd": VCPU_HOUR_USD, "rate_source": RATE_SOURCE,
                            "resources": RESOURCES,
                            "note": "Claude calls use their real token counts. Local work is priced as the vCPU "
                                    "time it would hold in production; Claude waits are not charged as compute."}}
