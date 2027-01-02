// COMPSTYLEFC ADR-037: zero catch swallows and zero error-path fallbacks in
// src/air-webhost/computed-style.mjs. Every case below injects a real failure
// (host getter, geometry hook, resolver method, or value coercion) and asserts
// that a typed error is thrown/propagated with `cause` (or the original kernel
// error itself) and that the former fallback path is NEVER invoked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  COMPUTED_STYLE_PROPERTIES,
  ComputedStyleSnapshot,
  createComputedStyleService,
} from '../../src/air-webhost/computed-style.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const MODULE_PATH = fileURLToPath(new URL('../../src/air-webhost/computed-style.mjs', import.meta.url));
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function docWithDiv() {
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  return { doc, el: doc.getElementById('x') };
}

function validRow() {
  const row = new Uint32Array(128);
  row[0] = 1;
  row[SIDE_TABLE_REF_WORD.transforms] = 1;
  return row;
}

const TRANSFORM_SIDE_TABLES = {
  transforms: [{
    matrix: [1, 0, 0, 1, 0, 0],
    translatePercentX: 0.5,
    translatePercentCrossY: 0,
    translatePercentCrossX: 0,
    translatePercentY: 0.25,
  }],
};

test('COMPSTYLEFC contract: BASE_SHA literal, exports, arities, LF source, and no node: imports', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(typeof createComputedStyleService, 'function');
  assert.equal(createComputedStyleService.length, 0);
  assert.equal(typeof ComputedStyleSnapshot, 'function');
  assert.ok(Array.isArray(COMPUTED_STYLE_PROPERTIES) && COMPUTED_STYLE_PROPERTIES.length > 0);
  const text = readFileSync(MODULE_PATH, 'utf8');
  assert.equal(text.includes('\r'), false, 'computed-style.mjs must be pure LF');
  assert.equal(/from\s+['"]node:/.test(text), false, 'zero node: imports in computed-style.mjs');
});

test('COMPSTYLEFC mutation negative: layoutOf throws and _layoutRect/getBoundingClientRect fallbacks are NEVER called', () => {
  const { doc, el } = docWithDiv();
  const cause = new Error('injected layoutOf failure');
  let layoutRectFallbackCalls = 0;
  let bcrFallbackCalls = 0;
  el._layoutRect = () => { layoutRectFallbackCalls += 1; return { width: 100, height: 50 }; };
  el.getBoundingClientRect = () => { bcrFallbackCalls += 1; return { width: 100, height: 50 }; };
  const row = validRow();
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    layoutOf: () => { throw cause; },
    resolver: {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => TRANSFORM_SIDE_TABLES,
    },
  });
  try {
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_LAYOUT_BOX_FAILED'
        && err.cause === cause,
    );
    assert.equal(layoutRectFallbackCalls, 0, '_layoutRect fallback must never run after layoutOf throws');
    assert.equal(bcrFallbackCalls, 0, 'getBoundingClientRect fallback must never run after layoutOf throws');
  } finally {
    service.dispose();
  }
});

test('COMPSTYLEFC mutation negative: layoutOf width=0 still probes secondary geometry without error swallowing, throwing getters fail closed', () => {
  const { doc, el } = docWithDiv();
  const cause = new Error('injected getBoundingClientRect failure');
  const row = validRow();
  el.getBoundingClientRect = () => { throw cause; };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    layoutOf: () => ({ width: 0, height: 0 }),
    resolver: {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => TRANSFORM_SIDE_TABLES,
    },
  });
  try {
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_LAYOUT_BOX_FAILED'
        && err.cause === cause,
    );
  } finally {
    service.dispose();
  }
});

test('COMPSTYLEFC mutation negative: ordinary getStyleRecordV2 throw never falls back to initialValues snapshot', () => {
  const { doc, el } = docWithDiv();
  const cause = new Error('injected getStyleRecordV2 failure');
  let resolveCalls = 0;
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: {
      resolveNode: () => { resolveCalls += 1; return validRow(); },
      getStyleRecordV2: () => { throw cause; },
      getStyleRecordV2SideTables: () => ({}),
    },
  });
  try {
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_V2_ROW_READ_FAILED'
        && err.cause === cause,
    );
    assert.ok(resolveCalls >= 1, 'resolver resolveNode ran before the failing row read');
  } finally {
    service.dispose();
  }
});

test('COMPSTYLEFC mutation negative: getResolver supplier failure never keeps/uses previous borrowedResolver', () => {
  const { doc, el } = docWithDiv();
  const cause = new Error('injected getResolver failure');
  let borrowedRowReads = 0;
  const borrowed = {
    getStyleRecordV2: () => { borrowedRowReads += 1; return validRow(); },
  };
  let fail = false;
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: borrowed,
    getResolver: () => {
      if (fail) throw cause;
      return borrowed;
    },
  });
  try {
    assert.ok(service.getComputedStyle(el), 'initial read with healthy supplier succeeds');
    fail = true;
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_RESOLVER_SUPPLIER_FAILED'
        && err.cause === cause,
    );
    assert.equal(borrowedRowReads, 1, 'borrowed resolver row read only on the healthy call, never on supplier failure');
  } finally {
    service.dispose();
  }
});

test('COMPSTYLEFC mutation negative: non-kernel kernel-view faults (getComputedExtraStyle) propagate with cause; kernel errors propagate unchanged', () => {
  const { doc, el } = docWithDiv();
  const row = validRow();
  const plainCause = new Error('injected extras getter failure');
  let extrasCalls = 0;
  const resolver = {
    resolveNode: () => row,
    getStyleRecordV2: () => row,
    getStyleRecordV2SideTables: () => ({}),
    getComputedExtraStyle: () => { extrasCalls += 1; throw plainCause; },
  };
  const service = createComputedStyleService({ doc, getViewport: () => VIEWPORT, resolver });
  try {
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_EXTRA_STYLE_FAILED'
        && err.cause === plainCause,
    );
    assert.equal(extrasCalls, 1);

    const kernelErr = new StyleKernelResolverError(
      'disposed kernel',
      STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      { operation: 'getComputedExtraStyle' },
    );
    const kernelView = {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => ({}),
      getComputedExtraStyle: () => { throw kernelErr; },
    };
    service.attachResolver(kernelView);
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err === kernelErr && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      'StyleKernelResolverError must propagate unchanged, never wrapped or swallowed',
    );
  } finally {
    service.dispose();
  }
});

test('COMPSTYLEFC mutation negative: flushStylesIfDirty and getViewport and getPseudoStates throws are never best-effort swallowed', () => {
  const { doc, el } = docWithDiv();
  const row = validRow();
  const baseResolver = {
    resolveNode: () => row,
    getStyleRecordV2: () => row,
    getStyleRecordV2SideTables: () => ({}),
  };

  const flushCause = new Error('flush failed');
  doc.markDirty(el, 1);
  const flushService = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: baseResolver,
    flushStylesIfDirty: () => { throw flushCause; },
  });
  try {
    assert.throws(
      () => flushService.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_DIRTY_FLUSH_FAILED'
        && err.cause === flushCause,
    );
  } finally {
    flushService.dispose();
  }

  const viewportCause = new Error('viewport failed');
  const viewportService = createComputedStyleService({
    doc,
    getViewport: () => { throw viewportCause; },
    resolver: baseResolver,
  });
  try {
    assert.throws(
      () => viewportService.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_VIEWPORT_FAILED'
        && err.cause === viewportCause,
    );
  } finally {
    viewportService.dispose();
  }

  const pseudoCause = new Error('pseudo states failed');
  const pseudoService = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    getPseudoStates: () => { throw pseudoCause; },
    resolver: baseResolver,
  });
  try {
    assert.throws(
      () => pseudoService.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_PSEUDO_STATES_FAILED'
        && err.cause === pseudoCause,
    );
  } finally {
    pseudoService.dispose();
  }
});

test('COMPSTYLEFC contract preserved: CSSOM unknown-property "" and no-row CSS initial values still work without exceptions', () => {
  const { doc, el } = docWithDiv();
  const row = validRow();
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: {
      resolveNode: () => row,
      getStyleRecordV2: () => row,
      getStyleRecordV2SideTables: () => ({}),
    },
  });
  try {
    const snap = service.getComputedStyle(el);
    assert.equal(snap.getPropertyValue('not-a-real-property'), '');
    assert.equal(snap.getPropertyValue(null), '');
    assert.equal(snap.getPropertyValue(Symbol('k')), '');
    assert.equal(snap.getPropertyPriority('color'), '');
  } finally {
    service.dispose();
  }

  const resolverless = createComputedStyleService({ doc, getViewport: () => VIEWPORT });
  try {
    const snap = resolverless.getComputedStyle(el);
    assert.equal(snap.getPropertyValue('font-size'), '16px', 'CSS initial font-size when no v2 row exists');
  } finally {
    resolverless.dispose();
  }
});
