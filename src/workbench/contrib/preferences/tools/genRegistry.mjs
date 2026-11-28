// Generates ../settingsRegistry.lil from a dump of VS Code's own settings model
// (tools/dump.mjs against a running VS Code: every setting, the settings tree and its groups).
//   node src/workbench/contrib/preferences/tools/genRegistry.mjs [.tmp/setref/registry.json]
// The display category and label are computed here with upstream's settingKeyToDisplayFormat
// (settingsTreeModels.ts) and checked against the labels VS Code itself showed. Descriptions are
// rendered to HTML here with upstream's markdown rules (marked, setting links, link attributes),
// so the editor only assigns strings at the DOM edge.
import { readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../../..");
const input = process.argv[2] || join(root, ".tmp/setref/registry.json");
const { marked } = await import(join(root, "vendor/vscode/src/vs/base/common/marked/marked.js"));
const reg = JSON.parse(readFileSync(input, "utf8"));

// ---- upstream display format (vs/workbench/contrib/preferences/common/preferences.ts) ----------
const knownAcronyms = new Set(["css", "html", "scss", "less", "json", "js", "ts", "ie", "id", "php", "scm"]);
const knownTermMappings = [["power shell", "PowerShell"], ["powershell", "PowerShell"], ["javascript", "JavaScript"], ["typescript", "TypeScript"], ["github", "GitHub"], ["ocaml", "OCaml"], ["jet brains", "JetBrains"], ["jetbrains", "JetBrains"], ["re sharper", "ReSharper"], ["resharper", "ReSharper"]];
function wordifyKey(key) {
  key = key
    .replace(/\.([a-z0-9])/g, (_, p1) => ` \u203A ${p1.toUpperCase()}`)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]{1,})([A-Z][a-z])/g, "$1 $2")
    .replace(/^[a-z]/g, (m) => m.toUpperCase())
    .replace(/\b\w+\b/g, (m) => (knownAcronyms.has(m.toLowerCase()) ? m.toUpperCase() : m));
  for (const [k, v] of knownTermMappings) key = key.replace(new RegExp(`\\b${k}\\b`, "gi"), v);
  return key;
}
function trimCategoryForGroup(category, groupId) {
  const doTrim = (forward) => {
    if (!/insiders$/i.test(category)) groupId = groupId.replace(/-?insiders$/i, "");
    const parts = groupId.split(".").map((part) => (part.replace(/-/g, "").toLowerCase() === category.toLowerCase() ? part.replace(/-/g, "") : part));
    while (parts.length) {
      const reg = new RegExp(`^${parts.join("\\.")}(\\.|$)`, "i");
      if (reg.test(category)) return category.replace(reg, "");
      if (forward) parts.pop(); else parts.shift();
    }
    return null;
  };
  let trimmed = doTrim(true);
  if (trimmed === null) trimmed = doTrim(false);
  if (trimmed === null) trimmed = category;
  return trimmed;
}
// upstream's switch on AgentSandboxSettingId
const fixedLabels = {
  "chat.agent.sandbox.network.allowNetwork": "Allow Outbound Connections",
  "chat.agent.sandbox.allowUnsandboxedCommands": "Allow Sandbox Bypass",
  "chat.agent.sandbox.mcpServers": "Sandbox MCP Servers",
  "chat.agent.sandbox.lspServers": "Sandbox LSP Servers",
  "chat.agent.sandbox.credentials.authenticategit": "Authenticate git",
  "chat.agent.sandbox.credentials.authenticategh": "Authenticate gh",
  "chat.agent.sandbox.credentials.envVars": "Masked environment variables",
  "chat.agent.sandbox.fileSystem.userConfiguredPaths": "User-Configured Paths",
};
function displayFormat(key, groupId = "") {
  const s = reg.settings[key];
  if (s && s.title) return { category: s.categoryLabel || "", label: s.title };
  const last = key.lastIndexOf(".");
  let category = "";
  let k = key;
  if (last >= 0) { category = key.substring(0, last); k = key.substring(last + 1); }
  groupId = groupId.replace(/\//g, ".");
  category = wordifyKey(trimCategoryForGroup(category, groupId));
  return { category, label: fixedLabels[key] || wordifyKey(k) };
}

// ---- markdown (vs/base/browser/markdownRenderer.ts + settingsTree.ts fixSettingLinks) ----------
function fixSettingLinks(text, linkify = true) {
  return text.replace(/`#([^#\s`]+)#`|'#([^#\s']+)#'/g, (m, a, b) => {
    const key = a ?? b;
    const f = displayFormat(key);
    const name = `${f.category}: ${f.label}`;
    return linkify ? `[${name}](#${key} "${key}")` : `"${name}"`;
  });
}
const escAttr = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const escText = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const md = new marked.constructor ? marked : marked;
marked.use({
  renderer: {
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      if (!href || /^data:|javascript:/i.test(href)) return text;
      const t = title ? escAttr(title) : escAttr(href);
      return `<a href="" title="${t}" draggable="false" data-href="${escAttr(href)}" data-focusable="true" tabindex="-1">${text}</a>`;
    },
    image() { return ""; },
  },
});
function renderMarkdown(text) {
  return `<div class="rendered-markdown setting-item-markdown">${marked.parse(fixSettingLinks(text), { gfm: true, breaks: false })}</div>`;
}
const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function plain(text, isMarkdown) {
  if (!isMarkdown) return text;
  const html = marked.parse(fixSettingLinks(text, false), { gfm: true });
  return decode(html.replace(/<[^>]+>/g, "")).replace(/\n+/g, " ").trim();
}
const MAX_DESC_LINES = 20;

// ---- value types and scopes as int tags (SettingValueType, ConfigurationScope) -------------------
const VTYPES = ["null", "enum", "string", "multiline-string", "integer", "number", "boolean", "array", "exclude", "include", "complex", "nullable-integer", "nullable-number", "object", "boolean-object", "language-tag", "extension-toggle", "complex-object"];
const F_DESC_MD = 1, F_DEPR_MD = 2, F_RESTRICTED = 4, F_POLICY = 8, F_CREATED_DEFAULT = 16;

const keys = Object.keys(reg.settings);
const index = new Map(keys.map((k, i) => [k, i]));
const S = { key: [], vtype: [], scope: [], flags: [], def: [], desc: [], descHtml: [], aria: [], depr: [], tags: [], ext: [], label: [], scat: [], fcat: [], e0: [], en: [] };
const E = { text: [], json: [] };
let mismatches = 0;
for (const k of keys) {
  const s = reg.settings[k];
  const vt = VTYPES.indexOf(s.valueType);
  if (vt < 0) throw new Error("unknown value type " + s.valueType + " for " + k);
  let lines = s.description || [];
  if (lines.length > MAX_DESC_LINES) lines = [...lines.slice(0, MAX_DESC_LINES), "[...]"];
  const desc = lines.join("\n");
  const flags = (s.descriptionIsMarkdown ? F_DESC_MD : 0) | (s.deprecationMessageIsMarkdown ? F_DEPR_MD : 0) | (s.restricted ? F_RESTRICTED : 0) | (s.policy ? F_POLICY : 0);
  const sf = displayFormat(k, "searchResultModel");
  const ff = displayFormat(k);
  S.key.push(k);
  S.vtype.push(vt);
  S.scope.push(s.scope ?? 4);
  S.def.push(JSON.stringify(s.value === undefined ? null : s.value));
  S.desc.push(desc);
  S.descHtml.push(s.descriptionIsMarkdown ? renderMarkdown(desc) : "");
  S.aria.push(plain(desc, s.descriptionIsMarkdown));
  S.depr.push(s.deprecationMessage ? (s.deprecationMessageIsMarkdown ? renderMarkdown(s.deprecationMessage) : s.deprecationMessage) : "");
  S.tags.push((s.tags || []).join(","));
  S.ext.push(s.extensionId || "");
  S.label.push(sf.label);
  S.scat.push(sf.category);
  S.fcat.push(ff.category);
  // enum options as the native select shows them (SettingEnumRenderer.renderValue)
  let f = flags;
  if (vt === 1 && s.enum) {
    const opts = [...s.enum];
    const labels = s.enumItemLabels ? [...s.enumItemLabels] : [];
    if (!opts.some((o) => o === s.value)) { opts.unshift(s.value); labels.unshift(""); f |= F_CREATED_DEFAULT; }
    S.e0.push(E.text.length);
    S.en.push(opts.length);
    opts.forEach((o, i) => {
      const data = String(o).replace(/\n/g, "\\n").replace(/\r/g, "\\r");
      E.text.push(labels[i] ? labels[i] : data);
      E.json.push(JSON.stringify(o === undefined ? null : o));
    });
  } else { S.e0.push(0); S.en.push(0); }
  S.flags.push(f);
}

// ---- the settings tree, pre-order (SettingsTreeModel), and each node's display category ----------
const T = { set: [], depth: [], id: [], label: [], cat: [], end: [], parent: [], pos: [], size: [], count: [] };
const firstCat = new Map();
function walk(g, depth, parent) {
  g.children.forEach((ch, i) => {
    const n = T.set.length;
    T.parent.push(parent); T.depth.push(depth); T.pos.push(i + 1); T.size.push(g.children.length);
    if (ch.s) {
      const si = index.get(ch.s);
      T.set.push(si); T.id.push(ch.id); T.label.push(""); T.end.push(n + 1); T.count.push(0);
      const cat = displayFormat(ch.s, g.id).category;
      T.cat.push(cat);
      if (!firstCat.has(ch.s)) firstCat.set(ch.s, cat);
    } else {
      T.set.push(-1); T.id.push(ch.id); T.label.push(ch.label); T.cat.push(""); T.end.push(0); T.count.push(0);
      walk(ch, depth + 1, n);
      T.end[n] = T.set.length;
      let c = 0;
      for (let j = n + 1; j < T.end[n]; j++) if (T.set[j] >= 0) c++;
      T.count[n] = c;
    }
  });
}
walk(reg.tree, 1, -1);
for (const [k, cat] of firstCat) {
  const s = reg.settings[k];
  if (cat !== s.displayCategory || S.label[index.get(k)] !== s.displayLabel) {
    if (mismatches++ < 10) console.warn("label mismatch", k, JSON.stringify([cat, S.label[index.get(k)]]), "vs", JSON.stringify([s.displayCategory, s.displayLabel]));
  }
}
// TOC counts must match VS Code's
function checkToc(t, from, to) {
  for (const c of t.children) {
    let n = -1;
    for (let j = from; j < to; j++) if (T.set[j] < 0 && T.id[j] === c.id) { n = j; break; }
    if (n < 0 || T.count[n] !== c.count) console.warn("toc mismatch", c.id, c.count, n >= 0 ? T.count[n] : "missing");
    if (n >= 0) checkToc(c, n + 1, T.end[n]);
  }
}
checkToc(reg.toc, 0, T.set.length);

// ---- emit -----------------------------------------------------------------------------------------
const str = (a) => "[" + a.map((x) => JSON.stringify(x).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")).join(",\n") + "]";
const ints = (a) => "[" + a.join(",") + "]";
let out = `// GENERATED by tools/genRegistry.mjs from VS Code's own configuration registry: do not edit.
// ${keys.length} settings, ${T.set.length} tree nodes. Flat parallel arrays; ints are SettingValueType /
// ConfigurationScope tags (settingsModel.lil). Descriptions are pre-rendered HTML where markdown.

export int SETTING_COUNT = ${keys.length};
export int NODE_COUNT = ${T.set.length};
export int F_DESC_MD = ${F_DESC_MD};
export int F_DEPR_MD = ${F_DEPR_MD};
export int F_RESTRICTED = ${F_RESTRICTED};
export int F_POLICY = ${F_POLICY};
export int F_CREATED_DEFAULT = ${F_CREATED_DEFAULT};

export int[] S_VTYPE = ${ints(S.vtype)};
export int[] S_SCOPE = ${ints(S.scope)};
export int[] S_FLAGS = ${ints(S.flags)};
export int[] S_ENUM0 = ${ints(S.e0)};
export int[] S_ENUMN = ${ints(S.en)};
export int[] T_SET = ${ints(T.set)};
export int[] T_DEPTH = ${ints(T.depth)};
export int[] T_END = ${ints(T.end)};
export int[] T_PARENT = ${ints(T.parent)};
export int[] T_POS = ${ints(T.pos)};
export int[] T_SIZE = ${ints(T.size)};
export int[] T_COUNT = ${ints(T.count)};

export string[] S_KEY = ${str(S.key)};
export string[] S_LABEL = ${str(S.label)};
export string[] S_SEARCH_CAT = ${str(S.scat)};
export string[] S_FULL_CAT = ${str(S.fcat)};
export string[] S_DEFAULT = ${str(S.def)};
export string[] S_TAGS = ${str(S.tags)};
export string[] S_EXT = ${str(S.ext)};
export string[] S_DESC = ${str(S.desc)};
export string[] S_DESC_HTML = ${str(S.descHtml)};
export string[] S_ARIA = ${str(S.aria)};
export string[] S_DEPRECATION = ${str(S.depr)};
export string[] E_TEXT = ${str(E.text)};
export string[] E_JSON = ${str(E.json)};
export string[] T_ID = ${str(T.id)};
export string[] T_LABEL = ${str(T.label)};
export string[] T_CAT = ${str(T.cat)};
`;
writeFileSync(join(here, "../settingsRegistry.lil"), out);
console.log(`settingsRegistry.lil: ${keys.length} settings, ${T.set.length} nodes, ${E.text.length} enum options, ${(out.length / 1024) | 0} KiB, ${mismatches} label mismatches`);
