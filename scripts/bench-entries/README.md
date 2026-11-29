# Matched-Module Benchmark Entry Shims

Small LilScript `--target js-module --format esm` entry shims used by `scripts/bench-ts-vs-lil.mjs` to compile individual `vscodelil` workbench/platform modules with `--profile fast` and `--profile max -j 1` into `.tmp/bench-ts-vs-lil/` without modifying `src/` or `lilscript.lock`.

## Cases

| Case | Target Module | Entry Shim |
| :--- | :--- | :--- |
| 1. Fuzzy Scorer | `src/workbench/parts/quickinput/fuzzyScorer.lil` | `scripts/bench-entries/fuzzyScorer.lil` |
| 2. ContextKey Expr | `src/platform/contextKeyExpr.lil` | `scripts/bench-entries/contextKeyExpr.lil` |
| 3. Myers Line Diff | `src/workbench/contrib/mergeEditor/lineDiff.lil` | `scripts/bench-entries/lineDiff.lil` |
| 4. Problem Matcher | `src/workbench/contrib/tasks/problemMatcher.lil` | `scripts/bench-entries/problemMatcher.lil` |

Each shim exposes the matched public surface corresponding to upstream VS Code's module exports so bundle-size and runtime comparisons are strictly apples-to-apples.
