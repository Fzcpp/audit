import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { OVERFLOW, DISPLAY, POSITION } from '../../src/air-contracts/style-contract.mjs';

function htmlEl(children = [], style = {}) {
  const n = el(style, children);
  n.tagName = 'HTML';
  return n;
}
function bodyEl(children = [], style = {}) {
  const n = el(style, children);
  n.tagName = 'BODY';
  return n;
}
function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

test('M710: html(auto) > body(height:100%) resolves against the viewport (boxhead shape)', () => {
  const inner = el({ width: 100, height: 50 });
  const menu = el({ position: POSITION.FIXED, left: 0, right: 0, top: 0, bottom: 0 }, [inner]);
  const body = bodyEl([menu], { height: '100%', overflow: 'hidden' });
  const html = htmlEl([body]);
  const res = layout(html, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(body).h, 600);
  assert.equal(res.nodes.get(html).h, 600, 'auto html height grows to its definite-height body child');
  assert.deepEqual(rect(res, menu), [0, 0, 800, 600]);
  assert.deepEqual(rect(res, inner), [0, 0, 100, 50]);
});

test('M710: percentage chain through html/body keeps resolving (body 100% -> div 100%)', () => {
  const gc = el({ height: 40 });
  const div = el({ height: '100%' }, [gc]);
  const body = bodyEl([div], { height: '100%' });
  const html = htmlEl([body]);
  const res = layout(html, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(body).h, 600);
  assert.equal(res.nodes.get(div).h, 600);
});

test('M710: non-html root keeps indefinite percentage basis (auto), deeper % stays auto', () => {
  const inner = el({ height: 30 });
  const c = el({ height: '50%' }, [inner]);
  const root = el({ width: 200 }, [c]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(c).h, 30);
  assert.equal(res.nodes.get(root).h, 30);
});

test('M710: html with explicit height still wins over the ICB fallback', () => {
  const body = bodyEl([el({ height: 10 })], { height: '50%' });
  const html = htmlEl([body], { height: 400 });
  const res = layout(html, { viewport: { width: 800, height: 900 } });
  assert.equal(res.nodes.get(html).h, 400);
  assert.equal(res.nodes.get(body).h, 200);
});

test('M710: inline whitespace between inline spans keeps one collapsed space (brick title shape)', () => {
  const mp = { getAdvance: () => 120, getMetrics: () => ({ ascentPx: 90, descentPx: 20, lineGapPx: 0 }), getKern: () => 0 };
  const meas = ({ text: t, style, maxWidth }) => {
    const r = layoutText({ text: t, font: { sizePx: style.fontSize || 16 }, letterSpacing: style.letterSpacing || 0, lineHeightPx: style.lineHeight || 20, whiteSpace: typeof style.whiteSpace === 'string' ? style.whiteSpace : 'normal', metricsProvider: mp, ...(maxWidth ? { maxWidth } : {}) });
    return { width: r.rect.width, height: r.rect.height, lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })) };
  };
  const FS = { fontSize: 120, lineHeight: 101, letterSpacing: -6 };
  const s1 = el({ display: 'inline', ...FS }, [text('AB', FS)]);
  const slash = el({ display: 'inline-block', width: 25, height: 80 });
  const s2 = el({ display: 'inline', ...FS }, [text('C', FS)]);
  const ws1 = text('\n          ', FS), ws2 = text('\n          ', FS), ws3 = text('\n        ', FS);
  const h1 = el({ width: 800, ...FS }, [ws1, s1, ws2, slash, ws3, s2]);
  const res = layout(h1, { measureTextRun: meas, viewport: { width: 1000, height: 900 } });
  // M940: trailing letter-spacing is never subtracted from inline box
  // widths. With ls=-6 the folded advance sums are 228 for two chars
  // ((120-6)*2) and 114 for one char — Chrome keeps the folded extent in
  // the inline box rect (and in line alignment extents).
  assert.equal(res.nodes.get(s1).w, 228);
  assert.equal(res.nodes.get(s2).w, 114);
  // Collapsed spaces occupy real width between inline siblings (ws2/ws3 are
  // present) while the leading ws1 is dropped.
  assert.equal(res.nodes.has(ws1), false);
  assert.ok(res.nodes.has(ws2), 'collapsed space between span and slash must exist');
  assert.ok(res.nodes.has(ws3), 'collapsed space between slash and span must exist');
  assert.ok(res.nodes.get(ws2).w > 0, 'collapsed space has real width, not a zero-width placeholder');
  assert.ok(res.nodes.get(slash).x > res.nodes.get(s1).x + res.nodes.get(s1).w, 'slash starts after the collapsed space');
  assert.ok(res.nodes.get(s2).x > res.nodes.get(slash).x + res.nodes.get(slash).w, 'solid span starts after the trailing collapsed space');
});

test('M710: trailing letter-spacing trim applies only when the host folds it', () => {
  const FS = { fontSize: 20, lineHeight: 24, letterSpacing: -5 };
  // charMeasurer ignores letterSpacing entirely, so widths must stay untouched.
  const measureTextRun = charMeasurer(10, 20);
  const t = text('AB', FS);
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 20, 'host ignoring letterSpacing must not be trimmed');
});

test('M940: trailing letter-spacing records informational trim without shrinking the box', () => {
  // Folding host: advance 12/char, ls folded into the last advance. Old M710
  // subtracted ls from width (36-12=24); M940 keeps the folded box extent 36
  // and records trailingTrim=12 informationally (never consumed by widths
  // or alignment offsets).
  const FS = { fontSize: 20, lineHeight: 24, letterSpacing: 12 };
  const meas = ({ text: t, style }) => {
    const ls = (style && style.letterSpacing) || 0;
    const base = [...t].reduce((sum, ch) => sum + (ch === ' ' ? 6 : 12), 0);
    const w = t.length ? base + ls : 0;
    return { width: w, height: 24, lines: [{ x: 0, y: 0, w, h: 24 }] };
  };
  const t = text('AB', FS);
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun: meas });
  assert.equal(res.nodes.get(t).w, 36, 'untrimmed extent is (12+12)+12=36; trim must not be subtracted');
  assert.equal(res.nodes.get(t).trailingTrim, 12, 'folded trailing letter-spacing recorded informationally');
  assert.equal(res.nodes.get(t).x, 0, 'left-aligned position unaffected by recorded trim');
});
