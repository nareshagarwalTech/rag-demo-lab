"use client";
import type { AnswerRow, RetrievalRow } from "@/lib/types";

export function retrievalCell(r?: RetrievalRow) {
  if (!r) return <div className="qcell na">–</div>;
  if (r.hit) return <div className={`qcell ${r.first_rank === 1 ? "hit1" : "hit"}`} title={`expected passage at rank ${r.first_rank}`}>#{r.first_rank}</div>;
  if (r.recall > 0) return <div className="qcell partial" title={`${Math.round(r.recall * 100)}% of the evidence found; first at rank ${r.first_rank}`}>½ #{r.first_rank}</div>;
  return <div className="qcell miss" title={`not in the top k; best evidence chunk ranked ${r.best_rank}`}>miss · {r.best_rank ?? "?"}</div>;
}

export function failureLabel(r: AnswerRow) {
  if (!r.answerable) return r.refused ? "" : "answered an unanswerable question";
  if (r.verdict === "correct") return "";
  if (r.refused) return r.gold_in_top_k ? "refused although the passage was there" : "refused: passage not retrieved";
  if (r.gold_in_top_k === false) return "passage not retrieved";
  if (!r.faithful) return "unsupported claims";
  return "generation: passage retrieved but answer wrong";
}

export function answerCell(r?: AnswerRow) {
  if (!r) return <div className="qcell na">–</div>;
  const cls = r.verdict === "correct" ? "hit" : r.verdict === "partial" ? "partial" : "miss";
  return (
    <div className={`qcell ${cls}`} title={`${r.reason}${r.unsupported_claims.length ? "\nUnsupported: " + r.unsupported_claims.join("; ") : ""}`}>
      {r.verdict}{!r.faithful ? " ⚠" : ""}
    </div>
  );
}
