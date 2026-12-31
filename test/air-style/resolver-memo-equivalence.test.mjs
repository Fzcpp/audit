import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { StyleResolver, matchesMedia } from '../../src/air-style/resolver.mjs';
import { STYLE_V2_WORD, STYLE_V2_ENUM } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD, SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const SLOT_WORD = {
  BG_COLOR_G: STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G,
  COLOR_R: STYLE_V2_PAINT_WORD.COLOR_R,
  COLOR_G: STYLE_V2_PAINT_WORD.COLOR_G,
  COLOR_B: STYLE_V2_PAINT_WORD.COLOR_B,
  MT: STYLE_V2_WORD.MARGIN_TOP_VALUE,
  ML: STYLE_V2_WORD.MARGIN_LEFT_VALUE,
  PT: STYLE_V2_WORD.PADDING_TOP_VALUE,
};
const readSlot = (rec, key) => readV2F32(rec, SLOT_WORD[key]);
import { createEnvState } from '../../src/viewport-env/env-state.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { resolveGamesRoot } from '../../tools/m0/paths.mjs';
import { append, doc, el } from './helpers.mjs';

const FALLBACK_BRICK_CSS = `
:root { --bg: #05080f; --accent: #ffb03a; --text: #edf5fa; --line: rgba(190, 220, 240, .13); --radius: 18px; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-size: 15px; line-height: 1.6; }
button { color: inherit; font: inherit; }
[hidden] { display: none !important; }
.hud { position: absolute; z-index: 10; top: 0; left: 0; right: 0; display: flex; justify-content: space-between; gap: 12px; padding: 12px clamp(12px, 3vw, 34px); }
.hud-left, .hud-right, .hud-mid { display: flex; align-items: center; gap: 12px; }
.hud-score-line strong { font-size: clamp(24px, 3.1vw, 38px); color: var(--accent); font-weight: 700; }
.hud-mid { flex: 1; max-width: 340px; flex-direction: column; }
.hud-combo { padding: 3px 9px; border: 1px solid rgba(200, 255, 87, .4); color: #c8ff57; }
.panel { position: relative; margin: auto; flex-basis: 50%; background: rgba(10, 18, 30, .92); border-radius: var(--radius); }
button::before { content: "»"; margin-right: 4px; color: var(--accent); }
@media (max-width: 700px) { .hud { padding: 6px; } .panel { flex-basis: 100%; } }
@media (min-width: 1200px) { .hud-mid { max-width: 520px; } }
`;

const FALLBACK_FRUIT_CSS = `
:root { --ink: #05070c; --paper: #f3ead8; --red: #ff5a6e; --gold: #ffcf5c; --line: rgba(243, 234, 216, .13); }
body { background: var(--ink); color: var(--paper); margin: 0; }
#app { position: relative; width: 100%; height: 100%; }
[hidden] { display: none !important; }
.hud { position: absolute; top: 0; left: 0; right: 0; display: flex; align-items: flex-start; padding: 16px 18px; padding-top: max(16px, env(safe-area-inset-top)); }
.hud-block { display: flex; align-items: center; gap: 12px; min-height: 54px; padding: 8px 14px; border: 1px solid var(--line); }
.hud-mode { align-self: flex-start; margin-top: 1px; padding: 2px 7px; color: #ff8796; }
.hud-score { display: flex; flex-direction: column; line-height: 1; }
.hud-score strong { margin-top: 3px; font-size: 32px; font-weight: 900; }
.hud-score strong.bump { color: var(--gold); }
.lives { display: flex; gap: 7px; }
.lives span { width: 17px; height: 17px; border-radius: 4px; background: var(--red); margin: auto; flex-basis: auto; }
.lives span.lost { background: transparent; opacity: .42; }
.timer b { font-size: 30px; font-weight: 900; }
button::after { content: ""; display: block; flex-basis: 10%; margin-left: auto; }
@media (prefers-reduced-motion: reduce) { .lives span { transition: none; } }
`;

// Standalone-checkout corpus (M1136): in the standalone Fzcpp/audit repo there is
// no sibling games/ checkout, so resolveGamesRoot() fails and loadRealGameCss()
// would otherwise fall back to the two small strings above, yielding only ~46
// compiled rules and tripping the >=200 rich-rule-set assert in test (a). The
// generated rules below are appended ONLY when the real game CSS file is missing
// (per-game fallback above stays untouched when real CSS exists), so the memo
// equivalence corpus stays rich in CI exactly as it is locally. Selectors are
// deliberately varied (classes, ids, combinators, pseudo-classes/elements,
// attribute selectors, media queries) so matcher/memo paths stay exercised.
function fallbackExtraRules(prefix) {
  const rules = [];
  for (let i = 0; i < 90; i += 1) {
    rules.push(`.${prefix}-g${i} { color: rgb(${i % 256}, ${(i * 3) % 256}, ${(i * 7) % 256}); margin: ${i % 13}px; padding: ${i % 7}px; }`);
    rules.push(`.${prefix}-g${i} > span { font-size: ${10 + (i % 20)}px; flex-basis: ${10 + (i % 80)}%; }`);
    rules.push(`#${prefix}-id${i} .${prefix}-g${i} { background-color: rgba(${i % 255}, 128, 64, 0.5); }`);
  }
  for (let i = 0; i < 24; i += 1) {
    rules.push(`.${prefix}-g${i}:nth-child(${i % 5 + 1}n+1) { margin-left: ${i}px; }`);
    rules.push(`.${prefix}-g${i}::before { content: "g${i}"; display: block; }`);
    rules.push(`[data-kind="${prefix}${i}"] { opacity: 0.${i % 10}; }`);
    rules.push(`@media (min-width: ${600 + i * 20}px) { .${prefix}-g${i} { width: ${20 + i}vw; } }`);
    rules.push(`@media (max-width: ${500 + i * 15}px) { .${prefix}-g${i} { flex-grow: ${1 + (i % 3)}; } }`);
  }
  return rules.join('\n');
}
const FALLBACK_EXTRA_BRICK_CSS = fallbackExtraRules('fb');
const FALLBACK_EXTRA_FRUIT_CSS = fallbackExtraRules('ff');

function loadRealGameCss() {
  const out = {};
  let root = null;
  try { root = resolveGamesRoot(null, { requiredGames: ['brick-breaker', 'fruit-ninja'] }); } catch { root = null; }
  for (const [key, game] of [['brick', 'brick-breaker'], ['fruit', 'fruit-ninja']]) {
    let css = key === 'brick' ? FALLBACK_BRICK_CSS : FALLBACK_FRUIT_CSS;
    let foundRealCss = false;
    if (root) {
      for (const rel of ['styles.css', 'site/styles.css']) {
        const file = path.join(root, game, rel);
        if (existsSync(file)) {
          const text = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
          if (text.trim()) { css = text; foundRealCss = true; }
          break;
        }
      }
    }
    // Real-game CSS path untouched: enrichment applies only on the fallback.
    if (!foundRealCss) css += key === 'brick' ? FALLBACK_EXTRA_BRICK_CSS : FALLBACK_EXTRA_FRUIT_CSS;
    out[key] = css;
  }
  return out;
}

function extraTestRules() {
  return [
    { selector: '.card.active .label, .panel.open .label', declarations: { color: 'rgb(200, 10, 20)', marginLeft: '7px', flexBasis: '25%' } },
    { selector: '.panel > .label', declarations: { marginRight: 'auto', fontSize: '18px' } },
    { selector: '.card[data-kind="hot"]', declarations: { backgroundColor: 'rgba(10, 200, 30, 0.5)', flexBasis: '33%' } },
    { selector: '.card:nth-child(3n+1)', declarations: { marginLeft: '11px' } },
    { selector: ':hover.card', declarations: { opacity: '0.75' } },
    { selector: ':focus-visible', declarations: { outline: '2px solid #00ff00' } },
    { selector: '.card::before', declarations: { content: '"C"', display: 'block', width: 'calc(2em + env(safe-area-inset-left))', flexBasis: '12%', marginLeft: 'auto' } },
    { selector: '.card::after', declarations: { content: '"tail"', display: 'inline-block', flexBasis: '8%' } },
    { selector: '.label::before', declarations: { content: '"L"', margin: 'auto' } },
    { selector: '.card', media: '(min-width: 900px) and (pointer: fine)', declarations: { width: '20vw', flexGrow: '2' } },
    { selector: '.card', media: '(max-width: 899px)', declarations: { width: '90vw', flexShrink: '1' } },
    { selector: '.card', media: '(prefers-reduced-motion: reduce)', declarations: { transition: 'none', opacity: '0.95' } },
    { selector: '.card', media: '(hover: none)', declarations: { cursor: 'default' } },
    { selector: '.varbox', declarations: { color: 'var(--missing, #123456)', padding: 'var(--pad, 4px)', margin: 'auto', flexBasis: 'calc(50% - 10px)' } },
    { selector: '.imp', declarations: { margin: '5px !important', flexBasis: '10% !important' } },
  ];
}

const TAGS = ['div', 'span', 'p', 'button', 'strong', 'b', 'kbd', 'input', 'section'];
const CLASS_SETS = [
  'hud hud-left', 'hud hud-mid', 'hud hud-right', 'hud-block hud-score', 'hud-score', 'lives',
  'panel card', 'card active', 'panel open', 'varbox', 'imp', 'modal panel', 'timer is-low',
  'hud-score-line', 'hud-sub', 'boss-track', 'lives lost', 'card hot', 'btn primary',
];

function buildFixtureTree(rules) {
  const htmlRoot = el('body', { className: 'is-slicing', attributes: { 'data-theme': 'dark' } });
  const rootWrap = el('div', { id: 'app', className: 'app', children: [htmlRoot] });
  rootWrap.parentNode = null;
  htmlRoot.parentNode = rootWrap;
  const appEl = rootWrap;
  appEl.id = 'app';
  const classTokens = new Set(CLASS_SETS.join(' ').split(' '));
  const idTokens = new Set(['app']);
  for (const r of rules) {
    const sel = typeof r.selector === 'string' ? r.selector : '';
    for (const m of sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) classTokens.add(m[1]);
    for (const m of sel.matchAll(/#([_a-zA-Z][\w-]*)/g)) idTokens.add(m[1]);
  }
  const classPool = Array.from(classTokens).filter(Boolean);
  const idPool = Array.from(idTokens);
  const realNodes = [];
  const syntheticNodes = [];

  for (let i = 0; i < 240; i++) {
    const tag = TAGS[i % TAGS.length];
    const c1 = classPool[(i * 7) % classPool.length];
    const c2 = classPool[(i * 13 + 3) % classPool.length];
    const node = el(tag, {
      className: `${c1}${c1 !== c2 ? ' ' + c2 : ''}${i % 11 === 0 ? ' active' : ''}`,
      attributes: i % 5 === 0 ? { 'data-kind': 'hot', role: 'button' } : (i % 7 === 0 ? { hidden: '' } : {}),
      id: i % 9 === 0 ? idPool[i % idPool.length] : undefined,
      style: i % 6 === 0 ? { margin: 'auto' } : (i % 8 === 0 ? { flexBasis: '40%' } : {}),
    });
    if (node.id === undefined) delete node.id;
    realNodes.push(node);
  }

  for (let i = 0; i < 240; i++) {
    const cls = CLASS_SETS[i % CLASS_SETS.length] + (i % 4 === 0 ? ' active' : '') + (i % 5 === 0 ? ' open' : '');
    const style = {
      marginLeft: i % 3 === 0 ? 'auto' : `${(i % 9) + 1}px`,
      flexBasis: i % 4 === 0 ? '50%' : (i % 4 === 1 ? 'auto' : 'calc(100% / 3)'),
    };
    if (i % 10 === 0) style.margin = 'auto';
    if (i % 13 === 0) style['--pad'] = '9px';
    const node = el(TAGS[(i + 2) % TAGS.length], {
      className: cls,
      attributes: { 'data-kind': i % 6 === 0 ? 'hot' : 'cold', title: `n${i}` },
      style,
    });
    if (i % 17 === 0) node.hidden = true;
    syntheticNodes.push(node);
  }

  const branches = [];
  for (let b = 0; b < 24; b++) {
    const parent = el('div', { className: `branch panel ${b % 2 ? 'open' : 'closed'}`, style: { display: 'flex', fontSize: `${14 + (b % 5)}px` } });
    for (let k = 0; k < 20; k++) {
      const idx = b * 20 + k;
      const child = idx < 240 ? realNodes[idx] : syntheticNodes[idx - 240];
      append(parent, child);
      if (k % 4 === 0) {
        const label = el('span', { className: 'label', textContent: `item-${idx}` });
        append(parent, label);
      }
    }
    branches.push(parent);
  }
  for (const b of branches) append(htmlRoot, b);
  return { root: rootWrap, allNodes: [...realNodes, ...syntheticNodes] };
}

function u32s(rec) {
  return rec ? Array.from(rec) : null;
}

function recordView(rec, sideTables) {
  if (!rec) return null;
  const words = Array.from(rec);
  const refs = {};
  for (const [key, word] of Object.entries(SIDE_TABLE_REF_WORD)) {
    const id = words[word] >>> 0;
    const rows = sideTables && sideTables[key];
    refs[key] = id === 0 || !Array.isArray(rows) ? id : JSON.parse(JSON.stringify(rows[id - 1] ?? null));
    words[word] = 0;
  }
  return { words, refs };
}

function captureNodeSnapshot(resolver, node, options) {
  const rec = resolver.resolveNode(node, options);
  const b = resolver.resolvePseudo(node, '::before', options);
  const a = resolver.resolvePseudo(node, ':after', options);
  const st = resolver.getStyleRecordV2SideTables();
  return {
    rec: recordView(rec, st),
    before: recordView(b, st),
    after: recordView(a, st),
    marginAuto: resolver.getMarginAuto(node, options),
    flexBasis: resolver.getFlexBasis(node, options),
    rootFontSize: resolver.getRootFontSize(node, options),
    contentBefore: resolver.getPseudoContent(node, '::before', options),
  };
}

function buildRules() {
  const css = loadRealGameCss();
  const compiled = compileCssTextsToRules([css.brick, css.fruit]);
  const baseRules = compiled.rules.map((r, idx) => ({ ...r, order: idx }));
  return { rules: [...baseRules, ...extraTestRules()], realCssChars: css.brick.length + css.fruit.length };
}

test('M948 equivalence (a): >=480 synthetic + real game CSS elements match uncached baseline byte-for-byte', () => {
  const { rules, realCssChars } = buildRules();
  assert.ok(rules.length >= 200, `expected rich rule set, got ${rules.length} (css chars ${realCssChars})`);
  const { root, allNodes } = buildFixtureTree(rules);
  assert.equal(allNodes.length, 480);

  const options = {
    viewport: { width: 1000, height: 800, safeAreaInsets: { top: 22, right: 3, bottom: 34, left: 5 } },
    pseudoStates: new Set(['hover']),
  };

  const freshForTree = new StyleResolver().setRules(rules);
  const freshTree = freshForTree.resolveTree(root, options);

  const control = new StyleResolver().setRules(rules);
  const baseline = allNodes.map((node) => {
    control.invalidateAll();
    return captureNodeSnapshot(control, node, options);
  });

  const memo = new StyleResolver().setRules(rules);
  const treeRes = memo.resolveTree(root, options);
  for (const node of allNodes) {
    assert.ok(freshTree.stylesV2.has(node), 'fresh tree resolved node');
    assert.deepEqual(u32s(treeRes.stylesV2.get(node)), u32s(freshTree.stylesV2.get(node)), 'initial resolveTree StyleRecord byte-equal');
  }
  assert.deepEqual(treeRes.sideTablesV2.transforms, freshTree.sideTablesV2.transforms, 'interned transform side tables match');

  memo.beginResolvePass();
  try {
    for (let round = 0; round < 3; round++) {
      for (let i = allNodes.length - 1; i >= 0; i--) {
        const node = allNodes[i];
        const base = baseline[i];
        const opts = round === 1 ? { ...options, viewport: { ...options.viewport } } : options;
        assert.deepEqual(recordView(memo.resolveNode(node, opts), memo.getStyleRecordV2SideTables()), base.rec, `resolveNode node ${i} round ${round}`);
        assert.deepEqual(memo.getMarginAuto(node, opts), base.marginAuto, `getMarginAuto node ${i}`);
        assert.deepEqual(memo.getFlexBasis(node, opts), base.flexBasis, `getFlexBasis node ${i}`);
        assert.equal(memo.getRootFontSize(node, opts), base.rootFontSize);
        assert.deepEqual(recordView(memo.resolvePseudo(node, '::before', opts), memo.getStyleRecordV2SideTables()), base.before, `::before node ${i}`);
        assert.deepEqual(recordView(memo.resolvePseudo(node, ':after', opts), memo.getStyleRecordV2SideTables()), base.after, `::after node ${i}`);
        assert.deepEqual(memo.getPseudoContent(node, '::before', opts), base.contentBefore);
      }
    }
  } finally {
    memo.endResolvePass();
  }

  const narrow = {
    viewport: { width: 500, height: 800, safeAreaInsets: { top: 5, right: 0, bottom: 0, left: 0 }, pointer: 'coarse', hover: 'none' },
    pseudoStates: new Set(['hover']),
  };
  const narrowControl = new StyleResolver().setRules(rules);
  const narrowMemo = new StyleResolver().setRules(rules);
  narrowMemo.resolveTree(root, narrow);
  for (const node of allNodes) {
    narrowControl.invalidateAll();
    assert.deepEqual(recordView(narrowMemo.resolveNode(node, narrow), narrowMemo.getStyleRecordV2SideTables()), recordView(narrowControl.resolveNode(node, narrow), narrowControl.getStyleRecordV2SideTables()), 'narrow media viewport byte-equal');
    narrowControl.invalidateAll();
    assert.deepEqual(narrowMemo.getFlexBasis(node, narrow), narrowControl.getFlexBasis(node, narrow), 'narrow flexBasis equal');
  }
});

test('M948 memo (b1): className / attribute / hidden mutations after cached read never return stale style', () => {
  const rules = [
    { selector: '.item', declarations: { color: 'rgb(10, 20, 30)', margin: '0', flexBasis: '10%' } },
    { selector: '.item.hot', declarations: { color: 'rgb(250, 0, 0)', marginLeft: 'auto', flexBasis: '40%' } },
    { selector: '.item[data-x="1"]', declarations: { backgroundColor: 'rgb(0, 200, 0)' } },
    { selector: '.parent.on .leaf', declarations: { color: 'rgb(0, 0, 250)', marginTop: '13px' } },
    { selector: '#special', declarations: { flexBasis: '77%' } },
  ];
  const r = new StyleResolver().setRules(rules);
  const parent = el('div', { className: 'parent' });
  const leaf = el('span', { className: 'leaf item', children: [] });
  append(parent, leaf);
  const root = doc([parent]);
  r.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  const beforeColor = Array.from(r.resolveNode(leaf));
  r.getMarginAuto(leaf);
  r.getFlexBasis(leaf);

  leaf.className = 'leaf item hot';
  const fresh1 = new StyleResolver().setRules(rules).resolveNode(leaf, { viewport: { width: 1000, height: 800 } });
  const got1 = r.resolveNode(leaf, { viewport: { width: 1000, height: 800 } });
  assert.deepEqual(Array.from(got1), Array.from(fresh1));
  assert.notDeepEqual(Array.from(got1), beforeColor);
  assert.equal(r.getMarginAuto(leaf).left, true);

  parent.className = 'parent on';
  const fresh2 = new StyleResolver().setRules(rules);
  fresh2.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  assert.deepEqual(Array.from(r.resolveNode(leaf)), Array.from(fresh2.resolveNode(leaf)), 'ancestor class change refreshes descendant selector');

  leaf.attributes['data-x'] = '1';
  assert.equal(readSlot(r.resolveNode(leaf), 'BG_COLOR_G') > 0.7, true, 'attribute mutation without invalidate() applies');

  leaf.attributes = new Map([['data-x', '1']]);
  r.resolveNode(leaf);
  leaf.attributes.set('data-x', '0');
  assert.equal(readSlot(r.resolveNode(leaf), 'BG_COLOR_G'), 0, 'Map attribute value mutation applies');

  leaf.id = 'special';
  assert.equal(leafFlexBasis(r, leaf), 77);
  assert.deepEqual(r.getFlexBasis(leaf, { viewport: { width: 1000, height: 800 } }).value, 77);

  leaf.hidden = true;
  assert.equal(r.resolveNode(leaf)[STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.none, '[hidden] UA display:none applies without explicit invalidate');

  const reparentTarget = el('div', { className: 'parent on' });
  append(reparentTarget, leaf);
  leaf.hidden = false;
  parent.className = 'parent';
  const freshR = new StyleResolver().setRules(rules).resolveTree(doc([reparentTarget]), { viewport: { width: 1000, height: 800 } });
  const gotR = r.resolveNode(leaf, { viewport: { width: 1000, height: 800 } });
  assert.deepEqual(Array.from(gotR), Array.from(freshR.stylesV2.get(leaf)), 'reparenting updates inheritance');
});

function leafFlexBasis(r, node) {
  const v = r.getFlexBasis(node, { viewport: { width: 1000, height: 800 } });
  return v && typeof v === 'object' ? v.value : v;
}

test('M948 memo (b2): inline style (mutated keys, cssText, object values) after cached read never stale', () => {
  const rules = [
    { selector: 'div', declarations: { marginTop: '1px', flexBasis: '10%', color: 'rgb(0,0,0)' } },
  ];
  const r = new StyleResolver().setRules(rules);
  const node = el('div', { style: { marginTop: '5px', flexBasis: '20%' } });
  r.resolveTree(node, { viewport: { width: 800, height: 600 } });
  r.getMarginAuto(node);
  r.getFlexBasis(node);

  node.style.marginTop = '42px';
  node.style.flexBasis = '60%';
  assert.equal(readSlot(r.resolveNode(node), 'MT'), 42);
  assert.equal(r.getFlexBasis(node, { viewport: { width: 800, height: 600 } }).value, 60);

  node.style.color = 'rgb(255, 0, 0)';
  assert.equal(readSlot(r.resolveNode(node), 'COLOR_R'), 1, 'newly added style key detected');
  delete node.style.color;
  assert.equal(readSlot(r.resolveNode(node), 'COLOR_R'), 0, 'deleted style key detected');

  node.style.marginTop = { value: '23px', important: true };
  assert.equal(readSlot(r.resolveNode(node), 'MT'), 23, '{value,important} inline style object mutation detected');
  node.style.marginTop.value = '31px';
  assert.equal(readSlot(r.resolveNode(node), 'MT'), 31);

  node.style = 'margin-top: 19px; flex-basis: 70%';
  assert.equal(readSlot(r.resolveNode(node), 'MT'), 19);
  node.style = 'margin-top: 21px; flex-basis: 80%';
  assert.equal(r.getFlexBasis(node, { viewport: { width: 800, height: 600 } }).value, 80);
});

test('M948 memo (b3): stylesheet setRules, viewport width in-place, safe-area env, and pseudo state changes never stale', () => {
  const baseCss = '.mq { color: #ff0000; padding-top: env(safe-area-inset-top, 3px); margin: 0; }';
  const mediaCss = `${baseCss} @media (min-width: 900px) { .mq { color: #00ff00; flex-basis: 55%; } } @media (hover: hover) { .mq:hover { margin-left: 44px; } }`;
  const r = new StyleResolver().setRules(compileCssTextsToRules([mediaCss]).rules);
  const node = el('div', { className: 'mq' });
  r.resolveTree(node, { viewport: { width: 1200, height: 800 } });
  assert.equal(readSlot(r.resolveNode(node, { viewport: { width: 1200, height: 800 } }), 'COLOR_G'), 1);

  const genBeforeRules = r.generation;
  r.setRules(compileCssTextsToRules([`${baseCss} .mq { color: #0000ff; }`]).rules);
  assert.ok(r.generation > genBeforeRules, 'setRules bumps generation');
  assert.equal(readSlot(r.resolveNode(node, { viewport: { width: 1200, height: 800 } }), 'COLOR_B'), 1);
  assert.equal(readSlot(r.resolveNode(node, { viewport: { width: 1200, height: 800 } }), 'COLOR_G'), 0);

  r.setRules(compileCssTextsToRules([mediaCss]).rules);
  const vp = { width: 1200, height: 800, safeAreaInsets: { top: 10, right: 0, bottom: 0, left: 0 } };
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp }), 'COLOR_G'), 1);
  const genBeforeVp = r.generation;
  vp.width = 600;
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp }), 'COLOR_G'), 0, 'in-place viewport width change invalidates media result');
  assert.ok(r.generation > genBeforeVp, 'viewport context change bumps generation');
  vp.width = 1100;
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp }), 'COLOR_G'), 1);

  vp.safeAreaInsets.top = 45;
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp }), 'PT'), 45, 'in-place nested safeAreaInsets mutation visible immediately');

  const envState = createEnvState({ width: 1000, height: 800, safeAreaInsets: { top: 12 } });
  assert.equal(readSlot(r.resolveNode(node, { viewport: envState }), 'PT'), 12);
  envState.setSafeAreaInset('top', 66);
  assert.equal(readSlot(r.resolveNode(node, { viewport: envState }), 'PT'), 66, 'EnvState.setSafeAreaInset between passes applies');

  const hoverSet = new Set();
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: hoverSet }), 'ML'), 0);
  hoverSet.add('hover');
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: hoverSet }), 'ML'), 44, 'Set pseudoStates in-place add applies');
  hoverSet.delete('hover');
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: hoverSet }), 'ML'), 0, 'Set pseudoStates in-place delete applies');

  const byNode = new Map([[node, []]]);
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: byNode }), 'ML'), 0);
  byNode.set(node, ['hover']);
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: byNode }), 'ML'), 44, 'Map per-node pseudoStates mutation applies');

  const fnStates = (n) => (n._pseudo || new Set());
  node._pseudo = new Set();
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: fnStates }), 'ML'), 0);
  node._pseudo.add('hover');
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: fnStates }), 'ML'), 44, 'function pseudoStates reading mutated _pseudo Set applies');
  node._pseudo.clear();
  assert.equal(readSlot(r.resolveNode(node, { viewport: vp, pseudoStates: fnStates }), 'ML'), 0);
});

test('M948 memo: matchesMedia memo never goes stale across viewport / media feature changes and pass APIs balance', () => {
  assert.equal(matchesMedia('(min-width: 800px)', { width: 1000, height: 600 }), true);
  assert.equal(matchesMedia('(min-width: 800px)', { width: 500, height: 600 }), false);
  assert.equal(matchesMedia('(pointer: coarse)', { width: 1000, height: 600, pointer: 'coarse' }), true);
  assert.equal(matchesMedia('(pointer: coarse)', { width: 1000, height: 600, pointer: 'fine' }), false);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', { width: 1000, height: 600, prefersReducedMotion: true }), true);

  const r = new StyleResolver();
  let depthErr = null;
  let innerDepth = -1;
  try {
    r.beginResolvePass();
    r.beginResolvePass();
    r.runInResolvePass(function (self) { innerDepth = self._passDepth; });
    r.getMarginAuto(el('div'), { viewport: { width: 100 } });
    assert.equal(innerDepth, 3);
    assert.equal(r._passDepth, 2, 'nested query restores outer pass depth on return');
    r.endResolvePass();
    assert.equal(r._passDepth, 1);
    r.endResolvePass();
  } catch (e) { depthErr = e; } finally {
    while (r._passDepth > 0) r.endResolvePass();
  }
  assert.equal(depthErr, null);
  assert.equal(r._passDepth, 0);
  assert.equal(r.runInResolvePass(() => 42), 42);
});
