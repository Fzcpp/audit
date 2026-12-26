// M421 tests: real lock callback assembly (reusing wrapper tooling; fake
// implementations injected; no browser/lock/real probe invocation).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_HOST_LOAD_WINDOW_MS,
  M1_FORMAL_LOCK_CALLBACKS,
  M1_FORMAL_LOCK_CALLBACKS_KIND,
  M1_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION,
  M1_FORMAL_LOCK_CALLBACKS_TOOL,
  M1_FORMAL_PROBE_BASELINE_FIELD,
  createM1FormalLockCallbacks,
  resolveM1FrozenProbeBaseline,
} from '../../tools/m1/formal-window-lock-callbacks.mjs';
import { KERNEL_PROBE_V2_METHOD } from '../../tools/bench-baseline/probe-sampling.mjs';
import { assertDeepFrozen } from './m421-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const CALLBACKS_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-lock-callbacks.mjs');

test('m421 lock callbacks: reuses wrapper tooling, never imports/spawns wrapper.mjs or a browser, LF-only', () => {
  const source = fs.readFileSync(CALLBACKS_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.ok(source.includes("from '../bench-baseline/probe-sampling.mjs'"), '必须复用 probe-sampling 方法常量');
  assert.ok(source.includes("from '../bench-baseline/lock-lib.mjs'"), '必须复用 lock-lib 进程树计数');
  assert.ok(source.includes("from '../bench-baseline/os-tools.mjs'"), '必须复用 os-tools 进程探针');
  assert.ok(source.includes("import('../bench-baseline/probe.mjs')"), 'kernel_step 探针应懒加载既有 probe.mjs');
  assert.ok(source.includes("import('../harness/clean-window.mjs')"), 'host load 应复用 clean-window.sampleHostLoadPctDefault');
  assert.ok(source.includes('resolveKernelProbeAssetPaths'), '冻结基线路径应复用 probe.mjs 资产解析');
  assert.equal(/\bfrom\s+['"]\.\.\/bench-baseline\/wrapper\.mjs['"]/.test(source), false, '不得导入 wrapper.mjs（避免嵌套 chrome.lock）');
  assert.equal(/\brunWrapper\b/.test(source), false);
  assert.equal(/\bchild_process\b/.test(source), false, '不得直接 spawn 子进程/浏览器');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false);
  assert.equal(/\bwriteFileSync|\bmkdirSync|\bunlinkSync|\brmSync\b/.test(source), false, '不得写/删文件');
  assert.equal(/\bopenSync\b|\bmkdirSync\b|\bwriteFileSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '不得创建/写/删文件或锁');

  assert.equal(M1_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION, 'audit-m1-formal-lock-callbacks/1');
  assert.equal(M1_FORMAL_LOCK_CALLBACKS_KIND, 'audit-m1-formal-lock-callbacks');
  assert.equal(M1_FORMAL_LOCK_CALLBACKS_TOOL, 'audit-m1-formal-lock-callbacks');
  assert.equal(M1_FORMAL_PROBE_BASELINE_FIELD, 'newBaseline.aggregate18Us');
  assert.equal(M1_FORMAL_HOST_LOAD_WINDOW_MS, 200);
  assert.equal(M1_FORMAL_LOCK_CALLBACKS.probeMethod, KERNEL_PROBE_V2_METHOD.methodId);
  assert.ok(Object.isFrozen(M1_FORMAL_LOCK_CALLBACKS));
  assert.ok(Object.isFrozen(M1_FORMAL_LOCK_CALLBACKS.allowedOptionKeys));
});

test('m421 lock callbacks: injected fakes are returned frozen and never invoked during assembly', async () => {
  let calls = 0;
  const fakes = {
    probeChrome: async () => { calls += 1; return 0; },
    runProbes: async () => { calls += 1; return 100; },
    runHostLoad: async () => { calls += 1; return 12; },
    runOuterProbe: async () => { calls += 1; return 1000; },
    probeBaseline: 100,
  };
  const created = await createM1FormalLockCallbacks(fakes);
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assertDeepFrozen(created);
  assert.equal(calls, 0, '装配阶段不得调用任何回调');
  assert.equal(created.callbacks.probeChrome, fakes.probeChrome);
  assert.equal(created.callbacks.runProbes, fakes.runProbes);
  assert.equal(created.callbacks.runHostLoad, fakes.runHostLoad);
  assert.equal(created.callbacks.runOuterProbe, fakes.runOuterProbe);
  assert.equal(created.callbacks.probeBaseline, 100);
  assert.deepEqual(created.sources, {
    probeChrome: 'injected',
    runProbes: 'injected',
    runHostLoad: 'injected',
    runOuterProbe: 'injected',
    probeBaseline: 'explicit',
  });
});

test('m421 lock callbacks: default wrapper-tooling implementations use injected low-level fns (probeChrome/probes/hostLoad/outerProbe)', async () => {
  let clockNow = 1_700_000_000_000;
  const kernelCalls = [];
  const loadCalls = [];
  const outerCalls = [];
  const created = await createM1FormalLockCallbacks({
    probeBaseline: 100,
    getChromeProcessRows: () => [
      { pid: 1, ppid: 0 },
      { pid: 2, ppid: 1 },
      { pid: 3, ppid: 0 },
    ],
    getChromeProcessCount: () => 2,
    runKernelProbe: async (options) => {
      kernelCalls.push({ ...options });
      return {
        primaryUs: 101,
        ratioValues: [1.01, 0.99],
        maxDeviationPct: 1,
        pass: true,
        mode: 'kernel_step-38frame-41fca03-segmented-median-v2',
        fallback: false,
      };
    },
    sampleHostLoad: async (windowMs) => {
      loadCalls.push(windowMs);
      return 12.5;
    },
    runOuterProbeImpl: async (options) => {
      outerCalls.push({ ...options });
      return { ok: true, probe: { primaryMs: 432.1, primaryUs: 432100 } };
    },
    hostLoadWindowMs: 150,
  });
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assert.deepEqual(created.sources, {
    probeChrome: 'wrapper-tooling',
    runProbes: 'wrapper-tooling',
    runHostLoad: 'wrapper-tooling',
    runOuterProbe: 'wrapper-tooling',
    probeBaseline: 'explicit',
  });
  assert.equal(created.callbacks.probeBaseline, 100);

  // probeChrome: rootPid closure -> own vs foreign chrome (fail-closed split).
  assert.deepEqual(await created.callbacks.probeChrome({ rootPid: 1 }), { totalChrome: 3, ownChrome: 2, foreignChrome: 1 });
  assert.deepEqual(await created.callbacks.probeChrome({}), { totalChrome: 3, ownChrome: 0, foreignChrome: 3 });
  assert.deepEqual(await created.callbacks.probeChrome({}), { totalChrome: 3, ownChrome: 0, foreignChrome: 3 });

  // runProbes: returns the comparable primaryUs and passes the frozen method rules.
  const probeValue = await created.callbacks.runProbes('preLock', { windowId: 'win-m421' });
  assert.equal(probeValue, 101);
  assert.equal(kernelCalls.length, 1);
  assert.equal(kernelCalls[0].thresholdPct, KERNEL_PROBE_V2_METHOD.thresholdPct);
  assert.equal(kernelCalls[0].method, KERNEL_PROBE_V2_METHOD.methodId);
  assert.equal(kernelCalls[0].label, 'm1-formal-preLock-win-m421');

  // runHostLoad: forwards the configured sample window and returns the pct.
  assert.equal(await created.callbacks.runHostLoad('postWindow', {}), 12.5);
  assert.deepEqual(loadCalls, [150]);

  // runOuterProbe: returns the fresh-process CPU primaryMs.
  assert.equal(await created.callbacks.runOuterProbe('outerPre', {}), 432.1);
  assert.equal(outerCalls.length, 1);
  assert.equal(outerCalls[0].method, KERNEL_PROBE_V2_METHOD.methodId);
  assert.match(outerCalls[0].label, /outerPre/);
  clockNow += 1;
  assert.ok(clockNow > 0);
});

test('m421 lock callbacks: probeChrome fails closed when process rows are unavailable; count fallback reports foreign chrome', async () => {
  const make = async (rows, count) => {
    const created = await createM1FormalLockCallbacks({
      probeBaseline: 100,
      getChromeProcessRows: () => rows,
      getChromeProcessCount: () => count,
      runKernelProbe: async () => ({ primaryUs: 100, ratioValues: [1], pass: true }),
      sampleHostLoad: async () => 1,
      runOuterProbeImpl: async () => ({ ok: true, probe: { primaryMs: 1 } }),
    });
    assert.equal(created.ok, true, JSON.stringify(created.errors));
    return created.callbacks;
  };
  const zero = await make(null, 0);
  assert.deepEqual(await zero.probeChrome({}), { totalChrome: 0, ownChrome: 0, foreignChrome: 0 });
  const busy = await make(null, 2);
  assert.deepEqual(await busy.probeChrome({}), { totalChrome: 2, ownChrome: 0, foreignChrome: 2 });
  const bad = await make(null, -1);
  assert.equal(await bad.probeChrome({}), -1);
  const throwing = await make(null, () => { throw new Error('powershell failed'); });
  // getChromeProcessCount override that throws is caught by makeDefaultProbeChrome.
  const created = await createM1FormalLockCallbacks({
    probeBaseline: 100,
    getChromeProcessRows: () => null,
    getChromeProcessCount: () => { throw new Error('powershell failed'); },
    runKernelProbe: async () => ({ primaryUs: 100, ratioValues: [1], pass: true }),
    sampleHostLoad: async () => 1,
    runOuterProbeImpl: async () => ({ ok: true, probe: { primaryMs: 1 } }),
  });
  assert.equal(created.ok, true);
  assert.equal(await created.callbacks.probeChrome({}), -1);
  assert.equal(typeof throwing.probeChrome, 'function');
});

test('m421 lock callbacks: kernel probe fallback/missing ratioValues/pass=false/non-positive values are rejected', async () => {
  const makeProbe = async (probeValue) => {
    const created = await createM1FormalLockCallbacks({
      probeBaseline: 100,
      probeChrome: async () => 0,
      runKernelProbe: async () => probeValue,
      sampleHostLoad: async () => 1,
      runOuterProbeImpl: async () => ({ ok: true, probe: { primaryMs: 1 } }),
    });
    assert.equal(created.ok, true, JSON.stringify(created.errors));
    return created.callbacks.runProbes;
  };
  const good = await makeProbe({ primaryUs: 100, ratioValues: [1.0, 1.02], pass: true, fallback: false });
  assert.equal(await good('preWindow', { windowId: 'w' }), 100);

  const badCases = [
    ['cpu-loop fallback', { primaryUs: 1, ratioValues: [], pass: true, fallback: true, assetsAvailable: false }],
    ['assets unavailable', { primaryUs: 1, ratioValues: [1], pass: true, assetsAvailable: false }],
    ['missing ratioValues', { primaryUs: 100, pass: true }],
    ['empty ratioValues', { primaryUs: 100, ratioValues: [], pass: true }],
    ['pass=false', { primaryUs: 100, ratioValues: [1], pass: false, maxDeviationPct: 40 }],
    ['missing primaryUs', { ratioValues: [1], pass: true }],
    ['non-positive primaryUs', { primaryUs: 0, ratioValues: [1], pass: true }],
    ['missing probe object', null],
  ];
  for (const [label, probeValue] of badCases) {
    const runProbes = await makeProbe(probeValue);
    await assert.rejects(() => runProbes('preWindow', { windowId: 'w' }), `${label} 必须抛错 fail-closed`);
  }
});

test('m421 lock callbacks: host load and outer CPU probe reject invalid values; disable switches omit runOuterProbe', async () => {
  const make = async (overrides) => {
    const created = await createM1FormalLockCallbacks({
      probeBaseline: 100,
      probeChrome: async () => 0,
      runKernelProbe: async () => ({ primaryUs: 100, ratioValues: [1], pass: true }),
      sampleHostLoad: async () => 12,
      runOuterProbeImpl: async () => ({ ok: true, probe: { primaryMs: 50 } }),
      ...overrides,
    });
    assert.equal(created.ok, true, JSON.stringify(created.errors));
    return created;
  };
  const badLoad = await make({ sampleHostLoad: async () => 150 });
  await assert.rejects(() => badLoad.callbacks.runHostLoad('postWindow', {}));
  const nonNumberLoad = await make({ sampleHostLoad: async () => 'load' });
  await assert.rejects(() => nonNumberLoad.callbacks.runHostLoad('postWindow', {}));

  const numberOuter = await make({ runOuterProbeImpl: async () => 77.5 });
  assert.equal(await numberOuter.callbacks.runOuterProbe('outerPost', {}), 77.5);
  const failedOuter = await make({ runOuterProbeImpl: async () => ({ ok: false, error: 'child crashed' }) });
  await assert.rejects(() => failedOuter.callbacks.runOuterProbe('outerPre', {}));
  const invalidOuter = await make({ runOuterProbeImpl: async () => ({ ok: true, probe: {} }) });
  await assert.rejects(() => invalidOuter.callbacks.runOuterProbe('outerPre', {}));

  const disabledByFlag = await make({ includeOuterProbe: false });
  assert.equal('runOuterProbe' in disabledByFlag.callbacks, false);
  assert.equal(disabledByFlag.sources.runOuterProbe, 'disabled');
  const disabledByNull = await make({ runOuterProbe: null });
  assert.equal('runOuterProbe' in disabledByNull.callbacks, false);
  assert.equal(disabledByNull.sources.runOuterProbe, 'disabled');
});

test('m421 lock callbacks: frozen probeBaseline resolution (explicit/json/reader/resolver) fails closed on invalid sources', async (t) => {
  const explicit = await resolveM1FrozenProbeBaseline({ probeBaseline: 100 });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.probeBaseline, 100);
  assert.equal(explicit.source, 'explicit');
  assertDeepFrozen(explicit);

  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '100', null, {}]) {
    const res = await resolveM1FrozenProbeBaseline({ probeBaseline: bad });
    assert.equal(res.ok, false, `probeBaseline=${String(bad)} 必须拒绝`);
    assert.equal(res.probeBaseline, null);
    assert.ok(res.errors.length > 0);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm421-baseline-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const baselinePath = path.join(root, 'throughput-baseline.json');
  const validDoc = { newBaseline: { aggregate18Us: 15733.5 } };

  const viaReader = await resolveM1FrozenProbeBaseline({ baselineReader: () => JSON.stringify(validDoc) });
  assert.equal(viaReader.ok, true);
  assert.equal(viaReader.probeBaseline, 15733.5);
  assert.equal(viaReader.source, 'reader');

  const viaReaderObject = await resolveM1FrozenProbeBaseline({ baselineReader: () => validDoc });
  assert.equal(viaReaderObject.ok, true);
  assert.equal(viaReaderObject.probeBaseline, 15733.5);

  const viaReaderRaw = await resolveM1FrozenProbeBaseline({ baselineReader: () => 99.5 });
  assert.equal(viaReaderRaw.ok, true);
  assert.equal(viaReaderRaw.probeBaseline, 99.5);

  fs.writeFileSync(baselinePath, JSON.stringify(validDoc), 'utf8');
  const viaFile = await resolveM1FrozenProbeBaseline({ baselineJsonPath: baselinePath });
  assert.equal(viaFile.ok, true, JSON.stringify(viaFile.errors));
  assert.equal(viaFile.probeBaseline, 15733.5);
  assert.equal(viaFile.source, 'baseline-json');
  assert.equal(viaFile.path, path.resolve(baselinePath));

  const viaInjectedReadFile = await resolveM1FrozenProbeBaseline({
    baselineJsonPath: 'C:/fake/throughput-baseline.json',
    readFile: async () => JSON.stringify(validDoc),
  });
  assert.equal(viaInjectedReadFile.ok, true);
  assert.equal(viaInjectedReadFile.probeBaseline, 15733.5);

  const viaResolveAsset = await resolveM1FrozenProbeBaseline({
    resolveAssetPath: async () => baselinePath,
  });
  assert.equal(viaResolveAsset.ok, true);
  assert.equal(viaResolveAsset.probeBaseline, 15733.5);

  const badCases = [
    ['missing newBaseline', { baselineJsonPath: baselinePath, readFile: async () => JSON.stringify({ tool: 'x' }) }],
    ['malformed json', { baselineJsonPath: baselinePath, readFile: async () => '{not json' }],
    ['read throws', { baselineJsonPath: baselinePath, readFile: async () => { throw new Error('ENOENT'); } }],
    ['reader throws', { baselineReader: async () => { throw new Error('reader boom'); } }],
    ['reader invalid', { baselineReader: async () => ({ newBaseline: { aggregate18Us: 0 } }) }],
    ['resolver throws', { resolveAssetPath: async () => { throw new Error('asset missing'); } }],
    ['resolver empty', { resolveAssetPath: async () => '' }],
    ['invalid path option', { baselineJsonPath: '' }],
  ];
  for (const [label, opts] of badCases) {
    const res = await resolveM1FrozenProbeBaseline(opts);
    assert.equal(res.ok, false, `${label} 必须 fail-closed`);
    assert.equal(res.probeBaseline, null, label);
    assert.ok(res.errors.length > 0, label);
  }

  const viaCallbacks = await createM1FormalLockCallbacks({
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runHostLoad: async () => 10,
    probeBaseline: 15733.5,
  });
  assert.equal(viaCallbacks.ok, true);
  assert.equal(viaCallbacks.callbacks.probeBaseline, 15733.5);
});

test('m421 lock callbacks: rejects forbidden/unknown options, invalid callback types and missing baseline', async () => {
  for (const key of ['thresholds', 'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'loadMaxPct', 'teamDir', 'windowValid']) {
    const res = await createM1FormalLockCallbacks({ probeBaseline: 100, [key]: 1 });
    assert.equal(res.ok, false, key);
    assert.equal(res.callbacks, null, key);
    assert.ok(res.errors.some((e) => e.path === key), `${key}: ${JSON.stringify(res.errors)}`);
  }
  const unknown = await createM1FormalLockCallbacks({ probeBaseline: 100, unexpected: true });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'unexpected-option'));

  const badCases = [
    ['probeChrome non-function', { probeChrome: 42 }],
    ['runProbes non-function', { runProbes: 'probe' }],
    ['runHostLoad non-function', { runHostLoad: 12 }],
    ['runOuterProbe bad', { runOuterProbe: 'outer' }],
    ['includeOuterProbe non-bool', { includeOuterProbe: 'yes' }],
    ['hostLoadWindowMs non-positive', { hostLoadWindowMs: 0 }],
    ['rootPid non-int', { rootPid: 1.5 }],
    ['probeMethod unknown', { probeMethod: 'nope' }],
  ];
  for (const [label, opts] of badCases) {
    const res = await createM1FormalLockCallbacks({ probeBaseline: 100, ...opts });
    assert.equal(res.ok, false, label);
    assert.equal(res.callbacks, null, label);
    assert.ok(res.errors.length > 0, label);
  }

  const missingBaseline = await createM1FormalLockCallbacks({
    probeChrome: async () => 0,
    resolveAssetPath: async () => { throw new Error('baseline asset missing'); },
  });
  assert.equal(missingBaseline.ok, false);
  assert.equal(missingBaseline.callbacks, null);
  assert.ok(missingBaseline.errors.some((e) => e.code === 'baseline-asset-unavailable'));

  const nonPlain = await createM1FormalLockCallbacks(null);
  assert.equal(nonPlain.ok, false);
  assert.ok(nonPlain.errors.some((e) => e.code === 'invalid-option'));
});
