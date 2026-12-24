import test from 'node:test';
import assert from 'node:assert/strict';

import {
  summarizeSafetyResult,
  summarizeSuiteResults,
  checkPageHealthSnapshot,
  runNamedCheckInPage,
  installSafetyProbe,
  drainSafetyProbeInPage,
  healthSnapshotInPage,
  expectTextInPage,
  boxheadInGameReadyInPage,
} from '../../tools/safety-audit/run-safety-audit.mjs';
import { GAME_IDS } from '../../tools/safety-audit/trajectories.mjs';

function passingSteps(count = 4) {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    name: `s${i}`,
    action: 'click',
    ok: true,
    durationMs: 12,
  }));
}

test('summarizeSafetyResult: pageErrors=0 但 favicon consoleErrors=2 且步骤全过 → pass=true 且 consoleErrors=2 如实保留', () => {
  const consoleErrors = [
    { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:51178/favicon.ico', favicon: true },
    { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:51178/favicon.ico', favicon: true },
  ];
  const result = summarizeSafetyResult({
    id: 'boxhead',
    title: '盒子头 3D',
    pageErrors: [],
    unhandledRejections: [],
    windowErrorEvents: [],
    crashes: [],
    consoleErrors,
    steps: passingSteps(4),
    expectedSteps: 4,
    stepsCompleted: 4,
    durationMs: 1234,
  });

  assert.equal(result.pass, true);
  assert.equal(result.status, 'pass');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.counts.pageErrors, 0);
  assert.equal(result.counts.crashes, 0);
  assert.equal(result.counts.consoleErrors, 2);
  assert.equal(result.counts.faviconConsoleErrors, 2);
  assert.equal(result.counts.nonFaviconConsoleErrors, 0);
  assert.equal(result.consoleErrors.length, 2, 'consoleErrors 列表如实保留不隐瞒');
  assert.ok(result.consoleErrors.every((e) => e.favicon === true));
  assert.equal(result.trajectoryCompleted, true);
});

test('summarizeSafetyResult: consoleErrors 也兼容数字计数形式（faviconConsoleErrors 显式给出）', () => {
  const result = summarizeSafetyResult({
    pageErrors: 0,
    crashes: 0,
    consoleErrors: 2,
    faviconConsoleErrors: 2,
    nonFaviconConsoleErrors: 0,
    steps: passingSteps(2),
    expectedSteps: 2,
    stepsCompleted: 2,
  });
  assert.equal(result.pass, true);
  assert.equal(result.counts.consoleErrors, 2);
  assert.equal(result.counts.faviconConsoleErrors, 2);
});

test('summarizeSafetyResult: pageErrors=1 → pass=false', () => {
  const result = summarizeSafetyResult({
    pageErrors: [{ message: 'TypeError: boom', stack: 'TypeError: boom\n    at main.js:10:5' }],
    consoleErrors: [],
    crashes: [],
    steps: passingSteps(3),
    expectedSteps: 3,
    stepsCompleted: 3,
  });
  assert.equal(result.pass, false);
  assert.equal(result.status, 'fail');
  assert.equal(result.counts.pageErrors, 1);
  assert.ok(result.reasons.some((r) => r.includes('pageErrors=1')));
});

test('summarizeSafetyResult: crash 1 次 → pass=false', () => {
  const result = summarizeSafetyResult({
    pageErrors: [],
    crashes: [{ reason: 'page crashed' }],
    consoleErrors: [],
    steps: passingSteps(3),
    expectedSteps: 3,
    stepsCompleted: 3,
  });
  assert.equal(result.pass, false);
  assert.equal(result.counts.crashes, 1);
  assert.ok(result.reasons.some((r) => r.includes('crashes=1')));

  const numericCrash = summarizeSafetyResult({
    pageErrors: 0,
    crashes: 1,
    steps: passingSteps(2),
    expectedSteps: 2,
    stepsCompleted: 2,
  });
  assert.equal(numericCrash.pass, false);
  assert.equal(numericCrash.counts.crashes, 1);
});

test('summarizeSafetyResult: 轨迹中途未执行完 → pass=false（含 stepsCompleted 不足与中途失败中断两种）', () => {
  const interrupted = summarizeSafetyResult({
    pageErrors: [],
    crashes: [],
    consoleErrors: [],
    steps: passingSteps(2),
    expectedSteps: 6,
    stepsCompleted: 2,
  });
  assert.equal(interrupted.pass, false);
  assert.equal(interrupted.trajectoryCompleted, false);
  assert.ok(interrupted.reasons.some((r) => r.includes('轨迹未完成')));

  const oneFailed = summarizeSafetyResult({
    pageErrors: [],
    crashes: [],
    steps: [
      { index: 0, action: 'goto', ok: true },
      { index: 1, action: 'click', ok: false, error: 'Timeout 30000ms exceeded' },
      { index: 2, action: 'pressKey', ok: false, error: 'skipped' },
    ],
    expectedSteps: 6,
    stepsCompleted: 1,
  });
  assert.equal(oneFailed.pass, false);
  assert.equal(oneFailed.failedStepIndex, 1);
  assert.equal(oneFailed.failedStepAction, 'click');
  assert.equal(oneFailed.counts.stepsFailed, 2);

  const zeroExpected = summarizeSafetyResult({ pageErrors: [], crashes: [], steps: [], expectedSteps: 0 });
  assert.equal(zeroExpected.pass, false, 'expectedSteps=0 的空调轨迹不能判 pass');
});

test('summarizeSafetyResult: 白屏 blankScreenEvents 判 fail；堆栈超长截断防爆；交叉通道如实单列不混进 pageErrors', () => {
  const longStack = 'Error: x\n' + '  at frame (' + 'a'.repeat(5000) + ')\n';
  const r = summarizeSafetyResult({
    pageErrors: [{ message: 'x', stack: longStack }],
    crashes: [],
    windowErrorEvents: [{ message: 'window err', stack: 'stack1' }],
    unhandledRejections: [{ message: 'rej err', stack: 'stack2' }],
    consoleErrors: [
      { message: 'app custom error message via console.error', url: 'http://127.0.0.1/app.js' },
    ],
    blankScreenEvents: [{ stepIndex: 1, reason: '白屏' }],
    steps: passingSteps(2),
    expectedSteps: 2,
    stepsCompleted: 2,
  });
  assert.equal(r.pass, false);
  assert.equal(r.pageErrors[0].stack.length <= 1205, true);
  assert.ok(r.pageErrors[0].stack.endsWith('…'));
  assert.equal(r.counts.pageErrors, 1, 'windowErrorEvents 不混入 pageErrors');
  assert.equal(r.counts.windowErrorEvents, 1);
  assert.equal(r.counts.unhandledRejections, 1);
  assert.equal(r.counts.blankScreenEvents, 1);
  assert.equal(r.counts.nonFaviconConsoleErrors, 1);
});

test('summarizeSafetyResult: pageErrors=0 但 unhandledRejections=1（未触发 pageerror）→ 交叉提示如实列出', () => {
  const r = summarizeSafetyResult({
    pageErrors: [],
    crashes: [],
    windowErrorEvents: [],
    unhandledRejections: [{ message: 'Promise rejection: network hiccup' }],
    consoleErrors: [],
    steps: passingSteps(3),
    expectedSteps: 3,
    stepsCompleted: 3,
  });
  assert.equal(r.pass, true);
  assert.equal(r.counts.unhandledRejections, 1);
  assert.ok(r.crossChannelNotices.some((n) => n.includes('unhandledrejection')));
});

test('checkPageHealthSnapshot: WebGL 纯 canvas 页面（innerText 很短/为空但有非零 canvas）不误判白屏；真空白判 fail', () => {
  assert.equal(checkPageHealthSnapshot({ bodyExists: true, textLength: 0, hasSizedCanvas: true }).ok, true);
  assert.equal(checkPageHealthSnapshot({ bodyExists: true, textLength: 42, hasSizedCanvas: false }).ok, true);
  const blank1 = checkPageHealthSnapshot({ bodyExists: true, textLength: 0, hasSizedCanvas: false });
  assert.equal(blank1.ok, false);
  assert.ok(blank1.reason);
  const blank2 = checkPageHealthSnapshot({ bodyExists: false, textLength: 0, hasSizedCanvas: true });
  assert.equal(blank2.ok, false);
});

function makeMockDom({ bodyText = 'hello', hasBody = true, canvasSizes = [], selectorMap = {} } = {}) {
  const elements = {
    ...selectorMap,
  };
  const body = hasBody
    ? {
        nodeType: 1,
        hidden: false,
        innerText: bodyText,
        closest: () => null,
        getBoundingClientRect: () => ({ width: 800, height: 600 }),
      }
    : null;

  return {
    body,
    title: 'mock',
    readyState: 'complete',
    querySelectorAll(sel) {
      if (sel === 'canvas') return canvasSizes.map((sz) => makeCanvas(sz[0], sz[1], sz[2], sz[3]));
      return [];
    },
    querySelector(sel) {
      return Object.prototype.hasOwnProperty.call(elements, sel) ? elements[sel] : null;
    },
  };
}

function makeCanvas(cssW, cssH, attrW, attrH) {
  return {
    width: attrW,
    height: attrH,
    getBoundingClientRect: () => ({ width: cssW, height: cssH }),
  };
}

function withMockBrowserGlobals({ windowObj, documentObj, locationHref = 'http://127.0.0.1:1234/site/index.html' }, fn) {
  const savedWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window') ? globalThis.window : undefined;
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const savedDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document') ? globalThis.document : undefined;
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const savedConsoleError = console.error;
  try {
    globalThis.window = windowObj;
    globalThis.document = documentObj;
    if (windowObj && !windowObj.location) windowObj.location = { href: locationHref };
    return fn();
  } finally {
    console.error = savedConsoleError;
    if (hadWindow) globalThis.window = savedWindow;
    else delete globalThis.window;
    if (hadDocument) globalThis.document = savedDocument;
    else delete globalThis.document;
  }
}

test('runNamedCheckInPage 纯函数核心判定（Node mock DOM 验证）', () => {
  const textOnlyDoc = makeMockDom({ bodyText: '开始游戏 菜单', canvasSizes: [] });
  const canvasOnlyDoc = makeMockDom({ bodyText: '   ', canvasSizes: [[1280, 720, 1280, 720]] });
  const blankDoc = makeMockDom({ bodyText: '', hasBody: true, canvasSizes: [] });
  const noBodyDoc = makeMockDom({ bodyText: '', hasBody: false, canvasSizes: [] });

  withMockBrowserGlobals({ windowObj: { getComputedStyle: (el) => el.__style || { display: 'block', visibility: 'visible', opacity: '1' } }, documentObj: textOnlyDoc }, () => {
    assert.equal(runNamedCheckInPage('hasCanvasOrVisibleBody').ok, true);
    assert.equal(runNamedCheckInPage('bodyNonEmpty').ok, true);
    assert.equal(runNamedCheckInPage('visibleCanvas').ok, false);
  });

  withMockBrowserGlobals({ windowObj: { getComputedStyle: (el) => el.__style || { display: 'block', visibility: 'visible', opacity: '1' } }, documentObj: canvasOnlyDoc }, () => {
    assert.equal(runNamedCheckInPage('hasCanvasOrVisibleBody').ok, true, '纯 canvas 游戏 innerText 为空但 canvas 非 0 → 通过');
    assert.equal(runNamedCheckInPage('bodyNonEmpty').ok, false);
    assert.equal(runNamedCheckInPage('visibleCanvas').ok, true);
  });

  withMockBrowserGlobals({ windowObj: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) }, documentObj: blankDoc }, () => {
    assert.equal(runNamedCheckInPage({ name: 'hasCanvasOrVisibleBody' }).ok, false);
    assert.equal(runNamedCheckInPage({ name: 'bodyNonEmpty' }).ok, false);
    assert.equal(runNamedCheckInPage({ name: 'not-a-real-check' }).ok, false);
  });

  withMockBrowserGlobals({ windowObj: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) }, documentObj: noBodyDoc }, () => {
    assert.equal(runNamedCheckInPage('hasCanvasOrVisibleBody').ok, false);
  });

  const visibleBtn = { nodeType: 1, hidden: false, closest: () => null, getBoundingClientRect: () => ({ width: 100, height: 30 }) };
  const hiddenBtn = { nodeType: 1, hidden: true, closest: () => null, getBoundingClientRect: () => ({ width: 100, height: 30 }) };
  const selDoc = makeMockDom({ selectorMap: { '#visible': visibleBtn, '#hidden': hiddenBtn } });
  withMockBrowserGlobals({ windowObj: { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }) }, documentObj: selDoc }, () => {
    assert.equal(runNamedCheckInPage('selectorVisible', { selector: '#visible' }).ok, true);
    assert.equal(runNamedCheckInPage('selectorVisible', { selector: '#hidden' }).ok, false);
    assert.equal(runNamedCheckInPage('selectorVisible', { selector: '' }).ok, false);
    assert.equal(runNamedCheckInPage('selectorVisible', { selector: '[[bad' }).ok, false);
  });
});

test('installSafetyProbe 在 Node mock window/console 下正确统计 error / unhandledrejection / console.error，且透传原 console.error', () => {
  const listeners = { error: [], unhandledrejection: [] };
  const mockWindow = {
    location: { href: 'http://127.0.0.1:9999/boxhead/game.html' },
    addEventListener(type, fn) {
      if (listeners[type]) listeners[type].push(fn);
    },
  };
  const silentOriginalCalls = [];
  const originalConsoleError = console.error;

  withMockBrowserGlobals({ windowObj: mockWindow, documentObj: makeMockDom({ bodyText: 'hello mock', canvasSizes: [] }) }, () => {
    // 先放一个静默的 spy，让 installSafetyProbe 包装它，验证「只记录不改行为、仍调用原函数」
    const silentSpy = (...args) => silentOriginalCalls.push(args);
    console.error = silentSpy;
    try {
      const info = installSafetyProbe({ maxStackLen: 500, maxRecords: 50 });
      assert.equal(info.installed, true);
      assert.equal(info.consolePatched, true);
      assert.notEqual(console.error, silentSpy, 'console.error 已被包装');

      const boom = new Error('boom-stack');
      for (const fn of listeners.error) {
        fn({ message: 'boom message', filename: 'http://127.0.0.1/game.js', lineno: 42, colno: 7, error: boom });
      }
      for (const fn of listeners.unhandledrejection) {
        fn({ reason: new Error('unhandled async error') });
      }
      console.error('Failed to load resource: the server responded with a status of 404', 'http://127.0.0.1:9999/favicon.ico');
      console.error('app custom error message');

      assert.equal(silentOriginalCalls.length, 2, '原 console.error 函数被正常调用 2 次');

      const drained = drainSafetyProbeInPage();
      assert.equal(drained.windowErrorEvents.length, 1);
      assert.equal(drained.windowErrorEventCount, 1);
      assert.equal(drained.windowErrorEvents[0].line, 42);
      assert.ok(drained.windowErrorEvents[0].stack.includes('boom-stack'));
      assert.equal(drained.unhandledRejections.length, 1);
      assert.ok(drained.unhandledRejections[0].stack.includes('unhandled async error'));
      assert.equal(drained.consoleErrors.length, 2);
      assert.equal(drained.consoleErrorCount, 2);
      assert.equal(drained.consoleErrors[0].favicon, true, 'favicon URL 被正确标记为 favicon 类');
      assert.equal(drained.consoleErrors[1].favicon, false);

      const h = window.__safetyProbe.healthCheck();
      assert.equal(typeof h.bodyExists, 'boolean');
      assert.equal(h.canvasCount, 0);
      const pc = window.__safetyProbe.pageCheck('hasCanvasOrVisibleBody', {});
      assert.equal(typeof pc.ok, 'boolean');
      assert.equal(pc.ok, true);

      // 重复注入幂等（返回 JSON 可序列化纯对象，不循环引用）
      const again = installSafetyProbe();
      assert.equal(again.alreadyInstalled, true);
      assert.doesNotThrow(() => JSON.stringify(again));
    } finally {
      console.error = silentSpy;
      console.error = originalConsoleError;
    }
  });
});

test('summarizeSuiteResults: 全 9 款通过 exitCode=0；缺 1 款或任 1 款失败 exitCode=1', () => {
  const okResults = GAME_IDS.map((id) => summarizeSafetyResult({
    id,
    pageErrors: [],
    crashes: [],
    consoleErrors: [],
    steps: passingSteps(2),
    expectedSteps: 2,
    stepsCompleted: 2,
  }));
  const suiteOk = summarizeSuiteResults(okResults);
  assert.equal(suiteOk.pass, true);
  assert.equal(suiteOk.exitCode, 0);

  const missingOne = summarizeSuiteResults(okResults.slice(0, 8));
  assert.equal(missingOne.pass, false);
  assert.equal(missingOne.exitCode, 1);
  assert.deepEqual(missingOne.missingIds, ['random-dice']);

  const oneFailed = okResults.map((item) => ({ ...item }));
  oneFailed[3] = { ...oneFailed[3], pass: false };
  assert.equal(summarizeSuiteResults(oneFailed).exitCode, 1);
});

test('页面辅助纯函数（expectTextInPage / boxheadInGameReadyInPage / healthSnapshotInPage）无外部依赖', () => {
  const doc = makeMockDom({ bodyText: '操作说明 返回', canvasSizes: [[390, 844, 390, 844]] });
  withMockBrowserGlobals({ windowObj: { getComputedStyle: () => ({ display: 'none' }) }, documentObj: doc, locationHref: 'http://127.0.0.1/x.html' }, () => {
    assert.equal(expectTextInPage({ text: '操作说明' }), true);
    assert.equal(expectTextInPage({ text: '不存在文本xyz' }), false);
    const snap = healthSnapshotInPage();
    assert.equal(snap.bodyExists, true);
    assert.equal(snap.hasSizedCanvas, true);
    assert.equal(boxheadInGameReadyInPage(), false, 'html 无 in-game class 时返回 false');
  });
});
