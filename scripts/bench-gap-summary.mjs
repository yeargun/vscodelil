// Summarise .tmp/gap/results.json from bench-gap.mjs: run 1 (fresh profile) and the median of
// the warm runs, memory per process role, and VS Code's own startup phases.
import { readFileSync } from "node:fs";

const results = JSON.parse(readFileSync(process.argv[2] ?? ".tmp/gap/results.json", "utf8"));
const med = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[(s.length - 1) >> 1] : null; };
const f = (x, d = 0) => (x == null ? "–" : x.toFixed(d));

for (const app of ["vscode", "lil"]) {
  for (const mode of ["default", "noext"]) {
    const rs = results.filter((r) => r.app === app && r.mode === mode);
    if (!rs.length) continue;
    const warm = rs.filter((r) => r.run > 1);
    console.log(`\n== ${app} ${mode}`);
    console.log(`ready: fresh ${f(rs[0].readyMs)} ms, warm median ${f(med(warm.map((r) => r.readyMs)))} ms (${warm.map((r) => f(r.readyMs)).join(", ")})`);
    console.log(`memory at 12 s: warm median ${f(med(warm.map((r) => r.total)))} MB, procs ${med(warm.map((r) => r.procs.length))}`);
    const roles = new Map();
    for (const r of warm) {
      const by = {};
      for (const p of r.procs) {
        // Label VS Code node utility processes by what they run.
        let role = p.role;
        if (role === "node-utility") {
          const m = p.cmd.match(/vscode-(\w+)|(extensionHost|ptyHost|fileWatcher|sharedProcess)/i);
          role = m ? `node:${m[1] ?? m[2]}` : "node:?";
        }
        by[role] = (by[role] ?? 0) + p.mb;
        by[`#${role}`] = (by[`#${role}`] ?? 0) + 1;
      }
      for (const [k, v] of Object.entries(by)) (roles.get(k) ?? roles.set(k, []).get(k)).push(v);
    }
    for (const [k, v] of [...roles].filter(([k]) => !k.startsWith("#")).sort((a, b) => med(b[1]) - med(a[1]))) {
      console.log(`  ${k.padEnd(28)} ${f(med(v)).padStart(6)} MB  x${med(roles.get(`#${k}`))}`);
    }
    const mk = rs.filter((r) => r.markers);
    if (mk.length) {
      console.log("  VS Code phases (ms): fresh | warm median");
      for (const key of Object.keys(mk[0].markers)) {
        const w = med(mk.filter((r) => r.run > 1).map((r) => r.markers[key]));
        console.log(`    ${key.padEnd(78)} ${f(rs[0].markers?.[key]).padStart(6)} | ${f(w).padStart(6)}`);
      }
    }
    const st = rs.find((r) => r.status)?.status;
    if (st) console.log("  code --status:\n" + st.split("\n").filter((l) => /\d+\s+\d+\s+\d+/.test(l) || /CPU|Process/.test(l)).map((l) => "    " + l).join("\n"));
  }
}
