# Libraries as npm-style LilScript packages

Every library VS Code or Monaco uses is ported as a package of its own, used exactly like the
npm original: same package shape, same API, plug and play.

- JavaScript users: `npm i @itslil/xterm` and `import { Terminal } from "@itslil/xterm"` in
  place of `@xterm/xterm`. Same exports, same signatures, same behaviour.
- LilScript users: the same npm tarball carries `src/*.lil` and `lilscript.toml`, so a LilScript
  program depends on it by path:

  ```toml
  [dependencies]
  xterm = { path = "node_modules/@itslil/xterm", version = "^5.5", abi = 1 }
  ```

  then `import { Terminal } from "xterm"` (the root entry) or a deep module with
  `import { Buffer } from "xterm/src/common/buffer"` (subpaths start at the package root).
  `lilscript --write-lock` pins it. npm's flat `node_modules` works; symlinked installs (pnpm)
  are refused by the compiler, which rejects symlinks.

## Layout of one package (`~/<name>lil`, like `~/markedlil`)

```
lilscript.toml        [package] manifest only: name, version (= upstream version), abi = 1, entry
lilscript.dist.toml   the npm build: [delivery] entries + [[delivery.also]] cjs (and iife/umd if upstream ships one)
package.json          "@itslil/<name>", exports/main/module/types like upstream, files: src, lilscript.toml, dist/*
src/index.lil         the root entry: re-exports the public API (see "Entry" below)
src/...               modules, mirroring upstream's folder layout where it has one
test/*.test.mjs       node --test, against dist/: API parity + differential tests vs the original package
README.md             what it is, both ways to use it, what is and is not covered, measured sizes
LICENSE / NOTICE.md   upstream's licence and attribution
```

Build the npm files: `lilscript --config lilscript.dist.toml --target js-module --out-dir dist --emit-types`.
`--target js-module` is required (a library: its exports are the API; `--target js` builds a
closed program and emits no exports). Iterate with `--profile dev` (fast); a release build
drops the flag so the configured search runs. Keep `[execution] jobs = 1`: the Mac is shared.

### Entry

- `export { a, b };` re-exports imported names. `export { x } from "./y"` is not supported.
- A class must be exported as a constructor to be `new`-able from JavaScript: add
  `export constructor Name;` in the module that declares it and in `src/index.lil`.
- Host bindings (`export extern ...`, e.g. `document`) cannot be re-exported from a JavaScript
  entry; keep them on their module's subpath.
- `~/vscode-baselil/scripts/gen-index.mjs` generates such an entry; copy it if it fits.

### Tests

- Differential against the original npm package wherever it exists: run the same inputs through
  both and compare results (install the original as a devDependency; pick a version published
  at least 7 days ago, e.g. `npm i -D --before=<date 7 days ago> pkg@x.y.z`).
- A test that needs a browser uses Electron from `~/vscodelil/node_modules/electron` or a
  headless page; Node-only libraries test under `node --test`.

## Performance first

The public API is the upstream one; everything behind it is LilScript-native and as low-overhead as
possible: plain `enum`s (int tags, `match`) and `flags enum`s instead of strings for closed sets,
`struct`s (values, updated in place) for small data, flat arrays for per-item data, `JsValue` only
at the API boundary, no per-item closures or allocations that can be hoisted. Strings exist only
where the upstream API exposes them. Same results, same behaviour: tests prove it.

## Rules for agents doing this work

- Only touch your own package directory (and, when your brief says so, the listed files in
  `~/vscodelil`). The other `~/*lil` repos (monacolil, markedlil, katexlil, zodlil, ...) belong
  to another agent that is rewriting them: read them for patterns, never edit them.
- `git init` your package and commit locally as you go; never push, never create GitHub repos,
  never `npm publish` — the user decides that.
- No `sleep` polling. Background long commands and wait on their exit.
- Electron/debug ports: use the port your brief assigns, and your own `--user-data-dir`.

## LilScript notes (compiler at `~/lilscript/target/release/lilscript`; docs in `~/lilscript/docs`)

- No ternary: `if (c) { a } else { b }` is an expression. Inside it, `else if` is not allowed:
  write `else { if (...) { } else { } }` or use a helper function.
- Optional values (`T?`) narrow only as locals: `HTMLElement? l = this.f; if (l != null) { l.x }`.
  To force one: `x as JsValue as T`. Same for optional functions.
- Map iteration: `for (string k, V v of map)`; there is no `keys()/values()/forEach`.
- `Task<JsValue>`, not `Task<void>`. Int from JsValue: `x as JsValue as int`.
- `object { a: 1 }` literals; `JS.strictEqual`; regexes with `new Regex(p, f)`.
- `import extern { x } from "pkg"` binds a host module; a single-file build needs every foreign
  import to load before any module with initializers (import such modules first in the entry).
- `--check` type-checks without building; `--emit-types` writes `.d.ts`.
- Open compiler gap (28 Nov): an exported class with an array-of-struct field
  (`export struct M { int x; } export class F { M[] ms = []; }`), read from another module
  (`f.ms`), fails in the JS backend with "public field requires a value storage adapter"
  (`javascript_shapes.rs:116`, no file name in the error). Until it is fixed, make `M` a
  class or keep the field module-private.
- Open compiler gap (28 Nov, native target): a non-void function that returns from inside a
  `while (flag)` loop fails with "unsupported native capability: native nonvoid fallthrough"
  at 1:1. Until it is fixed, keep the result in a local, break out, and return after the loop.
- Native targets exist (`--target c|native`, see `docs/native-interface.md`) for libraries whose
  originals are native binaries or addons (ripgrep, node-pty).
