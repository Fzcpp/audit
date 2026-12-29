import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { collectAir1SnapshotInPage } from '../../tools/visual-regression/air1.mjs';
import { DEFAULT_GATE_THRESHOLDS } from '../../tools/visual-regression/checks.mjs';

const savedGlobals = {};

function stubPageEnv(initialAdapter) {
  savedGlobals.window = globalThis.window;
  savedGlobals.document = globalThis.document;
  savedGlobals.NodeFilter = globalThis.NodeFilter;
  globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 };
  globalThis.window = {
    __auditAdapter: initialAdapter,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  globalThis.document = {
    body: { nodeType: 1 },
    documentElement: { dataset: { auditAdapterState: 'ready' } },
    createTreeWalker: () => ({ nextNode: () => null }),
    getElementById: () => ({ id: 'air-canvas' }),
  };
}

afterEach(() => {
  for (const k of ['window', 'document', 'NodeFilter']) {
    if (savedGlobals[k] === undefined) delete globalThis[k];
    else globalThis[k] = savedGlobals[k];
  }
});

test('M155 collectAir1SnapshotInPage：读取前同步 refresh 并重新读取被替换的 __auditAdapter 对象', async () => {
  let refreshCalls = 0;
  const staleAdapter = {
    ready: true,
    kind: 'air1-webgl2',
    schema: 'audit-air1-adapter/1',
    error: null,
    renderedText: [],
    refresh() {
      refreshCalls += 1;
      window.__auditAdapter = {
        ready: true,
        kind: 'air1-webgl2',
        schema: 'audit-air1-adapter/1',
        error: null,
        renderedText: [{ text: '开始闯关', rect: [100, 200, 80, 25], source: 'webgl' }],
        refresh: staleAdapter.refresh,
      };
    },
  };
  stubPageEnv(staleAdapter);

  const snap = await collectAir1SnapshotInPage();
  assert.equal(refreshCalls, 1, '采集前必须触发一次同步 refresh 使快照与随后截图同帧');
  assert.deepEqual(snap.renderedText, [{ text: '开始闯关', rect: [100, 200, 80, 25], source: 'webgl' }],
    'publishAdapter 每次替换 __auditAdapter 对象引用，refresh 后必须重读 window.__auditAdapter 而非旧变量');
  assert.equal(snap.ready, true);
  assert.equal(snap.kind, 'air1-webgl2');
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98, 'recall 阈值不得因同步刷新而放宽');
});

test('M155 collectAir1SnapshotInPage：ready=false 或未提供 refresh 时不调用，refresh 抛错也不穿透采集', async () => {
  const notReady = { ready: false, kind: 'air1-webgl2', renderedText: [], refresh() { throw new Error('must not call when not ready'); } };
  stubPageEnv(notReady);
  const s1 = await collectAir1SnapshotInPage();
  assert.deepEqual(s1.renderedText, []);

  const throwing = {
    ready: true,
    kind: 'air1-webgl2',
    schema: 'audit-air1-adapter/1',
    error: null,
    renderedText: [{ text: '玩法说明', rect: [1, 2, 60, 20], source: 'webgl' }],
    refresh() { throw new Error('draw fail'); },
  };
  stubPageEnv(throwing);
  const s2 = await collectAir1SnapshotInPage();
  assert.deepEqual(s2.renderedText, throwing.renderedText);
});
