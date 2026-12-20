"""Background jobs for slow work (index builds, evaluations, PDF parsing).
The UI starts a job, then polls GET /jobs/{id} for progress and the result.
In-memory on purpose: a lab server, one user, jobs vanish on restart."""
from __future__ import annotations

import contextvars
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

_pool = ThreadPoolExecutor(max_workers=3)
_jobs: dict[str, dict] = {}
_lock = threading.Lock()


def start(kind: str, fn: Callable[[Callable[[dict], None]], Any], label: str = "") -> dict:
    jid = uuid.uuid4().hex[:12]
    job = {"id": jid, "kind": kind, "label": label, "status": "running", "progress": {},
           "result": None, "error": None, "started": time.time(), "finished": None}
    with _lock:
        _jobs[jid] = job

    def progress(p: dict):
        job["progress"] = p

    def run():
        try:
            job["result"] = fn(progress)
            job["status"] = "done"
        except Exception as e:  # surfaced to the UI as the job's error
            job["status"] = "error"
            detail = getattr(e, "detail", None)  # HTTPException raised inside a job
            job["error"] = str(detail) if detail else f"{type(e).__name__}: {e}"
            traceback.print_exc()
        finally:
            job["finished"] = time.time()

    _pool.submit(contextvars.copy_context().run, run)  # the job keeps the signed-in user
    return job


def get(jid: str) -> dict | None:
    return _jobs.get(jid)


def recent(n: int = 20) -> list[dict]:
    return sorted(_jobs.values(), key=lambda j: j["started"], reverse=True)[:n]
