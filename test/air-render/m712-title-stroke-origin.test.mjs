import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInstanceFields } from '../../src/air-render/batch.mjs';
import { MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M712 (M696 MEDIUM gap #3): brick title stroke/origin in the render layer.
// - .title-outline: -webkit-text-stroke 1.6px rgba(237,245,250,.75) with
//   transparent fill read thinner/lighter than Chrome ink. The band coverage
//   falloff (`soft`) was clamped to [0.5, halfW*2] but fed the default
//   sdfRadius 1.5, so a 1.6px stroke only reached full alpha on the contour
//   line itself and ~0.64 coverage at the band edges. `soft` is now clamped
//   to [0.5, 1.0] device px (raster AA scale), flat-topping the band.
// - .title-slash: skewX(-18deg) with the CSS-default center origin. The
//   batch origin reader only honored array origins; a `{x, y}` object origin
//   silently became (0, 0) (box top-left), shifting the skewed bar left.
const BRICK_STROKE = {
  width: 1.6,
  color: { r: 237 / 255, g: 245 / 255, b: 250 / 255, a: 0.75 },
};

test('M712 shader: stroke soft edge clamped to raster AA scale [0.5, 1.0]', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float soft = clamp(sdfRadius, 0.5, 1.0);'),
    'soft must clamp to [0.5, 1.0] device px');
  assert.equal(MAIN_FRAGMENT_SHADER.includes('max(halfW * 2.0, 0.5)'), false,
    'the wide 2*halfW soft clamp (M712 regression) must not return');
  // Band math with perfect signed distance: coverage at the band edge
  // (|d| = halfW = 0.8) is 0.5 by construction; with soft=1.0 (device px at
  // DPR 1) coverage 0.4px inside the contour is 0.9, vs 0.767 under the old
  // soft=1.5 — the flat top Chrome paints across the 1.6px band.
  const cov = (d, soft) => Math.min(1, Math.max(0, 0.5 - (Math.abs(d) - 0.8) / soft));
  assert.ok(Math.abs(cov(0.4, 1.0) - 0.9) < 1e-9);
  assert.ok(cov(0.4, 1.0) > cov(0.4, 1.5) + 0.1, 'M712 soft clamp raises in-band coverage');
  assert.ok(Math.abs(cov(0.8, 1.0) - 0.5) < 1e-9, 'band edge stays at half coverage');
  assert.ok(cov(1.3, 1.0) === 0, 'feather ends 0.5px past the band edge (Chrome-like)');
});

test('M712 batch: {x,y} object transform-origin resolves to box px (skew slash)', () => {
  const rect = [375, 100, 25, 104]; // .title-slash-sized box
  const color = [1, 0.69, 0.23, 1];
  const viaArray = createInstanceFields({ rect, color, origin: [12.5, 52] });
  assert.deepEqual(viaArray.aMatLoc2, [0, 0, 12.5, 52]);

  const viaPixelObject = createInstanceFields({ rect, color, transformOrigin: { x: 12.5, y: 52 } });
  assert.deepEqual(viaPixelObject.aMatLoc2, [0, 0, 12.5, 52]);

  // Resolver token form {x:'50%', y:'50%', z:null} (CSS default origin) must
  // resolve against the rect, not fall through to (0, 0).
  const viaTokenObject = createInstanceFields({
    rect, color, transformOrigin: { x: '50%', y: '50%', z: null },
  });
  assert.deepEqual(viaTokenObject.aMatLoc2, [0, 0, 12.5, 52]);

  const viaKeywords = createInstanceFields({ rect, color, transformOrigin: { x: 'right', y: 'bottom' } });
  assert.deepEqual(viaKeywords.aMatLoc2, [0, 0, 25, 104]);
  const viaMixed = createInstanceFields({ rect, color, transformOrigin: { x: '25%', y: '10px' } });
  assert.deepEqual(viaMixed.aMatLoc2, [0, 0, 6.25, 10]);

  // Bogus axes fall back to the legacy (0,0) / originX/originY picks per axis.
  const bogus = createInstanceFields({ rect, color, transformOrigin: { x: 'bogus', y: 'nope' } });
  assert.deepEqual(bogus.aMatLoc2, [0, 0, 0, 0]);
  const oneBogus = createInstanceFields({ rect, color, transformOrigin: { x: 'bogus', y: 20 }, originX: 7 });
  assert.deepEqual(oneBogus.aMatLoc2, [0, 0, 7, 20]);

  // No-origin and explicit aMatLoc2 paths stay byte-identical to legacy.
  assert.deepEqual(createInstanceFields({ rect, color }).aMatLoc2, [0, 0, 0, 0]);
  assert.deepEqual(
    createInstanceFields({ rect, color, aMatLoc2: [1, 2, 3, 4], transformOrigin: { x: 12.5, y: 52 } }).aMatLoc2,
    [1, 2, 3, 4],
  );
  // Nested fields-form object origin resolves the same way.
  assert.deepEqual(
    createInstanceFields({ rect, color, fields: { transformOrigin: { x: 12.5, y: 52 } } }).aMatLoc2,
    [0, 0, 12.5, 52],
  );
});

test('M712 end-to-end fields: brick stroke width/alpha reach the instance slots verbatim', () => {
  const f = createInstanceFields({
    kind: RENDER_KIND.GLYPH,
    rect: [140, 40, 60, 60],
    color: [0, 0, 0, 0],
    textStroke: BRICK_STROKE,
    uvRect: [0, 0, 0.5, 0.5],
  });
  assert.deepEqual(f.aExtra, [1.6, 1.0, 0, 0]); // M820 narrowed default
  assert.ok(Math.abs(f.aBorderColor[0] - 237 / 255) < 1e-9);
  assert.ok(Math.abs(f.aBorderColor[1] - 245 / 255) < 1e-9);
  assert.ok(Math.abs(f.aBorderColor[2] - 250 / 255) < 1e-9);
  assert.equal(f.aBorderColor[3], 0.75);
  assert.deepEqual(f.aColor, [0, 0, 0, 0]);
});

test('M712 hygiene: LF, no node: imports in touched render sources', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../src/air-render/shaders.mjs', '../../src/air-render/batch.mjs']) {
    const src = fs.readFileSync(path.join(here, rel), 'utf8');
    assert.ok(!src.includes('\r'), `${rel} stays LF`);
    assert.ok(!/^import[^;]*node:/m.test(src), `${rel} has no node: imports`);
  }
});
