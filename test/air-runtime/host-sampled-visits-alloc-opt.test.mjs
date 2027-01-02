// M926: collectHostSampledVisits per-frame allocation cuts keep visit parity.
//
// Pins that the pseudo descriptor grouping cache (reused container across
// frames) and the in-place origin filter for per-node pseudo resolvers produce
// the exact same sampled visits / drawn plan over 10 animated frames as a
// fresh descriptor array per frame and as a per-node resolver.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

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
const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });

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

const RULES = [
  { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
  {
    selector: '.card',
    declarations: {
      width: '100px',
      height: '40px',
      'background-color': 'rgb(200, 100, 50)',
      animation: 'spin 1s linear infinite',
    },
  },
  {
    selector: '.card::before',
    declarations: {
      content: '""',
      display: 'block',
      width: '20px',
      height: '20px',
      'background-color': 'rgb(0, 0, 255)',
    },
  },
  {
    selector: '.card::after',
    declarations: {
      content: '""',
      display: 'block',
      width: '10px',
      height: '10px',
      'background-color': 'rgb(0, 255, 0)',
    },
  },
  { selector: '.plain', declarations: { width: '30px', height: '15px', 'background-color': 'rgb(9, 9, 9)' } },
  {
    selector: '.root::before',
    declarations: {
      content: '""',
      display: 'block',
      width: '20px',
      height: '20px',
      'background-color': 'rgb(1, 2, 3)',
    },
  },
  {
    selector: '.root::after',
    declarations: {
      content: '""',
      display: 'block',
      width: '10px',
      height: '10px',
      'background-color': 'rgb(4, 5, 6)',
    },
  },
  {
    selector: '.plain::before',
    declarations: {
      content: '""',
      display: 'block',
      width: '20px',
      height: '20px',
      'background-color': 'rgb(7, 8, 9)',
    },
  },
  {
    selector: '.plain::after',
    declarations: {
      content: '""',
      display: 'block',
      width: '10px',
      height: '10px',
      'background-color': 'rgb(10, 11, 12)',
    },
  },
];

function itemSnapshot(drawn) {
  const input = drawn[drawn.length - 1].input;
  return (input.items || []).map((item) => ({
    nodeId: item.nodeId,
    kind: item.kind,
    role: item.role,
    pseudo: item.pseudo ?? null,
    opacity: item.opacity,
    color: item.color ?? null,
  }));
}

function runRig(buildPseudo, expectPseudo = true, pseudoGetter = null) {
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
  const plain = el('div', 'plain');
  root.childNodes.push(card, plain);
  card.parentNode = root;
  plain.parentNode = root;
  const nodes = { root, card, plain };
  const pseudoElements = buildPseudo ? buildPseudo(nodes) : undefined;
  const pseudoDeps = pseudoGetter !== null
    ? { get pseudoElements() { return pseudoGetter(nodes); } }
    : { pseudoElements };
  const baseResolver = createKernelTestHarness(RULES);
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.stylesV2 ? lastResult.stylesV2.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(nodesList, ctx) {
      lastResult = baseResolver.resolveDirty(nodesList, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
  };
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
    [plain, { x: 150, y: 20, width: 30, height: 15 }],
  ]);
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
    ...pseudoDeps,
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  const frames = [];
  try {
    for (let f = 0; f < 10; f += 1) {
      const frame = runtime.renderFrame(100 * f + 100);
      assert.equal(frame.rendered, true, frame.error ? String(frame.error) : `frame ${f} rendered`);
      assert.equal(drawn.length, f + 1, `frame ${f} drew once`);
      const snap = itemSnapshot(drawn);
      const before = snap.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && item.pseudo === '::before');
      const after = snap.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && item.pseudo === '::after');
      if (expectPseudo) {
        assert.ok(before, `frame ${f} ::before pseudo painted`);
        assert.ok(after, `frame ${f} ::after pseudo painted`);
      } else {
        assert.equal(snap.some((item) => item.pseudo === '::before' || item.pseudo === '::after'), false,
          `frame ${f} yields no pseudo items`);
      }
      frames.push(snap);
    }
  } finally {
    runtime.stop();
    baseResolver.dispose();
  }
  return { frames, pseudoElements };
}

test('M926 reused pseudo descriptor array matches fresh array per frame over 10 animated frames', () => {
  const reused = runRig((nodes) => [
    { originNode: nodes.card, pseudo: '::before', style: null },
    { originNode: nodes.card, pseudo: '::after', style: null },
  ]);
  const fresh = runRig(null, true, (nodes) => [
    { originNode: nodes.card, pseudo: '::before', style: null },
    { originNode: nodes.card, pseudo: '::after', style: null },
  ]);
  assert.equal(reused.frames.length, 10);
  assert.deepEqual(reused.frames, fresh.frames, '10-frame drawn plan snapshot sequence identical');
});

test('M926 reused descriptor container is not mutated by visit collection', () => {
  const descriptors = [];
  const rig = runRig((nodes) => {
    descriptors.push(
      { originNode: nodes.card, pseudo: '::before', style: null },
      { originNode: nodes.card, pseudo: '::after', style: null },
    );
    return descriptors;
  });
  assert.equal(descriptors.length, 2, 'descriptor list length unchanged');
  assert.equal(descriptors[0].pseudo, '::before');
  assert.equal(descriptors[1].pseudo, '::after');
  assert.equal(rig.frames.length, 10);
});

test('M926 per-node resolver compacts own-origin entries in place with identical visits', () => {
  const resolverCalls = [];
  const fromResolver = runRig((nodes) => (node) => {
    resolverCalls.push(node.nodeId);
    if (node === nodes.root) {
      // Mixed-origin batch: entries whose origin is a foreign numeric id must
      // be filtered out of the visit list; own entries keep raw order.
      return [
        { originNode: 999, pseudo: '::before', style: null },
        { originNode: node, pseudo: '::after', style: null },
        { originNode: 777, pseudo: '::after', style: null },
        { originNode: node, pseudo: '::before', style: null },
      ];
    }
    if (node === nodes.card) {
      return [
        { originNode: 999, pseudo: '::after', style: null },
        { originNode: node, pseudo: '::before', style: null },
        { originNode: node, pseudo: '::after', style: null },
      ];
    }
    if (node === nodes.plain) {
      return [
        { originNode: node, pseudo: '::before', style: null },
        { originNode: 777, pseudo: '::before', style: null },
        { originNode: node, pseudo: '::after', style: null },
      ];
    }
    return null;
  });
  const fromArray = runRig((nodes) => [
    { originNode: nodes.root, pseudo: '::before', style: null },
    { originNode: nodes.root, pseudo: '::after', style: null },
    { originNode: nodes.card, pseudo: '::before', style: null },
    { originNode: nodes.card, pseudo: '::after', style: null },
    { originNode: nodes.plain, pseudo: '::before', style: null },
    { originNode: nodes.plain, pseudo: '::after', style: null },
    { originNode: 999, pseudo: '::before', style: null },
  ]);
  assert.equal(resolverCalls.length > 0, true, 'resolver is invoked for nodes');
  assert.deepEqual(fromResolver.frames, fromArray.frames, 'resolver-compacted visits match descriptor grouping');
});

test('M926 null/undefined/non-object pseudo input does not break visit collection', () => {
  for (const pseudoElements of [undefined, null, 42, true, 'not-a-list']) {
    const rig = runRig(() => pseudoElements, false);
    assert.equal(rig.frames.length, 10, `pseudoElements=${String(pseudoElements)} renders 10 frames`);
  }
});
