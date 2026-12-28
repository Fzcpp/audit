import test from 'node:test';
import assert from 'node:assert/strict';

import {
  median,
  percentile,
  summarizeSamples,
  batchAmortizedDurationMs,
  measureBatchLoop,
} from '../../src/perf-gate/latency-stats.mjs';

function clockFrom(values) {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    return value;
  };
}

test('M1193 不变量：median 两端同号大值不得溢出为 Infinity', () => {
  assert.equal(median([1e308, 1e308]), 1e308);
  assert.equal(median([-1e308, -1e308]), -1e308);
  assert.equal(median([-1e308, 1e308]), 0);
});

test('M1193 不变量：percentile 跨符号大差值不得溢出为 Infinity', () => {
  assert.equal(percentile([-1e308, 1e308], 50), 0);
  assert.equal(percentile([-1e308, 1e308], 25), -5e307);
  assert.equal(percentile([-1e308, 1e308], 75), 5e307);
  assert.equal(percentile([1e308, 1e308], 95), 1e308);
});

test('M1193 不变量：summarizeSamples 求和溢出时 mean/median 仍有限（sum 可为 Infinity 但 mean 不冒充 Infinity）', () => {
  const s = summarizeSamples([1e308, 1e308]);
  assert.equal(s.median, 1e308);
  assert.equal(s.p50, 1e308);
  assert.equal(s.mean, 1e308);
  assert.ok(Number.isFinite(s.mean));
  assert.ok(Number.isFinite(s.p95));
  assert.ok(Number.isFinite(s.p99));
});

test('M1193 不变量：batchAmortizedDurationMs 溢出产物不得以 Infinity 放行', () => {
  assert.throws(() => batchAmortizedDurationMs(1e308, 1, 1e-308), RangeError);
  assert.throws(() => batchAmortizedDurationMs(1, 100, 1e307), RangeError);
});

test('M1193 不变量：K/iterations/minSamples 超过安全整数须 RangeError', () => {
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => batchAmortizedDurationMs(10, unsafe), RangeError);
  assert.throws(() => summarizeSamples([1, 2], { minSamples: unsafe }), RangeError);
  assert.throws(() => measureBatchLoop(unsafe, 1, () => {}), RangeError);
  assert.throws(() => measureBatchLoop(1, unsafe, () => {}), RangeError);
  let calls = 0;
  assert.throws(
    () => measureBatchLoop(Number.MAX_SAFE_INTEGER, 2, () => { calls += 1; }),
    RangeError,
  );
  assert.equal(calls, 0);
});

test('M1193 不变量：hasState options getter 抛错须转为 RangeError 而非裸穿透', () => {
  const badMax = {};
  Object.defineProperty(badMax, 'maxLoadPct', {
    get() { throw new Error('maxLoadPct boom'); },
    enumerable: true,
  });
  assert.throws(() => summarizeSamples([1, 2], badMax), RangeError);

  const badMin = {};
  Object.defineProperty(badMin, 'minSamples', {
    get() { throw new Error('minSamples boom'); },
    enumerable: true,
  });
  assert.throws(() => summarizeSamples([1, 2], badMin), RangeError);

  const badTimer = {};
  Object.defineProperty(badTimer, 'timerResolutionMs', {
    get() { throw new Error('timer boom'); },
    enumerable: true,
  });
  assert.throws(() => batchAmortizedDurationMs(1, 1, 1, badTimer), RangeError);

  let calls = 0;
  const badUpdates = {};
  Object.defineProperty(badUpdates, 'updatesPerFnCall', {
    get() { throw new Error('updates boom'); },
    enumerable: true,
  });
  assert.throws(() => measureBatchLoop(1, 1, () => { calls += 1; }, badUpdates), RangeError);
  assert.equal(calls, 0);
});

test('M1193 不变量：不可打印入参抛错消息不得因 toString 抛错二次穿透', () => {
  const evil = {
    toString() { throw new Error('evil toString'); },
  };
  assert.throws(() => batchAmortizedDurationMs(evil, 1), RangeError);
  assert.throws(() => batchAmortizedDurationMs(1, evil), RangeError);
  assert.throws(() => measureBatchLoop(evil, 1, () => {}), RangeError);
  assert.throws(() => measureBatchLoop(1, evil, () => {}), RangeError);
});

test('M1193 不变量：无效 clock 注入须在调用 fn 前 RangeError（无副作用、不静默回退默认时钟）', () => {
  for (const clock of [42, 'x', {}, { now: 42 }]) {
    let calls = 0;
    assert.throws(
      () => measureBatchLoop(1, 1, () => { calls += 1; }, { clock }),
      RangeError,
      `clock=${String(clock)} 应抛错`,
    );
    assert.equal(calls, 0);
  }
});

test('M1193 不变量：clock.now getter 抛错须转为 RangeError 且不调用 fn', () => {
  const clock = {};
  Object.defineProperty(clock, 'now', {
    get() { throw new Error('now boom'); },
    enumerable: true,
  });
  let calls = 0;
  assert.throws(
    () => measureBatchLoop(1, 1, () => { calls += 1; }, { clock }),
    RangeError,
  );
  assert.equal(calls, 0);
});

test('M1193 不变量：clock() 本体抛错须转为 RangeError', () => {
  assert.throws(
    () => measureBatchLoop(1, 1, () => {}, {
      clock: () => { throw new Error('clock boom'); },
    }),
    RangeError,
  );
});

test('M1193 不变量：clock 间隔溢出为非有限 elapsed 须 RangeError 且消息可读', () => {
  let calls = 0;
  assert.throws(
    () => measureBatchLoop(2, 1, () => { calls += 1; }, { clock: clockFrom([0, 1e308, 1e308, 2e308]) }),
    RangeError,
  );
  assert.ok(calls >= 2);
  assert.throws(
    () => measureBatchLoop(1, 1, () => {}, { clock: clockFrom([1e308, -1e308]) }),
    RangeError,
  );
});

test('M1193 不变量：数组 length getter 抛错须转为 TypeError 而非裸穿透', () => {
  const proxied = new Proxy([1, 2], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => median(proxied), TypeError);
  assert.throws(() => percentile(proxied, 50), TypeError);
  assert.throws(() => summarizeSamples(proxied, { minSamples: 1 }), TypeError);
});

test('M1193 有效输入不回归：正常统计路径保持既有口径', () => {
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(percentile([10, 20, 30, 40], 95), 38.5);
  const s = summarizeSamples([10, 20, 30, 999, 40, 50], {
    loadPcts: [10, 20, 30, 60, 55, 25],
    maxLoadPct: 60,
  });
  assert.equal(s.median, 30);
  assert.equal(s.mean, 30);

  let now = 1000;
  const res = measureBatchLoop(4, 100, () => { now += 0.5; }, { clock: () => now });
  assert.equal(res.totalCalls, 400);
  assert.equal(res.perUpdateMs, 0.5);
  assert.equal(res.totalElapsedMs, 200);
});
