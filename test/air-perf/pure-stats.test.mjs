import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  percentile,
  summarizeSamples,
  computeSlope,
  computeCpuRatio,
  computeCpuDrift,
  evaluateWindowValidity,
} from '../../tools/air-perf/pure-stats.mjs';
import { isHardwareGpuRenderer, SOFTWARE_RENDERER_PATTERN } from '../../tools/air-perf/gpu-check.mjs';
import { measureNodeCpuMs, pageCpuCalibrationExpression } from '../../tools/air-perf/cpu-calib.mjs';
import * as pageProbes from '../../tools/air-perf/page-probes.mjs';
import { isHardwareGpuRenderer as gcIsHw, readWebglRendererInPage } from '../../tools/air-perf/gpu-check.mjs';

function greenInput(overrides = {}) {
  return {
    chromeLockHeld: true,
    competingSlotsBefore: 0,
    competingSlotsAfter: 0,
    preCpuMs: 20,
    postCpuMs: 21,
    gpuRenderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    requireHardwareGpu: true,
    bootErrors: [],
    pageErrors: [],
    measurementCompleted: true,
    ...overrides,
  };
}

test('percentile: exact linear interpolation values on known array', () => {
  assert.equal(percentile([1, 2, 3, 4], 0), 1);
  assert.equal(percentile([1, 2, 3, 4], 50), 2.5);
  assert.equal(percentile([1, 2, 3, 4], 100), 4);
  assert.equal(percentile([4, 1, 3, 2], 50), 2.5);
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 48);
  assert.equal(percentile([5, 5, 5], 99), 5);
});

test('percentile: unsorted input is not mutated', () => {
  const input = [9, 1, 5];
  const p = percentile(input, 50);
  assert.equal(p, 5);
  assert.deepEqual(input, [9, 1, 5]);
});

test('percentile: empty array, non-array, invalid p, NaN/Infinity element return null (never 0)', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile(null, 50), null);
  assert.equal(percentile(undefined, 50), null);
  assert.equal(percentile('123', 50), null);
  assert.equal(percentile([1, 2, 3], -1), null);
  assert.equal(percentile([1, 2, 3], 101), null);
  assert.equal(percentile([1, 2, 3], NaN), null);
  assert.equal(percentile([1, 2, 3], '50'), null);
  assert.equal(percentile([1, NaN, 3], 50), null);
  assert.equal(percentile([1, Infinity, 3], 50), null);
  assert.equal(percentile([undefined, 3], 50), null);
});

test('summarizeSamples: empty array -> n=0, count=0, all numeric stats null', () => {
  const s = summarizeSamples([]);
  assert.equal(s.n, 0);
  assert.equal(s.count, 0);
  for (const k of ['min', 'max', 'mean', 'p50', 'p95', 'p99']) assert.equal(s[k], null);
  assert.deepEqual(summarizeSamples(null).p50, null);
});

test('summarizeSamples: non-finite element yields null stats (never silently dropped to fake mean)', () => {
  const s = summarizeSamples([10, NaN, 30]);
  assert.equal(s.n, 3);
  assert.equal(s.p50, null);
  assert.equal(s.mean, null);
});

test('summarizeSamples: computes exact stats on finite samples', () => {
  const s = summarizeSamples([30, 10, 20]);
  assert.equal(s.n, 3);
  assert.equal(s.min, 10);
  assert.equal(s.max, 30);
  assert.equal(s.mean, 20);
  assert.equal(s.p50, 20);
  assert.ok(Math.abs(s.p95 - 29) < 1e-12);
});

test('computeSlope: least squares positive, negative, horizontal, and degenerate inputs', () => {
  assert.equal(computeSlope([0, 1, 2, 3], [10, 20, 30, 40]), 10);
  assert.equal(computeSlope([0, 1, 2], [10, 5, 0]), -5);
  assert.equal(computeSlope([0, 1, 2], [7, 7, 7]), 0);
  assert.equal(computeSlope([0], [1]), null);
  assert.equal(computeSlope([], []), null);
  assert.equal(computeSlope([1, 1], [2, 3]), null);
  assert.equal(computeSlope([0, 1], [1]), null);
  assert.equal(computeSlope([0, NaN], [1, 2]), null);
  assert.equal(computeSlope(null, [1, 2]), null);
});

test('computeCpuRatio and computeCpuDrift: invalid pre/post fail closed to null', () => {
  assert.equal(computeCpuRatio(22, 20), 1.1);
  assert.equal(computeCpuRatio(10, 0), null);
  assert.equal(computeCpuRatio(10, -1), null);
  assert.equal(computeCpuRatio(NaN, 20), null);
  assert.equal(computeCpuRatio(10, NaN), null);
  assert.equal(computeCpuRatio(10, undefined), null);
  assert.ok(Math.abs(computeCpuDrift(20, 26) - 0.3) < 1e-12);
  assert.equal(computeCpuDrift(20, NaN), null);
});

test('isHardwareGpuRenderer: AMD D3D11 / NVIDIA D3D11 / Intel ANGLE hardware strings pass', () => {
  assert.equal(isHardwareGpuRenderer('ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'), true);
  assert.equal(isHardwareGpuRenderer('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'), true);
  assert.equal(isHardwareGpuRenderer('ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'), true);
  assert.equal(isHardwareGpuRenderer('AMD Radeon RX 7900 XTX (radeonsi, navi31, LLVM 17.0.6, 256 bits)'), true);
});

test('isHardwareGpuRenderer: SwiftShader, llvmpipe, Google SwiftShader, Basic Render, lavapipe, software, empty rejected', () => {
  assert.equal(isHardwareGpuRenderer('Google SwiftShader'), false);
  assert.equal(isHardwareGpuRenderer('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)'), false);
  assert.equal(isHardwareGpuRenderer('llvmpipe (LLVM 15.0.7, 256 bits)'), false);
  assert.equal(isHardwareGpuRenderer('Microsoft Basic Render Driver'), false);
  assert.equal(isHardwareGpuRenderer('lavapipe'), false);
  assert.equal(isHardwareGpuRenderer('Software Rasterizer'), false);
  assert.equal(isHardwareGpuRenderer('unknown'), false);
  assert.equal(isHardwareGpuRenderer('unavailable-webgl2'), false);
  assert.equal(isHardwareGpuRenderer(''), false);
  assert.equal(isHardwareGpuRenderer('   '), false);
  assert.equal(isHardwareGpuRenderer(null), false);
  assert.equal(isHardwareGpuRenderer(undefined), false);
  assert.equal(SOFTWARE_RENDERER_PATTERN.test('SwiftShader'), true);
});

test('evaluateWindowValidity: all green conditions -> windowValid=true and empty reasons', () => {
  const r = evaluateWindowValidity(greenInput());
  assert.equal(r.windowValid, true, JSON.stringify(r.reasons));
  assert.deepEqual(r.reasons, []);
  assert.ok(Math.abs(r.metrics.cpuDrift - 0.05) < 1e-12);
});

test('evaluateWindowValidity: chromeLockHeld false fails with chromeLockHeld reason', () => {
  for (const v of [false, undefined, null, 1]) {
    const r = evaluateWindowValidity(greenInput({ chromeLockHeld: v }));
    assert.equal(r.windowValid, false);
    assert.ok(r.reasons.some((x) => x.includes('chromeLockHeld')));
  }
});

test('evaluateWindowValidity: measurementCompleted false fails with measurementCompleted reason', () => {
  const r = evaluateWindowValidity(greenInput({ measurementCompleted: false }));
  assert.equal(r.windowValid, false);
  assert.ok(r.reasons.some((x) => x.includes('measurementCompleted')));
});

test('evaluateWindowValidity: competingSlotsBefore or competingSlotsAfter > 0 or missing fails closed', () => {
  const before = evaluateWindowValidity(greenInput({ competingSlotsBefore: 1 }));
  assert.equal(before.windowValid, false);
  assert.ok(before.reasons.some((x) => x.includes('competingSlotsBefore')));

  const after = evaluateWindowValidity(greenInput({ competingSlotsAfter: 2 }));
  assert.equal(after.windowValid, false);
  assert.ok(after.reasons.some((x) => x.includes('competingSlotsAfter')));

  const missing = evaluateWindowValidity(greenInput({ competingSlotsBefore: undefined, competingSlotsAfter: null }));
  assert.equal(missing.windowValid, false);
  assert.equal(missing.reasons.filter((x) => x.includes('competingSlots')).length, 2);
});

test('evaluateWindowValidity: CPU drift 30% > default 15% tolerance fails; custom tighter tolerance respected', () => {
  const drift = evaluateWindowValidity(greenInput({ preCpuMs: 20, postCpuMs: 26 }));
  assert.equal(drift.windowValid, false);
  assert.ok(drift.reasons.some((x) => x.toLowerCase().includes('cpu') && x.includes('drift')));

  const tighter = evaluateWindowValidity(greenInput({ preCpuMs: 20, postCpuMs: 21, cpuDriftTolerance: 0.03 }));
  assert.equal(tighter.windowValid, false);
});

test('evaluateWindowValidity: postCpuMs=0, negative, NaN, missing, or preCpuMs=0 all fail closed', () => {
  for (const bad of [0, -1, NaN, Infinity, undefined, null, '20']) {
    const r = evaluateWindowValidity(greenInput({ postCpuMs: bad }));
    assert.equal(r.windowValid, false, `postCpuMs=${String(bad)} should be invalid`);
    assert.ok(r.reasons.some((x) => x.includes('postCpuMs')));
  }
  const rPre = evaluateWindowValidity(greenInput({ preCpuMs: 0 }));
  assert.equal(rPre.windowValid, false);
  assert.ok(rPre.reasons.some((x) => x.includes('preCpuMs')));
});

test('evaluateWindowValidity: missing gpuRenderer or software renderer fails when requireHardwareGpu true', () => {
  for (const bad of [undefined, null, '', 'Google SwiftShader', 'llvmpipe (LLVM 15)']) {
    const r = evaluateWindowValidity(greenInput({ gpuRenderer: bad }));
    assert.equal(r.windowValid, false, `renderer=${String(bad)} should be invalid`);
    assert.ok(r.reasons.some((x) => x.includes('gpuRenderer')));
  }
  const relaxed = evaluateWindowValidity(greenInput({ gpuRenderer: 'Google SwiftShader', requireHardwareGpu: false }));
  assert.equal(relaxed.windowValid, true);
});

test('evaluateWindowValidity: bootErrors non-empty or non-array fails closed', () => {
  const r1 = evaluateWindowValidity(greenInput({ bootErrors: ['launch failed'] }));
  assert.equal(r1.windowValid, false);
  assert.ok(r1.reasons.some((x) => x.includes('bootErrors')));
  const r2 = evaluateWindowValidity(greenInput({ bootErrors: undefined }));
  assert.equal(r2.windowValid, false);
  assert.ok(r2.reasons.some((x) => x.includes('bootErrors')));
});

test('evaluateWindowValidity: pageErrors non-empty or missing fails closed (undefined never treated as 0)', () => {
  const r1 = evaluateWindowValidity(greenInput({ pageErrors: ['Uncaught TypeError'] }));
  assert.equal(r1.windowValid, false);
  assert.ok(r1.reasons.some((x) => x.includes('pageErrors')));
  const r2 = evaluateWindowValidity(greenInput({ pageErrors: undefined }));
  assert.equal(r2.windowValid, false);
  assert.ok(r2.reasons.some((x) => x.includes('pageErrors')));
});

test('evaluateWindowValidity: non-object or empty input fails closed without throwing', () => {
  assert.equal(evaluateWindowValidity({}).windowValid, false);
  assert.equal(evaluateWindowValidity(null).windowValid, false);
  assert.equal(evaluateWindowValidity(undefined).windowValid, false);
  assert.equal(evaluateWindowValidity([]).windowValid, false);
});

test('page CPU calibration optional check catches page calibration drift', () => {
  const ok = evaluateWindowValidity(greenInput({ prePageCpuMs: 10, postPageCpuMs: 10.5 }));
  assert.equal(ok.windowValid, true);
  const bad = evaluateWindowValidity(greenInput({ prePageCpuMs: 10, postPageCpuMs: 13 }));
  assert.equal(bad.windowValid, false);
  assert.ok(bad.reasons.some((x) => x.includes('page CPU')));
});

test('measureNodeCpuMs and pageCpuCalibrationExpression produce positive finite durations', () => {
  const ms = measureNodeCpuMs(50000);
  assert.equal(typeof ms, 'number');
  assert.ok(Number.isFinite(ms) && ms > 0);
  const expr = pageCpuCalibrationExpression(10000);
  assert.equal(typeof expr, 'string');
  const bannedEvalToken = 'ev' + 'al(';
  const bannedFnToken = 'new ' + 'Func' + 'tion(';
  assert.ok(!expr.includes(bannedEvalToken) && !expr.includes(bannedFnToken));
  assert.ok(typeof measureNodeCpuMs(0) === 'number');
});

test('page-probe exported functions are self-contained and contain no eval or node imports', () => {
  for (const fn of [pageProbes.installPerfProbeInit, pageProbes.runPageCalibration, pageProbes.readTimingMarksInPage]) {
    const src = fn.toString();
    assert.ok(src.length > 50);
    assert.ok(!src.includes('ev' + 'al('));
    assert.ok(!src.includes('new ' + 'Func' + 'tion('));
    assert.ok(!src.includes('node:'));
  }
});

test('every browser-injected probe runs standalone inside an isolated node:vm sandbox (no external closure helpers)', async () => {
  const timers = new Set();
  const trackedSetTimeout = (cb, ms) => {
    const id = setTimeout(() => { timers.delete(id); cb(); }, ms);
    timers.add(id);
    return id;
  };
  const clearTracked = (id) => { timers.delete(id); clearTimeout(id); };
  try {
    for (const [name, fn] of Object.entries(pageProbes)) {
      if (typeof fn !== 'function') continue;
      const sandbox = {
        Math, Promise, JSON, Object, Array, Number, String, Boolean, Error, TypeError,
        isFinite, isNaN, parseInt, parseFloat, setTimeout: trackedSetTimeout, clearTimeout: clearTracked, console,
        performance: {
          now: (() => { let t = 100; return () => { t += 16; return t; }; })(),
          getEntriesByName: () => [],
        },
        document: {
          readyState: 'complete',
          querySelector: () => null,
          createElement: () => ({ getContext: () => null }),
        },
        requestAnimationFrame: (cb) => trackedSetTimeout(() => cb(132), 1),
      };
      sandbox.window = {
        addEventListener() {},
        requestAnimationFrame: sandbox.requestAnimationFrame,
        PerformanceObserver: undefined,
      };
      vm.createContext(sandbox);
      vm.runInContext(`globalThis.__fn = ${fn.toString()};`, sandbox, { filename: `${name}.js` });
      const fnInSandbox = sandbox.__fn;
      assert.equal(typeof fnInSandbox, 'function', `${name} must compile to a function in vm`);
      if (name === 'installPerfProbeInit') {
        assert.doesNotThrow(() => fnInSandbox());
        assert.equal(typeof sandbox.window.__airPerf.beginSamples, 'function');
        sandbox.window.__airPerf.beginSamples();
        assert.equal(sandbox.window.__airPerf.sampling, true);
        sandbox.window.__airPerf.endSamples();
        assert.equal(sandbox.window.__airPerf.sampling, false);
      } else if (name === 'runPageCalibration') {
        const ms = fnInSandbox(20000);
        assert.ok(typeof ms === 'number' && Number.isFinite(ms) && ms > 0, `${name} returns positive ms`);
      } else if (name === 'readIdleWindowInPage') {
        sandbox.window.__audit = { layoutCount: 3, drawCalls: 5, frameCount: 10 };
        sandbox.window.__airPerf = { longTasks: [], rafTimestamps: [100, 116, 132, 148], inputSeq: 0, inputs: [], lastInputAt: null };
        const idle = await fnInSandbox(30);
        assert.equal(idle.layoutCountDelta, 0);
        assert.equal(idle.drawCallsDelta, 0);
        assert.equal(idle.frameCountDelta, 0);
        assert.equal(idle.cpuBusyMsIn2s, 0);
      } else {
        const arg = name === 'measureClickToPaintInPage' ? ['#none', 1] : (name === 'readClickToPaintSampleInPage' ? [0] : []);
        sandbox.window.__airPerf = { longTasks: [], frames: [], events: [], rafTimestamps: [100, 116, 132], inputs: [], lastInputAt: 101, inputSeq: 1 };
        const out = fnInSandbox.apply(undefined, arg);
        if (out && typeof out.then === 'function') await out;
      }
    }
    const glSandbox = { document: { createElement: () => ({ getContext: () => null }) } };
    vm.createContext(glSandbox);
    vm.runInContext(`globalThis.__fn = (${readWebglRendererInPage.toString()});`, glSandbox);
    const res = glSandbox.__fn();
    assert.equal(res.isHardwareGpu, false);
    assert.equal(typeof gcIsHw, 'function');
  } finally {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  }
});
