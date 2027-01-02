// M233 P2-1: VirtualDocument disposes its hit-core adapter (air_hit_session_free)
// when the provider is cleared, replaced, or returns null / throws, so repeated
// boots over one shared core handle never leak air_hit_session slots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

const CORE_BYTES = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

function countedCore() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {}).exports;
  const counts = { created: 0, freed: 0 };
  const exportsObj = { ...real };
  exportsObj.air_hit_session_new = (...args) => {
    counts.created += 1;
    return real.air_hit_session_new(...args);
  };
  exportsObj.air_hit_session_free = (...args) => {
    counts.freed += 1;
    return real.air_hit_session_free(...args);
  };
  return {
    handle: { exports: exportsObj, memory: real.memory, capabilities: real.air_core_capabilities() },
    counts,
  };
}

function makeDoc() {
  const map = new Map();
  const d = createVirtualDocument();
  d._layoutProvider = (node) => map.get(node) ?? null;
  d.body.innerHTML = '<div id="a"></div>';
  const a = d.getElementById('a');
  map.set(a, { x: 0, y: 0, width: 50, height: 50 });
  return { d, a };
}

test('M233 P2-1: setHitCoreProvider(null) disposes the active hit-core adapter exactly once', () => {
  const { d, a } = makeDoc();
  const { handle, counts } = countedCore();
  d.setHitCoreProvider(handle);
  assert.equal(d.elementFromPoint(10, 10), a);
  assert.equal(d.elementFromPoint(20, 20), a);
  assert.equal(counts.created, 1, 'adapter + session created once and reused');
  assert.equal(counts.freed, 0);
  d.setHitCoreProvider(null);
  assert.equal(counts.freed, 1, 'clearing the provider releases the air_hit session');
  assert.equal(d.elementFromPoint(10, 10), null, 'cleared provider fails closed');
  assert.equal(counts.created, 1, 'no new session after clear');
  d.setHitCoreProvider(null);
  assert.equal(counts.freed, 1, 'repeated clear does not double-dispose');
});

test('M233 P2-1: replacing the provider disposes the previous adapter before creating the next', () => {
  const { d, a } = makeDoc();
  const first = countedCore();
  const second = countedCore();
  d.setHitCoreProvider(first.handle);
  assert.equal(d.elementFromPoint(10, 10), a);
  assert.deepEqual([first.counts.created, first.counts.freed], [1, 0]);
  d.setHitCoreProvider(second.handle);
  assert.equal(first.counts.freed, 1, 'previous adapter disposed on provider replacement');
  assert.equal(second.counts.created, 0, 'new adapter is lazy');
  assert.equal(d.elementFromPoint(10, 10), a);
  assert.equal(second.counts.created, 1);
  d.setHitCoreProvider(null);
  assert.equal(second.counts.freed, 1);
});

test('M233 P2-1: lazy provider source swap / null disposes the cached adapter; throw propagates (ADR-037)', () => {
  const { d, a } = makeDoc();
  const first = countedCore();
  const second = countedCore();
  let current = first.handle;
  d.setHitCoreProvider(() => current);
  assert.equal(d.elementFromPoint(10, 10), a);
  assert.deepEqual([first.counts.created, first.counts.freed], [1, 0]);
  current = second.handle;
  assert.equal(d.elementFromPoint(10, 10), a, 'source swap creates the new adapter');
  assert.equal(first.counts.freed, 1, 'old adapter disposed on source swap');
  assert.equal(second.counts.created, 1);
  current = null;
  assert.equal(d.elementFromPoint(10, 10), null, 'provider returning null fails closed');
  assert.equal(second.counts.freed, 1, 'adapter disposed when provider yields null');
  current = second.handle;
  assert.equal(d.elementFromPoint(10, 10), a, 'provider restored creates a fresh adapter');
  assert.equal(second.counts.created, 2);
  let throwNow = false;
  d.setHitCoreProvider(() => {
    if (throwNow) throw new Error('provider boom');
    return second.handle;
  });
  assert.equal(d.elementFromPoint(10, 10), a);
  const createdBeforeThrow = second.counts.created;
  assert.equal(createdBeforeThrow, 3, 'provider swap to equivalent handle recreates its adapter');
  assert.equal(second.counts.freed, 2, 'previous adapter disposed when provider is replaced');
  throwNow = true;
  assert.throws(() => d.elementFromPoint(10, 10), (err) => err && err.message === 'provider boom',
    'throwing provider propagates fail-closed (ADR-037)');
  assert.equal(second.counts.freed, 2,
    'provider throws before cached adapter disposal; handle detaches reference and rethrows');
  throwNow = false;
  assert.equal(d.elementFromPoint(10, 10), a, 'provider recovers after throw without retaining stale adapter');
  assert.equal(second.counts.created, 4);
  assert.equal(second.counts.freed, 2);
  d.setHitCoreProvider(null);
  assert.equal(second.counts.freed, 3, 'later clear disposes the current cached adapter once');
});
