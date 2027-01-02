import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as currentModule from '../../src/air-composite/group-layer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const SOURCE_REL = 'src/air-composite/group-layer.mjs';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COMPOSITE_DIR = path.join(REPO_ROOT, 'src', 'air-composite');
const OUT_ROOT = path.join(REPO_ROOT, 'out');
const WASM_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);

let baselineModule = null;
let mirrorDir = null;

test.before(async () => {
  currentModule.clearGroupBoundsKernel();
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${SOURCE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.ok(source.includes('export function createLayerCompositor('), 'baseline group-layer source loaded');
  const rebased = source.replace(/from '(\.[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(COMPOSITE_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  mkdirSync(OUT_ROOT, { recursive: true });
  mirrorDir = path.join(OUT_ROOT, `group-layer-opt-baseline-${process.pid}-${Date.now()}`);
  mkdirSync(mirrorDir, { recursive: true });
  const baselineFile = path.join(mirrorDir, 'group-layer-baseline.mjs');
  writeFileSync(baselineFile, rebased, 'utf8');
  try {
    baselineModule = await import(pathToFileURL(baselineFile).href);
  } catch (err) {
    rmSync(mirrorDir, { recursive: true, force: true });
    mirrorDir = null;
    throw err;
  }
  assert.ok(typeof baselineModule.createLayerCompositor === 'function');
});

test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
  currentModule.clearGroupBoundsKernel();
  if (mirrorDir) rmSync(mirrorDir, { recursive: true, force: true });
});

const PUBLIC_EXPORTS = [
  'IDENTITY_MATRIX_2D',
  'LINEAR_BLEND_MODES',
  'GROUP_BOUNDS_KERNEL_ABI_VERSION',
  'GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS',
  'GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS',
  'GROUP_BOUNDS_KERNEL_OUT_FLAG_UNION',
  'GROUP_BOUNDS_KERNEL_INSET_SENTINEL',
  'GROUP_BOUNDS_KERNEL_REQUIRED_EXPORTS',
  'GROUP_BOUNDS_KERNEL_STAGING_EXPORT',
  'GROUP_BOUNDS_KERNEL_ERROR_CODE',
  'GROUP_LAYER_MAX_DIMENSION',
  'GROUP_LAYER_EXTENT_ERROR_CODE',
  'GroupBoundsKernelError',
  'clearGroupBoundsKernel',
  'classifyLayerBlendMode',
  'composeCssBlendPremult',
  'computeCssBlendColor',
  'computeGroupPaintBounds',
  'createLayerCompositor',
  'filterBlurOutset',
  'getGroupBoundsKernel',
  'groupLayerShaderSources',
  'multiplyAffine2D',
  'normalizeBlendHook',
  'normalizeGroupFilter',
  'normalizeGroupOpacity',
  'normalizeLayerBlendMode',
  'normalizeMatrix2D',
  'parseShadowOutset',
  'parseShadowOutsetInput',
  'setGroupBoundsKernel',
  'shadowOutsetFor',
  'shouldAllocateGroupLayer',
];

function makeNormalizer() {
  const seen = new WeakMap();
  function visit(value, depth) {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'number' || t === 'string' || t === 'boolean') return value;
    if (t === 'bigint') return String(value);
    if (t === 'function') return `[fn:${value.name || 'anonymous'}]`;
    if (t !== 'object') return String(value);
    if (value.__mockKind === 'uniformLocation') {
      return { $loc: visit(value.program, depth + 1), name: value.name };
    }
    if (value.__mockKind) {
      return { $gl: value.__mockKind, id: value.id };
    }
    if (ArrayBuffer.isView(value)) {
      return { $typed: value.constructor.name, data: Array.from(value) };
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) return '[circular]';
      seen.set(value, true);
      const out = value.map((item) => visit(item, depth + 1));
      seen.delete(value);
      return out;
    }
    if (value instanceof Map) {
      const out = [];
      for (const [k, v] of value.entries()) out.push([visit(k, depth + 1), visit(v, depth + 1)]);
      return { $map: out };
    }
    if (value instanceof Set) return { $set: Array.from(value, (v) => visit(v, depth + 1)) };
    if (seen.has(value)) return '[circular]';
    seen.set(value, true);
    const out = {};
    for (const key of Object.keys(value)) {
      if (key === 'savedState' && depth > 2) continue;
      out[key] = visit(value[key], depth + 1);
    }
    seen.delete(value);
    return out;
  }
  return visit;
}

function snapshotArg(arg, depth = 0) {
  if (arg === null || arg === undefined) return arg;
  const t = typeof arg;
  if (t === 'number' || t === 'string' || t === 'boolean') return arg;
  if (ArrayBuffer.isView(arg)) return Array.from(arg);
  if (Array.isArray(arg)) return arg.map((v) => snapshotArg(v, depth + 1));
  if (arg.__mockKind === 'uniformLocation') return { locOf: arg.program.id, name: arg.name };
  if (arg.__mockKind) return { glObj: arg.__mockKind, id: arg.id };
  if (t === 'object' && depth < 4) {
    const out = {};
    for (const k of Object.keys(arg).sort()) {
      if (k === 'attachments' || k === 'uniforms' || k === 'shaders' || k === 'params' || k === 'copies') continue;
      out[k] = snapshotArg(arg[k], depth + 1);
    }
    return out;
  }
  return typeof arg === 'function' ? '[fn]' : String(arg);
}

function createInstrumentedEnv(options = {}) {
  const env = createMockGL(options);
  const gl = env.gl;
  const chronological = [];
  const injectedErrors = options.getErrorSequence ? options.getErrorSequence.slice() : null;
  let injectedIndex = 0;
  // Wrap EVERY function on gl (including mock's own methods) so all calls —
  // getParameter, getUniformLocation, drawArrays, bind*, uniform* AND getError —
  // land in ONE single chronological stream in exact invocation order.
  for (const key of Object.keys(gl)) {
    const fn = gl[key];
    if (typeof fn !== 'function') continue;
    gl[key] = function wrappedGlMethod(...args) {
      const result = fn.apply(this, args);
      chronological.push({
        gl: key,
        args: args.map((v) => snapshotArg(v)),
      });
      return result;
    };
  }
  // Always install an explicit getError recorder so every getError call (and its
  // return value or thrown error) is logged in exact chronological position.
  const realGetError = typeof gl.getError === 'function' ? gl.getError : null;
  gl.getError = function getError(...args) {
    try {
      let code;
      if (injectedErrors && injectedIndex < injectedErrors.length) {
        const next = injectedErrors[injectedIndex++];
        if (next && typeof next === 'object' && next.throwMessage) throw new Error(next.throwMessage);
        code = next || 0;
      } else {
        code = realGetError ? realGetError.apply(this, args) : 0;
      }
      chronological.push({ gl: 'getError', args: args.map((v) => snapshotArg(v)), returns: code || 0 });
      return code || 0;
    } catch (err) {
      chronological.push({ gl: 'getError', args: args.map((v) => snapshotArg(v)), throws: String(err && err.message || err) });
      throw err;
    }
  };
  return {
    env,
    gl,
    drainCalls() {
      return chronological.splice(0, chronological.length);
    },
  };
}

function makeHostTarget(env, width, height) {
  const gl = env.gl;
  const tex = env.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
  gl.bindTexture(gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function makeCustomProgram(env, sourceSuffix = '') {
  const gl = env.gl;
  const program = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){}\n');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;\nuniform float u_opacity;\nout vec4 o;\nvoid main(){o=vec4(u_opacity);}\n' + sourceSuffix);
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  return program;
}

function errorSummary(err) {
  return {
    threw: true,
    name: err && err.name ? err.name : typeof err,
    message: err && err.message !== undefined ? String(err.message) : String(err),
    code: err && err.code !== undefined ? err.code : null,
    unsupported: err && err.unsupported !== undefined ? Boolean(err.unsupported) : undefined,
  };
}

function runScenario(mod, plan) {
  const inst = createInstrumentedEnv({ defaultViewportWidth: 1280, defaultViewportHeight: 800 });
  const { env, gl } = inst;
  const normalize = makeNormalizer();
  const log = [];
  const hookLog = [];
  let hostFb = null;
  if (plan.hostTarget) {
    const host = makeHostTarget(env, 1280, 800);
    hostFb = host.fb;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, host.fb);
  }
  gl.viewport(0, 0, 1280, 800);
  if (plan.initialScissor) {
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(4, 8, 600, 500);
  }
  const pool = createFboPool({
    gl,
    maxWidth: plan.poolMax || 4096,
    maxHeight: plan.poolMax || 4096,
    bucketSize: 32,
  });
  const compositorOptions = {
    gl,
    fboPool: pool,
    viewport: [0, 0, 1280, 800],
    ...(plan.compositorOptions || {}),
  };
  if (plan.customProgram) compositorOptions.program = makeCustomProgram(env, plan.customProgramSuffix || '');
  if (plan.rendererMode) {
    const renderer = {
      onBeginGroup(entry) {
        hookLog.push({ hook: 'onBeginGroup', groupId: entry.groupId, opacity: entry.opacity, layerRect: normalize(entry.layerRect) });
        if (plan.throwOnBeginGroupId === entry.groupId) throw new Error(`hook begin boom ${entry.groupId}`);
      },
      onEndGroup(entry) {
        hookLog.push({ hook: 'onEndGroup', groupId: entry.groupId });
      },
    };
    if (plan.rendererMode === 'layer') {
      renderer.compositeLayer = function compositeLayer(params) {
        hookLog.push({ hook: 'compositeLayer', params: normalize(params) });
      };
    } else if (plan.rendererMode === 'group') {
      renderer.compositeGroup = function compositeGroup(params) {
        hookLog.push({ hook: 'compositeGroup', params: normalize(params) });
      };
    }
    compositorOptions.renderer = renderer;
  }
  const comp = mod.createLayerCompositor(compositorOptions);

  inst.drainCalls();
  const runStep = (label, fn) => {
    try {
      const out = fn();
      log.push({ label, ok: true, value: normalize(out) });
    } catch (err) {
      log.push({ label, ok: false, error: errorSummary(err) });
    }
    for (const entry of inst.drainCalls()) log.push(entry);
  };

  for (let i = 0; i < plan.steps.length; i += 1) {
    const step = plan.steps[i];
    if (step.op === 'begin') {
      runStep(`step:${i}:begin`, () => comp.beginGroup(step.opts));
    } else if (step.op === 'end') {
      runStep(`step:${i}:end`, () => comp.endGroup(step.implicit ? undefined : step.useHandle ? findHandle(comp, step.handleIndex) : undefined));
    } else if (step.op === 'unwind') {
      runStep(`step:${i}:unwind`, () => comp.unwind(step.reason || 'parity-unwind'));
    } else if (step.op === 'stack') {
      runStep(`step:${i}:stack`, () => ({ depth: comp.getStackDepth(), snap: comp.getStackSnapshot() }));
    } else if (step.op === 'stats') {
      runStep(`step:${i}:stats`, () => comp.getStats());
    } else if (step.op === 'dispose') {
      runStep(`step:${i}:dispose`, () => comp.dispose());
    } else if (step.op === 'externalState') {
      runStep(`step:${i}:externalState`, () => {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, step.bindHost ? hostFb : null);
        gl.viewport(10, 20, 900, 700);
        return true;
      });
    }
  }

  // Capture uniform uploads on the actual program via mock drawHistory (identity-mapped)
  const draws = env.state.drawHistory.map((d) => ({
    uniforms: normalize(d.uniforms),
    viewport: normalize(d.viewport),
    blendEnabled: d.blendEnabled,
    blendFunc: normalize(d.blendFunc),
    blendEquation: normalize(d.blendEquation),
    scissorTest: d.scissorTest,
    framebuffer: normalize(d.framebuffer),
  }));
  for (const entry of inst.drainCalls()) log.push(entry);
  return { log, hookLog, draws, errors: normalize(env.errors), stats: normalize(comp.getStats()) };
}

function findHandle(comp, index) {
  const snap = comp.openGroups;
  return snap[Math.min(index, snap.length - 1)] || undefined;
}

function alignKnownParityDeltas(entry) {
  if (!entry || entry.ok !== false || !entry.error) return entry;
  const from = 'beginGroup: opacity must be finite, got ';
  if (!entry.error.message.startsWith(from)) return entry;
  const message = 'normalizeGroupOpacity: opacity must be finite, got ' + entry.error.message.slice(from.length);
  return { ...entry, error: { ...entry.error, message } };
}

function isExpectedEndWrapDelta(baseEntry, currEntry) {
  if (!baseEntry || !currEntry || baseEntry.ok !== false || currEntry.ok !== false) return false;
  if (baseEntry.label !== currEntry.label || !/:end$/.test(baseEntry.label)) return false;
  return baseEntry.error.code === null
    && currEntry.error.code === 'GROUP_COMPOSITE_DRAW_FAILED'
    && baseEntry.error.message === currEntry.error.message
    && baseEntry.error.name === currEntry.error.name;
}

function assertScenarioParity(name, plan) {
  const baseRun = runScenario(baselineModule, plan);
  const currRun = runScenario(currentModule, plan);
  const normBase = {
    ...baseRun,
    log: baseRun.log.map(alignKnownParityDeltas),
  };
  const normCurr = {
    ...currRun,
    log: currRun.log.map(alignKnownParityDeltas),
  };
  if (normBase.log.length === normCurr.log.length) {
    for (let i = 0; i < normBase.log.length; i += 1) {
      if (isExpectedEndWrapDelta(normBase.log[i], normCurr.log[i])) {
        normCurr.log[i] = normBase.log[i];
      }
    }
  }
  assert.deepStrictEqual(normCurr, normBase, `scenario ${name}: GL call sequence, returns, hooks and errors match baseline`);
}

const SHADOW_BOX_CSS = '2px 3px 5px 1px rgba(0, 0, 0, 0.4), inset 0 0 4px #000';
const SHADOW_TEXT_CSS = '1px 2px 3px rgba(10, 20, 30, 0.5)';
const DROP_FILTER = 'drop-shadow(rgba(0,0,0,0.5) 0 6px 10px)';
const BLUR_FILTER = 'blur(4px)';

function buildScenarioPlans() {
  return [
    {
      name: 'nested affine, dpr, clear:false, clipRect, radii, opacity 0, matrices',
      hostTarget: true,
      initialScissor: true,
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [40, 60, 320, 200], matrix: [0.866, 0.5, -0.5, 0.866, 12, 8], radii: [8, 6, 4, 2] } },
        { op: 'begin', opts: { opacity: 0.6, bounds: [60, 80, 160, 100], premultiplied: false, dpr: 1.5, clear: false, clipRect: [50, 70, 140, 90] } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [70, 90, 80, 50], blendMode: 'plus-lighter', extent: [60, 80, 110, 80], contentOffsetPx: [10, 10] } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0, bounds: [0, 0, 90, 40] } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.7, bounds: [10, 10, 60, 40], blendMode: 'none', clear: false } },
        { op: 'end', useHandle: true, handleIndex: 0 },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 1, bounds: [-20, -10, 200, 150], blendMode: 'straight-alpha', matrix: [-1, 0, 0, 1, 180, 20] } },
        { op: 'end', implicit: true },
        { op: 'stack' },
        { op: 'stats' },
        { op: 'end' },
        { op: 'end' },
      ],
    },
    {
      name: 'CSS shader blend modes over FBO and default framebuffer, strict/throttled/off getError',
      hostTarget: true,
      compositorOptions: { glErrorCheck: 'strict' },
      steps: [
        { op: 'begin', opts: { opacity: 0.75, bounds: [30, 40, 140, 90], blendMode: 'multiply' } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.65, bounds: [20, 30, 200, 120], blendMode: 'screen', radii: [6, 6, 6, 6], filter: 'brightness(1.2) contrast(1.1)' } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [40, 50, 90, 70], blendMode: 'overlay', matrix: [0.9, 0.2, -0.2, 0.9, 5, 7] } },
        { op: 'end' },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.9, bounds: [100, 100, 80, 60], blendMode: 'color-dodge', extent: [90, 90, 120, 100] } },
        { op: 'end' },
        { op: 'stats' },
      ],
    },
    {
      name: 'CSS blend over default framebuffer (blit path), throttled interval 2 and off',
      hostTarget: false,
      compositorOptions: { glErrorCheck: 'throttled', glErrorCheckInterval: 2 },
      steps: [
        { op: 'begin', opts: { opacity: 0.7, bounds: [15, 25, 120, 80], blendMode: 'darken' } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.55, bounds: [-10, -5, 100, 90], blendMode: 'lighten' } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.85, bounds: [1200, 780, 200, 100], blendMode: 'multiply' } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 40], blendMode: 'hard-light', blend: { factors: ['ONE', 'ONE_MINUS_SRC_ALPHA', 'ONE', 'ONE_MINUS_SRC_ALPHA'], equation: 'FUNC_ADD' } } },
        { op: 'end' },
        { op: 'stats' },
      ],
    },
    {
      name: 'group filters, outsets from shadows/children/backdropFilter, clipPath, isolated',
      hostTarget: true,
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [100, 100, 120, 80], filter: BLUR_FILTER } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.9, bounds: [110, 110, 100, 60], filter: DROP_FILTER } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.7, bounds: [120, 90, 150, 100], boxShadow: SHADOW_BOX_CSS, textShadow: SHADOW_TEXT_CSS, clipRect: [90, 70, 200, 160] } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.6, bounds: [100, 100, 140, 90], backdropFilter: BLUR_FILTER, isolated: true, children: [
          { bounds: [120, 110, 40, 30], boxShadow: [0, 8, 12, 2], filter: DROP_FILTER },
          { rect: { x: 150, y: 120, width: 30, height: 20 }, textShadow: [[2, 3, 4, 1], [0, 0, 2, 0, 'inset']] },
          { x: 90, y: 95, width: 20, height: 15, filter: { functions: [{ name: 'blur', value: '5px' }], blurPx: 5 } },
        ] } },
        { op: 'begin', opts: { opacity: 0.65, bounds: [110, 110, 60, 50], clipPath: { type: 'polygon', points: [[0, 0], [50, 4], [40, 40], [5, 45]] }, radii: [3, 4, 5, 6] } },
        { op: 'end' },
        { op: 'end' },
        { op: 'stats' },
      ],
    },
    {
      name: 'renderer hooks (compositeLayer / compositeGroup) and hook failure rollback',
      hostTarget: true,
      rendererMode: 'layer',
      throwOnBeginGroupId: 3,
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [20, 20, 100, 80], blendMode: 'multiply' } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [30, 30, 50, 40] } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.6, bounds: [40, 40, 30, 20] } },
        { op: 'end' },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 40, 40] } },
        { op: 'unwind', reason: 'test-unwind' },
        { op: 'stats' },
      ],
    },
    {
      name: 'renderer compositeGroup hook path',
      hostTarget: false,
      rendererMode: 'group',
      steps: [
        { op: 'begin', opts: { opacity: 0.75, bounds: [10, 20, 90, 70], blendMode: 'screen' } },
        { op: 'end' },
        { op: 'stats' },
      ],
    },
    {
      name: 'fail-closed error contracts and unwind/dispose behavior',
      hostTarget: false,
      customProgram: true,
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [10, 10, 50, 50], blendMode: 'multiply' } },
        { op: 'begin', opts: { opacity: NaN, bounds: [10, 10, 50, 50] } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [0, 0, 0, 50] } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 50], dpr: -2 } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 50], filter: Array.from({ length: 9 }, () => 'brightness(0.9)').join(' ') } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 50], filter: 'url(#foo)' } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 50], blendMode: 'bogus-mode' } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 50, 50], clipRect: [500, 500, 20, 20] } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [20, 20, 20, 20], extent: [0, 0, 30, 30] } },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 30, 30], extent: [5, 5, 50, 50], contentOffsetPx: [40, 0] } },
        { op: 'begin', opts: { opacity: 0.5 } },
        { op: 'end' },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.4, bounds: [5, 5, 40, 40] } },
        { op: 'begin', opts: { opacity: 0.3, bounds: [8, 8, 20, 20] } },
        { op: 'unwind', reason: 'cleanup' },
        { op: 'end' },
        { op: 'dispose' },
        { op: 'dispose' },
        { op: 'begin', opts: { opacity: 0.5, bounds: [10, 10, 20, 20] } },
        { op: 'unwind' },
        { op: 'stats' },
      ],
    },
    {
      name: 'unsupported CSS blend with custom program fails closed before acquire',
      hostTarget: true,
      customProgram: true,
      steps: [
        { op: 'begin', opts: { opacity: 0.7, bounds: [10, 10, 80, 60], blendMode: 'screen' } },
        { op: 'begin', opts: { opacity: 0.7, bounds: [10, 10, 80, 60], blendMode: 'soft-light' } },
        { op: 'stats' },
      ],
    },
  ];
}

test('M1072 public export surface and function arities match baseline', () => {
  const currKeys = Object.keys(currentModule).sort();
  const baseKeys = Object.keys(baselineModule).sort();
  assert.deepStrictEqual(currKeys, baseKeys);
  for (const key of PUBLIC_EXPORTS) {
    assert.ok(key in currentModule, `export ${key} present`);
    assert.equal(typeof currentModule[key], typeof baselineModule[key], `typeof ${key}`);
    if (typeof currentModule[key] === 'function') {
      assert.equal(currentModule[key].length, baselineModule[key].length, `${key}.length unchanged`);
    }
  }
  assert.equal(currentModule.IDENTITY_MATRIX_2D.length, baselineModule.IDENTITY_MATRIX_2D.length);
  assert.deepStrictEqual(Array.from(currentModule.IDENTITY_MATRIX_2D), Array.from(baselineModule.IDENTITY_MATRIX_2D));
});

test('M1072 group-layer compositor GL call sequence and return values match pinned baseline across group plans', () => {
  const plans = buildScenarioPlans();
  for (const plan of plans) assertScenarioParity(plan.name, plan);
});

test('M1072 pure helpers (filters, shadows, bounds predicate, matrices, blend classify) match baseline', () => {
  const normalize = makeNormalizer();
  const compare = (label, fnBase, fnCurr) => {
    let rBase; let rCurr;
    try { rBase = { ok: true, v: normalize(fnBase()) }; } catch (err) { rBase = errorSummary(err); }
    try { rCurr = { ok: true, v: normalize(fnCurr()) }; } catch (err) { rCurr = errorSummary(err); }
    assert.deepStrictEqual(rCurr, rBase, label);
  };

  const filterInputs = [
    undefined,
    null,
    '',
    '   ',
    'brightness(1) contrast(1) saturate(1)',
    'brightness(0.5) saturate(1.4)',
    'blur(4px)',
    'drop-shadow(0 4px 6px rgba(0,0,0,0.3))',
    'drop-shadow(0 4px 6px rgba(0,0,0,0.3)) brightness(0.8)',
    'opacity(0.5)',
    'opacity(0)',
    'grayscale(0.3) sepia(0.2) hue-rotate(30deg) invert(0.1)',
    Array.from({ length: 9 }, () => 'brightness(0.9)').join(' '),
    'url(#foo)',
    { steps: [{ matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, 0, 0] }], alpha: 0.7, blurPx: 3 },
    { steps: [{ matrix: [1, 0, 0, 0, 1, 0, 0, 0, NaN], offset: [0, 0, 0] }], alpha: 1 },
    { steps: [{ matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, Infinity, 0] }], alpha: 1 },
    { steps: [{ matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] }], alpha: NaN },
    { steps: [{ matrix: [2, 0, 0, 0, 2, 0, 0, 0, 2], offset: [1, 2, 3], name: 'brightness', value: '2' }], alpha: 1 },
  ];
  for (let i = 0; i < filterInputs.length; i += 1) {
    compare(`normalizeGroupFilter[${i}]`, () => baselineModule.normalizeGroupFilter(filterInputs[i]), () => currentModule.normalizeGroupFilter(filterInputs[i]));
  }

  const shadowInputs = [
    '2px 3px 4px 5px rgba(0,0,0,0.5)',
    'inset 2px 4px 6px 8px red, 10px 12px 14px blue',
    'rgba(0,0,0,0.5) 0 10px 30px',
    'none',
    '',
    [0, 10, 30, 4],
    [0, 10, 30, 4, 'red', true],
    { offsetX: 3, offsetY: -4, blur: 8, spread: 2 },
    { dx: 3, dy: 4, blurRadius: 6 },
    null,
    undefined,
    42,
  ];
  for (let i = 0; i < shadowInputs.length; i += 1) {
    for (const boxShadow of [false, true]) {
      compare(`parseShadowOutset[${i},${boxShadow}]`,
        () => baselineModule.parseShadowOutset(shadowInputs[i], { boxShadow }),
        () => currentModule.parseShadowOutset(shadowInputs[i], { boxShadow }));
      compare(`parseShadowOutsetInput[${i}]`,
        () => baselineModule.parseShadowOutsetInput(shadowInputs[i]),
        () => currentModule.parseShadowOutsetInput(shadowInputs[i]));
    }
  }

  const boundsChildren = [
    [],
    [{ bounds: [100, 100, 50, 40], boxShadow: SHADOW_BOX_CSS, textShadow: SHADOW_TEXT_CSS }],
    [{ bounds: [0, 0, 20, 20], filter: 'blur(0px)' }, { bounds: [50, 50, 30, 20], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' }],
    [{ bounds: [10, 20, 30, 40], filter: { blurPx: 6, shadows: [[1, 2, 3, 0]], functions: [{ name: 'blur', value: '6px' }] } }],
    [{ bounds: [10, 20, 30, 40], boxShadow: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 5, inset: true }] }],
    [{ bad: true }, null, 7, [1, 2, 3, 4]],
  ];
  for (let i = 0; i < boundsChildren.length; i += 1) {
    compare(`computeGroupPaintBounds[${i}]`,
      () => baselineModule.computeGroupPaintBounds({ x: 20, y: 30, width: 60, height: 50 }, boundsChildren[i]),
      () => currentModule.computeGroupPaintBounds({ x: 20, y: 30, width: 60, height: 50 }, boundsChildren[i]));
  }

  const allocInputs = [
    {},
    { bounds: [0, 0, 20, 20] },
    { opacity: 0.99 },
    { opacity: 'bad' },
    { opacity: 1, filter: 'blur(2px)' },
    { opacity: 1, filter: 'brightness(1)' },
    { opacity: 1, boxShadow: [0, 4, 8, 0] },
    { opacity: 1, boxShadow: [{ offsetX: 0, offsetY: 2, blur: 0, inset: true }] },
    { opacity: 1, textShadow: '0 1px 2px #000' },
    { opacity: 1, backdropFilter: 'blur(3px)' },
    { opacity: 1, backdropFilter: { blurPx: 4 } },
    { opacity: 1, children: [{ bounds: [0, 0, 10, 10], boxShadow: { inset: true, blur: 10, offsetX: 0, offsetY: 0 } }] },
    { opacity: 1, children: [{ bounds: [0, 0, 10, 10], textShadow: [0, 0, 0, 0] }] },
    { opacity: 1, children: [{ bounds: [0, 0, 10, 10], filter: 'brightness(0.5)' }] },
    { opacity: 1, isolation: 'isolate' },
    { opacity: 1, blendMode: 'multiply' },
    { opacity: 1, extent: [0, 0, 10, 10] },
  ];
  for (let i = 0; i < allocInputs.length; i += 1) {
    if (allocInputs[i] && allocInputs[i].opacity === 'bad') {
      assert.throws(
        () => currentModule.shouldAllocateGroupLayer(allocInputs[i]),
        (err) => err instanceof RangeError
          && err.message === 'normalizeGroupOpacity: opacity must be finite, got bad',
      );
      continue;
    }
    compare(`shouldAllocateGroupLayer[${i}]`,
      () => baselineModule.shouldAllocateGroupLayer(allocInputs[i]),
      () => currentModule.shouldAllocateGroupLayer(allocInputs[i]));
  }

  const matrices = [undefined, [1, 0, 0, 1, 5, 6], new Float32Array([1, 0, 0, 1, 7, 8]), [1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }, [NaN, 0, 0, 1, 0, 0], 'bad'];
  for (let i = 0; i < matrices.length; i += 1) {
    compare(`normalizeMatrix2D[${i}]`, () => baselineModule.normalizeMatrix2D(matrices[i]), () => currentModule.normalizeMatrix2D(matrices[i]));
  }

  const blendModes = [undefined, null, '', 'normal', 'over', 'multiply', 'screen', 'straight-alpha', 'none', 0, 1, 2, 3, 99, 'bogus'];
  for (const mode of blendModes) {
    compare(`classifyLayerBlendMode(${String(mode)})`, () => baselineModule.classifyLayerBlendMode(mode), () => currentModule.classifyLayerBlendMode(mode));
    compare(`classifyLayerBlendMode no shader (${String(mode)})`,
      () => baselineModule.classifyLayerBlendMode(mode, { hasProgrammableShaderPath: false, hasProgrammableHook: false }),
      () => currentModule.classifyLayerBlendMode(mode, { hasProgrammableShaderPath: false, hasProgrammableHook: false }));
  }
  compare('normalizeBlendHook', () => baselineModule.normalizeBlendHook(createMockGL().gl, { factors: ['ONE', 'ONE_MINUS_SRC_ALPHA', 'SRC_ALPHA', 'ONE'], equationSeparate: ['FUNC_ADD', 'FUNC_SUBTRACT'] }),
    () => currentModule.normalizeBlendHook(createMockGL().gl, { factors: ['ONE', 'ONE_MINUS_SRC_ALPHA', 'SRC_ALPHA', 'ONE'], equationSeparate: ['FUNC_ADD', 'FUNC_SUBTRACT'] }));
});

test('M1072 wasm group-bounds kernel binding path (kernelShadowOutset / kernelBlurOutset / kernelBoundsCompute) matches baseline', () => {
  const kernelBinding = { exports: coreExports, memory: coreExports.memory };
  const plans = [
    {
      name: 'kernel-bound auto outsets via groupBoundsKernel option',
      hostTarget: true,
      compositorOptions: { groupBoundsKernel: kernelBinding },
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [100, 100, 120, 80], filter: DROP_FILTER } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.7, bounds: [120, 120, 100, 60], boxShadow: SHADOW_BOX_CSS, textShadow: SHADOW_TEXT_CSS } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.6, bounds: [90, 90, 80, 80], backdropFilter: BLUR_FILTER, children: [
          { bounds: [95, 95, 30, 20], boxShadow: { offsetX: 1, offsetY: 2, blur: 4, spread: 1, inset: true } },
          { bounds: [100, 100, 40, 20], filter: BLUR_FILTER },
        ] } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.5, bounds: [20, 20, 40, 40], filter: 'brightness(0.8) blur(2px)' } },
        { op: 'end' },
        { op: 'stats' },
      ],
    },
  ];
  for (const plan of plans) assertScenarioParity(plan.name, plan);

  const normalize = makeNormalizer();
  const compare = (label, fnBase, fnCurr) => {
    let rBase; let rCurr;
    try { rBase = { ok: true, v: normalize(fnBase()) }; } catch (err) { rBase = errorSummary(err); }
    try { rCurr = { ok: true, v: normalize(fnCurr()) }; } catch (err) { rCurr = errorSummary(err); }
    assert.deepStrictEqual(rCurr, rBase, label);
  };
  const opts = { groupBoundsKernel: kernelBinding };
  compare('kernel computeGroupPaintBounds shadows+filters',
    () => baselineModule.computeGroupPaintBounds({ x: 50, y: 60, width: 80, height: 60 }, [
      { bounds: [60, 70, 30, 20], boxShadow: SHADOW_BOX_CSS, textShadow: SHADOW_TEXT_CSS, filter: DROP_FILTER },
      { bounds: [40, 50, 20, 20], boxShadow: { offsetX: 1, offsetY: 1, blur: 5, spread: 2, inset: true }, filter: { blurPx: 3 } },
    ], opts),
    () => currentModule.computeGroupPaintBounds({ x: 50, y: 60, width: 80, height: 60 }, [
      { bounds: [60, 70, 30, 20], boxShadow: SHADOW_BOX_CSS, textShadow: SHADOW_TEXT_CSS, filter: DROP_FILTER },
      { bounds: [40, 50, 20, 20], boxShadow: { offsetX: 1, offsetY: 1, blur: 5, spread: 2, inset: true }, filter: { blurPx: 3 } },
    ], opts));
  compare('kernel shouldAllocateGroupLayer', () => baselineModule.shouldAllocateGroupLayer({ bounds: [0, 0, 20, 20], backdropFilter: { blurPx: 3 } }, opts),
    () => currentModule.shouldAllocateGroupLayer({ bounds: [0, 0, 20, 20], backdropFilter: { blurPx: 3 } }, opts));
});

test('M1072 rotated non-identity CSS-blend footprint preserves baseline IEEE-754 min+(max-min) round-trip (reviewer repro + angle sweep)', () => {
  const reproPlan = {
    name: 'reviewer minimal repro matrix [0.8,0.6,-0.6,0.8,15,-10] bounds [1,1,21,90]',
    hostTarget: true,
    compositorOptions: { glErrorCheck: 'strict' },
    steps: [
      { op: 'begin', opts: { opacity: 1, bounds: [1, 1, 21, 90], blendMode: 'multiply', matrix: [0.8, 0.6, -0.6, 0.8, 15, -10] } },
      { op: 'end' },
    ],
  };
  assertScenarioParity(reproPlan.name, reproPlan);
  const baseRun = runScenario(baselineModule, reproPlan);
  const copyEntries = baseRun.log.filter((entry) => entry.gl === 'copyTexSubImage2D');
  assert.equal(copyEntries.length, 1, 'repro issues one copyTexSubImage2D');
  assert.equal(copyEntries[0].args[6], 33, 'baseline copyTexSubImage2D width is 33 (round-trip ceil), not 32');
  const endEntry = baseRun.log.find((entry) => entry.label === 'step:1:end');
  assert.deepStrictEqual(endEntry.value.backdropRect, [0, 0, 33, 76]);
  assert.deepStrictEqual(endEntry.value.backdropSampleRect, [0, -20, 33, 76]);

  const kernelBinding = { exports: coreExports, memory: coreExports.memory };
  const angles = [0.1, 0.4, 0.8, 1.1, -0.6, Math.PI / 6, Math.PI / 3];
  const blends = ['multiply', 'screen', 'overlay'];
  for (let round = 0; round < 3; round += 1) {
    const steps = [];
    for (let i = 0; i < angles.length; i += 1) {
      const a = angles[i];
      const matrix = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 13.5 * (i + 1) - 40, -7.25 * (i + 1)];
      steps.push({
        op: 'begin',
        opts: {
          opacity: 0.85 - i * 0.05,
          bounds: [1 + i * 3.2, 2.5 + i * 2.1, 21.3 + i * 4.7, 90.2 - i * 3.4],
          blendMode: blends[(i + round) % blends.length],
          matrix,
          ...(round === 1 ? { extent: [-4 + i * 3.2, -2.5 + i * 2.1, 34.6 + i * 4.7, 98.4 - i * 3.4], contentOffsetPx: [5, 5] } : {}),
          ...(round === 2 ? {
            boxShadow: '2.5px -3.25px 6.75px 1.5px rgba(0,0,0,0.4)',
            children: [{ bounds: [2 + i * 3.2, 3.5 + i * 2.1, 18.4, 50.25], filter: 'blur(3.5px)' }],
          } : {}),
        },
      });
      steps.push({ op: 'end' });
    }
    const plan = {
      name: `rotated CSS-blend fractional bounds sweep round=${round}`,
      hostTarget: true,
      compositorOptions: {
        glErrorCheck: round === 1 ? 'throttled' : 'strict',
        ...(round === 1 ? { glErrorCheckInterval: 3 } : {}),
        ...(round === 2 ? { groupBoundsKernel: kernelBinding } : {}),
      },
      steps,
    };
    assertScenarioParity(plan.name, plan);
  }
});

test('M1072 getError chronological order/count/return values are pinned per step and injected getError faults match baseline', () => {
  const plan = {
    name: 'CSS blend with getError throttled interval 1 (every snapshot polls getError)',
    hostTarget: true,
    compositorOptions: { glErrorCheck: 'throttled', glErrorCheckInterval: 1 },
    steps: [
      { op: 'begin', opts: { opacity: 0.8, bounds: [20, 20, 80, 60], blendMode: 'multiply' } },
      { op: 'end' },
      { op: 'begin', opts: { opacity: 0.7, bounds: [30, 40, 50, 40], blendMode: 'screen', matrix: [0.8, 0.6, -0.6, 0.8, 15, -10] } },
      { op: 'end' },
    ],
  };
  assertScenarioParity(plan.name, plan);
  const baseRun = runScenario(baselineModule, plan);
  const geInLog = baseRun.log.filter((entry) => entry.gl === 'getError');
  assert.equal(geInLog.length, 2, 'throttled interval=1 polls getError once per CSS-blend snapshot (pre-snapshot drain only)');
  assert.ok(geInLog.every((entry) => entry.returns === 0), 'every getError entry records its return value inline');

  // Injected non-zero GL error on post-snapshot poll: strict mode raises exact baseline Error
  for (const seq of [[0, 0x0502], [{ throwMessage: 'context lost' }]]) {
    const errPlan = {
      name: `strict injected getError sequence ${JSON.stringify(seq)}`,
      hostTarget: true,
      compositorOptions: { glErrorCheck: 'strict' },
      getErrorSequence: seq,
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [20, 20, 80, 60], blendMode: 'multiply' } },
        { op: 'end' },
        { op: 'begin', opts: { opacity: 0.7, bounds: [30, 40, 50, 40], blendMode: 'screen' } },
        { op: 'end' },
        { op: 'stats' },
      ],
    };
    assertScenarioParity(errPlan.name, errPlan);
  }
});

test('M1072 mutation negative controls: parity oracle turns red when footprint math or getError sequence mutates', async () => {
  const currentFile = path.join(COMPOSITE_DIR, 'group-layer.mjs');
  const rawSource = readFileSync(currentFile, 'utf8');
  const source = rawSource.replace(/from '(\.[^']+)'/g, (_m, rel) => {
    const abs = path.resolve(COMPOSITE_DIR, rel);
    return `from '${pathToFileURL(abs).href}'`;
  });
  const dir = path.join(OUT_ROOT, `group-layer-mutation-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  try {
    const targetA = 'const footX1 = Math.max(placementX + placementW, quadX + quadW);';
    assert.ok(source.includes(targetA), 'mutant A anchor present');
    const mutA = source.replace(targetA, 'const footX1 = Math.max(placementX + placementW, quadX + quadW) - 1;');
    const fileA = path.join(dir, 'mutant-footprint.mjs');
    writeFileSync(fileA, mutA, 'utf8');
    const modA = await import(pathToFileURL(fileA).href);
    assert.notEqual(modA, currentModule);
    const reproPlan = {
      name: 'mutant footprint A',
      hostTarget: true,
      compositorOptions: { glErrorCheck: 'strict' },
      steps: [
        { op: 'begin', opts: { opacity: 1, bounds: [1, 1, 21, 90], blendMode: 'multiply', matrix: [0.8, 0.6, -0.6, 0.8, 15, -10] } },
        { op: 'end' },
      ],
    };
    assert.notDeepStrictEqual(runScenario(modA, reproPlan), runScenario(baselineModule, reproPlan), 'footprint 1px mutation turns parity red');

    const targetB = "      if (glErrorCheckMode === 'strict') {\n        drainGlError(gl);";
    assert.ok(source.includes(targetB), 'mutant B anchor present');
    const mutB = source.replace(targetB, "      if (glErrorCheckMode === 'strict') {\n        glErrorSnapshotCount += 0;");
    const fileB = path.join(dir, 'mutant-geterror.mjs');
    writeFileSync(fileB, mutB, 'utf8');
    const modB = await import(pathToFileURL(fileB).href);
    const gePlan = {
      name: 'mutant getError B',
      hostTarget: true,
      compositorOptions: { glErrorCheck: 'strict' },
      steps: [
        { op: 'begin', opts: { opacity: 0.8, bounds: [20, 20, 80, 60], blendMode: 'multiply' } },
        { op: 'end' },
      ],
    };
    const baseGE = runScenario(baselineModule, gePlan);
    const mutGE = runScenario(modB, gePlan);
    assert.notDeepStrictEqual(mutGE, baseGE, 'dropping getError calls turns parity red');
    const countGE = (run) => run.log.filter((e) => e.gl === 'getError').length;
    assert.ok(countGE(mutGE) < countGE(baseGE), `mutant issued fewer getError calls (${countGE(mutGE)} < ${countGE(baseGE)})`);
    assert.doesNotThrow(() => assertScenarioParity('real module still matches baseline after in-memory mutants', gePlan));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
