/**
 * air-render GLSL ES 3.00 着色器与实例字段语义说明（WebGL2-only，预乘 alpha 输出）。
 *
 * 顶点布局（严格来自 air-contracts/instance-layout.mjs）：
 * - aQuadPos (loc 0, vec2, divisor 0)：单位 quad，取值 0..1。
 * - aPosSize (loc 1)：实例矩形 [x, y, w, h]，逻辑 CSS px（左上角 + 宽高）。
 * - aMatLoc1 (loc 2)：2D 仿射线性部分 [a, b, c, d]。
 * - aMatLoc2 (loc 3)：[tx, ty, originX, originY]；tx/ty 为 CSS px 平移，originX/originY 为
 *   相对盒左上角的局部变换原点（CSS px）。screen = pos.xy + origin + M*(local - origin) + t。
 * - aRadius (loc 4)：[rxTL, rxTR, rxBR, rxBL] 四角椭圆圆角的水平半径（CSS px）。
 * - aRadiusY (loc 11)：[ryTL, ryTR, ryBR, ryBL] 四角椭圆圆角的垂直半径（CSS px）。
 *   M1492：render-plan 在 plan 期按 CSS 全局角重叠缩放因子 f 对八个半径统一缩放，
 *   圆形圆角 rx == ry 时两个 vec4 相同；SDF 在局部像素坐标（vLocalPx，y 向下）求值，
 *   随 world 变换（旋转/缩放）整体旋转缩放。仅为兼容只写 aRadius 的调用方，
 *   aRadiusY 缺省时按 aRadius 镜像（仍是圆）。
 * - aColor (loc 5)：非预乘 RGBA 0..1。BOX 为填充色，纹理/字形/SVG/图层类为 tint 乘色，
 *   outer/inset shadow 模式下为阴影颜色；渐变颜色与 alpha 完全来自 gradTable stops。
 * - aParams (loc 6)：契约固定 [kind, texOrAtlasPage, auxHandle, flags]。
 * - aExtra (loc 7)：按模式复用（见 EXTRA_SLOTS）：
 *     BOX 普通：[borderWidth, borderPattern, 0, 0]。borderPattern 取 EXTRA_SLOTS.borderPattern=1，
 *       与 BORDER_STYLE 枚举同值（0=实边/none，2=dashed，3=dotted；M1391）。只有虚线/点线
 *       可见边框写非零，实边/无边框保持 [borderWidth, 0, 0, 0] 逐字节不变。render-plan 在
 *       非 solid 边框 item 上同时写 `borderStyle` 与显式 `aExtra` 四元组：batch.mjs 的 BOX
 *       通用路径会把 `extra` 重置为 [borderWidth, 0, 0, 0]，而显式 `aExtra` 路径原样保留，
 *       因此 renderer repack 不丢样式，也无需新增 flag 位（KNOWN_MASK 维持 0x7ff）。片元
 *       BOX 分支按 vExtra.y（= aExtra[1]）走 borderPerimeterS + borderDashCoverage 周期
 *       遮罩：dashed 的 dash=gap=2×borderWidth、dotted 的 dash=gap=borderWidth（CSS px，
 *       周期分别 4w/2w，1–2px 边框周期 4–8px）；周期由 borderW 推导且下限 0.0001，既不
 *       额外占槽也不除零。实边走原 combineFillAndBorder 路径，数值不变。非均匀虚线/点线
 *       （M1391 rework，rev r1 P2）：per-side 宽度改挂空闲的 BOX `aUVRect` 槽
 *       （[top,right,bottom,left] CSS px，均匀虚线写 [0,0,0,0] sentinel），且 plan item
 *       不再携带 `borderWidths`，batch.mjs 逐边分解因此不触发、走统一 shader 路径：
 *       BOX 分支按全盒弧长 borderPerimeterS 取遮罩，但某侧宽度为 0 时该侧不画、
 *       dash 周期用该侧自身宽度。实边非均匀仍走 batch.mjs 条带分解（逐字节不变）。
 *       M996 非均匀逐边边框
 *       （border-top:1px、其余 0 等）不在 shader 内展开：打包层
 *       （batch.mjs expandPerSideBorderSpecs）在写入前把逐边宽度分解为
 *       去描边填充副本（宽度 0）+ 每条非零边一条纯填充条带 BOX 实例，
 *       条带 aColor 直接取 borderColor、aExtra[0] = 0（borderWidth = 0，
 *       走下方 combineFillAndBorder 的纯填充早退分支，不开四边 ring，
 *       避免条带厚度等于环宽时内 SDF 塌缩到条带中线），四角互不重叠
 *       从而无 alpha 双混合。匀边走旧单实例快速路径，步长与槽位不变。
 *     OUTER_SHADOW / INSET_SHADOW（由 flags 位触发，kind 通常取 BOX）：
 *       [blur, spread, offsetX, offsetY]（单位均为 CSS px；阴影色取 aColor）。
 *       M1510：sigma = blur * 0.5，覆盖度改为真二维高斯卷积
 *       （roundedBoxGaussianCoverage：水平切片 erfc 闭式积分 + 固定 12 点
 *       Gauss-Legendre 纵积分，纵轴截断 ±4σ；sigma <= 0.05 保留 boxCoverage
 *       锐利路径）。旧 1D SDF 半平面尾只对无限大半平面精确，有限尺寸/圆角/
 *       大模糊会严重过亮；外阴影仍乘 (1 - interior) 裁掉边框盒内，内阴影为
 *       (1 - 空腔覆盖度) * insideCov。
 *     LINEAR_GRAD：[angleDeg, stopBase, stopCount, borderWidth]
 *       angleDeg 为 CSS 角度（0deg 向上、90deg 向右、180deg 向下）；stopBase/stopCount 为
 *       gradTable 中的 stop 索引与数量；borderWidth 可选描边宽度（CSS px）。
 *     RADIAL_GRAD：[rx, ry, centerX, centerY]（rx/ry 为椭圆半径 CSS px，rx != ry 时等值线为真椭圆；
 *       centerX/centerY 为相对盒中心的偏移 CSS px，片段先换算到盒左上角帧再减去 half+center）；
 *       其 stopBase 存 aUVRect.x、stopCount 存 aUVRect.y。
 *     CONIC_GRAD（M900，kind=CONTRACT_KIND.CONIC_GRAD=10）：[fromAngleDeg, centerX, centerY, borderWidth]
 *       fromAngleDeg 为 CSS conic-gradient 的 `from` 角（度，0deg 向上、顺时针为正，
 *       与 LINEAR_GRAD angleDeg 同口径）；centerX/centerY 为渐变中心相对盒左上角的偏移
 *       CSS px；borderWidth 可选描边宽度（CSS px），与 LINEAR_GRAD 同走
 *       combineFillAndBorder 环。其 stopBase 存 aUVRect.x、stopCount 存 aUVRect.y
 *       （与 RADIAL_GRAD 同槽）。片元 t = fract(atan(rel.x, -rel.y)/2π − from/360)，
 *       其中 rel 为片元相对中心的 CSS px 偏移，故 t 恒在 [0,1) 环绕——CSS conic
 *       本身即环向取模，GRADIENT_REPEAT 位对本 kind 为 no-op（打包层仍可置位供
 *       调色板语义统一）。
 *     纹理类：保留未用。
 * - aBorderColor (loc 8)：非预乘 RGBA 描边色（用于 BOX / LINEAR_GRAD border ring）。
 * - aClipRect (loc 9)：[x, y, w, h] 屏幕逻辑 CSS px；宽 w（第 3 分量）< 0 表示不裁剪
 *   （第 4 分量 < 0 同样视为禁用哨兵）；启用时矩形外片元直接 discard。
 * - aUVRect (loc 10)：纹理 UV 范围 [u0, v0, u1, v1]（RADIAL_GRAD 例外见上）。
 *
 * gradTable（注入的 1D 数据纹理，以 height=1 的 TEXTURE_2D RGBA32F 实现，NEAREST）：
 * - 采样器 uGradTable 绑定在纹理单元 TEXTURE_UNIT_GRAD（1），主纹理 uTexture 在 TEXTURE_UNIT_MAIN（0）。
 * - 每个 stop 占连续 2 个 texel（8 个 float，非预乘存储）：
 *     texel (2*s, 0)   = [r, g, b, a]（非预乘 RGBA 0..1）
 *     texel (2*s + 1,0)= [pos, 0, 0, 0]（归一化位置 0..1）
 *   stopBase 为 stop 序号 s（不是 texel 序号）；shader 内用 texelFetch 精确读取并在预乘空间插值。
 * - 单个渐变实例最多读取 MAX_STOPS（64）个 stops。
 *
 * Uniforms：uViewport (vec2，逻辑 CSS px 视口宽高)、uDpr (float，设备像素比)、
 * uTexture (sampler2D)、uGradTable (sampler2D)、uShadowNodeCount (int，仅在 (0, SHADOW_GL_NODES] 内取值时才
 * 收缩高斯阴影积分节点数，其它值/未赋值回落 SHADOW_GL_NODES；M829 用来导出非恒定循环上界，规避 ANGLE D3D11
 * 对 12 节点循环的静态展开)。全部片元分支统一输出预乘 alpha，配合
 * blendFunc(ONE, ONE_MINUS_SRC_ALPHA) 使用。
 *
 * aParams.w 标志位（INSTANCE_FLAGS，仅使用低 8 位 0..7，高位保留给扩展）：
 *   bit0 (1)  OUTER_SHADOW   外阴影：aExtra=[blur, spread, offsetX, offsetY]，矩形为未外扩元素盒。
 *   bit1 (2)  INSET_SHADOW   内阴影：aExtra 同上，矩形为未外扩元素盒。
 *   bit2 (4)  ALPHA_FROM_R   任意纹理类按 R8 覆盖度采样：texel 取 vec4(1,1,1,texel.r)。
 *   bit3 (8)  GRADIENT_REPEAT 渐变 t 使用 fract 重复而非 clamp。
 *   bit4 (16) UV_FLIP_Y      纹理 UV 垂直翻转。
 *   bit5 (32) GLYPH_RGBA     GLYPH 使用 RGBA 纹理；未设置时 GLYPH 默认按 R8 取 .r 作为覆盖度
 *                            （M514 air-font R8 图集约定）。TEXTURE_QUAD 仍走普通 RGBA 采样。
 *   bit6 (64) GLYPH_STROKE   `-webkit-text-stroke` 字形描边（M613；M668 轮廓带修正；M712 软边收紧）：仅 GLYPH 类生效；
 *                            aExtra = [strokeWidthPx, sdfRadiusPx, 0, 0]（CSS px），
 *                            aBorderColor 为描边色（非预乘 RGBA），aColor 仍为填充 tint。
 *                            图集单元是覆盖度图而非 SDF：片元以 tapR 半径 8 邻域采样覆盖度
 *                            并取反余弦还原局部有符号距离估计 dist，strokeCov 取等值轮廓两侧
 *                            总宽 strokeW 的带状覆盖，不随 texel.a 单调常亮。后者软边自 M712 起
 *                            钳到 [0.5, 1.0] 设备像素（旧式以默认 sdfRadius=1.5 展开的 1.5px 线性坡
 *                            让 1.6px 描边在带内大部区域只剩约六成 alpha，读作偏细/偏淡）；
 *                            fillCov 取 texel 原始覆盖度（与无描边路径逐像素一致，平面 R8 覆盖图
 *                            内层 a=1 时 fillCov=1 不透光）。输出 = stroke 色 * strokeCov 与填充色 *
 *                            fillCov 的预乘合成（描边在下、填充在上）；color 透明（a=0）时内部与
 *                            远处空白 strokeCov=0 被 discard，只画空心描边，不铺灰底。非 GLYPH 忽略本位。
 *   bit9 (512) OUTLINE       CSS outline 空心带（M852，M836 G9；M1435 非 solid 样式）：仅纯描边实例
 *                            生效（kind 取 BOX，rect/radius 为元素边框盒，填充色即描边色）。
 *                            打包约定（batch.mjs createInstanceFields 的 role='outline' 实例）：
 *                            aExtra = [outlineWidthPx, outlineOffsetPx, outlineStyleCode, 0]（CSS px；
 *                            offset 可负，向内收；outlineStyleCode 取 OUTLINE_STYLE：0=solid，
 *                            2=dashed，3=dotted，4=double，5=groove，6=ridge，7=inset，8=outset，
 *                            其中 2/3 与 M1391 BORDER_PATTERN 同值；solid 恒为 0 保持逐字节不变），
 *                            aColor 为描边色（非预乘 RGBA），aRadius 为元素圆角。片元以同一
 *                            sdRoundedBox 算外缘（盒 + offset + width）与内缘（盒 + offset）两条
 *                            SDF 带的覆盖差，只画环带、不铺内部。非 solid 样式：
 *                            dashed/dotted 在**外缘盒**圆弧弧长上复用 borderPerimeterS /
 *                            borderDashCoverage（dash=gap=2w / dash=gap=w，与 M1391 边框口径一致，
 *                            周期从外缘盒左上角起算，圆角连续无断点）；double 在外缘/内缘 SDF 间
 *                            解析取两条宽 width/3 的实线带（外带 dOuter∈[-w/3,0]、内带
 *                            dInner∈[0,w/3]），中间 width/3 透明缝；groove/ridge/inset/outset 按
 *                            盒四象限/对角分界做双色明暗（groove/inset 上/左暗、下/右亮；
 *                            ridge/outset 相反；暗色 = color*0.5，亮色 = mix(color, white, 0.35)）。
 *                            顶点着色器按 max(width + offset, 0) + 1 外扩 quad（负 offset
 *                            不外扩）。阴影分支优先于本位（同置时走阴影，本位须由打包对账
 *                            清除）；none/hidden/auto 仍在打包层声明不绘制（auto 取决于平台焦点环，
 *                            不在本模型内）。
 *   bit10 (1024) FORM_CONTROL  原生表单控件原语（M873，M836 G16/G23）：仅纯控件实例生效
 *                            （kind 取 BOX，rect 为控件盒）。打包约定（batch.mjs
 *                            createInstanceFields 的 formControl 声明）：aExtra =
 *                            [mode, slot1, slot2, slot3]（CSS px/无量纲，见 EXTRA_SLOTS）：
 *                            mode 0=range track（slot1=fraction 0..1，aColor 为轨道基色、
 *                            aBorderColor 为已填充段色即 accent 色）、1=range thumb
 *                            （slot3=borderWidthPx，aBorderColor 为拇指描边色，靠 aRadius
 *                            画圆 pill/circle）、2=checkbox（slot1=checked、slot2=
 *                            indeterminate，aColor 为盒底色、aBorderColor 为勾/横杠色）、
 *                            3=radio（slot1=checked、slot2=dotScale 0..1，aBorderColor
 *                            为中心点色）。片元按边框盒 SDF（radio 按圆 SDF）与标记 SDF
 *                            合成；未填充/未勾选段只画底色。焦点环不走本位，用 OUTLINE
 *                            位空心带（offset 正值环在控件外）。阴影分支优先于本位（同置
 *                            时走阴影，本位须由打包对账清除）；顶点不外扩 quad（track/thumb
 *                            矩形即实例矩形，焦点环由 OUTLINE 实例外扩）。
 *   bit8 (256) GLYPH_GRADIENT_FILL 渐变透字填充（M820，background-clip:text）：仅 GLYPH 类生效；
 *                            填充色不再取 aColor tint，而是按片元布局坐标在元素框内求渐变。
 *                            打包约定（batch.mjs createInstanceFields）：aColor 复用为
 *                            [gradCenterX, gradCenterY, angleDeg|radialRx, gradLen|radialRy]
 *                            （线性：中心为元素框中心 CSS px、gradLen 为渐变线长；径向：
 *                            中心为绝对中心 CSS px、rx/ry 为椭圆半径 CSS px），
 *                            aRadius 复用为 [stopBase, stopCount, mode(0 线性/1 径向), 0]
 *                            （本模式下 aRadius 不作圆角，covOuter 按零圆角计算）。
 *                            GRADIENT_REPEAT 位同理控制 t 的 fract/clamp。描边与渐变填充
 *                            可同置：描边仍占 aExtra/aBorderColor，填充在描边分支改取渐变色。
 *   bit7 (128) CLIP_PATH    具体 clip-path 形状裁剪（M788）：aParams.z（auxHandle）为 clip 数据
 *                            纹理行槽，形状在 uClipTable（TEXTURE_UNIT_CLIP=2）中按
 *                            CLIP_TABLE_LAYOUT 布局；片元在全部 kind/阴影分支发射前以
 *                            clipShapeCoverage 乘覆盖（界外 discard）。形状几何为布局帧
 *                            CSS px（顶点着色器以 uClipScroll 把屏幕坐标换回布局帧），
 *                            与 aClipRect 的屏幕帧矩形裁剪同时生效（取交集）。
 * 注意：style-contract 的 STYLE_U32.FLAGS 是通用 u32 位掩码，消费者不得把原始 style flags 直接写进
 * aParams.w（位 0/1 会与阴影标志冲突）；请使用 createInstanceFields({ shadow, flags })、
 * resolveShadowEncoding 或 sanitizeInstanceFlags 生成标志。
 */

import {
  QUAD_ATTRIB,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../air-contracts/instance-layout.mjs';

export const TEXTURE_UNIT_MAIN = 0;
export const TEXTURE_UNIT_GRAD = 1;
export const TEXTURE_UNIT_CLIP = 2;

// M900: the frozen contract (air-contracts/instance-layout.mjs) enumerates
// RENDER_KIND.BOX..LAYER_QUAD (1..9) without a conic entry, and this mission's
// scope is air-render/** only. The conic paint primitive therefore claims the
// next free integer (10) here and re-exports it as CONTRACT_KIND below, so the
// shader, the packer and the renderer agree on one value without editing the
// frozen contract file. When the contract owner adopts a conic kind, it should
// adopt 10 (or remap this constant in one place) — see batch.mjs header.
export const CONIC_GRAD_KIND = 10;

export const CONTRACT_KIND = Object.freeze({
  ...RENDER_KIND,
  CONIC_GRAD: CONIC_GRAD_KIND,
});

export const INSTANCE_FLAGS = Object.freeze({
  NONE: 0,
  OUTER_SHADOW: 1,
  INSET_SHADOW: 2,
  ALPHA_FROM_R: 4,
  GRADIENT_REPEAT: 8,
  UV_FLIP_Y: 16,
  GLYPH_RGBA: 32,
  GLYPH_STROKE: 64,
  CLIP_PATH: 128,
  // M820: gradient-through-glyph fill (background-clip:text). Bit 8 keeps the
  // low-8-bit range used by M788 so older masks/tests still describe bits 0..7;
  // INSTANCE_FLAGS_KNOWN_MASK below widened to 0x1ff.
  GLYPH_GRADIENT_FILL: 256,
  // M852 (M836 G9): CSS outline hollow band. Bit 9 widens the known mask to
  // 0x3ff; pure outline instances pack as BOX kind with aExtra
  // [outlineWidthPx, outlineOffsetPx, 0, 0] and the outline color in aColor.
  OUTLINE: 512,
  // M873 (M836 G16/G23): native form-control primitives (range track/thumb,
  // checkbox check/bar, radio dot). Bit 10 widens the known mask to 0x7ff;
  // pure control instances pack as BOX kind — mode slots live in aExtra:
  // track [0, fraction, 0, 0], thumb [1, 0, 0, borderWidthPx],
  // checkbox [2, checked, indeterminate, 0], radio [3, checked, dotScale, 0].
  FORM_CONTROL: 1024,
});

export const INSTANCE_FLAGS_KNOWN_MASK = 0x7ff;

// M1391: BOX border pattern codes packed in aExtra[EXTRA_SLOTS.borderPattern]
// (vExtra.y in MAIN_FRAGMENT_SHADER). Same numeric values as BORDER_STYLE in
// air-contracts/style-contract.mjs; kept here as a local table so the shader
// module stays independent of the style contract import direction.
export const BORDER_PATTERN = Object.freeze({
  NONE: 0,
  SOLID: 1,
  DASHED: 2,
  DOTTED: 3,
});

// M1435: OUTLINE style code packed in aExtra[EXTRA_SLOTS.outlineStyle]
// (vExtra.z in MAIN_FRAGMENT_SHADER). DASHED/DOTTED deliberately reuse the
// M1391 BORDER_PATTERN numeric values so the fragment branch feeds vExtra.z
// straight into borderDashCoverage(); SOLID=0 keeps every solid outline
// instance byte-identical to the M852 packing [width, offset, 0, 0].
export const OUTLINE_STYLE = Object.freeze({
  SOLID: 0,
  DASHED: 2,
  DOTTED: 3,
  DOUBLE: 4,
  GROOVE: 5,
  RIDGE: 6,
  INSET: 7,
  OUTSET: 8,
});

// M1473: clip-path polygon domain ceiling. The upstream contracts accept
// polygon clip-path shapes up to 4,096 points (air-contracts/side-records.mjs
// MAX_CLIP_POLYGON_POINTS = 4096, air-assembly/clip-path.mjs
// MAX_RESOLVED_CLIP_POINTS = 4096), and the GPU clip table no longer caps
// polygons at 64 points. This constant is the hard domain ceiling and the
// shader's point-count clamp (`n = min(pointCount, MAX_CLIP_POINTS)`): polygons
// with 3..MAX_CLIP_POLYGON_POINTS
// vertices are packed in full into a dynamically sized table row, while
// polygons above the ceiling fail fast at clip normalization (RangeError with
// code CLIP_POLYGON_POINTS_EXCEEDED) instead of being dropped to unclipped
// paint.
export const MAX_CLIP_POLYGON_POINTS = 4096;

// M1473: minimum polygon row-width capacity bucket, in points. Table rows
// grow in power-of-two point buckets (64, 128, 256, 512, 1024, 2048, 4096)
// and never shrink; the 64-point base bucket keeps the legacy 129-texel row
// width (CLIP_TABLE_WIDTH) for every table whose polygons have <= 64 points.
export const DEFAULT_CLIP_POLYGON_CAPACITY = 64;

// Data-texture layout for the concrete clip shapes (RGBA32F, NEAREST):
// - one row per shape slot; row `slot` holds the shape's parameters.
// - texel (0, slot) = [kind, fillRule, pointCount, 0] (kind: CLIP_SHAPE_KIND)
// - polygon: texel (1 + 2i, slot) = [x, y, 0, 0] (vertex i); the paired
//   texel (2 + 2i, slot) is reserved (zeroed). Signed distance and the
//   winding / even-odd verdict are computed per fragment in the shader
//   (mirroring air-composite blur.mjs), CSS px in the layout frame.
//   M1473: the row width in texels is dynamic. clipTableWidthTexelsForMaxPoints
//   returns TEXELS_PER_HEADER + POLYGON_TEXELS_PER_POINT * capacityPoints where
//   capacityPoints is the smallest power-of-two bucket >= max(maxPoints, 64)
//   (64 -> 129, 128 -> 257, 256 -> 513, 512 -> 1025, 1024 -> 2049,
//   2048 -> 4097, 4096 -> 8193 texels). The shader address for vertex i stays
//   texel (1 + 2i, slot): the 2D texture's y axis is the slot row, so widening
//   a row never shifts other slots. batch.mjs ClipShapeTableBuilder re-lays
//   out every populated row when the bucket grows and bumps the table version
//   so the uploader refreshes/recreates the RGBA32F texture with the new width.
// - inset:   texel (1, slot) = [x, y, w, h], texel (2, slot) =
//   [rhTL, rhTR, rhBR, rhBL] (horizontal radii, CSS px), texel (3, slot) =
//   [rvTL, rvTR, rvBR, rvBL] (vertical radii).
// - circle:  texel (1, slot) = [centerX, centerY, radius, 0]
// - ellipse: texel (1, slot) = [centerX, centerY, radiusX, radiusY]
export const CLIP_SHAPE_KIND = Object.freeze({
  NONE: 0,
  POLYGON: 1,
  INSET: 2,
  CIRCLE: 3,
  ELLIPSE: 4,
});

export const CLIP_FILL_RULE = Object.freeze({
  NONZERO: 0,
  EVENODD: 1,
});

export const CLIP_TABLE_LAYOUT = Object.freeze({
  TEXELS_PER_HEADER: 1,
  FLOATS_PER_TEXEL: 4,
  // 2 texels per polygon vertex: the vertex texel plus a reserved zero texel.
  POLYGON_TEXELS_PER_POINT: 2,
  // M1473: minimum/default polygon row-width capacity, in points; a table
  // starts at this bucket and grows in power-of-two steps up to
  // MAX_CLIP_POLYGON_POINTS.
  DEFAULT_POLYGON_CAPACITY: DEFAULT_CLIP_POLYGON_CAPACITY,
  MAX_POLYGON_POINTS: MAX_CLIP_POLYGON_POINTS,
  INSET_TEXELS: 4,
  UNIFORM_TEXELS_PER_SHAPE: 2,
  INTERNAL_FORMAT: 'RGBA32F',
});

// M1473: row width in RGBA32F texels for a polygon table whose capacity is
// the power-of-two bucket >= maxPoints (minimum DEFAULT_CLIP_POLYGON_CAPACITY,
// maximum MAX_CLIP_POLYGON_POINTS). Non-finite, negative or above-domain
// values throw RangeError: the domain ceiling is explicit, never clamped.
const CLIP_TABLE_WIDTH_BUCKETS = Object.freeze((() => {
  const texelsPerPoint = CLIP_TABLE_LAYOUT.POLYGON_TEXELS_PER_POINT;
  const headerTexels = CLIP_TABLE_LAYOUT.TEXELS_PER_HEADER;
  const out = [];
  for (let capacity = DEFAULT_CLIP_POLYGON_CAPACITY; capacity < MAX_CLIP_POLYGON_POINTS; capacity *= 2) {
    out.push(headerTexels + texelsPerPoint * capacity);
  }
  out.push(headerTexels + texelsPerPoint * MAX_CLIP_POLYGON_POINTS);
  return out;
})());

export function clipTableWidthTexelsForMaxPoints(maxPoints) {
  const n = Math.ceil(Number(maxPoints));
  if (!Number.isFinite(n) || n < 0 || n > MAX_CLIP_POLYGON_POINTS) {
    throw new RangeError(
      `clipTableWidthTexelsForMaxPoints: maxPoints ${String(maxPoints)} must be finite and within 0..${MAX_CLIP_POLYGON_POINTS}`,
    );
  }
  if (n <= 64) return CLIP_TABLE_WIDTH_BUCKETS[0];
  if (n <= 128) return CLIP_TABLE_WIDTH_BUCKETS[1];
  if (n <= 256) return CLIP_TABLE_WIDTH_BUCKETS[2];
  if (n <= 512) return CLIP_TABLE_WIDTH_BUCKETS[3];
  if (n <= 1024) return CLIP_TABLE_WIDTH_BUCKETS[4];
  if (n <= 2048) return CLIP_TABLE_WIDTH_BUCKETS[5];
  return CLIP_TABLE_WIDTH_BUCKETS[6];
}

// Base/minimum clip table row width: 1 header texel + 2 texels/point * 64
// default capacity = 129. Kept as an exported constant for the default
// (<= 64 point) renderer seed texture and raw-descriptor fallbacks; dynamic
// tables report their actual row width on the descriptor (`width`).
export const CLIP_TABLE_WIDTH = CLIP_TABLE_WIDTH_BUCKETS[0];

export const GRADIENT_TABLE_LAYOUT = Object.freeze({
  TEXELS_PER_STOP: 2,
  FLOATS_PER_STOP: 8,
  MAX_STOPS: 64,
  INTERNAL_FORMAT: 'RGBA32F',
});

export const EXTRA_SLOTS = Object.freeze({
  outlineWidth: 0,
  outlineOffset: 1,
  // M1435: OUTLINE style code (OUTLINE_STYLE: 0 solid, 2 dashed, 3 dotted,
  // 4 double, 5 groove, 6 ridge, 7 inset, 8 outset). GLSL reads vExtra.z.
  outlineStyle: 2,
  borderWidth: 0,
  // M1391: BOX border style code (0 solid/none, 2 dashed, 3 dotted). GLSL
  // reads vExtra.y = aExtra[1]; render-plan packs the same slot.
  borderPattern: 1,
  // M1391 rework: non-uniform dashed/dotted per-side widths do NOT live in
  // aExtra (no free aExtra slot on BOX) — render-plan packs them into the
  // idle BOX aUVRect attribute ([top, right, bottom, left] CSS px; uniform
  // dashed packs the [0, 0, 0, 0] sentinel). GLSL reads vUVRect in the BOX
  // branch only when borderPattern is dashed/dotted.
  shadowBlur: 0,
  shadowSpread: 1,
  shadowOffsetX: 2,
  shadowOffsetY: 3,
  linearAngle: 0,
  linearStopBase: 1,
  linearStopCount: 2,
  linearBorderWidth: 3,
  radialRx: 0,
  radialRy: 1,
  radialCenterX: 2,
  radialCenterY: 3,
  radialStopBaseInUV: 0,
  radialStopCountInUV: 1,
  // M873 form-control modes (aExtra slots, per-mode meaning in shaders header).
  formControlMode: 0,
  formControlFraction: 1,
  formControlChecked: 1,
  formControlIndeterminate: 2,
  formControlDotScale: 2,
  formControlBorderWidth: 3,
  // M900 conic: aExtra = [fromAngleDeg, centerOffsetX, centerOffsetY,
  // borderWidth]; stopBase/stopCount reuse the aUVRect[0..1] slots like radial.
  conicFromAngle: 0,
  conicCenterX: 1,
  conicCenterY: 2,
  conicBorderWidth: 3,
  conicStopBaseInUV: 0,
  conicStopCountInUV: 1,
});

// M1510: 12-point Gauss-Legendre nodes/weights on [-1, 1] for the true 2D
// rounded-box Gaussian convolution (roundedBoxGaussianCoverage). The GLSL
// fragment shader emits these exact literals into const arrays and the JS
// mirror below loops over the same arrays, so shader and CPU reference cannot
// drift apart silently.
export const SHADOW_GL_NODES = 12;
export const SHADOW_GL12_X = Object.freeze([
  0.9815606342467192, 0.9041172563704748, 0.7699026741943047,
  0.5873179542866175, 0.36783149899818018, 0.12523340851146894,
  -0.12523340851146894, -0.36783149899818018, -0.5873179542866175,
  -0.7699026741943047, -0.9041172563704748, -0.9815606342467192,
]);
export const SHADOW_GL12_W = Object.freeze([
  0.04717533638650846, 0.10693932599531818, 0.16007832854334633,
  0.20316742672306584, 0.23349253653835458, 0.24914704581340288,
  0.24914704581340288, 0.23349253653835458, 0.20316742672306584,
  0.16007832854334633, 0.10693932599531818, 0.04717533638650846,
]);

function glslVecType(size) {
  if (size === 2) return 'vec2';
  if (size === 3) return 'vec3';
  return 'vec4';
}

const ATTRIBUTE_DECLS = [
  `layout(location = ${QUAD_ATTRIB.location}) in ${glslVecType(QUAD_ATTRIB.size)} ${QUAD_ATTRIB.name};`,
  ...INSTANCE_ATTRIBS.map((a) => `layout(location = ${a.location}) in ${glslVecType(a.size)} ${a.name};`),
].join('\n');

export const MAIN_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'precision highp int;',
  ATTRIBUTE_DECLS,
  'uniform vec2 uViewport;',
  'uniform float uDpr;',
  'uniform vec2 uClipScroll;',
  'out vec2 vLocalPx;',
  'out vec2 vHalfSizePx;',
  'out vec2 vScreenPos;',
  'out vec2 vQuadUv;',
  'out vec2 vLayoutPx;',
  'flat out vec4 vSizePx;',
  'flat out vec4 vRadius;',
  'flat out vec4 vRadiusY;',
  'flat out vec4 vColor;',
  'flat out vec4 vParams;',
  'flat out vec4 vExtra;',
  'flat out vec4 vBorderColor;',
  'flat out vec4 vClipRect;',
  'flat out vec4 vUVRect;',
  'out vec2 vLayoutPos;',
  'flat out float vClipSlot;',
  'void main() {',
  '  int flags = int(aParams.w + 0.5);',
  '  vec2 size = aPosSize.zw;',
  '  vec2 halfSize = size * 0.5;',
  '  vec2 origin = aMatLoc2.zw;',
  '  float expand = 0.0;',
  `  if ((flags & ${INSTANCE_FLAGS.OUTER_SHADOW}) != 0) {`,
  '    expand = max(aExtra.x, 0.0) * 1.5 + abs(aExtra.y) + length(aExtra.zw) + 1.0;',
  '  } else if ((flags & ' + INSTANCE_FLAGS.OUTLINE + ') != 0) {',
  '    expand = max(aExtra.x + aExtra.y, 0.0) + 1.0;',
  '  }',
  '  vec2 localPoint = (aQuadPos - 0.5) * (size + vec2(2.0 * expand)) + halfSize;',
  '  vec2 rel = localPoint - origin;',
  '  vec2 affine = vec2(',
  '    aMatLoc1.x * rel.x + aMatLoc1.z * rel.y,',
  '    aMatLoc1.y * rel.x + aMatLoc1.w * rel.y',
  '  );',
  '  vec2 screenPos = aPosSize.xy + origin + affine + aMatLoc2.xy;',
  '  vec2 vp = max(uViewport, vec2(1.0));',
  '  gl_Position = vec4(screenPos.x / vp.x * 2.0 - 1.0, 1.0 - screenPos.y / vp.y * 2.0, 0.0, 1.0);',
  '  vLocalPx = (localPoint - halfSize) * uDpr;',
  '  vHalfSizePx = halfSize * uDpr;',
  '  vSizePx = vec4(size * uDpr, 0.0, 0.0);',
  '  vScreenPos = screenPos;',
  '  vLayoutPx = screenPos + uClipScroll;',
  '  vQuadUv = aQuadPos;',
  '  vRadius = aRadius;',
  '  vRadiusY = aRadiusY;',
  '  vColor = aColor;',
  '  vParams = aParams;',
  '  vExtra = aExtra;',
  '  vBorderColor = aBorderColor;',
  '  vClipRect = aClipRect;',
  '  vUVRect = aUVRect;',
  '  vLayoutPos = screenPos + uClipScroll;',
  '  vClipSlot = aParams.z;',
  '}',
].join('\n');

export const MAIN_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'precision highp int;',
  'uniform highp sampler2D uTexture;',
  'uniform highp sampler2D uGradTable;',
  'uniform highp sampler2D uClipTable;',
  'uniform float uDpr;',
  'uniform int uShadowNodeCount;',
  'in vec2 vLocalPx;',
  'in vec2 vHalfSizePx;',
  'in vec2 vScreenPos;',
  'in vec2 vQuadUv;',
  'in vec2 vLayoutPx;',
  'flat in vec4 vSizePx;',
  'flat in vec4 vRadius;',
  'flat in vec4 vRadiusY;',
  'flat in vec4 vColor;',
  'flat in vec4 vParams;',
  'flat in vec4 vExtra;',
  'flat in vec4 vBorderColor;',
  'flat in vec4 vClipRect;',
  'flat in vec4 vUVRect;',
  'in vec2 vLayoutPos;',
  'flat in float vClipSlot;',
  'out vec4 outColor;',
  `const int KIND_SOLID = ${RENDER_KIND.BOX};`,
  `const int KIND_BOX = ${RENDER_KIND.BOX};`,
  `const int KIND_LINEAR_GRAD = ${RENDER_KIND.LINEAR_GRAD};`,
  `const int KIND_RADIAL_GRAD = ${RENDER_KIND.RADIAL_GRAD};`,
  `const int KIND_TEXTURE_QUAD = ${RENDER_KIND.TEXTURE_QUAD};`,
  `const int KIND_GLYPH = ${RENDER_KIND.GLYPH};`,
  `const int KIND_ART_TEXT_QUAD = ${RENDER_KIND.ART_TEXT_QUAD};`,
  `const int KIND_SVG_QUAD = ${RENDER_KIND.SVG_QUAD};`,
  `const int KIND_BACKDROP_BLUR = ${RENDER_KIND.BACKDROP_BLUR};`,
  `const int KIND_LAYER_QUAD = ${RENDER_KIND.LAYER_QUAD};`,
  `const int KIND_CONIC_GRAD = ${CONIC_GRAD_KIND};`,
  `const int FLAG_OUTER_SHADOW = ${INSTANCE_FLAGS.OUTER_SHADOW};`,
  `const int FLAG_INSET_SHADOW = ${INSTANCE_FLAGS.INSET_SHADOW};`,
  `const int FLAG_ALPHA_FROM_R = ${INSTANCE_FLAGS.ALPHA_FROM_R};`,
  `const int FLAG_GRADIENT_REPEAT = ${INSTANCE_FLAGS.GRADIENT_REPEAT};`,
  `const int FLAG_UV_FLIP_Y = ${INSTANCE_FLAGS.UV_FLIP_Y};`,
  `const int FLAG_GLYPH_RGBA = ${INSTANCE_FLAGS.GLYPH_RGBA};`,
  `const int FLAG_GLYPH_STROKE = ${INSTANCE_FLAGS.GLYPH_STROKE};`,
  `const int FLAG_CLIP_PATH = ${INSTANCE_FLAGS.CLIP_PATH};`,
  `const int FLAG_GLYPH_GRADIENT_FILL = ${INSTANCE_FLAGS.GLYPH_GRADIENT_FILL};`,
  `const int FLAG_OUTLINE = ${INSTANCE_FLAGS.OUTLINE};`,
  `const int FLAG_FORM_CONTROL = ${INSTANCE_FLAGS.FORM_CONTROL};`,
  `const int BORDER_PATTERN_DASHED = ${BORDER_PATTERN.DASHED};`,
  `const int BORDER_PATTERN_DOTTED = ${BORDER_PATTERN.DOTTED};`,
  `const int OUTLINE_STYLE_DASHED = ${OUTLINE_STYLE.DASHED};`,
  `const int OUTLINE_STYLE_DOTTED = ${OUTLINE_STYLE.DOTTED};`,
  `const int OUTLINE_STYLE_DOUBLE = ${OUTLINE_STYLE.DOUBLE};`,
  `const int OUTLINE_STYLE_GROOVE = ${OUTLINE_STYLE.GROOVE};`,
  `const int OUTLINE_STYLE_RIDGE = ${OUTLINE_STYLE.RIDGE};`,
  `const int OUTLINE_STYLE_INSET = ${OUTLINE_STYLE.INSET};`,
  `const int OUTLINE_STYLE_OUTSET = ${OUTLINE_STYLE.OUTSET};`,
  `const int MAX_CLIP_POINTS = ${MAX_CLIP_POLYGON_POINTS};`,
  `const int CLIP_KIND_POLYGON = ${CLIP_SHAPE_KIND.POLYGON};`,
  `const int CLIP_KIND_INSET = ${CLIP_SHAPE_KIND.INSET};`,
  `const int CLIP_KIND_CIRCLE = ${CLIP_SHAPE_KIND.CIRCLE};`,
  `const int CLIP_KIND_ELLIPSE = ${CLIP_SHAPE_KIND.ELLIPSE};`,
  `const int MAX_GRADIENT_STOPS = ${GRADIENT_TABLE_LAYOUT.MAX_STOPS};`,
  '// M1492: per-quadrant corner ellipse radii (rx, ry). Orientation matches',
  '// vLocalPx (center origin, y down): p.y < 0 is the top half, so TL=r.x,',
  '// TR=r.y, BR=r.z, BL=r.w. Returns vec2(rx, ry) for the corner of p.',
  'vec2 cornerRadiiAt(vec2 p, vec4 rx, vec4 ry) {',
  '  if (p.x < 0.0) {',
  '    return p.y < 0.0 ? vec2(rx.x, ry.x) : vec2(rx.w, ry.w);',
  '  }',
  '  return p.y < 0.0 ? vec2(rx.y, ry.y) : vec2(rx.z, ry.z);',
  '}',
  '// Exact 4-corner elliptical rounded-box SDF in local device px. r = (rx, ry)',
  '// of p\'s quadrant; e = |p| - hb and q = e + r is measured from that corner',
  '// ellipse center. In the corner box (q.x > 0 && q.y > 0) with both radii',
  '// positive the ellipse signed distance uses k0 = length(q / r),',
  '// k1 = length(q / r^2): k0*(k0 - 1)/k1, which is algebraically length(q) - r',
  '// when rx == ry == r (legacy circle SDF, exact) and exactly 0 on the',
  '// ellipse (q.x/rx)^2 + (q.y/ry)^2 = 1. Square corners (either radius 0) keep',
  '// the exact box SDF; elliptical corner outside bands use max(e.x, e.y).',
  '// Radii arrive already CSS-overlap-scaled from render-plan: no per-corner clamp.',
  'float sdEllipticalRoundedBox(vec2 p, vec2 b, vec4 rx, vec4 ry) {',
  '  vec2 hb = max(b, vec2(0.0));',
  '  vec2 r = max(cornerRadiiAt(p, rx, ry), vec2(0.0));',
  '  vec2 e = abs(p) - hb;',
  '  vec2 q = e + r;',
  '  if (q.x > 0.0 && q.y > 0.0 && r.x > 0.0 && r.y > 0.0) {',
  '    float k0 = length(q / r);',
  '    float k1 = length(q / (r * r));',
  '    return k0 * (k0 - 1.0) / max(k1, 1.0e-6);',
  '  }',
  '  // Square corner (either radius 0) keeps the exact box SDF; positive',
  '  // elliptical corners outside the corner box use the nearest edge distance.',
  '  if (r.x <= 0.0 || r.y <= 0.0) {',
  '    return length(max(e, vec2(0.0))) + min(max(e.x, e.y), 0.0);',
  '  }',
  '  return max(e.x, e.y);',
  '}',
  '// Legacy 3-argument circular overload (rx == ry per corner).',
  'float sdRoundedBox(vec2 p, vec2 b, vec4 radii) {',
  '  return sdEllipticalRoundedBox(p, b, radii, radii);',
  '}',
  'float sdRoundedBox(vec2 p, vec2 b, vec4 radiiX, vec4 radiiY) {',
  '  return sdEllipticalRoundedBox(p, b, radiiX, radiiY);',
  '}',
  'float boxCoverage(vec2 p, vec2 halfSize, vec4 radiiX, vec4 radiiY) {',
  '  return clamp(0.5 - sdEllipticalRoundedBox(p, halfSize, radiiX, radiiY), 0.0, 1.0);',
  '}',
  'float boxCoverage(vec2 p, vec2 halfSize, vec4 radii) {',
  '  return boxCoverage(p, halfSize, radii, radii);',
  '}',
  '// M1492 CSS inner border radius: horizontal radius shrinks by the left/right',
  '// border width of that corner, vertical radius by the top/bottom width',
  '// (corners TL, TR, BR, BL). Uniform borders pass borderW for every side.',
  'vec4 shaveRadiiX(vec4 rx, float leftW, float rightW) {',
  '  return vec4(max(rx.x - leftW, 0.0), max(rx.y - rightW, 0.0),',
  '    max(rx.z - rightW, 0.0), max(rx.w - leftW, 0.0));',
  '}',
  'vec4 shaveRadiiY(vec4 ry, float topW, float bottomW) {',
  '  return vec4(max(ry.x - topW, 0.0), max(ry.y - topW, 0.0),',
  '    max(ry.z - bottomW, 0.0), max(ry.w - bottomW, 0.0));',
  '}',
  '// erfc approximation (Abramowitz & Stegun 7.1.26, |err| < 1.5e-7).',
  'float erfcApprox(float x) {',
  '  float ax = abs(x);',
  '  float t = 1.0 / (1.0 + 0.3275911 * ax);',
  '  float poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));',
  '  float y = poly * exp(-ax * ax);',
  '  return x >= 0.0 ? y : 2.0 - y;',
  '}',
  '// 1D Gaussian tail 1 - CDF(d / sigma); sigma = blur / 2 (supports up to +-3 sigma).',
  '// M1510: this closed-form half-plane tail is now used as the exact x-slice',
  '// integral inside roundedBoxGaussianCoverage and as the crisp sigma <= 0.05',
  '// shadow fallback, not as the final 2D shape coverage.',
  'float gaussianTail(float d, float sigma) {',
  '  if (sigma <= 0.05) {',
  '    return clamp(0.5 - d, 0.0, 1.0);',
  '  }',
  '  return 0.5 * erfcApprox(d / (sigma * 1.41421356237));',
  '}',
  `const int SHADOW_GL_NODES = ${SHADOW_GL_NODES};`,
  `const float SHADOW_GL_X[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_X.join(', ')});`,
  `const float SHADOW_GL_W[${SHADOW_GL_NODES}] = float[${SHADOW_GL_NODES}](${SHADOW_GL12_W.join(', ')});`,
  '// M1510: horizontal chord [left, right] of a rounded box at height y.',
  '// halfSize is the spread-adjusted box half extent, radiiX/radiiY the',
  '// per-corner ellipse radii (TL, TR, BR, BL); matching sdEllipticalRoundedBox,',
  '// a corner with either radius <= 0 stays square.',
  'vec2 roundedBoxSliceBounds(float y, vec2 halfSize, vec4 radiiX, vec4 radiiY) {',
  '  float bx = max(halfSize.x, 0.0);',
  '  float by = max(halfSize.y, 0.0);',
  '  float left = -bx;',
  '  float right = bx;',
  '  if (radiiX.x > 0.0 && radiiY.x > 0.0 && y < -by + radiiY.x) {',
  '    float t = (y + by - radiiY.x) / radiiY.x;',
  '    left = -bx + radiiX.x * (1.0 - sqrt(max(1.0 - t * t, 0.0)));',
  '  } else if (radiiX.w > 0.0 && radiiY.w > 0.0 && y > by - radiiY.w) {',
  '    float t = (y - by + radiiY.w) / radiiY.w;',
  '    left = -bx + radiiX.w * (1.0 - sqrt(max(1.0 - t * t, 0.0)));',
  '  }',
  '  if (radiiX.y > 0.0 && radiiY.y > 0.0 && y < -by + radiiY.y) {',
  '    float t = (y + by - radiiY.y) / radiiY.y;',
  '    right = bx - radiiX.y * (1.0 - sqrt(max(1.0 - t * t, 0.0)));',
  '  } else if (radiiX.z > 0.0 && radiiY.z > 0.0 && y > by - radiiY.z) {',
  '    float t = (y - by + radiiY.z) / radiiY.z;',
  '    right = bx - radiiX.z * (1.0 - sqrt(max(1.0 - t * t, 0.0)));',
  '  }',
  '  return vec2(left, right);',
  '}',
  '// M1510: true 2D Gaussian convolution of the rounded-box indicator at local',
  '// device-pixel p (box center origin, y down), sigma = blurPx * 0.5. The',
  '// horizontal slice integral is closed form via erfcApprox:',
  '//   0.5 * (erfc((L - p.x)/(sigma*sqrt2)) - erfc((R - p.x)/(sigma*sqrt2)))',
  '//   = gaussianTail(L - p.x, sigma) - gaussianTail(R - p.x, sigma).',
  '// The remaining y integral is truncated to +-4 sigma around p.y (Gaussian',
  '// tail < 3.2e-5), clamped to the box vertical extent [-by, by], and evaluated',
  '// by a 12-point Gauss-Legendre rule (each node costs 2 erfcApprox + 1 exp,',
  '// no erf/erfc builtin, deterministic). M829: the loop upper bound is exported',
  '// through uniform uShadowNodeCount (values outside [1, SHADOW_GL_NODES],',
  '// including the unset default 0, fall back to SHADOW_GL_NODES = 12) so ANGLE',
  '// D3D11/HLSL cannot statically unroll the 12 nodes (~1.5s link saving), while',
  '// runtime still runs exactly i = 0..11 in the same accumulation order.',
  '// Validated against brute-force 2D quadrature: max |coverage error| <= 7e-4',
  '// for the 7x7 dot, 200x60 card, 880x367 panel and non-uniform/elliptical',
  '// corner radii. sigma <= 0.05 keeps the crisp 1px-AA boxCoverage path.',
  'float roundedBoxGaussianCoverage(vec2 p, vec2 halfSize, vec4 radiiX, vec4 radiiY, float sigma) {',
  '  if (sigma <= 0.05) {',
  '    return boxCoverage(p, halfSize, radiiX, radiiY);',
  '  }',
  '  float by = max(halfSize.y, 0.0);',
  '  float lo = max(-by, p.y - 4.0 * sigma);',
  '  float hi = min(by, p.y + 4.0 * sigma);',
  '  if (hi <= lo) {',
  '    return 0.0;',
  '  }',
  '  float mid = 0.5 * (lo + hi);',
  '  float halfSpan = 0.5 * (hi - lo);',
  '  float pdfScale = 0.3989422804014327 / sigma;',
  '  float sum = 0.0;',
  '  int shadowCount = uShadowNodeCount;',
  '  if (shadowCount < 1 || shadowCount > SHADOW_GL_NODES) {',
  '    shadowCount = SHADOW_GL_NODES;',
  '  }',
  '  for (int i = 0; i < shadowCount; i++) {',
  '    float y = mid + halfSpan * SHADOW_GL_X[i];',
  '    vec2 span = roundedBoxSliceBounds(y, halfSize, radiiX, radiiY);',
  '    if (span.y > span.x) {',
  '      float sliceCov = gaussianTail(span.x - p.x, sigma) - gaussianTail(span.y - p.x, sigma);',
  '      float dy = p.y - y;',
  '      sum += SHADOW_GL_W[i] * exp(-0.5 * dy * dy / (sigma * sigma)) * sliceCov;',
  '    }',
  '  }',
  '  return clamp(sum * halfSpan * pdfScale, 0.0, 1.0);',
  '}',
  'vec4 toPremul(vec4 c) {',
  '  return vec4(c.rgb * c.a, c.a);',
  '}',
  // M1264: gradTable texels and t are sanitized to 0 when non-finite so a
  // NaN/Inf anywhere upstream (packer bug, NaN texel, degenerate gradient
  // geometry) can never reach mix()/the span division and blacken or
  // discard fragments; mirrors the CPU finiteNumber() guards in
  // sampleGradient() below. Stop positions still walk in authored order
  // (never sorted, never clamped here — the packed table is already
  // CSS-fixup clamped in batch.mjs normalizeStops; raw negative/>1
  // positions interpolate by design).
  'float finiteOr0(float v) {',
  '  return (isnan(v) || isinf(v)) ? 0.0 : v;',
  '}',
  'vec4 fetchStopColor(int stopIndex) {',
  '  vec4 c = texelFetch(uGradTable, ivec2(stopIndex * 2, 0), 0);',
  '  return vec4(finiteOr0(c.r), finiteOr0(c.g), finiteOr0(c.b), finiteOr0(c.a));',
  '}',
  'float fetchStopPos(int stopIndex) {',
  '  return finiteOr0(texelFetch(uGradTable, ivec2(stopIndex * 2 + 1, 0), 0).x);',
  '}',
  'vec4 sampleGradientPremul(float t, int stopBase, int stopCount) {',
  '  float tt = (isnan(t) || isinf(t)) ? 0.0 : t;',
  '  int count = clamp(stopCount, 1, MAX_GRADIENT_STOPS);',
  '  if (count <= 1) {',
  '    return toPremul(fetchStopColor(stopBase));',
  '  }',
  '  int lastIndex = stopBase + count - 1;',
  '  vec4 c0 = fetchStopColor(stopBase);',
  '  float p0 = fetchStopPos(stopBase);',
  '  if (tt <= p0) {',
  '    return toPremul(c0);',
  '  }',
  '  vec4 fallbackPremul = toPremul(fetchStopColor(lastIndex));',
  '  for (int i = 1; i < count; i++) {',
  '    int idx = stopBase + i;',
  '    vec4 ci = fetchStopColor(idx);',
  '    float pi = fetchStopPos(idx);',
  '    if (tt <= pi) {',
  '      float span = pi - p0;',
  // M1264: equal/hard stops (span <= 0) keep f=0 — never divide by the
  // raw span; a positive sub-epsilon span (duplicate offsets after f32
  // rounding) is floored at 1e-6 below so the quotient cannot blow up.
  '      float f = span > 0.0 ? clamp((tt - p0) / max(span, 1e-6), 0.0, 1.0) : 0.0;',
  '      return mix(toPremul(c0), toPremul(ci), f);',
  '    }',
  '    c0 = ci;',
  '    p0 = pi;',
  '  }',
  '  return fallbackPremul;',
  '}',
  '// M900: CSS conic-gradient angular parameter t in [0,1). Angle convention',
  '// matches CSS Images (0deg = up, clockwise positive): atan2(x, -y) sweeps',
  '// 0 at top, +pi/2 at right, pi at bottom, -pi/2 at left, so dividing by 2pi',
  '// and subtracting from/360 with fract() lands every direction on [0,1).',
  '// The exact center (length 0) has no direction; atan2(0,-0) is pi in GLSL,',
  '// so the center takes t = 0.5 - from/360 (fract) instead of a radial r to',
  '// avoid an implementation-defined atan2(0,0) result.',
  'float conicGradientT(vec2 relCss, float fromAngleDeg) {',
  '  float angle = dot(relCss, relCss) > 0.0 ? atan(relCss.x, -relCss.y) : 3.14159265358979;',
  '  return fract(angle * 0.15915494309189535 - fromAngleDeg / 360.0);',
  '}',
  '// M820: gradient-through-glyph fill color (premultiplied) at a layout-frame',
  '// point. Packing (batch.mjs): vColor=[cx, cy, angle|rx, len|ry] (CSS px),',
  '// vRadius=[stopBase, stopCount, mode(0 linear/1 radial), 0]. Linear t follows',
  '// the LINEAR_GRAD branch geometry; radial t is the elliptical distance.',
  'vec4 glyphGradientPremul(vec2 p, int flags) {',
  '  int stopBase = int(vRadius.x + 0.5);',
  '  int stopCount = int(vRadius.y + 0.5);',
  '  float t;',
  '  if (vRadius.z > 0.5) {',
  '    vec2 radii = max(vColor.zw, vec2(0.0001));',
  '    t = length((p - vColor.xy) / radii);',
  '  } else {',
  '    float angleRad = radians(vColor.z);',
  '    vec2 dir = vec2(sin(angleRad), -cos(angleRad));',
  '    float len = max(vColor.w, 0.0001);',
  '    t = dot(p - vColor.xy, dir) / len + 0.5;',
  '  }',
  '  t = ((flags & FLAG_GRADIENT_REPEAT) != 0) ? fract(t) : clamp(t, 0.0, 1.0);',
  '  return sampleGradientPremul(t, stopBase, stopCount);',
  '}',
  'vec4 combineFillAndBorder(vec4 unitPremulFill, float covOuter, float covInner, float borderW, vec4 bCol) {',
  '  if (borderW <= 0.0 || bCol.a <= 0.0) {',
  '    return unitPremulFill * covOuter;',
  '  }',
  '  float ringCov = clamp(covOuter - covInner, 0.0, 1.0);',
  '  float ringA = bCol.a * ringCov;',
  '  vec4 ringPremul = vec4(bCol.rgb * ringA, ringA);',
  '  vec4 fillPart = (unitPremulFill * covInner) * (1.0 - ringA);',
  '  return ringPremul + fillPart;',
  '}',
  '// M1391: masked variant of combineFillAndBorder used for dashed/dotted BOX',
  '// borders. ringMask scales only the border ring coverage; the fill is painted',
  '// under the border over the full outer coverage (unitPremulFill * covOuter)',
  '// so dash gaps and zero-width side bands expose the element background,',
  '// exactly like the solid path de-bordered fill copy under its strips.',
  '// ringMask >= 1.0 matches combineFillAndBorder away from AA fringes.',
  'vec4 combineFillAndBorderMasked(vec4 unitPremulFill, float covOuter, float covInner, float ringMask, float borderW, vec4 bCol) {',
  '  if (borderW <= 0.0 || bCol.a <= 0.0) {',
  '    return unitPremulFill * covOuter;',
  '  }',
  '  float ringCov = clamp(covOuter - covInner, 0.0, 1.0) * clamp(ringMask, 0.0, 1.0);',
  '  float ringA = bCol.a * ringCov;',
  '  vec4 ringPremul = vec4(bCol.rgb * ringA, ringA);',
  '  vec4 fillPart = (unitPremulFill * covOuter) * (1.0 - ringA);',
  '  return ringPremul + fillPart;',
  '}',
  '// M1391: arc length (device px) along a rounded-rect border perimeter, clockwise',
  '// from the start of the top edge. Continuous across straight sides and corner arcs;',
  '// all-zero perimeter returns 0 (caller guards dash coverage on borderW > 0).',
  '// M1492: elliptical perimeter arc length. quarterArc(rx, ry) is the',
  '// Ramanujan quarter-perimeter; for rx == ry == r it reduces exactly to',
  '// (pi/2) * r, so circular dashed borders keep their historical arc length.',
  'float quarterEllipseArc(float rx, float ry) {',
  '  float a = max(rx, 0.0);',
  '  float b = max(ry, 0.0);',
  '  return 0.78539816339 * (3.0 * (a + b) - sqrt((3.0 * a + b) * (a + 3.0 * b)));',
  '}',
  'float borderPerimeterS(vec2 p, vec2 halfSize, vec4 radiiX, vec4 radiiY) {',
  '  vec2 h = max(halfSize, vec2(0.0));',
  '  float rxTL = max(radiiX.x, 0.0);',
  '  float rxTR = max(radiiX.y, 0.0);',
  '  float rxBR = max(radiiX.z, 0.0);',
  '  float rxBL = max(radiiX.w, 0.0);',
  '  float ryTL = max(radiiY.x, 0.0);',
  '  float ryTR = max(radiiY.y, 0.0);',
  '  float ryBR = max(radiiY.z, 0.0);',
  '  float ryBL = max(radiiY.w, 0.0);',
  '  float arcTL = quarterEllipseArc(rxTL, ryTL);',
  '  float arcTR = quarterEllipseArc(rxTR, ryTR);',
  '  float arcBR = quarterEllipseArc(rxBR, ryBR);',
  '  float arcBL = quarterEllipseArc(rxBL, ryBL);',
  '  float topLen = max(2.0 * h.x - rxTL - rxTR, 0.0);',
  '  float rightLen = max(2.0 * h.y - ryTR - ryBR, 0.0);',
  '  float bottomLen = max(2.0 * h.x - rxBR - rxBL, 0.0);',
  '  float leftLen = max(2.0 * h.y - ryBL - ryTL, 0.0);',
  '  float halfPi = 1.57079632679;',
  '  float sTR = topLen;',
  '  float sRight = sTR + arcTR;',
  '  float sBR = sRight + rightLen;',
  '  float sBottom = sBR + arcBR;',
  '  float sBL = sBottom + bottomLen;',
  '  float sLeft = sBL + arcBL;',
  '  float sTL = sLeft + leftLen;',
  '  float perim = sTL + arcTL;',
  '  if (perim <= 0.0) {',
  '    return 0.0;',
  '  }',
  '  bool posX = p.x >= 0.0;',
  '  bool posY = p.y >= 0.0;',
  '  float ax = abs(p.x);',
  '  float ay = abs(p.y);',
  '  float rxQ = posY ? (posX ? rxBR : rxBL) : (posX ? rxTR : rxTL);',
  '  float ryQ = posY ? (posX ? ryBR : ryBL) : (posX ? ryTR : ryTL);',
  '  float arcQ = posY ? (posX ? arcBR : arcBL) : (posX ? arcTR : arcTL);',
  '  float s = 0.0;',
  '  if (rxQ > 0.0 && ryQ > 0.0 && ax > h.x - rxQ && ay > h.y - ryQ) {',
  '    vec2 c = vec2(posX ? h.x - rxQ : -h.x + rxQ, posY ? h.y - ryQ : -h.y + ryQ);',
  '    float ang = atan((p.y - c.y) / ryQ, (p.x - c.x) / rxQ);',
  '    if (ang < 0.0) ang += 6.28318530718;',
  '    if (posY) {',
  '      if (posX) {',
  '        s = sBR + arcBR * ang / halfPi;',
  '      } else {',
  '        s = sBL + arcBL * (ang - halfPi) / halfPi;',
  '      }',
  '    } else if (!posX) {',
  '      s = sTL + arcTL * (ang - 3.14159265359) / halfPi;',
  '    } else {',
  '      if (ang < 3.0 * halfPi) ang += 6.28318530718;',
  '      s = sTR + arcTR * (ang - 3.0 * halfPi) / halfPi;',
  '    }',
  '  } else if (!posY) {',
  '    if (!posX) {',
  '      s = (h.y + p.y <= h.x + p.x) ? (p.x + h.x - rxTL) : (sLeft + (h.y - ryBL - p.y));',
  '    } else {',
  '      s = (h.y + p.y <= h.x - p.x) ? (p.x + h.x - rxTL) : (sRight + (p.y + h.y - ryTR));',
  '    }',
  '  } else {',
  '    if (posX) {',
  '      s = (h.y - p.y <= h.x - p.x) ? (sBottom + (h.x - rxBR - p.x)) : (sRight + (p.y + h.y - ryTR));',
  '    } else {',
  '      s = (h.y - p.y <= h.x + p.x) ? (sBottom + (h.x - rxBR - p.x)) : (sLeft + (h.y - ryBL - p.y));',
  '    }',
  '  }',
  '  return mod(s, perim);',
  '}',
  'float borderPerimeterS(vec2 p, vec2 halfSize, vec4 radii) {',
  '  return borderPerimeterS(p, halfSize, radii, radii);',
  '}',
  '// M1391: dashed/dotted border mask from borderPattern (vExtra.y = aExtra[1]).',
  '// dashed: dash = gap = 2 * borderPx (period 4w); dotted: dash = gap = borderPx',
  '// (period 2w). period is floored at 0.0001 so mod() never sees zero, and the',
  '// +0.5 device-px ramp softens both dash ends. Any other pattern returns 1.0.',
  'float borderDashCoverage(float arcPx, float borderPx, int pattern) {',
  '  if (pattern != BORDER_PATTERN_DASHED && pattern != BORDER_PATTERN_DOTTED) {',
  '    return 1.0;',
  '  }',
  '  float bw = max(borderPx, 0.0);',
  '  if (bw <= 0.0) {',
  '    return 1.0;',
  '  }',
  '  float unit = (pattern == BORDER_PATTERN_DOTTED) ? 1.0 : 2.0;',
  '  float dashLen = unit * bw;',
  '  float gapLen = unit * bw;',
  '  float period = max(dashLen + gapLen, 0.0001);',
  '  float t = mod(arcPx, period);',
  '  return clamp(min(t, dashLen - t) + 0.5, 0.0, 1.0);',
  '}',
  '// M788/M1473: concrete clip-path coverage at a layout-frame point. The shape',
  '// lives in the clip data texture row int(vClipSlot + 0.5) (batch.mjs',
  '// ClipShapeTableBuilder layout; polygon rows are dynamically sized and hold',
  '// up to MAX_CLIP_POINTS vertices); returns 1 inside, 0 outside with a',
  '// 1px-density AA band at the boundary. Mirrors the CPU reference in',
  '// batch.mjs (clipShapeCoveragePx).',
  'float clipShapeCoverage(vec2 p, int slot) {',
  '  if (slot < 0) return 0.0;',
  '  vec4 head = texelFetch(uClipTable, ivec2(0, slot), 0);',
  '  int shapeKind = int(head.x + 0.5);',
  '  int pointCount = int(head.z + 0.5);',
  '  if (shapeKind == CLIP_KIND_POLYGON) {',
  '    if (pointCount < 3) return 0.0;',
  '    int n = min(pointCount, MAX_CLIP_POINTS);',
  '    int loopN = n;',
  '    float minDist = 1.0e9;',
  '    bool inside = false;',
  '    int winding = 0;',
  '    vec2 prev = texelFetch(uClipTable, ivec2(1 + (n - 1) * 2, slot), 0).xy;',
  // M1473 / M818: WebGL2 GLSL ES 3.00 allows non-constant loop bounds. Bound
  // the loop directly by runtime loopN (= n = min(pointCount, MAX_CLIP_POINTS))
  // so i still iterates over [0, n) exactly as before, with no 64-point cap
  // and all vertices up to 4096 read in full, while the loop header no longer
  // carries a 4096 constant bound that ANGLE D3D11/HLSL could unroll.
  '    for (int i = 0; i < loopN; i++) {',
  '      vec2 cur = texelFetch(uClipTable, ivec2(1 + i * 2, slot), 0).xy;',
  '      vec2 ab = cur - prev;',
  '      float len2 = dot(ab, ab);',
  '      float segT = len2 > 0.0 ? clamp(dot(p - prev, ab) / len2, 0.0, 1.0) : 0.0;',
  '      float edgeD = length(p - (prev + ab * segT));',
  '      if (edgeD < minDist) minDist = edgeD;',
  '      if (head.y > 0.5) {',
  '        if ((prev.y > p.y) != (cur.y > p.y)',
  '          && p.x < (cur.x - prev.x) * (p.y - prev.y) / (cur.y - prev.y) + prev.x) {',
  '          inside = !inside;',
  '        }',
  '      } else {',
  '        float cross = (p.x - prev.x) * (cur.y - prev.y) - (p.y - prev.y) * (cur.x - prev.x);',
  '        if (prev.y <= p.y) {',
  '          if (cur.y > p.y && cross > 0.0) winding += 1;',
  '        } else if (cur.y <= p.y && cross < 0.0) {',
  '          winding -= 1;',
  '        }',
  '      }',
  '      prev = cur;',
  '    }',
  '    inside = head.y > 0.5 ? inside : (winding != 0);',
  '    return clamp(0.5 - (inside ? -minDist : minDist) * uDpr, 0.0, 1.0);',
  '  }',
  '  if (shapeKind == CLIP_KIND_CIRCLE) {',
  '    vec4 c = texelFetch(uClipTable, ivec2(1, slot), 0);',
  '    if (c.z <= 0.0) return 0.0;',
  '    return clamp(0.5 - (length(p - c.xy) - c.z) * uDpr, 0.0, 1.0);',
  '  }',
  '  if (shapeKind == CLIP_KIND_ELLIPSE) {',
  '    vec4 c = texelFetch(uClipTable, ivec2(1, slot), 0);',
  '    if (c.z <= 0.0 || c.w <= 0.0) return 0.0;',
  '    float d = (length((p - c.xy) / c.zw) - 1.0) * min(c.z, c.w);',
  '    return clamp(0.5 - d * uDpr, 0.0, 1.0);',
  '  }',
  '  if (shapeKind == CLIP_KIND_INSET) {',
  '    vec4 r = texelFetch(uClipTable, ivec2(1, slot), 0);',
  '    vec4 rh = texelFetch(uClipTable, ivec2(2, slot), 0);',
  '    vec4 rv = texelFetch(uClipTable, ivec2(3, slot), 0);',
  '    vec2 lp = p - r.xy;',
  '    vec2 halfSize = r.zw * 0.5;',
  '    if (lp.x < 0.0 || lp.y < 0.0 || lp.x > r.z || lp.y > r.w) {',
  '      vec2 dq = max(vec2(-lp.x, -lp.y), vec2(0.0));',
  '      vec2 dq2 = max(lp - r.zw, vec2(0.0));',
  '      return clamp(0.5 - length(max(dq, dq2)) * uDpr, 0.0, 1.0);',
  '    }',
  '    float crx = rh.x;',
  '    float cry = rv.x;',
  '    if (lp.x > r.z - crx && lp.y < cry) { crx = rh.y; cry = rv.y; }',
  '    else if (lp.x > r.z - crx && lp.y >= r.w - cry) { crx = rh.z; cry = rv.z; }',
  '    else if (lp.x <= crx && lp.y >= r.w - cry) { crx = rh.w; cry = rv.w; }',
  '    if (crx > 0.0 && cry > 0.0) {',
  '      bool inCornerX = lp.x <= crx || lp.x >= r.z - crx;',
  '      bool inCornerY = lp.y <= cry || lp.y >= r.w - cry;',
  '      if (inCornerX && inCornerY) {',
  '        float cxp = lp.x <= crx ? crx : r.z - crx;',
  '        float cyp = lp.y <= cry ? cry : r.w - cry;',
  '        float q = length((lp - vec2(cxp, cyp)) / vec2(crx, cry));',
  '        if (q > 1.0) return clamp(0.5 - (q - 1.0) * min(crx, cry) * uDpr, 0.0, 1.0);',
  '        float inDist = min(min(crx - abs(lp.x - cxp), cry - abs(lp.y - cyp)), (1.0 - q) * min(crx, cry));',
  '        return clamp(0.5 + inDist * uDpr, 0.0, 1.0);',
  '      }',
  '    }',
  '    float insideDist = min(min(lp.x, lp.y), min(r.z - lp.x, r.w - lp.y));',
  '    return clamp(0.5 + insideDist * uDpr, 0.0, 1.0);',
  '  }',
  '  // Fail closed: an unknown/missing clip shape kind covers nothing (never 1.0).',
  '  return 0.0;',
  '}',
  'void main() {',
  '  if (vClipRect.z >= 0.0 && vClipRect.w >= 0.0) {',
  '    if (vScreenPos.x < vClipRect.x || vScreenPos.y < vClipRect.y ||',
  '        vScreenPos.x > vClipRect.x + vClipRect.z || vScreenPos.y > vClipRect.y + vClipRect.w) {',
  '      discard;',
  '    }',
  '  }',
  '  int kind = int(vParams.x + 0.5);',
  '  int flags = int(vParams.w + 0.5);',
  '  float clipCov = ((flags & FLAG_CLIP_PATH) != 0)',
  '    ? clipShapeCoverage(vLayoutPos, int(vClipSlot + 0.5)) : 1.0;',
  '  if (clipCov <= 0.0) discard;',
  '  vec4 radiiPx = vRadius * uDpr;',
  '  vec4 radiiYPx = vRadiusY * uDpr;',
  '  if ((flags & FLAG_OUTER_SHADOW) != 0) {',
  '    float blurPx = max(vExtra.x * uDpr, 0.0);',
  '    float spreadPx = vExtra.y * uDpr;',
  '    vec2 offsetPx = vExtra.zw * uDpr;',
  '    vec2 b = max(vHalfSizePx + vec2(spreadPx), vec2(0.0));',
  '    float interior = boxCoverage(vLocalPx, vHalfSizePx, radiiPx, radiiYPx);',
  '    if (interior >= 1.0) {',
  '      discard;',
  '    }',
  '    float sigma = blurPx * 0.5;',
  '    float shadowMask;',
  '    if (sigma <= 0.05) {',
  '      float d = sdRoundedBox(vLocalPx - offsetPx, b,',
  '        max(radiiPx + vec4(spreadPx), vec4(0.0)), max(radiiYPx + vec4(spreadPx), vec4(0.0)));',
  '      shadowMask = gaussianTail(d, sigma);',
  '    } else {',
  '      shadowMask = roundedBoxGaussianCoverage(vLocalPx - offsetPx, b,',
  '        max(radiiPx + vec4(spreadPx), vec4(0.0)), max(radiiYPx + vec4(spreadPx), vec4(0.0)), sigma);',
  '    }',
  '    shadowMask *= (1.0 - interior);',
  '    float a = vColor.a * shadowMask * clipCov;',
  '    if (a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = vec4(vColor.rgb * a, a);',
  '    return;',
  '  }',
  '  if ((flags & FLAG_INSET_SHADOW) != 0) {',
  '    float blurPx = max(vExtra.x * uDpr, 0.0);',
  '    float spreadPx = vExtra.y * uDpr;',
  '    vec2 offsetPx = vExtra.zw * uDpr;',
  '    vec2 b = max(vHalfSizePx - vec2(spreadPx), vec2(0.0));',
  '    float insideCov = boxCoverage(vLocalPx, vHalfSizePx, radiiPx, radiiYPx);',
  '    if (insideCov <= 0.0) {',
  '      discard;',
  '    }',
  '    float sigma = blurPx * 0.5;',
  '    float shadowMask;',
  '    if (sigma <= 0.05) {',
  '      float dHollow = sdRoundedBox(vLocalPx - offsetPx, b,',
  '        max(radiiPx - vec4(spreadPx), vec4(0.0)), max(radiiYPx - vec4(spreadPx), vec4(0.0)));',
  '      shadowMask = (1.0 - gaussianTail(dHollow, sigma)) * insideCov;',
  '    } else {',
  '      float hollowCov = roundedBoxGaussianCoverage(vLocalPx - offsetPx, b,',
  '        max(radiiPx - vec4(spreadPx), vec4(0.0)), max(radiiYPx - vec4(spreadPx), vec4(0.0)), sigma);',
  '      shadowMask = (1.0 - hollowCov) * insideCov;',
  '    }',
  '    float a = vColor.a * shadowMask * clipCov;',
  '    if (a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = vec4(vColor.rgb * a, a);',
  '    return;',
  '  }',
  '  if ((flags & FLAG_OUTLINE) != 0) {',
  '    float ow = max(vExtra.x * uDpr, 0.0);',
  '    float off = vExtra.y * uDpr;',
  '    int oStyle = int(vExtra.z + 0.5);',
  '    vec2 bOuter = max(vHalfSizePx + vec2(off + ow), vec2(0.0));',
  '    vec4 rOuter = max(radiiPx + vec4(off + ow), vec4(0.0));',
  '    vec4 rOuterY = max(radiiYPx + vec4(off + ow), vec4(0.0));',
  '    vec2 bInner = max(vHalfSizePx + vec2(off), vec2(0.0));',
  '    vec4 rInner = max(radiiPx + vec4(off), vec4(0.0));',
  '    vec4 rInnerY = max(radiiYPx + vec4(off), vec4(0.0));',
  '    float dOuter = sdRoundedBox(vLocalPx, bOuter, rOuter, rOuterY);',
  '    float dInner = sdRoundedBox(vLocalPx, bInner, rInner, rInnerY);',
  '    float covOuterO = clamp(0.5 - dOuter, 0.0, 1.0);',
  '    float covInnerO = clamp(0.5 - dInner, 0.0, 1.0);',
  '    float bandCov = clamp(covOuterO - covInnerO, 0.0, 1.0);',
  '    vec4 outlineCol = vColor;',
  '    if (oStyle == OUTLINE_STYLE_DOUBLE) {',
  '      // M1435 CSS double: outer line, transparent gap and inner line each',
  '      // ow/3 wide, analytic strips between the outer/inner SDFs (no z-fight).',
  '      float third = max(ow / 3.0, 0.0);',
  '      float covOuterLine = clamp(0.5 - dOuter, 0.0, 1.0) - clamp(0.5 - (dOuter + third), 0.0, 1.0);',
  '      float covInnerLine = clamp(0.5 - (dInner - third), 0.0, 1.0) - clamp(0.5 - dInner, 0.0, 1.0);',
  '      bandCov = min(clamp(covOuterLine, 0.0, 1.0) + clamp(covInnerLine, 0.0, 1.0), 1.0);',
  '    } else if (oStyle == OUTLINE_STYLE_DASHED || oStyle == OUTLINE_STYLE_DOTTED) {',
  '      // M1435 dashed/dotted: M1391 arc-length pattern on the outer outline box',
  '      // (same 2w/2w dashes and w/w dots as borders; corners stay continuous).',
  '      float arc = borderPerimeterS(vLocalPx, bOuter, rOuter, rOuterY);',
  '      bandCov = clamp(bandCov * borderDashCoverage(arc, ow, oStyle), 0.0, 1.0);',
  '    } else if (oStyle == OUTLINE_STYLE_GROOVE || oStyle == OUTLINE_STYLE_RIDGE ||',
  '               oStyle == OUTLINE_STYLE_INSET || oStyle == OUTLINE_STYLE_OUTSET) {',
  '      // M1435 two-tone bevel: top/left vs bottom/right split along the corner',
  '      // diagonals (od.x vs od.y, invariant under the concentric offset).',
  '      vec2 od = abs(vLocalPx) - vHalfSizePx;',
  '      bool topLeftSide = vLocalPx.x < 0.0 ? (vLocalPx.y < 0.0 || od.x > od.y) : (vLocalPx.y < 0.0 && od.y > od.x);',
  '      bool darkTopLeft = oStyle == OUTLINE_STYLE_GROOVE || oStyle == OUTLINE_STYLE_INSET;',
  '      bool useDark = darkTopLeft ? topLeftSide : !topLeftSide;',
  '      vec3 lightCol = mix(vColor.rgb, vec3(1.0), 0.35);',
  '      vec3 darkCol = vColor.rgb * 0.5;',
  '      outlineCol = vec4(useDark ? darkCol : lightCol, vColor.a);',
  '    }',
  '    float oa = outlineCol.a * bandCov * clipCov;',
  '    if (oa <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = vec4(outlineCol.rgb * oa, oa);',
  '    return;',
  '  }',
  // M873 native form controls (mode in vExtra.x; CSS px unless noted).
  // 0 range track: base fill aColor left of fraction in accent aBorderColor;
  // 1 range thumb: filled circle/pill ringed by aBorderColor (border vExtra.w);
  // 2 checkbox: base box aColor, check (V band SDFs) or indeterminate bar
  //    in aBorderColor when checked/indeterminate; 3 radio: circle by
  //    circular SDF, centre dot in aBorderColor scaled by dotScale vExtra.z.
  '  if ((flags & FLAG_FORM_CONTROL) != 0) {',
  '    float mode = vExtra.x + 0.5;',
  '    int fcMode = int(vExtra.x + 0.5);',
  '    float fcCov = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    if (fcMode == 3) {',
  '      // CSS radio is a circle primitive by spec (intentional circular path).',
  '      float fcRad = min(vHalfSizePx.x, vHalfSizePx.y);',
  '      fcCov = clamp(0.5 - (length(vLocalPx) - fcRad), 0.0, 1.0);',
  '    }',
  '    vec4 fcBase = toPremul(vColor) * fcCov * clipCov;',
  '    vec4 fcOut = fcBase;',
  '    float fcMarkCov = 0.0;',
  '    if (fcMode == 0) {',
  '      float frac = clamp(vExtra.y, 0.0, 1.0);',
  '      float edgePx = (frac * 2.0 - 1.0) * vHalfSizePx.x;',
  '      float filled = clamp(0.5 - (vLocalPx.x - edgePx), 0.0, 1.0);',
  '      fcMarkCov = clamp(filled, 0.0, 1.0) * fcCov;',
  '    } else if (fcMode == 2) {',
  '      float checked = step(0.5, vExtra.y);',
  '      float indet = step(0.5, vExtra.z);',
  '      vec2 hp = max(vHalfSizePx, vec2(0.0001));',
  '      vec2 np = vLocalPx / hp;',
  '      float dShort = abs((np.y - 0.25) - (np.x + 0.35) * 0.9);',
  '      float dLong = abs((np.y + 0.35) - (np.x - 0.05) * -0.8);',
  '      vec2 tip = vec2(-0.35, 0.25);',
  '      vec2 mid = vec2(0.05, -0.15);',
  '      vec2 end = vec2(0.55, -0.45);',
  '      vec2 ba1 = mid - tip;',
  '      vec2 ba2 = end - mid;',
  '      float t1 = clamp(dot(np - tip, ba1) / max(dot(ba1, ba1), 0.0001), 0.0, 1.0);',
  '      float t2 = clamp(dot(np - mid, ba2) / max(dot(ba2, ba2), 0.0001), 0.0, 1.0);',
  '      float dCheck = min(length(np - (tip + ba1 * t1)), length(np - (mid + ba2 * t2)));',
  '      float checkCov = clamp(0.5 - (dCheck - 0.16) * min(hp.x, hp.y), 0.0, 1.0);',
  '      float barCov = clamp(0.5 - (max(abs(np.y), abs(np.x) - 0.35)) * min(hp.x, hp.y), 0.0, 1.0);',
  '      float mark = max(checkCov * checked, barCov * indet);',
  '      fcMarkCov = clamp(mark, 0.0, 1.0) * fcCov;',
  '    } else if (fcMode == 3) {',
  '      float checked = step(0.5, vExtra.y);',
  '      float ds = clamp(vExtra.z, 0.0, 1.0);',
  '      float fcRad2 = min(vHalfSizePx.x, vHalfSizePx.y) * ds * 0.5;',
  '      float dotCov = clamp(0.5 - (length(vLocalPx) - fcRad2), 0.0, 1.0);',
  '      fcMarkCov = dotCov * checked;',
  '    } else if (fcMode == 1) {',
  '      float bwPx = max(vExtra.w * uDpr, 0.0);',
  '      float innerCov = fcCov;',
  '      if (bwPx > 0.0) {',
  '        vec2 bInT = max(vHalfSizePx - vec2(bwPx), vec2(0.0));',
  '        float dInT = sdRoundedBox(vLocalPx, bInT,',
  '          max(radiiPx - vec4(bwPx), vec4(0.0)), max(radiiYPx - vec4(bwPx), vec4(0.0)));',
  '        innerCov = clamp(0.5 - dInT, 0.0, 1.0);',
  '      }',
  '      vec4 ringC = combineFillAndBorder(toPremul(vColor), fcCov, innerCov, bwPx, vBorderColor);',
  '      fcOut = ringC * clipCov;',
  '      fcMarkCov = 0.0;',
  '    }',
  '    if (fcMode != 1) {',
  '      vec4 markPremul = vec4(vBorderColor.rgb * vBorderColor.a, vBorderColor.a) * fcMarkCov;',
  '      fcOut = markPremul + fcBase * (1.0 - markPremul.a);',
  '    }',
  '    if (fcOut.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = fcOut;',
  '    return;',
  '  }',
  '  if (kind == KIND_SOLID || kind == KIND_BOX) {',
  '    float borderW = max(vExtra.x * uDpr, 0.0);',
  '    int borderPattern = int(vExtra.y + 0.5);',
  '    float covOuter = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    float covInner = covOuter;',
  '    if (borderW > 0.0) {',
  '      // M1492 CSS inner border radii: horizontal radius shrinks by left/right',
  '      // border widths, vertical by top/bottom. Uniform borders use borderW on',
  '      // every side; dashed/dotted non-uniform borders ride vUVRect as',
  '      // [top, right, bottom, left] CSS px (all-zero sentinel = uniform).',
  '      vec4 innerRx = max(radiiPx - vec4(borderW), vec4(0.0));',
  '      vec4 innerRy = max(radiiYPx - vec4(borderW), vec4(0.0));',
  '      if (borderPattern == BORDER_PATTERN_DASHED || borderPattern == BORDER_PATTERN_DOTTED) {',
  '        vec4 sideW = vUVRect * uDpr;',
  '        bool uniformW = sideW.x == sideW.y && sideW.y == sideW.z && sideW.z == sideW.w;',
  '        if (!uniformW) {',
  '          innerRx = shaveRadiiX(radiiPx, sideW.w, sideW.y);',
  '          innerRy = shaveRadiiY(radiiYPx, sideW.x, sideW.z);',
  '        }',
  '      }',
  '      vec2 bIn = max(vHalfSizePx - vec2(borderW), vec2(0.0));',
  '      float dIn = sdRoundedBox(vLocalPx, bIn, innerRx, innerRy);',
  '      covInner = clamp(0.5 - dIn, 0.0, 1.0);',
  '    }',
  '    // M1391: dashed/dotted border ring (vExtra.y = aExtra[1] borderPattern).',
  '    // M1391 rework: non-uniform widths ride vUVRect [top,right,bottom,left] CSS px',
  '    // ([0,0,0,0] sentinel = uniform). A side paints only when its width > 0, and',
  '    // the dash period uses that side width on the full-box arc; the covInner ring',
  '    // (max borderW) keeps side seams hard while outer/inner edges stay AA.',
  '    vec4 outC;',
  '    if (borderW > 0.0 && (borderPattern == BORDER_PATTERN_DASHED || borderPattern == BORDER_PATTERN_DOTTED)) {',
  '      vec4 sideW = vUVRect * uDpr;',
  '      bool uniformW = sideW.x == sideW.y && sideW.y == sideW.z && sideW.z == sideW.w;',
  '      float ringMask = 0.0;',
  '      if (uniformW) {',
  '        ringMask = borderDashCoverage(borderPerimeterS(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), borderW, borderPattern);',
  '      } else if (vBorderColor.a > 0.0) {',
  '        vec2 lp = vLocalPx + vHalfSizePx;',
  '        float arc = borderPerimeterS(vLocalPx, vHalfSizePx, radiiPx, radiiYPx);',
  '        vec4 sd4 = vec4(lp.y, vHalfSizePx.x * 2.0 - lp.x, vHalfSizePx.y * 2.0 - lp.y, lp.x);',
  '        for (int side = 0; side < 4; side++) {',
  '          float sw = sideW[side];',
  '          if (sw <= 0.0 || sd4[side] > sw) continue;',
  '          float sideMask = borderDashCoverage(arc, sw, borderPattern);',
  '          if (sideMask > ringMask) ringMask = sideMask;',
  '        }',
  '        if (covOuter - covInner <= 0.0) ringMask = 0.0;',
  '      }',
  '      outC = combineFillAndBorderMasked(toPremul(vColor), covOuter, covInner, ringMask, borderW, vBorderColor) * clipCov;',
  '    } else {',
  '      outC = combineFillAndBorder(toPremul(vColor), covOuter, covInner, borderW, vBorderColor) * clipCov;',
  '    }',
  '    if (outC.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = outC;',
  '    return;',
  '  }',
  '  if (kind == KIND_LINEAR_GRAD) {',
  '    float angleRad = radians(vExtra.x);',
  '    vec2 dir = vec2(sin(angleRad), -cos(angleRad));',
  '    vec2 sizePx = vHalfSizePx * 2.0;',
  '    float len = max(abs(sizePx.x * dir.x) + abs(sizePx.y * dir.y), 0.0001);',
  '    float t = dot(vLocalPx, dir) / len + 0.5;',
  '    if ((flags & FLAG_GRADIENT_REPEAT) != 0) {',
  '      t = fract(t);',
  '    } else {',
  '      t = clamp(t, 0.0, 1.0);',
  '    }',
  '    vec4 gradPremul = sampleGradientPremul(t, int(vExtra.y + 0.5), int(vExtra.z + 0.5));',
  '    float borderW = max(vExtra.w * uDpr, 0.0);',
  '    float covOuter = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    float covInner = covOuter;',
  '    if (borderW > 0.0) {',
  '      vec2 bIn = max(vHalfSizePx - vec2(borderW), vec2(0.0));',
  '      float dIn = sdRoundedBox(vLocalPx, bIn,',
  '        max(radiiPx - vec4(borderW), vec4(0.0)), max(radiiYPx - vec4(borderW), vec4(0.0)));',
  '      covInner = clamp(0.5 - dIn, 0.0, 1.0);',
  '    }',
  '    vec4 outC = combineFillAndBorder(gradPremul, covOuter, covInner, borderW, vBorderColor) * clipCov;',
  '    if (outC.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = outC;',
  '    return;',
  '  }',
  '  if (kind == KIND_RADIAL_GRAD) {',
  '    // M981: vLocalPx is center-origin and vExtra.zw is a box-center offset;',
  '    // convert to the top-left frame (like KIND_CONIC_GRAD) so the default',
  '    // packed center (0,0) lands on the box center. radii stay separate rx/ry',
  '    // so a non-square default ellipse keeps rx != ry elliptical contours.',
  '    vec2 localCss = vLocalPx / max(uDpr, 0.0001) + vHalfSizePx / max(uDpr, 0.0001);',
  '    vec2 center = vHalfSizePx / max(uDpr, 0.0001) + vExtra.zw;',
  '    vec2 radii = max(vExtra.xy, vec2(0.0001));',
  '    float t = length((localCss - center) / radii);',
  '    if ((flags & FLAG_GRADIENT_REPEAT) != 0) {',
  '      t = fract(t);',
  '    } else {',
  '      t = clamp(t, 0.0, 1.0);',
  '    }',
  '    vec4 gradPremul = sampleGradientPremul(t, int(vUVRect.x + 0.5), int(vUVRect.y + 0.5));',
  '    float covOuter = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    vec4 outC = gradPremul * covOuter * clipCov;',
  '    if (outC.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = outC;',
  '    return;',
  '  }',
  '  if (kind == KIND_CONIC_GRAD) {',
  '    vec2 localCss = vLocalPx / max(uDpr, 0.0001) + vHalfSizePx / max(uDpr, 0.0001);',
  '    vec2 center = vExtra.yz;',
  '    float t = conicGradientT(localCss - center, vExtra.x);',
  '    vec4 gradPremul = sampleGradientPremul(t, int(vUVRect.x + 0.5), int(vUVRect.y + 0.5));',
  '    float borderW = max(vExtra.w * uDpr, 0.0);',
  '    float covOuter = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    float covInner = covOuter;',
  '    if (borderW > 0.0) {',
  '      vec2 bIn = max(vHalfSizePx - vec2(borderW), vec2(0.0));',
  '      float dIn = sdRoundedBox(vLocalPx, bIn,',
  '        max(radiiPx - vec4(borderW), vec4(0.0)), max(radiiYPx - vec4(borderW), vec4(0.0)));',
  '      covInner = clamp(0.5 - dIn, 0.0, 1.0);',
  '    }',
  '    vec4 outC = combineFillAndBorder(gradPremul, covOuter, covInner, borderW, vBorderColor) * clipCov;',
  '    if (outC.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = outC;',
  '    return;',
  '  }',
  '  if (kind == KIND_TEXTURE_QUAD || kind == KIND_GLYPH || kind == KIND_ART_TEXT_QUAD ||',
  '      kind == KIND_SVG_QUAD || kind == KIND_LAYER_QUAD || kind == KIND_BACKDROP_BLUR) {',
  '    vec2 uvCoord = ((flags & FLAG_UV_FLIP_Y) != 0) ? vec2(vQuadUv.x, 1.0 - vQuadUv.y) : vQuadUv;',
  '    vec2 uv = mix(vUVRect.xy, vUVRect.zw, uvCoord);',
  '    vec4 texel = texture(uTexture, uv);',
  '    bool coverageFromR = (flags & FLAG_ALPHA_FROM_R) != 0 || (kind == KIND_GLYPH && (flags & FLAG_GLYPH_RGBA) == 0);',
  '    if (coverageFromR) {',
  '      texel = vec4(1.0, 1.0, 1.0, texel.r);',
  '    }',
  '    float covOuter = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, radiiPx, radiiYPx), 0.0, 1.0);',
  '    if (kind == KIND_GLYPH && (flags & FLAG_GLYPH_GRADIENT_FILL) != 0 && (flags & FLAG_GLYPH_STROKE) == 0) {',
  '      float sharpCov = clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, vec4(0.0)), 0.0, 1.0);',
  '      vec4 gradFill = glyphGradientPremul(vLayoutPx, flags) * clamp(texel.a, 0.0, 1.0);',
  '      vec4 gradOutG = gradFill * sharpCov * clipCov;',
  '      if (gradOutG.a <= 0.0) discard;',
  '      outColor = gradOutG;',
  '      return;',
  '    }',
  '    if (kind == KIND_GLYPH && (flags & FLAG_GLYPH_STROKE) != 0) {',
  '      // -webkit-text-stroke (M668): cells store coverage, not SDF. Estimate',
  '      // signed distance from an 8-tap coverage ring, then band to width strokeW',
  '      // so transparent fill draws hollow outlines with no interior/box tint.',
  '      float strokeW = max(vExtra.x * uDpr, 0.0);',
  '      float sdfRadius = max(vExtra.y * uDpr, 0.0001);',
  '      float halfW = strokeW * 0.5;',
  '      float soft = clamp(sdfRadius, 0.5, 1.0);',
  '      float tapR = max(halfW + soft * 0.5, 1.0);',
  '      vec2 uvSpan = vUVRect.zw - vUVRect.xy;',
  '      vec2 uvDir = vec2(uvSpan.x, (flags & FLAG_UV_FLIP_Y) != 0 ? -uvSpan.y : uvSpan.y);',
  '      vec2 pxToUv = uvDir / max(vSizePx.xy, vec2(1.0));',
  '      vec4 covCh = coverageFromR ? vec4(1.0, 0.0, 0.0, 0.0) : vec4(0.0, 0.0, 0.0, 1.0);',
  '      float ringSum = 0.0;',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2( tapR, 0.0) * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2(-tapR, 0.0) * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2(0.0,  tapR) * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2(0.0, -tapR) * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2( tapR,  tapR) * 0.70710678 * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2(-tapR,  tapR) * 0.70710678 * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2( tapR, -tapR) * 0.70710678 * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      ringSum += clamp(dot(textureLod(uTexture, uv + vec2(-tapR, -tapR) * 0.70710678 * pxToUv, 0.0), covCh), 0.0, 1.0);',
  '      float avgCov = clamp(ringSum * 0.125, 0.0, 1.0);',
  '      float dist = tapR * cos(avgCov * 3.14159265);',
  '      float fillCov = clamp(texel.a, 0.0, 1.0);',
  '      float strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0);',
  '      vec4 strokePremul = vec4(vBorderColor.rgb * vBorderColor.a, vBorderColor.a) * strokeCov;',
  '      bool gradFill = (flags & FLAG_GLYPH_GRADIENT_FILL) != 0;',
  '      vec4 fillPremul = gradFill ? glyphGradientPremul(vLayoutPx, flags) * fillCov : toPremul(vColor) * fillCov;',
  '      float strokeBoxCov = gradFill ? clamp(0.5 - sdRoundedBox(vLocalPx, vHalfSizePx, vec4(0.0)), 0.0, 1.0) : covOuter;',
  '      vec4 outC = (fillPremul + strokePremul * (1.0 - fillPremul.a)) * strokeBoxCov * clipCov;',
  '      if (outC.a <= 0.0) {',
  '        discard;',
  '      }',
  '      outColor = outC;',
  '      return;',
  '    }',
  '    vec4 combined = texel * vColor;',
  '    vec4 outC = toPremul(combined) * covOuter * clipCov;',
  '    if (outC.a <= 0.0) {',
  '      discard;',
  '    }',
  '    outColor = outC;',
  '    return;',
  '  }',
  '  discard;',
  '}',
].join('\n');

// M900: CPU mirror of the shader's conicGradientT — the shared angle
// convention (CSS: 0deg up, clockwise positive; from shifts the sweep) that
// batch packing and tests can pin without a GPU. `relX`/`relY` are the
// fragment offset from the gradient center in CSS px (down = positive y).
// The exact center maps to angle pi, so t(center) = fract(0.5 - from/360),
// matching the GLSL branch for a zero-length offset.
export function conicGradientT(relX, relY, fromAngleDeg) {
  const dx = finiteNumber(relX, 0);
  const dy = finiteNumber(relY, 0);
  const from = finiteNumber(fromAngleDeg, 0);
  const angle = (dx === 0 && dy === 0) ? Math.PI : Math.atan2(dx, -dy);
  const raw = angle / (2 * Math.PI) - from / 360;
  return raw - Math.floor(raw);
}

// M981: CPU mirror of the KIND_RADIAL_GRAD branch in MAIN_FRAGMENT_SHADER.
// `localRelX/Y` are fragment offsets from the box center in CSS px (down =
// positive y, exactly `vLocalPx / uDpr`); `centerOffX/Y` are the packed
// vExtra.zw box-center offsets; `rx`/`ry` are the packed ellipse radii in
// CSS px. The shader works in the top-left frame, where the box center is
// at (halfW, halfH) and the gradient center is half + offset, so the
// top-left frame cancels and the normalized elliptical distance is
// hypot((localRelX - centerOffX) / rx, (localRelY - centerOffY) / ry) —
// with rx != ry a non-square box keeps true elliptical contours instead of
// a forced circle. Non-finite inputs degrade like conicGradientT (offsets
// and center to 0; radii floor at 0.0001 as in the GLSL max()).
export function radialGradientT(localRelX, localRelY, centerOffsetX, centerOffsetY, rx, ry) {
  const dx = finiteNumber(localRelX, 0) - finiteNumber(centerOffsetX, 0);
  const dy = finiteNumber(localRelY, 0) - finiteNumber(centerOffsetY, 0);
  const radX = Math.max(finiteNumber(rx, 0), 0.0001);
  const radY = Math.max(finiteNumber(ry, 0), 0.0001);
  return Math.hypot(dx / radX, dy / radY);
}

// M1391: CPU mirrors of the BOX border-pattern GLSL helpers
// (borderPerimeterS / borderDashCoverage) and the packed slot contract. All
// lengths are device px exactly like the shader (vLocalPx, vHalfSizePx and
// radiiPx = CSS px * uDpr). `borderDashPattern` returns the CSS-px-derived
// dash/gap/period for one border width (dashed: 2w/2w -> period 4w; dotted:
// w/w -> period 2w), floored at 0.0001 like the GLSL max().
const BORDER_PATTERN_CODES = Object.freeze({
  dashed: BORDER_PATTERN.DASHED,
  dotted: BORDER_PATTERN.DOTTED,
  solid: BORDER_PATTERN.SOLID,
});
const borderPatternStringCache = new Map();
const ZERO_COLOR = Object.freeze([0, 0, 0, 0]);

export function normalizeBorderPattern(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const code = Math.round(value);
    if (code === BORDER_PATTERN.DASHED || code === BORDER_PATTERN.DOTTED || code === BORDER_PATTERN.SOLID) return code;
    return BORDER_PATTERN.NONE;
  }
  if (typeof value === 'string') {
    let code = borderPatternStringCache.get(value);
    if (code === undefined) {
      const key = value.trim().toLowerCase();
      code = Object.prototype.hasOwnProperty.call(BORDER_PATTERN_CODES, key)
        ? BORDER_PATTERN_CODES[key]
        : BORDER_PATTERN.NONE;
      if (borderPatternStringCache.size < 256) borderPatternStringCache.set(value, code);
    }
    return code;
  }
  return BORDER_PATTERN.NONE;
}

export function borderDashPattern(borderWidthPx, pattern) {
  const code = normalizeBorderPattern(pattern);
  const bw = Math.max(finiteNumber(borderWidthPx, 0), 0);
  if ((code !== BORDER_PATTERN.DASHED && code !== BORDER_PATTERN.DOTTED) || bw <= 0) {
    return { pattern: code, dashPx: 0, gapPx: 0, periodPx: 0 };
  }
  const unit = code === BORDER_PATTERN.DOTTED ? 1 : 2;
  const dashPx = unit * bw;
  const gapPx = unit * bw;
  return { pattern: code, dashPx, gapPx, periodPx: Math.max(dashPx + gapPx, 0.0001) };
}

export function borderDashCoverage(arcPx, borderPx, pattern) {
  const code = normalizeBorderPattern(pattern);
  if (code !== BORDER_PATTERN.DASHED && code !== BORDER_PATTERN.DOTTED) return 1;
  const bw = Math.max(finiteNumber(borderPx, 0), 0);
  if (!(bw > 0)) return 1;
  const unit = code === BORDER_PATTERN.DOTTED ? 1 : 2;
  const dashPx = unit * bw;
  const periodPx = Math.max(dashPx + dashPx, 0.0001);
  const arc = finiteNumber(arcPx, 0);
  const t = arc - Math.floor(arc / periodPx) * periodPx;
  return Math.min(1, Math.max(0, Math.min(t, dashPx - t) + 0.5));
}

// M1492: Ramanujan quarter-perimeter of an ellipse with semi-axes (rx, ry);
// reduces exactly to (pi/2) * r when rx == ry == r.
export function quarterEllipseArcPx(rx, ry) {
  const a = Math.max(finiteNumber(rx, 0), 0);
  const b = Math.max(finiteNumber(ry, 0), 0);
  return 0.78539816339 * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b)));
}

// M1492: CPU mirrors of the elliptical rounded-box SDF and CSS inner-radius
// shave helpers. Coordinates are local device px exactly like the shader
// (vLocalPx: box center origin, y down; radiiPX / radiiY = CSS px * uDpr;
// corner order TL, TR, BR, BL). The 5-argument / radii-less forms default the
// vertical radii to the horizontal radii (legacy circle semantics).
export function cornerRadiiAtPx(px, py, radiiX, radiiY) {
  const rx = Array.isArray(radiiX) || ArrayBuffer.isView(radiiX) ? radiiX : [0, 0, 0, 0];
  const ry = Array.isArray(radiiY) || ArrayBuffer.isView(radiiY) ? radiiY : rx;
  const x = finiteNumber(px, 0);
  const y = finiteNumber(py, 0);
  if (x < 0) {
    return y < 0
      ? [Math.max(finiteNumber(rx[0], 0), 0), Math.max(finiteNumber(ry[0], 0), 0)]
      : [Math.max(finiteNumber(rx[3], 0), 0), Math.max(finiteNumber(ry[3], 0), 0)];
  }
  return y < 0
    ? [Math.max(finiteNumber(rx[1], 0), 0), Math.max(finiteNumber(ry[1], 0), 0)]
    : [Math.max(finiteNumber(rx[2], 0), 0), Math.max(finiteNumber(ry[2], 0), 0)];
}

export function sdEllipticalRoundedBoxPx(px, py, halfW, halfH, radiiX, radiiY) {
  const x = finiteNumber(px, 0);
  const y = finiteNumber(py, 0);
  const hw = Math.max(finiteNumber(halfW, 0), 0);
  const hh = Math.max(finiteNumber(halfH, 0), 0);
  const isArrX = Array.isArray(radiiX) || ArrayBuffer.isView(radiiX);
  const isArrY = Array.isArray(radiiY) || ArrayBuffer.isView(radiiY);
  const cornerIndex = x < 0 ? (y < 0 ? 0 : 3) : (y < 0 ? 1 : 2);
  const rx = isArrX ? Math.max(finiteNumber(radiiX[cornerIndex], 0), 0) : 0;
  const ry = isArrY ? Math.max(finiteNumber(radiiY[cornerIndex], 0), 0) : rx;
  const ex = Math.abs(x) - hw;
  const ey = Math.abs(y) - hh;
  const qx = ex + rx;
  const qy = ey + ry;
  if (qx > 0 && qy > 0 && rx > 0 && ry > 0) {
    const k0 = Math.hypot(qx / rx, qy / ry);
    const k1 = Math.hypot(qx / (rx * rx), qy / (ry * ry));
    return (k0 * (k0 - 1)) / Math.max(k1, 1.0e-6);
  }
  if (rx <= 0 || ry <= 0) {
    const mx = Math.max(ex, 0);
    const my = Math.max(ey, 0);
    return Math.hypot(mx, my) + Math.min(Math.max(ex, ey), 0);
  }
  return Math.max(ex, ey);
}

export function boxCoveragePx(px, py, halfW, halfH, radiiX, radiiY) {
  return Math.min(1, Math.max(0, 0.5 - sdEllipticalRoundedBoxPx(px, py, halfW, halfH, radiiX, radiiY)));
}

// M1510: CPU mirrors of the GLSL erfcApprox / gaussianTail helpers. The
// Abramowitz & Stegun 7.1.26 coefficients match the shader exactly so CPU
// references and tests evaluate the same approximation.
export function erfcApprox(x) {
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const y = poly * Math.exp(-ax * ax);
  return x >= 0 ? y : 2 - y;
}

export function gaussianTail(d, sigma) {
  if (sigma <= 0.05) {
    return Math.min(1, Math.max(0, 0.5 - d));
  }
  return 0.5 * erfcApprox(d / (sigma * 1.41421356237));
}

function readRadii4Px(radii) {
  const out = [0, 0, 0, 0];
  if (!(Array.isArray(radii) || ArrayBuffer.isView(radii))) return out;
  for (let i = 0; i < 4; i += 1) out[i] = Math.max(finiteNumber(radii[i], 0), 0);
  return out;
}

// M1510: CPU mirror of roundedBoxSliceBounds — horizontal chord [left, right]
// at height y for a rounded box centered at the origin with half extent
// (halfW, halfH) and per-corner ellipse radii (TL, TR, BR, BL). A corner with
// either radius <= 0 stays square, matching sdEllipticalRoundedBoxPx.
export function roundedBoxSliceBoundsPx(y, halfW, halfH, radiiX, radiiY) {
  const yy = finiteNumber(y, 0);
  const bx = Math.max(finiteNumber(halfW, 0), 0);
  const bh = Math.max(finiteNumber(halfH, 0), 0);
  const rx = readRadii4Px(radiiX);
  const ry = radiiY === undefined ? rx : readRadii4Px(radiiY);
  let left = -bx;
  let right = bx;
  if (rx[0] > 0 && ry[0] > 0 && yy < -bh + ry[0]) {
    const t = (yy + bh - ry[0]) / ry[0];
    left = -bx + rx[0] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  } else if (rx[3] > 0 && ry[3] > 0 && yy > bh - ry[3]) {
    const t = (yy - bh + ry[3]) / ry[3];
    left = -bx + rx[3] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  }
  if (rx[1] > 0 && ry[1] > 0 && yy < -bh + ry[1]) {
    const t = (yy + bh - ry[1]) / ry[1];
    right = bx - rx[1] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  } else if (rx[2] > 0 && ry[2] > 0 && yy > bh - ry[2]) {
    const t = (yy - bh + ry[2]) / ry[2];
    right = bx - rx[2] * (1 - Math.sqrt(Math.max(1 - t * t, 0)));
  }
  return [left, right];
}

// M1510: CPU mirror of roundedBoxGaussianCoverage — true 2D Gaussian
// convolution of the rounded-box indicator at local device-px (px, py) with
// sigma = blurPx * 0.5. Each horizontal slice integrates in x via the exact
// closed-form erfc tail difference, and the y integral is truncated to
// +-4 sigma around py, clamped to [-halfH, halfH] and evaluated with the
// shared 12-point Gauss-Legendre constants (SHADOW_GL12_X / SHADOW_GL12_W).
// sigma <= 0.05 returns boxCoveragePx (crisp 0-blur path).
export function roundedBoxGaussianCoveragePx(px, py, halfW, halfH, radiiX, radiiY, sigma) {
  const x = finiteNumber(px, 0);
  const y = finiteNumber(py, 0);
  const hw = Math.max(finiteNumber(halfW, 0), 0);
  const hh = Math.max(finiteNumber(halfH, 0), 0);
  const rx = readRadii4Px(radiiX);
  const ry = radiiY === undefined ? rx : readRadii4Px(radiiY);
  const s = finiteNumber(sigma, 0);
  if (s <= 0.05) {
    return boxCoveragePx(x, y, hw, hh, rx, ry);
  }
  const lo = Math.max(-hh, y - 4 * s);
  const hi = Math.min(hh, y + 4 * s);
  if (hi <= lo) return 0;
  const mid = 0.5 * (lo + hi);
  const halfSpan = 0.5 * (hi - lo);
  const pdfScale = 0.3989422804014327 / s;
  let sum = 0;
  for (let i = 0; i < SHADOW_GL_NODES; i += 1) {
    const yy = mid + halfSpan * SHADOW_GL12_X[i];
    const [left, right] = roundedBoxSliceBoundsPx(yy, hw, hh, rx, ry);
    if (right > left) {
      const sliceCov = gaussianTail(left - x, s) - gaussianTail(right - x, s);
      const dy = y - yy;
      sum += SHADOW_GL12_W[i] * Math.exp(-0.5 * dy * dy / (s * s)) * sliceCov;
    }
  }
  return Math.min(1, Math.max(0, sum * halfSpan * pdfScale));
}

// CPU mirror of shaveRadiiX / shaveRadiiY. `sideWidths` is [top, right,
// bottom, left] (CSS/device px matched to the radii units); corners TL, TR,
// BR, BL use left/right for the horizontal radius and top/bottom for the
// vertical radius, per CSS Backgrounds inner border-radius rules.
export function innerEllipticalRadiiPx(radiiX, radiiY, sideWidths) {
  const rx = Array.isArray(radiiX) || ArrayBuffer.isView(radiiX) ? radiiX : [0, 0, 0, 0];
  const ry = Array.isArray(radiiY) || ArrayBuffer.isView(radiiY) ? radiiY : rx;
  const w = Array.isArray(sideWidths) || ArrayBuffer.isView(sideWidths) ? sideWidths : [0, 0, 0, 0];
  const top = Math.max(finiteNumber(w[0], 0), 0);
  const right = Math.max(finiteNumber(w[1], 0), 0);
  const bottom = Math.max(finiteNumber(w[2], 0), 0);
  const left = Math.max(finiteNumber(w[3], 0), 0);
  const shave = (v, amount) => Math.max(Math.max(finiteNumber(v, 0), 0) - amount, 0);
  return {
    x: [
      shave(rx[0], left),
      shave(rx[1], right),
      shave(rx[2], right),
      shave(rx[3], left),
    ],
    y: [
      shave(ry[0], top),
      shave(ry[1], top),
      shave(ry[2], bottom),
      shave(ry[3], bottom),
    ],
  };
}

export function borderPerimeterS(localX, localY, halfW, halfH, radii, radiiY) {
  const lx = finiteNumber(localX, 0);
  const ly = finiteNumber(localY, 0);
  const hx = Math.max(finiteNumber(halfW, 0), 0);
  const hy = Math.max(finiteNumber(halfH, 0), 0);
  const rawRadii = Array.isArray(radii) ? radii : [0, 0, 0, 0];
  const rawRadiiY = Array.isArray(radiiY) || ArrayBuffer.isView(radiiY) ? radiiY : rawRadii;
  const g = (pair, i) => Math.max(finiteNumber(pair[i], 0), 0);
  const rxTL = g(rawRadii, 0);
  const rxTR = g(rawRadii, 1);
  const rxBR = g(rawRadii, 2);
  const rxBL = g(rawRadii, 3);
  const ryTL = g(rawRadiiY, 0);
  const ryTR = g(rawRadiiY, 1);
  const ryBR = g(rawRadiiY, 2);
  const ryBL = g(rawRadiiY, 3);
  const arcTL = quarterEllipseArcPx(rxTL, ryTL);
  const arcTR = quarterEllipseArcPx(rxTR, ryTR);
  const arcBR = quarterEllipseArcPx(rxBR, ryBR);
  const arcBL = quarterEllipseArcPx(rxBL, ryBL);
  const topLen = Math.max(2 * hx - rxTL - rxTR, 0);
  const rightLen = Math.max(2 * hy - ryTR - ryBR, 0);
  const bottomLen = Math.max(2 * hx - rxBR - rxBL, 0);
  const leftLen = Math.max(2 * hy - ryBL - ryTL, 0);
  const halfPi = Math.PI / 2;
  const sTR = topLen;
  const sRight = sTR + arcTR;
  const sBR = sRight + rightLen;
  const sBottom = sBR + arcBR;
  const sBL = sBottom + bottomLen;
  const sLeft = sBL + arcBL;
  const sTL = sLeft + leftLen;
  const perim = sTL + arcTL;
  if (perim <= 0) return 0;
  const posX = lx >= 0;
  const posY = ly >= 0;
  const ax = Math.abs(lx);
  const ay = Math.abs(ly);
  const rxQ = posY ? (posX ? rxBR : rxBL) : (posX ? rxTR : rxTL);
  const ryQ = posY ? (posX ? ryBR : ryBL) : (posX ? ryTR : ryTL);
  const arcQ = posY ? (posX ? arcBR : arcBL) : (posX ? arcTR : arcTL);
  let s;
  if (rxQ > 0 && ryQ > 0 && ax > hx - rxQ && ay > hy - ryQ) {
    const cx = posX ? hx - rxQ : -hx + rxQ;
    const cy = posY ? hy - ryQ : -hy + ryQ;
    let ang = Math.atan2((ly - cy) / ryQ, (lx - cx) / rxQ);
    if (ang < 0) ang += 2 * Math.PI;
    if (posY) {
      if (posX) s = sBR + arcBR * ang / halfPi;
      else s = sBL + arcBL * (ang - halfPi) / halfPi;
    } else if (!posX) {
      s = sTL + arcTL * (ang - Math.PI) / halfPi;
    } else {
      if (ang < 3 * halfPi) ang += 2 * Math.PI;
      s = sTR + arcTR * (ang - 3 * halfPi) / halfPi;
    }
  } else if (!posY) {
    if (!posX) s = (hy + ly <= hx + lx) ? (lx + hx - rxTL) : (sLeft + (hy - ryBL - ly));
    else s = (hy + ly <= hx - lx) ? (lx + hx - rxTL) : (sRight + (ly + hy - ryTR));
  } else if (posX) {
    s = (hy - ly <= hx - lx) ? (sBottom + (hx - rxBR - lx)) : (sRight + (ly + hy - ryTR));
  } else {
    s = (hy - ly <= hx + lx) ? (sBottom + (hx - rxBR - lx)) : (sLeft + (hy - ryBL - ly));
  }
  return s - perim * Math.floor(s / perim);
}

// M981: CPU mirror of sampleGradientPremul over an in-memory stop list
// (`stops`: `[{ pos|offset, color: [r,g,b,a] }]` non-premultiplied, as
// packed in the grad table). Interpolation mixes premultiplied rgb
// (`r*a` etc.) and alpha together and returns premultiplied output for the
// ONE / ONE_MINUS_SRC_ALPHA blend pipeline — a transparent stop therefore
// fades its hue out instead of darkening toward gray. Edge behavior
// mirrors the GLSL: `t <= p0` returns the first stop premultiplied,
// `t >= plast` returns the last stop premultiplied, a single stop is
// constant, and a zero-width segment (p1 == p0) resolves to the earlier
// stop's premul color. Positions are walked in authored order (never
// sorted): the first segment whose end position reaches `t` wins.
// Non-finite `t` degrades to the same walk on 0 (first stop when
// p0 >= 0); stops clamp to MAX_GRADIENT_STOPS like the shader loop.
// M1264 parity: every fetched position/color component is sanitized to
// 0 when non-finite (GLSL finiteOr0 / isnan+isinf guards), and a positive
// span below 1e-6 is floored in the denominator on both sides so the
// CPU mirror and the shader never diverge on duplicate/sub-epsilon stops.
export function sampleGradient(startStops, t) {
  const maxStops = GRADIENT_TABLE_LAYOUT.MAX_STOPS;
  if (!Array.isArray(startStops) || !startStops.length) return [0, 0, 0, 0];
  const count = Math.min(startStops.length, maxStops);
  const tt = finiteNumber(t, 0);
  const readStop = (stop) => {
    const color = stop && stop.color && typeof stop.color.length === 'number'
      ? stop.color
      : ZERO_COLOR;
    const a = finiteNumber(color[3], 0);
    const posRaw = stop ? (stop.pos !== undefined ? stop.pos : stop.offset) : undefined;
    return {
      r: finiteNumber(color[0], 0) * a,
      g: finiteNumber(color[1], 0) * a,
      b: finiteNumber(color[2], 0) * a,
      a,
      pos: finiteNumber(posRaw, 0),
    };
  };
  const first = readStop(startStops[0]);
  if (count <= 1 || tt <= first.pos) return [first.r, first.g, first.b, first.a];
  let prev = first;
  for (let i = 1; i < count; i += 1) {
    const cur = readStop(startStops[i]);
    if (tt <= cur.pos) {
      const span = cur.pos - prev.pos;
      const f = span > 0 ? Math.min(1, Math.max(0, (tt - prev.pos) / Math.max(span, 1e-6))) : 0;
      return [
        prev.r + (cur.r - prev.r) * f,
        prev.g + (cur.g - prev.g) * f,
        prev.b + (cur.b - prev.b) * f,
        prev.a + (cur.a - prev.a) * f,
      ];
    }
    prev = cur;
  }
  return [prev.r, prev.g, prev.b, prev.a];
}

// M1264: descriptive alias for the CPU mirror above (same function object,
// re-exported via air-render/index.mjs). Tests pin
// `sampleGradientStopsCpu === sampleGradient` so the mirror has one name
// in gradient-sampling contexts.
export const sampleGradientStopsCpu = sampleGradient;

function finiteNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

// M1484 / Phase D: stencil clip mask geometry shader. The stencil-clip stack
// (stencil-clip.mjs) feeds triangle vertices in layout-frame CSS px through
// options.drawGeometry; this program maps them into the clip target (screen =
// layout - clipScroll) for colorMask(false) stencil writes.
export const STENCIL_CLIP_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'layout(location = 0) in vec2 aPos;',
  'uniform vec2 uViewport;',
  'uniform vec2 uClipScroll;',
  'void main() {',
  '  vec2 screen = aPos - uClipScroll;',
  '  vec2 vp = max(uViewport, vec2(1.0));',
  '  gl_Position = vec4(screen.x / vp.x * 2.0 - 1.0, 1.0 - screen.y / vp.y * 2.0, 0.0, 1.0);',
  '}',
].join('\n');

export const STENCIL_CLIP_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision mediump float;',
  'out vec4 outColor;',
  'void main() {',
  '  outColor = vec4(0.0);',
  '}',
].join('\n');

export const INSTANCE_VERTEX_SHADER = MAIN_VERTEX_SHADER;
export const INSTANCE_FRAGMENT_SHADER = MAIN_FRAGMENT_SHADER;
export const VERTEX_SHADER = MAIN_VERTEX_SHADER;
export const FRAGMENT_SHADER = MAIN_FRAGMENT_SHADER;
export const MAIN_SHADER_SOURCES = Object.freeze({
  vertex: MAIN_VERTEX_SHADER,
  fragment: MAIN_FRAGMENT_SHADER,
  vertexSource: MAIN_VERTEX_SHADER,
  fragmentSource: MAIN_FRAGMENT_SHADER,
});
export const SHADER_SOURCES = MAIN_SHADER_SOURCES;

export const FULLSCREEN_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'out vec2 vUv;',
  'void main() {',
  '  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));',
  '  vUv = p;',
  '  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);',
  '}',
].join('\n');

export const FULLSCREEN_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'uniform highp sampler2D uTexture;',
  'in vec2 vUv;',
  'out vec4 outColor;',
  'void main() {',
  '  outColor = texture(uTexture, vUv);',
  '}',
].join('\n');

export const FULLSCREEN_PASS_VERTEX_SHADER = FULLSCREEN_VERTEX_SHADER;
export const FULLSCREEN_PASS_FRAGMENT_SHADER = FULLSCREEN_FRAGMENT_SHADER;
export const FULLSCREEN_SHADER_SOURCES = Object.freeze({
  vertex: FULLSCREEN_VERTEX_SHADER,
  fragment: FULLSCREEN_FRAGMENT_SHADER,
});
export const FULLSCREEN_PASS_SOURCES = FULLSCREEN_SHADER_SOURCES;
