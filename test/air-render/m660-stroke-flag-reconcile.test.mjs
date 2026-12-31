import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMockGL2 } from './mock-gl.mjs';
import {
  RenderBatcher,
  createInstanceFields,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueCoreProvider = getValueCoreAdapterProvider();
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_BORDER = INSTANCE_ATTRIBS.find((a) => a.name === 'aBorderColor').offsetFloats;

const STROKE_BIT = INSTANCE_FLAGS.GLYPH_STROKE;
const SHADOW_BITS = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW;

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

function hasStroke(f) { return (f.aParams[3] & STROKE_BIT) !== 0; }

test('M660: raw GLYPH_STROKE bit with no stroke payload is cleared, slots untouched', () => {
  const bare = createInstanceFields(glyphSpec({ flags: STROKE_BIT }));
  assert.equal(hasStroke(bare), false, 'bit-only spec must not enter the shader stroke branch');
  assert.deepEqual(bare.aExtra, [0, 0, 0, 0]);
  assert.deepEqual(bare.aBorderColor, [0, 0, 0, 0]);

  // A pre-packed-looking aExtra without a border color is still incomplete.
  const noBorder = createInstanceFields(glyphSpec({ flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0] }));
  assert.equal(hasStroke(noBorder), false);
  assert.deepEqual(noBorder.aExtra, [2, 1.5, 0, 0], 'slots stay byte-identical when the bit is cleared');

  // Transparent border color: the canonical "not a stroke" sentinel.
  const transparent = createInstanceFields(glyphSpec({
    flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0], borderColor: [1, 0, 0, 0],
  }));
  assert.equal(hasStroke(transparent), false);

  // Teeth: faint-but-visible alpha keeps a complete packing.
  const faint = createInstanceFields(glyphSpec({
    flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0], borderColor: [1, 0, 0, 0.01],
  }));
  assert.equal(hasStroke(faint), true);
});

test('M660: raw bit combined with a rejected stroke spec is cleared (M629/M643 parity)', () => {
  const rejected = [
    { textStroke: { width: 2, color: 'not-a-color' } },
    { textStroke: { width: 2, color: [1, 0, 0, 0] } },
    { textStroke: { width: 0, color: [1, 0, 0, 1] } },
    { strokeWidth: 2, strokeColor: [1, 0, 0, 0] },
  ];
  for (const extra of rejected) {
    const f = createInstanceFields(glyphSpec({ flags: STROKE_BIT, ...extra }));
    assert.equal(hasStroke(f), false, `rejected spec must clear the raw bit: ${JSON.stringify(extra)}`);
    assert.deepEqual(f.aExtra, [0, 0, 0, 0]);
    assert.deepEqual(f.aBorderColor, [0, 0, 0, 0]);
  }
});

test('M660: shadow + stroke bits together resolve to shadow-only, slots intact', () => {
  const packed = createInstanceFields(glyphSpec({
    flags: INSTANCE_FLAGS.OUTER_SHADOW | STROKE_BIT,
    aExtra: [4, 1, 2, 3],
    borderColor: [1, 0, 0, 1],
  }));
  assert.equal(packed.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(hasStroke(packed), false, 'one slot set cannot encode shadow and stroke');
  assert.deepEqual(packed.aExtra, [4, 1, 2, 3], 'shadow encoding preserved verbatim');

  const withSpec = createInstanceFields(glyphSpec({
    flags: INSTANCE_FLAGS.INSET_SHADOW | STROKE_BIT,
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  }));
  assert.equal(withSpec.aParams[3] & INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.INSET_SHADOW);
  assert.equal(hasStroke(withSpec), false, 'even a valid spec loses to a raw shadow bit (M643 R2)');

  const shadowForm = createInstanceFields(glyphSpec({
    flags: INSTANCE_FLAGS.OUTER_SHADOW | STROKE_BIT,
    blur: 4, spread: 1, offsetX: 2, offsetY: 3,
  }));
  assert.equal(hasStroke(shadowForm), false);
  assert.deepEqual(shadowForm.aExtra, [4, 1, 2, 3]);
});

test('M660: raw bit on non-GLYPH kinds is cleared without touching slots', () => {
  const tex = createInstanceFields({
    kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 10, 10], color: [1, 1, 1, 1],
    flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0], borderColor: [1, 0, 0, 1],
  });
  assert.equal(hasStroke(tex), false, 'GLYPH_STROKE is GLYPH-only by contract');
  assert.deepEqual(tex.aExtra, [2, 1.5, 0, 0]);

  const box = createInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1],
    flags: STROKE_BIT, borderWidth: 3, borderColor: [0, 1, 0, 1],
  });
  assert.equal(hasStroke(box), false);
  assert.deepEqual(box.aExtra, [3, 0, 0, 0], 'BOX border encoding preserved');
  assert.deepEqual(box.aBorderColor, [0, 1, 0, 1]);
});

test('M660: complete pre-packed stroke encodings survive reconciliation byte-identically', () => {
  const named = createInstanceFields(glyphSpec({
    flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0], borderColor: [1, 0, 0, 1],
  }));
  assert.equal(hasStroke(named), true);
  assert.deepEqual(named.aExtra, [2, 1.5, 0, 0]);
  assert.deepEqual(named.aBorderColor, [1, 0, 0, 1]);

  const fromFields = createInstanceFields({
    rect: [0, 0, 10, 10], color: [1, 1, 1, 1],
    aParams: [RENDER_KIND.GLYPH, 0, -1, STROKE_BIT],
    aExtra: [2, 1.5, 0, 0], aBorderColor: [1, 0, 0, 1],
  });
  assert.equal(hasStroke(fromFields), true);
  assert.deepEqual(fromFields.aExtra, [2, 1.5, 0, 0]);
  assert.deepEqual(fromFields.aBorderColor, [1, 0, 0, 1]);

  const inner = createInstanceFields(glyphSpec({
    fields: { flags: STROKE_BIT, aExtra: [2, 1.5, 0, 0], aBorderColor: [1, 0, 0, 1] },
  }));
  assert.equal(hasStroke(inner), true, 'inner fields-form packing also survives');

  // A valid descriptive spec still wins over a zeroed explicit aExtra (pre-existing M613 rule).
  const specWins = createInstanceFields(glyphSpec({
    flags: STROKE_BIT, aExtra: [0, 0, 0, 0],
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  }));
  assert.equal(hasStroke(specWins), true);
  assert.deepEqual(specWins.aExtra, [2, 1.0, 0, 0]); // M820 narrowed default
});

test('M660: specs without the raw bit are untouched (legacy parity)', () => {
  const legacy = createInstanceFields(glyphSpec({}));
  assert.equal(legacy.aParams[3], 0);
  assert.deepEqual(legacy.aExtra, [0, 0, 0, 0]);

  const boxBorder = createInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1],
    borderWidth: 3, borderColor: [0, 1, 0, 1],
  });
  assert.equal(boxBorder.aParams[3], 0);
  assert.deepEqual(boxBorder.aExtra, [3, 0, 0, 0]);

  const specOnly = createInstanceFields(glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } }));
  assert.equal(hasStroke(specOnly), true, 'descriptive-spec path unchanged');

  assert.equal((INSTANCE_FLAGS_KNOWN_MASK & STROKE_BIT), STROKE_BIT);
  assert.equal(STROKE_BIT, 64);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & (SHADOW_BITS | STROKE_BIT), SHADOW_BITS | STROKE_BIT);
});

test('M660 shader contract: stroke branch requires GLYPH kind, shadow branches precede it', () => {
  const strokeArm = 'kind == KIND_GLYPH && (flags & FLAG_GLYPH_STROKE) != 0';
  assert.ok(MAIN_FRAGMENT_SHADER.includes(strokeArm), 'stroke arm is GLYPH-kind gated');
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_GLYPH_STROKE = ${STROKE_BIT};`));
  const outerIdx = MAIN_FRAGMENT_SHADER.indexOf('FLAG_OUTER_SHADOW) != 0');
  const insetIdx = MAIN_FRAGMENT_SHADER.indexOf('FLAG_INSET_SHADOW) != 0');
  const strokeIdx = MAIN_FRAGMENT_SHADER.indexOf(strokeArm);
  assert.ok(outerIdx >= 0 && insetIdx >= 0 && strokeIdx > insetIdx && insetIdx > outerIdx,
    'shadow branches stay ahead of the stroke branch (slot-sharing contract)');
  // The width slot drives the contour band half-width: with the reconciled bit cleared this
  // arm is unreachable for zero-payload instances.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float halfW = strokeW * 0.5;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0);'));
});

test('M660 renderer (mock-GL): reconciled instances upload with order and batches intact', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex = gl.createTexture();
  const batcher = new RenderBatcher();
  // Paint order: bare-raw-bit glyph, valid-spec glyph, valid pre-packed glyph.
  // All clear/reconcile at pack time; same page/program must stay one draw in order.
  const out = batcher.batch([
    glyphSpec({ flags: STROKE_BIT }),
    glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } }),
    glyphSpec({ flags: STROKE_BIT, aExtra: [3, 1.5, 0, 0], borderColor: [0, 1, 0, 1] }),
  ]);
  r.beginFrame();
  gl.clearCallLog();
  const stats = r.drawPlan({ ...out, textures: [tex] });
  r.endFrame();
  // M923 R2 (rev-m923-rc07 P2-2): the spec-built stroked glyph expands to
  // [hollow stroke copy, fill], so the frame uploads 4 instances:
  // bare-raw (reconciled), stroke copy, fill, pre-packed.
  assert.equal(stats.instanceCount, 4);
  assert.equal(stats.drawCalls, 1, 'same-page instances keep one instanced draw (paint order preserved)');
  const uploadedView = gl.callsOf('bufferSubData').map((c) => c[2]).find((v) => v && v.byteLength >= 4 * INSTANCE_STRIDE_FLOATS * 4);
  assert.ok(uploadedView, 'instance buffer uploaded');
  const uploaded = uploadedView instanceof Float32Array
    ? uploadedView
    : new Float32Array(uploadedView.buffer, uploadedView.byteOffset, uploadedView.byteLength >>> 2);
  const flagsAt = (i) => Math.round(uploaded[i * INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]);
  assert.equal(flagsAt(0) & STROKE_BIT, 0, 'bare raw bit cleared at pack time');
  assert.equal(flagsAt(1) & STROKE_BIT, STROKE_BIT, 'hollow stroke copy carries the stroke');
  assert.equal(flagsAt(2) & STROKE_BIT, STROKE_BIT, 'fill keeps spec-built stroke intact');
  assert.equal(flagsAt(3) & STROKE_BIT, STROKE_BIT, 'pre-packed stroke intact');
  assert.equal(uploaded[1 * INSTANCE_STRIDE_FLOATS + OFF_EXTRA], 2);
  assert.equal(uploaded[2 * INSTANCE_STRIDE_FLOATS + OFF_EXTRA], 2);
  assert.equal(uploaded[3 * INSTANCE_STRIDE_FLOATS + OFF_EXTRA], 3);
  assert.deepEqual(
    [uploaded[3 * INSTANCE_STRIDE_FLOATS + OFF_BORDER], uploaded[3 * INSTANCE_STRIDE_FLOATS + OFF_BORDER + 1]],
    [0, 1],
  );
  r.dispose();
});

test('M660 source hygiene: guard lives in batch.mjs after the stroke block, LF, no node: imports', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '../../src/air-render/batch.mjs'), 'utf8');
  assert.ok(!src.includes('\r'), 'batch.mjs stays LF');
  assert.ok(!/^import[^;]*node:/m.test(src), 'no node: imports in air-render sources');
  const blockIdx = src.indexOf("if (kind === RENDER_KIND.GLYPH) {");
  const guardIdx = src.indexOf('M660 pack-time reconciliation');
  assert.ok(blockIdx >= 0 && guardIdx > blockIdx, 'guard runs after the descriptive stroke block');
  assert.ok(src.includes('flags &= ~INSTANCE_FLAGS.GLYPH_STROKE;'), 'reconciliation clears only the bit');
  assert.ok(src.includes('fields.aParams = [kind, texPage, auxHandle, flags];'), 'single flags writeback unchanged');
});

test('M660 perf: 1000 raw-bit glyphs reconcile in linear time', () => {
  const specs = [];
  for (let i = 0; i < 1000; i += 1) {
    specs.push(glyphSpec({ flags: STROKE_BIT }));
  }
  const t0 = Date.now();
  const out = new RenderBatcher().batch(specs);
  const elapsed = Date.now() - t0;
  assert.equal(out.count, 1000);
  assert.ok(elapsed < 2000, `1000-instance reconcile took ${elapsed}ms (quadratic suspected)`);
  const off = INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3;
  assert.equal(Math.round(out.instances[off]) & STROKE_BIT, 0);
});
