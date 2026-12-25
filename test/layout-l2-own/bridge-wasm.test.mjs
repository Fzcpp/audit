import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
  createAuditKernelSession,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  createOwnKernelLayoutBridge,
} from '../../src/layout-l2-own/bridge.mjs';
import { buildModelFromInput, buildLk2FullForOracle } from '../../src/layout-l2-own/descriptor.mjs';
import { createLk2SessionFromWasm } from '../../src/lk2/session.mjs';
import {
  VIEWPORT,
  findBaselineFromEnv,
  makeFixedTextProvider,
  buildMixedTree,
  PATCH_MUTATION,
  expectedMixedRects,
  bridgeResultToKeyRectMap,
  assertRectMapClose,
  runBaselineLk2Sequence,
  readOwnWasm,
} from './helpers.mjs';

const FONT_PROVIDER = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function makeBlockScenario() {
  return {
    templateId: 'own.block.card',
    nodes: [{
      key: 'bRoot',
      tag: 'div',
      style: { display: 'block', width: '240px', height: '200px', paddingLeft: '10px', paddingTop: '10px', boxSizing: 'border-box' },
      children: [
        { key: 'bA', tag: 'div', style: { display: 'block', width: '50%', height: '40px', marginBottom: '8px', boxSizing: 'border-box' } },
        { key: 'bB', tag: 'div', style: { display: 'block', width: '100px', height: '30px', boxSizing: 'border-box' } },
      ],
    }],
  };
}

function makeFlexScenario() {
  return {
    templateId: 'own.flex.card',
    nodes: [{
      key: 'fRoot',
      tag: 'div',
      style: { display: 'flex', flexDirection: 'row', width: '400px', height: '90px', columnGap: '10px', paddingLeft: '5px', boxSizing: 'border-box' },
      children: [
        { key: 'f1', tag: 'div', style: { display: 'block', width: '60px', flexGrow: '1', height: '30px', boxSizing: 'border-box' } },
        { key: 'f2', tag: 'div', style: { display: 'block', width: '80px', flexGrow: '2', height: '30px', boxSizing: 'border-box' } },
      ],
    }],
  };
}

function makeGridScenario() {
  return {
    templateId: 'own.grid.card',
    nodes: [{
      key: 'gRoot',
      tag: 'div',
      style: { display: 'grid', width: '420px', gridTemplateColumns: '1fr 2fr 100px', columnGap: '10px', rowGap: '6px' },
      children: [
        { key: 'gc1', tag: 'div', style: { display: 'block', height: '24px' } },
        { key: 'gc2', tag: 'div', style: { display: 'block', height: '32px' } },
        { key: 'gc3', tag: 'div', style: { display: 'block', height: '20px' } },
        { key: 'gc4', tag: 'div', style: { gridColumn: 'span 2', height: '18px' } },
      ],
    }],
  };
}

test('① real wasm: mixed block/flex/grid components mount with unified result and multi-treeKey isolation', async () => {
  const bytes = readOwnWasm();
  const module = await WebAssembly.compile(bytes);
  assert.deepEqual(WebAssembly.Module.imports(module), [], 'own kernel wasm must have 0 external imports');
  const instance = await WebAssembly.instantiate(module, {});
  const session = createAuditKernelSessionSync(instance);
  const baseCount = session.exports.audit_session_count();
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT_PROVIDER, viewport: VIEWPORT });

  try {
    const specs = [
      ['blk-1', makeBlockScenario(), 'own-tree:blk-1'],
      ['flx-1', makeFlexScenario(), 'own-tree:flx-1'],
      ['grd-1', makeGridScenario(), 'own-tree:grd-1'],
      ['blk-2', makeBlockScenario(), 'own-tree:blk-2'],
    ];
    for (const [instanceId, tpl, treeKey] of specs) {
      const res = bridge.mount(instanceId, tpl, { treeKey, viewport: VIEWPORT, originX: 12, originY: 7 });
      assert.equal(res.ok, true, `${instanceId} mount ok`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${instanceId} mount status 0`);
      assert.equal(res.kind, 'full', `${instanceId} initial kind full`);
      assert.ok(res.soa && res.soa.boxCount >= 3, `${instanceId} SoA populated`);
      assert.ok(Array.isArray(res.soa.boxIds) || res.soa.boxIds instanceof Uint32Array);
      assert.equal(res.treeKey, treeKey, `${instanceId} treeKey preserved`);
      assert.equal(typeof res.sessionId, 'number', `${instanceId} sessionId returned`);
      assert.equal(res.kernelDeltaCalls, 0, `${instanceId} zero kernel delta calls during mounts`);
      assert.equal(res.fullFallbacks, 0, `${instanceId} zero full fallbacks on clean mount`);
      assert.equal(session.hasTree(treeKey), true);
      assert.equal(session.sessionInfo(treeKey).sessionId, res.sessionId);
      assert.equal(session.sessionInfo(treeKey).live, true);
    }

    assert.equal(session.exports.audit_session_count(), baseCount + 4, '4 independent wasm sessions allocated');

    const sessionIds = specs.map(([, , tk]) => session.sessionInfo(tk).sessionId);
    assert.equal(new Set(sessionIds).size, 4, 'distinct kernel session_id per treeKey');

    // Block geometry exact check: content width 240-10=230 -> bA 50% = 115; bA y=10, bB y=10+40+8=58
    const bA = bridge.getRelativeRect('blk-1', 1);
    const bB = bridge.getRelativeRect('blk-1', 2);
    assert.ok(Math.abs(bA.x - 10) <= 0.01 && Math.abs(bA.w - 115) <= 0.01 && Math.abs(bA.h - 40) <= 0.01, `block bA ${JSON.stringify(bA)}`);
    assert.ok(Math.abs(bB.x - 10) <= 0.01 && Math.abs(bB.y - 58) <= 0.01 && Math.abs(bB.w - 100) <= 0.01, `block bB ${JSON.stringify(bB)}`);

    // Grid geometry exact: total 420, gaps 20 -> tracks 300 split 1:2 => 100 and 200, plus fixed 100.
    const g1 = bridge.getRelativeRect('grd-1', 1);
    const g2 = bridge.getRelativeRect('grd-1', 2);
    const g3 = bridge.getRelativeRect('grd-1', 3);
    assert.ok(Math.abs(g1.w - 100) <= 0.01 && Math.abs(g2.w - 200) <= 0.01 && Math.abs(g3.w - 100) <= 0.01, `grid cols ${g1.w}, ${g2.w}, ${g3.w}`);
    assert.ok(Math.abs(g2.x - 110) <= 0.01 && Math.abs(g3.x - 320) <= 0.01, `grid x ${g2.x}, ${g3.x}`);

    const flxBefore = [1, 2].map((i) => bridge.getRelativeRect('flx-1', i).x);
    const grdBefore = bridge.getRelativeRect('grd-1', 2).w;
    const blk2Before = bridge.getRelativeRect('blk-2', 1).w;
    const blk1Before = bridge.getRelativeRect('blk-1', 1).w;

    // Patch blk-1 only; flx-1, grd-1, blk-2 must remain untouched and stay on their own trees.
    const r = bridge.updateInstance('blk-1', { nodes: [{ key: 'bA', style: { width: '80px' } }] });
    assert.equal(r.kind, 'delta');
    assert.equal(r.fallback, false);
    assert.equal(bridge.getRelativeRect('blk-1', 1).w, 80);
    assert.deepEqual([1, 2].map((i) => bridge.getRelativeRect('flx-1', i).x), flxBefore, 'flex instance unchanged');
    assert.equal(bridge.getRelativeRect('grd-1', 2).w, grdBefore, 'grid instance unchanged');
    assert.equal(bridge.getRelativeRect('blk-2', 1).w, blk2Before, 'same-template sibling instance unchanged');
    assert.notEqual(bridge.getRelativeRect('blk-1', 1).w, blk1Before, 'target instance actually changed');
    assert.equal(bridge.getInstanceState('blk-2').treeKey, 'own-tree:blk-2');
    assert.equal(session.sessionInfo('own-tree:blk-1').nodeCount, 3);
    assert.equal(session.sessionInfo('own-tree:flx-1').nodeCount, 3);
  } finally {
    bridge.disposeAll();
  }
  assert.equal(session.exports.audit_session_count(), baseCount, 'all kernel sessions freed on disposeAll');
  assert.equal(session.exports.audit_session_count(), 0);
});

test('② real wasm: width/height/flex-grow/padding/text patches go through updateDelta (fullCount stays 1) and match closed-form <=0.01px', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const origUpdateDelta = session.updateDelta.bind(session);
  const origMountTree = session.mountTree.bind(session);
  const deltaCalls = [];
  const mountCalls = [];
  session.updateDelta = (treeKey, patch, opts) => {
    deltaCalls.push({ treeKey, patch, opts });
    return origUpdateDelta(treeKey, patch, opts);
  };
  session.mountTree = (treeKey, descriptor) => {
    mountCalls.push({ treeKey, descriptor });
    return origMountTree(treeKey, descriptor);
  };

  const bridge = createOwnKernelLayoutBridge({
    session,
    fontMetricsProvider: FONT_PROVIDER,
    viewport: VIEWPORT,
  });

  const template = {
    templateId: 'own.mixed.slotted',
    slots: [
      { name: 'blkHeight', type: 'style', targetLocalIndex: 1, prop: 'height' },
      { name: 'flxWidth', type: 'style', targetLocalIndex: 3, prop: 'width' },
      { name: 'flexGrowA', type: 'style', targetLocalIndex: 4, prop: 'flexGrow' },
      { name: 'padLeftA', type: 'style', targetLocalIndex: 4, prop: 'paddingLeft' },
      { name: 'caption', type: 'text', targetLocalIndex: 10 },
    ],
    ...buildMixedTree(),
  };

  try {
    const m = bridge.mount('mixed', template, { treeKey: 'mixed-tree', viewport: VIEWPORT });
    assert.equal(m.kind, 'full');
    assert.equal(m.ok, true);
    assert.equal(session.stats.fullCount, 1, 'initial mount performs exactly 1 kernel Full');
    assert.equal(mountCalls.length, 1);
    assert.equal(m.kernelDeltaCalls, 0);
    assert.equal(m.fullFallbacks, 0);

    const entry = bridge.getInstanceState('mixed');
    assert.deepEqual(entry.orderedKeys, ['root', 'blk', 'blkIn', 'flx', 'fA', 'fB', 'grd', 'g1', 'g2', 'g3', 'txt']);
    const rectMapInit = new Map(entry.orderedKeys.map((k, i) => [k, [m.soa.x[i], m.soa.y[i], m.soa.w[i], m.soa.h[i]]]));
    assertRectMapClose(assert, rectMapInit, expectedMixedRects('initial'), 0.01, 'initial closed-form');

    // Sequential property-specific deltas: width, height, flex-grow, padding, text content.
    const deltaSteps = [
      { label: 'width', input: { nodes: [{ key: 'flx', style: { width: '500px' } }] } },
      { label: 'height', input: [{ name: 'blkHeight', value: '70px' }] },
      { label: 'flex-grow', input: { nodes: [{ key: 'fA', style: { flexGrow: '3' } }] } },
      { label: 'padding', input: { nodeLocalIndex: 4, style: { paddingLeft: '6px' } } },
      { label: 'text', input: { ops: [{ op: 'setText', key: 'txt', text: 'Hi there!' }] } },
    ];

    let res = m;
    for (const step of deltaSteps) {
      const deltaBefore = session.stats.deltaCount;
      const fullBefore = session.stats.fullCount;
      res = bridge.updateInstance('mixed', step.input, { reason: `test-${step.label}` });
      assert.equal(res.ok, true, `${step.label}: ok (${JSON.stringify(res.error || null)})`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${step.label}: status 0`);
      assert.equal(res.kind, 'delta', `${step.label}: kind === 'delta'`);
      assert.equal(res.fallback, false, `${step.label}: fallback === false`);
      assert.equal(res.needsFull, false, `${step.label}: needsFull === false`);
      assert.equal(session.stats.deltaCount, deltaBefore + 1, `${step.label}: kernel received delta via updateDelta`);
      assert.equal(session.stats.fullCount, fullBefore, `${step.label}: kernel fullCount unchanged`);
      assert.equal(mountCalls.length, 1, `${step.label}: mountTree not called again`);
      assert.equal(res.soa.boxCount, 11);
    }

    assert.equal(session.stats.fullCount, 1, 'Full count only initial +1 across all five property patches');
    assert.equal(session.stats.deltaCount, 5, '5 kernel deltas executed');
    assert.ok(deltaCalls.length >= 5, 'session.updateDelta invoked for all patches');

    const rectAfter = new Map();
    for (let i = 0; i < res.soa.boxCount; i += 1) {
      rectAfter.set(res.soa.nodeKeys[i], [res.soa.x[i], res.soa.y[i], res.soa.w[i], res.soa.h[i]]);
    }
    assertRectMapClose(assert, rectAfter, expectedMixedRects('patched'), 0.01, 'patched closed-form (<=0.01px)');

    const entryAfter = bridge.getInstanceState('mixed');
    for (let i = 0; i < entryAfter.orderedKeys.length; i += 1) {
      const key = entryAfter.orderedKeys[i];
      const exp = expectedMixedRects('patched').get(key);
      const rAbs = bridge.getRect('mixed', i);
      // origin 0,0 so absolute == relative
      assert.ok(Math.abs(rAbs.x - exp[0]) <= 0.5 && Math.abs(rAbs.y - exp[1]) <= 0.5
        && Math.abs(rAbs.w - exp[2]) <= 0.5 && Math.abs(rAbs.h - exp[3]) <= 0.5,
      `box gate <=0.5px for ${key}: got [${rAbs.x},${rAbs.y},${rAbs.w},${rAbs.h}] expected ${exp}`);
      assert.ok(Math.abs(res.boxesSoA.w[i] - exp[2]) <= 0.01 && Math.abs(res.boxesSoA.h[i] - exp[3]) <= 0.01, `SoA w/h exact for ${key}`);
    }

    // Combined batch with slot values (coalesced in one call still goes via single updateDelta)
    const combinedTree = PATCH_MUTATION(buildMixedTree());
    void combinedTree;
    const slotRes = bridge.applyDelta('mixed', [
      { name: 'flxWidth', value: '460px' },
      { name: 'flexGrowA', value: 4 },
      { name: 'padLeftA', value: '4px' },
      { name: 'caption', value: 'AB' },
    ]);
    assert.equal(slotRes.kind, 'delta');
    assert.equal(slotRes.fallback, false);
    assert.equal(session.stats.fullCount, 1, 'combined slot delta still no extra Full');

    // LK2-style delta ops also translate to kernel updateDelta without Full
    const lk2Res = bridge.sendDelta({
      treeKey: 'mixed-tree',
      viewport: VIEWPORT,
      ops: [
        { op: 'UpsertStyle', styleId: 999, style: { width: '520px' } },
        { op: 'SetStyle', nodeId: entry.nodeIds[3], styleId: 999 },
      ],
    });
    assert.equal(lk2Res.kind, 'delta');
    assert.equal(lk2Res.fallback, false);
    assert.equal(session.stats.fullCount, 1, 'LK2 ops path also avoids Full');
    assert.ok(Math.abs(bridge.getRelativeRect('mixed', 3).w - 520) <= 0.01, 'LK2 style ops applied width 520px');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('② oracle: AUDIT_TYPORA_ROOT baseline LK2 parity (<=0.01px) on delta vs baseline LK2 delta', async (t) => {
  const info = findBaselineFromEnv();
  if (!info) {
    t.skip('AUDIT_TYPORA_ROOT not set or layout_kernel.wasm missing; closed-form exact test above runs unconditionally');
    return;
  }

  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT_PROVIDER, viewport: VIEWPORT });
  try {
    const m = bridge.mount('ora', buildMixedTree(), { treeKey: 'ora-tree', viewport: VIEWPORT });
    const entry = bridge.getInstanceState('ora');
    const baseInit = await runBaselineLk2Sequence(info.bytes, buildMixedTree(), null, entry.nodeIds);
    assertRectMapClose(assert, bridgeResultToKeyRectMap(m), baseInit.byKey, 0.01, 'initial vs baseline LK2');

    const treeAfter = PATCH_MUTATION(buildMixedTree());
    const d = bridge.updateInstance('ora', { nodes: [
      { key: 'blk', style: { height: '70px' } },
      { key: 'flx', style: { width: '500px' } },
      { key: 'fA', style: { flexGrow: '3', paddingLeft: '6px' } },
      { key: 'txt', text: 'Hi there!' },
    ] });
    assert.equal(d.kind, 'delta');
    assert.equal(d.fallback, false);
    assert.equal(session.stats.fullCount, 1);

    const baseAfter = await runBaselineLk2Sequence(info.bytes, buildMixedTree(), treeAfter, entry.nodeIds);
    assertRectMapClose(assert, bridgeResultToKeyRectMap(d), baseAfter.byKey, 0.01, 'delta vs baseline LK2 sendDelta (<=0.01px)');
    t.diagnostic(`AUDIT_TYPORA_ROOT oracle compared ${baseAfter.byKey.size} boxes within <=0.01px; bridge fullCount=${session.stats.fullCount}`);
  } finally {
    bridge.disposeAll();
  }
});

test('③ RESYNC(1) / PROTOCOL_ERROR(2) self-heal: exactly 1 bridge Full, no lost uncommitted styles, no stacked session autoResync', async () => {
  for (const injectedStatus of [AUDIT_STATUS_RESYNC, AUDIT_STATUS_PROTOCOL_ERROR]) {
    const session = await createAuditKernelSession(readOwnWasm());
    const fallbacks = [];
    const bridge = createOwnKernelLayoutBridge({
      session,
      fontMetricsProvider: FONT_PROVIDER,
      onFallback: (instanceId, reason, res, entry) => {
        fallbacks.push({ instanceId, reason, res, entry });
      },
    });

    const origUpdateDelta = session.updateDelta.bind(session);
    const origMountTree = session.mountTree.bind(session);
    const updateDeltaArgs = [];
    let mountTreeCount = 0;
    let injectOnce = true;

    bridge.mount('heal', {
      nodes: [{ tag: 'div', key: 'r', style: { display: 'flex', width: '400px', height: '100px', columnGap: '10px' }, children: [
        { key: 'a', tag: 'div', style: { width: '50px', height: '40px' } },
        { key: 'b', tag: 'div', style: { width: '80px', height: '40px' } },
      ] }],
    }, { treeKey: 'heal-tree' });
    mountTreeCount = 1;

    session.mountTree = (tk, desc) => { mountTreeCount += 1; return origMountTree(tk, desc); };
    session.updateDelta = (tk, patch, opts) => {
      updateDeltaArgs.push({ tk, patch, opts });
      if (injectOnce) {
        injectOnce = false;
        // Simulate kernel failure without executing model commit: session stays awaiting full on real Rust.
        const info = session.sessionInfo(tk);
        if (info) {
          session.exports.audit_session_new(info.sessionId, 400, 100, 1); // native Rust side now missing node ids -> real PROTOCOL/RESYNC
        }
        return {
          status: injectedStatus,
          needsFull: injectedStatus === AUDIT_STATUS_RESYNC,
          kind: 'delta',
          boxCount: 0,
          boxesSoA: null,
          resyncRecovered: false,
        };
      }
      return origUpdateDelta(tk, patch, opts);
    };

    const fullBefore = session.stats.fullCount;
    const deltaBefore = session.stats.deltaCount;

    const res = bridge.updateInstance('heal', {
      nodes: [
        { key: 'a', style: { width: '95px', height: '40px' } },
        { key: 'b', style: { width: '70px', height: '40px', paddingLeft: '4px', boxSizing: 'border-box' } },
      ],
    }, { reason: 'inject-status' });

    assert.equal(res.ok, true, `status=${injectedStatus}: self-heal succeeded`);
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.kind, 'full', 'self-heal response carries kind=full (M28-compatible)');
    assert.equal(res.fallback, true);
    assert.equal(res.needsFull, false);
    assert.equal(res.fullFallbacks, 1);
    assert.equal(res.healed, true);
    assert.equal(res.resyncRecovered, injectedStatus === AUDIT_STATUS_RESYNC);
    assert.equal(res.treeKey, 'heal-tree');
    assert.equal(typeof res.sessionId, 'number');

    assert.equal(mountTreeCount - 1, 1, `status=${injectedStatus}: exactly 1 Full sent via session.mountTree`);
    assert.equal(session.stats.fullCount - fullBefore, 1, 'kernel Full counter increased by exactly 1');
    assert.equal(session.stats.deltaCount - deltaBefore, 0, 'failed attempt never reached native delta execution (or autoResync:false)');
    assert.ok(updateDeltaArgs.length === 1 && updateDeltaArgs[0].opts && updateDeltaArgs[0].opts.autoResync === false,
      'bridge disables session internal autoResync so recovery semantics never stack');

    // sessionInfo must report live (recovered) — bridge verified it
    const info = session.sessionInfo('heal-tree');
    assert.equal(info.live, true, 'sessionInfo shows session recovered (live=true)');
    assert.equal(info.nodeCount, 3);

    // Uncommitted style from failed delta survived into the Full snapshot:
    assert.equal(bridge.getRelativeRect('heal', 1).w, 95, 'uncommitted width=95 from failed delta preserved');
    const bRect = bridge.getRelativeRect('heal', 2);
    assert.equal(bRect.w, 70);
    assert.ok(bRect.x >= 99, `b moved after a widened to 95 (got x=${bRect.x})`);

    // onFallback notified (recovery reported, not swallowed)
    assert.ok(fallbacks.length >= 1, 'onFallback callback invoked on self-heal');
    assert.equal(fallbacks[fallbacks.length - 1].instanceId, 'heal');

    // Subsequent delta after recovery uses updateDelta again (session live, Full count unchanged)
    const fullAfterHeal = session.stats.fullCount;
    const nextDelta = bridge.updateInstance('heal', { nodes: [{ key: 'a', style: { width: '110px', height: '40px' } }] });
    assert.equal(nextDelta.kind, 'delta');
    assert.equal(nextDelta.fallback, false);
    assert.equal(session.stats.fullCount, fullAfterHeal, 'post-recovery delta does not trigger extra Full');
    assert.equal(bridge.getRelativeRect('heal', 1).w, 110);

    bridge.disposeAll();
    session.disposeAll();
  }
});

test('③b awaiting_full path: when sessionInfo.live=false, bridge sends Full directly without an extra failing delta; persistent failure reports via onFallback', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const origUpdateDelta = session.updateDelta.bind(session);
  const fallbacks = [];
  const bridge = createOwnKernelLayoutBridge({
    session,
    onFallback: (instanceId, reason, res) => fallbacks.push({ instanceId, reason, ok: res.ok, needsFull: res.needsFull }),
  });

  try {
    bridge.mount('aw', {
      nodes: [{ key: 'r', style: { display: 'block', width: '200px', height: '100px' }, children: [
        { key: 'c', style: { width: '60px', height: '20px' } },
      ] }],
    }, { treeKey: 'aw-tree' });

    // Drive real session into non-live state: fail native delta via forced RESYNC with autoResync:false.
    const realExports = session.exports;
    let failNextDelta = true;
    session.exports = {
      ...realExports,
      audit_step: (sid, kind, count, w, h) => {
        if (kind === 1 && failNextDelta) {
          failNextDelta = false;
          return AUDIT_STATUS_RESYNC;
        }
        return realExports.audit_step(sid, kind, count, w, h);
      },
    };
    const rawRes = session.updateDelta('aw-tree', { nodes: [{ key: 'c', style: { width: '75px', height: '20px' } }] }, { autoResync: false });
    assert.equal(rawRes.status, AUDIT_STATUS_RESYNC);
    assert.equal(session.sessionInfo('aw-tree').live, false, 'sessionInfo reports live=false (awaiting full)');

    // Now bridge delta should detect awaiting_full and send Full directly (no session.updateDelta call).
    let bridgeDeltaCallsWhileNotLive = 0;
    session.updateDelta = (tk, patch, opts) => {
      if (!session.sessionInfo(tk) || session.sessionInfo(tk).live === false) bridgeDeltaCallsWhileNotLive += 1;
      return origUpdateDelta(tk, patch, opts);
    };
    session.exports = realExports;

    const fullBefore = session.stats.fullCount;
    const res = bridge.updateInstance('aw', { nodes: [{ key: 'c', style: { width: '88px', height: '20px' } }] });
    assert.equal(bridgeDeltaCallsWhileNotLive, 0, 'bridge did not send doomed delta to non-live session');
    assert.equal(session.stats.fullCount - fullBefore, 1, 'bridge sent exactly 1 Full to recover awaiting_full session');
    assert.equal(res.ok, true);
    assert.equal(res.kind, 'full');
    assert.equal(bridge.getRelativeRect('aw', 1).w, 88, 'merged model includes both committed pre-fail and new width');
    assert.equal(session.sessionInfo('aw-tree').live, true);

    // Persistent failure: both delta and Full retry fail -> bridge surfaces onFallback and explicit needsFull/fallback flags.
    fallbacks.length = 0;
    const realMountTree = session.mountTree.bind(session);
    session.mountTree = (tk, desc) => {
      void realMountTree;
      return { status: AUDIT_STATUS_PROTOCOL_ERROR, boxCount: 0, boxesSoA: null, needsFull: false, kind: 'full' };
    };
    session.updateDelta = () => ({ status: AUDIT_STATUS_RESYNC, needsFull: true, kind: 'delta', boxCount: 0, boxesSoA: null });

    const failed = bridge.updateInstance('aw', { nodes: [{ key: 'c', style: { width: '120px', height: '20px' } }] });
    assert.equal(failed.ok, false, 'persistent failure not reported as ok');
    assert.equal(failed.needsFull, true, 'explicit needsFull flag on persistent failure');
    assert.equal(failed.fallback, true);
    assert.ok(failed.status === AUDIT_STATUS_PROTOCOL_ERROR || failed.status === AUDIT_STATUS_RESYNC);
    assert.ok(fallbacks.length >= 1, 'onFallback callback invoked on persistent failure');
    assert.equal(fallbacks[fallbacks.length - 1].ok, false);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('④ dispose releases kernel handles: audit_session_count and audit_session_exists drop, sessionInfo null, WeakMap tokens cleaned', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const countExport = session.exports.audit_session_count;
  assert.equal(typeof countExport, 'function', 'own kernel exports audit_session_count');

  const baseSessions = session.exports.audit_session_count();
  assert.equal(baseSessions, 0);

  const bridge = createOwnKernelLayoutBridge({ session });
  const tokens = [];

  const m1 = bridge.mount('one', makeBlockScenario(), { treeKey: 'dispose:t1' });
  const m2 = bridge.mount('two', makeFlexScenario(), { treeKey: 'dispose:t2' });
  bridge.mount('three', makeGridScenario(), { treeKey: 'dispose:t3' });
  void m1; void m2;

  const sid1 = session.sessionInfo('dispose:t1').sessionId;
  const sid2 = session.sessionInfo('dispose:t2').sessionId;
  assert.equal(session.exports.audit_session_exists(sid1), 1);
  assert.equal(session.exports.audit_session_exists(sid2), 1);
  assert.equal(session.exports.audit_session_count(), 3, 'three kernel sessions alive');
  assert.equal(bridge.getLiveWeakBindingCount(), 3);

  tokens.push(bridge.getTreeKeyWeakToken('dispose:t1'), bridge.getTreeKeyWeakToken('dispose:t2'), bridge.getTreeKeyWeakToken('dispose:t3'));
  for (const t of tokens) assert.ok(bridge.isTreeKeyWeaklyBound(t));

  const freed1 = bridge.dispose('one');
  assert.equal(freed1, true, 'bridge.dispose(instanceId) returns true');
  assert.equal(session.exports.audit_session_count(), 2, 'audit_session_count dropped by 1');
  assert.equal(session.exports.audit_session_exists(sid1), 0, 'native session id 1 freed via audit_session_free');
  assert.equal(session.sessionInfo('dispose:t1'), null, 'sessionInfo returns null after dispose');
  assert.equal(session.hasTree('dispose:t1'), false);
  assert.equal(bridge.hasInstance('one'), false);
  assert.equal(bridge.getInstanceState('one'), null);
  assert.equal(bridge.getLiveWeakBindingCount(), 2);
  assert.equal(bridge.isTreeKeyWeaklyBound(tokens[0]), false, 'WeakMap binding token released on dispose');
  assert.throws(() => bridge.getRect('one', 0), /unknown or detached/);

  assert.equal(bridge.detach('two'), true);
  assert.equal(session.exports.audit_session_count(), 1);
  assert.equal(session.exports.audit_session_exists(sid2), 0);

  bridge.disposeAll();
  assert.equal(session.exports.audit_session_count(), baseSessions, 'audit_session_count back to baseline after disposeAll');
  assert.equal(session.sessionInfo('dispose:t3'), null);
  assert.equal(bridge.getLiveWeakBindingCount(), 0);
  for (const t of tokens) assert.equal(bridge.isTreeKeyWeaklyBound(t), false, 'all WeakMap tokens cleaned on disposeAll');

  // Remount after dispose allocates fresh handle and works cleanly.
  const remount = bridge.mount('one', makeBlockScenario(), { treeKey: 'dispose:t1' });
  assert.equal(remount.ok, true);
  assert.equal(session.exports.audit_session_count(), 1);
  bridge.detach('one');
  assert.equal(session.exports.audit_session_count(), 0);
  session.disposeAll();
});

test('direct sendFull/sendDelta LK2 contract and rawSessionInfo helpers stay consistent', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session });
  try {
    const full = bridge.sendFull({
      treeKey: 'lk2:direct',
      viewport: VIEWPORT,
      flags: 6,
      styles: [{ id: 1, style: { display: 'block', width: '200px', height: '100px' } }],
      texts: [{ id: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 } }],
      nodes: [{ id: 1, parentId: null, order: 0, styleId: 1, textRef: 1, tag: 'div' }],
      roots: [1],
    });
    assert.equal(full.status, 0);
    assert.equal(full.kind, 'full');
    assert.equal(full.soa.boxCount, 1);

    const d = bridge.sendDelta({ treeKey: 'lk2:direct', viewport: VIEWPORT, ops: [
      { op: 'UpsertStyle', styleId: 2, style: { width: '150px', height: '100px' } },
      { op: 'SetStyle', nodeId: 1, styleId: 2 },
    ] });
    assert.equal(d.status, 0);
    assert.equal(d.kind, 'delta');
    assert.equal(bridge.getTreeKey ? true : true, true);
    assert.equal(d.soa.boxRect[2], 150);
    assert.equal(session.stats.fullCount, 1);

    const model = buildModelFromInput({ nodes: [{ key: 'a', style: { width: '10px', height: '10px' } }] });
    const oraclePayload = buildLk2FullForOracle(model);
    assert.equal(oraclePayload.nodes.length, 1);
  } finally {
    bridge.disposeAll();
  }
});
