"use client";
import { fmtMs, shortModel } from "@/lib/api";
import type { RunCosts, RunStageCost, StageSchema } from "@/lib/types";

/** A dollar amount with enough digits to read small numbers: $0.021, $0.00034, $0.0000011. */
export function fmtCost(u: number | undefined | null): string {
  if (!u) return "$0";
  if (u >= 0.01) return `$${u.toFixed(3)}`;
  const digits = Math.min(10, Math.max(4, -Math.floor(Math.log10(u)) + 1));
  return `$${u.toFixed(digits)}`;
}

const STAGE_TITLES: Record<string, string> = { evaluate: "Grade the answer", index: "Build the index", other: "Other" };

/** One line with the run's cost, then the stage-by-stage table on demand. */
export default function CostBreakdown({ costs, stages, open = false }: {
  costs?: RunCosts | null;
  stages?: StageSchema[];
  open?: boolean;
}) {
  if (!costs) return null;
  const title = (k: string) => stages?.find((s) => s.stage === k)?.title || STAGE_TITLES[k] || k;
  const rows = costs.stages.filter((s) => s.total_usd > 0 || s.ms > 0);
  const top = [...rows].filter((s) => !s.excluded).sort((a, b) => b.total_usd - a.total_usd)[0];
  return (
    <details className="cost-box" open={open} onClick={(e) => e.stopPropagation()}>
      <summary className="row wrap tiny" style={{ gap: 8 }}>
        <b>Cost {fmtCost(costs.total_usd)}</b>
        <span className="muted">Claude {fmtCost(costs.claude_usd)} · compute {fmtCost(costs.compute_usd)}</span>
        <span className="muted">· ${costs.per_1000_usd.toFixed(2)} per 1,000 questions</span>
        {top && costs.total_usd > 0 && <span className="faint">· most from {title(top.stage)} ({Math.round(top.share * 100)}%)</span>}
      </summary>
      <table className="tbl cost-tbl">
        <thead>
          <tr><th>Stage</th><th className="num">Time</th><th className="num">Claude</th><th className="num">Compute</th>
            <th>Share of the run</th></tr>
        </thead>
        <tbody>
          {rows.map((s) => <CostRow key={s.stage} s={s} title={title(s.stage)} />)}
        </tbody>
      </table>
      <div className="tiny faint" style={{ marginTop: 4 }}>
        Claude calls are priced from their token counts. Local work is priced as the vCPU time it would hold in
        production at ${costs.assumptions.vcpu_hour_usd.toFixed(4)} per vCPU-hour ({costs.assumptions.rate_source});
        time spent waiting on Claude is not charged as compute.
        {costs.excluded_usd > 0 && <> Rows in grey are not part of what a production question costs.</>}
      </div>
    </details>
  );
}

function CostRow({ s, title }: { s: RunStageCost; title: string }) {
  const calls = s.calls.map((c) => `${c.purpose ?? "call"}${c.model ? ` (${shortModel(c.model)})` : ""}`).join(", ");
  return (
    <tr className={s.excluded ? "faint" : ""} title={s.excluded || calls || s.resource}>
      <td>{title}<div className="faint">{s.excluded || calls || s.resource}</div></td>
      <td className="num mono">{fmtMs(s.ms)}</td>
      <td className="num mono">{s.claude_usd ? fmtCost(s.claude_usd) : "–"}</td>
      <td className="num mono">{s.compute_usd ? fmtCost(s.compute_usd) : "–"}</td>
      <td>
        {!s.excluded && (
          <div className="row" style={{ gap: 6 }}>
            <div className="share-track"><div className="share-bar" style={{ width: `${Math.max(s.share * 100, s.share > 0 ? 1 : 0)}%` }} /></div>
            <span className="mono">{Math.round(s.share * 100)}%</span>
          </div>
        )}
      </td>
    </tr>
  );
}

/** The stage's cost as a short label for the pipeline strip. */
export function stageCostLabel(c?: RunStageCost): string | null {
  if (!c || (!c.total_usd && !c.ms)) return null;
  return fmtCost(c.total_usd);
}
