// M421 tests: windowOutcome aggregator (pure Node; missing fields stay
// fail-closed; no browser/lock/fs writes).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_SAMPLE_COUNT_BLOCKS,
  M1_FORMAL_WINDOW_OUTCOME,
  M1_FORMAL_WINDOW_OUTCOME_KIND,
  M1_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS,
  M1_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_OUTCOME_TOOL,
  aggregateM1FormalWindowOutcome,
  buildM1FormalWindowOutcome,
} from '../../tools/m1/formal-window-outcome.mjs';
import {
  assertDeepFrozen,
  cloneJson,
  makeOutcomeFacts,
} from './m421-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const OUTCOME_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-outcome.mjs');

test('m421 outcome: pure JS module (no node imports/fs/browser/lock), LF-only, locked constants', () => {
  const source = fs.readFileSync(OUTCOME_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, '聚合器必须为纯 JS（不得 import node:*）');
  assert.equal(/\brequire\s*\(/.test(source), false);
  assert.equal(/\bwriteFile|\bappendFile|\bmkdir|\brenameSync|\bunlinkSync|\brmSync|\bcopyFileSync/.test(source), false, '不得写盘');
  assert.equal(/\bchild_process\b|\bplaywright\b|\bpuppeteer\b|\.launch\s*\(/.test(source), false, '不得启动浏览器/子进程');
  assert.equal(/chrome\.lock/.test(source), false, '不得触碰 chrome.lock');
  assert.equal(/\bprocess\.env\b|\bprocess\.exit\b/.test(source), false);

  assert.equal(M1_FORMAL_WINDOW_OUTCOME_SCHEMA_VERSION, 'audit-m1-formal-window-outcome/1');
  assert.equal(M1_FORMAL_WINDOW_OUTCOME_KIND, 'audit-m1-formal-window-outcome');
  assert.equal(M1_FORMAL_WINDOW_OUTCOME_TOOL, 'audit-m1-formal-window-outcome');
  assert.deepEqual([...M1_FORMAL_SAMPLE_COUNT_BLOCKS], ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.ok(M1_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.includes('scriptExitCode'));
  assert.ok(M1_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.includes('sampleCounts.cold-deck'));
  assert.ok(M1_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS.includes('browserRootPid'));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_OUTCOME));
  assert.ok(Object.isFrozen(M1_FORMAL_SAMPLE_COUNT_BLOCKS));
  assert.ok(Object.isFrozen(M1_FORMAL_WINDOW_OUTCOME_REQUIRED_FIELDS));
});

test('m421 outcome: aggregates complete facts into the M378 windowOutcome contract without mutating input', () => {
  const facts = makeOutcomeFacts();
  delete facts.contextLeakMax;
  delete facts.loadSamples;
  facts.loadSamples = [12.5, 14];
  const snapshot = cloneJson(facts);
  const envelope = aggregateM1FormalWindowOutcome(facts);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.errors));
  assert.equal(envelope.complete, true, JSON.stringify(envelope.missing));
  assert.deepEqual(envelope.errors, []);
  assert.deepEqual(envelope.missing, []);
  assertDeepFrozen(envelope);
  assert.deepEqual(facts, snapshot, '不得修改调用方输入');
  assert.deepEqual(envelope.windowOutcome, {
    exitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    loadSamples: [12.5, 14],
    browserRootPid: 4321,
  });
  assert.deepEqual(buildM1FormalWindowOutcome(facts), envelope.windowOutcome);
  // windowOutcome is an independent copy; mutating input afterwards does not leak.
  facts.sampleCounts['cold-deck'] = 999;
  facts.loadSamples.push(99);
  assert.equal(envelope.windowOutcome.sampleCounts['cold-deck'], 16);
  assert.deepEqual(envelope.windowOutcome.loadSamples, [12.5, 14]);
});

test('m421 outcome: missing fields stay absent (never fabricated 0/false) and ok/formalPass never imply exitCode', () => {
  const empty = aggregateM1FormalWindowOutcome({});
  assert.equal(empty.ok, true);
  assert.equal(empty.complete, false);
  assert.deepEqual(empty.windowOutcome, {});
  assert.deepEqual({ ...empty.windowOutcome }, {});
  assert.ok(empty.missing.includes('scriptExitCode'));
  assert.ok(empty.missing.includes('pageErrorsTotal'));
  assert.ok(empty.missing.includes('contextsOpenAtEnd'));
  assert.ok(empty.missing.includes('functionalPass'));
  assert.ok(empty.missing.includes('browserRootPid'));
  assert.ok(empty.missing.includes('sampleCounts.cold-deck'));
  assertDeepFrozen(empty);

  const partial = aggregateM1FormalWindowOutcome({ exitCode: 0, pageErrorsTotal: 0 });
  assert.equal(partial.ok, true);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.windowOutcome, { exitCode: 0, pageErrorsTotal: 0 });
  assert.equal('functionalPass' in partial.windowOutcome, false);
  assert.equal('sampleCounts' in partial.windowOutcome, false);
  assert.equal('browserRootPid' in partial.windowOutcome, false);
  assert.equal('loadSamples' in partial.windowOutcome, false);
  assert.ok(partial.missing.includes('contextTrackingValid'));

  // M378 maps ok/formalPass booleans to an exit code itself; the aggregator
  // must not emit that exit code from a boolean-only input.
  const booleanOnly = aggregateM1FormalWindowOutcome({ functionalPass: true, contextTrackingValid: true });
  assert.equal(booleanOnly.ok, true);
  assert.equal('exitCode' in booleanOnly.windowOutcome, false);
  assert.ok(booleanOnly.missing.includes('scriptExitCode'));

  const withOk = aggregateM1FormalWindowOutcome({ ok: true });
  assert.equal(withOk.ok, false);
  assert.ok(withOk.errors.some((e) => e.path === 'ok' && e.code === 'unexpected-field'));
  assert.equal('exitCode' in withOk.windowOutcome, false);
});

test('m421 outcome: invalid types/conflicts are omitted and recorded (fail-closed with teeth)', () => {
  const cases = [
    { label: 'negative exit code', input: { exitCode: -1 }, field: 'exitCode', path: 'exitCode' },
    { label: 'float exit code', input: { exitCode: 1.5 }, field: 'exitCode', path: 'exitCode' },
    { label: 'string exit code', input: { exitCode: '0' }, field: 'exitCode', path: 'exitCode' },
    { label: 'conflicting exit aliases', input: { exitCode: 0, scriptExitCode: 1 }, field: 'exitCode', path: 'exitCode' },
    { label: 'negative page errors', input: { pageErrorsTotal: -1 }, field: 'pageErrorsTotal', path: 'pageErrorsTotal' },
    { label: 'page errors conflict', input: { pageErrorsTotal: 0, pageErrors: [{ msg: 'boom' }] }, field: 'pageErrorsTotal', path: 'pageErrorsTotal' },
    { label: 'invalid page errors', input: { pageErrors: 'boom' }, field: 'pageErrorsTotal', path: 'pageErrors' },
    { label: 'negative contexts', input: { contextsOpenAtEnd: -1 }, field: 'contextsOpenAtEnd', path: 'contextsOpenAtEnd' },
    { label: 'context alias conflict', input: { contextsOpenAtEnd: 0, openContextsAtEnd: 2 }, field: 'contextsOpenAtEnd', path: 'contextsOpenAtEnd' },
    { label: 'invalid context leak', input: { contextLeakMax: -3 }, field: 'contextLeakMax', path: 'contextLeakMax' },
    { label: 'non-boolean tracking flag', input: { contextTrackingValid: 'true' }, field: 'contextTrackingValid', path: 'contextTrackingValid' },
    { label: 'non-boolean functional flag', input: { functionalPass: 1 }, field: 'functionalPass', path: 'functionalPass' },
    { label: 'functional alias conflict', input: { functionalPass: true, functionalOk: false }, field: 'functionalPass', path: 'functionalPass' },
    { label: 'invalid sample count', input: { sampleCounts: { 'cold-deck': -1 } }, field: 'sampleCounts', path: 'sampleCounts.cold-deck' },
    { label: 'float sample count', input: { sampleCounts: { 'steady-deck': 1.2 } }, field: 'sampleCounts', path: 'sampleCounts.steady-deck' },
    { label: 'unknown sample block', input: { sampleCounts: { 'warm-deck': 8 } }, field: null, path: 'sampleCounts.warm-deck' },
    { label: 'non-object sample counts', input: { sampleCounts: [8] }, field: 'sampleCounts', path: 'sampleCounts' },
    { label: 'non-array sample blocks', input: { sampleBlocks: { 'cold-deck': 8 } }, field: null, path: 'sampleBlocks.cold-deck' },
    { label: 'conflicting sample blocks', input: { sampleCounts: { 'cold-deck': 8 }, sampleBlocks: { 'cold-deck': [1, 2] } }, field: null, path: 'sampleCounts.cold-deck' },
    { label: 'negative load sample', input: { loadSamples: [-1] }, field: 'loadSamples', path: 'loadSamples' },
    { label: 'load sample over 100', input: { loadSamples: [101] }, field: 'loadSamples', path: 'loadSamples' },
    { label: 'NaN load sample', input: { loadSamples: [Number.NaN] }, field: 'loadSamples', path: 'loadSamples' },
    { label: 'string load sample', input: { loadSamples: ['12'] }, field: 'loadSamples', path: 'loadSamples' },
    { label: 'zero root pid', input: { browserRootPid: 0 }, field: 'browserRootPid', path: 'browserRootPid' },
    { label: 'negative root pid', input: { rootPid: -5 }, field: 'browserRootPid', path: 'rootPid' },
    { label: 'float root pid', input: { browserRootPid: 12.5 }, field: 'browserRootPid', path: 'browserRootPid' },
    { label: 'conflicting root pids', input: { browserRootPid: 10, rootPid: 20 }, field: 'browserRootPid', path: 'rootPid' },
    { label: 'non-string fatalError', input: { fatalError: 42 }, field: 'fatalError', path: 'fatalError' },
  ];

  for (const testCase of cases) {
    const envelope = aggregateM1FormalWindowOutcome(testCase.input);
    assert.equal(envelope.ok, false, `${testCase.label}: ok 必须 false`);
    assert.equal(envelope.complete, false, testCase.label);
    assert.ok(envelope.errors.length > 0, `${testCase.label}: 必须记录结构化错误`);
    assert.ok(envelope.errors.some((e) => e.path === testCase.path), `${testCase.label}: 期望 path=${testCase.path}，实际 ${JSON.stringify(envelope.errors)}`);
    if (testCase.field !== null) {
      assert.equal(testCase.field in envelope.windowOutcome, false, `${testCase.label}: 非法字段不得进入 windowOutcome`);
    }
    assertDeepFrozen(envelope);
  }
});

test('m421 outcome: pageErrors array, context derivation, sampleBlocks and alias handling work honestly', () => {
  const fromArray = aggregateM1FormalWindowOutcome({
    scriptExitCode: 0,
    pageErrors: [{ message: 'boom-1' }, { message: 'boom-2' }],
    openContextsAtEnd: 1,
    openContextsAfterClose: 2,
    contextTrackingValid: true,
    functionalOk: true,
  });
  assert.equal(fromArray.ok, true, JSON.stringify(fromArray.errors));
  assert.equal(fromArray.windowOutcome.pageErrorsTotal, 2);
  assert.equal(fromArray.windowOutcome.contextsOpenAtEnd, 1);
  assert.equal(fromArray.windowOutcome.openContextsAfterClose, 2);
  assert.equal(fromArray.windowOutcome.contextLeakMax, 2, 'contextLeakMax 由两个上报计数取 max（与 M378 一致）');
  assert.equal(fromArray.windowOutcome.contextTrackingValid, true);
  assert.equal(fromArray.windowOutcome.functionalPass, true);

  const fromBlocks = aggregateM1FormalWindowOutcome({
    exitCode: 0,
    pageErrorsTotal: 0,
    pageErrors: [],
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextTrackingValid: false,
    functionalPass: false,
    sampleBlocks: {
      'cold-deck': [1, 2, 3, 4, 5, 6, 7, 8],
      'cold-battle': new Array(8),
      'steady-deck': new Array(16),
      'steady-battle': new Array(16),
    },
    loadSamples: [[10, 11], 12],
    rootPid: 777,
  });
  assert.equal(fromBlocks.ok, true, JSON.stringify(fromBlocks.errors));
  assert.deepEqual(fromBlocks.windowOutcome.sampleCounts, {
    'cold-deck': 8,
    'cold-battle': 8,
    'steady-deck': 16,
    'steady-battle': 16,
  });
  assert.deepEqual(fromBlocks.windowOutcome.loadSamples, [10, 11, 12]);
  assert.equal(fromBlocks.windowOutcome.browserRootPid, 777);
  assert.equal(fromBlocks.complete, true);
  assert.deepEqual(fromBlocks.missing, []);

  const explicitLeak = aggregateM1FormalWindowOutcome({
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 5,
  });
  assert.equal(explicitLeak.windowOutcome.contextLeakMax, 5, '显式 contextLeakMax 可大于 end 计数（运行期峰值）');

  const partialBlocks = aggregateM1FormalWindowOutcome({
    sampleCounts: { 'cold-deck': 8, 'cold-battle': 8 },
    sampleBlocks: { 'steady-deck': new Array(4) },
  });
  assert.equal(partialBlocks.ok, true);
  assert.deepEqual(partialBlocks.windowOutcome.sampleCounts, {
    'cold-deck': 8,
    'cold-battle': 8,
    'steady-deck': 4,
  });
  assert.ok(!('steady-battle' in partialBlocks.windowOutcome.sampleCounts), '缺失块不得补 0');
  assert.ok(partialBlocks.missing.includes('sampleCounts.steady-battle'));
  assert.equal(partialBlocks.complete, false);
});

test('m421 outcome: forbidden/unknown keys and hostile inputs fail closed without throwing', () => {
  for (const key of ['thresholds', 'windowPolicy', 'windowValid', 'exclusiveWindow', 'outerMeta', 'formalPass', 'overallPass', 'windowId']) {
    const res = aggregateM1FormalWindowOutcome({ [key]: true });
    assert.equal(res.ok, false, key);
    assert.ok(res.errors.some((e) => e.path === key && e.code === 'forbidden-key'), `${key}: ${JSON.stringify(res.errors)}`);
    assert.deepEqual(res.windowOutcome, {});
  }
  const unknown = aggregateM1FormalWindowOutcome({ artifacts: {}, extra: 1 });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'unexpected-field'));

  const hostile = {};
  Object.defineProperty(hostile, 'exitCode', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  const hostileRes = aggregateM1FormalWindowOutcome(hostile);
  assert.equal(hostileRes.ok, false);
  assert.ok(hostileRes.errors.some((e) => e.code === 'unreadable-field' && e.path === 'exitCode'));
  assert.equal('exitCode' in hostileRes.windowOutcome, false);

  const classFacts = new (class Outcome { constructor() { Object.assign(this, makeOutcomeFacts()); } })();
  for (const [label, input] of [
    ['null', null],
    ['array', []],
    ['string', 'exit=0'],
    ['class instance', classFacts],
  ]) {
    const res = aggregateM1FormalWindowOutcome(input);
    assert.equal(res.ok, false, label);
    assert.equal(res.complete, false, label);
    assert.deepEqual(res.windowOutcome, {}, label);
    assert.ok(res.errors.length > 0, label);
    assertDeepFrozen(res);
  }
  // undefined defaults to empty facts (no throw, fail-closed incomplete).
  const undef = aggregateM1FormalWindowOutcome();
  assert.equal(undef.ok, true);
  assert.equal(undef.complete, false);
  assert.deepEqual(undef.windowOutcome, {});
});
