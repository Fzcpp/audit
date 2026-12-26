// M431: wx 引擎每款分包游戏 mount 计时与结构化日志单测（L1-static-host-shim 口径）。
// 覆盖：注入 fake clock 的段计时与 syncMs 对账、缺失字段保持 null 不伪造 0、
// frameMs 在没有 renderer 时恒 null + not-measured（M450 扩展 FRAME_MS_STATUS 增加
// measured 并新增 RENDERER_STATUS；renderer 接线与实测 frameMs 由
// wx-renderer-timing-integration.test.mjs 覆盖）、wasm 增量编译 trace hook（有/无/非法）、
// 异常/非法输入 fail-closed（不抛未控错误、不输出成功形状日志）、日志稳定格式、
// 非数字/负值/非整数/非法 token 拒绝、wrapMount 绑定与 overrides、默认 clock。
// 纯 Node 单测，不启动模拟器/浏览器、不占锁、不改其他 wx 文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FRAME_MS_STATUS,
  MOUNT_TIMING_COUNT_FIELDS,
  MOUNT_TIMING_LOG_PREFIX,
  MOUNT_TIMING_MS_FIELDS,
  MOUNT_TIMING_OPTIONAL_FIELDS,
  MOUNT_TIMING_STAGES,
  RENDERER_STATUS,
  WASM_COMPILE_TRACE_STATUS,
  WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
  WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
  WX_MOUNT_TIMING_ERROR_CODES,
  WxEngineMountTimingError,
  withMountTiming,
  wrapMount,
} from '../../src/platform/wx/wx-engine-mount-timing.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const MODULE_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-engine-mount-timing.mjs');

const CODES = WX_MOUNT_TIMING_ERROR_CODES;

function sequenceClock(values) {
  let index = 0;
  const calls = [];
  const now = () => {
    if (index >= values.length) throw new Error(`fake clock exhausted at call ${index + 1}`);
    const value = values[index];
    index += 1;
    calls.push(value);
    if (value instanceof Error) throw value;
    return value;
  };
  now.calls = calls;
  now.remaining = () => values.length - index;
  return now;
}

function makeLogSink() {
  const lines = [];
  const log = (line) => { lines.push(line); };
  log.lines = lines;
  return log;
}

const SUCCESS_KEY_ORDER = [
  'mount',
  'game',
  'syncMs',
  'frameMs',
  'frameMsStatus',
  'gen',
  'normalizeMs',
  'templateCompileMs',
  'templatesCompiled',
  'templatesReused',
  'kernelMountMs',
  'auditStepCount',
  'fontOpenMs',
  'boxes',
  'templateCacheKey',
  'wasmCompileTraceStatus',
  'wasmCompiledFunctions',
  'wasmCompiledBytes',
  'clock',
];

function assertSuccessOutcome(outcome, sink) {
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.schemaVersion, WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION);
  assert.equal(outcome.evidenceLayer, WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER);
  assert.equal(outcome.error, null);
  assert.equal(outcome.logged, true);
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0], outcome.logLine);
  assert.equal(outcome.record.logLine, outcome.logLine);
  assert.ok(outcome.logLine.startsWith(`${MOUNT_TIMING_LOG_PREFIX} mount game=`));
  assert.ok(!outcome.logLine.includes('\n'));
  assert.match(
    outcome.logLine,
    /^\[audit-wx-engine\] mount game=[A-Za-z0-9][A-Za-z0-9._-]* syncMs=\d+(?:\.\d+)? frameMs=null frameMsStatus=not-measured /,
  );
  const tokens = outcome.logLine.split(' ');
  assert.equal(tokens[0], MOUNT_TIMING_LOG_PREFIX);
  assert.deepEqual(
    tokens.slice(1).map((t) => {
      const eq = t.indexOf('=');
      return eq < 0 ? t : t.slice(0, eq);
    }),
    SUCCESS_KEY_ORDER,
  );
  assert.equal(outcome.record.ok, true);
  assert.equal(outcome.record.status, 'ok');
  assert.equal(outcome.record.measured, true);
  assert.equal(outcome.record.syncMsMeasured, true);
  assert.equal(outcome.record.frameMs, null);
  assert.equal(outcome.record.frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
  assert.equal(outcome.record.frameMsMeasured, false);
  assert.equal(outcome.record.renderer, 'not-wired');
  assert.equal(outcome.record.error, null);
}

function assertFailureOutcome(outcome, expected = {}) {
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.schemaVersion, WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION);
  assert.equal(outcome.evidenceLayer, WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER);
  assert.ok(outcome.error && typeof outcome.error === 'object');
  assert.equal(outcome.error.code, expected.code);
  if (expected.field !== undefined) assert.equal(outcome.error.field, expected.field);
  if (expected.stage !== undefined) assert.equal(outcome.error.stage, expected.stage);
  if (expected.logged !== undefined) assert.equal(outcome.logged, expected.logged);
  assert.equal(outcome.result, undefined);
  assert.ok(outcome.logLine.startsWith(`${MOUNT_TIMING_LOG_PREFIX} mount failed `));
  assert.ok(!outcome.logLine.startsWith(`${MOUNT_TIMING_LOG_PREFIX} mount game=`));
  assert.ok(!outcome.logLine.includes('\n'));
  assert.equal(/\bsyncMs=/.test(outcome.logLine), false);
  assert.equal(/\bframeMs=/.test(outcome.logLine), false);
  assert.equal(/(^|\s)ok(=|\s|$)/.test(outcome.logLine), false);
  const record = outcome.record;
  assert.equal(record.ok, false);
  assert.equal(record.status, 'failed');
  assert.equal(record.measured, false);
  assert.equal(record.syncMs, null);
  assert.equal(record.syncMsMeasured, false);
  assert.equal(record.frameMs, null);
  assert.equal(record.frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
  assert.equal(record.frameMsMeasured, false);
  assert.equal(record.logLine, outcome.logLine);
  assert.deepEqual(record.measuredFields, []);
  assert.deepEqual(record.unmeasuredFields, [...MOUNT_TIMING_OPTIONAL_FIELDS]);
  for (const field of MOUNT_TIMING_OPTIONAL_FIELDS) {
    assert.equal(record[field], null, `failure record field ${field} must stay null`);
    assert.equal(record.fieldStatus[field], 'not-measured');
  }
  assert.equal(record.fieldStatus.syncMs, 'not-measured');
  assert.equal(record.fieldStatus.frameMs, 'not-measured');
  if (expected.gameId !== undefined) assert.equal(record.gameId, expected.gameId);
}

function runMount({ clock, gameId = 'boxhead', gen, mount, compileTrace, log } = {}) {
  const sink = log || makeLogSink();
  const options = {
    gameId,
    clock,
    log: sink,
    mount: mount || (() => undefined),
  };
  if (gen !== undefined) options.gen = gen;
  if (compileTrace !== undefined) options.compileTrace = compileTrace;
  return { outcome: withMountTiming(options), sink };
}

test('module constants, stage/metric maps and zero node: imports (pure JS source)', () => {
  assert.equal(WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION, 'audit-wx-engine-mount-timing/1');
  assert.equal(WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(MOUNT_TIMING_LOG_PREFIX, '[audit-wx-engine]');
  // M450 minimal update: FRAME_MS_STATUS gains MEASURED so renderer-wired mounts can
  // report measured frameMs; absent renderer still resolves to NOT_MEASURED/not-wired.
  assert.deepEqual(FRAME_MS_STATUS, { MEASURED: 'measured', NOT_MEASURED: 'not-measured' });
  assert.deepEqual(RENDERER_STATUS, { NOT_WIRED: 'not-wired', WIRED: 'wired' });
  assert.deepEqual(WASM_COMPILE_TRACE_STATUS, { NOT_AVAILABLE: 'not-available', MEASURED: 'measured' });
  assert.ok(Object.isFrozen(FRAME_MS_STATUS));
  assert.ok(Object.isFrozen(RENDERER_STATUS));
  assert.ok(Object.isFrozen(WASM_COMPILE_TRACE_STATUS));
  assert.ok(Object.isFrozen(MOUNT_TIMING_STAGES));
  assert.deepEqual(
    MOUNT_TIMING_STAGES.map((s) => [s.stage, s.field]),
    [
      ['normalize', 'normalizeMs'],
      ['templateCompile', 'templateCompileMs'],
      ['kernelMount', 'kernelMountMs'],
      ['fontOpen', 'fontOpenMs'],
    ],
  );
  for (const s of MOUNT_TIMING_STAGES) assert.ok(Object.isFrozen(s));
  assert.deepEqual([...MOUNT_TIMING_MS_FIELDS], ['normalizeMs', 'templateCompileMs', 'kernelMountMs', 'fontOpenMs']);
  assert.deepEqual([...MOUNT_TIMING_COUNT_FIELDS], ['templatesCompiled', 'templatesReused', 'auditStepCount', 'boxes']);
  assert.deepEqual(
    [...MOUNT_TIMING_OPTIONAL_FIELDS],
    [
      'normalizeMs',
      'templateCompileMs',
      'templatesCompiled',
      'templatesReused',
      'kernelMountMs',
      'auditStepCount',
      'fontOpenMs',
      'boxes',
      'templateCacheKey',
      'wasmCompileTrace',
    ],
  );
  for (const s of MOUNT_TIMING_STAGES) assert.ok(MOUNT_TIMING_OPTIONAL_FIELDS.includes(s.field));
  for (const field of MOUNT_TIMING_COUNT_FIELDS) assert.ok(MOUNT_TIMING_OPTIONAL_FIELDS.includes(field));
  assert.equal(typeof withMountTiming, 'function');
  assert.equal(typeof wrapMount, 'function');
  assert.equal(typeof WxEngineMountTimingError, 'function');
  assert.equal(new WxEngineMountTimingError('m', 'C').code, 'C');
  assert.equal(new WxEngineMountTimingError('m', 'C').errCode, 'C');

  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'source must not import node: modules');
  assert.equal(/\bimport\s*\(\s*['"]node:/.test(source), false, 'source must not dynamic-import node: modules');
  assert.equal(/\brequire\s*\(\s*['"]node:/.test(source), false, 'source must not require node: modules');
  assert.equal(/\bnew Function\s*\(/.test(source), false, 'source must not use new Function');
  assert.equal(/\beval\s*\(/.test(source), false, 'source must not use eval');
  assert.equal(source.includes('\r'), false, 'source must stay LF');
});

test('fake clock segments and syncMs reconcile; full metrics + compile trace produce exact stable log line', () => {
  const clock = sequenceClock([100, 100.5, 102.5, 103, 108.25, 109, 114, 115, 117.125, 121.625]);
  const sink = makeLogSink();
  let hookContext = null;
  const stageReturns = [];
  const outcome = withMountTiming({
    gameId: 'boxhead',
    gen: 2,
    clock,
    log: sink,
    compileTrace(ctx) {
      hookContext = ctx;
      return { compiledFunctions: 2, compiledBytes: 128 };
    },
    mount(timer) {
      assert.equal(timer.gameId, 'boxhead');
      assert.equal(timer.gen, 2);
      assert.equal(timer.clockSource, 'injected');
      stageReturns.push(timer.stage('normalize', () => 'normalized'));
      stageReturns.push(timer.stage('templateCompile', () => {
        timer.setMetric('templatesCompiled', 3);
        timer.setMetric('templatesReused', 1);
        timer.setMetric('templateCacheKey', 'boxhead:abc123');
        return 'compiled';
      }));
      stageReturns.push(timer.stage('kernelMount', () => {
        timer.setMetric('boxes', 42);
        timer.setMetric('auditStepCount', 1);
        return { boxes: 42 };
      }));
      stageReturns.push(timer.stage('fontOpen', () => 'family:Arial'));
      return { mounted: true };
    },
  });

  assertSuccessOutcome(outcome, sink);
  assert.deepEqual(clock.calls, [100, 100.5, 102.5, 103, 108.25, 109, 114, 115, 117.125, 121.625]);
  assert.equal(clock.remaining(), 0);
  assert.deepEqual(stageReturns, ['normalized', 'compiled', { boxes: 42 }, 'family:Arial']);
  assert.deepEqual(outcome.result, { mounted: true });
  assert.deepEqual(hookContext, { gameId: 'boxhead', gen: 2 });
  assert.ok(Object.isFrozen(hookContext));

  const r = outcome.record;
  assert.equal(r.gameId, 'boxhead');
  assert.equal(r.gen, 2);
  assert.equal(r.clock, 'injected');
  assert.equal(r.syncMs, 21.625);
  assert.equal(r.normalizeMs, 2);
  assert.equal(r.templateCompileMs, 5.25);
  assert.equal(r.kernelMountMs, 5);
  assert.equal(r.fontOpenMs, 2.125);
  assert.equal(r.templatesCompiled, 3);
  assert.equal(r.templatesReused, 1);
  assert.equal(r.auditStepCount, 1);
  assert.equal(r.boxes, 42);
  assert.equal(r.templateCacheKey, 'boxhead:abc123');
  assert.deepEqual(r.wasmCompileTrace, { compiledFunctions: 2, compiledBytes: 128 });
  assert.equal(r.wasmCompileTraceStatus, 'measured');
  assert.deepEqual(r.measuredFields, [...MOUNT_TIMING_OPTIONAL_FIELDS]);
  assert.deepEqual(r.unmeasuredFields, []);
  for (const field of MOUNT_TIMING_OPTIONAL_FIELDS) assert.equal(r.fieldStatus[field], 'measured');
  assert.equal(r.fieldStatus.syncMs, 'measured');
  assert.equal(r.fieldStatus.frameMs, 'not-measured');

  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=boxhead syncMs=21.625 frameMs=null frameMsStatus=not-measured gen=2 normalizeMs=2 templateCompileMs=5.25 templatesCompiled=3 templatesReused=1 kernelMountMs=5 auditStepCount=1 fontOpenMs=2.125 boxes=42 templateCacheKey=boxhead:abc123 wasmCompileTraceStatus=measured wasmCompiledFunctions=2 wasmCompiledBytes=128 clock=injected',
  );
});

test('missing hooks/metrics stay null (never fabricated 0); measured zero is preserved', () => {
  const clock = sequenceClock([10, 13]);
  const { outcome, sink } = runMount({ clock });
  assertSuccessOutcome(outcome, sink);
  const r = outcome.record;
  assert.equal(r.syncMs, 3);
  assert.equal(r.gen, null);
  assert.equal(r.wasmCompileTrace, null);
  assert.equal(r.wasmCompileTraceStatus, 'not-available');
  assert.deepEqual(r.measuredFields, []);
  assert.deepEqual(r.unmeasuredFields, [...MOUNT_TIMING_OPTIONAL_FIELDS]);
  assert.equal(r.fieldStatus.syncMs, 'measured');
  assert.equal(r.fieldStatus.frameMs, 'not-measured');
  for (const field of MOUNT_TIMING_OPTIONAL_FIELDS) {
    assert.equal(r[field], null, `unmeasured field ${field} must be null`);
    assert.equal(r.fieldStatus[field], 'not-measured');
    assert.equal(new RegExp(`(^|\\s)${field}=0(\\s|$)`).test(outcome.logLine), false, `${field} must not be fabricated 0`);
  }
  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=boxhead syncMs=3 frameMs=null frameMsStatus=not-measured gen=null normalizeMs=null templateCompileMs=null templatesCompiled=null templatesReused=null kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=null templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected',
  );

  const zeroClock = sequenceClock([5, 5, 5, 8]);
  const zeroRun = runMount({
    clock: zeroClock,
    mount(timer) {
      timer.stage('normalize', () => null);
      timer.setMetric('templatesCompiled', 0);
      timer.setMetric('templatesReused', 0);
      timer.setMetric('auditStepCount', 0);
      timer.setMetric('boxes', 0);
      return null;
    },
  });
  assertSuccessOutcome(zeroRun.outcome, zeroRun.sink);
  const zr = zeroRun.outcome.record;
  assert.equal(zr.syncMs, 3);
  assert.equal(zr.normalizeMs, 0);
  assert.equal(zr.templatesCompiled, 0);
  assert.equal(zr.templatesReused, 0);
  assert.equal(zr.auditStepCount, 0);
  assert.equal(zr.boxes, 0);
  assert.equal(zr.kernelMountMs, null);
  assert.equal(zr.fontOpenMs, null);
  assert.equal(zr.fieldStatus.normalizeMs, 'measured');
  assert.equal(zr.fieldStatus.templatesCompiled, 'measured');
  assert.equal(zr.fieldStatus.kernelMountMs, 'not-measured');
  assert.ok(zeroRun.outcome.logLine.includes('normalizeMs=0 templateCompileMs=null templatesCompiled=0 templatesReused=0 kernelMountMs=null auditStepCount=0 fontOpenMs=null boxes=0 '));
});

test('mount exception and stage exception fail closed with distinct failure log line (no misleading ok)', () => {
  const boom = new Error('boom');
  const clock1 = sequenceClock([10]);
  const sink1 = makeLogSink();
  const outcome1 = withMountTiming({
    gameId: 'boxhead',
    clock: clock1,
    log: sink1,
    mount() { throw boom; },
  });
  assertFailureOutcome(outcome1, { code: CODES.MOUNT_FAILED, stage: null, field: null, logged: true, gameId: 'boxhead' });
  assert.equal(clock1.remaining(), 0);
  assert.equal(sink1.lines.length, 1);
  assert.equal(outcome1.logLine, `[audit-wx-engine] mount failed game=boxhead code=${CODES.MOUNT_FAILED} stage=null message=${JSON.stringify('mount(boxhead) threw: boom')}`);
  assert.ok(outcome1.error.message.includes('boom'));

  const clock2 = sequenceClock([20, 21]);
  const sink2 = makeLogSink();
  const outcome2 = withMountTiming({
    gameId: 'boxhead',
    clock: clock2,
    log: sink2,
    mount(timer) {
      timer.stage('kernelMount', () => { throw new Error('kernel exploded'); });
      return { unreachable: true };
    },
  });
  assertFailureOutcome(outcome2, { code: CODES.MOUNT_FAILED, stage: 'kernelMount', field: null, logged: true });
  assert.equal(sink2.lines.length, 1);
  assert.equal(
    outcome2.logLine,
    `[audit-wx-engine] mount failed game=boxhead code=${CODES.MOUNT_FAILED} stage=kernelMount message=${JSON.stringify('mount stage "kernelMount" threw: kernel exploded')}`,
  );

  const clock3 = sequenceClock([30]);
  const sink3 = makeLogSink();
  let swallowed = null;
  const outcome3 = withMountTiming({
    gameId: 'boxhead',
    clock: clock3,
    log: sink3,
    mount(timer) {
      try {
        timer.setMetric('boxes', -1);
      } catch (e) {
        swallowed = e;
      }
      return { done: true };
    },
  });
  assert.ok(swallowed instanceof WxEngineMountTimingError);
  assert.equal(swallowed.code, CODES.INVALID_METRIC);
  assertFailureOutcome(outcome3, { code: CODES.INVALID_METRIC, field: 'boxes', stage: null, logged: true });
  assert.equal(outcome3.result, undefined);
  assert.equal(sink3.lines.length, 1);
  assert.equal(
    outcome3.logLine,
    `[audit-wx-engine] mount failed game=boxhead code=${CODES.INVALID_METRIC} stage=null message=${JSON.stringify(swallowed.message)}`,
  );
});

test('async mount/stage/compileTrace hook and throwing logger fail closed without uncontrolled throws', async () => {
  const clock1 = sequenceClock([1]);
  const sink1 = makeLogSink();
  const outcome1 = withMountTiming({
    gameId: 'boxhead',
    clock: clock1,
    log: sink1,
    mount() { return Promise.reject(new Error('late rejection')); },
  });
  assertFailureOutcome(outcome1, { code: CODES.ASYNC_MOUNT_UNSUPPORTED, stage: null, logged: true });
  assert.ok(outcome1.error.message.includes('thenable'));
  await new Promise((resolve) => setImmediate(resolve));

  const clock2 = sequenceClock([1, 2]);
  const sink2 = makeLogSink();
  const outcome2 = withMountTiming({
    gameId: 'boxhead',
    clock: clock2,
    log: sink2,
    mount(timer) {
      timer.stage('normalize', () => Promise.reject(new Error('async stage')));
      return {};
    },
  });
  assertFailureOutcome(outcome2, { code: CODES.ASYNC_MOUNT_UNSUPPORTED, stage: 'normalize', logged: true });
  assert.ok(outcome2.error.message.includes('timer.stage(normalize) returned a thenable'));
  await new Promise((resolve) => setImmediate(resolve));

  const clock3 = sequenceClock([1, 2]);
  const sink3 = makeLogSink();
  const outcome3 = withMountTiming({
    gameId: 'boxhead',
    clock: clock3,
    log: sink3,
    compileTrace() { return Promise.reject(new Error('async trace')); },
    mount() { return { ok: true }; },
  });
  assertFailureOutcome(outcome3, { code: CODES.INVALID_COMPILE_TRACE, field: 'wasmCompileTrace', logged: true });
  await new Promise((resolve) => setImmediate(resolve));

  const clock4 = sequenceClock([1, 2]);
  let logCalls = 0;
  const throwingLog = () => {
    logCalls += 1;
    throw new Error('sink down');
  };
  const outcome4 = withMountTiming({
    gameId: 'boxhead',
    clock: clock4,
    log: throwingLog,
    mount() { return { ok: true }; },
  });
  assertFailureOutcome(outcome4, { code: CODES.LOG_FAILED, field: 'log', stage: null, logged: false });
  assert.equal(logCalls, 1);
  assert.equal(outcome4.result, undefined);
  assert.equal(
    outcome4.logLine,
    `[audit-wx-engine] mount failed game=boxhead code=${CODES.LOG_FAILED} stage=null message=${JSON.stringify('logger threw while emitting mount log line: sink down')}`,
  );
});

test('invalid options/gameId/gen/mount/unknown-key fail closed before clock or mount runs', () => {
  const describeForBadOptions = (v) => {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
    if (typeof v === 'number') return `number(${String(v)})`;
    if (typeof v === 'function') return 'function';
    if (Array.isArray(v)) return 'array';
    return Object.prototype.toString.call(v);
  };
  const badOptions = [undefined, null, [], 'boxhead', 42, true];
  for (const bad of badOptions) {
    const outcome = withMountTiming(bad);
    assertFailureOutcome(outcome, { code: CODES.INVALID_OPTIONS, field: 'options', logged: false, gameId: null });
    assert.equal(
      outcome.logLine,
      `[audit-wx-engine] mount failed game=null code=${CODES.INVALID_OPTIONS} stage=null message=${JSON.stringify(`withMountTiming: options must be a plain object, got ${describeForBadOptions(bad)}`)}`,
    );
  }

  {
    const hostile = { gameId: 'boxhead', mount() {}, clock: () => 0 };
    Object.defineProperty(hostile, 'log', { enumerable: true, get() { throw new Error('log getter exploded'); } });
    const outcome = withMountTiming(hostile);
    assertFailureOutcome(outcome, { code: CODES.INVALID_LOG, field: 'log', logged: false, gameId: 'boxhead' });
    assert.ok(outcome.error.message.includes('log getter exploded'));
  }
  {
    const sink = makeLogSink();
    const hostile = { log: sink, clock: () => 0, mount() {} };
    Object.defineProperty(hostile, 'gameId', { enumerable: true, get() { throw new Error('gameId getter exploded'); } });
    const outcome = withMountTiming(hostile);
    assertFailureOutcome(outcome, { code: CODES.INTERNAL_ERROR, field: null, logged: true, gameId: null });
  }

  const badGameIds = [undefined, null, '', ' boxhead', 'boxhead ', 'box head', 'box=1', 'box\nhead', '../boxhead', 'box/head', '.hidden', '-box', 'box'.padEnd(129, 'x'), 123, {}];
  for (const badId of badGameIds) {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: badId,
      clock: sequenceClock([]),
      log: sink,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_GAME_ID, field: 'gameId', logged: true, gameId: null });
    assert.equal(mountCalled, false);
    assert.equal(sink.lines.length, 1);
    assert.ok(outcome.logLine.startsWith(`[audit-wx-engine] mount failed game=null code=${CODES.INVALID_GAME_ID} stage=null message=`));
  }

  for (const badGen of [-1, 1.5, NaN, Infinity, -Infinity, '2', true, 9007199254740992, {}]) {
    const sink = makeLogSink();
    let mountCalled = false;
    let clockCalled = false;
    const clock = () => { clockCalled = true; return 0; };
    const outcome = withMountTiming({
      gameId: 'boxhead',
      gen: badGen,
      clock,
      log: sink,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_GEN, field: 'gen', logged: true, gameId: 'boxhead' });
    assert.equal(mountCalled, false);
    assert.equal(clockCalled, false);
    assert.ok(outcome.logLine.startsWith(`[audit-wx-engine] mount failed game=boxhead code=${CODES.INVALID_GEN} stage=null message=`));
  }

  for (const badMount of [undefined, null, 'mount', 42, {}]) {
    const sink = makeLogSink();
    let clockCalled = false;
    const clock = () => { clockCalled = true; return 0; };
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, mount: badMount });
    assertFailureOutcome(outcome, { code: CODES.INVALID_MOUNT, field: 'mount', logged: true, gameId: 'boxhead' });
    assert.equal(clockCalled, false);
    assert.equal(sink.lines.length, 1);
  }

  for (const unknownKey of ['frameMs', 'frameMsHook', 'syncMs', 'metrics', 'logFn']) {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([]),
      log: sink,
      mount() { mountCalled = true; },
      [unknownKey]: 0,
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_OPTIONS, field: unknownKey, logged: true, gameId: 'boxhead' });
    assert.equal(mountCalled, false);
    assert.ok(outcome.error.message.includes(`unknown option "${unknownKey}"`));
  }
});

test('invalid clock, clock failures and non-monotonic clocks fail closed', () => {
  for (const badClock of [null, {}, { now: 1 }, { now: 'x' }, 'performance', 42, []]) {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({ gameId: 'boxhead', clock: badClock, log: sink, mount() { mountCalled = true; } });
    assertFailureOutcome(outcome, { code: CODES.INVALID_CLOCK, field: 'clock', logged: true, gameId: 'boxhead' });
    assert.equal(mountCalled, false);
  }

  for (const badValue of [NaN, Infinity, -Infinity, -1, '1', null, undefined, true]) {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: () => badValue,
      log: sink,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_CLOCK_VALUE, field: 'clock', logged: true });
    assert.equal(mountCalled, false);
    assert.ok(outcome.logLine.includes(`code=${CODES.INVALID_CLOCK_VALUE}`));
  }

  {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: () => { throw new Error('clock dead'); },
      log: sink,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.CLOCK_FAILED, field: 'clock', logged: true });
    assert.equal(mountCalled, false);
    assert.ok(outcome.error.message.includes('clock dead'));
  }

  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([10, 5]),
      log: sink,
      mount() { return {}; },
    });
    assertFailureOutcome(outcome, { code: CODES.CLOCK_NON_MONOTONIC, field: 'clock', stage: null, logged: true });
    assert.ok(outcome.error.message.includes('went backwards'));
  }

  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1, -2]),
      log: sink,
      mount(timer) {
        timer.stage('normalize', () => null);
        return {};
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_CLOCK_VALUE, field: 'clock', stage: 'normalize', logged: true });
    assert.ok(outcome.logLine.includes('stage=normalize'));
  }

  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      log: sink,
      mount() { return {}; },
    });
    assert.equal(sink.lines.length, 1);
  }
});

test('invalid log option fails closed without emitting any line and keeps failure logLine', () => {
  for (const badLog of [null, 'console', 42, {}, []]) {
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([]),
      log: badLog,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_LOG, field: 'log', logged: false, gameId: 'boxhead' });
    assert.equal(mountCalled, false);
    assert.equal(outcome.logLine, `[audit-wx-engine] mount failed game=boxhead code=${CODES.INVALID_LOG} stage=null message=${JSON.stringify(outcome.error.message)}`);
  }
});

test('timer stage/metric misuse (unknown, duplicate, non-function, non-settable) fails closed', () => {
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage('decode', () => null);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: 'decode', field: 'stage', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1, 2]),
      log: sink,
      mount(timer) {
        timer.stage('normalize', () => null);
        timer.stage('normalize', () => null);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.DUPLICATE_STAGE, stage: 'normalize', field: 'normalizeMs', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage('normalize', null);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: 'normalize', field: 'stage', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('decodeMs', 1);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.UNKNOWN_METRIC, field: 'decodeMs', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('wasmCompileTrace', { compiledFunctions: 1 });
      },
    });
    assertFailureOutcome(outcome, { code: CODES.UNKNOWN_METRIC, field: 'wasmCompileTrace', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('boxes', 1);
        timer.setMetric('boxes', 2);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.DUPLICATE_METRIC, field: 'boxes', logged: true });
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('normalizeMs', 1.5);
        timer.stage('normalize', () => null);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.DUPLICATE_STAGE, stage: 'normalize', field: 'normalizeMs', logged: true });
  }
});

// P2-1 回归（m431-rev-r1）：非法段名不得原样进入失败日志行。
// 含换行/空格/`=` 的段名若被回显，单行日志即可被注入伪造的 syncMs=/frameMs= token。
// 合法 token 段名（decode）保持原样；非法段名净化为 stage=null 且 message 只报长度。
test('invalid stage names with newline/space/= are sanitized: single line, no forged syncMs=/frameMs= tokens', () => {
  const newlineName = 'bad\nsyncMs=0 frameMs=0';
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage(newlineName, () => {});
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: null, field: 'stage', logged: true });
    assert.equal(sink.lines.length, 1);
    assert.equal(sink.lines[0], outcome.logLine);
    assert.equal(
      outcome.logLine,
      `[audit-wx-engine] mount failed game=boxhead code=${CODES.INVALID_STAGE} stage=null message=${JSON.stringify(`timer.stage: unknown stage string(length=${newlineName.length}) (allowed: normalize, templateCompile, kernelMount, fontOpen)`)}`,
    );
    assert.ok(outcome.logLine.includes('stage=null'));
    assert.equal(outcome.logLine.includes(newlineName), false);
    assert.equal(outcome.logLine.includes('syncMs=0'), false);
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage('foo bar syncMs=0', () => {});
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: null, field: 'stage', logged: true });
    assert.equal(sink.lines.length, 1);
    assert.ok(outcome.logLine.includes('stage=null message='));
    assert.equal(outcome.logLine.includes('foo bar'), false);
  }
  for (const badStage of ['', 'a'.repeat(65), 'bad=stage', 'bad\tstage', 'bad/stage', ' stage', 'stage ']) {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage(badStage, () => {});
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: null, field: 'stage', logged: true });
    assert.equal(sink.lines.length, 1);
    assert.ok(outcome.logLine.includes('stage=null'), `stage=${JSON.stringify(badStage)} must sanitize to null`);
  }
  {
    // 合法 token 但未知段名 decode：stage 与 message 保持原样（不受净化影响）。
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.stage('decode', () => {});
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: 'decode', field: 'stage', logged: true });
    assert.ok(outcome.logLine.includes('stage=decode'));
    assert.ok(outcome.logLine.includes('unknown stage \\"decode\\"'));
  }
  {
    // 调用方吞掉非法段名异常后返回正常值：仍 fail-closed（firstFailure），且不输出成功行。
    const sink = makeLogSink();
    let swallowed = null;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        try {
          timer.stage(newlineName, () => {});
        } catch (e) {
          swallowed = e;
        }
        return { done: true };
      },
    });
    assert.ok(swallowed instanceof WxEngineMountTimingError);
    assert.equal(swallowed.stage, null);
    assertFailureOutcome(outcome, { code: CODES.INVALID_STAGE, stage: null, field: 'stage', logged: true });
    assert.equal(outcome.result, undefined);
    assert.equal(sink.lines.length, 1);
  }
});

// P2-2 回归（m431-rev-r1）：round6 对巨大有限输入溢出为 Infinity 时不得 ok。
// metric 路径 → INVALID_METRIC；syncMs/clock 与 stage 时长路径 → INVALID_CLOCK_VALUE。
test('round6 overflow on huge finite ms values fails closed instead of ok+Infinity (metric/clock)', () => {
  for (const field of MOUNT_TIMING_MS_FIELDS) {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric(field, 1e303);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_METRIC, field, stage: null, logged: true });
    assert.equal(outcome.record[field], null);
    assert.equal(outcome.logLine.includes('Infinity'), false);
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 0, 1e303, 1e303]),
      log: sink,
      mount(timer) {
        timer.stage('normalize', () => null);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_CLOCK_VALUE, stage: 'normalize', field: 'clock', logged: true });
    assert.equal(outcome.record.normalizeMs, null);
    assert.equal(outcome.logLine.includes('Infinity'), false);
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1e303]),
      log: sink,
      mount() { return {}; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_CLOCK_VALUE, field: 'clock', stage: null, logged: true });
    assert.equal(outcome.record.syncMs, null);
    assert.equal(outcome.logLine.includes('Infinity'), false);
  }
  {
    // 边界：有限且 round6 不溢出的大值仍可成功（不误拒正常大计时）。
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('normalizeMs', 1e15);
      },
    });
    assertSuccessOutcome(outcome, sink);
    assert.equal(outcome.record.normalizeMs, 1e15);
    assert.equal(outcome.logLine.includes('Infinity'), false);
  }
});

test('non-number/negative/non-integer/unsafe invalid metrics are rejected and never reach the record', () => {
  const badMsValues = [-0.001, -1, NaN, Infinity, -Infinity, '1', null, undefined, true, {}, []];
  for (const field of MOUNT_TIMING_MS_FIELDS) {
    for (const bad of badMsValues) {
      const sink = makeLogSink();
      const outcome = withMountTiming({
        gameId: 'boxhead',
        clock: sequenceClock([0, 1]),
        log: sink,
        mount(timer) {
          timer.setMetric(field, bad);
        },
      });
      assertFailureOutcome(outcome, { code: CODES.INVALID_METRIC, field, stage: null, logged: true });
      assert.equal(outcome.record[field], null);
      assert.ok(outcome.error.message.includes(field));
    }
  }

  const badCountValues = [-1, 1.5, NaN, Infinity, -Infinity, '3', null, undefined, true, {}, [], 9007199254740992];
  for (const field of MOUNT_TIMING_COUNT_FIELDS) {
    for (const bad of badCountValues) {
      const sink = makeLogSink();
      const outcome = withMountTiming({
        gameId: 'boxhead',
        clock: sequenceClock([0, 1]),
        log: sink,
        mount(timer) {
          timer.setMetric(field, bad);
        },
      });
      assertFailureOutcome(outcome, { code: CODES.INVALID_METRIC, field, stage: null, logged: true });
      assert.equal(outcome.record[field], null);
    }
  }

  const badCacheKeys = ['', 'has space', 'key=value', 'line\nbreak', ' lead', 'trail ', 'bad\tkey', 'bad"quote', 123, null, undefined, {}, 'a'.repeat(257)];
  for (const bad of badCacheKeys) {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 1]),
      log: sink,
      mount(timer) {
        timer.setMetric('templateCacheKey', bad);
      },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_METRIC, field: 'templateCacheKey', stage: null, logged: true });
    assert.equal(outcome.record.templateCacheKey, null);
  }

  const clock = sequenceClock([0, 0.0000001, 0.0000001 + 1.2345678, 2]);
  const sink = makeLogSink();
  const outcome = withMountTiming({
    gameId: 'boxhead',
    clock,
    log: sink,
    mount(timer) {
      timer.setMetric('normalizeMs', 0);
      timer.setMetric('kernelMountMs', 1.2345678);
      timer.setMetric('templatesCompiled', 0);
      timer.setMetric('boxes', 0);
      timer.setMetric('templateCacheKey', 'boxhead:abc/1#2_3.4-5');
      return 'ok';
    },
  });
  assertSuccessOutcome(outcome, sink);
  assert.equal(outcome.record.normalizeMs, 0);
  assert.equal(outcome.record.kernelMountMs, 1.234568);
  assert.equal(outcome.record.templatesCompiled, 0);
  assert.equal(outcome.record.boxes, 0);
  assert.equal(outcome.record.templateCacheKey, 'boxhead:abc/1#2_3.4-5');
});

test('wasm compile trace hook: absent/empty/measured/invalid/throw fail-closed', () => {
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      gen: 1,
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => null,
      mount() { return {}; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.equal(outcome.record.wasmCompileTrace, null);
    assert.equal(outcome.record.wasmCompileTraceStatus, 'not-available');
    assert.equal(outcome.record.fieldStatus.wasmCompileTrace, 'not-measured');
    assert.equal(outcome.record.unmeasuredFields.includes('wasmCompileTrace'), true);
    assert.ok(outcome.logLine.includes('wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null'));
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => undefined,
      mount() { return {}; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.equal(outcome.record.wasmCompileTrace, null);
    assert.equal(outcome.record.wasmCompileTraceStatus, 'not-available');
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => ({ compiledFunctions: 0, compiledBytes: 0 }),
      mount() { return {}; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.deepEqual(outcome.record.wasmCompileTrace, { compiledFunctions: 0, compiledBytes: 0 });
    assert.equal(outcome.record.wasmCompileTraceStatus, 'measured');
    assert.equal(outcome.record.fieldStatus.wasmCompileTrace, 'measured');
    assert.equal(outcome.record.measuredFields.includes('wasmCompileTrace'), true);
    assert.ok(outcome.logLine.includes('wasmCompileTraceStatus=measured wasmCompiledFunctions=0 wasmCompiledBytes=0'));
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => ({ compiledFunctions: 4 }),
      mount() { return {}; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.deepEqual(outcome.record.wasmCompileTrace, { compiledFunctions: 4, compiledBytes: null });
    assert.equal(outcome.record.wasmCompileTraceStatus, 'measured');
    assert.ok(outcome.logLine.includes('wasmCompileTraceStatus=measured wasmCompiledFunctions=4 wasmCompiledBytes=null'));
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => ({ compiledBytes: 64 }),
      mount() { return {}; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.deepEqual(outcome.record.wasmCompileTrace, { compiledFunctions: null, compiledBytes: 64 });
    assert.ok(outcome.logLine.includes('wasmCompiledFunctions=null wasmCompiledBytes=64'));
  }

  for (const badTrace of [
    [],
    'trace',
    5,
    true,
    {},
    { compiledFunctions: -1 },
    { compiledFunctions: 1.5 },
    { compiledFunctions: NaN },
    { compiledFunctions: '1' },
    { compiledFunctions: null },
    { compiledBytes: -2 },
    { compiledBytes: 1.5 },
    { compiledFunctions: 1, extra: 2 },
  ]) {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => badTrace,
      mount() { return { shouldNotLeak: true }; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_COMPILE_TRACE, field: 'wasmCompileTrace', stage: null, logged: true });
  }

  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([0, 2]),
      log: sink,
      compileTrace: () => { throw new Error('trace hook exploded'); },
      mount() { return {}; },
    });
    assertFailureOutcome(outcome, { code: CODES.COMPILE_TRACE_FAILED, field: 'wasmCompileTrace', stage: null, logged: true });
    assert.ok(outcome.error.message.includes('trace hook exploded'));
  }

  for (const badHook of [{}, 'hook', 1, []]) {
    const sink = makeLogSink();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock: sequenceClock([]),
      log: sink,
      compileTrace: badHook,
      mount() { mountCalled = true; },
    });
    assertFailureOutcome(outcome, { code: CODES.INVALID_COMPILE_TRACE, field: 'compileTrace', logged: true });
    assert.equal(mountCalled, false);
  }
});

test('injected object clock preserves this; default performance clock logs source and finite syncMs', () => {
  {
    const sink = makeLogSink();
    const clockObject = {
      current: 50,
      now() {
        this.current += 1;
        return this.current;
      },
    };
    const outcome = withMountTiming({
      gameId: 'clash-royale',
      gen: 7,
      clock: clockObject,
      log: sink,
      mount() { return { game: 'clash-royale' }; },
    });
    assertSuccessOutcome(outcome, sink);
    assert.equal(outcome.record.syncMs, 1);
    assert.equal(outcome.record.clock, 'injected');
    assert.equal(outcome.logLine.endsWith('clock=injected'), true);
  }
  {
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'sheep-sheep',
      log: sink,
      mount(timer) {
        timer.setMetric('boxes', 2);
        return { game: 'sheep-sheep' };
      },
    });
    assertSuccessOutcome(outcome, sink);
    assert.ok(outcome.record.clock === 'performance' || outcome.record.clock === 'date');
    assert.equal(outcome.logLine.endsWith(`clock=${outcome.record.clock}`), true);
    assert.equal(typeof outcome.record.syncMs, 'number');
    assert.ok(Number.isFinite(outcome.record.syncMs));
    assert.ok(outcome.record.syncMs >= 0);
    assert.equal(outcome.record.boxes, 2);
  }
});

test('wrapMount binds options, applies overrides, and fails closed without throwing', () => {
  const sink1 = makeLogSink();
  const wrapped = wrapMount(
    (timer) => {
      timer.setMetric('boxes', 9);
      return { mounted: true };
    },
    {
      gameId: 'clash-royale',
      gen: 7,
      clock: sequenceClock([100, 102]),
      log: sink1,
    },
  );
  const outcome1 = wrapped();
  assertSuccessOutcome(outcome1, sink1);
  assert.equal(outcome1.record.gameId, 'clash-royale');
  assert.equal(outcome1.record.gen, 7);
  assert.equal(outcome1.record.syncMs, 2);
  assert.equal(outcome1.record.boxes, 9);
  assert.deepEqual(outcome1.result, { mounted: true });
  assert.ok(outcome1.logLine.includes('mount game=clash-royale syncMs=2 frameMs=null'));

  const sink2 = makeLogSink();
  const outcome2 = wrapped({
    gameId: 'boxhead',
    gen: 8,
    clock: sequenceClock([200, 204.5]),
    log: sink2,
  });
  assertSuccessOutcome(outcome2, sink2);
  assert.equal(sink1.lines.length, 1);
  assert.equal(outcome2.record.gameId, 'boxhead');
  assert.equal(outcome2.record.gen, 8);
  assert.equal(outcome2.record.syncMs, 4.5);
  assert.equal(outcome2.record.boxes, 9);

  {
    const sink = makeLogSink();
    const clock = sequenceClock([]);
    const badWrapped = wrapMount(null, { gameId: 'boxhead', log: sink, clock });
    const outcome = badWrapped();
    assertFailureOutcome(outcome, { code: CODES.INVALID_MOUNT, field: 'mount', logged: true, gameId: 'boxhead' });
    assert.equal(clock.calls.length, 0);
    assert.equal(sink.lines.length, 1);
  }
  {
    const invalidBound = wrapMount(() => ({}), null);
    const outcome = invalidBound();
    assertFailureOutcome(outcome, { code: CODES.INVALID_OPTIONS, field: 'options', logged: false, gameId: null });
  }
  {
    const sink = makeLogSink();
    const valid = wrapMount(() => ({}), { gameId: 'boxhead', log: sink, clock: sequenceClock([0, 1]) });
    const outcome = valid(null);
    assertFailureOutcome(outcome, { code: CODES.INVALID_OPTIONS, field: 'overrides', logged: true, gameId: 'boxhead' });
    assert.equal(sink.lines.length, 1);
    assert.ok(outcome.logLine.includes('code=WX_MOUNT_TIMING_INVALID_OPTIONS'));
  }
  {
    const sink = makeLogSink();
    const valid = wrapMount((timer) => {
      timer.stage('fontOpen', () => null);
      return {};
    }, { gameId: 'fruit-ninja', log: sink });
    const outcome = valid({ clock: sequenceClock([10, 11, 12, 12]) });
    assertSuccessOutcome(outcome, sink);
    assert.equal(outcome.record.gameId, 'fruit-ninja');
    assert.equal(outcome.record.fontOpenMs, 1);
    assert.equal(outcome.record.syncMs, 2);
  }
});
