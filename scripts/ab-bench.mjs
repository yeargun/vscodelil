// A/B benchmark inside the real VS Code (copies from scripts/ab-swap.mjs). A and B are the same app,
// same processes, same built-in extensions and settings; B loads the LilScript ports of the
// libraries VS Code ships as packages. Runs alternate A, B, A, B... on warm profiles (one unmeasured
// warm-up launches each), so machine load hits both alike.
//
// Scenarios:
//   empty  no folder (the boot path: main, shared process, agent host, extension host, pty host)
//   work   a folder (file watcher), a 2,000+ line TypeScript file (TextMate + Oniguruma) and a
//          shell task in the terminal (node-pty in the pty host, @xterm/headless mirror)
// Per run: wall-clock times from spawn, then every process's physical footprint at 15 s, labelled
// by VS Code's own VSCODE_ESM_ENTRYPOINT, plus the renderer's JS heap.
//
//   node scripts/ab-bench.mjs [runs=6] [scenarios=empty,work] [out=.tmp/ab/bench]
import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect } from "../test/cdp.mjs";

const RUNS = Number(process.argv[2] ?? 6);
const SCENARIOS = (process.argv[3] ?? "empty,work").split(",");
const OUT = resolve(process.argv[4] ?? ".tmp/ab/bench");
const APPS = { A: resolve(".tmp/ab/VSCode-A.app/Contents/MacOS/Code"), B: resolve(".tmp/ab/VSCode-B.app/Contents/MacOS/Code") };
const SAMPLE_AT = 15000;
// The copies are re-signed, so macOS asks for the login password before they can read VS Code's
// "Code Safe Storage" keychain item. Keep both off the keychain: secrets in memory, Chromium's mock keychain.
const NO_KEYCHAIN = ["--use-inmemory-secretstorage", "--use-mock-keychain"];
// --skip-welcome: no first-run "Welcome / Make It Yours" dialog (it sits over the window and holds back folder-open tasks).
const SAME_FLAGS = ["--skip-release-notes", "--skip-welcome", "--disable-workspace-trust", ...NO_KEYCHAIN];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Every CDP call gets a deadline: a hung target must fail the run, not stall the whole bench.
const within = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`timeout: ${what}`); })]);
mkdirSync(OUT, { recursive: true });

// Workspace: a copy of vs/base (watcher has real work) plus one large TypeScript file.
const ws = join(OUT, "workspace");
if (!existsSync(ws)) {
  cpSync(resolve("vendor/vscode/src/vs/base"), join(ws, "base"), { recursive: true });
  cpSync(resolve("vendor/vscode/src/vs/editor/common/model/textModel.ts"), join(ws, "textModel.ts"));
}
const bigFile = join(ws, "textModel.ts");
const marker = join(OUT, "pty-marker");
mkdirSync(join(ws, ".vscode"), { recursive: true });
// No automatic tasks: they didn't start reliably. The terminal is opened by a click instead (OPEN_TERMINAL).
writeFileSync(join(ws, ".vscode/tasks.json"), JSON.stringify({ version: "2.0.0", tasks: [] }));
// The terminal runs a fixed /bin/sh, not the user's shell and rc files, and drops a marker file once node-pty has started it.
const TERMINAL_SETTINGS = {
  "terminal.integrated.profiles.osx": { ab: { path: "/bin/sh", args: ["-c", `echo LIL$((40+2)); uname -s; touch '${marker}'; exec sleep 600`] } },
  "terminal.integrated.defaultProfile.osx": "ab",
  "terminal.integrated.enablePersistentSessions": false,
};
// Open the panel if it is closed, then its Terminal tab: a click, as a person would (keys sent over CDP don't reach VS Code's keybindings).
const OPEN_TERMINAL = `(() => { const p = document.querySelector('.part.panel'); if (!p || p.getBoundingClientRect().height === 0) { document.querySelector('[aria-label^="Toggle Panel"]')?.click(); return false; } const tab = [...document.querySelectorAll('.part.panel [role=tab]')].find(e => /^Terminal/i.test(e.getAttribute('aria-label') || e.textContent)); if (!tab) return false; if (!document.querySelector('.terminal-wrapper .xterm')) tab.querySelector('a, .action-label')?.click(); return true; })()`;
const ext = join(OUT, "ext-empty");
mkdirSync(ext, { recursive: true });

function profile(app, scenario) {
  const ud = join(OUT, `ud-${app}-${scenario}`);
  rmSync(ud, { recursive: true, force: true });
  mkdirSync(join(ud, "User"), { recursive: true });
  writeFileSync(join(ud, "User/settings.json"), JSON.stringify({ ...TERMINAL_SETTINGS, "security.workspace.trust.enabled": false,"workbench.welcomePage.experimentalOnboarding": false, "workbench.startupEditor": "none", "update.mode": "none", "telemetry.telemetryLevel": "off", "workbench.enableExperiments": false }));
  return ud;
}

function tree(rootPid) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 256 << 20 }).split("\n").filter(Boolean)
    .map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); return { pid: +m[1], ppid: +m[2], cmd: m[3] }; });
  const out = [];
  const walk = (pid) => { for (const r of rows) if (r.ppid === pid) { out.push(r); walk(r.pid); } };
  const root = rows.find((r) => r.pid === rootPid);
  if (root) out.push(root);
  walk(rootPid);
  return out;
}

function entrypoint(pid) {
  try {
    const s = execFileSync("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return s.match(/VSCODE_ESM_ENTRYPOINT=(\S+)/)?.[1] ?? null;
  } catch { return null; }
}

function role(p, byPid) {
  const cmd = p.cmd;
  const type = cmd.match(/--type=([\w-]+)/)?.[1];
  if (type === "utility") {
    const sub = cmd.match(/--utility-sub-type=([\w.]+)/)?.[1] ?? "?";
    if (sub.startsWith("network")) return "network";
    const ep = entrypoint(p.pid);
    if (!ep) return "node-utility";
    return { "vs/platform/terminal/node/ptyHostMain": "ptyHost", "vs/platform/files/node/watcher/watcherMain": "fileWatcher", "vs/workbench/api/node/extensionHostProcess": "extensionHost", "vs/code/electron-utility/sharedProcess/sharedProcessMain": "sharedProcess", "vs/platform/agentHost/node/agentHostMain": "agentHost" }[ep] ?? ep.split("/").pop();
  }
  if (type) return type;
  if (/\.app\/Contents\/MacOS\/Code( |$)/.test(cmd) && !/Code Helper/.test(cmd)) return "main";
  // Processes started by a utility process: label them under their parent.
  const parent = byPid.get(p.ppid);
  return parent ? `${parent}:child` : `child:${cmd.split(" ")[0].split("/").pop()}`;
}

function footprints(pids) {
  const f = join(OUT, "fp.json");
  try { execFileSync("footprint", ["-j", f, ...pids.flatMap((p) => ["-p", String(p)])], { stdio: "ignore" }); } catch {}
  const d = JSON.parse(readFileSync(f, "utf8"));
  return new Map(d.processes.map((p) => [p.pid, p.footprint]));
}

async function runOnce(app, scenario, ud, measured) {
  rmSync(marker, { force: true });
  const port = 9300 + Math.floor(Math.random() * 400);
  const args = [`--user-data-dir=${ud}`, `--extensions-dir=${ext}`, `--remote-debugging-port=${port}`, ...SAME_FLAGS];
  if (scenario === "work") args.push(ws, bigFile);
  const t0 = performance.now();
  const child = spawn(APPS[app], args, { stdio: "ignore" });
  const t = {};
  let heap = null;
  try {
    const c = await within(connect(port, (p) => /workbench\.html/.test(p.url)), 20000, "connect");
    const ev = (x) => within(c.eval(x), 3000, "eval");
    const deadline = t0 + 45000;
    const READY = `(() => { const e = document.querySelector('.monaco-workbench .part.editor'), s = document.querySelector('.monaco-workbench .part.statusbar'); return !!(e && s && e.getBoundingClientRect().height > 0 && s.getBoundingClientRect().height > 0); })()`;
    const HIGHLIGHTED = `new Set([...document.querySelectorAll('.part.editor .view-line span[class^=mtk]')].map(e => e.className)).size > 3`;
    while (performance.now() < deadline) {
      const now = performance.now() - t0;
      try {
        if (t.ready == null && (await ev(READY))) t.ready = now;
        if (scenario === "work" && t.highlighted == null && (await ev(HIGHLIGHTED))) t.highlighted = now;
        if (scenario === "work" && t.ready != null && t.termClicked == null && (await ev(OPEN_TERMINAL))) t.termClicked = now;
      } catch {}
      if (scenario === "work" && t.pty == null && existsSync(marker)) t.pty = now;
      if (t.ready != null && (scenario !== "work" || (t.highlighted != null && t.pty != null))) break;
      await sleep(10);
    }
    const sampleAt = Math.max(SAMPLE_AT, (t.pty ?? 0) + 3000);
    await sleep(Math.max(0, sampleAt - (performance.now() - t0)));
    try {
      // Renderer JS heap (performance.memory; Chromium rounds it, fine at MB scale).
      heap = (await within(ev(`performance.memory.usedJSHeapSize`), 3000, "heap")) / 1048576;
    } catch {}
    // What the window looked like when memory was sampled (last measured run of each copy and scenario).
    if (measured) await within(c.screenshot(join(OUT, `shot-${app}-${scenario}.png`)), 5000, "screenshot").catch(() => {});
    c.close();
  } catch (e) { console.error(app, scenario, e.message); }
  await sleep(Math.max(0, Math.max(SAMPLE_AT, (t.pty ?? 0) + 3000) - (performance.now() - t0)));
  const procs = tree(child.pid);
  const fp = footprints(procs.map((p) => p.pid));
  const byPid = new Map();
  for (const p of procs) byPid.set(p.pid, role(p, byPid));
  // second pass so children whose parent came later in the list get labelled
  for (const p of procs) byPid.set(p.pid, role(p, byPid));
  const rows = procs.map((p) => ({ pid: p.pid, ppid: p.ppid, role: byPid.get(p.pid), mb: (fp.get(p.pid) ?? 0) / 1048576, cmd: p.cmd.slice(0, 300) }));

  const exited = new Promise((r) => child.once("exit", r));
  try { process.kill(child.pid, "SIGTERM"); } catch {}
  await Promise.race([exited, sleep(5000)]);
  for (const p of procs) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  await sleep(1500);
  return { app, scenario, ...t, heapMB: heap, total: rows.reduce((s, r) => s + r.mb, 0), procs: rows };
}

const results = [];
const file = join(OUT, `results-${SCENARIOS.join("+")}.json`);
for (const scenario of SCENARIOS) {
  const uds = { A: profile("A", scenario), B: profile("B", scenario) };
  for (const app of ["A", "B"]) await runOnce(app, scenario, uds[app], false); // first launch on a fresh profile
  for (let run = 1; run <= RUNS; run++) {
    for (const app of run % 2 ? ["A", "B"] : ["B", "A"]) {
      // Launching the other copy evicts this one's files from the page cache (each clone is its own
      // file to macOS), which costs ~350 ms on the next launch. Launch the same copy once, unmeasured,
      // right before every measured launch, so A and B are always measured equally warm.
      await runOnce(app, scenario, uds[app], false);
      const r = await runOnce(app, scenario, uds[app], true);
      r.run = run;
      results.push(r);
      const by = {};
      for (const p of r.procs) by[p.role] = (by[p.role] ?? 0) + p.mb;
      console.log(`${scenario} ${app} #${run}: ready ${r.ready?.toFixed(0)}${r.highlighted != null ? ` highlighted ${r.highlighted.toFixed(0)}` : ""}${r.pty != null ? ` pty ${r.pty.toFixed(0)}` : ""} ms, heap ${r.heapMB?.toFixed(1)} MB, total ${r.total.toFixed(0)} MB |`,
        Object.entries(by).sort().map(([k, v]) => `${k}=${v.toFixed(0)}`).join(" "));
      writeFileSync(file, JSON.stringify(results, null, 2));
    }
  }
}
console.log(`wrote ${file}`);
