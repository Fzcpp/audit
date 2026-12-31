// M1366: random-dice HUD top-bar right-button overflow regression.
//
// Grounded in the real built game files
// (games/random-dice/site/game.html, site/styles/game.css, and the DOM built
// by src/ui/hud.ts). The minimal DOM/CSS strings below are embedded verbatim
// from those files so this test is self-contained and has no game-file
// dependency at CI time.
//
// Real Chrome parity on random-dice gameplay at 1000x900: after M1234's
// flex min-width:auto floor kept the top-right buttons (`1×`, `暂停`, `投降`)
// from squashing, the total main size of `.tb-side.opp` children exceeded the
// 248px side box. The container uses `justify-content: flex-end`, so Chrome
// keeps the overflowing group flush with the top bar's right content edge
// (1000 - 16px padding = 984, `投降` ends ~983-984) and overflows toward the
// start/left side. js-layout's `justifyOffsets` returned `{ lead: 0 }` for
// any non-positive free space, silently degrading `flex-end` to `flex-start`
// on overflow, pushing `投降` (x=988.2..1038.2) past the viewport edge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { layoutTree } from './helpers.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

function lenSpec(spec) {
  if (spec === null || spec === undefined) return spec;
  if (typeof spec === 'number') return { value: spec, unit: 'px' };
  if (typeof spec === 'string') {
    const s = spec.trim().toLowerCase();
    if (s === 'auto' || s === 'none') return s;
    if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
    if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
    if (s.endsWith('rem')) return { value: Number(s.slice(0, -3)), unit: 'rem' };
    if (s.endsWith('em')) return { value: Number(s.slice(0, -2)), unit: 'em' };
    if (s.endsWith('vw')) return { value: Number(s.slice(0, -2)), unit: 'vw' };
    if (s.endsWith('vh')) return { value: Number(s.slice(0, -2)), unit: 'vh' };
    return { value: Number(s), unit: 'px' };
  }
  if (typeof spec === 'object') {
    const unit = spec.unit !== undefined ? spec.unit : (spec.u !== undefined ? spec.u : 'px');
    const value = spec.value !== undefined ? spec.value : spec.v;
    return { value: Number(value), unit };
  }
  return spec;
}

function makeV2Style(spec = {}) {
  const fields = {};
  for (const prop of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  for (const prop of ['borderTop', 'borderRight', 'borderBottom', 'borderLeft']) {
    if (spec[prop] !== undefined) fields[`${prop}Width`] = lenSpec(spec[prop]);
  }
  if (spec.border !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${side}Width`] = lenSpec(spec.border);
  if (spec.padding !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = lenSpec(spec.padding);
  if (spec.margin !== undefined) for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = lenSpec(spec.margin);
  if (spec.gapX !== undefined) fields.columnGap = lenSpec(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = lenSpec(spec.gapY);
  if (spec.gap !== undefined) fields.gap = lenSpec(spec.gap);
  if (spec.flexGrow !== undefined) fields.flexGrow = spec.flexGrow;
  if (spec.flexShrink !== undefined) fields.flexShrink = spec.flexShrink;
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.lineHeight !== undefined) fields.lineHeight = spec.lineHeight;
  if (spec.opacity !== undefined) fields.opacity = spec.opacity;
  if (spec.aspectRatio !== undefined) fields.aspectRatio = spec.aspectRatio;
  if (spec.order !== undefined) fields.order = spec.order;
  for (const prop of ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'alignSelf', 'alignContent', 'justifyItems', 'whiteSpace', 'textAlign', 'verticalAlign']) {
    if (spec[prop] !== undefined) fields[prop] = spec[prop];
  }
  if (spec.overflow !== undefined) {
    fields.overflowX = spec.overflow;
    fields.overflowY = spec.overflow;
  }
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const node = Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, styleRecordV2: makeV2Style(styleSpec || {}) }, extra);
  for (const child of children) if (child && typeof child === 'object') child.parentNode = node;
  return node;
}

const getStyleRecordV2 = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord: getStyleRecordV2, viewport, ...rest });
}

// ---------------------------------------------------------------------------
// Minimal embedded DOM extracted from games/random-dice/src/ui/hud.ts
// (topbar built in Hud constructor: `me` / `center` / `opp` / wave-progress).
// ---------------------------------------------------------------------------
const RANDOM_DICE_HUD_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>随机骰子 3D</title></head>
<body>
<div id="app">
  <div id="ui">
    <div class="hud">
      <div class="topbar">
        <div class="tb-side me">
          <span class="tb-label me">我方</span>
          <span class="hearts">
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
          </span>
          <span class="tb-wave"><img class="icon" width="15" height="15" alt=""><span class="tb-wave-text">第 1 波 · 小怪阶段</span></span>
          <span class="tb-time">0:30</span>
        </div>
        <div class="tb-center">
          <div class="bossbar hidden"></div>
        </div>
        <div class="tb-side opp">
          <span class="tb-wave"><img class="icon" width="15" height="15" alt=""><span class="tb-wave-text">第 1 波</span></span>
          <span class="hearts">
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
            <i class="heart"><img class="icon" width="19" height="19" alt=""></i>
          </span>
          <span class="tb-label opp">对手</span>
          <button class="icon-btn"><img class="icon" width="15" height="15" alt=""><span>1×</span></button>
          <button class="icon-btn">暂停</button>
          <button class="icon-btn danger">投降</button>
        </div>
        <div class="wave-progress"><i></i></div>
      </div>
    </div>
  </div>
</div>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Minimal embedded CSS extracted from games/random-dice/site/styles/game.css
// (layout-relevant declarations for the landing page + HUD top bar).
// ---------------------------------------------------------------------------
const RANDOM_DICE_HUD_CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; }
body { font-size: 15px; line-height: 1.5; font-variant-numeric: tabular-nums; }
#app { position: fixed; inset: 0; }
#ui { position: absolute; inset: 0; }
.hidden { display: none !important; }
img.icon { flex: none; vertical-align: -2px; }
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 40px;
  padding: 4px 10px;
  border: 1px solid #2b6a82;
  border-radius: 8px;
  background: #0e1330;
  font: inherit;
  font-size: 14px;
  white-space: nowrap;
}
.icon-btn .icon { width: 16px; height: 16px; }
.hud { position: absolute; inset: 0; }
.topbar {
  position: absolute;
  z-index: 3;
  top: 0;
  left: 0;
  right: 0;
  height: 56px;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 0 16px;
  overflow: hidden;
  border-bottom: 1px solid #232a55;
}
.tb-side {
  display: flex;
  flex: 1 1 0;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.tb-side.opp { justify-content: flex-end; }
.tb-label {
  font-size: 14px;
  letter-spacing: 0.1em;
  white-space: nowrap;
}
.hearts { display: inline-flex; gap: 3px; }
.heart {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 19px;
  height: 19px;
  font-style: normal;
  line-height: 1;
}
.heart .icon { width: 19px; height: 19px; }
.tb-wave {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-weight: 600;
  white-space: nowrap;
}
.tb-wave .icon { width: 15px; height: 15px; }
.tb-wave-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.tb-time { min-width: 38px; font-variant-numeric: tabular-nums; }
.tb-center { flex: 0 1 440px; min-width: 0; }
.wave-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: #0e1330; }
.wave-progress i { display: block; width: 0; height: 0; }
`;

// Deterministic text model approximating Microsoft YaHei at the authored
// sizes: CJK glyphs are 1em, ASCII/Latin are ~0.55em, spaces ~0.3em, `·` ~0.5em,
// plus the computed letter-spacing per character.
function measureTextRun(input) {
  const style = input.style && typeof input.style === 'object' ? input.style : {};
  const fontSize = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 15;
  const lineHeight = Number.isFinite(style.lineHeight) && style.lineHeight > 0
    ? style.lineHeight
    : fontSize * 1.5;
  const letterSpacing = Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0;
  let width = 0;
  for (const ch of String(input.text)) {
    if (ch === ' ') width += fontSize * 0.3;
    else if (/[\u3400-\u9fff]/.test(ch)) width += fontSize;
    else if (ch === '·') width += fontSize * 0.5;
    else width += fontSize * 0.55;
    width += letterSpacing;
  }
  return { width, height: lineHeight };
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
  const harness = createKernelTestHarness(parseRules(cssTexts));
  try {
    harness.resolveTree(doc.documentElement, { viewport });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport });
    const ctx = buildLayoutCallContext({
      viewport,
      getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
      measureTextRun,
    }, hooks, {}, viewport);
    const res = layoutTree(doc.documentElement, ctx);
    return { doc, res };
  } finally {
    harness.dispose();
  }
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

function textOf(node) {
  let out = '';
  for (const kid of node?.childNodes || []) {
    if (!kid || typeof kid !== 'object') continue;
    if (kid.nodeType === 3) out += kid.textContent || '';
    else out += textOf(kid);
  }
  return out;
}

function boxOf(res, node, message = 'layout box exists') {
  const box = node ? res.nodes.get(node) : undefined;
  assert.ok(box, message);
  return box;
}

function assertClose(actual, expected, eps, message) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message}: expected ${expected}, got ${actual} (delta ${actual - expected})`,
  );
}

// ---------------------------------------------------------------------------
// Focused js-layout unit tests for justify-content with negative free space
// (CSS Flexible Box Layout §8.1 / CSS Box Alignment §8.2 fallbacks).
// ---------------------------------------------------------------------------
function row(justify, extra = {}) {
  const items = [el({ width: 50, height: 10, flexShrink: 0 }), el({ width: 50, height: 10, flexShrink: 0 }), el({ width: 50, height: 10, flexShrink: 0 })];
  const root = el({ display: 'flex', width: 100, gapX: 10, justifyContent: justify, alignItems: 'flex-start', ...extra }, items);
  const res = layout(root);
  return { res, items };
}

test('M1366 unit: negative free space justify-content: flex-end aligns main-end and overflows main-start', () => {
  // 3x50 + 2x10 = 170 used in 100px -> free = -70.
  const { res, items } = row('flex-end');
  assert.deepEqual(items.map((n) => res.nodes.get(n).x), [-70, -10, 50]);
  assert.equal(res.nodes.get(items[2]).x + res.nodes.get(items[2]).w, 100);

  const reversed = row('flex-end', { flexDirection: 'row-reverse' });
  // row-reverse main-end is the left edge: last item left=0, overflow right.
  assert.deepEqual(reversed.items.map((n) => reversed.res.nodes.get(n).x), [120, 60, 0]);
  assert.equal(reversed.res.nodes.get(reversed.items[2]).x, 0);
});

test('M1366 unit: negative free space justify-content: center splits overflow across both edges', () => {
  const { res, items } = row('center');
  assert.deepEqual(items.map((n) => res.nodes.get(n).x), [-35, 25, 85]);
});

test('M1366 unit: flex column overflow flex-end aligns bottom main-end and auto margins stay zero on negative free space', () => {
  const a = el({ width: 20, height: 50, flexShrink: 0 });
  const b = el({ width: 20, height: 50, flexShrink: 0, marginTop: 'auto' });
  const c = el({ width: 20, height: 50, flexShrink: 0 });
  const root = el({ display: 'flex', flexDirection: 'column', width: 50, height: 100, gapY: 10, justifyContent: 'flex-end' }, [a, b, c]);
  const res = layout(root);
  // free = 100 - 170 = -70; auto margin resolves to 0; flex-end y = [-70, -10, 50].
  assert.deepEqual([res.nodes.get(a).y, res.nodes.get(b).y, res.nodes.get(c).y], [-70, -10, 50]);
});
