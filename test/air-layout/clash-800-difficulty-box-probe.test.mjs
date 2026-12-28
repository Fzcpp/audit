// M1487: clash-royale 800x997 "#difficulty-picker zero-size box" root-cause probe.
//
// Verdict pinned here (pure Node, no browser): CASE 1 — selector / hidden-state
// semantics, not a js-layout bug.
//
// Evidence grounded in the real built game files (games/clash-royale/site/
// game.html + ui/game.css, DOM shapes from demo/game.js renderDeck/startBattle):
//   1. `#difficulty-picker` is a `<div class="seg" role="group">` inside
//      `<aside class="deck-side">` inside `<section id="screen-deck" hidden>`
//      — it is NOT a button. Its option buttons are
//      `#difficulty-picker button[data-diff="easy|normal|hard"]`.
//   2. On the initial main menu (`#screen-title` visible, `#screen-deck`
//      hidden) `#screen-deck` computes `display: none` via `[hidden]`
//      (`[hidden] { display: none !important; }` in game.css:51 plus the UA
//      `[hidden]` rule). The layout tree emits NO box for hidden subtrees, so
//      `#difficulty-picker` / `#start-battle` measure 0x0 there — CSS-correct.
//   3. When the deck screen is active (`#main-menu .battle-cta` ->
//      openDeck() -> showScreen("deck") + renderDeck()), js-layout gives
//      `#difficulty-picker` a non-zero box at BOTH viewports, matching the
//      flex/grid spec arithmetic:
//        800x997 : 706x43.68 at (47, 2093.10); buttons 230.67x35.68
//        1000x900: 302x43.68 at (643, 830.06);  buttons 96x35.68
//      (706 = 736 - 2*14 padding - 2*1 border; (706 - 2 - 6 - 6) / 3 = 230.67;
//       rows stay non-zero in both full resolve and incremental dirty layout,
//       and the air-web-boot layoutFeedback provider returns the full rect
//       even though the element is below the scrollport's clip.)
//   4. At 800x997 the rendered deck content pushes `#difficulty-picker` to
//      y ~= 2093, far below the 997px viewport inside the scrollable
//      `#screen-deck` (`overflow-y: auto`; its clipRect is [0, 0, 800, 997]).
//      Real Chrome's M1457 click at (634, 2124) was therefore an out-of-
//      viewport CDP click (silent no-op, difficulty stayed at default). At
//      1000x900 the picker sits at y ~= 830, under the fixed bottom bar
//      (top y = 821) at scrollTop 0. Selecting a difficulty requires
//      scrolling `#screen-deck` so the option button is visible above the
//      bottom bar. `#start-battle` (inside the fixed `.deck-battle-bar`,
//      300x54 at both viewports) is always in view and starts the battle
//      with the default 8-card deck without touching the picker.
//   5. `#start-battle` lives inside `#screen-deck`, not on the main menu:
//      probing it on the title screen also yields 0x0 (hidden ancestor). The
//      verified main-menu entry selector is `#main-menu .battle-cta`
//      (data-action="play"), or `.deck-preview` (data-action="deck").
import './wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { StyleResolver, readStyleF32, readStyleU32 } from '../../src/air-style/resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import {
  DISPLAY,
  OVERFLOW,
  STYLE_U32,
  VISIBILITY,
} from '../../src/air-contracts/style-contract.mjs';
import { resolveGamesRoot } from '../../tools/m0/paths.mjs';

const VIEWPORTS = Object.freeze([
  Object.freeze({ label: '800x997', vp: Object.freeze({ width: 800, height: 997, dpr: 1 }) }),
  Object.freeze({ label: '1000x900', vp: Object.freeze({ width: 1000, height: 900, dpr: 1 }) }),
]);

// Verified selector chain for original Chrome and AIR virtual documents.
// Step targets are non-zero boxes on the stated screen; the difficulty option
// must be scrolled above the fixed bottom bar before clicking (below the fold
// at 800x997, behind the bar at 1000x900 at scrollTop 0).
export const CLASH_MENU_TO_BATTLE_STEPS = Object.freeze([
  Object.freeze({
    action: 'waitFor',
    onScreen: 'title',
    selector: '#screen-title:not([hidden])',
    reason: 'boot() calls showScreen("title") after loadModels(); also wait until #loading is hidden/pointer-events:none (0.45s .done transition + 520ms timeout)',
  }),
  Object.freeze({
    action: 'click',
    onScreen: 'title',
    expectScreen: 'deck',
    selector: '#main-menu .battle-cta',
    effect: 'data-action="play" -> openDeck() -> showScreen("deck") + renderDeck()',
  }),
  Object.freeze({
    action: 'scrollIntoView',
    onScreen: 'deck',
    expectScreen: 'deck',
    container: '#screen-deck',
    selector: '#difficulty-picker button[data-diff="hard"]',
    effect: 'optional difficulty selection; picker is below the fold at 800x997 and under the fixed .deck-battle-bar at 1000x900 at scrollTop 0',
  }),
  Object.freeze({
    action: 'click',
    onScreen: 'deck',
    expectScreen: 'deck',
    selector: '#difficulty-picker button[data-diff="hard"]',
    effect: 'difficultyPicker click handler matches e.target.closest("[data-diff]") -> settings.difficulty + applyDifficultyUI(); the #difficulty-picker container itself has no action',
  }),
  Object.freeze({
    action: 'click',
    onScreen: 'deck',
    expectScreen: 'battle',
    selector: '#start-battle',
    effect: 'startBattleBtn click -> startBattle() -> showScreen("battle") (requires deck.length === 8; default deck is ready)',
  }),
  Object.freeze({
    action: 'expect',
    onScreen: 'battle',
    visible: Object.freeze(['#screen-battle']),
    hidden: Object.freeze(['#screen-title', '#screen-deck']),
  }),
]);

// Minimal battle-only chain (no difficulty click) that works on both arms at
// both viewports because #start-battle is fixed above the fold.
export const CLASH_MENU_TO_BATTLE_QUICK_STEPS = Object.freeze([
  Object.freeze({ action: 'waitFor', onScreen: 'title', selector: '#screen-title:not([hidden])' }),
  Object.freeze({ action: 'click', onScreen: 'title', expectScreen: 'deck', selector: '#main-menu .battle-cta' }),
  Object.freeze({ action: 'click', onScreen: 'deck', expectScreen: 'battle', selector: '#start-battle' }),
  Object.freeze({
    action: 'expect',
    onScreen: 'battle',
    visible: Object.freeze(['#screen-battle']),
    hidden: Object.freeze(['#screen-title', '#screen-deck']),
  }),
]);

const DISPLAY_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(DISPLAY).map(([name, value]) => [value, name]),
));

// ---------------------------------------------------------------------------
// Deterministic text measurement (same contract as the existing clash
// air-layout regression): line height comes straight from resolved style.
// ---------------------------------------------------------------------------
function measureTextRun(input) {
  const style = input.style && typeof input.style === 'object' ? input.style : {};
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
  const lineHeight = Number.isFinite(style.lineHeight) && style.lineHeight > 0
    ? style.lineHeight
    : fontSize * 1.2;
  return { width: Array.from(String(input.text)).length * fontSize * 0.6, height: lineHeight };
}

function parseRules(cssTexts, startOrder = 0) {
  const rules = [];
  let order = startOrder;
  for (const css of cssTexts) {
    const parsed = parseCssTextToRules(css, { startOrder: order });
    rules.push(...parsed.rules);
    order = parsed.nextOrder;
  }
  return { rules, nextOrder: order };
}

function resolveAndLayout(doc, rules, viewport) {
  const resolver = new StyleResolver({});
  resolver.setRules(rules);
  resolver.resolveTree(doc.documentElement, { viewport });
  const hooks = createResolverLayoutHooks(resolver, { viewport });
  const ctx = buildLayoutCallContext({
    viewport,
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport }),
    measureTextRun,
    getSideTables: () => ({ transforms: resolver._tables.transforms }),
  }, hooks, {}, viewport);
  const res = layoutTree(doc.documentElement, ctx);
  return { resolver, res };
}

function boxOf(res, node) {
  assert.ok(node, 'node exists');
  const box = res.nodes.get(node);
  assert.ok(box, `layout box exists for ${node.id || node.tagName || 'node'}`);
  return box;
}

function assertClose(actual, expected, eps, message) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

function setScreen(doc, activeId) {
  for (const id of ['screen-title', 'screen-deck', 'screen-battle', 'screen-help', 'screen-settings', 'screen-result']) {
    const el = doc.getElementById(id);
    if (el) el.hidden = id !== activeId;
  }
}

function styleInfo(resolver, node, viewport) {
  const rec = resolver.resolveNode(node, { viewport });
  return {
    rec,
    display: DISPLAY_NAMES[readStyleU32(rec, STYLE_U32.DISPLAY)],
    visibility: readStyleU32(rec, STYLE_U32.VISIBILITY) === VISIBILITY.VISIBLE ? 'visible' : 'hidden',
    overflowY: readStyleU32(rec, STYLE_U32.OVERFLOW_Y),
  };
}

function findRealClashSite() {
  try {
    const gamesRoot = resolveGamesRoot(null, { requiredGames: ['clash-royale'] });
    const siteDir = path.join(gamesRoot, 'clash-royale', 'site');
    const htmlPath = path.join(siteDir, 'game.html');
    const cssPath = path.join(siteDir, 'ui', 'game.css');
    const jsPath = path.join(siteDir, 'demo', 'game.js');
    if (!existsSync(htmlPath) || !existsSync(cssPath)) return null;
    return {
      siteDir,
      html: readFileSync(htmlPath, 'utf8').replace(/\r\n?/g, '\n'),
      css: readFileSync(cssPath, 'utf8').replace(/\r\n?/g, '\n'),
      js: existsSync(jsPath) ? readFileSync(jsPath, 'utf8').replace(/\r\n?/g, '\n') : '',
    };
  } catch {
    return null;
  }
}

const REAL_SITE = findRealClashSite();

// ---------------------------------------------------------------------------
// Verbatim excerpts of the real game files used both for source-contract
// checks and as the self-contained reduced fixture when the games checkout
// is not available (standalone audit CI).
// ---------------------------------------------------------------------------
const FALLBACK_HTML = `<section class="screen screen-title" id="screen-title" hidden>
  <nav class="main-menu" id="main-menu" aria-label="主菜单">
    <button class="menu-btn battle-cta" data-action="play" data-autofocus>开始对战</button>
    <button class="deck-preview" data-action="deck" aria-label="编辑当前卡组">当前卡组</button>
  </nav>
</section>
<section class="screen screen-panel" id="screen-deck" hidden>
  <div class="deck-layout">
    <div class="deck-main"></div>
    <aside class="deck-side">
      <h2>对手难度</h2>
      <div class="seg" id="difficulty-picker" role="group" aria-label="对手难度">
        <button data-diff="easy">简单</button>
        <button data-diff="normal" class="active">普通</button>
        <button data-diff="hard">困难</button>
      </div>
    </aside>
  </div>
  <div class="deck-battle-bar">
    <button class="btn primary big battle-start" id="start-battle"><span>开始对战</span><small>进入皇家竞技场</small></button>
  </div>
</section>
<section class="screen battle-ui" id="screen-battle" hidden></section>`;

const FALLBACK_CSS_SNIPPETS = [
  '* { box-sizing: border-box; }',
  '[hidden] { display: none !important; }',
  '.screen[hidden] { display: none; }',
  '.screen { position: fixed; inset: 0; z-index: 20; }',
  '.screen-panel { overflow-y: auto; padding: clamp(20px, 4vh, 48px) clamp(18px, 4vw, 56px); }',
  '.screen-panel > * { width: min(1180px, 100%); margin-inline: auto; }',
  '.deck-layout { display: grid; grid-template-columns: minmax(0, 1fr) 332px; gap: 24px; align-items: start; }',
  '.deck-side { position: sticky; top: 0; display: flex; flex-direction: column; gap: 11px; padding: 14px; border: 1px solid rgba(244, 196, 77, .16); }',
  '.seg { display: flex; border: 1px solid var(--line); padding: 3px; gap: 3px; }',
  '.seg button { flex: 1; padding: 8px 6px; color: var(--muted); font-size: .82rem; font-weight: 700; transition: background .15s, color .15s; }',
  '.deck-battle-bar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; display: flex; align-items: center; justify-content: flex-end; gap: 20px;',
  '.deck-battle-bar .battle-start { width: min(300px, 42vw); padding: 0 22px; flex: 0 0 auto; }',
  '#screen-deck { padding-bottom: 108px; }',
  '.deck-layout { grid-template-columns: 1fr; }',
  '.deck-side { position: static; }',
];

function sourceContractCheck(site) {
  const html = site.html;
  const css = site.css;
  const js = site.js;

  const titleStart = html.indexOf('<section class="screen screen-title" id="screen-title" hidden>');
  assert.ok(titleStart >= 0, 'real title screen starts hidden in game.html');
  const titleEnd = html.indexOf('</section>', titleStart);
  const titleSection = html.slice(titleStart, titleEnd);
  assert.ok(titleSection.includes('id="main-menu"'), 'title has #main-menu');
  assert.ok(/<button class="menu-btn battle-cta" data-action="play"/.test(titleSection), 'main menu battle CTA is [data-action="play"]');
  assert.ok(/<button class="deck-preview" data-action="deck"/.test(titleSection), 'main menu deck preview is [data-action="deck"]');
  assert.equal(titleSection.includes('id="start-battle"'), false, '#start-battle is NOT on the main menu');
  assert.equal(titleSection.includes('id="difficulty-picker"'), false, '#difficulty-picker is NOT on the main menu');

  const deckStart = html.indexOf('<section class="screen screen-panel" id="screen-deck" hidden>');
  assert.ok(deckStart > titleEnd, 'deck screen starts hidden in game.html');
  const deckEnd = html.indexOf('</section>', deckStart);
  const deckSection = html.slice(deckStart, deckEnd);
  assert.ok(deckSection.includes('<aside class="deck-side">'), '#difficulty-picker lives in aside.deck-side');
  assert.ok(/<div class="seg" id="difficulty-picker" role="group"/.test(deckSection), '#difficulty-picker is a div.seg[role=group], not a button');
  assert.equal(/<button[^>]*id="difficulty-picker"/.test(deckSection), false, '#difficulty-picker is never a <button>');
  assert.ok(deckSection.includes('<button data-diff="easy">'), 'easy difficulty button is [data-diff="easy"]');
  assert.ok(deckSection.includes('<button data-diff="normal" class="active">'), 'normal difficulty button is [data-diff="normal"]');
  assert.ok(deckSection.includes('<button data-diff="hard">'), 'hard difficulty button is [data-diff="hard"]');
  assert.ok(/<div class="deck-battle-bar">[\s\S]*?id="start-battle"/.test(deckSection), '#start-battle lives in the fixed .deck-battle-bar inside #screen-deck');

  assert.ok(css.includes('[hidden] { display: none !important; }'), 'author [hidden] rule forces display:none');
  assert.ok(css.includes('.screen[hidden] { display: none; }'), '.screen[hidden] display:none rule present');
  assert.ok(css.includes('.seg { display: flex; border: 1px solid var(--line); padding: 3px; gap: 3px; }'), '.seg is a flex container with 3px padding/gap');
  assert.ok(css.includes('.seg button { flex: 1; padding: 8px 6px;'), '.seg buttons share width via flex:1');
  assert.ok(css.includes('.deck-battle-bar .battle-start {'), 'fixed bottom bar CTA rule present');
  assert.ok(css.includes('width: min(300px, 42vw);'), 'CTA width min(300px, 42vw)');
  assert.ok(/@media \(max-width: 980px\) \{[\s\S]*?\.deck-layout \{ grid-template-columns: 1fr; \}[\s\S]*?\.deck-side \{ position: static; \}/.test(css), '<=980px media query collapses deck to single column and makes deck-side static');

  if (js.length > 0) {
    assert.ok(js.includes('function showScreen(name)') && js.includes('el.hidden = key !== name;'), 'showScreen hides inactive screens via hidden attr');
    assert.ok(/case "play":\s*\n\s*openDeck\(\);/.test(js), 'menu play action opens the deck screen');
    assert.ok(/function openDeck\(\) \{\s*\n\s*renderDeck\(\);\s*\n\s*showScreen\("deck"\);/.test(js), 'openDeck renders the deck and shows #screen-deck');
    assert.ok(js.includes('difficultyPicker.addEventListener("click", (e) => {') && js.includes('const btn = e.target.closest("[data-diff]");'), 'difficulty selection is delegated to [data-diff] buttons');
    assert.ok(js.includes('startBattleBtn.addEventListener("click", () => {'), '#start-battle click handler exists');
    assert.ok(js.includes('function startBattle()') && js.includes('showScreen("battle");'), 'startBattle switches to #screen-battle');
  }
}

test('M1487 source contract: #difficulty-picker is div.seg inside hidden #screen-deck (not a button); option buttons use [data-diff]', () => {
  if (REAL_SITE) {
    sourceContractCheck(REAL_SITE);
    return;
  }
  const fallback = { html: FALLBACK_HTML, css: FALLBACK_CSS_SNIPPETS.join('\n'), js: '' };
  assert.ok(fallback.html.includes('<div class="seg" id="difficulty-picker" role="group"'), 'fallback fixture carries the real div.seg markup');
  assert.equal(/<button[^>]*id="difficulty-picker"/.test(fallback.html), false);
  assert.ok(fallback.html.includes('<button data-diff="hard">困难</button>'));
  assert.ok(fallback.html.includes('class="menu-btn battle-cta" data-action="play"'));
  assert.ok(fallback.css.includes('[hidden] { display: none !important; }'));
});

test('M1487 exported click sequence: verified selector chain for original & AIR virtual documents', () => {
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS.length, 6);
  assert.deepEqual(CLASH_MENU_TO_BATTLE_STEPS.map((s) => s.action), ['waitFor', 'click', 'scrollIntoView', 'click', 'click', 'expect']);
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS[1].selector, '#main-menu .battle-cta');
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS[2].container, '#screen-deck');
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS[2].selector, '#difficulty-picker button[data-diff="hard"]');
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS[3].selector, '#difficulty-picker button[data-diff="hard"]');
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS[4].selector, '#start-battle');
  assert.equal(CLASH_MENU_TO_BATTLE_QUICK_STEPS.map((s) => s.selector || '').includes('#start-battle'), true);
  assert.equal(CLASH_MENU_TO_BATTLE_QUICK_STEPS.some((s) => s.selector === '#difficulty-picker'), false);
  assert.equal(CLASH_MENU_TO_BATTLE_STEPS.some((s) => s.selector === '#difficulty-picker'), false, 'never click the #difficulty-picker container itself');
});

// ---------------------------------------------------------------------------
// Reduced CSS fixture (verbatim layout-relevant rules from real game.css,
// self-contained so it runs in standalone audit CI without games checkout).
// ---------------------------------------------------------------------------
const FIXTURE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { height: 100%; }
body { margin: 0; overflow: hidden; font-size: 15px; line-height: 1.5; }
[hidden] { display: none !important; }
button { font: inherit; color: inherit; border: 0; background: none; padding: 0; text-align: inherit; }
h1, h2, h3, p { margin: 0; padding: 0; }
.screen { position: fixed; inset: 0; z-index: 20; }
.screen[hidden] { display: none; }
.screen-panel { overflow-y: auto; padding: clamp(20px, 4vh, 48px) clamp(18px, 4vw, 56px); }
.screen-panel > * { width: min(1180px, 100%); margin-inline: auto; }
.deck-layout { display: grid; grid-template-columns: minmax(0, 1fr) 332px; gap: 24px; align-items: start; }
.deck-main { min-width: 0; }
.deck-side { position: sticky; top: 0; display: flex; flex-direction: column; gap: 11px; padding: 14px; border: 1px solid rgba(244, 196, 77, .16); }
.deck-side h2 { font-size: 1rem; letter-spacing: .12em; }
.seg { display: flex; border: 1px solid rgba(174, 208, 235, .14); padding: 3px; gap: 3px; }
.seg button { flex: 1; padding: 8px 6px; color: #93a6b8; font-size: .82rem; font-weight: 700; }
.deck-battle-bar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; display: flex; align-items: center; justify-content: flex-end; gap: 20px; padding: 12px clamp(18px, 4vw, 56px) 12px; border-top: 1px solid rgba(174, 208, 235, .14); }
.battle-start { min-height: 54px !important; display: flex; flex-direction: column; gap: 1px; margin-top: 0; }
.deck-battle-bar .battle-start { width: min(300px, 42vw); padding: 0 22px; flex: 0 0 auto; }
#screen-deck { padding-bottom: 108px; }
@media (max-width: 980px) {
  .deck-layout { grid-template-columns: 1fr; }
  .deck-side { position: static; }
}
`;

const FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN"><body>
<section class="screen screen-title" id="screen-title" hidden>
  <nav class="main-menu" id="main-menu">
    <button class="menu-btn battle-cta" data-action="play">开始对战</button>
    <button class="deck-preview" data-action="deck">当前卡组</button>
  </nav>
</section>
<section class="screen screen-panel" id="screen-deck" hidden>
  <div class="deck-layout">
    <div class="deck-main"><div class="deck-placeholder" style="height: 120px"></div></div>
    <aside class="deck-side">
      <h2>对手难度</h2>
      <div class="seg" id="difficulty-picker" role="group" aria-label="对手难度">
        <button data-diff="easy">简单</button>
        <button data-diff="normal" class="active">普通</button>
        <button data-diff="hard">困难</button>
      </div>
    </aside>
  </div>
  <div class="deck-battle-bar">
    <button class="btn primary big battle-start" id="start-battle"><span>开始对战</span><small>进入皇家竞技场</small></button>
  </div>
</section>
<section class="screen battle-ui" id="screen-battle" hidden></section>
</body></html>`;

const FIXTURE_EXPECTED = Object.freeze({
  '800x997': Object.freeze({
    deckSideW: 736, pickerX: 47, pickerW: 706, buttonW: 230 + 2 / 3, barY: 918, barH: 79,
  }),
  '1000x900': Object.freeze({
    deckSideW: 332, pickerX: 643, pickerW: 302, buttonW: 96, barY: 821, barH: 79,
  }),
});

for (const { label, vp } of VIEWPORTS) {
  const expected = FIXTURE_EXPECTED[label];

  test(`M1487 reduced fixture ${label}: hidden #screen-deck subtree emits no boxes; visible deck sizes #difficulty-picker per CSS spec`, () => {
    const parsed = parseRules([FIXTURE_CSS]);

    const hiddenDoc = buildDocumentFromHtml(FIXTURE_HTML);
    hiddenDoc.getElementById('screen-title').hidden = false;
    const hidden = resolveAndLayout(hiddenDoc, parsed.rules, vp);
    const hiddenPicker = hiddenDoc.getElementById('difficulty-picker');
    const hiddenStart = hiddenDoc.getElementById('start-battle');
    assert.equal(hidden.res.nodes.has(hiddenPicker), false, 'hidden ancestor -> #difficulty-picker has no layout box (0x0 is CSS-correct)');
    assert.equal(hidden.res.nodes.has(hiddenStart), false, 'hidden ancestor -> #start-battle has no layout box');
    assert.equal(styleInfo(hidden.resolver, hiddenDoc.getElementById('screen-deck'), vp).display, 'NONE', '#screen-deck computes display:none while hidden');
    const cta = hiddenDoc.querySelector('#main-menu .battle-cta');
    const ctaBox = boxOf(hidden.res, cta);
    assert.ok(ctaBox.w > 0 && ctaBox.h > 0, 'main-menu .battle-cta is a non-zero box on the title screen');

    const deckDoc = buildDocumentFromHtml(FIXTURE_HTML);
    setScreen(deckDoc, 'screen-deck');
    const deck = resolveAndLayout(deckDoc, parsed.rules, vp);
    const picker = deckDoc.getElementById('difficulty-picker');
    const pickerBox = boxOf(deck.res, picker);
    const deckSide = deckDoc.querySelector('.deck-side');
    const deckSideBox = boxOf(deck.res, deckSide);
    const deckInfo = styleInfo(deck.resolver, deckDoc.getElementById('screen-deck'), vp);
    const pickerInfo = styleInfo(deck.resolver, picker, vp);

    assert.equal(deckInfo.display, 'BLOCK', '#screen-deck is block when active');
    assert.equal(pickerInfo.display, 'FLEX', '#difficulty-picker is a flex container');
    assert.equal(pickerInfo.visibility, 'visible');
    assert.equal(deckSideBox.w, expected.deckSideW, 'grid track width at this viewport');
    assertClose(pickerBox.x, expected.pickerX, 0.01, 'picker x = deck-side border+padding inset');
    assertClose(pickerBox.w, expected.pickerW, 0.01, 'picker width = deck-side content width');
    assertClose(pickerBox.h, 43.68, 0.01, 'picker height = line-height 19.68 + padding 16 + seg padding 6 + border 2');
    assert.ok(pickerBox.w > 0 && pickerBox.h > 0, 'visible #difficulty-picker is non-zero');

    const buttons = (picker.childNodes || []).filter((n) => n.nodeType === 1);
    assert.equal(buttons.length, 3, 'three difficulty option buttons');
    for (const [i, btn] of buttons.entries()) {
      const b = boxOf(deck.res, btn);
      const info = styleInfo(deck.resolver, btn, vp);
      assert.equal(info.display, 'INLINE_BLOCK', 'button UA display');
      assertClose(b.w, expected.buttonW, 0.01, `difficulty button ${i} shares .seg width via flex:1`);
      assertClose(b.h, 35.68, 0.01, `difficulty button ${i} height = text line 19.68 + padding 16`);
      assertClose(b.y, pickerBox.y + 4, 0.01, `difficulty button ${i} offset by 1px border + 3px padding`);
    }
    assertClose(boxOf(deck.res, buttons[1]).x, buttons[0] ? boxOf(deck.res, buttons[0]).x + expected.buttonW + 3 : 0, 0.01, '3px flex gap between option buttons');

    const startBox = boxOf(deck.res, deckDoc.getElementById('start-battle'));
    assert.equal(startBox.w, 300, 'CTA width min(300px, 42vw)');
    assert.equal(startBox.h, 54, 'CTA min-height 54px');
    assert.ok(startBox.y + startBox.h <= vp.height, 'CTA sits inside the viewport');
    const barBox = boxOf(deck.res, deckDoc.querySelector('.deck-battle-bar'));
    assert.equal(barBox.y, expected.barY, 'fixed bottom bar top');
    assert.equal(barBox.h, expected.barH, 'fixed bottom bar height');

    const battleDoc = buildDocumentFromHtml(FIXTURE_HTML);
    setScreen(battleDoc, 'screen-battle');
    const battle = resolveAndLayout(battleDoc, parsed.rules, vp);
    assert.equal(battle.res.nodes.has(battleDoc.getElementById('difficulty-picker')), false, 'battle screen hides #screen-deck -> picker has no box');
    const battleBox = boxOf(battle.res, battleDoc.getElementById('screen-battle'));
    assert.deepEqual([battleBox.x, battleBox.y, battleBox.w, battleBox.h], [0, 0, vp.width, vp.height], 'battle screen fills the viewport');
  });

  test(`M1487 reduced fixture ${label}: incremental hidden->visible dirty layout keeps #difficulty-picker non-zero`, () => {
    const parsed = parseRules([FIXTURE_CSS]);
    const doc = buildDocumentFromHtml(FIXTURE_HTML);
    doc.getElementById('screen-title').hidden = false;
    const resolver = new StyleResolver({});
    resolver.setRules(parsed.rules);
    resolver.resolveTree(doc.documentElement, { viewport: vp });
    const hooks = createResolverLayoutHooks(resolver, { viewport: vp });
    const engine = createLayoutEngine({});
    const makeCtx = (dirtyNodes) => buildLayoutCallContext({
      viewport: vp,
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: vp }),
      measureTextRun,
      dirtyNodes,
      getSideTables: () => ({ transforms: resolver._tables.transforms }),
    }, hooks, {}, vp);

    const titleRes = engine.layoutTree(doc.documentElement, makeCtx());
    const picker = doc.getElementById('difficulty-picker');
    assert.equal(titleRes.nodes.has(picker), false, 'title layout has no box for hidden #difficulty-picker');

    // Same mutations showScreen("deck") performs: hide title, unhide deck.
    setScreen(doc, 'screen-deck');
    const batch = doc.flushDirtyBatch({ notify: false });
    assert.ok(batch.length >= 2, 'hidden attribute flips enqueue dirty records');
    resolver.resolveDirty(batch, { viewport: vp });
    const dirtyNodes = batch.map((record) => record.node);
    const deckRes = engine.layoutTree(doc.documentElement, makeCtx(dirtyNodes));
    const box = boxOf(deckRes, picker);
    assertClose(box.w, expected.pickerW, 0.01, 'incremental dirty layout picker width matches full resolve');
    assertClose(box.h, 43.68, 0.01, 'incremental dirty layout picker height matches full resolve');
    const hard = doc.querySelector('#difficulty-picker button[data-diff="hard"]');
    const hardBox = boxOf(deckRes, hard);
    assertClose(hardBox.w, expected.buttonW, 0.01, 'incremental dirty layout difficulty button width stays non-zero');
    assertClose(hardBox.h, 35.68, 0.01, 'incremental dirty layout difficulty button height stays non-zero');
  });
}

// ---------------------------------------------------------------------------
// Real games/clash-royale/site/game.html + site/ui/game.css reproduction
// ---------------------------------------------------------------------------
const CARD_NAMES = ['骑士', '弓箭手', '骷髅兵', '火球', '巨人', '火枪手', '哥布林', '箭雨'];

function cardMarkup(i, index) {
  return `<button type="button" class="card rarity-common in-deck" data-card-id="c${i}" data-kind="troop" title="x" aria-label="${CARD_NAMES[index % 8]}，3 圣水">`
    + '<span class="cost">3</span><span class="rarity">普通</span>'
    + '<span class="art"><img src="assets/models/icons/unit_knight.png" alt="" draggable="false"></span>'
    + `<span class="lvl">1</span><span class="name">${CARD_NAMES[index % 8]}${i}</span></button>`;
}

function slotMarkup(i) {
  return `<button type="button" class="card rarity-common slot-card" data-slot="${i}" title="x" aria-label="${CARD_NAMES[i % 8]}，3 圣水">`
    + '<span class="cost">3</span>'
    + '<span class="art"><img src="assets/models/icons/unit_knight.png" alt="" draggable="false"></span>'
    + `<span class="lvl">1</span><span class="name">${CARD_NAMES[i % 8]}</span></button>`;
}

function presetMarkup(i) {
  return `<button class="preset-btn"><b>预设${i}</b><small>说明${i}</small></button>`;
}

const CARD_DETAIL_MARKUP = '<div class="detail-hero" style="--detail-rarity:#8cb4d4">'
  + '<div class="detail-art"><img src="assets/models/icons/unit_knight.png" alt="" draggable="false"></div>'
  + '<div class="detail-meta"><span class="detail-rarity">普通 · 部队</span>'
  + '<div class="detail-name"><h3>骑士</h3><i>◈ 3</i></div>'
  + '<span class="detail-kind">已加入当前卡组</span></div></div>'
  + '<p class="detail-desc">可靠的前排近战。血厚、伤害稳，几乎什么都能打。</p>'
  + `<div class="detail-stats">${'<div class="detail-stat"><span>生命</span><b>660</b></div>'.repeat(8)}</div>`;

// Mirrors renderDeck(): 8 slot cards, 22 collection cards (8 in deck),
// 5 preset buttons and the selected card detail panel.
function withRenderedDeck(html) {
  const slotsHtml = Array.from({ length: 8 }, (_, i) => slotMarkup(i)).join('');
  const collectionHtml = Array.from({ length: 22 }, (_, i) => cardMarkup(i, i)).join('');
  const presetsHtml = Array.from({ length: 5 }, (_, i) => presetMarkup(i)).join('');
  let out = html;
  out = out.replace(
    /<div class="deck-slots" id="deck-slots"([^>]*)><\/div>/,
    (match, attrs) => `<div class="deck-slots" id="deck-slots"${attrs}>${slotsHtml}</div>`,
  );
  out = out.replace(
    '<div class="card-collection" id="card-collection"></div>',
    `<div class="card-collection" id="card-collection">${collectionHtml}</div>`,
  );
  out = out.replace(
    '<div class="preset-list" id="preset-list"></div>',
    `<div class="preset-list" id="preset-list">${presetsHtml}</div>`,
  );
  out = out.replace(
    '<div class="card-detail" id="card-detail"></div>',
    `<div class="card-detail" id="card-detail">${CARD_DETAIL_MARKUP}</div>`,
  );
  return out;
}

function realSiteTestOptions() {
  return REAL_SITE ? {} : { skip: 'games/clash-royale/site/game.html + ui/game.css are not available in this checkout' };
}

const renderedDeckObservations = new Map();

test('M1487 real game.html + game.css: title / deck / battle visibility and box contract at 800x997 and 1000x900', realSiteTestOptions(), () => {
  const renderedHtml = withRenderedDeck(REAL_SITE.html);
  const parsed = parseRules([REAL_SITE.css]);

  for (const { label, vp } of VIEWPORTS) {
    const is800 = label === '800x997';
    const expected = is800
      ? {
        picker: { x: 47, y: 2093.0996, w: 706, h: 43.68 },
        buttonW: 230 + 2 / 3,
        buttonRowsY: 2097.0996,
        buttonXs: [51, 284 + 2 / 3, 518 + 1 / 3],
        bar: { x: 0, y: 918, w: 800, h: 79 },
        startBattle: { x: 468, y: 931, w: 300, h: 54 },
        hardCenterX: 634,
        hardCenterY: 2114.94,
      }
      : {
        picker: { x: 643, y: 830.06, w: 302, h: 43.68 },
        buttonW: 96,
        buttonRowsY: 834.06,
        buttonXs: [647, 746, 845],
        bar: { x: 0, y: 821, w: 1000, h: 79 },
        startBattle: { x: 660, y: 834, w: 300, h: 54 },
        hardCenterX: 893,
        hardCenterY: 851.9,
      };

    // (a) Initial main menu: boot() showScreen("title") unhides #screen-title.
    const titleDoc = buildDocumentFromHtml(REAL_SITE.html);
    titleDoc.getElementById('screen-title').hidden = false;
    const title = resolveAndLayout(titleDoc, parsed.rules, vp);
    assert.deepEqual(
      [boxOf(title.res, titleDoc.getElementById('screen-title')).w, boxOf(title.res, titleDoc.getElementById('screen-title')).h],
      [vp.width, vp.height],
      `${label}: title screen fills viewport`,
    );
    const deckStyleTitleState = styleInfo(title.resolver, titleDoc.getElementById('screen-deck'), vp);
    assert.equal(deckStyleTitleState.display, 'NONE', `${label}: #screen-deck display:none on main menu ([hidden])`);
    assert.equal(title.res.nodes.has(titleDoc.getElementById('difficulty-picker')), false, `${label}: main menu #difficulty-picker has no layout box -> 0x0 is CSS-correct`);
    assert.equal(title.res.nodes.has(titleDoc.getElementById('start-battle')), false, `${label}: main menu #start-battle has no layout box (it lives in hidden #screen-deck)`);
    const titleCta = boxOf(title.res, titleDoc.querySelector('#main-menu .battle-cta'));
    assert.ok(titleCta.w > 0 && titleCta.h > 0, `${label}: #main-menu .battle-cta is a non-zero clickable box`);
    assert.ok(titleCta.x >= 0 && titleCta.y >= 0 && titleCta.x + titleCta.w <= vp.width, `${label}: title CTA inside viewport`);
    const titleDeckPreview = boxOf(title.res, titleDoc.querySelector('.deck-preview'));
    assert.ok(titleDeckPreview.w > 0 && titleDeckPreview.h > 0, `${label}: .deck-preview is a non-zero box`);
    renderedDeckObservations.set(label, { ...renderedDeckObservations.get(label), titleCta });

    // (b) Deck screen active with renderDeck() populated DOM (real runtime state).
    const deckDoc = buildDocumentFromHtml(renderedHtml);
    setScreen(deckDoc, 'screen-deck');
    const deck = resolveAndLayout(deckDoc, parsed.rules, vp);
    const screenDeck = boxOf(deck.res, deckDoc.getElementById('screen-deck'));
    assert.deepEqual([screenDeck.x, screenDeck.y, screenDeck.w, screenDeck.h], [0, 0, vp.width, vp.height], `${label}: #screen-deck fills viewport`);
    const deckSide = boxOf(deck.res, deckDoc.querySelector('.deck-side'));
    const deckLayout = boxOf(deck.res, deckDoc.querySelector('.deck-layout'));
    const picker = boxOf(deck.res, deckDoc.getElementById('difficulty-picker'));
    const pickerStyle = styleInfo(deck.resolver, deckDoc.getElementById('difficulty-picker'), vp);
    assert.equal(pickerStyle.display, 'FLEX', `${label}: #difficulty-picker computed display is flex`);
    assert.equal(pickerStyle.visibility, 'visible');
    assert.ok(picker.w > 0 && picker.h > 0, `${label}: active #difficulty-picker is non-zero (${picker.w}x${picker.h})`);
    assertClose(picker.x, expected.picker.x, 1, `${label}: picker x matches CSS inset`);
    assertClose(picker.y, expected.picker.y, 1, `${label}: picker y matches rendered deck layout`);
    assertClose(picker.w, expected.picker.w, 0.01, `${label}: picker width ${expected.picker.w} from grid/flex CSS`);
    assertClose(picker.h, expected.picker.h, 0.01, `${label}: picker height 43.68 from .seg CSS`);
    assert.deepEqual(picker.clipRect, [0, 0, vp.width, vp.height], `${label}: picker clipRect is the #screen-deck scrollport`);
    const screenDeckStyle = styleInfo(deck.resolver, deckDoc.getElementById('screen-deck'), vp);
    assert.equal(screenDeckStyle.overflowY, OVERFLOW.AUTO, `${label}: #screen-deck is the overflow-y:auto scroll container`);

    const diffButtons = (deckDoc.getElementById('difficulty-picker').childNodes || []).filter((n) => n.nodeType === 1);
    assert.equal(diffButtons.length, 3, `${label}: three [data-diff] buttons`);
    assert.deepEqual(diffButtons.map((b) => b.getAttribute('data-diff')), ['easy', 'normal', 'hard']);
    for (const [i, btn] of diffButtons.entries()) {
      const b = boxOf(deck.res, btn);
      const bs = styleInfo(deck.resolver, btn, vp);
      assert.equal(bs.display, 'INLINE_BLOCK', `${label}: difficulty button ${i} display`);
      assert.ok(b.w > 0 && b.h > 0, `${label}: difficulty button ${i} is non-zero`);
      assertClose(b.x, expected.buttonXs[i], 1, `${label}: difficulty button ${i} x`);
      assertClose(b.w, expected.buttonW, 0.01, `${label}: difficulty button ${i} width shares .seg flex:1`);
      assertClose(b.h, 35.68, 0.01, `${label}: difficulty button ${i} height`);
      assertClose(b.y, expected.buttonRowsY, 1, `${label}: difficulty button ${i} y`);
      assert.deepEqual(b.clipRect, [0, 0, vp.width, vp.height], `${label}: button ${i} clipRect is the scrollport`);
    }
    const hardBox = boxOf(deck.res, deckDoc.querySelector('#difficulty-picker button[data-diff="hard"]'));
    const hardCenter = { x: hardBox.x + hardBox.w / 2, y: hardBox.y + hardBox.h / 2 };
    assertClose(hardCenter.x, expected.hardCenterX, 1, `${label}: hard button center x matches M1457 click x`);
    assertClose(hardCenter.y, expected.hardCenterY, 1.2, `${label}: hard button center y matches rendered deck layout`);

    const barBox = boxOf(deck.res, deckDoc.querySelector('.deck-battle-bar'));
    const startBox = boxOf(deck.res, deckDoc.getElementById('start-battle'));
    assert.deepEqual([barBox.x, barBox.y, barBox.w, barBox.h], [expected.bar.x, expected.bar.y, expected.bar.w, expected.bar.h], `${label}: fixed bottom bar box`);
    assert.deepEqual([startBox.x, startBox.y, startBox.w, startBox.h], [expected.startBattle.x, expected.startBattle.y, expected.startBattle.w, expected.startBattle.h], `${label}: #start-battle 300x54 box`);
    assert.ok(startBox.y >= 0 && startBox.y + startBox.h <= vp.height, `${label}: #start-battle is fully inside viewport`);
    const startCenter = { x: startBox.x + startBox.w / 2, y: startBox.y + startBox.h / 2 };
    assert.deepEqual([startCenter.x, startCenter.y], is800 ? [618, 958] : [810, 861], `${label}: #start-battle center matches M1457 click coordinates`);

    // Scroll arithmetic: the picker must be scrolled above the fixed bottom bar.
    const requiredScrollTop = picker.y + picker.h - barBox.y;
    assert.ok(requiredScrollTop > 0, `${label}: picker is not clickable at scrollTop 0 (below fold or behind fixed bottom bar)`);
    if (is800) {
      assert.ok(picker.y > vp.height, '800x997: picker y 2093 is below the 997px viewport (M1457 orig click y=2124 was out of viewport)');
    } else {
      assert.ok(picker.y + picker.h > barBox.y, '1000x900: picker sits under the fixed bottom bar at scrollTop 0');
      assert.ok(picker.y < vp.height, '1000x900: picker is inside the scrollport (just occluded by the bar)');
    }
    const paddingBottom = readStyleF32(styleInfo(deck.resolver, deckDoc.getElementById('screen-deck'), vp).rec, STYLE_U32.PB);
    const contentBottom = deckLayout.y + deckLayout.h + paddingBottom;
    const maxScrollTop = contentBottom - vp.height;
    assert.ok(requiredScrollTop <= maxScrollTop, `${label}: scrollTop ${requiredScrollTop} is reachable (max ${maxScrollTop})`);
    const scrolledTop = picker.y - requiredScrollTop;
    assert.ok(scrolledTop >= 0 && scrolledTop + picker.h <= barBox.y, `${label}: after scrolling ${requiredScrollTop}px the picker sits above the bar inside the viewport`);
    const scrolledHardCenterY = hardCenter.y - requiredScrollTop;
    assert.ok(scrolledHardCenterY >= 0 && scrolledHardCenterY <= barBox.y, `${label}: after scrolling the hard button center is clickable above the bar`);

    // (c) Battle screen active: deck hidden again -> picker has no box.
    const battleDoc = buildDocumentFromHtml(REAL_SITE.html);
    setScreen(battleDoc, 'screen-battle');
    const battle = resolveAndLayout(battleDoc, parsed.rules, vp);
    renderedDeckObservations.set(label, {
      ...renderedDeckObservations.get(label),
      deckSide,
      picker,
      hardBox,
      startBox,
      barBox,
      requiredScrollTop,
      stateDocs: {
        title: { doc: titleDoc, res: title.res },
        deck: { doc: deckDoc, res: deck.res },
        battle: { doc: battleDoc, res: battle.res },
      },
    });
    const battleBox = boxOf(battle.res, battleDoc.getElementById('screen-battle'));
    assert.deepEqual([battleBox.x, battleBox.y, battleBox.w, battleBox.h], [0, 0, vp.width, vp.height], `${label}: #screen-battle fills viewport`);
    assert.equal(styleInfo(battle.resolver, battleDoc.getElementById('screen-deck'), vp).display, 'NONE', `${label}: #screen-deck display:none on battle screen`);
    assert.equal(battle.res.nodes.has(battleDoc.getElementById('difficulty-picker')), false, `${label}: battle screen picker has no layout box (CSS-correct)`);
    assert.equal(battle.res.nodes.has(battleDoc.getElementById('start-battle')), false, `${label}: battle screen #start-battle has no layout box`);
  }
});

test('M1487 800x997 layoutFeedback provider: below-fold difficulty button keeps its full 230.67x35.68 rect (not clipped to zero)', realSiteTestOptions(), () => {
  const renderedHtml = withRenderedDeck(REAL_SITE.html);
  const parsed = parseRules([REAL_SITE.css]);
  const vp = VIEWPORTS[0].vp;
  const doc = buildDocumentFromHtml(renderedHtml);
  setScreen(doc, 'screen-deck');
  const { res } = resolveAndLayout(doc, parsed.rules, vp);

  const feedback = createLayoutFeedback({ doc, getViewport: () => vp });
  assert.equal(feedback.attach(), true, 'layoutFeedback attaches as doc._layoutProvider');
  const captured = feedback.captureLayoutResult(res, vp, { runtimePass: true });
  assert.ok(captured > 0, 'layout capture records boxes');

  const hard = doc.querySelector('#difficulty-picker button[data-diff="hard"]');
  const providerRect = feedback.getRect(hard);
  assert.ok(providerRect, 'provider returns a rect for the hard difficulty button');
  assertClose(providerRect.width, 230 + 2 / 3, 0.01, 'provider rect width is the full button box');
  assertClose(providerRect.height, 35.68, 0.01, 'provider rect height is the full button box');
  assertClose(providerRect.y, 2097.0996, 1, 'provider rect y matches layout y');
  assert.deepEqual(providerRect.clipRect, { x: 0, y: 0, width: 800, height: 997 }, 'clipRect marks the scrollport, leaving the box itself non-zero');

  const domRect = hard.getBoundingClientRect();
  assertClose(domRect.width, 230 + 2 / 3, 0.01, 'VElement.getBoundingClientRect width is non-zero');
  assertClose(domRect.height, 35.68, 0.01, 'VElement.getBoundingClientRect height is non-zero');
  assertClose(domRect.y, 2097.0996, 1, 'VElement.getBoundingClientRect y matches layout y');
  assert.equal('clipRect' in domRect, false, 'public DOMRect shape keeps standard 8 fields');
  assert.equal(hard.clientWidth, Math.round(230 + 2 / 3), 'clientWidth fallback is non-zero');
  assert.equal(hard.clientHeight, 36, 'Math.round(35.68) === 36');
});

test('M1487 click-sequence boxes: each exported step target exists and is non-zero on its intended screen', realSiteTestOptions(), () => {
  const renderedHtml = withRenderedDeck(REAL_SITE.html);
  const parsed = parseRules([REAL_SITE.css]);

  for (const { label, vp } of VIEWPORTS) {
    const recorded = renderedDeckObservations.get(label);
    let stateDocs = recorded ? recorded.stateDocs : null;
    if (!stateDocs) {
      const titleDoc = buildDocumentFromHtml(REAL_SITE.html);
      titleDoc.getElementById('screen-title').hidden = false;
      const title = resolveAndLayout(titleDoc, parsed.rules, vp);
      const deckDoc = buildDocumentFromHtml(renderedHtml);
      setScreen(deckDoc, 'screen-deck');
      const deck = resolveAndLayout(deckDoc, parsed.rules, vp);
      const battleDoc = buildDocumentFromHtml(REAL_SITE.html);
      setScreen(battleDoc, 'screen-battle');
      const battle = resolveAndLayout(battleDoc, parsed.rules, vp);
      stateDocs = {
        title: { doc: titleDoc, res: title.res },
        deck: { doc: deckDoc, res: deck.res },
        battle: { doc: battleDoc, res: battle.res },
      };
    }
    const checkSteps = (steps) => {
      for (const step of steps) {
        if (step.action === 'waitFor') continue;
        const state = stateDocs[step.onScreen];
        assert.ok(state, `${label}: known onScreen state for ${step.action}`);
        if (step.action === 'expect') {
          for (const selector of step.visible) {
            const box = boxOf(state.res, state.doc.querySelector(selector));
            assert.ok(box.w === vp.width && box.h === vp.height, `${label}: ${selector} visible on ${step.onScreen} screen`);
          }
          for (const selector of step.hidden) {
            assert.equal(state.res.nodes.has(state.doc.querySelector(selector)), false, `${label}: ${selector} hidden on ${step.onScreen} screen`);
          }
          continue;
        }
        const el = state.doc.querySelector(step.selector);
        assert.ok(el, `${label}: step selector ${step.selector} resolves in the ${step.onScreen} virtual document`);
        const box = boxOf(state.res, el);
        assert.ok(box.w > 0 && box.h > 0, `${label}: step selector ${step.selector} is non-zero (${box.w}x${box.h})`);
        if (step.action === 'click' && step.selector === '#start-battle') {
          assert.ok(box.y >= 0 && box.y + box.h <= vp.height, `${label}: #start-battle click target is inside viewport`);
        }
      }
    };
    checkSteps(CLASH_MENU_TO_BATTLE_STEPS);
    checkSteps(CLASH_MENU_TO_BATTLE_QUICK_STEPS);
    for (const step of CLASH_MENU_TO_BATTLE_QUICK_STEPS) {
      if (step.action !== 'click') continue;
      const target = stateDocs[step.onScreen].doc.querySelector(step.selector);
      assert.ok(target, `${label}: quick step selector ${step.selector} exists on its click screen`);
      assert.equal(
        stateDocs[step.expectScreen].res.nodes.has(stateDocs[step.expectScreen].doc.querySelector(step.selector)),
        false,
        `${label}: ${step.selector} leaves its click screen after navigation (hidden -> zero-size expected)`,
      );
    }
    if (recorded) {
      assert.ok(recorded.picker.w > 0 && recorded.startBox.w > 0, `${label}: recorded deck observations are non-zero`);
    }
  }
});
