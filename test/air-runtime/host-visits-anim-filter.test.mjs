// HSCV (M803): collectHostSampledVisits fast display screen + pseudo scan.
//
// The per-node normalizeStyle(style, ...) probe is replaced by a direct v2-row /
// plain-style display screen that still falls back to normalizeStyle when the
// row carries a `none` hint, so display:none subtree pruning is unchanged.
// Animated elements keep their sampled overrides, the display:none subtree is
// skipped (no visits, no paint), and static siblings stay untouched.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(createValueCoreAdapter(V5_BINDING));
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const KEYFRAMES = Object.freeze({
  spin: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
  ]),
});

test('HSCV: animated element sampled, display:none subtree pruned, static sibling unaffected', () => {
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  const hidden = el('div', 'hidden');
  const inner = el('div', 'card');
  const stat = el('div', 'plain');
  for (const [parent, child] of [[root, card], [root, hidden], [hidden, inner], [root, stat]]) {
    parent.childNodes.push(child);
    child.parentNode = parent;
  }
  const rules = [
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(200, 100, 50)',
        width: '100px',
        height: '40px',
        animation: 'spin 1s linear infinite',
      },
    },
    { selector: '.hidden', declarations: { display: 'none', width: '100px', height: '40px' } },
    { selector: '.plain', declarations: { 'background-color': 'rgb(10, 200, 30)', width: '60px', height: '20px' } },
  ];
  const baseResolver = createKernelTestHarness(rules);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
    [hidden, { x: 10, y: 80, width: 100, height: 40 }],
    [inner, { x: 12, y: 82, width: 50, height: 20 }],
    [stat, { x: 200, y: 20, width: 60, height: 20 }],
  ]);
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.stylesV2 ? lastResult.stylesV2.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(nodes, ctx) {
      lastResult = baseResolver.resolveDirty(nodes, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
  };
  const drawn = [];
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input, packed) {
        drawn.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount };
      },
    },
    renderPlanCore: V5_BINDING,
    keyframesOf: KEYFRAMES,
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  try {
    const frame = runtime.renderFrame(500);
    assert.equal(frame.rendered, true, frame.error ? String(frame.error) : 'animated frame renders');
    assert.equal(drawn.length, 1, 'one plan draw');
    const items = drawn[0].input.items || [];
    const summary = JSON.stringify(items.map((item) => ({ nodeId: item.nodeId, role: item.role, opacity: item.opacity })));
    const cardItem = items.find((item) => item.nodeId === card.nodeId);
    assert.ok(cardItem, `animated card item painted: ${summary}`);
    assert.ok(
      Math.abs(cardItem.opacity - 0.5) <= 0.05,
      `animated opacity sampled at clock midpoint, got ${cardItem.opacity}: ${summary}`,
    );
    const plainItem = items.find((item) => item.nodeId === stat.nodeId);
    assert.ok(plainItem, `static sibling painted: ${summary}`);
    assert.equal(plainItem.opacity, 1, `static sibling unaffected by animation: ${summary}`);
    assert.equal(items.some((item) => item.nodeId === inner.nodeId), false, `child inside display:none subtree excluded: ${summary}`);
    assert.equal(items.some((item) => item.nodeId === hidden.nodeId), false, `display:none wrapper excluded: ${summary}`);
  } finally {
    runtime.stop();
    baseResolver.dispose();
  }
});
