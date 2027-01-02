import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

import * as ns from '../../src/gpu-uploader/renderer-stats.mjs';
import { instrumentGL, createRendererStats, wrapGLStats } from '../../src/gpu-uploader/renderer-stats.mjs';
import { createMockGL } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/gpu-uploader/renderer-stats.mjs';
const MODULE_URL = new URL(`../../${MODULE_REL}`, import.meta.url);

function sliceFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `signature present: ${signature}`);
  const open = source.indexOf('{', start);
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

function catchBlocks(source) {
  const blocks = [];
  const re = /\bcatch\b/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    let cursor = match.index + 'catch'.length;
    while (/\s/.test(source[cursor])) cursor += 1;
    if (source[cursor] === '(') {
      const closeParen = source.indexOf(')', cursor);
      assert.ok(closeParen > cursor, 'catch parameter list closed');
      cursor = closeParen + 1;
      while (/\s/.test(source[cursor])) cursor += 1;
    }
    assert.equal(source[cursor], '{', 'catch must open a block');
    const openBrace = cursor;
    let depth = 0;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          blocks.push(source.slice(openBrace + 1, i));
          break;
        }
      }
    }
  }
  return blocks;
}

test('BASE_SHA pin, public export/arity parity, pure LF, zero node: imports, and zero swallow catches', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const resolved = execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim();
  assert.equal(resolved, BASE_SHA);

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const baseCatches = catchBlocks(baseSource);
  assert.ok(baseCatches.length >= 6, 'BASE_SHA contained swallow catches');
  assert.ok(baseCatches.some((body) => !body.includes('throw')), 'BASE_SHA had non-rethrowing catch legs');
  assert.ok(baseSource.includes('wrappedInPlace'), 'BASE_SHA fell back to proxy interception when defineProperty failed');
  assert.ok(baseSource.includes('Observer errors must never suppress'), 'BASE_SHA swallowed observer errors');
  assert.ok(sliceFunction(baseSource, 'function toFiniteCount(').includes('return 0;'), 'BASE_SHA toFiniteCount returned 0 fallback');

  const raw = fs.readFileSync(MODULE_URL, 'utf8');
  assert.equal(raw.includes('\r'), false, 'source must be pure LF');
  assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, 'zero node: imports in src');
  assert.equal(/\bcatch\s*\{/.test(raw), false, 'zero parameterless catch blocks');
  const currentCatches = catchBlocks(raw);
  assert.ok(currentCatches.length > 0);
  for (const body of currentCatches) {
    assert.ok(body.includes('throw'), 'every catch block must rethrow or throw a typed error');
  }

  assert.deepEqual(Object.keys(ns).sort(), [
    'AUDIT_UI_SCOPE',
    'COUNTED_METHOD_NAMES',
    'DEFAULT_EXTERNAL_SCOPES',
    'DRAW_METHOD_NAMES',
    'EXTERNAL_THREE_SCOPE',
    'UI_SCOPE',
    'createRendererStats',
    'instrumentGL',
    'wrapGLStats',
  ]);
  assert.equal(instrumentGL.length, 1);
  assert.equal(createRendererStats.length, 1);
  assert.equal(wrapGLStats, instrumentGL);
  assert.equal(wrapGLStats.length, 1);
});

test('mutation negative: throwing onDraw observer throws typed error with cause and never reaches fallback draw path', () => {
  const raw = createMockGL();
  const boom = new Error('onDraw mutation boom');
  let fallbackCalls = 0;
  const fallbackDraw = () => {
    fallbackCalls += 1;
    return raw.drawArrays(0, 0, 3);
  };
  const gl = instrumentGL(raw, {
    onDraw() {
      throw boom;
    },
  });

  assert.throws(
    () => gl.drawArrays(0, 0, 3) ?? fallbackDraw(),
    (err) => {
      assert.equal(err.name, 'RendererStatsError');
      assert.equal(err.code, 'RSTATS_ON_DRAW_FAILED');
      assert.equal(err.cause, boom, 'original observer error is preserved as cause');
      assert.match(err.message, /onDraw mutation boom/);
      return true;
    },
  );
  assert.equal(fallbackCalls, 0, 'fallback draw path must never run');
  assert.equal(raw.callsTo('drawArrays').length, 0, 'underlying raw GL draw must never run after observer failure');
  assert.equal(gl.getFrameStats().drawArrays, 0, 'failed call never records fabricated draw count');
  assert.equal(gl.getCumulativeStats().drawArrays, 0);
});

test('mutation negative: hostile byteLength and BYTES_PER_ELEMENT getters throw typed cause errors without byte fallbacks', () => {
  const calls = [];
  const raw = {
    bufferData(...args) { calls.push(['bufferData', args]); },
    bufferSubData(...args) { calls.push(['bufferSubData', args]); },
  };
  const gl = instrumentGL(raw);
  const byteBoom = new Error('byteLength getter boom');
  const hostileBuf = {};
  Object.defineProperty(hostileBuf, 'byteLength', { get() { throw byteBoom; } });

  let byteFallbacks = 0;
  const fallbackBytes = () => { byteFallbacks += 1; return 0; };
  assert.throws(
    () => gl.bufferData(0x8892, hostileBuf, 0x88e4) ?? fallbackBytes(),
    (err) => {
      assert.equal(err.code, 'RSTATS_SOURCE_BYTES_UNMEASURED');
      assert.equal(err.cause, byteBoom);
      return true;
    },
  );

  const bpeBoom = new Error('BYTES_PER_ELEMENT getter boom');
  const hostileSrc = {};
  Object.defineProperty(hostileSrc, 'BYTES_PER_ELEMENT', { get() { throw bpeBoom; } });
  assert.throws(
    () => gl.bufferSubData(0x8892, 0, hostileSrc, 0, 4),
    (err) => {
      assert.equal(err.code, 'RSTATS_SOURCE_BYTES_UNMEASURED');
      assert.equal(err.cause, bpeBoom);
      return true;
    },
  );

  assert.equal(byteFallbacks, 0, 'byteLength fallback estimator never runs');
  assert.equal(calls.length, 0, 'raw upload methods never invoked on unmeasured byte failure');
  assert.equal(gl.getFrameStats().bufferData, 0);
  assert.equal(gl.getFrameStats().bufferDataBytes, 0);
  assert.equal(gl.getFrameStats().bufferSubDataBytes, 0);
});

test('mutation negative: hostile option getters and Symbol instance counts fail closed instead of default fallbacks', () => {
  const scopeBoom = new Error('defaultScope getter boom');
  const hostileScope = {};
  Object.defineProperty(hostileScope, 'defaultScope', { get() { throw scopeBoom; } });
  const raw1 = createMockGL();
  let optionFallbacks = 0;
  assert.throws(
    () => instrumentGL(raw1, hostileScope) ?? (optionFallbacks += 1, instrumentGL(raw1)),
    (err) => {
      assert.equal(err.code, 'RSTATS_INVALID_OPTIONS');
      assert.equal(err.cause, scopeBoom);
      return true;
    },
  );
  assert.equal(optionFallbacks, 0);
  assert.equal(typeof raw1.drawArrays, 'function');

  const onDrawBoom = new Error('onDraw getter boom');
  const hostileOnDraw = {};
  Object.defineProperty(hostileOnDraw, 'onDraw', { get() { throw onDrawBoom; } });
  assert.throws(() => instrumentGL(createMockGL(), hostileOnDraw), (err) => {
    assert.equal(err.code, 'RSTATS_INVALID_OPTIONS');
    assert.equal(err.cause, onDrawBoom);
    return true;
  });

  const raw2 = createMockGL();
  const gl2 = instrumentGL(raw2);
  assert.throws(() => gl2.drawArraysInstanced(0, 0, 4, Symbol('instances')), (err) => {
    assert.equal(err.code, 'RSTATS_INVALID_COUNT');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
  assert.equal(raw2.callsTo('drawArraysInstanced').length, 0);
  assert.equal(gl2.getFrameStats().drawCalls, 0);
  assert.equal(gl2.getFrameStats().instancesDrawn, 0);
});

test('mutation negative: non-redefinable gl methods throw RSTATS_GL_WRAP_FAILED instead of proxy fallback', () => {
  const raw = createMockGL();
  let proxyFallbackCalls = 0;
  const proxyFallbackWrap = () => {
    proxyFallbackCalls += 1;
    return raw.drawArrays(0, 0, 3);
  };
  const blocked = new Proxy(raw, {
    defineProperty() {
      return false;
    },
  });
  assert.throws(
    () => instrumentGL(blocked) ?? proxyFallbackWrap(),
    (err) => {
      assert.equal(err.code, 'RSTATS_GL_WRAP_FAILED');
      assert.ok(err.cause instanceof TypeError, 'defineProperty TypeError preserved as cause');
      return true;
    },
  );
  assert.equal(proxyFallbackCalls, 0, 'proxy fallback interception never runs');
  assert.equal(raw.callsTo('drawArrays').length, 0);

  const nonConfigurable = createMockGL();
  Object.defineProperty(nonConfigurable, 'drawElements', {
    configurable: false,
    writable: false,
    value: nonConfigurable.drawElements,
  });
  assert.throws(() => instrumentGL(nonConfigurable), (err) => {
    assert.equal(err.code, 'RSTATS_GL_WRAP_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
});

test('single-path happy contracts hold: scope finally cleanup, exact counters, and fast snapshot/draw hotpath', () => {
  const raw = createMockGL();
  const seen = [];
  const gl = instrumentGL(raw, {
    defaultScope: 'ui',
    onDraw(name, args, scope) { seen.push({ name, args, scope }); },
  });
  assert.equal(gl.getScope(), 'ui');

  const boom = new Error('external frame boom');
  assert.throws(() => gl.markExternalThreeFrame(() => {
    gl.drawElements(raw.TRIANGLES, 36, raw.UNSIGNED_SHORT, 0);
    throw boom;
  }), (err) => err === boom);
  assert.equal(gl.getScope(), 'ui', 'try/finally scope cleanup preserved');

  gl.drawArraysInstanced(0, 0, 4, 2.9);
  gl.bufferData(0x8892, new Float32Array(4), 0x88e4);
  gl.bufferSubData(0x8892, 0, new Float32Array([1, 2]), 0, 2);
  const s = gl.getFrameStats();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.externalDrawCalls, 1);
  assert.equal(s.uiDrawCalls, 1);
  assert.equal(s.instancesDrawn, 2);
  assert.equal(s.bufferDataBytes, 16);
  assert.equal(s.bufferSubDataBytes, 8);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].scope, 'external-three');
  assert.equal(seen[1].scope, 'ui');

  const start = performance.now();
  for (let i = 0; i < 2000; i += 1) {
    gl.drawArrays(0, 0, 3);
  }
  const snapshot = gl.getFrameStats();
  const durationMs = performance.now() - start;
  assert.ok(durationMs < 20000, `hotpath + snapshot duration_ms ${durationMs} must stay < 20000`);
  assert.equal(snapshot.uiDrawCalls, 2001);
  assert.equal(gl.getScope(), 'ui');
});
