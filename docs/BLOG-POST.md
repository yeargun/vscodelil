# We compiled core VS Code with LilScript. Here's what got faster, and what didn't.

Every few months someone publishes a "10× smaller, 20× faster than VS Code" benchmark that quietly leaves out most of VS Code, skips half the inner-loop work, and credits a compiler for what was actually a rewrite. We wanted the real answer.

We ported 14 of VS Code's JS/TS libraries and about a quarter of its non-AI desktop core to [LilScript](https://github.com/yeargun/lilscript). The native parts stay exactly the same (Electron, `@vscode/ripgrep` 15.0.0, the same `onig.wasm`), and plain JS modules and `require('vscode')` extensions still load across the boundary.

## The compiler alone

On line-for-line identical code, with no algorithm changes, LilScript beat `TS + esbuild`, `TS + terser`, and even `terser` with a hand-written unsafe property-mangling regex: **11.8% smaller** (8.6% after Brotli) and **1.33–1.76× faster**. It gets there by lowering classes to plain objects, devirtualizing methods and compiling enums to integers.

Across 14 drop-in npm packages, minified JS dropped **25.2%** at **1.0–2.1×** the speed. Where it fell short, on tiny numeric loops like `MyersDiffAlgorithm`, manual `terser --mangle-props` still won on Brotli (667 B vs 739 B). That's in the tables too.

## Changing the data, too

Then we went further and replaced object graphs with flat typed-array arenas in hot paths: **5.47×** on ContextKey `when` clauses, **2.10×** on problem matchers, **1.81×** on the fuzzy scorer, and **43.5 ms** to open a 100,000-line TypeScript file. One early "18.5×" on diffing turned out to be unequal work. Measured fairly, it's 0.91×.

## Boot

Our build boots in **565 ms**. VS Code takes **2,092 ms**. Part of that is scope: we cover about a quarter of the core. But with extensions disabled, VS Code still takes 1,963 ms and 1,234 MB across 9 processes, because all 105 features sit in one 24.26 MiB `workbench.desktop.main.js` that's loaded at startup. That part doesn't need a new language. It needs splitting.

VS Code still wins somewhere: typing into a 100K-line file is 13.4 ms p50 there, 16.2 ms in ours.

## What VS Code could do

1. **Split the workbench bundle and load features on first use.** 105 features in 24.26 MiB, all loaded at boot; Chat, Sessions and MCP alone are 621K lines. A dynamic `import()` per view or command keeps every feature and takes it off the startup path. No rewrite needed.
2. **Start helper processes when they're first needed.** With extensions off, VS Code idles at 9 processes and 1,234 MB; ours idles at 4 and 192 MB. Start `ptyHost` with the first terminal and other hosts after first paint.
3. **Profile large-file paths for whole-document copies.** Our own 100K-line open went from 198 ms to 43.5 ms after removing four `O(N)` `getValue()` / `split("\n")` sites, and `applyEdits` got 37× faster. VS Code opens the same file in 176–181 ms; the same pattern is worth looking for.
4. **Flatten hot data structures.** `ContextKeyExpr` as an `int[]` arena: 5.47× faster, 25% less heap. Problem matchers 2.10×, fuzzy scorer 1.81×. This works in TypeScript too.
5. **Compile internals harder.** Sound property mangling and devirtualization behind the stable public API: 8–28% less JS and 1.33–1.76× on OOP-heavy code. This is the part LilScript does for you.

Every table, caveat and the commands to reproduce it: https://yeargun.github.io/vscodelil/
