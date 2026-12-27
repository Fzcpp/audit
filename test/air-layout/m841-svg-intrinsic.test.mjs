import test from 'node:test';
import assert from 'node:assert/strict';
import { el, layout, assertClose } from './helpers.mjs';
import { svgViewBoxSizeOf } from '../../src/air-layout/js-layout.mjs';

// M841: inline <svg viewBox=...> without width/height attributes gets an
// intrinsic size / aspect ratio from the viewBox (or the authored
// width/height attributes), so `width: <definite>; height: auto` yields a
// non-zero height instead of collapsing to 0 (M839 BH.logo() diagnosis:
// viewBox='-0.5 -0.5 34.2 18.7' with CSS `.logo svg { width: min(19rem,100%);
// height: auto }` — the 19rem definite width stands in here).

function svgEl(styleSpec, attrs = {}, children = []) {
  return el(styleSpec, children, {
    tag: 'svg',
    nodeType: 1,
    _tagLower: 'svg',
    _attrs: new Map(Object.entries(attrs)),
    getAttribute(name) {
      const v = this._attrs.get(name);
      return v === undefined ? null : v;
    },
  });
}

test('M841 viewBox-only block svg: definite width + auto height derives height from the viewBox aspect', () => {
  const svg = svgEl({ width: 304, height: 'auto' }, { viewBox: '-0.5 -0.5 34.2 18.7' });
  const root = el({ width: 800 }, [svg]);
  const res = layout(root);
  const box = res.nodes.get(svg);
  assert.equal(box.w, 304);
  assertClose(box.h, (304 * 18.7) / 34.2);
  assert.ok(box.h > 0);
});

test('M841 viewBox-only block svg: both axes auto takes the natural (viewBox) size, not block-fill', () => {
  const svg = svgEl({}, { viewBox: '0 0 24 24' });
  const root = el({ width: 800 }, [svg]);
  const res = layout(root);
  const box = res.nodes.get(svg);
  assert.equal(box.w, 24);
  assert.equal(box.h, 24);
});

test('M841 authored width/height attributes win over the viewBox as intrinsic size', () => {
  const svg = svgEl({}, { width: '48', height: '48', viewBox: '0 0 100 100' });
  const root = el({ width: 800 }, [svg]);
  const res = layout(root);
  const box = res.nodes.get(svg);
  assert.equal(box.w, 48);
  assert.equal(box.h, 48);
});

test('M841 one authored axis rescales the other through the viewBox aspect', () => {
  const wide = svgEl({}, { width: '32', viewBox: '0 0 100 50' });
  const root1 = el({ width: 800 }, [wide]);
  const b1 = layout(root1).nodes.get(wide);
  assert.equal(b1.w, 32);
  assert.equal(b1.h, 16);

  const tall = svgEl({}, { height: '25', viewBox: '0 0 100 50' });
  const root2 = el({ width: 800 }, [tall]);
  const b2 = layout(root2).nodes.get(tall);
  assert.equal(b2.w, 50);
  assert.equal(b2.h, 25);
});

test('M841 no viewBox: authored pair is the intrinsic size; a lone axis keeps content sizing', () => {
  const pair = svgEl({}, { width: '32', height: '16' });
  const root1 = el({ width: 800 }, [pair]);
  const b1 = layout(root1).nodes.get(pair);
  assert.equal(b1.w, 32);
  assert.equal(b1.h, 16);

  // Lone width without a viewBox: no size pair, no ratio; block fill stands.
  const lone = svgEl({}, { width: '32' });
  const root2 = el({ width: 800 }, [lone]);
  const b2 = layout(root2).nodes.get(lone);
  assert.equal(b2.w, 800);
  assert.equal(b2.h, 0);
});

test('M841 height definite + width auto derives width from the viewBox aspect', () => {
  const svg = svgEl({ height: 50 }, { viewBox: '0 0 100 50' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 100);
  assert.equal(box.h, 50);
});

test('M841 percentage width attribute is ignored as intrinsic size', () => {
  const svg = svgEl({}, { width: '60%', viewBox: '0 0 24 24' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 24);
  assert.equal(box.h, 24);
});

test('M841 invalid / zero-area viewBox yields no intrinsic size (block fill, zero height)', () => {
  const svg = svgEl({}, { viewBox: '0 0 0 10' });
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 800);
  assert.equal(box.h, 0);
});

test('M841 inline svg: natural size in the line box; declared width scales height through the ratio', () => {
  const plain = svgEl({ display: 'inline' }, { viewBox: '0 0 24 24' });
  const root1 = el({ width: 400 }, [plain]);
  const b1 = layout(root1).nodes.get(plain);
  assert.equal(b1.w, 24);
  assert.equal(b1.h, 24);

  const scaled = svgEl({ display: 'inline', width: 200 }, { viewBox: '0 0 100 50' });
  const root2 = el({ width: 400 }, [scaled]);
  const b2 = layout(root2).nodes.get(scaled);
  assert.equal(b2.w, 200);
  assert.equal(b2.h, 100);
});

test('M841 inline-block svg: definite height derives width from the viewBox aspect', () => {
  const svg = svgEl({ display: 'inline-block', height: 25 }, { viewBox: '0 0 100 50' });
  const root = el({ width: 400 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 50);
  assert.equal(box.h, 25);
});

test('M841 explicit aspect-ratio declaration still wins over the viewBox aspect', () => {
  const svg = svgEl({ width: 100, aspectRatio: '4 / 3' }, { viewBox: '0 0 100 50' });
  const root = el({ width: 400 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 100);
  assert.equal(box.h, 75);
});

test('M841 svg with in-flow children keeps ratio-derived height (no natural-size branch)', () => {
  const kid = el({ height: 10 });
  const svg = svgEl({ width: 200 }, { viewBox: '0 0 100 50' }, [kid]);
  const root = el({ width: 800 }, [svg]);
  const box = layout(root).nodes.get(svg);
  assert.equal(box.w, 200);
  assert.equal(box.h, 100);
});

test('M841 svgViewBoxSizeOf: exact fractional sizes, rejects malformed viewBoxes', () => {
  assert.deepEqual(
    svgViewBoxSizeOf(svgEl({}, { viewBox: '-0.5 -0.5 34.2 18.7' })),
    { width: 34.2, height: 18.7 },
  );
  assert.deepEqual(
    svgViewBoxSizeOf(svgEl({}, { viewBox: '0,0,24,24' })),
    { width: 24, height: 24 },
  );
  assert.equal(svgViewBoxSizeOf(svgEl({}, { viewBox: '0 0 24' })), null);
  assert.equal(svgViewBoxSizeOf(svgEl({}, { viewBox: '0 0 -4 24' })), null);
  assert.equal(svgViewBoxSizeOf(svgEl({}, {})), null);
  assert.equal(svgViewBoxSizeOf(null), null);
});
