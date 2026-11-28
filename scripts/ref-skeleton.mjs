// prints a compact tag.class tree of a captured state (depth-limited, collapsing repeats)
import { readFileSync } from "node:fs";
const html = readFileSync(process.argv[2], "utf8");
const maxDepth = +(process.argv[3] ?? 8);
const re = /<(\/?)([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
const voids = new Set(["img","input","br","hr","meta","link","path","rect","circle","use"]);
let depth = 0, m, out = [], last = "", rep = 0;
while ((m = re.exec(html))) {
  const [, close, tag, attrs, selfClose] = m;
  if (close) { depth--; continue; }
  const cls = (attrs.match(/class="([^"]*)"/) || [])[1] || "";
  const id = (attrs.match(/\sid="([^"]*)"/) || [])[1];
  const role = (attrs.match(/role="([^"]*)"/) || [])[1];
  const line = "  ".repeat(depth) + tag + (id ? "#" + id : "") + (cls ? "." + cls.trim().split(/\s+/).join(".") : "") + (role ? ` [${role}]` : "");
  if (depth <= maxDepth) { if (line === last) rep++; else { if (rep) out.push("  ".repeat(depth) + `  ×${rep + 1}`); rep = 0; out.push(line); last = line; } }
  if (!selfClose && !voids.has(tag)) depth++;
}
console.log(out.join("\n"));
