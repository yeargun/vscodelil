// Smoke test for the A/B copies of VS Code (scripts/ab-swap.mjs): open a folder and a TypeScript
// file (TextMate + Oniguruma, encoding detection), open a terminal and run a command (xterm,
// node-pty, @xterm/headless in the pty host), then report console errors, log errors and a screenshot.
//
//   node scripts/ab-smoke.mjs <A|B> [out=.tmp/ab/smoke]
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect } from "../test/cdp.mjs";

const which = process.argv[2] ?? "B";
const OUT = resolve(process.argv[3] ?? ".tmp/ab/smoke");
const bin = resolve(`.tmp/ab/VSCode-${which}.app/Contents/MacOS/Code`);
const ud = join(OUT, `ud-${which}`);
const ext = join(OUT, "ext-empty");
const ws = join(OUT, "workspace");
rmSync(ud, { recursive: true, force: true });
mkdirSync(join(ud, "User"), { recursive: true });
mkdirSync(ext, { recursive: true });
mkdirSync(ws, { recursive: true });
writeFileSync(join(ud, "User/settings.json"), JSON.stringify({ "security.workspace.trust.enabled": false, "workbench.startupEditor": "none", "update.mode": "none", "telemetry.telemetryLevel": "off", "task.allowAutomaticTasks": "on" }));
writeFileSync(join(ws, "sample.ts"), `// sample\nexport interface Point { x: number; y: number }\nexport function add(a: Point, b: Point): Point {\n  return { x: a.x + b.x, y: a.y + b.y };\n}\nconst greeting = \`hello \${"world"}\`;\nconsole.log(add({ x: 1, y: 2 }, { x: 3, y: 4 }), greeting);\n`);
writeFileSync(join(ws, "latin1.txt"), Buffer.from("caf\xe9 cr\xe8me br\xfbl\xe9e, na\xefve fa\xe7ade d\xe9j\xe0 vu\n".repeat(20), "latin1"));

mkdirSync(join(ws, ".vscode"), { recursive: true });
writeFileSync(join(ws, ".vscode/tasks.json"), JSON.stringify({ version: "2.0.0", tasks: [{ label: "lil-smoke", type: "shell", command: "echo LIL$((40+2)) && uname -s && sleep 30", runOptions: { runOn: "folderOpen" }, presentation: { reveal: "always", focus: false } }] }));
const port = 9800 + Math.floor(Math.random() * 100);
const child = spawn(bin, [`--user-data-dir=${ud}`, `--extensions-dir=${ext}`, `--remote-debugging-port=${port}`, "--skip-release-notes", "--skip-welcome", "--disable-workspace-trust", "--use-inmemory-secretstorage", "--use-mock-keychain", ws, join(ws, "sample.ts")], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const report = {};
try {
  const c = await connect(port, (p) => !/devtools/.test(p.url));
  const scripts = new Set();
  await c.send("Debugger.enable");
  c.on((m) => {
    if (m.method === "Debugger.scriptParsed" && /node_modules/.test(m.params.url)) scripts.add(m.params.url.replace(/^.*node_modules(\.asar)?\//, ""));
    if (m.method === "Runtime.exceptionThrown") errors.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`.slice(0, 400));
    if (m.method === "Runtime.consoleAPICalled" && (m.params.type === "error" || m.params.type === "warning")) errors.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 400));
  });
  await c.waitFor(`!!document.querySelector('.monaco-workbench .part.editor .view-line')`, 30000);
  // TextMate: tokenized lines carry more than one token class.
  await c.waitFor(`new Set([...document.querySelectorAll('.part.editor .view-line span[class^=mtk]')].map(e => e.className)).size > 3`, 15000).catch(() => {});
  report.tokenClasses = await c.eval(`[...new Set([...document.querySelectorAll('.part.editor .view-line span[class^=mtk]')].map(e => e.className))].join(' ')`);
  // Every rendered line, in screen order (the DOM order of .view-line nodes is not line order), as "class:text" tokens.
  report.tokens = await c.eval(`[...document.querySelectorAll('.part.editor .view-line')].sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top)).map(l => [...l.querySelectorAll('span[class^=mtk]')].map(s => s.className + ':' + s.textContent).join(' | '))`);
  report.firstLine = await c.eval(`document.querySelector('.part.editor .view-line')?.innerHTML.slice(0, 300)`);
  await c.screenshot(join(OUT, `${which}-editor.png`));

  // First-run sign-in modal: "Continue without Signing In".
  await c.waitFor(`[...document.querySelectorAll('a,button,.monaco-button')].some(b => /Continue without Signing In/i.test(b.textContent))`, 8000).catch(() => {});
  await c.eval(`[...document.querySelectorAll('a,button,.monaco-button')].find(b => /Continue without Signing In/i.test(b.textContent))?.click()`);
  await sleep(800);
  await c.waitFor(`!!document.querySelector('.terminal-wrapper .xterm, .terminal-wrapper canvas')`, 15000).catch((e) => errors.push(`terminal: ${e.message}`));
  await sleep(2500);
  await sleep(1500);
  report.terminalDom = await c.eval(`(() => { const w = document.querySelector('.terminal-wrapper'); return w ? { canvases: w.querySelectorAll('canvas').length, rows: w.querySelector('.xterm-rows')?.innerText.slice(0, 400) ?? null, cls: w.querySelector('.xterm')?.className ?? null } : null })()`);
  await c.screenshot(join(OUT, `${which}-terminal.png`));
  report.loaded = [...scripts];
  c.close();
} catch (e) {
  errors.push(`smoke: ${e.message}`);
}
await sleep(500);
try { process.kill(child.pid, "SIGTERM"); } catch {}
await sleep(3000);

const logs = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith(".log")) for (const l of readFileSync(p, "utf8").split("\n")) if (/\[(error|warning)\]/i.test(l)) logs.push(`${p.slice(ud.length + 1)}: ${l.slice(0, 300)}`); } };
try { walk(join(ud, "logs")); } catch {}
console.log(JSON.stringify({ which, ...report, errors, logs }, null, 2));
