import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { INSTANCE_FLAGS, buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';

const VP = Object.freeze({ width: 1000, height: 800 });

function makeEl(nodeId) {
  return {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: 't',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function makeDoc(node) {
  const doc = {
    nodeType: 9,
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  node.parentNode = doc;
  doc.childNodes.push(node);
  return doc;
}

function planFor(css, rect, nodeId = 1) {
  const node = makeEl(nodeId);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.t', declarations: { backgroundImage: css } }]);
  const resolved = resolver.resolveTree(makeDoc(node), { viewport: VP });
  return buildRenderPlan({
    root: node,
    styleOf: (n) => resolved.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    styleRecordV2SideTables: resolved.sideTablesV2,
    layoutOf: () => rect,
    sideTables: resolved.sideTables,
    backgroundLayersOf: (n) => resolver.getBackgroundLayers(n),
    viewport: VP,
  });
}

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeStops(item, offsets, colors) {
  assert.deepEqual(item.gradient.stops.map((s) => s.offset), offsets);
  item.gradient.stops.forEach((stop, i) => {
    colors[i].forEach((want, c) => close(stop.color[c], want, 1e-6, `stop ${i} channel ${c}`));
  });
}

// Faithful port of the fragment shader evaluation (sampleGradientPremul over plan.gradTable.data) so
// tile stops are checked as painted, not just as stored.
function sampleTable(plan, item, t) {
  const data = plan.gradTable.data;
  void (item.kind === 3 || item.kind === 4 ? null : null);
  const stopBase = item.uvRect ? item.uvRect[0] : item.extra[1];
  const stopCount = item.uvRect ? item.uvRect[1] : item.extra[2];
  const fetch = (idx) => {
    const o = idx * 8;
    return { color: [data[o], data[o + 1], data[o + 2], data[o + 3]], pos: data[o + 4] };
  };
  const premul = (c) => [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]];
  if (stopCount <= 1) return premul(fetch(stopBase).color);
  let c0 = fetch(stopBase);
  if (t <= c0.pos) return premul(c0.color);
  const last = fetch(stopBase + stopCount - 1);
  for (let i = 1; i < stopCount; i++) {
    const ci = fetch(stopBase + i);
    if (t <= ci.pos) {
      const f = ci.pos > c0.pos ? Math.min(1, Math.max(0, (t - c0.pos) / (ci.pos - c0.pos))) : 0;
      const p0 = premul(c0.color);
      const p1 = premul(ci.color);
      return p0.map((v, k) => v + (p1[k] - v) * f);
    }
    c0 = ci;
  }
  return premul(last.color);
}

function tileAlphaAt(plan, item, localAlong) {
  // localAlong is the tile-local gradient-line position in [0, 1].
  return sampleTable(plan, item, localAlong)[3];
}

// Shader paint at a box pixel-centre x for a 90deg plan on a 100px-wide box: find the tile containing
// x and evaluate at the tile-local t the shader computes (never a hand-shifted t).
function paintAtX(plan, x) {
  const item = plan.items.find((i) => x >= i.rect[0] && x < i.rect[0] + i.rect[2]);
  assert.ok(item, `a tile contains x=${x}`);
  return { item, color: sampleTable(plan, item, (x - item.rect[0]) / item.rect[2]) };
}

// CSS repeating-linear red->blue ramp at gradient-line position pos (period = last - first, wrapping
// from the first stop in both directions per CSS Images 3 §3.3).
function cssRedAt(pos, pFirst, period) {
  let rel = (pos - pFirst) % period;
  if (rel < 0) rel += period;
  return 1 - rel / period;
}

test('repeating period is last minus first stop: red 20% blue 60% on a 100px box', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red 20%, blue 60%)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 3, '20px preceding-cycle head plus two 40px cycles');
  assert.deepEqual(plan.items.map((i) => i.rect), [[0, 0, 20, 100], [20, 0, 40, 100], [60, 0, 40, 100]]);
  // Preceding cycle spans [-20%, 20%]: at x=0 the position is halfway from blue (-20%) to red (20%), and
  // the head ends at x=20 approaching blue of the cycle starting at 20%... the head tile spans the tail of
  // the preceding cycle, ending at the blue stop position of that cycle shifted by one period.
  closeStops(plan.items[0], [0, 1], [[0.5, 0, 0.5, 1], [0, 0, 1, 1]]);
  closeStops(plan.items[1], [0, 1], [[1, 0, 0, 1], [0, 0, 1, 1]]);
  closeStops(plan.items[2], [0, 1], [[1, 0, 0, 1], [0, 0, 1, 1]]);
  assert.ok(plan.items.every((i) => i.gradientRepeat === 'tiles' && i.flags === 0));
  assert.equal(plan.backgroundLayers[0].layers[0].tileCount, 3);
  for (const x of [0.5, 2, 23, 44, 80, 99.5]) {
    const { color } = paintAtX(plan, x);
    close(color[0], cssRedAt(x / 100, 0.2, 0.4), 1e-6, `x=${x} red`);
    close(color[2], cssRedAt(x / 100, 0.2, 0.4) === 0 ? 1 : 1 - cssRedAt(x / 100, 0.2, 0.4), 1e-6, `x=${x} blue`);
  }
});

test('repeating period is last minus first stop: red 10px blue 50px on a 100px box', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red 10px, blue 50px)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 4, '10px head, two 40px cycles, 10px tail');
  assert.deepEqual(plan.items.map((i) => i.rect), [[0, 0, 10, 100], [10, 0, 40, 100], [50, 0, 40, 100], [90, 0, 10, 100]]);
  // Preceding cycle [-30px, 10px]: at x=0 we are 3/4 from red to blue... red(-30)->blue(10): x=0 is 75%.
  closeStops(plan.items[0], [0, 1], [[0.25, 0, 0.75, 1], [0, 0, 1, 1]]);
  closeStops(plan.items[1], [0, 1], [[1, 0, 0, 1], [0, 0, 1, 1]]);
  closeStops(plan.items[2], [0, 1], [[1, 0, 0, 1], [0, 0, 1, 1]]);
  // Tail shows the first quarter of the next cycle: red at 90px to 75% toward blue at 100px... cycle
  // [90,130]: x=100 is 25% from red to blue.
  closeStops(plan.items[3], [0, 1], [[1, 0, 0, 1], [0.75, 0, 0.25, 1]]);
});

test('repeating negative first stop keeps its position: red -20% blue 30% paints the CSS window', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red -20%, blue 30%)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 2, 'period is 50px (-20% to 30%), not 30px');
  assert.deepEqual(plan.items.map((i) => i.rect), [[0, 0, 50, 100], [50, 0, 50, 100]]);
  // Each tile carries its CSS window (wrap at x=30/80), not a cycle-relative ramp: at x=0 we are 40%
  // from red(-20%) to blue(30%), so the tile starts at the 60/40 blend and wraps mid-tile.
  // The interior join pair keeps authored order with the preceding (blue) stop a float32-visible step below
  // the join offset, so the shader's <= walk at the join lands on red (the CSS right limit).
  closeStops(plan.items[0], [0, 0.5999997615814209, 0.6, 1], [[0.6, 0, 0.4, 1], [0, 0, 1, 1], [1, 0, 0, 1], [0.6, 0, 0.4, 1]]);
  // Tile-local shader paint: t=0 at x=0 and mid-tile positions, never a hand-shifted t.
  const at0 = paintAtX(plan, 0.5);
  close(at0.color[0], 0.59, 1e-6, 'x=0 paints 59% red (40% + half pixel)');
  close(at0.color[2], 0.41, 1e-6);
  const at80 = paintAtX(plan, 80.5);
  close(at80.color[0], 0.99, 1e-6, 'x=80 is just past the second cycle wrap: near-pure red');
  close(at80.color[2], 0.01, 1e-6);
  for (const x of [0.5, 2, 23, 29.5, 30.5, 44, 50.5, 79.5, 99.5]) {
    const { color } = paintAtX(plan, x);
    const wantR = cssRedAt(x / 100, -0.2, 0.5);
    close(color[0], wantR, 1e-6, `x=${x} red`);
    close(color[2], 1 - wantR, 1e-6, `x=${x} blue`);
    close(color[3], 1, 1e-6, `x=${x} alpha`);
  }
  // Exact tile starts (t=0) carry the window color, not cycle-relative red.
  close(sampleTable(plan, plan.items[0], 0)[0], 0.6, 1e-6, 'tile 0 t=0 is the 60/40 blend');
  close(sampleTable(plan, plan.items[1], 0)[0], 0.6, 1e-6, 'tile 1 t=0 is the 60/40 blend');
  assert.ok(plan.items.every((i) => i.gradientRepeat === 'tiles' && i.flags === 0));
});

test('repeating stops entirely before the line keep their phase: red -80% blue -10%', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red -80%, blue -10%)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 2, 'one 70px window tile plus a 30px remainder');
  assert.deepEqual(plan.items.map((i) => i.rect), [[0, 0, 70, 100], [70, 0, 30, 100]]);
  for (const x of [0.5, 2, 23, 44, 50.5, 80, 99.5]) {
    const { color } = paintAtX(plan, x);
    const wantR = cssRedAt(x / 100, -0.8, 0.7);
    close(color[0], wantR, 1e-6, `x=${x} red`);
    close(color[2], 1 - wantR, 1e-6, `x=${x} blue`);
  }
  close(sampleTable(plan, plan.items[0], 0)[0], 6 / 7, 1e-6, 'x=0 is 1/7 from red toward blue');
});

test('repeating first stop beyond the line sizes the head by phase: red 90% blue 130%', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red 90%, blue 130%)', { x: 0, y: 0, w: 100, h: 100 });
  // Phase 90px inside its 40px cycle is 10px: a 10px preceding-cycle head, then full/remainder tiles.
  assert.deepEqual(plan.items.map((i) => i.rect), [[0, 0, 10, 100], [10, 0, 40, 100], [50, 0, 40, 100], [90, 0, 10, 100]]);
  for (const x of [0.5, 2, 9.5, 10.5, 23, 44, 50.5, 80, 99.5]) {
    const { color } = paintAtX(plan, x);
    const wantR = cssRedAt(x / 100, 0.9, 0.4);
    close(color[0], wantR, 1e-6, `x=${x} red`);
    close(color[2], 1 - wantR, 1e-6, `x=${x} blue`);
  }
  close(sampleTable(plan, plan.items[0], 0)[0], 0.25, 1e-6, 'head starts 3/4 from blue to red');
  close(sampleTable(plan, plan.items[2], 0)[0], 1, 1e-6, 'aligned full tile starts at red');
  assert.ok(plan.items.every((i) => i.gradientRepeat === 'tiles' && i.flags === 0));
});

test('repeating period spanning the line clips with preceding-cycle phase: red 50% blue 150%', () => {
  const plan = planFor('repeating-linear-gradient(90deg, red 50%, blue 150%)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.flags, 0, 'period covers the line: no fract wrap');
  assert.equal(item.gradientRepeat, 'clipped');
  // Preceding cycle [-50%, 50%]: at x=0 halfway red->blue (purple); the ramp crosses the cycle boundary
  // at x=50 (blue of the preceding cycle meets red of cycle 1) and is halfway to blue (150%) at x=100.
  // The join pair keeps authored order with the preceding (blue) stop a float32-visible step below the join
  // offset, so the shader's <= walk at the join lands on red (the CSS right limit).
  closeStops(item, [0, 0.4999997615814209, 0.5, 1], [[0.5, 0, 0.5, 1], [0, 0, 1, 1], [1, 0, 0, 1], [0.5, 0, 0.5, 1]]);
  const mid = sampleTable(plan, item, 0.25);
  close(mid[0], 0.25, 1e-6, 'x=25 is 3/4 from purple to blue on the preceding cycle');
  close(mid[2], 0.75, 1e-6);
});

test('phased repeating radial documents cycle-phase fallback with period-scaled radii', () => {
  const plan = planFor('repeating-radial-gradient(circle, red 10%, blue 30%)', { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(item.gradientRepeat, 'fallback');
  assert.equal(item.gradientFallback, 'cycle-phase');
  // Period is 20% of the ending-shape radius hypot(50,50); stops are cycle-relative [0, 1].
  const baseRadius = Math.hypot(50, 50);
  close(item.extra[0], baseRadius * 0.2, 1e-6);
  close(item.extra[1], baseRadius * 0.2, 1e-6);
  closeStops(item, [0, 1], [[1, 0, 0, 1], [0, 0, 1, 1]]);
  assert.equal(plan.backgroundLayers[0].layers[0].paint, 'fallback');
  assert.equal(plan.backgroundLayers[0].layers[0].gradientFallback, 'cycle-phase');
});

test('brick-breaker .crt 1px remainder stays solid at h=34 (shader-evaluated)', () => {
  const css = 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)';
  for (const [h, tiles] of [[34, 12], [103, 35]]) {
    const plan = planFor(css, { x: 0, y: 0, w: 200, h });
    assert.equal(plan.items.length, tiles, `h=${h} tile count`);
    const remainder = plan.items[plan.items.length - 1];
    close(remainder.rect[3], 1, 1e-6, `h=${h} remainder height`);
    close(remainder.rect[1], 0, 1e-6, `h=${h} remainder at top for 0deg`);
    assert.equal(remainder.gradient.stops.length, 2);
    close(remainder.gradient.stops[0].color[3], 0.12, 1e-6);
    close(remainder.gradient.stops[1].color[3], 0.12, 1e-6, 'remainder end stays .12, not a fade to transparent');
    for (const t of [0.1, 0.5, 0.9]) {
      close(tileAlphaAt(plan, remainder, t), 0.12, 1e-6, `h=${h} shader alpha at t=${t}`);
    }
  }
  const flat = planFor(css, { x: 0, y: 0, w: 200, h: 200 });
  assert.equal(flat.items.length, 67);
  const tail = flat.items[flat.items.length - 1];
  close(tail.rect[3], 2, 1e-6);
  close(tileAlphaAt(flat, tail, 0.25), 0.12, 1e-6, '2px tail stays in the solid band');
  close(tileAlphaAt(flat, tail, 0.75), 0, 1e-6, '2px tail past 1px is transparent');
});

test('brick-breaker .crt remainder endpoints keep the hard-stop color at spot heights', () => {
  const css = 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)';
  // CSS pixel-centre scanline alpha: distance from the bottom edge, repeating every 3px; the first
  // 1px of each period is the .12 band, the rest transparent (0deg line runs bottom to top).
  const wantAlpha = (h, y) => {
    const mod = ((h - y) % 3 + 3) % 3;
    return mod < 1 ? 0.12 : 0;
  };
  for (const h of [17, 41, 44, 46, 59]) {
    const plan = planFor(css, { x: 0, y: 0, w: 200, h });
    let maxErr = 0;
    let worstY = null;
    for (let yi = 0; yi < h; yi++) {
      const y = yi + 0.5;
      const tile = plan.items.find((i) => y >= i.rect[1] && y < i.rect[1] + i.rect[3]);
      assert.ok(tile, `h=${h} y=${y} is covered`);
      // 0deg: shader t runs from the tile's bottom edge (line start) to its top edge.
      const t = ((tile.rect[1] + tile.rect[3]) - y) / tile.rect[3];
      const err = Math.abs(tileAlphaAt(plan, tile, t) - wantAlpha(h, y));
      if (err > maxErr) {
        maxErr = err;
        worstY = y;
      }
    }
    assert.ok(maxErr <= 1e-6, `h=${h} worst alpha error ${maxErr} at y=${worstY}`);
  }
});

test('brick-breaker .crt paints the CSS scanlines at every height 1..200', () => {
  const css = 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)';
  const wantAlpha = (h, y) => {
    const mod = ((h - y) % 3 + 3) % 3;
    return mod < 1 ? 0.12 : 0;
  };
  for (let h = 1; h <= 200; h++) {
    const plan = planFor(css, { x: 0, y: 0, w: 200, h });
    for (let yi = 0; yi < h; yi++) {
      const y = yi + 0.5;
      const tile = plan.items.find((i) => y >= i.rect[1] && y < i.rect[1] + i.rect[3]);
      assert.ok(tile, `h=${h} y=${y} is covered`);
      const t = ((tile.rect[1] + tile.rect[3]) - y) / tile.rect[3];
      close(tileAlphaAt(plan, tile, t), wantAlpha(h, y), 1e-6, `h=${h} y=${y}`);
    }
  }
});

test('1px hard-stop stripes stay solid on axis-aligned sizes h=5/w=5 for 0/90/180/270deg', () => {
  const cases = [
    ['repeating-linear-gradient(0deg, #000 0 1px, transparent 1px 2px)', { x: 0, y: 0, w: 10, h: 5 }, [0, 0, 10, 1]],
    ['repeating-linear-gradient(180deg, #000 0 1px, transparent 1px 2px)', { x: 0, y: 0, w: 10, h: 5 }, [0, 4, 10, 1]],
    ['repeating-linear-gradient(90deg, #000 0 1px, transparent 1px 2px)', { x: 0, y: 0, w: 5, h: 10 }, [4, 0, 1, 10]],
    ['repeating-linear-gradient(270deg, #000 0 1px, transparent 1px 2px)', { x: 0, y: 0, w: 5, h: 10 }, [0, 0, 1, 10]],
  ];
  for (const [css, rect, remainderRect] of cases) {
    const plan = planFor(css, rect);
    assert.equal(plan.items.length, 3, css);
    const remainder = plan.items[plan.items.length - 1];
    assert.deepEqual(remainder.rect, remainderRect, css);
    assert.equal(remainder.gradient.stops.length, 2, css);
    close(remainder.gradient.stops[1].color[3], 1, 1e-6, `${css}: remainder end is solid black`);
    for (const t of [0.25, 0.5, 0.75]) {
      close(tileAlphaAt(plan, remainder, t), 1, 1e-6, `${css}: shader alpha at t=${t} (not a 0.75/0.25 fade)`);
    }
  }
});

test('repeating interior cycle join keeps authored order: red -70% blue 10% paints past the wrap', () => {
  const css = 'repeating-linear-gradient(90deg, red -70%, blue 10%)';
  for (const w of [100, 97, 103]) {
    const plan = planFor(css, { x: 0, y: 0, w, h: 20 });
    assert.equal(plan.items.length, 2, `w=${w} one 80%-of-line tile plus a remainder`);
    for (let xi = 0; xi < w; xi++) {
      const x = xi + 0.5;
      const { color } = paintAtX(plan, x);
      const wantR = cssRedAt(x / w, -0.7, 0.8);
      close(color[0], wantR, 1e-6, `w=${w} x=${x} red`);
      close(color[2], 1 - wantR, 1e-6, `w=${w} x=${x} blue`);
    }
  }
  const plan = planFor(css, { x: 0, y: 0, w: 100, h: 20 });
  // The join pair keeps authored order (blue before red) with the preceding blue stop a float32-visible
  // step below the join offset; before the fix the float sort emitted red 1 ulp before blue and the whole
  // following segment painted blue.
  closeStops(plan.items[0], [0, 0.12499996274709702, 0.12499999999999997, 1], [[0.125, 0, 0.875, 1], [0, 0, 1, 1], [1, 0, 0, 1], [0.125, 0, 0.875, 1]]);
  closeStops(plan.items[1], [0, 0.4999988079071038, 0.49999999999999933, 1], [[0.125, 0, 0.875, 1], [0, 0, 1, 1], [1, 0, 0, 1], [0.875, 0, 0.125, 1]]);
  const pastWrap = paintAtX(plan, 10.5);
  close(pastWrap.color[0], cssRedAt(10.5 / 100, -0.7, 0.8), 1e-6, 'x=10.5 is just past the 10px wrap: near-pure red, not blue');
  const beforeWrap = paintAtX(plan, 9.5);
  close(beforeWrap.color[0], cssRedAt(9.5 / 100, -0.7, 0.8), 1e-6, 'x=9.5 is just before the wrap: approaching blue');
});

test('repeating clipped interior join resolves to the right limit at the join pixel: red -150% blue -50%', () => {
  for (const [css, pFirst] of [
    ['repeating-linear-gradient(90deg, red -150%, blue -50%)', -1.5],
    ['repeating-linear-gradient(90deg, red 50%, blue 150%)', 0.5],
  ]) {
    for (const w of [97, 100, 103]) {
      const plan = planFor(css, { x: 0, y: 0, w, h: 20 });
      assert.equal(plan.items.length, 1, `${css} w=${w} single clipped item`);
      const item = plan.items[0];
      assert.equal(item.gradientRepeat, 'clipped', `${css} w=${w}`);
      for (let xi = 0; xi < w; xi++) {
        const x = xi + 0.5;
        const { color } = paintAtX(plan, x);
        const wantR = cssRedAt(x / w, pFirst, 1);
        close(color[0], wantR, 1e-6, `${css} w=${w} x=${x} red`);
        close(color[2], 1 - wantR, 1e-6, `${css} w=${w} x=${x} blue`);
      }
    }
  }
  // The join falls exactly on a pixel centre at w=97 (x=48.5 of the 97px line): the shader's <= walk must
  // land on red (the CSS right limit), not on the preceding cycle's blue.
  const plan = planFor('repeating-linear-gradient(90deg, red -150%, blue -50%)', { x: 0, y: 0, w: 97, h: 20 });
  closeStops(plan.items[0], [0, 0.4999997615814209, 0.5, 1], [[0.5, 0, 0.5, 1], [0, 0, 1, 1], [1, 0, 0, 1], [0.5, 0, 0.5, 1]]);
  const atJoin = paintAtX(plan, 48.5);
  close(atJoin.color[0], 1, 1e-6, 'x=48.5 sits on the join: paints red (right limit)');
  close(atJoin.color[2], 0, 1e-6);
  const beforeJoin = paintAtX(plan, 47.5);
  close(beforeJoin.color[0], cssRedAt(47.5 / 97, -1.5, 1), 1e-6, 'x=47.5 still approaches blue');
  const afterJoin = paintAtX(plan, 49.5);
  close(afterJoin.color[0], cssRedAt(49.5 / 97, -1.5, 1), 1e-6, 'x=49.5 just past the join: near-pure red');
});
