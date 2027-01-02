/**
 * Rust ABI v2 layout engine adapter (Phase C JS runtime hard cut).
 *
 * Runtime layout is driven exclusively through the committed
 * `crates/audit-core/dist/audit_core.wasm` unified core `air_layout_*` ABI v2
 * exports:
 *   - `air_layout_session_new` / `air_layout_session_free`
 *   - `air_layout_input_ensure_capacity` (shared `audit-arena` Layout slot:
 *     64-byte aligned capacity, 64 MiB fail-closed cap, pointer is the slot base)
 *   - `air_layout_stage_text_run` (UTF-8 text bytes + per-char advances + metrics)
 *   - `air_layout_set_tree` / `air_layout_set_tree_flat_styles` (9 node SoA columns +
 *     flat 128-word StyleRecord v2 table)
 *   - `air_layout_apply_delta` (incremental node / style / text-run updates over
 *     the persistent session; full `set_tree` stays the fallback baseline)
 *   - `air_layout_set_pseudo_specs` (before/after synthesized pseudo rows)
 *   - `air_layout_relayout` / `air_layout_relayout_viewport`
 *   - `air_layout_output_ptr/count` (136 B rows), `air_layout_lines_ptr/count` (40 B),
 *     `air_layout_sticky_ptr/count` (64 B), `air_layout_pseudo_ptr/count` (12 B)
 *
 * Public surface mirrors the previous `createJsLayout` backend consumed by
 * `engine.mjs` (`layoutTree`, `getStats`, `resetStats`) plus `dispose` and the
 * `lookupPseudoBox` helper imported by `air-assembly/pseudo-elements.mjs`.
 *
 * ABI input mapping (documented gaps, never silent):
 *   - Styles: a node's resolver-emitted 128-word StyleRecord v2
 *     (`node.styleRecordV2` or the `getStyleRecordV2(node, pseudo)` hook) is
 *     the canonical input; cells the record cannot carry yet (vertical-align /
 *     aspect-ratio / order / flex align) consult the side-channel hooks only
 *     while the corresponding word is unset. Typed StyleRecord v2 side tables
 *     are consumed through the canonical UST1 side-table stream
 *     (`air_layout_set_side_tables`): resolver-emitted rows are forwarded 1:1
 *     (ref words 110 transforms / 115 gridTracks / 117 textExtras / 118
 *     tableStyles, ...), hook-only rows are synthesized into the same stream,
 *     and rev1 words 120..125 carry display-override / text-overflow /
 *     numeric vertical-align / transform-pct flags.
 *     Text nodes inherit the parent element's resolved v2 words directly. Nodes
 *     without a valid 128-word StyleRecord v2 row (S6-5d: the 80-word
 *     StyleRecord v1 conversion path is retired) follow the documented v2-only
 *     default style (block flow) and never convert a v1 record. Every node gets
 *     its own style_id row.
 *   - Persistent session: repeated passes over an unchanged node/style/text-run
 *     count reuse the session and submit only changed node columns / styles /
 *     text runs via `air_layout_apply_delta`; node/style/text-run-count shrink
 *     and topology changes fall back to the full `air_layout_set_tree` path.
 *     The delta carries node patches including `parent_index` (reparent) and
 *     text-run count growth (new runs staged through `text_run_updates`). The
 *     delta relayout sends a minimal
 *     dirty-row list (changed rows only) and then proves bit-parity against the
 *     previous pass's raw consumer-visible output for every row outside the
 *     dirty ancestor closure; if a clean cached subtree drifted (the kernel's
 *     relative cache restore can differ by 1 ulp when a subtree moves), the
 *     bridge expands the dirty set to the moved subtrees and retries, and a
 *     remaining mismatch throws so the caller rebuilds through full `set_tree`.
 *     Global header / side-table changes and pseudo-active passes keep the
 *     all-rows dirty submission (full recompute on the delta path).
 *   - Text (M192 FontAsset path, default when FAF1 bytes are supplied): FAF1
 *     FontAssets from the assembly font engine (`getFontAssetSources()`) or a
 *     per-call `fontAssets` option are registered through
 *     `air_layout_register_font_asset` (ids 1..N, Header.font_asset_id = the
 *     primary/first asset). Each text run selects its asset by requested CSS
 *     family (family-bound entries first, then the primary/default asset) and
 *     is staged with `font_asset_id` + UTF-8 text only; the kernel's
 *     `font_run_bridge` computes advances, same-face kern, ascent/descent,
 *     natural line height and explicit line-height boxes from the FontChain
 *     (no JS per-char scaling / 0.5em / 1.2em / 0.8-0.2 strut heuristics).
 *     Runs whose asset cannot be resolved (no asset, family/glyph not covered,
 *     text-transform != none) use the `measureTextRun({ text, style, record })`
 *     fallback below, and a kernel font error retries the whole pass once on
 *     that fallback.
 *   - Text (measureTextRun fallback when no FontAsset is registered): each text
 *     node gets a staged text run built from the host
 *     `measureTextRun({ text, style, record })` hook: total width/height from
 *     the full run, per-code-point advances from single-char sentinel probes
 *     scaled to the measured run width, and metrics derived from the measured
 *     line height (ascent 0.8 / descent 0.2 / normal line height = measured
 *     height). No 0.5em guess is used when the hook exists.
 *   - Pseudo elements: `getPseudoStyle` / `getPseudoBox` / `getPseudoContent`
 *     are evaluated exactly like the previous engine's `readPseudoSpec`; each
 *     surviving `::before` / `::after` becomes a `set_pseudo_specs` descriptor
 *     (its own style row and optional text run). Output rows flagged pseudo are
 *     mapped back into `pseudos: Map<originNode, Map<'::before'|'::after', box>>`.
 *   - Sticky: the ABI sticky table (static border box, margins, insets, CB rect)
 *     is mapped back to the M845 side-band meta shape consumed by
 *     `air-web-boot/layout.mjs` / `air-runtime/runtime.mjs`.
 *     M448 `sticky-v1` (default-off kernel feature): `getStickyCapabilities()`
 *     feature-detects the 4 additive `air_layout_sticky_*` exports and
 *     `solveStickyDisplacements(rows)` re-solves the per-output-row displacement
 *     table `[node_row u32, dx f32, dy f32, flags u32]` (composed ancestor-or-self
 *     totals) without reflowing; a solver facade is attached to each result's
 *     `sticky` Map under `Symbol.for('air-layout.sticky-v1-solver')` so the
 *     runtime can prefer the kernel over the JS oracle.
 *   - Output columns not produced by ABI v2 are reconstructed or omitted:
 *     `clipRect` is recomputed from the ABI border boxes + overflow/border widths
 *     (same ancestor clipping semantics as the previous engine), `scrollWidth`
 *     is approximated from descendant extents for clipping containers.
 *
 * Wasm source injection: besides the unified core `crates/audit-core/dist/audit_core.wasm`
 * bytes/module/default loaders, hosts on the unified persistent core may pass
 * `layoutExports` / `layoutCore` / `exports` (an exports table, an Instance, or
 * a `{ exports, memory }` wrapper) plus an optional shared `memory` /
 * `sharedMemory` / `wasmMemory` option. Options that normalize to the same
 * exports table and shared memory object (for example an Instance forwarded
 * alongside its `.exports`, as wx-air-boot does) are one binding; differing
 * bindings or memories fail closed. Injected bindings fail closed on
 * missing/non-callable `air_layout_*` exports, invalid or conflicting memory,
 * unsupported `air_layout_abi_version`, and (when present) a malformed
 * `air_core_abi_version` / `air_core_capabilities` namespace contract
 * (layout capability bit required). Validation failures are cached and
 * reported by `getCapabilities()` (`available: false` plus `error`).
 *
 * M254 handoff (core ABI v5, `CAP_ARENA_HANDOFF` 0x1000): the unified-core
 * binding accepts `air_core_abi_version()` 5 only (S6-5d: ABI 1..4 acceptance
 * branches dropped; known capability mask `0x7ffffffe` matching `dist`);
 * `engine.getHandoffCapabilities()` reports the handoff surface,
 * `engine.publishSegments()` / `engine.segmentId(kind)` publish the 9 layout
 * output segments (kinds 3,4,5,6,8,9,10,11,12) and `layoutTree(root,
 * { handoff: { styleRowsSegmentId, styleUst1SegmentId?, publishSegments? } })`
 * consumes `STYLE_ROWS` via `air_layout_set_tree_from_segments` and
 * `STYLE_UST1` via `air_layout_set_side_tables_ust1_from_segment`, skipping
 * the JS UST1 wire encoder. Fail-closed: `AIR_LAYOUT_HANDOFF_UNAVAILABLE` on
 * non-v5 / capability-less cores, `AIR_LAYOUT_HANDOFF_REJECTED` on invalid /
 * stale / kind- or len-mismatched segments. The staged `air_layout_set_tree` +
 * `air_layout_set_side_tables` path stays the documented path without a
 * handoff option.
 *
 * M401 text-layout-v1 (TEXT-1 adapter): `engine.getTextLayoutCapabilities()`
 * feature-detects the 5 additive `air_layout_text_*` exports on the resolved
 * layout wasm (`crates/audit-layout-kernel`, default-off Cargo feature
 * `text-layout-v1 = ["abi-v2"]`, standalone-only — not in core_embed; the
 * committed 34-export dist reports `available: false`), and
 * `engine.createTextLayoutKernel({ fontAssetBytes, ... })` builds a kernel
 * facade over the same wasm exports/memory via `createTextLayoutKernel` from
 * `src/air-font/text-layout.mjs`. The JS text-layout oracle path stays the
 * default; kernel use is opt-in per facade.
 *
 * Pure JS + WebAssembly only: no Node built-ins, no host DOM globals, no
 * TextEncoder/TextDecoder, no dynamic code generation, LF endings.
 */

import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { resolveTransformPercentMatrix } from '../air-style/transform-percent.mjs';
import {
  resolveValueCoreAdapter,
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
} from '../air-style/value-core-adapter.mjs';
import {
  collectLayoutExtrasRow,
  encodeLayoutExtrasStream,
  LAYOUT_EXTRAS_STRIDE_U32,
} from '../air-assembly/layout-options.mjs';
import { encodeUst1 } from '../air-contracts/ust1-codec.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_REPEAT_KIND,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT as V2_SIDE_UNIT,
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  UNIT,
} from '../air-contracts/style-contract.mjs';
import {
  advanceForCodePoint,
  codePointInIntervals,
  decodeFontAsset,
  encodeFontAsset,
} from '../air-font/font-asset.mjs';
import {
  TEXT_LAYOUT_KERNEL_ABI,
  createTextLayoutKernel as createTextLayoutKernelAdapter,
  detectTextLayoutKernel,
} from '../air-font/text-layout.mjs';

export const RUST_LAYOUT_SOURCE = 'wasm';
export const RUST_LAYOUT_ENGINE_NAME = 'air-layout';

const V2_VERSION = 2;
// Unified persistent core contract (crates/audit-core, ADR-030 / ABI v5 §13):
// `air_core_abi_version() -> 5` only (S6-5d: the ABI 1..4 acceptance branches
// are retired), `air_core_capabilities() -> u32` bitmask with the layout
// namespace bit set (reserved bit 0 = 0; known bits 1..30 = 0x7ffffffe: v5
// adds bits 15..23 incl. bit 22 CAP_RENDER_FILTER_MATRIX 0x400000 and bit 23
// CAP_RENDER_BG_GEOMETRY 0x800000 plus bits 24 CAP_LAYOUT_STICKY_V1 0x1000000
// 25 CAP_STYLE_SELECTOR_QUERY 0x2000000, 26 CAP_RENDER_FILTER_STEP_MATRIX
// 0x4000000, 27 CAP_RENDER_BG_CONIC 0x8000000, 28 CAP_RENDER_GROUP_BOUNDS
// 0x10000000, 29 CAP_STYLE_VALUES_PARSE 0x20000000, 30 CAP_STYLE_INLINE_PARSE
// 0x40000000). Mirrors dist and
// src/air-kernel-core/capability-router.mjs.
const CORE_ABI_VERSIONS = Object.freeze([5]);
const CORE_ABI_V5 = 5;
const CORE_CAP_LAYOUT = 1 << 1;
const CORE_CAP_ARENA_HANDOFF = 1 << 12;
const CORE_KNOWN_MASK_V5 = 0x7ffffffe;
const CORE_ABI_EXPORT = 'air_core_abi_version';
const CORE_CAP_EXPORT = 'air_core_capabilities';
// air-layout ABI v3 handoff segment kinds (ABI §11.6).
const LAYOUT_SEGMENT_KIND = Object.freeze({
  ROWS: 3,
  LINES: 4,
  GLYPHS: 5,
  TEXT_OUT: 6,
  STICKY: 8,
  PSEUDO: 9,
  CLIP_WORDS: 10,
  TREE_LINKS: 11,
  CHILDREN: 12,
});
const LAYOUT_SEGMENT_EXPORTS = Object.freeze([
  'air_layout_publish_segments',
  'air_layout_segment_id',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_tree_from_segments',
]);
const LAYOUT_HANDOFF_ERROR_BASE = 44;
const LAYOUT_HANDOFF_SESSION_NOT_READY = 33;
const HEADER_FULL = 1;
const HEADER_INCREMENTAL = 2;
const HEADER_BYTES = 48;
// STYLE_V2_SIDE_REF ref words (see air-contracts/style-record-v2.mjs /
// style-side-tables-core.mjs SIDE_TABLE_REF_WORD): transforms 110, tableStyles 118.
const V2_TRANSFORM_REF_WORD = 110;
const V2_TABLE_STYLE_REF_WORD = 118;
const PATCH_DESC_BYTES = 52;
const DELTA_DESC_BYTES = 116;
// air-layout `air_layout_apply_delta` node patch field masks
// (crates/audit-layout-kernel/src/v2_abi.rs V2_ABI_PATCH_*).
const PATCH_PARENT_INDEX = 1 << 0;
const PATCH_STYLE_ID = 1 << 1;
const PATCH_FLAGS = 1 << 2;
const PATCH_TEXT_RUN_ID = 1 << 3;
const PATCH_INTRINSIC_W = 1 << 4;
const PATCH_INTRINSIC_H = 1 << 5;
const PATCH_COL_SPAN = 1 << 6;
const PATCH_ROW_SPAN = 1 << 7;
const PATCH_EXTERNAL_NODE_ID = 1 << 8;
const STYLE_WORDS = 128;
const STYLE_BYTES = 512;
const OUTPUT_STRIDE = 136;
const LINE_STRIDE = 40;
const STICKY_STRIDE = 64;
const PSEUDO_STRIDE = 12;
const TEXT_DESC_BYTES = 72;
const PSEUDO_DESC_BYTES = 32;
const NONE_TEXT_RUN = 0xffffffff;
const FONT_ASSET_NONE = 0xffffffff;
const NONE_EXTERNAL = 0xffffffff;
const F32_NAN_BITS = 0x7fc00000;

// M192: FontAsset kernel errors that fall back to the measureTextRun JS path
// (missing glyph / missing or undecodable asset / unsupported font-run spec).
const FONT_ASSET_FALLBACK_STATUSES = new Set([21, 22, 23, 24, 25, 26, 39]);

const FONT_FAMILY_KEY_MEMO = new Map();
function normalizeFontFamilyKey(value) {
  if (typeof value !== 'string') return '';
  const hit = FONT_FAMILY_KEY_MEMO.get(value);
  if (hit !== undefined) return hit;
  const key = value.trim().replace(/^['"]|['"]$/g, '').trim().toLowerCase();
  if (FONT_FAMILY_KEY_MEMO.size >= 256) FONT_FAMILY_KEY_MEMO.clear();
  FONT_FAMILY_KEY_MEMO.set(value, key);
  return key;
}

const FONT_ASSET_STYLE_ORDER = Object.freeze({
  normal: Object.freeze(['normal', 'oblique', 'italic']),
  italic: Object.freeze(['italic', 'oblique', 'normal']),
  oblique: Object.freeze(['oblique', 'italic', 'normal']),
});
const SIDE_V2_FONT_STYLE_NAMES = Object.freeze({ 1: 'normal', 2: 'italic', 3: 'oblique' });

function normalizeFontAssetWeight(value, fallback = 400) {
  const fb = typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 1 && fallback <= 1000
    ? fallback
    : 400;
  if (value === undefined || value === null || value === '') return fb;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal') return 400;
    if (text === 'bold') return 700;
    if (text === '') return fb;
    const first = text.split(/\s+/)[0];
    const n = Number(first);
    if (!Number.isFinite(n) || n < 1) return fb;
    return n > 1000 ? 1000 : n;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fb;
  return value > 1000 ? 1000 : value;
}

const PARSE_FONT_FAMILY_MEMO = new Map();
const FONT_STYLE_NORMALIZE_MEMO = new Map();
const OBLIQUE_ANGLE_RE = /^oblique\s+[+-]?\d+(?:\.\d+)?\s*deg$/;
const DEG_ANGLE_RE = /^[+-]?\d+(?:\.\d+)?\s*deg$/;
function normalizeFontAssetStyle(value) {
  if (typeof value !== 'string') return 'normal';
  const hit = FONT_STYLE_NORMALIZE_MEMO.get(value);
  if (hit !== undefined) return hit;
  const text = value.trim().toLowerCase();
  let out = 'normal';
  if (text === 'normal' || text === 'italic' || text === 'oblique') out = text;
  else if (OBLIQUE_ANGLE_RE.test(text) || DEG_ANGLE_RE.test(text)) out = 'oblique';
  if (FONT_STYLE_NORMALIZE_MEMO.size >= 128) FONT_STYLE_NORMALIZE_MEMO.clear();
  FONT_STYLE_NORMALIZE_MEMO.set(value, out);
  return out;
}

// CSS Fonts 4 weight buckets (mirrors air-font-stack weightPreferenceRank so 600 matches 700).
function fontAssetWeightPreferenceRank(weight, target) {
  if (target >= 400 && target <= 500) {
    if (weight >= target && weight <= 500) return weight - target;
    if (weight < target) return 2000 + (target - weight);
    return 4000 + (weight - 500);
  }
  if (target < 400) {
    if (weight <= target) return target - weight;
    return 2000 + (weight - target);
  }
  if (weight >= target) return weight - target;
  return 2000 + (target - weight);
}

function sortFontAssetFacesByMatch(list, targetWeight, targetStyle) {
  if (list.length <= 1) return list;
  const styleOrder = FONT_ASSET_STYLE_ORDER[normalizeFontAssetStyle(targetStyle)];
  return list.slice().sort((a, b) => {
    const sa = styleOrder.indexOf(a.style);
    const sb = styleOrder.indexOf(b.style);
    const ra = sa >= 0 ? sa : styleOrder.length;
    const rb = sb >= 0 ? sb : styleOrder.length;
    if (ra !== rb) return ra - rb;
    return fontAssetWeightPreferenceRank(a.weight, targetWeight)
      - fontAssetWeightPreferenceRank(b.weight, targetWeight);
  });
}

// Comma-separated CSS family list / array -> trimmed family names.
function parseFontFamilyNames(raw) {
  if (Array.isArray(raw)) {
    const names = [];
    for (let i = 0; i < raw.length; i += 1) {
      if (typeof raw[i] === 'string' && raw[i].trim() !== '') names.push(raw[i].trim());
    }
    return names;
  }
  if (typeof raw !== 'string') return [];
  const hit = PARSE_FONT_FAMILY_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const names = parseFontFamilyNamesString(raw);
  if (PARSE_FONT_FAMILY_MEMO.size >= 256) PARSE_FONT_FAMILY_MEMO.clear();
  PARSE_FONT_FAMILY_MEMO.set(raw, names);
  return names;
}

function parseFontFamilyNamesString(raw) {
  const names = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ',') {
      const trimmed = current.trim();
      if (trimmed) names.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const last = current.trim();
  if (last) names.push(last);
  return names;
}

const FONT_COVER_CACHE_LIMIT = 2048;
const fontCoverCaches = new WeakMap();

// Mirrors the Rust FontChain single-face coverage rule: an advance table entry
// plus, when coverage intervals are baked, membership in them.
function fontAssetCoversCodePoint(asset, cp) {
  if (!asset || !Number.isInteger(cp)) return false;
  const cps = asset.codePoints;
  const advances = asset.advances;
  const coverage = asset.coverageIntervals;
  let entry = (typeof asset === 'object' || typeof asset === 'function') ? fontCoverCaches.get(asset) : null;
  if (entry && entry.cps === cps && entry.advances === advances && entry.coverage === coverage
    && entry.cpsLen === (cps ? cps.length : -1) && entry.covLen === (coverage ? coverage.length : -1)) {
    const hit = entry.map.get(cp);
    if (hit !== undefined) return hit;
  } else {
    entry = {
      cps, advances, coverage,
      cpsLen: cps ? cps.length : -1,
      covLen: coverage ? coverage.length : -1,
      map: new Map(),
    };
    if (asset && (typeof asset === 'object' || typeof asset === 'function')) fontCoverCaches.set(asset, entry);
  }
  const advance = advanceForCodePoint(asset, cp);
  let covered = typeof advance === 'number' && Number.isFinite(advance);
  if (covered && Array.isArray(coverage) && coverage.length > 0 && !codePointInIntervals(coverage, cp)) {
    covered = false;
  }
  if (entry) {
    if (entry.map.size >= FONT_COVER_CACHE_LIMIT) entry.map.clear();
    entry.map.set(cp, covered);
  }
  return covered;
}

// Conservative coverage probe mirroring font_run_bridge whitespace handling:
// hard breaks never query the chain, tabs use the space advance, collapsed
// whitespace needs U+0020. Any uncovered code point -> JS measureTextRun path.
function fontAssetCoversText(asset, text, whiteSpaceKeyword) {
  if (!asset || typeof text !== 'string') return false;
  const kw = typeof whiteSpaceKeyword === 'string' ? whiteSpaceKeyword : 'normal';
  const preserveSpaces = kw === 'pre' || kw === 'pre-wrap' || kw === 'break-spaces';
  const preservesBreaks = preserveSpaces || kw === 'pre-line';
  let needSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const cp = text.codePointAt(i);
    if (cp > 0xffff) i += 1;
    if (cp === 0x0A || cp === 0x0D) {
      if (!preservesBreaks) needSpace = true;
      continue;
    }
    if (cp === 0x2028 || cp === 0x2029) continue;
    if (cp === 0x09) {
      // Pre/PreWrap tab = space advance * tab-size; other modes fold to space.
      needSpace = true;
      continue;
    }
    if (cp === 0x0B || cp === 0x0C || cp === 0x85) {
      if (preserveSpaces) continue;
      needSpace = true;
      continue;
    }
    if (!fontAssetCoversCodePoint(asset, cp)) return false;
  }
  if (needSpace && !fontAssetCoversCodePoint(asset, 0x20)) return false;
  return true;
}

const NODE_HAS_TEXT = 1 << 0;
const NODE_DISPLAY_NONE = 1 << 1;
const NODE_FIXED = 1 << 2;
const NODE_ABSOLUTE = 1 << 3;
const NODE_STICKY = 1 << 4;
const NODE_BUTTON_TAG = 1 << 7;
const NODE_TRANSFORM_CB = 1 << 8;
const NODE_REPLACED_INTRINSIC = 1 << 9;
const NODE_HAS_ORDER = 1 << 10;

const OUT_CLIPPED = 1 << 0;
const OUT_FIXED = 1 << 1;
const OUT_STICKY = 1 << 2;
const OUT_PSEUDO = 1 << 3;
const OUT_ELLIPSIS = 1 << 4;
const OUT_DISPLAY_NONE = 1 << 5;
const OUT_TRANSFORM_CB = 1 << 6;
const OUT_PCT_TRANSFORM = 1 << 7;
const OUT_HAS_BASELINE = 1 << 8;
const OUT_FIXED_CLIP_ESCAPED = 1 << 9;
const OUT_PSEUDO_BEFORE = 1 << 10;
const OUT_PSEUDO_AFTER = 1 << 11;

const STICKY_FLAG_IS_STICKY = 1 << 0;
const STICKY_FLAG_SHIFTED_X = 1 << 1;
const STICKY_FLAG_SHIFTED_Y = 1 << 2;
const STICKY_AUTO_INSET = -3.4028234663852886e38;

const OUT_OFF_RECT_BORDER = 8;
const OUT_OFF_RECT_CONTENT = 24;
const OUT_OFF_RECT_MARGIN = 40;
const OUT_OFF_CLIP_RECT = 56;
const OUT_OFF_TRANSFORM_RESOLVED = 72;
const OUT_OFF_BASELINE_Y = 96;
const OUT_OFF_LINE_START = 100;
const OUT_OFF_LINE_COUNT = 104;
const OUT_OFF_FLAGS_OUT = 116;
const OUT_OFF_STICKY_INDEX = 120;
const OUT_OFF_CLIP_RESOLVED = 128;
const OUT_OFF_EXTERNAL_NODE_ID = 132;

const LINE_OFF_NODE_ROW = 0;
const LINE_OFF_LINE_INDEX = 4;
const LINE_OFF_START_CHAR = 8;
const LINE_OFF_END_CHAR = 12;
const LINE_OFF_X = 16;
const LINE_OFF_Y = 20;
const LINE_OFF_W = 24;
const LINE_OFF_H = 28;
const LINE_OFF_BASELINE_Y = 32;
const LINE_OFF_FLAGS = 36;
const LINE_FLAG_ELLIPSIS = 1 << 2;

const PSEUDO_OFF_NODE_ROW = 0;
const PSEUDO_OFF_ORIGIN_ROW = 4;
const PSEUDO_OFF_KIND = 8;

const STICKY_OFF_NODE_INDEX = 0;
const STICKY_OFF_MARGIN_BOX = 4;
const STICKY_OFF_CONSTRAINT_CB = 20;
const STICKY_OFF_INSET_TOP = 36;
const STICKY_OFF_INSET_RIGHT = 40;
const STICKY_OFF_INSET_BOTTOM = 44;
const STICKY_OFF_INSET_LEFT = 48;
const STICKY_OFF_FLAGS = 52;
const STICKY_OFF_SUBTREE_END = 56;

// M423/M448: `sticky-v1` additive layout kernel slice (default-off feature).
// `air_layout_sticky_set_scroll` re-solves per-row sticky displacements
// without reflowing; the displacement table rows are
// `[node_row u32, dx f32, dy f32, flags u32]` (4 u32 words / 16 B).
const STICKY_V1_EXPORTS = Object.freeze([
  'air_layout_sticky_set_scroll',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
]);

const LAYOUT_SEGMENT_KIND_ENTRIES = Object.freeze([
  ['ROWS', 3, 'rowsId'],
  ['LINES', 4, 'linesId'],
  ['GLYPHS', 5, 'glyphsId'],
  ['TEXT_OUT', 6, 'textOutId'],
  ['STICKY', 8, 'stickyId'],
  ['PSEUDO', 9, 'pseudoId'],
  ['CLIP_WORDS', 10, 'clipWordsId'],
  ['TREE_LINKS', 11, 'treeLinksId'],
  ['CHILDREN', 12, 'childrenId'],
]);
const STICKY_SCROLL_STRIDE_WORDS = 8;
const STICKY_DISP_STRIDE_WORDS = 4;
// Shared with src/air-runtime/runtime.mjs via Symbol.for: the solver facade is
// attached as a non-enumerable property on each layout result's `sticky` Map
// so wrapped layout engines (engine.mjs forwards the same Map reference) keep
// carrying it to the runtime.
const STICKY_SOLVER_SYMBOL = Symbol.for('air-layout.sticky-v1-solver');

const REQUIRED_EXPORTS = Object.freeze([
  'memory',
  'air_layout_abi_version',
  'air_layout_session_new',
  'air_layout_session_free',
  'air_layout_input_capacity',
  'air_layout_input_ensure_capacity',
  'air_layout_stage_text_run',
  'air_layout_set_tree',
  'air_layout_relayout',
  'air_layout_relayout_viewport',
  'air_layout_output_ptr',
  'air_layout_output_count',
  'air_layout_lines_ptr',
  'air_layout_lines_count',
  'air_layout_sticky_ptr',
  'air_layout_sticky_count',
  'air_layout_pseudo_ptr',
  'air_layout_pseudo_count',
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
]);

const REQUIRED_FUNCTIONS = Object.freeze(REQUIRED_EXPORTS.filter((name) => name !== 'memory'));

const V2W = STYLE_V2_WORD;
const V2U = STYLE_V2_UNIT;

// ---------------------------------------------------------------------------
// Wasm exports resolution
// ---------------------------------------------------------------------------

let defaultWasmExports = null;
let defaultWasmSource = null;
let defaultWasmInstantiated = false;

/**
 * Register a process-wide default layout wasm exports object for hosts that
 * cannot pass it per-engine (pure Node test helpers). Production hosts pass
 * `layoutExports` / `layoutWasmBytes` / `layoutWasmModule` explicitly.
 */
export function setDefaultLayoutWasmExports(exportsObj) {
  defaultWasmExports = exportsObj && typeof exportsObj === 'object' ? exportsObj : null;
  defaultWasmInstantiated = Boolean(defaultWasmExports);
}

/**
 * Register process-wide default wasm bytes/module (instantiated lazily once on
 * first layout pass). Used by Node test helpers only.
 */
export function setDefaultLayoutWasmSource(source) {
  defaultWasmSource = source || null;
  defaultWasmExports = null;
  defaultWasmInstantiated = false;
}

export function clearDefaultLayoutWasmExports() {
  defaultWasmExports = null;
  defaultWasmSource = null;
  defaultWasmInstantiated = false;
}

export function hasDefaultLayoutWasmSource() {
  return Boolean(defaultWasmExports || defaultWasmSource);
}

function isObjectLike(value) {
  return Boolean(value && (typeof value === 'object' || typeof value === 'function'));
}

function isMemoryLike(memory) {
  return Boolean(memory && typeof memory === 'object'
    && memory.buffer && typeof memory.buffer.byteLength === 'number');
}

function looksLikeExports(obj) {
  return Boolean(obj && typeof obj === 'object'
    && typeof safeGet(obj, 'air_layout_session_new') === 'function'
    && typeof safeGet(obj, 'air_layout_set_tree') === 'function'
    && isMemoryLike(safeGet(obj, 'memory')));
}

function instantiateSync(bytes, WA) {
  if (!WA || typeof WA.Module !== 'function' || typeof WA.Instance !== 'function') return null;
  let mod = bytes;
  if (!(bytes instanceof WA.Module)) {
    try { mod = new WA.Module(bytes); } catch (_moduleError) { return null; }
  }
  try {
    const inst = new WA.Instance(mod, {});
    return inst && inst.exports ? inst.exports : null;
  } catch (_instanceError) {
    return null;
  }
}

// Inline layout engines use the unified core `crates/audit-core/dist/audit_core.wasm`.
// Hosts on the unified persistent core (crates/audit-core, ADR-030) may
// inject the core instance's layout-namespace exports plus the shared
// linear memory: a `{ exports, memory }` core/instance binding, a plain
// exports table, or an Instance, with an optional shared `memory` option
// (same option-naming groups as the render-plan kernel injection contract).
// The default unified-core bytes/module/default-source loader path is unchanged.
const CORE_INJECTION_KEYS = Object.freeze(['layoutCore', 'core', 'unifiedCore']);
const EXPORTS_INJECTION_KEYS = Object.freeze([
  'layoutExports',
  'wasmExports',
  'layoutWasmExports',
  'exports',
  'coreExports',
]);
const INSTANCE_INJECTION_KEYS = Object.freeze([
  'layoutInstance',
  'wasmInstance',
  'layoutWasmInstance',
  'instance',
]);
const MEMORY_INJECTION_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'layoutMemory',
  'coreMemory',
]);

function withResolvedMemory(exportsObj, memory) {
  if (!memory || safeGet(exportsObj, 'memory') === memory) return exportsObj;
  const bound = {};
  for (const key of Object.keys(exportsObj)) bound[key] = exportsObj[key];
  bound.memory = memory;
  return bound;
}

function extractInjectedBinding(value) {
  if (!isObjectLike(value)) return null;
  const directExports = safeGet(value, 'exports');
  const instance = safeGet(value, 'instance');
  let nested = null;
  if (directExports !== undefined && directExports !== null) {
    nested = directExports;
  } else if (instance && safeGet(instance, 'exports') !== undefined && safeGet(instance, 'exports') !== null) {
    nested = safeGet(instance, 'exports');
  }
  if (nested !== null) {
    if (!isObjectLike(nested)) return null;
    let capabilities = safeGet(value, 'capabilities');
    if (capabilities === undefined || capabilities === null) capabilities = safeGet(value, 'airCoreCapabilities');
    return {
      exports: nested,
      wrapperMemory: safeGet(value, 'memory'),
      capabilities,
      wrapper: true,
    };
  }
  return { exports: value, wrapperMemory: undefined, capabilities: undefined, wrapper: false };
}

function resolveInjectedMemory(options, candidates) {
  const entries = [];
  const push = (source, value) => {
    if (value !== undefined && value !== null) entries.push({ source, value });
  };
  if (candidates.length > 0) push('exports.memory', safeGet(candidates[0].candidate.exports, 'memory'));
  let wrapperMemorySeen = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const wrapperMemory = candidates[i].candidate.wrapperMemory;
    if (wrapperMemory === undefined || wrapperMemory === null) continue;
    push(wrapperMemorySeen ? `injected.${candidates[i].key}.memory` : 'injected.memory', wrapperMemory);
    wrapperMemorySeen = true;
  }
  for (let i = 0; i < MEMORY_INJECTION_KEYS.length; i += 1) {
    const key = MEMORY_INJECTION_KEYS[i];
    push(`options.${key}`, options[key]);
  }
  const seen = new Set();
  let chosen = null;
  let chosenSource = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (isObjectLike(entry.value)) {
      if (seen.has(entry.value)) continue;
      seen.add(entry.value);
    }
    if (!isMemoryLike(entry.value)) {
      return {
        memory: null,
        provided: true,
        error: new RustLayoutError(
          `rust-layout: injected memory from ${entry.source} is not a WebAssembly.Memory-like object with a buffer`,
          'AIR_LAYOUT_MEMORY_INVALID',
          { stage: 'init', source: entry.source },
        ),
      };
    }
    if (chosen === null) {
      chosen = entry.value;
      chosenSource = entry.source;
    } else {
      return {
        memory: null,
        provided: true,
        error: new RustLayoutError(
          `rust-layout: conflicting shared memories injected (${chosenSource} vs ${entry.source})`,
          'AIR_LAYOUT_MEMORY_CONFLICT',
          { stage: 'init', sources: [chosenSource, entry.source] },
        ),
      };
    }
  }
  return { memory: chosen, provided: entries.length > 0, source: chosenSource, error: null };
}

function resolveInjectedBinding(options) {
  const sourceGroups = [
    { label: 'core', keys: CORE_INJECTION_KEYS },
    { label: 'exports', keys: EXPORTS_INJECTION_KEYS },
    { label: 'instance', keys: INSTANCE_INJECTION_KEYS },
  ];
  // Normalize every injection option to its exports table before comparing:
  // hosts such as wx-air-boot legitimately forward both an Instance and its
  // `.exports` (layoutExports + layoutInstance / layoutWasmInstance). Aliases
  // that normalize to the same exports object (and the same shared memory)
  // are one binding; only differing bindings or memories fail closed.
  const entries = [];
  for (let g = 0; g < sourceGroups.length; g += 1) {
    const group = sourceGroups[g];
    for (let i = 0; i < group.keys.length; i += 1) {
      const key = group.keys[i];
      const value = options[key];
      if (value !== undefined && value !== null) entries.push({ key, group: group.label, value });
    }
  }
  const hasMemoryOption = MEMORY_INJECTION_KEYS.some((name) => options[name] !== undefined && options[name] !== null);
  if (entries.length === 0 && !hasMemoryOption) return null;
  if (entries.length === 0) {
    const memoryOnly = resolveInjectedMemory(options, []);
    if (memoryOnly.error) return { binding: null, error: memoryOnly.error };
    const missing = missingExports(memoryOnly.memory ? { memory: memoryOnly.memory } : {});
    return {
      binding: null,
      error: new RustLayoutError(
        `rust-layout: shared memory was injected without layout wasm exports (missing: ${missing.join(', ')})`,
        'AIR_LAYOUT_WASM_INCOMPLETE',
        { stage: 'init', missing },
      ),
    };
  }
  const candidates = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const candidate = extractInjectedBinding(entry.value);
    if (!candidate) {
      return {
        binding: null,
        error: new RustLayoutError(
          `rust-layout: ${entry.key} is not an exports table, wasm instance, or { exports, memory } binding`,
          'AIR_LAYOUT_WASM_INCOMPLETE',
          { stage: 'init', missing: REQUIRED_EXPORTS.slice(), source: entry.key },
        ),
      };
    }
    candidates.push({ key: entry.key, group: entry.group, candidate });
  }
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].candidate.exports !== primary.candidate.exports) {
      const conflict = entries.map((entry) => entry.key);
      return {
        binding: null,
        error: new RustLayoutError(
          `rust-layout: options provide conflicting wasm injection bindings (${conflict.join(', ')})`,
          'AIR_LAYOUT_INJECTION_CONFLICT',
          { stage: 'init', conflict },
        ),
      };
    }
  }
  const key = primary.key;
  const memoryResult = resolveInjectedMemory(options, candidates);
  if (memoryResult.error) return { binding: null, error: memoryResult.error };
  const memory = memoryResult.memory;
  const exportsObj = primary.candidate.exports;
  const bound = memory ? withResolvedMemory(exportsObj, memory) : exportsObj;
  const missing = missingExports(bound);
  if (missing.length > 0) {
    return {
      binding: null,
      error: new RustLayoutError(
        `rust-layout: wasm module is missing ABI v2 exports: ${missing.join(', ')}`,
        'AIR_LAYOUT_WASM_INCOMPLETE',
        { stage: 'init', missing, source: key },
      ),
    };
  }
  const wrapperCapabilities = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const caps = candidates[i].candidate.capabilities;
    if (caps !== undefined && caps !== null) wrapperCapabilities.push(caps);
  }
  return {
    binding: {
      api: bound,
      memory,
      injected: true,
      wrapperCapabilities: wrapperCapabilities.length > 0 ? wrapperCapabilities : undefined,
      source: key,
    },
    error: null,
  };
}

function resolveWasmBinding(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const injected = resolveInjectedBinding(opts);
  if (injected) return injected;
  const WA = opts.WebAssemblyModule
    || opts.webAssemblyModule
    || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
  const candidates = [
    opts.layoutWasmModule,
    opts.wasmModule,
    opts.layoutWasmBytes,
    opts.wasmBytes,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (!cand) continue;
    if (WA && typeof WA.Module === 'function' && cand instanceof WA.Module) {
      const ex = instantiateSync(cand, WA);
      if (looksLikeExports(ex)) {
        return {
          binding: { api: ex, memory: ex.memory, injected: false, wrapperCapabilities: undefined, source: 'bytes' },
          error: null,
        };
      }
      continue;
    }
    if (cand instanceof ArrayBuffer || ArrayBuffer.isView(cand) || Array.isArray(cand)) {
      const ex = instantiateSync(cand, WA);
      if (looksLikeExports(ex)) {
        return {
          binding: { api: ex, memory: ex.memory, injected: false, wrapperCapabilities: undefined, source: 'bytes' },
          error: null,
        };
      }
    }
  }
  if (looksLikeExports(defaultWasmExports)) {
    return {
      binding: { api: defaultWasmExports, memory: defaultWasmExports.memory, injected: false, wrapperCapabilities: undefined, source: 'default' },
      error: null,
    };
  }
  if (defaultWasmSource && !defaultWasmInstantiated) {
    defaultWasmInstantiated = true;
    const ex = instantiateSync(defaultWasmSource, WA);
    if (looksLikeExports(ex)) {
      defaultWasmExports = ex;
      return {
        binding: { api: ex, memory: ex.memory, injected: false, wrapperCapabilities: undefined, source: 'default' },
        error: null,
      };
    }
  }
  return { binding: null, error: null };
}

function missingExports(exportsObj) {
  if (!isObjectLike(exportsObj)) return REQUIRED_EXPORTS.slice();
  const missing = [];
  if (!isMemoryLike(safeGet(exportsObj, 'memory'))) missing.push('memory');
  for (let i = 0; i < REQUIRED_FUNCTIONS.length; i += 1) {
    if (typeof safeGet(exportsObj, REQUIRED_FUNCTIONS[i]) !== 'function') missing.push(REQUIRED_FUNCTIONS[i]);
  }
  return missing;
}

// M448: `sticky-v1` additive exports (default-off layout kernel feature).
function missingStickyV1Exports(api) {
  if (!isObjectLike(api)) return STICKY_V1_EXPORTS.slice();
  const missing = [];
  for (let i = 0; i < STICKY_V1_EXPORTS.length; i += 1) {
    if (typeof safeGet(api, STICKY_V1_EXPORTS[i]) !== 'function') missing.push(STICKY_V1_EXPORTS[i]);
  }
  return missing;
}

function hasAllStickyV1Exports(api) {
  if (!isObjectLike(api)) return false;
  for (let i = 0; i < STICKY_V1_EXPORTS.length; i += 1) {
    if (typeof safeGet(api, STICKY_V1_EXPORTS[i]) !== 'function') return false;
  }
  return true;
}

// M448: normalize one per-row scroll/viewport entry. Missing fields default to
// zero; explicit non-finite / negative-viewport values are passed through so
// the kernel rejects them (status 36, atomic keep-old) instead of guessing.
function stickyScrollEntryOf(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawScrollX = src.scrollX !== undefined ? src.scrollX : src.scrollLeft;
  const rawScrollY = src.scrollY !== undefined ? src.scrollY : src.scrollTop;
  const rawViewW = src.viewW !== undefined ? src.viewW : src.viewWidth;
  const rawViewH = src.viewH !== undefined ? src.viewH : src.viewHeight;
  return {
    scrollX: rawScrollX === undefined || rawScrollX === null ? 0 : Number(rawScrollX),
    scrollY: rawScrollY === undefined || rawScrollY === null ? 0 : Number(rawScrollY),
    viewX: src.viewX === undefined || src.viewX === null ? 0 : Number(src.viewX),
    viewY: src.viewY === undefined || src.viewY === null ? 0 : Number(src.viewY),
    viewW: rawViewW === undefined || rawViewW === null ? 0 : Number(rawViewW),
    viewH: rawViewH === undefined || rawViewH === null ? 0 : Number(rawViewH),
  };
}

// Stage the layout input scratch arena through the shared `audit-arena`
// Layout slot and fail closed unless the reported capacity covers every
// requested byte before any write. `air_layout_input_ensure_capacity` returns
// 0 above the 64 MiB arena cap; `air_layout_input_capacity` reports the
// 64-byte-aligned slot capacity. Growth may relocate the slot and detach old
// views, so callers rebuild DataView/Uint8Array from the latest
// `api.memory.buffer` after this call.
function stageInputArena(api, requestedBytes) {
  const requested = Math.max(0, Math.floor(Number(requestedBytes) || 0));
  let basePtr = 0;
  try {
    basePtr = api.air_layout_input_ensure_capacity(requestedBytes) >>> 0;
  } catch (err) {
    throw new RustLayoutError(
      `rust-layout: air_layout_input_ensure_capacity threw: ${err && err.message ? err.message : String(err)}`,
      'AIR_LAYOUT_INPUT_CAPACITY',
      { stage: 'arena', requested, cause: err },
    );
  }
  if (!basePtr) {
    throw new RustLayoutError(
      'rust-layout: air_layout_input_ensure_capacity failed',
      'AIR_LAYOUT_INPUT_CAPACITY',
      { stage: 'arena', requested },
    );
  }
  let capacity = 0;
  try {
    capacity = api.air_layout_input_capacity() >>> 0;
  } catch (err) {
    throw new RustLayoutError(
      `rust-layout: air_layout_input_capacity threw: ${err && err.message ? err.message : String(err)}`,
      'AIR_LAYOUT_INPUT_CAPACITY',
      { stage: 'arena', requested, cause: err },
    );
  }
  if (capacity < requested) {
    throw new RustLayoutError(
      `rust-layout: layout input arena capacity ${capacity} is below requested ${requested} bytes`,
      'AIR_LAYOUT_INPUT_CAPACITY',
      { stage: 'arena', requested, capacity },
    );
  }
  return basePtr;
}

function checkLayoutAbiVersion(exportsObj) {
  let version;
  try {
    version = exportsObj.air_layout_abi_version();
  } catch (err) {
    throw new RustLayoutError(
      `rust-layout: air_layout_abi_version threw: ${err && err.message ? err.message : String(err)}`,
      'AIR_LAYOUT_ABI_VERSION',
      { stage: 'init', cause: err },
    );
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || (version >>> 0) !== V2_VERSION) {
    throw new RustLayoutError(
      `rust-layout: unsupported air_layout ABI version ${String(version)} (expected ${V2_VERSION})`,
      'AIR_LAYOUT_ABI_VERSION',
      { stage: 'init', expected: V2_VERSION, actual: version },
    );
  }
}

function validateCapabilityMask(raw, source) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) {
    throw new RustLayoutError(
      `rust-layout: ${source} returned an invalid air_core capability mask ${String(raw)}`,
      'AIR_LAYOUT_CAPABILITY_INVALID',
      { stage: 'init', source },
    );
  }
  const mask = raw >>> 0;
  if ((mask & 1) !== 0) {
    throw new RustLayoutError(
      `rust-layout: ${source} sets reserved air_core capability bit 0 (mask ${mask})`,
      'AIR_LAYOUT_CAPABILITY_INVALID',
      { stage: 'init', source, mask },
    );
  }
  const unknown = (mask & ~CORE_KNOWN_MASK_V5) >>> 0;
  if (unknown !== 0) {
    throw new RustLayoutError(
      `rust-layout: ${source} carries unknown air_core capability bits (mask ${mask})`,
      'AIR_LAYOUT_CAPABILITY_INVALID',
      { stage: 'init', source, mask, unknownBits: unknown },
    );
  }
  if ((mask & CORE_CAP_LAYOUT) === 0) {
    throw new RustLayoutError(
      `rust-layout: ${source} does not advertise the layout namespace capability (mask ${mask}, need bit ${CORE_CAP_LAYOUT})`,
      'AIR_LAYOUT_CAPABILITY_MISSING',
      { stage: 'init', source, mask },
    );
  }
  return mask;
}

function readWrapperCapabilityMask(value) {
  if (typeof value === 'number') return value;
  if (isObjectLike(value)) {
    const mask = safeGet(value, 'mask');
    if (typeof mask === 'number') return mask;
  }
  return value;
}

function validateUnifiedCoreBinding(exportsObj, wrapperCapabilities) {
  const coreAbi = safeGet(exportsObj, CORE_ABI_EXPORT);
  const coreCaps = safeGet(exportsObj, CORE_CAP_EXPORT);
  const hasAbi = coreAbi !== undefined;
  const hasCaps = coreCaps !== undefined;
  let exportMask = null;
  if (hasAbi || hasCaps) {
    if (!hasAbi || !hasCaps) {
      const missing = !hasAbi ? CORE_ABI_EXPORT : CORE_CAP_EXPORT;
      throw new RustLayoutError(
        `rust-layout: unified core exports are incomplete (missing ${missing})`,
        'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE',
        { stage: 'init', missing },
      );
    }
    if (typeof coreAbi !== 'function') {
      throw new RustLayoutError(
        `rust-layout: unified core export ${CORE_ABI_EXPORT} is not a function`,
        'AIR_LAYOUT_CAPABILITY_INVALID',
        { stage: 'init', source: CORE_ABI_EXPORT },
      );
    }
    if (typeof coreCaps !== 'function') {
      throw new RustLayoutError(
        `rust-layout: unified core export ${CORE_CAP_EXPORT} is not a function`,
        'AIR_LAYOUT_CAPABILITY_INVALID',
        { stage: 'init', source: CORE_CAP_EXPORT },
      );
    }
    let coreVersion;
    try {
      coreVersion = coreAbi();
    } catch (err) {
      throw new RustLayoutError(
        `rust-layout: ${CORE_ABI_EXPORT} threw: ${err && err.message ? err.message : String(err)}`,
        'AIR_LAYOUT_CORE_ABI_VERSION',
        { stage: 'init', cause: err },
      );
    }
    if (typeof coreVersion !== 'number' || !Number.isInteger(coreVersion)
      || CORE_ABI_VERSIONS.indexOf(coreVersion >>> 0) === -1) {
      throw new RustLayoutError(
        `rust-layout: unsupported air_core ABI version ${String(coreVersion)} (expected ${CORE_ABI_VERSIONS.join(' or ')})`,
        'AIR_LAYOUT_CORE_ABI_VERSION',
        { stage: 'init', expected: CORE_ABI_V5, supported: CORE_ABI_VERSIONS, actual: coreVersion },
      );
    }
    let rawMask;
    try {
      rawMask = coreCaps();
    } catch (err) {
      throw new RustLayoutError(
        `rust-layout: ${CORE_CAP_EXPORT} threw: ${err && err.message ? err.message : String(err)}`,
        'AIR_LAYOUT_CAPABILITY_INVALID',
        { stage: 'init', source: CORE_CAP_EXPORT, cause: err },
      );
    }
    exportMask = validateCapabilityMask(rawMask, CORE_CAP_EXPORT);
  }
  let wrapperMask = null;
  const wrapperValues = Array.isArray(wrapperCapabilities)
    ? wrapperCapabilities
    : (wrapperCapabilities === undefined || wrapperCapabilities === null ? [] : [wrapperCapabilities]);
  for (let i = 0; i < wrapperValues.length; i += 1) {
    const mask = validateCapabilityMask(readWrapperCapabilityMask(wrapperValues[i]), 'capabilities');
    if (wrapperMask === null) {
      wrapperMask = mask;
    } else if (wrapperMask !== mask) {
      throw new RustLayoutError(
        `rust-layout: injected capabilities masks disagree (${wrapperMask} vs ${mask})`,
        'AIR_LAYOUT_CAPABILITY_INVALID',
        { stage: 'init', expected: wrapperMask, actual: mask },
      );
    }
  }
  if (exportMask !== null && wrapperMask !== null && exportMask !== wrapperMask) {
    throw new RustLayoutError(
      `rust-layout: injected capabilities mask ${wrapperMask} disagrees with ${CORE_CAP_EXPORT}() mask ${exportMask}`,
      'AIR_LAYOUT_CAPABILITY_INVALID',
      { stage: 'init', expected: exportMask, actual: wrapperMask },
    );
  }
  return exportMask !== null ? exportMask : wrapperMask;
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

const f32Buf = new ArrayBuffer(4);
const f32View = new Float32Array(f32Buf);
const u32View = new Uint32Array(f32Buf);

function f32Bits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  f32View[0] = value;
  return u32View[0] >>> 0;
}

function bitsF32(bits) {
  u32View[0] = bits >>> 0;
  const v = f32View[0];
  return Number.isFinite(v) ? v : NaN;
}

function safeGet(obj, key) {
  try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
}

function isTextLike(node) {
  if (!node || typeof node !== 'object') return false;
  if (typeof node.nodeType === 'number') return node.nodeType === 3;
  if (node.type === 'text' || node.type === '#text') return true;
  if (typeof node.text === 'string') {
    const kids = node.childNodes !== undefined ? node.childNodes : node.children;
    return !(kids && typeof kids.length === 'number' && kids.length > 0);
  }
  return false;
}

function childListOf(node) {
  if (!node || typeof node !== 'object') return null;
  const list = node.childNodes !== undefined ? node.childNodes : node.children;
  return list && typeof list.length === 'number' ? list : null;
}

function nodeTextOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (isTextLike(node)) {
    if (typeof node.text === 'string') return node.text;
    if (typeof node.textContent === 'string') return node.textContent;
    if (typeof node.data === 'string') return node.data;
    if (typeof node.nodeValue === 'string') return node.nodeValue;
    return '';
  }
  if (typeof node.text === 'string') return node.text;
  return '';
}

function isStyleRecordLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
  if (ArrayBuffer.isView(value)) return true;
  const bufIsAB = value.buffer instanceof ArrayBuffer
    || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
  if (bufIsAB && (!value.u32 || !value.f32)) return true;
  return !!value.f32 && !!value.u32 && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
}

// StyleRecord v2 schema revs (M112/M136/M369 contract, mirrored by the Rust
// layout kernel `typed_style_rev1_fields` / `typed_style_builder` and
// `decodeStyleRecordV2Strict`):
// word 0 is the schema rev. Rev 0 keeps words 120..127 zero. Rev 1 enables
// words 120..125 — displayOverride (0 unset, 1..21 = SIDE_DISPLAY_*),
// textOverflow (0 unset, 1 clip, 2 ellipsis), verticalAlign unit
// (0 none, 1 px, 2 %, 3 em, 4 rem, 5 vw, 6 vh) + f32-bits value, fontChainId
// (any u32; wording/registry bounds are not the bridge's to judge), and
// transformPctFlags (subset of mask 0b1111) — while words 126..127 stay
// reserved zero. Rev 2 (M369 W3.5 S4b) keeps the exact rev 1 payload in
// words 120..125 and packs the extras-only payload in words 126/127:
// word 126 extrasFlags (rev 2 known mask 0xfffff, bits 20..31 zero; mixBlendMode
// 0..16, isolation 0..1, outlineStyle 0..9) and word 127 textGradientRef
// (presence bit 10 must equal `word 127 != 0`). Rev 3 (M441) reuses the rev 2
// payload and assigns word 126 bit 20 to `background-clip: text` (known mask
// 0x1fffff; bits 21..31 zero). Any other rev, or a rev1/rev2/rev3 word outside
// its grammar, is rejected fail-closed (null): the 80-word StyleRecord v1
// conversion path is retired (S6-5d), so a rejected record feeds the v2-only
// default style instead of being converted.
const V2_SCHEMA_REV_V1 = 1;
const V2_SCHEMA_REV_V2 = 2;
const V2_SCHEMA_REV_V3 = 3;
const V2_REV1_DISPLAY_OVERRIDE_MAX = 21;
const V2_REV1_TEXT_OVERFLOW_ELLIPSIS = 2;
const V2_REV1_VERTICAL_ALIGN_UNIT_MAX = 6;
const V2_REV1_TRANSFORM_PCT_MASK = 0xf;
const V2_REV2_EXTRAS_KNOWN_MASK = 0xfffff;
const V2_REV3_EXTRAS_KNOWN_MASK = 0x1fffff;
const V2_REV2_MIX_BLEND_MAX = 16;
const V2_REV2_ISOLATION_MAX = 1;
const V2_REV2_OUTLINE_STYLE_MAX = 9;
const V2_REV2_TEXT_GRADIENT_BIT = 1 << 10;
function v2Rev1PayloadValid(words) {
  const displayOverride = words[120] >>> 0;
  if (displayOverride > V2_REV1_DISPLAY_OVERRIDE_MAX) return false;
  if ((words[121] >>> 0) > V2_REV1_TEXT_OVERFLOW_ELLIPSIS) return false;
  const verticalAlignUnit = words[122] >>> 0;
  if (verticalAlignUnit > V2_REV1_VERTICAL_ALIGN_UNIT_MAX) return false;
  const verticalAlignValueBits = words[123] >>> 0;
  if (verticalAlignUnit === 0) {
    if (verticalAlignValueBits !== 0) return false;
  } else if (!Number.isFinite(bitsF32(verticalAlignValueBits))) {
    return false;
  }
  if ((words[125] >>> 0) & ~V2_REV1_TRANSFORM_PCT_MASK) return false;
  return true;
}
function v2Rev2ExtrasValid(words, knownMask = V2_REV2_EXTRAS_KNOWN_MASK) {
  const flags = words[126] >>> 0;
  if ((flags & ~knownMask) !== 0) return false;
  if ((flags & 0x1f) > V2_REV2_MIX_BLEND_MAX) return false;
  if (((flags >>> 5) & 0x3) > V2_REV2_ISOLATION_MAX) return false;
  if (((flags >>> 15) & 0xf) > V2_REV2_OUTLINE_STYLE_MAX) return false;
  if (((flags & V2_REV2_TEXT_GRADIENT_BIT) !== 0) !== ((words[127] >>> 0) !== 0)) return false;
  return true;
}
function v2WordsSchemaValid(words) {
  const rev = words[0] >>> 0;
  if (rev === 0) {
    for (let w = 120; w < 128; w += 1) {
      if ((words[w] >>> 0) !== 0) return false;
    }
    return true;
  }
  if (rev === V2_SCHEMA_REV_V1) {
    if ((words[126] >>> 0) !== 0 || (words[127] >>> 0) !== 0) return false;
    return v2Rev1PayloadValid(words);
  }
  if (rev === V2_SCHEMA_REV_V2) {
    return v2Rev1PayloadValid(words) && v2Rev2ExtrasValid(words, V2_REV2_EXTRAS_KNOWN_MASK);
  }
  if (rev === V2_SCHEMA_REV_V3) {
    return v2Rev1PayloadValid(words) && v2Rev2ExtrasValid(words, V2_REV3_EXTRAS_KNOWN_MASK);
  }
  return false;
}

function readV2Words(record) {
  if (!record || typeof record !== 'object') return null;
  try {
    let words = null;
    if (record instanceof Uint32Array && record.length >= STYLE_WORDS) words = record;
    else if (record.u32 && typeof record.u32.length === 'number' && record.u32.length >= STYLE_WORDS) words = record.u32;
    else if (record instanceof ArrayBuffer && record.byteLength >= STYLE_BYTES) words = new Uint32Array(record, 0, STYLE_WORDS);
    else if (ArrayBuffer.isView(record) && record.byteLength >= STYLE_BYTES && !(record instanceof Float32Array)) {
      words = new Uint32Array(record.buffer, record.byteOffset, STYLE_WORDS);
    }
    if (!words || words.length < STYLE_WORDS) return null;
    if (!v2WordsSchemaValid(words)) return null;
    return words;
  } catch (_v2ReadError) {
    return null;
  }
}

// Rev1 word-121 / word-122-123 readers for the side-channel producers below.
// The kernel gives rev1 words precedence over the side-table fallback fields
// (M142), so the JS producers must consult them first: a rev1 clip must
// suppress a hook-declared ellipsis, and a rev1 numeric vertical-align must
// win over the legacy keyword capture. Words are the already-validated
// consumer copies (`meta[row].words`); rev0 rows read all-zero here and keep
// today's channel behavior untouched.
function rev1TextOverflowMode(words) {
  if (!words) return null;
  const code = (words[121] >>> 0);
  if (code === 1) return 'clip';
  if (code === 2) return 'ellipsis';
  return null;
}
function rev1VerticalAlignUnit(words) {
  if (!words) return 0;
  return words[122] >>> 0;
}

// ---------------------------------------------------------------------------
// UTF-8 encoding (no host codec globals)
// ---------------------------------------------------------------------------

function utf8LengthOf(text) {
  let len = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) len += 1;
    else if (cp < 0x800) len += 2;
    else if (cp >= 0xd800 && cp <= 0xdfff) len += 3;
    else if (cp < 0x10000) len += 3;
    else len += 4;
  }
  return len;
}

function writeUtf8(bytes, offset, text) {
  let p = offset;
  const push = (b) => { bytes[p] = b; p += 1; };
  for (const ch of text) {
    let cp = ch.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) push(cp);
    else if (cp < 0x800) {
      push(0xc0 | (cp >> 6));
      push(0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      push(0xe0 | (cp >> 12));
      push(0x80 | ((cp >> 6) & 0x3f));
      push(0x80 | (cp & 0x3f));
    } else {
      push(0xf0 | (cp >> 18));
      push(0x80 | ((cp >> 12) & 0x3f));
      push(0x80 | ((cp >> 6) & 0x3f));
      push(0x80 | (cp & 0x3f));
    }
  }
  return p;
}

const ENUM_CODE_MEMO = new WeakMap();
function enumCodeOf(table, keyword) {
  if (typeof keyword !== 'string') return 0;
  const k = keyword.trim().toLowerCase();
  if (!k) return 0;
  let memo = table && typeof table === 'object' ? ENUM_CODE_MEMO.get(table) : undefined;
  if (memo !== undefined) {
    const hit = memo.get(k);
    if (hit !== undefined) return hit;
  }
  const code = table[k];
  const resolved = code === undefined ? 0 : code;
  if (table && typeof table === 'object') {
    if (memo === undefined) { memo = new Map(); ENUM_CODE_MEMO.set(table, memo); }
    if (memo.size < 512) memo.set(k, resolved);
  }
  return resolved;
}

function writeEnumWord(words, word, tableName, keyword) {
  const table = STYLE_V2_ENUM[tableName];
  words[word] = enumCodeOf(table, keyword);
}

function legacyUnitTag(unit) {
  switch (unit) {
    case UNIT.PX: return V2U.px;
    case UNIT.PCT: return V2U.percent;
    case UNIT.EM: return V2U.em;
    case UNIT.REM: return V2U.rem;
    case UNIT.VW: return V2U.vw;
    case UNIT.VH: return V2U.vh;
    default: return 0;
  }
}

function writeLength(words, unitWord, unitTag, valueWord, value) {
  if (!unitTag || typeof value !== 'number' || !Number.isFinite(value)) return;
  words[unitWord] = unitTag;
  words[valueWord] = f32Bits(value);
}

function writeAutoKeyword(words, unitWord, valueWord) {
  words[unitWord] = V2U.autoKeyword;
  words[valueWord] = f32Bits(0);
}

function writeScalar(words, kindWord, valueWord, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  words[kindWord] = STYLE_V2_KIND.scalar.value;
  words[valueWord] = f32Bits(value);
}

const LENGTH_INPUT_MEMO = new Map();
function parseLengthInput(input) {
  if (input === undefined || input === null) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? { tag: V2U.px, value: input } : null;
  if (typeof input === 'string') {
    const memoHit = LENGTH_INPUT_MEMO.get(input);
    if (memoHit !== undefined) return memoHit;
    const resolved = parseLengthInputString(input);
    if (LENGTH_INPUT_MEMO.size >= 512) LENGTH_INPUT_MEMO.clear();
    LENGTH_INPUT_MEMO.set(input, resolved);
    return resolved;
  }
  return parseLengthInputObject(input);
}

function parseLengthInputString(input) {
  {
    const s = input.trim().toLowerCase();
    if (!s) return null;
    if (s === 'auto') return { tag: V2U.autoKeyword, value: 0 };
    if (s === 'none' || s === 'normal' || s === 'content') return null;
    const m = /^(-?(?:\d+\.?\d*|\.\d+))(px|%|em|rem|vw|vh)$/.exec(s);
    if (!m) {
      const num = Number(s);
      return Number.isFinite(num) ? { tag: V2U.px, value: num } : null;
    }
    const value = Number(m[1]);
    if (!Number.isFinite(value)) return null;
    const tag = m[2] === 'px' ? V2U.px
      : m[2] === '%' ? V2U.percent
        : m[2] === 'em' ? V2U.em
          : m[2] === 'rem' ? V2U.rem
            : m[2] === 'vw' ? V2U.vw : V2U.vh;
    return { tag, value };
  }
}

function parseLengthInputObject(input) {
  {
    if (input && typeof input === 'object') {
    if (input.unit !== undefined || input.u !== undefined) {
      const unitRaw = input.unit !== undefined ? input.unit : input.u;
      const valueRaw = input.value !== undefined ? input.value : input.v;
      const value = Number(valueRaw);
      if (!Number.isFinite(value)) return null;
      if (typeof unitRaw === 'number') {
        if (unitRaw === UNIT.AUTO) return { tag: V2U.autoKeyword, value: 0 };
        if (unitRaw === UNIT.NONE) return null;
        const tagNum = legacyUnitTag(unitRaw);
        return tagNum ? { tag: tagNum, value } : null;
      }
      if (typeof unitRaw === 'string') {
        const u = unitRaw.trim().toLowerCase();
        const tag = u === 'px' ? V2U.px
          : (u === '%' || u === 'percent' || u === 'pct') ? V2U.percent
            : u === 'em' ? V2U.em
              : u === 'rem' ? V2U.rem
                : u === 'vw' ? V2U.vw
                  : u === 'vh' ? V2U.vh
                    : u === 'auto' ? V2U.autoKeyword : 0;
        return tag ? { tag, value: tag === V2U.autoKeyword ? 0 : value } : null;
      }
    }
    if (typeof input.px === 'number' && Number.isFinite(input.px)) return { tag: V2U.px, value: input.px };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Side-channel hook parsers (margin auto / aspect ratio / vertical align / flex)
// ---------------------------------------------------------------------------

const MARGIN_SIDES = Object.freeze(['top', 'right', 'bottom', 'left']);
const MARGIN_AUTO_NONE = Object.freeze({ top: false, right: false, bottom: false, left: false });
const MARGIN_AUTO_ALL = Object.freeze({ top: true, right: true, bottom: true, left: true });
const MARGIN_AUTO_SIDE_KEYS = Object.freeze({
  top: Object.freeze(['top', 'mt', 'marginTop', 'margin-top']),
  right: Object.freeze(['right', 'mr', 'marginRight', 'margin-right']),
  bottom: Object.freeze(['bottom', 'mb', 'marginBottom', 'margin-bottom']),
  left: Object.freeze(['left', 'ml', 'marginLeft', 'margin-left']),
});
const MARGIN_AUTO_STRING_MEMO = new Map();

function marginAutoSidesFromValue(value, depth = 0) {
  if (value === undefined || value === null || value === false || depth > 3) return MARGIN_AUTO_NONE;
  if (value === true) return MARGIN_AUTO_ALL;
  if (typeof value === 'string') {
    if (depth === 0) {
      const hit = MARGIN_AUTO_STRING_MEMO.get(value);
      if (hit !== undefined) return hit;
    }
    const out = { top: false, right: false, bottom: false, left: false };
    const tokens = value.trim().toLowerCase().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length !== 0) {
      const expanded = expandCssShorthand(tokens);
      for (let i = 0; i < 4; i += 1) {
        const tok = expanded[i];
        const side = MARGIN_SIDES[i];
        if (tok === 'auto' || tok === side) out[side] = true;
      }
    }
    if (depth === 0) {
      const frozen = Object.freeze(out);
      if (MARGIN_AUTO_STRING_MEMO.size >= 512) MARGIN_AUTO_STRING_MEMO.clear();
      MARGIN_AUTO_STRING_MEMO.set(value, frozen);
      return frozen;
    }
    return out;
  }
  const out = { top: false, right: false, bottom: false, left: false };
  if (Array.isArray(value)) {
    const tokens = value.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v));
    const expanded = expandCssShorthand(tokens);
    for (let i = 0; i < 4; i += 1) {
      const tok = expanded[i];
      const side = MARGIN_SIDES[i];
      if (tok === true || tok === 'auto' || tok === side) out[side] = true;
    }
    return out;
  }
  if (typeof value === 'object') {
    let any = false;
    for (let s = 0; s < 4; s += 1) {
      const side = MARGIN_SIDES[s];
      const keys = MARGIN_AUTO_SIDE_KEYS[side];
      for (let k = 0; k < keys.length; k += 1) {
        const v = safeGet(value, keys[k]);
        if (v === undefined) continue;
        any = true;
        if (v === true) out[side] = true;
        else if (typeof v === 'string' && v.trim().toLowerCase() === 'auto') out[side] = true;
      }
    }
    const shorthand = safeGet(value, 'margin') !== undefined ? safeGet(value, 'margin') : safeGet(value, 'margins');
    if (shorthand !== undefined && shorthand !== value) {
      const nested = marginAutoSidesFromValue(shorthand, depth + 1);
      for (let s = 0; s < 4; s += 1) {
        const side = MARGIN_SIDES[s];
        if (nested[side]) out[side] = true;
      }
      any = true;
    }
    if (!any) return out;
  }
  return out;
}

function expandCssShorthand(tokens) {
  if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
  if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
  if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
  return [tokens[0], tokens[1], tokens[2], tokens[3]];
}

// ---------------------------------------------------------------------------
// Style string fields / cssText / getPropertyValue side channels
// ---------------------------------------------------------------------------

const MARGIN_SIDE_ALIASES = Object.freeze({
  top: 'top', mt: 'top', margintop: 'top', 'margin-top': 'top',
  right: 'right', mr: 'right', marginright: 'right', 'margin-right': 'right',
  bottom: 'bottom', mb: 'bottom', marginbottom: 'bottom', 'margin-bottom': 'bottom',
  left: 'left', ml: 'left', marginleft: 'left', 'margin-left': 'left',
  'block-start': 'top', 'block-end': 'bottom', 'inline-start': 'left', 'inline-end': 'right',
});

const MARGIN_SIDE_EXACT = new Map([
  ['top', 'top'], ['mt', 'top'], ['marginTop', 'top'], ['margin-top', 'top'],
  ['right', 'right'], ['mr', 'right'], ['marginRight', 'right'], ['margin-right', 'right'],
  ['bottom', 'bottom'], ['mb', 'bottom'], ['marginBottom', 'bottom'], ['margin-bottom', 'bottom'],
  ['left', 'left'], ['ml', 'left'], ['marginLeft', 'left'], ['margin-left', 'left'],
  ['block-start', 'top'], ['block-end', 'bottom'], ['inline-start', 'left'], ['inline-end', 'right'],
]);
const MARGIN_GP_PROPS = Object.freeze(['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left']);
const MARGIN_GP_SIDES = Object.freeze(['', 'top', 'right', 'bottom', 'left']);
const MARGIN_NON_WS_RE = /\S/;

function marginSideFromKey(key) {
  if (typeof key !== 'string') return null;
  return MARGIN_SIDE_ALIASES[key.trim().toLowerCase()] || null;
}

function marginSideFast(key) {
  const hit = MARGIN_SIDE_EXACT.get(key);
  return hit !== undefined ? hit : marginSideFromKey(key);
}

function isAutoMarker(v) {
  if (v === true) return true;
  if (typeof v === 'string') return v.trim().toLowerCase() === 'auto';
  if (v && typeof v === 'object') {
    if (v.auto === true) return true;
    const raw = v.unit !== undefined ? v.unit : (v.u !== undefined ? v.u : (v.value !== undefined ? v.value : v.v));
    return typeof raw === 'string' && raw.trim().toLowerCase() === 'auto';
  }
  return false;
}

function applyShorthandAutoTokens(tokens, out, tokenIsAuto, maxLen = 4) {
  const n = tokens.length < maxLen ? tokens.length : maxLen;
  if (n === 1) {
    if (tokenIsAuto(tokens[0])) { out.top = true; out.right = true; out.bottom = true; out.left = true; }
  } else if (n === 2) {
    if (tokenIsAuto(tokens[0])) { out.top = true; out.bottom = true; }
    if (tokenIsAuto(tokens[1])) { out.left = true; out.right = true; }
  } else if (n === 3) {
    if (tokenIsAuto(tokens[0])) out.top = true;
    if (tokenIsAuto(tokens[1])) { out.left = true; out.right = true; }
    if (tokenIsAuto(tokens[2])) out.bottom = true;
  } else if (n >= 4) {
    if (tokenIsAuto(tokens[0])) out.top = true;
    if (tokenIsAuto(tokens[1])) out.right = true;
    if (tokenIsAuto(tokens[2])) out.bottom = true;
    if (tokenIsAuto(tokens[3])) out.left = true;
  }
}

function isAutoShorthandToken(t) {
  return String(t).trim().toLowerCase() === 'auto';
}

function parseMarginAutoString(raw, out) {
  if (typeof raw !== 'string') return;
  let s = raw.trim();
  if (!s) return;
  s = s.replace(/!important\s*$/i, '').trim();
  if (!s) return;
  const rawParts = s.split(/[,\s]+/);
  const parts = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    if (rawParts[i]) parts.push(rawParts[i]);
  }
  const n = parts.length;
  if (n === 0) return;
  let hasAutoWord = false;
  let allSides = true;
  const sideNames = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const p = parts[i];
    if (!hasAutoWord && p.toLowerCase() === 'auto') hasAutoWord = true;
    const side = marginSideFromKey(p.charCodeAt(0) === 45 ? p.slice(1) : p);
    sideNames[i] = side;
    if (side === null) allSides = false;
  }
  if (!hasAutoWord && allSides) {
    for (let i = 0; i < n; i += 1) out[sideNames[i]] = true;
    return;
  }
  if (n <= 4) {
    applyShorthandAutoTokens(parts, out, isAutoShorthandToken);
  }
}

function readStyleFieldValue(source, key) {
  try {
    const v = source[key];
    return v === undefined || v === null ? undefined : v;
  } catch (_fieldError) {
    return undefined;
  }
}

function parseStyleTextMargins(text, out) {
  if (typeof text !== 'string' || !text) return;
  const decls = text.split(';');
  for (let i = 0; i < decls.length; i += 1) {
    const decl = decls[i];
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (!val) continue;
    if (prop === 'margin' || prop === 'margin-all') {
      parseMarginAutoString(val, out);
      continue;
    }
    const side = marginSideFromKey(prop);
    if (side && isAutoMarker(val)) out[side] = true;
  }
}

function readMarginAutoKey(source, key, out) {
  const c0 = key.charCodeAt(0);
  if (c0 >= 48 && c0 <= 57) return;
  if (key === 'margin' || key === 'marginAll') {
    const v = readStyleFieldValue(source, key);
    if (typeof v === 'string') parseMarginAutoString(v, out);
    else if (Array.isArray(v)) applyShorthandAutoTokens(v, out, isAutoMarker, 4);
    return;
  }
  const side = marginSideFast(key);
  if (!side) return;
  if (isAutoMarker(readStyleFieldValue(source, key))) out[side] = true;
}

function readMarginAutoFromStyleFields(source, out) {
  if (source == null) return;
  if (typeof source === 'string') { parseStyleTextMargins(source, out); return; }
  if (typeof source !== 'object') return;
  const cssText = readStyleFieldValue(source, 'cssText');
  if (typeof cssText === 'string') parseStyleTextMargins(cssText, out);
  const getProp = readStyleFieldValue(source, 'getPropertyValue');
  if (typeof getProp === 'function') {
    for (let i = 0; i < 5; i += 1) {
      let val;
      try { val = getProp.call(source, MARGIN_GP_PROPS[i]); } catch (_getError) { val = undefined; }
      if (typeof val !== 'string' || !MARGIN_NON_WS_RE.test(val)) continue;
      if (i === 0) parseMarginAutoString(val, out);
      else if (isAutoMarker(val)) out[MARGIN_GP_SIDES[i]] = true;
    }
  }
  let keys = [];
  try { keys = Object.keys(source); } catch (_keysError) { keys = []; }
  for (let i = 0; i < keys.length; i += 1) {
    readMarginAutoKey(source, keys[i], out);
  }
  const marginsObj = readStyleFieldValue(source, 'margins');
  if (marginsObj && typeof marginsObj === 'object' && marginsObj !== source) {
    readMarginAutoFromStyleFields(marginsObj, out);
  }
}

function mergeMarginAutoSides(out, sides) {
  if (!sides) return;
  if (sides.top) out.top = true;
  if (sides.right) out.right = true;
  if (sides.bottom) out.bottom = true;
  if (sides.left) out.left = true;
}

const MARGIN_SLOT_UNIT_WORDS = Object.freeze([V2W.MARGIN_TOP_UNIT, V2W.MARGIN_RIGHT_UNIT, V2W.MARGIN_BOTTOM_UNIT, V2W.MARGIN_LEFT_UNIT]);
const MARGIN_SLOT_VALUE_WORDS = Object.freeze([V2W.MARGIN_TOP_VALUE, V2W.MARGIN_RIGHT_VALUE, V2W.MARGIN_BOTTOM_VALUE, V2W.MARGIN_LEFT_VALUE]);

const CLEAN_VERTICAL_ALIGN_MEMO = new Map();
const TRIM_OR_IMPORTANT_EDGE_RE = /^\s|\s$|!/;
function cleanVerticalAlignString(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const hit = CLEAN_VERTICAL_ALIGN_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const cleaned = TRIM_OR_IMPORTANT_EDGE_RE.test(raw)
    ? raw.trim().replace(/\s*!important\s*$/i, '').trim()
    : raw;
  if (CLEAN_VERTICAL_ALIGN_MEMO.size >= 512) CLEAN_VERTICAL_ALIGN_MEMO.clear();
  CLEAN_VERTICAL_ALIGN_MEMO.set(raw, cleaned);
  return cleaned;
}

const VERTICAL_ALIGN_VALUES = new Set(['baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom']);
const VERTICAL_ALIGN_MEMO = new Map();

function normalizeVerticalAlignValue(raw) {
  if (typeof raw !== 'string') return null;
  const hit = VERTICAL_ALIGN_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const s = cleanVerticalAlignString(raw).toLowerCase();
  const resolved = !s ? null : (VERTICAL_ALIGN_VALUES.has(s) ? s : 'baseline');
  if (VERTICAL_ALIGN_MEMO.size >= 512) VERTICAL_ALIGN_MEMO.clear();
  VERTICAL_ALIGN_MEMO.set(raw, resolved);
  return resolved;
}

const VA_DECL_MEMO = new Map();
function verticalAlignFromDeclarations(text) {
  if (typeof text !== 'string' || !text) return null;
  const memoHit = VA_DECL_MEMO.get(text);
  if (memoHit !== undefined) return memoHit;
  const decls = text.split(';');
  let found = null;
  for (let i = 0; i < decls.length; i += 1) {
    const decl = decls[i];
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    if (decl.slice(0, idx).trim().toLowerCase() === 'vertical-align') {
      const val = decl.slice(idx + 1).trim();
      if (cleanVerticalAlignString(val)) found = val;
    }
  }
  if (VA_DECL_MEMO.size >= 512) VA_DECL_MEMO.clear();
  VA_DECL_MEMO.set(text, found);
  return found;
}

function readVerticalAlignFromStyleFields(source) {
  if (source == null) return null;
  try {
    if (typeof source === 'string') return verticalAlignFromDeclarations(source);
    if (typeof source !== 'object') return null;
    const va = source.verticalAlign;
    if (typeof va === 'string' && cleanVerticalAlignString(va)) return va;
    const dashed = source['vertical-align'];
    if (typeof dashed === 'string' && cleanVerticalAlignString(dashed)) return dashed;
    const css = source.cssText;
    if (typeof css === 'string') {
      const fromCss = verticalAlignFromDeclarations(css);
      if (fromCss !== null) return fromCss;
    }
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      try {
        const v = getProp.call(source, 'vertical-align');
        if (typeof v === 'string' && cleanVerticalAlignString(v)) return v;
      } catch (_getError) { /* ignore */ }
    }
  } catch (_fieldError) { /* ignore malformed style fields */ }
  return null;
}

const ASPECT_RATIO_NUMBER_RE = /^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseAspectRatioComponent(text) {
  const t = String(text).trim();
  if (!ASPECT_RATIO_NUMBER_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readAspectRatioFromDeclarations(text) {
  if (typeof text !== 'string' || !text) return null;
  const decls = text.split(';');
  let found = null;
  for (let i = 0; i < decls.length; i += 1) {
    const idx = decls[i].indexOf(':');
    if (idx < 0) continue;
    if (decls[i].slice(0, idx).trim().toLowerCase() === 'aspect-ratio') {
      const val = decls[i].slice(idx + 1).trim();
      if (cleanVerticalAlignString(val)) found = val;
    }
  }
  return found;
}

function aspectRatioDeclFromStyleFields(source) {
  if (source == null) return null;
  try {
    if (typeof source === 'string') return readAspectRatioFromDeclarations(source);
    if (typeof source !== 'object') return null;
    const direct = source.aspectRatio !== undefined ? source.aspectRatio : source['aspect-ratio'];
    if (direct !== undefined && direct !== null && direct !== '') return direct;
    const css = source.cssText;
    if (typeof css === 'string') {
      const fromCss = readAspectRatioFromDeclarations(css);
      if (fromCss !== null) return fromCss;
    }
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      try {
        const v = getProp.call(source, 'aspect-ratio');
        if (cleanVerticalAlignString(v)) return v;
      } catch (_getError) { /* ignore */ }
    }
  } catch (_fieldError) { /* ignore malformed style fields */ }
  return null;
}

function applyMarginAuto(words, sides) {
  if (!sides) return;
  if (sides.top) writeAutoKeyword(words, MARGIN_SLOT_UNIT_WORDS[0], MARGIN_SLOT_VALUE_WORDS[0]);
  if (sides.right) writeAutoKeyword(words, MARGIN_SLOT_UNIT_WORDS[1], MARGIN_SLOT_VALUE_WORDS[1]);
  if (sides.bottom) writeAutoKeyword(words, MARGIN_SLOT_UNIT_WORDS[2], MARGIN_SLOT_VALUE_WORDS[2]);
  if (sides.left) writeAutoKeyword(words, MARGIN_SLOT_UNIT_WORDS[3], MARGIN_SLOT_VALUE_WORDS[3]);
}

const ASPECT_RATIO_STRING_MEMO = new Map();
function parseAspectRatio(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value === 'object') {
    const direct = safeGet(value, 'ratio');
    if (direct !== undefined && direct !== null && direct !== '') return parseAspectRatio(direct);
    const wRaw = safeGet(value, 'width') !== undefined ? safeGet(value, 'width') : safeGet(value, 'w');
    const hRaw = safeGet(value, 'height') !== undefined ? safeGet(value, 'height') : safeGet(value, 'h');
    const w = typeof wRaw === 'number' ? wRaw : parseAspectRatioComponent(wRaw == null ? '' : wRaw);
    const h = typeof hRaw === 'number' ? hRaw : parseAspectRatioComponent(hRaw == null ? '' : hRaw);
    if (w != null && h != null && w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) return w / h;
    return null;
  }
  if (typeof value !== 'string') return null;
  const memoHit = ASPECT_RATIO_STRING_MEMO.get(value);
  if (memoHit !== undefined) return memoHit;
  const resolved = parseAspectRatioString(value);
  if (ASPECT_RATIO_STRING_MEMO.size >= 512) ASPECT_RATIO_STRING_MEMO.clear();
  ASPECT_RATIO_STRING_MEMO.set(value, resolved);
  return resolved;
}

function parseAspectRatioString(value) {
  let s = value.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  if (!s || s === 'auto') return null;
  const parts = s.split('&&').map((p) => p.trim());
  if (parts.length === 2) {
    const nonAuto = parts.filter((p) => p !== 'auto');
    if (nonAuto.length !== 1 || !nonAuto[0]) return null;
    s = nonAuto[0];
  } else if (parts.length > 2) {
    return null;
  }
  if (s === 'auto') return null;
  const slash = s.split('/');
  if (slash.length > 2) return null;
  if (slash.length === 1) return parseAspectRatioComponent(slash[0]);
  const w = parseAspectRatioComponent(slash[0]);
  const h = parseAspectRatioComponent(slash[1]);
  if (w == null || h == null || !(h > 0)) return null;
  return w / h;
}

function applyAspectRatio(words, value) {
  const ratio = parseAspectRatio(value);
  if (ratio === null) return;
  words[V2W.ASPECT_RATIO_KIND] = STYLE_V2_KIND.aspectRatio.ratio;
  words[V2W.ASPECT_RATIO_VALUE] = f32Bits(ratio);
}

function applyVerticalAlign(words, value) {
  if (typeof value !== 'string') return;
  let code = enumCodeOf(STYLE_V2_ENUM.verticalAlign, value);
  if (!code && value.trim() !== '') {
    // Length/percentage declarations align on the baseline (matches previous engine mapping).
    code = enumCodeOf(STYLE_V2_ENUM.verticalAlign, 'baseline');
  }
  if (!code) return;
  // The previous engine's explicit baseline aligned the inline box bottom to
  // the line bottom; map that legacy outcome onto the ABI's bottom keyword.
  const baselineCode = enumCodeOf(STYLE_V2_ENUM.verticalAlign, 'baseline');
  if (code === baselineCode) code = enumCodeOf(STYLE_V2_ENUM.verticalAlign, 'bottom');
  words[V2W.VERTICAL_ALIGN] = code;
}

function applyAlignmentHook(words, word, value) {
  if (typeof value !== 'string') return;
  const code = enumCodeOf(STYLE_V2_ENUM.alignment, value);
  if (code) words[word] = code;
}

function applyOrder(words, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const n = Math.trunc(value);
  if (n < -2147483648 || n > 2147483647) return;
  words[V2W.ORDER_KIND] = STYLE_V2_KIND.order.integer;
  words[V2W.ORDER_VALUE] = n >>> 0;
}

function applyFlexBasis(words, value) {
  const len = parseLengthInput(value);
  if (!len) return;
  if (len.tag === V2U.autoKeyword) writeAutoKeyword(words, V2W.FLEX_BASIS_UNIT, V2W.FLEX_BASIS_VALUE);
  else writeLength(words, V2W.FLEX_BASIS_UNIT, len.tag, V2W.FLEX_BASIS_VALUE, len.value);
}

const DEFAULT_WORDS_TEMPLATE = (() => {
  const words = new Uint32Array(STYLE_WORDS);
  writeEnumWord(words, V2W.DISPLAY, 'display', 'block');
  writeEnumWord(words, V2W.POSITION, 'position', 'static');
  writeEnumWord(words, V2W.BOX_SIZING, 'boxSizing', 'content-box');
  writeEnumWord(words, V2W.OVERFLOW, 'overflow', 'visible');
  writeEnumWord(words, V2W.OVERFLOW_X, 'overflow', 'visible');
  writeEnumWord(words, V2W.OVERFLOW_Y, 'overflow', 'visible');
  writeEnumWord(words, V2W.FLEX_DIRECTION, 'flexDirection', 'row');
  writeEnumWord(words, V2W.FLEX_WRAP, 'flexWrap', 'nowrap');
  writeEnumWord(words, V2W.ALIGN_ITEMS, 'alignment', 'stretch');
  writeEnumWord(words, V2W.JUSTIFY_CONTENT, 'alignment', 'flex-start');
  writeEnumWord(words, V2W.TEXT_ALIGN, 'textAlign', 'left');
  writeEnumWord(words, V2W.WHITE_SPACE, 'whiteSpace', 'normal');
  writeScalar(words, V2W.FLEX_GROW_KIND, V2W.FLEX_GROW_VALUE, 0);
  writeScalar(words, V2W.FLEX_SHRINK_KIND, V2W.FLEX_SHRINK_VALUE, 1);
  writeScalar(words, V2W.FONT_SIZE_KIND, V2W.FONT_SIZE_VALUE, 16);
  words[V2W.LINE_HEIGHT_KIND] = STYLE_V2_KIND.lineHeight.px;
  words[V2W.LINE_HEIGHT_VALUE] = f32Bits(19.2);
  return words;
})();

function buildDefaultWords() {
  return DEFAULT_WORDS_TEMPLATE.slice();
}

const TEXT_ROW_MAX_WIDTH_BITS = f32Bits(100);
const TEXT_ROW_WORDS_TEMPLATE = (() => {
  const words = DEFAULT_WORDS_TEMPLATE.slice();
  writeEnumWord(words, V2W.DISPLAY, 'display', 'inline-block');
  return words;
})();

function buildTextRowWordsTemplate() {
  return TEXT_ROW_WORDS_TEMPLATE.slice();
}

function normalizeTextOverflowValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value === 1 ? 'ellipsis' : (value === 0 ? 'clip' : null);
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'ellipsis') return 'ellipsis';
    if (s === 'clip') return 'clip';
    return null;
  }
  if (typeof value === 'object') {
    let inner;
    try {
      inner = value.textOverflow !== undefined ? value.textOverflow
        : (value['text-overflow'] !== undefined ? value['text-overflow']
          : (value.value !== undefined ? value.value : value.text));
    } catch (_rawReadError) { return null; }
    return normalizeTextOverflowValue(inner);
  }
  return null;
}

const DEFAULT_EMPTY_CALL_OPTIONS = Object.freeze({});
const FONT_ASSET_FALLBACK_STATUS_LUT = (() => {
  const lut = new Uint8Array(64);
  for (const s of [21, 22, 23, 24, 25, 26, 39]) lut[s] = 1;
  return lut;
})();
const FONT_ASSET_FALLBACK_DISABLED_PASS = Object.freeze({ disableFontAssets: true });

const LINE_TEXT_PROPERTY_DESC = {
  value: '',
  enumerable: false,
  writable: true,
  configurable: true,
};

function codePointOffsetsOf(text) {
  const offsets = [0];
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    offsets.push(i + 1);
  }
  return offsets;
}

function asMathDecompTable(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function mathDecompForRow(env, node, record) {
  // Explicit hook contract first: `getMathLengthDecomps` / `mathLengthDecomps`
  // on the layout call context (assembly hooks, runtime, callers). The typed
  // record side channel `record.mathLengthDecomps` is the fallback for direct
  // resolver-record layout; the legacy hidden `__airMathLengths` property is
  // never consulted (stale records carrying it fall back to the viewport-folded
  // PX slot, i.e. fail closed).
  let table = null;
  if (env && typeof env.getMathLengthDecomps === 'function') {
    try { table = asMathDecompTable(env.getMathLengthDecomps(node, null)); } catch (_mathHookErr) {
      if (isStyleKernelResolverError(_mathHookErr)) throw _mathHookErr;
      table = null;
    }
  }
  if (!table && env && env.mathLengthDecomps) {
    const src = env.mathLengthDecomps;
    try {
      let raw = null;
      if (typeof src === 'function') raw = src(node);
      else if (typeof src.get === 'function') raw = src.get(node);
      else if (src && typeof src === 'object') raw = src[node];
      table = asMathDecompTable(raw);
    } catch (_mathTableErr) {
      if (isStyleKernelResolverError(_mathTableErr)) throw _mathTableErr;
      table = null;
    }
  }
  if (!table && record && typeof record === 'object') {
    try {
      table = asMathDecompTable(record.mathLengthDecomps);
    } catch (_attachedErr) { table = null; }
  }
  return table;
}

// Math-length expression evaluation runs exclusively through the bound
// value-core kernel `evaluateCalc` (ADR-030/033). An unbound adapter fails
// closed with a typed `ValueCoreAdapterError`; typed kernel faults propagate
// out of the layout pass instead of degrading into a JS evaluation.
function evaluateCalcViaValueCore(expression, options) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      'evaluateCalc requires a bound value core adapter (no JS fallback)',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation: 'evaluateCalc', reason: 'adapter-unbound' },
    );
  }
  return adapter.evaluateCalc(expression, options);
}

function mathDecompBranchValue(branch, base, snapshot, vp, rootFontSize) {
  if (!branch || typeof branch !== 'object') return null;
  const pct = Number.isFinite(branch.pct) ? branch.pct : null;
  const px = Number.isFinite(branch.px) ? branch.px : 0;
  if (pct !== null && pct !== 0) {
    if (base === null || base === undefined || !Number.isFinite(base)) return null;
    return (base * pct) / 100 + px;
  }
  const expression = typeof branch.expression === 'string' ? branch.expression : '';
  if (expression) {
    const fs = snapshot && Number.isFinite(snapshot.fontSize) && snapshot.fontSize > 0 ? snapshot.fontSize : 16;
    const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
    const res = evaluateCalcViaValueCore(expression, {
      parentFontSize: fs,
      rootFontSize: remBase,
      viewport: vp || undefined,
      percentBase: base === null || base === undefined ? 0 : base,
    });
    if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value;
    return null;
  }
  return px;
}

const DECOMP_TYPE_MEMO = new Map();
function mathDecompTypeOf(raw) {
  if (typeof raw !== 'string') return '';
  const hit = DECOMP_TYPE_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const t = raw.toLowerCase();
  if (DECOMP_TYPE_MEMO.size >= 64) DECOMP_TYPE_MEMO.clear();
  DECOMP_TYPE_MEMO.set(raw, t);
  return t;
}

function resolveMathDecompValue(decomp, base, snapshot, vp, rootFontSize) {
  if (!decomp || typeof decomp !== 'object') return null;
  const type = mathDecompTypeOf(decomp.type);
  if (Array.isArray(decomp.branches) && decomp.branches.length > 0) {
    const values = [];
    for (let i = 0; i < decomp.branches.length; i += 1) {
      const v = mathDecompBranchValue(decomp.branches[i], base, snapshot, vp, rootFontSize);
      if (v === null || !Number.isFinite(v)) return null;
      values.push(v);
    }
    if (type === 'min') return Math.min(...values);
    if (type === 'max') return Math.max(...values);
    if (type === 'clamp' && values.length === 3) return Math.min(Math.max(values[1], values[0]), values[2]);
    return values[0];
  }
  const pct = Number.isFinite(decomp.pct) ? decomp.pct : null;
  const px = Number.isFinite(decomp.px) ? decomp.px : null;
  const cap = Number.isFinite(decomp.cap) ? decomp.cap : null;
  const lo = Number.isFinite(decomp.min) ? decomp.min : null;
  if (pct !== null && pct !== 0) {
    if (base === null || base === undefined || !Number.isFinite(base)) return null;
    let out = (base * pct) / 100 + (px || 0);
    if (type === 'max') {
      if (cap !== null) out = Math.max(out, cap);
      return out;
    }
    if (type === 'clamp') {
      if (lo !== null && out < lo) out = lo;
      if (cap !== null && out > cap) out = cap;
      return out;
    }
    if (cap !== null) out = Math.min(out, cap);
    return out;
  }
  const expression = typeof decomp.expression === 'string' ? decomp.expression : '';
  if (expression) {
    const fs = snapshot && Number.isFinite(snapshot.fontSize) && snapshot.fontSize > 0 ? snapshot.fontSize : 16;
    const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
    const res = evaluateCalcViaValueCore(expression, {
      parentFontSize: fs,
      rootFontSize: remBase,
      viewport: vp || undefined,
      percentBase: base === null || base === undefined ? 0 : base,
    });
    if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value;
    return null;
  }
  if (px !== null) {
    if (type === 'max' && cap !== null) return Math.max(px, cap);
    if (type === 'clamp') {
      let out = px;
      if (lo !== null && out < lo) out = lo;
      if (cap !== null && out > cap) out = cap;
      return out;
    }
    if (cap !== null) return Math.min(px, cap);
    return px;
  }
  return null;
}

const SIDE_OVERRIDE_ONLY_MISSING_FLAGS = Object.freeze({ onlyMissing: true });

function applySideChannelOverrides(words, node, env, pseudoDescriptor, record, flags = null, capture = null) {
  if (!words) return;
  // `onlyMissing` is the StyleRecord v2 consumer mode: the 128-word record is
  // authoritative for every field it can carry, so only fields that are still
  // unset in the record consult the legacy side-channel hooks.
  const onlyMissing = !!(flags && flags.onlyMissing);
  const synthetic = pseudoDescriptor ? (pseudoDescriptor.syntheticPseudoNode || null) : null;
  const marginSides = { top: false, right: false, bottom: false, left: false };
  let marginAuthoritative = false;
  if (pseudoDescriptor) {
    if (pseudoDescriptor.marginAuto !== undefined) {
      mergeMarginAutoSides(marginSides, marginAutoSidesFromValue(pseudoDescriptor.marginAuto));
      marginAuthoritative = pseudoDescriptor.marginAuto !== null && pseudoDescriptor.marginAuto !== undefined;
    } else if (synthetic && typeof env.getMarginAuto === 'function') {
      let ma;
      try { ma = env.getMarginAuto(synthetic, null); } catch (_mErr) {
        if (isStyleKernelResolverError(_mErr)) throw _mErr;
        ma = null;
      }
      mergeMarginAutoSides(marginSides, marginAutoSidesFromValue(ma));
      marginAuthoritative = ma !== null && ma !== undefined;
    } else {
      if (record) readMarginAutoFromStyleFields(record, marginSides);
      if (pseudoDescriptor.style && pseudoDescriptor.style !== record) {
        readMarginAutoFromStyleFields(pseudoDescriptor.style, marginSides);
      }
      if (synthetic && safeGet(synthetic, 'pseudoMarginAuto') !== undefined) {
        mergeMarginAutoSides(marginSides, marginAutoSidesFromValue(safeGet(synthetic, 'pseudoMarginAuto')));
      }
    }
  } else if (typeof env.getMarginAuto === 'function') {
    let ma;
    try { ma = env.getMarginAuto(node, null); } catch (_mErr) {
      if (isStyleKernelResolverError(_mErr)) throw _mErr;
      ma = null;
    }
    mergeMarginAutoSides(marginSides, marginAutoSidesFromValue(ma));
    marginAuthoritative = true;
  } else {
    if (record) readMarginAutoFromStyleFields(record, marginSides);
    if (node && typeof node === 'object') {
      const styleRecordField = safeGet(node, 'styleRecord');
      if (styleRecordField && styleRecordField !== record) readMarginAutoFromStyleFields(styleRecordField, marginSides);
      const recordField = safeGet(node, 'record');
      if (recordField && recordField !== record && recordField !== styleRecordField) {
        readMarginAutoFromStyleFields(recordField, marginSides);
      }
      const styleField = safeGet(node, 'style');
      if (styleField !== undefined && styleField !== null && styleField !== record) {
        readMarginAutoFromStyleFields(styleField, marginSides);
      }
      if (safeGet(node, 'pseudoMarginAuto') !== undefined) {
        mergeMarginAutoSides(marginSides, marginAutoSidesFromValue(safeGet(node, 'pseudoMarginAuto')));
      }
    }
  }
  if (marginAuthoritative) {
    const slots = MARGIN_SLOT_UNIT_WORDS;
    for (let m = 0; m < 4; m += 1) {
      const side = m === 0 ? marginSides.top : m === 1 ? marginSides.right : m === 2 ? marginSides.bottom : marginSides.left;
      const unitWord = slots[m];
      if (side) {
        words[unitWord] = V2U.autoKeyword;
        words[MARGIN_SLOT_VALUE_WORDS[m]] = 0;
      } else if ((words[unitWord] >>> 0) === V2U.autoKeyword) {
        words[unitWord] = V2U.px;
        words[MARGIN_SLOT_VALUE_WORDS[m]] = 0;
      }
    }
  } else if (marginSides.top || marginSides.right || marginSides.bottom || marginSides.left) {
    applyMarginAuto(words, marginSides);
  }

  const needVerticalAlign = !onlyMissing || (words[V2W.VERTICAL_ALIGN] >>> 0) === 0;
  let verticalAlign = null;
  if (pseudoDescriptor && pseudoDescriptor.verticalAlign !== undefined) {
    verticalAlign = pseudoDescriptor.verticalAlign;
  }
  if (needVerticalAlign && verticalAlign === null) {
    const pseudoStyle = pseudoDescriptor ? pseudoDescriptor.style : null;
    if (record != null) verticalAlign = readVerticalAlignFromStyleFields(record);
    if (verticalAlign === null && pseudoStyle) verticalAlign = readVerticalAlignFromStyleFields(pseudoStyle);
    if (verticalAlign === null && node && typeof node === 'object') {
      const nodeStyle = safeGet(node, 'style');
      if (nodeStyle != null) verticalAlign = readVerticalAlignFromStyleFields(nodeStyle);
      const styleRecordField = safeGet(node, 'styleRecord');
      if (verticalAlign === null && styleRecordField && styleRecordField !== record) {
        verticalAlign = readVerticalAlignFromStyleFields(styleRecordField);
      }
      if (verticalAlign === null) {
        const pv = safeGet(node, 'pseudoVerticalAlign');
        if (typeof pv === 'string' && cleanVerticalAlignString(pv)) verticalAlign = pv;
      }
      if (verticalAlign === null) {
        const direct = safeGet(node, 'verticalAlign');
        if (typeof direct === 'string' && cleanVerticalAlignString(direct)) verticalAlign = direct;
      }
      if (verticalAlign === null) {
        const dashed = safeGet(node, 'vertical-align');
        if (typeof dashed === 'string' && cleanVerticalAlignString(dashed)) verticalAlign = dashed;
      }
    }
    if (verticalAlign === null && typeof env.getVerticalAlign === 'function') {
      const hookNode = pseudoDescriptor ? synthetic : node;
      try {
        const hooked = env.getVerticalAlign(hookNode, null);
        if (typeof hooked === 'string' && cleanVerticalAlignString(hooked)) verticalAlign = hooked;
      } catch (_vErr) {
        if (isStyleKernelResolverError(_vErr)) throw _vErr;
      }
    }
  }
  if (needVerticalAlign && verticalAlign !== null) {
    if (capture && typeof capture === 'object') capture.verticalAlignRaw = verticalAlign;
    const normalizedVa = normalizeVerticalAlignValue(verticalAlign);
    if (normalizedVa !== null) applyVerticalAlign(words, normalizedVa);
  }
  const capturedVa = needVerticalAlign && verticalAlign !== null ? verticalAlign : null;

  const needAspectRatio = !onlyMissing || (words[V2W.ASPECT_RATIO_KIND] >>> 0) === 0;
  if (needAspectRatio) {
    let aspectRatio = null;
    const pseudoStyle = pseudoDescriptor ? pseudoDescriptor.style : null;
    if (record != null) {
      const v = aspectRatioDeclFromStyleFields(record);
      if (v !== null && v !== undefined && v !== '') aspectRatio = v;
    }
    if (aspectRatio === null && pseudoStyle) {
      const v = aspectRatioDeclFromStyleFields(pseudoStyle);
      if (v !== null && v !== undefined && v !== '') aspectRatio = v;
    }
    if (aspectRatio === null && node && typeof node === 'object') {
      const nodeStyle = safeGet(node, 'style');
      if (nodeStyle != null) {
        const v = aspectRatioDeclFromStyleFields(nodeStyle);
        if (v !== null && v !== undefined && v !== '') aspectRatio = v;
      }
      if (aspectRatio === null) {
        const styleRecordField = safeGet(node, 'styleRecord');
        if (styleRecordField && styleRecordField !== record) {
          const v = aspectRatioDeclFromStyleFields(styleRecordField);
          if (v !== null && v !== undefined && v !== '') aspectRatio = v;
        }
      }
      if (aspectRatio === null) {
        const pa = safeGet(node, 'pseudoAspectRatio');
        if (pa !== undefined && pa !== null && pa !== '') aspectRatio = pa;
      }
      if (aspectRatio === null) {
        const direct = safeGet(node, 'aspectRatio');
        if (direct !== undefined && direct !== null && direct !== '') aspectRatio = direct;
      }
    }
    if (aspectRatio === null && pseudoDescriptor && pseudoDescriptor.aspectRatio !== undefined) {
      aspectRatio = pseudoDescriptor.aspectRatio;
    }
    if (aspectRatio === null && typeof env.getAspectRatio === 'function') {
      const hookNode = pseudoDescriptor ? synthetic : node;
      try {
        const hooked = env.getAspectRatio(hookNode, null);
        if (hooked !== undefined && hooked !== null && hooked !== '') aspectRatio = hooked;
      } catch (_aErr) {
        if (isStyleKernelResolverError(_aErr)) throw _aErr;
      }
    }
    if (aspectRatio !== null) applyAspectRatio(words, aspectRatio);
  }

  const needFlexBasis = !onlyMissing || (words[V2W.FLEX_BASIS_UNIT] >>> 0) === 0;
  if (needFlexBasis && typeof env.getFlexBasis === 'function') {
    let basis;
    try { basis = env.getFlexBasis(node, null); } catch (_bErr) {
      if (isStyleKernelResolverError(_bErr)) throw _bErr;
      basis = undefined;
    }
    if (basis !== undefined && basis !== null && words[V2W.FLEX_BASIS_UNIT] === 0) applyFlexBasis(words, basis);
  }

  const needAlignSelf = !onlyMissing || (words[V2W.ALIGN_SELF] >>> 0) === 0;
  const needAlignContent = !onlyMissing || (words[V2W.ALIGN_CONTENT] >>> 0) === 0;
  const needOrder = !onlyMissing || (words[V2W.ORDER_KIND] >>> 0) === 0;
  if (needAlignSelf || needAlignContent || needOrder) {
    let flexStyle = null;
    if (typeof env.getFlexStyle === 'function') {
      try { flexStyle = env.getFlexStyle(node, null); } catch (_fErr) {
        if (isStyleKernelResolverError(_fErr)) throw _fErr;
        flexStyle = null;
      }
    }
    const flexObj = flexStyle !== null && typeof flexStyle === 'object';
    let alignSelf = flexObj ? safeGet(flexStyle, 'alignSelf') : undefined;
    let alignContent = flexObj ? safeGet(flexStyle, 'alignContent') : undefined;
    let order = flexObj ? safeGet(flexStyle, 'order') : undefined;
    if (alignSelf === undefined && needAlignSelf && typeof env.getAlignSelf === 'function') {
      try { alignSelf = env.getAlignSelf(node, null); } catch (_sErr) {
        if (isStyleKernelResolverError(_sErr)) throw _sErr;
        alignSelf = undefined;
      }
    }
    if (alignContent === undefined && needAlignContent && typeof env.getAlignContent === 'function') {
      try { alignContent = env.getAlignContent(node, null); } catch (_cErr) {
        if (isStyleKernelResolverError(_cErr)) throw _cErr;
        alignContent = undefined;
      }
    }
    if (order === undefined && needOrder && typeof env.getFlexOrder === 'function') {
      try { order = env.getFlexOrder(node, null); } catch (_oErr) {
        if (isStyleKernelResolverError(_oErr)) throw _oErr;
        order = undefined;
      }
    }
    const nodeObj = node !== null && typeof node === 'object';
    if (alignSelf === undefined && needAlignSelf && nodeObj) {
      alignSelf = safeGet(node, 'alignSelf');
      if (alignSelf === undefined) alignSelf = safeGet(node, 'align-self');
    }
    if (alignContent === undefined && needAlignContent && nodeObj) {
      alignContent = safeGet(node, 'alignContent');
      if (alignContent === undefined) alignContent = safeGet(node, 'align-content');
    }
    if (order === undefined && needOrder && nodeObj) order = safeGet(node, 'order');
    if (needAlignSelf && alignSelf !== undefined) applyAlignmentHook(words, V2W.ALIGN_SELF, alignSelf);
    if (needAlignContent && alignContent !== undefined) applyAlignmentHook(words, V2W.ALIGN_CONTENT, alignContent);
    if (needOrder && order !== undefined) applyOrder(words, order);
  }
  return capture && typeof capture === 'object' ? capture.verticalAlignRaw : capturedVa;
}

// Canonical CSS text-transform keywords indexed by the
// `STYLE_V2_PAINT_WORD.TEXT_TRANSFORM` enum code. Mirrors `TEXT_TRANSFORM_NAMES`
// in src/air-runtime/style-record-v2-normalize.mjs (line 1293) and
// `TEXT_TRANSFORM` in src/air-contracts/style-contract.mjs; the paint word has
// no `STYLE_V2_ENUM` keyword table.
const TEXT_TRANSFORM_KEYWORDS = Object.freeze(['none', 'uppercase', 'lowercase', 'capitalize']);

// ---------------------------------------------------------------------------
// JS style snapshot for the measureTextRun hook (same field names the previous
// JS engine snapshot exposed). `whiteSpace` / `textAlign` / `textTransform`
// carry CSS keyword strings because the downstream consumers read them as
// strings (src/air-runtime/runtime.mjs:4148-4150, src/air-assembly/font-engine.mjs:2546-2558).
// ---------------------------------------------------------------------------

const ENUM_REVERSE_LOOKUP = new WeakMap();
function enumKeywordOf(tableName, code) {
  if (!code) return undefined;
  const table = STYLE_V2_ENUM[tableName];
  if (!table || typeof table !== 'object') return undefined;
  let reverse = ENUM_REVERSE_LOOKUP.get(table);
  if (!reverse) {
    reverse = new Map();
    for (const key of Object.keys(table)) {
      if (!reverse.has(table[key])) reverse.set(table[key], key);
    }
    ENUM_REVERSE_LOOKUP.set(table, reverse);
  }
  return reverse.get(code);
}

function snapshotLenPx(w, unitWord, valueWord, fallback) {
  const tag = w[unitWord] >>> 0;
  if (tag !== V2U.px && tag !== V2U.percent && tag !== V2U.em && tag !== V2U.rem && tag !== V2U.vw && tag !== V2U.vh) {
    return fallback;
  }
  const v = bitsF32(w[valueWord] >>> 0);
  return Number.isFinite(v) ? v : fallback;
}

function snapshotScalar(w, kindWord, valueWord, fallback) {
  if ((w[kindWord] >>> 0) === 0) return fallback;
  const v = bitsF32(w[valueWord] >>> 0);
  return Number.isFinite(v) ? v : fallback;
}

function buildReverseEnumMap(table) {
  const map = new Map();
  for (const key of Object.keys(table)) {
    if (!map.has(table[key])) map.set(table[key], key);
  }
  return map;
}
const WS_KEYWORD_BY_CODE = buildReverseEnumMap(STYLE_V2_ENUM.whiteSpace);
const TA_KEYWORD_BY_CODE = buildReverseEnumMap(STYLE_V2_ENUM.textAlign);
const STYLE_DISPLAY_NONE_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'none');
const STYLE_POSITION_FIXED_CODE = enumCodeOf(STYLE_V2_ENUM.position, 'fixed');
const STYLE_POSITION_ABSOLUTE_CODE = enumCodeOf(STYLE_V2_ENUM.position, 'absolute');
const STYLE_POSITION_STICKY_CODE = enumCodeOf(STYLE_V2_ENUM.position, 'sticky');
const STYLE_OVERFLOW_VISIBLE_CODE = enumCodeOf(STYLE_V2_ENUM.overflow, 'visible') || 1;

function positivePxOrZero(w, unitWord, valueWord) {
  if ((w[unitWord] >>> 0) !== V2U.px) return 0;
  const v = bitsF32(w[valueWord] >>> 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function styleSnapshotFromV2(words) {
  const w = words;
  const wsCode = w[V2W.WHITE_SPACE] >>> 0;
  const taCode = w[V2W.TEXT_ALIGN] >>> 0;
  const wsKw = (wsCode !== 0 ? WS_KEYWORD_BY_CODE.get(wsCode) : undefined) || 'normal';
  const taKw = (taCode !== 0 ? TA_KEYWORD_BY_CODE.get(taCode) : undefined) || 'left';
  const ttCode = w[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0;
  const ttKw = ttCode < TEXT_TRANSFORM_KEYWORDS.length ? TEXT_TRANSFORM_KEYWORDS[ttCode] : 'none';
  const letterSpacing = bitsF32(w[STYLE_V2_PAINT_WORD.LETTER_SPACING] >>> 0);
  const fontWeight = bitsF32(w[STYLE_V2_PAINT_WORD.FONT_WEIGHT] >>> 0);
  const lhKind = w[V2W.LINE_HEIGHT_KIND] >>> 0;
  const lhRaw = bitsF32(w[V2W.LINE_HEIGHT_VALUE] >>> 0);
  let lineHeight = 19.2;
  if (lhKind === STYLE_V2_KIND.lineHeight.px && Number.isFinite(lhRaw) && lhRaw > 0) {
    lineHeight = lhRaw;
  } else if (lhKind === STYLE_V2_KIND.lineHeight.unitless && Number.isFinite(lhRaw) && lhRaw > 0) {
    lineHeight = lhRaw * snapshotScalar(w, V2W.FONT_SIZE_KIND, V2W.FONT_SIZE_VALUE, 16);
  }
  return {
    display: 1,
    position: 0,
    boxSizing: 0,
    overflowX: 0,
    overflowY: 0,
    flexGrow: snapshotScalar(w, V2W.FLEX_GROW_KIND, V2W.FLEX_GROW_VALUE, 0),
    flexShrink: snapshotScalar(w, V2W.FLEX_SHRINK_KIND, V2W.FLEX_SHRINK_VALUE, 1),
    gapX: snapshotLenPx(w, V2W.COLUMN_GAP_UNIT, V2W.COLUMN_GAP_VALUE, 0),
    gapY: snapshotLenPx(w, V2W.ROW_GAP_UNIT, V2W.ROW_GAP_VALUE, 0),
    fontSize: snapshotScalar(w, V2W.FONT_SIZE_KIND, V2W.FONT_SIZE_VALUE, 16),
    lineHeight,
    letterSpacing: Number.isFinite(letterSpacing) ? letterSpacing : 0,
    fontWeight: Number.isFinite(fontWeight) && fontWeight > 0 ? fontWeight : 400,
    textAlign: taKw,
    whiteSpace: wsKw,
    textTransform: ttKw,
    visibility: 0,
    opacity: snapshotScalar(w, V2W.OPACITY_KIND, V2W.OPACITY_VALUE, 1),
    zIndex: (w[V2W.Z_INDEX_KIND] >>> 0) === STYLE_V2_KIND.zIndex.integer ? (w[V2W.Z_INDEX_VALUE] | 0) : 0,
    fontFamilyStrId: 0xffffffff,
    whiteSpaceKeyword: wsKw,
    textAlignKeyword: taKw,
    textTransformKeyword: ttKw,
  };
}

// ---------------------------------------------------------------------------
// Pseudo element spec (before/after) semantics (matches previous engine)
// ---------------------------------------------------------------------------

const PSEUDO_CONTENT_SKIP = new Set(['none', 'normal']);
const PSEUDO_NAMES = Object.freeze(['::before', '::after']);
const PSEUDO_NAME_MEMO = new Map();
const PSEUDO_STYLE_KEYS = Object.freeze(['styleRecord', 'style', 'record']);
const PSEUDO_CONTENT_WS_RE = /^\s+/;
const CSS_HEX_CHAR_RE = /[0-9a-fA-F]/;
const CSS_WS_CHAR_RE = /[ \t\n\r\f]/;
const PSEUDO_CONTENT_TEXT_MEMO = new Map();
const PSEUDO_CONTENT_EMPTY = Object.freeze({ skip: false, text: '' });
const PSEUDO_CONTENT_SKIP_VAL = Object.freeze({ skip: true, text: '' });

function normalizePseudoName(pseudo) {
  if (typeof pseudo !== 'string') return null;
  const hit = PSEUDO_NAME_MEMO.get(pseudo);
  if (hit !== undefined) return hit;
  let s = pseudo.trim().toLowerCase();
  if (s.slice(0, 2) === '::') s = s.slice(2);
  else if (s[0] === ':') s = s.slice(1);
  const resolved = s === 'before' ? '::before' : (s === 'after' ? '::after' : null);
  if (PSEUDO_NAME_MEMO.size >= 256) PSEUDO_NAME_MEMO.clear();
  PSEUDO_NAME_MEMO.set(pseudo, resolved);
  return resolved;
}

function parsePseudoContentText(value) {
  const hit = PSEUDO_CONTENT_TEXT_MEMO.get(value);
  if (hit !== undefined) return hit;
  const resolved = parsePseudoContentTextUncached(value);
  const frozen = Object.freeze(resolved);
  if (PSEUDO_CONTENT_TEXT_MEMO.size >= 512) PSEUDO_CONTENT_TEXT_MEMO.clear();
  PSEUDO_CONTENT_TEXT_MEMO.set(value, frozen);
  return frozen;
}

function parsePseudoContentTextUncached(value) {
  const trimmed = value.trim();
  if (!trimmed) return PSEUDO_CONTENT_EMPTY;
  const lower = trimmed.toLowerCase();
  if (PSEUDO_CONTENT_SKIP.has(lower)) return PSEUDO_CONTENT_SKIP_VAL;
  if (trimmed[0] !== '"' && trimmed[0] !== "'") {
    if (lower.startsWith('attr(') || lower.startsWith('counter(') || lower.startsWith('url(')) {
      return PSEUDO_CONTENT_EMPTY;
    }
    return { skip: false, text: trimmed };
  }
  let out = '';
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let inner = '';
      let closed = false;
      while (j < trimmed.length) {
        const c = trimmed[j];
        if (c === '\\') {
          if (j + 1 < trimmed.length) {
            inner += c + trimmed[j + 1];
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        if (c === quote) { closed = true; break; }
        inner += c;
        j += 1;
      }
      if (closed) {
        out += decodeCssStringEscapes(inner);
        i = j + 1;
        continue;
      }
      out += decodeCssStringEscapes(inner);
      i = j;
      continue;
    }
    PSEUDO_CONTENT_WS_RE.lastIndex = 0;
    const ws = PSEUDO_CONTENT_WS_RE.exec(trimmed.slice(i));
    if (ws) { i += ws[0].length; continue; }
    return { skip: false, text: trimmed };
  }
  return { skip: false, text: out };
}

function decodeCssStringEscapes(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '\\') { out += ch; continue; }
    if (i + 1 >= text.length) break;
    const next = text[i + 1];
    if (next === '\n' || next === '\f') { i += 1; continue; }
    if (next === '\r') { i += text[i + 2] === '\n' ? 2 : 1; continue; }
    if (CSS_HEX_CHAR_RE.test(next)) {
      let j = i + 1;
      let hex = '';
      while (j < text.length && hex.length < 6 && CSS_HEX_CHAR_RE.test(text[j])) {
        hex += text[j];
        j += 1;
      }
      if (j < text.length && CSS_WS_CHAR_RE.test(text[j])) j += 1;
      const cp = parseInt(hex, 16);
      out += (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) ? '\uFFFD' : String.fromCodePoint(cp);
      i = j - 1;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

function normalizePseudoContentValue(value) {
  if (value === undefined || value === null || value === false) return PSEUDO_CONTENT_EMPTY;
  if (typeof value === 'string') return parsePseudoContentText(value);
  if (typeof value === 'number') return { skip: false, text: String(value) };
  if (Array.isArray(value)) {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      const part = normalizePseudoContentValue(value[i]);
      if (part.skip) return part;
      out += part.text;
    }
    return out === '' ? PSEUDO_CONTENT_EMPTY : { skip: false, text: out };
  }
  if (typeof value === 'object') {
    if (value.skip === true || value.enabled === false) return PSEUDO_CONTENT_SKIP_VAL;
    if (value.content !== undefined) return normalizePseudoContentValue(value.content);
    if (value.text !== undefined) return normalizePseudoContentValue(value.text);
    return PSEUDO_CONTENT_EMPTY;
  }
  return PSEUDO_CONTENT_EMPTY;
}

function unwrapPseudoStyleValueInto(value, out) {
  out.style = null;
  out.descriptor = null;
  if (isStyleRecordLike(value)) { out.style = value; return true; }
  if (!value || typeof value !== 'object') return false;
  for (let i = 0; i < PSEUDO_STYLE_KEYS.length; i += 1) {
    let rec;
    try { rec = value[PSEUDO_STYLE_KEYS[i]]; } catch (_e) { rec = undefined; }
    if (isStyleRecordLike(rec)) { out.style = rec; out.descriptor = value; return true; }
  }
  return false;
}

function readPseudoDescriptorFields(descriptor) {
  const out = { skipped: false, contentRaw: undefined, marginAuto: undefined, verticalAlign: undefined, hasContent: false };
  if (!descriptor || typeof descriptor !== 'object') return out;
  try {
    if (descriptor.skip === true || descriptor.enabled === false) out.skipped = true;
    if (descriptor.content !== undefined) {
      out.contentRaw = descriptor.content;
      out.hasContent = true;
    } else if (descriptor.text !== undefined) {
      out.contentRaw = descriptor.text;
      out.hasContent = true;
    }
    if (descriptor.marginAuto !== undefined) out.marginAuto = descriptor.marginAuto;
    if (descriptor.verticalAlign !== undefined) out.verticalAlign = descriptor.verticalAlign;
    else if (descriptor['vertical-align'] !== undefined) out.verticalAlign = descriptor['vertical-align'];
  } catch (_descriptorError) {
    // Malformed descriptor accessors are treated as absent.
  }
  return out;
}

function readPseudoSpecFor(env, origin, pseudo) {
  const state = { style: null, contentRaw: undefined, marginAuto: undefined, verticalAlign: undefined, skipped: false };
  const unwrapped = { style: null, descriptor: null };
  let boxAuthoritative = false;
  if (typeof env.getPseudoBox === 'function') {
    let value = null;
    try { value = env.getPseudoBox(origin, pseudo); } catch (_pseudoBoxError) {
      if (isStyleKernelResolverError(_pseudoBoxError)) throw _pseudoBoxError;
      value = null;
    }
    if (value != null) {
      let recordLike = false;
      try { recordLike = isStyleRecordLike(value); } catch (_recordCheckError) { recordLike = false; }
      if (recordLike) {
        state.style = value;
        boxAuthoritative = true;
      } else if (typeof value === 'object') {
        boxAuthoritative = true;
        const fields = readPseudoDescriptorFields(value);
        if (fields.skipped) state.skipped = true;
        if (fields.hasContent) state.contentRaw = fields.contentRaw;
        if (fields.marginAuto !== undefined) state.marginAuto = fields.marginAuto;
        if (fields.verticalAlign !== undefined) state.verticalAlign = fields.verticalAlign;
        let hasUnwrapped = false;
        try { hasUnwrapped = unwrapPseudoStyleValueInto(value, unwrapped); } catch (_pseudoBoxUnwrapError) { hasUnwrapped = false; }
        if (hasUnwrapped) state.style = unwrapped.style;
      }
    }
  }
  if (!boxAuthoritative && state.style == null && typeof env.getPseudoStyle === 'function') {
    let value = null;
    try { value = env.getPseudoStyle(origin, pseudo); } catch (_pseudoStyleError) {
      if (isStyleKernelResolverError(_pseudoStyleError)) throw _pseudoStyleError;
      value = null;
    }
    let hasUnwrapped = false;
    try { hasUnwrapped = unwrapPseudoStyleValueInto(value, unwrapped); } catch (_pseudoStyleUnwrapError) { hasUnwrapped = false; }
    if (hasUnwrapped) {
      state.style = unwrapped.style;
      const fields = readPseudoDescriptorFields(unwrapped.descriptor);
      if (fields.skipped) state.skipped = true;
      if (fields.hasContent && state.contentRaw === undefined) state.contentRaw = fields.contentRaw;
      if (fields.marginAuto !== undefined && state.marginAuto === undefined) state.marginAuto = fields.marginAuto;
      if (fields.verticalAlign !== undefined && state.verticalAlign === undefined) state.verticalAlign = fields.verticalAlign;
    }
  }
  if (state.skipped || state.style == null) return null;
  if (typeof env.getPseudoContent === 'function') {
    let value;
    try { value = env.getPseudoContent(origin, pseudo); } catch (_pseudoContentError) {
      if (isStyleKernelResolverError(_pseudoContentError)) throw _pseudoContentError;
      value = undefined;
    }
    if (value !== undefined && value !== null) state.contentRaw = value;
  }
  let content;
  try { content = normalizePseudoContentValue(state.contentRaw); } catch (_contentError) { content = { skip: false, text: '' }; }
  if (content.skip) return null;
  // S6-5d: pseudo rows consume StyleRecord v2 only. The pseudo hook style
  // (getPseudoBox / getPseudoStyle) wins when it already carries a valid
  // 128-word row; otherwise the canonical `getStyleRecordV2(origin, pseudo)`
  // row is the pseudo input. A v1 80-word pseudo record without a v2 row
  // yields no pseudo box.
  let v2 = readV2Words(state.style);
  if (!v2 && typeof env.getStyleRecordV2 === 'function') {
    try { v2 = readV2Words(env.getStyleRecordV2(origin, pseudo)); } catch (_pseudoV2Err) {
      if (isStyleKernelResolverError(_pseudoV2Err)) throw _pseudoV2Err;
      v2 = null;
    }
  }
  if (!v2) return null;
  const displayWord = v2[V2W.DISPLAY] >>> 0;
  const displayOverride = v2[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
  if (displayWord === enumCodeOf(STYLE_V2_ENUM.display, 'none')
    || displayOverride === STYLE_V2_REV1_DISPLAY_OVERRIDE.none) return null;
  return {
    style: v2,
    v2,
    text: content.text,
    marginAuto: state.marginAuto,
    verticalAlign: state.verticalAlign,
  };
}

function hasPseudoHooks(env) {
  return typeof env.getPseudoStyle === 'function' || typeof env.getPseudoBox === 'function';
}

// ---------------------------------------------------------------------------
// Pseudo box lookup helper (shared with air-assembly/pseudo-elements.mjs)
// ---------------------------------------------------------------------------

export function lookupPseudoBox(pseudos, node, pseudo) {
  if (!pseudos || typeof pseudos.get !== 'function') return null;
  const byPseudo = pseudos.get(node);
  if (!byPseudo || typeof byPseudo.get !== 'function') return null;
  const name = normalizePseudoName(pseudo);
  if (!name) return null;
  const box = byPseudo.get(name);
  return box === undefined ? null : box;
}

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class RustLayoutError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'RustLayoutError';
    this.code = code || 'RUST_LAYOUT_ERROR';
    if (details && typeof details === 'object') {
      for (const key of ['stage', 'status', 'call']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
      this.details = Object.freeze({ ...details });
      if (details.cause !== undefined) this.cause = details.cause;
    }
  }
}

// Style-kernel resolver faults (StyleKernelResolverError from
// `air-style/kernel-common.mjs`) cross the layout env-hook channel: a kernel
// row/ABI failure must fail the layout pass, never degrade to a default value
// (e.g. "margin auto = false"). Name/code check keeps this leaf dependency-free
// (rust-layout.mjs imports no air-style kernel modules).
function isStyleKernelResolverError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'StyleKernelResolverError') return true;
  return typeof error.code === 'string' && error.code.startsWith('STYLE_KERNEL_');
}

const ABI_STATUS_NAMES = Object.freeze({
  0: 'OK',
  1: 'INVALID_ABI_VERSION',
  2: 'UNKNOWN_HEADER_FLAGS',
  3: 'HEADER_FLAG_MODE',
  4: 'INVALID_VIEWPORT',
  5: 'INVALID_ROOT_FONT_SIZE',
  6: 'INVALID_DPR',
  7: 'INVALID_SCROLL',
  8: 'HEADER_COUNT_MISMATCH',
  9: 'STYLE_RECORD_LENGTH',
  10: 'TREE',
  11: 'STYLE_DECODE',
  12: 'SESSION',
  13: 'STYLE_DELETE_UNSUPPORTED',
  14: 'TEXT_DECODE',
  15: 'INVALID_TEXT_ENCODING',
  16: 'TEXT_RUN_MISSING',
  17: 'TEXT_RUN_OUT_OF_RANGE',
  18: 'TEXT_ADVANCE_MISSING',
  19: 'TEXT_ADVANCE_COUNT',
  20: 'TEXT_INPUT_INVALID',
  21: 'TEXT_METRICS_MISSING',
  22: 'INVALID_FONT_ASSET_ID',
  23: 'FONT_ASSET_MISSING',
  24: 'FONT_ASSET_DECODE',
  25: 'FONT_ADVANCE',
  26: 'EMPTY_FONT_CHAIN',
  27: 'DRIVER',
  28: 'RICH_OUTPUT',
  29: 'NULL_POINTER',
  30: 'MISALIGNED_POINTER',
  31: 'CAPACITY_EXCEEDED',
  32: 'INVALID_HANDLE',
  33: 'SESSION_NOT_READY',
  34: 'STYLE_TABLE_LENGTH',
  35: 'OUTPUT_SHAPE',
  36: 'INVALID_RECORD',
  37: 'PANIC',
  38: 'PSEUDO',
  39: 'FONT_RUN',
  40: 'STICKY',
});

function abiError(stage, call, status) {
  const name = ABI_STATUS_NAMES[status] || `UNKNOWN_${status}`;
  return new RustLayoutError(
    `rust-layout: ${call} failed at ${stage} with status ${status} (${name})`,
    `AIR_LAYOUT_${name}`,
    { stage, call, status },
  );
}

function expectOk(status, stage, call) {
  if ((status >>> 0) !== 0) throw abiError(stage, call, status >>> 0);
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function intersectClip(a, b) {
  const first = a || null;
  const second = b || null;
  if (!first && !second) return null;
  if (!first) return [second[0], second[1], second[2], second[3]];
  if (!second) return [first[0], first[1], first[2], first[3]];
  const x0 = Math.max(first[0], second[0]);
  const y0 = Math.max(first[1], second[1]);
  const x1 = Math.min(first[0] + first[2], second[0] + second[2]);
  const y1 = Math.min(first[1] + first[3], second[1] + second[3]);
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}

// CSS Position 3 sticky axis shift in the scroller's local frame (mirrors the
// kernel `resolve_sticky_axis_details` / `solve_sticky_tree`): staticStart and
// staticStart+size are the static margin-box span, the scrollport sits at
// `viewStart` (scroll=0) and is shifted by `scrollOffset`; the sticky view
// rectangle is [viewStart + scrollOffset + startInset, viewStart + scrollOffset
// + viewSize - endInset] and the shift is clamped to the containing block
// `[cbStart, cbStart + cbSize]`. Returns the displacement to add to the static
// margin-box start.
function elementStickyAxisShift(staticStart, size, viewStart, viewSize, scrollOffset, cbStart, cbSize, startInset, endInset) {
  if (startInset === null && endInset === null) return 0;
  const start = startInset === null ? 0 : startInset;
  const end = endInset === null ? 0 : endInset;
  const viewportStart = viewStart + scrollOffset;
  const viewportEnd = viewportStart + viewSize;
  const stickyStart = viewportStart + start;
  let stickyEnd = viewportEnd - end;
  if (stickyEnd - stickyStart < size) stickyEnd = stickyStart + size;
  let shift = 0;
  if (startInset !== null && staticStart < stickyStart) shift = stickyStart - staticStart;
  else if (endInset !== null && staticStart + size > stickyEnd) shift = stickyEnd - (staticStart + size);
  if (shift > 0) {
    const maxForward = Math.max(0, (cbStart + cbSize) - (staticStart + size));
    if (maxForward < shift) shift = maxForward;
  } else if (shift < 0) {
    const maxBackward = Math.min(0, cbStart - staticStart);
    if (shift < maxBackward) shift = maxBackward;
  }
  return shift === 0 ? 0 : shift;
}

function rectObj(x, y, w, h) {
  return { x, y, w, h };
}

// ---------------------------------------------------------------------------
// ABI v2 side tables (`air_layout_set_side_tables`): UST1 canonical encoder
// ---------------------------------------------------------------------------
// The layout kernel consumes the canonical UST1 side-table stream (12 typed
// side tables + one UTF-8 string pool, `crates/audit-ust1` wire format) via
// `air_layout_set_side_tables`. Rows are addressed by StyleRecord v2 side-table
// ref words (110 transforms, 115 gridTracks, 117 textExtras, 118 tableStyles,
// ...). Resolver-emitted rows (`getStyleRecordV2SideTables()` + its interner
// pools) are forwarded 1:1 (same row order -> same 1-based ref ids); rows only
// reachable from legacy side-channel hooks are synthesized and appended, and
// the consumer style-word copy receives the new ref word. There is no AIRS
// fallback in the production path.

const UST1_SIDE_TABLES = Object.freeze([
  'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
  'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
]);
const V2_REF_WORD = Object.freeze({
  TRANSFORMS: 110,
  GRID_TRACKS: 115,
  TEXT_EXTRAS: 117,
  TABLE_STYLES: 118,
});
const SIDE_TRANSFORM_PCT_TRANSLATE_X = 1 << 0;
const SIDE_TRANSFORM_PCT_TRANSLATE_Y = 1 << 1;
const SIDE_TRANSFORM_PCT_SCALE_X = 1 << 2;
const SIDE_TRANSFORM_PCT_SCALE_Y = 1 << 3;
const SIDE_TRANSFORM_PCT_MASK = SIDE_TRANSFORM_PCT_TRANSLATE_X | SIDE_TRANSFORM_PCT_TRANSLATE_Y
  | SIDE_TRANSFORM_PCT_SCALE_X | SIDE_TRANSFORM_PCT_SCALE_Y;
// StyleRecord v2 rev1 displayOverride codes for the CSS table display family
// (STYLE_V2_REV1_DISPLAY_OVERRIDE: table 9, inline-table 10, table-row 14,
// table-row-group 15, table-header-group 16, table-footer-group 17,
// table-caption 18, table-column 19, table-column-group 20, table-cell 21).
const SIDE_TABLE_DISPLAY_OVERRIDE_CODES = Object.freeze([9, 10, 14, 15, 16, 17, 18, 19, 20, 21]);
const SIDE_UNIT_CODE = Object.freeze({ px: 1, '%': 2, em: 3, rem: 4, vw: 5, vh: 6 });
const SIDE_TRACK_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%|em|rem|vw|vh)?$/i;
const SIDE_TRACK_FR_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)fr$/i;
const UST1_GRID_LINE_INTEGER = 1;
const UST1_GRID_LINE_SPAN = 2;
const UST1_GRID_LINE_NAMED = 3;
const UST1_GRID_LINE_SPAN_NAMED = 4;
const UST1_GRID_AUTO_FLOW_ROW = 1 << 0;
const UST1_GRID_AUTO_FLOW_COLUMN = 1 << 1;
const UST1_GRID_AUTO_FLOW_DENSE = 1 << 2;
const UST1_GRID_FLAG_EXPLICIT = 1 << 0;

function sideUtf8Bytes(text) {
  const bytes = [];
  for (const ch of String(text)) {
    let cp = ch.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6));
      bytes.push(0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12));
      bytes.push(0x80 | ((cp >> 6) & 0x3f));
      bytes.push(0x80 | (cp & 0x3f));
    } else {
      bytes.push(0xf0 | (cp >> 18));
      bytes.push(0x80 | ((cp >> 12) & 0x3f));
      bytes.push(0x80 | ((cp >> 6) & 0x3f));
      bytes.push(0x80 | (cp & 0x3f));
    }
  }
  return bytes;
}

function sideIdentNameValid(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  for (const ch of name) {
    if (/\s/.test(ch) || ch === '[' || ch === ']' || ch === '(' || ch === ')' || ch === ','
      || ch === '"' || ch === "'" || ch === '\\') return false;
  }
  const len = sideUtf8Bytes(name).length;
  return len > 0 && len <= 1024;
}

function sideSplitTopLevel(text, splitter) {
  const out = [];
  let cur = '';
  let paren = 0;
  let bracket = 0;
  let quote = '';
  const src = String(text);
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < src.length) { cur += src[i + 1]; i += 1; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') { paren += 1; cur += ch; continue; }
    if (ch === ')') { paren = Math.max(0, paren - 1); cur += ch; continue; }
    if (ch === '[') { bracket += 1; cur += ch; continue; }
    if (ch === ']') { bracket = Math.max(0, bracket - 1); cur += ch; continue; }
    const atTop = paren === 0 && bracket === 0;
    if (atTop && (splitter === 'space' ? /\s/.test(ch) : ch === splitter)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function sideSplitTokens(text) {
  return sideSplitTopLevel(text, 'space');
}

function sideSplitCommas(text) {
  return sideSplitTopLevel(text, ',');
}

function sideSplitSlashes(text) {
  return sideSplitTopLevel(text, '/');
}

function sideStructuredTrackText(track) {
  if (!track || typeof track !== 'object') return 'auto';
  const type = String(safeGet(track, 'type') || '');
  if (type === 'auto' || type === 'min-content' || type === 'max-content') return type;
  if (type === 'fr') {
    const v = Number(safeGet(track, 'value'));
    return Number.isFinite(v) && v >= 0 ? `${v}fr` : 'auto';
  }
  if (type === 'length') {
    const unit = String(safeGet(track, 'unit') || '').toLowerCase();
    if (!unit || unit === 'calc') return 'auto';
    const v = Number(safeGet(track, 'value'));
    return Number.isFinite(v) ? `${v}${unit}` : 'auto';
  }
  if (type === 'minmax') {
    const a = sideStructuredTrackText(safeGet(track, 'min'));
    const b = sideStructuredTrackText(safeGet(track, 'max'));
    return a && b ? `minmax(${a}, ${b})` : 'auto';
  }
  if (type === 'fit-content') {
    const inner = sideStructuredTrackText(safeGet(track, 'value'));
    return inner ? `fit-content(${inner})` : 'auto';
  }
  if (type === 'repeat') {
    const count = safeGet(track, 'count');
    const tracks = safeGet(track, 'tracks');
    if (!Array.isArray(tracks) || tracks.length === 0) return 'auto';
    const body = tracks.map((t) => sideStructuredTrackText(t)).filter(Boolean).join(' ');
    return body ? `repeat(${count}, ${body})` : 'auto';
  }
  if (type === 'line-names') {
    const names = Array.isArray(safeGet(track, 'names'))
      ? safeGet(track, 'names').filter((n) => typeof n === 'string' && n.trim() !== '')
      : [];
    return names.length > 0 ? `[${names.join(' ')}]` : '';
  }
  return 'auto';
}

function sideTrackValueText(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? `${raw}px` : '';
  if (Array.isArray(raw)) {
    return raw.map((item) => sideTrackValueText(item)).filter((part) => part !== '').join(' ');
  }
  if (typeof raw === 'object') return sideStructuredTrackText(raw);
  return '';
}

function ust1AutoTrackNode() {
  return {
    kind: SIDE_V2_GRID_TRACK_KIND.auto,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
  };
}

function ust1TrackNodeOfKind(kind) {
  return {
    kind,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
  };
}

// Parse one CSS track token into a UST1 TrackNode (mirrors the former AIRS
// track parser; line names are interned into the UST1 string pool).
function ust1TrackNodeFromToken(token, ctx) {
  const text = String(token === null || token === undefined ? '' : token).trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'auto') return ust1AutoTrackNode();
  if (lower === 'min-content') return ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.minContent);
  if (lower === 'max-content') return ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.maxContent);
  if (lower === 'none' || lower === 'subgrid' || lower === 'initial') return null;
  if (text[0] === '[' && text[text.length - 1] === ']') {
    const names = text.slice(1, -1).trim().split(/\s+/).filter(Boolean);
    const nameIds = [];
    for (const name of names) {
      if (sideIdentNameValid(name)) nameIds.push(ctx.intern(name));
    }
    if (nameIds.length === 0) return null;
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.lineNames);
    node.nameIds = nameIds;
    return node;
  }
  if (lower.startsWith('minmax(') && text.endsWith(')')) {
    const inner = text.slice(7, -1);
    const parts = sideSplitCommas(inner);
    if (parts.length < 2) return ust1AutoTrackNode();
    const a = ust1TrackNodeFromToken(parts[0].trim(), ctx) || ust1AutoTrackNode();
    const b = ust1TrackNodeFromToken(parts.slice(1).join(',').trim(), ctx) || ust1AutoTrackNode();
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.minmax);
    node.min = a;
    node.max = b;
    return node;
  }
  if (lower.startsWith('fit-content(') && text.endsWith(')')) {
    const inner = text.slice(12, -1);
    const fitNode = ust1TrackNodeFromToken(inner.trim(), ctx) || ust1AutoTrackNode();
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.fitContent);
    node.fitValue = fitNode;
    return node;
  }
  if (lower.startsWith('repeat(') && text.endsWith(')')) {
    const inner = text.slice(7, -1);
    const parts = sideSplitCommas(inner);
    if (parts.length < 2) return ust1AutoTrackNode();
    const countText = parts[0].trim().toLowerCase();
    const restText = parts.slice(1).join(',').trim();
    const restTokens = sideSplitTokens(restText);
    const tracks = [];
    for (const tok of restTokens) {
      const node = ust1TrackNodeFromToken(tok, ctx);
      if (node) tracks.push(node);
    }
    if (tracks.length === 0) return ust1AutoTrackNode();
    let countKind = SIDE_V2_GRID_REPEAT_KIND.unset;
    let count = 0;
    if (countText === 'auto-fill') countKind = SIDE_V2_GRID_REPEAT_KIND.autoFill;
    else if (countText === 'auto-fit') countKind = SIDE_V2_GRID_REPEAT_KIND.autoFit;
    else {
      const n = Number(countText);
      if (!Number.isFinite(n) || n < 1) return ust1AutoTrackNode();
      countKind = SIDE_V2_GRID_REPEAT_KIND.integer;
      count = Math.trunc(n) >>> 0;
    }
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.repeat);
    node.countKind = countKind;
    node.count = count;
    node.tracks = tracks;
    return node;
  }
  const lenMatch = SIDE_TRACK_LENGTH_RE.exec(lower);
  if (lenMatch) {
    const v = Number(lenMatch[1]);
    if (!Number.isFinite(v)) return ust1AutoTrackNode();
    const unitCode = SIDE_UNIT_CODE[(lenMatch[2] || 'px').toLowerCase()] || 1;
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.length);
    node.unit = unitCode;
    node.value = v;
    return node;
  }
  const frMatch = SIDE_TRACK_FR_RE.exec(lower);
  if (frMatch) {
    const v = Number(frMatch[1]);
    if (!Number.isFinite(v) || v < 0) return ust1AutoTrackNode();
    const node = ust1TrackNodeOfKind(SIDE_V2_GRID_TRACK_KIND.fr);
    node.value = v;
    return node;
  }
  return ust1AutoTrackNode();
}

function ust1TrackListFromRaw(raw, ctx) {
  if (raw === null || raw === undefined) return null;
  const text = sideTrackValueText(raw).trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'none' || lower === 'initial' || lower === 'subgrid') return null;
  const tokens = sideSplitTokens(text);
  const tracks = [];
  for (const tok of tokens) {
    const node = ust1TrackNodeFromToken(tok, ctx);
    if (node) tracks.push(node);
  }
  return tracks.length > 0 ? tracks : null;
}

// Parse one CSS grid-line value into a UST1 GridLine ({ kind, value, name }).
// Returns null for auto/unset (the UST1 default GridLine 0/0/0).
function ust1GridLineFromRaw(raw, ctx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    const n = Math.trunc(raw);
    if (n === 0) return null;
    return { kind: UST1_GRID_LINE_INTEGER, value: (n | 0) >>> 0, name: 0 };
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'auto') return null;
  if (/^[+-]?\d+$/.test(lower)) {
    const n = Number(lower);
    if (!Number.isFinite(n) || n === 0) return null;
    return { kind: UST1_GRID_LINE_INTEGER, value: (n | 0) >>> 0, name: 0 };
  }
  let span = false;
  let intVal = null;
  let name = null;
  for (const rawTok of text.split(' ')) {
    const tok = rawTok.toLowerCase();
    if (tok === 'span') {
      if (span) return null;
      span = true;
      continue;
    }
    if (/^[+-]?\d+$/.test(tok)) {
      if (intVal !== null) return null;
      const n = Number(tok);
      if (!Number.isFinite(n) || n === 0) return null;
      intVal = n;
      continue;
    }
    if (tok === 'auto' || tok === 'initial' || tok === 'inherit' || tok === 'unset' || tok === 'revert') return null;
    if (name !== null || !sideIdentNameValid(rawTok)) return null;
    name = rawTok;
  }
  if (span) {
    if (name !== null) {
      const nth = intVal === null ? 1 : intVal;
      if (nth < 1) return null;
      return { kind: UST1_GRID_LINE_SPAN_NAMED, value: nth >>> 0, name: ctx.intern(name) };
    }
    if (intVal === null || intVal < 1) return null;
    return { kind: UST1_GRID_LINE_SPAN, value: intVal >>> 0, name: 0 };
  }
  if (name !== null) {
    const nth = intVal === null ? 1 : intVal;
    return { kind: UST1_GRID_LINE_NAMED, value: (nth | 0) >>> 0, name: ctx.intern(name) };
  }
  if (intVal === null) return null;
  return { kind: UST1_GRID_LINE_INTEGER, value: (intVal | 0) >>> 0, name: 0 };
}

// CSS grid-auto-flow -> UST1 autoFlow bits (bit0 row, bit1 column, bit2 dense).
// Returns 0 for the CSS initial row (omitted, matching the resolver emitter).
function ust1GridAutoFlowBits(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > 7) return 0;
    const bits = Math.trunc(raw) >>> 0;
    if ((bits & 3) === 3) return 0;
    return bits;
  }
  if (typeof raw !== 'string') return 0;
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;
  let axis = null;
  let dense = false;
  for (const tok of tokens) {
    if (tok === 'row' || tok === 'column') {
      if (axis !== null) return 0;
      axis = tok;
    } else if (tok === 'dense') {
      if (dense) return 0;
      dense = true;
    } else {
      return 0;
    }
  }
  const resolved = axis || 'row';
  if (resolved === 'row' && !dense) return 0;
  return (resolved === 'column' ? UST1_GRID_AUTO_FLOW_COLUMN : UST1_GRID_AUTO_FLOW_ROW)
    | (dense ? UST1_GRID_AUTO_FLOW_DENSE : 0);
}

function normalizeSideTextOverflow(raw, depth = 0) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return raw === 1 ? 'ellipsis' : (raw === 0 ? 'clip' : null);
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    if (s === 'ellipsis') return 'ellipsis';
    if (s === 'clip') return 'clip';
    return null;
  }
  if (typeof raw === 'object') {
    if (depth >= 8) return null;
    let inner;
    try {
      inner = raw.textOverflow !== undefined ? raw.textOverflow
        : (raw['text-overflow'] !== undefined ? raw['text-overflow']
          : (raw.value !== undefined ? raw.value : raw.text));
    } catch (_rawReadError) { return null; }
    return normalizeSideTextOverflow(inner, depth + 1);
  }
  return null;
}

function readSideTextOverflowFromStyleFields(source) {
  if (source === null || source === undefined || typeof source !== 'object') return null;
  try {
    if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) return null;
  } catch (_sourceKindErr) { return null; }
  try {
    const raw = source.textOverflow !== undefined ? source.textOverflow : source['text-overflow'];
    const norm = normalizeSideTextOverflow(raw);
    if (norm !== null) return norm;
    const css = source.cssText;
    if (typeof css === 'string' && css) {
      let found = null;
      const decls = css.split(';');
      for (let i = 0; i < decls.length; i += 1) {
        const decl = decls[i];
        const idx = decl.indexOf(':');
        if (idx < 0) continue;
        if (decl.slice(0, idx).trim().toLowerCase() === 'text-overflow') {
          const val = decl.slice(idx + 1).trim();
          if (val) found = val;
        }
      }
      const fromCss = normalizeSideTextOverflow(found);
      if (fromCss !== null) return fromCss;
    }
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      const fromProp = normalizeSideTextOverflow(getProp.call(source, 'text-overflow'));
      if (fromProp !== null) return fromProp;
    }
  } catch (_styleFieldErr) { /* ignore hostile style fields */ }
  return null;
}

// Numeric vertical-align payload: [unit, f32bits] written into StyleRecord
// rev1 words 122/123. Only units representable in the frozen SIDE_UNIT_*
// table (px/%/em/rem/vw/vh) are encoded; keywords and unrepresentable
// units/lengths return null (fail-closed: no rev1 write, the legacy keyword
// word stays authoritative).
const SIDE_VA_ZERO_RE = /^[+-]?0+(?:\.0*)?$/;
const SIDE_VA_LEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%|em|rem|vw|vh)$/;
const SIDE_VA_MEMO = new Map();
function sideVerticalAlignPayload(raw) {
  if (typeof raw !== 'string') return null;
  const hit = SIDE_VA_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
  let out = null;
  if (text) {
    if (SIDE_VA_ZERO_RE.test(text)) out = [SIDE_UNIT_CODE.px, f32Bits(0)];
    else {
      const m = SIDE_VA_LEN_RE.exec(text);
      if (m) {
        const unit = SIDE_UNIT_CODE[m[2]];
        const value = Number(m[1]);
        if (unit && Number.isFinite(value) && Number.isFinite(Math.fround(value))) out = [unit, f32Bits(value)];
      }
    }
  }
  if (SIDE_VA_MEMO.size >= 512) SIDE_VA_MEMO.clear();
  SIDE_VA_MEMO.set(raw, out);
  return out;
}

// Transform percentage flag subset of TRANSFORM_PCT_MASK. Percent translate
// coefficients come from the resolver v2 transforms row (translatePercentX =
// pctW[0], translatePercentY = pctH[1], translatePercentCrossX = pctH[0],
// translatePercentCrossY = pctW[1]). Scale percentage flags have no
// representable field in the rev-0 transforms row, so they stay unset
// (fail-closed) rather than being guessed from the folded matrix.
function sideTransformPctFlagsFromV2Row(row) {
  if (!row || typeof row !== 'object') return 0;
  if (!Array.isArray(row.matrix) || row.matrix.length !== 6) return 0;
  for (let i = 0; i < 6; i += 1) {
    if (!Number.isFinite(Number(row.matrix[i]))) return 0;
  }
  const readPct = (value) => {
    if (value === undefined || value === null) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
  };
  const tx = readPct(row.translatePercentX);
  const ty = readPct(row.translatePercentY);
  const cx = readPct(row.translatePercentCrossX);
  const cy = readPct(row.translatePercentCrossY);
  if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(cx) || !Number.isFinite(cy)) return 0;
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= SIDE_TRANSFORM_PCT_TRANSLATE_X;
  if (ty !== 0 || cy !== 0) flags |= SIDE_TRANSFORM_PCT_TRANSLATE_Y;
  return flags & SIDE_TRANSFORM_PCT_MASK;
}

function sidePickGridValue(gs, keys) {
  for (const key of keys) {
    const v = safeGet(gs, key);
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function sideIsLineIdent(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  const lower = text.toLowerCase();
  if (!sideIdentNameValid(text)) return false;
  if (/^[+-]?\d+$/.test(text)) return false;
  if (lower === 'auto' || lower === 'span' || lower === 'initial' || lower === 'inherit'
    || lower === 'unset' || lower === 'revert') return false;
  return true;
}

function sideLineShorthand(raw) {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!text) return null;
  const parts = sideSplitSlashes(text).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  const start = parts[0];
  if (parts.length === 2) return { start, end: parts[1] };
  return { start, end: sideIsLineIdent(start) ? start : 'auto' };
}

function sideGridAreaShorthand(raw) {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  if (!text) return null;
  const parts = sideSplitSlashes(text).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 4) return null;
  const rowStart = parts[0];
  const colStart = parts.length >= 2 ? parts[1] : (sideIsLineIdent(rowStart) ? rowStart : 'auto');
  const rowEnd = parts.length >= 3 ? parts[2] : (sideIsLineIdent(rowStart) ? rowStart : 'auto');
  const colEnd = parts.length >= 4 ? parts[3] : (sideIsLineIdent(colStart) ? colStart : 'auto');
  return { rowStart, colStart, rowEnd, colEnd };
}

function sideGapWord(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return { unit: 1, value: raw };
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text || text === 'normal') return null;
  const m = SIDE_TRACK_LENGTH_RE.exec(text);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0) return null;
  const unit = SIDE_UNIT_CODE[(m[2] || 'px').toLowerCase()] || 1;
  return { unit, value: v };
}

function buildGridHookRow(gs, isGridContainer, ctx) {
  let columnGap = null;
  let rowGap = null;
  if (!gs || typeof gs !== 'object' || Array.isArray(gs)) return { gridRow: null, columnGap, rowGap };
  if (isGridContainer) {
    const gapRaw = sidePickGridValue(gs, ['gap', 'gridGap', 'grid-gap']);
    let colRaw = sidePickGridValue(gs, ['columnGap', 'column-gap', 'gridColumnGap', 'grid-column-gap']);
    let rowRaw = sidePickGridValue(gs, ['rowGap', 'row-gap', 'gridRowGap', 'grid-row-gap']);
    if (typeof gapRaw === 'number' && Number.isFinite(gapRaw)) {
      if (colRaw === undefined) colRaw = gapRaw;
      if (rowRaw === undefined) rowRaw = gapRaw;
    } else if (typeof gapRaw === 'string') {
      const toks = gapRaw.trim().split(/\s+/).filter(Boolean);
      if (toks.length >= 2) {
        if (rowRaw === undefined) rowRaw = toks[0];
        if (colRaw === undefined) colRaw = toks[1];
      } else if (toks.length === 1) {
        if (rowRaw === undefined) rowRaw = toks[0];
        if (colRaw === undefined) colRaw = toks[0];
      }
    }
    columnGap = sideGapWord(colRaw);
    rowGap = sideGapWord(rowRaw);
  }
  let colsRaw = sidePickGridValue(gs, ['gridTemplateColumns', 'grid-template-columns']);
  let rowsRaw = sidePickGridValue(gs, ['gridTemplateRows', 'grid-template-rows']);
  const templateRaw = sidePickGridValue(gs, ['gridTemplate', 'grid-template']);
  if (typeof templateRaw === 'string' && templateRaw.indexOf('/') >= 0) {
    const parts = sideSplitSlashes(templateRaw);
    if (parts.length === 2) {
      if (rowsRaw === undefined) rowsRaw = parts[0].trim();
      if (colsRaw === undefined) colsRaw = parts[1].trim();
    }
  }
  const autoColsRaw = sidePickGridValue(gs, ['gridAutoColumns', 'grid-auto-columns']);
  const autoRowsRaw = sidePickGridValue(gs, ['gridAutoRows', 'grid-auto-rows']);
  const autoFlowRaw = sidePickGridValue(gs, ['gridAutoFlow', 'grid-auto-flow', 'autoFlow']);
  let colStartRaw = sidePickGridValue(gs, ['gridColumnStart', 'grid-column-start']);
  let colEndRaw = sidePickGridValue(gs, ['gridColumnEnd', 'grid-column-end']);
  let rowStartRaw = sidePickGridValue(gs, ['gridRowStart', 'grid-row-start']);
  let rowEndRaw = sidePickGridValue(gs, ['gridRowEnd', 'grid-row-end']);
  const gridColumnRaw = sidePickGridValue(gs, ['gridColumn', 'grid-column']);
  if (gridColumnRaw !== undefined) {
    const shorthand = sideLineShorthand(gridColumnRaw);
    if (shorthand) {
      if (colStartRaw === undefined) colStartRaw = shorthand.start;
      if (colEndRaw === undefined) colEndRaw = shorthand.end;
    }
  }
  const gridRowRaw = sidePickGridValue(gs, ['gridRow', 'grid-row']);
  if (gridRowRaw !== undefined) {
    const shorthand = sideLineShorthand(gridRowRaw);
    if (shorthand) {
      if (rowStartRaw === undefined) rowStartRaw = shorthand.start;
      if (rowEndRaw === undefined) rowEndRaw = shorthand.end;
    }
  }
  const gridAreaRaw = sidePickGridValue(gs, ['gridArea', 'grid-area']);
  if (gridAreaRaw !== undefined) {
    const expanded = sideGridAreaShorthand(gridAreaRaw);
    if (expanded) {
      if (rowStartRaw === undefined) rowStartRaw = expanded.rowStart;
      if (colStartRaw === undefined) colStartRaw = expanded.colStart;
      if (rowEndRaw === undefined) rowEndRaw = expanded.rowEnd;
      if (colEndRaw === undefined) colEndRaw = expanded.colEnd;
    }
  }
  const columns = ust1TrackListFromRaw(colsRaw, ctx);
  const rows = ust1TrackListFromRaw(rowsRaw, ctx);
  const autoColumns = ust1TrackListFromRaw(autoColsRaw, ctx);
  const autoRows = ust1TrackListFromRaw(autoRowsRaw, ctx);
  const autoFlow = ust1GridAutoFlowBits(autoFlowRaw);
  const columnStart = ust1GridLineFromRaw(colStartRaw, ctx);
  const columnEnd = ust1GridLineFromRaw(colEndRaw, ctx);
  const rowStart = ust1GridLineFromRaw(rowStartRaw, ctx);
  const rowEnd = ust1GridLineFromRaw(rowEndRaw, ctx);
  const hasExt = autoFlow !== 0 || columnStart !== null || columnEnd !== null
    || rowStart !== null || rowEnd !== null || autoColumns !== null || autoRows !== null;
  if (columns === null && rows === null && !hasExt) return { gridRow: null, columnGap, rowGap };
  const row = { axis: SIDE_V2_GRID_AXIS.columns, tracks: [], columnTracks: [], rowTracks: [] };
  if (columns !== null && rows !== null) {
    row.axis = SIDE_V2_GRID_AXIS.both;
    row.tracks = columns;
    row.columnTracks = columns;
    row.rowTracks = rows;
  } else if (columns !== null) {
    row.axis = SIDE_V2_GRID_AXIS.columns;
    row.tracks = columns;
  } else if (rows !== null) {
    row.axis = SIDE_V2_GRID_AXIS.rows;
    row.tracks = rows;
  } else {
    // Placement/auto-flow-only hook data: UST1 gridTracks rows require a
    // non-empty template list, so carry one auto track (for a grid child the
    // template is unused; for a container it names the implicit auto track).
    row.axis = SIDE_V2_GRID_AXIS.columns;
    row.tracks = [ust1AutoTrackNode()];
  }
  if (autoFlow !== 0) row.autoFlow = autoFlow;
  if (columnStart !== null) row.columnStart = columnStart;
  if (columnEnd !== null) row.columnEnd = columnEnd;
  if (rowStart !== null) row.rowStart = rowStart;
  if (rowEnd !== null) row.rowEnd = rowEnd;
  if (autoColumns !== null) row.autoColumns = autoColumns;
  if (autoRows !== null) row.autoRows = autoRows;
  if (hasExt) row.flags = UST1_GRID_FLAG_EXPLICIT;
  return { gridRow: row, columnGap, rowGap };
}

const SIDE_TABLE_KEYWORDS = Object.freeze({
  tableLayout: Object.freeze(['auto', 'fixed']),
  borderCollapse: Object.freeze(['separate', 'collapse']),
  captionSide: Object.freeze(['top', 'bottom']),
  emptyCells: Object.freeze(['show', 'hide']),
});

const SIDE_CLEAN_KEYWORD_MEMO = new Map();
const IMPORTANT_TAIL_RE = /\s*!important\s*$/i;
function sideCleanKeyword(raw) {
  if (typeof raw !== 'string') return '';
  const hit = SIDE_CLEAN_KEYWORD_MEMO.get(raw);
  if (hit !== undefined) return hit;
  const s = raw.trim().replace(IMPORTANT_TAIL_RE, '').trim().toLowerCase();
  if (SIDE_CLEAN_KEYWORD_MEMO.size >= 512) SIDE_CLEAN_KEYWORD_MEMO.clear();
  SIDE_CLEAN_KEYWORD_MEMO.set(raw, s);
  return s;
}

function sideSpacingTokenPx(token, fontSize, rootFontSize, viewport) {
  const m = /^([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|vw|vh)?$/i.exec(String(token).trim());
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0) return null;
  const unit = (m[2] || 'px').toLowerCase();
  let px = v;
  if (unit === 'em') px = v * (Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16);
  else if (unit === 'rem') px = v * (Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16);
  else if (unit === 'vw') px = (v * viewport.width) / 100;
  else if (unit === 'vh') px = (v * viewport.height) / 100;
  return Number.isFinite(px) && px >= 0 ? px : null;
}

function sideBorderSpacingPx(raw, fontSize, rootFontSize, viewport) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? { x: raw, y: raw } : null;
  }
  if (typeof raw === 'object') {
    const x = Number(safeGet(raw, 'x'));
    const yRaw = safeGet(raw, 'y');
    const y = yRaw === undefined || yRaw === null ? x : Number(yRaw);
    return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 ? { x, y } : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim();
  if (!text) return null;
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 2) return null;
  const vals = [];
  for (const token of tokens) {
    const px = sideSpacingTokenPx(token, fontSize, rootFontSize, viewport);
    if (px === null) return null;
    vals.push(px);
  }
  return vals.length === 2 ? { x: vals[0], y: vals[1] } : { x: vals[0], y: vals[0] };
}

function ust1LengthPx(value) {
  return { value, unit: V2_SIDE_UNIT.px };
}

function ust1UnsetLength() {
  return { value: 0, unit: V2_SIDE_UNIT.unset };
}

// Stable structural key for deduplicating synthesized rows against emitted rows
// (UST1 non-canonical encode rejects duplicate rows fail-closed). The memo only
// caches the raw JSON string form of a string/key (`JSON.stringify(x)`); the
// `s` value prefix is applied per call site so string values and object keys
// never share a prefixed entry.
const UST1_JSON_KEY_MEMO = new Map();
function ust1JsonMemo(text) {
  let quoted = UST1_JSON_KEY_MEMO.get(text);
  if (quoted === undefined) {
    quoted = JSON.stringify(text);
    if (UST1_JSON_KEY_MEMO.size >= 512) UST1_JSON_KEY_MEMO.clear();
    UST1_JSON_KEY_MEMO.set(text, quoted);
  }
  return quoted;
}
function ust1RowKey(value, parts = null, depth = 0) {
  if (parts != null) {
    parts.push(ust1RowKey(value));
    return "";
  }
  if (value === null || value === undefined) return "n";
  const t = typeof value;
  if (t === "number") return "#" + (Object.is(value, -0) || value === 0 ? 0 : value);
  if (t === "boolean") return value ? "t" : "f";
  if (t === "string") return "s" + ust1JsonMemo(value);
  if (Array.isArray(value)) {
    let s = "[";
    const len = value.length;
    for (let i = 0; i < len; i += 1) {
      if (i > 0) s += ",";
      if (i in value) s += ust1RowKey(value[i]);
    }
    return s + "]";
  }
  if (t === "object") {
    const keys = Object.keys(value);
    let sorted = true;
    for (let i = 1; i < keys.length; i += 1) {
      if (keys[i - 1] > keys[i]) { sorted = false; break; }
    }
    if (!sorted) keys.sort();
    let s = "{";
    let first = true;
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const v = value[k];
      if (v === undefined) continue;
      if (!first) s += ",";
      first = false;
      s += ust1JsonMemo(k) + ":" + ust1RowKey(v);
    }
    return s + "}";
  }
  return "u";
}

// Sorted own-key list for a forwarded resolver row (computed once after all
// per-kind remaps/deletes) so the per-pass key cache avoids Object.keys + sort
// on the row when its key is reused later in the same pass.
function ust1SortedOwnKeys(row) {
  const keys = Object.keys(row);
  let sorted = true;
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i - 1] > keys[i]) { sorted = false; break; }
  }
  if (!sorted) keys.sort();
  return keys;
}
function ust1RowKeyWithFields(row, keys) {
  let s = "{";
  let first = true;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = row[k];
    if (v === undefined) continue;
    if (!first) s += ",";
    first = false;
    s += ust1JsonMemo(k) + ":" + ust1RowKey(v);
  }
  return s + "}";
}

// Collect table formatting declarations from the legacy style-field / hook
// channels into one UST1 tableStyles row (null when nothing is declared).
function collectUst1TableHookRow(node, record, env, ctx) {
  const state = { tableLayout: null, borderCollapse: null, borderSpacing: null, captionSide: null, emptyCells: null };
  const applyOne = (prop, raw) => {
    if (prop === 'tableLayout' || prop === 'table-layout') {
      const kw = sideCleanKeyword(raw);
      if (SIDE_TABLE_KEYWORDS.tableLayout.indexOf(kw) >= 0) state.tableLayout = kw;
    } else if (prop === 'borderCollapse' || prop === 'border-collapse') {
      const kw = sideCleanKeyword(raw);
      if (SIDE_TABLE_KEYWORDS.borderCollapse.indexOf(kw) >= 0) state.borderCollapse = kw;
    } else if (prop === 'captionSide' || prop === 'caption-side') {
      const kw = sideCleanKeyword(raw);
      if (SIDE_TABLE_KEYWORDS.captionSide.indexOf(kw) >= 0) state.captionSide = kw;
    } else if (prop === 'emptyCells' || prop === 'empty-cells') {
      const kw = sideCleanKeyword(raw);
      if (SIDE_TABLE_KEYWORDS.emptyCells.indexOf(kw) >= 0) state.emptyCells = kw;
    } else if (prop === 'borderSpacing' || prop === 'border-spacing') {
      const parsed = sideBorderSpacingPx(raw, ctx.fontSize, ctx.rootFontSize, ctx.viewport);
      if (parsed) state.borderSpacing = parsed;
    }
  };
  const applySource = (src) => {
    if (src === null || src === undefined || typeof src !== 'object') return;
    try {
      const readKey = (camel, kebab) => {
        const a = safeGet(src, camel);
        if (a !== undefined && a !== null) return a;
        return safeGet(src, kebab);
      };
      applyOne('tableLayout', readKey('tableLayout', 'table-layout'));
      applyOne('borderCollapse', readKey('borderCollapse', 'border-collapse'));
      applyOne('borderSpacing', readKey('borderSpacing', 'border-spacing'));
      applyOne('captionSide', readKey('captionSide', 'caption-side'));
      applyOne('emptyCells', readKey('emptyCells', 'empty-cells'));
      const css = safeGet(src, 'cssText');
      if (typeof css === 'string' && css) {
        const decls = css.split(';');
        for (const decl of decls) {
          const idx = decl.indexOf(':');
          if (idx < 0) continue;
          applyOne(decl.slice(0, idx).trim().toLowerCase(), decl.slice(idx + 1).trim());
        }
      }
      const getProp = safeGet(src, 'getPropertyValue');
      if (typeof getProp === 'function') {
        for (const prop of ['table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells']) {
          let v;
          try { v = getProp.call(src, prop); } catch (_getErr) { v = undefined; }
          if (typeof v === 'string' && v.trim()) applyOne(prop, v);
        }
      }
    } catch (_tableSourceErr) { /* ignore malformed style fields */ }
  };
  applySource(record);
  if (node && typeof node === 'object') {
    applySource(safeGet(node, 'style'));
    const ts = safeGet(node, 'tableStyle');
    if (ts && typeof ts === 'object') applySource(ts);
    applySource(node);
  }
  if (env && typeof env.getTableStyle === 'function') {
    try {
      const hooked = env.getTableStyle(node);
      if (hooked && typeof hooked === 'object') {
        const inner = safeGet(hooked, 'tableStyle');
        applySource(inner && typeof inner === 'object' ? inner : hooked);
      }
    } catch (_tableHookErr) {
      if (isStyleKernelResolverError(_tableHookErr)) throw _tableHookErr;
    }
  }
  if (state.tableLayout === null && state.borderCollapse === null && state.borderSpacing === null
    && state.captionSide === null && state.emptyCells === null) return null;
  const spacing = state.borderSpacing;
  const equalSpacing = spacing ? Math.abs(spacing.x - spacing.y) < 1e-9 : false;
  return {
    tableLayout: state.tableLayout === 'fixed' ? SIDE_V2_TABLE_LAYOUT.fixed : SIDE_V2_TABLE_LAYOUT.auto,
    borderCollapse: state.borderCollapse === 'collapse' ? SIDE_V2_BORDER_COLLAPSE.collapse : SIDE_V2_BORDER_COLLAPSE.separate,
    borderSpacingX: spacing ? ust1LengthPx(spacing.x) : ust1UnsetLength(),
    borderSpacingY: spacing && !equalSpacing ? ust1LengthPx(spacing.y) : ust1UnsetLength(),
    borderSpacingCount: spacing ? (equalSpacing ? 1 : 2) : 0,
    captionSide: state.captionSide === 'bottom' ? SIDE_V2_CAPTION_SIDE.bottom : SIDE_V2_CAPTION_SIDE.top,
    emptyCells: state.emptyCells === 'hide' ? SIDE_V2_EMPTY_CELLS.hide : SIDE_V2_EMPTY_CELLS.show,
  };
}

// ---------------------------------------------------------------------------
// UST1 side-table document builder (resolver rows + synthesized hook rows)
// ---------------------------------------------------------------------------

function ust1CloneValue(value) {
  if (Array.isArray(value)) return value.map(ust1CloneValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = ust1CloneValue(value[key]);
    return out;
  }
  return value;
}

function createUst1TableBuilder() {
  const tables = {};
  for (const kind of UST1_SIDE_TABLES) tables[kind] = [];
  const strings = [];
  const stringIds = new Map();
  const intern = (text) => {
    if (typeof text !== 'string' || text.length === 0) return 0;
    const existing = stringIds.get(text);
    if (existing !== undefined) return existing;
    const id = strings.length + 1;
    strings.push(text);
    stringIds.set(text, id);
    return id;
  };
  const rowKeys = {};
  for (const kind of UST1_SIDE_TABLES) rowKeys[kind] = new Map();
  // Per-builder memo: row object -> canonical key string (live only until the
  // next layout pass discards this builder; row objects never cross passes).
  const keyCache = new Map();
  return { tables, strings, intern, pools: null, rowKeys, keyCache };
}

function ust1KeyForRow(ctx, row) {
  const cache = ctx.keyCache;
  const cached = cache.get(row);
  if (cached !== undefined) return cached;
  const key = ust1RowKey(row);
  cache.set(row, key);
  return key;
}

function ust1PushRow(ctx, kind, row) {
  const map = ctx.rowKeys[kind];
  const key = ust1KeyForRow(ctx, row);
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  ctx.tables[kind].push(row);
  const id = ctx.tables[kind].length;
  map.set(key, id);
  return id;
}

const UST1_POOL_CATEGORIES = Object.freeze(['resources', 'fontFamilies', 'keyframes', 'properties', 'gridLineNames']);
const UST1_TRACK_NAME_KEYS = Object.freeze(['min', 'max', 'fitValue']);
const UST1_TRACK_LIST_KEYS = Object.freeze(['tracks', 'columnTracks', 'rowTracks', 'autoColumns', 'autoRows']);
const UST1_GRID_LINE_KEYS = Object.freeze(['columnStart', 'columnEnd', 'rowStart', 'rowEnd']);

// Build id->string lookup arrays for UST1 pool remapping. The JS resolver keeps
// live string->1-based-id interner maps; the style kernel decodes 0-based
// string pool arrays on the side tables itself (id 1 -> raw[0]). Interner map
// entries win when present, and the kernel pool only fills gaps (string
// elements only; non-string pool entries keep the interner-only behavior).
function ust1CategoryPools(sideTables) {
  const pools = { resources: null, fontFamilies: null, keyframes: null, properties: null, gridLineNames: null };
  if (!sideTables || typeof sideTables !== 'object') return pools;
  let interner = null;
  try { interner = getStyleRecordV2Interner(sideTables); } catch (_internerErr) { interner = null; }
  for (const category of UST1_POOL_CATEGORIES) {
    let byId = null;
    let last = 0;
    const source = interner && typeof interner === 'object' ? interner[category] : null;
    if (source && typeof source.forEach === 'function') {
      try {
        if (source.size !== 0) {
          source.forEach((id, text) => {
            if (Number.isInteger(id) && id > 0 && typeof text === 'string') {
              if (!byId) byId = [];
              byId[id] = text;
              if (id > last) last = id;
            }
          });
        }
      } catch (_poolErr) { /* fall through to the kernel pool below */ }
    }
    const raw = sideTables[category];
    if (Array.isArray(raw) && raw.length > 0) {
      if (!byId) byId = new Array(raw.length + 1);
      for (let i = 0; i < raw.length; i += 1) {
        const value = raw[i];
        if (typeof value !== 'string' || value.length === 0) continue;
        if (typeof byId[i + 1] !== 'string') { byId[i + 1] = value; if (i + 1 > last) last = i + 1; }
      }
    }
    if (byId) { if (last === 0) byId = null; else if (byId.length !== last + 1) byId.length = last + 1; }
    pools[category] = byId;
  }
  return pools;
}

function ust1RemapStringId(ctx, category, id, label) {
  if (id === 0 || id === undefined || id === null) return 0;
  if (!Number.isInteger(id) || id < 0) {
    throw new RangeError('rust-layout: UST1 ' + label + ' string id is invalid');
  }
  const pool = ctx.pools ? ctx.pools[category] : null;
  const text = pool ? pool[id] : undefined;
  if (typeof text !== 'string') {
    throw new RangeError('rust-layout: UST1 stringPools.' + category + '[' + id + '] is missing (' + label + ')');
  }
  return ctx.intern(text);
}

function ust1RemapTrackNames(ctx, node, label, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 32) return;
  if (Array.isArray(node.nameIds)) {
    for (let i = 0; i < node.nameIds.length; i += 1) {
      node.nameIds[i] = ust1RemapStringId(ctx, 'gridLineNames', node.nameIds[i], label + '.nameIds[' + i + ']');
    }
  }
  for (let k = 0; k < UST1_TRACK_NAME_KEYS.length; k += 1) {
    const key = UST1_TRACK_NAME_KEYS[k];
    if (node[key] && typeof node[key] === 'object') {
      ust1RemapTrackNames(ctx, node[key], label + '.' + key, depth + 1);
    }
  }
  if (Array.isArray(node.tracks)) {
    for (let i = 0; i < node.tracks.length; i += 1) {
      ust1RemapTrackNames(ctx, node.tracks[i], label + '.tracks[' + i + ']', depth + 1);
    }
  }
}

// Forward the resolver's typed side tables 1:1 into the UST1 document (same
// row order => StyleRecord ref words 108..119 keep addressing the same rows).
// Category string ids are remapped into the single UST1 string pool.
function appendResolverUst1Tables(ctx, sideTables) {
  if (!sideTables || typeof sideTables !== 'object') return;
  ctx.pools = ust1CategoryPools(sideTables);
  for (const kind of UST1_SIDE_TABLES) {
    const rows = sideTables[kind];
    if (!Array.isArray(rows)) continue;
    for (let i = 0; i < rows.length; i += 1) {
      const row = ust1CloneValue(rows[i]);
      const label = kind + '[' + i + ']';
      switch (kind) {
        case 'images':
          row.resourceId = ust1RemapStringId(ctx, 'resources', row.resourceId, label);
          break;
        case 'filters':
        case 'backdropFilters':
          if (Array.isArray(row.steps)) {
            for (let s = 0; s < row.steps.length; s += 1) {
              row.steps[s].resourceId = ust1RemapStringId(ctx, 'resources', row.steps[s].resourceId, label + '.steps[' + s + ']');
            }
          }
          break;
        case 'textExtras':
          row.fontFamilyId = ust1RemapStringId(ctx, 'fontFamilies', row.fontFamilyId, label);
          break;
        case 'animations':
          if (Array.isArray(row.entries)) {
            for (let e = 0; e < row.entries.length; e += 1) {
              const entry = row.entries[e];
              entry.keyframesRef = ust1RemapStringId(ctx, 'keyframes', entry.keyframesRef, label + '.entries[' + e + ']');
              entry.propertyId = ust1RemapStringId(ctx, 'properties', entry.propertyId, label + '.entries[' + e + ']');
            }
          }
          break;
        case 'gridTracks': {
          // Dead wire fields removed by M224: never forward them.
          delete row.templateAreas;
          delete row.area;
          for (let k = 0; k < UST1_TRACK_LIST_KEYS.length; k += 1) {
            const key = UST1_TRACK_LIST_KEYS[k];
            if (Array.isArray(row[key])) {
              for (let t = 0; t < row[key].length; t += 1) {
                ust1RemapTrackNames(ctx, row[key][t], label + '.' + key + '[' + t + ']');
              }
            }
          }
          for (let k = 0; k < UST1_GRID_LINE_KEYS.length; k += 1) {
            const key = UST1_GRID_LINE_KEYS[k];
            if (row[key] && typeof row[key] === 'object') {
              row[key].name = ust1RemapStringId(ctx, 'gridLineNames', row[key].name, label + '.' + key + '.name');
            }
          }
          break;
        }
        default:
          break;
      }
      ctx.tables[kind].push(row);
      const key = ust1RowKeyWithFields(row, ust1SortedOwnKeys(row));
      ctx.keyCache.set(row, key);
      ctx.rowKeys[kind].set(key, ctx.tables[kind].length);
    }
  }
}

function ust1WordsFromBytes(bytes) {
  const words = new Uint32Array(bytes.length >>> 2);
  for (let i = 0; i < words.length; i += 1) {
    const b = i * 4;
    words[i] = (bytes[b] | (bytes[b + 1] << 8) | (bytes[b + 2] << 16) | (bytes[b + 3] << 24)) >>> 0;
  }
  return words;
}

// Last encoded non-canonical UST1 side-table stream for this engine session,
// keyed by the exact structural content that produced it. `encodeUst1` accepts
// only non-canonical (unsorted) input here, so equal row order + equal strings
// + equal `styleCount` always encode to identical bytes: a memo hit reuses the
// cached TypedArray without re-validating or re-encoding, while any row
// mutation/insert/removal/reorder, string pool change or styleCount change
// misses and re-encodes. Only the last encoding is kept (bounded memory) and
// the session release/dispose path clears it.
function encodeUst1SideTableWords(ctx, cache) {
  let hasRows = false;
  for (const kind of UST1_SIDE_TABLES) {
    if (ctx.tables[kind].length > 0) { hasRows = true; break; }
  }
  if (!hasRows) {
    if (cache) { cache.sig = null; cache.words = null; }
    return new Uint32Array(0);
  }
  let sig = '';
  for (let k = 0; k < UST1_SIDE_TABLES.length; k += 1) {
    const kind = UST1_SIDE_TABLES[k];
    const rows = ctx.tables[kind];
    sig += '[' + rows.length + '|';
    for (let i = 0; i < rows.length; i += 1) sig += ust1KeyForRow(ctx, rows[i]) + ';';
    sig += ']';
  }
  sig += '{' + ctx.strings.length + '|';
  for (let i = 0; i < ctx.strings.length; i += 1) sig += ctx.strings[i].length + ':' + ctx.strings[i] + '|';
  sig += '}0';
  if (cache && cache.words !== null && cache.sig === sig) return cache.words;
  const bytes = encodeUst1({ tables: ctx.tables, strings: ctx.strings, styleCount: 0 }, { canonical: false });
  const words = ust1WordsFromBytes(bytes);
  if (cache) { cache.sig = sig; cache.words = words; }
  return words;
}

// ---------------------------------------------------------------------------
// Engine factory
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ABI v3 handoff segments (`CAP_ARENA_HANDOFF`, ABI §11.7, M254)
// ---------------------------------------------------------------------------

const SEGMENT_ERROR_NAMES = Object.freeze([
  'OK', 'INVALID_ID', 'KIND_MISMATCH', 'LEN_MISMATCH', 'MISALIGNED',
  'STALE_GENERATION', 'STALE_EPOCH', 'TABLE_FULL_OR_OOM', 'INVALID_OWNER',
  'INVALID_ARGUMENT', 'UNSUPPORTED',
]);

function layoutHandoffContract(api) {
  const abiProbe = safeGet(api, CORE_ABI_EXPORT);
  const capProbe = safeGet(api, CORE_CAP_EXPORT);
  const coreProbes = typeof abiProbe === 'function' && typeof capProbe === 'function';
  let coreAbiVersion = null;
  let capabilities = null;
  if (coreProbes) {
    try {
      const abi = abiProbe();
      coreAbiVersion = typeof abi === 'number' && Number.isInteger(abi) ? (abi >>> 0) : null;
    } catch (_abiError) {
      coreAbiVersion = null;
    }
    try {
      const caps = capProbe();
      capabilities = typeof caps === 'number' && Number.isInteger(caps) ? (caps >>> 0) : null;
    } catch (_capError) {
      capabilities = null;
    }
  }
  const feature = coreProbes
    && coreAbiVersion === CORE_ABI_V5
    && capabilities !== null && (capabilities & CORE_CAP_ARENA_HANDOFF) !== 0;
  const hasExport = (name) => typeof safeGet(api, name) === 'function';
  const producer = feature
    && hasExport('air_layout_publish_segments')
    && hasExport('air_layout_segment_id');
  const consumer = feature
    && hasExport('air_layout_set_tree_from_segments')
    && hasExport('air_layout_set_side_tables_ust1_from_segment');
  return Object.freeze({
    coreProbes,
    coreAbiVersion,
    capabilities,
    feature,
    producer,
    consumer,
    available: producer && consumer,
  });
}

function layoutHandoffStatusError(stage, call, status) {
  const code = status >>> 0;
  if (code === LAYOUT_HANDOFF_SESSION_NOT_READY) {
    return new RustLayoutError(
      `rust-layout: ${call} rejected at ${stage}: session not ready (status 33)`,
      'AIR_LAYOUT_SESSION_NOT_READY',
      { stage, call, status: code },
    );
  }
  if (code === 32) {
    return new RustLayoutError(
      `rust-layout: ${call} rejected at ${stage}: invalid session handle (status 32)`,
      'AIR_LAYOUT_INVALID_HANDLE',
      { stage, call, status: code },
    );
  }
  const segmentCode = code - LAYOUT_HANDOFF_ERROR_BASE;
  if (segmentCode >= 0 && segmentCode <= 10) {
    const name = SEGMENT_ERROR_NAMES[segmentCode];
    return new RustLayoutError(
      `rust-layout: ${call} rejected at ${stage}: handoff ${name} (status ${code})`,
      'AIR_LAYOUT_HANDOFF_REJECTED',
      { stage, call, status: code, segmentError: segmentCode, segmentErrorName: name },
    );
  }
  return abiError(stage, call, code);
}

function expectHandoffOk(status, stage, call) {
  if ((status >>> 0) !== 0) throw layoutHandoffStatusError(stage, call, status >>> 0);
}

function resolveLayoutHandoffOption(api, raw) {
  if (raw === undefined || raw === null) return null;
  if (!isObjectLike(raw) || Array.isArray(raw)) {
    throw new RustLayoutError(
      'rust-layout: handoff option must be an object { styleRowsSegmentId, styleUst1SegmentId?, publishSegments? }',
      'AIR_LAYOUT_HANDOFF_INVALID',
      { stage: 'layout' },
    );
  }
  const contract = layoutHandoffContract(api);
  if (!contract.feature || !contract.consumer) {
    throw new RustLayoutError(
      'rust-layout: handoff segments require a core ABI v5 surface with CAP_ARENA_HANDOFF (0x1000) and the layout segment consumer exports',
      'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
      {
        stage: 'layout',
        coreAbiVersion: contract.coreAbiVersion,
        capabilities: contract.capabilities,
        requiredCapability: CORE_CAP_ARENA_HANDOFF,
      },
    );
  }
  const readId = (value, label, required) => {
    if (value === undefined || value === null) {
      if (required) {
        throw new RustLayoutError(
          `rust-layout: handoff.${label} is required`,
          'AIR_LAYOUT_HANDOFF_INVALID',
          { stage: 'layout', field: label },
        );
      }
      return null;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 0xffffffff) {
      throw new RustLayoutError(
        `rust-layout: handoff.${label} must be a live segment id (u32 >= 1), got ${String(value)}`,
        'AIR_LAYOUT_HANDOFF_INVALID',
        { stage: 'layout', field: label, value },
      );
    }
    return value >>> 0;
  };
  const styleRowsSegmentId = readId(raw.styleRowsSegmentId, 'styleRowsSegmentId', true);
  const styleUst1SegmentId = readId(raw.styleUst1SegmentId, 'styleUst1SegmentId', false);
  const publishSegments = raw.publishSegments === true;
  if (publishSegments && !contract.producer) {
    throw new RustLayoutError(
      'rust-layout: handoff.publishSegments requires air_layout_publish_segments / air_layout_segment_id exports',
      'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
      { stage: 'layout', missing: ['air_layout_publish_segments', 'air_layout_segment_id'] },
    );
  }
  return Object.freeze({ styleRowsSegmentId, styleUst1SegmentId, publishSegments });
}

const LAYOUT_SEGMENT_NAME_TO_KIND = Object.freeze({
  ROWS: LAYOUT_SEGMENT_KIND.ROWS,
  LAYOUT_ROWS: LAYOUT_SEGMENT_KIND.ROWS,
  LINES: LAYOUT_SEGMENT_KIND.LINES,
  LAYOUT_LINES: LAYOUT_SEGMENT_KIND.LINES,
  GLYPHS: LAYOUT_SEGMENT_KIND.GLYPHS,
  LAYOUT_GLYPHS: LAYOUT_SEGMENT_KIND.GLYPHS,
  TEXT_OUT: LAYOUT_SEGMENT_KIND.TEXT_OUT,
  LAYOUT_TEXT_OUT: LAYOUT_SEGMENT_KIND.TEXT_OUT,
  STICKY: LAYOUT_SEGMENT_KIND.STICKY,
  LAYOUT_STICKY: LAYOUT_SEGMENT_KIND.STICKY,
  PSEUDO: LAYOUT_SEGMENT_KIND.PSEUDO,
  LAYOUT_PSEUDO: LAYOUT_SEGMENT_KIND.PSEUDO,
  CLIP_WORDS: LAYOUT_SEGMENT_KIND.CLIP_WORDS,
  LAYOUT_CLIP_WORDS: LAYOUT_SEGMENT_KIND.CLIP_WORDS,
  TREE_LINKS: LAYOUT_SEGMENT_KIND.TREE_LINKS,
  LAYOUT_TREE_LINKS: LAYOUT_SEGMENT_KIND.TREE_LINKS,
  CHILDREN: LAYOUT_SEGMENT_KIND.CHILDREN,
  LAYOUT_CHILDREN: LAYOUT_SEGMENT_KIND.CHILDREN,
});

const layoutExtrasStrideCache = new WeakMap();

export function createRustLayout(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let resolved = resolveWasmBinding(opts);
  let wasmBinding = resolved.binding;
  let wasm = wasmBinding ? wasmBinding.api : null;
  let wasmError = resolved.error;
  let wasmValidated = false;
  let wasmValidationError = null;
  let sessionHandle = 0;
  let lastSubmission = null;
  let lastOutputSnapshot = null;
  // Last encoder signature + UST1 side-table words produced in this session
  // (cleared on releaseSession/dispose). Identity checked by content signature
  // only; the actual `air_layout_set_side_tables` upload still runs every pass.
  const sideTableEncodeCache = { sig: null, words: null };
  // M448: last successful layout pass row map for the `sticky-v1` solver:
  // input row -> node, output row -> input row, and the staged header
  // scroll/viewport used as the per-row default when a row is not overridden.
  let lastLayoutRows = null;
  let lastOutputOriginRows = null;
  let lastLayoutHeader = null;
  let disposed = false;
  // Reusable scratch buffers keyed by the requested length so repeated passes
  // at the same node/style/run counts stop reallocating the per-frame SoA
  // columns, snapshot tables and dirty-row scratch arrays. Every buffer here
  // is engine-private scratch; callers never observe these references.
  const scratchBuffers = new Map();
  // Cached memory views for the current `api.memory.buffer` generation. A wasm
  // memory growth detaches the old ArrayBuffer, so the identity check
  // (`buffer === api.memory.buffer`) is mandatory before any reuse.
  let cachedMemBuffer = null;
  let cachedDv = null;
  let cachedBytes = null;
  let cachedU32 = null;
  const cachedMemViewRecord = { dv: null, bytes: null, u32: null };
  // Zero-filled scratch array of exactly `len` elements, reused across passes
  // while the requested length matches `new Ctor(len)`'s fresh-allocation
  // contents.
  function reuseBuffer(key, len, Ctor) {
    const prev = scratchBuffers.get(key);
    if (prev !== undefined && prev.length === len && prev.ctor === Ctor) {
      if (len > 0) prev.buf.fill(0);
      return prev.buf;
    }
    const buf = new Ctor(len);
    scratchBuffers.set(key, { ctor: Ctor, length: len, buf });
    return buf;
  }
  function memViews(api) {
    const buffer = api.memory.buffer;
    if (buffer !== cachedMemBuffer) {
      cachedDv = new DataView(buffer);
      cachedBytes = new Uint8Array(buffer);
      cachedU32 = new Uint32Array(buffer);
      cachedMemBuffer = buffer;
      cachedMemViewRecord.dv = cachedDv;
      cachedMemViewRecord.bytes = cachedBytes;
      cachedMemViewRecord.u32 = cachedU32;
    }
    return cachedMemViewRecord;
  }
  let activeFontAssetAttempt = false;
  const stats = { nodeCount: 0, measuredTextNodes: 0, layoutPasses: 0 };

  function validateWasmBinding(binding) {
    const api = binding.api;
    const missing = missingExports(api);
    if (missing.length > 0) {
      return new RustLayoutError(
        `rust-layout: wasm module is missing ABI v2 exports: ${missing.join(', ')}`,
        'AIR_LAYOUT_WASM_INCOMPLETE',
        { stage: 'init', missing },
      );
    }
    try {
      checkLayoutAbiVersion(api);
      validateUnifiedCoreBinding(api, binding.wrapperCapabilities);
    } catch (err) {
      if (err instanceof RustLayoutError) return err;
      return new RustLayoutError(
        `rust-layout: wasm binding validation failed: ${err && err.message ? err.message : String(err)}`,
        'RUST_LAYOUT_ERROR',
        { stage: 'init', cause: err },
      );
    }
    return null;
  }

  // Cache ABI/capability validation failures per engine so getCapabilities()
  // reports the same fail-closed error that layout calls throw.
  function ensureValidatedBinding() {
    if (wasmValidated) return null;
    if (wasmValidationError) return wasmValidationError;
    if (!wasmBinding || !wasmBinding.api) return null;
    wasmValidationError = validateWasmBinding(wasmBinding);
    if (wasmValidationError) return wasmValidationError;
    wasmValidated = true;
    return null;
  }

  function ensureWasm() {
    if (wasmError) throw wasmError;
    if (!wasm) {
      resolved = resolveWasmBinding(opts);
      if (resolved.error) {
        wasmError = resolved.error;
        throw wasmError;
      }
      wasmBinding = resolved.binding;
      wasm = wasmBinding ? wasmBinding.api : null;
    }
    if (!wasm) {
      throw new RustLayoutError(
        'rust-layout: unified core air_layout_* ABI exports are required (pass layoutExports / layoutWasmBytes / layoutWasmModule)',
        'AIR_LAYOUT_WASM_REQUIRED',
        { stage: 'init' },
      );
    }
    const validationError = ensureValidatedBinding();
    if (validationError) throw validationError;
    return wasm;
  }

  function ensureSession(api) {
    if (!sessionHandle) {
      sessionHandle = api.air_layout_session_new() >>> 0;
      if (!sessionHandle) throw new RustLayoutError('rust-layout: air_layout_session_new returned 0', 'AIR_LAYOUT_SESSION_NEW_FAILED', { stage: 'session' });
    }
    return sessionHandle;
  }

  function releaseSession() {
    if (sessionHandle && wasm && typeof wasm.air_layout_session_free === 'function') {
      try { wasm.air_layout_session_free(sessionHandle); } catch (_freeError) { /* best-effort */ }
    }
    sessionHandle = 0;
    lastSubmission = null;
    lastOutputSnapshot = null;
    sideTableEncodeCache.sig = null;
    sideTableEncodeCache.words = null;
    for (let i = 0; i < snapSlots.length; i += 1) {
      const s = snapSlots[i];
      s.present = null;
      s.fields = null;
      s.lineOff = null;
      s.lineLen = null;
      s.lineStart = null;
      s.linesConcat = null;
      s.stickyFlat = null;
      s.stickyPresent = null;
    }
    lastLayoutRows = null;
    lastOutputOriginRows = null;
    lastLayoutHeader = null;
    sessionFontAssetSig = '';
    sessionFontAssetIds.clear();
    sessionFontAssetAssets = null;
  }

  // ---- M254: ABI v3 handoff segment producer/consumer surface ---------------
  function getHandoffCapabilities() {
    const api = ensureWasm();
    return layoutHandoffContract(api);
  }

  // ---- M401: TEXT-1 `text-layout-v1` kernel capability (default-off feature) --
  // Feature-detect the 5 additive `air_layout_text_*` exports on the resolved
  // layout wasm binding (standalone-only; not in core_embed). The committed
  // default dist (34 air_layout_* exports) reports `available: false` with the
  // 5 missing export names, so hosts can keep the pure-JS text-layout oracle.
  function getTextLayoutCapabilities() {
    let binding = wasmBinding;
    let error = wasmError;
    if (!binding && !error) {
      const refreshed = resolveWasmBinding(opts);
      binding = refreshed.binding;
      error = refreshed.error;
    }
    if (!error && binding && binding.api) {
      error = binding === wasmBinding ? ensureValidatedBinding() : validateWasmBinding(binding);
    }
    const api = binding ? binding.api : null;
    if (!api || error) {
      return Object.freeze({
        available: false,
        abiVersion: null,
        missing: TEXT_LAYOUT_KERNEL_ABI.FUNCTIONS.slice(),
        missingSessionExports: TEXT_LAYOUT_KERNEL_ABI.SESSION_FUNCTIONS.slice(),
        reason: error ? 'layout-binding-unavailable' : 'wasm-unavailable',
        error: error ? { code: error.code || 'RUST_LAYOUT_ERROR', message: error.message } : null,
      });
    }
    const detection = detectTextLayoutKernel({ exports: api, memory: api.memory });
    return Object.freeze({ ...detection, layoutBindingAvailable: true });
  }

  /**
   * Create a `text-layout-v1` kernel facade (M401) over this engine's resolved
   * layout wasm exports/memory. Validates the layout binding first (the same
   * fail-closed ABI/capability checks as `layoutTree`), then delegates to
   * `createTextLayoutKernel` from `src/air-font/text-layout.mjs`; pass
   * `{ fontAssetBytes, fontAssetId?, sessionHandle? }` in `kernelOptions`.
   * Fails closed with `TextLayoutKernelError` (`MISSING_EXPORTS`) when the
   * loaded wasm lacks the `text-layout-v1` feature exports.
   */
  function createTextLayoutKernel(kernelOptions = {}) {
    const api = ensureWasm();
    return createTextLayoutKernelAdapter({ exports: api, memory: api.memory }, kernelOptions);
  }

  // ---- M448: STICKY-1 `sticky-v1` kernel capability (default-off feature) ----
  // Feature-detect the 4 additive `air_layout_sticky_*` exports on the resolved
  // layout wasm binding (standalone-only; not in core_embed). The committed
  // default dist (34 air_layout_* exports) reports `available: false` with the
  // 4 missing export names, so the runtime keeps its pure-JS sticky oracle.
  function getStickyCapabilities() {
    let binding = wasmBinding;
    let error = wasmError;
    if (!binding && !error) {
      const refreshed = resolveWasmBinding(opts);
      binding = refreshed.binding;
      error = refreshed.error;
    }
    if (!error && binding && binding.api) {
      error = binding === wasmBinding ? ensureValidatedBinding() : validateWasmBinding(binding);
    }
    const api = binding ? binding.api : null;
    if (!api || error) {
      return Object.freeze({
        available: false,
        strideU32: null,
        missing: STICKY_V1_EXPORTS.slice(),
        reason: error ? 'layout-binding-unavailable' : 'wasm-unavailable',
        error: error ? { code: error.code || 'RUST_LAYOUT_ERROR', message: error.message } : null,
      });
    }
    const missing = missingStickyV1Exports(api);
    if (missing.length > 0) {
      return Object.freeze({
        available: false,
        strideU32: null,
        missing,
        reason: 'missing-exports',
        layoutBindingAvailable: true,
      });
    }
    let strideU32 = null;
    try {
      strideU32 = api.air_layout_sticky_disp_stride_u32() >>> 0;
    } catch (_stickyStrideError) {
      strideU32 = null;
    }
    if (strideU32 !== STICKY_DISP_STRIDE_WORDS) {
      return Object.freeze({
        available: false,
        strideU32,
        missing: [],
        reason: 'unexpected-stride',
        layoutBindingAvailable: true,
      });
    }
    return Object.freeze({
      available: true,
      strideU32,
      missing: [],
      reason: null,
      layoutBindingAvailable: true,
    });
  }

  /**
   * Solve the `sticky-v1` displacement table over the last successful layout
   * pass without reflowing (no layout output / `relayout_count` / generation
   * change). `rows` is either a `Map` keyed by node object or an array indexed
   * by input row; entries are `{ scrollX, scrollY, viewX?, viewY?, viewW,
   * viewH }` (rows without an entry use the last layout header scroll and
   * viewport). Returns `null` when the loaded wasm lacks the `sticky-v1`
   * exports or no layout output exists; throws `RustLayoutError` on kernel
   * rejection (status 36 invalid row / 40 sticky solver error, atomic
   * keep-old). The decoded result is `{ strideU32, rows: [{ nodeRow,
   * originRow, node, dx, dy, flags }], byNode: Map<node, { dx, dy, flags,
   * nodeRow }> }`, where `dx`/`dy` are the kernel's composed ancestor-or-self
   * totals and `flags` are the row's own `STICKY_FLAG_*` bits.
   */
  function solveStickyDisplacements(rows) {
    if (disposed) {
      throw new RustLayoutError('rust-layout: layout engine has been disposed', 'AIR_LAYOUT_DISPOSED', { stage: 'sticky' });
    }
    let api = null;
    try {
      api = ensureWasm();
    } catch (_stickyWasmError) {
      return null;
    }
    if (!hasAllStickyV1Exports(api)) return null;
    const originRowsTable = lastOutputOriginRows;
    if (!sessionHandle || !lastLayoutRows || !originRowsTable || originRowsTable.length === 0) return null;
    const outRows = originRowsTable.length;
    const lastLayoutRowCount = lastLayoutRows.length;
    const hasOverrideInput = rows !== undefined && rows !== null;
    const byNodeInput = hasOverrideInput && rows instanceof Map ? rows : null;
    const listInput = hasOverrideInput && !byNodeInput && (Array.isArray(rows) || ArrayBuffer.isView(rows)) ? rows : null;
    if (hasOverrideInput && !byNodeInput && !listInput) {
      throw new RustLayoutError(
        'rust-layout: solveStickyDisplacements rows must be a Map keyed by node or an array indexed by input row',
        'AIR_LAYOUT_STICKY_ROWS_INVALID',
        { stage: 'sticky' },
      );
    }
    if (!hasOverrideInput) {
      // row_count == 0 clears per-row overrides and re-solves from the header
      // scroll/viewport (same output rows; atomic keep-old on failure).
      const clearStatus = api.air_layout_sticky_set_scroll(sessionHandle, 0, 0) >>> 0;
      if (clearStatus !== 0) throw abiError('sticky', 'air_layout_sticky_set_scroll', clearStatus);
    } else {
      const header = lastLayoutHeader;
      const headerScrollX = header ? header.scrollX : 0;
      const headerScrollY = header ? header.scrollY : 0;
      const headerW = header ? header.width : 0;
      const headerH = header ? header.height : 0;
      const rowBytes = STICKY_SCROLL_STRIDE_WORDS * 4;
      const basePtr = stageInputArena(api, outRows * rowBytes + 64);
      const view = memViews(api).dv;
      for (let outRow = 0, p = basePtr; outRow < outRows; outRow += 1, p += rowBytes) {
        const originRow = originRowsTable[outRow];
        const inRange = originRow >= 0 && originRow < lastLayoutRowCount;
        let rawEntry;
        if (byNodeInput) {
          const node = inRange ? lastLayoutRows[originRow] : null;
          rawEntry = node ? byNodeInput.get(node) : undefined;
        } else {
          rawEntry = inRange && originRow < listInput.length ? listInput[originRow] : undefined;
        }
        if (rawEntry === undefined || rawEntry === null) {
          view.setUint32(p, outRow, true);
          view.setFloat32(p + 4, headerScrollX, true);
          view.setFloat32(p + 8, headerScrollY, true);
          view.setFloat32(p + 12, 0, true);
          view.setFloat32(p + 16, 0, true);
          view.setFloat32(p + 20, headerW, true);
          view.setFloat32(p + 24, headerH, true);
        } else {
          const entry = stickyScrollEntryOf(rawEntry);
          view.setUint32(p, outRow, true);
          view.setFloat32(p + 4, entry.scrollX, true);
          view.setFloat32(p + 8, entry.scrollY, true);
          view.setFloat32(p + 12, entry.viewX, true);
          view.setFloat32(p + 16, entry.viewY, true);
          view.setFloat32(p + 20, entry.viewW, true);
          view.setFloat32(p + 24, entry.viewH, true);
        }
        view.setUint32(p + 28, 0, true);
      }
      const status = api.air_layout_sticky_set_scroll(sessionHandle, basePtr, outRows) >>> 0;
      if (status !== 0) throw abiError('sticky', 'air_layout_sticky_set_scroll', status);
    }
    const strideU32 = api.air_layout_sticky_disp_stride_u32() >>> 0;
    const strideBytes = strideU32 * 4;
    const count = api.air_layout_sticky_disp_count(sessionHandle) >>> 0;
    const ptr = api.air_layout_sticky_disp_ptr(sessionHandle) >>> 0;
    const decoded = new Array(count > 0 && ptr !== 0 ? count : 0);
    const byNode = new Map();
    if (count > 0 && ptr !== 0) {
      const out = memViews(api).dv;
      const layoutRowCount = lastLayoutRows.length;
      for (let i = 0, base = ptr; i < count; i += 1, base += strideBytes) {
        const nodeRow = out.getUint32(base, true);
        const dx = out.getFloat32(base + 4, true);
        const dy = out.getFloat32(base + 8, true);
        const flags = out.getUint32(base + 12, true);
        const originRow = i < outRows ? originRowsTable[i] : -1;
        const node = originRow >= 0 && originRow < layoutRowCount ? lastLayoutRows[originRow] : null;
        decoded[i] = { nodeRow, originRow, node, dx, dy, flags };
        if (node) byNode.set(node, { dx, dy, flags, nodeRow });
      }
    }
    return Object.freeze({ strideU32, rows: decoded, byNode });
  }

  // M448: solver facade attached to each layout result's `sticky` Map when the
  // resolved wasm carries the `sticky-v1` exports; `null` otherwise.
  function stickySolverFacade(api) {
    if (!hasAllStickyV1Exports(api)) return null;
    return Object.freeze({
      available: true,
      strideU32: STICKY_DISP_STRIDE_WORDS,
      solve: (rows) => solveStickyDisplacements(rows),
    });
  }

  /**
   * Publish the session output rows as the 9 ABI v3 layout handoff segments
   * (kinds 3,4,5,6,8,9,10,11,12) through `air_layout_publish_segments` and
   * return their live segment ids. Fail-closed when the core is not ABI v3
   * with CAP_ARENA_HANDOFF or when no layout pass has produced output yet.
   */
  function publishSegments() {
    const api = ensureWasm();
    const contract = layoutHandoffContract(api);
    if (!contract.feature || !contract.producer) {
      throw new RustLayoutError(
        'rust-layout: handoff segments require a core ABI v5 surface with CAP_ARENA_HANDOFF (0x1000) and air_layout_publish_segments / air_layout_segment_id',
        'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
        {
          stage: 'publish',
          coreAbiVersion: contract.coreAbiVersion,
          capabilities: contract.capabilities,
          requiredCapability: CORE_CAP_ARENA_HANDOFF,
        },
      );
    }
    if (!sessionHandle) {
      throw new RustLayoutError(
        'rust-layout: publishSegments requires a layout pass first (no session output)',
        'AIR_LAYOUT_SESSION_NOT_READY',
        { stage: 'publish' },
      );
    }
    const status = api.air_layout_publish_segments(sessionHandle) >>> 0;
    if (status !== 0) throw layoutHandoffStatusError('publish', 'air_layout_publish_segments', status);
    const ids = {};
    const byKind = {};
    for (let i = 0; i < LAYOUT_SEGMENT_KIND_ENTRIES.length; i += 1) {
      const entry = LAYOUT_SEGMENT_KIND_ENTRIES[i];
      const name = entry[0];
      const kind = entry[1];
      const id = api.air_layout_segment_id(sessionHandle, kind) >>> 0;
      if (id === 0) {
        throw new RustLayoutError(
          `rust-layout: air_layout_publish_segments succeeded but kind ${kind} (${name}) has no live segment id`,
          'AIR_LAYOUT_HANDOFF_REJECTED',
          { stage: 'publish', kind, segmentErrorName: 'INVALID_ID' },
        );
      }
      ids[entry[2]] = id;
      byKind[kind] = id;
    }
    return Object.freeze({ ...ids, byKind: Object.freeze(byKind) });
  }

  /** Live segment id for a layout output kind (3..6, 8..12); 0 when none. */
  function segmentId(kind) {
    const api = ensureWasm();
    const contract = layoutHandoffContract(api);
    if (!contract.feature || !contract.producer) {
      throw new RustLayoutError(
        'rust-layout: handoff segments require a core ABI v5 surface with CAP_ARENA_HANDOFF (0x1000) and air_layout_segment_id',
        'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
        {
          stage: 'segmentId',
          coreAbiVersion: contract.coreAbiVersion,
          capabilities: contract.capabilities,
          requiredCapability: CORE_CAP_ARENA_HANDOFF,
        },
      );
    }
    let numeric = null;
    if (typeof kind === 'number') {
      numeric = Object.values(LAYOUT_SEGMENT_KIND).includes(kind) ? kind : null;
    } else if (typeof kind === 'string') {
      const upper = kind.toUpperCase();
      numeric = LAYOUT_SEGMENT_NAME_TO_KIND[upper] !== undefined ? LAYOUT_SEGMENT_NAME_TO_KIND[upper] : null;
    }
    if (numeric === null) {
      throw new RustLayoutError(
        `rust-layout: segmentId expects a layout output kind (3..6, 8..12), got ${String(kind)}`,
        'AIR_LAYOUT_HANDOFF_INVALID',
        { stage: 'segmentId', kind },
      );
    }
    if (!sessionHandle) return 0;
    return api.air_layout_segment_id(sessionHandle, numeric) >>> 0;
  }

  // ---- M192: FontAsset registration (`air_layout_register_font_asset`) ------
  // Per-session FontAsset registry: ids are 1..N in declaration order; the
  // primary entry (or the first entry) is the Header.font_asset_id default and
  // family-bound entries are selected per text run by the requested CSS family
  // list. Registration stages FAF1 bytes through the shared Layout slot, so it
  // runs before the main input arena is written.
  const fontAssetBytesTokens = new WeakMap();
  const fontAssetDecodeCache = new WeakMap();
  let sessionFontAssetSig = '';
  const sessionFontAssetIds = new Map();
  let sessionFontAssetAssets = null;

  function fontAssetBytesToken(bytes) {
    let token = fontAssetBytesTokens.get(bytes);
    if (token === undefined) {
      let hash = 0x811c9dc5;
      for (let i = 0; i < bytes.length; i += 1) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193);
      }
      token = `${bytes.byteLength}:${hash >>> 0}`;
      fontAssetBytesTokens.set(bytes, token);
    }
    return token;
  }

  function toFontAssetBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof ArrayBuffer !== 'undefined' && typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return null;
  }

  function normalizeFontAssetSources(raw) {
    if (raw === undefined || raw === null) return [];
    const out = [];
    const add = (value, familyHint) => {
      if (value === undefined || value === null) return;
      let family = typeof familyHint === 'string' && familyHint.trim() !== '' ? familyHint.trim() : null;
      let primary = false;
      let weight;
      let style;
      let input = value;
      if (input && typeof input === 'object' && !Array.isArray(input) && toFontAssetBytes(input) === null) {
        primary = input.primary === true;
        const rawWeight = input.weight !== undefined ? input.weight : input.fontWeight;
        const rawStyle = input.style !== undefined ? input.style : input.fontStyle;
        if (rawWeight !== undefined && rawWeight !== null && rawWeight !== '') {
          weight = normalizeFontAssetWeight(rawWeight, 400);
        }
        if (typeof rawStyle === 'string' && rawStyle.trim() !== '') {
          style = normalizeFontAssetStyle(rawStyle);
        }
        if (input.codePoints === undefined && input.advances === undefined && input.advancesUnits === undefined
          && (input.bytes !== undefined || input.asset !== undefined || input.fontAsset !== undefined)) {
          const inner = input.bytes !== undefined ? input.bytes
            : (input.asset !== undefined ? input.asset : input.fontAsset);
          if (!family) {
            const f = input.family !== undefined ? input.family : input.fontFamily;
            if (typeof f === 'string' && f.trim() !== '') family = f.trim();
          }
          input = inner;
        } else if (!family) {
          const f = input.family !== undefined ? input.family : input.fontFamily;
          if (typeof f === 'string' && f.trim() !== '') family = f.trim();
        }
      }
      let bytes = toFontAssetBytes(input);
      if (bytes === null) {
        try {
          bytes = encodeFontAsset(input);
        } catch (_encodeError) {
          bytes = null;
        }
      }
      if (!bytes || bytes.byteLength === 0) return;
      let decoded = fontAssetDecodeCache.get(bytes);
      if (decoded === undefined) {
        try { decoded = decodeFontAsset(bytes); } catch (_decodeError) { decoded = null; }
        fontAssetDecodeCache.set(bytes, decoded);
      }
      if (!decoded) return;
      out.push({
        family,
        familyKey: family ? normalizeFontFamilyKey(family) : '',
        primary,
        weight: weight !== undefined ? weight : 400,
        style: style !== undefined ? style : 'normal',
        bytes,
        decoded,
      });
    };
    const isAssetValue = (value) => value !== null && typeof value === 'object'
      && (value.codePoints !== undefined || value.advances !== undefined || value.advancesUnits !== undefined);
    const isDescriptor = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
      && toFontAssetBytes(value) === null
      && (value.bytes !== undefined || value.asset !== undefined || value.fontAsset !== undefined);
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i += 1) add(raw[i], null);
    } else if (typeof Map !== 'undefined' && raw instanceof Map) {
      for (const [family, value] of raw) add(value, typeof family === 'string' ? family : null);
    } else if (toFontAssetBytes(raw) !== null || isAssetValue(raw) || isDescriptor(raw)) {
      add(raw, null);
    } else if (raw && typeof raw === 'object') {
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i += 1) add(raw[keys[i]], keys[i]);
    }
    return out;
  }

  function buildFontAssetPlan(env) {
    const co = env && env.co ? env.co : {};
    let multiRaw = safeGet(co, 'fontAssets');
    if (multiRaw === undefined || multiRaw === null) multiRaw = safeGet(opts, 'fontAssets');
    if (multiRaw === undefined || multiRaw === null) {
      const getter = typeof safeGet(co, 'getFontAssets') === 'function'
        ? safeGet(co, 'getFontAssets')
        : (typeof safeGet(opts, 'getFontAssets') === 'function' ? safeGet(opts, 'getFontAssets') : null);
      if (getter) {
        try { multiRaw = getter(); } catch (_getterError) { multiRaw = null; }
      }
    }
    let primaryRaw = safeGet(co, 'fontAsset');
    if (primaryRaw === undefined || primaryRaw === null) primaryRaw = safeGet(opts, 'fontAsset');
    // The primary FontAsset and the fallback list are independent slots (the
    // adapter injects the primary via `fontAsset` and fallbacks via
    // `fontAssets`); both must reach the registered plan or a non-empty
    // fallback array silently drops the CJK-covering primary.
    const primaryList = normalizeFontAssetSources(primaryRaw);
    for (let i = 0; i < primaryList.length; i += 1) primaryList[i].primary = true;
    const multiList = normalizeFontAssetSources(multiRaw);
    const assets = [];
    const seenTokens = new Map();
    const pushUnique = (asset) => {
      // Byte-identical faces with different descriptors (e.g. same FAF1 registered as
      // weight 400 and weight 700) must keep separate asset entries so both faces exist.
      const token = `${fontAssetBytesToken(asset.bytes)}#${asset.weight}#${asset.style}`;
      const existing = seenTokens.get(token);
      if (existing !== undefined) {
        if (asset.primary) existing.primary = true;
        if (!existing.familyKey && asset.familyKey) {
          existing.family = asset.family;
          existing.familyKey = asset.familyKey;
        }
        return;
      }
      seenTokens.set(token, asset);
      assets.push(asset);
    };
    for (let i = 0; i < primaryList.length; i += 1) pushUnique(primaryList[i]);
    for (let i = 0; i < multiList.length; i += 1) pushUnique(multiList[i]);
    if (assets.length === 0) return null;
    const byFamily = new Map();
    let defaultAsset = null;
    for (let i = 0; i < assets.length; i += 1) {
      const asset = assets[i];
      asset.id = i + 1;
      if (asset.primary && !defaultAsset) defaultAsset = asset;
      if (asset.familyKey) {
        let list = byFamily.get(asset.familyKey);
        if (!list) {
          list = [];
          byFamily.set(asset.familyKey, list);
        }
        list.push(asset);
      }
    }
    if (!defaultAsset) defaultAsset = assets[0];
    const byFamilyLists = new Map(byFamily);
    // Keep legacy `byFamily` values pointing at each family's first asset, and expose
    // `byFamilyLists` as the full per-family face lists for weight/style selection.
    for (const [key, list] of byFamily) {
      byFamily.set(key, list[0]);
      byFamilyLists.set(key, list);
    }
    // Weight/style selection only engages when at least one face carries a non-default
    // descriptor weight or style; single-weight stacks keep the exact legacy run path.
    let hasFaceVariants = false;
    for (let i = 0; i < assets.length; i += 1) {
      if (assets[i].weight !== 400 || assets[i].style !== 'normal') {
        hasFaceVariants = true;
        break;
      }
    }
    let sig = '';
    for (let i = 0; i < assets.length; i += 1) {
      const asset = assets[i];
      sig += `${asset.id}:${asset.familyKey}:${asset.weight}:${asset.style}:${fontAssetBytesToken(asset.bytes)}|`;
    }
    return {
      assets,
      byFamily,
      byFamilyLists,
      hasFaceVariants,
      defaultAsset,
      defaultId: defaultAsset.id,
      sig,
      activeIds: new Set(assets.map((asset) => asset.id)),
    };
  }

  function registerFontAssetBytes(api, handle, id, bytes) {
    try {
      const basePtr = stageInputArena(api, Math.max(1, bytes.byteLength) + 64);
      const mem = memViews(api).bytes;
      mem.set(bytes, basePtr);
      const status = api.air_layout_register_font_asset(handle, id, basePtr, bytes.byteLength) >>> 0;
      return status === 0;
    } catch (_registerError) {
      return false;
    }
  }

  // Exact session/asset-set equality: signature (length+FNV token) first, then
  // byte-for-byte compare when the caller handed fresh Uint8Array copies so a
  // hash collision can never reuse a session registered with different bytes.
  function fontAssetPlanMatchesSession(plan) {
    const planSig = plan ? plan.sig : '';
    if (sessionFontAssetSig !== planSig) return false;
    if (!plan) return true;
    const prev = sessionFontAssetAssets;
    if (!prev || prev.length !== plan.assets.length) return false;
    for (let i = 0; i < prev.length; i += 1) {
      const a = prev[i];
      const b = plan.assets[i];
      if (a.id !== b.id || a.familyKey !== b.familyKey || a.weight !== b.weight
        || a.style !== b.style || a.bytes.byteLength !== b.bytes.byteLength) return false;
      if (a.bytes !== b.bytes) {
        for (let j = 0; j < a.bytes.length; j += 1) {
          if (a.bytes[j] !== b.bytes[j]) return false;
        }
      }
    }
    return true;
  }

  function syncSessionFontAssets(api, handle, plan) {
    if (!plan) return;
    if (!fontAssetPlanMatchesSession(plan)) {
      sessionFontAssetIds.clear();
      const active = new Set();
      for (let i = 0; i < plan.assets.length; i += 1) {
        const asset = plan.assets[i];
        if (!registerFontAssetBytes(api, handle, asset.id, asset.bytes)) {
          throw new RustLayoutError(
            `rust-layout: air_layout_register_font_asset failed for font_asset_id ${asset.id}`,
            'AIR_LAYOUT_FONT_ASSET_REGISTER',
            { stage: 'font-asset', fontAssetId: asset.id },
          );
        }
        sessionFontAssetIds.set(asset.id, asset);
        active.add(asset.id);
      }
      sessionFontAssetSig = plan.sig;
      sessionFontAssetAssets = plan.assets.slice();
      plan.activeIds = active;
      return;
    }
    plan.activeIds = new Set(sessionFontAssetIds.keys());
  }

  function fontFamilyFromSideTables(env, words, visited) {
    if (!env || !words || visited.has(words)) return null;
    visited.add(words);
    const extrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    if (extrasId === 0) return null;
    const tables = env.styleRecordV2SideTables;
    if (!tables || typeof tables !== 'object' || !Array.isArray(tables.textExtras)) return null;
    const row = tables.textExtras[extrasId - 1];
    if (!row || typeof row !== 'object') return null;
    const familyId = row.fontFamilyId >>> 0;
    if (familyId === 0) return null;
    if (Array.isArray(tables.fontFamilies) && typeof tables.fontFamilies[familyId - 1] === 'string') {
      return tables.fontFamilies[familyId - 1];
    }
    try {
      const interner = getStyleRecordV2Interner(tables);
      const map = interner && interner.fontFamilies;
      if (map instanceof Map) {
        for (const [value, id] of map) {
          if (id === familyId && typeof value === 'string' && value !== '') return value;
        }
      }
    } catch (_internerError) {
      // Side tables without an interner simply carry no inline font family string.
    }
    return null;
  }

  function requestedFontFamilyNames(env, info, node, extended = false) {
    if (!extended) {
      if (env && typeof env.resolveFontFamilyList === 'function') {
        try {
          const hooked = env.resolveFontFamilyList(info ? info.snapshot : null, info ? info.record : null, node);
          const names = parseFontFamilyNames(hooked);
          if (names.length > 0) return names;
        } catch (_familyHookError) {
          if (isStyleKernelResolverError(_familyHookError)) throw _familyHookError;
        }
      }
      const sources = [info ? info.snapshot : null, info ? info.record : null, node];
      for (let i = 0; i < sources.length; i += 1) {
        const src = sources[i];
        if (!src || typeof src !== 'object') continue;
        let raw = src.fontFamilyList;
        if (raw === undefined || raw === null) raw = src.fontFamilyCss;
        if (raw === undefined || raw === null) raw = src.fontFamily;
        const names = parseFontFamilyNames(raw);
        if (names.length > 0) return names;
      }
      return [];
    }
    const names = [];
    const seenKeys = new Set();
    const pushNames = (list) => {
      for (let i = 0; i < list.length; i += 1) {
        const key = normalizeFontFamilyKey(list[i]);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        names.push(list[i]);
      }
    };
    if (env && typeof env.resolveFontFamilyList === 'function') {
      try {
        const hooked = env.resolveFontFamilyList(info ? info.snapshot : null, info ? info.record : null, node);
        pushNames(parseFontFamilyNames(hooked));
      } catch (_familyHookError) {
        if (isStyleKernelResolverError(_familyHookError)) throw _familyHookError;
      }
    }
    const parentNode = node && typeof node === 'object' ? safeGet(node, 'parentNode') : null;
    const sources = [
      info ? info.snapshot : null,
      info ? info.words : null,
      info ? info.record : null,
      node,
      node && safeGet(node, 'styleRecordV2'),
      parentNode,
      parentNode && safeGet(parentNode, 'styleRecordV2'),
    ];
    for (let i = 0; i < sources.length; i += 1) {
      const src = sources[i];
      if (!src || typeof src !== 'object') continue;
      if (ArrayBuffer.isView(src)) {
        const sideFamily = fontFamilyFromSideTables(env, src, new WeakSet());
        if (sideFamily) pushNames(parseFontFamilyNames(sideFamily));
        continue;
      }
      let raw = src.fontFamilyList;
      if (raw === undefined || raw === null) raw = src.fontFamilyCss;
      if (raw === undefined || raw === null) raw = src.fontFamily;
      pushNames(parseFontFamilyNames(raw));
    }
    return names;
  }

  function fontStyleFromWords(env, words, visited) {
    if (!words || visited.has(words)) return null;
    visited.add(words);
    const extrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    if (extrasId !== 0) {
      const tables = env ? env.styleRecordV2SideTables : null;
      const table = tables && Array.isArray(tables.textExtras) ? tables.textExtras : null;
      const row = table ? table[extrasId - 1] : null;
      if (row && SIDE_V2_FONT_STYLE_NAMES[row.fontStyle >>> 0]) {
        return SIDE_V2_FONT_STYLE_NAMES[row.fontStyle >>> 0];
      }
    }
    return null;
  }

  function textStyleHookFor(env, node) {
    if (!env || typeof env.getTextStyle !== 'function' || !node || typeof node !== 'object') return null;
    try {
      const value = env.getTextStyle(node, env.co ? env.co.viewport : undefined, null);
      return value && typeof value === 'object' ? value : null;
    } catch (error) {
      if (isStyleKernelResolverError(error) || error instanceof ValueCoreAdapterError) throw error;
      return null;
    }
  }

  function readFontWeightCandidate(source) {
    if (!source || typeof source !== 'object' || ArrayBuffer.isView(source)) return undefined;
    const raw = safeGet(source, 'fontWeight');
    if (raw !== undefined && raw !== null && raw !== '') return raw;
    const weight = safeGet(source, 'weight');
    if (weight !== undefined && weight !== null && weight !== '') return weight;
    return safeGet(source, 'font-weight');
  }

  function readFontStyleCandidate(source) {
    if (!source || typeof source !== 'object' || ArrayBuffer.isView(source)) return undefined;
    const raw = safeGet(source, 'fontStyle');
    if (typeof raw === 'string' && raw.trim() !== '') return raw;
    const style = safeGet(source, 'style');
    if (typeof style === 'string' && style.trim() !== '') return style;
    return safeGet(source, 'font-style');
  }

  function requestedFontWeightForRun(env, info, node, snapshot) {
    const hookSources = [
      textStyleHookFor(env, node),
      isTextLike(node) && node && safeGet(node, 'parentNode')
        ? textStyleHookFor(env, safeGet(node, 'parentNode'))
        : null,
    ];
    for (let i = 0; i < hookSources.length; i += 1) {
      const raw = readFontWeightCandidate(hookSources[i]);
      if (raw !== undefined) return normalizeFontAssetWeight(raw, 400);
    }
    const direct = readFontWeightCandidate(snapshot);
    if (direct !== undefined) return normalizeFontAssetWeight(direct, 400);
    const recordSources = [
      info ? info.record : null,
      node ? safeGet(node, 'style') : null,
      node,
      isTextLike(node) && node && safeGet(node, 'parentNode') ? safeGet(node, 'parentNode') : null,
    ];
    for (let i = 0; i < recordSources.length; i += 1) {
      const raw = readFontWeightCandidate(recordSources[i]);
      if (raw !== undefined) return normalizeFontAssetWeight(raw, 400);
    }
    const v2Sources = [
      info && info.words,
      info && info.record,
      node && safeGet(node, 'styleRecordV2'),
      node && safeGet(node, 'record'),
    ];
    for (let i = 0; i < v2Sources.length; i += 1) {
      const words = readV2Words(v2Sources[i]);
      if (!words) continue;
      if ((words[STYLE_V2_PAINT_WORD.FONT_WEIGHT] >>> 0) === 0) continue;
      const w = bitsF32(words[STYLE_V2_PAINT_WORD.FONT_WEIGHT] >>> 0);
      if (Number.isFinite(w) && w >= 1) return normalizeFontAssetWeight(w, 400);
    }
    return snapshot && Number.isFinite(snapshot.fontWeight) && snapshot.fontWeight >= 1
      ? normalizeFontAssetWeight(snapshot.fontWeight, 400)
      : 400;
  }

  function requestedFontStyleForRun(env, info, node, snapshot) {
    const direct = readFontStyleCandidate(snapshot);
    if (typeof direct === 'string') return normalizeFontAssetStyle(direct);
    const hooks = [
      textStyleHookFor(env, node),
      isTextLike(node) && node && safeGet(node, 'parentNode')
        ? textStyleHookFor(env, safeGet(node, 'parentNode'))
        : null,
    ];
    for (let i = 0; i < hooks.length; i += 1) {
      const raw = readFontStyleCandidate(hooks[i]);
      if (typeof raw === 'string') return normalizeFontAssetStyle(raw);
    }
    const recordSources = [
      info ? info.record : null,
      node ? safeGet(node, 'style') : null,
      node,
      isTextLike(node) && node && safeGet(node, 'parentNode') ? safeGet(node, 'parentNode') : null,
    ];
    for (let i = 0; i < recordSources.length; i += 1) {
      const raw = readFontStyleCandidate(recordSources[i]);
      if (typeof raw === 'string') return normalizeFontAssetStyle(raw);
    }
    const sideSources = [
      info && info.words,
      info && info.record,
      node && safeGet(node, 'styleRecordV2'),
      isTextLike(node) && node && safeGet(node, 'parentNode') ? safeGet(safeGet(node, 'parentNode'), 'styleRecordV2') : null,
    ];
    for (let i = 0; i < sideSources.length; i += 1) {
      const words = readV2Words(sideSources[i]);
      if (!words) continue;
      const kw = fontStyleFromWords(env, words, new WeakSet());
      if (kw !== null) return kw;
    }
    return 'normal';
  }

  function pickBestFontAssetFromList(list, activeIds, targetWeight, targetStyle, wsKw, text) {
    if (!Array.isArray(list) || list.length === 0) return null;
    const active = [];
    for (let i = 0; i < list.length; i += 1) {
      if (activeIds.has(list[i].id)) active.push(list[i]);
    }
    if (active.length === 0) return null;
    const sorted = sortFontAssetFacesByMatch(active, targetWeight, targetStyle);
    for (let i = 0; i < sorted.length; i += 1) {
      if (fontAssetCoversText(sorted[i].decoded, text, wsKw)) return sorted[i];
    }
    return null;
  }

  function selectFontAssetForRun(plan, env, info, node, text) {
    if (!plan || !plan.activeIds || plan.activeIds.size === 0) return null;
    if (typeof text !== 'string' || text === '') return null;
    const snapshot = info && info.snapshot ? info.snapshot : null;
    const transformKw = snapshot ? snapshot.textTransformKeyword : 'none';
    if (typeof transformKw === 'string' && transformKw !== 'none') return null;
    const wsKw = snapshot ? snapshot.whiteSpaceKeyword : 'normal';
    const names = requestedFontFamilyNames(env, info, node, plan.hasFaceVariants === true);

    if (plan.hasFaceVariants) {
      const targetWeight = requestedFontWeightForRun(env, info, node, snapshot);
      const targetStyle = requestedFontStyleForRun(env, info, node, snapshot);
      for (let i = 0; i < names.length; i += 1) {
        const key = normalizeFontFamilyKey(names[i]);
        if (!key) continue;
        const list = plan.byFamilyLists.get(key);
        if (!list) continue;
        const match = pickBestFontAssetFromList(list, plan.activeIds, targetWeight, targetStyle, wsKw, text);
        if (match) return match;
      }
      // None of the requested families could cover the whole run: keep the pre-existing
      // fallback walk over default + registered assets, preferring the best weight/style face
      // of the default asset's family before declaration order.
      const defaultFamilyList = plan.defaultAsset && plan.defaultAsset.familyKey
        ? plan.byFamilyLists.get(plan.defaultAsset.familyKey)
        : null;
      if (defaultFamilyList && defaultFamilyList.length > 1) {
        const defMatch = pickBestFontAssetFromList(
          defaultFamilyList, plan.activeIds, targetWeight, targetStyle, wsKw, text,
        );
        if (defMatch) return defMatch;
      }
      const ordered = [];
      if (plan.defaultAsset && plan.activeIds.has(plan.defaultAsset.id)) ordered.push(plan.defaultAsset);
      for (let i = 0; i < plan.assets.length; i += 1) {
        const asset = plan.assets[i];
        if (asset !== plan.defaultAsset && plan.activeIds.has(asset.id)) ordered.push(asset);
      }
      for (let i = 0; i < ordered.length; i += 1) {
        if (fontAssetCoversText(ordered[i].decoded, text, wsKw)) return ordered[i];
      }
      return null;
    }

    // Single-weight stack: exact legacy selection (first asset per family, then primary,
    // then registered order) with no extra weight/style hook reads.
    let chosen = null;
    for (let i = 0; i < names.length; i += 1) {
      const key = normalizeFontFamilyKey(names[i]);
      if (!key) continue;
      const match = plan.byFamily.get(key);
      if (match && plan.activeIds.has(match.id)) { chosen = match; break; }
    }
    if (!chosen) chosen = plan.defaultAsset;
    if (chosen && plan.activeIds.has(chosen.id) && fontAssetCoversText(chosen.decoded, text, wsKw)) return chosen;
    const ordered = [];
    if (plan.defaultAsset && plan.activeIds.has(plan.defaultAsset.id)) ordered.push(plan.defaultAsset);
    for (let i = 0; i < plan.assets.length; i += 1) {
      const asset = plan.assets[i];
      if (asset !== plan.defaultAsset && plan.activeIds.has(asset.id)) ordered.push(asset);
    }
    for (let i = 0; i < ordered.length; i += 1) {
      if (fontAssetCoversText(ordered[i].decoded, text, wsKw)) return ordered[i];
    }
    return null;
  }

  // ---- persistent session delta support -----------------------------------

  function f32Same(a, b) {
    if (a === b) return true;
    const x = Math.fround(a);
    const y = Math.fround(b);
    return x === y || (Number.isNaN(x) && Number.isNaN(y));
  }

  function headerSame(a, b) {
    if (!a || !b) return false;
    const aFontId = a.fontAssetId === undefined ? FONT_ASSET_NONE : a.fontAssetId;
    const bFontId = b.fontAssetId === undefined ? FONT_ASSET_NONE : b.fontAssetId;
    return aFontId === bFontId
      && f32Same(a.width, b.width)
      && f32Same(a.height, b.height)
      && f32Same(a.scrollX, b.scrollX)
      && f32Same(a.scrollY, b.scrollY)
      && f32Same(a.dpr, b.dpr)
      && f32Same(a.rootFontSize, b.rootFontSize);
  }

  // Raw consumer-visible output snapshot used by the delta bit-parity guard.
  // The incremental kernel path restores clean cached subtrees from relative
  // coordinates; a restored subtree at a moved offset can drift by 1 ulp from
  // a fresh full layout. After every delta relayout, rows outside the dirty
  // ancestor closure must reproduce the previous pass's raw output bits
  // (border/content rects, flags, line payloads, sticky payload); otherwise
  // the delta path expands the dirty set and retries, or falls back to full.
  const SNAP_ROW_WORDS = 10;
  // `lastOutputSnapshot` stays live while the next pass's snapshot is compared
  // against it, so snapshots alternate between two slots; each capture fills
  // the slot the retained snapshot does not occupy.
  const snapSlots = [
    { present: null, fields: null, lineOff: null, lineLen: null, lineStart: null, linesConcat: null, stickyFlat: null, stickyPresent: null },
    { present: null, fields: null, lineOff: null, lineLen: null, lineStart: null, linesConcat: null, stickyFlat: null, stickyPresent: null },
  ];
  function snapSlotTyped(slot, key, len, Ctor) {
    const record = snapSlots[slot];
    let buf = record[key];
    if (buf === null || buf.length !== len || !(buf instanceof Ctor)) {
      buf = new Ctor(len);
      record[key] = buf;
    } else if (len > 0) {
      buf.fill(0);
    }
    return buf;
  }
  function captureOutputSnapshot(api, handle, n, slot) {
    const views = memViews(api);
    const view = views.dv;
    const words = views.u32;
    const outCount = api.air_layout_output_count(handle) >>> 0;
    const outPtr = api.air_layout_output_ptr(handle) >>> 0;
    const lineCount = api.air_layout_lines_count(handle) >>> 0;
    const linesPtr = api.air_layout_lines_ptr(handle) >>> 0;
    const stickyCount = api.air_layout_sticky_count(handle) >>> 0;
    const stickyPtr = api.air_layout_sticky_ptr(handle) >>> 0;
    const pseudoCount = api.air_layout_pseudo_count(handle) >>> 0;
    const pseudoPtr = api.air_layout_pseudo_ptr(handle) >>> 0;
    const outStride = typeof api.air_layout_output_stride === 'function' ? (api.air_layout_output_stride() >>> 0) : OUTPUT_STRIDE;
    const lineStride = typeof api.air_layout_lines_stride === 'function' ? (api.air_layout_lines_stride() >>> 0) : LINE_STRIDE;
    const lineWords = lineStride >>> 2;
    const hasPseudoTable = pseudoCount === outCount && pseudoPtr !== 0 && pseudoCount > 0;
    const rowPresent = snapSlotTyped(slot, 'present', n, Uint8Array);
    const rowFields = snapSlotTyped(slot, 'fields', n * SNAP_ROW_WORDS, Uint32Array);
    const lineOff = snapSlotTyped(slot, 'lineOff', n, Uint32Array);
    const lineLen = snapSlotTyped(slot, 'lineLen', n, Uint32Array);
    const lineStart = snapSlotTyped(slot, 'lineStart', n, Uint32Array);
    const linesBaseW = linesPtr >>> 2;
    const extWordOff = OUT_OFF_EXTERNAL_NODE_ID >>> 2;
    const flagsWordOff = OUT_OFF_FLAGS_OUT >>> 2;
    const lineCountWordOff = OUT_OFF_LINE_COUNT >>> 2;
    const lineStartWordOff = OUT_OFF_LINE_START >>> 2;
    let totalLineWords = 0;
    for (let i = 0, rowOffset = outPtr; i < outCount; i += 1, rowOffset += outStride) {
      let baseRow = -1;
      if (hasPseudoTable) {
        const pb = pseudoPtr + i * PSEUDO_STRIDE;
        if (view.getUint32(pb + PSEUDO_OFF_KIND, true) !== 0) continue;
        baseRow = view.getUint32(pb + PSEUDO_OFF_ORIGIN_ROW, true) >>> 0;
      } else {
        const ext = words[(rowOffset >>> 2) + extWordOff];
        if (ext === NONE_EXTERNAL || ext >= n) continue;
        baseRow = ext;
      }
      if (baseRow < 0 || baseRow >= n) continue;
      rowPresent[baseRow] = 1;
      const f = baseRow * SNAP_ROW_WORDS;
      const rowBase = rowOffset >>> 2;
      rowFields[f] = words[rowBase + 2];
      rowFields[f + 1] = words[rowBase + 3];
      rowFields[f + 2] = words[rowBase + 4];
      rowFields[f + 3] = words[rowBase + 5];
      rowFields[f + 4] = words[rowBase + 6];
      rowFields[f + 5] = words[rowBase + 7];
      rowFields[f + 6] = words[rowBase + 8];
      rowFields[f + 7] = words[rowBase + 9];
      rowFields[f + 8] = words[rowBase + lineCountWordOff];
      rowFields[f + 9] = words[rowBase + flagsWordOff];
      const ls = words[rowBase + lineStartWordOff];
      const lc = words[rowBase + lineCountWordOff];
      const avail = ls < lineCount ? (lc < lineCount - ls ? lc : lineCount - ls) : 0;
      const count = avail * lineWords;
      lineOff[baseRow] = totalLineWords;
      lineLen[baseRow] = count;
      lineStart[baseRow] = ls;
      totalLineWords += count;
    }
    const linesConcat = snapSlotTyped(slot, 'linesConcat', totalLineWords, Uint32Array);
    if (linesPtr !== 0) {
      const wordsLen = words.length;
      for (let row = 0; row < n; row += 1) {
        const count = lineLen[row];
        if (count === 0) continue;
        const srcStart = linesBaseW + lineStart[row] * lineWords;
        const availWords = wordsLen - srcStart;
        if (availWords <= 0) continue;
        const end = srcStart + (count < availWords ? count : availWords);
        linesConcat.set(words.subarray(srcStart, end), lineOff[row]);
      }
    }
    const stickyWords = STICKY_STRIDE >>> 2;
    const stickyFlat = snapSlotTyped(slot, 'stickyFlat', n * stickyWords, Uint32Array);
    const stickyPresent = snapSlotTyped(slot, 'stickyPresent', n, Uint8Array);
    if (stickyCount > 0 && stickyPtr !== 0) {
      for (let i = 0, sb = stickyPtr; i < stickyCount; i += 1, sb += STICKY_STRIDE) {
        const row = words[sb >>> 2];
        if (row < n) {
          const dst = row * stickyWords;
          const src = sb >>> 2;
          for (let w = 0; w < stickyWords; w += 1) stickyFlat[dst + w] = words[src + w];
          stickyPresent[row] = 1;
        }
      }
    }
    return { slot, rowPresent, rowFields, lineOff, lineLen, linesConcat, stickyFlat, stickyPresent };
  }

  function cleanRowMatches(prev, cur, row) {
    if (prev.rowPresent[row] !== cur.rowPresent[row]) return false;
    if (cur.rowPresent[row] === 0) return true;
    const f = row * SNAP_ROW_WORDS;
    const pf = prev.rowFields;
    const cf = cur.rowFields;
    if (pf[f] !== cf[f] || pf[f + 1] !== cf[f + 1] || pf[f + 2] !== cf[f + 2] || pf[f + 3] !== cf[f + 3]
      || pf[f + 4] !== cf[f + 4] || pf[f + 5] !== cf[f + 5] || pf[f + 6] !== cf[f + 6] || pf[f + 7] !== cf[f + 7]
      || pf[f + 8] !== cf[f + 8] || pf[f + 9] !== cf[f + 9]) return false;
    const pl = prev.lineLen[row];
    if (pl !== cur.lineLen[row]) return false;
    const po = prev.lineOff[row];
    const co = cur.lineOff[row];
    const plines = prev.linesConcat;
    const clines = cur.linesConcat;
    for (let i = 0; i < pl; i += 1) {
      if (plines[po + i] !== clines[co + i]) return false;
    }
    const ps = prev.stickyPresent[row];
    if (ps !== cur.stickyPresent[row]) return false;
    if (ps === 0) return true;
    const stickyWords = STICKY_STRIDE >>> 2;
    const pBase = row * stickyWords;
    const pFlat = prev.stickyFlat;
    const cFlat = cur.stickyFlat;
    for (let i = 0; i < stickyWords; i += 1) {
      if (pFlat[pBase + i] !== cFlat[pBase + i]) return false;
    }
    return true;
  }

  function dirtyAncestorMask(parents, n, dirtyRows, count = dirtyRows.length) {
    const mask = reuseBuffer('delta.ancestorMask', n, Uint8Array);
    for (let i = 0; i < count; i += 1) {
      const row = dirtyRows[i];
      if (row >= 0 && row < n) mask[row] = 1;
    }
    for (let row = n - 1; row >= 0; row -= 1) {
      if (mask[row] === 0) continue;
      const p = parents[row];
      if (p >= 0 && p < n) mask[p] = 1;
    }
    return mask;
  }

  function subtreeEndsOf(parents, n) {
    const ends = reuseBuffer('delta.subtreeEnds', n, Int32Array);
    for (let row = 0; row < n; row += 1) ends[row] = row + 1;
    for (let row = n - 1; row >= 0; row -= 1) {
      const p = parents[row];
      if (p >= 0 && p < n && ends[row] > ends[p]) ends[p] = ends[row];
    }
    return ends;
  }

  function words128Same(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < STYLE_WORDS; i += 1) {
      if ((a[i] >>> 0) !== (b[i] >>> 0)) return false;
    }
    return true;
  }

  function u32ArraySame(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if ((a[i] >>> 0) !== (b[i] >>> 0)) return false;
    return true;
  }

  function advancesSame(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!f32Same(a[i], b[i])) return false;
    return true;
  }

  function runSame(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    const aFontId = a.fontAssetId === undefined ? FONT_ASSET_NONE : a.fontAssetId;
    const bFontId = b.fontAssetId === undefined ? FONT_ASSET_NONE : b.fontAssetId;
    if (aFontId !== bFontId) return false;
    if (a.text !== b.text || !f32Same(a.fontSize, b.fontSize)) return false;
    if (aFontId !== FONT_ASSET_NONE) return true;
    return f32Same(a.ascent, b.ascent)
      && f32Same(a.descent, b.descent)
      && f32Same(a.normalLineHeight, b.normalLineHeight)
      && f32Same(a.lineAscent, b.lineAscent)
      && f32Same(a.lineBoxHeight, b.lineBoxHeight)
      && f32Same(a.xHeight, b.xHeight)
      && advancesSame(a.advances, b.advances);
  }

  function pseudoSpecsSignature(pseudoSpecs) {
    let sig = '';
    for (let i = 0; i < pseudoSpecs.length; i += 1) {
      const spec = pseudoSpecs[i];
      sig += `${spec.originRow}:${spec.kind}:${spec.textRunId >>> 0}:${spec.displayNone ? 1 : 0}|`;
    }
    return sig;
  }

  function buildSubmissionState(layout) {
    const styles = new Array(layout.styleCount);
    for (let i = 0; i < layout.n; i += 1) styles[i] = layout.meta[i].words;
    for (let i = 0; i < layout.pseudoSpecs.length; i += 1) styles[layout.n + i] = layout.pseudoSpecs[i].words;
    const textRunIds = new Uint32Array(layout.n);
    for (let row = 0; row < layout.n; row += 1) {
      const runId = layout.rowRunId[row];
      textRunIds[row] = runId >= 0 ? (runId >>> 0) : NONE_TEXT_RUN;
    }
    return {
      nodeCount: layout.n,
      styleCount: layout.styleCount,
      textRunCount: layout.runs.length,
      pseudoCount: layout.pseudoSpecs.length,
      pseudoSig: pseudoSpecsSignature(layout.pseudoSpecs),
      parents: layout.parentRows,
      flags: layout.flagsCol,
      intrinsicW: layout.intrinsicWCol,
      intrinsicH: layout.intrinsicHCol,
      colSpan: layout.colSpanCol,
      rowSpan: layout.rowSpanCol,
      textRunIds,
      styles,
      runs: layout.runs,
      sideTableWords: Uint32Array.from(layout.sideTableWords),
    };
  }

  // Incremental submission through the persistent Rust session
  // (`air_layout_apply_delta`). Returns true when the delta described the
  // pass and was relayouted; false when the caller must fall back to the full
  // `air_layout_set_tree` baseline path. Throws on ABI failures or an
  // unrepaired output parity mismatch so the caller can discard the session
  // and rebuild it from scratch.
  const deltaPatchRowsScratch = [];
  const deltaPatchMasksScratch = [];
  const deltaStyleIdsScratch = [];
  const deltaRunIdsScratch = [];
  let deltaScratchBusy = false;

  function tryApplyIncrementalDelta(api, state, header) {
    const last = lastSubmission;
    const handle = sessionHandle;
    if (!last || !handle) return false;
    const n = state.nodeCount;
    const styleCount = state.styleCount;
    const textRunCount = state.textRunCount;
    const lastTextRunCount = last.textRunCount;
    if (n !== last.nodeCount
      || styleCount !== last.styleCount
      || textRunCount < lastTextRunCount) return false;
    if (state.pseudoSig !== last.pseudoSig) return false;
    const sParents = state.parents;
    const lParents = last.parents;
    if (!sParents || !lParents || sParents.length !== n || lParents.length !== n) return false;
    const sStyles = state.styles;
    const lStyles = last.styles;
    if (!sStyles || !lStyles || sStyles.length !== styleCount || lStyles.length !== last.styleCount) return false;
    const sRuns = state.runs;
    const lRuns = last.runs;
    if (!sRuns || !lRuns || sRuns.length !== textRunCount || lRuns.length !== lastTextRunCount) return false;
    const sRunIds = state.textRunIds;
    const lRunIds = last.textRunIds;
    if (!sRunIds || !lRunIds || sRunIds.length !== n || lRunIds.length !== n) return false;
    const sFlags = state.flags;
    const lFlags = last.flags;
    if (!sFlags || !lFlags || sFlags.length !== n || lFlags.length !== n) return false;
    const sIW = state.intrinsicW;
    const lIW = last.intrinsicW;
    const sIH = state.intrinsicH;
    const lIH = last.intrinsicH;
    const sColSpan = state.colSpan;
    const lColSpan = last.colSpan;
    const sRowSpan = state.rowSpan;
    const lRowSpan = last.rowSpan;
    const textRunCountGrew = textRunCount > lastTextRunCount;

    const reuseDeltaArrays = !deltaScratchBusy;
    if (reuseDeltaArrays) deltaScratchBusy = true;
    try {
    const patchRows = reuseDeltaArrays ? deltaPatchRowsScratch : [];
    const patchMasks = reuseDeltaArrays ? deltaPatchMasksScratch : [];
    const styleUpserts = reuseDeltaArrays ? deltaStyleIdsScratch : [];
    const runUpdates = reuseDeltaArrays ? deltaRunIdsScratch : [];
    patchRows.length = 0;
    patchMasks.length = 0;
    styleUpserts.length = 0;
    runUpdates.length = 0;
    for (let row = 0; row < n; row += 1) {
      let mask = 0;
      if (sParents[row] !== lParents[row]) mask |= PATCH_PARENT_INDEX;
      if (sFlags[row] !== lFlags[row]) mask |= PATCH_FLAGS;
      if (sRunIds[row] !== lRunIds[row]) mask |= PATCH_TEXT_RUN_ID;
      if (!f32Same(sIW[row], lIW[row])) mask |= PATCH_INTRINSIC_W;
      if (!f32Same(sIH[row], lIH[row])) mask |= PATCH_INTRINSIC_H;
      if (sColSpan[row] !== lColSpan[row]) mask |= PATCH_COL_SPAN;
      if (sRowSpan[row] !== lRowSpan[row]) mask |= PATCH_ROW_SPAN;
      if (mask !== 0) {
        patchRows.push(row);
        patchMasks.push(mask);
      }
    }
    const patchCount = patchRows.length;
    for (let s = 0; s < styleCount; s += 1) {
      if (!words128Same(sStyles[s], lStyles[s])) styleUpserts.push(s);
    }
    const styleUpsertCount = styleUpserts.length;
    for (let r = 0; r < textRunCount; r += 1) {
      if (r >= lastTextRunCount || !runSame(sRuns[r], lRuns[r])) runUpdates.push(r);
    }
    const runUpdateCount = runUpdates.length;
    const sideWords = state.sideTableWords;
    const sideWordCount = sideWords.length;
    const sideChanged = !u32ArraySame(sideWords, last.sideTableWords);

    // Minimal dirty-row set: only rows whose own inputs changed ride the
    // incremental relayout (the kernel expands them to ancestor closure and
    // subtree touched ranges). Global inputs that cannot be attributed to a
    // row (side-table stream, viewport/scroll/dpr/root-font-size header) mark
    // every row dirty so the relayout is a full recompute on the delta path.
    // Pseudo rows live in a fresh synthetic expanded session that has no
    // 1:1 row mapping back to the base columns, so pseudo-active passes keep
    // the historical all-rows dirty submission.
    const dirtyFlags = reuseBuffer('delta.dirtyFlags', n, Uint8Array);
    const dirtyList = reuseBuffer('delta.dirtyList', n, Uint32Array);
    let dirtyAll = false;
    for (let i = 0; i < patchCount; i += 1) dirtyFlags[patchRows[i]] = 1;
    // A reparented row changes the child set of both its old and new parent,
    // so both parent rows (and through them their subtrees) ride the relayout.
    for (let row = 0; row < n; row += 1) {
      if (sParents[row] === lParents[row]) continue;
      const oldParent = lParents[row];
      if (oldParent >= 0 && oldParent < n) dirtyFlags[oldParent] = 1;
      const newParent = sParents[row];
      if (newParent >= 0 && newParent < n) dirtyFlags[newParent] = 1;
    }
    for (let i = 0; i < styleUpsertCount; i += 1) {
      const id = styleUpserts[i];
      // Style row ids are node rows 0..n-1 plus pseudo rows n.. onwards.
      if (id < n) dirtyFlags[id] = 1;
      else dirtyAll = true;
    }
    if (runUpdateCount > 0) {
      const runChanged = reuseBuffer('delta.runChanged', textRunCount, Uint8Array);
      for (let i = 0; i < runUpdateCount; i += 1) runChanged[runUpdates[i]] = 1;
      for (let row = 0; row < n; row += 1) {
        const rid = sRunIds[row];
        if (rid !== NONE_TEXT_RUN && rid < runChanged.length && runChanged[rid]) dirtyFlags[row] = 1;
      }
    }
    if (sideChanged || state.pseudoCount > 0 || !headerSame(state.header, last.header)) dirtyAll = true;
    let dirtyCount = 0;
    if (dirtyAll) {
      for (let row = 0; row < n; row += 1) dirtyList[dirtyCount++] = row;
    } else {
      for (let row = 0; row < n; row += 1) if (dirtyFlags[row] !== 0) dirtyList[dirtyCount++] = row;
    }

    let cursor = 0;
    const reserve = (bytes, align) => {
      const a = align || 4;
      cursor = (cursor + a - 1) & ~(a - 1);
      const p = cursor;
      cursor += bytes;
      return p;
    };
    const headerOff = reserve(HEADER_BYTES, 4);
    const patchOff = patchCount > 0 ? reserve(patchCount * PATCH_DESC_BYTES, 4) : 0;
    const styleIdsOff = styleUpsertCount > 0 ? reserve(styleUpsertCount * 4, 4) : 0;
    const styleWordsOff = styleUpsertCount > 0 ? reserve(styleUpsertCount * STYLE_BYTES, 4) : 0;
    const runDescBaseOff = runUpdateCount > 0 ? reserve(runUpdateCount * TEXT_DESC_BYTES, 4) : 0;
    const runBytesOffs = new Array(runUpdateCount);
    const runAdvOffs = new Array(runUpdateCount);
    for (let i = 0; i < runUpdateCount; i += 1) {
      const run = sRuns[runUpdates[i]];
      runBytesOffs[i] = reserve(Math.max(1, run.fontBytes), 1);
      const advCount = run.advances ? run.advances.length : 0;
      runAdvOffs[i] = reserve(Math.max(4, advCount * 4), 4);
    }
    const sideOff = sideChanged && sideWordCount > 0
      ? reserve(sideWordCount * 4, 4)
      : 0;
    // Dirty-row list buffer is sized for the full row count so parity-guard
    // retries can rewrite an expanded dirty set without reallocating.
    const dirtyOff = reserve(Math.max(4, n * 4), 4);
    const deltaOff = reserve(DELTA_DESC_BYTES, 4);
    const totalBytes = cursor;
    const basePtr = stageInputArena(api, totalBytes + 64);
    const abs = (off) => (basePtr + off) >>> 0;
    let dv = null;
    let rawBytes = null;
    const refreshViews = () => {
      const views = memViews(api);
      dv = views.dv;
      rawBytes = views.bytes;
    };
    // Staging verified the slot capacity and may have grown memory (the
    // shared arena relocates its slots): rebuild views from the latest buffer
    // before writing.
    refreshViews();

    const headerPtr = abs(headerOff);
    dv.setUint32(headerPtr, V2_VERSION, true);
    dv.setUint32(headerPtr + 4, HEADER_INCREMENTAL, true);
    dv.setFloat32(headerPtr + 8, header.width, true);
    dv.setFloat32(headerPtr + 12, header.height, true);
    dv.setFloat32(headerPtr + 16, header.rootFontSize, true);
    dv.setUint32(headerPtr + 20, n, true);
    dv.setUint32(headerPtr + 24, styleCount, true);
    dv.setUint32(headerPtr + 28, textRunCount, true);
    dv.setUint32(headerPtr + 32, header.fontAssetId === undefined ? FONT_ASSET_NONE : header.fontAssetId, true);
    dv.setFloat32(headerPtr + 36, header.scrollX, true);
    dv.setFloat32(headerPtr + 40, header.scrollY, true);
    dv.setFloat32(headerPtr + 44, header.dpr, true);

    const patchBasePtr = patchCount > 0 ? abs(patchOff) : 0;
    for (let i = 0; i < patchCount; i += 1) {
      const p = patchBasePtr + i * PATCH_DESC_BYTES;
      const row = patchRows[i];
      dv.setUint32(p + 0, 0, true);
      dv.setUint32(p + 4, row, true);
      dv.setUint32(p + 8, patchMasks[i] >>> 0, true);
      dv.setInt32(p + 12, sParents[row], true);
      dv.setUint32(p + 16, row, true);
      dv.setUint32(p + 20, sFlags[row] >>> 0, true);
      dv.setUint32(p + 24, sRunIds[row] >>> 0, true);
      dv.setFloat32(p + 28, sIW[row], true);
      dv.setFloat32(p + 32, sIH[row], true);
      dv.setUint32(p + 36, sColSpan[row], true);
      dv.setUint32(p + 40, sRowSpan[row], true);
      dv.setUint32(p + 44, row, true);
      dv.setUint32(p + 48, 0, true);
    }
    const styleIdsBasePtr = styleUpsertCount > 0 ? abs(styleIdsOff) : 0;
    const styleWordsBasePtr = styleUpsertCount > 0 ? abs(styleWordsOff) : 0;
    for (let i = 0; i < styleUpsertCount; i += 1) {
      const id = styleUpserts[i];
      dv.setUint32(styleIdsBasePtr + i * 4, id, true);
      const words = sStyles[id];
      const p = styleWordsBasePtr + i * STYLE_BYTES;
      for (let w = 0; w < STYLE_WORDS; w += 1) dv.setUint32(p + w * 4, words[w] >>> 0, true);
    }
    const runDescBasePtr = runUpdateCount > 0 ? abs(runDescBaseOff) : 0;
    for (let i = 0; i < runUpdateCount; i += 1) {
      const run = sRuns[runUpdates[i]];
      const desc = runDescBasePtr + i * TEXT_DESC_BYTES;
      const bytesPtr = abs(runBytesOffs[i]);
      const advPtr = abs(runAdvOffs[i]);
      const fontAssetId = run.fontAssetId === undefined ? FONT_ASSET_NONE : run.fontAssetId;
      const usesFontAsset = fontAssetId !== FONT_ASSET_NONE;
      dv.setUint32(desc + 0, runUpdates[i] >>> 0, true);
      dv.setUint32(desc + 4, 0, true);
      dv.setUint32(desc + 8, bytesPtr, true);
      dv.setUint32(desc + 12, run.fontBytes, true);
      dv.setUint32(desc + 16, usesFontAsset ? fontAssetId : FONT_ASSET_NONE, true);
      dv.setUint32(desc + 20, f32Bits(run.fontSize), true);
      dv.setUint32(desc + 24, 1, true);
      dv.setUint32(desc + 28, usesFontAsset ? 0 : advPtr, true);
      dv.setUint32(desc + 32, usesFontAsset ? 0 : run.advances.length, true);
      dv.setUint32(desc + 36, usesFontAsset ? 0 : 1, true);
      dv.setFloat32(desc + 40, usesFontAsset ? 0 : run.ascent, true);
      dv.setFloat32(desc + 44, usesFontAsset ? 0 : run.descent, true);
      dv.setFloat32(desc + 48, usesFontAsset ? 0 : run.normalLineHeight, true);
      dv.setFloat32(desc + 52, usesFontAsset ? 0 : run.lineAscent, true);
      dv.setFloat32(desc + 56, usesFontAsset ? 0 : run.lineBoxHeight, true);
      dv.setUint32(desc + 60, F32_NAN_BITS, true);
      dv.setFloat32(desc + 64, usesFontAsset ? 0 : run.xHeight, true);
      dv.setUint32(desc + 68, 0, true);
      writeUtf8(rawBytes, bytesPtr, run.text);
      if (!usesFontAsset) {
        for (let j = 0; j < run.advances.length; j += 1) dv.setFloat32(advPtr + j * 4, run.advances[j], true);
      }
    }
    if (sideOff) {
      const sidePtr = abs(sideOff);
      for (let i = 0; i < sideWordCount; i += 1) {
        dv.setUint32(sidePtr + i * 4, sideWords[i] >>> 0, true);
      }
    }
    const dirtyPtrAbs = abs(dirtyOff);
    if (dirtyCount > 0) {
      for (let i = 0; i < dirtyCount; i += 1) dv.setUint32(dirtyPtrAbs + i * 4, dirtyList[i], true);
    }
    const deltaPtr = abs(deltaOff);
    for (let off = 0; off < DELTA_DESC_BYTES; off += 4) dv.setUint32(deltaPtr + off, 0, true);
    dv.setUint32(deltaPtr + 36, patchCount > 0 ? patchBasePtr : 0, true);
    dv.setUint32(deltaPtr + 48, styleUpsertCount > 0 ? styleIdsBasePtr : 0, true);
    dv.setUint32(deltaPtr + 52, styleUpsertCount > 0 ? styleWordsBasePtr : 0, true);
    dv.setUint32(deltaPtr + 60, runUpdateCount > 0 ? runDescBasePtr : 0, true);
    dv.setUint32(deltaPtr + 76, patchCount >>> 0, true);
    dv.setUint32(deltaPtr + 88, styleUpsertCount >>> 0, true);
    dv.setUint32(deltaPtr + 96, textRunCountGrew ? 1 : 0, true);
    dv.setUint32(deltaPtr + 100, textRunCountGrew ? textRunCount : 0, true);
    dv.setUint32(deltaPtr + 104, runUpdateCount >>> 0, true);

    if (patchCount > 0 || styleUpsertCount > 0 || runUpdateCount > 0 || textRunCountGrew) {
      const applyStatus = api.air_layout_apply_delta(handle, deltaPtr) >>> 0;
      expectOk(applyStatus, 'apply_delta', 'air_layout_apply_delta');
    }
    if (sideChanged) {
      const sideStatus = api.air_layout_set_side_tables(
        handle,
        sideWordCount > 0 ? abs(sideOff) : 0,
        sideWordCount,
      ) >>> 0;
      expectOk(sideStatus, 'side_tables', 'air_layout_set_side_tables');
    }

    // Relayout with the minimal dirty set, then prove bit-parity against the
    // previous pass's consumer-visible output for every row outside the dirty
    // ancestor closure. The kernel's cross-frame relative cache restore can
    // drift by 1 ulp when a clean subtree is restored at a moved offset; on
    // any such divergence expand the dirty set to the moved subtrees and
    // retry once, then throw so the caller rebuilds via full `set_tree`.
    let attempt = 0;
    let acceptedSnapshot = null;
    for (;;) {
      refreshViews();
      if (dirtyCount > 0) {
        for (let i = 0; i < dirtyCount; i += 1) dv.setUint32(dirtyPtrAbs + i * 4, dirtyList[i], true);
      }
      const relayoutStatus = api.air_layout_relayout(
        handle,
        headerPtr,
        dirtyCount > 0 ? dirtyPtrAbs : 0,
        dirtyCount,
      ) >>> 0;
      expectOk(relayoutStatus, 'relayout', 'air_layout_relayout');
      const snap = captureOutputSnapshot(api, handle, n, lastOutputSnapshot ? 1 - lastOutputSnapshot.slot : 0);
      if (!lastOutputSnapshot) {
        acceptedSnapshot = snap;
        break;
      }
      const dirtyMask = dirtyAncestorMask(sParents, n, dirtyList, dirtyCount);
      let firstMismatch = -1;
      for (let row = 0; row < n; row += 1) {
        if (dirtyMask[row] !== 0) continue;
        if (!cleanRowMatches(lastOutputSnapshot, snap, row)) { firstMismatch = row; break; }
      }
      if (firstMismatch < 0) {
        acceptedSnapshot = snap;
        break;
      }
      if (attempt >= 1) {
        throw new RustLayoutError('rust-layout: incremental delta output parity mismatch', 'AIR_LAYOUT_DELTA_PARITY', { stage: 'delta' });
      }
      const nextMask = reuseBuffer('delta.nextMask', n, Uint8Array);
      for (let i = 0; i < dirtyCount; i += 1) nextMask[dirtyList[i]] = 1;
      const ends = subtreeEndsOf(sParents, n);
      for (let r = firstMismatch; r < n; r += 1) {
        if (dirtyMask[r] !== 0 || cleanRowMatches(lastOutputSnapshot, snap, r)) continue;
        for (let d = r; d < ends[r]; d += 1) nextMask[d] = 1;
      }
      let nextCount = 0;
      for (let row = 0; row < n; row += 1) if (nextMask[row] !== 0) dirtyList[nextCount++] = row;
      dirtyCount = nextCount;
      attempt += 1;
    }
    lastOutputSnapshot = acceptedSnapshot;
    lastSubmission = state;
    return true;
    } finally {
      if (reuseDeltaArrays) deltaScratchBusy = false;
    }
  }

  function dispose() {
    disposed = true;
    releaseSession();
  }

  function hook(callOptions, name) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const fromCall = safeGet(co, name);
    if (typeof fromCall === 'function') return fromCall;
    const fromEngine = safeGet(opts, name);
    return typeof fromEngine === 'function' ? fromEngine : null;
  }

  function buildEnv(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    return {
      co,
      getStyleRecord: hook(co, 'getStyleRecord') || hook(co, 'styleOf'),
      getStyleRecordV2: hook(co, 'getStyleRecordV2'),
      getStyleRecordV2SideTables: hook(co, 'getStyleRecordV2SideTables'),
      styleRecordV2SideTables: safeGet(co, 'styleRecordV2SideTables') !== undefined
        ? safeGet(co, 'styleRecordV2SideTables')
        : safeGet(opts, 'styleRecordV2SideTables'),
      measureTextRun: hook(co, 'measureTextRun'),
      resolveFontFamilyList: hook(co, 'resolveFontFamilyList'),
      getMarginAuto: hook(co, 'getMarginAuto'),
      getVerticalAlign: hook(co, 'getVerticalAlign'),
      getAspectRatio: hook(co, 'getAspectRatio'),
      getFlexBasis: hook(co, 'getFlexBasis'),
      getGridStyle: hook(co, 'getGridStyle'),
      getFlexStyle: hook(co, 'getFlexStyle'),
      getAlignSelf: hook(co, 'getAlignSelf'),
      getAlignContent: hook(co, 'getAlignContent'),
      getFlexOrder: hook(co, 'getFlexOrder'),
      getIntrinsicSize: hook(co, 'getIntrinsicSize'),
      getTableStyle: hook(co, 'getTableStyle'),
      getTableSpan: hook(co, 'getTableSpan'),
      getRootFontSize: hook(co, 'getRootFontSize'),
      getPseudoStyle: hook(co, 'getPseudoStyle'),
      getPseudoBox: hook(co, 'getPseudoBox'),
      getPseudoContent: hook(co, 'getPseudoContent'),
      getTextOverflow: hook(co, 'getTextOverflow'),
      getTextStyle: hook(co, 'getTextStyle'),
      getMathLengthDecomps: hook(co, 'getMathLengthDecomps'),
      mathLengthDecomps: safeGet(co, 'mathLengthDecomps') !== undefined
        ? safeGet(co, 'mathLengthDecomps')
        : (safeGet(opts, 'mathLengthDecomps') !== undefined ? safeGet(opts, 'mathLengthDecomps') : safeGet(opts, 'getMathLengthDecomps')),
    };
  }

  function resolveViewport(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    let vp = safeGet(co, 'viewport');
    if (!vp || typeof vp !== 'object') vp = safeGet(opts, 'viewport');
    if (!vp || typeof vp !== 'object') {
      throw new TypeError('rust-layout: layoutTree requires a viewport { width, height }');
    }
    const width = Number(safeGet(vp, 'width'));
    const height = Number(safeGet(vp, 'height'));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new TypeError(`rust-layout: invalid viewport (${String(width)}x${String(height)}); width and height must be positive finite numbers`);
    }
    const rawScrollX = safeGet(vp, 'scrollX');
    const rawScrollY = safeGet(vp, 'scrollY');
    const scrollX = rawScrollX !== undefined && rawScrollX !== null
      ? Number(rawScrollX)
      : Number(safeGet(vp, 'scrollLeft'));
    const scrollY = rawScrollY !== undefined && rawScrollY !== null
      ? Number(rawScrollY)
      : Number(safeGet(vp, 'scrollTop'));
    const rawDpr = safeGet(vp, 'dpr');
    const dprNum = rawDpr !== undefined && rawDpr !== null ? Number(rawDpr) : 1;
    const dpr = Number.isFinite(dprNum) && dprNum > 0 ? dprNum : 1;
    return {
      width,
      height,
      scrollX: Number.isFinite(scrollX) ? scrollX : 0,
      scrollY: Number.isFinite(scrollY) ? scrollY : 0,
      dpr,
    };
  }

  function rootFontSizeOf(callOptions, rootMeta, env, rootNode) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const direct = safeGet(co, 'rootFontSize');
    if (direct !== undefined && direct !== null && Number.isFinite(Number(direct)) && Number(direct) > 0) return Number(direct);
    const engineVal = safeGet(opts, 'rootFontSize');
    if (engineVal !== undefined && engineVal !== null && Number.isFinite(Number(engineVal)) && Number(engineVal) > 0) return Number(engineVal);
    if (env && typeof env.getRootFontSize === 'function') {
      try {
        const hooked = Number(env.getRootFontSize(rootNode, null));
        if (Number.isFinite(hooked) && hooked > 0) return hooked;
      } catch (_rootFontError) {
        if (isStyleKernelResolverError(_rootFontError)) throw _rootFontError;
      }
    }
    if (rootMeta && rootMeta.snapshot && Number.isFinite(rootMeta.snapshot.fontSize) && rootMeta.snapshot.fontSize > 0) {
      return rootMeta.snapshot.fontSize;
    }
    return 16;
  }

  // ---- style resolution ---------------------------------------------------

  const DEFAULT_RECORD_KEYS = Object.freeze(['styleRecord', 'record', 'style']);

  function defaultRecordOf(node) {
    if (!node || typeof node !== 'object') return null;
    for (let i = 0; i < DEFAULT_RECORD_KEYS.length; i += 1) {
      const cand = safeGet(node, DEFAULT_RECORD_KEYS[i]);
      if (cand instanceof Uint32Array || ArrayBuffer.isView(cand)) return cand;
      if (isStyleRecordLike(cand)) return cand;
    }
    return null;
  }

  function resolveV2SideTables(env) {
    let tables = null;
    if (env && typeof env.getStyleRecordV2SideTables === 'function') {
      try { tables = env.getStyleRecordV2SideTables(); } catch (_tablesErr) {
        if (isStyleKernelResolverError(_tablesErr)) throw _tablesErr;
        tables = null;
      }
    }
    if ((!tables || typeof tables !== 'object') && env && env.styleRecordV2SideTables) {
      const raw = env.styleRecordV2SideTables;
      if (typeof raw === 'function') {
        try { tables = raw(); } catch (_tablesFnErr) {
          if (isStyleKernelResolverError(_tablesFnErr)) throw _tablesFnErr;
          tables = null;
        }
      } else {
        tables = raw;
      }
    }
    return tables && typeof tables === 'object' ? tables : null;
  }

  const PSEUDO_BOX_SLOT_PAIRS = Object.freeze([
    [V2W.PADDING_TOP_UNIT, V2W.PADDING_TOP_VALUE],
    [V2W.PADDING_RIGHT_UNIT, V2W.PADDING_RIGHT_VALUE],
    [V2W.PADDING_BOTTOM_UNIT, V2W.PADDING_BOTTOM_VALUE],
    [V2W.PADDING_LEFT_UNIT, V2W.PADDING_LEFT_VALUE],
    [V2W.BORDER_TOP_WIDTH_UNIT, V2W.BORDER_TOP_WIDTH_VALUE],
    [V2W.BORDER_RIGHT_WIDTH_UNIT, V2W.BORDER_RIGHT_WIDTH_VALUE],
    [V2W.BORDER_BOTTOM_WIDTH_UNIT, V2W.BORDER_BOTTOM_WIDTH_VALUE],
    [V2W.BORDER_LEFT_WIDTH_UNIT, V2W.BORDER_LEFT_WIDTH_VALUE],
  ]);

  function pseudoStyleHasExplicitBox(words) {
    if (!words) return false;
    const positivePx = (unitWord, valueWord) => {
      const tag = words[unitWord] >>> 0;
      if (tag === 0 || tag === V2U.autoKeyword) return false;
      const v = bitsF32(words[valueWord] >>> 0);
      return Number.isFinite(v) && v > 0;
    };
    if (positivePx(V2W.WIDTH_UNIT, V2W.WIDTH_VALUE)) return true;
    if (positivePx(V2W.HEIGHT_UNIT, V2W.HEIGHT_VALUE)) return true;
    for (let i = 0; i < PSEUDO_BOX_SLOT_PAIRS.length; i += 1) {
      if (positivePx(PSEUDO_BOX_SLOT_PAIRS[i][0], PSEUDO_BOX_SLOT_PAIRS[i][1])) return true;
    }
    return false;
  }

  function originHasNoContent(node) {
    if (!node || typeof node !== 'object') return true;
    const kids = node.childNodes !== undefined ? node.childNodes : node.children;
    if (!kids || typeof kids.length !== 'number') return true;
    for (let i = 0; i < kids.length; i += 1) {
      const kid = kids[i];
      if (!kid || typeof kid !== 'object') continue;
      if (kid.nodeType === 1) return false;
      const text = typeof kid.text === 'string' ? kid.text
        : (typeof kid.textContent === 'string' ? kid.textContent : '');
      if (text.trim() !== '') return false;
    }
    return true;
  }

  function hasOwnStyleSource(node) {
    if (!node || typeof node !== 'object') return false;
    return readV2Words(safeGet(node, 'styleRecordV2')) !== null;
  }

  function resolveStyleFor(node, env, pseudoName, pseudoSpec) {
    let record = null;
    if (!pseudoName) {
      if (env.getStyleRecord) {
        try { record = env.getStyleRecord(node); } catch (_getErr) {
          if (isStyleKernelResolverError(_getErr)) throw _getErr;
          record = null;
        }
      }
      if (record === undefined || record === null) record = defaultRecordOf(node);
    } else if (pseudoSpec) {
      record = pseudoSpec.style || null;
    }
    // S6-5d: layout style input is StyleRecord v2 only. The 80-word StyleRecord
    // v1 conversion path is retired; a node without a valid 128-word row
    // follows the documented v2-only default style below and a v1 record is
    // never converted.
    let v2 = readV2Words(record);
    if (v2 === null && env.getStyleRecordV2) {
      let hookedV2 = null;
      try { hookedV2 = readV2Words(env.getStyleRecordV2(node, pseudoName || null)); } catch (_v2Err) {
        if (isStyleKernelResolverError(_v2Err)) throw _v2Err;
        hookedV2 = null;
      }
      if (hookedV2) v2 = hookedV2;
    }
    if (v2 === null && !pseudoName) {
      const stamped = readV2Words(safeGet(node, 'styleRecordV2'));
      if (stamped) {
        const stampedSource = safeGet(node, 'styleRecord');
        if (!record || !stampedSource || stampedSource === record) v2 = stamped;
      }
    }
    let verticalAlignRaw = null;
    let words;
    if (v2 !== null) {
      // Consumer copy: the resolver caches and reuses the emitted record, while
      // the layout pass folds rem/vw/grid/math overrides into its row words.
      // The 128-word StyleRecord v2 (and its typed side tables) is the
      // authoritative input; only fields the record cannot carry yet consult
      // the side-channel hooks.
      words = new Uint32Array(v2);
      verticalAlignRaw = applySideChannelOverrides(words, pseudoName ? null : node, env, pseudoSpec || null, record, SIDE_OVERRIDE_ONLY_MISSING_FLAGS, null);
    } else {
      // Documented v2-only default (block flow, contract defaults): a node
      // lacking a StyleRecord v2 row never converts a v1 80-word record.
      words = buildDefaultWords();
    }
    const snapshot = styleSnapshotFromV2(words);
    const out = finishStyleMeta(node, env, words, snapshot, record, pseudoSpec);
    out.fromV2 = v2 !== null;
    out.verticalAlignRaw = verticalAlignRaw;
    return out;
  }

  function finishStyleMeta(node, env, words, snapshot, record, pseudoSpec) {
    const displayCode = words[V2W.DISPLAY] >>> 0;
    const positionCode = words[V2W.POSITION] >>> 0;
    const displayNone = displayCode === STYLE_DISPLAY_NONE_CODE;
    const fixed = positionCode === STYLE_POSITION_FIXED_CODE;
    const absolute = positionCode === STYLE_POSITION_ABSOLUTE_CODE;
    const sticky = positionCode === STYLE_POSITION_STICKY_CODE;
    const overflowX = words[V2W.OVERFLOW_X] >>> 0 || words[V2W.OVERFLOW] >>> 0;
    const overflowY = words[V2W.OVERFLOW_Y] >>> 0 || words[V2W.OVERFLOW] >>> 0;
    const overVisible = STYLE_OVERFLOW_VISIBLE_CODE;
    const clipsOverflow = (overflowX !== 0 && overflowX !== overVisible) || (overflowY !== 0 && overflowY !== overVisible);
    const borderLeft = positivePxOrZero(words, V2W.BORDER_LEFT_WIDTH_UNIT, V2W.BORDER_LEFT_WIDTH_VALUE);
    const borderTop = positivePxOrZero(words, V2W.BORDER_TOP_WIDTH_UNIT, V2W.BORDER_TOP_WIDTH_VALUE);
    const borderRight = positivePxOrZero(words, V2W.BORDER_RIGHT_WIDTH_UNIT, V2W.BORDER_RIGHT_WIDTH_VALUE);
    const borderBottom = positivePxOrZero(words, V2W.BORDER_BOTTOM_WIDTH_UNIT, V2W.BORDER_BOTTOM_WIDTH_VALUE);
    const hasOrder = (words[V2W.ORDER_KIND] >>> 0) === STYLE_V2_KIND.order.integer;
    // S6-5d: transform containing-block presence comes from the StyleRecord v2
    // transforms ref word only (the v1 TRANSFORM_REF slot is retired). The v2
    // transforms row carries no transform-presence flag, so a row referenced by
    // word 110 (including a transform-origin-only row with an identity matrix)
    // reads as a transform containing block until that contract gains a flag.
    const v2TransformRef = words[V2_TRANSFORM_REF_WORD] >>> 0;
    const transformCb = v2TransformRef !== 0;
    return {
      node,
      words,
      record,
      snapshot,
      displayNone,
      fixed,
      absolute,
      sticky,
      clipsOverflow,
      overflowVisible: !clipsOverflow,
      borderLeft,
      borderTop,
      borderRight,
      borderBottom,
      transformCb,
      hasOrder,
      pseudoSpec: pseudoSpec || null,
    };
  }

  // ---- text measurement ---------------------------------------------------

  function measureWidthOf(text, style, record, measureFn) {
    if (!measureFn) {
      const fs = style && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
      return Math.max(0, Array.from(text).length * fs * 0.5);
    }
    try {
      const out = measureFn({ text, style, record: record == null ? null : record });
      if (!out || typeof out !== 'object') return NaN;
      const raw = out.width !== undefined ? out.width : out.w;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : NaN;
    } catch (_measureError) {
      return NaN;
    }
  }

  function measureRunSizes(text, style, record, measureFn) {
    if (!measureFn) {
      const fs = style && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
      const lh = style && Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fs * 1.2;
      const w = Math.max(0, Array.from(text).length * fs * 0.5);
      return { width: w, height: lh };
    }
    let measured = null;
    try {
      measured = measureFn({ text, style, record: record == null ? null : record });
    } catch (_measureError) {
      measured = null;
    }
    const src = measured && typeof measured === 'object' ? measured : {};
    const width = Number(src.width !== undefined ? src.width : src.w);
    const height = Number(src.height !== undefined ? src.height : src.h);
    return {
      width: Number.isFinite(width) && width >= 0 ? width : NaN,
      height: Number.isFinite(height) && height > 0 ? height : NaN,
    };
  }

  function styleKeyOf(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return 'default';
    return `${snapshot.fontSize}|${snapshot.fontWeight}|${snapshot.letterSpacing}|${snapshot.whiteSpaceKeyword}|${snapshot.fontFamilyStrId}`;
  }

  function charAdvanceOf(ch, style, record, measureFn, cache, styleKey) {
    const key = `${styleKey}|${ch}`;
    if (cache.has(key)) return cache.get(key);
    let adv = NaN;
    const fontSize = style && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    if (measureFn) {
      const base = measureWidthOf('HH', style, record, measureFn);
      const probe = measureWidthOf(`H${ch}H`, style, record, measureFn);
      if (Number.isFinite(base) && Number.isFinite(probe)) {
        const diff = probe - base;
        if (Number.isFinite(diff) && diff >= 0) adv = diff;
      }
      if (!Number.isFinite(adv)) {
        const single = measureWidthOf(ch, style, record, measureFn);
        if (Number.isFinite(single) && single >= 0) adv = single;
      }
    }
    if (!Number.isFinite(adv) || adv < 0) adv = fontSize * 0.5;
    cache.set(key, adv);
    return adv;
  }

  function buildTextRunInput(text, style, record, measureFn, charCache, statsRef) {
    const chars = Array.from(text);
    const sizes = measureRunSizes(text, style, record, measureFn);
    const fontSize = style && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const fallbackLineHeight = style && Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fontSize * 1.2;
    const quantize = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);
    const totalWidth = quantize(Number.isFinite(sizes.width) ? sizes.width : Math.max(0, chars.length * fontSize * 0.5));
    const height = quantize(Number.isFinite(sizes.height) && sizes.height > 0 ? sizes.height : fallbackLineHeight);
    const advances = new Float32Array(chars.length);
    if (chars.length > 0) {
      if (chars.length === 1) {
        advances[0] = totalWidth;
      } else {
        const styleKey = styleKeyOf(style);
        let sum = 0;
        for (let i = 0; i < chars.length; i += 1) {
          const adv = charAdvanceOf(chars[i], style, record, measureFn, charCache, styleKey);
          advances[i] = adv;
          sum += adv;
        }
        if (sum > 0 && totalWidth > 0 && Math.abs(sum - totalWidth) > 1e-4) {
          const scale = totalWidth / sum;
          for (let i = 0; i < chars.length; i += 1) advances[i] = advances[i] * scale;
        } else if (sum === 0 && totalWidth > 0) {
          const each = totalWidth / chars.length;
          for (let i = 0; i < chars.length; i += 1) advances[i] = each;
        }
      }
    }
    if (statsRef) statsRef.measuredTextNodes += 1;
    // Match the engine's CSS half-leading strut model so the text line box
    // shares the container strut baseline without inflating the line height.
    const halfLeading = (height - fontSize) / 2;
    let ascent = halfLeading + fontSize * 0.8;
    if (!Number.isFinite(ascent) || ascent < 0) ascent = Math.max(0, height * 0.8);
    let descent = height - ascent;
    if (!Number.isFinite(descent) || descent < 0) descent = Math.max(0, height - ascent);
    if (ascent + descent > height + 1e-4) {
      const total = ascent + descent;
      ascent = ascent * (height / total);
      descent = height - ascent;
    }
    return {
      text,
      advances,
      fontBytes: utf8LengthOf(text),
      fontSize,
      fontAssetId: FONT_ASSET_NONE,
      ascent,
      descent,
      normalLineHeight: height,
      lineAscent: ascent,
      lineBoxHeight: height,
      xHeight: fontSize * 0.5,
    };
  }

  // M192: FontAsset text run. Advances / kern / ascent / descent / natural line
  // height / explicit line-height line box all come from the Rust
  // `font_run_bridge` FontChain path in the kernel (no JS per-char scaling,
  // 0.5em/1.2em guesses or 0.8/0.2 strut). The descriptor carries only the
  // UTF-8 text + font_asset_id; advances_ptr/metrics_present stay empty so the
  // kernel materializes metrics from the registered FAF1 FontAsset.
  function buildFontAssetRun(text, style, fontAssetId) {
    const fontSize = style && Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    return {
      text,
      advances: null,
      fontBytes: utf8LengthOf(text),
      fontSize,
      fontAssetId,
      ascent: 0,
      descent: 0,
      normalLineHeight: 0,
      lineAscent: 0,
      lineBoxHeight: 0,
      xHeight: 0,
    };
  }

  // ---- intrinsic size / table span ---------------------------------------

  const TAG_NAME_KEYS = Object.freeze(['_tagLower', 'tagName', 'tag', 'localName', 'nodeName']);

  function nodeTagLowerOf(node) {
    if (!node || typeof node !== 'object') return '';
    for (let i = 0; i < TAG_NAME_KEYS.length; i += 1) {
      const raw = node[TAG_NAME_KEYS[i]];
      if (typeof raw === 'string' && raw.trim() !== '') return raw.trim().toLowerCase();
    }
    return '';
  }

  function svgAttrValueOf(node, lowerName) {
    if (node && typeof node.getAttribute === 'function') {
      try {
        const v = node.getAttribute(lowerName);
        if (typeof v === 'string') return v;
        if (v !== null && v !== undefined) return String(v);
      } catch (_attrError) { /* fall through to attribute maps */ }
    }
    if (node && node._attrs instanceof Map) {
      for (const [k, v] of node._attrs) {
        if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
      }
    }
    if (node && node.attributes instanceof Map) {
      for (const [k, v] of node.attributes) {
        if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
      }
    }
    if (node && node.attributes && typeof node.attributes === 'object') {
      for (const k of Object.keys(node.attributes)) {
        if (String(k).toLowerCase() === lowerName) {
          const v = node.attributes[k];
          return v == null ? '' : String(v);
        }
      }
    }
    return null;
  }

  function svgLengthAttrOf(node, name) {
    const raw = svgAttrValueOf(node, name);
    if (typeof raw !== 'string') return null;
    const m = /^(\d+\.?\d*|\.\d+)(?:px)?$/.exec(raw.trim());
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function svgViewBoxSizeOf(node) {
    const raw = svgAttrValueOf(node, 'viewbox');
    if (typeof raw !== 'string') return null;
    const parts = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || !(parts[2] > 0) || !(parts[3] > 0)) return null;
    return { width: parts[2], height: parts[3] };
  }

  function svgIntrinsicSizeOf(node) {
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return null;
    if (nodeTagLowerOf(node) !== 'svg') return null;
    const vb = svgViewBoxSizeOf(node);
    const attrW = svgLengthAttrOf(node, 'width');
    const attrH = svgLengthAttrOf(node, 'height');
    if (attrW !== null && attrH !== null) return { width: attrW, height: attrH };
    if (vb) {
      if (attrW !== null) return { width: attrW, height: (attrW * vb.height) / vb.width };
      if (attrH !== null) return { width: (attrH * vb.width) / vb.height, height: attrH };
      return { width: vb.width, height: vb.height };
    }
    return null;
  }

  function intrinsicOf(node, env) {
    let w = 0;
    let h = 0;
    if (env.getIntrinsicSize) {
      try {
        const size = env.getIntrinsicSize(node);
        if (Array.isArray(size)) {
          w = Number(size[0]);
          h = Number(size[1]);
        } else if (size && typeof size === 'object') {
          w = Number(size.width !== undefined ? size.width : size.w);
          h = Number(size.height !== undefined ? size.height : size.h);
        }
      } catch (_intrinsicError) {
        if (isStyleKernelResolverError(_intrinsicError)) throw _intrinsicError;
        w = 0; h = 0;
      }
    }
    if (!(w > 0 && h > 0) && node && typeof node === 'object') {
      const nw = Number(safeGet(node, 'naturalWidth'));
      const nh = Number(safeGet(node, 'naturalHeight'));
      if (Number.isFinite(nw) && nw > 0 && Number.isFinite(nh) && nh > 0) { w = nw; h = nh; }
    }
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) return { w, h };
    const svgSize = svgIntrinsicSizeOf(node);
    if (svgSize) return { w: svgSize.width, h: svgSize.height };
    return null;
  }

  function tableSpanOf(node, env) {
    let colSpan = 1;
    let rowSpan = 1;
    let handled = false;
    if (env.getTableSpan) {
      try {
        const res = env.getTableSpan(node);
        if (Array.isArray(res)) {
          colSpan = Number(res[0]);
          rowSpan = Number(res[1]);
          handled = true;
        } else if (res && typeof res === 'object') {
          const c = res.colSpan !== undefined ? res.colSpan : res.colspan;
          const r = res.rowSpan !== undefined ? res.rowSpan : res.rowspan;
          if (c !== undefined) { colSpan = Number(c); handled = true; }
          if (r !== undefined) { rowSpan = Number(r); handled = true; }
        }
      } catch (_spanError) {
        if (isStyleKernelResolverError(_spanError)) throw _spanError;
        handled = false;
      }
    }
    if (!handled && node && typeof node === 'object') {
      const c = safeGet(node, 'colSpan') !== undefined ? safeGet(node, 'colSpan') : safeGet(node, 'colspan');
      const r = safeGet(node, 'rowSpan') !== undefined ? safeGet(node, 'rowSpan') : safeGet(node, 'rowspan');
      if (c !== undefined && c !== null) colSpan = Number(c);
      if (r !== undefined && r !== null) rowSpan = Number(r);
    }
    if (!Number.isFinite(colSpan) || colSpan < 1) colSpan = 1;
    if (!Number.isFinite(rowSpan) || rowSpan < 1) rowSpan = 1;
    const c = Math.min(65535, Math.max(1, Math.trunc(colSpan)));
    const r = Math.min(65535, Math.max(1, Math.trunc(rowSpan)));
    if (c === 1 && r === 1) return SPAN_ONE;
    return { colSpan: c, rowSpan: r };
  }

  // ---- main layout pass ---------------------------------------------------

  const TEXT_ROW_INHERITED_WORDS = Object.freeze([
    V2W.FONT_SIZE_KIND, V2W.FONT_SIZE_VALUE,
    V2W.LINE_HEIGHT_KIND, V2W.LINE_HEIGHT_VALUE,
    V2W.WHITE_SPACE, V2W.TEXT_ALIGN, V2W.VERTICAL_ALIGN,
    STYLE_V2_PAINT_WORD.LETTER_SPACING,
    STYLE_V2_PAINT_WORD.FONT_WEIGHT,
    STYLE_V2_PAINT_WORD.TEXT_TRANSFORM,
  ]);
  const COLLAPSIBLE_WS_ONLY_RE = /^[ \t\r\n\f]+$/;
  const WS_EDGE_TRIM_RE = /^[ \t\r\n\f]+|[ \t\r\n\f]+$/g;
  const WS_COLLAPSE_RE = /[ \t\r\n\f]+/g;
  const REM_SLOTS = Object.freeze([
    [V2W.WIDTH_UNIT, V2W.WIDTH_VALUE], [V2W.HEIGHT_UNIT, V2W.HEIGHT_VALUE],
    [V2W.MIN_WIDTH_UNIT, V2W.MIN_WIDTH_VALUE], [V2W.MAX_WIDTH_UNIT, V2W.MAX_WIDTH_VALUE],
    [V2W.MIN_HEIGHT_UNIT, V2W.MIN_HEIGHT_VALUE], [V2W.MAX_HEIGHT_UNIT, V2W.MAX_HEIGHT_VALUE],
    [V2W.MARGIN_TOP_UNIT, V2W.MARGIN_TOP_VALUE], [V2W.MARGIN_RIGHT_UNIT, V2W.MARGIN_RIGHT_VALUE],
    [V2W.MARGIN_BOTTOM_UNIT, V2W.MARGIN_BOTTOM_VALUE], [V2W.MARGIN_LEFT_UNIT, V2W.MARGIN_LEFT_VALUE],
    [V2W.PADDING_TOP_UNIT, V2W.PADDING_TOP_VALUE], [V2W.PADDING_RIGHT_UNIT, V2W.PADDING_RIGHT_VALUE],
    [V2W.PADDING_BOTTOM_UNIT, V2W.PADDING_BOTTOM_VALUE], [V2W.PADDING_LEFT_UNIT, V2W.PADDING_LEFT_VALUE],
    [V2W.BORDER_TOP_WIDTH_UNIT, V2W.BORDER_TOP_WIDTH_VALUE], [V2W.BORDER_RIGHT_WIDTH_UNIT, V2W.BORDER_RIGHT_WIDTH_VALUE],
    [V2W.BORDER_BOTTOM_WIDTH_UNIT, V2W.BORDER_BOTTOM_WIDTH_VALUE], [V2W.BORDER_LEFT_WIDTH_UNIT, V2W.BORDER_LEFT_WIDTH_VALUE],
    [V2W.TOP_UNIT, V2W.TOP_VALUE], [V2W.RIGHT_UNIT, V2W.RIGHT_VALUE],
    [V2W.BOTTOM_UNIT, V2W.BOTTOM_VALUE], [V2W.LEFT_UNIT, V2W.LEFT_VALUE],
    [V2W.ROW_GAP_UNIT, V2W.ROW_GAP_VALUE], [V2W.COLUMN_GAP_UNIT, V2W.COLUMN_GAP_VALUE],
    [V2W.GAP_UNIT, V2W.GAP_VALUE], [V2W.FLEX_BASIS_UNIT, V2W.FLEX_BASIS_VALUE],
  ]);
  const MATH_DECOMP_PROP_KEYS = Object.freeze([
    'width', 'height', 'left', 'right', 'top', 'bottom',
    'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'min-width', 'max-width', 'min-height', 'max-height',
  ]);
  const DISPLAY_NONE_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'none');
  const DISPLAY_BLOCK_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'block');
  const DISPLAY_FLEX_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'flex');
  const DISPLAY_INLINE_FLEX_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'inline-flex');
  const VA_TOP_CODE = enumCodeOf(STYLE_V2_ENUM.verticalAlign, 'top');
  const BOX_SIZING_BORDER_BOX_CODE = enumCodeOf(STYLE_V2_ENUM.boxSizing, 'border-box');
  const DISPLAY_INLINE_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'inline');
  const DISPLAY_INLINE_BLOCK_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'inline-block');
  const DISPLAY_INLINE_GRID_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'inline-grid');
  const DISPLAY_GRID_CODE = enumCodeOf(STYLE_V2_ENUM.display, 'grid');
  const BLOCKIFYING_PARENT_DISPLAYS = new Set([
    DISPLAY_FLEX_CODE, DISPLAY_INLINE_FLEX_CODE, DISPLAY_GRID_CODE, DISPLAY_INLINE_GRID_CODE,
  ]);
  const INLINE_LEVEL_DISPLAYS = new Set([
    DISPLAY_INLINE_CODE, DISPLAY_INLINE_BLOCK_CODE, DISPLAY_INLINE_FLEX_CODE, DISPLAY_INLINE_GRID_CODE,
  ]);
  const SPAN_ONE = Object.freeze({ colSpan: 1, rowSpan: 1 });

  let liScratchBusy = false;
  const liScratchIsTextRows = [];
  const liScratchTextOfRows = [];
  const liScratchSeen = new Set();
  const liScratchStackNodes = [];
  const liScratchStackParents = [];

  function layoutTreeInternal(rootNode, callOptions = {}, passInternal = null) {
    if (disposed) {
      throw new RustLayoutError('rust-layout: layout engine has been disposed', 'AIR_LAYOUT_DISPOSED', { stage: 'layout' });
    }
    if (!rootNode || typeof rootNode !== 'object') {
      throw new TypeError('rust-layout: layoutTree rootNode must be an object');
    }
    const api = ensureWasm();
    const vp = resolveViewport(callOptions);
    const env = buildEnv(callOptions);
    // M462 `hooks-v1`: typed layout-extras table support is feature-detected on
    // the resolved kernel. The committed default dist (34/37 exports) has no
    // `air_layout_set_layout_extras`, so the existing JS hook folding below stays
    // the fallback path unchanged; a `hooks-v1` kernel receives the typed rows
    // (marginAuto / tableSpan / textStyle / mathLengthDecomps / pseudoContent)
    // and merges them into its internal side records.
    const extrasSetFn = api.air_layout_set_layout_extras;
    const extrasStrideFn = api.air_layout_layout_extras_stride_u32;
    const extrasCacheable = (typeof api === 'object' && api !== null) || typeof api === 'function';
    let extrasCache = extrasCacheable ? layoutExtrasStrideCache.get(api) : null;
    if (!extrasCache || extrasCache.setFn !== extrasSetFn || extrasCache.strideFn !== extrasStrideFn) {
      const stride = (typeof extrasSetFn === 'function' && typeof extrasStrideFn === 'function')
        ? (extrasStrideFn.call(api) >>> 0)
        : 0;
      extrasCache = { setFn: extrasSetFn, strideFn: extrasStrideFn, stride };
      if (extrasCacheable) layoutExtrasStrideCache.set(api, extrasCache);
    }
    const layoutExtrasStride = extrasCache.stride;
    const layoutExtrasEnabled = layoutExtrasStride === LAYOUT_EXTRAS_STRIDE_U32;
    const handoff = resolveLayoutHandoffOption(api, callOptions.handoff);
    const useStyleRowsSegment = handoff !== null;
    const useStyleUst1Segment = handoff !== null && handoff.styleUst1SegmentId !== null;
    env.styleRecordV2SideTables = resolveV2SideTables(env);
    activeFontAssetAttempt = false;
    const disableFontAssets = Boolean(passInternal && passInternal.disableFontAssets);
    const fontAssetPlan = !disableFontAssets && typeof api.air_layout_register_font_asset === 'function'
      ? buildFontAssetPlan(env)
      : null;

    // 1. Collect nodes in DFS preorder (same traversal + guards as the prior engine).
    const reuseScratch = !liScratchBusy;
    if (reuseScratch) liScratchBusy = true;
    const isTextRows = reuseScratch ? liScratchIsTextRows : [];
    const textOfRows = reuseScratch ? liScratchTextOfRows : [];
    const seen = reuseScratch ? liScratchSeen : new Set();
    const stackNodes = reuseScratch ? liScratchStackNodes : [];
    const stackParents = reuseScratch ? liScratchStackParents : [];
    isTextRows.length = 0;
    textOfRows.length = 0;
    seen.clear();
    stackNodes.length = 0;
    stackParents.length = 0;
    stackNodes.push(rootNode);
    stackParents.push(-1);
    try {
    const nodes = [];
    const parentRows = [];
    let guard = 0;
    while (stackNodes.length > 0 && guard <= 200000) {
      guard += 1;
      const parentRow = stackParents.pop();
      const node = stackNodes.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      const textLike = isTextLike(node);
      const text = textLike ? nodeTextOf(node) : '';
      if (textLike && text === '') continue;
      const row = nodes.length;
      nodes.push(node);
      parentRows.push(parentRow);
      isTextRows.push(textLike);
      textOfRows.push(text);
      if (!textLike) {
        const kids = childListOf(node);
        if (kids) {
          for (let i = kids.length - 1; i >= 0; i -= 1) {
            if (kids[i] && typeof kids[i] === 'object') {
              stackNodes.push(kids[i]);
              stackParents.push(row);
            }
          }
        }
      }
    }
    let n = nodes.length;

    // 2. Style resolution + per-row metadata.
    const meta = new Array(n);
    for (let row = 0; row < n; row += 1) {
      const parentOfRow = parentRows[row];
      // Text nodes inherit their parent element's computed StyleRecord v2
      // directly (no per-node style lookup / v1 conversion / hook fan-out).
      // Nodes carrying their own style source (legacy fixtures) resolve normally.
      if (
        isTextRows[row]
        && parentOfRow >= 0
        && meta[parentOfRow]
        && !hasOwnStyleSource(nodes[row])
        && (typeof env.getStyleRecordV2 === 'function' || meta[parentOfRow].fromV2)
      ) {
        const parentInfo = meta[parentOfRow];
        const words = new Uint32Array(parentInfo.words);
        // `vertical-align` is not inherited by a text node's own line box;
        // keep the historical default (`top`) applied below.
        words[V2W.VERTICAL_ALIGN] = 0;
        meta[row] = {
          ...parentInfo,
          node: nodes[row],
          words,
          pseudoSpec: null,
          verticalAlignRaw: null,
        };
      } else {
        meta[row] = resolveStyleFor(nodes[row], env, null, null);
      }
      const info = meta[row];
      if (isTextRows[row] && info.words[V2W.DISPLAY] !== DISPLAY_NONE_CODE) {
        // Text nodes are anonymous inline text runs: keep only the inherited
        // text-ish style fields; box-model / positioning properties from the
        // parent element record never apply to the text node itself.
        const src = info.words;
        const textWords = buildTextRowWordsTemplate();
        // `text-indent` is deliberately not inherited by the anonymous text row:
        // the containing block already applies its first-line indent to this
        // inline-block item, so copying it into the row's own style would
        // subtract the indent a second time from the row's wrap budget.
        for (let i = 0; i < TEXT_ROW_INHERITED_WORDS.length; i += 1) {
          const word = TEXT_ROW_INHERITED_WORDS[i];
          textWords[word] = src[word] >>> 0;
        }
        // Shrink-to-fit clamp: wrapping inline-block text runs wrap at the
        // containing block content width and shrink to the measured run width.
        // Nowrap/pre runs keep their full measured width (overflowing the
        // container until text-overflow: ellipsis truncates them).
        const wsKw = info.snapshot && info.snapshot.whiteSpaceKeyword;
        if (wsKw !== 'nowrap' && wsKw !== 'pre') {
          textWords[V2W.MAX_WIDTH_UNIT] = V2U.percent;
          textWords[V2W.MAX_WIDTH_VALUE] = TEXT_ROW_MAX_WIDTH_BITS;
        }
        info.words = textWords;
      }
      if (isTextRows[row]) {
        // Anonymous text runs are in-flow inline content of their parent box:
        // the parent element's positioning / out-of-flow / clip / border
        // metadata is never inherited by the run itself. A leaked
        // `position: absolute` would flag the text row NODE_ABSOLUTE and make
        // the kernel skip it as out-of-flow inline content, collapsing the
        // parent's intrinsic width to its padding/border chrome.
        info.absolute = false;
        info.fixed = false;
        info.sticky = false;
        info.transformCb = false;
        info.hasOrder = false;
        info.clipsOverflow = false;
        info.overflowVisible = true;
        info.borderLeft = 0;
        info.borderTop = 0;
        info.borderRight = 0;
        info.borderBottom = 0;
      }
      if ((info.words[V2W.VERTICAL_ALIGN] >>> 0) === 0) {
        info.words[V2W.VERTICAL_ALIGN] = VA_TOP_CODE;
      }
      meta[row].parentRow = parentRows[row];
      meta[row].row = row;
    }
    // 2a. Collapse whitespace-only text nodes outside preserving white-space
    // modes (matches the previous engine's collapsed-whitespace policy and
    // keeps flex/grid from creating anonymous items for indentation text).
    {
      let removed = 0;
      for (let row = 0; row < n; row += 1) {
        if (!isTextRows[row]) continue;
        const ws = meta[row].snapshot && meta[row].snapshot.whiteSpaceKeyword;
        const preserving = ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
        if (!preserving) {
          const pRow = parentRows[row];
          if (pRow >= 0 && meta[pRow] && meta[pRow].words) {
            const pd = meta[pRow].words[V2W.DISPLAY] >>> 0;
            if (pd === DISPLAY_FLEX_CODE || pd === DISPLAY_INLINE_FLEX_CODE) {
              const trimmed = textOfRows[row].replace(WS_EDGE_TRIM_RE, '').replace(WS_COLLAPSE_RE, ' ');
              if (trimmed !== textOfRows[row]) textOfRows[row] = trimmed;
            }
          }
        }
        if (!preserving && (textOfRows[row] === '' || COLLAPSIBLE_WS_ONLY_RE.test(textOfRows[row]))) {
          removed += 1;
          meta[row].__dropRow = true;
        }
      }
      if (removed > 0) {
        const oldToNew = new Int32Array(n).fill(-1);
        const keepNodes = [];
        const keepParent = [];
        const keepIsText = [];
        const keepText = [];
        const keepMeta = [];
        for (let row = 0; row < n; row += 1) {
          const info = meta[row];
          if (info && info.__dropRow) continue;
          oldToNew[row] = keepNodes.length;
          keepNodes.push(nodes[row]);
          keepParent.push(parentRows[row]);
          keepIsText.push(isTextRows[row]);
          keepText.push(textOfRows[row]);
          keepMeta.push(info);
        }
        for (let row = 0; row < keepNodes.length; row += 1) {
          const p = keepParent[row];
          keepParent[row] = p >= 0 ? oldToNew[p] : -1;
          keepMeta[row].parentRow = keepParent[row];
          keepMeta[row].row = row;
        }
        nodes.length = 0;
        for (let i = 0; i < keepNodes.length; i += 1) nodes.push(keepNodes[i]);
        parentRows.length = 0;
        for (let i = 0; i < keepParent.length; i += 1) parentRows.push(keepParent[i]);
        isTextRows.length = 0;
        for (let i = 0; i < keepIsText.length; i += 1) isTextRows.push(keepIsText[i]);
        textOfRows.length = 0;
        for (let i = 0; i < keepText.length; i += 1) textOfRows.push(keepText[i]);
        meta.length = 0;
        for (let i = 0; i < keepMeta.length; i += 1) meta.push(keepMeta[i]);
        n = nodes.length;
      }
    }
    const hidden = reuseBuffer('full.hidden', n, Uint8Array);
    for (let row = 0; row < n; row += 1) {
      const p = parentRows[row];
      hidden[row] = meta[row].displayNone || (p >= 0 && hidden[p]) ? 1 : 0;
    }
    const rootFontSize = rootFontSizeOf(callOptions, meta[0] || null, env, nodes[0]);

    // 2b. Math-length decompositions (calc/min/max/clamp with % terms) folded
    // against the containing block instead of the resolver's viewport fold.
    {
      const vpObj = { width: vp.width, height: vp.height };
      const decompByRow = new Array(n);
      let anyMath = false;
      for (let row = 0; row < n; row += 1) {
        const table = mathDecompForRow(env, nodes[row], meta[row].record);
        if (table) {
          let hasKey = false;
          for (let k = 0; k < MATH_DECOMP_PROP_KEYS.length; k += 1) {
            const val = table[MATH_DECOMP_PROP_KEYS[k]];
            if (val && typeof val === 'object') { hasKey = true; break; }
          }
          if (hasKey) {
            decompByRow[row] = table;
            anyMath = true;
          }
        }
      }
      if (anyMath) {
        const wordPx = (words, unitWord, valueWord, base, snapForEm) => {
          const tag = words[unitWord] >>> 0;
          const v = bitsF32(words[valueWord] >>> 0);
          if (!Number.isFinite(v)) return null;
          if (tag === V2U.px) return v;
          if (tag === V2U.percent) {
            if (base === null || base === undefined || !Number.isFinite(base)) return null;
            return (base * v) / 100;
          }
          if (tag === V2U.em) {
            const fs = snapForEm && Number.isFinite(snapForEm.fontSize) && snapForEm.fontSize > 0 ? snapForEm.fontSize : 16;
            return v * fs;
          }
          return null;
        };
        const contentW = new Float64Array(n).fill(NaN);
        const contentH = new Float64Array(n).fill(NaN);
        for (let row = 0; row < n; row += 1) {
          const info = meta[row];
          const words = info.words;
          const snap = info.snapshot;
          const p = parentRows[row];
          const cbW = p >= 0 ? (Number.isFinite(contentW[p]) ? contentW[p] : vp.width) : vp.width;
          const cbH = p >= 0 ? (Number.isFinite(contentH[p]) ? contentH[p] : vp.height) : vp.height;
          const table = decompByRow[row] || null;

          const padL = wordPx(words, V2W.PADDING_LEFT_UNIT, V2W.PADDING_LEFT_VALUE, cbW, snap) || 0;
          const padR = wordPx(words, V2W.PADDING_RIGHT_UNIT, V2W.PADDING_RIGHT_VALUE, cbW, snap) || 0;
          const padT = wordPx(words, V2W.PADDING_TOP_UNIT, V2W.PADDING_TOP_VALUE, cbW, snap) || 0;
          const padB = wordPx(words, V2W.PADDING_BOTTOM_UNIT, V2W.PADDING_BOTTOM_VALUE, cbW, snap) || 0;
          const borL = wordPx(words, V2W.BORDER_LEFT_WIDTH_UNIT, V2W.BORDER_LEFT_WIDTH_VALUE, cbW, snap) || 0;
          const borR = wordPx(words, V2W.BORDER_RIGHT_WIDTH_UNIT, V2W.BORDER_RIGHT_WIDTH_VALUE, cbW, snap) || 0;
          const borT = wordPx(words, V2W.BORDER_TOP_WIDTH_UNIT, V2W.BORDER_TOP_WIDTH_VALUE, cbW, snap) || 0;
          const borB = wordPx(words, V2W.BORDER_BOTTOM_WIDTH_UNIT, V2W.BORDER_BOTTOM_WIDTH_VALUE, cbW, snap) || 0;
          const marL = wordPx(words, V2W.MARGIN_LEFT_UNIT, V2W.MARGIN_LEFT_VALUE, cbW, snap) || 0;
          const marR = wordPx(words, V2W.MARGIN_RIGHT_UNIT, V2W.MARGIN_RIGHT_VALUE, cbW, snap) || 0;
          const chromeX = padL + padR + borL + borR;
          const chromeV = padT + padB + borT + borB;
          const borderBox = (words[V2W.BOX_SIZING] >>> 0) === BOX_SIZING_BORDER_BOX_CODE;

          let resolvedWidthCss = null;
          if (table && table.width) {
            const v = resolveMathDecompValue(table.width, cbW, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              resolvedWidthCss = v;
              words[V2W.WIDTH_UNIT] = V2U.px;
              words[V2W.WIDTH_VALUE] = f32Bits(v);
            }
          }
          let widthPx = resolvedWidthCss;
          if (widthPx === null) widthPx = wordPx(words, V2W.WIDTH_UNIT, V2W.WIDTH_VALUE, cbW, snap);
          const maxWTable = table ? (table.maxWidth || table['max-width']) : null;
          if (maxWTable) {
            const v = resolveMathDecompValue(maxWTable, cbW, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              words[V2W.MAX_WIDTH_UNIT] = V2U.px;
              words[V2W.MAX_WIDTH_VALUE] = f32Bits(Math.max(0, v));
              if (widthPx !== null && widthPx > v) widthPx = v;
            }
          }
          const minWTable = table ? (table.minWidth || table['min-width']) : null;
          if (minWTable) {
            const v = resolveMathDecompValue(minWTable, cbW, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              words[V2W.MIN_WIDTH_UNIT] = V2U.px;
              words[V2W.MIN_WIDTH_VALUE] = f32Bits(Math.max(0, v));
              if (widthPx !== null && widthPx < v) widthPx = v;
            }
          }
          if (widthPx !== null && Number.isFinite(widthPx)) {
            const boxW = borderBox ? widthPx : widthPx + chromeX;
            contentW[row] = Math.max(0, boxW - chromeX);
          } else {
            const displayNo = words[V2W.DISPLAY] >>> 0;
            const isInline = displayNo === DISPLAY_INLINE_CODE
              || displayNo === DISPLAY_INLINE_BLOCK_CODE
              || displayNo === DISPLAY_INLINE_FLEX_CODE;
            if (!isInline && !isTextRows[row]) {
              contentW[row] = Math.max(0, cbW - marL - marR - chromeX);
            }
          }

          let resolvedHeightCss = null;
          if (table && table.height) {
            const v = resolveMathDecompValue(table.height, cbH, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              resolvedHeightCss = v;
              words[V2W.HEIGHT_UNIT] = V2U.px;
              words[V2W.HEIGHT_VALUE] = f32Bits(v);
            }
          }
          let heightPx = resolvedHeightCss;
          if (heightPx === null) {
            const tagH = words[V2W.HEIGHT_UNIT] >>> 0;
            if (tagH === V2U.percent && !(Number.isFinite(cbH))) heightPx = null;
            else heightPx = wordPx(words, V2W.HEIGHT_UNIT, V2W.HEIGHT_VALUE, cbH, snap);
          }
          const maxHTable = table ? (table.maxHeight || table['max-height']) : null;
          if (maxHTable) {
            const v = resolveMathDecompValue(maxHTable, cbH, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              words[V2W.MAX_HEIGHT_UNIT] = V2U.px;
              words[V2W.MAX_HEIGHT_VALUE] = f32Bits(Math.max(0, v));
              if (heightPx !== null && heightPx > v) heightPx = v;
            }
          }
          const minHTable = table ? (table.minHeight || table['min-height']) : null;
          if (minHTable) {
            const v = resolveMathDecompValue(minHTable, cbH, snap, vpObj, rootFontSize);
            if (v !== null && Number.isFinite(v)) {
              words[V2W.MIN_HEIGHT_UNIT] = V2U.px;
              words[V2W.MIN_HEIGHT_VALUE] = f32Bits(Math.max(0, v));
              if (heightPx !== null && heightPx < v) heightPx = v;
            }
          }
          if (heightPx !== null && Number.isFinite(heightPx)) {
            const boxH = borderBox ? heightPx : heightPx + chromeV;
            contentH[row] = Math.max(0, boxH - chromeV);
          }

          if (table) {
            if (table.left) {
              const v = resolveMathDecompValue(table.left, cbW, snap, vpObj, rootFontSize);
              if (v !== null && Number.isFinite(v)) { words[V2W.LEFT_UNIT] = V2U.px; words[V2W.LEFT_VALUE] = f32Bits(v); }
            }
            if (table.right) {
              const v = resolveMathDecompValue(table.right, cbW, snap, vpObj, rootFontSize);
              if (v !== null && Number.isFinite(v)) { words[V2W.RIGHT_UNIT] = V2U.px; words[V2W.RIGHT_VALUE] = f32Bits(v); }
            }
            if (table.top) {
              const v = resolveMathDecompValue(table.top, cbH, snap, vpObj, rootFontSize);
              if (v !== null && Number.isFinite(v)) { words[V2W.TOP_UNIT] = V2U.px; words[V2W.TOP_VALUE] = f32Bits(v); }
            }
            if (table.bottom) {
              const v = resolveMathDecompValue(table.bottom, cbH, snap, vpObj, rootFontSize);
              if (v !== null && Number.isFinite(v)) { words[V2W.BOTTOM_UNIT] = V2U.px; words[V2W.BOTTOM_VALUE] = f32Bits(v); }
            }
          }
        }
      }
    }

    // 2c. ABI v2 side tables: UST1 canonical wire stream (`air_layout_set_side_tables`).
    // Resolver-emitted typed side tables are forwarded 1:1 into a UST1 document
    // (same row order => StyleRecord ref words 108..119 keep addressing the same
    // rows); rows only reachable from legacy side-channel hooks are synthesized and
    // appended, and the consumer style-word copy receives the new ref word.
    // Display override / text-overflow / vertical-align / transform-pct flags ride
    // the StyleRecord rev1 words 120..125 (the resolver emits rev1 by default; the
    // bridge upgrades rev0 consumer copies when a legacy channel supplies a value).
    let layoutV2Transforms = null;
    let sideTableWords = new Uint32Array(0);
    let sideTableRowCounts = null;
    {
      const gridDisplayCode = enumCodeOf(STYLE_V2_ENUM.display, 'grid');
      const inlineGridDisplayCode = enumCodeOf(STYLE_V2_ENUM.display, 'inline-grid');
      const tableDisplayCode = enumCodeOf(STYLE_V2_ENUM.display, 'table');
      const inlineTableDisplayCode = enumCodeOf(STYLE_V2_ENUM.display, 'inline-table');
      const tableCellDisplayCode = enumCodeOf(STYLE_V2_ENUM.display, 'table-cell');
      const isGridContainerRow = (row) => {
        if (row < 0 || row >= n || isTextRows[row]) return false;
        const code = meta[row].words[V2W.DISPLAY] >>> 0;
        return code === gridDisplayCode || code === inlineGridDisplayCode;
      };
      const tableCtxViewport = { width: vp.width, height: vp.height };
      const canBumpRev1 = (w) => {
        const rev = w[0] >>> 0;
        if (rev === V2_SCHEMA_REV_V1 || rev === V2_SCHEMA_REV_V2 || rev === V2_SCHEMA_REV_V3) return true;
        if (rev !== 0) return false;
        for (let i = 120; i < 128; i += 1) {
          if ((w[i] >>> 0) !== 0) return false;
        }
        return true;
      };

      // S6-5d: typed StyleRecord v2 side tables only. The legacy v1 side-table
      // hook / option transform table channel is retired; transform rows arrive
      // through `getStyleRecordV2SideTables` / `styleRecordV2SideTables` and
      // the ref word 110.
      const resolvedSideTables = resolveV2SideTables(env);
      layoutV2Transforms = resolvedSideTables && Array.isArray(resolvedSideTables.transforms)
        ? resolvedSideTables.transforms
        : null;
      const transformPctFlagsForRow = (info) => {
        if (!layoutV2Transforms) return 0;
        const v2Ref = info.words[V2_REF_WORD.TRANSFORMS] >>> 0;
        if (v2Ref === 0) return 0;
        const row = layoutV2Transforms[v2Ref - 1];
        if (!row || typeof row !== 'object') return 0;
        return sideTransformPctFlagsFromV2Row(row);
      };

      // UST1 document: resolver rows first (1:1 row ids), synthesized rows appended.
      // Resolver row counts (before synthesis) decide whether a stamped ref word is
      // backed by forwarded resolver tables or is dangling (tables not supplied).
      const resolverRowCounts = {};
      for (const kind of UST1_SIDE_TABLES) {
        resolverRowCounts[kind] = resolvedSideTables && Array.isArray(resolvedSideTables[kind])
          ? resolvedSideTables[kind].length
          : 0;
      }
      const ust1 = createUst1TableBuilder();
      appendResolverUst1Tables(ust1, resolvedSideTables);

      // Text-overflow channel: rev1 word 121 carries the effective mode. Text rows
      // carry the ancestor-resolved mode (nowrap/pre gate); element rows carry
      // their own declaration. Mirrors the former AIRS field 18 mode channel.
      const textOverflowDefaultRaw = callOptions && callOptions.textOverflow !== undefined
        ? callOptions.textOverflow
        : opts.textOverflow;
      const textOverflowDefault = normalizeSideTextOverflow(textOverflowDefaultRaw);
      const textOverflowNodeCache = new Map();
      const declaredTextOverflowAt = (row) => {
        if (textOverflowNodeCache.has(row)) return textOverflowNodeCache.get(row);
        let value = null;
        // Rev1 word 121 wins over every legacy channel (M142 precedence):
        // a rev1 clip must suppress a hook-declared ellipsis, and a
        // rev1 ellipsis needs no hook/style-field declaration at all.
        const rowInfo0 = meta[row];
        if (rowInfo0) value = rev1TextOverflowMode(rowInfo0.words);
        const rowNode = nodes[row];
        if (value === null && typeof env.getTextOverflow === 'function') {
          let raw;
          try { raw = env.getTextOverflow(rowNode, null); } catch (_tfErr) {
            if (isStyleKernelResolverError(_tfErr)) throw _tfErr;
            raw = undefined;
          }
          value = normalizeSideTextOverflow(raw);
        }
        if (value === null) {
          const rowInfo = meta[row];
          if (rowInfo) value = readSideTextOverflowFromStyleFields(rowInfo.record);
          if (value === null) value = readSideTextOverflowFromStyleFields(rowNode);
          if (value === null && rowNode && typeof rowNode === 'object') {
            value = readSideTextOverflowFromStyleFields(safeGet(rowNode, 'style'));
          }
        }
        textOverflowNodeCache.set(row, value);
        return value;
      };
      const textOverflowForTextRow = (row) => {
        let cursor = row;
        let hops = 0;
        while (cursor >= 0 && hops < 10000) {
          const declared = declaredTextOverflowAt(cursor);
          if (declared !== null) return declared;
          cursor = parentRows[cursor];
          hops += 1;
        }
        return textOverflowDefault;
      };
      // Only text-row ancestor elements need the hook-backed text-overflow
      // lookup for their own side record; unrelated elements skip the hook
      // fan-out (style-field declarations stay cheap and unconditional).
      const textAncestorRow = reuseBuffer('full.textAncestorRow', n, Uint8Array);
      for (let row = 0; row < n; row += 1) {
        if (!isTextRows[row]) continue;
        let ancestor = parentRows[row];
        let hops = 0;
        while (ancestor >= 0 && ancestor < n && hops < n) {
          if (textAncestorRow[ancestor] !== 0) break;
          textAncestorRow[ancestor] = 1;
          ancestor = parentRows[ancestor];
          hops += 1;
        }
      }

      for (let row = 0; row < n; row += 1) {
        if (hidden[row]) continue;
        const info = meta[row];
        const node = nodes[row];
        let patched = false;
        let words = info.words;
        const mutableWords = () => {
          if (!patched) {
            words = words.slice(0, STYLE_WORDS);
            patched = true;
          }
          return words;
        };
        // Upgrade a rev0 consumer copy to rev1 before writing extension words
        // 120..125 (rev0 records must keep all 120..127 zero; rev1 keeps 126..127
        // zero; rev2/rev3 keep their extras payload — words 120..125 are writable
        // and words 126/127 extras are preserved).
        if (isTextRows[row]) {
          const wsKw = info.snapshot && info.snapshot.whiteSpaceKeyword;
          if (wsKw === 'nowrap' || wsKw === 'pre') {
            const mode = textOverflowForTextRow(row);
            if (mode === 'clip' || mode === 'ellipsis') {
              const code = mode === 'ellipsis' ? 2 : 1;
              if ((words[121] >>> 0) !== code && canBumpRev1(words)) {
                const w = mutableWords();
                if ((w[0] >>> 0) === 0) w[0] = V2_SCHEMA_REV_V1;
                w[121] = code;
              }
            }
          }
          if (patched) info.words = words;
          continue;
        }

        // Display override (rev1 word 120) rides the StyleRecord v2 rev1 payload
        // emitted by the resolver; no v1 display slot is read (S6-5d).
        const isContainer = isGridContainerRow(row);
        const parentRow = parentRows[row];
        const isGridChild = parentRow >= 0 && isGridContainerRow(parentRow);
        if ((isContainer || isGridChild) && typeof env.getGridStyle === 'function') {
          let gs = null;
          try { gs = env.getGridStyle(node); } catch (_gridHookErr) {
            if (isStyleKernelResolverError(_gridHookErr)) throw _gridHookErr;
            gs = null;
          }
          if (gs && typeof gs === 'object' && !Array.isArray(gs)) {
            const gridInfo = buildGridHookRow(gs, isContainer, ust1);
            // Explicit/hook grid data wins over a resolver side-table row (base
            // precedence: grid side styles historically came from getGridStyle).
            // When the hook yields nothing the stamped ref word 115 is kept (it
            // resolves against the forwarded resolver gridTracks table, or is
            // neutralized later if the row is unavailable).
            if (gridInfo.gridRow !== null) {
              mutableWords()[V2_REF_WORD.GRID_TRACKS] = ust1PushRow(ust1, "gridTracks", gridInfo.gridRow);
            }
            if (isContainer) {
              let touched = false;
              const w = mutableWords();
              if (gridInfo.columnGap) {
                w[V2W.COLUMN_GAP_UNIT] = gridInfo.columnGap.unit >>> 0;
                w[V2W.COLUMN_GAP_VALUE] = f32Bits(gridInfo.columnGap.value);
                touched = true;
              }
              if (gridInfo.rowGap) {
                w[V2W.ROW_GAP_UNIT] = gridInfo.rowGap.unit >>> 0;
                w[V2W.ROW_GAP_VALUE] = f32Bits(gridInfo.rowGap.value);
                touched = true;
              }
              // Grid content alignment comes from the grid style object; the
              // legacy record default (flex-start) must not disable the CSS
              // grid 'normal' auto-track stretch when undeclared.
              const justifyRaw = sidePickGridValue(gs, ['justifyContent', 'justify-content']);
              const justifyCode = enumCodeOf(STYLE_V2_ENUM.alignment, sideCleanKeyword(justifyRaw) || 'normal');
              if (justifyCode) {
                w[V2W.JUSTIFY_CONTENT] = justifyCode >>> 0;
                touched = true;
              }
              const alignContentRaw = sidePickGridValue(gs, ['alignContent', 'align-content']);
              const alignContentCode = enumCodeOf(STYLE_V2_ENUM.alignment, sideCleanKeyword(alignContentRaw) || 'normal');
              if (alignContentCode) {
                w[V2W.ALIGN_CONTENT] = alignContentCode >>> 0;
                touched = true;
              }
              void touched;
            }
          }
        }
        if (isGridChild) {
          const wTag = words[V2W.WIDTH_UNIT] >>> 0;
          const hTag = words[V2W.HEIGHT_UNIT] >>> 0;
          const widthDefinite = wTag !== 0 && wTag !== V2U.autoKeyword;
          const heightDefinite = hTag !== 0 && hTag !== V2U.autoKeyword;
          const autoLeft = (words[V2W.MARGIN_LEFT_UNIT] >>> 0) === V2U.autoKeyword;
          const autoRight = (words[V2W.MARGIN_RIGHT_UNIT] >>> 0) === V2U.autoKeyword;
          const autoTop = (words[V2W.MARGIN_TOP_UNIT] >>> 0) === V2U.autoKeyword;
          const autoBottom = (words[V2W.MARGIN_BOTTOM_UNIT] >>> 0) === V2U.autoKeyword;
          if ((widthDefinite && (autoLeft || autoRight)) || (heightDefinite && (autoTop || autoBottom))) {
            // The kernel grid placement resolves justify-self/align-self but
            // does not redistribute free space to auto margins; map grid-item
            // auto margins onto the equivalent alignment keyword.
            const w = mutableWords();
            if (widthDefinite && (autoLeft || autoRight)) {
              const kw = autoLeft && autoRight ? 'center' : (autoLeft ? 'end' : 'start');
              const code = enumCodeOf(STYLE_V2_ENUM.alignment, kw);
              if (code) w[V2W.JUSTIFY_SELF] = code >>> 0;
            }
            if (heightDefinite && (autoTop || autoBottom)) {
              const kw = autoTop && autoBottom ? 'center' : (autoTop ? 'end' : 'start');
              const code = enumCodeOf(STYLE_V2_ENUM.alignment, kw);
              if (code) w[V2W.ALIGN_SELF] = code >>> 0;
            }
          }
        }
        const v2Display = info.words[V2W.DISPLAY] >>> 0;
        const displayOverrideCode = info.words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
        const isTableish = v2Display === tableDisplayCode
          || v2Display === inlineTableDisplayCode
          || v2Display === tableCellDisplayCode
          || SIDE_TABLE_DISPLAY_OVERRIDE_CODES.indexOf(displayOverrideCode) !== -1;
        if (isTableish) {
          const tableRef = words[V2_REF_WORD.TABLE_STYLES] >>> 0;
          // Base precedence: a resolver tableStyles row referenced by word 118 wins
          // when its table was forwarded; otherwise (ref 0 or dangling ref whose
          // table was not supplied) synthesize from the legacy hook/style channels.
          const resolverHasTableRow = tableRef !== 0 && tableRef <= resolverRowCounts.tableStyles;
          if (!resolverHasTableRow) {
            const tableCtx = {
              fontSize: info.snapshot && Number.isFinite(info.snapshot.fontSize) ? info.snapshot.fontSize : 16,
              rootFontSize,
              viewport: tableCtxViewport,
            };
            const tableRow = collectUst1TableHookRow(node, info.record, env, tableCtx);
            if (tableRow !== null) {
              mutableWords()[V2_REF_WORD.TABLE_STYLES] = ust1PushRow(ust1, "tableStyles", tableRow);
            }
          }
        }
        let declaredOverflow = rev1TextOverflowMode(words);
        if (declaredOverflow !== null) {
          // Rev1 word 121 is authoritative for this element row too.
        } else if (textAncestorRow[row] !== 0) {
          declaredOverflow = declaredTextOverflowAt(row);
        } else {
          declaredOverflow = readSideTextOverflowFromStyleFields(info.record);
          if (declaredOverflow === null) declaredOverflow = readSideTextOverflowFromStyleFields(node);
          if (declaredOverflow === null && node && typeof node === 'object') {
            declaredOverflow = readSideTextOverflowFromStyleFields(safeGet(node, 'style'));
          }
        }
        if (declaredOverflow !== null) {
          const code = declaredOverflow === 'ellipsis' ? 2 : 1;
          if ((words[121] >>> 0) !== code && canBumpRev1(words)) {
            const w = mutableWords();
            if ((w[0] >>> 0) === 0) w[0] = V2_SCHEMA_REV_V1;
            w[121] = code;
          }
        }
        // Rev1 word 122/123 wins over the legacy numeric vertical-align channel:
        // when the record already carries a numeric vertical-align the legacy
        // payload is not emitted.
        if (typeof info.verticalAlignRaw === 'string' && rev1VerticalAlignUnit(words) === 0) {
          const vaPayload = sideVerticalAlignPayload(info.verticalAlignRaw);
          if (vaPayload && canBumpRev1(words)) {
            const w = mutableWords();
            if ((w[0] >>> 0) === 0) w[0] = V2_SCHEMA_REV_V1;
            w[122] = vaPayload[0] >>> 0;
            w[123] = vaPayload[1] >>> 0;
          }
        }
        // Transform percent flags: an existing nonzero rev1 word 125 wins (kernel
        // precedence); otherwise the transforms-row/legacy-table flags are written.
        const transformPctFlags = transformPctFlagsForRow(info);
        if (transformPctFlags !== 0 && (words[125] >>> 0) === 0 && canBumpRev1(words)) {
          const w = mutableWords();
          if ((w[0] >>> 0) === 0) w[0] = V2_SCHEMA_REV_V1;
          w[125] = transformPctFlags >>> 0;
        }
        if (patched) info.words = words;
      }
      const rowCounts = new Array(UST1_SIDE_TABLES.length);
      for (let k = 0; k < UST1_SIDE_TABLES.length; k += 1) rowCounts[k] = ust1.tables[UST1_SIDE_TABLES[k]].length;
      sideTableRowCounts = rowCounts;
      // M254: when the kernel reads STYLE_UST1 from an ABI v3 handoff segment
      // the JS UST1 wire encoder/word exchange is skipped entirely (row counts
      // above still drive the JS-side dangling-ref sanitization for parity).
      sideTableWords = useStyleUst1Segment ? new Uint32Array(0) : encodeUst1SideTableWords(ust1, sideTableEncodeCache);
    }

    // 3. Text runs (real text nodes first, then pseudo content texts).
    const runs = [];
    const rowRunId = reuseBuffer('full.rowRunId', n, Int32Array).fill(-1);
    const charCache = new Map();
    let measuredTextNodes = 0;
    for (let row = 0; row < n; row += 1) {
      if (!isTextRows[row]) continue;
      const info = meta[row];
      const selectedAsset = selectFontAssetForRun(fontAssetPlan, env, info, nodes[row], textOfRows[row]);
      let run;
      if (selectedAsset) {
        activeFontAssetAttempt = true;
        run = buildFontAssetRun(textOfRows[row], info.snapshot, selectedAsset.id);
      } else {
        run = buildTextRunInput(
          textOfRows[row],
          info.snapshot,
          info.record,
          env.measureTextRun,
          charCache,
          { measuredTextNodes: 0 },
        );
      }
      measuredTextNodes += 1;
      run.row = row;
      rowRunId[row] = runs.length;
      if (!selectedAsset) {
        info.words[V2W.LINE_HEIGHT_KIND] = STYLE_V2_KIND.lineHeight.px;
        info.words[V2W.LINE_HEIGHT_VALUE] = f32Bits(run.normalLineHeight);
      }
      runs.push(run);
    }

    // 4. Pseudo element specs.
    const pseudoSpecs = [];
    if (hasPseudoHooks(env)) {
      for (let row = 0; row < n; row += 1) {
        if (isTextRows[row] || hidden[row]) continue;
        const originNode = nodes[row];
        for (let pIdx = 0; pIdx < PSEUDO_NAMES.length; pIdx += 1) {
          const pseudoName = PSEUDO_NAMES[pIdx];
          const spec = readPseudoSpecFor(env, originNode, pseudoName);
          if (!spec) continue;
          const synthetic = { nodeType: 1, tag: pseudoName, pseudoOf: originNode, pseudo: pseudoName };
          let pseudoMarginAuto = spec.marginAuto;
          if (pseudoMarginAuto === undefined && typeof env.getMarginAuto === 'function') {
            try { pseudoMarginAuto = env.getMarginAuto(synthetic, null); } catch (_pmErr) {
              if (isStyleKernelResolverError(_pmErr)) throw _pmErr;
              pseudoMarginAuto = undefined;
            }
          }
          const pseudoStyle = resolveStyleFor(originNode, env, pseudoName, {
            style: spec.style,
            marginAuto: pseudoMarginAuto,
            verticalAlign: spec.verticalAlign,
            syntheticPseudoNode: synthetic,
          });
          if (pseudoStyle.displayNone) continue;
          // Kernel inline tree-flow treats any HAS_TEXT row (including a
          // synthesized pseudo row) as a bare text run, ignoring its explicit
          // inline-block box size. When the pseudo carries text plus explicit
          // box dimensions and the origin has no other content, lift it to a
          // block box so the text lays out inside the styled pseudo box.
          if (spec.text !== '' && pseudoStyleHasExplicitBox(pseudoStyle.words)) {
            const pDisplay = pseudoStyle.words[V2W.DISPLAY] >>> 0;
            const atomicInline = pDisplay === DISPLAY_INLINE_BLOCK_CODE
              || pDisplay === DISPLAY_INLINE_FLEX_CODE
              || pDisplay === DISPLAY_INLINE_GRID_CODE;
            if (atomicInline && originHasNoContent(originNode)) {
              const lifted = pseudoStyle.words.slice(0, STYLE_WORDS);
              lifted[V2W.DISPLAY] = DISPLAY_BLOCK_CODE;
              pseudoStyle.words = lifted;
            }
          }
          const pseudoEntry = {
            originRow: row,
            kind: pseudoName === '::before' ? 1 : 2,
            pseudoName,
            words: pseudoStyle.words,
            snapshot: pseudoStyle.snapshot,
            record: pseudoStyle.record,
            displayNone: pseudoStyle.displayNone,
            text: spec.text,
            textRunId: NONE_TEXT_RUN,
            syntheticPseudoNode: synthetic,
          };
          if (spec.text !== '') {
            const selectedAsset = selectFontAssetForRun(fontAssetPlan, env, pseudoStyle, originNode, spec.text);
            let run;
            if (selectedAsset) {
              activeFontAssetAttempt = true;
              run = buildFontAssetRun(spec.text, pseudoStyle.snapshot, selectedAsset.id);
            } else {
              run = buildTextRunInput(
                spec.text,
                pseudoStyle.snapshot,
                pseudoStyle.record,
                env.measureTextRun,
                charCache,
                { measuredTextNodes: 0 },
              );
            }
            measuredTextNodes += 1;
            pseudoEntry.textRunId = runs.length;
            runs.push(run);
          }
          pseudoSpecs.push(pseudoEntry);
        }
      }
    }

    // 5. Node columns + flat style table.
    const styleCount = n + pseudoSpecs.length;
    const flagsCol = new Uint32Array(n);
    const intrinsicWCol = new Float32Array(n);
    const intrinsicHCol = new Float32Array(n);
    const colSpanCol = new Uint16Array(n);
    const rowSpanCol = new Uint16Array(n);
    for (let row = 0; row < n; row += 1) {
      const info = meta[row];
      let flags = 0;
      if (rowRunId[row] >= 0) flags |= NODE_HAS_TEXT;
      if (info.displayNone) flags |= NODE_DISPLAY_NONE;
      if (info.fixed) flags |= NODE_FIXED;
      if (info.absolute) flags |= NODE_ABSOLUTE;
      if (info.sticky) flags |= NODE_STICKY;
      if (!isTextRows[row] && nodeTagLowerOf(nodes[row]) === 'button') flags |= NODE_BUTTON_TAG;
      if (info.transformCb) flags |= NODE_TRANSFORM_CB;
      if (info.hasOrder) flags |= NODE_HAS_ORDER;
      if (!isTextRows[row] && !hidden[row]) {
        const intrinsic = intrinsicOf(nodes[row], env);
        if (intrinsic) {
          flags |= NODE_REPLACED_INTRINSIC;
          intrinsicWCol[row] = intrinsic.w;
          intrinsicHCol[row] = intrinsic.h;
        }
        const span = tableSpanOf(nodes[row], env);
        colSpanCol[row] = span.colSpan;
        rowSpanCol[row] = span.rowSpan;
      } else {
        colSpanCol[row] = 1;
        rowSpanCol[row] = 1;
      }
      flagsCol[row] = flags >>> 0;
    }

    // 5a. Fold rem / viewport-unit slots to px against the authoritative root
    // font size and viewport before any StyleTable upload (the Rust kernel
    // resolves rem against a fixed 16px base and only feeds root_font_size to
    // text metrics).
    {
      const foldRem = (words) => {
        let copy = null;
        for (let i = 0; i < REM_SLOTS.length; i += 1) {
          const slot = REM_SLOTS[i];
          const unitWord = slot[0];
          const valueWord = slot[1];
          if ((words[unitWord] >>> 0) !== V2U.rem) continue;
          if (!copy) copy = words.slice(0, STYLE_WORDS);
          const v = bitsF32(words[valueWord] >>> 0);
          if (Number.isFinite(v)) {
            copy[unitWord] = V2U.px;
            copy[valueWord] = f32Bits(v * rootFontSize);
          } else {
            copy[unitWord] = 0;
            copy[valueWord] = 0;
          }
        }
        return copy || words;
      };
      if (n > 0 && !isTextRows[0] && Number.isFinite(rootFontSize) && rootFontSize > 0) {
        meta[0].words[V2W.FONT_SIZE_KIND] = STYLE_V2_KIND.scalar.value;
        meta[0].words[V2W.FONT_SIZE_VALUE] = f32Bits(rootFontSize);
      }
      const foldViewportUnits = (words) => {
        let copy = null;
        for (let i = 0; i < REM_SLOTS.length; i += 1) {
          const slot = REM_SLOTS[i];
          const unitWord = slot[0];
          const valueWord = slot[1];
          const tag = words[unitWord] >>> 0;
          if (tag !== V2U.vw && tag !== V2U.vh) continue;
          if (!copy) copy = words.slice(0, STYLE_WORDS);
          const v = bitsF32(words[valueWord] >>> 0);
          if (Number.isFinite(v)) {
            const base = tag === V2U.vw ? vp.width : vp.height;
            copy[unitWord] = V2U.px;
            copy[valueWord] = f32Bits((v * base) / 100);
          } else {
            copy[unitWord] = 0;
            copy[valueWord] = 0;
          }
        }
        return copy || words;
      };
      for (let row = 0; row < n; row += 1) meta[row].words = foldViewportUnits(foldRem(meta[row].words));
      for (let i = 0; i < pseudoSpecs.length; i += 1) pseudoSpecs[i].words = foldViewportUnits(foldRem(pseudoSpecs[i].words));
    }

    // 5a-bis. Neutralize dangling side-table ref words. Stamped StyleRecord v2 rows
    // may reference resolver side-table rows that were not forwarded into this
    // call's UST1 stream (resolver tables absent/partial, e.g. records resolved via
    // resolveTree with only hook layout options). The kernel validates every ref
    // word 108..119 against the decoded tables fail-closed, so a single dangling
    // ref would otherwise reject the whole side-table stream.
    if (sideTableRowCounts) {
      const sanitizeSideRefs = (words) => {
        let copy = null;
        for (let i = 0; i < UST1_SIDE_TABLES.length; i += 1) {
          const refWord = 108 + i;
          const ref = words[refWord] >>> 0;
          if (ref !== 0 && ref > sideTableRowCounts[i]) {
            if (!copy) copy = words.slice(0, STYLE_WORDS);
            copy[refWord] = 0;
          }
        }
        return copy || words;
      };
      for (let row = 0; row < n; row += 1) meta[row].words = sanitizeSideRefs(meta[row].words);
      for (let i = 0; i < pseudoSpecs.length; i += 1) pseudoSpecs[i].words = sanitizeSideRefs(pseudoSpecs[i].words);
    }

    // 5b. Incremental submission over the persistent Rust session: when the
    // previous pass left a comparable row layout, send only changed columns /
    // styles / text runs through `air_layout_apply_delta`. Topology changes or
    // any delta ABI failure fall back to the full `set_tree` baseline below.
    const submission = buildSubmissionState({
      n,
      styleCount,
      parentRows,
      flagsCol,
      intrinsicWCol,
      intrinsicHCol,
      colSpanCol,
      rowSpanCol,
      rowRunId,
      meta,
      pseudoSpecs,
      runs,
      sideTableWords,
    });
    const headerFontAssetId = fontAssetPlan && fontAssetPlan.defaultAsset ? fontAssetPlan.defaultId : FONT_ASSET_NONE;
    submission.header = {
      width: vp.width,
      height: vp.height,
      scrollX: vp.scrollX,
      scrollY: vp.scrollY,
      dpr: vp.dpr,
      rootFontSize,
      fontAssetId: headerFontAssetId,
    };
    let handle = 0;
    let deltaApplied = false;
    // M192: the session's registered FontAsset set must match this pass exactly
    // (ids map to specific FAF1 bytes); any change rebuilds the session through
    // the full set_tree path, which re-registers the assets first.
    if (sessionHandle && !fontAssetPlanMatchesSession(fontAssetPlan)) {
      releaseSession();
    }
    if (lastSubmission && n > 0 && !handoff && !layoutExtrasEnabled) {
      try {
        deltaApplied = tryApplyIncrementalDelta(api, submission, {
          width: vp.width,
          height: vp.height,
          scrollX: vp.scrollX,
          scrollY: vp.scrollY,
          dpr: vp.dpr,
          rootFontSize,
          fontAssetId: headerFontAssetId,
        });
        if (deltaApplied) handle = sessionHandle;
      } catch (_deltaError) {
        deltaApplied = false;
        handle = 0;
        releaseSession();
      }
    }
    if (!deltaApplied) {
    // M192: create the session and register FontAssets before staging the main
    // input buffer — registration stages FAF1 bytes through the shared Layout
    // slot, which resets the slot cursor and would overwrite written input.
    if (fontAssetPlan) {
      const preHandle = ensureSession(api);
      syncSessionFontAssets(api, preHandle, fontAssetPlan);
    }

    // 6. Scratch arena plan.
    let cursor = 0;
    const reserve = (bytes, align) => {
      const a = align || 4;
      cursor = (cursor + a - 1) & ~(a - 1);
      const p = cursor;
      cursor += bytes;
      return p;
    };
    const headerOff = reserve(HEADER_BYTES, 4);
    const parentOff = reserve(Math.max(4, n * 4), 4);
    const styleIdOff = reserve(Math.max(4, n * 4), 4);
    const flagsOff = reserve(Math.max(4, n * 4), 4);
    const textRunIdOff = reserve(Math.max(4, n * 4), 4);
    const intrinsicWOff = reserve(Math.max(4, n * 4), 4);
    const intrinsicHOff = reserve(Math.max(4, n * 4), 4);
    const colSpanOff = reserve(Math.max(2, n * 2), 2);
    const rowSpanOff = reserve(Math.max(2, n * 2), 2);
    const externalOff = reserve(Math.max(4, n * 4), 4);
    const dirtyRowsOff = reserve(Math.max(4, n * 4), 4);
    const styleTableOff = useStyleRowsSegment ? 0 : reserve(styleCount * STYLE_BYTES, 4);
    const pseudoDescOff = pseudoSpecs.length > 0 ? reserve(pseudoSpecs.length * PSEUDO_DESC_BYTES, 4) : 0;
    const sideWordsOff = sideTableWords.length > 0 && !useStyleUst1Segment ? reserve(sideTableWords.length * 4, 4) : 0;
    let layoutExtrasWords = null;
    if (layoutExtrasEnabled) {
      try {
        const rows = new Array(styleCount);
        for (let row = 0; row < styleCount; row += 1) {
          let rowNode = null;
          if (row < n) rowNode = nodes[row];
          else {
            const spec = pseudoSpecs[row - n];
            rowNode = spec && (spec.syntheticPseudoNode || spec.node) ? (spec.syntheticPseudoNode || spec.node) : null;
          }
          rows[row] = collectLayoutExtrasRow(rowNode, env, vp, null, { pseudoContent: row >= n });
        }
        layoutExtrasWords = encodeLayoutExtrasStream(rows);
      } catch (_extrasEncodeError) {
        if (isStyleKernelResolverError(_extrasEncodeError)) throw _extrasEncodeError;
        layoutExtrasWords = null;
      }
    }
    const layoutExtrasOff = layoutExtrasWords && layoutExtrasWords.length > 0
      ? reserve(layoutExtrasWords.length * 4, 4)
      : 0;
    const runDescOffs = new Array(runs.length);
    const runBytesOffs = new Array(runs.length);
    const runAdvancesOffs = new Array(runs.length);
    for (let r = 0; r < runs.length; r += 1) {
      runDescOffs[r] = reserve(TEXT_DESC_BYTES, 4);
      runBytesOffs[r] = reserve(Math.max(1, runs[r].fontBytes), 1);
      const advCount = runs[r].advances ? runs[r].advances.length : 0;
      runAdvancesOffs[r] = reserve(Math.max(4, advCount * 4), 4);
    }
    const totalBytes = cursor;
    const basePtr = stageInputArena(api, totalBytes + 64);
    // Staging verified the slot capacity and may have grown memory (the
    // shared arena relocates its slots): rebuild views from the latest buffer
    // before writing.
    const stagedViews = memViews(api);
    const dv = stagedViews.dv;
    const rawBytes = stagedViews.bytes;
    const abs = (off) => (basePtr + off) >>> 0;

    // 7. Write header.
    const headerPtr = abs(headerOff);
    dv.setUint32(headerPtr, V2_VERSION, true);
    dv.setUint32(headerPtr + 4, HEADER_FULL, true);
    dv.setFloat32(headerPtr + 8, vp.width, true);
    dv.setFloat32(headerPtr + 12, vp.height, true);
    dv.setFloat32(headerPtr + 16, rootFontSize, true);
    dv.setUint32(headerPtr + 20, n, true);
    dv.setUint32(headerPtr + 24, styleCount, true);
    dv.setUint32(headerPtr + 28, runs.length, true);
    dv.setUint32(headerPtr + 32, fontAssetPlan && fontAssetPlan.defaultAsset ? fontAssetPlan.defaultId : FONT_ASSET_NONE, true);
    dv.setFloat32(headerPtr + 36, vp.scrollX, true);
    dv.setFloat32(headerPtr + 40, vp.scrollY, true);
    dv.setFloat32(headerPtr + 44, vp.dpr, true);
    // Every staged column below is 4-byte aligned (`reserve` aligns to 4 or 2),
    // so the native u32 view writes the identical little-endian words as
    // DataView and the float columns bit-cast through a shared scratch word.
    const u32 = stagedViews.u32;
    const parentBase = abs(parentOff) >>> 2;
    const styleIdBase = abs(styleIdOff) >>> 2;
    const flagsBase = abs(flagsOff) >>> 2;
    const textRunIdBase = abs(textRunIdOff) >>> 2;
    const intrinsicWBase = abs(intrinsicWOff) >>> 2;
    const intrinsicHBase = abs(intrinsicHOff) >>> 2;
    const externalBase = abs(externalOff) >>> 2;
    const dirtyRowsBase = abs(dirtyRowsOff) >>> 2;
    const f32Buf = new ArrayBuffer(4);
    const f32View = new DataView(f32Buf);
    const f32Word = new Uint32Array(f32Buf);
    const f32BitsOf = (v) => { f32View.setFloat32(0, v, true); return f32Word[0]; };

    // 8. Write SoA columns.
    for (let row = 0; row < n; row += 1) {
      u32[parentBase + row] = parentRows[row] >>> 0;
      u32[styleIdBase + row] = row;
      u32[flagsBase + row] = flagsCol[row] >>> 0;
      const runId = rowRunId[row] >= 0 ? rowRunId[row] : NONE_TEXT_RUN;
      u32[textRunIdBase + row] = runId >>> 0;
      u32[intrinsicWBase + row] = f32BitsOf(intrinsicWCol[row]);
      u32[intrinsicHBase + row] = f32BitsOf(intrinsicHCol[row]);
      dv.setUint16(abs(colSpanOff) + row * 2, colSpanCol[row], true);
      dv.setUint16(abs(rowSpanOff) + row * 2, rowSpanCol[row], true);
      u32[externalBase + row] = row;
      u32[dirtyRowsBase + row] = row;
    }

    // 9. Write flat StyleTable (128 u32 words per row). Skipped when the
    // kernel reads STYLE_ROWS from an ABI v3 handoff segment instead.
    if (!useStyleRowsSegment) {
      let p = abs(styleTableOff) >>> 2;
      for (let row = 0; row < n; row += 1) {
        const words = meta[row].words;
        for (let w = 0; w < STYLE_WORDS; w += 1) u32[p + w] = words[w] >>> 0;
        p += STYLE_WORDS;
      }
      for (let i = 0; i < pseudoSpecs.length; i += 1) {
        const words = pseudoSpecs[i].words;
        for (let w = 0; w < STYLE_WORDS; w += 1) u32[p + w] = words[w] >>> 0;
        p += STYLE_WORDS;
      }
    }

    // 10. Write text run descriptors + payloads.
    for (let r = 0; r < runs.length; r += 1) {
      const run = runs[r];
      const desc = abs(runDescOffs[r]);
      const bytesPtr = abs(runBytesOffs[r]);
      const advPtr = abs(runAdvancesOffs[r]);
      const fontAssetId = run.fontAssetId === undefined ? FONT_ASSET_NONE : run.fontAssetId;
      const usesFontAsset = fontAssetId !== FONT_ASSET_NONE;
      dv.setUint32(desc + 0, r, true);
      dv.setUint32(desc + 4, 0, true);
      dv.setUint32(desc + 8, bytesPtr, true);
      dv.setUint32(desc + 12, run.fontBytes, true);
      dv.setUint32(desc + 16, usesFontAsset ? fontAssetId : FONT_ASSET_NONE, true);
      u32[(desc + 20) >>> 2] = f32Bits(run.fontSize);
      dv.setUint32(desc + 24, 1, true);
      dv.setUint32(desc + 28, usesFontAsset ? 0 : advPtr, true);
      dv.setUint32(desc + 32, usesFontAsset ? 0 : run.advances.length, true);
      dv.setUint32(desc + 36, usesFontAsset ? 0 : 1, true);
      u32[(desc + 40) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.ascent);
      u32[(desc + 44) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.descent);
      u32[(desc + 48) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.normalLineHeight);
      u32[(desc + 52) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.lineAscent);
      u32[(desc + 56) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.lineBoxHeight);
      dv.setUint32(desc + 60, F32_NAN_BITS, true);
      u32[(desc + 64) >>> 2] = usesFontAsset ? 0 : f32BitsOf(run.xHeight);
      dv.setUint32(desc + 68, 0, true);
      writeUtf8(rawBytes, bytesPtr, run.text);
      if (!usesFontAsset) {
        const advBase = advPtr >>> 2;
        for (let i = 0; i < run.advances.length; i += 1) {
          u32[advBase + i] = f32BitsOf(run.advances[i]);
        }
      }
    }

    // 10b. Side-table word stream (u32 words). Skipped when the kernel reads
    // STYLE_UST1 from an ABI v3 handoff segment instead.
    if (sideWordsOff) {
      const sideBase = abs(sideWordsOff) >>> 2;
      for (let i = 0; i < sideTableWords.length; i += 1) {
        u32[sideBase + i] = sideTableWords[i] >>> 0;
      }
    }

    // 10c. M462 `hooks-v1` typed layout-extras word stream (u32 words).
    if (layoutExtrasOff) {
      const extrasBase = abs(layoutExtrasOff) >>> 2;
      for (let i = 0; i < layoutExtrasWords.length; i += 1) {
        u32[extrasBase + i] = layoutExtrasWords[i] >>> 0;
      }
    }

    // 11. Pseudo specs descriptors.
    for (let i = 0; i < pseudoSpecs.length; i += 1) {
      const spec = pseudoSpecs[i];
      const p = abs(pseudoDescOff) + i * PSEUDO_DESC_BYTES;
      dv.setUint32(p + 0, spec.originRow, true);
      dv.setUint32(p + 4, spec.kind, true);
      dv.setUint32(p + 8, n + i, true);
      dv.setUint32(p + 12, spec.textRunId >>> 0, true);
      dv.setUint32(p + 16, spec.displayNone ? 1 : 0, true);
      dv.setUint32(p + 20, 0, true);
      dv.setFloat32(p + 24, 0, true);
      dv.setFloat32(p + 28, 0, true);
    }

    // 12. Drive the ABI v2 session (full `set_tree` baseline path).
    handle = ensureSession(api);
    const hadPseudoSpecs = lastSubmission ? lastSubmission.pseudoCount : 0;
    try {
      if (useStyleRowsSegment) {
        const setStatus = api.air_layout_set_tree_from_segments(
          handle,
          headerPtr,
          abs(parentOff),
          abs(styleIdOff),
          abs(flagsOff),
          abs(textRunIdOff),
          abs(intrinsicWOff),
          abs(intrinsicHOff),
          abs(colSpanOff),
          abs(rowSpanOff),
          abs(externalOff),
          handoff.styleRowsSegmentId,
        ) >>> 0;
        expectHandoffOk(setStatus, 'set_tree_from_segments', 'air_layout_set_tree_from_segments');
      } else {
        const setStatus = api.air_layout_set_tree(
          handle,
          headerPtr,
          abs(parentOff),
          abs(styleIdOff),
          abs(flagsOff),
          abs(textRunIdOff),
          abs(intrinsicWOff),
          abs(intrinsicHOff),
          abs(colSpanOff),
          abs(rowSpanOff),
          abs(externalOff),
          abs(styleTableOff),
        ) >>> 0;
        expectOk(setStatus, 'set_tree', 'air_layout_set_tree');
      }
      if (useStyleUst1Segment) {
        const sideStatus = api.air_layout_set_side_tables_ust1_from_segment(
          handle,
          handoff.styleUst1SegmentId,
        ) >>> 0;
        expectHandoffOk(sideStatus, 'side_tables_ust1_from_segment', 'air_layout_set_side_tables_ust1_from_segment');
      } else {
        const sideStatus = api.air_layout_set_side_tables(
          handle,
          sideTableWords.length > 0 ? abs(sideWordsOff) : 0,
          sideTableWords.length,
        ) >>> 0;
        expectOk(sideStatus, 'side_tables', 'air_layout_set_side_tables');
      }
      if (layoutExtrasEnabled) {
        const extrasStatus = api.air_layout_set_layout_extras(
          handle,
          layoutExtrasOff ? abs(layoutExtrasOff) : 0,
          layoutExtrasOff ? styleCount : 0,
        ) >>> 0;
        expectOk(extrasStatus, 'layout_extras', 'air_layout_set_layout_extras');
      }
      for (let r = 0; r < runs.length; r += 1) {
        const status = api.air_layout_stage_text_run(handle, abs(runDescOffs[r])) >>> 0;
        expectOk(status, 'stage_text_run', 'air_layout_stage_text_run');
      }
      if (pseudoSpecs.length > 0) {
        const pseudoStatus = api.air_layout_set_pseudo_specs(handle, abs(pseudoDescOff), pseudoSpecs.length) >>> 0;
        expectOk(pseudoStatus, 'set_pseudo_specs', 'air_layout_set_pseudo_specs');
      } else if (hadPseudoSpecs) {
        const clearStatus = api.air_layout_set_pseudo_specs(handle, 0, 0) >>> 0;
        expectOk(clearStatus, 'set_pseudo_specs', 'air_layout_set_pseudo_specs');
      }
      // Full baseline recomputes every row from the submitted tree.
      const relayoutStatus = api.air_layout_relayout(handle, headerPtr, abs(dirtyRowsOff), n) >>> 0;
      expectOk(relayoutStatus, 'relayout', 'air_layout_relayout');
      lastSubmission = submission;
    } catch (err) {
      releaseSession();
      throw err;
    }
    }

    // 13. Read output tables.
    if (!deltaApplied) {
      lastOutputSnapshot = captureOutputSnapshot(api, handle, n, lastOutputSnapshot ? 1 - lastOutputSnapshot.slot : 0);
    }
    const outViews = memViews(api);
    const outView = outViews.dv;
    const outU32 = outViews.u32;
    const outCount = api.air_layout_output_count(handle) >>> 0;
    const outPtr = api.air_layout_output_ptr(handle) >>> 0;
    const lineCount = api.air_layout_lines_count(handle) >>> 0;
    const linesPtr = api.air_layout_lines_ptr(handle) >>> 0;
    const stickyCount = api.air_layout_sticky_count(handle) >>> 0;
    const stickyPtr = api.air_layout_sticky_ptr(handle) >>> 0;
    const pseudoCount = api.air_layout_pseudo_count(handle) >>> 0;
    const pseudoPtr = api.air_layout_pseudo_ptr(handle) >>> 0;
    const outStride = typeof api.air_layout_output_stride === 'function' ? (api.air_layout_output_stride() >>> 0) : OUTPUT_STRIDE;
    const lineStride = typeof api.air_layout_lines_stride === 'function' ? (api.air_layout_lines_stride() >>> 0) : LINE_STRIDE;

    const nodesMap = new Map();
    const pseudosMap = new Map();
    const stickyMap = new Map();
    const boxByRow = new Array(n).fill(null);
    const pseudoEntries = [];
    const hasPseudoTable = pseudoCount === outCount && pseudoPtr !== 0 && pseudoCount > 0;

    const sourceOffsetsCache = new Map();
    const readLines = (rowStart, rowCount, sourceText) => {
      const lines = [];
      let chars = null;
      if (rowCount > 0 && linesPtr !== 0 && typeof sourceText === 'string' && sourceText.length > 0) {
        chars = sourceOffsetsCache.get(sourceText);
        if (chars === undefined) {
          chars = codePointOffsetsOf(sourceText);
          sourceOffsetsCache.set(sourceText, chars);
        }
      }
      if (rowCount > 0 && linesPtr !== 0) {
        for (let j = 0; j < rowCount; j += 1) {
          const lineIdx = rowStart + j;
          if (lineIdx >= lineCount) break;
          const lb = linesPtr + lineIdx * lineStride;
          const lbw = lb >>> 2;
          const line = {
            x: outView.getFloat32(lb + LINE_OFF_X, true),
            y: outView.getFloat32(lb + LINE_OFF_Y, true),
            w: outView.getFloat32(lb + LINE_OFF_W, true),
            h: outView.getFloat32(lb + LINE_OFF_H, true),
          };
          if (chars) {
            const startChar = outU32[lbw + (LINE_OFF_START_CHAR >>> 2)];
            const endChar = outU32[lbw + (LINE_OFF_END_CHAR >>> 2)];
            const offsets = chars;
            const charLen = offsets.length - 1;
            if (endChar > startChar && startChar < charLen) {
              const lineFlags = outU32[lbw + (LINE_OFF_FLAGS >>> 2)];
              // LINE_FLAG_ELLIPSIS lines reserve the trailing slot (end_char-1)
              // for the rendered U+2026 ellipsis; the source prefix is
              // [start_char, end_char - 1).
              const endSlot = (lineFlags & LINE_FLAG_ELLIPSIS) !== 0
                ? Math.min(Math.max(startChar, endChar - 1), charLen)
                : Math.min(endChar, charLen);
              let slice = sourceText.slice(offsets[startChar], offsets[endSlot]);
              if ((lineFlags & LINE_FLAG_ELLIPSIS) !== 0) slice += '\u2026';
              try {
                LINE_TEXT_PROPERTY_DESC.value = slice;
                Object.defineProperty(line, 'text', LINE_TEXT_PROPERTY_DESC);
              } catch (_lineSliceErr) { /* ignore */ }
            }
          }
          lines.push(line);
        }
      }
      return lines;
    };

    const readBoxAt = (rowOffset, sourceText) => {
      const rowOffsetW = rowOffset >>> 2;
      const x = outView.getFloat32(rowOffset + OUT_OFF_RECT_BORDER, true);
      const y = outView.getFloat32(rowOffset + OUT_OFF_RECT_BORDER + 4, true);
      const w = outView.getFloat32(rowOffset + OUT_OFF_RECT_BORDER + 8, true);
      const h = outView.getFloat32(rowOffset + OUT_OFF_RECT_BORDER + 12, true);
      const cx = outView.getFloat32(rowOffset + OUT_OFF_RECT_CONTENT, true);
      const cy = outView.getFloat32(rowOffset + OUT_OFF_RECT_CONTENT + 4, true);
      const cw = outView.getFloat32(rowOffset + OUT_OFF_RECT_CONTENT + 8, true);
      const ch = outView.getFloat32(rowOffset + OUT_OFF_RECT_CONTENT + 12, true);
      const lineStart = outU32[rowOffsetW + (OUT_OFF_LINE_START >>> 2)];
      const lineCnt = outU32[rowOffsetW + (OUT_OFF_LINE_COUNT >>> 2)];
      return {
        x, y, w, h,
        contentX: cx, contentY: cy, contentW: cw, contentH: ch,
        lines: readLines(lineStart, lineCnt, sourceText),
        clipRect: null,
      };
    };

    const pseudoTextByOriginKind = pseudoSpecs.length > 0 ? new Map() : null;
    if (pseudoTextByOriginKind) {
      for (let pi = 0; pi < pseudoSpecs.length; pi += 1) {
        const spec = pseudoSpecs[pi];
        const key = spec.originRow * 4 + spec.kind;
        if (!pseudoTextByOriginKind.has(key)) pseudoTextByOriginKind.set(key, spec.text || '');
      }
    }
    const outputOriginRows = new Array(outCount);
    for (let i = 0; i < outCount; i += 1) {
      const rowOffset = outPtr + i * outStride;
      const rowOffsetW = rowOffset >>> 2;
      const flagsOut = outU32[rowOffsetW + (OUT_OFF_FLAGS_OUT >>> 2)];
      const extId = outU32[rowOffsetW + (OUT_OFF_EXTERNAL_NODE_ID >>> 2)];
      let kind = 0;
      let originRow = -1;
      if (hasPseudoTable) {
        const pb = pseudoPtr + i * PSEUDO_STRIDE;
        const pbw = pb >>> 2;
        originRow = outU32[pbw + (PSEUDO_OFF_ORIGIN_ROW >>> 2)];
        kind = outU32[pbw + (PSEUDO_OFF_KIND >>> 2)];
      } else if (extId !== NONE_EXTERNAL && extId < n) {
        originRow = extId;
      }
      // M448: output row -> input row (external id column; pseudo rows fall
      // back to the pseudo table's origin row). Feeds the sticky-v1 solver's
      // per-output-row scroll overrides and node mapping.
      if (extId !== NONE_EXTERNAL && extId < n) outputOriginRows[i] = extId;
      else if (originRow >= 0 && originRow < n) outputOriginRows[i] = originRow;
      else outputOriginRows[i] = i;
      if (originRow < 0 || originRow >= n) continue;
      if (hidden[originRow]) continue;
      if ((flagsOut & OUT_DISPLAY_NONE) !== 0) continue;
      if (kind === 0) {
        const sourceText = isTextRows[originRow] ? textOfRows[originRow] : '';
        const box = readBoxAt(rowOffset, sourceText);
        if ((flagsOut & OUT_ELLIPSIS) !== 0) {
          box.ellipsis = true;
          const lineText = box.lines.length > 0 ? box.lines[0].text : undefined;
          if (typeof lineText === 'string') box.ellipsisText = lineText;
        }
        boxByRow[originRow] = box;
        nodesMap.set(nodes[originRow], box);
      } else if (kind === 1 || kind === 2) {
        let pseudoText = '';
        if (pseudoTextByOriginKind) {
          const found = pseudoTextByOriginKind.get(originRow * 4 + kind);
          if (found !== undefined) pseudoText = found;
        }
        const box = readBoxAt(rowOffset, pseudoText);
        pseudoEntries.push({
          originRow,
          pseudoName: kind === 1 ? '::before' : '::after',
          box,
        });
      }
    }


    // 13a. Inline element box repair. The kernel emits corrupt border/content
    // left/top (and therefore w/h) for in-flow `display:inline` element rows
    // (e.g. `<kbd>` with padding/border inside a `<p>`), while the anonymous
    // text rows for their children in the same pass are exact. Rebuild an
    // inline box from its descendant text-row boxes: border box spans the
    // fragment span expanded by the inline padding/border chrome, anchored at
    // the fragment's own line box. A healthy kernel box already matches this
    // geometry and is left untouched.
    {
      const inlineDisplay = DISPLAY_INLINE_CODE;
      // Flex and grid items are blockified (CSS Display 3 §2.7), so an
      // `inline` child of a flex/grid container is laid out as a block box;
      // repairing it from descendant text widths would overwrite its
      // explicit width with the intrinsic text width.
      const blockifyingParentDisplays = BLOCKIFYING_PARENT_DISPLAYS;
      // Inline-level element boxes (atomic inlines and nested plain inlines)
      // contribute their own border box as a fragment of an enclosing inline
      // box; using the inner text rows instead would drop the nested chrome.
      const inlineLevelDisplays = INLINE_LEVEL_DISPLAYS;
      const subtreeEnd = new Int32Array(n);
      for (let row = 0; row < n; row += 1) subtreeEnd[row] = row + 1;
      for (let row = n - 1; row >= 0; row -= 1) {
        const p = parentRows[row];
        if (p >= 0 && subtreeEnd[row] > subtreeEnd[p]) subtreeEnd[p] = subtreeEnd[row];
      }
      const inlineChrome = (row) => {
        const src = meta[row].words;
        const px = (unitWord, valueWord) => {
          if ((src[unitWord] >>> 0) !== V2U.px) return 0;
          const v = bitsF32(src[valueWord] >>> 0);
          return Number.isFinite(v) && v > 0 ? v : 0;
        };
        return {
          left: px(V2W.PADDING_LEFT_UNIT, V2W.PADDING_LEFT_VALUE) + meta[row].borderLeft,
          right: px(V2W.PADDING_RIGHT_UNIT, V2W.PADDING_RIGHT_VALUE) + meta[row].borderRight,
        };
      };
      for (let row = n - 1; row >= 0; row -= 1) {
        if (isTextRows[row]) continue;
        const info = meta[row];
        if (!info || info.displayNone || info.fixed || info.absolute || info.sticky) continue;
        if ((info.words[V2W.DISPLAY] >>> 0) !== inlineDisplay) continue;
        const parentRow = parentRows[row];
        if (parentRow >= 0 && !isTextRows[parentRow]
          && blockifyingParentDisplays.has(meta[parentRow].words[V2W.DISPLAY] >>> 0)) continue;
        const box = boxByRow[row];
        if (!box || !Array.isArray(box.lines)) continue;
        // `box.lines.length > 0` is not a reason to skip: a kernel inline row
        // can carry line boxes while still reporting a narrow border box that
        // drops the horizontal padding/border chrome.
        let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
        let hasFragment = false;
        for (let d = row + 1; d < subtreeEnd[row]; d += 1) {
          const dBits = meta[d];
          if (dBits && (dBits.displayNone || dBits.fixed || dBits.absolute || dBits.sticky)) continue;
          if (!isTextRows[d]) {
            const dDisplay = dBits ? (dBits.words[V2W.DISPLAY] >>> 0) : 0;
            if (!inlineLevelDisplays.has(dDisplay)) continue;
            const db = boxByRow[d];
            if (!db || !(db.w > 0) || !(db.h > 0)) continue;
            if (!Number.isFinite(db.x) || !Number.isFinite(db.y)) continue;
            minX = Math.min(minX, db.x);
            maxX = Math.max(maxX, db.x + db.w);
            minY = Math.min(minY, db.y);
            maxY = Math.max(maxY, db.y + db.h);
            hasFragment = true;
            // Nested inline-level box already spans its own descendants.
            d = subtreeEnd[d] - 1;
            continue;
          }
          const tb = boxByRow[d];
          if (!tb || !(tb.w > 0) || !(tb.h > 0)) continue;
          if (!Number.isFinite(tb.x) || !Number.isFinite(tb.y)) continue;
          minX = Math.min(minX, tb.x);
          maxX = Math.max(maxX, tb.x + tb.w);
          minY = Math.min(minY, tb.y);
          maxY = Math.max(maxY, tb.y + tb.h);
          hasFragment = true;
        }
        if (!hasFragment || !(maxX > minX) || !(maxY > minY)) continue;
        const chrome = inlineChrome(row);
        const spanW = maxX - minX;
        const expectedX = minX - chrome.left;
        const expectedY = minY;
        const expectedW = spanW + chrome.left + chrome.right;
        const expectedH = maxY - minY;
        const tol = 0.05;
        if (
          Math.abs(box.x - expectedX) <= tol
          && Math.abs(box.y - expectedY) <= tol
          && Math.abs(box.w - expectedW) <= tol
          && Math.abs(box.h - expectedH) <= tol
        ) continue;
        box.x = expectedX;
        box.y = expectedY;
        box.w = expectedW;
        box.h = expectedH;
        box.contentX = minX;
        box.contentY = expectedY;
        box.contentW = spanW;
        box.contentH = expectedH;
      }
    }

    // 13b. Percent-bearing transform records: publish resolvedTransform and shift
    // pure-translation subtrees (M922 / M947 parity with the previous engine).
    // S6-5d: only the resolver's typed StyleRecord v2 `transforms` side table
    // (ref word 110) is consumed; the legacy v1 `tables.transforms` channel is
    // retired.
    {
      const v2Transforms = layoutV2Transforms;
      if (v2Transforms) {
        const entryFromV2Row = (rowObj) => {
          if (!rowObj || typeof rowObj !== 'object') return null;
          const matrix = Array.isArray(rowObj.matrix) ? rowObj.matrix : null;
          if (!matrix || matrix.length !== 6) return null;
          const tx = Number(rowObj.translatePercentX) || 0;
          const ty = Number(rowObj.translatePercentY) || 0;
          const cx = Number(rowObj.translatePercentCrossX) || 0;
          const cy = Number(rowObj.translatePercentCrossY) || 0;
          return {
            matrix,
            // v2 rows split the percent coefficients by axis; resolveTransformPercentMatrix
            // reads the v1 pair form pctW=[wx, wy], pctH=[hx, hy].
            pctW: [tx, cy],
            pctH: [cx, ty],
          };
        };
        const subtreeEnd = new Int32Array(n);
        for (let row = 0; row < n; row += 1) subtreeEnd[row] = row + 1;
        for (let row = n - 1; row >= 0; row -= 1) {
          const p = parentRows[row];
          if (p >= 0 && subtreeEnd[row] > subtreeEnd[p]) subtreeEnd[p] = subtreeEnd[row];
        }
        const shiftBox = (box, dx, dy) => {
          if (!box || (dx === 0 && dy === 0)) return;
          box.x += dx; box.y += dy;
          box.contentX += dx; box.contentY += dy;
          for (let i = 0; i < box.lines.length; i += 1) {
            box.lines[i].x += dx;
            box.lines[i].y += dy;
          }
        };
        for (let row = 0; row < n; row += 1) {
          const box = boxByRow[row];
          const info = meta[row];
          if (!box || !info) continue;
          let entry = null;
          const v2Ref = info.words[V2_TRANSFORM_REF_WORD] >>> 0;
          if (v2Ref > 0) entry = entryFromV2Row(v2Transforms[v2Ref - 1]);
          if (!entry || typeof entry !== 'object') continue;
          let hasPct = false;
          try {
            const pw = entry.pctW;
            const ph = entry.pctH;
            const live = (v) => Array.isArray(v) && (Number(v[0]) !== 0 || Number(v[1]) !== 0);
            hasPct = live(pw) || live(ph);
          } catch (_pctErr) { hasPct = false; }
          if (!hasPct) continue;
          const resolved = resolveTransformPercentMatrix(entry, box.w, box.h);
          if (!resolved) continue;
          box.resolvedTransform = resolved.slice();
          const pureTranslation = resolved[0] === 1 && resolved[1] === 0 && resolved[2] === 0 && resolved[3] === 1;
          if (pureTranslation && (resolved[4] !== 0 || resolved[5] !== 0)) {
            const dx = resolved[4];
            const dy = resolved[5];
            for (let d = row; d < subtreeEnd[row]; d += 1) {
              if (boxByRow[d]) shiftBox(boxByRow[d], dx, dy);
            }
            for (let i = 0; i < pseudoEntries.length; i += 1) {
              const pe = pseudoEntries[i];
              if (pe.originRow >= row && pe.originRow < subtreeEnd[row]) shiftBox(pe.box, dx, dy);
            }
          }
        }
      }
    }

    // 14. clipRect (previous engine semantics: nearest clipping ancestor padding box chain).
    const selfClipFlat = new Float64Array(n * 4);
    const hasSelfClip = new Uint8Array(n);
    const needPaddingBox = stickyCount > 0 && stickyPtr !== 0;
    const paddingBoxFlat = needPaddingBox ? new Float64Array(n * 4) : null;
    const maxRightByRow = new Float64Array(n).fill(-Infinity);
    for (let row = n - 1; row >= 0; row -= 1) {
      const box = boxByRow[row];
      if (!box) continue;
      let right = box.x + box.w;
      const childRight = maxRightByRow[row];
      if (childRight > right) right = childRight;
      const p = parentRows[row];
      if (p >= 0 && right > maxRightByRow[p]) maxRightByRow[p] = right;
    }
    for (let row = 0; row < n; row += 1) {
      const box = boxByRow[row];
      if (!box) continue;
      const info = meta[row];
      const p = parentRows[row];
      const hasInherited = !info.fixed && p >= 0 && hasSelfClip[p] === 1;
      const pi4 = p * 4;
      let clipRect = null;
      if (hasInherited) {
        clipRect = [
          selfClipFlat[pi4], selfClipFlat[pi4 + 1],
          selfClipFlat[pi4 + 2], selfClipFlat[pi4 + 3],
        ];
      }
      box.clipRect = clipRect;
      const pbX = box.x + info.borderLeft;
      const pbY = box.y + info.borderTop;
      const pbW = Math.max(0, box.w - info.borderLeft - info.borderRight);
      const pbH = Math.max(0, box.h - info.borderTop - info.borderBottom);
      if (needPaddingBox) {
        const ri4 = row * 4;
        paddingBoxFlat[ri4] = pbX;
        paddingBoxFlat[ri4 + 1] = pbY;
        paddingBoxFlat[ri4 + 2] = pbW;
        paddingBoxFlat[ri4 + 3] = pbH;
      }
      if (info.clipsOverflow) {
        hasSelfClip[row] = 1;
        const ri4 = row * 4;
        if (hasInherited) {
          const x0 = Math.max(selfClipFlat[pi4], pbX);
          const y0 = Math.max(selfClipFlat[pi4 + 1], pbY);
          const x1 = Math.min(selfClipFlat[pi4] + selfClipFlat[pi4 + 2], pbX + pbW);
          const y1 = Math.min(selfClipFlat[pi4 + 1] + selfClipFlat[pi4 + 3], pbY + pbH);
          selfClipFlat[ri4] = x0;
          selfClipFlat[ri4 + 1] = y0;
          selfClipFlat[ri4 + 2] = Math.max(0, x1 - x0);
          selfClipFlat[ri4 + 3] = Math.max(0, y1 - y0);
        } else {
          selfClipFlat[ri4] = pbX;
          selfClipFlat[ri4 + 1] = pbY;
          selfClipFlat[ri4 + 2] = pbW;
          selfClipFlat[ri4 + 3] = pbH;
        }
        const pbRight = pbX + pbW;
        const childRight = maxRightByRow[row];
        const overflowRight = Number.isFinite(childRight) ? childRight : pbRight;
        const scrollW = Math.max(pbW, overflowRight - pbX + info.borderRight);
        if (Number.isFinite(scrollW) && scrollW > 0) box.scrollWidth = scrollW;
      } else if (hasInherited) {
        hasSelfClip[row] = 1;
        const ri4 = row * 4;
        selfClipFlat[ri4] = selfClipFlat[pi4];
        selfClipFlat[ri4 + 1] = selfClipFlat[pi4 + 1];
        selfClipFlat[ri4 + 2] = selfClipFlat[pi4 + 2];
        selfClipFlat[ri4 + 3] = selfClipFlat[pi4 + 3];
      }
    }
    for (let i = 0; i < pseudoEntries.length; i += 1) {
      const entry = pseudoEntries[i];
      const info = meta[entry.originRow];
      const ci4 = entry.originRow * 4;
      entry.box.clipRect = (!info.fixed && hasSelfClip[entry.originRow] === 1)
        ? [
          selfClipFlat[ci4], selfClipFlat[ci4 + 1],
          selfClipFlat[ci4 + 2], selfClipFlat[ci4 + 3],
        ]
        : null;
      let byPseudo = pseudosMap.get(nodes[entry.originRow]);
      if (!byPseudo) {
        byPseudo = new Map();
        pseudosMap.set(nodes[entry.originRow], byPseudo);
      }
      byPseudo.set(entry.pseudoName, entry.box);
    }

    // 14b. text-overflow: ellipsis (single-line nowrap text in a clipping box).
    {
      const normalizeOverflowValue = normalizeTextOverflowValue;
      const co = callOptions && typeof callOptions === 'object' ? callOptions : DEFAULT_EMPTY_CALL_OPTIONS;
      const defaultRaw = co.textOverflow !== undefined ? co.textOverflow : opts.textOverflow;
      const defaultOverflow = normalizeOverflowValue(defaultRaw);
      for (let row = 0; row < n; row += 1) {
        if (!isTextRows[row] || hidden[row]) continue;
        const box = boxByRow[row];
        if (!box || box.ellipsis) continue;
        if (!Array.isArray(box.lines) || box.lines.length > 1) continue;
        const info = meta[row];
        const wsKw = info.snapshot && info.snapshot.whiteSpaceKeyword;
        if (wsKw !== 'nowrap' && wsKw !== 'pre') continue;
        let parentRow = parentRows[row];
        while (parentRow >= 0 && isTextRows[parentRow]) parentRow = parentRows[parentRow];
        if (parentRow < 0) continue;
        const pInfo = meta[parentRow];
        const pBox = boxByRow[parentRow];
        if (!pBox || !pInfo || !pInfo.clipsOverflow) continue;
        let budget = pBox.contentW;
        if (!(budget >= 0)) budget = Math.max(0, pBox.w - pInfo.borderLeft - pInfo.borderRight);
        if (!(box.w > budget + 1e-3)) continue;
        let overflowMode = null;
        {
          let cursor = row;
          let hops = 0;
          while (cursor >= 0 && hops < 10000) {
            // Rev1 word 121 is authoritative per row (M142 precedence):
            // rev1 clip terminates the walk as clip (no ellipsis) and rev1
            // ellipsis as ellipsis, before any legacy hook value.
            const rowInfo = meta[cursor];
            const rev1Mode = rowInfo ? rev1TextOverflowMode(rowInfo.words) : null;
            if (rev1Mode !== null) { overflowMode = rev1Mode; break; }
            if (typeof env.getTextOverflow === 'function') {
              let raw;
              try { raw = env.getTextOverflow(nodes[cursor], null); } catch (_tfErr) {
                if (isStyleKernelResolverError(_tfErr)) throw _tfErr;
                raw = undefined;
              }
              const norm = normalizeOverflowValue(raw);
              if (norm !== null) { overflowMode = norm; break; }
            }
            cursor = parentRows[cursor];
            hops += 1;
          }
        }
        if (overflowMode === null) overflowMode = defaultOverflow;
        if (overflowMode !== 'ellipsis') continue;
        const measureFn = env.measureTextRun;
        const style = info.snapshot;
        const record = info.record;
        const ellipsisWidth = measureWidthOf('\u2026', style, record, measureFn);
        if (!Number.isFinite(ellipsisWidth) || ellipsisWidth > budget + 1e-3) continue;
        const clusters = Array.from(textOfRows[row]);
        let lo = 0;
        let hi = clusters.length - 1;
        let best = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const cand = clusters.slice(0, mid).join('') + '\u2026';
          const w = measureWidthOf(cand, style, record, measureFn);
          if (Number.isFinite(w) && w <= budget + 1e-3) {
            best = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best < 0) continue;
        const candidate = clusters.slice(0, best).join('') + '\u2026';
        const lineH = box.lines.length > 0 && box.lines[0].h > 0 ? box.lines[0].h : (box.h > 0 ? box.h : 0);
        box.w = budget;
        box.contentW = budget;
        const clippedLine = { x: box.x, y: box.y, w: budget, h: lineH };
        try {
          Object.defineProperty(clippedLine, 'text', {
            value: candidate, enumerable: false, writable: true, configurable: true,
          });
        } catch (_lineTextErr) { /* ignore */ }
        box.lines = [clippedLine];
        box.ellipsis = true;
        box.ellipsisText = candidate;
      }
    }

    // 15. sticky side band (M845 meta shape consumed by layout.mjs / runtime.mjs).
    if (stickyCount > 0 && stickyPtr !== 0) {
      const pxMargin = (info, unitWord, valueWord) => {
        if ((info.words[unitWord] >>> 0) !== V2U.px) return 0;
        const v = bitsF32(info.words[valueWord] >>> 0);
        return Number.isFinite(v) ? v : 0;
      };
      const stickyInset = (rowBase, off) => {
        const v = outView.getFloat32(rowBase + off, true);
        if (!Number.isFinite(v) || v === STICKY_AUTO_INSET || v <= -3e38) return null;
        return v;
      };
      for (let i = 0; i < stickyCount; i += 1) {
        const sb = stickyPtr + i * STICKY_STRIDE;
        const row = outView.getUint32(sb + STICKY_OFF_NODE_INDEX, true);
        if (row >= n || !boxByRow[row]) continue;
        const node = nodes[row];
        const box = boxByRow[row];
        const info = meta[row];
        const mTop = pxMargin(info, V2W.MARGIN_TOP_UNIT, V2W.MARGIN_TOP_VALUE);
        const mRight = pxMargin(info, V2W.MARGIN_RIGHT_UNIT, V2W.MARGIN_RIGHT_VALUE);
        const mBottom = pxMargin(info, V2W.MARGIN_BOTTOM_UNIT, V2W.MARGIN_BOTTOM_VALUE);
        const mLeft = pxMargin(info, V2W.MARGIN_LEFT_UNIT, V2W.MARGIN_LEFT_VALUE);
        const cbX = outView.getFloat32(sb + STICKY_OFF_CONSTRAINT_CB, true);
        const cbY = outView.getFloat32(sb + STICKY_OFF_CONSTRAINT_CB + 4, true);
        const cbW = outView.getFloat32(sb + STICKY_OFF_CONSTRAINT_CB + 8, true);
        const cbH = outView.getFloat32(sb + STICKY_OFF_CONSTRAINT_CB + 12, true);
        const cbRect = { x: cbX, y: cbY, w: cbW, h: cbH };
        const subtreeEnd = outView.getUint32(sb + STICKY_OFF_SUBTREE_END, true);
        const parentRow = parentRows[row];
        const parentNode = parentRow >= 0 ? nodes[parentRow] : null;
        const ri4 = row * 4;
        const pb0 = paddingBoxFlat ? paddingBoxFlat[ri4] : box.x;
        const pb1 = paddingBoxFlat ? paddingBoxFlat[ri4 + 1] : box.y;
        const pb2 = paddingBoxFlat ? paddingBoxFlat[ri4 + 2] : box.w;
        const pb3 = paddingBoxFlat ? paddingBoxFlat[ri4 + 3] : box.h;
        stickyMap.set(node, {
          node,
          parentNode,
          box: { x: box.x, y: box.y, w: box.w, h: box.h },
          marginBox: {
            x: box.x - mLeft,
            y: box.y - mTop,
            w: box.w + mLeft + mRight,
            h: box.h + mTop + mBottom,
          },
          margins: { top: mTop, right: mRight, bottom: mBottom, left: mLeft },
          marginsDeclared: { top: mTop, right: mRight, bottom: mBottom, left: mLeft },
          insets: {
            top: stickyInset(sb, STICKY_OFF_INSET_TOP),
            right: stickyInset(sb, STICKY_OFF_INSET_RIGHT),
            bottom: stickyInset(sb, STICKY_OFF_INSET_BOTTOM),
            left: stickyInset(sb, STICKY_OFF_INSET_LEFT),
          },
          cbContentBox: cbRect,
          insetCbBox: cbRect,
          paddingBox: [pb0, pb1, pb2, pb3],
          recordRange: [row, Math.max(row + 1, subtreeEnd)],
          flags: outView.getUint32(sb + STICKY_OFF_FLAGS, true),
        });
      }
    }

    // 15b. Element scroll offsets: programmatic/wheel scrollTop/scrollLeft on
    // an overflow-clipping element shifts descendant content (not the element's
    // own border box) and re-solves sticky descendants against the scroller's
    // padding box (CSS Position 3 / kernel `resolve_sticky_axis_details` local
    // frame: static margin box vs [viewStart + scroll + inset, viewStart +
    // scroll + viewSize - inset]). clipRect stays at the ancestor padding boxes
    // (they do not move with the element's own scroll), so scrolled children
    // remain clipped to the scroller box.
    if (n > 1) {
      const readScroll = (node, prop, fallback) => {
        let v = safeGet(node, prop);
        if (v === undefined || v === null) v = safeGet(node, fallback);
        const num = Number(v);
        return Number.isFinite(num) ? num : 0;
      };
      const scrollXByRow = new Float64Array(n);
      const scrollYByRow = new Float64Array(n);
      let anyScrolled = false;
      for (let row = 0; row < n; row += 1) {
        const info = meta[row];
        if (!info || isTextRows[row] || hidden[row] || !info.clipsOverflow) continue;
        const sx = readScroll(nodes[row], 'scrollLeft', '_scrollLeft');
        const sy = readScroll(nodes[row], 'scrollTop', '_scrollTop');
        if (sx !== 0 || sy !== 0) {
          scrollXByRow[row] = sx;
          scrollYByRow[row] = sy;
          anyScrolled = true;
        }
      }
      if (anyScrolled) {
        const subEnd = new Int32Array(n);
        for (let row = 0; row < n; row += 1) subEnd[row] = row + 1;
        for (let row = n - 1; row >= 0; row -= 1) {
          const p = parentRows[row];
          if (p >= 0 && subEnd[row] > subEnd[p]) subEnd[p] = subEnd[row];
        }
        const stickyMetaByRow = new Array(n).fill(null);
        for (const [, stickyMeta] of stickyMap) {
          if (!stickyMeta || !Array.isArray(stickyMeta.recordRange)) continue;
          const row = stickyMeta.recordRange[0];
          if (row >= 0 && row < n) stickyMetaByRow[row] = stickyMeta;
        }
        const shiftX = new Float64Array(n);
        const shiftY = new Float64Array(n);
        const contentX = new Float64Array(n);
        const contentY = new Float64Array(n);
        const stickyX = new Float64Array(n);
        const stickyY = new Float64Array(n);
        const fixedFlags = new Uint8Array(n);
        const scrollerExtent = (scrollerRow) => {
          const sBox = boxByRow[scrollerRow];
          let bottom = sBox ? sBox.y + sBox.h : 0;
          let right = sBox ? sBox.x + sBox.w : 0;
          const end = subEnd[scrollerRow];
          for (let r = scrollerRow + 1; r < end; r += 1) {
            const b = boxByRow[r];
            if (!b || fixedFlags[r] || hidden[r]) continue;
            if (b.y + b.h > bottom) bottom = b.y + b.h;
            if (b.x + b.w > right) right = b.x + b.w;
          }
          return { bottom, right };
        };
        for (let row = 0; row < n; row += 1) {
          const info = meta[row];
          const p = parentRows[row];
          fixedFlags[row] = info && info.fixed ? 1 : (p >= 0 ? fixedFlags[p] : 0);
          if (!fixedFlags[row] && p >= 0) {
            const pInfo = meta[p];
            const pScrollX = pInfo && !isTextRows[p] && !pInfo.fixed && pInfo.clipsOverflow ? -scrollXByRow[p] : 0;
            const pScrollY = pInfo && !isTextRows[p] && !pInfo.fixed && pInfo.clipsOverflow ? -scrollYByRow[p] : 0;
            contentX[row] = contentX[p] + pScrollX;
            contentY[row] = contentY[p] + pScrollY;
            stickyX[row] = stickyX[p];
            stickyY[row] = stickyY[p];
          }
          const stickyMeta = stickyMetaByRow[row];
          if (!stickyMeta || fixedFlags[row]) {
            shiftX[row] = fixedFlags[row] ? 0 : contentX[row] + stickyX[row];
            shiftY[row] = fixedFlags[row] ? 0 : contentY[row] + stickyY[row];
            continue;
          }
          let anc = p;
          let scrollerRow = -1;
          while (anc >= 0) {
            const aInfo = meta[anc];
            if (aInfo && !isTextRows[anc] && aInfo.clipsOverflow && !hidden[anc]) { scrollerRow = anc; break; }
            anc = parentRows[anc];
          }
          const sInfo = scrollerRow >= 0 ? meta[scrollerRow] : null;
          const sBox = scrollerRow >= 0 ? boxByRow[scrollerRow] : null;
          if (scrollerRow >= 0 && sInfo && sBox && stickyMeta.box) {
            const box = stickyMeta.box;
            const margins = stickyMeta.margins || { top: 0, right: 0, bottom: 0, left: 0 };
            const insets = stickyMeta.insets || { top: null, right: null, bottom: null, left: null };
            const cbRaw = stickyMeta.cbContentBox;
            const cb = cbRaw
              ? { x: cbRaw.x, y: cbRaw.y, w: cbRaw.w, h: cbRaw.h }
              : { x: sBox.x, y: sBox.y, w: sBox.w, h: sBox.h };
            // A direct child of the scroller is constrained by the scroller's
            // scrollable content box, not its clipped 100%-height box.
            if (p === scrollerRow) {
              const ext = scrollerExtent(scrollerRow);
              if (ext.bottom - cb.y > cb.h) cb.h = ext.bottom - cb.y;
              if (ext.right - cb.x > cb.w) cb.w = ext.right - cb.x;
            }
            const viewX = sBox.x + sInfo.borderLeft;
            const viewY = sBox.y + sInfo.borderTop;
            const viewW = Math.max(0, sBox.w - sInfo.borderLeft - sInfo.borderRight);
            const viewH = Math.max(0, sBox.h - sInfo.borderTop - sInfo.borderBottom);
            const sx = scrollXByRow[scrollerRow];
            const sy = scrollYByRow[scrollerRow];
            stickyX[row] += elementStickyAxisShift(
              box.x - margins.left, box.w + margins.left + margins.right,
              viewX, viewW, sx, cb.x, cb.w, insets.left, insets.right,
            );
            stickyY[row] += elementStickyAxisShift(
              box.y - margins.top, box.h + margins.top + margins.bottom,
              viewY, viewH, sy, cb.y, cb.h, insets.top, insets.bottom,
            );
          }
          shiftX[row] = contentX[row] + stickyX[row];
          shiftY[row] = contentY[row] + stickyY[row];
        }
        for (let row = 0; row < n; row += 1) {
          const dx = shiftX[row];
          const dy = shiftY[row];
          if (dx === 0 && dy === 0) continue;
          const shiftBox = (box) => {
            if (!box) return;
            box.x += dx;
            box.y += dy;
            if (Number.isFinite(box.contentX)) box.contentX += dx;
            if (Number.isFinite(box.contentY)) box.contentY += dy;
            if (Array.isArray(box.lines)) {
              for (let li = 0; li < box.lines.length; li += 1) {
                const line = box.lines[li];
                if (!line || typeof line !== 'object') continue;
                line.x += dx;
                line.y += dy;
              }
            }
          };
          shiftBox(boxByRow[row]);
          for (let i = 0; i < pseudoEntries.length; i += 1) {
            if (pseudoEntries[i].originRow === row) shiftBox(pseudoEntries[i].box);
          }
        }
      }
    }

    if (n === 1 && isTextRows[0] && boxByRow[0]) {
      // A text node as the layout root has no block container to shrink against;
      // its box is the measured text run itself (x/y at the origin).
      const b = boxByRow[0];
      let maxLineW = 0;
      let maxLineH = 0;
      for (let i = 0; i < b.lines.length; i += 1) {
        if (b.lines[i].w > maxLineW) maxLineW = b.lines[i].w;
        if (b.lines[i].h > maxLineH) maxLineH = b.lines[i].h;
      }
      if (maxLineW > 0 && maxLineW < b.w) {
        b.w = maxLineW;
        b.contentW = maxLineW;
      }
      if (maxLineH > 0 && maxLineH < b.h) {
        b.h = maxLineH;
        b.contentH = maxLineH;
      }
      b.x = 0;
      b.y = 0;
      b.contentX = 0;
      b.contentY = 0;
      for (let i = 0; i < b.lines.length; i += 1) {
        b.lines[i].x -= b.x;
        b.lines[i].y -= 0;
      }
    }

    stats.nodeCount = nodesMap.size;
    stats.measuredTextNodes = measuredTextNodes;
    stats.layoutPasses += 1;
    // M448: retain the row map + staged header for the `sticky-v1` solver
    // (scroll-only re-solve over the last output rows without reflowing).
    lastLayoutRows = nodes;
    lastOutputOriginRows = outputOriginRows;
    lastLayoutHeader = { width: vp.width, height: vp.height, scrollX: vp.scrollX, scrollY: vp.scrollY };
    const stickySolver = stickySolverFacade(api);
    if (stickySolver) {
      try {
        Object.defineProperty(stickyMap, STICKY_SOLVER_SYMBOL, {
          value: stickySolver,
          enumerable: false,
          configurable: true,
          writable: false,
        });
      } catch (_stickySolverAttachError) { /* non-fatal: runtime keeps the JS oracle */ }
    }
    const result = {
      nodes: nodesMap,
      pseudos: pseudosMap,
      sticky: stickyMap,
      source: RUST_LAYOUT_SOURCE,
      stats: {
        nodeCount: stats.nodeCount,
        measuredTextNodes: stats.measuredTextNodes,
        layoutPasses: stats.layoutPasses,
      },
    };
    if (handoff && handoff.publishSegments) {
      result.segmentIds = publishSegments();
    }
    return result;
    } finally {
      if (reuseScratch) {
        isTextRows.length = 0;
        textOfRows.length = 0;
        seen.clear();
        stackNodes.length = 0;
        stackParents.length = 0;
        liScratchBusy = false;
      }
    }
  }

  // M192: FontAsset runs are the default when FAF1 bytes are supplied. If the
  // kernel rejects a FontAsset-driven pass (missing glyph / unsupported font
  // run spec / decode mismatch), rebuild once on the measureTextRun JS path so
  // text still lays out; the fallback is per error, never a silent 0.5em guess.
  function isFontAssetFallbackError(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.code === 'AIR_LAYOUT_FONT_ASSET_REGISTER') return true;
    const status = err.details && typeof err.details === 'object' ? err.details.status : undefined;
    if (typeof status !== 'number') return false;
    const code = status >>> 0;
    return code < FONT_ASSET_FALLBACK_STATUS_LUT.length && FONT_ASSET_FALLBACK_STATUS_LUT[code] === 1;
  }

  function layoutTree(rootNode, callOptions = DEFAULT_EMPTY_CALL_OPTIONS) {
    try {
      return layoutTreeInternal(rootNode, callOptions, null);
    } catch (err) {
      if (!activeFontAssetAttempt || !isFontAssetFallbackError(err)) throw err;
      activeFontAssetAttempt = false;
      releaseSession();
      return layoutTreeInternal(rootNode, callOptions, FONT_ASSET_FALLBACK_DISABLED_PASS);
    }
  }

  function getStats() {
    return {
      nodeCount: stats.nodeCount,
      measuredTextNodes: stats.measuredTextNodes,
      layoutPasses: stats.layoutPasses,
    };
  }

  function resetStats() {
    stats.nodeCount = 0;
    stats.measuredTextNodes = 0;
    stats.layoutPasses = 0;
  }

  return {
    name: RUST_LAYOUT_ENGINE_NAME,
    source: RUST_LAYOUT_SOURCE,
    layoutTree,
    getStats,
    resetStats,
    dispose,
    getHandoffCapabilities,
    getTextLayoutCapabilities,
    createTextLayoutKernel,
    getStickyCapabilities,
    solveStickyDisplacements,
    publishSegments,
    segmentId,
    getCapabilities() {
      let binding = wasmBinding;
      let error = wasmError;
      if (!binding && !error) {
        const refreshed = resolveWasmBinding(opts);
        binding = refreshed.binding;
        error = refreshed.error;
      }
      if (!error && binding && binding.api) {
        error = binding === wasmBinding ? ensureValidatedBinding() : validateWasmBinding(binding);
      }
      const api = binding ? binding.api : null;
      const detailMissing = error && error.details && Array.isArray(error.details.missing)
        ? error.details.missing.slice()
        : REQUIRED_EXPORTS.slice();
      const wasmInfo = {
        available: Boolean(api) && !error,
        injected: Boolean(binding && binding.injected),
        exports: api ? Object.keys(api) : [],
        missingExports: api ? missingExports(api) : detailMissing,
      };
      if (error) wasmInfo.error = { code: error.code || 'RUST_LAYOUT_ERROR', message: error.message };
      return {
        engine: RUST_LAYOUT_ENGINE_NAME,
        source: RUST_LAYOUT_SOURCE,
        wasm: wasmInfo,
      };
    },
  };
}

export default createRustLayout;
