# We Compiled Core VS Code Subsystems with LilScript — Here Is What Actually Got Faster (and What Didn't)

Every few months someone publishes a "10× smaller, 20× faster than VS Code" benchmark that quietly leaves out 95% of VS Code, skips half the work in the inner loop, and credits a compiler for what was actually a rewrite.

We wanted the **real** answer.

Over the last few days we ported 14 of VS Code's core JS/TS libraries and ~25% of VS Code's non-AI Core Desktop IDE into **[LilScript](https://github.com/yeargun/lilscript)** (`Code - LilScript`, [yeargun/vscodelil](https://github.com/yeargun/vscodelil)), keeping the **exact same native, Rust, and WASM components** as VS Code (`Electron`, official `@vscode/ripgrep` `15.0.0`, identical `onig.wasm`) and keeping **plain JavaScript modules, `require('vscode')` extensions, and webviews working natively** so Copilot and existing extensions can coexist with it.

Then we audited our own benchmarks brutally — and caught ourselves where our early numbers looked too good to be true. Here is the clean, separated breakdown of what **LilScript's compiler** actually does, what **data-structure redesign** does, and what **progressive loading** reveals about VS Code's cold boot.

---

## 1. What LilScript's Compiler Actually Does on *Identical* Code

If you change the algorithm *and* the compiler at the same time, you haven't proved anything about the compiler.

So we ran a **100% line-for-line identical** test — same classes, same loops, same data structures, zero missing features, verified `eq=true` — compiling identical source with `TypeScript + esbuild`, `TypeScript + terser`, `TypeScript + terser` (with a manual, unsafe property-mangling regex), and `LilScript` (`--profile fast`, `--profile max`, `--effort 16`).

On an identical **OOP AST Parser & Evaluator** (`enum ExprKind`, `class Expr`, `class Parser` — 2,000 parses + 50,000 evaluations):

| Compiler | Raw JS | Brotli-11 | Median Runtime |
|---|---:|---:|---:|
| `TS + esbuild --minify` | 3,002 B | 782 B | 9.78 ms (1.00×) |
| `TS + terser (passes=3)` | 3,031 B (+1.0%) | 785 B (+0.4%) | 8.68 ms (1.13×) |
| `TS + terser (manual unsafe prop-mangle)` | 2,711 B (-9.7%) | 736 B (-5.9%) | 9.91 ms (0.99×) |
| **`LilScript (--profile fast)`** | 2,656 B (-11.5%) | 725 B (-7.3%) | **5.54 ms (1.76×)** |
| **`LilScript (--effort 16)`** | **2,648 B (-11.8%)** | **715 B (-8.6%)** | **7.05 ms (1.39×)** |

Why did identical code get both smaller and up to **1.76× faster**? Because LilScript compiles statically typed classes into **primitive-friendly JavaScript**:
- All internal `class` declarations disappear into monomorphic plain object literals (`{a:..., b:...}`).
- Every private property is **soundly mangled** to 1-letter keys automatically (no brittle regexes).
- Methods are **devirtualized** into flat module functions (`f(obj, x)` instead of prototype dispatch), and closed sets (`enum`, `flags enum`) compile straight to integer tags.

Across **14 complete drop-in npm libraries** (`vscode-baselil`, `xtermlil`, `vscode-textmatelil`, `vscode-onigurumalil`, `markedlil`, `dompurifylil`, `jsonc-parserlil`, `minimistlil`, `iconv-lite-umdlil`, `jschardetlil`, `yauzllil`, `yazllil`, `node-ptylil`, `parcel-watcherlil`) with identical public APIs and strict output equivalence (`eq=true`), the combined minified JS is **-25.2% raw / -25.3% Brotli** (`1,518 KB` vs `2,029 KB`) and **1.0× to 2.1× faster** (for instance, `marked` `-16.6% / 1.35×`, `jsonc-parser` `-7.7% / 1.20×`, `yazl` `-27.5% / 2.08×`, and 56 matched `vs/base` modules at `-4.7%` Brotli / `1.03×`).

**Where LilScript did *not* win yet:** On a tiny, 100% identical port of VS Code's `MyersDiffAlgorithm` (`1.9 KB`), LilScript's two-step object initializers (`u={...}, init(u,...), u`) and aggressive `|0` casts left it at `739 B` Brotli vs `667 B` for manual `terser --mangle-props`, and escaping a class through `as JsValue` disabled property mangling on that class. Good compiler benchmarks show the warts too.

---

## 2. Going Beyond Identical Types: Flat Arenas, `enum`s & Primitives

Once we started porting VS Code's workbench subsystems, I made an explicit engineering choice: **don't preserve TypeScript's heavyweight class hierarchies and string-typed state when flat primitives do the exact same job faster.**

- **ContextKey `when`-clause engine** (`contextKeyExpr.lil` vs `contextkey.ts + scanner.ts`): Replacing ~15 AST classes (`ContextKeyAndExpr`, `EqualsExpr`, `NotExpr`, …) with a flat `int[]` node arena ran **5.47× faster** (`7.4 ms` vs `40.4 ms` across 50,000 exact evaluations, `eq=true`), cut own-module bytes **-48%** (`12.7 KB` vs `24.5 KB`), and cut V8 heap **-25%**.
- **Problem Matchers** (`problemMatcher.lil`): Hoisted regexes with flat integer capture-group indices ran **2.10× faster** (`2.16 ms` vs `4.53 ms` sync-vs-sync on 5,000 `$tsc` lines).
- **Fuzzy Scorer** (`fuzzyScorer.lil`): Adding a zero-allocation ASCII subsequence reject before `toLowerCase()` plus reusable `Int32Array` DP tables ran **1.81× faster** (`40.7 ms` vs `73.5 ms` across 30,000 path×query pairs, exact top-50 equivalence).
- **100,000-line file editing**: Eliminating four `O(N)` `getValue()`/`split("\n")` sites dropped 100K-line TS file open from `198 ms` → **`43.5 ms`** (vs `176–181 ms` in VS Code) and made 500 scattered `applyEdits` **37× faster** (`225.6 ms` → `6.08 ms`).

**One benchmark trap we caught and threw out:** Our first automated run claimed Myers diff was `18.5×` faster and `-94%` smaller. Forensic auditing proved that was unfair — upstream's `DefaultLinesDiffComputer` also ran intra-line character refinement (`refineDiff`), and standalone bundling double-counted `57 KB` of shared `vs/base` utilities. Line-only Myers vs line-only Myers was actually **`3.30 ms` vs `3.01 ms` (`0.91×`)** and **`6.8 KB` vs `9.0 KB` (-24%)**. Always check if both sides are doing the same work.

---

## 3. The Fair Picture on Full VS Code — and the Cold Boot Lesson

Let's be completely upfront about scope: upstream `vendor/vscode/src/vs/` has **2.42M lines** of TypeScript — **1.15M lines** of Microsoft's AI/Copilot/Sessions/agentHost/MCP stack (which we intentionally leave untouched so it can run alongside via JS interop) and **1.27M lines** of Core Desktop IDE. Right now our LilScript Core IDE covers **~22.8% logic (~25.1% with the generated settings registry)** — enough for a real working editor with TextMate/Oniguruma, Rust ripgrep search, Git SCM, xterm + PTY terminal, 3-way Merge & Multi-Diff Editors, live Node Inspector-to-DAP Debugging, Tasks + Problem Matchers, Local History/Timeline/Outline, a real `require('vscode')` Extension Host, and a browser-served Web Workbench (`1.29–1.44 MiB` Brotli, ready in `81.5 ms`).

So why did **cold boot** drop from **1,963–2,092 ms** in `Visual Studio Code.app` to **565–622 ms** (`3.2×–3.7×` faster), and idle RAM drop from **971–1,234 MB** to **192–204 MB** (`4.8×–6.4×` less) — **even when VS Code runs with `--disable-extensions`**?

It isn't just smaller scope. Look inside `/Applications/Visual Studio Code.app/Contents/Resources/app/out/`:
1. VS Code bundles **all 105 features eagerly** into one monolithic **`24.26 MiB` `workbench.desktop.main.js`** — parsed and evaluated before your first keystroke, whether or not you ever open Notebooks, Merge Editor, Testing, or Chat.
2. Even with `--disable-extensions`, VS Code spawns **9 processes** at idle (`81.5 MB` V8 heap in the renderer alone).
3. Meanwhile, under real stress (51 simultaneous open tabs), `Code - LilScript` stayed at **`19.7 MB` V8 heap** (`24.5 ms` p50 / `27.4 ms` p95 tab switch) vs VS Code's **`161.1 MB` V8 heap** (`52.9 ms` p50 / `335.2 ms` p95) — while VS Code still beat us by **~2.8 ms p50** on 100K-line typing latency (`13.4 ms` vs `16.2 ms`).

That points straight at a **progressive enhancement** architecture: keep the core editor shell tiny, flat, and fast to boot, and load heavier views, language servers, third-party JS modules, and Copilot extensions on demand across a clean JS boundary.

---

## Try It & Inspect Every Number

- **Interactive Report (short overview + expandable deep-dives):** [https://yeargun.github.io/vscodelil/](https://yeargun.github.io/vscodelil/)
- **Live Browser Web Workbench (zero backend, JS ESM ↔ LilScript interop):** [https://yeargun.github.io/vscodelil/web/](https://yeargun.github.io/vscodelil/web/)
- **Source & Reproducible Benchmarks:** [github.com/yeargun/vscodelil](https://github.com/yeargun/vscodelil) · [github.com/yeargun/lilscript](https://github.com/yeargun/lilscript)
