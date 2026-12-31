import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();
const VP = { width: 1000, height: 900, dpr: 1 };
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};
const EMPTY_RULES_BYTES = bakeCssTextsToPrecompiledTable([]).bytes;

function near(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
}

function buildAssembly(html, options = {}) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: VP });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    viewport: VP,
    rasterizeMissingGlyphs: false,
    precompiledRules: EMPTY_RULES_BYTES,
    unifiedCore: UNIFIED_CORE_V5,
    renderPlanMode: 'kernel',
    ...options,
  });
  return { gl, platform, handle };
}

test('m947 assembly layoutTree passes resolver side tables end-to-end (direct and runtime frame paths)', () => {
  const { handle } = buildAssembly(
    '<div id="box" style="position:absolute;left:50%;top:10px;width:200px;height:80px;background-color:#ff0000;transform:translateX(-50%)"></div>',
  );
  try {
    const el = handle.doc.getElementById('box');
    const sr = handle.styleResolver;
    // Direct handle.layoutEngine.layoutTree without explicit sideTables in call ctx.
    const direct = handle.layoutEngine.layoutTree(handle.root, {
      viewport: VP,
      getStyleRecord: (n) => sr.resolveNode(n, { viewport: VP }),
    });
    const dbox = direct.nodes.get(el);
    near(dbox.x, 400);
    assert.deepEqual(dbox.resolvedTransform, [1, 0, 0, 1, -100, 0]);

    const plans = [];
    const origDraw = handle.renderer.drawPlan.bind(handle.renderer);
    handle.renderer.drawPlan = (input, packed, ctx) => {
      plans.push(input);
      return origDraw(input, packed, ctx);
    };
    const r = handle.renderFrame();
    assert.equal(r.rendered, true);
    const rbox = handle.runtime.getLayoutBox(el);
    near(rbox.x, 400);
    near(rbox.x + rbox.w / 2, 500, 1e-9);
    assert.deepEqual(rbox.resolvedTransform, [1, 0, 0, 1, -100, 0]);
    assert.ok(plans.length > 0);
    const item = plans[plans.length - 1].items.find((it) => it.role === 'background');
    assert.ok(item, 'background paint item emitted');
    near(item.matrix[4], -100, 1e-9);
    assert.notEqual(item.matrix[4], 0);
    assert.notEqual(item.matrix[4], -500);
    near(item.rect[0] + item.matrix[4], 400, 1e-9);

    const cs = createComputedStyleService({
      doc: handle.doc,
      getViewport: () => VP,
      resolver: sr,
      layoutOf: (n) => handle.runtime.getLayoutBox(n) || handle.runtime.layoutBoxes().get(n),
    });
    assert.equal(cs.getComputedStyle(el).transform, 'matrix(1, 0, 0, 1, -100, 0)');
  } finally {
    handle.dispose();
  }
  assert.equal(handle.doc._transformSideTables, undefined, 'dispose restores document side-table slot');
});

test('m947 assembly explicit caller per-call v2 side tables and user layoutOptions hooks are respected', () => {
  const { handle } = buildAssembly(
    '<div id="box" style="position:absolute;left:50%;top:0;width:200px;height:80px;transform:translateX(-50%)"></div>',
  );
  try {
    const el = handle.doc.getElementById('box');
    const sr = handle.styleResolver;
    sr.resolveTree(handle.root, { viewport: VP });
    const baseTables = sr.getStyleRecordV2SideTables();
    assert.ok(baseTables && Array.isArray(baseTables.transforms) && baseTables.transforms.length === 1,
      'kernel resolver publishes the transforms v2 side table');
    const customRow = { ...baseTables.transforms[0], translatePercentX: -10, translatePercentY: 0 };
    const out = handle.layoutEngine.layoutTree(handle.root, {
      viewport: VP,
      getStyleRecord: (n) => sr.resolveNode(n, { viewport: VP }),
      getStyleRecordV2SideTables: () => ({ ...baseTables, transforms: [customRow] }),
    });
    // Per-call custom v2 transforms table overrides the resolver row: tx = -20 (200 * -10%).
    const box = out.nodes.get(el);
    assert.ok(box.resolvedTransform, 'per-call custom v2 side table produced resolvedTransform');
    near(box.resolvedTransform[4], -20);

    // Without a per-call v2 side-table override the assembly-wired resolver
    // tables drive layout: tx = -100 (200 * -50%).
    const inherited = handle.layoutEngine.layoutTree(handle.root, {
      viewport: VP,
      getStyleRecord: (n) => sr.resolveNode(n, { viewport: VP }),
    });
    const ibox = inherited.nodes.get(el);
    assert.ok(ibox.resolvedTransform, 'resolver transforms table inherited');
    near(ibox.resolvedTransform[4], -100);
  } finally {
    handle.dispose();
  }
});

test('m947 non-pure-translation percent transform publishes resolvedTransform and paint matrix keeps % terms', () => {
  const { handle } = buildAssembly(
    '<div id="box" style="position:absolute;left:50%;top:0;width:200px;height:80px;background-color:#00ff00;transform:rotate(10deg) translateX(50%)"></div>',
  );
  try {
    const el = handle.doc.getElementById('box');
    handle.renderFrame();
    const box = handle.runtime.getLayoutBox(el);
    near(box.x, 500);
    assert.ok(Array.isArray(box.resolvedTransform));
    // Kernel transform rows travel through f32 matrix words, so the expected
    // rotate(10deg) translateX(50%) terms are the f32-rounded values.
    near(box.resolvedTransform[4], Math.fround(98.4807753012208), 1e-6);
    near(box.resolvedTransform[5], Math.fround(17.364817766693033), 1e-6);
  } finally {
    handle.dispose();
  }
});
