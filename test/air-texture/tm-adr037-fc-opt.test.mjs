import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as tmMod from '../../src/air-texture/texture-manager.mjs';
import {
  createTextureManager,
  createTextureQuadDrawer,
  getMissingTextureQuadMethods,
} from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

const EXPECTED_EXPORTS = [
  'TEXTURE_QUAD_FRAGMENT_SHADER',
  'TEXTURE_QUAD_REQUIRED_METHODS',
  'TEXTURE_QUAD_VERTEX_SHADER',
  'createTextureManager',
  'createTextureQuadDrawer',
  'getMissingTextureQuadMethods',
];

const SOURCE_URL = new URL('../../src/air-texture/texture-manager.mjs', import.meta.url);

function assertCodedCause(code, cause) {
  return (err) => err !== null
    && typeof err === 'object'
    && err instanceof Error
    && err.code === code
    && err.cause === cause;
}

test('ADR-037 export surface, arity, pure LF, zero node: imports and self-contained deterministic upload invariants', () => {
  const currentSource = readFileSync(SOURCE_URL, 'utf8');

  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(/(?:from|import)\s*\(?\s*['"]node:/.test(currentSource), false, 'zero node: imports in target src');
  assert.equal(/execFileSync|spawnSync|child_process/.test(currentSource), false, 'zero child_process usage in target src');
  assert.deepEqual(Object.keys(tmMod).sort(), EXPECTED_EXPORTS, 'export keys unchanged');
  assert.equal(createTextureManager.length, 0);
  assert.equal(getMissingTextureQuadMethods.length, 1);
  assert.equal(createTextureQuadDrawer.length, 0);

  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const data = Uint8Array.from({ length: 64 }, (_, i) => i + 1);
  const texId = tm.createTexture({ width: 8, height: 8, format: 'r8', data });
  assert.equal(typeof texId, 'number');
  assert.equal(tm.has(texId), true);
  const info = tm.getTextureInfo(texId);
  assert.equal(info.width, 8);
  assert.equal(info.height, 8);
  assert.equal(info.format, 'r8');

  gl.resetCalls();
  const tight = Uint8Array.from([201, 202, 203, 204]);
  const written = tm.updateSubTexture(texId, { x: 2, y: 3, width: 2, height: 2, data: tight });
  assert.equal(written, 4, '2x2 r8 sub-rect writes exactly 4 bytes');
  const subCalls = gl.callsTo('texSubImage2D');
  assert.equal(subCalls.length, 1, 'immediate partial update issues exactly 1 texSubImage2D, zero fallback full upload');
  assert.deepEqual(Array.from(subCalls[0].args.slice(0, 6)), [GL.TEXTURE_2D, 0, 2, 3, 2, 2]);
  assert.deepEqual(Array.from(subCalls[0].args[8]), [201, 202, 203, 204]);

  gl.resetCalls();
  assert.equal(tm.queueAtlasUpdate(texId, { x: 0, y: 0, w: 2, h: 2, data: Uint8Array.from([9, 8, 7, 6]) }), true);
  assert.equal(tm.hasPendingAtlasUploads(texId), true);
  const flushed = tm.flushAtlasUploads(texId);
  assert.equal(flushed.uploaded, 1);
  assert.equal(flushed.bytes, 4);
  assert.equal(tm.hasPendingAtlasUploads(texId), false, 'successful queue flush drains pending rects');
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  gl.resetCalls();
  const origSub = gl.texSubImage2D;
  let subCallsBeforeFail = 0;
  gl.texSubImage2D = function failOnce(...args) {
    subCallsBeforeFail += 1;
    origSub.apply(gl, args);
    return false;
  };
  assert.throws(() => tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: tight }), /texSubImage2D returned false/);
  assert.equal(subCallsBeforeFail, 1, 'false-return upload never retries or falls back to full-page');
});

test('ADR-037 hostile option getters and coercions fail closed with typed cause and zero fallback upload', () => {
  const glBoom = new Error('options.gl getter boom');
  assert.throws(
    () => createTextureManager({
      get gl() {
        throw glBoom;
      },
    }),
    assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', glBoom),
  );

  const budgetGl = createMockGL();
  const coerceBoom = new TypeError('maxTextureBytes valueOf boom');
  let fallbackToStringCalls = 0;
  const hostileBudget = {
    valueOf() {
      throw coerceBoom;
    },
    toString() {
      fallbackToStringCalls += 1;
      return '4096';
    },
  };
  assert.throws(
    () => createTextureManager({ gl: budgetGl, maxTextureBytes: hostileBudget }),
    assertCodedCause('ERR_AIR_TEXTURE_OPTION_NUMBER', coerceBoom),
  );
  assert.equal(fallbackToStringCalls, 0, 'string-coercion fallback leg never invoked');
  assert.equal(budgetGl.callsTo('createTexture').length, 0);

  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const formatBoom = new Error('format toString boom');
  assert.throws(
    () => tm.createTexture({
      width: 2,
      height: 2,
      key: 'fmt-fallback',
      format: {
        toString() {
          throw formatBoom;
        },
      },
    }),
    assertCodedCause('ERR_AIR_TEXTURE_OPTION_STRING', formatBoom),
  );
  assert.equal(tm.has('fmt-fallback'), false, 'rgba8 format fallback never created a texture');
  assert.equal(gl.callsTo('createTexture').length, 0);

  const hintBoom = new Error('sampling getter boom');
  assert.throws(
    () => tm.createTexture({
      width: 2,
      height: 2,
      key: 'hint-fallback',
      filter: 'linear',
      get sampling() {
        throw hintBoom;
      },
    }),
    assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', hintBoom),
  );
  assert.equal(tm.has('hint-fallback'), false, 'no-hint linear fallback never created a texture');
  assert.equal(gl.callsTo('createTexture').length, 0);

  const lookupBoom = new Error('texId getter boom');
  const hostileLookup = {
    get texId() {
      throw lookupBoom;
    },
  };
  assert.throws(() => tm.has(hostileLookup), assertCodedCause('ERR_AIR_TEXTURE_LOOKUP_READ', lookupBoom));
  assert.throws(() => tm.release(hostileLookup), assertCodedCause('ERR_AIR_TEXTURE_LOOKUP_READ', lookupBoom));
  assert.throws(() => tm.acquire(hostileLookup), assertCodedCause('ERR_AIR_TEXTURE_OPTION_READ', lookupBoom));
  assert.equal(gl.callsTo('deleteTexture').length, 0, 'silent unknown-texture release fallback never ran');
});

test('ADR-037 GL query failure fails closed instead of explicit-bind fallback; upload never runs', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, format: 'r8' });
  gl.resetCalls();

  const queryBoom = new Error('TEXTURE_BINDING_2D query boom');
  const originalGetParameter = gl.getParameter;
  gl.getParameter = function injectedGetParameter(pname) {
    if (pname === 0x8069) throw queryBoom;
    return originalGetParameter.call(this, pname);
  };
  try {
    assert.throws(
      () => tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(7) }),
      assertCodedCause('ERR_AIR_TEXTURE_BINDING_QUERY', queryBoom),
    );
  } finally {
    gl.getParameter = originalGetParameter;
  }

  assert.equal(gl.callsTo('bindTexture').length, 0, 'explicit-bind fallback on unknown query never ran');
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'texSubImage2D never ran after failed binding query');
  assert.equal(tm.getStats().uploads, 0);
});

test('ADR-037 pixelStorei pin failure fails closed with cause and never reaches texSubImage2D or leaks pin counter', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, format: 'r8' });
  gl.resetCalls();

  const pinBoom = new Error('pixelStorei pin boom');
  const originalPixelStorei = gl.pixelStorei;
  let pinCalls = 0;
  gl.pixelStorei = function injectedPixelStorei(...args) {
    pinCalls += 1;
    if (pinCalls === 1) throw pinBoom;
    return originalPixelStorei.apply(this, args);
  };
  try {
    assert.throws(
      () => tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(9) }),
      assertCodedCause('ERR_AIR_TEXTURE_UNPACK_PIN', pinBoom),
    );
  } finally {
    gl.pixelStorei = originalPixelStorei;
  }

  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'upload never reached GL transfer after pin failure');
  assert.equal(pinCalls, 1, 'no silent swallow loop through remaining pin pnames');
  gl.resetCalls();
  assert.equal(
    tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(11) }),
    4,
    'pin counter was decremented on failure so subsequent upload restores normally',
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
});

test('ADR-037 page.getPixels failure and quad restore failure fail closed without fallback or silent recorder catch', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 4, height: 4, format: 'r8' });
  gl.resetCalls();

  const pageBoom = new Error('page.getPixels boom');
  assert.throws(
    () => tm.queueAtlasUpdate(texId, {
      full: true,
      page: {
        getPixels() {
          throw pageBoom;
        },
      },
    }),
    assertCodedCause('ERR_AIR_TEXTURE_PAGE_READ', pageBoom),
  );
  assert.equal(tm.hasPendingAtlasUploads(texId), false, 'failed page read never marks a full dirty fallback');
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'zero-filled fallback upload never ran');

  const restoreBoom = new Error('quad disable restore boom');
  const recorded = [];
  const BLEND_ENUM = 0x0be2;
  const TEX_BINDING_2D = 0x8069;
  const quadGl = {
    ...GL,
    BLEND: BLEND_ENUM,
    TEXTURE_BINDING_2D: TEX_BINDING_2D,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    CURRENT_PROGRAM: 0x8b8d,
    VERTEX_ARRAY_BINDING: 0x85b5,
    ARRAY_BUFFER_BINDING: 0x8894,
    VIEWPORT: 0x0be2,
    SCISSOR_BOX: 0x0c10,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    SCISSOR_TEST: 0x0c11,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    bindAttribLocation() {},
    linkProgram() {},
    getProgramParameter: () => true,
    detachShader() {},
    createVertexArray: () => ({}),
    bindVertexArray() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    getUniformLocation: () => null,
    getParameter(pname) {
      if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0;
      if (pname === TEX_BINDING_2D) return null;
      if (pname === BLEND_ENUM) return false;
      return undefined;
    },
    activeTexture() {},
    bindTexture() {},
    useProgram() {},
    uniform1i() {},
    viewport() {},
    enable() {},
    blendFunc() {},
    blendEquation() {},
    disable(cap) {
      if (cap === BLEND_ENUM) throw restoreBoom;
    },
  };
  const drawer = createTextureQuadDrawer();
  let drawCalls = 0;
  quadGl.drawArrays = () => {
    drawCalls += 1;
  };
  assert.throws(
    () => drawer.draw(quadGl, {
      handle: {},
      unit: 0,
      viewport: [0, 0, 4, 4],
      uvRect: [0, 0, 1, 1],
      opacity: 1,
      blend: true,
      onRestoreError: (err) => recorded.push(err),
    }),
    assertCodedCause('ERR_AIR_TEXTURE_QUAD_STATE_RESTORE', restoreBoom),
  );
  assert.equal(drawCalls, 1, 'quad draw ran before restore failure surfaced');
  assert.deepEqual(recorded, [restoreBoom], 'restore failure reported to onRestoreError callback and rethrown as coded error');
});
