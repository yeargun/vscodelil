# Where the boot and memory gap comes from

Measured 30 Nov 2026 on an Apple M3 Pro. VS Code 1.148.0 (`661626d0e7`) against `Code - LilScript` 1.149.
`node scripts/bench-gap.mjs 4` then `APPS=lil node scripts/bench-gap.mjs 4`, raw data in `.tmp/gap/results-*.json`.

Same conditions for both apps:
- an empty extensions folder, so only what ships inside each app loads
- no folder opened
- run 1 uses a fresh profile; runs 2–4 reuse it, so the V8 code cache is warm
- "ready" is the wall-clock time from spawn until the editor part and status bar are laid out, polled over CDP
- memory is each process's physical footprint at 12 s

Other jobs kept the machine's load average at 7–9 during the runs, so each timing varies by about ±150 ms.

## Boot

|                         | VS Code      | LilScript build |
|-------------------------|-------------:|----------------:|
| Ready, warm (median of 6) | **896 ms** (846–1,081) | **669 ms** (513–1,228) |
| Ready, fresh profile    | 1,650 ms (3,151 on the very first launch) | 966–1,017 ms |

The gap is **about 1.3× warm**. That replaces the 3.7× (2,092 vs 565 ms) we published; we can't reproduce that figure,
and it most likely compared a cold VS Code with a warm build of ours.

VS Code's own startup marks (`--prof-duration-markers`), warm vs fresh, in ms:

| Phase | Warm | Fresh |
|---|---:|---:|
| Process start → main script runs | 141 | 131–769 |
| Main ready → window opens | 138–160 | 167–310 |
| Window → workbench requested | 149–175 | 135–358 |
| **Load `workbench.desktop.main.js` (25.4 MB)** | **~200** | **~700** |
| Workbench start (layout, contributions) | ~105 | ~265 |
| Total to `didStartWorkbench` | 704 | 1,468–1,917 |

With a warm cache, loading the bundle costs about 200 ms. Without it, it costs about 700 ms. VS Code keeps the cache under
`CachedData/<release commit>`, so **the first launch after every update** pays the cold cost. That is where splitting
the bundle helps. Our renderer bundle is 2.0 MB because it covers far fewer features, so it is not the same comparison.

## Memory (warm median, at 12 s)

| Process | VS Code | LilScript build | What it is |
|---|---:|---:|---|
| Renderer (workbench) | **397 MB** (258–491) | 59 MB | All workbench features, including the chat UI. Ours has about a quarter of the core and no AI. |
| Shared process | **164 MB** | — | Settings sync, telemetry, edit sessions, MCP gateway, tunnels, extension management. Ours does the small part it needs inside main. |
| Agent host + `copilot-runtime` | **130 + 13 MB** | — | Registers Copilot CLI, Claude and Codex agent providers at boot, even when signed out (`agenthost.log`). Out of our scope. |
| Extension host | **111 MB** | 12 MB | VS Code activates git, git-base, github, emmet, both auth providers, merge-conflict, debug-auto-launch and jsts-chat-features at startup. Ours runs one demo extension. |
| Main | 110 MB | 63 MB | |
| Small node helper | 31 MB | — | Not identified (probably the terminal pty host or the file watcher). |
| GPU + network | 43 MB | 45 MB | The same. |
| **Total** | **1,012 MB** (855–1,100) | **175 MB** (164–200) | |

About 340 MB of VS Code's total is processes our build doesn't have at all: the agent host, the shared process and the
small helper. Another 100 MB is the extension host doing real work, against our nearly idle one. The renderer accounts
for most of the rest, and that is mostly scope (features and AI we don't ship), not language. The 1,234 MB vs 192 MB
"extensions off" pair we published doesn't hold up either.

## `--disable-extensions` doesn't turn off built-ins

`_isDisabledInEnv` (`extensionEnablementService.ts:523`) disables only non-built-in extensions. VS Code 1.148 ships
96 built-in extensions (259 MB, Copilot alone 140 MB), and every one of them stays on. Our build, by contrast, skips
its extension host entirely with that flag. So the "extensions off" rows compared VS Code with a running extension
host against ours with none. With an empty extensions folder, VS Code's two modes measure the same.

## What this means for the post

- Boot: about 1.3× warm. The real lever for VS Code is the first launch after an update: start the agent host,
  shared-process services and extensions after first paint, and split the 25 MB bundle so a cold code cache costs
  less.
- Memory: most of the gap is processes and features we don't have. A fair comparison either starts VS Code without
  the agent host, chat and those built-ins, or compares single processes doing the same work, such as the renderer
  with the same features open.
- The 100K-line file, tab and typing numbers measure the same work in both apps and are not affected by any of this.
