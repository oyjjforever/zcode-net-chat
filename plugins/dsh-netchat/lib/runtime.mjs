/**
 * The LAN service, from the shared core. Everything here is the same `core/` the
 * ZCode plugin runs; only the `host` object differs, and that is `host.mjs`.
 *
 * The import is static on purpose: it puts this file between `core/client.mjs`
 * and the plugin entry in the module graph dsh's HMR walks, so a hot upgrade
 * replaces the core with the entry instead of leaving the old one cached.
 */
export { createRuntime } from "../shared/core/client.mjs";
