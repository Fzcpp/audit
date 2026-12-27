import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  RenderBatcher,
  createInstanceFields,
  MAX_TEXT_STROKE_WIDTH_PX,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_FLAGS, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

function glyphSpec(extra) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 20, 24],
    color: [1, 1, 1, 1],
    texturePage: 0,
    uvRect: [0, 0, 0.5, 0.5],
    ...extra,
  };
}

function hasStroke(f) { return (f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE) !== 0; }

test('M629 stroke alpha 0: no flag, zeroed slots (mirrors air-font normalize)', () => {
  for (const color of [[1, 0, 0, 0], { r: 1, g: 0, b: 0, a: 0 }]) {
    const f = createInstanceFields(glyphSpec({ textStroke: { width: 2, color } }));
    assert.equal(hasStroke(f), false, `alpha-0 stroke must stay legacy-clean: ${JSON.stringify(color)}`);
    assert.deepEqual(f.aExtra, [0, 0, 0, 0]);
    assert.deepEqual(f.aBorderColor, [0, 0, 0, 0]);
  }
  const flat = createInstanceFields(glyphSpec({ strokeWidth: 2, strokeColor: [1, 0, 0, 0] }));
  assert.equal(hasStroke(flat), false);
  // Teeth: a faint-but-visible alpha still strokes.
  const faint = createInstanceFields(glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 0.01] } }));
  assert.equal(hasStroke(faint), true);
  assert.deepEqual(faint.aBorderColor, [1, 0, 0, 0.01]);
});

test('M629 stroke precedence: invalid flat width falls back to the textStroke box', () => {
  for (const strokeWidth of [0, NaN, Infinity, -3, 'nope']) {
    const f = createInstanceFields(glyphSpec({
      strokeWidth,
      textStroke: { width: 2, color: [1, 0, 0, 1] },
    }));
    assert.equal(hasStroke(f), true, `flat width ${String(strokeWidth)} must not suppress the box`);
    assert.equal(f.aExtra[0], 2);
  }
  // A valid positive flat width still wins over the box.
  const flatWins = createInstanceFields(glyphSpec({
    strokeWidth: 5,
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  }));
  assert.equal(flatWins.aExtra[0], 5);
  // Flat-only specs are unchanged.
  assert.equal(hasStroke(createInstanceFields(glyphSpec({ strokeWidth: 2 }))), false);
  const flatOnly = createInstanceFields(glyphSpec({ strokeWidth: 2, strokeColor: [0, 1, 0, 1] }));
  assert.equal(hasStroke(flatOnly), true);
  assert.equal(flatOnly.aExtra[0], 2);
});

test('M629 stroke huge width: clamped to MAX_TEXT_STROKE_WIDTH_PX, finite in Float32', () => {
  assert.equal(MAX_TEXT_STROKE_WIDTH_PX, 1024);
  for (const width of [1e9, 1e308, Number.MAX_VALUE]) {
    const f = createInstanceFields(glyphSpec({ textStroke: { width, color: [1, 0, 0, 1] } }));
    assert.equal(hasStroke(f), true);
    assert.equal(f.aExtra[0], MAX_TEXT_STROKE_WIDTH_PX);
    assert.ok(Number.isFinite(new Float32Array(f.aExtra)[0]));
  }
  const hugeRadius = createInstanceFields(glyphSpec({
    textStroke: { width: 2, color: [1, 0, 0, 1], sdfRadius: 1e9 },
  }));
  assert.equal(hugeRadius.aExtra[1], 1.0); // M820: explicit radii clamp to [0.25, 1.0] (AA scale)
  // Ordinary widths are untouched by the clamp.
  const normal = createInstanceFields(glyphSpec({ textStroke: { width: 2.5, color: [1, 0, 0, 1] } }));
  assert.equal(normal.aExtra[0], 2.5);
});

test('M629 stroke hostile getters: degrade to no-stroke, never throw', () => {
  const evilWidth = { get width() { throw new Error('boom'); }, color: [1, 0, 0, 1] };
  const f1 = createInstanceFields(glyphSpec({ textStroke: evilWidth }));
  assert.equal(hasStroke(f1), false);
  const evilColor = { width: 2, get color() { throw new Error('boom'); } };
  const f2 = createInstanceFields(glyphSpec({ textStroke: evilColor }));
  assert.equal(hasStroke(f2), false);
  const evilRadius = { width: 2, color: [1, 0, 0, 1], get sdfRadius() { throw new Error('boom'); } };
  const f3 = createInstanceFields(glyphSpec({ textStroke: evilRadius }));
  assert.equal(hasStroke(f3), true);
  assert.equal(f3.aExtra[1], 1.0); // M820: hostile radius degrades to narrowed default
});

test('M629 gradient repeat: explicit aExtra path keeps GRADIENT_REPEAT', () => {
  const explicit = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [0, 0, 100, 100],
    aExtra: [90, 0, 2, 0],
    gradient: { repeating: true, stops: ['#f00', '#00f'] },
  });
  assert.equal(explicit.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.deepEqual(explicit.aExtra, [90, 0, 2, 0], 'explicit slots pass through unchanged');

  const explicitRadial = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD,
    rect: [0, 0, 100, 100],
    aExtra: [40, 40, 0, 0],
    aUVRect: [0, 2, 0, 0],
    gradient: { repeating: true, stops: ['#f00', '#00f'] },
  });
  assert.equal(explicitRadial.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.GRADIENT_REPEAT);

  const explicitFlat = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [0, 0, 100, 100],
    aExtra: [90, 0, 2, 0],
    repeating: true,
    stops: ['#f00', '#00f'],
  });
  assert.equal(explicitFlat.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.GRADIENT_REPEAT);

  // Without a repeating declaration the explicit path stays non-repeating.
  const plain = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [0, 0, 100, 100],
    aExtra: [90, 0, 2, 0],
    stops: ['#f00', '#00f'],
  });
  assert.equal(plain.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, 0);
  // Shader side: both gradient branches honor the flag with fract().
  assert.equal((MAIN_FRAGMENT_SHADER.match(/FLAG_GRADIENT_REPEAT/g) || []).length >= 3, true);
  assert.ok(MAIN_FRAGMENT_SHADER.includes('t = fract(t);'));
});

test('M629 batch split: foreign-program leading backdrop binds its own page first (no stale bind)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const pAlt = gl.createProgram();
  const batcher = new RenderBatcher();
  const out = batcher.batch([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: 1 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 20, y: 0, w: 10, h: 10, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 40, y: 0, w: 10, h: 10, texturePage: 1 },
  ]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({
    instances: out.instances,
    count: 3,
    textures: [tex0, tex1],
    batchesInfo: [{ firstInstance: 0, count: 3, program: pAlt }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.instanceCount, 3);
  assert.equal(s.skippedInstances, 0);
  assert.equal(s.splitBatches, 1);
  assert.deepEqual(gl.callsOf('drawArraysInstanced').map((d) => d[3]), [2, 1]);
  const binds = gl.callsOf('bindTexture')
    .filter(([, h]) => h === tex0 || h === tex1)
    .map(([, h]) => (h === tex0 ? 'tex0' : 'tex1'));
  assert.deepEqual(binds, ['tex0', 'tex1'], 'leading backdrop joins the page-0 run (no stale tex-less draw)');
  r.dispose();
});

test('M629 perf: repeated stroke/repeat field construction stays linear', () => {
  const specs = [];
  for (let i = 0; i < 2000; i += 1) {
    specs.push(glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } }));
    specs.push({
      kind: RENDER_KIND.LINEAR_GRAD,
      rect: [0, 0, 10, 10],
      aExtra: [90, 0, 2, 0],
      gradient: { repeating: true, stops: ['#f00', '#00f'] },
    });
  }
  const t0 = Date.now();
  const batcher = new RenderBatcher();
  const out = batcher.batch(specs);
  const elapsed = Date.now() - t0;
  // M923 R2: the 2000 stroked glyph specs each split into [hollow
  // stroke, fill]; the 2000 gradient specs stay single. 6000 instances,
  // still one linear pass.
  assert.equal(out.count, 6000);
  assert.ok(elapsed < 3000, `4000-spec batch took ${elapsed}ms (quadratic suspected)`);
});
