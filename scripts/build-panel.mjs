#!/usr/bin/env node
// Builds the panel: plugins/zcode-net-chat/ui/src/ (Vue single-file components) into the one
// self-contained plugins/zcode-net-chat/ui/panel.html that both hosts ship.
//
// The panel runs in an iframe sandboxed with `allow-scripts` only, under a CSP that allows no
// external resource and no eval — so the product has to be one HTML file with its script and
// styles inlined, and the script must not need the runtime template compiler (it compiles with
// `new Function`). That is why every component is a .vue file: plugin-vue compiles its template
// at build time, and the compiler never reaches the page. A `template: "..."` string would be
// left as is by the build and render nothing, without a word of error. The check at the end
// refuses such a product.
//
//   node scripts/build-panel.mjs            build ui/panel.html
//   node scripts/build-panel.mjs --check    fail if ui/panel.html is not what the sources build to
//
// The version in src/version.js is written by scripts/release.mjs before it builds.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const UI = join(ROOT, "plugins", "zcode-net-chat", "ui");
// Vite builds into a side directory (it refuses the root itself as outDir); the one file that
// is the product is then moved up to ui/panel.html.
const STAGE = join(UI, ".build");
const OUT = join(UI, "panel.html");

if (!existsSync(join(ROOT, "node_modules", "vite"))) {
  console.error("build-panel: node_modules is missing; run `npm install` in the repository root first");
  process.exit(1);
}

function build() {
  // Never --emptyOutDir: the output directory is ui/, where the sources live too.
  const run = spawnSync(process.execPath, [join(ROOT, "node_modules", "vite", "bin", "vite.js"), "build", "--config", join(UI, "vite.config.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (run.status !== 0) {
    console.error(run.stdout);
    console.error(run.stderr);
    process.exit(1);
  }
  const built = join(STAGE, "panel.html");
  if (!existsSync(built)) {
    console.error("build-panel: the build produced no panel.html");
    process.exit(1);
  }
  renameSync(built, OUT);
  rmSync(STAGE, { recursive: true, force: true });
  const kb = (readFileSync(OUT).length / 1024).toFixed(1);
  console.log(`build-panel: ui/panel.html ${kb} kB built from ui/src`);
}

function check() {
  const before = readFileSync(OUT);
  build();
  if (!readFileSync(OUT).equals(before)) {
    console.error("build-panel: ui/panel.html is not what ui/src builds to; run `npm run build:panel` and commit the result");
    process.exit(1);
  }
  console.log("build-panel: ui/panel.html is up to date");
}

if (process.argv.includes("--check")) check();
else build();
