import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import {
  assertClose,
  buildTestTtf,
  colorMatches,
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const TEXT_TTF = buildTestTtf({
  codePoints: [32, 65, 86, 110, 111, 101, 0x2022],
  advances: [500, 600, 620, 556, 556, 556, 500],
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 300, height: 200, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: options.fontBytes,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    layoutOptions: options.layoutOptions,
    composite: options.composite,
  });
  return { gl, platform, handle };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function pseudoBg(plan, pseudo) {
  return plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && item.pseudo === pseudo);
}

function boxRect(box) {
  return [box.x, box.y, box.w, box.h];
}

function assertRect(actual, expected, eps = 1e-4, message = '') {
  assert.ok(Array.isArray(actual) && actual.length >= 4, `${message} rect must have 4 entries`);
  for (let i = 0; i < 4; i += 1) {
    assertClose(assert, actual[i], expected[i], eps, `${message} rect[${i}]`);
  }
}

function countResolvePseudo(resolver) {
  const original = resolver.resolvePseudo.bind(resolver);
  const state = { calls: 0 };
  resolver.resolvePseudo = (...args) => {
    state.calls += 1;
    return original(...args);
  };
  return state;
}

test('pseudo rules removed after construction stop resolver pseudo resolution on frames and direct layout calls', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.ok(pseudoBg(plans[0], '::before'), 'initial frame paints pseudo');
    const counter = countResolvePseudo(handle.styleResolver);
    handle.styleResolver.setRules([
      { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
      { selector: '.kid', declarations: { width: '20px', height: '20px', 'background-color': '#222222' } },
    ]);
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'second frame failed');
    assert.equal(counter.calls, 0, 'no resolver pseudo resolution once pseudo rules are gone');
    assert.equal(plans[1].items.some((item) => item.pseudo !== undefined), false, 'stale pseudo paint cleared');
    const viewport = { width: 300, height: 200 };
    const ctx = { viewport, getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }) };
    assert.equal(handle.layoutEngine.layoutTree(handle.root, ctx).pseudos.size, 0);
    assert.equal(handle.layoutEngine.layoutPseudos(handle.root, ctx).size, 0);
    assert.equal(counter.calls, 0, 'direct engine calls stay resolver-pseudo-free after rule removal');
  } finally {
    closeHandle(handle);
  }
});

test('per-call getPseudoStyle wrapper content is not suppressed by resolver content none', async () => {
  const { handle } = build({
    html: '<div class="c"></div>',
    cssTexts: [
      '.c { width: 200px; height: 40px; background: #111111; }',
      '.c::before { content: none; display: block; width: 20px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const card = handle.doc.querySelector('.c');
    const external = new StyleResolver();
    external.setRules([
      {
        selector: '.c::before',
        declarations: { content: '""', display: 'block', width: '30px', height: '12px', 'background-color': '#00ff00' },
      },
    ]);
    const viewport = { width: 300, height: 200 };
    const customStyle = external.resolvePseudo(card, '::before', { viewport });
    const ctx = {
      viewport,
      getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }),
      getPseudoStyle(node, pseudo) {
        return node === card && pseudo === '::before' ? { style: customStyle, content: '"Custom"' } : null;
      },
    };
    const direct = handle.layoutEngine.layoutTree(handle.root, ctx);
    const box = lookupPseudoBox(direct.pseudos, card, '::before');
    assert.ok(box, 'per-call wrapper pseudo box laid out despite CSS content none');
    assertRect(boxRect(box), [0, 0, 30, 12], 1e-4, 'per-call custom style wins');
    const viaPseudos = lookupPseudoBox(handle.layoutEngine.layoutPseudos(handle.root, ctx), card, '::before');
    assert.ok(viaPseudos, 'layoutPseudos agrees with layoutTree for the per-call hook');
    assertRect(boxRect(viaPseudos), [0, 0, 30, 12], 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('non-object getPseudoBox result falls back to getPseudoStyle for layout and paint', async () => {
  const external = new StyleResolver();
  external.setRules([
    {
      selector: '.card::before',
      declarations: {
        content: '""',
        display: 'inline-block',
        'font-size': '20px',
        color: '#ffffff',
        'background-color': '#ff0000',
      },
    },
  ]);
  const { handle } = build({
    fontBytes: TEXT_TTF,
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: "ZZ"; display: block; width: 99px; height: 99px; background: #0000ff; }',
    ],
    layoutOptions: {
      getPseudoBox(node, pseudo) {
        return pseudo === '::before' ? true : null;
      },
      getPseudoStyle(node, pseudo) {
        return pseudo === '::before'
          ? external.resolvePseudo(node, pseudo, { viewport: { width: 300, height: 200 } })
          : null;
      },
      getPseudoContent(node, pseudo) {
        return pseudo === '::before' ? '"AA"' : undefined;
      },
    },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'pseudo painted via getPseudoStyle fallback despite non-object getPseudoBox');
    assert.equal(colorMatches(before.color, [1, 0, 0, 1], 0.02), true, 'fallback style background wins over resolver rule');
    assert.ok(before.rect[2] > 10 && before.rect[2] < 40, `inline-block box shrinks to AA text, got w=${before.rect[2]}`);
    const glyph = plans[0].items.find((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before');
    assert.ok(glyph, 'pseudo glyph emitted from fallback style');
    assert.equal(glyph.text, 'AA');
  } finally {
    closeHandle(handle);
  }
});

test('getPseudoStyle wrapper content paints when no getPseudoContent hook is supplied', async () => {
  const external = new StyleResolver();
  external.setRules([
    {
      selector: '.card::before',
      declarations: {
        content: '""',
        display: 'inline-block',
        'font-size': '20px',
        color: '#ffffff',
        'background-color': '#ff0000',
      },
    },
  ]);
  const { handle } = build({
    fontBytes: TEXT_TTF,
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: none; display: block; width: 99px; height: 99px; background: #0000ff; }',
    ],
    layoutOptions: {
      getPseudoStyle(node, pseudo) {
        return pseudo === '::before'
          ? {
            style: external.resolvePseudo(node, pseudo, { viewport: { width: 300, height: 200 } }),
            content: '"AA"',
          }
          : null;
      },
    },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'wrapper style painted without a getPseudoContent hook');
    assert.equal(colorMatches(before.color, [1, 0, 0, 1], 0.02), true, 'wrapper style background wins');
    assert.ok(before.rect[2] > 10 && before.rect[2] < 40, `layout measured wrapper text, got w=${before.rect[2]}`);
    const glyph = plans[0].items.find((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before');
    assert.ok(glyph, 'paint glyph matches the wrapper content layout measured');
    assert.equal(glyph.text, 'AA');
    const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
    assert.ok(run, 'pseudo text run emitted');
    assert.equal(run.text, 'AA');
  } finally {
    closeHandle(handle);
  }
});

test('layoutPseudos agrees with layoutTree across call viewports differing from the platform viewport', async () => {
  const { handle } = build({
    html: '<style>'
      + '.card { width: 400px; height: 80px; background: #111111; }'
      + '.card::before { content: ""; display: block; width: 100px; height: 20px; margin-left: 10px; background: #ff0000; }'
      + '@media (min-width: 500px) { .card::before { margin-left: auto; height: 40px; } }'
      + '</style><div class="card"></div>',
  });
  try {
    await handle.ready;
    const card = handle.doc.querySelector('.card');
    const ctxFor = (width, height) => ({
      viewport: { width, height },
      getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport: { width, height } }),
    });
    const tree800 = handle.layoutEngine.layoutTree(handle.root, ctxFor(800, 600));
    const treeBox800 = lookupPseudoBox(tree800.pseudos, card, '::before');
    assert.ok(treeBox800, '800px call viewport pseudo box from layoutTree');
    assertRect(boxRect(treeBox800), [300, 0, 100, 40], 1e-4, 'media + auto margin at 800px');
    const pseudos800 = lookupPseudoBox(handle.layoutEngine.layoutPseudos(handle.root, ctxFor(800, 600)), card, '::before');
    assert.ok(pseudos800, '800px call viewport pseudo box from layoutPseudos');
    assertRect(boxRect(pseudos800), [300, 0, 100, 40], 1e-4, 'layoutPseudos honors per-call viewport');
    const treeBox300 = lookupPseudoBox(handle.layoutEngine.layoutTree(handle.root, ctxFor(300, 200)).pseudos, card, '::before');
    assert.ok(treeBox300);
    assertRect(boxRect(treeBox300), [10, 0, 100, 20], 1e-4, 'base rule at 300px');
    const pseudos300 = lookupPseudoBox(handle.layoutEngine.layoutPseudos(handle.root, ctxFor(300, 200)), card, '::before');
    assert.ok(pseudos300);
    assertRect(boxRect(pseudos300), [10, 0, 100, 20], 1e-4, 'layoutPseudos agrees at 300px');
  } finally {
    closeHandle(handle);
  }
});

test('layoutPseudos observes pseudo rules added after construction and agrees with layoutTree', async () => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: ['.card { width: 200px; height: 40px; background: #111111; }'],
  });
  try {
    await handle.ready;
    const card = handle.doc.querySelector('.card');
    const viewport = { width: 300, height: 200 };
    const ctx = { viewport, getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }) };
    assert.equal(handle.layoutEngine.layoutPseudos(handle.root, ctx).size, 0, 'no pseudo boxes before rules exist');
    handle.styleResolver.setRules([
      { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
      {
        selector: '.card::before',
        declarations: {
          content: '""',
          display: 'block',
          width: '60px',
          height: '20px',
          'background-color': '#ff0000',
          'margin-left': '10px',
        },
      },
    ]);
    const pseudos = handle.layoutEngine.layoutPseudos(handle.root, ctx);
    assert.equal(pseudos.size, 1, 'layoutPseudos sees rules added after construction');
    const viaPseudos = lookupPseudoBox(pseudos, card, '::before');
    assert.ok(viaPseudos);
    assertRect(boxRect(viaPseudos), [10, 0, 60, 20], 1e-4);
    const viaTree = lookupPseudoBox(handle.layoutEngine.layoutTree(handle.root, ctx).pseudos, card, '::before');
    assert.ok(viaTree, 'layoutTree agrees after rules are added');
    assertRect(boxRect(viaTree), [10, 0, 60, 20], 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('dispose restores original layoutTree/layoutPseudos and stops resolver pseudo resolution on direct calls', async () => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  await handle.ready;
  const wrappedTree = handle.layoutEngine.layoutTree;
  const wrappedPseudos = handle.layoutEngine.layoutPseudos;
  handle.dispose();
  assert.notEqual(handle.layoutEngine.layoutTree, wrappedTree, 'layoutTree restored on dispose');
  assert.notEqual(handle.layoutEngine.layoutPseudos, wrappedPseudos, 'layoutPseudos restored on dispose');
  const counter = countResolvePseudo(handle.styleResolver);
  const viewport = { width: 300, height: 200 };
  const ctx = { viewport, getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }) };
  assert.equal(handle.layoutEngine.layoutTree(handle.root, ctx).pseudos.size, 0, 'no pseudo boxes after dispose');
  assert.equal(handle.layoutEngine.layoutPseudos(handle.root, ctx).size, 0, 'layoutPseudos empty after dispose');
  assert.equal(counter.calls, 0, 'no resolver pseudo resolution after dispose');
});
