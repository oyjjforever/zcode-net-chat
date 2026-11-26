/**
 * The LAN service, from the shared core. Everything here is the same `core/` the
 * ZCode plugin runs; only the `host` object differs, and that is `host.mjs`.
 */
import { sharedUrl } from "./shared.mjs";

export const { createRuntime } = await import(sharedUrl("core", "client.mjs"));
