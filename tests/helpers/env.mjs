// Guard for every test that starts a NetChat service or touches the rendezvous file.
//
// The suite must never bind the ports a real installation on this machine owns, never announce
// itself to real installations on the LAN, and never rewrite a real installation's rendezvous
// file. `NETCHAT_TEST_PORTS` shifts all of that out of the way (see core/consts.mjs). A test run
// without it would silently do all three, so this refuses to let the suite start.
import assert from "node:assert/strict";
import * as C from "../../plugins/zcode-net-chat/core/consts.mjs";
import { rendezvousPath } from "../../plugins/zcode-net-chat/core/client.mjs";
import { syncShared } from "../../scripts/shared.mjs";

/**
 * Makes the dsh package's `shared/` a mirror of the ZCode plugin, so the package can be loaded
 * straight from the repository: it imports the core statically from `../shared/...` (which is what
 * dsh's hot reload needs — see plugins/dsh-netchat/lib/shared.mjs), and the mirror is not tracked.
 * Call it before importing anything under plugins/dsh-netchat, which means a dynamic import after
 * this call: a static import at the top of the test file would be evaluated first.
 */
export function ensureShared() {
  return syncShared();
}

/** Call once at the top of a test file, before anything binds a port. */
export function requireTestMode() {
  assert.equal(C.TEST_MODE, true, "run the suite with NETCHAT_TEST_PORTS set (e.g. NETCHAT_TEST_PORTS=-10000); without it the tests would use the real installation's ports");
  // The shifted ports must not overlap the range a real installation can occupy.
  const realLow = 47920;
  const realHigh = 47921 + C.HTTP_PORT_ATTEMPTS - 1;
  const testLow = Math.min(C.UDP_PORT, C.HTTP_PORT);
  const testHigh = Math.max(C.UDP_PORT, C.HTTP_PORT) + C.HTTP_PORT_ATTEMPTS - 1;
  assert.ok(testHigh < realLow || testLow > realHigh, `test ports ${testLow}-${testHigh} overlap the real installation's ${realLow}-${realHigh}`);
  assert.match(rendezvousPath(), /-test[/\\]service\.json$/, "tests must use their own rendezvous file");
}
