/**
 * air-input 变换几何：CSS 2D transform 矩阵解析、复合、求逆、点/矩形变换、transform-origin 解析，
 * 以及从样式（normalized style.transform / transformRef、StyleRecord TRANSFORM_REF + sideTables）
 * 读取节点变换。纯函数、零外部依赖；不访问任何宿主全局能力，浏览器与 Node 均可加载（零 node: 导入）。
 *
 * 矩阵约定（与 air-contracts/style-contract.mjs 一致）：
 * - 6 元组 `[a, b, c, d, tx, ty]` 对应 CSS `matrix(a, b, c, d, e, f)`（tx=e, ty=f）：
 *   `x' = a*x + c*y + tx`，`y' = b*x + d*y + ty`。
 * - transform-origin **缺省为 50% 50%（元素布局盒中心）**，与 CSS 默认值一致；样式提供
 *   `transformOrigin` / `'transform-origin'` 时按其解析（px / % / 关键字 left|right|top|bottom|center）。
 * - 复合矩阵 `composeTransformMatrix(matrix, origin, box)` 把原点烘焙进平移，得到文档坐标矩阵
 *   `D = T(box.x + origin.x, box.y + origin.y) ∘ M ∘ T(-(box.x + origin.x), -(box.y + origin.y))`，
 *   即未变换文档坐标 → 变换后文档坐标。命中测试用 `inverseTransform(D)` 把指针逆映射回未变换文档空间
 *   再与布局盒矩形做半开区间判定；裁剪矩形 `clipRect` 则经 `D` 变换四角取 AABB。
 * - 与绘制侧每节点独立矩阵模型一致：本模块的变换只作用于节点自身布局盒与自身 clipRect（单层、不沿
 *   子树累乘）。无变换 / 恒等矩阵（`[1,0,0,1,0,0]`）不进入变换路径，保持原有命中行为。
 */

import {
  AUX_NONE, STYLE_STRIDE_U32, STYLE_U32, readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  clientToDocumentPoint, documentToScreenPoint, normalizeClientPoint, normalizeRect,
} from './geometry.mjs';

export const IDENTITY_TRANSFORM = Object.freeze([1, 0, 0, 1, 0, 0]);
/** 默认 transform-origin 为盒宽/盒高的 50% 50%（CSS 默认值）。 */
export const DEFAULT_TRANSFORM_ORIGIN = Object.freeze([0.5, 0.5]);
export const TRANSFORM_DETERMINANT_EPSILON = 1e-12;

const ZERO_EPSILON = 1e-12;
const ANGLE_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i;
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|em|rem|vw|vh|%)?$/i;

function cleanZero(value) {
  return value === 0 ? 0 : value;
}

function isArrayLike(value) {
  return Array.isArray(value)
    || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value));
}

function finiteNumberValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function matrixFromSix(a, b, c, d, tx, ty) {
  if (a === null || b === null || c === null || d === null || tx === null || ty === null) return null;
  return [cleanZero(a), cleanZero(b), cleanZero(c), cleanZero(d), cleanZero(tx), cleanZero(ty)];
}

function parseAngleDegrees(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = ANGLE_RE.exec(raw.trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'deg';
  if (unit === 'deg') return value;
  if (unit === 'rad') return (value * 180) / Math.PI;
  if (unit === 'grad') return value * 0.9;
  if (unit === 'turn') return value * 360;
  return null;
}

function parseLengthPx(raw, axis, options) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = LENGTH_RE.exec(raw.trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit === 'px') return value;
  if (unit === '%') {
    const base = axis === 'y'
      ? finiteNumberValue(options.boxHeight !== undefined ? options.boxHeight : options.height)
      : finiteNumberValue(options.boxWidth !== undefined ? options.boxWidth : options.width);
    return (value * (base !== null ? base : 0)) / 100;
  }
  if (unit === 'em' || unit === 'rem') {
    const fontSize = finiteNumberValue(options.fontSize);
    return value * (fontSize !== null ? fontSize : 16);
  }
  if (unit === 'vw' || unit === 'vh') {
    const viewport = options.viewport && typeof options.viewport === 'object' ? options.viewport : null;
    if (!viewport) return null;
    const base = unit === 'vw' ? finiteNumberValue(viewport.width) : finiteNumberValue(viewport.height);
    if (base === null) return null;
    return (value * base) / 100;
  }
  return null;
}

function parseScaleFactor(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return null;
  if (s.endsWith('%')) {
    const n = Number(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function multiplySix(m1, m2) {
  const a = m1[0] * m2[0] + m1[2] * m2[1];
  const b = m1[1] * m2[0] + m1[3] * m2[1];
  const c = m1[0] * m2[2] + m1[2] * m2[3];
  const d = m1[1] * m2[2] + m1[3] * m2[3];
  const tx = m1[0] * m2[4] + m1[2] * m2[5] + m1[4];
  const ty = m1[1] * m2[4] + m1[3] * m2[5] + m1[5];
  return [cleanZero(a), cleanZero(b), cleanZero(c), cleanZero(d), cleanZero(tx), cleanZero(ty)];
}

function transformFunctionMatrix(fn, args, options) {
  if (fn === 'translate' || fn === 'translatex' || fn === 'translatey') {
    if (fn === 'translate') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    let txRaw = 0;
    let tyRaw = 0;
    if (fn === 'translate') {
      txRaw = args[0];
      tyRaw = args.length > 1 ? args[1] : 0;
    } else if (fn === 'translatex') {
      txRaw = args[0];
    } else {
      tyRaw = args[0];
    }
    const tx = parseLengthPx(txRaw, 'x', options);
    const ty = parseLengthPx(tyRaw, 'y', options);
    if (tx === null || ty === null) return null;
    return [1, 0, 0, 1, tx, ty];
  }
  if (fn === 'scale' || fn === 'scalex' || fn === 'scaley') {
    if (fn === 'scale') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    const sx = parseScaleFactor(fn === 'scaley' ? 1 : args[0]);
    const sy = parseScaleFactor(fn === 'scalex' ? 1 : (args.length > 1 ? args[1] : args[0]));
    if (sx === null || sy === null) return null;
    return [sx, 0, 0, sy, 0, 0];
  }
  if (fn === 'rotate') {
    if (args.length !== 1) return null;
    const deg = parseAngleDegrees(args[0]);
    if (deg === null) return null;
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return [cos, sin, -sin, cos, 0, 0];
  }
  if (fn === 'skew' || fn === 'skewx' || fn === 'skewy') {
    if (fn === 'skew') {
      if (args.length < 1 || args.length > 2) return null;
    } else if (args.length !== 1) {
      return null;
    }
    let axDeg;
    let ayDeg;
    if (fn === 'skew') {
      axDeg = parseAngleDegrees(args[0]);
      ayDeg = args.length > 1 ? parseAngleDegrees(args[1]) : 0;
    } else if (fn === 'skewx') {
      axDeg = parseAngleDegrees(args[0]);
      ayDeg = 0;
    } else {
      axDeg = 0;
      ayDeg = parseAngleDegrees(args[0]);
    }
    if (axDeg === null || ayDeg === null) return null;
    return [1, Math.tan((ayDeg * Math.PI) / 180), Math.tan((axDeg * Math.PI) / 180), 1, 0, 0];
  }
  if (fn === 'matrix') {
    if (args.length !== 6) return null;
    const nums = args.map((a) => finiteNumberValue(a));
    if (nums.some((n) => n === null)) return null;
    return nums;
  }
  return null;
}

function parseTransformString(text, options) {
  const s = text.trim();
  if (s === '' || s.toLowerCase() === 'none') return null;
  let combined = IDENTITY_TRANSFORM.slice();
  let pos = 0;
  let consumed = 0;
  while (pos < s.length) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos += 1;
    if (pos >= s.length) break;
    const nameMatch = /^([a-zA-Z]+)\s*\(/.exec(s.slice(pos));
    if (!nameMatch) return null;
    const fn = nameMatch[1].toLowerCase();
    const open = pos + nameMatch[0].length;
    let depth = 1;
    let i = open;
    while (i < s.length && depth > 0) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) return null;
    const argsRaw = s.slice(open, i - 1);
    pos = i;
    consumed += 1;
    if (argsRaw.includes('(') || argsRaw.includes(')')) return null;
    const args = argsRaw.split(/[\s,]+/).filter((a) => a !== '');
    const m = transformFunctionMatrix(fn, args, options);
    if (!m) return null;
    combined = multiplySix(combined, m);
  }
  if (consumed === 0) return null;
  return combined.map((v) => (Math.abs(v) < ZERO_EPSILON ? 0 : v));
}

// M947: `{matrix, pctW, pctH}` percentage-translate record coefficients.
// Mirrors air-style `resolveTransformPercentMatrix` semantics locally so
// air-input keeps its zero cross-package dependency hygiene contract.
// `pctW`/`pctH` are [dx, dy] percent-unit coefficient vectors (`px = base + pct/100 * box`);
// legacy `{ pctX, pctY }` maps to `pctW=[pctX, 0], pctH=[0, pctY]`.
function percentCoeffsOf(record) {
  let wx = 0;
  let wy = 0;
  let hx = 0;
  let hy = 0;
  try {
    const pair = (v) => {
      if (!v || typeof v !== 'object') return null;
      const a = Number(v[0]);
      const b = Number(v[1]);
      return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
    };
    const pw = pair(record.pctW);
    const ph = pair(record.pctH);
    if (pw) { wx = pw[0]; wy = pw[1]; }
    if (ph) { hx = ph[0]; hy = ph[1]; }
    if (!pw && typeof record.pctX === 'number' && Number.isFinite(record.pctX)) wx = record.pctX;
    if (!ph && typeof record.pctY === 'number' && Number.isFinite(record.pctY)) hy = record.pctY;
  } catch {
    return null;
  }
  return [wx, wy, hx, hy];
}

function resolvePercentRecordMatrix(record, matrix, opts, depth, seen) {
  const base = normalizeTransformMatrixInner(matrix, opts, depth + 1, seen);
  if (!base) return null;
  const coeffs = percentCoeffsOf(record);
  if (!coeffs) return base;
  const wRaw = opts.boxWidth !== undefined ? opts.boxWidth : opts.width;
  const hRaw = opts.boxHeight !== undefined ? opts.boxHeight : opts.height;
  const w = Number.isFinite(Number(wRaw)) ? Number(wRaw) : 0;
  const h = Number.isFinite(Number(hRaw)) ? Number(hRaw) : 0;
  const out = base.slice();
  out[4] += (coeffs[0] * w + coeffs[2] * h) / 100;
  out[5] += (coeffs[1] * w + coeffs[3] * h) / 100;
  return matrixFromSix(out[0], out[1], out[2], out[3], out[4], out[5]);
}

function normalizeTransformMatrixInner(raw, opts, depth, seen) {
  if (raw === null || raw === undefined) return null;
  if (depth > 16 || seen.has(raw)) return null;
  if (typeof raw === 'string') return parseTransformString(raw, opts);
  if (isArrayLike(raw)) {
    try {
      if (raw.length !== 6) return null;
      const out = matrixFromSix(
        finiteNumberValue(raw[0]),
        finiteNumberValue(raw[1]),
        finiteNumberValue(raw[2]),
        finiteNumberValue(raw[3]),
        finiteNumberValue(raw[4]),
        finiteNumberValue(raw[5]),
      );
      if (!out) return null;
      const coeffs = percentCoeffsOf(raw);
      if (!coeffs || (coeffs[0] === 0 && coeffs[1] === 0 && coeffs[2] === 0 && coeffs[3] === 0)) return out;
      const wRaw = opts.boxWidth !== undefined ? opts.boxWidth : opts.width;
      const hRaw = opts.boxHeight !== undefined ? opts.boxHeight : opts.height;
      const w = Number.isFinite(Number(wRaw)) ? Number(wRaw) : 0;
      const h = Number.isFinite(Number(hRaw)) ? Number(hRaw) : 0;
      return matrixFromSix(
        out[0], out[1], out[2], out[3],
        out[4] + (coeffs[0] * w + coeffs[2] * h) / 100,
        out[5] + (coeffs[1] * w + coeffs[3] * h) / 100,
      );
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    seen.add(raw);
    try {
      if (raw.matrix !== undefined) {
        return resolvePercentRecordMatrix(raw, raw.matrix, opts, depth, seen);
      }
      const a = raw.a !== undefined ? raw.a : raw[0];
      const b = raw.b !== undefined ? raw.b : raw[1];
      const c = raw.c !== undefined ? raw.c : raw[2];
      const d = raw.d !== undefined ? raw.d : raw[3];
      const tx = raw.tx !== undefined ? raw.tx : (raw.e !== undefined ? raw.e : raw[4]);
      const ty = raw.ty !== undefined ? raw.ty : (raw.f !== undefined ? raw.f : raw[5]);
      return matrixFromSix(
        finiteNumberValue(a),
        finiteNumberValue(b),
        finiteNumberValue(c),
        finiteNumberValue(d),
        finiteNumberValue(tx),
        finiteNumberValue(ty),
      );
    } catch {
      return null;
    } finally {
      seen.delete(raw);
    }
  }
  return null;
}

/**
 * 归一化 2D 变换矩阵为 6 元组 `[a, b, c, d, tx, ty]`。
 * 接受：6 长度数组 / TypedArray、`{ matrix, pctW, pctH }` 百分比平移记录、`{ a,b,c,d,tx,ty }` /
 * `{ a,b,c,d,e,f }` / `{ matrix }`、CSS 字符串（`matrix(...)` 及 translate/scale/rotate/skew 函数列表；`none` 返回 null）。
 * `options.boxWidth` / `options.boxHeight`（或 `width`/`height`）用于解析 translate 百分比（缺尺寸时按 0 回退，与布局解析一致）。
 * 非法、循环引用或 `none` 返回 null，绝不抛错。
 * @param {any} raw
 * @param {{ boxWidth?: number, boxHeight?: number, width?: number, height?: number, fontSize?: number, viewport?: {width:number,height:number} }} [options]
 * @returns {number[]|null}
 */
export function normalizeTransformMatrix(raw, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  try {
    return normalizeTransformMatrixInner(raw, opts, 0, new Set());
  } catch {
    return null;
  }
}

/**
 * 矩阵乘法 `m1 ∘ m2`（先应用 m2，再应用 m1），与 CSS transform 函数列表从左到右复合一致。
 * @param {any} m1
 * @param {any} m2
 * @returns {number[]|null}
 */
export function multiplyTransforms(m1, m2) {
  const a = normalizeTransformMatrix(m1);
  const b = normalizeTransformMatrix(m2);
  if (!a || !b) return null;
  return multiplySix(a, b);
}

/**
 * 是否为精确恒等矩阵 `[1, 0, 0, 1, 0, 0]`（字符串/对象先归一化）。
 * @param {any} matrix
 * @returns {boolean}
 */
export function isIdentityTransform(matrix) {
  const m = normalizeTransformMatrix(matrix);
  if (!m) return false;
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

/**
 * 求 2D 仿射矩阵的逆；行列式绝对值 ≤ `TRANSFORM_DETERMINANT_EPSILON`（奇异/退化，如 scale(0)）或非法输入返回 null。
 * @param {any} matrix
 * @returns {number[]|null}
 */
export function inverseTransform(matrix) {
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  const [a, b, c, d, tx, ty] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) <= TRANSFORM_DETERMINANT_EPSILON) return null;
  const ia = d / det;
  const ib = -b / det;
  const ic = -c / det;
  const id = a / det;
  const itx = (c * ty - d * tx) / det;
  const ity = (b * tx - a * ty) / det;
  const out = [ia, ib, ic, id, itx, ity];
  for (let i = 0; i < out.length; i += 1) {
    if (!Number.isFinite(out[i])) return null;
  }
  return out.map(cleanZero);
}

function readPointInput(x, y) {
  let px = x;
  let py = y;
  const yIsOptions = y !== null && typeof y === 'object';
  if (x && typeof x === 'object' && (y === undefined || yIsOptions)) {
    px = x.x;
    py = x.y;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) return null;
  if (typeof py !== 'number' || !Number.isFinite(py)) return null;
  return { x: px, y: py };
}

/**
 * 用 2D 仿射矩阵变换点；`(matrix, x, y)` 或 `(matrix, {x, y})`。非法矩阵/点返回 null。
 * @param {any} matrix
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @returns {{x:number,y:number}|null}
 */
export function transformPoint(matrix, x, y) {
  const pt = readPointInput(x, y);
  if (!pt) return null;
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  const outX = m[0] * pt.x + m[2] * pt.y + m[4];
  const outY = m[1] * pt.x + m[3] * pt.y + m[5];
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZero(outX), y: cleanZero(outY) };
}

/**
 * 用矩阵的逆变换点（等价于先 `inverseTransform(matrix)` 再 `transformPoint`）；奇异/非法返回 null。
 * @param {any} matrix
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @returns {{x:number,y:number}|null}
 */
export function inverseTransformPoint(matrix, x, y) {
  const inv = inverseTransform(matrix);
  if (!inv) return null;
  return transformPoint(inv, x, y);
}

function isNoneTransformString(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'none';
}

function hasPercentCoeffs(value) {
  return value.pctW !== undefined
    || value.pctH !== undefined
    || value.pctX !== undefined
    || value.pctY !== undefined;
}

function pointOptions(options, y) {
  const yOpts = y !== null && typeof y === 'object' && !Array.isArray(y) ? y : null;
  const opts = options !== null && typeof options === 'object' ? options : {};
  return yOpts ? { ...yOpts, ...opts } : opts;
}

function boxTransformParams(box, transform, options) {
  const rect = normalizeRect(box);
  if (!rect) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const parseOpts = { ...opts, boxWidth: rect.width, boxHeight: rect.height };
  let matrixRaw = transform;
  let originRaw = opts.origin !== undefined ? opts.origin : opts.transformOrigin;
  try {
    if (
      transform
      && typeof transform === 'object'
      && !isArrayLike(transform)
    ) {
      if (transform.transform !== undefined) {
        matrixRaw = transform.transform;
        if (transform.origin !== undefined) originRaw = transform.origin;
        else if (transform.transformOrigin !== undefined) originRaw = transform.transformOrigin;
      } else if (transform.matrix !== undefined && !hasPercentCoeffs(transform)) {
        matrixRaw = transform.matrix;
        if (transform.origin !== undefined) originRaw = transform.origin;
        else if (transform.transformOrigin !== undefined) originRaw = transform.transformOrigin;
      } else if (transform.origin !== undefined || transform.transformOrigin !== undefined) {
        originRaw = transform.origin !== undefined ? transform.origin : transform.transformOrigin;
      }
    }
  } catch {
    return null;
  }
  if (matrixRaw === null || matrixRaw === undefined || isNoneTransformString(matrixRaw)) {
    return { rect, docMatrix: IDENTITY_TRANSFORM.slice(), scroll: opts.scroll };
  }
  const matrix = normalizeTransformMatrix(matrixRaw, parseOpts);
  if (!matrix) return null;
  if (isIdentityTransform(matrix)) {
    return { rect, docMatrix: IDENTITY_TRANSFORM.slice(), scroll: opts.scroll };
  }
  const docMatrix = composeTransformMatrix(
    matrix,
    originRaw === undefined ? null : originRaw,
    rect,
  );
  if (!docMatrix) return null;
  return { rect, docMatrix, scroll: opts.scroll };
}

/**
 * 元素局部坐标（未变换布局盒空间）→ 文档坐标：经盒文档矩阵 D（与绘制/命中同一矩阵）。
 * 无变换/恒等矩阵（含 CSS 字符串 `'none'`，与 `getHitRect` 同口径）时按布局盒原点平移；
 * 奇异/非法返回 null（绝不返回 NaN 点）。`options` 可放在第 4 参（`x` 为点对象时）或第 5 参。
 * @param {any} box 布局盒（文档坐标，任意 `normalizeRect` 可识别形态）
 * @param {any} transform 矩阵、CSS 字符串、`{matrix, pctW, pctH}` 记录或 `{matrix|transform, origin|transformOrigin}` 描述符
 * @param {number|{x:number,y:number}} x
 * @param {number|{ origin?: any, transformOrigin?: any, scroll?: any }} [y]
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function localToDocumentPoint(box, transform, x, y, options = {}) {
  const pt = readPointInput(x, y);
  if (!pt) return null;
  const params = boxTransformParams(box, transform, pointOptions(options, y));
  if (!params) return null;
  return transformPoint(params.docMatrix, {
    x: params.rect.x + pt.x,
    y: params.rect.y + pt.y,
  });
}

/**
 * 文档坐标 → 元素局部坐标（未变换布局盒空间）：经 D 的逆映射回布局盒坐标再减盒原点，
 * 与 hit-test 的逆映射判定同口径。无变换/恒等矩阵时仅减盒原点；奇异/非法返回 null。
 * `options` 可放在第 4 参（`x` 为点对象时）或第 5 参。
 * @param {any} box
 * @param {any} transform
 * @param {number|{x:number,y:number}} x
 * @param {number|{ origin?: any, transformOrigin?: any, scroll?: any }} [y]
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function documentToLocalPoint(box, transform, x, y, options = {}) {
  const pt = readPointInput(x, y);
  if (!pt) return null;
  const params = boxTransformParams(box, transform, pointOptions(options, y));
  if (!params) return null;
  const docPt = inverseTransformPoint(params.docMatrix, pt.x, pt.y);
  if (!docPt) return null;
  const outX = docPt.x - params.rect.x;
  const outY = docPt.y - params.rect.y;
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZero(outX), y: cleanZero(outY) };
}

/**
 * 元素局部坐标 → 屏幕（客户区）坐标：先到文档坐标，再减滚动偏移（`page = client + scroll`）。
 * `options` 可放在第 4 参（`x` 为点对象时）或第 5 参。
 * @param {any} box
 * @param {any} transform
 * @param {number|{x:number,y:number}} x
 * @param {number|{ origin?: any, transformOrigin?: any, scroll?: any }} [y]
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function localToScreenPoint(box, transform, x, y, options = {}) {
  const effOpts = pointOptions(options, y);
  const docPt = localToDocumentPoint(box, transform, x, y, effOpts);
  if (!docPt) return null;
  return documentToScreenPoint(docPt, effOpts.scroll);
}

/**
 * 屏幕（客户区）坐标 → 元素局部坐标：先加滚动偏移到文档坐标，再经 D 逆映射回局部空间。
 * 输入可为 `(box, transform, clientX, clientY, opts)` 或 `(box, transform, {clientX, clientY}, opts)`
 * / `(box, transform, {pageX, pageY}, opts)`；`x/y` 字段按文档坐标原样处理（不加滚动）。
 * `options` 可放在第 4 参（`x` 为点对象时）或第 5 参。
 * @param {any} box
 * @param {any} transform
 * @param {number|{clientX?:number,clientY?:number,pageX?:number,pageY?:number,x?:number,y?:number}} x
 * @param {number|{origin?: any, transformOrigin?: any, scroll?: any}} [y]
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function screenToLocalPoint(box, transform, x, y, options = {}) {
  const effOpts = pointOptions(options, y);
  let docPt = null;
  if (x && typeof x === 'object' && (y === undefined || (y !== null && typeof y === 'object'))) {
    docPt = normalizeClientPoint(x, effOpts.scroll);
  } else if (typeof x === 'number' && typeof y === 'number') {
    docPt = clientToDocumentPoint(x, y, effOpts.scroll);
  } else {
    return null;
  }
  if (!docPt) return null;
  return documentToLocalPoint(box, transform, docPt.x, docPt.y, effOpts);
}

/**
 * 元素局部偏移量（即指针事件的 offsetX/offsetY）：屏幕/客户坐标经逆变换后的局部坐标。
 * 与 `screenToLocalPoint` 同口径；命中盒内返回的偏移落在 `[0, width) × [0, height)`（半开）。
 * @param {any} box
 * @param {any} transform
 * @param {any} point
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function offsetPointOf(box, transform, point, options = {}) {
  if (!point || typeof point !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const docPt = normalizeClientPoint(point, opts.scroll);
  if (!docPt) return null;
  return documentToLocalPoint(box, transform, docPt.x, docPt.y, opts);
}

function parseOriginToken(token, axis, width, height) {
  if (typeof token === 'number') return Number.isFinite(token) ? token : null;
  if (typeof token !== 'string') return null;
  const t = token.trim().toLowerCase();
  if (t === '') return null;
  if (t === 'center') return axis === 'x' ? width / 2 : height / 2;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return width;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return height;
  }
  const m = LENGTH_RE.exec(t);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] ? m[2].toLowerCase() : 'px';
  if (unit === 'px') return value;
  if (unit === '%') return axis === 'x' ? (value * width) / 100 : (value * height) / 100;
  return null;
}

/**
 * 解析 transform-origin 为盒内局部像素坐标 `{x, y}`。
 * 缺省（null/undefined）**默认 50% 50%（盒中心）**；支持字符串（px / % / left|right|top|bottom|center，
 * 关键字顺序不敏感，忽略第三个 z 值）、`[ox, oy]` / TypedArray、`{x, y}`（数字为 px，字符串按 token 解析）。
 * 单个关键字 `top`/`bottom` 固定 y、x 取 center；单个其它值固定 x、y 取 center。非法 token 回退中心。
 * @param {any} raw
 * @param {any} box 布局盒（任意 `normalizeRect` 可识别形态）
 * @returns {{x:number,y:number}}
 */
export function resolveTransformOrigin(raw, box) {
  const rect = normalizeRect(box);
  const width = rect ? rect.width : 0;
  const height = rect ? rect.height : 0;
  const centerResult = () => ({ x: cleanZero(width / 2), y: cleanZero(height / 2) });
  if (raw === null || raw === undefined) return centerResult();

  let xRaw;
  let yRaw;
  if (isArrayLike(raw)) {
    if (raw.length === 0) return centerResult();
    xRaw = raw[0];
    yRaw = raw.length > 1 ? raw[1] : undefined;
  } else if (typeof raw === 'string') {
    const tokens = raw.trim().split(/[\s,]+/).filter((t) => t !== '');
    if (tokens.length === 0) return centerResult();
    if (tokens.length === 1) {
      xRaw = tokens[0];
      yRaw = undefined;
    } else {
      const first = tokens[0].toLowerCase();
      const second = tokens[1].toLowerCase();
      const isH = (t) => t === 'left' || t === 'right';
      const isV = (t) => t === 'top' || t === 'bottom';
      if (isV(first) && !isV(second)) {
        xRaw = tokens[1];
        yRaw = tokens[0];
      } else if (isH(second) && !isH(first)) {
        xRaw = tokens[1];
        yRaw = tokens[0];
      } else {
        xRaw = tokens[0];
        yRaw = tokens[1];
      }
    }
  } else if (typeof raw === 'object') {
    if (raw.x === undefined && raw.y === undefined) return centerResult();
    xRaw = raw.x;
    yRaw = raw.y;
  } else {
    return centerResult();
  }

  if (yRaw === undefined && typeof xRaw === 'string') {
    const t = xRaw.trim().toLowerCase();
    if (t === 'top' || t === 'bottom') {
      yRaw = xRaw;
      xRaw = undefined;
    }
  }
  const rx = xRaw === undefined ? null : parseOriginToken(xRaw, 'x', width, height);
  const ry = yRaw === undefined ? null : parseOriginToken(yRaw, 'y', width, height);
  return {
    x: cleanZero(rx === null ? width / 2 : rx),
    y: cleanZero(ry === null ? height / 2 : ry),
  };
}

/**
 * 把矩阵与 transform-origin 烘焙为文档坐标矩阵：未变换文档坐标 → 变换后文档坐标。
 * `origin` 可为 null/undefined（默认盒中心 50% 50%）、`{x,y}`、数组或 CSS 字符串（经 `resolveTransformOrigin`）。
 * 对恒等矩阵返回恒等矩阵（与盒位置/原点无关）。
 * @param {any} matrix
 * @param {any} [origin]
 * @param {any} box 布局盒（文档坐标）
 * @returns {number[]|null}
 */
export function composeTransformMatrix(matrix, origin, box) {
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  const rect = normalizeRect(box);
  const boxX = rect ? rect.x : 0;
  const boxY = rect ? rect.y : 0;
  const o = resolveTransformOrigin(origin === undefined ? null : origin, rect || { x: boxX, y: boxY, width: 0, height: 0 });
  const [a, b, c, d, tx, ty] = m;
  const cx = boxX + o.x;
  const cy = boxY + o.y;
  return [
    a, b, c, d,
    cleanZero(tx + cx - a * cx - c * cy),
    cleanZero(ty + cy - b * cx - d * cy),
  ];
}

/**
 * 把矩形经仿射矩阵变换四角后的轴对齐包围盒（AABB）。
 * `matrix` 为 null/undefined 时返回矩形副本；非法矩形/矩阵返回 null；零面积结果保留。
 * @param {any} rect
 * @param {any} matrix
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function transformRectAabb(rect, matrix) {
  const r = normalizeRect(rect);
  if (!r) return null;
  if (matrix === null || matrix === undefined) return { x: r.x, y: r.y, width: r.width, height: r.height };
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  const [a, b, c, d, tx, ty] = m;
  const x0 = r.x;
  const y0 = r.y;
  const x1 = r.x + r.width;
  const y1 = r.y + r.height;
  const xs = [
    a * x0 + c * y0 + tx,
    a * x1 + c * y0 + tx,
    a * x0 + c * y1 + tx,
    a * x1 + c * y1 + tx,
  ];
  const ys = [
    b * x0 + d * y0 + ty,
    b * x1 + d * y0 + ty,
    b * x0 + d * y1 + ty,
    b * x1 + d * y1 + ty,
  ];
  const minX = Math.min(xs[0], xs[1], xs[2], xs[3]);
  const maxX = Math.max(xs[0], xs[1], xs[2], xs[3]);
  const minY = Math.min(ys[0], ys[1], ys[2], ys[3]);
  const maxY = Math.max(ys[0], ys[1], ys[2], ys[3]);
  return {
    x: cleanZero(minX),
    y: cleanZero(minY),
    width: cleanZero(maxX - minX),
    height: cleanZero(maxY - minY),
  };
}

/**
 * 节点布局盒在变换后的命中 AABB（用于裁剪/包围盒查询与命中区域预期）。
 * 无变换（null/undefined/`'none'`）返回归一化盒矩形副本；`transform` 可为矩阵、CSS 字符串或
 * `{ matrix | transform, origin | transformOrigin }` 描述符；`options.origin` / `options.transformOrigin`
 * 提供原点（缺省 50% 50%）。矩阵非法（除 `'none'` 外解析失败）返回 null。
 * @param {any} box
 * @param {any} transform
 * @param {{ origin?: any, transformOrigin?: any, boxWidth?: number, boxHeight?: number }} [options]
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
export function getHitRect(box, transform, options = {}) {
  const rect = normalizeRect(box);
  if (!rect) return null;
  const copy = () => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  if (transform === null || transform === undefined) return copy();
  if (typeof transform === 'string' && transform.trim().toLowerCase() === 'none') return copy();
  const opts = options && typeof options === 'object' ? options : {};
  const parseOpts = {
    ...opts,
    boxWidth: rect.width,
    boxHeight: rect.height,
  };
  let matrixRaw = transform;
  let originRaw = opts.origin !== undefined ? opts.origin : opts.transformOrigin;
  if (
    transform
    && typeof transform === 'object'
    && !isArrayLike(transform)
    && (transform.matrix !== undefined || transform.transform !== undefined)
  ) {
    matrixRaw = transform.matrix !== undefined ? transform.matrix : transform.transform;
    if (transform.origin !== undefined) originRaw = transform.origin;
    else if (transform.transformOrigin !== undefined) originRaw = transform.transformOrigin;
  }
  const matrix = normalizeTransformMatrix(matrixRaw, parseOpts);
  if (!matrix) return null;
  const docMatrix = composeTransformMatrix(matrix, originRaw, rect);
  if (!docMatrix) return null;
  return transformRectAabb(rect, docMatrix);
}

function isStyleRecordLike(style) {
  if (typeof ArrayBuffer !== 'undefined') {
    if (style instanceof ArrayBuffer) return true;
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' && style.length >= STYLE_STRIDE_U32;
    }
  }
  return !!(style.f32 && style.u32 && typeof style.u32.length === 'number' && style.u32.length >= STYLE_STRIDE_U32);
}

function lookupSideTableEntry(table, ref) {
  if (table === undefined || table === null) return undefined;
  try {
    if (typeof table === 'function') return table(ref);
    if (isArrayLike(table)) return table[ref];
    if (typeof table.get === 'function') return table.get(ref);
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) return table[ref];
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * 从侧表（`sideTables.transform` / `sideTables.transforms`：数组、TypedArray、Map、普通对象或 `(ref)=>value` 函数）
 * 解析 transform 句柄；`ref` 也可直接是矩阵数组/矩阵对象（与 render-plan `resolveSideRef` 一致）。
 * @param {any} sideTables
 * @param {any} ref
 * @param {object} [options]
 * @returns {number[]|null}
 */
export function resolveTransformRef(sideTables, ref, options = {}) {
  if (ref === null || ref === undefined) return null;
  try {
    let value;
    if (typeof ref === 'object') {
      value = ref;
    } else if (typeof ref === 'number') {
      if (!Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
      if (!sideTables || typeof sideTables !== 'object') return null;
      value = lookupSideTableEntry(sideTables.transform, ref);
      if (value === undefined || value === null) value = lookupSideTableEntry(sideTables.transforms, ref);
    } else {
      return null;
    }
    if (value === undefined || value === null) return null;
    return normalizeTransformMatrix(value, options);
  } catch {
    return null;
  }
}

function isUsableOrigin(value) {
  return value !== undefined && value !== null && !(typeof value === 'string' && value.trim() === '');
}

function readOriginField(style) {
  if (!style || typeof style !== 'object') return undefined;
  try {
    if (isUsableOrigin(style.transformOrigin)) return style.transformOrigin;
  } catch {
    /* ignore hostile/foreign style getters; origin falls back to 50% 50% */
  }
  try {
    if (isUsableOrigin(style['transform-origin'])) return style['transform-origin'];
  } catch {
    /* ignore */
  }
  try {
    const extras = style.boxExtras;
    if (extras && typeof extras === 'object' && isUsableOrigin(extras.transformOrigin)) {
      return extras.transformOrigin;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

function matrixFromStyleValue(value, sideTables, options) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return resolveTransformRef(sideTables, value, options);
  return normalizeTransformMatrix(value, options);
}

/**
 * 读取节点样式的变换信息。
 * - 普通样式对象：`style.transform`（矩阵数组/对象、CSS 字符串，或数字句柄视为侧表 ref），其次 `style.transformRef`；
 *   原点取 `transformOrigin` / `'transform-origin'`，其次嵌套的 `style.boxExtras.transformOrigin`。
 * - StyleRecord（80-word 记录 / ArrayBuffer / TypedArray 视图）：`STYLE_U32.TRANSFORM_REF` 句柄经 `sideTables`
 *   解析（`AUX_NONE` 表示无变换）；记录对象上直接附带的 `transform` / `transformRef` 作为回退。
 * 无有效变换返回 null；返回 `{ matrix, origin }`（`origin` 为原始样式值，可能为 undefined，由调用方按盒解析，
 * 缺省 50% 50%）。矩阵为新建数组，不共享侧表引用。
 * @param {any} style
 * @param {any} [sideTables]
 * @param {object} [options] 传给矩阵解析（如 `boxWidth`/`boxHeight` 用于 translate 百分比）
 * @returns {{ matrix: number[], origin: any }|null}
 */
export function readStyleTransform(style, sideTables, options = {}) {
  if (!style || typeof style !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : {};
  try {
    if (isStyleRecordLike(style)) {
      const ref = readStyleU32(style, STYLE_U32.TRANSFORM_REF);
      let matrix = null;
      if (typeof ref === 'number' && ref !== AUX_NONE) matrix = resolveTransformRef(sideTables, ref, opts);
      if (!matrix && style.transform !== undefined && style.transform !== null) {
        matrix = matrixFromStyleValue(style.transform, sideTables, opts);
      }
      if (!matrix && style.transformRef !== undefined && style.transformRef !== null) {
        matrix = resolveTransformRef(sideTables, style.transformRef, opts);
      }
      if (!matrix) return null;
      return { matrix, origin: readOriginField(style) };
    }
    let matrix = null;
    if (style.transform !== undefined && style.transform !== null) {
      matrix = matrixFromStyleValue(style.transform, sideTables, opts);
    }
    if (!matrix && style.transformRef !== undefined && style.transformRef !== null) {
      matrix = resolveTransformRef(sideTables, style.transformRef, opts);
    }
    if (!matrix) return null;
    return { matrix, origin: readOriginField(style) };
  } catch {
    return null;
  }
}
