// CSB2 (CATCHSWALLOW P1-8): rust-layout env hooks must rethrow
// StyleKernelResolverError instead of swallowing it into layout defaults.
// The layout-options hooks (CS-B) rethrow the kernel resolver error; this file
// pins the second layer (rust-layout env-hook catches + engine side-table
// snapshot) so a kernel row/ABI failure fails the layout pass instead of
// silently degrading (e.g. "margin auto = false").
import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutTree } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function len(spec) {
  if (typeof spec === 'number') return { value: spec, unit: 'px' };
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto' || s === 'none') return s;
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

function makeV2Style(spec = {}) {
  const fields = {};
  for (const prop of ['width', 'height', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft']) {
    if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  }
  for (const prop of ['display', 'whiteSpace', 'overflow', 'overflowX', 'overflowY']) {
    if (spec[prop] !== undefined) fields[prop] = spec[prop];
  }
  if (spec.fontSize !== undefined) fields.fontSize = spec.fontSize;
  return encodeStyleRecordV2(fields);
}

function el(spec, children = [], extra = {}) {
  const node = Object.assign({
    tag: 'DIV',
    nodeType: 1,
    children,
    childNodes: children,
    styleRecordV2: makeV2Style(spec || {}),
  }, extra);
  for (const child of children) if (child && typeof child === 'object') child.parentNode = node;
  return node;
}

function text(value, spec = {}) {
  return {
    type: 'text',
    nodeType: 3,
    text: value,
    textContent: value,
    styleRecordV2: makeV2Style(spec),
  };
}

const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);
const VIEWPORT = { width: 300, height: 200 };

function opts(extra = {}) {
  return { getStyleRecord, viewport: VIEWPORT, ...extra };
}

function kernelError(code = STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED) {
  return new StyleKernelResolverError('kernel row unsupported', code, {});
}

function assertKernelErrorPropagates(fn, label) {
  let calls = 0;
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleKernelResolverError, `${label}: expected StyleKernelResolverError, got ${err && err.name}`);
    assert.equal(err.code, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED, `${label}: code`);
    return true;
  });
  return calls;
}

const AB_FONT_BYTES = encodeFontAsset({
  version: 2,
  unitsPerEm: 1000,
  fontSizePx: 16,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  xHeightUnits: 500,
  faceIndex: 0,
  fontHash: 0x12340001,
  metricAlgoVersion: 1,
  shapingFlags: 0,
  codePoints: [0x20, 0x41, 0x42],
  advancesUnits: [250, 600, 600],
});

// ---------------------------------------------------------------------------
// Per-hook fail-closed: StyleKernelResolverError must propagate
// ---------------------------------------------------------------------------

test('CSB2: env.getMarginAuto StyleKernelResolverError propagates out of layoutTree', () => {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getMarginAuto: () => { throw kernelError(); },
  })), 'getMarginAuto');
});

test('CSB2: env.getVerticalAlign StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getVerticalAlign: () => { throw kernelError(); },
  })), 'getVerticalAlign');
});

test('CSB2: env.getAspectRatio StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getAspectRatio: () => { throw kernelError(); },
  })), 'getAspectRatio');
});

test('CSB2: env flex hooks StyleKernelResolverError propagate out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  for (const name of ['getFlexBasis', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder']) {
    assertKernelErrorPropagates(() => layoutTree(root, opts({
      [name]: () => { throw kernelError(); },
    })), name);
  }
});

test('CSB2: env.getMathLengthDecomps StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getMathLengthDecomps: () => { throw kernelError(); },
  })), 'getMathLengthDecomps');
});

test('CSB2: env.getRootFontSize StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getRootFontSize: () => { throw kernelError(); },
  })), 'getRootFontSize');
});

test('CSB2: env.getStyleRecord StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getStyleRecord: () => { throw kernelError(); },
  })), 'getStyleRecord');
});

test('CSB2: env.getStyleRecordV2 StyleKernelResolverError propagates out of layoutTree', () => {
  const child = el({ width: 80, height: 20 });
  delete child.styleRecordV2;
  const root = el({ width: 300 }, [child]);
  delete root.styleRecordV2;
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getStyleRecord: () => null,
    getStyleRecordV2: () => { throw kernelError(); },
  })), 'getStyleRecordV2');
});

test('CSB2: env.getStyleRecordV2SideTables StyleKernelResolverError propagates out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getStyleRecordV2SideTables: () => { throw kernelError(); },
  })), 'getStyleRecordV2SideTables');
});

test('CSB2: env pseudo hooks StyleKernelResolverError propagate out of layoutTree', () => {
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getPseudoStyle: () => { throw kernelError(); },
  })), 'getPseudoStyle');
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getPseudoBox: () => { throw kernelError(); },
  })), 'getPseudoBox');
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getPseudoStyle: () => el({ width: 10, height: 10 }).styleRecordV2,
    getPseudoContent: () => { throw kernelError(); },
  })), 'getPseudoContent');
});

test('CSB2: env.getTableStyle StyleKernelResolverError propagates out of layoutTree', () => {
  const cell = el({ display: 'table-cell', width: 100, height: 20 });
  const table = el({ display: 'table', width: 200 }, [cell]);
  assertKernelErrorPropagates(() => layoutTree(table, opts({
    getTableStyle: () => { throw kernelError(); },
  })), 'getTableStyle');
});

test('CSB2: env.getTableSpan StyleKernelResolverError propagates out of layoutTree', () => {
  const cell = el({ display: 'table-cell', width: 50, height: 20 });
  const row = el({ display: 'block' }, [cell]);
  row.styleRecordV2[STYLE_V2_WORD.SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  row.styleRecordV2[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row'];
  const table = el({ display: 'table', width: 200 }, [row]);
  assertKernelErrorPropagates(() => layoutTree(table, opts({
    getTableSpan: () => { throw kernelError(); },
  })), 'getTableSpan');
});

test('CSB2: env.getGridStyle StyleKernelResolverError propagates out of layoutTree', () => {
  const grid = el({ display: 'grid', width: 200 }, [el({ height: 20 })]);
  assertKernelErrorPropagates(() => layoutTree(grid, opts({
    getGridStyle: () => { throw kernelError(); },
  })), 'getGridStyle');
});

test('CSB2: env.getTextOverflow StyleKernelResolverError propagates out of layoutTree', () => {
  const t = text('hello', { fontSize: 16, whiteSpace: 'nowrap' });
  const wrap = el({ width: 100, whiteSpace: 'nowrap', overflow: 'hidden' }, [t]);
  assertKernelErrorPropagates(() => layoutTree(wrap, opts({
    getTextOverflow: () => { throw kernelError(); },
  })), 'getTextOverflow');
});

test('CSB2: env.getIntrinsicSize StyleKernelResolverError propagates out of layoutTree', () => {
  const img = el({ width: 10, height: 10 }, [], { tag: 'IMG' });
  const root = el({ width: 100 }, [img]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    getIntrinsicSize: () => { throw kernelError(); },
  })), 'getIntrinsicSize');
});

test('CSB2: env.resolveFontFamilyList StyleKernelResolverError propagates out of layoutTree', () => {
  const t = text('AB', { fontSize: 16 });
  const root = el({ width: 200 }, [t]);
  assertKernelErrorPropagates(() => layoutTree(root, opts({
    fontAssets: [{ family: 'Latin', bytes: AB_FONT_BYTES }],
    resolveFontFamilyList: () => { throw kernelError(); },
  })), 'resolveFontFamilyList');
});

test('CSB2: engine.getStyleRecordV2SideTables StyleKernelResolverError propagates from layoutTree', () => {
  const engine = createLayoutEngine({
    getStyleRecord,
    getStyleRecordV2SideTables: () => { throw kernelError(); },
  });
  const root = el({ width: 300 }, [el({ width: 80, height: 20 })]);
  assertKernelErrorPropagates(() => engine.layoutTree(root, { viewport: VIEWPORT }), 'engine sideTables');
  engine.dispose();
});

// ---------------------------------------------------------------------------
// Normal path stays intact; plain (non-kernel) host errors keep the legacy
// fail-soft fallback contract.
// ---------------------------------------------------------------------------

test('CSB2: normal env hook values still drive layout (margin auto centering)', () => {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  const res = layoutTree(root, opts({
    getMarginAuto: (node) => (node === box ? { left: true, right: true } : null),
  }));
  assert.equal(res.nodes.get(box).x, 110, 'auto margins center the 80px child in a 300px container');
});

test('CSB2: plain non-kernel host Error keeps the documented fail-soft fallback', () => {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  const res = layoutTree(root, opts({
    getMarginAuto: () => { throw new Error('boom'); },
  }));
  assert.equal(res.nodes.get(box).x, 0, 'non-kernel host error falls back to no auto margin');
});

test('CSB2: error identified only by STYLE_KERNEL_ code prefix also rethrows', () => {
  const box = el({ width: 80, height: 20 });
  const root = el({ width: 300 }, [box]);
  const coded = new Error('kernel coded');
  coded.code = STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED;
  assert.throws(() => layoutTree(root, opts({
    getMarginAuto: () => { throw coded; },
  })), (err) => err === coded);
});
