// Builds the browser-served Web Workbench bundle into out/web/:
//   out/web/workbench.web.js       LilScript web workbench compiled as a standard ES module
//   out/web/workbench.css          VS Code + monacolil stylesheets + codicon/seti fonts
//   out/web/themes/*.css           generated color theme stylesheets
//   out/web/media/*                fonts & image assets
//   out/web/lib/*                  runtime JS/WASM libs (never .lil or .manifest.json)
//   out/web/index.html             standalone Web IDE (<body data-vscodelil-auto="true">)
//   out/web/interop-helper.mjs     plain JS ES module proving JS <-> LilScript cross-existence
//   out/web/interop-demo.html      interactive JS ESM + LilScript ESM bidirectional interop demo
//
// Usage:
//   node scripts/build-web.mjs [--profile dev|fast|balanced|max] [--out out/web] [--rebuild-css]
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const profile = flag("profile", process.env.LIL_PROFILE ?? "fast");
const rebuildCss = args.includes("--rebuild-css");
const lilscript = process.env.LILSCRIPT ?? join(process.env.HOME, "lilscript/target/release/lilscript");
const rendererOut = join(root, "out/renderer");
const webOut = resolve(root, flag("out", "out/web"));

const t0 = Date.now();
const step = (label, fn) => {
  const s = Date.now();
  fn();
  console.log(`  ${label} ${Date.now() - s} ms`);
};

function ensureRendererAssets() {
  const needCss =
    rebuildCss ||
    !existsSync(join(rendererOut, "workbench.css")) ||
    !existsSync(join(rendererOut, "themes")) ||
    !existsSync(join(rendererOut, "media")) ||
    !existsSync(join(root, "src/lib/themes.js")) ||
    !existsSync(join(root, "src/lib/monaco/monaco.esm.js"));
  if (needCss) {
    execFileSync(process.execPath, [join(root, "scripts/build.mjs"), "--only", "css", "--profile", profile, "--no-lock"], {
      cwd: root,
      stdio: "inherit",
    });
  }
}

function copyFiltered(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter: (p) => {
      if (p.endsWith(".lil") || p.endsWith(".manifest.json") || p.endsWith(".DS_Store")) {
        return false;
      }
      return true;
    },
  });
}

function compileWebEntry() {
  mkdirSync(webOut, { recursive: true });
  const outJs = join(webOut, "workbench.web.js");
  execFileSync(
    lilscript,
    ["src/web/webEntry.lil", "--target", "js-module", "--retained-bytes", "1073741824", "--profile", profile, "-o", outJs],
    { cwd: root, stdio: "inherit" },
  );
  // Remove any compiler manifest file from out/web/ so only browser runtime assets remain.
  const manifestPath = join(webOut, "workbench.web.manifest.json");
  if (existsSync(manifestPath)) {
    rmSync(manifestPath, { force: true });
  }
  // Because src/web/webEntry.lil sits one directory below src/, foreign imports from src/lib/
  // may be emitted as "../lib/...". Rewrite to "./lib/..." so out/web/ is self-contained even
  // when hosted under a subpath.
  let code = readFileSync(outJs, "utf8");
  const rewritten = code.replace(/(from\s*["'])\.\.\/lib\//g, "$1./lib/");
  if (rewritten !== code) {
    writeFileSync(outJs, rewritten, "utf8");
  }
}

function copyWebAssets() {
  cpSync(join(rendererOut, "workbench.css"), join(webOut, "workbench.css"));
  copyFiltered(join(rendererOut, "themes"), join(webOut, "themes"));
  copyFiltered(join(rendererOut, "media"), join(webOut, "media"));

  const webLib = join(webOut, "lib");
  mkdirSync(webLib, { recursive: true });

  // Copy runtime libs from src/lib/ and out/renderer/lib/ (monaco, xterm, themes.js,
  // plus optional textmate, oniguruma, marked, dompurify when present).
  const libEntries = ["monaco", "xterm", "themes.js", "textmate", "oniguruma", "marked", "dompurify"];
  for (const name of libEntries) {
    const srcCandidate = join(root, "src/lib", name);
    const outCandidate = join(rendererOut, "lib", name);
    const chosen = existsSync(srcCandidate) ? srcCandidate : (existsSync(outCandidate) ? outCandidate : null);
    if (chosen) {
      copyFiltered(chosen, join(webLib, name));
    }
  }

  for (const grammarDir of [join(rendererOut, "grammars"), join(root, "resources/grammars")]) {
    if (existsSync(grammarDir)) {
      copyFiltered(grammarDir, join(webOut, "grammars"));
      break;
    }
  }
}

function writeHtmlAndInteropFiles() {
  writeFileSync(
    join(webOut, "index.html"),
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Code - LilScript (Web)</title>
  <link rel="stylesheet" href="workbench.css">
  <link rel="stylesheet" id="vscode-theme-css" href="themes/defaults-themes-2026-dark-json.css">
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #121314; }
  </style>
</head>
<body aria-label="" data-vscodelil-auto="true">
  <script type="module" src="workbench.web.js"></script>
</body>
</html>
`,
    "utf8",
  );

  writeFileSync(
    join(webOut, "interop-helper.mjs"),
    `// Plain JavaScript ES Module coexisting with LilScript-compiled workbench.web.js.
// Exports a pure-JS TypeScript/JavaScript analyzer & HTML report renderer used by
// interop-demo.html to demonstrate bidirectional JS ESM <-> LilScript interop.

export const HELPER_META = Object.freeze({
  name: "interop-helper.mjs",
  runtime: "plain-javascript-esm",
  version: "1.0.0",
});

/**
 * Pure JavaScript static analyzer over a source file.
 * Returns { filePath, metrics, findings } where each finding uses 0-based VS Code Range coordinates.
 */
export function analyzeTypeScript(filePath, source) {
  const lines = String(source ?? "").split(/\\r?\\n/);
  const findings = [];
  let functionCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isComment = line.trim().startsWith("//");
    const todoIdx = line.search(/\\b(TODO|FIXME)\\b/);
    if (todoIdx >= 0) {
      findings.push({
        severity: 1, // DiagnosticSeverity.Warning
        code: "JS001",
        source: "js-interop-helper",
        message: "Unresolved " + line.slice(todoIdx).trim(),
        range: {
          start: { line: i, character: todoIdx },
          end: { line: i, character: line.length },
        },
      });
    }
    if (isComment) continue;
    if (/\\bfunction\\s+\\w+/.test(line) || /=>\\s*\\{/.test(line)) {
      functionCount++;
    }
    const varIdx = line.search(/\\bvar\\s+/);
    if (varIdx >= 0) {
      findings.push({
        severity: 0, // DiagnosticSeverity.Error
        code: "JS002",
        source: "js-interop-helper",
        message: "Avoid 'var'; prefer 'const' or 'let' (flagged by plain JS ESM analyzer)",
        range: {
          start: { line: i, character: varIdx },
          end: { line: i, character: varIdx + 3 },
        },
      });
    }
    const logIdx = line.indexOf("console.log(");
    if (logIdx >= 0) {
      findings.push({
        severity: 2, // DiagnosticSeverity.Information
        code: "JS003",
        source: "js-interop-helper",
        message: "Debug console.log statement detected",
        range: {
          start: { line: i, character: logIdx },
          end: { line: i, character: logIdx + 11 },
        },
      });
    }
  }

  return {
    filePath,
    metrics: {
      lines: lines.length,
      functions: functionCount,
      errors: findings.filter((f) => f.severity === 0).length,
      warnings: findings.filter((f) => f.severity === 1).length,
      infos: findings.filter((f) => f.severity === 2).length,
      total: findings.length,
    },
    findings,
  };
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Formats an analysis report into HTML for a LilScript-hosted VS Code Webview panel.
 */
export function formatSummaryHtml(analysis) {
  const { filePath, metrics, findings } = analysis;
  const rows = findings
    .map((f) => {
      const sevLabel = f.severity === 0 ? "Error" : f.severity === 1 ? "Warning" : "Info";
      return \`<tr><td>\${sevLabel}</td><td><code>\${escapeHtml(f.code)}</code></td><td>Ln \${f.range.start.line + 1}</td><td>\${escapeHtml(f.message)}</td></tr>\`;
    })
    .join("");

  return \`<div class="interop-report" data-helper="\${escapeHtml(HELPER_META.name)}">
    <h2 style="margin-top:0">JS ESM &harr; LilScript Analyzer Report</h2>
    <p>Analyzed <code>\${escapeHtml(filePath)}</code> using <strong>\${escapeHtml(HELPER_META.name)}</strong> (\${escapeHtml(HELPER_META.runtime)}) inside LilScript Web Workbench.</p>
    <p data-testid="report-metrics">Lines: <strong>\${metrics.lines}</strong> &bull; Functions: <strong>\${metrics.functions}</strong> &bull; Findings: <strong>\${metrics.total}</strong> (\${metrics.errors} errors, \${metrics.warnings} warnings, \${metrics.infos} info)</p>
    <table style="width:100%;border-collapse:collapse;font-size:13px">
      <thead><tr><th align="left">Severity</th><th align="left">Code</th><th align="left">Location</th><th align="left">Message</th></tr></thead>
      <tbody>\${rows}</tbody>
    </table>
  </div>\`;
}
`,
    "utf8",
  );

  writeFileSync(
    join(webOut, "interop-demo.html"),
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Code - LilScript — JS ESM &harr; LilScript Interop Demo</title>
  <link rel="stylesheet" href="workbench.css">
  <link rel="stylesheet" id="vscode-theme-css" href="themes/defaults-themes-2026-dark-json.css">
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #121314; }
  </style>
</head>
<body aria-label="">
  <div id="workbench-root" style="width:100%;height:100%"></div>
  <script type="module">
    // Bidirectional JavaScript ESM <-> LilScript cross-existence demo:
    // 1. Imports workbench.web.js (compiled from LilScript)
    // 2. Imports interop-helper.mjs (plain JavaScript ES module)
    import { mountWorkbench, registerJsExtension, createVscodeApi } from "./workbench.web.js";
    import { analyzeTypeScript, formatSummaryHtml, HELPER_META } from "./interop-helper.mjs";

    const DEMO_FILE = "/workspace/src/demo.ts";
    const DEMO_FILES = {
      "/workspace/README.md": "# JS ESM <-> LilScript Interop Workspace\\n\\nCustom virtual files injected by a plain JavaScript host application.\\n",
      "/workspace/package.json": JSON.stringify({ name: "interop-demo", version: "1.0.0", type: "module" }, null, 2) + "\\n",
      [DEMO_FILE]: [
        "// Bidirectional JS ESM <-> LilScript interop target",
        "// TODO: replace legacy var declaration with const",
        "export function computeScore(base: number, bonus: number): number {",
        "  var legacyTotal = base + bonus;",
        "  console.log('Computed score:', legacyTotal);",
        "  return legacyTotal;",
        "}",
        "",
      ].join("\\n"),
    };

    const result = {
      ready: false,
      helperLoaded: HELPER_META.runtime === "plain-javascript-esm",
      helperMeta: HELPER_META,
      extensionId: "interop.js-analyzer",
      commandId: "interop.analyzeActiveFile",
      commandExecuted: false,
      runCount: 0,
      statusText: "",
      diagnosticCount: 0,
      webviewOpened: false,
      webviewTitle: "",
      lastAnalysis: null,
    };
    window.__interopResult = result;

    const rootEl = document.getElementById("workbench-root");
    const handle = await mountWorkbench(rootEl, {
      folder: "/workspace",
      files: DEMO_FILES,
      initialFile: DEMO_FILE,
    });
    window.__workbenchHandle = handle;

    // Register a plain-JS extension that calls into LilScript's commands, status bar,
    // diagnostics/Problems panel, workspace VFS, and Webview panel APIs.
    const extHandle = registerJsExtension({
      id: "interop.js-analyzer",
      displayName: "JS Interop Analyzer",
      version: "1.0.0",
      description: "Plain JS ESM extension analyzing LilScript virtual workspace files",
      contributes: {
        commands: [
          {
            command: "interop.analyzeActiveFile",
            title: "Analyze Workspace File",
            category: "JS Interop Analyzer",
          },
        ],
      },
      activate(context, vscode) {
        const statusItem = vscode.window.createStatusBarItem("interop.status.analyzer", vscode.StatusBarAlignment.Left, 900);
        statusItem.text = "$(beaker) JS Analyzer: Ready";
        statusItem.tooltip = "Run plain-JS interop-helper.mjs analyzer";
        statusItem.command = "interop.analyzeActiveFile";
        statusItem.show();
        result.statusText = statusItem.text;
        context.subscriptions.push(statusItem);

        const diagnostics = vscode.languages.createDiagnosticCollection("js-interop-linter");
        context.subscriptions.push(diagnostics);

        let reportPanel = null;

        const cmdDisp = vscode.commands.registerCommand("interop.analyzeActiveFile", async (targetArg) => {
          const targetPath = (typeof targetArg === "string" && targetArg.length > 0) ? targetArg : DEMO_FILE;
          const source = await vscode.workspace.readFile(targetPath);
          const analysis = analyzeTypeScript(targetPath, source);

          diagnostics.set(vscode.Uri.file(targetPath), analysis.findings);
          result.runCount += 1;
          result.commandExecuted = true;
          result.diagnosticCount = analysis.findings.length;
          result.lastAnalysis = analysis;

          statusItem.text = "$(beaker) JS Lint: " + analysis.metrics.errors + "E " + analysis.metrics.warnings + "W";
          statusItem.tooltip = "Analyzed " + targetPath + " via interop-helper.mjs (" + analysis.metrics.total + " findings)";
          result.statusText = statusItem.text;

          if (!reportPanel) {
            reportPanel = vscode.window.createWebviewPanel("interop.report", "JS Analyzer Report", 2, { enableScripts: true });
            reportPanel.onDidDispose(() => {
              reportPanel = null;
            });
          } else {
            reportPanel.reveal();
          }
          reportPanel.webview.html = formatSummaryHtml(analysis);
          result.webviewOpened = true;
          result.webviewTitle = reportPanel.title;

          vscode.window.showInformationMessage("JS Interop Analyzer found " + analysis.metrics.total + " issues in " + targetPath);
          return analysis;
        });
        context.subscriptions.push(cmdDisp);
      },
    });

    window.__interopExtHandle = extHandle;
    window.__createVscodeApiCheck = typeof createVscodeApi === "function";
    result.ready = true;
    document.body.setAttribute("data-interop-ready", "true");
  </script>
</body>
</html>
`,
    "utf8",
  );
}

function collectFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

function fmtKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function printSizeReport() {
  const files = collectFiles(webOut);
  let totalRaw = 0;
  let totalGzip = 0;
  let totalBrotli = 0;

  const keyAssets = [];
  for (const f of files) {
    const buf = readFileSync(f);
    const gz = gzipSync(buf, { level: 9 });
    const br = brotliCompressSync(buf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    });
    totalRaw += buf.length;
    totalGzip += gz.length;
    totalBrotli += br.length;
    const rel = relative(webOut, f);
    if (
      rel === "workbench.web.js" ||
      rel === "workbench.css" ||
      rel === "lib/monaco/monaco.esm.js" ||
      rel === "lib/xterm/xterm.js" ||
      rel === "lib/themes.js" ||
      rel === "index.html" ||
      rel === "interop-helper.mjs" ||
      rel === "interop-demo.html"
    ) {
      keyAssets.push({ rel, raw: buf.length, gz: gz.length, br: br.length });
    }
  }

  console.log("\nout/web/ asset sizes (raw / gzip-9 / brotli-11):");
  for (const a of keyAssets) {
    console.log(`  ${a.rel.padEnd(28)} ${fmtKiB(a.raw).padStart(10)}  /  ${fmtKiB(a.gz).padStart(9)}  /  ${fmtKiB(a.br).padStart(9)}`);
  }
  console.log(`  ${`TOTAL (${files.length} files)`.padEnd(28)} ${fmtKiB(totalRaw).padStart(10)}  /  ${fmtKiB(totalGzip).padStart(9)}  /  ${fmtKiB(totalBrotli).padStart(9)}`);
}

console.log(`building web workbench (${profile}) -> ${relative(root, webOut)}`);
step("renderer assets", ensureRendererAssets);
step("compile webEntry.lil", compileWebEntry);
step("copy web assets", copyWebAssets);
step("generate html + interop", writeHtmlAndInteropFiles);
printSizeReport();
console.log(`built web workbench in ${Date.now() - t0} ms`);
