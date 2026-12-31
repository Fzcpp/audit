// PSEUDOFONT (M185): plain-object pseudo styles on the kernel style resolver
// must inherit the origin element's font-family from the kernel side tables
// (`textExtras.fontFamilyId` -> decoded `fontFamilies` pool). The kernel
// resolver view exposes no `entry.effective` / `_lookupSideEntry` side entry,
// so `originInheritedStyle` has to read the resolved 128-word StyleRecord v2
// row plus `getStyleRecordV2SideTables()`.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createPseudoElementsFromLayout } from '../../src/air-assembly/pseudo-elements.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

const VIEWPORT = Object.freeze({ width: 320, height: 240 });

function element(tagName, className = '') {
  return { nodeType: 1, tagName, className, childNodes: [] };
}

function documentOf(children) {
  const root = { nodeType: 9, childNodes: [] };
  for (const child of children) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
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

function descriptorFor(descriptors, pseudo) {
  const found = (descriptors || []).find((descriptor) => descriptor.pseudo === pseudo);
  assert.ok(found, `descriptor for ${pseudo} must exist`);
  return found;
}

test('kernel plain pseudo styles inherit font-family monospace from the origin side tables', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.badge',
      declarations: {
        color: 'rgb(12, 34, 56)',
        'font-size': '22px',
        'font-weight': '600',
        'font-family': 'monospace',
      },
    },
    { selector: '.badge::before', declarations: { content: '"B"', display: 'inline-block' } },
    { selector: '.badge::after', declarations: { content: '"A"' } },
  ]);
  try {
    const badge = element('DIV', 'badge');
    const root = documentOf([badge]);
    harness.resolveTree(root, { viewport: VIEWPORT });

    // Kernel side table really carries the interned family pool (id 1 -> 'monospace').
    const tables = harness.getStyleRecordV2SideTables();
    assert.deepEqual(tables.fontFamilies, ['monospace']);
    const originRow = harness.getStyleRecordV2(badge);
    const extrasRef = originRow[117] >>> 0;
    assert.ok(extrasRef > 0, 'origin row carries a textExtras side-table ref');
    assert.equal(tables.textExtras[extrasRef - 1].fontFamilyId, 1);

    const descriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[badge, ['::before', '::after']]]),
      styleResolver: harness,
      viewport: VIEWPORT,
      pseudoHooks: {
        getPseudoStyle: () => ({}),
        getPseudoContent: (node, pseudo) => (pseudo === '::before' ? '"B"' : '"A"'),
      },
    });
    const before = descriptorFor(descriptors, '::before');
    const after = descriptorFor(descriptors, '::after');
    assert.equal(before.style.fontFamily, 'monospace', '::before inherits origin font-family');
    assert.equal(after.style.fontFamily, 'monospace', '::after inherits origin font-family');
    assert.equal(before.style.display, 'inline', 'pseudo defaults to display:inline');
    assert.equal(before.style.fontSize, 22, '::before inherits origin font-size');
    assert.equal(before.style.fontWeight, 600, '::before inherits origin font-weight');
    assert.equal(after.style.fontSize, 22, '::after inherits origin font-size');
  } finally {
    harness.dispose();
  }
});

test('kernel plain pseudo styles inherit an ancestor-declared font-family list', () => {
  const harness = createKernelTestHarness([
    { selector: '.parent', declarations: { 'font-family': 'Georgia, serif' } },
    { selector: '.badge', declarations: { color: 'rgb(12, 34, 56)' } },
  ]);
  try {
    const parent = element('DIV', 'parent');
    const badge = element('DIV', 'badge');
    parent.childNodes.push(badge);
    badge.parentNode = parent;
    const root = documentOf([parent]);
    harness.resolveTree(root, { viewport: VIEWPORT });

    const descriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[badge, ['::before']]]),
      styleResolver: harness,
      viewport: VIEWPORT,
      pseudoHooks: {
        getPseudoStyle: () => ({}),
        getPseudoContent: () => '"x"',
      },
    });
    const before = descriptorFor(descriptors, '::before');
    assert.equal(before.style.fontFamily, 'Georgia, serif');
  } finally {
    harness.dispose();
  }
});

test('kernel plain pseudo style without a declared font-family leaves fontFamily unset', () => {
  const harness = createKernelTestHarness([
    { selector: '.badge', declarations: { color: 'rgb(12, 34, 56)', 'font-size': '18px' } },
  ]);
  try {
    const badge = element('DIV', 'badge');
    const root = documentOf([badge]);
    harness.resolveTree(root, { viewport: VIEWPORT });

    const descriptors = createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap([[badge, ['::before']]]),
      styleResolver: harness,
      viewport: VIEWPORT,
      pseudoHooks: {
        getPseudoStyle: () => ({}),
        getPseudoContent: () => '"x"',
      },
    });
    const before = descriptorFor(descriptors, '::before');
    assert.equal(before.style.fontFamily, undefined);
    assert.equal(before.style.fontSize, 18, 'other inherited fields still resolve');
  } finally {
    harness.dispose();
  }
});

test('kernel side-table faults during font-family inheritance fail closed', () => {
  const harness = createKernelTestHarness([
    { selector: '.badge', declarations: { 'font-family': 'monospace' } },
  ]);
  try {
    const badge = element('DIV', 'badge');
    const root = documentOf([badge]);
    harness.resolveTree(root, { viewport: VIEWPORT });

    const fault = new StyleKernelResolverError(
      'injected side-table fault',
      STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      { operation: 'getStyleRecordV2SideTables' },
    );
    const faulty = {
      resolveNode: (...args) => harness.resolveNode(...args),
      getStyleRecordV2: (...args) => harness.getStyleRecordV2(...args),
      getStyleRecordV2SideTables() { throw fault; },
      resolvePseudo: (...args) => harness.resolvePseudo(...args),
      getPseudoContent: (...args) => harness.getPseudoContent(...args),
    };

    assert.throws(
      () => createPseudoElementsFromLayout({
        root,
        layoutPseudos: layoutMap([[badge, ['::before']]]),
        styleResolver: faulty,
        viewport: VIEWPORT,
        pseudoHooks: {
          getPseudoStyle: () => ({}),
          getPseudoContent: () => '"x"',
        },
      }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      'kernel side-table faults must propagate instead of degrading to undefined fontFamily',
    );
  } finally {
    harness.dispose();
  }
});
