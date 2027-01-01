/**
 * M201 HIT1 packer + parity scene builder for the audit-hit-kernel parity
 * harness. One declarative node spec produces:
 *   - the HIT1 u32-word blob consumed by the unified core `air_hit_*`
 *     namespace (`crates/audit-core/dist/audit_core.wasm`), and
 *   - a plain JS object tree driven through the production kernel adapter
 *     (`src/air-input/hit-core-adapter.mjs`).
 *
 * The spec targets computed-style semantics: a node with `style` gets a full
 * computed StyleRecord v2 row (defaults block/static/visible/auto/opacity 1)
 * and an equivalent explicit plain-object JS style; a node without `style`
 * gets no style row and `styleOf(node) === null`, so both sides inherit
 * ancestor pointer-events/visibility exactly like the kernel.
 *
 * M277 wire mirroring rules (the JS mirror must see the same values the kernel
 * decodes from HIT1):
 *   - f32-rounded wire values: boxes, clip, transform matrix/pct, baked shift,
 *     numeric/px/% origin tokens, opacity, radius (per-corner longhands);
 *   - probe points are f32-rounded (the wasm `air_hit_test(x, y)` ABI);
 *   - StyleRecord word 110 TRANSFORM_REF presence is modelled as an identity
 *     transform object on the plain-object style (stacking context without
 *     geometry, matching `readRecordStyleInfo` hasTransform);
 *   - layout `localMatrix` wins over `style.transform` in both the HIT1 row
 *     selection and the JS mirror (oracle `nodeOwnTransform` precedence);
 *   - unresolved origin tokens (em/rem/vw/vh/calc/wrong-axis/empty/non-finite)
 *     encode the kernel's unresolved unit 6, which resolves to the box center.
 */

import { readFileSync } from 'node:fs';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';

export const HIT1_MAGIC = 0x31544948;
export const HIT1_VERSION = 1;
export const HIT1_HEADER_WORDS = 16;
export const HIT1_NODE_STRIDE_U32 = 16;
export const HIT1_BOX_STRIDE_U32 = 16;
export const HIT1_STYLE_STRIDE_U32 = 128;
export const HIT1_TRANSFORM_STRIDE_U32 = 20;
export const HIT1_AUX_NONE = 0xffffffff;
export const HIT1_FLAG_HAS_TRANSFORMS = 1;

export const NODE_FLAG_HIDDEN_ATTR = 1 << 0;
export const NODE_FLAG_DISPLAY_NONE = 1 << 1;
export const NODE_FLAG_POSITION_FIXED = 1 << 2;
export const NODE_FLAG_POSITION_ABSOLUTE = 1 << 3;
export const NODE_FLAG_STACKING_ISOLATION = 1 << 4;
export const NODE_FLAG_STACKING_TRANSFORM = 1 << 5;
export const NODE_FLAG_HIDDEN_INPUT = 1 << 6;
export const NODE_FLAG_TEXT = 1 << 7;

export const STATUS_OK = 0;
export const STATUS_INVALID_HANDLE = 1;
export const STATUS_INVALID_ARGUMENT = 2;
export const STATUS_NO_SCENE = 3;
export const STATUS_NON_FINITE_POINT = 4;
export const STATUS_HIT1_BAD_MAGIC = 10;
export const STATUS_HIT1_BAD_VERSION = 11;
export const STATUS_HIT1_BAD_FLAGS = 12;
export const STATUS_HIT1_BAD_LAYOUT = 13;
export const STATUS_HIT1_OUT_OF_RANGE = 14;
export const STATUS_HIT1_BAD_ROW = 15;
export const STATUS_HIT1_NON_FINITE_GEOMETRY = 16;

const scratchF32 = new Float32Array(1);
const scratchU32 = new Uint32Array(scratchF32.buffer);

export function f32Bits(value) {
  scratchF32[0] = Math.fround(value);
  return scratchU32[0] >>> 0;
}

const DISPLAY_CODE = Object.freeze({
  none: 1,
  block: 2,
  inline: 3,
  'inline-block': 4,
  flex: 5,
  'inline-flex': 6,
  grid: 7,
  'inline-grid': 8,
  table: 9,
  'list-item': 10,
  contents: 11,
  'inline-table': 12,
  'table-cell': 13,
  'flow-root': 14,
});

const REV1_DISPLAY_OVERRIDE_CODE = Object.freeze({
  none: 1,
  block: 2,
  inline: 3,
  'inline-block': 4,
  flex: 5,
  'inline-flex': 6,
  grid: 7,
  'inline-grid': 8,
  table: 9,
  'inline-table': 10,
  'list-item': 11,
  contents: 12,
  'flow-root': 13,
  'table-row': 14,
  'table-row-group': 15,
  'table-header-group': 16,
  'table-footer-group': 17,
  'table-caption': 18,
  'table-column': 19,
  'table-column-group': 20,
  'table-cell': 21,
});

const POSITION_CODE = Object.freeze({
  static: 1,
  relative: 2,
  absolute: 3,
  fixed: 4,
  sticky: 5,
});

const OVERFLOW_CODE = Object.freeze({
  visible: 1,
  hidden: 2,
  scroll: 3,
  auto: 4,
  clip: 5,
});

const VISIBILITY_CODE = Object.freeze({ visible: 0, hidden: 1, collapse: 2 });
const POINTER_EVENTS_CODE = Object.freeze({ auto: 0, none: 1 });
const REV1_TEXT_OVERFLOW_CODE = Object.freeze({ clip: 1, ellipsis: 2 });

const ORIGIN_AXIS_NUMBER_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px|em|rem|vw|vh|%)?$/i;

function froundOriginToken(token) {
  if (typeof token === 'number') return Math.fround(token);
  if (typeof token !== 'string') return token;
  const t = token.trim().toLowerCase();
  const m = ORIGIN_AXIS_NUMBER_RE.exec(t);
  if (!m) return token;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit !== 'px' && unit !== '%') return token;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return token;
  const fv = Math.fround(v);
  if (!Number.isFinite(fv)) return token;
  return unit === '%' ? `${String(fv)}%` : String(fv);
}

/** Normalize a transform-origin token to `{ x, y }` (string/number values). */
export function normalizeOriginToken(raw) {
  const out = normalizeOriginTokenRaw(raw);
  return { x: froundOriginToken(out.x), y: froundOriginToken(out.y) };
}

function normalizeOriginTokenRaw(raw) {
  if (raw === null || raw === undefined) return { x: '50%', y: '50%' };
  if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return { x: '50%', y: '50%' };
    if (tokens.length === 1) {
      const low = tokens[0].toLowerCase();
      if (low === 'top' || low === 'bottom') return { x: '50%', y: tokens[0] };
      return { x: tokens[0], y: '50%' };
    }
    const first = tokens[0].toLowerCase();
    const second = tokens[1].toLowerCase();
    const isY = (t) => t === 'top' || t === 'bottom';
    const isX = (t) => t === 'left' || t === 'right';
    if ((isY(first) && !isY(second)) || (isX(second) && !isX(first))) {
      return { x: tokens[1], y: tokens[0] };
    }
    return { x: tokens[0], y: tokens[1] };
  }
  if (Array.isArray(raw)) {
    const x = raw.length > 0 ? raw[0] : '50%';
    const y = raw.length > 1 ? raw[1] : '50%';
    return { x, y };
  }
  if (typeof raw === 'number') return { x: raw, y: '50%' };
  if (typeof raw === 'object') {
    return {
      x: raw.x === undefined ? '50%' : raw.x,
      y: raw.y === undefined ? '50%' : raw.y,
    };
  }
  return { x: '50%', y: '50%' };
}

/** Encode one normalized origin axis token as the kernel `(unit, value)` pair. */
export function encodeOriginAxis(token, axis) {
  if (typeof token === 'number') {
    return Number.isFinite(token) ? { unit: 1, value: token } : { unit: 6, value: 0 };
  }
  if (typeof token !== 'string') return { unit: 6, value: 0 };
  const t = token.trim().toLowerCase();
  if (t === '') return { unit: 6, value: 0 };
  if (t === 'center') return { unit: 3, value: 0 };
  if (axis === 'x') {
    if (t === 'left') return { unit: 4, value: 0 };
    if (t === 'right') return { unit: 5, value: 0 };
  } else {
    if (t === 'top') return { unit: 4, value: 0 };
    if (t === 'bottom') return { unit: 5, value: 0 };
  }
  const m = ORIGIN_AXIS_NUMBER_RE.exec(t);
  if (!m) return { unit: 6, value: 0 };
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return { unit: 6, value: 0 };
  const unitText = m[2] ? m[2].toLowerCase() : 'px';
  if (unitText === 'px') return { unit: 1, value: v };
  if (unitText === '%') return { unit: 2, value: v };
  // em/rem/vw/vh: the hit oracle's parseCssTransformOrigin does not resolve
  // these tokens (null -> box center), so encode the unresolved unit.
  return { unit: 6, value: 0 };
}

function radiusWords(radius) {
  if (radius === undefined || radius === null) return [0, 0, 0, 0];
  if (typeof radius === 'number') return [radius, radius, radius, radius];
  if (Array.isArray(radius)) {
    if (radius.length !== 4) throw new Error('radius array must have 4 entries');
    return radius.slice();
  }
  throw new Error('radius must be a number or 4-number array');
}

/**
 * Encode a computed StyleRecord v2 row (rev0 or rev1) from a style spec.
 * Returns a Uint32Array(128).
 */
export function encodeStyleRow(spec) {
  const display = spec.display ?? 'block';
  const position = spec.position ?? 'static';
  const overflow = spec.overflow ?? 'visible';
  const visibility = spec.visibility ?? 'visible';
  const pointerEvents = spec.pointerEvents ?? 'auto';
  const opacity = spec.opacity ?? 1;
  const zIndex = spec.zIndex ?? 0;
  const rev1 = spec.rev1 ?? null;

  const fields = { display, position, overflow, opacity, zIndex };
  // Rev1 displayOverride supersedes display for layout-keyword words; the
  // base display word still has to be a valid code (encodeStyleRecordV2
  // emits it above).
  if (spec.overflowX !== undefined) fields.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) fields.overflowY = spec.overflowY;
  const row = encodeStyleRecordV2(fields);

  row[87] = VISIBILITY_CODE[visibility] >>> 0;
  row[88] = POINTER_EVENTS_CODE[pointerEvents] >>> 0;
  const radii = radiusWords(spec.radius);
  for (let i = 0; i < 4; i += 1) row[101 + i] = f32Bits(radii[i]);
  if (spec.transformRef !== undefined) row[110] = spec.transformRef >>> 0;

  if (rev1) {
    row[0] = 1;
    if (rev1.displayOverride !== undefined) {
      row[120] = REV1_DISPLAY_OVERRIDE_CODE[rev1.displayOverride] >>> 0;
    }
    if (rev1.textOverflow !== undefined) {
      row[121] = REV1_TEXT_OVERFLOW_CODE[rev1.textOverflow] >>> 0;
    }
    row[122] = (rev1.verticalAlignUnit ?? 0) >>> 0;
    row[123] = rev1.verticalAlignUnit
      ? f32Bits(rev1.verticalAlignValue ?? 0)
      : 0;
    row[124] = (rev1.fontChainId ?? 0) >>> 0;
    row[125] = (rev1.transformPctFlags ?? 0) >>> 0;
  }
  return row;
}

/** Encode one 20-u32 render-compatible transform row. */
export function encodeTransformRow(spec) {
  const row = new Uint32Array(HIT1_TRANSFORM_STRIDE_U32);
  const matrix = spec.matrix ?? [1, 0, 0, 1, 0, 0];
  const pctW = spec.pctW ?? [0, 0];
  const pctH = spec.pctH ?? [0, 0];
  for (let i = 0; i < 6; i += 1) row[i] = f32Bits(matrix[i]);
  row[6] = f32Bits(pctW[0]);
  row[7] = f32Bits(pctW[1]);
  row[8] = f32Bits(pctH[0]);
  row[9] = f32Bits(pctH[1]);
  let flags = 0;
  if (!spec.localMatrix) {
    flags |= 1;
    const origin = normalizeOriginToken(spec.origin);
    const ax = encodeOriginAxis(origin.x, 'x');
    const ay = encodeOriginAxis(origin.y, 'y');
    row[11] = ax.unit >>> 0;
    row[12] = f32Bits(ax.value);
    row[13] = ay.unit >>> 0;
    row[14] = f32Bits(ay.value);
  }
  if (spec.bakedShift) {
    flags |= 2;
    row[15] = f32Bits(spec.bakedShift[0]);
    row[16] = f32Bits(spec.bakedShift[1]);
  }
  row[10] = flags >>> 0;
  return row;
}

function buildJsStyle(spec) {
  // Rev1 displayOverride supersedes the base display word for hit semantics
  // (none/contents/flex...), so the oracle style carries the override keyword.
  const display = spec.rev1 && spec.rev1.displayOverride
    ? spec.rev1.displayOverride
    : (spec.display ?? 'block');
  const position = spec.position ?? 'static';
  const overflow = spec.overflow ?? 'visible';
  const visibility = spec.visibility ?? 'visible';
  const pointerEvents = spec.pointerEvents ?? 'auto';
  const js = {
    display,
    position,
    overflow,
    visibility,
    pointerEvents,
    zIndex: spec.zIndex ?? 0,
    // Mirror the HIT1 f32 wire word (encodeStyleRecordV2 rounds to f32).
    opacity: Math.fround(spec.opacity ?? 1),
  };
  if (spec.overflowX !== undefined) js.overflowX = spec.overflowX;
  if (spec.overflowY !== undefined) js.overflowY = spec.overflowY;
  if (spec.radius !== undefined && spec.radius !== null) {
    // Per-corner longhands with f32-rounded px values mirror the HIT1 row
    // words 101..104 (the oracle prefers the shorthand only when present).
    const radii = radiusWords(spec.radius).map((v) => Math.fround(v));
    js.borderTopLeftRadius = radii[0];
    js.borderTopRightRadius = radii[1];
    js.borderBottomRightRadius = radii[2];
    js.borderBottomLeftRadius = radii[3];
  }
  if (spec.isolation === true) js.isolation = 'isolate';
  if (spec.transformRef !== undefined) js.transformRef = spec.transformRef;
  // StyleRecord word 110 TRANSFORM_REF marker: a present ref forms a stacking
  // context (readRecordStyleInfo hasTransform). A plain-object oracle models
  // that with an identity transform object: context without geometry.
  if (!spec.transform) {
    const ref = (spec.transformRef >>> 0);
    if (spec.transformRef !== undefined && ref !== 0 && ref !== 0xffffffff) {
      js.transform = { matrix: [1, 0, 0, 1, 0, 0] };
    }
  }
  return js;
}

function boxToJsRect(box, shift) {
  const out = {
    x: Math.fround(box.x) - (shift ? shift[0] : 0),
    y: Math.fround(box.y) - (shift ? shift[1] : 0),
    width: Math.fround(box.w),
    height: Math.fround(box.h),
  };
  if (box.clip) {
    out.clipRect = {
      x: Math.fround(box.clip[0]),
      y: Math.fround(box.clip[1]),
      width: Math.fround(box.clip[2]),
      height: Math.fround(box.clip[3]),
    };
  }
  return out;
}

function transformSourceOf(spec) {
  // Mirror the JS oracle nodeOwnTransform precedence and the production
  // hit1-pack: a layout-provided localMatrix wins over the style transform.
  if (spec.localMatrix) return { kind: 'localMatrix', spec: spec.localMatrix };
  if (spec.style && spec.style.transform) return { kind: 'style', spec: spec.style.transform };
  return null;
}

function buildJsLayoutRaw(node) {
  const boxes = node.boxes ?? [];
  if (boxes.length === 0) return null;
  const src = transformSourceOf(node);
  const styleTransform = src && src.kind === 'style' ? src.spec : null;
  const shift = styleTransform && styleTransform.bakedShift
    ? styleTransform.bakedShift.map(Math.fround)
    : null;
  const lm = src && src.kind === 'localMatrix'
    ? {
      matrix: (src.spec.matrix ?? [1, 0, 0, 1, 0, 0]).map(Math.fround),
      pctW: (src.spec.pctW ?? [0, 0]).map(Math.fround),
      pctH: (src.spec.pctH ?? [0, 0]).map(Math.fround),
    }
    : null;
  if (boxes.length === 1) {
    const raw = boxToJsRect(boxes[0], shift);
    if (lm) raw.localMatrix = lm;
    return raw;
  }
  const list = boxes.map((b) => boxToJsRect(b, shift));
  if (lm) list[0].localMatrix = lm;
  return list;
}

/**
 * Build the JS scene mirroring the declarative node spec.
 * Returns `{ doc, layout, styleOf, getLayoutOf, nodeIndexOf, nodesById, nodeObjects }`.
 */
export function buildJsScene(specNodes) {
  const nodeIndexOf = new Map();
  const nodesById = new Map();
  const nodeObjects = [];
  const layout = new Map();
  const styles = new Map();

  for (let i = 0; i < specNodes.length; i += 1) {
    const spec = specNodes[i];
    const obj = {
      nodeType: spec.kind === 'text' ? 3
        : spec.kind === 'document' ? 9
          : spec.kind === 'comment' ? 8
            : 1,
      childNodes: [],
      parentNode: null,
    };
    if (spec.kind === 'element' || spec.kind === undefined) {
      const tag = spec.template ? 'template' : (spec.tag ?? (spec.hiddenInput ? 'input' : 'div'));
      obj._tagLower = tag;
      obj.tagName = tag.toUpperCase();
    }
    if (spec.kind === 'text') {
      obj.nodeValue = 'text';
    }
    if (spec.hiddenAttr) obj._hidden = true;
    if (spec.hiddenInput) obj._attrs = new Map([['type', 'hidden']]);

    const styleSpec = spec.style;
    let jsStyle = null;
    if (styleSpec) {
      jsStyle = buildJsStyle(styleSpec);
      if (styleSpec.transform) {
        const t = styleSpec.transform;
        jsStyle.transform = {
          matrix: (t.matrix ?? [1, 0, 0, 1, 0, 0]).map(Math.fround),
          pctW: (t.pctW ?? [0, 0]).map(Math.fround),
          pctH: (t.pctH ?? [0, 0]).map(Math.fround),
        };
        const origin = normalizeOriginToken(t.origin);
        jsStyle.transformOrigin = origin;
      }
      if (spec.displayNoneOverride || spec.template) jsStyle.display = 'none';
      if (spec.positionOverride === 'fixed') jsStyle.position = 'fixed';
      if (spec.positionOverride === 'absolute') jsStyle.position = 'absolute';
      styles.set(obj, jsStyle);
      obj.style = jsStyle;
    } else if (spec.displayNoneOverride || spec.template || spec.positionOverride) {
      // Node-level overrides without a computed style row: mirror them on
      // the JS plain object so both sides see the same pruning/position
      // semantics (display unspecified unless the override sets it).
      jsStyle = {};
      if (spec.displayNoneOverride || spec.template) jsStyle.display = 'none';
      if (spec.positionOverride === 'fixed') jsStyle.position = 'fixed';
      if (spec.positionOverride === 'absolute') jsStyle.position = 'absolute';
      styles.set(obj, jsStyle);
      obj.style = jsStyle;
    }

    const rawLayout = buildJsLayoutRaw(spec);
    if (rawLayout) {
      layout.set(obj, rawLayout);
      obj._layoutRect = () => rawLayout;
    }

    nodeIndexOf.set(obj, i);
    if (spec.id !== undefined) nodesById.set(spec.id, i);
    nodeObjects.push(obj);
  }

  // Link parent/children.
  const roots = [];
  for (let i = 0; i < specNodes.length; i += 1) {
    const spec = specNodes[i];
    const obj = nodeObjects[i];
    if (spec.parent === null || spec.parent === undefined) {
      roots.push(obj);
      continue;
    }
    const parentIdx = typeof spec.parent === 'number'
      ? spec.parent
      : nodesById.get(spec.parent);
    if (parentIdx === undefined) throw new Error(`unknown parent ${String(spec.parent)}`);
    const parentObj = nodeObjects[parentIdx];
    obj.parentNode = parentObj;
    parentObj.childNodes.push(obj);
  }

  let doc;
  if (roots.length === 1 && specNodes[nodeIndexOf.get(roots[0])].kind === 'document') {
    doc = roots[0];
  } else {
    doc = { nodeType: 9, childNodes: roots, parentNode: null };
    for (const root of roots) root.parentNode = doc;
  }

  return {
    doc,
    layout,
    styles,
    nodeIndexOf,
    nodesById,
    nodeObjects,
    getLayoutOf: (n) => layout.get(n) ?? null,
    styleOf: (n) => styles.get(n) ?? null,
  };
}

/**
 * Build a HIT1 u32-word blob from the declarative node spec.
 * Returns `{ words, offsets... }`.
 */
export function buildHit1(specNodes) {
  // Resolve parents.
  const idToIndex = new Map();
  for (let i = 0; i < specNodes.length; i += 1) {
    if (specNodes[i].id !== undefined) idToIndex.set(specNodes[i].id, i);
  }
  const parentIdx = specNodes.map((n) => {
    if (n.parent === null || n.parent === undefined) return -1;
    const idx = typeof n.parent === 'number' ? n.parent : idToIndex.get(n.parent);
    if (idx === undefined) throw new Error(`unknown parent ${String(n.parent)}`);
    return idx;
  });
  const childLists = specNodes.map(() => []);
  for (let i = 0; i < specNodes.length; i += 1) {
    if (parentIdx[i] >= 0) childLists[parentIdx[i]].push(i);
  }
  const children = [];
  const childStart = [];
  const childCount = [];
  for (let i = 0; i < specNodes.length; i += 1) {
    childStart.push(children.length);
    childCount.push(childLists[i].length);
    for (const c of childLists[i]) children.push(c);
  }

  const styleRows = [];
  const styleIndexByNode = [];
  for (let i = 0; i < specNodes.length; i += 1) {
    const spec = specNodes[i];
    if (spec.style) {
      styleIndexByNode.push(styleRows.length);
      styleRows.push(encodeStyleRow(spec.style));
    } else {
      styleIndexByNode.push(-1);
    }
  }

  const transformRows = [];
  const transformIndexByNode = [];
  for (let i = 0; i < specNodes.length; i += 1) {
    const spec = specNodes[i];
    const src = transformSourceOf(spec);
    if (src && src.kind === 'localMatrix') {
      transformIndexByNode.push(transformRows.length);
      transformRows.push(encodeTransformRow({
        matrix: src.spec.matrix,
        pctW: src.spec.pctW,
        pctH: src.spec.pctH,
        localMatrix: true,
      }));
    } else if (src && src.kind === 'style') {
      transformIndexByNode.push(transformRows.length);
      transformRows.push(encodeTransformRow({ ...src.spec, localMatrix: false }));
    } else {
      transformIndexByNode.push(-1);
    }
  }

  const boxRows = [];
  const boxStart = [];
  const boxCount = [];
  for (let i = 0; i < specNodes.length; i += 1) {
    const boxes = specNodes[i].boxes ?? [];
    boxStart.push(boxRows.length);
    boxCount.push(boxes.length);
    for (let k = 0; k < boxes.length; k += 1) {
      const b = boxes[k];
      const row = new Uint32Array(HIT1_BOX_STRIDE_U32);
      row[0] = i >>> 0;
      row[1] = k >>> 0;
      if (b.clip) row[2] = 1;
      row[4] = f32Bits(b.x);
      row[5] = f32Bits(b.y);
      row[6] = f32Bits(b.w);
      row[7] = f32Bits(b.h);
      if (b.clip) {
        row[8] = f32Bits(b.clip[0]);
        row[9] = f32Bits(b.clip[1]);
        row[10] = f32Bits(b.clip[2]);
        row[11] = f32Bits(b.clip[3]);
      }
      boxRows.push(row);
    }
  }

  const n = specNodes.length;
  const nodeOffset = HIT1_HEADER_WORDS;
  const childOffsetRaw = nodeOffset + n * HIT1_NODE_STRIDE_U32;
  const styleOffsetRaw = childOffsetRaw + children.length;
  const boxOffsetRaw = styleOffsetRaw + styleRows.length * HIT1_STYLE_STRIDE_U32;
  const transformOffsetRaw = boxOffsetRaw + boxRows.length * HIT1_BOX_STRIDE_U32;
  const total = transformOffsetRaw + transformRows.length * HIT1_TRANSFORM_STRIDE_U32;

  const childOffset = children.length === 0 ? 0 : childOffsetRaw;
  const styleOffset = styleRows.length === 0 ? 0 : styleOffsetRaw;
  const boxOffset = boxRows.length === 0 ? 0 : boxOffsetRaw;
  const transformOffset = transformRows.length === 0 ? 0 : transformOffsetRaw;

  const words = new Uint32Array(total);
  words[0] = HIT1_MAGIC;
  words[1] = HIT1_VERSION;
  words[2] = transformRows.length > 0 ? HIT1_FLAG_HAS_TRANSFORMS : 0;
  words[3] = total >>> 0;
  words[4] = n >>> 0;
  words[5] = nodeOffset;
  words[6] = children.length;
  words[7] = childOffset;
  words[8] = styleRows.length;
  words[9] = styleOffset;
  words[10] = boxRows.length;
  words[11] = boxOffset;
  words[12] = transformRows.length;
  words[13] = transformOffset;

  for (let i = 0; i < n; i += 1) {
    const spec = specNodes[i];
    const kind = spec.kind === 'text' ? 1
      : spec.kind === 'document' ? 2
        : spec.kind === 'comment' ? 3
          : 0;
    let flags = (spec.flags ?? 0) >>> 0;
    if (spec.hiddenAttr) flags |= NODE_FLAG_HIDDEN_ATTR;
    if (spec.hiddenInput) flags |= NODE_FLAG_HIDDEN_INPUT;
    if (spec.displayNoneOverride || spec.template) flags |= NODE_FLAG_DISPLAY_NONE;
    if (spec.positionOverride === 'fixed') flags |= NODE_FLAG_POSITION_FIXED;
    if (spec.positionOverride === 'absolute') flags |= NODE_FLAG_POSITION_ABSOLUTE;
    if (spec.style && spec.style.isolation === true) flags |= NODE_FLAG_STACKING_ISOLATION;
    if (spec.style && spec.style.transform) flags |= NODE_FLAG_STACKING_TRANSFORM;
    if (kind === 1) flags |= NODE_FLAG_TEXT;
    const base = nodeOffset + i * HIT1_NODE_STRIDE_U32;
    words[base] = parentIdx[i] >= 0 ? parentIdx[i] >>> 0 : 0xffffffff;
    words[base + 1] = childStart[i] >>> 0;
    words[base + 2] = childCount[i] >>> 0;
    words[base + 3] = (spec.nodeId ?? i) >>> 0;
    words[base + 4] = styleIndexByNode[i] >= 0 ? styleIndexByNode[i] >>> 0 : HIT1_AUX_NONE;
    words[base + 5] = boxStart[i] >>> 0;
    words[base + 6] = boxCount[i] >>> 0;
    words[base + 7] = kind >>> 0;
    words[base + 8] = flags >>> 0;
    words[base + 9] = transformIndexByNode[i] >= 0 ? transformIndexByNode[i] >>> 0 : HIT1_AUX_NONE;
  }
  for (let i = 0; i < children.length; i += 1) words[childOffsetRaw + i] = children[i];
  for (let i = 0; i < styleRows.length; i += 1) {
    words.set(styleRows[i], styleOffsetRaw + i * HIT1_STYLE_STRIDE_U32);
  }
  for (let i = 0; i < boxRows.length; i += 1) {
    words.set(boxRows[i], boxOffsetRaw + i * HIT1_BOX_STRIDE_U32);
  }
  for (let i = 0; i < transformRows.length; i += 1) {
    words.set(transformRows[i], transformOffsetRaw + i * HIT1_TRANSFORM_STRIDE_U32);
  }
  return {
    words,
    nodeOffset,
    childOffset,
    styleOffset,
    boxOffset,
    transformOffset,
    nodeCount: n,
    styleCount: styleRows.length,
    boxCount: boxRows.length,
    transformCount: transformRows.length,
  };
}

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
let parityCore = null;
function loadParityCore() {
  if (parityCore === null) {
    parityCore = loadCoreWasm({ bytes: readFileSync(WASM_URL), abi: 5 });
  }
  return parityCore;
}

/** Run the production kernel adapter at (x, y): single hit + path and collect list. */
export function oracleAt(jsScene, x, y) {
  const { doc, nodeIndexOf } = jsScene;
  // Mirror the wasm f32 point ABI so the kernel evaluates the same point.
  const px = Math.fround(x);
  const py = Math.fround(y);
  const adapter = createHitCoreAdapter({ core: loadParityCore() });
  try {
    const single = adapter.hitTestDocument({
      doc,
      x: px,
      y: py,
      getLayoutOf: jsScene.getLayoutOf,
      styleOf: jsScene.styleOf,
    });
    const singleResult = single
      ? {
        target: nodeIndexOf.get(single.target),
        path: single.path.map((n) => nodeIndexOf.get(n)),
      }
      : null;
    const collected = adapter.collectHitElementsAtPoint({
      doc,
      x: px,
      y: py,
      getLayoutOf: jsScene.getLayoutOf,
      styleOf: jsScene.styleOf,
    }).map((n) => nodeIndexOf.get(n));
    return { single: singleResult, collect: collected };
  } finally {
    adapter.dispose();
  }
}

/** Build both sides from one spec: `{ js, hit1 }`. */
export function buildParityScene(specNodes) {
  return { js: buildJsScene(specNodes), hit1: buildHit1(specNodes) };
}
