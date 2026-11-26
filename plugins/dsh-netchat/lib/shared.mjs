/**
 * Where the host-neutral parts of NetChat live, relative to this package.
 *
 * In the repository the dsh package sits beside the ZCode plugin and borrows
 * `core/`, `mcp/`, `ui/` and `skills/` from it. When packed, the same files are
 * copied under `shared/` so the package is self-contained, which is what
 * `dsh plugin add` needs. The code is identical in both layouts; only this
 * resolver differs.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHARED = join(HERE, "..", "shared");
const SIBLING = join(HERE, "..", "..", "zcode-net-chat");

/** The directory that holds `core/`, `mcp/`, `ui/` and `skills/`. */
export const SHARED_ROOT = existsSync(join(SHARED, "core", "consts.mjs")) ? SHARED : SIBLING;

/** A file inside the shared tree, as a `file://` URL (ESM imports on Windows need one). */
export function sharedUrl(...segments) {
  return new URL(segments.join("/"), `file:///${SHARED_ROOT.replaceAll("\\", "/")}/`).href;
}

export const PANEL_HTML = join(SHARED_ROOT, "ui", "panel.html");
export const MCP_SERVER = join(SHARED_ROOT, "mcp", "server.mjs");
