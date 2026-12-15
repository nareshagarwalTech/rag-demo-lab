"""Pretty-print an /ask response read from stdin (works on the Mac's Python 3.9)."""
import json
import sys

r = json.load(sys.stdin)
if "answer" not in r:
    sys.exit(f"error: {r}")
print("\nQ:", r["question"])
print("\nA:", r["answer"], "\n")
for c in r["citations"]:
    print(f"  [{c['n']}] {c['title']} › {c['heading']}  (chunk {c['chunk_id']}, retrieval rank {c['retrieval_rank']})")
    print(f"      \"{c['cited_text'][:160]}\"")
    print(f"      {c['url']}")
u, t = r["usage"], r["timings"]
print(f"\n  model {r['model']} · {u['input_tokens']} in / {u['output_tokens']} out · ${u['cost_usd']:.4f}")
print(f"  retrieve {t['retrieve_ms']} ms · generate {t['generate_ms']} ms")
print(f"  trace {r['trace_id']} → http://localhost:6006 (project rag-demo-lab)\n")
