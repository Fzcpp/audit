import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackPolicy } from '../../src/fallback-policy/index.mjs';
import {
  createOptInManager,
  validateOptInConfig,
  compareP0Traces,
  normalizeP0Events,
} from '../../src/opt-in/index.mjs';
import {
  createElement,
  applyNativeWriteToDom,
  setInnerHtml,
} from './helpers/virtual-dom.mjs';

const CARD_TPL = '<div class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="name">${name}</span></div>';

function hudDesc() {
  return {
    templateId: 't.hud',
    componentShapeKey: 'shape:t-hud',
    skeletonElementCount: 3,
    fields: [
      { name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'progressVal', type: 'f32', default: 0, byteOffset: 4 },
      { name: 'stateVal', type: 'u32', default: 0, byteOffset: 0 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true },
      { name: 'bar', type: 'progress', fieldName: 'progressVal' },
      { name: 'st', type: 'state', fieldName: 'stateVal' },
    ],
  };
}

function makeCardRoot() {
  return createElement('section', { id: 'root-card' });
}

function serializeCardHost(host) {
  // Convert our virtual DOM into a comparable plain snapshot
  const conv = (n) => {
    if (n.type === 'text') return { type: 'text', text: n.text };
    return {
      type: 'element',
      tag: n.tag,
      attrs: { ...n.attrs },
      style: { ...n.style },
      children: n.children.map(conv),
    };
  };
  return conv(host);
}

// ============================================================================
// P1-1 & P1-2: reconcile commit contract, lastHtml baseline, reconcileStats
// ============================================================================

test('R1 P1-2: adapter with only writeNative + onIrSlotUpdate never receives slotName:null whole HTML and DOM matches native reference (H1 -> H2)', () => {
  const hostCand = makeCardRoot();
  const hostRef = makeCardRoot();
  const initialHtml = '<div class="card rarity-common"><span class="cost">3</span><span class="name">Knight</span></div>';
  setInnerHtml(hostCand, initialHtml);
  setInnerHtml(hostRef, initialHtml);

  const irSlotPayloads = [];
  const nativeWrites = [];
  const manager = createOptInManager({
    config: { enabled: true, enabledGames: ['clash-royale'], components: { cardComp: { templateId: 'card-deck', mode: 'reconcile', knownTemplates: [CARD_TPL], slots: ['cost', 'name'] } } },
    adapter: {
      writeNative: (host, write) => {
        nativeWrites.push(write);
        applyNativeWriteToDom(host, write);
      },
      // Classic adapter signature that writes payload.value into DOM — must NEVER be fed whole HTML with slotName:null!
      onIrSlotUpdate: (host, payload) => {
        irSlotPayloads.push(payload);
        applyNativeWriteToDom(host, { kind: 'text', text: payload.value });
      },
    },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'cardComp',
    host: hostCand,
    templateDescriptor: CARD_TPL,
    initialHtml,
  });

  const h1 = '<div class="card rarity-rare"><span class="cost">5</span><span class="name">Knight</span></div>';
  const h2 = '<div class="card rarity-epic"><span class="cost">7</span><span class="name">Wizard</span></div>';

  for (const html of [h1, h2]) {
    applyNativeWriteToDom(hostRef, { kind: 'innerHTML', html });
    const res = manager.applyDomWrite('cardComp', { kind: 'innerHTML', html });
    assert.equal(res.tier, 3, 'unconfirmed commit must NOT report pure L1 tier 1');
    assert.equal(res.nativeFallback, true);
    assert.equal(res.fallbackUsed, true);
  }

  assert.equal(irSlotPayloads.length, 0, 'onIrSlotUpdate must never be called with slotName:null whole HTML');
  assert.equal(nativeWrites.length, 2, 'both innerHTML writes reached native adapter');
  assert.deepEqual(serializeCardHost(hostCand), serializeCardHost(hostRef), 'virtual DOM matches native reference field-by-field');

  const st = manager.getComponentState('cardComp');
  assert.equal(st.lastHtml, h2, 'lastHtml tracks actually committed HTML');
  const rs = manager.getStats().reconcileStats;
  assert.equal(rs.patchSlotsApplied, 0);
  assert.equal(rs.nativeFallback, 2);
  assert.equal(manager.getStats().reconcileFallbackCount, 2);
});

test('R1 P1-2: dedicated applySlotUpdates confirmed path applies structured slots (tier 1, patchSlotsApplied > 0) and lastHtml only advances on success', () => {
  const hostCand = makeCardRoot();
  const hostRef = makeCardRoot();
  const initialHtml = '<div class="card rarity-common"><span class="cost">3</span><span class="name">Knight</span></div>';
  setInnerHtml(hostCand, initialHtml);
  setInnerHtml(hostRef, initialHtml);

  const seenSlotArrays = [];
  let failNextCommit = false;
  const manager = createOptInManager({
    config: { enabled: true, enabledGames: ['clash-royale'], components: { cardComp: { templateId: 'card-deck', mode: 'reconcile', knownTemplates: [CARD_TPL], slots: ['cost', 'name'] } } },
    adapter: {
      writeNative: (host, write) => applyNativeWriteToDom(host, write),
      applySlotUpdates: (host, slotUpdates, ctx) => {
        seenSlotArrays.push(slotUpdates);
        // Assert contract: every item has non-null slotName/slotIndex, kind, value; never whole html string.
        for (const u of slotUpdates) {
          assert.ok(u.slotName !== null && u.slotName !== undefined);
          assert.ok(typeof u.kind === 'string' && u.kind.length > 0);
          assert.ok(typeof u.value !== 'string' || !u.value.includes('<div class="card'));
        }
        if (failNextCommit) return { applied: false };
        // Apply via real fragment skeleton path mapping
        const decision = ctx.decision;
        for (const u of slotUpdates) {
          const span = host.children[0].children.find((el) => el.attrs && el.attrs.class && el.attrs.class.split(/\s+/).includes(u.slotName));
          if (u.kind === 'text' && span) {
            span.children[0].text = String(u.value);
          } else if (u.kind === 'class') {
            applyNativeWriteToDom(host.children[0], { kind: 'class', className: u.value });
          } else if (u.kind === 'attr' && u.attrName) {
            applyNativeWriteToDom(host.children[0], { kind: 'attr', attrName: u.attrName, value: u.value });
          }
        }
        assert.ok(decision.action === 'patch-slots');
        return { applied: true, domUpdated: true };
      },
    },
  });
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'cardComp', host: hostCand, templateDescriptor: CARD_TPL, initialHtml });

  const h1 = '<div class="card rarity-rare"><span class="cost">5</span><span class="name">Knight</span></div>';
  applyNativeWriteToDom(hostRef, { kind: 'innerHTML', html: h1 });
  const r1 = manager.applyDomWrite('cardComp', { kind: 'innerHTML', html: h1 });
  assert.equal(r1.tier, 1);
  assert.equal(r1.action, 'patch-slots');
  assert.equal(r1.nativeFallback, false);
  assert.equal(seenSlotArrays.length, 1);
  assert.deepEqual(serializeCardHost(hostCand), serializeCardHost(hostRef));

  // Negative control on commit failure: callback returns { applied: false } -> fallback to native writeNative, NOT fake tier 1.
  const h2Unconfirmed = '<div class="card rarity-epic" data-r="1"><span class="cost">7</span><span class="name">Wizard</span></div>';
  failNextCommit = true;
  const h2Clean = '<div class="card rarity-epic"><span class="cost">7</span><span class="name">Wizard</span></div>';
  applyNativeWriteToDom(hostRef, { kind: 'innerHTML', html: h2Clean });
  const r2 = manager.applyDomWrite('cardComp', { kind: 'innerHTML', html: h2Clean });
  assert.equal(r2.tier, 3);
  assert.equal(r2.nativeFallback, true);
  assert.equal(r2.action, 'patch-slots');
  assert.equal(manager.getStats().reconcileStats.patchSlotsApplied, 1, 'failed commit NOT counted as patchSlotsApplied');
  assert.equal(manager.getStats().reconcileStats.nativeFallback, 1);
  assert.equal(manager.getComponentState('cardComp').lastHtml, h2Clean);

  // Commit callback throwing: lastHtml must reflect actual DOM committed (native fallback HTML) and never an unapplied intermediate.
  failNextCommit = false;
  const managerThrow = createOptInManager({
    config: { enabled: true, enabledGames: ['clash-royale'], components: { c2: { templateId: 'card-deck', mode: 'reconcile', knownTemplates: [CARD_TPL], slots: ['cost'] } } },
    adapter: {
      writeNative: (host, write) => applyNativeWriteToDom(host, write),
      applySlotUpdates: () => { throw new Error('projection boom'); },
    },
  });
  const hHost = makeCardRoot();
  setInnerHtml(hHost, initialHtml);
  managerThrow.registerComponent({ gameId: 'clash-royale', componentKey: 'c2', host: hHost, templateDescriptor: CARD_TPL, initialHtml });
  const hNew = '<div class="card rarity-rare"><span class="cost">9</span><span class="name">Knight</span></div>';
  const outT = managerThrow.applyDomWrite('c2', { kind: 'innerHTML', html: hNew });
  assert.equal(outT.tier, 3);
  assert.match(outT.reason, /^reconcile-error:projection boom/);
  assert.equal(managerThrow.getStats().reconcileStats.reconcileError, 1);
  assert.equal(managerThrow.getComponentState('c2').lastHtml, hNew, 'lastHtml matches the native-fallback committed HTML');
  void h2Unconfirmed;
});

// ============================================================================
// P1-3: setConfig never unpins foreground pinned components or clears coordinator windows
// ============================================================================

test('R1 P1-3: setConfig with same config, unrelated component B change, budget-only change, or A mode/template change never unpins foreground A', () => {
  let now = 5000;
  const clock = () => now;
  const coordinatorCalls = [];
  const trackingCoordinator = {
    recordL3Fallback() {
      coordinatorCalls.push('recordL3Fallback');
      return { pinned: false };
    },
    isPinned: () => false,
    detach: () => { coordinatorCalls.push('detach'); },
    unpinInstance: () => { coordinatorCalls.push('unpinInstance'); },
    resetInstance: () => { coordinatorCalls.push('resetInstance'); },
  };

  const rt = createRuntime({ templates: [hudDesc()], clock, advanceProvider: (t) => String(t).length * 10 });
  const nativeWritesA = [];
  const manager = createOptInManager({
    runtime: rt,
    clock,
    circuitCoordinator: trackingCoordinator,
    irApplyFn: (ctx) => {
      if (ctx.componentKey === 'A' && ctx.write && ctx.write.failL3) return { tier: 3, fallbackL3: true, reasonCode: 11 };
      return { tier: 1, reason: 'ok', changed: true };
    },
    adapter: {
      writeNative: (host, write) => {
        if (host.id === 'hostA') nativeWritesA.push(write.text);
      },
      onIrSlotUpdate: () => {},
    },
  });

  const baseCfgObj = {
    enabled: true,
    enabledGames: ['clash-royale'],
    budget: { maxFrameMs: 20 },
    components: {
      A: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
      B: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    },
  };
  const cfg = validateOptInConfig(baseCfgObj);
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'A', host: { id: 'hostA' }, config: cfg, templateDescriptor: hudDesc() });
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'B', host: { id: 'hostB' }, config: cfg, templateDescriptor: hudDesc() });

  // Accumulate 5 L3 failures on A first -> ring buffer has 5 timestamps (not pinned).
  for (let i = 0; i < 5; i += 1) {
    now += 10;
    manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: `f${i}`, failL3: true });
  }
  assert.equal(manager.isPinned('A'), false);

  const detachCountBefore = coordinatorCalls.filter((c) => c === 'detach' || c === 'unpinInstance' || c === 'resetInstance').length;
  // Irrelevant config updates (change B, change budget) while A has 5 window events:
  manager.setConfig({ ...baseCfgObj, components: { ...baseCfgObj.components, B: { ...baseCfgObj.components.B, mode: 'off' } } });
  manager.setConfig({ ...baseCfgObj, budget: { maxFrameMs: 25 } });
  manager.setConfig(baseCfgObj); // identical replay
  const detachCountAfter = coordinatorCalls.filter((c) => c === 'detach' || c === 'unpinInstance' || c === 'resetInstance').length;
  assert.equal(detachCountAfter, detachCountBefore, 'coordinator detach/unpin/reset never called by unrelated setConfig');

  // 6th L3 failure now MUST pin A (proving the 5 prior window timestamps survived setConfig!).
  now += 10;
  manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: 'f6', failL3: true });
  assert.equal(manager.isPinned('A'), true, 'A pins on 6th L3 after irrelevant setConfig calls');
  assert.equal(manager.getStats().irApplyCalls, 6);

  // Now hammer A with unrelated setConfig variants, B toggles, budget changes, and A template/mode edits (still visible!):
  manager.setConfig(baseCfgObj);
  manager.setConfig({ ...baseCfgObj, budget: { maxFrameMs: 99 } });
  manager.setConfig({ ...baseCfgObj, enabled: true, components: { ...baseCfgObj.components, B: { ...baseCfgObj.components.B, mode: 'off' } } });
  manager.setConfig({ ...baseCfgObj, components: { ...baseCfgObj.components, A: { ...baseCfgObj.components.A, mode: 'reconcile' } } });
  manager.setConfig({ ...baseCfgObj, components: { ...baseCfgObj.components, A: { ...baseCfgObj.components.A, templateId: 't.hud.alias' } } });
  manager.setConfig({ ...baseCfgObj, components: { ...baseCfgObj.components, A: { ...baseCfgObj.components.A, mode: 'off' } } });

  assert.equal(manager.isPinned('A'), true, 'A remains pinned through all foreground config changes until offscreen');
  const irCallsBefore = manager.getStats().irApplyCalls;
  for (let i = 0; i < 10; i += 1) {
    const out = manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: `after-${i}` });
    assert.equal(out.pinnedL3, true);
    assert.equal(out.skippedIr, true);
  }
  assert.equal(manager.getStats().irApplyCalls, irCallsBefore, '0 IR apply attempts while pinned after setConfig');
  assert.equal(nativeWritesA.slice(-10).length, 10);
  assert.equal(nativeWritesA[nativeWritesA.length - 1], 'after-9');

  // Explicit manual resetCircuit works (documented explicit API) OR offscreen unpin works:
  const rc = manager.resetCircuit('A');
  assert.equal(rc.unpinned, true);
  assert.equal(manager.isPinned('A'), false);
  assert.equal(manager.resetCircuit('A').unpinned, false, 'second reset is idempotent');

  // Restore A's IR mode config, then re-pin via 6 L3 failures and verify offscreen also unpins:
  manager.setConfig(baseCfgObj);
  assert.equal(manager.isEngaged('A'), true);
  for (let i = 0; i < 6; i += 1) {
    now += 10;
    manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: `g${i}`, failL3: true });
  }
  assert.equal(manager.isPinned('A'), true);
  const detachBeforeOffscreen = coordinatorCalls.filter((c) => c === 'detach').length;
  manager.setComponentVisible('A', false);
  assert.equal(manager.isPinned('A'), false);
  assert.equal(coordinatorCalls.filter((c) => c === 'detach').length, detachBeforeOffscreen + 1, 'offscreen detaches external coordinator');
});

test('R1 P1-3: with M55 createFallbackPolicy as external coordinator, setConfig budget/B changes keep policy.getState(A).l3EventsInWindow intact', () => {
  let now = 1000;
  const policy = createFallbackPolicy({ clock: () => now, pinDurationMs: 60_000, maxL3PerWindow: 5 });
  const rt = createRuntime({ templates: [hudDesc()], clock: () => now, advanceProvider: () => 40 });
  const manager = createOptInManager({
    runtime: rt,
    clock: () => now,
    circuitCoordinator: policy,
    irApplyFn: () => ({ tier: 3, reasonCode: 11, reason: 'L3 fail' }),
    adapter: { writeNative: () => {} },
  });
  const cfgObj = {
    enabled: true,
    enabledGames: ['clash-royale'],
    budget: { maxFrameMs: 20 },
    components: {
      A: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
      B: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
    },
  };
  manager.registerComponent({ gameId: 'clash-royale', componentKey: 'A', host: {}, config: validateOptInConfig(cfgObj), templateDescriptor: hudDesc() });
  for (let i = 0; i < 5; i += 1) {
    now += 10;
    manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: `x${i}` });
  }
  assert.equal(policy.getState('A').l3EventsInWindow, 5);

  manager.setConfig({ ...cfgObj, budget: { maxFrameMs: 30 } });
  manager.setConfig({ ...cfgObj, components: { ...cfgObj.components, B: { ...cfgObj.components.B, mode: 'off' } } });
  assert.equal(policy.getState('A').l3EventsInWindow, 5, 'M55 window L3 events must NOT be cleared by budget/B setConfig');
});

// ============================================================================
// P1-4: trace.mjs normalization false-green / pollution regressions
// ============================================================================

test('R1 P1-4: reviewer three false-green probes all return pass:false, name alias equivalence & nested unit.name preserved', () => {
  // Probe 1: attrName must not be overwritten by name
  const p1 = compareP0Traces(
    [{ event: 'set-attribute', attrName: 'data-hp', name: 'hero', value: '10' }],
    [{ event: 'set-attribute', attrName: 'data-mp', name: 'hero', value: '10' }],
  );
  assert.equal(p1.pass, false, 'attrName data-hp vs data-mp must differ');
  assert.equal(p1.mismatches[0].index, 0);
  assert.match(p1.mismatches[0].reason, /attrName/);

  // Probe 2: game countdown business field time '3:00' vs '2:59'
  const p2 = compareP0Traces([{ event: 'hud-tick', time: '3:00' }], [{ event: 'hud-tick', time: '2:59' }]);
  assert.equal(p2.pass, false, 'countdown time 3:00 vs 2:59 must differ');
  assert.match(p2.mismatches[0].reason, /time/);

  // Probe 3: nested state.time (and now / ts) must not be ignored
  const p3 = compareP0Traces([{ event: 'hud-tick', state: { time: 10 } }], [{ event: 'hud-tick', state: { time: 999 } }]);
  assert.equal(p3.pass, false, 'nested state.time 10 vs 999 must differ');
  assert.equal(compareP0Traces([{ event: 'tick', now: 10 }], [{ event: 'tick', now: 11 }]).pass, false, 'now preserved by default');
  assert.equal(compareP0Traces([{ event: 'tick', ts: 10 }], [{ event: 'tick', ts: 11 }]).pass, false, 'ts preserved by default');
  assert.equal(compareP0Traces([{ event: 'tick', nested: { ts: 10, now: 5, timestamp: 1 } }], [{ event: 'tick', nested: { ts: 99, now: 55, timestamp: 100 } }]).pass, false);

  // Equivalence: { name: 'click', target: 'btn' } vs { event: 'click', target: 'btn' } with clean normalization (no residue attrName/name).
  const nameAliasNorm = normalizeP0Events([{ name: 'click', target: 'btn' }])[0];
  const eventNorm = normalizeP0Events([{ event: 'click', target: 'btn' }])[0];
  assert.deepEqual(nameAliasNorm, { event: 'click', target: 'btn' });
  assert.deepEqual(eventNorm, { event: 'click', target: 'btn' });
  assert.equal(compareP0Traces([{ name: 'click', target: 'btn' }], [{ event: 'click', target: 'btn' }]).pass, true);

  // Nested business `name` untouched; `unit.name` never merged into `unit.attrName`.
  const unitNorm = normalizeP0Events([{ event: 'spawn', unit: { name: 'Goblin', hp: 10 } }])[0];
  assert.deepEqual(unitNorm, { event: 'spawn', unit: { name: 'Goblin', hp: 10 } });
  assert.equal(compareP0Traces(
    [{ event: 'spawn', unit: { name: 'Goblin', attrName: 'other' } }],
    [{ event: 'spawn', unit: { name: 'Goblin', attrName: 'other' } }],
  ).pass, true);
  assert.equal(compareP0Traces(
    [{ event: 'spawn', unit: { name: 'Goblin' } }],
    [{ event: 'spawn', unit: { attrName: 'Goblin' } }],
  ).pass, false, 'unit.name and unit.attrName are distinct keys');

  // Attr events: name only fills attrName when attrName missing; never overwrites existing attrName; consumed.
  assert.deepEqual(
    normalizeP0Events([{ event: 'set-attribute', name: 'data-hp', value: '10' }])[0],
    { event: 'attr-write', attrName: 'data-hp', value: '10' },
  );
  assert.deepEqual(
    normalizeP0Events([{ event: 'set-attribute', attrName: 'data-hp', name: 'ignored-alias', value: '10' }])[0],
    { event: 'attr-write', attrName: 'data-hp', value: '10' },
  );
  // Negative control: changing top-level name on click event still caught
  assert.equal(compareP0Traces([{ name: 'click', target: 'btnA' }], [{ event: 'click', target: 'btnB' }]).pass, false);
});

// ============================================================================
// P1-5: L3 fallback isolation when clock & coordinator & writeNative all throw
// ============================================================================

test('R1 P1-5: irApplyFn throw + throwing clock + throwing circuitCoordinator never throw out of applyDomWrite, native write delivered, L3 count exactly +1 per failure', () => {
  let irCalls = 0;
  const nativeReceived = [];
  const brokenClock = () => { throw new Error('clock broke'); };
  const brokenCoordinator = {
    recordL3Fallback: () => { throw new Error('coordinator store exploded'); },
    isPinned: () => { throw new Error('coordinator isPinned exploded'); },
  };

  const rt = createRuntime({ templates: [hudDesc()], clock: () => 1, advanceProvider: () => 40 });
  const manager = createOptInManager({
    runtime: rt,
    clock: brokenClock,
    circuitCoordinator: brokenCoordinator,
    irApplyFn: () => { irCalls += 1; throw new Error('IR apply exploded'); },
    adapter: { writeNative: (host, write) => { nativeReceived.push(write.text); } },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'P',
    host: { id: 'hp' },
    templateDescriptor: hudDesc(),
    config: { enabled: true, enabledGames: ['clash-royale'], components: { P: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } } },
  });

  for (let i = 1; i <= 7; i += 1) {
    let out;
    assert.doesNotThrow(() => {
      out = manager.applyDomWrite('P', { kind: 'text', slotName: 'label', text: `w${i}` });
    }, `write #${i} must never throw to caller`);
    assert.equal(out.tier, 3);
    assert.equal(out.pinnedL3, i >= 6, `pin expected at i=${i}, got ${out.pinnedL3}`);
    assert.equal(manager.getStats().l3FallbackEvents, i >= 6 ? 6 : i, `L3 fallback event counter incremented exactly once per unpinned L3 failure (step ${i})`);
  }
  assert.deepEqual(nativeReceived, ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7'], 'adapter.writeNative received every write exactly once');
  assert.equal(irCalls, 6, 'IR apply was not retried after 6th failure pinned the component (pin works despite broken clock via safe fallback time)');

  // Also test outer catch path when adapter.writeNative itself throws: applyDomWrite NEVER throws and records error metadata.
  const managerBrokenNative = createOptInManager({
    runtime: rt,
    clock: brokenClock,
    circuitCoordinator: brokenCoordinator,
    irApplyFn: () => { throw new Error('ir broke'); },
    adapter: { writeNative: () => { throw new Error('native DOM also broken'); } },
  });
  managerBrokenNative.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'Q',
    host: {},
    templateDescriptor: hudDesc(),
    config: { enabled: true, enabledGames: ['clash-royale'], components: { Q: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } } },
  });
  let resBroken;
  assert.doesNotThrow(() => {
    resBroken = managerBrokenNative.applyDomWrite('Q', { kind: 'text', slotName: 'label', text: 'x' });
  });
  assert.equal(resBroken.tier, 3);
  assert.equal(resBroken.nativeWriteFailed, true);
  assert.match(resBroken.nativeError, /native DOM also broken/);
  // Even invalid arguments never throw out of public applyDomWrite:
  assert.doesNotThrow(() => { managerBrokenNative.applyDomWrite('Q', null); });
});
