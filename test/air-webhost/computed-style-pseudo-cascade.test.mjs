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

function collectSheetTexts(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.nodeType === 1) {
    const tag = String(node.tagName || node._tagLower || '').toLowerCase();
    if (tag === 'style') {
      const text = node.textContent || '';
      if (text.trim()) out.push(text);
    } else if (tag === 'link' && node.sheet && typeof node.sheet.cssText === 'string' && node.sheet.cssText.trim()) {
      const media = typeof node.getAttribute === 'function' ? node.getAttribute('media') : null;
      out.push(media ? `@media ${media} { ${node.sheet.cssText} }` : node.sheet.cssText);
    }
  }
  const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
  for (const child of kids) collectSheetTexts(child, out);
}

function resolverForDoc(doc) {
  const texts = [];
  collectSheetTexts(doc.documentElement, texts);
  return makeResolver(texts);
}

const CASCADE_CSS = ''
  + '.foo { color: rgb(10, 20, 30); font-size: 22px; display: flex; width: 120px; --brand: rgb(1, 2, 3); }'
  + '.foo::before { content: "pre"; display: inline-block; color: rgb(200, 30, 40); font-size: 13px; }'
  + '.foo::after { content: "post"; display: inline; color: rgb(20, 160, 90); font-size: 17px; }'
  + '.bar::before { content: "bar-only"; color: rgb(9, 9, 9); }';

test('M1078: ::before / ::after resolve pseudo cascade distinct from element getComputedStyle', () => {
  const doc = docWith(`<html><head><style>${CASCADE_CSS}</style></head><body><div class="foo" id="x">text</div></body></html>`);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  const elementStyle = win.getComputedStyle(el);
  const before = win.getComputedStyle(el, '::before');
  const after = win.getComputedStyle(el, '::after');

  assert.equal(elementStyle.display, 'flex');
  assert.equal(elementStyle.fontSize, '22px');
  assert.equal(elementStyle.color, 'rgb(10, 20, 30)');

  assert.equal(before.getPropertyValue('content'), '"pre"');
  assert.equal(before.content, '"pre"');
  assert.equal(before.getPropertyValue('display'), 'inline-block');
  assert.equal(before.display, 'inline-block');
  assert.equal(before.getPropertyValue('color'), 'rgb(200, 30, 40)');
  assert.equal(before.color, 'rgb(200, 30, 40)');
  assert.equal(before.fontSize, '13px');
  assert.notEqual(before.getPropertyValue('content'), elementStyle.getPropertyValue('content'));
  assert.notEqual(before.display, elementStyle.display);
  assert.notEqual(before.color, elementStyle.color);
  assert.equal(before.getPropertyValue('--brand'), 'rgb(1, 2, 3)');

  assert.equal(after.getPropertyValue('content'), '"post"');
  assert.equal(after.display, 'inline');
  assert.equal(after.color, 'rgb(20, 160, 90)');
  assert.equal(after.fontSize, '17px');

  const unrelated = win.getComputedStyle(doc.querySelector('.foo'), '::first-line');
  assert.equal(unrelated.getPropertyValue('content'), 'none');
  assert.notEqual(unrelated.getPropertyValue('content'), '"bar-only"');
  host.dispose();
});

test('M1078: pseudo argument normalization accepts legacy/case/whitespace forms and element-mode empty forms', () => {
  const doc = docWith(`<html><head><style>${CASCADE_CSS}</style></head><body><div class="foo" id="x"></div></body></html>`);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  const canonicalBefore = win.getComputedStyle(el, '::before');
  for (const alias of ['before', ':before', '::BEFORE', 'BEFORE', '  ::before  ', ' ::BEFORE\t']) {
    const s = win.getComputedStyle(el, alias);
    assert.equal(s.getPropertyValue('content'), '"pre"', `${JSON.stringify(alias)} resolves ::before content`);
    assert.equal(s.display, canonicalBefore.display, `${JSON.stringify(alias)} matches ::before display`);
    assert.equal(s.color, canonicalBefore.color, `${JSON.stringify(alias)} matches ::before color`);
    assert.equal(s.fontSize, canonicalBefore.fontSize, `${JSON.stringify(alias)} matches ::before fontSize`);
  }

  for (const alias of ['after', ':after', '::AFTER']) {
    const s = win.getComputedStyle(el, alias);
    assert.equal(s.getPropertyValue('content'), '"post"', `${alias} resolves ::after content`);
    assert.equal(s.display, 'inline');
  }

  for (const emptyArg of [undefined, null, '', '   ']) {
    const s = win.getComputedStyle(el, emptyArg);
    assert.equal(s.display, 'flex');
    assert.equal(s.color, 'rgb(10, 20, 30)');
    assert.equal(s.fontSize, '22px');
    assert.equal(s.getPropertyValue('content'), 'normal', `element mode for ${JSON.stringify(emptyArg)}`);
  }
  host.dispose();
});

test('M1078: pseudo rules from external <link> stylesheets (M991) resolve in cascade, media and document order', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./base.css"><style>.foo::before { letter-spacing: 2px; }</style></head>'
    + '<body><div class="foo" id="x"></div></body></html>',
  );
  const link = doc.querySelectorAll('link')[0];
  link.sheet = {
    cssText: '.foo { color: rgb(50, 50, 50); display: flex; font-size: 20px; }'
      + '.foo::before { content: "link-pre"; color: rgb(12, 34, 56); display: block; font-size: 15px; }'
      + '.foo::after { content: "link-post"; display: inline-block; }'
      + '@media (max-width: 500px) { .foo::before { content: "narrow"; display: none; color: rgb(99, 88, 77); } }',
  };
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  // Both sheets contribute to ::before: link supplies content/color/display/fontSize, later <style> adds letter-spacing.
  const wideBefore = win.getComputedStyle(el, '::before');
  assert.equal(wideBefore.getPropertyValue('content'), '"link-pre"');
  assert.equal(wideBefore.color, 'rgb(12, 34, 56)');
  assert.equal(wideBefore.letterSpacing, '2px');
  assert.equal(wideBefore.display, 'block');
  assert.equal(wideBefore.fontSize, '15px');
  assert.equal(wideBefore.getPropertyValue('--missing'), '');
  assert.equal(win.getComputedStyle(el, '::after').getPropertyValue('content'), '"link-post"');

  host.resize({ width: 400, height: 600, dpr: 1 });
  const narrowBefore = win.getComputedStyle(el, '::before');
  assert.equal(narrowBefore.getPropertyValue('content'), '"narrow"');
  assert.equal(narrowBefore.display, 'none');
  assert.equal(narrowBefore.color, 'rgb(99, 88, 77)');
  assert.equal(win.getComputedStyle(el).display, 'flex', 'element mode unaffected by pseudo media rule');
  host.dispose();
});

test('M1078: lazily supplied resolver drives the pseudo cascade and is adopted when it lands', () => {
  const doc = docWith(
    '<html><head><link rel="stylesheet" href="./late.css"></head><body><div class="foo" id="x"></div></body></html>',
  );
  const firstResolver = makeResolver(['.foo::before { content: "inj"; color: rgb(7, 8, 9); }']);
  let supplied = firstResolver;
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
  });
  const el = doc.getElementById('x');
  assert.equal(host.window.getComputedStyle(el, '::before').getPropertyValue('content'), '"inj"');
  assert.equal(host.window.getComputedStyle(el, '::before').color, 'rgb(7, 8, 9)');
  assert.equal(host.window.getComputedStyle(el, '::after').getPropertyValue('content'), 'none');

  supplied = makeResolver([
    '.foo::before { content: "inj"; color: rgb(7, 8, 9); }',
    '.foo::after { content: "late"; display: flex; }',
  ]);
  const after = host.window.getComputedStyle(el, '::after');
  assert.equal(after.getPropertyValue('content'), '"late"');
  assert.equal(after.display, 'flex');
  host.dispose();
});

test('M1078: pseudo with no matching rule inherits from origin without copying non-inherited element styles', () => {
  const doc = docWith(
    '<html><head><style>'
    + '.foo { display: flex; width: 50px; height: 40px; background-color: rgb(9, 9, 9); animation-name: spin; color: rgb(11, 22, 33); font-size: 18px; --c: teal; }'
    + '.foo::before { content: "has-before"; }'
    + '</style></head><body><div class="foo" id="x" style="transform: translateX(12px); color: rgb(44, 55, 66)"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  const before = win.getComputedStyle(el, '::before');
  assert.equal(before.getPropertyValue('content'), '"has-before"');
  assert.equal(before.color, 'rgb(44, 55, 66)', 'matched pseudo without display rule inherits inline color');
  assert.notEqual(before.display, 'flex', 'pseudo display does not inherit element flex');
  assert.equal(before.width, 'auto');
  assert.equal(before.height, 'auto');
  assert.equal(before.backgroundColor, 'rgba(0, 0, 0, 0)');
  assert.equal(before.animationName, 'none');
  assert.equal(before.transform, 'none');
  assert.equal(before.getPropertyValue('--c'), 'teal');

  const after = win.getComputedStyle(el, '::after');
  assert.equal(after.getPropertyValue('content'), 'none', 'unmatched pseudo content is none');
  assert.equal(after.color, 'rgb(44, 55, 66)', 'unmatched pseudo inherits inline color from origin');
  assert.equal(after.fontSize, '18px', 'unmatched pseudo inherits font-size from origin');
  assert.notEqual(after.display, 'flex', 'unmatched pseudo does not copy element display:flex');
  assert.equal(after.width, 'auto');
  assert.equal(after.height, 'auto');
  assert.equal(after.backgroundColor, 'rgba(0, 0, 0, 0)');
  assert.equal(after.animationName, 'none');
  assert.equal(after.transform, 'none', 'inline element transform does not leak into pseudo');
  assert.equal(after.getPropertyValue('--c'), 'teal', 'custom properties still inherit from origin');
  host.dispose();
});

test('M1078: content variants (multi-string, none/normal, inherit, counter) and custom-property override', () => {
  const doc = docWith(
    '<html><head><style>'
    + '#a { --t: "fallback"; content: "origin"; }'
    + '#a::before { content: "hello " "world"; --t: "pseudo"; }'
    + '#a::after { content: none; }'
    + '#b::before { content: normal; }'
    + '#c { content: "origin"; }'
    + '#c::before { content: inherit; }'
    + '#d::before { content: counter(item); --t: var(--t); }'
    + '</style></head><body>'
    + '<div id="a"></div><div id="b"></div><div id="c"></div><div id="d"></div>'
    + '</body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;

  const aBefore = win.getComputedStyle(doc.getElementById('a'), '::before');
  assert.equal(aBefore.getPropertyValue('content'), '"hello " "world"');
  assert.equal(aBefore.getPropertyValue('--t'), '"pseudo"');
  assert.equal(win.getComputedStyle(doc.getElementById('a'), '::after').getPropertyValue('content'), 'none');
  assert.equal(win.getComputedStyle(doc.getElementById('b'), '::before').getPropertyValue('content'), 'normal');
  assert.equal(win.getComputedStyle(doc.getElementById('c'), '::before').getPropertyValue('content'), '"origin"');

  const counterBefore = win.getComputedStyle(doc.getElementById('d'), '::before');
  assert.equal(typeof counterBefore.getPropertyValue('content'), 'string');
  host.dispose();
});

test('M1078: late-bound borrowed resolver resolves pseudo against the same live node (no node mapper)', () => {
  const liveDoc = docWith('<html><body><div class="card" id="live"></div></body></html>');
  const resolver = makeResolver([
    '.card { color: rgb(10, 20, 30); display: flex; } .card::before { content: "live-pre"; color: rgb(90, 80, 70); display: inline-block; }',
  ]);
  const liveEl = liveDoc.getElementById('live');

  const host = createAirWebHost({ doc: liveDoc, viewport: VIEWPORT });
  assert.equal(host.window.getComputedStyle(liveEl, '::before').getPropertyValue('content'), 'none');

  assert.equal(host.attachStyleResolver(resolver), true);
  const before = host.window.getComputedStyle(liveEl, '::before');
  assert.equal(before.getPropertyValue('content'), '"live-pre"');
  assert.equal(before.color, 'rgb(90, 80, 70)');
  assert.equal(before.display, 'inline-block');
  assert.equal(host.window.getComputedStyle(liveEl).color, 'rgb(10, 20, 30)');
  assert.equal(host.computedStyleService.getResolver(), resolver);
  host.detachStyleResolver();
  assert.equal(host.window.getComputedStyle(liveEl, '::before').getPropertyValue('content'), 'none');
  host.dispose();
});

test('M1078: invalid, unknown or malformed pseudo strings throw TypeError and element mode stays intact', () => {
  const doc = docWith(`<html><head><style>${CASCADE_CSS}</style></head><body><div class="foo" id="x"></div></body></html>`);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverForDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: makeResolver([CASCADE_CSS]),
  });

  const invalid = [
    '::unknown',
    'unknown',
    '::not-a-real-pseudo',
    'hover',
    '::hover',
    ':hover',
    'first-child',
    '::first-child',
    'auto',
    'none',
    'not a pseudo',
    '::before(',
    '::before()',
    'before(2)',
    '::part()',
    ':::before',
    '123',
    '::123',
  ];
  for (const bad of invalid) {
    assert.throws(() => win.getComputedStyle(el, bad), TypeError, `win.getComputedStyle TypeError for ${JSON.stringify(bad)}`);
    assert.throws(() => service.getComputedStyle(el, bad), TypeError, `service TypeError for ${JSON.stringify(bad)}`);
  }

  for (const badNonString of [0, 123, true, false, {}, Symbol('before')]) {
    assert.throws(() => win.getComputedStyle(el, badNonString), TypeError);
  }
  assert.equal(win.getComputedStyle(el, []).display, 'flex', 'empty array stringifies to empty string (element mode)');

  assert.throws(() => win.getComputedStyle(null, '::before'), TypeError);
  assert.throws(() => win.getComputedStyle(doc.createTextNode('x'), '::unknown'), TypeError);

  assert.equal(win.getComputedStyle(el).display, 'flex');
  assert.equal(win.getComputedStyle(el).color, 'rgb(10, 20, 30)');
  assert.equal(win.getComputedStyle(el, '::before').getPropertyValue('content'), '"pre"');
  service.dispose();
  host.dispose();
});
