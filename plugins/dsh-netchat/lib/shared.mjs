/**
 * Where the host-neutral parts of NetChat live, relative to this package.
 *
 * In the repository the dsh package sits beside the ZCode plugin and borrows
 * `core/`, `mcp/`, `ui/` and `skills/` from it; when packed, the same files are
 * copied under `shared/` so the package is self-contained, which is what
 * `dsh plugin add` needs.
 *
 * The code reaches them through one path in both layouts — static imports of
 * `../shared/...` — and in the repository `shared/` is a mirror of the ZCode
 * plugin that the test suite refreshes before it loads anything
 * (`scripts/shared.mjs`). It used to be resolved at run time instead, with
 * `await import(sharedUrl(...))`, and that broke hot upgrades: dsh's HMR
 * replaces a changed module together with the modules that statically import
 * it, so a core file reached only through a dynamic `import()` stayed cached
 * with its old version while the entry was re-evaluated against it
 * (`runtime.expose is not a function`, 0.2.17 -> 0.3.9).
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SHARED_ROOT = join(HERE, "..", "shared");

export { SHARED_ROOT };

export const PANEL_HTML = join(SHARED_ROOT, "ui", "panel.html");
export const MCP_SERVER = join(SHARED_ROOT, "mcp", "server.mjs");
