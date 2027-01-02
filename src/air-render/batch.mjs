/**
 * air-render 实例合批、CPU 实例缓冲（2 的幂扩容 + 帧间复用）与渐变 stops 1D 表构建。
 * 纯 JS：仅依赖 air-contracts 与本地 shaders 常量，可在浏览器 / 宿主 JSVM / Node 中直接运行。
 *
 * 实例字段构造约定（createInstanceFields / writeRenderInstance）：
 * - 接受扁平的规范 spec（rect/x,y,w,h + color/kind/stops/shadow/...），也接受 M520 air-runtime
 *   `buildRenderPlan` 的 plan item 形状（含 `role`、`rect`、`extra`、`gradient`、`shadow` 等字段）。
 * - `aExtra` 槽位布局与 shaders.mjs 顶部注释一致：
 *     BOX：`[borderWidth, 0, 0, 0]`
 *     OUTER_SHADOW / INSET_SHADOW：`[blur, spread, offsetX, offsetY]`（作用于**未外扩**元素盒）
 *     LINEAR_GRAD：`[angleDeg, stopBase, stopCount, borderWidth]`
 *     RADIAL_GRAD：`[rx, ry, centerX, centerY]`，stopBase/stopCount 写入 `aUVRect[0..1]`
 *     CONIC_GRAD（M900，kind=CONTRACT_KIND.CONIC_GRAD=10）：`[fromAngleDeg,
 *       centerOffsetX, centerOffsetY, borderWidth]`，stopBase/stopCount 写入
 *       `aUVRect[0..1]`（与径向同槽）；from/center 经 `conicGradientGeometry`
 *       归一（见下方 M900 段）。
 *     纹理/字形类：`[0, 0, 0, 0]`（未用）
 * - 显式 `aExtra` 是唯一原样写入的四元组；`extra` 只在能识别为 plan item（`role` + `extra` + `rect`）
 *   时按规范槽位解释，其余情况按上述规范槽位解释。
 *   `gradient` / `shadow` / `stops` 总是映射进规范槽位。旧 M520 布局
 *   （影子 `[0, opacity, blur, spread]`、渐变/径向 `[stopCount, opacity, ...]` 且无 stopBase）
 *   无任何生产者产出，`createInstanceFields` 直接抛 TypeError 拒绝。
 * - M520 plan item 的 color 已乘过 opacity（`opacity` 另存于 item.opacity），plan item 形状下不再重复乘 opacity。
 * - M1492 椭圆圆角：`aRadius` 写水平半径 `[rxTL, rxTR, rxBR, rxBL]`，`aRadiusY` 写垂直半径
 *   `[ryTL, ryTR, ryBR, ryBL]`；输入支持拆分字段（`aRadius`/`aRadiusY` 或 `radius`/`radiusY`）与
 *   8 长度交错数组 `[rxTL,ryTL, rxTR,ryTR, rxBR,ryBR, rxBL,ryBL]`。只给水平半径的圆角调用方
 *   （rx == ry）自动镜像到 aRadiusY，保持既有圆角语义逐字节不变。
 * - 渐变 stops 满足 CSS Images §3.4.1：缺失位置在最近已指定邻居间均匀分布，位置单调不减钳制（不排序、不交换颜色）。
 * - 带 stops 且未给 stopBase 时，若有 GradientTableBuilder（RenderBatcher / groupInstances 内部自动提供）
 *   则 intern 进该表并把 stopBase 写入实例槽；`groupInstances` 返回 `gradTable`。
 * - 单个渐变最多 intern/写入 `GRADIENT_TABLE_LAYOUT.MAX_STOPS`（64）个 stops（片元 shader 的
 *   `sampleGradientPremul` 上限）：超长 stops 只保留经 CSS fixup 后的前缀，stopCount 槽位随之钳制，
 *   保证表内容、槽位与 shader 读取一致；`normalizeStops` 本身仍接受任意长度。
 * - 阴影对象 `{ blur, spread, offsetX/offsetY 或 x/y, inset }` 通过 `resolveShadowEncoding` 映射到
 *   INSTANCE_FLAGS 与 aExtra；`aParams.w` 只允许低 7 位 INSTANCE_FLAGS，禁止把 style-contract
 *   `STYLE_U32.FLAGS` 原样拷入（见 shaders.mjs 说明与 sanitizeInstanceFlags）。
 * - 文本描边（M613；M629 收紧）：GLYPH spec 携带 `textStroke: { width, color }`（air-font
 *   emitGlyphQuads 的规范形，或 `{ widthPx, color }`）时置 FLAG_GLYPH_STROKE，
 *   `aExtra = [width, sdfRadiusPx (默认 1.5), 0, 0]`，`aBorderColor` 取描边色。
 *   无描边 / width<=0 / 非有限 / 描边 alpha<=0 spec 保持旧行为（无标志位、aExtra 全零），
 *   与 air-font `normalizeTextStrokeInput` 同口径（alpha 0 描边不绘制）。
 *   spec 级 `strokeWidth`/`strokeColor`（及 `sdfRadiusPx`）别名等价，但只有有限正数
 *   平面 width 才覆盖盒内 width；平面 width 为 0/NaN/Inf/负数时回退盒内 width，
 *   两者皆无效才无描边。width/sdfRadius 钳制到 MAX_TEXT_STROKE_WIDTH_PX，
 *   避免 1e9/Infinity 写入 Float32 实例缓冲。非 GLYPH kind 携带 textStroke 时忽略，不置位。
 *   同 spec 若已置阴影位（M643 R2），描边贡献整体跳过——阴影与描边共用
 *   `aExtra`/`aBorderColor` 槽位且 shader 阴影分支优先，置位会毁掉阴影编码；
 *   真正的阴影+描边组合需两条实例（follow-up F1）。
 *   M923 落实 F1 与宽度口径：stroke width 一律按 CSS px 读取（数值或
 *   "1.6px" 字符串均可，`normalizeTextStrokeSpec` 与本函数同口径），原样
 *   写入 aExtra，绝不在 CPU 侧乘 DPR（shader 的 `vExtra.x * uDpr` 是唯一
 *   缩放点）；0/负/非有限/非 px 宽度与 alpha<=0 描边色均不置位。填充色
 *   透明（a=0）时仅空心描边绘制（M668 既有语义保持）；`-webkit-text-fill-color`
 *   由 render-plan 解析为填充色（color 为 currentColor 时的回退），本层
 *   只消费最终填充色。携带 textShadow 的描边 spec 经
 *   `expandGlyphTextShadowSpecs` 展开为 [阴影晕..., 空心描边副本, 填充]，
 *   描边恒在填充之下（见文本阴影条）；无阴影层、填充可见的描边 spec 经
 *   `expandGlyphStrokeSpecs`（`expandGlyphTextShadowSpecs` 无层路径转调，
 *   故所有展开写路径与 renderer repack 判据一致）展开为
 *   [空心描边副本, 填充]，使 stroke-before-fill 在实例批次顺序中显式
 *   （rev-m923-rc07 P2-2）；填充已透明的空心描边本身即单实例、保持不变；
 *   空心副本剥除 textGradient 载荷只画描边带（渐变填充仍由填充实例的
 *   合并编码绘制）。`writeRenderInstance` 本身仍不展开（同文本阴影口径）。
 * - 描边位打包时对账（M660）：调用方直接置 `GLYPH_STROKE`（flags/aParams）而无
 *   有效描边 spec 时，打包后按「是否真的编码了描边」裁决——合法预打包（GLYPH +
 *   aExtra[0]>0 + aBorderColor.a>0 且无阴影位）原样保留；其余（零 payload、非
 *   GLYPH、与阴影位同置、spec 已被本函数拒绝的 alpha<=0/无效色）清位但不改槽位
 *   内容。未带该位的 spec 行为逐字不变。aParams 已预打包的数组路径（writeRenderInstance
 *   数组入参 / RenderBatcher.batch 的 Float32Array 输入）不经本函数，按原样拷贝。
 * - 渐变透字填充（M820，background-clip:text）：GLYPH spec 携带 `textGradient`
 *   （render-plan 规范形 `{kind, angle, stops:[{offset,color}], repeating?, ...}`、
 *   `{ stops }` 或 stops 数组）与 `textGradientFrame`（元素框 `{x,y,w,h}` /
 *   `[x,y,w,h]` 布局 CSS px，缺省回退字形 rect）时置 GLYPH_GRADIENT_FILL：
 *   stops intern 进 GradientTableBuilder，`aColor=[cx,cy,angle|rx,len|ry]`、
 *   `aRadius=[stopBase,stopCount,mode,0]`（见 shaders.mjs bit8）；repeating 同置
 *   GRADIENT_REPEAT。无有效 stops 保持旧行为；与阴影位互斥（阴影优先、清位）；
 *   可与文本描边共存（描边仍占 aExtra/aBorderColor）。
 * - 渐变重复（M629）：`gradient.repeating === true`（或 spec 级 `repeating`）在显式
 *   `aExtra` 路径同样置 GRADIENT_REPEAT；此前该路径直接透传 aExtra 而丢标志位。
 * - 文本阴影（M700，M684 F6，M1397）：GLYPH spec 携带
 *   `textShadow: [{ x|offsetX, y|offsetY, blur, color }]`（或 flat 元组数组）时，
 *   `RenderBatcher.push` / `groupInstances` 在填充实例之前按 CSS 逆序写出每层
 *   阴影（color 换层色且 alpha 乘填充 alpha、flags=0 纯字形覆盖路径、不带描边）。
 *   M1397 真高斯 splat：绝不放大 quad rect 或改 UV —— 每个阴影子实例保持填充
 *   规格的原始宽高 `[bw, bh]`（1:1 采样，无 UV 拉伸/放大）；blur >= 0.5 时按固定
 *   24-tap 归一化 2D 高斯核（D4 对称极坐标环，sigma=blur/2 即 CSS blur-radius =
 *   2*stddev，tap 半径至 2*sigma）平移副本，逐 tap
 *   alpha_i = 1 - (1 - layerAlpha)^w_i（Σw_i = 1），全重叠处 source-over 合成
 *   峰值精确等于 layerAlpha（永远不过曝），边缘高斯衰减；blur <= 0（及 <0.5
 *   极小 blur）为偏移 (x,y) 的单个自然尺寸硬副本。`textShadowBlurSteps` 仅保留
 *   旧导出兼容，不再参与 rect 放大。带描边字形在文本阴影路径只保留填充规格上的
 *   单个 GLYPH_STROKE 合并 pass（shader 组合分支把描边带压在填充之下；空心
 *   透明填充即只画描边带），不再重复发空心描边副本（修复 0.74 描边复合两次变
 *   0.9324）。`writeRenderInstance` 本身仍单实例原样写；多实例展开走
 *   `writeInstanceWithTextShadow` / `expandGlyphTextShadowSpecs`。已带 box-shadow
 *   编码（`shadow` 对象或阴影标志位）的 spec 不展开。M923 补齐 CSS 字符串层
 *   （"0 0 18px rgba(...)"、多层逗号分隔、"none"、颜色在前/在后）经
 *   `parseTextShadowString` 解析，对象/元组层字符串长度（"12px"）同样按 px 读取；
 *   填充透明但带有效描边的 spec 不再被吞掉阴影（空心标题发光按层 alpha/元素
 *   opacity 全额绘制），无描边的全透明填充保持 M700 原样直通。畸形层（NaN 长度、
 *   负 blur、inset、多余 token）逐层丢弃、永不抛错。
 * - 盒阴影（M741，M730 fruit-ninja B2）：BOX spec 携带
 *   `boxShadow: [{ x|offsetX, y|offsetY, blur, spread, color, inset }]`
 *   （resolver/plan 层数组，单对象或 `[x,y,blur,spread,color]` 元组亦可）时，
 *   `RenderBatcher.push` / `groupInstances` / renderer repack 在填充实例之前按
 *   CSS 逆序写出每层阴影副本（同 rect/radius/matrix，flags 置 OUTER/INSET_SHADOW，
 *   `aExtra=[blur,spread,x,y]`，color 换层色且 alpha 乘元素 opacity）。已带
 *   `shadow` 编码或阴影标志位的 spec 不展开。`expandBoxShadowSpecs` /
 *   `normalizeBoxShadowLayers` / `writeInstanceWithBoxShadow` 为对应导出；
 *   `writeInstanceWithTextShadow` 现统一走组合展开（盒阴影与文本阴影互不影响）。
 * - conic-gradient 填充（M900）：kind=CONTRACT_KIND.CONIC_GRAD（10，见
 *   shaders.mjs —— 冻结契约未列 conic kind，故在 air-render 本地认领 10 并经
 *   `CONTRACT_KIND` 再导出）。`createInstanceFields` 接受
 *   `gradient: { kind:'conic', angleDeg|fromAngleDeg|angle|from, center/centerX/
 *   centerY/cx/cy, stops, repeating? }`（含 M854 `conicProceduralParams` 的输出
 *   形状 `{ kind:'conic', angleDeg, fromAngleDeg, center:{x,y}, stops:[{offset,
 *   color:[r,g,b,a]}] }`，stop 的 `offset|pos|position` 与颜色数组/对象均经
 *   既有 `normalizeStops`/`parseColor` 归一）或裸 spec
 *   `{ kind: 10, fromAngleDeg, centerX, centerY, stops }`。打包槽位：
 *   `aExtra=[fromAngleDeg, centerOffsetX(css px 自盒左上角), centerOffsetY,
 *   borderWidth]`，stopBase/stopCount 入 `aUVRect[0..1]`（径向同槽约定），
 *   stops 经 GradientTableBuilder intern（与线性/径向共用同一 1D 表与
 *   MAX_STOPS 上限）。中心 token（`{type:'keyword',keyword}` /
 *   `{type:'length',length:{value,unit}}` / 关键词或百分比字符串 / 数值 px）
 *   由导出的 `conicGradientGeometry(gradientSpec, boxW, boxH)` 解析为数值偏移；
 *   未给中心即盒中心（`[w/2, h/2]`），未给角度即 0。`repeating` 仍置
 *   GRADIENT_REPEAT 位与其它渐变统一调色板钩子，但 conic 的 t 本就恒在 [0,1)
 *   环绕（shader `conicGradientT`），该位对本 kind 为语义 no-op。
 *   渲染计划挂载点（render-plan 由其它任务负责，本模块只提供干净导出）：
 *   计划层产出 `{ kind: CONTRACT_KIND.CONIC_GRAD, rect, radius, gradient:
 *   { kind:'conic', angleDeg, center, stops, repeating? } }`（或扁平
 *   `{ fromAngleDeg, centerX, centerY, stops }`）时，`createInstanceFields` /
 *   `RenderBatcher.push` / `groupInstances` 即打包落屏，renderer 的 repack
 *   对账（`planItemHasConicGradient`）保证未预 intern 的计划条目经重打包抵达
 *   shader；已预打包的 Float32 实例（无计划条目）按 kind 数值 10 原样透传。
 * - 盒阴影的 kind 门（M772）：LINEAR_GRAD / RADIAL_GRAD 渐变填充同样展开
 *   （shader 阴影分支先于 kind 分支），纹理类 kind 仍不展开。M900 起
 *   CONTRACT_KIND.CONIC_GRAD 同样展开（盒形填充、阴影分支先行，与线性/径向一致）。
 * - CSS outline 空心带（M852，M836 G9；M1435 非 solid 样式）：专用实例（plan
 *   `role: 'outline'`，或裸 spec `outline: { width|outlineWidth, color|outlineColor,
 *   offset|outlineOffset, style }` / `outlineWidths` 平面别名）打包为 BOX kind + OUTLINE
 *   位（bit9），`aExtra = [outlineWidthPx, outlineOffsetPx, outlineStyleCode, 0]`
 *   （outlineStyleCode 取 shaders.mjs OUTLINE_STYLE：0=solid，2=dashed，3=dotted，
 *   4=double，5=groove，6=ridge，7=inset，8=outset；solid 恒为 0，槽位与 M852 逐字节
 *   一致），`aColor` 为描边色与 `aRadius` 为元素边框盒圆角；片元只画外缘（盒+offset+width）
 *   与内缘（盒+offset）之间的环带。`normalizeOutlineSpec` / `expandOutlineSpecs` /
 *   `writeInstanceWithOutline` 为导出；`expandOutlineSpecs` 在填充 spec 前写出描边副本
 *   （描边在下、填充在上），并从所有副本剥除 outline 载荷避免重复展开。
 *   `style` 为 `none/hidden` 或宽度 <=0 / 非有限 / 颜色透明时不绘制（不置位）；
 *   `dashed/dotted/double/groove/ridge/inset/outset` 由片元按 style 码绘制（dashed/dotted
 *   复用 M1391 边框弧长虚线/点线周期，double 两条 width/3 实线带 + width/3 透明缝，
 *   groove/ridge/inset/outset 双色明暗）；`auto` 仍声明但不绘制（平台焦点环语义，文档明示）。
 *   阴影位与 OUTLINE 位同置时阴影优先并清掉 OUTLINE 位（shader 阴影分支先行），打包
 *   对账同 M660/M820：无合法描边载荷的裸 OUTLINE 位一律清位、槽位逐字不变。
 *   render-plan 挂载点：M850 不在本 scope 内，render-plan 尚未产出 outline item
 *   时，本 helper 即为其消费契约——产出 `role: 'outline'` 纯带 item（`extra =
 *   [widthPx, offsetPx, styleCode|styleName, 0]`，`color` 为描边色，`radius` 为元素圆角，
 *   也可用扁平 `outlineStyle`），或在填充 item 上携带 `outline` 对象（`{ width|
 *   outlineWidth, color|outlineColor, offset|outlineOffset, style }`，扁平 outlineWidths
 *   同理），renderer 的 repack（`planItemHasOutline`）与本模块的组合展开保证它落屏。
 * - 颜色函数（M1446 收敛；M559 kernel-only 切换）：`parseColor` 的字符串解析
 *   只委托已绑定的 value-core adapter `parseColor`（Rust values-parse 内核
 *   `air_style_value_parse_color`，含 color-mix 与命名色），不导入也不回退
 *   已退役 legacy JS 值解析器，也不使用字符串结果缓存；未绑定 adapter 时抛类型化
 *   `ValueCoreAdapterError` 拒绝服务（fail closed）。仅保留数组/`{r,g,b,a}`
 *   入参透传与本层无效 CSS 抛错契约（内核返回 null 时，畸形颜色函数/hex 形态抛
 *   RangeError、其余无效 CSS/非颜色输入抛 TypeError）；`currentColor` 在裸 spec
 *   无计算色时仍抛 TypeError（显式传入第二参 currentColor 时经内核解析）。
 *   所有 catch 原样重抛 `ValueCoreAdapterError`，内核故障（如 status 11 OOB）
 *   与未绑定错误绝不降级为默认色；仅无效 CSS（内核 null）在阴影/描边/轮廓等
 *   归一化层保持既有的降级行为（如阴影层不透明黑，见 resolveShadowLayerColor）。
 * - 原生表单控件（M873，M836 G16/G23）：裸 spec 携带 `formControl` 声明
 *   `{ kind: 'range'|'checkbox'|'radio', fraction|checked|indeterminate|
 *   dotScale, accentColor|color, trackColor|baseColor, borderColor,
 *   borderWidth, thumb... , disabled }`（也可 `role: 'form-control'` 纯原语
 *   item，或扁平 `accentColor`/`formControlKind` 别名）打包为 BOX kind +
 *   FORM_CONTROL 位（bit10）：range 展开为 track（mode0，aColor 轨道基色、
 *   aBorderColor accent 已填充段）+ thumb（mode1，pill/circle，靠 aRadius，
 *   aBorderColor 为描边色，aExtra.w 为边宽）；checkbox 展开为单实例
 *   （mode2，勾/横杠 SDF 取 aBorderColor，checked 时盒底经
 *   `accentColor` token 写 aColor——由展开层改写副本 color 后打包）、radio
 *   展开为单实例（mode3，圆 SDF，中心点取 aBorderColor）。`normalizeFormControlSpec` /
 *   `expandFormControlSpecs` / `writeInstanceWithFormControl` 为导出；
 *   `expandFormControlSpecs` 在填充前写出 track/thumb/标记副本，并从所有副本
 *   剥除声明避免重复展开。`disabled` 时 accent 不着色（轨道已填充段与
 *   checkbox accent 底改走透明标记 -> 只剩基色）。焦点环不走 FORM_CONTROL，复用 OUTLINE
 *   位空心带（见 normalizeOutlineSpec，offset 为正环在控件外）。
 *   render-plan 挂载点：M873 不在本 scope 内，render-plan 尚未产出控件 item
 *   时，本 helper 即为其消费契约——产出纯原语 item（`role: 'form-control'`，
 *   `extra = [mode, fraction|checked, indeterminate|dotScale, borderWidth]`，
 *   `color` 为基色、`borderColor` 为 accent/标记色、`radius` 为控件圆角），
 *   或在控件盒 item 上携带 `formControl` 对象，renderer 的 repack
 *   （`planItemHasFormControl`）与本模块的组合展开保证它落屏。
 * - 非均匀边框（M996，M967 §4 #4 / §5 #5）：盒形 spec 携带逐边宽度
 *   `borderWidths: [top, right, bottom, left]`（CSS px；render-plan 的
 *   style 级 4 元组）且四边不全相等时，`RenderBatcher.push` /
 *   `groupInstances` / renderer repack 在打包前把描边展开：填充副本
 *   （`borderWidth` 剥为 0、`extra` 归零）先行，随后每条非零边一条
 *   纯填充条带副本（四角互不重叠切分，见 `expandPerSideBorderSpecs`），
 *   条带本身按纯 BOX 填充打包（`aColor = borderColor`、`aExtra[0] = 0`
 *   描边宽度、`aBorderColor` 透明），绝不复用四边 ring（否则条带厚度等于
 *   ring 宽度会把内环 SDF 塌缩到条带中线）。匀边（四边相等，
 *   含全零与标量 `borderWidth`）保持旧单实例 fast path 逐字不变；
 *   160 字节实例步长与 shader 布局不变。四边皆零且标量亦零时不展开、
 *   不改 `extra`（旧行为）。逐边色（`borderColors`，`[top, right, bottom,
 *   left]` 四元组）在至少一边颜色可见地不同于另一边时同样展开：每条
 *   条带取该边颜色，全透明边不生成条带，四色等价（含四色皆透明）保持
 *   原单实例路径逐字不变；条带几何与非均匀宽度路径完全一致。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  CONIC_GRAD_KIND,
  CONTRACT_KIND,
  GRADIENT_TABLE_LAYOUT,
  TEXTURE_UNIT_GRAD,
  TEXTURE_UNIT_CLIP,
  MAX_CLIP_POLYGON_POINTS,
  DEFAULT_CLIP_POLYGON_CAPACITY,
  CLIP_SHAPE_KIND,
  CLIP_FILL_RULE,
  CLIP_TABLE_LAYOUT,
  CLIP_TABLE_WIDTH,
  clipTableWidthTexelsForMaxPoints,
  OUTLINE_STYLE,
} from './shaders.mjs';
import {
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../air-style/value-core-adapter.mjs';

// gl-state-tracker installs this non-enumerable symbol bridge on seeded
// contexts; batch.mjs's import allowlist is frozen, so the cache is consulted
// through the symbol and falls back to raw getParameter whenever it is absent
// or the context is not fully managed.
const TRACKER_BRIDGE_SYMBOL = Symbol.for('air.gl-state-tracker.bridge');

function trackerBridgeOf(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return null;
  try {
    const bridge = gl[TRACKER_BRIDGE_SYMBOL];
    return bridge && typeof bridge.isFullyTracked === 'function' && typeof bridge.readCached === 'function'
      ? bridge
      : null;
  } catch {
    return null;
  }
}

const ATTRIB_OFFSETS_BY_NAME = /* @__PURE__ */ Object.freeze(
  INSTANCE_ATTRIBS.reduce((map, attrib) => {
    if (map[attrib.name] === undefined) map[attrib.name] = attrib.offsetFloats;
    return map;
  }, Object.create(null)),
);

function attribOffset(name) {
  const offset = ATTRIB_OFFSETS_BY_NAME[name];
  if (offset !== undefined) return offset;
  throw new Error(`air-render: missing contract attribute ${name}`);
}

export const MAX_TEXT_STROKE_WIDTH_PX = 1024;

// M923: bounds for the text-stroke / text-shadow CPU-side emission.
// Stroke width is consumed in CSS px (the shader multiplies by uDpr once);
// values are clamped here (not scaled) so a CSS-px width cannot be
// device-scaled twice. Shadow blur layers expand to at most this many
// stepped halos per CSS layer, keeping draw count bounded.
export const MAX_TEXT_SHADOW_BLUR_PX = 256;
export const MAX_TEXT_SHADOW_HALO_STEPS = 8;
export const MIN_TEXT_SHADOW_HALO_ALPHA = 1 / 64;
// M1397: bounded 2D Gaussian splat kernel for text-shadow. 24 deterministic
// taps in three D4-symmetric polar rings (4 inner / 8 middle / 12 outer)
// scaled by sigma = blur / 2 (CSS blur-radius = 2 * standard deviation), all
// inside 2 * sigma. Weights are normalized to sum to exactly 1 so the
// multiplicative composite alpha 1 - Π(1 - a_i) is exactly layerAlpha
// wherever every tap overlaps: never over-bright, natural 1:1 quad size.
export const TEXT_SHADOW_SPLAT_TAPS = 24;
export const TEXT_SHADOW_SPLAT_MIN_BLUR_PX = 0.5;
const TEXT_SHADOW_SPLAT_KERNEL = (() => {
  const rings = [
    { radius: 2.0, count: 12, phaseDeg: 15 },
    { radius: 1.1, count: 8, phaseDeg: 0 },
    { radius: 0.5, count: 4, phaseDeg: 45 },
  ];
  const raw = [];
  for (const ring of rings) {
    for (let k = 0; k < ring.count; k += 1) {
      const angle = ((ring.phaseDeg + (360 * k) / ring.count) * Math.PI) / 180;
      const ux = Math.cos(angle) * ring.radius;
      const uy = Math.sin(angle) * ring.radius;
      raw.push({ ux, uy, w: Math.exp(-(ux * ux + uy * uy) / 2) });
    }
  }
  const sum = raw.reduce((acc, tap) => acc + tap.w, 0);
  return Object.freeze(raw.map((tap) => Object.freeze({ ux: tap.ux, uy: tap.uy, w: tap.w / sum })));
})();

// M852: CSS outline widths clamp to the same Float32-safe bound as text
// stroke; offsets (which may be negative) clamp to a wider symmetric bound.
export const MAX_OUTLINE_WIDTH_PX = 1024;
export const MAX_OUTLINE_OFFSET_PX = 4096;

// M873: form-control border widths clamp like outline widths; fractions,
// booleans and dotScale are unitless and clamp01'd in the normalizer.
export const MAX_FORM_CONTROL_BORDER_PX = 1024;

export const FORM_CONTROL_MODE = Object.freeze({
  RANGE_TRACK: 0,
  RANGE_THUMB: 1,
  CHECKBOX: 2,
  RADIO: 3,
});

const OFF_PARAMS = attribOffset('aParams');
const DEFAULT_GRAD_KEY = Object.freeze({ defaultGradTable: true });
// M51: shared readVec4 fallback defaults. readVec4 always returns a fresh
// array (new literal or fallback.slice()), so these are never returned or
// mutated and save one throwaway array per instance field build.
const VEC4_ZERO = Object.freeze([0, 0, 0, 0]);
const VEC4_IDENTITY = Object.freeze([1, 0, 0, 1]);
const VEC4_CLIP_NONE = Object.freeze([0, 0, -1, 0]);
const VEC4_UV_DEFAULT = Object.freeze([0, 0, 1, 1]);
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const ownProperty = Object.prototype.hasOwnProperty;
const hasOwn = (obj, key) => obj !== null && obj !== undefined && ownProperty.call(obj, key);

// M37: shared own-property field reader for the hot instance-preparation path
// (createInstanceFields / extractStops / normalizeOutlinePackSpec). Same
// precedence as the per-call closures it replaces: an own outer value wins,
// then the nested `fields` object; hostile getters propagate exactly as
// before (callers keep their own try/catch guards).
function pickOwn(spec, inner, key) {
  // M778: one property read per level (own guard first, then a single value
  // read) instead of reading the value twice when it is defined.
  if (spec != null && ownProperty.call(spec, key)) {
    const outer = spec[key];
    if (outer !== undefined) return outer;
  }
  if (inner && ownProperty.call(inner, key)) {
    const nested = inner[key];
    if (nested !== undefined) return nested;
  }
  return undefined;
}

// M837: fixed-key field readers give V8 monomorphic named property loads
// (spec.rect, inner.rect) instead of megamorphic spec[key] lookups through
// the shared pickOwn key parameter. Same own-property precedence and single
// read per level as pickOwn.
function pickF_aBorderColor(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aBorderColor')) { const v = spec.aBorderColor; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aBorderColor')) { const v = inner.aBorderColor; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aColor(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aColor')) { const v = spec.aColor; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aColor')) { const v = inner.aColor; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aExtra(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aExtra')) { const v = spec.aExtra; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aExtra')) { const v = inner.aExtra; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aMatLoc1(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aMatLoc1')) { const v = spec.aMatLoc1; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aMatLoc1')) { const v = inner.aMatLoc1; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aMatLoc2(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aMatLoc2')) { const v = spec.aMatLoc2; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aMatLoc2')) { const v = inner.aMatLoc2; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aParams(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aParams')) { const v = spec.aParams; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aParams')) { const v = inner.aParams; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aPosSize(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aPosSize')) { const v = spec.aPosSize; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aPosSize')) { const v = inner.aPosSize; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aRadius(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aRadius')) { const v = spec.aRadius; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aRadius')) { const v = inner.aRadius; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aRadiusY(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aRadiusY')) { const v = spec.aRadiusY; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aRadiusY')) { const v = inner.aRadiusY; if (v !== undefined) return v; }
  return undefined;
}
function pickF_aUVRect(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'aUVRect')) { const v = spec.aUVRect; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'aUVRect')) { const v = inner.aUVRect; if (v !== undefined) return v; }
  return undefined;
}
function pickF_auxHandle(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'auxHandle')) { const v = spec.auxHandle; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'auxHandle')) { const v = inner.auxHandle; if (v !== undefined) return v; }
  return undefined;
}
function pickF_borderColor(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'borderColor')) { const v = spec.borderColor; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'borderColor')) { const v = inner.borderColor; if (v !== undefined) return v; }
  return undefined;
}
function pickF_borderWidth(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'borderWidth')) { const v = spec.borderWidth; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'borderWidth')) { const v = inner.borderWidth; if (v !== undefined) return v; }
  return undefined;
}
function pickF_color(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'color')) { const v = spec.color; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'color')) { const v = inner.color; if (v !== undefined) return v; }
  return undefined;
}
function pickF_extra(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'extra')) { const v = spec.extra; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'extra')) { const v = inner.extra; if (v !== undefined) return v; }
  return undefined;
}
function pickF_flags(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'flags')) { const v = spec.flags; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'flags')) { const v = inner.flags; if (v !== undefined) return v; }
  return undefined;
}
function pickF_gradient(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'gradient')) { const v = spec.gradient; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'gradient')) { const v = inner.gradient; if (v !== undefined) return v; }
  return undefined;
}
function pickF_kind(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'kind')) { const v = spec.kind; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'kind')) { const v = inner.kind; if (v !== undefined) return v; }
  return undefined;
}
function pickF_matrix(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'matrix')) { const v = spec.matrix; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'matrix')) { const v = inner.matrix; if (v !== undefined) return v; }
  return undefined;
}
function pickF_origin(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'origin')) { const v = spec.origin; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'origin')) { const v = inner.origin; if (v !== undefined) return v; }
  return undefined;
}
function pickF_radius(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'radius')) { const v = spec.radius; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'radius')) { const v = inner.radius; if (v !== undefined) return v; }
  return undefined;
}
function pickF_radiusY(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'radiusY')) { const v = spec.radiusY; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'radiusY')) { const v = inner.radiusY; if (v !== undefined) return v; }
  return undefined;
}
function pickF_rect(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'rect')) { const v = spec.rect; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'rect')) { const v = inner.rect; if (v !== undefined) return v; }
  return undefined;
}
function pickF_repeating(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'repeating')) { const v = spec.repeating; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'repeating')) { const v = inner.repeating; if (v !== undefined) return v; }
  return undefined;
}
function pickF_resolvedClipPath(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'resolvedClipPath')) { const v = spec.resolvedClipPath; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'resolvedClipPath')) { const v = inner.resolvedClipPath; if (v !== undefined) return v; }
  return undefined;
}
function pickF_shadow(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'shadow')) { const v = spec.shadow; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'shadow')) { const v = inner.shadow; if (v !== undefined) return v; }
  return undefined;
}
function pickF_texOrAtlasPage(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'texOrAtlasPage')) { const v = spec.texOrAtlasPage; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'texOrAtlasPage')) { const v = inner.texOrAtlasPage; if (v !== undefined) return v; }
  return undefined;
}
function pickF_uvRect(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'uvRect')) { const v = spec.uvRect; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'uvRect')) { const v = inner.uvRect; if (v !== undefined) return v; }
  return undefined;
}
function pickF_x(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'x')) { const v = spec.x; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'x')) { const v = inner.x; if (v !== undefined) return v; }
  return undefined;
}
function pickF_y(spec, inner) {
  if (spec != null && ownProperty.call(spec, 'y')) { const v = spec.y; if (v !== undefined) return v; }
  if (inner != null && ownProperty.call(inner, 'y')) { const v = inner.y; if (v !== undefined) return v; }
  return undefined;
}

// M778: module-level scratch results for createInstanceFields' synchronous
// helpers (gradient stop slots, origin token pair) so the hot path allocates
// no throwaway pair objects; callers consume them before the next call.
const GRADIENT_STOP_SLOTS = { stopBase: 0, stopCount: 0 };
const ORIGIN_TOKEN_PAIR = { xTok: undefined, yTok: undefined };

// M51: carrier-key probe for the spec expanders. Every expander returns the
// identity `[spec]` unless the spec (or its nested `fields`) carries one of
// its declaration keys; probing the union once (own-property reads on the
// spec, `in` on the nested fields object — no getter invocation) lets a plain
// BOX/GLYPH instance skip the per-expander closures, kind resolution and
// array allocations. A prototype hit is a conservative false positive that
// falls through to the full path, so results stay byte-identical; any hostile
// trap also degrades to the full path.
const SHADOW_EXPANSION_KEYS = Object.freeze([
  'formControl', 'accentColor', 'formControlKind', 'formFraction', 'checked', 'indeterminate',
  'boxShadow', 'boxShadows',
  'outline', 'outlineWidth', 'outlineColor', 'outlineOffset', 'outlineStyle',
  'borderWidths', 'borderWidthTop', 'borderWidthRight', 'borderWidthBottom', 'borderWidthLeft',
  'borderColors',
  'textShadow', 'textShadows', 'textStroke', 'strokeWidth', 'strokeColor',
]);
const BOX_SHADOW_KEYS = Object.freeze(['boxShadow', 'boxShadows']);
const OUTLINE_KEYS = Object.freeze(['outline', 'outlineWidth', 'outlineColor', 'outlineOffset', 'outlineStyle']);
const FORM_CONTROL_KEYS = Object.freeze(['formControl', 'accentColor', 'formControlKind', 'formFraction', 'checked', 'indeterminate']);
const PER_SIDE_BORDER_KEYS = Object.freeze(['borderWidths', 'borderWidthTop', 'borderWidthRight', 'borderWidthBottom', 'borderWidthLeft', 'borderColors']);
const GLYPH_TEXT_SHADOW_KEYS = Object.freeze(['textShadow', 'textShadows', 'textStroke', 'strokeWidth', 'strokeColor']);
const TEXT_STROKE_KEYS = Object.freeze(['textStroke', 'strokeWidth', 'strokeColor']);
const SHADOW_SPLIT_WS_RE = /\s/;
const ORIGIN_SPLIT_RE = /[\s,]+/;
const ORIGIN_LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/;
const SHADOW_LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(px)?$/i;
const CONIC_LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/i;
const CONIC_WS_RE = /\s+/;
const CONIC_AT_DESCRIPTOR_RE = /^at\s+([\s\S]+)$/i;
const CONIC_STYLE_INT_RE = /^[+-]?\d+$/;

function pickOuterOnce(spec, key) {
  try {
    if (spec != null && ownProperty.call(spec, key)) {
      const outer = spec[key];
      if (outer !== undefined) return outer;
    }
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; }
  return undefined;
}

function pickLenient(spec, inner, key) {
  const outer = pickOuterOnce(spec, key);
  if (outer !== undefined) return outer;
  try {
    if (inner != null && ownProperty.call(inner, key)) {
      const nested = inner[key];
      if (nested !== undefined) return nested;
    }
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; }
  return undefined;
}

function pickPlain(spec, inner, key) {
  if (spec != null && ownProperty.call(spec, key)) {
    const outer = spec[key];
    if (outer !== undefined) return outer;
  }
  if (inner != null && ownProperty.call(inner, key)) {
    const nested = inner[key];
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function hasAnyCarrierKey(spec, inner, keys) {
  // Outer carriers are read through hasOwn by every expander; nested
  // carriers may be read by direct property access (prototype-inclusive),
  // so `in` on the nested object stays conservative and is only paid when a
  // nested `fields` object exists.
  if (spec != null) {
    for (let i = 0; i < keys.length; i += 1) {
      if (ownProperty.call(spec, keys[i])) return true;
    }
  }
  if (inner) {
    for (let i = 0; i < keys.length; i += 1) {
      if (keys[i] in inner) return true;
    }
  }
  return false;
}

function readNestedFields(spec) {
  try {
    return spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

export function nextPowerOfTwo(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return 1;
  let p = 1;
  const target = Math.ceil(n);
  while (p < target && p < 0x40000000) p *= 2;
  while (p < target) p *= 2;
  return p;
}

function finiteOr(value, fallback) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return fallback;
    const n = Number(t);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

// M772: shared shadow-layer color resolution for both normalizers. Every
// color string goes through kernel-backed parseColor. A bare `currentColor`
// with no computed element color is rejected by the kernel (adapter null ->
// TypeError) and degrades to opaque black (the pre-M772 behaviour), as does
// any other invalid CSS color. ValueCoreAdapterError (kernel fault or
// unbound adapter) always rethrows — never degraded to black.
function resolveShadowLayerColor(colorRaw) {
  if (colorRaw === undefined || colorRaw === null) return [0, 0, 0, 1];
  try {
    return parseColor(colorRaw);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [0, 0, 0, 1];
  }
}

// Batch color contract (M559 kernel-only): Array / typed-array and {r,g,b,a}
// inputs keep their historical passthrough (finite-checked, clamped, alpha
// defaulting to 1) without touching the value-core provider. Every string
// parses through the bound value-core adapter `parseColor` (Rust values-parse
// kernel `air_style_value_parse_color`) only — no retired legacy JS value
// parser import and no JS oracle fallback. When no adapter is bound,
// requireValueCoreAdapter throws a typed ValueCoreAdapterError (MISSING_EXPORTS)
// before any kernel call.
// Adapter null (kernel status 1/2 under default non-strict options) is an
// invalid CSS color and keeps the historical error split: strings shaped like
// a color function/hex throw RangeError, everything else throws TypeError.
// Typed ValueCoreAdapterError faults (status 3/4/11/12, traps, structural
// failures) propagate untouched. There is no string result memo: every string
// parse calls the kernel, so results can never bypass the kernel or leak
// across different currentColor contexts.
const COLOR_FUNCTION_SHAPE_RE = /^(?:#|rgba?\s*\(|hsla?\s*\(|hwb\s*\(|lab\s*\(|lch\s*\(|oklab\s*\(|oklch\s*\(|color\s*\(|color-mix\s*\()/i;

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS parser fallback)`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation, reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter;
}

function adapterCurrentColorOption(currentColor) {
  if (currentColor === null || currentColor === undefined) return null;
  if (typeof currentColor === 'string') return currentColor;
  if (typeof currentColor === 'object' && !Array.isArray(currentColor) && !ArrayBuffer.isView(currentColor)) {
    const r = currentColor.r;
    const g = currentColor.g;
    const b = currentColor.b;
    const a = currentColor.a === undefined ? 1 : currentColor.a;
    if (typeof r === 'number' && Number.isFinite(r)
      && typeof g === 'number' && Number.isFinite(g)
      && typeof b === 'number' && Number.isFinite(b)
      && typeof a === 'number' && Number.isFinite(a)) {
      return { r, g, b, a };
    }
  }
  return null;
}

function parseColorStringViaKernel(text, currentColor) {
  const adapter = requireValueCoreAdapter('parseColor');
  const option = adapterCurrentColorOption(currentColor);
  const parsed = option === null
    ? adapter.parseColor(text)
    : adapter.parseColor(text, { currentColor: option });
  return parsed === null || parsed === undefined
    ? null
    : [parsed.r, parsed.g, parsed.b, parsed.a];
}

export function parseColor(input, currentColor = null) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length < 3) throw new RangeError('parseColor: expected at least 3 components');
    return [
      clamp01(finiteOr(input[0], 0)),
      clamp01(finiteOr(input[1], 0)),
      clamp01(finiteOr(input[2], 0)),
      clamp01(input.length > 3 ? finiteOr(input[3], 1) : 1),
    ];
  }
  if (input && typeof input === 'object') {
    return [
      clamp01(finiteOr(input.r, 0)),
      clamp01(finiteOr(input.g, 0)),
      clamp01(finiteOr(input.b, 0)),
      clamp01(input.a !== undefined ? finiteOr(input.a, 1) : 1),
    ];
  }
  if (typeof input === 'string') {
    const out = parseColorStringViaKernel(input, currentColor);
    if (out) return out;
    // The kernel rejected the string as invalid CSS; the regex only
    // classifies the error type (color-function/hex shape -> RangeError,
    // otherwise TypeError), preserving historical batch semantics.
    if (COLOR_FUNCTION_SHAPE_RE.test(input.trim())) {
      throw new RangeError(`parseColor: invalid functional color ${input}`);
    }
  }
  throw new TypeError('parseColor: unsupported color value');
}

// parseColor writing into `out[offset..offset+4)` without allocating a fresh
// 4-element array for array/typed-array/object inputs (hot stop loops).
function parseColorInto(input, out, offset) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length < 3) throw new RangeError('parseColor: expected at least 3 components');
    out[offset] = clamp01(finiteOr(input[0], 0));
    out[offset + 1] = clamp01(finiteOr(input[1], 0));
    out[offset + 2] = clamp01(finiteOr(input[2], 0));
    out[offset + 3] = clamp01(input.length > 3 ? finiteOr(input[3], 1) : 1);
    return;
  }
  if (input && typeof input === 'object') {
    out[offset] = clamp01(finiteOr(input.r, 0));
    out[offset + 1] = clamp01(finiteOr(input.g, 0));
    out[offset + 2] = clamp01(finiteOr(input.b, 0));
    out[offset + 3] = clamp01(input.a !== undefined ? finiteOr(input.a, 1) : 1);
    return;
  }
  const c = parseColor(input);
  out[offset] = c[0];
  out[offset + 1] = c[1];
  out[offset + 2] = c[2];
  out[offset + 3] = c[3];
}

export const parseColorRGBA = parseColor;

function readStopPosition(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (t === '') return undefined;
    if (t.endsWith('%')) {
      const v = Number(t.slice(0, -1));
      return Number.isFinite(v) ? v / 100 : undefined;
    }
    const v = Number(t);
    return Number.isFinite(v) ? v : undefined;
  }
  return undefined;
}

function parseStopEntry(raw, index) {
  let colorValue;
  let posRaw;
  if (typeof raw === 'string') {
    colorValue = raw;
  } else if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length >= 5 && typeof raw[0] === 'number') {
      colorValue = raw;
      posRaw = raw[4];
    } else if (raw.length === 2 && typeof raw[0] === 'number'
      && (Array.isArray(raw[1]) || ArrayBuffer.isView(raw[1]) || typeof raw[1] === 'string' || (raw[1] && typeof raw[1] === 'object'))) {
      colorValue = raw[1];
      posRaw = raw[0];
    } else if (raw.length === 2 && (Array.isArray(raw[0]) || ArrayBuffer.isView(raw[0]) || typeof raw[0] === 'string' || (raw[0] && typeof raw[0] === 'object'))) {
      colorValue = raw[0];
      posRaw = raw[1];
    } else if (raw.length >= 3) {
      colorValue = raw;
      posRaw = undefined;
    } else {
      throw new TypeError(`gradient stop[${index}]: unsupported stop entry`);
    }
  } else if (raw && typeof raw === 'object') {
    if (hasOwn(raw, 'color')) colorValue = raw.color;
    else colorValue = raw;
    posRaw = raw.pos ?? raw.offset ?? raw.position;
  } else {
    throw new TypeError(`gradient stop[${index}]: unsupported stop entry`);
  }
  return { color: parseColor(colorValue), pos: readStopPosition(posRaw) };
}

/**
 * CSS Images §3.4.1 color stop fixup:
 * - first/last omitted positions default to 0 / 1;
 * - omitted interior positions are evenly distributed between nearest specified neighbors;
 * - positions are clamped non-decreasing into [0, 1] (never sorted/reordered; colors keep their order).
 * Accepts stop entries: string color, `{ color, pos|offset|position }`, `{ r, g, b, a, pos }`,
 * `[r, g, b, a, pos]`, `[color, pos]`, `[r, g, b, a]`.
 */
// Allocation-free core shared by normalizeStops (object materialization) and
// GradientTableBuilder.addStops (flat scratch buffers). Writes positions for
// all n stops (NaN marks an omitted position until the CSS fixup pass) and
// colors for the first min(n, keep) stops; `discard` is a 4-slot sink that
// still validates colors past `keep`. Scratch arrays are caller-owned and
// never handed back to callers.
function readNormalizedStops(stops, keep, pos, colors, discard) {
  if (!stops || typeof stops.length !== 'number' || stops.length < 1) {
    throw new RangeError('gradient stops: expected a non-empty array');
  }
  const n = stops.length;
  if (n !== Math.floor(n)) throw new RangeError('Invalid array length');
  const keepCount = n < keep ? n : keep;
  for (let i = 0; i < n; i += 1) {
    const raw = stops[i];
    let colorValue;
    let posRaw;
    if (typeof raw === 'string') {
      colorValue = raw;
    } else if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length >= 5 && typeof raw[0] === 'number') {
        colorValue = raw;
        posRaw = raw[4];
      } else if (raw.length === 2 && typeof raw[0] === 'number'
        && (Array.isArray(raw[1]) || ArrayBuffer.isView(raw[1]) || typeof raw[1] === 'string' || (raw[1] && typeof raw[1] === 'object'))) {
        colorValue = raw[1];
        posRaw = raw[0];
      } else if (raw.length === 2 && (Array.isArray(raw[0]) || ArrayBuffer.isView(raw[0]) || typeof raw[0] === 'string' || (raw[0] && typeof raw[0] === 'object'))) {
        colorValue = raw[0];
        posRaw = raw[1];
      } else if (raw.length >= 3) {
        colorValue = raw;
        posRaw = undefined;
      } else {
        throw new TypeError(`gradient stop[${i}]: unsupported stop entry`);
      }
    } else if (raw && typeof raw === 'object') {
      if (hasOwn(raw, 'color')) colorValue = raw.color;
      else colorValue = raw;
      posRaw = raw.pos ?? raw.offset ?? raw.position;
    } else {
      throw new TypeError(`gradient stop[${i}]: unsupported stop entry`);
    }
    if (i < keepCount) parseColorInto(colorValue, colors, i * 4);
    else parseColorInto(colorValue, discard, 0);
    const p = readStopPosition(posRaw);
    pos[i] = p === undefined ? NaN : p;
  }
  if (Number.isNaN(pos[0])) pos[0] = 0;
  if (n > 1 && Number.isNaN(pos[n - 1])) pos[n - 1] = 1;

  let i = 0;
  while (i < n) {
    if (!Number.isNaN(pos[i])) {
      i += 1;
      continue;
    }
    const prev = i - 1;
    let next = i;
    while (next < n && Number.isNaN(pos[next])) next += 1;
    if (prev < 0 || next >= n) break;
    const p0 = pos[prev];
    const p1 = pos[next];
    const span = next - prev;
    for (let k = i; k < next; k += 1) pos[k] = p0 + ((p1 - p0) * (k - prev)) / span;
    i = next;
  }

  let prevPos = 0;
  for (let k = 0; k < n; k += 1) {
    let p = clamp01(finiteOr(pos[k], 0));
    if (p < prevPos) p = prevPos;
    pos[k] = p === 0 ? 0 : p;
    prevPos = p;
  }
  return n;
}

export function normalizeStops(stops) {
  if (!stops || typeof stops.length !== 'number' || stops.length < 1) {
    throw new RangeError('gradient stops: expected a non-empty array');
  }
  const n = stops.length;
  const pos = new Float64Array(n);
  const colors = new Float64Array(n * 4);
  const discard = new Float64Array(4);
  readNormalizedStops(stops, n, pos, colors, discard);
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const c = i * 4;
    out[i] = {
      color: [colors[c], colors[c + 1], colors[c + 2], colors[c + 3]],
      pos: pos[i],
    };
  }
  return out;
}

// Same dedup key as the historical per-stop template join, built directly
// from the flat scratch buffers (no intermediate parts array).
function stopsKey(colors, pos, count) {
  let key = '';
  for (let i = 0; i < count; i += 1) {
    const c = i * 4;
    const part = `${pos[i]}:${colors[c]},${colors[c + 1]},${colors[c + 2]},${colors[c + 3]}`;
    key = i === 0 ? part : `${key}|${part}`;
  }
  return key;
}

export class GradientTableBuilder {
  constructor(options = {}) {
    const initialTexels = options.initialTexels !== undefined ? options.initialTexels : 128;
    const capTexels = nextPowerOfTwo(Math.max(2, initialTexels));
    this._data = new Float32Array(capTexels * 4);
    this._map = new Map();
    this._stopCount = 0;
    this._seededStopCount = 0;
    this._stopPos = null;
    this._stopColors = null;
    this._stopDiscard = new Float64Array(4);
    this._stopsBusy = false;
    this.version = 1;
    this._descriptor = {
      data: this._data,
      width: capTexels,
      height: 1,
      usedTexels: 0,
      texelCount: 0,
      stopCount: 0,
      version: this.version,
      texelsPerStop: GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP,
      floatsPerStop: GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP,
    };
  }

  get stopCount() {
    return this._stopCount;
  }

  get capacityTexels() {
    return this._data.length / 4;
  }

  get data() {
    return this._data;
  }

  // Normalized shape stored at `slot` (for stencil clip geometry / diagnostics).
  shapeAt(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this._shapes.length) return null;
    const shape = this._shapes[slot];
    if (!shape) return null;
    if (shape.type === 'polygon') {
      return { type: 'polygon', fillRule: shape.fillRule, points: shape.points.map((pt) => [pt[0], pt[1]]) };
    }
    if (shape.type === 'inset') {
      return {
        type: 'inset',
        rect: shape.rect.slice(),
        round: {
          horizontal: shape.round.horizontal.slice(),
          vertical: shape.round.vertical.slice(),
        },
      };
    }
    if (shape.type === 'circle') return { type: 'circle', center: shape.center.slice(), radius: shape.radius };
    return { type: 'ellipse', center: shape.center.slice(), radiusX: shape.radiusX, radiusY: shape.radiusY };
  }

  reset() {
    this._map.clear();
    this._stopCount = 0;
    this._seededStopCount = 0;
    this.version += 1;
    this._sync();
    return this;
  }

  // M970: seed the builder with an existing table's stops verbatim at
  // indices [0..N) so a repack that APPENDS newly-interned stops (e.g.
  // glyph textGradient the plan table does not know) never shifts the
  // pre-interned stopBase values other items still reference. The seeded
  // prefix is copied byte-for-byte (positions/colors) and registered in
  // the dedup map per maximal run is impractical, so runs of stops are
  // registered as single-stop entries: an appended gradient whose stops
  // byte-match a seeded stop-run suffix still interns after N (append
  // only, never a backward alias into the prefix), which keeps every
  // pre-existing index stable. Returns the seeded stop count N (0 when
  // the table is absent/unreadable). Deterministic: callers reset()
  // first, so re-seeding the same pristine table reproduces identical
  // layout frame after frame.
  seedFromTable(table) {
    this._seededStopCount = 0;
    if (!table || typeof table !== 'object') return 0;
    let data = null;
    let stopCount = 0;
    try {
      const resolved = typeof table.build === 'function' && !ArrayBuffer.isView(table) && !table.data
        ? table.build()
        : table;
      if (!resolved || typeof resolved !== 'object') return 0;
      data = resolved.data;
      if (data && typeof data.length === 'number') {
        if (typeof resolved.stopCount === 'number' && Number.isFinite(resolved.stopCount) && resolved.stopCount > 0) {
          stopCount = Math.floor(resolved.stopCount);
        } else {
          // No stopCount metadata: the table is a raw texel buffer whose
          // length is capacity-padded (zero texels past the used region),
          // so seeding by length would invent phantom stops. Only a
          // usedTexels/texelCount field can bound the true stop count;
          // without one, fall back to the trailing-nonzero extent.
          const usedTexels = typeof resolved.usedTexels === 'number' && Number.isFinite(resolved.usedTexels)
            ? Math.floor(resolved.usedTexels)
            : (typeof resolved.texelCount === 'number' && Number.isFinite(resolved.texelCount)
              ? Math.floor(resolved.texelCount)
              : NaN);
          if (Number.isFinite(usedTexels) && usedTexels > 0) {
            stopCount = Math.floor(usedTexels / GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP);
          } else {
            let lastNonZero = -1;
            for (let i = data.length - 1; i >= 0; i -= 1) {
              if (data[i] !== 0) { lastNonZero = i; break; }
            }
            stopCount = lastNonZero >= 0
              ? Math.floor(lastNonZero / GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP) + 1
              : 0;
          }
        }
      } else if (ArrayBuffer.isView(resolved)) {
        data = resolved;
        let lastNonZero = -1;
        for (let i = data.length - 1; i >= 0; i -= 1) {
          if (data[i] !== 0) { lastNonZero = i; break; }
        }
        stopCount = lastNonZero >= 0
          ? Math.floor(lastNonZero / GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP) + 1
          : 0;
      } else {
        return 0;
      }
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      return 0;
    }
    if (!data || typeof data.length !== 'number' || stopCount <= 0) return 0;
    stopCount = Math.min(stopCount, Math.floor(data.length / GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP));
    if (stopCount <= 0) return 0;
    const neededTexels = stopCount * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    if (neededTexels > this.capacityTexels) {
      const nextCapTexels = nextPowerOfTwo(Math.max(neededTexels, this.capacityTexels * 2));
      const nextData = new Float32Array(nextCapTexels * 4);
      nextData.set(this._data);
      this._data = nextData;
    }
    const floats = stopCount * GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
    for (let i = 0; i < floats; i += 1) {
      const v = data[i];
      this._data[i] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
    }
    this._stopCount = stopCount;
    this._seededStopCount = stopCount;
    this.version += 1;
    this._sync();
    return stopCount;
  }

  _sync() {
    const d = this._descriptor;
    const capTexels = this._data.length / 4;
    d.data = this._data;
    d.width = capTexels;
    d.height = 1;
    d.usedTexels = this._stopCount * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    d.texelCount = d.usedTexels;
    d.stopCount = this._stopCount;
    d.version = this.version;
  }

  addStops(stops) {
    // The fragment shader samples at most MAX_STOPS stops per gradient
    // (shaders.mjs sampleGradientPremul), so intern only the kept prefix:
    // slot counts, table content and shader reads then agree by construction.
    // Normalization runs on caller-owned flat scratch buffers (positions in
    // `pos`, colors in `colors[j*4..j*4+4)`), avoiding per-stop objects and
    // the intermediate `.slice()` copy; the dedup key is built from the same
    // scratch values, so LUT floats and keys stay byte-identical.
    const n = stops && typeof stops.length === 'number' ? stops.length : 0;
    if (n !== Math.floor(n)) throw new RangeError('Invalid array length');
    const keep = n < GRADIENT_TABLE_LAYOUT.MAX_STOPS ? n : GRADIENT_TABLE_LAYOUT.MAX_STOPS;
    let pos;
    let colors;
    if (!this._stopsBusy) {
      if (!this._stopPos || this._stopPos.length < n) {
        const size = Math.max(n, GRADIENT_TABLE_LAYOUT.MAX_STOPS, 1);
        this._stopPos = new Float64Array(size);
        this._stopColors = new Float64Array(size * 4);
      }
      pos = this._stopPos;
      colors = this._stopColors;
      this._stopsBusy = true;
      try {
        readNormalizedStops(stops, keep, pos, colors, this._stopDiscard);
      } finally {
        this._stopsBusy = false;
      }
    } else {
      // Re-entrant call from a hostile stop getter: use fresh scratch so the
      // outer call's in-progress normalization is not clobbered.
      pos = new Float64Array(Math.max(n, 1));
      colors = new Float64Array(Math.max(keep, 1) * 4);
      readNormalizedStops(stops, keep, pos, colors, this._stopDiscard);
    }
    return this._internStops(keep, pos, colors);
  }

  _internStops(count, pos, colors) {
    const key = stopsKey(colors, pos, count);
    const cached = this._map.get(key);
    if (cached !== undefined) return cached;

    const neededTexels = (this._stopCount + count) * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    if (neededTexels > this.capacityTexels) {
      const nextCapTexels = nextPowerOfTwo(Math.max(neededTexels, this.capacityTexels * 2));
      const nextData = new Float32Array(nextCapTexels * 4);
      nextData.set(this._data);
      this._data = nextData;
    }

    const stopBase = this._stopCount;
    // M970 seeded-prefix guard: on a builder seeded by seedFromTable()
    // whose dedup map has no entry for these stops, addStops must still
    // APPEND after the seeded prefix (the normal path below does exactly
    // that: stopBase starts at the seeded count). A dedup-map hit can
    // never alias into the seeded region because seeding registers no
    // multi-stop entries — single-stop appends of a stop that happens to
    // match a seeded stop therefore duplicate the texels at the tail
    // instead of rebasing a pre-interned index, which is the stable
    // behaviour the repack invariant needs.
    const data = this._data;
    for (let j = 0; j < count; j += 1) {
      const c = j * 4;
      const base = (stopBase + j) * GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
      data[base] = colors[c];
      data[base + 1] = colors[c + 1];
      data[base + 2] = colors[c + 2];
      data[base + 3] = colors[c + 3];
      data[base + 4] = pos[j];
      data[base + 5] = 0;
      data[base + 6] = 0;
      data[base + 7] = 0;
    }
    this._stopCount += count;
    this._map.set(key, stopBase);
    this.version += 1;
    this._sync();
    return stopBase;
  }

  addGradient(specOrStops) {
    let stops = null;
    if (Array.isArray(specOrStops) || ArrayBuffer.isView(specOrStops)) stops = specOrStops;
    else if (specOrStops && Array.isArray(specOrStops.stops)) stops = specOrStops.stops;
    else if (specOrStops && specOrStops.gradient && Array.isArray(specOrStops.gradient.stops)) stops = specOrStops.gradient.stops;
    return this.addStops(stops);
  }

  build() {
    this._sync();
    return this._descriptor;
  }
}

export function buildGradientTable(stopsList, options) {
  const builder = new GradientTableBuilder(options);
  if (Array.isArray(stopsList)) {
    for (const item of stopsList) builder.addGradient(item);
  }
  return builder.build();
}

function readVec4(specValue, fallback) {
  if (specValue && typeof specValue.length === 'number' && specValue.length >= 4) {
    return [
      finiteOr(specValue[0], fallback[0]),
      finiteOr(specValue[1], fallback[1]),
      finiteOr(specValue[2], fallback[2]),
      finiteOr(specValue[3], fallback[3]),
    ];
  }
  return fallback.slice();
}

function normalizeRadii(raw) {
  if (raw === undefined || raw === null) return [0, 0, 0, 0];
  if (typeof raw === 'number') {
    const r = Math.max(0, finiteOr(raw, 0));
    return [r, r, r, r];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 1) return normalizeRadii(raw[0]);
    if (raw.length === 2) {
      const a = Math.max(0, finiteOr(raw[0], 0));
      const b = Math.max(0, finiteOr(raw[1], a));
      return [a, b, a, b];
    }
    return [
      Math.max(0, finiteOr(raw[0], 0)),
      Math.max(0, finiteOr(raw[1], 0)),
      Math.max(0, finiteOr(raw[2], 0)),
      Math.max(0, finiteOr(raw[3], 0)),
    ];
  }
  if (typeof raw === 'object') {
    return [
      Math.max(0, finiteOr(raw.tl, 0)),
      Math.max(0, finiteOr(raw.tr, 0)),
      Math.max(0, finiteOr(raw.br, 0)),
      Math.max(0, finiteOr(raw.bl, 0)),
    ];
  }
  return [0, 0, 0, 0];
}

// M1492: horizontal + vertical elliptical corner radii. Accepted forms:
// - split pair (rawX horizontal, rawY vertical): each through normalizeRadii;
// - a single 8-length array/view in interleaved corner order
//   [rxTL, ryTL, rxTR, ryTR, rxBR, ryBR, rxBL, ryBL];
// - horizontal-only input mirrors into the vertical slot (legacy circles).
function normalizeRadiiInto(raw, out) {
  if (raw === undefined || raw === null) {
    out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0;
    return out;
  }
  if (typeof raw === 'number') {
    const r = Math.max(0, finiteOr(raw, 0));
    out[0] = r; out[1] = r; out[2] = r; out[3] = r;
    return out;
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    const len = raw.length;
    if (len === 1) {
      const r = Math.max(0, finiteOr(raw[0], 0));
      out[0] = r; out[1] = r; out[2] = r; out[3] = r;
      return out;
    }
    if (len === 2) {
      const a = Math.max(0, finiteOr(raw[0], 0));
      const b = Math.max(0, finiteOr(raw[1], a));
      out[0] = a; out[1] = b; out[2] = a; out[3] = b;
      return out;
    }
    out[0] = Math.max(0, finiteOr(raw[0], 0));
    out[1] = Math.max(0, finiteOr(raw[1], 0));
    out[2] = Math.max(0, finiteOr(raw[2], 0));
    out[3] = Math.max(0, finiteOr(raw[3], 0));
    return out;
  }
  if (typeof raw === 'object') {
    out[0] = Math.max(0, finiteOr(raw.tl, 0));
    out[1] = Math.max(0, finiteOr(raw.tr, 0));
    out[2] = Math.max(0, finiteOr(raw.br, 0));
    out[3] = Math.max(0, finiteOr(raw.bl, 0));
    return out;
  }
  out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0;
  return out;
}

function normalizeRadiiPairInto(raw, rawY, x, y) {
  if (raw !== undefined && raw !== null
    && (Array.isArray(raw) || ArrayBuffer.isView(raw)) && raw.length >= 8) {
    x[0] = Math.max(0, finiteOr(raw[0], 0));
    x[1] = Math.max(0, finiteOr(raw[2], 0));
    x[2] = Math.max(0, finiteOr(raw[4], 0));
    x[3] = Math.max(0, finiteOr(raw[6], 0));
    if (rawY !== undefined && rawY !== null) {
      normalizeRadiiInto(rawY, y);
    } else {
      y[0] = Math.max(0, finiteOr(raw[1], 0));
      y[1] = Math.max(0, finiteOr(raw[3], 0));
      y[2] = Math.max(0, finiteOr(raw[5], 0));
      y[3] = Math.max(0, finiteOr(raw[7], 0));
    }
    return;
  }
  normalizeRadiiInto(raw, x);
  if (rawY !== undefined && rawY !== null) normalizeRadiiInto(rawY, y);
  else { y[0] = x[0]; y[1] = x[1]; y[2] = x[2]; y[3] = x[3]; }
}

function normalizeRadiiPair(raw, rawY) {
  const x = [0, 0, 0, 0];
  const y = [0, 0, 0, 0];
  normalizeRadiiPairInto(raw, rawY, x, y);
  return { x, y };
}

export function isTexturedRenderKind(kind) {
  return kind === RENDER_KIND.TEXTURE_QUAD
    || kind === RENDER_KIND.GLYPH
    || kind === RENDER_KIND.ART_TEXT_QUAD
    || kind === RENDER_KIND.SVG_QUAD
    || kind === RENDER_KIND.LAYER_QUAD
    || kind === RENDER_KIND.BACKDROP_BLUR;
}

const TEXTURE_WRAPPER_KEYS = ['texture', 'glTexture', 'handle'];

export function unwrapTextureHandle(entry) {
  let current = entry;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || current === undefined || typeof current !== 'object') return current;
    let isWrapper = false;
    let next;
    for (let i = 0; i < TEXTURE_WRAPPER_KEYS.length; i += 1) {
      const key = TEXTURE_WRAPPER_KEYS[i];
      if (hasOwn(current, key)) {
        isWrapper = true;
        const value = current[key];
        if (value !== undefined && value !== null) {
          next = value;
          break;
        }
      }
    }
    if (!isWrapper) return current;
    if (next === undefined) return null;
    current = next;
  }
  return current;
}

export function isTextureHandleLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function sanitizeInstanceFlags(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'object' || typeof raw === 'function') {
    throw new TypeError('air-render: aParams.w flags must be an INSTANCE_FLAGS number; style-contract STYLE_U32.FLAGS objects/raw style flags must not be copied into aParams.w');
  }
  const n = finiteOr(raw, 0);
  return Math.max(0, Math.round(n)) & INSTANCE_FLAGS_KNOWN_MASK;
}

export function instanceFlagsFromShadow(shadow) {
  return shadow && typeof shadow === 'object' && shadow.inset === true
    ? INSTANCE_FLAGS.INSET_SHADOW
    : INSTANCE_FLAGS.OUTER_SHADOW;
}

/**
 * Canonical mapping `{ blur, spread, offsetX|offsetY|x|y, inset }` -> INSTANCE_FLAGS + aExtra slots.
 * `aExtra = [blur, spread, offsetX, offsetY]` applies to the unexpanded element rect.
 */
function resolveShadowEncodingValuesInto(blurRaw, spreadRaw, oxRaw, oyRaw, insetRaw, out) {
  const blur = Math.max(0, finiteOr(blurRaw, 0));
  const spread = finiteOr(spreadRaw, 0);
  out.blur = blur;
  out.spread = spread;
  out.offsetX = finiteOr(oxRaw, 0);
  out.offsetY = finiteOr(oyRaw, 0);
  out.inset = insetRaw;
  out.flags = insetRaw ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW;
  return out;
}

function resolveShadowEncodingInto(shadow, out) {
  const s = shadow && typeof shadow === 'object' ? shadow : null;
  let blurRaw;
  let spreadRaw;
  let offsetRaw;
  let insetRaw = false;
  let oxRaw;
  let oyRaw;
  if (s) {
    blurRaw = s.blur !== undefined ? s.blur : (s.blurRadius !== undefined ? s.blurRadius : s.shadowBlur);
    spreadRaw = s.spread !== undefined ? s.spread : s.shadowSpread;
    offsetRaw = s.offset;
    if (Array.isArray(offsetRaw) && offsetRaw.length >= 2) {
      oxRaw = offsetRaw[0];
      oyRaw = offsetRaw[1];
    } else {
      oxRaw = s.offsetX !== undefined ? s.offsetX : (s.x !== undefined ? s.x : s.shadowOffsetX);
      oyRaw = s.offsetY !== undefined ? s.offsetY : (s.y !== undefined ? s.y : s.shadowOffsetY);
    }
    insetRaw = s.inset === true;
  } else {
    oxRaw = undefined;
    oyRaw = undefined;
  }
  return resolveShadowEncodingValuesInto(blurRaw, spreadRaw, oxRaw, oyRaw, insetRaw, out);
}

export function resolveShadowEncoding(shadow = {}) {
  const out = resolveShadowEncodingInto(shadow, { blur: 0, spread: 0, offsetX: 0, offsetY: 0, inset: false, flags: 0 });
  return {
    flags: out.flags,
    aExtra: [out.blur, out.spread, out.offsetX, out.offsetY],
    inset: out.inset,
    blur: out.blur,
    spread: out.spread,
    offsetX: out.offsetX,
    offsetY: out.offsetY,
  };
}
const SHADOW_ENCODING_SCRATCH = { blur: 0, spread: 0, offsetX: 0, offsetY: 0, inset: false, flags: 0 };
const CONIC_GEOM_SCRATCH = { fromAngleDeg: 0, centerX: 0, centerY: 0, repeating: false };

function extractStops(spec, inner, gradientSpec, inlineStops) {
  let stops = pickOwn(spec, inner, 'stops');
  if (stops && typeof stops === 'object' && !Array.isArray(stops) && !ArrayBuffer.isView(stops) && Array.isArray(stops.stops)) {
    stops = stops.stops;
  }
  if (stops === undefined && gradientSpec && Array.isArray(gradientSpec.stops)) stops = gradientSpec.stops;
  if (stops === undefined && inlineStops) stops = inlineStops;
  if (stops !== null && stops !== undefined && !Array.isArray(stops) && !ArrayBuffer.isView(stops)) return undefined;
  return stops || undefined;
}

// M820: normalize a glyph gradient-through-text source (render-plan
// textGradient shape) into {kind, repeating, stops} or null. Accepts
// {stops}, a stops array, {gradient:{stops}}, and render-plan normalized
// gradients ({kind:'linear'|'radial', angle, stops:[{offset,color}]},
// repeating, radius/rx/ry, centerX/centerY). Stop colors go through
// parseColor; unparseable entries are dropped. Hostile input degrades to
// null, mirroring the stroke degrade contract; ValueCoreAdapterError
// (kernel fault or unbound adapter) propagates fail-closed.
export function normalizeGlyphGradientSpec(raw) {
  try {
    if (raw === null || raw === undefined) return null;
    let spec = raw;
    if (!Array.isArray(raw) && !ArrayBuffer.isView(raw) && raw && typeof raw === 'object'
      && raw.gradient && typeof raw.gradient === 'object' && Array.isArray(raw.gradient.stops)) {
      spec = raw.gradient;
    }
    let stopsRaw;
    if (Array.isArray(spec) || ArrayBuffer.isView(spec)) stopsRaw = spec;
    else if (spec && typeof spec === 'object' && Array.isArray(spec.stops)) stopsRaw = spec.stops;
    else return null;
    if (!stopsRaw.length) return null;
    const isObj = spec && typeof spec === 'object' && !Array.isArray(spec) && !ArrayBuffer.isView(spec);
    const kind = isObj && (spec.kind === 'radial' || spec.type === 'radial' || spec.gradientType === 'radial') ? 'radial' : 'linear';
    const stops = [];
    for (let i = 0; i < stopsRaw.length; i += 1) {
      try {
        const parsed = parseStopEntry(stopsRaw[i], i);
        stops.push({ pos: parsed.pos === undefined ? null : parsed.pos, color: parsed.color });
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* drop unparseable stop */ }
    }
    if (!stops.length) return null;
    return {
      kind,
      repeating: !!(isObj && spec.repeating === true),
      angle: isObj ? finiteOr(spec.angle !== undefined ? spec.angle : spec.angleDeg, 180) : 180,
      radius: isObj ? finiteOr(spec.radius, NaN) : NaN,
      rx: isObj ? finiteOr(spec.rx, NaN) : NaN,
      ry: isObj ? finiteOr(spec.ry, NaN) : NaN,
      centerX: isObj ? finiteOr(spec.centerX !== undefined ? spec.centerX : spec.cx, NaN) : NaN,
      centerY: isObj ? finiteOr(spec.centerY !== undefined ? spec.centerY : spec.cy, NaN) : NaN,
      stops,
    };
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return null; }
}

// M820: gradient frame geometry (CPU mirror of glyphGradientPremul in
// shaders.mjs). Linear: CSS angle (180 = downward) over the frame; center =
// frame center. Radial: explicit rx/ry/radius when positive, else
// farthest-corner (mirrors render-plan radialGeometryOf defaults).
// M900: resolve one conic center axis token to a numeric CSS px offset from
// the box top-left along that axis. Accepted token shapes:
// - number: raw CSS px (from is always numeric; see conicGradientGeometry);
// - keyword string: left/top = 0, center = size/2, right/bottom = size;
// - length/percent string ("12px", "25%"): px verbatim, % of the axis size
//   (mirrors the M854/resolver position resolution for conic `at` centers);
// - M854 token objects: {type:'keyword', keyword}, {type:'length',
//   length:{value, unit:'px'|'%'}} (the conicProceduralParams output shape);
// - {x} / {y} axis objects, unwrapped by the caller before this helper.
// Anything else (or a non-finite result) falls back to the axis center.
// Never throws (hostile getters degrade to center), mirroring the M820
// degrade contracts.
function conicCenterAxisPx(token, axisSize, fallback) {
  try {
    if (token === null || token === undefined) return fallback;
    if (typeof token === 'number') return Number.isFinite(token) ? token : fallback;
    if (typeof token === 'string') {
      const t = token.trim().toLowerCase();
      if (!t) return fallback;
      if (t === 'left' || t === 'top') return 0;
      if (t === 'center') return axisSize * 0.5;
      if (t === 'right' || t === 'bottom') return axisSize;
      const m = CONIC_LENGTH_TOKEN_RE.exec(t);
      if (!m) return fallback;
      const v = Number(m[1]);
      if (!Number.isFinite(v)) return fallback;
      return m[2] === '%' ? (v * axisSize) / 100 : v;
    }
    if (typeof token === 'object') {
      if (Array.isArray(token) || ArrayBuffer.isView(token)) {
        return token.length > 0 ? conicCenterAxisPx(token[0], axisSize, fallback) : fallback;
      }
      const type = token.type;
      if (type === 'keyword') {
        const kw = typeof token.keyword === 'string' ? token.keyword.trim().toLowerCase() : '';
        if (kw === 'left' || kw === 'top') return 0;
        if (kw === 'right' || kw === 'bottom') return axisSize;
        return axisSize * 0.5;
      }
      if (type === 'length') {
        const len = token.length;
        if (len && typeof len === 'object') {
          const v = finiteOr(len.value, NaN);
          if (!Number.isFinite(v)) return fallback;
          const unit = typeof len.unit === 'string' ? len.unit.trim().toLowerCase() : 'px';
          return unit === '%' ? (v * axisSize) / 100 : v;
        }
        return conicCenterAxisPx(len, axisSize, fallback);
      }
      if (token.value !== undefined) return conicCenterAxisPx(token.value, axisSize, fallback);
      return fallback;
    }
    return fallback;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return fallback;
  }
}

// M900: conic gradient geometry for one packed instance — the single
// normalization the packer (createInstanceFields) and render-plan emission
// both consume. Input is the gradient spec object (the M854
// `conicProceduralParams` output `{kind:'conic', angleDeg, fromAngleDeg,
// center:{x,y}, stops, repeating}` or a hand-written
// `{fromAngleDeg|angleDeg|angle|from, center|centerX|centerY|cx|cy, ...}`)
// plus the box size in CSS px. Returns
// `{ fromAngleDeg, centerX, centerY, repeating }` with unspecified axes at
// the box center and an unspecified angle at 0 (CSS default `from 0deg`,
// center). Center tokens may be numbers (CSS px from the top-left),
// keyword/percent strings, M854 token objects, or an `at ...` descriptor
// string on `center`/`descriptor` (parsed minimally: one/two position
// tokens, vertical-first when a vertical keyword leads, mirroring
// background-geometry parseConicCenter). Never throws; a non-object spec
// yields the CSS defaults for the given box. Render-plan emission hook
// (owned by other tasks): emit
// `{ kind:'conic', angleDeg, fromAngleDeg, center:{x,y}, stops, repeating? }`
// (or the flattened `{ fromAngleDeg, centerX, centerY, stops }`) and this
// helper / createInstanceFields pack it unchanged.
function conicGeometryInto(gradientSpec, boxW, boxH, out) {
  const w = Math.max(0, finiteOr(boxW, 0));
  const h = Math.max(0, finiteOr(boxH, 0));
  const spec = gradientSpec && typeof gradientSpec === 'object' ? gradientSpec : null;
  let fromRaw;
  let centerRaw;
  let descriptorRaw;
  try {
    if (spec) {
      fromRaw = spec.fromAngleDeg !== undefined ? spec.fromAngleDeg
        : (spec.angleDeg !== undefined ? spec.angleDeg
          : (spec.angle !== undefined ? spec.angle : spec.from));
      centerRaw = spec.center;
      descriptorRaw = spec.descriptor;
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    fromRaw = undefined;
    centerRaw = undefined;
    descriptorRaw = undefined;
  }
  out.fromAngleDeg = finiteOr(fromRaw, 0);
  let cxToken;
  let cyToken;
  try {
    if (centerRaw && typeof centerRaw === 'object' && !Array.isArray(centerRaw) && !ArrayBuffer.isView(centerRaw)
      && (hasOwn(centerRaw, 'x') || hasOwn(centerRaw, 'y'))) {
      cxToken = centerRaw.x;
      cyToken = centerRaw.y;
    } else if (Array.isArray(centerRaw) || ArrayBuffer.isView(centerRaw)) {
      cxToken = centerRaw.length > 0 ? centerRaw[0] : undefined;
      cyToken = centerRaw.length > 1 ? centerRaw[1] : undefined;
    } else if (typeof centerRaw === 'string') {
      const text = centerRaw.trim();
      if (text !== '') {
        const parts = text.split(CONIC_WS_RE);
        let count = 0;
        let t0;
        let t1;
        for (let i = 0; i < parts.length; i += 1) {
          const tok = parts[i];
          if (tok === '') continue;
          if (count === 0) t0 = tok;
          else if (count === 1) t1 = tok;
          count += 1;
          if (count >= 2) break;
        }
        if (count === 1) {
          const low = t0.toLowerCase();
          if (low === 'top' || low === 'bottom') {
            cxToken = 'center';
            cyToken = t0;
          } else {
            cxToken = t0;
          }
        } else if (count >= 2) {
          const firstLow = t0.toLowerCase();
          if (firstLow === 'top' || firstLow === 'bottom') {
            cyToken = t0;
            cxToken = t1;
          } else {
            cxToken = t0;
            cyToken = t1;
          }
        }
      }
    }
    if (spec) {
      if (cxToken === undefined) {
        cxToken = spec.centerX !== undefined ? spec.centerX : spec.cx;
      }
      if (cyToken === undefined) {
        cyToken = spec.centerY !== undefined ? spec.centerY : spec.cy;
      }
    }
    if ((cxToken === undefined || cyToken === undefined)
      && typeof descriptorRaw === 'string') {
      const trimmed = descriptorRaw.trim();
      const m = trimmed !== '' ? CONIC_AT_DESCRIPTOR_RE.exec(trimmed) : null;
      if (m) {
        const rest = m[1].trim();
        const parts = rest.split(CONIC_WS_RE);
        let count = 0;
        let p0;
        let p1;
        for (let i = 0; i < parts.length; i += 1) {
          const tok = parts[i];
          if (tok === '') continue;
          if (count === 0) p0 = tok;
          else if (count === 1) p1 = tok;
          count += 1;
          if (count >= 2) break;
        }
        if (count === 1) {
          const low = p0.toLowerCase();
          if (low === 'top' || low === 'bottom') {
            if (cxToken === undefined) cxToken = 'center';
            if (cyToken === undefined) cyToken = p0;
          } else {
            if (cxToken === undefined) cxToken = p0;
          }
        } else if (count >= 2) {
          const firstLow = p0.toLowerCase();
          const keyFirst = firstLow === 'top' || firstLow === 'bottom';
          if (cxToken === undefined) cxToken = keyFirst ? p1 : p0;
          if (cyToken === undefined) cyToken = keyFirst ? p0 : p1;
        }
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    cxToken = undefined;
    cyToken = undefined;
  }
  out.centerX = conicCenterAxisPx(cxToken, w, w * 0.5);
  out.centerY = conicCenterAxisPx(cyToken, h, h * 0.5);
  return out;
}

export function conicGradientGeometry(gradientSpec, boxW, boxH) {
  const out = { fromAngleDeg: 0, centerX: 0, centerY: 0, repeating: false };
  conicGeometryInto(gradientSpec, boxW, boxH, out);
  out.repeating = !!(gradientSpec && typeof gradientSpec === 'object' && gradientSpec.repeating === true);
  return out;
}

// M900: true when a gradient spec (or a bare spec's flat fields via `pick`)
// declares a conic gradient. Kind carriers mirror the M854/M709 set
// (kind/type/gradientType === 'conic', case-insensitive); a numeric
// CONTRACT_KIND.CONIC_GRAD kind carrier also counts. Never throws.
function isConicGradientSpec(gradientSpec, pick) {
  try {
    if (gradientSpec && typeof gradientSpec === 'object') {
      if (typeof gradientSpec.kind === 'string' && gradientSpec.kind.trim().toLowerCase() === 'conic') return true;
      if (typeof gradientSpec.type === 'string' && gradientSpec.type.trim().toLowerCase() === 'conic') return true;
      if (typeof gradientSpec.gradientType === 'string' && gradientSpec.gradientType.trim().toLowerCase() === 'conic') return true;
    }
    if (typeof pick === 'function') {
      const pk = pick('kind');
      if (typeof pk === 'number' && Math.round(finiteOr(pk, NaN)) === CONIC_GRAD_KIND) return true;
      if (typeof pk === 'string' && pk.trim().toLowerCase() === 'conic') return true;
      const pt = pick('type');
      if (typeof pt === 'string' && pt.trim().toLowerCase() === 'conic') return true;
      const pg = pick('gradientType');
      if (typeof pg === 'string' && pg.trim().toLowerCase() === 'conic') return true;
    }
    return false;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return false;
  }
}

export function glyphGradientFrameGeometry(norm, frame) {
  if (!norm || !frame) return null;
  const fx = finiteOr(frame[0], NaN);
  const fy = finiteOr(frame[1], NaN);
  const fw = finiteOr(frame[2], NaN);
  const fh = finiteOr(frame[3], NaN);
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fw) || !Number.isFinite(fh)
    || !(fw > 0) || !(fh > 0)) return null;
  const cx = fx + fw / 2;
  const cy = fy + fh / 2;
  if (norm.kind === 'radial') {
    const offX = Number.isFinite(norm.centerX) ? norm.centerX : 0;
    const offY = Number.isFinite(norm.centerY) ? norm.centerY : 0;
    let rx = Number.isFinite(norm.rx) && norm.rx > 0 ? norm.rx : NaN;
    let ry = Number.isFinite(norm.ry) && norm.ry > 0 ? norm.ry : NaN;
    if (!Number.isFinite(rx) && !Number.isFinite(ry) && Number.isFinite(norm.radius) && norm.radius > 0) {
      rx = norm.radius;
      ry = norm.radius;
    }
    if (!Number.isFinite(rx) || !Number.isFinite(ry)) {
      const dxL = Math.max(0, fw / 2 + offX);
      const dxR = Math.max(0, fw / 2 - offX);
      const dyT = Math.max(0, fh / 2 + offY);
      const dyB = Math.max(0, fh / 2 - offY);
      const baseRx = !Number.isFinite(rx) ? Math.max(dxL, dxR) : rx;
      const baseRy = !Number.isFinite(ry) ? Math.max(dyT, dyB) : ry;
      const sRx = baseRx > 0 ? baseRx : 1;
      const sRy = baseRy > 0 ? baseRy : 1;
      const k = Math.max(
        Math.hypot(dxL / sRx, dyT / sRy), Math.hypot(dxL / sRx, dyB / sRy),
        Math.hypot(dxR / sRx, dyT / sRy), Math.hypot(dxR / sRx, dyB / sRy),
      );
      if (!Number.isFinite(rx)) rx = baseRx * k;
      if (!Number.isFinite(ry)) ry = baseRy * k;
    }
    rx = Math.max(rx, 0.0001);
    ry = Math.max(ry, 0.0001);
    return { mode: 1, color: [cx + offX, cy + offY, rx, ry] };
  }
  const angle = finiteOr(norm.angle, 180);
  const rad = (angle * Math.PI) / 180;
  const len = Math.abs(fw * Math.sin(rad)) + Math.abs(fh * Math.cos(rad));
  if (!(len > 0) || !Number.isFinite(len)) return null;
  return { mode: 0, color: [cx, cy, angle, len] };
}

// M712/M1392: transform-origin token resolution helpers (hoisted out of
// createInstanceFields by M37 so instance preparation allocates no closures).
function originTokenPxValue(tok, axis, posSize) {
  if (typeof tok === 'number') return Number.isFinite(tok) ? tok : null;
  if (typeof tok !== 'string') return null;
  const t = tok.trim().toLowerCase();
  const base = axis === 'x' ? posSize[2] : posSize[3];
  if (t === 'center') return base * 0.5;
  if (axis === 'x') {
    if (t === 'left') return 0;
    if (t === 'right') return base;
  } else {
    if (t === 'top') return 0;
    if (t === 'bottom') return base;
  }
  const m = ORIGIN_LENGTH_TOKEN_RE.exec(t);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v)) return null;
  return (!m[2] || m[2] === 'px') ? v : (v * base) / 100;
}

function originTokensOf(value) {
  let xTok;
  let yTok;
  try {
    if (typeof value === 'string') {
      const t = value.trim();
      if (!t) return null;
      const parts = t.split(ORIGIN_SPLIT_RE);
      let count = 0;
      let t0;
      let t1;
      for (let i = 0; i < parts.length; i += 1) {
        const tok = parts[i];
        if (tok === '') continue;
        if (count === 0) t0 = tok;
        else if (count === 1) t1 = tok;
        count += 1;
        if (count >= 2) break;
      }
      if (count === 0) return null;
      if (count === 1) {
        const low = t0.toLowerCase();
        if (low === 'top' || low === 'bottom') {
          xTok = 'center';
          yTok = t0;
        } else {
          xTok = t0;
          yTok = 'center';
        }
      } else {
        const first = t0.toLowerCase();
        const second = t1.toLowerCase();
        const swap = ((first === 'top' || first === 'bottom') && second !== 'top' && second !== 'bottom')
          || ((second === 'left' || second === 'right') && first !== 'left' && first !== 'right');
        if (swap) {
          xTok = t1;
          yTok = t0;
        } else {
          xTok = t0;
          yTok = t1;
        }
      }
    } else if (value && typeof value === 'object' && value.length >= 1) {
      xTok = value[0];
      yTok = value.length > 1 ? value[1] : undefined;
      if (yTok === undefined && typeof xTok === 'string' && xTok.trim() !== '') {
        const low = xTok.trim().toLowerCase();
        if (low === 'top' || low === 'bottom') {
          yTok = xTok;
          xTok = 'center';
        } else {
          yTok = 'center';
        }
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
  if (xTok === undefined && yTok === undefined) return null;
  // M778: module scratch pair (consumed synchronously by createInstanceFields).
  ORIGIN_TOKEN_PAIR.xTok = xTok;
  ORIGIN_TOKEN_PAIR.yTok = yTok;
  return ORIGIN_TOKEN_PAIR;
}

// M37: stop-slot resolution for one gradient instance. A spec carries exactly
// one gradient kind, so resolveGradientStops runs at most once per call and
// the old memo pair inside createInstanceFields is folded into this helper.
function resolveGradientStopsFor(stops, gradientTableBuilder, gradStopBaseExplicit, gradStopCountExplicit, slotBase, slotCount) {
  let stopBase;
  let stopCount;
  if (stops && gradientTableBuilder && gradStopBaseExplicit === undefined) {
    stopBase = gradientTableBuilder.addStops(stops);
    stopCount = gradStopCountExplicit !== undefined
      ? gradStopCountExplicit
      : Math.min(stops.length, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  } else {
    stopBase = gradStopBaseExplicit !== undefined
      ? gradStopBaseExplicit
      : (slotBase !== undefined ? slotBase : 0);
    stopCount = gradStopCountExplicit !== undefined
      ? gradStopCountExplicit
      : (stops && typeof stops.length === 'number' ? stops.length : (slotCount !== undefined ? slotCount : 0));
  }
  // M778: write into the module scratch instead of allocating a pair object.
  GRADIENT_STOP_SLOTS.stopBase = Math.max(0, Math.round(finiteOr(stopBase, 0)));
  // Clamp to what the shader can sample; explicit counts above the cap would
  // otherwise read past the interned segment.
  GRADIENT_STOP_SLOTS.stopCount = Math.min(Math.max(0, Math.round(finiteOr(stopCount, 0))), GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  return GRADIENT_STOP_SLOTS;
}

export function createInstanceFields(specInput = {}, gradientTableBuilder) {
  const spec = specInput && typeof specInput === 'object' ? specInput : {};
  let pickTmp;
  const inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  // M51: local bound reader avoids re-passing (spec, inner) on the hot path.
  // M724: shared pickOwn reads (no per-instance closure on the pack hot path).
  // M778: the output object is preallocated in final key order (no per-call
  // shape churn) and fields that were read 2-4 times per instance are cached.
  const fields = {
    aRadius: null,
    aRadiusY: null,
    aPosSize: null,
    aMatLoc1: null,
    aMatLoc2: null,
    aColor: null,
    aParams: null,
    aExtra: null,
    aBorderColor: null,
    aClipRect: null,
    aUVRect: null,
  };
  const rawExtra = pickF_extra(spec, inner);
  const planShape = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
  const planExtra = planShape && Array.isArray(rawExtra) ? rawExtra : null;
  const shadowRaw = pickF_shadow(spec, inner);
  const shadowSpec = shadowRaw && typeof shadowRaw === 'object' && !Array.isArray(shadowRaw) ? shadowRaw : null;
  let gradientRaw = pickF_gradient(spec, inner);
  let gradientSpec = null;
  let inlineGradientStops;
  if (Array.isArray(gradientRaw) || ArrayBuffer.isView(gradientRaw)) {
    inlineGradientStops = gradientRaw;
    gradientRaw = undefined;
  } else if (gradientRaw && typeof gradientRaw === 'object') {
    gradientSpec = gradientRaw;
  }

  // aPosSize = [x, y, w, h]
  const rect = pickF_rect(spec, inner);
  const posSizeRaw = pickF_aPosSize(spec, inner);
  let posSize;
  if (posSizeRaw) {
    posSize = readVec4(posSizeRaw, VEC4_ZERO);
  } else if (rect && typeof rect.length === 'number') {
    posSize = readVec4(rect, VEC4_ZERO);
  } else if (rect && typeof rect === 'object') {
    posSize = [
      finiteOr(rect.x, 0),
      finiteOr(rect.y, 0),
      finiteOr(rect.w !== undefined ? rect.w : rect.width, 0),
      finiteOr(rect.h !== undefined ? rect.h : rect.height, 0),
    ];
  } else {
    const wRaw = pickOwn(spec, inner, 'w');
    const hRaw = pickOwn(spec, inner, 'h');
    posSize = [
      finiteOr(pickF_x(spec, inner), 0),
      finiteOr(pickF_y(spec, inner), 0),
      finiteOr(wRaw !== undefined ? wRaw : ((ownProperty.call(spec, 'width') && (pickTmp = spec.width) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'width') && (pickTmp = inner.width) !== undefined ? pickTmp : undefined)), 0),
      finiteOr(hRaw !== undefined ? hRaw : ((ownProperty.call(spec, 'height') && (pickTmp = spec.height) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'height') && (pickTmp = inner.height) !== undefined ? pickTmp : undefined)), 0),
    ];
  }

  const paramsRaw = pickF_aParams(spec, inner);
  const kindFromParams = paramsRaw ? finiteOr(paramsRaw[0], RENDER_KIND.BOX) : undefined;
  const kindExplicit = pickF_kind(spec, inner);
  // M900 fix: a string kind carrier 'conic' (plan-item / M854 shape) must not
  // fall through finiteOr -> BOX; map it to the conic kind explicitly.
  const kindIsConicString = typeof kindExplicit === 'string'
    && kindExplicit.trim().toLowerCase() === 'conic';
  let kind;
  if (kindIsConicString) kind = CONIC_GRAD_KIND;
  else if (typeof kindExplicit === 'string') {
    // M873: a string kind alias ('range'/'checkbox'/'radio' from a
    // formControl declaration that leaked onto a spec) is not a numeric
    // RENDER_KIND; treat it as BOX so control primitives pack correctly
    // instead of rounding NaN to BOX only by accident (finiteOr already
    // falls back to BOX for non-numeric strings, kept explicit here).
    kind = RENDER_KIND.BOX;
  } else if (kindExplicit !== undefined) kind = Math.round(finiteOr(kindExplicit, RENDER_KIND.BOX));
  else if (kindFromParams !== undefined) kind = Math.round(kindFromParams);
  else if (gradientSpec) kind = isConicGradientSpec(gradientSpec, null) ? CONIC_GRAD_KIND
    : ((gradientSpec.kind === 'radial' || gradientSpec.type === 'radial') ? RENDER_KIND.RADIAL_GRAD : RENDER_KIND.LINEAR_GRAD);
  else kind = RENDER_KIND.BOX;

  const mat1Raw = pickF_aMatLoc1(spec, inner);
  const matrix = pickF_matrix(spec, inner);
  const aMatLoc1 = mat1Raw
    ? readVec4(mat1Raw, VEC4_IDENTITY)
    : (matrix && matrix.length >= 4 ? [finiteOr(matrix[0], 1), finiteOr(matrix[1], 0), finiteOr(matrix[2], 0), finiteOr(matrix[3], 1)] : [1, 0, 0, 1]);

  const mat2Raw = pickF_aMatLoc2(spec, inner);
  const origin = pickF_origin(spec, inner) || ((ownProperty.call(spec, 'transformOrigin') && (pickTmp = spec.transformOrigin) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'transformOrigin') && (pickTmp = inner.transformOrigin) !== undefined ? pickTmp : undefined));
  // M712: a `{x, y}` object origin (air-input resolveTransformOrigin output, or a
  // resolver token object) previously fell through `origin.length` and silently
  // became (0, 0) — the box top-left instead of the CSS default center — shifting
  // skew/rotate paint by up to half the box (.title-slash skewX(-18deg) read
  // ~13px left). Numeric object axes are honored verbatim; keyword/percentage
  // object axes resolve against the instance rect (left/right/center horizontally,
  // top/bottom/center vertically), matching air-input resolveTransformOrigin.
  // Array origins keep the historical `[ox, oy]` px behavior byte-identically.
  // M1392: CSS string origins (`'0 50%'`, `'left'`, `'bottom center'`,
  // `'center 80%'`, ...) and token array origins (`['0%', '50%']`,
  // `['left', 'center']`) resolved to (0, 0) here, so a left-anchored
  // `scaleX` bar (`.combo-bar i`, `transform-origin: 0 50%`) pivoted about
  // the box top-left instead of its left edge, and the CSS-default center
  // pivot (`50% 50%`, emitted by the resolver whenever a transform is
  // present) collapsed to the corner too. Strings split into 1-2 position
  // tokens (a third z token is ignored, mirroring air-input
  // `resolveTransformOrigin`); a lone top/bottom keyword names the y axis
  // with x centered, any other lone token names x with y centered; two
  // tokens whose first is a vertical keyword (or whose second is a
  // horizontal keyword) swap axes, so `'bottom center'` is (50%, 100%)
  // and `'top left'` is (0%, 0%). Array elements now resolve through the
  // same per-axis token reader (numbers verbatim, so numeric `[ox, oy]`
  // stays byte-identical; an unresolvable element falls back to that
  // axis's `originX`/`originY` pick, exactly like the object branch).
  // A partial `{x}` / `{y}` object keeps its given axis resolved and the
  // missing axis at the CSS-default box center (air-input /
  // render-plan `normalizeTransformOriginRecord` parity) instead of the
  // legacy (0, 0) fallback; wholly invalid axes keep the legacy
  // `originX`/`originY` picks. No-origin specs stay (0, 0): the shader
  // pivot is then the box top-left, the historical byte identity every
  // origin-free instance relies on.
  let ox;
  let oy;
  const originPair = originTokensOf(origin);
  if (originPair) {
    // M778: copy the scratch pair's tokens before any helper can re-enter.
    const originXTok = originPair.xTok;
    const originYTok = originPair.yTok;
    const oxTok = originTokenPxValue(originXTok, 'x', posSize);
    const oyTok = originTokenPxValue(originYTok, 'y', posSize);
    ox = oxTok === null ? finiteOr(((ownProperty.call(spec, 'originX') && (pickTmp = spec.originX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originX') && (pickTmp = inner.originX) !== undefined ? pickTmp : undefined)), 0) : oxTok;
    oy = oyTok === null ? finiteOr(((ownProperty.call(spec, 'originY') && (pickTmp = spec.originY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originY') && (pickTmp = inner.originY) !== undefined ? pickTmp : undefined)), 0) : oyTok;
  } else if (origin && typeof origin === 'object' && !Array.isArray(origin) && !ArrayBuffer.isView(origin)) {
    const hasX = origin.x !== undefined;
    const hasY = origin.y !== undefined;
    const oxObj = originTokenPxValue(origin.x, 'x', posSize);
    const oyObj = originTokenPxValue(origin.y, 'y', posSize);
    if (!hasX && !hasY) {
      ox = finiteOr(((ownProperty.call(spec, 'originX') && (pickTmp = spec.originX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originX') && (pickTmp = inner.originX) !== undefined ? pickTmp : undefined)), 0);
      oy = finiteOr(((ownProperty.call(spec, 'originY') && (pickTmp = spec.originY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originY') && (pickTmp = inner.originY) !== undefined ? pickTmp : undefined)), 0);
    } else {
      ox = oxObj === null ? (hasX ? finiteOr(((ownProperty.call(spec, 'originX') && (pickTmp = spec.originX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originX') && (pickTmp = inner.originX) !== undefined ? pickTmp : undefined)), 0) : posSize[2] * 0.5) : oxObj;
      oy = oyObj === null ? (hasY ? finiteOr(((ownProperty.call(spec, 'originY') && (pickTmp = spec.originY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originY') && (pickTmp = inner.originY) !== undefined ? pickTmp : undefined)), 0) : posSize[3] * 0.5) : oyObj;
    }
  } else {
    ox = finiteOr(((ownProperty.call(spec, 'originX') && (pickTmp = spec.originX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originX') && (pickTmp = inner.originX) !== undefined ? pickTmp : undefined)), 0);
    oy = finiteOr(((ownProperty.call(spec, 'originY') && (pickTmp = spec.originY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'originY') && (pickTmp = inner.originY) !== undefined ? pickTmp : undefined)), 0);
  }
  const txRaw = mat2Raw ? undefined : pickOwn(spec, inner, 'tx');
  const tyRaw = mat2Raw ? undefined : pickOwn(spec, inner, 'ty');
  const txDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[4], 0) : finiteOr(txRaw, 0);
  const tyDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[5], 0) : finiteOr(tyRaw, 0);
  const aMatLoc2 = mat2Raw
    ? readVec4(mat2Raw, VEC4_ZERO)
    : [finiteOr(txRaw, txDefault), finiteOr(tyRaw, tyDefault), ox, oy];

  // M1492: horizontal radii -> aRadius, vertical radii -> aRadiusY. Circle
  // callers that only pass radius/aRadius mirror horizontally into both slots.
  let radiusRaw = pickF_aRadius(spec, inner);
  if (radiusRaw === undefined) radiusRaw = pickF_radius(spec, inner);
  if (radiusRaw === undefined) radiusRaw = ((ownProperty.call(spec, 'radii') && (pickTmp = spec.radii) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'radii') && (pickTmp = inner.radii) !== undefined ? pickTmp : undefined));
  let radiusYRaw = pickF_aRadiusY(spec, inner);
  if (radiusYRaw === undefined) radiusYRaw = pickF_radiusY(spec, inner);
  if (radiusYRaw === undefined) radiusYRaw = ((ownProperty.call(spec, 'radiiY') && (pickTmp = spec.radiiY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'radiiY') && (pickTmp = inner.radiiY) !== undefined ? pickTmp : undefined));
  fields.aRadius = [0, 0, 0, 0];
  fields.aRadiusY = [0, 0, 0, 0];
  normalizeRadiiPairInto(radiusRaw, radiusYRaw, fields.aRadius, fields.aRadiusY);

  if (((ownProperty.call(spec, 'fromStyleFlags') && (pickTmp = spec.fromStyleFlags) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'fromStyleFlags') && (pickTmp = inner.fromStyleFlags) !== undefined ? pickTmp : undefined)) === true) {
    throw new TypeError('air-render: raw style-contract FLAGS must not be copied into aParams.w; use resolveShadowEncoding / instanceFlagsFromShadow');
  }
  const flagsRaw = pickF_flags(spec, inner);
  let flags = sanitizeInstanceFlags(flagsRaw !== undefined ? flagsRaw : (paramsRaw ? finiteOr(paramsRaw[3], 0) : 0));

  const hadShadowFlag = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
  // M778: opacity is read once per instance (legacy-shadow check, opacity
  // multiply and legacy-gradient check all reuse this value).
  const opacityRaw = pickOwn(spec, inner, 'opacity');
  let hasShadowEncoding = false;
  let shadowEncBlur = 0;
  let shadowEncSpread = 0;
  let shadowEncOX = 0;
  let shadowEncOY = 0;
  if (shadowSpec) {
    const enc = resolveShadowEncodingInto(shadowSpec, SHADOW_ENCODING_SCRATCH);
    shadowEncBlur = enc.blur;
    shadowEncSpread = enc.spread;
    shadowEncOX = enc.offsetX;
    shadowEncOY = enc.offsetY;
    flags |= enc.flags;
    hasShadowEncoding = true;
    // Fail closed on the legacy M520 plan shape (f28560b6): role='shadow',
    // flags=0, extra=[0, opacity, blur, spread] with a pre-offset/expanded
    // rect. Current buildRenderPlan emits canonical slots (flags set,
    // extra=[blur, spread, offsetX, offsetY], unexpanded rect); no producer
    // emits the legacy shape, so it is rejected instead of reinterpreted.
    const looksLegacyExtra = planExtra && planExtra.length >= 4
      && finiteOr(planExtra[0], -1) === 0
      && opacityRaw !== undefined
      && planExtra[1] === opacityRaw
      && finiteOr(planExtra[2], NaN) === shadowEncBlur
      && finiteOr(planExtra[3], NaN) === shadowEncSpread;
    if (!hadShadowFlag && planShape && pickOwn(spec, inner, 'role') === 'shadow' && looksLegacyExtra) {
      throw new TypeError('air-render: legacy M520 shadow plan item rejected (extra=[0, opacity, blur, spread] without shadow flags); use canonical shadow slots with flags and unexpanded rect');
    }
  }
  if (((ownProperty.call(spec, 'outerShadow') && (pickTmp = spec.outerShadow) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'outerShadow') && (pickTmp = inner.outerShadow) !== undefined ? pickTmp : undefined)) === true) flags |= INSTANCE_FLAGS.OUTER_SHADOW;
  if (((ownProperty.call(spec, 'insetShadow') && (pickTmp = spec.insetShadow) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'insetShadow') && (pickTmp = inner.insetShadow) !== undefined ? pickTmp : undefined)) === true) flags |= INSTANCE_FLAGS.INSET_SHADOW;

  let colorRaw = pickF_aColor(spec, inner);
  if (colorRaw === undefined) colorRaw = pickF_color(spec, inner);
  if (colorRaw === undefined && shadowSpec && shadowSpec.color !== undefined) colorRaw = shadowSpec.color;
  if (colorRaw === undefined && hasShadowEncoding) colorRaw = [0, 0, 0, 0.5];
  let aColor = colorRaw !== undefined ? parseColor(colorRaw) : [1, 1, 1, 1];
  if (opacityRaw !== undefined && !planShape) {
    const op = clamp01(finiteOr(opacityRaw, 1));
    aColor = [aColor[0], aColor[1], aColor[2], aColor[3] * op];
  }

  const borderWidthRaw = pickF_borderWidth(spec, inner);
  const borderRaw = ((ownProperty.call(spec, 'border') && (pickTmp = spec.border) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'border') && (pickTmp = inner.border) !== undefined ? pickTmp : undefined));
  const borderWidth = borderWidthRaw !== undefined
    ? Math.max(0, finiteOr(borderWidthRaw, 0))
    : (Array.isArray(borderRaw) ? Math.max(0, finiteOr(borderRaw[0], 0)) : Math.max(0, finiteOr(borderRaw, 0)));

  const stops = extractStops(spec, inner, gradientSpec, inlineGradientStops);
  const angleOuter = ((ownProperty.call(spec, 'angle') && (pickTmp = spec.angle) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'angle') && (pickTmp = inner.angle) !== undefined ? pickTmp : undefined));
  const angleDegOuter = ((ownProperty.call(spec, 'angleDeg') && (pickTmp = spec.angleDeg) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'angleDeg') && (pickTmp = inner.angleDeg) !== undefined ? pickTmp : undefined));
  const gradAngleRaw = angleOuter !== undefined
    ? angleOuter
    : (angleDegOuter !== undefined
      ? angleDegOuter
      : (gradientSpec ? (gradientSpec.angle !== undefined ? gradientSpec.angle : gradientSpec.angleDeg) : undefined));
  const stopBaseOuter = ((ownProperty.call(spec, 'stopBase') && (pickTmp = spec.stopBase) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'stopBase') && (pickTmp = inner.stopBase) !== undefined ? pickTmp : undefined));
  const gradStopBaseExplicit = stopBaseOuter !== undefined
    ? stopBaseOuter
    : (gradientSpec && gradientSpec.stopBase !== undefined ? gradientSpec.stopBase : undefined);
  const stopCountOuter = ((ownProperty.call(spec, 'stopCount') && (pickTmp = spec.stopCount) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'stopCount') && (pickTmp = inner.stopCount) !== undefined ? pickTmp : undefined));
  const gradStopCountExplicit = stopCountOuter !== undefined
    ? stopCountOuter
    : (gradientSpec && gradientSpec.stopCount !== undefined ? gradientSpec.stopCount : undefined);

  const isGradientKind = kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD
    || kind === CONIC_GRAD_KIND;
  // Fail closed on the legacy M520 gradient plan shape: plan item with a
  // gradient spec, no explicit stopBase, and extra=[stopCount, opacity,
  // angle|?, radius] (extra[1] duplicating opacity, extra[0] duplicating
  // stops.length). Current buildRenderPlan emits canonical slots with
  // interned stopBase/stopCount; no producer emits the legacy layout.
  if (
    isGradientKind
    && planShape
    && gradientSpec
    && gradStopBaseExplicit === undefined
    && planExtra
    && planExtra.length >= 4
    && opacityRaw !== undefined
    && planExtra[1] === opacityRaw
    && stops
    && planExtra[0] === stops.length
  ) {
    throw new TypeError('air-render: legacy M520 gradient plan item rejected (extra=[stopCount, opacity, ...] without stopBase); use canonical gradient slots with interned stopBase/stopCount');
  }


  const explicitAExtra = pickF_aExtra(spec, inner);
  const genericExtra = Array.isArray(rawExtra) ? rawExtra : null;
  let aExtra;
  let radialUV = null;

  if (explicitAExtra) {
    // M629: explicit aExtra bypassed the gradient-kind branches below, so a
    // repeating-gradient spec arriving with pre-packed slots silently lost
    // GRADIENT_REPEAT. Honor the declaration on this path too (slots unchanged).
    if ((kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD || kind === CONIC_GRAD_KIND)
      && ((gradientSpec && gradientSpec.repeating === true) || pickF_repeating(spec, inner) === true)) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    aExtra = readVec4(explicitAExtra, VEC4_ZERO);
  } else if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) {
    if (hasShadowEncoding) {
      aExtra = [shadowEncBlur, shadowEncSpread, shadowEncOX, shadowEncOY];
    } else if (planShape && planExtra) {
      aExtra = readVec4(planExtra, VEC4_ZERO);
    } else {
      const blurRaw = pickOwn(spec, inner, 'blur');
      const spreadRaw = pickOwn(spec, inner, 'spread');
      const offsetVal = ((ownProperty.call(spec, 'offset') && (pickTmp = spec.offset) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'offset') && (pickTmp = inner.offset) !== undefined ? pickTmp : undefined)) || ((ownProperty.call(spec, 'shadowOffset') && (pickTmp = spec.shadowOffset) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'shadowOffset') && (pickTmp = inner.shadowOffset) !== undefined ? pickTmp : undefined));
      let oxRaw;
      let oyRaw;
      if (Array.isArray(offsetVal) && offsetVal.length >= 2) {
        oxRaw = offsetVal[0];
        oyRaw = offsetVal[1];
      } else {
        oxRaw = ((ownProperty.call(spec, 'offsetX') && (pickTmp = spec.offsetX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'offsetX') && (pickTmp = inner.offsetX) !== undefined ? pickTmp : undefined));
        oyRaw = ((ownProperty.call(spec, 'offsetY') && (pickTmp = spec.offsetY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'offsetY') && (pickTmp = inner.offsetY) !== undefined ? pickTmp : undefined));
      }
      const fallbackBlur = blurRaw !== undefined ? blurRaw : ((ownProperty.call(spec, 'shadowBlur') && (pickTmp = spec.shadowBlur) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'shadowBlur') && (pickTmp = inner.shadowBlur) !== undefined ? pickTmp : undefined));
      const fallbackSpread = spreadRaw !== undefined ? spreadRaw : ((ownProperty.call(spec, 'shadowSpread') && (pickTmp = spec.shadowSpread) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'shadowSpread') && (pickTmp = inner.shadowSpread) !== undefined ? pickTmp : undefined));
      const enc = resolveShadowEncodingValuesInto(
        fallbackBlur,
        fallbackSpread,
        oxRaw,
        oyRaw,
        (flags & INSTANCE_FLAGS.INSET_SHADOW) !== 0,
        SHADOW_ENCODING_SCRATCH,
      );
      aExtra = [enc.blur, enc.spread, enc.offsetX, enc.offsetY];
    }
  } else if (kind === RENDER_KIND.LINEAR_GRAD) {
    let angleRaw = gradAngleRaw;
    let slotBase;
    let slotCount;
    let slotBorder;
    if (planShape && planExtra) {
      if (angleRaw === undefined) angleRaw = planExtra[0];
      slotBase = planExtra[1];
      slotCount = planExtra[2];
      slotBorder = planExtra[3];
    } else if (genericExtra) {
      if (angleRaw === undefined) angleRaw = genericExtra[0];
      slotBase = genericExtra[1];
      slotCount = genericExtra[2];
      slotBorder = genericExtra[3];
    }
    const angleDeg = finiteOr(angleRaw, 180);
    const sc = resolveGradientStopsFor(stops, gradientTableBuilder, gradStopBaseExplicit, gradStopCountExplicit, slotBase, slotCount);
    const gradStopBase = sc.stopBase;
    const gradStopCount = sc.stopCount;
    const bw = borderWidthRaw !== undefined ? borderWidth : Math.max(0, finiteOr(slotBorder, borderWidth));
    if ((gradientSpec && gradientSpec.repeating === true) || pickF_repeating(spec, inner) === true) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    aExtra = [angleDeg, gradStopBase, gradStopCount, bw];
  } else if (kind === RENDER_KIND.RADIAL_GRAD) {
    let slotRx;
    let slotRy;
    let slotCx;
    let slotCy;
    if (planShape && planExtra) {
      slotRx = planExtra[0];
      slotRy = planExtra[1];
      slotCx = planExtra[2];
      slotCy = planExtra[3];
    } else if (genericExtra) {
      slotRx = genericExtra[0];
      slotRy = genericExtra[1];
      slotCx = genericExtra[2];
      slotCy = genericExtra[3];
    }
    if ((gradientSpec && gradientSpec.repeating === true) || pickF_repeating(spec, inner) === true) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    let rxRaw = ((ownProperty.call(spec, 'rx') && (pickTmp = spec.rx) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'rx') && (pickTmp = inner.rx) !== undefined ? pickTmp : undefined));
    if (rxRaw === undefined && gradientSpec && gradientSpec.rx !== undefined) rxRaw = gradientSpec.rx;
    let ryRaw = ((ownProperty.call(spec, 'ry') && (pickTmp = spec.ry) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'ry') && (pickTmp = inner.ry) !== undefined ? pickTmp : undefined));
    if (ryRaw === undefined && gradientSpec && gradientSpec.ry !== undefined) ryRaw = gradientSpec.ry;
    const specRadius = pickF_radius(spec, inner);
    let radius;
    if (gradientSpec && Number.isFinite(finiteOr(gradientSpec.radius, NaN))) {
      radius = finiteOr(gradientSpec.radius, NaN);
    } else if (typeof specRadius === 'number' && Number.isFinite(specRadius)) {
      radius = specRadius;
    } else {
      radius = NaN;
    }
    if (Number.isFinite(radius) && radius > 0) {
      if (rxRaw === undefined || rxRaw === null) rxRaw = radius;
      if (ryRaw === undefined || ryRaw === null) ryRaw = radius;
    }
    // M981: an explicit scalar `radius` is a CIRCLE radius (CSS circle
    // sizing), so it feeds rx and ry equally. When no radius and no axis
    // radii are given, the CSS default ellipse (farthest-corner) spans the
    // box: rx = w/2 and ry = h/2 are DIFFERENT on a non-square box
    // (200x100 -> [100, 50]), which keeps elliptical contours; collapsing
    // both to one scalar would force circular rings. Only an explicitly
    // single-axis radius (rx without ry or vice versa) still mirrors to
    // the other axis above, matching the historical scalar-radius path.
    const rx = Math.max(0.0001, finiteOr(rxRaw, finiteOr(slotRx, posSize[2] * 0.5)));
    const ry = Math.max(0.0001, finiteOr(ryRaw, finiteOr(slotRy, posSize[3] * 0.5)));
    const centerRaw = ((ownProperty.call(spec, 'center') && (pickTmp = spec.center) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'center') && (pickTmp = inner.center) !== undefined ? pickTmp : undefined));
    let cxRaw;
    let cyRaw;
    if (centerRaw && centerRaw.length >= 2) {
      cxRaw = centerRaw[0];
      cyRaw = centerRaw[1];
    } else {
      cxRaw = ((ownProperty.call(spec, 'centerX') && (pickTmp = spec.centerX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'centerX') && (pickTmp = inner.centerX) !== undefined ? pickTmp : undefined));
      if (cxRaw === undefined) cxRaw = ((ownProperty.call(spec, 'cx') && (pickTmp = spec.cx) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'cx') && (pickTmp = inner.cx) !== undefined ? pickTmp : undefined));
      if (cxRaw === undefined && gradientSpec) cxRaw = gradientSpec.centerX !== undefined ? gradientSpec.centerX : gradientSpec.cx;
      if (cxRaw === undefined) cxRaw = slotCx;
      cyRaw = ((ownProperty.call(spec, 'centerY') && (pickTmp = spec.centerY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'centerY') && (pickTmp = inner.centerY) !== undefined ? pickTmp : undefined));
      if (cyRaw === undefined) cyRaw = ((ownProperty.call(spec, 'cy') && (pickTmp = spec.cy) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'cy') && (pickTmp = inner.cy) !== undefined ? pickTmp : undefined));
      if (cyRaw === undefined && gradientSpec) cyRaw = gradientSpec.centerY !== undefined ? gradientSpec.centerY : gradientSpec.cy;
      if (cyRaw === undefined) cyRaw = slotCy;
    }
    const cx = finiteOr(cxRaw, 0);
    const cy = finiteOr(cyRaw, 0);
    aExtra = [rx, ry, cx, cy];

    let uvrRaw = pickF_aUVRect(spec, inner);
    if (uvrRaw === undefined) uvrRaw = pickF_uvRect(spec, inner);
    if (uvrRaw === undefined) uvrRaw = null;
    const slotBase = uvrRaw ? finiteOr(uvrRaw[0], 0) : 0;
    const slotCountRaw = uvrRaw ? finiteOr(uvrRaw[1], 0) : 0;
    const sc = resolveGradientStopsFor(stops, gradientTableBuilder, gradStopBaseExplicit, gradStopCountExplicit, slotBase, slotCountRaw > 0 ? slotCountRaw : undefined);
    const gradStopBase = sc.stopBase;
    const gradStopCount = sc.stopCount;
    radialUV = [gradStopBase, gradStopCount, uvrRaw ? finiteOr(uvrRaw[2], 0) : 0, uvrRaw ? finiteOr(uvrRaw[3], 0) : 0];
  } else if (kind === CONIC_GRAD_KIND) {
    // M900 conic packing, mirroring the radial branch's slot discipline:
    // aExtra carries [fromAngleDeg, centerOffX, centerOffY, borderWidth] and
    // stopBase/stopCount ride aUVRect[0..1]. Geometry precedence mirrors
    // radial: flat numeric fields win over the gradient spec, then
    // generic/plan extra slots, then the shared conicGradientGeometry
    // defaults (missing angle 0, missing center = box center). The geometry
    // helper consumes the spec's own center/from carriers (M854 shapes),
    // while flat spec fields (fromAngleDeg/centerX/centerY/cx/cy) override
    // the corresponding axis only, exactly like the radial overrides below.
    let slotCx;
    let slotCy;
    let slotBorder;
    if (planShape && planExtra) {
      slotCx = planExtra[1];
      slotCy = planExtra[2];
      slotBorder = planExtra[3];
    } else if (genericExtra) {
      slotCx = genericExtra[1];
      slotCy = genericExtra[2];
      slotBorder = genericExtra[3];
    }
    if ((gradientSpec && gradientSpec.repeating === true) || pickF_repeating(spec, inner) === true) {
      flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
    }
    const geomSrc = gradientSpec && typeof gradientSpec === 'object' ? gradientSpec : null;
    const baseGeom = conicGeometryInto(geomSrc, posSize[2], posSize[3], CONIC_GEOM_SCRATCH);
    const baseFromAngleDeg = baseGeom.fromAngleDeg;
    const baseCenterX = baseGeom.centerX;
    const baseCenterY = baseGeom.centerY;
    let fromRaw = ((ownProperty.call(spec, 'fromAngleDeg') && (pickTmp = spec.fromAngleDeg) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'fromAngleDeg') && (pickTmp = inner.fromAngleDeg) !== undefined ? pickTmp : undefined));
    if (fromRaw === undefined) fromRaw = ((ownProperty.call(spec, 'angleDeg') && (pickTmp = spec.angleDeg) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'angleDeg') && (pickTmp = inner.angleDeg) !== undefined ? pickTmp : undefined));
    if (fromRaw === undefined) fromRaw = ((ownProperty.call(spec, 'angle') && (pickTmp = spec.angle) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'angle') && (pickTmp = inner.angle) !== undefined ? pickTmp : undefined));
    if (fromRaw === undefined && geomSrc) {
      fromRaw = geomSrc.fromAngleDeg !== undefined ? geomSrc.fromAngleDeg
        : (geomSrc.angleDeg !== undefined ? geomSrc.angleDeg
          : (geomSrc.angle !== undefined ? geomSrc.angle : geomSrc.from));
    }
    if (fromRaw === undefined && planShape && planExtra) fromRaw = planExtra[0];
    if (fromRaw === undefined && genericExtra) fromRaw = genericExtra[0];
    const fromAngleDeg = finiteOr(fromRaw, baseFromAngleDeg);
    let cxRaw = ((ownProperty.call(spec, 'centerX') && (pickTmp = spec.centerX) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'centerX') && (pickTmp = inner.centerX) !== undefined ? pickTmp : undefined));
    if (cxRaw === undefined) cxRaw = ((ownProperty.call(spec, 'cx') && (pickTmp = spec.cx) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'cx') && (pickTmp = inner.cx) !== undefined ? pickTmp : undefined));
    if (cxRaw === undefined) cxRaw = slotCx;
    let cyRaw = ((ownProperty.call(spec, 'centerY') && (pickTmp = spec.centerY) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'centerY') && (pickTmp = inner.centerY) !== undefined ? pickTmp : undefined));
    if (cyRaw === undefined) cyRaw = ((ownProperty.call(spec, 'cy') && (pickTmp = spec.cy) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'cy') && (pickTmp = inner.cy) !== undefined ? pickTmp : undefined));
    if (cyRaw === undefined) cyRaw = slotCy;
    const cx = cxRaw === undefined || cxRaw === null
      ? baseCenterX
      : conicCenterAxisPx(cxRaw, posSize[2], baseCenterX);
    const cy = cyRaw === undefined || cyRaw === null
      ? baseCenterY
      : conicCenterAxisPx(cyRaw, posSize[3], baseCenterY);
    const bw = borderWidthRaw !== undefined ? borderWidth : Math.max(0, finiteOr(slotBorder, borderWidth));
    aExtra = [fromAngleDeg, cx, cy, bw];

    let uvrRaw = pickF_aUVRect(spec, inner);
    if (uvrRaw === undefined) uvrRaw = pickF_uvRect(spec, inner);
    if (uvrRaw === undefined) uvrRaw = null;
    const slotBase = uvrRaw ? finiteOr(uvrRaw[0], 0) : 0;
    const slotCountRaw = uvrRaw ? finiteOr(uvrRaw[1], 0) : 0;
    const sc = resolveGradientStopsFor(stops, gradientTableBuilder, gradStopBaseExplicit, gradStopCountExplicit, slotBase, slotCountRaw > 0 ? slotCountRaw : undefined);
    const gradStopBase = sc.stopBase;
    const gradStopCount = sc.stopCount;
    radialUV = [gradStopBase, gradStopCount, uvrRaw ? finiteOr(uvrRaw[2], 0) : 0, uvrRaw ? finiteOr(uvrRaw[3], 0) : 0];
  } else if (kind === RENDER_KIND.BOX) {
    let bw = borderWidth;
    if (borderWidthRaw === undefined && genericExtra) {
      bw = Math.max(0, finiteOr(genericExtra[0], bw));
    }
    aExtra = [bw, 0, 0, 0];
  } else {
    aExtra = [0, 0, 0, 0];
  }

  const borderColorRawOuter = pickF_aBorderColor(spec, inner);
  const borderColorRaw = borderColorRawOuter !== undefined ? borderColorRawOuter : pickF_borderColor(spec, inner);
  let aBorderColor = borderColorRaw !== undefined ? parseColor(borderColorRaw) : [0, 0, 0, 0];

  const clipRawOuter = ((ownProperty.call(spec, 'aClipRect') && (pickTmp = spec.aClipRect) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'aClipRect') && (pickTmp = inner.aClipRect) !== undefined ? pickTmp : undefined));
  const clipRaw = clipRawOuter !== undefined ? clipRawOuter : ((ownProperty.call(spec, 'clipRect') && (pickTmp = spec.clipRect) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'clipRect') && (pickTmp = inner.clipRect) !== undefined ? pickTmp : undefined));
  let aClipRect;
  if (clipRaw && typeof clipRaw.length !== 'number' && typeof clipRaw === 'object') {
    aClipRect = [
      finiteOr(clipRaw.x, 0),
      finiteOr(clipRaw.y, 0),
      finiteOr(clipRaw.w !== undefined ? clipRaw.w : clipRaw.width, -1),
      finiteOr(clipRaw.h !== undefined ? clipRaw.h : clipRaw.height, 0),
    ];
  } else {
    aClipRect = clipRaw ? readVec4(clipRaw, VEC4_CLIP_NONE) : [0, 0, -1, 0];
  }

  let aUVRect;
  if (radialUV) {
    aUVRect = radialUV;
  } else {
    let uvRaw = pickF_aUVRect(spec, inner);
    if (uvRaw === undefined) uvRaw = pickF_uvRect(spec, inner);
    if (uvRaw === undefined || uvRaw === null) {
      const glyphUvsRaw = pickOwn(spec, inner, 'glyphUvs');
      if (glyphUvsRaw !== undefined) uvRaw = glyphUvsRaw;
    }
    aUVRect = uvRaw ? readVec4(uvRaw, VEC4_UV_DEFAULT) : [0, 0, 1, 1];
  }

  // M613 text-stroke: GLYPH-only. Spec forms: textStroke {width|widthPx, color},
  // or flat strokeWidth/strokeColor (+ optional sdfRadiusPx on either shape).
  // Invalid width/color leaves the instance exactly as before (no flag).
  // M629: alpha<=0 stroke color matches air-font normalizeTextStrokeInput (no
  // flag); a flat width only wins when finite and positive (0/NaN/Infinity fall
  // back to the box width); widths clamp to MAX_TEXT_STROKE_WIDTH_PX so a huge
  // input cannot overflow the Float32 instance slot; hostile getters degrade
  // to "no stroke" instead of throwing out of field construction.
  if (kind === RENDER_KIND.GLYPH) {
    const tsOuter = hasOwn(spec, 'textStroke') && spec.textStroke !== undefined ? spec.textStroke : undefined;
    const tsInner = inner && typeof inner === 'object' && hasOwn(inner, 'textStroke') ? inner.textStroke : undefined;
    const tsBox = tsOuter !== undefined && tsOuter !== null && typeof tsOuter === 'object' && !Array.isArray(tsOuter)
      ? tsOuter
      : (tsInner !== undefined && tsInner !== null && typeof tsInner === 'object' && !Array.isArray(tsInner) ? tsInner : null);
    let boxWidthRaw;
    if (tsBox) {
      try {
        boxWidthRaw = tsBox.width !== undefined ? tsBox.width : tsBox.widthPx;
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; boxWidthRaw = undefined; }
    }
    const flatWidth = ((ownProperty.call(spec, 'strokeWidth') && (pickTmp = spec.strokeWidth) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'strokeWidth') && (pickTmp = inner.strokeWidth) !== undefined ? pickTmp : undefined));
    // M923: stroke widths are CSS px. Accept px-suffixed strings ("1.6px")
    // via shadowLengthPx alongside plain numbers, exactly like
    // normalizeTextStrokeSpec, so the two readers can never disagree on
    // whether a spec strokes. Zero/negative/non-finite/non-px widths mean
    // no stroke (CSS -webkit-text-stroke: 0 paints nothing).
    const flatPx = flatWidth !== undefined ? shadowLengthPx(flatWidth) : NaN;
    const flatW = Number.isFinite(flatPx) && flatPx > 0 ? flatPx : 0;
    const boxPx = boxWidthRaw !== undefined ? shadowLengthPx(boxWidthRaw) : NaN;
    const boxW = Number.isFinite(boxPx) && boxPx > 0 ? boxPx : 0;
    const strokeW = flatW > 0 ? flatW : boxW;
    if (strokeW > 0 && Number.isFinite(strokeW)) {
      let strokeColorRaw = ((ownProperty.call(spec, 'strokeColor') && (pickTmp = spec.strokeColor) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'strokeColor') && (pickTmp = inner.strokeColor) !== undefined ? pickTmp : undefined));
      if (strokeColorRaw === undefined && tsBox) {
        try { strokeColorRaw = tsBox.color; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; strokeColorRaw = undefined; }
      }
      if (strokeColorRaw === undefined && tsBox) {
        try { strokeColorRaw = tsBox.strokeColor; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; strokeColorRaw = undefined; }
      }
      let strokeColor = null;
      if (strokeColorRaw !== undefined && strokeColorRaw !== null) {
        try { strokeColor = parseColor(strokeColorRaw); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; strokeColor = null; }
      }
      // M643 R2: a shadow bit already set means aExtra/aBorderColor carry the
      // shadow encoding, and the shader checks shadow before stroke. Setting
      // GLYPH_STROKE here would overwrite the shadow slots with stroke values
      // and render a hybrid garbage instance (stroke width read as blur).
      // Shadow wins: stroke contribution is skipped entirely. True
      // shadow+stroke composition needs two instances (follow-up F1).
      const hasShadowFlag = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      if (strokeColor && strokeColor[3] > 0 && !hasShadowFlag) {
        let radiusRaw = ((ownProperty.call(spec, 'sdfRadiusPx') && (pickTmp = spec.sdfRadiusPx) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'sdfRadiusPx') && (pickTmp = inner.sdfRadiusPx) !== undefined ? pickTmp : undefined));
        if (radiusRaw === undefined && tsBox) {
          try { radiusRaw = tsBox.sdfRadiusPx; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; radiusRaw = undefined; }
        }
        if (radiusRaw === undefined && tsBox) {
          try { radiusRaw = tsBox.sdfRadius; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; radiusRaw = undefined; }
        }
        // M820 (M754 LOW residual): narrow the soft edge toward the raster
        // AA scale. No explicit radius (missing/zero/non-finite/negative)
        // now defaults to 1.0 instead of 1.5; explicit radii clamp to
        // [0.25, 1.0] so a legacy 1.5 default can no longer widen the band.
        const explicitRadius = finiteOr(radiusRaw, NaN);
        const sdfRadius = Number.isFinite(explicitRadius) && explicitRadius > 0
          ? Math.min(1.0, Math.max(0.25, Math.min(MAX_TEXT_STROKE_WIDTH_PX, explicitRadius)))
          : 1.0;
        flags |= INSTANCE_FLAGS.GLYPH_STROKE;
        aExtra = [Math.min(strokeW, MAX_TEXT_STROKE_WIDTH_PX), sdfRadius, 0, 0];
        aBorderColor = strokeColor;
      }
    }
  }

  // M660 pack-time reconciliation for a caller-supplied GLYPH_STROKE bit
  // (raw flags / aParams). The stroke block above only ever *sets* the bit;
  // a raw bit with no valid stroke payload (zero aExtra, transparent border,
  // non-GLYPH kind, a shadow bit sharing the slots, or a spec this function
  // just rejected) would enter the shader stroke branch with garbage slots.
  // Keep the bit only for a complete, shadow-free GLYPH packing; otherwise
  // clear the bit and leave every slot byte-identical.
  if ((flags & INSTANCE_FLAGS.GLYPH_STROKE) !== 0) {
    const hasShadowBit = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
    const packedWidth = aExtra ? finiteOr(aExtra[0], 0) : 0;
    const packedAlpha = aBorderColor ? finiteOr(aBorderColor[3], 0) : 0;
    if (kind !== RENDER_KIND.GLYPH || hasShadowBit || !(packedWidth > 0) || !(packedAlpha > 0)) {
      flags &= ~INSTANCE_FLAGS.GLYPH_STROKE;
    }
  }

  // M788: a valid resolved shape (or a prepacked clip slot) sets
  // CLIP_PATH; the packer assigns the concrete auxHandle slot. A bare
  // bit with no valid shape and no slot would make the shader sample
  // garbage table rows, so it is cleared (slots untouched otherwise).
  // A prepacked non-negative auxHandle with no shape keeps the bit
  // (caller-owned table, documented follow-up for raw arrays).
  let clipShapeRaw = null;
  let clipSlotRaw = undefined;
  try {
    const clipShapeValue = pickF_resolvedClipPath(spec, inner);
    clipShapeRaw = clipShapeValue !== undefined && clipShapeValue !== null ? clipShapeValue : null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    clipShapeRaw = null;
  }
  try {
    clipSlotRaw = ((ownProperty.call(spec, 'clipSlot') && (pickTmp = spec.clipSlot) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'clipSlot') && (pickTmp = inner.clipSlot) !== undefined ? pickTmp : undefined));
    if (clipSlotRaw === undefined) clipSlotRaw = ((ownProperty.call(spec, 'clipHandle') && (pickTmp = spec.clipHandle) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'clipHandle') && (pickTmp = inner.clipHandle) !== undefined ? pickTmp : undefined));
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    clipSlotRaw = undefined;
  }
  let hasValidClipShape = false;
  if (clipShapeRaw !== null) {
    // Fail closed: a present-but-invalid clip shape never silently drops the
    // clip and paints the element unclipped.
    const normalizedClip = normalizeResolvedClipShape(clipShapeRaw);
    if (normalizedClip === null) throw clipShapeInvalidError(clipShapeRaw);
    hasValidClipShape = true;
  }
  const hasClipSlot = typeof clipSlotRaw === 'number' && Number.isFinite(clipSlotRaw) && Math.round(clipSlotRaw) >= 0;
  if (hasValidClipShape || hasClipSlot) {
    flags |= INSTANCE_FLAGS.CLIP_PATH;
  } else if ((flags & INSTANCE_FLAGS.CLIP_PATH) !== 0) {
    const packedAux = Math.round(finiteOr(paramsRaw ? paramsRaw[2] : pickF_auxHandle(spec, inner), -1));
    if (!(packedAux >= 0)) flags &= ~INSTANCE_FLAGS.CLIP_PATH;
  }

  // M820 gradient-through-glyph fill (background-clip:text): GLYPH-only.
  // Occupies aColor/aRadius (see shaders.mjs bit8); aExtra/aBorderColor stay
  // available for the stroke encoding above, so stroke+gradient composes.
  // Shadow bits win (shader checks shadow first; aRadius/aColor would be
  // misread) — the fill contribution is skipped and the bit cleared.
  if (kind === RENDER_KIND.GLYPH) {
    const hasShadowBitG = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
    let gradNorm = null;
    let gradFrame = null;
    try {
      const tgOuter = hasOwn(spec, 'textGradient') && spec.textGradient !== undefined ? spec.textGradient : undefined;
      const tgInner = inner && typeof inner === 'object' && hasOwn(inner, 'textGradient') ? inner.textGradient : undefined;
      gradNorm = normalizeGlyphGradientSpec(tgOuter !== undefined ? tgOuter : tgInner);
      const frameOuter = ((ownProperty.call(spec, 'textGradientFrame') && (pickTmp = spec.textGradientFrame) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'textGradientFrame') && (pickTmp = inner.textGradientFrame) !== undefined ? pickTmp : undefined));
      const frameObj = frameOuter !== undefined && frameOuter !== null ? frameOuter : null;
      if (frameObj && typeof frameObj === 'object' && typeof frameObj.length === 'number' && frameObj.length >= 4) {
        gradFrame = [finiteOr(frameObj[0], NaN), finiteOr(frameObj[1], NaN), finiteOr(frameObj[2], NaN), finiteOr(frameObj[3], NaN)];
      } else if (frameObj && typeof frameObj === 'object') {
        gradFrame = [
          finiteOr(frameObj.x, NaN), finiteOr(frameObj.y, NaN),
          finiteOr(frameObj.w !== undefined ? frameObj.w : frameObj.width, NaN),
          finiteOr(frameObj.h !== undefined ? frameObj.h : frameObj.height, NaN),
        ];
      }
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      gradNorm = null;
      gradFrame = null;
    }
    if (gradNorm && !gradFrame) gradFrame = posSize.slice();
    if (gradNorm && gradFrame && !hasShadowBitG) {
      const geom = glyphGradientFrameGeometry(gradNorm, gradFrame);
      if (geom) {
        let stopBase = 0;
        let stopCount = 0;
        const explicitBase = ((ownProperty.call(spec, 'glyphGradientStopBase') && (pickTmp = spec.glyphGradientStopBase) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'glyphGradientStopBase') && (pickTmp = inner.glyphGradientStopBase) !== undefined ? pickTmp : undefined));
        if (explicitBase !== undefined && Number.isFinite(finiteOr(explicitBase, NaN))) {
          stopBase = Math.max(0, Math.round(finiteOr(explicitBase, 0)));
          const explicitCount = ((ownProperty.call(spec, 'glyphGradientStopCount') && (pickTmp = spec.glyphGradientStopCount) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'glyphGradientStopCount') && (pickTmp = inner.glyphGradientStopCount) !== undefined ? pickTmp : undefined));
          stopCount = explicitCount !== undefined
            ? Math.min(Math.max(0, Math.round(finiteOr(explicitCount, 0))), GRADIENT_TABLE_LAYOUT.MAX_STOPS)
            : Math.min(gradNorm.stops.length, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
        } else if (gradientTableBuilder && typeof gradientTableBuilder.addStops === 'function') {
          const normStops = gradNorm.stops;
          const stopsForTable = new Array(normStops.length);
          for (let si = 0; si < normStops.length; si += 1) {
            const st = normStops[si];
            const sp = st.pos === null ? undefined : st.pos;
            stopsForTable[si] = { pos: sp, offset: sp, color: st.color.slice() };
          }
          stopBase = gradientTableBuilder.addStops(stopsForTable);
          stopCount = Math.min(gradNorm.stops.length, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
        }
        if (stopCount > 0) {
          flags |= INSTANCE_FLAGS.GLYPH_GRADIENT_FILL;
          if (gradNorm.repeating) flags |= INSTANCE_FLAGS.GRADIENT_REPEAT;
          aColor = geom.color.slice();
          fields.aRadius = [stopBase, stopCount, geom.mode, 0];
          // aRadius carries gradient stops here, never corner radii; keep
          // aRadiusY zeroed so no stale elliptical radius leaks in.
          fields.aRadiusY = [0, 0, 0, 0];
        }
      }
    }
    // M820 pack-time reconciliation for a caller-supplied fill bit with no
    // valid payload we just packed (mirrors the M660 stroke reconcile).
    if ((flags & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL) !== 0) {
      const hasShadowBit = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      const packedCount = fields.aRadius ? finiteOr(fields.aRadius[1], 0) : 0;
      const packedMode = fields.aRadius ? finiteOr(fields.aRadius[2], 0) : 0;
      const packedLen = aColor ? finiteOr(aColor[3], 0) : 0;
      if (hasShadowBit || !(packedCount > 0) || !(packedMode === 0 || packedMode === 1) || !(packedLen > 0)) {
        flags &= ~INSTANCE_FLAGS.GLYPH_GRADIENT_FILL;
        flags &= ~INSTANCE_FLAGS.GRADIENT_REPEAT;
      }
    }
  }

  // M852 CSS outline hollow band: a pure outline instance (plan role
  // 'outline', or a bare spec carrying an `outline` object / flat
  // outlineWidths) packs as BOX kind with the OUTLINE flag, the outline
  // color in aColor and aExtra [widthPx, offsetPx, 0, 0]; the shader draws
  // only the band between the offset box and the offset+width box. The
  // normalization is delegated to normalizeOutlinePackSpec below (defined
  // after createInstanceFields; function declarations hoist). A caller-
  // supplied OUTLINE bit with no valid payload is reconciled below,
  // mirroring the M660 stroke / M820 glyph-fill pack-time reconciliation:
  // the bit is cleared and every slot stays byte-identical.
  let outlinePack = null;
  if (kind === RENDER_KIND.BOX) {
    // M778: probe the outline carriers once (own keys / nested `in`, no
    // getter invocation) so a plain BOX spec skips the normalizer call
    // entirely; hostile probes fall through to the full path (same degrade).
    let outlineCandidate = true;
    try {
      outlineCandidate = (spec != null && ownProperty.call(spec, 'role'))
        || (inner != null && 'role' in inner)
        || hasAnyCarrierKey(spec, inner, OUTLINE_KEYS);
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      outlineCandidate = true;
    }
    if (outlineCandidate) {
      try {
        outlinePack = normalizeOutlinePackSpec(spec, inner, OUTLINE_PACK_SCRATCH);
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        outlinePack = null;
      }
    }
    if (outlinePack && outlinePack.valid) {
      const hasShadowBitO = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      if (!hasShadowBitO) {
        flags |= INSTANCE_FLAGS.OUTLINE;
        // M1435: solid packs style code 0, byte-identical to the M852
        // [width, offset, 0, 0] slot value.
        aExtra = [outlinePack.width, outlinePack.offset, outlineStyleCode(outlinePack.style), 0];
        aColor = outlinePack.color.slice();
        aBorderColor = [0, 0, 0, 0];
      }
    }
    if ((flags & INSTANCE_FLAGS.OUTLINE) !== 0) {
      const hasShadowBitO = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      const packedW = aExtra ? finiteOr(aExtra[0], 0) : 0;
      const packedOff = aExtra ? finiteOr(aExtra[1], NaN) : NaN;
      const packedStyle = aExtra ? Math.round(finiteOr(aExtra[2], NaN)) : NaN;
      const packedAlpha = aColor ? finiteOr(aColor[3], 0) : 0;
      const okPacked = outlinePack && outlinePack.valid
        && Math.abs(packedW - outlinePack.width) < 1e-9
        && Math.abs(packedOff - outlinePack.offset) < 1e-9
        && packedStyle === outlineStyleCode(outlinePack.style);
      if (hasShadowBitO || !(packedW > 0) || !(packedAlpha > 0) || !okPacked) {
        flags &= ~INSTANCE_FLAGS.OUTLINE;
      }
    }
  } else if ((flags & INSTANCE_FLAGS.OUTLINE) !== 0) {
    // OUTLINE is a BOX-kind band only; any other kind carrying the bit is
    // cleared here so the shader never reads outline slots off a texture /
    // glyph / gradient packing.
    flags &= ~INSTANCE_FLAGS.OUTLINE;
  }

  const texPageOuter = pickF_texOrAtlasPage(spec, inner);
  let texPageRaw = texPageOuter;
  if (texPageRaw === undefined) {
    texPageRaw = pickOwn(spec, inner, 'texturePage');
    if (texPageRaw === undefined) texPageRaw = ((ownProperty.call(spec, 'page') && (pickTmp = spec.page) !== undefined) ? pickTmp : (inner != null && ownProperty.call(inner, 'page') && (pickTmp = inner.page) !== undefined ? pickTmp : undefined));
  }
  const texPage = Math.max(0, Math.round(finiteOr(
    texPageRaw,
    paramsRaw ? finiteOr(paramsRaw[1], 0) : 0,
  )));
  const auxHandle = Math.round(finiteOr(pickF_auxHandle(spec, inner), paramsRaw ? finiteOr(paramsRaw[2], -1) : -1));

  // M873 form-control pure primitives: `role: 'form-control'` bare items pack
  // verbatim (mode/fraction/checked/dotScale/borderWidth from extra/aExtra,
  // base color in aColor, accent/mark color in aBorderColor). Expanded
  // copies carry the bit via flags/aParams and the packed mode slots; the
  // reconciliation below keeps the bit only for a BOX packing whose mode
  // slots and base alpha are valid, mirroring the M660/M852 reconcile.
  {
    let fcRole = undefined;
    try { fcRole = pickOwn(spec, inner, 'role'); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; fcRole = undefined; }
    if (fcRole === 'form-control' && kind === RENDER_KIND.BOX) {
      flags |= INSTANCE_FLAGS.FORM_CONTROL;
      if (!explicitAExtra) {
        const srcSlots = Array.isArray(rawExtra) || ArrayBuffer.isView(rawExtra) ? rawExtra : null;
        aExtra = srcSlots
          ? readVec4(srcSlots, VEC4_ZERO)
          : [0, 0, 0, 0];
      }
    }
    if ((flags & INSTANCE_FLAGS.FORM_CONTROL) !== 0) {
      const hasShadowBitF = (flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0;
      const fcModeVal = aExtra ? finiteOr(aExtra[0], NaN) : NaN;
      const fcModeInt = Number.isFinite(fcModeVal) ? Math.round(fcModeVal) : NaN;
      const packedBaseAlpha = aColor ? finiteOr(aColor[3], 0) : 0;
      const modeOk = fcModeInt === 0 || fcModeInt === 1 || fcModeInt === 2 || fcModeInt === 3;
      // A caller-supplied bit is kept only for a complete packing: a pure
      // primitive (role), an expanded copy (we just packed its slots from
      // its own extra/aExtra), or a prepacked array path. A bare BOX spec
      // whose aExtra[0] is the border width (0) would otherwise read as
      // mode 0 (range track) with fraction 0 — garbage. Require a
      // positive mode payload: mode 1..3, or mode 0 with an explicit
      // fraction slot that is not both-zero with a zero border slot...
      // simpler and stricter: expanded copies and pure primitives carry
      // role 'form-control' OR extra/aExtra carrying the mode slots;
      // when neither role nor an explicit extra/aExtra declaration is
      // present, a bare bit has no payload and is cleared (M660 mirror).
      const hasExplicitSlots = explicitAExtra !== undefined
        || (Array.isArray(rawExtra) || ArrayBuffer.isView(rawExtra));
      const payloadOk = fcRole === 'form-control' || hasExplicitSlots;
      if (kind !== RENDER_KIND.BOX || hasShadowBitF || !modeOk || !(packedBaseAlpha > 0) || !payloadOk) {
        flags &= ~INSTANCE_FLAGS.FORM_CONTROL;
      } else if (fcRole === 'form-control') {
        // Normalize the carried slots so shader reads stay in range.
        const m0 = fcModeInt;
        const s1 = clamp01(finiteOr(aExtra[1], 0));
        const s2 = m0 === 3 ? clamp01(finiteOr(aExtra[2], 0.5)) : (m0 === 0 ? 0 : (finiteOr(aExtra[2], 0) > 0.5 ? 1 : 0));
        const s3 = m0 === 1 ? Math.min(MAX_FORM_CONTROL_BORDER_PX, Math.max(0, finiteOr(aExtra[3], 0))) : 0;
        aExtra = [m0, s1, s2, s3];
      }
    }
  }

  fields.aPosSize = posSize;
  fields.aMatLoc1 = aMatLoc1;
  fields.aMatLoc2 = aMatLoc2;
  fields.aColor = aColor;
  fields.aParams = [kind, texPage, auxHandle, flags];
  fields.aExtra = aExtra;
  fields.aBorderColor = aBorderColor;
  fields.aClipRect = aClipRect;
  fields.aUVRect = aUVRect;
  return fields;
}

// M852: normalized CSS outline for one BOX-family spec. Accepted shapes:
// - an `outline` object `{ width|outlineWidth, color|outlineColor,
//   offset|outlineOffset, style }` (plan/resolver token forms included;
//   a `currentColor` color degrades to opaque black like the shadow
//   layers, because a bare spec carries no computed color);
// - flat aliases `outlineWidth` / `outlineColor` / `outlineOffset` /
//   `outlineStyle` on the spec (or on `fields`); the flat width wins only
//   when it is a finite positive number (0/NaN/Infinity fall back to the
//   box width), mirroring the M629 text-stroke flat-width rule;
// - a plan item with `role: 'outline'` (M850 render-plan hook): the item's
//   own color/rect/radius are the outline paint, with width/offset from
//   `outlineWidth`/`extra[0..1]`/`aExtra[0..1]` in that order.
// Returns `{ valid: true, width, offset, color, style }`, or
// `{ valid: false, present }` where `present` marks that an outline was
// declared but does not paint (style none/hidden/auto, zero/negative/
// non-finite width, or a fully transparent/unparseable color). `present:
// false` means no outline was declared at all. M1435: dashed/dotted/double/
// groove/ridge/inset/outset paint via the OUTLINE_STYLE code packed in
// aExtra[2] (see shaders.mjs bit9); `auto` stays declared-but-unpainted
// (platform focus-ring semantics, documented follow-up). Never throws
// (hostile getters degrade to not-present), mirroring the M613/M820
// degrade contracts.
export const OUTLINE_PAINT_STYLES = Object.freeze([
  'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset',
]);
export const OUTLINE_DECLARED_STYLES = Object.freeze([
  'none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset', 'auto',
]);

// M1435: style keyword <-> OUTLINE_STYLE numeric slot code (aExtra[2]).
// Unknown keywords/codes fall back to solid (0), matching normalizeOutlineSpec
// treating an unrecognized style token as solid.
const OUTLINE_STYLE_CODE = Object.freeze({
  solid: OUTLINE_STYLE.SOLID,
  dashed: OUTLINE_STYLE.DASHED,
  dotted: OUTLINE_STYLE.DOTTED,
  double: OUTLINE_STYLE.DOUBLE,
  groove: OUTLINE_STYLE.GROOVE,
  ridge: OUTLINE_STYLE.RIDGE,
  inset: OUTLINE_STYLE.INSET,
  outset: OUTLINE_STYLE.OUTSET,
});
const OUTLINE_STYLE_BY_CODE = Object.freeze({
  [OUTLINE_STYLE.SOLID]: 'solid',
  [OUTLINE_STYLE.DASHED]: 'dashed',
  [OUTLINE_STYLE.DOTTED]: 'dotted',
  [OUTLINE_STYLE.DOUBLE]: 'double',
  [OUTLINE_STYLE.GROOVE]: 'groove',
  [OUTLINE_STYLE.RIDGE]: 'ridge',
  [OUTLINE_STYLE.INSET]: 'inset',
  [OUTLINE_STYLE.OUTSET]: 'outset',
});

function outlineStyleCode(style) {
  return hasOwn(OUTLINE_STYLE_CODE, style) ? OUTLINE_STYLE_CODE[style] : OUTLINE_STYLE.SOLID;
}

function readOutlineWidthRaw(box) {
  if (!box || typeof box !== 'object') return undefined;
  try {
    if (box.width !== undefined) return box.width;
    if (box.outlineWidth !== undefined) return box.outlineWidth;
    if (box.w !== undefined) return box.w;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return undefined; }
  return undefined;
}

function readOutlineOffsetRaw(box) {
  if (!box || typeof box !== 'object') return undefined;
  try {
    if (box.offset !== undefined) return box.offset;
    if (box.outlineOffset !== undefined) return box.outlineOffset;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return undefined; }
  return undefined;
}

function readOutlineColorRaw(box) {
  if (!box || typeof box !== 'object') return undefined;
  try {
    if (box.color !== undefined) return box.color;
    if (box.outlineColor !== undefined) return box.outlineColor;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return undefined; }
  return undefined;
}

function readOutlineStyleRaw(box) {
  if (!box || typeof box !== 'object') return undefined;
  try {
    if (box.style !== undefined) return box.style;
    if (box.outlineStyle !== undefined) return box.outlineStyle;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return undefined; }
  return undefined;
}

function outlineStyleKeyword(raw) {
  if (raw === undefined || raw === null) return null;
  const t = String(raw).trim().toLowerCase();
  if (!t) return null;
  const tokens = t.split(/\s+/);
  const styles = OUTLINE_DECLARED_STYLES;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    for (let s = 0; s < styles.length; s += 1) {
      if (styles[s] === tok) return tok;
    }
  }
  return null;
}

export function normalizeOutlineSpec(raw, fallbackColor) {
  try {
    if (raw === null || raw === undefined) return { valid: false, present: false };
    let box = null;
    let declared = false;
    if (typeof raw === 'string') {
      // Shorthand string form: "2px solid rgb(255 0 0)" / "none". Only the
      // width/style tokens are recovered here; the color token is the
      // trailing remainder (functional colors contain spaces, so parse
      // from the first '(' when present).
      const text = raw.trim();
      if (!text) return { valid: false, present: false };
      declared = true;
      let widthRaw;
      let style = null;
      let colorRaw;
      const parenIdx = text.indexOf('(');
      const head = (parenIdx >= 0 ? text.slice(0, parenIdx) : text).trim();
      for (const tok of head.split(/\s+/).filter(Boolean)) {
        if (style === null && OUTLINE_DECLARED_STYLES.includes(tok.toLowerCase())) {
          style = tok.toLowerCase();
        } else if (widthRaw === undefined && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%)?$/i.test(tok)) {
          widthRaw = tok.toLowerCase().endsWith('px') ? tok.slice(0, -2) : tok;
        }
      }
      if (parenIdx >= 0) {
        const open = text.indexOf('(');
        const close = text.lastIndexOf(')');
        // The color is the function token itself (rgb/hsl/var/...); the
        // slice must start at the function name, not at the parenthesis.
        let fnStart = open;
        while (fnStart > 0 && /[A-Za-z0-9_-]/.test(text[fnStart - 1])) fnStart -= 1;
        colorRaw = close > open ? text.slice(fnStart, close + 1) : undefined;
      } else {
        const tail = head.split(/\s+/).filter(Boolean)
          .filter((tok) => !OUTLINE_DECLARED_STYLES.includes(tok.toLowerCase())
            && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|%)?$/i.test(tok));
        colorRaw = tail.length ? tail[tail.length - 1] : undefined;
      }
      box = { width: widthRaw, offset: undefined, color: colorRaw, style };
    } else if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 1) return { valid: false, present: false };
      // Tuple mirrors the plan extra layout: [widthPx, offsetPx, color?].
      declared = true;
      box = { width: raw[0], offset: raw.length > 1 ? raw[1] : undefined, color: raw.length > 2 ? raw[2] : undefined, style: undefined };
    } else if (typeof raw === 'object') {
      declared = true;
      box = raw;
    } else {
      return { valid: false, present: false };
    }
    const style = outlineStyleKeyword(readOutlineStyleRaw(box));
    if (style === 'none' || style === 'hidden') return { valid: false, present: true };
    if (style !== null && !OUTLINE_PAINT_STYLES.includes(style)) return { valid: false, present: true };
    // Width: only an explicit finite value paints. Box width (clamped)
    // wins over a zero/NaN/Infinity flat alias only when the flat value is
    // not a finite positive number (M629 mirror).
    const widthRaw = readOutlineWidthRaw(box);
    const widthNum = widthRaw !== undefined ? finiteOr(widthRaw, NaN) : NaN;
    const width = Number.isFinite(widthNum) && widthNum > 0 ? widthNum : 0;
    if (!(width > 0)) return { valid: false, present: declared };
    const offsetNum = finiteOr(readOutlineOffsetRaw(box), 0);
    const offset = Math.max(-MAX_OUTLINE_OFFSET_PX, Math.min(MAX_OUTLINE_OFFSET_PX, Number.isFinite(offsetNum) ? offsetNum : 0));
    let colorRaw = readOutlineColorRaw(box);
    if (colorRaw === undefined && fallbackColor !== undefined) colorRaw = fallbackColor;
    const color = resolveShadowLayerColor(colorRaw);
    if (!(color[3] > 0)) return { valid: false, present: true };
    return {
      valid: true,
      present: true,
      width: Math.min(width, MAX_OUTLINE_WIDTH_PX),
      offset,
      color,
      style: style || 'solid',
    };
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return { valid: false, present: false };
  }
}

// Internal pack-time resolver for createInstanceFields: decide whether this
// spec paints an outline band and with which width/offset/color. `pick`
// is createInstanceFields' outer-then-fields reader. A `role: 'outline'`
// plan item is a pure band instance (its color is the outline color);
// any other spec paints only when it declares an `outline` object/string/
// tuple or flat outlineWidths. Never throws.
function writeOutlineResult(out, valid, present, width, offset, color, style) {
  out.valid = valid;
  out.present = present;
  out.width = width;
  out.offset = offset;
  out.color = color;
  out.style = style;
  return out;
}

function normalizeOutlinePackSpec(spec, inner, out) {
  const result = out || { valid: false, present: false, width: 0, offset: 0, color: undefined, style: undefined };
  try {
    let roleRaw;
    try { roleRaw = pickOwn(spec, inner, 'role'); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; roleRaw = undefined; }
    const isOutlineRole = roleRaw === 'outline';
    // M51: a non-outline-role spec with no outline declaration/alias carrier
    // cannot paint an outline; skip the field reads below.
    if (!isOutlineRole) {
      let hasOutlineCarrier = true;
      try { hasOutlineCarrier = hasAnyCarrierKey(spec, inner, OUTLINE_KEYS); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; hasOutlineCarrier = true; }
      if (!hasOutlineCarrier) return writeOutlineResult(result, false, false);
    }
    let outlineBox = null;
    let declared = false;
    try {
      const outer = hasOwn(spec, 'outline') && spec.outline !== undefined ? spec.outline : undefined;
      const nested = inner && typeof inner === 'object' && hasOwn(inner, 'outline') ? inner.outline : undefined;
      outlineBox = outer !== undefined ? outer : nested;
      declared = outlineBox !== undefined && outlineBox !== null;
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* fall through to flat aliases */ }
    let flatWidth;
    let flatColor;
    let flatOffset;
    let flatStyle;
    try {
      flatWidth = pickOwn(spec, inner, 'outlineWidth');
      flatColor = pickOwn(spec, inner, 'outlineColor');
      flatOffset = pickOwn(spec, inner, 'outlineOffset');
      flatStyle = pickOwn(spec, inner, 'outlineStyle');
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile pick degrades below */ }
    const hasFlat = flatWidth !== undefined || flatColor !== undefined
      || flatOffset !== undefined || flatStyle !== undefined;
    if (!declared && !hasFlat && !isOutlineRole) return writeOutlineResult(result, false, false);
    // Precedence: an explicit outline box wins as a whole; flat aliases
    // fill only the fields the box leaves undefined (width precedence
    // still requires a finite positive flat value, via normalizeOutlineSpec).
    let merged = null;
    if (declared && outlineBox && typeof outlineBox === 'object'
      && !Array.isArray(outlineBox) && !ArrayBuffer.isView(outlineBox)) {
      merged = { ...outlineBox };
      if (merged.width === undefined && merged.outlineWidth === undefined && flatWidth !== undefined) merged.width = flatWidth;
      if (merged.color === undefined && merged.outlineColor === undefined && flatColor !== undefined) merged.color = flatColor;
      if (merged.offset === undefined && merged.outlineOffset === undefined && flatOffset !== undefined) merged.offset = flatOffset;
      if (merged.style === undefined && merged.outlineStyle === undefined && flatStyle !== undefined) merged.style = flatStyle;
    }
    let fallbackColor;
    try {
      const colorInner = pickOwn(spec, inner, 'aColor');
      fallbackColor = colorInner !== undefined ? colorInner : pickOwn(spec, inner, 'color');
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; fallbackColor = undefined; }
    let norm;
    if (merged) {
      norm = normalizeOutlineSpec(merged, fallbackColor);
    } else if (declared) {
      norm = normalizeOutlineSpec(outlineBox, fallbackColor);
      // A tuple/string/shorthand box may leave width implicit as 0 while a
      // finite positive flat width exists; the flat value then paints.
      if (!norm.valid && hasFlat) {
        const flatNorm = normalizeOutlineSpec({
          width: flatWidth, color: flatColor, offset: flatOffset, style: flatStyle,
        }, fallbackColor);
        if (flatNorm.valid) norm = flatNorm;
      }
    } else if (hasFlat) {
      norm = normalizeOutlineSpec({
        width: flatWidth, color: flatColor, offset: flatOffset, style: flatStyle,
      }, fallbackColor);
    } else {
      norm = writeOutlineResult(result, false, false);
    }
    if (isOutlineRole && !norm.valid) {
      // Pure outline item: width/offset fall back to the plan extra slots
      // ([widthPx, offsetPx, styleCode|styleName, ...]) and aExtra; color is
      // the item color. Slot 2 carries the M1435 OUTLINE_STYLE code (0 solid,
      // 2 dashed, 3 dotted, 4 double, ...) or a style keyword; flat
      // `outlineStyle` wins when present.
      let wRaw;
      let oRaw;
      let styleRaw;
      try {
        const extra0 = pickOwn(spec, inner, 'extra');
        const aExtra0 = pickOwn(spec, inner, 'aExtra');
        if (Array.isArray(extra0) || ArrayBuffer.isView(extra0)) {
          wRaw = Number(extra0[0]);
          oRaw = extra0.length > 1 ? Number(extra0[1]) : undefined;
          if (extra0.length > 2) styleRaw = extra0[2];
        }
        if (!(Number.isFinite(wRaw) && wRaw > 0) && (Array.isArray(aExtra0) || ArrayBuffer.isView(aExtra0))) {
          wRaw = Number(aExtra0[0]);
          oRaw = aExtra0.length > 1 ? Number(aExtra0[1]) : oRaw;
          styleRaw = aExtra0.length > 2 ? aExtra0[2] : styleRaw;
        }
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* keep undefined */ }
      let roleStyle = null;
      if (flatStyle !== undefined && flatStyle !== null) {
        roleStyle = outlineStyleKeyword(flatStyle);
      }
      if (roleStyle === null && styleRaw !== undefined && styleRaw !== null) {
        const styleText = typeof styleRaw === 'string' ? styleRaw.trim() : '';
        if (typeof styleRaw === 'number' || CONIC_STYLE_INT_RE.test(styleText)) {
          const code = Math.round(Number(styleRaw));
          roleStyle = hasOwn(OUTLINE_STYLE_BY_CODE, code) ? OUTLINE_STYLE_BY_CODE[code] : null;
        } else {
          roleStyle = outlineStyleKeyword(styleRaw);
        }
      }
      if (roleStyle === null) roleStyle = 'solid';
      const stylePaints = roleStyle === 'solid' || OUTLINE_PAINT_STYLES.indexOf(roleStyle) >= 0;
      if (Number.isFinite(wRaw) && wRaw > 0 && stylePaints) {
        const offsetN = Number.isFinite(oRaw)
          ? Math.max(-MAX_OUTLINE_OFFSET_PX, Math.min(MAX_OUTLINE_OFFSET_PX, oRaw))
          : 0;
        let col = null;
        try { col = resolveShadowLayerColor(fallbackColor); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; col = null; }
        if (col && col[3] > 0) {
          norm = writeOutlineResult(
            result, true, true,
            Math.min(wRaw, MAX_OUTLINE_WIDTH_PX), offsetN, col, roleStyle,
          );
        }
      } else if (Number.isFinite(wRaw) && wRaw > 0 && !stylePaints) {
        return writeOutlineResult(result, false, true);
      }
    }
    if (norm !== result) {
      return writeOutlineResult(result, norm.valid, norm.present, norm.width, norm.offset, norm.color, norm.style);
    }
    return norm;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return writeOutlineResult(result, false, false);
  }
}
const OUTLINE_PACK_SCRATCH = { valid: false, present: false, width: 0, offset: 0, color: undefined, style: undefined };

// M852: one BOX-family spec plus its CSS outline expands to outline copy +
// fill: the outline band paints beneath the element box (CSS paints outline
// outside the border box, before the background/borders of the element
// itself; a negative offset band overlaps the border-box edge and the fill
// still covers its inner half, matching CSS paint order). The copy keeps
// the element rect/radius/matrix/clip, packs exactly like a pure outline
// instance (BOX kind, OUTLINE flag, aExtra [width, offset, styleCode, 0], outline
// color in aColor, transparent border), and carries no shadow/gradient/
// text payload. The fill spec is returned last, byte-identical in paint
// terms except that every copy (and the fill clone kept by the combined
// expander) has the outline declaration stripped so nothing re-expands.
// Specs without a paintable outline, non-BOX-family kinds, specs already
// carrying an outline encoding (OUTLINE flag / role 'outline' pure band),
// and hostile specs pass through untouched (identity element). A spec
// already carrying a shadow encoding still expands: the shadow copies (in
// expandBoxShadowSpecs) paint beneath everything and the outline band is
// independent of the shadow slots, so neither is dropped.
export function expandOutlineSpecs(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  let inner = null;
  try {
    inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; inner = null; }
  // M51: no outline declaration/alias carrier -> identity element.
  try {
    if (!hasAnyCarrierKey(spec, inner, OUTLINE_KEYS)) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile `in` trap: full path */ }
  const pick = (key) => pickLenient(spec, inner, key);
  let kindRaw = pick('kind');
  if (kindRaw === undefined) {
    const params = pick('aParams');
    kindRaw = params ? params[0] : undefined;
  }
  const kind = kindRaw !== undefined ? Math.round(finiteOr(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
  if (kind !== RENDER_KIND.BOX && kind !== 0
    && kind !== RENDER_KIND.LINEAR_GRAD && kind !== RENDER_KIND.RADIAL_GRAD
    && kind !== CONIC_GRAD_KIND) return [spec];
  // A pure outline band instance (role 'outline' or a prepacked OUTLINE
  // bit) is itself the paint; never expand it again.
  try {
    if (pick('role') === 'outline') return [spec];
    let flagsRaw = pick('flags');
    if (flagsRaw === undefined) {
      const params = pick('aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    if (typeof flagsRaw === 'number' && Number.isFinite(flagsRaw)
      && (Math.round(flagsRaw) & INSTANCE_FLAGS.OUTLINE) !== 0) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return [spec]; }
  let norm = null;
  try {
    norm = normalizeOutlinePackSpec(spec, inner);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    norm = null;
  }
  if (!norm || !norm.valid) return [spec];
  const styleCode = outlineStyleCode(norm.style);
  let copy = null;
  try {
    copy = { ...spec };
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (copy === null || typeof copy !== 'object') return [spec];
  delete copy.outline;
  delete copy.outlines;
  delete copy.outlineWidth;
  delete copy.outlineColor;
  delete copy.outlineOffset;
  delete copy.outlineStyle;
  delete copy.boxShadow;
  delete copy.boxShadows;
  delete copy.shadow;
  delete copy.textShadow;
  delete copy.textShadows;
  delete copy.textStroke;
  delete copy.strokeWidth;
  delete copy.strokeColor;
  delete copy.sdfRadiusPx;
  delete copy.gradient;
  delete copy.stops;
  delete copy.repeating;
  if (copy.fields && typeof copy.fields === 'object') {
    let fieldsCopy = null;
    try {
      fieldsCopy = { ...copy.fields };
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      return [spec];
    }
    if (fieldsCopy === null || typeof fieldsCopy !== 'object') return [spec];
    delete fieldsCopy.outline;
    delete fieldsCopy.outlines;
    delete fieldsCopy.outlineWidth;
    delete fieldsCopy.outlineColor;
    delete fieldsCopy.outlineOffset;
    delete fieldsCopy.outlineStyle;
    delete fieldsCopy.boxShadow;
    delete fieldsCopy.boxShadows;
    delete fieldsCopy.shadow;
    delete fieldsCopy.textShadow;
    delete fieldsCopy.textShadows;
    delete fieldsCopy.textStroke;
    delete fieldsCopy.strokeWidth;
    delete fieldsCopy.strokeColor;
    delete fieldsCopy.sdfRadiusPx;
    delete fieldsCopy.gradient;
    delete fieldsCopy.stops;
    delete fieldsCopy.repeating;
    if (fieldsCopy.flags !== undefined) {
      fieldsCopy.flags = sanitizeInstanceFlags(fieldsCopy.flags) | INSTANCE_FLAGS.OUTLINE;
    }
    if (Array.isArray(fieldsCopy.aParams) || ArrayBuffer.isView(fieldsCopy.aParams)) {
      const p = Array.from(fieldsCopy.aParams);
      if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) | INSTANCE_FLAGS.OUTLINE;
      fieldsCopy.aParams = p;
    }
    if (fieldsCopy.aExtra !== undefined) fieldsCopy.aExtra = [norm.width, norm.offset, styleCode, 0];
    if (fieldsCopy.borderColor !== undefined) fieldsCopy.borderColor = [0, 0, 0, 0];
    if (fieldsCopy.aBorderColor !== undefined) fieldsCopy.aBorderColor = [0, 0, 0, 0];
    if (fieldsCopy.borderWidth !== undefined) fieldsCopy.borderWidth = 0;
    if (fieldsCopy.border !== undefined) delete fieldsCopy.border;
    if (fieldsCopy.aColor !== undefined) delete fieldsCopy.aColor;
    if (fieldsCopy.color !== undefined) delete fieldsCopy.color;
    if (fieldsCopy.role !== undefined) delete fieldsCopy.role;
    copy.fields = fieldsCopy;
  }
  if (copy.role !== undefined) delete copy.role;
  if (copy.flags !== undefined) {
    copy.flags = sanitizeInstanceFlags(copy.flags) | INSTANCE_FLAGS.OUTLINE;
  }
  if (Array.isArray(copy.aParams) || ArrayBuffer.isView(copy.aParams)) {
    const p = Array.from(copy.aParams);
    if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) | INSTANCE_FLAGS.OUTLINE;
    copy.aParams = p;
  }
  copy.kind = RENDER_KIND.BOX;
  copy.extra = [norm.width, norm.offset, styleCode, 0];
  copy.aExtra = [norm.width, norm.offset, styleCode, 0];
  copy.color = norm.color.slice();
  if (copy.aColor !== undefined) copy.aColor = copy.color;
  if (copy.borderColor !== undefined) copy.borderColor = [0, 0, 0, 0];
  if (copy.aBorderColor !== undefined) copy.aBorderColor = [0, 0, 0, 0];
  if (copy.borderWidth !== undefined) copy.borderWidth = 0;
  if (copy.border !== undefined) delete copy.border;
  // Mark the copy as a pure band so createInstanceFields / re-expansion
  // treats it as role 'outline' and never re-expands (idempotent).
  copy.role = 'outline';
  // The fill element is a clone with the outline declaration stripped:
  // packed directly, the un-stripped fill would itself encode the band
  // (createInstanceFields reads the same declaration) and paint the band
  // color over the whole box instead of the fill. Unlike the shadow
  // expanders (whose fill copies carry no paint-stealing payload), the
  // outline fill must be stripped to keep its own paint. The clone keeps
  // every other field (rect/radius/matrix/clip/color) byte-identical.
  let fill = null;
  try {
    fill = stripOutlineDeclaration(spec);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    fill = spec;
  }
  return [copy, fill];
}

// M923: one CSS length token -> finite px number, never throws. Accepts
// numbers, "12", "12px", "-4.5px", ".5px" and bare "0"; rejects NaN/Infinity,
// percent/em/rem/var()/calc() forms and hostile valueOf/Symbol inputs. CSS
// text-shadow lengths are absolute (px in computed styles), so non-px units
// degrade to "not a length" instead of silently changing magnitude.
function shadowLengthPx(raw) {
  try {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
    if (typeof raw !== 'string') return NaN;
    const t = raw.trim();
    if (!t) return NaN;
    const m = SHADOW_LENGTH_TOKEN_RE.exec(t);
    if (!m) return NaN;
    const v = Number(m[1]);
    return Number.isFinite(v) ? v : NaN;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return NaN; }
}

// M923: split one text-shadow layer string on top-level commas only (commas
// inside rgb()/hsl()/oklch() stay part of the color token). Never throws.
function splitShadowList(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// M923: tokenize one text-shadow layer string on whitespace outside parens
// so functional colors ("rgba(255, 176, 58, .3)") stay one token. Never
// throws; unterminated parens extend the current token to end of string.
function splitShadowTokens(text) {
  const tokens = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') { depth += 1; cur += ch; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (depth === 0 && SHADOW_SPLIT_WS_RE.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

// M700 (M684 F6): normalized text-shadow layers for one GLYPH spec.
// Accepted layer shapes mirror render-plan normalizeShadowLayer:
// `{ x|offsetX, y|offsetY, blur, spread (ignored: CSS text-shadow has no
// spread), color, inset (ignored: invalid for text-shadow) }`, or a flat
// `[x, y, blur, spread, color]` tuple array. Colors go through parseColor so
// hsl/lab/oklch forms work. Layers with a non-finite offset, a negative blur
// clamp failure, or a fully transparent/unparseable color are dropped;
// hostile input degrades to "no layers". ValueCoreAdapterError (kernel
// fault or unbound adapter) propagates fail-closed.
export function normalizeTextShadowLayers(raw) {
  if (raw === null || raw === undefined) return [];
  // M923: CSS string form ("0 0 18px rgba(255, 176, 58, .3)",
  // "0 0 28px rgba(255, 207, 92, .34), 0 4px 0 rgba(0, 0, 0, .24)", "none").
  // Grammatically each layer is [offsetX offsetY [blur] [color]] with the
  // color allowed first or last; `inset` is invalid for text-shadow and any
  // extra token invalidates that layer only. Never throws. A bare color
  // word with no lengths ("red") is a color, not a layer: it yields no
  // layers here (parseTextShadowString drops sub-2-length layers), which
  // keeps the historical "strings are not layer lists" non-layer inputs
  // inert while real CSS shadow strings now parse.
  if (typeof raw === 'string') {
    return parseTextShadowString(raw);
  }
  let list = null;
  try {
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const first = raw.length > 0 ? raw[0] : undefined;
      if (first !== undefined && first !== null && typeof first === 'object'
        && !Array.isArray(first) && !ArrayBuffer.isView(first)) {
        list = raw;
      } else if (typeof first === 'number') {
        list = [raw];
      } else if (Array.isArray(first) || ArrayBuffer.isView(first)) {
        list = raw;
      } else {
        return [];
      }
    } else if (typeof raw === 'object') {
      list = [raw];
    } else {
      return [];
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [];
  }
  const out = [];
  try {
    for (const layer of list) {
      try {
        if (typeof layer === 'string') {
          out.push(...parseTextShadowString(layer));
          continue;
        }
        if (!layer || typeof layer !== 'object') continue;
        let x;
        let y;
        let blur;
        let colorRaw;
        if (Array.isArray(layer) || ArrayBuffer.isView(layer)) {
          // M923: string lengths in tuple/object forms ("12px") parse as px
          // instead of degrading the whole layer to a drop.
          x = shadowLengthPx(layer[0]);
          y = shadowLengthPx(layer[1]);
          blur = shadowLengthPx(layer[2]);
          if (Number.isNaN(blur)) blur = 0;
          blur = Math.max(0, blur);
          colorRaw = layer[4];
        } else {
          x = shadowLengthPx(layer.x !== undefined ? layer.x : layer.offsetX);
          y = shadowLengthPx(layer.y !== undefined ? layer.y : layer.offsetY);
          const blurRaw = layer.blur !== undefined ? layer.blur
            : (layer.blurRadius !== undefined ? layer.blurRadius : 0);
          blur = shadowLengthPx(blurRaw);
          if (Number.isNaN(blur)) blur = 0;
          blur = Math.max(0, blur);
          colorRaw = layer.color;
        }
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur)) continue;
        blur = Math.min(blur, MAX_TEXT_SHADOW_BLUR_PX);
        const color = resolveShadowLayerColor(colorRaw);
        if (!(color[3] > 0)) continue;
        out.push({ x, y, blur, color });
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        continue;
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return out;
  }
  return out;
}

// M923: parse a CSS `text-shadow` string into normalized layers. "none"
// (and empty/whitespace) yields no layers. A layer needs at least two
// length tokens (offsetX offsetY), an optional third (blur, clamped >= 0
// and to MAX_TEXT_SHADOW_BLUR_PX), and at most one color token (first or
// last). Malformed layers (too few/many tokens, non-finite lengths, a
// second color, `inset`, negative blur) are dropped without affecting
// sibling layers. Missing color defaults to opaque black, matching the
// object-form normalizer's resolveShadowLayerColor fallback. Hostile strings
// do not throw; ValueCoreAdapterError (kernel fault or unbound adapter)
// always propagates.
export function parseTextShadowString(raw) {
  const out = [];
  try {
    if (typeof raw !== 'string') return out;
    const text = raw.trim();
    if (!text || text.toLowerCase() === 'none') return out;
    for (const part of splitShadowList(text)) {
      try {
        const trimmed = part.trim();
        if (!trimmed || trimmed.toLowerCase() === 'none') continue;
        const tokens = splitShadowTokens(trimmed);
        if (tokens.length < 2 || tokens.length > 4) continue;
        const lengths = [];
        let colorRaw;
        let ok = true;
        for (const tok of tokens) {
          if (tok.toLowerCase() === 'inset') { ok = false; break; }
          const len = shadowLengthPx(tok);
          if (!Number.isNaN(len)) { lengths.push(len); continue; }
          if (colorRaw !== undefined) { ok = false; break; }
          colorRaw = tok;
        }
        if (!ok || lengths.length < 2 || lengths.length > 3) continue;
        const x = lengths[0];
        const y = lengths[1];
        let blur = lengths.length > 2 ? lengths[2] : 0;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur)) continue;
        if (blur < 0) continue;
        blur = Math.min(blur, MAX_TEXT_SHADOW_BLUR_PX);
        const color = resolveShadowLayerColor(colorRaw);
        if (!(color[3] > 0)) continue;
        out.push({ x, y, blur, color });
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        continue;
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return out;
  }
  return out;
}

// M923 legacy halo profile exported for compatibility: `steps` rings from
// the sharp core (grow 0) out to grow = blur, outermost first. M1397
// expansion no longer uses this helper for quad geometry (growing rect with
// fixed UV magnified glyphs); it emits natural-size Gaussian splat taps via
// textShadowGaussianTaps instead. Kept unchanged for direct helper callers.
// Blur 0 (and any blur <= 4px) yields the single sharp entry; blur > 4
// yields at most MAX_TEXT_SHADOW_HALO_STEPS rings plus the core. Deterministic
// and bounded; `alphaFactor` is the already-multiplied layer alpha.
export function textShadowBlurSteps(blur, layerAlpha) {
  const b = Number.isFinite(blur) && blur > 0 ? Math.min(blur, MAX_TEXT_SHADOW_BLUR_PX) : 0;
  const a = Number.isFinite(layerAlpha) ? clamp01(layerAlpha) : 1;
  if (!(b > 4) || !(a > 0)) return [{ grow: b, alphaFactor: a }];
  const steps = Math.min(MAX_TEXT_SHADOW_HALO_STEPS,
    Math.max(1, Math.ceil(b / 4)));
  const sigma = b * 0.5;
  const rings = [];
  for (let i = steps; i >= 1; i -= 1) {
    const grow = (b * i) / steps;
    const gauss = Math.exp(-(grow * grow) / (2 * sigma * sigma));
    const shaped = Math.max(gauss, MIN_TEXT_SHADOW_HALO_ALPHA);
    rings.push({ grow, alphaFactor: clamp01(a * shaped) });
  }
  rings.push({ grow: 0, alphaFactor: a });
  return rings;
}

// M1397: true Gaussian splat taps for one text-shadow layer. Every tap is a
// natural-size (1:1, same UV rect) glyph copy shifted by (dx, dy) in CSS px;
// per-tap alpha follows a_i = 1 - (1 - layerAlpha)^w_i with Σw_i = 1, so
// full-overlap source-over compositing (1 - Π(1 - a_i)) equals layerAlpha
// exactly. Blur <= 0 and sub-half-pixel blur collapse to one sharp copy at
// the layer offset. Deterministic, finite, never throws.
export function textShadowGaussianTaps(blur, layerAlpha) {
  const b = Number.isFinite(blur) && blur > 0 ? Math.min(blur, MAX_TEXT_SHADOW_BLUR_PX) : 0;
  const a = clamp01(Number.isFinite(layerAlpha) ? layerAlpha : 1);
  if (!(b >= TEXT_SHADOW_SPLAT_MIN_BLUR_PX) || !(a > 0)) {
    return [{ dx: 0, dy: 0, alphaFactor: a }];
  }
  const sigma = b * 0.5;
  const base = 1 - a;
  const taps = new Array(TEXT_SHADOW_SPLAT_KERNEL.length);
  for (let ti = 0; ti < TEXT_SHADOW_SPLAT_KERNEL.length; ti += 1) {
    const tap = TEXT_SHADOW_SPLAT_KERNEL[ti];
    const alphaFactor = clamp01(1 - Math.pow(base, tap.w));
    taps[ti] = { dx: tap.ux * sigma, dy: tap.uy * sigma, alphaFactor };
  }
  return taps;
}

// M741 (M730 fruit-ninja B2): normalized box-shadow layers for one BOX spec.
// Same layer shapes as normalizeTextShadowLayers plus `spread` (kept) and
// `inset` (kept, selects INSET_SHADOW). CSS box-shadow color defaults to
// transparent black when missing — but the resolver has already defaulted
// `currentColor`, so a missing/unparseable color here falls back to opaque
// black, mirroring the text-shadow normalizer. Layers with a non-finite
// offset or a fully transparent/unparseable color are dropped; hostile
// input degrades to "no layers". ValueCoreAdapterError propagates fail-closed.
export function normalizeBoxShadowLayers(raw) {
  if (raw === null || raw === undefined) return [];
  let list = null;
  try {
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      const first = raw.length > 0 ? raw[0] : undefined;
      if (first !== undefined && first !== null && typeof first === 'object'
        && !Array.isArray(first) && !ArrayBuffer.isView(first)) {
        list = raw;
      } else if (typeof first === 'number') {
        list = [raw];
      } else if (Array.isArray(first) || ArrayBuffer.isView(first)) {
        list = raw;
      } else {
        return [];
      }
    } else if (typeof raw === 'object') {
      list = [raw];
    } else {
      return [];
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [];
  }
  const out = [];
  for (const layer of list) {
    try {
      if (!layer || typeof layer !== 'object') continue;
      let x;
      let y;
      let blur;
      let spread;
      let inset = false;
      let colorRaw;
      if (Array.isArray(layer) || ArrayBuffer.isView(layer)) {
        x = Number(layer[0]);
        y = Number(layer[1]);
        blur = Math.max(0, finiteOr(Number(layer[2]), 0));
        spread = finiteOr(Number(layer[3]), 0);
        colorRaw = layer[4];
        try { inset = layer.inset === true; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; inset = false; }
      } else {
        x = Number(layer.x !== undefined ? layer.x : layer.offsetX);
        y = Number(layer.y !== undefined ? layer.y : layer.offsetY);
        const blurRaw = layer.blur !== undefined ? layer.blur
          : (layer.blurRadius !== undefined ? layer.blurRadius : 0);
        blur = Math.max(0, finiteOr(blurRaw, 0));
        spread = finiteOr(layer.spread, 0);
        inset = layer.inset === true;
        colorRaw = layer.color;
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || !Number.isFinite(spread)) continue;
      const color = resolveShadowLayerColor(colorRaw);
      if (!(color[3] > 0)) continue;
      out.push({ x, y, blur, spread, color, inset });
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      continue;
    }
  }
  return out;
}

// M741: one BOX spec plus its box-shadow layers expands to
// `1 + layers.length` specs: shadow copies first (CSS paints box-shadow
// layers in reverse list order, beneath the element box), then the fill
// spec unchanged. A shadow copy keeps the element rect/radius/matrix so
// the shader's OUTER/INSET branch applies blur/spread/offset itself; its
// color is the layer color with alpha multiplied by the element opacity
// (non-plan specs only — plan items already premultiplied opacity into
// color, mirroring createInstanceFields), and it carries no border, no
// gradient slots and no text-stroke payload. GLYPH/textured kinds, specs
// already carrying a shadow encoding (shadow object / shadow flags /
// explicit aExtra shadow slots via flags), and specs without layers pass
// through untouched (identity element). Hostile getters degrade to the
// identity/no-expansion path instead of throwing.
export function expandBoxShadowSpecs(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  let inner = null;
  try {
    inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; inner = null; }
  // M51: no boxShadow/boxShadows carrier -> identity element.
  try {
    if (!hasAnyCarrierKey(spec, inner, BOX_SHADOW_KEYS)) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile `in` trap: full path */ }
  const pickOuter = (key) => {
    try {
      if (spec != null && ownProperty.call(spec, key) && spec[key] !== undefined) return spec[key];
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* fall through to nested */ }
    return undefined;
  };
  const pick = (key) => {
    const outer = pickOuter(key);
    if (outer !== undefined) return outer;
    try {
      if (inner && ownProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* ignore */ }
    return undefined;
  };
  let kindRaw = pick('kind');
  if (kindRaw === undefined) {
    const params = pick('aParams');
    kindRaw = params ? params[0] : undefined;
  }
  const kind = kindRaw !== undefined ? Math.round(finiteOr(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
  // BOX is 1; kind 0 arrives from specs that use the legacy `kind: 0`
  // (= SOLID in hand-written fixtures, treated as BOX by
  // createInstanceFields' default) — accept both as box specs. M772:
  // gradient fills (LINEAR_GRAD / RADIAL_GRAD) are box-shaped too and the
  // shader checks the shadow flags before the kind branches, so a gradient
  // element's box-shadow must expand like a BOX element's. Textured kinds
  // (TEXTURE_QUAD / GLYPH / ART_TEXT_QUAD / SVG_QUAD / BACKDROP_BLUR /
  // LAYER_QUAD) keep passing through untouched.
  if (kind !== RENDER_KIND.BOX && kind !== 0
    && kind !== RENDER_KIND.LINEAR_GRAD && kind !== RENDER_KIND.RADIAL_GRAD
    && kind !== CONIC_GRAD_KIND) return [spec];
  let layers = [];
  try {
    let raw = pickOuter('boxShadow');
    if (raw === undefined) raw = pickOuter('boxShadows');
    if (raw === undefined && inner) {
      if (inner.boxShadow !== undefined) raw = inner.boxShadow;
      else if (inner.boxShadows !== undefined) raw = inner.boxShadows;
    }
    layers = normalizeBoxShadowLayers(raw);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    layers = [];
  }
  if (layers.length === 0) return [spec];
  let flags = 0;
  try {
    let flagsRaw = pick('flags');
    if (flagsRaw === undefined) {
      const params = pick('aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    flags = sanitizeInstanceFlags(flagsRaw);
    const shadowObj = pick('shadow');
    if (shadowObj && typeof shadowObj === 'object') return [spec];
    if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) return [spec];
    // An outer/insetShadow boolean already encodes a single shadow layer.
    if (pick('outerShadow') === true || pick('insetShadow') === true) return [spec];
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  // Element opacity premultiply mirrors createInstanceFields / the text-shadow
  // expansion: non-plan specs multiply opacity into color; plan items already
  // carry premultiplied color (+ opacity payload), so layer alpha stays as-is.
  let opacityFactor = 1;
  try {
    const opacityRaw = pick('opacity');
    const planShape = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
    if (opacityRaw !== undefined && !planShape) {
      opacityFactor = clamp01(finiteOr(opacityRaw, 1));
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    opacityFactor = 1;
  }
  // role==='shadow' items are themselves shadow instances (M520); never expand.
  try {
    if (pick('role') === 'shadow') return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* ignore */ }
  const shadowMask = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW;
  let outerBase = null;
  let fieldsBase = null;
  let outerFlagsBase = 0;
  let outerAParamsBase = null;
  let fieldsFlagsBase = 0;
  let fieldsAParamsBase = null;
  try {
    const rawOuter = { ...spec };
    outerBase = copyWithoutKeys(rawOuter, BOX_SHADOW_COPY_SKIP);
    if (outerBase.flags !== undefined) outerFlagsBase = sanitizeInstanceFlags(outerBase.flags) & ~shadowMask;
    if (Array.isArray(outerBase.aParams) || ArrayBuffer.isView(outerBase.aParams)) {
      outerAParamsBase = Array.from(outerBase.aParams);
      if (outerAParamsBase.length > 3) outerAParamsBase[3] = sanitizeInstanceFlags(outerAParamsBase[3]) & ~shadowMask;
    }
    if (rawOuter.fields && typeof rawOuter.fields === 'object') {
      const rawFields = { ...rawOuter.fields };
      fieldsBase = copyWithoutKeys(rawFields, BOX_SHADOW_COPY_SKIP_FIELDS);
      if (fieldsBase.flags !== undefined) fieldsFlagsBase = sanitizeInstanceFlags(fieldsBase.flags) & ~shadowMask;
      if (Array.isArray(fieldsBase.aParams) || ArrayBuffer.isView(fieldsBase.aParams)) {
        fieldsAParamsBase = Array.from(fieldsBase.aParams);
        if (fieldsAParamsBase.length > 3) fieldsAParamsBase[3] = sanitizeInstanceFlags(fieldsAParamsBase[3]) & ~shadowMask;
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  const copies = new Array(layers.length + 1);
  let outIdx = 0;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    const layerFlags = layer.inset ? INSTANCE_FLAGS.INSET_SHADOW : INSTANCE_FLAGS.OUTER_SHADOW;
    const copy = { ...outerBase };
    if (fieldsBase) {
      const fieldsCopy = { ...fieldsBase };
      if (fieldsBase.flags !== undefined) fieldsCopy.flags = fieldsFlagsBase | layerFlags;
      if (fieldsAParamsBase) {
        const p = Array.from(fieldsAParamsBase);
        if (p.length > 3) p[3] = fieldsAParamsBase[3] | layerFlags;
        fieldsCopy.aParams = p;
      }
      if (fieldsBase.aExtra !== undefined) fieldsCopy.aExtra = [layer.blur, layer.spread, layer.x, layer.y];
      if (fieldsBase.borderColor !== undefined) fieldsCopy.borderColor = [0, 0, 0, 0];
      if (fieldsBase.aBorderColor !== undefined) fieldsCopy.aBorderColor = [0, 0, 0, 0];
      if (fieldsBase.borderWidth !== undefined) fieldsCopy.borderWidth = 0;
      copy.fields = fieldsCopy;
    }
    if (outerBase.flags !== undefined) copy.flags = outerFlagsBase | layerFlags;
    if (outerAParamsBase) {
      const p = Array.from(outerAParamsBase);
      if (p.length > 3) p[3] = outerAParamsBase[3] | layerFlags;
      copy.aParams = p;
    }
    if (copy.borderColor !== undefined) copy.borderColor = [0, 0, 0, 0];
    if (copy.aBorderColor !== undefined) copy.aBorderColor = [0, 0, 0, 0];
    if (copy.borderWidth !== undefined) copy.borderWidth = 0;
    const slots = [layer.blur, layer.spread, layer.x, layer.y];
    copy.extra = slots.slice();
    copy.aExtra = slots;
    copy.shadow = { x: layer.x, y: layer.y, blur: layer.blur, spread: layer.spread, color: layer.color.slice(), inset: layer.inset };
    copy.opacity = 1;
    copy.color = [layer.color[0], layer.color[1], layer.color[2], clamp01(layer.color[3] * opacityFactor)];
    if (copy.aColor !== undefined) copy.aColor = copy.color;
    copies[outIdx] = copy;
    outIdx += 1;
  }
  copies[outIdx] = spec;
  return copies;
}

// M923: normalized text-stroke payload for one GLYPH spec, or null when
// the spec paints no stroke. Mirrors the createInstanceFields reading
// exactly: a flat finite-positive `strokeWidth` wins over the boxed
// `textStroke.{width|widthPx}`; zero/NaN/Infinity/negative widths mean no
// stroke; the color comes from flat `strokeColor`, then the box
// `color`/`strokeColor`, and must parse with alpha > 0. Width is returned
// in CSS px verbatim (clamped to MAX_TEXT_STROKE_WIDTH_PX, never scaled —
// the shader applies uDpr once). Non-GLYPH kinds never stroke. Hostile
// getters degrade to null; ValueCoreAdapterError propagates fail-closed.
export function normalizeTextStrokeSpec(spec) {
  try {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return null;
    const inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
    // M51: no stroke-width/color/textStroke carrier -> no paintable stroke.
    if (!hasAnyCarrierKey(spec, inner, TEXT_STROKE_KEYS)) return null;
    const pick = (key) => {
      if (spec != null && ownProperty.call(spec, key) && spec[key] !== undefined) return spec[key];
      if (inner && ownProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
      return undefined;
    };
    let kindRaw = pick('kind');
    if (kindRaw === undefined) {
      const params = pick('aParams');
      kindRaw = params ? params[0] : undefined;
    }
    const kind = kindRaw !== undefined ? Math.round(finiteOr(kindRaw, NaN)) : NaN;
    if (kind !== RENDER_KIND.GLYPH) return null;
    const tsOuter = hasOwn(spec, 'textStroke') && spec.textStroke !== undefined ? spec.textStroke : undefined;
    const tsInner = inner && typeof inner === 'object' && hasOwn(inner, 'textStroke') ? inner.textStroke : undefined;
    const tsBox = tsOuter !== undefined && tsOuter !== null && typeof tsOuter === 'object' && !Array.isArray(tsOuter)
      ? tsOuter
      : (tsInner !== undefined && tsInner !== null && typeof tsInner === 'object' && !Array.isArray(tsInner) ? tsInner : null);
    const flatW = shadowLengthPx(pick('strokeWidth'));
    let boxW = NaN;
    if (tsBox) {
      try {
        const raw = tsBox.width !== undefined ? tsBox.width : tsBox.widthPx;
        boxW = shadowLengthPx(raw);
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; boxW = NaN; }
    }
    const width = Number.isFinite(flatW) && flatW > 0 ? flatW : boxW;
    if (!Number.isFinite(width) || !(width > 0)) return null;
    let colorRaw = pick('strokeColor');
    if (colorRaw === undefined && tsBox) {
      try { colorRaw = tsBox.color; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; colorRaw = undefined; }
    }
    if (colorRaw === undefined && tsBox) {
      try { colorRaw = tsBox.strokeColor; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; colorRaw = undefined; }
    }
    if (colorRaw === undefined || colorRaw === null) return null;
    let color = null;
    try { color = parseColor(colorRaw); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; color = null; }
    if (!color || !(color[3] > 0)) return null;
    return { width: Math.min(width, MAX_TEXT_STROKE_WIDTH_PX), color: color.slice() };
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

// M741: combined expansion used by every batch/draw write path — box-shadow
// copies for BOX-family specs, text-shadow copies for GLYPH specs. M772: a
// spec carrying both layer lists expands both (box copies, then glyph
// copies, then the fill), so neither list is silently dropped. M852: an
// outline band copy (from expandOutlineSpecs) paints between the shadow
// copies and the fill; the fill element in an outlined expansion is the
// outline-stripped clone (expandOutlineSpecs element), never the raw spec.
// M873: a `formControl` declaration expands to pure control primitives
// (range track+thumb, checkbox/radio single instance) that replace the
// fill entirely: shadow copies paint first (beneath), outline band next
// (outside the control box, e.g. a focus ring), then the control
// primitives; when a spec carries both outline and formControl, the
// outline copy is expanded from the outline-stripped control fill so
// exactly one band is emitted.
export function expandShadowSpecs(spec) {
  // M51: plain BOX/GLYPH instances (no shadow/outline/stroke/form-control/
  // per-side carrier on the spec or its nested fields) expand to the
  // identity element. Probe the union once and skip the five expanders.
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  const probeInner = readNestedFields(spec);
  let hasCarrier = true;
  try { hasCarrier = hasAnyCarrierKey(spec, probeInner, SHADOW_EXPANSION_KEYS); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; hasCarrier = true; }
  if (!hasCarrier) return [spec];
  // M873: form-control composition at the head so pure primitives never
  // fall through to the box/glyph/outline paths below (they would paint
  // the declaration spec as a plain BOX fill). Hostile specs degrade to
  // the identity element inside expandFormControlSpecs.
  let fc = null;
  try { fc = expandFormControlSpecs(spec); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; fc = null; }
  const fcIsControl = fc && fc.length >= 1 && fc[0] !== spec
    && fc[0] && typeof fc[0] === 'object' && fc[0].role === 'form-control';
  if (fcIsControl) {
    const shadows = expandBoxShadowSpecs(spec);
    const strippedShadows = shadows.length > 1
      ? shadows.slice(0, -1).map((c) => stripFormControlFromCopy(stripOutlineDeclaration(c)))
      : [];
    const outlined = expandOutlineSpecs(spec);
    if (outlined.length > 1) {
      const band = outlined[0];
      const fillSpec = outlined[1];
      const fcFromFill = (() => {
        try { return expandFormControlSpecs(fillSpec); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return null; }
      })();
      const controls = fcFromFill && fcFromFill.length >= 1 && fcFromFill[0] !== fillSpec
        && fcFromFill[0] && typeof fcFromFill[0] === 'object'
        && fcFromFill[0].role === 'form-control'
        ? fcFromFill : fc;
      return [...strippedShadows, band, ...controls];
    }
    return [...strippedShadows, ...fc];
  }
  const box = expandBoxShadowSpecs(spec);
  if (box.length > 1) {
    // M772: a spec carrying both a box-shadow layer list and a text-shadow
    // layer list (grouped resolver entries do this) must expand both, in
    // paint order: box-shadow copies first (beneath the element box), then
    // text-shadow copies, then the fill. The kinds are disjoint for a
    // single spec today (BOX-family vs GLYPH), so the second call is a
    // no-op there, but the combined entry must not silently drop one list
    // when both are present.
    const glyph = expandGlyphTextShadowSpecs(spec);
    if (glyph.length > 1) {
      // M923 R2: glyph[last] is the spec itself on every glyph expansion
      // path (shadow copies / stroke pair), so splicing box copies before
      // the glyph list keeps exactly one fill at the tail.
      return [...box.slice(0, -1), ...glyph];
    }
    // M852: box-shadow copies first (beneath the element), then the
    // outline band (outside the border box), then the stripped fill. The
    // band copy is expanded from the fill spec itself: shadow copies keep
    // the `outline` declaration on their spec clone, so expanding a band
    // from a shadow copy would re-emit one band per shadow layer. Taking
    // only the band element (and the stripped fill clone) from
    // expandOutlineSpecs(spec) yields exactly one band above the shadows.
    const outlined = expandOutlineSpecs(spec);
    if (outlined.length > 1) {
      const strippedShadows = box.slice(0, -1).map((copySpec) => stripOutlineDeclaration(copySpec));
      return [...strippedShadows, outlined[0], outlined[1]];
    }
    return box;
  }
  // M852: outline-only (and glyph text-shadow) composition. No recursion:
  // the fill spec still carries its `outline` declaration, so a recursive
  // expandShadowSpecs(fill) would re-emit the band forever. Instead the
  // band and the stripped fill clone come from expandOutlineSpecs(spec)
  // (length 2), and any box/text shadow copies of the fill spec have
  // their outline declaration stripped so the combined list holds exactly
  // one band. Paint order: shadow copies, band, stripped fill.
  const outlined = expandOutlineSpecs(spec);
  if (outlined.length > 1) {
    const boxFill = expandBoxShadowSpecs(spec);
    if (boxFill.length > 1) {
      const stripped = boxFill.slice(0, -1).map((copySpec) => stripOutlineDeclaration(copySpec));
      return [...stripped, outlined[0], outlined[1]];
    }
    const glyphFill = expandGlyphTextShadowSpecs(spec);
    if (glyphFill.length > 1) {
      const stripped = glyphFill.slice(0, -1).map((copySpec) => stripOutlineDeclaration(copySpec));
      return [...stripped, outlined[0], outlined[1]];
    }
    return outlined;
  }
  // M996: per-side border decomposition in the no-shadow / no-outline path
  // yields [fill, ...edge strips] (fill painted first, strips above it).
  // Specs carrying boxShadow / outline / form-control declarations already
  // returned above or are rejected by expandPerSideBorderSpecs guardrails,
  // so they keep the uniform fast path.
  const sides = expandPerSideBorderSpecs(spec);
  if (sides.length > 1) return sides;
  return expandGlyphTextShadowSpecs(spec);
}

// M996: per-side border widths for one box-family spec, normalized to
// `[top, right, bottom, left]` CSS px (clamped >= 0), or null when the
// spec takes the uniform fast path. Sources, in precedence order:
// `borderWidths` (render-plan style 4-tuple; a bare number broadcasts),
// then the per-side longhands `borderWidthTop/Right/Bottom/Left`, then
// the scalar `borderWidth` (uniform by definition). The declared width
// also accepts the plan `extra[0]` slot and a `0.5px` string width, but
// both collapse to one scalar and read as uniform by design. A spec is
// per-side only when the four widths are not all equal; four equal
// numbers (including all zero) stay on the uniform fast path byte-for-
// byte. Any non-finite / negative component clamps to 0; hostile getters
// degrade to the fast path. Never throws.
export function normalizePerSideBorderWidths(spec, innerArg) {
  try {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return null;
    const inner = innerArg !== undefined ? innerArg : (spec.fields && typeof spec.fields === 'object' ? spec.fields : null);
    let widths = null;
    const rawWidths = pickPlain(spec, inner, 'borderWidths');
    if (Array.isArray(rawWidths) || ArrayBuffer.isView(rawWidths)) {
      widths = [
        Math.max(0, finiteOr(rawWidths[0], 0)),
        Math.max(0, finiteOr(rawWidths[1], 0)),
        Math.max(0, finiteOr(rawWidths[2], 0)),
        Math.max(0, finiteOr(rawWidths[3], 0)),
      ];
    } else if (typeof rawWidths === 'number' && Number.isFinite(rawWidths)) {
      const v = Math.max(0, finiteOr(rawWidths, 0));
      widths = [v, v, v, v];
    }
    if (widths === null) {
      const l0 = pickPlain(spec, inner, 'borderWidthTop');
      const l1 = pickPlain(spec, inner, 'borderWidthRight');
      const l2 = pickPlain(spec, inner, 'borderWidthBottom');
      const l3 = pickPlain(spec, inner, 'borderWidthLeft');
      if (l0 !== undefined || l1 !== undefined || l2 !== undefined || l3 !== undefined) {
        widths = [
          Math.max(0, finiteOr(l0, 0)),
          Math.max(0, finiteOr(l1, 0)),
          Math.max(0, finiteOr(l2, 0)),
          Math.max(0, finiteOr(l3, 0)),
        ];
      }
    }
    if (widths === null) return null;
    const t = widths[0];
    const r = widths[1];
    const b = widths[2];
    const l = widths[3];
    if (t === r && r === b && b === l) return null;
    if (!(t > 0) && !(r > 0) && !(b > 0) && !(l > 0)) return null;
    return widths;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

// M584: per-side border colors for one box-family spec, normalized to
// `[top, right, bottom, left]` RGBA (each entry parsed through the shared
// color kernel), or null when the spec stays on the single-color path.
// Source: the `borderColors` 4-tuple; a missing / unparsable side entry
// falls back to the single `aBorderColor` / `borderColor` paint, and a
// hostile or unparsable tuple degrades to null. Colors are returned as
// declared: render-plan premultiplies item opacity into every side exactly
// like the single `borderColor` this replaces, so strips that drop
// `opacity` pack the alpha the uniform ring would have painted. Four
// equivalent sides are uniform — fully transparent sides compare equal
// regardless of their rgb because that difference is invisible — so only
// a real visible difference opens the strip path. Never throws.
function normalizePerSideBorderColors(spec, innerArg) {
  try {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return null;
    const inner = innerArg !== undefined ? innerArg : (spec.fields && typeof spec.fields === 'object' ? spec.fields : null);
    const raw = pickPlain(spec, inner, 'borderColors');
    if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return null;
    if (raw.length < 4) return null;
    let fallback = null;
    try {
      const singleA = pickPlain(spec, inner, 'aBorderColor');
      const singleRaw = singleA !== undefined ? singleA : pickPlain(spec, inner, 'borderColor');
      fallback = singleRaw !== undefined ? parseColor(singleRaw) : [0, 0, 0, 0];
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      return null;
    }
    const colors = new Array(4);
    for (let i = 0; i < 4; i += 1) {
      const entry = raw[i];
      if (entry === undefined || entry === null) {
        colors[i] = fallback.slice();
        continue;
      }
      try {
        colors[i] = parseColor(entry);
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        colors[i] = fallback.slice();
      }
    }
    const c0 = colors[0];
    const first0 = c0[3] > 0 ? c0[0] : 0;
    const first1 = c0[3] > 0 ? c0[1] : 0;
    const first2 = c0[3] > 0 ? c0[2] : 0;
    const first3 = c0[3] > 0 ? c0[3] : 0;
    for (let i = 1; i < 4; i += 1) {
      const c = colors[i];
      const vis = c[3] > 0;
      if ((vis ? c[0] : 0) !== first0 || (vis ? c[1] : 0) !== first1
        || (vis ? c[2] : 0) !== first2 || (vis ? c[3] : 0) !== first3) return colors;
    }
    return null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

// M584: uniform scalar border width for the color-only expansion path
// (`borderWidths` absent or four equal), mirroring createInstanceFields'
// precedence: `borderWidth`, then `border` (array or scalar), then the
// packed `extra` / `aExtra` border slot of the kind. Clamped >= 0.
function uniformBorderWidth(spec, inner, borderSlot) {
  const bwRaw = pickPlain(spec, inner, 'borderWidth');
  if (bwRaw !== undefined) return Math.max(0, finiteOr(bwRaw, 0));
  const borderRaw = pickPlain(spec, inner, 'border');
  if (borderRaw !== undefined) {
    return Array.isArray(borderRaw)
      ? Math.max(0, finiteOr(borderRaw[0], 0))
      : Math.max(0, finiteOr(borderRaw, 0));
  }
  const extraOne = pickPlain(spec, inner, 'extra');
  const extraRaw = extraOne !== undefined ? extraOne : pickPlain(spec, inner, 'aExtra');
  if (borderSlot >= 0 && extraRaw && typeof extraRaw.length === 'number' && extraRaw.length > borderSlot) {
    return Math.max(0, finiteOr(extraRaw[borderSlot], 0));
  }
  return 0;
}

function perSideSpecKind(spec, inner) {
  let kindRaw = pickPlain(spec, inner, 'kind');
  if (kindRaw === undefined) {
    const params = pickPlain(spec, inner, 'aParams');
    kindRaw = params ? params[0] : undefined;
  }
  return kindRaw !== undefined ? Math.round(finiteOr(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
}

// M996: index of the border-width slot inside a kind's `extra`/`aExtra`
// quad (see the slot layout at the top of this file): BOX keeps it at 0,
// LINEAR_GRAD / CONIC_GRAD at 3. RADIAL_GRAD has no border slot at all
// (its shader branch never draws a ring), so it returns -1 and its
// geometry slots are left untouched.
function perSideBorderSlotIndex(kind) {
  if (kind === RENDER_KIND.LINEAR_GRAD || kind === CONIC_GRAD_KIND) return 3;
  if (kind === RENDER_KIND.BOX || kind === 0) return 0;
  return -1;
}

// M996: clone a spec with the per-side border declaration removed
// (outer and fields-nested) and the uniform collapse cleared, so a
// derived copy packs as a plain fill / pure strip and never re-expands.
// Only the kind's own border slot is zeroed: a LINEAR_GRAD/CONIC_GRAD
// carrier keeps its angle/stopBase/stopCount (LINEAR) or fromAngle/
// center (CONIC) slots — including explicit `aExtra` carriers, which
// createInstanceFields otherwise copies verbatim — and a RADIAL_GRAD
// carrier keeps rx/ry/center entirely (the shader guard
// `borderW > 0 && bCol.a > 0` plus the zeroed scalar keep any ring off,
// and radial has no ring branch to begin with). Identity specs
// (non-objects / arrays / typed views) pass through. Never throws.
function clearBorderSlotArray(raw, borderSlot) {
  if (borderSlot < 0 || !raw || typeof raw.length !== 'number' || raw.length < 1) return raw;
  return [
    borderSlot === 0 ? 0 : finiteOr(raw[0], 0),
    borderSlot === 1 ? 0 : finiteOr(raw[1], 0),
    borderSlot === 2 ? 0 : finiteOr(raw[2], 0),
    borderSlot === 3 ? 0 : finiteOr(raw[3], 0),
  ];
}

function stripPerSideBorders(spec, inner, borderSlot, kind) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return spec;
  try {
    let slot = borderSlot;
    if (slot === undefined) {
      try {
        slot = perSideBorderSlotIndex(kind !== undefined ? kind : perSideSpecKind(spec, inner));
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        slot = 0;
      }
    }
    const copy = { ...spec };
    delete copy.borderColors;
    delete copy.borderWidths;
    delete copy.borderWidthTop;
    delete copy.borderWidthRight;
    delete copy.borderWidthBottom;
    delete copy.borderWidthLeft;
    if (copy.fields && typeof copy.fields === 'object' && !Array.isArray(copy.fields) && !ArrayBuffer.isView(copy.fields)) {
      const fieldsCopy = { ...copy.fields };
      delete fieldsCopy.borderColors;
      delete fieldsCopy.borderWidths;
      delete fieldsCopy.borderWidthTop;
      delete fieldsCopy.borderWidthRight;
      delete fieldsCopy.borderWidthBottom;
      delete fieldsCopy.borderWidthLeft;
      if (fieldsCopy.borderWidth !== undefined) fieldsCopy.borderWidth = 0;
      if (fieldsCopy.border !== undefined) delete fieldsCopy.border;
      if (fieldsCopy.extra !== undefined) fieldsCopy.extra = clearBorderSlotArray(fieldsCopy.extra, slot);
      if (fieldsCopy.aExtra !== undefined) fieldsCopy.aExtra = clearBorderSlotArray(fieldsCopy.aExtra, slot);
      copy.fields = fieldsCopy;
    }
    if (copy.borderWidth !== undefined) copy.borderWidth = 0;
    if (copy.border !== undefined) delete copy.border;
    if (copy.extra !== undefined) copy.extra = clearBorderSlotArray(copy.extra, slot);
    if (copy.aExtra !== undefined) copy.aExtra = clearBorderSlotArray(copy.aExtra, slot);
    return copy;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return spec;
  }
}

// M996: expand one box-family spec carrying non-uniform per-side border
// widths into `[fill, ...edge strips]`. The fill is the spec with the
// border declaration stripped (uniform width 0, rect/radius/color/
// matrix/clip untouched — the shader border ring stays inoperative
// because `extra[0]` is 0). Each non-zero side then becomes a plain
// BOX fill strip: rect = that side's clamped band, `color = borderColor`
// (fill color directly, NOT `aBorderColor` ring paint), `extra[0] = 0`
// (borderWidth 0, aBorderColor transparent) and `kind = BOX`. Painting
// strips as plain fills is required: a BOX ring of width T on a strip of
// thickness T collapses `bIn` cross-axis half-extent to 0 (the inner SDF
// hole lands on the strip centerline and carves a semi-transparent
// centerline trench). Corner ownership is a non-overlapping abutment:
// the top and bottom strips span the full box width (they own the
// corners), and the left/right strips are inset between them, so no
// fragment is ever covered by two strips and alpha can never
// double-blend at a corner.
// Rounded-corner approximation: strip radii keep the outer corners'
// radius on the band's outer corners (top TL/TR, bottom BR/BL, sides
// square), which `sdRoundedBox` clamps to the band's own half-extents.
// When border widths are non-uniform AND radii are non-zero, the mitered
// CSS border contour (diagonal corner seams, radius reduced by border
// thickness) is NOT reproduced; strips approximate corners with their
// axis-aligned bands so a non-uniform rounded border may poke slightly
// outside the rounded outer contour at a corner where the adjacent side
// width is smaller. Neither evidenced shape (`.start-foot` 1px top,
// `.brand-title` 3px left) has non-zero radius; non-uniform rounded
// corners intentionally take this documented approximation.
// Transforms: strip and fill share the box's `aMatLoc1` and baked box
// `aMatLoc2` (with token `origin`/`originX` carriers removed so
// `createInstanceFields` copies `aMatLoc2` verbatim); each strip's
// `aPosSize.xy` is expressed as the box origin plus its band offset so
// the vertex formula `pos.xy + origin + M*(local - origin) + t` maps
// box-local strip points to the exact same screen positions as on the
// untransformed-offset fill box. `aMatLoc2` is resolved from `posSize`
// via `createInstanceFields` on the fill clone (which only transforms
// `origin` tokens and reads `originX`/`originY` off `posSize`).
// Uniform widths, non-box kinds, already-encoded shadow / outline /
// form-control instances, prepacked arrays, and specs without a
// resolvable rect pass through untouched (identity element).
// M584: per-side colors (`borderColors`, `[top, right, bottom, left]`)
// ride the same strips. A non-uniform tuple (at least one side visibly
// different from another; fully transparent sides compare equal) paints
// each strip with that side's color and drops strips whose side color is
// fully transparent, while uniform / all-transparent tuples keep the
// single-instance path byte-identically. A color-only spec (uniform
// widths or scalar `borderWidth`) broadcasts the scalar width so every
// visible side still gets its own strip. Never throws.
export function expandPerSideBorderSpecs(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  const inner = readNestedFields(spec);
  // M51: no per-side border width carrier -> identity element.
  try {
    if (!hasAnyCarrierKey(spec, inner, PER_SIDE_BORDER_KEYS)) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile `in` trap: full path */ }
  let widths = null;
  let colors = null;
  let kind = RENDER_KIND.BOX;
  try {
    widths = normalizePerSideBorderWidths(spec, inner);
    colors = normalizePerSideBorderColors(spec, inner);
    if (!widths && !colors) return [spec];
    kind = perSideSpecKind(spec, inner);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (kind !== RENDER_KIND.BOX && kind !== 0
    && kind !== RENDER_KIND.LINEAR_GRAD && kind !== RENDER_KIND.RADIAL_GRAD
    && kind !== CONIC_GRAD_KIND) return [spec];
  const borderSlot = perSideBorderSlotIndex(kind);
  try {
    const role = pickPlain(spec, inner, 'role');
    if (role === 'form-control' || role === 'outline' || role === 'per-side-border') return [spec];
    let flagsRaw = pickPlain(spec, inner, 'flags');
    if (flagsRaw === undefined) {
      const params = pickPlain(spec, inner, 'aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    const flags = sanitizeInstanceFlags(flagsRaw);
    const guardMask = INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW
      | INSTANCE_FLAGS.OUTLINE | INSTANCE_FLAGS.FORM_CONTROL;
    if ((flags & guardMask) !== 0) return [spec];
    if (pickPlain(spec, inner, 'outerShadow') === true || pickPlain(spec, inner, 'insetShadow') === true) return [spec];
    const shadowObj = pickPlain(spec, inner, 'shadow');
    if (shadowObj && typeof shadowObj === 'object') return [spec];
    if (pickPlain(spec, inner, 'boxShadow') !== undefined || pickPlain(spec, inner, 'boxShadows') !== undefined) return [spec];
    if (pickPlain(spec, inner, 'outline') !== undefined || pickPlain(spec, inner, 'outlines') !== undefined) return [spec];
    if (pickPlain(spec, inner, 'formControl') !== undefined) return [spec];
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (!widths) {
    let scalar = 0;
    try {
      scalar = uniformBorderWidth(spec, inner, borderSlot);
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      scalar = 0;
    }
    if (!(scalar > 0)) return [spec];
    widths = [scalar, scalar, scalar, scalar];
  }
  let rectX = 0;
  let rectY = 0;
  let rectW = 0;
  let rectH = 0;
  let radii0 = 0; let radii1 = 0; let radii2 = 0; let radii3 = 0;
  let radiiY0 = 0; let radiiY1 = 0; let radiiY2 = 0; let radiiY3 = 0;
  try {
    const posSizeRaw = pickPlain(spec, inner, 'aPosSize');
    const rectRaw = pickPlain(spec, inner, 'rect');
    if (posSizeRaw) {
      if (typeof posSizeRaw.length === 'number' && posSizeRaw.length >= 4) {
        rectX = finiteOr(posSizeRaw[0], 0);
        rectY = finiteOr(posSizeRaw[1], 0);
        rectW = finiteOr(posSizeRaw[2], 0);
        rectH = finiteOr(posSizeRaw[3], 0);
      }
    } else if (rectRaw && typeof rectRaw.length === 'number') {
      if (rectRaw.length >= 4) {
        rectX = finiteOr(rectRaw[0], 0);
        rectY = finiteOr(rectRaw[1], 0);
        rectW = finiteOr(rectRaw[2], 0);
        rectH = finiteOr(rectRaw[3], 0);
      }
    } else if (rectRaw && typeof rectRaw === 'object') {
      rectX = finiteOr(rectRaw.x, 0);
      rectY = finiteOr(rectRaw.y, 0);
      rectW = finiteOr(rectRaw.w !== undefined ? rectRaw.w : rectRaw.width, 0);
      rectH = finiteOr(rectRaw.h !== undefined ? rectRaw.h : rectRaw.height, 0);
    } else {
      const wRaw = pickPlain(spec, inner, 'w');
      const hRaw = pickPlain(spec, inner, 'h');
      rectX = finiteOr(pickPlain(spec, inner, 'x'), 0);
      rectY = finiteOr(pickPlain(spec, inner, 'y'), 0);
      rectW = finiteOr(wRaw !== undefined ? wRaw : pickPlain(spec, inner, 'width'), 0);
      rectH = finiteOr(hRaw !== undefined ? hRaw : pickPlain(spec, inner, 'height'), 0);
    }
    let radiiRaw = pickPlain(spec, inner, 'aRadius');
    if (radiiRaw === undefined) radiiRaw = pickPlain(spec, inner, 'radius');
    if (radiiRaw === undefined) radiiRaw = pickPlain(spec, inner, 'radii');
    let radiiYRaw = pickPlain(spec, inner, 'aRadiusY');
    if (radiiYRaw === undefined) radiiYRaw = pickPlain(spec, inner, 'radiusY');
    if (radiiYRaw === undefined) radiiYRaw = pickPlain(spec, inner, 'radiiY');
    const rxArr = [0, 0, 0, 0];
    const ryArr = [0, 0, 0, 0];
    normalizeRadiiPairInto(radiiRaw, radiiYRaw, rxArr, ryArr);
    radii0 = rxArr[0]; radii1 = rxArr[1]; radii2 = rxArr[2]; radii3 = rxArr[3];
    radiiY0 = ryArr[0]; radiiY1 = ryArr[1]; radiiY2 = ryArr[2]; radiiY3 = ryArr[3];
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (!(rectW > 0) || !(rectH > 0)) return [spec];
  const topW = widths[0];
  const rightW = widths[1];
  const bottomW = widths[2];
  const leftW = widths[3];
  const topBand = Math.min(topW, rectH);
  const bottomBand = Math.max(0, Math.min(bottomW, rectH - topBand));
  const sideH = Math.max(0, rectH - topBand - bottomBand);
  const leftBand = Math.min(leftW, rectW);
  const rightBand = Math.min(rightW, Math.max(0, rectW - leftBand));
  let fill = null;
  try {
    fill = stripPerSideBorders(spec, inner, borderSlot, kind);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (!fill || typeof fill !== 'object') return [spec];

  const hasTop = topW > 0 && topBand > 0 && (!colors || colors[0][3] > 0);
  const hasBottom = bottomW > 0 && bottomBand > 0 && (!colors || colors[2][3] > 0);
  const hasLeft = leftW > 0 && leftBand > 0 && sideH > 0 && (!colors || colors[3][3] > 0);
  const hasRight = rightW > 0 && rightBand > 0 && sideH > 0 && (!colors || colors[1][3] > 0);
  const stripTotal = (hasTop ? 1 : 0) + (hasBottom ? 1 : 0) + (hasLeft ? 1 : 0) + (hasRight ? 1 : 0);
  if (stripTotal === 0) return [spec];
  let borderColor = null;
  try {
    const bcA = pickPlain(spec, inner, 'aBorderColor');
    const borderColorRaw = bcA !== undefined ? bcA : pickPlain(spec, inner, 'borderColor');
    borderColor = borderColorRaw !== undefined ? parseColor(borderColorRaw) : null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    borderColor = null;
  }

  let boxFields = null;
  try {
    boxFields = createInstanceFields(fill, null);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    boxFields = null;
  }
  if (!boxFields) return [spec];
  const boxPos = boxFields.aPosSize;
  const boxMat1 = boxFields.aMatLoc1;
  const boxMat2 = boxFields.aMatLoc2;
  const boxPosX = boxPos[0];
  const boxPosY = boxPos[1];
  const boxMatM10 = boxMat1[0];
  const boxMatM11 = boxMat1[1];
  const boxMatM12 = boxMat1[2];
  const boxMatM13 = boxMat1[3];
  const paintColor = borderColor ? borderColor.slice() : [0, 0, 0, 0];
  const hasOuterFields = Boolean(fill.fields && typeof fill.fields === 'object'
    && !Array.isArray(fill.fields) && !ArrayBuffer.isView(fill.fields));
  let stripOuterBase = null;
  let stripFieldsBase = null;
  try {
    const fRaw = { ...fill };
    fRaw.kind = RENDER_KIND.BOX;
    fRaw.role = 'per-side-border';
    fRaw.rect = [rectX, rectY, rectW, rectH];
    fRaw.aPosSize = [boxPosX, boxPosY, rectW, rectH];
    fRaw.radius = [0, 0, 0, 0];
    fRaw.aRadius = [0, 0, 0, 0];
    fRaw.radiusY = [0, 0, 0, 0];
    fRaw.aRadiusY = [0, 0, 0, 0];
    fRaw.color = paintColor.slice();
    fRaw.aColor = paintColor.slice();
    fRaw.extra = [0, 0, 0, 0];
    fRaw.aExtra = [0, 0, 0, 0];
    fRaw.borderWidth = 0;
    fRaw.borderColor = [0, 0, 0, 0];
    fRaw.aBorderColor = [0, 0, 0, 0];
    fRaw.matrix = boxMat1.slice();
    fRaw.aMatLoc1 = boxMat1.slice();
    fRaw.aMatLoc2 = boxMat2.slice();
    stripOuterBase = copyWithoutKeys(fRaw, PER_SIDE_STRIP_DROP_KEYS);
    if (hasOuterFields) {
      const fdRaw = { ...fRaw.fields };
      fdRaw.kind = RENDER_KIND.BOX;
      fdRaw.rect = [rectX, rectY, rectW, rectH];
      fdRaw.aPosSize = [boxPosX, boxPosY, rectW, rectH];
      fdRaw.radius = [0, 0, 0, 0];
      fdRaw.aRadius = [0, 0, 0, 0];
      fdRaw.radiusY = [0, 0, 0, 0];
      fdRaw.aRadiusY = [0, 0, 0, 0];
      fdRaw.color = paintColor.slice();
      fdRaw.aColor = paintColor.slice();
      fdRaw.extra = [0, 0, 0, 0];
      fdRaw.aExtra = [0, 0, 0, 0];
      fdRaw.borderWidth = 0;
      fdRaw.borderColor = [0, 0, 0, 0];
      fdRaw.aBorderColor = [0, 0, 0, 0];
      fdRaw.matrix = boxMat1.slice();
      fdRaw.aMatLoc1 = boxMat1.slice();
      fdRaw.aMatLoc2 = boxMat2.slice();
      stripFieldsBase = copyWithoutKeys(fdRaw, PER_SIDE_STRIP_DROP_KEYS);
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }

  const out = new Array(stripTotal + 1);
  out[0] = fill;
  let s = 0;
  for (let c = 0; c < 4; c += 1) {
    let present = false;
    let sx = 0; let sy = 0; let sw = 0; let sh = 0;
    let r0 = 0; let r1 = 0; let r2 = 0; let r3 = 0;
    let ry0 = 0; let ry1 = 0; let ry2 = 0; let ry3 = 0;
    if (c === 0 && hasTop) {
      present = true; sx = rectX; sy = rectY; sw = rectW; sh = topBand;
      r0 = radii0; r1 = radii1; r2 = 0; r3 = 0;
      ry0 = radiiY0; ry1 = radiiY1; ry2 = 0; ry3 = 0;
    } else if (c === 1 && hasBottom) {
      present = true; sx = rectX; sy = rectY + rectH - bottomBand; sw = rectW; sh = bottomBand;
      r0 = 0; r1 = 0; r2 = radii2; r3 = radii3;
      ry0 = 0; ry1 = 0; ry2 = radiiY2; ry3 = radiiY3;
    } else if (c === 2 && hasLeft) {
      present = true; sx = rectX; sy = rectY + topBand; sw = leftBand; sh = sideH;
    } else if (c === 3 && hasRight) {
      present = true; sx = rectX + rectW - rightBand; sy = rectY + topBand; sw = rightBand; sh = sideH;
    }
    if (!present) continue;
    const sideIndex = c === 0 ? 0 : (c === 1 ? 2 : (c === 2 ? 3 : 1));
    const sideColor = colors ? colors[sideIndex] : paintColor;
    const stripDx = sx - rectX;
    const stripDy = sy - rectY;
    const stripPos = [
      boxPosX + boxMatM10 * stripDx + boxMatM12 * stripDy,
      boxPosY + boxMatM11 * stripDx + boxMatM13 * stripDy,
      sw,
      sh,
    ];
    const stripMat2 = boxMat2.slice();
    const rOut = [r0, r1, r2, r3];
    const ryOut = [ry0, ry1, ry2, ry3];
    const rectOut = [sx, sy, sw, sh];
    let copy;
    try {
      copy = { ...stripOuterBase };
      if (hasOuterFields) {
        const fieldsCopy = { ...stripFieldsBase };
        fieldsCopy.rect = rectOut.slice();
        fieldsCopy.aPosSize = stripPos.slice();
        fieldsCopy.radius = rOut.slice();
        fieldsCopy.aRadius = rOut.slice();
        fieldsCopy.radiusY = ryOut.slice();
        fieldsCopy.aRadiusY = ryOut.slice();
        fieldsCopy.color = sideColor.slice();
        fieldsCopy.aColor = sideColor.slice();
        fieldsCopy.extra = [0, 0, 0, 0];
        fieldsCopy.aExtra = [0, 0, 0, 0];
        fieldsCopy.borderColor = [0, 0, 0, 0];
        fieldsCopy.aBorderColor = [0, 0, 0, 0];
        fieldsCopy.matrix = boxMat1.slice();
        fieldsCopy.aMatLoc1 = boxMat1.slice();
        fieldsCopy.aMatLoc2 = stripMat2.slice();
        copy.fields = fieldsCopy;
      }
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      return [spec];
    }
    copy.rect = rectOut;
    copy.aPosSize = stripPos;
    copy.radius = rOut.slice();
    copy.aRadius = rOut.slice();
    copy.radiusY = ryOut.slice();
    copy.aRadiusY = ryOut.slice();
    copy.color = sideColor.slice();
    copy.aColor = sideColor.slice();
    copy.extra = [0, 0, 0, 0];
    copy.aExtra = [0, 0, 0, 0];
    copy.borderColor = [0, 0, 0, 0];
    copy.aBorderColor = [0, 0, 0, 0];
    copy.matrix = boxMat1.slice();
    copy.aMatLoc1 = boxMat1.slice();
    copy.aMatLoc2 = stripMat2;
    out[s + 1] = copy;
    s += 1;
  }
  return out;
}

// M996: write one spec plus its per-side border edge strips (see
// expandPerSideBorderSpecs) starting at instanceIndex; returns the next
// free instance index. Routes through the combined expansion, so specs
// carrying boxShadow / textShadow / outline layers compose with the
// strips exactly like the other expansion writers. Uniform specs write
// exactly one instance, byte-identical to writeRenderInstance.
export function writeInstanceWithPerSideBorders(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  return writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder);
}

// M852 helper: clone a spec with every outline declaration removed (outer
// and fields-nested), so a shadow/text copy derived from an outline-
// carrying fill never re-expands its own band. Identity specs (non-objects
// / arrays / typed views) pass through. Never throws.
function stripOutlineDeclaration(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return spec;
  try {
    const copy = { ...spec };
    delete copy.outline;
    delete copy.outlines;
    delete copy.outlineWidth;
    delete copy.outlineColor;
    delete copy.outlineOffset;
    delete copy.outlineStyle;
    if (copy.fields && typeof copy.fields === 'object' && !Array.isArray(copy.fields) && !ArrayBuffer.isView(copy.fields)) {
      const fieldsCopy = { ...copy.fields };
      delete fieldsCopy.outline;
      delete fieldsCopy.outlines;
      delete fieldsCopy.outlineWidth;
      delete fieldsCopy.outlineColor;
      delete fieldsCopy.outlineOffset;
      delete fieldsCopy.outlineStyle;
      copy.fields = fieldsCopy;
    }
    return copy;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return spec;
  }
}

// M700/M1397: one GLYPH spec plus its text-shadow layers expands to shadow
// taps first (CSS paints text-shadow layers in reverse list order, beneath
// the glyph fill), then the fill spec unchanged (fill identity last). Every
// shadow tap is the fill spec shifted by (layer.x + dx, layer.y + dy) and
// NEVER enlarged or UV-stretched: rect [bx+dx, by+dy, bw, bh] and the exact
// same UV rect keep glyph coverage 1:1 (pageW unchanged). M1397 blur >= 0.5
// layers expand to the 24-tap normalized Gaussian kernel (sigma = blur/2),
// with per-tap alphas a_i = 1 - (1 - layerAlpha)^w_i so full-overlap
// compositing is exactly layerAlpha; blur <= 0 (and sub-0.5px blur) emits a
// single sharp copy at (layer.x, layer.y). Shadow taps carry color
// [r, g, b, a_i] (layer rgb, alpha multiplied by the M700/M923 halo factor)
// on the flags=0 coverage path with no stroke (the stroke branch would
// overwrite the tint). Stroked specs keep exactly ONE GLYPH_STROKE pass on
// the fill: the shader's combined stroke+fill branch draws the contour band
// strictly beneath the fill, and with a transparent hollow fill it paints
// the band alone (no duplicate hollow stroke copy -> no alpha 0.74 -> 0.9324
// double composite). Non-GLYPH specs, specs already carrying a box-shadow
// encoding (shadow object / shadow flags), and specs without paintable
// layers pass through untouched (identity element).
// M700 R2 (rev2 P2-1): copies strip *every* stroke form createInstanceFields
// can re-derive — the `textStroke` box (outer and `fields`-nested), the flat
// `strokeWidth`/`strokeColor`/`sdfRadiusPx` aliases (outer and nested), the
// raw GLYPH_STROKE bit in flags/aParams (outer and nested), the gradient
// payload/flag bits and the prepacked aExtra/aBorderColor/aRadius slots
// (zeroed). Rect/fill-alpha resolution mirrors createInstanceFields' pick
// order (outer spec, then `fields`), including string colors parsed via
// parseColor and the non-plan opacity premultiply, so nested/string fills
// premultiply copies correctly.
const GLYPH_TAP_SKIP_OUTER = new Set([
  'textShadow', 'textShadows', 'textStroke', 'strokeWidth', 'strokeColor',
  'sdfRadiusPx', 'textGradient', 'textGradientFrame', 'glyphGradientStopBase',
  'glyphGradientStopCount', 'borderColor',
]);
const GLYPH_TAP_SKIP_FIELDS = new Set([
  'textStroke', 'textShadow', 'textShadows', 'strokeWidth', 'strokeColor',
  'sdfRadiusPx', 'textGradient', 'textGradientFrame', 'glyphGradientStopBase',
  'glyphGradientStopCount', 'borderColor', 'aColor',
]);

function copyWithoutKeys(raw, skip) {
  const keys = Object.keys(raw);
  const out = {};
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (skip.has(k)) continue;
    const v = raw[k];
    if (k === '__proto__') Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    else out[k] = v;
  }
  return out;
}

function copyGlyphShadowTemplate(raw, isOuter) {
  return copyWithoutKeys(raw, isOuter ? GLYPH_TAP_SKIP_OUTER : GLYPH_TAP_SKIP_FIELDS);
}

const BOX_SHADOW_COPY_SKIP = new Set([
  'boxShadow', 'boxShadows', 'shadow', 'textShadow', 'textShadows', 'textStroke',
  'strokeWidth', 'strokeColor', 'sdfRadiusPx', 'gradient', 'stops', 'repeating', 'border',
]);
const BOX_SHADOW_COPY_SKIP_FIELDS = new Set([
  'boxShadow', 'boxShadows', 'shadow', 'textShadow', 'textShadows', 'textStroke',
  'strokeWidth', 'strokeColor', 'sdfRadiusPx', 'gradient', 'stops', 'repeating',
  'border', 'aColor', 'color',
]);
const HOLLOW_STROKE_SKIP_OUTER = new Set([
  'textShadow', 'textShadows', 'textGradient', 'textGradientFrame',
  'glyphGradientStopBase', 'glyphGradientStopCount', 'radiusY',
]);
const HOLLOW_STROKE_SKIP_FIELDS = new Set([
  'textShadow', 'textShadows', 'textGradient', 'textGradientFrame',
  'glyphGradientStopBase', 'glyphGradientStopCount', 'radiusY', 'aColor',
]);
const PER_SIDE_STRIP_DROP_KEYS = new Set([
  'borderColors', 'opacity', 'origin', 'transformOrigin', 'originX', 'originY', 'tx', 'ty',
]);

export function expandGlyphTextShadowSpecs(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  const inner = readNestedFields(spec);
  // M51: neither text-shadow layers nor a stroke payload -> identity element.
  try {
    if (!hasAnyCarrierKey(spec, inner, GLYPH_TEXT_SHADOW_KEYS)) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile `in` trap: full path */ }
  let kindRaw = pickLenient(spec, inner, 'kind');
  if (kindRaw === undefined) {
    const params = pickLenient(spec, inner, 'aParams');
    kindRaw = params ? params[0] : undefined;
  }
  const kind = kindRaw !== undefined ? Math.round(finiteOr(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
  if (kind !== RENDER_KIND.GLYPH) return [spec];
  let layers = [];
  try {
    let raw = pickOuterOnce(spec, 'textShadow');
    if (raw === undefined) raw = pickOuterOnce(spec, 'textShadows');
    if (raw === undefined && inner) {
      if (inner.textShadow !== undefined) raw = inner.textShadow;
      else if (inner.textShadows !== undefined) raw = inner.textShadows;
    }
    layers = normalizeTextShadowLayers(raw);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    layers = [];
  }
  // M923 R2 (rev-m923-rc07 P2-2): a stroke-only spec (no paintable
  // text-shadow layers) still needs explicit stroke-before-fill instance
  // order. Hand off to the shared hollow-stroke expansion below so the
  // emitted batch is [hollow stroke copy, fill] instead of one combined
  // shader instance. Unpaintable/partial fills and stroke-free specs pass
  // through byte-identically inside the helper.
  if (layers.length === 0) return expandGlyphStrokeSpecs(spec);
  let flags = 0;
  try {
    let flagsRaw = pickLenient(spec, inner, 'flags');
    if (flagsRaw === undefined) {
      const params = pickLenient(spec, inner, 'aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    flags = sanitizeInstanceFlags(flagsRaw);
    const shadowObj = pickLenient(spec, inner, 'shadow');
    if (shadowObj && typeof shadowObj === 'object') return [spec];
    if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) return [spec];
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  // Rect resolution mirrors createInstanceFields: aPosSize wins over rect,
  // rect may be array-like or {x,y,w|width,h|height}, else x/y/w/h fields.
  let rect = null;
  let hasPosSize = false;
  try {
    const posRaw = pickLenient(spec, inner, 'aPosSize');
    const rectRaw = pickLenient(spec, inner, 'rect');
    if (posRaw && typeof posRaw.length === 'number' && posRaw.length >= 4) {
      hasPosSize = true;
      rect = [finiteOr(posRaw[0], 0), finiteOr(posRaw[1], 0), finiteOr(posRaw[2], 0), finiteOr(posRaw[3], 0)];
    } else if (rectRaw && typeof rectRaw.length === 'number' && rectRaw.length >= 4) {
      rect = [finiteOr(rectRaw[0], 0), finiteOr(rectRaw[1], 0), finiteOr(rectRaw[2], 0), finiteOr(rectRaw[3], 0)];
    } else if (rectRaw && typeof rectRaw === 'object') {
      rect = [
        finiteOr(rectRaw.x, 0),
        finiteOr(rectRaw.y, 0),
        finiteOr(rectRaw.w !== undefined ? rectRaw.w : rectRaw.width, 0),
        finiteOr(rectRaw.h !== undefined ? rectRaw.h : rectRaw.height, 0),
      ];
    } else {
      let wRaw = pickLenient(spec, inner, 'w');
      if (wRaw === undefined) wRaw = pickLenient(spec, inner, 'width');
      let hRaw = pickLenient(spec, inner, 'h');
      if (hRaw === undefined) hRaw = pickLenient(spec, inner, 'height');
      const xRaw = pickLenient(spec, inner, 'x');
      const yRaw = pickLenient(spec, inner, 'y');
      if (xRaw !== undefined || yRaw !== undefined || wRaw !== undefined || hRaw !== undefined) {
        rect = [finiteOr(xRaw, 0), finiteOr(yRaw, 0), finiteOr(wRaw, 0), finiteOr(hRaw, 0)];
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  let fillAlpha = 1;
  try {
    let colorRaw = pickLenient(spec, inner, 'aColor');
    if (colorRaw === undefined) colorRaw = pickLenient(spec, inner, 'color');
    if (colorRaw !== undefined && colorRaw !== null) {
      fillAlpha = clamp01(parseColor(colorRaw)[3]);
    }
    const opacityRaw = pickLenient(spec, inner, 'opacity');
    const planShape = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
    if (opacityRaw !== undefined && !planShape) {
      fillAlpha = clamp01(fillAlpha * clamp01(finiteOr(opacityRaw, 1)));
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    fillAlpha = 1;
  }
  // M923: a transparent fill (hollow -webkit-text-stroke title text,
  // color:[r,g,b,0]) must NOT suppress its text-shadow — Chrome paints the
  // shadow of the stroked glyph shape beneath the hollow fill. The legacy
  // `!(fillAlpha > 0)` early-return deleted exactly those layers (fruit
  // .title-outline: transparent fill + 38px shadow). Halo alpha therefore
  // uses layer alpha * element opacity (the CSS-correct premultiply; the
  // fill's own alpha does not scale its shadow in Chrome), with ONE
  // compatibility carve-out pinned by the M700 suite: a spec whose fill
  // alpha is exactly 0 AND that carries no paintable stroke still passes
  // through untouched (an invisible glyph with a shadow was the historical
  // no-op, and expanding it would only burn instances). A hollow spec
  // WITH a valid stroke (flags bit or textStroke payload with alpha > 0)
  // expands with full layer alpha.
  let hasPaintableStroke = false;
  try {
    if ((flags & INSTANCE_FLAGS.GLYPH_STROKE) !== 0) hasPaintableStroke = true;
    const tsOuter = hasOwn(spec, 'textStroke') && spec.textStroke !== undefined ? spec.textStroke : undefined;
    const tsInner = inner && typeof inner === 'object' && hasOwn(inner, 'textStroke') ? inner.textStroke : undefined;
    const tsBox = tsOuter !== undefined && tsOuter !== null && typeof tsOuter === 'object' && !Array.isArray(tsOuter)
      ? tsOuter
      : (tsInner !== undefined && tsInner !== null && typeof tsInner === 'object' && !Array.isArray(tsInner) ? tsInner : null);
    if (tsBox) {
      const wRaw = tsBox.width !== undefined ? tsBox.width : tsBox.widthPx;
      const w = shadowLengthPx(wRaw);
      if (Number.isFinite(w) && w > 0) {
        let scRaw;
        try { scRaw = tsBox.color; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; scRaw = undefined; }
        if (scRaw !== undefined && scRaw !== null) {
          try { hasPaintableStroke = parseColor(scRaw)[3] > 0; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; hasPaintableStroke = false; }
        } else {
          hasPaintableStroke = true;
        }
      }
    }
    if (!hasPaintableStroke) {
      const sw = shadowLengthPx(pickLenient(spec, inner, 'strokeWidth'));
      if (Number.isFinite(sw) && sw > 0) {
        let scRaw = pickLenient(spec, inner, 'strokeColor');
        if (scRaw !== undefined && scRaw !== null) {
          try { hasPaintableStroke = parseColor(scRaw)[3] > 0; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; hasPaintableStroke = false; }
        }
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    hasPaintableStroke = false;
  }
  if (!rect) return [spec];
  if (!(fillAlpha > 0) && !hasPaintableStroke) {
    return [spec];
  }
  // Element-opacity factor for halo alpha: plan items already carry
  // premultiplied color and their fillAlpha above excludes opacity, so
  // this is 1 for plan shapes; non-plan specs fold opacity in. When the
  // fill is transparent-but-stroked, fillAlpha is 0 and cannot supply the
  // factor, so recompute it from opacity alone.
  let opacityFactor = 1;
  try {
    const opacityRaw = pickLenient(spec, inner, 'opacity');
    const planShape2 = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
    if (opacityRaw !== undefined && !planShape2) {
      opacityFactor = clamp01(finiteOr(opacityRaw, 1));
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    opacityFactor = 1;
  }
  const bx = rect[0];
  const by = rect[1];
  const bw = rect[2];
  const bh = rect[3];
  const strokeBit = INSTANCE_FLAGS.GLYPH_STROKE;
  const gradFillBit = INSTANCE_FLAGS.GLYPH_GRADIENT_FILL;
  const gradRepeatBit = INSTANCE_FLAGS.GRADIENT_REPEAT;
  // M923 halo alpha factor: legacy layer*fillAlpha for visible fills
  // (M700 contract); layer*opacityFactor for hollow stroked fills whose
  // fill alpha is 0 (Chrome does not scale the shadow by fill alpha).
  const haloFactor = fillAlpha > 0 ? fillAlpha : opacityFactor;
  // M923/M1397 single-stroke composition: a stroked glyph keeps its stroke
  // encoding on the fill spec only — exactly ONE GLYPH_STROKE instance per
  // glyph. The shader's combined stroke+fill branch already composes the
  // contour band strictly beneath the fill (fillPremul +
  // strokePremul * (1 - fillPremul.a)), and with a transparent fill it
  // paints the hollow outline band alone, so a separate hollow stroke copy
  // would double-composite the same stroke (fruit title stroke 0.74 ->
  // 0.9324). Shadow taps carry no stroke payload and paint on the flags=0
  // glyph coverage path, 1:1 natural size.
  // M837: build one clean (never-deleted, fast-mode) template per expansion
  // instead of spreading + deleting 10-15 keys on every tap (which pushed
  // every tap object into V8 dictionary mode). Per-tap copies are a fresh
  // fast-mode spread of the template with fresh rect/color/slot arrays, so
  // every returned copy stays independently mutable. Spread runs all
  // own-enumerable getters up front: a hostile enumerable getter anywhere on
  // spec or spec.fields degrades this spec to the identity path (M700 R3).
  const tapClearMask = ~(strokeBit | gradFillBit | gradRepeatBit);
  let tmpl = null;
  let hasFields = false;
  let fieldsBase = null;
  let outerAParamsTemplate = null;
  let fieldsAParamsTemplate = null;
  let outerHasFlags = false;
  try {
    const outerRaw = { ...spec };
    tmpl = copyGlyphShadowTemplate(outerRaw, true);
    outerHasFlags = outerRaw.flags !== undefined;
    if (Array.isArray(outerRaw.aParams) || ArrayBuffer.isView(outerRaw.aParams)) {
      const p = Array.from(outerRaw.aParams);
      if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) & tapClearMask;
      outerAParamsTemplate = p;
    }
    if (outerRaw.fields && typeof outerRaw.fields === 'object') {
      const fieldsRaw = { ...outerRaw.fields };
      fieldsBase = copyGlyphShadowTemplate(fieldsRaw, false);
      hasFields = true;
      if (fieldsRaw.flags !== undefined) {
        fieldsBase.flags = sanitizeInstanceFlags(fieldsRaw.flags) & tapClearMask;
      }
      if (Array.isArray(fieldsRaw.aParams) || ArrayBuffer.isView(fieldsRaw.aParams)) {
        const p = Array.from(fieldsRaw.aParams);
        if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) & tapClearMask;
        fieldsAParamsTemplate = p;
      }
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
  if (!tmpl || typeof tmpl !== 'object') return [spec];
  if (outerHasFlags) tmpl.flags = flags & tapClearMask;

  const layerCount = layers.length;
  let totalTaps = 1; // fill tail
  for (let i = 0; i < layerCount; i += 1) {
    const blur = layers[i].blur;
    const a = clamp01(layers[i].color[3] * haloFactor);
    totalTaps += (blur >= TEXT_SHADOW_SPLAT_MIN_BLUR_PX && a > 0) ? TEXT_SHADOW_SPLAT_TAPS : 1;
  }
  const copies = new Array(totalTaps);
  let outIdx = 0;
  const kernel = TEXT_SHADOW_SPLAT_KERNEL;
  const kernelLen = kernel.length;
  for (let i = layerCount - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    const layerX = bx + layer.x;
    const layerY = by + layer.y;
    const layerColor = layer.color;
    const layerColorR = layerColor[0];
    const layerColorG = layerColor[1];
    const layerColorB = layerColor[2];
    const bRaw = layer.blur;
    const b = Number.isFinite(bRaw) && bRaw > 0 ? Math.min(bRaw, MAX_TEXT_SHADOW_BLUR_PX) : 0;
    const a = clamp01(Number.isFinite(layerColor[3] * haloFactor) ? layerColor[3] * haloFactor : 1);
    const blurMode = b >= TEXT_SHADOW_SPLAT_MIN_BLUR_PX && a > 0;
    const sigma = b * 0.5;
    const basePow = 1 - a;
    const tapCount = blurMode ? kernelLen : 1;
    for (let t = 0; t < tapCount; t += 1) {
      const tapDx = blurMode ? kernel[t].ux * sigma : 0;
      const tapDy = blurMode ? kernel[t].uy * sigma : 0;
      const tapAlpha = blurMode ? clamp01(1 - Math.pow(basePow, kernel[t].w)) : a;
      const copy = { ...tmpl };
      if (hasFields) {
        const fieldsCopy = { ...fieldsBase };
        if (fieldsAParamsTemplate !== null) fieldsCopy.aParams = Array.from(fieldsAParamsTemplate);
        if (fieldsBase.aExtra !== undefined) fieldsCopy.aExtra = [0, 0, 0, 0];
        if (fieldsBase.aRadius !== undefined) fieldsCopy.aRadius = [0, 0, 0, 0];
        if (fieldsBase.aRadiusY !== undefined) fieldsCopy.aRadiusY = [0, 0, 0, 0];
        if (fieldsBase.radiusY !== undefined) fieldsCopy.radiusY = [0, 0, 0, 0];
        if (fieldsBase.aBorderColor !== undefined) fieldsCopy.aBorderColor = [0, 0, 0, 0];
        copy.fields = fieldsCopy;
      }
      if (outerAParamsTemplate !== null) copy.aParams = Array.from(outerAParamsTemplate);
      if (tmpl.aRadius !== undefined) copy.aRadius = [0, 0, 0, 0];
      if (tmpl.aRadiusY !== undefined) copy.aRadiusY = [0, 0, 0, 0];
      if (tmpl.radiusY !== undefined) copy.radiusY = [0, 0, 0, 0];
      if (tmpl.aExtra !== undefined) copy.aExtra = [0, 0, 0, 0];
      if (tmpl.aBorderColor !== undefined) copy.aBorderColor = [0, 0, 0, 0];
      const nextRect = [layerX + tapDx, layerY + tapDy, bw, bh];
      copy.rect = nextRect;
      if (hasPosSize) copy.aPosSize = nextRect;
      const nextColor = [layerColorR, layerColorG, layerColorB, tapAlpha];
      copy.color = nextColor;
      if (copy.aColor !== undefined) copy.aColor = nextColor;
      copies[outIdx] = copy;
      outIdx += 1;
    }
  }
  copies[outIdx] = spec;
  return copies;
}

// M923 R2 helper (rev-m923-rc07 P2-2): hollow stroke-copy construction for
// the stroke-only expansion below (M1397 text-shadow expansion keeps the
// single combined stroke pass on the fill and no longer emits this copy).
// A hollow copy carries the full stroke encoding with a fully transparent
// fill and no textShadow/textGradient payloads, so the shader's combined
// stroke branch paints only the contour band beneath the real fill.
// Construction failures (hostile getters, spread throws) degrade to null so
// callers keep their legacy single/copy shapes.
function buildHollowStrokeCopy(spec) {
  try {
    const strokeNorm = normalizeTextStrokeSpec(spec);
    if (!strokeNorm) return null;
    const gradMask = ~(INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GRADIENT_REPEAT);
    const rawSc = { ...spec };
    const sc = copyWithoutKeys(rawSc, HOLLOW_STROKE_SKIP_OUTER);
    if (sc.flags !== undefined) sc.flags = sanitizeInstanceFlags(sc.flags) & gradMask;
    if (Array.isArray(sc.aParams) || ArrayBuffer.isView(sc.aParams)) {
      const p = Array.from(sc.aParams);
      if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) & gradMask;
      sc.aParams = p;
    }
    if (sc.aRadius !== undefined) sc.aRadius = [0, 0, 0, 0];
    if (sc.aRadiusY !== undefined) sc.aRadiusY = [0, 0, 0, 0];
    if (sc.fields && typeof sc.fields === 'object') {
      let fieldsCopy = null;
      try {
        fieldsCopy = copyWithoutKeys({ ...sc.fields }, HOLLOW_STROKE_SKIP_FIELDS);
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; fieldsCopy = null; }
      if (fieldsCopy && typeof fieldsCopy === 'object') {
        if (fieldsCopy.flags !== undefined) fieldsCopy.flags = sanitizeInstanceFlags(fieldsCopy.flags) & gradMask;
        if (Array.isArray(fieldsCopy.aParams) || ArrayBuffer.isView(fieldsCopy.aParams)) {
          const p = Array.from(fieldsCopy.aParams);
          if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) & gradMask;
          fieldsCopy.aParams = p;
        }
        if (fieldsCopy.aRadius !== undefined) fieldsCopy.aRadius = [0, 0, 0, 0];
        if (fieldsCopy.aRadiusY !== undefined) fieldsCopy.aRadiusY = [0, 0, 0, 0];
        sc.fields = fieldsCopy;
      }
    }
    sc.color = [0, 0, 0, 0];
    if (sc.aColor !== undefined) sc.aColor = sc.color;
    // A caller-supplied raw GLYPH_STROKE bit (flags/aParams on either
    // carrier) must survive into the copy so prepacked-slot specs keep
    // packing as stroke instances; the M660 reconciliation still clears
    // bit-only packing with no payload downstream.
    sc.textStroke = { width: strokeNorm.width, color: strokeNorm.color.slice() };
    return sc;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

// M923 R2 (rev-m923-rc07 P2-2): stroke-only specs. A GLYPH spec with a
// paintable stroke and a *visible* fill expands to [hollow stroke copy,
// fill] so stroke-between-order is explicit in emitted batch order on
// every path (the shader-level fill-over-stroke composition used to be
// the only ordering guarantee for this common shape). Deterministic
// pass-throughs (single identity element, byte-identical packing):
// non-GLYPH kinds, no paintable stroke (zero/negative/non-finite/non-px
// width or alpha-0 stroke color), specs whose fill cannot be proven
// visible (fill alpha resolution mirrors expandGlyphTextShadowSpecs:
// aColor then color, times non-plan opacity; missing/invalid color reads
// as opaque so plain glyph specs still split), already-hollow fills
// (fill alpha exactly 0 paints only the band on the single instance),
// specs already encoded as shadow instances, and hostile getters.
// Partial fills (0 < fillAlpha < 1) DO split: the hollow copy paints the
// full stroke band and the translucent fill instance composites over
// it, matching the shader's own per-pixel composition order. Copy
// construction failure degrades to the legacy single instance.
export function expandGlyphStrokeSpecs(spec) {
  try {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
    const norm = normalizeTextStrokeSpec(spec);
    if (!norm) return [spec];
    const inner = readNestedFields(spec);
    let flagsRaw = pickLenient(spec, inner, 'flags');
    if (flagsRaw === undefined) {
      const params = pickLenient(spec, inner, 'aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    const flags = sanitizeInstanceFlags(flagsRaw);
    const shadowObj = pickLenient(spec, inner, 'shadow');
    if (shadowObj && typeof shadowObj === 'object') return [spec];
    if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) return [spec];
    let fillAlpha = 1;
    try {
      let colorRaw = pickLenient(spec, inner, 'aColor');
      if (colorRaw === undefined) colorRaw = pickLenient(spec, inner, 'color');
      if (colorRaw !== undefined && colorRaw !== null) {
        fillAlpha = clamp01(parseColor(colorRaw)[3]);
      }
      const opacityRaw = pickLenient(spec, inner, 'opacity');
      const planShape = hasOwn(spec, 'role') && hasOwn(spec, 'extra') && Array.isArray(spec.rect);
      if (opacityRaw !== undefined && !planShape) {
        fillAlpha = clamp01(fillAlpha * clamp01(finiteOr(opacityRaw, 1)));
      }
    } catch (_e) {
      if (_e instanceof ValueCoreAdapterError) throw _e;
      return [spec];
    }
    if (!(fillAlpha > 0)) return [spec];
    const copy = buildHollowStrokeCopy(spec);
    if (!copy) return [spec];
    return [copy, spec];
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return [spec];
  }
}

// M788 pack-time clip interning: when a spec carries a resolved
// `resolvedClipPath` shape (own shape, or inherited from an ancestor via
// `clipSlot`), intern it through `clipTableBuilder` and fix the packed
// instance in place — auxHandle := slot, CLIP_PATH flag set. A shape that
// fails normalization (unsupported / non-finite / over the polygon bound)
// clears the flag and resets auxHandle to -1, so paint falls back to the
// rectangular clip only, never to partial geometry. Prepacked instances
// (array / Float32Array specs) pass through byte-identically: their
// auxHandle/flags are the caller's responsibility (documented follow-up).
// M1420: plan-level packing (`render-plan-pack.mjs` `packRenderPlan`) now interns
// concrete shapes / tree-inherited clips at pack time and returns the
// `clipTable` descriptor, so prepacked plan buffers (including sliced /
// cumulative-segment views that skip the renderer's canonical repack) carry
// valid CLIP_PATH slots; raw array specs stay caller-owned per M788.
const OFF_AUX = attribOffset('aParams') + 2;
const OFF_FLAGS = attribOffset('aParams') + 3;

function applyClipSlotToInstance(target, instanceIndex, rawShape, preSlot, clipTableBuilder) {
  if (!clipTableBuilder) return;
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  let slot = -1;
  if (rawShape !== null && rawShape !== undefined) {
    slot = clipTableBuilder.addShape(rawShape);
    if (slot < 0) throw clipShapeInvalidError(rawShape);
  } else if (typeof preSlot === 'number' && preSlot >= 0) {
    slot = preSlot;
  }
  if (slot >= 0) {
    target[base + OFF_AUX] = slot;
    target[base + OFF_FLAGS] = Math.round(target[base + OFF_FLAGS]) | INSTANCE_FLAGS.CLIP_PATH;
  }
  // No clip input at all: leave auxHandle/flags byte-identical (gradTables
  // indexing and prepacked callers rely on auxHandle being untouched).
}

export function writeRenderInstance(target, instanceIndex, spec, gradientTableBuilder, clipTableBuilder) {
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  if (Array.isArray(spec) || ArrayBuffer.isView(spec)) {
    for (let i = 0; i < INSTANCE_STRIDE_FLOATS; i += 1) target[base + i] = Number(spec[i]) || 0;
    return target;
  }
  const fields = createInstanceFields(spec || {}, gradientTableBuilder);
  writeInstance(target, instanceIndex, fields);
  if (clipTableBuilder) {
    // M37: read the raw clip shape / prepacked slot inline (outer spec first,
    // then `fields`) instead of allocating a result object per instance.
    let shape = null;
    let slot = null;
    if (spec && typeof spec === 'object') {
      try {
        const inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
        const shapeRaw = pickOwn(spec, inner, 'resolvedClipPath');
        if (shapeRaw !== undefined && shapeRaw !== null) shape = shapeRaw;
        let slotRaw = pickOwn(spec, inner, 'clipSlot');
        if (slotRaw === undefined) slotRaw = pickOwn(spec, inner, 'clipHandle');
        slot = typeof slotRaw === 'number' && Number.isFinite(slotRaw) ? Math.round(slotRaw) : null;
      } catch (_e) {
        if (_e instanceof ValueCoreAdapterError) throw _e;
        shape = null;
        slot = null;
      }
    }
    applyClipSlotToInstance(target, instanceIndex, shape, slot, clipTableBuilder);
  }
  return target;
}

// M700: write one spec plus its text-shadow copies (see
// expandGlyphTextShadowSpecs) starting at instanceIndex; returns the next
// free instance index. Specs without text-shadow layers write exactly one
// instance, byte-identical to writeRenderInstance. The optional
// `onSpecWritten(spec, index)` callback fires per written spec so callers
// can keep per-instance meta aligned with the expanded layout.
// M741: the writer now routes through the combined box+text expansion, so
// BOX specs carrying `boxShadow` layers emit shadow copies here too.
export function writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  const expanded = expandShadowSpecs(spec);
  const hasCallback = typeof onSpecWritten === 'function';
  const expandedLength = expanded.length;
  let index = instanceIndex;
  for (let i = 0; i < expandedLength; i += 1) {
    const item = expanded[i];
    writeRenderInstance(target, index, item, gradientTableBuilder, clipTableBuilder);
    if (hasCallback) onSpecWritten(item, index);
    index += 1;
  }
  return index;
}

// M741: write one spec plus its box-shadow copies (see
// expandBoxShadowSpecs) starting at instanceIndex; returns the next free
// instance index. Specs without box-shadow layers write exactly one
// instance, byte-identical to writeRenderInstance.
export function writeInstanceWithBoxShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  return writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder);
}

// M852: write one spec plus its CSS outline band copy (see
// expandOutlineSpecs) starting at instanceIndex; returns the next free
// instance index. Routes through the combined box+text+outline expansion,
// so specs carrying boxShadow layers emit shadow copies here too. Specs
// without a paintable outline write exactly one instance, byte-identical
// to writeRenderInstance.
export function writeInstanceWithOutline(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  return writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder);
}

function lookupTable(table, key) {
  if (table == null) return undefined;
  if (typeof table === 'function') return table(key);
  if (table instanceof Map) return table.get(key);
  if (Array.isArray(table) || ArrayBuffer.isView(table)) {
    return Number.isInteger(key) && key >= 0 ? table[key] : undefined;
  }
  if (typeof table === 'object') {
    if (typeof table.get === 'function') return table.get(key);
    return hasOwn(table, key) ? table[key] : undefined;
  }
  return undefined;
}

function sameScissor(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number') return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const OFF_AUX_HANDLE = attribOffset('aParams') + 2;
const OFF_FLAGS_FIELD = attribOffset('aParams') + 3;

function resetBatchObject(target) {
  target.firstInstance = 0;
  target.instanceOffset = 0;
  target.count = 0;
  target.instanceCount = 0;
  target.byteOffset = 0;
  target.byteLength = 0;
  target.kind = -1;
  target.texturePage = 0;
  target.program = null;
  target.programKey = null;
  target.texture = null;
  target.textureKey = null;
  target.gradTable = undefined;
  target.scissor = null;
  target.hasGradient = false;
  target.hasClipPath = false;
  target._clipKey = null;
  target._mixKind = false;
  target._mixTexPage = false;
  target._texInstanceHandle = null;
  target._hasTexInstance = false;
  return target;
}

function computeBatchesInto(data, count, options, outBatches, pool) {
  outBatches.length = 0;
  if (count <= 0) return outBatches;
  const own = ownProperty;
  // M51: hoist the option lookups out of the per-instance loop.
  const optMeta = options.meta;
  const optResolveProgram = options.resolveProgram;
  const optPrograms = options.programs;
  const optProgram = options.program;
  const optTextures = options.textures;
  const optGradTableFor = options.gradTableFor;
  const optGradTables = options.gradTables;
  const optGradTable = options.gradTable;
  const optScissor = options.scissor;
  const hasMetaArray = optMeta !== null && optMeta !== undefined;
  const hasResolveProgram = typeof optResolveProgram === 'function';
  const hasPrograms = optPrograms != null;
  const hasTextures = optTextures != null;
  const hasGradTableFor = typeof optGradTableFor === 'function';
  const hasGradTables = optGradTables != null;
  const hasOptScissor = optScissor !== undefined;
  let texturesKind = -1;
  let programsKind = -1;
  let gradTablesKind = -1;

  let open = null;
  for (let i = 0; i < count; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const kind = Math.round(data[base + OFF_PARAMS]);
    const texPage = data[base + OFF_PARAMS + 1];
    const auxHandle = data[base + OFF_PARAMS + 2];
    const rawMeta = hasMetaArray ? optMeta[i] : undefined;
    const m = rawMeta && typeof rawMeta === 'object' ? rawMeta : undefined;

    let programRef;
    if (m && own.call(m, 'program')) {
      programRef = m.program;
    } else if (hasResolveProgram) {
      programRef = optResolveProgram(kind, i, data, base);
    } else if (hasPrograms) {
      if (programsKind < 0) programsKind = Array.isArray(optPrograms) || ArrayBuffer.isView(optPrograms) ? 1 : (typeof optPrograms === 'function' ? 2 : (optPrograms instanceof Map ? 3 : 4));
      let p;
      if (programsKind === 1) p = Number.isInteger(kind) && kind >= 0 ? optPrograms[kind] : undefined;
      else if (programsKind === 2) p = optPrograms(kind);
      else if (programsKind === 3) p = optPrograms.get(kind);
      else p = lookupTable(optPrograms, kind);
      programRef = p !== undefined ? p : optProgram;
    } else {
      programRef = optProgram;
    }
    if (programRef === undefined) programRef = null;
    const programKey = m && m.programKey !== undefined ? m.programKey : programRef;

    // Texture resolution priority: explicit non-null meta.texture handle > options.textures table by page.
    // Explicit `texture: null` falls through to the page table so instances from different pages never merge.
    let texHandle = null;
    let textureKey;
    let explicitKey;
    if (m && own.call(m, 'textureKey') && m.textureKey !== undefined && m.textureKey !== null) {
      explicitKey = unwrapTextureHandle(m.textureKey);
    }
    let directTexture;
    if (m && own.call(m, 'texture') && m.texture !== null && m.texture !== undefined) {
      const unwrapped = unwrapTextureHandle(m.texture);
      if (unwrapped !== null && unwrapped !== undefined) directTexture = unwrapped;
    }
    if (directTexture !== undefined) {
      texHandle = directTexture;
      textureKey = explicitKey !== undefined ? explicitKey : directTexture;
    } else if (hasTextures) {
      if (texturesKind < 0) texturesKind = Array.isArray(optTextures) || ArrayBuffer.isView(optTextures) ? 1 : (typeof optTextures === 'function' ? 2 : (optTextures instanceof Map ? 3 : 4));
      let raw;
      if (texturesKind === 1) raw = Number.isInteger(texPage) && texPage >= 0 ? optTextures[texPage] : undefined;
      else if (texturesKind === 2) raw = optTextures(texPage);
      else if (texturesKind === 3) raw = optTextures.get(texPage);
      else raw = lookupTable(optTextures, texPage);
      const unwrapped = unwrapTextureHandle(raw);
      if (unwrapped !== undefined && unwrapped !== null) {
        texHandle = unwrapped;
        textureKey = explicitKey !== undefined ? explicitKey : unwrapped;
      } else {
        texHandle = null;
        textureKey = explicitKey !== undefined ? explicitKey : texPage;
      }
    } else {
      texHandle = null;
      textureKey = explicitKey !== undefined ? explicitKey : texPage;
    }

    let gradTableRef;
    if (m && own.call(m, 'gradTable')) {
      gradTableRef = m.gradTable;
    } else if (hasGradTableFor) {
      gradTableRef = optGradTableFor({ index: i, kind, texturePage: texPage, auxHandle, base });
    } else if (hasGradTables && (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD || kind === CONIC_GRAD_KIND) && auxHandle >= 0) {
      if (gradTablesKind < 0) gradTablesKind = Array.isArray(optGradTables) || ArrayBuffer.isView(optGradTables) ? 1 : (typeof optGradTables === 'function' ? 2 : (optGradTables instanceof Map ? 3 : 4));
      let g;
      if (gradTablesKind === 1) g = Number.isInteger(auxHandle) && auxHandle >= 0 ? optGradTables[auxHandle] : undefined;
      else if (gradTablesKind === 2) g = optGradTables(auxHandle);
      else if (gradTablesKind === 3) g = optGradTables.get(auxHandle);
      else g = lookupTable(optGradTables, auxHandle);
      gradTableRef = g !== undefined ? g : optGradTable;
    } else {
      gradTableRef = optGradTable;
    }
    const gradKey = gradTableRef === undefined ? DEFAULT_GRAD_KEY : gradTableRef;

    const scissor = m && m.scissor !== undefined ? m.scissor : (hasOptScissor ? optScissor : null);
    const flagsRounded = Math.round(data[base + OFF_FLAGS_FIELD]);
      // M820: glyph gradient fills sample the same grad table.
      const isGradient = kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD || kind === CONIC_GRAD_KIND
        || ((flagsRounded & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL) !== 0);
    // M788: clip slots are per-instance shader state (flat varying), so
    // instances with different slots merge freely; the batch flag only
    // tells the renderer to bind the clip data texture for this batch.
    const hasClip = (flagsRounded & INSTANCE_FLAGS.CLIP_PATH) !== 0;

    // M1086: kinds that never sample uTexture (BOX, gradients, border strips,
    // shadow/outline copies) merge across texture pages and across an open
    // batch's bound texture handle. Textured kinds keep the M1294 single-handle
    // binding rule (BACKDROP_BLUR included: under a foreign program it draws
    // and samples uTexture, and a non-null b.texture disables splitMixedPages),
    // as do instances with an explicit texture/textureKey constraint. Textured
    // instances with no resolvable handle keep the exact baseline binding
    // predicate so missing-texture throw/skip stays fail-closed.
    const needsTextureBinding = (kind >= 4 && kind <= 9)
      || directTexture !== undefined
      || explicitKey !== undefined;
    const currentTexHandle = texHandle == null ? null : texHandle;
    const baselineSameTextureBinding = open !== null
      && Object.is(open.textureKey, textureKey)
      && Object.is(open.texture, currentTexHandle)
      && (currentTexHandle !== null || open.texture !== null || open.texturePage === texPage);
    let sameTextureBinding = baselineSameTextureBinding;
    let adoptTexHandle = false;
    if (open !== null && needsTextureBinding) {
      if (currentTexHandle === null) {
        // Unresolved-handle texture instances always use the exact baseline
        // binding predicate above (and never enter the non-textured relaxed
        // branch). Once an open batch carries an unresolved texture instance
        // (_hasTexInstance && _texInstanceHandle === null), neither handled
        // texture instances nor non-textured page changes relax it below.
      } else if (!open._hasTexInstance) {
        sameTextureBinding = true;
        adoptTexHandle = true;
      } else if (open._texInstanceHandle !== null) {
        sameTextureBinding = Object.is(open._texInstanceHandle, currentTexHandle)
          && Object.is(open.textureKey, textureKey);
      } else {
        sameTextureBinding = false;
      }
    } else if (open !== null && !(open._hasTexInstance && open._texInstanceHandle === null)) {
      sameTextureBinding = true;
    }
    if (open
      && Object.is(open.programKey, programKey)
      && sameTextureBinding
      && Object.is(open._gradKey, gradKey)
      && sameScissor(open.scissor, scissor)) {
      if (adoptTexHandle) {
        open._hasTexInstance = true;
        open._texInstanceHandle = currentTexHandle;
        open.texture = currentTexHandle;
        open.textureKey = textureKey;
      } else if (needsTextureBinding) {
        open._hasTexInstance = true;
      }
      open.count += 1;
      open.instanceCount = open.count;
      open.byteLength = open.count * INSTANCE_STRIDE_BYTES;
      if (open.kind !== kind) open._mixKind = true;
      if (open.texturePage !== texPage) open._mixTexPage = true;
      open.hasGradient = open.hasGradient || isGradient;
      open.hasClipPath = open.hasClipPath || hasClip;
      continue;
    }

    const slot = outBatches.length;
    let batchObj = pool ? pool[slot] : undefined;
    if (!batchObj) {
      batchObj = {};
      if (pool) pool[slot] = batchObj;
    }
    resetBatchObject(batchObj);
    batchObj.firstInstance = i;
    batchObj.instanceOffset = i;
    batchObj.count = 1;
    batchObj.instanceCount = 1;
    batchObj.byteOffset = i * INSTANCE_STRIDE_BYTES;
    batchObj.byteLength = INSTANCE_STRIDE_BYTES;
    batchObj.kind = kind;
    batchObj.texturePage = texPage;
    batchObj.program = programRef;
    batchObj.programKey = programKey;
    batchObj.texture = texHandle == null ? null : texHandle;
    batchObj.textureKey = textureKey;
    batchObj._texInstanceHandle = needsTextureBinding ? currentTexHandle : null;
    batchObj._hasTexInstance = needsTextureBinding;
    batchObj.gradTable = gradTableRef;
    batchObj._gradKey = gradKey;
    batchObj.scissor = scissor;
    batchObj.hasGradient = isGradient;
    batchObj.hasClipPath = hasClip;
    outBatches.push(batchObj);
    open = batchObj;
  }

  for (let i = 0; i < outBatches.length; i += 1) {
    const b = outBatches[i];
    if (b._mixKind) b.kind = -1;
    if (b._mixTexPage) b.texturePage = -1;
    if (b._hasTexInstance && b._texInstanceHandle !== null) b.texture = b._texInstanceHandle;
  }
  return outBatches;
}

export function groupInstances(instances, count, options = {}) {
  if (!instances || typeof instances.length !== 'number') {
    throw new TypeError('groupInstances: instances must be array-like');
  }
  const isTyped = ArrayBuffer.isView(instances);
  const maxCount = isTyped
    ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
    : instances.length;
  let n = count === undefined ? maxCount : count;
  if (!Number.isInteger(n) || n < 0 || n > maxCount) {
    throw new RangeError(`groupInstances: invalid instance count ${String(n)} (max ${maxCount})`);
  }
  let localOptions = options || {};
  let data;
  let meta = localOptions.meta;
  let gradBuilder = localOptions.gradientTableBuilder instanceof GradientTableBuilder
    ? localOptions.gradientTableBuilder
    : (localOptions.gradientTable instanceof GradientTableBuilder ? localOptions.gradientTable : null);
  let clipBuilder = localOptions.clipTableBuilder instanceof ClipShapeTableBuilder
    ? localOptions.clipTableBuilder
    : null;
  if (isTyped) {
    data = instances instanceof Float32Array
      ? instances
      : new Float32Array(instances.buffer, instances.byteOffset, instances.length);
  } else {
    // M700/M741: expand text-shadow (GLYPH) and box-shadow (BOX) copies
    // first (count the expansion so the buffer fits), then write. Specs
    // without layers keep their index; meta grows with the copies so
    // indices stay aligned.
    // M37: the counting pass keeps each spec's expansion so the write pass
    // never re-runs expandShadowSpecs, and per-instance meta is assigned
    // inline instead of through a per-spec sparse `written[]` scan (which
    // walked the whole absolute-index array per spec and made this path
    // O(specs^2)).
    const expansions = new Array(n);
    let expandedCount = n;
    for (let i = 0; i < n; i += 1) {
      const expansion = expandShadowSpecs(instances[i]);
      expansions[i] = expansion;
      expandedCount += Math.max(0, expansion.length - 1);
    }
    data = new Float32Array(expandedCount * INSTANCE_STRIDE_FLOATS);
    if (!gradBuilder) gradBuilder = new GradientTableBuilder();
    if (!clipBuilder) clipBuilder = new ClipShapeTableBuilder();
    // M1294: caller meta is indexed per input spec, but expansion shifts
    // instance indices — an expanding spec's copies inherit that spec's
    // meta, so a later spec's texture binding can never be read off an
    // earlier spec's expanded fill. Build a fresh per-instance array
    // whenever caller meta is present (never write into the caller's).
    const callerMeta = meta || null;
    meta = new Array(expandedCount);
    localOptions = { ...localOptions, meta };
    let writeIndex = 0;
    for (let i = 0; i < n; i += 1) {
      const specMeta = callerMeta ? callerMeta[i] : undefined;
      const inherited = specMeta && typeof specMeta === 'object' ? specMeta : undefined;
      const expansion = expansions[i];
      for (let k = 0; k < expansion.length; k += 1) {
        const item = expansion[k];
        writeRenderInstance(data, writeIndex, item, gradBuilder, clipBuilder);
        if (inherited !== undefined) {
          meta[writeIndex] = inherited;
        } else if (meta[writeIndex] === undefined && item && typeof item === 'object') {
          meta[writeIndex] = item;
        }
        writeIndex += 1;
      }
    }
    n = writeIndex;
  }
  const batches = Array.isArray(localOptions.batches) ? localOptions.batches : [];
  const pool = Array.isArray(localOptions.batchPool) ? localOptions.batchPool : null;
  computeBatchesInto(data, n, localOptions, batches, pool);
  const gradTable = localOptions.gradTable !== undefined
    ? localOptions.gradTable
    : (gradBuilder ? gradBuilder.build() : null);
  const clipTable = localOptions.clipTable !== undefined
    ? localOptions.clipTable
    : (clipBuilder ? clipBuilder.build() : undefined);
  const result = localOptions.result && typeof localOptions.result === 'object' ? localOptions.result : {};
  result.batches = batches;
  result.drawCalls = batches.length;
  result.instanceCount = n;
  result.count = n;
  result.instances = data;
  result.gradTable = gradTable;
  result.clipTable = clipTable;
  return result;
}

export function normalizeGradientTableInput(table) {
  if (table == null) return null;
  let resolved = table;
  if (typeof resolved.build === 'function' && !ArrayBuffer.isView(resolved) && !resolved.data) {
    resolved = resolved.build();
  }
  if (ArrayBuffer.isView(resolved)) {
    const floats = resolved instanceof Float32Array
      ? resolved
      : new Float32Array(resolved.buffer, resolved.byteOffset, resolved.length);
    if (floats.length === 0 || floats.length % 4 !== 0) {
      throw new RangeError('gradTable Float32Array length must be a positive multiple of 4');
    }
    return {
      data: floats,
      width: floats.length / 4,
      height: 1,
      version: undefined,
      source: table,
      isData: true,
    };
  }
  if (typeof resolved === 'object' && resolved.data && ArrayBuffer.isView(resolved.data)) {
    const data = resolved.data instanceof Float32Array
      ? resolved.data
      : new Float32Array(resolved.data.buffer, resolved.data.byteOffset, resolved.data.length);
    const height = Math.max(1, Math.round(finiteOr(resolved.height, 1)));
    const width = resolved.width !== undefined
      ? Math.round(resolved.width)
      : Math.floor(data.length / (4 * height));
    if (width < 1 || data.length < width * height * 4) {
      throw new RangeError(`gradTable invalid dimensions ${width}x${height} for data length ${data.length}`);
    }
    return {
      data,
      width,
      height,
      version: typeof resolved.version === 'number' ? resolved.version : undefined,
      source: resolved,
      isData: true,
    };
  }
  return { texture: resolved, isData: false, source: resolved };
}

// M788: concrete clip-path shapes (air-assembly resolvedClipPath records:
// polygon/inset/circle/ellipse in absolute layout px) interned into a
// per-row data texture the fragment shader samples via texelFetch. Layout
// is documented with CLIP_TABLE_LAYOUT in shaders.mjs; the CPU coverage
// reference below mirrors the GLSL clipShapeCoverage exactly (same
// winding / even-odd polygon test and implicit forms for the rest), so
// tests can pin paint behavior without a GPU.

function clipFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clipPointXY(point) {
  if (!point || typeof point !== 'object') return null;
  const x = clipFinite(point.x !== undefined ? point.x : point.left);
  const y = clipFinite(point.y !== undefined ? point.y : point.top);
  return x === null || y === null ? null : [x, y];
}

// Unsigned distance from p to segment a->b (zero-length edges degrade to
// the endpoint distance, never NaN). Mirrors the GLSL segmentDistance in
// shaders.mjs clipShapeCoverage.
function clipSegmentDistance(ax, ay, bx, by, px, py) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Signed distance for one polygon at one test point, mirroring
// air-composite blur.mjs maskSignedDistance (and the GLSL above): even-odd
// ray casting to +x, nonzero winding number otherwise; magnitude is the
// minimum distance to any edge.
function clipPolygonSignedDistance(points, fillRule, px, py) {
  let inside = false;
  let winding = 0;
  let minDist = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const xi = points[i][0];
    const yi = points[i][1];
    const xj = points[j][0];
    const yj = points[j][1];
    const edgeDist = clipSegmentDistance(xj, yj, xi, yi, px, py);
    if (edgeDist < minDist) minDist = edgeDist;
    if (fillRule === 'evenodd') {
      if ((yj > py) !== (yi > py) && px < ((xi - xj) * (py - yj)) / (yi - yj) + xj) inside = !inside;
    } else {
      const cross = (px - xj) * (yi - yj) - (py - yj) * (xi - xj);
      if (yj <= py) {
        if (yi > py && cross > 0) winding += 1;
      } else if (yi <= py && cross < 0) {
        winding -= 1;
      }
    }
  }
  const isInside = fillRule === 'evenodd' ? inside : winding !== 0;
  return isInside ? -minDist : minDist;
}

// M788 R2 (rev-m788-r1 P2-2): valid-but-degenerate CSS shapes paint
// NOTHING, so they normalize to an always-empty shape instead of null
// (null paints the full box — the opposite of fail-closed). A negative-
// size inset (offsets exceeding the box) and a zero-radius circle/ellipse
// are all the empty shape; clamp01 normalization would otherwise emit a
// half-coverage dot at the center for r=0. Encoded as a zero-radius
// circle at a far corner — coverage 0 everywhere a painted instance can
// reach, and the GLSL circle branch shares the CPU semantics exactly.
const EMPTY_CLIP_CENTER = [-1e9, -1e9];
function emptyClipShape() {
  return { type: 'circle', center: EMPTY_CLIP_CENTER.slice(), radius: 0 };
}

// M1473: structured error code carried by the RangeError thrown when a
// polygon clip-path exceeds the 3..MAX_CLIP_POLYGON_POINTS domain (the same
// 4,096-point domain as air-contracts/side-records.mjs and
// air-assembly/clip-path.mjs). Upstream contract validation rejects these
// shapes before they reach the renderer; if one still arrives, packing,
// interning and CPU coverage all fail fast with this code instead of
// silently dropping to unclipped paint.
export const CLIP_POLYGON_POINTS_EXCEEDED = 'CLIP_POLYGON_POINTS_EXCEEDED';
export const CLIP_SHAPE_INVALID = 'CLIP_SHAPE_INVALID';

function clipShapeInvalidError(shape) {
  const error = new RangeError(
    `clip shape is invalid or unsupported (type=${shape && typeof shape === 'object' ? String(shape.type) : typeof shape})`,
  );
  error.code = CLIP_SHAPE_INVALID;
  return error;
}

function clipPolygonOverflowError(pointCount) {
  const error = new RangeError(
    `clip polygon has ${pointCount} points, exceeding the supported domain limit ${MAX_CLIP_POLYGON_POINTS}`,
  );
  error.code = CLIP_POLYGON_POINTS_EXCEEDED;
  error.pointCount = pointCount;
  error.limit = MAX_CLIP_POLYGON_POINTS;
  return error;
}

// Normalize one resolved clip shape into the CPU reference form shared by
// the table builder and clipShapeCoveragePx. Returns null for absent /
// unsupported / non-finite geometry (fail closed: callers paint unclipped
// rather than from partial geometry). Polygons with 3..MAX_CLIP_POLYGON_POINTS
// (4096) vertices are always accepted in full (M1473: no 64-point cap);
// polygons above the domain ceiling throw RangeError with code
// CLIP_POLYGON_POINTS_EXCEEDED (fail fast, never silently unclipped). Valid
// degenerate shapes (negative-size inset, zero radius) normalize to the empty
// shape above instead of null (P2-2).
export function normalizeResolvedClipShape(shape) {
  if (!shape || typeof shape !== 'object' || Array.isArray(shape) || ArrayBuffer.isView(shape)) return null;
  try {
    if (shape.type === 'polygon') {
      const rawPoints = shape.points;
      if (!Array.isArray(rawPoints) && !ArrayBuffer.isView(rawPoints)) return null;
      if (rawPoints.length < 3) return null;
      if (rawPoints.length > MAX_CLIP_POLYGON_POINTS) throw clipPolygonOverflowError(rawPoints.length);
      if (shape.fillRule !== undefined && shape.fillRule !== null
        && shape.fillRule !== 'evenodd' && shape.fillRule !== 'nonzero') return null;
      const points = [];
      for (let i = 0; i < rawPoints.length; i += 1) {
        let pt = null;
        const raw = rawPoints[i];
        if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
          if (raw.length >= 2) pt = [clipFinite(raw[0]), clipFinite(raw[1])];
        } else {
          pt = clipPointXY(raw);
        }
        if (!pt || pt[0] === null || pt[1] === null) return null;
        points.push(pt);
      }
      return { type: 'polygon', fillRule: shape.fillRule === 'evenodd' ? 'evenodd' : 'nonzero', points };
    }
    if (shape.type === 'inset') {
      const rect = shape.rect;
      if (!rect || typeof rect !== 'object') return null;
      const rx = clipFinite(ArrayBuffer.isView(rect) || Array.isArray(rect) ? rect[0] : (rect.x !== undefined ? rect.x : rect.left));
      const ry = clipFinite(ArrayBuffer.isView(rect) || Array.isArray(rect) ? rect[1] : (rect.y !== undefined ? rect.y : rect.top));
      const rw = clipFinite(ArrayBuffer.isView(rect) || Array.isArray(rect) ? rect[2] : (rect.width !== undefined ? rect.width : rect.w));
      const rh = clipFinite(ArrayBuffer.isView(rect) || Array.isArray(rect) ? rect[3] : (rect.height !== undefined ? rect.height : rect.h));
      if (rx === null || ry === null || rw === null || rh === null) return null;
      // P2-2: offsets exceeding the box are valid CSS for the empty shape;
      // normalize to always-empty (coverage 0) instead of dropping to the
      // full-box rect-only paint.
      if (rw < 0 || rh < 0) return emptyClipShape();
      let horizontal = [0, 0, 0, 0];
      let vertical = [0, 0, 0, 0];
      const round = shape.round;
      if (round !== undefined && round !== null) {
        if (typeof round !== 'object') return null;
        const readQuad = (values, fallback) => {
          if (values === undefined || values === null) return fallback;
          if (!Array.isArray(values) && !ArrayBuffer.isView(values)) return null;
          if (values.length !== 4) return null;
          const out = [];
          for (let i = 0; i < 4; i += 1) {
            const v = clipFinite(values[i]);
            if (v === null) return null;
            out.push(Math.max(0, v));
          }
          return out;
        };
        const horizRaw = round.horizontal !== undefined ? round.horizontal
          : (round.radii !== undefined ? round.radii : round.radius);
        const vertRaw = round.vertical !== undefined ? round.vertical : round.verticalRadii;
        const horiz = readQuad(horizRaw, null);
        const vert = readQuad(vertRaw, null);
        if (horizRaw !== undefined && horizRaw !== null && horiz === null) return null;
        if (vertRaw !== undefined && vertRaw !== null && vert === null) return null;
        if (horiz === null && vert === null) return null;
        horizontal = horiz || vert.slice();
        vertical = vert || horiz.slice();
      }
      // Corner-overlap clamp mirrors the resolver (CSS Backgrounds): scale
      // all radii down uniformly when adjacent sums exceed an edge.
      const marg = [horizontal.slice(), vertical.slice()];
      let scale = 1;
      const edgeChecks = [
        [marg[0][0] + marg[0][1], rw],
        [marg[0][3] + marg[0][2], rw],
        [marg[1][0] + marg[1][3], rh],
        [marg[1][1] + marg[1][2], rh],
      ];
      for (const [sum, edge] of edgeChecks) {
        if (sum > edge && sum > 0) scale = Math.min(scale, edge / sum);
      }
      if (scale < 1) {
        horizontal = horizontal.map((v) => v * scale);
        vertical = vertical.map((v) => v * scale);
      }
      return { type: 'inset', rect: [rx, ry, rw, rh], round: { horizontal, vertical } };
    }
    if (shape.type === 'circle') {
      const center = clipPointXY(shape.center)
        || (Array.isArray(shape.center) || ArrayBuffer.isView(shape.center)
          ? [clipFinite(shape.center[0]), clipFinite(shape.center[1])]
          : null);
      const radius = clipFinite(shape.radius);
      if (!center || center[0] === null || center[1] === null || radius === null || radius < 0) return null;
      // P2-2: a zero-radius circle is the empty shape (a point paints no
      // area); the AA ramp would otherwise leave a half-coverage dot.
      if (radius === 0) return emptyClipShape();
      return { type: 'circle', center, radius };
    }
    if (shape.type === 'ellipse') {
      const center = clipPointXY(shape.center)
        || (Array.isArray(shape.center) || ArrayBuffer.isView(shape.center)
          ? [clipFinite(shape.center[0]), clipFinite(shape.center[1])]
          : null);
      const radiusX = clipFinite(shape.radiusX);
      const radiusY = clipFinite(shape.radiusY);
      if (!center || center[0] === null || center[1] === null
        || radiusX === null || radiusY === null || radiusX < 0 || radiusY < 0) return null;
      // P2-2: either axis at zero is the empty shape.
      if (radiusX === 0 || radiusY === 0) return emptyClipShape();
      return { type: 'ellipse', center, radiusX, radiusY };
    }
    return null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    if (_e && _e.code === CLIP_POLYGON_POINTS_EXCEEDED) throw _e;
    return null;
  }
}

// CPU reference coverage for one normalized clip shape at a layout-frame
// point (CSS px, y down). Mirrors the GLSL clipShapeCoverage: inside -> 1,
// outside -> 0, 1px-density AA band (signed distance in CSS px, scaled by
// uDpr in the shader).
export function clipShapeCoveragePx(shape, x, y) {
  const normalized = normalizeResolvedClipShape(shape);
  if (normalized === null) return 0;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return 0;
  if (normalized.type === 'polygon') {
    return clamp01(0.5 - clipPolygonSignedDistance(normalized.points, normalized.fillRule, px, py));
  }
  if (normalized.type === 'circle') {
    // P2-2: the empty shape (zero radius) covers nothing anywhere — the
    // AA ramp alone would leave a half-coverage dot at the center.
    if (normalized.radius <= 0) return 0;
    return clamp01(0.5 - (Math.hypot(px - normalized.center[0], py - normalized.center[1]) - normalized.radius));
  }
  if (normalized.type === 'ellipse') {
    const rx = normalized.radiusX;
    const ry = normalized.radiusY;
    if (rx <= 0 || ry <= 0) return 0;
    const d = (Math.hypot((px - normalized.center[0]) / rx, (py - normalized.center[1]) / ry) - 1) * Math.min(rx, ry);
    return clamp01(0.5 - d);
  }
  const [rx0, ry0, w, h] = normalized.rect;
  const rh = normalized.round.horizontal;
  const rv = normalized.round.vertical;
  const lx = px - rx0;
  const ly = py - ry0;
  if (lx < 0 || ly < 0 || lx > w || ly > h) {
    const dx = Math.max(-lx, 0, lx - w);
    const dy = Math.max(-ly, 0, ly - h);
    return clamp01(0.5 - Math.hypot(dx, dy));
  }
  let crx = rh[0];
  let cry = rv[0];
  if (lx > w - crx && ly < cry) { crx = rh[1]; cry = rv[1]; }
  else if (lx > w - crx && ly >= h - cry) { crx = rh[2]; cry = rv[2]; }
  else if (lx <= crx && ly >= h - cry) { crx = rh[3]; cry = rv[3]; }
  if (crx > 0 && cry > 0) {
    const inCornerX = lx <= crx || lx >= w - crx;
    const inCornerY = ly <= cry || ly >= h - cry;
    if (inCornerX && inCornerY) {
      const cxp = lx <= crx ? crx : w - crx;
      const cyp = ly <= cry ? cry : h - cry;
      const q = Math.hypot((lx - cxp) / crx, (ly - cyp) / cry);
      if (q > 1) return clamp01(0.5 - (q - 1) * Math.min(crx, cry));
      const inDist = Math.min(crx - Math.abs(lx - cxp), cry - Math.abs(ly - cyp), (1 - q) * Math.min(crx, cry));
      return clamp01(0.5 + inDist);
    }
  }
  const insideDist = Math.min(lx, ly, w - lx, h - ly);
  return clamp01(0.5 + insideDist);
}

// M1415: stable per-builder identity stamped (non-enumerable) on every
// ClipShapeTableBuilder descriptor. Renderer GL-state caches key on this
// token instead of the backing `_data` array reference, which is replaced
// when the builder grows (16->32 rows, or a wider polygon capacity bucket)
// and is shared/mutated when one builder is reused across draw slices.
const CLIP_TABLE_OWNER = Symbol('air-render.clipTableOwner');

// M1473: dynamic clip polygon table. Layout (RGBA32F, NEAREST):
// - row `slot` starts at float offset slot * width * 4;
// - texel (0, slot) = [kind, fillRule, pointCount, 0] header texel;
// - polygon vertex i lives at texel (1 + 2i, slot) = [x, y, 0, 0], with the
//   paired texel (2 + 2i, slot) reserved and zeroed (same shader texelFetch
//   column formula as before, so widened rows never change vertex columns);
// - row width `width` = clipTableWidthTexelsForMaxPoints(maxPoints) =
//   1 + 2 * capacityPoints where capacityPoints is the power-of-two bucket
//   >= max(largest polygon in table, DEFAULT_CLIP_POLYGON_CAPACITY = 64),
//   growing up to MAX_CLIP_POLYGON_POINTS = 4096 (widths 129, 257, 513, 1025,
//   2049, 4097, 8193 texels).
// The capacity bucket is grow-only: reset() keeps the grown width so a frame
// with smaller polygons never reallocates a narrower table, and a polygon
// needing a bigger bucket re-lays out every populated row to the new stride
// and bumps `version` so the uploader refreshes the texture (allocating a
// fresh immutable texture once the allocated width grows).
export class ClipShapeTableBuilder {
  constructor(options = {}) {
    const initialRows = Math.max(1, Math.round(finiteOr(options.initialRows, 16)));
    this._capacityRows = nextPowerOfTwo(initialRows);
    this._capacityPoints = DEFAULT_CLIP_POLYGON_CAPACITY;
    this._width = clipTableWidthTexelsForMaxPoints(this._capacityPoints);
    this._data = new Float32Array(this._capacityRows * this._width * 4);
    this._map = new Map();
    this._shapes = [];
    this._shapeCount = 0;
    this.version = 1;
    this._descriptor = {
      data: this._data,
      width: this._width,
      height: 0,
      usedRows: 0,
      shapeCount: 0,
      version: this.version,
      maxPolygonPoints: this._capacityPoints,
    };
    Object.defineProperty(this._descriptor, CLIP_TABLE_OWNER, { value: this, enumerable: false });
  }

  get shapeCount() {
    return this._shapeCount;
  }

  get capacityRows() {
    return this._capacityRows;
  }

  // Current row-width capacity bucket in polygon points (grow-only).
  get capacityPoints() {
    return this._capacityPoints;
  }

  get data() {
    return this._data;
  }

  // Normalized shape stored at `slot` (for stencil clip geometry / diagnostics).
  shapeAt(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this._shapes.length) return null;
    const shape = this._shapes[slot];
    if (!shape) return null;
    if (shape.type === 'polygon') {
      return { type: 'polygon', fillRule: shape.fillRule, points: shape.points.map((pt) => [pt[0], pt[1]]) };
    }
    if (shape.type === 'inset') {
      return {
        type: 'inset',
        rect: shape.rect.slice(),
        round: {
          horizontal: shape.round.horizontal.slice(),
          vertical: shape.round.vertical.slice(),
        },
      };
    }
    if (shape.type === 'circle') return { type: 'circle', center: shape.center.slice(), radius: shape.radius };
    return { type: 'ellipse', center: shape.center.slice(), radiusX: shape.radiusX, radiusY: shape.radiusY };
  }

  reset() {
    // Grow-only width/rows: keep `_width`, `_capacityPoints` and
    // `_capacityRows` so a frame with smaller polygons reuses the grown row
    // stride (and the same GL texture) instead of shrinking every frame.
    this._map.clear();
    this._shapes = [];
    this._shapeCount = 0;
    this.version += 1;
    this._sync();
    return this;
  }

  _sync() {
    const d = this._descriptor;
    d.data = this._data;
    d.width = this._width;
    d.height = Math.max(1, this._shapeCount);
    d.usedRows = this._shapeCount;
    d.shapeCount = this._shapeCount;
    d.version = this.version;
    d.maxPolygonPoints = this._capacityPoints;
  }

  _shapeKey(normalized) {
    if (normalized.type === 'polygon') {
      const pts = normalized.points;
      let joined = '';
      for (let i = 0; i < pts.length; i += 1) {
        if (i > 0) joined += ';';
        joined += `${pts[i][0]},${pts[i][1]}`;
      }
      return `p|${normalized.fillRule}|${joined}`;
    }
    if (normalized.type === 'inset') {
      return `i|${normalized.rect.join(',')}|${normalized.round.horizontal.join(',')}|${normalized.round.vertical.join(',')}`;
    }
    if (normalized.type === 'circle') {
      return `c|${normalized.center[0]},${normalized.center[1]}|${normalized.radius}`;
    }
    return `e|${normalized.center[0]},${normalized.center[1]}|${normalized.radiusX},${normalized.radiusY}`;
  }

  // Grow the row-width bucket to cover `pointCount` vertices and re-lay out
  // every populated row from the old stride to the new one (texel columns
  // 0..oldWidth-1 keep identical coordinates; the new columns stay zero).
  _ensurePolygonCapacity(pointCount) {
    const nextWidth = clipTableWidthTexelsForMaxPoints(pointCount);
    if (nextWidth <= this._width) return;
    const oldRowFloats = this._width * 4;
    const newRowFloats = nextWidth * 4;
    const nextData = new Float32Array(this._capacityRows * nextWidth * 4);
    for (let row = 0; row < this._shapeCount; row += 1) {
      const srcBase = row * oldRowFloats;
      nextData.set(this._data.subarray(srcBase, srcBase + oldRowFloats), row * newRowFloats);
    }
    this._data = nextData;
    this._width = nextWidth;
    this._capacityPoints = Math.floor(
      (nextWidth - CLIP_TABLE_LAYOUT.TEXELS_PER_HEADER) / CLIP_TABLE_LAYOUT.POLYGON_TEXELS_PER_POINT,
    );
    this.version += 1;
  }

  _ensureRowCapacity() {
    if (this._shapeCount < this._capacityRows) return;
    const nextCap = this._capacityRows * 2;
    const nextData = new Float32Array(nextCap * this._width * 4);
    nextData.set(this._data);
    this._data = nextData;
    this._capacityRows = nextCap;
  }

  // Intern one resolved shape; returns its row slot, or -1 when the shape
  // is absent / unsupported / non-finite (fail closed). Polygon shapes with
  // 3..MAX_CLIP_POLYGON_POINTS vertices are always packed in full; polygons
  // above the domain ceiling throw RangeError (CLIP_POLYGON_POINTS_EXCEEDED).
  addShape(shape) {
    const normalized = normalizeResolvedClipShape(shape);
    if (normalized === null) return -1;
    const key = this._shapeKey(normalized);
    const cached = this._map.get(key);
    if (cached !== undefined) return cached;
    if (normalized.type === 'polygon') this._ensurePolygonCapacity(normalized.points.length);
    this._ensureRowCapacity();
    const slot = this._shapeCount;
    const rowFloats = this._width * 4;
    const rowBase = slot * rowFloats;
    const data = this._data;
    data.fill(0, rowBase, rowBase + rowFloats);
    if (normalized.type === 'polygon') {
      const points = normalized.points;
      data[rowBase] = CLIP_SHAPE_KIND.POLYGON;
      data[rowBase + 1] = normalized.fillRule === 'evenodd' ? CLIP_FILL_RULE.EVENODD : CLIP_FILL_RULE.NONZERO;
      data[rowBase + 2] = points.length;
      data[rowBase + 3] = 0;
      // Vertices only; the paired texel stays zeroed (reserved). The
      // shader recomputes signed distance + winding per fragment,
      // mirroring clipPolygonSignedDistance above.
      for (let i = 0; i < points.length; i += 1) {
        const base = rowBase + (1 + i * 2) * 4;
        data[base] = points[i][0];
        data[base + 1] = points[i][1];
        data[base + 2] = 0;
        data[base + 3] = 0;
        const distBase = base + 4;
        data[distBase] = 0;
        data[distBase + 1] = 0;
        data[distBase + 2] = 0;
        data[distBase + 3] = 0;
      }
    } else if (normalized.type === 'inset') {
      data[rowBase] = CLIP_SHAPE_KIND.INSET;
      data[rowBase + 3] = 0;
      const r = normalized.rect;
      data[rowBase + 4] = r[0];
      data[rowBase + 5] = r[1];
      data[rowBase + 6] = r[2];
      data[rowBase + 7] = r[3];
      for (let i = 0; i < 4; i += 1) data[rowBase + 8 + i] = normalized.round.horizontal[i];
      for (let i = 0; i < 4; i += 1) data[rowBase + 12 + i] = normalized.round.vertical[i];
    } else if (normalized.type === 'circle') {
      data[rowBase] = CLIP_SHAPE_KIND.CIRCLE;
      data[rowBase + 4] = normalized.center[0];
      data[rowBase + 5] = normalized.center[1];
      data[rowBase + 6] = normalized.radius;
      data[rowBase + 7] = 0;
    } else {
      data[rowBase] = CLIP_SHAPE_KIND.ELLIPSE;
      data[rowBase + 4] = normalized.center[0];
      data[rowBase + 5] = normalized.center[1];
      data[rowBase + 6] = normalized.radiusX;
      data[rowBase + 7] = normalized.radiusY;
    }
    this._shapes[slot] = normalized;
    this._shapeCount += 1;
    this._map.set(key, slot);
    this.version += 1;
    this._sync();
    return slot;
  }

  build() {
    this._sync();
    return this._descriptor;
  }
}

export function normalizeClipTableInput(table) {
  if (table == null) return null;
  let resolved = table;
  if (typeof resolved.build === 'function' && !ArrayBuffer.isView(resolved) && !resolved.data) {
    resolved = resolved.build();
  }
  if (ArrayBuffer.isView(resolved)) {
    // M1473: a raw Float32Array carries no row-width metadata, so it is
    // decoded at the base CLIP_TABLE_WIDTH (64-point bucket); dynamic tables
    // (including wider polygon rows) must pass the ClipShapeTableBuilder
    // descriptor or `{ data, width, height }`.
    const floats = resolved instanceof Float32Array
      ? resolved
      : new Float32Array(resolved.buffer, resolved.byteOffset, resolved.length);
    if (floats.length === 0 || floats.length % 4 !== 0) {
      throw new RangeError('clipTable Float32Array length must be a positive multiple of 4');
    }
    return {
      data: floats,
      width: CLIP_TABLE_WIDTH,
      height: Math.max(1, Math.floor(floats.length / (CLIP_TABLE_WIDTH * 4))),
      version: undefined,
      owner: null,
      source: table,
      isData: true,
    };
  }
  if (typeof resolved === 'object' && resolved.data && ArrayBuffer.isView(resolved.data)) {
    const data = resolved.data instanceof Float32Array
      ? resolved.data
      : new Float32Array(resolved.data.buffer, resolved.data.byteOffset, resolved.data.length);
    const width = Math.round(finiteOr(resolved.width, CLIP_TABLE_WIDTH));
    const height = Math.max(1, Math.round(finiteOr(resolved.height, 1)));
    if (width < 1 || data.length < width * height * 4) {
      throw new RangeError(`clipTable invalid dimensions ${width}x${height} for data length ${data.length}`);
    }
    return {
      data,
      width,
      height,
      version: typeof resolved.version === 'number' ? resolved.version : undefined,
      owner: resolved[CLIP_TABLE_OWNER] || null,
      source: resolved,
      isData: true,
    };
  }
  return { texture: resolved, isData: false, source: resolved };
}

// M1415: table uploads are tightly packed RGBA32F rows (UNPACK_ROW_LENGTH=0,
// SKIP_*=0, ALIGNMENT=4, no vertical flip / premultiply). A shared WebGL2
// context (Three.js leaves UNPACK_FLIP_Y_WEBGL=true, and hosts may dirty
// ROW_LENGTH/SKIP_*) would otherwise flip multi-row clip tables (slot s
// reads row h-1-s) or skew rows. Pin the tight-unpack tuple for each table
// upload and restore the caller's values in the upload finally, mirroring
// air-texture M1331. Never throws: missing pixelStorei / getParameter or
// rejected params are skipped best-effort.
const UNPACK_PIN_NAMES = Object.freeze([
  ['UNPACK_FLIP_Y_WEBGL', 0x9240, false],
  ['UNPACK_PREMULTIPLY_ALPHA_WEBGL', 0x9241, false],
  ['UNPACK_ROW_LENGTH', 0x0cf2, 0],
  ['UNPACK_SKIP_ROWS', 0x0cf6, 0],
  ['UNPACK_SKIP_PIXELS', 0x0cf4, 0],
  ['UNPACK_ALIGNMENT', 0x0cf5, 4],
]);

function tableEnumOf(gl, name, fallback) {
  try {
    const v = gl ? gl[name] : undefined;
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return fallback;
  }
}

// M780: depth-indexed scratch pools keep the per-upload saved unpack pairs and
// the borrowed-unit record allocation-free while staying reentrant-safe: a
// nested table upload (e.g. a host hook firing inside texSubImage2D) claims the
// next pool slot and leaves the outer slot untouched. Each entry is claimed
// before the throwing work and returned to the pool (by identity) on throw or
// in the matching restore / release helper.
const tableUnpackSavedPool = [];
let tableUnpackSavedDepth = 0;

function pinTableUnpackState(gl, bridgeArg) {
  if (!gl || typeof gl.pixelStorei !== 'function') return [];
  const canQuery = typeof gl.getParameter === 'function';
  const bridge = canQuery ? (bridgeArg !== undefined ? bridgeArg : trackerBridgeOf(gl)) : null;
  const fullyTracked = bridge !== null && bridge.isFullyTracked() === true;
  let saved = tableUnpackSavedPool[tableUnpackSavedDepth];
  if (saved === undefined) {
    saved = [];
    tableUnpackSavedPool[tableUnpackSavedDepth] = saved;
  }
  saved.length = 0;
  tableUnpackSavedDepth += 1;
  let savedCount = 0;
  try {
    for (let i = 0; i < UNPACK_PIN_NAMES.length; i += 1) {
      const entry = UNPACK_PIN_NAMES[i];
      const pname = tableEnumOf(gl, entry[0], entry[1]);
      const pinned = entry[2];
      let alreadyPinned = false;
      if (canQuery) {
        try {
          let prev;
          let hit = false;
          if (bridge !== null && fullyTracked) {
            const cached = bridge.readCached(pname);
            if (cached && cached.hit) {
              prev = cached.value;
              hit = true;
            }
          }
          if (!hit) prev = gl.getParameter(pname);
          if (prev === pinned) alreadyPinned = true;
          else if (typeof prev === 'boolean' || (typeof prev === 'number' && Number.isFinite(prev))) {
            saved[savedCount] = pname;
            saved[savedCount + 1] = prev;
            savedCount += 2;
          }
        } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; }
      }
      if (alreadyPinned) continue;
      try { gl.pixelStorei(pname, pinned); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; }
    }
  } catch (error) {
    if (tableUnpackSavedDepth > 0 && tableUnpackSavedPool[tableUnpackSavedDepth - 1] === saved) {
      tableUnpackSavedDepth -= 1;
    }
    throw error;
  }
  saved.length = savedCount;
  return saved;
}

function restoreTableUnpackState(gl, saved) {
  if (!Array.isArray(saved)) return;
  if (tableUnpackSavedDepth > 0 && saved === tableUnpackSavedPool[tableUnpackSavedDepth - 1]) {
    tableUnpackSavedDepth -= 1;
  }
  if (!gl || typeof gl.pixelStorei !== 'function' || saved.length === 0) return;
  for (let i = 0; i < saved.length; i += 2) {
    try {
      gl.pixelStorei(saved[i], saved[i + 1]);
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* best-effort restore */ }
  }
}

// M1462: draw-time bind-once discipline for the grad/clip RGBA32F data
// textures. AIR shares its WebGL2 context with Three.js game passes, so
// external code can rebind units between passes; a pass-scoped cache is safe
// only until a public boundary. beginTableDrawPass marks both table units
// dirty (unverified); inside the pass bindTableDrawTexture binds each unit
// only when its texture changes, never per batch. Every public boundary
// (begin/end pass, explicit invalidation, or an upload helper borrowing a
// table unit) drops or dirties the cache so the next draw re-establishes the
// table explicitly — no gl.getParameter polling per draw.
const tableDrawStates = new WeakMap();

function tableDrawSlotOf(unit) {
  if (unit === TEXTURE_UNIT_GRAD) return 0;
  if (unit === TEXTURE_UNIT_CLIP) return 1;
  return -1;
}

function tableDrawStateFor(gl) {
  let state = tableDrawStates.get(gl);
  if (!state) {
    state = {
      epoch: 0,
      boundGrad: null,
      boundClip: null,
      dirtyGrad: true,
      dirtyClip: true,
      stats: {
        passes: 0,
        gradBinds: 0,
        clipBinds: 0,
        skippedBinds: 0,
        invalidations: 0,
        uploadInvalidations: 0,
      },
    };
    tableDrawStates.set(gl, state);
  }
  return state;
}

function markTableDrawUnitDirty(gl, unit, fromUpload) {
  const state = tableDrawStates.get(gl);
  if (!state) return;
  const slot = tableDrawSlotOf(unit);
  if (slot === 0) {
    state.dirtyGrad = true;
    state.boundGrad = null;
  } else if (slot === 1) {
    state.dirtyClip = true;
    state.boundClip = null;
  } else {
    return;
  }
  if (fromUpload) state.stats.uploadInvalidations += 1;
  else state.stats.invalidations += 1;
}

export function beginTableDrawPass(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new TypeError('beginTableDrawPass: a WebGL2 context is required');
  }
  const state = tableDrawStateFor(gl);
  state.epoch += 1;
  state.boundGrad = null;
  state.boundClip = null;
  state.dirtyGrad = true;
  state.dirtyClip = true;
  state.stats.passes += 1;
  return state.epoch;
}

export function endTableDrawPass(gl) {
  const state = tableDrawStates.get(gl);
  if (!state) return;
  state.epoch += 1;
  state.boundGrad = null;
  state.boundClip = null;
  state.dirtyGrad = true;
  state.dirtyClip = true;
}

export function invalidateTableDrawBindings(gl, unit) {
  if (!gl || typeof gl !== 'object') return;
  const state = tableDrawStates.get(gl);
  if (!state) return;
  // Dirty units keep the current pass epoch: after the first explicit rebind
  // the same pass token resumes bind-once instead of rebinding every batch.
  if (unit === undefined || unit === null) {
    state.boundGrad = null;
    state.boundClip = null;
    state.dirtyGrad = true;
    state.dirtyClip = true;
    state.stats.invalidations += 1;
    return;
  }
  markTableDrawUnitDirty(gl, unit, false);
}

export function bindTableDrawTexture(gl, unit, texture, passToken) {
  if (!gl || typeof gl.bindTexture !== 'function') return false;
  const slot = tableDrawSlotOf(unit);
  if (slot < 0) throw new RangeError(`bindTableDrawTexture: unsupported table unit ${String(unit)}`);
  if (texture === undefined || texture === null) return false;
  const state = tableDrawStateFor(gl);
  const samePass = typeof passToken === 'number' && passToken > 0 && passToken === state.epoch;
  if (!samePass) {
    // Public entry boundary or stale pass token: physical units may have been
    // rebound externally, so the cached binding cannot be trusted.
    if (slot === 0) {
      state.dirtyGrad = true;
      state.boundGrad = null;
    } else {
      state.dirtyClip = true;
      state.boundClip = null;
    }
  }
  const dirty = slot === 0 ? state.dirtyGrad : state.dirtyClip;
  const bound = slot === 0 ? state.boundGrad : state.boundClip;
  if (!dirty && bound === texture) {
    state.stats.skippedBinds += 1;
    return false;
  }
  const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : 0x84c0;
  if (typeof gl.activeTexture === 'function') gl.activeTexture(texture0Enum + unit);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  if (slot === 0) {
    state.dirtyGrad = false;
    state.boundGrad = texture;
    state.stats.gradBinds += 1;
  } else {
    state.dirtyClip = false;
    state.boundClip = texture;
    state.stats.clipBinds += 1;
  }
  return true;
}

export function bindDrawTableTextures(gl, tables = {}, passToken) {
  const opts = tables && typeof tables === 'object' ? tables : {};
  const grad = opts.grad !== undefined ? opts.grad : opts.gradTexture;
  const clip = opts.clip !== undefined ? opts.clip : opts.clipTexture;
  const wantGrad = opts.needGrad !== false && grad !== undefined && grad !== null;
  const wantClip = opts.needClip !== false && clip !== undefined && clip !== null;
  const gradBound = wantGrad ? bindTableDrawTexture(gl, TEXTURE_UNIT_GRAD, grad, passToken) : false;
  const clipBound = wantClip ? bindTableDrawTexture(gl, TEXTURE_UNIT_CLIP, clip, passToken) : false;
  return { gradBound, clipBound };
}

export function getTableDrawBindings(gl) {
  const state = tableDrawStates.get(gl);
  if (!state) {
    return {
      passEpoch: 0,
      grad: { bound: null, dirty: true },
      clip: { bound: null, dirty: true },
      stats: {
        passes: 0,
        gradBinds: 0,
        clipBinds: 0,
        skippedBinds: 0,
        invalidations: 0,
        uploadInvalidations: 0,
      },
    };
  }
  return {
    passEpoch: state.epoch,
    grad: { bound: state.boundGrad, dirty: state.dirtyGrad },
    clip: { bound: state.boundClip, dirty: state.dirtyClip },
    stats: { ...state.stats },
  };
}

function queryTableActiveTexture(gl, bridgeArg) {
  if (!gl) return undefined;
  const bridge = bridgeArg !== undefined ? bridgeArg : trackerBridgeOf(gl);
  if (bridge !== null && bridge.isFullyTracked() === true) {
    const cached = bridge.readCached(gl.ACTIVE_TEXTURE !== undefined ? gl.ACTIVE_TEXTURE : 0x84e0);
    if (cached && cached.hit) return cached.value;
  }
  const getParameter = gl.getParameter;
  if (typeof getParameter !== 'function') return undefined;
  try {
    const pname = gl.ACTIVE_TEXTURE;
    return getParameter.call(gl, pname !== undefined ? pname : 0x84e0);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return undefined;
  }
}

function queryTableTextureBinding(gl, bridgeArg) {
  if (!gl) return undefined;
  const bridge = bridgeArg !== undefined ? bridgeArg : trackerBridgeOf(gl);
  if (bridge !== null && bridge.isFullyTracked() === true) {
    const cached = bridge.readCached(gl.TEXTURE_BINDING_2D !== undefined ? gl.TEXTURE_BINDING_2D : 0x8069);
    if (cached && cached.hit) return cached.value;
  }
  const getParameter = gl.getParameter;
  if (typeof getParameter !== 'function') return undefined;
  try {
    const pname = gl.TEXTURE_BINDING_2D;
    return getParameter.call(gl, pname !== undefined ? pname : 0x8069);
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return undefined;
  }
}

// M1473: query MAX_TEXTURE_SIZE for the clip table allocation check. Returns
// null when the context/mock cannot report a positive finite limit.
function queryMaxTextureSize(gl) {
  if (!gl || typeof gl.getParameter !== 'function') return null;
  try {
    const value = gl.getParameter(gl.MAX_TEXTURE_SIZE !== undefined ? gl.MAX_TEXTURE_SIZE : 0x0d33);
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return null;
  }
}

// M780: borrowed-unit records live in a depth-indexed scratch pool (one object
// per nesting depth, reused across uploads) so the per-upload borrow/restore
// pair allocates nothing. Fields are written only after both state queries
// succeed and cleared when the record is released, so a pooled record never
// retains a texture handle.
const tableBorrowPool = [];
let tableBorrowDepth = 0;

// M1462 upload-side borrow/restore: switch ACTIVE_TEXTURE only when it is not
// already the table unit (restore once at the end), and release the borrowed
// unit without rebinding a texture it already holds or one this call deleted.
// M780: ACTIVE_TEXTURE is queried once and the result drives both the switch
// decision and the restore; TEXTURE_BINDING_2D is read once on the unit that
// will receive the upload.
function borrowTableUnit(gl, unit, bridgeArg) {
  let borrowed = tableBorrowPool[tableBorrowDepth];
  if (borrowed === undefined) {
    borrowed = { texture0Enum: 0, prevActive: undefined, activeSwitched: false, prevBinding: undefined };
    tableBorrowPool[tableBorrowDepth] = borrowed;
  }
  tableBorrowDepth += 1;
  try {
    const texture0Enum = gl.TEXTURE0 !== undefined ? gl.TEXTURE0 : 0x84c0;
    const targetUnit = texture0Enum + unit;
    const canSwitchActive = typeof gl.activeTexture === 'function';
    const prevActive = canSwitchActive ? queryTableActiveTexture(gl, bridgeArg) : undefined;
    let activeSwitched = false;
    if (canSwitchActive && prevActive !== targetUnit) {
      try {
        gl.activeTexture(targetUnit);
        activeSwitched = true;
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* best-effort: remain on the current unit */ }
    }
    const prevBinding = queryTableTextureBinding(gl, bridgeArg);
    borrowed.texture0Enum = texture0Enum;
    borrowed.prevActive = prevActive;
    borrowed.activeSwitched = activeSwitched;
    borrowed.prevBinding = prevBinding;
  } catch (error) {
    if (tableBorrowDepth > 0 && tableBorrowPool[tableBorrowDepth - 1] === borrowed) {
      tableBorrowDepth -= 1;
    }
    throw error;
  }
  return borrowed;
}

function releaseTableUnit(gl, borrowed, unit, stateTexture, deletedTexture) {
  if (!borrowed || typeof borrowed !== 'object') return;
  const texture0Enum = borrowed.texture0Enum;
  const prevActive = borrowed.prevActive;
  const activeSwitched = borrowed.activeSwitched;
  const prevBinding = borrowed.prevBinding;
  // Release the pooled scratch slot before any GL call: a propagating
  // ValueCoreAdapterError must not leave the pool depth stuck, and clearing
  // the fields drops the texture handle reference immediately.
  if (tableBorrowDepth > 0 && borrowed === tableBorrowPool[tableBorrowDepth - 1]) {
    tableBorrowDepth -= 1;
  }
  borrowed.prevActive = undefined;
  borrowed.prevBinding = undefined;
  borrowed.activeSwitched = false;
  // A non-empty borrowed binding is a foreign texture (host icon / shadow
  // map): put it back exactly. An empty unit keeps the table texture bound
  // (M788/M1415 empty-unit semantics). M1415: never restore a binding this
  // call just deleted (height / capacity recreation saved the old table
  // texture as prevBinding) and never rebind the texture still on the unit.
  // M1462: any cached draw-time table binding is invalidated so the next
  // draw re-establishes it explicitly.
  if (typeof gl.bindTexture === 'function'
    && prevBinding !== undefined && prevBinding !== null
    && prevBinding !== deletedTexture
    && prevBinding !== stateTexture) {
    try {
      gl.bindTexture(gl.TEXTURE_2D, prevBinding);
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* best-effort restore */ }
  }
  if (activeSwitched && typeof gl.activeTexture === 'function') {
    try {
      gl.activeTexture(prevActive !== undefined && prevActive !== null ? prevActive : texture0Enum);
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* best-effort restore */ }
  }
  markTableDrawUnitDirty(gl, unit, true);
}

export function ensureClipTableGLTexture(gl, table, state) {
  const norm = normalizeClipTableInput(table);
  if (!norm) return { texture: null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  if (!norm.isData) {
    return { texture: norm.texture || null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  }

  // M1473: the row width is already bucketed (1 + 2 * capacityPoints texels)
  // and sampled with texelFetch/NEAREST/CLAMP_TO_EDGE, so the immutable
  // texture is allocated at the exact row width instead of rounding to a
  // power of two (129 -> 129, not 256; 8193 -> 8193, not 16384).
  const allocW = Math.max(2, norm.width);
  // M1415: allocate for the table's full backing capacity (the clip builder
  // pads rows to a power of two), not just the current height. Mid-frame
  // slice height changes (1->2->...) then refresh rows inside the SAME
  // texture instead of deleting/recreating it between slices; recreation
  // only happens when the backing capacity grows (e.g. 16->32 rows for 17
  // shapes, or a wider M1473 polygon bucket) or on first use.
  const capacityRows = Math.max(norm.height, Math.floor(norm.data.length / Math.max(1, norm.width * 4)));
  const allocH = nextPowerOfTwo(Math.max(1, capacityRows));
  let needNewTexture = !state.texture || state.allocatedWidth !== allocW || state.allocatedHeight !== allocH;
  let needUpload = needNewTexture
    || norm.version === undefined
    || state.uploadedVersion !== norm.version
    || state.uploadedData !== norm.data
    || state.uploadedWidth !== norm.width
    || state.uploadedHeight !== norm.height;
  // M495: raw Float32Array tables carry no version and may be rebuilt with a
  // fresh array reference every frame, so the signature above is always
  // stale. When the allocation is current and the same shape was uploaded,
  // compare the exact uploaded texel words against a private copy and skip
  // the upload (and the unit borrow / unpack pin) when nothing changed.
  if (needUpload && !needNewTexture) {
    const wordCount = norm.width * norm.height * 4;
    if (wordCount > 0
      && norm.data instanceof Float32Array
      && norm.data.length >= wordCount
      && state.uploadedWidth === norm.width
      && state.uploadedHeight === norm.height
      && state.uploadedWordsCopy instanceof Uint32Array
      && state.uploadedWordsCopy.length === wordCount) {
      const curWords = new Uint32Array(norm.data.buffer, norm.data.byteOffset, wordCount);
      let sameWords = true;
      for (let i = 0; i < wordCount; i += 1) {
        if (state.uploadedWordsCopy[i] !== curWords[i]) { sameWords = false; break; }
      }
      if (sameWords) needUpload = false;
    }
  }

  // M1462: a current allocation with the uploaded signature already in place
  // needs no GL traffic at all — no unit borrow, no getParameter round-trip,
  // no redundant bindTexture/restore on the table unit.
  if (!needNewTexture && !needUpload) {
    return { texture: state.texture, uploaded: false, uploadBytes: 0, width: norm.width, height: norm.height };
  }

  // M1312: borrow TEXTURE_UNIT_CLIP only for the upload. A foreign
  // ACTIVE_TEXTURE (e.g. Three's cached active unit) and whatever the
  // borrowed unit held must be back exactly as found — restoring only
  // ACTIVE_TEXTURE would still strand the table texture on the unit.
  // M1462: switch only when needed, bind only when the table is not already
  // on the borrowed unit, and restore once in releaseTableUnit.
  const bridge = typeof gl.getParameter === 'function' ? trackerBridgeOf(gl) : null;
  const borrowed = borrowTableUnit(gl, TEXTURE_UNIT_CLIP, bridge);

  let deletedTexture = null;
  let unpackSaved = [];
  let uploadBytes = 0;
  try {
    unpackSaved = pinTableUnpackState(gl, bridge);
    if (needNewTexture) {
      // M1473: explicit resource-exhaustion handling. A 4096-point polygon
      // row needs 8193 texels; when the context's MAX_TEXTURE_SIZE cannot
      // hold the required allocation, fail fast with a structured RangeError
      // instead of issuing an invalid texStorage2D that would leave draws
      // sampling stale/empty data. Checked before deleting the previous
      // texture so the old table stays intact and the call is retryable.
      const maxTextureSize = queryMaxTextureSize(gl);
      if (maxTextureSize !== null && (allocW > maxTextureSize || allocH > maxTextureSize)) {
        const error = new RangeError(
          `clip table texture ${allocW}x${allocH} exceeds MAX_TEXTURE_SIZE ${maxTextureSize} (row width ${norm.width} texels)`,
        );
        error.code = 'CLIP_TABLE_TEXTURE_TOO_LARGE';
        error.allocatedWidth = allocW;
        error.allocatedHeight = allocH;
        error.maxTextureSize = maxTextureSize;
        throw error;
      }
      const previous = state.texture;
      if (previous && typeof gl.deleteTexture === 'function') {
        gl.deleteTexture(previous);
        deletedTexture = previous;
      }
      // Drop the old handle and upload signature before allocating the
      // replacement: a throwing createTexture/texStorage2D/texSubImage2D
      // must leave a retryable state (never a stale handle or a signature
      // that would skip re-uploading).
      state.texture = null;
      state.allocatedWidth = 0;
      state.allocatedHeight = 0;
      state.uploadedVersion = undefined;
      state.uploadedData = null;
      state.uploadedWidth = 0;
      state.uploadedHeight = 0;
      state.uploadedWordsCopy = null;
      const created = gl.createTexture();
      state.texture = created;
      gl.bindTexture(gl.TEXTURE_2D, created);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, allocW, allocH);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      state.allocatedWidth = allocW;
      state.allocatedHeight = allocH;
    } else if (borrowed.prevBinding !== state.texture) {
      // Already bound on the borrowed unit: texSubImage2D refreshes it in
      // place without a redundant bindTexture.
      gl.bindTexture(gl.TEXTURE_2D, state.texture);
    }

    if (needUpload) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, norm.width, norm.height, gl.RGBA, gl.FLOAT, norm.data);
      uploadBytes = norm.width * norm.height * 4 * FLOAT_BYTES;
      state.uploadedVersion = norm.version;
      state.uploadedData = norm.data;
      state.uploadedWidth = norm.width;
      state.uploadedHeight = norm.height;
      const uploadedWords = norm.width * norm.height * 4;
      if (uploadedWords > 0
        && norm.data instanceof Float32Array
        && norm.data.length >= uploadedWords) {
        const words = new Uint32Array(norm.data.buffer, norm.data.byteOffset, uploadedWords);
        if (state.uploadedWordsCopy instanceof Uint32Array && state.uploadedWordsCopy.length === uploadedWords) {
          state.uploadedWordsCopy.set(words);
        } else {
          state.uploadedWordsCopy = words.slice();
        }
      } else {
        state.uploadedWordsCopy = null;
      }
    }

    return {
      texture: state.texture,
      uploaded: needUpload,
      uploadBytes,
      width: norm.width,
      height: norm.height,
    };
  } finally {
    // M1312/M1415/M1462: restore the borrowed unit exactly (foreign binding
    // back, empty unit stays on the table, never rebinding a deleted handle),
    // restore ACTIVE_TEXTURE only when switched, and invalidate the draw-time
    // binding cache for this unit.
    releaseTableUnit(gl, borrowed, TEXTURE_UNIT_CLIP, state.texture, deletedTexture);
    restoreTableUnpackState(gl, unpackSaved);
  }
}

export function ensureGradientTableGLTexture(gl, table, state) {
  const norm = normalizeGradientTableInput(table);
  if (!norm) return { texture: null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  if (!norm.isData) {
    return { texture: norm.texture || null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  }

  const allocW = nextPowerOfTwo(Math.max(2, norm.width));
  const allocH = nextPowerOfTwo(Math.max(1, norm.height));
  let needNewTexture = !state.texture || state.allocatedWidth !== allocW || state.allocatedHeight !== allocH;
  let needUpload = needNewTexture
    || norm.version === undefined
    || state.uploadedVersion !== norm.version
    || state.uploadedData !== norm.data
    || state.uploadedWidth !== norm.width
    || state.uploadedHeight !== norm.height;
  // M495: see ensureClipTableGLTexture — raw Float32Array tables have no
  // version and may arrive with a fresh reference each frame, so compare the
  // exact uploaded texel words against a private copy before uploading.
  if (needUpload && !needNewTexture) {
    const wordCount = norm.width * norm.height * 4;
    if (wordCount > 0
      && norm.data instanceof Float32Array
      && norm.data.length >= wordCount
      && state.uploadedWidth === norm.width
      && state.uploadedHeight === norm.height
      && state.uploadedWordsCopy instanceof Uint32Array
      && state.uploadedWordsCopy.length === wordCount) {
      const curWords = new Uint32Array(norm.data.buffer, norm.data.byteOffset, wordCount);
      let sameWords = true;
      for (let i = 0; i < wordCount; i += 1) {
        if (state.uploadedWordsCopy[i] !== curWords[i]) { sameWords = false; break; }
      }
      if (sameWords) needUpload = false;
    }
  }

  // M1462: already allocated and uploaded — skip the unit borrow entirely
  // (no getParameter/bind/restore traffic on the grad unit).
  if (!needNewTexture && !needUpload) {
    return { texture: state.texture, uploaded: false, uploadBytes: 0, width: norm.width, height: norm.height };
  }

  // M1312: borrow TEXTURE_UNIT_GRAD only for the upload (see
  // ensureClipTableGLTexture): restore the borrowed unit's binding and
  // ACTIVE_TEXTURE exactly, even when the upload throws. M1462: switch only
  // when needed, bind only when the table is not already on the unit, and
  // restore once in releaseTableUnit.
  const bridge = typeof gl.getParameter === 'function' ? trackerBridgeOf(gl) : null;
  const borrowed = borrowTableUnit(gl, TEXTURE_UNIT_GRAD, bridge);

  let deletedTexture = null;
  let unpackSaved = [];
  let uploadBytes = 0;
  try {
    unpackSaved = pinTableUnpackState(gl, bridge);
    if (needNewTexture) {
      const previous = state.texture;
      if (previous && typeof gl.deleteTexture === 'function') {
        gl.deleteTexture(previous);
        deletedTexture = previous;
      }
      // Drop the old handle and upload signature before allocating the
      // replacement so a throwing createTexture/texStorage2D/texSubImage2D
      // leaves a retryable state.
      state.texture = null;
      state.allocatedWidth = 0;
      state.allocatedHeight = 0;
      state.uploadedVersion = undefined;
      state.uploadedData = null;
      state.uploadedWidth = 0;
      state.uploadedHeight = 0;
      state.uploadedWordsCopy = null;
      const created = gl.createTexture();
      state.texture = created;
      gl.bindTexture(gl.TEXTURE_2D, created);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, allocW, allocH);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      state.allocatedWidth = allocW;
      state.allocatedHeight = allocH;
    } else if (borrowed.prevBinding !== state.texture) {
      // Already bound on the borrowed unit: refresh in place without a
      // redundant bindTexture.
      gl.bindTexture(gl.TEXTURE_2D, state.texture);
    }

    if (needUpload) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, norm.width, norm.height, gl.RGBA, gl.FLOAT, norm.data);
      uploadBytes = norm.width * norm.height * 4 * FLOAT_BYTES;
      state.uploadedVersion = norm.version;
      state.uploadedData = norm.data;
      state.uploadedWidth = norm.width;
      state.uploadedHeight = norm.height;
      const uploadedWords = norm.width * norm.height * 4;
      if (uploadedWords > 0
        && norm.data instanceof Float32Array
        && norm.data.length >= uploadedWords) {
        const words = new Uint32Array(norm.data.buffer, norm.data.byteOffset, uploadedWords);
        if (state.uploadedWordsCopy instanceof Uint32Array && state.uploadedWordsCopy.length === uploadedWords) {
          state.uploadedWordsCopy.set(words);
        } else {
          state.uploadedWordsCopy = words.slice();
        }
      } else {
        state.uploadedWordsCopy = null;
      }
    }

    return {
      texture: state.texture,
      uploaded: needUpload,
      uploadBytes,
      width: norm.width,
      height: norm.height,
    };
  } finally {
    // M1312/M1415/M1462: restore the borrowed unit exactly (foreign binding
    // back, empty unit stays on the table, never rebinding a deleted handle),
    // restore ACTIVE_TEXTURE only when switched, and invalidate the draw-time
    // binding cache for this unit.
    releaseTableUnit(gl, borrowed, TEXTURE_UNIT_GRAD, state.texture, deletedTexture);
    restoreTableUnpackState(gl, unpackSaved);
  }
}

function isPlainObjectItem(item) {
  return item !== null && typeof item === 'object' && !ArrayBuffer.isView(item) && !Array.isArray(item);
}

// Read a normalized clip shape back out of a clip table descriptor/owner at
// `slot` (fail-closed: unknown/out-of-range slot returns null).
export function readClipShapeFromTable(table, slot) {
  if (!table || !Number.isInteger(slot) || slot < 0) return null;
  const norm = normalizeClipTableInput(table);
  if (!norm) return null;
  if (norm.owner && typeof norm.owner.shapeAt === 'function') {
    const shape = norm.owner.shapeAt(slot);
    if (shape) return shape;
  }
  if (!norm.isData || !norm.data) return null;
  if (slot >= norm.height) return null;
  const width = norm.width;
  const data = norm.data;
  const rowBase = slot * width * 4;
  if (rowBase + 4 > data.length) return null;
  const kind = Math.round(data[rowBase]);
  const fillRuleValue = Math.round(data[rowBase + 1]);
  const pointCount = Math.round(data[rowBase + 2]);
  if (kind === CLIP_SHAPE_KIND.POLYGON) {
    if (pointCount < 3) return null;
    const points = [];
    for (let i = 0; i < pointCount; i += 1) {
      const base = rowBase + (1 + i * 2) * 4;
      if (base + 1 >= data.length) return null;
      points.push([data[base], data[base + 1]]);
    }
    return {
      type: 'polygon',
      fillRule: fillRuleValue === CLIP_FILL_RULE.EVENODD ? 'evenodd' : 'nonzero',
      points,
    };
  }
  if (kind === CLIP_SHAPE_KIND.INSET) {
    if (rowBase + 16 > data.length) return null;
    return {
      type: 'inset',
      rect: [data[rowBase + 4], data[rowBase + 5], data[rowBase + 6], data[rowBase + 7]],
      round: {
        horizontal: [data[rowBase + 8], data[rowBase + 9], data[rowBase + 10], data[rowBase + 11]],
        vertical: [data[rowBase + 12], data[rowBase + 13], data[rowBase + 14], data[rowBase + 15]],
      },
    };
  }
  if (kind === CLIP_SHAPE_KIND.CIRCLE) {
    if (rowBase + 8 > data.length) return null;
    return {
      type: 'circle',
      center: [data[rowBase + 4], data[rowBase + 5]],
      radius: data[rowBase + 6],
    };
  }
  if (kind === CLIP_SHAPE_KIND.ELLIPSE) {
    if (rowBase + 8 > data.length) return null;
    return {
      type: 'ellipse',
      center: [data[rowBase + 4], data[rowBase + 5]],
      radiusX: data[rowBase + 6],
      radiusY: data[rowBase + 7],
    };
  }
  return null;
}

export class RenderBatcher {
  constructor(options = {}) {
    const initialCap = nextPowerOfTwo(Math.max(1, Math.floor(finiteOr(options.initialCapacity, 256))));
    this._capacityInstances = initialCap;
    this._data = new Float32Array(nextPowerOfTwo(initialCap * INSTANCE_STRIDE_FLOATS));
    this._batches = [];
    this._batchPool = [];
    this._meta = [];
    this._instanceCount = 0;
    this.gradientTable = new GradientTableBuilder(options.gradientTable || {});
    this.gradTableBuilder = this.gradientTable;
    this.clipTable = new ClipShapeTableBuilder(options.clipTable || {});
    this.clipTableBuilder = this.clipTable;
    this._gradTexStates = new WeakMap();
    this._clipTexStates = new WeakMap();
  }

  get instances() {
    return this._data;
  }

  get data() {
    return this._data;
  }

  // Normalized shape stored at `slot` (for stencil clip geometry / diagnostics).
  shapeAt(slot) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= this._shapes.length) return null;
    const shape = this._shapes[slot];
    if (!shape) return null;
    if (shape.type === 'polygon') {
      return { type: 'polygon', fillRule: shape.fillRule, points: shape.points.map((pt) => [pt[0], pt[1]]) };
    }
    if (shape.type === 'inset') {
      return {
        type: 'inset',
        rect: shape.rect.slice(),
        round: {
          horizontal: shape.round.horizontal.slice(),
          vertical: shape.round.vertical.slice(),
        },
      };
    }
    if (shape.type === 'circle') return { type: 'circle', center: shape.center.slice(), radius: shape.radius };
    return { type: 'ellipse', center: shape.center.slice(), radiusX: shape.radiusX, radiusY: shape.radiusY };
  }

  get capacityInstances() {
    return this._capacityInstances;
  }

  get capacity() {
    return this._capacityInstances;
  }

  get capacityFloats() {
    return this._data.length;
  }

  get instanceCount() {
    return this._instanceCount;
  }

  get count() {
    return this._instanceCount;
  }

  get batches() {
    return this._batches;
  }

  get drawCalls() {
    return this._batches.length;
  }

  get instanceBufferBytes() {
    return this._data.byteLength;
  }

  _ensureCapacity(neededInstances) {
    if (neededInstances <= this._capacityInstances) return;
    let nextCap = this._capacityInstances;
    while (nextCap < neededInstances) nextCap *= 2;
    const nextData = new Float32Array(nextPowerOfTwo(nextCap * INSTANCE_STRIDE_FLOATS));
    nextData.set(this._data);
    this._data = nextData;
    this._capacityInstances = nextCap;
  }

  reset() {
    this._instanceCount = 0;
    this._meta.length = 0;
    this._batches.length = 0;
    this.gradientTable.reset();
    this.clipTable.reset();
    return this;
  }

  begin() {
    return this.reset();
  }

  beginFrame() {
    return this.reset();
  }

  push(item, meta) {
    // M700/M741: text-shadow (GLYPH) and box-shadow (BOX) copies are
    // written before the fill instance; the returned index is the fill
    // instance index. M996 per-side border strips paint AFTER the fill
    // ([fill, ...strips]), so skip strip roles when updating fillIndex.
    // M37: the expanded list from the capacity pass is written directly, so
    // expandShadowSpecs runs once per pushed spec instead of twice.
    const start = this._instanceCount;
    const expanded = expandShadowSpecs(item);
    this._ensureCapacity(start + expanded.length);
    const data = this._data;
    const gradBuilder = this.gradientTable;
    const clipBuilder = this.clipTable;
    let fillIndex = start;
    let index = start;
    for (let i = 0; i < expanded.length; i += 1) {
      const written = expanded[i];
      writeRenderInstance(data, index, written, gradBuilder, clipBuilder);
      this._meta.push(meta !== undefined ? meta : (isPlainObjectItem(written) ? written : undefined));
      if (!written || typeof written !== 'object' || written.role !== 'per-side-border') fillIndex = index;
      index += 1;
    }
    this._instanceCount = index;
    return fillIndex;
  }

  batch(input, countOrOptions, maybeOptions) {
    let options = {};
    let count;
    if (typeof countOrOptions === 'number') {
      count = countOrOptions;
      options = maybeOptions || {};
    } else {
      options = countOrOptions || {};
      count = options.count;
    }

    this.reset();

    if (ArrayBuffer.isView(input)) {
      const floats = input instanceof Float32Array
        ? input
        : new Float32Array(input.buffer, input.byteOffset, input.length);
      const offsetInstances = Math.max(0, Math.floor(finiteOr(options.offset, 0)));
      const available = Math.max(0, Math.floor(floats.length / INSTANCE_STRIDE_FLOATS) - offsetInstances);
      const n = count === undefined ? available : count;
      if (!Number.isInteger(n) || n < 0 || n > available) {
        throw new RangeError(`RenderBatcher.batch: invalid count ${String(n)} (available ${available})`);
      }
      this._ensureCapacity(n);
      const srcStart = offsetInstances * INSTANCE_STRIDE_FLOATS;
      const totalFloats = n * INSTANCE_STRIDE_FLOATS;
      this._data.set(floats.subarray(srcStart, srcStart + totalFloats), 0);
      this._instanceCount = n;
      return this._finishBatch(options);
    }

    if (input == null) {
      return this._finishBatch(options);
    }

    if (typeof input === 'object' && !Array.isArray(input) && input.instances && !input.aPosSize && !input.fields) {
      const nestedOptions = { ...input, ...options };
      delete nestedOptions.instances;
      const nestedCount = input.count !== undefined ? input.count : count;
      if (nestedCount !== undefined) return this.batch(input.instances, nestedCount, nestedOptions);
      return this.batch(input.instances, nestedOptions);
    }

    if (typeof input.length === 'number' && typeof input !== 'string') {
      const n = count === undefined ? input.length : count;
      if (!Number.isInteger(n) || n < 0 || n > input.length) {
        throw new RangeError(`RenderBatcher.batch: invalid item count ${String(n)}`);
      }
      for (let i = 0; i < n; i += 1) {
        this.push(input[i], options.meta ? options.meta[i] : undefined);
      }
      return this._finishBatch(options);
    }

    this.push(input, options.meta ? options.meta[0] : undefined);
    return this._finishBatch(options);
  }

  build(options = {}) {
    return this._finishBatch(options);
  }

  _finishBatch(options) {
    // M1294: a caller-provided meta array is indexed per input spec; when
    // expansion wrote more instances than specs, push() already aligned
    // this._meta per instance (each copy inherits its spec's meta), so
    // the raw caller array must not be read as per-instance meta.
    const meta = this._instanceCount > 0 && this._meta.length >= this._instanceCount
      ? this._meta
      : (options.meta || undefined);
    const batchOptions = { ...options, meta };
    computeBatchesInto(this._data, this._instanceCount, batchOptions, this._batches, this._batchPool);
    const gradTable = options.gradTable !== undefined
      ? options.gradTable
      : this.gradientTable.build();
    const clipTable = options.clipTable !== undefined
      ? options.clipTable
      : this.clipTable.build();
    return {
      instances: this._data,
      count: this._instanceCount,
      instanceCount: this._instanceCount,
      batches: this._batches,
      batchesInfo: this._batches,
      drawCalls: this._batches.length,
      gradTable,
      clipTable,
      capacityInstances: this._capacityInstances,
      instanceBufferBytes: this._data.byteLength,
    };
  }

  uploadGradTable(gl, table) {
    if (!gl || typeof gl.createTexture !== 'function') {
      throw new TypeError('RenderBatcher.uploadGradTable: a WebGL2 context or mock gl is required');
    }
    let state = this._gradTexStates.get(gl);
    if (!state) {
      state = {};
      this._gradTexStates.set(gl, state);
    }
    const result = ensureGradientTableGLTexture(gl, table !== undefined ? table : this.gradientTable.build(), state);
    return result.texture;
  }

  uploadClipTable(gl, table) {
    if (!gl || typeof gl.createTexture !== 'function') {
      throw new TypeError('RenderBatcher.uploadClipTable: a WebGL2 context or mock gl is required');
    }
    let state = this._clipTexStates.get(gl);
    if (!state) {
      state = {};
      this._clipTexStates.set(gl, state);
    }
    const result = ensureClipTableGLTexture(gl, table !== undefined ? table : this.clipTable.build(), state);
    return result.texture;
  }
}

// M873 native form-control primitives (M836 G16/G23). One `formControl`
// declaration expands to pure BOX+FORM_CONTROL instances that the shader
// (shaders.mjs bit10 branch) paints without textures:
//
// - range: a track instance (mode 0, full control rect: base color in
//   aColor, accent color in aBorderColor so the left `fraction` segment
//   paints accent) followed by a thumb instance (mode 1, pill/circle:
//   thumb rect centred at x + fraction*w, clamped inside; fill in aColor,
//   border ring in aBorderColor with width aExtra.w; corner radius makes
//   it a pill or, for square rects, a circle).
// - checkbox: one mode-2 instance (box: base color in aColor, check /
//   indeterminate bar in aBorderColor). When checked and an accent color
//   is declared, the box base is the accent color (CSS `accent-color`
//   paints the native control itself) and the mark stays aBorderColor
//   (defaulting to white when accent paints the box); unchecked keeps
//   the declared base color.
// - radio: one mode-3 instance (circle: base in aColor, centre dot in
//   aBorderColor scaled by dotScale). Checked paints only the dot, so a
//   transparent mark color means checked looks identical to unchecked.
//
// Accepted declaration shapes (`formControl` object, a tuple
// `[mode, slot1, slot2, slot3]`, or flat spec aliases `accentColor` /
// `formControlKind` / `formFraction` / `checked` / `indeterminate` /
// `disabled`): colors go through parseColor (`accent-color: auto` /
// missing / unparseable degrades to a transparent accent, never throws);
// fractions and dotScale clamp01; booleans read truthy only for `true`
// (checked/indeterminate) per the tuple/spread contract. `disabled`
// suppresses accent painting: track accent and the checkbox accent base
// become transparent, leaving base color only (thumb/radio dot keep
// their declared colors, matching native disabled chrome that still
// shows thumb/dot shapes). Never throws (hostile getters -> identity).
export function normalizeFormControlSpec(raw, specFallback) {
  try {
    if (raw === null || raw === undefined) return { valid: false, present: false };
    let box = null;
    let declared = false;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 1) return { valid: false, present: false };
      declared = true;
      box = {
        mode: raw[0],
        slot1: raw.length > 1 ? raw[1] : undefined,
        slot2: raw.length > 2 ? raw[2] : undefined,
        slot3: raw.length > 3 ? raw[3] : undefined,
      };
    } else if (typeof raw === 'object') {
      declared = true;
      box = raw;
    } else if (typeof raw === 'string') {
      declared = true;
      box = { kind: raw.trim().toLowerCase() };
    } else {
      return { valid: false, present: false };
    }
    const read = (keys) => {
      for (const k of keys) {
        try { if (box[k] !== undefined) return box[k]; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* next key */ }
      }
      return undefined;
    };
    const fb = (keys) => {
      if (!specFallback || typeof specFallback !== 'object') return undefined;
      for (const k of keys) {
        try { if (specFallback[k] !== undefined) return specFallback[k]; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* next key */ }
      }
      return undefined;
    };
    let modeRaw = read(['mode']);
    let kindRaw = read(['kind', 'type', 'controlKind', 'formControlKind']);
    if (modeRaw === undefined) {
      const fbMode = fb(['formControlMode']);
      if (fbMode !== undefined) modeRaw = fbMode;
    }
    if (kindRaw === undefined) {
      const fbKind = fb(['formControlKind', 'controlKind', 'inputType', 'type']);
      if (fbKind !== undefined) kindRaw = fbKind;
    }
    let mode = null;
    let kindName = null;
    if (modeRaw !== undefined) {
      const mn = Number(modeRaw);
      if (Number.isFinite(mn) && (Math.round(mn) === 0 || Math.round(mn) === 1 || Math.round(mn) === 2 || Math.round(mn) === 3)) {
        mode = Math.round(mn);
        kindName = mode === 0 || mode === 1 ? 'range' : (mode === 2 ? 'checkbox' : 'radio');
      }
    }
    if (mode === null) {
      const ks = kindRaw === undefined ? '' : String(kindRaw).trim().toLowerCase();
      if (ks === 'range' || ks === 'range-track' || ks === 'track' || ks === 'slider') {
        mode = FORM_CONTROL_MODE.RANGE_TRACK;
        kindName = 'range';
      } else if (ks === 'range-thumb' || ks === 'thumb') {
        mode = FORM_CONTROL_MODE.RANGE_THUMB;
        kindName = 'range';
      } else if (ks === 'checkbox' || ks === 'check') {
        mode = FORM_CONTROL_MODE.CHECKBOX;
        kindName = 'checkbox';
      } else if (ks === 'radio') {
        mode = FORM_CONTROL_MODE.RADIO;
        kindName = 'radio';
      } else if (modeRaw === undefined && specFallback && specFallback.role === 'form-control') {
        return { valid: false, present: declared };
      }
    }
    if (mode === null) return { valid: false, present: declared };
    const truthy = (v) => v === true || v === 1 || v === 'true';
    const checkedRaw = read(['checked', 'slot1', 'fraction']);
    const checked = truthy(checkedRaw !== undefined ? checkedRaw : fb(['checked']));
    const slot1Raw = read(['slot1', 'fraction', 'value']);
    const fraction = clamp01(finiteOr(slot1Raw !== undefined ? slot1Raw : fb(['formFraction', 'fraction']), 0));
    const indetRaw = read(['indeterminate', 'slot2']);
    const indeterminate = truthy(indetRaw !== undefined ? indetRaw : fb(['indeterminate']));
    const dotRaw = read(['dotScale', 'slot2']);
    const dotScale = clamp01(finiteOr(dotRaw !== undefined ? dotRaw : fb(['dotScale']), 0.5));
    const borderRaw = read(['borderWidth', 'slot3', 'thumbBorderWidth']);
    const borderWidth = Math.min(MAX_FORM_CONTROL_BORDER_PX, Math.max(0, finiteOr(borderRaw !== undefined ? borderRaw : fb(['formBorderWidth', 'thumbBorderWidth', 'borderWidth']), 0)));
    const disabledRaw = read(['disabled']);
    const disabled = truthy(disabledRaw !== undefined ? disabledRaw : fb(['disabled']));
    const resolveColor = (rawVal, fallbackVal) => {
      const v = rawVal !== undefined ? rawVal : fallbackVal;
      if (v === undefined || v === null) return null;
      if (typeof v === 'string' && v.trim().toLowerCase() === 'auto') return null;
      try {
        const c = parseColor(v);
        return c[3] > 0 ? c : null;
      } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return null; }
    };
    const accentRaw = read(['accentColor', 'accent', 'color']);
    const accent = resolveColor(accentRaw, fb(['accentColor']));
    const baseRaw = read(['trackColor', 'baseColor', 'backgroundColor', 'background']);
    const base = resolveColor(baseRaw, fb(['trackColor', 'baseColor']));
    const markRaw = read(['markColor', 'borderColor', 'thumbBorderColor', 'checkColor', 'dotColor']);
    const mark = resolveColor(markRaw, fb(['markColor', 'borderColor', 'thumbBorderColor']));
    const dot = resolveColor(read(['dotColor']), fb(['dotColor']));
    const thumbRaw = read(['thumbColor', 'thumbFillColor']);
    const thumbFill = resolveColor(thumbRaw, fb(['thumbColor', 'thumbFillColor']));
    const thumbRectRaw = read(['thumbRect', 'thumb']);
    let thumbRect = null;
    if (thumbRectRaw && typeof thumbRectRaw === 'object' && typeof thumbRectRaw.length === 'number' && thumbRectRaw.length >= 4) {
      const tr = [Number(thumbRectRaw[0]), Number(thumbRectRaw[1]), Number(thumbRectRaw[2]), Number(thumbRectRaw[3])];
      if (tr.every(Number.isFinite) && tr[2] > 0 && tr[3] > 0) thumbRect = tr;
    } else if (thumbRectRaw && typeof thumbRectRaw === 'object') {
      const tr = [
        Number(thumbRectRaw.x),
        Number(thumbRectRaw.y),
        Number(thumbRectRaw.w !== undefined ? thumbRectRaw.w : thumbRectRaw.width),
        Number(thumbRectRaw.h !== undefined ? thumbRectRaw.h : thumbRectRaw.height),
      ];
      if (tr.every(Number.isFinite) && tr[2] > 0 && tr[3] > 0) thumbRect = tr;
    }
    const radiusRaw = read(['radius', 'thumbRadius']);
    const norm = {
      valid: true,
      present: true,
      kind: kindName,
      mode,
      fraction,
      checked,
      indeterminate,
      dotScale,
      borderWidth,
      disabled,
      accentColor: accent,
      baseColor: base,
      markColor: mark,
      dotColor: dot || mark,
      thumbColor: thumbFill,
      thumbRect,
      thumbRadius: radiusRaw !== undefined ? finiteOr(radiusRaw, NaN) : NaN,
    };
    return norm;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return { valid: false, present: false };
  }
}

function formControlSlotsOf(norm) {
  if (norm.mode === FORM_CONTROL_MODE.RANGE_THUMB) return [1, 0, 0, norm.borderWidth];
  if (norm.mode === FORM_CONTROL_MODE.CHECKBOX) {
    return [2, norm.checked && !norm.disabled ? 1 : 0, norm.indeterminate && !norm.disabled ? 1 : 0, 0];
  }
  if (norm.mode === FORM_CONTROL_MODE.RADIO) {
    return [3, norm.checked && !norm.disabled ? 1 : 0, norm.dotScale, 0];
  }
  return [0, norm.fraction, 0, 0];
}

function stripFormControlFromCopy(spec) {
  return stripFormControlDeclaration(spec);
}

function stripFormControlDeclaration(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return spec;
  try {
    const copy = { ...spec };
    delete copy.formControl;
    delete copy.formControls;
    delete copy.accentColor;
    delete copy.formControlKind;
    delete copy.formFraction;
    delete copy.formBorderWidth;
    if (copy.fields && typeof copy.fields === 'object' && !Array.isArray(copy.fields) && !ArrayBuffer.isView(copy.fields)) {
      const fieldsCopy = { ...copy.fields };
      delete fieldsCopy.formControl;
      delete fieldsCopy.formControls;
      delete fieldsCopy.accentColor;
      delete fieldsCopy.formControlKind;
      delete fieldsCopy.formFraction;
      delete fieldsCopy.formBorderWidth;
      copy.fields = fieldsCopy;
    }
    return copy;
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    return spec;
  }
}

export function expandFormControlSpecs(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || ArrayBuffer.isView(spec)) return [spec];
  let inner = null;
  try {
    inner = spec.fields && typeof spec.fields === 'object' ? spec.fields : null;
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; inner = null; }
  // M51: no formControl declaration/alias carrier -> identity element.
  try {
    if (!hasAnyCarrierKey(spec, inner, FORM_CONTROL_KEYS)) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* hostile `in` trap: full path */ }
  const pickOuter = (key) => {
    try {
      if (spec != null && ownProperty.call(spec, key) && spec[key] !== undefined) return spec[key];
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* fall through */ }
    return undefined;
  };
  const pick = (key) => {
    const outer = pickOuter(key);
    if (outer !== undefined) return outer;
    try {
      if (inner && ownProperty.call(inner, key) && inner[key] !== undefined) return inner[key];
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* ignore */ }
    return undefined;
  };
  let kindRaw = pick('kind');
  if (kindRaw === undefined) {
    const params = pick('aParams');
    kindRaw = params ? params[0] : undefined;
  }
  const rkind = kindRaw !== undefined ? Math.round(finiteOr(kindRaw, RENDER_KIND.BOX)) : RENDER_KIND.BOX;
  if (rkind !== RENDER_KIND.BOX && rkind !== 0
    && rkind !== RENDER_KIND.LINEAR_GRAD && rkind !== RENDER_KIND.RADIAL_GRAD) return [spec];
  try {
    if (pick('role') === 'form-control') return [spec];
    let flagsRaw = pick('flags');
    if (flagsRaw === undefined) {
      const params = pick('aParams');
      flagsRaw = params ? finiteOr(params[3], 0) : 0;
    }
    if (typeof flagsRaw === 'number' && Number.isFinite(flagsRaw)
      && (Math.round(flagsRaw) & INSTANCE_FLAGS.FORM_CONTROL) !== 0) return [spec];
  } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return [spec]; }
  let norm = null;
  try {
    const declOuter = pickOuter('formControl');
    let declInner = undefined;
    if (inner && typeof inner === 'object') {
      try { declInner = inner.formControl; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; declInner = undefined; }
    }
    const decl = declOuter !== undefined ? declOuter : declInner;
    // M37: without a `formControl` declaration only the flat fallback
    // aliases can trigger control expansion — probe them before building
    // the 18-field fallbackBase so plain BOX specs skip that work.
    if (decl === undefined || decl === null) {
      const trigger = pick('accentColor') !== undefined
        || pick('formControlKind') !== undefined
        || pick('formFraction') !== undefined
        || pick('checked') !== undefined
        || pick('indeterminate') !== undefined;
      if (!trigger) return [spec];
    }
    const fallbackBase = {
      role: pick('role'),
      accentColor: pick('accentColor'),
      formControlKind: pick('formControlKind'),
      formFraction: pick('formFraction'),
      fraction: pick('fraction'),
      checked: pick('checked'),
      indeterminate: pick('indeterminate'),
      dotScale: pick('dotScale'),
      disabled: pick('disabled'),
      trackColor: pick('trackColor'),
      baseColor: pick('baseColor'),
      markColor: pick('markColor'),
      borderColor: pick('borderColor'),
      thumbColor: pick('thumbColor'),
      thumbBorderColor: pick('thumbBorderColor'),
      dotColor: pick('dotColor'),
      formBorderWidth: pick('formBorderWidth'),
      thumbBorderWidth: pick('thumbBorderWidth'),
      borderWidth: pick('borderWidth'),
    };
    if (decl !== undefined && decl !== null) {
      norm = normalizeFormControlSpec(decl, fallbackBase);
    } else if (fallbackBase.accentColor !== undefined || fallbackBase.formControlKind !== undefined
      || fallbackBase.formFraction !== undefined || fallbackBase.checked !== undefined
      || fallbackBase.indeterminate !== undefined) {
      norm = normalizeFormControlSpec({}, fallbackBase);
    }
  } catch (_e) {
    if (_e instanceof ValueCoreAdapterError) throw _e;
    norm = null;
  }
  if (!norm || !norm.valid) return [spec];
  const rectRaw = pick('rect') !== undefined ? pick('rect') : pick('aPosSize');
  let rect = null;
  if (rectRaw && typeof rectRaw.length === 'number' && rectRaw.length >= 4) {
    rect = [Number(rectRaw[0]), Number(rectRaw[1]), Number(rectRaw[2]), Number(rectRaw[3])];
  } else if (rectRaw && typeof rectRaw === 'object') {
    rect = [
      Number(rectRaw.x),
      Number(rectRaw.y),
      Number(rectRaw.w !== undefined ? rectRaw.w : rectRaw.width),
      Number(rectRaw.h !== undefined ? rectRaw.h : rectRaw.height),
    ];
  } else {
    rect = [
      finiteOr(pick('x'), 0), finiteOr(pick('y'), 0),
      finiteOr(pick('w') !== undefined ? pick('w') : pick('width'), 0),
      finiteOr(pick('h') !== undefined ? pick('h') : pick('height'), 0),
    ];
  }
  if (!rect.every(Number.isFinite) || !(rect[2] > 0) || !(rect[3] > 0)) return [spec];
  const specColorRaw = pick('color') !== undefined ? pick('color') : pick('aColor');
  let specColor = null;
  try { specColor = specColorRaw !== undefined ? parseColor(specColorRaw) : null; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; specColor = null; }
  const baseColor = norm.baseColor || specColor || [1, 1, 1, 1];
  const opacityRaw = pick('opacity');
  const opacityFactor = opacityRaw !== undefined ? clamp01(finiteOr(opacityRaw, 1)) : 1;
  const withOpacity = (c) => (c ? [c[0], c[1], c[2], c[3] * opacityFactor] : null);
  const makeCopy = (slots, fillColor, strokeColor, copyRect, copyRadius, copyRadiusY) => {
    let copy = null;
    try { copy = stripFormControlDeclaration(spec); } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return null; }
    if (!copy || typeof copy !== 'object') return null;
    try { copy = { ...copy }; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; return null; }
    delete copy.shadow;
    delete copy.boxShadow;
    delete copy.boxShadows;
    delete copy.textShadow;
    delete copy.textShadows;
    delete copy.textStroke;
    delete copy.strokeWidth;
    delete copy.strokeColor;
    delete copy.sdfRadiusPx;
    delete copy.outline;
    delete copy.outlines;
    delete copy.outlineWidth;
    delete copy.outlineColor;
    delete copy.outlineOffset;
    delete copy.outlineStyle;
    delete copy.gradient;
    delete copy.stops;
    delete copy.repeating;
    if (copy.fields && typeof copy.fields === 'object' && !Array.isArray(copy.fields) && !ArrayBuffer.isView(copy.fields)) {
      let fieldsCopy = null;
      try { fieldsCopy = { ...copy.fields }; } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; fieldsCopy = null; }
      if (fieldsCopy && typeof fieldsCopy === 'object') {
        delete fieldsCopy.shadow;
        delete fieldsCopy.boxShadow;
        delete fieldsCopy.boxShadows;
        delete fieldsCopy.textShadow;
        delete fieldsCopy.textShadows;
        delete fieldsCopy.textStroke;
        delete fieldsCopy.strokeWidth;
        delete fieldsCopy.strokeColor;
        delete fieldsCopy.sdfRadiusPx;
        delete fieldsCopy.outline;
        delete fieldsCopy.outlines;
        delete fieldsCopy.outlineWidth;
        delete fieldsCopy.outlineColor;
        delete fieldsCopy.outlineOffset;
        delete fieldsCopy.outlineStyle;
        delete fieldsCopy.gradient;
        delete fieldsCopy.stops;
        delete fieldsCopy.repeating;
        if (fieldsCopy.flags !== undefined) {
          fieldsCopy.flags = sanitizeInstanceFlags(fieldsCopy.flags) | INSTANCE_FLAGS.FORM_CONTROL;
        }
        if (Array.isArray(fieldsCopy.aParams) || ArrayBuffer.isView(fieldsCopy.aParams)) {
          const p = Array.from(fieldsCopy.aParams);
          if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) | INSTANCE_FLAGS.FORM_CONTROL;
          fieldsCopy.aParams = p;
        }
        if (fieldsCopy.aExtra !== undefined) fieldsCopy.aExtra = slots.slice();
        if (fieldsCopy.extra !== undefined) fieldsCopy.extra = slots.slice();
        if (fieldsCopy.rect !== undefined) fieldsCopy.rect = copyRect.slice();
        if (fieldsCopy.aPosSize !== undefined) fieldsCopy.aPosSize = copyRect.slice();
        if (fieldsCopy.radius !== undefined) delete fieldsCopy.radius;
        if (fieldsCopy.radii !== undefined) delete fieldsCopy.radii;
        if (fieldsCopy.aRadius !== undefined) delete fieldsCopy.aRadius;
        if (fieldsCopy.radiusY !== undefined) delete fieldsCopy.radiusY;
        if (fieldsCopy.radiiY !== undefined) delete fieldsCopy.radiiY;
        if (fieldsCopy.aRadiusY !== undefined) delete fieldsCopy.aRadiusY;
        if (fieldsCopy.borderWidth !== undefined) fieldsCopy.borderWidth = 0;
        if (fieldsCopy.border !== undefined) delete fieldsCopy.border;
        if (fieldsCopy.aColor !== undefined) delete fieldsCopy.aColor;
        if (fieldsCopy.color !== undefined) delete fieldsCopy.color;
        if (fieldsCopy.borderColor !== undefined) delete fieldsCopy.borderColor;
        if (fieldsCopy.aBorderColor !== undefined) delete fieldsCopy.aBorderColor;
        if (fieldsCopy.role !== undefined) delete fieldsCopy.role;
        copy.fields = fieldsCopy;
      }
    }
    if (copy.role !== undefined) delete copy.role;
    if (copy.flags !== undefined) {
      copy.flags = sanitizeInstanceFlags(copy.flags) | INSTANCE_FLAGS.FORM_CONTROL;
    }
    if (Array.isArray(copy.aParams) || ArrayBuffer.isView(copy.aParams)) {
      const p = Array.from(copy.aParams);
      if (p.length > 3) p[3] = sanitizeInstanceFlags(p[3]) | INSTANCE_FLAGS.FORM_CONTROL;
      copy.aParams = p;
    }
    copy.kind = RENDER_KIND.BOX;
    copy.extra = slots.slice();
    copy.aExtra = slots.slice();
    copy.color = fillColor.slice();
    if (copy.aColor !== undefined) copy.aColor = copy.color;
    copy.borderColor = strokeColor ? strokeColor.slice() : [0, 0, 0, 0];
    if (copy.aBorderColor !== undefined) copy.aBorderColor = copy.borderColor;
    copy.borderWidth = 0;
    if (copy.border !== undefined) delete copy.border;
    copy.rect = copyRect.slice();
    if (copy.aPosSize !== undefined) copy.aPosSize = copyRect.slice();
    copy.radius = copyRadius.slice();
    delete copy.aRadius;
    delete copy.aRadiusY;
    if (copyRadiusY && !(copyRadiusY[0] === copyRadius[0] && copyRadiusY[1] === copyRadius[1]
      && copyRadiusY[2] === copyRadius[2] && copyRadiusY[3] === copyRadius[3])) {
      copy.radiusY = copyRadiusY.slice();
    } else {
      delete copy.radiusY;
    }
    copy.role = 'form-control';
    return copy;
  };
  const elementRadius = () => {
    const rRaw = pick('radius') !== undefined ? pick('radius') : pick('aRadius');
    if (rRaw === undefined) return [0, 0, 0, 0];
    try {
      if (Array.isArray(rRaw) || ArrayBuffer.isView(rRaw)) {
        if (rRaw.length === 1) {
          const v = Math.max(0, finiteOr(rRaw[0], 0));
          return [v, v, v, v];
        }
        if (rRaw.length === 2) {
          const a = Math.max(0, finiteOr(rRaw[0], 0));
          const b = Math.max(0, finiteOr(rRaw[1], a));
          return [a, b, a, b];
        }
        return [
          Math.max(0, finiteOr(rRaw[0], 0)), Math.max(0, finiteOr(rRaw[1], 0)),
          Math.max(0, finiteOr(rRaw[2], 0)), Math.max(0, finiteOr(rRaw[3], 0)),
        ];
      }
      if (typeof rRaw === 'number') {
        const v = Math.max(0, finiteOr(rRaw, 0));
        return [v, v, v, v];
      }
      if (rRaw && typeof rRaw === 'object') {
        return [
          Math.max(0, finiteOr(rRaw.tl, 0)), Math.max(0, finiteOr(rRaw.tr, 0)),
          Math.max(0, finiteOr(rRaw.br, 0)), Math.max(0, finiteOr(rRaw.bl, 0)),
        ];
      }
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* degrade below */ }
    return [0, 0, 0, 0];
  };
  const elementRadiusY = () => {
    const rRaw = pick('radiusY') !== undefined ? pick('radiusY')
      : (pick('aRadiusY') !== undefined ? pick('aRadiusY') : pick('radiiY'));
    if (rRaw === undefined || rRaw === null) return null;
    try {
      if (Array.isArray(rRaw) || ArrayBuffer.isView(rRaw)) {
        if (rRaw.length >= 8) {
          return [1, 3, 5, 7].map((i) => Math.max(0, finiteOr(rRaw[i], 0)));
        }
        if (rRaw.length === 1) {
          const v = Math.max(0, finiteOr(rRaw[0], 0));
          return [v, v, v, v];
        }
        if (rRaw.length === 2) {
          const a = Math.max(0, finiteOr(rRaw[0], 0));
          const b = Math.max(0, finiteOr(rRaw[1], a));
          return [a, b, a, b];
        }
        return [
          Math.max(0, finiteOr(rRaw[0], 0)), Math.max(0, finiteOr(rRaw[1], 0)),
          Math.max(0, finiteOr(rRaw[2], 0)), Math.max(0, finiteOr(rRaw[3], 0)),
        ];
      }
      if (typeof rRaw === 'number') {
        const v = Math.max(0, finiteOr(rRaw, 0));
        return [v, v, v, v];
      }
      if (rRaw && typeof rRaw === 'object') {
        return [
          Math.max(0, finiteOr(rRaw.tl, 0)), Math.max(0, finiteOr(rRaw.tr, 0)),
          Math.max(0, finiteOr(rRaw.br, 0)), Math.max(0, finiteOr(rRaw.bl, 0)),
        ];
      }
    } catch (_e) { if (_e instanceof ValueCoreAdapterError) throw _e; /* degrade below */ }
    return null;
  };
  const radius = elementRadius();
  const radiusY = elementRadiusY() || radius.slice();
  const out = [];
  // Guard: a declaration whose `kind` string leaked onto the spec's own
  // `kind` field (some callers write {kind:'range', formControl:{...}})
  // must not be mistaken for a numeric RENDER_KIND above; the rkind gate
  // already rounded it to BOX, so expansion proceeds on BOX.
  // Range always expands to track + thumb: a track-mode declaration
  // still needs its thumb (native range paints both), and a thumb-mode
  // declaration still needs its track beneath.
  if (norm.kind === 'range') {
    {
      const trackAccent = norm.disabled ? [0, 0, 0, 0] : (norm.accentColor || [0, 0, 0, 0]);
      const trackSlots = [0, norm.fraction, 0, 0];
      const track = makeCopy(trackSlots, withOpacity(baseColor), withOpacity(trackAccent), rect, radius, radiusY);
      if (track) out.push(track);
    }
    {
      let thumbRect = norm.thumbRect ? norm.thumbRect.slice() : null;
      if (!thumbRect) {
        const tw = Math.max(1, Math.min(rect[2], rect[3]));
        const th = tw;
        const cx = rect[0] + norm.fraction * rect[2];
        const clampedCx = Math.max(rect[0] + tw / 2, Math.min(rect[0] + rect[2] - tw / 2, cx));
        thumbRect = [clampedCx - tw / 2, rect[1] + (rect[3] - th) / 2, tw, th];
      }
      const thumbFill = norm.thumbColor || specColor || [1, 1, 1, 1];
      const thumbBorder = norm.markColor || norm.accentColor || [0, 0, 0, 0];
      let thumbRadius;
      if (Number.isFinite(norm.thumbRadius) && norm.thumbRadius > 0) {
        const rv = Math.max(0, norm.thumbRadius);
        thumbRadius = [rv, rv, rv, rv];
      } else {
        const rv = Math.min(thumbRect[2], thumbRect[3]) / 2;
        thumbRadius = [rv, rv, rv, rv];
      }
      const thumb = makeCopy([1, 0, 0, norm.borderWidth], withOpacity(thumbFill), withOpacity(thumbBorder), thumbRect, thumbRadius, thumbRadius);
      if (thumb) out.push(thumb);
    }
    if (out.length) return out;
    return [spec];
  }
  if (norm.kind === 'checkbox') {
    const checkedPaint = norm.checked && !norm.disabled;
    const accentOn = checkedPaint && norm.accentColor;
    const fill = accentOn ? norm.accentColor : baseColor;
    const mark = norm.markColor || (accentOn ? [1, 1, 1, 1] : [0, 0, 0, 0]);
    const copy = makeCopy(formControlSlotsOf(norm), withOpacity(fill), withOpacity(mark), rect, radius, radiusY);
    return copy ? [copy] : [spec];
  }
  if (norm.kind === 'radio') {
    const mark = norm.dotColor || norm.markColor || norm.accentColor || [0, 0, 0, 0];
    const copy = makeCopy(formControlSlotsOf(norm), withOpacity(baseColor), withOpacity(mark), rect, radius, radiusY);
    return copy ? [copy] : [spec];
  }
  return [spec];
}

export function writeInstanceWithFormControl(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  return writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder);
}

// M923 R2 (rev-m923-rc07 P2-2): write one GLYPH spec plus its explicit
// stroke-before-fill pair (see expandGlyphStrokeSpecs). Specs without a
// paintable stroke (or already hollow) write exactly one instance,
// byte-identical to writeRenderInstance. Routes through the combined
// expansion: specs carrying text-shadow layers emit shadow taps before the
// single combined stroke+fill tail (M1397), while stroke-only visible-fill
// specs keep the expandGlyphStrokeSpecs [hollow stroke copy, fill] pair.
export function writeInstanceWithTextStroke(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder) {
  return writeInstanceWithTextShadow(target, instanceIndex, spec, gradientTableBuilder, onSpecWritten, clipTableBuilder);
}
