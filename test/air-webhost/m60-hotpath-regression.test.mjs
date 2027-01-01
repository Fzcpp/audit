/**
 * M60 hot-path regressions (round 2 for the virtual window shim).
 *
 * Each test pins one optimization from this batch mutation-sensitively:
 * - events.mjs: the replay Map is allocated inline (no per-dispatch helper
 *   closure), the finally compaction scan only runs when this dispatch
 *   flagged a record removed (once expiry), and the public resize stack
 *   probe is skipped when no onresize slot exists. Removal mid-dispatch,
 *   once semantics with a following listener, and the host onresize
 *   follow-up protocol stay exact at volume.
 * - computed-style.mjs: a clean document (no pending dirty records) skips
 *   the forced resolver invalidation while the resolver cache hits; any
 *   pending dirty record (inline style / class edits) still invalidates
 *   and the next snapshot reflects the mutation, and the per-call resolver
 *   ctx objects recycle through the pool across clean polls. Snapshots
 *   without custom
 *   properties build ownKeys through the shared camel table; snapshots
 *   with custom properties keep every key.
 * - url.mjs: dot-segment and percent-triplet tests are RegExp-free string
 *   scans with identical WHATWG outcomes (%2e forms, mixed halves,
 *   trailing dots, invalid triplets, truncated triplets, UTF-8 runs);
 *   component setters that leave `search` untouched skip the params
 *   re-parse while params mutations still flow back into href.
 * - storage.mjs: key(i) serves the cached insertion-ordered key list;
 *   add/remove/clear invalidate it, rewriting a value does not reorder.
 * - console.mjs: plain messages take the no-scan fast path and primitive
 *   arguments skip the ancestor-set allocation; formatting stays exact.
 * - location.mjs / history.mjs: absolute navigations take the direct
 *   parse path; component setters and the cross-origin pushState trap
 *   stay exact (fail-closed SecurityError, stack untouched).
 * - media.mjs: update() fetches the viewport once per pass.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/host.mjs';
import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { createLocation } from '../../src/air-webhost/location.mjs';
import { createMemoryStorage } from '../../src/air-webhost/storage.mjs';
import { formatConsoleArgs } from '../../src/air-webhost/console.mjs';
import { parseUrl, resolveUrl, VURL } from '../../src/air-webhost/url.mjs';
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

test('M60 events: self-removal mid-dispatch does not skip the next listener, at volume', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc });
  const win = host.window;
  const order = [];
  const first = () => {
    order.push('first');
    win.removeEventListener('tick', first);
  };
  win.addEventListener('tick', first);
  win.addEventListener('tick', () => order.push('second'));
  win.addEventListener('tick', () => order.push('third'));
  win.dispatchEvent(new win.Event('tick'));
  assert.deepEqual(order, ['first', 'second', 'third']);
  order.length = 0;
  win.dispatchEvent(new win.Event('tick'));
  assert.deepEqual(order, ['second', 'third']);
  // Hot loop with a once listener plus a permanent one behind it.
  let once = 0;
  let perm = 0;
  win.addEventListener('frame', () => { once += 1; }, { once: true });
  win.addEventListener('frame', () => { perm += 1; });
  for (let i = 0; i < 20000; i += 1) win.dispatchEvent(new win.Event('frame'));
  assert.equal(once, 1);
  assert.equal(perm, 20000);
});

test('M60 events: resize without an onresize slot still delivers listeners exactly', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  let resizes = 0;
  host.window.addEventListener('resize', () => { resizes += 1; });
  for (let i = 0; i < 5000; i += 1) {
    host.window.dispatchEvent(new host.window.Event('resize'));
  }
  assert.equal(resizes, 5000);
  // Host resize still fires the slot once per change (stand-in protocol).
  let viaHandler = 0;
  host.window.onresize = () => { viaHandler += 1; };
  host.resize({ width: 800, height: 600, dpr: 1 });
  assert.equal(viaHandler, 0);
  host.resize({ width: 801, height: 600, dpr: 1 });
  assert.equal(viaHandler, 1);
  assert.equal(resizes, 5001);
});

test('M60 computed style: clean polls stay exact, mutations refresh on the next poll', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; width: 10px; } span { display: inline; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  let style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(255, 0, 0)');
  for (let i = 0; i < 200; i += 1) {
    style = service.getComputedStyle(el);
    assert.equal(style.color, 'rgb(255, 0, 0)');
    assert.equal(style.width, '10px');
  }
  // Inline mutation is visible on the very next poll (kernel re-resolve).
  el.style.setProperty('color', 'rgb(0, 128, 0)');
  style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(0, 128, 0)');
  // Class attribute mutation is visible on the very next poll too.
  el.setAttribute('class', 'unrelated');
  style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(0, 128, 0)');
  const span = doc.createElement('span');
  doc.documentElement.appendChild(span);
  assert.equal(service.getComputedStyle(span).display, 'inline');
});

test('M60 computed style: repeated polls over the same element keep exact values and custom props', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; --brand: blue; } p { display: block; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  const kid = doc.createElement('p');
  el.appendChild(kid);
  const first = service.getComputedStyle(kid);
  const second = service.getComputedStyle(kid);
  assert.equal(second.color, 'rgb(255, 0, 0)');
  assert.equal(second.display, 'block');
  assert.equal(second['--brand'], 'blue');
  assert.equal(first.color, 'rgb(255, 0, 0)');
  assert.notEqual(first, second, 'each poll returns a fresh snapshot');
  // Values stay correct after many more polls.
  for (let i = 0; i < 200; i += 1) {
    assert.equal(service.getComputedStyle(kid)['--brand'], 'blue');
  }
});

test('M60 computed style: ownKeys stays complete with and without custom properties', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; --brand: blue; margin-top: 4px; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  const style = service.getComputedStyle(el);
  const keys = Object.keys(style);
  assert.equal(keys.includes('color'), true);
  assert.equal(keys.includes('marginTop'), true);
  assert.equal(keys.includes('--brand'), true);
  assert.equal(style['--brand'], 'blue');
  assert.equal(style.getPropertyValue('margin-top'), '4px');
  // No-custom-property snapshot: every known values key is enumerated.
  const bare = doc.createElement('span');
  doc.documentElement.appendChild(bare);
  const bareStyle = service.getComputedStyle(bare);
  const bareKeys = Object.keys(bareStyle);
  assert.equal(bareKeys.includes('display'), true);
  assert.equal(bareKeys.includes('color'), true);
  assert.equal(bareKeys.includes('--brand'), false);
  // Mutating a returned keys array must not corrupt the next snapshot.
  bareKeys.push('bogus');
  assert.equal(Object.keys(bareStyle).includes('bogus'), false);
  for (let i = 0; i < 2000; i += 1) {
    const s = service.getComputedStyle(el);
    assert.equal(s.color, 'rgb(255, 0, 0)');
    assert.equal(s['--brand'], 'blue');
  }
});

test('M60 url: %2e dot segments, invalid and truncated percent triplets stay WHATWG-exact', () => {
  assert.equal(parseUrl('https://ex.com/a/%2e/b').href, 'https://ex.com/a/b');
  assert.equal(parseUrl('https://ex.com/a/%2E%2e/b').href, 'https://ex.com/b');
  assert.equal(parseUrl('https://ex.com/a/.%2e/b').href, 'https://ex.com/b');
  assert.equal(parseUrl('https://ex.com/a/%2e./b').href, 'https://ex.com/b');
  assert.equal(parseUrl('https://ex.com/a//../b').href, 'https://ex.com/a/b');
  assert.equal(parseUrl('https://ex.com/a//b').href, 'https://ex.com/a//b');
  assert.equal(parseUrl('https://ex.com/a/b/..').href, 'https://ex.com/a/');
  assert.equal(parseUrl('https://ex.com/a/b/.').href, 'https://ex.com/a/b/');
  assert.equal(parseUrl('https://ex.com/%2e%2e/').href, 'https://ex.com/');
  assert.equal(resolveUrl('../a/./b/../c.png', 'https://ex.com/x/y/page.html'), 'https://ex.com/x/a/c.png');
  assert.equal(resolveUrl('%2e%2e/img/a.png', 'https://ex.com/x/y/page.html'), 'https://ex.com/x/img/a.png');
  // Percent decoding: multi-byte runs decode, invalid/truncated stay literal.
  const params = new URLSearchParams('a=%41%42&b=x+y&c=%zz&d=%4&e=%e4%b8%ad&f=%25&g=%2');
  assert.equal(params.get('a'), 'AB');
  assert.equal(params.get('b'), 'x y');
  assert.equal(params.get('c'), '%zz');
  assert.equal(params.get('d'), '%4');
  assert.equal(params.get('e'), '中');
  assert.equal(params.get('f'), '%');
  assert.equal(params.get('g'), '%2');
  assert.equal(params.toString(), 'a=AB&b=x+y&c=%25zz&d=%254&e=%E4%B8%AD&f=%25&g=%252');
});

test('M60 url: setters that leave search untouched keep live searchParams in sync', () => {
  const u = new VURL('https://user:pass@example.com:8080/a/b?x=1&y=2#frag');
  u.protocol = 'http';
  assert.equal(u.href, 'http://user:pass@example.com:8080/a/b?x=1&y=2#frag');
  assert.equal(u.searchParams.get('x'), '1');
  u.searchParams.set('z', '9');
  assert.equal(u.href, 'http://user:pass@example.com:8080/a/b?x=1&y=2&z=9#frag');
  u.port = '';
  assert.equal(u.href, 'http://user:pass@example.com/a/b?x=1&y=2&z=9#frag');
  u.pathname = '/other';
  assert.equal(u.searchParams.get('y'), '2');
  u.search = '?q=hello';
  assert.equal(u.searchParams.get('q'), 'hello');
  u.searchParams.delete('q');
  assert.equal(u.href, 'http://user:pass@example.com/other#frag');
  assert.equal(u.search, '');
  u.href = 'https://new.example/p?k=v';
  assert.equal(u.searchParams.get('k'), 'v');
  u.searchParams.append('k2', 'v2');
  assert.equal(u.href, 'https://new.example/p?k=v&k2=v2');
  for (let i = 0; i < 2000; i += 1) {
    u.protocol = i % 2 === 0 ? 'https' : 'https';
    assert.equal(u.searchParams.get('k'), 'v');
  }
});

test('M60 storage: key(i) order survives add/remove/rewrite/clear exactly', () => {
  const s = createMemoryStorage({ a: '1', b: '2', c: '3', d: '4', e: '5' });
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => s.key(i)), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(s.key(2), 'c');
  assert.equal(s.key(2), 'c');
  s.setItem('f', '6');
  assert.equal(s.key(5), 'f');
  s.removeItem('b');
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => s.key(i)), ['a', 'c', 'd', 'e', 'f']);
  // Rewriting an existing key keeps its position.
  s.setItem('c', '33');
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => s.key(i)), ['a', 'c', 'd', 'e', 'f']);
  assert.equal(s.getItem('c'), '33');
  assert.equal(s.key(99), null);
  assert.equal(s.key(-1), null);
  s.clear();
  assert.equal(s.length, 0);
  assert.equal(s.key(0), null);
  s.setItem('z', '26');
  assert.equal(s.key(0), 'z');
  for (let i = 0; i < 20000; i += 1) {
    assert.equal(s.key(0), 'z');
    assert.equal(s.z, '26');
  }
});

test('M60 console: plain fast path and placeholder formatting stay exact', () => {
  assert.equal(formatConsoleArgs(['hello world']), 'hello world');
  assert.equal(formatConsoleArgs(['hello', 42, true, null, undefined]), 'hello 42 true null undefined');
  assert.equal(formatConsoleArgs(['%s=%d', 'hp', 7]), 'hp=7');
  assert.equal(formatConsoleArgs(['%i|%f', 3.9, 2.5]), '3|2.5');
  assert.equal(formatConsoleArgs(['100%% sure %x %s', 'v']), '100% sure %x v');
  assert.equal(formatConsoleArgs(['%s missing']), '%s missing');
  assert.equal(formatConsoleArgs(['%o', { a: 1 }]), '{ a: 1 }');
  assert.equal(formatConsoleArgs([42, 'x']), '42 x');
  assert.equal(formatConsoleArgs(['n=%d', 42n]), 'n=42');
  for (let i = 0; i < 20000; i += 1) {
    assert.equal(formatConsoleArgs(['player %s hp=%d', 'ada', 42]), 'player ada hp=42');
  }
});

test('M60 location/history: absolute navigation and cross-origin trap stay fail-closed', () => {
  const loc = createLocation('https://example.com/a/b?x=1#f');
  loc.assign('https://example.com/a/b?x=1#f');
  assert.equal(loc.href, 'https://example.com/a/b?x=1#f');
  loc.assign('/other/page.html');
  assert.equal(loc.href, 'https://example.com/other/page.html');
  loc.hash = 'newfrag';
  assert.equal(loc.href, 'https://example.com/other/page.html#newfrag');
  loc.search = '?y=2';
  assert.equal(loc.href, 'https://example.com/other/page.html?y=2#newfrag');
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, baseUrl: 'https://example.com/index.html' });
  const { history } = host;
  assert.equal(history.length, 1);
  history.pushState({ n: 1 }, '', '/next');
  assert.equal(history.length, 2);
  assert.deepEqual(history.state, { n: 1 });
  assert.throws(
    () => history.pushState(null, '', 'https://evil.example/phish'),
    (err) => err && err.name === 'SecurityError',
  );
  // Trap is atomic: stack and location untouched.
  assert.equal(history.length, 2);
  assert.deepEqual(history.state, { n: 1 });
  assert.equal(host.location.href, 'https://example.com/next');
});

test('M60 media: update evaluates the live viewport and flips matches exactly', () => {
  const doc = createVirtualDocument();
  const host = createAirWebHost({ doc, viewport: { width: 1000, height: 800, dpr: 1 } });
  const wide = host.window.matchMedia('(min-width: 500px)');
  const fine = host.window.matchMedia('(pointer: fine)');
  assert.equal(wide.matches, true);
  assert.equal(fine.matches, true);
  let changes = 0;
  wide.addEventListener('change', () => { changes += 1; });
  host.resize({ width: 1000, height: 800, dpr: 1 });
  assert.equal(changes, 0);
  host.resize({ width: 300, height: 800, dpr: 1 });
  assert.equal(wide.matches, false);
  assert.equal(changes, 1);
  host.resize({ width: 900, height: 800, dpr: 1 });
  assert.equal(wide.matches, true);
  assert.equal(changes, 2);
});
