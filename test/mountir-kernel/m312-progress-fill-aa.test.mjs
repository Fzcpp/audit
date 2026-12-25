import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFrozenScenario,
  effectiveSlotValues,
  computeProgressFillRect,
  buildDomMirrorHtml,
} from '../../tools/m1/visual-evidence-capture.mjs';
import { VERTEX_SHADER, FRAGMENT_SHADER } from '../../prototypes/mountir/shaders.mjs';

// M312: DPR2 blob residual on the elixirBar progress fill trailing edge.
// Chrome (Blink PixelSnappedIntRect) paints axis-aligned CSS boxes on integer CSS
// pixel edges (round each translated edge half-up), so the golden fill right edge
// is round(241.5)=242 CSS and its rounded corner AA is a circle on the snapped
// box. The mountIR shader used the raw fractional rect (241.5) and the DOM mirror
// dropped the progress node's preset radii on the fill child (square trailing
// edge), so the SDF rounded cap sat on a different box than Chrome painted.
// Values below are read from a real Chrome 159.0.8154.113 probe (DPR2 rounded
// fill 218x16 CSS, radius 8 CSS over track rgb(41,20,66) with fill rgb(184,71,250)).

const TRACK = [41, 20, 66];
const FILL = [184, 71, 250];

function snapEdgeCss(v) {
  return Math.floor(v + 0.5);
}

function snapRectDev(rectCss, dpr) {
  const x0 = snapEdgeCss(rectCss[0]);
  const y0 = snapEdgeCss(rectCss[1]);
  const x1 = snapEdgeCss(rectCss[2]);
  const y1 = snapEdgeCss(rectCss[3]);
  return { x0: x0 * dpr, y0: y0 * dpr, x1: x1 * dpr, y1: y1 * dpr };
}

// JS mirror of fragment insideRoundedFill (equal radii branch), evaluated at a
// device pixel center for a snapped device box.
function coverageAtPixel(rectDev, radiusDev, px, py) {
  const cx = (rectDev.x0 + rectDev.x1) * 0.5;
  const cy = (rectDev.y0 + rectDev.y1) * 0.5;
  const bx = (rectDev.x1 - rectDev.x0) * 0.5;
  const by = (rectDev.y1 - rectDev.y0) * 0.5;
  const r = [Math.min(radiusDev, bx), Math.min(radiusDev, by)];
  const p = [px - cx, py - cy];
  const e = [Math.abs(p[0]) - bx, Math.abs(p[1]) - by];
  if (e[0] <= -r[0] || e[1] <= -r[1]) return Math.max(e[0], e[1]) >= 0 ? 1 : 0;
  const q = [e[0] + r[0], e[1] + r[1]];
  const d = Math.hypot(Math.max(q[0], 0), Math.max(q[1], 0)) + Math.min(Math.max(q[0], q[1]), 0) - r[0];
  return Math.max(0, Math.min(1, 0.5 - d));
}

function chromeCoverage(rgb) {
  return (rgb[0] - TRACK[0]) / (FILL[0] - TRACK[0]);
}

test('M312 DOM mirror: progress fill carries the progress node radii (draw-plan fill radii)', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const html = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals });

  const elixirTrack = html.match(/data-box-id="hud:elixirBar:track"[^>]*style="([^"]*)"/);
  assert.ok(elixirTrack, 'hud elixirBar track element exists');
  assert.ok(elixirTrack[1].includes('border-radius:8px'), 'track keeps preset radius 8');
  assert.ok(elixirTrack[1].includes('overflow:hidden'), 'track clips fill to its rounded box');

  const elixirFill = html.match(/data-box-id="hud:elixirBar:fill"[^>]*style="([^"]*)"/);
  assert.ok(elixirFill, 'hud elixirBar fill element exists');
  assert.ok(elixirFill[1].includes('border-radius:8px'), `elixirBar fill must carry preset radii: ${elixirFill[1]}`);
  assert.ok(elixirFill[1].includes('background:rgba(184,71,250,1)'), 'fill keeps fillColor');
  const wMatch = elixirFill[1].match(/width:([0-9.]+)px/);
  assert.ok(wMatch);
  assert.equal(Number(wMatch[1]), 290 * 0.75, 'fill layout width stays exact w*fround(p)');
  // Layout box stays fractional (box arm reads getBoundingClientRect, not pixels).
  assert.deepEqual(computeProgressFillRect([24, 752, 290, 16], 0.75), [24, 752, 241.5, 768]);

  const rarityFill = html.match(/data-box-id="card-2:rarityBar:fill"[^>]*style="([^"]*)"/);
  assert.ok(rarityFill, 'card-2 rarityBar fill element exists');
  assert.ok(rarityFill[1].includes('border-radius:3.5px'), `rarityBar fill must carry preset radii: ${rarityFill[1]}`);

  // radii 0 progress nodes must not emit a border-radius on the fill.
  const zeroHtml = buildDomMirrorHtml({
    bundle: {
      templates: [{
        name: 'zero',
        nodes: [{
          id: 'bar', kind: 'progress', box: [0, 0, 100, 10], radii: 0,
          trackColor: [0, 0, 0, 1], fillColor: [1, 1, 1, 1], progress: 0.5,
          slot: { name: 'p', type: 'progress' },
        }],
      }],
    },
    instances: [{ key: 'z', template: 'zero', x: 0, y: 0 }],
    slotValuesByKey: { z: { p: 0.5 } },
  });
  const zeroFill = zeroHtml.match(/data-box-id="z:bar:fill"[^>]*style="([^"]*)"/);
  assert.ok(zeroFill);
  assert.ok(!zeroFill[1].includes('border-radius'), 'radius 0 progress fill stays square');
});

test('M312 vertex shader: axis-aligned vector boxes snap to integer CSS pixel edges like Blink', () => {
  assert.ok(VERTEX_SHADER.includes('floor(a_rect.xy + t + 0.5)'), 'snaps translated left/top edge half-up in CSS px');
  assert.ok(VERTEX_SHADER.includes('floor(a_rect.zw + t + 0.5)'), 'snaps translated right/bottom edge half-up in CSS px');
  assert.ok(VERTEX_SHADER.includes('size = snappedHi - snappedLo'), 'SDF box uses the snapped size');
  assert.ok(VERTEX_SHADER.includes('q = mix(snappedLo, snappedHi, a_pos)'), 'quad vertices use the snapped edges');
  assert.ok(VERTEX_SHADER.includes('mod(a_mat_t_opacity_prim.w, 256.0) - 5.0'), 'glyph primMode 5 opt-out present');
  assert.ok(VERTEX_SHADER.includes('abs(a_mat_linear.x - 1.0)') && VERTEX_SHADER.includes('abs(a_mat_linear.w - 1.0)'), 'snap only applies to identity-linear axis-aligned boxes');
  // Transform path still present for non-axis-aligned / glyph prims.
  assert.ok(VERTEX_SHADER.includes('a_mat_linear.x * p.x + a_mat_linear.z * p.y + a_mat_t_opacity_prim.x'));
  // Baseline AA contract unchanged (see test/m1/param-gradient.test.mjs).
  assert.ok(VERTEX_SHADER.includes('a_pos - 0.5') && VERTEX_SHADER.includes('* u_scale'));
  assert.ok(FRAGMENT_SHADER.includes('clamp(0.5 - d, 0.0, 1.0)'));
  assert.ok(!FRAGMENT_SHADER.includes('fwidth('));

  // snap math against Chrome probe half-up observations:
  // left 10.5/right 30.5 -> 11/31 CSS; right 241.5 -> 242; right 67.59375 -> 68; 195.46875 -> 195.
  assert.equal(snapEdgeCss(10.5), 11);
  assert.equal(snapEdgeCss(30.5), 31);
  assert.equal(snapEdgeCss(9.5), 10);
  assert.equal(snapEdgeCss(241.5), 242);
  assert.equal(snapEdgeCss(67.59375), 68);
  assert.equal(snapEdgeCss(195.46875), 195);

  const elixirRaw = [24, 752, 241.5, 768];
  assert.deepEqual(snapRectDev(elixirRaw, 2), { x0: 48, y0: 1504, x1: 484, y1: 1536 });
  assert.deepEqual(snapRectDev(elixirRaw, 1), { x0: 24, y0: 752, x1: 242, y1: 768 });

  // Every frozen-scenario progress fill edge snaps to an integer CSS edge.
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const fillRects = [];
  const templateByName = new Map(s.bundle.templates.map((t) => [t.name, t]));
  for (const inst of s.instances) {
    const tpl = templateByName.get(inst.template);
    for (const node of tpl.nodes) {
      if (node.kind !== 'progress') continue;
      const slots = node.slot ? [node.slot] : (node.slots || []);
      const progSlot = slots.find((sl) => sl.type === 'progress');
      const value = (vals[inst.key] && vals[inst.key][progSlot.name]) ?? node.progress;
      const box = [inst.x + (inst.offsetX || 0) + node.box[0], inst.y + (inst.offsetY || 0) + node.box[1], node.box[2], node.box[3]];
      fillRects.push({ nodeRadii: node.radii, rect: computeProgressFillRect(box, value) });
    }
  }
  assert.equal(fillRects.length, 23, '22 rarityBar fills + elixirBar fill');
  for (const f of fillRects) {
    for (const edge of f.rect) assert.ok(Math.abs(edge - snapEdgeCss(edge)) <= 0.5 + 1e-9);
  }
});

test('M312 snapped rounded fill SDF coverage matches Chrome probe AA (DPR2, radius 8 CSS)', () => {
  // Probe B: 218x16 CSS box (snapped 24..242 x 60..76) radius 8 CSS at DPR2 ->
  // device [48,120,484,152], radius 16. Chrome pixels around the top-right arc:
  // [x, y, rgb] sampled from the real Chrome 159 probe screenshot.
  const rectDev = snapRectDev([24, 60, 241.5, 76], 2);
  assert.deepEqual(rectDev, { x0: 48, y0: 120, x1: 484, y1: 152 });
  const radiusDev = 8 * 2;
  const samples = [
    [474, 121, [128, 51, 178]],
    [475, 121, [67, 29, 99]],
    [476, 122, [119, 48, 167]],
    [477, 123, [156, 61, 214]],
    [478, 123, [66, 29, 98]],
    [478, 124, [175, 68, 238]],
    [479, 124, [75, 32, 110]],
    [480, 126, [156, 61, 214]],
    [481, 127, [119, 48, 167]],
    [482, 128, [67, 29, 99]],
  ];
  for (const [x, y, rgb] of samples) {
    const want = chromeCoverage(rgb);
    const got = coverageAtPixel(rectDev, radiusDev, x + 0.5, y + 0.5);
    assert.ok(Math.abs(got - want) <= 0.03, `pixel (${x},${y}) SDF coverage ${got.toFixed(3)} vs Chrome ${want.toFixed(3)}`);
  }

  // Without edge snapping (raw fractional right edge 241.5 CSS -> 483 device) the
  // same SDF puts the arc one device pixel left: pixel (476,122) drops to ~0.
  const unsnapped = { x0: 48, y0: 120, x1: 483, y1: 152 };
  assert.ok(coverageAtPixel(unsnapped, radiusDev, 476.5, 122.5) < 0.1, 'unsnapped geometry would miss Chrome covered pixel');
});
