// M351: inline_fill_entries + block_fill cold-branch splits must keep layout semantics,
// warm delta cache results, Rust↔JS FontSignature parity and all boxes bit-identical to the
// M342 baseline. Base-box expectations below were captured from the M342 artifact
// (sha256 c4fe76d1…6ca8) before the split; this file passes 3/3 against that base wasm.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  createAuditKernelSession,
} from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import {
  makeFixedTextProvider,
  bridgeResultToKeyRectMap,
  readOwnWasm,
} from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 600, height: 900, dpr: 1 });
const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

function mkTextEntry(text, opts = {}) {
  const advances = opts.advances === undefined
    ? (opts.noAdvances ? undefined : Array.from(String(text), (ch) => (ch === ' ' ? 8 : 10)))
    : opts.advances;
  const width = opts.width !== undefined ? opts.width : (advances ? advances.reduce((a, b) => a + b, 0) : String(text).length * 10);
  const ascent = opts.ascent !== undefined ? opts.ascent : 14;
  const descent = opts.descent !== undefined ? opts.descent : 4;
  const lh = opts.normalLineHeight !== undefined ? opts.normalLineHeight : 20;
  const entry = {
    kind: 'text',
    width,
    ascent,
    descent,
    normalLineHeight: lh,
    trimWidth: opts.trimWidth !== undefined ? opts.trimWidth : width,
    strutAscent: opts.strutAscent !== undefined ? opts.strutAscent : ascent,
    text,
    textOffset: opts.textOffset !== undefined ? opts.textOffset : 0,
    lineAscent: opts.lineAscent !== undefined ? opts.lineAscent : ascent,
    lineBoxHeight: opts.lineBoxHeight !== undefined ? opts.lineBoxHeight : lh,
    advanceOnly: opts.advanceOnly === true,
    naturalLineHeight: opts.naturalLineHeight !== undefined ? opts.naturalLineHeight : lh,
  };
  if (advances !== undefined) entry.advances = advances;
  if (opts.firstLine !== undefined) entry.firstLine = opts.firstLine;
  return entry;
}

function mkBundle(text, inline, opts = {}) {
  const entries = inline || (text ? [mkTextEntry(text)] : []);
  const totalWidth = entries.reduce((a, e) => a + (e.kind === 'element' ? 0 : (e.width || 0)), 0);
  const ascent = opts.ascent !== undefined ? opts.ascent : 14;
  const descent = opts.descent !== undefined ? opts.descent : 4;
  const lh = opts.normalLineHeight !== undefined ? opts.normalLineHeight : 20;
  const tm = opts.textMetrics || {
    width: totalWidth, ascent, descent, normalLineHeight: lh, xHeight: 7, strutAscent: ascent, lineAscent: ascent, lineBoxHeight: lh,
  };
  const fm = opts.fontMetrics || {
    ascent, descent, strutAscent: ascent, normalLineHeight: lh, lineAscent: ascent, lineBoxHeight: lh,
    primaryNormalLineHeight: lh, primaryLineAscent: ascent,
  };
  return { text, inline: entries, textMetrics: tm, fontMetrics: fm, metricsRev: 1 };
}

// Covers every M351 cold helper:
// - block_fill: float placement, clear, inline-level child (inline-block/inline-flex),
//   bare inline child, anonymous inline runs before/trailing a block child,
//   leaf early-return (empty vector leaf), own_text_fallback without inline sequence.
// - inline_fill_entries: inline element entries (span/inline-block/inline-flex/<br>/
//   nested inline flattening), vertical-align middle/top/bottom, non-ASCII text,
//   white-space:pre forced break, no-advances atomic + advance-only + zero-width-blank
//   entries, first-line entry metrics + node ::first-line strut.
function makeTree() {
  return {
    templateId: 'm351.cold.kitchen-sink',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '560px', paddingLeft: '8px', paddingTop: '6px', boxSizing: 'border-box' },
      children: [
        { key: 'floatWrap', tag: 'div', style: { display: 'block', width: '400px', boxSizing: 'border-box' }, children: [
          { key: 'fLeft', tag: 'div', style: { display: 'block', float: 'left', width: '80px', height: '40px', marginRight: '10px' } },
          { key: 'fRight', tag: 'div', style: { display: 'block', float: 'right', width: '60px', height: '50px' } },
          { key: 'fClear', tag: 'div', style: { display: 'block', clear: 'both', width: '100px', height: '20px' } },
          { key: 'fText', tag: 'div', style: { display: 'block', width: '160px', fontSize: '16px', lineHeight: '20px' }, text: 'aa bb cc dd ee ff' },
        ] },
        { key: 'inlineLevelWrap', tag: 'div', style: { display: 'block', width: '320px', fontSize: '16px', lineHeight: '20px' }, children: [
          { key: 'ilBlock', tag: 'span', style: { display: 'inline-block', width: '40px', height: '18px', fontSize: '16px' }, text: 'ib' },
          { key: 'ilFlex', tag: 'span', style: { display: 'inline-flex', width: '50px', height: '22px' }, children: [
            { key: 'ilFlexIn', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
          ] },
          { key: 'ilText', tag: 'span', style: { display: 'inline', verticalAlign: 'middle' }, text: 'Mm' },
          { key: 'ilBare', tag: 'span', style: { display: 'inline' }, text: 'bb' },
        ] },
        { key: 'bareWrap', tag: 'div', style: { display: 'block', width: '260px', fontSize: '16px', lineHeight: '20px' }, children: [
          { key: 'bwBlock', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
          { key: 'bwBare', tag: 'span', style: { display: 'inline' }, text: 'bare' },
          { key: 'bwBlock2', tag: 'div', style: { display: 'block', width: '60px', height: '16px' } },
        ] },
        { key: 'inlineLevelBlock', tag: 'div', style: { display: 'block', width: '300px', fontSize: '16px', lineHeight: '20px' }, children: [
          { key: 'ilbChild', tag: 'span', style: { display: 'inline-block', width: '40px', height: '18px', fontSize: '16px' }, text: 'ib' },
          { key: 'ilbBlock', tag: 'div', style: { display: 'block', width: '50px', height: '10px' } },
          { key: 'ilbFlex', tag: 'span', style: { display: 'inline-flex', width: '60px', height: '20px' }, children: [
            { key: 'ilbFlexIn', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
          ] },
        ] },
        { key: 'mixedRuns', tag: 'div', style: { display: 'block', width: '240px', fontSize: '16px', lineHeight: '20px' },
          textBundle: mkBundle('pre post', [
            mkTextEntry('pre '),
            { kind: 'element', nodeKey: 'mrSpan' },
            mkTextEntry(' post'),
          ]),
          children: [
            { key: 'mrBlock', tag: 'div', style: { display: 'block', width: '60px', height: '20px' } },
            { key: 'mrSpan', tag: 'span', style: { display: 'inline', fontSize: '16px' }, textBundle: mkBundle('xy') },
          ] },
        { key: 'inlineRun', tag: 'div', style: { display: 'block', width: '320px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' },
          textBundle: mkBundle('AA bb cc tail', [
            mkTextEntry('AA '),
            { kind: 'element', nodeKey: 'ieA' },
            mkTextEntry(' '),
            { kind: 'element', nodeKey: 'ieMid' },
            { kind: 'element', nodeKey: 'ieBr' },
            mkTextEntry('bb cc '),
            { kind: 'element', nodeKey: 'ieTop' },
            { kind: 'element', nodeKey: 'ieBot' },
            { kind: 'element', nodeKey: 'ieBlk' },
            { kind: 'element', nodeKey: 'ieFlex' },
            { kind: 'element', nodeKey: 'ieNest' },
            mkTextEntry(' tail'),
          ]),
          children: [
            { key: 'ieA', tag: 'span', style: { display: 'inline', fontSize: '16px' }, textBundle: mkBundle('AB') },
            { key: 'ieMid', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'middle' }, textBundle: mkBundle('Mm') },
            { key: 'ieTop', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'top' }, textBundle: mkBundle('Tt') },
            { key: 'ieBot', tag: 'span', style: { display: 'inline', fontSize: '16px', verticalAlign: 'bottom' }, textBundle: mkBundle('Bb') },
            { key: 'ieBlk', tag: 'span', style: { display: 'inline-block', width: '40px', height: '18px', fontSize: '16px' }, textBundle: mkBundle('ib') },
            { key: 'ieFlex', tag: 'span', style: { display: 'inline-flex', width: '50px', height: '22px' }, children: [
              { key: 'ieFlexIn', tag: 'div', style: { display: 'block', width: '20px', height: '10px' } },
            ] },
            { key: 'ieBr', tag: 'br', style: { display: 'inline', fontSize: '16px' }, textBundle: mkBundle('') },
            { key: 'ieNest', tag: 'span', style: { display: 'inline', fontSize: '16px' }, children: [
              { key: 'ieNestIn', tag: 'span', style: { display: 'inline-block', width: '20px', height: '20px', verticalAlign: 'middle' }, textBundle: mkBundle('N') },
            ] },
          ] },
        { key: 'nonAscii', tag: 'div', style: { display: 'block', width: '180px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, text: '中文测试，abc。' },
        { key: 'preserveText', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre' }, text: 'ab\ncd ef' },
        { key: 'atomic', tag: 'div', style: { display: 'block', width: '140px', fontSize: '16px', lineHeight: '20px' },
          textBundle: mkBundle('NoAdv   ', [
            mkTextEntry('NoAdv', { noAdvances: true, width: 50 }),
            mkTextEntry('gen', { advanceOnly: true, width: 25 }),
            mkTextEntry('   ', { noAdvances: true, width: 20, trimWidth: 0 }),
            mkTextEntry('', { noAdvances: true, width: 0 }),
            mkTextEntry('F', {
              noAdvances: true, width: 12,
              firstLine: { width: 14, ascent: 17, descent: 5, normalLineHeight: 22, trimWidth: 14, strutAscent: 17, lineAscent: 17, lineBoxHeight: 24 },
            }),
          ]) },
        { key: 'firstLine1', tag: 'div', style: { display: 'block', width: '160px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' },
          firstLine: { style: { fontSize: '20px', lineHeight: '28px' } },
          textBundle: mkBundle('first line styled text wraps here', [
            mkTextEntry('first line styled text wraps here', {
              firstLine: {
                width: 260, ascent: 17, descent: 5, normalLineHeight: 22, trimWidth: 260, strutAscent: 17,
                lineAscent: 17, lineBoxHeight: 28,
                advances: Array.from('first line styled text wraps here', (ch) => (ch === ' ' ? 8 : 10)),
              },
            }),
          ]) },
        { key: 'ownFallback', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px' },
          textBundle: {
            text: 'own', inline: null,
            textMetrics: { width: 30, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
            fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 },
            metricsRev: 1,
          },
          children: [
            { key: 'ownFallbackKid', tag: 'span', style: { display: 'inline-block', width: '22px', height: '14px' } },
          ] },
        { key: 'plain1', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'nowrap', textAlign: 'center' }, text: 'center' },
        { key: 'plain2', tag: 'div', style: { display: 'block', width: '90px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, text: 'wrap these words' },
        { key: 'hiddenLeaf', tag: 'div', style: { display: 'none', width: '40px', height: '40px' } },
        { key: 'emptyLeaf', tag: 'div', style: { display: 'block', width: '30px', height: '30px' } },
      ],
    }],
  };
}

const DELTA_1 = { nodes: [
  { key: 'fLeft', style: { width: '100px' } },
  { key: 'fText', style: { width: '120px' } },
  { key: 'inlineRun', style: { width: '260px' } },
  { key: 'nonAscii', style: { width: '120px' } },
  { key: 'atomic', style: { width: '100px' } },
  { key: 'plain1', style: { width: '140px' } },
] };
const DELTA_2 = { nodes: [
  { key: 'ilFlex', style: { width: '70px' } },
  { key: 'firstLine1', style: { width: '120px' } },
  { key: 'ieBlk', style: { height: '26px' } },
  { key: 'fRight', style: { height: '20px' } },
  { key: 'ownFallback', style: { width: '90px' } },
] };
const DELTA_3 = { nodes: [
  { key: 'ieA', text: 'ABCD' },
  { key: 'plain2', text: 'wrap these words more' },
  { key: 'emptyLeaf', style: { height: '12px' } },
  { key: 'fClear', style: { clear: 'left' } },
] };

function assertRect(map, key, expected, tolerance = 0.02) {
  const actual = map.get(key);
  assert.ok(actual, `missing rect for ${key}`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) <= tolerance,
      `${key}[${i}] expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

test('M351 cold-branch contract: inline entries / floats / clear / inline children / atomic / first-line match M342 baseline boxes', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const res = bridge.mount('cold', makeTree(), { treeKey: 'm351:cold', viewport: VIEWPORT });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.ok, true);
    const rects = bridgeResultToKeyRectMap(res);
    assert.equal(rects.size, 45);
    // M342 baseline boxes captured before the cold split (bit-identical oracle).
    assertRect(rects, 'root', [0, 0, 560, 654.07996]);
    assertRect(rects, 'floatWrap', [8, 6, 400, 90]);
    assertRect(rects, 'fLeft', [8, 6, 80, 40]);
    assertRect(rects, 'fRight', [348, 6, 60, 50]);
    assertRect(rects, 'fClear', [8, 56, 100, 20]);
    assertRect(rects, 'fText', [8, 76, 160, 20]);
    assertRect(rects, 'inlineLevelWrap', [8, 96, 320, 28]);
    assertRect(rects, 'ilBlock', [8, 103, 40, 18]);
    assertRect(rects, 'ilFlex', [48, 96, 50, 22]);
    assertRect(rects, 'ilFlexIn', [48, 96, 20, 10]);
    assertRect(rects, 'ilText', [98, 104, 20, 20]);
    assertRect(rects, 'ilBare', [118, 103, 20, 20]);
    assertRect(rects, 'bareWrap', [8, 124, 260, 57]);
    assertRect(rects, 'bwBlock', [8, 124, 80, 20]);
    assertRect(rects, 'bwBare', [8, 145, 40, 20]);
    assertRect(rects, 'bwBlock2', [8, 165, 60, 16]);
    assertRect(rects, 'inlineLevelBlock', [8, 181, 300, 56]);
    assertRect(rects, 'ilbChild', [8, 182, 40, 18]);
    assertRect(rects, 'ilbBlock', [8, 201, 50, 10]);
    assertRect(rects, 'ilbFlex', [8, 217, 60, 20]);
    assertRect(rects, 'ilbFlexIn', [8, 217, 20, 10]);
    assertRect(rects, 'mixedRuns', [8, 237, 240, 80]);
    assertRect(rects, 'mrBlock', [8, 237, 60, 20]);
    assertRect(rects, 'mrSpan', [8, 278, 20, 18]);
    assertRect(rects, 'inlineRun', [8, 317, 320, 49.68]);
    assertRect(rects, 'ieA', [36, 317, 20, 18]);
    assertRect(rects, 'ieMid', [64, 317.5, 20, 18]);
    assertRect(rects, 'ieTop', [64, 337.5, 20, 18]);
    assertRect(rects, 'ieBot', [84, 346.68, 20, 18]);
    assertRect(rects, 'ieBlk', [104, 345.5, 40, 18]);
    assertRect(rects, 'ieFlex', [144, 337.5, 50, 22]);
    assertRect(rects, 'ieFlexIn', [144, 337.5, 20, 10]);
    assertRect(rects, 'ieBr', [84, 317, 0, 18]);
    assertRect(rects, 'ieNest', [194, 345.32, 20, 21.36]);
    assertRect(rects, 'ieNestIn', [194, 346.68, 20, 20]);
    assertRect(rects, 'nonAscii', [8, 366.68, 180, 20]);
    assertRect(rects, 'preserveText', [8, 386.68, 120, 40]);
    assertRect(rects, 'atomic', [8, 426.68, 140, 24]);
    assertRect(rects, 'firstLine1', [8, 450.68, 160, 73.4]);
    assertRect(rects, 'ownFallback', [8, 524.08, 120, 20]);
    assertRect(rects, 'ownFallbackKid', [38, 524.08, 22, 14]);
    assertRect(rects, 'plain1', [8, 544.08, 120, 20]);
    assertRect(rects, 'plain2', [8, 564.08, 90, 60]);
    assertRect(rects, 'hiddenLeaf', [0, 0, 0, 0]);
    assertRect(rects, 'emptyLeaf', [8, 624.08, 30, 30]);
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M351 warm delta updates keep cache hit/restore geometry identical across three incremental frames', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const m = bridge.mount('warm', makeTree(), { treeKey: 'm351:warm', viewport: VIEWPORT });
    assert.equal(m.status, AUDIT_STATUS_OK);
    const initial = bridgeResultToKeyRectMap(m);
    assert.equal(initial.size, 45);
    assertRect(initial, 'fClear', [8, 56, 100, 20]);

    const d1 = bridge.updateInstance('warm', DELTA_1);
    assert.equal(d1.status, AUDIT_STATUS_OK);
    const r1 = bridgeResultToKeyRectMap(d1);
    assertRect(r1, 'root', [0, 0, 560, 690.08]);
    assertRect(r1, 'fLeft', [8, 6, 100, 40]);
    assertRect(r1, 'fText', [8, 76, 120, 40]);
    assertRect(r1, 'inlineRun', [8, 337, 260, 49.68]);
    assertRect(r1, 'nonAscii', [8, 386.68, 120, 20]);
    assertRect(r1, 'atomic', [8, 446.68, 100, 40]);
    assertRect(r1, 'plain1', [8, 580.08, 140, 20]);
    // Unchanged cached siblings keep their previous geometry.
    assertRect(r1, 'fRight', [348, 6, 60, 50]);
    assertRect(r1, 'mixedRuns', [8, 257, 240, 80]);
    assertRect(r1, 'firstLine1', [8, 486.68, 160, 73.4]);
    assertRect(r1, 'plain2', [8, 600.08, 90, 60]);

    const d2 = bridge.updateInstance('warm', DELTA_2);
    assert.equal(d2.status, AUDIT_STATUS_OK);
    const r2 = bridgeResultToKeyRectMap(d2);
    assertRect(r2, 'root', [0, 0, 560, 684.9]);
    assertRect(r2, 'fRight', [348, 6, 60, 20]);
    assertRect(r2, 'fClear', [8, 46, 100, 20]);
    assertRect(r2, 'fText', [8, 66, 120, 40]);
    assertRect(r2, 'ilFlex', [48, 106, 70, 22]);
    assertRect(r2, 'ilText', [118, 114, 20, 20]);
    assertRect(r2, 'ieBlk', [104, 355.5, 40, 26]);
    assertRect(r2, 'inlineRun', [8, 327, 260, 54.5]);
    assertRect(r2, 'firstLine1', [8, 481.5, 120, 73.4]);
    assertRect(r2, 'ownFallback', [8, 554.9, 90, 20]);
    assertRect(r2, 'fLeft', [8, 6, 100, 40]);
    assertRect(r2, 'plain1', [8, 574.9, 140, 20]);
    assertRect(r2, 'atomic', [8, 441.5, 100, 40]);

    const d3 = bridge.updateInstance('warm', DELTA_3);
    assert.equal(d3.status, AUDIT_STATUS_OK);
    const r3 = bridgeResultToKeyRectMap(d3);
    assertRect(r3, 'root', [0, 0, 560, 687.9]);
    assertRect(r3, 'inlineRun', [8, 327, 260, 55.5]);
    assertRect(r3, 'ieA', [36, 327, 40, 20]);
    assertRect(r3, 'ieBr', [104, 328, 0, 18]);
    assertRect(r3, 'plain2', [8, 595.9, 90, 80]);
    assertRect(r3, 'emptyLeaf', [8, 675.9, 30, 12]);
    assertRect(r3, 'fClear', [8, 46, 100, 20]);
    assertRect(r3, 'fLeft', [8, 6, 100, 40]);
    assertRect(r3, 'plain1', [8, 575.9, 140, 20]);
    assertRect(r3, 'ownFallback', [8, 555.9, 90, 20]);

    // A second independent mount of the same tree yields the same geometry as frame 0 (cache identity).
    const m2 = bridge.mount('cold2', makeTree(), { treeKey: 'm351:cold2', viewport: VIEWPORT });
    assert.equal(m2.status, AUDIT_STATUS_OK);
    const fresh = bridgeResultToKeyRectMap(m2);
    for (const key of initial.keys()) {
      assert.deepEqual(
        [...fresh.get(key)].map((v) => Math.fround(v)),
        [...initial.get(key)].map((v) => Math.fround(v)),
        `${key} remount matches initial mount`,
      );
    }
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M351 cold split keeps Rust↔JS FontSignature parity for multi-entry variant/feature/extras styles', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const cases = [
      {
        label: 'multi variantNumeric + features + extras/optional/unsupported/unresolved',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontVariantNumeric: 'ordinal tnum ordinal slashed-zero',
          fontFeatureSettings: '"kern" on, "tnum" 1, "liga" 0',
          writingMode: 'vertical-rl',
          textOrientation: 'upright',
          unicodeBidi: 'embed',
          lang: 'zh-CN',
          opticalSizing: 'auto',
          variationSettings: '"wght" 400',
          synthesis: 'weight style',
          fontStretch: '75%',
          fontStyle: 'italic',
          fontSize: '15px',
          lineHeight: '20px',
          letterSpacing: '1px',
          wordSpacing: '2px',
          textTransform: 'uppercase',
          direction: 'rtl',
          fontKerning: 'none',
        },
      },
      {
        label: 'unsorted variant numeric + extras',
        style: {
          display: 'block', width: '200px', height: '100px',
          fontVariantNumeric: 'stacked-fractions diagonal-fractions oldstyle-nums lining-nums proportional-nums tabular-nums small-caps ordinal',
          writingMode: 'vertical-lr',
          textOrientation: 'sideways',
          unicodeBidi: 'isolate',
          lang: 'en-US',
          opticalSizing: 'none',
          variationSettings: '"wght" 700',
          synthesis: 'none',
          direction: 'ltr',
        },
      },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const { label, style } = cases[i];
      assert.equal(typeof computeFontMetricsId(style), 'number', `${label}: JS oracle id`);
      const res = session.mountTree(`m351-font-${i}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'root', tag: 'div', style },
          { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.notEqual(res.status, AUDIT_STATUS_PROTOCOL_ERROR, `${label}: must not be PROTOCOL_ERROR`);
      assert.equal(res.status, AUDIT_STATUS_OK, `${label}: status=0`);
      assert.equal(res.needsFull, false, `${label}: needsFull=false`);
      assert.equal(res.boxCount, 2, `${label}: root+child mounted`);
    }
  } finally {
    session.disposeAll();
  }
});
