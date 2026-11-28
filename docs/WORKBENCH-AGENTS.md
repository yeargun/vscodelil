# Building a workbench area (brief for agents)

Goal: VS Code's workbench, rewritten in LilScript, with the exact same DOM, classes, look and behaviour
as VS Code built from `vendor/vscode` (today's master, `4d934bdc`). The vendored CSS is master's and is
included as-is, so reproducing upstream's DOM exactly is what makes it look right.

## Sources of truth, in order
1. `vendor/vscode/src/vs/...`: the real implementation. Port behaviour from it, area by area.
2. `reference/states/NN-*.html` + `.png`: the DOM (`.monaco-workbench` outerHTML) and a 2880x1800 shot of
   the installed release (VS Code 1.140) in fixed states: 01 initial, 02 README preview tab, 03 math.ts
   pinned, 04 quick open, 05 command palette, 06 search "add", 07 SCM, 08 extensions, 09 terminal,
   10 settings. Where master's CSS differs from the release (e.g. SCM root insets), master wins.
3. Your own live reference: start a private VS Code (never touch the shared one on 9335):
   `cp -R .tmp/ref/ws <tmp>/ws && "/Applications/Visual Studio Code.app/Contents/MacOS/Code" --user-data-dir=<tmp>/ud --extensions-dir=.tmp/ref/ext --remote-debugging-port=<your ref port> <tmp>/ws`
   and probe it with `node .tmp/cdp-eval.mjs <port> <file.js>` (evaluates the file, prints the JSON
   result; return a value from an IIFE). Quit it when done.

## Build and look
- Type-check: `~/lilscript/target/release/lilscript src/workbench.lil --check` (lists every error).
  Don't pass `--write-lock` (the lock is shared; the owner regenerates it).
- Build into YOUR out dir: `VSCODELIL_OUT=.tmp/out-<you> node scripts/build.mjs --profile dev` (~0.7 s).
  Every `*.css` under `src` (not `src/lib`) is bundled into `renderer/workbench.css`.
- Run + probe + screenshot: `VSCODELIL_OUT=.tmp/out-<you> node test/snap.mjs <your port> <png> "<js>"`.
  The js runs before the shot; set `window.__lastError = <value>` (await it) to get data back as
  `pageErr`. It refuses a busy port and always stops Electron. Workspace defaults to `.tmp/ref/ws`
  (the reference workspace, don't modify it); set `VSCODELIL_FOLDER=<scratch copy>` for anything that
  writes files.
- Compare by geometry (getBoundingClientRect, getComputedStyle, matching CSS rules) against your live
  reference, not by eye. Crop shots with `ffmpeg -i a.png -vf crop=W:H:X:Y b.png` to look.

## Plumbing you build on
- Views: `src/workbench/views.lil` (`registerViewContainer`, `registerView(id, name, containerId, icon,
  order, render(ViewPane))`, `ViewPane` with `body`, header actions, badges). Containers are declared in
  `src/workbench/contrib/containers.lil`.
- Commands, context keys, keybindings: `src/platform/commands.lil`. Configuration:
  `src/platform/configuration.lil`. Host (main process) calls: `src/base/host.lil` (`invoke`, `onHost`,
  file ops, `watchFolder`). Main-process handlers live in `src/main/*.lil` (files, search (ripgrep),
  pty, git, settings, menu).
- Shared UI from `vscode-base` (`~/vscode-baselil`, package `vscode-base/src/...`): dom helpers
  (`el, div, span, append`), actionbar `Action`, contextmenu (`showContextMenu`, `menuItem`), strings
  (`sortBy`, `tildify`), js (`toInt`, `toStr`). That repo is owned by another agent: read, don't edit.
- Reusable workbench pieces: `services/fileIcons.lil` (Seti classes), `services/decorations.lil`,
  `welcomeView.lil` (view welcome content), `services/editorService.lil`, `services/notification.lil`,
  `services/quickInput.lil`, `services/markers.lil`, `services/workspace.lil`.
- A complete example of a list/tree view with exact upstream DOM: `contrib/scm/scmView.lil`
  (`ListShell`, `listRow`, `treeRow`, `countBadge`, `inlineActions`).

## Performance first: upstream's behaviour, not its data shapes
The UI and UX must be identical (DOM, classes, geometry, behaviour). Internals are written for the
compiler, as flat and low-overhead as possible; deviating from upstream's TypeScript shapes is expected.
- No string-typed state. Closed sets (alignment, kind, mode, state, severity) are plain enums
  (`enum Alignment { Left, Right }`, int tags) dispatched with `match`; option sets are
  `flags enum`. Strings appear only at the edge: a class name, an id, a label, a host message.
  String-ABI enums (`enum K: string`) store the string: only where a value really crosses to JS.
- Small data is a `struct` (a value, updated in place, no allocation per copy): positions, ranges,
  rects, colours, tokens, layout entries. Classes only for identity and long-lived owners.
- Flat storage for anything per row, line, token or item: parallel arrays or arrays of structs, ints
  over strings for ids and keys, no maps of strings in hot paths, no closures per item.
- Avoid `JsValue` in hot paths; type it at the crossing once. No per-frame or per-event allocation
  you could hoist; reuse DOM nodes (upstream's list/tree views virtualize: so do we).
- Upstream algorithms stay (they define behaviour), re-expressed with the above.

## LilScript rules that bite
- JsValue to number: `x as JsValue as int` / `as float`; never `(x as JsValue as float) as int`.
- A func kept in a `JsValue?` field: `h as JsValue as func()->T`.
- `string.replace` takes a `Regex`; for plain text use `s.split(a).join(b)`.
- Arrays have no `.sort`: `sortBy(items, (A a, A b) => int)` from `vscode-base/src/common/strings`.
- Module-level declarations must come before functions that read them. Parameters shadow imports.
- Named imports only (no `import * as`). `extern JsValue globalThis;` for JS globals.
- No ternary: `if (c) { a } else { b }` is an expression. Optionals narrow only through locals.
- `match` is reserved. A class instance handed to JS as `JsValue` loses its methods unless the class
  has `export constructor X;`.

## Rules
- Own only the files in your brief. Other agents work in this tree at the same time: never revert,
  reformat or "fix" files you don't own; if you need a change in a shared file (views.lil, commands.lil,
  host.lil, a src/main file), keep it to a small additive edit and say so in your report.
- Commit locally with explicit paths (`git add <your files>`; never `git add -A`, never the lock, never
  push). End the message with the Co-Authored-By line your harness gives you.
- No `sleep` polling. Stop every Electron/VS Code you start.
