// M427 tests: M2 formal windowOutcome aggregator (pure JS, no browser/lock/
// reports writes; missing fields stay absent -> fail-closed null/false).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_SAMPLE_COUNT_BLOCKS,
  M2_FORMAL_WINDOW_OUTCOME,
  M2_FORMAL_WINDOW_OUTCOME_KIND,
  M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS,
  M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS,
  M2_FORMAL_WINDOW_OUTCOME_TOOL,
  aggregateM2FormalWindowOutcome,
  buildM2FormalWindowOutcome,
  toM2FormalRunnerOutcomeOptions,
} from '../../tools/m2/formal-window-outcome.mjs';
import {
  M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS,
  M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS,
  buildM2FormalWindowRunPlan,
} from '../../tools/m2/formal-window-run.mjs';
import {
  assertDeepFrozen,
  cloneJson,
  makeOutcomeFacts,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const OUTCOME_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-outcome.mjs');

test('m427 outcome: pure JS module (no node imports/fs/browser/lock), LF-only, locked constants align with M387', () => {
  const source = fs.readFileSync(OUTCOME_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-outcome.mjs 必须为纯 LF');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, '不得导入 node:* 内置模块（纯 JS）');
  assert.equal(/\brequire\s*\(/.test(source), false, '不得使用 require');
  assert.equal(/\bwriteFileSync\b|\bmkdirSync\b|\bopenSync\b|\bunlinkSync\b|\brmSync\b/.test(source), false, '不得写盘/建锁/删文件');
  assert.equal(/\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器');
  assert.equal(/\bnew Function\b|\beval\s*\(/.test(source), false, '不得动态求值');

  assert.equal(M2_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION, 'audit-m2-formal-window-outcome/1');
  assert.equal(M2_FORMAL_WINDOW_OUTCOME_KIND, 'audit-m2-formal-window-outcome');
  assert.equal(M2_FORMAL_WINDOW_OUTCOME_TOOL, 'audit-m2-formal-window-outcome');
  assert.deepEqual([...M2_FORMAL_SAMPLE_COUNT_BLOCKS], ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.deepEqual([...M2_FORMAL_SAMPLE_COUNT_BLOCKS], [...M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS], [
    'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid', 'loadSamples',
  ]);
  assert.deepEqual([...M2_FORMAL_WINDOW_OUTCOME_TELEMETRY_KEYS], [...M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS], [
    'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid',
    'sampleCounts.cold-deck', 'sampleCounts.cold-battle', 'sampleCounts.steady-deck', 'sampleCounts.steady-battle',
  ]);
  assert.equal(M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.length, 8);
  assert.ok(M2_FORMAL_WINDOW_OUTCOME.forbiddenInputKeys.includes('outerMeta'));
  assert.ok(M2_FORMAL_WINDOW_OUTCOME.forbiddenInputKeys.includes('thresholds'));
  assert.ok(Object.isFrozen(M2_FORMAL_WINDOW_OUTCOME));
  assertDeepFrozen(M2_FORMAL_WINDOW_OUTCOME);
});

test('m427 outcome: aggregates complete facts into the M2 windowOutcome contract without mutating input', () => {
  const input = {
    exitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 1,
    openContextsAfterClose: 2,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
    },
    loadSamples: [12.5, 14],
    browserRootPid: 4321,
  };
  const before = cloneJson(input);
  const res = aggregateM2FormalWindowOutcome(input);
  assertDeepFrozen(res);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.complete, true, JSON.stringify(res.missing));
  assert.deepEqual(res.missing, []);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(input, before, '输入不得被修改');
  assert.deepEqual(res.windowOutcome, {
    exitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 1,
    openContextsAfterClose: 2,
    contextLeakMax: 2,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32,
    },
    loadSamples: [12.5, 14],
    browserRootPid: 4321,
  });
  assert.ok(res.present.includes('contextLeakMax'), 'contextLeakMax 由两端计数派生并记录为 present');
  assert.deepEqual(buildM2FormalWindowOutcome(input), res.windowOutcome);
  assertDeepFrozen(buildM2FormalWindowOutcome(input));
});

test('m427 outcome: missing fields stay absent (never fabricated 0/false) and ok/formalPass never imply exitCode', () => {
  const empty = aggregateM2FormalWindowOutcome({});
  assert.equal(empty.ok, true);
  assert.equal(empty.complete, false);
  assert.deepEqual(empty.windowOutcome, {});
  assert.deepEqual([...empty.missing], [...M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS]);
  assert.equal('exitCode' in empty.windowOutcome, false);
  assert.equal('contextTrackingValid' in empty.windowOutcome, false);

  const partial = aggregateM2FormalWindowOutcome({
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    sampleCounts: { 'cold-deck': 16 },
    functionalPass: true,
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.windowOutcome, {
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    functionalPass: true,
    sampleCounts: { 'cold-deck': 16 },
  });
  assert.equal('exitCode' in partial.windowOutcome, false, 'exitCode 必须显式提供，绝不从 ok/formalPass 布尔派生');
  assert.equal('scriptExitCode' in partial.windowOutcome, false);

  // ok / formalPass / overallPass booleans are not even accepted as input:
  // the runner (M387) owns scriptExitCode; a caller cannot smuggle a verdict.
  const flags = aggregateM2FormalWindowOutcome({ ok: true, formalPass: true, overallPass: true });
  assert.equal(flags.ok, false);
  assert.equal('exitCode' in flags.windowOutcome, false);
  assert.equal('scriptExitCode' in flags.windowOutcome, false);
  assert.ok(flags.errors.some((e) => e.path === 'formalPass' && e.code === 'forbidden-key'));
  assert.ok(flags.errors.some((e) => e.path === 'ok' && e.code === 'unexpected-field'));
  assert.deepEqual(partial.missing, [
    'contextTrackingValid',
    'sampleCounts.cold-battle',
    'sampleCounts.steady-deck',
    'sampleCounts.steady-battle',
  ]);
});

test('m427 outcome: invalid types/conflicts are omitted and recorded (fail-closed with teeth)', () => {
  const res = aggregateM2FormalWindowOutcome({
    exitCode: -1,
    pageErrorsTotal: 2,
    pageErrors: ['only-one'],
    contextsOpenAtEnd: '0',
    openContextsAfterClose: 1,
    contextTrackingValid: 'yes',
    sampleCounts: { 'cold-deck': -1, 'cold-battle': 2.5, bogus: 1, 'steady-deck': 4 },
    sampleBlocks: { 'steady-deck': [1, 2, 3] },
    loadSamples: [10, 150],
    browserRootPid: 0,
    rootPid: 10,
    fatalError: '',
  });
  assert.equal(res.ok, false);
  assert.equal(res.complete, false);
  assert.ok(res.errors.length >= 8, JSON.stringify(res.errors));
  const codeAt = (field) => res.invalid.filter((e) => e.field === field).map((e) => e.code);
  assert.ok(codeAt('exitCode').includes('invalid-type'));
  assert.ok(codeAt('pageErrorsTotal').includes('conflicting-aliases'));
  assert.ok(codeAt('contextsOpenAtEnd').includes('invalid-type'));
  assert.ok(codeAt('contextTrackingValid').includes('invalid-type'));
  assert.ok(codeAt('sampleCounts.cold-deck').includes('invalid-type'));
  assert.ok(codeAt('sampleCounts.cold-battle').includes('invalid-type'));
  assert.ok(codeAt('sampleCounts.bogus').includes('unexpected-field'));
  assert.ok(codeAt('sampleCounts.steady-deck').includes('conflicting-aliases'));
  assert.ok(codeAt('loadSamples').includes('invalid-value'));
  assert.ok(codeAt('browserRootPid').includes('invalid-type'));
  assert.ok(codeAt('rootPid').length === 0, '合法 rootPid 别名不应报错');
  assert.ok(codeAt('fatalError').includes('invalid-type'));

  assert.equal('exitCode' in res.windowOutcome, false);
  assert.equal('pageErrorsTotal' in res.windowOutcome, false, '冲突的 pageErrorsTotal 必须整项省略');
  assert.equal('contextsOpenAtEnd' in res.windowOutcome, false);
  assert.equal('contextTrackingValid' in res.windowOutcome, false);
  assert.equal('openContextsAfterClose' in res.windowOutcome, true);
  assert.equal('sampleCounts' in res.windowOutcome, false, '全部非法/冲突块必须省略，不得补 0');
  assert.equal('loadSamples' in res.windowOutcome, false);
  assert.equal('browserRootPid' in res.windowOutcome, false);
  assert.equal('fatalError' in res.windowOutcome, false);
});

test('m427 outcome: pageErrors array, context derivation, sampleBlocks, aliases and fatalError work honestly', () => {
  const res = aggregateM2FormalWindowOutcome({
    scriptExitCode: 1,
    pageErrors: [{ message: 'a' }, { message: 'b' }, { message: 'c' }],
    openContextsAtEnd: 1,
    openContextsAfterClose: 3,
    contextTrackingValid: true,
    functionalOk: false,
    sampleBlocks: {
      'cold-deck': new Array(16).fill(0),
      'cold-battle': new Array(8).fill(0),
    },
    sampleCounts: { 'cold-battle': 8 },
    hostLoadSamples: [[11, 13], 15],
    loadSample: 9,
    rootPid: 4321,
    browserRootPid: 4321,
    fatalError: 'synthetic fatal',
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.complete, false);
  assert.deepEqual(res.windowOutcome, {
    exitCode: 1,
    pageErrorsTotal: 3,
    contextsOpenAtEnd: 1,
    openContextsAfterClose: 3,
    contextLeakMax: 3,
    contextTrackingValid: true,
    functionalPass: false,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 8 },
    loadSamples: [11, 13, 15, 9],
    browserRootPid: 4321,
    fatalError: 'synthetic fatal',
  });
  assert.ok(res.missing.includes('sampleCounts.steady-deck'));
  assert.ok(res.missing.includes('sampleCounts.steady-battle'));

  // contextLeakMax explicitly supplied wins over derivation; conflicting aliases rejected.
  const explicit = aggregateM2FormalWindowOutcome({ contextsOpenAtEnd: 0, openContextsAfterClose: 0, contextLeakMax: 2 });
  assert.equal(explicit.windowOutcome.contextLeakMax, 2);
  const conflict = aggregateM2FormalWindowOutcome({ browserRootPid: 10, rootPid: 11 });
  assert.equal('browserRootPid' in conflict.windowOutcome, false);
  assert.ok(conflict.invalid.some((e) => e.field === 'rootPid' && e.code === 'conflicting-aliases'));
});

test('m427 outcome: forbidden/unknown keys and hostile inputs fail closed without throwing', () => {
  for (const key of ['thresholds', 'windowPolicy', 'outerMeta', 'windowValid', 'formalPass', 'approvals', 'report']) {
    const res = aggregateM2FormalWindowOutcome({ [key]: 1, contextsOpenAtEnd: 0 });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'forbidden-key'), key);
  }
  const unknown = aggregateM2FormalWindowOutcome({ surprise: true, contextsOpenAtEnd: 0 });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.path === 'surprise' && e.code === 'unexpected-field'));
  assert.equal(unknown.windowOutcome.contextsOpenAtEnd, 0, '其余合法字段仍被保留');

  const omitted = aggregateM2FormalWindowOutcome(undefined);
  assert.equal(omitted.ok, true, 'undefined 视为空事实（不是非法对象）');
  assert.equal(omitted.complete, false);
  assert.deepEqual(omitted.windowOutcome, {});
  assert.equal(omitted.missing.length, M2_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.length);

  for (const bad of [null, [], 42, 'text', new Date()]) {
    const res = aggregateM2FormalWindowOutcome(bad);
    assert.equal(res.ok, false);
    assert.equal(res.complete, false);
    assertDeepFrozen(res);
  }

  const getterInput = { contextsOpenAtEnd: 0 };
  Object.defineProperty(getterInput, 'contextTrackingValid', {
    enumerable: true,
    get() { throw new Error('hostile getter'); },
  });
  const getterRes = aggregateM2FormalWindowOutcome(getterInput);
  assert.equal(getterRes.ok, false);
  assert.ok(getterRes.errors.some((e) => e.path === 'contextTrackingValid' && e.code === 'unreadable-field'));
  assert.equal('contextTrackingValid' in getterRes.windowOutcome, false);

  const hostileProxy = new Proxy({}, {
    ownKeys() { throw new Error('ownKeys trap'); },
    getOwnPropertyDescriptor() { throw new Error('gopd trap'); },
  });
  const proxyRes = aggregateM2FormalWindowOutcome(hostileProxy);
  assert.equal(proxyRes.ok, false);
  assert.ok(proxyRes.errors.length >= 1);
  assertDeepFrozen(proxyRes);
});

test('m427 outcome: toM2FormalRunnerOutcomeOptions emits only present validated fields and feeds M387 plan cleanly', () => {
  const full = aggregateM2FormalWindowOutcome(makeOutcomeFacts()).windowOutcome;
  const mapped = toM2FormalRunnerOutcomeOptions(full);
  assert.deepEqual(mapped, {
    windowTelemetry: {
      contextsOpenAtEnd: 0,
      openContextsAfterClose: 0,
      contextLeakMax: 0,
      contextTrackingValid: true,
      loadSamples: [12.5, 14],
    },
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
  });

  const partial = toM2FormalRunnerOutcomeOptions({
    contextsOpenAtEnd: 0,
    contextTrackingValid: true,
    sampleCounts: { 'cold-battle': 8, bogus: 4 },
    exitCode: 0,
    pageErrorsTotal: 0,
  });
  assert.deepEqual(partial, {
    windowTelemetry: { contextsOpenAtEnd: 0, contextTrackingValid: true },
    sampleCounts: { 'cold-battle': 8 },
  });
  assert.equal('cold-deck' in partial.sampleCounts, false);
  assert.deepEqual(toM2FormalRunnerOutcomeOptions({}), {});
  assert.deepEqual(toM2FormalRunnerOutcomeOptions({ exitCode: 0, pageErrorsTotal: 0, functionalPass: true }), {});
  assert.deepEqual(toM2FormalRunnerOutcomeOptions(null), {});
  assert.deepEqual(toM2FormalRunnerOutcomeOptions([]), {});

  const hostile = {};
  Object.defineProperty(hostile, 'contextsOpenAtEnd', { enumerable: true, get() { throw new Error('boom'); } });
  hostile.sampleCounts = { 'cold-deck': 16 };
  const hostileMapped = toM2FormalRunnerOutcomeOptions(hostile);
  assert.deepEqual(hostileMapped, { sampleCounts: { 'cold-deck': 16 } });

  // M387 plan accepts the mapped option subset without errors (no threshold
  // or unknown option injected) and rejects an invalid value fail-closed.
  const plan = buildM2FormalWindowRunPlan({ dryRun: true, ...mapped });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.errors, []);
  const badPlan = buildM2FormalWindowRunPlan({ dryRun: true, windowTelemetry: { contextsOpenAtEnd: -1 }, sampleCounts: { bogus: 1 } });
  assert.equal(badPlan.ok, false);
  assert.ok(badPlan.errors.some((e) => e.code === 'invalid-option'));
});
