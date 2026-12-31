// M438: JS layout bridge accepts StyleRecord v2 schema rev 2 (words 126/127
// extras) while keeping the rev 1 payload in words 120..125.
//
// Before this mission `v2WordsSchemaValid` (rust-layout) accepted rev 0/1
// only, so rev 2 rows (M369 W3.5 S4b / M420 kernel resolver output) fell back
// to the v1 conversion (words 0..79) and dropped the rev 1 layout fields
// (displayOverride / textOverflow / numeric verticalAlign / transformPctFlags).
// The Rust layout kernel `typed_style_rev1_fields` / `typed_style_builder`
// had the same rev 0/1 gate. These tests pin:
//   - rev 2 rows decode layout-identically to rev 1 (display-override and
//     vertical-align fixtures, plus textOverflow and extras-carrying rows);
//   - rev 2 word 126/127 extras grammar (known mask, enum ranges, textGradient
//     presence bit) fails closed on violation;
//   - rev 3+ stays rejected fail-closed.
//   - rev 4+ stays rejected fail-closed (rev 3 is accepted since M455).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setDefaultLayoutWasmSource, createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.lineHeight !== undefined) fields.lineHeight = { value: spec.lineHeight, unit: 'px' };
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  const engine = createRustLayout();
  try {
    return engine.layoutTree(root, { getStyleRecord, viewport, ...rest });
  } finally {
    engine.dispose();
  }
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

setDefaultLayoutWasmSource(new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
));

const VP = { width: 800, height: 600 };
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }

const W = Object.freeze({
  rev: 0, displayOverride: 120, textOverflow: 121,
  vaUnit: 122, vaValue: 123, fontChainId: 124, transformPctFlags: 125,
  extrasFlags: 126, extrasRef: 127,
});
const REV1 = 1;
const REV2 = 2;

function wordsFor(rev, fields, mutate) {
  const words = encodeStyleRecordV2(fields);
  words[W.rev] = rev;
  if (mutate) mutate(words);
  return words;
}
function v2Node(words, kids = [], extra = {}) {
  return Object.assign(
    { tag: 'DIV', nodeType: 1, childNodes: kids, children: kids, styleRecordV2: words },
    extra,
  );
}
function layoutRust(root, callOptions = {}) {
  const engine = createRustLayout();
  try {
    return engine.layoutTree(root, { viewport: { ...VP }, ...callOptions });
  } finally {
    engine.dispose();
  }
}
// Observable fingerprint of "the record was accepted": width/height come from
// the record's own layout words. A rejected record falls back to the default
// (auto-sized) style instead.
function acceptedBox(rev, childFields, mutate) {
  const child = v2Node(wordsFor(rev, childFields, mutate));
  const root = v2Node(wordsFor(rev, { display: 'block', width: 400, height: 100 }), [child]);
  return layoutRust(root, {}).nodes.get(child);
}

// ---------------------------------------------------------------------------
// Grammar: accept
// ---------------------------------------------------------------------------

test('M438 bridge: rev2 blank (all extension words zero) is accepted like rev0/rev1', () => {
  const box = acceptedBox(REV2, { display: 'block', width: 123, height: 45 });
  assert.equal(box.w, 123);
  assert.equal(box.h, 45);
});

test('M438 bridge: rev2 keeps the rev1 payload (display/textOverflow/va/fontChain/flags) and is accepted', () => {
  const box = acceptedBox(REV2, { display: 'block', width: 123, height: 45 }, (words) => {
    words[W.displayOverride] = 2; // block
    words[W.textOverflow] = 1; // clip
    words[W.vaUnit] = 1; // px
    words[W.vaValue] = f32Bits(3);
    words[W.fontChainId] = 0xffffffff; // unbounded u32 at the bridge
    words[W.transformPctFlags] = 15;
  });
  assert.equal(box.w, 123);
  assert.equal(box.h, 45);
});

test('M438 bridge: rev2 valid extras payload (word 126/127) is accepted and does not alter layout', () => {
  // mixBlendMode multiply (1), isolation isolate (1 << 5), textDecoration
  // underline (1 << 7), selectionStyle (1 << 9), textGradient present
  // (1 << 10) + ref 3, radiusPercent 0b0101 (<< 11), outlineStyle solid 4
  // (<< 15), outlineWidthPresent (1 << 19).
  const extrasFlags = 1 | (1 << 5) | (1 << 7) | (1 << 9) | (1 << 10)
    | (0b0101 << 11) | (4 << 15) | (1 << 19);
  const withExtras = acceptedBox(REV2, { display: 'block', width: 123, height: 45 }, (words) => {
    words[W.extrasFlags] = extrasFlags;
    words[W.extrasRef] = 3;
  });
  assert.equal(withExtras.w, 123);
  assert.equal(withExtras.h, 45);
  const zeroExtras = acceptedBox(REV2, { display: 'block', width: 123, height: 45 }, (words) => {
    words[W.extrasFlags] = 0;
    words[W.extrasRef] = 0;
  });
  assert.equal(zeroExtras.w, 123);
  assert.equal(zeroExtras.h, 45);
});

// ---------------------------------------------------------------------------
// Layout parity: rev2 row == rev1 row (rev1 words 120..125 preserved)
// ---------------------------------------------------------------------------

test('M438 parity: rev2 displayOverride table-row lays out identically to rev1', () => {
  const mkRow = (rev) => {
    const row = v2Node(wordsFor(rev, { display: 'block' }, (words) => {
      words[W.displayOverride] = 14; // table-row
    }));
    const cell1 = v2Node(wordsFor(rev, { display: 'table-cell', width: 100, height: 10 }));
    const cell2 = v2Node(wordsFor(rev, { display: 'table-cell', width: 80, height: 10 }));
    row.childNodes = [cell1, cell2];
    row.children = [cell1, cell2];
    return { row, cell1, cell2 };
  };
  const tableFields = { display: 'table', width: 200 };
  const rev1Parts = mkRow(REV1);
  const rev1Res = layoutRust(v2Node(wordsFor(REV1, tableFields), [rev1Parts.row]));
  const rev2Parts = mkRow(REV2);
  const rev2Res = layoutRust(v2Node(wordsFor(REV2, tableFields), [rev2Parts.row]));

  const w1 = rev2Res.nodes.get(rev2Parts.cell1).w;
  const w2 = rev2Res.nodes.get(rev2Parts.cell2).w;
  // Both arms must run the table-row override (rev2 used to fall back to the
  // v1 conversion and drop word 120, leaving 100px/80px cells).
  assert.ok(Math.abs(w1 - (100 * 200) / 180) < 1e-3, `rev2 cell1 auto width ${w1}`);
  assert.ok(Math.abs(w2 - (80 * 200) / 180) < 1e-3, `rev2 cell2 auto width ${w2}`);
  assert.ok(Math.abs(w1 - rev1Res.nodes.get(rev1Parts.cell1).w) < 1e-3, 'rev2 cell1 == rev1 cell1');
  assert.ok(Math.abs(w2 - rev1Res.nodes.get(rev1Parts.cell2).w) < 1e-3, 'rev2 cell2 == rev1 cell2');
  assert.equal(rev2Res.nodes.get(rev2Parts.row).h, rev1Res.nodes.get(rev1Parts.row).h, 'rev2 row height == rev1');
});

test('M438 parity: rev2 numeric verticalAlign matches the rev1 and AIRS field-20 raises', () => {
  const layoutVa = (rev) => {
    const t = text('hi', { fontSize: 10, lineHeight: 20 });
    const fields = { display: 'inline-block', width: 30, height: 10, fontSize: 10, lineHeight: 20 };
    const ib = rev === 0
      ? el(fields)
      : v2Node(wordsFor(rev, fields, (words) => {
        words[W.vaUnit] = 1; // px
        words[W.vaValue] = f32Bits(10);
      }));
    const root = rev === 0
      ? el({ width: 800 }, [t, ib])
      : v2Node(wordsFor(rev, { display: 'block', width: 800 }), [t, ib]);
    const res = rev === 0
      ? layout(root, {
        measureTextRun: charMeasurer(10, 20),
        getVerticalAlign: (n) => (n === ib ? '10px' : undefined),
      })
      : layoutRust(root, { measureTextRun: charMeasurer(10, 20) });
    return res.nodes.get(ib).y;
  };
  const viaAirs = layoutVa(0);
  const viaRev1 = layoutVa(REV1);
  const viaRev2 = layoutVa(REV2);
  assert.ok(Number.isFinite(viaAirs) && Number.isFinite(viaRev1) && Number.isFinite(viaRev2));
  assert.ok(Math.abs(viaRev1 - viaAirs) < 1e-3, `rev1 raise matches AIRS: ${viaRev1} vs ${viaAirs}`);
  assert.ok(Math.abs(viaRev2 - viaAirs) < 1e-3, `rev2 raise matches AIRS: ${viaRev2} vs ${viaAirs}`);
  assert.ok(Math.abs(viaRev2 - viaRev1) < 1e-3, `rev2 raise matches rev1: ${viaRev2} vs ${viaRev1}`);
});

test('M438 parity: rev2 textOverflow ellipsis truncates exactly like rev1', () => {
  const mk = (rev) => {
    const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
    const fields = {
      display: 'block', width: 60, height: 20, overflow: 'hidden', whiteSpace: 'nowrap',
    };
    const root = v2Node(wordsFor(rev, fields, (w) => { w[W.textOverflow] = 2; }), [t]);
    return { root, t };
  };
  const rev1 = mk(REV1);
  const rev2 = mk(REV2);
  const res1 = layoutRust(rev1.root, { measureTextRun: charMeasurer(10, 20) });
  const res2 = layoutRust(rev2.root, { measureTextRun: charMeasurer(10, 20) });
  const box1 = res1.nodes.get(rev1.t);
  const box2 = res2.nodes.get(rev2.t);
  assert.equal(box1.ellipsis, true);
  assert.equal(box2.ellipsis, true, 'rev2 ellipsis truncates (word 121 preserved)');
  assert.equal(box2.ellipsisText, 'ABCDE\u2026');
  assert.equal(box2.ellipsisText, box1.ellipsisText);
  assert.equal(box2.w, box1.w);
});

test('M438 parity: rev2 row with extras lays out identically to its rev1 twin', () => {
  const fields = { display: 'block', width: 123, height: 45, marginLeft: 'auto', marginRight: 'auto' };
  const mk = (rev, extras) => {
    const child = v2Node(wordsFor(rev, fields, extras));
    const root = v2Node(wordsFor(rev, { display: 'block', width: 400, height: 100 }), [child]);
    return { root, child };
  };
  const rev1 = mk(REV1);
  const rev2 = mk(REV2, (words) => {
    words[W.extrasFlags] = 1 | (1 << 5) | (1 << 10); // multiply + isolate + textGradient
    words[W.extrasRef] = 2;
  });
  const r1 = layoutRust(rev1.root).nodes.get(rev1.child);
  const r2 = layoutRust(rev2.root).nodes.get(rev2.child);
  assert.equal(r2.x, r1.x, 'rev2 x == rev1 x');
  assert.equal(r2.y, r1.y, 'rev2 y == rev1 y');
  assert.equal(r2.w, r1.w, 'rev2 w == rev1 w');
  assert.equal(r2.h, r1.h, 'rev2 h == rev1 h');
  assert.equal(r2.x, 138.5, 'auto-centered child keeps the rev1 box');
});

// ---------------------------------------------------------------------------
// Grammar: reject (fail-closed to the v1/default fallback, never crash)
// ---------------------------------------------------------------------------

const REJECT_CASES = [
  ['unsupported rev 4', (words) => { words[W.rev] = 4; }],
  ['unsupported rev u32 max', (words) => { words[W.rev] = 0xffffffff; }],
  ['rev2 extrasFlags reserved bit 20', (words) => { words[W.extrasFlags] = 1 << 20; }],
  ['rev2 extrasFlags high bit 31', (words) => { words[W.extrasFlags] = 0x80000000; }],
  ['rev2 mixBlendMode 17', (words) => { words[W.extrasFlags] = 17; }],
  ['rev2 isolation 2', (words) => { words[W.extrasFlags] = 2 << 5; }],
  ['rev2 outlineStyle 10', (words) => { words[W.extrasFlags] = 10 << 15; }],
  ['rev2 textGradient presence bit without word 127', (words) => {
    words[W.extrasFlags] = 1 << 10;
    words[W.extrasRef] = 0;
  }],
  ['rev2 textGradient word 127 without presence bit', (words) => {
    words[W.extrasFlags] = 0;
    words[W.extrasRef] = 3;
  }],
  ['rev2 displayOverride 22', (words) => { words[W.displayOverride] = 22; }],
  ['rev2 textOverflow 3', (words) => { words[W.textOverflow] = 3; }],
  ['rev2 verticalAlign unit 7', (words) => { words[W.vaUnit] = 7; words[W.vaValue] = f32Bits(1); }],
  ['rev2 verticalAlign unit 0 with nonzero value', (words) => { words[W.vaUnit] = 0; words[W.vaValue] = f32Bits(1); }],
  ['rev2 transformPctFlags outside mask (16)', (words) => { words[W.transformPctFlags] = 16; }],
  ['rev1 with nonzero word 126', (words) => { words[W.rev] = 1; words[W.extrasFlags] = 1; }],
  ['rev1 with nonzero word 127', (words) => { words[W.rev] = 1; words[W.extrasRef] = 1; }],
  ['rev0 with nonzero word 126', (words) => { words[W.rev] = 0; words[W.extrasFlags] = 1; }],
  ['rev0 with nonzero word 127', (words) => { words[W.rev] = 0; words[W.extrasRef] = 1; }],
];

for (const [name, mutate] of REJECT_CASES) {
  test(`M438 bridge: ${name} is rejected fail-closed (record falls back, no crash)`, () => {
    const box = acceptedBox(REV2, { display: 'block', width: 123, height: 45 }, mutate);
    assert.ok(!box || box.w !== 123, `${name}: record width must not be consumed`);
  });
}

test('M438 bridge: rev4 record falls back to the default style, no crash', () => {
  const child = v2Node(wordsFor(4, { display: 'block', width: 123, height: 45 }));
  const root = v2Node(wordsFor(4, { display: 'block', width: 400, height: 100 }), [child]);
  const res = layoutRust(root, {});
  assert.notEqual(res.nodes.get(child).w, 123, 'rev4 record must not be consumed');
});
