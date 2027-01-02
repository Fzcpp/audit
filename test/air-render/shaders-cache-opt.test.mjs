import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import * as current from '../../src/air-render/shaders.mjs';
import { compileShaderProgram } from '../../src/air-render/renderer.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';

function loadBaseline() {
  const raw = execFileSync(
    'git',
    ['show', `${BASELINE_SHA}:src/air-render/shaders.mjs`],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  const layoutUrl = new URL('../../src/air-contracts/instance-layout.mjs', import.meta.url).href;
  const source = raw.replaceAll("'../air-contracts/instance-layout.mjs'", `'${layoutUrl}'`);
  assert.notEqual(source, raw, 'baseline relative import rewritten to absolute file URL');
  const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  return import(url);
}

const baselinePromise = loadBaseline();

function assertExact(actual, expected, label) {
  if (typeof expected === 'number') {
    assert.ok(Object.is(actual, expected), `${label}: expected ${expected}, got ${actual}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${label}: expected array, got ${typeof actual}`);
    assert.equal(actual.length, expected.length, `${label}: length differs`);
    for (let i = 0; i < expected.length; i += 1) assertExact(actual[i], expected[i], `${label}[${i}]`);
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual), Object.keys(expected), `${label}: keys differ`);
    for (const key of Object.keys(expected)) assertExact(actual[key], expected[key], `${label}.${key}`);
    return;
  }
  assert.equal(actual, expected, label);
}

function callExact(fnCur, fnBase, args, label) {
  let baseResult;
  let baseThrew = false;
  let baseError = null;
  try {
    baseResult = fnBase(...args);
  } catch (err) {
    baseThrew = true;
    baseError = err;
  }
  if (baseThrew) {
    assert.throws(() => fnCur(...args), (err) => {
      assert.equal(err.constructor, baseError.constructor, `${label}: error class`);
      assert.equal(err.message, baseError.message, `${label}: error message`);
      return true;
    });
    return undefined;
  }
  const curResult = fnCur(...args);
  assertExact(curResult, baseResult, label);
  return curResult;
}

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function makeMockGl({ failCompileLabel = null, failLink = false } = {}) {
  const calls = [];
  const sources = new Map();
  let shaderSeq = 0;
  let programSeq = 0;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    createVertexArray() { return {}; },
    bindVertexArray() {},
    vertexAttribDivisor() {},
    texStorage2D() {},
    drawArraysInstanced() {},
    createShader(type) {
      shaderSeq += 1;
      const shader = { kind: 'shader', id: shaderSeq, type };
      calls.push(['createShader', type, shader.id]);
      return shader;
    },
    shaderSource(shader, source) {
      sources.set(shader.id, source);
      calls.push(['shaderSource', shader.id, source]);
    },
    compileShader(shader) {
      calls.push(['compileShader', shader.id]);
    },
    getShaderParameter(shader, pname) {
      calls.push(['getShaderParameter', shader.id, pname]);
      if (pname !== gl.COMPILE_STATUS) return true;
      const label = shader.type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
      return label !== failCompileLabel;
    },
    getShaderInfoLog(shader) {
      calls.push(['getShaderInfoLog', shader.id]);
      return `mock compile log shader ${shader.id}`;
    },
    deleteShader(shader) {
      calls.push(['deleteShader', shader && shader.id]);
    },
    createProgram() {
      programSeq += 1;
      const program = { kind: 'program', id: programSeq };
      calls.push(['createProgram', program.id]);
      return program;
    },
    attachShader(program, shader) {
      calls.push(['attachShader', program.id, shader.id]);
    },
    linkProgram(program) {
      calls.push(['linkProgram', program.id]);
    },
    getProgramParameter(program, pname) {
      calls.push(['getProgramParameter', program.id, pname]);
      return pname === gl.LINK_STATUS ? !failLink : true;
    },
    getProgramInfoLog(program) {
      calls.push(['getProgramInfoLog', program.id]);
      return `mock link log program ${program.id}`;
    },
    deleteProgram(program) {
      calls.push(['deleteProgram', program && program.id]);
    },
  };
  return { gl, calls, sources };
}



function variantSources(mod, combo) {
  const { template, defines, dprMode } = combo;
  let vs;
  let fs;
  if (template === 0) {
    vs = mod.MAIN_VERTEX_SHADER;
    fs = mod.MAIN_FRAGMENT_SHADER;
  } else if (template === 1) {
    vs = mod.STENCIL_CLIP_VERTEX_SHADER;
    fs = mod.STENCIL_CLIP_FRAGMENT_SHADER;
  } else if (template === 2) {
    vs = mod.FULLSCREEN_VERTEX_SHADER;
    fs = mod.FULLSCREEN_FRAGMENT_SHADER;
  } else {
    vs = mod.VERTEX_SHADER;
    fs = mod.FRAGMENT_SHADER;
  }
  const prelude = `#define VARIANT_DEFINES ${defines >>> 0}\n#define VARIANT_DPR_MODE ${dprMode}\n`;
  return {
    vertexSource: prelude + vs,
    fragmentSource: prelude + fs,
    baseVertex: vs,
    baseFragment: fs,
  };
}

function variantCacheKey(vertexSource, fragmentSource) {
  return `${vertexSource.length}:${vertexSource}${fragmentSource.length}:${fragmentSource}`;
}

function createKeyedProgramCache(compileFn, keyFn) {
  const cache = new Map();
  return {
    getProgram(gl, vertexSource, fragmentSource) {
      const key = keyFn(vertexSource, fragmentSource);
      if (cache.has(key)) return cache.get(key);
      const program = compileFn(gl, vertexSource, fragmentSource);
      cache.set(key, program);
      return program;
    },
    has(vertexSource, fragmentSource) {
      return cache.has(keyFn(vertexSource, fragmentSource));
    },
    size() {
      return cache.size;
    },
  };
}

test('shaders.mjs exports and all GLSL sources match pinned baseline byte-for-byte', async () => {
  const base = await baselinePromise;
  const curKeys = Object.keys(current).sort();
  const baseKeys = Object.keys(base).sort();
  assert.equal(curKeys.length, baseKeys.length, 'export name count unchanged');
  assert.deepEqual(curKeys, baseKeys, 'export names unchanged');

  let stringCount = 0;
  for (const key of baseKeys) {
    if (typeof base[key] === 'string') {
      stringCount += 1;
      assert.equal(current[key], base[key], `GLSL string ${key} char-equal`);
      assert.ok(Buffer.from(current[key], 'utf8').equals(Buffer.from(base[key], 'utf8')), `GLSL string ${key} byte-equal`);
      assert.equal(
        createHash('sha256').update(current[key], 'utf8').digest('hex'),
        createHash('sha256').update(base[key], 'utf8').digest('hex'),
        `GLSL string ${key} sha256 equal`,
      );
    } else if (typeof base[key] === 'function') {
      assert.equal(typeof current[key], 'function', `function export ${key}`);
    } else if (key === 'MAIN_SHADER_SOURCES' || key === 'SHADER_SOURCES' || key === 'FULLSCREEN_SHADER_SOURCES' || key === 'FULLSCREEN_PASS_SOURCES') {
      assert.deepEqual(current[key], base[key], `source bundle ${key}`);
      assert.ok(Object.isFrozen(current[key]), `${key} remains frozen`);
    } else if (typeof base[key] === 'object' && base[key] !== null) {
      assert.deepEqual(current[key], base[key], `object export ${key}`);
      assert.ok(Object.isFrozen(current[key]), `${key} remains frozen`);
    }
  }
  assert.ok(stringCount >= 6, 'all GLSL string exports checked');
  assert.equal(current.VERTEX_SHADER, current.MAIN_VERTEX_SHADER);
  assert.equal(current.FRAGMENT_SHADER, current.MAIN_FRAGMENT_SHADER);
  assert.equal(current.INSTANCE_VERTEX_SHADER, current.MAIN_VERTEX_SHADER);
  assert.equal(current.INSTANCE_FRAGMENT_SHADER, current.MAIN_FRAGMENT_SHADER);
  assert.equal(current.SHADER_SOURCES, current.MAIN_SHADER_SOURCES);
  assert.equal(current.FULLSCREEN_PASS_SOURCES, current.FULLSCREEN_SHADER_SOURCES);
  assert.equal(current.FULLSCREEN_PASS_VERTEX_SHADER, current.FULLSCREEN_VERTEX_SHADER);
  assert.equal(current.FULLSCREEN_PASS_FRAGMENT_SHADER, current.FULLSCREEN_FRAGMENT_SHADER);
  assert.equal(current.sampleGradientStopsCpu, current.sampleGradient);
  assert.ok(current.MAIN_FRAGMENT_SHADER.includes(`FLAG_OUTLINE = ${current.INSTANCE_FLAGS.OUTLINE};`));
  assert.ok(current.MAIN_FRAGMENT_SHADER.includes(`MAX_GRADIENT_STOPS = ${current.GRADIENT_TABLE_LAYOUT.MAX_STOPS};`));
});

test('hundreds of feature combinations: variant key uniqueness, baseline GLSL equality, and cache-hit program identity', async () => {
  const base = await baselinePromise;
  const featureBitList = [
    current.INSTANCE_FLAGS.OUTER_SHADOW,
    current.INSTANCE_FLAGS.INSET_SHADOW,
    current.INSTANCE_FLAGS.ALPHA_FROM_R,
    current.INSTANCE_FLAGS.GRADIENT_REPEAT,
    current.INSTANCE_FLAGS.UV_FLIP_Y,
    current.INSTANCE_FLAGS.GLYPH_RGBA,
    current.INSTANCE_FLAGS.GLYPH_STROKE,
    current.INSTANCE_FLAGS.CLIP_PATH,
    current.INSTANCE_FLAGS.GLYPH_GRADIENT_FILL,
    current.INSTANCE_FLAGS.OUTLINE,
    current.INSTANCE_FLAGS.FORM_CONTROL,
  ];

  const combos = [
    { template: 0, features: 0, dprMode: 1, borderPattern: 'solid', outlineStyle: 0, blend: 0, nodeCount: 12 },
    { template: 0, features: current.INSTANCE_FLAGS_KNOWN_MASK, dprMode: 2, borderPattern: 'dashed', outlineStyle: 8, blend: 1, nodeCount: 12 },
    { template: 1, features: 0, dprMode: 0, borderPattern: 'none', outlineStyle: 0, blend: 0, nodeCount: 0 },
    { template: 2, features: 0, dprMode: 0, borderPattern: 'dotted', outlineStyle: 3, blend: 1, nodeCount: 6 },
  ];
  let seed = 0x9e3779b9;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const patternPool = ['solid', 'dashed', 'dotted', 'DASHED', ' dotted ', 'none', '', 0, 1, 2, 3, 2.5];
  const stylePool = [0, 2, 3, 4, 5, 6, 7, 8];
  while (combos.length < 512) {
    let features = 0;
    const maskBits = nextRand() & 0x7ff;
    for (let b = 0; b < featureBitList.length; b += 1) {
      if (maskBits & (1 << b)) features |= featureBitList[b];
    }
    combos.push({
      template: nextRand() % 4,
      features,
      dprMode: nextRand() % 3,
      borderPattern: patternPool[nextRand() % patternPool.length],
      outlineStyle: stylePool[nextRand() % stylePool.length],
      blend: nextRand() % 2,
      nodeCount: [0, 6, 8, 12, 64][nextRand() % 5],
    });
  }

  const combosWithSources = combos.map((combo) => {
    const borderCode = current.normalizeBorderPattern(combo.borderPattern);
    const borderBase = base.normalizeBorderPattern(combo.borderPattern);
    assert.equal(borderCode, borderBase, 'border pattern normalization matches baseline');
    const defines = (
      ((combo.features & current.INSTANCE_FLAGS_KNOWN_MASK) >>> 0)
      ^ Math.imul(borderCode, 0x9e3779b1)
      ^ Math.imul(combo.outlineStyle, 0x85ebca77)
      ^ Math.imul(combo.blend, 0xc2b2ae3d)
      ^ Math.imul(combo.nodeCount, 0x27d4eb2f)
    ) >>> 0;
    const spec = { ...combo, defines };
    const curSrc = variantSources(current, spec);
    const baseSrc = variantSources(base, spec);
    assert.equal(curSrc.vertexSource, baseSrc.vertexSource, 'variant vertex GLSL char-equal');
    assert.equal(curSrc.fragmentSource, baseSrc.fragmentSource, 'variant fragment GLSL char-equal');
    assert.equal(
      variantCacheKey(curSrc.vertexSource, curSrc.fragmentSource),
      variantCacheKey(baseSrc.vertexSource, baseSrc.fragmentSource),
      'variant cache key matches baseline derivation',
    );
    return { spec, curSrc, baseSrc };
  });

  const curCache = createKeyedProgramCache(compileShaderProgram, variantCacheKey);
  const baseCache = createKeyedProgramCache(compileShaderProgram, variantCacheKey);
  const programToSources = new Map();
  const sourceToProgram = new Map();
  let distinctPrograms = 0;
  let cacheHits = 0;

  for (let i = 0; i < combosWithSources.length; i += 1) {
    const { curSrc, baseSrc } = combosWithSources[i];
    const curMock = makeMockGl();
    const baseMock = makeMockGl();
    const pairKey = variantCacheKey(curSrc.vertexSource, curSrc.fragmentSource);
    const hadKey = curCache.has(curSrc.vertexSource, curSrc.fragmentSource);
    const program = curCache.getProgram(curMock.gl, curSrc.vertexSource, curSrc.fragmentSource);
    const baseProgram = baseCache.getProgram(baseMock.gl, baseSrc.vertexSource, baseSrc.fragmentSource);

    if (!hadKey) {
      distinctPrograms += 1;
      assert.deepEqual(curMock.calls, baseMock.calls, `combo ${i} GL call sequence/count matches baseline`);
      assert.equal(curMock.calls.length, 15, 'compile+link performs expected 15 GL calls');
      const uploaded = curMock.calls.filter((c) => c[0] === 'shaderSource').map((c) => c[2]);
      assert.deepEqual(uploaded, [curSrc.vertexSource, curSrc.fragmentSource], 'uploaded GLSL strings exact');
      assert.equal(program.id, baseProgram.id, 'program ordinal matches baseline for identical miss sequence');
      assert.ok(!sourceToProgram.has(pairKey) || sourceToProgram.get(pairKey) === program);
      sourceToProgram.set(pairKey, program);
    } else {
      cacheHits += 1;
      assert.equal(curMock.calls.length, 0, 'cache hit performs zero GL calls');
      assert.equal(sourceToProgram.get(pairKey), program, 'cache hit returns identical program reference');
    }

    const repeatMock = makeMockGl();
    assert.equal(curCache.getProgram(repeatMock.gl, curSrc.vertexSource, curSrc.fragmentSource), program);
    assert.equal(repeatMock.calls.length, 0);

    if (!programToSources.has(program)) programToSources.set(program, new Set());
    programToSources.get(program).add(pairKey);
  }

  const sharedSrc = combosWithSources[0].curSrc;
  const warmMock = makeMockGl();
  const sharedProgram = curCache.getProgram(warmMock.gl, sharedSrc.vertexSource, sharedSrc.fragmentSource);
  for (let i = 0; i < 200; i += 1) {
    const mock = makeMockGl();
    assert.equal(curCache.getProgram(mock.gl, sharedSrc.vertexSource, sharedSrc.fragmentSource), sharedProgram);
    assert.equal(mock.calls.length, 0, 'explicit repeat loop cache hit does zero GL work');
    cacheHits += 1;
  }
  assert.ok(distinctPrograms >= 4, `expected multiple distinct shader variants, got ${distinctPrograms}`);
  assert.ok(cacheHits > 100, `expected many cache hits, got ${cacheHits}`);
  assert.equal(curCache.size(), baseCache.size(), 'cache size matches baseline');
  assert.equal(curCache.size(), distinctPrograms, 'unique program count matches distinct GLSL pairs');
  assert.equal(programToSources.size, sourceToProgram.size, 'program count equals distinct key count');
  for (const sources of programToSources.values()) {
    assert.equal(sources.size, 1, 'one cached program object is never shared by different GLSL source pairs');
  }

  const distinctGlslPairs = new Set(combosWithSources.map(({ curSrc }) => `${curSrc.vertexSource.length}:${curSrc.vertexSource}|${curSrc.fragmentSource.length}:${curSrc.fragmentSource}`));
  const distinctKeys = new Set(combosWithSources.map(({ curSrc }) => variantCacheKey(curSrc.vertexSource, curSrc.fragmentSource)));
  assert.equal(distinctKeys.size, distinctGlslPairs.size, 'different output GLSL pairs never collide on cache key');
  for (let i = 0; i < combosWithSources.length; i += 1) {
    for (let j = i + 1; j < combosWithSources.length; j += 1) {
      const a = combosWithSources[i].curSrc;
      const b = combosWithSources[j].curSrc;
      if (a.vertexSource !== b.vertexSource || a.fragmentSource !== b.fragmentSource) {
        assert.notEqual(variantCacheKey(a.vertexSource, a.fragmentSource), variantCacheKey(b.vertexSource, b.fragmentSource));
      }
    }
  }
});

test('compileShaderProgram compile and link error paths and GL call sequence match baseline behavior', async () => {
  const base = await baselinePromise;
  for (const scenario of [
    {},
    { failCompileLabel: 'vertex' },
    { failCompileLabel: 'fragment' },
    { failLink: true },
  ]) {
    const curMock = makeMockGl(scenario);
    const baseMock = makeMockGl(scenario);
    let curErr = null;
    let baseErr = null;
    let curProgram = null;
    let baseProgram = null;
    try {
      curProgram = compileShaderProgram(curMock.gl, current.MAIN_VERTEX_SHADER, current.MAIN_FRAGMENT_SHADER);
    } catch (err) {
      curErr = err;
    }
    try {
      baseProgram = compileShaderProgram(baseMock.gl, base.MAIN_VERTEX_SHADER, base.MAIN_FRAGMENT_SHADER);
    } catch (err) {
      baseErr = err;
    }
    if (baseErr) {
      assert.ok(curErr instanceof Error, 'compile/link failure throws Error');
      assert.equal(curErr.message, baseErr.message);
      assert.equal(curErr.infoLog, baseErr.infoLog);
    } else {
      assert.equal(curErr, null);
      assert.ok(curProgram && curProgram.kind === 'program' && baseProgram.kind === 'program');
    }
    assert.deepEqual(curMock.calls, baseMock.calls, 'GL call sequence and counts unchanged');
  }
});

test('clipTableWidthTexelsForMaxPoints matches baseline over boundaries and error inputs', async () => {
  const base = await baselinePromise;
  const inputs = [
    0, 1, 2, 63, 63.1, 63.9, 64, 64.01, 65, 127, 128, 129, 255, 256, 257,
    511, 512, 1023, 1024, 2047, 2048, 4095, 4096, -0, -0.5, -1, 4096.1, 4097,
    NaN, Infinity, -Infinity, '64', '128.2', '', null, undefined, true, false, [], [65],
  ];
  for (const input of inputs) {
    callExact(current.clipTableWidthTexelsForMaxPoints, base.clipTableWidthTexelsForMaxPoints, [input], `clipTableWidth(${String(input)})`);
  }
});

test('normalizeBorderPattern preserves all string/numeric edge cases and cache bounds', async () => {
  const base = await baselinePromise;
  const strings = [
    'dashed', 'dotted', 'solid', 'DASHED', 'DOTTED', 'SOLID', 'Dashed', 'Dotted', 'Solid',
    ' dashed', 'dashed ', ' dashed ', '  DASHED  ', '\tdotted\n', ' solid ', 'none', 'NONE', '',
    'dash', 'dashes', 'solid!', 'toString', 'valueOf', 'hasOwnProperty', 'constructor', '__proto__',
    'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__', '__defineSetter__',
  ];
  for (const s of strings) {
    assert.equal(current.normalizeBorderPattern(s), base.normalizeBorderPattern(s), `pattern ${JSON.stringify(s)}`);
    assert.equal(current.normalizeBorderPattern(s), base.normalizeBorderPattern(s), `cached pattern ${JSON.stringify(s)}`);
  }
  for (let i = 0; i < 700; i += 1) {
    const s = `unknown-${i}`;
    assert.equal(current.normalizeBorderPattern(s), base.normalizeBorderPattern(s), `overflow string ${i}`);
  }
  for (const s of strings) {
    assert.equal(current.normalizeBorderPattern(s), base.normalizeBorderPattern(s), `post-overflow ${s}`);
  }
  const numbers = [0, 1, 2, 3, 4, -1, 1.4, 1.5, 2.2, 2.5, 2.7, 3.49, 3.5, 999, NaN, Infinity, -Infinity, -0];
  for (const n of numbers) {
    assert.equal(current.normalizeBorderPattern(n), base.normalizeBorderPattern(n), `numeric ${n}`);
  }
  for (const other of [null, undefined, true, false, {}, [], Symbol('x')]) {
    assert.equal(current.normalizeBorderPattern(other), base.normalizeBorderPattern(other));
  }
});

test('borderDashPattern and borderDashCoverage match baseline across feature and boundary grid', async () => {
  const base = await baselinePromise;
  const patternInputs = [
    0, 1, 2, 3, 2.2, 2.7, -1, NaN, Infinity,
    'dashed', 'dotted', 'solid', 'DASHED', 'Dotted', ' dotted ', 'none', '', '__proto__', null, undefined, {},
  ];
  const widths = [0, -0, -1, 0.000001, 0.00002, 0.000024, 0.00003, 0.05, 0.5, 1, 1.25, 2, 3.5, 16, NaN, Infinity];
  const arcs = [-100, -3.3, -0.5, -0, 0, 0.1, 0.5, 1, 1.5, 2, 3, 4, 7.999, 8, 13.37, 1000, NaN, Infinity, -Infinity];
  let count = 0;
  for (const p of patternInputs) {
    for (const w of widths) {
      callExact(current.borderDashPattern, base.borderDashPattern, [w, p], `borderDashPattern(${w}, ${String(p)})`);
      for (const a of arcs) {
        callExact(current.borderDashCoverage, base.borderDashCoverage, [a, w, p], `borderDashCoverage(${a}, ${w}, ${String(p)})`);
        count += 1;
      }
    }
  }
  assert.ok(count > 6000, `checked ${count} dash coverage combinations`);
});

test('SDF, radii, perimeter, and slice CPU mirrors match baseline over hundreds of combinations', async () => {
  const base = await baselinePromise;
  const radiiSets = [
    undefined, null, [0, 0, 0, 0], [5, 10, 15, 20], [30, 5, 25, 10],
    new Float32Array([12, 0, 8, 4]), new Float64Array([1.5, 2.5, 3.5, 4.5]),
    [-5, NaN, Infinity, 7], [100, 100, 100, 100], 'bad',
  ];
  const ys = [undefined, null, [4, 8, 12, 16], new Float32Array([9, 3, 11, 2]), [-2, 0, NaN, 6], 'bad'];
  const coords = [-50, -10, -0.1, 0, 0.1, 10, 50, NaN, Infinity];
  const halves = [[0, 0], [10, 5], [50, 30], [-4, -8], [NaN, 10], [20, 20]];
  let checked = 0;
  for (const rx of radiiSets) {
    for (const ry of ys) {
      for (let i = 0; i < coords.length; i += 3) {
        for (const [hw, hh] of halves) {
          const px = coords[i];
          const py = coords[(i + 1) % coords.length];
          callExact(current.cornerRadiiAtPx, base.cornerRadiiAtPx, [px, py, rx, ry], 'cornerRadiiAtPx');
          callExact(current.sdEllipticalRoundedBoxPx, base.sdEllipticalRoundedBoxPx, [px, py, hw, hh, rx, ry], 'sdEllipticalRoundedBoxPx');
          callExact(current.boxCoveragePx, base.boxCoveragePx, [px, py, hw, hh, rx, ry], 'boxCoveragePx');
          callExact(current.roundedBoxSliceBoundsPx, base.roundedBoxSliceBoundsPx, [py, hw, hh, rx, ry], 'roundedBoxSliceBoundsPx');
          callExact(current.innerEllipticalRadiiPx, base.innerEllipticalRadiiPx, [rx, ry, [Math.abs(py) || 0, hw || 0, hh || 0, 2]], 'innerEllipticalRadiiPx');
          callExact(current.borderPerimeterS, base.borderPerimeterS, [px, py, hw, hh, rx, ry], 'borderPerimeterS');
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked >= 300, `checked ${checked} geometry combinations`);
});

test('gradient, angle, and shadow Gaussian mirrors match baseline with fresh result arrays', async () => {
  const base = await baselinePromise;
  const nums = [-10, -1, -0, 0, 1e-5, 0.25, 0.5, 1, 3.3, 180, 360, NaN, Infinity, -Infinity];
  for (const a of nums) {
    for (const b of nums) {
      callExact(current.conicGradientT, base.conicGradientT, [a, b, a * 3], 'conicGradientT');
      callExact(current.quarterEllipseArcPx, base.quarterEllipseArcPx, [a, b], 'quarterEllipseArcPx');
      callExact(current.erfcApprox, base.erfcApprox, [a], 'erfcApprox');
      callExact(current.gaussianTail, base.gaussianTail, [a, b], 'gaussianTail');
    }
  }
  for (const rx of [0, 0.00001, 0.1, 5, 50, NaN]) {
    for (const ry of [0, 0.00005, 0.2, 8, 40, NaN]) {
      for (const x of [-20, 0, 15, NaN]) {
        callExact(current.radialGradientT, base.radialGradientT, [x, x * 0.7, 3, -4, rx, ry], 'radialGradientT');
      }
    }
  }

  const sigmas = [0, 0.05, 0.051, 0.5, 2, 8, -1, NaN];
  for (const sigma of sigmas) {
    for (const [hw, hh] of [[10, 6], [50, 30], [0, 0], [5, 40]]) {
      for (const [px, py] of [[0, 0], [3, -2], [-20, 15], [100, 0], [NaN, 5]]) {
        callExact(
          current.roundedBoxGaussianCoveragePx,
          base.roundedBoxGaussianCoveragePx,
          [px, py, hw, hh, [4, 6, 2, 8], [3, 5, 7, 1], sigma],
          'roundedBoxGaussianCoveragePx',
        );
      }
    }
  }

  const stopLists = [
    [],
    null,
    undefined,
    [{ pos: 0.25, color: [1, 0.5, 0.25, 0.5] }],
    [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 0.5] }],
    [{ pos: 0.5, color: [1, 1, 1, 1] }, { pos: 0.5, color: [0, 0, 0, 1] }, { pos: 1, color: [0, 0, 0, 1] }],
    [{ pos: 0.8, color: [1, 0, 0, 1] }, { pos: 0.2, color: [0, 1, 0, 1] }, { pos: 0.2, color: [0, 0, 1, 1] }],
    [{ pos: 0, color: [Number.NaN, Infinity, 0.5, 1] }, { pos: Number.NaN, color: null }, { color: [1, 1, 1, 1] }],
    Array.from({ length: 70 }, (_, i) => ({ offset: i / 69, color: [(i % 7) / 7, (i % 5) / 5, (i % 3) / 3, (i % 11) / 11] })),
  ];
  const ts = [-1, 0, 0.1, 0.25, 0.5, 0.75, 0.99, 1, 2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const stops of stopLists) {
    const snapshot = JSON.stringify(stops ?? null);
    for (const t of ts) {
      const curRes = callExact(current.sampleGradient, base.sampleGradient, [stops, t], 'sampleGradient');
      if (Array.isArray(curRes)) {
        curRes[0] = 999;
        assert.notEqual(current.sampleGradient(stops, t)[0], 999, 'sampleGradient returns fresh array');
      }
    }
    assert.equal(JSON.stringify(stops ?? null), snapshot, 'sampleGradient does not mutate stops');
  }
});

test('GLSL source fingerprints remain pinned to known constants', () => {
  assert.equal(current.MAIN_VERTEX_SHADER.length, 2192);
  assert.equal(fnv1a32(current.MAIN_VERTEX_SHADER), 0xb5a9e5de);
  assert.equal(current.MAIN_FRAGMENT_SHADER.length, 39881);
  assert.equal(fnv1a32(current.MAIN_FRAGMENT_SHADER), 0x51e99144);
});
