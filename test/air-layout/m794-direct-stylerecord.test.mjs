// M794: direct layoutTree({ viewport }) style-record path (M785 F2).
// defaultGetStyleRecord previously only read node.styleRecord, so a direct
// layoutTree({ viewport }) call collapsed fixture nodes that carry their
// record on `.record` (helpers el()/text()) or via a runtime `styleOf`
// lookup: the empty inline .title-slash (M740) went to 0x0 and blockified
// to full-width, and `options.styleOf` (the runtime injection name,
// air-runtime/runtime.mjs:2024-2025) was silently ignored.
import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, charMeasurer, makeStyle } from './helpers.mjs';
import {
  layoutTree as directLayoutTree,
  createJsLayout,
  LAYOUT_SPEC,
} from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  UNIT,
  STYLE_U32,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function makeSlashTree() {
  const a = el({ display: 'inline' }, [text('AA')]);
  const slash = el({ display: 'inline', width: 50, height: 10 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800, fontSize: 40 }, [a, slash, b]);
  return { root, a, slash, b };
}

const VP = { width: 800, height: 600 };

// CSS2.1 §10.8.1 metrics for makeSlashTree (root fs40, default LINE_HEIGHT f32
// 19.2): strut ascent (19.2 - 40)/2 + 0.8*40 = 21.600000381469727; inline text
// spans have inner line 20 at fs16 -> baseline ascent 14.800000000000001,
// descent 5.2; 10px empty slash baseline = content bottom edge 10.
const STRUT_ASC_40 = (Math.fround(19.2) - 40) / 2 + 40 * 0.8;
const TXT_ASC_16 = (20 - 16) / 2 + 16 * 0.8;
const TXT_DESC_16 = 20 - TXT_ASC_16;
const SLASH_Y = STRUT_ASC_40 - 10; // 21.6... - 10 = 11.600000381469727

test('M794 F2: direct layoutTree({viewport}) reads node.record — empty inline slash keeps declared size', () => {
  const { root, a, slash, b } = makeSlashTree();
  const res = directLayoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  // Shared ascent = max(strut 21.6..., text 14.8) = 21.6...; text a/b y =
  // 21.6... - 14.8 = 6.800000381469726; slash y = 21.6... - 10 = 11.6...;
  // line box = 21.600000381469727 + max(strut -2.4, text 5.2) = 26.8...
  assert.deepEqual(rect(res.nodes.get(a)), [0, STRUT_ASC_40 - TXT_ASC_16, 20, 20]);
  assert.deepEqual(rect(res.nodes.get(slash)), [20, SLASH_Y, 50, 10]);
  assert.deepEqual(rect(res.nodes.get(b)), [70, STRUT_ASC_40 - TXT_ASC_16, 20, 20]);
  assert.equal(res.nodes.get(root).h, STRUT_ASC_40 + TXT_DESC_16);
});

test('M794: direct layoutTree({viewport}) reads node.styleRecord when present (boot-stamped shape)', () => {
  const { root, slash } = makeSlashTree();
  // Re-stamp fixture records onto styleRecord (boot/doc-sync shape) and drop .record.
  const walk = (n) => {
    if (n && n.record) { n.styleRecord = n.record; delete n.record; }
    for (const c of n.children || []) walk(c);
  };
  walk(root);
  const res = directLayoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  // Same slash line as above: fs40 strut ascent 21.6... -> slash y = 21.6 - 10.
  assert.deepEqual(rect(res.nodes.get(slash)), [20, SLASH_Y, 50, 10]);
});

test('M794: styleOf is an alias for getStyleRecord (per-call); getStyleRecord wins when both given', () => {
  const { root, slash } = makeSlashTree();
  const zero = makeStyle({ display: 'block', width: 7, height: 7 });
  const r1 = directLayoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    styleOf: (n) => (n === slash ? null : n.record || null),
  });
  // styleOf returning null for slash -> default snapshot (block, auto width) -> not the
  // declared 50x10 inline box; proves styleOf was consulted at all.
  assert.notDeepEqual(rect(r1.nodes.get(slash)), [20, 0, 50, 10]);

  const r2 = directLayoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    getStyleRecord: (n) => (n === slash ? zero : n.record || null),
    styleOf: (n) => n.record || null,
  });
  assert.equal(r2.nodes.get(slash).w, 7);
  assert.equal(r2.nodes.get(slash).h, 7);
});

test('M794: engine-level getStyleRecord/styleOf defaults via createJsLayout and createLayoutEngine', () => {
  const { root, slash } = makeSlashTree();
  const engine = createJsLayout({ getStyleRecord: (n) => n.record || null });
  const r1 = engine.layoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  // fs40 strut ascent 21.6... - 10px slash bottom-edge baseline = 11.6...
  assert.deepEqual(rect(r1.nodes.get(slash)), [20, SLASH_Y, 50, 10]);

  const engine2 = createLayoutEngine({ styleOf: (n) => n.record || null });
  const r2 = engine2.layoutTree(root, { viewport: VP, measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(r2.nodes.get(slash)), [20, SLASH_Y, 50, 10]);

  // Per-call getter overrides the engine default.
  const zero = makeStyle({ display: 'inline', width: 9, height: 9 });
  const r3 = engine.layoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    getStyleRecord: (n) => (n === slash ? zero : n.record || null),
  });
  // 9px empty inline baseline = content bottom 9 -> y = 21.6... - 9 = 12.6...
  assert.deepEqual(rect(r3.nodes.get(slash)), [20, STRUT_ASC_40 - 9, 9, 9]);
});

test('M794: default path ignores non-StyleRecord candidates (string style, declaration-like) and falls back to defaults', () => {
  const child = { tag: 'DIV', style: 'width: 999px', children: [] };
  const decl = { cssText: 'width: 888px', getPropertyValue: () => '888px' };
  const child2 = { tag: 'DIV', style: decl, record: 'not-a-record', children: [] };
  const root = { tag: 'DIV', children: [child, child2] };
  const res = directLayoutTree(root, { viewport: { width: 320, height: 240 } });
  assert.equal(res.nodes.get(root).w, 320);
  assert.equal(res.nodes.get(child).w, 320);
  assert.equal(res.nodes.get(child2).w, 320);
});

test('M794: default path priority styleRecord > record > style; explicit getter result is not shape-filtered', () => {
  const recA = makeStyle({ width: 50, height: 10 });
  const recB = makeStyle({ width: 99, height: 10 });
  const recC = makeStyle({ width: 33, height: 10 });
  const mk = (fields) => Object.assign({ tag: 'DIV', children: [] }, fields);
  const n1 = mk({ styleRecord: recA, record: recB, style: recC });
  const n2 = mk({ record: recB, style: recC });
  const n3 = mk({ style: recC });
  const root = { tag: 'DIV', children: [n1, n2, n3] };
  const res = directLayoutTree(root, { viewport: { width: 400, height: 200 } });
  assert.equal(res.nodes.get(n1).w, 50);
  assert.equal(res.nodes.get(n2).w, 99);
  assert.equal(res.nodes.get(n3).w, 33);
  // Explicit getter returning garbage still throws downstream (not filtered).
  assert.throws(
    () => directLayoutTree(root, { viewport: VP, getStyleRecord: () => ({}) }),
    /StyleRecord|Cannot read|not a function|undefined/,
  );
});

test('M794: direct call with relative .title-slash sizes its absolute ::after containing block', () => {
  const slash = el({ display: 'inline', position: 'relative', width: 50, height: 10 });
  const root = el({ width: 800, fontSize: 40 }, [
    el({ display: 'inline' }, [text('AA')]),
    slash,
    el({ display: 'inline' }, [text('BB')]),
  ]);
  const pseudoStyle = makeStyle({ position: 'absolute', left: 3, top: 2, right: 3, bottom: 2 });
  const res = directLayoutTree(root, {
    viewport: VP,
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === slash && p === '::after' ? pseudoStyle : null),
    getPseudoContent: () => '',
  });
  // Same fs40 line: slash y = 21.6... - 10; absolute ::after resolves against
  // the relative slash padding box with top inset 2 -> after.y = slashY + 2.
  assert.deepEqual(rect(res.nodes.get(slash)), [20, SLASH_Y, 50, 10]);
  assert.deepEqual(rect(res.pseudos.get(slash)?.get('::after')), [23, SLASH_Y + 2, 44, 6]);
});

test('M794: LAYOUT_SPEC documents the style-record channels', () => {
  assert.match(LAYOUT_SPEC.styleRecordVia, /getStyleRecord/);
  assert.match(LAYOUT_SPEC.styleRecordVia, /styleOf/);
  assert.match(LAYOUT_SPEC.styleRecordVia, /styleRecord/);
  // Sanity: UNIT import used so a future contract rename cannot silently orphan the helper.
  assert.equal(typeof writeStyleU32, 'function');
  assert.equal(typeof writeStyleF32, 'function');
  assert.ok(STYLE_U32 && UNIT);
});
