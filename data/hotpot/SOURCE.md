# HotpotQA subset

100 questions (70 bridge, 30 comparison) from the HotpotQA dev set, distractor setting, with every
Wikipedia paragraph given for them (the two supporting paragraphs and eight distractors each), pooled and
de-duplicated by title.

- Source: HotpotQA (Yang et al., 2018), dev set `hotpot_dev_distractor_v1`, fetched as JSON rows from the
  Hugging Face dataset `hotpotqa/hotpot_qa` (config `distractor`, split `validation`, rows 0–299).
- Licence: CC BY-SA 4.0. Paragraph text comes from English Wikipedia (CC BY-SA).
- `questions.jsonl`: id, question, gold answer, type, level, supporting paragraph titles.
- `paragraphs.jsonl`: title, text.
