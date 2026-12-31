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
import { StyleResolver } from '../../src/air-style/resolver.mjs';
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

function hostWith(css, body) {
  const doc = buildDocumentFromHtml(
    `<html><head><style>${css}</style></head><body>${body}</body></html>`,
  );
  const compiled = compileCssTextsToRules([css]);
  const resolver = new StyleResolver();
  resolver.setRules(compiled.rules);
  resolver.setKeyframes(compiled.keyframes || []);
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
