// Builds the app into out/:
//   out/main.js, out/preload.js        Electron main + preload, compiled from LilScript (CommonJS)
//   out/renderer/workbench.js          the workbench, compiled from LilScript (ES module)
//   out/renderer/workbench.css         VS Code 1.149's own stylesheets + the editor's + icon fonts
//   out/renderer/themes/*.css          one generated stylesheet per colour theme
//   out/renderer/monaco/               the LilScript editor runtime (monacolil) and its workers
//
//   node scripts/build.mjs [--profile dev|fast|balanced|max] [--only main|renderer|css] [--no-lock]
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const profile = flag("profile", process.env.LIL_PROFILE ?? "dev");
const only = flag("only", null);
const writeLock = !args.includes("--no-lock");
const lilscript = process.env.LILSCRIPT ?? join(process.env.HOME, "lilscript/target/release/lilscript");
const monacolil = process.env.MONACOLIL ?? join(process.env.HOME, "monacolil/dist");
const xtermlil = process.env.XTERMLIL ?? join(process.env.HOME, "xtermlil/dist");
const textmatelil = process.env.TEXTMATELIL ?? join(process.env.HOME, "vscode-textmatelil/dist");
const onigurumalil = process.env.ONIGURUMALIL ?? join(process.env.HOME, "vscode-onigurumalil");
const markedlil = process.env.MARKEDLIL ?? join(process.env.HOME, "markedlil/dist");
const dompurifylil = process.env.DOMPURIFYLIL ?? join(process.env.HOME, "dompurifylil/dist");
let officialRgBin = null;
try {
  officialRgBin = require("@vscode/ripgrep").rgPath;
} catch {}
const ripgrepBin = process.env.VSCODELIL_RG_BIN ?? (officialRgBin && existsSync(officialRgBin) ? officialRgBin : null) ?? process.env.RIPGREPLIL_BIN ?? join(process.env.HOME, "ripgreplil/bin/darwin-arm64/rg");
const ptyHelperBin = process.env.NODE_PTY_HELPER ?? join(process.env.HOME, "node-ptylil/prebuilds/darwin-arm64/pty-helper");
const vendor = join(root, "vendor/vscode");
// VSCODELIL_OUT: a separate output directory (parallel sessions each build into their own).
const out = process.env.VSCODELIL_OUT ? resolve(process.env.VSCODELIL_OUT) : join(root, "out");
const rendererOut = join(out, "renderer");
mkdirSync(rendererOut, { recursive: true });

const t0 = Date.now();
const step = (label, fn) => {
  const s = Date.now();
  fn();
  console.log(`  ${label} ${Date.now() - s} ms`);
};

function compile(entry, output, extra) {
  const lockArgs = writeLock ? ["--write-lock"] : [];
  execFileSync(lilscript, [entry, ...extra, ...lockArgs, "--retained-bytes", "1073741824", "--profile", profile, "-o", output], { cwd: root, stdio: "inherit" });
}

const GRAMMAR_FILES = [
  ["typescript-basics/syntaxes/TypeScript.tmLanguage.json", "TypeScript.tmLanguage.json"],
  ["typescript-basics/syntaxes/TypeScriptReact.tmLanguage.json", "TypeScriptReact.tmLanguage.json"],
  ["javascript/syntaxes/JavaScript.tmLanguage.json", "JavaScript.tmLanguage.json"],
  ["javascript/syntaxes/JavaScriptReact.tmLanguage.json", "JavaScriptReact.tmLanguage.json"],
  ["json/syntaxes/JSON.tmLanguage.json", "JSON.tmLanguage.json"],
  ["json/syntaxes/JSONC.tmLanguage.json", "JSONC.tmLanguage.json"],
  ["html/syntaxes/html.tmLanguage.json", "html.tmLanguage.json"],
  ["css/syntaxes/css.tmLanguage.json", "css.tmLanguage.json"],
  ["scss/syntaxes/scss.tmLanguage.json", "scss.tmLanguage.json"],
  ["markdown-basics/syntaxes/markdown.tmLanguage.json", "markdown.tmLanguage.json"],
  ["python/syntaxes/MagicPython.tmLanguage.json", "MagicPython.tmLanguage.json"],
  ["rust/syntaxes/rust.tmLanguage.json", "rust.tmLanguage.json"],
  ["go/syntaxes/go.tmLanguage.json", "go.tmLanguage.json"],
  ["cpp/syntaxes/c.tmLanguage.json", "c.tmLanguage.json"],
  ["cpp/syntaxes/cpp.tmLanguage.json", "cpp.tmLanguage.json"],
  ["java/syntaxes/java.tmLanguage.json", "java.tmLanguage.json"],
  ["shellscript/syntaxes/shell-unix-bash.tmLanguage.json", "shell-unix-bash.tmLanguage.json"],
  ["yaml/syntaxes/yaml.tmLanguage.json", "yaml.tmLanguage.json"],
  ["xml/syntaxes/xml.tmLanguage.json", "xml.tmLanguage.json"],
  ["diff/syntaxes/diff.tmLanguage.json", "diff.tmLanguage.json"],
  ["yaml/syntaxes/yaml-1.2.tmLanguage.json", "yaml-1.2.tmLanguage.json"],
  ["yaml/syntaxes/yaml-embedded.tmLanguage.json", "yaml-embedded.tmLanguage.json"],
  ["yaml/syntaxes/yaml-1.1.tmLanguage.json", "yaml-1.1.tmLanguage.json"],
  ["yaml/syntaxes/yaml-1.0.tmLanguage.json", "yaml-1.0.tmLanguage.json"],
  ["yaml/syntaxes/yaml-1.3.tmLanguage.json", "yaml-1.3.tmLanguage.json"],
  ["cpp/syntaxes/cpp.embedded.macro.tmLanguage.json", "cpp.embedded.macro.tmLanguage.json"],
  ["scss/syntaxes/sassdoc.tmLanguage.json", "sassdoc.tmLanguage.json"],
  ["python/syntaxes/MagicRegExp.tmLanguage.json", "MagicRegExp.tmLanguage.json"],
];

function patchMonacoPaintHook(src) {
  let out = src;
  out = out.replace(
    'get "hostPaintEditor"(){return h0["hostPaintEditor"]}',
    'get "hostPaintEditor"(){return function(){return (globalThis.__vscodelilPaintEditor||h0["hostPaintEditor"]).apply(this,arguments)}}',
  );
  out = out.replace(
    'get "hostCoordsToPosition"(){return h0["hostCoordsToPosition"]}',
    'get "hostCoordsToPosition"(){return function(){return (globalThis.__vscodelilCoordsToPosition||h0["hostCoordsToPosition"]).apply(this,arguments)}}',
  );
  // Avoid O(N) full-buffer getValue() reconstruction on every paint/scroll/keystroke when fastPaint is active:
  out = out.replace(
    'd,e,f,g,h,bb(i),a.languageId',
    'd,e,f,g,h,(globalThis.__vscodelilPaintEditor?og(i):bb(i)),a.languageId',
  );
  // Avoid O(N) full-buffer getValue() reconstruction inside applyEdits() when slicing the replaced range:
  out = out.replace(
    'j=a((t=b.buffer,da(t)),d,g)',
    'j=g>d?kb(b,m):Vg()',
  );
  if (!out.includes("__vscodelilPaintEditor") || !out.includes("og(i):bb(i)") || !out.includes("j=g>d?kb(b,m):Vg()")) {
    throw new Error("patchMonacoPaintHook failed: expected hook target not found in monaco.esm.js");
  }
  return out;
}

// Runtime files that LilScript modules import with `import extern` must exist next to the
// source at compile time and next to the output at run time: src/lib/ mirrors out/renderer/lib/.
function syncRuntimeLibs() {
  const libSrc = join(root, "src/lib");
  mkdirSync(join(libSrc, "monaco"), { recursive: true });
  const monacoRaw = readFileSync(join(monacolil, "monaco.esm.js"), "utf8");
  writeFileSync(join(libSrc, "monaco/monaco.esm.js"), patchMonacoPaintHook(monacoRaw), "utf8");
  cpSync(join(monacolil, "workers"), join(libSrc, "monaco/workers"), { recursive: true });
  const xtermJs = join(xtermlil, "xterm.js");
  if (existsSync(xtermJs)) {
    mkdirSync(join(libSrc, "xterm"), { recursive: true });
    cpSync(xtermJs, join(libSrc, "xterm/xterm.js"));
  }
  const tmJs = join(textmatelil, "vscode-textmate.js");
  if (existsSync(tmJs)) {
    mkdirSync(join(libSrc, "textmate"), { recursive: true });
    cpSync(tmJs, join(libSrc, "textmate/vscode-textmate.js"));
  }
  const onigJs = join(onigurumalil, "dist/vscode-oniguruma.js");
  const onigWasm = join(onigurumalil, "release/onig.wasm");
  if (existsSync(onigJs) && existsSync(onigWasm)) {
    mkdirSync(join(libSrc, "oniguruma"), { recursive: true });
    cpSync(onigJs, join(libSrc, "oniguruma/vscode-oniguruma.js"));
    cpSync(onigWasm, join(libSrc, "oniguruma/onig.wasm"));
  }
  const markedJs = join(markedlil, "marked.esm.js");
  if (existsSync(markedJs)) {
    mkdirSync(join(libSrc, "marked"), { recursive: true });
    cpSync(markedJs, join(libSrc, "marked/marked.esm.js"));
  }
  const dompurifyJs = join(dompurifylil, "dompurify.js");
  if (existsSync(dompurifyJs)) {
    mkdirSync(join(libSrc, "dompurify"), { recursive: true });
    cpSync(dompurifyJs, join(libSrc, "dompurify/dompurify.js"));
  }
  writeFileSync(join(libSrc, "themes.js"), themeModule());
  const outLib = join(rendererOut, "lib");
  rmSync(outLib, { recursive: true, force: true });
  cpSync(libSrc, outLib, {
    recursive: true,
    filter: (p) => !p.endsWith(".lil") && !p.endsWith(".manifest.json") && !p.endsWith(".DS_Store"),
  });
  const grammarsOut = join(rendererOut, "grammars");
  mkdirSync(grammarsOut, { recursive: true });
  for (const [relSrc, destName] of GRAMMAR_FILES) {
    const fullSrc = join(vendor, "extensions", relSrc);
    if (existsSync(fullSrc)) {
      cpSync(fullSrc, join(grammarsOut, destName));
    }
  }
}

function copyMainAssets() {
  const productSrc = join(root, "resources/product.json");
  if (existsSync(productSrc)) {
    cpSync(productSrc, join(out, "product.json"));
  }
  const extSrc = join(root, "resources/extensions");
  if (existsSync(extSrc)) {
    const extOut = join(out, "extensions");
    rmSync(extOut, { recursive: true, force: true });
    cpSync(extSrc, extOut, { recursive: true });
  }
  const binOut = join(out, "bin");
  mkdirSync(binOut, { recursive: true });
  if (existsSync(ripgrepBin)) {
    const dest = join(binOut, "rg");
    cpSync(ripgrepBin, dest);
    chmodSync(dest, 0o755);
  }
  if (existsSync(ptyHelperBin)) {
    const dest = join(binOut, "pty-helper");
    cpSync(ptyHelperBin, dest);
    chmodSync(dest, 0o755);
  }
}

function themeModule() {
  const index = JSON.parse(readFileSync(join(root, "resources/themes/css/index.json"), "utf8"));
  const colors = JSON.parse(readFileSync(join(root, "resources/themes/workbench-colors.json"), "utf8"));
  const tokenThemes = editorTokenThemes();
  const list = Object.entries(index).map(([label, v]) => ({
    label,
    id: label,
    file: v.file,
    themeClass: v.themeClass,
    base: colors[label]?.base ?? "vs-dark",
    editorBackground: colors[label]?.vars["--vscode-editor-background"] ?? "",
    editorForeground: colors[label]?.vars["--vscode-editor-foreground"] ?? "",
    editorTheme: tokenThemes[label] ?? null,
  }));
  return `// generated by scripts/build.mjs\nexport const themes = ${JSON.stringify(list)};\n`;
}

// Editor token colours: VS Code's theme JSON (TextMate scopes) mapped onto the editor's token
// names. The workbench colours come from the captured stylesheets instead.
function editorTokenThemes() {
  const dir = join(vendor, "extensions/theme-defaults/themes");
  const files = {
    "Dark 2026": "2026-dark.json",
    "Light 2026": "2026-light.json",
    "Dark Modern": "dark_modern.json",
    "Light Modern": "light_modern.json",
    "Dark+": "dark_plus.json",
    "Light+": "light_plus.json",
    "Visual Studio Dark": "dark_vs.json",
    "Visual Studio Light": "light_vs.json",
    "Default High Contrast": "hc_black.json",
    "Default High Contrast Light": "hc_light.json",
  };
  const parse = (file) => {
    const text = stripJsonc(readFileSync(join(dir, file), "utf8"));
    const json = JSON.parse(text);
    const parent = json.include ? parse(json.include.replace("./", "")) : { colors: {}, tokenColors: [] };
    return { colors: { ...parent.colors, ...(json.colors ?? {}) }, tokenColors: [...parent.tokenColors, ...(json.tokenColors ?? [])] };
  };
  const scopeToToken = [
    ["comment", "comment"],
    ["string.regexp", "regexp"],
    ["string", "string"],
    ["constant.numeric", "number"],
    ["constant.language", "keyword"],
    ["constant.character.escape", "string.escape"],
    ["keyword.operator", "operator"],
    ["keyword.control", "keyword.control"],
    ["keyword", "keyword"],
    ["storage.type", "keyword"],
    ["storage.modifier", "keyword"],
    ["storage", "keyword"],
    ["entity.name.type", "type"],
    ["entity.name.class", "type"],
    ["support.type", "type"],
    ["entity.name.function", "function"],
    ["support.function", "function"],
    ["entity.name.tag", "tag"],
    ["entity.other.attribute-name", "attribute.name"],
    ["support.type.property-name.json", "string.key.json"],
    ["meta.object-literal.key", "key"],
    ["variable.parameter", "variable.parameter"],
    ["variable", "variable"],
    ["punctuation.definition.tag", "delimiter.html"],
    ["markup.heading", "keyword.md"],
    ["markup.bold", "strong"],
    ["markup.italic", "emphasis"],
    ["markup.inline.raw", "variable.source"],
  ];
  const result = {};
  for (const [label, file] of Object.entries(files)) {
    if (!existsSync(join(dir, file))) continue;
    const theme = parse(file);
    const rules = new Map();
    for (const tc of theme.tokenColors) {
      const scopes = Array.isArray(tc.scope) ? tc.scope : String(tc.scope ?? "").split(",").map((s) => s.trim());
      for (const scope of scopes) {
        for (const [prefix, token] of scopeToToken) {
          if (scope === prefix && tc.settings?.foreground) {
            rules.set(token, { token, foreground: tc.settings.foreground.replace("#", ""), fontStyle: tc.settings.fontStyle });
          }
        }
      }
    }
    if (!rules.has("identifier") && rules.has("variable")) rules.set("identifier", { ...rules.get("variable"), token: "identifier" });
    const colors = {};
    for (const [k, v] of Object.entries(theme.colors)) if (k.startsWith("editor") || k.startsWith("editorLineNumber") || k.startsWith("editorCursor")) colors[k] = v;
    const base = /hc_light/.test(file) ? "hc-light" : /hc_black/.test(file) ? "hc-black" : /light/.test(file) ? "vs" : "vs-dark";
    result[label] = { base, inherit: true, rules: [...rules.values()], colors };
  }
  return result;
}

// VS Code's stylesheets, in the order its bundler emits them (base, platform, editor
// contributions the workbench uses, workbench), with url() assets copied next to the bundle.
function buildCss() {
  const src = join(vendor, "src/vs");
  const skip = [/\/test\//, /\/sessions\//, /\/contrib\/sessions\//, /\/contrib\/chat\//, /\/contrib\/inlineChat\//, /\/contrib\/mcp\//, /\/browser\/parts\/chat\//, /\/agentSessions?\//, /\/editor\/browser\/widget\/codeEditor\//, /\/editor\/browser\/viewParts\//, /\/editor\/standalone\//];
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".css") && !skip.some((r) => r.test(p))) files.push(p);
    }
  };
  for (const part of ["base", "platform", "editor", "workbench"]) walk(join(src, part));
  const media = join(rendererOut, "media");
  mkdirSync(media, { recursive: true });
  const rewrite = (css, fromFile) =>
    css.replace(/url\((['"]?)([^'")]+)\1\)/g, (all, q, ref) => {
      if (/^(data:|https?:|#|vscode-file:)/.test(ref)) return all;
      const file = resolve(dirname(fromFile), ref.split(/[?#]/)[0]);
      if (!existsSync(file)) return all;
      const name = createHash("sha1").update(file).digest("hex").slice(0, 8) + "-" + basename(file);
      cpSync(file, join(media, name));
      return `url('media/${name}')`;
    });
  let css = `/* VS Code ${JSON.parse(readFileSync(join(vendor, "package.json"), "utf8")).version} stylesheets, LilScript port */\n`;
  // codicon font (VS Code bundles it from @vscode/codicons)
  cpSync(join(root, "node_modules/@vscode/codicons/dist/codicon.ttf"), join(media, "codicon.ttf"));
  css += `@font-face{font-family:"codicon";font-display:block;src:url('media/codicon.ttf') format("truetype")}\n`;
  css += readFileSync(join(monacolil, "monaco.css"), "utf8") + "\n";
  for (const f of files) css += `/* ${relative(src, f)} */\n` + rewrite(readFileSync(f, "utf8"), f) + "\n";
  css += readFileSync(join(root, "resources/codicon-registry.css"), "utf8") + "\n";
  cpSync(join(vendor, "extensions/theme-seti/icons/seti.woff"), join(media, "seti.woff"));
  css += readFileSync(join(root, "resources/file-icon-theme.css"), "utf8").replace(/url\('vscode-file[^']*seti\\\.woff'\)/, "url('media/seti.woff')") + "\n";
  css += readFileSync(join(root, "resources/workbench-misc.css"), "utf8") + "\n";
  for (const extra of readdirSync(join(root, "src")).length ? collectPortCss() : []) css += extra;
  const minCss = minifyCss(css);
  writeFileSync(join(rendererOut, "workbench.css"), minCss);
  const themesOut = join(rendererOut, "themes");
  mkdirSync(themesOut, { recursive: true });
  for (const name of readdirSync(join(root, "resources/themes/css"))) {
    const srcPath = join(root, "resources/themes/css", name);
    const dstPath = join(themesOut, name);
    if (name.endsWith(".css")) {
      writeFileSync(dstPath, minifyCss(readFileSync(srcPath, "utf8")));
    } else {
      cpSync(srcPath, dstPath);
    }
  }
  console.log(`  css: ${files.length} VS Code stylesheets, ${(minCss.length / 1024) | 0} KiB (minified from ${(css.length / 1024) | 0} KiB)`);
}

// Fast O(N) string-aware CSS minifier (preserves strings, url(), and calc() operator spacing).
function minifyCss(src) {
  const parts = [];
  let i = 0;
  const n = src.length;
  let inQuote = "";
  let parenDepth = 0;
  let pendingSpace = false;
  let lastChar = "";
  let segStart = 0;
  const flush = (end) => {
    if (end > segStart) {
      parts.push(src.slice(segStart, end));
      lastChar = src[end - 1];
    }
  };
  while (i < n) {
    const c = src[i];
    if (inQuote) {
      if (c === "\\" && i + 1 < n) { i += 2; continue; }
      if (c === inQuote) inQuote = "";
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      flush(i);
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      segStart = i;
      continue;
    }
    if (c === '"' || c === "'") {
      if (pendingSpace) {
        if (lastChar && !"{}:;,>(".includes(lastChar)) { parts.push(" "); lastChar = " "; }
        pendingSpace = false;
      }
      inQuote = c;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      flush(i);
      pendingSpace = true;
      while (i < n && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r" || src[i] === "\f")) i++;
      segStart = i;
      continue;
    }
    if (c === "(") parenDepth++;
    else if (c === ")" && parenDepth > 0) parenDepth--;
    if (pendingSpace) {
      const tightRight = parenDepth === 0 ? "{};,>~" : "{};,";
      const tightLeft = parenDepth === 0 ? "{}:;,>~" : "{};,(";
      if (lastChar && !tightLeft.includes(lastChar) && !tightRight.includes(c)) {
        parts.push(" ");
        lastChar = " ";
      }
      pendingSpace = false;
    }
    if (c === "}" && lastChar === ";") {
      flush(i);
      if (parts.length > 0) {
        const lastPart = parts[parts.length - 1];
        if (lastPart.endsWith(";")) parts[parts.length - 1] = lastPart.slice(0, -1);
      }
      segStart = i;
    }
    i++;
  }
  flush(n);
  return parts.join("");
}

// Port-specific styles live next to their LilScript part as *.css.
function collectPortCss() {
  const list = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (p.includes("/src/lib")) continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".css")) list.push(`/* port: ${relative(root, p)} */\n` + readFileSync(p, "utf8") + "\n");
    }
  };
  walk(join(root, "src"));
  return list;
}

function writeHtml() {
  writeFileSync(
    join(rendererOut, "workbench.html"),
    `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: blob: vscode-file: https:; media-src 'self' vscode-file:; script-src 'self' vscode-file: 'unsafe-eval' 'wasm-unsafe-eval' blob:; style-src 'self' vscode-file: 'unsafe-inline'; font-src 'self' vscode-file: data:; connect-src 'self' vscode-file:; frame-src 'self' data: blob:; worker-src 'self' vscode-file: blob:">
<link rel="stylesheet" href="workbench.css">
<link rel="stylesheet" id="vscode-theme-css" href="themes/defaults-themes-2026-dark-json.css">
</head>
<body aria-label="">
<script type="module" src="workbench.js"></script>
</body>
</html>
`,
  );
}

console.log(`building (${profile})`);
if (!only || only === "renderer" || only === "css") {
  step("runtime libs", syncRuntimeLibs);
}
if (!only || only === "css") step("css", buildCss);
if (!only || only === "renderer") {
  step("html", writeHtml);
  step("renderer", () => compile("src/workbench.lil", join(rendererOut, "workbench.js"), ["--target", "js-module"]));
}
if (!only || only === "main") {
  step("main", () => compile("src/main/main.lil", join(out, "main.js"), ["--format", "cjs"]));
  step("preload", () => compile("src/main/preload.lil", join(out, "preload.js"), ["--format", "cjs"]));
  step("extHost", () => compile("src/main/extHostProcess.lil", join(out, "extHost.js"), ["--format", "cjs"]));
  step("main assets", copyMainAssets);
}
console.log(`built in ${Date.now() - t0} ms`);

// JSONC → JSON: drops // and /* */ comments outside strings, then trailing commas.
function stripJsonc(src) {
  let out = "", i = 0, inStr = false;
  while (i < src.length) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (c === "\\") { out += src[i + 1] ?? ""; i += 2; continue; }
      if (c === '"') inStr = false;
      i++; continue;
    }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
    out += c; i++;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}
