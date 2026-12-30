/**
 * StyleRecord v2 typed side tables — historical entry point (facade).
 *
 * Blueprint: `docs/ARCHITECTURE-NO-COMPROMISE.md` section 3.2.1. The
 * implementation is split for the wx engine bundle budget (Phase B):
 *   - `style-side-tables-core.mjs`: constant tables, container creation,
 *     canonical cloning, runtime row interning, ref-word packing — the
 *     only part statically reachable from the runtime resolver/emitter;
 *   - `style-side-tables-validate.mjs`: hostile-input-safe collectors
 *     and the strict row validator;
 *   - `style-side-tables-schema.mjs`: the declarative SIDE_TABLES_V2_SCHEMA;
 *   - `style-side-tables-codec.mjs`: the ASV2 binary encoder/decoder and
 *     canonicalization.
 * This module re-exports the full historical surface so existing
 * importers (tests, tools) keep working unchanged. Its `addSideRow` is
 * the strictly validating variant (validate, then delegate to the
 * runtime interner); the runtime emitter uses `addSideRowRuntime` from
 * the core module directly, feeding it rows built from already-validated
 * resolver values. Binary format, limits, error classes and dedup
 * semantics are identical to the pre-split module.
 *
 * Pure JS leaf for browser and WeChat mini-game bundles: zero host
 * imports, zero DOM dependency, zero host encoding globals.
 */

import {
  SIDE_TABLE_INDEX,
} from './style-side-tables-core.mjs';
import {
  validateSideRow,
} from './style-side-tables-validate.mjs';
import {
  addSideRowRuntime,
} from './style-side-tables-core.mjs';

export {
  FLEX_EXTRAS_RECORD_FIELDS,
  SIDE_TABLES_V2_MAGIC_WORD,
  SIDE_TABLES_V2_MAX_CHILDREN,
  SIDE_TABLES_V2_MAX_ROWS_PER_TABLE,
  SIDE_TABLES_V2_MAX_TRACK_DEPTH,
  SIDE_TABLES_V2_VERSION,
  SIDE_TABLE_HOST_OWNED_WORDS,
  SIDE_TABLE_INDEX,
  SIDE_TABLE_KIND,
  SIDE_TABLE_NONE_ID,
  SIDE_TABLE_RENDER_PAINT_WORDS,
  SIDE_TABLE_REF_FIELD,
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
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_FLAG,
  SIDE_V2_GRID_LINE_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_FLEX_BASIS_KIND,
  SIDE_V2_GRID_TRACK_UNIT,
  buildStyleRecordV2WithSideRefs,
  cloneSideRow,
  createSideTables,
} from './style-side-tables-core.mjs';
export {
  collectSideRowErrors,
  collectSideTablesErrors,
  validateSideRow,
} from './style-side-tables-validate.mjs';
export {
  SIDE_TABLES_V2_SCHEMA,
} from './style-side-tables-schema.mjs';
export {
  canonicalizeSideTables,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from './style-side-tables-codec.mjs';

const OWN = Object.prototype.hasOwnProperty;

/**
 * Validate `row`, deduplicate it against the existing rows of `tables`
 * (by canonical content), append a canonical deep copy when new, and
 * return the stable 1-based u32 id (id 0 is reserved for none, matching
 * the StyleRecord v2 ref-word convention). Equal rows always return the
 * same id within one tables container. This is the strictly validating
 * entry point; the runtime emitter uses `addSideRowRuntime` from
 * `style-side-tables-core.mjs` (same dedup/id semantics, no schema
 * validation pass).
 *
 * @param {object} tables container from createSideTables()
 * @param {*} tableKind one of SIDE_TABLE_KIND
 * @param {*} row typed row object (validated strictly)
 * @returns {number} 1-based u32 id
 */
export function addSideRow(tables, tableKind, row) {
  if (typeof tableKind !== 'string' || !OWN.call(SIDE_TABLE_INDEX, tableKind)) {
    throw new TypeError(`addSideRow: unknown side table kind ${String(tableKind)}`);
  }
  validateSideRow(tableKind, row);
  return addSideRowRuntime(tables, tableKind, row);
}
