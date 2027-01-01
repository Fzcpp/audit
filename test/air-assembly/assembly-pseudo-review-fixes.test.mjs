import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../air-layout/wasm-default.mjs';

import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  assertClose,
  buildTestTtf,
  colorMatches,
  createFakePlatform,
  createMockGL2,
} from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM = new Uint8Array(fs.readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
));
const CORE_V5_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM), {}).exports;
const UNIFIED_CORE_V5 = { exports: CORE_V5_EXPORTS, memory: CORE_V5_EXPORTS.memory };
const priorInlineProvider = getInlineCoreAdapterProvider();
setInlineCoreAdapterProvider(createInlineCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
}));
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

const TEXT_TTF = buildTestTtf({
  codePoints: [32, 65, 86, 110, 111, 101, 0x2022],
  advances: [500, 600, 620, 556, 556, 556, 500],
});
const TEXT_FONT_ASSET = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x0badf00d,
  codePoints: [0x20, 0x41, 0x56, 0x6e, 0x6f, 0x65, 0x2022],
  advancesUnits: [500, 600, 620, 556, 556, 556, 500],
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 300, height: 200, dpr: 1 },
  });
  const html = options.html === undefined ? '' : options.html;
  const inlineCss = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const texts = [...inlineCss, ...cssTexts];
  const baked = texts.length > 0
    ? bakeCssTextsToPrecompiledTable(texts)
    : { bytes: encodePrecompiledRules({ version: 1, rules: [] }), keyframes: [] };
  const handle = createRealAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: options.fontBytes,
    fontAsset: options.fontBytes ? undefined : TEXT_FONT_ASSET,
    html,
    precompiledRules: baked.bytes,
    layoutOptions: options.layoutOptions,
    composite: options.composite,
    viewport: { width: 300, height: 200, dpr: 1 },
    unifiedCore: UNIFIED_CORE_V5,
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

function pseudoGlyph(plan, pseudo) {
  return plan.items.find((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === pseudo);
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

// The kernel resolver view exposes no runtime setRules (APR1 rules are
// construction-only), so the base rule-removal flow is expressed through a
// rule table without pseudo rules: the frame and direct layout calls must
// paint/lay out zero pseudo boxes (stale pseudo paint cleared).
test('rule table without pseudo rules paints no pseudo boxes and lays out no pseudo boxes (stale pseudo paint cleared)', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true, first.error || 'frame failed');
    assert.ok(plans[0], 'frame captured a draw plan');
    assert.ok(
      plans[0].items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background'),
      'card background painted',
    );
    assert.equal(plans[0].items.some((item) => item.pseudo !== undefined), false, 'no pseudo paint without pseudo rules');
    const viewport = { width: 300, height: 200 };
    assert.equal(handle.layoutEngine.layoutTree(handle.root, { viewport }).pseudos.size, 0);
    assert.equal(handle.layoutEngine.layoutPseudos(handle.root, { viewport }).size, 0);
  } finally {
    closeHandle(handle);
  }
});

// APR1 rules are construction-bound in kernel mode: the frozen resolver view
// omits the fail-closed `setRules` stub and the kernel facade rejects ad-hoc
// rule swaps with UNSUPPORTED_METHOD. The real rule-change contract is
// rebuilding the assembly with new precompiled APR1 bytes; a rebuild whose
// rule table carries no pseudo rule must stop pseudo resolution end-to-end.
test('rebuilding the assembly with pseudo rules removed stops resolver pseudo resolution on frames and direct layout calls', async () => {
  const html = '<div class="card"><div class="kid"></div></div>';
  const baseRules = [
    '.card { width: 200px; height: 40px; background: #111111; }',
    '.kid { width: 20px; height: 20px; background: #222222; }',
  ];
  const withPseudo = build({
    html,
    cssTexts: [
      ...baseRules,
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  const withoutPseudo = build({ html, cssTexts: baseRules });
  const viewport = { width: 300, height: 200 };
  try {
    assert.equal((await withPseudo.handle.ready).ok, true);
    const firstPlans = capturePlans(withPseudo.handle);
    assert.equal(withPseudo.handle.renderFrame(10).rendered, true);
    assert.ok(pseudoBg(firstPlans[0], '::before'), 'initial frame paints pseudo');
    assert.deepEqual(
      withPseudo.handle.styleResolver.pseudoElementNames,
      ['::before'],
      'pseudo rule bound at construction',
    );
    assert.equal('setRules' in withPseudo.handle.styleResolver, false, 'frozen kernel view exposes no runtime setRules');
    assert.equal(Object.isFrozen(withPseudo.handle.styleResolver), true, 'kernel resolver view is frozen');
    assert.throws(
      () => withPseudo.handle.styleKernelFacade.setRules([]),
      (error) => error && error.code === 'STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHOD',
      'kernel facade rejects ad-hoc rule swaps (rules are construction-bound)',
    );
    assert.ok(
      withPseudo.handle.styleResolver.resolvePseudo(
        withPseudo.handle.doc.querySelector('.card'),
        '::before',
        { viewport },
      ),
      'pre-rebuild resolver resolves the pseudo row',
    );
    closeHandle(withPseudo.handle);

    assert.equal((await withoutPseudo.handle.ready).ok, true);
    assert.deepEqual(
      withoutPseudo.handle.styleResolver.pseudoElementNames,
      [],
      'rebuilt rule table binds no pseudo rules',
    );
    assert.equal(
      withoutPseudo.handle.styleResolver.resolvePseudo(
        withoutPseudo.handle.doc.querySelector('.card'),
        '::before',
        { viewport },
      ),
      null,
      'rebuilt resolver resolves no pseudo row',
    );
    const secondPlans = capturePlans(withoutPseudo.handle);
    const second = withoutPseudo.handle.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'rebuilt frame failed');
    assert.ok(
      secondPlans[0].items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background'),
      'card background painted after rebuild',
    );
    assert.equal(
      secondPlans[0].items.some((item) => item.pseudo !== undefined),
      false,
      'stale pseudo paint cleared after rebuild',
    );
    assert.equal(
      withoutPseudo.handle.layoutEngine.layoutTree(withoutPseudo.handle.root, { viewport }).pseudos.size,
      0,
      'no pseudo boxes after rebuild',
    );
    assert.equal(
      withoutPseudo.handle.layoutEngine.layoutPseudos(withoutPseudo.handle.root, { viewport }).size,
      0,
      'layoutPseudos empty after rebuild',
    );
  } finally {
    closeHandle(withPseudo.handle);
    closeHandle(withoutPseudo.handle);
  }
});

test('per-call getPseudoStyle wrapper content is not suppressed by kernel content none', () => {
  const doc = buildDocumentFromHtml('<div class="c"></div>');
  const card = doc.querySelector('.c');
  const viewport = { width: 300, height: 200 };
  const resolver = createKernelTestHarness([
    { selector: '.c', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
    { selector: '.c::before', declarations: { content: 'none', display: 'block', width: '20px', height: '10px', 'background-color': '#ff0000' } },
  ]);
  const external = createKernelTestHarness([
    {
      selector: '.c::before',
      declarations: { content: '""', display: 'block', width: '30px', height: '12px', 'background-color': '#00ff00' },
    },
  ]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport });
    external.resolveTree(doc.documentElement, { viewport });
    const customStyle = external.resolvePseudo(card, '::before', { viewport });
    const engine = createLayoutEngine({});
    const ctx = {
      viewport,
      getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      getPseudoStyle(node, pseudo) {
        return node === card && pseudo === '::before' ? { style: customStyle, content: '"Custom"' } : null;
      },
    };
    const direct = engine.layoutTree(doc.documentElement, ctx);
    const box = lookupPseudoBox(direct.pseudos, card, '::before');
    assert.ok(box, 'per-call wrapper pseudo box laid out despite CSS content none');
    assertRect(boxRect(box), [0, 0, 30, 12], 1e-4, 'per-call custom style wins');
    const viaPseudos = lookupPseudoBox(engine.layoutPseudos(doc.documentElement, ctx), card, '::before');
    assert.ok(viaPseudos, 'layoutPseudos agrees with layoutTree for the per-call hook');
    assertRect(boxRect(viaPseudos), [0, 0, 30, 12], 1e-4);
  } finally {
    resolver.dispose();
    external.dispose();
  }
});

// Kernel-supported end-to-end frame/paint coverage: the pseudo style arrives
// through the external kernel resolver (real cascade -> resolvePseudo v2 row)
// while the assembly paints the frame. The assembly rule table itself carries
// no pseudo rule because the kernel render path rejects pseudo-rule trees.
test('non-object getPseudoBox result falls back to getPseudoStyle for layout and paint (kernel external resolver)', async () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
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
  try {
    external.resolveTree(doc.documentElement, { viewport });
    const { handle } = build({
      fontBytes: TEXT_TTF,
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 200px; height: 40px; background: #111111; }',
      ],
      layoutOptions: {
        getPseudoBox(node, pseudo) {
          return pseudo === '::before' ? true : null;
        },
        getPseudoStyle(node, pseudo) {
          return pseudo === '::before'
            ? external.resolvePseudo(node, pseudo, { viewport })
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
      const glyph = pseudoGlyph(plans[0], '::before');
      assert.ok(glyph, 'pseudo glyph emitted from fallback style');
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'pseudo text run emitted');
      assert.equal(run.text, 'AA');
    } finally {
      closeHandle(handle);
    }
  } finally {
    external.dispose();
  }
});

test('getPseudoStyle wrapper content paints when no getPseudoContent hook is supplied (kernel external resolver)', async () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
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
  try {
    external.resolveTree(doc.documentElement, { viewport });
    const { handle } = build({
      fontBytes: TEXT_TTF,
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 200px; height: 40px; background: #111111; }',
      ],
      layoutOptions: {
        getPseudoStyle(node, pseudo) {
          if (pseudo !== '::before') return null;
          return {
            style: external.resolvePseudo(node, pseudo, { viewport }),
            content: '"AA"',
          };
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
      const glyph = pseudoGlyph(plans[0], '::before');
      assert.ok(glyph, 'paint glyph matches the wrapper content layout measured');
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'pseudo text run emitted');
      assert.equal(run.text, 'AA');
    } finally {
      closeHandle(handle);
    }
  } finally {
    external.dispose();
  }
});

test('non-object getPseudoBox result falls back to getPseudoStyle for layout and paint (assembly pseudo rule)', async () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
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
  try {
    external.resolveTree(doc.documentElement, { viewport });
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
            ? external.resolvePseudo(node, pseudo, { viewport })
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
      const glyph = pseudoGlyph(plans[0], '::before');
      assert.ok(glyph, 'pseudo glyph emitted from fallback style');
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'pseudo text run emitted');
      assert.equal(run.text, 'AA');
    } finally {
      closeHandle(handle);
    }
  } finally {
    external.dispose();
  }
});

test('getPseudoStyle wrapper content paints when no getPseudoContent hook is supplied (assembly pseudo rule)', async () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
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
  try {
    external.resolveTree(doc.documentElement, { viewport });
    const { handle } = build({
      fontBytes: TEXT_TTF,
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 200px; height: 40px; background: #111111; }',
        '.card::before { content: none; display: block; width: 99px; height: 99px; background: #0000ff; }',
      ],
      layoutOptions: {
        getPseudoStyle(node, pseudo) {
          if (pseudo !== '::before') return null;
          return {
            style: external.resolvePseudo(node, pseudo, { viewport }),
            content: '"AA"',
          };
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
      const glyph = pseudoGlyph(plans[0], '::before');
      assert.ok(glyph, 'paint glyph matches the wrapper content layout measured');
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'pseudo text run emitted');
      assert.equal(run.text, 'AA');
    } finally {
      closeHandle(handle);
    }
  } finally {
    external.dispose();
  }
});

test('layoutPseudos agrees with layoutTree across call viewports differing from the platform viewport', () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const card = doc.querySelector('.card');
  const resolver = createKernelTestHarness([
    { selector: '.card', declarations: { width: '400px', height: '80px', 'background-color': '#111111' } },
    { selector: '.card::before', declarations: { content: '""', display: 'block', width: '100px', height: '20px', 'margin-left': '10px', 'background-color': '#ff0000' } },
    { selector: '.card::before', media: '(min-width: 500px)', declarations: { 'margin-left': 'auto', height: '40px' } },
  ]);
  try {
    const engine = createLayoutEngine({});
    const ctxFor = (width, height) => ({
      viewport: { width, height },
      getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport: { width, height } }),
      getPseudoContent: (node, pseudo) => {
        const info = resolver.getPseudoContent(node, pseudo, { viewport: { width, height } });
        return info ? info.raw : undefined;
      },
    });
    resolver.resolveTree(doc.documentElement, { viewport: { width: 800, height: 600 } });
    const tree800 = engine.layoutTree(doc.documentElement, ctxFor(800, 600));
    const treeBox800 = lookupPseudoBox(tree800.pseudos, card, '::before');
    assert.ok(treeBox800, '800px call viewport pseudo box from layoutTree');
    assertRect(boxRect(treeBox800), [300, 0, 100, 40], 1e-4, 'media + auto margin at 800px');
    const pseudos800 = lookupPseudoBox(engine.layoutPseudos(doc.documentElement, ctxFor(800, 600)), card, '::before');
    assert.ok(pseudos800, '800px call viewport pseudo box from layoutPseudos');
    assertRect(boxRect(pseudos800), [300, 0, 100, 40], 1e-4, 'layoutPseudos honors per-call viewport');

    resolver.resolveTree(doc.documentElement, { viewport: { width: 300, height: 200 } });
    const treeBox300 = lookupPseudoBox(engine.layoutTree(doc.documentElement, ctxFor(300, 200)).pseudos, card, '::before');
    assert.ok(treeBox300);
    assertRect(boxRect(treeBox300), [10, 0, 100, 20], 1e-4, 'base rule at 300px');
    const pseudos300 = lookupPseudoBox(engine.layoutPseudos(doc.documentElement, ctxFor(300, 200)), card, '::before');
    assert.ok(pseudos300);
    assertRect(boxRect(pseudos300), [10, 0, 100, 20], 1e-4, 'layoutPseudos agrees at 300px');
  } finally {
    resolver.dispose();
  }
});

test('layoutPseudos observes pseudo rules added after construction and agrees with layoutTree', () => {
  const doc = buildDocumentFromHtml('<div class="card"></div>');
  const card = doc.querySelector('.card');
  const viewport = { width: 300, height: 200 };
  const resolver = createKernelTestHarness([
    { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
  ]);
  try {
    const engine = createLayoutEngine({});
    const ctx = {
      viewport,
      getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport }),
      getPseudoContent: (node, pseudo) => {
        const info = resolver.getPseudoContent(node, pseudo, { viewport });
        return info ? info.raw : undefined;
      },
    };
    resolver.resolveTree(doc.documentElement, { viewport });
    assert.equal(engine.layoutPseudos(doc.documentElement, ctx).size, 0, 'no pseudo boxes before rules exist');
    resolver.setRules([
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
    resolver.resolveTree(doc.documentElement, { viewport });
    const freshEngine = createLayoutEngine({});
    const ctxAfter = {
      viewport,
      getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      getPseudoStyle: (node, pseudo) => resolver.resolvePseudo(node, pseudo, { viewport }),
      getPseudoContent: (node, pseudo) => {
        const info = resolver.getPseudoContent(node, pseudo, { viewport });
        return info ? info.raw : undefined;
      },
    };
    const pseudos = freshEngine.layoutPseudos(doc.documentElement, ctxAfter);
    assert.equal(pseudos.size, 1, 'layoutPseudos sees rules added after construction');
    const viaPseudos = lookupPseudoBox(pseudos, card, '::before');
    assert.ok(viaPseudos);
    assertRect(boxRect(viaPseudos), [10, 0, 60, 20], 1e-4);
    const viaTree = lookupPseudoBox(freshEngine.layoutTree(doc.documentElement, ctxAfter).pseudos, card, '::before');
    assert.ok(viaTree, 'layoutTree agrees after rules are added');
    assertRect(boxRect(viaTree), [10, 0, 60, 20], 1e-4);
  } finally {
    resolver.dispose();
  }
});

test('dispose restores original layoutTree/layoutPseudos and stops pseudo resolution on direct calls', async () => {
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
  assert.equal(handle.styleResolver.disposed, true, 'kernel resolver disposed');
  const viewport = { width: 300, height: 200 };
  assert.equal(handle.layoutEngine.layoutTree(handle.root, { viewport }).pseudos.size, 0, 'no pseudo boxes after dispose');
  assert.equal(handle.layoutEngine.layoutPseudos(handle.root, { viewport }).size, 0, 'layoutPseudos empty after dispose');
  assert.throws(
    () => handle.styleResolver.resolvePseudo(handle.root, '::before', { viewport }),
    (error) => error && error.code === 'STYLE_KERNEL_RESOLVER_DISPOSED',
    'disposed kernel resolver never resolves pseudos on direct calls',
  );
});

// Kernel resolver lifecycle is fail-closed: the view resolves real rows while
// active, then every resolve entry point throws StyleKernelResolverError with
// STYLE_KERNEL_RESOLVER_DISPOSED after dispose (assertActive in the facade).
test('dispose turns resolver resolveNode/resolvePseudo into typed STYLE_KERNEL_RESOLVER_DISPOSED failures after a working pre-dispose resolve', async () => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  await handle.ready;
  const viewport = { width: 300, height: 200 };
  const card = handle.doc.querySelector('.card');
  try {
    const rowBefore = handle.styleResolver.resolveNode(card, { viewport });
    assert.ok(rowBefore, 'resolveNode returns the node v2 row before dispose');
    assert.equal(rowBefore.length, 128, 'kernel element row is the 128-word v2 record');
    const pseudoBefore = handle.styleResolver.resolvePseudo(card, '::before', { viewport });
    assert.ok(pseudoBefore, 'resolvePseudo returns the pseudo v2 row before dispose');
    assert.equal(pseudoBefore.length, 128, 'kernel pseudo row is the 128-word v2 record');

    handle.dispose();
    assert.equal(handle.styleResolver.disposed, true, 'kernel resolver view reports disposed');

    assert.throws(
      () => handle.styleResolver.resolveNode(card, { viewport }),
      (error) => error
        && error.code === 'STYLE_KERNEL_RESOLVER_DISPOSED'
        && error.details
        && error.details.operation === 'resolveNode',
      'resolveNode after dispose throws typed STYLE_KERNEL_RESOLVER_DISPOSED',
    );
    assert.throws(
      () => handle.styleResolver.resolvePseudo(card, '::before', { viewport }),
      (error) => error
        && error.code === 'STYLE_KERNEL_RESOLVER_DISPOSED'
        && error.details
        && error.details.operation === 'resolvePseudo',
      'resolvePseudo after dispose throws typed STYLE_KERNEL_RESOLVER_DISPOSED',
    );
  } finally {
    closeHandle(handle);
  }
});
