import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
  createPseudoElementsFromLayout,
  isPseudoLayoutNode,
  normalizePseudoName,
} from '../../src/air-assembly/pseudo-elements.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  assertClose,
  buildTestTtf,
  colorMatches,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
} from './helpers.mjs';

const CORE_V5_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
let coreModuleCache = null;
function unifiedCore() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(CORE_V5_BYTES);
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

// Deterministic baked FontAsset covering printable ASCII (the legacy
// `helpers.mjs` default asset shape, which is being retired in M131).
const ASCII_CODE_POINTS = Array.from({ length: 0x7f - 0x20 + 1 }, (_, i) => 0x20 + i);
const DEFAULT_FONT_ASSET = encodeFontAsset({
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

const TEXT_TTF = buildTestTtf({
  codePoints: [32, 65, 86, 110, 111, 101, 0x2022],
  advances: [500, 600, 620, 556, 556, 556, 500],
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const viewport = options.viewport || { width: 300, height: 200, dpr: 1 };
  const platform = createFakePlatform({ gl, viewport });
  const baked = bakeCssTextsToPrecompiledTable(options.cssTexts || []);
  // The kernel layout-options vertical-align / aspect-ratio accessors are
  // invoked with the synthetic `{ pseudoOf, pseudo }` layout node; the base
  // kernel tree encoder rejects that node as an AST1 root (BAD_PARENT, filed
  // as finding 20270101-wk-sr2a-12546). Explicit no-op hooks keep this
  // pseudo-element pipeline test on the real kernel path without editing src/.
  const layoutOptions = {
    getVerticalAlign: () => undefined,
    getAspectRatio: () => undefined,
    ...(options.layoutOptions || {}),
  };
  const handle = createAir1RuntimeAssembly({
    platform,
    unifiedCore: unifiedCore(),
    html: options.html === undefined ? '' : options.html,
    precompiledRules: baked.bytes,
    ...(options.fontBytes ? { fontBytes: options.fontBytes } : { fontAsset: DEFAULT_FONT_ASSET }),
    viewport,
    layoutOptions,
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

function assertRect(actual, expected, eps = 1e-4, message = '') {
  assert.ok(Array.isArray(actual) && actual.length >= 4, `${message} rect must have 4 entries`);
  for (let i = 0; i < 4; i += 1) {
    assertClose(assert, actual[i], expected[i], eps, `${message} rect[${i}]`);
  }
}

function pseudoBg(plan, pseudo) {
  return plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && item.pseudo === pseudo);
}

test('pseudo content adapters keep CSS literals, keywords and unsupported values distinct', () => {
  assert.equal(adaptPseudoContentForLayout(null), 'none');
  assert.equal(adaptPseudoContentForLayout(undefined), 'none');
  assert.equal(adaptPseudoContentForLayout({ kind: 'none', raw: 'none', text: '' }), 'none');
  assert.equal(adaptPseudoContentForLayout({ kind: 'normal', raw: 'normal', text: '' }), 'none');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"none"', text: 'none' }), '"none"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"A" "V"', text: 'AV' }), '"A" "V"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: 'say "hi"' }), '"say \\"hi\\""');
  assert.equal(adaptPseudoContentForLayout({ kind: 'unsupported', raw: 'attr(data-x)', text: '' }), '');
  assert.equal(adaptPseudoContentForLayout('RAW'), 'RAW');

  assert.equal(adaptPseudoContentForPaint(null), '');
  assert.equal(adaptPseudoContentForPaint({ kind: 'none', raw: 'none' }), '');
  assert.equal(adaptPseudoContentForPaint({ kind: 'normal', raw: 'normal' }), '');
  assert.equal(adaptPseudoContentForPaint({ kind: 'unsupported', raw: 'counter(x)' }), '');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"none"', text: 'none' }), '"none"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '  ', text: 'A' }), 'A');
  assert.equal(adaptPseudoContentForPaint({ content: 'B' }), 'B');
  assert.equal(adaptPseudoContentForPaint({ text: 'C' }), 'C');
  assert.equal(adaptPseudoContentForPaint('"D"'), '"D"');
});

test('isPseudoLayoutNode recognizes synthetic layout pseudo nodes only', () => {
  const origin = { nodeType: 1 };
  assert.equal(isPseudoLayoutNode({ nodeType: 1, tag: '::before', pseudo: '::before', pseudoOf: origin }), true);
  assert.equal(isPseudoLayoutNode({ nodeType: 1, tag: ':after', pseudo: ':after', pseudoOf: origin }), true);
  assert.equal(isPseudoLayoutNode({ nodeType: 1, pseudo: '::before' }), false);
  assert.equal(isPseudoLayoutNode({ nodeType: 1, pseudo: '::marker', pseudoOf: origin }), false);
  assert.equal(isPseudoLayoutNode({ nodeType: 1, pseudo: '::before', pseudoOf: 'origin' }), false);
  assert.equal(isPseudoLayoutNode(null), false);
  assert.equal(isPseudoLayoutNode({}), false);
  assert.equal(normalizePseudoName(' :BEFORE '), '::before');
  assert.equal(normalizePseudoName('after'), '::after');
  assert.equal(normalizePseudoName('::marker'), null);
});

test('createPseudoElementsFromLayout guards missing inputs and resolver APIs', () => {
  const root = { nodeType: 1, childNodes: [] };
  assert.equal(createPseudoElementsFromLayout({}), null);
  assert.equal(createPseudoElementsFromLayout({ root, layoutPseudos: new Map(), styleResolver: {} }), null);
  const layoutPseudos = new Map([[root, new Map([['::before', { x: 0, y: 0, w: 10, h: 10 }]])]]);
  assert.equal(createPseudoElementsFromLayout({ root, layoutPseudos, styleResolver: {} }), null);
  assert.equal(createPseudoElementsFromLayout({
    root,
    layoutPseudos,
    styleResolver: { resolvePseudo: () => null, getPseudoContent: () => null },
  }), null);
  assert.equal(createPseudoElementsFromLayout({
    root: null,
    layoutPseudos,
    styleResolver: { resolvePseudo: () => ({}), getPseudoContent: () => null },
  }), null);
});

test('::before block pseudo lays out, shifts origin children, and paints at its layout box', async () => {
  const { gl, handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 80px; background: #111111; }',
      '.kid { width: 40px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; width: 60px; height: 20px; background: #ff0000; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const plan = plans[0];
    const cardBg = plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && !item.pseudo);
    const before = pseudoBg(plan, '::before');
    const kidBg = plan.items.find((item) => item.kind === RENDER_KIND.BOX
      && item.role === 'background'
      && !item.pseudo
      && item.nodeId !== cardBg.nodeId);
    assert.ok(cardBg && before && kidBg, 'card, pseudo and kid backgrounds emitted');
    assertRect(cardBg.rect, [0, 0, 200, 80]);
    assertRect(before.rect, [0, 0, 60, 20], 1e-4, '::before box');
    assertRect(kidBg.rect, [0, 20, 40, 20], 1e-4, 'kid shifted down by ::before');
    assert.equal(colorMatches(before.color, [1, 0, 0, 1], 0.01), true);

    const beforeBox = plan.boxes.find((box) => box.pseudo === '::before');
    assert.ok(beforeBox, 'plan.boxes mirrors pseudo box');
    assert.equal(beforeBox.role, 'background');
    assertRect(beforeBox.rect, [0, 0, 60, 20]);
    const red = decodeDrawInstances(gl).find((instance) => colorMatches(instance.color, [1, 0, 0, 1], 0.01));
    assert.ok(red, '::before background drawn');
    assertClose(assert, red.posSize[0], 0);
    assertClose(assert, red.posSize[1], 0);
    assertClose(assert, red.posSize[2], 60);
    assertClose(assert, red.posSize[3], 20);
  } finally {
    closeHandle(handle);
  }
});

test('::before and ::after paint in generated sibling order around origin children', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; background: #111111; }',
      '.kid { width: 40px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; height: 10px; background: #ff0000; }',
      '.card::after { content: ""; display: block; height: 15px; background: #00ff00; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const plan = plans[0];
    const backgrounds = plan.items.filter((item) => item.kind === RENDER_KIND.BOX && item.role === 'background');
    assert.deepEqual(backgrounds.map((item) => item.pseudo || null), [null, '::before', null, '::after']);
    assertRect(backgrounds[0].rect, [0, 0, 200, 45], 1e-4, 'origin box includes generated children');
    assertRect(backgrounds[1].rect, [0, 0, 200, 10], 1e-4, '::before first');
    assertRect(backgrounds[2].rect, [0, 10, 40, 20], 1e-4, 'origin child after ::before');
    assertRect(backgrounds[3].rect, [0, 30, 200, 15], 1e-4, '::after last');
    assert.deepEqual(
      plan.boxes.filter((box) => box.pseudo).map((box) => [box.role, box.pseudo]),
      [['background', '::before'], ['background', '::after']],
    );
  } finally {
    closeHandle(handle);
  }
});

test('pseudo content glyphs flow through the real font engine with pseudo fields', async () => {
  const { gl, handle } = build({
    fontBytes: TEXT_TTF,
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 120px; height: 40px; background: #111111; }',
      '.card::before { content: "A"; display: block; width: 40px; height: 24px; color: #ffffff; font-size: 20px; }',
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.ok(result.drawnGlyphs >= 1, 'glyph from pseudo content counted');
    const plan = plans[0];
    const glyph = plan.items.find((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before');
    assert.ok(glyph, 'pseudo glyph item emitted');
    const card = handle.doc.querySelector('.card');
    const run = plan.textRuns.find((entry) => entry.pseudo === '::before');
    assert.ok(run, 'plan.textRuns carries the pseudo run');
    assert.equal(run.text, 'A');
    assert.equal(run.nodeId, card.nodeId);
    assert.equal(run.glyphCount >= 1, true);
    assert.equal(glyph.nodeId, run.nodeId, 'kernel glyph item shares the pseudo run node id');
    assert.equal(decodeDrawInstances(gl).some((instance) => instance.params[0] === RENDER_KIND.GLYPH), true);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo content decodes CSS escapes once and keeps a quoted "none" literal as text', async () => {
  {
    const { handle } = build({
      fontBytes: TEXT_TTF,
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 120px; height: 30px; font-size: 16px; }',
        '.card::before { content: "\\2022 "; display: inline-block; }',
      ],
    });
    try {
      assert.equal((await handle.ready).ok, true);
      const plans = capturePlans(handle);
      assert.equal(handle.renderFrame(10).rendered, true);
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'escaped pseudo content run emitted');
      assert.equal(run.text, '\u2022');
      assert.ok(plans[0].items.some((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before'));
    } finally {
      closeHandle(handle);
    }
  }
  {
    const { handle } = build({
      fontBytes: TEXT_TTF,
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 120px; height: 30px; font-size: 16px; }',
        '.card::before { content: "none"; display: inline-block; }',
      ],
    });
    try {
      assert.equal((await handle.ready).ok, true);
      const plans = capturePlans(handle);
      assert.equal(handle.renderFrame(10).rendered, true);
      const run = plans[0].textRuns.find((entry) => entry.pseudo === '::before');
      assert.ok(run, 'quoted "none" still generates a pseudo run');
      assert.equal(run.text, 'none');
      assert.ok(plans[0].items.some((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before'));
    } finally {
      closeHandle(handle);
    }
  }
});

test('content none/normal, display:none pseudo and display:none origin suppress pseudo boxes and paint', async () => {
  const cases = [
    {
      css: ['.card::before { content: none; display: block; width: 50px; height: 10px; background: #ff0000; }'],
      html: '<div class="card"><div class="kid"></div></div>',
      backgroundCount: 2,
    },
    {
      css: ['.card::before { content: normal; display: block; width: 50px; height: 10px; background: #ff0000; }'],
      html: '<div class="card"><div class="kid"></div></div>',
      backgroundCount: 2,
    },
    {
      css: ['.card::before { content: "A"; display: none; width: 50px; height: 10px; background: #ff0000; }'],
      html: '<div class="card"><div class="kid"></div></div>',
      backgroundCount: 2,
    },
    {
      css: ['.card { display: none; }', '.card::before { content: "A"; display: block; background: #ff0000; }'],
      html: '<div class="card"><div class="kid"></div></div>',
      backgroundCount: 0,
    },
  ];
  for (const testCase of cases) {
    const { handle } = build({
      html: testCase.html,
      cssTexts: [
        '.card { width: 200px; background: #111111; }',
        '.kid { width: 40px; height: 20px; background: #222222; }',
        ...testCase.css,
      ],
    });
    try {
      await handle.ready;
      const plans = capturePlans(handle);
      const result = handle.renderFrame(10);
      assert.equal(result.rendered, true, result.error || 'frame failed');
      const plan = plans[0];
      assert.equal(plan.items.some((item) => item.pseudo !== undefined), false, JSON.stringify(testCase.css));
      assert.equal(plan.boxes.some((box) => box.pseudo !== undefined), false);
      assert.equal(plan.textRuns.some((run) => run.pseudo !== undefined), false);
      const backgrounds = plan.items.filter((item) => item.kind === RENDER_KIND.BOX && item.role === 'background');
      assert.equal(backgrounds.length, testCase.backgroundCount, JSON.stringify(testCase.css));
      if (testCase.backgroundCount === 2) {
        assertRect(backgrounds[1].rect, [0, 0, 40, 20], 1e-4, 'kid unaffected by suppressed pseudo');
      }
    } finally {
      closeHandle(handle);
    }
  }
});

test('unsupported content functions produce an empty-content pseudo box with no text or placeholder', async () => {
  const { handle } = build({
    html: '<div class="card" data-tag="x"></div>',
    cssTexts: [
      '.card { width: 200px; background: #111111; }',
      '.card::before { content: attr(data-tag); display: block; width: 30px; height: 12px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'explicit-size pseudo box still generated for unsupported content');
    assertRect(before.rect, [0, 0, 30, 12]);
    assert.equal(plans[0].items.some((item) => item.role === 'pseudo-content'), false);
    assert.equal(plans[0].textRuns.some((run) => run.pseudo !== undefined), false);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo boxes resolve auto margins through the kernel pseudo side record', async () => {
  const { gl, handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 80px; height: 20px; margin: 0 auto; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const before = pseudoBg(plans[0], '::before');
    assertRect(before.rect, [60, 0, 80, 20], 1e-4, 'pseudo centered by auto margins');
    const red = decodeDrawInstances(gl).find((instance) => colorMatches(instance.color, [1, 0, 0, 1], 0.01));
    assertClose(assert, red.posSize[0], 60);
    assertClose(assert, red.posSize[2], 80);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo boxes participate in flex origins as first and last flex items', async () => {
  const { handle } = build({
    html: '<div class="f"><div class="kid"></div></div>',
    cssTexts: [
      '.f { display: flex; width: 300px; }',
      '.kid { width: 50px; height: 20px; background: #0000ff; }',
      '.f::before { content: ""; display: block; width: 40px; height: 20px; background: #ff0000; }',
      '.f::after { content: ""; display: block; width: 30px; height: 20px; background: #00ff00; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const plan = plans[0];
    const before = pseudoBg(plan, '::before');
    const after = pseudoBg(plan, '::after');
    const kid = plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && !item.pseudo && item.nodeId !== plan.boxes[0].nodeId);
    assertRect(before.rect, [0, 0, 40, 20], 1e-4, '::before flex item');
    assertRect(kid.rect, [40, 0, 50, 20], 1e-4, 'kid between pseudos');
    assertRect(after.rect, [90, 0, 30, 20], 1e-4, '::after flex item');
    assert.deepEqual(plan.items.filter((item) => item.kind === RENDER_KIND.BOX).map((item) => item.pseudo || null), ['::before', null, '::after']);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo computed box carries clip/filter/backdrop/font-variant-numeric and pseudo backdrop item reaches composite', async () => {
  const compositeCtxs = [];
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 80px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 40px; height: 20px; background: #ff0000;'
        + ' clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%); filter: blur(2px) brightness(1.1);'
        + ' backdrop-filter: blur(3px); font-variant-numeric: tabular-nums; }',
    ],
    composite: { composite(ctx) { compositeCtxs.push(ctx); } },
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    const card = handle.doc.querySelector('.card');
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'pseudo background item emitted');
    assertRect(before.rect, [0, 0, 40, 20]);

    // Kernel pseudo side record (computed box channel) carries the same
    // extras the retired JS getBoxExtras used to deliver.
    const box = handle.styleResolver.getComputedBox(card, '::before');
    assert.ok(box, 'kernel computed box for ::before');
    assert.equal(box.clipPath.type, 'polygon');
    assert.equal(box.clipPath.points.length, 4);
    assert.deepEqual(box.filter.map((step) => step.type), ['blur', 'brightness']);
    assertClose(assert, box.filter[0].value, 2, 1e-5);
    assertClose(assert, box.filter[1].value, 1.1, 1e-5);
    assert.deepEqual(box.backdropFilter, [{ type: 'blur', value: 3 }]);
    assert.deepEqual(box.fontVariantNumeric, ['tabular-nums']);

    const blurItem = compositeCtxs[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'pseudo backdrop-blur item reaches composite plan');
    assert.equal(blurItem.pseudo, '::before');
    assertRect(blurItem.rect, [0, 0, 40, 20]);
    // The kernel packs the blur radius into aExtra[0] and mirrors the decoded
    // backdrop descriptor (blur + kernel-resolved clip geometry) on
    // plan.backdropBlurs.
    assert.equal(blurItem.extra[0], 3, 'kernel backdrop item carries blur radius in aExtra[0]');
    const mirror = compositeCtxs[0].plan.backdropBlurs.find((entry) => entry.nodeId === blurItem.nodeId);
    assert.ok(mirror, 'backdrop blur mirror emitted for the pseudo item');
    assert.equal(mirror.blur, 3);
    assert.deepEqual(mirror.bounds, [0, 0, 40, 20]);
    assert.ok(mirror.resolvedClipPath && mirror.resolvedClipPath.type === 'polygon', 'kernel resolved clip geometry rides the mirror');
    assert.equal(plans[0].items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false, 'renderer draw view skips pseudo backdrop items');
  } finally {
    closeHandle(handle);
  }
});

test('no pseudo rules report no pseudo elements and leave plans free of pseudo fields', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 60px; background: #111111; }',
      '.kid { width: 40px; height: 20px; background: #222222; }',
    ],
  });
  try {
    await handle.ready;
    const resolver = handle.styleResolver;
    assert.deepEqual(resolver.pseudoElementNames, [], 'kernel reports no pseudo rules');
    assert.deepEqual(resolver.getPseudoRules(), [], 'kernel pseudo rule table is empty');
    const card = handle.doc.querySelector('.card');
    assert.equal(resolver.resolvePseudo(card, '::before', { viewport: { width: 300, height: 200 } }), null, 'no pseudo row without rules');
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(JSON.stringify(plans[0]).includes('"pseudo"'), false);
    assert.equal(plans[0].items.length, 2);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo rules are fixed at construction: a later assembly with a pseudo rule paints the pseudo box', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(plans[0].items.some((item) => item.pseudo), false);
    // Kernel rules are APR1 bytes fixed at construction; the retired JS
    // setRules channel is omitted from the kernel view (fail-closed).
    assert.equal(typeof handle.styleResolver.setRules, 'undefined', 'kernel view omits setRules');
  } finally {
    closeHandle(handle);
  }

  const { handle: withPseudo } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await withPseudo.ready;
    const plans = capturePlans(withPseudo);
    const second = withPseudo.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'second frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'pseudo painted from kernel pseudo rule');
    assertRect(before.rect, [0, 0, 50, 10]);
    const kid = plans[0].items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && !item.pseudo && item.nodeId !== before.nodeId && item.nodeId !== plans[0].boxes[0].nodeId);
    assertRect(kid.rect, [0, 10, 20, 20], 1e-4, 'kid pushed down once pseudo exists');
  } finally {
    closeHandle(withPseudo);
  }
});

test('content:none pseudo keeps element-only layout; kernel view omits retired getBoxExtras', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
      '.card::before { content: none; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    // The kernel view omits the retired JS BoxExtras channel, so the assembly
    // installs no legacy extras provider.
    assert.equal(typeof handle.styleResolver.getBoxExtras, 'undefined', 'kernel view omits getBoxExtras');
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(plans[0].items.some((item) => item.pseudo !== undefined), false, 'content:none suppresses pseudo paint');
    const card = handle.doc.querySelector('.card');
    const kid = handle.doc.querySelector('.kid');
    const layout = handle.runtime.layoutBoxes();
    assertClose(assert, layout.get(kid).y, 0, 1e-4, 'kid returns to element-only y=0');
    assertClose(assert, layout.get(card).h, 40, 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('layoutEngine layoutPseudos and direct layoutTree expose kernel-backed pseudo boxes', async () => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 60px; height: 20px; background: #ff0000; margin-left: 10px; }',
    ],
  });
  try {
    await handle.ready;
    const viewport = { width: 300, height: 200 };
    const card = handle.doc.querySelector('.card');
    const pseudos = handle.layoutEngine.layoutPseudos(handle.root, { viewport });
    assert.equal(pseudos instanceof Map, true);
    assert.equal(pseudos.size, 1);
    const box = lookupPseudoBox(pseudos, card, '::before');
    assert.ok(box, 'layoutPseudos exposes ::before box');
    assertRect([box.x, box.y, box.w, box.h], [10, 0, 60, 20]);
    const direct = handle.layoutEngine.layoutTree(handle.root, { viewport });
    assert.equal(direct.pseudos instanceof Map, true);
    const directBox = lookupPseudoBox(direct.pseudos, card, '::after');
    assert.equal(directBox, null);
    assertRect((() => {
      const b = lookupPseudoBox(direct.pseudos, card, '::before');
      return [b.x, b.y, b.w, b.h];
    })(), [10, 0, 60, 20]);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const before = pseudoBg(plans[0], '::before');
    assertRect(before.rect, [10, 0, 60, 20]);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo paint order follows sibling z-index ordering around origin children', async () => {
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { position: relative; width: 200px; height: 60px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; position: absolute; left: 0; top: 0; width: 10px; height: 10px; z-index: 2; background: #ff0000; }',
      '.card::after { content: ""; display: block; position: absolute; left: 0; top: 0; width: 10px; height: 10px; z-index: -1; background: #00ff00; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const sequence = plans[0].items
      .filter((item) => item.kind === RENDER_KIND.BOX && item.role === 'background')
      .map((item) => item.pseudo || 'element');
    assert.equal(sequence[0], 'element', 'origin background paints first');
    assert.ok(sequence.indexOf('::after') < sequence.indexOf('element', 1), 'negative z pseudo paints before zero-z child');
    assert.ok(sequence.indexOf('::before') > sequence.indexOf('element', 1), 'positive z pseudo paints after zero-z child');
  } finally {
    closeHandle(handle);
  }
});

test('pseudo elements recompute on dirty frames and reproduce identical frames when unchanged', async () => {
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const first = pseudoBg(plans[0], '::before');
    assertRect(first.rect, [0, 0, 50, 10]);
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    assert.equal(handle.renderFrame(20).rendered, true);
    const second = pseudoBg(plans[1], '::before');
    assert.deepEqual(second.rect, first.rect);
    assert.deepEqual(second.color, first.color);
  } finally {
    closeHandle(handle);
  }

  // Kernel rules are fixed APR1 bytes: the changed-pseudo case is exercised on
  // a fresh kernel assembly (the retired JS setRules channel is omitted).
  const { handle: changed } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 70px; height: 12px; background: #00ff00; }',
    ],
  });
  try {
    await changed.ready;
    const plans = capturePlans(changed);
    assert.equal(changed.renderFrame(30).rendered, true);
    const third = pseudoBg(plans[0], '::before');
    assertRect(third.rect, [0, 0, 70, 12]);
    assert.equal(colorMatches(third.color, [0, 1, 0, 1], 0.01), true);
  } finally {
    closeHandle(changed);
  }
});

test('explicit layoutOptions getPseudoStyle/getPseudoContent drive layout geometry with kernel-owned paint row', async () => {
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
    { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
    {
      selector: '.card::before',
      declarations: { content: '""', display: 'block', width: '50px', height: '20px', 'background-color': '#ff0000' },
    },
  ]);
  const layoutOptions = {
    getPseudoStyle(node, pseudo) {
      if (pseudo !== '::before') return null;
      return external.resolvePseudo(node, pseudo, { viewport });
    },
    getPseudoContent(node, pseudo) {
      return pseudo === '::before' ? '""' : undefined;
    },
  };
  const { handle } = build({
    html: '<div class="card"><div class="kid"></div></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.kid { width: 20px; height: 20px; background: #222222; }',
      '.card::before { content: ""; display: block; width: 10px; height: 10px; background: #0000ff; }',
    ],
    layoutOptions,
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'explicit pseudo hook box painted');
    assertRect(before.rect, [0, 0, 50, 20], 1e-4, 'explicit hook width/height win over kernel rule');
    // Kernel mode stages the paint row from the kernel pseudo style (the
    // explicit hook drives layout box + descriptor dimensions); the painted
    // color is the kernel-resolved #0000ff rule, not the hook's #ff0000.
    assert.equal(colorMatches(before.color, [0, 0, 1, 1], 0.02), true, 'kernel pseudo row owns the painted color');
    const kid = plans[0].items.find((item) => item.kind === RENDER_KIND.BOX
      && item.role === 'background'
      && !item.pseudo
      && item.nodeId !== plans[0].boxes[0].nodeId);
    assertRect(kid.rect, [0, 20, 20, 20], 1e-4, 'layout flowed around explicit pseudo box');
  } finally {
    closeHandle(handle);
    external.dispose();
  }
});

test('explicit getPseudoBox descriptor drives layout and paint, and null getPseudoStyle suppresses pseudo paint', async () => {
  const viewport = { width: 300, height: 200 };
  const external = createKernelTestHarness([
    { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
    {
      selector: '.card::before',
      declarations: { content: '""', display: 'block', width: '40px', height: '10px', 'background-color': '#00ff00' },
    },
  ]);
  {
    const { handle } = build({
      html: '<div class="card"></div>',
      cssTexts: [
        '.card { width: 200px; height: 40px; background: #111111; }',
      ],
      layoutOptions: {
        getPseudoBox(node, pseudo) {
          if (pseudo !== '::before') return null;
          return { style: external.resolvePseudo(node, pseudo, { viewport }), content: '""' };
        },
      },
    });
    try {
      await handle.ready;
      const plans = capturePlans(handle);
      const result = handle.renderFrame(10);
      assert.equal(result.rendered, true, result.error || 'frame failed');
      const before = pseudoBg(plans[0], '::before');
      assert.ok(before, 'getPseudoBox descriptor painted');
      assertRect(before.rect, [0, 0, 40, 10]);
      assert.equal(colorMatches(before.color, [0, 1, 0, 1], 0.02), true);
    } finally {
      closeHandle(handle);
    }
  }
  {
    const { handle } = build({
      html: '<div class="card"><div class="kid"></div></div>',
      cssTexts: [
        '.card { width: 200px; height: 40px; background: #111111; }',
        '.kid { width: 20px; height: 20px; background: #222222; }',
        '.card::before { content: ""; display: block; width: 50px; height: 20px; background: #ff0000; }',
      ],
      layoutOptions: { getPseudoStyle: () => null },
    });
    try {
      await handle.ready;
      const plans = capturePlans(handle);
      const result = handle.renderFrame(10);
      assert.equal(result.rendered, true, result.error || 'frame failed');
      assert.equal(plans[0].items.some((item) => item.pseudo !== undefined), false, 'explicit null hook suppresses pseudo paint');
      const layoutBoxes = handle.runtime.layoutBoxes();
      assertClose(assert, layoutBoxes.get(handle.doc.querySelector('.kid')).y, 0, 1e-4, 'kid stays at y=0 without pseudo');
    } finally {
      closeHandle(handle);
    }
  }
  external.dispose();
});

test('pseudo bridge stays linear on 1000 pseudo origins (bounded duration)', async () => {
  let html = '<div class="list">';
  for (let i = 0; i < 1000; i += 1) html += '<div class="item"></div>';
  html += '</div>';
  const { handle } = build({
    viewport: { width: 1000, height: 600, dpr: 1 },
    html,
    cssTexts: [
      '.list { width: 1000px; }',
      '.item { width: 5px; height: 5px; background: #222222; }',
      '.item::before { content: ""; display: block; width: 2px; height: 1px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    assert.deepEqual(handle.styleResolver.pseudoElementNames, ['::before']);
    const plans = capturePlans(handle);
    const started = Date.now();
    const result = handle.renderFrame(10);
    const elapsedMs = Date.now() - started;
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const items = plans[0].items;
    assert.equal(items.filter((item) => item.pseudo === '::before').length, 1000);
    assert.ok(items.length >= 2000, 'each item paints its own background plus the pseudo background');
    // ADR-032 wall-clock guard: unchanged threshold, not a logic assertion.
    assert.ok(elapsedMs < 5000, `1000 pseudo boxes rendered in ${elapsedMs}ms (guard 5000ms)`);
  } finally {
    closeHandle(handle);
  }
});
