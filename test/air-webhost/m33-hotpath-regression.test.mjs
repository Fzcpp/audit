/**
 * M33 hot-path regressions for the virtual window/document shim.
 *
 * Each test is a mutation-sensitive pin for one optimization in this batch:
 * - storage.mjs: builtin names resolved by an allocation-free switch and
 *   named reads by a single map.get (stored '' stays distinct from missing;
 *   builtin names keep winning over stored keys of the same name).
 * - console.mjs: format specifiers recognized through a shared Set.
 * - computed-style.mjs: slot key lists are frozen module constants (no
 *   per-call Object.keys), snapshot traps resolve camel names through the
 *   shared known-property table, ownKeys serves a precomputed copy, and
 *   numeric index reads use a digit scan instead of a RegExp.
 * - events.mjs: ordinary dispatches allocate no replay Map, tracked
 *   lifecycle dispatches still replay correctly, removal/re-add and
 *   added-during-dispatch semantics are unchanged, and the lifecycle type
 *   set is built once at module scope.
 *
 * The hot loops are also exercised at volume so a guard that only works
 * for the first few calls cannot pass silently.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createMemoryStorage } from '../../src/air-webhost/storage.mjs';
import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { formatConsoleArgs } from '../../src/air-webhost/console.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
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

function kernelResolver(cssTexts) {
  const compiled = compileCssTextsToRules(Array.isArray(cssTexts) ? cssTexts : [cssTexts]);
  const harness = createKernelTestHarness(compiled.rules);
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : { width: 800, height: 600 },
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

test('M33 storage: stored empty string stays distinct from a missing key on every hot path', () => {
  const s = createMemoryStorage();
  s.setItem('present', '');
  assert.equal(s.getItem('present'), '');
  assert.equal(s.present, '');
  assert.equal('present' in s, true);
  assert.equal(s.getItem('missing'), null);
  assert.equal(s.missing, undefined);
  assert.equal('missing' in s, false);
  assert.equal(s.length, 1);
  assert.equal(s.key(0), 'present');
  // Mutating one entry must not disturb the other reads.
  s.setItem('missing', 'now-present');
  assert.equal(s.missing, 'now-present');
  assert.equal('missing' in s, true);
  s.removeItem('present');
  assert.equal(s.present, undefined);
  assert.equal(s.getItem('present'), null);
});

test('M33 storage: all six builtin names keep winning over stored keys of the same name', () => {
  const s = createMemoryStorage();
  for (const name of ['length', 'key', 'getItem', 'setItem', 'removeItem', 'clear']) {
    s.setItem(name, `stored-${name}`);
  }
  assert.equal(s.length, 6);
  assert.equal(typeof s.key, 'function');
  assert.equal(typeof s.getItem, 'function');
  assert.equal(typeof s.setItem, 'function');
  assert.equal(typeof s.removeItem, 'function');
  assert.equal(typeof s.clear, 'function');
  assert.equal(s.getItem('length'), 'stored-length');
  assert.equal(s.key(2), 'getItem');
  // Named access to a non-builtin name still resolves to the store.
  s.custom = 'v';
  assert.equal(s.custom, 'v');
  assert.equal(s.getItem('custom'), 'v');
});

test('M33 storage: hot loop of mixed reads stays exact', () => {
  const s = createMemoryStorage({ a: '1', b: '2', empty: '' });
  for (let i = 0; i < 20000; i += 1) {
    assert.equal(s.getItem('a'), '1');
    assert.equal(s.b, '2');
    assert.equal(s.empty, '');
    assert.equal(s.absent, undefined);
    assert.equal('empty' in s, true);
  }
});

test('M33 console: every format specifier and the literal-percent path stay exact', () => {
  assert.equal(formatConsoleArgs(['%s=%d', 'hp', 7]), 'hp=7');
  assert.equal(formatConsoleArgs(['%i|%f', 3.9, 2.5]), '3|2.5');
  assert.equal(formatConsoleArgs(['%o %O', { a: 1 }, [1, 2]]), '{ a: 1 } [1, 2]');
  assert.equal(formatConsoleArgs(['%j', { a: 1 }]), '{"a":1}');
  // %c consumes (and discards) its argument; nothing is appended for it.
  assert.equal(formatConsoleArgs(['%c styled', 'ignored-c-arg']), ' styled');
  assert.equal(formatConsoleArgs(['100%% sure']), '100% sure');
  assert.equal(formatConsoleArgs(['%s missing']), '%s missing');
  assert.equal(formatConsoleArgs(['plain', 42, null]), 'plain 42 null');
  assert.equal(formatConsoleArgs([42, 'x']), '42 x');
  // Unknown specifiers stay literal and do not consume an argument.
  assert.equal(formatConsoleArgs(['%x %s', 'v']), '%x v');
});

test('M33 computed style: camel, kebab, custom and numeric reads all resolve through the snapshot', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; --brand: blue; margin-top: 4px; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  const style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(255, 0, 0)');
  assert.equal(style.getPropertyValue('color'), 'rgb(255, 0, 0)');
  assert.equal(style.getPropertyValue('margin-top'), '4px');
  assert.equal(style.marginTop, '4px');
  assert.equal(style['--brand'], 'blue');
  assert.equal(style.getPropertyValue('--brand'), 'blue');
  assert.equal(style.getPropertyValue('--missing'), '');
  assert.equal(style.length > 0, true);
  assert.equal(style[0], 'display');
  assert.equal(style.item(0), 'display');
  assert.equal('color' in style, true);
  assert.equal('marginTop' in style, true);
  assert.equal('--brand' in style, true);
  assert.equal('--missing' in style, false);
  const keys = Object.keys(style);
  assert.equal(keys.includes('color'), true);
  assert.equal(keys.includes('marginTop'), true);
  assert.equal(keys.includes('--brand'), true);
  // ownKeys answers are copies: mutating one must not corrupt the next.
  keys.push('bogus');
  assert.equal(Object.keys(style).includes('bogus'), false);
  const desc = Object.getOwnPropertyDescriptor(style, 'color');
  assert.equal(desc.value, 'rgb(255, 0, 0)');
  assert.equal(desc.enumerable, true);
});

test('M33 computed style: repeated snapshots over the same element stay identical', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['span { display: inline; width: 10px; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('span');
  doc.documentElement.appendChild(el);
  for (let i = 0; i < 500; i += 1) {
    const style = service.getComputedStyle(el);
    assert.equal(style.display, 'inline');
    assert.equal(style.width, '10px');
    assert.equal(style.getPropertyValue('width'), '10px');
  }
});

test('M33 events: ordinary dispatch still delivers listeners and the on* slot in registration order', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc });
  const win = host.window;
  const order = [];
  win.addEventListener('click', () => order.push('a'));
  win.addEventListener('click', () => order.push('b'));
  win.onclick = () => order.push('handler');
  win.addEventListener('click', () => order.push('c'));
  const event = new win.Event('click');
  assert.equal(win.dispatchEvent(event), true);
  assert.deepEqual(order, ['a', 'b', 'handler', 'c']);
  // Second dispatch: same order, handler slot still single.
  order.length = 0;
  win.dispatchEvent(new win.Event('click'));
  assert.deepEqual(order, ['a', 'b', 'handler', 'c']);
});

test('M33 events: listener added during dispatch does not fire until the next dispatch', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc });
  const win = host.window;
  let late = 0;
  const cbLate = () => { late += 1; };
  win.addEventListener('tick', () => { win.addEventListener('tick', cbLate); });
  win.dispatchEvent(new win.Event('tick'));
  assert.equal(late, 0);
  win.dispatchEvent(new win.Event('tick'));
  assert.equal(late, 1);
});

test('M33 events: remove-then-re-add during dispatch does not fire the re-added record this dispatch', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc });
  const win = host.window;
  let calls = 0;
  let armed = true;
  const cb = () => { calls += 1; };
  win.addEventListener('tick', () => {
    if (!armed) return;
    armed = false;
    win.removeEventListener('tick', cb, false);
    win.addEventListener('tick', cb, false);
  });
  win.addEventListener('tick', cb);
  win.dispatchEvent(new win.Event('tick'));
  assert.equal(calls, 0);
  win.dispatchEvent(new win.Event('tick'));
  assert.equal(calls, 1);
});

test('M33 events: host resize still fires onresize exactly once per change', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({
    doc,
    viewport: { width: 800, height: 600, dpr: 2 },
  });
  let resizes = 0;
  let viaHandler = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  host.window.onresize = () => { viaHandler += 1; };
  host.resize({ width: 800, height: 600, dpr: 2 });
  assert.equal(resizes, 0);
  assert.equal(viaHandler, 0);
  host.resize({ width: 801, height: 600, dpr: 2 });
  assert.equal(resizes, 1);
  assert.equal(viaHandler, 1);
  host.resize({ width: 802, height: 600, dpr: 2 });
  assert.equal(resizes, 2);
  assert.equal(viaHandler, 2);
});

test('M33 events: hot dispatch loop stays exact', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc });
  const win = host.window;
  let count = 0;
  win.addEventListener('frame', () => { count += 1; });
  win.addEventListener('frame', () => { count += 1; });
  for (let i = 0; i < 20000; i += 1) win.dispatchEvent(new win.Event('frame'));
  assert.equal(count, 40000);
});
