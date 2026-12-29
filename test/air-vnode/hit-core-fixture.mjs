// Shared ABI v2 unified-core fixture for air-vnode hit-test tests.
// Production document.elementFromPoint / elementsFromPoint route through
// src/air-input/hit-core-adapter.mjs with an injected core; tests load the
// committed crates/audit-core/dist-v2/audit_core.wasm once per process.
import { readFileSync } from 'node:fs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';

let cachedCore = null;

export function v2HitCore() {
  if (cachedCore === null) {
    const bytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));
    cachedCore = loadCoreWasm({ wasmBytes: bytes, abi: 2 });
  }
  return cachedCore;
}

export function attachHitCore(doc) {
  if (typeof doc.setHitCoreProvider === 'function') doc.setHitCoreProvider(() => v2HitCore());
  return doc;
}
