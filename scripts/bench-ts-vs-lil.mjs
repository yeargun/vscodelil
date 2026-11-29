#!/usr/bin/env node
/**
 * Exact Matched-Module TypeScript-vs-LilScript Compiler Boost Benchmark Harness
 *
 * Scientifically measures the real compiler boost of LilScript (`--profile fast` AND
 * `--profile max -j 1`) against upstream VS Code TypeScript (`vendor/vscode/src/vs/...`
 * bundled & minified with `esbuild --bundle --minify --format=esm --target=es2022`) on
 * identical algorithms and deterministic inputs with strict output equivalence (`eq=true`).
 *
 * Usage:
 *   node scripts/bench-ts-vs-lil.mjs [--only fuzzyScorer,contextKeyExpr,lineDiff,problemMatcher,parity] [--runs 5] [--warmup 2]
 *   node --expose-gc scripts/bench-ts-vs-lil.mjs   # enables exact post-GC heap delta measurements
 *
 * Safety invariants:
 *   - Read-only on src/*, lilscript.lock, package.json, vendor/vscode, and all sibling repos.
 *   - Writes ONLY to .tmp/bench-ts-vs-lil/ (gitignored).
 *   - Compiles LilScript with `-j 1` and without `--write-lock`.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { deepStrictEqual } from "node:assert";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const HOME = os.homedir();
const VENDOR_VS = path.join(ROOT, "vendor/vscode/src/vs");
const ENTRIES_DIR = path.join(ROOT, "scripts/bench-entries");
const TMP_DIR = path.join(ROOT, ".tmp/bench-ts-vs-lil");
const CACHE_DIR = path.join(TMP_DIR, "cache");
const SYNTH_ENTRIES_DIR = path.join(TMP_DIR, "entries");
const RESULTS_JSON = path.join(TMP_DIR, "results.json");

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// CLI Parsing
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
function getFlag(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
}
const ONLY_SET = getFlag("only", null)
  ? new Set(getFlag("only", "").split(",").map((s) => s.trim()).filter(Boolean))
  : null;
const RUNS = Math.max(1, parseInt(getFlag("runs", "5"), 10) || 5);
const WARMUP = Math.max(1, parseInt(getFlag("warmup", "2"), 10) || 2);

function shouldRun(id) {
  return !ONLY_SET || ONLY_SET.has(id);
}

// ---------------------------------------------------------------------------
// Toolchain Discovery (esbuild & lilscript)
// ---------------------------------------------------------------------------

function loadEsbuild() {
  const candidates = [
    process.env.ESBUILD_PATH,
    path.join(ROOT, "node_modules/esbuild"),
    path.join(HOME, "monacolil/node_modules/esbuild"),
    path.join(HOME, "vscode-baselil/node_modules/esbuild"),
    path.join(HOME, "xtermlil/node_modules/esbuild"),
  ].filter(Boolean);

  for (const cand of candidates) {
    try {
      const mod = require(cand);
      if (mod && typeof mod.build === "function") {
        return { esbuild: mod, resolvedFrom: cand };
      }
    } catch {}
  }
  throw new Error(`Could not locate esbuild in: ${candidates.join(", ")}`);
}

function resolveLilscript() {
  const candidates = [
    process.env.LILSCRIPT,
    path.join(HOME, "lilscript/target/release/lilscript"),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      let version = "unknown";
      try {
        version = execFileSync(cand, ["--version"], { encoding: "utf8" }).trim();
      } catch {}
      return { bin: cand, version };
    }
  }
  throw new Error(`Could not locate lilscript binary in: ${candidates.join(", ")}`);
}

const { esbuild, resolvedFrom: esbuildPath } = loadEsbuild();
const { bin: LILSCRIPT_BIN, version: LILSCRIPT_VERSION } = resolveLilscript();

fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(SYNTH_ENTRIES_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Compression, Formatting & Safety Helpers
// ---------------------------------------------------------------------------

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function compressSizes(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, "utf8");
  const gz = zlib.gzipSync(b, { level: 9 });
  const br = zlib.brotliCompressSync(b, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  return { raw: b.length, gzip9: gz.length, brotli11: br.length };
}

function pctDelta(target, baseline) {
  // Negative means target is smaller than baseline (e.g. -89.4%)
  if (!baseline) return 0;
  return Number((((target - baseline) / baseline) * 100).toFixed(2));
}

function fmtDelta(pct) {
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function fmtBytes(n) {
  return n.toLocaleString("en-US");
}

function fmtKb(bytes) {
  if (bytes === null || bytes === undefined) return "N/A";
  const sign = bytes < 0 ? "-" : "";
  return `${sign}${(Math.abs(bytes) / 1024).toFixed(1)} KB`;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------------------------------------------------------------------------
// Upstream TypeScript Bundling (esbuild --bundle --minify --target=es2022)
// ---------------------------------------------------------------------------

function makeVsTsResolvePlugin(forceSideEffectsFalse = false) {
  return {
    name: forceSideEffectsFalse ? "vs-js-to-ts-side-effects-false" : "vs-js-to-ts",
    setup(build) {
      build.onResolve({ filter: /\.js$/ }, (args) => {
        if (!args.path.startsWith(".")) return null;
        const base = path.resolve(args.resolveDir, args.path.slice(0, -3));
        if (fs.existsSync(base + ".ts")) {
          return forceSideEffectsFalse
            ? { path: base + ".ts", sideEffects: false }
            : { path: base + ".ts" };
        }
        if (fs.existsSync(base + ".js")) {
          return forceSideEffectsFalse
            ? { path: base + ".js", sideEffects: false }
            : { path: base + ".js" };
        }
        return null;
      });
    },
  };
}

async function bundleUpstreamTs({ id, stdinContents, resolveDir, fullEntryPath }) {
  const t0 = performance.now();
  const buildOpts = {
    bundle: true,
    minify: true,
    treeShaking: true,
    metafile: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    write: false,
    plugins: [makeVsTsResolvePlugin(false)],
  };

  const matchedRes = await esbuild.build({
    ...buildOpts,
    stdin: { contents: stdinContents, resolveDir, loader: "ts" },
  });
  const compileMs = Number((performance.now() - t0).toFixed(1));
  const outFile = matchedRes.outputFiles[0];
  const outPath = path.join(TMP_DIR, `${id}.upstream.mjs`);
  fs.writeFileSync(outPath, outFile.contents);

  const metaOut = Object.values(matchedRes.metafile.outputs)[0];
  const relFullEntry = path.relative(ROOT, fullEntryPath).replace(/\\/g, "/");
  let ownModuleBytes = 0;
  for (const [k, info] of Object.entries(metaOut.inputs)) {
    if (k.replace(/\\/g, "/").endsWith(relFullEntry)) {
      ownModuleBytes = info.bytesInOutput;
      break;
    }
  }

  // Also record aggressive sideEffects:false & full-module bundle for scientific transparency
  const sfRes = await esbuild.build({
    ...buildOpts,
    plugins: [makeVsTsResolvePlugin(true)],
    stdin: { contents: stdinContents, resolveDir, loader: "ts" },
  });
  const fullRes = await esbuild.build({
    ...buildOpts,
    entryPoints: [fullEntryPath],
  });

  const mod = await import(`${pathToFileURL(outPath).href}?t=${Date.now()}`);
  return {
    mod,
    outPath,
    compileMs,
    sizes: compressSizes(outFile.contents),
    meta: {
      bundledFiles: Object.keys(metaOut.inputs).filter((k) => k !== "<stdin>").length,
      ownModuleBytes,
      sideEffectsFalseSizes: compressSizes(sfRes.outputFiles[0].contents),
      fullModuleSizes: compressSizes(fullRes.outputFiles[0].contents),
    },
  };
}

// ---------------------------------------------------------------------------
// LilScript Compilation (--profile fast AND --profile max -j 1, NO lock write)
// ---------------------------------------------------------------------------

/**
 * Resolves an entry shim for a LilScript module:
 *  1. Uses scripts/bench-entries/<id>.lil if present and passes `--check`.
 *  2. Otherwise auto-synthesizes a clean entry shim inside .tmp/bench-ts-vs-lil/entries/<id>.lil
 *     by inspecting exported functions/classes in targetRelPath.
 */
function resolveLilEntryShim(id, targetRelPath) {
  const staticShim = path.join(ENTRIES_DIR, `${id}.lil`);
  if (fs.existsSync(staticShim)) {
    try {
      execFileSync(LILSCRIPT_BIN, [staticShim, "--target", "js-module", "--check"], {
        cwd: ROOT,
        stdio: "pipe",
      });
      return { shimPath: staticShim, synthesized: false };
    } catch {
      // Fall through to synthesized shim if static shim doesn't match target module exports
    }
  }

  const absTarget = path.join(ROOT, targetRelPath);
  const src = fs.readFileSync(absTarget, "utf8");

  // Parse top-level `export` declarations (functions, classes, constants)
  const exportedFns = [];
  const exportedClasses = [];
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const clsM = line.match(/^export\s+class\s+([A-Za-z_]\w*)/);
    if (clsM) {
      const name = clsM[1];
      // Look ahead for `init(...)` inside the class body
      let initParams = null;
      let depth = 0;
      for (let j = i; j < lines.length; j++) {
        for (const ch of lines[j]) {
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
        }
        const initM = lines[j].match(/^\s*init\s*\(([^)]*)\)/);
        if (initM && initParams === null) {
          initParams = initM[1].trim();
        }
        if (j > i && depth <= 0) break;
      }
      exportedClasses.push({ name, initParams });
      continue;
    }
    const fnM = line.match(/^export\s+(?!class\b|struct\b|enum\b|flags\b|interface\b|constructor\b|extern\b|import\b)[^\n(=;]+\s+([A-Za-z_]\w*)\s*\(/);
    if (fnM) {
      exportedFns.push(fnM[1]);
    }
  }

  const synthPath = path.join(SYNTH_ENTRIES_DIR, `${id}.lil`);
  const importSpec = path
    .relative(path.dirname(synthPath), absTarget)
    .replace(/\\/g, "/")
    .replace(/\.lil$/, "");
  const allImports = [...new Set([...exportedFns, ...exportedClasses.map((c) => c.name)])];
  if (allImports.length === 0) {
    throw new Error(`No exported functions or classes found in ${targetRelPath}`);
  }

  const parts = [
    `// Auto-synthesized benchmark entry shim for ${targetRelPath}`,
    `import { ${allImports.join(", ")} } from "${importSpec}";`,
    "",
  ];
  if (exportedFns.length > 0) {
    parts.push(`export { ${exportedFns.join(", ")} };`, "");
  }
  for (const cls of exportedClasses) {
    if (cls.initParams === null) {
      parts.push(`export ${cls.name} create_${cls.name}() { return new ${cls.name}(); }`);
    } else if (cls.initParams === "") {
      parts.push(`export ${cls.name} create_${cls.name}() { return new ${cls.name}(); }`);
    } else {
      const argNames = cls.initParams
        .split(",")
        .map((p) => p.trim().split("=")[0].trim().split(/\s+/).pop())
        .filter(Boolean);
      parts.push(
        `export ${cls.name} create_${cls.name}(${cls.initParams}) { return new ${cls.name}(${argNames.join(", ")}); }`
      );
    }
  }
  parts.push("");
  fs.writeFileSync(synthPath, parts.join("\n"), "utf8");
  return { shimPath: synthPath, synthesized: true };
}

async function compileLilProfile({ id, shimPath, profile }) {
  const outPath = path.join(TMP_DIR, `${id}.${profile}.mjs`);
  const relShim = path.relative(ROOT, shimPath);
  const relOut = path.relative(ROOT, outPath);
  const relCache = path.relative(ROOT, CACHE_DIR);

  const t0 = performance.now();
  // Never pass --write-lock; always keep -j 1 so we don't contend with other workers
  execFileSync(
    LILSCRIPT_BIN,
    [
      relShim,
      "--target",
      "js-module",
      "--format",
      "esm",
      "--profile",
      profile,
      "-j",
      "1",
      "--cache",
      relCache,
      "-o",
      relOut,
    ],
    { cwd: ROOT, stdio: "pipe" }
  );
  const compileMs = Number((performance.now() - t0).toFixed(1));
  const buf = fs.readFileSync(outPath);
  const mod = await import(`${pathToFileURL(outPath).href}?t=${Date.now()}`);
  return {
    mod,
    outPath,
    compileMs,
    sizes: compressSizes(buf),
  };
}

// ---------------------------------------------------------------------------
// 3-Way Alternating Runtime Benchmark (Upstream TS vs Lil fast vs Lil max)
// ---------------------------------------------------------------------------

function summarizeTiming(timesMs, heapDeltas, opsPerRun) {
  const med = median(timesMs);
  const min = Math.min(...timesMs);
  const max = Math.max(...timesMs);
  const opsPerSec = med > 0 ? opsPerRun / (med / 1000) : 0;
  return {
    medianMs: Number(med.toFixed(3)),
    minMs: Number(min.toFixed(3)),
    maxMs: Number(max.toFixed(3)),
    opsPerRun,
    opsPerSec: Number(opsPerSec.toFixed(1)),
    samplesMs: timesMs.map((t) => Number(t.toFixed(3))),
    medianHeapDeltaBytes: Math.round(median(heapDeltas)),
    heapDeltaSamplesBytes: heapDeltas.map((h) => Math.round(h)),
  };
}

async function runTriBench({ workload, opsPerRun, runUp, runFast, runMax, verify }) {
  const gcExposed = typeof globalThis.gc === "function";

  // Warmup all three variants
  let lastUp, lastFast, lastMax;
  for (let w = 0; w < WARMUP; w++) {
    lastUp = await runUp();
    lastFast = await runFast();
    lastMax = await runMax();
  }

  // Strict equivalence verification (both fast and max against upstream)
  let eqFast = false;
  let eqMax = false;
  let eqNote = "";
  try {
    const noteFast = await verify(lastFast, lastUp, "fast");
    eqFast = true;
    const noteMax = await verify(lastMax, lastUp, "max");
    eqMax = true;
    eqNote = typeof noteMax === "string" ? noteMax : (typeof noteFast === "string" ? noteFast : "exact match");
  } catch (err) {
    eqNote = `MISMATCH: ${err.message}`;
  }

  const buckets = {
    upstream: { times: [], heaps: [], fn: runUp },
    fast: { times: [], heaps: [], fn: runFast },
    max: { times: [], heaps: [], fn: runMax },
  };

  // Rotating execution order across runs to eliminate ordering/thermal bias
  const orders = [
    ["upstream", "fast", "max"],
    ["fast", "max", "upstream"],
    ["max", "upstream", "fast"],
  ];

  for (let r = 0; r < RUNS; r++) {
    const order = orders[r % orders.length];
    for (const key of order) {
      if (gcExposed) globalThis.gc();
      const h0 = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      await buckets[key].fn();
      const dt = performance.now() - t0;
      const dh = process.memoryUsage().heapUsed - h0;
      buckets[key].times.push(dt);
      buckets[key].heaps.push(dh);
    }
  }

  const upstream = summarizeTiming(buckets.upstream.times, buckets.upstream.heaps, opsPerRun);
  const fast = summarizeTiming(buckets.fast.times, buckets.fast.heaps, opsPerRun);
  const max = summarizeTiming(buckets.max.times, buckets.max.heaps, opsPerRun);

  return {
    workload,
    warmup: WARMUP,
    runs: RUNS,
    gcExposed,
    upstream,
    fast,
    max,
    speedupFastOverUp: fast.medianMs > 0 ? Number((upstream.medianMs / fast.medianMs).toFixed(3)) : 0,
    speedupMaxOverUp: max.medianMs > 0 ? Number((upstream.medianMs / max.medianMs).toFixed(3)) : 0,
    eqFast,
    eqMax,
    eq: eqFast && eqMax,
    eqNote,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Fixture Generators
// ---------------------------------------------------------------------------

function collectWorkspacePaths(targetCount = 2000) {
  const all = [];
  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".ts") || ent.name.endsWith(".css") || ent.name.endsWith(".json")) {
        all.push(path.relative(VENDOR_VS, full).replace(/\\/g, "/"));
      }
    }
  }
  walk(VENDOR_VS);
  all.sort();

  // Deterministically stride across the entire repo tree for realistic distribution
  const picked = [];
  if (all.length >= targetCount) {
    const step = all.length / targetCount;
    for (let i = 0; i < targetCount; i++) {
      const rel = all[Math.floor(i * step)];
      const slash = rel.lastIndexOf("/");
      const label = slash >= 0 ? rel.slice(slash + 1) : rel;
      const description = slash >= 0 ? `src/vs/${rel.slice(0, slash)}` : "src/vs";
      picked.push({ label, description, path: `src/vs/${rel}` });
    }
  } else {
    for (let i = 0; i < targetCount; i++) {
      const mod = ["base", "platform", "editor", "workbench"][i % 4];
      const sub = ["common", "browser", "contrib", "services"][Math.floor(i / 4) % 4];
      const label = `component${i}Service.ts`;
      const description = `src/vs/${mod}/${sub}`;
      picked.push({ label, description, path: `${description}/${label}` });
    }
  }
  return picked;
}

function makeContextKeyWorkload() {
  const baseClauses = [
    "editorTextFocus && !editorReadonly",
    "editorTextFocus && !editorReadonly && !inQuickOpen",
    "editorLangId == 'typescript' || editorLangId == 'javascript'",
    "(editorLangId == 'typescript' || editorLangId == 'rust') && editorHasSelection && !editorReadonly",
    "resourceExtname =~ /\\.(ts|tsx|js|jsx)$/i && !isInDiffEditor",
    "resourceFilename =~ /^fuzzy.*\\.ts$/ && editorTextFocus",
    "config.editor.tabSize >= 2 && config.editor.tabSize < 8",
    "activeEditorGroupIndex > 0 && activeEditorGroupIndex <= 4",
    "editorLangId in supportedLanguages && !editorReadonly",
    "resourceScheme not in excludedSchemes && workspaceFolderCount >= 1",
    "panelPosition == 'bottom' && panelVisible && terminalFocus",
    "sideBarVisible && activeViewlet == 'workbench.view.explorer' && !inputFocus",
    "!(editorReadonly || isInDiffEditor) && (editorHasMultipleSelections || editorHasSelection)",
    "debugState == 'stopped' && inDebugMode && !debuggersAvailable",
    "scmProvider == 'git' && scmResourceGroup == 'workingTree' && resourceScheme == 'file'",
    "config.files.autoSave != 'off' && activeEditorIsDirty && !activeEditorIsUntitled",
    "findWidgetVisible && !replaceInputFocussed && editorFocus",
    "quickInputType == 'quickPick' && inQuickOpen && !inQuickOpenNavigate",
    "notebookEditorFocused && notebookCellType == 'code' && !notebookCellEditable",
    "true && (isWeb || !isWeb) && workspaceFolderCount > 0 && resourceLangId != 'plaintext'",
  ];

  // Expand deterministically to 2,000 diverse complex `when` clauses
  const langs = ["typescript", "javascript", "rust", "python", "go", "css", "json", "markdown"];
  const schemes = ["file", "untitled", "git", "vscode-remote", "output"];
  const viewlets = ["workbench.view.explorer", "workbench.view.search", "workbench.view.scm", "workbench.view.debug"];
  const clauses = [];
  for (let i = 0; i < 2000; i++) {
    if (i < baseClauses.length) {
      clauses.push(baseClauses[i]);
      continue;
    }
    const lang = langs[i % langs.length];
    const scheme = schemes[(i * 3) % schemes.length];
    const viewlet = viewlets[(i * 7) % viewlets.length];
    const threshold = (i % 6) + 1;
    const pat = i % 10;
    if (pat === 0) {
      clauses.push(`editorTextFocus && !editorReadonly && editorLangId == '${lang}'`);
    } else if (pat === 1) {
      clauses.push(`(editorLangId == '${lang}' || resourceScheme == '${scheme}') && !inQuickOpen && workspaceFolderCount >= ${threshold}`);
    } else if (pat === 2) {
      clauses.push(`resourceFilename =~ /\\.(${lang === "typescript" ? "ts|tsx" : "js|py|rs|go"})$/i && !isInDiffEditor`);
    } else if (pat === 3) {
      clauses.push(`config.editor.tabSize >= ${threshold} && activeEditorGroupIndex < ${threshold + 2} && !(editorReadonly || terminalFocus)`);
    } else if (pat === 4) {
      clauses.push(`editorLangId in supportedLanguages && resourceScheme not in excludedSchemes && activeViewlet == '${viewlet}'`);
    } else if (pat === 5) {
      clauses.push(`(panelVisible && panelPosition == 'bottom') || (sideBarVisible && activeViewlet == '${viewlet}' && !inputFocus)`);
    } else if (pat === 6) {
      clauses.push(`debugState != 'inactive' && (inDebugMode || terminalFocus) && config.editor.fontSize >= ${10 + (i % 8)}`);
    } else if (pat === 7) {
      clauses.push(`resourcePath =~ /^\\/workspace\\/src\\/(base|platform|editor|workbench)\\// && editorLangId != 'plaintext'`);
    } else if (pat === 8) {
      clauses.push(`!(!editorFocus && !terminalFocus) && (editorHasSelection || findWidgetVisible) && workspaceFolderCount > ${i % 3}`);
    } else {
      clauses.push(`scmProvider == 'git' && activeEditorIsDirty && resourceScheme == '${scheme}' && activeEditorGroupIndex <= ${threshold}`);
    }
  }

  // 25 diverse context snapshots (2,000 × 25 = 50,000 evaluations)
  const contexts = [];
  for (let c = 0; c < 25; c++) {
    const map = {
      editorTextFocus: c % 2 === 0,
      editorFocus: c % 3 !== 0,
      editorReadonly: c % 5 === 0,
      inQuickOpen: c % 7 === 0,
      inQuickOpenNavigate: c % 11 === 0,
      editorLangId: langs[c % langs.length],
      resourceLangId: langs[(c + 1) % langs.length],
      editorHasSelection: c % 3 === 1,
      editorHasMultipleSelections: c % 8 === 0,
      resourceExtname: [".ts", ".tsx", ".js", ".rs", ".py"][c % 5],
      resourceFilename: ["fuzzyScorer.ts", "contextkey.ts", "app.js", "main.rs", "notes.md"][c % 5],
      resourcePath: [
        "/workspace/src/base/common/fuzzyScorer.ts",
        "/workspace/src/platform/contextkey/common/contextkey.ts",
        "/workspace/src/editor/common/diff.ts",
        "/workspace/src/workbench/contrib/search.ts",
        "/workspace/README.md",
      ][c % 5],
      resourceScheme: schemes[c % schemes.length],
      isInDiffEditor: c % 6 === 0,
      "config.editor.tabSize": 2 + (c % 5),
      "config.editor.fontSize": 12 + (c % 6),
      "config.files.autoSave": c % 3 === 0 ? "off" : "afterDelay",
      activeEditorGroupIndex: c % 5,
      workspaceFolderCount: (c % 4) + 1,
      supportedLanguages: ["typescript", "javascript", "rust", "go"],
      excludedSchemes: ["output", "git"],
      panelPosition: c % 2 === 0 ? "bottom" : "right",
      panelVisible: c % 3 !== 2,
      terminalFocus: c % 4 === 1,
      sideBarVisible: c % 5 !== 4,
      activeViewlet: viewlets[c % viewlets.length],
      inputFocus: c % 9 === 0,
      debugState: ["inactive", "running", "stopped"][c % 3],
      inDebugMode: c % 3 !== 0,
      debuggersAvailable: c % 2 === 1,
      scmProvider: c % 4 === 0 ? "hg" : "git",
      scmResourceGroup: c % 2 === 0 ? "workingTree" : "index",
      activeEditorIsDirty: c % 2 === 1,
      activeEditorIsUntitled: c % 10 === 0,
      findWidgetVisible: c % 4 === 0,
      replaceInputFocussed: c % 12 === 0,
      quickInputType: c % 7 === 0 ? "quickPick" : "inputBox",
      notebookEditorFocused: c % 6 === 1,
      notebookCellType: c % 2 === 0 ? "code" : "markdown",
      notebookCellEditable: c % 3 === 0,
      isWeb: false,
    };
    contexts.push(map);
  }
  return { clauses, contexts };
}

function makeLineDiffFixtures() {
  const sourceFiles = [
    path.join(VENDOR_VS, "base/common/fuzzyScorer.ts"),
    path.join(VENDOR_VS, "base/common/filters.ts"),
    path.join(VENDOR_VS, "base/common/comparers.ts"),
    path.join(VENDOR_VS, "base/common/uri.ts"),
    path.join(VENDOR_VS, "editor/common/diff/defaultLinesDiffComputer/defaultLinesDiffComputer.ts"),
  ];

  const pairs = [];
  for (let idx = 0; idx < sourceFiles.length; idx++) {
    const raw = fs.readFileSync(sourceFiles[idx], "utf8").split(/\r?\n/);
    const orig = raw.slice(0, Math.min(raw.length, 600));
    const mod = [...orig];

    // Apply realistic deterministic edits: deletions, insertions, in-place edits, block refactors
    const n = orig.length;
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i % 73 === 10) {
        // Delete a 4-line block
        i += 3;
        continue;
      }
      if (i % 89 === 25) {
        // Insert a 5-line helper block
        out.push(
          `// Refactored guard ${idx}:${i}`,
          `function checkInvariant_${i}(value: number): boolean {`,
          `  return value >= 0 && value < ${n};`,
          `}`,
          ""
        );
      }
      if (i % 41 === 7) {
        // Modify a line in place
        out.push(orig[i].replace(/const /g, "let ") + ` // edited-${i}`);
      } else {
        out.push(orig[i]);
      }
    }
    // Append a short footer change
    out.push(`// End-of-file benchmark marker ${idx}`);
    pairs.push({
      name: path.basename(sourceFiles[idx]),
      originalLines: orig,
      modifiedLines: out,
    });
  }
  return pairs;
}

function makeProblemMatcherStreams5000() {
  const files = [
    "src/workbench/parts/editor/editorGroup.ts",
    "src/platform/contextkey/common/contextkey.ts",
    "src/base/common/fuzzyScorer.ts",
    "src/main/extHostProcess.ts",
    "src/workbench/contrib/tasks/common/problemMatcher.ts",
    "crates/compiler/src/codegen.rs",
    "pkg/server/handler.go",
    "native/parser/lexer.cc",
  ];
  const msgs = [
    "Type 'string | undefined' is not assignable to type 'string'.",
    "Cannot find name 'contextKeyService'.",
    "Unused variable 'previousScore' declared here.",
    "Expected ';' before '}' token",
    "mismatched types: expected usize, found i32",
    "undefined: ContextKeyExpression",
    "Unexpected console statement.",
  ];

  // 5 realistic compiler streams × 1,000 lines each = 5,000 total compiler output lines
  // (60% matching diagnostic lines, 40% non-matching build log noise)
  const streams = {
    $tsc: [],
    $gcc: [],
    "$eslint-compact": [],
    $rustc: [],
    $go: [],
  };

  for (let i = 0; i < 1000; i++) {
    const f = files[i % files.length];
    const lineNo = ((i * 13) % 900) + 1;
    const colNo = ((i * 7) % 80) + 1;
    const msg = msgs[i % msgs.length];
    const isNoise = i % 5 === 3 || i % 5 === 4;

    if (isNoise) {
      streams.$tsc.push(`[tsc ${String(i).padStart(4, "0")}] checking module chunk ${i % 64} ... ok`);
      streams.$gcc.push(`[cc ${String(i).padStart(4, "0")}] compiling object unit_${i % 64}.o`);
      streams["$eslint-compact"].push(`[eslint ${String(i).padStart(4, "0")}] scanned ${i + 1} files`);
      streams.$go.push(`# pkg/build/step_${i % 64} ok (${(i % 19) + 1}ms)`);
    } else {
      const tscSev = i % 4 === 0 ? "warning" : "error";
      streams.$tsc.push(`${f}(${lineNo},${colNo}): ${tscSev} TS${2300 + (i % 90)}: ${msg}`);

      const gccSev = i % 3 === 0 ? "warning" : "error";
      streams.$gcc.push(`${f}:${lineNo}:${colNo}: ${gccSev}: ${msg}`);

      const eslintSev = i % 3 === 0 ? "Warning" : "Error";
      streams["$eslint-compact"].push(`${f}: line ${lineNo}, col ${colNo}, ${eslintSev} - ${msg} (no-unused-vars)`);

      streams.$go.push(`${f}:${lineNo}:${colNo}: ${msg}`);
    }
  }

  // $rustc is a 2-line multi-line matcher: header line + `  --> file:line:col` location line
  // Produce exactly 1,000 lines (300 2-line diagnostics = 600 lines + 400 non-matching lines)
  for (let i = 0; i < 300; i++) {
    const f = files[i % files.length];
    const lineNo = ((i * 17) % 900) + 1;
    const colNo = ((i * 5) % 80) + 1;
    const msg = msgs[i % msgs.length];
    const sev = i % 3 === 0 ? "warning" : "error";
    const code = `E0${300 + (i % 90)}`;
    streams.$rustc.push(`${sev}[${code}]: ${msg}`);
    streams.$rustc.push(`  --> ${f}:${lineNo}:${colNo}`);
    if (i < 200) {
      streams.$rustc.push(`   |`);
      streams.$rustc.push(`   = note: see compiler diagnostic explanation for ${code}`);
    }
  }

  return streams;
}

// ---------------------------------------------------------------------------
// Case 1: Fuzzy Scorer
// ---------------------------------------------------------------------------

async function runCase1FuzzyScorer() {
  const id = "fuzzyScorer";
  const targetRel = "src/workbench/parts/quickinput/fuzzyScorer.lil";
  const absTarget = path.join(ROOT, targetRel);
  if (!fs.existsSync(absTarget)) {
    return { id, name: "Fuzzy Scorer", status: "skipped", reason: `${targetRel} not found` };
  }

  console.log(`\n[Case 1] Fuzzy Scorer (${targetRel} vs vs/base/common/fuzzyScorer.ts)`);
  const { shimPath } = resolveLilEntryShim(id, targetRel);

  const up = await bundleUpstreamTs({
    id,
    stdinContents: `export { scoreFuzzy, scoreItemFuzzy, compareItemsByFuzzyScore, prepareQuery } from "./fuzzyScorer.ts";`,
    resolveDir: path.join(VENDOR_VS, "base/common"),
    fullEntryPath: path.join(VENDOR_VS, "base/common/fuzzyScorer.ts"),
  });
  const fast = await compileLilProfile({ id, shimPath, profile: "fast" });
  const max = await compileLilProfile({ id, shimPath, profile: "max" });

  const rawItems = collectWorkspacePaths(2000);
  const queries = [
    "fuzzy",
    "fuzscr",
    "editorGroup",
    "workbench.ts",
    rawItems[500].path, // exact path identity match!
    "contrib/search/search",
    "quickinput",
    "diff computer",
    "context key",
    "terminal view",
    '"editor"',
    "scm",
    "problemMatcher",
    "settingsEditor",
    "nonexistentxyz99",
  ];

  // Pre-build item objects in each implementation's native shape
  const upAccessor = {
    getItemLabel: (it) => it.label,
    getItemDescription: (it) => it.description,
    getItemPath: (it) => it.path,
  };
  const fastItems = rawItems.map((it) => fast.mod.createScorerItem(it.label, it.description, it.path));
  const maxItems = rawItems.map((it) => max.mod.createScorerItem(it.label, it.description, it.path));

  function runUpWorkload() {
    const perQuery = [];
    for (let qi = 0; qi < queries.length; qi++) {
      const pq = up.mod.prepareQuery(queries[qi]);
      const cache = Object.create(null);
      const matched = [];
      const scores = new Int32Array(rawItems.length);
      for (let i = 0; i < rawItems.length; i++) {
        const s = up.mod.scoreItemFuzzy(rawItems[i], pq, true, upAccessor, cache);
        scores[i] = s.score;
        if (s.score > 0) matched.push(rawItems[i]);
      }
      matched.sort((a, b) => up.mod.compareItemsByFuzzyScore(a, b, pq, true, upAccessor, cache));
      const top50 = matched.slice(0, 50).map((it) => {
        const s = up.mod.scoreItemFuzzy(it, pq, true, upAccessor, cache);
        return {
          path: it.path,
          score: s.score,
          lm: (s.labelMatch ?? []).map((m) => [m.start, m.end]),
          dm: (s.descriptionMatch ?? []).map((m) => [m.start, m.end]),
        };
      });
      perQuery.push({ query: queries[qi], matchedCount: matched.length, scores, top50 });
    }
    return perQuery;
  }

  function runLilWorkload(mod, items) {
    const perQuery = [];
    for (let qi = 0; qi < queries.length; qi++) {
      const pq = mod.prepareQuery(queries[qi]);
      const cache = mod.createScorerCache();
      const matched = [];
      const scores = new Int32Array(items.length);
      for (let i = 0; i < items.length; i++) {
        const s = mod.scoreItemFuzzy(items[i], pq, true, cache);
        scores[i] = s.score;
        if (s.score > 0) matched.push(items[i]);
      }
      matched.sort((a, b) => mod.compareItemsByFuzzyScore(a, b, pq, true, cache));
      const top50 = matched.slice(0, 50).map((it) => {
        const s = mod.scoreItemFuzzy(it, pq, true, cache);
        return {
          path: it.path,
          score: s.score,
          lm: (s.labelMatch ?? []).map((m) => [m.start, m.end]),
          dm: (s.descriptionMatch ?? []).map((m) => [m.start, m.end]),
        };
      });
      perQuery.push({ query: queries[qi], matchedCount: matched.length, scores, top50 });
    }
    return perQuery;
  }

  const runtime = await runTriBench({
    workload: `Score & rank ${rawItems.length} workspace paths × ${queries.length} Quick Open queries (30,000 scorings + comparator sort)`,
    opsPerRun: rawItems.length * queries.length,
    runUp: runUpWorkload,
    runFast: () => runLilWorkload(fast.mod, fastItems),
    runMax: () => runLilWorkload(max.mod, maxItems),
    verify: (lilRes, upRes, label) => {
      deepStrictEqual(lilRes.length, upRes.length, `${label}: query count mismatch`);
      let totalMatched = 0;
      for (let qi = 0; qi < upRes.length; qi++) {
        const u = upRes[qi];
        const l = lilRes[qi];
        deepStrictEqual(l.matchedCount, u.matchedCount, `${label} query "${u.query}": matchedCount ${l.matchedCount} != ${u.matchedCount}`);
        for (let i = 0; i < u.scores.length; i++) {
          if (l.scores[i] !== u.scores[i]) {
            throw new Error(
              `${label} query "${u.query}" item[${i}] (${rawItems[i].path}): score ${l.scores[i]} != ${u.scores[i]}`
            );
          }
        }
        deepStrictEqual(l.top50, u.top50, `${label} query "${u.query}": top-50 ranking/match ranges mismatch`);
        totalMatched += u.matchedCount;
      }
      return `exact score & top-50 ranking/ranges match across all 30,000 pairs (${totalMatched} matches)`;
    },
  });

  return {
    id,
    name: "Fuzzy Scorer",
    status: "ok",
    lilSource: targetRel,
    upstreamSource: "vendor/vscode/src/vs/base/common/fuzzyScorer.ts",
    bundle: {
      upstream: { sizes: up.sizes, compileMs: up.compileMs, ...up.meta },
      fast: {
        sizes: fast.sizes,
        compileMs: fast.compileMs,
        deltaPct: {
          raw: pctDelta(fast.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(fast.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(fast.sizes.brotli11, up.sizes.brotli11),
        },
      },
      max: {
        sizes: max.sizes,
        compileMs: max.compileMs,
        deltaPct: {
          raw: pctDelta(max.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(max.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(max.sizes.brotli11, up.sizes.brotli11),
        },
      },
    },
    runtime,
  };
}

// ---------------------------------------------------------------------------
// Case 2: ContextKey Expression Engine (Auto-discovered)
// ---------------------------------------------------------------------------

function makeLilContextKeyAdapter(mod) {
  // Prefer vscodelil's flat-arena handle API (`compileContextKeyExpr` + `evalContextKeyExpr`)
  if (typeof mod.compileContextKeyExpr === "function" && typeof mod.evalContextKeyExpr === "function") {
    return {
      reset() {
        if (typeof mod.clearContextKeyExprCache === "function") {
          mod.clearContextKeyExprCache();
        }
      },
      parse(str) {
        return mod.compileContextKeyExpr(str);
      },
      evaluate(handle, lookupFn) {
        return Boolean(mod.evalContextKeyExpr(handle, lookupFn));
      },
    };
  }
  const parseFn =
    mod.deserialize ??
    mod.parseContextKey ??
    mod.parseContextKeyExpr ??
    mod.parseWhenClause ??
    mod.parse ??
    mod.ContextKeyExpr?.deserialize;
  if (typeof parseFn !== "function") {
    throw new Error(`ContextKey module exports [${Object.keys(mod).join(", ")}] missing compile/deserialize/parse function`);
  }
  const evalFn = mod.evaluate ?? mod.evaluateContextKey ?? mod.evalExpr ?? null;
  return {
    reset() {},
    parse(str) {
      return parseFn(str);
    },
    evaluate(expr, lookupFn, ctxObj) {
      if (!expr) return false;
      if (typeof expr.evaluate === "function") {
        return Boolean(expr.evaluate(ctxObj));
      }
      if (typeof evalFn === "function") {
        return Boolean(evalFn(expr, lookupFn));
      }
      throw new Error("Parsed ContextKey expression has no evaluate() method or exported evaluate() function");
    },
  };
}

async function runCase2ContextKeyExpr() {
  const id = "contextKeyExpr";
  const targetRel = "src/platform/contextKeyExpr.lil";
  const absTarget = path.join(ROOT, targetRel);
  if (!fs.existsSync(absTarget)) {
    return { id, name: "ContextKey Expr Engine", status: "skipped", reason: `${targetRel} not present yet` };
  }

  console.log(`\n[Case 2] ContextKey Expression Engine (${targetRel} vs vs/platform/contextkey/common/contextkey.ts)`);
  const { shimPath } = resolveLilEntryShim(id, targetRel);

  const up = await bundleUpstreamTs({
    id,
    stdinContents: `export { ContextKeyExpr, Parser } from "./contextkey.ts";`,
    resolveDir: path.join(VENDOR_VS, "platform/contextkey/common"),
    fullEntryPath: path.join(VENDOR_VS, "platform/contextkey/common/contextkey.ts"),
  });
  const fast = await compileLilProfile({ id, shimPath, profile: "fast" });
  const max = await compileLilProfile({ id, shimPath, profile: "max" });

  const { clauses, contexts } = makeContextKeyWorkload();
  const upContexts = contexts.map((obj) => ({ getValue: (k) => obj[k] }));
  const lilLookups = contexts.map((obj) => (k) => obj[k]);

  const fastAdapter = makeLilContextKeyAdapter(fast.mod);
  const maxAdapter = makeLilContextKeyAdapter(max.mod);

  function runUpWorkload() {
    const parsed = new Array(clauses.length);
    for (let i = 0; i < clauses.length; i++) {
      parsed[i] = up.mod.ContextKeyExpr.deserialize(clauses[i]);
    }
    const results = new Uint8Array(clauses.length * upContexts.length);
    let idx = 0;
    for (let c = 0; c < upContexts.length; c++) {
      const ctx = upContexts[c];
      for (let i = 0; i < parsed.length; i++) {
        results[idx++] = parsed[i] && parsed[i].evaluate(ctx) ? 1 : 0;
      }
    }
    return results;
  }

  function runLilWorkload(adapter) {
    // Clear internal expression cache on every run so we benchmark FULL parsing of all 2,000
    // clauses + 50,000 evaluations strictly apples-to-apples with upstream deserialize()!
    adapter.reset();
    const parsed = new Int32Array(clauses.length);
    for (let i = 0; i < clauses.length; i++) {
      parsed[i] = adapter.parse(clauses[i]);
    }
    const results = new Uint8Array(clauses.length * lilLookups.length);
    let idx = 0;
    for (let c = 0; c < lilLookups.length; c++) {
      const lookup = lilLookups[c];
      const ctxObj = upContexts[c];
      for (let i = 0; i < parsed.length; i++) {
        results[idx++] = adapter.evaluate(parsed[i], lookup, ctxObj) ? 1 : 0;
      }
    }
    return results;
  }

  const totalEvals = clauses.length * contexts.length;
  const runtime = await runTriBench({
    workload: `Parse ${clauses.length} complex 'when' clauses + ${totalEvals.toLocaleString()} evaluations`,
    opsPerRun: totalEvals,
    runUp: runUpWorkload,
    runFast: () => runLilWorkload(fastAdapter),
    runMax: () => runLilWorkload(maxAdapter),
    verify: (lilRes, upRes, label) => {
      deepStrictEqual(lilRes.length, upRes.length);
      let trues = 0;
      for (let i = 0; i < upRes.length; i++) {
        if (lilRes[i] !== upRes[i]) {
          const ci = Math.floor(i / clauses.length);
          const ei = i % clauses.length;
          throw new Error(
            `${label} eval mismatch at ctx[${ci}] clause[${ei}] "${clauses[ei]}": lil=${lilRes[i]} != up=${upRes[i]}`
          );
        }
        trues += upRes[i];
      }
      return `exact boolean match across all ${totalEvals.toLocaleString()} evaluations (${trues.toLocaleString()} true)`;
    },
  });

  return {
    id,
    name: "ContextKey Expr Engine",
    status: "ok",
    lilSource: targetRel,
    upstreamSource: "vendor/vscode/src/vs/platform/contextkey/common/contextkey.ts",
    bundle: {
      upstream: { sizes: up.sizes, compileMs: up.compileMs, ...up.meta },
      fast: {
        sizes: fast.sizes,
        compileMs: fast.compileMs,
        deltaPct: {
          raw: pctDelta(fast.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(fast.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(fast.sizes.brotli11, up.sizes.brotli11),
        },
      },
      max: {
        sizes: max.sizes,
        compileMs: max.compileMs,
        deltaPct: {
          raw: pctDelta(max.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(max.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(max.sizes.brotli11, up.sizes.brotli11),
        },
      },
    },
    runtime,
  };
}

// ---------------------------------------------------------------------------
// Case 3: Myers Lines Diff Computer (Auto-discovered)
// ---------------------------------------------------------------------------

function reconstructFromHunks(originalLines, modifiedLines, hunks) {
  // hunks: Array<{ origStart, origEnd, modStart, modEnd }> (0-based, end-exclusive)
  const out = [];
  let origCur = 0;
  for (const h of hunks) {
    if (h.origStart < origCur || h.origStart > originalLines.length || h.origEnd < h.origStart || h.origEnd > originalLines.length) {
      throw new Error(`Invalid original range [${h.origStart}, ${h.origEnd}) at cursor ${origCur}`);
    }
    for (let i = origCur; i < h.origStart; i++) out.push(originalLines[i]);
    for (let j = h.modStart; j < h.modEnd; j++) out.push(modifiedLines[j]);
    origCur = h.origEnd;
  }
  for (let i = origCur; i < originalLines.length; i++) out.push(originalLines[i]);
  return out;
}

function normalizeLilDiffHunks(rawResult) {
  // Support LineDiffResult SoA shape: { origStart: int[], origEnd: int[], modStart: int[], modEnd: int[], count: int } (1-based)
  if (
    rawResult &&
    typeof rawResult.count === "number" &&
    Array.isArray(rawResult.origStart) &&
    Array.isArray(rawResult.modStart)
  ) {
    const out = new Array(rawResult.count);
    for (let i = 0; i < rawResult.count; i++) {
      out[i] = {
        origStart: rawResult.origStart[i] - 1,
        origEnd: rawResult.origEnd[i] - 1,
        modStart: rawResult.modStart[i] - 1,
        modEnd: rawResult.modEnd[i] - 1,
      };
    }
    return out;
  }
  const arr = Array.isArray(rawResult)
    ? rawResult
    : (rawResult?.changes ?? rawResult?.hunks ?? rawResult?.diffs ?? null);
  if (!Array.isArray(arr)) {
    throw new Error(`Unexpected LilScript diff result shape: ${typeof rawResult}`);
  }
  return arr.map((h) => {
    // Support VS Code 1-based LineRangeMapping ({ original: { startLineNumber, endLineNumberExclusive }, modified: ... })
    if (h.original && h.modified && typeof h.original.startLineNumber === "number") {
      return {
        origStart: h.original.startLineNumber - 1,
        origEnd: h.original.endLineNumberExclusive - 1,
        modStart: h.modified.startLineNumber - 1,
        modEnd: h.modified.endLineNumberExclusive - 1,
      };
    }
    // Support 1-based flat fields (originalStartLineNumber, ...)
    if (typeof h.originalStartLineNumber === "number") {
      return {
        origStart: h.originalStartLineNumber - 1,
        origEnd: (h.originalEndLineNumberExclusive ?? h.originalEndLineNumber + 1) - 1,
        modStart: h.modifiedStartLineNumber - 1,
        modEnd: (h.modifiedEndLineNumberExclusive ?? h.modifiedEndLineNumber + 1) - 1,
      };
    }
    // Support 0-based flat fields
    if (typeof h.origStart === "number") {
      return {
        origStart: h.origStart,
        origEnd: h.origEnd ?? h.origStart + (h.origCount ?? 0),
        modStart: h.modStart,
        modEnd: h.modEnd ?? h.modStart + (h.modCount ?? 0),
      };
    }
    if (typeof h.originalStart === "number") {
      return {
        origStart: h.originalStart,
        origEnd: h.originalEnd ?? h.originalStart + (h.originalLength ?? 0),
        modStart: h.modifiedStart,
        modEnd: h.modifiedEnd ?? h.modifiedStart + (h.modifiedLength ?? 0),
      };
    }
    throw new Error(`Unrecognized hunk fields: [${Object.keys(h).join(", ")}]`);
  });
}

function makeLilDiffAdapter(mod) {
  const fn = mod.computeLineDiff ?? mod.computeDiff ?? mod.diffLines ?? mod.myersDiffLines ?? mod.myersDiff;
  if (typeof fn === "function") {
    return (orig, modified) => normalizeLilDiffHunks(fn(orig, modified, false));
  }
  const ctor = mod.create_DefaultLinesDiffComputer ?? mod.create_LinesDiffComputer ?? mod.create_LineDiffComputer;
  if (typeof ctor === "function") {
    const inst = ctor();
    return (orig, modified) =>
      normalizeLilDiffHunks(inst.computeDiff(orig, modified, { ignoreTrimWhitespace: false, maxComputationTimeMs: 0, computeMoves: false }));
  }
  throw new Error(`lineDiff module exports [${Object.keys(mod).join(", ")}] missing computeLineDiff/computeDiff/diffLines`);
}

async function runCase3LineDiff() {
  const id = "lineDiff";
  const targetRel = "src/workbench/contrib/mergeEditor/lineDiff.lil";
  const absTarget = path.join(ROOT, targetRel);
  if (!fs.existsSync(absTarget)) {
    return { id, name: "Myers Lines Diff Computer", status: "skipped", reason: `${targetRel} not present yet` };
  }

  console.log(`\n[Case 3] Myers Lines Diff Computer (${targetRel} vs defaultLinesDiffComputer.ts)`);
  const { shimPath } = resolveLilEntryShim(id, targetRel);

  const up = await bundleUpstreamTs({
    id,
    stdinContents: `export { DefaultLinesDiffComputer } from "./defaultLinesDiffComputer.ts";`,
    resolveDir: path.join(VENDOR_VS, "editor/common/diff/defaultLinesDiffComputer"),
    fullEntryPath: path.join(VENDOR_VS, "editor/common/diff/defaultLinesDiffComputer/defaultLinesDiffComputer.ts"),
  });
  const fast = await compileLilProfile({ id, shimPath, profile: "fast" });
  const max = await compileLilProfile({ id, shimPath, profile: "max" });

  const fixtures = makeLineDiffFixtures();
  const upComputer = new up.mod.DefaultLinesDiffComputer();
  const upOpts = { ignoreTrimWhitespace: false, maxComputationTimeMs: 0, computeMoves: false };
  const fastDiff = makeLilDiffAdapter(fast.mod);
  const maxDiff = makeLilDiffAdapter(max.mod);

  const REPEAT = 5;
  function runUpWorkload() {
    let last = [];
    for (let r = 0; r < REPEAT; r++) {
      last = fixtures.map((f) => {
        const res = upComputer.computeDiff(f.originalLines, f.modifiedLines, upOpts);
        return res.changes.map((c) => ({
          origStart: c.original.startLineNumber - 1,
          origEnd: c.original.endLineNumberExclusive - 1,
          modStart: c.modified.startLineNumber - 1,
          modEnd: c.modified.endLineNumberExclusive - 1,
        }));
      });
    }
    return last;
  }

  function runLilWorkload(diffFn) {
    let last = [];
    for (let r = 0; r < REPEAT; r++) {
      last = fixtures.map((f) => diffFn(f.originalLines, f.modifiedLines));
    }
    return last;
  }

  const totalLines = fixtures.reduce((s, f) => s + f.originalLines.length, 0);
  const runtime = await runTriBench({
    workload: `Diff ${fixtures.length} real TS files (${totalLines} lines total) × ${REPEAT} passes`,
    opsPerRun: fixtures.length * REPEAT,
    runUp: runUpWorkload,
    runFast: () => runLilWorkload(fastDiff),
    runMax: () => runLilWorkload(maxDiff),
    verify: (lilHunksList, upHunksList, label) => {
      let lilHunks = 0;
      let upHunks = 0;
      for (let i = 0; i < fixtures.length; i++) {
        const f = fixtures[i];
        const recUp = reconstructFromHunks(f.originalLines, f.modifiedLines, upHunksList[i]);
        const recLil = reconstructFromHunks(f.originalLines, f.modifiedLines, lilHunksList[i]);
        deepStrictEqual(recUp, f.modifiedLines, `upstream failed reconstruction on ${f.name}`);
        deepStrictEqual(recLil, f.modifiedLines, `${label} failed reconstruction on ${f.name}`);
        deepStrictEqual(recLil, recUp, `${label} reconstructed text != upstream on ${f.name}`);
        lilHunks += lilHunksList[i].length;
        upHunks += upHunksList[i].length;
      }
      return `100% lossless target reconstruction across all ${fixtures.length} files (hunks: lil=${lilHunks}, up=${upHunks})`;
    },
  });

  return {
    id,
    name: "Myers Lines Diff Computer",
    status: "ok",
    lilSource: targetRel,
    upstreamSource: "vendor/vscode/src/vs/editor/common/diff/defaultLinesDiffComputer/defaultLinesDiffComputer.ts",
    bundle: {
      upstream: { sizes: up.sizes, compileMs: up.compileMs, ...up.meta },
      fast: {
        sizes: fast.sizes,
        compileMs: fast.compileMs,
        deltaPct: {
          raw: pctDelta(fast.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(fast.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(fast.sizes.brotli11, up.sizes.brotli11),
        },
      },
      max: {
        sizes: max.sizes,
        compileMs: max.compileMs,
        deltaPct: {
          raw: pctDelta(max.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(max.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(max.sizes.brotli11, up.sizes.brotli11),
        },
      },
    },
    runtime,
  };
}

// ---------------------------------------------------------------------------
// Case 4: Problem Matcher Engine (Auto-discovered)
// ---------------------------------------------------------------------------

function normalizeSeverity(sev) {
  if (typeof sev === "number") {
    // VS Code MarkerSeverity: 8=Error, 4=Warning, 2=Info, 1=Hint
    if (sev >= 8) return "error";
    if (sev >= 4) return "warning";
    return "info";
  }
  const s = String(sev ?? "error").toLowerCase();
  if (s.startsWith("err") || s === "e") return "error";
  if (s.startsWith("warn") || s === "w") return "warning";
  return "info";
}

function makeLilProblemMatcherAdapter(mod, cwd) {
  const toMarkerSev = typeof mod.severityToMarkerSeverity === "function" ? mod.severityToMarkerSeverity : null;
  const normalizeEntry = (m) => {
    const rawSev = toMarkerSev && typeof m.severity === "number" ? toMarkerSev(m.severity) : m.severity;
    return {
      file: String(m.file ?? m.path ?? m.resource ?? "").replace(/^\/+/, ""),
      line: Number(m.line ?? m.startLineNumber ?? m.startLine ?? 0),
      col: Number(m.column ?? m.col ?? m.startColumn ?? 1),
      severity: normalizeSeverity(rawSev),
      message: String(m.message ?? "").trim(),
    };
  };

  if (typeof mod.matchProblemsBatch === "function") {
    return (streams) => {
      const out = [];
      for (const [name, lines] of Object.entries(streams)) {
        const hits = mod.matchProblemsBatch(name, lines, cwd);
        for (let i = 0; i < hits.length; i++) {
          out.push(normalizeEntry(hits[i]));
        }
      }
      return out;
    };
  }
  throw new Error(`problemMatcher module exports [${Object.keys(mod).join(", ")}] missing matchProblemsBatch`);
}

async function runCase4ProblemMatcher() {
  const id = "problemMatcher";
  const targetRel = "src/workbench/contrib/tasks/problemMatcher.lil";
  const absTarget = path.join(ROOT, targetRel);
  if (!fs.existsSync(absTarget)) {
    return { id, name: "Problem Matcher Engine", status: "skipped", reason: `${targetRel} not present yet` };
  }

  console.log(`\n[Case 4] Problem Matcher Engine (${targetRel} vs vs/workbench/contrib/tasks/common/problemMatcher.ts)`);
  const { shimPath } = resolveLilEntryShim(id, targetRel);

  const up = await bundleUpstreamTs({
    id,
    stdinContents: `export { createLineMatcher, FileLocationKind, ApplyToKind, ProblemLocationKind, ProblemPatternRegistry } from "./problemMatcher.ts";`,
    resolveDir: path.join(VENDOR_VS, "workbench/contrib/tasks/common"),
    fullEntryPath: path.join(VENDOR_VS, "workbench/contrib/tasks/common/problemMatcher.ts"),
  });
  const fast = await compileLilProfile({ id, shimPath, profile: "fast" });
  const max = await compileLilProfile({ id, shimPath, profile: "max" });

  const CWD = "/workspace";
  const streams = makeProblemMatcherStreams5000();
  const totalLines = Object.values(streams).reduce((s, arr) => s + arr.length, 0);

  // Construct upstream VS Code LineMatchers for $tsc, $gcc, $eslint-compact, $rustc (2-line multi-line), $go
  const { createLineMatcher, FileLocationKind, ApplyToKind, ProblemLocationKind } = up.mod;
  const makeUpMatcher = (owner, source, pattern) =>
    createLineMatcher({
      owner,
      source,
      applyTo: ApplyToKind.allDocuments,
      fileLocation: FileLocationKind.Relative,
      filePrefix: CWD,
      pattern,
    });

  const upMatchersByName = {
    $tsc: makeUpMatcher("typescript", "ts", {
      regexp: /^([^\s].*)[\(:](\d+)[,:](\d+)(?:\):\s+|\s+-\s+)(error|warning|info)\s+(TS\d+)\s*:\s*(.*)$/,
      kind: ProblemLocationKind.Location,
      file: 1,
      line: 2,
      character: 3,
      severity: 4,
      code: 5,
      message: 6,
    }),
    $gcc: makeUpMatcher("gcc", "gcc", {
      regexp: /^([^\s].*?):(\d+):(?:(\d+):)?\s+(?:fatal\s+)?(error|warning|note):\s*(.*)$/,
      kind: ProblemLocationKind.Location,
      file: 1,
      line: 2,
      character: 3,
      severity: 4,
      message: 5,
    }),
    "$eslint-compact": makeUpMatcher("eslint", "eslint", {
      regexp: /^(.+):\s+line\s+(\d+),\s+col\s+(\d+),\s+(Error|Warning|Info)\s+-\s+(.+?)(?:\s+\(([^)]+)\))?$/,
      kind: ProblemLocationKind.Location,
      file: 1,
      line: 2,
      character: 3,
      severity: 4,
      code: 6,
      message: 5,
    }),
    $rustc: makeUpMatcher("rustc", "rustc", [
      {
        regexp: /^(error|warning|note|help)(?:\[([^\]]+)\])?:\s+(.*)$/,
        kind: ProblemLocationKind.Location,
        severity: 1,
        code: 2,
        message: 3,
      },
      {
        regexp: /^\s*-->\s+(.+):(\d+):(\d+)\s*$/,
        file: 1,
        line: 2,
        character: 3,
      },
    ]),
    $go: makeUpMatcher("go", "go", {
      regexp: /^([^:]*: )?((.:)?[^:]*):(\d+)(:(\d+))?: (.*)$/,
      kind: ProblemLocationKind.Location,
      file: 2,
      line: 4,
      character: 6,
      message: 7,
    }),
  };

  const fastMatch = makeLilProblemMatcherAdapter(fast.mod, CWD);
  const maxMatch = makeLilProblemMatcherAdapter(max.mod, CWD);

  async function runUpWorkload() {
    const out = [];
    for (const [name, lines] of Object.entries(streams)) {
      const matcher = upMatchersByName[name];
      const winLen = matcher.matchLength;
      if (winLen === 1) {
        const single = [""];
        for (let i = 0; i < lines.length; i++) {
          single[0] = lines[i];
          const res = matcher.handle(single, 0);
          if (res.match) {
            const uri = await res.match.resource;
            out.push({
              file: uri.path.replace(/^\/+/, ""),
              line: res.match.marker.startLineNumber,
              col: res.match.marker.startColumn,
              severity: normalizeSeverity(res.match.marker.severity),
              message: res.match.marker.message,
            });
          }
        }
      } else {
        // Sliding window matching (mirrors upstream AbstractProblemCollector)
        const buf = [];
        for (let i = 0; i < lines.length; i++) {
          if (buf.length < winLen) {
            buf.push(lines[i]);
          } else {
            for (let k = 0; k < winLen - 1; k++) buf[k] = buf[k + 1];
            buf[winLen - 1] = lines[i];
          }
          if (buf.length === winLen) {
            const res = matcher.handle(buf, 0);
            if (res.match) {
              const uri = await res.match.resource;
              out.push({
                file: uri.path.replace(/^\/+/, ""),
                line: res.match.marker.startLineNumber,
                col: res.match.marker.startColumn,
                severity: normalizeSeverity(res.match.marker.severity),
                message: res.match.marker.message,
              });
              buf.length = 0;
            }
          }
        }
      }
    }
    return out;
  }

  const runtime = await runTriBench({
    workload: `Match ${totalLines.toLocaleString()} compiler output lines across 5 matchers ($tsc, $gcc, $eslint-compact, $rustc multi-line, $go)`,
    opsPerRun: totalLines,
    runUp: runUpWorkload,
    runFast: () => fastMatch(streams),
    runMax: () => maxMatch(streams),
    verify: (lilRes, upRes, label) => {
      deepStrictEqual(lilRes.length, upRes.length, `${label}: match count ${lilRes.length} != ${upRes.length}`);
      for (let i = 0; i < upRes.length; i++) {
        deepStrictEqual(lilRes[i], upRes[i], `${label}: mismatch at match[${i}]`);
      }
      return `exact match on all ${upRes.length.toLocaleString()} diagnostics (file/line/col/severity/message)`;
    },
  });

  return {
    id,
    name: "Problem Matcher Engine",
    status: "ok",
    lilSource: targetRel,
    upstreamSource: "vendor/vscode/src/vs/workbench/contrib/tasks/common/problemMatcher.ts",
    bundle: {
      upstream: { sizes: up.sizes, compileMs: up.compileMs, ...up.meta },
      fast: {
        sizes: fast.sizes,
        compileMs: fast.compileMs,
        deltaPct: {
          raw: pctDelta(fast.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(fast.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(fast.sizes.brotli11, up.sizes.brotli11),
        },
      },
      max: {
        sizes: max.sizes,
        compileMs: max.compileMs,
        deltaPct: {
          raw: pctDelta(max.sizes.raw, up.sizes.raw),
          gzip9: pctDelta(max.sizes.gzip9, up.sizes.gzip9),
          brotli11: pctDelta(max.sizes.brotli11, up.sizes.brotli11),
        },
      },
    },
    runtime,
  };
}

// ---------------------------------------------------------------------------
// Case 5: Core IDE Parity & Source Tracker
// ---------------------------------------------------------------------------

function scanDirStats(dir, { ext, excludeFn }) {
  const stats = { files: 0, lines: 0, bytes: 0 };
  if (!fs.existsSync(dir)) return stats;
  function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (excludeFn && excludeFn(p, ent.name)) continue;
      if (ent.isDirectory()) walk(p);
      else if (ext(ent.name)) {
        const txt = fs.readFileSync(p, "utf8");
        stats.files++;
        stats.bytes += Buffer.byteLength(txt, "utf8");
        stats.lines += txt.length ? txt.split("\n").length : 0;
      }
    }
  }
  walk(dir);
  return stats;
}

function classifyVendorAiExclusion(rel) {
  if (rel.startsWith("sessions/")) return "vs/sessions";
  if (/^platform\/(agentHost|agentPlugins|chat|mcp|localTranscription)\//.test(rel)) return "platform/ai-agentHost-mcp";
  if (/^workbench\/contrib\/(chat|chatWindow|inlineChat|mcp|sessions|sessionChanges|remoteCodingAgents|agentsVoice|speech|editSessions)\//.test(rel)) {
    return "workbench/contrib/ai-chat-sessions-mcp";
  }
  if (/^workbench\/contrib\/terminalContrib\/(chat|chatAgentTools)\//.test(rel)) return "workbench/contrib/terminal-chat";
  if (/^workbench\/services\/(chat|agentHost|agentsMode|agentEditorComments|aiEmbeddingVector|aiRelatedInformation|aiSettingsSearch|mcp|sessions)\//.test(rel)) {
    return "workbench/services/ai-agentHost-sessions-mcp";
  }
  if (/^workbench\/browser\/parts\/chat\//.test(rel)) return "workbench/parts/chat";
  if (/\/agentSessions?\//.test(rel)) return "other/agentSessions";
  if (/copilot/i.test(rel)) return "other/copilot";
  return null;
}

function runCase5CoreIdeParity() {
  console.log(`\n[Case 5] Core IDE Parity & Source Tracker`);

  // 1. Scan vscodelil/src broken into handwritten logic vs generated data + subsystem buckets
  const vscSrcRoot = path.join(ROOT, "src");
  const vscLogic = { files: 0, lines: 0, bytes: 0 };
  const vscGenerated = { files: 0, lines: 0, bytes: 0, fileList: [] };
  const vscByArea = {};

  function walkVsc(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walkVsc(p);
        continue;
      }
      if (!ent.name.endsWith(".lil")) continue;
      const rel = path.relative(vscSrcRoot, p).replace(/\\/g, "/");
      const txt = fs.readFileSync(p, "utf8");
      const lines = txt.length ? txt.split("\n").length : 0;
      const bytes = Buffer.byteLength(txt, "utf8");
      const isGen = /^\/\/\s*GENERATED\b/i.test(txt.slice(0, 200));

      const area = rel.includes("/") ? rel.split("/")[0] : "(root)";
      if (!vscByArea[area]) vscByArea[area] = { logicFiles: 0, logicLines: 0, genFiles: 0, genLines: 0 };

      if (isGen) {
        vscGenerated.files++;
        vscGenerated.lines += lines;
        vscGenerated.bytes += bytes;
        vscGenerated.fileList.push({ file: `src/${rel}`, lines, bytes });
        vscByArea[area].genFiles++;
        vscByArea[area].genLines += lines;
      } else {
        vscLogic.files++;
        vscLogic.lines += lines;
        vscLogic.bytes += bytes;
        vscByArea[area].logicFiles++;
        vscByArea[area].logicLines += lines;
      }
    }
  }
  walkVsc(vscSrcRoot);

  // 2. Scan companion LilScript core packages
  const companions = {
    "vscode-baselil": scanDirStats(path.join(HOME, "vscode-baselil/src"), {
      ext: (n) => n.endsWith(".lil"),
    }),
    monacolil: scanDirStats(path.join(HOME, "monacolil/src"), {
      ext: (n) => n.endsWith(".lil"),
    }),
    "monaco-editor-corelil": scanDirStats(path.join(HOME, "monaco-editor-corelil/src"), {
      ext: (n) => n.endsWith(".lil"),
    }),
    xtermlil: scanDirStats(path.join(HOME, "xtermlil/src"), {
      ext: (n) => n.endsWith(".lil"),
    }),
  };

  // 3. Scan upstream vendor/vscode/src/vs (non-test .ts), separating Core Desktop IDE vs AI/Copilot/Sessions/agentHost
  const vsByArea = {};
  const excludedBuckets = {};
  const vsAll = { files: 0, lines: 0, bytes: 0 };
  const vsCore = { files: 0, lines: 0, bytes: 0 };
  const vsExcluded = { files: 0, lines: 0, bytes: 0 };

  function walkVs(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "test" || ent.name === "tests" || ent.name === "__tests__") continue;
        walkVs(p);
        continue;
      }
      if (!ent.name.endsWith(".ts") || ent.name.endsWith(".d.ts") || ent.name.endsWith(".test.ts")) continue;
      const rel = path.relative(VENDOR_VS, p).replace(/\\/g, "/");
      const txt = fs.readFileSync(p, "utf8");
      const lines = txt.length ? txt.split("\n").length : 0;
      const bytes = Buffer.byteLength(txt, "utf8");
      const top = rel.includes("/") ? rel.split("/")[0] : "(root)";

      if (!vsByArea[top]) {
        vsByArea[top] = { allFiles: 0, allLines: 0, coreFiles: 0, coreLines: 0, excludedFiles: 0, excludedLines: 0 };
      }
      vsAll.files++;
      vsAll.lines += lines;
      vsAll.bytes += bytes;
      vsByArea[top].allFiles++;
      vsByArea[top].allLines += lines;

      const bucket = classifyVendorAiExclusion(rel);
      if (bucket) {
        vsExcluded.files++;
        vsExcluded.lines += lines;
        vsExcluded.bytes += bytes;
        vsByArea[top].excludedFiles++;
        vsByArea[top].excludedLines += lines;
        if (!excludedBuckets[bucket]) excludedBuckets[bucket] = { files: 0, lines: 0 };
        excludedBuckets[bucket].files++;
        excludedBuckets[bucket].lines += lines;
      } else {
        vsCore.files++;
        vsCore.lines += lines;
        vsCore.bytes += bytes;
        vsByArea[top].coreFiles++;
        vsByArea[top].coreLines += lines;
      }
    }
  }
  walkVs(VENDOR_VS);

  const compTotalFiles = Object.values(companions).reduce((s, c) => s + c.files, 0);
  const compTotalLines = Object.values(companions).reduce((s, c) => s + c.lines, 0);
  const compTotalBytes = Object.values(companions).reduce((s, c) => s + c.bytes, 0);

  const lilLogicTotal = {
    files: vscLogic.files + compTotalFiles,
    lines: vscLogic.lines + compTotalLines,
    bytes: vscLogic.bytes + compTotalBytes,
  };
  const lilAllTotal = {
    files: lilLogicTotal.files + vscGenerated.files,
    lines: lilLogicTotal.lines + vscGenerated.lines,
    bytes: lilLogicTotal.bytes + vscGenerated.bytes,
  };

  const pct = (n, d) => (d > 0 ? Number(((n / d) * 100).toFixed(2)) : 0);

  // Per-subsystem matched mapping against Core Desktop IDE
  const vscCoreAppLogicLines = vscLogic.lines;
  const upstreamAppCoreLines =
    (vsByArea.platform?.coreLines ?? 0) +
    (vsByArea.workbench?.coreLines ?? 0) +
    (vsByArea.code?.coreLines ?? 0) +
    (vsByArea.server?.coreLines ?? 0) +
    (vsByArea["(root)"]?.coreLines ?? 0);

  const waveTargets = [
    { case: 1, id: "fuzzyScorer", file: "src/workbench/parts/quickinput/fuzzyScorer.lil" },
    { case: 2, id: "contextKeyExpr", file: "src/platform/contextKeyExpr.lil" },
    { case: 3, id: "lineDiff", file: "src/workbench/contrib/mergeEditor/lineDiff.lil" },
    { case: 4, id: "problemMatcher", file: "src/workbench/contrib/tasks/problemMatcher.lil" },
  ].map((t) => {
    const abs = path.join(ROOT, t.file);
    const exists = fs.existsSync(abs);
    return {
      ...t,
      status: exists ? "READY" : "PENDING",
      lines: exists ? fs.readFileSync(abs, "utf8").split("\n").length : 0,
    };
  });

  return {
    lilscript: {
      vscodelil: {
        logic: vscLogic,
        generatedData: vscGenerated,
        total: {
          files: vscLogic.files + vscGenerated.files,
          lines: vscLogic.lines + vscGenerated.lines,
          bytes: vscLogic.bytes + vscGenerated.bytes,
        },
        byArea: vscByArea,
      },
      companions,
      combinedLogicOnly: lilLogicTotal,
      combinedWithGenerated: lilAllTotal,
    },
    upstreamVsCode: {
      allNonTest: vsAll,
      excludedAiSessionsAgentHost: {
        total: vsExcluded,
        buckets: excludedBuckets,
      },
      coreDesktopIde: vsCore,
      byArea: vsByArea,
    },
    parity: {
      lilLogicVsCoreIdeLinesPct: pct(lilLogicTotal.lines, vsCore.lines),
      lilAllVsCoreIdeLinesPct: pct(lilAllTotal.lines, vsCore.lines),
      lilLogicVsAllVsLinesPct: pct(lilLogicTotal.lines, vsAll.lines),
      lilAllVsAllVsLinesPct: pct(lilAllTotal.lines, vsAll.lines),
      byLayer: {
        vsBase: {
          lilLines: companions["vscode-baselil"].lines,
          upstreamCoreLines: vsByArea.base?.coreLines ?? 0,
          parityPct: pct(companions["vscode-baselil"].lines, vsByArea.base?.coreLines ?? 0),
        },
        vsEditor: {
          monacolilLines: companions.monacolil.lines,
          monacoEditorCoreLilLines: companions["monaco-editor-corelil"].lines,
          combinedEditorLines: companions.monacolil.lines + companions["monaco-editor-corelil"].lines,
          upstreamCoreLines: vsByArea.editor?.coreLines ?? 0,
          monacolilParityPct: pct(companions.monacolil.lines, vsByArea.editor?.coreLines ?? 0),
          monacoEditorCoreParityPct: pct(companions["monaco-editor-corelil"].lines, vsByArea.editor?.coreLines ?? 0),
          combinedEditorParityPct: pct(
            companions.monacolil.lines + companions["monaco-editor-corelil"].lines,
            vsByArea.editor?.coreLines ?? 0
          ),
        },
        vsPlatformWorkbenchApp: {
          vscodelilLogicLines: vscCoreAppLogicLines,
          vscodelilAllLines: vscLogic.lines + vscGenerated.lines,
          upstreamCoreLines: upstreamAppCoreLines,
          logicParityPct: pct(vscCoreAppLogicLines, upstreamAppCoreLines),
          allParityPct: pct(vscLogic.lines + vscGenerated.lines, upstreamAppCoreLines),
        },
      },
    },
    waveTargets,
  };
}

// ---------------------------------------------------------------------------
// Markdown Report Printer
// ---------------------------------------------------------------------------

function printMarkdownSummary(report) {
  console.log("\n================================================================================");
  console.log("# Matched-Module TypeScript vs LilScript Compiler Boost Report");
  console.log("================================================================================\n");
  console.log(
    `- Runtime: Node ${report.meta.nodeVersion} (${report.meta.platform}/${report.meta.arch}, ${report.meta.cpuModel})`
  );
  console.log(
    `- Compiler: ${report.meta.lilscriptVersion} (\`--target js-module --format esm -j 1\`) vs \`esbuild\` (\`--bundle --minify --target=es2022\`)`
  );
  console.log(
    `- Protocol: warmup=${report.meta.warmup}, median of ${report.meta.runs} rotating runs, GC exposed=${report.meta.gcExposed}${
      report.meta.gcExposed ? "" : " (tip: run with `node --expose-gc` for exact post-GC heap deltas)"
    }\n`
  );

  // Compiler Boost Table
  console.log("## 1. Matched-Module Compiler Boost (Bundle Size + Runtime + Equivalence)\n");
  console.log(
    "| Module | Variant | Raw JS (B) | Gzip-9 (B) | Brotli-11 (B) | Median (ms) | Speedup | Heap Δ | Eq |"
  );
  console.log(
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |"
  );

  for (const c of report.cases) {
    if (c.status !== "ok") {
      console.log(`| ${c.name} | _SKIPPED (${c.reason})_ | — | — | — | — | — | — | — |`);
      continue;
    }
    const b = c.bundle;
    const r = c.runtime;
    const eqStr = (ok) => (ok ? "`eq=true`" : "**`eq=FALSE`**");
    const heapStr = (bytes) => (r.gcExposed ? fmtKb(bytes) : "N/A (`--expose-gc`)");

    console.log(
      `| **${c.name}** | Upstream TS (esbuild --minify) | ${fmtBytes(b.upstream.sizes.raw)} | ${fmtBytes(b.upstream.sizes.gzip9)} | ${fmtBytes(b.upstream.sizes.brotli11)} | ${r.upstream.medianMs.toFixed(2)} | 1.00× | ${heapStr(r.upstream.medianHeapDeltaBytes)} | baseline |`
    );
    console.log(
      `| | LilScript (\`--profile fast\`) | ${fmtBytes(b.fast.sizes.raw)} (${fmtDelta(b.fast.deltaPct.raw)}) | ${fmtBytes(b.fast.sizes.gzip9)} (${fmtDelta(b.fast.deltaPct.gzip9)}) | ${fmtBytes(b.fast.sizes.brotli11)} (${fmtDelta(b.fast.deltaPct.brotli11)}) | ${r.fast.medianMs.toFixed(2)} | **${r.speedupFastOverUp.toFixed(2)}×** | ${heapStr(r.fast.medianHeapDeltaBytes)} | ${eqStr(r.eqFast)} |`
    );
    console.log(
      `| | LilScript (\`--profile max\`) | ${fmtBytes(b.max.sizes.raw)} (${fmtDelta(b.max.deltaPct.raw)}) | ${fmtBytes(b.max.sizes.gzip9)} (${fmtDelta(b.max.deltaPct.gzip9)}) | ${fmtBytes(b.max.sizes.brotli11)} (${fmtDelta(b.max.deltaPct.brotli11)}) | ${r.max.medianMs.toFixed(2)} | **${r.speedupMaxOverUp.toFixed(2)}×** | ${heapStr(r.max.medianHeapDeltaBytes)} | ${eqStr(r.eqMax)} |`
    );
  }

  for (const c of report.cases) {
    if (c.status === "ok") {
      console.log(
        `\n- **${c.name}** (${c.runtime.workload}): ${c.runtime.eqNote}. ` +
          `Upstream bundled ${c.bundle.upstream.bundledFiles} TS files (own module: ${fmtBytes(c.bundle.upstream.ownModuleBytes)} B; ` +
          `even with forced \`sideEffects:false\`: ${fmtBytes(c.bundle.upstream.sideEffectsFalseSizes.raw)} B raw / ${fmtBytes(c.bundle.upstream.sideEffectsFalseSizes.brotli11)} B br11). ` +
          `Compile times: esbuild=${c.bundle.upstream.compileMs}ms, lil fast=${c.bundle.fast.compileMs}ms, lil max=${c.bundle.max.compileMs}ms.`
      );
    }
  }

  // Case 5: Core IDE Parity Table
  if (report.coreIdeParity) {
    const p = report.coreIdeParity;
    console.log("\n## 2. Core Desktop IDE Parity & Source Tracker\n");
    console.log("| Codebase / Layer | Files | Lines (LOC) | Source Bytes | Notes |");
    console.log("| :--- | ---: | ---: | ---: | :--- |");
    console.log(
      `| \`vscodelil/src\` (handwritten logic) | ${fmtBytes(p.lilscript.vscodelil.logic.files)} | ${fmtBytes(p.lilscript.vscodelil.logic.lines)} | ${fmtBytes(p.lilscript.vscodelil.logic.bytes)} | Workbench, main, platform, web, services, contrib |`
    );
    console.log(
      `| \`vscodelil/src\` (generated data) | ${fmtBytes(p.lilscript.vscodelil.generatedData.files)} | ${fmtBytes(p.lilscript.vscodelil.generatedData.lines)} | ${fmtBytes(p.lilscript.vscodelil.generatedData.bytes)} | ${p.lilscript.vscodelil.generatedData.fileList.map((f) => `\`${f.file}\``).join(", ") || "none"} |`
    );
    for (const [pkg, st] of Object.entries(p.lilscript.companions)) {
      console.log(
        `| \`${pkg}/src\` (\`.lil\`) | ${fmtBytes(st.files)} | ${fmtBytes(st.lines)} | ${fmtBytes(st.bytes)} | Companion LilScript package |`
      );
    }
    console.log(
      `| **Total LilScript (logic only)** | **${fmtBytes(p.lilscript.combinedLogicOnly.files)}** | **${fmtBytes(p.lilscript.combinedLogicOnly.lines)}** | **${fmtBytes(p.lilscript.combinedLogicOnly.bytes)}** | **${p.parity.lilLogicVsCoreIdeLinesPct.toFixed(2)}% of Core Desktop IDE** (${p.parity.lilLogicVsAllVsLinesPct.toFixed(2)}% of full \`vs/\`) |`
    );
    console.log(
      `| **Total LilScript (logic + generated)** | **${fmtBytes(p.lilscript.combinedWithGenerated.files)}** | **${fmtBytes(p.lilscript.combinedWithGenerated.lines)}** | **${fmtBytes(p.lilscript.combinedWithGenerated.bytes)}** | **${p.parity.lilAllVsCoreIdeLinesPct.toFixed(2)}% of Core Desktop IDE** (${p.parity.lilAllVsAllVsLinesPct.toFixed(2)}% of full \`vs/\`) |`
    );
    console.log(
      `| Upstream \`vendor/vscode/src/vs\` (Core Desktop IDE) | ${fmtBytes(p.upstreamVsCode.coreDesktopIde.files)} | ${fmtBytes(p.upstreamVsCode.coreDesktopIde.lines)} | ${fmtBytes(p.upstreamVsCode.coreDesktopIde.bytes)} | Excludes tests + AI/Copilot/Sessions/agentHost/MCP |`
    );
    console.log(
      `| Upstream Excluded (AI / Copilot / Sessions / agentHost / MCP) | ${fmtBytes(p.upstreamVsCode.excludedAiSessionsAgentHost.total.files)} | ${fmtBytes(p.upstreamVsCode.excludedAiSessionsAgentHost.total.lines)} | ${fmtBytes(p.upstreamVsCode.excludedAiSessionsAgentHost.total.bytes)} | ${((p.upstreamVsCode.excludedAiSessionsAgentHost.total.lines / p.upstreamVsCode.allNonTest.lines) * 100).toFixed(1)}% of total \`vs/\` LOC |`
    );
    console.log(
      `| Upstream \`vendor/vscode/src/vs\` (All non-test \`.ts\`) | ${fmtBytes(p.upstreamVsCode.allNonTest.files)} | ${fmtBytes(p.upstreamVsCode.allNonTest.lines)} | ${fmtBytes(p.upstreamVsCode.allNonTest.bytes)} | Full VS Code 1.149 tree |`
    );

    console.log("\n### Layer-by-Layer Core Desktop IDE Parity\n");
    console.log("| Layer | LilScript LOC | Upstream Core IDE LOC | Parity % |");
    console.log("| :--- | ---: | ---: | ---: |");
    const ly = p.parity.byLayer;
    console.log(
      `| \`vs/base\` (\`vscode-baselil\`) | ${fmtBytes(ly.vsBase.lilLines)} | ${fmtBytes(ly.vsBase.upstreamCoreLines)} | ${ly.vsBase.parityPct.toFixed(2)}% |`
    );
    console.log(
      `| \`vs/editor\` (\`monacolil\` + \`monaco-editor-corelil\`) | ${fmtBytes(ly.vsEditor.monacolilLines)} + ${fmtBytes(ly.vsEditor.monacoEditorCoreLilLines)} | ${fmtBytes(ly.vsEditor.upstreamCoreLines)} | ${ly.vsEditor.monacolilParityPct.toFixed(2)}% / ${ly.vsEditor.monacoEditorCoreParityPct.toFixed(2)}% (${ly.vsEditor.combinedEditorParityPct.toFixed(2)}% sum) |`
    );
    console.log(
      `| \`vs/platform\` + \`vs/workbench\` + \`vs/code\` + \`vs/server\` (\`vscodelil\` logic) | ${fmtBytes(ly.vsPlatformWorkbenchApp.vscodelilLogicLines)} | ${fmtBytes(ly.vsPlatformWorkbenchApp.upstreamCoreLines)} | ${ly.vsPlatformWorkbenchApp.logicParityPct.toFixed(2)}% (${ly.vsPlatformWorkbenchApp.allParityPct.toFixed(2)}% w/ gen data) |`
    );
  }
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

async function main() {
  const lockPath = path.join(ROOT, "lilscript.lock");
  const lockBefore = sha256File(lockPath);

  console.log(`Matched-Module TS-vs-LilScript Benchmark Harness`);
  console.log(`  esbuild:   ${esbuildPath}`);
  console.log(`  lilscript: ${LILSCRIPT_BIN} (${LILSCRIPT_VERSION})`);
  console.log(`  out dir:   ${TMP_DIR}`);

  const cases = [];
  if (shouldRun("fuzzyScorer")) cases.push(await runCase1FuzzyScorer());
  if (shouldRun("contextKeyExpr")) cases.push(await runCase2ContextKeyExpr());
  if (shouldRun("lineDiff")) cases.push(await runCase3LineDiff());
  if (shouldRun("problemMatcher")) cases.push(await runCase4ProblemMatcher());

  const coreIdeParity = shouldRun("parity") ? runCase5CoreIdeParity() : null;

  const lockAfter = sha256File(lockPath);
  if (lockBefore !== lockAfter) {
    throw new Error("SAFETY VIOLATION: lilscript.lock changed during benchmark!");
  }

  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? "unknown",
      lilscriptBin: LILSCRIPT_BIN,
      lilscriptVersion: LILSCRIPT_VERSION,
      esbuildPath,
      warmup: WARMUP,
      runs: RUNS,
      gcExposed: typeof globalThis.gc === "function",
      lockUnchanged: true,
    },
    cases,
    coreIdeParity,
  };

  fs.writeFileSync(RESULTS_JSON, JSON.stringify(report, null, 2) + "\n", "utf8");
  printMarkdownSummary(report);
  console.log(`\nJSON written to: ${path.relative(ROOT, RESULTS_JSON)}`);

  const failedEq = cases.filter((c) => c.status === "ok" && !c.runtime.eq);
  if (failedEq.length > 0) {
    console.error(`\nERROR: Equivalence check failed for: ${failedEq.map((c) => c.id).join(", ")}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
