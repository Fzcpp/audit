import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import * as tmMod from '../../src/air-texture/texture-manager.mjs';
import {
  createTextureManager,
  createTextureQuadDrawer,
  getMissingTextureQuadMethods,
} from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/air-texture/texture-manager.mjs';

const EXPECTED_EXPORTS = [
  'TEXTURE_QUAD_FRAGMENT_SHADER',
  'TEXTURE_QUAD_REQUIRED_METHODS',
  'TEXTURE_QUAD_VERTEX_SHADER',
  'createTextureManager',
  'createTextureQuadDrawer',
  'getMissingTextureQuadMethods',
];

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature present: ${signature}`);
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function: ${signature}`);
}

function assertCodedCause(code, cause) {
  return (err) => err !== null
    && typeof err === 'object'
    && err instanceof Error
    && err.code === code
    && err.cause === cause;
}

test('ADR-037 BASE_SHA integrity, export key/arity parity, pure LF, zero node: imports and catch cleanup', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const currentSource = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');

  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(/(?:from|import)\s*\(?\s*['"]node:/.test(currentSource), false, 'zero node: imports in target src');
  assert.deepEqual(Object.keys(tmMod).sort(), EXPECTED_EXPORTS, 'export keys unchanged');
  assert.equal(createTextureManager.length, 0);
  assert.equal(getMissingTextureQuadMethods.length, 1);
  assert.equal(createTextureQuadDrawer.length, 0);

  const changedSignatures = [
    'function trackedRead(',
    'function describeValue(',
    'function readOption(',
    'function safeNumber(',
    'function safeLowerString(',
    'function readHintField(',
    'function readPagePixels(',
  ];
  for (const sig of changedSignatures) {
    const currentFn = extractFunction(currentSource, sig);
    const baseFn = extractFunction(baseSource, sig);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(baseFn), `${sig} changed vs BASE_SHA`);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(`${currentFn}\n`), '1-char mutation changes sha256');
    for (const match of currentFn.matchAll(/catch\s*\([^)]*\)\s*\{([\s\S]*?)\}/g)) {
      assert.ok(match[1].includes('throw'), `${sig} catch rethrows or wraps`);
      assert.equal(/\breturn\b/.test(match[1]), false, `${sig} catch never returns fallback`);
    }
  }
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
    VIEWPORT: 0x0ba2,
    SCISSOR_BOX: 0x0c10,
    BLEND_SRC_RGB: 0x80c9,
    BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80cb,
    BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009,
    BLEND_EQUATION_ALPHA: 0x883d,
    BLEND: 0x0be2,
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
