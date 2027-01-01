import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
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
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const inlineCoreAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
let priorInlineProvider = null;
let priorValueProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  priorValueProvider = getValueCoreAdapterProvider();
  setInlineCoreAdapterProvider(inlineCoreAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function docWith(html) {
  return buildDocumentFromHtml(html);
}

function kernelResolver(cssTexts) {
  const compiled = compileCssTextsToRules(Array.isArray(cssTexts) ? cssTexts : [cssTexts]);
  const harness = createKernelTestHarness(compiled.rules);
  const fallbackViewport = { width: 800, height: 600 };
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : fallbackViewport,
    allowNodeErrors: true,
  });
  const rootOf = (node) => {
    let cur = node;
    let top = node;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      top = cur;
      if (!cur.parentNode) break;
      cur = cur.parentNode;
    }
    return top;
  };
  const view = {
    get kernelFacade() { return harness.kernel; },
    resolveTree: (root, opts) => harness.resolveTree(root, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => harness.getPseudoRules(...args),
    getRawCustom: (node, pseudo, opts) => harness.getRawCustom(node, pseudo, opts),
    invalidate: () => 0,
    invalidateAll: () => harness.invalidateAll(),
    dispose: () => harness.dispose(),
  };
  class KernelCustomCache extends Map {
    get(node) {
      const rawCustom = harness.getRawCustom(node);
      return rawCustom instanceof Map ? { rawCustom } : undefined;
    }
  }
  class KernelPseudoCustomCache extends Map {
    get(node) {
      const byPseudo = new Map();
      for (const pseudo of harness.pseudoElementNames) {
        const rawCustom = harness.getRawCustom(node, pseudo);
        if (rawCustom instanceof Map) byPseudo.set(pseudo, { rawCustom });
      }
      return byPseudo;
    }
  }
  Object.defineProperty(view, '_cache', { value: new KernelCustomCache(), enumerable: false });
  Object.defineProperty(view, '_pseudoCache', { value: new KernelPseudoCustomCache(), enumerable: false });
  return view;
}

function makeResolver(cssTexts) {
  return kernelResolver(cssTexts);
}

// M991 single-resolver semantics: games load CSS via
// `<link rel="stylesheet">` / `<style>` texts; the one borrowed
// StyleResolver owns that cascade and window.getComputedStyle resolves the
// queried element directly on the shared document through it. These tests
// exercise the same cascade / media / custom-property cases through the
// borrowed resolver (no second owned cascade exists).

test('M991: stylesheet text for a <link> compiled into the borrowed resolver drives display/fontSize/transform/custom props', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const resolver = makeResolver([
    ':root { --tone: #0af; --pad: 12px; }'
    + '.card { display: flex; font-size: 22px; transform: translateX(10px) scale(2); padding-left: var(--pad); color: var(--tone); }',
  ]);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver });
  const win = host.window;
  const el = doc.getElementById('x');
  const s = win.getComputedStyle(el);
  assert.equal(s.display, 'flex');
  assert.equal(s.fontSize, '22px');
  assert.equal(s.transform, 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(s.getPropertyValue('--tone'), '#0af');
  assert.equal(s.paddingLeft, '12px');
  assert.equal(s.color, 'rgb(0, 170, 255)');
  const row = resolver.getStyleRecordV2(el);
  assert.ok(row instanceof Uint32Array && row.length === 128, 'kernel resolver returns the 128-word v2 row for the live node');
  host.dispose();
});

test('M991: stylesheet text carried by the <link> element sheet resolves through the borrowed resolver', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const link = doc.querySelectorAll('link')[0];
  assert.ok(link, 'link element present');
  link.sheet = { cssText: '.card { display: grid; font-size: 18px; }' };
  const resolver = makeResolver([link.sheet.cssText]);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver });
  const s = host.window.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.display, 'grid');
  assert.equal(s.fontSize, '18px');
  host.dispose();
});

test('M991: <style>, <link> and inline style cascade in document order with inline winning', () => {
  const doc = docWith(
    '<html><head>'
    + '<link rel="stylesheet" href="./base.css">'
    + '<style>.card { display: block; font-size: 20px; }</style>'
    + '</head><body><div class="card" id="x" style="display: inline-flex"></div></body></html>',
  );
  const resolver = makeResolver([
    '.card { display: flex; font-size: 14px; transform: translateY(4px); }',
    '.card { display: block; font-size: 20px; }',
  ]);
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: 800, height: 600 }),
    resolver,
  });
  const s = service.getComputedStyle(doc.getElementById('x'));
  // Inline wins over both sheets for display.
  assert.equal(s.display, 'inline-flex');
  // Later <style> beats the earlier <link> for font-size (document order).
  assert.equal(s.fontSize, '20px');
  // Only the link sheet declares transform.
  assert.equal(s.transform, 'matrix(1, 0, 0, 1, 0, 4)');
  service.dispose();
});

test('M991: @media rules from a linked sheet re-evaluate against the live viewport', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const resolver = makeResolver([
    '.card { display: flex; font-size: 16px; }'
      + '@media (max-width: 500px) { .card { display: none; font-size: 11px; } }',
  ]);
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    styleResolver: resolver,
  });
  const win = host.window;
  const wide = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(wide.display, 'flex');
  assert.equal(wide.fontSize, '16px');

  host.resize({ width: 400, height: 600, dpr: 1 });
  const narrow = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(narrow.display, 'none');
  assert.equal(narrow.fontSize, '11px');

  host.resize({ width: 800, height: 600, dpr: 1 });
  const back = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(back.display, 'flex');
  assert.equal(back.fontSize, '16px');
  host.dispose();
});

test('M991: a <link media> attribute gates the whole linked sheet by viewport', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./small.css" media="(max-width: 500px)"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const resolver = makeResolver([
    '@media (max-width: 500px) { .card { display: none; } }',
  ]);
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 1 },
    styleResolver: resolver,
  });
  const win = host.window;
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'block');
  host.resize({ width: 400, height: 600, dpr: 1 });
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'none');
  host.dispose();
});

test('M991: lazily supplied assembly resolver is adopted when it lands and drives resolution', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="x"></div></body></html>',
  );
  const emptyResolver = makeResolver([]);
  const fetchedResolver = makeResolver(['.card { display: flex; }']);
  let supplied = emptyResolver;
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
  });
  const win = host.window;
  // Owner resolver has no fetched sheet yet: UA defaults only.
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'block');

  supplied = fetchedResolver;
  assert.equal(win.getComputedStyle(doc.getElementById('x')).display, 'flex');
  host.dispose();
});

test('M991: lazily supplied resolver resolves the same live node (no tree mapping) and stamps its styleRecord', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./game.css"></head>'
    + '<body><div class="card" id="live"></div></body></html>',
  );
  const resolver = makeResolver([
    '.card { display: grid; font-size: 24px; transform: translateX(6px); --tone: blue; }',
  ]);
  const liveEl = doc.getElementById('live');

  let supplied = makeResolver([]);
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
  });
  const win = host.window;
  // No rules yet: UA defaults only.
  assert.equal(win.getComputedStyle(liveEl).display, 'block');
  assert.equal(win.getComputedStyle(liveEl).fontSize, '16px');

  supplied = resolver;
  const s = win.getComputedStyle(liveEl);
  assert.equal(s.display, 'grid');
  assert.equal(s.fontSize, '24px');
  assert.equal(s.transform, 'matrix(1, 0, 0, 1, 6, 0)');
  assert.equal(s.getPropertyValue('--tone'), 'blue');
  const liveRow = resolver.getStyleRecordV2(liveEl);
  assert.ok(liveRow instanceof Uint32Array && liveRow.length === 128, 'kernel v2 row resolves on the live node itself');
  host.dispose();
});

test('M991: a disabled or non-stylesheet link contributes nothing', () => {
  const doc = docWith(
    '<html><head>'
    + '<link rel="stylesheet" href="./off.css" disabled>'
    + '<link rel="preload" href="./other.css">'
    + '</head><body><div class="card" id="x"></div></body></html>',
  );
  // The disabled link's sheet is skipped; only the unmatched preload record
  // reaches the borrowed resolver.
  const resolver = makeResolver(['.card { display: grid; }']);
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: 800, height: 600 }),
    resolver,
  });
  const s = service.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.display, 'grid', 'preload record drives the cascade; disabled link sheet is skipped');
  service.dispose();
});
