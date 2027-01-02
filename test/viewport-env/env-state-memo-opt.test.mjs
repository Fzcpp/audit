import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as currentModule from '../../src/viewport-env/env-state.mjs';
import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_HOVER,
  ENV_POINTER,
  ENV_REDUCED_MOTION,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_COLOR_GAMUT,
  ENV_COLOR_SCHEME,
  ENV_SAFE_AREA_INSET_TOP,
  ENV_SAFE_AREA_INSET_RIGHT,
  ENV_SAFE_AREA_INSET_BOTTOM,
  ENV_SAFE_AREA_INSET_LEFT,
  ENV_ALL,
  ENV_BITS,
  ENV_BIT_NAMES,
  SEC_ENV_BIND_TYPE,
  ENV_BIND_STRIDE,
  ENV_BIND_FIELDS,
  BIND_FLAGS,
  createEnvState,
  isKnownEnvFeature,
  compileMediaQuery,
  evaluateMediaQuery,
  parseSafeAreaEnvName,
  resolveSafeAreaEnv,
  resolveSafeAreaLengthPx,
  computeEnvMaskFromMediaQueries,
} from '../../src/viewport-env/env-state.mjs';

// Differential harness: the baseline module is the merge-base version of
// `src/viewport-env/env-state.mjs`, loaded from a temp copy of `git show` so the
// test proves the optimized module agrees with the pre-change behaviour.

const BASELINE_SOURCE = execFileSync('git', ['show', 'audit-tower-base:src/viewport-env/env-state.mjs'], {
  cwd: process.cwd(),
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
const SAFE_AREA_SOURCE = readFileSync(new URL('../../src/viewport-env/safe-area.mjs', import.meta.url), 'utf8');
let baselineDir = null;
let baselineModule = null;

async function loadBaseline() {
  if (baselineModule) return baselineModule;
  baselineDir = mkdtempSync(join(tmpdir(), 'm939-env-state-baseline-'));
  writeFileSync(join(baselineDir, 'safe-area.mjs'), SAFE_AREA_SOURCE, 'utf8');
  writeFileSync(join(baselineDir, 'env-state.mjs'), BASELINE_SOURCE, 'utf8');
  baselineModule = await import(pathToFileURL(join(baselineDir, 'env-state.mjs')).href);
  return baselineModule;
}

test.after(() => {
  if (baselineDir) rmSync(baselineDir, { recursive: true, force: true });
});

function describe(value) {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  try { return JSON.stringify(value); } catch { return Object.prototype.toString.call(value); }
}

function capture(fn) {
  try {
    return { threw: false, value: fn() };
  } catch (err) {
    return {
      threw: true,
      name: err && err.constructor ? err.constructor.name : undefined,
      message: err && err.message,
      trapKey: err && err.trapKey,
    };
  }
}

function snapshotOf(env) {
  const snap = env.snapshot();
  return {
    width: snap.width,
    height: snap.height,
    dpr: snap.dpr,
    devicePixelRatio: snap.devicePixelRatio,
    rootPx: snap.rootPx,
    hover: snap.hover,
    pointer: snap.pointer,
    prefersReducedMotion: snap.prefersReducedMotion,
    colorGamut: snap.colorGamut,
    colorScheme: snap.colorScheme,
    orientation: snap.orientation,
    aspectRatio: snap.aspectRatio,
    pointerCoarse: snap.pointerCoarse,
    anyHover: snap.anyHover,
    anyPointer: snap.anyPointer,
    safeAreaInsets: { ...snap.safeAreaInsets },
    safeAreaInsetTop: snap.safeAreaInsetTop,
    safeAreaInsetRight: snap.safeAreaInsetRight,
    safeAreaInsetBottom: snap.safeAreaInsetBottom,
    safeAreaInsetLeft: snap.safeAreaInsetLeft,
  };
}

function runStep(env, step) {
  if (step.op === 'setViewport') return env.setViewport(step.value);
  if (step.op === 'setSafeAreaInsets') return env.setSafeAreaInsets(step.value);
  if (step.op === 'setSafeAreaInset') return env.setSafeAreaInset(step.edge, step.value);
  if (step.op === 'setRootPx') return env.setRootPx(step.value);
  if (step.op === 'setFeature') return env.setFeature(step.name, step.value);
  if (step.op === 'width') { env.width = step.value; return null; }
  if (step.op === 'height') { env.height = step.value; return null; }
  if (step.op === 'dpr') { env.dpr = step.value; return null; }
  if (step.op === 'rootPx') { env.rootPx = step.value; return null; }
  if (step.op === 'hover') { env.hover = step.value; return null; }
  if (step.op === 'pointer') { env.pointer = step.value; return null; }
  if (step.op === 'colorGamut') { env.colorGamut = step.value; return null; }
  if (step.op === 'colorScheme') { env.colorScheme = step.value; return null; }
  if (step.op === 'orientation') { env.orientation = step.value; return null; }
  if (step.op === 'anyHover') { env.anyHover = step.value; return null; }
  if (step.op === 'anyPointer') { env.anyPointer = step.value; return null; }
  if (step.op === 'restore') return env._restoreState(step.value);
  if (step.op === 'capture') return env._captureState();
  if (step.op === 'getFeature') return env.getFeature(step.name);
  if (step.op === 'getSafeAreaInset') return env.getSafeAreaInset(step.name);
  if (step.op === 'apply') return step.fn(env);
  throw new Error(`unknown op ${step.op}`);
}

function exercise(mod, script) {
  const out = {};
  const env = mod.createEnvState(script.initial);
  for (const step of script.steps) {
    out[step.label] = capture(() => runStep(env, step));
  }
  out.final = capture(() => snapshotOf(env));
  out.insets = capture(() => env.getSafeAreaInsets());
  out.json = capture(() => env.toJSON());
  return out;
}

function assertSameTrace(label, actual, expected) {
  assert.deepEqual(actual, expected, label);
}

test('M939 exports surface unchanged', async () => {
  const baseline = await loadBaseline();
  assert.deepEqual(Object.keys(currentModule).sort(), Object.keys(baseline).sort());
  assert.equal(typeof createEnvState, 'function');
  assert.equal(typeof currentModule.default, 'function');
  assert.equal(ENV_ALL, ENV_BITS.ENV_ALL);
  assert.deepEqual(Object.keys(ENV_BIT_NAMES).length, 15);
  assert.equal(SEC_ENV_BIND_TYPE, 0x0001);
  assert.equal(ENV_BIND_STRIDE, 32);
  assert.equal(ENV_BIND_FIELDS.length, 8);
  assert.equal(BIND_FLAGS.BIND_LOGIC_DPR, 1);
});

test('M939 toFiniteNumber differential: numbers, numeric strings, null, NaN, Infinity, rejects', async () => {
  const baseline = await loadBaseline();
  const cases = [
    ['width', 0], ['width', -0], ['width', 1], ['width', -1], ['width', 390.5],
    ['width', '0'], ['width', ' 0 '], ['width', '390'], ['width', '390.5'], ['width', '1e3'],
    ['width', ''], ['width', '   '], ['width', 'abc'], ['width', 'Infinity'], ['width', 'NaN'],
    ['width', null], ['width', undefined], ['width', NaN], ['width', Infinity], ['width', -Infinity],
    ['width', true], ['width', false], ['width', {}], ['width', []], ['width', [1]],
    ['width', { valueOf() { throw new Error('boom'); } }],
    ['width', { toString() { return '77'; } }],
    ['width', 1n],
    ['dpr', 0], ['dpr', -1], ['dpr', 1], ['dpr', 2.5], ['dpr', '2'], ['dpr', '0'], ['dpr', ''],
    ['dpr', null], ['dpr', NaN], ['dpr', Infinity], ['dpr', 'abc'], ['dpr', true], ['dpr', {}],
    ['rootPx', 0], ['rootPx', -5], ['rootPx', 16], ['rootPx', '16'], ['rootPx', ' 16px '],
    ['rootPx', null], ['rootPx', NaN], ['rootPx', Infinity], ['rootPx', 'x'],
    ['safeAreaInsets', { top: 0 }], ['safeAreaInsets', { top: -0 }], ['safeAreaInsets', { top: -1 }],
    ['safeAreaInsets', { top: '20' }], ['safeAreaInsets', { top: ' 20 ' }], ['safeAreaInsets', { top: '' }],
    ['safeAreaInsets', { top: null }], ['safeAreaInsets', { top: NaN }], ['safeAreaInsets', { top: Infinity }],
    ['safeAreaInsets', { top: 'Infinity' }], ['safeAreaInsets', { top: 'NaN' }], ['safeAreaInsets', { top: 'abc' }],
    ['safeAreaInsets', { top: true }], ['safeAreaInsets', { top: {} }], ['safeAreaInsets', { top: [5] }],
    ['safeAreaInsets', { top: 1n }], ['safeAreaInsets', null], ['safeAreaInsets', 'top'],
    ['safeAreaInsets', 5], ['safeAreaInsets', { top: '0', right: 1, bottom: '2', left: 3 }],
    ['safeAreaInsetTop', -1], ['safeAreaInsetTop', '3'], ['safeAreaInsetTop', 'x'], ['safeAreaInsetTop', null],
    ['safeAreaInsetTop', NaN], ['safeAreaInsetTop', Infinity], ['safeAreaInsetLeft', ' 4 '],
    ['safeAreaInsetRight', -0], ['safeAreaInsetBottom', false],
  ];
  for (const [field, value] of cases) {
    const fresh = (mod) => mod.createEnvState({
      width: 390, height: 844, dpr: 2, rootPx: 16,
      safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 },
    });
    const a = capture(() => {
      const env = fresh(currentModule);
      env[field] = value;
      return snapshotOf(env);
    });
    const b = capture(() => {
      const env = fresh(baseline);
      env[field] = value;
      return snapshotOf(env);
    });
    assertSameTrace(`field=${field} value=${describe(value)}`, a, b);
  }
});

test('M939 constructor differential across numeric/string/null/NaN/Infinity inputs', async () => {
  const baseline = await loadBaseline();
  const optionSets = [
    {},
    { width: 0, height: 0 },
    { width: '390', height: '844', dpr: '3', rootPx: ' 16 ' },
    { width: null }, { height: null }, { dpr: null }, { rootPx: null },
    { width: NaN }, { height: Infinity }, { dpr: -Infinity }, { rootPx: 0 },
    { width: 'abc' }, { dpr: '' }, { rootPx: ' ' },
    { width: true }, { dpr: false }, { rootPx: {} },
    { width: -0, height: -0, dpr: -0, rootPx: 0 },
    { width: { valueOf() { throw new Error('trap'); } } },
    { dpr: { caret: 2 } },
    { viewport: { width: 100, height: '200', dpr: '2' }, width: 300 },
    { viewport: { width: 0, height: 0, aspectRatio: '16/9' } },
    { width: 0, height: 100, aspectRatio: '4/3' },
    { width: 100, height: 0, aspectRatio: 2 },
    { aspectRatio: '16/9' }, { aspectRatio: '1.5' }, { aspectRatio: 0 }, { aspectRatio: -1 },
    { aspectRatio: 'bad' }, { aspectRatio: '1/0' }, { 'aspect-ratio': '3/2' },
    { hover: true }, { hover: false }, { hover: 'none' }, { hover: 'bad' }, { hover: null },
    { pointer: true }, { pointer: false }, { pointer: 'fine' }, { pointer: 'none' }, { pointer: null },
    { pointerCoarse: true }, { pointerCoarse: false },
    { prefersReducedMotion: true }, { prefersReducedMotion: 'reduce' }, { prefersReducedMotion: null },
    { colorGamut: 'p3' }, { colorGamut: 'bad' }, { colorGamut: null },
    { colorScheme: 'dark' }, { colorScheme: 'bad' }, { colorScheme: null },
    { orientation: 'landscape' }, { orientation: 'auto' }, { orientation: '' },
    { orientation: null }, { orientation: 'bad' }, { orientation: 7 },
    { anyHover: 'none' }, { anyHover: null }, { anyHover: 'bad' },
    { anyPointer: 'coarse' }, { anyPointer: null }, { anyPointer: 'bad' },
    { safeAreaInsets: { top: 20, bottom: 30 } },
    { safeAreaInsets: { top: '20', right: '0', bottom: ' 30 ', left: -0 } },
    { safeAreaInsets: { top: null } },
    { safeAreaInsets: { top: NaN } },
    { safeAreaInsets: { top: Infinity } },
    { safeAreaInsets: { top: 'abc' } },
    { safeAreaInsets: { top: -1 } },
    { safeAreaInsets: { 'safe-area-inset-top': 11, safeAreaInsetLeft: 22 } },
    { safeAreaInsets: { insets: { top: 5, left: 6 } } },
    { safeAreaInsets: { safeArea: { top: 7, right: 8 } } },
    { safeAreaInsets: { safeArea: { __isWxSafeAreaRect: true, left: 0, top: 44, right: 390, bottom: 844 }, windowWidth: 390, windowHeight: 844 } },
    { safeAreaInsets: { left: 0, top: 44, right: 390, bottom: 810, __isWxSafeAreaRect: true }, windowWidth: 390, windowHeight: 844 },
    { safeAreaInsets: { safeArea: { __isWxSafeAreaRect: true, left: 0, top: 44, right: 390, bottom: 844 } } },
    { safeAreaInsets: { safeArea: { __isWxSafeAreaRect: true, left: 0, top: 44, right: 390, bottom: 844 }, windowWidth: -1, windowHeight: 844 } },
    { safeAreaInsets: { safeArea: { left: 0, top: 44 } }, windowWidth: 390, windowHeight: 844 },
    { safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 }, safeArea: { top: 9 } },
    { safeArea: { top: 10, bottom: 5 } },
    { safeArea: { __isWxSafeAreaRect: true, left: 0, top: 44, right: 390, bottom: 844 }, windowWidth: 390, windowHeight: 844 },
    { 'safe-area-inset-top': 12, safeAreaInsetBottom: 14 },
    { safeAreaInsetTop: '20' }, { safeAreaInsetRight: -0 }, { safeAreaInsetLeft: 'x' },
    { safeAreaInsetBottom: null },
    { safeArea: null }, { safeArea: 5 },
    { insets: { top: 1 } },
    { safeAreaInsets: undefined },
    { safeAreaInsets: [1, 2, 3, 4] },
    { safeAreaInsets: 'abc' },
  ];
  for (let i = 0; i < optionSets.length; i += 1) {
    const opts = optionSets[i];
    const a = capture(() => snapshotOf(currentModule.createEnvState(opts)));
    const b = capture(() => snapshotOf(baseline.createEnvState(opts)));
    assertSameTrace(`ctor#${i} ${describe(opts)}`, a, b);
  }
});

test('M939 setViewport differential: geometry, aspect, flat insets, replacements, rejections', async () => {
  const baseline = await loadBaseline();
  const patches = [
    { width: 390 }, { width: '390' }, { height: '844' }, { dpr: '3' }, { rootPx: '16' },
    { width: 0, height: 0 }, { width: -1 }, { height: NaN }, { dpr: Infinity }, { rootPx: 0 },
    { width: '', height: ' ' }, { width: null }, { dpr: null },
    { width: 500, height: 800, dpr: 2, rootPx: 20 },
    { viewport: { width: 420, height: 780 } },
    { viewport: { width: 420 }, width: 430 },
    { viewport: { dpr: '2' } },
    { aspectRatio: '16/9' }, { aspectRatio: 2 }, { aspectRatio: 'bad' }, { aspectRatio: 0 },
    { width: 400, aspectRatio: '4/3' }, { height: 600, aspectRatio: '4/3' },
    { width: 0, height: 0, aspectRatio: '4/3' },
    { hover: 'none' }, { hover: false }, { hover: 'bad' },
    { pointer: 'coarse' }, { pointerCoarse: true }, { pointerCoarse: false }, { pointer: 'bad' },
    { anyHover: 'none' }, { anyHover: null }, { anyHover: 'bad' },
    { anyPointer: 'coarse' }, { anyPointer: null }, { anyPointer: 'bad' },
    { orientation: 'landscape' }, { orientation: 'auto' }, { orientation: null }, { orientation: 'bad' },
    { safeAreaInsets: { top: 20 } },
    { safeAreaInsets: { top: '25', bottom: -0 } },
    { safeAreaInsets: { top: -1 } },
    { safeAreaInsets: { top: NaN } },
    { safeAreaInsets: { top: 'abc' } },
    { safeAreaInsets: 'bad' },
    { safeAreaInsets: null },
    { safeAreaInsets: { top: '' } },
    { safeArea: { top: 10, bottom: 6 } },
    { 'safe-area': { top: 4 } },
    { safeArea: { __isWxSafeAreaRect: true, left: 0, top: 44, right: 390, bottom: 844 }, width: 390, height: 844 },
    { safeAreaInsetTop: 12 }, { safeAreaInsetTop: '13' }, { safeAreaInsetTop: -1 }, { safeAreaInsetTop: 'x' },
    { safeAreaInsetRight: 0, safeAreaInsetLeft: 7 },
    { 'safe-area-inset-bottom': 9, safeAreaInsetTop: 8 },
    { safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 }, safeAreaInsetTop: 15 },
    { safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 }, safeAreaInsetTop: 15, safeAreaInsetLeft: 0 },
    { safeAreaInsets: { top: -5 }, safeAreaInsetTop: 30 },
    { safeAreaInsetTop: -5, safeAreaInsets: { top: 30 } },
    { width: 390, safeAreaInsetTop: 1, pointer: 'coarse', colorScheme: 'dark', hover: 'none' },
  ];
  for (let i = 0; i < patches.length; i += 1) {
    const make = (mod) => mod.createEnvState({
      width: 390, height: 844, dpr: 2, rootPx: 16,
      safeAreaInsets: { top: 1, right: 2, bottom: 3, left: 4 },
    });
    const a = capture(() => {
      const env = make(currentModule);
      const mask = env.setViewport(patches[i]);
      return { mask, snap: snapshotOf(env) };
    });
    const b = capture(() => {
      const env = make(baseline);
      const mask = env.setViewport(patches[i]);
      return { mask, snap: snapshotOf(env) };
    });
    assertSameTrace(`viewport#${i} ${describe(patches[i])}`, a, b);
  }
});

test('M939 differential script: backings, setters, features, capture/restore', async () => {
  const baseline = await loadBaseline();
  const script = {
    initial: { width: 390, height: 844, dpr: 3, rootPx: 16, safeAreaInsets: { top: 20, bottom: 30 } },
    steps: [
      { op: 'capture', label: 'capture0' },
      { op: 'width', label: 'w-string', value: '500' },
      { op: 'height', label: 'h-number', value: 700 },
      { op: 'dpr', label: 'dpr-string', value: '2' },
      { op: 'rootPx', label: 'root-string', value: ' 18 ' },
      { op: 'width', label: 'w-bad', value: '' },
      { op: 'dpr', label: 'dpr-zero', value: 0 },
      { op: 'rootPx', label: 'root-nan', value: NaN },
      { op: 'hover', label: 'hover-bool', value: false },
      { op: 'pointer', label: 'pointer-coarse', value: true },
      { op: 'colorGamut', label: 'gamut', value: 'p3' },
      { op: 'colorGamut', label: 'gamut-bad', value: 'xyz' },
      { op: 'colorScheme', label: 'scheme', value: 'dark' },
      { op: 'orientation', label: 'orientation', value: 'landscape' },
      { op: 'anyHover', label: 'any-hover', value: 'none' },
      { op: 'anyPointer', label: 'any-pointer', value: 'coarse' },
      { op: 'setSafeAreaInsets', label: 'insets-string', value: { top: '12', right: '0', bottom: '4', left: '0' } },
      { op: 'setSafeAreaInsets', label: 'insets-null', value: { top: null } },
      { op: 'setSafeAreaInset', label: 'edge-top', edge: 'top', value: '33' },
      { op: 'setSafeAreaInset', label: 'edge-bad', edge: 'top', value: -1 },
      { op: 'setSafeAreaInset', label: 'edge-name', edge: 'safe-area-inset-left', value: 9 },
      { op: 'setRootPx', label: 'set-root', value: '20' },
      { op: 'setFeature', label: 'feat-width', name: 'viewport-width', value: '600' },
      { op: 'setFeature', label: 'feat-inset', name: 'safe-area-inset-bottom', value: '7' },
      { op: 'setFeature', label: 'feat-orient', name: 'orientation', value: 'auto' },
      { op: 'setFeature', label: 'feat-hover', name: 'any-hover', value: null },
      { op: 'getFeature', label: 'get-width', name: 'width' },
      { op: 'getFeature', label: 'get-inset', name: 'safe-area-inset-top' },
      { op: 'getSafeAreaInset', label: 'get-inset-2', name: 'top' },
      { op: 'setViewport', label: 'vp-mixed', value: { width: '640', height: 480, dpr: '1.5', rootPx: 17, safeAreaInsets: { top: 2 }, safeAreaInsetLeft: 1 } },
      { op: 'capture', label: 'capture1' },
      { op: 'restore', label: 'restore', value: { width: '390', height: '844', dpr: '3', rootPx: '16', safeAreaInsets: { top: '20' } } },
      { op: 'restore', label: 'restore-bad', value: { width: -1 } },
      { op: 'apply', label: 'apply-subscribe', fn: (env) => {
        const seen = [];
        const off = env.subscribe((snap, mask) => seen.push([snap.width, mask]));
        const m = env.setViewport({ width: 500, safeAreaInsetTop: 9 });
        off();
        return { m, seen };
      } },
    ],
  };
  const a = exercise(currentModule, script);
  const b = exercise(baseline, script);
  assertSameTrace('script', a, b);
});

test('M939 traps and proxies stay fail-closed like baseline', async () => {
  const baseline = await loadBaseline();
  const makeProxy = (throwOn, value) => new Proxy({ width: 390, height: 700 }, {
    has() { throw new Error(`has:${throwOn}`); },
    getOwnPropertyDescriptor(target, key) {
      if (key === throwOn) throw new Error(`gopd:${key}`);
      return Object.getOwnPropertyDescriptor(target, key);
    },
    get(target, key) {
      if (key === throwOn) throw new Error(`get:${key}`);
      return target[key];
    },
  });
  const proxies = [
    makeProxy('width', 1),
    makeProxy('height', 1),
    new Proxy({ width: 390 }, { has() { throw new Error('has-boom'); } }),
    { width: { get valueOf() { throw new Error('valueOf-boom'); } } },
    { safeAreaInsets: { get top() { throw new Error('inset-top-boom'); } } },
  ];
  for (let i = 0; i < proxies.length; i += 1) {
    const a = capture(() => snapshotOf(currentModule.createEnvState(proxies[i])));
    const b = capture(() => snapshotOf(baseline.createEnvState(proxies[i])));
    assertSameTrace(`ctor-proxy#${i}`, a, b);
    const a2 = capture(() => {
      const env = currentModule.createEnvState({ width: 300, height: 400 });
      return env.setViewport(proxies[i]);
    });
    const b2 = capture(() => {
      const env = baseline.createEnvState({ width: 300, height: 400 });
      return env.setViewport(proxies[i]);
    });
    assertSameTrace(`viewport-proxy#${i}`, a2, b2);
  }
});

test('M939 resolver + media-query differential', async () => {
  const baseline = await loadBaseline();
  const envInput = {
    width: 390, height: 844, dpr: 3, rootPx: 16,
    safeAreaInsets: { top: 20, right: 0, bottom: 30, left: 0 },
  };
  const envs = [
    baseline.createEnvState(envInput),
    baseline.createEnvState({ ...envInput, orientation: 'landscape', hover: 'none', pointer: 'coarse', colorScheme: 'dark', colorGamut: 'p3' }),
    { width: '390', height: '844', safeArea: { top: '20' } },
  ];
  const queryList = [
    '(min-width: 600px)', '(max-width: 400px)', '(width: 390px)', '(aspect-ratio: 390/844)',
    '(min-aspect-ratio: 1/2)', '(resolution: 3dppx)', '(orientation: portrait)', '(hover: hover)',
    '(pointer: coarse)', '(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)',
    '(color-gamut: p3)', 'screen and (min-width: 300px)', 'print', 'not screen', 'all',
    '(400px <= width <= 800px)', '(width >= 400px)', '(height < 800px)', '',
    '(prefers-reduced-motion: reduce), (prefers-color-scheme: dark)',
  ];
  const envForCurrent = currentModule.createEnvState(envInput);
  const envForBase = baseline.createEnvState(envInput);
  for (const q of queryList) {
    assert.deepEqual(
      capture(() => currentModule.evaluateMediaQuery(q, envForCurrent)),
      capture(() => baseline.evaluateMediaQuery(q, envForBase)),
      `evaluateMediaQuery ${q}`,
    );
    assert.deepEqual(
      capture(() => currentModule.compileMediaQuery(q).mask),
      capture(() => baseline.compileMediaQuery(q).mask),
      `compileMediaQuery ${q}`,
    );
  }
  assert.deepEqual(
    capture(() => computeEnvMaskFromMediaQueries(queryList)),
    capture(() => baseline.computeEnvMaskFromMediaQueries(queryList)),
  );
  const texts = [
    'env(safe-area-inset-top)', 'env(safe-area-inset-top, 8px)', 'env(safe-area-inset-right, 4px)',
    'env(unknown, 10px)', 'env(keyboard-inset-height, env(safe-area-inset-top))',
    'calc(10px + env(safe-area-inset-bottom))', 'max(10px, env(safe-area-inset-left))',
    'clamp(1px, env(safe-area-inset-top), 50px)', '12px', '2em', '3rem', '50vw', '50vh',
    '50vmin', '50vmax', '1in', '1cm', '1mm', '1q', '1pt', '1pc', 'calc(100% - 10px)', 'bad',
  ];
  for (const text of texts) {
    assert.deepEqual(
      capture(() => currentModule.resolveSafeAreaLengthPx(text, envForCurrent)),
      capture(() => baseline.resolveSafeAreaLengthPx(text, envForBase)),
      `resolveSafeAreaLengthPx ${text}`,
    );
    assert.deepEqual(
      capture(() => currentModule.resolveSafeAreaEnv(text, envForCurrent)),
      capture(() => baseline.resolveSafeAreaEnv(text, envForBase)),
      `resolveSafeAreaEnv ${text}`,
    );
    assert.deepEqual(
      capture(() => currentModule.parseSafeAreaEnvName(text)),
      capture(() => baseline.parseSafeAreaEnvName(text)),
      `parseSafeAreaEnvName ${text}`,
    );
    assert.deepEqual(
      capture(() => currentModule.resolveSafeAreaLengthPx(text, envs[2], { viewport: { width: '390', height: '844' }, rootFontSize: 16, parentFontSize: 16 })),
      capture(() => baseline.resolveSafeAreaLengthPx(text, envs[2], { viewport: { width: '390', height: '844' }, rootFontSize: 16, parentFontSize: 16 })),
      `resolveSafeAreaLengthPx plain ${text}`,
    );
  }
  for (const name of ['width', 'viewport-width', 'safe-area-inset-top', 'safeAreaInsetLeft', 'unknown', null, 5]) {
    assert.deepEqual(
      capture(() => currentModule.isKnownEnvFeature(name)),
      capture(() => baseline.isKnownEnvFeature(name)),
      `isKnownEnvFeature ${String(name)}`,
    );
  }
});

test('M939 constructor + setViewport allocation-free hot path keeps snapshot identity stable', async () => {
  const env = createEnvState({ width: 390, height: 844, dpr: 3, safeAreaInsets: { top: 20, bottom: 30 } });
  const s1 = env.snapshot();
  for (let i = 0; i < 200; i += 1) {
    assert.equal(env.setViewport({ width: 390, height: 844, dpr: 3 }), 0);
    assert.equal(env.snapshot(), s1);
  }
  assert.equal(env.setSafeAreaInsets({ top: 20, bottom: 30, right: 0, left: 0 }), 0);
  assert.equal(env.getSafeAreaInsets(), s1.safeAreaInsets);
  env.setSafeAreaInset('top', 24);
  const s2 = env.snapshot();
  assert.notEqual(s2, s1);
  assert.deepEqual({ ...s2.safeAreaInsets }, { top: 24, right: 0, bottom: 30, left: 0 });
  assert.equal(env.setSafeAreaInset('top', 24), 0);
  assert.equal(env.snapshot(), s2);
});

test('M939 source has no node: imports and zero label templates on normal numeric path', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../src/viewport-env/env-state.mjs', import.meta.url), 'utf8');
  assert.equal(/\bnode:/.test(source), false, 'runtime module must not import node: builtins');
  assert.equal(source.includes('snapshotProps('), false, 'old snapshotProps removed');
  assert.equal(source.includes('function setBacking('), false, 'per-instance setBacking closure removed');
});
