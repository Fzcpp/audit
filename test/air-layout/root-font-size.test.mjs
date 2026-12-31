import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { layoutTree } from './helpers.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const LENGTH_PROPS = ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom'];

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
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  for (const prop of ['marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    if (spec[prop] !== undefined) fields[prop] = lenSpec(spec[prop]);
  }
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  if (spec.lineHeight !== undefined) fields.lineHeight = spec.lineHeight;
  if (spec.opacity !== undefined) fields.opacity = spec.opacity;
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

const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

test('rem resolves against computed root font-size from root style record; em uses own fontSize', () => {
  const child = el({ width: { unit: 'rem', value: 2 } });
  const capped = el({ width: { unit: 'rem', value: 10 }, maxWidth: { unit: 'rem', value: 5 } });
  const emBox = el({ fontSize: 20, width: { unit: 'em', value: 2 }, height: { unit: 'em', value: 2 } });
  const root = el({ width: 400, height: 100, fontSize: 20 }, [child, capped, emBox]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(child).w, 40);
  assert.equal(res.nodes.get(capped).w, 100);
  assert.equal(res.nodes.get(emBox).w, 40);
  assert.equal(res.nodes.get(emBox).h, 40);
});

test('createLayoutEngine forwards engine-level rootFontSize/getRootFontSize defaults', () => {
  const child = el({ width: { unit: 'rem', value: 2 } });
  const root = el({ width: 400, height: 100, fontSize: 20 }, [child]);
  const engineA = createLayoutEngine({ rootFontSize: 25 });
  const a = engineA.layoutTree(root, { getStyleRecord, viewport: { width: 400, height: 200 } });
  assert.equal(a.nodes.get(child).w, 50);
  const engineB = createLayoutEngine({ getRootFontSize: () => 32 });
  const b = engineB.layoutTree(root, { getStyleRecord, viewport: { width: 400, height: 200 } });
  assert.equal(b.nodes.get(child).w, 64);
  const c = engineB.layoutTree(root, {
    getStyleRecord,
    viewport: { width: 400, height: 200 },
    getRootFontSize: () => 10,
  });
  assert.equal(c.nodes.get(child).w, 20);
});

function vnode(tagName, className, children = []) {
  const node = {
    tagName,
    className: className || '',
    attributes: {},
    style: {},
    parentNode: null,
    childNodes: [],
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

test('kernel calc root font-size feeds layout rem/em chain at multiple viewports', () => {
  const harness = createKernelTestHarness([
    { selector: ':root', declarations: { '--ui-scale': '1.5', fontSize: 'calc(clamp(12px,1.6vh,36px)*var(--ui-scale))' } },
    { selector: '.app', declarations: { width: '2rem', height: '1rem' } },
    { selector: '.app .item', declarations: { display: 'block', width: '2em', height: 'calc(1rem + 5px)' } },
  ]);
  try {
    const item = vnode('SPAN', 'item');
    const app = vnode('DIV', 'app', [item]);
    const html = vnode('HTML', '', [app]);

    // clamp(12px, 1.6vh, 36px) * 1.5:
    //   600px tall viewport -> clamp(12, 9.6, 36) = 12 -> 18px root font-size;
    //   2000px tall viewport -> clamp(12, 32, 36) = 32 -> 48px root font-size.
    const wide = { width: 800, height: 600 };
    const resolvedWide = harness.resolveTree(html, { viewport: wide });
    const stylesWide = (node) => resolvedWide.stylesV2.get(node) || null;
    const r1 = layoutTree(html, {
      getStyleRecord: stylesWide,
      getRootFontSize: () => harness.getRootFontSize(html, { viewport: wide }),
      viewport: wide,
    });
    assert.equal(r1.nodes.get(app).w, 36);
    assert.equal(r1.nodes.get(app).h, 18);
    assert.equal(r1.nodes.get(item).w, 36);
    assert.equal(r1.nodes.get(item).h, 23);

    const tall = { width: 800, height: 2000 };
    const resolvedTall = harness.resolveTree(html, { viewport: tall });
    const stylesTall = (node) => resolvedTall.stylesV2.get(node) || null;
    const r2 = layoutTree(html, {
      getStyleRecord: stylesTall,
      getRootFontSize: () => harness.getRootFontSize(html, { viewport: tall }),
      viewport: tall,
    });
    assert.equal(r2.nodes.get(app).w, 96);
    assert.equal(r2.nodes.get(app).h, 48);
    assert.equal(r2.nodes.get(item).w, 96);
    assert.equal(r2.nodes.get(item).h, 53);
  } finally {
    harness.dispose();
  }
});
