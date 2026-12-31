/**
 * M1468 StyleRecord v2 golden parity from resolver (Phase B migration rule 1).
 *
 * For a rich fixture corpus resolved by the current `StyleResolver`:
 *   - a canonical JSON-serializable "v1 golden snapshot" is built per element
 *     from the legacy 80-word record, `getBoxExtras()` and ALL ten side
 *     getters (`getFlexBasis`, `getCalcLengths`, `getMarginAuto`,
 *     `getGridStyle`, `getTableStyle`, `getBackgroundLayers`,
 *     `getAnimationStyle`, `getBoxExtras`, `getStyleShadows`,
 *     `getPseudoContent`);
 *   - every element is emitted as a 128-word StyleRecord v2 + typed side rows
 *     into one shared side-tables container, binary round-tripped through
 *     `encodeSideTablesV2` / `decodeSideTablesV2`, and decoded back with
 *     `decodeStyleRecordV2Fields`;
 *   - a COVERAGE_MANIFEST maps every v1 snapshot field path to its v2 word
 *     slot or side-table path and verifies field-level parity. A snapshot key
 *     without a manifest entry fails the test (nothing may be silently
 *     dropped), and a manifest entry never exercised by the corpus fails too.
 *
 * Plus explicit literal spot assertions (not derived from snapshots), a
 * zero-string traversal of emitted words / side tables / decoded view,
 * determinism checks, and a Rust source cross-check that the emitted word
 * indices and semantics match `crates/audit-layout-kernel/src/style.rs`
 * `mod typed_style_v2`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  parseAnimationShorthand,
  parseLength,
  parseTransitionShorthand,
} from '../../src/air-style/values.mjs';
import {
  ALIGN,
  AUX_NONE,
  BORDER_STYLE,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POINTER_EVENTS,
  POSITION,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_WORD,
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WORD_BREAK,
  createSideTables,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  STYLE_V2_PAINT_WORD,
  STYLE_V2_RESERVED_WORDS,
  buildStyleRecordV2FromResolved,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const STYLE_RS_TEXT = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/style.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');
const EMIT_SRC_TEXT = readFileSync(
  new URL('../../src/air-style/style-record-v2-emit.mjs', import.meta.url),
  'utf8',
);

// Independent M141 derivation of rev1 word 125 from a transforms side row.
function expectedTransformPctFlagsFor(words, transforms) {
  const ref = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  if (ref === 0) return 0;
  const row = Array.isArray(transforms) ? transforms[ref - 1] : null;
  if (!row || typeof row !== 'object') return 0;
  const read = (value) => {
    if (value === undefined || value === null) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  };
  const tx = read(row.translatePercentX);
  const ty = read(row.translatePercentY);
  const cx = read(row.translatePercentCrossX);
  const cy = read(row.translatePercentCrossY);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(cx) || !Number.isFinite(cy)) return 0;
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateY;
  return flags & STYLE_V2_REV1_TRANSFORM_PCT.mask;
}

// ---------------------------------------------------------------------------
// Fixture corpus: rich stylesheet + virtual tree (deterministic, no randomness)
// ---------------------------------------------------------------------------

const RULES = [
  {
    selector: '.margin-all',
    declarations: {
      display: 'block',
      position: 'relative',
      'box-sizing': 'border-box',
      width: '250px',
      height: '50%',
      'min-width': '20px',
      'max-width': '400px',
      'min-height': '10px',
      'max-height': 'none',
      margin: '10px 20px 30px 40px',
      padding: '1em 2% 3px 4vw',
      'border-width': '1px 2px 3px 4px',
      'border-style': 'solid',
      'border-color': '#abcdef',
      'overflow-x': 'hidden',
      'overflow-y': 'auto',
      'text-align': 'center',
      'letter-spacing': '1.5px',
      opacity: '0.75',
      'z-index': '7',
      'background-color': 'rgba(1, 2, 3, 0.25)',
      color: '#112233',
      'font-size': '18px',
      'line-height': '1.5',
      'font-weight': '600',
      'text-transform': 'uppercase',
      visibility: 'hidden',
      'pointer-events': 'none',
      'border-top-left-radius': '50%',
      'border-top-right-radius': '12px',
      'border-bottom-left-radius': '10px 20px',
    },
  },
  { selector: '.overflow-same', declarations: { overflow: 'scroll' } },
  {
    selector: '.auto-margin',
    declarations: { width: '200px', 'margin-left': 'auto', 'margin-right': 'auto', 'margin-top': '4px', 'margin-bottom': '0' },
  },
  {
    selector: '.pos-abs',
    declarations: { position: 'absolute', left: 'calc(50% - 10px)', right: '4px', top: 'calc(10px + 2px)', bottom: '1em' },
  },
  { selector: '.pos-sticky', declarations: { position: 'sticky', top: '10px', left: '20%' } },
  {
    selector: '.calc-insets',
    declarations: {
      position: 'absolute',
      left: 'calc(10% + 2px)',
      right: 'calc(20% - 4px)',
      top: 'calc(15% + 1px)',
      bottom: 'calc(5% - 2px)',
    },
  },
  {
    selector: '.math-a',
    declarations: {
      width: 'calc(100px + 2em)',
      'min-width': 'calc(50% - 20px)',
      'max-width': 'min(50%, 300px)',
      'min-height': 'min(40vw, 300px)',
      'max-height': 'clamp(100px, 20%, 400px)',
    },
  },
  {
    selector: '.math-b',
    declarations: { 'margin-left': 'calc(10px + 5%)', width: 'calc(2 * 40px)', height: 'max(20px, 10%)' },
  },
  { selector: '.media-box', declarations: { height: '40px' } },
  { selector: '.media-box', media: '(min-width: 1200px)', declarations: { width: '200px' } },
  { selector: '.media-box', media: '(max-width: 1200px)', declarations: { width: '150px' } },
  { selector: '.vars', declarations: { '--accent': '#102030', '--pad': '7px' } },
  {
    selector: '.vars-child',
    declarations: { color: 'var(--accent)', 'padding-left': 'var(--pad)', 'border-left-width': '2px', 'border-left-style': 'solid' },
  },
  {
    selector: '.flex-row',
    declarations: {
      display: 'flex',
      'flex-direction': 'row',
      'flex-wrap': 'wrap',
      'justify-content': 'space-between',
      'align-items': 'center',
      'row-gap': '8px',
      'column-gap': '12px',
    },
  },
  { selector: '.flex-px', declarations: { flex: '1 0 120px' } },
  { selector: '.flex-pct', declarations: { flex: '0 1 30%' } },
  { selector: '.flex-auto', declarations: { 'flex-basis': 'auto', 'flex-grow': '2', 'flex-shrink': '3' } },
  {
    selector: '.grid-cols',
    declarations: {
      display: 'grid',
      'grid-template-columns': '[main-start] 120px repeat(2, minmax(80px, 1fr)) fit-content(20%) [main-end]',
      'column-gap': '12px',
      'row-gap': '8px',
      'align-items': 'center',
      'justify-items': 'start',
      'align-self': 'end',
      'justify-self': 'center',
    },
  },
  { selector: '.grid-rows', declarations: { display: 'grid', 'grid-template-rows': '80px 1fr', 'align-items': 'stretch' } },
  { selector: '.grid-cell', declarations: { 'min-width': '0' } },
  {
    selector: '.transform-a',
    declarations: { transform: 'translate(50%, -25%) rotate(30deg) scale(1.5)', 'transform-origin': '25% 75%' },
  },
  { selector: '.transform-matrix', declarations: { transform: 'matrix(1, 0.2, -0.3, 1.4, 12, 24)' } },
  { selector: '.origin-only', declarations: { 'transform-origin': '10px 20%' } },
  {
    selector: '.grad-linear',
    declarations: {
      'background-image': 'linear-gradient(90deg, rgba(255, 0, 0, 0.5) 0%, color-mix(in srgb, red 40%, blue) 50%, #00ff00 100%)',
      'background-color': 'rgb(10, 20, 30)',
      'background-size': '120px auto',
      'background-position': '10% 20%',
      'background-repeat': 'no-repeat',
    },
  },
  {
    selector: '.grad-radial',
    declarations: {
      'background-image': 'radial-gradient(circle closest-side at 80% 24%, rgba(255, 176, 58, 0.1), transparent 40%)',
      'background-size': 'cover',
      'background-position': 'center',
      'background-repeat': 'repeat-x',
    },
  },
  {
    selector: '.grad-conic',
    declarations: {
      'background-image': 'conic-gradient(from 90deg at 30% 40%, red, blue 50%, red 100%)',
      'background-size': 'contain',
      'background-position': '25% 75%',
      'background-repeat': 'repeat-y',
    },
  },
  { selector: '.grad-radial-top-right', declarations: { 'background-image': 'radial-gradient(ellipse 100px 50px at top right, red, blue)' } },
  { selector: '.grad-radial-bottom-left', declarations: { 'background-image': 'radial-gradient(at bottom left, red, blue)' } },
  { selector: '.grad-radial-top-center', declarations: { 'background-image': 'radial-gradient(at top center, red, blue)' } },
  { selector: '.grad-radial-bottom-center', declarations: { 'background-image': 'radial-gradient(at bottom center, red, blue)' } },
  { selector: '.grad-radial-circle-top-right', declarations: { 'background-image': 'radial-gradient(circle 40px at top right, red, blue)' } },
  { selector: '.grad-radial-implicit-circle', declarations: { 'background-image': 'radial-gradient(100px, red, blue)' } },
  { selector: '.grad-radial-single-percent', declarations: { 'background-image': 'radial-gradient(50%, red, blue)' } },
  { selector: '.grad-radial-two-lengths', declarations: { 'background-image': 'radial-gradient(100px 50px, red, blue)' } },
  { selector: '.grad-radial-at-top', declarations: { 'background-image': 'radial-gradient(at top, red, blue)' } },
  { selector: '.grad-radial-left-bottom', declarations: { 'background-image': 'radial-gradient(at left bottom, red, blue)' } },
  { selector: '.grad-radial-right-top', declarations: { 'background-image': 'radial-gradient(at right top, red, blue)' } },
  { selector: '.grad-conic-top-right', declarations: { 'background-image': 'conic-gradient(at top right, red, blue)' } },
  { selector: '.grad-conic-bottom-left', declarations: { 'background-image': 'conic-gradient(at bottom left, red, blue)' } },
  {
    selector: '.bg-layers',
    declarations: {
      'background-image': 'linear-gradient(45deg, #112233, #445566), url("https://example.com/a.png")',
      'background-size': '100px 50px, cover',
      'background-position': 'left top, 25% 75%',
      'background-repeat': 'repeat-x, no-repeat',
      'background-origin': 'content-box, padding-box',
      'background-attachment': 'fixed, scroll',
      'background-clip': 'padding-box',
    },
  },
  {
    selector: '.bg-clip-text',
    declarations: {
      'background-image': 'linear-gradient(90deg, #ff0000, #00ff00)',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'transparent',
      color: '#ffffff',
    },
  },
  { selector: '.bg-none', declarations: { 'background-image': 'none' } },
  { selector: '.shadow-box', declarations: { 'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red' } },
  { selector: '.shadow-text', declarations: { color: 'rgb(10, 20, 30)', 'text-shadow': '0 1px currentColor, 1px 2px 3px blue' } },
  { selector: '.shadow-text-child', declarations: { 'min-height': '1px' } },
  { selector: '.clip-poly', declarations: { 'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)' } },
  { selector: '.clip-inset', declarations: { 'clip-path': 'inset(10px 5% 20px 0 round 8px 12px / 4px)' } },
  { selector: '.clip-circle', declarations: { 'clip-path': 'circle(40% at 25% 75%)' } },
  { selector: '.clip-ellipse', declarations: { 'clip-path': 'ellipse(50% 25% at 75% center)' } },
  { selector: '.clip-calc', declarations: { 'clip-path': 'circle(calc(10px + 15px) at center)' } },
  {
    selector: '.filter-a',
    declarations: {
      filter: 'blur(4px) brightness(120%) drop-shadow(2px 3px 1px rgba(0, 0, 0, 0.4)) hue-rotate(45deg)',
      'backdrop-filter': 'blur(8px) saturate(150%) drop-shadow(-1px 0 2px color-mix(in srgb, red 50%, transparent))',
    },
  },
  { selector: '.filter-url', declarations: { filter: 'url(#f) blur(2px)' } },
  { selector: '.backdrop-none', declarations: { 'backdrop-filter': 'none' } },
  { selector: '.anim-a', declarations: { animation: 'spin 2s linear 0.5s infinite alternate both' } },
  {
    selector: '.anim-b',
    declarations: {
      'animation-name': 'pulse',
      'animation-duration': '1.5s',
      'animation-delay': '-200ms',
      'animation-timing-function': 'cubic-bezier(0.4, 0, 0.2, 1)',
      'animation-iteration-count': '3',
      'animation-direction': 'reverse',
      'animation-fill-mode': 'forwards',
      'animation-play-state': 'paused',
    },
  },
  { selector: '.anim-steps', declarations: { animation: 'fade 1s steps(4, jump-end) 2 normal none running' } },
  {
    selector: '.trans-a',
    declarations: { transition: 'opacity 300ms ease-in 50ms, transform 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) 100ms' },
  },
  {
    selector: '.text-extras',
    declarations: {
      '-webkit-text-stroke': '2px rgb(255, 0, 0)',
      'font-variant-numeric': 'tabular-nums slashed-zero',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-family': '"Test Font", monospace',
      'letter-spacing': '0.5px',
      'font-weight': '700',
      color: '#123456',
      'text-transform': 'uppercase',
      visibility: 'hidden',
      'pointer-events': 'none',
      'border-top-style': 'dashed',
      'font-size': '15px',
    },
  },
  { selector: '.text-inherit', declarations: {} },
  { selector: '.ws-break', declarations: { 'white-space': 'break-spaces' } },
  {
    selector: '.table-a',
    declarations: {
      display: 'table',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '4px 8px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
      width: '100%',
    },
  },
  { selector: '.table-cell', declarations: { display: 'table-cell', 'min-height': '4px' } },
  {
    selector: '.table-b',
    declarations: { 'table-layout': 'auto', 'border-collapse': 'separate', 'border-spacing': '1em', 'caption-side': 'top', 'empty-cells': 'show' },
  },
  {
    selector: '.object-a',
    declarations: {
      'object-fit': 'cover',
      'object-position': '25% 75%',
      'background-image': 'url("https://example.com/pic.jpg")',
      'background-size': 'cover',
      'background-position': 'center',
      'background-repeat': 'no-repeat',
    },
  },
  { selector: '.object-b', declarations: { 'object-fit': 'contain', 'object-position': 'center bottom' } },
  { selector: '.inline-block-el', declarations: { display: 'inline-block', width: '33.5px' } },
];

function buildFixture() {
  const flexPx = el('div', { className: 'flex-px' });
  const flexPct = el('div', { className: 'flex-pct' });
  const flexAuto = el('div', { className: 'flex-auto' });
  const flexRow = el('div', { className: 'flex-row', children: [flexPx, flexPct, flexAuto] });

  const gridCellA = el('div', { className: 'grid-cell' });
  const gridCellB = el('div', { className: 'grid-cell' });
  const gridCols = el('div', { className: 'grid-cols', children: [gridCellA, gridCellB] });

  const shadowChild = el('div', { className: 'shadow-text-child' });
  const shadowText = el('div', { className: 'shadow-text', children: [shadowChild] });

  const textInherit = el('div', { className: 'text-inherit' });
  const textExtras = el('div', { className: 'text-extras', children: [textInherit] });

  const tableCell = el('div', { className: 'table-cell' });
  const tableA = el('div', { className: 'table-a', children: [tableCell] });

  const varsChild = el('div', { className: 'vars-child' });
  const vars = el('div', { className: 'vars', children: [varsChild] });

  const plainDiv = el('div', { className: 'plain', children: [textNode('plain text')] });

  const topLevel = [
    el('div', { className: 'margin-all' }),
    el('div', { className: 'overflow-same' }),
    el('div', { className: 'auto-margin' }),
    el('div', { className: 'pos-abs' }),
    el('div', { className: 'pos-sticky' }),
    el('div', { className: 'calc-insets' }),
    el('div', { className: 'math-a' }),
    el('div', { className: 'math-b' }),
    el('div', { className: 'media-box' }),
    vars,
    flexRow,
    gridCols,
    el('div', { className: 'grid-rows' }),
    el('div', { className: 'transform-a' }),
    el('div', { className: 'transform-matrix' }),
    el('div', { className: 'origin-only' }),
    el('div', { className: 'grad-linear' }),
    el('div', { className: 'grad-radial' }),
    el('div', { className: 'grad-conic' }),
    el('div', { className: 'grad-radial-top-right' }),
    el('div', { className: 'grad-radial-bottom-left' }),
    el('div', { className: 'grad-radial-top-center' }),
    el('div', { className: 'grad-radial-bottom-center' }),
    el('div', { className: 'grad-radial-circle-top-right' }),
    el('div', { className: 'grad-radial-implicit-circle' }),
    el('div', { className: 'grad-radial-single-percent' }),
    el('div', { className: 'grad-radial-two-lengths' }),
    el('div', { className: 'grad-radial-at-top' }),
    el('div', { className: 'grad-radial-left-bottom' }),
    el('div', { className: 'grad-radial-right-top' }),
    el('div', { className: 'grad-conic-top-right' }),
    el('div', { className: 'grad-conic-bottom-left' }),
    el('div', { className: 'bg-layers' }),
    el('div', { className: 'bg-clip-text' }),
    el('div', { className: 'bg-none' }),
    el('div', { className: 'shadow-box' }),
    shadowText,
    el('div', { className: 'clip-poly' }),
    el('div', { className: 'clip-inset' }),
    el('div', { className: 'clip-circle' }),
    el('div', { className: 'clip-ellipse' }),
    el('div', { className: 'clip-calc' }),
    el('div', { className: 'filter-a' }),
    el('div', { className: 'filter-url' }),
    el('div', { className: 'backdrop-none' }),
    el('div', { className: 'anim-a' }),
    el('div', { className: 'anim-b' }),
    el('div', { className: 'anim-steps' }),
    el('div', { className: 'trans-a' }),
    textExtras,
    el('div', { className: 'ws-break' }),
    tableA,
    el('div', { className: 'table-b' }),
    el('img', { className: 'object-a' }),
    el('img', { className: 'object-b' }),
    el('code', { className: 'ua-code' }),
    plainDiv,
    el('span', { className: 'plain-span' }),
    el('span', { className: 'inline-block-el' }),
  ];
  return doc(topLevel);
}

function collectElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tagName && node.tagName !== '#DOCUMENT' && node.tagName !== '#TEXT') out.push(node);
    const kids = node.childNodes || [];
    for (const child of kids) walk(child);
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// v1 golden snapshot (current resolver output, canonical JSON)
// ---------------------------------------------------------------------------

const UNIT_NAME_BY_CODE = Object.freeze({
  [UNIT.PX]: 'px',
  [UNIT.PCT]: '%',
  [UNIT.AUTO]: 'auto',
  [UNIT.EM]: 'em',
  [UNIT.REM]: 'rem',
  [UNIT.VW]: 'vw',
  [UNIT.VH]: 'vh',
  [UNIT.NONE]: 'none',
});

function reverseEnumName(table) {
  const out = {};
  for (const [key, value] of Object.entries(table)) {
    out[value] = key.toLowerCase().replace(/_/g, '-');
  }
  return out;
}

const LEGACY_NAMES = Object.freeze({
  display: reverseEnumName(DISPLAY),
  position: reverseEnumName(POSITION),
  boxSizing: reverseEnumName(BOX_SIZING),
  overflow: reverseEnumName(OVERFLOW),
  flexDirection: reverseEnumName(FLEX_DIRECTION),
  flexWrap: reverseEnumName(FLEX_WRAP),
  alignItems: reverseEnumName(ALIGN),
  justifyContent: reverseEnumName(JUSTIFY),
  textAlign: reverseEnumName(TEXT_ALIGN),
  whiteSpace: reverseEnumName(WHITE_SPACE),
  textTransform: reverseEnumName(TEXT_TRANSFORM),
  visibility: reverseEnumName(VISIBILITY),
  pointerEvents: reverseEnumName(POINTER_EVENTS),
  borderStyle: reverseEnumName(BORDER_STYLE),
});

function cloneJson(value) {
  if (value === null || value === undefined) return value === undefined ? null : null;
  return JSON.parse(JSON.stringify(value));
}

function decodeLegacyRecord(record, sideTables) {
  const u32 = (slot) => readStyleU32(record, slot);
  const f32 = (slot) => readStyleF32(record, slot);
  const i32 = (slot) => readStyleI32(record, slot);
  const len = (unitSlot) => ({
    unit: UNIT_NAME_BY_CODE[u32(unitSlot)],
    value: f32(unitSlot + 1),
  });
  const color = (base) => [f32(base), f32(base + 1), f32(base + 2), f32(base + 3)];
  const gradRef = u32(STYLE_U32.GRAD_REF);
  const imageRef = u32(STYLE_U32.BG_IMAGE_RES_ID);
  const shadowRef = u32(STYLE_U32.AUX_SHADOW_REF);
  const transformRef = u32(STYLE_U32.TRANSFORM_REF);
  const fontRef = u32(STYLE_U32.FONT_FAMILY_STR_ID);
  return {
    display: LEGACY_NAMES.display[u32(STYLE_U32.DISPLAY)],
    position: LEGACY_NAMES.position[u32(STYLE_U32.POSITION)],
    boxSizing: LEGACY_NAMES.boxSizing[u32(STYLE_U32.BOX_SIZING)],
    overflowX: LEGACY_NAMES.overflow[u32(STYLE_U32.OVERFLOW_X)],
    overflowY: LEGACY_NAMES.overflow[u32(STYLE_U32.OVERFLOW_Y)],
    flexDirection: LEGACY_NAMES.flexDirection[u32(STYLE_U32.FLEX_DIR)],
    flexWrap: LEGACY_NAMES.flexWrap[u32(STYLE_U32.FLEX_WRAP)],
    alignItems: LEGACY_NAMES.alignItems[u32(STYLE_U32.ALIGN_ITEMS)],
    justifyContent: LEGACY_NAMES.justifyContent[u32(STYLE_U32.JUSTIFY)],
    textAlign: LEGACY_NAMES.textAlign[u32(STYLE_U32.TEXT_ALIGN)],
    whiteSpace: LEGACY_NAMES.whiteSpace[u32(STYLE_U32.WHITE_SPACE)],
    textTransform: LEGACY_NAMES.textTransform[u32(STYLE_U32.TEXT_TRANSFORM)],
    visibility: LEGACY_NAMES.visibility[u32(STYLE_U32.VISIBILITY)],
    pointerEvents: LEGACY_NAMES.pointerEvents[u32(STYLE_U32.POINTER_EVENTS)],
    borderStyle: LEGACY_NAMES.borderStyle[u32(STYLE_U32.BORDER_STYLE)],
    left: len(STYLE_U32.LEFT_U),
    top: len(STYLE_U32.TOP_U),
    right: len(STYLE_U32.RIGHT_U),
    bottom: len(STYLE_U32.BOTTOM_U),
    width: len(STYLE_U32.WIDTH_U),
    height: len(STYLE_U32.HEIGHT_U),
    minWidth: len(STYLE_U32.MIN_W_U),
    maxWidth: len(STYLE_U32.MAX_W_U),
    minHeight: len(STYLE_U32.MIN_H_U),
    maxHeight: len(STYLE_U32.MAX_H_U),
    marginTop: f32(STYLE_U32.MT),
    marginRight: f32(STYLE_U32.MR),
    marginBottom: f32(STYLE_U32.MB),
    marginLeft: f32(STYLE_U32.ML),
    paddingTop: f32(STYLE_U32.PT),
    paddingRight: f32(STYLE_U32.PR),
    paddingBottom: f32(STYLE_U32.PB),
    paddingLeft: f32(STYLE_U32.PL),
    borderTopWidth: f32(STYLE_U32.BT),
    borderRightWidth: f32(STYLE_U32.BR),
    borderBottomWidth: f32(STYLE_U32.BB),
    borderLeftWidth: f32(STYLE_U32.BL),
    bgColor: color(STYLE_U32.BG_COLOR_R),
    color: color(STYLE_U32.COLOR_R),
    borderColor: color(STYLE_U32.BORDER_COLOR_R),
    radiusTL: f32(STYLE_U32.RADIUS_TL),
    radiusTR: f32(STYLE_U32.RADIUS_TR),
    radiusBR: f32(STYLE_U32.RADIUS_BR),
    radiusBL: f32(STYLE_U32.RADIUS_BL),
    opacity: f32(STYLE_U32.OPACITY),
    zIndex: i32(STYLE_U32.Z_INDEX),
    flexGrow: f32(STYLE_U32.FLEX_GROW),
    flexShrink: f32(STYLE_U32.FLEX_SHRINK),
    gapX: f32(STYLE_U32.GAP_X),
    gapY: f32(STYLE_U32.GAP_Y),
    fontSize: f32(STYLE_U32.FONT_SIZE),
    lineHeight: f32(STYLE_U32.LINE_HEIGHT),
    letterSpacing: f32(STYLE_U32.LETTER_SPACING),
    fontWeight: f32(STYLE_U32.FONT_WEIGHT),
    backdropBlur: f32(STYLE_U32.BACKDROP_BLUR),
    gradient: gradRef !== AUX_NONE ? cloneJson(sideTables.gradients[gradRef] ?? null) : null,
    image: imageRef !== AUX_NONE ? (sideTables.images[imageRef] ?? null) : null,
    shadow: shadowRef !== AUX_NONE ? cloneJson(sideTables.shadows[shadowRef] ?? null) : null,
    transform: transformRef !== AUX_NONE ? cloneJson(sideTables.transforms[transformRef] ?? null) : null,
    fontFamily: fontRef !== AUX_NONE ? (sideTables.fontFamilies[fontRef] ?? null) : null,
    flags: u32(STYLE_U32.FLAGS),
  };
}

function normalizeRecordList(value) {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) ? cloneJson(value) : [cloneJson(value)];
}

function buildV1Snapshot(resolver, res, node) {
  const record = res.styles.get(node);
  assert.ok(record, 'every fixture element must be resolved');
  const boxExtras = resolver.getBoxExtras(node);
  const animationStyle = resolver.getAnimationStyle(node);
  return {
    record: decodeLegacyRecord(record, res.sideTables),
    boxExtras: boxExtras === null ? null : cloneJson(boxExtras),
    flexBasis: cloneJson(resolver.getFlexBasis(node)),
    calcLengths: cloneJson(resolver.getCalcLengths(node)),
    marginAuto: cloneJson(resolver.getMarginAuto(node)),
    gridStyle: cloneJson(resolver.getGridStyle(node)),
    tableStyle: cloneJson(resolver.getTableStyle(node)),
    backgroundLayers: cloneJson(resolver.getBackgroundLayers(node)),
    animationStyle: animationStyle === null
      ? null
      : { animations: normalizeRecordList(animationStyle.animations), transitions: normalizeRecordList(animationStyle.transitions) },
    styleShadows: cloneJson(resolver.getStyleShadows(node)),
    pseudoContentBefore: cloneJson(resolver.getPseudoContent(node, '::before')),
  };
}

function snapshotLeaves(snap) {
  const leaves = [];
  const add = (path, value) => leaves.push({ path, value });
  for (const key of Object.keys(snap.record)) add(`record.${key}`, snap.record[key]);
  for (const section of ['boxExtras', 'gridStyle', 'tableStyle', 'styleShadows', 'animationStyle']) {
    const value = snap[section];
    if (value === null) {
      add(section, null);
    } else {
      for (const key of Object.keys(value)) add(`${section}.${key}`, value[key]);
    }
  }
  if (snap.marginAuto === null) add('marginAuto', null);
  else for (const key of Object.keys(snap.marginAuto)) add(`marginAuto.${key}`, snap.marginAuto[key]);
  if (snap.calcLengths === null) add('calcLengths', null);
  else for (const key of Object.keys(snap.calcLengths)) add(`calcLengths.${key}`, snap.calcLengths[key]);
  add('flexBasis', snap.flexBasis);
  add('backgroundLayers', snap.backgroundLayers);
  add('pseudoContentBefore', snap.pseudoContentBefore);
  return leaves;
}

// ---------------------------------------------------------------------------
// Independent expected-row conversion helpers (test oracle, not the emitter)
// ---------------------------------------------------------------------------

function deepNear(actual, expected, label) {
  if (typeof expected === 'number' || typeof actual === 'number') {
    assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
    assert.equal(typeof expected, 'number', `${label}: expected oracle number`);
    if (Math.abs(expected) <= 1) {
      assert.ok(Math.abs(actual - expected) <= 1e-6, `${label}: ${actual} != ${expected} (tol 1e-6)`);
    } else {
      assert.ok(Math.abs(actual - expected) <= 1e-4 * Math.abs(expected), `${label}: ${actual} != ${expected} (tol 1e-4 rel)`);
    }
    return;
  }
  if (expected === null || actual === null || typeof expected !== 'object' || typeof actual !== 'object') {
    assert.equal(actual, expected, label);
    return;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    assert.ok(Array.isArray(actual) && Array.isArray(expected), `${label}: array expected`);
    assert.equal(actual.length, expected.length, `${label}.length`);
    for (let i = 0; i < expected.length; i += 1) deepNear(actual[i], expected[i], `${label}[${i}]`);
    return;
  }
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  assert.deepEqual(actualKeys, expectedKeys, `${label}: object keys`);
  for (const key of expectedKeys) deepNear(actual[key], expected[key], `${label}.${key}`);
}

const SIDE_UNIT_BY_NAME = Object.freeze({
  px: SIDE_V2_UNIT.px,
  '%': SIDE_V2_UNIT.percent,
  em: SIDE_V2_UNIT.em,
  rem: SIDE_V2_UNIT.rem,
  vw: SIDE_V2_UNIT.vw,
  vh: SIDE_V2_UNIT.vh,
});

const V2_UNIT_BY_LEGACY = Object.freeze({
  px: STYLE_V2_UNIT.px,
  '%': STYLE_V2_UNIT.percent,
  auto: STYLE_V2_UNIT.autoKeyword,
  em: STYLE_V2_UNIT.em,
  rem: STYLE_V2_UNIT.rem,
  vw: STYLE_V2_UNIT.vw,
  vh: STYLE_V2_UNIT.vh,
});

function expectedLengthFromToken(token) {
  const parsed = parseLength(token);
  assert.ok(parsed, `oracle: token "${token}" is a length`);
  assert.notEqual(parsed.unit, 'calc', `oracle: unexpected calc token "${token}"`);
  assert.equal(parsed.unit === 'auto' || parsed.unit === 'none', false, `oracle: token "${token}" must be a concrete length`);
  return { value: parsed.value, unit: SIDE_UNIT_BY_NAME[parsed.unit] };
}

function expectedColor(color) {
  if (Array.isArray(color)) return color.slice();
  return [color.r, color.g, color.b, color.a];
}

function expectedShadowLayers(layers) {
  return layers.map((layer) => ({
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    blur: layer.blur,
    spread: layer.spread,
    color: expectedColor(layer.color),
    inset: layer.inset === true,
  }));
}

function expectedPositionAxisToken(token) {
  const low = String(token).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(SIDE_V2_POSITION_KEYWORD, low)) {
    return { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD[low], unit: 0, value: 0 };
  }
  const len = expectedLengthFromToken(token);
  return { kind: 2, keyword: 0, unit: len.unit, value: len.value };
}

// M255 word 119 images policy: the emitter only sets word 119 and interns an
// images row when an actual single image url exists, object-fit is non-default
// (not `fill`) or object-position is non-default (not `50% 50%` / center).
function isDefaultObjectPositionText(text) {
  if (typeof text !== 'string') return true;
  const tokens = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every((token) => {
    if (token === 'center') return true;
    const len = parseLength(token);
    return len !== null && len.unit === '%' && len.value === 50;
  });
}

function goldenExpectsImagesRow(ctx) {
  const snap = ctx.snap;
  if (snap.record.image !== null && snap.record.image !== undefined) return true;
  const box = snap.boxExtras;
  if (!box) return false;
  if (box.objectFit !== 'fill') return true;
  return !isDefaultObjectPositionText(box.objectPosition);
}

const EXPECTED_DESCRIPTOR_SHAPES = {
  circle: SIDE_V2_GRADIENT_SHAPE.circle,
  ellipse: SIDE_V2_GRADIENT_SHAPE.ellipse,
};
const EXPECTED_DESCRIPTOR_SIZES = {
  'closest-side': SIDE_V2_GRADIENT_SIZE.closestSide,
  'farthest-side': SIDE_V2_GRADIENT_SIZE.farthestSide,
  'closest-corner': SIDE_V2_GRADIENT_SIZE.closestCorner,
  'farthest-corner': SIDE_V2_GRADIENT_SIZE.farthestCorner,
};

function expectedGradientCenterTokens(tokens) {
  const percent = (value) => ({ value, unit: SIDE_V2_UNIT.percent });
  if (tokens.length === 0) return { x: percent(50), y: percent(50) };
  assert.ok(tokens.length === 1 || tokens.length === 2, `oracle: gradient center tokens "${tokens.join(' ')}"`);
  const classify = (token) => {
    const low = token.toLowerCase();
    if (low === 'left' || low === 'right') return { kind: 'keyword', value: low, axis: 'h' };
    if (low === 'top' || low === 'bottom') return { kind: 'keyword', value: low, axis: 'v' };
    if (low === 'center') return { kind: 'keyword', value: low, axis: 'center' };
    return { kind: 'length', axis: 'both', length: expectedLengthFromToken(token) };
  };
  const toLength = (item) => {
    if (item.kind === 'length') return item.length;
    if (item.value === 'left' || item.value === 'top') return percent(0);
    if (item.value === 'right' || item.value === 'bottom') return percent(100);
    return percent(50);
  };
  const items = tokens.map(classify);
  if (items.length === 1) {
    if (items[0].axis === 'v') return { x: percent(50), y: toLength(items[0]) };
    return { x: toLength(items[0]), y: percent(50) };
  }
  let [a, b] = items;
  // CSS Values 4 <position> two-value form: a leading vertical keyword (or a
  // leading center followed by a horizontal keyword) swaps so the first item
  // is the horizontal axis and the second the vertical axis.
  if (a.axis === 'v' && (b.axis === 'h' || (b.kind === 'keyword' && b.value === 'center'))) [a, b] = [b, a];
  else if (a.kind === 'keyword' && a.value === 'center' && b.axis === 'h') [a, b] = [b, a];
  assert.notEqual(a.axis, 'v', `oracle: invalid gradient center "${tokens.join(' ')}"`);
  assert.notEqual(b.axis, 'h', `oracle: invalid gradient center "${tokens.join(' ')}"`);
  return { x: toLength(a), y: toLength(b) };
}

function expectedGradientRow(gradient) {
  const type = gradient.type;
  const repeating = gradient.repeating === true;
  let kindCode;
  if (type === 'linear') kindCode = repeating ? SIDE_V2_GRADIENT_KIND.repeatingLinear : SIDE_V2_GRADIENT_KIND.linear;
  else if (type === 'radial') kindCode = repeating ? SIDE_V2_GRADIENT_KIND.repeatingRadial : SIDE_V2_GRADIENT_KIND.radial;
  else kindCode = repeating ? SIDE_V2_GRADIENT_KIND.repeatingConic : SIDE_V2_GRADIENT_KIND.conic;
  const angle = typeof gradient.angle === 'number'
    ? { value: gradient.angle, unit: SIDE_V2_ANGLE_UNIT.deg }
    : { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset };
  let center = { x: { value: 0, unit: 0 }, y: { value: 0, unit: 0 } };
  let shape = 0;
  let sizeKind = 0;
  let sizeX = { value: 0, unit: 0 };
  let sizeY = { value: 0, unit: 0 };
  if (type === 'radial' || type === 'conic') {
    const descriptor = gradient.descriptor === null || gradient.descriptor === undefined ? '' : String(gradient.descriptor).toLowerCase().trim();
    const tokens = descriptor ? descriptor.split(/\s+/) : [];
    const atIndex = tokens.indexOf('at');
    const before = atIndex === -1 ? tokens : tokens.slice(0, atIndex);
    const after = atIndex === -1 ? [] : tokens.slice(atIndex + 1);
    center = expectedGradientCenterTokens(after);
    if (type === 'radial') {
      let shapeKeyword = null;
      sizeKind = SIDE_V2_GRADIENT_SIZE.farthestCorner;
      const explicit = [];
      const explicitPercent = [];
      for (const token of before) {
        const low = token.toLowerCase();
        if (low === 'circle') { shapeKeyword = SIDE_V2_GRADIENT_SHAPE.circle; continue; }
        if (low === 'ellipse') { shapeKeyword = SIDE_V2_GRADIENT_SHAPE.ellipse; continue; }
        if (Object.prototype.hasOwnProperty.call(EXPECTED_DESCRIPTOR_SIZES, low)) {
          sizeKind = EXPECTED_DESCRIPTOR_SIZES[low];
          continue;
        }
        const parsed = parseLength(token);
        assert.ok(parsed, `oracle: radial size token "${token}"`);
        explicit.push(expectedLengthFromToken(token));
        explicitPercent.push(parsed.unit === '%');
      }
      if (shapeKeyword === null) {
        // CSS Images 3 §3.2.1: omitted ending-shape with a single <length>
        // size means circle; a single percentage or two sizes mean ellipse.
        shapeKeyword = explicit.length === 1 && explicitPercent[0] === false
          ? SIDE_V2_GRADIENT_SHAPE.circle
          : SIDE_V2_GRADIENT_SHAPE.ellipse;
      }
      shape = shapeKeyword;
      if (explicit.length > 0) {
        sizeKind = SIDE_V2_GRADIENT_SIZE.explicit;
        sizeX = explicit[0];
        sizeY = explicit.length === 2 ? explicit[1] : { value: 0, unit: 0 };
      }
    }
  }
  const stops = gradient.stops.map((stop) => {
    let offset = { value: 0, unit: 0 };
    if (typeof stop.position === 'number') {
      offset = { value: stop.position * 100, unit: SIDE_V2_UNIT.percent };
    } else if (stop.length && typeof stop.length === 'object') {
      offset = expectedLengthFromToken(`${stop.length.value}${stop.length.unit}`);
    }
    return { offset, color: expectedColor(stop.color) };
  });
  return {
    kind: kindCode,
    angle,
    center,
    end: { x: { value: 0, unit: 0 }, y: { value: 0, unit: 0 } },
    shape,
    sizeKind,
    sizeX,
    sizeY,
    stops,
  };
}

const EXPECTED_FILTER_KIND = {
  blur: SIDE_V2_FILTER_KIND.blur,
  brightness: SIDE_V2_FILTER_KIND.brightness,
  contrast: SIDE_V2_FILTER_KIND.contrast,
  grayscale: SIDE_V2_FILTER_KIND.grayscale,
  invert: SIDE_V2_FILTER_KIND.invert,
  opacity: SIDE_V2_FILTER_KIND.opacity,
  saturate: SIDE_V2_FILTER_KIND.saturate,
  sepia: SIDE_V2_FILTER_KIND.sepia,
  'hue-rotate': SIDE_V2_FILTER_KIND.hueRotate,
  url: SIDE_V2_FILTER_KIND.url,
  'drop-shadow': SIDE_V2_FILTER_KIND.dropShadow,
};

function expectedFilterRow(chain, interner, label) {
  return {
    steps: chain.map((step, index) => {
      const row = { kind: EXPECTED_FILTER_KIND[step.type], value: 0, resourceId: 0, shadowRef: 0, offsetX: 0, offsetY: 0, blur: 0, color: [0, 0, 0, 0] };
      if (step.type === 'url') {
        assert.ok(interner.resources.has(step.url), `${label}[${index}] url must be interned`);
        row.resourceId = interner.resources.get(step.url);
      } else if (step.type === 'drop-shadow') {
        row.offsetX = step.offsetX;
        row.offsetY = step.offsetY;
        row.blur = step.blur;
        row.color = expectedColor(step.color);
      } else {
        row.value = step.value;
      }
      return row;
    }),
  };
}

function expectedClipShapeRow(shape) {
  const row = {
    kind: 0,
    fillRule: 0,
    points: [],
    insetTop: { value: 0, unit: 0 },
    insetRight: { value: 0, unit: 0 },
    insetBottom: { value: 0, unit: 0 },
    insetLeft: { value: 0, unit: 0 },
    roundHorizontal: [],
    roundVertical: [],
    radius: { kind: 0, keyword: 0, unit: 0, value: 0 },
    radiusX: { kind: 0, keyword: 0, unit: 0, value: 0 },
    radiusY: { kind: 0, keyword: 0, unit: 0, value: 0 },
    positionX: { kind: 0, keyword: 0, unit: 0, value: 0 },
    positionY: { kind: 0, keyword: 0, unit: 0, value: 0 },
    refBoxX: 0,
    refBoxY: 0,
    refBoxW: VP.width,
    refBoxH: VP.height,
  };
  const clipLen = (token) => {
    if (token.unit === 'calc') {
      const expr = String(token.expression);
      assert.ok(!/%/.test(expr), 'oracle: clip calc without percent');
      const m = /^calc\(\s*([0-9.]+)px\s*\+\s*([0-9.]+)px\s*\)$/.exec(expr);
      assert.ok(m, `oracle: simple clip calc, got ${expr}`);
      return { value: Number(m[1]) + Number(m[2]), unit: SIDE_V2_UNIT.px };
    }
    return { value: token.value, unit: SIDE_UNIT_BY_NAME[token.unit] };
  };
  const radiusItem = (item) => {
    if (item.type === 'keyword') {
      const map = {
        'closest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide,
        'farthest-side': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide,
        'closest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner,
        'farthest-corner': SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner,
      };
      return { kind: 2, keyword: map[item.value], unit: 0, value: 0 };
    }
    const len = clipLen(item);
    return { kind: 1, keyword: 0, unit: len.unit, value: len.value };
  };
  const axisItem = (item) => {
    if (item.type === 'keyword') {
      return { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD[item.value], unit: 0, value: 0 };
    }
    const len = clipLen(item);
    return { kind: 2, keyword: 0, unit: len.unit, value: len.value };
  };
  if (shape.type === 'polygon') {
    row.kind = SIDE_V2_CLIP_KIND.polygon;
    row.fillRule = shape.fillRule === 'evenodd' ? SIDE_V2_FILL_RULE.evenodd : SIDE_V2_FILL_RULE.nonzero;
    row.points = shape.points.map((point) => ({ x: clipLen(point.x), y: clipLen(point.y) }));
    return row;
  }
  if (shape.type === 'inset') {
    row.kind = SIDE_V2_CLIP_KIND.inset;
    row.insetTop = clipLen(shape.top);
    row.insetRight = clipLen(shape.right);
    row.insetBottom = clipLen(shape.bottom);
    row.insetLeft = clipLen(shape.left);
    if (shape.round) {
      row.roundHorizontal = shape.round.horizontal.map(clipLen);
      row.roundVertical = shape.round.vertical ? shape.round.vertical.map(clipLen) : [];
    }
    return row;
  }
  if (shape.type === 'circle') {
    row.kind = SIDE_V2_CLIP_KIND.circle;
    row.radius = radiusItem(shape.radius);
    row.positionX = axisItem(shape.position.x);
    row.positionY = axisItem(shape.position.y);
    return row;
  }
  row.kind = SIDE_V2_CLIP_KIND.ellipse;
  row.radiusX = radiusItem(shape.radiusX);
  row.radiusY = radiusItem(shape.radiusY);
  row.positionX = axisItem(shape.position.x);
  row.positionY = axisItem(shape.position.y);
  return row;
}

function expectedTrackNode(track, interner) {
  const node = { kind: 0, unit: 0, value: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [] };
  if (track.type === 'auto') { node.kind = SIDE_V2_GRID_TRACK_KIND.auto; return node; }
  if (track.type === 'min-content') { node.kind = SIDE_V2_GRID_TRACK_KIND.minContent; return node; }
  if (track.type === 'max-content') { node.kind = SIDE_V2_GRID_TRACK_KIND.maxContent; return node; }
  if (track.type === 'length') {
    node.kind = SIDE_V2_GRID_TRACK_KIND.length;
    const len = expectedLengthFromToken(`${track.value}${track.unit}`);
    node.unit = len.unit;
    node.value = len.value;
    return node;
  }
  if (track.type === 'fr') { node.kind = SIDE_V2_GRID_TRACK_KIND.fr; node.value = track.value; return node; }
  if (track.type === 'minmax') {
    node.kind = SIDE_V2_GRID_TRACK_KIND.minmax;
    node.min = expectedTrackNode(track.min, interner);
    node.max = expectedTrackNode(track.max, interner);
    return node;
  }
  if (track.type === 'fit-content') {
    node.kind = SIDE_V2_GRID_TRACK_KIND.fitContent;
    node.fitValue = expectedTrackNode(track.value, interner);
    return node;
  }
  if (track.type === 'repeat') {
    node.kind = SIDE_V2_GRID_TRACK_KIND.repeat;
    if (typeof track.count === 'number') {
      node.countKind = SIDE_V2_GRID_REPEAT_KIND.integer;
      node.count = track.count;
    } else {
      node.countKind = track.count === 'auto-fill' ? SIDE_V2_GRID_REPEAT_KIND.autoFill : SIDE_V2_GRID_REPEAT_KIND.autoFit;
    }
    node.tracks = track.tracks.map((child) => expectedTrackNode(child, interner));
    return node;
  }
  assert.equal(track.type, 'line-names', 'oracle: grid track type');
  node.kind = SIDE_V2_GRID_TRACK_KIND.lineNames;
  node.nameIds = track.names.map((name) => {
    assert.ok(interner.gridLineNames.has(name), 'oracle: grid line name interned');
    return interner.gridLineNames.get(name);
  });
  return node;
}

const EXPECTED_EASING_KEYWORD = {
  linear: SIDE_V2_EASING_KEYWORD.linear,
  ease: SIDE_V2_EASING_KEYWORD.ease,
  'ease-in': SIDE_V2_EASING_KEYWORD.easeIn,
  'ease-out': SIDE_V2_EASING_KEYWORD.easeOut,
  'ease-in-out': SIDE_V2_EASING_KEYWORD.easeInOut,
  'step-start': SIDE_V2_EASING_KEYWORD.stepStart,
  'step-end': SIDE_V2_EASING_KEYWORD.stepEnd,
};

const EXPECTED_STEPS_POSITION = {
  'jump-start': SIDE_V2_STEPS_POSITION.jumpStart,
  'jump-end': SIDE_V2_STEPS_POSITION.jumpEnd,
  'jump-none': SIDE_V2_STEPS_POSITION.jumpNone,
  'jump-both': SIDE_V2_STEPS_POSITION.jumpBoth,
  start: SIDE_V2_STEPS_POSITION.start,
  end: SIDE_V2_STEPS_POSITION.end,
};

function expectedEasing(timingFunction) {
  const token = timingFunction.trim();
  const low = token.toLowerCase();
  const base = {
    easingKind: 0,
    easingKeyword: 0,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    easingStops: [],
  };
  if (Object.prototype.hasOwnProperty.call(EXPECTED_EASING_KEYWORD, low)) {
    return { ...base, easingKind: SIDE_V2_EASING_KIND.keyword, easingKeyword: EXPECTED_EASING_KEYWORD[low] };
  }
  if (low.startsWith('cubic-bezier(')) {
    const nums = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => Number(p.trim()));
    return { ...base, easingKind: SIDE_V2_EASING_KIND.cubicBezier, bezierX1: nums[0], bezierY1: nums[1], bezierX2: nums[2], bezierY2: nums[3] };
  }
  assert.ok(low.startsWith('steps('), `oracle: easing "${token}"`);
  const parts = token.slice(token.indexOf('(') + 1, -1).split(',').map((p) => p.trim());
  return {
    ...base,
    easingKind: SIDE_V2_EASING_KIND.steps,
    stepsCount: Number(parts[0]),
    stepsPosition: EXPECTED_STEPS_POSITION[(parts[1] || 'end').toLowerCase()],
  };
}

const EXPECTED_DIRECTIONS = { normal: 1, reverse: 2, alternate: 3, 'alternate-reverse': 4 };
const EXPECTED_FILL_MODES = { none: 1, forwards: 2, backwards: 3, both: 4 };
const EXPECTED_PLAY_STATES = { running: 1, paused: 2 };

function expectedAnimationEntry(rec, interner) {
  assert.ok(rec.name !== null && rec.name !== undefined, 'oracle: named animation');
  const inverse = rec.iterationCount === 'infinite';
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: interner.keyframes.get(rec.name),
    propertyId: 0,
    duration: rec.duration,
    delay: rec.delay,
    ...expectedEasing(rec.timingFunction),
    iterationKind: inverse ? SIDE_V2_ITERATION_KIND.infinite : SIDE_V2_ITERATION_KIND.finite,
    iterationCount: inverse ? 0 : rec.iterationCount,
    direction: EXPECTED_DIRECTIONS[rec.direction],
    fillMode: EXPECTED_FILL_MODES[rec.fillMode],
    playState: EXPECTED_PLAY_STATES[rec.playState],
  };
}

function expectedTransitionEntry(rec, interner) {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
    keyframesRef: 0,
    propertyId: interner.properties.get(rec.property),
    duration: rec.duration,
    delay: rec.delay,
    ...expectedEasing(rec.timingFunction),
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: 0,
    iterationCount: 0,
    direction: 0,
    fillMode: 0,
    playState: 0,
    easingStops: [],
  };
}

const EXPECTED_FVN_BITS = {
  normal: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal,
  'lining-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums,
  'oldstyle-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums,
  'proportional-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums,
  'tabular-nums': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums,
  'diagonal-fractions': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions,
  'stacked-fractions': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions,
  ordinal: SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal,
  'slashed-zero': SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero,
};

function expectedFvnMask(keywords) {
  let mask = 0;
  for (const keyword of keywords) mask |= EXPECTED_FVN_BITS[keyword];
  return mask >>> 0;
}

// ---------------------------------------------------------------------------
// Coverage manifest: every v1 snapshot field path -> v2 word slot / side path
// ---------------------------------------------------------------------------

const OBJECT_FIT_CODES = {
  fill: SIDE_V2_OBJECT_FIT.fill,
  contain: SIDE_V2_OBJECT_FIT.contain,
  cover: SIDE_V2_OBJECT_FIT.cover,
  none: SIDE_V2_OBJECT_FIT.none,
  'scale-down': SIDE_V2_OBJECT_FIT.scaleDown,
};
const FONT_STYLE_CODES = { normal: SIDE_V2_FONT_STYLE.normal, italic: SIDE_V2_FONT_STYLE.italic, oblique: SIDE_V2_FONT_STYLE.oblique };
const WORD_BREAK_CODES = { normal: SIDE_V2_WORD_BREAK.normal, 'break-all': SIDE_V2_WORD_BREAK.breakAll, 'keep-all': SIDE_V2_WORD_BREAK.keepAll, 'break-word': SIDE_V2_WORD_BREAK.breakWord };
const OVERFLOW_WRAP_CODES = { normal: SIDE_V2_OVERFLOW_WRAP.normal, 'break-word': SIDE_V2_OVERFLOW_WRAP.breakWord, anywhere: SIDE_V2_OVERFLOW_WRAP.anywhere };
const BG_CLIP_CODES = { 'border-box': SIDE_V2_BG_CLIP.borderBox, 'padding-box': SIDE_V2_BG_CLIP.paddingBox, 'content-box': SIDE_V2_BG_CLIP.contentBox, text: SIDE_V2_BG_CLIP.text };

function enumCode(tableName, keyword, label) {
  const table = STYLE_V2_ENUM[tableName];
  assert.ok(table, `manifest: unknown enum table ${tableName}`);
  const code = table[keyword];
  assert.ok(code !== undefined, `${label}: keyword "${keyword}" has no ${tableName} enum code`);
  return code;
}

function legacyLengthToExpected(goldenLen, allowAuto, label) {
  assert.ok(goldenLen && typeof goldenLen === 'object', `${label}: golden length object`);
  if (goldenLen.unit === 'none') return { unit: STYLE_V2_UNIT.autoNone, value: 0 };
  if (goldenLen.unit === 'auto') {
    assert.ok(allowAuto, `${label}: auto not allowed`);
    return { unit: STYLE_V2_UNIT.autoKeyword, value: 0 };
  }
  assert.ok(Object.prototype.hasOwnProperty.call(V2_UNIT_BY_LEGACY, goldenLen.unit), `${label}: unit ${goldenLen.unit}`);
  return { unit: V2_UNIT_BY_LEGACY[goldenLen.unit], value: goldenLen.value };
}

function verifyShadowRowForGolden(golden, decoded, targetCode, label) {
  assert.ok(decoded.side.shadow, `${label}: decoded shadows row must exist`);
  assert.equal(decoded.side.shadow.target, targetCode, `${label}: target`);
  deepNear(decoded.side.shadow.layers, expectedShadowLayers(golden), `${label}.layers`);
}

function verifyLayersAgainstShadowGolden(goldenShadow, decoded, label) {
  const boxShadow = Array.isArray(goldenShadow.boxShadow) ? goldenShadow.boxShadow : [];
  const textShadow = Array.isArray(goldenShadow.textShadow) ? goldenShadow.textShadow : [];
  if (boxShadow.length > 0) verifyShadowRowForGolden(boxShadow, decoded, SIDE_V2_SHADOW_TARGET.box, `${label}.boxShadow`);
  if (textShadow.length > 0) verifyShadowRowForGolden(textShadow, decoded, SIDE_V2_SHADOW_TARGET.text, `${label}.textShadow`);
}

const COVERAGE_MANIFEST = (() => {
  const m = {};
  const word = (target, verify) => ({ target, verify });
  const unrepresented = (target, verify) => ({ target, representation: 'rev0-unrepresented', verify });

  // ---- record: layout enums ----
  const recordEnum = (field, tableName, allowAutoCapable) => {
    m[`record.${field}`] = word(`words.${field} (STYLE_V2_WORD.${field.toUpperCase()})`, (g, ctx) => {
      let keyword = g;
      if (field === 'whiteSpace') {
        if (ctx.snap.boxExtras && typeof ctx.snap.boxExtras.whiteSpace === 'string') keyword = ctx.snap.boxExtras.whiteSpace;
      }
      assert.equal(ctx.decoded.enums[field], enumCode(tableName, keyword, `record.${field}`), `record.${field}`);
    });
  };
  recordEnum('display', 'display');
  recordEnum('position', 'position');
  recordEnum('boxSizing', 'boxSizing');
  recordEnum('overflowX', 'overflow');
  recordEnum('overflowY', 'overflow');
  recordEnum('flexDirection', 'flexDirection');
  recordEnum('flexWrap', 'flexWrap');
  recordEnum('alignItems', 'alignment');
  recordEnum('justifyContent', 'alignment');
  recordEnum('textAlign', 'textAlign');
  recordEnum('whiteSpace', 'whiteSpace');

  // ---- record: paint/font enum words (legacy enum codes verbatim) ----
  for (const [field, paintKey] of [
    ['borderStyle', 'borderStyleCode'],
    ['textTransform', 'textTransformCode'],
    ['visibility', 'visibilityCode'],
    ['pointerEvents', 'pointerEventsCode'],
  ]) {
    const paintWord = STYLE_V2_PAINT_WORD[field === 'borderStyle' ? 'BORDER_STYLE' : field === 'textTransform' ? 'TEXT_TRANSFORM' : field === 'visibility' ? 'VISIBILITY' : 'POINTER_EVENTS'];
    m[`record.${field}`] = word(`words[${paintWord}] (frozen legacy enum code)`, (g, ctx) => {
      assert.equal(typeof g, 'string');
      const legacyTable = field === 'borderStyle' ? BORDER_STYLE : field === 'textTransform' ? TEXT_TRANSFORM : field === 'visibility' ? VISIBILITY : POINTER_EVENTS;
      const entry = Object.entries(legacyTable).find(([, code]) => LEGACY_NAMES[field][code] === g);
      assert.ok(entry, `record.${field}: legacy keyword ${String(g)}`);
      assert.equal(ctx.decoded.paint[paintKey], entry[1], `record.${field}: word carries the legacy enum code`);
    });
  }

  // ---- record: legacy length slots -> v2 length words ----
  const recordLengths = [
    ['left', true], ['top', true], ['right', true], ['bottom', true],
    ['width', true], ['height', true], ['minWidth', true], ['maxWidth', false],
    ['minHeight', true], ['maxHeight', false],
  ];
  for (const [field, allowAuto] of recordLengths) {
    m[`record.${field}`] = word(`words.${field.toUpperCase()}_UNIT/VALUE (STYLE_V2_WORD)`, (g, ctx) => {
      const expected = legacyLengthToExpected(g, allowAuto, `record.${field}`);
      deepNear(ctx.decoded.lengths[field], expected, `record.${field}`);
    });
  }

  // ---- record: float px / scalar / int fields ----
  for (const [field, slotName] of [
    ['marginTop', 'MARGIN_TOP'], ['marginRight', 'MARGIN_RIGHT'], ['marginBottom', 'MARGIN_BOTTOM'], ['marginLeft', 'MARGIN_LEFT'],
    ['paddingTop', 'PADDING_TOP'], ['paddingRight', 'PADDING_RIGHT'], ['paddingBottom', 'PADDING_BOTTOM'], ['paddingLeft', 'PADDING_LEFT'],
    ['borderTopWidth', 'BORDER_TOP_WIDTH'], ['borderRightWidth', 'BORDER_RIGHT_WIDTH'], ['borderBottomWidth', 'BORDER_BOTTOM_WIDTH'], ['borderLeftWidth', 'BORDER_LEFT_WIDTH'],
  ]) {
    m[`record.${field}`] = word(`words.${slotName}_UNIT/VALUE (px; auto from getMarginAuto for margins)`, (g, ctx) => {
      const side = field.replace('margin', '');
      if (field.startsWith('margin') && ctx.snap.marginAuto) {
        const auto = ctx.snap.marginAuto[side.toLowerCase()];
        if (auto) {
          deepNear(ctx.decoded.lengths[field], { unit: STYLE_V2_UNIT.autoKeyword, value: 0 }, `record.${field}`);
          return;
        }
      }
      deepNear(ctx.decoded.lengths[field], { unit: STYLE_V2_UNIT.px, value: g }, `record.${field}`);
    });
  }
  m['record.opacity'] = word('words.OPACITY_KIND/VALUE', (g, ctx) => {
    assert.equal(ctx.decoded.scalars.opacity.kind, STYLE_V2_KIND.scalar.value);
    deepNear(ctx.decoded.scalars.opacity.value, g, 'record.opacity');
  });
  m['record.flexGrow'] = word('words.FLEX_GROW_KIND/VALUE', (g, ctx) => {
    assert.equal(ctx.decoded.scalars.flexGrow.kind, STYLE_V2_KIND.scalar.value);
    deepNear(ctx.decoded.scalars.flexGrow.value, g, 'record.flexGrow');
  });
  m['record.flexShrink'] = word('words.FLEX_SHRINK_KIND/VALUE', (g, ctx) => {
    assert.equal(ctx.decoded.scalars.flexShrink.kind, STYLE_V2_KIND.scalar.value);
    deepNear(ctx.decoded.scalars.flexShrink.value, g, 'record.flexShrink');
  });
  m['record.gapX'] = word('words.COLUMN_GAP_VALUE (px)', (g, ctx) => {
    deepNear(ctx.decoded.lengths.columnGap, { unit: STYLE_V2_UNIT.px, value: g }, 'record.gapX');
  });
  m['record.gapY'] = word('words.ROW_GAP_VALUE (px)', (g, ctx) => {
    deepNear(ctx.decoded.lengths.rowGap, { unit: STYLE_V2_UNIT.px, value: g }, 'record.gapY');
  });
  m['record.fontSize'] = word('words.FONT_SIZE_KIND/VALUE', (g, ctx) => {
    assert.equal(ctx.decoded.scalars.fontSize.kind, STYLE_V2_KIND.scalar.value);
    deepNear(ctx.decoded.scalars.fontSize.value, g, 'record.fontSize');
  });
  m['record.lineHeight'] = word('words.LINE_HEIGHT_KIND/VALUE (kind 2 px)', (g, ctx) => {
    assert.equal(ctx.decoded.lineHeight.kind, STYLE_V2_KIND.lineHeight.px);
    deepNear(ctx.decoded.lineHeight.value, g, 'record.lineHeight');
  });
  m['record.zIndex'] = word('words.Z_INDEX_KIND/VALUE (i32)', (g, ctx) => {
    // M479: v2 word 81 kind is auto for unset/auto (a v1 record slot value of 0
    // is the unset/auto slot) and integer only for explicit integer values.
    if (g === 0) {
      assert.equal(ctx.decoded.zIndex.kind, STYLE_V2_KIND.zIndex.auto);
      assert.equal(ctx.decoded.zIndex.value, 0, 'record.zIndex');
    } else {
      assert.equal(ctx.decoded.zIndex.kind, STYLE_V2_KIND.zIndex.integer);
      assert.equal(ctx.decoded.zIndex.value, g, 'record.zIndex');
    }
  });
  m['record.letterSpacing'] = word(`words[${STYLE_V2_PAINT_WORD.LETTER_SPACING}] paint f32`, (g, ctx) => {
    deepNear(ctx.decoded.paint.letterSpacing, g, 'record.letterSpacing');
  });
  m['record.fontWeight'] = word(`words[${STYLE_V2_PAINT_WORD.FONT_WEIGHT}] paint f32`, (g, ctx) => {
    deepNear(ctx.decoded.paint.fontWeight, g, 'record.fontWeight');
  });
  m['record.backdropBlur'] = word('side.backdropFilters[].steps[kind=blur].value (derived)', (g, ctx) => {
    const steps = ctx.decoded.side.backdropFilter ? ctx.decoded.side.backdropFilter.steps : [];
    const blur = steps.find((step) => step.kind === SIDE_V2_FILTER_KIND.blur);
    if (g === 0) {
      assert.ok(!blur || blur.value === 0, 'record.backdropBlur: zero blur expected');
    } else {
      assert.ok(blur, 'record.backdropBlur: backdrop blur step expected');
      deepNear(blur.value, g, 'record.backdropBlur');
    }
  });

  // ---- record: colors / radii (paint f32 words 89..104) ----
  const recordColor = (field, wordBase, paintField) => {
    m[`record.${field}`] = word(`words[${wordBase}..${wordBase + 3}] paint f32 RGBA`, (g, ctx) => {
      assert.equal(g.length, 4);
      for (let i = 0; i < 4; i += 1) {
        assert.ok(Math.abs(ctx.decoded.paint[paintField][i] - g[i]) <= 1e-6, `record.${field}[${i}]`);
      }
    });
  };
  recordColor('bgColor', STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R, 'background');
  recordColor('color', STYLE_V2_PAINT_WORD.COLOR_R, 'color');
  recordColor('borderColor', STYLE_V2_PAINT_WORD.BORDER_COLOR_R, 'borderColor');
  for (const [field, wordIndex, paintField] of [
    ['radiusTL', STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT, 'radiusTL'],
    ['radiusTR', STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT, 'radiusTR'],
    ['radiusBR', STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT, 'radiusBR'],
    ['radiusBL', STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT, 'radiusBL'],
  ]) {
    m[`record.${field}`] = word(`words[${wordIndex}] paint f32`, (g, ctx) => {
      deepNear(ctx.decoded.paint[paintField], g, `record.${field}`);
    });
  }

  // ---- record: ref handles remapped to typed side rows ----
  m['record.gradient'] = word('word 108 gradientTableId -> side.gradients row', (g, ctx) => {
    if (g === null) {
      assert.equal(ctx.decoded.sideRefs.gradients, 0, 'record.gradient null -> word 108 == 0');
      assert.equal(ctx.decoded.side.gradient, null);
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.gradients, 0, 'record.gradient -> word 108 non-zero');
    deepNear(ctx.decoded.side.gradient, expectedGradientRow(g), 'record.gradient');
  });
  m['record.image'] = word('word 119 images.resourceId (interned) / objectFit truth', (g, ctx) => {
    if (g === null) {
      const row = ctx.decoded.side.images;
      assert.ok(row === null || row.resourceId === 0, 'record.image null -> no image resourceId');
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.images, 0, 'record.image -> word 119 matches tabled row');
    assert.ok(ctx.decoded.side.images, 'record.image -> images row');
    assert.equal(ctx.decoded.side.images.resourceId, ctx.interner.resources.get(g), 'record.image resourceId');
  });
  m['record.shadow'] = word('word 109 shadowTableId -> side.shadows row (target box|text)', (g, ctx) => {
    if (g === null) {
      assert.equal(ctx.decoded.sideRefs.shadows, 0, 'record.shadow null -> word 109 == 0');
      return;
    }
    verifyLayersAgainstShadowGolden(g, ctx.decoded, 'record.shadow');
  });
  m['record.transform'] = word('word 110 transformTableId -> side.transforms row', (g, ctx) => {
    if (g === null) {
      const row = ctx.decoded.side.transform;
      if (row !== null) {
        deepNear(row.matrix, [1, 0, 0, 1, 0, 0], 'record.transform identity matrix (origin-only row)');
        deepNear(row.translatePercentX, 0, 'record.transform.translatePercentX');
        deepNear(row.translatePercentY, 0, 'record.transform.translatePercentY');
        assert.ok(ctx.snap.boxExtras && ctx.snap.boxExtras.transformOrigin, 'identity transform row requires transform-origin boxExtras');
      }
      return;
    }
    const row = ctx.decoded.side.transform;
    assert.ok(row, 'record.transform -> transforms row');
    const matrix = Array.isArray(g) ? g : g.matrix;
    deepNear(row.matrix, matrix, 'record.transform.matrix');
    const wx = Array.isArray(g) ? 0 : (g.pctW ? g.pctW[0] : 0);
    const hy = Array.isArray(g) ? 0 : (g.pctH ? g.pctH[1] : 0);
    deepNear(row.translatePercentX, wx, 'record.transform.translatePercentX');
    deepNear(row.translatePercentY, hy, 'record.transform.translatePercentY');
  });
  m['record.fontFamily'] = word('side.textExtras.fontFamilyId (interned)', (g, ctx) => {
    if (g === null) {
      assert.ok(ctx.decoded.side.textExtras === null || ctx.decoded.side.textExtras.fontFamilyId === 0, 'record.fontFamily null -> fontFamilyId 0');
      return;
    }
    assert.ok(ctx.decoded.side.textExtras, 'record.fontFamily -> textExtras row');
    assert.equal(ctx.decoded.side.textExtras.fontFamilyId, ctx.interner.fontFamilies.get(g), 'record.fontFamily fontFamilyId');
    assert.ok(ctx.decoded.side.textExtras.fontFamilyId > 0, 'record.fontFamily id nonzero');
  });
  m['record.flags'] = unrepresented('no rev-0 word (legacy FLAGS constant 0)', (g, ctx) => {
    assert.equal(g, 0, 'record.flags golden constant 0');
    assert.equal(Object.prototype.hasOwnProperty.call(ctx.decoded, 'flags'), false, 'no flags word in v2');
  });

  // ---- boxExtras (null + 18 fields) ----
  m['boxExtras'] = word('all box-extras-derived side rows absent / default', (g, ctx) => {
    assert.equal(g, null);
    const { decoded, snap } = ctx;
    assert.equal(decoded.side.clipShape, null, 'boxExtras null -> no clipShapes row');
    assert.equal(decoded.side.filter, null, 'boxExtras null -> no filters row');
    assert.equal(decoded.side.backdropFilter, null, 'boxExtras null -> no backdropFilters row');
    assert.equal(decoded.side.shadow, null, 'boxExtras null -> no shadows row');
    assert.equal(decoded.side.transform, null, 'boxExtras null -> no transforms row');
    if (snap.record.fontFamily === null) {
      assert.equal(decoded.side.textExtras, null, 'boxExtras null + no fontFamily -> no textExtras row');
    } else {
      assert.ok(decoded.side.textExtras, 'boxExtras null + fontFamily -> textExtras row for fontFamilyId');
    }
    if (decoded.side.images) {
      assert.equal(decoded.side.images.objectFit, SIDE_V2_OBJECT_FIT.unset, 'boxExtras null -> objectFit unset');
    }
    if (decoded.side.backgroundLayers) {
      for (const layer of decoded.side.backgroundLayers.layers) {
        assert.equal(layer.clip, SIDE_V2_BG_CLIP.borderBox, 'boxExtras null -> bg layer clip default');
      }
    }
  });
  m['boxExtras.objectFit'] = word('side.images.objectFit (word 119 row when paint-relevant)', (g, ctx) => {
    if (!goldenExpectsImagesRow(ctx)) {
      assert.equal(ctx.decoded.sideRefs.images, 0, 'default object-fit/object-position without image url -> word 119 == 0');
      assert.equal(ctx.decoded.side.images, null, 'default object-fit/object-position without image url -> no images row');
      return;
    }
    assert.ok(ctx.decoded.side.images, 'boxExtras.objectFit -> images row');
    assert.notEqual(ctx.decoded.sideRefs.images, 0, 'boxExtras.objectFit -> word 119');
    assert.equal(ctx.decoded.side.images.objectFit, OBJECT_FIT_CODES[g], 'boxExtras.objectFit');
  });
  m['boxExtras.objectPosition'] = word('side.images.objectPositionX/Y (word 119 row when paint-relevant)', (g, ctx) => {
    if (!goldenExpectsImagesRow(ctx)) {
      assert.equal(ctx.decoded.sideRefs.images, 0, 'default object-fit/object-position without image url -> word 119 == 0');
      assert.equal(ctx.decoded.side.images, null, 'default object-fit/object-position without image url -> no images row');
      return;
    }
    const tokens = g.split(/\s+/);
    assert.equal(tokens.length, 2, 'boxExtras.objectPosition canonical x y');
    deepNear(ctx.decoded.side.images.objectPositionX, expectedPositionAxisToken(tokens[0]), 'boxExtras.objectPosition.x');
    deepNear(ctx.decoded.side.images.objectPositionY, expectedPositionAxisToken(tokens[1]), 'boxExtras.objectPosition.y');
  });
  m['boxExtras.clipPath'] = word('word 111 clipShapeId -> side.clipShapes row', (g, ctx) => {
    if (g === null) {
      assert.equal(ctx.decoded.sideRefs.clipShapes, 0, 'boxExtras.clipPath null -> word 111 == 0');
      assert.equal(ctx.decoded.side.clipShape, null, 'boxExtras.clipPath null -> no clipShapes row');
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.clipShapes, 0, 'boxExtras.clipPath -> word 111');
    deepNear(ctx.decoded.side.clipShape, expectedClipShapeRow(g), 'boxExtras.clipPath');
  });
  m['boxExtras.filter'] = word('word 112 filterChainId -> side.filters row', (g, ctx) => {
    if (g.length === 0) {
      assert.equal(ctx.decoded.side.filter, null, 'empty filter -> no filters row');
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.filters, 0, 'boxExtras.filter -> word 112');
    deepNear(ctx.decoded.side.filter, expectedFilterRow(g, ctx.interner, 'boxExtras.filter'), 'boxExtras.filter');
  });
  m['boxExtras.backdropFilter'] = word('word 113 backdropFilterChainId -> side.backdropFilters row', (g, ctx) => {
    if (g.length === 0) {
      assert.equal(ctx.decoded.side.backdropFilter, null, 'empty backdropFilter -> no row');
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.backdropFilters, 0, 'boxExtras.backdropFilter -> word 113');
    deepNear(ctx.decoded.side.backdropFilter, expectedFilterRow(g, ctx.interner, 'boxExtras.backdropFilter'), 'boxExtras.backdropFilter');
  });
  m['boxExtras.fontVariantNumeric'] = word('side.textExtras.fontVariantNumericMask', (g, ctx) => {
    assert.equal(ctx.decoded.side.textExtras.fontVariantNumericMask, expectedFvnMask(g), 'boxExtras.fontVariantNumeric');
  });
  m['boxExtras.fontStyle'] = word('side.textExtras.fontStyle', (g, ctx) => {
    assert.equal(ctx.decoded.side.textExtras.fontStyle, FONT_STYLE_CODES[g], 'boxExtras.fontStyle');
  });
  m['boxExtras.whiteSpace'] = word('side.textExtras.whiteSpace + words.WHITE_SPACE', (g, ctx) => {
    const code = enumCode('whiteSpace', g, 'boxExtras.whiteSpace');
    assert.equal(ctx.decoded.side.textExtras.whiteSpace, code, 'boxExtras.whiteSpace textExtras');
    assert.equal(ctx.decoded.enums.whiteSpace, code, 'boxExtras.whiteSpace layout word');
  });
  m['boxExtras.wordBreak'] = word('side.textExtras.wordBreak', (g, ctx) => {
    assert.equal(ctx.decoded.side.textExtras.wordBreak, WORD_BREAK_CODES[g], 'boxExtras.wordBreak');
  });
  m['boxExtras.overflowWrap'] = word('side.textExtras.overflowWrap', (g, ctx) => {
    assert.equal(ctx.decoded.side.textExtras.overflowWrap, OVERFLOW_WRAP_CODES[g], 'boxExtras.overflowWrap');
  });
  m['boxExtras.animation'] = word('word 116 animations entries (entryKind animation)', (g, ctx) => {
    const entries = ctx.decoded.side.animations ? ctx.decoded.side.animations.entries : [];
    const animationEntries = entries.filter((entry) => entry.entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation);
    if (g === null) {
      assert.equal(animationEntries.length, 0, 'boxExtras.animation null -> no animation entries');
      return;
    }
    const parsed = parseAnimationShorthand(g);
    assert.ok(parsed, 'boxExtras.animation must re-parse');
    const records = Array.isArray(parsed) ? parsed : [parsed];
    assert.equal(animationEntries.length, records.length, 'boxExtras.animation entry count');
    records.forEach((rec, i) => deepNear(animationEntries[i], expectedAnimationEntry(rec, ctx.interner), `boxExtras.animation[${i}]`));
  });
  m['boxExtras.transition'] = word('word 116 animations entries (entryKind transition)', (g, ctx) => {
    const entries = ctx.decoded.side.animations ? ctx.decoded.side.animations.entries : [];
    const transitionEntries = entries.filter((entry) => entry.entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition);
    if (g === null) {
      assert.equal(transitionEntries.length, 0, 'boxExtras.transition null -> no transition entries');
      return;
    }
    const parsed = parseTransitionShorthand(g);
    assert.ok(parsed, 'boxExtras.transition must re-parse');
    const records = Array.isArray(parsed) ? parsed : [parsed];
    assert.equal(transitionEntries.length, records.length, 'boxExtras.transition entry count');
    records.forEach((rec, i) => deepNear(transitionEntries[i], expectedTransitionEntry(rec, ctx.interner), `boxExtras.transition[${i}]`));
  });
  m['boxExtras.backgroundClip'] = word('side.backgroundLayers.layers[].clip (sub-attribute)', (g, ctx) => {
    const expectedCode = BG_CLIP_CODES[g === null ? 'border-box' : g];
    const row = ctx.decoded.side.backgroundLayers;
    if (row === null) {
      assert.ok(g === null || g === 'border-box', 'boxExtras.backgroundClip non-default requires background-image layers in rev 0');
      return;
    }
    for (const layer of row.layers) assert.equal(layer.clip, expectedCode, 'boxExtras.backgroundClip layer.clip');
  });
  m['boxExtras.textFillColor'] = word('side.textExtras.hasTextFillColor/textFillColor', (g, ctx) => {
    const row = ctx.decoded.side.textExtras;
    assert.ok(row, 'boxExtras.textFillColor -> textExtras row');
    if (g === null) {
      assert.equal(row.hasTextFillColor, false, 'textFillColor null -> hasTextFillColor false');
      deepNear(row.textFillColor, [0, 0, 0, 0], 'textFillColor default zeros');
      return;
    }
    assert.equal(row.hasTextFillColor, true, 'textFillColor present');
    for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(row.textFillColor[i] - g[i]) <= 1e-6, `boxExtras.textFillColor[${i}]`);
  });
  m['boxExtras.textStroke'] = word('side.textExtras.hasTextStroke/textStrokeWidth/textStrokeColor', (g, ctx) => {
    const row = ctx.decoded.side.textExtras;
    assert.ok(row && row.hasTextStroke === true, 'boxExtras.textStroke -> hasTextStroke');
    deepNear(row.textStrokeWidth, g.width, 'boxExtras.textStroke.width');
    const expected = expectedColor(g.color);
    for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(row.textStrokeColor[i] - expected[i]) <= 1e-6, `boxExtras.textStroke.color[${i}]`);
  });
  m['boxExtras.boxShadow'] = word('word 109 shadows row target=box', (g, ctx) => {
    assert.notEqual(ctx.decoded.sideRefs.shadows, 0, 'boxExtras.boxShadow -> word 109');
    verifyShadowRowForGolden(g, ctx.decoded, SIDE_V2_SHADOW_TARGET.box, 'boxExtras.boxShadow');
  });
  m['boxExtras.textShadow'] = word('word 109 shadows row target=text', (g, ctx) => {
    assert.notEqual(ctx.decoded.sideRefs.shadows, 0, 'boxExtras.textShadow -> word 109');
    verifyShadowRowForGolden(g, ctx.decoded, SIDE_V2_SHADOW_TARGET.text, 'boxExtras.textShadow');
  });
  m['boxExtras.transformOrigin'] = word('word 110 transforms originX/originY/originZ', (g, ctx) => {
    const row = ctx.decoded.side.transform;
    assert.ok(row, 'boxExtras.transformOrigin -> transforms row');
    deepNear(row.originX, expectedLengthFromToken(g.x), 'boxExtras.transformOrigin.x');
    deepNear(row.originY, expectedLengthFromToken(g.y), 'boxExtras.transformOrigin.y');
    deepNear(row.originZ, g.z === null ? { value: 0, unit: 0 } : expectedLengthFromToken(g.z), 'boxExtras.transformOrigin.z');
  });

  // ---- gridStyle (null or 16 fields) ----
  m['gridStyle'] = word('no word 115 gridTracks row', (g, ctx) => {
    assert.equal(g, null);
    assert.equal(ctx.decoded.sideRefs.gridTracks, 0, 'gridStyle null -> word 115 == 0');
    assert.equal(ctx.decoded.side.gridTracks, null);
  });
  m['gridStyle.templateColumns'] = word('word 115 gridTracks row axis=columns tracks', (g, ctx) => {
    const row = ctx.decoded.side.gridTracks;
    if (g.length === 0) {
      assert.ok(row === null || row.axis === SIDE_V2_GRID_AXIS.rows, 'empty templateColumns -> no columns row');
      return;
    }
    assert.ok(row, 'templateColumns -> gridTracks row');
    assert.equal(row.axis, SIDE_V2_GRID_AXIS.columns, 'templateColumns axis');
    deepNear(row.tracks, g.map((track) => expectedTrackNode(track, ctx.interner)), 'gridStyle.templateColumns');
  });
  m['gridStyle.templateRows'] = word('word 115 gridTracks row axis=rows tracks', (g, ctx) => {
    const row = ctx.decoded.side.gridTracks;
    if (g.length === 0) {
      assert.ok(row === null || row.axis === SIDE_V2_GRID_AXIS.columns, 'empty templateRows -> no rows row');
      return;
    }
    assert.ok(row, 'templateRows -> gridTracks row');
    assert.equal(row.axis, SIDE_V2_GRID_AXIS.rows, 'templateRows axis');
    deepNear(row.tracks, g.map((track) => expectedTrackNode(track, ctx.interner)), 'gridStyle.templateRows');
  });
  for (const field of ['autoRows', 'autoColumns']) {
    m[`gridStyle.${field}`] = unrepresented('no rev-0 gridTracks auto-track slot (CSS initial [{type:"auto"}] only)', (g) => {
      assert.deepEqual(g, [{ type: 'auto' }], `gridStyle.${field}: non-default grid-auto tracks have no rev-0 slot`);
    });
  }
  m['gridStyle.autoFlow'] = unrepresented('no rev-0 gridTracks autoFlow field (CSS initial row only)', (g) => {
    assert.equal(g, 'row', 'gridStyle.autoFlow: non-default grid-auto-flow has no rev-0 slot');
  });
  for (const field of ['columnGap', 'rowGap']) {
    m[`gridStyle.${field}`] = word(`words.${field === 'columnGap' ? 'COLUMN_GAP' : 'ROW_GAP'}_VALUE (px)`, (g, ctx) => {
      deepNear(ctx.decoded.lengths[field], { unit: STYLE_V2_UNIT.px, value: g }, `gridStyle.${field}`);
    });
  }
  m['gridStyle.justifyItems'] = word('words.JUSTIFY_ITEMS', (g, ctx) => {
    assert.equal(ctx.decoded.enums.justifyItems, enumCode('alignment', g, 'gridStyle.justifyItems'));
  });
  m['gridStyle.alignItems'] = word('words.ALIGN_ITEMS', (g, ctx) => {
    assert.equal(ctx.decoded.enums.alignItems, enumCode('alignment', g, 'gridStyle.alignItems'));
  });
  m['gridStyle.alignSelf'] = word('words.ALIGN_SELF', (g, ctx) => {
    assert.equal(ctx.decoded.enums.alignSelf, enumCode('alignment', g, 'gridStyle.alignSelf'));
  });
  m['gridStyle.justifySelf'] = word('words.JUSTIFY_SELF', (g, ctx) => {
    assert.equal(ctx.decoded.enums.justifySelf, enumCode('alignment', g, 'gridStyle.justifySelf'));
  });
  for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
    m[`gridStyle.${field}`] = unrepresented('no rev-0 gridTracks placement slot (CSS initial auto only)', (g) => {
      assert.equal(g, 'auto', `gridStyle.${field}: non-auto grid line placement has no rev-0 slot`);
    });
  }

  // ---- tableStyle (null or 5 fields) ----
  m['tableStyle'] = word('no word 118 tableStyles row', (g, ctx) => {
    assert.equal(g, null);
    assert.equal(ctx.decoded.sideRefs.tableStyles, 0, 'tableStyle null -> word 118 == 0');
    assert.equal(ctx.decoded.side.tableStyles, null);
  });
  const tableEnum = (field, codeMap, rowField) => {
    m[`tableStyle.${field}`] = word(`word 118 tableStyles.${rowField}`, (g, ctx) => {
      assert.ok(ctx.decoded.side.tableStyles, `tableStyle.${field} -> row`);
      assert.equal(ctx.decoded.side.tableStyles[rowField], codeMap[g], `tableStyle.${field}`);
    });
  };
  tableEnum('tableLayout', { auto: SIDE_V2_TABLE_LAYOUT.auto, fixed: SIDE_V2_TABLE_LAYOUT.fixed }, 'tableLayout');
  tableEnum('borderCollapse', { separate: SIDE_V2_BORDER_COLLAPSE.separate, collapse: SIDE_V2_BORDER_COLLAPSE.collapse }, 'borderCollapse');
  tableEnum('captionSide', { top: SIDE_V2_CAPTION_SIDE.top, bottom: SIDE_V2_CAPTION_SIDE.bottom }, 'captionSide');
  tableEnum('emptyCells', { show: SIDE_V2_EMPTY_CELLS.show, hide: SIDE_V2_EMPTY_CELLS.hide }, 'emptyCells');
  m['tableStyle.borderSpacing'] = word('word 118 tableStyles.borderSpacingCount/X/Y', (g, ctx) => {
    const row = ctx.decoded.side.tableStyles;
    assert.ok(row, 'tableStyle.borderSpacing -> row');
    const tokens = g.trim().split(/\s+/);
    assert.equal(row.borderSpacingCount, tokens.length, 'borderSpacingCount');
    deepNear(row.borderSpacingX, expectedLengthFromToken(tokens[0]), 'borderSpacingX');
    deepNear(row.borderSpacingY, tokens.length === 2 ? expectedLengthFromToken(tokens[1]) : { value: 0, unit: 0 }, 'borderSpacingY');
  });

  // ---- backgroundLayers (array/null leaf) ----
  m['backgroundLayers'] = word('word 114 backgroundLayersId -> side.backgroundLayers row; layers[].gradientRef/imageRef', (g, ctx) => {
    const row = ctx.decoded.side.backgroundLayers;
    if (g === null || g.length === 0) {
      assert.equal(row, null, 'backgroundLayers null/[] -> no row');
      assert.equal(ctx.decoded.sideRefs.backgroundLayers, 0, 'backgroundLayers null/[] -> word 114 == 0');
      return;
    }
    assert.notEqual(ctx.decoded.sideRefs.backgroundLayers, 0, 'backgroundLayers -> word 114');
    assert.ok(row, 'backgroundLayers -> row');
    assert.equal(row.layers.length, g.length, 'backgroundLayers layer count');
    g.forEach((layer, index) => {
      const decodedLayer = row.layers[index];
      if (layer.type === 'gradient') {
        assert.equal(decodedLayer.kind, SIDE_V2_BG_LAYER_KIND.gradient, `layer[${index}].kind`);
        assert.notEqual(decodedLayer.gradientRef, 0, `layer[${index}].gradientRef`);
        const gradientRow = ctx.decodedTables.gradients[decodedLayer.gradientRef - 1];
        assert.ok(gradientRow, `layer[${index}] gradientRef resolves in decoded tables`);
        deepNear(gradientRow, expectedGradientRow(layer.gradient), `backgroundLayers[${index}].gradient`);
      } else {
        assert.equal(layer.type, 'url', 'backgroundLayers layer type');
        assert.equal(decodedLayer.kind, SIDE_V2_BG_LAYER_KIND.image, `layer[${index}].kind`);
        assert.notEqual(decodedLayer.imageRef, 0, `layer[${index}].imageRef`);
        const imageRow = ctx.decodedTables.images[decodedLayer.imageRef - 1];
        assert.ok(imageRow, `layer[${index}] imageRef resolves in decoded tables`);
        assert.equal(imageRow.resourceId, ctx.interner.resources.get(layer.url), `backgroundLayers[${index}].url resourceId`);
      }
    });
  });

  // ---- animationStyle (null or 2 fields) ----
  m['animationStyle'] = word('no word 116 animations row', (g, ctx) => {
    assert.equal(g, null);
    assert.equal(ctx.decoded.sideRefs.animations, 0, 'animationStyle null -> word 116 == 0');
    assert.equal(ctx.decoded.side.animations, null);
  });
  m['animationStyle.animations'] = word('word 116 animations entries (entryKind animation)', (g, ctx) => {
    const entries = ctx.decoded.side.animations ? ctx.decoded.side.animations.entries : [];
    const animationEntries = entries.filter((entry) => entry.entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.animation);
    if (g === null) {
      assert.equal(animationEntries.length, 0, 'animationStyle.animations null -> no animation entries');
      return;
    }
    assert.equal(animationEntries.length, g.length, 'animationStyle.animations count');
    g.forEach((rec, i) => deepNear(animationEntries[i], expectedAnimationEntry(rec, ctx.interner), `animationStyle.animations[${i}]`));
  });
  m['animationStyle.transitions'] = word('word 116 animations entries (entryKind transition)', (g, ctx) => {
    const entries = ctx.decoded.side.animations ? ctx.decoded.side.animations.entries : [];
    const transitionEntries = entries.filter((entry) => entry.entryKind === SIDE_V2_ANIMATION_ENTRY_KIND.transition);
    if (g === null) {
      assert.equal(transitionEntries.length, 0, 'animationStyle.transitions null -> no transition entries');
      return;
    }
    assert.equal(transitionEntries.length, g.length, 'animationStyle.transitions count');
    g.forEach((rec, i) => deepNear(transitionEntries[i], expectedTransitionEntry(rec, ctx.interner), `animationStyle.transitions[${i}]`));
  });

  // ---- styleShadows (3 fields) ----
  m['styleShadows.boxShadow'] = word('word 109 shadows row target=box', (g, ctx) => {
    if (g.length === 0) {
      assert.ok(ctx.decoded.side.shadow === null || ctx.decoded.side.shadow.target !== SIDE_V2_SHADOW_TARGET.box, 'no box shadow row');
      return;
    }
    verifyShadowRowForGolden(g, ctx.decoded, SIDE_V2_SHADOW_TARGET.box, 'styleShadows.boxShadow');
  });
  m['styleShadows.textShadow'] = word('word 109 shadows row target=text', (g, ctx) => {
    if (g.length === 0) {
      assert.ok(ctx.decoded.side.shadow === null || ctx.decoded.side.shadow.target !== SIDE_V2_SHADOW_TARGET.text, 'no text shadow row');
      return;
    }
    verifyShadowRowForGolden(g, ctx.decoded, SIDE_V2_SHADOW_TARGET.text, 'styleShadows.textShadow');
  });
  m['styleShadows.shadowRef'] = word('word 109 presence (resolver handle remapped)', (g, ctx) => {
    assert.equal(g === 0xffffffff, ctx.decoded.sideRefs.shadows === 0, 'styleShadows.shadowRef presence');
  });

  // ---- flexBasis leaf ----
  m['flexBasis'] = word('words.FLEX_BASIS_UNIT/VALUE (auto-capable length slot)', (g, ctx) => {
    const actual = ctx.decoded.lengths.flexBasis;
    if (g === null) {
      deepNear(actual, { unit: STYLE_V2_UNIT.autoNone, value: 0 }, 'flexBasis null');
      return;
    }
    if (g === 'auto') {
      deepNear(actual, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 }, 'flexBasis auto');
      return;
    }
    assert.equal(typeof g, 'object', `flexBasis golden "${String(g)}"`);
    assert.notEqual(g.unit, 'calc', 'flexBasis symbolic calc has no rev-0 length encoding');
    const unitCode = V2_UNIT_BY_LEGACY[g.unit];
    assert.ok(unitCode !== undefined, `flexBasis unit ${g.unit}`);
    deepNear(actual, { unit: unitCode, value: g.value }, 'flexBasis');
  });

  // ---- calcLengths (null or side leaves) ----
  m['calcLengths'] = unrepresented('no rev-0 percentage-calc AST side table (folded into PCT slot + margin px)', (g) => {
    assert.equal(g, null, 'calcLengths null golden');
  });
  for (const side of ['left', 'right', 'top', 'bottom']) {
    m[`calcLengths.${side}`] = word(`words.${side.toUpperCase()}_UNIT/VALUE (percent slot) + margin-${side} fold`, (g, ctx) => {
      const slot = ctx.decoded.lengths[side];
      deepNear(slot.unit, STYLE_V2_UNIT.percent, `calcLengths.${side}.pct unit`);
      deepNear(slot.value, g.pct, `calcLengths.${side}.pct value`);
      const marginField = `margin${side[0].toUpperCase()}${side.slice(1)}`;
      deepNear(ctx.decoded.lengths[marginField].value, ctx.snap.record[marginField], `calcLengths.${side}.px folded into ${marginField}`);
      assert.equal(typeof g.expression, 'string', 'calcLengths expression is a string in v1 only');
    });
  }

  // ---- marginAuto (4 booleans) ----
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const field = `margin${side[0].toUpperCase()}${side.slice(1)}`;
    m[`marginAuto.${side}`] = word(`words.${field.toUpperCase()}_UNIT (autoKeyword=7 vs px=1)`, (g, ctx) => {
      const slot = ctx.decoded.lengths[field];
      if (g) {
        assert.equal(slot.unit, STYLE_V2_UNIT.autoKeyword, `marginAuto.${side} true -> auto unit`);
        deepNear(slot.value, 0, `marginAuto.${side} auto value`);
      } else {
        assert.equal(slot.unit, STYLE_V2_UNIT.px, `marginAuto.${side} false -> px unit`);
        deepNear(slot.value, ctx.snap.record[field], `marginAuto.${side} px value`);
      }
    });
  }

  // ---- pseudoContentBefore (must be null in this corpus) ----
  m['pseudoContentBefore'] = unrepresented('no rev-0 pseudo-content side table (must be null in corpus)', (g) => {
    assert.equal(g, null, 'pseudoContentBefore null');
  });

  return Object.freeze(m);
})();

// ---------------------------------------------------------------------------
// Shared corpus resolution helpers
// ---------------------------------------------------------------------------

function resolveCorpus() {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  const root = buildFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  const elements = collectElements(root);
  const context = createStyleRecordV2EmitContext({ viewport: VP });
  const records = new Map();
  for (const node of elements) {
    const words = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context });
    assert.ok(words instanceof Uint32Array && words.length === 128, 'emitted record must be Uint32Array(128)');
    records.set(node, words);
  }
  const bytes = encodeSideTablesV2(context.tables);
  const decodedTables = decodeSideTablesV2(bytes);
  const interner = getStyleRecordV2Interner(context.tables);
  return { resolver, root, res, elements, context, records, bytes, decodedTables, interner };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('M1468 parity corpus: v2 decode-back matches v1 golden field-by-field with full manifest coverage', () => {
  const { resolver, res, elements, context, records, decodedTables, interner } = resolveCorpus();
  const seenPaths = new Set();
  for (let index = 0; index < elements.length; index += 1) {
    const node = elements[index];
    const label = `element[${index}] ${node.tagName}.${node.className || '(no-class)'}`;
    const snapshot = buildV1Snapshot(resolver, res, node);
    const decoded = decodeStyleRecordV2Fields(records.get(node), decodedTables);
    const leaves = snapshotLeaves(snapshot);
    assert.ok(leaves.length > 20, `${label}: snapshot must be comprehensive`);
    for (const leaf of leaves) {
      const entry = COVERAGE_MANIFEST[leaf.path];
      assert.ok(entry, `${label}: v1 snapshot field "${leaf.path}" has no coverage manifest mapping`);
      seenPaths.add(leaf.path);
      entry.verify(leaf.value, { snap: snapshot, decoded, decodedTables, interner, viewport: VP });
    }
  }
  const manifestKeys = Object.keys(COVERAGE_MANIFEST).sort();
  const missing = manifestKeys.filter((key) => !seenPaths.has(key));
  assert.deepEqual(missing, [], 'every manifest entry must be exercised by the fixture corpus');
  const manifestSet = new Set(manifestKeys);
  for (const seen of seenPaths) assert.ok(manifestSet.has(seen), `observed path ${seen} must be in manifest`);
});

test('M1468 explicit literal spot values (not circular snapshots)', () => {
  const { elements, records, decodedTables, interner, context } = resolveCorpus();
  const byClass = new Map(elements.map((node) => [node.className.split(/\s+/)[0], node]));
  const decode = (cls) => decodeStyleRecordV2Fields(records.get(byClass.get(cls)), decodedTables);

  // block/layout + paint core
  const marginAll = decode('margin-all');
  assert.equal(marginAll.enums.display, STYLE_V2_ENUM.display.block);
  assert.equal(marginAll.enums.position, STYLE_V2_ENUM.position.relative);
  assert.equal(marginAll.enums.boxSizing, STYLE_V2_ENUM.boxSizing['border-box']);
  assert.equal(marginAll.enums.overflowX, STYLE_V2_ENUM.overflow.hidden);
  assert.equal(marginAll.enums.overflowY, STYLE_V2_ENUM.overflow.auto);
  assert.equal(marginAll.enums.overflow, 0, 'overflow shorthand word stays unset when x != y');
  assert.deepEqual(marginAll.lengths.width, { unit: STYLE_V2_UNIT.px, value: 250 });
  assert.deepEqual(marginAll.lengths.height, { unit: STYLE_V2_UNIT.percent, value: 50 });
  assert.deepEqual(marginAll.lengths.maxHeight, { unit: STYLE_V2_UNIT.autoNone, value: 0 });
  assert.deepEqual(marginAll.lengths.marginTop, { unit: STYLE_V2_UNIT.px, value: 10 });
  assert.deepEqual(marginAll.lengths.marginRight, { unit: STYLE_V2_UNIT.px, value: 20 });
  assert.deepEqual(marginAll.lengths.marginBottom, { unit: STYLE_V2_UNIT.px, value: 30 });
  assert.deepEqual(marginAll.lengths.marginLeft, { unit: STYLE_V2_UNIT.px, value: 40 });
  assert.deepEqual(marginAll.lengths.paddingTop, { unit: STYLE_V2_UNIT.px, value: 16 }); // 1em against parent font size 16px
  assert.deepEqual(marginAll.lengths.paddingLeft, { unit: STYLE_V2_UNIT.px, value: 40 }); // 4vw of 1000
  assert.deepEqual(marginAll.lengths.borderLeftWidth, { unit: STYLE_V2_UNIT.px, value: 4 });
  assert.equal(marginAll.scalars.fontSize.value, 18);
  assert.equal(marginAll.scalars.opacity.value, 0.75);
  assert.equal(marginAll.lineHeight.kind, STYLE_V2_KIND.lineHeight.px);
  assert.equal(marginAll.lineHeight.value, 27);
  assert.equal(marginAll.zIndex.kind, STYLE_V2_KIND.zIndex.integer);
  assert.equal(marginAll.zIndex.value, 7);
  assert.equal(marginAll.paint.radiusTL, 500); // 50% of viewport width 1000 via resolver FLOAT_PX_SLOTS
  assert.equal(marginAll.paint.radiusTR, 12);
  assert.equal(marginAll.paint.radiusBL, 0); // elliptical two-token radius unresolved by v1 resolver
  assert.ok(Math.abs(marginAll.paint.background[0] - 1 / 255) <= 1e-6);
  assert.ok(Math.abs(marginAll.paint.color[0] - 0x11 / 255) <= 1e-6);
  assert.ok(Math.abs(marginAll.paint.borderColor[2] - 0xef / 255) <= 1e-6);
  assert.equal(marginAll.paint.letterSpacing, 1.5);
  assert.equal(marginAll.paint.fontWeight, 600);
  assert.equal(marginAll.paint.borderStyleCode, BORDER_STYLE.SOLID, 'paint enum words carry the legacy enum codes');
  assert.equal(marginAll.paint.textTransformCode, TEXT_TRANSFORM.UPPERCASE);
  assert.equal(marginAll.paint.visibilityCode, VISIBILITY.HIDDEN);
  assert.equal(marginAll.paint.pointerEventsCode, POINTER_EVENTS.NONE);

  const overflowSame = decode('overflow-same');
  assert.equal(overflowSame.enums.overflow, STYLE_V2_ENUM.overflow.scroll);
  assert.equal(overflowSame.enums.overflowX, STYLE_V2_ENUM.overflow.scroll);
  assert.equal(overflowSame.enums.overflowY, STYLE_V2_ENUM.overflow.scroll);

  // margins auto / calc insets / calc math
  const autoMargin = decode('auto-margin');
  assert.deepEqual(autoMargin.lengths.marginLeft, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 });
  assert.deepEqual(autoMargin.lengths.marginRight, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 });
  assert.deepEqual(autoMargin.lengths.marginTop, { unit: STYLE_V2_UNIT.px, value: 4 });
  assert.deepEqual(autoMargin.lengths.marginBottom, { unit: STYLE_V2_UNIT.px, value: 0 });

  const posAbs = decode('pos-abs');
  assert.equal(posAbs.enums.position, STYLE_V2_ENUM.position.absolute);
  assert.deepEqual(posAbs.lengths.left, { unit: STYLE_V2_UNIT.percent, value: 50 });
  assert.deepEqual(posAbs.lengths.marginLeft, { unit: STYLE_V2_UNIT.px, value: -10 });
  assert.deepEqual(posAbs.lengths.top, { unit: STYLE_V2_UNIT.px, value: 12 });
  assert.deepEqual(posAbs.lengths.bottom, { unit: STYLE_V2_UNIT.px, value: 16 });

  const posSticky = decode('pos-sticky');
  assert.equal(posSticky.enums.position, STYLE_V2_ENUM.position.sticky);
  assert.deepEqual(posSticky.lengths.top, { unit: STYLE_V2_UNIT.px, value: 10 });
  assert.deepEqual(posSticky.lengths.left, { unit: STYLE_V2_UNIT.percent, value: 20 });
  assert.deepEqual(posSticky.lengths.right, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 });

  const mathA = decode('math-a');
  assert.deepEqual(mathA.lengths.width, { unit: STYLE_V2_UNIT.px, value: 132 });
  assert.deepEqual(mathA.lengths.minWidth, { unit: STYLE_V2_UNIT.px, value: 480 });
  assert.deepEqual(mathA.lengths.maxWidth, { unit: STYLE_V2_UNIT.px, value: 300 });
  assert.deepEqual(mathA.lengths.minHeight, { unit: STYLE_V2_UNIT.px, value: 300 });
  assert.deepEqual(mathA.lengths.maxHeight, { unit: STYLE_V2_UNIT.px, value: 160 });
  // v2 record carries no hidden __airMathLengths key and only 128 numeric words
  const mathWords = records.get(byClass.get('math-a'));
  assert.equal(Object.getOwnPropertyNames(mathWords).length, 128);
  assert.equal(Object.getOwnPropertySymbols(mathWords).length, 0);
  assert.equal('__airMathLengths' in mathWords, false);

  const mathB = decode('math-b');
  assert.deepEqual(mathB.lengths.width, { unit: STYLE_V2_UNIT.px, value: 80 });
  assert.deepEqual(mathB.lengths.height, { unit: STYLE_V2_UNIT.px, value: 80 });
  assert.deepEqual(mathB.lengths.marginLeft, { unit: STYLE_V2_UNIT.px, value: 60 });

  const mediaBox = decode('media-box');
  assert.deepEqual(mediaBox.lengths.width, { unit: STYLE_V2_UNIT.px, value: 150 });
  assert.deepEqual(mediaBox.lengths.height, { unit: STYLE_V2_UNIT.px, value: 40 });

  const varsChild = decode('vars-child');
  assert.deepEqual(varsChild.lengths.paddingLeft, { unit: STYLE_V2_UNIT.px, value: 7 });
  assert.deepEqual(varsChild.lengths.borderLeftWidth, { unit: STYLE_V2_UNIT.px, value: 2 });
  assert.ok(Math.abs(varsChild.paint.color[0] - 0x10 / 255) <= 1e-6);

  // flex + grid
  const flexRow = decode('flex-row');
  assert.equal(flexRow.enums.display, STYLE_V2_ENUM.display.flex);
  assert.equal(flexRow.enums.flexDirection, STYLE_V2_ENUM.flexDirection.row);
  assert.equal(flexRow.enums.flexWrap, STYLE_V2_ENUM.flexWrap.wrap);
  assert.equal(flexRow.enums.justifyContent, STYLE_V2_ENUM.alignment['space-between']);
  assert.equal(flexRow.enums.alignItems, STYLE_V2_ENUM.alignment.center);
  assert.deepEqual(flexRow.lengths.rowGap, { unit: STYLE_V2_UNIT.px, value: 8 });
  assert.deepEqual(flexRow.lengths.columnGap, { unit: STYLE_V2_UNIT.px, value: 12 });
  assert.deepEqual(decode('flex-px').lengths.flexBasis, { unit: STYLE_V2_UNIT.px, value: 120 });
  assert.equal(decode('flex-px').scalars.flexGrow.value, 1);
  assert.equal(decode('flex-px').scalars.flexShrink.value, 0);
  assert.deepEqual(decode('flex-pct').lengths.flexBasis, { unit: STYLE_V2_UNIT.percent, value: 30 });
  assert.deepEqual(decode('flex-auto').lengths.flexBasis, { unit: STYLE_V2_UNIT.autoKeyword, value: 0 });
  assert.equal(decode('flex-auto').scalars.flexGrow.value, 2);
  assert.equal(decode('flex-auto').scalars.flexShrink.value, 3);

  const gridCols = decode('grid-cols');
  assert.equal(gridCols.enums.display, STYLE_V2_ENUM.display.grid);
  assert.equal(gridCols.enums.justifyItems, STYLE_V2_ENUM.alignment.start);
  assert.equal(gridCols.enums.alignItems, STYLE_V2_ENUM.alignment.center);
  assert.equal(gridCols.enums.alignSelf, STYLE_V2_ENUM.alignment.end);
  assert.equal(gridCols.enums.justifySelf, STYLE_V2_ENUM.alignment.center);
  assert.ok(gridCols.side.gridTracks);
  assert.equal(gridCols.side.gridTracks.axis, SIDE_V2_GRID_AXIS.columns);
  const colTracks = gridCols.side.gridTracks.tracks;
  assert.equal(colTracks.length, 5);
  assert.equal(colTracks[0].kind, SIDE_V2_GRID_TRACK_KIND.lineNames);
  assert.deepEqual(colTracks[0].nameIds, [interner.gridLineNames.get('main-start')]);
  assert.equal(colTracks[1].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(colTracks[1].unit, SIDE_V2_UNIT.px);
  assert.equal(colTracks[1].value, 120);
  assert.equal(colTracks[2].kind, SIDE_V2_GRID_TRACK_KIND.repeat);
  assert.equal(colTracks[2].countKind, SIDE_V2_GRID_REPEAT_KIND.integer);
  assert.equal(colTracks[2].count, 2);
  assert.equal(colTracks[2].tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.minmax);
  assert.equal(colTracks[2].tracks[0].min.kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(colTracks[2].tracks[0].min.value, 80);
  assert.equal(colTracks[2].tracks[0].max.kind, SIDE_V2_GRID_TRACK_KIND.fr);
  assert.equal(colTracks[2].tracks[0].max.value, 1);
  assert.equal(colTracks[3].kind, SIDE_V2_GRID_TRACK_KIND.fitContent);
  assert.equal(colTracks[3].fitValue.kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(colTracks[3].fitValue.unit, SIDE_V2_UNIT.percent);
  assert.equal(colTracks[3].fitValue.value, 20);
  assert.equal(colTracks[4].kind, SIDE_V2_GRID_TRACK_KIND.lineNames);
  assert.deepEqual(colTracks[4].nameIds, [interner.gridLineNames.get('main-end')]);
  const gridRows = decode('grid-rows');
  assert.equal(gridRows.side.gridTracks.axis, SIDE_V2_GRID_AXIS.rows);
  assert.equal(gridRows.side.gridTracks.tracks[0].kind, SIDE_V2_GRID_TRACK_KIND.length);
  assert.equal(gridRows.side.gridTracks.tracks[0].value, 80);
  assert.equal(gridRows.side.gridTracks.tracks[1].kind, SIDE_V2_GRID_TRACK_KIND.fr);

  // transforms / origins
  const transformA = decode('transform-a');
  assert.ok(transformA.side.transform);
  assert.deepEqual(transformA.side.transform.translatePercentX, 50);
  assert.deepEqual(transformA.side.transform.translatePercentY, -25);
  assert.deepEqual(transformA.side.transform.originX, { value: 25, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(transformA.side.transform.originY, { value: 75, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(transformA.side.transform.originZ, { value: 0, unit: 0 });
  const rad = (30 * Math.PI) / 180;
  const scale = 1.5;
  // translate(50%, -25%) [abs tx/ty 0] * rotate(30deg) * scale(1.5)
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const expectedMatrix = [cos * scale, sin * scale, -sin * scale, cos * scale, 0, 0];
  deepNear(transformA.side.transform.matrix, expectedMatrix, 'transform-a.matrix');
  const transformMatrix = decode('transform-matrix');
  deepNear(transformMatrix.side.transform.matrix, [1, 0.2, -0.3, 1.4, 12, 24], 'transform-matrix.matrix');
  assert.deepEqual(transformMatrix.side.transform.originX, { value: 50, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(transformMatrix.side.transform.translatePercentX, 0);
  const originOnly = decode('origin-only');
  assert.deepEqual(originOnly.side.transform.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(originOnly.side.transform.originX, { value: 10, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(originOnly.side.transform.originY, { value: 20, unit: SIDE_V2_UNIT.percent });
  assert.equal(originOnly.sideRefs.gradients, 0);

  // gradients + background layers
  const gradLinear = decode('grad-linear');
  assert.ok(gradLinear.side.gradient);
  const gl = gradLinear.side.gradient;
  assert.equal(gl.kind, SIDE_V2_GRADIENT_KIND.linear);
  assert.deepEqual(gl.angle, { value: 90, unit: SIDE_V2_ANGLE_UNIT.deg });
  assert.equal(gl.stops.length, 3);
  assert.deepEqual(gl.stops[0].offset, { value: 0, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(gl.stops[1].offset, { value: 50, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(gl.stops[2].offset, { value: 100, unit: SIDE_V2_UNIT.percent });
  assert.ok(Math.abs(gl.stops[0].color[0] - 1) <= 1e-6);
  assert.ok(Math.abs(gl.stops[0].color[3] - 0.5) <= 1e-6);
  assert.ok(Math.abs(gl.stops[2].color[1] - 1) <= 1e-6);
  const glLayers = gradLinear.side.backgroundLayers.layers;
  assert.equal(glLayers.length, 1);
  assert.equal(glLayers[0].kind, SIDE_V2_BG_LAYER_KIND.gradient);
  assert.equal(glLayers[0].gradientRef, gradLinear.sideRefs.gradients);
  assert.equal(glLayers[0].sizeKind, SIDE_V2_BG_SIZE_KIND.explicit);
  assert.deepEqual(glLayers[0].sizeX, { value: 120, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(glLayers[0].sizeY, { value: 0, unit: SIDE_V2_UNIT.autoKeyword });
  assert.deepEqual(glLayers[0].positionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 10 });
  assert.deepEqual(glLayers[0].positionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 20 });
  assert.equal(glLayers[0].repeatX, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(glLayers[0].repeatY, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(glLayers[0].clip, SIDE_V2_BG_CLIP.borderBox);
  assert.equal(glLayers[0].origin, SIDE_V2_BG_ORIGIN.paddingBox);
  assert.equal(glLayers[0].attachment, SIDE_V2_BG_ATTACHMENT.scroll);
  assert.ok(Math.abs(gradLinear.paint.background[0] - 10 / 255) <= 1e-6);

  const gradRadial = decode('grad-radial');
  const gr = gradRadial.side.gradient;
  assert.equal(gr.kind, SIDE_V2_GRADIENT_KIND.radial);
  assert.deepEqual(gr.angle, { value: 0, unit: 0 });
  assert.equal(gr.shape, SIDE_V2_GRADIENT_SHAPE.circle);
  assert.equal(gr.sizeKind, SIDE_V2_GRADIENT_SIZE.closestSide);
  assert.deepEqual(gr.center, {
    x: { value: 80, unit: SIDE_V2_UNIT.percent },
    y: { value: 24, unit: SIDE_V2_UNIT.percent },
  });
  assert.deepEqual(gr.stops[0].offset, { value: 0, unit: 0 });
  assert.deepEqual(gr.stops[1].offset, { value: 40, unit: SIDE_V2_UNIT.percent });
  assert.equal(gradRadial.side.backgroundLayers.layers[0].sizeKind, SIDE_V2_BG_SIZE_KIND.cover);
  assert.deepEqual(gradRadial.side.backgroundLayers.layers[0].positionX, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.center, unit: 0, value: 0 });
  assert.equal(gradRadial.side.backgroundLayers.layers[0].repeatX, SIDE_V2_BG_REPEAT.repeat);
  assert.equal(gradRadial.side.backgroundLayers.layers[0].repeatY, SIDE_V2_BG_REPEAT.noRepeat);

  const gradConic = decode('grad-conic');
  assert.equal(gradConic.sideRefs.gradients, 0, 'conic gradient stays metadata-only (record GRAD_REF not set)');
  assert.equal(gradConic.side.gradient, null);
  const gc = gradConic.side.backgroundLayers.layers[0];
  const gcRow = decodedTables.gradients[gc.gradientRef - 1];
  assert.equal(gcRow.kind, SIDE_V2_GRADIENT_KIND.conic);
  assert.deepEqual(gcRow.angle, { value: 90, unit: SIDE_V2_ANGLE_UNIT.deg });
  assert.deepEqual(gcRow.center, {
    x: { value: 30, unit: SIDE_V2_UNIT.percent },
    y: { value: 40, unit: SIDE_V2_UNIT.percent },
  });
  assert.equal(gc.sizeKind, SIDE_V2_BG_SIZE_KIND.contain);
  assert.equal(gc.repeatX, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(gc.repeatY, SIDE_V2_BG_REPEAT.repeat);

  const bgLayers = decode('bg-layers');
  assert.equal(bgLayers.sideRefs.gradients, 0, 'multi-layer background-image never writes GRAD_REF');
  const bgRow = bgLayers.side.backgroundLayers;
  assert.ok(bgRow);
  assert.equal(bgRow.layers.length, 2);
  assert.equal(bgRow.layers[0].kind, SIDE_V2_BG_LAYER_KIND.gradient);
  assert.equal(bgRow.layers[0].clip, SIDE_V2_BG_CLIP.paddingBox);
  assert.equal(bgRow.layers[0].sizeKind, SIDE_V2_BG_SIZE_KIND.explicit);
  assert.deepEqual(bgRow.layers[0].sizeX, { value: 100, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(bgRow.layers[0].sizeY, { value: 50, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(bgRow.layers[0].positionX, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.left, unit: 0, value: 0 });
  assert.deepEqual(bgRow.layers[0].positionY, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.top, unit: 0, value: 0 });
  assert.equal(bgRow.layers[0].repeatX, SIDE_V2_BG_REPEAT.repeat);
  assert.equal(bgRow.layers[0].repeatY, SIDE_V2_BG_REPEAT.noRepeat);
  assert.equal(bgRow.layers[0].origin, SIDE_V2_BG_ORIGIN.contentBox);
  assert.equal(bgRow.layers[0].attachment, SIDE_V2_BG_ATTACHMENT.fixed);
  assert.equal(bgRow.layers[1].kind, SIDE_V2_BG_LAYER_KIND.image);
  assert.equal(bgRow.layers[1].clip, SIDE_V2_BG_CLIP.paddingBox);
  assert.equal(bgRow.layers[1].sizeKind, SIDE_V2_BG_SIZE_KIND.cover);
  assert.deepEqual(bgRow.layers[1].positionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 25 });
  assert.deepEqual(bgRow.layers[1].positionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 75 });
  assert.equal(bgRow.layers[1].origin, SIDE_V2_BG_ORIGIN.paddingBox);
  assert.equal(bgRow.layers[1].attachment, SIDE_V2_BG_ATTACHMENT.scroll);
  const imageRow = decodedTables.images[bgRow.layers[1].imageRef - 1];
  assert.equal(imageRow.resourceId, interner.resources.get('https://example.com/a.png'));

  const bgClipText = decode('bg-clip-text');
  assert.equal(bgClipText.side.backgroundLayers.layers[0].clip, SIDE_V2_BG_CLIP.text);
  assert.equal(bgClipText.side.textExtras.hasTextFillColor, true);
  assert.deepEqual(bgClipText.side.textExtras.textFillColor, [0, 0, 0, 0]);
  assert.equal(decode('bg-none').side.backgroundLayers, null);

  // shadows
  const shadowBox = decode('shadow-box');
  assert.equal(shadowBox.side.shadow.target, SIDE_V2_SHADOW_TARGET.box);
  assert.equal(shadowBox.side.shadow.layers.length, 2);
  assert.equal(shadowBox.side.shadow.layers[0].offsetX, 2);
  assert.equal(shadowBox.side.shadow.layers[0].offsetY, 3);
  assert.equal(shadowBox.side.shadow.layers[0].blur, 4);
  assert.equal(shadowBox.side.shadow.layers[0].spread, 0);
  assert.equal(shadowBox.side.shadow.layers[0].inset, false);
  assert.ok(Math.abs(shadowBox.side.shadow.layers[0].color[3] - 0.5) <= 1e-6);
  assert.equal(shadowBox.side.shadow.layers[1].inset, true);
  assert.equal(shadowBox.side.shadow.layers[1].offsetX, -1);
  assert.equal(shadowBox.side.shadow.layers[1].spread, 5);
  assert.deepEqual(shadowBox.side.shadow.layers[1].color, [1, 0, 0, 1]);
  const shadowText = decode('shadow-text');
  assert.equal(shadowText.side.shadow.target, SIDE_V2_SHADOW_TARGET.text);
  assert.equal(shadowText.side.shadow.layers.length, 2);
  assert.deepEqual(shadowText.side.shadow.layers[0].color.map((v) => Math.round(v * 255)), [10, 20, 30, 255]);
  assert.deepEqual(shadowText.side.shadow.layers[1].color, [0, 0, 1, 1]);
  const shadowChild = decode('shadow-text-child');
  assert.equal(shadowChild.side.shadow.target, SIDE_V2_SHADOW_TARGET.text, 'inherited text-shadow carries to child');
  assert.equal(shadowChild.sideRefs.shadows, shadowText.sideRefs.shadows, 'identical inherited shadow row dedups');

  // clip shapes
  const clipPoly = decode('clip-poly');
  assert.equal(clipPoly.side.clipShape.kind, SIDE_V2_CLIP_KIND.polygon);
  assert.equal(clipPoly.side.clipShape.fillRule, SIDE_V2_FILL_RULE.nonzero);
  assert.equal(clipPoly.side.clipShape.points.length, 4);
  assert.deepEqual(clipPoly.side.clipShape.points[1], {
    x: { value: 100, unit: SIDE_V2_UNIT.percent },
    y: { value: 0, unit: SIDE_V2_UNIT.px },
  });
  assert.equal(clipPoly.side.clipShape.refBoxW, VP.width);
  assert.equal(clipPoly.side.clipShape.refBoxH, VP.height);
  const clipInset = decode('clip-inset');
  assert.equal(clipInset.side.clipShape.kind, SIDE_V2_CLIP_KIND.inset);
  assert.deepEqual(clipInset.side.clipShape.insetTop, { value: 10, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clipInset.side.clipShape.insetRight, { value: 5, unit: SIDE_V2_UNIT.percent });
  assert.deepEqual(clipInset.side.clipShape.insetBottom, { value: 20, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clipInset.side.clipShape.insetLeft, { value: 0, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(clipInset.side.clipShape.roundHorizontal, [
    { value: 8, unit: SIDE_V2_UNIT.px },
    { value: 12, unit: SIDE_V2_UNIT.px },
    { value: 8, unit: SIDE_V2_UNIT.px },
    { value: 12, unit: SIDE_V2_UNIT.px },
  ]);
  assert.deepEqual(clipInset.side.clipShape.roundVertical, [
    { value: 4, unit: SIDE_V2_UNIT.px },
    { value: 4, unit: SIDE_V2_UNIT.px },
    { value: 4, unit: SIDE_V2_UNIT.px },
    { value: 4, unit: SIDE_V2_UNIT.px },
  ]);
  const clipCircle = decode('clip-circle');
  assert.equal(clipCircle.side.clipShape.kind, SIDE_V2_CLIP_KIND.circle);
  assert.deepEqual(clipCircle.side.clipShape.radius, { kind: 1, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 40 });
  assert.deepEqual(clipCircle.side.clipShape.positionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 25 });
  assert.deepEqual(clipCircle.side.clipShape.positionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 75 });
  const clipCalc = decode('clip-calc');
  assert.deepEqual(clipCalc.side.clipShape.radius, { kind: 1, keyword: 0, unit: SIDE_V2_UNIT.px, value: 25 });
  assert.deepEqual(clipCalc.side.clipShape.positionX, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.center, unit: 0, value: 0 });
  const clipEllipse = decode('clip-ellipse');
  assert.equal(clipEllipse.side.clipShape.kind, SIDE_V2_CLIP_KIND.ellipse);
  assert.equal(clipEllipse.side.clipShape.radiusX.value, 50);
  assert.equal(clipEllipse.side.clipShape.radiusY.value, 25);
  assert.deepEqual(clipEllipse.side.clipShape.positionY, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.center, unit: 0, value: 0 });

  // filters
  const filterA = decode('filter-a');
  const filterSteps = filterA.side.filter.steps;
  assert.deepEqual(filterSteps.map((step) => step.kind), [
    SIDE_V2_FILTER_KIND.blur,
    SIDE_V2_FILTER_KIND.brightness,
    SIDE_V2_FILTER_KIND.dropShadow,
    SIDE_V2_FILTER_KIND.hueRotate,
  ]);
  assert.equal(filterSteps[0].value, 4);
  deepNear(filterSteps[1].value, 1.2, 'filter brightness');
  assert.equal(filterSteps[2].offsetX, 2);
  assert.equal(filterSteps[2].offsetY, 3);
  assert.equal(filterSteps[2].blur, 1);
  assert.ok(Math.abs(filterSteps[2].color[3] - 0.4) <= 1e-6);
  assert.equal(filterSteps[3].value, 45);
  const backdropSteps = filterA.side.backdropFilter.steps;
  assert.deepEqual(backdropSteps.map((step) => step.kind), [
    SIDE_V2_FILTER_KIND.blur,
    SIDE_V2_FILTER_KIND.saturate,
    SIDE_V2_FILTER_KIND.dropShadow,
  ]);
  assert.equal(backdropSteps[0].value, 8);
  deepNear(backdropSteps[1].value, 1.5, 'backdrop saturate');
  assert.equal(backdropSteps[2].offsetX, -1);
  assert.equal(backdropSteps[2].blur, 2);
  const filterUrl = decode('filter-url');
  assert.deepEqual(filterUrl.side.filter.steps.map((step) => step.kind), [SIDE_V2_FILTER_KIND.url, SIDE_V2_FILTER_KIND.blur]);
  assert.equal(filterUrl.side.filter.steps[0].resourceId, interner.resources.get('#f'));
  assert.equal(filterUrl.side.filter.steps[1].value, 2);
  assert.equal(decode('backdrop-none').side.backdropFilter, null);

  // animations / transitions
  const animA = decode('anim-a');
  const animEntries = animA.side.animations.entries;
  assert.equal(animEntries.length, 1);
  assert.equal(animEntries[0].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.animation);
  assert.equal(animEntries[0].keyframesRef, interner.keyframes.get('spin'));
  assert.equal(animEntries[0].duration, 2);
  deepNear(animEntries[0].delay, 0.5, 'anim-a.delay');
  assert.equal(animEntries[0].easingKind, SIDE_V2_EASING_KIND.keyword);
  assert.equal(animEntries[0].easingKeyword, SIDE_V2_EASING_KEYWORD.linear);
  assert.equal(animEntries[0].iterationKind, SIDE_V2_ITERATION_KIND.infinite);
  assert.equal(animEntries[0].iterationCount, 0);
  assert.equal(animEntries[0].direction, SIDE_V2_ANIMATION_DIRECTION.alternate);
  assert.equal(animEntries[0].fillMode, SIDE_V2_FILL_MODE.both);
  assert.equal(animEntries[0].playState, SIDE_V2_PLAY_STATE.running);
  const animB = decode('anim-b').side.animations.entries[0];
  assert.equal(animB.keyframesRef, interner.keyframes.get('pulse'));
  assert.equal(animB.duration, 1.5);
  deepNear(animB.delay, -0.2, 'anim-b.delay');
  assert.equal(animB.easingKind, SIDE_V2_EASING_KIND.cubicBezier);
  deepNear(animB.bezierX1, 0.4, 'anim-b.bezierX1');
  assert.equal(animB.bezierY1, 0);
  deepNear(animB.bezierX2, 0.2, 'anim-b.bezierX2');
  assert.equal(animB.bezierY2, 1);
  assert.equal(animB.iterationKind, SIDE_V2_ITERATION_KIND.finite);
  assert.equal(animB.iterationCount, 3);
  assert.equal(animB.direction, SIDE_V2_ANIMATION_DIRECTION.reverse);
  assert.equal(animB.fillMode, SIDE_V2_FILL_MODE.forwards);
  assert.equal(animB.playState, SIDE_V2_PLAY_STATE.paused);
  const animSteps = decode('anim-steps').side.animations.entries[0];
  assert.equal(animSteps.easingKind, SIDE_V2_EASING_KIND.steps);
  assert.equal(animSteps.stepsCount, 4);
  assert.equal(animSteps.stepsPosition, SIDE_V2_STEPS_POSITION.jumpEnd);
  assert.equal(animSteps.iterationCount, 2);
  const transEntries = decode('trans-a').side.animations.entries;
  assert.equal(transEntries.length, 2);
  assert.equal(transEntries[0].entryKind, SIDE_V2_ANIMATION_ENTRY_KIND.transition);
  assert.equal(transEntries[0].propertyId, interner.properties.get('opacity'));
  deepNear(transEntries[0].duration, 0.3, 'trans-a duration0');
  deepNear(transEntries[0].delay, 0.05, 'trans-a delay0');
  assert.equal(transEntries[0].easingKeyword, SIDE_V2_EASING_KEYWORD.easeIn);
  assert.equal(transEntries[1].propertyId, interner.properties.get('transform'));
  deepNear(transEntries[1].duration, 0.4, 'trans-a duration1');
  deepNear(transEntries[1].delay, 0.1, 'trans-a delay1');
  assert.equal(transEntries[1].easingKind, SIDE_V2_EASING_KIND.cubicBezier);

  // text extras / inheritance / fontFamily
  const textExtras = decode('text-extras');
  const te = textExtras.side.textExtras;
  assert.equal(te.hasTextStroke, true);
  assert.equal(te.textStrokeWidth, 2);
  assert.deepEqual(te.textStrokeColor, [1, 0, 0, 1]);
  assert.equal(te.fontVariantNumericMask, SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums | SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero);
  assert.equal(te.fontStyle, SIDE_V2_FONT_STYLE.italic);
  assert.equal(te.whiteSpace, STYLE_V2_ENUM.whiteSpace.nowrap);
  assert.equal(te.wordBreak, SIDE_V2_WORD_BREAK.breakAll);
  assert.equal(te.overflowWrap, SIDE_V2_OVERFLOW_WRAP.anywhere);
  assert.equal(te.fontFamilyId, interner.fontFamilies.get('"Test Font", monospace'));
  assert.equal(textExtras.enums.whiteSpace, STYLE_V2_ENUM.whiteSpace.nowrap);
  assert.equal(textExtras.enums.textAlign, STYLE_V2_ENUM.textAlign.left);
  const textInherit = decode('text-inherit');
  assert.equal(textInherit.sideRefs.textExtras, textExtras.sideRefs.textExtras, 'identical inherited textExtras row dedups');
  const wsBreak = decode('ws-break');
  assert.equal(wsBreak.enums.whiteSpace, STYLE_V2_ENUM.whiteSpace['break-spaces']);
  assert.equal(wsBreak.side.textExtras.whiteSpace, STYLE_V2_ENUM.whiteSpace['break-spaces']);
  const uaCode = decode('ua-code');
  assert.equal(uaCode.side.textExtras.fontFamilyId, interner.fontFamilies.get('monospace'));
  assert.equal(uaCode.sideRefs.images, 0);

  // tables
  const tableA = decode('table-a');
  const ts = tableA.side.tableStyles;
  assert.equal(ts.tableLayout, SIDE_V2_TABLE_LAYOUT.fixed);
  assert.equal(ts.borderCollapse, SIDE_V2_BORDER_COLLAPSE.collapse);
  assert.deepEqual(ts.borderSpacingX, { value: 4, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(ts.borderSpacingY, { value: 8, unit: SIDE_V2_UNIT.px });
  assert.equal(ts.borderSpacingCount, 2);
  assert.equal(ts.captionSide, SIDE_V2_CAPTION_SIDE.bottom);
  assert.equal(ts.emptyCells, SIDE_V2_EMPTY_CELLS.hide);
  assert.equal(tableA.enums.display, STYLE_V2_ENUM.display.table);
  const tableCell = decode('table-cell');
  assert.equal(tableCell.enums.display, STYLE_V2_ENUM.display['table-cell']);
  assert.equal(tableCell.side.tableStyles.borderCollapse, SIDE_V2_BORDER_COLLAPSE.collapse);
  assert.deepEqual(tableCell.side.tableStyles.borderSpacingX, { value: 4, unit: SIDE_V2_UNIT.px });
  assert.deepEqual(tableCell.side.tableStyles.borderSpacingY, { value: 8, unit: SIDE_V2_UNIT.px });
  assert.equal(tableCell.side.tableStyles.captionSide, SIDE_V2_CAPTION_SIDE.top);
  const tableB = decode('table-b');
  assert.equal(tableB.side.tableStyles.borderSpacingCount, 1);
  assert.deepEqual(tableB.side.tableStyles.borderSpacingX, { value: 1, unit: SIDE_V2_UNIT.em });
  assert.deepEqual(tableB.side.tableStyles.borderSpacingY, { value: 0, unit: 0 });

  // images / object-fit
  const objectA = decode('object-a');
  assert.equal(objectA.side.images.objectFit, SIDE_V2_OBJECT_FIT.cover);
  assert.deepEqual(objectA.side.images.objectPositionX, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 25 });
  assert.deepEqual(objectA.side.images.objectPositionY, { kind: 2, keyword: 0, unit: SIDE_V2_UNIT.percent, value: 75 });
  assert.equal(objectA.side.images.resourceId, interner.resources.get('https://example.com/pic.jpg'));
  assert.equal(objectA.side.backgroundLayers.layers[0].imageRef, objectA.sideRefs.images);
  const objectB = decode('object-b');
  assert.equal(objectB.side.images.resourceId, 0);
  assert.equal(objectB.side.images.objectFit, SIDE_V2_OBJECT_FIT.contain);
  assert.deepEqual(objectB.side.images.objectPositionX, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.center, unit: 0, value: 0 });
  assert.deepEqual(objectB.side.images.objectPositionY, { kind: 1, keyword: SIDE_V2_POSITION_KEYWORD.bottom, unit: 0, value: 0 });

  // plain elements have zero side refs and default words
  const plain = decode('plain');
  assert.deepEqual(plain.sideRefs, Object.fromEntries(SIDE_TABLE_KIND.map((kind) => [kind, 0])));
  assert.deepEqual(plain.side, {
    gradient: null,
    shadow: null,
    transform: null,
    clipShape: null,
    filter: null,
    backdropFilter: null,
    backgroundLayers: null,
    gridTracks: null,
    animations: null,
    textExtras: null,
    tableStyles: null,
    images: null,
  });
  assert.equal(plain.enums.display, STYLE_V2_ENUM.display.block);
  assert.equal(plain.enums.position, STYLE_V2_ENUM.position.static);
  assert.equal(plain.enums.boxSizing, STYLE_V2_ENUM.boxSizing['content-box']);
  assert.equal(plain.paint.borderStyleCode, 0);
});

test('M1468 emitted words, side tables and decode view contain zero strings / CSS text', () => {
  const { elements, records, context, decodedTables } = resolveCorpus();
  const seen = new Set();
  const walk = (value, path) => {
    if (typeof value === 'string') assert.fail(`string value found at ${path}: ${JSON.stringify(value)}`);
    if (value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (ArrayBuffer.isView(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (typeof value[i] !== 'number') assert.fail(`non-number typed array element at ${path}[${i}]`);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) walk(value[i], `${path}[${i}]`);
      return;
    }
    for (const key of Object.keys(value)) walk(value[key], `${path}.${key}`);
  };
  for (const node of elements) {
    const words = records.get(node);
    assert.equal(words.length, 128);
    assert.equal(Object.getOwnPropertyNames(words).length, 128, 'record has only 128 index properties');
    assert.equal(Object.getOwnPropertySymbols(words).length, 0);
    assert.equal('__airMathLengths' in words, false);
    walk(words, 'words');
    walk(decodeStyleRecordV2Fields(words, decodedTables), 'decoded');
  }
  walk(context.tables, 'tables');
  walk(decodedTables, 'decodedTables');
  const serialized = JSON.stringify({ tables: context.tables, decodedTables, views: elements.map((n) => decodeStyleRecordV2Fields(records.get(n), decodedTables)) });
  for (const forbidden of ['linear-gradient', 'radial-gradient', 'conic-gradient', 'rgba(', 'rgb(', 'calc(', 'translate(', 'rotate(', 'cubic-bezier', 'steps(', '__airMathLengths', 'https://', 'monospace']) {
    assert.equal(serialized.includes(forbidden), false, `artifacts must not contain CSS text "${forbidden}"`);
  }
  // legacy v1 record keeps the typed mathLengthDecomps side channel; neither
  // the v2 words nor the legacy record carry the banned hidden key
  const resolver2 = new StyleResolver();
  resolver2.setRules(RULES);
  const root2 = buildFixture();
  const res2 = resolver2.resolveTree(root2, { viewport: VP });
  const mathNode = collectElements(root2).find((n) => n.className === 'math-a');
  const legacyRec = res2.styles.get(mathNode);
  assert.equal('__airMathLengths' in legacyRec, false, 'legacy v1 record carries no hidden __airMathLengths key');
  const legacyMath = legacyRec.mathLengthDecomps;
  assert.ok(legacyMath && legacyMath.minWidth, 'legacy v1 record exposes typed mathLengthDecomps for constraint math');
  assert.equal(resolver2.getMathLengthDecomps(mathNode), legacyMath, 'resolver getter returns the same typed side data');
  assert.equal(EMIT_SRC_TEXT.includes('__airMathLengths'), false, 'emitter mentions no banned hidden key');
  assert.equal(/\brequire\s*\(/.test(EMIT_SRC_TEXT), false);
  assert.equal(/\bprocess\b/.test(EMIT_SRC_TEXT), false);
  assert.equal(EMIT_SRC_TEXT.includes('node:'), false, 'emitter must not import node: modules');
  assert.equal(EMIT_SRC_TEXT.includes('TextEncoder'), false);
  assert.equal(EMIT_SRC_TEXT.includes('TextDecoder'), false);
  assert.equal(/\bwindow\b/.test(EMIT_SRC_TEXT), false);
});

test('M1468 side-table binary roundtrip + determinism: encodeSideTablesV2/decodeSideTablesV2 preserve every decoded row', () => {
  const first = resolveCorpus();
  const bytesA = encodeSideTablesV2(first.context.tables);
  const bytesB = encodeSideTablesV2(first.context.tables, { canonical: true });
  assert.ok(bytesA instanceof Uint8Array);
  assert.ok(bytesB.length > 0);
  const decodedA = decodeSideTablesV2(bytesA);
  assert.deepEqual(decodedA, first.decodedTables);
  assert.deepEqual(decodedA, decodeSideTablesV2(encodeSideTablesV2(first.context.tables)));
  for (const node of first.elements) {
    const words = first.records.get(node);
    assert.deepEqual(
      decodeStyleRecordV2Fields(words, first.decodedTables),
      decodeStyleRecordV2Fields(words, decodedA),
    );
  }
  // Re-emitting the same corpus into a fresh context is byte-identical and record-identical.
  const second = resolveCorpus();
  assert.deepEqual(encodeSideTablesV2(second.context.tables), bytesA);
  for (let i = 0; i < first.elements.length; i += 1) {
    assert.deepEqual(second.records.get(second.elements[i]), first.records.get(first.elements[i]), `record ${i} determinism`);
  }
  // Shared context dedups: row counts are strictly smaller than per-element emissions for repeated shadows/textExtras.
  assert.ok(second.context.tables.shadows.length < second.elements.length * 2);
  assert.ok(second.context.tables.textExtras.length < second.elements.length);
  // Decode without side tables still exposes ids and layout words.
  const bare = decodeStyleRecordV2Fields(first.records.get(first.elements[0]));
  assert.equal(bare.side.backgroundLayers, null);
  assert.equal(typeof bare.sideRefs.gradients, 'number');
});

test('M1468 emitter module API: buildStyleRecordV2FromResolved + emitStyleRecordV2ForNode agree across contexts', () => {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  const root = buildFixture();
  const res = resolver.resolveTree(root, { viewport: VP });
  const elements = collectElements(root);
  const contextA = createStyleRecordV2EmitContext({ viewport: VP });
  const contextB = createStyleRecordV2EmitContext({ viewport: VP });
  const contextC = createStyleRecordV2EmitContext({ viewport: VP });
  for (const node of elements) {
    const viaMethod = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context: contextA });
    const viaModule = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context: contextB });
    assert.ok(viaMethod instanceof Uint32Array && viaModule instanceof Uint32Array);
    assert.deepEqual(viaModule, viaMethod, 'module emitter must be deterministic across independent contexts');
    // Direct buildStyleRecordV2FromResolved with the same resolved getter snapshot:
    const record = res.styles.get(node);
    const entry = resolver._lookupSideEntry(node, undefined);
    const handle = (slot) => readStyleU32(record, slot);
    const resolvedSnapshot = {
      record,
      computedBox: entry.computedBox,
      gridStyle: resolver.getGridStyle(node),
      tableStyle: resolver.getTableStyle(node),
      flexBasis: resolver.getFlexBasis(node),
      marginAuto: resolver.getMarginAuto(node),
      animationStyle: resolver.getAnimationStyle(node),
      backgroundLayers: resolver.getBackgroundLayers(node),
      styleShadows: resolver.getStyleShadows(node),
      transformRecord: handle(STYLE_U32.TRANSFORM_REF) !== AUX_NONE ? res.sideTables.transforms[handle(STYLE_U32.TRANSFORM_REF)] : null,
      gradient: handle(STYLE_U32.GRAD_REF) !== AUX_NONE ? res.sideTables.gradients[handle(STYLE_U32.GRAD_REF)] : null,
      image: handle(STYLE_U32.BG_IMAGE_RES_ID) !== AUX_NONE ? res.sideTables.images[handle(STYLE_U32.BG_IMAGE_RES_ID)] : null,
      fontFamily: handle(STYLE_U32.FONT_FAMILY_STR_ID) !== AUX_NONE ? res.sideTables.fontFamilies[handle(STYLE_U32.FONT_FAMILY_STR_ID)] : null,
      fontSize: entry.fontSize,
      rootFontSize: entry.rootFontSizeForChildren,
      background: {
        size: entry.effective.get('background-size') ?? null,
        position: entry.effective.get('background-position') ?? null,
        repeat: entry.effective.get('background-repeat') ?? null,
        clip: entry.effective.get('background-clip') ?? null,
        origin: entry.effective.get('background-origin') ?? null,
        attachment: entry.effective.get('background-attachment') ?? null,
      },
      textOverflow: entry.effective.get('text-overflow'),
      verticalAlign: entry.effective.get('vertical-align'),
      extrasRev2: {
        mixBlendMode: entry.effective.get('mix-blend-mode'),
        isolation: entry.effective.get('isolation'),
        textDecoration: entry.effective.get('text-decoration'),
        selectionStyle: false,
        textGradient: entry.effective.get('text-gradient'),
        radiusCorners: [
          entry.effective.get('border-top-left-radius'),
          entry.effective.get('border-top-right-radius'),
          entry.effective.get('border-bottom-right-radius'),
          entry.effective.get('border-bottom-left-radius'),
        ],
        outline: entry.effective.get('outline'),
        outlineStyle: entry.effective.get('outline-style'),
        outlineWidth: entry.effective.get('outline-width'),
      },
    };
    const direct = buildStyleRecordV2FromResolved(resolvedSnapshot, contextC);
    assert.deepEqual(direct, viaMethod, 'buildStyleRecordV2FromResolved must agree with emitStyleRecordV2ForNode');
  }
  assert.deepEqual(encodeSideTablesV2(contextC.tables), encodeSideTablesV2(contextA.tables), 'direct builder shares context rows identically');
  // buildStyleRecordV2FromResolved rejects non-snapshot inputs cleanly.
  assert.throws(() => buildStyleRecordV2FromResolved(null), TypeError);
  assert.throws(() => buildStyleRecordV2FromResolved({}), TypeError);
});

test('M1468 Rust typed_style_v2 cross-check: emitted word indices and semantics match style.rs', () => {
  const rustConst = new Map();
  for (const match of STYLE_RS_TEXT.matchAll(/pub\s+const\s+(TYPED_STYLE_WORD_[A-Z0-9_]+)\s*:\s*usize\s*=\s*(\d+)\s*;/g)) {
    rustConst.set(match[1], Number(match[2]));
  }
  assert.ok(rustConst.has('TYPED_STYLE_WORD_SCHEMA_REV'), 'style.rs must define typed_style_v2 word constants');
  // Layout words 0..85 (STYLE_V2_WORD) match the Rust constants 1:1 by name and index.
  for (const [key, index] of Object.entries(STYLE_V2_WORD)) {
    const rustName = `TYPED_STYLE_WORD_${key}`;
    assert.equal(rustConst.get(rustName), index, `STYLE_V2_WORD.${key} must equal ${rustName}`);
  }
  // Paint/font f32 words 89..106 emitted by the emitter match Rust constants.
  for (const [key, index] of Object.entries(STYLE_V2_PAINT_WORD)) {
    const rustName = `TYPED_STYLE_WORD_${key}`;
    assert.equal(rustConst.get(rustName), index, `STYLE_V2_PAINT_WORD.${key} must equal ${rustName}`);
  }
  // Reserved words 120..127 match Rust RESERVED_0..7.
  for (let i = 0; i < STYLE_V2_RESERVED_WORDS.length; i += 1) {
    assert.equal(rustConst.get(`TYPED_STYLE_WORD_RESERVED_${i}`), STYLE_V2_RESERVED_WORDS[i], `reserved word ${i}`);
    assert.equal(STYLE_V2_RESERVED_WORDS[i], 120 + i);
  }
  // Side refs 108..119 match the 12 Rust ref constants and SIDE_TABLE_REF_WORD.
  const refRustNames = {
    gradients: 'TYPED_STYLE_WORD_GRADIENT_REF',
    shadows: 'TYPED_STYLE_WORD_SHADOW_REF',
    transforms: 'TYPED_STYLE_WORD_TRANSFORM_REF',
    clipShapes: 'TYPED_STYLE_WORD_CLIP_SHAPE_REF',
    filters: 'TYPED_STYLE_WORD_FILTER_REF',
    backdropFilters: 'TYPED_STYLE_WORD_BACKDROP_FILTER_REF',
    backgroundLayers: 'TYPED_STYLE_WORD_BG_LAYERS_REF',
    gridTracks: 'TYPED_STYLE_WORD_GRID_TRACKS_REF',
    animations: 'TYPED_STYLE_WORD_ANIMATION_REF',
    textExtras: 'TYPED_STYLE_WORD_TEXT_STROKE_REF',
    tableStyles: 'TYPED_STYLE_WORD_TABLE_STYLE_REF',
    images: 'TYPED_STYLE_WORD_IMAGE_REF',
  };
  SIDE_TABLE_KIND.forEach((kind, i) => {
    assert.equal(SIDE_TABLE_REF_WORD[kind], 108 + i, `ref word ${kind}`);
    assert.equal(SIDE_TABLE_REF_WORD[kind], rustConst.get(refRustNames[kind]), `${kind} equals ${refRustNames[kind]}`);
  });
  const allocated = Object.values(STYLE_V2_SIDE_REF).filter((word) => word !== null);
  assert.deepEqual(allocated.sort((a, b) => a - b), [108, 109, 110, 111, 112, 113, 114]);

  // Rust LENGTH_SLOTS pairs unit_word + 1 == value_word and list the same 26 fields.
  const lengthSlotPairs = new Map();
  for (const match of STYLE_RS_TEXT.matchAll(/TypedLengthSlot\s*\{\s*unit_word:\s*(TYPED_STYLE_WORD_[A-Z0-9_]+)\s*,\s*value_word:\s*(TYPED_STYLE_WORD_[A-Z0-9_]+)\s*,/g)) {
    const unitWord = rustConst.get(match[1]);
    const valueWord = rustConst.get(match[2]);
    assert.equal(valueWord, unitWord + 1, `length pair ${match[1]}/${match[2]} must be adjacent`);
    lengthSlotPairs.set(match[1], match[2]);
  }
  assert.equal(lengthSlotPairs.size, 26, 'Rust TYPED_STYLE_LENGTH_SLOTS must hold 26 length slots');
  const jsLengthPairs = Object.entries(STYLE_V2_WORD).filter(([key]) => key.endsWith('_UNIT'));
  assert.equal(jsLengthPairs.length, 26);
  for (const [unitKey, unitIndex] of jsLengthPairs) {
    const valueKey = `${unitKey.slice(0, -'_UNIT'.length)}_VALUE`;
    assert.equal(STYLE_V2_WORD[valueKey], unitIndex + 1, `STYLE_V2_WORD ${unitKey}/${valueKey} adjacency`);
    assert.equal(lengthSlotPairs.get(`TYPED_STYLE_WORD_${unitKey}`), `TYPED_STYLE_WORD_${valueKey}`, `Rust length slot for ${unitKey}`);
  }

  // Rust F32 payload slots cover the 26 length values + scalars/order/aspect/line-height values.
  const f32ArrayStart = STYLE_RS_TEXT.indexOf('pub(crate) const TYPED_STYLE_F32_PAYLOAD_SLOTS');
  assert.ok(f32ArrayStart > 0, 'style.rs must declare TYPED_STYLE_F32_PAYLOAD_SLOTS');
  const f32ArrayEnd = STYLE_RS_TEXT.indexOf('];', f32ArrayStart);
  assert.ok(f32ArrayEnd > f32ArrayStart);
  const f32ArrayText = STYLE_RS_TEXT.slice(f32ArrayStart, f32ArrayEnd);
  const f32Slots = new Set();
  for (const match of f32ArrayText.matchAll(/\(TYPED_STYLE_WORD_([A-Z0-9_]+),\s*"[^"]+"\),/g)) {
    assert.ok(rustConst.has(`TYPED_STYLE_WORD_${match[1]}`), `f32 slot ${match[1]} is a declared word constant`);
    f32Slots.add(rustConst.get(`TYPED_STYLE_WORD_${match[1]}`));
  }
  assert.equal(f32Slots.size, 32, 'Rust TYPED_STYLE_F32_PAYLOAD_SLOTS must hold 32 slots');
  for (const [unitKey, unitIndex] of jsLengthPairs) {
    assert.ok(f32Slots.has(unitIndex + 1), `Rust f32 payload slot covers ${unitKey} value`);
  }
  for (const key of ['FLEX_GROW_VALUE', 'FLEX_SHRINK_VALUE', 'ASPECT_RATIO_VALUE', 'FONT_SIZE_VALUE', 'LINE_HEIGHT_VALUE', 'OPACITY_VALUE']) {
    assert.ok(f32Slots.has(STYLE_V2_WORD[key]), `Rust f32 payload slot covers ${key}`);
  }

  // The Rust decoder reads layout words 0..85 and never reads paint/ref/rev1 words for layout;
  // rev0 reserved 120..127 must be zero (rev1 keeps 126..127 zero; the emitted records are rev1).
  assert.ok(/pub fn style_from_typed_words/.test(STYLE_RS_TEXT));
  // M-PHASE-C：解码主体拆到 typed_style_builder，style_from_typed_words 为其薄封装；
  // 跨两函数截取，保持全部字段/token 覆盖断言强度不变。
  const builderStart = STYLE_RS_TEXT.indexOf('fn typed_style_builder');
  const styleFnStart = STYLE_RS_TEXT.indexOf('pub fn style_from_typed_words');
  const decoderStart = builderStart > 0 && styleFnStart > builderStart ? builderStart : styleFnStart;
  const decoderEnd = STYLE_RS_TEXT.indexOf('\n}\n', styleFnStart);
  assert.ok(decoderStart > 0 && styleFnStart > 0 && decoderEnd > styleFnStart);
  const decoderBody = STYLE_RS_TEXT.slice(decoderStart, decoderEnd);
  for (const token of [
    'TYPED_STYLE_WORD_SCHEMA_REV',
    'TYPED_STYLE_WORD_RESERVED_0..=TYPED_STYLE_WORD_RESERVED_7',
    'TYPED_STYLE_F32_PAYLOAD_SLOTS',
    'TYPED_STYLE_LENGTH_SLOTS',
    'TYPED_STYLE_WORD_DISPLAY',
    'TYPED_STYLE_WORD_POSITION',
    'TYPED_STYLE_WORD_BOX_SIZING',
    'TYPED_STYLE_WORD_OVERFLOW',
    'TYPED_STYLE_WORD_OVERFLOW_X',
    'TYPED_STYLE_WORD_OVERFLOW_Y',
    'TYPED_STYLE_WORD_FLEX_DIRECTION',
    'TYPED_STYLE_WORD_FLEX_WRAP',
    'TYPED_STYLE_WORD_FLEX_GROW_KIND',
    'TYPED_STYLE_WORD_FLEX_SHRINK_KIND',
    'TYPED_STYLE_WORD_JUSTIFY_CONTENT',
    'TYPED_STYLE_WORD_ALIGN_ITEMS',
    'TYPED_STYLE_WORD_ALIGN_SELF',
    'TYPED_STYLE_WORD_ALIGN_CONTENT',
    'TYPED_STYLE_WORD_JUSTIFY_ITEMS',
    'TYPED_STYLE_WORD_JUSTIFY_SELF',
    'TYPED_STYLE_WORD_FONT_SIZE_KIND',
    'TYPED_STYLE_WORD_TEXT_ALIGN',
    'TYPED_STYLE_WORD_WHITE_SPACE',
    'TYPED_STYLE_WORD_OPACITY_KIND',
    'TYPED_STYLE_WORD_VERTICAL_ALIGN',
    'decode_order',
    'decode_aspect_ratio',
    'decode_line_height',
    'decode_z_index',
  ]) {
    assert.ok(decoderBody.includes(token), `style_from_typed_words must reference ${token}`);
  }

  // Every emitted record: schema rev 1, rev1 words valid under the strict M136
  // grammar with the transforms-row derived flags, reserved 126..127 zero, and
  // all layout f32 payloads finite; a sample record's literal words equal the
  // Rust constant indices.
  const { elements, records, context } = resolveCorpus();
  const byClass = new Map(elements.map((node) => [node.className.split(/\s+/)[0], node]));
  for (const node of elements) {
    const words = records.get(node);
    // M369: a record using rev2 extras slots (words 126/127 non-zero) carries
    // schema rev 2; every other record stays byte-identical schema rev 1.
    const usesRev2 = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] !== 0 || words[STYLE_V2_REV2_WORD.EXTRAS_REF] !== 0;
    assert.equal(
      words[STYLE_V2_WORD.SCHEMA_REV],
      usesRev2 ? STYLE_RECORD_V2_SCHEMA_REV_V2 : STYLE_RECORD_V2_SCHEMA_REV_V1,
    );
    if (!usesRev2) {
      for (const word of STYLE_V2_REV1_RESERVED_WORDS) assert.equal(words[word], 0, `reserved word ${word}`);
    }
    const expectedFlags = expectedTransformPctFlagsFor(words, context.tables.transforms);
    assert.equal(words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], expectedFlags, 'transformPctFlags derives from transforms row');
    const decoded = decodeStyleRecordV2Strict(words, {
      expectedTransformPctFlags: expectedFlags,
      gradientRegistrySize: context.tables.gradients.length,
    });
    assert.equal(decoded.schemaRev, words[STYLE_V2_WORD.SCHEMA_REV]);
    assert.equal(words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0, 'fontChainId placeholder');
    for (const word of f32Slots) {
      assert.equal(Number.isFinite(words[word]), true, `layout f32 payload bits at word ${word}`);
    }
  }
  const marginAll = records.get(byClass.get('margin-all'));
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_DISPLAY')], STYLE_V2_ENUM.display.block);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_POSITION')], STYLE_V2_ENUM.position.relative);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_WIDTH_UNIT')], STYLE_V2_UNIT.px);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_WIDTH_VALUE')], 0x437a0000 /* 250.0f32 */);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_HEIGHT_UNIT')], STYLE_V2_UNIT.percent);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_MARGIN_TOP_VALUE')], 0x41200000 /* 10.0f32 */);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_Z_INDEX_KIND')], STYLE_V2_KIND.zIndex.integer);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_Z_INDEX_VALUE')], 7);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_OPACITY_KIND')], STYLE_V2_KIND.scalar.value);
  assert.equal(marginAll[rustConst.get('TYPED_STYLE_WORD_FONT_WEIGHT')], 0x44160000 /* 600.0f32 */);
  const autoMargin = records.get(byClass.get('auto-margin'));
  assert.equal(autoMargin[rustConst.get('TYPED_STYLE_WORD_MARGIN_LEFT_UNIT')], STYLE_V2_UNIT.autoKeyword);
  assert.equal(autoMargin[rustConst.get('TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT')], STYLE_V2_UNIT.autoKeyword);
  const gradLinear = records.get(byClass.get('grad-linear'));
  assert.notEqual(gradLinear[rustConst.get('TYPED_STYLE_WORD_GRADIENT_REF')], 0);
  assert.notEqual(gradLinear[rustConst.get('TYPED_STYLE_WORD_BG_LAYERS_REF')], 0);
  assert.equal(encodeStyleRecordV2({ display: 'block' })[108], 0, 'plain encoder keeps ref words zero');
});

test('M1468 manifest/emitter guard: encoder leaves paint/ref/reserved words untouched on its own', () => {
  // Guard that the pure JS layout encoder contract (paint/ref/reserved zero) is intact.
  const sample = encodeStyleRecordV2({ display: 'flex', width: 10 });
  for (let word = 86; word < 128; word += 1) assert.equal(sample[word], 0, `encodeStyleRecordV2 word ${word}`);
  // Emitter writes paint f32 at Rust-documented indices, fills the paint enum
  // words with legacy enum codes, emits the rev1 extension words from the
  // resolved values, and keeps rev1 reserved words 126..127 zero.
  const { elements, records } = resolveCorpus();
  const marginAll = records.get(elements.find((n) => n.className === 'margin-all'));
  assert.notEqual(marginAll[STYLE_V2_PAINT_WORD.COLOR_R], 0, 'paint color word is populated');
  assert.equal(marginAll[STYLE_V2_PAINT_WORD.BORDER_STYLE], BORDER_STYLE.SOLID);
  assert.equal(marginAll[STYLE_V2_PAINT_WORD.VISIBILITY], VISIBILITY.HIDDEN);
  assert.equal(marginAll[STYLE_V2_PAINT_WORD.POINTER_EVENTS], POINTER_EVENTS.NONE);
  assert.equal(marginAll[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM], TEXT_TRANSFORM.UPPERCASE);
  // margin-all declares a percentage border radius -> rev2 extras slot used;
  // its rev1 payload words 120..125 still carry the exact rev1 values.
  assert.equal(marginAll[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.notEqual(marginAll[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & (0xf << 11), 0, 'radiusPercent slot set');
  assert.equal(marginAll[STYLE_V2_REV2_WORD.EXTRAS_REF], 0);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.block);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 0);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0);
  assert.equal(marginAll[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0);
  // A rev1-only record keeps words 126..127 zero.
  const rev1Only = elements.map((n) => records.get(n)).find((w) => w[0] === STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.ok(rev1Only, 'corpus has at least one rev1 record');
  for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
    assert.equal(rev1Only[word], 0, `rev1 reserved word ${word} stays 0`);
  }
});

test('M1468 R1 regression: gradient at <position> keyword axis order and implicit radial circle shape (literal probes)', () => {
  const PERCENT = SIDE_V2_UNIT.percent;
  const PX = SIDE_V2_UNIT.px;
  const UNSET = SIDE_V2_UNIT.unset;
  const len = (value, unit) => ({ value, unit });
  const zero = () => len(0, UNSET);
  const center = (x, y) => ({ x, y });
  const pct = (value) => len(value, PERCENT);
  const px = (value) => len(value, PX);
  const RADIAL = SIDE_V2_GRADIENT_KIND.radial;
  const CONIC = SIDE_V2_GRADIENT_KIND.conic;
  const ELLIPSE = SIDE_V2_GRADIENT_SHAPE.ellipse;
  const CIRCLE = SIDE_V2_GRADIENT_SHAPE.circle;
  const NO_SHAPE = SIDE_V2_GRADIENT_SHAPE.unset;
  const EXPLICIT = SIDE_V2_GRADIENT_SIZE.explicit;
  const FARTHEST_CORNER = SIDE_V2_GRADIENT_SIZE.farthestCorner;
  const NO_SIZE = SIDE_V2_GRADIENT_SIZE.unset;
  const probes = [
    // P1-1: vertical keyword first must swap to x=right / y=top.
    ['radial-gradient(ellipse 100px 50px at top right, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: EXPLICIT,
      sizeX: px(100), sizeY: px(50), center: center(pct(100), pct(0)),
    }],
    ['radial-gradient(at bottom left, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(0), pct(100)),
    }],
    ['conic-gradient(at top right, red, blue)', {
      kind: CONIC, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: NO_SHAPE, sizeKind: NO_SIZE,
      sizeX: zero(), sizeY: zero(), center: center(pct(100), pct(0)),
    }],
    ['conic-gradient(at bottom left, red, blue)', {
      kind: CONIC, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: NO_SHAPE, sizeKind: NO_SIZE,
      sizeX: zero(), sizeY: zero(), center: center(pct(0), pct(100)),
    }],
    ['radial-gradient(at top center, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(50), pct(0)),
    }],
    ['radial-gradient(at bottom center, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(50), pct(100)),
    }],
    ['radial-gradient(circle 40px at top right, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: CIRCLE, sizeKind: EXPLICIT,
      sizeX: px(40), sizeY: zero(), center: center(pct(100), pct(0)),
    }],
    // P1-2: single <length> radial size with omitted ending-shape is a circle.
    ['radial-gradient(100px, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: CIRCLE, sizeKind: EXPLICIT,
      sizeX: px(100), sizeY: zero(), center: center(pct(50), pct(50)),
    }],
    // Single percentage and two lengths stay ellipse.
    ['radial-gradient(50%, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: EXPLICIT,
      sizeX: pct(50), sizeY: zero(), center: center(pct(50), pct(50)),
    }],
    ['radial-gradient(100px 50px, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: EXPLICIT,
      sizeX: px(100), sizeY: px(50), center: center(pct(50), pct(50)),
    }],
    // Coincidentally-correct forms stay correct; lone vertical keyword centers x.
    ['radial-gradient(at top, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(50), pct(0)),
    }],
    ['radial-gradient(at left bottom, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(0), pct(100)),
    }],
    ['radial-gradient(at right top, red, blue)', {
      kind: RADIAL, angle: { value: 0, unit: SIDE_V2_ANGLE_UNIT.unset }, shape: ELLIPSE, sizeKind: FARTHEST_CORNER,
      sizeX: zero(), sizeY: zero(), center: center(pct(100), pct(0)),
    }],
  ];
  for (const [css, expected] of probes) {
    const resolver = new StyleResolver();
    resolver.setRules([{ selector: '.probe', declarations: { 'background-image': css } }]);
    const node = el('div', { className: 'probe' });
    resolver.resolveTree(doc([node]), { viewport: VP });
    const context = createStyleRecordV2EmitContext({ viewport: VP });
    const words = emitStyleRecordV2ForNode(resolver, node, { viewport: VP, context });
    const decodedTables = decodeSideTablesV2(encodeSideTablesV2(context.tables));
    const view = decodeStyleRecordV2Fields(words, decodedTables);
    assert.ok(view.side.backgroundLayers, `${css}: backgroundLayers row`);
    const layer = view.side.backgroundLayers.layers[0];
    assert.equal(layer.kind, SIDE_V2_BG_LAYER_KIND.gradient, `${css}: gradient layer`);
    const row = decodedTables.gradients[layer.gradientRef - 1];
    assert.ok(row, `${css}: gradient row decoded from binary tables`);
    assert.equal(row.kind, expected.kind, `${css}: kind`);
    assert.deepEqual(row.angle, expected.angle, `${css}: angle`);
    assert.equal(row.shape, expected.shape, `${css}: shape`);
    assert.equal(row.sizeKind, expected.sizeKind, `${css}: sizeKind`);
    assert.deepEqual(row.sizeX, expected.sizeX, `${css}: sizeX`);
    assert.deepEqual(row.sizeY, expected.sizeY, `${css}: sizeY`);
    assert.deepEqual(row.center, expected.center, `${css}: center`);
  }
});
