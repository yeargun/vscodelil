// A/B inside the real VS Code: two copies of the official app, byte-identical except that copy B
// loads the LilScript ports of the libraries VS Code ships as separate packages.
//
//   A = official VS Code, node_modules.asar rewritten by the same packer with no changes
//   B = the same, with these package entry files replaced by the LilScript builds:
//       renderer (AMD, via importAMDNodeModule): vscode-textmate, vscode-oniguruma,
//         jschardet, @vscode/iconv-lite-umd (and @xterm/xterm with AB_LIBS=all, see below)
//       node (ptyHost, watcher, CLI, shared process): node-pty, @parcel/watcher, @xterm/headless,
//         minimist, yauzl, yazl
// Everything else (main, workbench bundle, shared process, agent host, built-in extensions,
// xterm addons, Electron) is the same file in both. Both copies are re-signed ad hoc.
//
//   node scripts/ab-swap.mjs [outDir=.tmp/ab]
import { execFileSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const OUT = resolve(process.argv[2] ?? ".tmp/ab");
const SRC = "/Applications/Visual Studio Code.app";
const HOME = process.env.HOME;
const req = createRequire(import.meta.url);

// ---- asar: read the header, write a new archive in the same order with some files replaced ----
function readAsar(path) {
  const fd = openSync(path, "r");
  const head = Buffer.alloc(16);
  readSync(fd, head, 0, 16, 0);
  const headerPickle = head.readUInt32LE(4);
  const strLen = head.readUInt32LE(12);
  const h = Buffer.alloc(strLen);
  readSync(fd, h, 0, strLen, 16);
  closeSync(fd);
  return { header: JSON.parse(h.toString("utf8")), dataStart: 8 + headerPickle };
}

function node(header, p, create = false) {
  let n = header;
  for (const k of p.split("/")) {
    n.files ??= {};
    if (!n.files[k]) {
      if (!create) return null;
      n.files[k] = {};
    }
    n = n.files[k];
  }
  return n;
}

// files: Map<relPath, { data: Buffer, unpacked?: bool, executable?: bool }>
function writeAsar(srcPath, dstPath, files) {
  const { header, dataStart } = readAsar(srcPath);
  const src = readFileSync(srcPath);
  for (const [p, f] of files) {
    const n = node(header, p, true);
    delete n.files;
    n.size = f.data.length;
    if (f.unpacked) n.unpacked = true;
    if (f.executable) n.executable = true;
  }
  const chunks = [];
  let offset = 0;
  const walk = (n, prefix) => {
    for (const [k, c] of Object.entries(n.files)) {
      const p = prefix ? `${prefix}/${k}` : k;
      if (c.files) { walk(c, p); continue; }
      if (c.link || c.unpacked) continue;
      const data = files.get(p)?.data ?? src.subarray(dataStart + Number(c.offset), dataStart + Number(c.offset) + c.size);
      c.offset = String(offset);
      chunks.push(data);
      offset += data.length;
    }
  };
  walk(header, "");
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const pad = (4 - (json.length % 4)) % 4;
  const pickle = Buffer.alloc(8 + json.length + pad);
  pickle.writeUInt32LE(4 + json.length + pad, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  const size = Buffer.alloc(8);
  size.writeUInt32LE(4, 0);
  size.writeUInt32LE(pickle.length, 4);
  writeFileSync(dstPath, Buffer.concat([size, pickle, ...chunks]));
}

// ---- module shapes ----
// LilScript CJS: `(($$e,$$r,$$o)=>{...;return $$e})(exports,require,Object);` with node: requires only.
// LilScript ESM: no imports, one trailing `export{a as B,...};`.
const esmBody = (src) => {
  const m = src.match(/export\s*\{([^}]*)\}\s*;?\s*$/);
  if (!m) throw new Error("no trailing export list");
  if (/^\s*import[\s{*]/m.test(src)) throw new Error("ESM has imports");
  const pairs = m[1].split(",").map((s) => s.trim()).filter(Boolean).map((s) => { const [a, b] = s.split(/\s+as\s+/); return `${JSON.stringify(b ?? a)}:${a}`; });
  return `${src.slice(0, m.index)}\nreturn {${pairs.join(",")}};`;
};
const cjsBody = (src) => `var module={exports:{}};var exports=module.exports;var require=function(n){throw new Error("no require in AMD build: "+n)};\n${src}\nreturn module.exports;`;
// UMD: AMD `define` (renderer and workers, see src/vs/amdX.ts), else CommonJS. No `this`, so it also works when a worker imports it as a module.
const umd = (body) => `(function(factory){if(typeof define==="function"&&define.amd){define([],factory)}else if(typeof module==="object"&&module.exports){module.exports=factory()}else{globalThis.__lil=factory()}})(function(){"use strict";\n${body}\n});\n`;
const cjsFromEsm = (src) => `"use strict";\nmodule.exports=(function(){\n${esmBody(src)}\n})();\n`;
// Named exports that Node's CJS lexer can see, for `import { spawn } from 'node-pty'` in VS Code's ESM bundles.
const reexport = (relTarget, absTarget) => {
  const keys = Object.keys(req(absTarget));
  return `"use strict";\nconst m=require(${JSON.stringify(relTarget)});\n${keys.map((k) => `exports.${k}=m.${k};`).join("\n")}\n`;
};

function libFiles() {
  const f = new Map();
  const put = (p, data, opts = {}) => f.set(p, { data: Buffer.isBuffer(data) ? data : Buffer.from(data), ...opts });
  const rd = (p) => readFileSync(join(HOME, p), "utf8");
  const copyDist = (pkg, dir) => { for (const n of readdirSync(join(HOME, dir))) if (/\.(c?js)$/.test(n)) put(`${pkg}/lil/${n}`, readFileSync(join(HOME, dir, n))); };

  // renderer
  // AB_LIBS=all also swaps the renderer's @xterm/xterm. Off by default: VS Code's terminal reads
  // Terminal.strings and xterm internals (_core.coreService, _renderService, _inputHandler) and loads
  // eight addons built on them, which xtermlil (its own Canvas2D renderer) doesn't provide.
  if (process.env.AB_LIBS === "all") {
    put("@xterm/xterm/lib/xterm.js", umd(esmBody(rd("xtermlil/dist/xterm.js"))));
    put("@xterm/xterm/lib/xterm.mjs", rd("xtermlil/dist/xterm.js"));
  }
  put("vscode-textmate/release/main.js", umd(cjsBody(rd("vscode-textmatelil/dist/vscode-textmate.cjs"))));
  put("vscode-oniguruma/release/main.js", umd(cjsBody(rd("vscode-onigurumalil/dist/vscode-oniguruma.cjs"))));
  put("jschardet/dist/jschardet.min.js", umd(cjsBody(rd("jschardetlil/dist/jschardet.cjs"))));
  put("jschardet/dist/jschardet.js", umd(cjsBody(rd("jschardetlil/dist/jschardet.cjs"))));
  put("@vscode/iconv-lite-umd/lib/iconv-lite-umd.js", umd(cjsBody(rd("iconv-lite-umdlil/dist/iconv-lite-umd.cjs"))));

  // node
  // xtermlil's .cjs build hits a TDZ error at load; its ESM build is fine, so wrap that.
  put("@xterm/headless/lib-headless/xterm-headless.js", cjsFromEsm(rd("xtermlil/dist/xterm-headless.js")));
  put("@xterm/headless/lib-headless/xterm-headless.mjs", rd("xtermlil/dist/xterm-headless.js"));
  copyDist("minimist", "minimistlil/dist");
  put("minimist/index.js", `"use strict";\nmodule.exports=require("./lil/index.cjs");\n`);
  copyDist("yauzl", "yauzllil/dist");
  put("yauzl/index.js", reexport("./lil/index.cjs", join(HOME, "yauzllil/dist/index.cjs")));
  copyDist("yazl", "yazllil/dist");
  put("yazl/index.js", reexport("./lil/index.cjs", join(HOME, "yazllil/dist/index.cjs")));
  copyDist("@parcel/watcher", "parcel-watcherlil/dist");
  put("@parcel/watcher/index.js", reexport("./lil/parcel-watcher.cjs", join(HOME, "parcel-watcherlil/dist/parcel-watcher.cjs")));
  copyDist("node-pty", "node-ptylil/dist");
  put("node-pty/lib/index.js", reexport("../lil/node-pty.cjs", join(HOME, "node-ptylil/dist/node-pty.cjs")));
  // node-ptylil finds its helper at <pkg>/prebuilds/<platform>/pty-helper, mapped to the unpacked folder.
  put("node-pty/prebuilds/darwin-arm64/pty-helper", readFileSync(join(HOME, "node-ptylil/prebuilds/darwin-arm64/pty-helper")), { unpacked: true, executable: true });
  return f;
}

function makeCopy(name, files) {
  const app = join(OUT, `${name}.app`);
  rmSync(app, { recursive: true, force: true });
  execFileSync("cp", ["-cR", SRC, app]); // APFS clone: same bytes, no extra disk
  const res = join(app, "Contents/Resources/app");
  const asar = join(res, "node_modules.asar");
  const tmp = join(OUT, `${name}.node_modules.asar`);
  writeAsar(join(SRC, "Contents/Resources/app/node_modules.asar"), tmp, files);
  rmSync(asar);
  cpSync(tmp, asar);
  rmSync(tmp);
  for (const [p, f] of files) {
    if (!f.unpacked) continue;
    const dst = join(res, "node_modules.asar.unpacked", p);
    mkdirSync(dirname(dst), { recursive: true });
    writeFileSync(dst, f.data);
    if (f.executable) chmodSync(dst, 0o755);
  }
  execFileSync("xattr", ["-cr", app]);
  const sign = () => execFileSync("codesign", ["--force", "--deep", "-s", "-", app], { stdio: "ignore" });
  sign();
  // VS Code ships a read-only Node compile cache for its node processes, generated at build time
  // (build/lib/nodeCompileCache.ts). Regenerate it the same way in both copies, so neither one's
  // library files miss the cache.
  const cache = join(res, "node-compile-cache");
  rmSync(cache, { recursive: true, force: true });
  const portable = join(OUT, `${name}.portable`);
  rmSync(portable, { recursive: true, force: true });
  mkdirSync(portable, { recursive: true });
  const env = { ...process.env, VSCODE_GENERATE_NODE_COMPILE_CACHE: "1", VSCODE_PORTABLE: portable };
  for (const k of ["ELECTRON_RUN_AS_NODE", "NODE_COMPILE_CACHE", "NODE_COMPILE_CACHE_PORTABLE", "NODE_COMPILE_CACHE_READONLY", "NODE_DISABLE_COMPILE_CACHE", "VSCODE_DEV", "VSCODE_NODE_COMPILE_CACHE_KIND", "VSCODE_NODE_COMPILE_CACHE_ROOT"]) delete env[k];
  execFileSync(join(app, "Contents/MacOS/Code"), [], { env, stdio: "ignore", timeout: 120000 });
  let entries = 0;
  for (const kind of readdirSync(cache)) {
    if (!existsSync(join(cache, kind, ".ready"))) throw new Error(`${name}: no compile cache for ${kind}`);
    rmSync(join(cache, kind, ".ready"));
    for (const tag of readdirSync(join(cache, kind))) for (const e of readdirSync(join(cache, kind, tag))) if (/^[0-9a-f]{8}\.[A-Za-z0-9]{6}$/.test(e)) rmSync(join(cache, kind, tag, e)); else entries++;
  }
  rmSync(portable, { recursive: true, force: true });
  console.log(`${name}: regenerated ${entries} compile cache entries`);
  sign();
  return app;
}

mkdirSync(OUT, { recursive: true });
const t0 = Date.now();

// AB_TRACE=1: also make VSCode-AT and VSCode-BT, the same as A and B except that @parcel/watcher's entry
// logs each call VS Code makes (and the process's memory every 2 s) to <outDir>/watch-trace.jsonl.
// For finding what VS Code asks of the watcher; never benchmark these copies.
if (process.env.AB_TRACE) {
  const asarFile = (p) => {
    const srcPath = join(SRC, "Contents/Resources/app/node_modules.asar");
    const { header, dataStart } = readAsar(srcPath);
    const n = node(header, p);
    const fd = openSync(srcPath, "r"), b = Buffer.alloc(n.size);
    readSync(fd, b, 0, n.size, dataStart + Number(n.offset));
    closeSync(fd);
    return b;
  };
  const trace = (target) => `"use strict";
const real = require(${JSON.stringify(target)}), fs = require("fs"), TRACE = ${JSON.stringify(join(OUT, "watch-trace.jsonl"))};
const log = (o) => { const m = process.memoryUsage(); fs.appendFileSync(TRACE, JSON.stringify({ pid: process.pid, t: Date.now(), rssMB: +(m.rss / 1048576).toFixed(1), heapMB: +(m.heapUsed / 1048576).toFixed(1), extMB: +(m.external / 1048576).toFixed(1), ...o }) + "\\n"); };
const wrap = (k) => (...a) => { log({ fn: k, dir: a[0], opts: a.find((x, i) => i > 0 && x && typeof x === "object") }); return real[k](...a); };
exports.subscribe = wrap("subscribe"); exports.unsubscribe = wrap("unsubscribe"); exports.writeSnapshot = wrap("writeSnapshot"); exports.getEventsSince = wrap("getEventsSince");
log({ fn: "load", copy: ${JSON.stringify(target)} });
setInterval(() => log({ fn: "tick" }), 2000).unref();
`;
  const at = new Map([["@parcel/watcher/index.orig.js", { data: asarFile("@parcel/watcher/index.js") }], ["@parcel/watcher/index.js", { data: Buffer.from(trace("./index.orig.js")) }]]);
  makeCopy("VSCode-AT", at);
  const bt = libFiles();
  bt.set("@parcel/watcher/index.js", { data: Buffer.from(trace("./lil/parcel-watcher.cjs")) });
  makeCopy("VSCode-BT", bt);
  console.log(`tracing copies VSCode-AT, VSCode-BT; log: ${join(OUT, "watch-trace.jsonl")}`);
  process.exit(0);
}
const a = makeCopy("VSCode-A", new Map());
const same = readFileSync(join(a, "Contents/Resources/app/node_modules.asar")).equals(readFileSync(join(SRC, "Contents/Resources/app/node_modules.asar")));
console.log(`A: ${a} (asar ${same ? "byte-identical to the original" : "rewritten, same files"})`);
const files = libFiles();
const b = makeCopy("VSCode-B", files);
console.log(`B: ${b}, ${files.size} files replaced or added`);
for (const [p, f] of files) console.log(`  ${p} ${f.data.length} B${f.unpacked ? " (unpacked)" : ""}`);
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
