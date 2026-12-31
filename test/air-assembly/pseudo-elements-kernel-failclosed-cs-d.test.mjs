// CSD (M138): pseudo-elements bridge must distinguish normal "no pseudo / no content"
// from kernel resolver faults. The style-kernel facade returns null for absent pseudo
// rows and absent SCT1 content rows (normal CSS no-content), and throws typed
// StyleKernelResolverError for DISPOSED, kernel row errors and protocol/decode faults.
// The pseudo bridge must keep the former as null / '' and propagate the latter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createPseudoElementsFromLayout } from '../../src/air-assembly/pseudo-elements.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const VIEWPORT = Object.freeze({ width: 800, height: 600 });

let coreModuleCache = null;
function coreModule() {
  if (coreModuleCache === null) {
    coreModuleCache = new WebAssembly.Module(readFileSync(CORE_V5_URL));
  }
  return coreModuleCache;
}

function makeFacade(cssTexts) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const exports = new WebAssembly.Instance(coreModule(), {}).exports;
  return createStyleKernelResolver({
    core: { exports, memory: exports.memory },
    precompiledRules: baked.bytes,
  });
}

function layoutMap(entries) {
  const map = new Map();
  for (const [origin, pseudos] of entries) {
    const byPseudo = new Map();
    for (const pseudo of pseudos) byPseudo.set(pseudo, { x: 0, y: 0, w: 24, h: 16 });
    map.set(origin, byPseudo);
  }
  return map;
}

test('CSD real dist-v5 kernel: absent pseudo and missing content stay normal no-content results', () => {
  const facade = makeFacade([
    '.card::before { content: "x"; color: #ff0000; }',
    '.nocard::before { color: #ff0000; }',
    '.none::before { content: none; }',
  ]);
  try {
    const card = el('div', { className: 'card' });
    const nocard = el('div', { className: 'nocard' });
    const none = el('div', { className: 'none' });
    const plain = el('div', { className: 'plain' });
    const root = doc([card, nocard, none, plain]);
    facade.resolveTree(root, { viewport: VIEWPORT });

    assert.equal(
      facade.resolvePseudo(plain, '::before', { viewport: VIEWPORT }),
      null,
      'kernel contract: unmatched pseudo returns null without throwing',
    );
    assert.equal(
      facade.getPseudoContent(plain, '::before', { viewport: VIEWPORT }),
      null,
      'kernel contract: absent content row returns null without throwing',
    );

    assert.equal(
      createPseudoElementsFromLayout({
        root,
        layoutPseudos: layoutMap([[plain, ['::before']]]),
        styleResolver: facade,
        viewport: VIEWPORT,
      }),
      null,
      'unmatched pseudo produces no descriptors without throwing',
    );

    const nocardDescriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[nocard, ['::before']]]),
      styleResolver: facade,
      viewport: VIEWPORT,
    });
    assert.ok(nocardDescriptors && nocardDescriptors.length === 1, 'matched pseudo style without content still yields a descriptor');
    assert.equal(nocardDescriptors[0].pseudo, '::before');
    assert.equal(nocardDescriptors[0].content, '', 'missing content resolves to empty paint content');

    const noneDescriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[none, ['::before']]]),
      styleResolver: facade,
      viewport: VIEWPORT,
    });
    assert.ok(noneDescriptors && noneDescriptors.length === 1, 'content:none pseudo still yields a descriptor');
    assert.equal(noneDescriptors[0].content, '', 'content:none resolves to empty paint content');
  } finally {
    facade.dispose();
  }
});

test('CSD real dist-v5 kernel: ::before content "x" resolves through the pseudo bridge', () => {
  const facade = makeFacade(['.card::before { content: "x"; color: #ff0000; }']);
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    facade.resolveTree(root, { viewport: VIEWPORT });

    const descriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[card, ['::before']]]),
      styleResolver: facade,
      viewport: VIEWPORT,
    });
    assert.ok(Array.isArray(descriptors) && descriptors.length === 1, 'content pseudo descriptor emitted');
    assert.equal(descriptors[0].pseudo, '::before');
    assert.equal(descriptors[0].content, '"x"', 'paint content keeps the CSS string literal');
    assert.ok(
      descriptors[0].styleRecordV2 && descriptors[0].styleRecordV2.length >= 128,
      'descriptor carries the kernel 128-word v2 row',
    );
    assert.equal(facade.getPseudoContent(card, '::before', { viewport: VIEWPORT }).text, 'x');
  } finally {
    facade.dispose();
  }
});

test('CSD disposed kernel facade: pseudo bridge throws StyleKernelResolverError(DISPOSED)', () => {
  const facade = makeFacade(['.card::before { content: "x"; color: #ff0000; }']);
  const card = el('div', { className: 'card' });
  const root = doc([card]);
  facade.resolveTree(root, { viewport: VIEWPORT });
  const row = facade.resolvePseudo(card, '::before', { viewport: VIEWPORT });
  assert.ok(row instanceof Uint32Array, 'pseudo row resolved before dispose');
  facade.dispose();

  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[card, ['::before']]]),
      styleResolver: facade,
      viewport: VIEWPORT,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
    'disposed resolvePseudo must propagate, not become null',
  );

  const contentOnlyFault = {
    resolvePseudo: () => row,
    getPseudoContent: (...args) => facade.getPseudoContent(...args),
  };
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[card, ['::before']]]),
      styleResolver: contentOnlyFault,
      viewport: VIEWPORT,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
    'disposed getPseudoContent must propagate, not become empty content',
  );
});

test('CSD injected StyleKernelResolverError row faults propagate from resolvePseudo and getPseudoContent', () => {
  const facade = makeFacade(['.card::before { content: "x"; color: #ff0000; }']);
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    facade.resolveTree(root, { viewport: VIEWPORT });
    const row = facade.resolvePseudo(card, '::before', { viewport: VIEWPORT });
    const rowError = () => new StyleKernelResolverError(
      'injected kernel pseudo row error',
      STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      { operation: 'resolvePseudo' },
    );

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos: layoutMap([[card, ['::before']]]),
        styleResolver: {
          resolvePseudo() { throw rowError(); },
          getPseudoContent: () => null,
        },
        viewport: VIEWPORT,
      }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      'resolvePseudo row error must propagate, not become null',
    );

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos: layoutMap([[card, ['::before']]]),
        styleResolver: {
          resolvePseudo: () => row,
          getPseudoContent() { throw rowError(); },
        },
        viewport: VIEWPORT,
      }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      'getPseudoContent row error must propagate, not become empty content',
    );
  } finally {
    facade.dispose();
  }
});

test('CSD pseudoHooks StyleKernelResolverError faults propagate from box/style/content hooks', () => {
  const facade = makeFacade(['.card::before { content: "x"; color: #ff0000; }']);
  try {
    const card = el('div', { className: 'card' });
    const root = doc([card]);
    facade.resolveTree(root, { viewport: VIEWPORT });
    const row = facade.resolvePseudo(card, '::before', { viewport: VIEWPORT });
    const hookError = () => new StyleKernelResolverError(
      'injected hook kernel fault',
      STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      { operation: 'pseudoHook' },
    );
    const layoutPseudos = layoutMap([[card, ['::before']]]);

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos,
        styleResolver: facade,
        viewport: VIEWPORT,
        pseudoHooks: {
          getPseudoBox() { throw hookError(); },
          getPseudoStyle: () => row,
          getPseudoContent: () => '"x"',
        },
      }),
      (err) => err instanceof StyleKernelResolverError,
      'getPseudoBox kernel fault must propagate',
    );

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos,
        styleResolver: facade,
        viewport: VIEWPORT,
        pseudoHooks: {
          getPseudoStyle() { throw hookError(); },
          getPseudoContent: () => '"x"',
        },
      }),
      (err) => err instanceof StyleKernelResolverError,
      'getPseudoStyle kernel fault must propagate',
    );

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos,
        styleResolver: facade,
        viewport: VIEWPORT,
        pseudoHooks: {
          getPseudoStyle: () => ({ style: row }),
          getPseudoContent() { throw hookError(); },
        },
      }),
      (err) => err instanceof StyleKernelResolverError,
      'getPseudoContent hook kernel fault must propagate',
    );
  } finally {
    facade.dispose();
  }
});
