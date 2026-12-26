// M415: style_compile cold split (M401 plan applied on the M408 base) must keep
// FontSignature bit-identical (Rust<->JS fontMetricsId parity), layout flags and
// 241-node FULL output bit-identical to the M408 baseline artifact
// (520,139 B / sha256 3d78f8f8...6427). Fixture hashes below were captured from
// that base artifact before this change; every test passes on both the M408 base
// and the M415 wasm except the artifact pin. The artifact pin test tracks the current
// committed artifact (M426 supersedes the M415 525,973 B / ca7b037c...57a2 artifact),
// because the test reads the single committed crates/audit-layout-kernel/dist wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { AUDIT_STATUS_OK, createAuditKernelSession } from '../../kernel/session.mjs';
import { createOwnKernelLayoutBridge } from '../../src/layout-l2-own/bridge.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';
import { makeFixedTextProvider, readOwnWasm } from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const FONT = makeFixedTextProvider({ advance: 10, spaceAdvance: 8, lineHeight: 20 });
const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function rowsOf(res) {
  const s = res.boxesSoA || res.soa;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map((v) => Math.fround(v)),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map((v) => Math.fround(v)),
      baseline: Math.fround(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

function keywordFlagsTree() {
  return {
    templateId: 'm415.keyword.flags',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px' },
      children: [
        { key: 'gPosition', tag: 'div', style: { display: 'block', position: 'relative', width: '200px', height: '70px', boxSizing: 'border-box' }, children: [
          { key: 'posStatic', tag: 'div', style: { display: 'block', position: 'static', top: '5px', left: '5px', width: '30px', height: '10px' } },
          { key: 'posRelative', tag: 'div', style: { display: 'block', position: 'relative', top: '4px', left: '6px', width: '30px', height: '10px' } },
          { key: 'posAbsolute', tag: 'div', style: { display: 'block', position: 'absolute', top: '7px', left: '11px', width: '40px', height: '12px' } },
          { key: 'posFixed', tag: 'div', style: { display: 'block', position: 'fixed', top: '3px', left: '9px', width: '44px', height: '14px' } },
          { key: 'posSticky', tag: 'div', style: { display: 'block', position: 'sticky', top: '2px', width: '32px', height: '9px' } },
          { key: 'posEmpty', tag: 'div', style: { display: 'block', position: '', width: '33px', height: '8px' } },
        ] },
        { key: 'gOverflow', tag: 'div', style: { display: 'block', width: '200px', boxSizing: 'border-box' }, children: [
          { key: 'ovVisible', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'visible' } },
          { key: 'ovHidden', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'hidden' } },
          { key: 'ovAuto', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'auto' } },
          { key: 'ovScroll', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'scroll' } },
          { key: 'ovHiddenVisible', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'hidden visible' } },
          { key: 'ovVisibleHidden', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'visible hidden' } },
          { key: 'ovSpaced', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: '  hidden  ' } },
          { key: 'ovNbsp', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: '\u00a0hidden\u00a0' } },
          { key: 'ovEmpty', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: '' } },
          { key: 'ovXExtra', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll' } },
          { key: 'ovYExtra', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'hidden', overflowY: 'scroll' } },
          { key: 'ovXSpaces', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: 'auto', overflowX: '   ', overflowY: '' } },
          { key: 'ovMixed', tag: 'div', style: { display: 'block', width: '100px', height: '12px', overflow: ' visible hidden ', overflowX: '  ' } },
        ] },
        { key: 'gFloat', tag: 'div', style: { display: 'block', width: '180px', boxSizing: 'border-box' }, children: [
          { key: 'floatLeft', tag: 'div', style: { display: 'block', width: '50px', height: '24px', float: 'left' } },
          { key: 'floatRight', tag: 'div', style: { display: 'block', width: '40px', height: '20px', float: 'right' } },
          { key: 'floatNone', tag: 'div', style: { display: 'block', width: '30px', height: '10px', float: 'none' } },
          { key: 'floatText', tag: 'div', style: { display: 'block', width: '180px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, text: 'float around text words wrap here' },
        ] },
        { key: 'gBox', tag: 'div', style: { display: 'block', width: '160px', boxSizing: 'border-box' }, children: [
          { key: 'boxBorder', tag: 'div', style: { display: 'block', width: '60px', height: '20px', paddingLeft: '10px', borderLeftWidth: '2px', boxSizing: 'border-box' } },
          { key: 'boxContent', tag: 'div', style: { display: 'block', width: '60px', height: '20px', paddingLeft: '10px', borderLeftWidth: '2px', boxSizing: 'content-box' } },
          { key: 'boxAuto', tag: 'div', style: { display: 'block', width: '60px', height: '20px', boxSizing: 'auto' } },
        ] },
        { key: 'gWhite', tag: 'div', style: { display: 'block', width: '120px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px', whiteSpace: 'normal' }, children: [
          { key: 'wsNormal', tag: 'div', style: { display: 'block', whiteSpace: 'normal' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsPre', tag: 'div', style: { display: 'block', whiteSpace: 'pre' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsPreWrap', tag: 'div', style: { display: 'block', whiteSpace: 'pre-wrap' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsPreLine', tag: 'div', style: { display: 'block', whiteSpace: 'pre-line' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsNowrap', tag: 'div', style: { display: 'block', whiteSpace: 'nowrap' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsWeird', tag: 'div', style: { display: 'block', whiteSpace: 'weird' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsEmpty', tag: 'div', style: { display: 'block', whiteSpace: '' }, text: 'aa  bb\ncc dd ee' },
          { key: 'wsUpper', tag: 'div', style: { display: 'block', whiteSpace: 'PRE' }, text: 'aa  bb\ncc dd ee' },
        ] },
        { key: 'gAlign', tag: 'div', style: { display: 'block', width: '180px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px' }, children: [
          { key: 'alignLtrStart', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'start' }, text: 'aa bb cc' },
          { key: 'alignLtrCenter', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'center' }, text: 'aa bb cc' },
          { key: 'alignLtrRight', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'right' }, text: 'aa bb cc' },
          { key: 'alignLtrEnd', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'end' }, text: 'aa bb cc' },
          { key: 'alignLtrJustify', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'justify' }, text: 'aa bb cc' },
          { key: 'alignLtrUnknown', tag: 'div', style: { display: 'block', direction: 'ltr', textAlign: 'unknown' }, text: 'aa bb cc' },
          { key: 'alignRtlStart', tag: 'div', style: { display: 'block', direction: 'rtl', textAlign: 'start' }, text: 'aa bb cc' },
          { key: 'alignRtlEnd', tag: 'div', style: { display: 'block', direction: 'rtl', textAlign: 'end' }, text: 'aa bb cc' },
          { key: 'alignRtlCenter', tag: 'div', style: { display: 'block', direction: 'rtl', textAlign: 'center' }, text: 'aa bb cc' },
          { key: 'alignRtlLeft', tag: 'div', style: { display: 'block', direction: 'rtl', textAlign: 'left' }, text: 'aa bb cc' },
          { key: 'dirEmpty', tag: 'div', style: { display: 'block', direction: '' }, text: 'aa bb cc' },
        ] },
        { key: 'gLine', tag: 'div', style: { display: 'block', width: '150px', boxSizing: 'border-box', fontSize: '20px' }, children: [
          { key: 'lhPx', tag: 'div', style: { display: 'block', lineHeight: '20px' }, text: 'aa bb' },
          { key: 'lhFactor15', tag: 'div', style: { display: 'block', lineHeight: '1.5' }, text: 'aa bb' },
          { key: 'lhFactor2', tag: 'div', style: { display: 'block', lineHeight: '2' }, text: 'aa bb' },
          { key: 'lhZero', tag: 'div', style: { display: 'block', lineHeight: '0' }, text: 'aa bb' },
          { key: 'lhNormal', tag: 'div', style: { display: 'block', lineHeight: 'normal' }, text: 'aa bb' },
          { key: 'lhAuto', tag: 'div', style: { display: 'block', lineHeight: 'auto' }, text: 'aa bb' },
          { key: 'lhNan', tag: 'div', style: { display: 'block', lineHeight: 'nan' }, text: 'aa bb' },
          { key: 'lhSpaced', tag: 'div', style: { display: 'block', lineHeight: ' 1.5' }, text: 'aa bb' },
          { key: 'lhPct', tag: 'div', style: { display: 'block', lineHeight: '120%' }, text: 'aa bb' },
          { key: 'lhRem', tag: 'div', style: { display: 'block', lineHeight: '1.25rem' }, text: 'aa bb' },
          { key: 'lhEmpty', tag: 'div', style: { display: 'block', lineHeight: '' }, text: 'aa bb' },
          { key: 'lhPlus2', tag: 'div', style: { display: 'block', lineHeight: '+2' }, text: 'aa bb' },
          { key: 'lhDot5', tag: 'div', style: { display: 'block', lineHeight: '.5' }, text: 'aa bb' },
          { key: 'lhExp10', tag: 'div', style: { display: 'block', lineHeight: '1e1' }, text: 'aa bb' },
          { key: 'lhNeg', tag: 'div', style: { display: 'block', lineHeight: '-1' }, text: 'aa bb' },
        ] },
        { key: 'gLength', tag: 'div', style: { display: 'block', width: '300px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px', chWidth: '8px' }, children: [
          { key: 'lenZero', tag: 'div', style: { display: 'block', width: '0', height: '10px' } },
          { key: 'lenNegZero', tag: 'div', style: { display: 'block', width: '-0', height: '10px' } },
          { key: 'lenPlusZero', tag: 'div', style: { display: 'block', width: '+0', height: '10px' } },
          { key: 'lenZeroPx', tag: 'div', style: { display: 'block', width: '0px', height: '10px' } },
          { key: 'lenInt24', tag: 'div', style: { display: 'block', width: '16777217', height: '10px' } },
          { key: 'lenBig15', tag: 'div', style: { display: 'block', width: '999999999999999', height: '10px' } },
          { key: 'len16Digits', tag: 'div', style: { display: 'block', width: '1234567890123456', height: '10px' } },
          { key: 'lenFloat', tag: 'div', style: { display: 'block', width: '12.5', height: '10px' } },
          { key: 'lenExp', tag: 'div', style: { display: 'block', width: '1e2', height: '10px' } },
          { key: 'lenTrimAscii', tag: 'div', style: { display: 'block', width: ' 22px ', height: '10px' } },
          { key: 'lenTrimUnicode', tag: 'div', style: { display: 'block', width: '\u00a022px\u3000', height: '10px' } },
          { key: 'lenUpperPx', tag: 'div', style: { display: 'block', width: '24PX', height: '10px' } },
          { key: 'lenPlusPx', tag: 'div', style: { display: 'block', width: '+12px', height: '10px' } },
          { key: 'lenNegPx', tag: 'div', style: { display: 'block', width: '-4px', height: '10px' } },
          { key: 'lenCalc', tag: 'div', style: { display: 'block', width: 'calc(10px + 2em)', height: '10px' } },
          { key: 'lenEm', tag: 'div', style: { display: 'block', width: '1.5em', height: '10px' } },
          { key: 'lenRem', tag: 'div', style: { display: 'block', width: '2rem', height: '10px' } },
          { key: 'lenCh', tag: 'div', style: { display: 'block', width: '3ch', height: '10px' } },
          { key: 'lenMinBig', tag: 'div', style: { display: 'block', width: '10px', minWidth: '999999999999999', height: '10px' } },
          { key: 'lenMaxInt', tag: 'div', style: { display: 'block', width: '10px', maxWidth: '16777217', height: '10px' } },
          { key: 'lenPct', tag: 'div', style: { display: 'block', width: '50%', height: '24px' } },
        ] },
        { key: 'gMargin', tag: 'div', style: { display: 'block', width: '300px', boxSizing: 'border-box' }, children: [
          { key: 'marginAutoX', tag: 'div', style: { display: 'block', width: '100px', height: '20px', marginLeft: 'auto', marginRight: 'auto' } },
          { key: 'marginAutoY', tag: 'div', style: { display: 'block', width: '120px', height: '20px', marginLeft: 'auto', marginRight: 'auto', marginTop: 'auto', marginBottom: 'auto' } },
          { key: 'marginTopOnly', tag: 'div', style: { display: 'block', width: '80px', height: '10px', marginTop: 'auto' } },
          { key: 'marginBottomOnly', tag: 'div', style: { display: 'block', width: '80px', height: '10px', marginBottom: 'auto' } },
          { key: 'marginNone', tag: 'div', style: { display: 'block', width: '80px', height: '10px', marginTop: '0' } },
          { key: 'marginUnits', tag: 'div', style: {
            display: 'block', width: '200px', height: '20px', chWidth: '6px', boxSizing: 'border-box',
            marginTop: '1rem', marginRight: '2em', marginBottom: '10%', marginLeft: '1ch',
          } },
        ] },
        { key: 'gContainer', tag: 'div', style: { display: 'block', width: '300px', boxSizing: 'border-box' }, children: [
          { key: 'containSize', tag: 'div', style: { display: 'block', width: '150px', height: '30px', containerType: 'size', boxSizing: 'border-box' }, children: [
            { key: 'containSizeIn', tag: 'div', style: { display: 'block', width: '100px', height: '20px' } },
          ] },
          { key: 'containInline', tag: 'div', style: { display: 'block', width: '160px', height: '24px', containerType: 'inline-size', boxSizing: 'border-box' }, children: [
            { key: 'containInlineIn', tag: 'div', style: { display: 'block', width: '80px', height: '10px' } },
          ] },
          { key: 'containNormal', tag: 'div', style: { display: 'block', width: '50px', height: '10px', containerType: 'normal' } },
          { key: 'containEmpty', tag: 'div', style: { display: 'block', width: '50px', height: '10px', containerType: '' } },
          { key: 'aspect1', tag: 'div', style: { display: 'block', width: '160px', aspectRatio: '16 / 9', boxSizing: 'border-box' } },
          { key: 'aspectAuto', tag: 'div', style: { display: 'block', width: '90px', height: '20px', aspectRatio: 'auto', boxSizing: 'border-box' }, text: 'auto' },
          { key: 'aspectInt', tag: 'div', style: { display: 'block', width: '100px', aspectRatio: '2', boxSizing: 'border-box' } },
          { key: 'aspectZero', tag: 'div', style: { display: 'block', width: '100px', height: '20px', aspectRatio: '0', boxSizing: 'border-box' } },
          { key: 'multiCols', tag: 'div', style: { display: 'block', width: '300px', columns: '2', boxSizing: 'border-box' }, children: [
            { key: 'multiColsA', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
            { key: 'multiColsB', tag: 'div', style: { display: 'block', width: '80px', height: '20px' } },
          ] },
          { key: 'multiCount', tag: 'div', style: { display: 'block', width: '240px', columnCount: '3', boxSizing: 'border-box' }, children: [
            { key: 'multiCountA', tag: 'div', style: { display: 'block', height: '20px' } },
            { key: 'multiCountB', tag: 'div', style: { display: 'block', height: '20px' } },
          ] },
          { key: 'multiWidth', tag: 'div', style: { display: 'block', width: '240px', columnWidth: '80px', boxSizing: 'border-box' }, children: [
            { key: 'multiWidthA', tag: 'div', style: { display: 'block', height: '20px' } },
            { key: 'multiWidthB', tag: 'div', style: { display: 'block', height: '20px' } },
          ] },
        ] },
        { key: 'gExtras', tag: 'div', style: { display: 'block', width: '220px', boxSizing: 'border-box' }, children: [
          { key: 'extraOnly', tag: 'div', style: { display: 'block', width: '60px', height: '12px', fooBar: 'x' } },
          { key: 'extraOverflow', tag: 'div', style: { display: 'block', width: '60px', height: '12px', overflow: 'hidden', overflowY: 'scroll', zIndex: '5' } },
          { key: 'extraMargin', tag: 'div', style: { display: 'block', width: '60px', height: '12px', marginTop: 'auto', fooBaz: '' } },
          { key: 'extraVisible', tag: 'div', style: { display: 'block', width: '60px', height: '12px', overflow: 'visible', visibility: 'hidden', opacity: '0.5' } },
          { key: 'extraZero', tag: 'div', style: { display: 'block', width: '10px', height: '12px', overflowX: 'visible' } },
        ] },
      ],
    }],
  };
}

const KEYWORD_DELTAS = [
  { nodes: [
    { key: 'root', style: { width: '520px' } },
    { key: 'posAbsolute', style: { position: 'fixed', top: '10px', left: '20px', width: '50px' } },
    { key: 'posRelative', style: { position: 'static', top: '0px', left: '0px' } },
    { key: 'ovHidden', style: { overflow: 'visible' } },
    { key: 'ovVisible', style: { overflow: 'hidden visible' } },
    { key: 'gWhite', style: { width: '80px' } },
    { key: 'wsNormal', style: { whiteSpace: 'nowrap' } },
    { key: 'wsNowrap', style: { whiteSpace: 'pre' } },
    { key: 'wsWeird', style: { whiteSpace: 'pre-line' } },
    { key: 'alignRtlStart', style: { textAlign: 'end' } },
    { key: 'alignLtrCenter', style: { direction: 'rtl' } },
    { key: 'lhFactor2', style: { lineHeight: '2.5' } },
    { key: 'lhPx', style: { lineHeight: '30px' } },
    { key: 'lhNormal', style: { fontSize: '24px' } },
    { key: 'lenTrimUnicode', style: { width: '31px' } },
    { key: 'lenInt24', style: { width: '12px' } },
    { key: 'marginAutoX', style: { marginLeft: '10px' } },
    { key: 'containSize', style: { containerType: 'inline-size' } },
    { key: 'aspect1', style: { width: '200px' } },
    { key: 'multiCount', style: { columnCount: '2' } },
    { key: 'ovXExtra', style: { overflowY: 'hidden', overflowX: 'hidden' } },
  ] },
  { nodes: [
    { key: 'posAbsolute', style: { position: 'absolute', top: '4px', left: '8px' } },
    { key: 'ovVisible', style: { overflow: '  visible  hidden ' } },
    { key: 'lhZero', style: { lineHeight: '1.5' } },
    { key: 'boxBorder', style: { boxSizing: 'content-box' } },
    { key: 'lenTrimAscii', style: { width: '\t+7px\n' } },
  ] },
];

function fontMatrixTree() {
  const base = { display: 'block', fontSize: '16px', lineHeight: '20px' };
  const entry = (key, style, text = 'Fg') => ({ key, tag: 'div', style: { ...base, width: '2em', ...style }, text });
  return {
    templateId: 'm415.font.matrix',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '600px', boxSizing: 'border-box', fontSize: '16px', lineHeight: '20px' },
      children: [
        { key: 'defaultFont', tag: 'div', style: { display: 'block', width: '120px', height: '20px' }, text: 'def' },
        entry('fontSizeInt', { fontSize: '18px' }),
        entry('fontSizeDecimal', { fontSize: '17.5px' }),
        entry('fontSizeUpper', { fontSize: '24PX' }),
        entry('fontSizeSpaced', { fontSize: ' 18px ' }),
        entry('fontSizeTab', { fontSize: '\t18px\n' }),
        entry('fontSizeNbsp', { fontSize: '\u00a020px\u3000' }),
        entry('fontSizeRaw', { fontSize: 'abc' }),
        entry('fontSizeEm', { fontSize: '1.5em' }),
        entry('fontSizeExp', { fontSize: '1e2px' }),
        entry('fontSizeHugeExp', { fontSize: '1e39px' }),
        entry('fontSizePlus', { fontSize: '+12px' }),
        entry('fontSizeNeg', { fontSize: '-4px' }),
        entry('fontSizeEmpty', { fontSize: '' }),
        entry('fontSizeZero', { fontSize: '0px' }),
        entry('fontFamilyPlain', { fontFamily: 'sans-serif' }),
        entry('fontFamilyList', { fontFamily: '"Noto Sans SC", serif' }),
        entry('fontFamilyTab', { fontFamily: 'a\tb' }),
        entry('fontFamilyDoubleSpace', { fontFamily: 'a  b' }),
        entry('fontFamilySpaced', { fontFamily: ' a b ' }),
        entry('fontFamilyZh', { fontFamily: '微软雅黑' }),
        entry('fontFamilyEscape', { fontFamily: 'A"B\\C\u0001D微软' }),
        entry('fontStyleNormalNormal', { fontStyle: 'normal' }),
        entry('fontStyleNormalUpper', { fontStyle: 'NORMAL' }),
        entry('fontStyleItalic', { fontStyle: 'italic' }),
        entry('fontStyleOblique', { fontStyle: 'oblique 12deg' }),
        entry('fontStyleSideways', { fontStyle: 'sideways' }),
        entry('fontWeightNormal', { fontWeight: 'normal' }),
        entry('fontWeight400', { fontWeight: '400' }),
        entry('fontWeightBold', { fontWeight: 'bold' }),
        entry('fontWeightHeavy', { fontWeight: 'heavy' }),
        entry('fontStretchNormal', { fontStretch: 'normal' }),
        entry('fontStretchCondensed', { fontStretch: 'condensed' }),
        entry('fontStretchPct', { fontStretch: '120%' }),
        entry('fontStretchWide', { fontStretch: 'wide' }),
        entry('letterSpacingNormal', { letterSpacing: 'normal' }),
        entry('letterSpacingNormalUpper', { letterSpacing: 'NORMAL' }),
        entry('letterSpacingPx', { letterSpacing: '1.5px' }),
        entry('letterSpacingEm', { letterSpacing: '0.5em' }),
        entry('letterSpacingCalc', { letterSpacing: 'calc(1px + 2px)' }),
        entry('wordSpacingNormal', { wordSpacing: 'normal' }),
        entry('wordSpacingNormalMixed', { wordSpacing: 'Normal' }),
        entry('wordSpacingPx', { wordSpacing: '2px' }),
        entry('textTransformNone', { textTransform: 'none' }),
        entry('textTransformUpper', { textTransform: 'uppercase' }),
        entry('textTransformCapitalize', { textTransform: 'capitalize' }),
        entry('textTransformWeird', { textTransform: 'weird' }),
        entry('variantNumericNormal', { fontVariantNumeric: 'normal' }),
        entry('variantNumericNormalMixed', { fontVariantNumeric: 'Normal' }),
        entry('variantNumericTokens', { fontVariantNumeric: 'ordinal tnum slashed-zero' }),
        entry('variantNumericWeird', { fontVariantNumeric: 'weird-token' }),
        entry('featureSettingsNormal', { fontFeatureSettings: 'normal' }),
        entry('featureSettingsQuote', { fontFeatureSettings: '"liga" 0, "kern" on' }),
        entry('featureSettingsUnterminated', { fontFeatureSettings: '"unterminated' }),
        entry('featureSettingsLiga', { fontFeatureSettings: 'liga 2' }),
        entry('kerningAuto', { fontKerning: 'auto' }),
        entry('kerningNone', { fontKerning: 'none' }),
        entry('kerningNormal', { fontKerning: 'normal' }),
        entry('kerningWeird', { fontKerning: 'weird' }),
        entry('directionLtr', { direction: 'ltr' }),
        entry('directionRtl', { direction: 'rtl' }),
        entry('directionDiagonal', { direction: 'diagonal' }),
        entry('fontExtras', {
          writingMode: 'vertical-rl', textOrientation: 'upright', unicodeBidi: 'bidi-override',
          lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700', synthesis: 'weight style',
        }),
        entry('fontFull', {
          fontFamily: '"Noto Sans SC", serif', fontSize: '18px', fontWeight: '700', fontStyle: 'italic',
          fontStretch: 'condensed', letterSpacing: '1.5px', wordSpacing: '2px', textTransform: 'uppercase',
          fontVariantNumeric: 'ordinal tnum slashed-zero', fontFeatureSettings: '"liga" 0, "kern" on',
          fontKerning: 'none', direction: 'rtl',
        }),
        entry('fontAllNormal', {
          fontStyle: 'normal', letterSpacing: 'normal', wordSpacing: 'normal',
          fontVariantNumeric: 'normal', fontFeatureSettings: 'normal',
        }),
        entry('defaultFontCacheHit', { fontSize: '16px', lineHeight: '20px' }),
        { key: 'defaultFontDup', tag: 'div', style: { display: 'block', width: '32px', height: '20px' }, text: 'def' },
      ],
    }],
  };
}

function extremeTree() {
  return {
    templateId: 'm415.extreme',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '200px', boxSizing: 'border-box' },
      children: [
        { key: 'lhInf', tag: 'div', style: { display: 'block', width: '100px', fontSize: '20px', lineHeight: 'inf' }, text: 'inf' },
        { key: 'fontInf', tag: 'div', style: { display: 'block', width: '2em', fontSize: '1e39px', lineHeight: '20px' }, text: 'big' },
      ],
    }],
  };
}

const FONT_DELTAS = [
  { nodes: [
    { key: 'defaultFont', style: { fontWeight: '700', fontFamily: 'Georgia, serif' } },
    { key: 'fontSizeInt', style: { fontSize: '24PX' } },
    { key: 'fontFull', style: { fontWeight: '400', fontStyle: 'normal', fontFamily: 'serif', letterSpacing: 'normal', wordSpacing: 'normal' } },
    { key: 'fontStyleItalic', style: { fontStyle: 'Normal' } },
    { key: 'fontFamilyZh', style: { fontFamily: 'a\tb' } },
    { key: 'fontSizeNbsp', style: { fontSize: '\u00a0 22px \u3000' } },
    { key: 'fontExtras', style: { lang: 'fr', writingMode: 'horizontal-tb' } },
    { key: 'variantNumericTokens', style: { fontVariantNumeric: 'normal' } },
    { key: 'featureSettingsQuote', style: { fontFeatureSettings: 'normal' } },
    { key: 'kerningNone', style: { fontKerning: 'auto' } },
    { key: 'directionRtl', style: { direction: 'ltr' } },
  ] },
  { nodes: [
    { key: 'defaultFont', style: { fontWeight: 'normal', fontFamily: 'sans-serif', fontStyle: 'italic' } },
    { key: 'fontFull', style: { textTransform: 'uppercase', fontStretch: 'condensed' } },
    { key: 'fontSizeRaw', style: { fontSize: '1e39px' } },
    { key: 'fontSizeNeg', style: { fontSize: '-4px' } },
    { key: 'fontSizeUpper', style: { fontSize: ' 18PX ' } },
  ] },
  { ops: [
    { op: 'insert', key: 'insertDefault', parentKey: 'root', tag: 'div', style: { display: 'block', width: '140px', height: '20px', fontSize: '19px', lineHeight: '20px' }, text: 'ins' },
    { op: 'insert', key: 'insertGeneral', parentKey: 'root', tag: 'div', style: { display: 'block', width: '140px', height: '20px', fontSize: '19px', lineHeight: '20px', fontWeight: 'bold', fontFamily: 'serif' }, text: 'gen' },
  ] },
];

function makeEvictTree() {
  return {
    templateId: 'm415.font.evict',
    nodes: [{
      key: 'root', tag: 'div',
      style: { display: 'block', width: '300px', height: '400px' },
      children: Array.from({ length: 34 }, (_, i) => ({
        key: `fs${i}`, tag: 'div',
        style: { display: 'block', width: '100px', height: '10px', fontSize: `${11 + i}px`, lineHeight: '12px' },
      })),
    }],
  };
}

const PARITY_STYLES = [
  {},
  { fontSize: '18px' },
  { fontSize: '17.5px' },
  { fontSize: '24PX' },
  { fontSize: ' 18px ' },
  { fontSize: '\t18px\n' },
  { fontSize: '\u00a020px\u3000' },
  { fontSize: '\u00a0' },
  { fontSize: 'abc' },
  { fontSize: '1.5em' },
  { fontSize: '1e2px' },
  { fontSize: '1e39px' },
  { fontSize: '+12px' },
  { fontSize: '-4px' },
  { fontSize: '' },
  { fontSize: '0px' },
  { fontSize: '12.5' },
  { fontSize: '0.5' },
  { fontSize: '-0' },
  { fontSize: '+0' },
  { fontSize: '1234567890123456px' },
  { fontSize: '999999999999999px' },
  { fontSize: '16777217px' },
  { fontSize: '1E2PX' },
  { fontSize: '5Px' },
  { fontSize: 'a"b\\c\u0001微软' },
  { fontSize: '  ' },
  { fontSize: '\u00a0\u3000' },
  { fontSize: '24px\n' },
  { fontFamily: 'sans-serif' },
  { fontFamily: 'Sans-Serif' },
  { fontFamily: '"Noto Sans SC", serif' },
  { fontFamily: 'a\tb' },
  { fontFamily: 'a  b' },
  { fontFamily: ' a b ' },
  { fontFamily: '微软雅黑' },
  { fontFamily: '微软\u00a0雅黑' },
  { fontFamily: 'A"B\\C\u0001D微软' },
  { fontFamily: "'single'" },
  { fontFamily: 'serif, monospace' },
  { fontFamily: ',,' },
  { fontStyle: 'normal' },
  { fontStyle: 'Normal' },
  { fontStyle: 'NORMAL' },
  { fontStyle: '' },
  { fontStyle: 'italic' },
  { fontStyle: 'oblique' },
  { fontStyle: 'oblique 12deg' },
  { fontStyle: 'sideways' },
  { fontWeight: 'normal' },
  { fontWeight: 'bold' },
  { fontWeight: '400' },
  { fontWeight: '700' },
  { fontWeight: 'heavy' },
  { fontWeight: '1000' },
  { fontWeight: '1' },
  { fontWeight: 'abc' },
  { fontStretch: 'normal' },
  { fontStretch: 'condensed' },
  { fontStretch: '75%' },
  { fontStretch: '120%' },
  { fontStretch: 'wide' },
  { fontStretch: 'ultra-expanded' },
  { fontStretch: '0%' },
  { fontStretch: 'abc' },
  { letterSpacing: 'normal' },
  { letterSpacing: 'Normal' },
  { letterSpacing: '' },
  { letterSpacing: '1.5px' },
  { letterSpacing: '0.5em' },
  { letterSpacing: 'calc(1px + 2px)' },
  { letterSpacing: '-1px' },
  { wordSpacing: 'normal' },
  { wordSpacing: 'Normal' },
  { wordSpacing: '' },
  { wordSpacing: '2px' },
  { wordSpacing: '0.2em' },
  { textTransform: 'none' },
  { textTransform: 'uppercase' },
  { textTransform: 'capitalize' },
  { textTransform: 'lowercase' },
  { textTransform: 'weird' },
  { textTransform: '' },
  { fontVariantNumeric: 'normal' },
  { fontVariantNumeric: 'Normal' },
  { fontVariantNumeric: '' },
  { fontVariantNumeric: 'ordinal tnum slashed-zero' },
  { fontVariantNumeric: 'weird-token' },
  { fontFeatureSettings: 'normal' },
  { fontFeatureSettings: 'Normal' },
  { fontFeatureSettings: '' },
  { fontFeatureSettings: '"liga" 0, "kern" on' },
  { fontFeatureSettings: '"unterminated' },
  { fontFeatureSettings: 'liga 2' },
  { fontFeatureSettings: '"tnum" 1, "liga" 0, "kern" on' },
  { fontKerning: 'auto' },
  { fontKerning: 'normal' },
  { fontKerning: 'none' },
  { fontKerning: 'weird' },
  { fontKerning: '' },
  { fontKerning: 'Auto' },
  { direction: 'ltr' },
  { direction: 'rtl' },
  { direction: 'diagonal' },
  { direction: '' },
  {
    fontSize: '18px', fontWeight: '700', fontStyle: 'italic', fontFamily: '"Noto Sans SC", serif',
    fontStretch: 'condensed', letterSpacing: '1.5px', wordSpacing: '2px', textTransform: 'uppercase',
    fontVariantNumeric: 'ordinal tnum slashed-zero', fontFeatureSettings: '"liga" 0, "kern" on',
    fontKerning: 'none', direction: 'rtl', writingMode: 'vertical-rl', textOrientation: 'upright',
    unicodeBidi: 'bidi-override', lang: 'zh-CN', opticalSizing: 'none', variationSettings: '"wght" 700',
    synthesis: 'weight style',
  },
  {
    fontSize: '18px', fontStyle: 'normal', letterSpacing: 'normal', wordSpacing: 'normal',
    fontVariantNumeric: 'normal', fontFeatureSettings: 'normal',
  },
  {
    fontSize: '18px', fontStyle: 'NORMAL', letterSpacing: 'Normal', wordSpacing: 'normal',
    fontVariantNumeric: 'NORMAL', fontFeatureSettings: 'normal',
  },
  {
    fontSize: '18px', fontStyle: ' normal ', letterSpacing: ' normal ', wordSpacing: 'normal',
    fontVariantNumeric: 'normal', fontFeatureSettings: 'normal',
  },
  { fontSize: '18px', fooBar: 'x' },
  { fontSize: '18px', overflow: 'hidden', overflowX: 'visible', overflowY: 'scroll' },
  { fontSize: '18px', fontWeight: '400', fontStyle: 'normal', fontFamily: 'sans-serif' },
];

const M408_SHA = '3d78f8f857046ab132ea5ced208a98df832663e1ae545409a1507b9a67406427';
const M415_SHA = 'ca7b037ceca2ab8330c0b81d2c4d7e79bffc5e4c2f14bba6cc3f0fa304da57a2';
const M426_SIZE = 525926;
const M426_SHA = '6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a';
const WASM_BUDGET = 584723;
const SCENE241_REPORT_HASH = '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83';
const SCENE241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

// Captured from the M408 base artifact (520,139 B / sha256 3d78f8f8...6427)
// before the M415 change; frame hashes are sha256(JSON.stringify(rowsOf(result))).
const KEYWORD_HASHES = [
  'f30c77a6c2f3f77c4d13b9f97d9b6da8aa30e260e6a9f6485ca4f1d111b255ff',
  'fcd33da240835ea79edb66c7de637bba59abdb3fe797d35bb60ae691fab5c0ef',
  'f7718177fbc016d7524367016192e9b6733b806a3f02fbd88c46bb9667a77444',
];
const KEYWORD_COMBINED_HASH = '0ad868f6c1c6df2752b256594f6e3b5df657365fa6ed90d2b980a02561200167';
const FONT_HASHES = [
  '857eea2eab8f99e961aec2b618fc2a212da2de2243e69c48aa137503b8f3e3e8',
  '7ad2838646219db54b21d77b45ab47f513d53c429c4d1f15558e748e7456db7a',
  '02171a6522a5b7d5efdef3cab6e0c7efa3f89f7eae9f54e5b91352ca465cbfaf',
  '06363366f74f81336241fe27ab343726819584d5b53d072be152447e002ef925',
];
const FONT_COMBINED_HASH = '65ec27b2cf087442d36ebef55d01088ccc6c4ce2c3c08d363184f6c2832abec7';
const EXTREME_HASH = '1553b23ed69552a62405f1bebdd7f58e859fdc3e4c52e3102eced26d228dd4ee';
const EVICT_HASHES = [
  'f490bb8043342aead1e27cd72a3dbf78dc871fe317e53f6873e72f8c694b0108',
  'f490bb8043342aead1e27cd72a3dbf78dc871fe317e53f6873e72f8c694b0108',
];
const PARITY_COUNT = PARITY_STYLES.length;

function expectRect(frame, key, expected, label) {
  const row = frame[key];
  assert.ok(row, `${label}: missing node ${key}`);
  assert.deepEqual(row.rect, expected, `${label}: ${key} rect`);
}

function mountFrames(bridge, tree, deltas, id, treeKey) {
  const m = bridge.mount(id, tree, { treeKey, viewport: VIEWPORT });
  assert.equal(m.status, AUDIT_STATUS_OK, `${treeKey} mount status`);
  assert.equal(m.ok, true, `${treeKey} mount ok`);
  const frames = [rowsOf(m)];
  deltas.forEach((delta, di) => {
    const r = bridge.updateInstance(id, delta);
    assert.equal(r.status, AUDIT_STATUS_OK, `${treeKey} delta ${di + 1} status`);
    frames.push(rowsOf(r));
  });
  return frames;
}

test('M415/M426 artifact pin: current cold-branch split wasm matches M426, 0 imports / 23 exports', () => {
  const bytes = readOwnWasm();
  assert.equal(bytes.byteLength, M426_SIZE, `audit_layout_kernel.wasm size expected ${M426_SIZE}, got ${bytes.byteLength}`);
  assert.ok(bytes.byteLength <= WASM_BUDGET, `wasm size budget ${WASM_BUDGET} exceeded: ${bytes.byteLength}`);
  const sha = createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha, M426_SHA, 'wasm sha256 matches M426 artifact');
  assert.notEqual(sha, M415_SHA);
  assert.notEqual(sha, M408_SHA);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'wasm has 0 external imports');
  assert.equal(WebAssembly.Module.exports(mod).length, 23, 'wasm keeps the 23 frozen ABI exports');
});

test('M415 241-node FULL computeKernelBoxReport hash and 241 box rows stay bit-identical to M408 baseline', async () => {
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
    assert.equal(hashJson(rows), SCENE241_ROWS_HASH, 'all 241 rows bit-identical to M408 baseline');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

// Covers every M415 style_compile branch change on the layout output path:
// - position_layout_flags: static/relative/absolute/fixed/sticky/empty
// - overflow keyword + first_token_is_visible: visible/hidden/auto/scroll/multi-token/
//   spaced/NBSP/empty + overflowX/Y extras
// - float left/right/none wrapping, boxSizing border-box/content-box/auto fallback
// - whiteSpace match fast paths (normal/pre/pre-wrap/pre-line/nowrap/weird/empty/upper)
// - textAlign + direction (LF_RTL read once) for ltr/rtl start/center/end/right/justify
// - line_height_kind numeric gate + precomputed CachedLength: 20px/1.5/2/0/normal/auto/
//   nan/space-1.5/120%/1.25rem/empty/+2/.5/1e1/-1
// - style.rs trim_ws + fast_int: 0/-0/+0/16777217/999999999999999/16-digit/12.5/1e2/
//   ASCII+Unicode trimmed px/24PX/+12px/-4px/calc/em/rem/ch/percent/minWidth/maxWidth
// - extended_layout_flags gates: margin auto variants/units, containerType, aspectRatio,
//   columns/columnCount/columnWidth
// - extras-only keys (has_extra_keys) and extras combined with overflow/margin/visibility
test('M415 keyword/flag/line-height/length fixtures match M408 base bit-identically (mount + 2 warm deltas + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFrames(bridge, keywordFlagsTree(), KEYWORD_DELTAS, 'm415-keyword', 'm415:keyword');
    assert.equal(frames.length, KEYWORD_HASHES.length);
    frames.forEach((frame, fi) => {
      assert.equal(hashJson(frame), KEYWORD_HASHES[fi], `keyword frame ${fi} bit-identical to M408 base`);
    });
    assert.equal(hashJson(frames), KEYWORD_COMBINED_HASH, 'combined keyword frames hash matches M408 base');

    const f0 = frames[0];
    expectRect(f0, 'root', [0, 0, 600, 1982.800048828125], 'keyword f0');
    // position_layout_flags matrix.
    expectRect(f0, 'posStatic', [0, 0, 30, 10], 'keyword f0');
    expectRect(f0, 'posRelative', [0, 10, 30, 10], 'keyword f0');
    expectRect(f0, 'posAbsolute', [11, 7, 40, 12], 'keyword f0');
    expectRect(f0, 'posFixed', [9, 3, 44, 14], 'keyword f0');
    expectRect(f0, 'posSticky', [0, 20, 32, 9], 'keyword f0');
    expectRect(f0, 'posEmpty', [0, 29, 33, 8], 'keyword f0');
    // boxSizing fast compare + content-box fallback.
    expectRect(f0, 'boxBorder', [0, 296, 60, 20], 'keyword f0');
    expectRect(f0, 'boxContent', [0, 316, 72, 20], 'keyword f0');
    expectRect(f0, 'boxAuto', [0, 336, 60, 20], 'keyword f0');
    // Float layout flags.
    expectRect(f0, 'floatLeft', [0, 226, 50, 24], 'keyword f0');
    expectRect(f0, 'floatRight', [140, 226, 40, 20], 'keyword f0');
    expectRect(f0, 'floatText', [0, 236, 180, 60], 'keyword f0');
    // line_height_kind: absolute px, factors, zero, normal, dynamic auto, nan/negative fallback,
    // trimmed factor and percent/rem lengths. Mutation guard: dropping the numeric-char gate
    // or passing a stale CachedLength changes these line-box heights.
    expectRect(f0, 'lhPx', [0, 876, 150, 20], 'keyword f0');
    expectRect(f0, 'lhFactor15', [0, 896, 150, 30], 'keyword f0');
    expectRect(f0, 'lhFactor2', [0, 926, 150, 40], 'keyword f0');
    expectRect(f0, 'lhZero', [0, 966, 150, 20], 'keyword f0');
    expectRect(f0, 'lhNormal', [0, 986, 150, 20], 'keyword f0');
    expectRect(f0, 'lhAuto', [0, 1006, 150, 24], 'keyword f0');
    expectRect(f0, 'lhNan', [0, 1030, 150, 20], 'keyword f0');
    expectRect(f0, 'lhSpaced', [0, 1050, 150, 30], 'keyword f0');
    expectRect(f0, 'lhPct', [0, 1080, 150, 28.800048828125], 'keyword f0');
    expectRect(f0, 'lhRem', [0, 1108.800048828125, 150, 20], 'keyword f0');
    expectRect(f0, 'lhPlus2', [0, 1148.800048828125, 150, 40], 'keyword f0');
    // style::length / fast_int / trim_ws boundaries. Mutation guard: a broken fast_int cast
    // changes lenInt24/lenBig15; losing the Unicode trim fallback changes lenTrimUnicode.
    expectRect(f0, 'lenZero', [0, 1248.800048828125, 0, 10], 'keyword f0');
    expectRect(f0, 'lenNegZero', [0, 1258.800048828125, 0, 10], 'keyword f0');
    expectRect(f0, 'lenPlusZero', [0, 1268.800048828125, 0, 10], 'keyword f0');
    expectRect(f0, 'lenZeroPx', [0, 1278.800048828125, 0, 10], 'keyword f0');
    expectRect(f0, 'lenInt24', [0, 1288.800048828125, 16777216, 10], 'keyword f0');
    expectRect(f0, 'lenBig15', [0, 1298.800048828125, 999999986991104, 10], 'keyword f0');
    expectRect(f0, 'len16Digits', [0, 1308.800048828125, 1234567948140544, 10], 'keyword f0');
    expectRect(f0, 'lenFloat', [0, 1318.800048828125, 12.5, 10], 'keyword f0');
    expectRect(f0, 'lenExp', [0, 1328.800048828125, 100, 10], 'keyword f0');
    expectRect(f0, 'lenTrimAscii', [0, 1338.800048828125, 22, 10], 'keyword f0');
    expectRect(f0, 'lenTrimUnicode', [0, 1348.800048828125, 22, 10], 'keyword f0');
    expectRect(f0, 'lenUpperPx', [0, 1358.800048828125, 300, 10], 'keyword f0');
    expectRect(f0, 'lenPlusPx', [0, 1368.800048828125, 12, 10], 'keyword f0');
    expectRect(f0, 'lenNegPx', [0, 1378.800048828125, 0, 10], 'keyword f0');
    expectRect(f0, 'lenCalc', [0, 1388.800048828125, 42, 10], 'keyword f0');
    expectRect(f0, 'lenEm', [0, 1398.800048828125, 24, 10], 'keyword f0');
    expectRect(f0, 'lenRem', [0, 1408.800048828125, 32, 10], 'keyword f0');
    expectRect(f0, 'lenCh', [0, 1418.800048828125, 300, 10], 'keyword f0');
    expectRect(f0, 'lenMinBig', [0, 1428.800048828125, 999999986991104, 10], 'keyword f0');
    expectRect(f0, 'lenMaxInt', [0, 1438.800048828125, 10, 10], 'keyword f0');
    expectRect(f0, 'lenPct', [0, 1448.800048828125, 150, 24], 'keyword f0');
    // extended_layout_flags gates: margin auto, units, containment, aspect ratio, multicol.
    expectRect(f0, 'marginAutoX', [100, 1472.800048828125, 100, 20], 'keyword f0');
    expectRect(f0, 'marginAutoY', [90, 1492.800048828125, 120, 20], 'keyword f0');
    expectRect(f0, 'marginTopOnly', [0, 1512.800048828125, 80, 10], 'keyword f0');
    expectRect(f0, 'marginUnits', [6, 1558.800048828125, 200, 20], 'keyword f0');
    expectRect(f0, 'containSize', [0, 1608.800048828125, 150, 30], 'keyword f0');
    expectRect(f0, 'aspect1', [0, 1682.800048828125, 160, 90], 'keyword f0');
    expectRect(f0, 'aspectAuto', [0, 1772.800048828125, 90, 20], 'keyword f0');
    expectRect(f0, 'aspectInt', [0, 1792.800048828125, 100, 50], 'keyword f0');
    expectRect(f0, 'aspectZero', [0, 1842.800048828125, 100, 20], 'keyword f0');
    expectRect(f0, 'multiCols', [0, 1862.800048828125, 300, 20], 'keyword f0');
    expectRect(f0, 'multiCount', [0, 1882.800048828125, 240, 20], 'keyword f0');
    expectRect(f0, 'multiWidth', [0, 1902.800048828125, 240, 20], 'keyword f0');
    expectRect(f0, 'extraOnly', [0, 1922.800048828125, 60, 12], 'keyword f0');
    expectRect(f0, 'extraOverflow', [0, 1934.800048828125, 60, 12], 'keyword f0');

    // Warm delta frames: style patches move nodes across the position/overflow/whiteSpace/
    // lineHeight/boxSizing/length branches; the delta hashes above pin all 123 rows.
    assert.equal(frames[1].root.rect[2], 520, 'keyword delta 1 root width');
    expectRect(frames[1], 'posAbsolute', [20, 10, 50, 12], 'keyword f1');
    expectRect(frames[2], 'posAbsolute', [8, 4, 50, 12], 'keyword f2');
    expectRect(frames[2], 'boxBorder', [0, 296, 72, 20], 'keyword f2');
    expectRect(frames[2], 'lhZero', [0, 986, 150, 30], 'keyword f2');
    expectRect(frames[2], 'lenTrimAscii', [0, 1368.800048828125, 7, 10], 'keyword f2');

    const remount = mountFrames(bridge, keywordFlagsTree(), [], 'm415-keyword-remount', 'm415:keyword:remount');
    assert.deepEqual(remount[0], frames[0], 'keyword remount matches mount bit-exactly');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

// Covers the M415 style_compile font paths:
// - compile_font_signature default-shaped gate: default/empty font keys, fontSize-only,
//   "normal"/"NORMAL" variants for fontStyle/letterSpacing/wordSpacing/fontVariantNumeric/
//   fontFeatureSettings; general path for fontFamily/fontWeight/fontStretch/textTransform/
//   fontKerning/direction/extras and every non-normal value
// - fs_parse_px fast path (lowercase integer NNpx) + cold fs_parse_px_slow (24PX, spaces,
//   17.5px, 1e2px, 1e39px inf, +12px, -4px, 0px, empty, raw)
// - fontSize boxes are 2em wide so resolved font sizes show up in geometry
// - fs_trim_collapse_cow ASCII borrow vs cold owned path (tabs, double spaces, edges,
//   Chinese family, NBSP) and fs_push_quote escapes (quote/backslash/control/unicode)
// - 3 warm deltas (including two inserts) plus remount
test('M415 font default/general matrix matches M408 base bit-identically (mount + 3 deltas incl. inserts + remount)', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFrames(bridge, fontMatrixTree(), FONT_DELTAS, 'm415-font', 'm415:font');
    assert.equal(frames.length, FONT_HASHES.length);
    frames.forEach((frame, fi) => {
      assert.equal(hashJson(frame), FONT_HASHES[fi], `font frame ${fi} bit-identical to M408 base`);
    });
    assert.equal(hashJson(frames), FONT_COMBINED_HASH, 'combined font frames hash matches M408 base');

    const f0 = frames[0];
    expectRect(f0, 'root', [0, 0, 600, 1340], 'font f0');
    expectRect(f0, 'defaultFont', [0, 0, 120, 20], 'font f0');
    expectRect(f0, 'fontSizeInt', [0, 20, 36, 20], 'font f0');
    expectRect(f0, 'fontSizeDecimal', [0, 40, 35, 20], 'font f0');
    expectRect(f0, 'fontSizeUpper', [0, 60, 32, 20], 'font f0');
    expectRect(f0, 'fontSizeSpaced', [0, 80, 36, 20], 'font f0');
    expectRect(f0, 'fontSizeTab', [0, 100, 36, 20], 'font f0');
    expectRect(f0, 'fontSizeNbsp', [0, 120, 40, 20], 'font f0');
    expectRect(f0, 'fontSizeRaw', [0, 140, 32, 20], 'font f0');
    expectRect(f0, 'fontSizeEm', [0, 160, 48, 20], 'font f0');
    expectRect(f0, 'fontSizeExp', [0, 180, 200, 20], 'font f0');
    expectRect(f0, 'fontSizePlus', [0, 220, 24, 20], 'font f0');
    expectRect(f0, 'fontSizeNeg', [0, 240, 32, 20], 'font f0');
    expectRect(f0, 'fontSizeEmpty', [0, 260, 32, 20], 'font f0');
    expectRect(f0, 'fontSizeZero', [0, 280, 32, 20], 'font f0');
    expectRect(f0, 'fontFamilyPlain', [0, 300, 32, 20], 'font f0');
    expectRect(f0, 'fontFamilyList', [0, 320, 32, 20], 'font f0');
    expectRect(f0, 'fontFamilyTab', [0, 340, 32, 20], 'font f0');
    expectRect(f0, 'fontFamilyZh', [0, 400, 32, 20], 'font f0');
    expectRect(f0, 'fontFamilyEscape', [0, 420, 32, 20], 'font f0');
    expectRect(f0, 'fontStyleNormalNormal', [0, 440, 32, 20], 'font f0');
    expectRect(f0, 'fontStyleItalic', [0, 480, 32, 20], 'font f0');
    expectRect(f0, 'fontWeightNormal', [0, 540, 32, 20], 'font f0');
    expectRect(f0, 'fontFull', [0, 1260, 36, 20], 'font f0');
    expectRect(f0, 'fontAllNormal', [0, 1280, 32, 20], 'font f0');
    expectRect(f0, 'defaultFontDup', [0, 1320, 32, 20], 'font f0');
    // fontSizeHugeExp resolves to +inf (1e39px cast to f32) and 2em stays non-finite.
    assert.equal(Number.isFinite(f0.fontSizeHugeExp.rect[2]), false, 'font f0: 1e39px fontSize keeps non-finite em width');

    // Delta 1/2 move default-shaped styles onto the general path and back; delta 3 inserts a
    // default-shaped and a general font node, extending the box count 68 -> 70.
    assert.equal(Object.keys(frames[0]).length, 68, 'font f0 box count');
    assert.equal(Object.keys(frames[3]).length, 70, 'font f3 box count after inserts');
    expectRect(frames[3], 'insertDefault', [0, 1340, 140, 20], 'font f3');
    expectRect(frames[3], 'insertGeneral', [0, 1360, 140, 20], 'font f3');
    expectRect(frames[1], 'fontSizeInt', [0, 20, 32, 20], 'font f1');

    const remount = mountFrames(bridge, fontMatrixTree(), [], 'm415-font-remount', 'm415:font:remount');
    assert.deepEqual(remount[0], frames[0], 'font remount matches mount bit-exactly');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

test('M415 font signature cache (34 distinct sizes) mount and remount stay bit-identical to M408 base', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const first = bridge.mount('m415-evict-1', makeEvictTree(), { treeKey: 'm415:evict', viewport: VIEWPORT });
    assert.equal(first.status, AUDIT_STATUS_OK);
    const h1 = hashJson(rowsOf(first));
    assert.equal(h1, EVICT_HASHES[0], 'eviction tree first mount matches M408 base');
    const second = bridge.mount('m415-evict-2', makeEvictTree(), { treeKey: 'm415:evict:2', viewport: VIEWPORT });
    assert.equal(second.status, AUDIT_STATUS_OK);
    const h2 = hashJson(rowsOf(second));
    assert.equal(h2, EVICT_HASHES[1], 'eviction tree second mount matches M408 base');
    assert.equal(h1, h2, 'remount after font-signature cache eviction is bit-identical');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});

// Rust register_styles validates the JS-encoded fontMetricsId against the Rust FontSignature
// key; any divergence in the M415 default/general gate, px parser, whitespace normalization
// or quote escaping surfaces as PROTOCOL_ERROR (status 2) or a rejected mount here.
test('M415 font signature Rust<->JS parity across default-shaped/general/raw/trim/escape/extras styles', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    let okCount = 0;
    for (let i = 0; i < PARITY_STYLES.length; i += 1) {
      const style = PARITY_STYLES[i];
      const oracle = computeFontMetricsId(style);
      assert.equal(typeof oracle, 'number', `parity ${i}: JS oracle id`);
      const res = session.mountTree(`m415p-${i}`, {
        viewport: VIEWPORT,
        nodes: [
          { key: 'root', tag: 'div', style: { display: 'block', width: '200px', height: '100px', ...style } },
          { key: 'child', tag: 'div', parentKey: 'root', style: { display: 'block', width: '50px', height: '20px' } },
        ],
      });
      assert.equal(res.status, AUDIT_STATUS_OK, `parity ${i}: status=0 style=${JSON.stringify(style)}`);
      assert.equal(res.needsFull, false, `parity ${i}: needsFull=false`);
      assert.equal(res.boxCount, 2, `parity ${i}: root+child mounted`);
      okCount += 1;
    }
    assert.equal(okCount, PARITY_COUNT, 'parity matrix size');
    assert.equal(PARITY_STYLES.length, 112, 'parity matrix keeps all 112 style cases');
  } finally {
    session.disposeAll();
  }
});

// Non-finite extremes stay on the same path as the M408 base: lineHeight:"inf" resolves via
// cached_length (numeric gate skips the factor parse), fontSize:"1e39px" resolves via
// fs_parse_px_slow to +inf bits; both produce identical non-finite geometry.
test('M415 extreme values (lineHeight inf, fontSize 1e39px) match M408 base', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  const bridge = createOwnKernelLayoutBridge({ session, fontMetricsProvider: FONT, viewport: VIEWPORT });
  try {
    const frames = mountFrames(bridge, extremeTree(), [], 'm415-extreme', 'm415:extreme');
    assert.equal(frames.length, 1);
    assert.equal(hashJson(frames[0]), EXTREME_HASH, 'extreme frame matches M408 base');
    assert.equal(Number.isFinite(frames[0].lhInf.rect[3]), false, 'lineHeight inf height stays non-finite');
    assert.equal(Number.isFinite(frames[0].fontInf.rect[2]), false, 'fontSize 1e39px em width stays non-finite');
    assert.equal(frames[0].fontInf.rect[3], 20, 'fontSize 1e39px height still follows lineHeight 20px');
  } finally {
    bridge.disposeAll();
    session.disposeAll();
  }
});
