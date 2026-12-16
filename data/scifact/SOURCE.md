# BEIR SciFact

5,183 scientific abstracts, 300 test claims and their relevance labels, from the BEIR benchmark
(SciFact by the Allen Institute for AI; CC BY-SA 4.0 via the BeIR/scifact and BeIR/scifact-qrels datasets on
Hugging Face).

- `corpus.jsonl`: `_id`, `title`, `text` of each abstract
- `queries_test.jsonl`: the 300 test claims
- `qrels_test.jsonl`: which abstracts support or refute each claim (339 labels)
- `vectors_256.npz`: every abstract and claim embedded with Qwen3-Embedding 0.6B (the lab's model; the claims
  with the instruction "Given a scientific claim, retrieve documents that support or refute the claim"), cut to the
  first 256 dimensions (Matryoshka), normalised, stored as float16. The stage 8 cards run on these locally, and
  the cloud benchmarks in `data/scale/results/` grew them to 1 and 10 million vectors.
