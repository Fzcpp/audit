import fs from 'node:fs';
import {
  createRustLayout,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url))));

const defaultLayoutEngine = createRustLayout();
export function layoutTree(root, options) {
  return defaultLayoutEngine.layoutTree(root, options);
}

export function createRawLayout(options = {}) {
  const rust = createRustLayout(options);
  return {
    ...rust,
    layoutTree(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions);
    },
    layoutPseudos(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).pseudos;
    },
    layoutSticky(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).sticky;
    },
  };
}
import {
  ALIGN,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POSITION,
  STYLE_U32,
  UNIT,
  WHITE_SPACE,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

const DISPLAY_NAMES = {
  none: DISPLAY.NONE,
  block: DISPLAY.BLOCK,
  inline: DISPLAY.INLINE,
  'inline-block': DISPLAY.INLINE_BLOCK,
  flex: DISPLAY.FLEX,
  'inline-flex': DISPLAY.INLINE_FLEX,
  grid: DISPLAY.GRID,
  'inline-grid': DISPLAY.INLINE_GRID,
  contents: DISPLAY.CONTENTS,
  table: DISPLAY.TABLE,
  'inline-table': DISPLAY.INLINE_TABLE,
  'table-row-group': DISPLAY.TABLE_ROW_GROUP,
  'table-header-group': DISPLAY.TABLE_HEADER_GROUP,
  'table-footer-group': DISPLAY.TABLE_FOOTER_GROUP,
  'table-row': DISPLAY.TABLE_ROW,
  'table-cell': DISPLAY.TABLE_CELL,
  'table-column-group': DISPLAY.TABLE_COLUMN_GROUP,
  'table-column': DISPLAY.TABLE_COLUMN,
  'table-caption': DISPLAY.TABLE_CAPTION,
};
const POSITION_NAMES = {
  static: POSITION.STATIC,
  relative: POSITION.RELATIVE,
  absolute: POSITION.ABSOLUTE,
  fixed: POSITION.FIXED,
  sticky: POSITION.STICKY,
};
const BOX_SIZING_NAMES = { 'content-box': BOX_SIZING.CONTENT_BOX, 'border-box': BOX_SIZING.BORDER_BOX };
const OVERFLOW_NAMES = {
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
};
const FLEX_DIR_NAMES = {
  row: FLEX_DIRECTION.ROW,
  'row-reverse': FLEX_DIRECTION.ROW_REVERSE,
  column: FLEX_DIRECTION.COLUMN,
  'column-reverse': FLEX_DIRECTION.COLUMN_REVERSE,
};
const FLEX_WRAP_NAMES = { nowrap: FLEX_WRAP.NOWRAP, wrap: FLEX_WRAP.WRAP, 'wrap-reverse': FLEX_WRAP.WRAP_REVERSE };
const ALIGN_NAMES = {
  stretch: ALIGN.STRETCH,
  'flex-start': ALIGN.FLEX_START,
  'flex-end': ALIGN.FLEX_END,
  center: ALIGN.CENTER,
  baseline: ALIGN.BASELINE,
  start: ALIGN.START,
  end: ALIGN.END,
  normal: ALIGN.NORMAL,
};
const JUSTIFY_NAMES = {
  'flex-start': JUSTIFY.FLEX_START,
  center: JUSTIFY.CENTER,
  'flex-end': JUSTIFY.FLEX_END,
  'space-between': JUSTIFY.SPACE_BETWEEN,
  'space-around': JUSTIFY.SPACE_AROUND,
  'space-evenly': JUSTIFY.SPACE_EVENLY,
  normal: JUSTIFY.NORMAL,
};
const WHITE_SPACE_NAMES = {
  normal: WHITE_SPACE.NORMAL,
  nowrap: WHITE_SPACE.NOWRAP,
  pre: WHITE_SPACE.PRE,
  'pre-wrap': WHITE_SPACE.PRE_WRAP,
  'pre-line': WHITE_SPACE.PRE_LINE,
};
const UNIT_NAMES = {
  px: UNIT.PX, '%': UNIT.PCT, pct: UNIT.PCT, auto: UNIT.AUTO, em: UNIT.EM,
  rem: UNIT.REM, vw: UNIT.VW, vh: UNIT.VH, none: UNIT.NONE,
};

export function parseLen(spec) {
  if (typeof spec === 'number') return { u: UNIT.PX, v: spec };
  if (typeof spec === 'string') {
    const s = spec.trim().toLowerCase();
    if (s === 'auto') return { u: UNIT.AUTO, v: 0 };
    if (s === 'none') return { u: UNIT.NONE, v: 0 };
    if (s.endsWith('%')) return { u: UNIT.PCT, v: Number(s.slice(0, -1)) };
    if (s.endsWith('px')) return { u: UNIT.PX, v: Number(s.slice(0, -2)) };
    return { u: UNIT.PX, v: Number(s) };
  }
  if (spec && typeof spec === 'object') {
    let u = spec.unit !== undefined ? spec.unit : spec.u;
    if (typeof u === 'string') u = UNIT_NAMES[u.trim().toLowerCase()];
    const v = spec.value !== undefined ? spec.value : spec.v;
    return { u: u === undefined ? UNIT.PX : u, v: Number(v) };
  }
  throw new TypeError('unsupported length spec');
}

function setLen(rec, key, spec) {
  const { u, v } = parseLen(spec);
  writeStyleU32(rec, STYLE_U32[`${key}_U`], u);
  writeStyleF32(rec, STYLE_U32[`${key}_U`] + 1, v);
}

const LEN_PROPS = {
  left: 'LEFT', top: 'TOP', right: 'RIGHT', bottom: 'BOTTOM',
  width: 'WIDTH', height: 'HEIGHT',
  minWidth: 'MIN_W', maxWidth: 'MAX_W', minHeight: 'MIN_H', maxHeight: 'MAX_H',
};
const F32_PROPS = {
  marginTop: 'MT', marginLeft: 'ML', marginRight: 'MR', marginBottom: 'MB',
  paddingTop: 'PT', paddingLeft: 'PL', paddingRight: 'PR', paddingBottom: 'PB',
  borderTop: 'BT', borderLeft: 'BL', borderRight: 'BR', borderBottom: 'BB',
  flexGrow: 'FLEX_GROW', flexShrink: 'FLEX_SHRINK',
  gapX: 'GAP_X', gapY: 'GAP_Y',
  fontSize: 'FONT_SIZE', lineHeight: 'LINE_HEIGHT',
  letterSpacing: 'LETTER_SPACING', fontWeight: 'FONT_WEIGHT', opacity: 'OPACITY',
};
const ENUM_PROPS = {
  display: ['DISPLAY', DISPLAY_NAMES],
  position: ['POSITION', POSITION_NAMES],
  boxSizing: ['BOX_SIZING', BOX_SIZING_NAMES],
  overflowX: ['OVERFLOW_X', OVERFLOW_NAMES],
  overflowY: ['OVERFLOW_Y', OVERFLOW_NAMES],
  flexDirection: ['FLEX_DIR', FLEX_DIR_NAMES],
  flexWrap: ['FLEX_WRAP', FLEX_WRAP_NAMES],
  alignItems: ['ALIGN_ITEMS', ALIGN_NAMES],
  justifyContent: ['JUSTIFY', JUSTIFY_NAMES],
  whiteSpace: ['WHITE_SPACE', WHITE_SPACE_NAMES],
};

const AUTO_MARGIN_KEYS = { marginTop: 'MT', marginLeft: 'ML', marginRight: 'MR', marginBottom: 'MB' };

export function makeStyle(spec = {}) {
  const rec = createStyleRecord();
  for (const [prop, key] of Object.entries(LEN_PROPS)) {
    if (spec[prop] !== undefined) setLen(rec, key, spec[prop]);
  }
  for (const [prop, key] of Object.entries(F32_PROPS)) {
    if (spec[prop] === undefined) continue;
    if (spec[prop] === 'auto' && AUTO_MARGIN_KEYS[prop]) {
      // M557: NaN in the margin float slot marks an auto margin.
      writeStyleF32(rec, STYLE_U32[key], NaN);
    } else {
      writeStyleF32(rec, STYLE_U32[key], spec[prop]);
    }
  }
  for (const [prop, [key, table]] of Object.entries(ENUM_PROPS)) {
    if (spec[prop] === undefined) continue;
    const value = typeof spec[prop] === 'string' ? table[spec[prop]] : spec[prop];
    if (value === undefined) throw new TypeError(`unknown enum value for ${prop}: ${spec[prop]}`);
    writeStyleU32(rec, STYLE_U32[key], value);
  }
  if (spec.padding !== undefined) {
    for (const k of ['PT', 'PL', 'PR', 'PB']) writeStyleF32(rec, STYLE_U32[k], spec.padding);
  }
  if (spec.margin !== undefined) {
    for (const k of ['MT', 'ML', 'MR', 'MB']) writeStyleF32(rec, STYLE_U32[k], spec.margin);
  }
  if (spec.border !== undefined) {
    for (const k of ['BT', 'BL', 'BR', 'BB']) writeStyleF32(rec, STYLE_U32[k], spec.border);
  }
  if (spec.overflow !== undefined) {
    const value = typeof spec.overflow === 'string' ? OVERFLOW_NAMES[spec.overflow] : spec.overflow;
    writeStyleU32(rec, STYLE_U32.OVERFLOW_X, value);
    writeStyleU32(rec, STYLE_U32.OVERFLOW_Y, value);
  }
  // M813: the 80-word record has no aspect-ratio slot; helpers keep the
  // declaration on the record object itself (read via aspectRatioOf).
  if (spec.aspectRatio !== undefined) rec.aspectRatio = spec.aspectRatio;
  return rec;
}

export function el(styleSpec, children = [], extra = {}) {
  const record = styleSpec && styleSpec.__record ? styleSpec.__record : makeStyle(styleSpec || {});
  return Object.assign({ tag: 'DIV', children, record }, extra);
}

export function text(value, styleSpec = {}) {
  return { type: 'text', text: value, record: makeStyle(styleSpec) };
}

export function getStyleRecord(node) {
  return node && node.record ? node.record : null;
}

export function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

export function charMeasurer(charWidth = 10, lineHeight = 20) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    return { width: input.text.length * charWidth, height: lineHeight };
  };
  fn.calls = calls;
  return fn;
}

export function assertClose(actual, expected, eps = 1e-9, message = '') {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${message || 'assertClose'}: expected ${expected}, got ${actual}`);
  }
}
