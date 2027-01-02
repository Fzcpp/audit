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
import { COMPUTED_STYLE_PROPERTIES } from '../../src/air-webhost/computed-style.mjs';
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
    setRules: (rules) => {
      harness.setRules(rules);
      return view;
    },
    dispose: () => harness.dispose(),
  };
  // computed-style.mjs reads custom properties from the resolver's `_cache` /
  // `_pseudoCache` rawCustom maps; the kernel facade exposes the same real
  // SCR1 cascade values through getRawCustom(), so surface them on demand in
  // that entry shape instead of synthesizing values.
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

function updateResolverCss(resolver, css) {
  const compiled = compileCssTextsToRules([css]);
  resolver.setRules(compiled.rules);
}

function hostWith(css, body, resolver = makeResolver([css])) {
  const doc = docWith(`<html><head><style>${css}</style></head><body>${body}</body></html>`);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver });
  return { doc, host, win: host.window, resolver };
}

test('M1341: re-poll after inline style mutation returns new color/width, old snapshot stays frozen', () => {
  const { doc, host, win } = hostWith(
    '.box { color: rgb(255, 0, 0); width: 10px; font-size: 12px; }',
    '<div class="box" id="x"></div>',
  );
  const el = doc.getElementById('x');

  const first = win.getComputedStyle(el);
  assert.equal(first.color, 'rgb(255, 0, 0)');
  assert.equal(first.getPropertyValue('color'), 'rgb(255, 0, 0)');
  assert.equal(first.width, '10px');
  assert.equal(first.getPropertyValue('width'), '10px');
  assert.equal(first.fontSize, '12px');

  el.style.color = 'rgb(0, 128, 0)';
  el.style.width = '33px';
  el.style.fontSize = '18px';

  const second = win.getComputedStyle(el);
  assert.notEqual(second, first, 'each call returns a fresh snapshot');
  assert.equal(second.color, 'rgb(0, 128, 0)', 'camelCase read sees the new color');
  assert.equal(second.getPropertyValue('color'), 'rgb(0, 128, 0)', 'getPropertyValue sees the new color');
  assert.equal(second.width, '33px', 'width updates after inline mutation');
  assert.equal(second.getPropertyValue('width'), '33px');
  assert.equal(second.fontSize, '18px');
  assert.equal(second.getPropertyValue('font-size'), '18px');

  // Module contract: an already-returned snapshot is frozen at call time.
  assert.equal(first.color, 'rgb(255, 0, 0)');
  assert.equal(first.width, '10px');

  el.style.setProperty('width', '44px');
  assert.equal(win.getComputedStyle(el).width, '44px');
  el.style.removeProperty('width');
  assert.equal(win.getComputedStyle(el).width, '10px', 'removing the inline declaration restores the rule value');
  host.dispose();
});

test('M1341: class and stylesheet mutations refresh computed color/width/font-size on the next call', () => {
  const { doc, host, win, resolver } = hostWith(
    '.a { color: rgb(255, 0, 0); width: 10px; font-size: 12px; }'
    + '.b { color: rgb(0, 0, 255); width: 50px; font-size: 20px; }'
    + '@media (max-width: 500px) { .a { width: 7px; } }',
    '<div class="a" id="x"></div>',
  );
  const el = doc.getElementById('x');

  assert.equal(win.getComputedStyle(el).color, 'rgb(255, 0, 0)');
  el.className = 'b';
  let s = win.getComputedStyle(el);
  assert.equal(s.color, 'rgb(0, 0, 255)');
  assert.equal(s.width, '50px');
  assert.equal(s.fontSize, '20px');
  assert.equal(s.getPropertyValue('color'), 'rgb(0, 0, 255)');

  el.setAttribute('class', 'a');
  s = win.getComputedStyle(el);
  assert.equal(s.color, 'rgb(255, 0, 0)');
  assert.equal(s.width, '10px');
  assert.equal(s.fontSize, '12px');

  if (el.classList) {
    el.classList.add('b');
    assert.equal(win.getComputedStyle(el).width, '50px');
    el.classList.remove('b');
    assert.equal(win.getComputedStyle(el).width, '10px');
  }

  // Stylesheet text mutation updates the single borrowed resolver's rules.
  const sheet = doc.querySelector('style');
  sheet.textContent = '.a { color: rgb(1, 2, 3); width: 99px; font-size: 30px; }';
  updateResolverCss(resolver, sheet.textContent);
  s = win.getComputedStyle(el);
  assert.equal(s.color, 'rgb(1, 2, 3)');
  assert.equal(s.width, '99px');
  assert.equal(s.fontSize, '30px');

  // @media rule flips against the live viewport on re-poll.
  sheet.textContent = '.a { width: 10px; } @media (max-width: 500px) { .a { width: 7px; } }';
  updateResolverCss(resolver, sheet.textContent);
  assert.equal(win.getComputedStyle(el).width, '10px');
  host.resize({ width: 400, height: 600, dpr: 1 });
  assert.equal(win.getComputedStyle(el).width, '7px');
  host.resize({ width: 800, height: 600, dpr: 1 });
  assert.equal(win.getComputedStyle(el).width, '10px');
  host.dispose();
});

test('M1341: inherited color/font-size changes on a parent are visible on child re-poll', () => {
  const { doc, host, win } = hostWith(
    '#p { color: rgb(10, 10, 10); font-size: 16px; }'
    + '#p.alt { color: rgb(20, 20, 20); font-size: 24px; }'
    + '#kid { width: 2em; }',
    '<div id="p"><span id="kid"></span></div>',
  );
  const p = doc.getElementById('p');
  const kid = doc.getElementById('kid');

  let s = win.getComputedStyle(kid);
  assert.equal(s.color, 'rgb(10, 10, 10)');
  assert.equal(s.fontSize, '16px');
  assert.equal(s.width, '32px');

  p.className = 'alt';
  s = win.getComputedStyle(kid);
  assert.equal(s.color, 'rgb(20, 20, 20)');
  assert.equal(s.fontSize, '24px');
  assert.equal(s.width, '48px');

  p.style.color = 'rgb(30, 40, 50)';
  p.style.fontSize = '32px';
  s = win.getComputedStyle(kid);
  assert.equal(s.color, 'rgb(30, 40, 50)');
  assert.equal(s.fontSize, '32px');
  assert.equal(s.width, '64px');

  p.className = '';
  p.style.color = '';
  p.style.fontSize = '';
  s = win.getComputedStyle(kid);
  assert.equal(s.color, 'rgb(10, 10, 10)');
  assert.equal(s.fontSize, '16px');
  assert.equal(s.width, '32px');
  host.dispose();
});

test('M1341: camelCase and kebab getPropertyValue names agree for every tracked property', () => {
  const { doc, host, win } = hostWith(
    '.card { color: rgb(12, 34, 56); font-size: 22px; letter-spacing: 0.1em; opacity: .3; --accent: #0af; }',
    '<div class="card" id="x"></div>',
  );
  const s = win.getComputedStyle(doc.getElementById('x'));

  for (const kebab of COMPUTED_STYLE_PROPERTIES) {
    const camel = kebab.replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
    const viaCamel = s[camel];
    const viaKebabValue = s.getPropertyValue(kebab);
    const viaCamelValue = s.getPropertyValue(camel);
    assert.equal(typeof viaCamel, 'string', `${camel} direct read is a string`);
    assert.equal(typeof viaKebabValue, 'string', `${kebab} getPropertyValue is a string`);
    assert.equal(viaCamel, viaKebabValue, `${camel} matches getPropertyValue('${kebab}')`);
    assert.equal(viaKebabValue, viaCamelValue, `getPropertyValue('${kebab}') matches camel argument`);
  }

  assert.equal(s.fontSize, '22px');
  assert.equal(s.getPropertyValue('font-size'), '22px');
  assert.equal(s.getPropertyValue('fontSize'), '22px');
  assert.equal(s.color, 'rgb(12, 34, 56)');
  assert.equal(s.getPropertyValue('color'), 'rgb(12, 34, 56)');

  assert.equal(s.getPropertyValue('--accent'), '#0af');
  assert.equal(s.getPropertyValue('--ACCENT'), '');
  assert.equal(s['--accent'], '#0af');
  assert.equal(s['--ACCENT'], undefined);
  host.dispose();
});

test('M1341: getPropertyValue returns string "" for missing/unknown properties and never non-strings', () => {
  const { doc, host, win, resolver } = hostWith(
    '.card { font-size: 18px; --tone: rgb(1, 2, 3); }',
    '<div class="card" id="x"></div>',
  );
  const s = win.getComputedStyle(doc.getElementById('x'));

  assert.equal(typeof s.getPropertyValue('font-size'), 'string');
  assert.equal(typeof s.getPropertyValue('unknown-prop'), 'string');
  assert.equal(s.getPropertyValue('unknown-prop'), '');
  assert.equal(s.getPropertyValue('unknownProp'), '');
  assert.equal(s.getPropertyValue('not-a-real-property'), '');
  assert.equal(s.getPropertyValue(''), '');
  assert.equal(s.getPropertyValue('   '), '');
  assert.equal(s.getPropertyValue('--missing'), '');
  assert.equal(s.getPropertyValue(null), '');
  assert.equal(s.getPropertyValue(undefined), '');
  assert.equal(s.getPropertyValue(42), '');
  assert.equal(s.getPropertyValue(Symbol('x')), '');
  const toStringCause = new Error('boom');
  assert.throws(
    () => s.getPropertyValue({ toString() { throw toStringCause; } }),
    (err) => err.name === 'ComputedStyleError'
      && err.code === 'COMPUTED_STYLE_PROPERTY_NAME_FAILED'
      && err.cause === toStringCause,
    'throwing toString fails closed with typed error and cause, never "" fallback',
  );
  assert.equal(s.unknownProp, undefined, 'unknown camelCase direct read stays undefined');

  const service = createComputedStyleService({ doc, getViewport: () => VIEWPORT, resolver });
  const direct = service.getComputedStyle(doc.getElementById('x'));
  assert.equal(direct.getPropertyValue('fontSize'), '18px');
  assert.equal(direct.getPropertyValue('font-size'), '18px');
  assert.equal(direct.getPropertyValue('nope'), '');
  service.dispose();
  host.dispose();
});

test('M1341: custom property re-poll stays fresh and never resurrects a losing inline value', () => {
  const { doc, host, win } = hostWith(
    ':root { --tone: red; --size: 11px; } html.dark { --tone: blue; --size: 22px; }'
    + ' .init-own { --own: initial !important; } .b { width: 50px; }',
    '<div id="x" style="--own: green"></div>'
    + '<div id="y" style="--own: green"></div>'
    + '<div id="p"><span id="k"></span></div>',
  );
  const x = doc.getElementById('x');
  const y = doc.getElementById('y');

  let sx = win.getComputedStyle(x);
  assert.equal(sx.getPropertyValue('--tone'), 'red');
  assert.equal(sx.getPropertyValue('--size'), '11px');
  assert.equal(sx.getPropertyValue('--own'), 'green');

  doc.documentElement.className = 'dark';
  sx = win.getComputedStyle(x);
  assert.equal(sx.getPropertyValue('--tone'), 'blue');
  assert.equal(sx.getPropertyValue('--size'), '22px');

  x.style.setProperty('--own', 'yellow');
  assert.equal(win.getComputedStyle(x).getPropertyValue('--own'), 'yellow');
  assert.equal(win.getComputedStyle(y).getPropertyValue('--own'), 'green', 'sibling keeps its own inline value');

  const k = doc.getElementById('k');
  doc.getElementById('p').style.setProperty('--own', 'purple');
  assert.equal(win.getComputedStyle(k).getPropertyValue('--own'), 'purple', 'child inherits fresh parent custom value');
  doc.getElementById('p').style.removeProperty('--own');
  assert.equal(win.getComputedStyle(k).getPropertyValue('--own'), '', 'removed parent custom value disappears');

  // A stylesheet !important CSS-wide keyword winner beats normal inline style.
  y.className = 'init-own';
  const sy = win.getComputedStyle(y);
  assert.equal(sy.getPropertyValue('--own'), '', 'losing inline custom declaration must not be resurrected');
  assert.equal(sy.getPropertyValue('--tone'), 'blue', 'unrelated inherited custom property still resolves');
  assert.equal('--own' in sy, false, 'guaranteed-invalid custom property is omitted');
  host.dispose();
});

test('M1341: float32 record values serialize without binary noise', () => {
  const { doc, host, win } = hostWith(
    '#a { opacity: .3; line-height: 1.2; letter-spacing: .1em; width: 33.333%; }'
    + '#b { opacity: .1; font-size: 15px; line-height: 1.2; }'
    + '#c { transform: scale(.3); }',
    '<div id="a"></div><div id="b"></div><div id="c"></div>',
  );
  const a = win.getComputedStyle(doc.getElementById('a'));
  assert.equal(a.opacity, '0.3');
  assert.equal(a.lineHeight, '19.2px');
  assert.equal(a.letterSpacing, '1.6px');
  assert.equal(a.width, '33.333%');

  const b = win.getComputedStyle(doc.getElementById('b'));
  assert.equal(b.opacity, '0.1');
  assert.equal(b.lineHeight, '18px');

  assert.equal(win.getComputedStyle(doc.getElementById('c')).transform, 'matrix(0.3, 0, 0, 0.3, 0, 0)');
  host.dispose();
});

test('M1341: z-index defaults to auto and normalizes explicit integers', () => {
  const { doc, host, win } = hostWith(
    '#zero { z-index: 0; } #plus { z-index: +5; } #auto { z-index: auto; }'
    + '#inherit { z-index: inherit; }',
    '<div id="none"></div><div id="zero"></div><div id="plus"></div><div id="auto"></div>'
    + '<div id="parent"><span id="inherit"></span></div>',
  );
  assert.equal(win.getComputedStyle(doc.getElementById('none')).zIndex, 'auto');
  assert.equal(win.getComputedStyle(doc.getElementById('none')).getPropertyValue('z-index'), 'auto');
  assert.equal(win.getComputedStyle(doc.getElementById('zero')).zIndex, '0');
  assert.equal(win.getComputedStyle(doc.getElementById('plus')).zIndex, '5');
  assert.equal(win.getComputedStyle(doc.getElementById('auto')).zIndex, 'auto');

  const inherit = doc.getElementById('inherit');
  assert.equal(win.getComputedStyle(inherit).zIndex, 'auto', 'non-inherited z-index inherit from auto parent');
  doc.getElementById('parent').style.zIndex = '9';
  assert.equal(win.getComputedStyle(inherit).zIndex, '9', 'inherit picks up parent z-index change on re-poll');
  host.dispose();
});

test('M1341: <style media> attribute gates rules against the live viewport on re-poll', () => {
  const doc = docWith(
    '<html><head>'
    + '<style media="(max-width: 500px)">#m { width: 21px; color: rgb(7, 8, 9); }</style>'
    + '<style>#m { height: 40px; }</style>'
    + '</head><body><div id="m"></div></body></html>',
  );
  const resolver = makeResolver([
    '@media (max-width: 500px) { #m { width: 21px; color: rgb(7, 8, 9); } }',
    '#m { height: 40px; }',
  ]);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver });
  const win = host.window;
  const el = doc.getElementById('m');

  let s = win.getComputedStyle(el);
  assert.equal(s.width, 'auto', 'media-gated sheet is inactive at wide viewport');
  assert.equal(s.color, 'rgb(0, 0, 0)');
  assert.equal(s.height, '40px', 'ungated sheet still applies');

  host.resize({ width: 400, height: 600, dpr: 1 });
  s = win.getComputedStyle(el);
  assert.equal(s.width, '21px');
  assert.equal(s.color, 'rgb(7, 8, 9)');

  host.resize({ width: 800, height: 600, dpr: 1 });
  s = win.getComputedStyle(el);
  assert.equal(s.width, 'auto');
  assert.equal(s.color, 'rgb(0, 0, 0)');
  assert.equal(s.height, '40px');
  host.dispose();
});
