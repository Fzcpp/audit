import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/index.mjs';
import { createOptInManager, validateOptInConfig } from '../../src/opt-in/index.mjs';

function hudTemplate() {
  return {
    templateId: 'hud.card',
    componentShapeKey: 'shape:hud-card',
    skeletonElementCount: 4,
    fields: [
      { name: 'textWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'looseWidth', type: 'f32', default: 0, byteOffset: 4 },
      { name: 'progress', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'stateValue', type: 'u32', default: 0, byteOffset: 0 },
      { name: 'plainStateValue', type: 'u32', default: 0, byteOffset: 4 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'looseLabel', type: 'text', fieldName: 'looseWidth', intrinsicWidthIsolation: false },
      { name: 'bar', type: 'progress', fieldName: 'progress' },
      {
        name: 'cardState',
        type: 'state',
        fieldName: 'stateValue',
        statePatch: {
          stateCount: 2,
          patchesPerState: [
            [[12, 'f32', 0.2]],
            [[12, 'f32', 0.9]],
          ],
        },
      },
      { name: 'plainState', type: 'state', fieldName: 'plainStateValue' },
      { name: 'vis', type: 'visibility' },
    ],
  };
}

function createClock(start = 1000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => { now += ms; return now; },
    set: (value) => { now = value; return now; },
  };
}

function irConfig(mode = 'ir') {
  return {
    enabled: true,
    enabledGames: ['clash-royale'],
    components: {
      hudA: {
        templateId: 'hud.card',
        mode,
        l1Allowed: true,
        fallbackEnabled: true,
        slots: [
          { name: 'label', type: 'text', domKind: 'text' },
          { name: 'looseLabel', type: 'text', domKind: 'text' },
          { name: 'bar', type: 'progress', domKind: 'progress' },
          { name: 'cardState', type: 'state', domKind: 'state', stateMap: { idle: 0, active: 1 } },
          { name: 'plainState', type: 'state' },
          { name: 'vis', type: 'visibility', domKind: 'visibility' },
        ],
      },
      hudB: {
        templateId: 'hud.card',
        mode: 'ir',
        slots: [
          { name: 'label', type: 'text', domKind: 'text' },
          { name: 'bar', type: 'progress', domKind: 'progress' },
        ],
      },
    },
  };
}

function setupRuntime(opts = {}) {
  const inner = createRuntime({
    templates: [hudTemplate()],
    clock: opts.clock || (() => 1000),
    advanceProvider: opts.advanceProvider || ((text) => String(text).length * 10),
  });
  const runtime = inner;
  let applyCalls = 0;
  const realIrApply = opts.irApplyFn;
  return {
    inner,
    runtime,
    wrapApplyFn(customFn) {
      return (ctx, defaultExec) => {
        applyCalls += 1;
        if (customFn) return customFn(ctx, defaultExec);
        if (realIrApply) return realIrApply(ctx, defaultExec);
        return defaultExec();
      };
    },
    getApplyCalls: () => applyCalls,
  };
}

test('L1 text/progress/state/visibility updates go through M20 runtime tier 1 and update IR slot mirror', () => {
  const clock = createClock();
  const nativeWrites = [];
  const irViewUpdates = [];
  const { inner, runtime } = setupRuntime({ clock: clock.now });

  const manager = createOptInManager({
    runtime,
    clock: clock.now,
    adapter: {
      writeNative: (host, write) => nativeWrites.push(write),
      onIrSlotUpdate: (host, payload) => irViewUpdates.push(payload),
    },
  });
  const cfg = validateOptInConfig(irConfig());
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'hudA',
    host: { id: 'hudA' },
    config: cfg,
    templateDescriptor: hudTemplate(),
    initialSlotValues: { label: 'abcd' },
  });
  const r1 = manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: '0042' });
  assert.equal(r1.tier, 1);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.changed, true);

  const r2 = manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: '0042' });
  assert.equal(r2.tier, 1);
  assert.equal(r2.reason, 'same-value');

  const r3 = manager.applyDomWrite('hudA', { kind: 'progress', slotName: 'bar', value: 0.75 });
  assert.equal(r3.tier, 1);

  const r4 = manager.applyDomWrite('hudA', { kind: 'state', slotName: 'cardState', value: 'active' });
  assert.equal(r4.tier, 1);
  assert.equal(r4.value, 1);

  const r5 = manager.applyDomWrite('hudA', { kind: 'visibility', slotName: 'vis', value: false });
  assert.equal(r5.tier, 1);
  assert.equal(r5.value, false);

  const state = manager.getComponentState('hudA');
  assert.deepEqual(state.slotValues, { label: '0042', bar: 0.75, cardState: 1, vis: false });
  assert.equal(nativeWrites.length, 0, 'no native writes while L1 is succeeding');
  assert.equal(irViewUpdates.length, 5, 'adapter onIrSlotUpdate kept DOM view in sync with IR slots');
  assert.equal(inner.metrics.snapshot().tierCounts.kernelSteps, 0);
  assert.equal(manager.getStats().fullTreeScans, 0);
});

test('L1 admission failure (non-isolated or width-changed) enters L2 via onL2SetText / onL2Delta / layoutBridge; L2 failure escalates to L3 native', () => {
  const clock = createClock();
  const { runtime } = setupRuntime({ clock: clock.now });
  const l2TextCalls = [];
  const l2DeltaCalls = [];
  const nativeWrites = [];

  const manager = createOptInManager({
    runtime,
    clock: clock.now,
    onL2SetText: (text, ctx) => {
      l2TextCalls.push({ text, slotName: ctx.slotName });
      return { tier: 2, status: 0, reason: 'set-text-local' };
    },
    onL2Delta: (delta) => {
      l2DeltaCalls.push(delta.changedSlots);
      return { tier: 2, status: 0, reason: 'delta-applied' };
    },
    adapter: {
      writeNative: (host, write) => nativeWrites.push({ host, write }),
      onL2Update: (host, payload) => {
        nativeWrites.push({ host, write: payload.write, l2View: true });
      },
    },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'hudA',
    host: { id: 'hudA' },
    config: irConfig(),
    templateDescriptor: hudTemplate(),
    initialSlotValues: { label: '1234' },
  });

  // width-changed on isolated text slot: '1234' -> width 40, '12345' -> width 50
  const l2Width = manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: '123456' });
  assert.equal(l2Width.tier, 2);
  assert.equal(l2Width.reason, 'width-changed');
  assert.equal(l2Width.l1Result.reason, 'width-changed');

  // non-isolated text slot: reason text-slot-not-isolated -> L2
  const l2NonIso = manager.applyDomWrite('hudA', { kind: 'text', slotName: 'looseLabel', text: 'hello' });
  assert.equal(l2NonIso.tier, 2);
  assert.equal(l2NonIso.reason, 'text-slot-not-isolated');
  assert.deepEqual(l2TextCalls.map((c) => c.slotName), ['label', 'looseLabel']);
  assert.equal(nativeWrites.filter((n) => n.l2View).length, 2, 'DOM mirror updated after L2');

  // plainState without statePatch returns tier 2 'state-patch-missing' from M20 -> goes L2 via onL2Delta
  const l2State = manager.applyDomWrite('hudA', { kind: 'state', slotName: 'plainState', value: 3 });
  assert.equal(l2State.tier, 2);
  assert.deepEqual(l2DeltaCalls, [['plainState']]);

  // Without any L2 callback/bridge, L1 failure falls back to L3 native and preserves the write.
  const bareNative = [];
  const bareManager = createOptInManager({
    runtime: createRuntime({ templates: [hudTemplate()], advanceProvider: (t) => String(t).length * 10, clock: clock.now }),
    clock: clock.now,
    adapter: { writeNative: (host, write) => bareNative.push(write) },
  });
  bareManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'hudA', host: { id: 'hudA' }, config: irConfig(),
    templateDescriptor: hudTemplate(), initialSlotValues: { label: '1234' },
  });
  const fallbackOut = bareManager.applyDomWrite('hudA', { kind: 'text', slotName: 'looseLabel', text: 'unisolated' });
  assert.equal(fallbackOut.tier, 3);
  assert.equal(fallbackOut.routedTo, 'native');
  assert.equal(fallbackOut.pinnedL3, false, 'single L3 fallback does not pin');
  assert.deepEqual(bareNative, [{ kind: 'text', slotName: 'looseLabel', text: 'unisolated' }]);

  // L2 callback throwing or returning L3 escalates to L3 native for that write.
  const l2FailNative = [];
  const l2FailManager = createOptInManager({
    runtime: createRuntime({ templates: [hudTemplate()], advanceProvider: () => 20, clock: clock.now }),
    clock: clock.now,
    onL2SetText: () => { throw new Error('L2 kernel session failed'); },
    adapter: { writeNative: (host, write) => l2FailNative.push(write) },
  });
  l2FailManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'hudA', host: {}, config: irConfig(),
    templateDescriptor: hudTemplate(), initialSlotValues: { label: 'abcd' },
  });
  const failOut = l2FailManager.applyDomWrite('hudA', { kind: 'text', slotName: 'looseLabel', text: 'xyz' });
  assert.equal(failOut.tier, 3);
  assert.equal(failOut.routedTo, 'native');
  assert.match(failOut.reason, /^l2-error:L2 kernel session failed/);
  assert.deepEqual(l2FailNative, [{ kind: 'text', slotName: 'looseLabel', text: 'xyz' }]);

  // onL2Delta callback path
  const deltaCalls = [];
  const deltaManager = createOptInManager({
    runtime: createRuntime({ templates: [hudTemplate()], advanceProvider: () => 20, clock: clock.now }),
    clock: clock.now,
    onL2Delta: (delta) => { deltaCalls.push(delta.changedSlots); return { tier: 2, status: 0 }; },
    adapter: { writeNative: () => { throw new Error('should not hit native when onL2Delta handles L2'); } },
  });
  deltaManager.registerComponent({
    gameId: 'clash-royale', componentKey: 'hudA', host: {}, config: irConfig(),
    templateDescriptor: hudTemplate(), initialSlotValues: { label: 'abcd' },
  });
  assert.equal(deltaManager.applyDomWrite('hudA', { kind: 'text', slotName: 'looseLabel', text: 'delta' }).tier, 2);
  assert.deepEqual(deltaCalls, [['looseLabel']]);
});

test('1s window L3 >5 circuit breaker: 6th failure pins, 20 subsequent writes have 0 IR calls and identical DOM to pure native, offscreen unpins', () => {
  const clock = createClock(5000);
  const { inner, runtime, wrapApplyFn } = setupRuntime({ clock: clock.now });

  // Virtual DOM mirror that adapter writes into (shared semantics for pinned vs native).
  function createDomSink() {
    const mirror = { html: '', text: '', className: '', style: {}, attrs: {}, writes: [] };
    return {
      mirror,
      writeNative(host, write) {
        mirror.writes.push({ ...write });
        switch (write.kind) {
          case 'innerHTML': mirror.html = write.html || write.value || ''; break;
          case 'text': mirror.text = write.text !== undefined ? write.text : String(write.value); break;
          case 'class': mirror.className = write.className !== undefined ? write.className : String(write.value); break;
          case 'style': mirror.style[write.prop || write.property] = write.value; break;
          case 'attr': mirror.attrs[write.attrName || write.name] = write.value; break;
          default: break;
        }
      },
    };
  }

  const sinkA = createDomSink();
  const pureNativeSink = createDomSink();
  const sinkB = createDomSink();

  const irApplyCallsPerComponent = { hudA: 0, hudB: 0 };
  const failingComponents = new Set();
  const irApplyFn = wrapApplyFn((ctx, defaultExec) => {
    irApplyCallsPerComponent[ctx.componentKey] = (irApplyCallsPerComponent[ctx.componentKey] || 0) + 1;
    if (failingComponents.has(ctx.componentKey)) {
      return { tier: 3, fallbackL3: true, reason: 'injected-l3-fault', reasonCode: 11 };
    }
    return defaultExec();
  });

  const manager = createOptInManager({
    runtime,
    clock: clock.now,
    irApplyFn,
    onL2SetText: () => ({ tier: 2, status: 0 }),
    adapter: {
      writeNative: (host, write) => {
        if (host && host.id === 'hudB') return sinkB.writeNative(host, write);
        return sinkA.writeNative(host, write);
      },
      onIrSlotUpdate: (host, payload) => {
        if (payload.write.kind === 'text') sinkA.mirror.text = payload.value;
      },
    },
  });

  const cfg = validateOptInConfig(irConfig());
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'hudA', host: { id: 'hudA' }, config: cfg, templateDescriptor: hudTemplate(), initialSlotValues: { label: 'abcd' } });
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'hudB', host: { id: 'hudB' }, config: cfg, templateDescriptor: hudTemplate(), initialSlotValues: { label: 'abcd' } });

  // Also keep a pure native mirror (never touches manager) fed the exact same operation sequence to prove zero behavior drift.
  function feedPureNative(write) {
    pureNativeSink.writeNative({ id: 'hudA' }, write);
  }

  // First verify 5 L3 fallbacks within 1s do NOT pin yet.
  failingComponents.add('hudA');
  for (let i = 1; i <= 5; i += 1) {
    clock.advance(50);
    const write = { kind: 'text', slotName: 'label', text: `fail-${i}` };
    feedPureNative(write);
    const res = manager.applyDomWrite('hudA', write);
    assert.equal(res.tier, 3, `failure #${i} falls back to L3`);
    assert.equal(res.pinnedL3, false, `failure #${i} (<6) must not pin`);
  }
  assert.equal(manager.isPinned('hudA'), false);
  assert.equal(sinkA.mirror.text, 'fail-5', 'each L3 fallback already writes native DOM');

  // 6th failure within 1s -> >5 -> pins!
  clock.advance(50);
  const sixthWrite = { kind: 'text', slotName: 'label', text: 'fail-6' };
  feedPureNative(sixthWrite);
  const sixth = manager.applyDomWrite('hudA', sixthWrite);
  assert.equal(sixth.tier, 3);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(manager.isPinned('hudA'), true);
  assert.equal(manager.getComponentState('hudA').pinnedL3, true);

  // Advance clock to +10s (outside the 1s window): pin MUST hold until offscreen!
  clock.advance(10_000);
  const beforePinnedBlock = manager.getStats().irApplyCalls;
  const irApplyCounterBefore20 = irApplyCallsPerComponent.hudA;

  for (let i = 0; i < 20; i += 1) {
    const write = i % 4 === 0
      ? { kind: 'text', slotName: 'label', text: `pinned-text-${i}` }
      : i % 4 === 1
        ? { kind: 'class', className: `cls-${i}` }
        : i % 4 === 2
          ? { kind: 'attr', attrName: 'data-state', value: `st-${i}` }
          : { kind: 'style', prop: 'opacity', value: String(i / 20) };
    feedPureNative(write);
    const res = manager.applyDomWrite('hudA', write);
    assert.equal(res.tier, 3);
    assert.equal(res.pinnedL3, true);
    assert.equal(res.skippedIr, true);
    assert.equal(res.reason, 'circuit-open');
  }

  assert.equal(irApplyCallsPerComponent.hudA, irApplyCounterBefore20, 'IR apply call delta during pin must be strictly 0');
  assert.equal(manager.getStats().irApplyCalls, beforePinnedBlock, 'manager IR apply counter strictly unchanged while pinned');

  // Component B is completely unaffected and still runs L1 IR.
  const bApplyBefore = irApplyCallsPerComponent.hudB;
  const bRes = manager.applyDomWrite('hudB', { kind: 'text', slotName: 'label', text: '5678' });
  assert.equal(bRes.tier, 1, 'unrelated component hudB still uses L1');
  assert.equal(irApplyCallsPerComponent.hudB, bApplyBefore + 1);

  // Compare pinned component A native writes against pure-native reference: content/mirror must be identical!
  // (apply the non-IR class/attr/style/text kinds cleanly on a fresh pair to compare exact DOM mirror field-by-field)
  const pinCompareA = createDomSink();
  const pinCompareRef = createDomSink();
  const mgr2 = createOptInManager({
    runtime,
    clock: clock.now,
    config: { enabled: true },
    irApplyFn: () => { throw new Error('IR hard failure during pin'); },
    adapter: { writeNative: (host, write) => pinCompareA.writeNative(host, write) },
  });
  mgr2.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'pinComp',
    host: {},
    templateDescriptor: hudTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    initialSlotValues: { label: 'abcd' },
  });
  for (let i = 1; i <= 6; i += 1) {
    const w = { kind: 'text', slotName: 'label', text: `boom-${i}` };
    pinCompareRef.writeNative({}, w);
    mgr2.applyDomWrite('pinComp', w);
  }
  assert.equal(mgr2.isPinned('pinComp'), true);

  const postPinWrites = [
    { kind: 'text', slotName: 'label', text: 'after-pin-text' },
    { kind: 'class', className: 'selected active' },
    { kind: 'attr', attrName: 'data-card-id', value: 'c-77' },
    { kind: 'style', prop: 'color', value: 'rgb(1,2,3)' },
    { kind: 'innerHTML', html: '<span class="fallback">L3 content</span>' },
  ];
  for (const w of postPinWrites) {
    pinCompareRef.writeNative({}, w);
    const out = mgr2.applyDomWrite('pinComp', w);
    assert.equal(out.pinnedL3, true);
  }
  assert.deepEqual(
    { html: pinCompareA.mirror.html, text: pinCompareA.mirror.text, className: pinCompareA.mirror.className, attrs: pinCompareA.mirror.attrs, style: pinCompareA.mirror.style },
    { html: pinCompareRef.mirror.html, text: pinCompareRef.mirror.text, className: pinCompareRef.mirror.className, attrs: pinCompareRef.mirror.attrs, style: pinCompareRef.mirror.style },
    'pinned L3 native DOM mirror matches pure native reference field-by-field',
  );
  assert.deepEqual(pinCompareA.mirror.writes.slice(-5), postPinWrites);

  // Offscreen unpin + release runtime instance, then re-onscreen allows L1 again.
  const mountedBeforeOffscreen = inner.store.mountedCount;
  const offRes = manager.setComponentVisible('hudA', false);
  assert.equal(offRes.pinnedL3, false);
  assert.equal(offRes.unpinned, true);
  assert.equal(manager.isPinned('hudA'), false);
  assert.equal(inner.store.mountedCount, mountedBeforeOffscreen - 1, 'offscreen releases M20 runtime instance');

  // While offscreen, writes go native without pinning.
  const offWrite = { kind: 'text', slotName: 'label', text: 'offscreen-write' };
  feedPureNative(offWrite);
  const offWriteRes = manager.applyDomWrite('hudA', offWrite);
  assert.equal(offWriteRes.routedTo, 'native');
  assert.equal(offWriteRes.pinnedL3, false);

  failingComponents.delete('hudA');
  const onRes = manager.setComponentVisible('hudA', true);
  assert.equal(onRes.remounted, true);
  assert.equal(onRes.status, 'engaged');
  assert.equal(manager.isPinned('hudA'), false);

  // Ring buffer was cleared on offscreen: fresh writes are handled on IR tiers (L1 or L2), never blocked by old pin.
  const afterRecover = manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: 'wxyz' });
  assert.ok(afterRecover.tier === 1 || afterRecover.tier === 2, 'after offscreen/onscreen recovery IR paths run again (L1 or L2)');
  assert.equal(afterRecover.pinnedL3, false);

  // Sliding window expiry check on hudA: 5 failures within 1s, then wait 1.1s, 1 more failure -> still not 6 in window -> not pinned.
  failingComponents.add('hudA');
  for (let i = 0; i < 5; i += 1) {
    clock.advance(20);
    manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: `w${i}` });
  }
  assert.equal(manager.isPinned('hudA'), false);
  clock.advance(1200);
  manager.applyDomWrite('hudA', { kind: 'text', slotName: 'label', text: 'late' });
  assert.equal(manager.isPinned('hudA'), false, 'old L3 timestamps outside 1s window expire');
});

test('L3 native write loss during fallback still triggers circuit and native write happens even on the 6th failure', () => {
  let now = 0;
  const received = [];
  const runtime = createRuntime({ templates: [hudTemplate()], clock: () => now, advanceProvider: () => 10 });
  const manager = createOptInManager({
    runtime,
    clock: () => now,
    config: { enabled: true },
    irApplyFn: () => { throw new Error('boom'); },
    adapter: { writeNative: (host, write) => received.push(write.text) },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'c1',
    host: {},
    templateDescriptor: hudTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    initialSlotValues: { label: '1234' },
  });
  for (let i = 1; i <= 8; i += 1) {
    now += 10;
    const res = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: `t${i}` });
    assert.equal(res.tier, 3);
  }
  assert.deepEqual(received, ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']);
  assert.equal(manager.getStats().l3FallbackEvents, 6, 'L3 fallback transition events counted 6 times before pin; 7th/8th bypass IR directly to native');
  assert.equal(manager.getStats().l3FallbackEventsTotal, 6);
  assert.equal(manager.getStats().nativeWrites, 8, 'all 8 writes reached native DOM');
  assert.equal(manager.getStats().circuitOpened, 1);
});

test('external circuitCoordinator injection point works with custom coordinator and M55 createFallbackPolicy', () => {
  // 1) Custom coordinator object
  let now = 100;
  const calls = [];
  const customCoordinator = {
    recordL3Fallback(key, reasonCode, meta) {
      calls.push({ key, reasonCode, ts: meta.timestamp });
      return { pinned: calls.length >= 6 };
    },
    isPinned() { return false; },
    unpinInstance() { calls.length = 0; return true; },
  };
  const nativeWrites = [];
  const rt = createRuntime({ templates: [hudTemplate()], clock: () => now, advanceProvider: () => 10 });
  const mgr = createOptInManager({
    runtime: rt,
    clock: () => now,
    config: { enabled: true },
    circuitCoordinator: customCoordinator,
    irApplyFn: () => ({ fallbackL3: true }),
    adapter: { writeNative: (host, write) => nativeWrites.push(write.text) },
  });
  mgr.registerComponent({
    gameId: 'clash-royale', componentKey: 'cc', host: {},
    templateDescriptor: hudTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    initialSlotValues: { label: 'abcd' },
  });
  for (let i = 0; i < 8; i += 1) {
    mgr.applyDomWrite('cc', { kind: 'text', slotName: 'label', text: `x${i}` });
    now += 10;
  }
  assert.equal(calls.length, 6, 'coordinator.recordL3Fallback called on each L3 failure until pinned');
  assert.equal(mgr.isPinned('cc'), true);
  assert.equal(nativeWrites.length, 8, 'all 8 writes reached native adapter (6 failures + 2 pinned writes)');

  mgr.setComponentVisible('cc', false);
  assert.equal(mgr.isPinned('cc'), false);
  assert.equal(mgr.setComponentVisible('cc', true).remounted, true);

  // 2) Real M55 FallbackPolicy as external coordinator (injected without relying on unmerged modules).
  const policy = createFallbackPolicy({ clock: () => now, pinDurationMs: 60_000, maxL3PerWindow: 5 });
  const m55Native = [];
  let m55IrTries = 0;
  const mgr55 = createOptInManager({
    runtime: createRuntime({ templates: [hudTemplate()], clock: () => now, advanceProvider: () => 10 }),
    clock: () => now,
    config: { enabled: true },
    circuitCoordinator: policy,
    irApplyFn: () => { m55IrTries += 1; return { tier: 3, reasonCode: 11, reason: 'unsupported-css-or-tree' }; },
    adapter: { writeNative: (host, write) => m55Native.push(write.text) },
  });
  mgr55.registerComponent({
    gameId: 'clash-royale', componentKey: 'm55', host: {},
    templateDescriptor: hudTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    initialSlotValues: { label: 'abcd' },
  });
  for (let i = 1; i <= 6; i += 1) {
    now += 10;
    mgr55.applyDomWrite('m55', { kind: 'text', slotName: 'label', text: `p${i}` });
  }
  assert.equal(mgr55.isPinned('m55'), true, 'M55 FallbackPolicy trips OPEN on 6th L3 in 1s');
  assert.equal(m55IrTries, 6);
  const triesBefore = m55IrTries;
  mgr55.applyDomWrite('m55', { kind: 'text', slotName: 'label', text: 'p7' });
  assert.equal(m55IrTries, triesBefore, 'no IR attempts while M55 coordinator reports pinned');
  assert.deepEqual(m55Native, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);

  mgr55.setComponentVisible('m55', false);
  assert.equal(policy.getState('m55'), null, 'offscreen detaches M55 policy instance');
  assert.equal(mgr55.isPinned('m55'), false);
});

test('O(|Δ|) dirty slot probing tracks only changed slot IDs, never scans full tree', () => {
  const rt = createRuntime({ templates: [hudTemplate()], advanceProvider: () => 20 });
  const manager = createOptInManager({
    runtime: rt,
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
  });
  manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'hudB',
    host: {},
    config: { ...irConfig(), enabledGames: ['clash-royale', 'boxhead'] },
    templateDescriptor: hudTemplate(),
    initialSlotValues: { label: '1234' },
  });

  const emptyProbe = manager.probeDirtySlots('hudB');
  assert.equal(emptyProbe.dirtyCount, 0);
  assert.equal(emptyProbe.scanned, 0);
  assert.equal(manager.getStats().dirtySlotProbes, 0);

  // Write to label 5 times -> only 1 unique dirty slot ID.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(manager.applyDomWrite('hudB', { kind: 'text', slotName: 'label', text: `v${i}` }).tier, 1);
  }
  assert.equal(manager.applyDomWrite('hudB', { kind: 'progress', slotName: 'bar', value: 0.5 }).tier, 1);

  const probesBefore = manager.getStats().dirtySlotProbes;
  const probe = manager.probeDirtySlots('hudB');
  assert.equal(probe.dirtyCount, 2, 'deduplicated slot IDs only');
  assert.equal(probe.scanned, 2);
  assert.deepEqual(probe.slots.map((s) => s.slotName).sort(), ['bar', 'label']);
  assert.equal(manager.getStats().dirtySlotProbes, probesBefore + 2);
  assert.equal(manager.getStats().fullTreeScans, 0);
  assert.equal(manager.probeDirtySlots('hudB').dirtyCount, 0);
});

test('reconcile mode routes innerHTML via classifyFragmentUpdate (patch-slots vs L3 bridgeReject), config switch toggles engaged dynamically', () => {
  const htmlTpl = '<div class="card rarity-${r}"><span class="cost">${cost}</span><span class="name">${name}</span></div>';
  const nativeWrites = [];
  const adapterEvents = [];
  const rt = createRuntime({ templates: [hudTemplate()], advanceProvider: () => 10 });

  const manager = createOptInManager({
    runtime: rt,
    config: { enabled: true },
    adapter: {
      writeNative: (host, write) => nativeWrites.push(write),
      onReconcileUpdate: (host, decision, write) => {
        adapterEvents.push({ action: decision.action, count: decision.slotUpdates.length });
        return { applied: true, action: decision.action };
      },
    },
  });

  const cfg = validateOptInConfig({
    enabled: true,
    enabledGames: ['clash-royale'],
    components: {
      cardList: {
        templateId: 'card-list',
        mode: 'reconcile',
        knownTemplates: [htmlTpl],
        slots: ['cost', 'name'],
      },
    },
  });
  const reg = manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'cardList',
    host: {},
    config: cfg,
    templateDescriptor: htmlTpl,
    initialHtml: '<div class="card rarity-common"><span class="cost">3</span><span class="name">Knight</span></div>',
  });
  assert.equal(reg.engaged, true);
  assert.equal(reg.mode, 'reconcile');

  const r1 = manager.applyDomWrite('cardList', {
    kind: 'innerHTML',
    html: '<div class="card rarity-rare"><span class="cost">5</span><span class="name">Knight</span></div>',
  });
  assert.equal(r1.tier, 1);
  assert.equal(r1.mode, 'reconcile');
  assert.equal(r1.action, 'patch-slots');
  assert.equal(nativeWrites.length, 0, 'patch-slots handled by IR reconcile path');

  // Script injection or unknown skeleton -> L3 native fallback, DOM preserved.
  const r2 = manager.applyDomWrite('cardList', { kind: 'innerHTML', html: '<script>alert(1)</script>' });
  assert.equal(r2.tier, 3);
  assert.equal(r2.routedTo, 'native');
  assert.equal(nativeWrites.length, 1);
  assert.equal(nativeWrites[0].html, '<script>alert(1)</script>');

  // Dynamic config switch OFF via setConfig: engaged -> bypassed-native and runtime released.
  const offSwitch = manager.setConfig({
    enabled: false,
    enabledGames: ['clash-royale'],
    components: {},
  });
  assert.equal(offSwitch.engagedCount, 0);
  assert.equal(manager.engagedCount, 0);
  assert.equal(manager.isEngaged('cardList'), false);
  manager.applyDomWrite('cardList', { kind: 'innerHTML', html: '<div>native</div>' });
  assert.equal(nativeWrites.length, 2);

  // Switch back ON: engaged again.
  const onSwitch = manager.setConfig(cfg);
  assert.equal(onSwitch.engagedCount, 1);
  assert.equal(manager.isEngaged('cardList'), true);
});

test('unregisterComponent cleans up runtime instances and routing falls back to native for unknown keys', () => {
  const nativeWrites = [];
  const rt = createRuntime({ templates: [hudTemplate()], advanceProvider: () => 10 });
  const manager = createOptInManager({ runtime: rt, config: { enabled: true }, adapter: { writeNative: (host, write) => nativeWrites.push(write) } });
  manager.registerComponent({
    gameId: 'boxhead', componentKey: 'u1', host: { tag: 'div' },
    templateDescriptor: hudTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    initialSlotValues: { label: '1234' },
  });
  assert.equal(manager.engagedCount, 1);
  assert.equal(rt.store.mountedCount, 1);
  assert.equal(manager.unregisterComponent('u1'), true);
  assert.equal(manager.engagedCount, 0);
  assert.equal(rt.store.mountedCount, 0);
  assert.equal(manager.unregisterComponent('u1'), false);

  const unknownOut = manager.applyDomWrite('u1', { kind: 'text', text: 'after-unregister' });
  assert.equal(unknownOut.engaged, false);
  assert.equal(unknownOut.routedTo, 'native');
  assert.equal(nativeWrites.length, 1);
});
