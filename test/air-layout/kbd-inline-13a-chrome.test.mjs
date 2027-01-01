// M725: 13a inline element box repair must keep horizontal padding+border
// chrome for genuine non-blockified `display:inline` boxes even when the
// kernel box reports lines or when nested inline-level descendants hide the
// direct text rows. Uses inline-styled spans only (no UA monospace font
// family) so fontFamilyId stays 0 and the UST1 pool remap path is untouched.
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

const CHROME = 12; // padding 5 + 5 + border 1 + 1

const CSS = [
  decls('*', [['box-sizing', 'border-box']]),
  decls('body', [['margin', '0px'], ['font-size', '16px'], ['line-height', '24px']]),
  decls('p', [['margin', '0px']]),
  decls('.line', [['margin', '0px'], ['font-size', '10px'], ['line-height', '16px']]),
  decls('.k', [
    ['display', 'inline'],
    ['padding', '0px 5px'],
    ['border', '1px solid #888888'],
  ]),
  decls('.kin', [
    ['display', 'inline'],
    ['padding', '0px 4px'],
    ['border', '1px solid #444444'],
  ]),
  decls('.kib', [
    ['display', 'inline-block'],
    ['padding', '0px 2px'],
  ]),
  decls('.btn', [
    ['display', 'inline-flex'],
    ['align-items', 'center'],
    ['height', '40px'],
    ['padding', '0px 10px'],
  ]),
  decls('.kflex', [
    ['display', 'inline'],
    ['width', '50px'],
    ['padding', '0px 5px'],
    ['border', '1px solid #888888'],
  ]),
  decls('.kabs', [
    ['position', 'absolute'],
    ['top', '2px'],
    ['left', '3px'],
  ]),
];

function findByClass(node, cls, out = []) {
  if (!node) return out;
  const cn = node.getAttribute ? node.getAttribute('class') : null;
  if (typeof cn === 'string' && cn.split(/\s+/).includes(cls)) out.push(node);
  for (const child of node.childNodes || []) findByClass(child, cls, out);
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

test('M725: nested inline wrapper inside padded inline span keeps outer chrome', () => {
  const { doc, res } = layoutHtml('<body><p class="line">按 <span class="k"><b>Enter</b></span> 确认</p></body>');
  const k = findByClass(doc.documentElement, 'k')[0];
  const kBox = res.nodes.get(k);
  const textBox = res.nodes.get(findByText(k, 'Enter')[0]);
  assert.ok(kBox && textBox, 'boxes exist');
  assertClose(kBox.w, textBox.w + CHROME, 0.5, 'outer span width = text + horizontal chrome');
  assertClose(kBox.x + 6, textBox.x, 0.5, 'outer span left edge starts 6px left of text');
  assertClose(kBox.contentX, textBox.x, 0.5, 'outer span contentX is the fragment start');
});

test('M725: inline span whose content is an inline-block child keeps chrome around the atomic box', () => {
  const html = '<body><p class="line">按 <span class="k"><span class="kib">x</span></span></p></body>';
  const { doc, res } = layoutHtml(html);
  const k = findByClass(doc.documentElement, 'k')[0];
  const kib = findByClass(doc.documentElement, 'kib')[0];
  const kBox = res.nodes.get(k);
  const kibBox = res.nodes.get(kib);
  assert.ok(kBox && kibBox, 'boxes exist');
  assertClose(kBox.x + 6, kibBox.x, 0.5, 'outer span starts 6px left of inline-block child');
  assertClose(kBox.w, kibBox.w + CHROME, 0.5, 'outer span width = inline-block width + horizontal chrome');
  assertClose(kBox.y, kibBox.y, 0.5, 'outer span top follows atomic child top');
});

test('M725: nested padded inline span chrome is part of the outer fragment union', () => {
  const html = '<body><p class="line">按 <span class="k"><span class="kin">x</span></span></p></body>';
  const { doc, res } = layoutHtml(html);
  const k = findByClass(doc.documentElement, 'k')[0];
  const kin = findByClass(doc.documentElement, 'kin')[0];
  const kBox = res.nodes.get(k);
  const kinBox = res.nodes.get(kin);
  const textBox = res.nodes.get(findByText(kin, 'x')[0]);
  assert.ok(kBox && kinBox && textBox, 'boxes exist');
  assertClose(kinBox.w, textBox.w + 10, 0.5, 'inner span width = text + its own chrome (4+4+1+1)');
  assertClose(kBox.x + 6, kinBox.x, 0.5, 'outer span starts 6px left of inner span box');
  assertClose(kBox.w, kinBox.w + CHROME, 0.5, 'outer span width = inner span width + outer chrome');
});

test('M725: flex item inline span is blockified and keeps its explicit width', () => {
  const html = '<body><button class="btn"><span class="k kflex">AB</span></button></body>';
  const { doc, res } = layoutHtml(html);
  const span = findByClass(doc.documentElement, 'kflex')[0];
  const spanBox = res.nodes.get(span);
  const textBox = res.nodes.get(findByText(span, 'AB')[0]);
  assert.ok(spanBox && textBox, 'boxes exist');
  assertClose(spanBox.w, 50, 0.51, 'blockified inline flex item keeps explicit 50px width');
  assert.ok(spanBox.w > textBox.w + CHROME + 5, 'width is not rewritten to intrinsic text + chrome');
});

test('M725: out-of-flow inline span is still left to the kernel', () => {
  const html = '<body><p class="line">按 <span class="k kabs">Ent</span> 确认</p></body>';
  const { doc, res } = layoutHtml(html);
  const span = findByClass(doc.documentElement, 'kabs')[0];
  const spanBox = res.nodes.get(span);
  const textBox = res.nodes.get(findByText(span, 'Ent')[0]);
  assert.ok(spanBox && textBox, 'boxes exist');
  assertClose(spanBox.x, 3, 0.5, 'absolute inline box keeps its top/left offset');
  assertClose(spanBox.w, textBox.w + CHROME, 0.5, 'absolute inline box still spans text + chrome');
});
