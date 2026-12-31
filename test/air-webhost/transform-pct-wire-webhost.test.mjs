import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirWebHost, createComputedStyleService } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { layoutTree } from '../air-layout/helpers.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { STYLE_U32, writeStyleU32, createStyleRecord } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

const VP = { width: 1000, height: 900 };

function makeResolver(cssTexts) {
  const compiled = compileCssTextsToRules(cssTexts);
  const resolver = new StyleResolver();
  resolver.setRules(compiled.rules);
  resolver.setKeyframes(compiled.keyframes || []);
  return resolver;
}

test('m947 getComputedStyle serializes percent-translate record as matrix(1, 0, 0, 1, -100, 0)', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style>#box { position: absolute; left: 50%; top: 10px; width: 200px; height: 80px; transform: translateX(-50%); }</style></head><body><div id="box"></div></body></html>',
  );
  const el = doc.getElementById('box');
  const resolver = new StyleResolver();
  resolver.setRules(compileCssTextsToRules([
    '#box { position: absolute; left: 50%; top: 10px; width: 200px; height: 80px; transform: translateX(-50%); }',
  ]).rules);
  const res = resolver.resolveTree(doc.documentElement, { viewport: VP });
  const layout = layoutTree(doc.documentElement, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
    sideTables: res.sideTables,
  });
  doc._layoutProvider = (n) => layout.nodes.get(n);

  const host = createAirWebHost({ doc, viewport: VP });
  try {
    host.attachStyleResolver(resolver);
    const value = host.window.getComputedStyle(el).transform;
    assert.equal(value, 'matrix(1, 0, 0, 1, -100, 0)');
    assert.equal(host.window.getComputedStyle(el).getPropertyValue('transform'), 'matrix(1, 0, 0, 1, -100, 0)');
  } finally {
    host.dispose();
  }

  const svc = createComputedStyleService({
    doc,
    getViewport: () => VP,
    resolver,
    layoutOf: (n) => layout.nodes.get(n),
  });
  assert.equal(svc.getComputedStyle(el).transform, 'matrix(1, 0, 0, 1, -100, 0)');
});

test('m947 getComputedStyle bare host (no layout) returns matrix string without throwing on % records', () => {
  const doc = buildDocumentFromHtml(
    '<html><head><style>#a { transform: translateX(-50%) scale(2); } #b { transform: translateX(20px); } #c { transform: none; }</style></head><body><div id="a"></div><div id="b"></div><div id="c"></div></body></html>',
  );
  const resolver = makeResolver([
    '#a { transform: translateX(-50%) scale(2); } #b { transform: translateX(20px); } #c { transform: none; }',
  ]);
  const host = createAirWebHost({ doc, viewport: VP, styleResolver: resolver });
  try {
    const a = host.window.getComputedStyle(doc.getElementById('a')).transform;
    assert.ok(typeof a === 'string' && a.startsWith('matrix(') && a.endsWith(')'), `expected matrix() string, got ${a}`);
    assert.equal(host.window.getComputedStyle(doc.getElementById('b')).transform, 'matrix(1, 0, 0, 1, 20, 0)');
    assert.equal(host.window.getComputedStyle(doc.getElementById('c')).transform, 'none');
  } finally {
    host.dispose();
  }
});

test('m287: transform fallback path parses a declared transform into matrix() without side-table matrices', () => {
  // Inline-only document with no resolver: buildSnapshotValues falls through
  // to parseTransform(transformRaw, { parentFontSize, rootFontSize, viewport }).
  // A missing parentFontSize binding used to throw ReferenceError inside the
  // try/catch and silently return the raw transform text.
  {
    const doc = buildDocumentFromHtml('<html><body><div id="x" style="transform: translateX(10px)"></div></body></html>');
    const svc = createComputedStyleService({
      doc,
      getViewport: () => VP,
    });
    const value = svc.getComputedStyle(doc.getElementById('x')).transform;
    assert.equal(value, 'matrix(1, 0, 0, 1, 10, 0)');
    svc.dispose();
  }
  // Resolver entry with no record/side tables and an effective transform
  // declaration takes the same fallback branch.
  {
    const doc = buildDocumentFromHtml('<html><body><div id="y"></div></body></html>');
    const el = doc.getElementById('y');
    const svc = createComputedStyleService({
      doc,
      getViewport: () => VP,
      resolver: {
        _resolveNodeEntry: () => ({
          node: el,
          record: null,
          effective: new Map([['transform', 'translateX(10px)']]),
          rawCustom: new Map(),
          fontSize: 16,
          rootFontSizeForChildren: 16,
          color: { r: 0, g: 0, b: 0, a: 1 },
        }),
        _prepareContext: () => ({ viewport: VP, pseudoStates: null, contextKey: 'test' }),
        resolveNode: () => null,
      },
    });
    assert.equal(svc.getComputedStyle(el).transform, 'matrix(1, 0, 0, 1, 10, 0)');
    svc.dispose();
  }
});

test('m947 getComputedStyle handles plain matrix arrays, non-array side tables and hostile records fail-soft', () => {
  const doc = buildDocumentFromHtml('<div id="x"></div>');
  const el = doc.getElementById('x');
  const record = createStyleRecord();
  writeStyleU32(record, STYLE_U32.TRANSFORM_REF, 0);

  const svcFor = (transforms, extra = {}) => createComputedStyleService({
    doc,
    getViewport: () => VP,
    layoutOf: () => ({ x: 500, y: 0, w: 200, h: 80, ...(extra.box || {}) }),
    resolver: {
      _tables: { transforms },
      _resolveNodeEntry: () => ({
        node: el,
        record,
        effective: new Map([['transform', 'translateX(-50%)']]),
        rawCustom: new Map(),
        fontSize: 16,
        rootFontSizeForChildren: 16,
        color: { r: 0, g: 0, b: 0, a: 1 },
        sideTables: { transforms },
      }),
      _prepareContext: () => ({ viewport: VP, pseudoStates: null, contextKey: 'test' }),
      resolveNode: () => record,
    },
  });

  const plain = svcFor([[1, 0, 0, 1, 7, 8]]).getComputedStyle(el).transform;
  assert.equal(plain, 'matrix(1, 0, 0, 1, 7, 8)');

  const mapTable = new Map([[0, { matrix: [1, 0, 0, 1, 0, 0], pctW: [-50, 0], pctH: [0, 0] }]]);
  assert.equal(svcFor(mapTable).getComputedStyle(el).transform, 'matrix(1, 0, 0, 1, -100, 0)');

  const selfRec = { pctW: [-50, 0] };
  selfRec.matrix = selfRec;
  const hostile = {};
  Object.defineProperty(hostile, 'matrix', { get() { throw new Error('boom'); } });
  for (const bad of [selfRec, hostile, { matrix: [1, 2] }, null]) {
    const value = svcFor([bad]).getComputedStyle(el).transform;
    assert.equal(typeof value, 'string');
  }
});
