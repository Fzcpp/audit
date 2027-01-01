/**
 * air-input 变换几何：CSS 2D transform 矩阵归一化、复合、求逆、点/矩形变换、
 * transform-origin 解析，以及从样式（normalized style.transform / transformRef、
 * StyleRecord TRANSFORM_REF + sideTables）读取节点变换。
 *
 * 语法解析与矩阵运算的唯一实现位于 `../air-contracts/transform-parse.mjs`
 * （air-contracts 叶子模块）；本文件只保留 air-input 的公共签名与薄委托包装，
 * 不复制任何 transform 语法或矩阵数学。纯函数、零 node: 导入，浏览器与 Node 均可加载。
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
  CSS_TRANSFORM_DETERMINANT_EPSILON,
  CSS_TRANSFORM_IDENTITY,
  composeCssTransformMatrix,
  invertCssTransformMatrix,
  isIdentityCssTransformMatrix,
  multiplyCssTransformMatrices,
  normalizeCssTransformMatrix,
  parseCssTransformOrigin,
  readCssStyleTransform,
  resolveCssTransformRef,
  transformCssRectAabb,
} from '../air-contracts/transform-parse.mjs';
import {
  clientToDocumentPoint, documentToScreenPoint, normalizeClientPoint, normalizeRect,
} from './geometry.mjs';

export const IDENTITY_TRANSFORM = CSS_TRANSFORM_IDENTITY;
/** 默认 transform-origin 为盒宽/盒高的 50% 50%（CSS 默认值）。 */
export const DEFAULT_TRANSFORM_ORIGIN = Object.freeze([0.5, 0.5]);
export const TRANSFORM_DETERMINANT_EPSILON = CSS_TRANSFORM_DETERMINANT_EPSILON;

const EMPTY_OPTIONS = Object.freeze({});

function cleanZeroOut(value) {
  return value === 0 ? 0 : value;
}

function copyRect(rect) {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

// 纯有限 6 元组数组快路径判定（本模块与 transformPoint 输出的主流形态）。
// 读取/校验任何一步抛错（如 getter 抛错）时返回 null 回退原归一化路径，
// 保持「归一化绝不抛错、非法返回 null」口径。
function tryPlainMatrixSix(v) {
  try {
    if (!Array.isArray(v) || v.length !== 6) return null;
    if (v.pctW !== undefined || v.pctH !== undefined || v.pctX !== undefined || v.pctY !== undefined) return null;
    for (let i = 0; i < 6; i += 1) {
      const n = v[i];
      if (typeof n !== 'number' || !Number.isFinite(n)) return null;
    }
    return v;
  } catch {
    return null;
  }
}

function multiplyPlainMatrixSix(a, b) {
  return [
    cleanZeroOut(a[0] * b[0] + a[2] * b[1]),
    cleanZeroOut(a[1] * b[0] + a[3] * b[1]),
    cleanZeroOut(a[0] * b[2] + a[2] * b[3]),
    cleanZeroOut(a[1] * b[2] + a[3] * b[3]),
    cleanZeroOut(a[0] * b[4] + a[2] * b[5] + a[4]),
    cleanZeroOut(a[1] * b[4] + a[3] * b[5] + a[5]),
  ];
}

/**
 * 归一化 2D 变换矩阵为 6 元组 `[a, b, c, d, tx, ty]`。
 * 接受：6 长度数组 / TypedArray、`{ matrix, pctW, pctH }` 百分比平移记录、`{ a,b,c,d,tx,ty }` /
 * `{ a,b,c,d,e,f }` / `{ matrix }`、CSS 字符串（2D 函数列表、精确 2D 投影 3D 函数与 calc；
 * `none` 返回 null）。`options.boxWidth` / `options.boxHeight`（或 `width`/`height`）用于解析
 * translate 百分比（缺尺寸时按 0 回退，与布局解析一致）。
 * 非法、循环引用或 `none` 返回 null，绝不抛错。
 * @param {any} raw
 * @param {{ boxWidth?: number, boxHeight?: number, width?: number, height?: number, fontSize?: number, viewport?: {width:number,height:number} }} [options]
 * @returns {number[]|null}
 */
export function normalizeTransformMatrix(raw, options = {}) {
  return normalizeCssTransformMatrix(raw, options);
}

/**
 * 矩阵乘法 `m1 ∘ m2`（先应用 m2，再应用 m1），与 CSS transform 函数列表从左到右复合一致。
 * @param {any} m1
 * @param {any} m2
 * @returns {number[]|null}
 */
export function multiplyTransforms(m1, m2) {
  // 纯有限 6 元组数组直接乘积，免两次 normalizeTransformMatrix；其余形态
  // 仍走归一化路径（清洗口径一致：-0 归一为 +0）。
  const plainA = tryPlainMatrixSix(m1);
  if (plainA !== null) {
    const plainB = tryPlainMatrixSix(m2);
    if (plainB !== null) return multiplyPlainMatrixSix(plainA, plainB);
  }
  const a = normalizeTransformMatrix(m1);
  const b = normalizeTransformMatrix(m2);
  if (!a || !b) return null;
  if (a.length === 6 && b.length === 6
    && a.pctW === undefined && a.pctH === undefined && a.pctX === undefined && a.pctY === undefined
    && b.pctW === undefined && b.pctH === undefined && b.pctX === undefined && b.pctY === undefined) {
    return multiplyPlainMatrixSix(a, b);
  }
  return multiplyCssTransformMatrices(a, b);
}

/**
 * 是否为精确恒等矩阵 `[1, 0, 0, 1, 0, 0]`（字符串/对象先归一化）。
 * @param {any} matrix
 * @returns {boolean}
 */
export function isIdentityTransform(matrix) {
  const m = normalizeTransformMatrix(matrix);
  if (!m) return false;
  return isIdentityCssTransformMatrix(m);
}

/**
 * 求 2D 仿射矩阵的逆；行列式绝对值 ≤ `TRANSFORM_DETERMINANT_EPSILON`（奇异/退化，如 scale(0)）或非法输入返回 null。
 * @param {any} matrix
 * @returns {number[]|null}
 */
export function inverseTransform(matrix) {
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  return invertCssTransformMatrix(m);
}

/**
 * 用 2D 仿射矩阵变换点；`(matrix, x, y)` 或 `(matrix, {x, y})`。非法矩阵/点返回 null。
 * @param {any} matrix
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @returns {{x:number,y:number}|null}
 */
export function transformPoint(matrix, x, y) {
  let px = x;
  let py = y;
  if (x && typeof x === 'object' && (y === undefined || (y !== null && typeof y === 'object'))) {
    px = x.x;
    py = x.y;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) return null;
  if (typeof py !== 'number' || !Number.isFinite(py)) return null;
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  // 归一化输出恒为 6 元组：内联仿射变换（与 applyCssTransformMatrix 同口径），
  // 免 readPlainMatrixSix 复读与中间对象分配。
  const outX = m[0] * px + m[2] * py + m[4];
  const outY = m[1] * px + m[3] * py + m[5];
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZeroOut(outX), y: cleanZeroOut(outY) };
}

/**
 * 用矩阵的逆变换点（等价于先 `inverseTransform(matrix)` 再 `transformPoint`）；奇异/非法返回 null。
 * @param {any} matrix
 * @param {number|{x:number,y:number}} x
 * @param {number} [y]
 * @returns {{x:number,y:number}|null}
 */
export function inverseTransformPoint(matrix, x, y) {
  let px = x;
  let py = y;
  if (x && typeof x === 'object' && (y === undefined || (y !== null && typeof y === 'object'))) {
    px = x.x;
    py = x.y;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) return null;
  if (typeof py !== 'number' || !Number.isFinite(py)) return null;
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  // 内联求逆变换：与 inverseTransform 后 transformPoint 同口径（行列式门、
  // 非有限分量判空、-0 归一），但免中间逆矩阵数组与二次归一化。
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) <= TRANSFORM_DETERMINANT_EPSILON) return null;
  const outX = (m[3] * px - m[2] * py + (m[2] * m[5] - m[3] * m[4])) / det;
  const outY = (-m[1] * px + m[0] * py + (m[1] * m[4] - m[0] * m[5])) / det;
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZeroOut(outX), y: cleanZeroOut(outY) };
}

// 已归一化 6 元组的恒等判定（boxTransformParams 的 matrix 恒为归一化输出）。
function isIdentityNormalized6(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

const IDENTITY_DOC_MATRIX = Object.freeze([1, 0, 0, 1, 0, 0]);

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
  const opts = options !== null && typeof options === 'object' ? options : EMPTY_OPTIONS;
  if (!yOpts) return opts;
  return opts === EMPTY_OPTIONS ? yOpts : { ...yOpts, ...opts };
}

function boxTransformParams(box, transform, options) {
  const rect = normalizeRect(box);
  if (!rect) return null;
  const opts = options && typeof options === 'object' ? options : EMPTY_OPTIONS;
  let matrixRaw = transform;
  let originRaw = opts.origin !== undefined ? opts.origin : opts.transformOrigin;
  try {
    if (
      transform
      && typeof transform === 'object'
      && !Array.isArray(transform)
      && !(typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(transform))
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
    return { rect, docMatrix: IDENTITY_DOC_MATRIX, scroll: opts.scroll };
  }
  const parseOpts = { ...opts, boxWidth: rect.width, boxHeight: rect.height };
  const matrix = normalizeTransformMatrix(matrixRaw, parseOpts);
  if (!matrix) return null;
  if (isIdentityNormalized6(matrix)) {
    return { rect, docMatrix: IDENTITY_DOC_MATRIX, scroll: opts.scroll };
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
export function localToDocumentPoint(box, transform, x, y, options = EMPTY_OPTIONS) {
  let px = x;
  let py = y;
  if (x && typeof x === 'object' && (y === undefined || (y !== null && typeof y === 'object'))) {
    px = x.x;
    py = x.y;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) return null;
  if (typeof py !== 'number' || !Number.isFinite(py)) return null;
  const params = boxTransformParams(box, transform, pointOptions(options, y));
  if (!params) return null;
  // docMatrix 恒为归一化 6 元组：直接内联仿射变换，免 transformPoint 的
  // 二次归一化与点对象往返；非有限结果收敛为 null 与原口径一致。
  const m = params.docMatrix;
  const docX = params.rect.x + px;
  const docY = params.rect.y + py;
  const outX = m[0] * docX + m[2] * docY + m[4];
  const outY = m[1] * docX + m[3] * docY + m[5];
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZeroOut(outX), y: cleanZeroOut(outY) };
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
export function documentToLocalPoint(box, transform, x, y, options = EMPTY_OPTIONS) {
  let px = x;
  let py = y;
  if (x && typeof x === 'object' && (y === undefined || (y !== null && typeof y === 'object'))) {
    px = x.x;
    py = x.y;
  }
  if (typeof px !== 'number' || !Number.isFinite(px)) return null;
  if (typeof py !== 'number' || !Number.isFinite(py)) return null;
  const params = boxTransformParams(box, transform, pointOptions(options, y));
  if (!params) return null;
  // docMatrix 恒为归一化 6 元组：内联求逆后直接变换（与 inverseTransformPoint
  // 同口径：行列式 |det| <= EPSILON 视为奇异返回 null），免中间点对象与二次归一化。
  const m = params.docMatrix;
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) <= TRANSFORM_DETERMINANT_EPSILON) return null;
  const invX = (m[3] * px - m[2] * py + (m[2] * m[5] - m[3] * m[4])) / det;
  const invY = (-m[1] * px + m[0] * py + (m[1] * m[4] - m[0] * m[5])) / det;
  const outX = invX - params.rect.x;
  const outY = invY - params.rect.y;
  if (!Number.isFinite(outX) || !Number.isFinite(outY)) return null;
  return { x: cleanZeroOut(outX), y: cleanZeroOut(outY) };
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
export function localToScreenPoint(box, transform, x, y, options = EMPTY_OPTIONS) {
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
 * @param {number|{ origin?: any, transformOrigin?: any, scroll?: any }} [y]
 * @param {{ origin?: any, transformOrigin?: any, scroll?: any }} [options]
 * @returns {{x:number,y:number}|null}
 */
export function screenToLocalPoint(box, transform, x, y, options = EMPTY_OPTIONS) {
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
export function offsetPointOf(box, transform, point, options = EMPTY_OPTIONS) {
  if (!point || typeof point !== 'object') return null;
  const opts = options && typeof options === 'object' ? options : EMPTY_OPTIONS;
  const docPt = normalizeClientPoint(point, opts.scroll);
  if (!docPt) return null;
  return documentToLocalPoint(box, transform, docPt.x, docPt.y, opts);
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
  return parseCssTransformOrigin(raw, rect || { width: 0, height: 0 });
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
  return composeCssTransformMatrix(
    m,
    origin === undefined ? null : origin,
    rect || { x: 0, y: 0, width: 0, height: 0 },
  );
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
  if (matrix === null || matrix === undefined) {
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  const m = normalizeTransformMatrix(matrix);
  if (!m) return null;
  return transformCssRectAabb(r, m);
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
export function getHitRect(box, transform, options = EMPTY_OPTIONS) {
  const rect = normalizeRect(box);
  if (!rect) return null;
  if (transform === null || transform === undefined) return copyRect(rect);
  if (typeof transform === 'string' && transform.trim().toLowerCase() === 'none') return copyRect(rect);
  const opts = options && typeof options === 'object' ? options : EMPTY_OPTIONS;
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
    && !Array.isArray(transform)
    && !(typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(transform))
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

/**
 * 从侧表（`sideTables.transform` / `sideTables.transforms`：数组、TypedArray、Map、普通对象或 `(ref)=>value` 函数）
 * 解析 transform 句柄；`ref` 也可直接是矩阵数组/矩阵对象（与 render-plan `resolveSideRef` 一致）。
 * @param {any} sideTables
 * @param {any} ref
 * @param {object} [options]
 * @returns {number[]|null}
 */
export function resolveTransformRef(sideTables, ref, options = {}) {
  return resolveCssTransformRef(sideTables, ref, options);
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
  return readCssStyleTransform(style, sideTables, options);
}
