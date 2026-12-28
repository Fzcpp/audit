import test from 'node:test';
import assert from 'node:assert/strict';
import {
  el,
  text,
  makeStyle,
  layout,
  charMeasurer,
  getStyleRecord,
} from './helpers.mjs';
import {
  createJsLayout,
  layoutTree,
  layoutPseudos,
  lookupPseudoBox,
  PSEUDO_BEFORE,
  PSEUDO_AFTER,
  PSEUDO_ELEMENTS,
  LAYOUT_SPEC,
} from '../../src/air-layout/js-layout.mjs';
import {
  createLayoutEngine,
  createWasmLayoutAdapter,
} from '../../src/air-layout/engine.mjs';
import { STYLE_U32 } from '../../src/air-contracts/style-contract.mjs';
import * as indexExports from '../../src/air-layout/index.mjs';

const VIEWPORT = { width: 300, height: 200 };

function pseudoStore() {
  const styles = new Map();
  const contents = new Map();
  function set(origin, pseudo, styleSpec, content) {
    let byPseudo = styles.get(origin);
    if (!byPseudo) {
      byPseudo = new Map();
      styles.set(origin, byPseudo);
    }
    const rec = makeStyle(styleSpec || {});
    byPseudo.set(pseudo, rec);
    if (content !== undefined) {
      let byContent = contents.get(origin);
      if (!byContent) {
        byContent = new Map();
        contents.set(origin, byContent);
      }
      byContent.set(pseudo, content);
    }
    return rec;
  }
  const options = {
    getPseudoStyle: (node, pseudo) => {
      const byPseudo = styles.get(node);
      return (byPseudo && byPseudo.get(pseudo)) || null;
    },
    getPseudoContent: (node, pseudo) => {
      const byContent = contents.get(node);
      return byContent ? byContent.get(pseudo) : undefined;
    },
  };
  return { set, styles, contents, options };
}

function pbox(res, origin, pseudo = PSEUDO_BEFORE) {
  return lookupPseudoBox(res.pseudos, origin, pseudo);
}

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function contentRect(box) {
  return box ? [box.contentX, box.contentY, box.contentW, box.contentH] : null;
}

function linesOf(box) {
  return box ? box.lines.map((l) => [l.x, l.y, l.w, l.h]) : null;
}

// ---------------------------------------------------------------------------
// No-callback parity
// ---------------------------------------------------------------------------

test('no pseudo callbacks: nodes/stats unchanged and pseudos is an empty Map (null callbacks keep parity)', () => {
  function build() {
    const span = el({ display: 'inline', padding: 2 }, [text('A')]);
    const bar = el({ width: 40, height: 10 });
    const root = el({ width: 200, padding: 5, overflow: 'hidden' }, [span, bar]);
    return { span, bar, root };
  }
  const t1 = build();
  const e1 = createJsLayout();
  const r1 = e1.layoutTree(t1.root, { getStyleRecord, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  assert.ok(r1.pseudos instanceof Map);
  assert.equal(r1.pseudos.size, 0);
  assert.equal(r1.nodes.size, 4);
  assert.equal(r1.stats.nodeCount, 4);
  assert.equal(r1.stats.measuredTextNodes, 1);

  const t2 = build();
  const e2 = createJsLayout();
  const r2 = e2.layoutTree(t2.root, {
    getStyleRecord,
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: () => null,
    getPseudoBox: () => null,
    getPseudoContent: () => 'SHOULD_NOT_APPEAR',
  });
  assert.equal(r2.pseudos.size, 0);
  assert.deepEqual([...r2.nodes.values()], [...r1.nodes.values()]);
  assert.deepEqual(r2.stats, r1.stats);

  const t3 = build();
  const e3 = createJsLayout();
  const r3 = e3.layoutTree(t3.root, { getStyleRecord, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual([...r3.nodes.values()], [...r1.nodes.values()]);
  assert.equal(layoutPseudos(t3.root, { getStyleRecord, viewport: VIEWPORT }).size, 0);
  assert.equal(LAYOUT_SPEC.pseudoElementsVia, 'options.getPseudoStyle|options.getPseudoBox|options.getPseudoContent');
  assert.equal(indexExports.layoutPseudos, layoutPseudos);
  assert.equal(indexExports.lookupPseudoBox, lookupPseudoBox);
  assert.deepEqual(PSEUDO_ELEMENTS, ['::before', '::after']);
});

// ---------------------------------------------------------------------------
// Block placement
// ---------------------------------------------------------------------------

test('::before block is the first block child and pushes origin content down', () => {
  const store = pseudoStore();
  const child = el({ height: 30 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::before', { display: 'block', width: 120, height: 20 });
  store.set(root, '::after', { display: 'block', width: 80, height: 10 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  assert.deepEqual(rect(res.nodes.get(root)), [0, 0, 200, 60]);
  assert.deepEqual(rect(res.nodes.get(child)), [0, 20, 200, 30]);
  const before = pbox(res, root, '::before');
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(before), [0, 0, 120, 20]);
  assert.deepEqual(rect(after), [0, 50, 80, 10]);
  assert.deepEqual(before.lines, []);
  assert.deepEqual(after.lines, []);
  assert.deepEqual(contentRect(before), [0, 0, 120, 20]);
  assert.equal(res.nodes.has(root), true);
  assert.equal(res.nodes.has(child), true);
  assert.equal(res.nodes.size, 2, 'synthetic pseudo nodes never enter nodes map');
});

test('::after block sits after origin children and carries generated content lines', () => {
  const store = pseudoStore();
  const child = el({ height: 30 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::after', { display: 'block' }, '"END"');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(after), [0, 30, 200, 20]);
  assert.deepEqual(contentRect(after), [0, 30, 200, 20]);
  assert.deepEqual(linesOf(after), [[0, 30, 30, 20]]);
  assert.deepEqual(rect(res.nodes.get(root)), [0, 0, 200, 50]);
  assert.equal(lookupPseudoBox(res.pseudos, root, ':after'), after);
  assert.equal(lookupPseudoBox(res.pseudos, root, 'after'), after);
});

// ---------------------------------------------------------------------------
// Inline flow
// ---------------------------------------------------------------------------

test('inline ::before / ::after flow with origin inline children in document order', () => {
  const store = pseudoStore();
  const span = el({ display: 'inline' }, [text('B')]);
  const a = text('A');
  const root = el({ width: 300 }, [a, span]);
  store.set(root, '::before', { display: 'inline' }, 'L');
  store.set(root, '::after', { display: 'inline' }, 'R');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const before = pbox(res, root, '::before');
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(before), [0, 0, 10, 20]);
  assert.deepEqual(rect(res.nodes.get(a)), [10, 0, 10, 20]);
  assert.deepEqual(rect(res.nodes.get(span)), [20, 0, 10, 20]);
  assert.deepEqual(rect(after), [30, 0, 10, 20]);
  assert.deepEqual(linesOf(before), [[0, 0, 10, 20]]);
  assert.deepEqual(linesOf(after), [[30, 0, 10, 20]]);
  assert.deepEqual(rect(res.nodes.get(root)), [0, 0, 300, 20]);
});

test('inline-block pseudos shrink-to-fit content, honor padding, and size the line box', () => {
  const store = pseudoStore();
  const a = text('A');
  const root = el({ width: 300 }, [a]);
  store.set(root, '::before', { display: 'inline-block' }, 'B');
  store.set(root, '::after', { display: 'inline-block', padding: 2 }, 'CD');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const before = pbox(res, root, '::before');
  const after = pbox(res, root, '::after');
  // CSS2.1 §10.8.1: before/a baselines are their inner text lines' ascent
  // 14.8 (line 20 at fs16). after is a padded (2px) inline-block: box h 24,
  // baseline = padding 2 + inner text ascent 14.8 = 16.8, descent 7.2.
  // Shared ascent = 16.8, descent = max(7.2, 5.2) -> line 24;
  // before/a y = 16.8 - 14.8 = 2; after y = 16.8 - 16.8 = 0.
  assert.deepEqual(rect(before), [0, 2, 10, 20]);
  assert.deepEqual(rect(res.nodes.get(a)), [10, 2, 10, 20]);
  assert.deepEqual(rect(after), [20, 0, 24, 24]);
  assert.deepEqual(contentRect(after), [22, 2, 20, 20]);
  assert.deepEqual(linesOf(after), [[22, 2, 20, 20]]);
  assert.equal(res.nodes.get(root).h, 24);
});

test('pseudo content is measured through measureTextRun with the pseudo StyleRecord', () => {
  const store = pseudoStore();
  const root = el({ width: 200 }, []);
  const rec = store.set(root, '::before', { display: 'inline-block', width: 50 }, 'LOCKED');
  const measure = charMeasurer(10, 20);
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: measure });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 50, 40]);
  assert.deepEqual(linesOf(before), [[0, 0, 50, 20], [0, 20, 10, 20]]);
  const call = measure.calls.find((c) => c.text === 'LOCKED');
  assert.ok(call, 'measureTextRun called for pseudo content text');
  assert.equal(call.record, rec);
  assert.equal(call.maxWidth, 50);
  assert.equal(call.availableWidth, 50);

  const store2 = pseudoStore();
  const root2 = el({ width: 200 }, []);
  store2.set(root2, '::before', { display: 'inline-block' }, 'X');
  const custom = () => ({ width: 42, height: 17, lines: [{ x: 1, y: 2, w: 40, h: 15 }] });
  const res2 = layout(root2, { ...store2.options, viewport: VIEWPORT, measureTextRun: custom });
  const box2 = pbox(res2, root2, '::before');
  // Inner line: custom text box h17 at fs16 -> baseline offset (17-16)/2 +
  // 0.8*16 = 13.3, descent 3.7; default strut ascent 14.400000381469727,
  // descent 4.800000381469727 wins -> inner line box h 19.200000762939453
  // (box2.h) and text shifts down by 14.400000381469727 - 13.3 =
  // 1.1000003814697266; custom line frame y = 2 + 1.1 = 3.1000003814697266.
  assert.deepEqual(rect(box2), [0, 0, 42, 19.200000762939453]);
  assert.deepEqual(linesOf(box2), [[1, 3.1000003814697266, 40, 15]]);
  assert.equal(lookupPseudoBox(res2.pseudos, root2, '::before'), box2);
});

// ---------------------------------------------------------------------------
// Content sizing / wrapping
// ---------------------------------------------------------------------------

test('block pseudo fixed width wraps content text and reports wrapped lines', () => {
  const store = pseudoStore();
  const child = el({ height: 10 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::before', { display: 'block', width: 60 }, 'ABCDEFG');
  const measure = charMeasurer(10, 20);
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: measure });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 60, 40]);
  assert.deepEqual(contentRect(before), [0, 0, 60, 40]);
  assert.deepEqual(linesOf(before), [[0, 0, 60, 20], [0, 20, 10, 20]]);
  assert.deepEqual(rect(res.nodes.get(child)), [0, 40, 200, 10]);
  assert.equal(res.nodes.get(root).h, 50);
  assert.ok(measure.calls.some((c) => c.text === 'ABCDEFG' && c.maxWidth === 60 && c.availableWidth === 60));
});

test('inline-block pseudo fixed width wraps content text inside its inline position', () => {
  const store = pseudoStore();
  const a = text('A');
  const root = el({ width: 200 }, [a]);
  store.set(root, '::after', { display: 'inline-block', width: 35 }, 'ABCDEFGH');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(after), [10, 0, 35, 60]);
  assert.deepEqual(linesOf(after), [
    [10, 0, 30, 20],
    [10, 20, 30, 20],
    [10, 40, 20, 20],
  ]);
  assert.equal(res.nodes.get(root).h, 60);
});

test('block pseudo box-sizing content-box adds padding/border to explicit width/height', () => {
  const store = pseudoStore();
  const child = el({ height: 5 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::before', {
    display: 'block', width: 80, height: 30, padding: 5, border: 1,
  }, 'X');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 92, 42]);
  assert.deepEqual(contentRect(before), [6, 6, 80, 30]);
  assert.deepEqual(linesOf(before), [[6, 6, 10, 20]]);
  assert.deepEqual(rect(res.nodes.get(child)), [0, 42, 200, 5]);
});

test('block pseudo box-sizing border-box keeps explicit border box and derives content box', () => {
  const store = pseudoStore();
  const root = el({ width: 200 }, []);
  store.set(root, '::before', {
    display: 'block', boxSizing: 'border-box', width: 100, height: 50, padding: 8, border: 2,
  }, 'X');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 100, 50]);
  assert.deepEqual(contentRect(before), [10, 10, 80, 30]);
  assert.deepEqual(linesOf(before), [[10, 10, 10, 20]]);
  assert.equal(res.nodes.get(root).h, 50);
});

test('pseudo content white-space normal wraps while nowrap keeps a single overflowing line', () => {
  const store = pseudoStore();
  const rootNormal = el({ width: 200 }, []);
  store.set(rootNormal, '::before', { display: 'block', width: 30 }, 'ABCDEF');
  const normal = layout(rootNormal, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const normalBox = pbox(normal, rootNormal, '::before');
  assert.deepEqual(rect(normalBox), [0, 0, 30, 40]);
  assert.deepEqual(linesOf(normalBox), [[0, 0, 30, 20], [0, 20, 30, 20]]);

  const store2 = pseudoStore();
  const rootNowrap = el({ width: 200 }, []);
  store2.set(rootNowrap, '::before', { display: 'block', width: 30, whiteSpace: 'nowrap' }, 'ABCDEF');
  const nowrap = layout(rootNowrap, { ...store2.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const nowrapBox = pbox(nowrap, rootNowrap, '::before');
  assert.deepEqual(rect(nowrapBox), [0, 0, 30, 20]);
  assert.deepEqual(linesOf(nowrapBox), [[0, 0, 60, 20]]);
});

// ---------------------------------------------------------------------------
// Content value normalization
// ---------------------------------------------------------------------------

test('CSS content strings decode escapes and concatenated quoted literals; raw text stays literal', () => {
  const cases = [
    ['"\\2022 "', 10],
    ['"LOCKED"', 60],
    ['"AB" "CD"', 40],
    ['"a\\"b"', 30],
    ['"\\41 B"', 20],
    ['RAW', 30],
  ];
  for (const [content, expectedWidth] of cases) {
    const store = pseudoStore();
    const root = el({ width: 200 }, []);
    store.set(root, '::before', { display: 'inline-block' }, content);
    const measure = charMeasurer(10, 20);
    const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: measure });
    const before = pbox(res, root, '::before');
    assert.deepEqual(rect(before), [0, 0, expectedWidth, 20], `content ${content}`);
    const measuredText = measure.calls[measure.calls.length - 1].text;
    assert.equal(measuredText.length * 10, expectedWidth, `decoded length for ${content}`);
  }
  const store = pseudoStore();
  const root = el({ width: 200 }, []);
  store.set(root, '::before', { display: 'inline-block' }, '"\\2022 "');
  const measure = charMeasurer(10, 20);
  layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: measure });
  assert.ok(measure.calls.some((c) => c.text === '\u2022'));
});

test('content none/normal/skip/display:none/null style suppress pseudo generation; quoted "none" renders', () => {
  for (const content of ['none', ' normal ', { skip: true }, { enabled: false }]) {
    const store = pseudoStore();
    const root = el({ width: 300 }, []);
    store.set(root, '::before', { display: 'block', width: 50, height: 10 }, content);
    const res = layout(root, { ...store.options, viewport: VIEWPORT });
    assert.equal(res.pseudos.size, 0, `content ${JSON.stringify(content)}`);
    assert.equal(res.nodes.get(root).h, 0);
  }
  const storeBox = pseudoStore();
  const rootBox = el({ width: 300 }, []);
  const rec = makeStyle({ display: 'block', width: 50, height: 10 });
  const resBox = layout(rootBox, {
    viewport: VIEWPORT,
    getPseudoBox: (n, p) => (n === rootBox && p === '::before' ? { style: rec, content: 'none' } : null),
  });
  assert.equal(resBox.pseudos.size, 0);

  const storeDisplay = pseudoStore();
  const rootDisplay = el({ width: 300 }, []);
  storeDisplay.set(rootDisplay, '::before', { display: 'none', width: 50, height: 10 }, 'X');
  assert.equal(layout(rootDisplay, { ...storeDisplay.options, viewport: VIEWPORT }).pseudos.size, 0);

  const rootNull = el({ width: 300 }, []);
  const resNull = layout(rootNull, {
    viewport: VIEWPORT,
    getPseudoStyle: () => null,
    getPseudoContent: () => 'X',
  });
  assert.equal(resNull.pseudos.size, 0);

  const storeQuoted = pseudoStore();
  const rootQuoted = el({ width: 300 }, []);
  storeQuoted.set(rootQuoted, '::before', { display: 'inline-block' }, '"none"');
  const resQuoted = layout(rootQuoted, { ...storeQuoted.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const quoted = pbox(resQuoted, rootQuoted, '::before');
  assert.deepEqual(rect(quoted), [0, 0, 40, 20]);
  assert.deepEqual(linesOf(quoted), [[0, 0, 40, 20]]);
});

// ---------------------------------------------------------------------------
// Descriptor callbacks (getPseudoBox / getPseudoStyle)
// ---------------------------------------------------------------------------

test('getPseudoBox descriptor supplies style, content and marginAuto; getPseudoStyle accepts descriptor form', () => {
  const root = el({ width: 300 }, []);
  const rec = makeStyle({ display: 'block', width: 80, height: 20 });
  const res = layout(root, {
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getPseudoBox: (n, p) => (n === root && p === '::before'
      ? { style: rec, content: 'X', marginAuto: { left: true, right: true } }
      : null),
  });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [110, 0, 80, 20]);
  assert.deepEqual(linesOf(before), [[110, 0, 10, 20]]);

  const root2 = el({ width: 300 }, []);
  const rec2 = makeStyle({ display: 'inline-block' });
  const res2 = layout(root2, {
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === root2 && p === '::after' ? { styleRecord: rec2, text: 'Y' } : null),
  });
  const after2 = pbox(res2, root2, '::after');
  assert.deepEqual(rect(after2), [0, 0, 10, 20]);
  assert.deepEqual(linesOf(after2), [[0, 0, 10, 20]]);
});

test('getPseudoBox takes precedence over getPseudoStyle and falls back per pseudo when it returns null', () => {
  const root = el({ width: 300 }, []);
  const boxRec = makeStyle({ display: 'block', width: 40, height: 10 });
  const styleRec = makeStyle({ display: 'block', width: 100, height: 10 });
  const res = layout(root, {
    viewport: VIEWPORT,
    getPseudoBox: (n, p) => (n === root && p === '::before' ? { style: boxRec, content: '' } : null),
    getPseudoStyle: (n, p) => (n === root ? styleRec : null),
  });
  const before = pbox(res, root, '::before');
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(before), [0, 0, 40, 10]);
  assert.deepEqual(rect(after), [0, 10, 100, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('getPseudoBox suppression-only descriptors are authoritative and never fall back to getPseudoStyle', () => {
  const suppressors = [
    { skip: true },
    { enabled: false },
    { content: 'none' },
    { content: 'normal' },
  ];
  for (const suppressor of suppressors) {
    const root = el({ width: 300 }, []);
    const fallbackRec = makeStyle({ display: 'block', width: 50, height: 10 });
    const styleCalls = [];
    const res = layout(root, {
      viewport: VIEWPORT,
      getPseudoBox: (n, p) => (n === root && p === '::before' ? suppressor : null),
      getPseudoStyle: (n, p) => {
        if (n === root) styleCalls.push(p);
        return n === root ? fallbackRec : null;
      },
    });
    assert.equal(pbox(res, root, '::before'), null, `suppressor ${JSON.stringify(suppressor)}`);
    assert.equal(res.pseudos.has(root), true, `::after still generated for ${JSON.stringify(suppressor)}`);
    assert.deepEqual(rect(pbox(res, root, '::after')), [0, 0, 50, 10]);
    assert.deepEqual(styleCalls, ['::after'], 'getPseudoStyle is not consulted for the suppressed pseudo');
    assert.equal(res.nodes.get(root).h, 10);
  }
});

test('raw ArrayBuffer and TypedArray StyleRecords generate pseudo boxes', () => {
  const root = el({ width: 300 }, []);
  const rec = makeStyle({ display: 'block', width: 50, height: 10 });
  const res = layout(root, {
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === root && p === '::before' ? rec.buffer : null),
    getPseudoContent: (n, p) => (n === root && p === '::before' ? 'X' : undefined),
  });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 50, 10]);
  assert.deepEqual(linesOf(before), [[0, 0, 10, 20]]);

  const root2 = el({ width: 300 }, []);
  const rec2 = makeStyle({ display: 'block', width: 50, height: 10 });
  const res2 = layout(root2, {
    viewport: VIEWPORT,
    getPseudoBox: (n, p) => (n === root2 && p === '::before' ? { style: rec2.buffer, content: '' } : null),
  });
  assert.deepEqual(rect(pbox(res2, root2, '::before')), [0, 0, 50, 10]);

  const root3 = el({ width: 300 }, []);
  const rec3 = makeStyle({ display: 'block', width: 50, height: 10 });
  const res3 = layout(root3, {
    viewport: VIEWPORT,
    getPseudoStyle: (n, p) => (n === root3 && p === '::before' ? new Uint32Array(rec3.buffer) : null),
  });
  assert.deepEqual(rect(pbox(res3, root3, '::before')), [0, 0, 50, 10]);
});

test('malformed pseudo style records degrade to no box instead of throwing out of layoutTree', () => {
  const malformed = [
    { buffer: 123 },
    { u32: 'abc' },
    { f32: {}, u32: {} },
    { style: { buffer: 123 } },
    { styleRecord: { u32: 'abc' } },
  ];
  for (const bad of malformed) {
    const root = el({ width: 300 }, []);
    let res;
    assert.doesNotThrow(() => {
      res = layout(root, {
        viewport: VIEWPORT,
        getPseudoStyle: (n, p) => (n === root && p === '::before' ? bad : null),
      });
    }, `malformed ${JSON.stringify(bad)}`);
    assert.equal(pbox(res, root, '::before'), null, `malformed ${JSON.stringify(bad)}`);
    assert.equal(res.pseudos.size, 0);
    assert.equal(res.nodes.get(root).h, 0);
  }

  const root = el({ width: 300 }, []);
  const res = layout(root, {
    viewport: VIEWPORT,
    getPseudoStyle: (n, p) => (n === root ? makeStyle({ display: 'block', width: 50, height: 10 }) : null),
    getPseudoBox: (n, p) => (n === root && p === '::before' ? { buffer: 123 } : null),
  });
  assert.equal(pbox(res, root, '::before'), null, 'malformed getPseudoBox object is authoritative, no fallback');
  assert.deepEqual(rect(pbox(res, root, '::after')), [0, 0, 50, 10]);
});

// ---------------------------------------------------------------------------
// Clipping
// ---------------------------------------------------------------------------

test('pseudo clipRect intersects ancestor overflow clip and origin overflow padding box', () => {
  const store = pseudoStore();
  const origin = el({ width: 80, height: 40, overflow: 'hidden' });
  const origin2 = el({ width: 40, height: 20 });
  const root = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 60, padding: 10, border: 5 }, [origin, origin2]);
  store.set(origin, '::before', { display: 'block', width: 120, height: 100 });
  store.set(origin2, '::before', { display: 'block', width: 100, height: 30 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  const rootBox = res.nodes.get(root);
  assert.deepEqual(rootBox.clipRect, null);
  assert.deepEqual(rect(res.nodes.get(origin)), [15, 15, 80, 40]);
  assert.deepEqual(res.nodes.get(origin).clipRect, [5, 5, 90, 50]);

  const before = pbox(res, origin, '::before');
  assert.deepEqual(rect(before), [15, 15, 120, 100]);
  assert.deepEqual(before.clipRect, [15, 15, 80, 40]);

  const before2 = pbox(res, origin2, '::before');
  assert.deepEqual(rect(before2), [15, 55, 100, 30]);
  assert.deepEqual(before2.clipRect, [5, 5, 90, 50]);
});

test('absolute pseudo positions in origin padding box and clips; fixed pseudo escapes overflow clip', () => {
  const store = pseudoStore();
  const root = el({ position: 'relative', boxSizing: 'border-box', width: 100, height: 80, padding: 10 }, []);
  store.set(root, '::before', { display: 'block', position: 'absolute', left: 5, top: 6, width: 20, height: 10 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [5, 6, 20, 10]);
  assert.equal(before.clipRect, null);
  assert.equal(res.nodes.get(root).h, 80);

  const store2 = pseudoStore();
  const root2 = el({ position: 'relative', overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 50 }, []);
  store2.set(root2, '::before', { display: 'block', position: 'absolute', left: 80, top: 0, width: 50, height: 20 });
  const res2 = layout(root2, { ...store2.options, viewport: VIEWPORT });
  const before2 = pbox(res2, root2, '::before');
  assert.deepEqual(rect(before2), [80, 0, 50, 20]);
  assert.deepEqual(before2.clipRect, [0, 0, 100, 50]);

  const store3 = pseudoStore();
  const origin = el({ width: 100, height: 40 });
  const root3 = el({ overflow: 'hidden', width: 100, height: 50 }, [origin]);
  store3.set(origin, '::before', { display: 'block', position: 'fixed', left: 2, top: 3, width: 30, height: 10 });
  const res3 = layout(root3, { ...store3.options, viewport: VIEWPORT });
  const fixed = pbox(res3, origin, '::before');
  assert.deepEqual(rect(fixed), [2, 3, 30, 10]);
  assert.equal(fixed.clipRect, null);
  assert.equal(res3.nodes.get(origin).h, 40);
});

test('overflow scroll computes scrollWidth from pseudo boxes', () => {
  const store = pseudoStore();
  const root = el({ overflow: 'scroll', boxSizing: 'border-box', width: 100, height: 50 }, []);
  store.set(root, '::before', { display: 'block', width: 160, height: 20 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 160, 20]);
  assert.deepEqual(before.clipRect, [0, 0, 100, 50]);
  assert.equal(res.nodes.get(root).scrollWidth, 160);
});

// ---------------------------------------------------------------------------
// Multiple origins & nested origins
// ---------------------------------------------------------------------------

test('multiple origin elements keep independently keyed pseudo maps', () => {
  const store = pseudoStore();
  const a = el({ width: 200, height: 30 });
  const b = el({ width: 100, height: 20 });
  const c = el({ width: 50, height: 5 });
  const root = el({ width: 300 }, [a, b, c]);
  store.set(a, '::before', { display: 'block', width: 50, height: 10 });
  store.set(a, '::after', { display: 'block', width: 60, height: 10 });
  store.set(b, '::after', { display: 'block', width: 70, height: 5 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  assert.equal(res.pseudos.size, 2);
  assert.deepEqual([...res.pseudos.get(a).keys()], ['::before', '::after']);
  assert.deepEqual([...res.pseudos.get(b).keys()], ['::after']);
  assert.equal(res.pseudos.has(c), false);
  assert.equal(res.pseudos.has(root), false);
  assert.deepEqual(rect(pbox(res, a, '::before')), [0, 0, 50, 10]);
  assert.deepEqual(rect(pbox(res, a, '::after')), [0, 10, 60, 10]);
  assert.deepEqual(rect(pbox(res, b, '::after')), [0, 30, 70, 5]);
  assert.deepEqual(rect(res.nodes.get(b)), [0, 30, 100, 20]);
  assert.equal(res.nodes.size, 4);
});

// ---------------------------------------------------------------------------
// Flex / grid origins
// ---------------------------------------------------------------------------

test('flex origin places ::before first and ::after last as flex items with grow', () => {
  const store = pseudoStore();
  const child = el({ width: 40, height: 30 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [child]);
  store.set(root, '::before', { display: 'block', width: 50, height: 20, flexGrow: 1 });
  store.set(root, '::after', { display: 'block', width: 50, height: 20, flexGrow: 1 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  assert.deepEqual(rect(pbox(res, root, '::before')), [0, 0, 80, 20]);
  assert.deepEqual(rect(res.nodes.get(child)), [80, 0, 40, 30]);
  assert.deepEqual(rect(pbox(res, root, '::after')), [120, 0, 80, 20]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('grid origin places ::before and ::after as first/last grid items in auto cells', () => {
  const store = pseudoStore();
  const child = el({ width: 50, height: 20 });
  const root = el({ display: 'grid', width: 300 }, [child]);
  store.set(root, '::before', { display: 'block', width: 40, height: 20 }, 'A');
  store.set(root, '::after', { display: 'block', width: 30, height: 20 }, 'B');
  const res = layout(root, {
    ...store.options,
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '100px 100px 100px' } : null),
  });
  const before = pbox(res, root, '::before');
  const after = pbox(res, root, '::after');
  assert.deepEqual(rect(before), [0, 0, 40, 20]);
  assert.deepEqual(rect(res.nodes.get(child)), [100, 0, 50, 20]);
  assert.deepEqual(rect(after), [200, 0, 30, 20]);
  assert.deepEqual(linesOf(before), [[0, 0, 10, 20]]);
  assert.equal(res.nodes.get(root).h, 20);
});

// ---------------------------------------------------------------------------
// Auto margins on pseudo boxes
// ---------------------------------------------------------------------------

test('block pseudo NaN auto margin slots center it inside the origin content box', () => {
  const store = pseudoStore();
  const child = el({ height: 10 });
  const root = el({ width: 300 }, [child]);
  const rec = store.set(root, '::before', {
    display: 'block', width: 80, height: 20, marginLeft: 'auto', marginRight: 'auto',
  });
  assert.equal(Number.isNaN(rec.f32[STYLE_U32.ML]), true, 'makeStyle writes NaN marker into ML slot');
  assert.equal(Number.isNaN(rec.f32[STYLE_U32.MR]), true, 'makeStyle writes NaN marker into MR slot');
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  assert.deepEqual(rect(pbox(res, root, '::before')), [110, 0, 80, 20]);
  assert.deepEqual(rect(res.nodes.get(child)), [0, 20, 300, 10]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('pseudo auto margins resolve from getMarginAuto hook (pseudo node metadata) and descriptor marginAuto', () => {
  const store = pseudoStore();
  const root = el({ width: 300 }, []);
  store.set(root, '::after', { display: 'block', width: 100, height: 10 });
  const seenPseudoNodes = [];
  const res = layout(root, {
    ...store.options,
    viewport: VIEWPORT,
    getMarginAuto: (node) => {
      if (node && node.pseudo === '::after' && node.pseudoOf === root) {
        seenPseudoNodes.push(node);
        return 'left';
      }
      return null;
    },
  });
  assert.deepEqual(rect(pbox(res, root, '::after')), [200, 0, 100, 10]);
  assert.equal(seenPseudoNodes.length >= 1, true);
  assert.equal(seenPseudoNodes[0].nodeType, 1);
  assert.equal(seenPseudoNodes[0].tag, '::after');

  const root2 = el({ width: 300 }, []);
  const rec2 = makeStyle({ display: 'block', width: 60, height: 10 });
  const res2 = layout(root2, {
    viewport: VIEWPORT,
    getPseudoBox: (n, p) => (n === root2 && p === '::before'
      ? { style: rec2, content: '', marginAuto: { left: true, right: true } }
      : null),
  });
  assert.deepEqual(rect(pbox(res2, root2, '::before')), [120, 0, 60, 10]);
});

// ---------------------------------------------------------------------------
// Standalone API, engine integration, hidden origins
// ---------------------------------------------------------------------------

test('layoutPseudos returns the pseudo map directly and lookupPseudoBox normalizes aliases', () => {
  const root = el({ width: 200 }, []);
  const beforeRec = makeStyle({ display: 'block', width: 40, height: 10 });
  const afterRec = makeStyle({ display: 'block', width: 60, height: 10 });
  const opts = {
    getStyleRecord,
    viewport: VIEWPORT,
    getPseudoStyle: (n, p) => (n === root ? (p === '::before' ? beforeRec : afterRec) : null),
    getPseudoContent: () => '',
  };
  const pseudos = layoutPseudos(root, opts);
  assert.ok(pseudos instanceof Map);
  const before = lookupPseudoBox(pseudos, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 40, 10]);
  for (const alias of [':before', 'before', ' BEFORE ', '::before']) {
    assert.equal(lookupPseudoBox(pseudos, root, alias), before);
  }
  const after = lookupPseudoBox(pseudos, root, ':after');
  assert.deepEqual(rect(after), [0, 10, 60, 10]);
  assert.equal(lookupPseudoBox(pseudos, root, '::first-line'), null);
  assert.equal(lookupPseudoBox(pseudos, el({}), '::before'), null);
  assert.equal(lookupPseudoBox(null, root, '::before'), null);
  assert.equal(lookupPseudoBox(new Map(), root, '::before'), null);

  const res = layoutTree(root, opts);
  assert.equal(lookupPseudoBox(res.pseudos, root, '::before'), res.pseudos.get(root).get('::before'));
  assert.deepEqual(res.pseudos.get(root).get('::after'), after);
  assert.equal(layoutPseudos(root, { getStyleRecord, viewport: VIEWPORT }).size, 0);
});

test('createLayoutEngine defaults pseudo callbacks, honors per-call overrides, and exposes layoutPseudos', () => {
  const root = el({ width: 100 }, []);
  const rec = makeStyle({ display: 'inline-block', width: 30, height: 20 });
  const engine = createLayoutEngine({
    getPseudoStyle: (node, pseudo) => (node === root && pseudo === '::before' ? rec : null),
    getPseudoContent: (node, pseudo) => (node === root && pseudo === '::before' ? 'XY' : undefined),
  });
  const baseOpts = { getStyleRecord, viewport: { width: 100, height: 50 }, measureTextRun: charMeasurer(10, 20) };
  const r1 = engine.layoutTree(root, baseOpts);
  const before = pbox(r1, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 30, 20]);
  assert.deepEqual(linesOf(before), [[0, 0, 20, 20]]);
  assert.equal(r1.nodes.get(root).h, 20);

  const r2 = engine.layoutTree(root, { ...baseOpts, getPseudoStyle: () => null });
  assert.equal(r2.pseudos.size, 0);
  assert.equal(r2.nodes.get(root).h, 0);

  const pseudos = engine.layoutPseudos(root, { ...baseOpts, getPseudoContent: () => 'Z' });
  const overridden = lookupPseudoBox(pseudos, root, '::before');
  assert.deepEqual(rect(overridden), [0, 0, 30, 20]);
  assert.deepEqual(linesOf(overridden), [[0, 0, 10, 20]]);

  const adapter = createWasmLayoutAdapter({
    getPseudoStyle: (node, pseudo) => (node === root && pseudo === '::after' ? makeStyle({ display: 'block', width: 15, height: 5 }) : null),
  });
  const r3 = adapter.layoutTree(root, baseOpts);
  assert.deepEqual(rect(lookupPseudoBox(r3.pseudos, root, '::after')), [0, 0, 15, 5]);
});

test('origins inside display:none subtrees or with display:none drop their pseudo boxes', () => {
  const store = pseudoStore();
  const hiddenChild = el({ width: 30, height: 30 });
  const hidden = el({ display: 'none' }, [hiddenChild]);
  const visible = el({ width: 100, height: 20 });
  const root = el({ width: 200 }, [hidden, visible]);
  store.set(root, '::before', { display: 'block', width: 5, height: 5 });
  store.set(hidden, '::before', { display: 'block', width: 50, height: 50 });
  store.set(hiddenChild, '::before', { display: 'block', width: 30, height: 30 });
  store.set(visible, '::after', { display: 'block', width: 20, height: 10 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT });
  assert.equal(res.pseudos.has(hidden), false);
  assert.equal(res.pseudos.has(hiddenChild), false);
  assert.equal(res.pseudos.has(root), true);
  assert.equal(res.pseudos.has(visible), true);
  assert.deepEqual(rect(pbox(res, root, '::before')), [0, 0, 5, 5]);
  assert.deepEqual(rect(res.nodes.get(visible)), [0, 5, 100, 20]);
  assert.deepEqual(rect(pbox(res, visible, '::after')), [0, 5, 20, 10]);
  assert.equal(res.nodes.get(root).h, 25);
  assert.equal(res.nodes.has(hidden), false);
  assert.equal(res.nodes.has(hiddenChild), false);

  const store2 = pseudoStore();
  const noneRoot = el({ display: 'none' }, []);
  store2.set(noneRoot, '::before', { display: 'block', width: 10, height: 10 });
  const res2 = layout(noneRoot, { ...store2.options, viewport: VIEWPORT });
  assert.equal(res2.nodes.size, 0);
  assert.equal(res2.pseudos.size, 0);
});

test('empty content still generates an explicit-size pseudo box; content callback is optional', () => {
  const store = pseudoStore();
  const child = el({ height: 10 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::before', {
    display: 'block', boxSizing: 'content-box', width: 4, height: 12, padding: 1, border: 1,
  }, '');
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  const before = pbox(res, root, '::before');
  assert.deepEqual(rect(before), [0, 0, 8, 16]);
  assert.deepEqual(contentRect(before), [2, 2, 4, 12]);
  assert.deepEqual(before.lines, []);
  assert.deepEqual(rect(res.nodes.get(child)), [0, 16, 200, 10]);

  const root2 = el({ width: 100 }, []);
  const rec2 = makeStyle({ display: 'block', width: 10, height: 10 });
  const res2 = layout(root2, {
    viewport: VIEWPORT,
    getPseudoStyle: (n, p) => (n === root2 && p === '::before' ? rec2 : null),
  });
  const styleOnly = pbox(res2, root2, '::before');
  assert.deepEqual(rect(styleOnly), [0, 0, 10, 10]);
  assert.deepEqual(styleOnly.lines, []);
});

test('pseudo boxes contribute to origin preferred shrink-to-fit width', () => {
  const store = pseudoStore();
  const card = el({ display: 'inline-block' }, [text('A')]);
  const root = el({ width: 500 }, [card]);
  store.set(card, '::after', { display: 'inline-block', width: 20, height: 10 });
  const res = layout(root, { ...store.options, viewport: VIEWPORT, measureTextRun: charMeasurer(10, 20) });
  // card's inner line has text 'A' baseline ascent 14.8 (line 20 at fs16);
  // the 10px empty inline-block ::after baseline = bottom margin edge 10 ->
  // after.y = 14.8 - 10 = 4.800000000000001; card keeps h 20 (line descent 5.2).
  assert.deepEqual(rect(res.nodes.get(card)), [0, 0, 30, 20]);
  assert.deepEqual(rect(pbox(res, card, '::after')), [10, ((20 - 16) / 2 + 16 * 0.8) - 10, 20, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('repeated pseudo layouts are deterministic and callbacks fire once per origin/pseudo per pass', () => {
  const store = pseudoStore();
  const child = el({ height: 10 });
  const root = el({ width: 200 }, [child]);
  store.set(root, '::before', { display: 'block', width: 60 }, 'ABCDEFG');
  store.set(root, '::after', { display: 'inline-block' }, 'END');
  const counts = { style: 0, content: 0 };
  const opts = {
    getStyleRecord,
    viewport: VIEWPORT,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => {
      if (n === root) counts.style += 1;
      return store.options.getPseudoStyle(n, p);
    },
    getPseudoContent: (n, p) => {
      if (n === root) counts.content += 1;
      return store.options.getPseudoContent(n, p);
    },
  };
  const engine = createJsLayout();
  const r1 = engine.layoutTree(root, opts);
  assert.equal(counts.style, 2, 'root queries before/after once per pass');
  assert.equal(counts.content, 2);
  assert.equal(r1.nodes.size, 2, 'only real nodes in nodes map');
  assert.equal(r1.stats.nodeCount, 2);
  assert.equal(r1.stats.measuredTextNodes, 2, 'pseudo content text nodes measured');
  assert.deepEqual(rect(pbox(r1, root, '::before')), [0, 0, 60, 40]);
  assert.deepEqual(rect(r1.nodes.get(child)), [0, 40, 200, 10]);
  assert.deepEqual(rect(pbox(r1, root, '::after')), [0, 50, 30, 20]);

  const r2 = engine.layoutTree(root, opts);
  assert.equal(counts.style, 4);
  assert.equal(counts.content, 4);
  assert.deepEqual([...r2.pseudos.get(root).values()], [...r1.pseudos.get(root).values()]);
  assert.deepEqual([...r2.nodes.values()], [...r1.nodes.values()]);
  assert.equal(r2.stats.nodeCount, r1.stats.nodeCount);
  assert.equal(r2.stats.measuredTextNodes, r1.stats.measuredTextNodes);
  assert.equal(r2.stats.layoutPasses, r1.stats.layoutPasses + 1);
  assert.equal(PSEUDO_BEFORE, '::before');
  assert.equal(PSEUDO_AFTER, '::after');
});
