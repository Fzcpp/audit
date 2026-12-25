// Pure bridge-arm verdict for the M2 dual-run (browser-free, no imports).
//
// The remote worker (remote-worker.mjs) reads back
// { installError, bridgeStats } from the page at arm end and derives the
// arm's installStatus/ok here. Kept in its own module — NOT in
// remote-worker.mjs — so Node unit tests can pin the "missing stats must
// fail the bridge arm" contract without loading the worker's
// playwright-only createRequire path (which does not exist locally).
//
//   - bridge arm + installError        -> 'install-error', ok=false
//   - bridge arm + stats null/absent   -> 'missing-stats', ok=false
//   - bridge arm + stats object        -> 'installed', ok=true
//   - non-bridge arms                  -> 'not-applicable', ok=true
// A stats-shaped { installError } envelope is normalized to a plain
// error string so downstream consumers never have to sniff envelopes.
export function bridgeArmVerdict(arm, readback) {
  const rb = readback && typeof readback === 'object' ? readback : {};
  let installError = rb.installError != null ? String(rb.installError) : null;
  let bridgeStats = rb.bridgeStats != null ? rb.bridgeStats : null;
  if (installError == null && bridgeStats == null && rb.stats && typeof rb.stats === 'object') {
    bridgeStats = rb.stats;
  }
  if (arm !== 'bridge-guard') {
    return { installStatus: 'not-applicable', ok: true, installError, bridgeStats };
  }
  if (installError) {
    return { installStatus: 'install-error', ok: false, installError, bridgeStats };
  }
  if (bridgeStats == null || typeof bridgeStats !== 'object') {
    return { installStatus: 'missing-stats', ok: false, installError: null, bridgeStats: null };
  }
  return { installStatus: 'installed', ok: true, installError: null, bridgeStats };
}
