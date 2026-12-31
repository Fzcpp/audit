import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { layoutTree, createRawLayout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace'];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${s}`] = len(spec.padding);
  if (spec.border !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${s}Width`] = len(spec.border);
  if (spec.margin !== undefined) for (const s of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${s}`] = len(spec.margin);
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = [], extra = {}) {
  const record = makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record }, extra);
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

// M1437: real air-font layoutText measurer with deterministic synthetic
// advances (space 0.28em, lowercase/other 0.5em, uppercase 0.62em, digits
// 0.55em, CJK/full-width 1em) — pure arithmetic, identical on every
// platform/CI, no OS font files.
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'pre-wrap'];
function realAdvance(face, cp) {
  if (cp >= 0x2e80) return face.sizePx;
  if (cp === 0x20) return face.sizePx * 0.28;
  if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
  if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
  return face.sizePx * 0.5;
}
function makeRealMeasurer() {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    const ta = style.textAlign;
    const textAlign = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
    const wsRaw = style.whiteSpace;
    const whiteSpace = typeof wsRaw === 'string'
      ? (wsRaw === 'break-spaces' ? 'pre-wrap' : wsRaw)
      : (WS_NAMES[wsRaw] || 'normal');
    const mw = Number.isFinite(input.maxWidth) ? input.maxWidth : input.availableWidth;
    const r = layoutText({
      text: String(input.text ?? ''),
      font: { sizePx },
      letterSpacing: Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0,
      lineHeightPx,
      whiteSpace,
      textAlign,
      ...(Number.isFinite(mw) && mw >= 0 ? { maxWidth: mw } : {}),
      metricsProvider: {
        getAdvance: realAdvance,
        getMetrics: () => ({ ascentPx: 0.88 * sizePx, descentPx: 0.12 * sizePx, lineGapPx: 0 }),
        getKern: () => 0,
      },
    });
    return {
      width: r.width,
      height: r.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
    };
  };
  fn.calls = calls;
  return fn;
}
const ADV = { space: (s) => s * 0.28, lower: (s) => s * 0.5, upper: (s) => s * 0.62, digit: (s) => s * 0.55, cjk: (s) => s };
const LH = Math.fround(19.2); // default StyleRecord line-height at 16px
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('block flow: auto width fills containing block, children stack vertically', () => {
  const a = el({ height: 50 });
  const b = el({ height: 40 });
  const root = el({ width: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.source, 'wasm');
  const r = res.nodes.get(root);
  assert.deepEqual(r, {
    x: 0, y: 0, w: 300, h: 90,
    contentX: 0, contentY: 0, contentW: 300, contentH: 90,
    lines: [], clipRect: null,
  });
  assert.equal(res.nodes.get(a).w, 300);
  assert.equal(res.nodes.get(a).h, 50);
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 50);
  assert.equal(res.nodes.get(b).h, 40);
});

test('block flow: root auto width fills viewport width', () => {
  const root = el({}, [el({ height: 10 })]);
  const res = layout(root, { viewport: { width: 640, height: 480 } });
  assert.equal(res.nodes.get(root).w, 640);
  assert.equal(res.nodes.get(root).h, 10);
});

test('block flow: padding and border expand content-box children and offset content origin', () => {
  const c = el({ width: 100, height: 50, padding: 10, border: 2 });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  const box = res.nodes.get(c);
  assert.equal(box.w, 124);
  assert.equal(box.h, 74);
  assert.equal(box.contentX, 12);
  assert.equal(box.contentY, 12);
  assert.equal(box.contentW, 100);
  assert.equal(box.contentH, 50);
  assert.equal(res.nodes.get(root).h, 74);
});

test('box-sizing: border-box width/height include padding and border', () => {
  const c = el({ boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 2 });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  const box = res.nodes.get(c);
  assert.equal(box.w, 100);
  assert.equal(box.h, 50);
  assert.equal(box.contentX, 12);
  assert.equal(box.contentY, 12);
  assert.equal(box.contentW, 76);
  assert.equal(box.contentH, 26);
});

test('percent width resolves against containing block content width', () => {
  const c = el({ width: '50%', height: 10 });
  const mid = el({ width: 200, padding: 20 }, [c]);
  const root = el({ width: 400 }, [mid]);
  const res = layout(root);
  assert.equal(res.nodes.get(mid).contentW, 200);
  assert.equal(res.nodes.get(c).w, 100);
  assert.equal(res.nodes.get(c).contentX, 20);
});

test('percent height resolves against definite containing block content height', () => {
  const c = el({ width: 10, height: '50%' });
  const mid = el({ boxSizing: 'border-box', width: 100, height: 100, padding: 10 }, [c]);
  const root = el({ width: 100 }, [mid]);
  const res = layout(root);
  assert.equal(res.nodes.get(mid).contentH, 80);
  assert.equal(res.nodes.get(c).h, 40);
});

test('percent height against auto-height parent resolves to auto (content height)', () => {
  const inner = el({ height: 30 });
  const c = el({ height: '50%' }, [inner]);
  const root = el({ width: 200 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 30);
  assert.equal(res.nodes.get(root).h, 30);
});

test('min-width / max-width constraints (max default UNIT.NONE means uncapped)', () => {
  const capped = el({ width: 200, maxWidth: 120 });
  const raised = el({ width: 20, minWidth: 60 });
  const uncapped = el({ width: 250 });
  const root = el({ width: 300 }, [capped, raised, uncapped]);
  const res = layout(root);
  assert.equal(res.nodes.get(capped).w, 120);
  assert.equal(res.nodes.get(raised).w, 60);
  assert.equal(res.nodes.get(uncapped).w, 250);
});

test('min-height / max-height constraints', () => {
  const maxed = el({ height: 200, maxHeight: 100 });
  const mined = el({ height: 10, minHeight: 30 });
  const root = el({ width: 100 }, [maxed, mined]);
  const res = layout(root);
  assert.equal(res.nodes.get(maxed).h, 100);
  assert.equal(res.nodes.get(mined).h, 30);
  assert.equal(res.nodes.get(root).h, 130);
});

test('negative margin-bottom pulls the next block up', () => {
  const a = el({ height: 40, marginBottom: -10 });
  const b = el({ height: 30 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(b).y, 30);
  assert.equal(res.nodes.get(root).h, 60);
});

test('display:none subtree produces no LayoutBox entries', () => {
  const a = el({ height: 20 });
  const inner = el({ height: 5 });
  const hidden = el({ display: 'none', height: 50 }, [inner]);
  const b = el({ height: 30 });
  const root = el({ width: 100 }, [a, hidden, b]);
  const res = layout(root);
  assert.equal(res.nodes.has(hidden), false);
  assert.equal(res.nodes.has(inner), false);
  assert.equal(res.nodes.get(b).y, 20);
  assert.equal(res.nodes.get(root).h, 50);
  assert.equal(res.stats.nodeCount, 3);
});

test('inline-block items flow horizontally and wrap onto next line', () => {
  const a = el({ display: 'inline-block', width: 40, height: 20 });
  const b = el({ display: 'inline-block', width: 40, height: 20 });
  const c = el({ display: 'inline-block', width: 40, height: 20 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y], [0, 0]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).y], [40, 0]);
  assert.deepEqual([res.nodes.get(c).x, res.nodes.get(c).y], [0, 20]);
  assert.equal(res.nodes.get(root).h, 40);
});

test('inline-block shrink-to-fit width when width is auto', () => {
  const inner = el({ width: 30, height: 10 });
  const ib = el({ display: 'inline-block', padding: 5 }, [inner]);
  const root = el({ width: 200 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 40);
  assert.equal(res.nodes.get(ib).h, 20);
});

test('explicit height smaller than content keeps box height and lets children overflow', () => {
  const child = el({ height: 50 });
  const root = el({ width: 100, height: 30 }, [child]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 30);
  assert.equal(res.nodes.get(root).contentH, 30);
  assert.equal(res.nodes.get(child).h, 50);
});

test('empty text nodes are skipped without producing a box', () => {
  const t = text('');
  const root = el({ width: 100 }, [t]);
  const res = layout(root);
  assert.equal(res.nodes.has(t), false);
  assert.equal(res.nodes.get(root).h, 0);
  assert.equal(res.stats.nodeCount, 1);
});

test('nested blocks use parent content box as containing block', () => {
  const leaf = el({ width: '100%', height: 10 });
  const mid = el({ boxSizing: 'border-box', width: 150, padding: 10, border: 5 }, [leaf]);
  const root = el({ width: 300 }, [mid]);
  const res = layout(root);
  const m = res.nodes.get(mid);
  assert.equal(m.x, 0);
  assert.equal(m.w, 150);
  assert.equal(m.contentX, 15);
  assert.equal(m.contentW, 120);
  const l = res.nodes.get(leaf);
  assert.equal(l.x, 15);
  assert.equal(l.w, 120);
});

test('standalone layoutTree export works with getStyleRecord and viewport', () => {
  const t = text('hey');
  const root = el({ width: 100 }, [t]);
  const res = layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
    measureTextRun: ({ text: v }) => ({ width: v.length * 10, height: 20 }),
  });
  assert.equal(res.nodes.get(t).w, 30);
  assert.equal(res.source, 'wasm');
});
