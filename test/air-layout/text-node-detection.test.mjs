import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, makeStyle, getStyleRecord } from './helpers.mjs';
import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';

// M1437: deterministic real layoutText measurer (space 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em, CJK/full-width 1em).
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'pre-wrap'];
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
        getAdvance: (face, cp) => {
          if (cp >= 0x2e80) return face.sizePx;
          if (cp === 0x20) return face.sizePx * 0.28;
          if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
          if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
          return face.sizePx * 0.5;
        },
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
const ADV = { space: 16 * 0.28, lower: 16 * 0.5, upper: 16 * 0.62, digit: 16 * 0.55, cjk: 16 };
const LH = Math.fround(19.2); // default StyleRecord line-height
const runLen = (s) => [...s].reduce((w, ch) => {
  const cp = ch.codePointAt(0);
  if (cp >= 0x2e80) return w + ADV.cjk;
  if (cp === 0x20) return w + ADV.space;
  if (cp >= 0x41 && cp <= 0x5a) return w + ADV.upper;
  if (cp >= 0x30 && cp <= 0x39) return w + ADV.digit;
  return w + ADV.lower;
}, 0);
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// M512 air-vnode VElement 形状：nodeType 1 + childNodes [] + get text() 返回 textContent 字符串。
// 修复前 isTextNode() 把它误判为文本节点，元素被当文本 run（空串）跳过、没有布局盒。
class FakeVElement {
  constructor({ styleSpec = {}, childNodes = [] } = {}) {
    this.nodeType = 1;
    this.childNodes = childNodes;
    this.record = makeStyle(styleSpec);
  }

  get textContent() {
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 3) out += c.data ?? '';
      else if (c.nodeType === 1 || c.nodeType === 11) out += c.textContent;
    }
    return out;
  }

  get text() {
    return this.textContent;
  }
}

// M512 air-vnode VText 形状：nodeType 3 + data，无 text 属性（靠 VNode.textContent getter）。
class FakeVText {
  constructor(data = '') {
    this.nodeType = 3;
    this.childNodes = [];
    this.data = data;
  }

  get textContent() {
    return this.data ?? '';
  }
}

test('text-node detection: M512-shaped empty element lays out as element box (not text run)', () => {
  const measureTextRun = makeRealMeasurer();
  const leaf = new FakeVElement({ styleSpec: { width: 120, height: 30 } });
  const root = el({ width: 300 }, [leaf]);
  const res = layout(root, { measureTextRun });
  const box = res.nodes.get(leaf);
  assert.ok(box, 'element must produce a LayoutBox');
  assert.equal(box.w, 120);
  assert.equal(box.h, 30);
  assert.equal(box.x, 0);
  assert.equal(box.y, 0);
  assert.deepEqual(box.lines, []);
  assert.equal(res.nodes.get(root).h, 30);
  assert.equal(res.stats.measuredTextNodes, 0);
  assert.equal(measureTextRun.calls.length, 0);
});

test('text-node detection: M512-shaped empty element as root produces element box', () => {
  const measureTextRun = makeRealMeasurer();
  const root = new FakeVElement({ styleSpec: { width: 200, height: 44 } });
  const res = layoutTree(root, {
    getStyleRecord,
    viewport: { width: 800, height: 600 },
    measureTextRun,
  });
  const box = res.nodes.get(root);
  assert.ok(box, 'root element must produce a LayoutBox');
  assert.equal(box.w, 200);
  assert.equal(box.h, 44);
  assert.deepEqual(box.lines, []);
  assert.equal(measureTextRun.calls.length, 0);
});

test('text-node detection: <a>-like element with string text property and no children is an element box', () => {
  const measureTextRun = makeRealMeasurer();
  const a = el({ width: 90, height: 25 }, [], { nodeType: 1, text: 'link' });
  const root = el({ width: 300 }, [a]);
  const res = layout(root, { measureTextRun });
  const box = res.nodes.get(a);
  assert.ok(box, '<a>-like element must produce a LayoutBox');
  assert.equal(box.w, 90);
  assert.equal(box.h, 25);
  assert.deepEqual(box.lines, []);
  assert.equal(res.nodes.get(root).h, 25);
  assert.equal(res.stats.measuredTextNodes, 0);
  assert.equal(measureTextRun.calls.length, 0);
});

test('text-node detection: nodeType 1 element containing a VText child lays out both boxes', () => {
  const measureTextRun = makeRealMeasurer();
  const t = new FakeVText('hello');
  const mid = new FakeVElement({ styleSpec: { width: 200 }, childNodes: [t] });
  const root = el({ width: 400 }, [mid]);
  const res = layout(root, { measureTextRun });
  const midBox = res.nodes.get(mid);
  assert.ok(midBox, 'parent element must produce a LayoutBox');
  assert.equal(midBox.w, 200);
  assert.ok(approx(midBox.h, LH), `mid h ${midBox.h}`);
  const tb = res.nodes.get(t);
  assert.ok(tb, 'text child must produce a LayoutBox');
  assert.ok(approx(tb.w, runLen('hello')), `hello w ${tb.w}`);
  assert.ok(approx(tb.h, LH), `hello h ${tb.h}`);
  assert.equal(measureTextRun.calls.length, 1);
  assert.equal(measureTextRun.calls[0].text, 'hello');
  assert.equal(res.stats.measuredTextNodes, 1);
});

test('text-node detection: M512-shaped VText (nodeType 3, data only) still measured as text', () => {
  const measureTextRun = makeRealMeasurer();
  const t = new FakeVText('world');
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.ok(tb, 'text node must produce a LayoutBox');
  assert.ok(approx(tb.w, runLen('world')), `world w ${tb.w}`);
  assert.ok(approx(tb.h, LH), `world h ${tb.h}`);
  assert.equal(tb.lines.length, 1);
  assert.ok(approx(tb.lines[0].x, 0) && approx(tb.lines[0].y, 0), 'line origin');
  assert.ok(approx(tb.lines[0].w, runLen('world')), `line w ${tb.lines[0].w}`);
  assert.ok(approx(tb.lines[0].h, LH), `line h ${tb.lines[0].h}`);
  assert.equal(measureTextRun.calls.length, 1);
  assert.equal(measureTextRun.calls[0].text, 'world');
  assert.ok(approx(res.nodes.get(root).h, LH), `root h ${res.nodes.get(root).h}`);
});

test('text-node detection: nodeType 3 with only data getter falls back to data text', () => {
  const measureTextRun = makeRealMeasurer();
  const t = { nodeType: 3, data: 'dataonly', childNodes: [], record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.ok(approx(res.nodes.get(t).w, runLen('dataonly')), `dataonly w ${res.nodes.get(t).w}`);
  assert.ok(approx(res.nodes.get(t).h, LH), `dataonly h ${res.nodes.get(t).h}`);
  assert.equal(measureTextRun.calls[0].text, 'dataonly');
});

test('text-node detection: nodeType 9 document and nodeType 11 fragment are never text', () => {
  const measureTextRun = makeRealMeasurer();
  const docChild = el({ height: 12 });
  const doc = Object.assign(
    { nodeType: 9, childNodes: [docChild], text: '' },
    { record: makeStyle({ width: 250 }) },
  );
  const fragChild = el({ height: 9 });
  const frag = Object.assign(
    { nodeType: 11, childNodes: [fragChild], text: '', record: makeStyle({ width: 150 }) },
  );
  const root = el({ width: 400 }, [doc, frag]);
  const res = layout(root, { measureTextRun });
  const docBox = res.nodes.get(doc);
  const fragBox = res.nodes.get(frag);
  assert.ok(docBox, 'document node must produce a LayoutBox');
  assert.ok(fragBox, 'fragment node must produce a LayoutBox');
  assert.equal(docBox.w, 250);
  assert.equal(docBox.h, 12);
  assert.equal(fragBox.w, 150);
  assert.equal(fragBox.h, 9);
  assert.equal(measureTextRun.calls.length, 0);
});

test('text-node detection: nodeType 8 comment is not treated as text nor laid out', () => {
  const measureTextRun = makeRealMeasurer();
  const comment = { nodeType: 8, data: 'note', childNodes: [], text: 'note', record: makeStyle({}) };
  const sibling = el({ height: 10 });
  const root = el({ width: 100 }, [comment, sibling]);
  const res = layout(root, { measureTextRun });
  // 注释节点走元素路径：默认 BLOCK 样式、无显式尺寸 → 零高盒，不进 measureTextRun。
  assert.equal(res.nodes.get(root).h, 10);
  assert.equal(measureTextRun.calls.length, 0);
  assert.equal(res.stats.measuredTextNodes, 0);
});

test('text-node detection: plain fixture { type: "text", text } without nodeType still text', () => {
  const measureTextRun = makeRealMeasurer();
  const t = text('fixture');
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.ok(tb, 'fixture text node must produce a LayoutBox');
  assert.ok(approx(tb.w, runLen('fixture')), `fixture w ${tb.w}`);
  assert.ok(approx(tb.h, LH), `fixture h ${tb.h}`);
  assert.equal(measureTextRun.calls[0].text, 'fixture');
});

test('text-node detection: plain { type: "#text" } without nodeType still text', () => {
  const measureTextRun = makeRealMeasurer();
  const t = { type: '#text', text: 'hash', record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.ok(approx(res.nodes.get(t).w, runLen('hash')), `hash w ${res.nodes.get(t).w}`);
  assert.ok(approx(res.nodes.get(t).h, LH), `hash h ${res.nodes.get(t).h}`);
  assert.equal(measureTextRun.calls[0].text, 'hash');
});

test('text-node detection: plain string-text fixture without nodeType or type still text (fallback)', () => {
  const measureTextRun = makeRealMeasurer();
  const t = { text: 'plain', record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.ok(approx(res.nodes.get(t).w, runLen('plain')), `plain w ${res.nodes.get(t).w}`);
  assert.ok(approx(res.nodes.get(t).h, LH), `plain h ${res.nodes.get(t).h}`);
  assert.equal(measureTextRun.calls[0].text, 'plain');
});

test('text-node detection: empty M512-shaped element does not collapse sibling flow', () => {
  const a = el({ height: 20 });
  const empty = new FakeVElement({ styleSpec: { height: 7 } });
  const b = el({ height: 30 });
  const root = el({ width: 300 }, [a, empty, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(empty).h, 7);
  assert.equal(res.nodes.get(empty).y, 20);
  assert.equal(res.nodes.get(b).y, 27);
  assert.equal(res.nodes.get(root).h, 57);
});

test('M1437 real metrics: mixed CJK+Latin VText child measures by real advances', () => {
  const measureTextRun = makeRealMeasurer();
  const t = new FakeVText('ab中文');
  const mid = new FakeVElement({ styleSpec: { width: 200 }, childNodes: [t] });
  const root = el({ width: 400 }, [mid]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.ok(tb, 'mixed VText child must produce a LayoutBox');
  const expected = 2 * ADV.lower + 2 * ADV.cjk;
  assert.ok(approx(tb.w, expected), `mixed w ${tb.w} ~= ${expected}`);
  assert.ok(!approx(tb.w, 4 * 10), 'uniform 10px fake would give 40');
  assert.equal(measureTextRun.calls[0].text, 'ab中文');
});

test('M1437 real metrics: fake element holding text still never enters the measurer', () => {
  const measureTextRun = makeRealMeasurer();
  const leaf = new FakeVElement({ styleSpec: { width: 120, height: 30 } });
  const root = el({ width: 300 }, [leaf]);
  const res = layout(root, { measureTextRun });
  assert.ok(res.nodes.get(leaf), 'element box exists');
  assert.equal(measureTextRun.calls.length, 0, 'element must not be measured as a text run');
});
