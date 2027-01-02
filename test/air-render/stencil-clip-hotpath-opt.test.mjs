import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as currentMod from '../../src/air-render/stencil-clip.mjs';

const SOURCE_URL = new URL('../../src/air-render/stencil-clip.mjs', import.meta.url);

const GL_CONSTANTS = Object.freeze({
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  STENCIL_FUNC: 0x0b92,
  STENCIL_REF: 0x0b97,
  STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94,
  STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96,
  STENCIL_BACK_FUNC: 0x8800,
  STENCIL_BACK_REF: 0x8ca3,
  STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
  STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  SCISSOR_BOX: 0x0c10,
  VIEWPORT: 0x0ba2,
  FRONT: 0x0404,
  BACK: 0x0405,
  KEEP: 0x1e00,
  ZERO: 0,
  REPLACE: 0x1e01,
  INCR: 0x1e02,
  DECR: 0x1e03,
  INVERT: 0x150a,
  INCR_WRAP: 0x8507,
  DECR_WRAP: 0x8508,
  NEVER: 0x0200,
  LESS: 0x0201,
  EQUAL: 0x0202,
  LEQUAL: 0x0203,
  GREATER: 0x0204,
  NOTEQUAL: 0x0205,
  GEQUAL: 0x0206,
  ALWAYS: 0x0207,
  TRIANGLES: 0x0004,
});

const FALLBACK = Object.freeze({ ...GL_CONSTANTS });

function loadBaselineModule() {
  try {
    const source = execFileSync('git', ['show', 'HEAD:src/air-render/stencil-clip.mjs'], {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
    return import(url);
  } catch {
    return null;
  }
}

function snapshotArg(value) {
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (Array.isArray(value)) return value.map(snapshotArg);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = snapshotArg(value[k]);
    return out;
  }
  return value;
}

function createRecordingGl(options = {}) {
  const {
    frozenConstants = false,
    backReadable = true,
    omitOptionalMethods = false,
  } = options;
  const calls = [];
  const enabled = new Set(options.initialEnabled || []);
  const numericParams = new Map();
  const colorMaskState = [true, false, true, false];
  const scissorBox = [3, 4, 100, 200];

  const paramKeys = [
    'STENCIL_FUNC', 'STENCIL_REF', 'STENCIL_VALUE_MASK',
    'STENCIL_FAIL', 'STENCIL_PASS_DEPTH_FAIL', 'STENCIL_PASS_DEPTH_PASS',
    'STENCIL_WRITEMASK',
  ];
  for (const k of paramKeys) numericParams.set(GL_CONSTANTS[k], {
    STENCIL_FUNC: GL_CONSTANTS.ALWAYS,
    STENCIL_REF: 7,
    STENCIL_VALUE_MASK: 0xff,
    STENCIL_FAIL: GL_CONSTANTS.KEEP,
    STENCIL_PASS_DEPTH_FAIL: GL_CONSTANTS.KEEP,
    STENCIL_PASS_DEPTH_PASS: GL_CONSTANTS.KEEP,
    STENCIL_WRITEMASK: 0xff,
  }[k]);
  if (backReadable) {
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_FUNC, GL_CONSTANTS.EQUAL);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_REF, 3);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_VALUE_MASK, 0xf0);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_FAIL, GL_CONSTANTS.KEEP);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_FAIL, GL_CONSTANTS.ZERO);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_PASS_DEPTH_PASS, GL_CONSTANTS.INVERT);
    numericParams.set(GL_CONSTANTS.STENCIL_BACK_WRITEMASK, 0x0f);
  }

  function record(method, argsObj) {
    const entry = { method, argc: argsObj.length, args: [] };
    for (let i = 0; i < argsObj.length; i += 1) entry.args.push(snapshotArg(argsObj[i]));
    calls.push(entry);
  }

  const methods = {
    enable(...args) {
      record('enable', arguments);
      enabled.add(args[0]);
    },
    disable(...args) {
      record('disable', arguments);
      enabled.delete(args[0]);
    },
    colorMask(...args) {
      record('colorMask', arguments);
      for (let i = 0; i < 4 && i < args.length; i += 1) colorMaskState[i] = !!args[i];
    },
    scissor(...args) {
      record('scissor', arguments);
      for (let i = 0; i < 4 && i < args.length; i += 1) scissorBox[i] = args[i];
    },
    stencilMask(...args) {
      record('stencilMask', arguments);
      numericParams.set(GL_CONSTANTS.STENCIL_WRITEMASK, args[0]);
    },
    stencilFunc(...args) {
      record('stencilFunc', arguments);
      numericParams.set(GL_CONSTANTS.STENCIL_FUNC, args[0]);
      numericParams.set(GL_CONSTANTS.STENCIL_REF, args[1]);
      numericParams.set(GL_CONSTANTS.STENCIL_VALUE_MASK, args[2]);
    },
    stencilOp(...args) {
      record('stencilOp', arguments);
      numericParams.set(GL_CONSTANTS.STENCIL_FAIL, args[0]);
      numericParams.set(GL_CONSTANTS.STENCIL_PASS_DEPTH_FAIL, args[1]);
      numericParams.set(GL_CONSTANTS.STENCIL_PASS_DEPTH_PASS, args[2]);
    },
    getParameter(...args) {
      record('getParameter', arguments);
      const pname = args[0];
      if (pname === GL_CONSTANTS.COLOR_WRITEMASK || pname === 0xc23) return colorMaskState.slice();
      if (pname === GL_CONSTANTS.SCISSOR_BOX || pname === 0xc10) return new Int32Array(scissorBox);
      if (numericParams.has(pname)) return numericParams.get(pname);
      return undefined;
    },
    isEnabled(...args) {
      record('isEnabled', arguments);
      return enabled.has(args[0]);
    },
  };

  if (!omitOptionalMethods) {
    methods.stencilFuncSeparate = function stencilFuncSeparate() {
      record('stencilFuncSeparate', arguments);
    };
    methods.stencilMaskSeparate = function stencilMaskSeparate() {
      record('stencilMaskSeparate', arguments);
    };
    methods.stencilOpSeparate = function stencilOpSeparate() {
      record('stencilOpSeparate', arguments);
    };
  }

  const gl = {};
  if (frozenConstants) {
    const descriptors = {};
    for (const [k, v] of Object.entries(GL_CONSTANTS)) {
      descriptors[k] = { value: v, writable: false, configurable: false, enumerable: true };
    }
    Object.defineProperties(gl, descriptors);
  } else {
    for (const [k, v] of Object.entries(GL_CONSTANTS)) gl[k] = v;
  }
  for (const [k, fn] of Object.entries(methods)) gl[k] = fn;

  return {
    gl,
    calls,
    numericParams,
    colorMaskState,
    scissorBox,
    enabled,
  };
}

function summarizeReturn(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(summarizeReturn);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    out[key] = typeof v === 'function' ? `[fn:${key}]` : summarizeReturn(v);
  }
  return out;
}

function runScenario(mod, glOptions, hooksOptions, scenarioFn) {
  const rec = createRecordingGl(glOptions);
  const { gl, calls } = rec;
  const hookTrace = [];
  const hookOptions = { ...hooksOptions };
  if (hookOptions.drawGeometry) {
    const fn = hookOptions.drawGeometry;
    hookOptions.drawGeometry = (vertices, mode) => {
      hookTrace.push({ hook: 'drawGeometry', mode, vertexCount: vertices.length, first: Array.from(vertices.slice(0, 6)) });
      return fn(vertices, mode);
    };
  }
  if (hookOptions.clearStencilBit) {
    const fn = hookOptions.clearStencilBit;
    hookOptions.clearStencilBit = (info) => {
      hookTrace.push({ hook: 'clearStencilBit', level: info.level, bit: info.bit, phase: info.phase, bounds: info.bounds.slice() });
      info.bounds[0] = -12345;
      return fn(info);
    };
  }
  if (hookOptions.setClipScissor) {
    const fn = hookOptions.setClipScissor;
    hookOptions.setClipScissor = (b) => {
      hookTrace.push({ hook: 'setClipScissor', bounds: b.slice() });
      b[0] = -999;
      return fn(b);
    };
  }
  const stack = mod.createStencilClipStack(gl, hookOptions);
  const steps = [];
  const invoke = (label, fn) => {
    const before = calls.length;
    try {
      const result = fn();
      steps.push({ label, ok: true, result: summarizeReturn(result), newCalls: calls.slice(before) });
    } catch (err) {
      steps.push({ label, ok: false, name: err && err.name, code: err && err.code, message: err && err.message, newCalls: calls.slice(before) });
    }
    steps[steps.length - 1].state = summarizeReturn(stack.getState());
    steps[steps.length - 1].activeMask = stack.getActiveMask();
  };
  scenarioFn(stack, gl, invoke, mod, rec);
  return { steps, calls, hookTrace };
}

const RECT_A = Object.freeze({ kind: 'rect', rect: [10, 12, 40, 30] });
const ROUNDED = Object.freeze({ kind: 'rect', rect: [5, 6, 80, 50], radii: [[8, 9], [4, 6], [12, 10], [3, 5]] });
const INSET = Object.freeze({ kind: 'inset', rect: [20, 20, 60, 40], radii: [[5, 5], [0, 0], [6, 7], [2, 2]] });
const CIRCLE = Object.freeze({ kind: 'circle', cx: 50, cy: 60, rx: 18 });
const ELLIPSE = Object.freeze({ kind: 'ellipse', cx: 70, cy: 40, rx: 25, ry: 15 });
const POLY_NZ = Object.freeze({ kind: 'polygon', fillRule: 'nonzero', points: [[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]] });
const POLY_EO = Object.freeze({ kind: 'polygon', fillRule: 'evenodd', points: [[0, 0], [40, 40], [40, 0], [0, 40]] });
const EXPLICIT_TRI = Object.freeze({ kind: 'polygon', triangles: [[[0, 0], [10, 0], [0, 10]], [[20, 20], [30, 20], [20, 30]]] });

function typicalFlow(stack, gl, invoke, mod, rec) {
  invoke('initial state', () => stack.getState());
  invoke('prepare empty stack', () => {
    const d = stack.prepareForContentDraw();
    const summary = { mode: d.mode, stencilTest: d.stencilTest, func: d.stencilFunc, op: d.stencilOp, bits: d.bits };
    d.restore();
    return summary;
  });
  invoke('push rect A', () => stack.push(RECT_A));
  invoke('prepare content 1', () => {
    const d = stack.prepareForContentDraw();
    const out = { mode: d.mode, ref: d.ref, mask: d.mask, op: d.stencilOp.slice(), bits: d.bits.slice(), depth: d.depth };
    d.restore();
    return out;
  });
  invoke('push rounded', () => stack.push(ROUNDED));
  invoke('push polygon nz', () => stack.push(POLY_NZ));
  invoke('prepare content 3', () => {
    const d = stack.prepareForContentDraw();
    const out = { mode: d.mode, ref: d.ref, bits: d.bits.slice(), activeStencilDepth: d.activeStencilDepth };
    return { out, restoreResult: (d.restore(), 'restored') };
  });
  invoke('push empty', () => stack.pushEmpty([1, 2, 0, 0]));
  invoke('prepare content under empty', () => {
    const d = stack.prepareForContentDraw();
    const out = { mode: d.mode, empty: d.empty, func: d.stencilFunc, ref: d.ref, op: d.stencilOp.slice() };
    d.restore();
    return out;
  });
  invoke('pop empty', () => stack.pop());
  invoke('pop stencil 1', () => stack.pop());
  invoke('pop stencil 2', () => stack.pop());
  invoke('pop stencil 3 -> entry restore', () => stack.pop());
  invoke('pop underflow', () => stack.pop());

  invoke('withClip array', () => stack.withClip([RECT_A, INSET, CIRCLE], (d) => {
    return { mode: d.mode, ref: d.ref, mask: d.mask, bits: d.bits.slice(), depth: d.depth };
  }));
  invoke('withClip single object (non-array)', () => stack.withClip(ELLIPSE, (d) => {
    return { mode: d.mode, ref: d.ref, empty: d.empty };
  }));
  invoke('withClip callback throws', () => stack.withClip([RECT_A, POLY_EO], () => {
    throw new Error('boom-withClip');
  }));
  invoke('withClip empty array rejected before GL', () => stack.withClip([], () => 'never'));

  invoke('drawClipped fresh stack', () => stack.drawClipped(POLY_EO, (d) => {
    gl.colorMask(true, true, false, true);
    return { mode: d.mode, ref: d.ref, triangleOp: d.stencilOp };
  }));
  invoke('drawClipped returned bounds mutation isolation', () => {
    const r = stack.drawClipped(RECT_A, () => 'inner');
    r.bounds[0] = 99999;
    return stack.getState();
  });
  invoke('drawClipped nested path', () => {
    stack.push(RECT_A);
    try {
      return stack.drawClipped(ELLIPSE, (d) => ({ mode: d.mode, bits: d.bits.slice() }));
    } finally {
      stack.pop();
    }
  });
  invoke('drawClipped callback throws restores stack', () => stack.drawClipped(CIRCLE, () => {
    throw new Error('boom-drawClipped');
  }));
  invoke('final clean state', () => {
    assertStackEmpty(stack);
    return { enabled: Array.from(rec.enabled).sort((a, b) => a - b), scissor: rec.scissorBox.slice() };
  });
}

function assertStackEmpty(stack) {
  if (stack.getState().depth !== 0) throw new Error('expected empty stack at end of scenario');
}

test('M927 export surface and browser-safe imports unchanged', () => {
  const expected = [
    'MAX_NESTED_STENCIL_DEPTH',
    'STENCIL_BIT_COUNT',
    'STENCIL_CLIP_ERROR_CODES',
    'STENCIL_CLIP_FILL_RULES',
    'STENCIL_CLIP_PRE_NORMALIZED',
    'STENCIL_CLIP_SHAPE_KINDS',
    'createStencilClipStack',
    'normalizeClipShape',
    'polygonSignedArea',
    'triangulateSimplePolygon',
  ].sort();
  assert.deepEqual(Object.keys(currentMod).sort(), expected);
  const source = readFileSync(SOURCE_URL, 'utf8');
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(/import\s*\(\s*['"]node:/.test(source), false);
});

test('M927 enumOf caches frozen constants and never serves stale values on mutable/accessor/Proxy enums', () => {
  const mod = currentMod;

  // 1. Mutable plain object mock: change gl[key] between frames -> 0 stale reads.
  {
    const { gl, calls } = createRecordingGl({ frozenConstants: false });
    const stack = mod.createStencilClipStack(gl, { drawGeometry: () => {} });
    const customKeys = ['ALWAYS', 'KEEP', 'ZERO', 'INVERT', 'EQUAL', 'NEVER', 'STENCIL_TEST', 'TRIANGLES'];
    for (let round = 0; round < 4; round += 1) {
      const offset = 0x10000 + round * 0x1000;
      for (let i = 0; i < customKeys.length; i += 1) {
        gl[customKeys[i]] = GL_CONSTANTS[customKeys[i]] + offset + i;
      }
      calls.length = 0;
      const r = stack.push(RECT_A);
      assert.equal(r.mode, 'stencil');
      const d = stack.prepareForContentDraw();
      assert.equal(d.stencilFunc, gl.EQUAL);
      assert.deepEqual(d.stencilOp, [gl.KEEP, gl.KEEP, gl.KEEP]);
      d.restore();
      stack.pop();
      const fnCalls = calls.filter((c) => c.method === 'stencilFunc');
      const opCalls = calls.filter((c) => c.method === 'stencilOp');
      assert.ok(fnCalls.length > 0 && opCalls.length > 0);
      // clearBitRegion uses ALWAYS and stencilOp(KEEP, KEEP, ZERO).
      assert.ok(fnCalls.some((c) => c.args[0] === gl.ALWAYS), `round ${round} ALWAYS not stale`);
      assert.ok(opCalls.some((c) => c.args[0] === gl.KEEP && c.args[2] === gl.ZERO), `round ${round} KEEP/ZERO not stale`);
      assert.ok(opCalls.some((c) => c.args[2] === gl.INVERT), `round ${round} INVERT not stale`);
    }
    // Mutable enum explicitly set to undefined/null must use GL_FALLBACK every time.
    gl.ALWAYS = undefined;
    calls.length = 0;
    stack.push(RECT_A);
    assert.ok(calls.some((c) => c.method === 'stencilFunc' && c.args[0] === FALLBACK.ALWAYS));
    stack.pop();
    gl.ALWAYS = 0x77777;
    calls.length = 0;
    stack.push(RECT_A);
    assert.ok(calls.some((c) => c.method === 'stencilFunc' && c.args[0] === 0x77777));
    stack.pop();
  }

  // 2. Prototype getter and own accessor (get/set) must re-read on every call.
  {
    let protoAlways = 0x30101;
    const proto = { get ALWAYS() { return protoAlways; } };
    const { gl, calls } = createRecordingGl({ frozenConstants: false });
    Object.setPrototypeOf(gl, proto);
    delete gl.ALWAYS;
    const stack = mod.createStencilClipStack(gl, { drawGeometry: () => {} });
    stack.push(RECT_A);
    stack.pop();
    protoAlways = 0x30202;
    calls.length = 0;
    stack.push(RECT_A);
    stack.pop();
    assert.ok(calls.some((c) => c.method === 'stencilFunc' && c.args[0] === 0x30202));
    assert.ok(!calls.some((c) => c.method === 'stencilFunc' && c.args[0] === 0x30101));

    let ownNever = 0x40101;
    Object.defineProperty(gl, 'NEVER', { get() { return ownNever; }, configurable: true });
    stack.pushEmpty();
    const d1 = stack.prepareForContentDraw();
    assert.equal(d1.stencilFunc, 0x40101);
    d1.restore();
    stack.pop();
    ownNever = 0x40202;
    stack.pushEmpty();
    const d2 = stack.prepareForContentDraw();
    assert.equal(d2.stencilFunc, 0x40202);
    d2.restore();
    stack.pop();
  }

  // 3. Non-writable but configurable, and non-configurable but writable -> still direct read.
  {
    const { gl, calls } = createRecordingGl({ frozenConstants: false });
    let keepVal = 0x50001;
    Object.defineProperty(gl, 'KEEP', { value: keepVal, writable: false, configurable: true });
    const stack = mod.createStencilClipStack(gl, { drawGeometry: () => {} });
    stack.push(RECT_A);
    stack.pop();
    keepVal = 0x50002;
    Object.defineProperty(gl, 'KEEP', { value: keepVal, writable: false, configurable: true });
    calls.length = 0;
    stack.push(RECT_A);
    stack.pop();
    assert.ok(calls.some((c) => c.method === 'stencilOp' && c.args[0] === 0x50002));

    gl.ZERO = 0x60001;
    Object.defineProperty(gl, 'ZERO', { value: 0x60001, writable: true, configurable: false });
    stack.push(RECT_A);
    stack.pop();
    gl.ZERO = 0x60002;
    calls.length = 0;
    stack.push(RECT_A);
    stack.pop();
    assert.ok(calls.some((c) => c.method === 'stencilOp' && c.args[2] === 0x60002));
  }

  // 4. Proxy over mutable target -> re-read on every call, 0 stale.
  {
    const target = {};
    const { gl: baseGl, calls } = createRecordingGl({ frozenConstants: false });
    Object.assign(target, baseGl);
    let proxyMode = 0;
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === 'ALWAYS' && proxyMode === 1) return 0x70077;
        return Reflect.get(t, prop, receiver);
      },
    });
    const stack = mod.createStencilClipStack(proxy, { drawGeometry: () => {} });
    stack.push(RECT_A);
    stack.pop();
    proxyMode = 1;
    calls.length = 0;
    stack.push(RECT_A);
    stack.pop();
    const maskBuildFuncCalls = calls.filter((c) => c.method === 'stencilFunc' && c.args[1] === 0);
    assert.ok(maskBuildFuncCalls.length >= 2);
    assert.ok(maskBuildFuncCalls.every((c) => c.args[0] === 0x70077));
    target.EQUAL = 0x70088;
    stack.push(RECT_A);
    const d = stack.prepareForContentDraw();
    assert.equal(d.stencilFunc, 0x70088);
    d.restore();
    stack.pop();
  }

  // 5. Frozen immutable own data properties (writable:false, configurable:false):
  //    cached by value — a Proxy counting `get` trap hits proves cache hits occur
  //    while returned values stay exact and equal to baseline behavior.
  {
    const target = createRecordingGl({ frozenConstants: true }).gl;
    let enumGetCount = 0;
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(GL_CONSTANTS, prop)) enumGetCount += 1;
        return Reflect.get(t, prop, receiver);
      },
    });
    const stack = mod.createStencilClipStack(proxy, { drawGeometry: () => {} });
    stack.push(RECT_A);
    stack.pop();
    const afterFirst = enumGetCount;
    for (let i = 0; i < 5; i += 1) {
      stack.push(RECT_A);
      const d = stack.prepareForContentDraw();
      assert.equal(d.stencilFunc, GL_CONSTANTS.EQUAL);
      assert.deepEqual(d.stencilOp, [GL_CONSTANTS.KEEP, GL_CONSTANTS.KEEP, GL_CONSTANTS.KEEP]);
      d.restore();
      stack.pop();
    }
    assert.ok(enumGetCount === afterFirst || enumGetCount - afterFirst < afterFirst,
      `expected immutable enum cache hits to avoid repeated gl[key] reads (first=${afterFirst}, laterDelta=${enumGetCount - afterFirst})`);
  }
});

test('M927 callIf preserves exact argument count, values and `this` binding without rest allocation', () => {
  const { gl, calls } = createRecordingGl({ frozenConstants: false });
  const extraCalls = [];
  const seenThis = [];
  gl.stencilMaskSeparate = function stencilMaskSeparate() {
    seenThis.push(this === gl);
    extraCalls.push({ name: 'stencilMaskSeparate', argc: arguments.length, args: Array.from(arguments) });
  };
  gl.stencilFuncSeparate = function stencilFuncSeparate() {
    seenThis.push(this === gl);
    extraCalls.push({ name: 'stencilFuncSeparate', argc: arguments.length, args: Array.from(arguments) });
  };
  gl.stencilOpSeparate = function stencilOpSeparate() {
    seenThis.push(this === gl);
    extraCalls.push({ name: 'stencilOpSeparate', argc: arguments.length, args: Array.from(arguments) });
  };
  // Non-callable scissor property exercises callIf's typeof fn !== 'function' guard.
  gl.scissor = 12345;

  const rec2 = [];
  gl.enable = function enable() {
    rec2.push({ argc: arguments.length, args: Array.from(arguments) });
  };
  const stack = mod_create(currentMod, gl);
  stack.push(RECT_A);
  stack.pop();
  assert.ok(extraCalls.length > 0, 'back stencil restore paths ran');
  for (const e of extraCalls) {
    if (e.name === 'stencilMaskSeparate') {
      assert.equal(e.argc, 2);
      assert.deepEqual(e.args, [GL_CONSTANTS.BACK, 0x0f]);
    } else if (e.name === 'stencilFuncSeparate') {
      assert.equal(e.argc, 4);
    } else {
      assert.equal(e.name, 'stencilOpSeparate');
      assert.equal(e.argc, 4);
    }
  }
  assert.ok(seenThis.every(Boolean), 'every GL method invoked with receiver === gl');
  for (const e of rec2) assert.equal(e.argc, 1);
  assert.ok(calls.length >= 0);
});

function mod_create(mod, gl) {
  return mod.createStencilClipStack(gl, { drawGeometry: () => {} });
}

test('M927 differential parity vs git HEAD baseline across mutable, frozen and optional-method mock GLs', async (t) => {
  const baseline = await loadBaselineModule();
  if (!baseline) {
    t.skip('git HEAD baseline unavailable in this checkout');
    return;
  }
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baseline).sort());

  const glVariants = [
    ['mutable plain mock with back + hooks', { frozenConstants: false, backReadable: true }, {
      drawGeometry: () => {},
      clearStencilBit: () => {},
      setClipScissor: () => {},
    }],
    ['Object.defineProperties frozen constants mock (default bbox quad)', { frozenConstants: true, backReadable: true }, {
      drawGeometry: () => {},
    }],
    ['mutable mock without back params or separate ops, scissor hook only', { frozenConstants: false, backReadable: false, omitOptionalMethods: true }, {
      drawGeometry: () => {},
      setClipScissor: () => {},
    }],
    ['frozen constants + clearStencilBit + setClipScissor hooks + triangulate override', { frozenConstants: true, backReadable: true }, {
      drawGeometry: () => {},
      clearStencilBit: () => {},
      setClipScissor: () => {},
      triangulate: (points) => baseline.triangulateSimplePolygon(points),
    }],
  ];

  for (const [label, glOpts, hookOpts] of glVariants) {
    await t.test(`typical flows: ${label}`, () => {
      const a = runScenario(baseline, glOpts, hookOpts, typicalFlow);
      const b = runScenario(currentMod, glOpts, hookOpts, typicalFlow);
      assert.deepEqual(b.calls, a.calls, 'GL call sequence (method + arg count + arg snapshot) must match baseline');
      assert.deepEqual(b.steps, a.steps, 'return descriptors and error objects must match baseline');
      assert.deepEqual(b.hookTrace, a.hookTrace, 'hook invocations must match baseline');
    });
  }

  const edgeFlows = [
    ['overflow descriptor maxDepth=2 + interleaved empty', { maxDepth: 2 }, (stack, gl, invoke) => {
      invoke('p1', () => stack.push(RECT_A));
      invoke('p2', () => stack.push(CIRCLE));
      invoke('p3 overflow', () => stack.push(ELLIPSE));
      invoke('prepare during overflow', () => {
        const d = stack.prepareForContentDraw();
        const out = { mode: d.mode, overflow: d.overflow, depth: d.depth, activeStencilDepth: d.activeStencilDepth, bits: d.bits.slice() };
        d.restore();
        return out;
      });
      invoke('empty on top of overflow', () => stack.pushEmpty());
      invoke('pop empty', () => stack.pop());
      invoke('pop overflow', () => stack.pop());
      invoke('drawClipped under 2 active levels overflows descriptor', () => stack.drawClipped(ROUNDED, () => 'should-not-run'));
      invoke('pop p2', () => stack.pop());
      invoke('drawClipped under 1 active level succeeds nested', () => stack.drawClipped(ROUNDED, (d) => ({ bits: d.bits.slice() })));
      invoke('pop p1', () => stack.pop());
    }],
    ['overflow throw mode fails closed without touching GL', { maxDepth: 1, overflowMode: 'throw' }, (stack, gl, invoke) => {
      invoke('p1', () => stack.push(RECT_A));
      invoke('p2 throws typed', () => stack.push(CIRCLE));
      invoke('drawClipped overflow throws typed', () => stack.drawClipped(ELLIPSE, () => {}));
      invoke('pop p1', () => stack.pop());
    }],
    ['pre-normalized symbol shapes and explicit triangles', {}, (stack, gl, invoke, mod) => {
      const pre = mod.normalizeClipShape(RECT_A);
      const shape = { kind: 'rect', rect: [1, 1, 5, 5] };
      Object.defineProperty(shape, mod.STENCIL_CLIP_PRE_NORMALIZED, { value: pre, enumerable: false, configurable: true });
      invoke('pre-normalized push', () => stack.push(shape));
      invoke('explicit triangles withClip', () => stack.withClip([EXPLICIT_TRI, POLY_NZ], (d) => ({ mode: d.mode, bits: d.bits.slice() })));
      invoke('pop pre-normalized', () => stack.pop());
      invoke('invalid shape rejected', () => stack.push({ kind: 'rect', rect: [0, 0, -5, 10] }));
      invoke('pushEmpty invalid bounds rejected', () => stack.pushEmpty([0, 0, -1, 2]));
    }],
  ];

  for (const [label, stackOpts, flow] of edgeFlows) {
    await t.test(`edge flow: ${label}`, () => {
      const hookOpts = { drawGeometry: () => {}, ...stackOpts };
      const a = runScenario(baseline, { frozenConstants: false }, hookOpts, flow);
      const b = runScenario(currentMod, { frozenConstants: false }, hookOpts, flow);
      assert.deepEqual(b.calls, a.calls);
      assert.deepEqual(b.steps, a.steps);
      assert.deepEqual(b.hookTrace, a.hookTrace);
    });
  }

  await t.test('mutable mock differential under changing enum values every frame (baseline also re-reads)', () => {
    const flow = (stack, gl, invoke) => {
      for (let round = 0; round < 5; round += 1) {
        const shift = 0x20000 + round * 0x300;
        invoke(`mutate enums round ${round}`, () => {
          gl.ALWAYS = GL_CONSTANTS.ALWAYS + shift;
          gl.EQUAL = GL_CONSTANTS.EQUAL + shift;
          gl.KEEP = GL_CONSTANTS.KEEP + shift;
          gl.ZERO = GL_CONSTANTS.ZERO + shift;
          gl.INVERT = GL_CONSTANTS.INVERT + shift;
          gl.TRIANGLES = GL_CONSTANTS.TRIANGLES + shift;
          return { round };
        });
        invoke(`drawClipped round ${round}`, () => stack.drawClipped(RECT_A, (d) => ({ ref: d.ref, op: d.stencilOp.slice() })));
      }
    };
    const a = runScenario(baseline, { frozenConstants: false }, { drawGeometry: () => {} }, flow);
    const b = runScenario(currentMod, { frozenConstants: false }, { drawGeometry: () => {} }, flow);
    assert.deepEqual(b.calls, a.calls);
    assert.deepEqual(b.steps, a.steps);
  });
});
