#!/usr/bin/env node
// Deploys docs/site/* + out/web/* (at /web/) to an orphan `gh-pages` branch
// so `main` stays pure source (<120 KB docs) while https://yeargun.github.io/vscodelil/
// serves both the interactive report and the live browser Web Workbench.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const siteSrc = join(root, "docs/site");
const webSrc = join(root, "out/web");
const stage = join(root, ".tmp/gh-pages-stage");

if (!existsSync(join(siteSrc, "index.html"))) {
  throw new Error("Missing docs/site/index.html");
}
if (!existsSync(join(webSrc, "workbench.web.js"))) {
  throw new Error("Missing out/web/workbench.web.js — run `node scripts/build-web.mjs --profile fast --no-lock` first");
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

cpSync(siteSrc, stage, { recursive: true, dereference: true });
cpSync(webSrc, join(stage, "web"), { recursive: true });
// Disable Jekyll so filenames/underscores/assets serve verbatim
writeFileSync(join(stage, ".nojekyll"), "", "utf8");

const remoteUrl = execFileSync("git", ["remote", "get-url", "origin"], { cwd: root, encoding: "utf8" }).trim();
const mainSha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

const git = (args) => execFileSync("git", args, { cwd: stage, stdio: "inherit" });
git(["init", "-b", "gh-pages"]);
git(["config", "user.name", execFileSync("git", ["config", "user.name"], { cwd: root, encoding: "utf8" }).trim() || "yeargun"]);
git(["config", "user.email", execFileSync("git", ["config", "user.email"], { cwd: root, encoding: "utf8" }).trim() || "yeargun@users.noreply.github.com"]);
git(["add", "."]);
git(["commit", "-m", `Deploy interactive VS Code report & live Web Workbench (from main@${mainSha})`]);
git(["remote", "add", "origin", remoteUrl]);
git(["push", "--force", "origin", "gh-pages"]);

rmSync(stage, { recursive: true, force: true });
console.log("\nDeployed gh-pages cleanly from main@" + mainSha);
