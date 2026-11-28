// Automated Chromium E2E test for the Browser-Served Web Workbench (out/web/)
// AND bidirectional JavaScript ESM <-> LilScript cross-existence (interop-demo.html).
// Runs a pure browser Chromium window (nodeIntegration: false, contextIsolation: true,
// sandbox: true, ZERO preload script) over HTTP served by scripts/serve-web.mjs.
//
// Usage:
//   node test/web-e2e.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startWebServer } from "../scripts/serve-web.mjs";
import { connect } from "./cdp.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const webDir = join(root, "out/web");
const electronBin = join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const cdpPort = Number(process.env.VSCODELIL_WEB_E2E_PORT ?? "9377");

if (!existsSync(join(webDir, "workbench.web.js"))) {
  console.error("out/web/workbench.web.js not found. Run `node scripts/build-web.mjs` first.");
  process.exit(2);
}

const busy = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then(() => true, () => false);
if (busy) {
  console.error(`CDP port ${cdpPort} is already busy`);
  process.exit(2);
}

const server = await startWebServer({ dir: webDir, port: 0, host: "127.0.0.1" });
const scratch = mkdtempSync(join(tmpdir(), "vscodelil-web-e2e-"));
const ud = join(scratch, "ud");
const harnessPath = join(scratch, "browser-harness.cjs");

// Pure browser shell: zero nodeIntegration, zero preload, sandboxed web renderer.
writeFileSync(
  harnessPath,
  `const { app, BrowserWindow } = require("electron");
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  });
  win.loadURL(${JSON.stringify(`${server.url}/index.html`)});
});
app.on("window-all-closed", () => app.quit());
`,
  "utf8",
);

console.log(`Serving out/web/ at ${server.url}`);
console.log(`Launching pure-browser Chromium harness on CDP port ${cdpPort}...`);

const child = spawn(electronBin, [harnessPath, `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${ud}`], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});

let childLog = "";
child.stdout.on("data", (d) => (childLog += d));
child.stderr.on("data", (d) => (childLog += d));

const cleanup = async () => {
  try { child.kill("SIGTERM"); } catch {}
  try { await server.close(); } catch {}
  try { rmSync(scratch, { recursive: true, force: true }); } catch {}
};

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await cleanup();
    process.exit(130);
  });
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}: ${err?.stack ?? err}`);
  }
}

function attachNetworkAndErrorTracking(client) {
  const state = {
    errors: [],
    wireBytes: 0,
    rawBytes: 0,
    requests: 0,
    encodings: new Map(),
    resMap: new Map(),
  };
  client.on((m) => {
    if (m.method === "Runtime.exceptionThrown") {
      state.errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
    }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      const msg = m.params.args.map((a) => a.value ?? a.description).join(" ");
      state.errors.push(msg);
    }
    if (m.method === "Network.responseReceived") {
      const { requestId, response } = m.params;
      const enc = (response.headers?.["content-encoding"] ?? response.headers?.["Content-Encoding"] ?? "identity").toLowerCase();
      state.resMap.set(requestId, { url: response.url, enc });
    }
    if (m.method === "Network.dataReceived") {
      state.rawBytes += m.params.dataLength ?? 0;
    }
    if (m.method === "Network.loadingFinished") {
      const { requestId, encodedDataLength } = m.params;
      state.wireBytes += encodedDataLength ?? 0;
      state.requests += 1;
      const info = state.resMap.get(requestId);
      if (info) {
        state.encodings.set(info.enc, (state.encodings.get(info.enc) ?? 0) + 1);
      }
    }
  });
  return state;
}

try {
  const c = await connect(cdpPort, (p) => p.url.startsWith(server.url));
  const net = attachNetworkAndErrorTracking(c);
  await c.send("Network.enable");
  await c.send("Performance.enable");

  // Reload once with Network.enable active so we capture 100% of HTTP wire bytes from cold load.
  await c.send("Page.reload", { ignoreCache: true });
  await c.waitFor("document.body && document.body.dataset.ready === 'true'", 15000);
  await new Promise((r) => setTimeout(r, 400));

  await test("01. [index.html] Pure browser sandbox + workbench layout + Explorer VFS", async () => {
    const info = await c.eval(`(() => {
      const noNode = (typeof require === "undefined") && (typeof process === "undefined");
      const hasWebHost = !!window.vscodeHost && window.vscodeHost.platform === "web";
      const ids = ["workbench.parts.titlebar", "workbench.parts.activitybar", "workbench.parts.sidebar", "workbench.parts.editor", "workbench.parts.statusbar"];
      const rects = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        rects[id] = el ? el.getBoundingClientRect().toJSON() : null;
      }
      const rows = [...document.querySelectorAll(".explorer-folders-view .monaco-list-row")].map(e => e.textContent.trim());
      return { noNode, hasWebHost, rects, rows };
    })()`);
    assert.equal(info.noNode, true, "pure browser context has no Node require/process");
    assert.equal(info.hasWebHost, true, "browser webHost installed cleanly without Electron preload");
    assert.ok(info.rects["workbench.parts.titlebar"].height > 30, "titlebar visible");
    assert.ok(info.rects["workbench.parts.activitybar"].width >= 36, "activitybar visible");
    assert.ok(info.rects["workbench.parts.sidebar"].width >= 170, "sidebar visible");
    assert.ok(info.rects["workbench.parts.editor"].width >= 400, "editor visible");
    assert.ok(info.rects["workbench.parts.statusbar"].height >= 22, "statusbar visible");
    assert.ok(info.rows.some((r) => r.includes("README.md")), `explorer lists README.md (got: ${info.rows.join(", ")})`);
    assert.ok(info.rows.some((r) => r.includes("package.json")), `explorer lists package.json`);
  });

  await test("02. [index.html] Click file in Explorer opens it in Monaco editor", async () => {
    await c.eval(`(() => {
      const rows = [...document.querySelectorAll(".explorer-folders-view .monaco-list-row")];
      const target = rows.find(r => r.textContent.includes("README.md"));
      if (!target) throw new Error("README.md row not found");
      target.click();
    })()`);
    await c.waitFor(`document.querySelector(".tabs-container .tab.active")?.textContent?.includes("README.md")`, 6000);
    await new Promise((r) => setTimeout(r, 250));
    const editorInfo = await c.eval(`(() => {
      const tab = document.querySelector(".tabs-container .tab.active")?.textContent ?? "";
      const text = document.querySelector(".part.editor .view-lines, .part.editor .monaco-editor")?.textContent ?? "";
      return { tab, text };
    })()`);
    assert.ok(editorInfo.tab.includes("README.md"), "README.md tab is active");
    assert.ok(editorInfo.text.includes("LilScript") || editorInfo.text.includes("Web Workbench"), "editor displays virtual file contents");
  });

  await test("03. [index.html] In-browser Search finds matches across virtual workspace", async () => {
    await c.eval(`vscodelilCommand("workbench.view.search", null)`);
    await c.waitFor(`!!document.querySelector(".search-view .search-container textarea, .search-view .search-container input")`, 5000);
    await c.eval(`(() => {
      const inp = document.querySelector(".search-view .search-container textarea, .search-view .search-container input");
      inp.focus();
      inp.value = "export function greet";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await c.waitFor(`[...document.querySelectorAll(".search-view .results .monaco-list-row")].some(e => e.textContent.includes("app.ts"))`, 6000);
  });

  await test("04. [index.html] Quick Open + In-browser MiniShell Terminal over VFS", async () => {
    await c.eval(`vscodelilCommand("workbench.action.quickOpen", ".")`);
    await c.waitFor(`document.querySelectorAll(".quick-input-list .monaco-list-row").length >= 3`, 6000);
    const qf = await c.eval(`[...document.querySelectorAll(".quick-input-list .monaco-list-row")].map(e => e.textContent)`);
    assert.ok(qf.some((t) => t.includes("app.ts")), "quick open lists src/app.ts from VFS");
    await c.key("Escape");

    await c.eval(`(() => { window.__webTermOut = ""; vscodeHost.on("terminal.data", (m) => { if (m && m.data) window.__webTermOut += m.data; }); })()`);
    await c.eval(`vscodelilCommand("workbench.action.terminal.toggleTerminal", null)`);
    await c.waitFor(`!!document.querySelector("#terminal canvas.xterm-canvas")`, 8000);
    await c.waitFor(`(window.__webTermOut || "").includes("/workspace $")`, 6000);
    await c.eval(`vscodeHost.send("terminal.write", { id: 1, data: "ls\\r" })`);
    await c.waitFor(`(window.__webTermOut || "").includes("README.md")`, 6000);
  });

  await test("05. [index.html] HTTP wire bytes, browser JS heap & zero console errors", async () => {
    const perf = await c.send("Performance.getMetrics");
    const metric = (name) => perf.metrics.find((m) => m.name === name)?.value ?? 0;
    const heapUsedMb = (metric("JSHeapUsedSize") / 1048576).toFixed(2);
    const heapTotalMb = (metric("JSHeapTotalSize") / 1048576).toFixed(2);
    const wireKiB = (net.wireBytes / 1024).toFixed(1);
    const rawKiB = (net.rawBytes / 1024).toFixed(1);
    const encSummary = [...net.encodings.entries()].map(([k, v]) => `${k}:${v}`).join(", ");
    console.log(`        HTTP wire: ${wireKiB} KiB (uncompressed: ${rawKiB} KiB across ${net.requests} reqs; encodings: ${encSummary})`);
    console.log(`        Browser JS Heap: ${heapUsedMb} MiB used / ${heapTotalMb} MiB total`);
    assert.ok(net.wireBytes > 10000, "measured non-zero HTTP wire bytes");
    assert.ok(metric("JSHeapUsedSize") > 0, "measured Chromium JS heap usage");
    assert.deepEqual(net.errors, [], `zero console/runtime errors on index.html (got: ${net.errors.join("; ")})`);
  });

  // ---- Part B: Bidirectional JS ESM <-> LilScript Interop Demo ----------------------------

  net.errors.length = 0;
  await c.send("Page.navigate", { url: `${server.url}/interop-demo.html` });
  await c.waitFor("document.body && document.body.dataset.interopReady === 'true'", 15000);
  await new Promise((r) => setTimeout(r, 400));

  await test("06. [interop-demo.html] Plain JS ESM + LilScript ESM mount with custom VFS files", async () => {
    const info = await c.eval(`(() => {
      const r = window.__interopResult;
      const rows = [...document.querySelectorAll(".explorer-folders-view .monaco-list-row")].map(e => e.textContent.trim());
      const activeTab = document.querySelector(".tabs-container .tab.active")?.textContent ?? "";
      const statusText = document.getElementById("workbench.parts.statusbar")?.textContent ?? "";
      return { r, rows, activeTab, statusText };
    })()`);
    assert.equal(info.r.ready, true, "interop demo ready");
    assert.equal(info.r.helperLoaded, true, "plain JS ESM interop-helper.mjs loaded");
    assert.ok(info.rows.some((x) => x.includes("README.md")), "custom JS VFS files shown in Explorer");
    assert.ok(info.activeTab.includes("demo.ts"), "initialFile demo.ts opened by mountWorkbench()");
    assert.ok(info.statusText.includes("JS Analyzer: Ready"), `JS extension status bar item rendered (got: ${info.statusText})`);
  });

  await test("07. [interop-demo.html] JS extension command appears in LilScript Command Palette", async () => {
    await c.eval(`vscodelilCommand("workbench.action.showCommands", null)`);
    await c.waitFor(`!!document.querySelector(".quick-input-box input")`, 5000);
    await c.eval(`(() => {
      const inp = document.querySelector(".quick-input-box input");
      inp.value = ">Analyze Workspace File";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await c.waitFor(`[...document.querySelectorAll(".quick-input-list .monaco-list-row")].some(e => e.textContent.includes("Analyze Workspace File"))`, 5000);
    await c.key("Escape");
    await new Promise((r) => setTimeout(r, 150));
  });

  await test("08. [interop-demo.html] Execute JS command via LilScript -> updates Status Bar, Problems & Webview", async () => {
    await c.eval(`vscodelilCommand("interop.analyzeActiveFile", "/workspace/src/demo.ts")`);
    await c.waitFor(`window.__interopResult.commandExecuted === true && window.__interopResult.webviewOpened === true`, 6000);

    // Open Problems panel to verify LilScript rendered the diagnostics pushed from JS.
    await c.eval(`vscodelilCommand("workbench.panel.markers", null)`);
    await c.waitFor(`document.querySelectorAll(".markers-panel .monaco-list-row").length >= 2`, 6000);
    await new Promise((r) => setTimeout(r, 200));

    const check = await c.eval(`(async () => {
      const r = window.__interopResult;
      const statusText = document.getElementById("workbench.parts.statusbar")?.textContent ?? "";
      const problemsStatus = document.getElementById("status.problems")?.textContent ?? "";
      const problemRows = [...document.querySelectorAll(".markers-panel .monaco-list-row")].map(e => e.textContent.trim());
      const activeTabs = [...document.querySelectorAll(".tabs-container .tab.active")].map(e => e.textContent.trim());
      const webviewText = document.querySelector(".vscodelil-webview-panel")?.textContent ?? "";
      const installedExts = await vscodeHost.invoke("extensions.installed", null);
      window.__workbenchHandle.setFile("/workspace/src/created-from-js.ts", "export const jsCreated = true;\\n");
      const jsRoundTrip = window.__workbenchHandle.getFile("/workspace/src/created-from-js.ts");
      const listed = window.__workbenchHandle.listFiles();
      return { r, statusText, problemsStatus, problemRows, activeTabs, webviewText, installedExts, jsRoundTrip, listed };
    })()`);

    assert.equal(check.r.commandExecuted, true, "LilScript executed JS extension command");
    assert.equal(check.r.diagnosticCount, 3, `JS analyzer produced 3 findings (got ${check.r.diagnosticCount})`);
    assert.ok(check.statusText.includes("JS Lint: 1E 1W"), `LilScript status bar updated by JS handler (got: ${check.statusText})`);
    assert.ok(check.problemsStatus.includes("1") && check.problemsStatus.includes("1"), `Problems status bar shows 1 error & 1 warning (got: ${check.problemsStatus})`);
    assert.ok(check.problemRows.some((row) => row.includes("Avoid 'var'")), `Problems panel shows JS diagnostic row (got: ${check.problemRows.join(" | ")})`);
    assert.ok(check.activeTabs.some((t) => t.includes("JS Analyzer Report")), `Webview tab is active in LilScript editor area (got: ${check.activeTabs.join(" | ")})`);
    assert.ok(check.webviewText.includes("interop-helper.mjs"), "Webview panel rendered HTML produced by plain JS interop-helper.mjs");
    assert.ok(check.installedExts.some((e) => e.id === "interop.js-analyzer"), "JS extension registered in webHost extensions.installed");
    assert.ok(check.jsRoundTrip.includes("jsCreated = true"), "WorkbenchHandle setFile/getFile round-trip works");
    assert.ok(check.listed.includes("/workspace/src/created-from-js.ts"), "WorkbenchHandle listFiles reflects newly added VFS file");
    assert.deepEqual(net.errors, [], `zero console/runtime errors on interop-demo.html (got: ${net.errors.join("; ")})`);
  });

  c.close();
} finally {
  await cleanup();
}

console.log(`\nWeb E2E summary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  if (childLog) console.error(childLog.slice(-2000));
  process.exit(1);
}
process.exit(0);
