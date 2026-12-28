/**
 * M1034: virtual console formatting / error-counting hardening.
 *
 * Pins the never-throw boundary (circular, BigInt, Symbol, null-prototype,
 * throwing getters/toString/valueOf, hostile forward/clock), level routing
 * (only `error` counts as an error), console.assert spec semantics,
 * `%`-placeholder handling without throwing on missing args, and detached
 * invocation (`const { log } = console; log('x')`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHostConsole, formatConsoleArgs } from '../../src/air-webhost/console.mjs';

test('level routing: only error counts as error; warn/debug/log never do', () => {
  const c = createHostConsole({ now: () => 7 });
  c.log('l');
  c.info('i');
  c.warn('w1');
  c.warn('w2');
  c.debug('d');
  c.trace('t');
  c.error('e');
  c.table('dynamic');
  assert.equal(c.errors(), 1);
  assert.equal(c.warnings(), 2);
  assert.deepEqual(
    c.entries.map((e) => e.level),
    ['log', 'info', 'warn', 'warn', 'debug', 'trace', 'error', 'table'],
  );
  assert.equal(c.entries[0].time, 7);
  assert.equal(c.entries[0].text, 'l');
  assert.equal(c.entries[0].message, 'l');
  c.clear();
  assert.equal(c.entries.length, 0);
  assert.equal(c.errors(), 0);
  assert.equal(c.warnings(), 0);
});

test('never throws on circular and mutually-referential objects', () => {
  const c = createHostConsole();
  const self = { name: 'game' };
  self.self = self;
  const a = { id: 'a' };
  const b = { id: 'b', a };
  a.b = b;
  assert.doesNotThrow(() => c.log(self));
  assert.doesNotThrow(() => c.error('state', a));
  assert.match(c.entries[0].text, /Circular/);
  assert.match(c.entries[0].text, /game/);
  assert.match(c.entries[1].text, /state/);
  assert.match(c.entries[1].text, /Circular/);
  assert.equal(c.errors(), 1);
  // Raw args keep identity for identity-based consumers.
  assert.equal(c.entries[0].args[0], self);
});

test('never throws on BigInt, Symbol, null-prototype and hostile objects', () => {
  const c = createHostConsole();
  const nullProto = Object.create(null);
  nullProto.answer = 42n;
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'boom', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  const throwingToString = {
    toString() { throw new Error('toString boom'); },
    valueOf() { throw new Error('valueOf boom'); },
  };
  const cases = [
    10n,
    Symbol('tag'),
    nullProto,
    throwingGetter,
    throwingToString,
    undefined,
    null,
    () => {},
    [1n, Symbol('s'), self0()],
  ];
  function self0() { return null; }
  for (const value of cases) {
    assert.doesNotThrow(() => c.log(value), `log(${typeof value}) must not throw`);
    assert.doesNotThrow(() => c.log('%s %j %o', value, value, value), '%-formatting must not throw');
  }
  assert.equal(c.entries.length, cases.length * 2);
  for (const entry of c.entries) {
    assert.equal(typeof entry.text, 'string');
    assert.ok(entry.text.length > 0);
  }
  assert.doesNotThrow(() => JSON.stringify(c.entries.map((e) => e.text)));
});

test('deeply nested objects are depth-limited, not stack-overflowed', () => {
  const c = createHostConsole();
  let deep = { leaf: true };
  for (let i = 0; i < 200; i += 1) deep = { child: deep };
  assert.doesNotThrow(() => c.log(deep));
  assert.match(c.entries[0].text, /\[Object\]/);
});

test('hostile clock and forward console never propagate into game code', () => {
  const throwingClock = createHostConsole({ now() { throw new Error('clock boom'); } });
  assert.doesNotThrow(() => throwingClock.error('x'));
  assert.equal(throwingClock.errors(), 1);
  assert.equal(throwingClock.entries[0].time, 0);

  const evilForward = {};
  Object.defineProperty(evilForward, 'log', {
    get() { throw new Error('forward getter boom'); },
  });
  const c2 = createHostConsole({ forward: evilForward });
  assert.doesNotThrow(() => c2.log('x'));
  assert.equal(c2.entries.length, 1);

  const throwingForward = {
    log() { throw new Error('forward log boom'); },
    error() { throw new Error('forward error boom'); },
  };
  const c3 = createHostConsole({ forward: throwingForward });
  assert.doesNotThrow(() => c3.log('y'));
  assert.doesNotThrow(() => c3.error('z'));
  assert.equal(c3.errors(), 1);
});

test('console.assert only records an error when the condition is falsy', () => {
  const forwarded = [];
  const c = createHostConsole({
    forward: {
      error(...args) { forwarded.push(args); },
      log(...args) { forwarded.push(args); },
    },
  });
  c.assert(true, 'must not appear');
  c.assert(1, 'also must not appear');
  assert.equal(c.entries.length, 0);
  assert.equal(c.errors(), 0);
  assert.equal(forwarded.length, 0);

  c.assert(false, 'expected %s, got %d', 'hp', 3);
  assert.equal(c.errors(), 1);
  assert.equal(c.entries.length, 1);
  assert.equal(c.entries[0].level, 'error');
  assert.match(c.entries[0].text, /Assertion failed/);
  assert.match(c.entries[0].text, /expected hp, got 3/);
  // The condition itself is not part of the recorded message args.
  assert.deepEqual(c.entries[0].args, ['expected %s, got %d', 'hp', 3]);
  assert.equal(forwarded.length, 1);
  assert.match(String(forwarded[0][0]), /Assertion failed/);

  c.assert(false);
  assert.equal(c.errors(), 2);
  assert.match(c.entries[1].text, /Assertion failed/);

  c.assert(0, 'zero is falsy');
  assert.equal(c.errors(), 3);
  c.assert('ok', 'truthy string passes');
  assert.equal(c.errors(), 3);
});

test('format placeholders substitute, and missing args never throw', () => {
  assert.equal(formatConsoleArgs(['%s=%d', 'hp', 42]), 'hp=42');
  assert.equal(formatConsoleArgs(['%i %f', '7.9', '2.5']), '7 2.5');
  assert.equal(formatConsoleArgs(['%s']), '%s');
  assert.equal(formatConsoleArgs(['%s %s', 'only']), 'only %s');
  assert.equal(formatConsoleArgs(['100%%']), '100%');
  assert.equal(formatConsoleArgs(['%cstyle', 'x']), 'style');
  assert.match(formatConsoleArgs(['%o', { a: 1 }]), /a: 1/);
  assert.equal(formatConsoleArgs(['%j', { a: 1 }]), '{"a":1}');
  const circular = {};
  circular.me = circular;
  assert.equal(formatConsoleArgs(['%j', circular]), '[Circular]');
  assert.equal(formatConsoleArgs(['left', 1, 'two', null]), 'left 1 two null');
  assert.equal(formatConsoleArgs([]), '');
  assert.equal(formatConsoleArgs(['plain']), 'plain');
  assert.equal(formatConsoleArgs([42, 'answer']), '42 answer');

  const c = createHostConsole();
  assert.doesNotThrow(() => c.log('%s %d %i %f %o %j %%'));
  assert.doesNotThrow(() => c.error('%s', Symbol('x'), 1n, { deep: circular }));
  assert.equal(c.errors(), 1);
});

test('detached console methods work without illegal invocation', () => {
  const c = createHostConsole();
  const { log, info, warn, error, debug, trace, assert: assertFn, clear } = c;
  assert.doesNotThrow(() => log('detached log'));
  assert.doesNotThrow(() => info('detached info'));
  assert.doesNotThrow(() => warn('detached warn'));
  assert.doesNotThrow(() => error('detached error'));
  assert.doesNotThrow(() => debug('detached debug'));
  assert.doesNotThrow(() => trace('detached trace'));
  assert.doesNotThrow(() => assertFn(false, 'detached assert'));
  assert.equal(c.entries.length, 7);
  assert.equal(c.errors(), 2);
  assert.equal(c.warnings(), 1);
  const errorsFn = c.errors;
  assert.equal(errorsFn(), 2);
  assert.doesNotThrow(() => clear());
  assert.equal(c.entries.length, 0);
});

test('forwarding keeps level routing and raw args', () => {
  const calls = [];
  const c = createHostConsole({
    forward: {
      warn(...args) { calls.push(['warn', ...args]); },
      log(...args) { calls.push(['log', ...args]); },
    },
  });
  const state = { hp: 3 };
  c.warn('low hp', state);
  c.debug('fallback to log');
  assert.deepEqual(calls[0], ['warn', 'low hp', state]);
  assert.deepEqual(calls[1], ['log', 'fallback to log']);
  assert.equal(c.entries[0].args[1], state);
  assert.match(c.entries[0].text, /low hp/);
  assert.match(c.entries[0].text, /hp: 3/);
});

test('entries keep runner fields: level, args, time, readable message text', () => {
  const c = createHostConsole({ now: () => 1234 });
  c.error('boot failed:', { code: 'E_BOOT' });
  const [entry] = c.entries;
  assert.equal(entry.level, 'error');
  assert.equal(entry.time, 1234);
  assert.deepEqual(entry.args, ['boot failed:', { code: 'E_BOOT' }]);
  assert.equal(typeof entry.text, 'string');
  assert.match(entry.text, /boot failed:/);
  assert.match(entry.text, /E_BOOT/);
  // Downstream reporting stringifies texts, never the raw args.
  assert.doesNotThrow(() => JSON.stringify(c.entries.map((e) => ({ level: e.level, text: e.text }))));
  assert.equal(c.messages, c.entries);
});
