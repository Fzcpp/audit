import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  runInputLatencySamples,
  buildStressShotName,
} from '../../tools/air-stress-core/run-stress.mjs';
import {
  buildInputLatencyPromiseExpression,
  buildEndWindowExpression,
} from '../../tools/air-stress-core/browser-probes.mjs';

function withUnhandledCapture(fn) {
  const seen = [];
  const handler = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', handler);
  return Promise.resolve()
    .then(fn)
    .finally(async () => {
      await new Promise((r) => setTimeout(r, 120));
      process.removeListener('unhandledRejection', handler);
    })
    .then((result) => ({ result, seen }));
}

test('runInputLatencySamples: 慢 CDP evaluate 晚到 reject 不产生 unhandledRejection，结果诚实为 null', async () => {
  let clicks = 0;
  const session = {
    evaluateJson() {
      // 模拟慢帧下 CDP Runtime.evaluate 在 12s 之后才超时 reject（缩短为 40ms）
      return new Promise((_, reject) => {
        setTimeout(() => reject(new Error('CDP Runtime.evaluate timed out after 12000ms')), 40);
      });
    },
    async dispatchClick() { clicks += 1; },
  };
  const { result, seen } = await withUnhandledCapture(() => runInputLatencySamples(session, 'audit', 2));
  assert.equal(seen.length, 0, `unexpected unhandledRejection: ${seen.map(String).join(';')}`);
  assert.equal(result.median, null);
  assert.equal(result.samples.length, 2);
  assert.deepEqual(result.samples, [null, null]);
  assert.equal(clicks, 2);
  for (const d of result.details) {
    assert.equal(d.inputToVisualMs, null);
    assert.match(d.error, /timed out/);
  }
});

test('runInputLatencySamples: evaluateJson 同步 throw 也会被吞并记录，不向外抛出', async () => {
  let calls = 0;
  const session = {
    evaluateJson() {
      calls += 1;
      if (calls === 1) throw new Error('CDP WebSocket closed while request in flight');
      return Promise.resolve({ hitMs: null, before: 1, target: 2, polls: 5, timeout: true });
    },
    async dispatchClick() {},
  };
  const { result, seen } = await withUnhandledCapture(() => runInputLatencySamples(session, 'audit', 2));
  assert.equal(seen.length, 0);
  assert.equal(result.median, null);
  assert.equal(result.details[0].inputToVisualMs, null);
  assert.match(result.details[0].error, /WebSocket closed/);
  assert.equal(result.details[1].timeout, true);
});

test('runInputLatencySamples: dispatchClick 先抛错时仍在返回前收尾在途 pending，不遗留孤儿 rejection', async () => {
  let rejectedAfterReturn = false;
  let returned = false;
  const session = {
    evaluateJson() {
      return new Promise((_, reject) => {
        setTimeout(() => {
          if (returned) rejectedAfterReturn = true;
          reject(new Error('late timeout'));
        }, 60);
      });
    },
    async dispatchClick() { throw new Error('CDP Input.dispatchMouseEvent timed out after 30000ms'); },
  };
  const { result, seen } = await withUnhandledCapture(() => runInputLatencySamples(session, 'audit', 1));
  returned = true;
  assert.equal(seen.length, 0, 'in-flight promise must be settled before return (no orphan rejection)');
  assert.equal(rejectedAfterReturn, false);
  assert.equal(result.median, null);
  assert.equal(result.samples[0], null);
});

test('runInputLatencySamples: 正常命中路径保留真实 hitMs 与中位数', async () => {
  let attempt = 0;
  const vals = [30, 50, 40];
  const session = {
    evaluateJson() {
      const v = vals[attempt];
      return new Promise((resolve) => {
        setTimeout(() => resolve({ hitMs: v, before: attempt, target: attempt + 1, polls: 2 }), 5);
      });
    },
    async dispatchClick() { attempt += 1; },
  };
  const { result, seen } = await withUnhandledCapture(() => runInputLatencySamples(session, 'audit', 3));
  assert.equal(seen.length, 0);
  assert.deepEqual(result.samples, [30, 50, 40]);
  assert.equal(result.median, 40);
});

test('截图文件名：uncapped-flags 与 vsync-default 互不覆盖', () => {
  const vsync = buildStressShotName('s6-mutation-burst', 'audit', 0, 'vsync-default');
  const uncapped = buildStressShotName('s6-mutation-burst', 'audit', 0, 'uncapped-flags');
  assert.equal(vsync, 's6-mutation-burst-audit-0.png');
  assert.equal(uncapped, 's6-mutation-burst-audit-0-uncapped.png');
  assert.notEqual(vsync, uncapped);
  assert.equal(buildStressShotName('s1-dense-cards', 'orig', 1, 'uncapped'), 's1-dense-cards-orig-1-uncapped.png');
});

test('audit 探针 hudLagMs：从已渲染 H-<seq>-<hash> 取真实 getSeqAgeMs，不再因正则转义丢失而恒为 null', () => {
  const expr = buildEndWindowExpression({ completedStart: 0, baseline1: { t: 0 }, arm: 'audit', windowStartPerfMs: 0 });
  assert.ok(expr.includes('H-([0-9]{1,9})-([0-9a-zA-Z]{1,8})'), 'regex must match digits in generated probe');
  assert.ok(expr.includes('getSeqAgeMs(mH)'));
  const bridge = { ready: true, seq: 12, tokens: ['S-12'], prevTokens: [], seqText: 'S-12', hashText: 'H-12-abc1234', clicksText: 'C:4', getSeqAgeMs: (q) => (q === 12 ? 42.5 : null) };
  const win = {
    __stressBridge: bridge,
    __auditAdapter: { ready: true, renderedText: [{ text: 'S-12' }, { text: 'H-12-abc1234' }, { text: 'C:4' }] },
    __audit: { frameCount: 5, drawnBoxes: 10, errorCount: 0 },
    __pageErrors: [],
    __stressScriptErrors: [],
  };
  const doc = { getElementById: () => null, documentElement: { dataset: {} }, body: { innerText: '' } };
  const sandbox = {
    window: win,
    document: doc,
    performance: { now: () => 1234.5 },
    getComputedStyle: () => ({ backgroundColor: 'rgb(13, 18, 28)' }),
    JSON, Number, String, Math, Array, isFinite,
  };
  sandbox.globalThis = sandbox;
  const out = JSON.parse(vm.runInNewContext(expr, sandbox));
  assert.equal(out.hudLagMs, 42.5);
  assert.equal(out.domSeqText, 'S-12');
  assert.equal(out.renderedText.includes('H-12-abc1234'), true);
});

test('audit 探针 hudLagMs：bridge 无 getSeqAgeMs 或返回非有限时保持 null（绝不填 0 伪造）', () => {
  const expr = buildEndWindowExpression({ completedStart: 0, baseline1: { t: 0 }, arm: 'audit', windowStartPerfMs: 0 });
  const make = (bridge) => {
    const win = {
      __stressBridge: bridge,
      __auditAdapter: { ready: true, renderedText: ['H-12-abc1234', 'S-12', 'C:4'] },
      __audit: null,
      __pageErrors: [],
      __stressScriptErrors: [],
    };
    const doc = { getElementById: () => null, documentElement: { dataset: {} }, body: { innerText: '' } };
    const sandbox = { window: win, document: doc, performance: { now: () => 1 }, getComputedStyle: () => ({ backgroundColor: '' }), JSON, Number, String, Math, Array, isFinite };
    sandbox.globalThis = sandbox;
    return JSON.parse(vm.runInNewContext(expr, sandbox)).hudLagMs;
  };
  assert.equal(make({ ready: true, tokens: [], prevTokens: [] }), null);
  assert.equal(make({ ready: true, tokens: [], prevTokens: [], getSeqAgeMs: () => null }), null);
  assert.equal(make({ ready: true, tokens: [], prevTokens: [], getSeqAgeMs: () => NaN }), null);
});

test('orig 探针 hudLagMs 仍读取 DOM 序列并调用 getSeqAgeMs', () => {
  const expr = buildEndWindowExpression({ completedStart: 0, baseline1: { t: 0 }, arm: 'orig', windowStartPerfMs: 0 });
  const win = {
    __stressBridge: { ready: true, seqText: 'S-20', getSeqAgeMs: (q) => (q === 20 ? 7.5 : null) },
    __pageErrors: [],
    __stressScriptErrors: [],
  };
  const doc = { getElementById: (id) => (id === 'stress-hud-seq' ? { textContent: 'S-20' } : null), documentElement: { dataset: {} }, body: { innerText: 'S-20\nC:4' } };
  const sandbox = { window: win, document: doc, performance: { now: () => 10 }, getComputedStyle: () => ({ backgroundColor: '' }), JSON, Number, String, Math, Array, isFinite };
  sandbox.globalThis = sandbox;
  const out = JSON.parse(vm.runInNewContext(expr, sandbox));
  assert.equal(out.hudLagMs, 7.5);
});

test('buildInputLatencyPromiseExpression 仍为可执行 Promise 表达式（audit 与 orig 均可编译）', () => {
  for (const arm of ['audit', 'orig']) {
    const expr = buildInputLatencyPromiseExpression(arm);
    assert.doesNotThrow(() => new vm.Script(expr));
    assert.ok(expr.includes('new Promise'));
  }
});
