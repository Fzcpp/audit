// Shared ABI 5 unified-core fixture for air-vnode hit-test tests.
// Production document.elementFromPoint / elementsFromPoint route through
// src/air-input/hit-core-adapter.mjs with an injected core; tests load the
// committed crates/audit-core/dist-v5/audit_core.wasm (CORE_WASM_RELATIVE_PATH)
// once per process at the only supported core ABI profile (ABI 5).
import { readFileSync } from 'node:fs';
import {
  CORE_WASM_RELATIVE_PATH,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';

let cachedCore = null;

export function abi5HitCore() {
  if (cachedCore === null) {
    const bytes = new Uint8Array(readFileSync(new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url)));
    cachedCore = loadCoreWasm({ wasmBytes: bytes });
  }
  return cachedCore;
}

export function attachHitCore(doc) {
  if (typeof doc.setHitCoreProvider === 'function') doc.setHitCoreProvider(() => abi5HitCore());
  return doc;
}
