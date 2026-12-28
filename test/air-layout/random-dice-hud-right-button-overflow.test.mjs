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
import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { el, layout } from './helpers.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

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

test('M1366 random-dice 1000x900: overflowing 投降 ends at topbar content right edge (984), not past viewport', () => {
  const { doc, res } = layoutDocument(RANDOM_DICE_HUD_HTML, [RANDOM_DICE_HUD_CSS]);
  const topbar = byClass(doc.body, 'topbar')[0];
  const sides = byClass(topbar, 'tb-side');
  assert.equal(sides.length, 2);
  const me = sides[0];
  const opp = sides[1];
  assert.equal(textOf(byClass(me, 'tb-label')[0]), '我方');
  const oppChildren = (opp.childNodes || []).filter((n) => n && n.nodeType === 1);
  const oppWave = oppChildren[0];
  const oppHearts = oppChildren[1];
  const oppLabel = oppChildren[2];
  const speedBtn = oppChildren[3];
  const pauseBtn = oppChildren[4];
  const surrenderBtn = oppChildren[5];
  assert.equal(textOf(oppLabel), '对手');
  assert.equal(textOf(pauseBtn), '暂停');
  assert.equal(textOf(surrenderBtn), '投降');

  // CSS spec geometry derived from the embedded rules:
  //   .topbar: 1000px wide, border-box, padding 0 16px -> content right = 984.
  //   flex children (me flex 1 1 0, center flex 0 1 440px, opp flex 1 1 0)
  //   with gap 16: available = 1000 - 32 - 32 = 936; free = 936 - 440 = 496
  //   split equally between me/opp -> 248 each; opp x = 16+248+16+440+16 = 736.
  const topbarBox = boxOf(res, topbar);
  const oppBox = boxOf(res, opp);
  assert.deepEqual([topbarBox.x, topbarBox.w], [0, 1000]);
  assert.equal(oppBox.x, 736);
  assert.equal(oppBox.w, 248);
  assert.equal(oppBox.x + oppBox.w, 984);
  const contentRight = topbarBox.x + topbarBox.w - 16;
  assert.equal(contentRight, 984);

  // Right-group intrinsic sizes from the embedded CSS + deterministic text:
  //   wave icon 15 + gap 5 + "第 1 波" (15+4.5+8.25+4.5+15=47.25) = 67.25
  //   hearts 3*19 + 2*3 = 63
  //   label "对手" 2*14 + 2*1.4 = 30.8
  //   speed icon 16 + gap 5 + "1×" 2*7.7=15.4 + padding 20 + border 2 = 58.4
  //   pause/surrender "暂停"/"投降" 2*14=28 + padding 20 + border 2 = 50
  // Sum = 319.45 + gap 10*5 = 369.45 > 248. `.tb-wave` is the only child with
  // min-width:0, so it absorbs the 121.45px deficit and collapses to 0; the
  // remaining 302.2px still overflows the 248px box by 54.2px.
  const waveBox = boxOf(res, oppWave, 'opp wave box');
  const heartsBox = boxOf(res, oppHearts, 'opp hearts box');
  const labelBox = boxOf(res, oppLabel, 'opp label box');
  const speedBox = boxOf(res, speedBtn, 'speed button box');
  const pauseBox = boxOf(res, pauseBtn, 'pause button box');
  const surrenderBox = boxOf(res, surrenderBtn, 'surrender button box');

  // M1234 min-width:auto floor stays intact: buttons keep full content width.
  assert.equal(surrenderBox.w, 50, '投降 keeps its content width (not squashed)');
  assert.equal(pauseBox.w, 50, '暂停 keeps its content width (not squashed)');
  assertClose(speedBox.w, 58.4, 1e-6, '1× button keeps icon+label content width');
  assert.equal(heartsBox.w, 63, 'hearts keep 3x19px + 2x3px gap');
  assertClose(labelBox.w, 30.8, 1e-6, '对手 keeps nowrap label width');
  assert.equal(waveBox.w, 0, 'only the min-width:0 wave item absorbs the main-axis deficit');

  // Overflow alignment: flex-end keeps the main-end edge of the content flush
  // with the container's main-end edge (984) and overflows toward the start.
  assertClose(surrenderBox.x + surrenderBox.w, contentRight, 1e-6,
    '投降 right edge = topbar content right edge (CSS justify-content: flex-end with overflow)');
  assertClose(surrenderBox.x, contentRight - 50, 1e-6, '投降 starts at 934');
  assert.ok(surrenderBox.x >= 0 && surrenderBox.x + surrenderBox.w <= VP.width,
    `投降 stays inside the 1000px viewport, got [${surrenderBox.x}, ${surrenderBox.x + surrenderBox.w}]`);

  assertClose(pauseBox.x, surrenderBox.x - 10 - 50, 1e-6, '暂停 sits 10px gap before 投降');
  assertClose(speedBox.x, pauseBox.x - 10 - 58.4, 1e-6, '1× sits 10px gap before 暂停');
  assertClose(labelBox.x, speedBox.x - 10 - 30.8, 1e-6, '对手 sits 10px gap before 1×');
  assertClose(heartsBox.x, labelBox.x - 10 - 63, 1e-6, 'hearts sit 10px gap before 对手');
  assertClose(waveBox.x, oppBox.x - 54.2, 1e-6, 'overflowing group starts 54.2px left of opp content start');
  assertClose(heartsBox.x, 691.8, 1e-6, 'hearts x = 984 - 302.2 + 10 (end-aligned group)');
});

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

test('M1366 unit: space-* negative free space falls back per CSS (between -> start, around/evenly -> center)', () => {
  const between = row('space-between');
  assert.deepEqual(between.items.map((n) => between.res.nodes.get(n).x), [0, 60, 120]);
  for (const justify of ['space-around', 'space-evenly']) {
    const { res, items } = row(justify);
    assert.deepEqual(items.map((n) => res.nodes.get(n).x), [-35, 25, 85], justify);
  }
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
