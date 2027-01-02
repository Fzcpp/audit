// HOSTSESSOPT (M1099): guard tests for host.mjs lazy createHostKernelSession
// lifecycle and getComputedStyle parity against the pinned BASE_SHA module.
//
// Session reuse and lazy supplier lifecycle against the pinned BASE_SHA module:
// - getHostDocumentResolver() returns the cached hostDocumentResolver without
//   checking kernelFacade.disposed, and pollSuppliedResolver() re-polls the lazy
//   supplier on every resolve. A non-null supplier can later return null and
//   switch back to the host-owned resolver, and handle.attachStyleResolver /
//   detachStyleResolver also switch resolvers back to it. Under ADR-037 a
//   throwing supplier fails closed (throws) instead of falling back.
// - Disposing the fallback session on supplier takeover without rebuilding
//   makes that switch-back throw STYLE_KERNEL_RESOLVER_DISPOSED; rebuilding it
//   would open a second kernel session and register the APR1 rules twice,
//   violating the green pin in host-owned-computed-style.test.mjs
//   ("host-owned kernel session reused after switch-back", sessionNew === 1).
// - There is no irreversible "never fall back" point in host.mjs for lazy
//   suppliers, so eager release is not equivalent. These tests pin the current
//   behavior by running real host getComputedStyle calls on both the working
//   host.mjs and the BASE_SHA host.mjs module and deep-comparing results,
//   resolver identities, and kernel session counters.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as liveHostModule from '../../src/air-webhost/host.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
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
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';

const BASE_SHA = 'f0de0f5b400dc4c7ca6e61c2d49ce8812af4d413';
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOST_MODULE_URL = new URL('../../src/air-webhost/host.mjs', import.meta.url);
const BASELINE_VIRTUAL_URL = new URL(
  `./__baseline_host_${BASE_SHA}.mjs`,
  HOST_MODULE_URL,
).href;
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

let baselineHostModule = null;
let providersCaptured = false;
let priorInlineProvider = null;
let priorValueProvider = null;
let sharedCoreExports = null;

before(async () => {
  const baselineSource = execFileSync(
    'git',
    ['show', `${BASE_SHA}:src/air-webhost/host.mjs`],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  assert.ok(baselineSource.length > 10000, 'baseline host.mjs source loaded from BASE_SHA');
  assert.ok(baselineSource.includes('export function createAirWebHost'));
  assert.equal(baselineSource.includes('\r'), false, 'baseline host.mjs is LF only');

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === BASELINE_VIRTUAL_URL || specifier === BASELINE_VIRTUAL_URL.slice(0, -4)) {
        return { url: BASELINE_VIRTUAL_URL, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === BASELINE_VIRTUAL_URL) {
        return { format: 'module', source: baselineSource, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    baselineHostModule = await import(pathToFileURL(fileURLToPath(BASELINE_VIRTUAL_URL)).href);
  } finally {
    hooks.deregister();
  }
  assert.equal(typeof baselineHostModule.createAirWebHost, 'function');

  sharedCoreExports = instantiateRawCore();
  priorInlineProvider = getInlineCoreAdapterProvider();
  priorValueProvider = getValueCoreAdapterProvider();
  providersCaptured = true;
  setInlineCoreAdapterProvider(createInlineCoreAdapter({
    exports: sharedCoreExports,
    memory: sharedCoreExports.memory,
  }));
  setValueCoreAdapterProvider(createValueCoreAdapter({
    exports: sharedCoreExports,
    memory: sharedCoreExports.memory,
  }));
});

after(() => {
  if (providersCaptured) {
    setInlineCoreAdapterProvider(priorInlineProvider);
    setValueCoreAdapterProvider(priorValueProvider);
  }
});

function instantiateRawCore() {
  const bytes = new Uint8Array(readFileSync(CORE_WASM_URL));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
}

function createSpiedCore() {
  const inst = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
    {},
  );
  const raw = inst.exports;
  const calls = { sessionNew: 0, sessionFree: 0, registerRules: 0, resolve: 0 };
  const spied = {};
  for (const key of Object.keys(raw)) {
    const fn = raw[key];
    if (key === 'air_style_session_new') {
      spied[key] = (...args) => { calls.sessionNew += 1; return fn(...args); };
    } else if (key === 'air_style_session_free') {
      spied[key] = (...args) => { calls.sessionFree += 1; return fn(...args); };
    } else if (key === 'air_style_register_rules') {
      spied[key] = (...args) => { calls.registerRules += 1; return fn(...args); };
    } else if (key === 'air_style_resolve') {
      spied[key] = (...args) => { calls.resolve += 1; return fn(...args); };
    } else {
      spied[key] = fn;
    }
  }
  return { binding: { exports: spied, memory: raw.memory }, calls };
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: null,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

const HOST_RULES = [
  {
    selector: '#x',
    declarations: {
      display: 'flex',
      width: '50px',
      height: '30px',
      color: 'rgb(10, 20, 30)',
      'background-color': 'rgb(1, 2, 3)',
    },
  },
  {
    selector: '#x::before',
    declarations: { content: '"pre"', display: 'block', color: 'rgb(200, 30, 40)' },
  },
  { selector: '.hud', declarations: { display: 'grid', color: 'rgb(200, 100, 50)' } },
  { selector: '.active', declarations: { color: 'rgb(11, 22, 33)' } },
];

const HTML = '<html><head><style>#x { color: rgb(9, 9, 9); }</style></head>'
  + '<body><div id="x"></div><div class="hud"></div><div id="z"></div></body></html>';

function snapshotRecord(snapshot) {
  const entries = {};
  for (const key of Object.keys(snapshot)) entries[key] = snapshot[key];
  return {
    cssText: snapshot.cssText,
    length: snapshot.length,
    display: snapshot.display,
    color: snapshot.color,
    width: snapshot.width,
    height: snapshot.height,
    content: snapshot.content,
    item0: snapshot.item(0),
    priority: snapshot.getPropertyPriority('color'),
    entries,
  };
}

function runQuery(host, element, pseudo) {
  try {
    const snap = pseudo === undefined
      ? host.window.getComputedStyle(element)
      : host.window.getComputedStyle(element, pseudo);
    return { ok: true, snap: snapshotRecord(snap) };
  } catch (err) {
    return {
      ok: false,
      error: {
        name: err && err.name,
        code: err && err.code,
        message: err && err.message,
      },
    };
  }
}

function makeBorrowedView(color, rules = null) {
  const core = createSpiedCore();
  const facade = createStyleKernelResolver({
    ...core.binding,
    precompiledRules: rules || apr1FromRules([
      { selector: '#x', declarations: { display: 'block', color, width: '77px' } },
      { selector: '.hud', declarations: { display: 'flex', color: 'rgb(1, 1, 1)' } },
    ]),
  });
  return { view: createStyleKernelResolverView(facade), facade, calls: core.calls };
}

function assertStepParity(label, liveState, baseState, liveStep, baseStep, mutate) {
  mutate(liveState, 'live');
  mutate(baseState, 'base');
  const liveResult = liveStep(liveState);
  const baseResult = baseStep(baseState);
  assert.deepStrictEqual(liveResult, baseResult, `${label}: query result matches BASE_SHA`);
  assert.deepStrictEqual(liveState.core.calls, baseState.core.calls, `${label}: kernel session/resolve counters match BASE_SHA`);
  return liveResult;
}

function createPair(optionsFactory) {
  const liveCore = createSpiedCore();
  const baseCore = createSpiedCore();
  const liveDoc = buildDocumentFromHtml(HTML);
  const baseDoc = buildDocumentFromHtml(HTML);
  const liveHost = liveHostModule.createAirWebHost({
    doc: liveDoc,
    viewport: VIEWPORT,
    ...optionsFactory(liveCore, 'live'),
  });
  const baseHost = baselineHostModule.createAirWebHost({
    doc: baseDoc,
    viewport: VIEWPORT,
    ...optionsFactory(baseCore, 'base'),
  });
  return {
    live: { host: liveHost, doc: liveDoc, core: liveCore },
    base: { host: baseHost, doc: baseDoc, core: baseCore },
    dispose() {
      liveHost.dispose();
      baseHost.dispose();
    },
  };
}

test('HOSTSESSOPT public export surface and createAirWebHost/getComputedStyle arity match BASE_SHA', () => {
  assert.deepStrictEqual(Object.keys(liveHostModule).sort(), Object.keys(baselineHostModule).sort());
  assert.equal(liveHostModule.createAirWebHost.length, baselineHostModule.createAirWebHost.length);

  const liveSource = readFileSync(HOST_MODULE_URL, 'utf8');
  assert.equal(liveSource.includes('\r'), false, 'host.mjs is LF only');
  assert.equal(/from\s+['"]node:/.test(liveSource), false, 'host.mjs has 0 static node: imports');
  assert.equal(/import\s*\(\s*['"]node:/.test(liveSource), false, 'host.mjs has 0 dynamic node: imports');
  assert.equal(liveSource.includes("'node:"), false, 'host.mjs references no node: string literal');
});

test('HOSTSESSOPT pre-assembly fallback getComputedStyle matches BASE_SHA across live DOM/style mutations and pseudo queries', () => {
  const pair = createPair((core) => ({
    precompiledRules: apr1FromRules(HOST_RULES),
    styleKernelBinding: core.binding,
    getComputedStyleResolver: () => null,
  }));
  try {
    assert.equal(pair.live.core.calls.sessionNew, 0, 'fallback session is lazy');
    const steps = [
      ['initial #x', (s) => runQuery(s.host, s.doc.getElementById('x')), undefined, undefined],
      ['initial #x::before', (s) => runQuery(s.host, s.doc.getElementById('x'), '::before'), undefined, undefined],
      ['hud .hud rule', (s) => runQuery(s.host, s.doc.querySelector('.hud')), undefined, undefined],
      ['z initial', (s) => runQuery(s.host, s.doc.getElementById('z')), undefined, undefined],
      ['activate .active on z', (s) => {
        s.doc.getElementById('z').className = 'active';
        return runQuery(s.host, s.doc.getElementById('z'));
      }, undefined, undefined],
      ['inline color mutation on #x', (s) => {
        s.doc.getElementById('x').style.color = 'rgb(9, 8, 7)';
        return runQuery(s.host, s.doc.getElementById('x'));
      }, undefined, undefined],
      ['pseudo still resolves after inline edit', (s) => runQuery(s.host, s.doc.getElementById('x'), '::before'), undefined, undefined],
      ['resolver identity and session count', (s) => ({
        name: s.host.computedStyleService.getResolver().name,
        disposed: s.host.computedStyleService.getResolver().disposed,
      }), undefined, undefined],
    ];
    let lastQuery = null;
    for (const [label, step] of steps) {
      const result = assertStepParity(label, pair.live, pair.base, step, step, () => {});
      if (result && typeof result.ok === 'boolean') lastQuery = result;
    }
    assert.equal(lastQuery.ok, true);
    assert.deepStrictEqual(
      assertStepParity('final resolver identity', pair.live, pair.base, steps[steps.length - 1][1], steps[steps.length - 1][1], () => {}),
      { name: 'style-kernel-resolver', disposed: false },
    );
    assert.equal(pair.live.core.calls.sessionNew, 1, 'single fallback session reused');
    assert.equal(pair.live.core.calls.registerRules, 1, 'APR1 registered once in fallback session');
    assert.equal(pair.live.core.calls.sessionFree, 0, 'fallback session alive during host lifetime');
  } finally {
    pair.dispose();
  }
  assert.equal(pair.live.core.calls.sessionFree, 1, 'host dispose frees fallback session once');
  assert.equal(pair.base.core.calls.sessionFree, 1);
  pair.live.host.dispose();
  assert.equal(pair.live.core.calls.sessionFree, 1, 'double host dispose does not double-free');
});

test('HOSTSESSOPT lazy supplier takeover, switch-back to null/primitive, throwing supplier fail-closed, and attach/detach without eager session release', () => {
  const liveBorrowed = makeBorrowedView('rgb(200, 10, 10)');
  const baseBorrowed = makeBorrowedView('rgb(200, 10, 10)');
  const attachedLive = makeBorrowedView('rgb(40, 50, 60)');
  const attachedBase = makeBorrowedView('rgb(40, 50, 60)');
  try {
    let liveMode = 'null';
    let baseMode = 'null';
    const modes = {
      null: () => null,
      borrowed: (b) => b.view,
      throwing: () => { throw new Error('supplier boom'); },
      primitive: () => 42,
    };
    const pair = createPair((core, side) => ({
      precompiledRules: apr1FromRules(HOST_RULES),
      styleKernelBinding: core.binding,
      getComputedStyleResolver: () => modes[side === 'live' ? liveMode : baseMode](side === 'live' ? liveBorrowed : baseBorrowed),
    }));
    try {
      const setModes = (m) => {
        liveMode = m;
        baseMode = m;
      };
      const queryX = (s) => runQuery(s.host, s.doc.getElementById('x'));
      const queryHud = (s) => runQuery(s.host, s.doc.querySelector('.hud'));

      const early = assertStepParity('pre-assembly fallback', pair.live, pair.base, queryX, queryX, () => {});
      assert.equal(early.snap.color, 'rgb(10, 20, 30)');
      assert.equal(pair.live.core.calls.sessionNew, 1);

      assertStepParity('supplier takeover', pair.live, pair.base, queryX, queryX, () => setModes('borrowed'));
      assertStepParity('borrowed on .hud', pair.live, pair.base, queryHud, queryHud, () => {});
      assert.equal(pair.live.core.calls.sessionFree, 0, 'fallback session not freed while borrowed view active');

      const afterNull = assertStepParity('switch back to null reuses fallback', pair.live, pair.base, queryX, queryX, () => setModes('null'));
      assert.equal(afterNull.ok, true, `switch-back must succeed, got ${JSON.stringify(afterNull)}`);
      assert.equal(afterNull.snap.color, 'rgb(10, 20, 30)');
      assert.equal(pair.live.core.calls.sessionNew, 1, 'pinned: host-owned kernel session reused after switch-back');

      liveMode = 'throwing';
      const throwingLive = queryX(pair.live);
      assert.equal(throwingLive.ok, false, 'throwing supplier fails closed on live host');
      assert.equal(throwingLive.error.name, 'ComputedStyleError');
      assert.equal(throwingLive.error.code, 'COMPUTED_STYLE_RESOLVER_SUPPLIER_FAILED');
      assert.equal(throwingLive.error.message, 'getComputedStyle resolver supplier failed');
      assert.throws(
        () => pair.live.host.window.getComputedStyle(pair.live.doc.getElementById('x')),
        (err) => err && err.name === 'ComputedStyleError'
          && err.code === 'COMPUTED_STYLE_RESOLVER_SUPPLIER_FAILED'
          && err.cause && /supplier boom/.test(err.cause.message || ''),
      );
      assert.equal(pair.live.core.calls.sessionFree, 0, 'host-owned session not released by supplier failure');
      setModes('borrowed');
      assertStepParity('recover after throwing supplier via borrowed view', pair.live, pair.base, queryX, queryX, () => {});
      assertStepParity('primitive supplier falls back', pair.live, pair.base, queryX, queryX, () => setModes('primitive'));
      assertStepParity('second takeover', pair.live, pair.base, queryX, queryX, () => setModes('borrowed'));

      assertStepParity('attachStyleResolver overrides', pair.live, pair.base, queryX, queryX, (s, side) => {
        const attached = side === 'live' ? attachedLive.view : attachedBase.view;
        assert.equal(s.host.attachStyleResolver(attached), true);
      });
      assertStepParity('attached resolver value', pair.live, pair.base, queryX, queryX, () => {});
      assertStepParity('detachStyleResolver restores', pair.live, pair.base, queryX, queryX, (s) => {
        s.host.detachStyleResolver();
      });
      assertStepParity('detach with supplier null falls back', pair.live, pair.base, queryX, queryX, () => setModes('null'));

      assert.equal(pair.live.core.calls.sessionNew, 1, 'still one host-owned session across all switches');
      assert.equal(pair.live.core.calls.registerRules, 1, 'rules registered once on host session');
      assert.equal(pair.live.core.calls.sessionFree, 0);
    } finally {
      pair.dispose();
    }
    assert.equal(pair.live.core.calls.sessionFree, 1, 'host dispose frees fallback session exactly once');
    assert.equal(pair.base.core.calls.sessionFree, 1);
  } finally {
    liveBorrowed.facade.dispose();
    baseBorrowed.facade.dispose();
    attachedLive.facade.dispose();
    attachedBase.facade.dispose();
  }
});

test('HOSTSESSOPT disposing an active fallback session without clearing cache demonstrates why eager takeover disposal is unsafe', () => {
  const borrowed = makeBorrowedView('rgb(200, 10, 10)');
  try {
    let supplied = null;
    const core = createSpiedCore();
    const doc = buildDocumentFromHtml(HTML);
    const host = liveHostModule.createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: apr1FromRules(HOST_RULES),
      styleKernelBinding: core.binding,
      getComputedStyleResolver: () => supplied,
    });
    try {
      const x = doc.getElementById('x');
      assert.equal(host.window.getComputedStyle(x).color, 'rgb(10, 20, 30)');
      const fallbackBridge = host.computedStyleService.getResolver();
      assert.equal(fallbackBridge.kernelFacade.disposed, false);

      supplied = borrowed.view;
      assert.equal(host.window.getComputedStyle(x).color, 'rgb(200, 10, 10)');
      assert.equal(fallbackBridge.disposed, false, 'baseline keeps fallback facade alive while supplier is active');

      fallbackBridge.kernelFacade.dispose();
      assert.equal(fallbackBridge.kernelFacade.disposed, true);
      assert.equal(core.calls.sessionFree, 1);

      supplied = null;
      assert.throws(
        () => host.window.getComputedStyle(x),
        (err) => err && err.name === 'StyleKernelResolverError'
          && err.code === 'STYLE_KERNEL_RESOLVER_DISPOSED',
        'cached hostDocumentResolver is not rebuilt after external facade disposal',
      );
    } finally {
      host.dispose();
    }
  } finally {
    borrowed.facade.dispose();
  }
});

test('HOSTSESSOPT fail-closed pre-assembly fallback errors match BASE_SHA exactly', () => {
  const cases = [
    {
      name: 'decoded rules without APR1',
      options: (core) => ({
        precompiledRules: decodePrecompiledRules(apr1FromRules(HOST_RULES)),
        styleKernelBinding: core.binding,
      }),
    },
    {
      name: 'stylesheet text without precompiledRules',
      options: () => ({}),
      html: '<html><head><style>#x { color: red; }</style></head><body><div id="x"></div></body></html>',
    },
    {
      name: 'APR1 without kernel binding',
      options: () => ({ precompiledRules: apr1FromRules(HOST_RULES) }),
    },
    {
      name: 'malformed APR1 bytes with binding',
      options: (core) => ({
        precompiledRules: new Uint8Array(16),
        styleKernelBinding: core.binding,
      }),
    },
  ];
  for (const item of cases) {
    const liveCore = createSpiedCore();
    const baseCore = createSpiedCore();
    const liveDoc = buildDocumentFromHtml(item.html || HTML);
    const baseDoc = buildDocumentFromHtml(item.html || HTML);
    const liveHost = liveHostModule.createAirWebHost({
      doc: liveDoc, viewport: VIEWPORT, ...item.options(liveCore),
    });
    const baseHost = baselineHostModule.createAirWebHost({
      doc: baseDoc, viewport: VIEWPORT, ...item.options(baseCore),
    });
    try {
      const liveRes = runQuery(liveHost, liveDoc.getElementById('x'));
      const baseRes = runQuery(baseHost, baseDoc.getElementById('x'));
      assert.equal(liveRes.ok, false, `${item.name}: fails closed`);
      assert.deepStrictEqual(liveRes, baseRes, `${item.name}: error matches BASE_SHA`);
      assert.deepStrictEqual(liveCore.calls, baseCore.calls, `${item.name}: kernel counters match BASE_SHA`);
    } finally {
      liveHost.dispose();
      baseHost.dispose();
    }
    assert.deepStrictEqual(liveCore.calls, baseCore.calls, `${item.name}: post-dispose counters match`);
  }
});
