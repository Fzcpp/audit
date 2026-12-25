import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CPU_PROBE_V2_METHOD,
  PROBE_METHOD_SEGMENTED_V2,
  PROBE_METHOD_LEGACY,
} from '../../tools/bench-baseline/probe-sampling.mjs';
import {
  runCpuLoopProbe,
  runCpuLoopProbeInFreshProcess,
  parseCpuLoopProbeChildOutput,
} from '../../tools/bench-baseline/probe.mjs';
import {
  PROTOCOL_POLICY,
  OUTER_CPU_PROBE_FAILURE_EXIT_CODE,
  OUTER_CPU_PROBE_ISOLATION,
  runOuterCpuProbe,
  computeOuterPostDriftRatio,
  composePostDriftRatio,
  recordOuterCpuProbeFailure,
  applyOuterWindowVerdict,
} from '../../tools/bench-baseline/wrapper.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.resolve(TEST_DIR, '..', '..', 'tools', 'bench-baseline');
const WRAPPER_PATH = path.join(TOOLS_DIR, 'wrapper.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

// 旧同进程路径的 idle 掉档只作诊断：Node 20 / V8 11.3 不触发 MemoryReducer 降档（CI 实测 ratio≈1.006），不得据此判失败
function classifyLegacyIdleDrop(legacyRatio) {
  const ratio = typeof legacyRatio === 'number' && Number.isFinite(legacyRatio) ? legacyRatio : null;
  const observed = ratio !== null && ratio > 1.5;
  return {
    observed,
    ratio,
    note: observed
      ? '旧同进程路径在 idle 后观测到 V8 MemoryReducer 掉档（仅诊断，不参与硬门）'
      : '未观测到旧同进程 idle 掉档（Node 20 / V8 11.3 不触发 MemoryReducer 降档）；仅作诊断，不构成失败',
  };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function writeChildScript(dir, name, content) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, content, 'utf8');
  return scriptPath;
}

function makeProbeOutputPayload(overrides = {}) {
  return {
    mode: 'node-cpu-workload-fixed-segmented-median-v2',
    method: PROBE_METHOD_SEGMENTED_V2,
    label: 'm231-fixture',
    ts: '2026-12-25T00:00:00.000Z',
    primaryMs: 1.9,
    primaryUs: 1900,
    maxDeviationPct: 2.5,
    hostLoadPctDuringProbe: 5.5,
    thresholdPct: 25,
    aluIterationsPerPass: CPU_PROBE_V2_METHOD.aluIterationsPerPass,
    scanPassesPerPass: CPU_PROBE_V2_METHOD.scanPassesPerPass,
    workArrayLength: CPU_PROBE_V2_METHOD.workArrayLength,
    segmentCount: CPU_PROBE_V2_METHOD.segmentCount,
    passesPerSegment: CPU_PROBE_V2_METHOD.passesPerSegment,
    timesMs: [1.9, 1.9, 1.9, 1.9, 1.9, 1.9, 1.9, 1.9, 1.9],
    pass: true,
    ...overrides,
  };
}

function makeKernelProbe() {
  return {
    mode: 'kernel_step-38frame-41fca03-segmented-median-v2',
    method: PROBE_METHOD_SEGMENTED_V2,
    label: 'm231-kernel-fixture',
    pass: true,
    maxDeviationPct: 3.1,
    ratios: {
      timer9MedUs: 1.01,
      elixir3MedUs: 1.0,
      idle16TotalUs: 1.0,
      deckUs: 1.0,
      battleUs: 1.0,
      aggregate18Us: 1.01,
    },
    ratioValues: [1.01, 1.0, 1.0, 1.0, 1.0, 1.01],
    primaryUs: 15733.5,
  };
}

function makeWindowMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockHeldThroughoutOuterRun: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    maxLoadPctObserved: 12.5,
    allLoadsOk: true,
    inLockPostDriftRatio: 1.04,
    outerPostDriftRatio: 1.0,
    postDriftRatio: 1.04,
    probesPass: true,
    probes: {
      preLockAttempts: [],
      preLock: makeKernelProbe(),
      preWindow: makeKernelProbe(),
      postWindow: makeKernelProbe(),
      outerPreCpu: { ...makeProbeOutputPayload() },
      outerPostCpu: { ...makeProbeOutputPayload({ primaryMs: 1.93 }) },
      policy: PROTOCOL_POLICY,
    },
    fatalError: null,
    ...overrides,
  };
}

test('M231 fresh 子进程 outer CPU 探针：冻结参数与 JSON 字段结构不变，每次调用都是全新 Node 进程', () => {
  const first = runOuterCpuProbe({ label: 'm231-child-first', method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(first.ok, true, `child probe failed: ${first.error}`);
  assert.equal(first.error, null);
  assert.ok(Number.isInteger(first.childPid) && first.childPid > 0, 'wrapper 必须记录子进程 pid');
  assert.notEqual(first.childPid, process.pid, 'outer CPU 探针必须在全新 Node 子进程中执行，pid 不得等于长驻 wrapper 进程');
  const p = first.probe;
  assert.equal(p.mode, 'node-cpu-workload-fixed-segmented-median-v2');
  assert.equal(p.method, PROBE_METHOD_SEGMENTED_V2);
  assert.equal(p.label, 'm231-child-first');
  assert.ok(Number.isFinite(p.primaryMs) && p.primaryMs > 0);
  assert.ok(Number.isFinite(p.primaryUs) && p.primaryUs > 0);
  assert.ok(Number.isFinite(p.maxDeviationPct) && p.maxDeviationPct >= 0);
  assert.ok(p.hostLoadPctDuringProbe === null || Number.isFinite(p.hostLoadPctDuringProbe));
  assert.equal(p.aluIterationsPerPass, 1000000);
  assert.equal(p.scanPassesPerPass, 4);
  assert.equal(p.workArrayLength, 8192);
  assert.equal(p.segmentCount, 9);
  assert.equal(p.passesPerSegment, 5);
  assert.equal(p.iterations, 1000000 * 4 * 5);
  assert.equal(p.thresholdPct, 25);
  assert.equal(p.warmupMinRounds, 4);
  assert.equal(p.warmupMaxRounds, 12);
  assert.equal(p.warmupCvWindow, 3);
  assert.equal(p.warmupCvMaxPct, 3);
  assert.ok(p.warmupRounds >= 4 && p.warmupRounds <= 12);
  assert.equal(p.timesMs.length, 9);
  assert.equal(p.segmentMediansMs.length, 9);
  assert.equal(p.segmentPassTimesMs.length, 9);
  for (const seg of p.segmentPassTimesMs) assert.equal(seg.length, 5);
  assert.equal(p.pass, true);

  const second = runOuterCpuProbe({ label: 'm231-child-second', method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(second.ok, true, `child probe failed: ${second.error}`);
  assert.notEqual(second.childPid, first.childPid, '每次 outer CPU 探针都应启动新的子进程（不做复用）');
  assert.notEqual(second.childPid, process.pid);
  assert.equal(second.probe.label, 'm231-child-second');
});

test('M231 idle-GC 伪漂移回归（跨 Node 版本稳健）：fresh 子进程 outer 探针 pre/post 比值在 [0.75,1.25] 且 PID/短生命周期证据可区分；旧同进程掉档仅作诊断', async (t) => {
  // 旧同进程路径仅用于诊断 V8 MemoryReducer 空闲降档是否发生，不作为跨 Node 版本硬断言
  const legacyPre = runCpuLoopProbe({ label: 'm231-legacy-inproc-pre', method: PROBE_METHOD_SEGMENTED_V2 });
  const childPre = runOuterCpuProbe({ label: 'm231-child-pre', method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(childPre.ok, true, `pre child probe failed: ${childPre.error}`);
  assert.equal(childPre.isolation, OUTER_CPU_PROBE_ISOLATION);
  assert.equal(OUTER_CPU_PROBE_ISOLATION, 'fresh-node-child-process');
  assert.ok(Number.isInteger(childPre.childPid) && childPre.childPid > 0, 'pre outer 探针必须记录 fresh 子进程 pid');
  assert.notEqual(childPre.childPid, process.pid, 'pre outer 探针 pid 不得等于长驻测试/wrapper 进程 pid');
  assert.equal(isPidAlive(childPre.childPid), false, 'pre outer 探针子进程必须是短生命周期：spawnSync 返回时已退出');

  // V8 MemoryReducer 空闲 reduce GC 起始延迟 8000ms；>=10s 仅用于诊断旧同进程路径是否掉档
  await sleep(10500);

  const legacyPost = runCpuLoopProbe({ label: 'm231-legacy-inproc-post', method: PROBE_METHOD_SEGMENTED_V2 });
  const childPost = runOuterCpuProbe({ label: 'm231-child-post', method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(childPost.ok, true, `post child probe failed: ${childPost.error}`);
  assert.equal(childPost.isolation, OUTER_CPU_PROBE_ISOLATION);
  assert.ok(Number.isInteger(childPost.childPid) && childPost.childPid > 0, 'post outer 探针必须记录 fresh 子进程 pid');
  assert.notEqual(childPost.childPid, process.pid, 'post outer 探针 pid 不得等于长驻测试/wrapper 进程 pid');
  assert.equal(isPidAlive(childPost.childPid), false, 'post outer 探针子进程必须是短生命周期：spawnSync 返回时已退出');
  assert.notEqual(childPre.childPid, childPost.childPid, 'pre/post 必须是两个不同的 fresh 子进程（不复用）');

  const legacyRatio = +(legacyPost.primaryMs / legacyPre.primaryMs).toFixed(4);
  const childRatio = +(childPost.probe.primaryMs / childPre.probe.primaryMs).toFixed(4);

  // 旧同进程 idle 掉档仅作诊断：Node 20 / V8 11.3 不触发 MemoryReducer 降档（CI 实测 ratio≈1.006），观测不到不失败
  const legacyDiagnostic = classifyLegacyIdleDrop(legacyRatio);
  t.diagnostic(`M231 idle-GC diagnostic: ${JSON.stringify({
    legacyPreMs: legacyPre.primaryMs,
    legacyPostMs: legacyPost.primaryMs,
    legacyRatio,
    legacyDropObserved: legacyDiagnostic.observed,
    note: legacyDiagnostic.note,
  })}`);
  assert.equal(legacyDiagnostic.observed, legacyRatio > 1.5, '诊断字段必须如实反映是否观测到旧同进程掉档');
  assert.ok(Number.isFinite(legacyRatio) && legacyRatio > 0, `旧同进程 pre/post 比值必须为有限正数（实测 ${legacyRatio}）`);
  // 静态/模拟证明：Node 20 CI 实测 1.006 与 Node 22 M230 实测 2.9374 都只影响诊断字段，不触发失败
  assert.equal(classifyLegacyIdleDrop(1.006).observed, false, '模拟 Node 20 CI ratio=1.006 不得被判为掉档失败');
  assert.equal(classifyLegacyIdleDrop(2.9374).observed, true, '模拟 Node 22 M230 ratio=2.9374 应记录为已观测掉档');
  assert.match(classifyLegacyIdleDrop(1.006).note, /Node 20|V8 11\.3/);

  // 核心硬断言：fresh 子进程 pre/post 比值必须在协议 ±25% 内（与旧同进程是否掉档无关）
  assert.ok(
    childRatio >= PROTOCOL_POLICY.driftRatioMin && childRatio <= PROTOCOL_POLICY.driftRatioMax,
    `fresh 子进程 pre/post 比值必须在 [${PROTOCOL_POLICY.driftRatioMin},${PROTOCOL_POLICY.driftRatioMax}] 内（实测 pre=${childPre.probe.primaryMs}ms → post=${childPost.probe.primaryMs}ms，ratio=${childRatio}）`,
  );

  // 旧实现（同进程探测）先红证据：wrapper 外层 pre/post 必须都走 fresh 子进程探针，且不得在长驻进程内直接调用 runCpuLoopProbe
  const wrapperSrc = fs.readFileSync(WRAPPER_PATH, 'utf8');
  assert.ok((wrapperSrc.match(/runOuterCpuProbe\(\{/g) || []).length >= 2, 'wrapper 的 outerPreCpu 与 outerPostCpu 必须都走 fresh 子进程探针（旧同进程实现缺失即失败）');
  assert.ok(!wrapperSrc.includes('runCpuLoopProbe({'), 'wrapper 不得再在长驻进程内直接调用 runCpuLoopProbe（旧同进程实现会命中）');
  assert.ok(wrapperSrc.includes('outerCpuProbeTransport'), 'wrapper 必须记录 outer 探针子进程传输证据');
});

test('M231 子进程失败/异常输出诚实失败：不静默通过、不造数（exit!=0 / 非 JSON / 夹杂噪声 / 篡改冻结参数 / 超时）', (t) => {
  const dir = makeTempDir(t, 'audit-m231-child-failures-');
  const tag = PROBE_METHOD_SEGMENTED_V2;

  const exitScript = writeChildScript(dir, 'exit-nonzero.mjs', "process.stderr.write('boom-stderr\\n');\nprocess.exit(3);\n");
  const exitRes = runCpuLoopProbeInFreshProcess({ label: 'm231-exit', method: tag, childScriptPath: exitScript });
  assert.equal(exitRes.ok, false);
  assert.equal(exitRes.probe, null);
  assert.equal(exitRes.exitCode, 3);
  assert.equal(exitRes.timedOut, false);
  assert.ok(exitRes.error.includes('3'), `错误信息应包含退出码: ${exitRes.error}`);
  assert.ok(exitRes.stderrSnippet.includes('boom-stderr'));

  const exitOuter = runOuterCpuProbe({ label: 'm231-exit-outer', method: tag, childScriptPath: exitScript });
  assert.equal(exitOuter.ok, false);
  assert.equal(exitOuter.error, exitRes.error);
  assert.equal(exitOuter.probe.mode, 'node-cpu-probe-child-failed');
  assert.equal(exitOuter.probe.method, tag);
  assert.equal(exitOuter.probe.label, 'm231-exit-outer');
  assert.equal(exitOuter.probe.primaryMs, null, '子进程失败不得伪造 primaryMs');
  assert.equal(exitOuter.probe.primaryUs, null);
  assert.equal(exitOuter.probe.pass, false, '子进程失败不得把 pass 置 true');
  assert.equal(exitOuter.probe.childExitCode, 3);
  assert.ok(exitOuter.probe.error.includes('3'));

  const nonJsonScript = writeChildScript(dir, 'non-json.mjs', "process.stdout.write('not a json payload');\n");
  const nonJsonOuter = runOuterCpuProbe({ label: 'm231-non-json', method: tag, childScriptPath: nonJsonScript });
  assert.equal(nonJsonOuter.ok, false);
  assert.equal(nonJsonOuter.probe.primaryMs, null);
  assert.match(nonJsonOuter.error, /JSON|json/);

  const noisyScript = writeChildScript(dir, 'noisy.mjs', `console.log('noise before json');\nconsole.log(JSON.stringify(${JSON.stringify(makeProbeOutputPayload({ label: 'm231-noisy' }))}));\n`);
  const noisyRes = runCpuLoopProbeInFreshProcess({ label: 'm231-noisy', method: tag, childScriptPath: noisyScript });
  assert.equal(noisyRes.ok, false, 'stdout 混入日志噪声时不得静默截取 JSON');
  assert.equal(noisyRes.probe, null);

  const tamperedScript = writeChildScript(dir, 'tampered.mjs', `console.log(JSON.stringify(${JSON.stringify(makeProbeOutputPayload({ label: 'm231-tampered', aluIterationsPerPass: 999999 }))}));\n`);
  const tamperedOuter = runOuterCpuProbe({ label: 'm231-tampered', method: tag, childScriptPath: tamperedScript });
  assert.equal(tamperedOuter.ok, false, '子进程篡改冻结参数（aluIterationsPerPass）必须被拒绝');
  assert.equal(tamperedOuter.probe.primaryMs, null);
  assert.match(tamperedOuter.error, /aluIterationsPerPass/);

  const timeoutScript = writeChildScript(dir, 'timeout.mjs', "setTimeout(() => {}, 10000);\n");
  const timeoutRes = runCpuLoopProbeInFreshProcess({ label: 'm231-timeout', method: tag, childScriptPath: timeoutScript, timeoutMs: 200 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.probe, null);
  assert.equal(timeoutRes.timedOut, true);
  assert.match(timeoutRes.error, /timeout|ETIMEDOUT/i);

  assert.throws(() => parseCpuLoopProbeChildOutput(''), /empty/i);
  assert.throws(() => parseCpuLoopProbeChildOutput('not json'), /JSON/);
  assert.throws(() => parseCpuLoopProbeChildOutput('[]'), /object/i);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ primaryMs: 0 }))), /primaryMs/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ primaryMs: '1.9' }))), /primaryMs/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ maxDeviationPct: null }))), /maxDeviationPct/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ mode: 'made-up-mode' }))), /mode/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ thresholdPct: 30 }))), /thresholdPct/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ scanPassesPerPass: 8 }))), /scanPassesPerPass/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ workArrayLength: 4096 }))), /workArrayLength/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ segmentCount: 7 }))), /segmentCount/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ passesPerSegment: 3 }))), /passesPerSegment/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload()), { expectedMethod: PROBE_METHOD_LEGACY }), /method/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload()), { expectedLabel: 'other-label' }), /label/);

  // P2 加固：timesMs 元素必须为有限数字、pass 必须为布尔、v2 hostLoadPctDuringProbe 必须存在且为 number|null
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ timesMs: [1.9, '1.9'] }))), /timesMs/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ timesMs: [1.9, null] }))), /timesMs/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ timesMs: [1.9, true] }))), /timesMs/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ pass: 'true' }))), /pass/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ pass: 1 }))), /pass/);
  const missingPass = makeProbeOutputPayload();
  delete missingPass.pass;
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(missingPass)), /pass/);
  const missingHostLoad = makeProbeOutputPayload();
  delete missingHostLoad.hostLoadPctDuringProbe;
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(missingHostLoad)), /hostLoadPctDuringProbe/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ hostLoadPctDuringProbe: '5.5' }))), /hostLoadPctDuringProbe/);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ hostLoadPctDuringProbe: undefined }))), /hostLoadPctDuringProbe/);
  assert.equal(parseCpuLoopProbeChildOutput(JSON.stringify(makeProbeOutputPayload({ hostLoadPctDuringProbe: null }))).hostLoadPctDuringProbe, null);

  const legacyPayload = makeProbeOutputPayload({
    mode: 'node-cpu-fixed-loop',
    method: PROBE_METHOD_LEGACY,
    iterations: 12000000,
    timesMs: [75, 76, 74, 73, 72],
  });
  const parsedLegacy = parseCpuLoopProbeChildOutput(JSON.stringify(legacyPayload), { expectedMethod: PROBE_METHOD_LEGACY, expectedLabel: 'm231-fixture' });
  assert.equal(parsedLegacy.method, PROBE_METHOD_LEGACY);
  // legacy 探针真实输出不含 hostLoadPctDuringProbe（保持冻结 JSON 结构），允许缺省；存在时仍须为 number|null
  const legacyRealShape = makeProbeOutputPayload({
    mode: 'node-cpu-fixed-loop',
    method: PROBE_METHOD_LEGACY,
    iterations: 12000000,
    timesMs: [75, 76, 74, 73, 72],
  });
  for (const k of ['hostLoadPctDuringProbe', 'aluIterationsPerPass', 'scanPassesPerPass', 'workArrayLength', 'segmentCount', 'passesPerSegment']) delete legacyRealShape[k];
  const parsedLegacyReal = parseCpuLoopProbeChildOutput(JSON.stringify(legacyRealShape), { expectedMethod: PROBE_METHOD_LEGACY, expectedLabel: 'm231-fixture' });
  assert.equal(parsedLegacyReal.method, PROBE_METHOD_LEGACY);
  assert.equal('hostLoadPctDuringProbe' in parsedLegacyReal, false);
  assert.throws(() => parseCpuLoopProbeChildOutput(JSON.stringify({ ...legacyRealShape, hostLoadPctDuringProbe: 'bad' })), /hostLoadPctDuringProbe/);

  const legacyChild = runCpuLoopProbeInFreshProcess({ label: 'm231-legacy-child', method: PROBE_METHOD_LEGACY });
  assert.equal(legacyChild.ok, true, `legacy 子进程探针必须仍可用: ${legacyChild.error}`);
  assert.equal(legacyChild.probe.method, PROBE_METHOD_LEGACY);
  assert.equal(legacyChild.probe.mode, 'node-cpu-fixed-loop');
  assert.ok(Array.isArray(legacyChild.probe.timesMs) && legacyChild.probe.timesMs.length > 0);
  assert.equal(legacyChild.probe.pass, true);
});

test('M231 outer 探针失败按既有校验失败关闭：scriptExitCode=94 且比值不造数；干净窗判定逻辑保持原样', (t) => {
  assert.equal(OUTER_CPU_PROBE_FAILURE_EXIT_CODE, 94);
  const dir = makeTempDir(t, 'audit-m231-fail-closed-');
  const failingScript = writeChildScript(dir, 'fail.mjs', "process.stderr.write('child exploded\\n');\nprocess.exit(2);\n");
  const failed = runOuterCpuProbe({ label: 'm231-fail-closed', method: PROBE_METHOD_SEGMENTED_V2, childScriptPath: failingScript });
  assert.equal(failed.ok, false);
  assert.equal(failed.probe.primaryMs, null);

  const cleanVerdict = applyOuterWindowVerdict(makeWindowMeta(), { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(cleanVerdict.windowValid, true, JSON.stringify(cleanVerdict.failedChecks));

  // 比值 helper：只有 pre/post 都成功且 primaryMs 为有限正数才计算；失败对象（primaryMs=null）不得被除成 0
  const okPreProbe = { ok: true, probe: makeProbeOutputPayload({ primaryMs: 1.9, primaryUs: 1900 }) };
  const okPostProbe = { ok: true, probe: makeProbeOutputPayload({ primaryMs: 1.93, primaryUs: 1930 }) };
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: okPostProbe }), 1.0158);
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: failed }), null, 'post 子进程失败时 outerPostDriftRatio 必须为 null，不得把 null/pre 算成 0');
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: failed, outerPostProbe: okPostProbe }), null);
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: { ok: true, probe: makeProbeOutputPayload({ primaryMs: 0 }) } }), null);
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: { ok: true, probe: makeProbeOutputPayload({ primaryMs: null }) } }), null);
  assert.equal(computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: { ok: false, probe: makeProbeOutputPayload() } }), null, 'ok=false 即使 probe 带数字也不得计算比值');

  // pre 探针失败（未建锁即退出路径）：outerPostCpu/比值保持 null，失败样本不伪造 primaryMs
  const preFailMeta = makeWindowMeta({
    scriptExitCode: OUTER_CPU_PROBE_FAILURE_EXIT_CODE,
    inLockPostDriftRatio: null,
    outerPostDriftRatio: null,
    postDriftRatio: null,
  });
  preFailMeta.probes.outerPreCpu = failed.probe;
  preFailMeta.probes.outerPostCpu = null;
  recordOuterCpuProbeFailure(preFailMeta, { stage: 'outerPreCpu', result: failed });
  assert.equal(preFailMeta.scriptExitCode, OUTER_CPU_PROBE_FAILURE_EXIT_CODE);
  assert.equal(preFailMeta.outerCpuProbeFailure.stage, 'outerPreCpu');
  assert.equal(preFailMeta.outerCpuProbeFailure.error, failed.error);
  assert.ok(preFailMeta.fatalError.includes('child exploded') || preFailMeta.fatalError.includes('2'));
  assert.equal(preFailMeta.probes.outerPreCpu.primaryMs, null);
  assert.equal(preFailMeta.probes.outerPreCpu.pass, false);
  const preVerdict = applyOuterWindowVerdict(preFailMeta, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(preVerdict.windowValid, false);
  assert.ok(preVerdict.failedChecks.includes('scriptExitCodeZero'));

  // post 探针失败（runner 已以 0 退出）：按 wrapper 实际顺序走 computeOuterPostDriftRatio → recordOuterCpuProbeFailure → composePostDriftRatio
  const postFailMeta = makeWindowMeta({ inLockPostDriftRatio: null });
  postFailMeta.probes.outerPreCpu = okPreProbe.probe;
  postFailMeta.probes.outerPostCpu = failed.probe;
  postFailMeta.outerPostDriftRatio = computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: failed });
  recordOuterCpuProbeFailure(postFailMeta, { stage: 'outerPostCpu', result: failed });
  postFailMeta.postDriftRatio = composePostDriftRatio(postFailMeta.inLockPostDriftRatio, postFailMeta.outerPostDriftRatio);
  assert.equal(postFailMeta.outerPostDriftRatio, null, 'post 子进程失败时 outerPostDriftRatio 必须为 null（不得落盘 0）');
  assert.equal(postFailMeta.postDriftRatio, null, '锁内比值缺失时 postDriftRatio 也必须为 null（不得落盘 0）');
  assert.equal(postFailMeta.runnerScriptExitCode, 0, 'runner 原退出码必须保留以便审计');
  assert.equal(postFailMeta.scriptExitCode, OUTER_CPU_PROBE_FAILURE_EXIT_CODE);
  assert.equal(postFailMeta.outerCpuProbeFailure.stage, 'outerPostCpu');
  assert.ok(postFailMeta.fatalError.includes('outer post CPU 探针'));
  const postVerdict = applyOuterWindowVerdict(postFailMeta, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(postVerdict.windowValid, false, 'post outer CPU 探针失败必须使 windowValid=false，不得靠 postDriftRatio 回退静默通过');
  assert.ok(postVerdict.failedChecks.includes('scriptExitCodeZero'));
  assert.ok(postVerdict.failedChecks.includes('postDriftWithinThreshold'));

  // 锁内比值存在时：post 失败只回退到锁内比值（既有保守合成语义），绝不出现伪造的 0
  const postFailWithInLock = makeWindowMeta({ inLockPostDriftRatio: 1.04 });
  postFailWithInLock.probes.outerPreCpu = okPreProbe.probe;
  postFailWithInLock.probes.outerPostCpu = failed.probe;
  postFailWithInLock.outerPostDriftRatio = computeOuterPostDriftRatio({ outerPreProbe: okPreProbe, outerPostProbe: failed });
  recordOuterCpuProbeFailure(postFailWithInLock, { stage: 'outerPostCpu', result: failed });
  postFailWithInLock.postDriftRatio = composePostDriftRatio(postFailWithInLock.inLockPostDriftRatio, postFailWithInLock.outerPostDriftRatio);
  assert.equal(postFailWithInLock.outerPostDriftRatio, null);
  assert.equal(postFailWithInLock.postDriftRatio, 1.04, '锁内比值存在时 postDriftRatio 回退为锁内比值，不得被失败探针污染成 0');
  const postWithInLockVerdict = applyOuterWindowVerdict(postFailWithInLock, { method: PROBE_METHOD_SEGMENTED_V2 });
  assert.equal(postWithInLockVerdict.windowValid, false);
  assert.ok(postWithInLockVerdict.failedChecks.includes('scriptExitCodeZero'));
  assert.ok(!postWithInLockVerdict.failedChecks.includes('postDriftWithinThreshold'), '回退到锁内 1.04 后漂移门本身不应因伪造 0 而失败');

  // 硬门阈值/公式/判定未改，且 wrapper 不再在长驻进程内直接调用 runCpuLoopProbe
  assert.equal(PROTOCOL_POLICY.probeRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.probeRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.driftRatioMin, 0.75);
  assert.equal(PROTOCOL_POLICY.driftRatioMax, 1.25);
  assert.equal(PROTOCOL_POLICY.preLockProbeMaxDeviationPct, 25);
  assert.equal(PROTOCOL_POLICY.maxLoadPct, 60);
  assert.equal(PROTOCOL_POLICY.cpuProbeMethodFrozenRules.thresholdPct, 25);

  const wrapperSrc = fs.readFileSync(WRAPPER_PATH, 'utf8');
  assert.ok((wrapperSrc.match(/runOuterCpuProbe\(\{/g) || []).length >= 2, 'wrapper 的 outerPreCpu 与 outerPostCpu 必须都走 fresh 子进程探针');
  assert.ok(!wrapperSrc.includes('runCpuLoopProbe({'), 'wrapper 不得再在长驻进程内直接调用 runCpuLoopProbe');
  assert.ok(wrapperSrc.includes('recordOuterCpuProbeFailure('), 'wrapper 必须记录 outer CPU 探针失败');
  assert.ok(wrapperSrc.includes('computeOuterPostDriftRatio({ outerPreProbe, outerPostProbe })'), 'wrapper 必须通过共用 helper 计算 outerPostDriftRatio');
  assert.ok(wrapperSrc.includes('composePostDriftRatio(outerMeta.inLockPostDriftRatio, outerMeta.outerPostDriftRatio)'), 'wrapper 必须通过共用 helper 合成 postDriftRatio');
  assert.ok(!wrapperSrc.includes('outerPostCpu.primaryMs / outerPreCpu.primaryMs'), 'wrapper 不得保留会把失败探针 null 除成 0 的旧比值表达式');
  const probeSrc = fs.readFileSync(path.join(TOOLS_DIR, 'probe.mjs'), 'utf8');
  assert.ok(probeSrc.includes("new URL('./cpu-probe-child.mjs', import.meta.url)"), '子进程入口必须基于 module URL 解析，不依赖绝对路径');
  assert.ok(!/D:[/\\]Projects2027|wt-230/.test(probeSrc), 'probe.mjs 不得包含机器/工作树绝对路径');
  const childEntry = path.join(TOOLS_DIR, 'cpu-probe-child.mjs');
  assert.ok(fs.existsSync(childEntry), '必须存在短生命周期子进程入口 cpu-probe-child.mjs');
});
