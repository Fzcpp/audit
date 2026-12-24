import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { GAME_IDS, SAFETY_TRAJECTORIES, TRAJECTORY_CHECK_NAMES } from '../../tools/safety-audit/trajectories.mjs';
import { ACTION_WHITELIST, validateTrajectories, validateStep, NAMED_CHECK_NAMES } from '../../tools/safety-audit/run-safety-audit.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

const EXPECTED_NINE = [
  'boxhead',
  'metro-dash',
  'fruit-ninja',
  'brick-breaker',
  'crossy-road',
  'clash-royale',
  'flippy-knife',
  'sheep-sheep',
  'random-dice',
];

function cloneTrajectories() {
  return JSON.parse(JSON.stringify(SAFETY_TRAJECTORIES));
}

function findLowpolyRootForReadonlyChecks() {
  const candidates = [];
  if (process.env.AUDIT_GAMES_ROOT) candidates.push(path.dirname(path.resolve(process.env.AUDIT_GAMES_ROOT)));
  candidates.push(path.resolve(AUDIT_ROOT, '..'));
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    if (commonDir) candidates.push(path.dirname(path.resolve(commonDir)));
  } catch { /* ignore */ }
  return candidates.find((dir) => dir && fs.existsSync(path.join(dir, 'games', 'boxhead', 'lowpoly.json'))) || null;
}

test('GAME_IDS 与 SAFETY_TRAJECTORIES 精确覆盖文档指定 9 款（顺序、数量精确）', () => {
  assert.deepEqual(GAME_IDS, EXPECTED_NINE);
  assert.equal(GAME_IDS.length, 9);
  assert.deepEqual(SAFETY_TRAJECTORIES.map((t) => t.id), EXPECTED_NINE);
  assert.equal(SAFETY_TRAJECTORIES.length, 9);
  assert.equal(new Set(SAFETY_TRAJECTORIES.map((t) => t.id)).size, 9);
});

test('每款轨迹 viewport 合理、entryPath 相对安全、steps ≥ 6、首步 goto 且 validateTrajectories 通过', () => {
  assert.equal(validateTrajectories(SAFETY_TRAJECTORIES), true);
  assert.equal(NAMED_CHECK_NAMES.length, TRAJECTORY_CHECK_NAMES.length);

  for (const traj of SAFETY_TRAJECTORIES) {
    assert.equal(typeof traj.title, 'string');
    assert.ok(traj.title.length > 0);
    assert.ok(traj.entryPath.startsWith('site/'), `${traj.id} entryPath 应相对 site: ${traj.entryPath}`);
    assert.ok(!traj.entryPath.includes('..') && !traj.entryPath.includes('\\'));
    assert.ok(Number.isInteger(traj.viewport.width) && traj.viewport.width >= 100);
    assert.ok(Number.isInteger(traj.viewport.height) && traj.viewport.height >= 100);
    assert.ok(Array.isArray(traj.steps) && traj.steps.length >= 6, `${traj.id} 步骤数 >=6`);
    assert.equal(traj.steps[0].action, 'goto');

    const actionTypes = new Set(traj.steps.map((s) => s.action));
    assert.ok(actionTypes.has('click') || actionTypes.has('pressKey'), `${traj.id} 覆盖进入交互`);
    assert.ok(
      traj.steps.some((s) => s.action === 'pressKey' || s.action === 'keyDownUp' || s.action === 'mouseMove' || s.action === 'wheel' || s.action === 'click'),
      `${traj.id} 有交互动作`,
    );
    assert.ok(traj.steps.some((s) => /pause|help|menu|title|quit|back|shop|return/i.test(s.name)), `${traj.id} 覆盖菜单/帮助/暂停/返回语义`);

    for (const step of traj.steps) {
      assert.ok(step.action in Object.fromEntries(ACTION_WHITELIST.map((a) => [a, true])), `白名单动作 ${step.action}`);
      assert.ok(Array.isArray(step.evidence) && step.evidence.length >= 1, `${traj.id}/${step.name} 注明源码依据`);
      assert.equal(typeof step.name, 'string');
      if (step.action === 'evaluateCheck') {
        assert.ok(TRAJECTORY_CHECK_NAMES.includes(step.check));
        assert.equal(step.code, undefined);
      }
    }
  }
});

test('trajectories.mjs 源码纯 LF、0 个 node: 导入、无动态执行字面量', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'safety-audit', 'trajectories.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false, 'trajectories.mjs 含 CR');
  assert.equal(/\bfrom\s*['"]node:/.test(src), false);
  assert.equal(/\bimport\s*\(\s*['"]node:/.test(src), false);
  assert.equal(/\bnode:/.test(src), false);
  assert.equal(new RegExp('\\be' + 'val\\s*\\(').test(src), false);
  assert.equal(new RegExp('\\bnew\\s+' + 'Func' + 'tion\\b').test(src), false);
});

test('tools/safety-audit 与 test/safety-audit 全部 .mjs 文件纯 LF、无动态执行字面量', () => {
  for (const relDir of ['tools/safety-audit', 'test/safety-audit']) {
    const dir = path.join(AUDIT_ROOT, relDir);
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.mjs')) continue;
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      const label = `${relDir}/${name}`;
      assert.equal(raw.includes('\r'), false, `${label} 含 CR（必须纯 LF）`);
      const evalPattern = new RegExp('\\be' + 'val\\s*\\(');
      assert.equal(evalPattern.test(raw), false, `${label} 含动态执行字面量`);
      assert.equal(new RegExp('\\bnew\\s+' + 'Func' + 'tion\\b').test(raw), false, `${label} 含构造函数动态生成字面量`);
    }
  }
});

test('只读集成核对（games/site 可用时）：entryPath 文件存在，所有 #id 选择器在真实入口 HTML 中存在', (t) => {
  const root = findLowpolyRootForReadonlyChecks();
  if (!root) {
    t.skip('未找到 lowpoly-game 根（games/<id>/lowpoly.json），跳过跨目录只读选择器核对');
    return;
  }
  for (const traj of SAFETY_TRAJECTORIES) {
    const entryAbs = path.join(root, 'games', traj.id, traj.entryPath);
    assert.ok(fs.existsSync(entryAbs), `入口文件必须存在: ${entryAbs}`);
    const html = fs.readFileSync(entryAbs, 'utf8');
    const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const lowpolyJson = JSON.parse(fs.readFileSync(path.join(root, 'games', traj.id, 'lowpoly.json'), 'utf8'));
    assert.ok(lowpolyJson.title, `${traj.id} lowpoly.json 含 title`);
    assert.equal(traj.title, lowpolyJson.title, `${traj.id} title 与 lowpoly.json 一致`);
    if (traj.lowpolyEntry) {
      assert.equal(traj.lowpolyEntry, lowpolyJson.entry, `${traj.id} lowpolyEntry 与 manifest 一致`);
      const lowpolyEntryAbs = path.join(root, 'games', traj.id, 'site', lowpolyJson.entry);
      assert.ok(fs.existsSync(lowpolyEntryAbs), `lowpoly.json 声明入口存在: ${lowpolyEntryAbs}`);
    }

    for (const step of traj.steps) {
      for (const sel of [step.selector, step.expectSelector, step.expectHidden, step.expectSelectorHiddenAfter].filter(Boolean)) {
        const ids = [...sel.matchAll(/#([A-Za-z0-9_-]+)/g)].map((m) => m[1]);
        for (const id of ids) {
          assert.ok(htmlIds.has(id), `${traj.id}/${step.name} selector "${sel}" 引用的 #${id} 不存在于 games/${traj.id}/${traj.entryPath}`);
        }
      }
    }
  }
});

test('负例：evaluate / eval / 非白名单 action 一律抛错', () => {
  const cases = [
    { action: 'evaluate', code: 'alert(1)' },
    { action: 'eval' },
    { action: 'eval', code: '1+1' },
    { action: 'evaluateScript', script: 'alert(1)' },
    { action: 'javascript', code: 'window.close()' },
    { action: 'click', selector: '#ok', code: 'alert(1)' },
    { action: 'click', selector: '#ok', fn: () => 'alert(1)' },
    { action: 'evaluateCheck', check: 'alert(1)' },
    { action: 'evaluateCheck', check: '(() => { return true; })()' },
    { action: 'evaluateCheck' },
    { action: 'evaluateCheck', check: 'bodyNonEmpty', code: 'document.title' },
    { action: 'pressKey', key: 'Enter', script: 'console.log(1)' },
  ];
  for (const badStep of cases) {
    const list = cloneTrajectories();
    list[0].steps[2] = badStep;
    assert.throws(() => validateTrajectories(list), /轨迹校验失败/);
  }
});

test('负例：重复 gameId、未知游戏 id、数量不足/顺序错乱一律抛错', () => {
  const dup = cloneTrajectories();
  dup[1].id = dup[0].id;
  assert.throws(() => validateTrajectories(dup), /重复的游戏 ID|顺序错误/);

  const unknown = cloneTrajectories();
  unknown[2].id = 'switch-lab';
  assert.throws(() => validateTrajectories(unknown), /不是指定的 9 款游戏 ID/);

  const unknown2 = cloneTrajectories();
  unknown2[0].id = 'unknown-game';
  assert.throws(() => validateTrajectories(unknown2), /不是指定的 9 款游戏 ID/);

  const missing = cloneTrajectories().slice(0, 8);
  assert.throws(() => validateTrajectories(missing), /轨迹数量必须恰好为 9/);

  const swapped = cloneTrajectories();
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  assert.throws(() => validateTrajectories(swapped), /顺序错误/);
});

test('负例：负数 waitMs、非有限数值、空 selector、恶意 selector/字段抛错', () => {
  const badSteps = [
    { action: 'waitMs', ms: -1 },
    { action: 'waitMs', ms: -0.5 },
    { action: 'click', selector: '#ok', ms: -10 },
    { action: 'keyDownUp', key: 'ArrowUp', ms: -100 },
    { action: 'waitMs', ms: NaN },
    { action: 'waitMs', ms: Infinity },
    { action: 'wheel', x: 100, y: 100, deltaY: NaN },
    { action: 'wheel', x: 100, y: 100, deltaY: Infinity },
    { action: 'wheel', x: 100, y: 100 },
    { action: 'click', selector: '' },
    { action: 'click', selector: '   ' },
    { action: 'waitForSelector' },
    { action: 'click', selector: '<script>alert(1)</script>' },
    { action: 'click', selector: 'a', fn: '() => alert(1)' },
    { action: 'pressKey' },
    { action: 'pressKey', key: '' },
    { action: 'evaluate', selector: 'body', code: 'alert(1)' },
  ];
  for (const s of badSteps) {
    assert.throws(() => validateStep(s, 'neg'), /轨迹校验失败/, `应拒绝 ${JSON.stringify(s)}`);
  }
});

test('负例：函数字符串与注入型字符串字段被识别拒绝', () => {
  const list1 = cloneTrajectories();
  list1[0].steps[1].expectTextIncludes = '() => { window.__pwn = true; }';
  assert.throws(() => validateTrajectories(list1), /函数字符串|动态代码/);

  const list2 = cloneTrajectories();
  list2[0].steps[1].expectTextIncludes = 'const x = new ' + 'Func' + 'tion("return 1")';
  assert.throws(() => validateTrajectories(list2), /动态代码/);

  const list3 = cloneTrajectories();
  list3[0].steps[1].selector = '() => document.body';
  assert.throws(() => validateTrajectories(list3), /函数|selector/);
});

test('负例：非法 entryPath、viewport 与非白名单根字段抛错', () => {
  for (const entryPath of ['../package.json', '/etc/passwd', 'site/../secret', 'http://evil.example/x.html', 'C:/Windows/win.ini', 'site\\game.html']) {
    const list = cloneTrajectories();
    list[0].entryPath = entryPath;
    assert.throws(() => validateTrajectories(list), /轨迹校验失败/, `entryPath=${entryPath} 应被拒绝`);
  }
  const badViewport = cloneTrajectories();
  badViewport[0].viewport = { width: -390, height: 844 };
  assert.throws(() => validateTrajectories(badViewport), /viewport/);

  const tooFewSteps = cloneTrajectories();
  tooFewSteps[0].steps = tooFewSteps[0].steps.slice(0, 5);
  assert.throws(() => validateTrajectories(tooFewSteps), /至少包含 6 个步骤/);

  const extraFn = cloneTrajectories();
  extraFn[0].run = 'doSomething()';
  assert.throws(() => validateTrajectories(extraFn), /未知字段|代码/);
});

test('validateStep 允许合法白名单动作全集', () => {
  const good = [
    { action: 'goto' },
    { action: 'waitForSelector', selector: '#start' },
    { action: 'click', selector: 'button.primary', expectSelector: '#hud' },
    { action: 'pressKey', key: 'Escape' },
    { action: 'keyDownUp', key: 'Space', ms: 200 },
    { action: 'mouseMove', x: 100, y: 200 },
    { action: 'wheel', x: 100, y: 200, deltaY: -360 },
    { action: 'waitMs', ms: 0 },
    { action: 'waitMs', ms: 500 },
    { action: 'evaluateCheck', check: 'hasCanvasOrVisibleBody' },
  ];
  for (const step of good) {
    assert.equal(validateStep(step, 'ok'), true);
  }
});
