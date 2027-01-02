import test from 'node:test';
import assert from 'node:assert/strict';
import { performance as nodePerformance } from 'node:perf_hooks';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createFakePlatform, createFakeScheduler } from './helpers.mjs';

function blankDoc() {
  return {
    nodeType: 9,
    defaultView: null,
    _eventErrorHandler: null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
  };
}

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const DEFAULT_EPOCH = Date.UTC(2026, 0, 1);

test('default host without virtual clock keeps native Date semantics and never touches global Date', () => {
  const globalNowFn = Date.now;
  const globalDateCtor = Date;
  const globalPerfNow = nodePerformance.now;

  const host = createAirWebHost({ doc: blankDoc(), viewport: VIEWPORT });
  try {
    const { window: win } = host;
    assert.equal(win.Date, Date);
    assert.equal(win.performance.timeOrigin + win.performance.now() >= win.performance.timeOrigin, true);

    const wallBefore = Date.now();
    const virtualNow = win.Date.now();
    const wallAfter = Date.now();
    assert.ok(virtualNow >= wallBefore - 5 && virtualNow <= wallAfter + 5, `default Date.now() ${virtualNow} within wall window [${wallBefore}, ${wallAfter}]`);

    const d = new win.Date();
    assert.ok(d instanceof win.Date);
    assert.ok(d instanceof Date);
    assert.equal(Object.getPrototypeOf(d), Date.prototype);
    assert.ok(Math.abs(d.getTime() - Date.now()) <= 50);
    assert.ok(Number.isFinite(d.getTime()));

    const parsed = new win.Date('2026-01-02T03:04:05Z');
    assert.equal(parsed.toISOString(), '2026-01-02T03:04:05.000Z');

    const bareBefore = Date.now();
    const bare = win.Date();
    const bareAfter = Date.now();
    assert.equal(typeof bare, 'string', 'default host bare Date() returns a string like native');
    const bareMs = Date.parse(bare);
    assert.ok(bareMs >= bareBefore - 1000 && bareMs <= bareAfter + 1000, 'bare Date() string is current wall time');
  } finally {
    host.dispose();
  }

  assert.equal(Date.now, globalNowFn, 'global Date.now identity unchanged');
  assert.equal(globalThis.Date, globalDateCtor, 'global Date constructor identity unchanged');
  assert.equal(nodePerformance.now, globalPerfNow, 'global performance.now untouched');
  const nowWall = Date.now();
  assert.ok(Math.abs(globalDateCtor.now() - nowWall) < 100, 'global Date.now() still wall time');
});

test('virtual clock host: Date.now tracks injected clock, instanceof/statics hold, global Date untouched', () => {
  const globalNowFn = Date.now;
  const globalDateCtor = Date;
  let current = 1000;
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: VIEWPORT,
    clock: { now: () => current },
  });
  try {
    const { window: win } = host;
    assert.notEqual(win.Date, Date);
    assert.equal(typeof win.Date, 'function');
    assert.ok(win.Date instanceof Function, 'Function.prototype is in prototype chain');
    assert.equal(Object.getPrototypeOf(win.Date), Date, 'Object.getPrototypeOf(win.Date) === RealDate');
    assert.equal(win.Date.prototype.constructor, win.Date);
    assert.equal(Date.prototype.constructor, Date, 'native Date.prototype.constructor not overwritten');

    assert.equal(typeof win.Date.UTC, 'function');
    assert.equal(typeof win.Date.parse, 'function');
    assert.equal(win.Date.UTC(2026, 0, 2, 3, 4, 5), Date.UTC(2026, 0, 2, 3, 4, 5));
    assert.equal(win.Date.parse('2026-01-02T03:04:05Z'), Date.parse('2026-01-02T03:04:05Z'));

    assert.equal(win.Date.now(), DEFAULT_EPOCH + 1000);
    assert.equal(win.performance.now(), 1000);
    assert.equal(win.performance.timeOrigin, DEFAULT_EPOCH);
    assert.ok(Math.abs((win.performance.timeOrigin + win.performance.now()) - win.Date.now()) <= 1);

    current += 250;
    assert.equal(win.Date.now(), DEFAULT_EPOCH + 1250);
    assert.equal(win.performance.now(), 1250);

    const nowInstance = new win.Date();
    assert.equal(nowInstance.getTime(), DEFAULT_EPOCH + 1250);
    assert.ok(nowInstance instanceof win.Date, 'instanceof win.Date');
    assert.ok(nowInstance instanceof Date, 'instanceof global Date');
    assert.equal(nowInstance.constructor, win.Date);

    const isoDate = new win.Date('2026-01-02T03:04:05Z');
    assert.equal(isoDate.toISOString(), '2026-01-02T03:04:05.000Z');
    assert.ok(isoDate instanceof win.Date && isoDate instanceof Date);
    assert.equal(new win.Date(2026, 0, 2, 3, 4, 5).getTime(), new Date(2026, 0, 2, 3, 4, 5).getTime());
    assert.equal(new win.Date(12345).getTime(), 12345);

    // Bare calls (no `new`) mirror native Date: args ignored, returns the
    // current-time string on the virtual timeline, never throws.
    assert.equal(win.Date.name, 'Date');
    assert.equal(win.Date.length, 7);
    const expectedBare = new win.Date().toString();
    assert.equal(win.Date(), expectedBare);
    assert.equal(typeof win.Date(), 'string');
    assert.equal(win.Date(0), expectedBare);
    assert.equal(win.Date('2026-01-02T03:04:05Z'), expectedBare);
    assert.equal(win.Date(Symbol('bare')), expectedBare);
    assert.equal(Reflect.apply(win.Date, null, [Symbol('bare')]), expectedBare);
    assert.equal(Reflect.apply(win.Date, undefined, []), expectedBare);
    current += 1;
    assert.equal(win.Date(), new win.Date().toString(), 'bare Date() string tracks virtual clock advances');
    assert.notEqual(win.Date.prototype.constructor, Date, 'win.Date.prototype.constructor stays win.Date');

    class SubDate extends win.Date {}
    const sub0 = new SubDate();
    const subArg = new SubDate(42);
    assert.ok(sub0 instanceof SubDate && sub0 instanceof win.Date && sub0 instanceof Date);
    assert.equal(sub0.getTime(), DEFAULT_EPOCH + 1251);
    assert.equal(subArg.getTime(), 42);

    assert.equal(host.Date, win.Date);
  } finally {
    host.dispose();
  }

  assert.equal(Date.now, globalNowFn, 'global Date.now function identity never altered');
  assert.equal(globalThis.Date, globalDateCtor, 'global Date binding never altered');
  const gBefore = Date.now();
  assert.ok(Math.abs(globalDateCtor.now() - gBefore) < 50, 'global Date.now() still returns wall-clock epoch');
  assert.ok(new Date().getTime() >= gBefore - 10);
});

test('setTimeout callback Date matches virtual fire instant and deadline steps with clock', () => {
  const scheduler = createFakeScheduler(500);
  const schedHost = createAirWebHost({ doc: blankDoc(), viewport: VIEWPORT, scheduler });
  try {
    const { window: win } = schedHost;
    const startEpoch = win.Date.now();
    assert.equal(startEpoch, DEFAULT_EPOCH + 500);
    assert.equal(win.performance.now(), 500);

    const seen = [];
    win.setTimeout(() => {
      seen.push({
        dateNow: win.Date.now(),
        newDate: new win.Date().getTime(),
        perfNow: win.performance.now(),
        timeOrigin: win.performance.timeOrigin,
      });
    }, 100);

    scheduler.advance(99);
    assert.equal(seen.length, 0, 'timer not fired before virtual deadline T+100');
    assert.equal(win.Date.now(), DEFAULT_EPOCH + 599);

    scheduler.advance(1);
    assert.equal(seen.length, 1, 'timer fires when virtual clock reaches T+100');
    assert.deepEqual(seen[0], {
      dateNow: DEFAULT_EPOCH + 600,
      newDate: DEFAULT_EPOCH + 600,
      perfNow: 600,
      timeOrigin: DEFAULT_EPOCH,
    });
    assert.ok(Math.abs((seen[0].timeOrigin + seen[0].perfNow) - seen[0].dateNow) <= 1);

    let intervalCount = 0;
    const intervalStamps = [];
    const id = win.setInterval(() => {
      intervalCount += 1;
      intervalStamps.push(win.Date.now() - win.performance.timeOrigin);
    }, 50);
    scheduler.advance(100);
    win.clearInterval(id);
    assert.deepEqual(intervalStamps, [650, 700]);
    assert.equal(intervalCount, 2);
  } finally {
    schedHost.dispose();
  }
});

test('platform.now-only host shares clock between timer deadlines and Date.now', () => {
  const platform = createFakePlatform({ start: 2000 });
  const host = createAirWebHost({ doc: blankDoc(), viewport: VIEWPORT, platform });
  try {
    const { window: win } = host;
    const origin = win.performance.timeOrigin;
    assert.equal(win.Date.now(), origin + 2000);

    let firedAt = null;
    win.setTimeout(() => {
      firedAt = { now: win.Date.now(), d: new win.Date().getTime(), perf: win.performance.now() };
    }, 40);

    platform.advanceNow(39);
    platform.runFrames();
    assert.equal(firedAt, null);

    platform.advanceNow(1);
    platform.runFrames();
    assert.deepEqual(firedAt, { now: origin + 2040, d: origin + 2040, perf: 2040 });
    assert.ok(Math.abs((win.performance.timeOrigin + win.performance.now()) - win.Date.now()) <= 1);
  } finally {
    host.dispose();
  }
});

test('explicit timeOrigin option and custom epoch are respected on Date and performance', () => {
  const customEpoch = Date.UTC(2030, 5, 15, 12, 0, 0);
  let t = 250;
  const host = createAirWebHost({
    doc: blankDoc(),
    viewport: VIEWPORT,
    clock: { now: () => t },
    timeOrigin: customEpoch,
  });
  try {
    const { window: win } = host;
    assert.equal(win.performance.timeOrigin, customEpoch);
    assert.equal(win.Date.now(), customEpoch + 250);
    assert.equal(new win.Date().getTime(), customEpoch + 250);
    t = 1000;
    assert.equal(win.Date.now() - win.performance.timeOrigin, win.performance.now());
    assert.equal(win.Date.now(), customEpoch + 1000);
  } finally {
    host.dispose();
  }

  const clockOrigin = Date.UTC(2025, 11, 31, 23, 59, 0);
  const host2 = createAirWebHost({
    doc: blankDoc(),
    viewport: VIEWPORT,
    clock: { now: () => 5000, timeOrigin: clockOrigin },
  });
  try {
    assert.equal(host2.window.performance.timeOrigin, clockOrigin);
    assert.equal(host2.window.Date.now(), clockOrigin + 5000);
  } finally {
    host2.dispose();
  }
});

test('fails closed on hostile Date coercion args and hostile clock sources', () => {
  let t = 10;
  const hostileClock = {
    get now() {
      return () => {
        if (t === -1) throw new Error('clock boom');
        if (t === -2) return Symbol('bad clock');
        return t;
      };
    },
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: VIEWPORT, clock: hostileClock });
  try {
    const { window: win } = host;
    for (const bad of ['not a date at all', NaN]) {
      const d = new win.Date(bad);
      assert.ok(d instanceof win.Date && d instanceof Date);
      assert.ok(Number.isNaN(d.getTime()), 'native Invalid Date semantics for non-throwing invalid values');
    }
    assert.throws(() => new win.Date(Symbol('bad date')), TypeError);
    assert.throws(() => new win.Date(10n), TypeError);
    assert.throws(() => new win.Date({ valueOf() { throw new Error('valueOf boom'); } }), /valueOf boom/);
    assert.ok(Number.isFinite(new win.Date().getTime()));
    assert.throws(() => win.Date.parse(Symbol('parse')), TypeError);
    assert.throws(() => win.Date.UTC(Symbol('utc')), TypeError);

    // Hostile clock throwing / returning non-number fails closed, never falls back to virtualNow.
    const isClockFailure = (err) => err && err.code === 'WEBHOST_CLOCK_FAILED' && Boolean(err.cause);
    t = -1;
    assert.throws(() => win.Date.now(), isClockFailure);
    assert.throws(() => win.performance.now(), isClockFailure);
    assert.throws(() => new win.Date(), isClockFailure);

    t = -2;
    assert.throws(() => win.Date.now(), isClockFailure);
    assert.throws(() => win.performance.now(), isClockFailure);

    t = 42;
    assert.equal(win.Date.now(), win.performance.timeOrigin + 42);
    assert.equal(win.performance.now(), 42);
  } finally {
    host.dispose();
  }

  assert.throws(
    () => createAirWebHost({
      doc: blankDoc(),
      viewport: VIEWPORT,
      clock: { get now() { throw new Error('getter boom'); } },
    }),
    (err) => err && err.code === 'WEBHOST_CLOCK_FAILED' && err.cause && err.cause.message === 'getter boom',
  );
});

test('options.virtualTime seeds a pinned virtual timeline with aligned Date.now', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: VIEWPORT, virtualTime: 1500 });
  try {
    const { window: win } = host;
    assert.equal(win.performance.now(), 1500);
    assert.equal(win.Date.now(), DEFAULT_EPOCH + 1500);
    assert.equal(new win.Date().getTime(), DEFAULT_EPOCH + 1500);
    assert.ok(Math.abs((win.performance.timeOrigin + win.performance.now()) - win.Date.now()) <= 1);
  } finally {
    host.dispose();
  }
});
