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

test('M710: trailing letter-spacing trim applies only when the host folds it', () => {
  const FS = { fontSize: 20, lineHeight: 24, letterSpacing: -5 };
  // charMeasurer ignores letterSpacing entirely, so widths must stay untouched.
  const measureTextRun = charMeasurer(10, 20);
  const t = text('AB', FS);
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 20, 'host ignoring letterSpacing must not be trimmed');
});
