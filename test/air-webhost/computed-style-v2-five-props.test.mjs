// M262: computed-style v2 gap closure for cursor, writing-mode, word-spacing
// and outline-offset (plus direction verification).
//
// The 128-word StyleRecord v2 row has no slots for these five properties; the
// kernel's resolved SCX1 computed-extras row (`getComputedExtraStyle`) is the
// real carrier. These tests run the real Rust style kernel through the kernel
// test harness (no mock rows) and assert CSS computed values, plus the
// fail-closed initial defaults when the resolver exposes no extras surface.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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

function makeServices(cssTexts, bodyHtml) {
  const texts = Array.isArray(cssTexts) ? cssTexts : [cssTexts];
  const doc = buildDocumentFromHtml(
    `<html><head><style>${texts.join('\n')}</style></head><body>${bodyHtml}</body></html>`,
  );
  const compiled = compileCssTextsToRules(texts);
  const harness = createKernelTestHarness(compiled.rules);
  const resolver = {
    resolveNode: (node, opts) => {
      let top = node;
      while (top && top.parentNode) top = top.parentNode;
      harness.resolveTree(top, { viewport: opts && opts.viewport ? opts.viewport : VIEWPORT, allowNodeErrors: true });
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      let top = node;
      while (top && top.parentNode) top = top.parentNode;
      harness.resolveTree(top, { viewport: opts && opts.viewport ? opts.viewport : VIEWPORT, allowNodeErrors: true });
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getComputedExtraStyle: (node, pseudo) => harness.getComputedExtraStyle(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, opts),
    invalidate: () => 0,
    dispose: () => harness.dispose(),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
  });
  return { doc, service, harness };
}

test('M262 non-initial cursor/word-spacing/outline-offset/writing-mode/direction resolve from the SCX1 extras row', () => {
  const css = `
    html, body { margin: 0; }
    .styled {
      cursor: pointer;
      direction: rtl;
      writing-mode: vertical-rl;
      word-spacing: 5px;
      outline-offset: 3px;
    }
  `;
  const { doc, service, harness } = makeServices(css, '<div id="x" class="styled"></div>');
  try {
    const node = doc.getElementById('x');
    const snap = service.getComputedStyle(node);
    assert.equal(snap.cursor, 'pointer');
    assert.equal(snap.getPropertyValue('cursor'), 'pointer');
    assert.equal(snap.wordSpacing, '5px');
    assert.equal(snap.getPropertyValue('word-spacing'), '5px');
    assert.equal(snap.outlineOffset, '3px');
    assert.equal(snap.getPropertyValue('outline-offset'), '3px');
    assert.equal(snap.writingMode, 'vertical-rl');
    assert.equal(snap.getPropertyValue('writing-mode'), 'vertical-rl');
    assert.equal(snap.direction, 'rtl');
    assert.equal(snap.getPropertyValue('direction'), 'rtl');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M262 unset elements keep the CSS initial values for the five properties', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(1, 2, 3); }
  `;
  const { doc, service, harness } = makeServices(css, '<div id="p" class="plain"></div>');
  try {
    const snap = service.getComputedStyle(doc.getElementById('p'));
    assert.equal(snap.cursor, 'auto');
    assert.equal(snap.wordSpacing, 'normal');
    assert.equal(snap.outlineOffset, '0px');
    assert.equal(snap.writingMode, 'horizontal-tb');
    assert.equal(snap.direction, 'ltr');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M262 cursor URL list, word-spacing em/percent, negative outline-offset, and inherited values', () => {
  const css = `
    html, body { margin: 0; }
    .host {
      cursor: pointer;
      direction: rtl;
      writing-mode: vertical-rl;
      word-spacing: 5px;
      outline-offset: 3px;
    }
    .child { cursor: url(cur.png), zoom-in; word-spacing: 0.25em; }
    .pct { word-spacing: 12.5%; }
    .neg { outline-offset: -2px; }
  `;
  const { doc, service, harness } = makeServices(
    css,
    '<div id="h" class="host"><span id="c" class="child"></span></div>'
    + '<div id="pct" class="pct"></div><div id="neg" class="neg"></div>',
  );
  try {
    const host = doc.getElementById('h');
    const child = doc.getElementById('c');
    const childSnap = service.getComputedStyle(child);
    assert.equal(childSnap.cursor, 'url(cur.png), zoom-in');
    assert.equal(childSnap.wordSpacing, '4px', '0.25em at 16px = 4px');
    assert.equal(childSnap.direction, 'rtl', 'direction inherits');
    assert.equal(childSnap.writingMode, 'vertical-rl', 'writing-mode inherits');
    assert.equal(childSnap.outlineOffset, '0px', 'outline-offset is not inherited');
    assert.equal(service.getComputedStyle(host).outlineOffset, '3px');
    assert.equal(service.getComputedStyle(host).wordSpacing, '5px');

    const pctSnap = service.getComputedStyle(doc.getElementById('pct'));
    assert.equal(pctSnap.wordSpacing, '12.5%');

    const negSnap = service.getComputedStyle(doc.getElementById('neg'));
    assert.equal(negSnap.outlineOffset, '-2px');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M262 a resolver without the extras surface keeps initial values (fail closed, no hardcoded non-initial)', () => {
  const css = 'html, body { margin: 0; } .x { color: rgb(1, 2, 3); }';
  const { doc, service, harness } = makeServices(css, '<div id="x" class="x"></div>');
  try {
    const node = doc.getElementById('x');
    service.getComputedStyle(node);
    let top = node;
    while (top && top.parentNode) top = top.parentNode;
    harness.resolveTree(top, { viewport: VIEWPORT, allowNodeErrors: true });
    const row = harness.getStyleRecordV2(node);
    assert.ok(row instanceof Uint32Array, 'real v2 row available');
    const bareResolver = {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => ({}),
    };
    const bareService = createComputedStyleService({
      doc,
      getViewport: () => VIEWPORT,
      resolver: bareResolver,
    });
    const snap = bareService.getComputedStyle(node);
    assert.equal(snap.cursor, 'auto');
    assert.equal(snap.wordSpacing, 'normal');
    assert.equal(snap.outlineOffset, '0px');
    assert.equal(snap.writingMode, 'horizontal-tb');
    assert.equal(snap.direction, 'ltr');
    bareService.dispose();
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M262 kernelFacade fallback path reads the extras row when the bridge does not forward getComputedExtraStyle', () => {
  const css = 'html, body { margin: 0; } .x { cursor: pointer; word-spacing: 5px; outline-offset: 3px; writing-mode: vertical-rl; }';
  const { doc, service, harness } = makeServices(css, '<div id="x" class="x"></div>');
  try {
    const node = doc.getElementById('x');
    service.getComputedStyle(node);
    let top = node;
    while (top && top.parentNode) top = top.parentNode;
    harness.resolveTree(top, { viewport: VIEWPORT, allowNodeErrors: true });
    const row = harness.getStyleRecordV2(node);
    assert.ok(row instanceof Uint32Array, 'real v2 row available');
    const facadeOnlyResolver = {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => ({}),
      kernelFacade: {
        getComputedExtraStyle: (n, pseudo) => harness.getComputedExtraStyle(n, pseudo),
      },
    };
    const facadeService = createComputedStyleService({
      doc,
      getViewport: () => VIEWPORT,
      resolver: facadeOnlyResolver,
    });
    const snap = facadeService.getComputedStyle(node);
    assert.equal(snap.cursor, 'pointer');
    assert.equal(snap.wordSpacing, '5px');
    assert.equal(snap.outlineOffset, '3px');
    assert.equal(snap.writingMode, 'vertical-rl');
    assert.equal(snap.direction, 'ltr');
    facadeService.dispose();
  } finally {
    service.dispose();
    harness.dispose();
  }
});
