import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  createOptInManager,
  validateOptInConfig,
  createP0Recorder,
  compareP0Traces,
  normalizeP0Events,
  snapshotP0Tree,
  collectVisibleTexts,
} from '../../src/opt-in/index.mjs';
import {
  createElement,
  applyNativeWriteToDom,
  setInnerHtml,
  parseFragmentHtml,
} from './helpers/virtual-dom.mjs';

function simpleTemplate() {
  return {
    templateId: 'edge.item',
    componentShapeKey: 'shape:edge-item',
    skeletonElementCount: 2,
    fields: [
      { name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'stateVal', type: 'u32', default: 0, byteOffset: 0 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true },
      { name: 'loose', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: false },
      { name: 'state', type: 'state', fieldName: 'stateVal' },
    ],
  };
}

function configForKeys(keys, mode = 'ir') {
  const components = {};
  for (const k of keys) {
    components[k] = {
      templateId: 'edge.item',
      mode,
      slots: [
        { name: 'label', type: 'text' },
        { name: 'loose', type: 'text' },
        { name: 'state', type: 'state' },
      ],
    };
  }
  return validateOptInConfig({ enabled: true, enabledGames: ['boxhead', 'clash-royale'], components });
}

test('error isolation: one component IR apply throwing errors repeatedly only pins itself, never leaks to siblings or later frames', () => {
  let now = 0;
  const clock = () => now;
  const runtime = createRuntime({
    templates: [simpleTemplate()],
    clock,
    advanceProvider: (t) => String(t).length * 10,
  });

  const nativeByHost = new Map();
  const recordNative = (host, write) => {
    if (!nativeByHost.has(host)) {
      const node = createElement('div', { id: host.id });
      nativeByHost.set(host, node);
    }
    applyNativeWriteToDom(nativeByHost.get(host), write);
  };

  // Build a clean native reference pair for each host (fed every write natively).
  const hostA = { id: 'A' };
  const hostB = { id: 'B' };
  const hostC = { id: 'C' };
  const refA = createElement('div', { id: 'A' });
  const refB = createElement('div', { id: 'B' });
  const refC = createElement('div', { id: 'C' });
  applyNativeWriteToDom(refA, { kind: 'text', text: '1234' });
  applyNativeWriteToDom(refB, { kind: 'text', text: '1234' });
  applyNativeWriteToDom(refC, { kind: 'text', text: '1234' });
  recordNative(hostA, { kind: 'text', text: '1234' });
  recordNative(hostB, { kind: 'text', text: '1234' });
  recordNative(hostC, { kind: 'text', text: '1234' });

  const manager = createOptInManager({
    runtime,
    clock,
    adapter: {
      writeNative: recordNative,
      onIrSlotUpdate: (host, payload) => {
        const node = nativeByHost.get(host);
        if (!node) return;
        if (payload.write.selector === '.sub') {
          let sub = node.children.find((c) => c.attrs && c.attrs.class === 'sub');
          if (!sub) {
            sub = createElement('span', { class: 'sub' });
            node.children.push(sub);
          }
          applyNativeWriteToDom(sub, { kind: 'text', text: String(payload.value) });
        } else {
          applyNativeWriteToDom(node, { kind: 'text', text: String(payload.value) });
        }
      },
    },
    irApplyFn: (ctx, defaultExec) => {
      if (ctx.componentKey === 'compA' && ctx.write.boom) {
        throw new Error('Synthetic IR apply crash');
      }
      return defaultExec();
    },
  });

  const cfg = configForKeys(['compA', 'compB', 'compC']);
  for (const [key, host] of [['compA', hostA], ['compB', hostB], ['compC', hostC]]) {
    const reg = manager.registerComponent({
      gameId: 'boxhead',
      componentKey: key,
      host,
      config: cfg,
      templateDescriptor: simpleTemplate(),
      initialSlotValues: { label: '1234' },
    });
    assert.equal(reg.engaged, true);
  }

  // compA fails 6 times in 100ms -> pinned.
  for (let i = 1; i <= 6; i += 1) {
    now += 10;
    const w = { kind: 'text', slotName: 'label', text: `a${i}`, boom: true };
    applyNativeWriteToDom(refA, w);
    const out = manager.applyDomWrite('compA', w);
    assert.equal(out.tier, 3);
    assert.equal(out.pinnedL3, i === 6);
    if (i < 6) assert.equal(out.routedTo, 'native');
  }
  assert.equal(manager.isPinned('compA'), true);
  assert.equal(manager.isPinned('compB'), false);
  assert.equal(manager.isPinned('compC'), false);

  // Interleave writes across all 3 components for 30 more "frames".
  let managerApplyCountBefore = manager.getStats().irApplyCalls;
  let compBCountBefore = 0;
  let compCCountBefore = 0;
  for (let frame = 0; frame < 30; frame += 1) {
    now += 16;
    const wa = { kind: 'text', slotName: 'label', text: `A${frame}` };
    const wb = { kind: 'text', slotName: 'label', text: `abcd` }; // 4 chars -> L1 width 40 unchanged
    const wc = { kind: 'text', slotName: 'label', text: frame % 2 === 0 ? 'wxyz' : '1234' };

    applyNativeWriteToDom(refA, wa);
    applyNativeWriteToDom(refB, wb);
    applyNativeWriteToDom(refC, wc);

    const ra = manager.applyDomWrite('compA', wa);
    const rb = manager.applyDomWrite('compB', wb);
    const rc = manager.applyDomWrite('compC', wc);

    assert.equal(ra.pinnedL3, true);
    assert.equal(ra.skippedIr, true);
    assert.equal(rb.tier, 1);
    assert.equal(rc.tier, 1);
    compBCountBefore += 1;
    compCCountBefore += 1;
  }

  // Verify IR apply increments strictly equal B and C attempts only (A pinned attempts = 0).
  // Note: compB 'abcd' on every frame is same-value or width-changed? Initial label was '1234' (width 40); 'abcd' width 40 -> L1! Always tier 1.
  assert.equal(manager.getStats().irApplyCalls - managerApplyCountBefore, compBCountBefore + compCCountBefore, 'pinned compA contributed 0 IR apply calls');

  // Native mirror for A matches pure native reference exactly.
  assert.deepEqual(snapshotP0Tree(nativeByHost.get(hostA)), snapshotP0Tree(refA));

  // Even when IR succeeds for compB but adapter.onIrSlotUpdate throws, write is isolated as L3 for compB only.
  const flakyAdapter = {
    writeNative: (host, write) => applyNativeWriteToDom(nativeByHost.get(host), write),
    onIrSlotUpdate: (host) => { throw new Error('bridge projection failed'); },
  };
  const mgr2 = createOptInManager({
    runtime,
    clock,
    adapter: flakyAdapter,
  });
  mgr2.registerComponent({ gameId: 'boxhead', componentKey: 'onlyC', host: hostC, config: configForKeys(['onlyC']), templateDescriptor: simpleTemplate(), initialSlotValues: { label: '1234' } });
  const isoOut = mgr2.applyDomWrite('onlyC', { kind: 'text', slotName: 'label', text: '5678' });
  assert.equal(isoOut.tier, 3);
  assert.match(isoOut.reason, /bridge projection failed/);
  assert.equal(manager.isPinned('compB'), false);
  assert.equal(manager.getComponentState('compB').currentTier, 1);
});

test('compareP0Traces exact edge cases: empty, prefix/suffix mismatch, nested fields, array length, strictOrder & unordered multiset', () => {
  const emptyPass = compareP0Traces([], [], { strictOrder: true });
  assert.deepEqual(emptyPass, {
    pass: true,
    matchedCount: 0,
    totalReference: 0,
    mismatches: [],
    passRate: 1,
  });
  assert.equal(emptyPass.strictOrder, true);
  assert.equal(emptyPass.totalCandidate, 0);

  // Reference empty, candidate non-empty -> passRate 0, index 0 extra
  const refEmpty = compareP0Traces([], [{ event: 'a' }, { event: 'b' }]);
  assert.equal(refEmpty.pass, false);
  assert.equal(refEmpty.passRate, 0);
  assert.equal(refEmpty.totalReference, 0);
  assert.equal(refEmpty.mismatches.length, 2);
  assert.deepEqual(refEmpty.mismatches.map((m) => m.index), [0, 1]);
  assert.ok(refEmpty.mismatches.every((m) => m.expected === null && m.actual !== null));
  assert.match(refEmpty.mismatches[0].reason, /extra-candidate-event/);

  // Reference non-empty, candidate empty -> index 0..N-1 missing with exact index & undefined actual
  const candEmpty = compareP0Traces([{ event: 'a' }, { event: 'b' }, { event: 'c' }], []);
  assert.equal(candEmpty.pass, false);
  assert.equal(candEmpty.passRate, 0);
  assert.equal(candEmpty.totalReference, 3);
  assert.equal(candEmpty.mismatches.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(candEmpty.mismatches[i].index, i);
    assert.equal(candEmpty.mismatches[i].actual, undefined);
    assert.match(candEmpty.mismatches[i].reason, new RegExp(`at index ${i}`));
  }

  // Middle mismatch in 5-element sequence: indices 0,1 match, 2 mismatches, 3,4 match -> exact index 2 only.
  const base = [0, 1, 2, 3, 4].map((n) => ({ event: 'set', value: n }));
  const altered = base.map((e, i) => (i === 2 ? { event: 'set', value: 999 } : e));
  const mid = compareP0Traces(base, altered);
  assert.equal(mid.pass, false);
  assert.equal(mid.matchedCount, 4);
  assert.equal(mid.totalReference, 5);
  assert.equal(mid.passRate, 0.8);
  assert.equal(mid.mismatches.length, 1);
  assert.equal(mid.mismatches[0].index, 2);
  assert.deepEqual(mid.mismatches[0].expected, { event: 'set', value: 2 });
  assert.deepEqual(mid.mismatches[0].actual, { event: 'set', value: 999 });
  assert.match(mid.mismatches[0].reason, /expected 2, got 999/);
  assert.match(mid.mismatches[0].reason, /value/);

  // Missing field vs extra field reasons are exact
  const missingField = compareP0Traces([{ event: 'attr', attrName: 'id', value: 'x' }], [{ event: 'attr', value: 'x' }]);
  assert.equal(missingField.mismatches[0].index, 0);
  assert.match(missingField.mismatches[0].reason, /missing-field 'attrName'/);

  const extraField = compareP0Traces([{ event: 'attr', value: 'x' }], [{ event: 'attr', value: 'x', extra: true }]);
  assert.match(extraField.mismatches[0].reason, /unexpected-field 'extra'/);

  // Array length mismatch reason
  const arrLen = compareP0Traces([{ event: 'k', list: [1, 2, 3] }], [{ event: 'k', list: [1, 2] }]);
  assert.match(arrLen.mismatches[0].reason, /array-length-mismatch/);

  // Non-strict unordered multiset: duplicate counts matter
  const dupRef = [{ event: 'click', id: 'x' }, { event: 'click', id: 'x' }];
  const dupCand = [{ event: 'click', id: 'x' }, { event: 'click', id: 'y' }];
  const dupCmp = compareP0Traces(dupRef, dupCand, { strictOrder: false });
  assert.equal(dupCmp.pass, false);
  assert.equal(dupCmp.matchedCount, 1);

  // normalizeP0Events does not mutate inputs
  const inputEvent = { type: 'click', textContent: 'Hi', timestamp: 123 };
  const snapshotBefore = JSON.parse(JSON.stringify(inputEvent));
  const norm = normalizeP0Events([inputEvent], { ignoreTimestampFields: true });
  assert.deepEqual(inputEvent, snapshotBefore);
  assert.equal(norm[0].event, 'click');
  assert.equal(norm[0].text, 'Hi');
  assert.equal(norm[0].timestamp, undefined);

  // snapshotP0Tree + collectVisibleTexts ignore hidden subtrees for visible texts
  const tree = parseFragmentHtml('<div><span>Visible</span><span style="display:none">Hidden</span></div>').children[0];
  const texts = collectVisibleTexts(tree);
  assert.ok(texts.includes('Visible'));
  assert.ok(!texts.includes('Hidden'));
  assert.equal(snapshotP0Tree(tree).tag, 'div');
});

test('layoutBridge L2 integration: real-style bridge mount/applyDelta/markStyleChange path invoked for tier-2 results', () => {
  const calls = [];
  const fakeLayoutBridge = {
    attach(instanceOrHandle, templateRef, options) {
      calls.push({ op: 'attach', options });
      return { instanceId: options.instanceId };
    },
    markStyleChange(instanceId, change) {
      calls.push({ op: 'markStyleChange', instanceId, change });
      return { status: 0 };
    },
    flush(reason) {
      calls.push({ op: 'flush', reason });
      return { kernelDeltaCalls: 1 };
    },
    detach(instanceId) {
      calls.push({ op: 'detach', instanceId });
    },
  };

  const runtime = createRuntime({ templates: [simpleTemplate()], advanceProvider: (t) => String(t).length * 10 });
  const nativeWrites = [];
  const manager = createOptInManager({
    runtime,
    layoutBridge: fakeLayoutBridge,
    adapter: {
      writeNative: (host, write) => nativeWrites.push(write),
      onIrSlotUpdate: (host, payload) => {
        // L2 applied through layoutBridge — mirror the DOM text content via adapter projection
        applyNativeWriteToDom(host, { kind: 'text', text: String(payload.value) });
      },
    },
  });
  manager.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'lbComp',
    host: createElement('div', { id: 'lbComp' }),
    config: { enabled: true, enabledGames: ['clash-royale'], components: { lbComp: { templateId: 'edge.item', mode: 'ir', slots: [{ name: 'loose', type: 'text' }, { name: 'label', type: 'text' }] } } },
    templateDescriptor: simpleTemplate(),
    initialSlotValues: { label: 'abcd' },
  });
  const out = manager.applyDomWrite('lbComp', { kind: 'text', slotName: 'loose', text: 'L2 text through bridge' });
  assert.equal(out.tier, 2);
  assert.equal(out.l2Reason, 'l2-applied');
  assert.ok(calls.some((c) => c.op === 'attach'), 'bridge.attach called on first L2');
  assert.ok(calls.some((c) => c.op === 'markStyleChange'), 'bridge.markStyleChange called');
  assert.ok(calls.some((c) => c.op === 'flush'), 'bridge.flush called');
  assert.equal(nativeWrites.length, 0);

  manager.setComponentVisible('lbComp', false);
  assert.ok(calls.some((c) => c.op === 'detach'), 'offscreen detaches layoutBridge instance');
});

test('adapter writeFallback alias works and fallbackEnabled:false keeps native L3 writes flowing without pinning', () => {
  // Verify writeFallback alias works when writeNative is not provided.
  const seen = [];
  const adapter = {
    writeFallback: (host, patch) => seen.push(patch),
  };
  const runtime = createRuntime({ templates: [simpleTemplate()], advanceProvider: () => 10 });
  const mgr = createOptInManager({ runtime, adapter });
  mgr.registerComponent({
    gameId: 'boxhead',
    componentKey: 'aliasComp',
    host: { id: 'h1' },
    config: { enabled: false, components: {} },
    templateDescriptor: simpleTemplate(),
  });
  mgr.applyDomWrite('aliasComp', { kind: 'text', text: 'via fallback alias' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].text, 'via fallback alias');

  // fallbackEnabled:false disables pin on repeated L3 while continuing native writes every time.
  const noPinWrites = [];
  const mgrNoPin = createOptInManager({
    runtime,
    config: { enabled: true },
    clock: () => 50,
    adapter: { writeNative: (host, write) => noPinWrites.push(write.text) },
    irApplyFn: () => ({ tier: 3, reasonCode: 11 }),
  });
  mgrNoPin.registerComponent({
    gameId: 'boxhead',
    componentKey: 'noPin',
    host: {},
    config: { mode: 'ir', fallbackEnabled: false, slots: [{ name: 'label', type: 'text' }] },
    templateDescriptor: simpleTemplate(),
    initialSlotValues: { label: 'abcd' },
  });
  for (let i = 0; i < 12; i += 1) {
    const out = mgrNoPin.applyDomWrite('noPin', { kind: 'text', slotName: 'label', text: `n${i}` });
    assert.equal(out.pinnedL3, false);
  }
  assert.equal(noPinWrites.length, 12, 'all 12 writes still reached native even without pinning');
});

test('recorder helper APIs record mount/unmount/visibility transitions deterministically without timing noise', () => {
  const r1 = createP0Recorder({ ignoreTimestampFields: true });
  r1.recordMount('m1', { mode: 'ir', timestamp: 1 });
  r1.recordVisibility('m1', false, { reason: 'scroll-out' });
  r1.recordVisibility('m1', true);
  r1.recordUnmount('m1', { timestamp: 99 });
  assert.deepEqual(r1.componentStates(), { m1: { mounted: false, visible: false, mode: 'off' } });

  const r2 = createP0Recorder({ ignoreTimestampFields: true });
  r2.recordMount('m1', { mode: 'ir' });
  r2.recordVisibility('m1', false, { reason: 'scroll-out' });
  r2.recordVisibility('m1', true);
  r2.recordUnmount('m1');
  assert.equal(compareP0Traces(r1.events, r2.events).pass, true);
});
