// M1084 RESTOREDIFFOPT: _applyContextState diff-skip on fully tracked GL contexts.
//
// Compares the working-tree renderer against the fixed 40-hex commit oracle
// BASE_SHA = d502aa1cfbf4f3cce89b33993b61824aa411d7f9 (loaded via `git show`, never
// HEAD or a branch ref, and pinned by sha256 of its source bytes):
//  a) untrusted bare / partial / post-seed-broken contexts run the exact legacy
//     restore sequence (method names, argument values and order, plus every
//     getParameter / isEnabled query in the transcript deepStrictEqual to oracle);
//  b) fully tracked contexts skip redundant setters (strictly fewer GL calls than
//     baseline, zero getParameter/isEnabled during restore) and land on the exact
//     baseline physical realState matching saved;
//  c) simulated external game drains through wrapped mutators (single-field and
//     multi-field subsets) never leave residual physical state;
//  d) M1221 BLEND cap / _restoreBlendCap in finally, M1298 ACTIVE_TEXTURE restore,
//     VAO-first + AIR-VAO EAB rules and throwing-setter fail-closed paths hold;
//  e) non-vacuity: mutating diff-restore fields in renderer source turns parity RED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import {
  isFullyTrackedContext,
  readCachedTrackedParameter,
} from '../../src/air-composite/gl-state-tracker.mjs';

const BASE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const BASELINE_SOURCE_SHA256 = '40b5267ed99f501f7e214c21be57734efef19e198ba91242c0ab6eb4271ca075';
// Golden sha256 digests over deterministic oracle corpora (filled from fixed-sha
// baseline runs; baseline and current outputs are also deepStrictEqual-compared).
const GOLDEN_UNTRUSTED_TRACE_SHA256 = '7e7212be6c971f8b53c6c9ef7d5396b06568f1e3ed9e6aafb5b0b8d22752bd05';
const GOLDEN_RESTORE_REALSTATE_SHA256 = 'd5a5bbd552dda54272826d04a271ab6bfc63806e794dc28ebd21e5f2f0594157';

const WORKTREE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RENDERER_DIR = path.join(WORKTREE_ROOT, 'src', 'air-render');
const RENDERER_FILE = path.join(RENDERER_DIR, 'renderer.mjs');

let baselineModule = null;
let baselineSource = '';

function importSourceAsDataModule(source) {
  const rewritten = source.replace(/((?:from|import)\s*['"])(\.[^'"]+)(['"])/g, (_m, pre, rel, post) => {
    const abs = path.resolve(RENDERER_DIR, rel);
    return `${pre}${pathToFileURL(abs).href}${post}`;
  });
  const url = `data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`;
  return import(url);
}

test.before(async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  baselineSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-render/renderer.mjs`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.ok(baselineSource.includes('_applyContextState(saved) {'), 'oracle source contains _applyContextState');
  assert.equal(baselineSource.includes('readRestoreDiffMirror'), false, 'oracle predates diff restore');
  baselineModule = await importSourceAsDataModule(baselineSource);
});

const EXTRA_ENUMS = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  READ_FRAMEBUFFER: 0x8ca8,
  DRAW_FRAMEBUFFER: 0x8ca9,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
  READ_FRAMEBUFFER_BINDING: 0x8caa,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  CCW: 0x0901,
  CW: 0x0900,
  LESS: 0x0201,
  LEQUAL: 0x0203,
  GREATER: 0x0204,
  BACK: 0x0405,
  FRONT: 0x0404,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf3,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

function tag(value) {
  if (value === undefined) return { __undef: true };
  if (value === null || typeof value !== 'object') return value;
  if (value.__mockGlObject) return `${value.kind}#${value.id}`;
  if (value.__mockUniform) return `loc#${value.program}:${value.name}`;
  if (ArrayBuffer.isView(value) || Array.isArray(value)) return Array.from(value, tag);
  return `obj:${String(value.kind || 'unknown')}:${String(value.id || '')}`;
}

function sha256Of(value) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function createRecordingGL(options = {}) {
  const gl = createMockGL2();
  Object.assign(gl, EXTRA_ENUMS);
  const s = gl.state;
  const trace = [];
  const faults = Object.create(null);
  const undefinedParams = new Set(options.undefinedParams || []);

  s.drawFramebuffer = null;
  s.readFramebuffer = null;
  s.renderbuffer = null;
  s.blendColor = [0.05, 0.1, 0.15, 0.2];
  s.depthMask = true;
  s.depthFunc = gl.LEQUAL;
  s.cullFaceMode = gl.BACK;
  s.frontFace = gl.CCW;
  s.scissor = [3, 4, 300, 200];
  s.clearColor = [0.1, 0.2, 0.3, 0.4];
  s.blendFunc = [gl.ONE, gl.ZERO, gl.ONE, gl.ZERO];
  s.blendEquation = gl.FUNC_ADD;
  s.blendEquationAlpha = gl.FUNC_ADD;
  s.pixelStore = {
    [gl.UNPACK_FLIP_Y_WEBGL]: false,
    [gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [gl.UNPACK_ROW_LENGTH]: 0,
    [gl.UNPACK_SKIP_ROWS]: 0,
    [gl.UNPACK_SKIP_PIXELS]: 0,
    [gl.UNPACK_ALIGNMENT]: 4,
  };

  const vaoRec = (vao) => {
    let rec = s.vaos.get(vao);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      s.vaos.set(vao, rec);
    }
    return rec;
  };

  const recordCall = (method, args, result) => {
    gl.calls.push({ method, args, result });
    if (!gl.byMethod[method]) gl.byMethod[method] = [];
    gl.byMethod[method].push(args);
    trace.push({ method, args: args.map(tag), result: tag(result) });
  };

  const defineRaw = (name, impl) => {
    gl[name] = (...args) => {
      if (faults[name]) throw faults[name];
      const result = impl(...args);
      recordCall(name, args, result);
      return result;
    };
  };

  defineRaw('bindVertexArray', (vao) => {
    s.boundVao = vao || null;
    if (s.boundVao) vaoRec(s.boundVao);
  });
  defineRaw('deleteVertexArray', (vao) => {
    s.vaos.delete(vao);
    if (s.boundVao === vao) s.boundVao = null;
  });
  defineRaw('bindBuffer', (target, buf) => {
    const b = buf || null;
    if (target === gl.ARRAY_BUFFER) s.arrayBuffer = b;
    else if (target === gl.ELEMENT_ARRAY_BUFFER && s.boundVao) vaoRec(s.boundVao).elementBuffer = b;
  });
  defineRaw('activeTexture', (unit) => { s.activeTextureUnit = unit; });
  defineRaw('bindTexture', (target, tex) => {
    const t = tex || null;
    if (!s.textureUnits.has(s.activeTextureUnit)) s.textureUnits.set(s.activeTextureUnit, {});
    if (target === gl.TEXTURE_2D) s.textureUnits.get(s.activeTextureUnit)[gl.TEXTURE_2D] = t;
  });
  defineRaw('deleteTexture', (tex) => {
    if (tex) tex.deleted = true;
    for (const unitMap of s.textureUnits.values()) {
      if (unitMap[gl.TEXTURE_2D] === tex) unitMap[gl.TEXTURE_2D] = null;
    }
  });
  defineRaw('useProgram', (prog) => {
    s.currentProgram = prog || null;
    s.programsUsed.push(prog || null);
  });
  defineRaw('bindFramebuffer', (target, fb) => {
    const b = fb || null;
    if (target === gl.READ_FRAMEBUFFER) s.readFramebuffer = b;
    else if (target === gl.DRAW_FRAMEBUFFER) s.drawFramebuffer = b;
    else if (target === gl.FRAMEBUFFER) {
      s.readFramebuffer = b;
      s.drawFramebuffer = b;
    }
  });
  defineRaw('deleteFramebuffer', (fb) => {
    if (!fb) return;
    if (s.drawFramebuffer === fb) s.drawFramebuffer = null;
    if (s.readFramebuffer === fb) s.readFramebuffer = null;
  });
  defineRaw('bindRenderbuffer', (target, rb) => {
    if (target === gl.RENDERBUFFER) s.renderbuffer = rb || null;
  });
  defineRaw('deleteRenderbuffer', (rb) => {
    if (s.renderbuffer === rb) s.renderbuffer = null;
  });
  defineRaw('viewport', (x, y, w, h) => { s.viewport = [x, y, w, h]; });
  defineRaw('scissor', (x, y, w, h) => { s.scissor = [x, y, w, h]; });
  defineRaw('colorMask', (r, g, b, a) => { s.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]; });
  defineRaw('clearColor', (r, g, b, a) => { s.clearColor = [r, g, b, a]; });
  defineRaw('blendFunc', (sf, df) => { s.blendFunc = [sf, df, sf, df]; });
  defineRaw('blendFuncSeparate', (sr, dr, sa, da) => { s.blendFunc = [sr, dr, sa, da]; });
  defineRaw('blendEquation', (mode) => { s.blendEquation = mode; s.blendEquationAlpha = mode; });
  defineRaw('blendEquationSeparate', (rgb, alpha) => { s.blendEquation = rgb; s.blendEquationAlpha = alpha; });
  defineRaw('blendColor', (r, g, b, a) => { s.blendColor = [r, g, b, a]; });
  defineRaw('depthMask', (v) => { s.depthMask = Boolean(v); });
  defineRaw('depthFunc', (v) => { s.depthFunc = v; });
  defineRaw('cullFace', (v) => { s.cullFaceMode = v; });
  defineRaw('frontFace', (v) => { s.frontFace = v; });
  defineRaw('enable', (cap) => { s.enabledCaps.add(cap); });
  defineRaw('disable', (cap) => { s.enabledCaps.delete(cap); });
  defineRaw('pixelStorei', (pname, value) => { s.pixelStore[pname] = value; });

  gl.getParameter = (pname) => {
    if (faults.getParameter) throw faults.getParameter;
    let value;
    switch (pname) {
      case gl.VERTEX_ARRAY_BINDING: value = s.boundVao; break;
      case gl.ARRAY_BUFFER_BINDING: value = s.arrayBuffer; break;
      case gl.ELEMENT_ARRAY_BUFFER_BINDING: value = s.boundVao ? vaoRec(s.boundVao).elementBuffer : null; break;
      case gl.ACTIVE_TEXTURE: value = s.activeTextureUnit; break;
      case gl.TEXTURE_BINDING_2D: {
        const m = s.textureUnits.get(s.activeTextureUnit);
        value = m && m[gl.TEXTURE_2D] ? m[gl.TEXTURE_2D] : null;
        break;
      }
      case gl.CURRENT_PROGRAM: value = s.currentProgram; break;
      case gl.VIEWPORT: value = s.viewport.slice(); break;
      case gl.SCISSOR_BOX: value = s.scissor.slice(); break;
      case gl.COLOR_WRITEMASK: value = s.colorMask.slice(); break;
      case gl.COLOR_CLEAR_VALUE: value = s.clearColor.slice(); break;
      case gl.BLEND_COLOR: value = s.blendColor.slice(); break;
      case gl.BLEND_SRC_RGB: value = s.blendFunc[0]; break;
      case gl.BLEND_DST_RGB: value = s.blendFunc[1]; break;
      case gl.BLEND_SRC_ALPHA: value = s.blendFunc[2]; break;
      case gl.BLEND_DST_ALPHA: value = s.blendFunc[3]; break;
      case gl.BLEND_EQUATION_RGB: value = s.blendEquation; break;
      case gl.BLEND_EQUATION_ALPHA: value = s.blendEquationAlpha; break;
      case gl.DEPTH_WRITEMASK: value = s.depthMask; break;
      case gl.DEPTH_FUNC: value = s.depthFunc; break;
      case gl.CULL_FACE_MODE: value = s.cullFaceMode; break;
      case gl.FRONT_FACE: value = s.frontFace; break;
      case gl.FRAMEBUFFER_BINDING:
      case gl.DRAW_FRAMEBUFFER_BINDING:
        value = s.drawFramebuffer;
        break;
      case gl.READ_FRAMEBUFFER_BINDING: value = s.readFramebuffer; break;
      case gl.RENDERBUFFER_BINDING: value = s.renderbuffer; break;
      case gl.MAX_TEXTURE_SIZE: value = 8192; break;
      case gl.MAX_TEXTURE_IMAGE_UNITS: value = 16; break;
      case gl.MAX_RENDERBUFFER_SIZE: value = 8192; break;
      case gl.MAX_VIEWPORT_DIMS: value = [8192, 8192]; break;
      case gl.MAX_VARYING_VECTORS: value = 15; break;
      default:
        value = Object.prototype.hasOwnProperty.call(s.pixelStore, pname) ? s.pixelStore[pname] : 0;
        break;
    }
    if (undefinedParams.has(pname)) value = undefined;
    trace.push({ method: 'getParameter', args: [pname], result: tag(value) });
    return value;
  };
  gl.isEnabled = (cap) => {
    const value = s.enabledCaps.has(cap);
    trace.push({ method: 'isEnabled', args: [cap], result: value });
    return value;
  };

  if (Array.isArray(options.omitMethods)) {
    for (const name of options.omitMethods) delete gl[name];
  }
  return { gl, trace, faults, state: s };
}

const MINIMAL_BARE_OMIT = Object.freeze([
  'bindFramebuffer', 'depthMask', 'depthFunc', 'cullFace', 'frontFace',
  'blendColor', 'pixelStorei', 'deleteFramebuffer', 'bindRenderbuffer',
  'deleteRenderbuffer',
]);
const MINIMAL_BARE_UNDEFINED = Object.freeze([
  EXTRA_ENUMS.FRAMEBUFFER_BINDING, EXTRA_ENUMS.READ_FRAMEBUFFER_BINDING,
  EXTRA_ENUMS.DRAW_FRAMEBUFFER_BINDING, EXTRA_ENUMS.BLEND_COLOR,
  EXTRA_ENUMS.DEPTH_WRITEMASK, EXTRA_ENUMS.DEPTH_FUNC, EXTRA_ENUMS.CULL_FACE_MODE,
  EXTRA_ENUMS.FRONT_FACE,
]);

function makeEnv(kind, options = {}) {
  if (kind === 'bare') {
    const omitMethods = [...MINIMAL_BARE_OMIT, ...(options.omitMethods || [])];
    const undefinedParams = [...MINIMAL_BARE_UNDEFINED, ...(options.undefinedParams || [])];
    const env = createRecordingGL({ ...options, omitMethods, undefinedParams });
    return { ...env, kind };
  }
  const env = createRecordingGL(options);
  return { ...env, kind };
}

function capturePhysical(gl) {
  const s = gl.state;
  const unitTex = (u) => {
    const m = s.textureUnits.get(gl.TEXTURE0 + u);
    return m && m[gl.TEXTURE_2D] ? tag(m[gl.TEXTURE_2D]) : null;
  };
  const vao = s.boundVao ? s.vaos.get(s.boundVao) : null;
  return {
    vao: tag(s.boundVao),
    elementArrayBuffer: tag(vao && vao.elementBuffer ? vao.elementBuffer : null),
    arrayBuffer: tag(s.arrayBuffer),
    activeTexture: s.activeTextureUnit,
    textures: [unitTex(0), unitTex(1), unitTex(2)],
    unit5Texture: unitTex(5),
    program: tag(s.currentProgram),
    drawFramebuffer: tag(s.drawFramebuffer),
    readFramebuffer: tag(s.readFramebuffer),
    renderbuffer: tag(s.renderbuffer || null),
    viewport: s.viewport.slice(),
    colorMask: s.colorMask.slice(),
    clearColor: s.clearColor.slice(),
    blendFunc: s.blendFunc ? s.blendFunc.slice() : null,
    blendEquation: [s.blendEquation, s.blendEquationAlpha],
    blendColor: s.blendColor ? s.blendColor.slice() : null,
    scissorBox: s.scissor.slice(),
    depthMask: s.depthMask,
    depthFunc: s.depthFunc,
    cullFaceMode: s.cullFaceMode,
    frontFace: s.frontFace,
    caps: [gl.DEPTH_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST, gl.BLEND].map((c) => s.enabledCaps.has(c)),
  };
}

function makeFixtures(gl) {
  return {
    vaoA: 'foreign-vao-A',
    vaoB: 'foreign-vao-B',
    bufA: 'foreign-vbo-A',
    bufB: 'foreign-vbo-B',
    eabA: 'foreign-eab-A',
    eabB: 'foreign-eab-B',
    progA: 'foreign-prog-A',
    progB: 'foreign-prog-B',
    progC: 'foreign-prog-C',
    texA: 'foreign-tex-A',
    texB: 'foreign-tex-B',
    texC: 'foreign-tex-C',
    texD: 'foreign-tex-D',
    tex5: 'foreign-tex-unit5',
    fbA: 'foreign-fbo-A',
    fbB: 'foreign-fbo-B',
    rbA: 'foreign-rb-A',
  };
}

function bindUnit2d(gl, unit, tex) {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
}

// Seed a rich external state through wrapped GL setters (Three/game style).
function seedExternalA(gl) {
  const f = makeFixtures(gl);
  const call = (name, ...args) => { if (typeof gl[name] === 'function') gl[name](...args); };
  call('bindVertexArray', f.vaoA);
  call('bindBuffer', gl.ARRAY_BUFFER, f.bufA);
  call('bindBuffer', gl.ELEMENT_ARRAY_BUFFER, f.eabA);
  bindUnit2d(gl, 0, f.texA);
  bindUnit2d(gl, 1, f.texB);
  bindUnit2d(gl, 2, f.texC);
  bindUnit2d(gl, 5, f.tex5);
  call('activeTexture', gl.TEXTURE0 + 3);
  call('useProgram', f.progA);
  call('bindFramebuffer', gl.FRAMEBUFFER, f.fbA);
  call('bindRenderbuffer', gl.RENDERBUFFER, f.rbA);
  call('viewport', 7, 9, 777, 555);
  call('scissor', 11, 13, 222, 144);
  call('colorMask', true, false, true, false);
  call('clearColor', 0.13, 0.24, 0.35, 0.46);
  call('blendFuncSeparate', gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  call('blendEquationSeparate', gl.FUNC_ADD, gl.MAX);
  call('blendColor', 0.21, 0.31, 0.41, 0.51);
  call('depthMask', false);
  call('depthFunc', gl.GREATER);
  call('cullFace', gl.FRONT);
  call('frontFace', gl.CW);
  call('enable', gl.DEPTH_TEST);
  call('disable', gl.CULL_FACE);
  call('enable', gl.SCISSOR_TEST);
  call('disable', gl.STENCIL_TEST);
  call('disable', gl.BLEND);
}

const SETTER_METHODS = new Set([
  'bindVertexArray', 'bindBuffer', 'activeTexture', 'bindTexture', 'useProgram',
  'bindFramebuffer', 'bindRenderbuffer', 'viewport', 'scissor', 'colorMask',
  'clearColor', 'blendFunc', 'blendFuncSeparate', 'blendEquation',
  'blendEquationSeparate', 'blendColor', 'depthMask', 'depthFunc', 'cullFace',
  'frontFace', 'enable', 'disable', 'pixelStorei',
]);

function setterTrace(trace) {
  return trace.filter((entry) => SETTER_METHODS.has(entry.method));
}

function queryTrace(trace) {
  return trace.filter((entry) => entry.method === 'getParameter' || entry.method === 'isEnabled');
}

function clearTrace(env, gl) {
  env.trace.length = 0;
  if (typeof gl.clearCallLog === 'function') gl.clearCallLog();
}

function applyRestoreEntry(r, entry, saved) {
  if (entry === 'apply') {
    r._applyContextState(saved);
    return 'void';
  }
  if (entry === 'external') {
    r._externalGlState = saved;
    return r.restoreExternalGlState();
  }
  if (entry === 'legacy') {
    r._savedState = saved;
    return r.restoreRendererContextState();
  }
  throw new Error(`unknown restore entry ${entry}`);
}

// Run one untrusted restore scenario and return the full ordered GL transcript.
function runUntrustedRestore(mod, { kind, omitMethods, undefinedParams, entry, mutate }) {
  const env = makeEnv(kind, { omitMethods, undefinedParams });
  const { gl } = env;
  const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    seedExternalA(gl);
    assert.equal(isFullyTrackedContext(gl), false, `${kind}: precondition isFullyTrackedContext === false`);
    assert.equal(r.captureExternalGlState(), true);
    const saved = { ...r._externalGlState, caps: { ...r._externalGlState.caps }, textures: { ...r._externalGlState.textures } };
    // External writes before restore (bypassing any tracker, since untrusted).
    const f = makeFixtures(gl);
    gl.useProgram(f.progB);
    bindUnit2d(gl, 0, f.texD);
    gl.bindVertexArray(f.vaoB);
    gl.enable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    if (mutate) mutate(gl, f, r);
    const traceStart = env.trace.length;
    const ret = applyRestoreEntry(r, entry, saved);
    return {
      isFullyTracked: isFullyTrackedContext(gl),
      ret,
      restoreTrace: env.trace.slice(traceStart),
      realState: capturePhysical(gl),
    };
  } finally {
    r.dispose();
  }
}

// Run a trusted restore scenario on both baseline and current implementations.
function runTrustedScenario(mod, {
  mutate,
  entry = 'external',
  useExternalMirror = true,
} = {}) {
  const env = createRecordingGL();
  const { gl } = env;
  const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    seedExternalA(gl);
    assert.equal(isFullyTrackedContext(gl), true, 'tracked scenario precondition');
    let saved;
    if (useExternalMirror) {
      assert.equal(r.captureExternalGlState(), true);
      saved = r._externalGlState;
    } else {
      saved = r._snapshotContextState();
    }
    const before = capturePhysical(gl);
    if (mutate) mutate(gl, makeFixtures(gl), r, saved);
    clearTrace(env, gl);
    const ret = applyRestoreEntry(r, entry, saved);
    const restoreTrace = env.trace.slice();
    const after = capturePhysical(gl);
    return {
      before,
      after,
      ret,
      setters: setterTrace(restoreTrace),
      queries: queryTrace(restoreTrace),
      restoreTrace,
    };
  } finally {
    r.dispose();
  }
}

function assertTrustedMatchesBaseline(label, overrides = {}) {
  const expected = runTrustedScenario(baselineModule, overrides);
  const actual = runTrustedScenario(currentModule, overrides);
  assert.equal(actual.ret, expected.ret, `${label}: return value matches baseline`);
  assert.deepStrictEqual(actual.after, expected.after, `${label}: final realState matches baseline`);
  return { expected, actual };
}

test('oracle integrity: fixed 40-hex BASE_SHA, pinned source sha256, unchanged exports/prototype/arity and LF hygiene', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(createHash('sha256').update(baselineSource, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);
  assert.deepStrictEqual(Object.keys(currentModule).sort(), Object.keys(baselineModule).sort());
  for (const key of Object.keys(baselineModule)) {
    if (typeof baselineModule[key] === 'function') {
      assert.equal(currentModule[key].length, baselineModule[key].length, `${key}.length unchanged`);
    }
  }
  const protoNames = Object.getOwnPropertyNames(baselineModule.WebGL2InstancedRenderer.prototype);
  assert.deepStrictEqual(
    Object.getOwnPropertyNames(currentModule.WebGL2InstancedRenderer.prototype),
    protoNames,
    'prototype method surface unchanged (no public shape additions)',
  );
  for (const name of protoNames) {
    const b = Object.getOwnPropertyDescriptor(baselineModule.WebGL2InstancedRenderer.prototype, name).value;
    const cDesc = Object.getOwnPropertyDescriptor(currentModule.WebGL2InstancedRenderer.prototype, name);
    assert.equal(Boolean(cDesc && typeof cDesc.value === 'function'), typeof b === 'function', `prototype.${name} kind unchanged`);
    if (typeof b === 'function') assert.equal(cDesc.value.length, b.length, `prototype.${name}.length unchanged`);
  }
  assert.equal(currentModule.WebGL2InstancedRenderer.prototype._applyContextState.length, 1);
  const src = readFileSync(RENDERER_FILE, 'utf8');
  assert.equal(src.includes('\r'), false, 'renderer.mjs must use pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(src), false, 'renderer.mjs must not import node: builtins');
});

test('(a) non-trusted bare/partial/post-seed-broken contexts: full GL call transcript (incl. args + queries) deepStrictEqual to baseline', () => {
  const traces = [];
  const realStates = [];
  const variants = [
    { name: 'minimal-bare', kind: 'bare' },
    { name: 'partial-missing-deleteRenderbuffer', kind: 'partial', omitMethods: ['deleteRenderbuffer'] },
    { name: 'partial-missing-frontFace', kind: 'partial', omitMethods: ['frontFace'] },
    { name: 'minimal-bare-legacy-entry', kind: 'bare', entry: 'legacy' },
    { name: 'partial-apply-entry', kind: 'partial', omitMethods: ['deleteFramebuffer'], entry: 'apply' },
  ];
  for (const v of variants) {
    for (const extra of [{}, { program: 'dirty' }]) {
      const opts = {
        kind: v.kind,
        omitMethods: v.omitMethods,
        entry: v.entry || 'external',
        mutate: extra.program ? (gl, f) => {
          gl.useProgram(f.progC);
          gl.colorMask(false, false, true, true);
          gl.blendFunc(gl.ONE, gl.ONE);
          bindUnit2d(gl, 2, null);
        } : undefined,
      };
      const b = runUntrustedRestore(baselineModule, opts);
      const c = runUntrustedRestore(currentModule, opts);
      assert.equal(b.isFullyTracked, false);
      assert.equal(c.isFullyTracked, false);
      assert.ok(b.restoreTrace.length > 15, `${v.name}: untrusted baseline issues full setter sequence`);
      assert.deepStrictEqual(c.restoreTrace, b.restoreTrace, `${v.name}: full untrusted GL transcript (setters + queries) identical to baseline`);
      assert.deepStrictEqual(c.realState, b.realState, `${v.name}: final realState identical to baseline`);
      traces.push(c.restoreTrace);
      realStates.push(c.realState);
    }
  }

  // Seeded-then-untrusted contexts (getParameter or a wrapped setter replaced):
  // isFullyTrackedContext flips to false WITHOUT seeding side effects, so the
  // fallback must still emit the exact legacy restore call sequence.
  const breakers = [
    ['getParameter', (gl) => {
      const raw = gl.getParameter;
      gl.getParameter = (p) => raw(p);
    }],
    ['useProgram', (gl) => {
      const raw = gl.useProgram;
      gl.useProgram = (p) => raw(p);
    }],
    ['pixelStorei', (gl) => {
      const raw = gl.pixelStorei;
      gl.pixelStorei = (a, b) => raw(a, b);
    }],
  ];
  for (const [label, breakFn] of breakers) {
    for (const entry of ['external', 'legacy', 'apply']) {
      const run = (mod) => {
        const env = createRecordingGL();
        const { gl } = env;
        const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
        try {
          seedExternalA(gl);
          assert.equal(r.captureExternalGlState(), true);
          assert.equal(isFullyTrackedContext(gl), true);
          breakFn(gl);
          assert.equal(isFullyTrackedContext(gl), false, `${label}: guard flips false after replacement`);
          clearTrace(env, gl);
          const f = makeFixtures(gl);
          gl.useProgram(f.progC);
          gl.bindVertexArray(f.vaoB);
          const preRestoreIndex = env.trace.length;
          const ret = applyRestoreEntry(r, entry, r._externalGlState);
          return { ret, trace: env.trace.slice(preRestoreIndex), realState: capturePhysical(gl) };
        } finally {
          r.dispose();
        }
      };
      const b = run(baselineModule);
      const c = run(currentModule);
      assert.equal(c.ret, b.ret, `${label}/${entry}: return value matches`);
      assert.deepStrictEqual(c.trace, b.trace, `${label}/${entry}: exact fallback restore trace matches baseline`);
      assert.deepStrictEqual(c.realState, b.realState, `${label}/${entry}: final realState matches baseline`);
      traces.push(c.trace);
      realStates.push(c.realState);
    }
  }
  assert.ok(traces.length >= 12 && realStates.length >= 12, 'untrusted corpus exercised');
});

test('(a2) isFullyTrackedContext true but mirror miss (cachedColorMask.hit false / clearColor cache miss): falls back to verbatim baseline restore', () => {
  // Build the seed-time undefined param via createRecordingGL options (identity of
  // getParameter never changes, so isFullyTrackedContext stays strictly true).
  for (const [missPnameKey, pname] of [['COLOR_WRITEMASK', 0x0c23], ['COLOR_CLEAR_VALUE', EXTRA_ENUMS.COLOR_CLEAR_VALUE]]) {
    const run = (mod) => {
      const env = createRecordingGL({ undefinedParams: [pname] });
      const { gl } = env;
      const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
      try {
        seedExternalA(gl);
        assert.equal(r.captureExternalGlState(), true);
        assert.equal(isFullyTrackedContext(gl), true, `${missPnameKey}: context IS fully tracked`);
        if (missPnameKey === 'COLOR_WRITEMASK') {
          const hit = readCachedTrackedParameter(gl, gl.COLOR_WRITEMASK);
          assert.equal(hit.hit, false, 'cachedColorMask.hit is false');
        }
        const saved = { ...r._externalGlState, textures: { ...r._externalGlState.textures } };
        // Provide non-null quads in saved so setters WOULD fire in full restore.
        saved.colorMask = [true, false, true, false];
        saved.clearColor = [0.2, 0.3, 0.4, 0.5];
        saved.viewport = [12, 22, 300, 200];
        const f = makeFixtures(gl);
        gl.useProgram(f.progC);
        gl.bindVertexArray(f.vaoB);
        clearTrace(env, gl);
        r._applyContextState(saved);
        return { trace: env.trace.slice(), realState: capturePhysical(gl) };
      } finally {
        r.dispose();
      }
    };
    const b = run(baselineModule);
    const c = run(currentModule);
    assert.deepStrictEqual(c.trace, b.trace, `${missPnameKey} miss: full baseline GL call sequence replayed verbatim`);
    assert.ok(c.trace.some((e) => e.method === 'colorMask'), `${missPnameKey}: fallback actually issued colorMask setter`);
    assert.deepStrictEqual(c.realState, b.realState, `${missPnameKey} miss: final realState equals baseline`);
  }
});

test('(a3) enable/disable replaced after seed (cap mirror bypassed while isFullyTrackedContext stays true): non-BLEND caps restored verbatim', () => {
  const run = (mod) => {
    const env = createRecordingGL();
    const { gl } = env;
    const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
    try {
      seedExternalA(gl); // saved caps: DEPTH_TEST=true, CULL_FACE=false, SCISSOR_TEST=true, STENCIL_TEST=false, BLEND=false
      assert.equal(r.captureExternalGlState(), true);
      const saved = r._externalGlState;
      assert.equal(isFullyTrackedContext(gl), true);
      // Host replaces enable/disable after seed (identity guard for caps sees non-tracker wrappers).
      const rawEnable = gl.enable;
      const rawDisable = gl.disable;
      gl.enable = (cap) => rawEnable(cap);
      gl.disable = (cap) => rawDisable(cap);
      assert.equal(isFullyTrackedContext(gl), true, 'isFullyTrackedContext does not gate enable/disable identity');
      // Mutate caps through the non-tracker functions so the tracker's cap mirror goes stale.
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.enable(gl.STENCIL_TEST);
      clearTrace(env, gl);
      r._applyContextState(saved);
      return {
        realState: capturePhysical(gl),
        capSetterCount: env.trace.filter((e) => e.method === 'enable' || e.method === 'disable').length,
      };
    } finally {
      r.dispose();
    }
  };
  const b = run(baselineModule);
  const c = run(currentModule);
  assert.deepStrictEqual(c.realState, b.realState, 'stale cap mirror: non-BLEND caps still restored to exact baseline physical state');
  assert.deepStrictEqual(c.realState.caps, [true, false, true, false, false]);
  assert.equal(c.capSetterCount, 5, 'all 4 non-BLEND caps + 1 BLEND cap replayed when enable/disable wrappers replaced');
});

test('(b) fully tracked steady restore: redundant setters strictly reduced, zero queries, realState equals baseline and saved fields', () => {
  for (const entry of ['apply', 'external', 'legacy']) {
    const { expected, actual } = assertTrustedMatchesBaseline(`no-drift/${entry}`, { entry, useExternalMirror: entry !== 'apply' });
    const bCount = expected.setters.length;
    const cCount = actual.setters.length;
    assert.ok(bCount >= 25, `${entry}: baseline emits 25+ GL setter calls (got ${bCount})`);
    assert.ok(cCount < bCount, `${entry}: trusted restore issues strictly fewer GL setters (${cCount} < ${bCount})`);
    assert.ok(cCount <= 3, `${entry}: steady restore emits at most bindBuffer + _restoreBlendCap calls (got ${cCount}: ${JSON.stringify(actual.setters.map((s) => s.method))})`);
    assert.deepStrictEqual(actual.queries, [], `${entry}: diff restore issues zero getParameter/isEnabled queries`);
    assert.deepStrictEqual(actual.after, actual.before, `${entry}: physical realState identical to pre-restore external state`);
    const names = actual.setters.map((s) => s.method);
    for (const redundant of ['bindVertexArray', 'activeTexture', 'bindTexture', 'useProgram', 'bindFramebuffer', 'viewport', 'colorMask', 'clearColor', 'blendFuncSeparate', 'blendEquationSeparate', 'blendColor', 'scissor', 'depthMask', 'depthFunc', 'cullFace', 'frontFace']) {
      assert.equal(names.includes(redundant), false, `${entry}: redundant ${redundant} skipped`);
    }
    // _restoreBlendCap is preserved in finally (unconditional BLEND enable/disable once).
    const capCalls = actual.setters.filter((s) => s.method === 'enable' || s.method === 'disable');
    assert.equal(capCalls.length, 1, `${entry}: exactly one BLEND cap call from _restoreBlendCap`);
    assert.equal(capCalls[0].method, 'disable', `${entry}: saved.caps.BLEND === false -> disable(BLEND)`);
  }

  // Partial drift: only program + blendFunc changed externally -> only those (and BLEND/bindBuffer) replay.
  const partial = assertTrustedMatchesBaseline('partial-drift', {
    mutate: (gl, f) => {
      gl.useProgram(f.progB);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
    },
  });
  assert.ok(partial.actual.setters.length < partial.expected.setters.length);
  assert.deepStrictEqual(partial.actual.after, partial.actual.before, 'partial drift fully restored to saved physical state');
  const partialMethods = partial.actual.setters.map((s) => s.method);
  assert.deepStrictEqual(partialMethods, ['bindBuffer', 'useProgram', 'blendFuncSeparate', 'disable'], 'only changed setters + unconditional bindBuffer/BLEND cap replayed in legacy order');
});

test('(c) simulated game drain through wrapped mutators: single-field and multi-field subsets restore exact realState', () => {
  const singleFieldMutations = [
    ['vao', (gl, f) => gl.bindVertexArray(f.vaoB)],
    ['arrayBuffer', (gl, f) => gl.bindBuffer(gl.ARRAY_BUFFER, f.bufB)],
    ['program', (gl, f) => gl.useProgram(f.progB)],
    ['program-null', (gl) => gl.useProgram(null)],
    ['tex0', (gl, f) => bindUnit2d(gl, 0, f.texD)],
    ['tex1', (gl, f) => bindUnit2d(gl, 1, null)],
    ['tex2', (gl, f) => bindUnit2d(gl, 2, f.texD)],
    ['activeTexture-drift-only', (gl) => gl.activeTexture(gl.TEXTURE0 + 1)],
    ['activeTexture-foreign-unit', (gl) => gl.activeTexture(gl.TEXTURE0 + 5)],
    ['framebuffer', (gl, f) => gl.bindFramebuffer(gl.FRAMEBUFFER, f.fbB)],
    ['readFramebuffer-only', (gl, f) => gl.bindFramebuffer(gl.READ_FRAMEBUFFER, f.fbB)],
    ['drawFramebuffer-only', (gl, f) => gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, f.fbB)],
    ['viewport', (gl) => gl.viewport(1, 2, 333, 222)],
    ['colorMask', (gl) => gl.colorMask(false, false, false, true)],
    ['clearColor', (gl) => gl.clearColor(0.9, 0.8, 0.7, 0.6)],
    ['blendFunc', (gl) => gl.blendFunc(gl.ONE, gl.ONE)],
    ['blendEquation', (gl) => gl.blendEquation(gl.FUNC_SUBTRACT !== undefined ? gl.FUNC_SUBTRACT : 0x800a)],
    ['blendEquationSeparate', (gl) => gl.blendEquationSeparate(0x800a, gl.FUNC_ADD)],
    ['blendColor', (gl) => gl.blendColor(0.9, 0.7, 0.5, 0.3)],
    ['scissor', (gl) => gl.scissor(50, 60, 70, 80)],
    ['depthMask', (gl) => gl.depthMask(true)],
    ['depthFunc', (gl) => gl.depthFunc(gl.LESS)],
    ['cullFace', (gl) => gl.cullFace(gl.BACK)],
    ['frontFace', (gl) => gl.frontFace(gl.CCW)],
    ['cap-DEPTH_TEST', (gl) => gl.disable(gl.DEPTH_TEST)],
    ['cap-CULL_FACE', (gl) => gl.enable(gl.CULL_FACE)],
    ['cap-SCISSOR_TEST', (gl) => gl.disable(gl.SCISSOR_TEST)],
    ['cap-STENCIL_TEST', (gl) => gl.enable(gl.STENCIL_TEST)],
    ['cap-BLEND', (gl) => gl.enable(gl.BLEND)],
  ];
  for (const [name, mutate] of singleFieldMutations) {
    const { expected, actual } = assertTrustedMatchesBaseline(`single/${name}`, { mutate, entry: 'external' });
    assert.deepStrictEqual(actual.after, actual.before, `single/${name}: physical realState fully restored to pre-drain state`);
    assert.ok(actual.setters.length < expected.setters.length, `single/${name}: fewer setters than baseline (${actual.setters.length} < ${expected.setters.length})`);
    assert.deepStrictEqual(actual.queries, [], `single/${name}: zero getParameter/isEnabled during restore`);
  }

  // Deterministic multi-field drain subsets across all public restore entry points.
  let seed = 0x9e3779b9;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const entries = ['external', 'legacy', 'apply'];
  for (let step = 0; step < 24; step += 1) {
    const pick = [];
    for (let k = 0; k < singleFieldMutations.length; k += 1) {
      if (rand() < 0.3) pick.push(k);
    }
    const entry = entries[step % entries.length];
    const mutate = (gl, f) => {
      for (const k of pick) singleFieldMutations[k][1](gl, f);
      if (step % 4 === 0) gl.activeTexture(gl.TEXTURE0 + 4);
    };
    const { actual } = assertTrustedMatchesBaseline(`multi-${step}/${entry}`, { mutate, entry });
    assert.deepStrictEqual(actual.after, actual.before, `multi-${step}/${entry}: realState matches pre-drain state`);
  }
});

test('(c2) AIR-VAO entry EAB rule and real drawPlan interleave on trusted context match baseline realState', () => {
  const run = (mod) => {
    const env = createRecordingGL();
    const { gl } = env;
    const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
    try {
      // Start with AIR's own VAO ambient-bound so EAB restore IS permitted by contract.
      gl.bindVertexArray(r.vao);
      const ownEab = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ownEab);
      gl.useProgram(r.program);
      assert.equal(isFullyTrackedContext(gl), true);
      assert.equal(r.captureExternalGlState(), true);
      const before = capturePhysical(gl);
      const f = makeFixtures(gl);
      // External code switches to a foreign VAO (its EAB belongs to that foreign VAO).
      gl.bindVertexArray(f.vaoB);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, f.eabB);
      gl.useProgram(f.progB);
      clearTrace(env, gl);
      r.restoreExternalGlState();
      const afterForeignEab = capturePhysical(gl);

      // Keep AIR VAO bound and overwrite its EAB: skipping bindVertexArray(r.vao)
      // must NOT skip the EAB restore branch.
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, f.eabB);
      clearTrace(env, gl);
      r.restoreExternalGlState();
      const secondRestoreTrace = env.trace.slice();
      const afterSameVaoEab = capturePhysical(gl);
      // Real drawPlan interleave on the fully tracked context (frame + standalone).
      seedExternalA(gl);
      const preFrame = capturePhysical(gl);
      r.beginFrame({ clear: true, color: [0.2, 0.3, 0.4, 1] });
      const plan = {
        instances: new Float32Array(2 * 44),
        count: 2,
        batchesInfo: [{ firstInstance: 0, count: 2, scissor: [10, 20, 100, 80] }],
      };
      r.drawPlan(plan);
      const midFrame = capturePhysical(gl);
      r.endFrame();
      const postFrame = capturePhysical(gl);
      const midFrameDrawCount = gl.state.draws.length;
      const drawsBeforeStandalone = midFrameDrawCount;
      r.drawPlan(plan);
      const postStandalone = capturePhysical(gl);
      const standaloneDraws = gl.state.draws.length - drawsBeforeStandalone;
      return {
        before,
        afterForeignEab,
        afterSameVaoEab,
        ownEabTag: tag(ownEab),
        secondBindVertexArrayCalls: secondRestoreTrace.filter((e) => e.method === 'bindVertexArray').length,
        secondEabBindBufferCalls: secondRestoreTrace.filter((e) => e.method === 'bindBuffer' && e.args[0] === gl.ELEMENT_ARRAY_BUFFER).length,
        preFrame,
        midFrame,
        postFrame,
        postStandalone,
        drawsInFrame: midFrameDrawCount,
        standaloneDraws,
        totalDraws: gl.state.draws.length,
      };
    } finally {
      r.dispose();
    }
  };
  const b = run(baselineModule);
  const c = run(currentModule);
  assert.deepStrictEqual(c.before, b.before, 'entry physical realState matches baseline');
  assert.deepStrictEqual(c.afterForeignEab, b.afterForeignEab, 'foreign VAO -> AIR VAO restore realState matches baseline');
  assert.deepStrictEqual(c.afterSameVaoEab, b.afterSameVaoEab, 'AIR VAO EAB restore realState matches baseline');
  assert.equal(c.afterForeignEab.elementArrayBuffer, c.ownEabTag, 'EAB on AIR VAO restored after foreign VAO switch');
  assert.equal(c.afterSameVaoEab.elementArrayBuffer, c.ownEabTag, 'EAB on AIR VAO restored even when bindVertexArray skipped');
  assert.equal(c.afterSameVaoEab.vao, c.before.vao);
  assert.equal(c.secondBindVertexArrayCalls, 0, 'diff path skips redundant bindVertexArray(r.vao)');
  assert.equal(c.secondEabBindBufferCalls, 1, 'EAB bindBuffer still issued on AIR VAO');
  assert.deepStrictEqual(c.postFrame, c.preFrame, 'endFrame restores exact pre-frame external state on tracked context');
  assert.deepStrictEqual(c.postStandalone, c.preFrame, 'standalone drawPlan restores exact entry external state on tracked context');
  assert.ok(c.standaloneDraws > 0, 'standalone drawPlan emitted real draws');
});

test('(d) M1298 ACTIVE_TEXTURE, M1221 _restoreBlendCap and throwing-setter finally semantics hold on trusted diff path', () => {
  // M1298: mid-loop bindTexture failure still restores saved ACTIVE_TEXTURE in finally.
  const runThrowingBindTexture = (mod) => {
    const env = createRecordingGL();
    const { gl } = env;
    const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
    try {
      seedExternalA(gl);
      // Change saved ACTIVE_TEXTURE to unit 2 while leaving unit bindings intact.
      gl.activeTexture(gl.TEXTURE0 + 2);
      assert.equal(r.captureExternalGlState(), true);
      const savedActive = r._externalGlState.activeTexture;
      // Drift unit 0 texture so restore must call bindTexture on unit 0 and activeTexture(unit 0).
      bindUnit2d(gl, 0, makeFixtures(gl).texD);
      gl.enable(gl.BLEND); // AIR-like BLEND residue while saved.caps.BLEND is false.
      assert.equal(isFullyTrackedContext(gl), true);
      env.faults.bindTexture = new Error('injected bindTexture failure');
      const ok = r.restoreExternalGlState();
      delete env.faults.bindTexture;
      return {
        ok,
        savedActive,
        physicalActive: gl.state.activeTextureUnit,
        blendOn: gl.state.enabledCaps.has(gl.BLEND),
        realState: capturePhysical(gl),
      };
    } finally {
      r.dispose();
    }
  };
  const tb = runThrowingBindTexture(baselineModule);
  const tc = runThrowingBindTexture(currentModule);
  assert.equal(tc.ok, false, 'restoreExternalGlState reports failure on bindTexture throw');
  assert.deepStrictEqual(tc, tb, 'bindTexture throw: ACTIVE_TEXTURE + BLEND + realState outcome matches baseline');
  assert.equal(tc.physicalActive, tc.savedActive, 'ACTIVE_TEXTURE restored to saved value in finally despite throw');

  // M1221: throwing blendFuncSeparate / depthFunc during restore still restores BLEND in finally.
  for (const faultMethod of ['blendFuncSeparate', 'depthFunc']) {
    const runPublicFault = (mod) => {
      const env = createRecordingGL();
      const { gl } = env;
      const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
      try {
        seedExternalA(gl);
        assert.equal(r.captureExternalGlState(), true);
        assert.equal(r.captureExternalGlState(), true);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.depthFunc(gl.LESS);
        assert.equal(isFullyTrackedContext(gl), true);
        // restoreRendererContextState uses _savedState from beginFrame: populate it too.
        r._savedState = { ...r._externalGlState };
        env.faults[faultMethod] = new Error(`injected ${faultMethod} failure`);
        const externalOk = r.restoreExternalGlState();
        const blendAfterExternal = gl.state.enabledCaps.has(gl.BLEND);
        const legacyOk = r.restoreRendererContextState();
        delete env.faults[faultMethod];
        return { externalOk, legacyOk, blendAfterExternal, blendAfterLegacy: gl.state.enabledCaps.has(gl.BLEND) };
      } finally {
        r.dispose();
      }
    };
    const pb = runPublicFault(baselineModule);
    const pc = runPublicFault(currentModule);
    assert.deepStrictEqual(pc, pb, `${faultMethod} public wrapper throw handling matches baseline`);
    assert.deepStrictEqual(pc, { externalOk: false, legacyOk: false, blendAfterExternal: false, blendAfterLegacy: false });
    const runDirect = (mod) => {
      const env = createRecordingGL();
      const { gl } = env;
      const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
      try {
        seedExternalA(gl);
        assert.equal(r.captureExternalGlState(), true);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.depthFunc(gl.LESS);
        const saved = r._externalGlState;
        const savedUniform = { marker: true };
        r._uniformWriteCache.set('uMarker', savedUniform);
        let thrown = null;
        env.faults[faultMethod] = new Error(`boom-${faultMethod}`);
        try {
          r._applyContextState(saved);
        } catch (err) {
          thrown = err && err.message;
        }
        delete env.faults[faultMethod];
        return {
          thrown,
          blendOn: gl.state.enabledCaps.has(gl.BLEND),
          cacheSize: r._uniformWriteCache.size,
          activeTexture: gl.state.activeTextureUnit,
        };
      } finally {
        r.dispose();
      }
    };
    const b = runDirect(baselineModule);
    const c = runDirect(currentModule);
    assert.deepStrictEqual(c, b, `${faultMethod} throw: direct _applyContextState throw/finally/cache behavior matches baseline`);
    assert.equal(c.thrown, `boom-${faultMethod}`, `${faultMethod}: injected fault really fired (path exercised)`);
    assert.equal(c.blendOn, false, `${faultMethod} throw: _restoreBlendCap still disabled BLEND in finally`);
    assert.equal(c.cacheSize, 0, `${faultMethod} throw: M562 uniform write cache still cleared`);
  }
});

test('(b2) viewport/scissor proxy safety: proxied fields never skip setter calls and match baseline realState', () => {
  const run = (mod) => {
    const env = createRecordingGL();
    const { gl } = env;
    const rawViewport = gl.viewport;
    const proxyState = { mapping: 'letterbox', nativeW: 800, nativeH: 600, bypass: false };
    const proxy = (...args) => { void args; return rawViewport(0, 0, 400, 300); };
    proxy.__airViewportProxyState = proxyState;
    gl.viewport = proxy;
    const r = mod.createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
    try {
      seedExternalA(gl);
      assert.equal(r.captureExternalGlState(), true);
      assert.equal(isFullyTrackedContext(gl), true, 'viewport proxy context can still be fully tracked');
      const saved = { ...r._externalGlState, viewport: [5, 6, 300, 200] };
      // Call viewport through the proxy (unwrapped) and through non-wrapped path.
      gl.viewport(99, 99, 10, 10);
      clearTrace(env, gl);
      r._applyContextState(saved);
      return {
        calls: env.trace.filter((e) => e.method === 'viewport' || e.method === 'getParameter').map((e) => e.method),
        viewport: gl.state.viewport.slice(),
      };
    } finally {
      r.dispose();
    }
  };
  const b = run(baselineModule);
  const c = run(currentModule);
  assert.deepStrictEqual(c, b, 'proxied viewport restore never skips gl.viewport and matches baseline');
  assert.ok(c.calls.includes('viewport'), 'gl.viewport setter issued on proxied context');
});

function collectGoldenCorpus(mod) {
  const untrustedTraces = [];
  const untrustedStates = [];
  const untrustedVariants = [
    { kind: 'bare' },
    { kind: 'partial', omitMethods: ['deleteRenderbuffer'] },
    { kind: 'bare', entry: 'legacy' },
    { kind: 'partial', omitMethods: ['frontFace'], entry: 'apply' },
  ];
  for (const v of untrustedVariants) {
    const res = runUntrustedRestore(mod, {
      kind: v.kind,
      omitMethods: v.omitMethods,
      entry: v.entry || 'external',
      mutate: (gl, f) => {
        gl.useProgram(f.progC);
        gl.colorMask(false, true, false, true);
        gl.enable(gl.BLEND);
        bindUnit2d(gl, 1, f.texD);
      },
    });
    untrustedTraces.push(res.restoreTrace);
    untrustedStates.push(res.realState);
  }

  const realStates = untrustedStates.slice();
  const trustedMutations = [
    undefined,
    (gl, f) => { gl.useProgram(f.progB); },
    (gl, f) => { bindUnit2d(gl, 0, f.texD); bindUnit2d(gl, 2, null); },
    (gl, f) => {
      gl.bindVertexArray(f.vaoB);
      gl.bindBuffer(gl.ARRAY_BUFFER, f.bufB);
      gl.useProgram(null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, f.fbB);
      gl.viewport(9, 8, 640, 360);
      gl.scissor(1, 2, 30, 40);
      gl.colorMask(false, true, true, false);
      gl.clearColor(0.5, 0.4, 0.3, 0.2);
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
      gl.blendEquationSeparate(0x800a, gl.FUNC_ADD);
      gl.blendColor(0.9, 0.9, 0.1, 0.2);
      gl.depthMask(true);
      gl.depthFunc(gl.LESS);
      gl.cullFace(gl.BACK);
      gl.frontFace(gl.CCW);
      gl.enable(gl.BLEND);
      gl.disable(gl.SCISSOR_TEST);
      gl.activeTexture(gl.TEXTURE0 + 5);
    },
  ];
  for (const entry of ['apply', 'external', 'legacy']) {
    for (const mutate of trustedMutations) {
      const res = runTrustedScenario(mod, { entry, mutate });
      realStates.push(res.after);
    }
  }
  return { untrustedTraces, realStates };
}

test('fixed golden sha256 oracles over baseline untrusted traces and post-restore realState corpora', () => {
  const b = collectGoldenCorpus(baselineModule);
  const c = collectGoldenCorpus(currentModule);
  const bTraceSha = sha256Of(b.untrustedTraces);
  const bStateSha = sha256Of(b.realStates);
  const cTraceSha = sha256Of(c.untrustedTraces);
  const cStateSha = sha256Of(c.realStates);
  if (process.env.M1084_PRINT_GOLDEN === '1') {
    console.log('M1084_GOLDEN', JSON.stringify({ bTraceSha, bStateSha }));
  }
  assert.deepStrictEqual(c.untrustedTraces, b.untrustedTraces, 'current untrusted traces equal baseline corpus');
  assert.deepStrictEqual(c.realStates, b.realStates, 'current post-restore realStates equal baseline corpus');
  assert.equal(bTraceSha, GOLDEN_UNTRUSTED_TRACE_SHA256, 'baseline untrusted trace sha256 matches fixed golden');
  assert.equal(cTraceSha, GOLDEN_UNTRUSTED_TRACE_SHA256, 'current untrusted trace sha256 matches fixed golden');
  assert.equal(bStateSha, GOLDEN_RESTORE_REALSTATE_SHA256, 'baseline realState sha256 matches fixed golden');
  assert.equal(cStateSha, GOLDEN_RESTORE_REALSTATE_SHA256, 'current realState sha256 matches fixed golden');
});

test('(e) non-vacuity source-mutation negatives: dropping diff restore of program or blend factors turns parity assertions RED', async () => {
  const liveSrc = readFileSync(RENDERER_FILE, 'utf8');
  assert.ok(liveSrc.includes('function applyContextStateDiff('), 'diff helper present in source');

  const makeMutant = async (label, mutateBody) => {
    const dStart = liveSrc.indexOf('function applyContextStateDiff(');
    const dEnd = liveSrc.indexOf('export class WebGL2InstancedRenderer {', dStart);
    assert.ok(dStart > 0 && dEnd > dStart);
    const body = liveSrc.slice(dStart, dEnd);
    const changed = mutateBody(body);
    assert.notEqual(changed, body, `${label}: mutation target string matched inside applyContextStateDiff`);
    const src = liveSrc.slice(0, dStart) + changed + liveSrc.slice(dEnd);
    return importSourceAsDataModule(src);
  };

  const programMutant = await makeMutant('skip program restore', (body) => {
    assert.ok(body.includes('if (live.program !== savedProgram) gl.useProgram(savedProgram);'));
    return body.replace('if (live.program !== savedProgram) gl.useProgram(savedProgram);', 'if (false) gl.useProgram(savedProgram);');
  });
  const blendMutant = await makeMutant('skip blend factor restore', (body) => {
    assert.ok(body.includes('if (!blendFactorsMatch) {'));
    return body.replace('if (!blendFactorsMatch) {', 'if (false) {');
  });

  const verifyProgramAndBlendRestored = (mod) => {
    const scenario = {
      mutate: (gl, f) => {
        gl.useProgram(f.progC);
        gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE);
      },
      entry: 'external',
    };
    const expected = runTrustedScenario(baselineModule, scenario);
    const actual = runTrustedScenario(mod, scenario);
    assert.deepStrictEqual(actual.after, expected.after, 'M1084 realState parity against baseline must hold after external program/blend drain');
    assert.deepStrictEqual(actual.after, actual.before, 'M1084 realState parity assertion must hold after external program/blend drain');
  };

  // Sanity: baseline and unmodified current pass the exact same verifier.
  verifyProgramAndBlendRestored(baselineModule);
  verifyProgramAndBlendRestored(currentModule);

  for (const [name, mutant] of [['program-skip mutant', programMutant], ['blend-skip mutant', blendMutant]]) {
    assert.throws(
      () => verifyProgramAndBlendRestored(mutant),
      (err) => {
        assert.equal(err && err.name, 'AssertionError', `${name} must fail via AssertionError, got ${err && err.stack}`);
        assert.ok(String(err.message).includes('M1084 realState parity'), `${name} fails on the realState parity assertion itself: ${err.message}`);
        return true;
      },
      `${name}: verifier turns RED`,
    );
  }
});
