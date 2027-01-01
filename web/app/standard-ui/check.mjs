#!/usr/bin/env node
// Finds styling that does not come from Standard UI tokens.
//   node check.mjs [folder ...] [--strict] [--json]
// Errors (exit code 1): Tailwind palette classes such as bg-blue-600 or text-white. With the Standard UI theme these
// produce no CSS at all, so the element silently loses its colour.
// Warnings: raw colours (#hex, rgb(), hsl()) in source files. With --strict they are errors too.
// A line that ends with a comment holding "standard-ui-ignore" is skipped.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const args = process.argv.slice(2);
const strict = args.includes("--strict");
const asJson = args.includes("--json");
const roots = args.filter((a) => !a.startsWith("--"));
if (roots.length === 0) roots.push(".");

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", "coverage", "standard-ui", ".turbo", ".vercel", "public", "vendor", "__snapshots__", ".venv", "venv", "target", "Pods"]);
const CODE = new Set([".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".html", ".vue", ".svelte", ".mdx", ".css", ".scss"]);

const UTIL = "bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|inset-ring|outline|divide|from|via|to|fill|stroke|decoration|placeholder|caret|accent|shadow|inset-shadow|drop-shadow";
const FAMILY = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const PALETTE = new RegExp(`(?<![\\w-])(?:${UTIL})-(?:(?:${FAMILY})-(?:50|[1-9]00|950)|white|black)(?![\\w-])`, "g");
const DYNAMIC = new RegExp(`(?<![\\w-])(?:${UTIL})-\\$\\{`, "g");
const ARBITRARY = new RegExp(`(?<![\\w-])(?:${UTIL})-\\[(?:#[0-9a-fA-F]{3,8}|rgba?\\(|hsla?\\(|oklch\\()`, "g");
const GONE = /(?<![\w-])(?:rounded(?:-[a-z]{1,2})?-(?:2xl|3xl|4xl|xs)|shadow-(?:xs|xl|2xl|inner))(?![\w-])/g;
const HEX = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
const FUNC = /(?<![\w-])(?:rgba?|hsla?|oklch|oklab)\(\s*[\d.]/g;

const findings = [];
function scan(file) {
  const ext = extname(file);
  if (!CODE.has(ext)) return;
  const text = readFileSync(file, "utf8");
  if (text.length > 1_500_000) return;
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (line.includes("standard-ui-ignore")) return;
    const add = (kind, level, m) => findings.push({ file, line: i + 1, kind, level, text: m });
    for (const m of line.matchAll(PALETTE)) add("palette class", "error", m[0]);
    for (const m of line.matchAll(GONE)) add("size not in the theme", "error", m[0]);
    for (const m of line.matchAll(DYNAMIC)) add("class built from a variable", "warning", m[0] + "…}");
    for (const m of line.matchAll(ARBITRARY)) add("raw colour in a class", "warning", m[0] + "…]");
    if (/&#x?[0-9a-fA-F]+;/.test(line) && !/[:=]\s*["']?#/.test(line)) return;
    const bare = line.replace(ARBITRARY, "").replace(/url\([^)]*\)/g, "").replace(/href=["'][^"']*["']/g, "").replace(/id=["'][^"']*["']/g, "");
    for (const m of bare.matchAll(HEX)) {
      const before = bare.slice(Math.max(0, m.index - 1), m.index);
      if (/[\w&/]/.test(before)) continue;
      add("raw colour", "warning", m[0]);
    }
    for (const m of bare.matchAll(FUNC)) add("raw colour", "warning", m[0] + "…)");
  });
}
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") && name !== ".storybook") continue;
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    const info = statSync(path);
    if (info.isDirectory()) walk(path);
    else if (!/\.(test|spec|stories)\.[a-z]+$/.test(name) && !name.endsWith(".min.js") && !name.endsWith(".d.ts")) scan(path);
  }
}
for (const root of roots) (statSync(root).isDirectory() ? walk : scan)(root);

const errors = findings.filter((f) => f.level === "error" || strict);
const warnings = findings.filter((f) => f.level === "warning" && !strict);
if (asJson) {
  console.log(JSON.stringify({ errors: errors.length, warnings: warnings.length, findings }, null, 2));
} else {
  const show = (list, title) => {
    if (!list.length) return;
    console.log(`\n${title} (${list.length})`);
    const byFile = new Map();
    for (const f of list) byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
    for (const [file, items] of [...byFile].sort((a, b) => b[1].length - a[1].length).slice(0, 40)) {
      const sample = [...new Set(items.map((f) => f.text))].slice(0, 6).join("  ");
      console.log(`  ${String(items.length).padStart(4)}  ${relative(process.cwd(), file)}:${items[0].line}  ${sample}`);
    }
    if (byFile.size > 40) console.log(`  … and ${byFile.size - 40} more files`);
  };
  show(errors, "Errors: these classes produce no CSS with the Standard UI theme");
  show(warnings, "Warnings: raw colours; use a token (var(--primary), bg-primary) where the colour is part of the interface");
  console.log(`\nStandard UI check: ${errors.length} error${errors.length === 1 ? "" : "s"}, ${warnings.length} warning${warnings.length === 1 ? "" : "s"}.`);
}
process.exit(errors.length ? 1 : 0);
