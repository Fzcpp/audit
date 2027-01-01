import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createInstanceFields,
  ensureClipTableGLTexture,
  ensureGradientTableGLTexture,
  expandBoxShadowSpecs,
  expandGlyphTextShadowSpecs,
  expandOutlineSpecs,
  expandPerSideBorderSpecs,
  expandShadowSpecs,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { CLIP_TABLE_WIDTH } from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
}));
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function plainBoxSpec() {
  return {
    kind: 0,
    rect: [2, 4, 20, 10],
    color: [0.2, 0.3, 0.4, 1],
    radius: 3,
  };
}

function makeProtoSpec() {
  const protoTrap = {
    toString() { return 'proto-toString'; },
    valueOf() { return 7; },
    kind: 7,
    rect: [99, 99, 99, 99],
    color: [9, 9, 9, 9],
    aColor: [9, 9, 9, 9],
    radius: 99,
    borderColors: ['#ff0000', '#00ff00', '#0000ff', '#ffffff'],
    borderWidths: 4,
    textShadow: [{ color: '#000000', blur: 2 }],
    textShadows: [{ color: '#000000', blur: 2 }],
    boxShadow: { color: '#000000', blur: 2 },
    boxShadows: [{ color: '#000000', blur: 2 }],
    outline: { width: 2, color: '#000000' },
    outlineWidth: 2,
    textStroke: { width: 1, color: '#000000' },
    strokeWidth: 1,
  };
  const spec = Object.create(protoTrap);
  Object.assign(spec, plainBoxSpec());
  return spec;
}

test('M671 prototype-inherited carrier keys (toString/valueOf/borderColors/textShadow) do not trigger expansion', () => {
  const spec = makeProtoSpec();
  assert.equal(typeof spec.toString, 'function');
  for (const fn of [
    expandShadowSpecs,
    expandPerSideBorderSpecs,
    expandGlyphTextShadowSpecs,
    expandOutlineSpecs,
    expandBoxShadowSpecs,
  ]) {
    const out = fn(spec);
    assert.equal(out.length, 1, `${fn.name} returns identity for own-property-only carriers`);
    assert.equal(out[0], spec);
  }
});

test('M671 own-property picks ignore prototype toString/valueOf and conflicting fields', () => {
  const protoSpec = makeProtoSpec();
  const plain = plainBoxSpec();
  assert.deepEqual(createInstanceFields(protoSpec), createInstanceFields(plain));
  const a = new Float32Array(INSTANCE_STRIDE_FLOATS);
  const b = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(a, 0, protoSpec);
  writeRenderInstance(b, 0, plain);
  assert.deepEqual(Array.from(a), Array.from(b));
});

test('M671 M584 four-side borderColors expansion unchanged', () => {
  const spec = {
    kind: 0,
    role: 'background',
    rect: [0, 0, 10, 10],
    radius: [0, 0, 0, 0],
    color: [0.2, 0.4, 0.6, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 2,
    extra: [2, 0, 0, 0],
    borderColors: ['#ff0000', '#00ff00', '#0000ff', '#ffffff'],
  };
  const expanded = expandShadowSpecs(spec);
  assert.equal(expanded.length, 5);
  const [fill, ...strips] = expanded;
  assert.notEqual(fill, spec);
  assert.equal(fill.borderWidth, 0);
  assert.equal(fill.borderColors, undefined);
  assert.equal(strips.length, 4);
  const stripSignatures = new Set();
  for (const strip of strips) {
    assert.notEqual(strip, spec);
    assert.equal(strip.role, 'per-side-border');
    stripSignatures.add(JSON.stringify(strip));
  }
  assert.equal(stripSignatures.size, 4);

  const transparent = {
    ...spec,
    borderColors: ['rgba(0,0,0,0)', 'rgba(255,0,0,0)', 'rgba(0,0,0,0)', 'rgba(0,0,0,0)'],
  };
  const uniform = expandShadowSpecs(transparent);
  assert.equal(uniform.length, 1);
  assert.equal(uniform[0], transparent);
});

test('M671 table upload queries ACTIVE_TEXTURE once per borrow and restores foreign unit', () => {
  const gl = createMockGL2();
  const priorUnit = 7;
  gl.activeTexture(gl.TEXTURE0 + priorUnit);
  let activeQueries = 0;
  const origGetParameter = gl.getParameter.bind(gl);
  gl.getParameter = (pname) => {
    if (pname === gl.ACTIVE_TEXTURE) activeQueries += 1;
    return origGetParameter(pname);
  };
  const clip = ensureClipTableGLTexture(
    gl,
    { data: new Float32Array(CLIP_TABLE_WIDTH * 4), width: CLIP_TABLE_WIDTH, height: 1, version: 1 },
    {},
  );
  assert.ok(clip.texture);
  assert.equal(activeQueries, 1);
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + priorUnit);
  activeQueries = 0;
  const grad = ensureGradientTableGLTexture(
    gl,
    { data: new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), width: 2, height: 1, version: 1 },
    {},
  );
  assert.ok(grad.texture);
  assert.equal(activeQueries, 1);
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + priorUnit);
});
