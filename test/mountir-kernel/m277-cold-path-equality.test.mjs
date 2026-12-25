// M277: JS cold-path optimizations must keep output/boxes/counters byte-identical
// to the pre-optimization path and must not regress the removed allocation work.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  buildLayoutModel,
  makeTextBundleForNode,
  modelToMountDescriptor,
  normalizeKernelStyle,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import {
  expandComponentsToLayoutTree,
  isModelNodeStyleL1Eligible,
  parseFixedPxWidth,
} from '../../prototypes/mountir/own-kernel-session.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

test('M277: parseFixedPxWidth matches the old regex semantics on edge inputs', () => {
  const cases = [
    [120, 120],
    [0, null],
    [-3, null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [undefined, null],
    [null, null],
    ['120px', 120],
    ['12.5px', 12.5],
    [' 120px ', 120],
    ['0px', null],
    ['0.0px', null],
    ['.5px', null],
    ['5.px', null],
    ['5.5.5px', null],
    ['5..5px', null],
    ['5px', 5],
    ['12pxpx', null],
    ['auto', null],
    ['50%', null],
    ['', null],
    ['1e3px', null],
    ['+12px', null],
    ['-12px', null],
    ['007px', 7],
    ['12.px', null],
    ['12.0px', 12],
  ];
  for (const [input, expected] of cases) {
    assert.equal(parseFixedPxWidth(input), expected, `parseFixedPxWidth(${JSON.stringify(input)})`);
  }
});

test('M277: isModelNodeStyleL1Eligible whiteSpace check is case-insensitive and length-exact', () => {
  const meta = { isText: true, isolationEnabled: true };
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'nowrap' }, meta), true);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'NoWrAp' }, meta), true);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'NOWRAP' }, meta), true);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'nowrap ' }, meta), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'pre' }, meta), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: 'auto', whiteSpace: 'nowrap' }, meta), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px' }, meta), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'nowrap' }, { isText: true, isolationEnabled: false }), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'nowrap' }, { isText: false }), false);
  assert.equal(isModelNodeStyleL1Eligible({ width: '10px', whiteSpace: 'nowrap' }, meta, false), false);
});

test('M277: normalizeKernelStyle kebab/rem handling matches the old transform', () => {
  assert.deepEqual(
    normalizeKernelStyle({ 'padding-top': '1rem', 'font-size': '16px', 'line-height': 'normal', 'border-width': '2px' }),
    { paddingTop: '16px', fontSize: '16px', lineHeight: 'normal', borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px', borderLeftWidth: '2px' },
  );
  assert.deepEqual(
    normalizeKernelStyle({ margin: '1px 2rem', gap: '4px' }),
    { marginTop: '1px', marginRight: '2rem', marginBottom: '1px', marginLeft: '2rem', rowGap: '4px', columnGap: '4px' },
  );
  // rem on a numeric formatted value still expands through formatKernelStyleValue path.
  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }), { width: '32px' });
  assert.deepEqual(normalizeKernelStyle({ width: 'auto' }), { width: 'auto' });
  assert.deepEqual(normalizeKernelStyle({ '--custom': '1rem', color: 'red' }), {});
});

test('M277: makeTextBundleForNode skips empty text and preserves advances bundles', () => {
  const provider = {
    textBundle(text, opts) {
      throw new Error(`textBundle must not be called for empty text (got ${JSON.stringify(text)})`);
    },
  };
  assert.equal(makeTextBundleForNode({ text: '' }, { fontSize: '16px' }, provider), undefined);
  assert.equal(makeTextBundleForNode({}, { fontSize: '16px' }, provider), undefined);
  assert.equal(makeTextBundleForNode({ text: null, advances: [1] }, { fontSize: '16px' }, provider), undefined);

  const withAdv = makeTextBundleForNode(
    { text: 'AB', advances: [10, 5] },
    { fontSize: '20px', lineHeight: '24px' },
    provider,
  );
  assert.ok(withAdv && withAdv.text === 'AB', 'advances bundle built without provider');
  assert.deepEqual(withAdv.inline[0].advances, [10, 5]);

  // advances without .length (Set / generator) must match the old Array.from
  // iterable semantics; the indexed fast path must not turn them into [NaN].
  const fromStyle = { fontSize: '20px', lineHeight: '24px' };
  const fromSet = makeTextBundleForNode({ text: 'AB', advances: new Set([10, '5']) }, fromStyle, provider);
  assert.deepEqual(fromSet.inline[0].advances, [10, 5], 'Set advances copied via iterable path');
  function* advanceGen() { yield 10; yield '5'; }
  const fromGen = makeTextBundleForNode({ text: 'AB', advances: advanceGen() }, fromStyle, provider);
  assert.deepEqual(fromGen.inline[0].advances, [10, 5], 'generator advances copied via iterable path');
  const fromTyped = makeTextBundleForNode({ text: 'AB', advances: new Float32Array([10, 5]) }, fromStyle, provider);
  assert.deepEqual(fromTyped.inline[0].advances, [10, 5], 'TypedArray advances match Array output');

  const fake = { text: 'X' };
  assert.equal(makeTextBundleForNode({ textBundle: fake }, {}, null), fake);
});

test('M277: buildLayoutModel does not shape empty-text nodes but shapes real text', () => {
  let calls = 0;
  const provider = {
    textBundle(text, opts) {
      calls += 1;
      return { text, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 1 };
    },
  };
  const model = buildLayoutModel([
    { key: 'root', tag: 'div', style: { width: '100px' } },
    { key: 'emptyText', parentKey: 'root', tag: 'span', style: { fontSize: '16px' } },
    { key: 'realText', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: 'hi' },
  ], { textProvider: provider });
  assert.equal(model.byKey.get('emptyText').textBundle, undefined, 'empty text keeps no bundle');
  assert.equal(model.byKey.get('realText').textBundle.text, 'hi', 'real text shaped once');
  assert.equal(calls, 1, 'provider.textBundle called exactly once (only for real text)');
});

test('M277: modelToMountDescriptor preserves sibling order and text routing', () => {
  const provider = {
    textBundle(text) {
      return { text, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 1 };
    },
  };
  const model = buildLayoutModel([
    { key: 'root', tag: 'div', style: { width: '100px' } },
    { key: 'a', parentKey: 'root', tag: 'div', style: {}, order: 5 },
    { key: 'b', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: 'hello' },
    { key: 'c', parentKey: 'root', tag: 'div', style: {}, order: 1 },
  ], { textProvider: provider });
  const desc = modelToMountDescriptor(model, provider);
  const byKey = new Map(desc.nodes.map((n) => [n.key, n]));
  assert.equal(byKey.get('a').order, 0, 'first sibling order by children array');
  assert.equal(byKey.get('b').order, 1);
  assert.equal(byKey.get('c').order, 2);
  assert.equal(byKey.get('b').textBundle.text, 'hello');
  assert.equal(byKey.get('a').textBundle, undefined);
});

test('M277: expandComponentsToLayoutTree keeps first-text-slot and L1 flags', () => {
  const bundle = normalizeBundle(createFullSceneBundle());
  const items = [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })];
  const expanded = expandComponentsToLayoutTree(items, bundle.templates, { viewport: { width: 390, height: 844, dpr: 1 } });
  assert.ok(expanded.nodes.length > 40, `expanded nodes=${expanded.nodes.length}`);
  let textMetas = 0;
  for (const meta of expanded.nodeMeta.values()) {
    if (!meta.isText) continue;
    textMetas += 1;
    const node = expanded.nodes.find((n) => n.key === meta.nodeKey);
    assert.ok(node, `node ${meta.nodeKey} present`);
    if (meta.slotName) {
      assert.ok(meta.fixedWidthPx === null || meta.fixedWidthPx > 0, `fixedWidthPx sane for ${meta.nodeKey}`);
    }
  }
  assert.ok(textMetas > 0, 'text nodes present');
});

test('M277: expand picks first text slot and flags L1 only for fixed-width nowrap text', () => {
  // Two text slots on one node: meta.slotName must be the FIRST text slot.
  // Taking the last would change which value is written/measured, so this
  // assertion has teeth against a last-slot scan.
  const twoSlots = {
    nodes: [{
      id: 'label', kind: 'text', box: [0, 0, 120, 20], fontSize: 16, text: 'init',
      slots: [
        { name: 'beforeText', type: 'image' },
        { name: 'firstText', type: 'text', initialValue: 'first' },
        { name: 'secondText', type: 'text', initialValue: 'second' },
      ],
    }],
  };
  const expanded = expandComponentsToLayoutTree(
    [{ key: 'cmp', template: 'twoSlots', x: 0, y: 0 }],
    { twoSlots },
    { viewport: { width: 390, height: 844, dpr: 1 } },
  );
  const labelKey = 'cmp::label';
  const labelMeta = expanded.nodeMeta.get(labelKey);
  assert.ok(labelMeta, 'label meta present');
  assert.equal(labelMeta.slotName, 'firstText', 'slotName is the first text slot, not the last');
  const labelNode = expanded.nodes.find((n) => n.key === labelKey);
  assert.equal(labelNode.text, 'first', 'expanded text comes from the first text slot');
  // Default isolation turns the fixed box width + nowrap into an L1 node.
  assert.equal(labelNode.style.width, '120px');
  assert.equal(labelNode.style.whiteSpace, 'nowrap');
  assert.equal(labelMeta.fixedWidthPx, 120);
  assert.equal(labelMeta.l1Eligible, true, 'fixed-width + nowrap + isolation => l1Eligible true');

  // width:auto must never be L1-eligible, even with an isolation default.
  const autoWidth = {
    nodes: [{
      id: 'auto', kind: 'text', box: [0, 0, 80, 20], fontSize: 16, text: 'auto',
      slots: [{ name: 'autoText', type: 'text', initialValue: 'auto' }],
    }],
  };
  const autoExpanded = expandComponentsToLayoutTree(
    [{ key: 'ac', template: 'autoWidth', x: 0, y: 0 }],
    { autoWidth },
    {
      viewport: { width: 390, height: 844, dpr: 1 },
      layoutOverrides: { 'ac::auto': { textWidthMode: 'auto', style: { width: 'auto' } } },
    },
  );
  const autoMeta = autoExpanded.nodeMeta.get('ac::auto');
  assert.ok(autoMeta, 'auto-width meta present');
  assert.equal(autoMeta.slotName, 'autoText');
  assert.equal(autoMeta.fixedWidthPx, null, 'width:auto parses to no fixed width');
  assert.equal(autoMeta.l1Eligible, false, 'width:auto is never l1Eligible');
});

async function makeHarness() {
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  return h;
}

function rectSnapshot(rects) {
  const out = [];
  if (rects instanceof Map) {
    for (const [k, v] of rects) out.push([k, v.rect]);
  }
  out.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return out;
}

test('M277: own-rust double mount keeps boxes/counters/drawItems identical and kernel clean', async () => {
  const h = await makeHarness();
  try {
    const bundle = createFullSceneBundle();
    const instances = [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })];

    const first = h.mountIR(bundle, instances);
    assert.equal(first.ok, true);
    const ctrl = h.ownKernelController;
    assert.ok(ctrl, 'own kernel controller present');
    const firstRects = rectSnapshot(ctrl.lastKernelResult.rects);
    const firstCounters = ctrl.bridge.snapshotCounters();
    const firstDrawItems = ctrl.lastMountSegments.poolStatDrawItemCount;
    const firstSeg = ctrl.lastMountSegments;

    const report = ctrl.computeKernelBoxReport();
    assert.equal(report.ok, true, `kernel vs clean-full ok (clean=${JSON.stringify(report.kernelVsCleanFull)} draw=${JSON.stringify(report.drawPlanVsKernel)})`);

    const second = h.mountIR(bundle, instances);
    assert.equal(second.ok, true);
    const secondRects = rectSnapshot(ctrl.lastKernelResult.rects);
    const secondCounters = ctrl.bridge.snapshotCounters();
    assert.deepEqual(secondRects, firstRects, 'rects byte-identical across double mount');
    assert.equal(ctrl.lastMountSegments.poolStatDrawItemCount, firstDrawItems, 'drawItemCount identical');
    assert.equal(secondCounters.mountTreeCalls, firstCounters.mountTreeCalls + 2, 'mountTreeCalls +1 mount +1 cleanFull oracle');
    assert.equal(secondCounters.auditStepFullCalls, firstCounters.auditStepFullCalls + 2);
    assert.ok(firstSeg && typeof firstSeg.totalMs === 'number' && firstSeg.totalMs >= 0, 'segments present');
    assert.ok(firstRects.length > 0, 'rects non-empty');

    // Pool bytes must match the kernel boxes on the second mount too.
    const report2 = ctrl.computeKernelBoxReport();
    assert.equal(report2.ok, true, 'second mount kernel clean-full still ok');
  } finally {
    try { h.ownKernelController?.dispose(); } catch {}
    try { h.dispose?.(); } catch {}
  }
});
