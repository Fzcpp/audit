// M1258: clash-royale deck start-battle CTA and battle HUD layout regressions.
//
// Grounded in the real built game files
// (games/clash-royale/site/game.html + site/ui/game.css, DOM shapes from
// src/main.ts renderDeck/updateHand). The minimal DOM/CSS fixtures below are
// embedded verbatim from those files so this test is self-contained.
//
// Two real js-layout root causes are pinned:
//   1. Flex containers with an automatic main/cross size clamped by
//      min-height (`.btn { min-height: 44px }`, `.battle-start {
//      min-height: 54px !important }`, `.back-btn { min-height: 38px }`)
//      did not feed the min-height floor into flex layout:
//        - column flex `justify-content: center` (`#start-battle` label
//          stack) stayed top-aligned instead of centering in the 54px box;
//        - row flex `align-items: center` (`.back-btn`) never got a 38px
//          line cross size, so its label stayed at the top edge.
//   2. Flex `align-items: baseline` was treated as flex-start, so the HUD
//      `.battle-clock` phase label and `.clock-row` elixir rate sat at the
//      top of their line instead of sharing the `#timer` ("3:00") baseline.
//
// At viewport 1000x900 the deck CTA itself is a non-zero 300x54 box inside
// the fixed bottom bar (guards the old zero-size #start-battle probe report).
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  ALIGN,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  JUSTIFY,
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };
const BASELINE_ASCENT_RATIO = 0.8;

// ---------------------------------------------------------------------------
// Deterministic text measurement: line height comes straight from the
// resolved computed style so every box height is exact.
// ---------------------------------------------------------------------------
function measureTextRun(input) {
  const style = input.style && typeof input.style === 'object' ? input.style : {};
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
  const lineHeight = Number.isFinite(style.lineHeight) && style.lineHeight > 0
    ? style.lineHeight
    : fontSize * 1.2;
  return { width: Array.from(String(input.text)).length * fontSize * 0.6, height: lineHeight };
}

function parseRules(cssTexts) {
  const rules = [];
  let startOrder = 0;
  for (const css of cssTexts) {
    const parsed = parseCssTextToRules(css, { startOrder });
    rules.push(...parsed.rules);
    startOrder = parsed.nextOrder;
  }
  return rules;
}

function layoutDocument(html, cssTexts, viewport = VP) {
  const doc = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(parseRules(cssTexts));
  resolver.resolveTree(doc.documentElement, { viewport });
  const hooks = createResolverLayoutHooks(resolver, { viewport });
  const ctx = buildLayoutCallContext({
    viewport,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport }),
    measureTextRun,
    getSideTables: () => ({ transforms: resolver._tables.transforms }),
  }, hooks, {}, viewport);
  const res = layoutTree(doc.documentElement, ctx);
  return { doc, resolver, res };
}

function byId(doc, id) {
  return doc.getElementById(id);
}

function byClass(root, cls) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    try {
      const classes = (node.getAttribute?.('class') || '').split(/\s+/);
      if (classes.includes(cls)) out.push(node);
    } catch (_classError) {
      // Fall through to children.
    }
    for (const kid of node.childNodes || []) walk(kid);
  };
  walk(root);
  return out;
}

function boxOf(res, node) {
  const box = node ? res.nodes.get(node) : undefined;
  assert.ok(box, 'layout box exists');
  return box;
}

function elementChildren(node) {
  return (node?.childNodes || []).filter((kid) => kid && kid.nodeType === 1);
}

function firstTextNode(node) {
  for (const kid of node?.childNodes || []) {
    if (!kid || typeof kid !== 'object') continue;
    if (kid.nodeType === 3) return kid;
    const nested = firstTextNode(kid);
    if (nested) return nested;
  }
  return null;
}

function assertClose(actual, expected, eps, message) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

// 0.8em ascender model shared with air-font's fallback font metrics:
// baseline offset inside a line box = half-leading + ascent.
function lineBaselineOffset(lineHeight, fontSize) {
  return (lineHeight - fontSize) / 2 + fontSize * BASELINE_ASCENT_RATIO;
}

// ---------------------------------------------------------------------------
// Minimal embedded CSS extracted from games/clash-royale/site/ui/game.css
// ---------------------------------------------------------------------------
const BASE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; overflow: hidden; font-size: 15px; line-height: 1.5; }
[hidden] { display: none !important; }
button { font: inherit; color: inherit; border: 0; background: none; padding: 0; text-align: inherit; }
.screen { position: fixed; inset: 0; z-index: 20; }
.screen-panel {
  overflow-y: auto;
  padding: clamp(20px, 4vh, 48px) clamp(18px, 4vw, 56px);
  backdrop-filter: blur(7px);
}
.screen-panel > * { width: min(1180px, 100%); margin-inline: auto; }
.screen-head {
  display: flex;
  align-items: center;
  gap: 18px;
  padding-bottom: 18px;
  margin-bottom: 22px;
  border-bottom: 1px solid rgba(174, 208, 235, .28);
}
.screen-head h1 { font-size: clamp(1.6rem, 3.2vw, 2.4rem); letter-spacing: .06em; }
.kicker { font-size: .72rem; letter-spacing: .26em; }
.head-note { margin-top: 3px; font-size: .76rem; letter-spacing: .04em; }
.deck-head-stats { display: flex; align-items: stretch; gap: 8px; margin-left: auto; }
.avg-box, .deck-count-box {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 13px;
  border: 1px solid rgba(244, 196, 77, .34);
}
.avg-box span, .deck-count-box span { font-size: .68rem; letter-spacing: .06em; }
.avg-box b, .deck-count-box b { font-size: 1.3rem; }
.deck-count-box b { font-size: 1.05rem; }
.btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: .5rem;
  min-height: 44px;
  padding: 0 20px;
  font-weight: 800;
  letter-spacing: .06em;
}
.btn.big { min-height: 52px; font-size: 1.05rem; width: 100%; }
.back-btn { min-height: 38px; padding: 0 14px; }
.deck-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 332px;
  gap: 24px;
  align-items: start;
}
.deck-main { min-width: 0; }
.deck-slots {
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  gap: 7px;
  padding: 12px;
  border: 1px solid rgba(244, 196, 77, .34);
  margin-bottom: 22px;
}
.deck-slots .card { min-height: 0; border-width: 2px; }
.card {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 3 / 4;
  min-height: 128px;
  border-radius: 10px;
  border: 2px solid #7fa8c9;
  overflow: hidden;
}
.collection-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 9px;
}
.collection-head h2 { font-size: 1.06rem; }
.card-collection {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: 9px;
}
.deck-side {
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 14px;
  border: 1px solid rgba(244, 196, 77, .16);
}
.card-detail {
  min-height: 226px;
  padding: 12px;
  border: 1px solid rgba(244, 196, 77, .16);
}
.deck-battle-bar {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 20px;
  padding: 12px clamp(18px, 4vw, 56px) calc(12px + env(safe-area-inset-bottom));
  border-top: 1px solid rgba(244, 196, 77, .34);
}
.dbb-copy { display: flex; flex-direction: column; gap: 1px; margin-right: auto; }
.dbb-kicker { font-size: .58rem; letter-spacing: .24em; }
.dbb-copy b { font-size: .78rem; font-weight: 600; }
.battle-start {
  min-height: 54px !important;
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-top: 0;
}
.battle-start span { font-size: 1.02rem; letter-spacing: .08em; }
.battle-start small { font-size: .64rem; font-weight: 600; letter-spacing: .06em; }
.deck-battle-bar .battle-start {
  width: min(300px, 42vw);
  padding: 0 22px;
  flex: 0 0 auto;
}
#screen-deck { padding-bottom: 108px; }
@media (max-width: 1100px) {
  .deck-slots { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
`;

const BATTLE_CSS = `
.battle-ui { pointer-events: none; }
.battle-top {
  position: absolute;
  top: clamp(10px, 2vh, 20px);
  left: 50%;
  transform: translateX(-50%);
  width: min(1180px, 97vw);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.battle-side {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 210px;
  padding: 8px 15px;
  border: 1px solid rgba(244, 196, 77, .16);
}
.battle-side.enemy { border-left: 3px solid #ff4d4d; }
.battle-side.player { flex-direction: row-reverse; border-right: 3px solid #3d9cff; }
.side-badge {
  flex: 0 0 38px;
  width: 38px; height: 38px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 1px solid currentColor;
  font-size: 1.05rem;
}
.side-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.side-name { font-size: .76rem; letter-spacing: .08em; white-space: nowrap; }
.crown-row { display: flex; gap: 3px; }
.crown { width: 24px; height: 24px; display: grid; place-items: center; }
.battle-clock {
  position: relative;
  min-width: 190px;
  padding: 7px 22px 8px;
  border: 1px solid rgba(244, 196, 77, .34);
  background: rgba(13, 21, 33, .96);
  text-align: center;
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.phase-label { display: block; font-size: .62rem; letter-spacing: .16em; }
.clock-row { display: flex; align-items: baseline; justify-content: center; gap: 8px; }
.battle-clock b { font-size: 1.85rem; line-height: 1.05; letter-spacing: .04em; }
.elixir-rate {
  font-size: .68rem;
  padding: 1px 5px;
  border: 1px solid rgba(208, 92, 255, .35);
  border-radius: 3px;
}
.battle-bottom {
  position: absolute;
  left: 50%;
  bottom: max(8px, env(safe-area-inset-bottom));
  transform: translateX(-50%);
  width: min(1180px, 100vw);
  padding: 0 14px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
}
.elixir-row { width: min(570px, 94vw); display: flex; align-items: center; gap: 9px; }
.elixir-orb {
  flex: 0 0 60px;
  width: 60px; height: 60px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  border-radius: 50% 50% 50% 10px;
  border: 2px solid rgba(255, 206, 255, .5);
}
.elixir-orb span { font-size: .48rem; letter-spacing: .14em; }
.elixir-orb b { font-size: 1.42rem; line-height: 1; }
.elixir-bar {
  flex: 1;
  height: 24px;
  padding: 3px;
  gap: 3px;
  display: flex;
  border: 1px solid rgba(208, 92, 255, .4);
  border-radius: 5px;
}
.elixir-bar i { position: relative; flex: 1; }
.hand-row {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 12px;
  padding-bottom: 1px;
}
.next-wrap { display: flex; flex-direction: column; align-items: center; gap: 4px; padding-bottom: 9px; }
.next-wrap > span { font-size: .58rem; letter-spacing: .12em; }
.next-card { width: clamp(54px, 5vw, 66px); }
.next-card .card { min-height: 0; border-width: 1px; border-radius: 7px; }
.hand { display: flex; align-items: flex-end; gap: 0; padding: 0 4px; }
.hand .card {
  width: clamp(92px, 9vw, 112px);
  aspect-ratio: 4 / 5;
  min-height: 0;
  margin-left: -8px;
  border-width: 2px;
  border-radius: 8px;
}
.hand .card:first-child { margin-left: 0; }
.card.hand-card { min-height: 0; border-width: 2px; }
@media (max-width: 1100px) {
  .battle-side { min-width: 170px; }
}
`;

// ---------------------------------------------------------------------------
// Embedded deck DOM from games/clash-royale/site/game.html (#screen-deck)
// ---------------------------------------------------------------------------
function cardButton(className, label) {
  return `<button type="button" class="${className}" aria-label="${label}">`
    + `<span class="cost">3</span>`
    + `<span class="art"><img src="assets/icon.png" alt="" draggable="false"></span>`
    + `<span class="name">${label}</span>`
    + '</button>';
}

function deckHtml() {
  const slotCards = Array.from({ length: 8 }, (_, i) => cardButton('card rarity-common slot-card', `槽位${i + 1}`)).join('');
  const collectionCards = Array.from({ length: 8 }, (_, i) => cardButton('card rarity-common in-deck', `收藏${i + 1}`)).join('');
  return `
<html lang="zh-CN"><body>
<section class="screen screen-title" id="screen-title" hidden>
  <button class="menu-btn battle-cta" data-action="play">开始对战</button>
</section>
<section class="screen screen-panel" id="screen-deck">
  <header class="screen-head deck-head">
    <button class="btn ghost back-btn" data-back="title" aria-label="返回">← 返回</button>
    <div>
      <p class="kicker">BATTLE DECK</p>
      <h1>战斗卡组</h1>
      <p class="head-note">八张卡牌 · 平均圣水越低，循环越快</p>
    </div>
    <div class="deck-head-stats">
      <div class="avg-box"><span>平均圣水</span><b id="avg-cost">3.1</b></div>
      <div class="deck-count-box"><span>卡组</span><b id="deck-count">8/8</b></div>
    </div>
  </header>
  <div class="deck-layout">
    <div class="deck-main">
      <div class="deck-slots" id="deck-slots" aria-label="已选卡牌">${slotCards}</div>
      <div class="collection-head">
        <div><p class="kicker">CARD COLLECTION</p><h2>卡牌收藏</h2></div>
        <p>点击卡牌加入或移出卡组 · 共 <b id="collection-count">22</b> 张</p>
      </div>
      <div class="filter-tabs" id="card-filters" role="tablist">
        <button data-filter="all" class="active" role="tab">全部</button>
        <button data-filter="troop" role="tab">部队</button>
      </div>
      <div class="card-collection" id="card-collection">${collectionCards}</div>
    </div>
    <aside class="deck-side">
      <div id="card-detail-slot"><div class="card-detail" id="card-detail">骑士</div></div>
      <div class="deck-side-actions">
        <button class="btn ghost" id="random-deck">随机卡组</button>
        <button class="btn ghost" id="clear-deck">清空卡组</button>
      </div>
      <h2>预设卡组</h2>
      <div class="preset-list" id="preset-list">
        <button class="preset-btn"><b>平衡</b><small>预设</small></button>
      </div>
      <h2>对手难度</h2>
      <div class="seg" id="difficulty-picker" role="group">
        <button data-diff="easy">简单</button>
        <button data-diff="normal" class="active">普通</button>
        <button data-diff="hard">困难</button>
      </div>
    </aside>
  </div>
  <div class="deck-battle-bar">
    <div class="dbb-copy">
      <span class="dbb-kicker">BATTLE READY</span>
      <b id="deck-note">卡组就绪 · 平均 3.1 圣水</b>
    </div>
    <button class="btn primary big battle-start" id="start-battle">
      <span>开始对战</span>
      <small>进入皇家竞技场</small>
    </button>
  </div>
</section>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Embedded battle HUD DOM from games/clash-royale/site/game.html
// (#screen-battle) with the renderDeck/updateHand dynamic children.
// ---------------------------------------------------------------------------
function crownHtml(filled) {
  return `<span class="crown${filled ? ' filled' : ''}"></span>`;
}

function handCard() {
  return '<button type="button" class="card rarity-common hand-card" aria-label="手牌">'
    + '<span class="cost">3</span>'
    + '<span class="art"><img src="assets/icon.png" alt="" draggable="false"></span>'
    + '<span class="name">骑士</span>'
    + '<span class="key">1</span>'
    + '</button>';
}

function battleHtml() {
  const handCards = Array.from({ length: 4 }, () => handCard()).join('');
  const elixirSegments = Array.from({ length: 10 }, () => '<i></i>').join('');
  return `
<html lang="zh-CN"><body>
<section class="screen battle-ui" id="screen-battle">
  <header class="battle-top">
    <div class="battle-side enemy">
      <span class="side-badge" aria-hidden="true">♛</span>
      <div class="side-copy">
        <span class="side-name" id="enemy-name">红方 AI</span>
        <div class="crown-row" id="enemy-crowns">${crownHtml(true)}${crownHtml(false)}${crownHtml(false)}</div>
      </div>
    </div>
    <div class="battle-clock" id="battle-clock">
      <span class="phase-label" id="phase-label">常规时间</span>
      <div class="clock-row">
        <b id="timer">3:00</b>
        <span class="elixir-rate" id="elixir-rate">×1</span>
      </div>
    </div>
    <div class="battle-side player">
      <span class="side-badge" aria-hidden="true">♛</span>
      <div class="side-copy">
        <span class="side-name">你</span>
        <div class="crown-row" id="player-crowns">${crownHtml(true)}${crownHtml(true)}${crownHtml(false)}</div>
      </div>
    </div>
  </header>
  <button class="pause-float" id="pause-btn" title="暂停（Esc）" aria-label="暂停"></button>
  <div class="battle-bottom">
    <div class="elixir-row">
      <div class="elixir-orb">
        <span>圣水</span>
        <b id="elixir-count">5</b>
      </div>
      <div class="elixir-bar" id="elixir-bar">${elixirSegments}</div>
      <span class="elixir-cap">10</span>
    </div>
    <div class="hand-row">
      <div class="next-wrap">
        <span>下一张</span>
        <div class="next-card" id="next-card">${cardButton('card rarity-common', '巨人')}</div>
      </div>
      <div class="hand" id="hand" aria-label="手牌">${handCards}</div>
    </div>
  </div>
</section>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Deck screen: #start-battle box, CTA centering, columns, hidden subtree
// ---------------------------------------------------------------------------

test('M1258 deck 1000x900: #start-battle is a non-zero 300x54 box in the fixed bottom bar', () => {
  const { doc, res } = layoutDocument(deckHtml(), [BASE_CSS]);
  const start = byId(doc, 'start-battle');
  const bar = byClass(byId(doc, 'screen-deck'), 'deck-battle-bar')[0];
  const box = boxOf(res, start);
  const barBox = boxOf(res, bar);

  assert.equal(box.w, 300, 'min(300px, 42vw) resolves to 300px at 1000px viewport');
  assert.equal(box.h, 54, 'battle-start min-height 54px holds');
  assert.equal(box.x, 660, 'right-aligned inside the 40px bar padding');
  assert.equal(box.y, 834, 'bottom-anchored: 900 - 12 - 54');
  assert.ok(box.w > 0 && box.h > 0, '#start-battle never collapses to a zero-size box');
  assert.deepEqual([barBox.x, barBox.y, barBox.w, barBox.h], [0, 821, 1000, 79]);
  assert.ok(box.x + box.w <= VP.width && box.y + box.h <= VP.height, 'CTA stays inside the viewport');
});

test('M1258 deck 1000x900: #start-battle label stack is vertically centered in the 54px button', () => {
  const { doc, res } = layoutDocument(deckHtml(), [BASE_CSS]);
  const start = byId(doc, 'start-battle');
  const btn = boxOf(res, start);
  const [span, small] = elementChildren(start);
  const spanBox = boxOf(res, span);
  const smallBox = boxOf(res, small);

  const contentH = spanBox.h + 1 + smallBox.h;
  const expectedTop = btn.y + (btn.h - contentH) / 2;
  assert.ok(spanBox.h > 0 && smallBox.h > 0, 'both label lines have a height');
  assertClose(spanBox.y, expectedTop, 1e-3, 'first label line top centers inside the 54px min-height box');
  assertClose(smallBox.y, spanBox.y + spanBox.h + 1, 1e-3, 'small line follows the 1px flex column gap');
  assertClose(spanBox.y + contentH + (btn.h - contentH) / 2, btn.y + btn.h, 1e-3, 'bottom padding mirrors top');
});

test('M1258 deck 1000x900: .back-btn label is vertically centered in its 38px min-height button', () => {
  const { doc, res } = layoutDocument(deckHtml(), [BASE_CSS]);
  const back = byClass(byId(doc, 'screen-deck'), 'back-btn')[0];
  const btn = boxOf(res, back);
  const textNode = firstTextNode(back);
  assert.ok(textNode, 'back button has a text node');
  const textBox = boxOf(res, textNode);

  assert.equal(btn.h, 38, 'back-btn min-height 38px');
  const expectedTextY = btn.y + (btn.h - textBox.h) / 2;
  assertClose(textBox.y, expectedTextY, 1e-3, 'row flex align-items:center centers the label in the min-height box');
});

test('M1258 deck 1000x900: deck grid columns stay inside the viewport with no overlapping cards', () => {
  const { doc, res } = layoutDocument(deckHtml(), [BASE_CSS]);
  const deck = byId(doc, 'screen-deck');
  const layout = byClass(deck, 'deck-layout')[0];
  const main = byClass(deck, 'deck-main')[0];
  const side = byClass(deck, 'deck-side')[0];
  const slots = byId(doc, 'deck-slots');
  const collection = byId(doc, 'card-collection');

  const layoutBox = boxOf(res, layout);
  const mainBox = boxOf(res, main);
  const sideBox = boxOf(res, side);
  assert.deepEqual([layoutBox.x, layoutBox.w], [40, 920], 'min(1180px, 100%) wrapper folds against the 920px content box');
  assert.deepEqual([mainBox.x, mainBox.w], [40, 564], '1fr deck main column');
  assert.deepEqual([sideBox.x, sideBox.w], [628, 332], '332px right rail');
  assert.ok(sideBox.x + sideBox.w <= VP.width, 'right rail is fully inside the viewport');
  assert.ok(mainBox.x + mainBox.w <= sideBox.x, 'main and rail columns do not overlap');

  const slotCards = elementChildren(slots);
  assert.equal(slotCards.length, 8);
  const slotBox = boxOf(res, slots);
  const slotRects = slotCards.map((c) => boxOf(res, c));
  assert.deepEqual([slotRects[0].x, slotRects[1].x, slotRects[2].x, slotRects[3].x], [53, 189.25, 325.5, 461.75], '1100px breakpoint selects 4 columns');
  assert.ok(slotRects.every((b) => b.w > 0 && b.h > 0), 'deck slot cards are non-zero');
  assert.ok(slotRects[4].y > slotRects[0].y, 'eight slots wrap onto two rows');
  for (let i = 0; i < slotRects.length; i += 1) {
    const a = slotRects[i];
    assert.ok(a.x >= slotBox.x && a.x + a.w <= slotBox.x + slotBox.w + 1e-6, `slot ${i} stays inside the slots grid`);
    assert.ok(Math.abs(a.h - a.w * 4 / 3) <= 3, `slot ${i} keeps the 3/4 aspect ratio (w=${a.w}, h=${a.h})`);
    for (let j = i + 1; j < slotRects.length; j += 1) {
      const b = slotRects[j];
      const overlap = a.x < b.x + b.w - 1e-6 && b.x < a.x + a.w - 1e-6 && a.y < b.y + b.h - 1e-6 && b.y < a.y + a.h - 1e-6;
      assert.equal(overlap, false, `slot cards ${i} and ${j} must not overlap`);
    }
  }

  const collectionBox = boxOf(res, collection);
  const collectionCards = elementChildren(collection);
  assert.equal(collectionCards.length, 8);
  const firstCards = collectionCards.slice(0, 4).map((c) => boxOf(res, c));
  assert.deepEqual(firstCards.map((b) => b.x), [40, 183.25, 326.5, 469.75], 'auto-fill minmax(112px,1fr) lays out four columns');
  assert.ok(firstCards.every((b) => b.x + b.w <= collectionBox.x + collectionBox.w + 1e-6), 'collection cards stay inside their track');
});

test('M1258 deck: hidden screen subtree produces no layout boxes (display:none zeroes the subtree)', () => {
  const { doc, res } = layoutDocument(deckHtml(), [BASE_CSS]);
  const title = byId(doc, 'screen-title');
  const hiddenButton = byClass(title, 'battle-cta')[0];
  assert.equal(res.nodes.has(title), false, 'hidden #screen-title has no layout box');
  assert.equal(res.nodes.has(hiddenButton), false, 'descendants of a display:none parent have no layout box');
  assert.ok(res.nodes.has(byId(doc, 'screen-deck')), 'visible deck screen still lays out');
});

// ---------------------------------------------------------------------------
// Battle HUD: fixed top/bottom placement, baseline-aligned clock, hand cards
// ---------------------------------------------------------------------------

test('M1258 battle 1000x900: HUD top bar and clock are anchored inside the viewport', () => {
  const { doc, res } = layoutDocument(battleHtml(), [BASE_CSS, BATTLE_CSS]);
  const battle = byId(doc, 'screen-battle');
  const top = byClass(battle, 'battle-top')[0];
  const sides = byClass(battle, 'battle-side');
  const clock = byId(doc, 'battle-clock');
  const bottom = byClass(battle, 'battle-bottom')[0];

  const topBox = boxOf(res, top);
  assert.deepEqual([topBox.x, topBox.y, topBox.w], [15, 18, 970], 'width min(1180px,97vw)=970 centered by left:50% + translateX(-50%)');
  assert.ok(topBox.transform === undefined || Array.isArray(topBox.resolvedTransform));

  const enemyBox = boxOf(res, sides[0]);
  const clockBox = boxOf(res, clock);
  const playerBox = boxOf(res, sides[1]);
  assert.deepEqual([enemyBox.x, enemyBox.w], [15, 170], 'enemy panel at the top-left of the centered HUD row');
  assert.equal(playerBox.x + playerBox.w, 985, 'player panel at the top-right of the centered HUD row');
  assert.ok(clockBox.x >= enemyBox.x + enemyBox.w, 'clock starts after the enemy panel');
  assert.ok(clockBox.x + clockBox.w <= playerBox.x, 'clock ends before the player panel');
  assert.ok(clockBox.y >= 18 && clockBox.y + clockBox.h <= VP.height, 'clock stays in the top HUD band');

  const bottomBox = boxOf(res, bottom);
  assert.equal(bottomBox.x, 0, 'bottom HUD centers to x=0 after translateX(-50%)');
  assert.equal(bottomBox.w, 1000);
  assertClose(bottomBox.y + bottomBox.h, 892, 1e-3, 'bottom HUD anchored 8px above the viewport bottom');
});

test('M1258 battle 1000x900: #phase-label and #elixir-rate share the #timer baseline', () => {
  const { doc, res } = layoutDocument(battleHtml(), [BASE_CSS, BATTLE_CSS]);
  const clock = byId(doc, 'battle-clock');
  const phase = byId(doc, 'phase-label');
  const timer = byId(doc, 'timer');
  const rate = byId(doc, 'elixir-rate');
  const clockRow = byClass(clock, 'clock-row')[0];

  const clockBox = boxOf(res, clock);
  const phaseBox = boxOf(res, phase);
  const timerBox = boxOf(res, timer);
  const rateBox = boxOf(res, rate);
  const rowBox = boxOf(res, clockRow);

  const timerBaseline = timerBox.y + lineBaselineOffset(timerBox.h, 29.6);
  const phaseBaseline = phaseBox.y + lineBaselineOffset(phaseBox.h, 9.92);
  const rateTextH = rateBox.h - 4; // 1px border + 1px padding on both vertical edges
  const rateBaseline = rateBox.y + 2 + lineBaselineOffset(rateTextH, 10.88);

  assert.ok(phaseBox.y > timerBox.y + 5, `phase label must be pushed down to the timer baseline (y=${phaseBox.y}, timer.y=${timerBox.y})`);
  assert.ok(rateBox.y > timerBox.y + 5, `elixir rate must be pushed down to the timer baseline (y=${rateBox.y}, timer.y=${timerBox.y})`);
  assertClose(phaseBaseline, timerBaseline, 1e-3, 'phase label baseline aligns with the timer baseline');
  assertClose(rateBaseline, timerBaseline, 1e-3, 'elixir rate baseline aligns with the timer baseline');

  assertClose(phaseBox.y, timerBox.y + 14.004, 1e-2, 'phase label y = timer top + ascent difference');
  assertClose(rateBox.y, timerBox.y + 10.996, 1e-2, 'elixir rate y = timer top + ascent difference');
  assertClose(rowBox.y, timerBox.y, 1e-6, 'clock-row starts at the shared line top');
  assert.ok(rowBox.h >= timerBox.h, 'clock-row height covers the timer line');
  assert.ok(rateBox.y + rateBox.h <= rowBox.y + rowBox.h + 1e-6, 'baseline-aligned elixir rate stays inside the grown clock-row');
  assertClose(clockBox.h, 48.316, 1e-2, 'clock box grows to contain the baseline-aligned elixir rate descent');
  assert.ok(timerBox.y + timerBox.h <= clockBox.y + clockBox.h, 'timer stays inside the clock box');
});

test('M1258 battle 1000x900: hand cards apply aspect-ratio and stay inside the bottom HUD', () => {
  const { doc, res } = layoutDocument(battleHtml(), [BASE_CSS, BATTLE_CSS]);
  const battle = byId(doc, 'screen-battle');
  const hand = byId(doc, 'hand');
  const handRow = byClass(battle, 'hand-row')[0];
  const cards = elementChildren(hand);
  assert.equal(cards.length, 4);
  const handBox = boxOf(res, hand);
  const rowBox = boxOf(res, handRow);
  const rects = cards.map((c) => boxOf(res, c));

  for (const [i, b] of rects.entries()) {
    assert.equal(b.w, 92, `hand card ${i} width clamp(92px, 9vw, 112px)`);
    assert.ok(b.h > 90 && b.h < 118, `hand card ${i} has non-zero aspect-ratio height (${b.h})`);
    assert.ok(Math.abs(b.h - b.w * 5 / 4) <= 1.01, `hand card ${i} keeps the 4/5 ratio within the border-box tolerance (w=${b.w}, h=${b.h})`);
  }
  assert.deepEqual(rects.map((b) => b.x), [361, 445, 529, 613], 'cards overlap by the authored -8px margin-left');
  assert.ok(rects.every((b) => b.x >= handBox.x && b.x + b.w <= handBox.x + handBox.w + 1e-6), 'hand cards stay inside #hand');
  assertClose(rects[0].y + rects[0].h, rowBox.y + rowBox.h - 1, 1e-6, 'cards sit on the hand-row baseline (padding-bottom 1px)');
  assert.ok(handBox.y + handBox.h <= VP.height && rowBox.y + rowBox.h <= 892 + 1e-6, 'hand stays inside the viewport');
});

// ---------------------------------------------------------------------------
// Focused unit tests driving js-layout layoutTree with raw StyleRecords
// ---------------------------------------------------------------------------
const LEN_KEYS = {
  width: 'WIDTH', height: 'HEIGHT', minWidth: 'MIN_W', minHeight: 'MIN_H',
};
const F32_KEYS = {
  marginTop: 'MT', marginLeft: 'ML', marginRight: 'MR', marginBottom: 'MB',
  paddingTop: 'PT', paddingLeft: 'PL', paddingRight: 'PR', paddingBottom: 'PB',
  borderTop: 'BT', borderLeft: 'BL', borderRight: 'BR', borderBottom: 'BB',
  flexGrow: 'FLEX_GROW', flexShrink: 'FLEX_SHRINK', gapX: 'GAP_X', gapY: 'GAP_Y',
  fontSize: 'FONT_SIZE', lineHeight: 'LINE_HEIGHT',
};
const DISPLAY_NAMES = { block: DISPLAY.BLOCK, flex: DISPLAY.FLEX, 'inline-flex': DISPLAY.INLINE_FLEX };
const BOX_SIZING_NAMES = { 'content-box': BOX_SIZING.CONTENT_BOX, 'border-box': BOX_SIZING.BORDER_BOX };
const FLEX_DIR_NAMES = { row: FLEX_DIRECTION.ROW, column: FLEX_DIRECTION.COLUMN };
const ALIGN_NAMES = { stretch: ALIGN.STRETCH, center: ALIGN.CENTER, 'flex-start': ALIGN.FLEX_START, baseline: ALIGN.BASELINE };
const JUSTIFY_NAMES = { center: JUSTIFY.CENTER, 'flex-start': JUSTIFY.FLEX_START };

function localLength(value) {
  if (value === 'auto') return { u: UNIT.AUTO, v: 0 };
  if (typeof value === 'string' && value.endsWith('%')) return { u: UNIT.PCT, v: Number(value.slice(0, -1)) };
  if (typeof value === 'string' && value.endsWith('px')) return { u: UNIT.PX, v: Number(value.slice(0, -2)) };
  return { u: UNIT.PX, v: Number(value) };
}

function localStyle(spec = {}) {
  const rec = createStyleRecord();
  for (const [prop, key] of Object.entries(LEN_KEYS)) {
    if (spec[prop] === undefined) continue;
    const { u, v } = localLength(spec[prop]);
    writeStyleU32(rec, STYLE_U32[`${key}_U`], u);
    writeStyleF32(rec, STYLE_U32[`${key}_U`] + 1, v);
  }
  for (const [prop, key] of Object.entries(F32_KEYS)) {
    if (spec[prop] !== undefined) writeStyleF32(rec, STYLE_U32[key], spec[prop]);
  }
  if (spec.padding !== undefined) {
    for (const key of ['PT', 'PL', 'PR', 'PB']) writeStyleF32(rec, STYLE_U32[key], spec.padding);
  }
  if (spec.border !== undefined) {
    for (const key of ['BT', 'BL', 'BR', 'BB']) writeStyleF32(rec, STYLE_U32[key], spec.border);
  }
  if (spec.display !== undefined) writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY_NAMES[spec.display]);
  if (spec.boxSizing !== undefined) writeStyleU32(rec, STYLE_U32.BOX_SIZING, BOX_SIZING_NAMES[spec.boxSizing]);
  if (spec.flexDirection !== undefined) writeStyleU32(rec, STYLE_U32.FLEX_DIR, FLEX_DIR_NAMES[spec.flexDirection]);
  if (spec.alignItems !== undefined) writeStyleU32(rec, STYLE_U32.ALIGN_ITEMS, ALIGN_NAMES[spec.alignItems]);
  if (spec.justifyContent !== undefined) writeStyleU32(rec, STYLE_U32.JUSTIFY, JUSTIFY_NAMES[spec.justifyContent]);
  return rec;
}

function localEl(spec, children = []) {
  return { tag: 'DIV', children, record: localStyle(spec) };
}

function localText(value, spec = {}) {
  return { type: 'text', text: value, record: localStyle(spec) };
}

function localLayout(root, viewport = { width: 400, height: 300 }) {
  return layoutTree(root, {
    viewport,
    getStyleRecord: (node) => (node && node.record ? node.record : null),
    measureTextRun,
  });
}

test('M1258 unit: column flex min-height feeds justify-content:center', () => {
  const first = localEl({ width: 100, height: 20 });
  const second = localEl({ width: 100, height: 10 });
  const root = localEl({
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gapY: 1,
    width: 200,
    minHeight: 54,
    padding: 0,
  }, [first, second]);
  const res = localLayout(root);
  const rootBox = boxOf(res, root);
  const a = boxOf(res, first);
  const b = boxOf(res, second);
  assert.equal(rootBox.h, 54, 'auto height clamped to min-height 54');
  assertClose(a.y, (54 - 31) / 2, 1e-6, 'first item centered inside min-height main size');
  assertClose(b.y, a.y + 20 + 1, 1e-6, 'second item follows gap');
  assertClose(b.y + b.h, 54 - (54 - 31) / 2, 1e-6, 'bottom padding mirrors top');
});

test('M1258 unit: row flex min-height feeds align-items cross size (center and stretch)', () => {
  const centeredChild = localEl({ width: 20, height: 10 });
  const centered = localEl({
    display: 'flex',
    alignItems: 'center',
    width: 200,
    minHeight: 40,
    padding: 0,
  }, [centeredChild]);
  const res = localLayout(centered);
  assert.equal(boxOf(res, centered).h, 40);
  assertClose(boxOf(res, centeredChild).y, 15, 1e-6, '10px child centers in the 40px min-height cross size');

  const stretchedChild = localEl({ width: 20 });
  const stretched = localEl({
    display: 'flex',
    alignItems: 'stretch',
    width: 200,
    minHeight: 40,
    padding: 0,
  }, [stretchedChild]);
  const resStretch = localLayout(stretched);
  assert.equal(boxOf(resStretch, stretchedChild).h, 40, 'stretch child fills the min-height flex line');
});

test('M1258 unit: flex row align-items:baseline aligns text baselines', () => {
  const label = localEl({ width: 60, fontSize: 20, lineHeight: 24 }, [localText('3:00', { fontSize: 20, lineHeight: 24 })]);
  const phase = localEl({ width: 60, fontSize: 10, lineHeight: 15 }, [localText('常规', { fontSize: 10, lineHeight: 15 })]);
  const root = localEl({
    display: 'flex',
    alignItems: 'baseline',
    width: 300,
    padding: 0,
  }, [label, phase]);
  const res = localLayout(root);
  const labelBox = boxOf(res, label);
  const phaseBox = boxOf(res, phase);

  const labelBaseline = labelBox.y + lineBaselineOffset(24, 20);
  const phaseBaseline = phaseBox.y + lineBaselineOffset(15, 10);
  assertClose(labelBox.y, 0, 1e-6, 'tallest-ascent item anchors the line top');
  assertClose(phaseBox.y, 7.5, 1e-6, 'shorter item drops to share the baseline');
  assertClose(phaseBaseline, labelBaseline, 1e-6, 'both text baselines align');
  assert.equal(boxOf(res, root).h, 24, 'line cross size stays the tallest outer cross size when baseline descent fits');
});

test('M1258 unit: baseline alignment grows the line for a baseline-aligned descendant', () => {
  const tall = localEl({ width: 80, fontSize: 20, lineHeight: 24 }, [localText('3:00', { fontSize: 20, lineHeight: 24 })]);
  const padded = localEl({
    width: 80, fontSize: 10, lineHeight: 15, paddingTop: 1, paddingBottom: 1, border: 1,
  }, [localText('×1', { fontSize: 10, lineHeight: 15 })]);
  const root = localEl({ display: 'flex', alignItems: 'baseline', width: 200, padding: 0 }, [tall, padded]);
  const res = localLayout(root);
  const tallBox = boxOf(res, tall);
  const padBox = boxOf(res, padded);
  const rootBox = boxOf(res, root);

  // tall baseline = (24-20)/2 + 16 = 18; padded baseline = border 1 + padding 1 + (15-10)/2 + 8 = 12.5
  // padded drops by 5.5 -> y=5.5, bottom = 5.5 + 19 = 24.5 > tall 24 -> line grows to 24.5
  assertClose(tallBox.y, 0, 1e-6, 'tall item stays at line top');
  assertClose(padBox.y, 5.5, 1e-6, 'padded item aligns its inner text baseline to the tall baseline');
  assertClose(rootBox.h, 24.5, 1e-6, 'line cross size includes the shifted item descent');
});
