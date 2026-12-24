#!/usr/bin/env node
// The dsh package's `shared/` directory, as a mirror of the ZCode plugin.
//
// plugins/dsh-netchat does not carry its own copy of `core/`, `mcp/`, `ui/` and `skills/`: the two
// packages share them. The dsh package imports them statically from `../shared/...`, which is what
// dsh's hot reload needs — it replaces a changed module together with its static importers, so the
// core has to be in the entry's import graph (see plugins/dsh-netchat/lib/shared.mjs) — and a static
// import cannot choose between two layouts at run time. So `shared/` has to exist in the repository
// too. It is not tracked: a committed copy would go stale beside the source, which is what
// .gitignore keeps out. Instead it is rebuilt from the source before anything loads the package, by
// the test suite (tests/helpers/env.mjs) and by the packer (scripts/pack.mjs).
//
//   node scripts/shared.mjs          rebuild shared/ if it differs from the source, and report
//
// The comparison is by content, so the result does not depend on timestamps: a mirror is rebuilt
// when some file differs from the source or the source has a file the mirror lacks. A file that
// the mirror has and the source lacks is ignored; the packer stages `shared/` from scratch anyway.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(ROOT, "plugins", "zcode-net-chat");
export const SHARED = join(ROOT, "plugins", "dsh-netchat", "shared");

/** The directories of the ZCode plugin that make up the shared tree, and nothing else. */
export const SHARED_DIRS = ["core", "mcp", "ui", "skills"];
/**
 * Files under a shared directory that are not shared. The panel's sources (ui/src, ui/index.html,
 * ui/vite.config.mjs) are what ui/panel.html is built from (scripts/build-panel.mjs); the dsh
 * package ships the built page, as the ZCode plugin does, and runs no build of its own.
 */
export const NOT_SHARED = ["ui/src", "ui/index.html", "ui/vite.config.mjs"];

/** Every file below `dir`, as [path relative to `base`, absolute source path]. */
function filesUnder(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) filesUnder(full, base, out);
    else out.push([relative(base, full), full]);
  }
  return out;
}

/** The shared tree as the source has it now: [path under shared/, absolute source path]. */
export function sharedFiles() {
  return SHARED_DIRS.flatMap((dir) => {
    const from = join(SOURCE, dir);
    // Paths are relative to the ZCode plugin, so they keep the top-level directory (`core/x.mjs`).
    if (!existsSync(from)) return [];
    return filesUnder(from, SOURCE).filter(([name]) => {
      const path = name.replaceAll("\\", "/");
      return !NOT_SHARED.some((skip) => path === skip || path.startsWith(`${skip}/`));
    });
  });
}

const sameContent = (a, b) => readFileSync(a).equals(readFileSync(b));

/**
 * Makes `plugins/dsh-netchat/shared/` a copy of the shared directories as they are now: a mirror
 * that differs from the source is replaced whole, one that already matches is left alone.
 * @returns `"unchanged"` or `"rebuilt"`.
 */
export function syncShared() {
  const wanted = sharedFiles();
  const current =
    wanted.length > 0 &&
    wanted.every(([name, file]) => {
      const target = join(SHARED, name);
      try {
        return statSync(target).isFile() && sameContent(target, file);
      } catch {
        return false;
      }
    });
  if (current) return "unchanged";
  rmSync(SHARED, { recursive: true, force: true });
  for (const [name, file] of wanted) {
    const target = join(SHARED, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file, target);
  }
  return "rebuilt";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = syncShared();
  console.log(`shared: ${result} — ${sharedFiles().length} files under ${relative(ROOT, SHARED).replaceAll("\\", "/")} (${SHARED_DIRS.join(", ")})`);
}
