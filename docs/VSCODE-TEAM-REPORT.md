# Technical Report for the VS Code Team: Compiling VS Code Subsystems & Workbench with LilScript

**Date:** November 2026  
**Environment:** Apple M3 Pro (`darwin-arm64`), Node `v26.13.0`, Electron `43.8.12`, LilScript `0.1.0`, `esbuild`, `terser`  
**Targets Compared:** `Code - LilScript` (`v1.149.0`, [yeargun/vscodelil](https://github.com/yeargun/vscodelil)) vs `/Applications/Visual Studio Code.app` (`v1.148.0`) & vendored `vscode` master (`4d934bdc`)  
**Interactive Web Version:** [https://yeargun.github.io/vscodelil/](https://yeargun.github.io/vscodelil/) · **Live Web Workbench:** [https://yeargun.github.io/vscodelil/web/](https://yeargun.github.io/vscodelil/web/)

---

## Executive Summary (No Hype, Three Honest Layers)

We re-implemented 14 of VS Code's core JS/TS dependencies plus ~25% of VS Code's non-AI Core Desktop IDE in **[LilScript](https://github.com/yeargun/lilscript)** — keeping the **same native, Rust, and WASM components** as upstream VS Code (`Electron`, official `@vscode/ripgrep` `15.0.0`, identical `onig.wasm`) and preserving **full plain-JavaScript / VS Code extension interoperability** (`require('vscode')`, ESM extensions, sandboxed webviews, and browser ESM interop so existing JS packages and Microsoft's AI/Copilot extensions can coexist untouched).

Because naive full-app comparisons easily confuse **compiler output**, **data-structure redesign**, and **missing feature scope**, this report strictly separates all three:

| Layer | What Changed | Measured Result (All `eq=true`) | What Actually Caused It |
|---|---|---|---|
| **1. Pure Compiler** *(identical line-for-line code & drop-in npm APIs)* | Compiler only: `LilScript` vs `TS + esbuild` / `terser` | **-8% to -28% JS size** (`-25.2% raw / -25.3% Br11` across 14 libraries; `-11.8% raw / -8.6% Br11` on identical OOP AST code) · **1.0× to 1.76× faster** | Sound automatic property mangling, class-to-plain-object flattening, method devirtualization, enum/primitive folding. |
| **2. Idiomatic Primitives & Data Structures** *(same specs, redesigned internals)* | Replaced JS AST class graphs, string-typed state & `O(N)` buffer copies with flat `int[]`/`Int32Array` arenas, `enum`, `flags enum`, `struct` | **ContextKey:** `5.47×` faster, `-48%` own bytes, `-25%` heap · **ProblemMatcher (sync):** `2.10×` faster, `-48%` own bytes · **FuzzyScorer:** `1.81×` faster · **100K-line open:** `43.5 ms` vs `176–181 ms` | Mostly data-structure and algorithm choices that LilScript's type system encourages (and could also be adopted in TypeScript!). |
| **3. App Boot, RAM & Progressive Loading** *(Core Desktop IDE + Web)* | Lighter eager startup surface + on-demand feature/process activation (**currently 22.8% logic / 25.1% w/ generated settings** of non-AI `vendor/vscode`) | **Cold boot:** `565–622 ms` vs `1,963–2,092 ms` (`3.2×–3.7×`) · **Idle footprint:** `192–204 MB` vs `971–1,234 MB` (`4.8×–6.4×`) · **51 tabs V8 heap:** `19.7 MB` vs `161.1 MB` | Partly smaller current scope (~25% of non-AI Core IDE), **and** partly eliminating VS Code's eager `24.26 MiB` monolithic bundle + eager 9-process fan-out at boot. |

**Key takeaway for the VS Code team:** You do not need to rewrite VS Code in another language to capture most of these wins, and LilScript is not a magical 10× compiler. Instead, our measurements pinpoint **four concrete engineering opportunities** — two in **startup/bundling architecture** and two in **compiler/data-layout discipline** — that directly move cold boot, idle memory, and large-file responsiveness while keeping the entire JS/extension/Copilot ecosystem intact.

---

## 1. Layer 1 — Pure Compiler Capabilities (Zero Algorithm Changes)

To isolate what LilScript's compiler does *without* confounding algorithmic edits, we ran two controlled tests:

### 1A. 100% Line-for-Line Identical Benchmarks (`TS + esbuild` / `terser` vs `LilScript`)

Zero logic changes, identical classes, identical loops, identical outputs (`eq=true`):

#### Bench A — Exact VS Code `MyersDiffAlgorithm` (`SnakePath`, `FastInt32Array`, `FastArrayNegativeIndices`, `OffsetRange`, `SequenceDiff`)
| Compiler | Raw JS | Brotli-11 | Median Runtime |
|---|---:|---:|---:|
| `TS + esbuild --minify` | 1,940 B | 741 B | ~2.2 ms |
| `TS + terser (passes=3)` | 1,969 B (+1.5%) | 731 B (-1.3%) | 2.46 ms |
| `TS + terser (manual unsafe prop-mangle)` | **1,652 B (-14.8%)** | **667 B (-10.0%)** | **1.58 ms** |
| `LilScript (--profile fast)` | 1,785 B (-8.0%) | 748 B (+0.9%) | 1.92 ms |
| `LilScript (--profile max)` | 1,769 B (-8.8%) | 744 B (+0.4%) | 1.71 ms |
| `LilScript (--effort 16)` | 1,764 B (-9.1%) | 739 B (-0.3%) | 3.09 ms |

#### Bench B — Identical OOP AST Parser & Evaluator (`enum ExprKind`, `class Expr`, `class Parser` · 2,000 parses + 50,000 evals)
| Compiler | Raw JS | Brotli-11 | Median Runtime |
|---|---:|---:|---:|
| `TS + esbuild --minify` | 3,002 B | 782 B | 9.78 ms (1.00×) |
| `TS + terser (passes=3)` | 3,031 B (+1.0%) | 785 B (+0.4%) | 8.68 ms (1.13×) |
| `TS + terser (manual unsafe prop-mangle)` | 2,711 B (-9.7%) | 736 B (-5.9%) | 9.91 ms (0.99×) |
| `LilScript (--profile fast)` | 2,656 B (-11.5%) | 725 B (-7.3%) | **5.54 ms (1.76×)** |
| `LilScript (--profile max)` | 2,654 B (-11.6%) | 724 B (-7.4%) | 7.33 ms (1.33×) |
| `LilScript (--effort 16)` | **2,648 B (-11.8%)** | **715 B (-8.6%)** | 7.05 ms (1.39×) |

**What this proves — including LilScript's own compiler gaps:**
- On **OOP/class-heavy code** (Bench B), LilScript eliminates every `class` declaration, lowers instances to monomorphic plain object literals, devirtualizes methods into flat module functions, and **soundly mangles private properties automatically** — beating even `terser` with a hand-written unsafe property-mangling regex on both size (`-11.8% raw / -8.6% Br11`) and runtime (`1.33×–1.76×`).
- On **tight numeric loops** (Bench A), LilScript exposed two compiler weaknesses we did not hide: (1) two-step object initialization (`u={...}, init(u,...), u`) plus frequent `|0` casts cost ~72 B of Brotli vs manual `terser --mangle-props`; (2) casting a class through `as JsValue` conservatively disables property mangling on that class.

### 1B. All 14 High-Parity Drop-In NPM Libraries (Identical Public APIs, `eq=true`)

JS-only minified bytes (WASM/native binaries strictly separated), alternating warmed-up Node runs:

| # | Package vs Upstream | Lil JS Raw / Br11 | Upstream Min JS Raw / Br11 | JS Δ Raw / Br11 | Runtime (`eq=true`) | Speedup |
|---:|---|---:|---:|---:|---:|---:|
| 1 | `vscode-baselil` *(56 matched `vs/base` modules)* | 817.3 / 181.1 KB | 797.8 / 190.1 KB | +2.4% / **-4.7%** | 29.19 vs 30.06 ms | **1.03×** |
| 2 | `xtermlil` *(Browser / Headless)* | 180.9 / 41.4 KB *(147.8 / 32.6)* | 344.9 / 70.8 KB *(139.2 / 28.9)* | **-47.5% / -41.6%** *(+6.2% / +12.8%)* | 6.49 vs 6.89 ms | **1.06×** |
| 3 | `vscode-textmatelil` vs `9.3.2` | 49.7 / 14.0 KB | 61.2 / 15.1 KB | **-18.8% / -7.4%** | 43.39 vs 43.88 ms | **1.01×** |
| 4 | `vscode-onigurumalil` vs `1.7.0` *(identical `onig.wasm`)* | 8.6 / 2.9 KB | 11.7 / 3.9 KB | **-26.3% / -26.8%** | 9.06 vs 8.99 ms | 0.99× |
| 5 | `markedlil` vs `18.0.10` | 35.9 / 8.8 KB | 43.0 / 11.9 KB | **-16.6% / -26.0%** | 94.01 vs 126.91 ms | **1.35×** |
| 6 | `dompurifylil` vs `3.4.18` | 29.1 / 9.6 KB | 29.3 / 10.4 KB | -0.7% / **-8.5%** | 297.14 vs 319.85 ms | **1.08×** |
| 7 | `jsonc-parserlil` vs `3.3.1` | 18.5 / 5.5 KB | 20.0 / 6.0 KB | **-7.7% / -7.4%** | 188.09 vs 224.76 ms | **1.20×** |
| 8 | `minimistlil` vs `1.2.8` | 3.7 / 1.5 KB | 3.4 / 1.3 KB | +11.0% / +16.3% | 144.77 vs 151.19 ms | **1.04×** |
| 9 | `iconv-lite-umdlil` vs `0.7.1` | 277.5 / 100.6 KB | 298.0 / 107.3 KB | **-6.9% / -6.3%** | 107.44 vs 129.44 ms | **1.21×** |
| 10 | `jschardetlil` vs `3.1.4` *(redesigned packed tables)* | 46.9 / 11.1 KB | 341.7 / 84.2 KB | **-86.3% / -86.9%** | 95.69 vs 156.80 ms | **1.64×** |
| 11 | `yauzllil` vs `3.4.0` (+`pend`) | 22.6 / 6.9 KB | 24.3 / 7.5 KB | **-6.9% / -7.5%** | 13.12 vs 22.86 ms | **1.74×** |
| 12 | `yazllil` vs `2.5.1` (+`buffer-crc32`) | 11.3 / 3.8 KB | 15.6 / 5.3 KB | **-27.5% / -28.1%** | 6.27 vs 13.00 ms | **2.08×** |
| 13 | `node-ptylil` *(Unix)* vs `1.2.0-beta.18` | 7.1 / 2.6 KB *(native 73.4 vs 86.9 KB)* | 11.3 / 3.4 KB | **-36.8% / -23.8%** | 7.84 vs 6.13 ms spawn *(44.2 vs 46.3 stream)* | 0.78× spawn / **1.05×** stream |
| 14 | `parcel-watcherlil` vs `2.5.6` | 8.9 / 3.1 KB *(native 0 B vs 326.1 KB)* | 26.7 / 8.8 KB | **-66.9% / -64.7%** | 2.13 vs 7.90 ms diff *(62.2 vs 69.0 watch)* | **3.72×** / **1.11×** |
| **Σ** | **14 High-Parity Libraries Combined** | **1,518.2 / 447.2 KB** | **2,029.0 / 598.4 KB** | **-25.2% / -25.3%** | — | **1.0× – 2.1×** |

*(Partial-scope note: `monacolil` is excluded from the Σ total because it is a partial Monaco namespace (`240.2 KB` vs `2,637.9 KB` `editor.api`), its CSS is `+48%` larger than upstream (`518` vs `350 KB`), and its raw 100K-line `applyEdits` had a `225.6 ms` vs `1.20 ms` regression that we patched in `vscodelil` down to `6.08 ms`.)*

---

## 2. Layer 2 — Data-Structure & Hot-Path Redesign (Forensic Equal-Work Audit)

When porting core VS Code subsystems in Wave 1 (`contextKeyExpr`, `lineDiff`, `problemMatcher`, `fuzzyScorer`), we intentionally replaced JS object graphs and string-keyed state with flat `int[]`/`Int32Array` arenas and `enum`s. We also audited our own benchmark harness to remove two traps that inflate naive standalone comparisons:
1. **Shared `vs/base` double-counting**: Bundling one upstream `.ts` file standalone pulls `27–147 KB` of shared `vs/base/common/{strings,path,event}` that VS Code amortizes once across the app. Below we report **own-subsystem bytes only**.
2. **Equal-work verification**: Upstream `DefaultLinesDiffComputer.computeDiff` runs full intra-line character refinement (`refineDiff`), whereas our `computeLineDiff` only computes line-level Myers; upstream `ProblemMatcher.handle` returns an async `Promise<URI>`.

| VS Code Subsystem | Own-Subsystem Min JS (Lil vs Upstream TS) | Equal-Work Runtime (Lil vs Upstream TS) | Honest Attribution |
|---|---:|---:|---|
| **ContextKey Expr** (`contextKeyExpr.lil` vs `contextkey.ts + scanner.ts`) | **12.7 KB** vs 24.5 KB (**-48%**) | **7.4 ms** vs 40.4 ms (**5.47×**, `-25%` heap, `eq=true` 50K evals) | Flat `int[]` AST arena replacing ~15 AST class allocations + omitting `RawContextKey`/`substituteConstants`/`map`. |
| **Problem Matcher** (`problemMatcher.lil` vs `problemMatcher.ts`) | **14.6 KB** vs 28.5 KB (**-48%**) | **2.16 ms** vs 4.53 ms (**2.10×**, sync-only `$tsc` 5K lines) | Flat int capture-group indices vs object lookups; size win mostly omits JSON Schema validation metadata. |
| **Fuzzy Scorer** (`fuzzyScorer.lil` vs `fuzzyScorer.ts`) | 8.8 KB vs **6.0 KB** (+46% w/ inline helpers) | **40.7 ms** vs 73.5 ms (**1.81×**, `eq=true` 30K pairs) | Zero-alloc ASCII subsequence reject before `toLowerCase()` + direct fields vs generic `IItemAccessor` callbacks. |
| **Line-Only Myers Diff** (`lineDiff.lil` vs `myersDiffAlgorithm.ts + lineSequence.ts`) | **6.8 KB** vs 9.0 KB (**-24%**) | 3.30 ms vs **3.01 ms** (**0.91×**) | **Parity / slightly slower once work is equalized** (full `DefaultLinesDiffComputer` own code w/ char refinement + move detection is `29.0 KB`). |

---

## 3. Layer 3 — Full IDE Cold Boot, RAM, Heavy Editing & Progressive Enhancement

### Honest Scope Disclosure First
Upstream `vendor/vscode/src/vs/` (v1.149, excl. tests) contains **8,367 TS files / 2,420,645 LOC**:
- **Excluded (AI / Copilot / Sessions / agentHost / MCP):** 4,212 files / **1,147,836 LOC** (47.4% of `vs/`). We do **not** rewrite these — our goal is for Microsoft's AI/Copilot extensions and third-party JS extensions to run alongside a lighter core via `require('vscode')` / ESM interop.
- **Core Desktop IDE (`vendor/vscode` non-AI):** 4,155 files / **1,272,809 LOC**.
- **Current LilScript Core IDE Coverage:** `vscodelil/src` (109 files, `67.0K` logic + `29.1K` generated settings registry) + `vscode-baselil` (`24.0K`) + `monacolil` (`147.4K`) + `monaco-editor-corelil` (`33.7K`) + `xtermlil` (`17.8K`) = **289.9K logic LOC (22.8%) / 319.0K total (25.1%)**.

**What is currently implemented & E2E verified (21/21 packaged `.app` Desktop E2E + 8/8 pure-browser Chromium Web E2E, `0` console errors):** Workbench layout/themes/settings/keybindings, Explorer + Outline + Timeline + Local History + Working Copy Backup, Search (official Rust `@vscode/ripgrep` `15.0.0`), Git SCM, Integrated Terminal (`xtermlil` + `node-ptylil`), TextMate + Oniguruma WASM (28 official `.tmLanguage.json` grammars), Markdown Preview (`markedlil` + `dompurifylil`), 3-Way Merge Editor + Multi-Diff Editor, Real DAP Debug Engine + built-in Node Inspector-to-DAP Adapter + Interactive Debug Console, Tasks Runner + Problem Matchers, Real Extension Host (`require('vscode')` + ESM + sandboxed Webviews + VSIX install/uninstall), and Browser Web Workbench (`out/web/`).

**Major Core IDE subsystems NOT yet ported (~75% remaining):** Notebooks (`67K`), `terminalContrib` (`43K`), Testing view (`22K`), BrowserView (`16K`), Comments (`12K`), full `vs/workbench/api` Language Feature Providers (`tsserver`/LSP bridge), Remote SSH/WSL/Tunnels, and ~75 smaller `contrib/*` & `vs/platform/*` modules.

### Measured Full-IDE Comparison (Apple M3 Pro · Packaged `Code - LilScript.app` vs `Visual Studio Code.app`)

| Workload / Metric | Code - LilScript | Original VS Code | Delta / Note |
|---|---:|---:|---|
| **Cold Start (`--disable-extensions`, median of 3)** | **622.3 ms** | 1,962.6 ms | **3.15× faster** |
| **Cold Start (Full IDE w/ ExtHost)** | **565.3 ms** | 2,091.9 ms | **3.70× faster** |
| **Idle Physical Footprint (`--disable-extensions`)** | **191.9 MB** (4 procs, `8.5 MB` V8 heap) | 1,234.0 MB (9 procs, `81.5 MB` V8 heap) | **6.4× less footprint** |
| **Idle Physical Footprint (Full IDE)** | **204.0 MB** (5 procs, `8.5 MB` V8 heap) | 971.0 MB (9 procs, `74.8 MB` V8 heap) | **4.8× less footprint** |
| **100,000-Line TS Open (`2.79 MB`)** | **43.5 ms** (`+13.5 MB` heap, `20.4 MB` total) | 176.1–181.1 ms (`107.8–146.4 MB` total) | **~4.1× faster** *(VS Code also spawns `tsserver`)* |
| **100K-Line Wheel Scroll (60 ticks)** | **24.1 ms/frame (41.4 FPS, max 30.8 ms, 4,740 lines)** | 25.7–48.8 ms/frame (20.5–38.9 FPS, max 52.7–573.9 ms, 170 lines) | Higher FPS, lower tail jank |
| **100K-Line Typing Latency (30 keys)** | 16.21 ms p50 (`17.30 ms` avg) | **13.36 ms p50** (`13.52 ms` avg) | **VS Code wins by ~2.8 ms p50** |
| **Open 50 Tabs Simultaneously** | **893.4 ms** (`17.9 ms/tab`) | 1,340.4 ms (`26.8 ms/tab`) | **1.50× faster** |
| **RAM at 51 Simultaneous Open Tabs** | **1,206 MB footprint / 19.7 MB V8 heap** (5 procs) | 2,329 MB footprint / 161.1 MB V8 heap (12 procs) | **8.2× less V8 heap** |
| **30 Rapid Tab Switches (51 tabs open)** | **24.5 ms p50 / 27.4 ms p95** | 52.9 ms p50 / 335.2 ms p95 | **2.16× p50 / 12.2× p95** |
| **501-File Workspace Search UI** | **364.5 ms** | 371.8 ms | Parity *(same Rust `@vscode/ripgrep`)* |
| **501-File Quick Open UI** | **57.7 ms** | 81.7 ms | **1.42× faster** |
| **Browser Web Workbench Cold HTTP Load** | **81.5 ms** ready · **1.29–1.44 MiB** Br11 wire · `7.0–17.8 MiB` heap | Desktop-only binary compared | Native JS ESM ↔ LilScript interop verified |

---

## 4. Concrete Recommendations for the VS Code Team

Even accounting for our smaller feature scope (~25% of Core IDE), **original VS Code's `--disable-extensions` baseline (`1,963 ms` boot, `1,234 MB` footprint, 9 processes, `24.26 MiB` eager renderer bundle)** shows significant structural overhead that progressive enhancement can address directly:

1. **Code-split `workbench.desktop.main.js` (`24.26 MiB`) by view/contribution activation**: Today `workbench.common.main.ts` and `workbench.desktop.main.ts` eagerly import all 105 `contrib/*` directories (including 621K LOC of Chat/Sessions/MCP, 67K Notebooks, 34K Debug, 22K Testing, 16K Tasks, 8.5K Merge Editor) into a single synchronous parse/eval chunk at startup. Moving non-visible views and editors behind dynamic `import()` chunks keyed off command/view activation would shrink initial parse/compile time and V8 bytecode footprint dramatically without removing any feature.
2. **Defer non-essential utility processes until first use**: Even with `--disable-extensions`, VS Code spawns 9 processes at idle (`sharedProcess`, `ptyHost`, `fileWatcher`, helpers). Spawning `ptyHost` only when the first terminal opens and delaying background services until after the first editor paint directly lowers cold boot and idle footprint.
3. **Flatten hot-path metadata structures**: Replacing class-per-node `ContextKeyExpr` trees with flat typed-array arenas (`Int32Array` + interned keys) cut parse+eval time **5.47×** and heap **25%** on identical 50,000-evaluation workloads; replacing `O(N)` full-buffer `getValue()`/`split("\n")` paths on >5,000-line files eliminated our `198 ms → 43.5 ms` open stall and `225 ms → 6.1 ms` `applyEdits` stall.
4. **Explore sound internal property mangling & class devirtualization**: Internal `vs/` modules that never cross the public `vscode` extension API boundary represent >90% of VS Code's JS payload. As LilScript's controlled OOP AST benchmark demonstrates, sound whole-program property mangling + method devirtualization yields **~10%–25% smaller JS and ~1.1×–1.7× faster OOP hot paths** with zero semantic changes — while keeping `require('vscode')`, ESM extensions, and Copilot 100% compatible at the boundary.

---

## 5. Reproducibility

All benchmarks and tests run directly from [yeargun/vscodelil](https://github.com/yeargun/vscodelil):

```bash
# Build Desktop & Browser Web Workbench
node scripts/build.mjs --profile fast --no-lock
node scripts/build-web.mjs --profile fast --no-lock

# Run 21 Desktop E2E + 8 pure-browser Chromium Web E2E tests
node test/e2e.mjs
node test/web-e2e.mjs

# Run matched-module TS-vs-LilScript benchmark (esbuild --minify vs LilScript fast & max)
node --expose-gc scripts/bench-ts-vs-lil.mjs
```
