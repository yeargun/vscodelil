// Where does the boot and memory gap between VS Code and Code - LilScript come from?
//
// Both apps are launched the same way: an empty extensions folder (only what ships in the app
// loads), a fresh profile on run 1 and the same profile on later runs (warm V8 code cache), no
// folder opened. "Ready" is the same for both: wall clock from spawn until the workbench has a
// laid-out editor part and status bar, polled over CDP. At 12 s every process in the app's tree
// is sampled with `footprint` (physical footprint, what Activity Monitor shows as Memory).
// VS Code also writes its own startup phase durations (--prof-duration-markers) and quits itself.
//
//   node scripts/bench-gap.mjs [runs=4] [out=.tmp/gap]
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect } from "../test/cdp.mjs";

const RUNS = Number(process.argv[2] ?? 4);
const OUT = resolve(process.argv[3] ?? ".tmp/gap");
mkdirSync(OUT, { recursive: true });

const APPS = {
  vscode: { bin: "/Applications/Visual Studio Code.app/Contents/MacOS/Code", cli: "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" },
  lil: { bin: resolve("dist/Code - LilScript.app/Contents/MacOS/Electron") },
};
const MODES = { default: [], noext: ["--disable-extensions"] };

const MARKERS = [
  "ellapsed",
  "code/timeOrigin-code/didStartMain",
  "code/didStartMain-code/mainAppReady",
  "code/mainAppReady-code/willOpenNewWindow",
  "code/willOpenNewWindow-code/willLoadWorkbenchMain",
  "code/willLoadWorkbenchMain-code/didLoadWorkbenchMain",
  "code/didStartRenderer-code/didStartWorkbench",
  "code/willInitStorage-code/didInitStorage",
  "code/willInitWorkspaceService-code/didInitWorkspaceService",
  "code/willConnectSharedProcess-code/didConnectSharedProcess",
  "code/willCreateWorkbenchContributions/1-code/didCreateWorkbenchContributions/2",
  "code/willRestoreEditors-code/didRestoreEditors",
  "code/willRestoreViewlet-code/didRestoreViewlet",
  "code/willRestorePanel-code/didRestorePanel",
  "code/willStartWorkbench-code/didStartWorkbench",
  "code/willLoadExtensions-code/didLoadExtensions",
];

const READY = `(() => {
  const ed = document.querySelector('.monaco-workbench .part.editor');
  const sb = document.querySelector('.monaco-workbench .part.statusbar');
  return !!(ed && sb && ed.getBoundingClientRect().height > 0 && sb.getBoundingClientRect().height > 0);
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tree(rootPid) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 256 << 20 })
    .split("\n").filter(Boolean)
    .map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); return { pid: +m[1], ppid: +m[2], cmd: m[3] }; });
  const out = [];
  const walk = (pid) => { for (const r of rows) if (r.ppid === pid) { out.push(r); walk(r.pid); } };
  const root = rows.find((r) => r.pid === rootPid);
  if (root) out.push(root);
  walk(rootPid);
  return out;
}

function role(cmd) {
  if (!/--type=/.test(cmd) && !/MacOS\/(Code|Electron)( |$)/.test(cmd) && !/crashpad/i.test(cmd)) return `child:${cmd.split(" ")[0].split("/").pop()}`;
  const type = cmd.match(/--type=([\w-]+)/)?.[1];
  if (!type) return /crashpad/i.test(cmd) ? "crashpad" : "main";
  if (type === "utility") {
    const sub = cmd.match(/--utility-sub-type=([\w.]+)/)?.[1] ?? "?";
    if (sub.startsWith("network")) return "network";
    if (sub.startsWith("node.mojom")) return "node-utility";
    return `utility:${sub}`;
  }
  return type;
}

function footprints(pids) {
  const f = join(OUT, "fp.json");
  try {
    execFileSync("footprint", ["-j", f, ...pids.flatMap((p) => ["-p", String(p)])], { stdio: "ignore" });
  } catch {}
  const d = JSON.parse(readFileSync(f, "utf8"));
  return new Map(d.processes.map((p) => [p.pid, p.footprint]));
}

async function runOnce(appKey, modeKey, run) {
  const app = APPS[appKey];
  const ud = join(OUT, `ud-${appKey}-${modeKey}`);
  const ext = join(OUT, "ext-empty");
  if (run === 1) rmSync(ud, { recursive: true, force: true });
  mkdirSync(ext, { recursive: true });
  const port = 9400 + Math.floor(Math.random() * 400);
  const markersFile = join(OUT, `markers-${appKey}-${modeKey}-${run}.tsv`);
  rmSync(markersFile, { force: true });
  const args = [`--user-data-dir=${ud}`, `--extensions-dir=${ext}`, `--remote-debugging-port=${port}`, ...MODES[modeKey]];
  if (appKey === "vscode") args.push("--skip-release-notes", ...MARKERS.flatMap((m) => ["--prof-duration-markers", m]), "--prof-duration-markers-file", markersFile);

  const t0 = performance.now();
  const child = spawn(app.bin, args, { stdio: "ignore", detached: false });
  let readyMs = null;
  try {
    const c = await connect(port, (p) => !/devtools/.test(p.url));
    while (performance.now() - t0 < 30000) {
      try { if (await c.eval(READY)) { readyMs = performance.now() - t0; break; } } catch {}
      await sleep(10);
    }
    c.close();
  } catch (e) { console.error(appKey, modeKey, run, e.message); }

  await sleep(Math.max(0, 12000 - (performance.now() - t0)));
  const procs = tree(child.pid);
  const fp = footprints(procs.map((p) => p.pid));
  const rows = procs.map((p) => ({ pid: p.pid, role: role(p.cmd), mb: (fp.get(p.pid) ?? 0) / 1048576, ppid: p.ppid, cmd: p.cmd }));
  let status = null;
  if (appKey === "vscode" && run === 2) {
    try { status = execFileSync(app.cli, ["--status", "--user-data-dir", ud], { encoding: "utf8", timeout: 15000 }); } catch (e) { status = String(e.stdout ?? e.message); }
  }

  // VS Code quits itself once it has written the markers; ours is killed.
  const exited = new Promise((r) => child.once("exit", r));
  if (appKey === "vscode") await Promise.race([exited, sleep(15000)]);
  if (child.exitCode === null) { try { process.kill(child.pid, "SIGTERM"); } catch {} await Promise.race([exited, sleep(5000)]); }
  for (const p of procs) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  await sleep(1500);

  let markers = null;
  if (existsSync(markersFile)) {
    const cells = readFileSync(markersFile, "utf8").trim().split("\t");
    markers = {};
    for (let i = 0; i + 1 < cells.length; i += 2) markers[cells[i]] = +cells[i + 1];
  }
  return { app: appKey, mode: modeKey, run, readyMs, total: rows.reduce((s, r) => s + r.mb, 0), procs: rows, markers, status };
}

const results = [];
for (const appKey of (process.env.APPS ?? "vscode,lil").split(",")) {
  for (const modeKey of Object.keys(MODES)) {
    for (let run = 1; run <= RUNS; run++) {
      const r = await runOnce(appKey, modeKey, run);
      results.push(r);
      const by = {};
      for (const p of r.procs) by[p.role] = (by[p.role] ?? 0) + p.mb;
      console.log(`${appKey.padEnd(6)} ${modeKey.padEnd(7)} run ${run}: ready ${r.readyMs?.toFixed(0)} ms, ${r.procs.length} procs, ${r.total.toFixed(0)} MB`,
        Object.entries(by).map(([k, v]) => `${k}=${v.toFixed(0)}`).join(" "),
        r.markers ? `| ellapsed ${r.markers.ellapsed}` : "");
      writeFileSync(join(OUT, `results-${process.env.APPS ?? "all"}.json`), JSON.stringify(results, null, 2));
    }
  }
}
