import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as consoleModule from '../../src/air-webhost/console.mjs';
import {
  createHostConsole,
  formatConsoleArgs,
  WebHostConsoleError,
} from '../../src/air-webhost/console.mjs';

const BASE_SHA = '2ce86f605b421f1611056410c247c25176f628e1';
const SRC_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'src', 'air-webhost', 'console.mjs',
);

function assertTypedConsoleError(code, causeText) {
  return (err) => err instanceof WebHostConsoleError
    && err.name === 'WebHostConsoleError'
    && err.code === code
    && (causeText === undefined || String(err.cause && err.cause.message).includes(causeText));
}

function assertNoSwallowFallbacks(source, label) {
  assert.equal(source.includes('\r'), false, `${label} must use LF line endings`);
  assert.equal(/return\s+['"]\[unprintable\]['"]/.test(source), false, `${label} must not return [unprintable]`);
  assert.equal(/\bcatch\s*\{\s*(?:return\s+(?:0|'NaN')|\/\*[^]*?\*\/\s*)\}/.test(source), false, `${label} must not swallow in catch`);
  assert.equal(/injected console failures must not break scripts/.test(source), false, `${label} must not swallow forward failures`);
  assert.equal(/must never throw|never-throw boundary/.test(source), false, `${label} must not claim a never-throw contract`);
  assert.equal(/from\s+['"]node:|TextEncoder|TextDecoder/.test(source), false, `${label} must stay pure ESM without node:/TextEncoder/TextDecoder`);
}

test('M1160 console fail-closed source guards, export/arity pins, BASE_SHA and mutation negatives', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(consoleModule).sort(), ['WebHostConsoleError', 'createHostConsole', 'formatConsoleArgs']);
  assert.equal(consoleModule.createHostConsole.length, 0);
  assert.equal(consoleModule.formatConsoleArgs.length, 1);
  assert.equal(typeof WebHostConsoleError, 'function');

  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.ok(Buffer.byteLength(src, 'utf8') > 1000);
  assertNoSwallowFallbacks(src, 'console.mjs');
  assert.ok(/ancestors\.has\(value\)\)\s*return\s+'\[Circular\]'/.test(src), 'cycle guard preserved');

  const mutatedUnprintable = src.replace('return parts.length > 0', "return '[unprintable]' || parts.length > 0");
  assert.notEqual(mutatedUnprintable, src);
  assert.throws(() => assertNoSwallowFallbacks(mutatedUnprintable, 'mutated unprintable'), /\[unprintable\]/);

  const mutatedForward = src.replace(
    "throw new WebHostConsoleError('WEBHOST_CONSOLE_FORWARD_FAILED', `console forward ${level} threw after recording entry`, err);",
    '/* injected console failures must not break scripts */',
  );
  assert.notEqual(mutatedForward, src);
  assert.throws(() => assertNoSwallowFallbacks(mutatedForward, 'mutated forward'), /swallow forward/);
});

test('forward console throw and level-getter throw fail closed AFTER entry is recorded', () => {
  const calls = [];
  const forward = {
    log(...args) { calls.push(['log', ...args]); },
    error() { throw new RangeError('forward-error-down'); },
    warn() { throw new RangeError('forward-warn-down'); },
  };
  const c = createHostConsole({ forward, now: () => 42 });
  c.log('ok', 7);
  assert.deepEqual(calls, [['log', 'ok', 7]]);

  assert.throws(
    () => c.error('bad', 123),
    assertTypedConsoleError('WEBHOST_CONSOLE_FORWARD_FAILED', 'forward-error-down'),
  );
  assert.equal(c.entries.length, 2);
  assert.equal(c.errors(), 1);
  assert.equal(c.entries[1].level, 'error');
  assert.equal(c.entries[1].time, 42);
  assert.equal(c.entries[1].text, 'bad 123');
  assert.deepEqual(c.entries[1].args, ['bad', 123]);

  assert.throws(
    () => c.assert(false, 'assert-msg'),
    assertTypedConsoleError('WEBHOST_CONSOLE_FORWARD_FAILED', 'forward-error-down'),
  );
  assert.equal(c.entries.length, 3);
  assert.equal(c.errors(), 2);
  assert.match(c.entries[2].text, /Assertion failed: assert-msg/);

  const levelGetterForward = {};
  Object.defineProperty(levelGetterForward, 'error', {
    get() { throw new SyntaxError('forward-getter-boom'); },
  });
  const cg = createHostConsole({ forward: levelGetterForward });
  assert.throws(() => cg.error('e1'), assertTypedConsoleError('WEBHOST_CONSOLE_FORWARD_LOOKUP_FAILED', 'forward-getter-boom'));
  assert.equal(cg.entries.length, 1);
});

test('hostile clock, toString/valueOf, array element getter and format specifiers fail closed', () => {
  const clockErr = new Error('clock-boom-x');
  const c = createHostConsole({ now() { throw clockErr; } });
  assert.throws(() => c.log('never-recorded'), (err) => (
    err instanceof WebHostConsoleError && err.code === 'WEBHOST_CONSOLE_CLOCK_FAILED' && err.cause === clockErr
  ));
  assert.equal(c.entries.length, 0);

  assert.throws(() => formatConsoleArgs(['%s', { toString() { throw new Error('ts-boom'); } }]), assertTypedConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED', 'ts-boom'));
  assert.throws(() => formatConsoleArgs(['%d', { valueOf() { throw new Error('vo-boom'); } }]), assertTypedConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED', 'vo-boom'));
  assert.throws(() => formatConsoleArgs(['%f', Symbol('num')]), assertTypedConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED'));
  assert.throws(() => formatConsoleArgs(['%j', { get x() { throw new Error('json-getter'); } }]), assertTypedConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED', 'json-getter'));

  const arr = [1, 2];
  Object.defineProperty(arr, '1', { get() { throw new Error('elem-boom'); }, enumerable: true });
  assert.throws(() => formatConsoleArgs([arr]), assertTypedConsoleError('WEBHOST_CONSOLE_FORMAT_FAILED', 'elem-boom'));

  const cyclic = { tag: 'root' };
  cyclic.self = cyclic;
  assert.equal(formatConsoleArgs([cyclic]), '{ tag: "root", self: [Circular] }');
  assert.equal(formatConsoleArgs(['%s', 42]), '42');
  assert.equal(formatConsoleArgs(['%d', '9']), '9');
  assert.equal(formatConsoleArgs(['%i', '7.8']), '7');
  assert.equal(formatConsoleArgs(['%f', '1.5']), '1.5');
  assert.equal(formatConsoleArgs(['%j', { a: 1 }]), '{"a":1}');
});
