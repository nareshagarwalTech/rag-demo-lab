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
  // The fallbacks are the Standard UI light values, used only while rendering on the server.
  const text = v("--foreground", "#0f172a"); // standard-ui-ignore
  const muted = v("--muted-foreground", "#475569"); // standard-ui-ignore
  const border = v("--border", "#e2e8f0"); // standard-ui-ignore
  return {
    paper_bgcolor: "transparent",
    plot_bgcolor: "transparent",
    font: { family: "ui-sans-serif, system-ui, sans-serif", size: 12, color: text },
    margin: { l: 48, r: 12, t: 28, b: 44 },
    xaxis: { gridcolor: border, zerolinecolor: border, color: muted },
    yaxis: { gridcolor: border, zerolinecolor: border, color: muted },
    legend: { orientation: "h", y: 1.12, x: 0 },
    ...extra,
  };
}

export const slotColor = (slot: "A" | "B") => {
  if (typeof window === "undefined") return slot === "A" ? CFG_FALLBACK[0] : CFG_FALLBACK[1];
  return getComputedStyle(document.documentElement).getPropertyValue(slot === "A" ? "--primary" : "--orange").trim();
};

// Plotly draws on a canvas and needs real colour values, so the tokens are read from the page.
const CFG_VARS = ["--primary", "--orange", "--info", "--violet"];
const CFG_FALLBACK = ["#2f5bff", "#c2410c", "#0369a1", "#6d3fe0"]; // Standard UI light values for server rendering. standard-ui-ignore
export const CFG_LETTERS = ["A", "B", "C", "D"] as const;

/** Colour of the i-th config in an experiment (A, B, C, D), following the theme. */
export const cfgColor = (i: number) => {
  if (typeof window === "undefined") return CFG_FALLBACK[i % 4];
  return getComputedStyle(document.documentElement).getPropertyValue(CFG_VARS[i % 4]).trim() || CFG_FALLBACK[i % 4];
};
