// M450: wx renderer -> mount timing integration test（L1-static-host-shim 口径，
// 纯 Node、fake renderer + fake clock，不启动模拟器/浏览器、不占锁、不改 reports JSON）。
// 覆盖：options.renderer（{ renderFrame }）接入 withMountTiming 后，用同一注入 clock
// 在 mount 返回后测出精确 frameMs 并置 frameMsStatus=measured / renderer=wired /
// fieldStatus.frameMs=measured（M431 日志键序不变、syncMs 仍只覆盖 mount 本身）；
// 缺省/ null renderer 保持 frameMs=null/not-measured/not-wired 与旧日志行逐字节兼容；
// frameMs/frameMsHook 覆盖键与 timer.setMetric('frameMs') 仍被拒（防伪造）；
// 非法 renderer 形态/getter 陷阱 fail-closed（时钟与 mount 均不运行）；renderer 抛错、
// 返回 thenable、clock 读数失败/非有限/回退/溢出 fail-closed 且沿用既有错误码，
// 失败路径绝不输出 syncMs=/frameMs=/ok 形状；renderer 自报 frameMs 不被采信；
// wrapMount 绑定与 overrides 覆盖 renderer。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FRAME_MS_STATUS,
  MOUNT_TIMING_LOG_PREFIX,
  RENDERER_STATUS,
  WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
  WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
  WX_MOUNT_TIMING_ERROR_CODES,
  withMountTiming,
  wrapMount,
} from '../../src/platform/wx/wx-engine-mount-timing.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const MODULE_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-engine-mount-timing.mjs');
const CODES = WX_MOUNT_TIMING_ERROR_CODES;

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

function sequenceClock(values) {
  let index = 0;
  const calls = [];
  return {
    now() {
      if (index >= values.length) throw new Error(`fake clock exhausted at reading ${index + 1}`);
      const value = values[index];
      index += 1;
      if (value instanceof Error) throw value;
      calls.push(value);
      return value;
    },
    calls,
    remaining: () => values.length - index,
  };
}

function makeLogSink() {
  const lines = [];
  const log = (line) => { lines.push(String(line)); };
  log.lines = lines;
  return log;
}

function makeFakeRenderer(options = {}) {
  const calls = [];
  const renderer = {
    calls,
    renderFrame(...args) {
      calls.push({ args, receiver: this });
      if (options.onCall) options.onCall(args, this);
      if (options.throwError) throw options.throwError;
      if (options.thenable) return options.thenable;
      return { frameMs: 999.5, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' };
    },
  };
  return renderer;
}

function assertSuccessInvariants(outcome, sink) {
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
  const tokens = outcome.logLine.split(' ');
  assert.equal(tokens[0], MOUNT_TIMING_LOG_PREFIX);
  assert.deepEqual(
    tokens.slice(1).map((t) => {
      const eq = t.indexOf('=');
      return eq < 0 ? t : t.slice(0, eq);
    }),
    SUCCESS_KEY_ORDER,
    'M450 must keep the M431 fixed success log key order',
  );
  assert.equal(outcome.record.ok, true);
  assert.equal(outcome.record.status, 'ok');
  assert.equal(outcome.record.measured, true);
  assert.equal(outcome.record.syncMsMeasured, true);
  assert.equal(outcome.record.error, null);
}

function assertFailureInvariants(outcome, sink, expected = {}) {
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.schemaVersion, WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION);
  assert.equal(outcome.evidenceLayer, WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER);
  assert.equal(outcome.error.code, expected.code);
  if (expected.field !== undefined) assert.equal(outcome.error.field, expected.field);
  if (expected.stage !== undefined) assert.equal(outcome.error.stage, expected.stage);
  assert.equal(outcome.result, undefined);
  assert.ok(outcome.logLine.startsWith(`${MOUNT_TIMING_LOG_PREFIX} mount failed `));
  assert.ok(!outcome.logLine.includes('\n'));
  assert.equal(/\bsyncMs=/.test(outcome.logLine), false, 'failure line must not print syncMs=');
  assert.equal(/\bframeMs=/.test(outcome.logLine), false, 'failure line must not print frameMs=');
  assert.equal(/(^|\s)ok(=|\s|$)/.test(outcome.logLine), false, 'failure line must not print ok');
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0], outcome.logLine);
  const record = outcome.record;
  assert.equal(record.ok, false);
  assert.equal(record.status, 'failed');
  assert.equal(record.measured, false);
  assert.equal(record.syncMs, null);
  assert.equal(record.syncMsMeasured, false);
  assert.equal(record.frameMs, null);
  assert.equal(record.frameMsStatus, FRAME_MS_STATUS.NOT_MEASURED);
  assert.equal(record.frameMsMeasured, false);
  assert.equal(record.renderer, RENDERER_STATUS.NOT_WIRED);
  assert.equal(record.fieldStatus.frameMs, 'not-measured');
  assert.equal(record.logLine, outcome.logLine);
  assert.ok(outcome.error.message.length > 0);
}

test('M450 timing constants and source guard: measured statuses exist, module stays zero-node: pure JS LF', () => {
  assert.equal(WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION, 'audit-wx-engine-mount-timing/1');
  assert.equal(FRAME_MS_STATUS.MEASURED, 'measured');
  assert.equal(FRAME_MS_STATUS.NOT_MEASURED, 'not-measured');
  assert.equal(RENDERER_STATUS.WIRED, 'wired');
  assert.equal(RENDERER_STATUS.NOT_WIRED, 'not-wired');
  assert.ok(Object.isFrozen(FRAME_MS_STATUS));
  assert.ok(Object.isFrozen(RENDERER_STATUS));
  // Existing M431 error codes stay the only failure codes (no new renderer code injected).
  assert.equal(CODES.INVALID_OPTIONS, 'WX_MOUNT_TIMING_INVALID_OPTIONS');
  assert.equal(CODES.MOUNT_FAILED, 'WX_MOUNT_TIMING_MOUNT_FAILED');
  assert.equal(CODES.ASYNC_MOUNT_UNSUPPORTED, 'WX_MOUNT_TIMING_ASYNC_MOUNT_UNSUPPORTED');

  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'source must not import node: modules');
  assert.equal(/\bimport\s*\(\s*['"]node:/.test(source), false, 'source must not dynamic-import node: modules');
  assert.equal(/\brequire\s*\(\s*['"]node:/.test(source), false, 'source must not require node: modules');
  assert.equal(/\bnew Function\s*\(/.test(source), false, 'source must not use new Function');
  assert.equal(/\beval\s*\(/.test(source), false, 'source must not use eval');
  assert.equal(source.includes('\r'), false, 'source must stay LF');
});

test('M450 fake renderer + fake clock measures exact frameMs with same injected clock, mounts before render, ignores renderer self-report', () => {
  const clock = sequenceClock([10, 10.5, 12.5, 15, 16, 19]);
  const sink = makeLogSink();
  const order = [];
  const rendererCalls = [];
  const renderer = {
    renderFrame(...args) {
      order.push('renderFrame');
      rendererCalls.push({ args, receiver: this });
      // Renderer self-reported timing must never be trusted for the M431 record.
      return { frameMs: 999.5, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' };
    },
  };
  let mountResult;
  const outcome = withMountTiming({
    gameId: 'boxhead',
    clock,
    log: sink,
    renderer,
    mount(timer) {
      order.push('mount');
      const stageReturn = timer.stage('normalize', () => {
        order.push('normalize');
        return 'normalized';
      });
      assert.equal(stageReturn, 'normalized');
      mountResult = { mounted: true };
      return mountResult;
    },
  });

  assertSuccessInvariants(outcome, sink);
  assert.deepEqual(order, ['mount', 'normalize', 'renderFrame'], 'renderFrame must run after mount returns');
  assert.deepEqual(clock.calls, [10, 10.5, 12.5, 15, 16, 19]);
  assert.equal(clock.remaining(), 0);
  assert.equal(rendererCalls.length, 1);
  assert.equal(rendererCalls[0].receiver, renderer, 'renderFrame must be called with renderer as this');
  assert.equal(rendererCalls[0].args.length, 1);
  assert.equal(rendererCalls[0].args[0], 'mount-first-frame');

  const r = outcome.record;
  assert.deepEqual(outcome.result, mountResult);
  assert.equal(r.gameId, 'boxhead');
  assert.equal(r.gen, null);
  assert.equal(r.clock, 'injected');
  assert.equal(r.syncMs, 5, 'syncMs stays t0 -> mount return (10 -> 15)');
  assert.equal(r.normalizeMs, 2);
  assert.equal(r.frameMs, 3, 'frameMs = 19 - 16 from the same injected clock, not the renderer summary');
  assert.equal(r.frameMsStatus, 'measured');
  assert.equal(r.frameMsMeasured, true);
  assert.equal(r.renderer, 'wired');
  assert.equal(r.fieldStatus.syncMs, 'measured');
  assert.equal(r.fieldStatus.frameMs, 'measured');
  assert.equal(r.fieldStatus.normalizeMs, 'measured');
  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=boxhead syncMs=5 frameMs=3 frameMsStatus=measured gen=null normalizeMs=2 templateCompileMs=null templatesCompiled=null templatesReused=null kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=null templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected',
  );
  assert.equal(outcome.logged, true);
});

test('M450 frameMs rounds to 6 decimals and a measured zero frame is preserved (never null, never fabricated)', () => {
  {
    const clock = sequenceClock([0, 0, 2, 3.2345678]);
    const sink = makeLogSink();
    const renderer = makeFakeRenderer();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer,
      mount() { return 'ok'; },
    });
    assertSuccessInvariants(outcome, sink);
    assert.equal(clock.remaining(), 0);
    assert.equal(outcome.record.syncMs, 0);
    assert.equal(outcome.record.frameMs, 1.234568);
    assert.equal(outcome.record.frameMsStatus, 'measured');
    assert.equal(outcome.record.frameMsMeasured, true);
    assert.equal(outcome.record.renderer, 'wired');
    assert.ok(outcome.logLine.includes(' syncMs=0 frameMs=1.234568 frameMsStatus=measured '));
    assert.equal(renderer.calls.length, 1);
  }
  {
    const clock = sequenceClock([5, 5, 5, 5]);
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer: makeFakeRenderer(),
      mount() { return undefined; },
    });
    assertSuccessInvariants(outcome, sink);
    assert.equal(outcome.record.frameMs, 0, 'measured zero delta is a real measured value');
    assert.equal(outcome.record.frameMsStatus, 'measured');
    assert.equal(outcome.record.frameMsMeasured, true);
    assert.equal(outcome.record.renderer, 'wired');
    assert.equal(outcome.record.fieldStatus.frameMs, 'measured');
    assert.ok(outcome.logLine.includes(' syncMs=0 frameMs=0 frameMsStatus=measured '));
    assert.equal(outcome.logLine.includes('frameMs=null'), false);
  }
});

test('M450 renderer.renderFrame throwing fails closed with MOUNT_FAILED(renderer), drops result, never prints syncMs/frameMs/ok', () => {
  const clock = sequenceClock([10, 12, 15]);
  const sink = makeLogSink();
  const renderer = makeFakeRenderer({ throwError: new Error('renderer boom') });
  let mountCalled = 0;
  const outcome = withMountTiming({
    gameId: 'boxhead',
    clock,
    log: sink,
    renderer,
    mount() {
      mountCalled += 1;
      return { mustNotLeak: true };
    },
  });

  assert.equal(mountCalled, 1);
  assert.equal(renderer.calls.length, 1);
  assert.equal(clock.remaining(), 0, 'frame:end clock must not be read after renderFrame throws');
  assertFailureInvariants(outcome, sink, { code: CODES.MOUNT_FAILED, field: 'renderer', stage: null });
  assert.ok(outcome.error.message.includes('renderer.renderFrame threw: renderer boom'));
  assert.equal(
    outcome.logLine,
    `[audit-wx-engine] mount failed game=boxhead code=${CODES.MOUNT_FAILED} stage=null message=${JSON.stringify('renderer.renderFrame threw: renderer boom')}`,
  );
  assert.equal(outcome.logLine.includes('mustNotLeak'), false);
});

test('M450 missing renderer (undefined/null/absent property) keeps frameMs null/not-measured/not-wired and legacy log line byte-identical', () => {
  const legacyLogLine = '[audit-wx-engine] mount game=boxhead syncMs=3 frameMs=null frameMsStatus=not-measured gen=null normalizeMs=null templateCompileMs=null templatesCompiled=null templatesReused=null kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=null templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected';
  const variants = [
    ['absent', {}],
    ['explicit undefined', { renderer: undefined }],
    ['explicit null', { renderer: null }],
  ];
  for (const [label, extra] of variants) {
    const clock = sequenceClock([10, 13]);
    const sink = makeLogSink();
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      mount() { return 'mounted'; },
      ...extra,
    });
    assertSuccessInvariants(outcome, sink);
    assert.equal(clock.remaining(), 0, `${label}: no extra clock reads`);
    assert.equal(outcome.record.frameMs, null, label);
    assert.equal(outcome.record.frameMsStatus, 'not-measured', label);
    assert.equal(outcome.record.frameMsMeasured, false, label);
    assert.equal(outcome.record.renderer, 'not-wired', label);
    assert.equal(outcome.record.fieldStatus.frameMs, 'not-measured', label);
    assert.equal(outcome.record.syncMs, 3, label);
    assert.equal(outcome.logLine, legacyLogLine, `${label}: legacy log line must stay identical`);
  }
});

test('M450 frameMs/frameMsHook override keys and timer.setMetric("frameMs") remain rejected even with a valid renderer', () => {
  for (const [key, value] of [['frameMs', 0], ['frameMs', 12.5], ['frameMsHook', () => 1], ['frameMsHook', null]]) {
    const clock = sequenceClock([]);
    const sink = makeLogSink();
    const renderer = makeFakeRenderer();
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer,
      mount() { mountCalled = true; return 'never'; },
      [key]: value,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.code, CODES.INVALID_OPTIONS);
    assert.equal(outcome.error.field, key);
    assert.ok(outcome.error.message.includes(`unknown option "${key}"`));
    assert.equal(mountCalled, false, `${key}: mount must not run`);
    assert.equal(renderer.calls.length, 0, `${key}: renderFrame must not run`);
    assert.equal(clock.calls.length, 0, `${key}: clock must not be read`);
    assertFailureInvariants(outcome, sink, { code: CODES.INVALID_OPTIONS, field: key, stage: null });
  }

  for (const metric of ['frameMs', 'renderer']) {
    const clock = sequenceClock([0, 1]);
    const sink = makeLogSink();
    const renderer = makeFakeRenderer();
    let swallowed = null;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer,
      mount(timer) {
        try {
          timer.setMetric(metric, metric === 'frameMs' ? 1 : 'wired');
        } catch (e) {
          swallowed = e;
        }
        return 'done';
      },
    });
    assert.ok(swallowed);
    assert.equal(swallowed.code, CODES.UNKNOWN_METRIC);
    assert.equal(renderer.calls.length, 0, `${metric}: renderFrame must not run after metric misuse`);
    assertFailureInvariants(outcome, sink, { code: CODES.UNKNOWN_METRIC, field: metric, stage: null });
  }
});

test('M450 invalid renderer option shapes and throwing renderFrame getter fail closed before clock or mount', () => {
  const badRenderers = [[], 'renderer', 42, true, {}, { renderFrame: 'not-a-function' }, { renderFrame: null }, { renderFrame: 7 }];
  for (const bad of badRenderers) {
    const sink = makeLogSink();
    const clock = sequenceClock([]);
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer: bad,
      mount() { mountCalled = true; return 'never'; },
    });
    assert.equal(mountCalled, false, `renderer ${String(bad)}: mount must not run`);
    assert.equal(clock.calls.length, 0, `renderer ${String(bad)}: clock must not be read`);
    assertFailureInvariants(outcome, sink, { code: CODES.INVALID_OPTIONS, field: 'renderer', stage: null });
    assert.ok(outcome.error.message.includes('options.renderer'));
    assert.equal(outcome.logged, true);
    assert.ok(outcome.logLine.startsWith(`[audit-wx-engine] mount failed game=boxhead code=${CODES.INVALID_OPTIONS} stage=null `));
  }
  {
    const sink = makeLogSink();
    const clock = sequenceClock([]);
    const throwingRenderer = {};
    Object.defineProperty(throwingRenderer, 'renderFrame', {
      enumerable: true,
      get() { throw new Error('renderFrame getter exploded'); },
    });
    let mountCalled = false;
    const outcome = withMountTiming({
      gameId: 'boxhead',
      clock,
      log: sink,
      renderer: throwingRenderer,
      mount() { mountCalled = true; return 'never'; },
    });
    assert.equal(mountCalled, false);
    assert.equal(clock.calls.length, 0);
    assertFailureInvariants(outcome, sink, { code: CODES.INVALID_OPTIONS, field: 'renderer', stage: null });
    assert.ok(outcome.error.message.includes('renderFrame getter exploded'));
  }
});

test('M450 renderer.renderFrame returning a thenable fails closed as async unsupported and suppresses rejection', async () => {
  const clock = sequenceClock([0, 1, 2]);
  const sink = makeLogSink();
  const renderer = makeFakeRenderer({ thenable: Promise.reject(new Error('late frame rejection')) });
  const outcome = withMountTiming({
    gameId: 'boxhead',
    clock,
    log: sink,
    renderer,
    mount() { return 'mounted'; },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assertFailureInvariants(outcome, sink, { code: CODES.ASYNC_MOUNT_UNSUPPORTED, field: 'renderer', stage: null });
  assert.ok(outcome.error.message.includes('renderer.renderFrame returned a thenable'));
  assert.equal(renderer.calls.length, 1);
});

test('M450 clock failures around renderFrame fail closed with existing clock error codes and null frameMs', () => {
  {
    // frame:end goes backwards relative to frame:start -> non-monotonic.
    const clock = sequenceClock([10, 12, 20, 19]);
    const sink = makeLogSink();
    const renderer = makeFakeRenderer();
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, renderer, mount() { return 'm'; } });
    assertFailureInvariants(outcome, sink, { code: CODES.CLOCK_NON_MONOTONIC, field: 'clock', stage: null });
    assert.equal(renderer.calls.length, 1, 'frame:start was read and renderFrame ran before frame:end went backwards');
    assert.equal(clock.remaining(), 0);
  }
  {
    const clock = sequenceClock([0, 1, 2, Number.NaN]);
    const sink = makeLogSink();
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, renderer: makeFakeRenderer(), mount() { return 'm'; } });
    assertFailureInvariants(outcome, sink, { code: CODES.INVALID_CLOCK_VALUE, field: 'clock', stage: null });
  }
  {
    const clock = sequenceClock([0, 1, 2, new Error('frame clock dead')]);
    const sink = makeLogSink();
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, renderer: makeFakeRenderer(), mount() { return 'm'; } });
    assertFailureInvariants(outcome, sink, { code: CODES.CLOCK_FAILED, field: 'clock', stage: null });
    assert.ok(outcome.error.message.includes('frame clock dead'));
  }
  {
    const clock = sequenceClock([0, 1, new Error('frame start dead')]);
    const sink = makeLogSink();
    const renderer = makeFakeRenderer();
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, renderer, mount() { return 'm'; } });
    assertFailureInvariants(outcome, sink, { code: CODES.CLOCK_FAILED, field: 'clock', stage: null });
    assert.equal(renderer.calls.length, 0, 'renderFrame must not run when frame:start clock read fails');
  }
  {
    // Finite-looking huge delta overflows round6 -> INVALID_CLOCK_VALUE, never Infinity.
    const clock = sequenceClock([0, 1, 2, 1e303]);
    const sink = makeLogSink();
    const outcome = withMountTiming({ gameId: 'boxhead', clock, log: sink, renderer: makeFakeRenderer(), mount() { return 'm'; } });
    assertFailureInvariants(outcome, sink, { code: CODES.INVALID_CLOCK_VALUE, field: 'clock', stage: null });
    assert.equal(outcome.logLine.includes('Infinity'), false);
  }
});

test('M450 wrapMount binds renderer, applies renderer overrides (including null rewire-off) and rejects invalid override renderer', () => {
  const rendererA = makeFakeRenderer();
  const rendererB = makeFakeRenderer();
  const sinkA = makeLogSink();
  const wrapped = wrapMount(
    (timer) => {
      timer.stage('kernelMount', () => 'km');
      return 'mounted';
    },
    {
      gameId: 'clash-royale',
      clock: sequenceClock([0, 1, 2, 4, 5, 8]),
      log: sinkA,
      renderer: rendererA,
    },
  );
  const outcome1 = wrapped();
  assertSuccessInvariants(outcome1, sinkA);
  assert.equal(outcome1.record.syncMs, 4);
  assert.equal(outcome1.record.kernelMountMs, 1);
  assert.equal(outcome1.record.frameMs, 3);
  assert.equal(outcome1.record.frameMsStatus, 'measured');
  assert.equal(outcome1.record.frameMsMeasured, true);
  assert.equal(outcome1.record.renderer, 'wired');
  assert.equal(rendererA.calls.length, 1);
  assert.equal(rendererB.calls.length, 0);
  assert.ok(outcome1.logLine.includes(' frameMs=3 frameMsStatus=measured '));

  const sinkB = makeLogSink();
  const outcome2 = wrapped({
    clock: sequenceClock([10, 11, 12, 15, 16, 19]),
    log: sinkB,
    renderer: rendererB,
  });
  assertSuccessInvariants(outcome2, sinkB);
  assert.equal(outcome2.record.syncMs, 5);
  assert.equal(outcome2.record.kernelMountMs, 1);
  assert.equal(outcome2.record.frameMs, 3);
  assert.equal(outcome2.record.renderer, 'wired');
  assert.equal(rendererA.calls.length, 1, 'bound renderer must not be called when overridden');
  assert.equal(rendererB.calls.length, 1);
  assert.equal(sinkA.lines.length, 1);

  const sinkOff = makeLogSink();
  const outcome3 = wrapped({ clock: sequenceClock([20, 21, 22, 24]), log: sinkOff, renderer: null });
  assertSuccessInvariants(outcome3, sinkOff);
  assert.equal(outcome3.record.syncMs, 4);
  assert.equal(outcome3.record.frameMs, null);
  assert.equal(outcome3.record.frameMsStatus, 'not-measured');
  assert.equal(outcome3.record.renderer, 'not-wired');
  assert.equal(rendererA.calls.length, 1);
  assert.equal(rendererB.calls.length, 1);

  const sinkBad = makeLogSink();
  const outcome4 = wrapped({ clock: sequenceClock([]), log: sinkBad, renderer: { renderFrame: 'nope' } });
  assertFailureInvariants(outcome4, sinkBad, { code: CODES.INVALID_OPTIONS, field: 'renderer', stage: null });
});

test('M450 non-object renderer primitives and throwing accessors on the options object fail closed without uncontrolled throws', () => {
  const hostile = {
    gameId: 'boxhead',
    clock: sequenceClock([]),
    log: makeLogSink(),
    mount() { return 'never'; },
  };
  Object.defineProperty(hostile, 'renderer', {
    enumerable: true,
    get() { throw new Error('renderer option getter exploded'); },
  });
  let outcome;
  assert.doesNotThrow(() => {
    outcome = withMountTiming(hostile);
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.ok(outcome.record === null || (outcome.record.ok === false && outcome.record.frameMs === null));
  assert.ok(outcome.error && typeof outcome.error.code === 'string');
  assert.ok(!outcome.logLine.includes('syncMs='));
  assert.ok(!outcome.logLine.includes('frameMs='));
});
