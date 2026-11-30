// Per-library A/B inside VS Code's own runtime: each library is loaded from copy A's or copy B's
// node_modules.asar (scripts/ab-swap.mjs) by VS Code's Electron binary in Node mode (the same
// Node as its utility processes) and given the work VS Code gives it. Each (library, copy, run)
// is a fresh process; runs alternate A, B. Outputs of A and B must match, or the row says so.
//
//   node scripts/ab-libs.mjs [runs=7] [libs=textmate,jschardet,iconv,minimist,zip,headless,pty,watcher]
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const RUNS = Number(process.argv[2] ?? 7);
const LIBS = (process.argv[3] ?? "textmate,jschardet,iconv,minimist,zip,headless,pty,watcher").split(",");
const OUT = resolve(".tmp/ab/libs");
mkdirSync(OUT, { recursive: true });
const app = (x) => resolve(`.tmp/ab/VSCode-${x}.app`);
const res = (x) => join(app(x), "Contents/Resources/app");
const fixtures = { ts: resolve("vendor/vscode/src/vs/editor/common/model/textModel.ts"), base: resolve("vendor/vscode/src/vs/base") };

// The child: one library, one copy, one run. Prints JSON {loadMs, workMs, heapMB, digest}.
const CHILD = String.raw`
const { performance } = require("perf_hooks");
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto");
const [res, lib, fx] = process.argv.slice(2);
const F = JSON.parse(fx);
const nm = res + "/node_modules.asar";
const req = (p) => require(nm + "/" + p);
const hash = (s) => crypto.createHash("sha1").update(typeof s === "string" ? s : JSON.stringify(s)).digest("hex").slice(0, 12);
const gc = () => { global.gc(); global.gc(); };
const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const out = (o) => { gc(); o.heapMB = (process.memoryUsage().heapUsed - base) / 1048576; process.stdout.write(JSON.stringify(o)); };
gc();
const base = process.memoryUsage().heapUsed;
(async () => {
  let t = performance.now(), m, loadMs, digest, workMs;
  const time = async (fn, reps = 5) => { const ts = []; let r; for (let i = 0; i < reps; i++) { const s = performance.now(); r = await fn(); ts.push(performance.now() - s); } workMs = median(ts); return r; };
  if (lib === "textmate") {
    const tm = req("vscode-textmate/release/main.js"), onig = req("vscode-oniguruma/release/main.js");
    await onig.loadWASM(fs.readFileSync(res + "/node_modules.asar.unpacked/vscode-oniguruma/release/onig.wasm").buffer);
    const grammarSrc = fs.readFileSync(res + "/extensions/typescript-basics/syntaxes/TypeScript.tmLanguage.json", "utf8");
    const reg = new tm.Registry({ onigLib: Promise.resolve({ createOnigScanner: (p) => new onig.OnigScanner(p), createOnigString: (s) => new onig.OnigString(s) }), loadGrammar: async () => tm.parseRawGrammar(grammarSrc, "TypeScript.tmLanguage.json") });
    const g = await reg.loadGrammar("source.ts");
    loadMs = performance.now() - t;
    const lines = fs.readFileSync(F.ts, "utf8").split("\n");
    digest = await time(() => { let st = tm.INITIAL, h = crypto.createHash("sha1"); for (const l of lines) { const r = g.tokenizeLine2(l, st, 0); st = r.ruleStack; h.update(Buffer.from(r.tokens.buffer, r.tokens.byteOffset, r.tokens.byteLength)); } return h.digest("hex").slice(0, 12); });
  } else if (lib === "jschardet") {
    const j = req("jschardet/dist/jschardet.min.js"); loadMs = performance.now() - t;
    const bufs = ["latin1", "utf8", "utf16le"].map((e) => Buffer.from(("Grüße aus Köln, ça va très bien, déjà vu — naïve façade " + "x".repeat(40) + "\n").repeat(200), e).toString("binary"));
    digest = hash(await time(() => bufs.map((b) => { const r = j.detect(b); return r.encoding; }), 9));
  } else if (lib === "iconv") {
    const ic = req("@vscode/iconv-lite-umd/lib/iconv-lite-umd.js"); loadMs = performance.now() - t;
    const text = ("Grüße aus Köln, ça va très bien — ελληνικά, русский, 日本語のテキスト\n").repeat(40000);
    const enc = ["windows1252", "utf16le", "shiftjis", "cp866"].map((e) => [e, ic.encode(text, e)]);
    digest = hash(await time(() => enc.map(([e, b]) => hash(ic.decode(b, e)))));
  } else if (lib === "minimist") {
    const mm = req("minimist/index.js"); loadMs = performance.now() - t;
    const argv = ["--user-data-dir", "/tmp/x", "--extensions-dir=/tmp/e", "-n", "--goto", "file.ts:10:5", "--disable-extensions", "--locale", "en", "--log", "trace", "--inspect-extensions=9229", "a", "b", "--", "c"];
    const opts = { string: ["user-data-dir", "extensions-dir", "goto", "locale", "log", "inspect-extensions"], boolean: ["n", "disable-extensions"], alias: { n: "new-window" } };
    digest = hash(await time(() => { let r; for (let i = 0; i < 20000; i++) r = mm(argv, opts); return r; }));
  } else if (lib === "zip") {
    const yazl = req("yazl/index.js"), yauzl = req("yauzl/index.js"); loadMs = performance.now() - t;
    const files = []; const walk = (d) => { for (const f of fs.readdirSync(d)) { const p = d + "/" + f; if (fs.statSync(p).isDirectory()) walk(p); else files.push(p); } }; walk(F.base);
    const tmp = fs.mkdtempSync(os.tmpdir() + "/abzip-");
    digest = await time(async () => {
      const zf = path.join(tmp, "a.zip");
      await new Promise((ok, no) => { const z = new yazl.ZipFile(); for (const f of files) z.addFile(f, path.relative(F.base, f), { mtime: new Date(0) }); z.outputStream.pipe(fs.createWriteStream(zf)).on("close", ok).on("error", no); z.end(); });
      return await new Promise((ok, no) => yauzl.open(zf, { lazyEntries: true }, (e, z) => { if (e) return no(e); const h = crypto.createHash("sha1"); let n = 0; z.readEntry(); z.on("entry", (en) => z.openReadStream(en, (e2, s) => { if (e2) return no(e2); h.update(en.fileName); s.on("data", (d) => h.update(d)); s.on("end", () => { n++; z.readEntry(); }); })); z.on("end", () => ok(n + ":" + h.digest("hex").slice(0, 12))); }));
    });
    fs.rmSync(tmp, { recursive: true, force: true });
  } else if (lib === "headless") {
    const { Terminal } = req("@xterm/headless/lib-headless/xterm-headless.js"); loadMs = performance.now() - t;
    let data = ""; for (let i = 0; i < 40000; i++) data += "\x1b[3" + (i % 8) + "m" + String(i).padStart(6, "0") + "\x1b[0m src/vs/base/common/" + "abcdefghij".repeat(i % 7) + ".ts \x1b[1mok\x1b[22m\r\n";
    digest = await time(async () => { const term = new Terminal({ cols: 120, rows: 30, scrollback: 1000, allowProposedApi: true }); await new Promise((r) => term.write(data, r)); const b = term.buffer.active; let s = ""; for (let y = 0; y < b.length; y++) s += b.getLine(y).translateToString(true) + "\n"; term.dispose(); return hash(s); });
  } else if (lib === "pty") {
    const pty = req("node-pty/lib/index.js"); loadMs = performance.now() - t;
    digest = await time(() => new Promise((ok) => { let n = 0; const p = pty.spawn("/bin/sh", ["-c", "i=0; while [ $i -lt 3000 ]; do echo line-$i-abcdefghijklmnopqrstuvwxyz; i=$((i+1)); done"], { cols: 120, rows: 30, cwd: os.tmpdir(), env: { PATH: "/usr/bin:/bin" } }); p.onData((d) => { n += (d.match(/line-/g) || []).length; }); p.onExit(() => setTimeout(() => ok(n), 50)); }));
  } else if (lib === "watcher") {
    const w = req("@parcel/watcher/index.js"); loadMs = performance.now() - t;
    digest = await time(async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + "/abw-"));
      const seen = new Set(); let done;
      const all = new Promise((r) => (done = r));
      const sub = await w.subscribe(dir, (err, evs) => { for (const e of evs) if (e.type === "create") seen.add(path.basename(e.path)); if (seen.size >= 500) done(); });
      for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(dir, "f" + i + ".txt"), "x");
      await Promise.race([all, new Promise((r) => setTimeout(r, 5000))]);
      await sub.unsubscribe(); fs.rmSync(dir, { recursive: true, force: true });
      return seen.size;
    }, 3);
  }
  out({ loadMs, workMs, digest });
})().catch((e) => { process.stdout.write(JSON.stringify({ error: String(e && e.stack || e).slice(0, 500) })); });
`;
writeFileSync(join(OUT, "child.cjs"), CHILD);

const run = (x, lib) => {
  const bin = join(app(x), "Contents/MacOS/Code");
  try {
    const s = execFileSync(bin, ["--expose-gc", join(OUT, "child.cjs"), res(x), lib, JSON.stringify(fixtures)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_PATH: join(res(x), "node_modules.asar") }, encoding: "utf8", timeout: 120000, maxBuffer: 64 << 20 });
    return JSON.parse(s);
  } catch (e) { return { error: String(e.stdout || e.message).slice(0, 500) }; }
};
const med = (a) => { const s = a.filter((v) => v != null).sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const rows = [];
for (const lib of LIBS) {
  const r = { A: [], B: [] };
  for (let i = 0; i < RUNS; i++) for (const x of i % 2 ? ["B", "A"] : ["A", "B"]) r[x].push(run(x, lib));
  const err = [...r.A, ...r.B].find((o) => o.error);
  const dA = new Set(r.A.map((o) => o.digest)), dB = new Set(r.B.map((o) => o.digest));
  const row = { lib, same: !err && dA.size === 1 && dB.size === 1 && [...dA][0] === [...dB][0], digest: { A: [...dA], B: [...dB] }, error: err?.error ?? null };
  for (const k of ["loadMs", "workMs", "heapMB"]) row[k] = { A: med(r.A.map((o) => o[k])), B: med(r.B.map((o) => o[k])) };
  rows.push(row);
  const f = (v, d = 1) => (v == null ? "-" : v.toFixed(d));
  console.log(`${lib.padEnd(9)} load A ${f(row.loadMs.A)} B ${f(row.loadMs.B)} ms | work A ${f(row.workMs.A)} B ${f(row.workMs.B)} ms (${row.workMs.A && row.workMs.B ? (row.workMs.A / row.workMs.B).toFixed(2) + "x" : "-"}) | heap A ${f(row.heapMB.A, 2)} B ${f(row.heapMB.B, 2)} MB | ${row.same ? "same output" : "OUTPUT DIFFERS " + JSON.stringify(row.digest)}${row.error ? " ERROR " + row.error : ""}`);
  writeFileSync(join(OUT, "results.json"), JSON.stringify(rows, null, 2));
}
