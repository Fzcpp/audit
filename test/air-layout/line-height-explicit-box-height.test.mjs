/**
 * LHBOXFIX: explicit line-height owns the block / inline-block content box height.
 *
 * CSS 2.1 §10.8.1 half-leading: a single-line text block (h1.logo: font-size 60px,
 * line-height 1.05 → 63px) and an inline-block (span.logo-tag: font-size 16px,
 * inherited unitless line-height 1.05 → 16.8px, padding 5px 10px) must size to the
 * explicit line box, not the natural font box (1.2em = 72 / 19.2). V2 text rows
 * carry their measured normal line height (naturalLineHeight) as lineAscent /
 * lineBoxHeight; the kernel suppresses that natural-only entry metric when the
 * containing box declares an explicit line-height, so the container strut wins.
 *
 * Self-contained: in-memory HTML/CSS fixture + committed unified core wasm only.
 */
import './wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { buildLayoutCallContext, createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import { createInlineCoreAdapter, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { createValueCoreAdapter, setValueCoreAdapterProvider } from '../../src/air-style/value-core-adapter.mjs';

const VIEWPORT = { width: 1000, height: 900 };

function bootProviders() {
  const coreInstance = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
    {},
  );
  const tokens = [
    setInlineCoreAdapterProvider(createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory })),
    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory })),
  ];
  return () => {
    for (const token of tokens) {
      if (token && typeof token.dispose === 'function') token.dispose();
    }
  };
}

function layoutFixture(html, css, measureTextRun) {
  const disposeProviders = bootProviders();
  const doc = buildDocumentFromHtml(html);
  const rules = [{ selector: 'body', declarations: { margin: '0' }, media: null, order: 0 }, ...css];
  const harness = createKernelTestHarness(rules);
  const engine = createRustLayout();
  try {
    harness.resolveTree(doc.documentElement, { viewport: VIEWPORT });
    const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
    const hooks = createResolverLayoutHooks(view, { viewport: VIEWPORT });
    const ctx = buildLayoutCallContext({ viewport: VIEWPORT }, hooks, {}, VIEWPORT);
    ctx.measureTextRun = measureTextRun;
    const result = engine.layoutTree(doc.documentElement, ctx);
    return { result, doc };
  } finally {
    engine.dispose();
    harness.dispose();
    disposeProviders();
  }
}

function byClass(doc, className) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1 && String(node.getAttribute?.('class') || '').split(/\s+/).includes(className)) out.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(doc.documentElement);
  return out;
}

// Stub measurer: width 0.55em/char, natural height 1.2 * font-size (matches the
// real-site probe's stub measureTextRun).
function stubMeasure(input) {
  const fs = Number(input?.fontSize || input?.style?.fontSize) || 16;
  return { width: Array.from(String(input?.text || '')).length * fs * 0.55, height: fs * 1.2 };
}

test('explicit line-height: h1 block boxes to line-height (63px), not 1.2em natural font box (72px)', () => {
  const html = '<!doctype html><html><head></head><body>'
    + '<div class="wrap"><h1 class="logo">羊了个羊<span class="logo-tag">3D</span></h1></div>'
    + '</body></html>';
  const css = [
    { selector: '.wrap', declarations: { width: '710px' }, media: null, order: 1 },
    { selector: '.logo', declarations: { 'font-size': '60px', 'line-height': '1.05', margin: '0 0 6px' }, media: null, order: 2 },
    {
      selector: '.logo-tag',
      declarations: {
        display: 'inline-block', 'margin-left': '10px', padding: '5px 10px', 'vertical-align': 'middle',
        'font-size': '16px',
      },
      media: null,
      order: 3,
    },
  ];
  const { result, doc } = layoutFixture(html, css, stubMeasure);
  const logo = byClass(doc, 'logo')[0];
  const tag = byClass(doc, 'logo-tag')[0];
  const logoBox = result.nodes.get(logo);
  const tagBox = result.nodes.get(tag);
  assert.ok(logoBox && tagBox, 'logo and logo-tag boxes must be emitted');
  assert.ok(Math.abs(logoBox.h - 63) <= 0.01, `h1.logo height must be 60 * 1.05 = 63px, got ${logoBox.h}`);
  // .logo-tag: line-height 1.05 * 16 = 16.8px + padding 5px*2 + border 0 = 26.8px.
  assert.ok(Math.abs(tagBox.h - 26.8) <= 0.01, `.logo-tag inline-block height must be 16.8 + 10 = 26.8px, got ${tagBox.h}`);
});

test('explicit px line-height on inline-block boxes to the px line box, not 1.2em natural height', () => {
  const html = '<!doctype html><html><head></head><body>'
    + '<div class="wrap"><span class="tag">AB</span></div>'
    + '</body></html>';
  const css = [
    { selector: '.wrap', declarations: { width: '400px', 'line-height': 'normal' }, media: null, order: 1 },
    {
      selector: '.tag',
      declarations: {
        display: 'inline-block', 'font-size': '20px', 'line-height': '22px', padding: '3px 4px', border: '0',
      },
      media: null,
      order: 2,
    },
  ];
  const { result, doc } = layoutFixture(html, css, stubMeasure);
  const tag = byClass(doc, 'tag')[0];
  const box = result.nodes.get(tag);
  assert.ok(box, 'tag box must be emitted');
  assert.ok(Math.abs(box.h - 28) <= 0.01, `inline-block height must be 22 + 6 = 28px, got ${box.h}`);
});

test('line-height: normal keeps the natural font box (no regression for normal)', () => {
  const html = '<!doctype html><html><head></head><body>'
    + '<div class="wrap"><p class="norm">Hello</p></div>'
    + '</body></html>';
  const css = [
    { selector: '.wrap', declarations: { width: '400px' }, media: null, order: 1 },
    { selector: '.norm', declarations: { 'font-size': '20px', 'line-height': 'normal', margin: '0' }, media: null, order: 2 },
  ];
  const { result, doc } = layoutFixture(html, css, stubMeasure);
  const norm = byClass(doc, 'norm')[0];
  const box = result.nodes.get(norm);
  assert.ok(box, 'norm box must be emitted');
  // Stub natural height = 1.2 * 20 = 24px for line-height: normal.
  assert.ok(Math.abs(box.h - 24) <= 0.01, `line-height: normal height must stay natural 24px, got ${box.h}`);
});
