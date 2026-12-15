"use client";
import dynamic from "next/dynamic";

// Plotly touches `window`, so it loads in the browser only.
const Plot = dynamic(
  async () => {
    const Plotly = (await import("plotly.js-dist-min")).default;
    const createPlotlyComponent = (await import("react-plotly.js/factory")).default;
    return createPlotlyComponent(Plotly);
  },
  { ssr: false, loading: () => <div className="plot-loading">Loading chart…</div> },
);

export default Plot;

/** Layout defaults that follow the current light/dark theme. */
export function themedLayout(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const css = typeof window !== "undefined" ? getComputedStyle(document.documentElement) : null;
  const v = (n: string, d: string) => (css?.getPropertyValue(n).trim() || d);
  const text = v("--text", "#222");
  const muted = v("--muted", "#777");
  const border = v("--border", "#ddd");
  return {
    paper_bgcolor: "rgba(0,0,0,0)",
    plot_bgcolor: "rgba(0,0,0,0)",
    font: { family: "ui-sans-serif, system-ui, sans-serif", size: 12, color: text },
    margin: { l: 48, r: 12, t: 28, b: 44 },
    xaxis: { gridcolor: border, zerolinecolor: border, color: muted },
    yaxis: { gridcolor: border, zerolinecolor: border, color: muted },
    legend: { orientation: "h", y: 1.12, x: 0 },
    ...extra,
  };
}

export const slotColor = (slot: "A" | "B") => {
  if (typeof window === "undefined") return slot === "A" ? "#2563c9" : "#c2560c";
  return getComputedStyle(document.documentElement).getPropertyValue(slot === "A" ? "--a" : "--b").trim();
};
