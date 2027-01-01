// M469: inline element layout box mapping.
//
// The Rust layout kernel emits corrupt border/content rects for in-flow
// `display:inline` element rows that carry padding/border inside a block
// descendant of a flex container (brick-breaker's `.screen` flex wrapper ->
// `.shell` -> `.achievement-line` -> `<kbd>`): left/top are wildly offset
// from the real line and width/height inflate to a line-sized box, while the
// anonymous text rows for the element's children are exact. rust-layout.mjs
// repairs the inline box from its descendant text-row boxes so the painted
// background follows the key text instead of a giant misplaced rectangle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

test.before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});

function decls(selector, declarations, order = 0) {
  return {
    selector,
    declarations: declarations.map(([prop, value]) => ({ prop, value })),
    media: null,
    order,
  };
}

const CSS = [
  decls('*', [['box-sizing', 'border-box']]),
  decls('.screen', [['display', 'flex'], ['padding', '40px']]),
  decls('.shell', [['width', '720px']]),
  decls('.achievement-line', [['margin', '0'], ['font-size', '10px'], ['line-height', '16px']]),
  decls('kbd', [
    ['padding', '1px 5px'],
    ['border', '1px solid #888'],
    ['border-bottom-width', '2px'],
    ['border-radius', '4px'],
    ['background', 'rgba(255, 255, 255, .05)'],
    ['font-size', '9px'],
  ]),
  decls('.achievement-line b', [['color', '#ffb03a']]),
  decls('kbd.rel', [['position', 'relative'], ['top', '3px'], ['left', '4px']]),
];

function findByTag(node, tag, out = []) {
  if (!node) return out;
  if (node.tagName && node.tagName.toLowerCase() === tag) out.push(node);
  for (const child of node.childNodes || []) findByTag(child, tag, out);
  return out;
}

function findByText(node, value, out = []) {
  if (!node) return out;
  if ((node.type === 'text' || node.nodeType === 3) && (node.textContent ?? node.text) === value) out.push(node);
  for (const child of node.childNodes || []) findByText(child, value, out);
  return out;
}

function layoutHtml(html) {
  const doc = buildDocumentFromHtml(html);
  const harness = createKernelTestHarness(CSS);
  try {
    harness.resolveTree(doc.documentElement, { viewport: VP });
    const engine = createRustLayout();
    try {
      const res = engine.layoutTree(doc.documentElement, {
        viewport: VP,
        styleOf: (n) => harness.getStyleRecordV2(n),
        getStyleRecordV2: (n) => harness.getStyleRecordV2(n),
        sideTables: harness.getStyleRecordV2SideTables(),
        getSideTables: () => harness.getStyleRecordV2SideTables(),
        measureTextRun: (input) => ({ width: Array.from(String(input.text)).length * 16 * 0.6, height: 19.2 }),
      });
      return { doc, res };
    } finally {
      engine.dispose();
    }
  } finally {
    harness.dispose();
  }
}

function assertClose(actual, expected, eps, label) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} ± ${eps}, got ${actual}`,
  );
}

const FLEX_INLINE_HTML = `<body><section class="screen"><div class="shell"><p class="achievement-line">成就 <b>0 / 12</b> · 按 <kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> 主动释放胶囊</p></div></section></body>`;

test('M469: display:inline <kbd> boxes follow their text fragments, not the whole line', () => {
  const { doc, res } = layoutHtml(FLEX_INLINE_HTML);
  const p = findByTag(doc.documentElement, 'p')[0];
  const pBox = res.nodes.get(p);
  assert.ok(pBox, 'paragraph box exists');
  assertClose(pBox.w, 720, 0.01, 'paragraph width');
  assertClose(pBox.y, 40, 0.01, 'paragraph y inside flex padding');

  const kbs = findByTag(p, 'kbd');
  assert.equal(kbs.length, 3, 'three kbd elements');
  const digitBoxes = ['1', '2', '3'].map((digit) => {
    const textNode = findByText(p, digit)[0];
    assert.ok(textNode, `text node ${digit} exists`);
    const box = res.nodes.get(textNode);
    assert.ok(box, `text box ${digit} exists`);
    return box;
  });

  let prevRight = -Infinity;
  kbs.forEach((kbd, i) => {
    const box = res.nodes.get(kbd);
    assert.ok(box, `kbd ${i} box exists`);
    const digit = digitBoxes[i];
    // (a) width tracks the digit run + horizontal padding/border (5+5+1+1 = 12),
    // far below the ~720px line width.
    assertClose(box.w, digit.w + 12, 0.5, `kbd ${i} width matches text + horizontal chrome`);
    assert.ok(box.w < pBox.w / 4, `kbd ${i} width is not line-sized (${box.w})`);
    // (b) x aligns with the digit inside it (left chrome = padding 5 + border 1).
    assertClose(box.x + 6, digit.x, 0.5, `kbd ${i} x aligns with its digit`);
    // (c) y sits on the parent line box (never above it by 20px+).
    assert.ok(Math.abs(box.y - pBox.y) <= 4, `kbd ${i} y stays on the parent line (${box.y} vs ${pBox.y})`);
    assert.ok(box.y >= pBox.y - 4 && box.y <= pBox.y + pBox.h, `kbd ${i} y within parent line band`);
    assert.ok(box.h <= pBox.h + 4, `kbd ${i} height stays line-sized (${box.h} vs ${pBox.h})`);
    // (d) sibling kbd boxes do not overlap.
    assert.ok(box.x >= prevRight - 0.01, `kbd ${i} starts after previous kbd ends (${box.x} vs ${prevRight})`);
    prevRight = box.x + box.w;
  });

  // Inline <b> gets the same repair: its box is the text run, not a giant rect.
  const b = findByTag(p, 'b')[0];
  const bBox = res.nodes.get(b);
  assert.ok(bBox, 'bold box exists');
  const bText = res.nodes.get(findByText(p, '0 / 12')[0]);
  assert.ok(bText, 'bold text box exists');
  assertClose(bBox.x, bText.x, 0.5, 'b x matches its text');
  assertClose(bBox.w, bText.w, 0.5, 'b width matches its text');
  assert.ok(bBox.w < pBox.w / 4, `b width is not line-sized (${bBox.w})`);
  assert.ok(Math.abs(bBox.y - pBox.y) <= 4, 'b y stays on the parent line');
});

test('M469: block-level elements keep their existing boxes', () => {
  const { doc, res } = layoutHtml(FLEX_INLINE_HTML);
  const screen = findByTag(doc.documentElement, 'section')[0];
  const shell = findByTag(doc.documentElement, 'div')[0];
  const p = findByTag(doc.documentElement, 'p')[0];
  const screenBox = res.nodes.get(screen);
  const shellBox = res.nodes.get(shell);
  const pBox = res.nodes.get(p);
  assert.ok(screenBox && shellBox && pBox, 'block boxes exist');
  assertClose(screenBox.w, 1000, 0.01, 'flex screen fills viewport width');
  assertClose(shellBox.x, 40, 0.01, 'shell starts at screen padding left');
  assertClose(shellBox.w, 720, 0.01, 'shell keeps its 720px width');
  assertClose(pBox.x, 40, 0.01, 'paragraph starts at shell content left');
  assertClose(pBox.w, 720, 0.01, 'paragraph fills shell width');
  assertClose(pBox.y, 40, 0.01, 'paragraph y inside flex padding');
});

test('M469: position: relative inline <kbd> is repaired like a static inline box', () => {
  const html = `<body><section class="screen"><div class="shell"><p class="achievement-line">按 <kbd class="rel">1</kbd> 释放</p></div></section></body>`;
  const { doc, res } = layoutHtml(html);
  const p = findByTag(doc.documentElement, 'p')[0];
  const pBox = res.nodes.get(p);
  assert.ok(pBox, 'paragraph box exists');
  const kbd = findByTag(p, 'kbd')[0];
  const box = res.nodes.get(kbd);
  assert.ok(box, 'relative kbd box exists');
  const digit = res.nodes.get(findByText(p, '1')[0]);
  assert.ok(digit, 'digit text box exists');
  assertClose(box.w, digit.w + 12, 0.5, 'relative kbd width matches text + horizontal chrome');
  assert.ok(box.w < pBox.w / 4, `relative kbd width is not line-sized (${box.w})`);
  assertClose(box.x + 6, digit.x, 0.5, 'relative kbd x aligns with its digit');
  assert.ok(Math.abs(box.y - pBox.y) <= 4, `relative kbd y stays on the parent line (${box.y} vs ${pBox.y})`);
  assert.ok(box.h <= pBox.h + 4, `relative kbd height stays line-sized (${box.h} vs ${pBox.h})`);
});
