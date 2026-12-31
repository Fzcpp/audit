import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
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
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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
    get styleKernelMode() { return 'kernel'; },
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

function hostWith(css, body) {
  const doc = buildDocumentFromHtml(
    `<html><head><style>${css}</style></head><body>${body}</body></html>`,
  );
  const resolver = kernelResolver([css]);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver });
  return { doc, host, win: host.window, resolver };
}

// Review r1 F1: an inline declaration must not resurrect a losing value
// over a resolver winner that computed to guaranteed-invalid.
test('M976 r2 F1: !important guaranteed-invalid winner beats normal inline style', () => {
  const { doc, host, win } = hostWith(
    ':root{--x:red} .imp{--x:var(--nope) !important} .init{--x:initial !important}',
    '<div id="a" class="imp" style="--x: blue"></div>'
    + '<div id="b" class="init" style="--x: blue"></div>'
    + '<div id="c" style="--x: blue"></div>',
  );
  const cs = (id) => win.getComputedStyle(doc.getElementById(id));

  assert.equal(cs('a').getPropertyValue('--x'), '', 'unresolvable !important winner stays guaranteed-invalid');
  assert.equal(cs('b').getPropertyValue('--x'), '', 'initial !important winner stays guaranteed-invalid');
  assert.equal('--x' in cs('a'), false);

  // Guards: inline-only names and inline winners still surface.
  assert.equal(cs('c').getPropertyValue('--x'), 'blue', 'plain inline style still wins over :root');
  host.dispose();
});

// Review r1 F2: inherit/unset must survive beyond a direct child, and
// pseudo-elements inherit from the originating element.
test('M976 r2 F2: inherit/unset chains resolve through multiple ancestors', () => {
  const { doc, host, win } = hostWith(
    ':root{--x:red;--a:red;--b:var(--a)} .mid{--x:inherit} .leaf{--x:inherit} .midB{--b:inherit} .midU{--x:unset}',
    '<div id="m" class="mid"><div id="l" class="leaf"></div></div>'
    + '<div id="mb" class="mb mid midB"><div id="plainB"></div></div>'
    + '<div id="mu" class="midU"><div id="plainU"></div></div>',
  );
  const cs = (id) => win.getComputedStyle(doc.getElementById(id));

  assert.equal(cs('m').getPropertyValue('--x'), 'red', 'direct-child inherit');
  assert.equal(cs('l').getPropertyValue('--x'), 'red', 'two-level inherit chain');
  assert.equal(cs('mb').getPropertyValue('--b'), 'red', 'parent inherit of a var()-backed property');
  assert.equal(cs('plainB').getPropertyValue('--b'), 'red', 'plain leaf under an inherit parent');
  assert.equal(cs('mu').getPropertyValue('--x'), 'red', 'direct-child unset (custom props inherit by default)');
  assert.equal(cs('plainU').getPropertyValue('--x'), 'red', 'plain leaf under an unset parent');
  host.dispose();
});

test('M976 r2 F2: pseudo-element inherit resolves from the originating element', () => {
  const { doc, host, win } = hostWith(
    ':root{--x:red} .a::before{--x:inherit} .mid{--x:inherit} .b::after{--x:inherit}',
    '<div id="a" class="a"></div><div id="m" class="mid"><div id="b" class="b"></div></div>',
  );

  const before = win.getComputedStyle(doc.getElementById('a'), '::before');
  assert.equal(before.getPropertyValue('--x'), 'red', '::before inherit takes the originating element value');
  assert.equal(win.getComputedStyle(doc.getElementById('a')).getPropertyValue('--x'), 'red');

  const after = win.getComputedStyle(doc.getElementById('b'), '::after');
  assert.equal(after.getPropertyValue('--x'), 'red', 'inherit through an inherit-resolved originating element');
  host.dispose();
});
