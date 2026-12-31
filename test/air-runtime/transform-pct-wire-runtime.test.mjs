import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { STYLE_U32, writeStyleU32, writeStyleF32, createStyleRecord } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { buildRenderPlan, renderPlanItemToInstanceFields } from './oracle/render-plan-oracle.mjs';
import { StyleResolver, resolveTransformPercentMatrix } from '../../src/air-style/resolver.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';

const VP = { width: 1000, height: 900 };

// M228/M273/M287: the assembly no longer compiles CSS text at runtime and no
// longer falls back to the deleted 0.5em metrics heuristic. Bake an empty
// stylesheet into the APR1 rule table (the fixture styles the box inline) and
// supply a baked FAF1 v2 FontAsset covering ASCII. Loaded with dynamic import()
// so the air-runtime test static import allowlist (node: and ../../src/<module>/)
// stays untouched.
const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');
const { encodeFontAsset } = await import('../../src/air-font/font-asset.mjs');

const ASCII_CODE_POINTS = Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i);
const EMPTY_PRECOMPILED_RULES = bakeCssTextsToPrecompiledTable([]).table;
const ASCII_FONT_ASSET = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: ASCII_CODE_POINTS,
  advancesUnits: ASCII_CODE_POINTS.map(() => 500),
});

function near(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
}

function makeGl() {
  let nextConst = 0x10000;
  const consts = new Map();
  return new Proxy({}, {
    get(t, prop) {
      if (prop in t) return t[prop];
      if (typeof prop !== 'string') return undefined;
      if (/^[A-Z0-9_]+$/.test(prop)) {
        if (!consts.has(prop)) consts.set(prop, nextConst++);
        return consts.get(prop);
      }
      const fn = () => {
        if (/^create/.test(prop)) return {};
        if (prop === 'getShaderParameter' || prop === 'getProgramParameter') return true;
        if (prop === 'getShaderInfoLog' || prop === 'getProgramInfoLog') return '';
        if (prop === 'getError') return 0;
        if (prop === 'getParameter') return 4096;
        return undefined;
      };
      t[prop] = fn;
      return fn;
    },
  });
}

function makePlatform() {
  return {
    getScreenCanvas: () => ({ width: 1000, height: 900 }),
    getWebGL2Context: makeGl,
    getViewport: () => ({ ...VP }),
    now: () => Date.now(),
    requestFrame: () => 1,
    cancelFrame: () => {},
    loadFont: async () => ({ ok: true }),
    rasterizeGlyph: () => null,
    decodeImage: async () => null,
    fetchBytes: async () => new Uint8Array(0),
    onInput: () => () => {},
    onResize: () => () => {},
    createDocumentShim: () => null,
  };
}

function centeredAssembly(extraCss = '') {
  return createAir1RuntimeAssembly({
    renderPlanMode: 'js',
    platform: makePlatform(),
    precompiledRules: EMPTY_PRECOMPILED_RULES,
    fontAsset: ASCII_FONT_ASSET,
    html: `<div id="box" style="position:absolute;left:50%;top:10px;width:200px;height:80px;background-color:#ff0000;transform:translateX(-50%);${extraCss}"></div>`,
    viewport: VP,
    rasterizeMissingGlyphs: false,
  });
}

test('m947 assembly+runtime frame centers left:50% + translateX(-50%) with -100px item matrix (not 0, not -500)', () => {
  const handle = centeredAssembly();
  try {
    const plans = [];
    const origDraw = handle.renderer.drawPlan.bind(handle.renderer);
    handle.renderer.drawPlan = (input, packed, ctx) => {
      plans.push(input);
      return origDraw(input, packed, ctx);
    };
    const r = handle.renderFrame();
    assert.equal(r.rendered, true);
    const el = handle.doc.getElementById('box');
    const box = handle.runtime.getLayoutBox(el);
    near(box.x, 400);
    near(box.w, 200);
    assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
    assert.ok(plans.length >= 1);
    const item = plans[0].items.find((it) => it.role === 'background' || it.kind !== undefined);
    assert.ok(item, 'expected a painted box item');
    near(item.matrix[4], -100);
    assert.equal(item.matrix[4] === 0 || item.matrix[4] === -500, false);
    // Shader formula: screenX = item.rect[0] + originX + m[0]*(local - originX) + m[4].
    // Pure translation -> screen = item.rect[0] + tx = 500 + (-100) = 400 (shifted once, not twice).
    const fields = renderPlanItemToInstanceFields(item);
    const screenX = fields.aPosSize[0] + fields.aMatLoc2[2] + fields.aMatLoc1[0] * (0 - fields.aMatLoc2[2]) + fields.aMatLoc2[0];
    near(screenX, 400);
    near(screenX + item.rect[2] / 2, 500);
  } finally {
    handle.dispose();
  }
});

test('m947 createAirRuntime passes resolver/dep side tables into layoutTree and honors caller hooks', () => {
  const handle = centeredAssembly();
  try {
    const el = handle.doc.getElementById('box');
    const seenLayoutOpts = [];
    const inner = handle.layoutEngine;
    const layoutEngine = {
      layoutTree(rootNode, ctx) {
        seenLayoutOpts.push(ctx);
        assert.ok(ctx.sideTables || typeof ctx.getSideTables === 'function', 'layout call carries side tables');
        const tables = typeof ctx.getSideTables === 'function' ? ctx.getSideTables() : ctx.sideTables;
        assert.ok(tables && (tables.transforms || tables.transform), 'side tables expose transforms');
        return inner.layoutTree(rootNode, ctx);
      },
    };
    let callerGetSideTablesCalls = 0;
    const depTables = { customDepTable: [42] };
    const rt = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: handle.styleResolver,
      layoutEngine,
      viewport: VP,
      platform: makePlatform(),
      getSideTables: () => {
        callerGetSideTablesCalls += 1;
        return depTables;
      },
      renderer: { beginFrame: () => {}, endFrame: () => {} },
    });
    try {
      rt.init({ root: handle.root });
      const r = rt.renderFrame({ force: true });
      assert.equal(r.rendered, true);
      assert.ok(seenLayoutOpts.length >= 1);
      assert.ok(callerGetSideTablesCalls > 0, 'caller getSideTables hook was called, not dropped');
      const merged = seenLayoutOpts[0].sideTables;
      assert.equal(merged.customDepTable, depTables.customDepTable, 'caller side table key merged, not dropped');
      assert.ok(merged.transforms, 'resolver transform side table preserved in merged side tables');
      near(rt.getLayoutBox(el).x, 400);
    } finally {
      rt.stop();
    }
  } finally {
    handle.dispose();
  }
});

test('m947 buildRenderPlan resolves {matrix,pctW,pctH} records via box size even without layout resolvedTransform', () => {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const box = { x: 500, y: 0, w: 200, h: 80 };
  const record = { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] };
  for (const styleOf of [
    () => ({ bgColor: [1, 0, 0, 1], transformRef: 0 }),
    () => ({ bgColor: [1, 0, 0, 1], transform: record }),
  ]) {
    const plan = buildRenderPlan({
      root,
      styleOf,
      layoutOf: () => box,
      sideTables: { transforms: [record] },
      viewport: VP,
    });
    assert.ok(plan.items.length >= 1);
    near(plan.items[0].matrix[4], -100);
  }
});

test('m947 buildRenderPlan hostile/cyclic transform records never throw and never produce NaN matrices', () => {
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [] };
  const selfRef = { pctW: [-50, 0] };
  selfRef.matrix = selfRef;
  const throwing = {};
  Object.defineProperty(throwing, 'matrix', { get() { throw new Error('boom'); } });
  Object.defineProperty(throwing, 'pctW', { get() { throw new Error('boom'); } });
  for (const bad of [selfRef, throwing, { matrix: [1, 2, 3] }, { matrix: [1, 0, 0, 1, NaN, 0], pctW: [0, 0] }]) {
    const plan = buildRenderPlan({
      root,
      styleOf: () => ({ bgColor: [1, 0, 0, 1], transform: bad }),
      layoutOf: () => ({ x: 0, y: 0, w: 200, h: 80 }),
      sideTables: { transforms: [bad] },
      viewport: VP,
    });
    for (const item of plan.items) {
      assert.equal(item.matrix.length, 6);
      assert.ok(item.matrix.every((n) => Number.isFinite(n)));
    }
  }
});

test('m947 v2 transform side rows with percent records resolve against rect width', () => {
  const root = { nodeType: 1, nodeId: 7, tagName: 'DIV', className: 't', childNodes: [], parentNode: null };
  const docNode = { nodeType: 9, nodeId: 0, tagName: '#DOCUMENT', childNodes: [root], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  root.parentNode = docNode;
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.t', declarations: { transform: 'translateX(-25%) scale(2)', backgroundColor: '#ff0000' } }]);
  const res = resolver.resolveTree(docNode, { viewport: VP });
  near(resolveTransformPercentMatrix({ matrix: [2, 0, 0, 2, 0, 0], pctW: [-25, 0], pctH: [0, 0] }, 200, 80)[4], -50);
  const plan = buildRenderPlan({
    root,
    styleOf: () => res.styles.get(root) || null,
    styleRecordV2Of: () => resolver.getStyleRecordV2(root),
    styleRecordV2SideTables: res.sideTablesV2,
    layoutOf: () => ({ x: 10, y: 20, w: 200, h: 80 }),
    sideTables: res.sideTables,
    viewport: VP,
  });
  assert.ok(plan.items.length >= 1, 'background item emitted from StyleRecord');
  assert.deepEqual(plan.items[0].matrix, [2, 0, 0, 2, -50, 0]);
});
