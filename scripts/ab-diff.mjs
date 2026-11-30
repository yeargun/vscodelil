// Every file of the official app, copy A and copy B, hashed; asar archives compared entry by entry.
// Prints what differs between A and B (should be only our library files) and between A and the official app.
//   node scripts/ab-diff.mjs
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
const apps = { official: "/Applications/Visual Studio Code.app", A: resolve(".tmp/ab/VSCode-A.app"), B: resolve(".tmp/ab/VSCode-B.app") };
const h = (b) => createHash("sha1").update(b).digest("hex");
function asarFiles(p) {
  const buf = readFileSync(p);
  const hp = buf.readUInt32LE(4), len = buf.readUInt32LE(12);
  const hdr = JSON.parse(buf.subarray(16, 16 + len).toString());
  const base = 8 + hp, out = new Map();
  const walk = (node, pre) => { for (const [n, e] of Object.entries(node.files)) { const r = pre ? pre + "/" + n : n; if (e.files) walk(e, r); else if (e.link) out.set(r, "link:" + e.link); else if (e.unpacked) out.set(r, "unpacked"); else out.set(r, h(buf.subarray(base + Number(e.offset), base + Number(e.offset) + e.size))); } };
  walk(hdr, "");
  return out;
}
function tree(root) {
  const out = new Map();
  const walk = (d, rel) => { for (const n of readdirSync(d)) { const p = join(d, n), r = rel ? rel + "/" + n : n, s = lstatSync(p);
    if (s.isSymbolicLink()) out.set(r, "link:" + readlinkSync(p));
    else if (s.isDirectory()) walk(p, r);
    else if (n.endsWith(".asar")) for (const [k, v] of asarFiles(p)) out.set(r + "!/" + k, v);
    else out.set(r, h(readFileSync(p))); } };
  walk(root, "");
  return out;
}
const t = Object.fromEntries(Object.entries(apps).map(([k, p]) => [k, tree(p)]));
const noise = (f) => /_CodeSignature\/|\/CodeResources$|^Contents\/Resources\/app\/node-compile-cache\//.test(f);
function diff(a, b) {
  const keys = new Set([...t[a].keys(), ...t[b].keys()]);
  const rows = { changed: [], onlyIn: { [a]: [], [b]: [] }, signing: 0, cache: 0 };
  for (const k of keys) {
    const x = t[a].get(k), y = t[b].get(k);
    if (x === y) continue;
    if (/_CodeSignature\/|\/CodeResources$/.test(k) || (x && y && /\/MacOS\/|\.dylib$|\.node$|Framework$|Helper/.test(k))) { rows.signing++; continue; }
    if (/node-compile-cache\//.test(k)) { rows.cache++; continue; }
    if (x == null) rows.onlyIn[b].push(k); else if (y == null) rows.onlyIn[a].push(k); else rows.changed.push(k);
  }
  return rows;
}
for (const [a, b] of [["official", "A"], ["A", "B"]]) {
  const d = diff(a, b);
  console.log(`\n### ${a} vs ${b}: ${t[a].size} vs ${t[b].size} files`);
  console.log(`signature-only differences (binaries re-signed, same code): ${d.signing}; Node compile cache files: ${d.cache}`);
  console.log(`changed (${d.changed.length}):`); for (const k of d.changed.sort()) console.log("  " + k);
  for (const [w, l] of Object.entries(d.onlyIn)) if (l.length) { console.log(`only in ${w} (${l.length}):`); for (const k of l.sort()) console.log("  " + k); }
}
