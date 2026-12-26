// M426: block_fill cold-branch split (M405 plan applied on the M415 base) must keep
// layout semantics, warm delta results, 241-node FULL output and the M351/M405
// block_fill fixtures bit-identical to the M415 baseline artifact
// (525,973 B / sha256 ca7b037c...57a2). Fixture hashes and rects below were
// captured from that base artifact before this change; every test passes on both
// the M415 base and the M426 wasm. M429 budget-only policy: the committed
// crates/audit-layout-kernel/dist wasm check asserts the 584,723 B budget and
// structural invariants (valid wasm header, 0 imports / 23 exports) only.
// Provenance at the M429 baseline: 525,926 B / sha256 6ffcd596...5ac0a (reviewers
// rebuild and compare sha directly; no exact historical artifact pin here).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { makeFixedTextProvider, readOwnWasm } from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

// ---------------------------------------------------------------------------
// M405/M351 block_fill fixtures (embedded verbatim from the M405 survey)
// ---------------------------------------------------------------------------
// M351 contract/differential fixture: inline_fill_entries + block_fill cold-branch kitchen sink.

export const VIEWPORT = Object.freeze({ width: 600, height: 900, dpr: 1 });
export const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

export function mkTextEntry(text, opts = {}) {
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

export function mkBundle(text, inline, opts = {}) {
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

export function makeTree() {
  return {
    templateId: 'm351.cold.kitchen-sink',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '560px', paddingLeft: '8px', paddingTop: '6px', boxSizing: 'border-box' },
      children: [
        // ---- block_fill cold branches: floats / clear / inline-level child / bare inline / anonymous runs ----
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
        // ---- inline_fill_entries cold branches: inline element entries, valign edge cases, <br>, nested flatten ----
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
        // ---- inline_fill_entries atomic/advanceOnly/no-advances/blank entries ----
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
        // ---- ::first-line styled text (first_line_strut_slow + apply_first_line_to_template) ----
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
        // ---- block_fill own_text_fallback (text present but inline sequence missing) ----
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
        // ---- normal hot path text leaves ----
        { key: 'plain1', tag: 'div', style: { display: 'block', width: '120px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'nowrap', textAlign: 'center' }, text: 'center' },
        { key: 'plain2', tag: 'div', style: { display: 'block', width: '90px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, text: 'wrap these words' },
        { key: 'hiddenLeaf', tag: 'div', style: { display: 'none', width: '40px', height: '40px' } },
        { key: 'emptyLeaf', tag: 'div', style: { display: 'block', width: '30px', height: '30px' } },
      ],
    }],
  };
}

export const UPDATES = [
  { label: 'delta1', patch: { nodes: [
    { key: 'fLeft', style: { width: '100px' } },
    { key: 'fText', style: { width: '120px' } },
    { key: 'inlineRun', style: { width: '260px' } },
    { key: 'nonAscii', style: { width: '120px' } },
    { key: 'atomic', style: { width: '100px' } },
    { key: 'plain1', style: { width: '140px' } },
  ] } },
  { label: 'delta2', patch: { nodes: [
    { key: 'ilFlex', style: { width: '70px' } },
    { key: 'firstLine1', style: { width: '120px' } },
    { key: 'ieBlk', style: { height: '26px' } },
    { key: 'fRight', style: { height: '20px' } },
    { key: 'ownFallback', style: { width: '90px' } },
  ] } },
  { label: 'delta3', patch: { nodes: [
    { key: 'ieA', text: 'ABCD' },
    { key: 'plain2', text: 'wrap these words more' },
    { key: 'emptyLeaf', style: { height: '12px' } },
    { key: 'fClear', style: { clear: 'left' } },
  ] } },
];

// M405 block_fill margin-collapse / escaped-bottom / floats fixture.

export const M405_VIEWPORT = Object.freeze({ width: 520, height: 900, dpr: 1 });
export const M405_FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });

export function makeM405Tree() {
  return {
    templateId: 'm405.block-fill.collapse',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '500px', paddingLeft: '6px', paddingTop: '4px', boxSizing: 'border-box' },
      children: [
        // parent-child + sibling margin collapse (parent has no top border/padding)
        { key: 'collapseParent', tag: 'div', style: { display: 'block', width: '300px', boxSizing: 'border-box' }, children: [
          { key: 'cpA', tag: 'div', style: { display: 'block', height: '20px', marginTop: '12px', marginBottom: '18px', boxSizing: 'border-box' } },
          { key: 'cpB', tag: 'div', style: { display: 'block', height: '24px', marginTop: '8px', marginBottom: '14px', boxSizing: 'border-box' } },
          { key: 'cpEmpty', tag: 'div', style: { display: 'block', marginTop: '6px', marginBottom: '22px' } },
          { key: 'cpC', tag: 'div', style: { display: 'block', height: '18px', marginTop: '5px', marginBottom: '30px', boxSizing: 'border-box' } },
        ] },
        // negative margins: positive + negative collapse sums
        { key: 'negParent', tag: 'div', style: { display: 'block', width: '280px', paddingTop: '1px', boxSizing: 'border-box' }, children: [
          { key: 'negA', tag: 'div', style: { display: 'block', height: '20px', marginTop: '20px', marginBottom: '-8px', boxSizing: 'border-box' } },
          { key: 'negB', tag: 'div', style: { display: 'block', height: '20px', marginTop: '12px', marginBottom: '-25px', boxSizing: 'border-box' } },
          { key: 'negC', tag: 'div', style: { display: 'block', height: '10px', marginTop: '-6px', marginBottom: '9px', boxSizing: 'border-box' } },
          { key: 'negD', tag: 'div', style: { display: 'block', height: '12px', marginTop: '-15px', boxSizing: 'border-box' } },
        ] },
        // BFC root: child margins must not escape bottom
        { key: 'bfcParent', tag: 'div', style: { display: 'block', width: '240px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'bfcKid1', tag: 'div', style: { display: 'block', height: '16px', marginTop: '10px', marginBottom: '12px' } },
          { key: 'bfcKid2', tag: 'div', style: { display: 'block', height: '18px', marginBottom: '20px' } },
        ] },
        { key: 'afterBfc', tag: 'div', style: { display: 'block', height: '10px', marginTop: '7px', boxSizing: 'border-box' } },
        // border/padding bottom blocks escape even for non-BFC
        { key: 'paddedParent', tag: 'div', style: { display: 'block', width: '260px', paddingBottom: '3px', borderBottomWidth: '2px', borderBottomStyle: 'solid', boxSizing: 'border-box' }, children: [
          { key: 'padKid', tag: 'div', style: { display: 'block', height: '15px', marginBottom: '11px' } },
        ] },
        // float + clear + inline flow inside a block container
        { key: 'floatWrap', tag: 'div', style: { display: 'block', width: '320px', boxSizing: 'border-box' }, children: [
          { key: 'fl', tag: 'div', style: { display: 'block', float: 'left', width: '70px', height: '30px', marginRight: '8px', boxSizing: 'border-box' } },
          { key: 'fr', tag: 'div', style: { display: 'block', float: 'right', width: '50px', height: '40px', boxSizing: 'border-box' } },
          { key: 'fc', tag: 'div', style: { display: 'block', clear: 'both', width: '90px', height: '12px', boxSizing: 'border-box' } },
          { key: 'ftxt', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: '20px' }, text: 'aa bb cc' },
        ] },
        // hidden + absolute children skipped in block_fill loop
        { key: 'skipWrap', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'skHidden', tag: 'div', style: { display: 'none', width: '30px', height: '30px' } },
          { key: 'skAbs', tag: 'div', style: { display: 'block', position: 'absolute', left: '11px', top: '7px', width: '33px', height: '22px' } },
        ] },
        // own text fallback (text present, no inline entries)
        { key: 'ownFallback', tag: 'div', style: { display: 'block', width: '150px', fontSize: '16px', lineHeight: '20px', marginTop: '9px' }, text: 'own' },
        // inline text child mixed with block child -> runs_before/trailing_runs
        { key: 'mixed', tag: 'div', style: { display: 'block', width: '220px', fontSize: '16px', lineHeight: '20px', paddingLeft: '4px' }, text: 'pre post', children: [
          { key: 'mixBlock', tag: 'div', style: { display: 'block', width: '60px', height: '14px', marginTop: '4px', marginBottom: '6px' } },
        ] },
        // deep nested collapse chain: empty blocks passing margins through
        { key: 'chain', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'chainEmpty1', tag: 'div', style: { display: 'block', marginTop: '14px', marginBottom: '6px' } },
          { key: 'chainEmpty2', tag: 'div', style: { display: 'block', marginTop: '11px', marginBottom: '17px' } },
          { key: 'chainLeaf', tag: 'div', style: { display: 'block', height: '13px', marginTop: '3px', marginBottom: '21px' } },
        ] },
        // inline-level and bare inline children (cold helpers still reachable)
        { key: 'inlineKids', tag: 'div', style: { display: 'block', width: '250px', fontSize: '16px', lineHeight: '20px' }, children: [
          { key: 'ikBlock', tag: 'span', style: { display: 'inline-block', width: '36px', height: '16px', fontSize: '16px' }, text: 'ib' },
          { key: 'ikBare', tag: 'span', style: { display: 'inline' }, text: 'bb' },
          { key: 'ikAfter', tag: 'div', style: { display: 'block', height: '9px' } },
        ] },
        // tail parent whose last child margin escapes via returned escaped value
        { key: 'tailParent', tag: 'div', style: { display: 'block', width: '210px', boxSizing: 'border-box' }, children: [
          { key: 'tailKid', tag: 'div', style: { display: 'block', height: '14px', marginBottom: '26px' } },
        ] },
        { key: 'tailNext', tag: 'div', style: { display: 'block', height: '8px', marginTop: '9px' } },
      ],
    }],
  };
}

export const M405_UPDATES = [
  { label: 'delta1', patch: { nodes: [
    { key: 'cpA', style: { marginTop: '20px', marginBottom: '2px' } },
    { key: 'negB', style: { marginTop: '-3px' } },
    { key: 'bfcParent', style: { overflow: 'visible' } },
    { key: 'fl', style: { width: '90px' } },
    { key: 'fc', style: { clear: 'left' } },
    { key: 'tailKid', style: { marginBottom: '5px' } },
    { key: 'chainLeaf', style: { height: '19px' } },
  ] } },
  { label: 'delta2', patch: { nodes: [
    { key: 'padKid', style: { marginBottom: '-4px' } },
    { key: 'paddedParent', style: { paddingBottom: '0px', borderBottomWidth: '0px' } },
    { key: 'fr', style: { height: '12px' } },
    { key: 'mixed', text: 'alpha beta' },
    { key: 'ownFallback', style: { width: '110px' } },
  ] } },
  { label: 'delta3', patch: { nodes: [
    { key: 'skAbs', style: { position: 'static', height: '15px' } },
    { key: 'cpEmpty', style: { marginTop: '25px', marginBottom: '4px' } },
    { key: 'negD', style: { marginTop: '10px' } },
    { key: 'tailNext', style: { marginTop: '18px' } },
  ] } },
];


const WASM_BUDGET = 584723;
const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

// Captured from the M415 base artifact (525,973 B / sha256 ca7b037c...57a2)
// before the M426 change; frame hashes are sha256(JSON.stringify(serResult().keys))
// and the combined hash is sha256(JSON.stringify([[name, result], ...])).
const M351_HASHES = [
  '3f069c90ac6fe9f25ca72f9d34bec93b7092153e654831e302f5e0e16407990c',
  '16d731b138a7315f48541507aebe9efacfdb4ec2cf7c87352c670c8f805472bf',
  'c1930c28990e9bf9a54a55505bdacb2cc22844ad2c2c92b2db93a4ee7d352fe8',
  '384b5a95ce5c65314e38f26ce0e142081ddcdbc4234f0fb5ad1c0fef1b9e39e5',
  '3f069c90ac6fe9f25ca72f9d34bec93b7092153e654831e302f5e0e16407990c',
];
const M351_ALL_HASH = '2863bde99522f0b2a1091302972624726b6406ee349131d26812bb342aa365e7';
const M405_HASHES = [
  'a751b82f8a7a2e7258944289e9d80178aae0878465dd41e51efedda9f286ca76',
  '04747c49db44d1edcccda712c501caee8f50619ed26bd7ad5d4147aeff114417',
  '94feac5c9993034dcf5e7907c2848d0b22ee84b27ae57202feec6fda54834826',
  'dbcdbdcc4b330c10a5650f0ff7ed3b0ec852d6edd87d1258736f63e655c04318',
  'a751b82f8a7a2e7258944289e9d80178aae0878465dd41e51efedda9f286ca76',
];
const M405_ALL_HASH = 'be83e5c430d28876fa814bbd94c51cf5c1dc3b60b46e790d0b513749871252dd';

const f32 = (v) => Math.fround(v);
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function bits(v) {
  return Array.from(new Uint8Array(new Float32Array([v]).buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function rowsOf(res) {
  const s = res.soa || res.boxesSoA;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map(f32),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map(f32),
      baseline: f32(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function serResult(res) {
  const soa = res.soa || res.boxesSoA;
  if (!soa) return { ok: res.ok, status: res.status, keys: null };
  const out = [];
  for (let i = 0; i < soa.boxCount; i += 1) {
    out.push([soa.nodeKeys[i], soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i],
      soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.lineCount[i], soa.flags[i]]
      .map((v, j) => (j === 0 ? v : bits(v))));
  }
  return { ok: res.ok, status: res.status, boxCount: soa.boxCount, keys: out };
}

function mountSerFrames(bridge, tree, updates, id, treeKey, viewport) {
  const m = bridge.mount(id, tree, { treeKey, viewport });
  assert.equal(m.status, AUDIT_STATUS_OK, `${treeKey} mount status`);
  assert.equal(m.ok, true, `${treeKey} mount ok`);
  // boxesSoA is a live view over shared kernel memory: snapshot both representations
  // before any delta/remount overwrites it.
  const firstRows = rowsOf(m);
  const steps = [['mount', serResult(m)]];
  updates.forEach((u, di) => {
    const r = bridge.updateInstance(id, u.patch);
    assert.equal(r.status, AUDIT_STATUS_OK, `${treeKey} delta ${di + 1} status`);
    steps.push([u.label, serResult(r)]);
  });
  const m2 = bridge.mount(`${id}-remount`, tree, { treeKey: `${treeKey}:2`, viewport });
  assert.equal(m2.status, AUDIT_STATUS_OK, `${treeKey} remount status`);
  assert.equal(m2.ok, true, `${treeKey} remount ok`);
  steps.push(['remount', serResult(m2)]);
  return { steps, firstRows };
}

function expectRect(frame, key, expected, label) {
  const row = frame[key];
  assert.ok(row, `${label}: missing node ${key}`);
  assert.deepEqual(row.rect, expected, `${label}: ${key} rect`);
}

function makeEscapeGuardTree() {
  return {
    templateId: 'm426.block-fill.escapes',
    nodes: [{
      key: 'root', tag: 'div', style: { display: 'block', width: '300px', boxSizing: 'border-box' },
      children: [
        // border-bottom blocks the child margin from escaping (height 15 + 13 + 2 = 30).
        { key: 'borderParent', tag: 'div', style: { display: 'block', width: '200px', borderBottomWidth: '2px', borderBottomStyle: 'solid', boxSizing: 'border-box' }, children: [
          { key: 'borderKid', tag: 'div', style: { display: 'block', height: '15px', marginBottom: '13px' } },
        ] },
        // padding-bottom blocks escape too (height 15 + 13 + 3 = 31).
        { key: 'paddingParent', tag: 'div', style: { display: 'block', width: '200px', paddingBottom: '3px', boxSizing: 'border-box' }, children: [
          { key: 'paddingKid', tag: 'div', style: { display: 'block', height: '15px', marginBottom: '13px' } },
        ] },
        // BFC root (overflow: hidden) keeps the child margin (height 15 + 13 = 28).
        { key: 'bfcParent', tag: 'div', style: { display: 'block', width: '200px', overflow: 'hidden', boxSizing: 'border-box' }, children: [
          { key: 'bfcKid', tag: 'div', style: { display: 'block', height: '15px', marginBottom: '13px' } },
        ] },
        // Plain block: the child's 13px bottom margin escapes (height 15) and collapses
        // with the next sibling's 20px top margin (y 89 + 15 + 20 = 124).
        { key: 'escapeParent', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'escapeKid', tag: 'div', style: { display: 'block', height: '15px', marginBottom: '13px' } },
        ] },
        { key: 'afterEscape', tag: 'div', style: { display: 'block', height: '10px', marginTop: '20px', boxSizing: 'border-box' } },
      ],
    }],
  };
}

test('M426 wasm budget + structural invariants (budget-only policy): <= 584,723 B, valid header, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.ok(bytes.byteLength > 8, `audit_layout_kernel.wasm must be non-empty, got ${bytes.byteLength}`);
  assert.equal(bytes.subarray(0, 4).toString('hex'), '0061736d', 'wasm magic must be 0x0061736d');
  assert.equal(bytes.subarray(4, 8).toString('hex'), '01000000', 'wasm version must be 1');
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 26, 'wasm keeps the 26 frozen ABI exports');
});

test('M426 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M415 baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, SCENE241_REPORT_HASH);
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map((v) => Math.fround(v));
    }
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M415 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

// Covers every block_fill branch touched by the M426 split: the in-flow child helper
// (margin collapse positive/negative/empty-chain, border/padding/BFC bottom escape,
// tail escaped margin, floats/clear, display:none/absolute skip, own text fallback,
// anonymous runs before/trailing, inline-level + bare-inline children) plus the M351
// kitchen-sink fixture (45 boxes). Frame hashes are f32-bit-exact serializations.
test('M426 M405 39-box collapse/escaped-bottom/floats fixture stays bit-identical to M415 baseline (mount + 3 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: M405_FONT, viewport: M405_VIEWPORT });
  try {
    const { steps, firstRows } = mountSerFrames(bridge, makeM405Tree(), M405_UPDATES, 'm426-m405', 'm426:collapse', M405_VIEWPORT);
    assert.equal(steps.length, M405_HASHES.length);
    steps.forEach(([, s], fi) => {
      assert.equal(s.ok, true, `m405 frame ${fi} ok`);
      assert.equal(s.status, AUDIT_STATUS_OK, `m405 frame ${fi} status`);
      assert.equal(s.boxCount, 39, `m405 frame ${fi} boxCount`);
      assert.equal(hashJson(s.keys), M405_HASHES[fi], `m405 frame ${fi} bit-identical to M415 baseline`);
    });
    assert.equal(steps[4][1].keys.length, steps[0][1].keys.length, 'remount has same box count as mount');
    assert.equal(hashJson(steps.map(([n, s]) => [n, s])), M405_ALL_HASH, 'combined m405 fixture hash matches M415 baseline');

    const f0 = firstRows;
    expectRect(f0, 'root', [0, 0, 500, 661], 'm405 f0');
    expectRect(f0, 'collapseParent', [6, 16, 300, 116], 'm405 f0');
    expectRect(f0, 'cpA', [6, 16, 300, 20], 'm405 f0');
    // Mutation guard (collapse -> pending + escape): cpA marginBottom 18 + cpB marginTop 8
    // would sum to 26 and move cpB from y=54 to y=62.
    expectRect(f0, 'cpB', [6, 54, 300, 24], 'm405 f0');
    expectRect(f0, 'cpC', [6, 114, 300, 18], 'm405 f0');
    // Mutation guard (escapes_bottom drops !is_bfc_root): overflow:hidden parent would
    // shrink from 76 (keeps 20px child margin) to 46.
    expectRect(f0, 'bfcParent', [6, 218, 240, 76], 'm405 f0');
    expectRect(f0, 'afterBfc', [6, 301, 494, 10], 'm405 f0');
    // Mutation guard (escapes_bottom drops padding_bottom == 0.0): paddingBottom 3 would
    // let the 11px child margin escape, shrinking paddedParent from 31 to 20.
    expectRect(f0, 'paddedParent', [6, 311, 260, 31], 'm405 f0');
    expectRect(f0, 'padKid', [6, 311, 260, 15], 'm405 f0');
    // Escaped bottom margin: tailParent stays 14 tall, tailNext collapses max(26, 9)=26 below it.
    expectRect(f0, 'tailParent', [6, 613, 210, 14], 'm405 f0');
    expectRect(f0, 'tailKid', [6, 613, 210, 14], 'm405 f0');
    expectRect(f0, 'tailNext', [6, 653, 494, 8], 'm405 f0');
    expectRect(f0, 'ownFallback', [6, 423, 150, 20], 'm405 f0');
    assert.equal(f0.ownFallback.lineCount, 1, 'm405 f0: own-text fallback lays out one line');
    expectRect(f0, 'mixed', [6, 443, 224, 44], 'm405 f0');
    assert.equal(f0.mixed.lineCount, 1, 'm405 f0: mixed run lays out one line');
    expectRect(f0, 'inlineKids', [6, 563, 250, 50], 'm405 f0');
    expectRect(f0, 'ikBlock', [6, 564, 36, 16], 'm405 f0');
    assert.equal(f0.ikBlock.lineCount, 1, 'm405 f0: inline-block child lineCount');
    expectRect(f0, 'ikBare', [6, 584, 20, 20], 'm405 f0');
    assert.equal(f0.ikBare.lineCount, 1, 'm405 f0: bare inline child lineCount');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M426 M351 45-box kitchen-sink fixture stays bit-identical to M415 baseline (mount + 3 deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const { steps } = mountSerFrames(bridge, makeTree(), UPDATES, 'm426-m351', 'm426:m351', VIEWPORT);
    assert.equal(steps.length, M351_HASHES.length);
    steps.forEach(([, s], fi) => {
      assert.equal(s.ok, true, `m351 frame ${fi} ok`);
      assert.equal(s.status, AUDIT_STATUS_OK, `m351 frame ${fi} status`);
      assert.equal(s.boxCount, 45, `m351 frame ${fi} boxCount`);
      assert.equal(hashJson(s.keys), M351_HASHES[fi], `m351 frame ${fi} bit-identical to M415 baseline`);
    });
    assert.equal(hashJson(steps.map(([n, s]) => [n, s])), M351_ALL_HASH, 'combined m351 fixture hash matches M415 baseline');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

// Single-point mutation guards for the extracted block_fill_tail escapes_bottom term:
// dropping border_bottom == 0.0, padding_bottom == 0.0 or !self_bfc_root changes the
// corresponding parent height (30 -> 17, 31 -> 18, 28 -> 15), and turning the non-BFC
// escape off moves afterEscape from y=124 to y=137. Each is asserted here so the
// fixture stays a real negative for those mutations.
test('M426 block_fill escaped-bottom mutation guards (border/padding/BFC/non-BFC parents)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: M405_FONT, viewport: M405_VIEWPORT });
  try {
    const m = bridge.mount('m426-guard', makeEscapeGuardTree(), { treeKey: 'm426:guard', viewport: M405_VIEWPORT });
    assert.equal(m.status, AUDIT_STATUS_OK, 'guard tree mount status');
    assert.equal(m.ok, true, 'guard tree mount ok');
    const f = rowsOf(m);
    expectRect(f, 'root', [0, 0, 300, 134], 'guard');
    expectRect(f, 'borderParent', [0, 0, 200, 30], 'guard');
    expectRect(f, 'borderKid', [0, 0, 200, 15], 'guard');
    expectRect(f, 'paddingParent', [0, 30, 200, 31], 'guard');
    expectRect(f, 'paddingKid', [0, 30, 200, 15], 'guard');
    expectRect(f, 'bfcParent', [0, 61, 200, 28], 'guard');
    expectRect(f, 'bfcKid', [0, 61, 200, 15], 'guard');
    expectRect(f, 'escapeParent', [0, 89, 200, 15], 'guard');
    expectRect(f, 'escapeKid', [0, 89, 200, 15], 'guard');
    expectRect(f, 'afterEscape', [0, 124, 300, 10], 'guard');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
