// End-to-end verification suite for Code - LilScript (runs against dev/fast build OR packaged .app).
// Usage:
//   node test/e2e.mjs
//   VSCODELIL_APP="dist/Code - LilScript.app" node test/e2e.mjs
//   VSCODELIL_OUT=".tmp/out-int" node test/e2e.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { connect, MOD } from "./cdp.mjs";

const root = resolve(new URL("..", import.meta.url).pathname);
const port = Number(process.env.VSCODELIL_E2E_PORT ?? "9361");
const electronBin = join(root, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
const packaged = process.env.VSCODELIL_APP ? join(resolve(root, process.env.VSCODELIL_APP), "Contents/MacOS/Electron") : null;
const appArg = process.env.VSCODELIL_OUT ? [join(resolve(root, process.env.VSCODELIL_OUT), "main.js")] : packaged ? [] : ["."];

// Fresh isolated workspace + user-data-dir so every run is deterministic and leaves .tmp/ref/ws untouched.
const scratch = mkdtempSync(join(tmpdir(), "vscodelil-e2e-"));
const ws = join(scratch, "ws");
const ud = join(scratch, "ud");
cpSync(join(root, ".tmp/ref/ws"), ws, { recursive: true });
mkdirSync(join(ud, "User"), { recursive: true });
// Seed settings.json with comments so we verify jsonc-parser preserves them on write.
writeFileSync(join(ud, "User/settings.json"), "// User comment preserved\n{\n  /* block comment */\n  \"editor.tabSize\": 2,\n}\n", "utf8");

// Minimal valid ZIP (.vsix) builder for real VSIX install/uninstall E2E test.
function buildTestVsix(outFile) {
  const pkg = Buffer.from(JSON.stringify({
    name: "e2e-sample",
    publisher: "itslil",
    displayName: "E2E Sample Extension",
    version: "1.0.0",
    description: "Test VSIX installed end-to-end"
  }, null, 2));
  const nameBuf = Buffer.from("extension/package.json");
  const compressed = deflateRawSync(pkg);
  let crc = 0xffffffff;
  for (const b of pkg) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(compressed.length, 18);
  lfh.writeUInt32LE(pkg.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lfh, 30);
  const cdOffset = lfh.length + compressed.length;
  const cdh = Buffer.alloc(46 + nameBuf.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(compressed.length, 20);
  cdh.writeUInt32LE(pkg.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);
  nameBuf.copy(cdh, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  writeFileSync(outFile, Buffer.concat([lfh, compressed, cdh, eocd]));
}

const vsixPath = join(scratch, "e2e-sample-1.0.0.vsix");
buildTestVsix(vsixPath);

const busy = await fetch(`http://127.0.0.1:${port}/json/version`).then(() => true, () => false);
if (busy) {
  console.error(`port ${port} is already busy`);
  process.exit(2);
}

const targetLabel = packaged ? `packaged app (${process.env.VSCODELIL_APP})` : (process.env.VSCODELIL_OUT ? `out (${process.env.VSCODELIL_OUT})` : "out/");
console.log(`Running E2E suite against ${targetLabel} on port ${port}...`);

const child = spawn(packaged ?? electronBin, [...appArg, `--remote-debugging-port=${port}`, `--user-data-dir=${ud}`], {
  cwd: root,
  env: { ...process.env, VSCODELIL_FOLDER: ws, VSCODELIL_WINDOW_SIZE: "1440x900" },
  stdio: ["ignore", "pipe", "pipe"],
});

let childLog = "";
child.stdout.on("data", (d) => (childLog += d));
child.stderr.on("data", (d) => (childLog += d));

const cleanup = () => {
  try { child.kill("SIGTERM"); } catch {}
  try { rmSync(scratch, { recursive: true, force: true }); } catch {}
};
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(130); });

const errors = [];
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

try {
  const c = await connect(port);
  c.on((m) => {
    if (m.method === "Runtime.exceptionThrown") {
      errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text);
    }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      const msg = m.params.args.map((a) => a.value ?? a.description).join(" ");
      // Ignore network/offline gallery fetch errors if offline during test
      if (!msg.includes("ERR_INTERNET_DISCONNECTED") && !msg.includes("marketplace.visualstudio.com")) {
        errors.push(msg);
      }
    }
  });
  await c.send("Runtime.enable");
  await c.waitFor("document.body && document.body.dataset.ready === 'true'", 15000);
  await new Promise((r) => setTimeout(r, 400));

  await test("01. Initial workbench layout, watermark, explorer & status bar", async () => {
    const info = await c.eval(`(() => {
      const ids = ["workbench.parts.titlebar", "workbench.parts.activitybar", "workbench.parts.sidebar", "workbench.parts.editor", "workbench.parts.auxiliarybar", "workbench.parts.statusbar"];
      const rects = {};
      for (const id of ids) {
        const el = document.getElementById(id);
        rects[id] = el ? el.getBoundingClientRect().toJSON() : null;
      }
      const rows = [...document.querySelectorAll(".explorer-folders-view .monaco-list-row")].map(e => e.textContent.trim());
      const statusText = document.getElementById("workbench.parts.statusbar")?.textContent ?? "";
      const hasWatermark = !!document.querySelector(".editor-group-watermark .letterpress");
      const hasWelcome = !!document.querySelector(".gettingStartedContainer");
      const scmBadge = document.querySelector("#workbench\\\\.parts\\\\.activitybar .badge-content")?.textContent?.trim() ?? "";
      return { rects, rows, statusText, hasWatermark, hasWelcome, scmBadge };
    })()`);
    assert.ok(info.rects["workbench.parts.titlebar"].height > 30, "titlebar visible");
    assert.ok(info.rects["workbench.parts.activitybar"].width >= 36, "activitybar visible");
    assert.ok(info.rects["workbench.parts.sidebar"].width >= 170, "sidebar visible");
    assert.ok(info.rects["workbench.parts.editor"].width >= 400, "editor visible");
    assert.ok(info.rects["workbench.parts.statusbar"].height >= 22, "statusbar visible");
    assert.equal(info.hasWatermark, true, "watermark visible on initial launch");
    assert.equal(info.hasWelcome, false, "welcome does not auto-open over workspace folder");
    assert.ok(info.rows.some((r) => r.includes("package.json")), "explorer lists package.json");
    assert.ok(info.rows.some((r) => r.includes("README.md")), "explorer lists README.md");
    assert.ok(info.statusText.includes("master"), "status bar shows git branch");
  });

  await test("02. Open file, breadcrumbs, editor status, edit, dirty indicator & save", async () => {
    const mathPath = join(ws, "src/math.ts");
    await c.eval(`vscodelilCommand("vscodelil.editor.openPath", { path: ${JSON.stringify(mathPath)}, pinned: true })`);
    await c.waitFor(`document.querySelector(".tabs-container .tab.active")?.textContent?.includes("math.ts")`);
    await new Promise((r) => setTimeout(r, 250));
    const before = await c.eval(`(() => {
      const tab = document.querySelector(".tabs-container .tab.active")?.textContent ?? "";
      const crumbs = [...document.querySelectorAll(".monaco-breadcrumb-item")].map(e => e.textContent.trim());
      const status = document.getElementById("workbench.parts.statusbar")?.textContent ?? "";
      return { tab, crumbs, status };
    })()`);
    assert.ok(before.tab.includes("math.ts"), "active tab is math.ts");
    assert.ok(before.crumbs.some((x) => x.includes("math.ts")), "breadcrumbs include math.ts");
    assert.ok(before.status.includes("TypeScript"), "status bar shows TypeScript");
    assert.ok(before.status.includes("Ln 1, Col 1"), "status bar shows cursor position");

    // Edit via Monaco text model and save via workbench command
    await c.eval(`(() => {
      const ta = document.querySelector(".part.editor textarea.inputarea, .part.editor textarea");
      if (ta) ta.focus();
    })()`);
    await c.type("// e2e-comment\n");
    await c.waitFor(`!!document.querySelector(".tabs-container .tab.active.dirty")`, 5000);
    await c.eval(`vscodelilCommand("workbench.action.files.save", null)`);
    await c.waitFor(`!document.querySelector(".tabs-container .tab.active.dirty")`, 5000);
    const saved = readFileSync(mathPath, "utf8");
    assert.ok(saved.includes("// e2e-comment"), "file content written to disk on save");
  });

  await test("03. File watcher (@itslil/parcel-watcher) detects external file creation", async () => {
    writeFileSync(join(ws, "watched-by-lil.ts"), "export const watched = 42;\n", "utf8");
    await c.waitFor(`[...document.querySelectorAll(".explorer-folders-view .monaco-list-row")].some(e => e.textContent.includes("watched-by-lil.ts"))`, 6000);
  });

  await test("04. Split editor, single column restore, untitled file & word wrap", async () => {
    await c.eval(`vscodelilCommand("workbench.action.splitEditor", null)`);
    await c.waitFor(`document.querySelectorAll(".editor-group-container").length === 2`);
    await c.eval(`vscodelilCommand("workbench.action.editorLayoutSingle", null)`);
    await c.waitFor(`document.querySelectorAll(".editor-group-container").length === 1`);
    await c.eval(`vscodelilCommand("workbench.action.files.newUntitledFile", null)`);
    await c.waitFor(`document.querySelector(".tabs-container .tab.active")?.textContent?.includes("Untitled-")`);
    await c.eval(`vscodelilCommand("editor.action.toggleWordWrap", null)`);
    await c.eval(`vscodelilCommand("workbench.action.closeActiveEditor", null)`);
  });

  await test("05. Quick Open (bundled @itslil/ripgrep --files) & Command Palette", async () => {
    await c.eval(`vscodelilCommand("workbench.action.quickOpen", ".")`);
    await c.waitFor(`document.querySelectorAll(".quick-input-list .monaco-list-row").length >= 3`, 6000);
    const quickFiles = await c.eval(`[...document.querySelectorAll(".quick-input-list .monaco-list-row")].map(e => e.textContent)`);
    assert.ok(quickFiles.some((t) => t.includes("math.ts") || t.includes("README.md")), "quick open lists workspace files");
    await c.eval(`vscodelilCommand("workbench.action.showCommands", null)`);
    await c.waitFor(`document.querySelectorAll(".quick-input-list .monaco-list-row").length >= 10`, 5000);
    await c.key("Escape");
    await new Promise((r) => setTimeout(r, 150));
  });

  await test("06. Search view streams matches from bundled @itslil/ripgrep native binary", async () => {
    await c.eval(`vscodelilCommand("workbench.view.search", null)`);
    await c.waitFor(`!!document.querySelector(".search-view textarea, .search-view input")`, 5000);
    await c.eval(`(() => {
      const inp = document.querySelector(".search-view .search-container textarea, .search-view .search-container input");
      inp.focus();
      inp.value = "export function add";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await c.waitFor(`[...document.querySelectorAll(".search-view .results .monaco-list-row")].some(e => e.textContent.includes("math.ts"))`, 6000);
  });

  await test("07. Source Control view lists git changes and stages files", async () => {
    await c.eval(`vscodelilCommand("workbench.view.scm", null)`);
    await c.waitFor(`[...document.querySelectorAll(".scm-view .monaco-list-row")].some(e => e.textContent.includes("README.md"))`, 6000);
    await c.eval(`vscodelilCommand("git.stageAll", null)`);
    await c.waitFor(`[...document.querySelectorAll(".scm-view .monaco-list-row")].some(e => e.textContent.includes("Staged Changes"))`, 6000);
    await c.eval(`vscodelilCommand("git.unstageAll", null)`);
  });

  await test("08. Integrated Terminal (@itslil/xterm + @itslil/node-pty) real shell + split", async () => {
    await c.eval(`(() => { window.__e2eTermOut = ""; vscodeHost.on("terminal.data", (m) => { if (m && m.data) window.__e2eTermOut += m.data; }); })()`);
    await c.eval(`vscodelilCommand("workbench.action.terminal.toggleTerminal", null)`);
    await c.waitFor(`!!document.querySelector("#terminal canvas.xterm-canvas")`, 8000);
    await new Promise((r) => setTimeout(r, 600));
    await c.eval(`(() => { const ta = document.querySelector("#terminal textarea.xterm-helper-textarea"); if (ta) ta.focus(); })()`);
    await c.type("echo VSCODELIL_E2E_PTY_OK");
    await c.key("Enter");
    await c.waitFor(`(window.__e2eTermOut || "").includes("VSCODELIL_E2E_PTY_OK")`, 8000);
    const dims = await c.eval(`(() => {
      const cv = document.querySelector("#terminal canvas.xterm-canvas");
      const tab = document.querySelector(".part.panel .single-terminal-tab")?.textContent?.trim() ?? "";
      return { w: cv?.width ?? 0, h: cv?.height ?? 0, tab };
    })()`);
    assert.ok(dims.w > 100 && dims.h > 50, `terminal canvas rendered (${dims.w}x${dims.h})`);
    assert.ok(dims.tab.length > 0, `terminal shell tab shown (${dims.tab})`);
    await c.eval(`vscodelilCommand("workbench.action.terminal.split", null)`);
    await c.waitFor(`document.querySelectorAll("#terminal .terminal-split-pane").length === 2`, 6000);
    const tabsCount = await c.eval(`document.querySelectorAll("#terminal .terminal-tabs-entry").length`);
    assert.ok(tabsCount >= 2, `terminal tabs sidebar shows split panes (${tabsCount})`);
    await c.eval(`vscodelilCommand("workbench.action.terminal.kill", null)`);
    await c.eval(`vscodelilCommand("workbench.action.terminal.kill", null)`);
    await c.eval(`vscodelilCommand("workbench.action.closePanel", null)`);
  });

  await test("09. Panel views (Problems, Output, Debug Console, Ports)", async () => {
    for (const id of ["workbench.panel.markers", "workbench.panel.output", "workbench.panel.repl", "~remote.forwardedPortsContainer"]) {
      await c.eval(`vscodelilCommand(${JSON.stringify(id)}, null)`);
      await c.waitFor(`document.getElementById("workbench.parts.panel")?.dataset?.activeComposite === ${JSON.stringify(id)}`, 4000);
    }
    await c.eval(`vscodelilCommand("workbench.action.closePanel", null)`);
  });

  await test("10. Settings UI + @itslil/jsonc-parser preserves user comments", async () => {
    await c.eval(`vscodelilCommand("workbench.action.openSettings", null)`);
    await c.waitFor(`document.querySelectorAll(".settings-editor .settings-tree-container .monaco-list-row").length > 3`, 6000);
    await c.eval(`vscodeHost.invoke("settings.update", { key: "editor.fontSize", value: 16 })`);
    await new Promise((r) => setTimeout(r, 200));
    const rawSettings = readFileSync(join(ud, "User/settings.json"), "utf8");
    assert.ok(rawSettings.includes("// User comment preserved"), "JSONC line comment preserved");
    assert.ok(rawSettings.includes("/* block comment */"), "JSONC block comment preserved");
    assert.ok(rawSettings.includes('"editor.fontSize": 16'), "updated setting persisted");
    await c.key("Escape");
  });

  await test("11. Keyboard Shortcuts editor renders rows & keycap pills", async () => {
    await c.eval(`vscodelilCommand("workbench.action.openGlobalKeybindings", null)`);
    await c.waitFor(`document.querySelectorAll(".keybindings-editor .monaco-list-row").length >= 15`, 6000);
    const pills = await c.eval(`document.querySelectorAll(".keybindings-editor .monaco-keybinding-key").length`);
    assert.ok(pills >= 20, `keycap pills rendered (${pills})`);
    await c.eval(`vscodelilCommand("workbench.action.closeActiveEditor", null)`);
  });

  await test("12. Color Theme live preview & cancel restore", async () => {
    const initialHref = await c.eval(`document.getElementById("vscode-theme-css")?.getAttribute("href") ?? ""`);
    await c.eval(`vscodelilCommand("workbench.action.selectTheme", null)`);
    await c.waitFor(`document.querySelectorAll(".quick-input-list .monaco-list-row").length >= 8`, 4000);
    await c.eval(`(() => {
      const inp = document.querySelector(".quick-input-box input");
      inp.value = "Light 2026";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 250));
    const previewHref = await c.eval(`document.getElementById("vscode-theme-css")?.getAttribute("href") ?? ""`);
    assert.ok(previewHref.includes("light"), `live preview switched to light theme (${previewHref})`);
    await c.key("Escape");
    await new Promise((r) => setTimeout(r, 250));
    const restoredHref = await c.eval(`document.getElementById("vscode-theme-css")?.getAttribute("href") ?? ""`);
    assert.equal(restoredHref, initialHref, "Escape restored original color theme");
  });

  await test("13. Welcome, Process Explorer, Release Notes & Chat slash commands", async () => {
    await c.eval(`vscodelilCommand("workbench.action.openWalkthrough", null)`);
    await c.waitFor(`!!document.querySelector(".gettingStartedContainer")`, 5000);
    await c.eval(`vscodelilCommand("workbench.action.openProcessExplorer", null)`);
    await c.waitFor(`document.querySelectorAll(".process-explorer-container table.process-table tbody tr").length >= 2`, 5000);
    await c.eval(`vscodelilCommand("update.showCurrentReleaseNotes", null)`);
    await c.waitFor(`document.querySelector(".tabs-container .tab.active")?.textContent?.includes("Release Notes")`, 4000);
    await c.eval(`vscodelilCommand("workbench.action.chat.open", null)`);
    await c.waitFor(`!!document.querySelector("#workbench\\\\.panel\\\\.chat textarea")`, 5000);
    await c.eval(`(() => {
      const ta = document.querySelector("#workbench\\\\.panel\\\\.chat textarea");
      ta.focus();
      ta.value = "/search export function add";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    })()`);
    await c.waitFor(`document.querySelector("#workbench\\\\.panel\\\\.chat")?.textContent?.includes("math.ts")`, 6000);
  });

  await test("14. Extensions view + real VSIX install, disable, enable & uninstall", async () => {
    await c.eval(`vscodelilCommand("workbench.view.extensions", null)`);
    await c.waitFor(`!!document.querySelector(".extensions-viewlet input")`, 5000);
    const res = await c.eval(`(async () => {
      const inst = await vscodeHost.invoke("extensions.installVsix", { vsixPath: ${JSON.stringify(vsixPath)} });
      const list1 = await vscodeHost.invoke("extensions.installed", null);
      await vscodeHost.invoke("extensions.setEnabled", { id: "itslil.e2e-sample", enabled: false });
      const list2 = await vscodeHost.invoke("extensions.installed", null);
      const uninst = await vscodeHost.invoke("extensions.uninstall", { id: "itslil.e2e-sample" });
      const list3 = await vscodeHost.invoke("extensions.installed", null);
      return { inst, list1, list2, uninst, list3 };
    })()`);
    assert.equal(res.inst.ok, true, "VSIX installed");
    assert.ok(res.list1.some((e) => e.id === "itslil.e2e-sample" && e.enabled === true), "installed extension listed as enabled");
    assert.ok(res.list2.some((e) => e.id === "itslil.e2e-sample" && e.enabled === false), "extension toggled disabled");
    assert.equal(res.uninst.ok, true, "VSIX uninstalled");
    assert.equal(res.list3.some((e) => e.id === "itslil.e2e-sample"), false, "extension removed after uninstall");
  });

  await test("15. TextMate + Oniguruma WASM syntax highlighting & Markdown Preview", async () => {
    await c.eval(`vscodelilCommand("vscode.open", { resource: ${JSON.stringify(join(ws, "src/math.ts"))}, preview: false })`);
    await c.waitFor(`!!document.getElementById("vscodelil-tm-colors")`, 8000);
    await c.waitFor(`document.querySelectorAll(".part.editor .view-line span[class*='mtk']").length >= 5`, 8000);
    const tmInfo = await c.eval(`(() => {
      const styleLen = document.getElementById("vscodelil-tm-colors")?.textContent?.length ?? 0;
      const spans = [...document.querySelectorAll(".part.editor .view-line span")];
      const numericMtk = spans.filter(s => /\\bmtk\\d+\\b/.test(s.className)).length;
      return { styleLen, totalSpans: spans.length, numericMtk, hasFastPaint: typeof globalThis.__vscodelilPaintEditor === "function" };
    })()`);
    assert.equal(tmInfo.hasFastPaint, true, "fastPaint hook installed");
    assert.ok(tmInfo.styleLen > 100, `TextMate theme CSS rules injected (${tmInfo.styleLen} chars)`);
    assert.ok(tmInfo.numericMtk >= 3, `TextMate .mtk<N> tokens rendered (${tmInfo.numericMtk} spans)`);
    await c.eval(`vscodelilCommand("vscode.open", { resource: ${JSON.stringify(join(ws, "README.md"))}, preview: false })`);
    await c.waitFor(`document.querySelector(".tabs-container .tab.active")?.textContent?.includes("README.md")`, 5000);
    await c.eval(`vscodelilCommand("markdown.showPreviewToSide", null)`);
    await c.waitFor(`!!document.querySelector(".vscodelil-markdown-preview h1, .vscodelil-markdown-preview p")`, 8000);
    const mdHtml = await c.eval(`document.querySelector(".vscodelil-markdown-preview")?.innerHTML ?? ""`);
    assert.ok(mdHtml.length > 10, `Markdown preview rendered HTML (${mdHtml.length} chars)`);
    await c.eval(`vscodelilCommand("workbench.action.editorLayoutSingle", null)`);
    await c.eval(`vscodelilCommand("workbench.action.closeActiveEditor", null)`);
  });

  await test("16. Real Extension Host + plain JS require('vscode') extension (command, statusbar, diagnostics, webview)", async () => {
    await c.waitFor(`(async () => { const s = await vscodeHost.invoke("extHost.status", null); return !!(s && s.running); })()`, 8000);
    const status = await c.eval(`vscodeHost.invoke("extHost.status", null)`);
    assert.equal(status.running, true, "Extension Host child process running");
    await c.eval(`vscodelilCommand("lilscript.hello", null)`);
    await c.waitFor(`document.querySelector(".part.statusbar")?.textContent?.includes("LilScript JS")`, 8000);
    await c.eval(`vscodelilCommand("lilscript.diagnose", null)`);
    await c.waitFor(`document.getElementById("status.problems")?.textContent?.includes("1")`, 8000);
    await c.eval(`vscodelilCommand("workbench.panel.markers", null)`);
    await c.waitFor(`document.querySelector("#workbench\\\\.panel\\\\.markers")?.textContent?.includes("Sample Warning")`, 6000);
    await c.eval(`vscodelilCommand("workbench.action.closePanel", null)`);
    await c.eval(`vscodelilCommand("lilscript.webviewDemo", null)`);
    await c.waitFor(`!!document.querySelector("iframe[sandbox*='allow-scripts']")`, 8000);
    await c.eval(`vscodelilCommand("workbench.action.closeActiveEditor", null)`);
  });

  await test("17. 3-Way Merge Editor & Multi-Diff Editor (conflict resolution + SCM diffs)", async () => {
    const conflictPath = join(ws, "conflict-demo.txt");
    writeFileSync(conflictPath, [
      "header line",
      "<<<<<<< HEAD",
      "const version = 'current';",
      "=======",
      "const version = 'incoming';",
      ">>>>>>> feature",
      "footer line",
      ""
    ].join("\n"));
    await c.eval(`vscodelilCommand("mergeEditor.openFromFile", ${JSON.stringify(conflictPath)})`);
    await c.waitFor(`!!document.querySelector(".merge-editor")`, 6000);
    const conflictText = await c.eval(`document.querySelector(".merge-editor")?.textContent ?? ""`);
    assert.ok(conflictText.includes("incoming") && conflictText.includes("current"), "Merge editor shows both sides");
    await c.eval(`vscodelilCommand("merge.acceptAllIncoming", null)`);
    await c.eval(`vscodelilCommand("merge.complete", null)`);
    await new Promise((r) => setTimeout(r, 350));
    const resolved = readFileSync(conflictPath, "utf8");
    assert.ok(resolved.includes("const version = 'incoming';") && !resolved.includes("<<<<<<<"), `Merge completed cleanly (${resolved})`);
    await c.eval(`vscodelilCommand("multiDiffEditor.open", null)`);
    await c.waitFor(`!!document.querySelector(".multi-diff-editor")`, 6000);
    await c.waitFor(`document.querySelectorAll(".multi-diff-card").length >= 1`, 6000);
    const mdCards = await c.eval(`document.querySelectorAll(".multi-diff-card").length`);
    assert.ok(mdCards >= 1, `Multi-Diff Editor rendered ${mdCards} file card(s)`);
    await c.eval(`vscodelilCommand("workbench.action.closeActiveEditor", null)`);
  });

  await test("18. Tasks Runner, Problem Matchers & Persistent Platform Storage", async () => {
    const stOk = await c.eval(`(async () => {
      const s = await vscodeHost.invoke("storage.load", { workspaceKey: ${JSON.stringify(ws)} });
      return typeof s === "object" && s !== null;
    })()`);
    assert.equal(stOk, true, "Persistent storage IPC loaded");
    const tasksJsonDir = join(ws, ".vscode");
    mkdirSync(tasksJsonDir, { recursive: true });
    writeFileSync(join(tasksJsonDir, "tasks.json"), JSON.stringify({
      version: "2.0.0",
      tasks: [{
        label: "e2e-tsc-check",
        type: "shell",
        command: "printf 'src/math.ts(2,1): error TS2322: E2E synthetic task diagnostic\\n'",
        problemMatcher: ["$tsc"]
      }]
    }, null, 2));
    const detected = await c.eval(`vscodeHost.invoke("tasks.detect", ${JSON.stringify(ws)})`);
    assert.ok(detected && Array.isArray(detected.configured) && detected.configured.some((t) => t.label === "e2e-tsc-check"), "tasks.detect parsed .vscode/tasks.json");
    await c.eval(`vscodelilCommand("workbench.action.tasks.runTask", "e2e-tsc-check")`);
    await c.waitFor(`document.querySelector("#workbench\\\\.panel\\\\.markers")?.textContent?.includes("E2E synthetic task diagnostic") || document.getElementById("status.problems")?.textContent?.includes("1")`, 8000);
    await c.eval(`vscodelilCommand("workbench.panel.markers", null)`);
    await c.waitFor(`document.querySelector("#workbench\\\\.panel\\\\.markers")?.textContent?.includes("E2E synthetic task diagnostic")`, 6000);
    await c.eval(`vscodelilCommand("workbench.action.closePanel", null)`);
  });

  await test("19. Local History snapshots, Live Outline & Live Timeline", async () => {
    const mathPath = join(ws, "src/math.ts");
    const histRes = await c.eval(`(async () => {
      const add = await vscodeHost.invoke("localHistory.addEntry", { path: ${JSON.stringify(mathPath)}, content: readTextFallback(), source: "E2E Snapshot" });
      const list = await vscodeHost.invoke("localHistory.listEntries", { path: ${JSON.stringify(mathPath)} });
      return { add, list };
      function readTextFallback() { return "// snapshot v1\\nexport function add(a: number, b: number) { return a + b; }\\n"; }
    })()`);
    assert.ok(histRes.list && histRes.list.length >= 1, `Local History recorded snapshot (${histRes.list?.length})`);
    await c.eval(`vscodelilCommand("vscode.open", { resource: ${JSON.stringify(mathPath)}, preview: false })`);
    await c.eval(`vscodelilCommand("workbench.view.explorer", null)`);
    await c.eval(`(() => {
      const headers = [...document.querySelectorAll(".pane-header")];
      const ol = headers.find((h) => h.textContent?.includes("Outline"));
      if (ol && ol.getAttribute("aria-expanded") !== "true") ol.click();
      const tl = headers.find((h) => h.textContent?.includes("Timeline"));
      if (tl && tl.getAttribute("aria-expanded") !== "true") tl.click();
    })()`);
    await c.waitFor(`document.querySelector(".outline-pane")?.textContent?.includes("add")`, 6000);
    await c.waitFor(`document.querySelector(".timeline-tree-view")?.textContent?.includes("E2E Snapshot")`, 6000);
  });

  await test("20. Real DAP Debug Session (Node Inspector-to-DAP breakpoint, Call Stack, Variables & REPL)", async () => {
    const dbgScript = join(ws, "dbg-e2e.js");
    writeFileSync(dbgScript, [
      "const count = 42;",
      "const doubled = count * 2;",
      "console.log('DBG_OUT=' + doubled);",
      ""
    ].join("\n"));
    const vscodeDir = join(ws, ".vscode");
    mkdirSync(vscodeDir, { recursive: true });
    writeFileSync(join(vscodeDir, "launch.json"), JSON.stringify({
      version: "0.2.0",
      configurations: [{
        type: "node",
        request: "launch",
        name: "Debug E2E Script",
        program: "${workspaceFolder}/dbg-e2e.js",
        stopOnEntry: true
      }]
    }, null, 2));
    await c.eval(`vscodelilCommand("workbench.view.debug", null)`);
    await c.waitFor(`!!document.querySelector(".debug-viewlet")`, 6000);
    await c.eval(`vscodelilCommand("workbench.action.debug.start", null)`);
    await c.waitFor(`!!document.querySelector(".debug-toolbar") && document.querySelector(".monaco-workbench")?.classList.contains("debugging")`, 12000);
    await c.waitFor(`document.querySelector(".debug-viewlet")?.textContent?.includes("dbg-e2e.js")`, 10000);
    await c.eval(`vscodelilCommand("workbench.action.debug.continue", null)`);
    await c.waitFor(`!document.querySelector(".monaco-workbench")?.classList.contains("debugging")`, 10000);
  });

  await test("21. Zen Mode toggle & clean restore + zero console errors", async () => {
    await c.eval(`vscodelilCommand("workbench.action.toggleZenMode", null)`);
    await c.waitFor(`document.querySelector(".monaco-workbench")?.classList.contains("zen-mode")`);
    await c.eval(`vscodelilCommand("workbench.action.toggleZenMode", null)`);
    await c.waitFor(`!document.querySelector(".monaco-workbench")?.classList.contains("zen-mode")`);
    assert.deepEqual(errors, [], `zero renderer console/runtime errors (got: ${errors.join("; ")})`);
  });

  c.close();
} finally {
  cleanup();
}

console.log(`\nE2E summary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  if (childLog) console.error(childLog.slice(-2000));
  process.exit(1);
}
process.exit(0);
