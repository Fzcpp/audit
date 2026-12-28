// M459: wx subpackage factory mountEntries wiring test (pure Node, no simulator/browser).
// Covers: build-wx generated subpackage factory (with engine bundle) lazily requires the
// shared bundle and exposes mountEntries(entries, options) on the factory and createGame;
// mountEntries calls the M454 mountPipeline.createWxMountPipeline, wraps its renderer
// facade with M431 withMountTiming and times renderFrame with the same injected clock
// (record.frameMs is the clock reading, never self-reported); defaults to wx.createCanvas()
// and games/<id>/package.bin AIR1 bytes while canvas/host/bundle/kernelSession/kernelExports/
// clock/log stay injectable; missing canvas/WebGL2/engine pipeline API/bundle/kernel/entries
// and throwing accessors/loggers fail closed with structured error codes and never emit a
// success-shaped mount line; legacy M425/M437/M444 factory exports and the lazy require
// literal stay intact; without an engine bundle the subpackage entry stays byte-identical.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { buildMinimalAir1, buildWxPackage } from '../../tools/wx-build/build-wx.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SUBPACKAGE_ENGINE_REQUIRE = '../../shared/audit-engine.js';
const GAME_ID = 'audit-smoke';

const GL = Object.freeze({
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  DYNAMIC_DRAW: 0x88e8,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  STENCIL_TEST: 0x0b90,
  BLEND: 0x0be2,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  COLOR_BUFFER_BIT: 0x4000,
  TEXTURE0: 0x84c0,
  TEXTURE1: 0x84c1,
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f,
  UNPACK_ALIGNMENT: 0x0cf5,
  RGBA32F: 0x8814,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  SCISSOR_TEST: 0x0c11,
  VENDOR: 0x1f00,
  RENDERER: 0x1f01,
  VERSION: 0x1f02,
  SHADING_LANGUAGE_VERSION: 0x8b8c,
  MAX_TEXTURE_SIZE: 0x0d33,
  MAX_VERTEX_ATTRIBS: 0x8869,
});

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function parseScriptKinds(code, label, { es5Only = false } = {}) {
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  if (es5Only) {
    assert.doesNotThrow(() => parse(code, { ecmaVersion: 5, sourceType: 'script' }), `${label}: must stay ES5-compatible`);
  }
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? token may remain`);
  assert.equal(questionDot, 0, `${label}: no ?. token may remain`);
  assert.deepEqual(scanSourceText(code, label), [], `${label}: must satisfy wx source scan`);
}

function sequenceClock(values) {
  let index = 0;
  const calls = [];
  return {
    now() {
      if (index >= values.length) throw new Error(`fake clock exhausted at reading ${index + 1}`);
      const value = values[index];
      index += 1;
      calls.push(value);
      return value;
    },
    calls,
    remaining: () => values.length - index,
  };
}

function makeSteppingClock(start = 0, step = 1) {
  let current = start;
  const fn = () => {
    const value = current;
    current += step;
    fn.calls.push(value);
    return value;
  };
  fn.calls = [];
  return fn;
}

function makeLogSink() {
  const lines = [];
  const log = (line) => { lines.push(String(line)); };
  log.lines = lines;
  return log;
}

function createConsoleCapture() {
  const events = [];
  return {
    events,
    console: {
      log(...args) { events.push({ level: 'log', text: args.map(String).join(' ') }); },
      error(...args) { events.push({ level: 'error', text: args.map(String).join(' ') }); },
    },
  };
}

function loadBundleExports(bundleSrc) {
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(bundleSrc, sandbox, { filename: 'shared/audit-engine.js' });
  return sandbox.module.exports;
}

function loadSubpackageModule(subSrc, engineProvider, env = {}) {
  const requested = [];
  const sandbox = {
    module: { exports: {} },
    exports: {},
    require(id) {
      requested.push(id);
      return typeof engineProvider === 'function' ? engineProvider(id) : engineProvider;
    },
  };
  if (env.console === null) sandbox.console = undefined;
  else if (env.console !== undefined) sandbox.console = env.console;
  if (env.wx !== undefined) sandbox.wx = env.wx;
  if (env.WXWebAssembly !== undefined) sandbox.WXWebAssembly = env.WXWebAssembly;
  vm.createContext(sandbox);
  vm.runInContext(subSrc, sandbox, { filename: 'games/audit-smoke/game.js' });
  return { requested, factory: sandbox.module.exports, sandbox };
}

let fixtureCache = null;
function getFixture() {
  if (fixtureCache) return fixtureCache;
  withTempDir('audit-wx-mount-pipeline-wiring-', (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: GAME_ID,
      outDir: 'out/real',
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const bundleSrc = fs.readFileSync(path.join(built.outDir, 'shared', 'audit-engine.js'), 'utf8');
    fixtureCache = {
      gate: built.gate,
      buildInfo: built.buildInfo,
      bundleSrc,
      launcherSrc: fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8'),
      subpackageSrc: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'game.js'), 'utf8'),
      engineExports: loadBundleExports(bundleSrc),
    };
  });
  return fixtureCache;
}

function makeSpyEngine(engineExports, order) {
  const spy = {
    calls: [],
    createOptions: [],
    timingOptions: [],
    withMountTiming(options) {
      spy.calls.push('withMountTiming');
      spy.timingOptions.push(options);
      if (order) order.push('withMountTiming:enter');
      const outcome = engineExports.withMountTiming(options);
      if (order) order.push('withMountTiming:return');
      return outcome;
    },
    mountPipeline: {
      createWxMountPipeline(options) {
        spy.calls.push('createWxMountPipeline');
        spy.createOptions.push(options);
        if (order) order.push('createWxMountPipeline');
        return engineExports.mountPipeline.createWxMountPipeline(options);
      },
    },
  };
  return spy;
}

function createFakeGl2(config = {}) {
  const order = config.order || null;
  const calls = [];
  const resources = { shaders: [], programs: [], buffers: [], textures: [], vertexArrays: [] };
  let nextId = 1;
  const throwOn = new Set(config.throwOn || []);
  const parameters = {
    [GL.VERSION]: 'WebGL 2.0 (fake m459)',
    [GL.SHADING_LANGUAGE_VERSION]: 'WebGL GLSL ES 3.00 (fake m459)',
    [GL.VENDOR]: 'Fake Vendor',
    [GL.RENDERER]: 'Fake Renderer',
    [GL.MAX_TEXTURE_SIZE]: 2048,
    [GL.MAX_VERTEX_ATTRIBS]: 16,
  };
  const log = (name, ...args) => {
    const call = { name, args, orderIndex: order ? order.length : calls.length };
    calls.push(call);
    if (order) order.push(`gl:${name}`);
    if (throwOn.has(name)) throw new Error(`fake GL ${name} failed`);
    return call;
  };
  const make = (kind, bucket) => {
    const object = { id: nextId, kind, deleted: false };
    nextId += 1;
    resources[bucket].push(object);
    return object;
  };
  const markDeleted = (object) => {
    if (object) object.deleted = true;
  };
  const gl = {
    ...GL,
    createShader(type) { log('createShader', type); return make('shader', 'shaders'); },
    shaderSource(shader, source) { log('shaderSource', shader, source); },
    compileShader(shader) { log('compileShader', shader); },
    getShaderParameter() { log('getShaderParameter'); return true; },
    getShaderInfoLog() { log('getShaderInfoLog'); return ''; },
    deleteShader(shader) { log('deleteShader', shader); markDeleted(shader); },
    createProgram() { log('createProgram'); return make('program', 'programs'); },
    attachShader(program, shader) { log('attachShader', program, shader); },
    linkProgram(program) { log('linkProgram', program); },
    getProgramParameter() { log('getProgramParameter'); return true; },
    getProgramInfoLog() { log('getProgramInfoLog'); return ''; },
    deleteProgram(program) { log('deleteProgram', program); markDeleted(program); },
    useProgram(program) { log('useProgram', program); },
    getUniformLocation(program, name) { log('getUniformLocation', program, name); return { id: nextId++, name }; },
    uniform1f() { log('uniform1f'); },
    uniform1i() { log('uniform1i'); },
    uniform2f() { log('uniform2f'); },
    uniform4f() { log('uniform4f'); },
    createBuffer() { log('createBuffer'); return make('buffer', 'buffers'); },
    bindBuffer(target, buffer) { log('bindBuffer', target, buffer); },
    bufferData(target, data, usage) { log('bufferData', target, data, usage); },
    bufferSubData(target, offset, data, srcOffset, length) { log('bufferSubData', target, offset, data, srcOffset, length); },
    deleteBuffer(buffer) { log('deleteBuffer', buffer); markDeleted(buffer); },
    createVertexArray() { log('createVertexArray'); return make('vao', 'vertexArrays'); },
    bindVertexArray(vao) { log('bindVertexArray', vao); },
    deleteVertexArray(vao) { log('deleteVertexArray', vao); markDeleted(vao); },
    enableVertexAttribArray(index) { log('enableVertexAttribArray', index); },
    vertexAttribPointer(index, size, type, normalized, stride, offset) { log('vertexAttribPointer', index, size, type, normalized, stride, offset); },
    vertexAttribDivisor(index, divisor) { log('vertexAttribDivisor', index, divisor); },
    createTexture() { log('createTexture'); return make('texture', 'textures'); },
    activeTexture(unit) { log('activeTexture', unit); },
    bindTexture(target, texture) { log('bindTexture', target, texture); },
    texParameteri(target, pname, param) { log('texParameteri', target, pname, param); },
    pixelStorei(pname, param) { log('pixelStorei', pname, param); },
    texImage2D(...args) { log('texImage2D', ...args); },
    texSubImage2D(...args) { log('texSubImage2D', ...args); },
    deleteTexture(texture) { log('deleteTexture', texture); markDeleted(texture); },
    viewport(x, y, w, h) { log('viewport', x, y, w, h); },
    disable(cap) { log('disable', cap); },
    enable(cap) { log('enable', cap); },
    blendFuncSeparate(sr, dr, sa, da) { log('blendFuncSeparate', sr, dr, sa, da); },
    colorMask(r, g, b, a) { log('colorMask', r, g, b, a); },
    clearColor(r, g, b, a) { log('clearColor', r, g, b, a); },
    clear(mask) { log('clear', mask); },
    scissor(x, y, w, h) { log('scissor', x, y, w, h); },
    drawArraysInstanced(mode, first, count, instances) { log('drawArraysInstanced', mode, first, count, instances); },
    getParameter(pname) {
      log('getParameter', pname);
      return Object.prototype.hasOwnProperty.call(parameters, pname) ? parameters[pname] : null;
    },
    getExtension(name) {
      log('getExtension', name);
      return null;
    },
    finish() { log('finish'); },
  };
  const byName = (name) => calls.filter((c) => c.name === name);
  const liveCounts = () => ({
    shaders: resources.shaders.filter((r) => !r.deleted).length,
    programs: resources.programs.filter((r) => !r.deleted).length,
    buffers: resources.buffers.filter((r) => !r.deleted).length,
    textures: resources.textures.filter((r) => !r.deleted).length,
    vertexArrays: resources.vertexArrays.filter((r) => !r.deleted).length,
  });
  return { gl, calls, resources, byName, liveCounts };
}

function createInjectableCanvas(gl, order, extra = {}) {
  const contextCalls = [];
  return {
    width: extra.width === undefined ? 0 : extra.width,
    height: extra.height === undefined ? 0 : extra.height,
    contextCalls,
    getContext(kind, attrs) {
      contextCalls.push([kind, attrs]);
      if (order) order.push('canvas.getContext');
      if (extra.failContext) return null;
      return kind === 'webgl2' ? gl : null;
    },
  };
}

function parsePx(value) {
  if (typeof value !== 'string') return null;
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(value.trim());
  return match ? Number(match[1]) : null;
}

function descriptorToSoa(descriptor) {
  const nodes = Array.isArray(descriptor && descriptor.nodes) ? descriptor.nodes : [];
  const byKey = new Map();
  for (const node of nodes) byKey.set(node.key, node);
  const rects = new Map();
  const visiting = new Set();
  const rectOf = (key) => {
    if (rects.has(key)) return rects.get(key);
    const node = byKey.get(key);
    if (!node || visiting.has(key)) return { x: 0, y: 0, w: 0, h: 0 };
    visiting.add(key);
    const style = node.style || {};
    const hasParent = node.parentKey !== null && node.parentKey !== undefined;
    const parent = hasParent ? rectOf(node.parentKey) : { x: 0, y: 0 };
    const left = parsePx(style.left);
    const top = parsePx(style.top);
    const width = parsePx(style.width);
    const height = parsePx(style.height);
    const rect = {
      x: parent.x + (left === null ? 0 : left),
      y: parent.y + (top === null ? 0 : top),
      w: width === null ? 0 : width,
      h: height === null ? 0 : height,
    };
    visiting.delete(key);
    rects.set(key, rect);
    return rect;
  };
  const count = nodes.length;
  const soa = {
    nodeKeys: nodes.map((node) => node.key),
    x: new Float32Array(count),
    y: new Float32Array(count),
    w: new Float32Array(count),
    h: new Float32Array(count),
    contentX: new Float32Array(count),
    contentY: new Float32Array(count),
    contentW: new Float32Array(count),
    contentH: new Float32Array(count),
    lineCount: new Int32Array(count),
    flags: new Int32Array(count),
  };
  for (let i = 0; i < count; i += 1) {
    const rect = rectOf(nodes[i].key);
    soa.x[i] = rect.x;
    soa.y[i] = rect.y;
    soa.w[i] = rect.w;
    soa.h[i] = rect.h;
    soa.contentX[i] = rect.x;
    soa.contentY[i] = rect.y;
    soa.contentW[i] = rect.w;
    soa.contentH[i] = rect.h;
  }
  return soa;
}

function createFakeKernelSession(options = {}) {
  const calls = [];
  const trees = new Map();
  const order = options.order || null;
  return {
    calls,
    mountTree(treeKey, descriptor) {
      const nodeCount = Array.isArray(descriptor && descriptor.nodes) ? descriptor.nodes.length : 0;
      calls.push({ method: 'mountTree', treeKey, nodeCount, viewport: descriptor ? descriptor.viewport : null });
      if (order) order.push('kernel.mountTree');
      if (options.throwOnMount) throw new Error(options.throwOnMount);
      const soa = descriptorToSoa(descriptor);
      if (options.status !== undefined && options.status !== 0) {
        return {
          status: options.status,
          boxesSoA: soa,
          boxCount: soa.nodeKeys.length,
          viewport: descriptor.viewport,
          needsFull: true,
          kind: 'full',
          resyncRecovered: false,
        };
      }
      trees.set(treeKey, true);
      return {
        status: 0,
        boxesSoA: soa,
        boxCount: soa.nodeKeys.length,
        viewport: descriptor.viewport,
        needsFull: false,
        kind: 'full',
        resyncRecovered: false,
      };
    },
    hasTree(treeKey) {
      return trees.has(treeKey);
    },
    dispose(treeKey) {
      calls.push({ method: 'dispose', treeKey });
      if (order) order.push('kernel.dispose');
      return trees.delete(treeKey);
    },
  };
}

function makePanelBundleSpec() {
  return {
    bundleId: 'm459-wx-pipeline-panel',
    templates: [{
      name: 'panel',
      templateId: 'mountir.m459.panel',
      componentShapeKey: 'm459.panel/v1',
      group: 'panel',
      nodes: [
        { id: 'fillNode', kind: 'rect', box: [10, 20, 80, 40], radii: 6, color: [0.2, 0.4, 0.6, 0.9], opacity: 0.9, group: 'panel' },
        { id: 'labelNode', kind: 'text', box: [10, 90, 60, 20], text: 'A1', fontSize: 16, charAdvance: 10, maxChars: 3, align: 'center', textColor: [1, 0.9, 0.7, 1], opacity: 1, group: 'panel', slot: { name: 'label', type: 'text', fixedWidth: 60 } },
      ],
    }],
  };
}

function makeEntries() {
  return [
    { template: 'panel', key: 'p0', x: 0, y: 0 },
    { template: 'panel', key: 'p1', x: 20, y: 80 },
  ];
}

function makeMountHarness() {
  const order = [];
  const fakeGl = createFakeGl2({ order });
  const canvas = createInjectableCanvas(fakeGl.gl, order);
  const session = createFakeKernelSession({ order });
  const clock = makeSteppingClock(0, 1);
  const sink = makeLogSink();
  return {
    order,
    fakeGl,
    canvas,
    session,
    clock,
    sink,
    bundle: makePanelBundleSpec(),
    entries: makeEntries(),
  };
}

function makeFakeWx({ canvas, files = new Map() } = {}) {
  const state = { createCanvasCalls: 0, readPaths: [], fsmCalls: 0, throwCreateCanvas: false, throwFsm: false, throwRead: false };
  const wx = {
    createCanvas() {
      state.createCanvasCalls += 1;
      if (state.throwCreateCanvas) throw new Error('createCanvas boom');
      return canvas;
    },
    getFileSystemManager() {
      state.fsmCalls += 1;
      if (state.throwFsm) throw new Error('fsm boom');
      return {
        readFileSync(p) {
          state.readPaths.push(p);
          if (state.throwRead) throw new Error(`read boom ${p}`);
          if (!files.has(p)) throw new Error(`no such file ${p}`);
          return files.get(p);
        },
      };
    },
  };
  return { wx, state };
}

function assertFailureOutcome(outcome, code, field) {
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error && outcome.error.code, code);
  if (field !== undefined) assert.equal(outcome.error.field, field);
  assert.equal(outcome.result, undefined);
  assert.ok(typeof outcome.logLine === 'string');
  assert.ok(!outcome.logLine.startsWith('[audit-wx-engine] mount game='), `failure logLine must not be success-shaped: ${outcome.logLine}`);
  assert.ok(!outcome.logLine.includes('syncMs='), `failure logLine must not carry syncMs=: ${outcome.logLine}`);
  assert.ok(!outcome.logLine.includes('frameMs='), `failure logLine must not carry frameMs=: ${outcome.logLine}`);
  assert.match(outcome.logLine, /^\[audit-wx-engine\] mount failed game=audit-smoke code=/);
}

function assertFailureLogLine(lines, outcome, label) {
  assert.ok(Array.isArray(lines));
  assert.ok(lines.length >= 1, `${label}: expected a mount failed line, got ${JSON.stringify(lines)}`);
  const failureLines = lines.filter((line) => line.startsWith('[audit-wx-engine] mount failed '));
  assert.equal(failureLines.length, 1, `${label}: expected exactly one mount failed line, got ${JSON.stringify(lines)}`);
  assert.equal(failureLines[0], outcome.logLine, `${label}: emitted failure line must equal outcome.logLine`);
  for (const line of lines) {
    assert.ok(!line.startsWith('[audit-wx-engine] mount game='), `${label}: no success-shaped mount line allowed (${line})`);
    assert.ok(!line.includes('syncMs='), `${label}: no syncMs= token allowed on failure (${line})`);
  }
}

function assertGlCleaned(fakeGl, label) {
  assert.deepEqual(fakeGl.liveCounts(), { shaders: 0, programs: 0, buffers: 0, textures: 0, vertexArrays: 0 }, `${label}: every GL ledger object must be deleted`);
}

test('M459 generated subpackage keeps M425/M437/M444 shape and lazy require literal, ES5/scan clean, no-engine unchanged', () => {
  const fixture = getFixture();
  const subSrc = fixture.subpackageSrc;
  assert.ok(subSrc.includes("require('../../shared/audit-engine.js')"), 'subpackage entry must keep the M425 literal lazy require');
  for (const token of ['mountEntries', 'mountPipeline', 'createWxMountPipeline', 'withMountTiming', 'wx.createCanvas', 'getFileSystemManager']) {
    assert.ok(subSrc.includes(token), `subpackage entry must reference ${token}`);
  }
  assert.ok(!subSrc.includes('App('), 'subpackage entry must not use mini-program App()');
  parseScriptKinds(subSrc, 'games/audit-smoke/game.js', { es5Only: true });

  const { requested, factory } = loadSubpackageModule(subSrc, () => fixture.engineExports);
  assert.deepEqual(requested, [], 'engine require must stay lazy at module top level');
  const sub = factory();
  assert.deepEqual(requested, [SUBPACKAGE_ENGINE_REQUIRE]);
  assert.equal(sub.gameId, GAME_ID);
  assert.equal(sub.engine, fixture.engineExports);
  for (const key of ['mount', 'createGame', 'mountEntries']) {
    assert.equal(typeof sub[key], 'function', `factory must expose ${key}`);
  }
  const game = sub.createGame();
  assert.equal(game.gameId, GAME_ID);
  assert.equal(game.engine, fixture.engineExports);
  for (const key of ['mount', 'mountEntries']) {
    assert.equal(typeof game[key], 'function', `createGame must expose ${key}`);
  }

  // Legacy M444/M450 mount shape stays intact on the same factory object.
  const sink = makeLogSink();
  const legacy = sub.mount((timer) => {
    timer.stage('normalize', () => 'n');
    return 'legacy-result';
  }, { clock: sequenceClock([0, 1, 3, 10]), log: sink });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.result, 'legacy-result');
  assert.equal(legacy.record.frameMs, null);
  assert.equal(legacy.record.frameMsStatus, 'not-measured');
  assert.equal(legacy.record.renderer, 'not-wired');
  assert.ok(legacy.logLine.startsWith('[audit-wx-engine] mount game=audit-smoke syncMs=10 frameMs=null frameMsStatus=not-measured '));
  assert.deepEqual(sink.lines, [legacy.logLine]);

  // Without an engine bundle the subpackage entry stays byte-identical and never mentions mountEntries.
  withTempDir('audit-wx-mount-pipeline-wiring-no-engine-', (tmp) => {
    const built = buildWxPackage({ cwd: tmp, synthetic: true, gameId: GAME_ID, outDir: 'out/no-engine' });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.buildInfo.engineBundle, undefined);
    const noEngineSrc = fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'game.js'), 'utf8');
    const expected = [
      "'use strict';",
      '// audit wx-build subpackage entry for audit-smoke (generated).',
      '// Exports a factory; module top level must not create canvas/GL/rAF',
      '// (docs/07 §3.2: subpackage modules are cached and never unloaded).',
      'module.exports = function startAuditWxSubpackage() {',
      '  return { gameId: "audit-smoke" };',
      '};',
      '',
    ].join('\n');
    assert.equal(noEngineSrc, expected, 'without an engine bundle the subpackage entry must stay byte-identical to M288/M425');
    for (const forbidden of ['mountEntries', 'mountPipeline', 'createWxMountPipeline', 'withMountTiming', 'shared/audit-engine.js']) {
      assert.ok(!noEngineSrc.includes(forbidden), `no-engine subpackage entry must not mention ${forbidden}`);
    }
    parseScriptKinds(noEngineSrc, 'games/audit-smoke/game.js (no engine)', { es5Only: true });
  });
});

test('M459 mountEntries wires createWxMountPipeline -> withMountTiming -> renderer frameMs from injected clock', () => {
  const fixture = getFixture();
  const h = makeMountHarness();
  const spy = makeSpyEngine(fixture.engineExports, h.order);
  const { requested, factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy);
  assert.deepEqual(requested, []);
  const sub = factory();
  assert.deepEqual(requested, [SUBPACKAGE_ENGINE_REQUIRE]);

  const outcome = sub.mountEntries(h.entries, {
    canvas: h.canvas,
    bundle: h.bundle,
    kernelSession: h.session,
    clock: h.clock,
    log: h.sink,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.error, null);
  assert.deepEqual(spy.calls, ['createWxMountPipeline', 'withMountTiming'], 'mountEntries must create the M454 pipeline then wrap it with M431 timing');

  assert.equal(spy.createOptions.length, 1);
  const createOptions = spy.createOptions[0];
  assert.equal(createOptions.gameId, GAME_ID);
  assert.equal(createOptions.canvas, h.canvas);
  assert.equal(createOptions.bundle, h.bundle);
  assert.equal(createOptions.kernelSession, h.session);
  assert.equal(createOptions.clock, h.clock);
  assert.equal(createOptions.log, h.sink);
  assert.equal(Object.prototype.hasOwnProperty.call(createOptions, 'host'), false, 'injected canvas must not also pass host');
  assert.equal(Object.prototype.hasOwnProperty.call(createOptions, 'renderer'), false, 'caller cannot inject a renderer into mountEntries');

  assert.equal(spy.timingOptions.length, 1);
  const timingOptions = spy.timingOptions[0];
  assert.equal(timingOptions.gameId, GAME_ID);
  assert.equal(typeof timingOptions.mount, 'function');
  assert.equal(typeof timingOptions.log, 'function');
  assert.equal(timingOptions.clock, h.clock);
  assert.equal(timingOptions.renderer, outcome.result.renderer, 'withMountTiming must receive the pipeline renderer facade');
  assert.equal(typeof timingOptions.renderer.renderFrame, 'function');

  // Clock readings: mount:start(0), first frame(1,2,3), mount:end(4), frame:start(5), second frame(6,7,8), frame:end(9).
  assert.deepEqual(h.clock.calls, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const record = outcome.record;
  assert.equal(record.ok, true);
  assert.equal(record.status, 'ok');
  assert.equal(record.gameId, GAME_ID);
  assert.equal(record.clock, 'injected');
  assert.equal(record.syncMs, 4, 'syncMs covers mount:start(0) -> mount:end(4) including pipeline.mount first frame');
  assert.equal(record.frameMs, 4, 'withMountTiming measures frame:start(5) -> frame:end(9) around facade.renderFrame');
  assert.equal(record.frameMsStatus, 'measured');
  assert.equal(record.frameMsMeasured, true);
  assert.equal(record.renderer, 'wired');
  assert.equal(record.fieldStatus.frameMs, 'measured');

  const pipeline = outcome.result;
  assert.equal(typeof pipeline.dispose, 'function');
  assert.equal(typeof pipeline.getStats, 'function');
  assert.equal(pipeline.renderer, timingOptions.renderer);
  const stats = pipeline.getStats();
  assert.equal(stats.ok, true);
  assert.equal(stats.backend, 'webgl2-instanced');
  assert.ok(stats.drawSegments >= 1, 'fake kernel layout must produce draw segments');
  assert.ok(stats.instances > 0);
  assert.ok(stats.boxes >= 6);
  assert.equal(stats.frameMs, 2, 'pipeline first frame measured 0,1,2 separately');
  assert.equal(stats.frameMsStatus, 'measured');
  assert.equal(record.boxes, stats.boxes, 'mountEntries reports kernel box count as measured boxes metric');
  assert.equal(pipeline.state.framesRendered, 2, 'pipeline first frame + withMountTiming facade renderFrame');
  assert.equal(h.fakeGl.byName('drawArraysInstanced').length, 2 * stats.drawSegments, 'both frames must draw through the fake GL2');

  // Order: create pipeline -> withMountTiming -> kernel layout -> renderer -> first frame -> timed facade renderFrame -> return.
  const idxCreate = h.order.indexOf('createWxMountPipeline');
  const idxTimingEnter = h.order.indexOf('withMountTiming:enter');
  const idxKernel = h.order.indexOf('kernel.mountTree');
  const idxContext = h.order.indexOf('canvas.getContext');
  const idxShader = h.order.indexOf('gl:createShader');
  const idxFirstDraw = h.order.indexOf('gl:drawArraysInstanced');
  const idxTimingReturn = h.order.indexOf('withMountTiming:return');
  assert.ok(idxCreate >= 0 && idxTimingEnter > idxCreate, 'pipeline must be created before withMountTiming');
  assert.ok(idxKernel > idxTimingEnter, 'pipeline.mount must run inside withMountTiming mount callback');
  assert.ok(idxContext > idxKernel, 'renderer canvas context after kernel layout');
  assert.ok(idxShader > idxContext, 'renderer GL setup after context');
  assert.ok(idxFirstDraw > idxShader, 'first frame draw after GL setup');
  assert.ok(idxTimingReturn > idxFirstDraw, 'withMountTiming returns after renderer frames');
  const drawsBeforeReturn = h.order.slice(0, idxTimingReturn).filter((e) => e === 'gl:drawArraysInstanced').length;
  assert.equal(drawsBeforeReturn, 2 * stats.drawSegments, 'both pipeline first frame and timing frame render before withMountTiming returns');

  // Log passthrough: custom log receives the pipeline line and the engine timing line, never double-logged.
  assert.equal(h.sink.lines.length, 2, `expected pipeline + engine lines, got ${JSON.stringify(h.sink.lines)}`);
  assert.ok(h.sink.lines[0].startsWith(`[audit-wx-pipeline] mount game=${GAME_ID} `));
  assert.ok(h.sink.lines[0].includes('frameMs=2 frameMsStatus=measured backend=webgl2-instanced'));
  assert.equal(h.sink.lines[1], outcome.logLine);
  assert.match(outcome.logLine, /^\[audit-wx-engine\] mount game=audit-smoke syncMs=4 frameMs=4 frameMsStatus=measured gen=null /);
  assert.ok(outcome.logLine.includes(` boxes=${stats.boxes} `));
  assert.equal(outcome.logLine.includes('frameMs=0'), false, 'frameMs must never be fabricated as 0');

  assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree']);
  const disposed = pipeline.dispose();
  assert.equal(disposed.alreadyDisposed, false);
  assert.equal(disposed.rendererDisposed, true);
  assert.equal(disposed.controllerDisposed, true);
  assert.equal(disposed.deleteErrors.length, 0, 'dispose must report no GL/controller delete errors');
  assertGlCleaned(h.fakeGl, 'after mountEntries dispose');
  assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree', 'dispose']);
});

test('M459 mountEntries tracks the injected clock (different clock step yields a different measured frameMs)', () => {
  const fixture = getFixture();
  const h = makeMountHarness();
  const clock = makeSteppingClock(100, 2);
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
  const sub = factory();
  const outcome = sub.mountEntries(h.entries, {
    canvas: h.canvas,
    bundle: h.bundle,
    kernelSession: h.session,
    clock,
    log: h.sink,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.syncMs, 8, 'syncMs = 2*(118-100)/... from the 2ms stepping clock: 100..118');
  assert.equal(outcome.record.frameMs, 8, 'frameMs must come from the injected clock readings around renderFrame');
  assert.equal(outcome.record.frameMsStatus, 'measured');
  assert.equal(outcome.record.renderer, 'wired');
  assert.ok(outcome.logLine.includes(' syncMs=8 frameMs=8 frameMsStatus=measured '));
  assert.deepEqual(clock.calls, [100, 102, 104, 106, 108, 110, 112, 114, 116, 118]);
  outcome.result.dispose();
  assertGlCleaned(h.fakeGl, 'stepping clock dispose');
});

test('M459 mountEntries defaults to wx.createCanvas() and games/<id>/package.bin, with injectable overrides', () => {
  const fixture = getFixture();

  // Default canvas path: no options.canvas/host -> wx.createCanvas() once, pipeline gets that canvas.
  {
    const h = makeMountHarness();
    const fakeWx = makeFakeWx({ canvas: h.canvas });
    const spy = makeSpyEngine(fixture.engineExports, h.order);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy, { wx: fakeWx.wx });
    const sub = factory();
    const outcome = sub.mountEntries(h.entries, {
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assert.equal(outcome.ok, true);
    assert.equal(fakeWx.state.createCanvasCalls, 1, 'wx.createCanvas() must be called lazily per mountEntries');
    assert.equal(spy.createOptions[0].canvas, h.canvas);
    assert.equal(Object.prototype.hasOwnProperty.call(spy.createOptions[0], 'host'), false);
    assert.equal(outcome.record.frameMs, 4);
    outcome.result.dispose();
    assertGlCleaned(h.fakeGl, 'default wx.createCanvas dispose');
  }

  // Default bundle path: no options.bundle -> reads games/<id>/package.bin and hands bytes to createWxMountPipeline.
  {
    const air1Bytes = Buffer.from(buildMinimalAir1());
    const h = makeMountHarness();
    const fakeWx = makeFakeWx({ canvas: h.canvas, files: new Map([[`games/${GAME_ID}/package.bin`, air1Bytes]]) });
    const spy = makeSpyEngine(fixture.engineExports, h.order);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy, { wx: fakeWx.wx });
    const sub = factory();
    const outcome = sub.mountEntries(h.entries, {
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assert.equal(outcome.ok, false);
    assert.deepEqual(fakeWx.state.readPaths, [`games/${GAME_ID}/package.bin`], 'factory must read the subpackage AIR1 bytes like the launcher probe');
    assert.equal(spy.calls[0], 'createWxMountPipeline');
    const fed = spy.createOptions[0].bundle;
    assert.ok(fed && typeof fed.byteLength === 'number', 'package.bin bytes must be passed as the pipeline bundle');
    assert.equal(Buffer.from(fed.buffer, fed.byteOffset, fed.byteLength).subarray(0, 4).toString('latin1'), 'AIR1');
    assertFailureOutcome(outcome, 'WX_MOUNT_PIPELINE_INVALID_BUNDLE', 'bundle');
    assertFailureLogLine(h.sink.lines, outcome, 'synthetic package.bin lacks SEC_TEMPLATES');
    assert.equal(h.fakeGl.calls.length, 0, 'no GL may be touched when the bundle is invalid');
    assert.deepEqual(h.session.calls, [], 'no kernel mount may start when bundle normalization fails');
  }

  // Host injection path: options.host is forwarded to createWxMountPipeline instead of wx.createCanvas().
  {
    const h = makeMountHarness();
    const fakeWx = makeFakeWx({ canvas: createInjectableCanvas(h.fakeGl.gl, h.order) });
    const spy = makeSpyEngine(fixture.engineExports, h.order);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy, { wx: fakeWx.wx });
    const host = {
      createCanvas() { return h.canvas; },
    };
    const outcome = factory().mountEntries(h.entries, {
      host,
      bundle: h.bundle,
      kernelExports: { fake: true },
      clock: h.clock,
      log: h.sink,
    });
    // kernelExports without a usable session fails closed at pipeline mount, but host must be forwarded.
    assert.equal(fakeWx.state.createCanvasCalls, 0, 'injected host must bypass wx.createCanvas()');
    assert.equal(spy.createOptions[0].host, host);
    assert.equal(Object.prototype.hasOwnProperty.call(spy.createOptions[0], 'canvas'), false);
    assert.equal(outcome.ok, false);
    assert.ok(outcome.error.code.startsWith('WX_MOUNT_'));
    assertFailureLogLine(h.sink.lines, outcome, 'invalid kernelExports');
  }
});

test('M459 factory/createGame base options merge with per-call overrides; legacy createGame.mount stays intact', () => {
  const fixture = getFixture();

  // Factory-level base options feed api.mountEntries(entries).
  {
    const h = makeMountHarness();
    const spy = makeSpyEngine(fixture.engineExports, h.order);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy);
    const sub = factory({ canvas: h.canvas, bundle: h.bundle, kernelSession: h.session, clock: h.clock, log: h.sink });
    const outcome = sub.mountEntries(h.entries);
    assert.equal(outcome.ok, true);
    assert.equal(outcome.record.frameMs, 4);
    assert.equal(outcome.record.syncMs, 4);
    assert.equal(h.sink.lines.length, 2);
    assert.equal(spy.createOptions[0].bundle, h.bundle);
    outcome.result.dispose();
    assertGlCleaned(h.fakeGl, 'factory base options dispose');
  }

  // createGame base options feed game.mountEntries(entries, overrides); overrides win per call.
  {
    const base = makeMountHarness();
    const spy = makeSpyEngine(fixture.engineExports, base.order);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy);
    const game = factory().createGame({
      canvas: base.canvas,
      bundle: base.bundle,
      kernelSession: base.session,
      clock: base.clock,
      log: base.sink,
    });
    const overrideCanvasHarness = makeMountHarness();
    const overrideClock = makeSteppingClock(100, 2);
    const overrideSink = makeLogSink();
    const outcome = game.mountEntries(base.entries, {
      canvas: overrideCanvasHarness.canvas,
      clock: overrideClock,
      log: overrideSink,
      gen: 5,
    });
    assert.equal(outcome.ok, true);
    assert.equal(base.clock.calls.length, 0, 'overridden clock must replace the createGame-bound clock');
    assert.equal(base.sink.lines.length, 0, 'createGame-bound log sink must not receive overridden call lines');
    assert.equal(spy.createOptions[0].canvas, overrideCanvasHarness.canvas, 'per-call canvas override wins');
    assert.equal(spy.createOptions[0].bundle, base.bundle, 'base bundle is inherited when not overridden');
    assert.equal(spy.createOptions[0].clock, overrideClock, 'overridden clock must be forwarded to createWxMountPipeline');
    assert.equal(spy.createOptions[0].kernelSession, base.session, 'base kernelSession is inherited when not overridden');
    assert.equal(spy.timingOptions[0].gen, 5);
    assert.equal(outcome.record.gen, 5);
    assert.equal(outcome.record.syncMs, 8, 'override clock 100..108 around mount');
    assert.equal(outcome.record.frameMs, 8, 'override clock 110..118 around facade renderFrame');
    assert.ok(outcome.logLine.includes(' gen=5 '));
    assert.equal(overrideSink.lines.length, 2);
    assert.equal(overrideSink.lines[1], outcome.logLine);
    outcome.result.dispose();
    assertGlCleaned(overrideCanvasHarness.fakeGl, 'override canvas dispose');
    assertGlCleaned(base.fakeGl, 'base canvas untouched dispose');
    assert.deepEqual(overrideCanvasHarness.session.calls, [], 'unused override harness kernel session must stay idle');
    assert.deepEqual(base.session.calls.map((c) => c.method), ['mountTree', 'dispose'], 'inherited base kernel session is mounted and disposed');
  }

  // Legacy createGame({clock,gen}).mount(...) keeps the M444/M450 shape and frameMs=null without renderer.
  {
    const spy = makeSpyEngine(fixture.engineExports);
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => spy);
    const sink = makeLogSink();
    const game = factory().createGame({ gen: 2, clock: sequenceClock([0, 1]), log: sink });
    const legacy = game.mount(() => 'legacy-game');
    assert.equal(legacy.ok, true);
    assert.equal(legacy.result, 'legacy-game');
    assert.equal(legacy.record.gen, 2);
    assert.equal(legacy.record.syncMs, 1);
    assert.equal(legacy.record.frameMs, null);
    assert.equal(legacy.record.frameMsStatus, 'not-measured');
    assert.equal(legacy.record.renderer, 'not-wired');
    assert.equal(sink.lines.length, 1);
    assert.equal(sink.lines[0], legacy.logLine);
    assert.deepEqual(spy.calls, ['withMountTiming'], 'legacy mount uses M431 timing only and never touches the M454 pipeline');
    assert.equal(spy.createOptions.length, 0);
  }
});

test('M459 mountEntries default console routing sends only the timing line to console.log and fails closed without console', () => {
  const fixture = getFixture();

  {
    const h = makeMountHarness();
    const capture = createConsoleCapture();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { console: capture.console });
    const outcome = factory().mountEntries(h.entries, {
      canvas: h.canvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
    });
    assert.equal(outcome.ok, true);
    assert.equal(outcome.record.frameMs, 4);
    assert.equal(capture.events.filter((e) => e.level === 'log').length, 1, `expected one console.log line, got ${JSON.stringify(capture.events)}`);
    assert.equal(capture.events.filter((e) => e.level === 'error').length, 0, 'success must not log to console.error');
    assert.equal(capture.events[0].text, outcome.logLine);
    assert.match(capture.events[0].text, /^\[audit-wx-engine\] mount game=audit-smoke syncMs=4 frameMs=4 frameMsStatus=measured /);
    assert.ok(!capture.events[0].text.includes('[audit-wx-pipeline]'), 'without a custom log the pipeline line must stay silent');
    outcome.result.dispose();
    assertGlCleaned(h.fakeGl, 'default console dispose');
  }

  {
    const h = makeMountHarness();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { console: null });
    let outcome;
    assert.doesNotThrow(() => {
      outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
      });
    }, 'missing console must fail closed, never throw raw');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.error.code, 'WX_MOUNT_TIMING_LOG_FAILED');
    assert.equal(outcome.logged, false);
    assert.equal(outcome.result, undefined);
    assert.ok(!outcome.logLine.startsWith('[audit-wx-engine] mount game='));
    assert.ok(!outcome.logLine.includes('syncMs='));
    assert.ok(!outcome.logLine.includes('frameMs='));
    assertGlCleaned(h.fakeGl, 'no console cleanup');
    assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree', 'dispose'], 'mounted pipeline must be disposed after log failure');
  }
});

test('M459 mountEntries missing canvas/WebGL2/engine/kernel/bundle/entries fail closed with structured errors', () => {
  const fixture = getFixture();

  // 1. Missing canvas: no wx global (and wx without createCanvas / throwing createCanvas).
  {
    const h = makeMountHarness();
    const capture = createConsoleCapture();
    const { requested, factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { console: capture.console });
    assert.deepEqual(requested, []);
    const outcome = factory().mountEntries(h.entries, {
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_CANVAS_UNAVAILABLE', 'canvas');
    assert.ok(outcome.error.message.includes('wx.createCanvas is unavailable'));
    assertFailureLogLine(h.sink.lines, outcome, 'missing wx canvas');
    assert.deepEqual(capture.events, [], 'custom log failure must not double-log to console');
    assert.deepEqual(h.session.calls, [], 'no kernel mount without canvas');
    assert.equal(h.fakeGl.calls.length, 0);
  }
  {
    const h = makeMountHarness();
    const fakeWx = makeFakeWx({ canvas: h.canvas });
    delete fakeWx.wx.createCanvas;
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { wx: fakeWx.wx });
    const outcome = factory().mountEntries(h.entries, { bundle: h.bundle, kernelSession: h.session, clock: h.clock, log: h.sink });
    assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_CANVAS_UNAVAILABLE', 'canvas');
    assertFailureLogLine(h.sink.lines, outcome, 'wx without createCanvas');
  }
  {
    const h = makeMountHarness();
    const fakeWx = makeFakeWx({ canvas: h.canvas });
    fakeWx.state.throwCreateCanvas = true;
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { wx: fakeWx.wx });
    const outcome = factory().mountEntries(h.entries, { bundle: h.bundle, kernelSession: h.session, clock: h.clock, log: h.sink });
    assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_CANVAS_UNAVAILABLE', 'canvas');
    assert.ok(outcome.error.message.includes('createCanvas boom'));
    assertFailureLogLine(h.sink.lines, outcome, 'throwing wx.createCanvas');
  }

  // 2. Invalid injected canvas reaches pipeline creation fail-closed (structured pipeline code).
  {
    const h = makeMountHarness();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const outcome = factory().mountEntries(h.entries, {
      canvas: {},
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assertFailureOutcome(outcome, 'WX_MOUNT_PIPELINE_INVALID_CANVAS', 'canvas');
    assertFailureLogLine(h.sink.lines, outcome, 'invalid canvas shape');
  }

  // 3. WebGL2 unavailable: canvas.getContext('webgl2') returns null.
  {
    const h = makeMountHarness();
    const failCanvas = createInjectableCanvas(h.fakeGl.gl, h.order, { failContext: true });
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const outcome = factory().mountEntries(h.entries, {
      canvas: failCanvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assertFailureOutcome(outcome, 'WX_MOUNT_RENDERER_WEBGL2_CONTEXT_UNAVAILABLE', undefined);
    assert.ok(outcome.error.message.includes('mountEntries pipeline mount failed'));
    assertFailureLogLine(h.sink.lines, outcome, 'webgl2 unavailable');
    assert.equal(h.fakeGl.calls.length, 0, 'no GL resource may be created without a WebGL2 context');
    assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree', 'dispose'], 'kernel tree must be disposed on renderer failure');
  }

  // 4. Engine bundle lacks the M454 pipeline API or M431 timing API.
  {
    const h = makeMountHarness();
    const ex = fixture.engineExports;
    const engines = [
      ['no mountPipeline/createWxMountPipeline', { withMountTiming: ex.withMountTiming }],
      ['no withMountTiming', { mountPipeline: { createWxMountPipeline: ex.mountPipeline.createWxMountPipeline } }],
      ['null module exports', null],
      ['non-object module exports', 'not-an-engine'],
    ];
    for (const [label, engineValue] of engines) {
      const sink = makeLogSink();
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => engineValue);
      const outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
      });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_PIPELINE_UNAVAILABLE', 'engine');
      assertFailureLogLine(sink.lines, outcome, label);
    }
    const throwingEngine = {};
    Object.defineProperty(throwingEngine, 'withMountTiming', {
      enumerable: true,
      get() { throw new Error('engine getter boom'); },
    });
    const sink = makeLogSink();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => throwingEngine);
    const outcome = factory().mountEntries(h.entries, {
      canvas: h.canvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: sink,
    });
    assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_PIPELINE_UNAVAILABLE', 'engine');
    assert.ok(outcome.error.message.includes('engine getter boom'));
    assertFailureLogLine(sink.lines, outcome, 'throwing engine getter');
  }

  // 5. Missing kernel session/exports and invalid kernelExports.
  {
    const h = makeMountHarness();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const outcome = factory().mountEntries(h.entries, {
      canvas: h.canvas,
      bundle: h.bundle,
      clock: h.clock,
      log: h.sink,
    });
    assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_KERNEL_UNAVAILABLE', 'kernelSession');
    assertFailureLogLine(h.sink.lines, outcome, 'missing kernel');
  }

  // 6. Non-array entries and unknown/non-overridable options.
  {
    const h = makeMountHarness();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const sub = factory();
    for (const badEntries of [null, undefined, 'entries', { length: 1 }]) {
      const sink = makeLogSink();
      const outcome = sub.mountEntries(badEntries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
      });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_INVALID_ENTRIES', 'entries');
      assertFailureLogLine(sink.lines, outcome, 'invalid entries');
    }
    const optionCases = [
      [{ bogus: true }, 'bogus'],
      [{ gameId: 'other-game' }, 'gameId'],
      [{ renderer: { renderFrame() {} } }, 'renderer'],
      [{ frameMs: 0 }, 'frameMs'],
      [{ mount: () => 1 }, 'mount'],
    ];
    for (const [overrides, field] of optionCases) {
      const sink = makeLogSink();
      const outcome = sub.mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
        ...overrides,
      });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS', field);
      assertFailureLogLine(sink.lines, outcome, `option ${field}`);
    }
    const badOverridesOutcome = sub.mountEntries(h.entries, 'bad-overrides');
    assertFailureOutcome(badOverridesOutcome, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS', 'overrides');
    const badBaseOutcome = factory('bad-base').mountEntries(h.entries, {
      canvas: h.canvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: h.sink,
    });
    assertFailureOutcome(badBaseOutcome, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS', 'options');
    const trapSink = makeLogSink();
    const trapOptions = {
      canvas: h.canvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: trapSink,
    };
    Object.defineProperty(trapOptions, 'gen', {
      enumerable: true,
      get() { throw new Error('option getter boom'); },
    });
    let trapOutcome;
    assert.doesNotThrow(() => {
      trapOutcome = sub.mountEntries(h.entries, trapOptions);
    }, 'throwing option getter must not propagate');
    assertFailureOutcome(trapOutcome, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS', 'gen');
    assert.ok(trapOutcome.error.message.includes('option getter boom'));
    assertFailureLogLine(trapSink.lines, trapOutcome, 'throwing option getter');
    const invalidLogOutcome = sub.mountEntries(h.entries, {
      canvas: h.canvas,
      bundle: h.bundle,
      kernelSession: h.session,
      clock: h.clock,
      log: 'sink',
    });
    assert.equal(invalidLogOutcome.ok, false);
    assert.equal(invalidLogOutcome.error.code, 'WX_MOUNT_TIMING_INVALID_LOG');
    assert.equal(invalidLogOutcome.error.field, 'log');
  }

  // 7. Bundle read unavailable (no getFileSystemManager / throwing read / unsupported value) and invalid bundle object.
  {
    const h = makeMountHarness();
    {
      const fakeWx = makeFakeWx({ canvas: h.canvas });
      delete fakeWx.wx.getFileSystemManager;
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { wx: fakeWx.wx });
      const outcome = factory().mountEntries(h.entries, { kernelSession: h.session, clock: h.clock, log: h.sink });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_BUNDLE_UNAVAILABLE', 'bundle');
      assertFailureLogLine(h.sink.lines, outcome, 'no fsm');
    }
    {
      const sink = makeLogSink();
      const fakeWx = makeFakeWx({ canvas: h.canvas, files: new Map([[`games/${GAME_ID}/package.bin`, Buffer.from('AIR1')]]) });
      fakeWx.state.throwRead = true;
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { wx: fakeWx.wx });
      const outcome = factory().mountEntries(h.entries, { kernelSession: h.session, clock: h.clock, log: sink });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_BUNDLE_UNAVAILABLE', 'bundle');
      assert.ok(outcome.error.message.includes('read boom'));
      assertFailureLogLine(sink.lines, outcome, 'throwing readFileSync');
    }
    {
      const sink = makeLogSink();
      const fakeWx = makeFakeWx({ canvas: h.canvas, files: new Map([[`games/${GAME_ID}/package.bin`, 'not-bytes']]) });
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, { wx: fakeWx.wx });
      const outcome = factory().mountEntries(h.entries, { kernelSession: h.session, clock: h.clock, log: sink });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_ENTRIES_BUNDLE_UNAVAILABLE', 'bundle');
      assertFailureLogLine(sink.lines, outcome, 'unsupported readFileSync value');
    }
    {
      const sink = makeLogSink();
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
      const outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: { templates: [] },
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
      });
      assertFailureOutcome(outcome, 'WX_MOUNT_PIPELINE_INVALID_BUNDLE', 'bundle');
      assertFailureLogLine(sink.lines, outcome, 'invalid bundle object');
    }
  }

  // 8. Pipeline create throws / returns an invalid object: fail closed, never throw raw.
  {
    const h = makeMountHarness();
    {
      const sink = makeLogSink();
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => ({
        mountPipeline: {
          createWxMountPipeline() {
            const error = new Error('create boom');
            error.code = 'WX_FAKE_CREATE_FAILED';
            throw error;
          },
        },
        withMountTiming() { return { ok: true }; },
      }));
      const outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
      });
      assertFailureOutcome(outcome, 'WX_FAKE_CREATE_FAILED', 'pipeline');
      assert.ok(outcome.error.message.includes('create boom'));
      assertFailureLogLine(sink.lines, outcome, 'create throws');
    }
    {
      const sink = makeLogSink();
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => ({
        mountPipeline: { createWxMountPipeline() { return null; } },
        withMountTiming() { return { ok: true }; },
      }));
      const outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: sink,
      });
      assertFailureOutcome(outcome, 'WX_WX_SUBPACKAGE_MOUNT_PIPELINE_INVALID', 'pipeline');
      assertFailureLogLine(sink.lines, outcome, 'create returns null');
    }
  }
});

test('M459 mountEntries log failures dispose pipeline resources and fail closed', () => {
  const fixture = getFixture();

  // Throwing on the engine timing line after pipeline.mount succeeded.
  {
    const h = makeMountHarness();
    const lines = [];
    const log = (line) => {
      if (line.startsWith('[audit-wx-engine] mount game=')) throw new Error('timing log boom');
      lines.push(String(line));
    };
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    let outcome;
    assert.doesNotThrow(() => {
      outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log,
      });
    }, 'throwing logger must not propagate');
    assertFailureOutcome(outcome, 'WX_MOUNT_TIMING_LOG_FAILED', 'log');
    assert.ok(outcome.error.message.includes('timing log boom'));
    assert.equal(lines.length, 2, `expected pipeline line + failure line, got ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith(`[audit-wx-pipeline] mount game=${GAME_ID} `));
    assert.equal(lines[1], outcome.logLine);
    assert.equal(outcome.logged, true);
    assertGlCleaned(h.fakeGl, 'timing log failure cleanup');
    assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree', 'dispose']);
  }

  // Throwing on the pipeline log line itself: pipeline.mount fails LOG_FAILED and cleans up.
  {
    const h = makeMountHarness();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const throwingLog = () => { throw new Error('every log boom'); };
    let outcome;
    assert.doesNotThrow(() => {
      outcome = factory().mountEntries(h.entries, {
        canvas: h.canvas,
        bundle: h.bundle,
        kernelSession: h.session,
        clock: h.clock,
        log: throwingLog,
      });
    }, 'throwing logger must not propagate from pipeline');
    assertFailureOutcome(outcome, 'WX_MOUNT_PIPELINE_LOG_FAILED', 'log');
    assert.equal(outcome.logged, false);
    assertGlCleaned(h.fakeGl, 'pipeline log failure cleanup');
    assert.deepEqual(h.session.calls.map((c) => c.method), ['mountTree', 'dispose']);
  }

  // Kernel layout failure surfaces the structured pipeline code and cleans up.
  {
    const order = [];
    const fakeGl = createFakeGl2({ order });
    const canvas = createInjectableCanvas(fakeGl.gl, order);
    const session = createFakeKernelSession({ order, throwOnMount: 'fake kernel mountTree boom' });
    const sink = makeLogSink();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports);
    const outcome = factory().mountEntries(makeEntries(), {
      canvas,
      bundle: makePanelBundleSpec(),
      kernelSession: session,
      clock: makeSteppingClock(0, 1),
      log: sink,
    });
    assertFailureOutcome(outcome, 'WX_MOUNT_PIPELINE_KERNEL_MOUNT_FAILED', 'kernelSession');
    assert.ok(outcome.error.message.includes('fake kernel mountTree boom'));
    assertFailureLogLine(sink.lines, outcome, 'kernel mount failure');
    assert.equal(fakeGl.calls.length, 0, 'renderer must not be created after kernel failure');
    assert.deepEqual(session.calls.map((c) => c.method), ['mountTree'], 'controller never acquired a tree, so no session.dispose is issued');
  }

  // withMountTiming throwing or returning a thenable/forged outcome remains fail-closed.
  {
    const realExports = fixture.engineExports;
    const cases = [
      ['withMountTiming throws', 'throw', 'WX_WX_SUBPACKAGE_MOUNT_TIMING_FAILED', 'timing boom'],
      ['withMountTiming thenable', 'thenable', 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'thenable'],
      ['forged success without measured frameMs', 'forged', 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'inconsistent'],
    ];
    for (const [label, kind, code, messagePart] of cases) {
      const hCase = makeMountHarness();
      const engineValue = {
        mountPipeline: { createWxMountPipeline: realExports.mountPipeline.createWxMountPipeline },
        withMountTiming() {
          if (kind === 'throw') throw new Error('timing boom');
          if (kind === 'thenable') return Promise.resolve({ ok: true });
          return {
            ok: true,
            status: 'ok',
            logLine: `[audit-wx-engine] mount game=${GAME_ID} syncMs=4 frameMs=null frameMsStatus=not-measured gen=null`,
            record: { ok: true, status: 'ok', gameId: GAME_ID, syncMs: 4, frameMs: null, frameMsStatus: 'not-measured', frameMsMeasured: false, renderer: 'not-wired' },
          };
        },
      };
      const sink = makeLogSink();
      const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => engineValue);
      let outcome;
      assert.doesNotThrow(() => {
        outcome = factory().mountEntries(hCase.entries, {
          canvas: hCase.canvas,
          bundle: hCase.bundle,
          kernelSession: hCase.session,
          clock: hCase.clock,
          log: sink,
        });
      }, `${label}: must not throw`);
      assertFailureOutcome(outcome, code, undefined);
      assert.ok(outcome.error.message.includes(messagePart), `${label}: unexpected message ${outcome.error.message}`);
      assertFailureLogLine(sink.lines, outcome, label);
      assertGlCleaned(hCase.fakeGl, `${label} cleanup`);
      assert.deepEqual(hCase.session.calls, [], `${label}: fake withMountTiming never invoked the mount callback`);
    }
  }
});
