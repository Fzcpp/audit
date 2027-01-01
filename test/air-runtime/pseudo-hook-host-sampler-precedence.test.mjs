// M264: host-sampler pseudo visit row precedence.
//
// collectHostSampledVisits -> pseudoRowFor must mirror render-plan-core
// readPseudoRow: the caller descriptor hook row (getPseudoStyle/getPseudoBox
// v2 row carried as descriptor.styleRecordV2) wins over the assembly
// resolver's styleRecordV2Of(node, pseudo) row whenever host sampling /
// transitions are active; the resolver pseudo row is the fallback when the
// descriptor carries no hook row.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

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

const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);

function f32Of(word) {
  U32_SCRATCH[0] = word >>> 0;
  return F32_SCRATCH[0];
}

function withBackgroundColor(row, rgba) {
  const copy = new Uint32Array(row);
  const words = [
    STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R,
    STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G,
    STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B,
    STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A,
  ];
  for (let i = 0; i < 4; i += 1) {
    F32_SCRATCH[0] = rgba[i];
    copy[words[i]] = U32_SCRATCH[0];
  }
  return copy;
}

function rowBackgroundColor(row) {
  return [
    f32Of(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R]),
    f32Of(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G]),
    f32Of(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B]),
    f32Of(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A]),
  ];
}

function assertColorClose(actual, expected, message) {
  assert.ok(Array.isArray(actual) && actual.length >= 4, `${message}: color must be a 4-array`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= 1e-3,
      `${message}: channel ${i} expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

function makePseudoRig(hookRow) {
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
  root.childNodes.push(card);
  card.parentNode = root;

  const baseResolver = createKernelTestHarness([
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { width: '100px', height: '40px', 'background-color': 'rgb(200, 100, 50)' } },
    {
      selector: '.card::before',
      declarations: {
        content: '""',
        display: 'block',
        width: '99px',
        height: '99px',
        'background-color': 'rgb(0, 0, 255)',
      },
    },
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
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 300, height: 200 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  const drawn = [];
  const descriptor = {
    originNode: card,
    pseudo: '::before',
    style: null,
    layoutBox: { x: 12, y: 22, width: 40, height: 24 },
    content: '""',
    order: 0,
  };
  if (hookRow) descriptor.styleRecordV2 = hookRow;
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
    // Default-style transition registry: keeps the host sampler active so the
    // pseudo visit row is sampled through buildHostSampledAnimationForFrame.
    transitionRegistry: { advance: () => null },
    pseudoElements: [descriptor],
    viewport: VP,
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, root, card, baseResolver, drawn };
}

function pseudoBackgroundItem(drawn) {
  assert.equal(drawn.length, 1, 'one draw call');
  const items = drawn[0].input.items || [];
  return items.find((item) => item.kind === RENDER_KIND.BOX
    && item.role === 'background'
    && item.pseudo === '::before');
}

test('M264 hook pseudo styleRecordV2 row wins over resolver pseudo row while host sampling is active', () => {
  // Fixture baseline: the resolver pseudo row is blue (0, 0, 255).
  const probe = makePseudoRig(null);
  let hookRow = null;
  try {
    probe.baseResolver.resolveTree(probe.root, { viewport: VP });
    const resolverRow = probe.baseResolver.getStyleRecordV2(probe.card, '::before');
    assert.ok(resolverRow instanceof Uint32Array && resolverRow.length === 128, 'resolver pseudo row exists');
    assertColorClose(rowBackgroundColor(resolverRow), [0, 0, 1, 1], 'resolver pseudo row is blue');
    hookRow = withBackgroundColor(resolverRow, [1, 0, 0, 1]);
  } finally {
    probe.baseResolver.dispose();
  }

  const rig = makePseudoRig(hookRow);
  try {
    const frame = rig.runtime.renderFrame(1000);
    assert.equal(frame.rendered, true, frame.error ? String(frame.error) : 'pseudo frame rendered');
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 1, 'host-sampled kernel plan built');
    const before = pseudoBackgroundItem(rig.drawn);
    assert.ok(before, '::before pseudo background painted');
    assertColorClose(before.color, [1, 0, 0, 1], 'hook descriptor row (red) wins over resolver row (blue)');
  } finally {
    rig.runtime.stop();
    rig.baseResolver.dispose();
  }
});

test('M264 resolver pseudo row is still sampled when the descriptor carries no hook row', () => {
  const rig = makePseudoRig(null);
  try {
    const frame = rig.runtime.renderFrame(1000);
    assert.equal(frame.rendered, true, frame.error ? String(frame.error) : 'pseudo frame rendered');
    const before = pseudoBackgroundItem(rig.drawn);
    assert.ok(before, '::before pseudo background painted');
    assertColorClose(before.color, [0, 0, 1, 1], 'resolver pseudo row (blue) is the fallback');
  } finally {
    rig.runtime.stop();
    rig.baseResolver.dispose();
  }
});
