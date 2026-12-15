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

const CFG_VARS = ["--a", "--b", "--c", "--d"];
const CFG_FALLBACK = ["#2563c9", "#c2560c", "#0f8a7e", "#8045c9"];
export const CFG_LETTERS = ["A", "B", "C", "D"] as const;

/** Colour of the i-th config in an experiment (A, B, C, D), following the theme. */
export const cfgColor = (i: number) => {
  if (typeof window === "undefined") return CFG_FALLBACK[i % 4];
  return getComputedStyle(document.documentElement).getPropertyValue(CFG_VARS[i % 4]).trim() || CFG_FALLBACK[i % 4];
};
