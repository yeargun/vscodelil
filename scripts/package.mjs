// Packages the app for macOS: dist/Code - LilScript.app, plus a .zip and a .dmg to download.
//
//   node scripts/package.mjs [--profile dev|fast|balanced|max] [--skip-build] [--no-dmg]
//
// The bundle is Electron's runtime with this app in Contents/Resources/app (package.json +
// out/), renamed and given VS Code's icon, then signed ad hoc so macOS on Apple silicon runs
// it. Nothing here is notarized: a downloaded copy opens with right-click > Open the first time.
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const productName = pkg.productName;
const profile = flag("profile", "fast");
const dist = join(root, "dist");
const out = join(dist, "app-out");
const appPath = join(dist, `${productName}.app`);
const run = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: "inherit", ...opts });
const t0 = Date.now();

if (!args.includes("--skip-build")) {
  const buildArgs = [join(root, "scripts/build.mjs"), "--profile", profile];
  if (args.includes("--no-lock")) buildArgs.push("--no-lock");
  run("node", buildArgs, { env: { ...process.env, VSCODELIL_OUT: out } });
}
if (!existsSync(join(out, "main.js"))) throw new Error(`no build in ${out}`);

// 1. Electron's runtime, renamed.
if (existsSync(appPath)) rmSync(appPath, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
run("ditto", [join(root, "node_modules/electron/dist/Electron.app"), appPath]);
const contents = join(appPath, "Contents");
const plist = join(contents, "Info.plist");
const set = (key, type, value) => {
  try {
    run("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, plist], { stdio: "ignore" });
  } catch {
    run("/usr/libexec/PlistBuddy", ["-c", `Add :${key} ${type} ${value}`, plist]);
  }
};
set("CFBundleName", "string", productName);
set("CFBundleDisplayName", "string", productName);
set("CFBundleIdentifier", "string", "com.itslil.code");
set("CFBundleShortVersionString", "string", pkg.version);
set("CFBundleVersion", "string", pkg.version);
set("CFBundleIconFile", "string", "Code.icns");
set("NSHighResolutionCapable", "bool", "true");
cpSync(join(root, "vendor/vscode/resources/darwin/code.icns"), join(contents, "Resources/Code.icns"));
rmSync(join(contents, "Resources/electron.icns"), { force: true });
rmSync(join(contents, "Resources/default_app.asar"), { force: true });

// 2. The app itself.
const app = join(contents, "Resources/app");
mkdirSync(app, { recursive: true });
const appPkg = { name: pkg.name, productName, version: pkg.version, description: pkg.description, main: "out/main.js", license: pkg.license };
writeFileSync(join(app, "package.json"), JSON.stringify(appPkg, null, 2) + "\n");
cpSync(out, join(app, "out"), { recursive: true });

// 3. Ad-hoc signature (Apple silicon refuses modified unsigned bundles).
for (const binName of ["rg", "pty-helper"]) {
  const binPath = join(app, "out/bin", binName);
  if (existsSync(binPath)) {
    chmodSync(binPath, 0o755);
    run("codesign", ["--force", "--sign", "-", binPath]);
  }
}
run("codesign", ["--force", "--deep", "--sign", "-", appPath]);
run("codesign", ["--verify", "--deep", "--strict", appPath]);

// 4. Downloadables.
const base = `${productName.replace(/ /g, "")}-${pkg.version}-darwin-${process.arch}`;
const zip = join(dist, `${base}.zip`);
rmSync(zip, { force: true });
run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, zip]);
let dmg = null;
if (!args.includes("--no-dmg")) {
  dmg = join(dist, `${base}.dmg`);
  rmSync(dmg, { force: true });
  const stage = join(dist, "dmg-stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  run("ditto", [appPath, join(stage, `${productName}.app`)]);
  run("ln", ["-s", "/Applications", join(stage, "Applications")]);
  run("hdiutil", ["create", "-quiet", "-volname", productName, "-srcfolder", stage, "-ov", "-format", "UDZO", dmg]);
  rmSync(stage, { recursive: true, force: true });
}
const mb = (p) => (statSync(p).size / 1048576).toFixed(1) + " MB";
console.log(`packaged in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`  ${appPath}`);
console.log(`  ${zip} (${mb(zip)})`);
if (dmg) console.log(`  ${dmg} (${mb(dmg)})`);
