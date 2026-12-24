import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import { createLk2LayoutBridge } from '../../src/layout-l2/bridge.mjs';
import { requireWasm } from './helpers.mjs';

const FONT_STYLE = { fontFamily: 'sans-serif', fontSize: '16px', lineHeight: '20px' };

function buildReviewTemplate() {
  return {
    templateId: 'regression.card',
    nodes: [{
      tag: 'div',
      style: { display: 'flex', flexDirection: 'row', width: '400px', height: '100px', columnGap: '8px' },
      children: [
        { tag: 'div', style: { display: 'block', width: '120px', height: '40px' } },
        { tag: 'div', style: { display: 'block', width: '80px', height: '40px' } },
        { tag: 'p', style: { display: 'block', ...FONT_STYLE }, text: 'hi' },
      ],
    }],
    slots: [
      { name: 'childAWidth', type: 'style', targetLocalIndex: 1, prop: 'width' },
      { name: 'wSlot', type: 'style', targetLocalIndex: 1, prop: 'width' },
      { name: 'rootGap', type: 'style', targetLocalIndex: 0, prop: 'columnGap' },
    ],
  };
}

async function makeBridgeWithSession(wasmBytes, extraOpts = {}) {
  const session = await createLk2SessionFromWasm(wasmBytes, { capacity: 256, poolSize: 8 });
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: session.poolKeys.slice(), ...extraOpts });
  return { session, bridge };
}

test('P1-1 scene 1 (real wasm): committed 120->160 delta survives subsequent bad-ops local Full fallback via getRect', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { bridge } = await makeBridgeWithSession(info.wasmBytes);
  bridge.mount('A', buildReviewTemplate(), { originX: 20, originY: 30 });

  const d1 = bridge.applyDelta('A', [{ name: 'childAWidth', value: '160px' }]);
  assert.equal(d1.kind, 'delta');
  assert.equal(d1.fallback, false);
  assert.equal(bridge.getRect('A', 1).w, 160, 'after first delta child A width is 160');

  const res = bridge.sendRawDelta('A', [{ op: 'SetStyle', nodeId: 999999, styleId: 1 }], { reason: 'inject-bad-ops' });
  assert.equal(res.ok, true);
  assert.equal(res.fallback, true);
  assert.equal(res.kind, 'full');
  assert.equal(bridge.getRect('A', 1).w, 160, 'child A width MUST stay 160 after local Full fallback (not revert to 120)');
  const r0 = bridge.getRect('A', 0);
  const r1 = bridge.getRect('A', 1);
  const r2 = bridge.getRect('A', 2);
  assert.equal(r1.x - r0.x, 0, 'child A relative x still 0');
  assert.ok(Math.abs((r2.x - r1.x) - 168) < 0.01, `sibling B x relative to child A reflects width 160 + gap 8 = 168, got ${r2.x - r1.x}`);

  // Next delta after fallback continues from current state (160 -> 175)
  const d2 = bridge.applyDelta('A', [{ name: 'childAWidth', value: '175px' }]);
  assert.equal(d2.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 175);
});

test('P1-1 scene 2 (real wasm): failed delta writing 200->210 recovers via local Full to 210 with consistent slotValues & getRect', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { session, bridge } = await makeBridgeWithSession(info.wasmBytes);
  bridge.mount('A', buildReviewTemplate(), { originX: 0, originY: 0 });
  bridge.applyDelta('A', [{ name: 'wSlot', value: '200px' }]);
  assert.equal(bridge.getRect('A', 1).w, 200);

  // Intercept one sendDelta on lk2Session to throw protocol error without executing delta
  const origSendDelta = session.sendDelta.bind(session);
  let injected = false;
  session.sendDelta = (payload) => {
    if (!injected) {
      injected = true;
      // Reset wasm session state to awaiting_full via a real protocol error on a non-existent node or throw session error
      const err = new Error('injected kernel protocol failure');
      err.name = 'Lk2SessionError';
      err.code = 'PROTOCOL_ERROR';
      err.status = 2;
      throw err;
    }
    return origSendDelta(payload);
  };

  try {
    const res = bridge.applyDelta('A', [{ name: 'wSlot', value: '210px' }]);
    assert.equal(res.ok, true);
    assert.equal(res.fallback, true);
    assert.equal(res.kind, 'full');
    assert.equal(bridge.getRect('A', 1).w, 210, 'getRect width after Full fallback must be 210');
    assert.equal(bridge.getInstanceState('A').slotValues.wSlot, '210px');
    assert.equal(bridge.getInstanceState('A').currentState.slotValues.wSlot, '210px');
    // Subsequent delta to 230 works on live kernel session (not stuck in awaiting_full)
    const next = bridge.applyDelta('A', [{ name: 'wSlot', value: '230px' }]);
    assert.equal(next.kind, 'delta');
    assert.equal(bridge.getRect('A', 1).w, 230);
  } finally {
    session.sendDelta = origSendDelta;
  }
});

test('P1-1 scene 3 (real wasm): anonymous nodeLocalIndex style patch 100->180 survives bad-ops Full fallback', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { bridge } = await makeBridgeWithSession(info.wasmBytes);
  bridge.mount('A', buildReviewTemplate(), { originX: 0, originY: 0 });
  assert.equal(bridge.getRect('A', 1).w, 120);

  const d = bridge.applyDelta('A', [{ nodeLocalIndex: 1, style: { width: '180px' } }]);
  assert.equal(d.kind, 'delta');
  assert.equal(bridge.getRect('A', 1).w, 180, 'anonymous nodeLocalIndex style patch applied');

  const bad = bridge.sendRawDelta('A', [{ op: 'SetStyle', nodeId: 888888, styleId: 1 }], { reason: 'anon-bad-ops' });
  assert.equal(bad.ok, true);
  assert.equal(bad.fallback, true);
  assert.equal(bridge.getRect('A', 1).w, 180, 'anonymous patch width 180 must survive local Full fallback');
});

test('P1-1 text & Full-failure rollback: text deltas survive Full, and when Full itself fails state rolls back consistently with ok:false', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { session, bridge } = await makeBridgeWithSession(info.wasmBytes);
  bridge.mount('A', buildReviewTemplate(), { originX: 5, originY: 6 });

  bridge.applyDelta('A', [{ nodeLocalIndex: 3, text: 'PERSISTENT-TEXT-VALUE' }]);
  const bad = bridge.sendRawDelta('A', [{ op: 'SetStyle', nodeId: 777777, styleId: 1 }]);
  assert.equal(bad.ok, true);
  // Text node inside 400px flex stays stretched, check lineWidth in bridge SoA matches expected advance count
  const ea = bridge.getInstanceState('A');
  const lineIdx = ea.soa.lineNodeIds.indexOf(ea.nodeIds[3]);
  assert.ok(lineIdx >= 0);
  const lineOffset = ea.soa.nodeLineOffset[lineIdx];
  assert.ok(ea.soa.lineWidth[lineOffset] > 100, `updated text line width preserved after local Full, got ${ea.soa.lineWidth[lineOffset]}`);

  // Now force Full itself to fail and verify ok:false + no JS/kernel state split
  const widthBeforeFail = bridge.getRect('A', 1).w;
  const origSendFull = session.sendFull.bind(session);
  session.sendFull = () => {
    const err = new Error('forced Full failure');
    err.name = 'Lk2SessionError';
    err.code = 'PROTOCOL_ERROR';
    err.status = 2;
    throw err;
  };
  // Also inject a delta failure via wrapper on bridge.applyDelta path so Full is actually attempted and fails
  const origSendDelta = session.sendDelta.bind(session);
  session.sendDelta = () => {
    const err = new Error('forced Delta failure');
    err.name = 'Lk2SessionError';
    err.code = 'PROTOCOL_ERROR';
    err.status = 2;
    throw err;
  };
  try {
    const res = bridge.applyDelta('A', [{ name: 'childAWidth', value: '299px' }]);
    assert.equal(res.ok, false, 'when Full also fails bridge must report ok:false, never lie ok:true');
    assert.equal(res.failed, true);
    assert.equal(ea.slotValues.childAWidth, undefined, 'slotValues rolled back so it does not claim uncommitted 299px');
    assert.equal(bridge.getRect('A', 1).w, widthBeforeFail, 'last valid geometry retained');
  } finally {
    session.sendFull = origSendFull;
    session.sendDelta = origSendDelta;
  }
});

test('P1-2 (real wasm): multiple markStyleChange before one flush merge changedSlots and persist through later Full fallback', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const { bridge } = await makeBridgeWithSession(info.wasmBytes);
  const scheduler = bridge.createScheduler();
  bridge.mount('m', buildReviewTemplate(), { originX: 10, originY: 20 });

  bridge.markStyleChange('m', { kind: 'layout', changedSlots: [{ name: 'childAWidth', value: '150px' }] });
  bridge.markStyleChange('m', { kind: 'layout', changedSlots: [{ name: 'rootGap', value: '24px' }] });
  scheduler.flush('merged-changes');

  assert.equal(scheduler.getRect('m', 1).w, 150, 'childAWidth=150 preserved alongside second markStyleChange');
  const r1 = bridge.getRect('m', 1);
  const r2 = bridge.getRect('m', 2);
  assert.ok(Math.abs((r2.x - (r1.x + r1.w)) - 24) < 0.01, `rootGap=24 applied between child A and B, got gap=${r2.x - (r1.x + r1.w)}`);
  assert.equal(bridge.getInstanceState('m').slotValues.childAWidth, '150px', 'scheduler path committed childAWidth into slotValues');
  assert.equal(bridge.getInstanceState('m').slotValues.rootGap, '24px', 'scheduler path committed rootGap into slotValues');

  // Trigger Full fallback via bad ops; both merged changes must survive
  const bad = bridge.sendRawDelta('m', [{ op: 'SetStyle', nodeId: 555555, styleId: 1 }]);
  assert.equal(bad.ok, true);
  assert.equal(bad.fallback, true);
  assert.equal(bridge.getRect('m', 1).w, 150, 'childAWidth=150 survives Full after scheduler flush');
  const br1 = bridge.getRect('m', 1);
  const br2 = bridge.getRect('m', 2);
  assert.ok(Math.abs((br2.x - (br1.x + br1.w)) - 24) < 0.01, 'rootGap=24 survives Full after scheduler flush');

  // Also three writes merging same-name (latest wins) + different-name + object map input
  bridge.markStyleChange('m', { kind: 'layout', changedSlots: { rootGap: '10px', childAWidth: '140px' } });
  bridge.markStyleChange('m', { kind: 'layout', changedSlots: [{ name: 'childAWidth', value: '165px' }] });
  bridge.markStyleChange('m', { kind: 'layout', changedSlots: [{ name: 'rootGap', value: '30px' }] });
  scheduler.flush('merged-again');
  assert.equal(bridge.getRect('m', 1).w, 165);
  const c1 = bridge.getRect('m', 1);
  const c2 = bridge.getRect('m', 2);
  assert.ok(Math.abs((c2.x - (c1.x + c1.w)) - 30) < 0.01);
});

test('P2-1 (real wasm): external createLayoutScheduler({ session: lk2Session }) + bridge.registerInScheduler recovers bad ops keeping tier L2 and geometryStore record semantics', async (t) => {
  const info = requireWasm(t);
  if (!info) return;
  const session = await createLk2SessionFromWasm(info.wasmBytes, { capacity: 256, poolSize: 8 });
  const externalScheduler = createLayoutScheduler({ session });
  const originalGeometryStore = externalScheduler.geometryStore;
  const bridge = createLk2LayoutBridge({ lk2Session: session, treeKeyPool: session.poolKeys.slice() });

  bridge.mount('ext', buildReviewTemplate(), { originX: 40, originY: 50, registerInScheduler: false });
  bridge.registerInScheduler('ext', externalScheduler);

  assert.equal(externalScheduler.geometryStore, originalGeometryStore, 'external scheduler geometryStore not replaced with incompatible object');
  assert.equal(externalScheduler.geometryStore.get('ext'), externalScheduler.getInstance('ext'), 'geometryStore.get returns scheduler record, not bridge binding');

  // Pre-change width to 140 via L2 delta so we also verify recovery preserves committed width
  const pre = bridge.applyDelta('ext', [{ name: 'childAWidth', value: '140px' }]);
  assert.equal(pre.kind, 'delta');
  assert.equal(externalScheduler.getRect('ext', 1).w, 140);

  // Inject bad ops via external scheduler markStyleChange + flush (reviewer's exact reproduction path)
  externalScheduler.markStyleChange('ext', { kind: 'layout', ops: [{ op: 'SetStyle', nodeId: 999999, styleId: 1 }] });
  externalScheduler.flush('external-bad-ops');

  const rec = externalScheduler.getInstance('ext');
  assert.equal(rec.tier, 'L2', 'external scheduler instance stays in L2 after bridge local Full recovery (no L3 downgrade)');
  assert.equal(rec.pinnedL3, false, 'circuit not pinned to L3');
  assert.equal(rec.l3FallbackPending, false);
  assert.equal(externalScheduler.getRect('ext', 1).w, 140, 'external scheduler getRect reflects committed 140 width');
  assert.equal(externalScheduler.geometryStore.get('ext'), rec);
});
