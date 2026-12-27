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
// `audit/out/m790-ellipsis/report.md`). Explicit caller hooks/defaults
// (`layoutOptions.getTextOverflow` / `layoutOptions.textOverflow`) must keep
// winning over the resolver adapter.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const VP = { width: 300, height: 200 };
const CPS = [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 8230];
const ELLIPSIS_CSS = '.c{width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px}';
const NO_ELLIPSIS_CSS = '.c{width:60px;overflow:hidden;white-space:nowrap;font-size:10px}';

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
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { ...VP, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: buildTestTtf({ codePoints: CPS, advances: Array(CPS.length).fill(1000) }),
    html: options.html || '<div class="c">ABCDEFGHIJ</div>',
    cssTexts: options.cssTexts,
    layoutOptions: options.layoutOptions,
  });
  return { platform, handle };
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

test('M790 hook reads ellipsis/clip from the resolver effective record (inline + rule)', () => {
  const doc = buildDocumentFromHtml(
    '<div class="c">ABCDEFGHIJ</div>'
    + '<div style="text-overflow: clip">x</div>'
    + '<div>y</div>',
  );
  const resolver = new StyleResolver({});
  resolver.setRules([{
    selector: '.c',
    declarations: [{ prop: 'text-overflow', value: 'ellipsis' }],
    media: null,
    order: 0,
  }]);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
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
});

test('M790 explicit resolver.getTextOverflow accessor wins; throwing/empty accessor fails safe to the side record', () => {
  const doc = buildDocumentFromHtml('<div class="c">ABCDEFGHIJ</div>');
  const resolver = new StyleResolver({});
  resolver.setRules([{
    selector: '.c',
    declarations: [{ prop: 'text-overflow', value: 'ellipsis' }],
    media: null,
    order: 0,
  }]);
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const div = findByTag(doc.documentElement, 'DIV');

  const accessorWins = createResolverLayoutHooks({
    ...resolver,
    _lookupSideEntry: (node) => resolver._lookupSideEntry(node),
    getTextOverflow: () => 'clip',
  }, { viewport: VP });
  assert.equal(accessorWins.getTextOverflow(div, VP), 'clip');

  const throwing = createResolverLayoutHooks({
    _lookupSideEntry: (node) => resolver._lookupSideEntry(node),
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
  const resolver = new StyleResolver({});
  resolver.setRules([{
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
  resolver.resolveTree(doc.documentElement, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const engine = createLayoutEngine({
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 8, height: 16 }),
  });
  const ctx = buildLayoutCallContext({
    viewport: VP,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
  }, hooks, {}, VP);
  const lay = engine.layoutTree(doc.documentElement, ctx);
  const textBox = [...lay.nodes.entries()].find(([node]) => node.nodeType === 3)?.[1];
  assert.ok(textBox, 'text box laid out');
  assert.equal(textBox.ellipsis, true);
  assert.equal(textBox.w, 60, 'line clamped to the available width');
});

// ---------------------------------------------------------------------------
// Assembly playout (runtime frame path)
// ---------------------------------------------------------------------------

test('M790 assembled frame clamps the text box for cssTexts ellipsis (paint truncated by M850)', async () => {
  const { handle } = buildAssembly({ cssTexts: [ELLIPSIS_CSS] });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const box = handle.runtime.getLayoutBox(textNodeOf(handle));
    assert.ok(box, 'text box exposed after frame');
    assert.equal(box.w, 60, 'runtime text box clamped to the 60px container');
    // Paint gap closed by M850: at this fixture advance (8px/glyph, 60px
    // edge) the truncated paint draws 4 prefix glyphs + the U+2026 quad = 5
    // glyphs instead of the full 7-glyph run (render-plan truncateRunGlyphs).
    assert.equal(result.drawnGlyphs, 5, 'ellipsis paint truncated: 4 prefix glyphs + U+2026');
  } finally {
    closeHandle(handle);
  }
});

test('M790 assembled frame clamps the text box for inline-style ellipsis', async () => {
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

test('M790 explicit layoutOptions.getTextOverflow / textOverflow win over the resolver declaration', async () => {
  for (const layoutOptions of [{ getTextOverflow: () => 'clip' }, { textOverflow: 'clip' }]) {
    const { handle } = buildAssembly({ cssTexts: [ELLIPSIS_CSS], layoutOptions });
    try {
      assert.equal((await handle.ready).ok, true);
      assert.equal(handle.renderFrame(10).rendered, true);
      const box = handle.runtime.getLayoutBox(textNodeOf(handle));
      assert.ok(box);
      assert.ok(box.w > 60, `explicit clip keeps the full width (${JSON.stringify(layoutOptions)})`);
      assert.equal(rawTextBox(handle).ellipsis, undefined);
    } finally {
      closeHandle(handle);
    }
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
