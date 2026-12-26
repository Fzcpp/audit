// M427 tests: M2 real lock callback assembly (reusing wrapper tooling; fake
// implementations injected; no browser/lock/real probe invocation, temp dirs
// only).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_HOST_LOAD_WINDOW_MS,
  M2_FORMAL_LOCK_CALLBACKS,
  M2_FORMAL_LOCK_CALLBACKS_KIND,
  M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION,
  M2_FORMAL_LOCK_CALLBACKS_TOOL,
  M2_FORMAL_PROBE_BASELINE_FIELD,
  createM2FormalLockCallbacks,
  resolveM2FrozenProbeBaseline,
} from '../../tools/m2/formal-window-lock-callbacks.mjs';
import { KERNEL_PROBE_V2_METHOD } from '../../tools/bench-baseline/probe-sampling.mjs';
import {
  assertDeepFrozen,
  makeTempDir,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const CALLBACKS_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-lock-callbacks.mjs');

function makeLowLevelFakes(overrides = {}) {
  const calls = {
    rows: 0,
    count: 0,
    tree: [],
    kernel: [],
    hostLoad: [],
    outer: [],
  };
  const fakes = {
    getChromeProcessRows: () => {
      calls.rows += 1;
      return [
        { pid: 10, ppid: 1 },
        { pid: 11, ppid: 10 },
        { pid: 50, ppid: 1 },
      ];
    },
    computeChromeTreeCounts: (rows, rootPid) => {
      calls.tree.push({ rows: rows.length, rootPid });
      return { totalChromeCount: rows.length, ownChromeCount: 2, foreignChromeCount: rows.length - 2 };
    },
    getChromeProcessCount: () => {
      calls.count += 1;
      return 0;
    },
    runKernelProbe: async (options) => {
      calls.kernel.push(options);
      return { pass: true, ratioValues: [1.01], primaryUs: 101 };
    },
    sampleHostLoad: async (windowMs) => {
      calls.hostLoad.push(windowMs);
      return 12;
    },
    runOuterProbeImpl: async (options) => {
      calls.outer.push(options);
      return { ok: true, probe: { primaryMs: 500 } };
    },
    probeBaseline: 100,
    rootPid: 4321,
    ...overrides,
  };
  return { fakes, calls };
}

test('m427 lock callbacks: reuses wrapper tooling, never imports/spawns wrapper or a browser, LF-only', () => {
  const source = fs.readFileSync(CALLBACKS_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-lock-callbacks.mjs 必须为纯 LF');
  assert.ok(source.includes("from '../bench-baseline/probe-sampling.mjs'"), '必须复用 probe-sampling 方法常量');
  assert.ok(source.includes("from '../bench-baseline/lock-lib.mjs'"), '必须复用 lock-lib 进程树计数');
  assert.ok(source.includes("from '../bench-baseline/os-tools.mjs'"), '必须复用 os-tools 进程探针');
  assert.ok(source.includes("import('../bench-baseline/probe.mjs')"), 'kernel_step 探针应懒加载既有 probe.mjs');
  assert.ok(source.includes("import('../harness/clean-window.mjs')"), 'host load 应复用 clean-window.sampleHostLoadPctDefault');
  assert.ok(source.includes('resolveKernelProbeAssetPaths'), '冻结基线路径应复用 probe.mjs 资产解析');
  assert.equal(/from\s+['"][^'"]*wrapper\.mjs['"]/.test(source), false, '不得导入 wrapper.mjs（避免嵌套 chrome.lock）');
  assert.equal(/\brunWrapper\b/.test(source), false);
  assert.equal(/\bchild_process\b/.test(source), false, '不得直接 spawn 子进程/浏览器');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false);
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '不得写/删文件');
  assert.equal(/\bopenSync\b/.test(source), false, '不得创建锁文件');

  assert.equal(M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION, 'audit-m2-formal-lock-callbacks/1');
  assert.equal(M2_FORMAL_LOCK_CALLBACKS_KIND, 'audit-m2-formal-lock-callbacks');
  assert.equal(M2_FORMAL_LOCK_CALLBACKS_TOOL, 'audit-m2-formal-lock-callbacks');
  assert.equal(M2_FORMAL_PROBE_BASELINE_FIELD, 'newBaseline.aggregate18Us');
  assert.equal(M2_FORMAL_HOST_LOAD_WINDOW_MS, 200);
  assert.equal(M2_FORMAL_LOCK_CALLBACKS.probeMethod, KERNEL_PROBE_V2_METHOD.methodId);
  assert.ok(Object.isFrozen(M2_FORMAL_LOCK_CALLBACKS));
  assert.ok(Object.isFrozen(M2_FORMAL_LOCK_CALLBACKS.allowedOptionKeys));
  assert.ok(M2_FORMAL_LOCK_CALLBACKS.forbiddenOptionKeys.includes('thresholds'));
  assert.ok(M2_FORMAL_LOCK_CALLBACKS.forbiddenOptionKeys.includes('teamDir'));
});

test('m427 lock callbacks: injected fakes are returned frozen and never invoked during assembly', async () => {
  let calls = 0;
  const fakes = {
    probeChrome: async () => { calls += 1; return 0; },
    runProbes: async () => { calls += 1; return 100; },
    runHostLoad: async () => { calls += 1; return 12; },
    runOuterProbe: async () => { calls += 1; return 1000; },
    probeBaseline: 100,
  };
  const created = await createM2FormalLockCallbacks(fakes);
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

test('m427 lock callbacks: default wrapper-tooling implementations use injected low-level fns (probeChrome/probes/hostLoad/outerProbe)', async () => {
  const { fakes, calls } = makeLowLevelFakes();
  const created = await createM2FormalLockCallbacks(fakes);
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assertDeepFrozen(created);
  assert.equal(calls.rows + calls.count + calls.tree.length + calls.kernel.length + calls.hostLoad.length + calls.outer.length, 0, '构造回调时不得调用低层实现');
  assert.deepEqual(created.sources, {
    probeChrome: 'wrapper-tooling',
    runProbes: 'wrapper-tooling',
    runHostLoad: 'wrapper-tooling',
    runOuterProbe: 'wrapper-tooling',
    probeBaseline: 'explicit',
  });

  const probe = await created.callbacks.probeChrome({ phase: 'drain', rootPid: 999 });
  assert.deepEqual(probe, { totalChrome: 3, ownChrome: 2, foreignChrome: 1 });
  assert.deepEqual(calls.tree, [{ rows: 3, rootPid: 999 }], 'ctx.rootPid 优先于装配级 rootPid');

  await created.callbacks.probeChrome({ phase: 'drain' });
  assert.equal(calls.tree[1].rootPid, 4321, '缺 ctx.rootPid 时退回装配级 rootPid');

  const value = await created.callbacks.runProbes('preWindow', { windowId: 'win-m427' });
  assert.equal(value, 101);
  assert.equal(calls.kernel.length, 1);
  assert.equal(calls.kernel[0].label, 'm2-formal-preWindow-win-m427');
  assert.equal(calls.kernel[0].thresholdPct, KERNEL_PROBE_V2_METHOD.thresholdPct);
  assert.equal(calls.kernel[0].method, KERNEL_PROBE_V2_METHOD.methodId);
  assert.equal(calls.kernel[0].typoraRoot, undefined);

  assert.equal(await created.callbacks.runHostLoad('postWindow'), 12);
  assert.deepEqual(calls.hostLoad, [200], '默认 host load 采样窗复用 M421 同口径 200ms');

  assert.equal(await created.callbacks.runOuterProbe('outerPre'), 500);
  assert.equal(calls.outer[0].label, 'm2-formal-outerPre-cpu');
  assert.equal(calls.outer[0].method, KERNEL_PROBE_V2_METHOD.methodId);

  // primaryUs absent -> current.aggregate18Us fallback; outer number result accepted.
  const { fakes: f2 } = makeLowLevelFakes({
    runKernelProbe: async () => ({ pass: true, ratioValues: [0.99], current: { aggregate18Us: 123 } }),
    runOuterProbeImpl: async () => 777,
  });
  const created2 = await createM2FormalLockCallbacks(f2);
  assert.equal(created2.ok, true, JSON.stringify(created2.errors));
  assert.equal(await created2.callbacks.runProbes('preLock', { windowId: 'w' }), 123);
  assert.equal(await created2.callbacks.runOuterProbe('outerPost'), 777);
});

test('m427 lock callbacks: probeChrome fails closed when process rows are unavailable; count fallback reports foreign chrome', async () => {
  const cases = [
    ['rows null + count -1', { getChromeProcessRows: () => null, getChromeProcessCount: () => -1 }, -1],
    ['rows null + count 5', { getChromeProcessRows: () => null, getChromeProcessCount: () => 5 }, { totalChrome: 5, ownChrome: 0, foreignChrome: 5 }],
    ['rows null + count 0', { getChromeProcessRows: () => null, getChromeProcessCount: () => 0 }, { totalChrome: 0, ownChrome: 0, foreignChrome: 0 }],
    ['rows null + count throws', { getChromeProcessRows: () => null, getChromeProcessCount: () => { throw new Error('count fail'); } }, -1],
    ['rows throw + count 7', { getChromeProcessRows: () => { throw new Error('rows fail'); }, getChromeProcessCount: () => 7 }, { totalChrome: 7, ownChrome: 0, foreignChrome: 7 }],
    ['rows array + no rootPid', { getChromeProcessRows: () => [{ pid: 1, ppid: 0 }, { pid: 2, ppid: 0 }], rootPid: undefined }, { totalChrome: 2, ownChrome: 0, foreignChrome: 2 }],
    ['rows array + compute throws', { computeChromeTreeCounts: () => { throw new Error('tree fail'); } }, -1],
  ];
  for (const [label, overrides, expected] of cases) {
    const { fakes } = makeLowLevelFakes({ ...overrides, probeBaseline: 100 });
    const created = await createM2FormalLockCallbacks(fakes);
    assert.equal(created.ok, true, `${label}: ${JSON.stringify(created.errors)}`);
    const result = await created.callbacks.probeChrome({ phase: 'health' });
    assert.deepEqual(result, expected, label);
  }
});

test('m427 lock callbacks: kernel probe fallback/missing ratioValues/pass=false/non-positive values are rejected', async () => {
  const badProbes = [
    ['null probe', null],
    ['fallback true', { fallback: true, fallbackReason: 'assets-missing', pass: true, ratioValues: [1] }],
    ['assets unavailable', { assetsAvailable: false, pass: true, ratioValues: [1] }],
    ['ratioValues missing', { pass: true }],
    ['ratioValues empty', { pass: true, ratioValues: [] }],
    ['pass false', { pass: false, ratioValues: [1.3], primaryUs: 100, maxDeviationPct: 30 }],
    ['non-positive primaryUs', { pass: true, ratioValues: [1], primaryUs: 0 }],
    ['NaN primaryUs', { pass: true, ratioValues: [1], primaryUs: Number.NaN }],
    ['string primaryUs', { pass: true, ratioValues: [1], primaryUs: '100' }],
  ];
  for (const [label, probe] of badProbes) {
    const { fakes } = makeLowLevelFakes({
      runKernelProbe: async () => probe,
      probeBaseline: 100,
    });
    const created = await createM2FormalLockCallbacks(fakes);
    assert.equal(created.ok, true, label);
    await assert.rejects(() => created.callbacks.runProbes('preLock', { windowId: 'w' }), /kernel probe/, label);
  }
});

test('m427 lock callbacks: host load and outer CPU probe reject invalid values; disable switches omit runOuterProbe', async () => {
  for (const badLoad of [-1, 101, Number.NaN, '12']) {
    const { fakes } = makeLowLevelFakes({ sampleHostLoad: async () => badLoad, probeBaseline: 100 });
    const created = await createM2FormalLockCallbacks(fakes);
    await assert.rejects(() => created.callbacks.runHostLoad('postWindow'), /host load/);
  }
  for (const badOuter of [{ ok: false, error: 'spawn failed' }, { ok: true, probe: { primaryMs: 0 } }, { primaryMs: 'x' }, 0, -5, null]) {
    const { fakes } = makeLowLevelFakes({ runOuterProbeImpl: async () => badOuter, probeBaseline: 100 });
    const created = await createM2FormalLockCallbacks(fakes);
    await assert.rejects(() => created.callbacks.runOuterProbe('outerPre'), /outer CPU probe|outer CPU/);
  }

  const { fakes, calls } = makeLowLevelFakes({ includeOuterProbe: false });
  const created = await createM2FormalLockCallbacks(fakes);
  assert.equal(created.ok, true, JSON.stringify(created.errors));
  assert.equal('runOuterProbe' in created.callbacks, false, 'includeOuterProbe=false 必须省略 runOuterProbe（不伪造 outer 探针）');
  assert.equal(created.sources.runOuterProbe, 'disabled');
  assert.equal(calls.outer.length, 0);

  const nullOuter = await createM2FormalLockCallbacks({ ...fakes, includeOuterProbe: true, runOuterProbe: null });
  assert.equal(nullOuter.ok, true, JSON.stringify(nullOuter.errors));
  assert.equal('runOuterProbe' in nullOuter.callbacks, false, 'runOuterProbe:null 必须显式禁用');
  assert.equal(nullOuter.sources.runOuterProbe, 'disabled');

  const { fakes: f3, calls: c3 } = makeLowLevelFakes({ hostLoadWindowMs: 350 });
  const created3 = await createM2FormalLockCallbacks(f3);
  assert.equal(created3.ok, true, JSON.stringify(created3.errors));
  await created3.callbacks.runHostLoad('postWindow');
  assert.deepEqual(c3.hostLoad, [350]);
});

test('m427 lock callbacks: frozen probeBaseline resolution (explicit/json/reader/resolver) fails closed on invalid sources', async (t) => {
  const explicit = await resolveM2FrozenProbeBaseline({ probeBaseline: 100 });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.probeBaseline, 100);
  assert.equal(explicit.source, 'explicit');
  assertDeepFrozen(explicit);

  for (const bad of [0, -1, Number.NaN, Infinity, '100', true, {}]) {
    const res = await resolveM2FrozenProbeBaseline({ probeBaseline: bad });
    assert.equal(res.ok, false, String(bad));
    assert.equal(res.probeBaseline, null);
    assert.ok(res.errors.some((e) => e.code === 'invalid-probe-baseline'));
  }

  const readerNumber = await resolveM2FrozenProbeBaseline({ baselineReader: async () => 100 });
  assert.equal(readerNumber.ok, true);
  assert.equal(readerNumber.probeBaseline, 100);
  assert.equal(readerNumber.source, 'reader');

  const readerJsonString = await resolveM2FrozenProbeBaseline({ baselineReader: async () => '{"newBaseline":{"aggregate18Us":120}}' });
  assert.equal(readerJsonString.ok, true);
  assert.equal(readerJsonString.probeBaseline, 120);

  const readerObject = await resolveM2FrozenProbeBaseline({ baselineReader: async () => ({ newBaseline: { aggregate18Us: 130 } }) });
  assert.equal(readerObject.ok, true);
  assert.equal(readerObject.probeBaseline, 130);
  const readerDirect = await resolveM2FrozenProbeBaseline({ baselineReader: async () => ({ probeBaseline: 140 }) });
  assert.equal(readerDirect.ok, true);
  assert.equal(readerDirect.probeBaseline, 140);

  const readerThrows = await resolveM2FrozenProbeBaseline({ baselineReader: async () => { throw new Error('boom'); } });
  assert.equal(readerThrows.ok, false);
  assert.ok(readerThrows.errors.some((e) => e.code === 'baseline-read-failed'));
  const readerBadValue = await resolveM2FrozenProbeBaseline({ baselineReader: async () => 'not-json' });
  assert.equal(readerBadValue.ok, false);
  assert.ok(readerBadValue.errors.some((e) => e.code === 'invalid-probe-baseline'));
  const readerNotFn = await resolveM2FrozenProbeBaseline({ baselineReader: 42 });
  assert.equal(readerNotFn.ok, false);
  assert.ok(readerNotFn.errors.some((e) => e.code === 'invalid-option'));

  const dir = makeTempDir(t, 'm427-baseline-');
  const validPath = path.join(dir, 'baseline.json');
  fs.writeFileSync(validPath, JSON.stringify({ newBaseline: { aggregate18Us: 111 } }), 'utf8');
  const fromFile = await resolveM2FrozenProbeBaseline({ baselineJsonPath: validPath });
  assert.equal(fromFile.ok, true);
  assert.equal(fromFile.probeBaseline, 111);
  assert.equal(fromFile.source, 'baseline-json');
  assert.equal(fromFile.path, validPath);

  let readArgs = null;
  const withReader = await resolveM2FrozenProbeBaseline({
    baselineJsonPath: validPath,
    readFile: async (target, enc) => {
      readArgs = { target, enc };
      return fs.readFileSync(target, enc);
    },
  });
  assert.equal(withReader.ok, true);
  assert.equal(readArgs.enc, 'utf8');

  const badJsonPath = path.join(dir, 'bad.json');
  fs.writeFileSync(badJsonPath, '{not json', 'utf8');
  const badJson = await resolveM2FrozenProbeBaseline({ baselineJsonPath: badJsonPath });
  assert.equal(badJson.ok, false);
  assert.ok(badJson.errors.some((e) => e.code === 'baseline-parse-failed'));

  const missingFieldPath = path.join(dir, 'missing-field.json');
  fs.writeFileSync(missingFieldPath, JSON.stringify({ newBaseline: { aggregate18Us: 0 } }), 'utf8');
  const missingField = await resolveM2FrozenProbeBaseline({ baselineJsonPath: missingFieldPath });
  assert.equal(missingField.ok, false);
  assert.ok(missingField.errors.some((e) => e.code === 'invalid-probe-baseline'));

  const missingFile = await resolveM2FrozenProbeBaseline({ baselineJsonPath: path.join(dir, 'nope.json') });
  assert.equal(missingFile.ok, false);
  assert.ok(missingFile.errors.some((e) => e.code === 'baseline-read-failed'));

  const resolvedViaAsset = await resolveM2FrozenProbeBaseline({ resolveAssetPath: async () => validPath });
  assert.equal(resolvedViaAsset.ok, true);
  assert.equal(resolvedViaAsset.probeBaseline, 111);
  const assetThrows = await resolveM2FrozenProbeBaseline({ resolveAssetPath: async () => { throw new Error('no typora assets'); } });
  assert.equal(assetThrows.ok, false);
  assert.ok(assetThrows.errors.some((e) => e.code === 'baseline-asset-unavailable'));
  const assetEmpty = await resolveM2FrozenProbeBaseline({ resolveAssetPath: async () => '' });
  assert.equal(assetEmpty.ok, false);
  assert.ok(assetEmpty.errors.some((e) => e.code === 'baseline-asset-unavailable'));

  // createM2FormalLockCallbacks fails closed when no baseline is resolvable.
  const noBaseline = await createM2FormalLockCallbacks({
    probeBaseline: undefined,
    resolveAssetPath: async () => { throw new Error('no typora assets'); },
  });
  assert.equal(noBaseline.ok, false);
  assert.equal(noBaseline.callbacks, null);
  assert.ok(noBaseline.errors.some((e) => e.code === 'baseline-asset-unavailable'));

  const stringBaseline = await createM2FormalLockCallbacks({ probeBaseline: '100' });
  assert.equal(stringBaseline.ok, false);
  assert.ok(stringBaseline.errors.some((e) => e.code === 'invalid-probe-baseline'));
});

test('m427 lock callbacks: rejects forbidden/unknown options, invalid callback types and bad knobs', async () => {
  for (const key of ['thresholds', 'windowPolicy', 'preLockProbeMaxDeviation', 'loadMaxPct', 'probeAggregate', 'windowValid', 'outerMeta', 'teamDir', 'lockPath']) {
    const res = await createM2FormalLockCallbacks({ probeBaseline: 100, [key]: {} });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'threshold-override-rejected'), key);
  }
  const unknown = await createM2FormalLockCallbacks({ probeBaseline: 100, surprise: 1 });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.path === 'surprise' && e.code === 'unexpected-option'));

  const invalidTypes = [
    ['probeChrome', 42],
    ['runProbes', 'x'],
    ['runHostLoad', {}],
    ['runOuterProbe', 'x'],
    ['baselineReader', 5],
    ['readFile', 'no'],
    ['resolveAssetPath', 1],
    ['getChromeProcessRows', 2],
    ['runKernelProbe', 3],
    ['sampleHostLoad', 4],
    ['runOuterProbeImpl', 5],
  ];
  for (const [key, value] of invalidTypes) {
    const res = await createM2FormalLockCallbacks({ probeBaseline: 100, [key]: value });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'invalid-option'), `${key}: ${JSON.stringify(res.errors)}`);
  }

  for (const [key, value] of [
    ['probeMethod', 'not-a-method'],
    ['probeMethod', 42],
    ['hostLoadWindowMs', 0],
    ['hostLoadWindowMs', -5],
    ['rootPid', 0],
    ['rootPid', 1.5],
    ['includeOuterProbe', 'yes'],
  ]) {
    const res = await createM2FormalLockCallbacks({ probeBaseline: 100, [key]: value });
    assert.equal(res.ok, false, `${key}=${String(value)}`);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'invalid-option'), `${key}: ${JSON.stringify(res.errors)}`);
  }

  for (const badOptions of [null, [], 42, 'x']) {
    const res = await createM2FormalLockCallbacks(badOptions);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.path === 'options' && e.code === 'invalid-option'));
  }
});
