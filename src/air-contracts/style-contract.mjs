/**
 * 样式契约的纯 CSS 枚举与旁路哨兵常量。
 *
 * v1 80-word 扁平 StyleRecord 布局（v1 槽位表与读写/工厂访问器）已退役删除；
 * 运行时样式记录唯一形态是 StyleRecord v2（128×u32，见 ./style-record-v2.mjs）。
 * 本模块只保留：
 *   - 纯 CSS 枚举对象（DISPLAY、POSITION、UNIT、OVERFLOW、FLEX_DIRECTION、FLEX_WRAP、
 *     ALIGN、JUSTIFY、TEXT_ALIGN、WHITE_SPACE、TEXT_TRANSFORM、VISIBILITY、
 *     POINTER_EVENTS、BOX_SIZING、BORDER_STYLE、TRANSFORM_ORIGIN、GRID_AUTO_FLOW、
 *     GRID_TRACK_KIND），供解析器、布局、渲染计划与契约校验共用；
 *   - 文本换行关键字数组（WHITE_SPACE_KEYWORDS、WORD_BREAK_KEYWORDS、
 *     OVERFLOW_WRAP_KEYWORDS），供解析器、渲染计划与契约校验共用；
 *   - AUX_NONE 哨兵：侧表/资源句柄为空时的无引用标记（0xFFFFFFFF）。
 */

export const AUX_NONE = 0xffffffff;

/**
 * DISPLAY 枚举：0..8 为既存值（M709 前），9..18 为 M709 追加的 CSS Table 显示类型，
 * 顺序沿用 CSS Display Module Level 3（table, inline-table, table-row-group,
 * table-header-group, table-footer-group, table-row, table-cell,
 * table-column-group, table-column, table-caption）。air-layout 当前把 table-*
 * 统一降级为块流，完整表格算法由后续 layoutTable 专项落地。
 */
export const DISPLAY = Object.freeze({
  NONE: 0, BLOCK: 1, INLINE: 2, INLINE_BLOCK: 3, FLEX: 4, INLINE_FLEX: 5,
  GRID: 6, INLINE_GRID: 7, CONTENTS: 8,
  TABLE: 9, INLINE_TABLE: 10, TABLE_ROW_GROUP: 11, TABLE_HEADER_GROUP: 12,
  TABLE_FOOTER_GROUP: 13, TABLE_ROW: 14, TABLE_CELL: 15,
  TABLE_COLUMN_GROUP: 16, TABLE_COLUMN: 17, TABLE_CAPTION: 18,
});
export const POSITION = Object.freeze({
  STATIC: 0, RELATIVE: 1, ABSOLUTE: 2, FIXED: 3, STICKY: 4,
});
export const UNIT = Object.freeze({
  PX: 0, PCT: 1, AUTO: 2, EM: 3, REM: 4, VW: 5, VH: 6, NONE: 7,
});
export const OVERFLOW = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, SCROLL: 2, AUTO: 3, CLIP: 4,
});
export const FLEX_DIRECTION = Object.freeze({
  ROW: 0, ROW_REVERSE: 1, COLUMN: 2, COLUMN_REVERSE: 3,
});
export const FLEX_WRAP = Object.freeze({
  NOWRAP: 0, WRAP: 1, WRAP_REVERSE: 2,
});
export const ALIGN = Object.freeze({
  STRETCH: 0, FLEX_START: 1, FLEX_END: 2, CENTER: 3, BASELINE: 4, START: 5, END: 6, NORMAL: 7,
});
export const JUSTIFY = Object.freeze({
  FLEX_START: 0, CENTER: 1, FLEX_END: 2, SPACE_BETWEEN: 3, SPACE_AROUND: 4, SPACE_EVENLY: 5, NORMAL: 6,
});
export const TEXT_ALIGN = Object.freeze({
  LEFT: 0, CENTER: 1, RIGHT: 2, JUSTIFY: 3, START: 4, END: 5,
});
export const WHITE_SPACE = Object.freeze({
  NORMAL: 0, NOWRAP: 1, PRE: 2, PRE_WRAP: 3, PRE_LINE: 4,
});
export const WHITE_SPACE_KEYWORDS = Object.freeze(['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']);
export const WORD_BREAK_KEYWORDS = Object.freeze(['normal', 'break-all', 'keep-all', 'break-word']);
export const OVERFLOW_WRAP_KEYWORDS = Object.freeze(['normal', 'break-word', 'anywhere']);
export const TEXT_TRANSFORM = Object.freeze({
  NONE: 0, UPPERCASE: 1, LOWERCASE: 2, CAPITALIZE: 3,
});
export const VISIBILITY = Object.freeze({
  VISIBLE: 0, HIDDEN: 1, COLLAPSE: 2,
});
export const POINTER_EVENTS = Object.freeze({
  AUTO: 0, NONE: 1,
});
export const BOX_SIZING = Object.freeze({
  CONTENT_BOX: 0, BORDER_BOX: 1,
});
export const BORDER_STYLE = Object.freeze({
  NONE: 0, SOLID: 1, DASHED: 2, DOTTED: 3,
});

/**
 * transform-origin 的旁路语义枚举（shape 契约见 ./side-records.mjs）。
 * 0 表示未声明，回退 CSS 默认 50% 50% 盒中心；它不是 top-left 的表达。
 * 单关键字条目（TOP_LEFT 等 1..9）对应 keywords 对的一种写法，LENGTH_PAIR
 * 对应 lengths 对；整数值只为二进制侧表预留编号。JS 侧契约与 air-input
 * resolveTransformOrigin 的实际输出形对齐，是已解析的盒内像素 `{ x, y }`
 * （有限数），而不是这些枚举整数。
 */
export const TRANSFORM_ORIGIN = Object.freeze({
  DEFAULT_CENTER: 0,
  TOP_LEFT: 1,
  TOP: 2,
  TOP_RIGHT: 3,
  LEFT: 4,
  CENTER: 5,
  RIGHT: 6,
  BOTTOM_LEFT: 7,
  BOTTOM: 8,
  BOTTOM_RIGHT: 9,
  LENGTH_PAIR: 10,
});

/**
 * grid-auto-flow 的旁路语义枚举（shape 契约见 ./side-records.mjs）。
 * 字符串值域与已退役 legacy JS 值解析器（retired legacy JS value parser）的
 * parseGridAutoFlow 输出逐字对齐。
 */
export const GRID_AUTO_FLOW = Object.freeze({
  ROW: 0,
  ROW_DENSE: 1,
  COLUMN: 2,
  COLUMN_DENSE: 3,
});

/**
 * Grid 轨道类型的旁路枚举：键 ↔ 已退役 legacy JS 值解析器的 parseSingleTrack /
 * parseGridTrackList 的 type 字符串逐一对应（length/fr/auto/min-content/
 * max-content/minmax/fit-content/repeat/line-names）。JS 侧表记录仍用 type
 * 字符串，本枚举只为二进制侧表预留整数编号；side-records 导出
 * GRID_TRACK_KIND_NAMES 并由 validateAllContracts 校验与本枚举 1:1 对应。
 */
export const GRID_TRACK_KIND = Object.freeze({
  LENGTH: 0,
  FR: 1,
  AUTO: 2,
  MIN_CONTENT: 3,
  MAX_CONTENT: 4,
  MINMAX: 5,
  FIT_CONTENT: 6,
  REPEAT: 7,
  LINE_NAMES: 8,
});
