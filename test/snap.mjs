// Launches the built app with a debug port, waits for the workbench, prints console errors
// and writes a screenshot.   node test/snap.mjs <port> <out.png> [js-to-run-before-shot]
import { spawn } from "node:child_process";
import { connect } from "./cdp.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [port = "9341", outPng = ".tmp/shot.png", pre = ""] = process.argv.slice(2);
const electron = new URL("../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", import.meta.url).pathname;
const ud = mkdtempSync(join(tmpdir(), "vscodelil-ud-"));
// VSCODELIL_APP: a packaged .app to run instead of the dev build.
const packaged = process.env.VSCODELIL_APP ? join(process.env.VSCODELIL_APP, "Contents/MacOS/Electron") : null;
const appArg = process.env.VSCODELIL_OUT ? [join(process.env.VSCODELIL_OUT, "main.js")] : packaged ? [] : ["."];
// A leftover instance on the port would answer instead of the fresh build.
const busy = await fetch(`http://127.0.0.1:${port}/json/version`).then(() => true, () => false);
if (busy) {
  console.error(`port ${port} already has a debug target; stop it first (lsof -nP -iTCP:${port} -sTCP:LISTEN)`);
  process.exit(2);
}
const child = spawn(packaged ?? electron, [...appArg, `--remote-debugging-port=${port}`, `--user-data-dir=${ud}`], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { ...process.env, VSCODELIL_FOLDER: process.env.VSCODELIL_FOLDER ?? join(process.env.HOME, "vscodelil/.tmp/ref/ws"), VSCODELIL_WINDOW_SIZE: "1440x900" },
  stdio: ["ignore", "pipe", "pipe"],
});
// Never leave the app running when the probe throws.
process.on("exit", () => { if (process.env.KEEP !== "1") child.kill(); });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130));
process.on("uncaughtException", (e) => { console.error(e); process.exit(1); });
process.on("unhandledRejection", (e) => { console.error(e); process.exit(1); });
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));
const c = await connect(Number(port));
const errors = [];
c.on((m) => {
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
});
await c.send("Runtime.enable");
let ready = false;
for (let i = 0; i < 100 && !ready; i++) {
  ready = await c.eval("document.body && document.body.dataset.ready === 'true'");
  if (!ready) await new Promise((r) => setTimeout(r, 100));
}
if (pre) await c.eval(pre);
await new Promise((r) => setTimeout(r, 600));
await c.screenshot(outPng);
console.log(JSON.stringify({ ready, errors: errors.slice(0, 20), pageErr: await c.eval("window.__lastError ?? null") }, null, 1));
if (!ready) console.log(log.slice(-3000));
if (process.env.KEEP !== "1") child.kill();
process.exit(0);
