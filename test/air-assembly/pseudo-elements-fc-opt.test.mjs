import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PSEUDO_LAYOUT_ELEMENTS,
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
  createPseudoElementsFromLayout,
  isPseudoLayoutNode,
  normalizePseudoName,
} from '../../src/air-assembly/pseudo-elements.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SOURCE_URL = new URL('../../src/air-assembly/pseudo-elements.mjs', import.meta.url);

const root = { nodeType: 1, tagName: 'DIV', childNodes: [] };

function layoutMap() {
  return new Map([[root, new Map([['::before', { x: 0, y: 0, w: 10, h: 10 }]])]]);
}

function expectTypedCause(cause) {
  return (err) => err instanceof StyleKernelResolverError
    && typeof err.code === 'string'
    && err.cause === cause;
}

test('pseudo bridge exports and CSS spec non-exceptional defaults are preserved', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.deepEqual([...PSEUDO_LAYOUT_ELEMENTS], ['::before', '::after']);
  assert.equal(normalizePseudoName('::before'), '::before');
  assert.equal(normalizePseudoName('bad'), null);
  assert.equal(isPseudoLayoutNode({ pseudo: '::before', pseudoOf: root }), true);

  assert.equal(adaptPseudoContentForLayout(null), 'none');
  assert.equal(adaptPseudoContentForPaint(null), '');
  assert.equal(adaptPseudoContentForLayout({ kind: 'normal' }), 'none');
  assert.equal(adaptPseudoContentForPaint({ kind: 'normal' }), '');
  assert.equal(adaptPseudoContentForLayout({ kind: 'none' }), 'none');
  assert.equal(adaptPseudoContentForPaint({ kind: 'none' }), '');
  assert.equal(adaptPseudoContentForLayout('none'), 'none');
});

test('getPseudoBox throw fails closed with typed cause and never calls getPseudoStyle fallback', () => {
  const injected = new Error('boom box');
  let styleFallbackCalls = 0;
  const getPseudoStyle = () => {
    styleFallbackCalls += 1;
    return { display: 'block' };
  };
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      pseudoHooks: {
        getPseudoBox() { throw injected; },
        getPseudoStyle,
        getPseudoContent: () => '"x"',
      },
    }),
    expectTypedCause(injected),
  );
  assert.equal(styleFallbackCalls, 0, 'getPseudoStyle fallback leg must never run after getPseudoBox throws');
});

test('getPseudoStyle and getPseudoContent hook throws propagate typed cause without empty fallback', () => {
  const styleFault = new Error('boom style');
  let contentCalls = 0;
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      pseudoHooks: {
        getPseudoStyle() { throw styleFault; },
        getPseudoContent() {
          contentCalls += 1;
          return '"should-not-reach"';
        },
      },
    }),
    expectTypedCause(styleFault),
  );
  assert.equal(contentCalls, 0);

  const contentFault = new TypeError('boom content');
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      pseudoHooks: {
        getPseudoStyle: () => ({ display: 'inline' }),
        getPseudoContent() { throw contentFault; },
      },
    }),
    expectTypedCause(contentFault),
  );
});

test('resolver getters and side-table faults throw typed cause instead of cache/interner fallback', () => {
  const v2Fault = new Error('getStyleRecordV2 fault');
  let sideLookupCalls = 0;
  const v1Row = new Uint32Array(80);
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      styleResolver: {
        getStyleRecordV2() { throw v2Fault; },
        _lookupSideEntry() {
          sideLookupCalls += 1;
          return { styleRecordV2: new Uint32Array(128) };
        },
      },
      pseudoHooks: {
        getPseudoBox: () => v1Row,
        getPseudoContent: () => '"x"',
      },
    }),
    expectTypedCause(v2Fault),
  );
  assert.equal(sideLookupCalls, 0, 'cache/_lookupSideEntry fallback must never run after getStyleRecordV2 throws');

  const tablesFault = new Error('side tables fault');
  const v2Row = new Uint32Array(128);
  v2Row[117] = 1;
  let tablesCalls = 0;
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      styleResolver: {
        resolveNode: () => v2Row,
        getStyleRecordV2SideTables() {
          tablesCalls += 1;
          throw tablesFault;
        },
      },
      pseudoHooks: {
        getPseudoStyle: () => ({ display: 'block' }),
        getPseudoContent: () => '"x"',
      },
    }),
    expectTypedCause(tablesFault),
  );
  assert.equal(tablesCalls, 1);
});

test('throwing style getters and geometry lookup exceptions are not swallowed', () => {
  const getterFault = new Error('style getter exploded');
  const throwingStyle = {};
  Object.defineProperty(throwingStyle, 'style', {
    get() { throw getterFault; },
    enumerable: true,
  });
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: layoutMap(),
      pseudoHooks: {
        getPseudoStyle: () => throwingStyle,
        getPseudoContent: () => '"x"',
      },
    }),
    expectTypedCause(getterFault),
  );

  const boxFault = new Error('layout box map get failed');
  const badMap = layoutMap();
  badMap.get = () => { throw boxFault; };
  assert.throws(
    () => createPseudoElementsFromLayout({
      root,
      layoutPseudos: badMap,
      styleResolver: {
        resolvePseudo: () => ({}),
        getPseudoContent: () => null,
      },
    }),
    (err) => err === boxFault || (err instanceof StyleKernelResolverError && err.cause === boxFault),
  );
});

test('source carries no swallow catch and kernel resolver error code stays intact', () => {
  const source = readFileSync(SOURCE_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'LF endings required');
  assert.equal(/node:/.test(source), false, 'target src must have 0 node: imports');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*(?:return\b|continue;?)/.test(source), false, 'no catch returning fallback');
  assert.equal(STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'STYLE_KERNEL_RESOLVER_RESOLVE_FAILED');
});
