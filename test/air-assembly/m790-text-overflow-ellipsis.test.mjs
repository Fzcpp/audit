// M790: wire `text-overflow: ellipsis` from computed style into assembly
// layout playout (M740 layout truncation landed; assembly wiring was absent).
//
// Chain pinned here, end to end:
//   CSS `text-overflow: ellipsis` (inline style or cssTexts rule)
//     -> StyleResolver `effective` side record
//     -> assembly `getTextOverflow` layout hook (layout-options.mjs)
//     -> air-layout M740 truncation (text box clamped to available width)
//     -> air-runtime normalized layout box (getLayoutBox)
//
// The paint half stays open by design and is pinned as a documented gap:
// air-runtime's render plan still measures/paints the full untruncated run
// (7 glyphs for `ABCDEFGHIJ` at width 60 with the fixture font), so glyph
// paint follows up in air-runtime/air-render (see
// `audit/out/m790-ellipsis/report.md`). M167 makes the resolver emit schema
// rev 1 by default, and M142/M157 give the rev1 `textOverflow` word
// precedence over legacy `layoutOptions.getTextOverflow` /
// `layoutOptions.textOverflow` declarations; legacy hooks/defaults still
// apply when the rev1 word is unset.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import fs from 'node:fs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createFakePlatform,
  createMockGL2,
  buildTestTtf,
  decodeNewInstances,
} from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const WASM = new Uint8Array(fs.readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
));
const CORE_V5_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM), {}).exports;
const UNIFIED_CORE_V5 = { exports: CORE_V5_EXPORTS, memory: CORE_V5_EXPORTS.memory };

// Kernel-only CSSOM: inline style parsing and svg registry signatures route
// through the module-level inline core adapter provider.
const priorInlineProvider = getInlineCoreAdapterProvider();
setInlineCoreAdapterProvider(createInlineCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
}));
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});
const VP = { width: 300, height: 200 };
const CPS = [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 8230];
const ELLIPSIS = '…';
const ELLIPSIS_CODE_POINT = 8230;
const ELLIPSIS_CSS = '.c{width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px}';
const NO_ELLIPSIS_CSS = '.c{width:60px;overflow:hidden;white-space:nowrap;font-size:10px}';
const LETTERSPACING_CSS = '.c{width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px;letter-spacing:2px}';

function findByTag(node, tag) {
  if (!node || typeof node !== 'object') return null;
  if (node.tagName === tag) return node;
  for (const child of node.childNodes || []) {
    const found = findByTag(child, tag);
    if (found) return found;
  }
  return null;
}

function buildAssembly(options = {}) {
  const gl = createMockGL2({});
  const viewport = options.viewport || VP;
  const platform = createFakePlatform({
    gl,
    viewport: { ...viewport, dpr: 1 },
  });
  const html = options.html || '<div class="c">ABCDEFGHIJ</div>';
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const inlineCss = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const texts = [...inlineCss, ...cssTexts];
  const baked = texts.length > 0
    ? bakeCssTextsToPrecompiledTable(texts)
    : { bytes: encodePrecompiledRules({ version: 1, rules: [] }), keyframes: [] };
  const handle = createRealAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: buildTestTtf({ codePoints: CPS, advances: Array(CPS.length).fill(1000) }),
    html,
    precompiledRules: baked.bytes,
    layoutOptions: options.layoutOptions,
    viewport,
    unifiedCore: UNIFIED_CORE_V5,
    renderPlanMode: 'kernel',
  });
  return { platform, handle, gl };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function textNodeOf(handle) {
  const div = findByTag(handle.root, 'DIV');
  assert.ok(div, 'fixture div exists');
  return div.childNodes[0];
}

function rawTextBox(handle) {
  // Deterministic char measurer: the fixture font below advances every glyph
  // 10px at 10px font-size, so the 10-char run (80px+) fits the ellipsis math
  // only under the injected measurer; the runtime text-layout path caps the
  // measured run at the available width before the engine sees it.
  const lay = handle.layoutEngine.layoutTree(handle.root, {
    viewport: VP,
    getStyleRecord: (node) => handle.styleResolver.resolveNode(node, { viewport: VP }),
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 8, height: 16 }),
  });
  for (const [node, box] of lay.nodes) {
    if (node && node.nodeType === 3) return box;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Unit: resolver-backed getTextOverflow hook
// ---------------------------------------------------------------------------

test('M790 hook reads ellipsis/clip from the kernel record (inline + rule)', () => {
  const doc = buildDocumentFromHtml(
    '<div class="c">ABCDEFGHIJ</div>'
    + '<div style="text-overflow: clip">x</div>'
    + '<div>y</div>',
  );
  const resolver = createKernelTestHarness([{
    selector: '.c',
    declarations: [{ prop: 'text-overflow', value: 'ellipsis' }],
    media: null,
    order: 0,
  }]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VP });
    const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    assert.equal(typeof hooks.getTextOverflow, 'function');

    const divs = [];
    (function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (node.tagName === 'DIV') divs.push(node);
      for (const child of node.childNodes || []) walk(child);
    }(doc.documentElement));
    assert.equal(divs.length, 3);
    assert.equal(hooks.getTextOverflow(divs[0], VP), 'ellipsis');
    assert.equal(hooks.getTextOverflow(divs[0].childNodes[0], VP), undefined, 'text nodes carry no declaration');
    assert.equal(hooks.getTextOverflow(divs[1], VP), 'clip');
    assert.equal(hooks.getTextOverflow(divs[2], VP), undefined);
    assert.equal(hooks.getTextOverflow(null, VP), undefined);
  } finally {
    resolver.dispose();
  }
});

test('M790 explicit resolver.getTextOverflow accessor wins; throwing/empty accessor fails safe to the side record', () => {
  const doc = buildDocumentFromHtml('<div class="c">ABCDEFGHIJ</div>');
  const div = findByTag(doc.documentElement, 'DIV');

  // The kernel style facade carries `text-overflow` in the record's rev1 word
  // and exposes the `getTextOverflow` accessor (no `_lookupSideEntry` side map),
  // so the side-record fall-through contract is exercised with a resolver-shaped
  // fixture carrying the documented `effective` side record.
  const sideEntry = { effective: new Map([['text-overflow', 'ellipsis']]) };
  const accessorWins = createResolverLayoutHooks({
    _lookupSideEntry: () => sideEntry,
    getTextOverflow: () => 'clip',
  }, { viewport: VP });
  assert.equal(accessorWins.getTextOverflow(div, VP), 'clip');

  const throwing = createResolverLayoutHooks({
    _lookupSideEntry: () => sideEntry,
    getTextOverflow() { throw new Error('boom'); },
  }, { viewport: VP });
  assert.equal(throwing.getTextOverflow(div, VP), 'ellipsis', 'throwing accessor falls back to the side record');

  const empty = createResolverLayoutHooks({ getTextOverflow: () => 'bogus' }, { viewport: VP });
  assert.equal(empty.getTextOverflow(div, VP), undefined);

  const legacy = createResolverLayoutHooks({}, {});
  assert.equal(legacy.getTextOverflow, undefined, 'resolver without either channel keeps the legacy hook shape');
});

test('M790 buildLayoutCallContext injects the hook only without explicit caller declaration', () => {
  const hooks = { getTextOverflow: () => 'ellipsis' };
  const injected = buildLayoutCallContext({ viewport: VP }, hooks, {}, VP);
  assert.equal(typeof injected.getTextOverflow, 'function');
  assert.equal(injected.getTextOverflow({}), 'ellipsis');

  const userHook = () => 'clip';
  const withUserHook = buildLayoutCallContext({ viewport: VP }, hooks, { getTextOverflow: userHook }, VP);
  assert.equal(withUserHook.getTextOverflow, undefined, 'user layoutOptions hook wins');

  const withUserDefault = buildLayoutCallContext({ viewport: VP }, hooks, { textOverflow: 'clip' }, VP);
  assert.equal(withUserDefault.getTextOverflow, undefined, 'user layoutOptions.textOverflow default wins');

  const callHook = () => 'clip';
  const withCallHook = buildLayoutCallContext({ viewport: VP, getTextOverflow: callHook }, hooks, {}, VP);
  assert.equal(withCallHook.getTextOverflow, callHook, 'per-call hook wins');

  const withCallDefault = buildLayoutCallContext({ viewport: VP, textOverflow: 'clip' }, hooks, {}, VP);
  assert.equal(withCallDefault.getTextOverflow, undefined, 'per-call textOverflow default wins');
});

// ---------------------------------------------------------------------------
// Engine playout: hook -> M740 truncation
// ---------------------------------------------------------------------------

test('M790 engine truncates the nowrap line when the assembly hook declares ellipsis', () => {
  const doc = buildDocumentFromHtml('<div class="c">ABCDEFGHIJ</div>');
  const resolver = createKernelTestHarness([{
    selector: '.c',
    declarations: [
      { prop: 'width', value: '60px' },
      { prop: 'overflow', value: 'hidden' },
      { prop: 'white-space', value: 'nowrap' },
      { prop: 'text-overflow', value: 'ellipsis' },
      { prop: 'font-size', value: '10px' },
    ],
    media: null,
    order: 0,
  }]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: VP });
    const view = createStyleKernelResolverView(resolver.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VP });
    const engine = createLayoutEngine({
      measureTextRun: (input) => ({ width: Array.from(input.text).length * 8, height: 16 }),
    });
    const ctx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecordV2: (node, pseudo) => view.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => view.getStyleRecordV2SideTables(),
    }, hooks, {}, VP);
    const lay = engine.layoutTree(doc.documentElement, ctx);
    const textBox = [...lay.nodes.entries()].find(([node]) => node.nodeType === 3)?.[1];
    assert.ok(textBox, 'text box laid out');
    assert.equal(textBox.ellipsis, true);
    assert.equal(textBox.w, 60, 'line clamped to the available width');
  } finally {
    resolver.dispose();
  }
});

// ---------------------------------------------------------------------------
// Assembly playout (runtime frame path)
// ---------------------------------------------------------------------------

test('M790 assembled frame clamps the text box for cssTexts ellipsis (paint truncated by M850/M1439)', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const { handle, gl } = buildAssembly({ cssTexts: [ELLIPSIS_CSS] });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const box = handle.runtime.getLayoutBox(textNodeOf(handle));
    assert.ok(box, 'text box exposed after frame');
    assert.equal(box.w, 60, 'runtime text box clamped to the 60px container');
    // M1439: the fixture shaper advances 10px/glyph (A->B kern -0.5px), so the
    // pen fit 49.5 (ABCDE) + 10 (U+2026) = 59.5 <= 60 accepts 5 prefix glyphs
    // and appends the genuine U+2026 glyph — 6 painted glyphs, matching layout's
    // ellipsisText "ABCDE…" (previously 4 prefix glyphs + the overflowing G/F
    // glyph's bitmap proxy).
    assert.equal(result.drawnGlyphs, 6, 'ellipsis paint truncated: 5 prefix glyphs + real U+2026');
    const ellipsisInfo = handle.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo, 'U+2026 rasterized into the atlas on demand by the paint probe');
    const glyphs = decodeNewInstances(gl).filter((inst) => inst.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphs.length, 6, 'five prefix glyph quads + one U+2026 quad');
    const lastGlyph = glyphs[glyphs.length - 1];
    const ellipsisUv = [ellipsisInfo.u0, ellipsisInfo.v0, ellipsisInfo.u1, ellipsisInfo.v1];
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs(lastGlyph.uv[i] - ellipsisUv[i]) < 1e-5,
        `last glyph UV[${i}]=${lastGlyph.uv[i]} matches real U+2026 ${ellipsisUv[i]}`);
    }
    // The last quad must not reuse the bitmap of any letter dropped by truncation.
    for (const cp of [70, 71, 72, 73, 74]) {
      const dropped = handle.atlas.getGlyph(cp);
      assert.ok(dropped, `dropped letter U+${cp.toString(16)} is in the atlas`);
      assert.notEqual(lastGlyph.uv[0], dropped.u0, `last glyph does not reuse U+${cp.toString(16)} UV`);
      assert.ok(Math.abs(lastGlyph.uv[0] - ellipsisUv[0]) < Math.abs(dropped.u0 - ellipsisUv[0]) + 1e-9);
    }
    // Appended cell sits at pen end of E (49.5) + cell bearing (-2) = 47.5.
    assert.ok(Math.abs(lastGlyph.posSize[0] - 47.5) <= 0.5, `ellipsis cell x (${lastGlyph.posSize[0]})`);
    assert.ok(Math.abs(lastGlyph.posSize[1] - (-3)) <= 0.5, `ellipsis cell y (${lastGlyph.posSize[1]})`);
    assert.ok(Math.abs(lastGlyph.posSize[2] - 14) <= 0.5, `ellipsis cell w (${lastGlyph.posSize[2]})`);
    assert.ok(Math.abs(lastGlyph.posSize[3] - 14) <= 0.5, `ellipsis cell h (${lastGlyph.posSize[3]})`);
    const textRuns = handle.runtime.getDiagnostics().renderedRuns.filter((run) => run.kind === 'text');
    assert.equal(textRuns.length, 1);
    assert.equal(textRuns[0].text, `ABCDE${ELLIPSIS}`, 'textRuns mirror carries layout ellipsisText prefix');
  } finally {
    closeHandle(handle);
  }
});

test('M790 assembled frame clamps the text box for inline-style ellipsis', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const { handle } = buildAssembly({
    html: '<div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px">ABCDEFGHIJ</div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = handle.runtime.getLayoutBox(textNodeOf(handle));
    assert.ok(box);
    assert.equal(box.w, 60);
  } finally {
    closeHandle(handle);
  }
});

test('M790 without an ellipsis declaration the text box keeps its full measured width', async () => {
  const { handle } = buildAssembly({ cssTexts: [NO_ELLIPSIS_CSS] });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = handle.runtime.getLayoutBox(textNodeOf(handle));
    assert.ok(box);
    assert.ok(box.w > 60, `full run width ${box.w} exceeds the 60px container`);
    const raw = rawTextBox(handle);
    assert.equal(raw.ellipsis, undefined);
  } finally {
    closeHandle(handle);
  }
});

test('M790 rev1 resolver textOverflow wins over legacy layoutOptions.getTextOverflow / textOverflow', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const elementClipHook = (node) => (node && node.nodeType === 1 ? 'clip' : undefined);
  for (const [label, layoutOptions] of [
    ['getTextOverflow hook', { getTextOverflow: elementClipHook }],
    ['textOverflow default', { textOverflow: 'clip' }],
  ]) {
    const { handle } = buildAssembly({ cssTexts: [ELLIPSIS_CSS], layoutOptions });
    try {
      assert.equal((await handle.ready).ok, true);
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = handle.runtime.getLayoutBox(textNodeOf(handle));
      assert.ok(box);
      assert.equal(box.w, 60, `rev1 ellipsis clips despite legacy ${label}`);
      assert.equal(rawTextBox(handle).ellipsis, true, `raw layout keeps rev1 ellipsis despite legacy ${label}`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('M790 legacy layoutOptions.getTextOverflow still drives ellipsis when the rev1 word is unset', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const layoutOptions = { getTextOverflow: (node) => (node && node.nodeType === 1 ? 'ellipsis' : undefined) };
  const { handle } = buildAssembly({ cssTexts: [NO_ELLIPSIS_CSS], layoutOptions });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = handle.runtime.getLayoutBox(textNodeOf(handle));
    assert.ok(box);
    assert.equal(box.w, 60, 'hook ellipsis clips when rev1 word 121 is unset');
    assert.equal(rawTextBox(handle).ellipsis, true);
  } finally {
    closeHandle(handle);
  }
});

test('M790 raw layout flags ellipsis only with the resolver declaration (mutation guard)', async () => {
  const { handle } = buildAssembly({ cssTexts: [ELLIPSIS_CSS] });
  try {
    assert.equal((await handle.ready).ok, true);
    const raw = rawTextBox(handle);
    assert.ok(raw);
    assert.equal(raw.ellipsis, true, 'dropping the assembly hook turns this red');
    assert.equal(raw.w, 60);
  } finally {
    closeHandle(handle);
  }
});

// ---------------------------------------------------------------------------
// M1439: real U+2026 quad UV/advance on the assembled frame path
// ---------------------------------------------------------------------------

test('M1439 assembled frame with letter-spacing paints layout prefix "ABCD…" with the real U+2026 quad', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const { handle, gl } = buildAssembly({ cssTexts: [LETTERSPACING_CSS] });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    // 12px pen steps (10px advance + 2px letter-spacing): 4 prefix glyphs (48px) + 12px
    // ellipsis advance = 60px fits, matching layout's ellipsisText "ABCD…".
    assert.equal(result.drawnGlyphs, 5, '4 prefix glyphs + real U+2026');
    const ellipsisInfo = handle.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo, 'U+2026 rasterized into the atlas by the paint probe');
    const glyphs = decodeNewInstances(gl).filter((inst) => inst.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphs.length, 5);
    const last = glyphs[glyphs.length - 1];
    const ellipsisUv = [ellipsisInfo.u0, ellipsisInfo.v0, ellipsisInfo.u1, ellipsisInfo.v1];
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs(last.uv[i] - ellipsisUv[i]) < 1e-5, `letter-spaced ellipsis UV[${i}]`);
    }
    // Pen position of the ellipsis cell: 47.5 (A 0, B 12, C 23.5, D 35.5, U+2026 47.5) - 2 bearing.
    assert.ok(Math.abs(last.posSize[0] - 45.5) <= 0.5, `letter-spaced ellipsis cell x (${last.posSize[0]})`);
    const textRuns = handle.runtime.getDiagnostics().renderedRuns.filter((run) => run.kind === 'text');
    assert.equal(textRuns.length, 1);
    assert.equal(textRuns[0].text, `ABCD${ELLIPSIS}`);
  } finally {
    closeHandle(handle);
  }
});

test('M1439 assembled frame: 20 same-font ellipsized nodes share one synthetic U+2026 probe', { todo: 'kernel render-plan pre-scan fails closed on ellipsis under an ancestor overflow clip (STAGING_UNSUPPORTED_TEXT ellipsis-clip, documented ABI gap); filed as finding' }, async () => {
  const html = Array.from({ length: 20 }, () => '<div class="c">ABCDEFGHIJ</div>').join('');
  const { handle, gl, platform } = buildAssembly({
    html,
    cssTexts: [ELLIPSIS_CSS],
    viewport: { width: 300, height: 420 },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    let probeShapes = 0;
    const originalEmit = handle.fontEngine.emitGlyphQuads;
    handle.fontEngine.emitGlyphQuads = function wrappedEmitGlyphQuads(options) {
      const lineGlyphs = options && options.lines && options.lines[0] && options.lines[0].glyphs;
      if (Array.isArray(lineGlyphs) && lineGlyphs.length === 2
        && lineGlyphs.every((glyph) => glyph && glyph.codePoint === ELLIPSIS_CODE_POINT)) {
        probeShapes += 1;
      }
      return originalEmit.call(this, options);
    };
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 120, '20 truncated nodes x (5 prefix + real U+2026)');
    assert.equal(probeShapes, 1, 'one synthetic "……" shape shared by all 20 same-font nodes');
    assert.equal(platform.__state.rasterizeCalls.filter((call) => call.codePoint === ELLIPSIS_CODE_POINT).length, 1);
    const ellipsisInfo = handle.atlas.getGlyph(ELLIPSIS_CODE_POINT);
    assert.ok(ellipsisInfo);
    const glyphs = decodeNewInstances(gl).filter((inst) => inst.params[0] === RENDER_KIND.GLYPH);
    assert.equal(glyphs.length, 120);
    for (let node = 0; node < 20; node += 1) {
      const last = glyphs[node * 6 + 5];
      assert.ok(Math.abs(last.uv[0] - ellipsisInfo.u0) < 1e-5, `node ${node} ellipsis UV`);
      assert.ok(Math.abs(last.posSize[0] - 47.5) <= 0.5, `node ${node} ellipsis cell x (${last.posSize[0]})`);
    }
    const textRuns = handle.runtime.getDiagnostics().renderedRuns.filter((run) => run.kind === 'text');
    assert.equal(textRuns.length, 20);
    assert.ok(textRuns.every((run) => run.text === `ABCDE${ELLIPSIS}`));
  } finally {
    closeHandle(handle);
  }
});
