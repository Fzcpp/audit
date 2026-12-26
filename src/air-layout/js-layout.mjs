/**
 * air-layout 确定性纯 JS CSS 布局引擎（第一版）。
 *
 * 输入：任意节点树 + `getStyleRecord(node)`（返回 air-contracts 的 80-word StyleRecord，
 * 返回 null/undefined 时按 `createStyleRecord()` 默认值处理）。
 * 输出：`{ nodes: Map<node, LayoutBox>, source: 'js', stats }`。
 *
 * ## 盒模型口径（显式声明）
 * - 所有坐标 / 尺寸均为逻辑 CSS 像素（double 精度，无 DPR 缩放），绝对坐标以视口左上为原点。
 * - `LayoutBox.x/y/w/h` 永远是 **border-box** 矩形（含 padding 与 border）；
 *   `contentX/contentY/contentW/contentH` 是 **content-box** 矩形（border 与 padding 之内）。
 * - `style.boxSizing` 决定 `width` / `height` / `min-*` / `max-*` / `flex-basis` 的解释：
 *   `CONTENT_BOX`（契约默认）时给出的是内容盒尺寸，`BORDER_BOX` 时给出的是 border-box 尺寸；
 *   最终统一换算到 border-box 再参与布局与 min/max 夹紧（min 与 max 冲突时 min 胜出）。
 * - `margin` / `padding` / `borderWidth` 槽位均为 px float（margin 可为负；padding/border 负值按 0）。
 *   契约没有 auto margin 表达，margin 一律按给定 px。
 * - 长度单位：PX、PCT（百分比相对包含块内容宽/高；高度百分比在包含块高度不确定时为 auto）、
 *   EM（相对自身 fontSize）/ REM（相对根元素计算 font-size，经 `options.getRootFontSize(node)`
 *   或 `options.rootFontSize` 注入，缺省取布局根节点样式记录的 FONT_SIZE，再缺省 16px）/
 *   VW / VH；AUTO / NONE（max-* 默认 UNIT.NONE）视为无约束。
 * - 根字号：`layoutTree(root, { ..., getRootFontSize?, rootFontSize? })`；与 air-style
 *   StyleResolver 集成时可传 `getRootFontSize: (n) => resolver.getRootFontSize(n, { viewport })`，
 *   或在布局根节点即根元素时由根节点计算后的 FONT_SIZE 自动取得（覆盖根 font-size 的 calc/rem 链）。
 * - **第一版不做 margin collapse**：块流中相邻兄弟的 margin-bottom + margin-top 直接相加，
 *   父子 margin 也不合并。
 * - 块流 width:auto 填满包含块内容宽；shrink-to-fit 只用 max-content 首选宽（不计算 min-content）。
 * - 行内文本节点的换行由注入的 `measureTextRun({ text, style, record })` 决定：
 *   回调返回 `{ width, height, lines?: [{x,y,w,h}] }`，`lines` 为相对文本节点盒子左上角的行框，
 *   引擎按节点位置平移后写入该文本节点 `LayoutBox.lines`（绝对坐标）。JS 引擎只在行内项之间断行，
 *   不拆分单个文本 run。未注入回调时使用确定性回退估算（width = text.length * fontSize * 0.5，
 *   height = lineHeight 或 fontSize * 1.2，单行）。
 * - display：支持 block / inline / inline-block / none / flex / inline-flex；GRID / INLINE_GRID
 *   按块流 / 行内块降级处理；display:none 整棵子树不产生 LayoutBox（不在 nodes Map 中）。
 * - position：static / relative（left/top/right/bottom 偏移，不影响兄弟流）/ absolute（相对最近非 static
 *   祖先的 padding box，无则相对视口）/ fixed（相对视口）。absolute/fixed 的 width/height 支持
 *   left+right / top+bottom 拉伸。
 * - overflow：overflowX 或 overflowY 任一为 HIDDEN / SCROLL / AUTO / CLIP 时，该盒的 padding box
 *   成为其后代的裁剪框；后代的 `clipRect` 是祖先裁剪框逐层交集（null 表示无裁剪）。
 *   盒自身的 `clipRect` 只含祖先裁剪（自身 overflow 不裁自己）。fixed 元素逃逸祖先 overflow 裁剪（clipRect=null）。
 *   非 visible 溢出容器的 `LayoutBox.scrollWidth` 为 `max(padding-box 宽, 后代最右边界 - padding-box 左 + paddingRight)`。
 * - flex：row / row-reverse / column / column-reverse；nowrap / wrap / wrap-reverse；
 *   gapX（水平 gap / column-gap）与 gapY（垂直 gap / row-gap）；flex-grow / flex-shrink；
 *   flex-basis 通过 `layoutTree` 选项 `getFlexBasis(node)` 注入（StyleRecord 没有 flex-basis 槽位），
 *   支持 number(px)、'120px'、'50%'、'auto'、{ unit|u, value|v }；缺省为 auto（回退到主轴 width/height
 *   或内容尺寸）。align-items 支持 stretch / flex-start / flex-end / center（START/END/NORMAL 归一，
 *   baseline 按 flex-start 处理）；justify-content 支持 flex-start / center / flex-end /
 *   space-between / space-around / space-evenly（NORMAL 按 flex-start）。不实现 align-self / align-content。
 * - 文本节点识别：带数值 `nodeType` 时仅 `nodeType === 3` 是文本节点（元素/文档/片段永不是，即便其 `text` getter 返回字符串）；无数值 `nodeType` 时回退到 `type === 'text' | '#text'` 或「带字符串 `text` 且没有子节点」。
 * - 子节点读取：优先 `childNodes`，其次 `children`。
 */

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
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';

export const LAYOUT_ENGINE_SOURCE = 'js';
export const LAYOUT_EPS = 1e-6;
export const LAYOUT_SPEC = Object.freeze({
  version: 1,
  source: LAYOUT_ENGINE_SOURCE,
  layoutBox: 'border-box',
  contentBox: 'content-box',
  boxSizingHonored: true,
  marginCollapse: false,
  units: Object.freeze(['PX', 'PCT', 'EM', 'REM', 'VW', 'VH', 'AUTO', 'NONE']),
  displays: Object.freeze(['NONE', 'BLOCK', 'INLINE', 'INLINE_BLOCK', 'FLEX', 'INLINE_FLEX', 'GRID-as-block', 'INLINE_GRID-as-inline-block']),
  positions: Object.freeze(['STATIC', 'RELATIVE', 'ABSOLUTE', 'FIXED', 'STICKY-as-static']),
  flexBasisVia: 'options.getFlexBasis',
  remBaseVia: 'options.getRootFontSize|options.rootFontSize|root FONT_SIZE',
});

const EMPTY_ARRAY = Object.freeze([]);
const ZERO_EDGES = Object.freeze({
  padL: 0, padR: 0, padT: 0, padB: 0, padH: 0, padV: 0,
  borL: 0, borR: 0, borT: 0, borB: 0, borH: 0, borV: 0,
  marL: 0, marR: 0, marT: 0, marB: 0,
});
const DEFAULT_RECORD = createStyleRecord();

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function nonNegFinite(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function isClippingOverflow(v) {
  return v === OVERFLOW.HIDDEN || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO || v === OVERFLOW.CLIP;
}

function isBlockLevelDisplay(d) {
  return d === DISPLAY.BLOCK || d === DISPLAY.FLEX || d === DISPLAY.GRID;
}

function isFlexDisplay(d) {
  return d === DISPLAY.FLEX || d === DISPLAY.INLINE_FLEX;
}

function intersectRect(a, b) {
  if (!b) return a ? [a[0], a[1], a[2], a[3]] : null;
  if (!a) return [b[0], b[1], b[2], b[3]];
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  return [x1, y1, Math.max(0, x2 - x1), Math.max(0, y2 - y1)];
}

function defaultGetStyleRecord(node) {
  if (node && typeof node === 'object' && node.styleRecord != null) return node.styleRecord;
  return null;
}

function childListOf(node) {
  if (!node || typeof node !== 'object') return EMPTY_ARRAY;
  const list = node.childNodes !== undefined ? node.childNodes : node.children;
  if (!list || typeof list.length !== 'number') return EMPTY_ARRAY;
  return list;
}

function hasChildNodes(node) {
  const list = node.childNodes !== undefined ? node.childNodes : node.children;
  return !!list && typeof list.length === 'number' && list.length > 0;
}

function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  // 数值 nodeType 是权威信号：仅 3（文本）为文本节点；元素（1）/文档（9）/片段（11）/
  // 注释（8）等永不是——即便其 text getter 返回字符串（如 air-vnode VElement 的
  // get text() { return this.textContent; }），也必须走元素布局产生盒子。
  if (typeof node.nodeType === 'number') return node.nodeType === 3;
  if (node.type === 'text' || node.type === '#text') return true;
  if (typeof node.text === 'string' && !hasChildNodes(node)) return true;
  return false;
}

function getNodeText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.data === 'string') return node.data;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return '';
}

function getChildren(node) {
  if (isTextNode(node)) return EMPTY_ARRAY;
  return childListOf(node);
}

// ---------------------------------------------------------------------------
// StyleRecord 读取（严格经 air-contracts 的 STYLE_U32 索引与 readStyle* helper）
// ---------------------------------------------------------------------------

function readLen(rec, unitKey) {
  const base = STYLE_U32[unitKey];
  return { u: readStyleU32(rec, base), v: readStyleF32(rec, base + 1) };
}

function readStyleSnapshot(rec) {
  const f = (key) => readStyleF32(rec, STYLE_U32[key]);
  const u = (key) => readStyleU32(rec, STYLE_U32[key]);
  return {
    display: u('DISPLAY'),
    position: u('POSITION'),
    boxSizing: u('BOX_SIZING'),
    left: readLen(rec, 'LEFT_U'),
    top: readLen(rec, 'TOP_U'),
    right: readLen(rec, 'RIGHT_U'),
    bottom: readLen(rec, 'BOTTOM_U'),
    width: readLen(rec, 'WIDTH_U'),
    height: readLen(rec, 'HEIGHT_U'),
    minW: readLen(rec, 'MIN_W_U'),
    maxW: readLen(rec, 'MAX_W_U'),
    minH: readLen(rec, 'MIN_H_U'),
    maxH: readLen(rec, 'MAX_H_U'),
    mt: f('MT'), ml: f('ML'), mr: f('MR'), mb: f('MB'),
    pt: f('PT'), pl: f('PL'), pr: f('PR'), pb: f('PB'),
    bt: f('BT'), bl: f('BL'), br: f('BR'), bb: f('BB'),
    overflowX: u('OVERFLOW_X'),
    overflowY: u('OVERFLOW_Y'),
    flexDir: u('FLEX_DIR'),
    flexWrap: u('FLEX_WRAP'),
    alignItems: u('ALIGN_ITEMS'),
    justifyContent: u('JUSTIFY'),
    flexGrow: f('FLEX_GROW'),
    flexShrink: f('FLEX_SHRINK'),
    gapX: f('GAP_X'),
    gapY: f('GAP_Y'),
    fontSize: f('FONT_SIZE'),
    lineHeight: f('LINE_HEIGHT'),
    letterSpacing: f('LETTER_SPACING'),
    fontWeight: f('FONT_WEIGHT'),
    textAlign: u('TEXT_ALIGN'),
    whiteSpace: u('WHITE_SPACE'),
    textTransform: u('TEXT_TRANSFORM'),
    visibility: u('VISIBILITY'),
    opacity: f('OPACITY'),
    zIndex: readStyleI32(rec, STYLE_U32.Z_INDEX),
    fontFamilyStrId: u('FONT_FAMILY_STR_ID'),
  };
}

function getSnapshot(env, record) {
  if (record == null) {
    if (!env.defaultSnapshot) env.defaultSnapshot = readStyleSnapshot(DEFAULT_RECORD);
    return env.defaultSnapshot;
  }
  let snap = env.snapshots.get(record);
  if (!snap) {
    snap = readStyleSnapshot(record);
    env.snapshots.set(record, snap);
  }
  return snap;
}

function edgesOf(S) {
  const padL = nonNegFinite(S.pl);
  const padR = nonNegFinite(S.pr);
  const padT = nonNegFinite(S.pt);
  const padB = nonNegFinite(S.pb);
  const borL = nonNegFinite(S.bl);
  const borR = nonNegFinite(S.br);
  const borT = nonNegFinite(S.bt);
  const borB = nonNegFinite(S.bb);
  return {
    padL, padR, padT, padB,
    padH: padL + padR,
    padV: padT + padB,
    borL, borR, borT, borB,
    borH: borL + borR,
    borV: borT + borB,
    marL: finiteOr(S.ml, 0),
    marR: finiteOr(S.mr, 0),
    marT: finiteOr(S.mt, 0),
    marB: finiteOr(S.mb, 0),
  };
}

function resolveLength(len, base, S, vp, rootFontSize) {
  if (!len) return null;
  const v = len.v;
  if (!Number.isFinite(v)) return null;
  const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
  switch (len.u) {
    case UNIT.PX: return v;
    case UNIT.PCT: return base == null ? null : (base * v) / 100;
    case UNIT.EM: {
      const fs = Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16;
      return v * fs;
    }
    case UNIT.REM: return v * remBase;
    case UNIT.VW: return vp ? (vp.width * v) / 100 : null;
    case UNIT.VH: return vp ? (vp.height * v) / 100 : null;
    default: return null;
  }
}

function clampWidthConstraint(S, E, borderW, isBorderBox, cbW, vp, rootFontSize) {
  const pad = E.padH + E.borH;
  const minV = resolveLength(S.minW, cbW, S, vp, rootFontSize);
  const maxV = resolveLength(S.maxW, cbW, S, vp, rootFontSize);
  let out = borderW;
  if (maxV != null) {
    const hi = isBorderBox ? maxV : maxV + pad;
    if (out > hi) out = hi;
  }
  if (minV != null) {
    const lo = isBorderBox ? minV : minV + pad;
    if (out < lo) out = lo;
  }
  return out < 0 ? 0 : out;
}

function clampHeightConstraint(S, E, borderH, isBorderBox, cbH, vp, rootFontSize) {
  const pad = E.padV + E.borV;
  const minV = resolveLength(S.minH, cbH, S, vp, rootFontSize);
  const maxV = resolveLength(S.maxH, cbH, S, vp, rootFontSize);
  let out = borderH;
  if (maxV != null) {
    const hi = isBorderBox ? maxV : maxV + pad;
    if (out > hi) out = hi;
  }
  if (minV != null) {
    const lo = isBorderBox ? minV : minV + pad;
    if (out < lo) out = lo;
  }
  return out < 0 ? 0 : out;
}

function normalizeBasisSpec(spec) {
  if (spec == null) return null;
  if (typeof spec === 'number') {
    return Number.isFinite(spec) ? { u: UNIT.PX, v: spec } : null;
  }
  if (typeof spec === 'string') {
    const text = spec.trim().toLowerCase();
    if (!text || text === 'auto' || text === 'content') return null;
    if (text.endsWith('%')) {
      const n = Number(text.slice(0, -1));
      return Number.isFinite(n) ? { u: UNIT.PCT, v: n } : null;
    }
    if (text.endsWith('px')) {
      const n = Number(text.slice(0, -2));
      return Number.isFinite(n) ? { u: UNIT.PX, v: n } : null;
    }
    const n = Number(text);
    return Number.isFinite(n) ? { u: UNIT.PX, v: n } : null;
  }
  if (typeof spec === 'object') {
    const rawValue = spec.value !== undefined ? spec.value : spec.v;
    const v = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    let u = spec.unit !== undefined ? spec.unit : spec.u;
    if (typeof u === 'string') {
      const key = u.trim().toUpperCase();
      if (key === '%' || key === 'PCT' || key === 'PERCENT') u = UNIT.PCT;
      else if (UNIT[key] !== undefined) u = UNIT[key];
      else u = UNIT.AUTO;
    }
    if (u === undefined || u === null) u = UNIT.PX;
    if (u === UNIT.AUTO || u === UNIT.NONE || !Number.isFinite(v)) return null;
    return { u, v };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 文本测量
// ---------------------------------------------------------------------------

function measureText(env, node) {
  const cached = env.measureCache.get(node);
  if (cached) return cached;
  const text = getNodeText(node);
  const record = env.getStyle(node);
  const style = getSnapshot(env, record == null ? null : record);
  let width = 0;
  let height = 0;
  let rawLines = null;
  if (typeof env.measureTextRun === 'function') {
    env.measuredTextNodes.add(node);
    const out = env.measureTextRun({ text, style, record: record == null ? null : record });
    if (out && typeof out === 'object') {
      width = Number.isFinite(out.width) ? Math.max(0, out.width) : 0;
      height = Number.isFinite(out.height) ? Math.max(0, out.height) : 0;
      if (Array.isArray(out.lines)) rawLines = out.lines;
    }
  } else {
    const fs = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    width = Math.max(0, text.length * fs * 0.5);
    height = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fs * 1.2;
  }
  const lines = [];
  if (rawLines) {
    for (const l of rawLines) {
      if (!l || typeof l !== 'object') continue;
      lines.push({
        x: finiteOr(l.x, 0),
        y: finiteOr(l.y, 0),
        w: Math.max(0, finiteOr(l.w, 0)),
        h: Math.max(0, finiteOr(l.h, 0)),
      });
    }
  }
  if (!lines.length) lines.push({ x: 0, y: 0, w: width, h: height });
  const measured = { width, height, lines };
  env.measureCache.set(node, measured);
  return measured;
}

function createTextBox(env, node, x, y, measured, clipOwner) {
  const box = {
    node,
    x, y,
    w: measured.width,
    h: measured.height,
    contentX: x,
    contentY: y,
    contentW: measured.width,
    contentH: measured.height,
    lines: measured.lines.map((l) => ({ x: x + l.x, y: y + l.y, w: l.w, h: l.h })),
    clipOwner: clipOwner || null,
    clipsSelf: false,
    paddingBox: [x, y, measured.width, measured.height],
    scrollRight: x + measured.width,
    innerScrollRight: x + measured.width,
    scrollWidth: undefined,
    selfClip: null,
  };
  env.records.push(box);
  if (env.stack.length > 0) env.stack[env.stack.length - 1].children.push(box);
  return box;
}

// ---------------------------------------------------------------------------
// 首选（max-content）宽度
// ---------------------------------------------------------------------------

function collectInFlowChildren(env, node) {
  const out = [];
  const kids = getChildren(node);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      if (getNodeText(kid) !== '') out.push({ kind: 'text', node: kid });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) continue;
    out.push({ kind: 'element', node: kid, S: kS });
  }
  return out;
}

function preferredBorderW(env, node, cbW, ignoreWidth = false) {
  if (isTextNode(node)) return measureText(env, node).width;
  const record = env.getStyle(node);
  const S = getSnapshot(env, record == null ? null : record);
  if (S.display === DISPLAY.NONE) return 0;
  const E = edgesOf(S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const specW = ignoreWidth ? null : resolveLength(S.width, cbW, S, vp, remBase);
  if (specW != null) {
    const raw = isBorderBox ? specW : specW + padH;
    return Math.max(0, clampWidthConstraint(S, E, raw, isBorderBox, cbW, vp, remBase));
  }
  let inner = 0;
  if (isFlexDisplay(S.display)) {
    const isRow = S.flexDir === FLEX_DIRECTION.ROW || S.flexDir === FLEX_DIRECTION.ROW_REVERSE;
    const gap = Math.max(0, finiteOr(isRow ? S.gapX : S.gapY, 0));
    const items = collectInFlowChildren(env, node);
    if (isRow) {
      let sum = 0;
      let count = 0;
      for (const it of items) {
        if (it.kind === 'text') {
          sum += measureText(env, it.node).width;
        } else {
          const iE = edgesOf(it.S);
          sum += preferredBorderW(env, it.node, cbW) + iE.marL + iE.marR;
        }
        count += 1;
      }
      inner = count > 0 ? sum + gap * (count - 1) : 0;
    } else {
      for (const it of items) {
        let w;
        if (it.kind === 'text') {
          w = measureText(env, it.node).width;
        } else {
          const iE = edgesOf(it.S);
          w = preferredBorderW(env, it.node, cbW) + iE.marL + iE.marR;
        }
        if (w > inner) inner = w;
      }
    }
  } else {
    let inlineSum = 0;
    let maxBlock = 0;
    const kids = getChildren(node);
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i];
      if (isTextNode(kid)) {
        if (getNodeText(kid) === '') continue;
        inlineSum += measureText(env, kid).width;
        continue;
      }
      const kS = getSnapshot(env, env.getStyle(kid));
      if (kS.display === DISPLAY.NONE) continue;
      if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) continue;
      const kE = edgesOf(kS);
      const w = preferredBorderW(env, kid, cbW) + kE.marL + kE.marR;
      if (isBlockLevelDisplay(kS.display)) {
        if (w > maxBlock) maxBlock = w;
      } else {
        inlineSum += w;
      }
    }
    inner = Math.max(maxBlock, inlineSum);
  }
  return Math.max(0, clampWidthConstraint(S, E, inner + padH, isBorderBox, cbW, vp, remBase));
}

// ---------------------------------------------------------------------------
// 记录平移 & 推测布局
// ---------------------------------------------------------------------------

function shiftRecords(env, startIdx, dx, dy) {
  for (let i = startIdx; i < env.records.length; i++) {
    const r = env.records[i];
    r.x += dx;
    r.y += dy;
    r.contentX += dx;
    r.contentY += dy;
    if (r.paddingBox) {
      r.paddingBox[0] += dx;
      r.paddingBox[1] += dy;
    }
    if (r.lines && r.lines.length) {
      for (const l of r.lines) {
        l.x += dx;
        l.y += dy;
      }
    }
    if (typeof r.scrollRight === 'number') r.scrollRight += dx;
    if (typeof r.innerScrollRight === 'number') r.innerScrollRight += dx;
  }
}

function speculativeLayout(env, fn) {
  const savedRecords = env.records;
  const savedFixed = env.fixedPending;
  const savedViewportAbs = env.viewportAbs;
  env.records = [];
  env.fixedPending = [];
  env.viewportAbs = [];
  env.speculativeDepth += 1;
  try {
    return fn();
  } finally {
    env.speculativeDepth -= 1;
    env.records = savedRecords;
    env.fixedPending = savedFixed;
    env.viewportAbs = savedViewportAbs;
  }
}

function registerOutOfFlow(env, frame, node, S) {
  if (env.speculativeDepth > 0) return;
  if (S.position === POSITION.FIXED) {
    env.fixedPending.push({ node, S });
    return;
  }
  let target = null;
  for (let i = env.stack.length - 1; i >= 0; i--) {
    const f = env.stack[i];
    if (f.positioned) {
      target = f;
      break;
    }
  }
  if (target) target.pendingAbs.push({ node, S });
  else env.viewportAbs.push({ node, S });
}

// ---------------------------------------------------------------------------
// 块流 / 行内流
// ---------------------------------------------------------------------------

function computeInlineItemBorderW(env, item, cbW) {
  const S = item.S;
  const E = edgesOf(S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  let borderW = null;
  if (S.display !== DISPLAY.INLINE) {
    const specW = resolveLength(S.width, cbW, S, env.viewport, env.rootFontSize);
    if (specW != null) borderW = isBorderBox ? specW : specW + padH;
  }
  if (borderW == null) {
    const pref = preferredBorderW(env, item.node, cbW, S.display === DISPLAY.INLINE);
    const avail = Math.max(0, cbW - E.marL - E.marR);
    borderW = Math.min(pref, avail);
  }
  return Math.max(0, clampWidthConstraint(S, E, borderW, isBorderBox, cbW, env.viewport, env.rootFontSize));
}

function layoutInlineRun(env, items, ctx) {
  let cursorX = 0;
  let top = ctx.top;
  let lineH = 0;
  let inLine = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let ml = 0;
    let mr = 0;
    let mt = 0;
    let mb = 0;
    let outerW = 0;
    let borderW = null;
    let measured = null;
    if (item.kind === 'text') {
      measured = measureText(env, item.node);
      outerW = measured.width;
    } else {
      const E = edgesOf(item.S);
      ml = E.marL;
      mr = E.marR;
      mt = E.marT;
      mb = E.marB;
      borderW = computeInlineItemBorderW(env, item, ctx.width);
      outerW = borderW + ml + mr;
    }
    if (inLine && outerW > 0 && cursorX + outerW > ctx.width + LAYOUT_EPS) {
      top += lineH;
      cursorX = 0;
      lineH = 0;
      inLine = false;
    }
    const x = ctx.left + cursorX + ml;
    const y = top + mt;
    let box;
    if (item.kind === 'text') {
      box = createTextBox(env, item.node, x, y, measured, ctx.clipOwner);
    } else {
      box = layoutElement(env, item.node, item.S, {
        mode: 'inline',
        cbX: x,
        cbY: y,
        cbW: ctx.width,
        cbH: ctx.cbH,
        forcedBorderW: borderW,
        clipOwner: ctx.clipOwner,
      });
    }
    const outerH = box.h + mt + mb;
    if (outerH > lineH) lineH = outerH;
    cursorX += outerW;
    inLine = true;
  }
  return top + (inLine ? lineH : 0);
}

function layoutBlock(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH) {
  const kids = getChildren(node);
  let cursorY = contentY;
  let inlineItems = [];
  const flushInline = () => {
    if (!inlineItems.length) return;
    cursorY = layoutInlineRun(env, inlineItems, {
      left: contentX,
      top: cursorY,
      width: contentW,
      cbH: definiteContentH,
      clipOwner: frame.clipOwner,
    });
    inlineItems = [];
  };
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      if (getNodeText(kid) === '') continue;
      inlineItems.push({ kind: 'text', node: kid });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) {
      registerOutOfFlow(env, frame, kid, kS);
      continue;
    }
    if (isBlockLevelDisplay(kS.display)) {
      flushInline();
      const kE = edgesOf(kS);
      const flowTop = cursorY + kE.marT;
      const child = layoutElement(env, kid, kS, {
        mode: 'flow-block',
        cbX: contentX,
        cbY: flowTop,
        cbW: contentW,
        cbH: definiteContentH,
        clipOwner: frame.clipOwner,
      });
      cursorY = flowTop + child.h + kE.marB;
    } else {
      inlineItems.push({ kind: 'element', node: kid, S: kS });
    }
  }
  flushInline();
  const h = cursorY - contentY;
  return h > 0 ? h : 0;
}

// ---------------------------------------------------------------------------
// Flex 布局
// ---------------------------------------------------------------------------

function resolveFlexMain(items, usedFixed, containerMain, growing) {
  const n = items.length;
  const mainSizes = new Array(n);
  for (let i = 0; i < n; i++) mainSizes[i] = items[i].base;
  const frozen = new Array(n).fill(false);
  for (let iter = 0; iter <= n; iter++) {
    let usedFrozen = 0;
    let baseUnfrozen = 0;
    let flexSum = 0;
    for (let i = 0; i < n; i++) {
      if (frozen[i]) {
        usedFrozen += mainSizes[i];
      } else {
        baseUnfrozen += items[i].base;
        flexSum += growing ? items[i].grow : items[i].shrink * items[i].base;
      }
    }
    const remFree = containerMain - usedFixed - usedFrozen - baseUnfrozen;
    if (flexSum <= 0) {
      for (let i = 0; i < n; i++) if (!frozen[i]) mainSizes[i] = items[i].base;
      break;
    }
    let clampedAny = false;
    for (let i = 0; i < n; i++) {
      if (frozen[i]) continue;
      const factor = growing ? items[i].grow : items[i].shrink * items[i].base;
      const target = factor > 0 ? items[i].base + (remFree * factor) / flexSum : items[i].base;
      const clamped = Math.max(items[i].minMain, Math.min(items[i].maxMain, target));
      mainSizes[i] = clamped;
      if (clamped !== target) {
        frozen[i] = true;
        clampedAny = true;
      }
    }
    if (!clampedAny) break;
  }
  for (let i = 0; i < n; i++) {
    const it = items[i];
    if (it.kind === 'element' && (it.grow > 0 || it.shrink > 0)) it.finalMain = mainSizes[i];
  }
}

function justifyOffsets(justify, free, n) {
  if (!(free > 0)) return { lead: 0, spacing: 0 };
  switch (justify) {
    case JUSTIFY.CENTER:
      return { lead: free / 2, spacing: 0 };
    case JUSTIFY.FLEX_END:
      return { lead: free, spacing: 0 };
    case JUSTIFY.SPACE_BETWEEN:
      return n > 1 ? { lead: 0, spacing: free / (n - 1) } : { lead: 0, spacing: 0 };
    case JUSTIFY.SPACE_AROUND: {
      const sp = free / n;
      return { lead: sp / 2, spacing: sp };
    }
    case JUSTIFY.SPACE_EVENLY: {
      const sp = free / (n + 1);
      return { lead: sp, spacing: sp };
    }
    default:
      return { lead: 0, spacing: 0 };
  }
}

function layoutFlex(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH) {
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const dir = S.flexDir;
  const isRow = dir === FLEX_DIRECTION.ROW || dir === FLEX_DIRECTION.ROW_REVERSE;
  const isReverse = dir === FLEX_DIRECTION.ROW_REVERSE || dir === FLEX_DIRECTION.COLUMN_REVERSE;
  const wrapMode = S.flexWrap;
  const wraps = wrapMode === FLEX_WRAP.WRAP || wrapMode === FLEX_WRAP.WRAP_REVERSE;
  const crossReverse = wrapMode === FLEX_WRAP.WRAP_REVERSE;
  const gapMain = Math.max(0, finiteOr(isRow ? S.gapX : S.gapY, 0));
  const gapCross = Math.max(0, finiteOr(isRow ? S.gapY : S.gapX, 0));
  const alignItems = S.alignItems;
  const justify = S.justifyContent;

  const prepared = [];
  const kids = getChildren(node);
  for (let k = 0; k < kids.length; k++) {
    const kid = kids[k];
    if (isTextNode(kid)) {
      if (getNodeText(kid) === '') continue;
      const m = measureText(env, kid);
      const mainSize = isRow ? m.width : m.height;
      const crossSize = isRow ? m.height : m.width;
      prepared.push({
        kind: 'text',
        node: kid,
        measured: m,
        base: mainSize,
        minMain: 0,
        maxMain: Infinity,
        grow: 0,
        shrink: 0,
        mainLead: 0,
        mainTrail: 0,
        crossLead: 0,
        crossTrail: 0,
        crossAuto: false,
        crossNatural: crossSize,
        crossExplicit: crossSize,
        finalMain: 0,
        finalCross: 0,
      });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) {
      registerOutOfFlow(env, frame, kid, kS);
      continue;
    }
    const E = edgesOf(kS);
    const isBorderBox = kS.boxSizing === BOX_SIZING.BORDER_BOX;
    const padH = E.padH + E.borH;
    const padV = E.padV + E.borV;
    const padMain = isRow ? padH : padV;
    const padCross = isRow ? padV : padH;
    const grow = Number.isFinite(kS.flexGrow) && kS.flexGrow > 0 ? kS.flexGrow : 0;
    const shrink = Number.isFinite(kS.flexShrink) && kS.flexShrink >= 0 ? kS.flexShrink : 0;
    const mainCb = isRow ? contentW : definiteContentH;
    const minVal = resolveLength(isRow ? kS.minW : kS.minH, mainCb, kS, vp, remBase);
    const maxVal = resolveLength(isRow ? kS.maxW : kS.maxH, mainCb, kS, vp, remBase);
    const minMain = Math.max(0, minVal == null ? 0 : (isBorderBox ? minVal : minVal + padMain));
    const maxMain = maxVal == null ? Infinity : Math.max(0, isBorderBox ? maxVal : maxVal + padMain);
    let base = null;
    const basisSpec = typeof env.getFlexBasis === 'function' ? normalizeBasisSpec(env.getFlexBasis(kid)) : null;
    if (basisSpec) {
      const bv = resolveLength(basisSpec, mainCb, kS, vp, remBase);
      if (bv != null) base = isBorderBox ? bv : bv + padMain;
    }
    if (base == null) {
      const mv = resolveLength(isRow ? kS.width : kS.height, mainCb, kS, vp, remBase);
      if (mv != null) base = isBorderBox ? mv : mv + padMain;
    }
    const mainLead = isRow ? (isReverse ? E.marR : E.marL) : (isReverse ? E.marB : E.marT);
    const mainTrail = isRow ? (isReverse ? E.marL : E.marR) : (isReverse ? E.marT : E.marB);
    const crossLead = isRow ? (crossReverse ? E.marB : E.marT) : (crossReverse ? E.marR : E.marL);
    const crossTrail = isRow ? (crossReverse ? E.marT : E.marB) : (crossReverse ? E.marL : E.marR);
    let crossExplicit = null;
    let widthTarget = null;
    if (isRow) {
      const cv = resolveLength(kS.height, definiteContentH, kS, vp, remBase);
      if (cv != null) crossExplicit = Math.max(0, isBorderBox ? cv : cv + padV);
    } else {
      const wv = resolveLength(kS.width, contentW, kS, vp, remBase);
      if (wv != null) widthTarget = isBorderBox ? wv : wv + padH;
      else if (alignItems === ALIGN.STRETCH || alignItems === ALIGN.NORMAL) widthTarget = Math.max(0, contentW - E.marL - E.marR);
      else widthTarget = Math.min(preferredBorderW(env, kid, contentW), Math.max(0, contentW - E.marL - E.marR));
      widthTarget = Math.max(0, clampWidthConstraint(kS, E, widthTarget, isBorderBox, contentW, vp, remBase));
      crossExplicit = widthTarget;
    }
    const crossAuto = isRow && crossExplicit == null;
    const item = {
      kind: 'element',
      node: kid,
      S: kS,
      E,
      isBorderBox,
      padH,
      padV,
      padMain,
      padCross,
      grow,
      shrink,
      minMain,
      maxMain,
      mainLead,
      mainTrail,
      crossLead,
      crossTrail,
      crossExplicit,
      crossAuto,
      crossNatural: 0,
      widthTarget,
      finalMain: 0,
      finalCross: 0,
    };
    if (isRow) {
      if (base == null) base = preferredBorderW(env, kid, contentW);
    } else if (base == null) {
      const spec = speculativeLayout(env, () => layoutElement(env, kid, kS, {
        mode: 'placed',
        cbX: 0,
        cbY: 0,
        cbW: contentW,
        cbH: definiteContentH,
        forcedBorderW: widthTarget,
        clipOwner: null,
      }));
      base = spec.h;
    }
    item.base = Math.max(minMain, Math.min(maxMain, Math.max(0, finiteOr(base, 0))));
    prepared.push(item);
  }
  if (!prepared.length) return 0;

  const containerMain = isRow ? contentW : (definiteContentH != null ? definiteContentH : null);
  // 所有方向都按文档顺序从 main-start 排布；reverse 方向由 main-start 在物理主轴另一端体现。
  const ordered = prepared;
  const lines = [];
  {
    let cur = [];
    let curSum = 0;
    for (let i = 0; i < ordered.length; i++) {
      const it = ordered[i];
      const outer = it.base + it.mainLead + it.mainTrail;
      if (cur.length > 0 && wraps && containerMain != null && curSum + gapMain + outer > containerMain + LAYOUT_EPS) {
        lines.push({ items: cur, crossSize: 0, mainUsed: 0 });
        cur = [];
        curSum = 0;
      }
      curSum += (cur.length > 0 ? gapMain : 0) + outer;
      cur.push(it);
    }
    lines.push({ items: cur, crossSize: 0, mainUsed: 0 });
  }

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let i = 0; i < line.items.length; i++) line.items[i].finalMain = line.items[i].base;
    if (containerMain != null) {
      let usedFixed = gapMain * Math.max(0, line.items.length - 1);
      let sumBase = 0;
      for (let i = 0; i < line.items.length; i++) {
        const it = line.items[i];
        usedFixed += it.mainLead + it.mainTrail;
        sumBase += it.base;
      }
      const free = containerMain - usedFixed - sumBase;
      if (free > LAYOUT_EPS) resolveFlexMain(line.items, usedFixed, containerMain, true);
      else if (free < -LAYOUT_EPS) resolveFlexMain(line.items, usedFixed, containerMain, false);
    }
    let mainUsed = gapMain * Math.max(0, line.items.length - 1);
    for (let i = 0; i < line.items.length; i++) {
      const it = line.items[i];
      mainUsed += it.mainLead + it.finalMain + it.mainTrail;
    }
    line.mainUsed = mainUsed;
  }

  let totalMain = gapMain * Math.max(0, lines.length - 1);
  for (let li = 0; li < lines.length; li++) totalMain += lines[li].mainUsed;
  const containerMainUsed = containerMain != null ? containerMain : totalMain;

  if (isRow) {
    for (let i = 0; i < prepared.length; i++) {
      const it = prepared[i];
      if (it.kind === 'text') {
        it.crossNatural = it.crossExplicit;
      } else if (it.crossAuto) {
        const spec = speculativeLayout(env, () => layoutElement(env, it.node, it.S, {
          mode: 'placed',
          cbX: 0,
          cbY: 0,
          cbW: contentW,
          cbH: definiteContentH,
          forcedBorderW: it.finalMain,
          clipOwner: null,
        }));
        it.crossNatural = spec.h;
      } else {
        it.crossNatural = it.crossExplicit;
      }
    }
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!wraps && definiteContentH != null) {
        line.crossSize = definiteContentH;
      } else {
        let m = 0;
        for (let i = 0; i < line.items.length; i++) {
          const it = line.items[i];
          const c = it.crossLead + it.crossNatural + it.crossTrail;
          if (c > m) m = c;
        }
        line.crossSize = m;
      }
    }
  } else {
    for (let i = 0; i < prepared.length; i++) {
      prepared[i].crossNatural = prepared[i].crossExplicit;
    }
    for (let li = 0; li < lines.length; li++) lines[li].crossSize = contentW;
  }

  let totalCross = gapCross * Math.max(0, lines.length - 1);
  for (let li = 0; li < lines.length; li++) totalCross += lines[li].crossSize;

  const mainOrigin = isRow ? contentX : contentY;
  const crossOrigin = isRow ? contentY : contentX;
  const clipOwner = frame.clipOwner;
  let lineOffset = 0;
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const n = line.items.length;
    const lineCross = line.crossSize;
    let lead = 0;
    let spacing = 0;
    if (containerMain != null) {
      const free = containerMain - line.mainUsed;
      const off = justifyOffsets(justify, free, n);
      lead = off.lead;
      spacing = off.spacing;
    }
    let mainPos = lead;
    for (let i = 0; i < n; i++) {
      const it = line.items[i];
      if (i > 0) mainPos += gapMain + spacing;
      const borderMainStart = mainPos + it.mainLead;
      const mainCoord = !isReverse
        ? mainOrigin + borderMainStart
        : mainOrigin + containerMainUsed - borderMainStart - it.finalMain;
      let finalCross;
      let stretched = false;
      if (isRow) {
        if (it.kind === 'element' && it.crossAuto && (alignItems === ALIGN.STRETCH || alignItems === ALIGN.NORMAL)) {
          finalCross = Math.max(0, lineCross - it.crossLead - it.crossTrail);
          stretched = true;
        } else {
          finalCross = it.crossNatural;
        }
      } else {
        finalCross = it.crossExplicit;
      }
      it.finalCross = finalCross;
      let along;
      if (alignItems === ALIGN.FLEX_END || alignItems === ALIGN.END) along = lineCross - it.crossTrail - finalCross;
      else if (alignItems === ALIGN.CENTER) along = (lineCross - it.crossLead - finalCross - it.crossTrail) / 2 + it.crossLead;
      else along = it.crossLead;
      const crossCoord = !crossReverse
        ? crossOrigin + lineOffset + along
        : crossOrigin + totalCross - lineOffset - along - finalCross;
      const physX = isRow ? mainCoord : crossCoord;
      const physY = isRow ? crossCoord : mainCoord;
      if (it.kind === 'text') {
        createTextBox(env, it.node, physX, physY, it.measured, clipOwner);
      } else {
        layoutElement(env, it.node, it.S, {
          mode: 'placed',
          cbX: physX,
          cbY: physY,
          cbW: contentW,
          cbH: definiteContentH,
          forcedBorderW: isRow ? it.finalMain : it.crossExplicit,
          forcedBorderH: isRow ? (stretched ? finalCross : null) : it.finalMain,
          clipOwner,
        });
      }
      mainPos += it.mainLead + it.finalMain + it.mainTrail;
    }
    lineOffset += lineCross + gapCross;
  }
  return isRow ? totalCross : totalMain;
}

// ---------------------------------------------------------------------------
// 元素布局主体
// ---------------------------------------------------------------------------

function layoutElement(env, node, S, input) {
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const mode = input.mode;
  const E = edgesOf(S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  const padV = E.padV + E.borV;
  const cbW = input.cbW;
  const cbH = input.cbH == null ? null : input.cbH;
  const display = S.display;
  const isFlex = isFlexDisplay(display);
  const ignoreBoxProps = mode === 'inline' && display === DISPLAY.INLINE;
  const isOutOfFlow = mode === 'abs' || mode === 'fixed';

  const startIdx = env.records.length;
  const box = {
    node,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    contentX: 0,
    contentY: 0,
    contentW: 0,
    contentH: 0,
    lines: [],
    clipOwner: input.clipOwner || null,
    clipsSelf: isClippingOverflow(S.overflowX) || isClippingOverflow(S.overflowY),
    paddingBox: null,
    scrollRight: 0,
    innerScrollRight: 0,
    scrollWidth: undefined,
    selfClip: null,
  };
  env.records.push(box);
  if (env.stack.length > 0) env.stack[env.stack.length - 1].children.push(box);

  let insetL = null;
  let insetR = null;
  let insetT = null;
  let insetB = null;
  if (isOutOfFlow) {
    insetL = resolveLength(S.left, cbW, S, vp, remBase);
    insetR = resolveLength(S.right, cbW, S, vp, remBase);
    insetT = resolveLength(S.top, cbH, S, vp, remBase);
    insetB = resolveLength(S.bottom, cbH, S, vp, remBase);
  }

  // ---- width ----
  let borderW = null;
  if (input.forcedBorderW != null) {
    borderW = input.forcedBorderW;
  } else if (!ignoreBoxProps) {
    const specW = resolveLength(S.width, cbW, S, vp, remBase);
    if (specW != null) borderW = isBorderBox ? specW : specW + padH;
  }
  if (borderW == null) {
    if (isOutOfFlow) {
      if (insetL != null && insetR != null) {
        borderW = cbW - insetL - insetR - E.marL - E.marR;
      } else {
        const avail = cbW - E.marL - E.marR - (insetL != null ? insetL : 0) - (insetR != null ? insetR : 0);
        borderW = Math.min(preferredBorderW(env, node, cbW), Math.max(0, avail));
      }
    } else if (mode === 'root' || mode === 'flow-block') {
      borderW = cbW - E.marL - E.marR;
    } else {
      const avail = Math.max(0, cbW - E.marL - E.marR);
      borderW = Math.min(preferredBorderW(env, node, cbW), avail);
    }
  }
  borderW = Math.max(0, clampWidthConstraint(S, E, borderW, isBorderBox, cbW, vp, remBase));

  // ---- x / y ----
  let x;
  let y;
  if (isOutOfFlow) {
    if (insetL != null) x = input.cbX + insetL + E.marL;
    else if (insetR != null) x = input.cbX + cbW - insetR - E.marR - borderW;
    else x = input.cbX + E.marL;
    if (insetT != null) y = input.cbY + insetT + E.marT;
    else y = input.cbY + E.marT;
  } else if (mode === 'root') {
    x = input.cbX + E.marL;
    y = input.cbY + E.marT;
  } else if (mode === 'flow-block') {
    x = input.cbX + E.marL;
    y = input.cbY;
  } else {
    x = input.cbX;
    y = input.cbY;
  }

  // ---- height (definite part) ----
  let borderH = null;
  if (input.forcedBorderH != null) {
    borderH = input.forcedBorderH;
  } else if (!ignoreBoxProps) {
    const specH = resolveLength(S.height, cbH, S, vp, remBase);
    if (specH != null) borderH = isBorderBox ? specH : specH + padV;
    else if (isOutOfFlow && insetT != null && insetB != null) borderH = cbH - insetT - insetB - E.marT - E.marB;
  }

  // ---- relative offset ----
  if (S.position === POSITION.RELATIVE) {
    const rl = resolveLength(S.left, cbW, S, vp, remBase);
    const rr = resolveLength(S.right, cbW, S, vp, remBase);
    const rt = resolveLength(S.top, cbH, S, vp, remBase);
    const rb = resolveLength(S.bottom, cbH, S, vp, remBase);
    if (rl != null) x += rl;
    else if (rr != null) x -= rr;
    if (rt != null) y += rt;
    else if (rb != null) y -= rb;
  }

  if (borderH != null) {
    borderH = Math.max(0, clampHeightConstraint(S, E, borderH, isBorderBox, cbH, vp, remBase));
  }

  const contentX = x + E.borL + E.padL;
  const contentY = y + E.borT + E.padT;
  const contentW = Math.max(0, borderW - padH);
  const definiteContentH = borderH != null ? Math.max(0, borderH - padV) : null;

  box.x = x;
  box.y = y;
  box.w = borderW;
  box.h = borderH == null ? 0 : borderH;
  box.contentX = contentX;
  box.contentY = contentY;
  box.contentW = contentW;
  box.contentH = definiteContentH == null ? 0 : definiteContentH;

  const frame = {
    node,
    box,
    S,
    positioned: S.position !== POSITION.STATIC,
    pendingAbs: [],
    children: [],
    clipOwner: box.clipsSelf ? box : box.clipOwner,
    specDepth: env.speculativeDepth,
  };
  env.stack.push(frame);

  let autoContentH;
  if (isFlex) {
    autoContentH = layoutFlex(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH);
  } else {
    autoContentH = layoutBlock(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH);
  }

  if (borderH == null) {
    borderH = Math.max(0, clampHeightConstraint(S, E, autoContentH + padV, isBorderBox, cbH, vp, remBase));
  }
  box.h = borderH;
  box.contentH = Math.max(0, borderH - padV);

  // bottom-anchored out-of-flow box: shift the whole subtree to its final y
  if (isOutOfFlow && insetT == null && insetB != null) {
    const finalY = input.cbY + cbH - insetB - E.marB - borderH;
    const dy = finalY - box.y;
    if (dy !== 0) shiftRecords(env, startIdx, 0, dy);
  }

  const pbW = Math.max(0, box.w - E.borL - E.borR);
  const pbH = Math.max(0, box.h - E.borT - E.borB);
  box.paddingBox = [box.x + E.borL, box.y + E.borT, pbW, pbH];

  if (frame.pendingAbs.length) {
    for (let i = 0; i < frame.pendingAbs.length; i++) {
      const pend = frame.pendingAbs[i];
      layoutElement(env, pend.node, pend.S, {
        mode: 'abs',
        cbX: box.paddingBox[0],
        cbY: box.paddingBox[1],
        cbW: box.paddingBox[2],
        cbH: box.paddingBox[3],
        clipOwner: frame.clipOwner,
      });
    }
  }

  let childMax = -Infinity;
  for (let i = 0; i < frame.children.length; i++) {
    const r = frame.children[i];
    const contrib = r.clipsSelf ? r.x + r.w : r.scrollRight;
    if (contrib > childMax) childMax = contrib;
  }
  const boxRight = box.x + box.w;
  const contentRight = childMax > boxRight ? childMax : boxRight;
  box.innerScrollRight = contentRight;
  box.scrollRight = box.clipsSelf ? boxRight : contentRight;
  if (box.clipsSelf) {
    const pbRight = box.paddingBox[0] + pbW;
    const overflowRight = childMax > pbRight ? childMax : pbRight;
    box.scrollWidth = Math.max(pbW, overflowRight - box.paddingBox[0] + (childMax > pbRight ? E.padR : 0));
  }

  env.stack.pop();
  return box;
}

// ---------------------------------------------------------------------------
// 收尾与对外接口
// ---------------------------------------------------------------------------

function finalizeRecords(env) {
  const nodes = new Map();
  for (let i = 0; i < env.records.length; i++) {
    const rec = env.records[i];
    let clipRect = null;
    if (rec.clipOwner) {
      const own = rec.clipOwner.selfClip;
      clipRect = own ? [own[0], own[1], own[2], own[3]] : null;
    }
    rec.selfClip = rec.clipsSelf ? intersectRect(clipRect, rec.paddingBox) : clipRect;
    const out = {
      x: rec.x,
      y: rec.y,
      w: rec.w,
      h: rec.h,
      contentX: rec.contentX,
      contentY: rec.contentY,
      contentW: rec.contentW,
      contentH: rec.contentH,
      lines: rec.lines.map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h })),
      clipRect: clipRect ? [clipRect[0], clipRect[1], clipRect[2], clipRect[3]] : null,
    };
    if (rec.scrollWidth !== undefined) out.scrollWidth = rec.scrollWidth;
    nodes.set(rec.node, out);
  }
  return nodes;
}

function enforceViewport(vp) {
  if (!vp || typeof vp !== 'object') {
    throw new TypeError('layoutTree options.viewport { width, height } is required');
  }
  const width = Number(vp.width);
  const height = Number(vp.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
    throw new TypeError('layoutTree options.viewport width/height must be finite non-negative numbers');
  }
  return { width, height };
}

function resolveRootFontSize(env, rootNode, opts) {
  if (typeof opts.getRootFontSize === 'function') {
    const v = Number(opts.getRootFontSize(rootNode));
    if (Number.isFinite(v) && v > 0) return v;
  }
  if (opts.rootFontSize !== undefined && opts.rootFontSize !== null) {
    const v = Number(opts.rootFontSize);
    if (Number.isFinite(v) && v > 0) return v;
  }
  if (rootNode && !isTextNode(rootNode)) {
    const rec = env.getStyle(rootNode);
    if (rec != null) {
      const fs = readStyleF32(rec, STYLE_U32.FONT_SIZE);
      if (Number.isFinite(fs) && fs > 0) return fs;
    }
  }
  return 16;
}

function performLayout(env, rootNode, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const vp = enforceViewport(opts.viewport);
  if (!rootNode || typeof rootNode !== 'object') {
    throw new TypeError('layoutTree requires a root node object');
  }
  env.viewport = vp;
  env.getStyle = typeof opts.getStyleRecord === 'function' ? opts.getStyleRecord : defaultGetStyleRecord;
  env.rootFontSize = resolveRootFontSize(env, rootNode, opts);
  env.records = [];
  env.stack = [];
  env.fixedPending = [];
  env.viewportAbs = [];
  env.snapshots = new Map();
  env.measureCache = new Map();
  env.measuredTextNodes = new Set();
  env.speculativeDepth = 0;
  env.defaultSnapshot = null;

  if (isTextNode(rootNode)) {
    const m = measureText(env, rootNode);
    createTextBox(env, rootNode, 0, 0, m, null);
  } else {
    const rootStyle = env.getStyle(rootNode);
    const Sroot = getSnapshot(env, rootStyle == null ? null : rootStyle);
    if (Sroot.display !== DISPLAY.NONE) {
      layoutElement(env, rootNode, Sroot, {
        mode: 'root',
        cbX: 0,
        cbY: 0,
        cbW: vp.width,
        cbH: vp.height,
        clipOwner: null,
      });
    }
  }

  for (let i = 0; i < env.viewportAbs.length; i++) {
    const pend = env.viewportAbs[i];
    layoutElement(env, pend.node, pend.S, {
      mode: 'abs',
      cbX: 0,
      cbY: 0,
      cbW: vp.width,
      cbH: vp.height,
      clipOwner: null,
    });
  }
  for (let i = 0; i < env.fixedPending.length; i++) {
    const pend = env.fixedPending[i];
    layoutElement(env, pend.node, pend.S, {
      mode: 'fixed',
      cbX: 0,
      cbY: 0,
      cbW: vp.width,
      cbH: vp.height,
      clipOwner: null,
    });
  }

  return finalizeRecords(env);
}

export function createJsLayout(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const engineState = { nodeCount: 0, measuredTextNodes: 0, layoutPasses: 0 };
  const baseEnv = {
    defaultMeasureTextRun: typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null,
    defaultGetFlexBasis: typeof opts.getFlexBasis === 'function' ? opts.getFlexBasis : null,
    defaultRootFontSize: opts.rootFontSize,
    defaultGetRootFontSize: typeof opts.getRootFontSize === 'function' ? opts.getRootFontSize : null,
  };

  function layoutTree(rootNode, callOptions = {}) {
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const env = Object.assign({}, baseEnv);
    env.measureTextRun = typeof callOpts.measureTextRun === 'function' ? callOpts.measureTextRun : baseEnv.defaultMeasureTextRun;
    env.getFlexBasis = typeof callOpts.getFlexBasis === 'function' ? callOpts.getFlexBasis : baseEnv.defaultGetFlexBasis;
    const mergedOpts = Object.assign({}, callOpts);
    if (mergedOpts.rootFontSize === undefined && baseEnv.defaultRootFontSize !== undefined) {
      mergedOpts.rootFontSize = baseEnv.defaultRootFontSize;
    }
    if (typeof mergedOpts.getRootFontSize !== 'function' && baseEnv.defaultGetRootFontSize) {
      mergedOpts.getRootFontSize = baseEnv.defaultGetRootFontSize;
    }
    const nodes = performLayout(env, rootNode, mergedOpts);
    engineState.layoutPasses += 1;
    engineState.nodeCount = nodes.size;
    engineState.measuredTextNodes = env.measuredTextNodes.size;
    return {
      nodes,
      source: LAYOUT_ENGINE_SOURCE,
      stats: {
        nodeCount: engineState.nodeCount,
        measuredTextNodes: engineState.measuredTextNodes,
        layoutPasses: engineState.layoutPasses,
      },
    };
  }

  function getStats() {
    return {
      nodeCount: engineState.nodeCount,
      measuredTextNodes: engineState.measuredTextNodes,
      layoutPasses: engineState.layoutPasses,
    };
  }

  function resetStats() {
    engineState.nodeCount = 0;
    engineState.measuredTextNodes = 0;
    engineState.layoutPasses = 0;
  }

  return { layoutTree, getStats, resetStats, source: LAYOUT_ENGINE_SOURCE };
}

const defaultJsLayout = createJsLayout();

export function layoutTree(rootNode, options) {
  return defaultJsLayout.layoutTree(rootNode, options);
}

export function getStats() {
  return defaultJsLayout.getStats();
}

export function resetStats() {
  defaultJsLayout.resetStats();
}
