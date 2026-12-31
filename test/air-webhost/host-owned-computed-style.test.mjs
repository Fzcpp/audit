// HOSTKR (M602) terminal host-owned pre-assembly computed style:
// a standalone host (no assembly handle, lazy computed-style supplier returns
// null) resolves real computed CSS on its VirtualDocument through a persistent
// Rust style-kernel resolver built from APR1 v1 bytes and the committed dist-v5
// unified core (`crates/audit-core/dist-v5/audit_core.wasm`, real
// `air_style_resolve` / `air_style_session_*` exports). Covers:
//   (a) kernel-resolved values (color/background-color/display/size) and
//       `::before` content without any assembly or JS engine fallback;
//   (b) CSS text compilation stays removed (`<style>` text without
//       precompiledRules fails closed, cssTexts/getComputedCssTexts rejected,
//       runtime `<style>` edits are not compiled, inline edits stay live);
//   (c) borrowed/lazy resolver precedence: a lazy/injected kernel view wins and
//       never constructs the host-owned fallback; dropping back to null adopts
//       the host-owned kernel resolver;
//   (d) decoded `{rules}` tables without APR1 bytes, missing kernel bindings
//       and malformed APR1 bytes fail closed on host-owned resolution instead
//       of falling back to a JS engine.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();
test.afterEach(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

let cachedCoreBytes = null;
function coreBytes() {
  if (cachedCoreBytes === null) {
    cachedCoreBytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  }
  return cachedCoreBytes;
}

function instantiateCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(coreBytes()), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function createSpiedCore() {
  const { exports: raw, memory } = instantiateCore();
  const calls = { resolve: 0, sessionNew: 0, sessionFree: 0 };
  const spied = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (key === 'air_style_resolve') {
      spied[key] = (...args) => { calls.resolve += 1; return value(...args); };
    } else if (key === 'air_style_session_new') {
      spied[key] = (...args) => { calls.sessionNew += 1; return value(...args); };
    } else if (key === 'air_style_session_free') {
      spied[key] = (...args) => { calls.sessionFree += 1; return value(...args); };
    } else {
      spied[key] = value;
    }
  }
  return { exports: spied, memory, calls, binding: { exports: spied, memory } };
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
    const declarations = Array.isArray(rule.declarations)
      ? rule.declarations.map((decl) => ({
        prop: decl.prop,
        value: String(decl.value),
        important: decl.important === true,
      }))
      : Object.entries(rule.declarations).map(([prop, value]) => ({
        prop,
        value: String(value),
        important: false,
      }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: rule.order === undefined ? index : rule.order,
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
    declarations: {
      content: '"pre"',
      display: 'block',
      color: 'rgb(200, 30, 40)',
    },
  },
  {
    selector: '.hud',
    declarations: { display: 'grid', color: 'rgb(200, 100, 50)' },
  },
  {
    selector: '.active',
    declarations: { color: 'rgb(11, 22, 33)' },
  },
];

function hostRulesBytes() {
  return apr1FromRules(HOST_RULES);
}

test('host-owned Rust kernel resolver: standalone host resolves APR1 bytes + dist-v5 binding without an assembly', () => {
  const core = createSpiedCore();
  const doc = buildDocumentFromHtml(
    '<html><head><style>#x { display: none; color: rgb(9, 9, 9); }</style></head>'
    + '<body><div id="x"></div><div class="hud"></div><div id="z"></div></body></html>',
  );
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    precompiledRules: hostRulesBytes(),
    styleKernelBinding: core.binding,
    getComputedStyleResolver: () => null,
  });
  try {
    assert.equal(core.calls.sessionNew, 0, 'kernel session is created lazily, not at host creation');
    const x = doc.getElementById('x');
    const s = host.window.getComputedStyle(x);
    assert.equal(s.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(s.color, 'rgb(10, 20, 30)');
    assert.equal(s.display, 'flex');
    assert.equal(s.width, '50px');
    assert.equal(s.height, '30px');
    assert.equal(s.getPropertyValue('background-color'), 'rgb(1, 2, 3)');
    assert.ok(core.calls.resolve > 0, 'host-owned resolution drives the Rust kernel air_style_resolve export');
    assert.equal(core.calls.sessionNew, 1, 'one persistent kernel session for the host lifetime');

    const resolver = host.computedStyleService.getResolver();
    assert.equal(resolver.name, 'style-kernel-resolver');
    assert.equal(resolver.styleKernelMode, 'kernel');
    assert.equal(resolver.kernelFacade.mode, 'unified-core');
    assert.equal(resolver.kernelFacade.report().kernelKind, 'adapter');

    const before = host.window.getComputedStyle(x, '::before');
    assert.equal(before.getPropertyValue('content'), '"pre"');
    assert.equal(before.display, 'block');
    assert.equal(before.color, 'rgb(200, 30, 40)');

    const hud = doc.querySelector('.hud');
    const hs = host.window.getComputedStyle(hud);
    assert.equal(hs.display, 'grid');
    assert.equal(hs.color, 'rgb(200, 100, 50)');

    // Live class/attribute mutations re-resolve through the same kernel session.
    setInlineCoreAdapterProvider(createInlineCoreAdapter(core.binding));
    x.style.color = 'rgb(9, 8, 7)';
    assert.equal(host.window.getComputedStyle(x).color, 'rgb(9, 8, 7)');
    x.style.removeProperty('color');
    assert.equal(host.window.getComputedStyle(x).color, 'rgb(10, 20, 30)');

    const z = doc.getElementById('z');
    assert.notEqual(host.window.getComputedStyle(z).color, 'rgb(11, 22, 33)');
    z.className = 'active';
    assert.equal(host.window.getComputedStyle(z).color, 'rgb(11, 22, 33)');
    assert.equal(core.calls.sessionNew, 1, 'mutations reuse the single kernel session');
    assert.equal(core.calls.sessionFree, 0, 'kernel session stays alive for the host lifetime');

    host.dispose();
    assert.equal(core.calls.sessionFree, 1, 'host dispose frees the kernel session exactly once');
    host.dispose();
    assert.equal(core.calls.sessionFree, 1, 'double dispose is safe');
  } finally {
    host.dispose();
  }
});

test('host-owned Rust kernel resolver: CSS text compilation stays removed; inline edits stay live', () => {
  // A document carrying stylesheet text without precompiledRules fails closed.
  {
    const doc = buildDocumentFromHtml(
      '<html><head><style id="sheet">#x { color: rgb(1, 2, 3); width: 10px; }</style></head>'
      + '<body><div id="x"></div></body></html>',
    );
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      const x = doc.getElementById('x');
      assert.throws(
        () => host.window.getComputedStyle(x),
        /precompiledRules.*CSS text compilation is removed/s,
      );
    } finally {
      host.dispose();
    }
  }

  // With APR1 bytes + kernel binding the baked rules win; live <style> text
  // edits / added style elements are never compiled at runtime.
  {
    const core = createSpiedCore();
    const doc = buildDocumentFromHtml(
      '<html><head><style id="sheet">#x { color: rgb(1, 2, 3); width: 10px; }</style></head>'
      + '<body><div id="x"></div></body></html>',
    );
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: apr1FromRules([
        { selector: '#x', declarations: { color: 'rgb(1, 2, 3)', width: '10px', display: 'block' } },
      ]),
      styleKernelBinding: core.binding,
    });
    try {
      const x = doc.getElementById('x');
      const initial = host.window.getComputedStyle(x);
      assert.equal(initial.color, 'rgb(1, 2, 3)');
      assert.equal(initial.width, '10px');
      assert.equal(initial.display, 'block');

      const sheet = doc.getElementById('sheet');
      sheet.textContent = '#x { color: rgb(4, 5, 6); width: 44px; }';
      const edited = host.window.getComputedStyle(x);
      assert.equal(edited.color, 'rgb(1, 2, 3)', 'style text edits are not compiled');
      assert.equal(edited.width, '10px');

      const extra = doc.createElement('style');
      extra.textContent = '#x { width: 77px; color: rgb(8, 9, 10); }';
      doc.head.appendChild(extra);
      const withExtra = host.window.getComputedStyle(x);
      assert.equal(withExtra.width, '10px');
      assert.equal(withExtra.color, 'rgb(1, 2, 3)');

      // Inline style mutations still resolve live through the kernel (inline
      // core adapter bound for the CSSOM setter, kernel resolves the cascade).
      setInlineCoreAdapterProvider(createInlineCoreAdapter(core.binding));
      x.style.color = 'rgb(9, 8, 7)';
      const inline = host.window.getComputedStyle(x);
      assert.equal(inline.color, 'rgb(9, 8, 7)');
    } finally {
      host.dispose();
    }
  }

  // Retired CSS text inputs fail closed at factory time; malformed
  // precompiledRules shapes are rejected.
  {
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, cssTexts: ['#x { color: red; }'] }),
      /cssTexts is no longer supported/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, cssTexts: '#x { color: red; }' }),
      /cssTexts must be an array/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, getComputedCssTexts: () => ['#x { color: red; }'] }),
      /getComputedCssTexts is no longer supported/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, precompiledRules: 42 }),
      /precompiledRules must be APR1 v1 bytes/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, precompiledRules: new Uint8Array(0) }),
      /precompiledRules APR1 bytes must be a non-empty/,
    );
    assert.throws(
      () => createAirWebHost({ doc, viewport: VIEWPORT, styleKernelBinding: [] }),
      /styleKernelBinding must be a plain object/,
    );
    const plain = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.equal('setComputedCssTexts' in plain, false, 'setComputedCssTexts removed');
      // No stylesheet text + no rules: the service's v2/initial values resolve.
      const x = doc.getElementById('x');
      assert.equal(plain.window.getComputedStyle(x).display, 'block');
      assert.equal(plain.window.getComputedStyle(x).color, 'rgb(0, 0, 0)');
    } finally {
      plain.dispose();
    }
  }

  // ArrayBuffer and ArrayBufferView (DataView) APR1 forms normalize to Uint8Array.
  {
    const core = createSpiedCore();
    const bytes = hostRulesBytes();
    for (const input of [
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    ]) {
      const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
      const host = createAirWebHost({
        doc,
        viewport: VIEWPORT,
        precompiledRules: input,
        styleKernelBinding: core.binding,
      });
      try {
        const s = host.window.getComputedStyle(doc.getElementById('x'));
        assert.equal(s.getPropertyValue('color'), 'rgb(10, 20, 30)');
        assert.equal(s.display, 'flex');
      } finally {
        host.dispose();
      }
    }
  }
});

test('host-owned Rust kernel resolver: enabled stylesheet link sheet text fails closed without precompiledRules; disabled and non-stylesheet links are ignored', () => {
  {
    const doc = buildDocumentFromHtml(
      '<html><head><link rel="stylesheet" href="./game.css"></head><body><div id="x"></div></body></html>',
    );
    doc.querySelectorAll('link')[0].sheet = { cssText: '#x { color: rgb(1, 2, 3); }' };
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.throws(
        () => host.window.getComputedStyle(doc.getElementById('x')),
        /precompiledRules.*CSS text compilation is removed/s,
      );
    } finally {
      host.dispose();
    }
  }
  {
    const doc = buildDocumentFromHtml(
      '<html><head>'
      + '<link rel="stylesheet" href="./off.css" disabled>'
      + '<link rel="preload" href="./other.css">'
      + '</head><body><div id="x"></div></body></html>',
    );
    for (const link of doc.querySelectorAll('link')) {
      link.sheet = { cssText: '#x { color: rgb(1, 2, 3); }' };
    }
    const host = createAirWebHost({ doc, viewport: VIEWPORT });
    try {
      assert.equal(host.window.getComputedStyle(doc.getElementById('x')).display, 'block');
    } finally {
      host.dispose();
    }
  }
});

test('host-owned Rust kernel resolver: borrowed/lazy kernel view wins; null falls back to the host-owned kernel resolver', () => {
  const hostCore = createSpiedCore();
  const doc = buildDocumentFromHtml(
    '<html><body><div id="x"></div></body></html>',
  );
  const x = doc.getElementById('x');

  const borrowedCore = instantiateCore();
  const borrowedFacade = createStyleKernelResolver({
    core: { exports: borrowedCore.exports, memory: borrowedCore.memory },
    precompiledRules: apr1FromRules([
      { selector: '#x', declarations: { display: 'flex', color: 'rgb(200, 10, 10)' } },
    ]),
  });
  const borrowedView = createStyleKernelResolverView(borrowedFacade);

  let supplied = null;
  const host = createAirWebHost({
    doc,
    viewport: VIEWPORT,
    getComputedStyleResolver: () => supplied,
    precompiledRules: hostRulesBytes(),
    styleKernelBinding: hostCore.binding,
  });
  try {
    // Before a borrowed resolver exists the host-owned kernel resolver serves
    // the APR1 baked rules on its own persistent session.
    const early = host.window.getComputedStyle(x);
    assert.equal(early.display, 'flex');
    assert.equal(early.color, 'rgb(10, 20, 30)');
    assert.equal(hostCore.calls.sessionNew, 1);

    supplied = borrowedView;
    const late = host.window.getComputedStyle(x);
    assert.equal(late.display, 'flex');
    assert.equal(late.color, 'rgb(200, 10, 10)');
    assert.equal(host.computedStyleService.getResolver(), borrowedView);

    // Supplier dropping back to null re-adopts the host-owned kernel resolver.
    supplied = null;
    const fallback = host.window.getComputedStyle(x);
    assert.equal(fallback.display, 'flex');
    assert.equal(fallback.color, 'rgb(10, 20, 30)');
    assert.notEqual(host.computedStyleService.getResolver(), borrowedView);
    assert.equal(hostCore.calls.sessionNew, 1, 'host-owned kernel session reused after switch-back');
  } finally {
    host.dispose();
  }

  // A lazy supplier that yields the kernel view immediately wins and never
  // constructs the host-owned kernel fallback.
  {
    const lazyCore = createSpiedCore();
    const lazyDoc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const lazyHost = createAirWebHost({
      doc: lazyDoc,
      viewport: VIEWPORT,
      getComputedStyleResolver: () => borrowedView,
      precompiledRules: hostRulesBytes(),
      styleKernelBinding: lazyCore.binding,
    });
    try {
      const s = lazyHost.window.getComputedStyle(lazyDoc.getElementById('x'));
      assert.equal(s.display, 'flex');
      assert.equal(s.color, 'rgb(200, 10, 10)');
      assert.equal(lazyCore.calls.sessionNew, 0, 'host-owned kernel fallback never constructed while a supplied view exists');
      assert.equal(lazyHost.computedStyleService.getResolver(), borrowedView);
    } finally {
      lazyHost.dispose();
    }
  }

  // An injected styleResolver wins over the host-owned fallback too.
  {
    const injectedCore = createSpiedCore();
    const injectedDoc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const injectedHost = createAirWebHost({
      doc: injectedDoc,
      viewport: VIEWPORT,
      styleResolver: borrowedView,
      precompiledRules: hostRulesBytes(),
      styleKernelBinding: injectedCore.binding,
    });
    try {
      const s = injectedHost.window.getComputedStyle(injectedDoc.getElementById('x'));
      assert.equal(s.color, 'rgb(200, 10, 10)');
      assert.equal(injectedHost.computedStyleService.getResolver(), borrowedView);
      assert.equal(injectedCore.calls.sessionNew, 0, 'host-owned kernel fallback never constructed with injected styleResolver');
    } finally {
      injectedHost.dispose();
    }
  }
});

test('host-owned Rust kernel resolver: decoded { rules } tables without APR1 bytes and missing bindings fail closed', () => {
  // Decoded table only: creation stays lazy (a borrowed resolver may arrive
  // later), but the host-owned fallback fails closed with a typed error
  // instead of falling back to a JS engine.
  {
    const decoded = decodePrecompiledRules(hostRulesBytes());
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const x = doc.getElementById('x');
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: decoded,
    });
    try {
      assert.throws(
        () => host.window.getComputedStyle(x),
        (err) => {
          assert.equal(err instanceof StyleKernelResolverError, true);
          assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED);
          assert.match(err.message, /decoded \{ rules \} tables without APR1 v1 bytes/);
          assert.match(err.message, /no JS engine fallback|JS engine fallback|no JS/);
          return true;
        },
      );
    } finally {
      host.dispose();
    }
  }

  // A borrowed resolver supplied later still wins over the decoded-table
  // fallback error (lazy semantics preserved).
  {
    const decoded = decodePrecompiledRules(hostRulesBytes());
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const x = doc.getElementById('x');
    const borrowedCore = instantiateCore();
    const borrowedFacade = createStyleKernelResolver({
      core: { exports: borrowedCore.exports, memory: borrowedCore.memory },
      precompiledRules: apr1FromRules([
        { selector: '#x', declarations: { display: 'flex', color: 'rgb(200, 10, 10)' } },
      ]),
    });
    const borrowedView = createStyleKernelResolverView(borrowedFacade);
    let supplied = null;
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: decoded,
      getComputedStyleResolver: () => supplied,
    });
    try {
      assert.throws(
        () => host.window.getComputedStyle(x),
        (err) => err instanceof StyleKernelResolverError
          && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED,
      );
      supplied = borrowedView;
      const late = host.window.getComputedStyle(x);
      assert.equal(late.color, 'rgb(200, 10, 10)');
      assert.equal(host.computedStyleService.getResolver(), borrowedView);
    } finally {
      host.dispose();
    }
  }

  // APR1 bytes without a kernel binding fail closed (no JS engine fallback).
  {
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: hostRulesBytes(),
    });
    try {
      assert.throws(
        () => host.window.getComputedStyle(doc.getElementById('x')),
        (err) => err instanceof StyleKernelResolverError
          && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED
          && /styleKernelBinding/.test(err.message),
      );
    } finally {
      host.dispose();
    }
  }

  // Malformed APR1 bytes with a valid binding fail closed in the kernel.
  {
    const core = createSpiedCore();
    const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
    const host = createAirWebHost({
      doc,
      viewport: VIEWPORT,
      precompiledRules: new Uint8Array(16),
      styleKernelBinding: core.binding,
    });
    try {
      assert.throws(
        () => host.window.getComputedStyle(doc.getElementById('x')),
        (err) => err instanceof StyleKernelResolverError
          && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
      );
    } finally {
      host.dispose();
    }
    assert.equal(core.calls.sessionFree, 0, 'kernel facade construction failed before a session existed');
  }
});
