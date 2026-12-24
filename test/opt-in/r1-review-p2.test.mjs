import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  createOptInManager,
  validateOptInConfig,
} from '../../src/opt-in/index.mjs';

function textTemplate() {
  return {
    templateId: 't.hud',
    componentShapeKey: 'shape:t-hud',
    skeletonElementCount: 2,
    fields: [
      { name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'looseWidth', type: 'f32', default: 0, byteOffset: 4 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true },
      { name: 'looseLabel', type: 'text', fieldName: 'looseWidth', intrinsicWidthIsolation: false },
    ],
  };
}

function readSlotTextFromSoA(runtime, handle, slotName) {
  const view = runtime.getInstanceView(handle);
  const tpl = runtime.registry.get(handle.templateId);
  const slot = tpl.slotMap.get(slotName);
  const contentId = view.u32[slot.contentFieldIndex];
  const width = view.f32[slot.fieldIndex];
  for (const [text, id] of runtime.contentIntern.entries()) {
    if (id === contentId) return { text, contentId, width };
  }
  return { text: null, contentId, width };
}

// ============================================================================
// P2-1: remount preserves latest slotMirror; L2 text syncs width + contentId + slotText
// ============================================================================

test('R1 P2-1: L2 text syncs width + contentId in SoA; offscreen remount preserves latest slotMirror and SoA (not initialSlotValues)', () => {
  const domTexts = new Map();
  const domByHost = new Map();
  const advanceProvider = (t) => String(t).length * 10;
  const rt = createRuntime({ templates: [textTemplate()], advanceProvider });
  const hostA = { id: 'A' };
  domByHost.set(hostA, { label: 'abcd' });

  const manager = createOptInManager({
    runtime: rt,
    onL2SetText: (text, ctx) => {
      domByHost.get(ctx.host).label = text;
      return { tier: 2, status: 0 };
    },
    adapter: {
      writeNative: (host, write) => {
        domByHost.get(host).label = write.text !== undefined ? write.text : String(write.value);
      },
      onIrSlotUpdate: (host, payload) => {
        if (payload.tier === 2) {
          domByHost.get(host).label = String(payload.value);
        } else if (payload.slotType === 'text') {
          const state = manager.getComponentState(payload.componentKey);
          const rec = readSlotTextFromSoA(rt, state.handle, payload.slotName);
          domByHost.get(host).label = rec.text;
        }
      },
    },
  });

  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'A',
    host: hostA,
    templateDescriptor: textTemplate(),
    initialSlotValues: { label: 'abcd' },
    config: {
      enabled: true,
      enabledGames: ['clash-royale'],
      components: { A: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });

  // 1) L2 write '123456' (width 60 != initial 40)
  const rL2 = manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: '123456' });
  assert.equal(rL2.tier, 2);
  assert.equal(manager.getComponentState('A').slotValues.label, '123456');
  let soa = readSlotTextFromSoA(rt, manager.getComponentState('A').handle, 'label');
  assert.equal(soa.text, '123456', 'M20 SoA contentId matches L2-written text');
  assert.equal(soa.width, Math.fround(60), 'M20 SoA width matches L2-written text width');

  // Offscreen then onscreen: latest slotMirror survives remount, not initialSlotValues.
  manager.setComponentVisible('A', false);
  const onRes = manager.setComponentVisible('A', true);
  assert.equal(onRes.remounted, true);
  assert.equal(manager.getComponentState('A').slotValues.label, '123456', 'slotMirror keeps latest value across remount');
  soa = readSlotTextFromSoA(rt, manager.getComponentState('A').handle, 'label');
  assert.equal(soa.text, '123456', 'new handle SoA contentId matches mirrored text');
  assert.equal(soa.width, Math.fround(60), 'new handle SoA width preset from mirrored text');
  assert.equal(domByHost.get(hostA).label, '123456', 'DOM text stays consistent with slotMirror & SoA');

  // Same value now hits L1 same-value (SoA width & mirror agree):
  const rSame = manager.applyDomWrite('A', { kind: 'text', slotName: 'label', text: '123456' });
  assert.equal(rSame.tier, 1);
  assert.equal(rSame.reason, 'same-value');

  // 2) Without initialSlotValues (separate component B): write 'abcd' L2 -> width sync -> write 'wxyz' L1 -> offscreen/onscreen -> SoA & mirror 'wxyz'.
  const hostB = { id: 'B' };
  domByHost.set(hostB, { label: '' });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'B',
    host: hostB,
    templateDescriptor: textTemplate(),
    config: {
      enabled: true,
      enabledGames: ['clash-royale'],
      components: { B: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(manager.applyDomWrite('B', { kind: 'text', slotName: 'label', text: 'abcd' }).tier, 2);
  assert.equal(manager.applyDomWrite('B', { kind: 'text', slotName: 'label', text: 'wxyz' }).tier, 1, 'after L2 width sync, same-length text goes L1');
  manager.setComponentVisible('B', false);
  manager.setComponentVisible('B', true);
  soa = readSlotTextFromSoA(rt, manager.getComponentState('B').handle, 'label');
  assert.equal(soa.text, 'wxyz');
  assert.equal(soa.width, Math.fround(40), 'SoA width preset to 40 not default 0');
  assert.equal(manager.getComponentState('B').slotValues.label, 'wxyz');
  assert.equal(manager.applyDomWrite('B', { kind: 'text', slotName: 'label', text: 'wxyz' }).reason, 'same-value');
  void domTexts;
});

// ============================================================================
// P2-2: layoutBridge numeric return codes & flush() failure detection
// ============================================================================

test('R1 P2-2: layoutBridge markStyleChange/applyDelta non-zero numeric or status!=0 or flush failure results route to L3 native write and count L3', () => {
  function runBridgeScenario(bridgeImpl) {
    const nativeWrites = [];
    const rt = createRuntime({ templates: [textTemplate()], advanceProvider: (t) => String(t).length * 10 });
    const manager = createOptInManager({
      runtime: rt,
      layoutBridge: bridgeImpl,
      adapter: {
        writeNative: (host, write) => nativeWrites.push(write),
        onIrSlotUpdate: () => {},
      },
    });
    manager.registerComponent({
      gameId: 'clash-royale',
      componentKey: 'lb',
      host: { id: 'lb' },
      templateDescriptor: textTemplate(),
      initialSlotValues: { label: 'abcd' },
      config: { enabled: true, enabledGames: ['clash-royale'], components: { lb: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }, { name: 'looseLabel', type: 'text' }] } } },
    });
    const out = manager.applyDomWrite('lb', { kind: 'text', slotName: 'label', text: 'width-changed-text' });
    return { out, nativeWrites, l3Events: manager.getStats().l3FallbackEvents };
  }

  for (const [label, bridge] of [
    ['markStyleChange numeric 2', { attach: () => ({}), markStyleChange: () => 2, flush: () => ({ results: [] }) }],
    ['markStyleChange {status:2}', { attach: () => ({}), markStyleChange: () => ({ status: 2 }) }],
    ['markStyleChange {ok:false}', { attach: () => ({}), markStyleChange: () => ({ ok: false }) }],
    ['markStyleChange {fallback:true}', { attach: () => ({}), markStyleChange: () => ({ fallback: true }) }],
    ['flush results failure', { attach: () => ({}), markStyleChange: () => 0, flush: () => ({ results: [{ ok: false, status: 2, fallback: true }] }) }],
    ['applyDelta numeric 2 (no markStyleChange)', { attach: () => ({}), applyDelta: () => 2 }],
  ]) {
    const { out, nativeWrites, l3Events } = runBridgeScenario(bridge);
    assert.equal(out.tier, 3, `${label}: expected tier 3 fallback`);
    assert.equal(nativeWrites.length, 1, `${label}: native write must arrive`);
    assert.equal(l3Events, 1, `${label}: L3 fallback event counted exactly once`);
  }

  // Positive control: numeric 0 + flush ok -> stays L2 (tier 2), no native fallback.
  const okScenario = runBridgeScenario({
    attach: () => ({ instanceId: 'lb-ok' }),
    markStyleChange: () => 0,
    flush: () => ({ kernelDeltaCalls: 1, results: [{ status: 0, ok: true }] }),
  });
  assert.equal(okScenario.out.tier, 2, 'healthy layoutBridge returns tier 2');
  assert.equal(okScenario.nativeWrites.length, 0);
  assert.equal(okScenario.l3Events, 0);
});

// ============================================================================
// P2-3: inline per-component config cannot bypass master switch enabled:false
// ============================================================================

test('R1 P2-3: inline component config ANDs with manager master switch; overrideMasterSwitch:true required to override', () => {
  let mountCalls = 0;
  const innerRt = createRuntime({ templates: [textTemplate()], advanceProvider: () => 40 });
  const origMount = innerRt.mountInstance.bind(innerRt);
  innerRt.mountInstance = (id, init) => { mountCalls += 1; return origMount(id, init); };
  const nativeWrites = [];

  // Default manager: enabled === false
  const mgr = createOptInManager({ runtime: innerRt, adapter: { writeNative: (h, w) => nativeWrites.push(w) } });
  const inlineCfg = { mode: 'ir', templateId: 't.hud', slots: [{ name: 'label', type: 'text' }] };
  const reg = mgr.registerComponent({ gameId: 'clash-royale', componentKey: 'widget', host: { id: 'w' }, config: inlineCfg, templateDescriptor: textTemplate() });
  assert.equal(reg.engaged, false);
  assert.equal(reg.mode, 'off');
  assert.equal(reg.reason, 'manager-master-disabled');
  assert.equal(mgr.engagedCount, 0);
  assert.equal(mountCalls, 0, '0 runtime mounts when master switch disabled');

  mgr.applyDomWrite('widget', { kind: 'text', slotName: 'label', text: 'native-fallback-text' });
  assert.equal(nativeWrites.length, 1, 'writes go native when bypassed by master switch');

  // Explicit override at manager level -> engages with reason 'explicit-override'.
  const mgrOverride = createOptInManager({
    runtime: innerRt,
    overrideMasterSwitch: true,
    adapter: { writeNative: () => {} },
  });
  const regOv = mgrOverride.registerComponent({ gameId: 'clash-royale', componentKey: 'widgetOv', host: {}, config: inlineCfg, templateDescriptor: textTemplate() });
  assert.equal(regOv.engaged, true);
  assert.equal(regOv.reason, 'explicit-override');
  assert.equal(mgrOverride.engagedCount, 1);

  // Explicit per-call overrideMasterSwitch:true also works on manager whose master is disabled:
  const mgrDefault2 = createOptInManager({ runtime: innerRt, adapter: { writeNative: () => {} } });
  const regPerCall = mgrDefault2.registerComponent({ gameId: 'clash-royale', componentKey: 'widgetPc', host: {}, config: inlineCfg, overrideMasterSwitch: true, templateDescriptor: textTemplate() });
  assert.equal(regPerCall.engaged, true);
  assert.equal(regPerCall.reason, 'explicit-override');

  // Manager created with options.config { enabled: true } allows inline component config naturally:
  const mgrMasterOn = createOptInManager({ runtime: innerRt, config: { enabled: true }, adapter: { writeNative: () => {} } });
  const regMasterOn = mgrMasterOn.registerComponent({ gameId: 'clash-royale', componentKey: 'widgetOn', host: {}, config: inlineCfg, templateDescriptor: textTemplate() });
  assert.equal(regMasterOn.engaged, true);
});

// ============================================================================
// P2-4: circuitCoordinator === runtime.tierController does not double count L3
// ============================================================================

test('R1 P2-4: passing runtime.tierController as circuitCoordinator records each L3 failure exactly once on tc.metrics.tierCounts.l3', () => {
  const rt = createRuntime({ templates: [textTemplate()], advanceProvider: () => 40 });
  let now = 1000;
  const tc = rt.tierController;
  const nativeWrites = [];
  const manager = createOptInManager({
    runtime: rt,
    clock: () => now,
    overrideMasterSwitch: true,
    circuitCoordinator: tc,
    irApplyFn: () => { throw new Error('forced L3'); },
    adapter: { writeNative: (h, w) => nativeWrites.push(w.text) },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'tcComp',
    host: {},
    templateDescriptor: textTemplate(),
    config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
  });

  const l3Before = rt.metrics.tierCounts.l3;
  for (let i = 1; i <= 3; i += 1) {
    now += 10;
    manager.applyDomWrite('tcComp', { kind: 'text', slotName: 'label', text: `t${i}` });
  }
  assert.equal(rt.metrics.tierCounts.l3 - l3Before, 3, '3 real L3 failures record exactly 3 on tierController.metrics.tierCounts.l3');
  assert.equal(manager.getStats().l3FallbackEvents, 3, 'manager internal L3 counter is also 3');
  assert.equal(manager.isPinned('tcComp'), false);
  // tierController's own handle state not pinned after only 3 failures:
  const state = manager.getComponentState('tcComp');
  assert.equal(tc.isPinned(state.handle), false, 'TierController is NOT pinned after only 3 failures');

  // 3 more failures (total 6) -> pins consistently on both manager and TierController
  for (let i = 4; i <= 6; i += 1) {
    now += 10;
    manager.applyDomWrite('tcComp', { kind: 'text', slotName: 'label', text: `t${i}` });
  }
  assert.equal(manager.isPinned('tcComp'), true);
  assert.equal(tc.isPinned(state.handle), true);
  assert.equal(rt.metrics.tierCounts.l3 - l3Before, 6, 'total tierController L3 records equal real L3 attempts (6)');

  // 7th write is skipped (pinned) — no extra tierController L3 event generated.
  manager.applyDomWrite('tcComp', { kind: 'text', slotName: 'label', text: 't7' });
  assert.equal(rt.metrics.tierCounts.l3 - l3Before, 6);
  assert.equal(nativeWrites.length, 7);
});

// ============================================================================
// P2-5: templateId alias consistency + mount/attach rollback without leaks
// ============================================================================

test('R1 P2-5: config.templateId differing from templateDescriptor.templateId does not throw duplicate registration and mounts real descriptor id', () => {
  const tpl = textTemplate(); // templateId = 't.hud'
  const rt = createRuntime({ templates: [tpl], advanceProvider: (t) => String(t).length * 10 });
  const traces = [];
  const manager = createOptInManager({
    runtime: rt,
    onTrace: (ev) => traces.push(ev),
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
  });
  let reg;
  assert.doesNotThrow(() => {
    reg = manager.registerComponent({
      gameId: 'clash-royale',
      componentKey: 'aliasComp',
      host: {},
      config: { mode: 'ir', templateId: 'custom.alias', slots: [{ name: 'label', type: 'text' }] },
      templateDescriptor: tpl,
      initialSlotValues: { label: 'abcd' },
      overrideMasterSwitch: true,
    });
  });
  assert.equal(reg.engaged, true);
  assert.equal(manager.getComponentState('aliasComp').handle.templateId, 't.hud', 'mounted under real templateDescriptor.templateId');
  assert.equal(rt.registry.list().length, 1, 'registry still has exactly one template (no duplicate registration)');
  assert.ok(traces.some((t) => t.event === 'template-id-alias' && t.alias === 'custom.alias' && t.templateId === 't.hud'));

  // Apply L1 text update on same width -> works cleanly.
  const res = manager.applyDomWrite('aliasComp', { kind: 'text', slotName: 'label', text: 'wxyz' });
  assert.equal(res.tier, 1);
});

test('R1 P2-5: layoutBridge.attach throwing during mount rolls back M20 instance without leaking mountedCount', () => {
  const tpl = textTemplate();
  const rt = createRuntime({ templates: [tpl], advanceProvider: () => 40 });
  const throwingBridge = {
    attach: () => { throw new Error('layoutBridge.attach failed'); },
    detach: () => {},
  };
  const manager = createOptInManager({
    runtime: rt,
    layoutBridge: throwingBridge,
    adapter: { writeNative: () => {} },
  });

  assert.throws(
    () => {
      manager.registerComponent({
        gameId: 'clash-royale',
        componentKey: 'failComp',
        host: { id: 'fc' },
        config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }] },
        overrideMasterSwitch: true,
        templateDescriptor: tpl,
      });
    },
    /layoutBridge\.attach failed/,
  );

  assert.equal(rt.store.mountedCount, 0, 'M20 mountedCount returned to 0 after attach failure rollback (no leaked instance)');
  assert.equal(manager.engagedCount, 0, 'failed component is not counted as engaged');
  assert.equal(manager.getComponentState('failComp'), null, 'failed registration is not left in registry');
});
