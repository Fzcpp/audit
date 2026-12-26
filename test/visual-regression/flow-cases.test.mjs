import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FLOW_CASES,
  FLOW_GAME_IDS,
  isEntryShown,
  matchesExpectation,
  collectStateInPage,
  browserConditionSnapshot,
  expectInBrowser,
} from '../../tools/visual-regression/flow-cases.mjs';
import { DEFAULT_GAMES, parseArgs } from '../../tools/visual-regression/main-screen-gate.mjs';

const shownEntry = (overrides = {}) => ({
  exists: true,
  hidden: false,
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  ...overrides,
});

test('M499 F1 FLOW_CASES 精确覆盖 9 款默认游戏，均有中文 label、非空 steps 与 expect', () => {
  assert.equal(FLOW_GAME_IDS.length, 9);
  assert.deepEqual([...FLOW_GAME_IDS].sort(), [...DEFAULT_GAMES].sort());
  assert.deepEqual(Object.keys(FLOW_CASES).sort(), [...DEFAULT_GAMES].sort());
  for (const id of FLOW_GAME_IDS) {
    const flow = FLOW_CASES[id];
    assert.equal(typeof flow.label, 'string');
    assert.ok(flow.label.length > 0, `${id} label 非空`);
    assert.ok(Array.isArray(flow.steps) && flow.steps.length > 0, `${id} steps 非空`);
    assert.ok(flow.expect && typeof flow.expect === 'object', `${id} expect 存在`);
    assert.ok(Object.keys(flow.expect).length > 0, `${id} expect 非空`);
    for (const step of flow.steps) {
      assert.equal(typeof step.selector, 'string');
      assert.ok(step.selector.length > 0);
    }
    assert.equal(Object.isFrozen(flow), true);
    assert.equal(Object.isFrozen(flow.steps), true);
  }
});

test('M499 F2 isEntryShown 覆盖 hidden/display:none/visibility:hidden/opacity:0/不存在 五种负例', () => {
  assert.equal(isEntryShown(shownEntry()), true);
  assert.equal(isEntryShown(shownEntry({ hidden: true })), false);
  assert.equal(isEntryShown(shownEntry({ display: 'none' })), false);
  assert.equal(isEntryShown(shownEntry({ visibility: 'hidden' })), false);
  assert.equal(isEntryShown(shownEntry({ opacity: '0' })), false);
  assert.equal(isEntryShown(shownEntry({ opacity: '0.01' })), false);
  assert.equal(isEntryShown({ exists: false, hidden: false, display: 'block', visibility: 'visible', opacity: '1' }), false);
  assert.equal(isEntryShown(null), false);
  assert.equal(isEntryShown(undefined), false);
});

test('M499 F3 羊了个羊菜单隐藏但教程仍可见：fail-closed 判 false 且 failed 点名 #tutorial', () => {
  const expect = FLOW_CASES['sheep-sheep'].expect;
  const stateMap = {
    '#menu': shownEntry({ display: 'none' }),
    '#tutorial': shownEntry(),
    '#hud': shownEntry(),
    '#play-ui': shownEntry({ display: 'none' }),
  };
  const res = matchesExpectation(stateMap, expect);
  assert.equal(res.ok, false);
  assert.ok(res.failed.includes('#tutorial'), `failed 应包含 #tutorial，实得 ${JSON.stringify(res.failed)}`);

  const closedMap = { ...stateMap, '#tutorial': shownEntry({ visibility: 'hidden' }) };
  assert.equal(matchesExpectation(closedMap, expect).ok, true);
});

test('M499 F4 boxhead #menu 无 hidden 但 CSS display:none 判未显示，满足 notVisible', () => {
  const menuEntry = shownEntry({ hidden: false, display: 'none' });
  assert.equal(isEntryShown(menuEntry), false);
  const res = matchesExpectation({
    '#menu': menuEntry,
    '#hud': shownEntry(),
    __html__: { classList: ['in-game'] },
    __body__: { classList: [] },
  }, FLOW_CASES.boxhead.expect);
  assert.deepEqual(res, { ok: true, failed: [] });

  const badHtml = matchesExpectation({
    '#menu': menuEntry,
    '#hud': shownEntry(),
    __html__: { classList: [] },
  }, FLOW_CASES.boxhead.expect);
  assert.equal(badHtml.ok, false);
  assert.ok(badHtml.failed.includes('html.in-game'));
});

test('M499 F5 random-dice 菜单节点从 DOM 移除（exists:false）满足 notVisible', () => {
  const res = matchesExpectation({
    '.screen.menu': { exists: false },
    '.screen.difficulty': { exists: false },
    '.hud': shownEntry(),
  }, FLOW_CASES['random-dice'].expect);
  assert.deepEqual(res, { ok: true, failed: [] });

  const stillVisible = matchesExpectation({
    '.screen.menu': shownEntry(),
    '.screen.difficulty': { exists: false },
    '.hud': shownEntry(),
  }, FLOW_CASES['random-dice'].expect);
  assert.equal(stillVisible.ok, false);
  assert.ok(stillVisible.failed.includes('.screen.menu'));
});

test('M499 F6 click 前后 stateMap 分别判 false/true，失败详情非模糊 true', () => {
  const flow = FLOW_CASES['metro-dash'];
  const before = {
    '#start-btn': shownEntry(),
    '#start-overlay': shownEntry(),
    __body__: { classList: ['state-menu'] },
    __html__: { classList: [] },
  };
  const beforeRes = matchesExpectation(before, flow.expect);
  assert.equal(beforeRes.ok, false);
  assert.ok(beforeRes.failed.includes('#start-overlay'));
  assert.ok(beforeRes.failed.includes('body.state-running'));

  const after = {
    '#start-btn': shownEntry(),
    '#start-overlay': shownEntry({ display: 'none' }),
    __body__: { classList: ['state-running'] },
    __html__: { classList: [] },
  };
  assert.deepEqual(matchesExpectation(after, flow.expect), { ok: true, failed: [] });
  assert.equal(matchesExpectation(null, flow.expect).ok, false);
  assert.equal(matchesExpectation(after, null).ok, false);
});

test('M499 F7 anyVisible 至少一个可见通过、全不可见/空数组失败', () => {
  const expect = { anyVisible: ['#hud', '#play-ui'] };
  assert.equal(matchesExpectation({ '#play-ui': shownEntry() }, expect).ok, true);
  const none = matchesExpectation({ '#hud': shownEntry({ display: 'none' }) }, expect);
  assert.equal(none.ok, false);
  assert.ok(none.failed.length > 0);
  assert.equal(matchesExpectation({}, { anyVisible: [] }).ok, false);
});

test('M499 F8 浏览器自包含函数无外部依赖、源码禁 eval(/new Function(，且结果与纯函数一致', () => {
  const srcPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/visual-regression/flow-cases.mjs');
  const src = fs.readFileSync(srcPath, 'utf8');
  assert.equal(new RegExp("\\beval\\s*\\(").test(src), false, "no dynamic eval in flow-cases");
  assert.equal(new RegExp("\\bnew\\s+Function\\s*\\(").test(src), false, "no Function constructor in flow-cases");
  assert.equal(collectStateInPage, browserConditionSnapshot);

  const dom = {
    '#menu': { hidden: false, display: 'none', visibility: 'visible', opacity: '1', classes: [] },
    '#tutorial': { hidden: true, display: 'block', visibility: 'visible', opacity: '1', classes: [] },
    '#hud': { hidden: false, display: 'flex', visibility: 'visible', opacity: '1', classes: [] },
  };
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.document = {
    querySelector: (sel) => {
      const item = dom[sel];
      if (!item) return null;
      return { hidden: item.hidden, classList: item.classes };
    },
    body: { classList: ['in-play'] },
    documentElement: { classList: ['in-game'] },
  };
  globalThis.window = {
    getComputedStyle: (el) => {
      const found = Object.values(dom).find((d) => d.classes === el.classList);
      return { display: found.display, visibility: found.visibility, opacity: found.opacity };
    },
  };
  try {
    const condition = FLOW_CASES['sheep-sheep'];
    const snap = browserConditionSnapshot(condition);
    assert.equal(snap['#menu'].exists, true);
    assert.equal(snap['#menu'].display, 'none');
    assert.equal(snap.__body__.classList.includes('in-play'), true);
    assert.equal(snap.__html__.classList.includes('in-game'), true);

    const pure = matchesExpectation(snap, condition.expect);
    const inBrowser = expectInBrowser({ condition, expect: condition.expect });
    assert.deepEqual(inBrowser, pure);
    assert.deepEqual(inBrowser, { ok: true, failed: [] });
    assert.equal(expectInBrowser({ condition, expect: condition.expect, forWait: true }), true);

    dom['#tutorial'].hidden = false;
    const stillOpen = expectInBrowser({ condition, expect: condition.expect });
    assert.deepEqual(stillOpen, matchesExpectation(browserConditionSnapshot(condition), condition.expect));
    assert.equal(stillOpen.ok, false);
    assert.ok(stillOpen.failed.includes('#tutorial'));
    assert.equal(expectInBrowser({ condition, expect: condition.expect, forWait: true }), false);
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('M499 F9 parseArgs 支持 --flow-only-original 布尔开关且默认 false', () => {
  assert.equal(parseArgs([]).flowOnlyOriginal, false);
  assert.equal(parseArgs(['--flow-only-original']).flowOnlyOriginal, true);
  assert.throws(() => parseArgs(['--flow-only-original=yes']), /未知参数/);
});

test('M499 F10 occluded 重叠豁免不削弱牙口：不标 occluded 照旧判红，occluded:true 跳过重叠但仍计 recall', async () => {
  const { countTextOverlaps, computeRecall, DEFAULT_GATE_THRESHOLDS } = await import('../../tools/visual-regression/checks.mjs');
  const { mergeAuditSnapshot } = await import('../../tools/visual-regression/main-screen-gate.mjs');

  const modalText = { text: '新手教程说明文字', rect: [180, 112, 200, 40], source: 'webgl' };
  const bgText = { text: '背景菜单标题', rect: [100, 100, 200, 40], source: 'dom' };

  const strictOverlap = countTextOverlaps([modalText, bgText]);
  assert.ok(strictOverlap.textOverlapCount > 0, '两项均不标 occluded 的重叠必须计数');

  const occludedOverlap = countTextOverlaps([modalText, { ...bgText, occluded: true }]);
  assert.equal(occludedOverlap.textOverlapCount, 0, '任一项 occluded:true 时豁免重叠几何假阳性');

  const merged = mergeAuditSnapshot({ renderedText: [modalText, { ...bgText, occluded: true }] });
  assert.equal(merged.renderedTexts.length, 2);
  assert.equal(merged.renderedTexts[1].occluded, true);
  assert.equal(merged.renderedTexts[1].source, 'dom');

  const recallWithOccluded = computeRecall([bgText], merged.renderedTexts);
  assert.equal(recallWithOccluded.total, 1);
  assert.equal(recallWithOccluded.matched, 1);
  assert.equal(recallWithOccluded.recall, 1);
  const recallIfDeleted = computeRecall([bgText], merged.renderedTexts.filter((t) => !t.occluded));
  assert.equal(recallIfDeleted.recall, 0, '被遮挡文字不能靠删除躲避 recall');

  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98);
  assert.equal(DEFAULT_GATE_THRESHOLDS.overlapRatioMin, 0.25);
});

test('M499 F11 确定性 Math.random 种子：同源两次注入产生相同序列，注记齐全', async () => {
  const vm = await import('node:vm');
  const { deterministicRandomInitScript, RANDOM_SEED, RANDOM_SEED_NOTE, mergeAuditSnapshot } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(RANDOM_SEED, 20261226);
  assert.ok(RANDOM_SEED_NOTE.includes('20261226'));
  assert.equal(new RegExp("\\beval\\s*\\(").test(deterministicRandomInitScript()), false);

  const runSequence = () => {
    const ctx = { Math: Object.create(Math) };
    vm.runInNewContext(deterministicRandomInitScript(), ctx);
    return [ctx.Math.random(), ctx.Math.random(), ctx.Math.random(), ctx.Math.random()];
  };
  const first = runSequence();
  assert.deepEqual(first, runSequence());
  assert.ok(first.every((v) => v >= 0 && v < 1));

  const merged = mergeAuditSnapshot({ renderedText: [{ text: '菜单', rect: [0, 0, 50, 20], source: 'dom' }] });
  assert.equal(merged.renderedTexts[0].occluded, false);
  assert.equal(merged.renderedTexts[0].source, 'dom');
});

async function createSyntheticBrowser(domSpec, onClick, options = {}) {
  const vm = await import('node:vm');
  const calls = { clicks: [] };
  const makeEntry = (sel) => domSpec[sel] || null;
  const nodeCache = new Map();
  const nodeFor = (sel) => {
    if (nodeCache.has(sel)) return nodeCache.get(sel);
    const item = makeEntry(sel);
    if (!item || item.exists === false) return null;
    const node = {
      _sel: sel,
      tagName: 'DIV',
      id: sel.startsWith('#') ? sel.slice(1) : '',
      hidden: item.hidden === true,
      disabled: item.disabled === true,
      get parentElement() {
        return item.parentSelector ? nodeFor(item.parentSelector) : null;
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(query) {
        let cur = node;
        while (cur) {
          const spec = makeEntry(cur._sel);
          if (query === '[inert]' && spec && spec.inert === true) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      getBoundingClientRect() {
        const b = item.rect || [10, 10, 120, 40];
        return { x: b[0], y: b[1], width: b[2], height: b[3] };
      },
      classList: item.classes || [],
    };
    nodeCache.set(sel, node);
    return node;
  };

  const documentMock = {
    querySelector: (sel) => nodeFor(sel),
    elementFromPoint(x, y) {
      if (options.hitTest) return options.hitTest(x, y, nodeFor);
      for (const [sel, item] of Object.entries(domSpec)) {
        if (sel.startsWith('__') || !item || item.exists === false || item.hitOverlay) continue;
        if (item.display === 'none' || item.hidden) continue;
        const b = item.rect || [10, 10, 120, 40];
        if (x >= b[0] && x <= b[0] + b[2] && y >= b[1] && y <= b[1] + b[3]) return nodeFor(sel);
      }
      return null;
    },
    get body() { return { classList: domSpec.__bodyClasses || [], parentElement: null }; },
    get documentElement() { return { classList: domSpec.__htmlClasses || [], parentElement: null }; },
  };
  const windowMock = {
    __auditAdapter: options.adapterReady === false ? { ready: false } : { ready: true },
    getComputedStyle(el) {
      const item = makeEntry(el._sel) || {};
      return {
        display: item.display || 'block',
        visibility: item.visibility || 'visible',
        opacity: item.opacity !== undefined ? String(item.opacity) : '1',
      };
    },
  };
  const sandbox = { document: documentMock, window: windowMock };
  const evalInPage = (fn, arg) => {
    const fnSrc = `(${fn.toString()})`;
    const script = arg === undefined ? `${fnSrc}()` : `${fnSrc}(${JSON.stringify(arg)})`;
    return vm.runInNewContext(script, sandbox);
  };

  const pageListeners = [];
  const page = {
    on(evt, fn) { if (evt === 'pageerror') pageListeners.push(fn); },
    off(evt, fn) {
      const idx = pageListeners.indexOf(fn);
      if (idx >= 0) pageListeners.splice(idx, 1);
    },
    async goto() {},
    async waitForTimeout() {},
    async waitForSelector(sel, opts = {}) {
      const deadline = Date.now() + Math.min(opts.timeout || 1000, 150);
      for (;;) {
        const visible = evalInPage((s) => {
          const el = document.querySelector(s);
          if (!el) return false;
          const cs = window.getComputedStyle(el);
          return !(el.hidden || !cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.01);
        }, sel);
        if (visible) return { selector: sel };
        if (Date.now() > deadline) throw new Error(`synthetic waitForSelector timeout: ${sel}`);
        await new Promise((r) => setTimeout(r, 3));
      }
    },
    async waitForFunction(fn, arg, opts = {}) {
      const deadline = Date.now() + Math.min(opts && opts.timeout ? opts.timeout : 1000, 250);
      for (;;) {
        let value = false;
        try { value = evalInPage(fn, arg); } catch { value = false; }
        if (value) return value;
        if (Date.now() > deadline) throw new Error('synthetic waitForFunction timeout');
        await new Promise((r) => setTimeout(r, 3));
      }
    },
    async evaluate(fn, arg) {
      return evalInPage(fn, arg);
    },
    mouse: {
      async click(x, y) {
        calls.clicks.push({ x, y });
        if (onClick) onClick(domSpec, x, y);
        if (options.emitPageErrorAfterClick) {
          for (const fn of pageListeners.slice()) fn(new Error('synthetic click boom'));
        }
      },
    },
  };
  const context = {
    async addInitScript() {},
    async newPage() { return page; },
    async close() {},
  };
  const browser = {
    async newContext(opts) {
      calls.lastContextOpts = opts;
      return context;
    },
  };
  return { browser, calls };
}

test('M499 F12 合成浏览器验证 runGameFlow：metro-dash 正例坐标真实点击 + flowPass true', async () => {
  const { runGameFlow } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const dom = {
    '#start-btn': { exists: true, display: 'block', rect: [100, 200, 200, 50] },
    '#start-overlay': { exists: true, display: 'flex', rect: [0, 0, 1280, 800] },
    __bodyClasses: ['state-menu'],
    __htmlClasses: [],
  };
  const { browser, calls } = await createSyntheticBrowser(dom, (state) => {
    state['#start-overlay'].display = 'none';
    state.__bodyClasses = ['state-running'];
  });
  const res = await runGameFlow(browser, { auditUrl: 'http://synthetic/audit/metro-dash/index.html', waitAdapterReady: true }, FLOW_CASES['metro-dash'], 'metro-dash');
  assert.equal(res.flowPass, true, `合成正例应通过，实得 reason=${res.reason} failed=${JSON.stringify(res.failed)}`);
  assert.equal(res.stepsRun, 1);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(calls.clicks, [{ x: 200, y: 225 }]);
  assert.equal(calls.lastContextOpts.viewport.width, 1280);
  assert.equal(calls.lastContextOpts.viewport.height, 800);
  assert.equal(calls.lastContextOpts.deviceScaleFactor, 1);
});

test('M499 F13 合成浏览器验证 runGameFlow：点击后状态未变与新增 pageerror 均 fail-closed', async () => {
  const { runGameFlow } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const domUnchanged = {
    '#start-btn': { exists: true, display: 'block', rect: [100, 200, 200, 50] },
    '#start-overlay': { exists: true, display: 'flex' },
    __bodyClasses: [],
  };
  const unchanged = await createSyntheticBrowser(domUnchanged, null);
  const resUnchanged = await runGameFlow(unchanged.browser, { url: 'http://synthetic/original', waitAdapterReady: false }, FLOW_CASES['metro-dash'], 'metro-dash');
  assert.equal(resUnchanged.flowPass, false);
  assert.ok(resUnchanged.failed.includes('#start-overlay'));
  assert.ok(resUnchanged.failed.includes('body.state-running'));
  assert.ok(resUnchanged.reason && resUnchanged.reason.length > 0);

  const domOk = {
    '#start-btn': { exists: true, display: 'block' },
    '#start-overlay': { exists: true, display: 'flex' },
    __bodyClasses: [],
  };
  const withErr = await createSyntheticBrowser(domOk, (state) => {
    state['#start-overlay'].display = 'none';
    state.__bodyClasses = ['state-running'];
  }, { emitPageErrorAfterClick: true });
  const resErr = await runGameFlow(withErr.browser, { url: 'http://synthetic/original', waitAdapterReady: false }, FLOW_CASES['metro-dash'], 'metro-dash');
  assert.equal(resErr.flowPass, false, 'expect 全过但点击后有 pageerror 也必须判失败');
  assert.equal(resErr.pageErrorsAfterClick, 1);
  assert.ok(resErr.reason.includes('pageerror'));
});

test('M499 F14 合成浏览器验证 runGameFlow：optional 步跳过、未知游戏 fail-closed、buildFlowSummary 子集口径', async () => {
  const { runGameFlow, buildFlowSummary, resolveFlowOriginalUrl } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const dom = {
    '#start-btn': { exists: true, display: 'block', rect: [50, 60, 100, 40] },
    '#menu': { exists: true, display: 'flex' },
    '#tutorial': { exists: true, display: 'none' },
    '#hud': { exists: true, display: 'none' },
    '#play-ui': { exists: false },
  };
  const { browser, calls } = await createSyntheticBrowser(dom, (state, x, y) => {
    if (Math.abs(x - 100) < 1 && Math.abs(y - 80) < 1) {
      state['#menu'].display = 'none';
      state['#hud'].display = 'flex';
    }
  });
  const res = await runGameFlow(browser, { url: 'http://synthetic/sheep', waitAdapterReady: false }, FLOW_CASES['sheep-sheep'], 'sheep-sheep');
  assert.equal(res.flowPass, true, `optional 教程步不可见时跳过仍应通过，实得 ${res.reason}`);
  assert.equal(res.stepsRun, 1);
  assert.equal(calls.clicks.length, 1);

  const missingCase = await runGameFlow(browser, { url: 'http://synthetic/x', waitAdapterReady: false }, null, 'unknown-game');
  assert.equal(missingCase.flowPass, false);
  assert.ok(missingCase.failed.includes('flow-case-missing'));

  const flows = [
    { game: 'boxhead', flowPass: true },
    { game: 'metro-dash', flowPass: false },
  ];
  assert.deepEqual(buildFlowSummary(flows, ['boxhead', 'metro-dash']), { flowsTotal: 2, flowsPassed: 1, pass: false });
  assert.deepEqual(buildFlowSummary(flows, ['boxhead']), { flowsTotal: 1, flowsPassed: 1, pass: true });
  assert.equal(buildFlowSummary([], []).pass, false);
  assert.equal(resolveFlowOriginalUrl('http://127.0.0.1:9999', 'D:/nonexistent-site-root', 'boxhead', new Map()), null);
});

test('M499 F15 #floaters/.floater 瞬时战斗飘字采样排除：常量、纯函数与页面采集器一致，阈值不变', async () => {
  const {
    FLOATER_EXCLUDE_SELECTOR,
    isFloaterAncestor,
    collectVisibleTextsInPage,
    collectAuditSnapshotInPage,
  } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const { DEFAULT_GATE_THRESHOLDS } = await import('../../tools/visual-regression/checks.mjs');
  assert.equal(FLOATER_EXCLUDE_SELECTOR, '#floaters, .floater');

  const inFloaters = { closest: (sel) => (sel === '#floaters, .floater' ? { id: 'floaters' } : null) };
  const inFloaterClass = { closest: (sel) => (sel === '#floaters, .floater' ? { className: 'floater' } : null) };
  const normalButton = { closest: () => null };
  assert.equal(isFloaterAncestor(inFloaters), true);
  assert.equal(isFloaterAncestor(inFloaterClass), true);
  assert.equal(isFloaterAncestor(normalButton), false);
  assert.equal(isFloaterAncestor(null), false);

  assert.ok(collectVisibleTextsInPage.toString().includes("closest('#floaters, .floater')"), '原版 sourceTexts 采集器必须跳过飘字容器');
  assert.ok(collectAuditSnapshotInPage.toString().includes("closest('#floaters, .floater')"), '降级 DOM 文本采集器必须跳过飘字容器');
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98);
  assert.equal(DEFAULT_GATE_THRESHOLDS.paintRatioMax, 0.08);
});

test('M499 F16 filterClickablePoints：中心被挡选未遮挡内点、中心可用优先中心、全挡返回 null', async () => {
  const { filterClickablePoints, buildClickCandidatePoints } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const rect = { x: 1092.2, y: 745.61, width: 167.33, height: 43.52 };
  const candidates = buildClickCandidatePoints(rect);
  assert.equal(candidates.length, 9);
  assert.deepEqual(candidates[0], { x: 1092.2 + 167.33 / 2, y: 745.61 + 43.52 / 2 });

  const badge = { x: 1150, y: 755, width: 130, height: 40 };
  const inBadge = (pt) => pt.x >= badge.x && pt.x <= badge.x + badge.width && pt.y >= badge.y && pt.y <= badge.y + badge.height;
  const chosen = filterClickablePoints(candidates, (pt) => !inBadge(pt));
  assert.ok(chosen, '中心被徽标挡住时应选到未遮挡内点');
  assert.equal(inBadge(chosen), false);
  assert.notDeepEqual(chosen, candidates[0]);
  assert.ok(chosen.x >= rect.x && chosen.x <= rect.x + rect.width && chosen.y >= rect.y && chosen.y <= rect.y + rect.height);

  assert.deepEqual(filterClickablePoints(candidates, () => true), candidates[0]);
  assert.equal(filterClickablePoints(candidates, () => false), null);
  assert.equal(filterClickablePoints([], () => true), null);
  assert.equal(filterClickablePoints(null, null), null);
});

test('M499 F17 ancestorHidden：自身可见但祖先 hidden/display:none 时判未显示，expectInBrowser 与纯函数一致', () => {
  assert.equal(isEntryShown(shownEntry({ ancestorHidden: true })), false);
  assert.equal(isEntryShown(shownEntry({ ancestorHidden: false })), true);
  assert.equal(isEntryShown(shownEntry({ ancestorHidden: undefined })), true);

  const wrap = { hidden: false, display: 'none', visibility: 'visible', parentElement: null, tagName: 'DIV' };
  const leaf = { hidden: false, display: 'block', visibility: 'visible', opacity: '1', parentElement: wrap, tagName: 'DIV' };
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  globalThis.document = {
    querySelector: (sel) => (sel === '#inner-btn' ? leaf : null),
    body: { classList: [] },
    documentElement: { classList: [] },
  };
  globalThis.window = {
    getComputedStyle: (el) => ({ display: el.display, visibility: el.visibility, opacity: el.opacity || '1' }),
  };
  try {
    const snap = browserConditionSnapshot({ expect: { visible: ['#inner-btn'] } });
    assert.equal(snap['#inner-btn'].display, 'block');
    assert.equal(snap['#inner-btn'].ancestorHidden, true);
    const resVisible = expectInBrowser({ expect: { visible: ['#inner-btn'] } });
    assert.deepEqual(resVisible, matchesExpectation(snap, { visible: ['#inner-btn'] }));
    assert.equal(resVisible.ok, false);
    assert.deepEqual(expectInBrowser({ expect: { notVisible: ['#inner-btn'] } }), { ok: true, failed: [] });

    wrap.hidden = true;
    wrap.display = 'block';
    assert.equal(expectInBrowser({ expect: { visible: ['#inner-btn'] } }).ok, false);
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('M499 F18 合成浏览器：目标中心被 #audit-ui-badge 覆盖时点击未遮挡内点并通过 flow', async () => {
  const { runGameFlow } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const btnRect = [1092.2, 745.61, 167.33, 43.52];
  const badgeRect = [1150, 750, 130, 48];
  const dom = {
    '#start-btn': { exists: true, display: 'block', rect: btnRect },
    '#hud': { exists: true, display: 'none', rect: [10, 10, 200, 40] },
    '#menu': { exists: true, display: 'block', rect: [0, 0, 400, 600] },
    __htmlClasses: [],
  };
  const inRect = (x, y, r) => x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
  const badgeNode = { tagName: 'DIV', id: 'audit-ui-badge', className: '' };
  const { browser, calls } = await createSyntheticBrowser(dom, (state, x, y) => {
    assert.equal(inRect(x, y, badgeRect), false, '点击不得落在徽标上');
    assert.equal(inRect(x, y, btnRect), true, '点击必须落在按钮内');
    state['#menu'].display = 'none';
    state['#hud'].display = 'block';
    state.__htmlClasses = ['in-game'];
  }, {
    hitTest: (x, y, nodeFor) => {
      if (inRect(x, y, badgeRect)) return badgeNode;
      if (inRect(x, y, btnRect)) return nodeFor('#start-btn');
      return null;
    },
  });
  const flowCase = {
    steps: [{ selector: '#start-btn' }],
    expect: { notVisible: ['#menu'], visible: ['#hud'], htmlClasses: ['in-game'] },
  };
  const res = await runGameFlow(browser, { url: 'http://synthetic/audit/boxhead', waitAdapterReady: false }, flowCase, 'boxhead');
  assert.equal(res.flowPass, true, `局部遮挡应绕开内点通过，实得 ${res.reason}`);
  assert.equal(res.stepsRun, 1);
  assert.equal(calls.clicks.length, 1);
  assert.notDeepEqual(calls.clicks[0], { x: btnRect[0] + btnRect[2] / 2, y: btnRect[1] + btnRect[3] / 2 });
});

test('M499 F19 合成浏览器：候选点全被外部覆盖层遮挡时 fail-closed，不硬点且 reason 写明遮挡者', async () => {
  const { runGameFlow } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const btnRect = [1092.2, 745.61, 167.33, 43.52];
  const dom = {
    '#start-btn': { exists: true, display: 'block', rect: btnRect },
    __htmlClasses: [],
  };
  const badgeNode = { tagName: 'DIV', id: 'audit-ui-badge', className: 'badge-root' };
  const { browser, calls } = await createSyntheticBrowser(dom, null, {
    hitTest: () => badgeNode,
  });
  const flowCase = { steps: [{ selector: '#start-btn' }], expect: { htmlClasses: ['in-game'] } };
  const res = await runGameFlow(browser, { url: 'http://synthetic/audit/boxhead', waitAdapterReady: false }, flowCase, 'boxhead');
  assert.equal(res.flowPass, false);
  assert.equal(res.stepsRun, 0);
  assert.equal(calls.clicks.length, 0, '全遮挡时不得执行 mouse.click');
  assert.ok(res.reason.includes('#audit-ui-badge'), `reason 应点名遮挡元素，实得 ${res.reason}`);
  assert.ok(res.reason.includes('遮挡'));
});

test('M499 F20 [inert] 祖先内目标拒绝点击 fail-closed；门脚本无 eval(/new Function(', async () => {
  const { runGameFlow } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const dom = {
    '#inert-wrap': { exists: true, display: 'block', inert: true, rect: [0, 0, 500, 500] },
    '#start-btn': { exists: true, display: 'block', parentSelector: '#inert-wrap', rect: [100, 100, 120, 40] },
    __htmlClasses: [],
  };
  const { browser, calls } = await createSyntheticBrowser(dom, null);
  const res = await runGameFlow(browser, { url: 'http://synthetic/inert', waitAdapterReady: false }, { steps: [{ selector: '#start-btn' }], expect: { htmlClasses: ['in-game'] } }, 'boxhead');
  assert.equal(res.flowPass, false);
  assert.equal(calls.clicks.length, 0);
  assert.ok(res.reason.includes('inert'), `reason 应说明 inert，实得 ${res.reason}`);

  const gateSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/visual-regression/main-screen-gate.mjs'), 'utf8');
  assert.equal(new RegExp('\\beval\\s*\\(').test(gateSrc), false);
  assert.equal(new RegExp('\\bnew\\s+Function\\s*\\(').test(gateSrc), false);
});
