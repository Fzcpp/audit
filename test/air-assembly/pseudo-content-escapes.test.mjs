import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
} from '../../src/air-assembly/pseudo-elements.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';
import { lookupPseudoBox } from '../../src/air-layout/rust-layout.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildTestTtf,
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
} from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseCssContent = (text) => VALUE_CORE_ADAPTER.parseCssContent(text);

const WASM = readFontShaperWasm();
const FONT_CPS = [32, 65, 86, 97, 98, 110, 111, 101, 50, 0x2713, 0x2605, 0x25b6, 0x1f512, 0x1f600, 0x2022];
const TEXT_TTF = buildTestTtf({
  codePoints: FONT_CPS,
  advances: FONT_CPS.map(() => 600),
});
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};

function build(options = {}) {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: options.fontBytes,
    html: options.html === undefined ? '' : options.html,
    precompiledRules: bakeCssTextsToPrecompiledTable(cssTexts).bytes,
    unifiedCore: UNIFIED_CORE_V5,
    renderPlanMode: 'kernel',
    layoutOptions: options.layoutOptions,
  });
  return { gl, handle };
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

function codePointsOf(text) {
  return [...text].map((ch) => ch.codePointAt(0));
}

async function renderPseudoRun(cssContent, { attrs = '', fontBytes } = {}) {
  const { handle } = build({
    fontBytes,
    html: `<div class="card" ${attrs}></div>`,
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      `.card::before { content: ${cssContent}; display: inline-block; font-size: 20px; }`,
    ],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const plan = plans[0];
    const run = plan.textRuns.find((entry) => entry.pseudo === '::before');
    return { handle, plan, run, plans };
  } catch (error) {
    closeHandle(handle);
    throw error;
  }
}

test('resolver decodes CSS hex escapes including the optional whitespace terminator', () => {
  const cases = [
    ['"\\2713"', '\u2713'],
    ['"\\2605"', '\u2605'],
    ['"\\25B6"', '\u25B6'],
    ['"\\1F512"', '\u{1F512}'],
    ['"\\1F600"', '\u{1F600}'],
    ['"\\1F600 "', '\u{1F600}'],
    ['"\\2713 2"', '\u27132'],
    ['"\\41 42"', 'A42'],
    ['"\\2022 "', '\u2022'],
    ['"\\41" "x"', 'Ax'],
    ["'\\2713'", '\u2713'],
  ];
  for (const [raw, text] of cases) {
    const info = parseCssContent(raw);
    assert.ok(info, `parseCssContent(${raw}) must succeed`);
    assert.equal(info.kind, 'string', raw);
    assert.equal(info.raw, raw, raw);
    assert.equal(info.text, text, raw);
  }
  // The terminator space is consumed, never merged into the hex digits:
  // "\1F600 " must not become U+1F6000 and "\41 2" must not become U+0412.
  assert.deepEqual(codePointsOf(parseCssContent('"\\1F600 "').text), [0x1f600]);
  assert.deepEqual(codePointsOf(parseCssContent('"\\41 2"').text), [0x41, 0x32]);
  assert.deepEqual(codePointsOf(parseCssContent('"\\1F512"').text), [0x1f512]);
});

test('resolver decodes backslash-newline continuations and escaped quotes/backslashes', () => {
  assert.equal(parseCssContent('"a\\\nb"').text, 'ab');
  assert.equal(parseCssContent('"a\\"b"').text, 'a"b');
  assert.equal(parseCssContent('"a\\\\"').text, 'a\\');
  assert.equal(parseCssContent('"\\""').text, '"');
});

test('resolver keeps none/normal keywords, empty string and attr() families distinct', () => {
  assert.deepEqual(parseCssContent('none'), { kind: 'none', raw: 'none', text: '', unsupported: [] });
  assert.deepEqual(parseCssContent('normal'), { kind: 'normal', raw: 'normal', text: '', unsupported: [] });
  assert.deepEqual(parseCssContent('""'), { kind: 'string', raw: '""', text: '', unsupported: [] });
  assert.deepEqual(parseCssContent('"none"'), { kind: 'string', raw: '"none"', text: 'none', unsupported: [] });
  for (const raw of ['attr(data-label)', 'attr(data-x, "default")', '"a" attr(data-x) "b"']) {
    const info = parseCssContent(raw);
    assert.equal(info.kind, 'unsupported', raw);
    assert.equal(info.text, '', raw);
    assert.deepEqual(info.unsupported, ['attr'], raw);
  }
});

test('adapters pass CSS escape literals through verbatim for single decode downstream', () => {
  const icons = [
    ['"\\2713"', '\u2713'],
    ['"\\2605"', '\u2605'],
    ['"\\25B6"', '\u25B6'],
    ['"\\1F512"', '\u{1F512}'],
    ['"\\1F600 "', '\u{1F600}'],
    ['"\\41 2"', 'A2'],
  ];
  for (const [raw, text] of icons) {
    const info = parseCssContent(raw);
    assert.equal(adaptPseudoContentForLayout(info), raw, `layout ${raw}`);
    assert.equal(adaptPseudoContentForPaint(info), raw, `paint ${raw}`);
    assert.equal(info.text, text, raw);
  }
  // Quoted keywords stay literal: "none" is text, bare none suppresses.
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"none"', text: 'none' }), '"none"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"none"', text: 'none' }), '"none"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '""', text: '' }), '""');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '""', text: '' }), '""');
  assert.equal(adaptPseudoContentForLayout(null), 'none');
  assert.equal(adaptPseudoContentForPaint(null), '');
});

test('adapters yield no text for attr() and multi-part attr() content', () => {
  for (const raw of ['attr(data-label)', 'attr(data-x, "default")', '"a" attr(data-x) "b"']) {
    const info = parseCssContent(raw);
    assert.equal(info.kind, 'unsupported', raw);
    assert.equal(adaptPseudoContentForLayout(info), '', `layout ${raw}`);
    assert.equal(adaptPseudoContentForPaint(info), '', `paint ${raw}`);
  }
  // A custom resolver returning kind:'string' with a bare attr() must not leak either.
  const forged = { kind: 'string', raw: 'attr(data-x)', text: 'SHOULD_NOT_LEAK' };
  assert.equal(adaptPseudoContentForLayout(forged), '');
  assert.equal(adaptPseudoContentForPaint(forged), '');
  // Quoted function names are literal text in both adapters.
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"attr(x)"', text: 'attr(x)' }), '"attr(x)"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"attr(x)"', text: 'attr(x)' }), '"attr(x)"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"url(x)"', text: 'url(x)' }), '"url(x)"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"url(x)"', text: 'url(x)' }), '"url(x)"');
});

test('adapters keep quoted counter text literal while bare counter() uses resolved text', () => {
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"counter(x)"', text: 'counter(x)' }), '"counter(x)"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"counter(x)"', text: 'counter(x)' }), '"counter(x)"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"encounter(x)"', text: 'encounter(x)' }), '"encounter(x)"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"encounter(x)"', text: 'encounter(x)' }), '"encounter(x)"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: 'counter(rank)', text: '3' }), '"3"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: 'counter(rank)', text: '3' }), '3');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"n=" counter(rank)', text: 'n=3' }), '"n=3"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', raw: '"n=" counter(rank)', text: 'n=3' }), 'n=3');
  // Existing counter contract from m898 stays intact.
  const counterInfo = { kind: 'string', raw: 'counter(rank)', text: '1', unsupported: [] };
  assert.equal(adaptPseudoContentForLayout(counterInfo), '"1"');
  assert.equal(adaptPseudoContentForPaint(counterInfo), '1');
});

test('adapters re-quote decoded text fallback without inventing escapes', () => {
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: 'none' }), '"none"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: '\u2713' }), '"\u2713"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: '\u{1F512}' }), '"\u{1F512}"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', text: '\\2713' }), '"\\\\2713"');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', text: '\u2713' }), '\u2713');
  assert.equal(adaptPseudoContentForPaint({ kind: 'string', text: '\u{1F512}' }), '\u{1F512}');
});

test('end-to-end: CSS escape icons paint as single decoded code points', async () => {
  const cases = [
    ['"\\2713"', [0x2713]],
    ['"\\2605"', [0x2605]],
    ['"\\25B6"', [0x25b6]],
    ['"\\1F512"', [0x1f512]],
    ['"\\1F600 "', [0x1f600]],
    ["'\\2713'", [0x2713]],
  ];
  for (const [cssContent, expected] of cases) {
    const { handle, run } = await renderPseudoRun(cssContent, { fontBytes: TEXT_TTF });
    try {
      assert.ok(run, `${cssContent} must emit a pseudo text run`);
      assert.deepEqual(codePointsOf(run.text), expected, cssContent);
      assert.equal(run.text.length, expected.length === 1 && expected[0] > 0xffff ? 2 : expected.length, cssContent);
    } finally {
      closeHandle(handle);
    }
  }
});

test('end-to-end: escape followed by digit needs the space terminator', async () => {
  const spaced = await renderPseudoRun('"\\41 2"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(spaced.run, 'spaced terminator run emitted');
    assert.deepEqual(codePointsOf(spaced.run.text), [0x41, 0x32], 'terminator space consumed, digit stays literal');
  } finally {
    closeHandle(spaced.handle);
  }
  const noSpace = await renderPseudoRun('"\\412"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(noSpace.run, 'hex-run run emitted');
    assert.deepEqual(codePointsOf(noSpace.run.text), [0x412], 'without terminator the digit joins the escape');
  } finally {
    closeHandle(noSpace.handle);
  }
  const withText = await renderPseudoRun('"\\2713 x"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(withText.run, 'escape plus text run emitted');
    assert.deepEqual(codePointsOf(withText.run.text), [0x2713, 0x78], 'space terminator consumed, following text kept');
  } finally {
    closeHandle(withText.handle);
  }
});

test('end-to-end: backslash-newline continuation and escaped quote decode once', async () => {
  const continued = await renderPseudoRun('"a\\\nb"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(continued.run);
    assert.equal(continued.run.text, 'ab');
  } finally {
    closeHandle(continued.handle);
  }
  const quoted = await renderPseudoRun('"a\\"b"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(quoted.run);
    assert.deepEqual(codePointsOf(quoted.run.text), [0x61, 0x22, 0x62]);
  } finally {
    closeHandle(quoted.handle);
  }
});

test('end-to-end: content none/normal suppress the box while "" keeps an empty box', async () => {
  for (const keyword of ['none', 'normal']) {
    const { handle } = build({
      html: '<div class="card"><div class="kid"></div></div>',
      cssTexts: [
        '.card { width: 200px; background: #111111; }',
        `.card::before { content: ${keyword}; display: block; width: 50px; height: 10px; background: #ff0000; }`,
      ],
    });
    try {
      await handle.ready;
      const plans = capturePlans(handle);
      assert.equal(handle.renderFrame(10).rendered, true);
      assert.equal(plans[0].items.some((item) => item.pseudo !== undefined), false, keyword);
      assert.equal(plans[0].textRuns.some((run) => run.pseudo !== undefined), false, keyword);
    } finally {
      closeHandle(handle);
    }
  }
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
    const before = plans[0].items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background' && item.pseudo === '::before');
    assert.ok(before, 'empty-string content still generates the pseudo box');
    assert.deepEqual(before.rect, [0, 0, 50, 10]);
    assert.equal(plans[0].textRuns.some((run) => run.pseudo !== undefined), false, 'empty content paints no text run');
  } finally {
    closeHandle(handle);
  }
});

test('end-to-end: attr() and multi-part attr() content paint no text', async () => {
  const cases = [
    ['attr(data-label)', ' data-label="Hello"'],
    ['attr(data-x, "default")', ''],
    ['attr(data-x, "default")', ' data-x="Real"'],
    ['"a" attr(data-x) "b"', ' data-x="M"'],
  ];
  for (const [cssContent, attrs] of cases) {
    const { handle, run, plan } = await renderPseudoRun(cssContent, { attrs });
    try {
      assert.equal(run, undefined, `${cssContent} must not emit a text run`);
      assert.equal(plan.items.some((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before'), false, cssContent);
    } finally {
      closeHandle(handle);
    }
  }
});

test('end-to-end: quoted "none" and quoted counter(x) stay literal text', async () => {
  const noneRun = await renderPseudoRun('"none"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(noneRun.run, 'quoted none emits a run');
    assert.equal(noneRun.run.text, 'none');
  } finally {
    closeHandle(noneRun.handle);
  }
  const counterRun = await renderPseudoRun('"counter(x)"', { fontBytes: TEXT_TTF });
  try {
    assert.ok(counterRun.run, 'quoted counter(x) emits a run');
    assert.equal(counterRun.run.text, 'counter(x)');
  } finally {
    closeHandle(counterRun.handle);
  }
});

test('layout and paint agree on the decoded escape text via layoutPseudos', async () => {
  const { handle } = build({
    fontBytes: TEXT_TTF,
    html: '<div class="card"></div>',
    cssTexts: [
      '.card { width: 200px; height: 40px; background: #111111; }',
      '.card::before { content: "\\1F512"; display: inline-block; font-size: 20px; }',
    ],
  });
  try {
    await handle.ready;
    const card = handle.doc.querySelector('.card');
    const viewport = { width: 300, height: 200 };
    const ctx = { viewport, getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport }) };
    const box = lookupPseudoBox(handle.layoutEngine.layoutPseudos(handle.root, ctx), card, '::before');
    assert.ok(box, 'astral escape pseudo box laid out');
    assert.ok(box.w > 0 && box.h > 0, 'layout measured the decoded astral character');
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const glyph = plans[0].items.find((item) => item.kind === RENDER_KIND.GLYPH && item.pseudo === '::before');
    assert.ok(glyph, 'astral escape glyph painted');
    const paintedRun = plans[0].textRuns.find((run) => run.pseudo === '::before');
    assert.ok(paintedRun, 'astral escape pseudo text run painted');
    assert.deepEqual(codePointsOf(paintedRun.text), [0x1f512]);
  } finally {
    closeHandle(handle);
  }
});
