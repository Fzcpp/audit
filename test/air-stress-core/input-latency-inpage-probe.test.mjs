import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
  runInputLatencySamples,
} from '../../tools/air-stress-core/run-stress.mjs';
import {
  buildInputLatencyArmExpression,
  buildInputLatencyReadExpression,
} from '../../tools/air-stress-core/browser-probes.mjs';

function createSimPage({ renderDelayMs = 50, neverRender = false, baselineClicks = 0 } = {}) {
  let now = 1000;
  let nextTimerId = 1;
  let clicks = baselineClicks;
  let renderedText = [];
  const timers = new Map();
  const listeners = [];
  const clicksEl = { textContent: `C:${clicks}` };
  const refreshRendered = () => {
    renderedText = [{ text: `C:${clicks}` }];
  };
  refreshRendered();

  const schedule = (fn, delay) => {
    const id = nextTimerId++;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), order: id, fn });
    return id;
  };

  const win = {
    setTimeout: schedule,
    clearTimeout: (id) => { timers.delete(id); },
    addEventListener(type, fn) {
      if (type === 'click') listeners.push(fn);
    },
    removeEventListener(type, fn) {
      if (type !== 'click') return;
      const idx = listeners.indexOf(fn);
      if (idx !== -1) listeners.splice(idx, 1);
    },
    __stressBridge: {
      ready: true,
      clicks,
      clicksText: clicksEl.textContent,
    },
    __stressState: { clicks },
    __auditAdapter: { ready: true, get renderedText() { return renderedText.slice(); } },
  };

  const doc = {
    getElementById(id) {
      return id === 'stress-clicks' ? clicksEl : null;
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    performance: { now: () => now },
    setTimeout: schedule,
    clearTimeout: win.clearTimeout,
    Promise,
    JSON,
    Number,
    String,
    Math,
    Array,
    isFinite,
    parseInt,
  };
  win.performance = sandbox.performance;
  win.document = doc;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);

  function advance(ms) {
    const target = now + ms;
    let guard = 0;
    for (;;) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.at <= target && (next === null || entry.at < next.at || (entry.at === next.at && entry.order < next.order))) {
          next = entry;
        }
      }
      if (!next) break;
      if ((guard += 1) > 20000) throw new Error('sim timer loop runaway');
      timers.delete(next.order);
      now = next.at;
      next.fn();
    }
    now = target;
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  function dispatchClickToButton() {
    const ts = now;
    const fire = () => {
      const ev = { type: 'click', timeStamp: ts, bubbles: true };
      for (const fn of listeners.slice()) fn(ev);
      clicks += 1;
      clicksEl.textContent = `C:${clicks}`;
      win.__stressBridge.clicks = clicks;
      win.__stressBridge.clicksText = clicksEl.textContent;
      win.__stressState.clicks = clicks;
      if (!neverRender) {
        schedule(() => {
          refreshRendered();
        }, renderDelayMs);
      }
    };
    return fire;
  }

  return {
    context,
    advance,
    flushMicrotasks,
    dispatchClickToButton,
    getProbe: () => win.__ilProbe,
    getClicks: () => clicks,
    getRenderedText: () => renderedText,
  };
}

function makeSimSession(sim) {
  let pendingClicks = 0;
  return {
    async evaluateJson(expression, timeoutMs) {
      const v = vm.runInContext(expression, sim.context, { timeout: 5000 });
      if (v && typeof v.then === 'function') {
        let settled = false;
        v.then(() => { settled = true; }, () => { settled = true; });
        const startWall = Date.now();
        const budgetMs = typeof timeoutMs === 'number' ? timeoutMs : 15000;
        while (!settled) {
          sim.advance(25);
          await sim.flushMicrotasks();
          if (!settled && Date.now() - startWall > budgetMs + 2000) throw new Error('sim evaluate timeout');
        }
        return await v;
      }
      return v;
    },
    async dispatchClick() {
      const fire = sim.dispatchClickToButton();
      fire();
      pendingClicks += 1;
      sim.advance(0);
      await sim.flushMicrotasks();
      sim.advance(5);
    },
    get pendingClicks() { return pendingClicks; },
  };
}

test('in-page armed probe returns non-null real inputToVisualMs (~50ms frame) for audit and orig without before race', async () => {
  for (const arm of ['audit', 'orig']) {
    const sim = createSimPage({ renderDelayMs: 50, baselineClicks: 4 });
    const session = makeSimSession(sim);
    const res = await runInputLatencySamples(session, arm, 3, { interSleepMs: 0, probeTimeoutMs: 3000, readTimeoutMs: 4000 });
    assert.deepEqual(res.samples.length, 3);
    assert.equal(res.samples.every((v) => v !== null && Number.isFinite(v)), true, JSON.stringify(res));
    for (const v of res.samples) {
      if (arm === 'audit') assert.ok(v >= 40 && v <= 120, `expected ~50ms frame latency, got ${v}`);
      else assert.ok(v >= 0 && v <= 120, `orig DOM text updates synchronously on click; got ${v}`);
    }
    assert.ok(Number.isFinite(res.median));
    assert.equal(sim.getClicks(), 7, 'baseline 4 plus 3 real clicks must be counted');
    for (const d of res.details) {
      assert.equal(d.timeout, false);
      assert.ok(d.target >= 5 && d.target <= 7);
      assert.equal(d.inputToVisualMs !== null, true);
    }
  }
});

test('in-page armed probe survives slow main-thread queue where click already ran before old evaluate read', async () => {
  const sim = createSimPage({ renderDelayMs: 215, baselineClicks: 4 });
  const session = makeSimSession(sim);
  const res = await runInputLatencySamples(session, 'audit', 3, { interSleepMs: 0, probeTimeoutMs: 5000, readTimeoutMs: 6000 });
  assert.deepEqual(res.samples.length, 3);
  for (const v of res.samples) assert.equal(typeof v === 'number' && Number.isFinite(v), true, JSON.stringify(res));
  assert.equal(sim.getClicks(), 7);
});

test('negative a: click never renders target text -> timeout + null sample without throwing', async () => {
  const sim = createSimPage({ neverRender: true });
  const session = makeSimSession(sim);
  const res = await runInputLatencySamples(session, 'audit', 2, {
    interSleepMs: 0,
    probeTimeoutMs: 600,
    readTimeoutMs: 1200,
    readEvalTimeoutMs: 3000,
  });
  assert.deepEqual(res.samples, [null, null]);
  assert.equal(res.median, null);
  assert.equal(res.details.length, 2);
  for (const d of res.details) {
    assert.equal(d.inputToVisualMs, null);
    assert.equal(d.timeout, true);
  }
  assert.equal(sim.getClicks(), 2, 'click still reached page and incremented clicks');
});

test('negative b: delayed CDP rejection from evaluateJson never triggers unhandledRejection', async () => {
  const seen = [];
  const onUnhandled = (reason) => { seen.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let call = 0;
    const sim = createSimPage({ renderDelayMs: 20 });
    const drive = async (expression, timeoutMs) => {
      const v = vm.runInContext(expression, sim.context, { timeout: 5000 });
      if (v && typeof v.then === 'function') {
        let settled = false;
        v.then(() => { settled = true; }, () => { settled = true; });
        const startWall = Date.now();
        const budgetMs = typeof timeoutMs === 'number' ? timeoutMs : 15000;
        while (!settled) {
          sim.advance(25);
          await sim.flushMicrotasks();
          if (!settled && Date.now() - startWall > budgetMs + 2000) throw new Error('sim evaluate timeout');
        }
        return await v;
      }
      return v;
    };
    const session = {
      evaluateJson(expression, timeoutMs) {
        call += 1;
        if (call === 2) {
          return new Promise((_, reject) => {
            setTimeout(() => reject(new Error('late CDP Runtime.evaluate timed out after 15000ms')), 30);
          });
        }
        return drive(expression, timeoutMs);
      },
      async dispatchClick() {
        const fire = sim.dispatchClickToButton();
        fire();
        sim.advance(30);
        await sim.flushMicrotasks();
        sim.advance(5);
      },
    };
    const result = await runInputLatencySamples(session, 'audit', 2, { interSleepMs: 0, probeTimeoutMs: 1000 });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(seen, [], `unexpected unhandledRejection: ${seen.map(String).join(';')}`);
    assert.equal(result.samples[0], null);
    assert.equal(result.details[0].inputToVisualMs, null);
    assert.match(String(result.details[0].error || ''), /timed out/);
    assert.equal(typeof result.samples[1] === 'number' && Number.isFinite(result.samples[1]), true, JSON.stringify(result));
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('arm + read expressions compile and arm returns synchronously with baseline state', () => {
  for (const arm of ['audit', 'orig']) {
    const armExpr = buildInputLatencyArmExpression(arm);
    const readExpr = buildInputLatencyReadExpression();
    assert.doesNotThrow(() => new vm.Script(armExpr));
    assert.doesNotThrow(() => new vm.Script(readExpr));
    const sim = createSimPage();
    const armed = vm.runInContext(armExpr, sim.context);
    assert.equal(armed.armed, true);
    assert.equal(sim.getProbe().armed, true);
    assert.equal(sim.getProbe().done, false);
    sim.getProbe()._cleanup();
  }
});



function createMinimalWindowSim({ baseline = 5, renderText = 'C:5' } = {}) {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  const winListeners = [];
  const clicksEl = { textContent: renderText };
  const sandbox = {
    performance: { now: () => now },
    setTimeout: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, Number(delay) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    Promise,
    JSON,
    Number,
    String,
    Math,
    Array,
    isFinite,
    parseInt,
  };
  const win = {
    setTimeout: sandbox.setTimeout,
    clearTimeout: sandbox.clearTimeout,
    addEventListener(type, fn) { if (type === 'click') winListeners.push(fn); },
    removeEventListener(type, fn) {
      if (type !== 'click') return;
      const i = winListeners.indexOf(fn);
      if (i >= 0) winListeners.splice(i, 1);
    },
    __stressBridge: { ready: true, clicks: baseline, clicksText: renderText },
    __stressState: { clicks: baseline },
    __auditAdapter: { ready: true, renderedText: [{ text: renderText }] },
  };
  sandbox.window = win;
  sandbox.document = { getElementById: (id) => (id === 'stress-clicks' ? clicksEl : null) };
  sandbox.globalThis = sandbox;
  win.performance = sandbox.performance;
  win.document = sandbox.document;
  const context = vm.createContext(sandbox);

  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      let next = null;
      for (const e of timers.values()) {
        if (e.at <= target && (next === null || e.at < next.at || (e.at === next.at && e.id < next.id))) next = e;
      }
      if (!next) break;
      timers.delete(next.id);
      now = next.at;
      next.fn();
    }
    now = target;
  };
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
  const fireClick = () => {
    const ev = { type: 'click', timeStamp: now, bubbles: true };
    for (const fn of winListeners.slice()) fn(ev);
  };
  const runExprToPromise = (expr) => {
    const p = vm.runInContext(expr, context);
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    return {
      advanceUntilSettled: async (maxMs = 5000) => {
        const startWall = Date.now();
        let simMs = 0;
        while (!settled && Date.now() - startWall < maxMs) {
          advance(25);
          simMs += 25;
          await flush();
          if (simMs > maxMs * 2) break;
        }
        return await p;
      },
    };
  };
  return { context, advance, flush, fireClick, runExprToPromise, getWin: () => win, getClicksEl: () => clicksEl };
}

test('P1-1 negative: baseline=5, window click without incrementing clicks -> inputToVisualMs null & timeout true (never 0)', async () => {
  for (const arm of ['audit', 'orig']) {
    const s = createMinimalWindowSim({ baseline: 5, renderText: 'C:5' });
    const armed = vm.runInContext(buildInputLatencyArmExpression(arm, { timeoutMs: 300 }), s.context);
    assert.deepEqual({ ...armed }, { armed: true, baseline: 5 });
    assert.equal(s.getWin().__ilProbe.baseline, 5);

    const pending = s.runExprToPromise(buildInputLatencyReadExpression({ readTimeoutMs: 600 }));
    s.fireClick();
    await s.flush();
    s.advance(0);
    await s.flush();
    s.advance(50);
    const out = await pending.advanceUntilSettled(2000);
    assert.equal(out.inputToVisualMs, null, JSON.stringify(out));
    assert.notEqual(out.inputToVisualMs, 0);
    assert.equal(out.hitMs, null);
    assert.equal(out.timeout, true);
    assert.equal(out.targetClicks, null);
  }
});

test('P1-1 positive: click then ~50ms delayed counter 5->6 and rendered C:6 produces real non-null latency', async () => {
  for (const arm of ['audit', 'orig']) {
    const s = createMinimalWindowSim({ baseline: 5, renderText: 'C:5' });
    const armed = vm.runInContext(buildInputLatencyArmExpression(arm, { timeoutMs: 2000 }), s.context);
    assert.equal(armed.baseline, 5);

    s.getWin().addEventListener('click', () => {
      s.context.setTimeout(() => {
        const next = 6;
        s.getWin().__stressBridge.clicks = next;
        s.getWin().__stressBridge.clicksText = 'C:' + next;
        s.getWin().__stressState.clicks = next;
        s.getClicksEl().textContent = 'C:' + next;
        s.getWin().__auditAdapter.renderedText = [{ text: 'C:' + next }];
      }, 50);
    }, false);

    const readPromise = vm.runInContext(buildInputLatencyReadExpression({ readTimeoutMs: 1000 }), s.context);
    s.fireClick();
    await s.flush();
    s.advance(0);
    await s.flush();
    let settled = false;
    readPromise.then(() => { settled = true; }, () => { settled = true; });
    const startWall = Date.now();
    while (!settled && Date.now() - startWall < 2000) {
      s.advance(16);
      await s.flush();
    }
    const out = await readPromise;
    assert.equal(out.inputToVisualMs !== null && Number.isFinite(out.inputToVisualMs), true, JSON.stringify(out));
    assert.ok(out.inputToVisualMs >= 45 && out.inputToVisualMs <= 90, `expected ~50ms latency, got ${out.inputToVisualMs}`);
    assert.equal(out.targetClicks, 6);
    assert.equal(out.timeout, false);
  }
});
