// Summarize scripts/ab-bench.mjs results: median and range per metric for A (official VS Code) and
// B (same app, LilScript ports of its library packages), and the median footprint per process role.
//
//   node scripts/ab-summary.mjs [results.json=.tmp/ab/bench/results-empty+work.json]
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? ".tmp/ab/bench/results-empty+work.json";
const rows = JSON.parse(readFileSync(file, "utf8"));
const med = (a) => { const s = a.filter((x) => x != null).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const range = (a) => { const s = a.filter((x) => x != null); return s.length ? `${Math.min(...s).toFixed(0)}–${Math.max(...s).toFixed(0)}` : "-"; };
const f = (x) => (x == null ? "-" : x.toFixed(0));
const roles = (r) => { const by = {}; for (const p of r.procs) by[p.role] = (by[p.role] ?? 0) + p.mb; return by; };

for (const scenario of [...new Set(rows.map((r) => r.scenario))]) {
  const A = rows.filter((r) => r.scenario === scenario && r.app === "A");
  const B = rows.filter((r) => r.scenario === scenario && r.app === "B");
  console.log(`\n## ${scenario} (${A.length} A runs, ${B.length} B runs, alternating)\n`);
  console.log("| metric | A median (range) | B median (range) | B − A |");
  console.log("|---|---:|---:|---:|");
  const metric = (name, get) => {
    const a = A.map(get), b = B.map(get);
    if (med(a) == null && med(b) == null) return;
    const d = med(b) - med(a);
    console.log(`| ${name} | ${f(med(a))} (${range(a)}) | ${f(med(b))} (${range(b)}) | ${d > 0 ? "+" : ""}${f(d)} |`);
  };
  metric("window ready, ms", (r) => r.ready);
  metric("file highlighted, ms", (r) => r.highlighted);
  metric("shell task running, ms", (r) => r.pty);
  metric("renderer JS heap, MB", (r) => r.heapMB);
  metric("all processes, MB", (r) => r.total);
  metric("all but GPU process, MB", (r) => r.total - (roles(r)["gpu-process"] ?? 0));
  const all = [...new Set([...A, ...B].flatMap((r) => Object.keys(roles(r))))].sort();
  for (const k of all) metric(`  ${k}, MB`, (r) => roles(r)[k] ?? 0);
}
