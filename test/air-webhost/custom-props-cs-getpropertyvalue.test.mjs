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

function hostWith(css, body, extra = {}) {
  const doc = docWith(`<html><head><style>${css}</style></head><body>${body}</body></html>`);
  const resolver = kernelResolver([css]);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolver, ...extra });
  return { doc, host, win: host.window, resolver };
}

// Borrowed-resolver helper mirroring the M903 assembly pattern: a real kernel
// resolver fed from compiled CSS, late-bound to the service.
function borrowedService(doc, cssTexts) {
  const resolver = kernelResolver(cssTexts);
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: VIEWPORT.width, height: VIEWPORT.height }),
    resolver,
  });
  return { resolver, service };
}

test('M976: inherited custom properties resolve on descendants, case stays sensitive', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; --Foo: 10px; --foo: 20px; --charge: red; }'
    + ' .child { --accent: blue; }',
    '<div id="plain"></div><div id="kid" class="child"></div>',
  );

  const plain = win.getComputedStyle(doc.getElementById('plain'));
  assert.equal(plain.getPropertyValue('--accent'), '#a6e15c');
  assert.equal(plain.getPropertyValue('--Foo'), '10px');
  assert.equal(plain.getPropertyValue('--foo'), '20px');
  assert.equal(plain.getPropertyValue('--FOO'), '');
  assert.equal(plain.getPropertyValue('--charge'), 'red');
  assert.equal(plain.getPropertyValue('--undef'), '');

  const kid = win.getComputedStyle(doc.getElementById('kid'));
  assert.equal(kid.getPropertyValue('--accent'), 'blue', 'child declaration overrides the inherited :root value');
  assert.equal(kid.getPropertyValue('--Foo'), '10px', 'unrelated custom properties still inherit');

  const root = win.getComputedStyle(doc.documentElement);
  assert.equal(root.getPropertyValue('--accent'), '#a6e15c');
  host.dispose();
});

test('M976: whitespace is trimmed at the edges and preserved inside the value', () => {
  const { doc, host, win } = hostWith(
    ':root { --shadow:  0  2px   4px rgba(0,0,0,.5); --ws:   10px    20px  ; }',
    '<div id="x"></div><div id="inline" style="--accent:  #fedcba  ; --shadow: 0 0 4px #000"></div>',
  );

  const s = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.getPropertyValue('--shadow'), '0  2px   4px rgba(0,0,0,.5)');
  assert.equal(s.getPropertyValue('--ws'), '10px    20px');
  assert.equal(s.getPropertyValue('--shadow'), s.getPropertyValue('--shadow').trim());

  const inline = win.getComputedStyle(doc.getElementById('inline'));
  assert.equal(inline.getPropertyValue('--accent'), '#fedcba');
  assert.equal(inline.getPropertyValue('--shadow'), '0 0 4px #000');
  host.dispose();
});

test('M976: !important custom declarations win through the resolver cascade', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; }'
    + ' .imp { --accent: #111 !important; }'
    + ' .late { --accent: #222; }',
    '<div id="both" class="imp late"></div>'
    + '<div id="inlineNormal" class="imp" style="--accent: #333"></div>'
    + '<div id="inlineImportant" class="imp" style="--accent: #444 !important"></div>'
    + '<div id="inlineOnly" style="--accent: #555"></div>',
  );
  const cs = (id) => win.getComputedStyle(doc.getElementById(id)).getPropertyValue('--accent');

  assert.equal(cs('both'), '#111', 'important beats a later normal rule');
  assert.equal(cs('inlineNormal'), '#111', 'important rule beats normal inline style');
  assert.equal(cs('inlineImportant'), '#444', 'inline important beats rule important');
  assert.equal(cs('inlineOnly'), '#555', 'plain inline style still wins over :root');
  host.dispose();
});

test('M976: computed custom values substitute var() chains with child-visible bindings', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; --chain: var(--accent); --fwd: var(--later, 33px); --later: 44px; }'
    + ' .child { --accent: #123456; }',
    '<div id="plain"></div><div id="kid" class="child" style="--mine: var(--accent); --self: var(--mine)"></div>',
  );

  const plain = win.getComputedStyle(doc.getElementById('plain'));
  assert.equal(plain.getPropertyValue('--chain'), '#a6e15c', 'var() reference is substituted, not returned raw');
  assert.equal(plain.getPropertyValue('--fwd'), '44px');

  const kid = win.getComputedStyle(doc.getElementById('kid'));
  assert.equal(kid.getPropertyValue('--accent'), '#123456');
  assert.equal(kid.getPropertyValue('--chain'), '#123456', 'inherited var() resolves against the child binding');
  assert.equal(kid.getPropertyValue('--mine'), '#123456', 'inline var() sees the child cascade');
  assert.equal(kid.getPropertyValue('--self'), '#123456');
  host.dispose();
});

test('M976: unresolvable var() and CSS-wide keywords follow computed-value rules', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; --cyclic: var(--cyclic); --a: var(--b); --b: var(--a); --gone: var(--nope); --initial: initial; }'
    + ' .take { --accent: inherit; } .wipe { --accent: initial; } .drop { --accent: var(--nope); }',
    '<div id="plain"></div><div id="take" class="take"></div>'
    + '<div id="wipe" class="wipe"></div><div id="drop" class="drop"></div>',
  );
  const cs = (id, name) => win.getComputedStyle(doc.getElementById(id)).getPropertyValue(name);

  assert.equal(cs('plain', '--cyclic'), '', 'cyclic var() is guaranteed-invalid, never raw text');
  assert.equal(cs('plain', '--a'), '');
  assert.equal(cs('plain', '--b'), '');
  assert.equal(cs('plain', '--gone'), '');
  assert.equal(cs('plain', '--initial'), '', 'initial keyword on a custom property is guaranteed-invalid');
  assert.equal(cs('plain', '--accent'), '#a6e15c');

  assert.equal(cs('take', '--accent'), '#a6e15c', 'inherit takes the parent computed value');
  assert.equal(cs('wipe', '--accent'), '', 'initial wipes the inherited value');
  assert.equal(cs('drop', '--accent'), '', 'unresolvable var() wipes the inherited value');

  const plain = win.getComputedStyle(doc.getElementById('plain'));
  assert.equal('--cyclic' in plain, false, 'guaranteed-invalid properties are omitted from the snapshot');
  assert.equal(plain['--cyclic'], undefined);
  assert.equal(plain['--accent'], '#a6e15c');
  assert.ok(Object.keys(plain).includes('--accent'));
  assert.ok(!Object.keys(plain).includes('--cyclic'));
  assert.equal({ ...plain }['--accent'], '#a6e15c');
  assert.equal({ ...plain }['--cyclic'], undefined);
  host.dispose();
});

test('M976: standard properties and transform matrix keep working alongside custom props', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; }'
    + ' .a { transform: translateX(10px) scale(2); background-color: #123456; }',
    '<div id="x" class="a"></div>',
  );

  const s = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.getPropertyValue('--accent'), '#a6e15c');
  assert.equal(s.getPropertyValue('background-color'), 'rgb(18, 52, 86)');
  assert.equal(s.getPropertyValue('backgroundColor'), 'rgb(18, 52, 86)');
  assert.equal(s.transform, 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(s.getPropertyValue('transform'), 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(s.getPropertyValue('no-such-prop'), '');
  assert.equal(s.getPropertyValue(''), '');
  host.dispose();
});

test('M976: borrowed real StyleResolver carries custom values with no parallel cascade', () => {
  const doc = docWith(
    '<html><body><div id="x" class="a" style="--accent: #333"></div><div id="y"></div></body></html>',
  );
  const { resolver, service } = borrowedService(doc, [
    ':root { --accent: #a6e15c; --Foo: 10px; --foo: 20px; } .a { --accent: #111 !important; }',
  ]);
  const rulesBefore = resolver.kernelFacade.rules.ruleCount;

  const x = service.getComputedStyle(doc.getElementById('x'));
  assert.equal(x.getPropertyValue('--accent'), '#111', 'resolver important winner surfaces verbatim');
  assert.equal(x.getPropertyValue('--Foo'), '10px');
  assert.equal(x.getPropertyValue('--foo'), '20px');

  const y = service.getComputedStyle(doc.getElementById('y'));
  assert.equal(y.getPropertyValue('--accent'), '#a6e15c');
  assert.equal(y.getPropertyValue('--missing'), '');
  assert.equal(resolver.kernelFacade.rules.ruleCount, rulesBefore, 'borrowed resolver rule set is never replaced');
  service.dispose();
});

test('M976: detached and hostile inputs return strings or fail closed with a typed kernel error', () => {
  const { doc, host, win } = hostWith(
    ':root { --accent: #a6e15c; }',
    '<div id="x"></div>',
  );

  const detached = doc.createElement('div');
  detached.style.setProperty('--accent', '  #999999  ');
  detached.style.setProperty('--shadow', '0 0 4px #000');
  const d = win.getComputedStyle(detached);
  assert.equal(d.getPropertyValue('--accent'), '#999999');
  assert.equal(d.getPropertyValue('--shadow'), '0 0 4px #000');
  assert.equal(d.getPropertyValue('--undef'), '');
  assert.equal(d.transform, 'none');
  assert.equal({ ...d }['--accent'], '#999999');

  const s = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.getPropertyValue(null), '');
  assert.equal(s.getPropertyValue(undefined), '');
  assert.equal(s.getPropertyValue(), '');
  assert.equal(s.getPropertyValue(42), '');
  assert.equal(s.getPropertyValue(Symbol('s')), '');
  assert.throws(
    () => s.getPropertyValue(Object.create(null)),
    (err) => err && err.name === 'ComputedStyleError'
      && err.code === 'COMPUTED_STYLE_PROPERTY_NAME_FAILED'
      && err.cause instanceof TypeError
      && /Cannot convert object to primitive value/.test(err.cause.message),
  );
  assert.throws(
    () => s.getPropertyValue({ toString() { throw new Error('boom'); } }),
    (err) => err && err.name === 'ComputedStyleError'
      && err.code === 'COMPUTED_STYLE_PROPERTY_NAME_FAILED'
      && err.cause && /boom/.test(err.cause.message),
  );
  assert.equal(s.getPropertyValue('  --accent  '), '#a6e15c');

  // A style object whose readers throw fails closed on the kernel path: the
  // AST1 tree encode raises a typed StyleKernelResolverError (CSF contract)
  // instead of degrading into an initial-value snapshot.
  const hostile = doc.createElement('span');
  Object.defineProperty(hostile, 'style', {
    configurable: true,
    get() { throw new Error('hostile style getter'); },
  });
  assert.throws(
    () => win.getComputedStyle(hostile),
    (err) => err && err.name === 'StyleKernelResolverError' && /hostile style getter/.test(err.message),
    'hostile style getter fails closed with a typed kernel error',
  );
  host.dispose();
});
