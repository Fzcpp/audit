import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { layoutTree, charMeasurer, assertClose } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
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
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.lineHeight !== undefined) {
    fields.lineHeight = typeof spec.lineHeight === 'number'
      ? { value: spec.lineHeight, unit: 'px' }
      : spec.lineHeight;
  }
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${s}`] = len(spec.padding);
  if (spec.border !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${s}Width`] = len(spec.border);
  if (spec.margin !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${s}`] = len(spec.margin);
  if (typeof spec.aspectRatio === 'number') fields.aspectRatio = spec.aspectRatio;
  const rec = encodeStyleRecordV2(fields);
  if (typeof spec.aspectRatio === 'string') rec.aspectRatio = spec.aspectRatio;
  return rec;
}

function el(styleSpec, children = [], extra = {}) {
  const record = styleSpec && styleSpec.__record ? styleSpec.__record : makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

// M813: CSS aspect-ratio (CSS Sizing §6.1/§6.2) + replaced intrinsic sizes
// (CSS2 §10.3.2/§10.6.2) in the JS layout engine. The 80-word StyleRecord
// has no aspect-ratio slot, so declarations arrive via options.getAspectRatio
// or style string fields (helpers makeStyle keeps spec.aspectRatio on the
// record object); replaced intrinsics via node naturalWidth/naturalHeight
// or options.getIntrinsicSize. Ratio acts on the content box (mirrors the
// Rust apply_aspect_ratio), then min/max clamps.

test('M813 block: width definite + auto height derives height from the ratio', () => {
  const c = el({ width: 160, aspectRatio: '16 / 9' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 160);
  assert.equal(res.nodes.get(c).h, 90);
  assert.equal(res.nodes.get(root).h, 90);
});

test('M813 block: both axes definite ignores the ratio', () => {
  const c = el({ width: 120, height: 40, aspectRatio: '2' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 120);
  assert.equal(res.nodes.get(c).h, 40);
});

test('M813 block: both axes auto derives height from the filled width', () => {
  const c = el({ aspectRatio: '2 / 1' });
  const root = el({ width: 200 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 200);
  assert.equal(res.nodes.get(c).h, 100);
});

test('M813 block: percentage width + auto height derives height', () => {
  const c = el({ width: '50%', aspectRatio: '16 / 9' });
  const root = el({ width: 320 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 160);
  assert.equal(res.nodes.get(c).h, 90);
});

test('M813 block: percentage height against auto CB behaves as auto (ratio derives height)', () => {
  const c = el({ width: 160, height: '50%', aspectRatio: '16 / 9' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 160);
  assert.equal(res.nodes.get(c).h, 90);
});

test('M813 content-box ratio: padding/border widen the border box around the ratio', () => {
  // content-box: width 160 is the content width; ratio 16/9 -> contentH 90;
  // border box adds padding 10*2 + border 5*2 = 30 on each axis.
  const c = el({ width: 160, padding: 10, border: 5, aspectRatio: '16 / 9' });
  const root = el({ width: 400 }, [c]);
  const res = layout(root);
  const b = res.nodes.get(c);
  assert.equal(b.contentW, 160);
  assert.equal(b.contentH, 90);
  assert.equal(b.w, 190);
  assert.equal(b.h, 120);
});

test('M813 border-box ratio: definite border width derives border height minus chrome', () => {
  const c = el({ boxSizing: 'border-box', width: 190, padding: 10, border: 5, aspectRatio: '16 / 9' });
  const root = el({ width: 400 }, [c]);
  const res = layout(root);
  const b = res.nodes.get(c);
  assert.equal(b.w, 190);
  assert.equal(b.contentW, 160);
  assert.equal(b.h, 120);
});

test('M813 auto-min/content: min-width raises the height-derived width', () => {
  const c = el({ display: 'inline-block', height: 90, minWidth: 200, aspectRatio: '4 / 3' });
  const root = el({ width: 400 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 200);
  assert.equal(res.nodes.get(c).h, 90);
});

test('M813 auto-min/content: ratio height wins over taller content (definite height)', () => {
  const inner = el({ height: 200 });
  const c = el({ width: 160, aspectRatio: '16 / 9' }, [inner]);
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 90);
  assert.equal(res.nodes.get(inner).h, 200);
});

test('M813 channels: getAspectRatio hook, number, description object, node.style string field', () => {
  const a = el({ width: 160 });
  const rootA = el({ width: 300 }, [a]);
  const resA = layout(rootA, { getAspectRatio: () => '16 / 9' });
  assert.equal(resA.nodes.get(a).h, 90);

  const b = el({ width: 100 });
  const rootB = el({ width: 300 }, [b]);
  const resB = layout(rootB, { getAspectRatio: () => 2 });
  assert.equal(resB.nodes.get(b).h, 50);

  const c = el({ width: 120 });
  const rootC = el({ width: 300 }, [c]);
  const resC = layout(rootC, { getAspectRatio: () => ({ width: 3, height: 2 }) });
  assert.equal(resC.nodes.get(c).h, 80);

  const d = el({ width: 160 }, [], { style: { aspectRatio: '16 / 9' } });
  const rootD = el({ width: 300 }, [d]);
  const resD = layout(rootD);
  assert.equal(resD.nodes.get(d).h, 90);

  const e = el({ width: 160 }, [], { style: 'aspect-ratio: 16 / 9' });
  const rootE = el({ width: 300 }, [e]);
  const resE = layout(rootE);
  assert.equal(resE.nodes.get(e).h, 90);
});

test('M813 channels: plain auto uses no ratio for non-replaced boxes; invalid declarations ignored', () => {
  const inner = el({ height: 30 });
  const a = el({ width: 160, aspectRatio: 'auto' }, [inner]);
  const rootA = el({ width: 300 }, [a]);
  assert.equal(layout(rootA).nodes.get(a).h, 30);

  const b = el({ width: 160, aspectRatio: '16 / 0' }, [el({ height: 25 })]);
  const rootB = el({ width: 300 }, [b]);
  assert.equal(layout(rootB).nodes.get(b).h, 25);
});

test('M813 replaced: natural size sizes an undeclared box; single axis scales by intrinsic ratio', () => {
  const img = el({ display: 'inline-block' }, [], { naturalWidth: 200, naturalHeight: 100 });
  const root = el({ width: 400 }, [img]);
  const res = layout(root);
  assert.equal(res.nodes.get(img).w, 200);
  assert.equal(res.nodes.get(img).h, 100);

  const imgW = el({ display: 'inline-block', width: 100 }, [], { naturalWidth: 200, naturalHeight: 100 });
  const rootW = el({ width: 400 }, [imgW]);
  const resW = layout(rootW);
  assert.equal(resW.nodes.get(imgW).w, 100);
  assert.equal(resW.nodes.get(imgW).h, 50);

  const imgH = el({ display: 'inline-block', height: 50 }, [], { naturalWidth: 200, naturalHeight: 100 });
  const rootH = el({ width: 400 }, [imgH]);
  const resH = layout(rootH);
  assert.equal(resH.nodes.get(imgH).h, 50);
  assert.equal(resH.nodes.get(imgH).w, 100);
});

test('M813 replaced: getIntrinsicSize hook supplies natural dimensions', () => {
  const img = el({ display: 'inline-block', width: 80 });
  const root = el({ width: 400 }, [img]);
  const res = layout(root, { getIntrinsicSize: () => ({ width: 160, height: 90 }) });
  assert.equal(res.nodes.get(img).w, 80);
  assert.equal(res.nodes.get(img).h, 45);
});

test('M813 replaced: aspect-ratio auto falls back to the intrinsic ratio', () => {
  const img = el({ display: 'inline-block', width: 100, aspectRatio: 'auto' }, [], { naturalWidth: 200, naturalHeight: 100 });
  const root = el({ width: 400 }, [img]);
  const res = layout(root);
  assert.equal(res.nodes.get(img).h, 50);
});

test('M813 flex row: cross natural height derives from ratio; stretch still wins', () => {
  const a = el({ width: 160, aspectRatio: '16 / 9' });
  const root = el({ display: 'flex', width: 400, alignItems: 'flex-start' }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 160);
  assert.equal(res.nodes.get(a).h, 90);
  assert.equal(res.nodes.get(root).h, 90);

  const b = el({ width: 160, aspectRatio: '16 / 9' });
  const rootB = el({ display: 'flex', width: 400, height: 200, alignItems: 'stretch' }, [b]);
  const resB = layout(rootB);
  assert.equal(resB.nodes.get(b).h, 200);
});

test('M813 flex row: min-height clamps the ratio-derived cross height', () => {
  const a = el({ width: 160, minHeight: 120, aspectRatio: '16 / 9' });
  const root = el({ display: 'flex', width: 400, alignItems: 'flex-start' }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).h, 120);
});

test('M813 flex column: derived width respects max-width', () => {
  const a = el({ height: 60, maxWidth: 90, aspectRatio: '2 / 1' });
  const root = el({ display: 'flex', flexDirection: 'column', width: 400 }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 90);
});

test('M813 flex main size: ratio does not override flex-grow result on the main axis', () => {
  const a = el({ width: 0, flexGrow: 1, aspectRatio: '2 / 1' });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 300);
  assert.equal(res.nodes.get(a).h, 150);
});

test('M813 engine-level defaults: createLayoutEngine options carry getAspectRatio/getIntrinsicSize', () => {
  const engine = createLayoutEngine({
    getStyleRecord: (n) => n.record || null,
    getAspectRatio: () => '16 / 9',
  });
  const c = el({ width: 160 });
  const root = el({ width: 300 }, [c]);
  const res = engine.layoutTree(root, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(c).h, 90);
});

test('M813 text interplay: ratio height contains wrapped text lines (no crash, height from ratio)', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = text('hello world this wraps');
  const c = el({ width: 100, aspectRatio: '2 / 1' }, [t]);
  const root = el({ width: 300 }, [c]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(c).h, 50);
  assertClose(res.nodes.get(c).contentH, 50, 1e-9, 'contentH');
});
