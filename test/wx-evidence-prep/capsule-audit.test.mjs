import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  CAPSULE_AVOIDANCE_ASSUMED,
  evaluateCapsuleOverlap,
  parseCssRules,
  rulePositionFacts,
  selectorRightAnchorTokens,
  auditGameCapsuleOverlap,
} from '../../tools/wx-evidence-prep/capsule-audit.mjs';

test('CSS 解析：普通规则、逗号选择器、@media 内层、注释剥离', () => {
  const css = `
    /* header comment with { brace } */
    .hud { position: fixed; top: 0; left: 0; right: 0; }
    .hud-right, .hud-left { display: flex; }
    @media (max-width: 600px) {
      .hud-right { padding: 6px; }
    }
    @keyframes spin { from { transform: rotate(0); } to { transform: rotate(1turn); } }
  `;
  const rules = parseCssRules(css);
  const selectors = rules.map((r) => r.selector);
  assert.ok(selectors.includes('.hud'));
  assert.ok(selectors.includes('.hud-right'));
  assert.ok(selectors.includes('.hud-left'));
  assert.equal(rules.filter((r) => r.selector === '.hud-right').length, 2, '基础规则 + 媒体规则应各一条');
  assert.equal(rules.find((r) => r.selector === '.hud-right' && r.inMedia).inMedia, true);
  assert.equal(selectors.some((s) => s === 'from' || s === 'to'), false, '@keyframes 内层不应产出元素规则');
});

test('位置事实：px/rem/em 数值解析，百分比与 var() 返回 null', () => {
  const facts = rulePositionFacts(new Map([
    ['position', 'absolute'],
    ['top', '12px'],
    ['right', '1.2rem'],
  ]));
  assert.equal(facts.position, 'absolute');
  assert.equal(facts.topPx, 12);
  assert.ok(Math.abs(facts.rightPx - 19.2) < 1e-9);
  const pct = rulePositionFacts(new Map([['right', '5%']]));
  assert.equal(pct.rightPx, null);
  const varFact = rulePositionFacts(new Map([['right', 'var(--gap)']]));
  assert.equal(varFact.rightPx, null);
});

test('右上语义：hud-right/hud-tr 命中，foot-right/dp-right 不误报', () => {
  assert.deepEqual(selectorRightAnchorTokens('.hud-right'), ['hud-right']);
  assert.deepEqual(selectorRightAnchorTokens('.hud-tr'), ['hud-tr']);
  assert.deepEqual(selectorRightAnchorTokens('.hud .hud-tr .meta'), ['hud-tr']);
  assert.deepEqual(selectorRightAnchorTokens('#hud-right-btn'), []);
  assert.deepEqual(selectorRightAnchorTokens('.foot-right'), []);
  assert.deepEqual(selectorRightAnchorTokens('.dp-right'), []);
  assert.deepEqual(selectorRightAnchorTokens('.toolbar'), []);
});

test('胶囊重叠判定（合成夹具）：显式定位落入避让区 → candidate；定位在区外 → no-candidate', () => {
  const css = `
    .hud { position: fixed; top: 0; right: 0; }
    .hud-right { position: absolute; top: 8px; right: 12px; }
    .hud .hud-tr-far { position: absolute; top: 8px; right: 240px; }
  `;
  const result = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: css }]);
  const near = result.findings.find((f) => f.selector === '.hud-right');
  assert.equal(near.verdict, 'candidate-overlap');
  assert.equal(near.evidenceLayer, 'pending-real-device-verify');
  const far = result.findings.find((f) => f.selector === '.hud .hud-tr-far');
  assert.equal(far.verdict, 'no-candidate');
  assert.equal(result.hasCandidate, true);
  assert.equal(result.candidateCount, 1);
});

test('胶囊 top 硬拒绝门（M128 R1 P2-3）：64px 临界内/外双侧锁定，top200/right10 与 right200 不误报', () => {
  const topMax = CAPSULE_AVOIDANCE_ASSUMED.topMaxPx;
  const verdictOf = (decl) => evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: `.hud-right { position: absolute; ${decl} }` }])
    .findings.find((f) => f.selector === '.hud-right').verdict;
  assert.equal(verdictOf(`top: ${topMax}px; right: 10px;`), 'candidate-overlap', 'top 恰在上界内应为候选');
  assert.equal(verdictOf(`top: ${topMax + 1}px; right: 110px;`), 'no-candidate', 'top 超上界 1px 即拒绝');
  assert.equal(verdictOf('top: 200px; right: 10px;'), 'no-candidate', 'top 200px 超上界须拒绝');
  assert.equal(verdictOf('top: 8px; right: 200px;'), 'no-candidate', 'right 超界须拒绝');

  const unpos = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: '.hud-tr { right: 200px; }' }]);
  assert.equal(unpos.findings.find((f) => f.selector === '.hud-tr').verdict, 'no-candidate', '无定位声明 right 超界也不得升级');

  const unposIn = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: '.hud-tr { right: 12px; }' }]);
  assert.equal(unposIn.findings.find((f) => f.selector === '.hud-tr').verdict, 'candidate-overlap', '无定位声明 right 落区仍为候选');
});

test('胶囊重叠判定：flex 子项 hud-right + 贴右上 .hud 容器 → candidate（子项继承）', () => {
  const css = `
    .hud { position: fixed; top: 0; right: 0; }
    .hud-right { display: flex; gap: 8px; }
  `;
  const result = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: css }]);
  const f = result.findings.find((x) => x.selector === '.hud-right');
  assert.equal(f.verdict, 'candidate-overlap');
  assert.match(f.basis, /贴右上角容器/);
});

test('胶囊重叠判定：hud-tr 子项声明 right 且祖先含 hud 语义 → candidate；无祖先语义的同名子项不升级', () => {
  const cssHud = `
    .hud-tl { left: 1.2rem; }
    .hud-tr { right: 1.2rem; min-width: 7rem; }
  `;
  const r1 = evaluateCapsuleOverlap([{ path: 'ui/game.css', kind: 'css', text: cssHud }]);
  assert.equal(r1.findings.find((f) => f.selector === '.hud-tr').verdict, 'candidate-overlap');

  const cssPlain = `
    .dt-tr { right: 1.2rem; }
  `;
  const r2 = evaluateCapsuleOverlap([{ path: 'ui/game.css', kind: 'css', text: cssPlain }]);
  assert.equal(r2.findings.length, 0, '无 hud/top 祖先语义的 dt-tr 不应命中右上语义');
});

test('胶囊重叠判定：底部元素（bottom 定位、foot-right 类名）不产出候选', () => {
  const css = `
    .foot-right { position: absolute; right: 1rem; bottom: 1rem; }
    .hud-bl { position: absolute; left: 1rem; bottom: 1rem; }
  `;
  const result = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: css }]);
  assert.equal(result.candidateCount, 0);
  assert.equal(result.findings.length, 0);
});

test('同名选择器基础规则 + 媒体规则去重：只计一条 candidate', () => {
  const css = `
    .hud { position: fixed; top: 0; right: 0; }
    .hud-right { display: flex; }
    @media (max-width: 600px) { .hud-right { padding: 6px; } }
  `;
  const result = evaluateCapsuleOverlap([{ path: 'styles.css', kind: 'css', text: css }]);
  assert.equal(result.findings.filter((f) => f.selector === '.hud-right').length, 1);
  assert.equal(result.candidateCount, 1);
});

test('HTML 内联 style 落入避让区 → candidate；<style> 块规则同样被扫', () => {
  const html = `
    <div class="hud" style="position: fixed; top: 4px; right: 10px;"></div>
    <style>.hud-right { position: absolute; top: 6px; right: 8px; }</style>
  `;
  const result = evaluateCapsuleOverlap([{ path: 'index.html', kind: 'html', text: html }]);
  assert.ok(result.findings.some((f) => f.verdict === 'candidate-overlap'), '应有内联或 style 块候选');
  for (const f of result.findings) assert.equal(f.evidenceLayer, 'pending-real-device-verify');
});

test('auditGameCapsuleOverlap：site 不存在 → pending 不硬失败；合成 site → ok 且子目录 CSS 被扫到', () => {
  const missing = auditGameCapsuleOverlap('no-such-game', path.join(os.tmpdir(), 'definitely-not-exists-wx-evidence'));
  assert.equal(missing.status, 'pending');
  assert.equal(missing.hasCandidate, false);
  assert.equal(missing.evidenceLayer, 'pending-real-device-verify');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-evidence-capsule-'));
  try {
    const site = path.join(root, 'demo-game', 'site');
    fs.mkdirSync(path.join(site, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(site, 'game.html'), '<html><body><div class="hud"></div></body></html>', 'utf8');
    fs.writeFileSync(path.join(site, 'ui', 'game.css'), '.hud { position: fixed; top: 0; right: 0; }\n.hud-right { display: flex; }\n', 'utf8');
    const audit = auditGameCapsuleOverlap('demo-game', site);
    assert.equal(audit.status, 'ok');
    assert.deepEqual(audit.cssFiles, ['ui/game.css']);
    assert.equal(audit.hasCandidate, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('假定避让区常量存在且带真机替换说明', () => {
  assert.equal(CAPSULE_AVOIDANCE_ASSUMED.topMaxPx, 64);
  assert.equal(CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx, 110);
  assert.match(CAPSULE_AVOIDANCE_ASSUMED.note, /getMenuButtonBoundingClientRect/);
});
