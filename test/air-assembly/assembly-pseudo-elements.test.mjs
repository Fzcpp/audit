import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
  createPseudoElementsFromLayout,
  isPseudoLayoutNode,
  normalizePseudoName,
} from '../../src/air-assembly/pseudo-elements.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { lookupPseudoBox } from '../../src/air-layout/js-layout.mjs';
import {
  assertClose,
  buildTestTtf,
  colorMatches,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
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
    assert.equal(glyph.text, 'A');
    const card = handle.doc.querySelector('.card');
    const run = plan.textRuns.find((entry) => entry.pseudo === '::before');
    assert.ok(run, 'plan.textRuns carries the pseudo run');
    assert.equal(run.text, 'A');
    assert.equal(run.nodeId, card.nodeId);
    assert.equal(run.glyphCount >= 1, true);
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

test('pseudo boxes resolve auto margins through the resolver pseudo side record', async () => {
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

test('pseudo box extras flow through resolver getBoxExtras as pseudoBoxExtrasOf', async () => {
  const compositeCtxs = [];
  const compositeEvents = [];
  const drawOrder = [];
  const compositeHook = {
    snapshot(ctx) {
      drawOrder.push('snapshot');
      compositeEvents.push({
        t: 'snapshot',
        phase: ctx.phase,
        nodeIds: (ctx.backdropItems || []).map((b) => b.item.nodeId),
        filterItems: (ctx.filterItems || []).length,
      });
      return { ok: true };
    },
    composite(ctx) {
      drawOrder.push('composite');
      compositeEvents.push({ t: 'composite', phase: ctx.phase });
      compositeCtxs.push(ctx);
    },
  };
  const { handle } = build({
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 80px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 40px; height: 20px; background: #ff0000;'
        + ' clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%); filter: blur(2px) brightness(1.1);'
        + ' backdrop-filter: blur(3px); font-variant-numeric: tabular-nums; }',
    ],
    composite: compositeHook,
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    const renderer = handle.renderer;
    const capturedDraw = renderer.drawPlan;
    renderer.drawPlan = function recordDraw(input, packed, ctx) {
      drawOrder.push(`draw:${input.count}`);
      return capturedDraw.call(renderer, input, packed, ctx);
    };
    const card = handle.doc.querySelector('.card');
    const calls = [];
    const resolver = handle.styleResolver;
    const originalGetBoxExtras = resolver.getBoxExtras.bind(resolver);
    resolver.getBoxExtras = (node, pseudo) => {
      calls.push([node, pseudo]);
      return originalGetBoxExtras(node, pseudo);
    };
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const before = pseudoBg(plans[0], '::before');
    assert.ok(before, 'pseudo background item emitted');
    assert.equal(before.clipPath.type, 'polygon');
    assert.equal(before.clipPath.points.length, 4);
    assert.deepEqual(before.filter, [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }]);
    assert.deepEqual(before.backdropFilter, [{ type: 'blur', value: 3 }]);
    assert.deepEqual(before.fontVariantNumeric, ['tabular-nums']);
    assert.equal(calls.some(([node, pseudo]) => node === card && pseudo === '::before'), true, 'getBoxExtras consulted with (origin, pseudo)');
    const fullPlan = compositeCtxs[0].plan;
    const blurItem = fullPlan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'pseudo backdrop-blur item reaches composite plan');
    assert.equal(blurItem.pseudo, '::before');
    assert.equal(blurItem.blur, 3);
    assertRect(blurItem.rect, [0, 0, 40, 20]);
    assert.equal(plans[0].items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false, 'renderer draw view skips pseudo backdrop items');
    const backdropIdx = fullPlan.items.indexOf(blurItem);
    const pseudoBgIdx = fullPlan.items.indexOf(before);
    assert.ok(backdropIdx >= 0 && pseudoBgIdx > backdropIdx, 'pseudo backdrop item precedes the pseudo background in the plan');
    const pseudoDrawOffset = fullPlan.items
      .slice(0, pseudoBgIdx)
      .filter((item) => item.kind !== RENDER_KIND.BACKDROP_BLUR && item.role !== 'filter' && item.role !== 'group-open' && item.role !== 'group-close')
      .length;
    const backdropSnapshots = compositeEvents.filter((e) => e.t === 'snapshot' && e.nodeIds.length > 0);
    assert.equal(backdropSnapshots.length, 1, 'one backdrop snapshot for the pseudo backdrop item');
    assert.equal(backdropSnapshots[0].phase, 'pre-draw-snapshot');
    assert.deepEqual(backdropSnapshots[0].nodeIds, [card.nodeId]);
    const compositeEventsOnly = compositeEvents.filter((e) => e.t === 'composite');
    assert.equal(compositeEventsOnly.length, 1);
    assert.equal(compositeEventsOnly[0].phase, 'pre-draw-snapshot');
    const filterSnapshots = compositeEvents.filter((e) => e.t === 'snapshot' && e.nodeIds.length === 0);
    assert.equal(filterSnapshots.length, 1, 'trailing pseudo filter segment carries its filter item through a filter-only snapshot');
    assert.equal(filterSnapshots[0].filterItems, 1);
    const snapAt = drawOrder.indexOf('snapshot');
    const compAt = drawOrder.indexOf('composite');
    assert.ok(snapAt > 0 && compAt > snapAt, `snapshot then composite ran in the pre-draw segment: ${JSON.stringify(drawOrder)}`);
    assert.ok(
      drawOrder.slice(0, snapAt).filter((entry) => entry.startsWith('draw:'))
        .every((entry) => Number(entry.slice(5)) <= pseudoDrawOffset),
      'draws before the snapshot stay in the below-pseudo range',
    );
    assert.ok(
      drawOrder.slice(compAt + 1).some((entry) => entry.startsWith('draw:') && Number(entry.slice(5)) > pseudoDrawOffset),
      'pseudo own background draws after the pre-draw snapshot/composite',
    );
  } finally {
    closeHandle(handle);
  }
});

test('no pseudo rules skip pseudo resolver hooks entirely and leave plans free of pseudo fields', async () => {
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
    let resolvePseudoCalls = 0;
    let getPseudoRulesCalls = 0;
    resolver.resolvePseudo = () => {
      resolvePseudoCalls += 1;
      return null;
    };
    resolver.getPseudoRules = () => {
      getPseudoRulesCalls += 1;
      return [];
    };
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(resolvePseudoCalls, 0, 'no pseudo resolution without pseudo rules');
    assert.equal(getPseudoRulesCalls, 0, 'empty rule check uses the resolver side table without allocating');
    assert.equal(JSON.stringify(plans[0]).includes('"pseudo"'), false);
    assert.equal(plans[0].items.length, 2);
  } finally {
    closeHandle(handle);
  }
});

test('pseudo rules added after construction activate pseudo layout and paint on the next dirty frame', async () => {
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
    handle.styleResolver.setRules([
      { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
      { selector: '.kid', declarations: { width: '20px', height: '20px', 'background-color': '#222222' } },
      {
        selector: '.card::before',
        declarations: { content: '""', display: 'block', width: '50px', height: '10px', 'background-color': '#ff0000' },
      },
    ]);
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'second frame failed');
    const before = pseudoBg(plans[1], '::before');
    assert.ok(before, 'pseudo appears after rules are added');
    assertRect(before.rect, [0, 0, 50, 10]);
    const kid = plans[1].items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && !item.pseudo && item.nodeId !== before.nodeId && item.nodeId !== plans[1].boxes[0].nodeId);
    assertRect(kid.rect, [0, 10, 20, 20], 1e-4, 'kid pushed down once pseudo exists');
  } finally {
    closeHandle(handle);
  }
});

test('resolver losing pseudo APIs falls back to the element-only layout and clears stale pseudo paint', async () => {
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
    handle.styleResolver.resolvePseudo = undefined;
    handle.styleResolver.getPseudoContent = undefined;
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    const second = handle.renderFrame(20);
    assert.equal(second.rendered, true, second.error || 'second frame failed');
    assert.equal(plans[1].items.some((item) => item.pseudo !== undefined), false, 'stale pseudo descriptors cleared');
    const card = handle.doc.querySelector('.card');
    const kid = handle.doc.querySelector('.kid');
    const layout = handle.runtime.layoutBoxes();
    assertClose(assert, layout.get(kid).y, 0, 1e-4, 'kid returns to legacy y=0');
    assertClose(assert, layout.get(card).h, 40, 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('layoutEngine layoutPseudos and direct layoutTree expose resolver-backed pseudo boxes', async () => {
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
    const getStyleRecord = (node) => handle.styleResolver.resolveNode(node, { viewport });
    const card = handle.doc.querySelector('.card');
    const pseudos = handle.layoutEngine.layoutPseudos(handle.root, { viewport, getStyleRecord });
    assert.equal(pseudos instanceof Map, true);
    assert.equal(pseudos.size, 1);
    const box = lookupPseudoBox(pseudos, card, '::before');
    assert.ok(box, 'layoutPseudos exposes ::before box');
    assertRect([box.x, box.y, box.w, box.h], [10, 0, 60, 20]);
    const direct = handle.layoutEngine.layoutTree(handle.root, { viewport, getStyleRecord });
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

test('pseudo elements recompute on dirty style changes and reproduce identical frames when unchanged', async () => {
  const html = '<div class="card"></div>';
  const { handle } = build({
    html,
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: ""; display: block; width: 50px; height: 10px; background: #ff0000; }',
    ],
  });
  try {
    await handle.ready;
    const plans = capturePlans(handle);
    await handle.ready;
    assert.equal(handle.renderFrame(10).rendered, true);
    const first = pseudoBg(plans[0], '::before');
    assertRect(first.rect, [0, 0, 50, 10]);
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    assert.equal(handle.renderFrame(20).rendered, true);
    const second = pseudoBg(plans[1], '::before');
    assert.deepEqual(second.rect, first.rect);
    assert.deepEqual(second.color, first.color);
    handle.styleResolver.setRules([
      { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
      {
        selector: '.card::before',
        declarations: { content: '""', display: 'block', width: '70px', height: '12px', 'background-color': '#00ff00' },
      },
    ]);
    handle.runtime.handleDirty([{ node: handle.root, mask: null }]);
    assert.equal(handle.renderFrame(30).rendered, true);
    const third = pseudoBg(plans[2], '::before');
    assertRect(third.rect, [0, 0, 70, 12]);
    assert.equal(colorMatches(third.color, [0, 1, 0, 1], 0.01), true);
  } finally {
    closeHandle(handle);
  }
});

test('explicit layoutOptions getPseudoStyle/getPseudoContent drive layout and paint over resolver rules', async () => {
  const external = new StyleResolver();
  external.setRules([
    { selector: '.card', declarations: { width: '200px', height: '40px', 'background-color': '#111111' } },
    {
      selector: '.card::before',
      declarations: { content: '""', display: 'block', width: '50px', height: '20px', 'background-color': '#ff0000' },
    },
  ]);
  const layoutOptions = {
    getPseudoStyle(node, pseudo) {
      if (pseudo !== '::before') return null;
      return external.resolvePseudo(node, pseudo, { viewport: { width: 300, height: 200 } });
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
    assertRect(before.rect, [0, 0, 50, 20], 1e-4, 'explicit hook width/height win over resolver rule');
    assert.equal(colorMatches(before.color, [1, 0, 0, 1], 0.02), true, 'explicit hook background wins');
    const kid = plans[0].items.find((item) => item.kind === RENDER_KIND.BOX
      && item.role === 'background'
      && !item.pseudo
      && item.nodeId !== plans[0].boxes[0].nodeId);
    assertRect(kid.rect, [0, 20, 20, 20], 1e-4, 'layout flowed around explicit pseudo box');
  } finally {
    closeHandle(handle);
  }
});

test('explicit getPseudoBox descriptor drives layout and paint, and null getPseudoStyle suppresses resolver pseudos', async () => {
  const external = new StyleResolver();
  external.setRules([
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
          return { style: external.resolvePseudo(node, pseudo, { viewport: { width: 300, height: 200 } }), content: '""' };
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
      assert.equal(plans[0].items.some((item) => item.pseudo !== undefined), false, 'explicit null hook suppresses resolver pseudo paint');
      const layoutBoxes = handle.runtime.layoutBoxes();
      assertClose(assert, layoutBoxes.get(handle.doc.querySelector('.kid')).y, 0, 1e-4, 'kid stays at y=0 without pseudo');
    } finally {
      closeHandle(handle);
    }
  }
});

test('pseudo bridge stays linear on 1000 pseudo origins (bounded resolver calls and duration)', async () => {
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
    const resolver = handle.styleResolver;
    let resolvePseudoCalls = 0;
    let getPseudoContentCalls = 0;
    let getMarginAutoCalls = 0;
    const originalResolvePseudo = resolver.resolvePseudo.bind(resolver);
    const originalGetPseudoContent = resolver.getPseudoContent.bind(resolver);
    const originalGetMarginAuto = resolver.getMarginAuto.bind(resolver);
    resolver.resolvePseudo = (...args) => {
      resolvePseudoCalls += 1;
      return originalResolvePseudo(...args);
    };
    resolver.getPseudoContent = (...args) => {
      getPseudoContentCalls += 1;
      return originalGetPseudoContent(...args);
    };
    resolver.getMarginAuto = (...args) => {
      getMarginAutoCalls += 1;
      return originalGetMarginAuto(...args);
    };
    const plans = capturePlans(handle);
    const started = Date.now();
    const result = handle.renderFrame(10);
    const elapsedMs = Date.now() - started;
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const items = plans[0].items;
    assert.equal(items.filter((item) => item.pseudo === '::before').length, 1000);
    assert.ok(items.length >= 2000, 'each item paints its own background plus the pseudo background');
    assert.ok(resolvePseudoCalls <= 4 * 1002, `resolvePseudo calls ${resolvePseudoCalls} must stay linear`);
    assert.ok(getPseudoContentCalls <= 2 * 1002, `getPseudoContent calls ${getPseudoContentCalls} must stay linear`);
    assert.ok(getMarginAutoCalls <= 2 * 1002 + 8, `getMarginAuto calls ${getMarginAutoCalls} must stay linear`);
    assert.ok(elapsedMs < 5000, `1000 pseudo boxes rendered in ${elapsedMs}ms (guard 5000ms)`);
  } finally {
    closeHandle(handle);
  }
});
