// M444: wx engine mount timing wiring test (pure Node, no simulator/browser).
// Covers: engine-entry re-exports M431 withMountTiming/wrapMount + constants and
// stays zero-node:/ES2018 bundle compatible; the real engine bundle loaded in a
// vm exposes the mount timing API; build-wx generated subpackage game.js factory
// (with engine bundle) exposes timed mount entries (mount/createGame) that call
// withMountTiming({ gameId, ... }) with fake clock/log, emit the stable
// '[audit-wx-engine] mount game=<id> syncMs=... frameMs=null ...' line to console,
// keep frameMs null (no renderer wired); missing/abnormal timing API, throwing or
// malformed withMountTiming results and invalid options fail closed with ok:false
// and a mount failed line (never a misleading ok line); without an engine bundle
// the subpackage entry stays byte-identical to M288/M425.
// M450 additions: engine-entry also passes through M442 wx-mount-renderer exports
// and RENDERER_STATUS; generated factory mount/createGame/overrides accept an
// optional renderer forwarded to withMountTiming (measured frameMs/wired accepted
// with consistent log line), while forged/inconsistent frameMs records and
// frameMs/frameMsHook override keys stay fail-closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { bundleEngine } from '../../tools/wx-build/engine-bundle.mjs';
import { buildWxPackage } from '../../tools/wx-build/build-wx.mjs';
import * as engineEntry from '../../tools/wx-build/engine-entry.mjs';
import * as mountTiming from '../../src/platform/wx/wx-engine-mount-timing.mjs';
import * as mountRenderer from '../../src/platform/wx/wx-mount-renderer.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_ENTRY_PATH = path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs');
const MOUNT_TIMING_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-engine-mount-timing.mjs');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';
const MOUNT_TIMING_REL = 'src/platform/wx/wx-engine-mount-timing.mjs';
const SUBPACKAGE_ENGINE_REQUIRE = '../../shared/audit-engine.js';

const MOUNT_TIMING_EXPORT_NAMES = [
  'withMountTiming',
  'wrapMount',
  'WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION',
  'WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER',
  'MOUNT_TIMING_LOG_PREFIX',
  'FRAME_MS_STATUS',
  'RENDERER_STATUS',
  'WASM_COMPILE_TRACE_STATUS',
  'MOUNT_TIMING_STAGES',
  'MOUNT_TIMING_MS_FIELDS',
  'MOUNT_TIMING_COUNT_FIELDS',
  'MOUNT_TIMING_OPTIONAL_FIELDS',
  'WX_MOUNT_TIMING_ERROR_CODES',
  'WxEngineMountTimingError',
];

const MOUNT_RENDERER_EXPORT_NAMES = [
  'WX_MOUNT_RENDERER_SCHEMA_VERSION',
  'WX_MOUNT_RENDERER_EVIDENCE_LAYER',
  'WX_MOUNT_RENDERER_BACKEND',
  'WX_MOUNT_RENDERER_ERROR_CODES',
  'WxMountRendererError',
  'createWxMountRenderer',
  'inspectWxDrawPlan',
  'freshWxFrameRecord',
];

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

function staticImportSpecifiers(source) {
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const specs = [];
  for (const node of ast.body) {
    if (
      (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration')
      && node.source
      && typeof node.source.value === 'string'
    ) {
      specs.push(node.source.value);
    }
  }
  return specs;
}

function parseScriptKinds(code, label, { es5Only = false } = {}) {
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  if (es5Only) {
    assert.doesNotThrow(() => parse(code, { ecmaVersion: 5, sourceType: 'script' }), `${label}: must stay ES5-compatible`);
  }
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

function sequenceClock(values) {
  let index = 0;
  const calls = [];
  return {
    now() {
      if (index >= values.length) throw new Error(`fake clock exhausted at reading ${index + 1}`);
      const value = values[index];
      index += 1;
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

function createConsoleCapture() {
  const events = [];
  return {
    events,
    console: {
      log(...args) { events.push({ level: 'log', text: args.map(String).join(' ') }); },
      error(...args) { events.push({ level: 'error', text: args.map(String).join(' ') }); },
    },
  };
}

function loadBundleExports(bundleSrc) {
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(bundleSrc, sandbox, { filename: 'shared/audit-engine.js' });
  return sandbox.module.exports;
}

function loadSubpackageModule(subSrc, requireImpl, consoleObj) {
  const requested = [];
  const sandbox = {
    module: { exports: {} },
    exports: {},
    require(id) {
      requested.push(id);
      return requireImpl(id);
    },
  };
  if (consoleObj === null) sandbox.console = undefined;
  else if (consoleObj !== undefined) sandbox.console = consoleObj;
  vm.createContext(sandbox);
  vm.runInContext(subSrc, sandbox, { filename: 'games/audit-smoke/game.js' });
  return { requested, factory: sandbox.module.exports, sandbox };
}

let realFixtureCache = null;
function getRealSubpackageFixture() {
  if (realFixtureCache) return realFixtureCache;
  withTempDir('audit-wx-mount-wiring-', (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/real',
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const bundleSrc = fs.readFileSync(path.join(built.outDir, 'shared', 'audit-engine.js'), 'utf8');
    realFixtureCache = {
      gate: built.gate,
      buildInfo: built.buildInfo,
      bundleSrc,
      launcherSrc: fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8'),
      subpackageSrc: fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'game.js'), 'utf8'),
      engineExports: loadBundleExports(bundleSrc),
    };
  });
  return realFixtureCache;
}

function assertNoMisleadingOk(events, outcome, label) {
  const joined = events.map((e) => e.text).join('\n');
  assert.equal(outcome.ok, false, `${label}: outcome must be ok:false`);
  assert.equal(outcome.status, 'failed', `${label}: outcome status must be failed`);
  assert.ok(
    outcome.record === null
      || (typeof outcome.record === 'object' && outcome.record.ok === false && outcome.record.status === 'failed' && outcome.record.syncMs === null && outcome.record.frameMs === null),
    `${label}: failure outcome must not carry a successful record`,
  );
  assert.equal(outcome.result, undefined, `${label}: failure outcome must not carry a result`);
  assert.ok(!joined.includes('[audit-wx-engine] mount game='), `${label}: must not emit a success-shaped mount line (${joined})`);
  assert.ok(!joined.includes('syncMs='), `${label}: failure must not print syncMs= (${joined})`);
  assert.ok(!joined.includes('frameMs='), `${label}: failure must not print frameMs= (${joined})`);
  assert.ok(!/\bok\b/i.test(joined), `${label}: failure output must not contain a misleading ok token (${joined})`);
}

test('M444 engine-entry re-exports the M431 mount timing API and stays zero-node:/bundle-safe', () => {
  for (const name of MOUNT_TIMING_EXPORT_NAMES) {
    assert.ok(Object.prototype.hasOwnProperty.call(engineEntry, name), `engine-entry must export ${name}`);
    assert.equal(engineEntry[name], mountTiming[name], `engine-entry ${name} must be the M431 binding`);
  }
  assert.equal(engineEntry.WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION, 'audit-wx-engine-mount-timing/1');
  assert.equal(engineEntry.MOUNT_TIMING_LOG_PREFIX, '[audit-wx-engine]');
  assert.equal(typeof engineEntry.withMountTiming, 'function');
  assert.equal(typeof engineEntry.wrapMount, 'function');
  assert.equal(engineEntry.mountTiming.withMountTiming, mountTiming.withMountTiming);
  assert.equal(engineEntry.mountTiming.wrapMount, mountTiming.wrapMount);
  assert.equal(engineEntry.RENDERER_STATUS.WIRED, 'wired');
  assert.equal(engineEntry.FRAME_MS_STATUS.MEASURED, 'measured');
  for (const name of MOUNT_RENDERER_EXPORT_NAMES) {
    assert.ok(Object.prototype.hasOwnProperty.call(engineEntry, name), `M450: engine-entry must pass through ${name}`);
    assert.equal(engineEntry[name], mountRenderer[name], `M450: engine-entry ${name} must be the M442 binding`);
    assert.equal(engineEntry.mountRenderer[name], mountRenderer[name], `M450: mountRenderer namespace must expose ${name}`);
  }
  assert.equal(engineEntry.mountRenderer.createWxMountRenderer, mountRenderer.createWxMountRenderer);

  const entrySrc = fs.readFileSync(ENGINE_ENTRY_PATH, 'utf8');
  const timingSrc = fs.readFileSync(MOUNT_TIMING_PATH, 'utf8');
  const entryImports = staticImportSpecifiers(entrySrc);
  assert.ok(entryImports.includes('../../src/platform/wx/wx-engine-mount-timing.mjs'), 'engine-entry must import the mount timing module');
  assert.ok(entryImports.every((s) => s.startsWith('./') || s.startsWith('../')), 'engine-entry imports must stay relative (no node:/bare specifiers)');
  assert.ok(!entryImports.some((s) => s.startsWith('node:')), 'engine-entry must have zero node: imports');
  assert.deepEqual(staticImportSpecifiers(timingSrc), [], 'wx-engine-mount-timing must have zero imports (pure JS)');
  assert.deepEqual(scanSourceText(entrySrc, 'tools/wx-build/engine-entry.mjs'), [], 'engine-entry must satisfy wx source scan');
  assert.deepEqual(scanSourceText(timingSrc, MOUNT_TIMING_REL), [], 'mount timing module must satisfy wx source scan');

  const bundle = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  assert.ok(bundle.modules.some((m) => m.path === MOUNT_TIMING_REL), 'real engine bundle must include the M431 mount timing module');
  parseScriptKinds(bundle.code, 'real engine bundle');
  const ex = loadBundleExports(bundle.code);
  for (const name of MOUNT_TIMING_EXPORT_NAMES) {
    assert.ok(Object.prototype.hasOwnProperty.call(ex, name), `bundle export missing: ${name}`);
  }
  assert.equal(ex.WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION, mountTiming.WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION);
  assert.equal(ex.MOUNT_TIMING_LOG_PREFIX, mountTiming.MOUNT_TIMING_LOG_PREFIX);
  assert.equal(ex.FRAME_MS_STATUS.NOT_MEASURED, 'not-measured');
  assert.equal(ex.FRAME_MS_STATUS.MEASURED, 'measured');
  assert.equal(ex.RENDERER_STATUS.NOT_WIRED, 'not-wired');
  assert.equal(ex.RENDERER_STATUS.WIRED, 'wired');
  assert.equal(typeof ex.withMountTiming, 'function');
  assert.equal(typeof ex.wrapMount, 'function');
  assert.equal(typeof ex.createWxMountRenderer, 'function');
  assert.equal(ex.mountRenderer.createWxMountRenderer, ex.createWxMountRenderer);
  for (const name of MOUNT_RENDERER_EXPORT_NAMES) {
    assert.ok(Object.prototype.hasOwnProperty.call(ex, name), `M450: bundle export missing: ${name}`);
  }
});

test('M444 real engine bundle vm executes withMountTiming/wrapMount with fake clock and frameMs null', () => {
  const ex = getRealSubpackageFixture().engineExports;
  const sink = makeLogSink();
  const outcome = ex.withMountTiming({
    gameId: 'boxhead',
    clock: sequenceClock([0, 1, 3, 10]),
    log: sink,
    mount(timer) {
      timer.stage('normalize', () => 'normalized');
      return 'mounted-result';
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.result, 'mounted-result');
  assert.equal(outcome.record.gameId, 'boxhead');
  assert.equal(outcome.record.syncMs, 10);
  assert.equal(outcome.record.normalizeMs, 2);
  assert.equal(outcome.record.frameMs, null);
  assert.equal(outcome.record.frameMsStatus, 'not-measured');
  assert.equal(outcome.record.frameMsMeasured, false);
  assert.equal(outcome.record.renderer, 'not-wired');
  assert.equal(outcome.record.clock, 'injected');
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0], outcome.logLine);
  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=boxhead syncMs=10 frameMs=null frameMsStatus=not-measured gen=null normalizeMs=2 templateCompileMs=null templatesCompiled=null templatesReused=null kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=null templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected',
  );

  const sink2 = makeLogSink();
  const wrapped = ex.wrapMount(
    (timer) => {
      timer.stage('fontOpen', () => 'font');
      return 42;
    },
    { gameId: 'boxhead', clock: sequenceClock([0, 2, 5, 9]), log: sink2 },
  );
  const wrappedOutcome = wrapped();
  assert.equal(wrappedOutcome.ok, true);
  assert.equal(wrappedOutcome.result, 42);
  assert.equal(wrappedOutcome.record.syncMs, 9);
  assert.equal(wrappedOutcome.record.fontOpenMs, 3);
  assert.equal(wrappedOutcome.record.frameMs, null);
  assert.equal(sink2.lines.length, 1);
  assert.ok(sink2.lines[0].startsWith('[audit-wx-engine] mount game=boxhead syncMs=9 frameMs=null frameMsStatus=not-measured '));
});

test('M444 generated subpackage factory uses the shared bundle withMountTiming and logs syncMs/stage line', () => {
  const fixture = getRealSubpackageFixture();
  const subSrc = fixture.subpackageSrc;
  assert.ok(subSrc.includes("require('../../shared/audit-engine.js')"), 'subpackage entry must keep the M425 literal require');
  assert.ok(subSrc.includes('withMountTiming'), 'subpackage entry must reference withMountTiming');
  assert.ok(!subSrc.includes('App('), 'subpackage entry must not use mini-program App()');
  parseScriptKinds(subSrc, 'games/audit-smoke/game.js', { es5Only: true });

  const capture = createConsoleCapture();
  const { requested, factory } = loadSubpackageModule(subSrc, (id) => {
    assert.equal(id, SUBPACKAGE_ENGINE_REQUIRE);
    return fixture.engineExports;
  }, capture.console);
  assert.deepEqual(requested, [], 'engine require must stay lazy at module top level');
  const sub = factory();
  assert.deepEqual(requested, [SUBPACKAGE_ENGINE_REQUIRE]);
  assert.equal(sub.gameId, 'audit-smoke');
  assert.equal(sub.engine, fixture.engineExports);
  assert.equal(typeof sub.mount, 'function');
  assert.equal(typeof sub.createGame, 'function');

  const sink = makeLogSink();
  const outcome = sub.mount((timer) => {
    timer.stage('normalize', () => ({ normalized: true }));
    timer.stage('templateCompile', () => {
      timer.setMetric('templatesCompiled', 2);
      timer.setMetric('templatesReused', 1);
      timer.setMetric('boxes', 7);
      return 'compiled';
    });
    return { mounted: true };
  }, { clock: sequenceClock([100, 110, 112, 115, 119.5, 130]), log: sink });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.schemaVersion, mountTiming.WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION);
  assert.equal(outcome.error, null);
  const record = outcome.record;
  assert.equal(record.gameId, 'audit-smoke');
  assert.equal(record.syncMs, 30);
  assert.equal(record.normalizeMs, 2);
  assert.equal(record.templateCompileMs, 4.5);
  assert.equal(record.templatesCompiled, 2);
  assert.equal(record.templatesReused, 1);
  assert.equal(record.boxes, 7);
  assert.equal(record.kernelMountMs, null);
  assert.equal(record.fontOpenMs, null);
  assert.equal(record.frameMs, null);
  assert.equal(record.frameMsStatus, 'not-measured');
  assert.equal(record.frameMsMeasured, false);
  assert.equal(record.renderer, 'not-wired');
  assert.equal(record.clock, 'injected');
  assert.deepEqual([...record.measuredFields], ['normalizeMs', 'templateCompileMs', 'templatesCompiled', 'templatesReused', 'boxes']);
  for (const field of ['kernelMountMs', 'auditStepCount', 'fontOpenMs', 'templateCacheKey', 'wasmCompileTrace']) {
    assert.ok([...record.unmeasuredFields].includes(field), `unmeasuredFields must include ${field}`);
  }
  assert.deepEqual(outcome.result, { mounted: true });
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0], outcome.logLine);
  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=audit-smoke syncMs=30 frameMs=null frameMsStatus=not-measured gen=null normalizeMs=2 templateCompileMs=4.5 templatesCompiled=2 templatesReused=1 kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=7 templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected',
  );
  assert.ok(!outcome.logLine.includes('frameMs=0'), 'frameMs must never be fabricated as 0');
  assert.deepEqual(capture.events, [], 'custom log option must not double-log to console');

  // Default routing (no log option): success line goes to console.log, never console.error.
  const defaultOutcome = sub.mount(() => 'default-log-result');
  assert.equal(defaultOutcome.ok, true);
  assert.equal(defaultOutcome.record.frameMs, null);
  assert.ok(['performance', 'date'].includes(defaultOutcome.record.clock));
  assert.equal(defaultOutcome.logged, true);
  const logEvents = capture.events.filter((e) => e.level === 'log');
  const errorEvents = capture.events.filter((e) => e.level === 'error');
  assert.equal(logEvents.length, 1);
  assert.equal(errorEvents.length, 0);
  assert.equal(logEvents[0].text, defaultOutcome.logLine);
  assert.match(logEvents[0].text, /^\[audit-wx-engine\] mount game=audit-smoke syncMs=\d+(?:\.\d+)? frameMs=null frameMsStatus=not-measured /);
});

test('M444 createGame and factory options bind gen/clock/log/compileTrace and allow per-call overrides', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);

  const traceCalls = [];
  const sink = makeLogSink();
  const sub = factory();
  const game = sub.createGame({
    gen: 3,
    clock: sequenceClock([0, 2, 4, 10]),
    log: sink,
    compileTrace(ctx) {
      traceCalls.push({ ...ctx });
      return { compiledFunctions: 5, compiledBytes: 256 };
    },
  });
  assert.equal(game.gameId, 'audit-smoke');
  assert.equal(game.engine, fixture.engineExports);
  const outcome = game.mount((timer) => {
    timer.stage('kernelMount', () => 'km');
    timer.setMetric('auditStepCount', 4);
    return 'mounted';
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.gameId, 'audit-smoke');
  assert.equal(outcome.record.gen, 3);
  assert.equal(outcome.record.syncMs, 10);
  assert.equal(outcome.record.kernelMountMs, 2);
  assert.equal(outcome.record.auditStepCount, 4);
  assert.equal(outcome.record.frameMs, null);
  assert.equal(outcome.record.wasmCompileTraceStatus, 'measured');
  assert.deepEqual({ ...outcome.record.wasmCompileTrace }, { compiledFunctions: 5, compiledBytes: 256 });
  assert.deepEqual(traceCalls, [{ gameId: 'audit-smoke', gen: 3 }]);
  assert.equal(sink.lines.length, 1);
  assert.ok(outcome.logLine.includes(' gen=3 '));
  assert.ok(outcome.logLine.includes(' kernelMountMs=2 '));
  assert.ok(outcome.logLine.includes(' auditStepCount=4 '));
  assert.ok(outcome.logLine.includes(' wasmCompileTraceStatus=measured wasmCompiledFunctions=5 wasmCompiledBytes=256 '));
  assert.equal(outcome.logLine, sink.lines[0]);

  // Per-call overrides win over createGame-bound options (own log sink receives only the new line).
  const sink2 = makeLogSink();
  const outcome2 = game.mount((timer) => {
    timer.stage('fontOpen', () => 'font');
    return 'second';
  }, { gen: 4, clock: sequenceClock([20, 21, 22, 25]), log: sink2 });
  assert.equal(outcome2.ok, true);
  assert.equal(outcome2.record.gen, 4);
  assert.equal(outcome2.record.syncMs, 5);
  assert.equal(outcome2.record.fontOpenMs, 1);
  assert.equal(outcome2.result, 'second');
  assert.equal(sink.lines.length, 1, 'original sink must not receive override call logs');
  assert.equal(sink2.lines.length, 1);
  assert.ok(outcome2.logLine.includes(' gen=4 '));
  assert.ok(outcome2.logLine.includes(' fontOpenMs=1 '));

  // Factory-level timing options act as the default base for api.mount(...).
  const sink3 = makeLogSink();
  const subWithDefaults = factory({ gen: 7, clock: sequenceClock([0, 5]), log: sink3 });
  const outcome3 = subWithDefaults.mount(() => 'factory-default');
  assert.equal(outcome3.ok, true);
  assert.equal(outcome3.record.gen, 7);
  assert.equal(outcome3.record.syncMs, 5);
  assert.equal(outcome3.result, 'factory-default');
  assert.equal(sink3.lines.length, 1);
  assert.ok(outcome3.logLine.includes(' gen=7 '));
});

test('M444 subpackage mount fails closed when the engine bundle lacks a callable withMountTiming', () => {
  const fixture = getRealSubpackageFixture();
  const cases = [
    ['legacy engine without timing API', { marker: 'legacy-engine' }],
    ['non-callable withMountTiming', { withMountTiming: 'not-a-function' }],
    ['null engine exports', null],
  ];
  for (const [label, fakeEngine] of cases) {
    const capture = createConsoleCapture();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fakeEngine, capture.console);
    const sub = factory();
    let mountCalls = 0;
    const outcome = sub.mount(() => {
      mountCalls += 1;
      return 'never';
    });
    assert.equal(mountCalls, 0, `${label}: mount callback must not run without timing API`);
    assertNoMisleadingOk(capture.events, outcome, label);
    assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_UNAVAILABLE', `${label}: error code`);
    assert.equal(outcome.error.field, 'engine');
    assert.equal(capture.events.filter((e) => e.level === 'log').length, 0, `${label}: no success log line`);
    const errorLogs = capture.events.filter((e) => e.level === 'error');
    assert.equal(errorLogs.length, 1, `${label}: expected one mount failed line, got ${JSON.stringify(capture.events)}`);
    assert.match(errorLogs[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_TIMING_UNAVAILABLE stage=null message="/);
    assert.equal(errorLogs[0].text, outcome.logLine);
    assert.equal(outcome.logged, true);
  }

  // A throwing property getter is also fail-closed.
  const throwingEngine = {};
  Object.defineProperty(throwingEngine, 'withMountTiming', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => throwingEngine, capture.console);
  const outcome = factory().mount(() => 'never');
  assertNoMisleadingOk(capture.events, outcome, 'throwing getter');
  assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_UNAVAILABLE');
  assert.ok(outcome.error.message.includes('getter boom'));
  assert.equal(capture.events.filter((e) => e.level === 'error').length, 1);
});

test('M444 subpackage mount fails closed when withMountTiming throws or returns invalid/thenable outcomes', async () => {
  const fixture = getRealSubpackageFixture();
  const throwingCapture = createConsoleCapture();
  const throwing = loadSubpackageModule(
    fixture.subpackageSrc,
    () => ({
      withMountTiming() { throw new Error('timing boom'); },
    }),
    throwingCapture.console,
  ).factory();
  let throwingMountCalls = 0;
  const thrownOutcome = throwing.mount(() => {
    throwingMountCalls += 1;
    return 'never';
  });
  assert.equal(throwingMountCalls, 0);
  assertNoMisleadingOk(throwingCapture.events, thrownOutcome, 'withMountTiming throws');
  assert.equal(thrownOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_FAILED');
  assert.ok(thrownOutcome.error.message.includes('timing boom'));
  assert.equal(throwingCapture.events.filter((e) => e.level === 'error').length, 1);
  assert.match(throwingCapture.events[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_TIMING_FAILED stage=null message="withMountTiming threw: timing boom"$/);

  const invalidCases = [
    ['null result', () => null, 'withMountTiming returned a non-object outcome'],
    ['undefined result', () => undefined, 'withMountTiming returned a non-object outcome'],
    ['number result', () => 42, 'withMountTiming returned a non-object outcome'],
    ['empty object', () => ({}), 'withMountTiming returned an unrecognized outcome'],
    ['ok true without record/logLine', () => ({ ok: true }), 'withMountTiming returned a success outcome without a record/logLine'],
    ['ok true with non-string logLine', () => ({ ok: true, record: {}, logLine: 7 }), 'withMountTiming returned a success outcome without a record/logLine'],
    ['ok true with array record', () => ({ ok: true, record: [], logLine: 'line' }), 'withMountTiming returned a success outcome without a record/logLine'],
    ['ok true with forged frameMs 0', () => ({ ok: true, status: 'ok', record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 0 }, logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=not-measured' }), 'withMountTiming returned an inconsistent success outcome'],
    ['ok true with failed record', () => ({ ok: true, status: 'ok', record: { ok: false, status: 'failed', gameId: 'audit-smoke', syncMs: 5, frameMs: null }, logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=not-measured' }), 'withMountTiming returned an inconsistent success outcome'],
    ['ok true with wrong gameId record', () => ({ ok: true, status: 'ok', record: { ok: true, status: 'ok', gameId: 'other-game', syncMs: 5, frameMs: null }, logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=not-measured' }), 'withMountTiming returned an inconsistent success outcome'],
    ['ok true with non-matching logLine', () => ({ ok: true, status: 'ok', record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: null }, logLine: '[audit-wx-engine] boot prewarm ok' }), 'withMountTiming returned an inconsistent success outcome'],
    ['ok true with NaN syncMs', () => ({ ok: true, status: 'ok', record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: Number.NaN, frameMs: null }, logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=NaN frameMs=null frameMsStatus=not-measured' }), 'withMountTiming returned an inconsistent success outcome'],
    ['ok false without error', () => ({ ok: false, status: 'failed', logLine: 'line' }), 'withMountTiming returned an unrecognized outcome'],
    ['resolved thenable', () => Promise.resolve({ ok: true, record: {}, logLine: 'line' }), 'withMountTiming returned a thenable; wx mount timing is synchronous'],
    ['rejected thenable', () => Promise.reject(new Error('async boom')), 'withMountTiming returned a thenable; wx mount timing is synchronous'],
  ];
  for (const [label, withMountTiming, expectedMessage] of invalidCases) {
    const capture = createConsoleCapture();
    const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => ({ withMountTiming }), capture.console);
    const sub = factory();
    let mountCalls = 0;
    const outcome = sub.mount(() => {
      mountCalls += 1;
      return 'never';
    });
    assert.equal(mountCalls, 0, `${label}: mount callback must not run on malformed timing outcome`);
    assertNoMisleadingOk(capture.events, outcome, label);
    assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', `${label}: error code`);
    assert.equal(outcome.error.message, expectedMessage, `${label}: error message`);
    const errorLogs = capture.events.filter((e) => e.level === 'error');
    assert.equal(errorLogs.length, 1, `${label}: expected one mount failed line, got ${JSON.stringify(capture.events)}`);
    assert.match(errorLogs[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT stage=null message="/);
    assert.equal(capture.events.filter((e) => e.level === 'log').length, 0, `${label}: no success log line`);
  }
  await tick(5);
});

test('M444 subpackage mount rejects invalid/overriding options and non-function mount fail-closed', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);
  const sub = factory();

  const optionCases = [
    ['non-object overrides', 'bad', 'overrides', 'timing overrides must be a plain object, got string'],
    ['gameId override', { gameId: 'other-game' }, 'gameId', null],
    ['unknown option', { bogus: true }, 'bogus', null],
    ['mount override', { mount: () => 1 }, 'mount', null],
  ];
  for (const [label, overrides, field, expectedMessage] of optionCases) {
    const before = capture.events.length;
    let mountCalls = 0;
    const outcome = sub.mount(() => {
      mountCalls += 1;
      return 'never';
    }, overrides);
    assert.equal(mountCalls, 0, `${label}: mount callback must not run`);
    const newEvents = capture.events.slice(before);
    assertNoMisleadingOk(newEvents, outcome, label);
    assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS', `${label}: error code`);
    assert.equal(outcome.error.field, field, `${label}: error field`);
    if (expectedMessage) assert.equal(outcome.error.message, expectedMessage, `${label}: error message`);
    assert.equal(newEvents.filter((e) => e.level === 'error').length, 1, `${label}: expected one mount failed line`);
    assert.equal(newEvents.filter((e) => e.level === 'log').length, 0, `${label}: no success log line`);
    assert.match(newEvents[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS stage=null message="/);
  }

  // createGame(null) / factory(non-object) base options fail closed at mount time.
  const nullGame = sub.createGame(null);
  const nullOutcome = nullGame.mount(() => 'never');
  assert.equal(nullOutcome.ok, false);
  assert.equal(nullOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS');
  assert.equal(nullOutcome.error.field, 'options');
  const badFactory = factory('bad-base');
  const badFactoryOutcome = badFactory.mount(() => 'never');
  assert.equal(badFactoryOutcome.ok, false);
  assert.equal(badFactoryOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS');
  assert.equal(badFactoryOutcome.error.field, 'options');

  // Non-function mountFn with a valid timing API is rejected by M431 withMountTiming.
  const beforeMountType = capture.events.length;
  const invalidMountOutcome = sub.mount('not-a-function', { clock: sequenceClock([0, 1]), log: makeLogSink() });
  assert.equal(invalidMountOutcome.ok, false);
  assert.equal(invalidMountOutcome.status, 'failed');
  assert.equal(invalidMountOutcome.error.code, 'WX_MOUNT_TIMING_INVALID_MOUNT');
  const mountTypeEvents = capture.events.slice(beforeMountType);
  assert.ok(!mountTypeEvents.some((e) => e.text.includes('mount game=')), 'invalid mount must not log a success line');
});

test('M444 real bundle mount callback failure emits only a mount failed line, never ok/syncMs', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);
  const sub = factory();

  const outcome = sub.mount(() => {
    throw new Error('game mount boom');
  }, { clock: sequenceClock([1, 2]) });
  assertNoMisleadingOk(capture.events, outcome, 'mount callback throws');
  assert.equal(outcome.error.code, 'WX_MOUNT_TIMING_MOUNT_FAILED');
  assert.ok(outcome.error.message.includes('game mount boom'));
  assert.equal(outcome.logged, true);
  const errorLogs = capture.events.filter((e) => e.level === 'error');
  assert.equal(errorLogs.length, 1);
  assert.equal(capture.events.filter((e) => e.level === 'log').length, 0);
  assert.match(errorLogs[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_MOUNT_TIMING_MOUNT_FAILED stage=null message="mount\(audit-smoke\) threw: game mount boom"$/);
  assert.equal(errorLogs[0].text, outcome.logLine);

  // Custom log sink receives the failure line too (no console fallback double-log).
  const sink = makeLogSink();
  const capture2 = createConsoleCapture();
  const { factory: factory2 } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture2.console);
  const outcome2 = factory2().mount(() => {
    throw new Error('sink boom');
  }, { clock: sequenceClock([5, 6]), log: sink });
  assert.equal(outcome2.ok, false);
  assert.equal(sink.lines.length, 1);
  assert.equal(sink.lines[0], outcome2.logLine);
  assert.match(sink.lines[0], /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_MOUNT_TIMING_MOUNT_FAILED stage=null message="mount\(audit-smoke\) threw: sink boom"$/);
  assert.deepEqual(capture2.events, []);
});

test('M444 subpackage mount fails closed when no logger/console is available', () => {
  const fixture = getRealSubpackageFixture();
  // loadSubpackageModule with consoleObj=null shadows the vm default console with undefined.
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, null);
  const outcome = factory().mount(() => 'never', { clock: sequenceClock([0, 1]) });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error.code, 'WX_MOUNT_TIMING_LOG_FAILED');
  assert.equal(outcome.logged, false);
  assert.equal(outcome.result, undefined);
  assert.ok(!outcome.logLine.includes('mount game='), 'no success-shaped line may be produced without a logger');
  assert.ok(!outcome.logLine.includes('syncMs='));
  assert.ok(!outcome.logLine.includes('frameMs='));
});

test('M444 r1 generated mount guard never throws on accessor traps and rejects inconsistent outcomes', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);
  const sub = factory();

  // 1. Throwing option getter: runTimedMount must fail closed, not propagate.
  const badOptions = {};
  Object.defineProperty(badOptions, 'gen', {
    enumerable: true,
    get() { throw new Error('opt getter'); },
  });
  let outcome;
  assert.doesNotThrow(() => {
    outcome = sub.mount(() => 'never', badOptions);
  }, 'throwing option getter must not propagate raw out of mount');
  assertNoMisleadingOk(capture.events, outcome, 'r1 throwing option getter');
  assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS');
  assert.equal(outcome.error.field, 'gen');
  assert.ok(outcome.error.message.includes('opt getter'));
  let errorEvents = capture.events.filter((e) => e.level === 'error');
  assert.equal(errorEvents.length, 1);
  assert.match(errorEvents[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS stage=null message="/);
  assert.equal(capture.events.filter((e) => e.level === 'log').length, 0);

  // Throwing getter on factory/createGame base (log) also must fail closed.
  const badLogOptions = {};
  Object.defineProperty(badLogOptions, 'log', {
    enumerable: true,
    get() { throw new Error('log getter'); },
  });
  const beforeLog = capture.events.length;
  let logOutcome;
  assert.doesNotThrow(() => {
    logOutcome = sub.createGame(badLogOptions).mount(() => 'never');
  }, 'throwing base log getter must not propagate raw out of mount');
  const logEvents = capture.events.slice(beforeLog);
  assertNoMisleadingOk(logEvents, logOutcome, 'r1 throwing base log getter');
  assert.equal(logOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS');
  assert.equal(logOutcome.error.field, 'log');
  assert.ok(logOutcome.error.message.includes('log getter'));
  assert.equal(logEvents.filter((e) => e.level === 'log').length, 0);

  // 2. Throwing `then` getter on the outcome: covered by the outer catch-all.
  const thenCapture = createConsoleCapture();
  const throwingThen = loadSubpackageModule(fixture.subpackageSrc, () => ({
    withMountTiming() {
      return {
        get then() { throw new Error('then boom'); },
      };
    },
  }), thenCapture.console).factory();
  let thenOutcome;
  assert.doesNotThrow(() => {
    thenOutcome = throwingThen.mount(() => 'never');
  }, 'throwing outcome then getter must not propagate raw out of mount');
  assertNoMisleadingOk(thenCapture.events, thenOutcome, 'r1 throwing outcome then getter');
  assert.equal(thenOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT');
  assert.ok(thenOutcome.error.message.includes('then boom'));
  assert.equal(thenCapture.events.filter((e) => e.level === 'error').length, 1);
  assert.equal(thenCapture.events.filter((e) => e.level === 'log').length, 0);

  // 3. Failed outcome carrying a success-shaped logLine must not pass through:
  //    the wrapper replaces it with its own mount failed line and emits nothing misleading.
  const failedCapture = createConsoleCapture();
  const forge = loadSubpackageModule(fixture.subpackageSrc, () => ({
    withMountTiming() {
      return {
        ok: false,
        status: 'failed',
        error: { code: 'X' },
        logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=1 frameMs=null',
      };
    },
  }), failedCapture.console).factory();
  const forgedOutcome = forge.mount(() => 'never');
  assertNoMisleadingOk(failedCapture.events, forgedOutcome, 'r1 failed outcome with success-shaped logLine');
  assert.equal(forgedOutcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT');
  const forgedErrorLogs = failedCapture.events.filter((e) => e.level === 'error');
  assert.equal(forgedErrorLogs.length, 1);
  assert.match(forgedErrorLogs[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT stage=null message="/);
  assert.equal(forgedOutcome.logLine, forgedErrorLogs[0].text);
  assert.ok(!forgedOutcome.logLine.startsWith('[audit-wx-engine] mount game='));
  assert.equal(failedCapture.events.filter((e) => e.level === 'log').length, 0);
});

test('M444 launcher stays M437 boot prewarm wired and without engine bundle behavior is unchanged', () => {
  const fixture = getRealSubpackageFixture();
  assert.ok(fixture.launcherSrc.includes('bootWxAuditEngine'), 'M437 launcher boot wiring must remain');
  assert.ok(fixture.launcherSrc.includes('require("./shared/audit-engine.js")'));
  parseScriptKinds(fixture.launcherSrc, 'game.js', { es5Only: true });

  withTempDir('audit-wx-mount-wiring-no-engine-', (tmp) => {
    const built = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/no-engine' });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.buildInfo.engineBundle, undefined);
    const subSrc = fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    const expected = [
      "'use strict';",
      '// audit wx-build subpackage entry for audit-smoke (generated).',
      '// Exports a factory; module top level must not create canvas/GL/rAF',
      '// (docs/07 §3.2: subpackage modules are cached and never unloaded).',
      'module.exports = function startAuditWxSubpackage() {',
      '  return { gameId: "audit-smoke" };',
      '};',
      '',
    ].join('\n');
    assert.equal(subSrc, expected, 'without an engine bundle the subpackage entry must stay byte-identical to M288/M425');
    for (const forbidden of ['shared/audit-engine.js', 'audit-wx-engine', 'withMountTiming', 'createGame', 'mount failed', 'require(']) {
      assert.ok(!subSrc.includes(forbidden), `no-engine subpackage entry must not mention ${forbidden}`);
    }
    parseScriptKinds(subSrc, 'games/audit-smoke/game.js (no engine)', { es5Only: true });
    const sandbox = { module: { exports: {} }, exports: {} };
    vm.createContext(sandbox);
    vm.runInContext(subSrc, sandbox, { filename: 'games/audit-smoke/game.js' });
    const started = sandbox.module.exports();
    assert.deepEqual(Object.keys(started), ['gameId']);
    assert.equal(started.gameId, 'audit-smoke');
  });
});

test('M450 generated subpackage factory forwards renderer to withMountTiming and accepts measured frameMs', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);
  const sub = factory();

  function makeRenderer(label) {
    const calls = [];
    return {
      label,
      calls,
      renderFrame(...args) {
        calls.push({ args, receiver: this });
        return { frameMs: 999, frameMsStatus: 'measured' };
      },
    };
  }

  const rendererA = makeRenderer('A');
  const sink = makeLogSink();
  const outcome = sub.mount((timer) => {
    timer.stage('normalize', () => 'n');
    return { mounted: true };
  }, { clock: sequenceClock([10, 11, 13, 16, 17, 21]), log: sink, renderer: rendererA });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 'ok');
  assert.equal(outcome.error, null);
  const record = outcome.record;
  assert.equal(record.gameId, 'audit-smoke');
  assert.equal(record.syncMs, 6);
  assert.equal(record.normalizeMs, 2);
  assert.equal(record.frameMs, 4);
  assert.equal(record.frameMsStatus, 'measured');
  assert.equal(record.frameMsMeasured, true);
  assert.equal(record.renderer, 'wired');
  assert.equal(record.fieldStatus.frameMs, 'measured');
  assert.equal(rendererA.calls.length, 1);
  assert.equal(rendererA.calls[0].receiver, rendererA);
  assert.deepEqual(rendererA.calls[0].args, ['mount-first-frame']);
  assert.equal(sink.lines.length, 1);
  assert.equal(outcome.logLine, sink.lines[0]);
  assert.equal(
    outcome.logLine,
    '[audit-wx-engine] mount game=audit-smoke syncMs=6 frameMs=4 frameMsStatus=measured gen=null normalizeMs=2 templateCompileMs=null templatesCompiled=null templatesReused=null kernelMountMs=null auditStepCount=null fontOpenMs=null boxes=null templateCacheKey=null wasmCompileTraceStatus=not-available wasmCompiledFunctions=null wasmCompiledBytes=null clock=injected',
  );
  assert.equal(outcome.logLine.includes('frameMs=0'), false);
  assert.deepEqual(capture.events, [], 'custom log option must not double-log to console');

  // createGame binds renderer as base option; per-call override swaps renderer.
  const rendererB = makeRenderer('B');
  const rendererC = makeRenderer('C');
  const sink2 = makeLogSink();
  const game = sub.createGame({ renderer: rendererB, clock: sequenceClock([0, 1, 2, 5]), log: sink2 });
  const g1 = game.mount(() => 'game1');
  assert.equal(g1.ok, true);
  assert.equal(g1.record.syncMs, 1);
  assert.equal(g1.record.frameMs, 3);
  assert.equal(g1.record.frameMsStatus, 'measured');
  assert.equal(g1.record.renderer, 'wired');
  assert.equal(rendererB.calls.length, 1);
  const sink3 = makeLogSink();
  const g2 = game.mount(() => 'game2', { clock: sequenceClock([10, 11, 12, 14]), log: sink3, renderer: rendererC });
  assert.equal(g2.ok, true);
  assert.equal(g2.record.syncMs, 1);
  assert.equal(g2.record.frameMs, 2);
  assert.equal(g2.record.renderer, 'wired');
  assert.equal(rendererB.calls.length, 1, 'bound renderer must not be called when overridden');
  assert.equal(rendererC.calls.length, 1);

  // Without a renderer the same factory keeps legacy null/not-measured/not-wired.
  const sink4 = makeLogSink();
  const noRenderer = sub.mount(() => 'plain', { clock: sequenceClock([30, 31]), log: sink4 });
  assert.equal(noRenderer.ok, true);
  assert.equal(noRenderer.record.frameMs, null);
  assert.equal(noRenderer.record.frameMsStatus, 'not-measured');
  assert.equal(noRenderer.record.frameMsMeasured, false);
  assert.equal(noRenderer.record.renderer, 'not-wired');
  assert.ok(noRenderer.logLine.startsWith('[audit-wx-engine] mount game=audit-smoke syncMs=1 frameMs=null frameMsStatus=not-measured '));

  // Default console routing with renderer: measured success line goes to console.log only.
  const capture2 = createConsoleCapture();
  const { factory: factory2 } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture2.console);
  const defaultOutcome = factory2().mount(() => 'default-renderer', { clock: sequenceClock([20, 21, 25, 26.5]), renderer: makeRenderer('D') });
  assert.equal(defaultOutcome.ok, true);
  assert.equal(defaultOutcome.record.frameMs, 1.5);
  assert.equal(defaultOutcome.record.frameMsStatus, 'measured');
  assert.equal(defaultOutcome.record.renderer, 'wired');
  const logEvents = capture2.events.filter((e) => e.level === 'log');
  const errorEvents = capture2.events.filter((e) => e.level === 'error');
  assert.equal(errorEvents.length, 0);
  assert.equal(logEvents.length, 1);
  assert.match(logEvents[0].text, /^\[audit-wx-engine\] mount game=audit-smoke syncMs=1 frameMs=1\.5 frameMsStatus=measured /);
  assert.equal(logEvents[0].text, defaultOutcome.logLine);
});

test('M450 subpackage renderer failures, override keys and forged frameMs records fail closed', () => {
  const fixture = getRealSubpackageFixture();
  const capture = createConsoleCapture();
  const { factory } = loadSubpackageModule(fixture.subpackageSrc, () => fixture.engineExports, capture.console);
  const sub = factory();

  // 1. renderer.renderFrame throws -> M431 MOUNT_FAILED failure is propagated; no success line.
  const before1 = capture.events.length;
  let mountCalls = 0;
  const thrown = sub.mount(() => {
    mountCalls += 1;
    return 'never';
  }, {
    clock: sequenceClock([0, 1, 2]),
    renderer: { renderFrame() { throw new Error('render frame boom'); } },
  });
  assert.equal(mountCalls, 1);
  assertNoMisleadingOk(capture.events.slice(before1), thrown, 'M450 renderer throws');
  assert.equal(thrown.error.code, 'WX_MOUNT_TIMING_MOUNT_FAILED');
  assert.equal(thrown.error.field, 'renderer');
  assert.ok(thrown.error.message.includes('render frame boom'));
  const errs1 = capture.events.slice(before1).filter((e) => e.level === 'error');
  assert.equal(errs1.length, 1);
  assert.match(errs1[0].text, /^\[audit-wx-engine\] mount failed game=audit-smoke code=WX_MOUNT_TIMING_MOUNT_FAILED stage=null message="/);

  // 2. invalid renderer shape -> M431 INVALID_OPTIONS propagated, mount callback never runs.
  const before2 = capture.events.length;
  let invalidMountCalls = 0;
  const invalid = sub.mount(() => {
    invalidMountCalls += 1;
    return 'never';
  }, { clock: sequenceClock([]), renderer: {} });
  assert.equal(invalidMountCalls, 0);
  assertNoMisleadingOk(capture.events.slice(before2), invalid, 'M450 invalid renderer');
  assert.equal(invalid.error.code, 'WX_MOUNT_TIMING_INVALID_OPTIONS');
  assert.equal(invalid.error.field, 'renderer');
  assert.equal(capture.events.slice(before2).filter((e) => e.level === 'error').length, 1);

  // 3. frameMs / frameMsHook override keys stay rejected by the generated merge guard.
  for (const key of ['frameMs', 'frameMsHook']) {
    const before = capture.events.length;
    let calls = 0;
    const outcome = sub.mount(() => {
      calls += 1;
      return 'never';
    }, { [key]: 0, renderer: { renderFrame() { return {}; } } });
    assert.equal(calls, 0, `${key}: mount callback must not run`);
    assertNoMisleadingOk(capture.events.slice(before), outcome, `M450 ${key} override`);
    assert.equal(outcome.error.code, 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS');
    assert.equal(outcome.error.field, key);
    assert.equal(capture.events.slice(before).filter((e) => e.level === 'error').length, 1);
    assert.equal(capture.events.slice(before).filter((e) => e.level === 'log').length, 0);
  }

  // 4. forged/inconsistent frameMs success outcomes from a fake timing API fail closed.
  const forgedCases = [
    ['measured frameMs with not-wired renderer', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=3 frameMsStatus=measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 3, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'not-wired' },
    }],
    ['measured frameMs missing frameMsMeasured', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=3 frameMsStatus=measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 3, frameMsStatus: 'measured', renderer: 'wired' },
    }],
    ['measured frameMs with frameMs=null log line', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 3, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
    }],
    ['null frameMs but measured status', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=not-measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: null, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
    }],
    ['null frameMs without legacy fields', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=null frameMsStatus=not-measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: null },
    }],
    ['negative frameMs', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=-1 frameMsStatus=measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: -1, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
    }],
    ['string frameMs', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=3 frameMsStatus=measured gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: '3', frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
    }],
    ['measured frameMs with missing frameMsStatus token in log', {
      ok: true, status: 'ok', logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=3 gen=null clock=injected',
      record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 3, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
    }],
  ];
  for (const [label, forged] of forgedCases) {
    const cap = createConsoleCapture();
    const { factory: forgeFactory } = loadSubpackageModule(
      fixture.subpackageSrc,
      () => ({ withMountTiming() { return forged; } }),
      cap.console,
    );
    const out = forgeFactory().mount(() => 'never');
    assertNoMisleadingOk(cap.events, out, `M450 ${label}`);
    assert.equal(out.error.code, 'WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', `${label}: code`);
    assert.equal(out.error.message, 'withMountTiming returned an inconsistent success outcome', `${label}: message`);
    assert.equal(cap.events.filter((e) => e.level === 'log').length, 0);
    assert.equal(cap.events.filter((e) => e.level === 'error').length, 1);
  }

  // 5. A consistent measured outcome from a fake timing API is accepted (the guard is not
  //    blanket-rejecting wired records).
  const capOk = createConsoleCapture();
  const wiredOutcome = {
    ok: true,
    status: 'ok',
    logLine: '[audit-wx-engine] mount game=audit-smoke syncMs=5 frameMs=3 frameMsStatus=measured gen=null clock=injected',
    record: { ok: true, status: 'ok', gameId: 'audit-smoke', syncMs: 5, frameMs: 3, frameMsStatus: 'measured', frameMsMeasured: true, renderer: 'wired' },
  };
  const { factory: okFactory } = loadSubpackageModule(
    fixture.subpackageSrc,
    () => ({ withMountTiming() { return wiredOutcome; } }),
    capOk.console,
  );
  const okOut = okFactory().mount(() => 'never');
  assert.equal(okOut, wiredOutcome);
  assert.equal(okOut.ok, true);
  assert.equal(capOk.events.length, 0);
});
