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
  const { deriveAir1TextEvidence } = await import('../../tools/visual-regression/air1.mjs');

  const modalText = { text: '新手教程说明文字', rect: [180, 112, 200, 40], source: 'webgl' };
  const bgText = { text: '背景菜单标题', rect: [100, 100, 200, 40], source: 'dom' };

  const strictOverlap = countTextOverlaps([modalText, bgText]);
  assert.ok(strictOverlap.textOverlapCount > 0, '两项均不标 occluded 的重叠必须计数');

  const occludedOverlap = countTextOverlaps([modalText, { ...bgText, occluded: true }]);
  assert.equal(occludedOverlap.textOverlapCount, 0, '任一项 occluded:true 时豁免重叠几何假阳性');

  const merged = deriveAir1TextEvidence({ renderedText: [modalText, { ...bgText, occluded: true }] });
  assert.equal(merged.renderedTexts.length, 2);
  assert.equal(merged.renderedTexts[1].occluded, true);
  assert.equal(merged.renderedTexts[1].source, 'webgl', 'AIR1 强制 webgl 纳入编造拦截');
  assert.equal(merged.renderedTexts[1].contractSource, 'dom', '原契约 source 保留在 contractSource 供审计');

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
  const { deterministicRandomInitScript, RANDOM_SEED, RANDOM_SEED_NOTE } = await import('../../tools/visual-regression/main-screen-gate.mjs');
  const { deriveAir1TextEvidence } = await import('../../tools/visual-regression/air1.mjs');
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

  const merged = deriveAir1TextEvidence({ renderedText: [{ text: '菜单', rect: [0, 0, 50, 20], source: 'dom' }] });
  assert.equal(merged.renderedTexts[0].occluded, false);
  assert.equal(merged.renderedTexts[0].source, 'webgl');
  assert.equal(merged.renderedTexts[0].contractSource, 'dom');
});

test('M155 F12-F14 DOM runGameFlow 已退役：导出缺席、runAir1GameFlow 对缺失用例 fail-closed、buildFlowSummary 子集口径保留', async () => {
  const gate = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(gate.runGameFlow, undefined, '旧 DOM selector flow 已删除');
  assert.equal(gate.buildClickCandidatePoints, undefined);
  assert.equal(gate.filterClickablePoints, undefined);
  assert.equal(typeof gate.runAir1GameFlow, 'function');
  // 缺 FLOW_CASES 用例定义时 AIR1 flow fail-closed（不启浏览器）
  const missing = await gate.runAir1GameFlow(
    { async newContext() { throw new Error('must not open context'); } },
    { auditUrl: 'http://synthetic/x' },
    null,
    'unknown-game',
  );
  assert.equal(missing.flowPass, false);
  assert.ok(missing.failed.includes('flow-case-missing'));
  assert.equal(missing.notApplicable, true);

  const flows = [
    { game: 'boxhead', flowPass: true },
    { game: 'metro-dash', flowPass: false },
  ];
  assert.deepEqual(gate.buildFlowSummary(flows, ['boxhead', 'metro-dash']), { flowsTotal: 2, flowsPassed: 1, pass: false });
  assert.deepEqual(gate.buildFlowSummary(flows, ['boxhead']), { flowsTotal: 1, flowsPassed: 1, pass: true });
  assert.equal(gate.buildFlowSummary([], []).pass, false);
  assert.equal(gate.resolveFlowOriginalUrl('http://127.0.0.1:9999', 'D:/nonexistent-site-root', 'boxhead', new Map()), null);
});

test('M499 F15 #floaters/.floater 瞬时战斗飘字采样排除：常量、纯函数与页面采集器一致，阈值不变', async () => {
  const {
    FLOATER_EXCLUDE_SELECTOR,
    isFloaterAncestor,
    collectVisibleTextsInPage,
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
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1DiffRatioMax, 0.02);
});

test('M155 F16 DOM 点击候选点助手已退役：AIR1 只按 renderedText rect 中心点击', async () => {
  const gate = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(gate.buildClickCandidatePoints, undefined);
  assert.equal(gate.filterClickablePoints, undefined);
  const { findAir1ClickablePoint } = await import('../../tools/visual-regression/air1.mjs');
  const hit = findAir1ClickablePoint([{ text: '开始游戏', rect: [100, 200, 200, 50], source: 'webgl' }], '开始游戏');
  assert.deepEqual({ x: hit.x, y: hit.y }, { x: 200, y: 225 });
  assert.equal(findAir1ClickablePoint([{ text: '其他', rect: [0, 0, 10, 10] }], '开始游戏'), null);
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
