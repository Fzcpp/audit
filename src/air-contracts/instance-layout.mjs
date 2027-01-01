/**
 * WebGL2 实例化批顶点属性契约（interleaved Float32Array）。
 *
 * - 静态单位 quad 顶点属性：location 0（`aQuadPos` vec2，divisor 0，位置单位 0..1）。
 * - 实例属性 location 1..11（divisor 1），每项 vec4（4 floats），INSTANCE_STRIDE_FLOATS = 44（176B/实例）。
 * - 3D 与 UI 共用同一个 WebGL2 context、一张屏幕 canvas 先后绘制；严禁 WebGL1 / Canvas2D / DOM 渲染回退。
 *
 * M1492 椭圆圆角契约：
 * - `aRadius`（loc=4）携带四角水平椭圆半径 [rxTL, rxTR, rxBR, rxBL]（CSS px）；
 * - `aRadiusY`（loc=11）携带对应四角垂直椭圆半径 [ryTL, ryTR, ryBR, ryBL]（CSS px）；
 * - 圆角（rx == ry）实例只写 aRadius 时由 writeInstance / batch 镜像补出等价 aRadiusY，
 *   既有仅给 aRadius 的调用方语义不变（仍是圆）；椭圆角必须同时给两个 vec4（或 8 长度交错数组）。
 *
 * `aParams`（loc=6）四分量约定：[kind, texOrAtlasPage, auxHandle, flags]
 *   - kind：RENDER_KIND 枚举值（精确小整数 float）；
 *   - texOrAtlasPage：纹理页 / 字形图集页索引（精确非负整数 float）；
 *   - auxHandle：附加参数侧表句柄索引，存精确非负整数 float，`-1` 表示无；
 *   - flags：渲染实例位标志（精确非负整数 float）。
 * 上传与绘制要求：shader 输出前对颜色做预乘（premultiplied alpha）混合；`aColor` 输入为非预乘 RGBA 0..1；
 * `aClipRect` 为屏幕 px，w < 0 表示不裁剪。
 *
 * RenderPlan / Renderer 批量约定（JSDoc 契约）：
 * - RenderPlan 产出按 CSS 层叠绘制顺序排列的实例序列（Float32Array 或等价可直传 bufferSubData 的连续视图）
 *   + 纹理页绑定表 + 裁剪/scissor 状态切换标记；3D 场景实例与 UI 实例在同一 WebGL2 context 按帧序先后提交。
 * - Renderer 在**不打乱层叠顺序**的前提下合并连续同 shader / 同纹理页 / 同裁剪状态的实例为最少 drawCalls，
 *   并如实统计 `lastFrame` 指标（`instanceCount`、`drawCalls`、`textureUploads`、`uploadMs`、`drawMs` 等；
 *   未采样的耗时项写 `null`，不得伪造 `0`）。
 */

export const INSTANCE_STRIDE_FLOATS = 44;
export const INSTANCE_STRIDE_BYTES = 176;

export const QUAD_ATTRIB = Object.freeze({
  name: 'aQuadPos',
  location: 0,
  offsetFloats: 0,
  size: 2,
  divisor: 0,
});

export const INSTANCE_ATTRIBS = Object.freeze([
  Object.freeze({ name: 'aPosSize', location: 1, offsetFloats: 0, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aMatLoc1', location: 2, offsetFloats: 4, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aMatLoc2', location: 3, offsetFloats: 8, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aRadius', location: 4, offsetFloats: 12, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aColor', location: 5, offsetFloats: 16, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aParams', location: 6, offsetFloats: 20, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aExtra', location: 7, offsetFloats: 24, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aBorderColor', location: 8, offsetFloats: 28, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aClipRect', location: 9, offsetFloats: 32, size: 4, divisor: 1 }),
  Object.freeze({ name: 'aUVRect', location: 10, offsetFloats: 36, size: 4, divisor: 1 }),
  // M1492: per-corner vertical ellipse radii [ryTL, ryTR, ryBR, ryBL] paired
  // with aRadius's horizontal radii; circular instances mirror aRadius.
  Object.freeze({ name: 'aRadiusY', location: 11, offsetFloats: 40, size: 4, divisor: 1 }),
]);

export const RENDER_KIND = Object.freeze({
  BOX: 1,
  LINEAR_GRAD: 2,
  RADIAL_GRAD: 3,
  TEXTURE_QUAD: 4,
  GLYPH: 5,
  ART_TEXT_QUAD: 6,
  SVG_QUAD: 7,
  BACKDROP_BLUR: 8,
  LAYER_QUAD: 9,
});

/**
 * 纯函数：把实例字段按契约写入 `target`（Float32Array 或共享 buffer 视图）的第 `instanceIndex` 个实例槽。
 * 便捷辅助，不做隐式裁剪；调用方保证索引合法。
 */
export function writeInstance(target, instanceIndex, fields) {
  // Unrolled per-attrib writes (M45): INSTANCE_ATTRIBS offsets are the
  // frozen stride-44 layout above (0,4,...,40); spelling them out avoids
  // the attrib-loop + dynamic `fields[name]` lookup on the per-instance
  // render hot path. Semantics are unchanged: falsy fields are skipped,
  // each component is `Number(v) || 0` (numeric fast path skips the
  // `Number()` call when the component is already a number), and M1492
  // aRadius-only callers mirror the horizontal radii into the aRadiusY slot.
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  let v;
  v = fields.aPosSize;
  if (v) { target[base] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 1] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 2] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 3] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aMatLoc1;
  if (v) { target[base + 4] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 5] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 6] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 7] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aMatLoc2;
  if (v) { target[base + 8] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 9] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 10] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 11] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aRadius;
  if (v) { target[base + 12] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 13] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 14] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 15] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aColor;
  if (v) { target[base + 16] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 17] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 18] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 19] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aParams;
  if (v) { target[base + 20] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 21] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 22] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 23] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aExtra;
  if (v) { target[base + 24] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 25] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 26] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 27] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aBorderColor;
  if (v) { target[base + 28] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 29] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 30] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 31] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aClipRect;
  if (v) { target[base + 32] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 33] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 34] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 35] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aUVRect;
  if (v) { target[base + 36] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 37] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 38] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 39] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  v = fields.aRadiusY || fields.aRadius;
  if (v) { target[base + 40] = (typeof v[0] === 'number' ? (v[0] || 0) : (Number(v[0]) || 0)); target[base + 41] = (typeof v[1] === 'number' ? (v[1] || 0) : (Number(v[1]) || 0)); target[base + 42] = (typeof v[2] === 'number' ? (v[2] || 0) : (Number(v[2]) || 0)); target[base + 43] = (typeof v[3] === 'number' ? (v[3] || 0) : (Number(v[3]) || 0)); }
  return target;
}
