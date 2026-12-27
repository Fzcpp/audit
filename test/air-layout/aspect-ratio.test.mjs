import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer, assertClose } from './helpers.mjs';
import { parseAspectRatioValue, LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

// M813: CSS aspect-ratio (CSS Sizing §6.1/§6.2) + replaced intrinsic sizes
// (CSS2 §10.3.2/§10.6.2) in the JS layout engine. The 80-word StyleRecord
// has no aspect-ratio slot, so declarations arrive via options.getAspectRatio
// or style string fields (helpers makeStyle keeps spec.aspectRatio on the
// record object); replaced intrinsics via node naturalWidth/naturalHeight
// or options.getIntrinsicSize. Ratio acts on the content box (mirrors the
// Rust apply_aspect_ratio), then min/max clamps.

test('M813 parseAspectRatioValue: bare ratios, single numbers, auto forms, invalid fail-safe', () => {
  assert.deepEqual(parseAspectRatioValue('16 / 9'), { w: 16, h: 9, auto: false });
  assert.deepEqual(parseAspectRatioValue('16/9'), { w: 16, h: 9, auto: false });
  assert.deepEqual(parseAspectRatioValue('  4 / 3  '), { w: 4, h: 3, auto: false });
  assert.deepEqual(parseAspectRatioValue('2'), { w: 2, h: 1, auto: false });
  assert.deepEqual(parseAspectRatioValue('1.5'), { w: 1.5, h: 1, auto: false });
  assert.deepEqual(parseAspectRatioValue('.5 / .25'), { w: 0.5, h: 0.25, auto: false });
  assert.deepEqual(parseAspectRatioValue('2e1 / 1e1'), { w: 20, h: 10, auto: false });
  assert.deepEqual(parseAspectRatioValue('auto'), { w: null, h: null, auto: true });
  assert.deepEqual(parseAspectRatioValue('AUTO'), { w: null, h: null, auto: true });
  assert.deepEqual(parseAspectRatioValue('auto && 16 / 9'), { w: 16, h: 9, auto: false });
  assert.deepEqual(parseAspectRatioValue('16 / 9 && auto'), { w: 16, h: 9, auto: false });
  assert.deepEqual(parseAspectRatioValue(2), { w: 2, h: 1, auto: false });
  assert.deepEqual(parseAspectRatioValue({ width: 16, height: 9 }), { w: 16, h: 9, auto: false });
  assert.deepEqual(parseAspectRatioValue({ ratio: '3 / 2' }), { w: 3, h: 2, auto: false });
  // Invalid / zero / negative / malformed -> null (fail-safe, no ratio).
  for (const bad of ['', '   ', 'auto / 9', '16 / 0', '0 / 9', '-1 / 2', '1 / -2', '16 /', '/ 9', '1e / 9', 'x', '16 / 9 / 2', 'none', '1,5']) {
    assert.equal(parseAspectRatioValue(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseAspectRatioValue(null), null);
  assert.equal(parseAspectRatioValue(undefined), null);
  assert.equal(parseAspectRatioValue(0), null);
  assert.equal(parseAspectRatioValue(-2), null);
  assert.equal(parseAspectRatioValue({ width: 0, height: 5 }), null);
});

test('M813 block: width definite + auto height derives height from the ratio', () => {
  const c = el({ width: 160, aspectRatio: '16 / 9' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 160);
  assert.equal(res.nodes.get(c).h, 90);
  assert.equal(res.nodes.get(root).h, 90);
});

test('M813 block: height definite + auto width derives width from the ratio', () => {
  // Block-level auto width normally fills the containing block; with a
  // definite height the ratio derives the width instead (Rust order).
  const c = el({ display: 'inline-block', height: 90, aspectRatio: '4 / 3' });
  const root = el({ width: 400 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 90);
  assert.equal(res.nodes.get(c).w, 120);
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

test('M813 auto-min/content: min-height raises the ratio-derived height', () => {
  const c = el({ width: 160, minHeight: 120, aspectRatio: '16 / 9' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 120);
});

test('M813 auto-min/content: max-height caps the ratio-derived height', () => {
  const c = el({ width: 160, maxHeight: 60, aspectRatio: '16 / 9' });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 60);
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

test('M813 intrinsic: definite height derives shrink-to-fit width through preferred width', () => {
  // inline-block shrink-to-fit: height 90 + ratio 4/3 -> preferred width 120.
  const c = el({ display: 'inline-block', height: 90, aspectRatio: '4 / 3' });
  const root = el({ width: 400 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).w, 120);
  assert.equal(res.nodes.get(c).h, 90);
});

test('M813 intrinsic: flex item base size derives from definite height via ratio', () => {
  const a = el({ height: 60, aspectRatio: '2 / 1' });
  const root = el({ display: 'flex', width: 400, alignItems: 'flex-start' }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 120);
  assert.equal(res.nodes.get(a).h, 60);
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

test('M813 replaced: explicit aspect-ratio wins over the intrinsic ratio', () => {
  const img = el({ display: 'inline-block', width: 160, aspectRatio: '16 / 9' }, [], { naturalWidth: 200, naturalHeight: 200 });
  const root = el({ width: 400 }, [img]);
  const res = layout(root);
  assert.equal(res.nodes.get(img).w, 160);
  assert.equal(res.nodes.get(img).h, 90);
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

test('M813 flex column: height definite + width auto derives cross width from ratio', () => {
  const a = el({ height: 60, aspectRatio: '2 / 1' });
  const root = el({ display: 'flex', flexDirection: 'column', width: 400 }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 120);
  assert.equal(res.nodes.get(a).h, 60);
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
  assert.match(LAYOUT_SPEC.aspectRatioVia, /M813/);
  assert.match(LAYOUT_SPEC.replacedIntrinsicVia, /M813/);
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
