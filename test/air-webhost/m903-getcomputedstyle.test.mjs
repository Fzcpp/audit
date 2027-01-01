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
    setRules: (rules) => {
      harness.setRules(rules);
      return view;
    },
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

function resolverFromDoc(doc) {
  const texts = [];
  for (const el of doc.querySelectorAll("style")) {
    const text = el.textContent || "";
    if (text.trim()) texts.push(text);
  }
  return makeResolver(texts.length > 0 ? texts : [""]);
}

test('M903: window.getComputedStyle returns animation longhands from shorthand and longhand declarations', () => {
  const doc = docWith(
    '<html><head><style>'
    + '.a { animation: spin 0.2s 2 ease-in-out, fade 300ms infinite; }'
    + '.b { animation-name: pulse; animation-duration: 1.5s; animation-iteration-count: infinite; animation-delay: -0.5s; }'
    + '</style></head><body><div class="a" id="x"></div><div class="b" id="y"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;
  assert.equal(typeof win.getComputedStyle, 'function');
  assert.equal(host.getComputedStyle, win.getComputedStyle);
  assert.equal(typeof host.computedStyleService.getComputedStyle, 'function');

  const a = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(a.animationName, 'spin, fade');
  assert.equal(a.animationDuration, '0.2s, 0.3s');
  assert.equal(a.animationIterationCount, '2, infinite');
  assert.equal(a.animationTimingFunction, 'ease-in-out, ease');
  assert.match(a.animation, /spin/);
  assert.match(a.animation, /fade/);
  assert.match(a.animation, /infinite/);
  assert.equal(a.getPropertyValue('animation-name'), 'spin, fade');
  assert.equal(a.getPropertyValue('animationDuration'), '0.2s, 0.3s');
  assert.equal(a.getPropertyValue('animation-iteration-count'), '2, infinite');

  const b = win.getComputedStyle(doc.getElementById('y'));
  assert.equal(b.animationName, 'pulse');
  assert.equal(b.animationDuration, '1.5s');
  assert.equal(b.animationDelay, '-0.5s');
  assert.equal(b.animationIterationCount, 'infinite');
  assert.match(b.animation, /pulse 1\.5s/);
  assert.match(b.animation, /infinite/);
  host.dispose();
});

test('M903: transition longhands and shorthand serialize consistently for polling games', () => {
  const doc = docWith(
    '<html><head><style>'
    + '.a { transition: opacity .3s ease-in 50ms, transform 1s; }'
    + '.b { transition-property: width, height; transition-duration: .2s, .4s; }'
    + '</style></head><body><div class="a" id="x"></div><div class="b" id="y"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;

  const a = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(a.transitionProperty, 'opacity, transform');
  assert.equal(a.transitionDuration, '0.3s, 1s');
  assert.equal(a.transitionDelay, '0.05s, 0s');
  assert.equal(a.transitionTimingFunction, 'ease-in, ease');
  assert.match(a.transition, /opacity/);
  assert.match(a.transition, /transform 1s/);

  const b = win.getComputedStyle(doc.getElementById('y'));
  assert.equal(b.transitionProperty, 'width, height');
  assert.equal(b.transitionDuration, '0.2s, 0.4s');
  assert.equal(b.getPropertyValue('transition-duration'), '0.2s, 0.4s');
  host.dispose();
});

test('M903: transform computed matrix, none fallback and multi-function composition', () => {
  const doc = docWith(
    '<html><head><style>'
    + '.a { transform: translateX(10px) scale(2); }'
    + '.b { transform: none; }'
    + '.c { transform: rotate(90deg); }'
    + '</style></head><body><div class="a" id="x"></div><div class="b" id="y"></div><div class="c" id="z"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;
  assert.equal(win.getComputedStyle(doc.getElementById('x')).transform, 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(win.getComputedStyle(doc.getElementById('y')).transform, 'none');
  const rot = win.getComputedStyle(doc.getElementById('z')).transform;
  const nums = rot.match(/-?[\d.]+/g).map(Number);
  assert.equal(nums.length, 6);
  assert.ok(Math.abs(nums[0]) < 1e-9, `rotate a ~ 0, got ${nums[0]}`);
  assert.ok(Math.abs(nums[1] - 1) < 1e-9, `rotate b ~ 1, got ${nums[1]}`);
  assert.ok(Math.abs(nums[2] + 1) < 1e-9, `rotate c ~ -1, got ${nums[2]}`);
  assert.ok(Math.abs(nums[3]) < 1e-9, `rotate d ~ 0, got ${nums[3]}`);
  host.dispose();
});

test('M903: custom properties resolve var() chains and inline overrides win over stylesheet values', () => {
  const doc = docWith(
    '<html><head><style>'
    + ':root { --gap: 2em; --c: #00f; --chain: var(--gap); }'
    + '.a { width: var(--gap); color: var(--c); }'
    + '</style></head><body><div class="a" id="x" style="--gap: 9px"></div><div class="a" id="y"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;

  const x = win.getComputedStyle(doc.getElementById('x'));
  assert.equal(x.getPropertyValue('--gap'), '9px');
  assert.equal(x.getPropertyValue('--c'), '#00f');
  assert.equal(x.width, '9px');
  assert.equal(x.color, 'rgb(0, 0, 255)');

  const y = win.getComputedStyle(doc.getElementById('y'));
  assert.equal(y.getPropertyValue('--gap'), '2em');
  assert.equal(y.getPropertyValue('--chain'), '2em');
  assert.equal(y.width, '32px');
  assert.equal(y.getPropertyValue('--missing'), '');
  host.dispose();
});

test('M903: resolved lengths cover em, rem, vw, vh, calc and percentages', () => {
  const doc = docWith(
    '<html><head><style>'
    + ':root { font-size: 20px; }'
    + '.a { font-size: 10px; width: 2em; height: 3rem; margin-top: 50vw; padding-left: 10vh; top: calc(10px + 5px); left: 25%; }'
    + '</style></head><body><div class="a" id="x"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 }, styleResolver: resolverFromDoc(doc) });
  const s = host.window.getComputedStyle(doc.getElementById('x'));
  assert.equal(s.fontSize, '10px');
  // air-style re-bases `em` box lengths to the parent font size (resolver
  // UNIT ruling), so 2em under a 20px root via the element's own 10px
  // context still resolves through the parent chain; pin the slot value.
  assert.equal(s.width, '40px');
  assert.equal(s.height, '60px');
  assert.equal(s.marginTop, '400px');
  assert.equal(s.paddingLeft, '60px');
  assert.equal(s.top, '15px');
  assert.equal(s.left, '25%');
  assert.equal(s.getPropertyValue('margin-top'), '400px');

  host.resize({ width: 1000, height: 800, dpr: 1 });
  const resized = host.window.getComputedStyle(doc.getElementById('x'));
  assert.equal(resized.marginTop, '500px');
  assert.equal(resized.paddingLeft, '80px');
  host.dispose();
});

test('M903: snapshot is read-only, frozen at call time and refreshes on re-poll', () => {
  const doc = docWith('<html><body><div id="x" style="animation: spin 1s"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  const first = win.getComputedStyle(el);
  assert.equal(first.animationName, 'spin');
  first.animationName = 'hacked';
  first.setProperty?.('animation-name', 'hacked');
  assert.equal(first.animationName, 'spin');
  assert.equal(first.getPropertyPriority('animation-name'), '');

  el.style.animationName = 'fade';
  el.style.animationDuration = '2s';
  assert.equal(first.animationName, 'spin', 'already-returned snapshot stays frozen');
  const second = win.getComputedStyle(el);
  assert.equal(second.animationName, 'fade');
  assert.equal(second.animationDuration, '2s');
  assert.notEqual(first, second);
  host.dispose();
});

test('M903: pseudo-element queries resolve pseudo rules and fall back to inherited values', () => {
  const doc = docWith(
    '<html><head><style>'
    + '.a { color: rgb(255, 0, 0); }'
    + '.a::before { content: "x"; animation-name: glow; animation-duration: .5s; }'
    + '</style></head><body><div class="a" id="x"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;
  const el = doc.getElementById('x');

  const before = win.getComputedStyle(el, '::before');
  assert.equal(before.animationName, 'glow');
  assert.equal(before.animationDuration, '0.5s');
  assert.equal(before.color, 'rgb(255, 0, 0)');

  const after = win.getComputedStyle(el, '::after');
  assert.equal(after.animationName, 'none');
  assert.equal(after.color, 'rgb(255, 0, 0)');

  assert.throws(() => win.getComputedStyle(el, 'not a pseudo'), TypeError);
  assert.throws(() => win.getComputedStyle(null), TypeError);
  assert.throws(() => win.getComputedStyle(doc.createTextNode('t')), TypeError);
  host.dispose();
});

test('M903: injected host style getter hook wins and borrowed resolver mode never replaces rules', () => {
  const calls = [];
  const fake = { color: 'rgb(1, 2, 3)', getPropertyValue: () => 'rgb(1, 2, 3)' };
  const docA = docWith('<html><body><div id="x"></div></body></html>');
  const hooked = createAirWebHost({
    doc: docA,
    viewport: VIEWPORT,
    getComputedStyle: (element, pseudo) => {
      calls.push([element && element.getAttribute('id'), pseudo || null]);
      return fake;
    },
  });
  assert.equal(hooked.window.getComputedStyle(docA.getElementById('x')), fake);
  assert.deepEqual(calls, [['x', null]]);
  hooked.dispose();

  const borrowed = makeResolver(['.card { animation: spin 3s; }']);
  const rulesBefore = borrowed.kernelFacade.rules.ruleCount;
  const docB = docWith('<html><body><div class="card" id="y"></div></body></html>');
  const host = createAirWebHost({ doc: docB, viewport: VIEWPORT, styleResolver: borrowed });
  const s = host.window.getComputedStyle(docB.getElementById('y'));
  assert.equal(s.animationName, 'spin');
  assert.equal(s.animationDuration, '3s');
  assert.equal(borrowed.kernelFacade.rules.ruleCount, rulesBefore, 'borrowed resolver rule set is never replaced');
  host.dispose();
});

test('M903: attachStyleResolver late-binds the single borrowed resolver on the same live node', () => {
  const liveDoc = docWith('<html><body><div class="card" id="live"></div></body></html>');
  const resolver = makeResolver(['.card { transition: width .4s; }']);
  const liveEl = liveDoc.getElementById('live');

  const host = createAirWebHost({ doc: liveDoc, viewport: VIEWPORT });
  assert.equal(host.window.getComputedStyle(liveEl).transitionProperty, 'all');

  const attached = host.attachStyleResolver(resolver);
  assert.equal(attached, true);
  const s = host.window.getComputedStyle(liveEl);
  assert.equal(s.transitionProperty, 'width');
  assert.equal(s.transitionDuration, '0.4s');
  const liveRow = resolver.getStyleRecordV2(liveEl);
  assert.ok(liveRow instanceof Uint32Array && liveRow.length === 128, 'kernel v2 row resolves on the live node');

  // Single-tree service: no node-mapper surface exists and resolution stays
  // on the live node resolver.
  assert.equal('setNodeMapper' in host.computedStyleService, false);
  const remapped = host.window.getComputedStyle(liveEl);
  assert.equal(remapped.transitionProperty, 'width', 'resolution stays on the same node resolver');

  host.detachStyleResolver();
  const detached = host.window.getComputedStyle(liveEl);
  assert.equal(detached.transitionProperty, 'all');
  host.dispose();
});

test('M903: service-direct API resolves through the borrowed resolver and snapshot enumeration surface', () => {
  const doc = docWith('<html><body><div id="x"></div></body></html>');
  const resolver = makeResolver(['#x { animation-name: one; }']);
  const rulesBefore = resolver.kernelFacade.rules.ruleCount;
  const service = createComputedStyleService({
    doc,
    getViewport: () => ({ width: 400, height: 300 }),
    resolver,
  });
  const el = doc.getElementById('x');
  const first = service.getComputedStyle(el);
  assert.equal(first.animationName, 'one');
  assert.equal(first.length > 0, true);
  assert.equal(first.item(0), 'display');
  assert.ok('animationName' in first);
  assert.ok('animation-name' in first);
  assert.ok('width' in first);
  assert.equal(first.unknownProp, undefined);
  assert.equal(first.getPropertyValue('unknown-prop'), '');
  assert.match(first.cssText, /animation-name: one/);
  assert.deepEqual(Object.keys(first).includes('animationName'), true);

  // Retired rule-list mutators are removed: the owner resolver is the only
  // rule source and the service never builds a second cascade.
  assert.equal('setCssTexts' in service, false);
  assert.equal('setLinkedStylesheets' in service, false);
  assert.equal('refresh' in service, false);
  assert.equal('owned' in service, false);
  assert.equal(service.getComputedStyle(el).animationName, 'one');
  assert.equal(resolver.kernelFacade.rules.ruleCount, rulesBefore, 'borrowed rule count unchanged');
  assert.equal(service.getResolver(), resolver);

  // The single owner resolver updates its own rules; the next poll reflects them.
  resolver.setRules(compileCssTextsToRules(['#x { animation-name: two; transition-property: opacity; }']).rules);
  const second = service.getComputedStyle(el);
  assert.equal(second.animationName, 'two');
  assert.equal(second.transitionProperty, 'opacity');
  assert.equal(first.animationName, 'one', 'prior snapshot stays frozen');
  service.dispose();
});

test('M903 P2-b: lone animation-name none serializes shorthand as empty string', () => {
  const doc = docWith(
    '<html><head><style>'
    + ':root { --Foo: 7px; }'
    + '.spin { animation: spin 1s; }'
    + '</style></head><body>'
    + '<div id="noneInline" style="animation-name: none"></div>'
    + '<div id="noneList" style="animation-name: none, none"></div>'
    + '<div id="iterOnly" style="animation-name: none; animation-iteration-count: 2"></div>'
    + '<div id="transAll" style="transition-property: all; transition-duration: 0s"></div>'
    + '<div id="transNone" style="transition-property: none"></div>'
    + '<div class="spin" id="restart"></div>'
    + '</body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;

  const noneInline = win.getComputedStyle(doc.getElementById('noneInline'));
  assert.equal(noneInline.animationName, 'none');
  assert.equal(noneInline.animation, '');

  const noneList = win.getComputedStyle(doc.getElementById('noneList'));
  assert.equal(noneList.animationName, 'none, none');
  assert.equal(noneList.animation, '');

  const iterOnly = win.getComputedStyle(doc.getElementById('iterOnly'));
  assert.equal(iterOnly.animationName, 'none');
  assert.equal(iterOnly.animationIterationCount, '2');
  assert.notEqual(iterOnly.animation, '');

  const transAll = win.getComputedStyle(doc.getElementById('transAll'));
  assert.equal(transAll.transitionProperty, 'all');
  assert.equal(transAll.transition, '');

  const transNone = win.getComputedStyle(doc.getElementById('transNone'));
  assert.equal(transNone.transitionProperty, 'none');
  assert.equal(transNone.transition, 'none');

  const restartEl = doc.getElementById('restart');
  const running = win.getComputedStyle(restartEl);
  assert.equal(running.animationName, 'spin');
  assert.notEqual(running.animation, '');
  restartEl.style.animationName = 'none';
  restartEl.style.animationDuration = '0s';
  const stopped = win.getComputedStyle(restartEl);
  assert.equal(stopped.animationName, 'none');
  assert.equal(stopped.animation, '');
  restartEl.style.animationName = 'spin';
  restartEl.style.animationDuration = '1s';
  const resumed = win.getComputedStyle(restartEl);
  assert.equal(resumed.animationName, 'spin');
  assert.notEqual(resumed.animation, '');
  host.dispose();
});

test('M903 P2-c: all-caps property tokens resolve while custom properties stay case-sensitive', () => {
  const doc = docWith(
    '<html><head><style>'
    + ':root { --Foo: 7px; }'
    + '.spin { animation: spin 1s; }'
    + '</style></head><body><div class="spin" id="x"></div></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: VIEWPORT, styleResolver: resolverFromDoc(doc) });
  const win = host.window;
  const s = win.getComputedStyle(doc.getElementById('x'));

  assert.equal(s.getPropertyValue('ANIMATIONNAME'), 'spin');
  assert.equal(s.getPropertyValue('AnimationName'), 'spin');
  assert.equal(s.getPropertyValue('Animation-Name'), 'spin');
  assert.equal(s.getPropertyValue('BACKGROUND_COLOR'), s.getPropertyValue('background-color'));
  assert.equal(s.getPropertyValue('BACKGROUND-COLOR'), s.getPropertyValue('background-color'));
  assert.equal(s.getPropertyValue('Z_INDEX'), s.getPropertyValue('z-index'));
  assert.equal(s.getPropertyValue('Z-INDEX'), s.getPropertyValue('z-index'));
  assert.equal(s.getPropertyValue('COLOR'), s.getPropertyValue('color'));
  assert.equal(s.ANIMATIONNAME, undefined, 'direct all-caps IDL read stays undefined');
  assert.equal('ANIMATIONNAME' in s, false);

  assert.equal(s.getPropertyValue('--Foo'), '7px');
  assert.equal(s.getPropertyValue('--foo'), '');
  assert.equal(s.getPropertyValue('--FOO'), '');
  host.dispose();
});
