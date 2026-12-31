// CSF (CATCHSWALLOW P1-2): the computed-style service must fail closed on
// style-kernel resolver failures. A StyleKernelResolverError raised by any of
// the resolver read points (safeResolveEntry, resolveOne, readV2Row,
// readSideTables, readPseudoContent, invalidate, getComputedBox) propagates out
// of getComputedStyle instead of degrading into a default initial-value
// snapshot. Ordinary (non-kernel) host resolver errors keep the existing
// CSSOM fail-soft default snapshot contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createComputedStyleService } from '../../src/air-webhost/computed-style.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

let cachedCoreBytes = null;
function coreBytes() {
  if (cachedCoreBytes === null) cachedCoreBytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  return cachedCoreBytes;
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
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
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

const RULES = [
  {
    selector: '.parent',
    declarations: [
      { prop: 'color', value: 'rgb(10, 20, 30)' },
      { prop: 'width', value: '50px' },
    ],
  },
  {
    selector: '#child',
    declarations: [{ prop: 'height', value: '12px' }],
  },
  {
    selector: '.card::before',
    declarations: [
      { prop: 'content', value: '"pre"' },
      { prop: 'color', value: 'rgb(200, 30, 40)' },
    ],
  },
];

function makeKernelEnv() {
  const doc = buildDocumentFromHtml(
    '<html><body>'
    + '<div id="parent" class="parent"><div id="child"></div></div>'
    + '<div id="card" class="card"></div>'
    + '</body></html>',
  );
  const core = new WebAssembly.Instance(new WebAssembly.Module(coreBytes()), {}).exports;
  const facade = createStyleKernelResolver({
    core: { exports: core, memory: core.memory },
    precompiledRules: apr1FromRules(RULES),
  });
  const view = createStyleKernelResolverView(facade);
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: view,
  });
  return { doc, facade, view, service };
}

// Wrap the real kernel view so a single resolver method throws a kernel error
// while every other read keeps delegating to the real facade. The kernel view
// is frozen with non-configurable own properties, so the override lives on a
// derived object rather than a Proxy.
function viewThrowingAt(view, method, error) {
  const wrapper = Object.create(view);
  Object.defineProperty(wrapper, method, {
    value: () => { throw error; },
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return wrapper;
}

function makeServiceWithResolver(resolver, options = {}) {
  const doc = options.doc || buildDocumentFromHtml(
    '<html><body><div id="x"></div></body></html>',
  );
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
    ...(options.flushStylesIfDirty ? { flushStylesIfDirty: options.flushStylesIfDirty } : {}),
  });
  return { doc, service };
}

function kernelError(code = STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, message = 'kernel resolver failed') {
  return new StyleKernelResolverError(message, code, { operation: 'test' });
}

test('CSF: normal dist-v5 kernel path resolves inherited color and px width unchanged', () => {
  const { doc, facade, service } = makeKernelEnv();
  try {
    const parent = service.getComputedStyle(doc.getElementById('parent'));
    assert.equal(parent.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(parent.getPropertyValue('width'), '50px');

    const child = service.getComputedStyle(doc.getElementById('child'));
    assert.equal(child.getPropertyValue('color'), 'rgb(10, 20, 30)', 'color inherits from the parent');
    assert.equal(child.getPropertyValue('height'), '12px');

    const before = service.getComputedStyle(doc.getElementById('card'), '::before');
    assert.equal(before.getPropertyValue('content'), '"pre"');
    assert.equal(before.getPropertyValue('color'), 'rgb(200, 30, 40)');
    assert.equal(facade.report().hasKernelContent, true, 'dist-v5 exposes kernel content rows');
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: a disposed kernel facade fails closed on getComputedStyle (DISPOSED propagates)', () => {
  const { doc, facade, service } = makeKernelEnv();
  try {
    const node = doc.getElementById('parent');
    assert.equal(service.getComputedStyle(node).getPropertyValue('color'), 'rgb(10, 20, 30)');
    facade.dispose();
    assert.throws(
      () => service.getComputedStyle(node),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      'disposed kernel resolver must throw, not return a default snapshot',
    );
  } finally {
    service.dispose();
  }
});

test('CSF: resolveNode kernel failure propagates out of resolveOne', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'resolveNode failed');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'resolveNode', error),
  });
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('parent')), (err) => err === error);
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: _resolveNodeEntry kernel failure propagates out of safeResolveEntry', () => {
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'entry failed');
  const resolver = {
    _prepareContext: () => ({ viewport: VIEWPORT, pseudoStates: null, contextKey: 'csf' }),
    _resolveNodeEntry: () => { throw error; },
  };
  const { doc, service } = makeServiceWithResolver(resolver);
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('x')), (err) => err === error);
  } finally {
    service.dispose();
  }
});

test('CSF: getStyleRecordV2 kernel failure propagates out of readV2Row', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.NODE_ERROR, 'row read failed');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'getStyleRecordV2', error),
  });
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('parent')), (err) => err === error);
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: getStyleRecordV2SideTables kernel failure propagates out of readSideTables', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID, 'side tables failed');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'getStyleRecordV2SideTables', error),
  });
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('parent')), (err) => err === error);
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: getPseudoContent kernel failure propagates out of readPseudoContent', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.NODE_ERROR, 'pseudo content failed');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'getPseudoContent', error),
  });
  try {
    assert.throws(
      () => service.getComputedStyle(doc.getElementById('card'), '::before'),
      (err) => err === error,
    );
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: getPseudoContent CONTENT_UNSUPPORTED is treated as absent content, not kernel fault', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED, 'content profile unsupported');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'getPseudoContent', error),
  });
  try {
    const snap = service.getComputedStyle(doc.getElementById('card'), '::before');
    assert.ok(snap && typeof snap.getPropertyValue === 'function', 'pseudo computed snapshot returned');
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: getComputedBox kernel failure propagates out of the box read', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.NODE_ERROR, 'computed box failed');
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'getComputedBox', error),
  });
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('parent')), (err) => err === error);
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: invalidate kernel failure propagates instead of being swallowed as best effort', () => {
  const { doc, facade, view } = makeKernelEnv();
  const error = kernelError(STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, 'invalidate failed');
  doc.markDirty(doc.getElementById('parent'), 1);
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: viewThrowingAt(view, 'invalidate', error),
    flushStylesIfDirty: () => {},
  });
  try {
    assert.throws(() => service.getComputedStyle(doc.getElementById('parent')), (err) => err === error);
  } finally {
    service.dispose();
    facade.dispose();
  }
});

test('CSF: ordinary non-kernel resolver errors keep the CSSOM default snapshot contract', () => {
  const plainError = new Error('ordinary host resolver failure');
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  doc.markDirty(doc.getElementById('x'), 1);
  const resolver = {
    resolveNode: () => { throw plainError; },
    getStyleRecordV2: () => { throw plainError; },
    getStyleRecordV2SideTables: () => { throw plainError; },
    getPseudoContent: () => { throw plainError; },
    getComputedBox: () => { throw plainError; },
    invalidate: () => { throw plainError; },
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
    flushStylesIfDirty: () => {},
  });
  try {
    const element = service.getComputedStyle(doc.getElementById('x'));
    assert.equal(element.getPropertyValue('display'), 'block');
    assert.equal(element.getPropertyValue('color'), 'rgb(0, 0, 0)');
    assert.equal(element.getPropertyValue('width'), 'auto');

    const pseudo = service.getComputedStyle(doc.getElementById('x'), '::before');
    assert.equal(pseudo.getPropertyValue('content'), 'none');
    assert.equal(pseudo.getPropertyValue('display'), 'block');
  } finally {
    service.dispose();
  }
});

test('CSF: ordinary non-kernel error on a valid v2 row still swallows getComputedBox to defaults', () => {
  const plainError = new Error('ordinary host box failure');
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  const row = new Uint32Array(128);
  row[0] = 1;
  const resolver = {
    resolveNode: () => row,
    getStyleRecordV2: () => row,
    getStyleRecordV2SideTables: () => ({}),
    getComputedBox: () => { throw plainError; },
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
  });
  try {
    const snap = service.getComputedStyle(doc.getElementById('x'));
    assert.equal(snap.getPropertyValue('display'), 'block');
    assert.equal(snap.getPropertyValue('color'), 'rgba(0, 0, 0, 0)');
    assert.equal(snap.getPropertyValue('width'), 'auto');
    assert.equal(snap.getPropertyValue('font-size'), '16px');
  } finally {
    service.dispose();
  }
});
