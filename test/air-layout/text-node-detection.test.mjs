import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer, makeStyle, getStyleRecord } from './helpers.mjs';
import { layoutTree } from '../../src/air-layout/js-layout.mjs';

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
  const measureTextRun = charMeasurer(10, 20);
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
  const measureTextRun = charMeasurer(10, 20);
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
  const measureTextRun = charMeasurer(10, 20);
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
  const measureTextRun = charMeasurer(10, 20);
  const t = new FakeVText('hello');
  const mid = new FakeVElement({ styleSpec: { width: 200 }, childNodes: [t] });
  const root = el({ width: 400 }, [mid]);
  const res = layout(root, { measureTextRun });
  const midBox = res.nodes.get(mid);
  assert.ok(midBox, 'parent element must produce a LayoutBox');
  assert.equal(midBox.w, 200);
  assert.equal(midBox.h, 20);
  const tb = res.nodes.get(t);
  assert.ok(tb, 'text child must produce a LayoutBox');
  assert.equal(tb.w, 50);
  assert.equal(tb.h, 20);
  assert.equal(measureTextRun.calls.length, 1);
  assert.equal(measureTextRun.calls[0].text, 'hello');
  assert.equal(res.stats.measuredTextNodes, 1);
});

test('text-node detection: M512-shaped VText (nodeType 3, data only) still measured as text', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = new FakeVText('world');
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.ok(tb, 'text node must produce a LayoutBox');
  assert.equal(tb.w, 50);
  assert.equal(tb.h, 20);
  assert.deepEqual(tb.lines, [{ x: 0, y: 0, w: 50, h: 20 }]);
  assert.equal(measureTextRun.calls.length, 1);
  assert.equal(measureTextRun.calls[0].text, 'world');
  assert.equal(res.nodes.get(root).h, 20);
});

test('text-node detection: nodeType 3 with only data getter falls back to data text', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = { nodeType: 3, data: 'dataonly', childNodes: [], record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 80);
  assert.equal(res.nodes.get(t).h, 20);
  assert.equal(measureTextRun.calls[0].text, 'dataonly');
});

test('text-node detection: nodeType 9 document and nodeType 11 fragment are never text', () => {
  const measureTextRun = charMeasurer(10, 20);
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
  const measureTextRun = charMeasurer(10, 20);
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
  const measureTextRun = charMeasurer(10, 20);
  const t = text('fixture');
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.ok(tb, 'fixture text node must produce a LayoutBox');
  assert.equal(tb.w, 70);
  assert.equal(tb.h, 20);
  assert.equal(measureTextRun.calls[0].text, 'fixture');
});

test('text-node detection: plain { type: "#text" } without nodeType still text', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = { type: '#text', text: 'hash', record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 40);
  assert.equal(res.nodes.get(t).h, 20);
  assert.equal(measureTextRun.calls[0].text, 'hash');
});

test('text-node detection: plain string-text fixture without nodeType or type still text (fallback)', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = { text: 'plain', record: makeStyle({}) };
  const root = el({ width: 200 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 50);
  assert.equal(res.nodes.get(t).h, 20);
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
