// M468: wx L3 mountEntries probe in the build-wx launcher (pure Node vm, no simulator/browser).
// Covers: generated main-package launcher with --engine-bundle runs an L3 mount probe after
// boot prewarm ok + loadSubpackage success + "subpackage loaded" and before the legacy probe
// lines; it reads the subpackage AIR1 package.bin, uses wx.createCanvas() and the boot
// layoutExports as kernelExports, calls the real shared bundle mountPipeline.createWxMountPipeline,
// mounts one minimal entry for the first AIR1 template (air1T0) and wraps pipeline.renderer with
// withMountTiming so the emitted "[audit-wx-engine] mount game=<id> syncMs=<n> frameMs=<n>
// frameMsStatus=measured ..." line carries a frameMs measured around a real renderer.renderFrame
// (proven via a clock bump inside fake GL draw calls); the pipeline is disposed afterwards.
// Failure paths fail closed with a structured "[audit-wx-engine] mount failed ..." console.error
// line (never a success-shaped mount line) and never block the legacy [audit-wx-build] probes:
// missing canvas, missing WebGL2 context, missing boot layoutExports, missing file system manager,
// invalid pipeline shape, and a forged withMountTiming success outcome with frameMs=null.
// Old minimal AIR1 packages (no SEC_TEMPLATES), stub engine bundles without mount API, and builds
// without --engine-bundle keep the legacy launcher output unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { buildTemplatePackage } from '../../src/ir-loader/index.mjs';
import { buildWxPackage } from '../../tools/wx-build/build-wx.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const GAME_ID = 'audit-smoke';
const DRAW_CLOCK_BUMP_MS = 1000;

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

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await tick(5);
  }
}

function parseScriptClean(code, label) {
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 5, sourceType: 'script' }), `${label}: launcher must stay ES5-compatible`);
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

function buildSyntheticTemplateAir1() {
  return buildTemplatePackage({
    strings: ['panel', 'label'],
    templates: [{
      templateKey: 'panel',
      templateSourceId: 'test/platform-wx/wx-mount-l3-probe:panel',
      variantKey: 'probe',
      nodeCount: 2,
      nodes: [
        { tag: 'div', staticClasses: 'panel' },
        { tag: 'span', staticClasses: 'label' },
      ],
      slots: [],
      states: [],
    }],
  });
}

let templateFixtureCache = null;
function getTemplateEngineFixture() {
  if (templateFixtureCache) return templateFixtureCache;
  withTempDir('audit-wx-mount-l3-probe-fixture-', (tmp) => {
    const air1Path = path.join(tmp, 'synthetic-template.air1');
    fs.writeFileSync(air1Path, buildSyntheticTemplateAir1());
    const built = buildWxPackage({
      cwd: tmp,
      ir: [air1Path],
      gameId: GAME_ID,
      outDir: 'out/engine',
      wasmSources: [LAYOUT_WASM_PATH, FONT_WASM_PATH],
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    templateFixtureCache = {
      gate: built.gate,
      buildInfo: built.buildInfo,
      launcherSrc: fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8'),
      bundleSrc: fs.readFileSync(path.join(built.outDir, 'shared', 'audit-engine.js'), 'utf8'),
      subpackageSrc: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'game.js'), 'utf8'),
      air1Bytes: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'package.bin')),
      layoutBytes: fs.readFileSync(LAYOUT_WASM_PATH),
      fontBytes: fs.readFileSync(FONT_WASM_PATH),
    };
  });
  return templateFixtureCache;
}

let legacyShapeFixtureCache = null;
function getLegacyShapeFixture() {
  if (legacyShapeFixtureCache) return legacyShapeFixtureCache;
  withTempDir('audit-wx-mount-l3-probe-legacy-', (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: GAME_ID,
      outDir: 'out/legacy',
      wasmSources: [LAYOUT_WASM_PATH, FONT_WASM_PATH],
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    legacyShapeFixtureCache = {
      gate: built.gate,
      buildInfo: built.buildInfo,
      launcherSrc: fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8'),
      bundleSrc: fs.readFileSync(path.join(built.outDir, 'shared', 'audit-engine.js'), 'utf8'),
      subpackageSrc: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'game.js'), 'utf8'),
      air1Bytes: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'package.bin')),
      layoutBytes: fs.readFileSync(LAYOUT_WASM_PATH),
      fontBytes: fs.readFileSync(FONT_WASM_PATH),
    };
  });
  return legacyShapeFixtureCache;
}

let noEngineFixtureCache = null;
function getNoEngineFixture() {
  if (noEngineFixtureCache) return noEngineFixtureCache;
  withTempDir('audit-wx-mount-l3-probe-noengine-', (tmp) => {
    const air1Path = path.join(tmp, 'synthetic-template.air1');
    fs.writeFileSync(air1Path, buildSyntheticTemplateAir1());
    const built = buildWxPackage({
      cwd: tmp,
      ir: [air1Path],
      gameId: GAME_ID,
      outDir: 'out/no-engine',
      wasmSources: [LAYOUT_WASM_PATH, FONT_WASM_PATH],
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.buildInfo.engineBundle, undefined);
    noEngineFixtureCache = {
      gate: built.gate,
      buildInfo: built.buildInfo,
      launcherSrc: fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8'),
      bundleSrc: null,
      subpackageSrc: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'game.js'), 'utf8'),
      air1Bytes: fs.readFileSync(path.join(built.outDir, 'games', GAME_ID, 'package.bin')),
      layoutBytes: fs.readFileSync(LAYOUT_WASM_PATH),
      fontBytes: fs.readFileSync(FONT_WASM_PATH),
    };
  });
  return noEngineFixtureCache;
}

function createTestClock(start = 0, step = 1) {
  let value = start;
  const state = { value, reads: 0, bumps: 0 };
  const now = () => {
    state.reads += 1;
    const out = state.value;
    state.value += step;
    return out;
  };
  now.state = state;
  now.bump = (delta) => {
    state.bumps += 1;
    state.value += delta;
  };
  return now;
}

function createFakeGl2(options = {}) {
  const calls = [];
  const resources = { shaders: [], programs: [], buffers: [], textures: [], vertexArrays: [] };
  let nextId = 1;
  const bump = typeof options.bump === 'function' ? options.bump : () => {};
  const parameters = {
    [GL.VERSION]: 'WebGL 2.0 (fake m468)',
    [GL.SHADING_LANGUAGE_VERSION]: 'WebGL GLSL ES 3.00 (fake m468)',
    [GL.VENDOR]: 'Fake Vendor',
    [GL.RENDERER]: 'Fake Renderer',
    [GL.MAX_TEXTURE_SIZE]: 2048,
    [GL.MAX_VERTEX_ATTRIBS]: 16,
  };
  const log = (name, ...args) => {
    calls.push({ name, args });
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
    drawArraysInstanced(mode, first, count, instances) {
      log('drawArraysInstanced', mode, first, count, instances);
      bump(DRAW_CLOCK_BUMP_MS);
    },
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

function textOf(events) {
  return events.map((e) => e.text).join('\n');
}

function runLauncher({
  fixture,
  packageBytes = fixture.air1Bytes,
  engineWrapper = null,
  omitFsm = false,
  omitCreateCanvas = false,
  throwCreateCanvas = false,
  failWebgl2 = false,
}) {
  const events = [];
  const instPaths = [];
  const loadSubpackageCalls = [];
  const requireCalls = [];
  const canvasCalls = [];
  const clock = createTestClock(0, 1);
  const fakeGl = createFakeGl2({ bump: (delta) => clock.bump(delta) });
  const canvas = {
    width: 390,
    height: 844,
    getContext(kind, attrs) {
      canvasCalls.push([kind, attrs]);
      if (kind === 'webgl2') return failWebgl2 ? null : fakeGl.gl;
      return null;
    },
  };
  const files = new Map([[`games/${GAME_ID}/package.bin`, new Uint8Array(packageBytes)]]);
  const layouts = new Map([
    ['audit_layout_kernel.wasm', fixture.layoutBytes],
    ['audit_font_shaper.wasm', fixture.fontBytes],
  ]);
  const sandbox = {
    console: {
      log: (...args) => events.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => events.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    performance: { now: clock },
    __readWasm(p) {
      if (!layouts.has(p)) throw new Error(`unexpected wasm path ${p}`);
      return layouts.get(p);
    },
    __onInstantiate(p) {
      instPaths.push(p);
      events.push({ level: 'event', text: `instantiate:${p}` });
    },
  };
  const wx = {
    loadSubpackage(opts) {
      loadSubpackageCalls.push(opts.name);
      events.push({ level: 'event', text: `loadSubpackage:${opts.name}` });
      if (opts && typeof opts.success === 'function') opts.success({});
    },
    loadFont: () => 'FakeFont',
  };
  if (!omitFsm) {
    wx.getFileSystemManager = () => ({
      readFileSync(p) {
        if (!files.has(p)) throw new Error(`no such file ${p}`);
        return files.get(p);
      },
    });
  }
  if (!omitCreateCanvas) {
    wx.createCanvas = () => {
      if (throwCreateCanvas) throw new Error('createCanvas boom');
      return canvas;
    };
  }
  sandbox.wx = wx;
  let cachedEngine = null;
  sandbox.require = (id) => {
    requireCalls.push(id);
    events.push({ level: 'event', text: `require:${id}` });
    if (id !== './shared/audit-engine.js' || !fixture.bundleSrc) throw new Error(`unexpected require ${id}`);
    if (!cachedEngine) {
      vm.runInContext(fixture.bundleSrc, sandbox, { filename: 'shared/audit-engine.js' });
      cachedEngine = sandbox.module.exports;
    }
    return typeof engineWrapper === 'function' ? engineWrapper(cachedEngine) : cachedEngine;
  };
  vm.createContext(sandbox);
  vm.runInContext(`
    globalThis.WXWebAssembly = {
      instantiate: function (p, imports) {
        __onInstantiate(p);
        return WebAssembly.instantiate(__readWasm(p), imports || {});
      }
    };
  `, sandbox);
  vm.runInContext(fixture.launcherSrc, sandbox, { filename: 'game.js' });
  return { events, instPaths, loadSubpackageCalls, requireCalls, canvasCalls, clock, fakeGl };
}

function mountSuccessLines(events) {
  return events.filter((e) => e.level === 'log' && e.text.startsWith(`[audit-wx-engine] mount game=${GAME_ID} `));
}

function mountFailureLines(events) {
  return events.filter((e) => e.level === 'error' && e.text.startsWith(`[audit-wx-engine] mount failed game=${GAME_ID} `));
}

function assertLegacyProbeRan(events) {
  const joined = textOf(events);
  assert.ok(joined.includes(`[audit-wx-build] subpackage loaded: ${GAME_ID}`), 'subpackage loaded log must be present');
  assert.ok(joined.includes('[audit-wx-build] air1 sections=') || joined.includes('[audit-wx-build] probe air1 unavailable:'), 'legacy air1 probe log must still run');
  assert.ok(joined.includes('[audit-wx-build] probe loadFont skipped') || joined.includes('[audit-wx-build] probe loadFont'), 'legacy loadFont probe log must still run');
  assert.ok(joined.includes('[audit-wx-build] probe canvas2d '), 'legacy canvas2d probe log must still run');
}

function assertFailClosed(events, expectedCode) {
  const joined = textOf(events);
  assert.deepEqual(mountSuccessLines(events), [], `fail-closed path must never emit a success-shaped mount line: ${joined}`);
  const failures = mountFailureLines(events);
  assert.equal(failures.length, 1, `expected exactly one structured mount failed line, got ${JSON.stringify(failures)}`);
  assert.match(
    failures[0].text,
    /^\[audit-wx-engine\] mount failed game=audit-smoke code=[A-Z0-9_]+ stage=null message="(?:[^"\\]|\\.)*"$/,
  );
  assert.ok(failures[0].text.includes(` code=${expectedCode} `), `expected code ${expectedCode} in ${failures[0].text}`);
  assert.ok(!failures[0].text.includes('syncMs='), 'failure line must not carry syncMs=');
  assert.ok(!failures[0].text.includes('frameMs='), 'failure line must not carry frameMs=');
  assert.ok(!failures[0].text.includes(' ok '), 'failure line must not claim ok');
  assert.ok(!joined.includes('boot prewarm failed'));
  assertLegacyProbeRan(events);
}

test('M468 launcher keeps ES5/ES2018/scan clean and wires the mount probe only with an engine bundle', () => {
  const fixture = getTemplateEngineFixture();
  const launcherSrc = fixture.launcherSrc;
  for (const token of [
    'runMountProbe',
    'mountPipeline',
    'createWxMountPipeline',
    'withMountTiming',
    'layoutExports',
    "' mount game='",
    "' mount failed game='",
    "template: 'air1T0'",
    'ENGINE_MODULE',
    'ENGINE_BOOT_RESULT',
  ]) {
    assert.ok(launcherSrc.includes(token), `engine launcher must include ${token}`);
  }
  assert.ok(launcherSrc.includes('require("./shared/audit-engine.js")'), 'launcher must keep the M437 literal require');
  assert.ok(launcherSrc.includes('bootWxAuditEngine'), 'launcher must keep the M437 boot wiring');
  parseScriptClean(launcherSrc, 'game.js');

  const iLoaded = launcherSrc.indexOf("console.log('[audit-wx-build] subpackage loaded: ' + name);");
  const iMountProbeCall = launcherSrc.indexOf('runMountProbe(name);', iLoaded);
  const iLegacyProbeCall = launcherSrc.indexOf('runProbe(name);', iMountProbeCall);
  assert.ok(iLoaded >= 0 && iMountProbeCall > iLoaded, 'subpackage success must log loaded before calling runMountProbe');
  assert.ok(iLegacyProbeCall > iMountProbeCall, 'runMountProbe must be called before the legacy runProbe');

  const noEngine = getNoEngineFixture();
  for (const forbidden of ['audit-wx-engine', 'runMountProbe', 'mountPipeline', 'createWxMountPipeline', 'withMountTiming', 'require(', 'layoutExports', 'mount failed']) {
    assert.ok(!noEngine.launcherSrc.includes(forbidden), `no-engine launcher must not mention ${forbidden}`);
  }
  parseScriptClean(noEngine.launcherSrc, 'game.js (no engine)');
});

test('M468 real default bundle runs the mount probe after boot+subpackage and logs measured frameMs before legacy probes', async () => {
  const fixture = getTemplateEngineFixture();
  assert.ok(fixture.air1Bytes.length > 28);
  assert.equal(fixture.air1Bytes.subarray(0, 4).toString('latin1'), 'AIR1');
  assert.ok(fixture.bundleSrc.includes('createWxMountPipeline'));
  assert.ok(fixture.bundleSrc.includes('withMountTiming'));

  const h = runLauncher({ fixture });
  await waitFor(() => h.events.some((e) => e.text.startsWith(`[audit-wx-engine] mount game=${GAME_ID} `)));
  await waitFor(() => h.events.some((e) => e.text.includes('probe wasm instantiate ok: audit_font_shaper.wasm')));

  const { events, instPaths, loadSubpackageCalls, requireCalls, canvasCalls, clock, fakeGl } = h;
  assert.deepEqual(requireCalls, ['./shared/audit-engine.js']);
  assert.deepEqual(loadSubpackageCalls, [GAME_ID]);
  assert.equal(clock.state.bumps > 0, true, 'fake GL draws must bump the shared test clock');

  const idx = (predicate) => events.findIndex(predicate);
  const iRequire = idx((e) => e.text === 'require:./shared/audit-engine.js');
  const iBootOk = idx((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok'));
  const iLoad = idx((e) => e.text === `loadSubpackage:${GAME_ID}`);
  const iLoaded = idx((e) => e.text === `[audit-wx-build] subpackage loaded: ${GAME_ID}`);
  const iMount = idx((e) => e.text.startsWith(`[audit-wx-engine] mount game=${GAME_ID} `));
  const iLegacyAir1 = idx((e) => e.text.startsWith('[audit-wx-build] air1 sections='));
  for (const [a, b, label] of [
    [iRequire, iBootOk, 'require before boot prewarm ok'],
    [iBootOk, iLoad, 'boot prewarm ok before loadSubpackage'],
    [iLoad, iLoaded, 'loadSubpackage before subpackage loaded log'],
    [iLoaded, iMount, 'subpackage loaded before mount probe line'],
    [iMount, iLegacyAir1, 'mount probe line before legacy probe lines'],
  ]) {
    assert.ok(a >= 0 && b >= 0 && a < b, `order violation: ${label} (${a} vs ${b})`);
  }
  assert.deepEqual(instPaths.slice(0, 2), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);

  assert.deepEqual(events.filter((e) => e.level === 'error'), [], `success must not log errors: ${JSON.stringify(events.filter((e) => e.level === 'error'))}`);
  const joined = textOf(events);
  assert.ok(!joined.includes('boot prewarm failed'));
  assert.ok(!joined.includes('mount failed'));
  assert.ok(joined.includes('[audit-wx-build] air1 sections='));

  const mountLines = mountSuccessLines(events);
  assert.equal(mountLines.length, 1, `expected exactly one mount line, got ${JSON.stringify(mountLines)}`);
  const line = mountLines[0].text;
  const match = /^\[audit-wx-engine\] mount game=audit-smoke syncMs=(\d+(?:\.\d+)?) frameMs=(\d+(?:\.\d+)?) frameMsStatus=measured gen=null /.exec(line);
  assert.ok(match, `unexpected mount line shape: ${line}`);
  const syncMs = Number(match[1]);
  const frameMs = Number(match[2]);
  assert.ok(Number.isFinite(syncMs) && syncMs > 0, `syncMs must be a positive measured number: ${line}`);
  assert.ok(Number.isFinite(frameMs) && frameMs > 0, `frameMs must be a positive measured number: ${line}`);
  assert.equal(Number.isInteger(frameMs), true, `stepping clock + GL bump yields an integer frameMs: ${line}`);
  assert.ok(frameMs >= DRAW_CLOCK_BUMP_MS, `frameMs must include the fake GL draw clock bump measured around renderer.renderFrame: ${line}`);
  assert.ok(syncMs >= DRAW_CLOCK_BUMP_MS, `syncMs must include the pipeline.mount first-frame draw bump: ${line}`);
  assert.ok(line.includes(' frameMs=null ') === false, 'measured frameMs must never print frameMs=null');
  assert.match(line, / boxes=\d+ /);
  assert.match(line, / clock=performance$/);
  assert.ok(!line.includes(' frameMs=0 '), 'frameMs must not be fabricated as 0');

  const boxesMatch = / boxes=(\d+) /.exec(line);
  assert.ok(boxesMatch && Number(boxesMatch[1]) >= 2, `boxes metric from pipeline stats must be reported: ${line}`);

  // The probe created a real WebGL2 context through wx.createCanvas() and disposed all GL resources.
  assert.ok(canvasCalls.some(([kind]) => kind === 'webgl2'), 'mount probe must request a webgl2 canvas context');
  assert.ok(fakeGl.byName('drawArraysInstanced').length >= 1, 'renderer must draw through fake GL');
  assert.deepEqual(fakeGl.liveCounts(), { shaders: 0, programs: 0, buffers: 0, textures: 0, vertexArrays: 0 }, 'mount probe must dispose the pipeline GL resources');
  assert.ok(fakeGl.byName('deleteProgram').length >= 1, 'pipeline dispose must delete GL programs');
  assert.equal(canvasCalls.filter(([kind]) => kind === '2d').length, 1, 'legacy canvas2d probe still runs after the mount probe');
});

test('M468 mount probe fails closed without blocking legacy probes (canvas/WebGL2/kernel/fs/pipeline/forged frameMs)', async () => {
  const fixture = getTemplateEngineFixture();

  // 1. wx.createCanvas unavailable -> structured error, no mount line, legacy probes continue.
  {
    const h = runLauncher({ fixture, omitCreateCanvas: true });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_CANVAS_UNAVAILABLE');
    assert.equal(textOf(h.events).includes('mount game='), false);
  }

  // 2. wx.createCanvas throws -> same structured fail-closed code.
  {
    const h = runLauncher({ fixture, throwCreateCanvas: true });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_CANVAS_UNAVAILABLE');
    assert.ok(mountFailureLines(h.events)[0].text.includes('createCanvas boom'));
  }

  // 3. WebGL2 unavailable -> pipeline/renderer structured code, no GL calls, no success line.
  {
    const h = runLauncher({ fixture, failWebgl2: true });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_MOUNT_RENDERER_WEBGL2_CONTEXT_UNAVAILABLE');
    assert.equal(h.fakeGl.calls.length, 0, 'no GL call may happen without a WebGL2 context');
    assert.deepEqual(h.fakeGl.liveCounts(), { shaders: 0, programs: 0, buffers: 0, textures: 0, vertexArrays: 0 });
  }

  // 4. Boot ok without layoutExports -> kernel unavailable fail-closed before canvas/pipeline.
  {
    const h = runLauncher({
      fixture,
      engineWrapper: (real) => Object.assign({}, real, { bootWxAuditEngine: () => Promise.resolve({ ok: true }) }),
    });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_KERNEL_UNAVAILABLE');
    assert.equal(h.fakeGl.calls.length, 0);
    assert.equal(h.canvasCalls.length, 1, 'only the legacy canvas2d probe may create a canvas after the mount probe fails early');
    assert.equal(textOf(h.events).includes('mount game='), false);
  }

  // 5. File system manager unavailable -> bundle unavailable fail-closed.
  {
    const h = runLauncher({ fixture, omitFsm: true });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-engine] mount failed')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_BUNDLE_UNAVAILABLE');
    assert.equal(h.canvasCalls.length, 1, 'only the legacy canvas2d probe may create a canvas after the mount probe fails at package read');
  }

  // 6. Pipeline without renderer.renderFrame -> invalid pipeline fail-closed, no ok line.
  {
    const h = runLauncher({
      fixture,
      engineWrapper: (real) => Object.assign({}, real, {
        mountPipeline: {
          createWxMountPipeline(options) {
            const pipeline = real.mountPipeline.createWxMountPipeline(options);
            return Object.assign({}, pipeline, { renderer: null });
          },
        },
      }),
    });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_PIPELINE_INVALID');
    assert.equal(h.fakeGl.calls.length, 0);
    assert.equal(textOf(h.events).includes('mount game='), false);
  }

  // 7. Forged withMountTiming success outcome with frameMs=null -> rejected (never a misleading ok line).
  {
    const h = runLauncher({
      fixture,
      engineWrapper: (real) => Object.assign({}, real, {
        withMountTiming() {
          return {
            ok: true,
            status: 'ok',
            record: {
              ok: true,
              status: 'ok',
              gameId: GAME_ID,
              syncMs: 1,
              frameMs: null,
              frameMsStatus: 'not-measured',
              frameMsMeasured: false,
              renderer: 'not-wired',
            },
            logLine: `[audit-wx-engine] mount game=${GAME_ID} syncMs=1 frameMs=null frameMsStatus=not-measured renderer=not-wired`,
          };
        },
      }),
    });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    assertFailClosed(h.events, 'WX_ENGINE_MOUNT_PROBE_INVALID_TIMING_RESULT');
    assert.equal(textOf(h.events).includes('mount game='), false, 'forged round-trip success line must never be emitted as a success log');
  }
});

test('M468 old package shape, stub engine bundles, and no-engine builds keep legacy launcher output', async () => {
  // Old minimal AIR1 package (no SEC_TEMPLATES) with a real engine bundle: probe silently skipped.
  {
    const fixture = getLegacyShapeFixture();
    const h = runLauncher({ fixture });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    await waitFor(() => h.events.some((e) => e.text.includes('probe wasm instantiate ok: audit_font_shaper.wasm')));
    const joined = textOf(h.events);
    assert.ok(joined.includes('[audit-wx-engine] boot prewarm ok'), 'boot prewarm ok line must remain');
    assert.ok(joined.includes(`[audit-wx-build] subpackage loaded: ${GAME_ID}`));
    assert.ok(joined.includes('[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke'));
    assert.ok(!joined.includes('[audit-wx-engine] mount'), 'old minimal AIR1 must not emit mount probe lines');
    assert.deepEqual(h.events.filter((e) => e.level === 'error'), [], 'old package shape must not log errors');
    assert.equal(h.canvasCalls.length, 1, 'mount probe must skip before wx.createCanvas on old AIR1 shape');
    assert.equal(h.instPaths.filter((p) => p === 'audit_layout_kernel.wasm').length, 2, 'boot + legacy probe only (no extra mount wasm instantiate)');
  }

  // Stub engine bundle without mount API (old M437 shape): boot + legacy probes, no mount lines or errors.
  {
    const fixture = getTemplateEngineFixture();
    const h = runLauncher({
      fixture,
      engineWrapper: () => ({ bootWxAuditEngine: () => Promise.resolve({ ok: true }) }),
    });
    await waitFor(() => h.events.some((e) => e.text.startsWith('[audit-wx-build] air1 sections=')));
    const joined = textOf(h.events);
    assert.ok(joined.includes('[audit-wx-build] subpackage loaded'));
    assert.ok(joined.includes('[audit-wx-build] air1 sections='));
    assert.ok(!joined.includes('[audit-wx-engine] mount'), 'stub engine without mount API must stay silent');
    assert.deepEqual(h.events.filter((e) => e.level === 'error'), []);
    assert.equal(h.canvasCalls.length, 1, 'stub engine must not trigger the mount probe canvas');
  }

  // No engine bundle: launcher output stays purely legacy [audit-wx-build] probe logs.
  {
    const fixture = getNoEngineFixture();
    const h = runLauncher({ fixture });
    await waitFor(() => h.events.some((e) => e.text.includes('probe wasm instantiate ok: audit_font_shaper.wasm')));
    const joined = textOf(h.events);
    assert.ok(joined.includes(`[audit-wx-build] subpackage loaded: ${GAME_ID}`));
    assert.ok(joined.includes('[audit-wx-build] air1 sections='));
    assert.ok(joined.includes('[audit-wx-build] probe loadFont skipped: no font asset in package'));
    assert.ok(joined.includes('[audit-wx-build] probe canvas2d unavailable'));
    assert.ok(!joined.includes('[audit-wx-engine]'), 'no-engine launcher must not emit any audit-wx-engine lines');
    assert.ok(!joined.includes('mount'), 'no-engine launcher must not emit mount probe lines');
    assert.deepEqual(h.events.filter((e) => e.level === 'error'), []);
    assert.deepEqual(h.requireCalls, [], 'no-engine launcher must not call require');
    assert.equal(h.canvasCalls.length, 1, 'legacy canvas2d probe is the only canvas call');
  }
});
