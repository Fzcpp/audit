// M463 S6-1: computed-style kernel-mode contract.
// Under the kernel style mode the resolver view returns 128-word StyleRecord
// v2 rows (layout words 0..85, paint/font words 86..107, side-table refs
// 108..119). `getComputedStyle` decodes the v2-owned fields from those rows
// plus the typed v2 side tables; every expected value below is a handwritten
// CSS-spec literal (no JS StyleResolver oracle).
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

test('M463 kernel-mode getComputedStyle resolves layout/paint fields from the v2 row', () => {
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
  const { doc, service, harness } = makeServices(css, '<div id="c" class="card"></div>');
  try {
    const node = doc.getElementById('c');
    const snap = service.getComputedStyle(node);
    const expected = {
      display: 'flex',
      position: 'relative',
      width: '50%',
      height: '40px',
      'min-width': '10px',
      'max-width': '100%',
      'min-height': '5px',
      'max-height': '90%',
      left: '4px',
      top: '6px',
      right: '2px',
      bottom: '8px',
      'margin-top': '10px',
      'margin-right': '20px',
      'margin-bottom': '30px',
      'margin-left': '40px',
      'padding-top': '1px',
      'padding-right': '2px',
      'padding-bottom': '3px',
      'padding-left': '4px',
      'border-top-width': '2px',
      'border-right-width': '2px',
      'border-bottom-width': '2px',
      'border-left-width': '2px',
      'border-top-style': 'solid',
      'border-right-style': 'solid',
      'border-bottom-style': 'solid',
      'border-left-style': 'solid',
      'border-top-color': 'rgb(10, 20, 30)',
      'border-right-color': 'rgb(10, 20, 30)',
      'border-bottom-color': 'rgb(10, 20, 30)',
      'border-left-color': 'rgb(10, 20, 30)',
      'border-top-left-radius': '4px',
      'border-top-right-radius': '5px',
      'border-bottom-right-radius': '6px',
      'border-bottom-left-radius': '7px',
      'background-color': 'rgb(200, 100, 50)',
      color: 'rgb(1, 2, 3)',
      opacity: '0.5',
      'z-index': '7',
      'overflow-x': 'hidden',
      'overflow-y': 'hidden',
      'flex-direction': 'column',
      'flex-wrap': 'wrap',
      'align-items': 'center',
      'justify-content': 'space-between',
      'flex-grow': '2',
      'flex-shrink': '3',
      'column-gap': '12px',
      'row-gap': '8px',
      'font-size': '20px',
      'font-weight': '600',
      'line-height': '30px',
      'letter-spacing': '2px',
      'text-align': 'center',
      'text-transform': 'uppercase',
      'white-space': 'nowrap',
      visibility: 'visible',
      'pointer-events': 'none',
      'box-sizing': 'border-box',
    };
    const mismatches = [];
    for (const prop of LAYOUT_PROPS) {
      const actual = snap.getPropertyValue(prop);
      if (actual !== expected[prop]) mismatches.push(`${prop}: expected ${JSON.stringify(expected[prop])} got ${JSON.stringify(actual)}`);
    }
    assert.deepEqual(mismatches, []);
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M463 kernel-mode getComputedStyle handles auto/none keyword lengths and defaults', () => {
  const css = `
    html, body { margin: 0; }
    .a { display: block; }
    .b { width: auto; height: auto; max-width: none; left: auto; margin-left: auto; padding: 0px; }
  `;
  const { doc, service, harness } = makeServices(css, '<div id="a" class="a"></div><div id="b" class="b"></div>');
  try {
    const expectedA = {
      display: 'block', width: 'auto', height: 'auto', 'max-width': 'none', left: 'auto',
      'margin-left': '0px', 'padding-top': '0px', 'border-top-width': '0px', 'font-size': '16px',
      'line-height': '19.2px', opacity: '1', 'background-color': 'rgba(0, 0, 0, 0)', color: 'rgb(0, 0, 0)',
    };
    const expectedB = {
      display: 'block', width: 'auto', height: 'auto', 'max-width': 'none', left: 'auto',
      'margin-left': 'auto', 'padding-top': '0px', 'border-top-width': '0px', 'font-size': '16px',
      'line-height': '19.2px', opacity: '1', 'background-color': 'rgba(0, 0, 0, 0)', color: 'rgb(0, 0, 0)',
    };
    for (const [id, expected] of [['a', expectedA], ['b', expectedB]]) {
      const snap = service.getComputedStyle(doc.getElementById(id));
      const mismatches = [];
      for (const prop of Object.keys(expected)) {
        const actual = snap.getPropertyValue(prop);
        if (actual !== expected[prop]) mismatches.push(`${id}.${prop}: expected ${JSON.stringify(expected[prop])} got ${JSON.stringify(actual)}`);
      }
      assert.deepEqual(mismatches, []);
    }
  } finally {
    service.dispose();
    harness.dispose();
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
  const { doc, service, harness } = makeServices(css, '<div id="x" class="fx"></div>');
  try {
    const snap = service.getComputedStyle(doc.getElementById('x'));
    const expected = {
      transform: 'matrix(2, 0, 0, 2, 10, 0)',
      'box-shadow': '0px 0px 18px 4px rgba(255, 0, 0, 0.5)',
      filter: 'blur(4px) brightness(1.2)',
      'clip-path': 'inset(1px 2px 3px 4px)',
      animation: 'spin 2s linear infinite',
      'animation-name': 'spin',
      'animation-duration': '2s',
      'transition-property': 'opacity',
      'transition-duration': '0.3s',
      'transition-timing-function': 'ease',
    };
    const mismatches = [];
    for (const prop of Object.keys(expected)) {
      const actual = snap.getPropertyValue(prop);
      if (actual !== expected[prop]) mismatches.push(`${prop}: expected ${JSON.stringify(expected[prop])} got ${JSON.stringify(actual)}`);
    }
    assert.deepEqual(mismatches, []);
    // The kernel only carries structured animation records, so its transition
    // shorthand is the canonical serialization (default `ease` omitted).
    assert.equal(snap.getPropertyValue('transition'), 'opacity 0.3s');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M463 kernel-mode getComputedStyle keeps z-index auto for default/auto declarations', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(1, 2, 3); }
    .auto { z-index: auto; }
    .zero { z-index: 0; }
    .seven { z-index: 7; }
  `;
  const { doc, service, harness } = makeServices(
    css,
    '<div id="p" class="plain"></div><div id="a" class="auto"></div><div id="z" class="zero"></div><div id="s" class="seven"></div>',
  );
  try {
    for (const id of ['p', 'a']) {
      assert.equal(service.getComputedStyle(doc.getElementById(id)).getPropertyValue('z-index'), 'auto', `${id} z-index auto`);
    }
    assert.equal(service.getComputedStyle(doc.getElementById('z')).getPropertyValue('z-index'), '0');
    assert.equal(service.getComputedStyle(doc.getElementById('s')).getPropertyValue('z-index'), '7');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M463 kernel-mode getComputedStyle inherits origin font-size/color on a pseudo without a matching rule', () => {
  const css = `
    html, body { margin: 0; }
    .host { font-size: 22px; color: rgb(1, 2, 3); }
  `;
  const { doc, service, harness } = makeServices(css, '<div id="h" class="host"></div>');
  try {
    const node = doc.getElementById('h');
    const kernelSnap = service.getComputedStyle(node, '::before');
    assert.equal(kernelSnap.getPropertyValue('font-size'), '22px');
    assert.equal(kernelSnap.getPropertyValue('color'), 'rgb(1, 2, 3)');
  } finally {
    service.dispose();
    harness.dispose();
  }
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
  const { doc, service, harness } = makeServices(css, '<div id="h" class="host"></div>');
  try {
    const node = doc.getElementById('h');
    const kernelHost = service.getComputedStyle(node);
    assert.equal(kernelHost.getPropertyValue('font-family'), 'Arial');
    assert.equal(kernelHost.getPropertyValue('vertical-align'), 'middle');

    const kernelPseudo = service.getComputedStyle(node, '::before');
    const inherited = {
      'font-size': '22px',
      color: 'rgb(1, 2, 3)',
      'font-weight': '700',
      'line-height': '33px',
      'letter-spacing': '2px',
      'text-align': 'center',
      'text-transform': 'uppercase',
      'white-space': 'nowrap',
      visibility: 'hidden',
      'pointer-events': 'none',
      'font-family': 'Arial',
    };
    const mismatches = [];
    for (const prop of Object.keys(inherited)) {
      const actual = kernelPseudo.getPropertyValue(prop);
      if (actual !== inherited[prop]) mismatches.push(`${prop}: expected ${JSON.stringify(inherited[prop])} got ${JSON.stringify(actual)}`);
    }
    assert.deepEqual(mismatches, []);
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M463 r3: unset gap stays normal, pseudo does not inherit vertical-align, pseudo rule beats origin inline', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(1, 2, 3); }
    .host { vertical-align: middle; font-family: Arial; }
    .p::before { content: "x"; color: rgb(255, 0, 0); margin-top: 3px; padding-top: 4px; }
  `;
  const { doc, service, harness } = makeServices(
    css,
    '<div id="plain" class="plain"></div><div id="h" class="host"></div><div id="p" class="p" style="color: rgb(0, 0, 255); margin-top: 9px; padding-top: 8px"></div>',
  );
  try {
    const plain = doc.getElementById('plain');
    assert.equal(service.getComputedStyle(plain).getPropertyValue('gap'), 'normal');
    assert.equal(service.getComputedStyle(plain).getPropertyValue('column-gap'), 'normal');

    const host = doc.getElementById('h');
    assert.equal(service.getComputedStyle(host, '::before').getPropertyValue('vertical-align'), 'baseline');

    const p = doc.getElementById('p');
    const kernelPseudo = service.getComputedStyle(p, '::before');
    assert.equal(kernelPseudo.getPropertyValue('color'), 'rgb(255, 0, 0)');
    assert.equal(kernelPseudo.getPropertyValue('margin-top'), '3px');
    assert.equal(kernelPseudo.getPropertyValue('padding-top'), '4px');
  } finally {
    service.dispose();
    harness.dispose();
  }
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
  const { doc, service, harness } = makeServices(css, '<div id="h" class="host"></div>');
  try {
    const node = doc.getElementById('h');
    const kernelPseudo = service.getComputedStyle(node, '::before');
    assert.equal(kernelPseudo.getPropertyValue('font-style'), 'italic');
    assert.equal(kernelPseudo.getPropertyValue('font-variant-numeric'), 'tabular-nums');
    assert.equal(kernelPseudo.getPropertyValue('text-shadow'), '1px 2px 3px rgb(255, 0, 0)');
  } finally {
    service.dispose();
    harness.dispose();
  }
});

test('M463 r4: a row rejected by strict v2 decode throws typed decode failure (no initial-value fallback)', () => {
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
  try {
    assert.throws(
      () => service.getComputedStyle(node),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_V2_DECODE_FAILED'
        && err.cause && err.cause.name === 'StyleRecordV2DecodeError',
    );
  } finally {
    service.dispose();
  }
});
