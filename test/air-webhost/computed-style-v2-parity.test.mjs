// M463 S6-1: computed-style kernel-mode parity.
// Under the default kernel style mode the resolver view returns 128-word
// StyleRecord v2 rows (layout words 0..85, paint/font words 86..107,
// side-table refs 108..119). `getComputedStyle` must produce the same snapshot
// as the JS StyleResolver oracle for the v2-owned fields; the JS resolver's
// effective-map path stays the oracle for explicit 'js' mode.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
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
import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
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

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url));
let cachedWasmBytes = null;
function kernelWasmBytes() {
  if (cachedWasmBytes === null) cachedWasmBytes = new Uint8Array(readFileSync(WASM_PATH));
  return cachedWasmBytes;
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: rule.declarations.map((decl) => ({
          prop: decl.prop,
          value: String(decl.value),
          important: decl.important === true,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function makeServices(cssTexts, bodyHtml) {
  const texts = Array.isArray(cssTexts) ? cssTexts : [cssTexts];
  const doc = buildDocumentFromHtml(
    `<html><head><style>${texts.join('\n')}</style></head><body>${bodyHtml}</body></html>`,
  );
  const compiled = compileCssTextsToRules(texts);
  const jsResolver = new StyleResolver();
  jsResolver.setRules(compiled.rules);
  jsResolver.setKeyframes(compiled.keyframes || []);
  const jsService = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: jsResolver,
  });

  const facade = createStyleKernelResolver({
    wasmBytes: kernelWasmBytes(),
    precompiledRules: apr1FromRules(compiled.rules),
  });
  const kernelResolver = createStyleKernelResolverView(facade);
  const kernelService = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: kernelResolver,
  });
  return { doc, jsService, kernelService, facade };
}

const LAYOUT_PROPS = [
  'display',
  'position',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'left',
  'top',
  'right',
  'bottom',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'background-color',
  'color',
  'opacity',
  'z-index',
  'overflow-x',
  'overflow-y',
  'flex-direction',
  'flex-wrap',
  'align-items',
  'justify-content',
  'flex-grow',
  'flex-shrink',
  'column-gap',
  'row-gap',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-transform',
  'white-space',
  'visibility',
  'pointer-events',
  'box-sizing',
];

test('M463 kernel-mode getComputedStyle matches the JS resolver for layout/paint fields', () => {
  const css = `
    html, body { margin: 0; }
    .card {
      display: flex; position: relative;
      width: 50%; height: 40px; min-width: 10px; max-width: 100%; min-height: 5px; max-height: 90%;
      left: 4px; top: 6px; right: 2px; bottom: 8px;
      margin: 10px 20px 30px 40px; padding: 1px 2px 3px 4px;
      border: 2px solid rgb(10, 20, 30); border-radius: 4px 5px 6px 7px;
      background-color: rgb(200, 100, 50); color: rgb(1, 2, 3);
      opacity: 0.5; z-index: 7; overflow: hidden;
      flex-direction: column; flex-wrap: wrap; align-items: center; justify-content: space-between;
      flex-grow: 2; flex-shrink: 3; gap: 8px 12px;
      font-size: 20px; font-weight: 600; line-height: 1.5; letter-spacing: 2px;
      text-align: center; text-transform: uppercase; white-space: nowrap;
      visibility: visible; pointer-events: none; box-sizing: border-box;
    }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="c" class="card"></div>');
  const node = doc.getElementById('c');
  const jsSnap = jsService.getComputedStyle(node);
  const kernelSnap = kernelService.getComputedStyle(node);
  const mismatches = [];
  for (const prop of LAYOUT_PROPS) {
    const expected = jsSnap.getPropertyValue(prop);
    const actual = kernelSnap.getPropertyValue(prop);
    if (actual !== expected) mismatches.push(`${prop}: js=${JSON.stringify(expected)} kernel=${JSON.stringify(actual)}`);
  }
  assert.deepEqual(mismatches, []);
});

test('M463 kernel-mode getComputedStyle handles auto/none keyword lengths and defaults', () => {
  const css = `
    html, body { margin: 0; }
    .a { display: block; }
    .b { width: auto; height: auto; max-width: none; left: auto; margin-left: auto; padding: 0px; }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="a" class="a"></div><div id="b" class="b"></div>');
  for (const id of ['a', 'b']) {
    const node = doc.getElementById(id);
    const jsSnap = jsService.getComputedStyle(node);
    const kernelSnap = kernelService.getComputedStyle(node);
    const mismatches = [];
    for (const prop of ['display', 'width', 'height', 'max-width', 'left', 'margin-left', 'padding-top', 'border-top-width', 'font-size', 'line-height', 'opacity', 'background-color', 'color']) {
      const expected = jsSnap.getPropertyValue(prop);
      const actual = kernelSnap.getPropertyValue(prop);
      if (actual !== expected) mismatches.push(`${id}.${prop}: js=${JSON.stringify(expected)} kernel=${JSON.stringify(actual)}`);
    }
    assert.deepEqual(mismatches, []);
  }
});

test('M463 kernel-mode getComputedStyle exposes v2 side channels (transform, shadow, filter, clip-path, animation)', () => {
  const css = `
    html, body { margin: 0; }
    .fx {
      transform: translateX(10px) scale(2);
      box-shadow: 0 0 18px 4px rgba(255, 0, 0, 0.5);
      filter: blur(4px) brightness(1.2);
      clip-path: inset(1px 2px 3px 4px);
      animation: spin 2s linear infinite;
      transition: opacity 0.3s ease;
    }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="x" class="fx"></div>');
  const node = doc.getElementById('x');
  const jsSnap = jsService.getComputedStyle(node);
  const kernelSnap = kernelService.getComputedStyle(node);
  const props = ['transform', 'box-shadow', 'filter', 'clip-path', 'animation', 'animation-name', 'animation-duration', 'transition-property', 'transition-duration', 'transition-timing-function'];
  const mismatches = [];
  for (const prop of props) {
    const expected = jsSnap.getPropertyValue(prop);
    const actual = kernelSnap.getPropertyValue(prop);
    if (actual !== expected) mismatches.push(`${prop}: js=${JSON.stringify(expected)} kernel=${JSON.stringify(actual)}`);
  }
  assert.deepEqual(mismatches, []);
  // The kernel only carries structured animation records, so its transition
  // shorthand is the canonical serialization (default `ease` omitted) while
  // the JS oracle echoes the authored text. Longhands stay identical above.
  assert.equal(kernelSnap.getPropertyValue('transition'), 'opacity 0.3s');
});

test('M463 kernel-mode getComputedStyle keeps z-index auto for default/auto declarations', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(1, 2, 3); }
    .auto { z-index: auto; }
    .zero { z-index: 0; }
    .seven { z-index: 7; }
  `;
  const { doc, jsService, kernelService } = makeServices(
    css,
    '<div id="p" class="plain"></div><div id="a" class="auto"></div><div id="z" class="zero"></div><div id="s" class="seven"></div>',
  );
  for (const id of ['p', 'a']) {
    const node = doc.getElementById(id);
    assert.equal(jsService.getComputedStyle(node).getPropertyValue('z-index'), 'auto', `js ${id}`);
    assert.equal(kernelService.getComputedStyle(node).getPropertyValue('z-index'), 'auto', `kernel ${id}`);
  }
  assert.equal(kernelService.getComputedStyle(doc.getElementById('s')).getPropertyValue('z-index'), '7');
});

test('M463 kernel-mode getComputedStyle inherits origin font-size/color on a pseudo without a matching rule', () => {
  const css = `
    html, body { margin: 0; }
    .host { font-size: 22px; color: rgb(1, 2, 3); }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="h" class="host"></div>');
  const node = doc.getElementById('h');
  const jsSnap = jsService.getComputedStyle(node, '::before');
  const kernelSnap = kernelService.getComputedStyle(node, '::before');
  assert.equal(kernelSnap.getPropertyValue('font-size'), jsSnap.getPropertyValue('font-size'));
  assert.equal(kernelSnap.getPropertyValue('color'), jsSnap.getPropertyValue('color'));
  assert.equal(kernelSnap.getPropertyValue('font-size'), '22px');
  assert.equal(kernelSnap.getPropertyValue('color'), 'rgb(1, 2, 3)');
});

test('M463 kernel-mode getComputedStyle lifts vertical-align/font-family and full inherited set on a pseudo without a rule', () => {
  const css = `
    html, body { margin: 0; }
    .host {
      font-size: 22px; color: rgb(1, 2, 3); font-weight: 700; line-height: 1.5;
      letter-spacing: 2px; text-align: center; text-transform: uppercase;
      white-space: nowrap; visibility: hidden; pointer-events: none;
      font-family: Arial; vertical-align: middle;
    }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="h" class="host"></div>');
  const node = doc.getElementById('h');
  const jsHost = jsService.getComputedStyle(node);
  const kernelHost = kernelService.getComputedStyle(node);
  for (const prop of ['font-family', 'vertical-align']) {
    assert.equal(kernelHost.getPropertyValue(prop), jsHost.getPropertyValue(prop), `host ${prop}`);
  }
  assert.equal(kernelHost.getPropertyValue('font-family'), 'Arial');
  assert.equal(kernelHost.getPropertyValue('vertical-align'), 'middle');

  const jsPseudo = jsService.getComputedStyle(node, '::before');
  const kernelPseudo = kernelService.getComputedStyle(node, '::before');
  const inherited = ['font-size', 'color', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'white-space', 'visibility', 'pointer-events', 'font-family'];
  const mismatches = [];
  for (const prop of inherited) {
    const expected = jsPseudo.getPropertyValue(prop);
    const actual = kernelPseudo.getPropertyValue(prop);
    if (actual !== expected) mismatches.push(`${prop}: js=${JSON.stringify(expected)} kernel=${JSON.stringify(actual)}`);
  }
  assert.deepEqual(mismatches, []);
});

test('M463 r3: unset gap stays normal, pseudo does not inherit vertical-align, pseudo rule beats origin inline', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(1, 2, 3); }
    .host { vertical-align: middle; font-family: Arial; }
    .p::before { content: "x"; color: rgb(255, 0, 0); margin-top: 3px; padding-top: 4px; }
  `;
  const { doc, jsService, kernelService } = makeServices(
    css,
    '<div id="plain" class="plain"></div><div id="h" class="host"></div><div id="p" class="p" style="color: rgb(0, 0, 255); margin-top: 9px; padding-top: 8px"></div>',
  );
  const plain = doc.getElementById('plain');
  assert.equal(jsService.getComputedStyle(plain).getPropertyValue('gap'), 'normal');
  assert.equal(kernelService.getComputedStyle(plain).getPropertyValue('gap'), 'normal');
  assert.equal(kernelService.getComputedStyle(plain).getPropertyValue('column-gap'), 'normal');

  const host = doc.getElementById('h');
  assert.equal(jsService.getComputedStyle(host, '::before').getPropertyValue('vertical-align'), 'baseline');
  assert.equal(kernelService.getComputedStyle(host, '::before').getPropertyValue('vertical-align'), 'baseline');

  const p = doc.getElementById('p');
  const jsPseudo = jsService.getComputedStyle(p, '::before');
  const kernelPseudo = kernelService.getComputedStyle(p, '::before');
  for (const prop of ['color', 'margin-top', 'padding-top']) {
    assert.equal(kernelPseudo.getPropertyValue(prop), jsPseudo.getPropertyValue(prop), `pseudo ${prop}`);
  }
  assert.equal(kernelPseudo.getPropertyValue('color'), 'rgb(255, 0, 0)');
  assert.equal(kernelPseudo.getPropertyValue('margin-top'), '3px');
  assert.equal(kernelPseudo.getPropertyValue('padding-top'), '4px');
});

test('M463 r4: pseudo without a rule inherits text-shadow, font-style and font-variant-numeric', () => {
  const css = `
    html, body { margin: 0; }
    .host {
      font-style: italic;
      font-variant-numeric: tabular-nums;
      text-shadow: 1px 2px 3px rgb(255, 0, 0);
    }
  `;
  const { doc, jsService, kernelService } = makeServices(css, '<div id="h" class="host"></div>');
  const node = doc.getElementById('h');
  const jsPseudo = jsService.getComputedStyle(node, '::before');
  const kernelPseudo = kernelService.getComputedStyle(node, '::before');
  for (const prop of ['font-style', 'font-variant-numeric', 'text-shadow']) {
    assert.equal(kernelPseudo.getPropertyValue(prop), jsPseudo.getPropertyValue(prop), `pseudo ${prop}`);
  }
  assert.equal(kernelPseudo.getPropertyValue('font-style'), 'italic');
  assert.equal(kernelPseudo.getPropertyValue('font-variant-numeric'), 'tabular-nums');
  assert.equal(kernelPseudo.getPropertyValue('text-shadow'), '1px 2px 3px rgb(255, 0, 0)');
});

test('M463 r4: a row rejected by strict v2 decode fails closed (no word-derived color/font-size)', () => {
  const { doc } = makeServices('html, body { margin: 0; }', '<div id="x"></div>');
  const node = doc.getElementById('x');
  const badRow = new Uint32Array(128);
  badRow[0] = 99; // unsupported schema rev
  badRow[93] = 0x3f800000; // COLOR_R = 1.0
  badRow[96] = 0x3f800000; // COLOR_A = 1.0
  badRow[75] = 1; // FONT_SIZE_KIND scalar
  badRow[76] = 0x42200000; // FONT_SIZE = 40
  const fakeResolver = {
    resolveNode: () => badRow,
    getStyleRecordV2: () => badRow,
    getStyleRecordV2SideTables: () => ({}),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: fakeResolver,
  });
  const snap = service.getComputedStyle(node);
  assert.equal(snap.getPropertyValue('color'), 'rgb(0, 0, 0)');
  assert.equal(snap.getPropertyValue('font-size'), '16px');
});
