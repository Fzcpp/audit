// M493 S6-5d: computed-style v1 retirement (v2-only reads).
//
// src/air-webhost/computed-style.mjs must read every computed-style property
// from StyleRecord v2 rows (128-word Uint32Array) plus the resolver's typed v2
// side tables. The legacy 80-word v1 StyleRecord fallback is deleted: no
// `readStyleF32(` / `readStyleU32(` / `readStyleI32(` call sites remain, no v1
// record slots are read. An element without a v2 row resolves to CSS initial
// values, while a row rejected by strict v2 decode throws (ADR-037, never a
// fallback initial-value snapshot).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  COMPUTED_STYLE_INITIAL_VALUES,
  COMPUTED_STYLE_PROPERTIES,
  ComputedStyleSnapshot,
  createComputedStyleService,
  getSnapshotFastPathAdoptions,
} from '../../src/air-webhost/computed-style.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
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
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';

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

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = resolve(HERE, '../../src/air-webhost/computed-style.mjs');
const VIEWPORT = { width: 800, height: 600, dpr: 1 };

function readModuleText() {
  return readFileSync(MODULE_PATH, 'utf8');
}

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function makeService(css, bodyHtml) {
  const doc = buildDocumentFromHtml(
    `<html><head><style>${css}</style></head><body>${bodyHtml}</body></html>`,
  );
  const harness = createKernelTestHarness(compileCssTextsToRules([css]).rules);
  const resolver = {
    resolveNode: (node, opts) => {
      let top = node;
      while (top && top.parentNode) top = top.parentNode;
      harness.resolveTree(top, { viewport: opts && opts.viewport ? opts.viewport : VIEWPORT, allowNodeErrors: true });
      return harness.getStyleRecordV2(node);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, opts),
    invalidate: () => 0,
    dispose: () => harness.dispose(),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver,
  });
  return { doc, resolver, service };
}

test('M493 S6-5d: computed-style.mjs has zero v1 StyleRecord slot-read call sites', () => {
  const code = stripComments(readModuleText());
  for (const symbol of ['readStyleF32', 'readStyleU32', 'readStyleI32']) {
    const callSites = code.match(new RegExp(`\\b${symbol}\\s*\\(`, 'g')) || [];
    assert.equal(
      callSites.length,
      0,
      `computed-style.mjs must not call ${symbol}(${')'} (v1 StyleRecord slot read), found ${callSites.length}`,
    );
  }
  // No v1 StyleRecord construction / v1 slot table / v1 contract import either.
  assert.equal(/\bcreateStyleRecord\s*\(/.test(code), false, 'no v1 StyleRecord allocation');
  assert.equal(/\bSTYLE_U32\b/.test(code), false, 'no v1 STYLE_U32 slot table');
  assert.equal(
    /style-contract\.mjs/.test(code),
    false,
    'no v1 style-contract.mjs import (v2 reads only)',
  );
  // The v2 read surface is the one in use.
  assert.match(code, /\bgetStyleRecordV2\b/, 'reads StyleRecord v2 rows');
  assert.match(code, /\bgetStyleRecordV2SideTables\b/, 'reads the v2 side tables');
});

test('M493 S6-5d: module loads in ESM and all named exports remain', async () => {
  const mod = await import(pathToFileURL(MODULE_PATH).href);
  for (const name of [
    'COMPUTED_STYLE_INITIAL_VALUES',
    'COMPUTED_STYLE_PROPERTIES',
    'ComputedStyleSnapshot',
    'createComputedStyleService',
    'getSnapshotFastPathAdoptions',
  ]) {
    assert.ok(name in mod, `missing named export ${name}`);
  }
  assert.equal(mod.createComputedStyleService, createComputedStyleService);
  assert.equal(mod.ComputedStyleSnapshot, ComputedStyleSnapshot);
  assert.equal(mod.COMPUTED_STYLE_PROPERTIES, COMPUTED_STYLE_PROPERTIES);
  assert.equal(mod.COMPUTED_STYLE_INITIAL_VALUES, COMPUTED_STYLE_INITIAL_VALUES);
  assert.equal(typeof mod.getSnapshotFastPathAdoptions(), 'number');
  const text = readModuleText();
  assert.equal(/from\s+['"]node:/.test(text), false, 'zero node: imports in src module');
  assert.equal(text.includes('\r'), false, 'module is LF-normalized');
});

test('M493 S6-5d: representative computed properties read from real kernel StyleRecord v2 rows', () => {
  const css = `
    html, body { margin: 0; }
    .card {
      display: flex;
      position: relative;
      width: 50%;
      height: 40px;
      margin: 10px 20px 30px 40px;
      padding: 1px 2px 3px 4px;
      color: rgb(1, 2, 3);
      background-color: rgb(200, 100, 50);
      opacity: 0.5;
      z-index: 7;
      visibility: hidden;
      font-size: 20px;
      transform: translateX(10px) scale(2);
      filter: blur(4px) brightness(1.2);
    }
  `;
  const { doc, resolver, service } = makeService(css, '<div id="c" class="card"></div>');
  const el = doc.getElementById('c');

  // The resolver really produced a 128-word v2 row for this node.
  resolver.resolveNode(el, { viewport: VIEWPORT });
  const row = resolver.getStyleRecordV2(el);
  assert.ok(row instanceof Uint32Array, 'kernel resolver produced a StyleRecord v2 row');
  assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS);
  const tables = resolver.getStyleRecordV2SideTables();
  assert.ok(tables && typeof tables === 'object', 'v2 side tables available');
  assert.ok(Array.isArray(tables.transforms) && tables.transforms.length > 0);
  assert.ok(Array.isArray(tables.filters) && tables.filters.length > 0);

  const snap = service.getComputedStyle(el);
  assert.equal(snap.display, 'flex');
  assert.equal(snap.color, 'rgb(1, 2, 3)');
  assert.equal(snap.opacity, '0.5');
  assert.equal(snap.width, '50%');
  assert.equal(snap.margin, '10px 20px 30px 40px');
  assert.equal(snap.marginTop, '10px');
  assert.equal(snap.fontSize, '20px');
  assert.equal(snap.zIndex, '7');
  assert.equal(snap.transform, 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(snap.filter, 'blur(4px) brightness(1.2)');
  assert.equal(snap.visibility, 'hidden');
  // getPropertyValue reads the same v2-derived values.
  assert.equal(snap.getPropertyValue('display'), 'flex');
  assert.equal(snap.getPropertyValue('color'), 'rgb(1, 2, 3)');
  assert.equal(snap.getPropertyValue('opacity'), '0.5');
  assert.equal(snap.getPropertyValue('width'), '50%');
  assert.equal(snap.getPropertyValue('margin-top'), '10px');
  assert.equal(snap.getPropertyValue('font-size'), '20px');
  assert.equal(snap.getPropertyValue('z-index'), '7');
  assert.equal(snap.getPropertyValue('transform'), 'matrix(2, 0, 0, 2, 10, 0)');
  assert.equal(snap.getPropertyValue('filter'), 'blur(4px) brightness(1.2)');
  assert.equal(snap.getPropertyValue('visibility'), 'hidden');
  service.dispose();
});

test('M493 S6-5d: v2 side rows drive transform/filter/visibility and defaults without a v1 record', () => {
  const css = `
    html, body { margin: 0; }
    .plain { color: rgb(9, 8, 7); }
    .fx { transform: translateY(4px); filter: grayscale(1); visibility: collapse; z-index: auto; }
  `;
  const { doc, service } = makeService(
    css,
    '<div id="p" class="plain"></div><div id="f" class="fx"></div>',
  );
  const plain = service.getComputedStyle(doc.getElementById('p'));
  assert.equal(plain.display, 'block');
  assert.equal(plain.position, 'static');
  assert.equal(plain.opacity, '1');
  assert.equal(plain.zIndex, 'auto');
  assert.equal(plain.transform, 'none');
  assert.equal(plain.filter, 'none');
  assert.equal(plain.visibility, 'visible');
  assert.equal(plain.width, 'auto');
  assert.equal(plain.marginTop, '0px');

  const fx = service.getComputedStyle(doc.getElementById('f'));
  assert.equal(fx.transform, 'matrix(1, 0, 0, 1, 0, 4)');
  assert.equal(fx.filter, 'grayscale(1)');
  assert.equal(fx.visibility, 'collapse');
  assert.equal(fx.zIndex, 'auto');
  service.dispose();
});

test('M493 S6-5d: a node with only a retired 80-word record and no v2 row fails closed to initial values', () => {
  // A resolver that only knows a retired 80-word buffer record (no
  // getStyleRecordV2) must never leak legacy slot values into a snapshot.
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  const el = doc.getElementById('x');
  const buffer = new ArrayBuffer(80 * 4);
  const u32 = new Uint32Array(buffer);
  const f32 = new Float32Array(buffer);
  u32[0] = 4; // legacy display slot
  f32[31] = 0.25; // legacy opacity slot
  f32[24] = 123; // legacy width slot
  const v1Record = { buffer, u32, f32 };
  const v1OnlyResolver = {
    resolveNode: () => v1Record,
    _resolveNodeEntry: () => ({
      node: el,
      record: v1Record,
      effective: new Map(),
      rawCustom: new Map(),
    }),
    _prepareContext: () => ({ viewport: VIEWPORT, pseudoStates: null, contextKey: 'v1-only' }),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: v1OnlyResolver,
  });
  const snap = service.getComputedStyle(el);
  // Fail closed: CSS initial/default values, never the v1 slot values.
  assert.equal(snap.display, 'block');
  assert.equal(snap.opacity, '1');
  assert.equal(snap.width, 'auto');
  assert.equal(snap.color, 'rgb(0, 0, 0)');
  assert.equal(snap.fontSize, '16px');
  service.dispose();
});

test('M493 S6-5d: a v2 row rejected by the strict decode contract fails closed with a thrown typed error', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="x"></div></body></html>');
  const el = doc.getElementById('x');
  const badRow = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  badRow[0] = 99; // unsupported schema rev
  badRow[93] = 0x3f800000; // COLOR_R = 1.0 (must never be returned)
  badRow[96] = 0x3f800000; // COLOR_A = 1.0
  badRow[75] = 1; // FONT_SIZE_KIND scalar
  badRow[76] = 0x42200000; // FONT_SIZE = 40
  const fakeResolver = {
    resolveNode: () => badRow,
    getStyleRecordV2: () => badRow,
    getStyleRecordV2SideTables: () => ({}),
  };
  const service = createComputedStyleService({
    doc,
    getViewport: () => VIEWPORT,
    resolver: fakeResolver,
  });
  try {
    assert.throws(
      () => service.getComputedStyle(el),
      (err) => err.name === 'ComputedStyleError'
        && err.code === 'COMPUTED_STYLE_V2_DECODE_FAILED'
        && err.cause && err.cause.name === 'StyleRecordV2DecodeError',
    );
  } finally {
    service.dispose();
  }
});
