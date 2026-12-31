// Phase A single-document tree: one VirtualDocument is shared by game
// scripts, StyleResolver, layout, runtime, render plan, air-input and
// getComputedStyle. These tests drive the REAL air-web-boot + AIR1 runtime
// assembly in pure Node (mock WebGL2 context) and verify the behaviors the
// deleted doc-sync mirror tests used to cover, now on the single tree.
//
// Pure Node only (no Chrome / browser).

import test from 'node:test';
import assert from 'node:assert/strict';


import { readFileSync } from 'node:fs';

import { STYLE_V2_ENUM, STYLE_V2_WORD, STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

const DISPLAY = STYLE_V2_ENUM.display;
const CORE_WASM_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readFontShaperWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const WASM = readFontShaperWasm();
const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

// M313: explicit TestSans FontAsset mirroring the buildTestTtf fixture metrics
// (A/600, V/620, U+4E00/1000 units, ascent 800, descent 200, no line gap) with a
// 0.5em advance for every other printable ASCII code point. Tests that ask for
// `options.font` get a bound family and real per-glyph advances instead of the
// helper's default geometry-only FontAsset.
function buildTestSansFontAsset() {
  const codePoints = [];
  for (let cp = 0x20; cp <= 0x7e; cp += 1) codePoints.push(cp);
  codePoints.push(0x4e00);
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints,
    advancesUnits: codePoints.map((cp) => {
      if (cp === 0x41) return 600;
      if (cp === 0x56) return 620;
      if (cp === 0x4e00) return 1000;
      return 500;
    }),
  });
}

const TEST_SANS_FONT_ASSET = buildTestSansFontAsset();

async function createRealBoot(css, bodyHtml, options = {}) {
  const html = `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`;
  const evaluator = createRecordingEvaluator({
    run(record) {
      if (typeof options.run === 'function') options.run(record);
    },
  });
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    viewport: VP,
    options: {
      html,
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      precompiledRules: bakeCssTextsToPrecompiledTable([css]).bytes,
      keyframes: bakeCssTextsToPrecompiledTable([css]).keyframes,
      coreWasm: CORE_WASM_BYTES,
      ...(options.font ? { fontAsset: { family: 'TestSans', asset: TEST_SANS_FONT_ASSET } } : {}),
    },
  });
  await boot.init();
  return { boot, envBundle };
}

function renderedRuns(boot) {
  return boot.runtimeHandle.diagnostics().renderedRuns || [];
}

function textRunTexts(boot) {
  return renderedRuns(boot)
    .filter((run) => run && run.kind === 'text')
    .map((run) => run.text);
}

function rgba255(record) {
  const f = new Float32Array(record.buffer, record.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
  return [
    f[STYLE_V2_PAINT_WORD.COLOR_R],
    f[STYLE_V2_PAINT_WORD.COLOR_G],
    f[STYLE_V2_PAINT_WORD.COLOR_B],
    f[STYLE_V2_PAINT_WORD.COLOR_A],
  ].map((v) => Math.round(v * 255));
}

function planOf(boot) {
  const ctx = boot.lastComposite;
  return ctx && ctx.plan ? ctx.plan : null;
}

function boxOf(boot, node) {
  return boot.runtimeHandle.runtime.getLayoutBox(node);
}

// ---------------------------------------------------------------------------
// (1) Single tree identity: scripts / resolver / layout / plan share one doc
// ---------------------------------------------------------------------------

test('single-doc identity: runtime document, layout boxes, style records and plan nodeIds all refer to the live document node', async () => {
  const css = [
    'body { margin: 0; }',
    '#route { display: block; width: 140px; height: 36px; background: rgb(10, 20, 30); }',
    '#route.hot { width: 210px; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<div id="route">route</div><script>setup</script>', {
    run(record) {
      // Script-created node lives on the same document the assembly owns.
      const extra = record.win.document.createElement('div');
      extra.id = 'from-script';
      extra.style.cssText = 'width:60px;height:20px;background:#00ff00';
      record.win.document.body.appendChild(extra);
    },
  });
  try {
    assert.equal(boot.runtimeHandle.doc, boot.doc, 'runtime document IS the live game document');
    assert.equal(boot.runtimeHandle.root, boot.doc.documentElement, 'runtime root is the live documentElement');
    assert.equal(boot.documentSync, null, 'no document mirror exists');
    assert.equal(boot.getDiagnostics().documentSync, null, 'diagnostics report no documentSync mirror');

    const route = boot.doc.getElementById('route');
    const fromScript = boot.doc.getElementById('from-script');
    assert.ok(route && fromScript);
    assert.equal(boot.runtimeHandle.doc.getElementById('route'), route, 'same node object');
    assert.equal(boot.runtimeHandle.doc.getElementById('from-script'), fromScript, 'script-created node is the runtime node');

    assert.equal(boot.render(16).rendered, true);
    const routeBox = boxOf(boot, route);
    assert.ok(routeBox && routeBox.w === 140 && routeBox.h === 36, 'runtime layout box exists for live node');
    assert.ok(route.getBoundingClientRect().width === 140, 'DOM geometry reads the same node box');
    assert.deepEqual(boot.layout.getRect(route), {
      x: routeBox.x,
      y: routeBox.y,
      width: routeBox.w,
      height: routeBox.h,
      left: routeBox.x,
      top: routeBox.y,
      right: routeBox.x + routeBox.w,
      bottom: routeBox.y + routeBox.h,
      clipRect: null,
    });

    // Layout map is keyed by the exact live node object (no second tree).
    const boxes = boot.runtimeHandle.runtime.layoutBoxes();
    assert.equal(boxes.has(fromScript), true, 'script-created live node is in the runtime layout map');
    let sawSameObject = false;
    let sawForeignRoute = false;
    for (const key of boxes.keys()) {
      if (key === route) sawSameObject = true;
      if (key && key !== route && key.nodeType === 1 && key.getAttribute && key.getAttribute('id') === 'route') sawForeignRoute = true;
    }
    assert.equal(sawSameObject, true, 'layout map contains the exact live route node with object identity');
    assert.equal(sawForeignRoute, false, 'no second document node mirrors #route');

    // Render plan items carry the same nodeId as the live node.
    const plan = planOf(boot);
    assert.ok(plan && Array.isArray(plan.items), 'expected a presented plan');
    assert.ok(Number.isInteger(route.nodeId), 'live node has a nodeId');
    const routeItems = plan.items.filter((item) => item && item.nodeId === route.nodeId);
    assert.ok(routeItems.length >= 1, 'plan item matches the live node nodeId');
    assert.ok(routeItems.some((item) => item.role === 'background' && Math.round(item.rect[2]) === 140), 'plan box reflects live geometry');

    // Resolver stamps the StyleRecord directly on the same node.
    const resolver = boot.runtimeHandle.styleResolver;
    const record = resolver.resolveNode(route, { viewport: VP });
    assert.ok(record);
    assert.equal(resolver.getStyleRecordV2(route), record, 'getStyleRecordV2 serves the resolved v2 row on the live node');
    assert.equal(record[STYLE_V2_WORD.DISPLAY], DISPLAY.block);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (2) Class / attribute / hidden / inline style visibility on the single tree
// ---------------------------------------------------------------------------

test('single-doc visibility: hidden, class, aria/data attribute and inline style changes drive computed display and layout boxes', async () => {
  const css = [
    'body { margin: 0; }',
    '[hidden] { display: none !important; }',
    '.screen { display: block; width: 140px; height: 32px; }',
    '.screen.hidden { display: none; }',
    '.screen[data-state="collapsed"] { display: none; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<section id="screen" class="screen"><span id="label">lobby</span></section>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const screen = boot.doc.getElementById('screen');
    const label = boot.doc.getElementById('label');
    const resolver = boot.runtimeHandle.styleResolver;
    const displayOf = (node) => resolver.resolveNode(node, { viewport: VP })[STYLE_V2_WORD.DISPLAY];

    assert.equal(displayOf(screen), DISPLAY.block);
    assert.ok(boxOf(boot, screen), 'visible screen has a layout box');
    assert.ok(boxOf(boot, label), 'visible child has a layout box');
    assert.ok(textRunTexts(boot).includes('lobby'));

    // hidden attribute on -> both screen and descendant lose boxes/text.
    screen.setAttribute('hidden', '');
    assert.equal(boot.render(32).rendered, true);
    assert.equal(displayOf(screen), DISPLAY.none);
    assert.equal(screen._hidden, true, 'live node reflects _hidden');
    assert.equal(screen.getAttribute('hidden'), '');
    assert.equal(boxOf(boot, screen), null, 'hidden screen has no layout box');
    assert.equal(boxOf(boot, label), null, 'descendant of hidden subtree has no layout box');
    assert.equal(textRunTexts(boot).includes('lobby'), false, 'hidden subtree text is not painted');

    // hidden attribute off -> restored.
    screen.removeAttribute('hidden');
    assert.equal(boot.render(48).rendered, true);
    assert.equal(displayOf(screen), DISPLAY.block);
    assert.equal(screen._hidden, false);
    assert.equal(screen.getAttribute('hidden'), null);
    assert.ok(boxOf(boot, screen));
    assert.ok(boxOf(boot, label));
    assert.ok(textRunTexts(boot).includes('lobby'));

    // class replacement drops stale tokens (single tree, no mirror merge).
    screen.setAttribute('class', 'screen hidden');
    assert.equal(boot.render(64).rendered, true);
    assert.equal(screen.className, 'screen hidden');
    assert.deepEqual(screen._cls, ['screen', 'hidden']);
    assert.equal(displayOf(screen), DISPLAY.none);
    assert.equal(boxOf(boot, screen), null);
    assert.equal(textRunTexts(boot).includes('lobby'), false);

    screen.setAttribute('class', 'screen');
    assert.equal(boot.render(80).rendered, true);
    assert.deepEqual(screen._cls, ['screen']);
    assert.ok(boxOf(boot, screen));
    assert.ok(textRunTexts(boot).includes('lobby'));

    // data attribute selector.
    screen.setAttribute('data-state', 'collapsed');
    assert.equal(boot.render(96).rendered, true);
    assert.equal(displayOf(screen), DISPLAY.none);
    assert.equal(boxOf(boot, screen), null);
    screen.removeAttribute('data-state');
    assert.equal(boot.render(112).rendered, true);
    assert.ok(boxOf(boot, screen));

    // inline style replacement (no leftover keys).
    screen.setAttribute('style', 'display: none');
    assert.equal(boot.render(128).rendered, true);
    assert.equal(boxOf(boot, screen), null);
    assert.equal(displayOf(screen), DISPLAY.none);
    screen.setAttribute('style', 'color: rgb(255, 0, 0)');
    assert.equal(boot.render(144).rendered, true);
    assert.ok(boxOf(boot, screen), 'replacing inline style drops the old display:none key');
    assert.equal(displayOf(screen), DISPLAY.block);
    assert.deepEqual(rgba255(resolver.resolveNode(screen, { viewport: VP })), [255, 0, 0, 255]);
    screen.removeAttribute('style');
    assert.equal(boot.render(160).rendered, true);
    assert.equal(screen.getAttribute('style'), null);
    assert.equal(screen.style.cssText, '');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (3) Live text mutations (textContent / data / nodeValue / append)
// ---------------------------------------------------------------------------

test('single-doc text: textContent, data, nodeValue writes and appended text update glyph runs and layout widths', async () => {
  const css = 'body { margin: 0; } #t { font-family: TestSans; font-size: 20px; color: rgb(255, 255, 255); }';
  const { boot } = await createRealBoot(css, '<div id="t">abc</div>');
  try {
    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(r1.assembly.drawnGlyphs, 3);
    assert.ok(textRunTexts(boot).includes('abc'));
    const t = boot.doc.getElementById('t');
    const firstBox = boxOf(boot, t.firstChild);
    assert.ok(firstBox && firstBox.w > 0 && firstBox.w < 80, 'initial text has a compact layout box');

    // Element textContent replacement.
    t.textContent = 'abcdefghij';
    const r2 = boot.render(32);
    assert.equal(r2.rendered, true);
    assert.equal(r2.assembly.drawnGlyphs, 10, 'textContent write updates shaped glyph count');
    assert.ok(textRunTexts(boot).includes('abcdefghij'));
    assert.equal(textRunTexts(boot).includes('abc'), false, 'old text string is not kept in the plan');
    assert.equal(t.childNodes.length, 1, 'no duplicate text nodes after textContent replacement');
    const longerBox = boxOf(boot, t.firstChild);
    assert.ok(longerBox && longerBox.w > firstBox.w, 'layout width grows with the longer text');
    assert.equal(t.firstChild.textContent, 'abcdefghij', 'same live text node carries the new data');

    // CharacterData .data write.
    const textNode = t.firstChild;
    textNode.data = 'wxyzq';
    const r3 = boot.render(48);
    assert.equal(r3.rendered, true);
    assert.equal(r3.assembly.drawnGlyphs, 5, 'data setter updates shaped glyph count');
    assert.ok(textRunTexts(boot).includes('wxyzq'));
    assert.equal(textRunTexts(boot).includes('abcdefghij'), false);

    // nodeValue write.
    textNode.nodeValue = 'hi';
    const r4 = boot.render(64);
    assert.equal(r4.assembly.drawnGlyphs, 2, 'nodeValue setter updates shaped glyph count');
    assert.ok(textRunTexts(boot).includes('hi'));

    // Append text via a data write plus a new text node child.
    textNode.data = 'hi!';
    t.appendChild(boot.doc.createTextNode('tail'));
    const r5 = boot.render(80);
    assert.equal(r5.rendered, true);
    assert.ok(textRunTexts(boot).includes('hi!'), 'updated text node is painted');
    assert.ok(textRunTexts(boot).includes('tail'), 'appended text node child is painted');
    assert.equal(t.childNodes.length, 2);

    // Clear.
    t.textContent = '';
    const r6 = boot.render(96);
    assert.equal(r6.assembly.drawnGlyphs, 0, 'clearing textContent renders zero glyphs');
    assert.equal(t.childNodes.length, 0);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (4) Dirty wave: 50 mixed mutations in one frame reach the plan exactly once
// ---------------------------------------------------------------------------

test('single-doc dirty wave: 50 mixed mutations in one frame all reach the plan exactly once with conserved item count', async () => {
  const css = [
    'body { margin: 0; }',
    '.row { display: block; height: 10px; width: 50px; background: rgb(10, 10, 10); }',
    '.row.hot { width: 90px; }',
    '.row[data-on="1"] { height: 14px; }',
  ].join('\n');
  const rows = [];
  for (let i = 0; i < 50; i += 1) rows.push(`<div id="row${i}" class="row">row-${String(i).padStart(2, '0')}</div>`);
  const body = `<div id="wrap">${rows.join('')}</div>`;
  const { boot } = await createRealBoot(css, body);
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrapper = boot.doc.getElementById('wrap');
    const rowEls = [];
    for (let i = 0; i < 50; i += 1) rowEls.push(boot.doc.getElementById(`row${i}`));

    // Give 10 rows an empty child slot that the wave removes (and append 10 to
    // other rows) so structural REMOVE/CHILD_LIST records participate while the
    // element/glyph shape stays balanced.
    for (let i = 4; i < 50; i += 5) {
      const slot = boot.doc.createElement('i');
      slot.setAttribute('data-slot', 'old');
      rowEls[i].appendChild(slot);
    }
    assert.equal(boot.render(24).rendered, true);
    const planBefore = planOf(boot);
    assert.ok(planBefore && Array.isArray(planBefore.items));
    const itemCountBefore = planBefore.items.length;
    const rowBackgroundsBefore = planBefore.items
      .filter((item) => item && item.role === 'background' && item.nodeId >= 0)
      .map((item) => item.nodeId);
    for (let i = 0; i < 50; i += 1) {
      assert.equal(rowBackgroundsBefore.filter((id) => id === rowEls[i].nodeId).length, 1, `row ${i} starts with one background item`);
    }

    // 50 rows x mixed mutations: class, inline style, same-length text,
    // attribute, and balanced child remove + insert.
    for (let i = 0; i < 50; i += 1) {
      const el = rowEls[i];
      if (i % 5 === 0) el.className = 'row hot';
      else if (i % 5 === 1) el.style.width = '77px';
      else if (i % 5 === 2) el.textContent = `ROW-${String(i).padStart(2, '0')}`;
      else if (i % 5 === 3) el.setAttribute('data-on', '1');
      else {
        const oldSlot = el.lastChild;
        assert.ok(oldSlot && oldSlot.nodeType === 1);
        el.removeChild(oldSlot);
      }
    }
    for (let i = 0; i < 10; i += 1) {
      const slot = boot.doc.createElement('i');
      slot.setAttribute('data-slot', 'new');
      rowEls[i].appendChild(slot);
    }

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(boot.doc.hasPendingDirty(), false, 'the whole wave was drained in one tick');

    const planAfter = planOf(boot);
    assert.ok(planAfter && Array.isArray(planAfter.items));
    assert.equal(planAfter.items.length, itemCountBefore, 'plan item count is conserved across the balanced mutation wave');

    const texts = textRunTexts(boot);
    for (let i = 0; i < 50; i += 1) {
      const el = rowEls[i];
      const expectedText = i % 5 === 2 ? `ROW-${String(i).padStart(2, '0')}` : `row-${String(i).padStart(2, '0')}`;
      assert.ok(texts.includes(expectedText), `text mutation for row ${i} reached the plan`);
      if (i % 5 === 2) {
        assert.equal(texts.includes(`row-${String(i).padStart(2, '0')}`), false, `old text for row ${i} is gone`);
      }
      if (i % 5 === 0) {
        const box = boxOf(boot, el);
        assert.ok(box && Math.round(box.w) === 90, `class mutation for row ${i} updated layout width`);
      }
      if (i % 5 === 1) {
        const box = boxOf(boot, el);
        assert.ok(box && Math.round(box.w) === 77, `inline style mutation for row ${i} updated layout width`);
      }
      if (i % 5 === 3) {
        const box = boxOf(boot, el);
        assert.ok(box && Math.round(box.h) === 14, `attribute mutation for row ${i} updated layout height`);
      }
    }
    // Every live row appears exactly once in the plan as a background box
    // (M1401 index conservation: no duplicated and no missed items).
    for (let i = 0; i < 50; i += 1) {
      const el = rowEls[i];
      const matches = planAfter.items.filter((item) => item && item.nodeId === el.nodeId && item.role === 'background');
      assert.equal(matches.length, 1, `row ${i} has exactly one background plan item (no duplicates, no misses)`);
    }
    // Body wrapper itself is still present.
    assert.equal(boxOf(boot, wrapper) !== null, true);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (5) Sibling selector and structural pseudo fan-out on the single dirty channel
// ---------------------------------------------------------------------------

test('single-doc sibling/structural fanout: toggling a class or inserting a sibling updates siblings without dirtying them manually', async () => {
  const css = [
    'body { margin: 0; }',
    '.list { display: block; }',
    '.item { display: block; width: 10px; height: 10px; color: rgb(10, 20, 30); }',
    '.item.active + .item { color: rgb(200, 10, 10); }',
    '.list > .item:first-child { width: 77px; }',
  ].join('\n');
  const body = '<div id="list" class="list"><div id="a" class="item">a</div><div id="b" class="item">b</div><div id="c" class="item">c</div></div>';
  const { boot } = await createRealBoot(css, body);
  try {
    assert.equal(boot.render(16).rendered, true);
    const resolver = boot.runtimeHandle.styleResolver;
    const a = boot.doc.getElementById('a');
    const b = boot.doc.getElementById('b');
    const c = boot.doc.getElementById('c');
    const list = boot.doc.getElementById('list');
    assert.deepEqual(rgba255(resolver.resolveNode(b, { viewport: VP })), [10, 20, 30, 255]);
    assert.equal(Math.round(boxOf(boot, a).w), 77, ':first-child rule applies to the first item');

    // Class toggle on #a must fan out to adjacent sibling #b via the runtime
    // dirty channel (expandDirty), without manually dirtying #b.
    a.className = 'item active';
    assert.equal(boot.render(32).rendered, true);
    assert.deepEqual(rgba255(resolver.resolveNode(b, { viewport: VP })), [200, 10, 10, 255], 'adjacent sibling rule applied to #b');
    assert.deepEqual(rgba255(resolver.resolveNode(c, { viewport: VP })), [10, 20, 30, 255], '#c unaffected');
    assert.equal(resolver.getStyleRecordV2(b), resolver.resolveNode(b, { viewport: VP }), 'sibling v2 row resolves on the same live node');

    // Removing the first child makes #b the new :first-child; structural
    // fan-out must update #b's width without dirtying it.
    list.removeChild(a);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(Math.round(boxOf(boot, b).w), 77, 'new first child receives :first-child width via dirty expansion');
    assert.equal(Math.round(boxOf(boot, c).w), 10, 'old second child drops :first-child width');

    // Prepending a new first child moves the :first-child box again.
    const first = boot.doc.createElement('div');
    first.id = 'z';
    first.className = 'item';
    first.textContent = 'z';
    list.insertBefore(first, b);
    assert.equal(boot.render(64).rendered, true);
    assert.equal(Math.round(boxOf(boot, first).w), 77, 'inserted first child gets :first-child width');
    assert.equal(Math.round(boxOf(boot, b).w), 10, 'previous first child drops the structural rule');
    assert.equal(Math.round(boxOf(boot, c).w), 10);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (6) select.value updates option selected state on the same document nodes
// ---------------------------------------------------------------------------

test('single-doc select: select.value updates option selected state on the same nodes the resolver and render see', async () => {
  const css = [
    'body { margin: 0; }',
    'option[value="b"] { color: rgb(0, 200, 0); }',
    'option[value="a"] { color: rgb(200, 0, 0); }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<select id="sel"><option id="optA" value="a">Alpha</option><option id="optB" value="b">Beta</option></select>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const sel = boot.doc.getElementById('sel');
    const optA = boot.doc.getElementById('optA');
    const optB = boot.doc.getElementById('optB');
    const resolver = boot.runtimeHandle.styleResolver;
    assert.equal(sel.value, 'a');
    assert.equal(optA.selected, true);
    assert.equal(optB.selected, false);
    assert.deepEqual(rgba255(resolver.resolveNode(optB, { viewport: VP })), [0, 200, 0, 255]);
    assert.deepEqual(rgba255(resolver.resolveNode(optA, { viewport: VP })), [200, 0, 0, 255]);

    sel.value = 'b';
    assert.equal(sel.value, 'b');
    assert.equal(optA.selected, false, 'option A selectedness clears on the live node');
    assert.equal(optA._selected, false);
    assert.equal(optB.selected, true, 'option B selectedness sets on the live node');
    assert.equal(optB._selected, true);

    // The runtime/resolver view is the same node object: resolveNode returns
    // and stamps records on these exact nodes, and the next frame flushes the
    // select dirty record without any mirror staleness.
    assert.equal(boot.runtimeHandle.doc.getElementById('optB'), optB);
    assert.equal(resolver.resolveNode(optB, { viewport: VP }), resolver.getStyleRecordV2(optB));
    assert.equal(resolver.resolveNode(optA, { viewport: VP }), resolver.getStyleRecordV2(optA));
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.doc.hasPendingDirty(), false);
    assert.equal(optB.selected, true, 'selected state survives the rendered frame on the same node');
    assert.equal(optA.selected, false);
    assert.equal(boot.runtimeHandle.doc.getElementById('optB').selected, true, 'runtime document sees the updated option');
    assert.deepEqual(rgba255(resolver.resolveNode(optB, { viewport: VP })), [0, 200, 0, 255]);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (7) Detached node geometry never serves a stale box
// ---------------------------------------------------------------------------

test('single-doc detached geometry: removing a node drops its layout box and re-inserted nodes use their own new box', async () => {
  const css = 'body { margin: 0; } #box { display: block; width: 40px; height: 20px; background: rgb(0, 0, 255); }';
  const { boot } = await createRealBoot(css, '<div id="wrap"><div id="box"></div></div>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const wrap = boot.doc.getElementById('wrap');
    const box = boot.doc.getElementById('box');
    assert.equal(Math.round(box.getBoundingClientRect().width), 40);
    assert.ok(boxOf(boot, box), 'initial box exists');

    wrap.removeChild(box);
    assert.equal(box.parentNode, null);
    const detachedRect = box.getBoundingClientRect();
    assert.equal(detachedRect.width, 0, 'detached node does not serve its old layout box');
    assert.equal(detachedRect.height, 0);
    assert.equal(boxOf(boot, box), null, 'detached node has no runtime layout box after the flush');
    assert.equal(boot.doc.getElementById('box'), null);

    // A new element with the same id must get its own box, not an orphaned one.
    const fresh = boot.doc.createElement('div');
    fresh.id = 'box';
    fresh.style.cssText = 'width: 123px; height: 45px; background: rgb(0 255 0)';
    wrap.appendChild(fresh);
    assert.equal(fresh.nodeId !== box.nodeId, true, 'new element has its own node identity');
    assert.equal(boot.render(32).rendered, true);
    const freshRect = fresh.getBoundingClientRect();
    assert.equal(Math.round(freshRect.width), 123, 'new node uses its own box');
    assert.equal(Math.round(freshRect.height), 45);
    assert.equal(boxOf(boot, fresh) !== null, true);
    assert.equal(boxOf(boot, box), null, 'old detached node still has no box');
    assert.equal(box.getBoundingClientRect().width, 0, 'old detached node stays zero-rect');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Boot init timing: early game-script getComputedStyle (before assembly step)
// ---------------------------------------------------------------------------

test('single-doc boot timing: getComputedStyle inside an init-time game script sees the <style> cascade before the assembly exists', async () => {
  const css = '#s { display: flex; width: 50px; height: 30px; color: rgb(10, 20, 30); }';
  const seen = [];
  const { boot } = await createRealBoot(css, '<div id="s">probe</div><script>probe</script>', {
    run(record) {
      const win = record.win;
      const el = win.document.getElementById('s');
      const cs = win.getComputedStyle(el);
      seen.push({
        display: cs.display,
        width: cs.width,
        height: cs.height,
        color: cs.color,
        colorProp: cs.getPropertyValue('color'),
      });
    },
  });
  try {
    assert.equal(seen.length, 1, 'game script ran during init (before the assembly is created)');
    assert.deepEqual(seen[0], {
      display: 'flex',
      width: '50px',
      height: '30px',
      color: 'rgb(10, 20, 30)',
      colorProp: 'rgb(10, 20, 30)',
    });

    // After init the same live node resolves through the shared assembly resolver.
    const el = boot.doc.getElementById('s');
    const after = boot.window.getComputedStyle(el);
    assert.equal(after.display, 'flex');
    assert.equal(after.width, '50px');
    assert.equal(after.height, '30px');
    assert.equal(after.color, 'rgb(10, 20, 30)');
    assert.equal(boot.runtimeHandle.doc, boot.doc, 'single tree throughout init and steady state');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (8) Hover / pseudo state via _pseudo on the same tree
// ---------------------------------------------------------------------------

test('single-doc pseudo state: node._pseudo hover drives resolver style and layout on the same tree', async () => {
  const css = [
    'body { margin: 0; }',
    '.btn { display: block; width: 100px; height: 30px; color: rgb(10, 10, 10); }',
    '.btn:hover { width: 180px; color: rgb(200, 10, 10); }',
    '.btn:focus { height: 70px; }',
  ].join('\n');
  const { boot } = await createRealBoot(css, '<button id="btn" class="btn">Go</button>');
  try {
    assert.equal(boot.render(16).rendered, true);
    const btn = boot.doc.getElementById('btn');
    const resolver = boot.runtimeHandle.styleResolver;
    assert.equal(Math.round(btn.clientWidth), 100);
    assert.deepEqual(rgba255(resolver.resolveNode(btn, { viewport: VP })), [10, 10, 10, 255]);

    btn.setPseudoState('hover', true);
    assert.equal(btn._pseudo.has('hover'), true);
    assert.equal(boot.render(32).rendered, true);
    assert.equal(Math.round(btn.clientWidth), 180, ':hover width rule applied from node._pseudo');
    const hovered = resolver.resolveNode(btn, { viewport: VP });
    assert.equal(resolver.getStyleRecordV2(btn), hovered, 'hovered v2 row resolves on the same node');
    assert.deepEqual(rgba255(hovered), [200, 10, 10, 255], ':hover color applied');

    btn.setPseudoState('hover', false);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(Math.round(btn.clientWidth), 100, 'hover off restores base width');
    assert.deepEqual(rgba255(resolver.resolveNode(btn, { viewport: VP })), [10, 10, 10, 255]);

    btn.setPseudoState('focus', true);
    assert.equal(boot.render(64).rendered, true);
    assert.equal(Math.round(btn.clientHeight), 70, ':focus height rule applied');
    btn.setPseudoState('focus', false);
    assert.equal(boot.render(80).rendered, true);
    assert.equal(Math.round(btn.clientHeight), 30);
  } finally {
    boot.dispose();
  }
});
