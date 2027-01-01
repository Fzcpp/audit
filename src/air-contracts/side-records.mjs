/**
 * 旁路侧表 shape 契约（text-stroke / animation / transition / transform-origin / grid）。
 *
 * StyleRecord 的 80 word / 320B 是冻结 ABI（STYLE_STRIDE_U32 由
 * test/air-contracts/contracts.test.mjs 与多份 air-style 测试锁死），没有
 * transform-origin、text-stroke、animation 或 grid 槽位。这些语义长期以旁路
 * 记录传递，字段集、默认值与格式此前只写在生产方（air-style）与消费方
 * （air-runtime / air-layout / air-input / air-assembly）各自的注释里，生产方之间
 * 也没有共享校验。本契约把已在用的旁路 shape 钉成可机检的字段集与默认值；校验
 * 函数只读不写、不做拷贝，返回结构化 `{ ok, errors }` 而非抛错（与
 * diagnostics-contract 的 validateDiagnosticsSnapshot 同型）；未知附加字段不
 * 报错，仅当 `options.strict === true` 时才报错。
 *
 * 各 shape 与真实生产方的对应关系（本契约不改这些模块，只描述其现行输出）：
 * - textStroke：air-style resolver 的 buildTextStroke 产物，经
 *   StyleResolver#getBoxExtras 暴露为 BoxExtras.textStroke（仅在声明或继承
 *   生效时出现），经 normalizeBoxExtras/textStroke 消费者（M625）以数组色形
 *   下发；颜色 fallback 为元素自身颜色。
 * - animation / transition（BoxExtras 字段）：resolver getBoxExtras 交付
 *   shorthand+longhand 级联后的序列化字符串或 null（M628）；air-runtime
 *   normalizeBoxExtras 只保留 `typeof === 'string'` 的值（对象一律归一化为
 *   null）。本契约在 BoxExtras 中只接受「字符串或 null」，与生产/消费两端一致。
 * - backgroundLayers（BoxExtras 字段）：air-runtime normalizeBoxExtras 恒发
 *   归一化后的图层数组或 null（resolver getBoxExtras 本身不发该字段，图层经
 *   getBackgroundLayers/侧表单独交付）。M724 起按图层形校验：只接受数组
 *   或 null；每层须为普通对象且 `type` 为字符串（'gradient' | 'url' |
 *   'conic-gradient' 适配标记 | 其它运行时不支持标记），gradient 层须带
 *   普通对象 `gradient` 且其 kind 载体（type/kind/gradientType）至多一个
 *   读得出非空字符串——多个可读载体彼此冲突时（含与 type 冲突的 conic）
 *   整条记录判红，堵住「conic 藏在次级载体后被归一为 linear 绘制」的
 *   形状绕行；url 层须带非空字符串 `url`。conic 元数据本身合法（resolver
 *   正常产出，只是不可绘制），paint 安全由 air-assembly 适配层负责。
 * - fontStyle（BoxExtras 字段）：resolver getBoxExtras 恒发（非 null 记录内
 *   始终存在）parseFontStyle 的规范输出 'normal' | 'italic' | 'oblique'
 *   （`oblique <angle>` 归一化为 'oblique'，默认 'normal'，可继承）。
 *   本契约按 FONT_STYLE_KEYWORDS 枚举校验（M620 补齐，此前漏声明导致真实
 *   resolver 输出在 strict 模式下被拒）。
 * - whiteSpace / wordBreak / overflowWrap（BoxExtras 字段，M819）：resolver
 *   getBoxExtras 恒发（非 null 记录内始终存在）的规范关键字（白空格形按
 *   WHITE_SPACE_KEYWORDS，含 break-spaces；wordBreak 按 WORD_BREAK_KEYWORDS；
 *   overflowWrap 按 OVERFLOW_WRAP_KEYWORDS，word-wrap 已在生产方折叠至此槽）。
 *   本契约按三枚举逐字段校验（漏声明曾导致真实 resolver 输出在 strict 模式
 *   下被拒）。normalizeBoxExtras 当前丢弃三者，缺席合法。
 * - boxShadow / textShadow（BoxExtras 字段，M819）：resolver getBoxExtras
 *   仅在非空 effective 时交付 parseShadowList 图层数组
 *   （{ offsetX, offsetY, blur, spread, color:{r,g,b,a}, inset }）。本契约
 *   声明为加性槽位并按图层形校验（四几何有限数、blur 非负、color 四通道
 *   0..1、inset 布尔、strict 下闭合形状），与 textStroke/color 同型；生产方
 *   图层恒发完整六字段，契约对缺失几何/颜色按 textStroke 缺省回退同型容忍。
 *   normalizeBoxExtras 当前丢弃两者，缺席合法。
 * - animation / transition（结构化记录）：现行生产方不产出结构化记录；本契约
 *   用 validateAnimationRecord / validateTransitionRecord 固化两份结构化默认形
 *   （ANIMATION_DEFAULT / TRANSITION_DEFAULT）供后续加性槽位使用，不把结构化
 *   对象当作 BoxExtras 值。
 * - transformOrigin：air-input 的 resolveTransformOrigin(raw, box) 把原始
 *   CSS origin（字符串 / 数组 / {x,y} / null）解析为盒内局部像素
 *   `{ x, y }`（两个有限数，允许负值/超出盒尺寸）；StyleRecord 只存
 *   TRANSFORM_REF 矩阵句柄，原点不入记录。validateTransformOriginRecord
 *   只校验该解析结果 `{ x, y }`，不把原始输入形当记录。BoxExtras 内的
 *   transformOrigin 有两条存活通道：resolver parseTransformOrigin 的标记形
 *   `{ x, y, z }`（关键字折叠为 0%/50%/100%，长度标记原样保留在 x/y，
 *   z 必须为长度标记或 null——M833 起按长度形校验）与
 *   air-runtime normalizeTransformOriginRecord 的归一化形（字符串输入经
 *   位置拆分后关键字原样保留左/top 等、单 token 时另一轴填 '50%'；对象
 *   输入的关键字/长度串与数值像素都会原样存活、缺轴填 '50%'、字符串/null
 *   的 z 原样保留）。两条通道的
 *   并集即本契约的 token 形：x/y 须为长度标记或轴合法关键字（x 轴允许
 *   left/right/center，y 轴允许 top/bottom/center，center 双轴皆可），
 *   z 出现时须为长度标记或 null。像素轴与长度形 z 的杂交 `{ 数值 x, 数值 y,
 *   z }` 是归一化通道的真实输出（数值像素原样存活 + z 透传；消费侧对数值
 *   像素逐字解析、对 z 忽略），故一并接受（M833 复审 F1）；token/pixel 轴
 *   混形（任一轴字符串、另一轴数值）仍拒绝。validateTransformOriginRecord
 *   保持像素 `{ x, y }` 专用（向后兼容）。数学标记须为长度结果（M833 复审
 *   F2）：resolver 的 checkMathExpressionValid 对无单位 calc 结果
 *   （`calc(100)`、`clamp(1,2,3)`）只查 evaluateCalc 有限数值、不查 kind，
 *   故 parseTransformOrigin 会把它们原样保留为 x/y/z——但其在 CSS 中无效
 *   （<length-percentage> 不能是裸数）且消费侧 resolveOriginAxisPx 的 token
 *   语法仅含 px/%/关键字、无单位 calc 回退默认原点，故本契约拒绝无单位
 *   结果的数学标记，这是与生产方保留行为的已知有意分歧（镜像到长度 kind
 *   结果为止）。
 * - grid：air-style resolver 的 buildGridStyle 产物，经 getGridStyle 暴露；
 *   air-layout 消费的是 air-assembly adaptGridStyleRecord 转序列化后的原始
 *   CSS 声明形，本契约只管结构化形，串形由适配器负责。轨道语法逐条镜像
 *   CSS 值解析器的 parseSingleTrack / parseGridTrackList / buildGridStyle：
 *   templateColumns/templateRows 允许 repeat() 与 [line-names]，autoRows/
 *   autoColumns（kind:'auto'）拒绝二者；行名遵循 GRID_IDENT_RE 并排除
 *   auto/span 与保留字；auto-fill/auto-fit 重复体与相邻轨道服从固定尺寸规则；
 *   calc 表达式校验语法合法且非 provablyNegative（本模块不能反向依赖 air-style，
 *   故内置等价解析器）；对齐字段按属性各自的允许关键字校验；四条 grid line
 *   校验 normalizeGridLine 的规范输出；autoFlow 只接受解析器规范输出短语。
 *   repeat count 只接受规范整数数值的正整数（或 'auto-fill'/'auto-fit'）：
 *   生产方对文本的 digits-only 约束（repeat(2.0, …) 被拒）发生在 CSS 值解析器
 *   解析阶段，记录层数值 2.0 与 2 同值同形，按服务产出规范整数接受；字符串
 *   形 count（如 '2'）不接受。
 *
 * - clipPath（BoxExtras 字段，M775）：resolver getBoxExtras 交付 parseClipPath
 *   符号形（polygon/inset/circle/ellipse）；normalizeBoxExtras 保留对象形。
 *   校验：validateClipPathInner 按四形、长度载体与关键字形校验，长度单位取
 *   CLIP_LENGTH_UNITS（含生产方 LenUnit 可发射的 ch；ex 不列入），circle/ellipse
 *   的 at 位置项接受 keyword / length / offset（{ type:'offset', keyword, offset }，
 *   镜像 computed-style clipLengthToCss），非负半径拒绝负值与 provablyNegative
 *   calc（与 parseClipLengthToken 同型）；未知 type 在契约层拒绝（render-plan
 *   对未知 type 的宽容克隆属消费侧回退，不在此定义）。
 * - resolvedClipPath / clipBox（显式 clip 几何计算通道，M775；M833 补严；M240 移出 BoxExtras）：
 *   air-assembly attachResolvedClipPath 产出（resolveClipPathForBox 绝对 px
 *   几何 + 归一化参考盒）。二者是依赖布局盒的派生几何，没有 rev0 side 表槽位，
 *   也不再是 BoxExtras 契约字段（M240 起从 BOX_EXTRAS_FIELDS 与
 *   validateBoxExtrasInner 移除）：它们经显式归一化样式计算通道
 *   （normalizeBoxExtras 不再输出，render-plan 从 raw extras/显式
 *   style.resolvedClipPath/style.clipBox 读取）传递，由
 *   validateClipGeometryRecord / validateResolvedClipPathRecord /
 *   validateClipBoxRecord 单独校验。render-plan 清理孤儿几何，契约只保证
 *   单字段形合法，不强制 resolved 与 clip 配对。已解析 inset 的 rect 只要求
 *   有限数值：偏移过度时 w/h 可为负（与生产方同型，空几何由消费方按空形
 *   处理），不设 w/h>0 约束（那是 clipBox 参考盒的口径）。polygon 点与
 *   circle/ellipse center 的未知附加字段在 strict 模式报错（与 rect 同型封闭）。
 *
 * - tableStyle / background token（M858；M240 从 BoxExtras 退场）：table-style
 *   记录（tableLayout / borderCollapse / borderSpacing / captionSide /
 *   emptyCells）由 resolver getTableStyle 侧记录与 v2 tableStyles 行承载，
 *   走 validateTableStyleRecord；background-size / background-position 由
 *   backgroundLayers 行逐层承载，单值校验保留 validateBackgroundSizeRecord /
 *   validateBackgroundPositionRecord。七个名字在 M240 从 BOX_EXTRAS_FIELDS
 *   移除（真实 resolver 从不经 getBoxExtras 交付它们），仍出现在 BoxExtras
 *   记录中的旧值在 strict 模式下按未知字段拒绝（fail-closed），
 *   normalizeBoxExtras 也不再保留。
 *
 * - StyleRecord v2 side-ref words 108..119 与 word 119 images 行（M255）：
 *   words 108..119 分两类所有权。render-paint words（108 gradients / 109
 *   shadows / 110 transforms / 111 clipShapes / 112 filters / 113
 *   backdropFilters / 114 backgroundLayers / 117 textExtras / 119 images）
 *   由 render-plan 消费方读取，不在 slice 内的 render-paint word 必须按
 *   内核 feature 码 fail-closed（feature = word - 108 + 1，word 119 ->
 *   FEATURE_IMAGES 12）；adapter staging normalizer 绝不静默清零/丢弃任何
 *   render-paint word。host-owned words（115 gridTracks［layout/宿主网格］、
 *   116 animations［host 采样后］、118 tableStyles［table/布局宿主］）由宿主
 *   拥有，adapter staging normalizer 在送入 render-plan kernel 前只清零/
 *   忽略这三个字，其 side-table 行原样保留在宿主容器。word 119 images 行
 *   实行 paint-relevant 发射策略：仅当存在真实单个 image resource url
 *   （BG_IMAGE_RES_ID）、object-fit 非初始值 `fill`、或 object-position 非
 *   初始值 `50% 50%`/center 时才置位 word 119 并 intern images 行；仅因
 *   box-shadow/text-shadow、transform/transform-origin、clip-path、
 *   filter/backdrop-filter、background-clip、text extras、
 *   animation/transition 等无关原因使 resolver computedBox.relevant 的盒子
 *   必须保持 word 119 = 0 且不产生 images 行（多 url 背景图层经
 *   backgroundLayers[].imageRef 带图，word 119 保持 0）。常量见
 *   style-side-tables-core.mjs 的 SIDE_TABLE_RENDER_PAINT_WORDS /
 *   SIDE_TABLE_HOST_OWNED_WORDS。
 *
 * - 残差字段决策（M240，docs/09 W2.3/Wave C）：
 *   - backgroundClip 保有 BoxExtras 字段：逐层 background-clip 已由
 *     backgroundLayers 行 clip 码承载（含 text），但 solid textFillColor +
 *     clip:text 无图层时仍需 plain-style/computed 通道，textExtras 扩展位
 *     待 UST1 Rust/JS codec 同步（跨 scope），当前保留。
 *   - textGradient / textDecoration / selectionStyle / mixBlendMode / isolation
 *     不在 BOX_EXTRAS_FIELDS：无 rev0 v2 槽位，继续走 plain-style/computed
 *     通道，render-plan 以 typed fail-closed 归一化（未支持 token 在 visit 抛
 *     RenderContractError），不做静默丢弃；未来经 textExtras 扩展位或 rev2
 *     word 126/127 编码。
 *
 * 诚实缺口（本任务不做，后续任务另立）：
 * - @keyframes 规则目前在 air-assembly css-text 的提取阶段被跳过并计数，
 *   本契约不新增 keyframes 字段，animation 只交付引用它的原文字符串。
 * - text-stroke 已由 air-runtime 消费（M625）：normalizeBoxExtras 保留
 *   { width, color: [r,g,b,a] } 数组色形并挂到 normalized style / GLYPH
 *   项；本契约同时接受 resolver 对象色形与归一化数组色形。
 * - 记录层加槽（stride 80→N）会打破冻结 ABI 与多处锁死断言，本契约只做旁路，
 *   不动 STYLE_U32 / STYLE_U32_KIND / writeStyleDefaults。
 * - 结构化 animation/transition 已由 air-style 解析/级联产出
 *   （parseAnimation*，getAnimationStyle 返回 `{ animations, transitions }`，
 *   单条为对象、逗号列表为数组、该侧未声明为 null）并序列化进 BoxExtras
 *   字符串。M752 补齐列表/信封入口：validateAnimationRecord /
 *   validateTransitionRecord 本身仍只收单条记录（数组整形拒绝，防整表误传
 *   被当成一条），列表形走 validateAnimationRecords /
 *   validateTransitionRecords，信封形走 validateAnimationStyleRecord——
 *   三者与 resolver 实际产出逐形对齐。
 *
 * 健壮性保证：所有校验函数为纯函数，对任意输入都不抛错；只把
 * Object.prototype 或 null 原型对象视为记录（Map / Date / Set / class 实例
 * 一律拒绝，Object.create(null) 接受）；属性读取与键枚举均捕获宿主 getter /
 * Proxy 异常并转为结构化错误；轨道递归带循环引用检测与深度上限，避免栈溢出。
 */

import {
  GRID_AUTO_FLOW,
  GRID_TRACK_KIND,
  OVERFLOW_WRAP_KEYWORDS,
  TRANSFORM_ORIGIN,
  WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS,
} from './style-contract.mjs';

export { OVERFLOW_WRAP_KEYWORDS, WHITE_SPACE_KEYWORDS, WORD_BREAK_KEYWORDS };

export const TEXT_STROKE_FIELDS = Object.freeze(['width', 'color']);
export const TEXT_STROKE_COLOR_FIELDS = Object.freeze(['r', 'g', 'b', 'a']);
export const ANIMATION_FIELDS = Object.freeze(['name', 'duration', 'delay', 'timingFunction', 'iterationCount', 'direction', 'fillMode', 'playState']);
export const TRANSITION_FIELDS = Object.freeze(['property', 'duration', 'delay', 'timingFunction']);
export const FONT_STYLE_KEYWORDS = Object.freeze(['normal', 'italic', 'oblique']);
export const SHADOW_LAYER_FIELDS = Object.freeze(['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset']);
export const SHADOW_LAYER_COLOR_FIELDS = Object.freeze(['r', 'g', 'b', 'a']);
export const OBJECT_FIT_KEYWORDS = Object.freeze(['fill', 'contain', 'cover', 'none', 'scale-down']);
export const FONT_VARIANT_NUMERIC_KEYWORDS = Object.freeze([
  'normal', 'lining-nums', 'oldstyle-nums', 'proportional-nums', 'tabular-nums',
  'diagonal-fractions', 'stacked-fractions', 'ordinal', 'slashed-zero',
]);
export const TABLE_LAYOUT_KEYWORDS = Object.freeze(['auto', 'fixed']);
export const BORDER_COLLAPSE_KEYWORDS = Object.freeze(['separate', 'collapse']);
export const CAPTION_SIDE_KEYWORDS = Object.freeze(['top', 'bottom']);
export const EMPTY_CELLS_KEYWORDS = Object.freeze(['show', 'hide']);
export const BACKGROUND_SIZE_KEYWORDS = Object.freeze(['auto', 'cover', 'contain']);
export const BACKGROUND_POSITION_KEYWORDS = Object.freeze(['left', 'right', 'top', 'bottom', 'center']);
export const TABLE_STYLE_FIELDS = Object.freeze(['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells']);
export const TABLE_STYLE_DEFAULT = Object.freeze({ tableLayout: 'auto', borderCollapse: 'separate', borderSpacing: '0px', captionSide: 'top', emptyCells: 'show' });
export const BACKGROUND_TOKEN_FIELDS = Object.freeze(['backgroundSize', 'backgroundPosition']);
export const BOX_EXTRAS_FIELDS = Object.freeze(['objectFit', 'objectPosition', 'clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap', 'boxShadow', 'textShadow', 'animation', 'transition', 'backgroundClip', 'textFillColor', 'textStroke', 'backgroundLayers']);
// M240: fields retired from the BoxExtras record. The clip geometry pair moved
// to the explicit computed channel (validateClipGeometryRecord); the table
// style record and background tokens are owned by getTableStyle /
// validateTableStyleRecord and the backgroundLayers row. strict validation
// rejects any of these names on a BoxExtras record as an unknown field.
export const RETIRED_BOX_EXTRAS_FIELDS = Object.freeze(['resolvedClipPath', 'clipBox', 'tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition']);
export const CLIP_GEOMETRY_FIELDS = Object.freeze(['resolvedClipPath', 'clipBox']);
export const BACKGROUND_CLIP_KEYWORDS = Object.freeze(['border-box', 'padding-box', 'content-box', 'text']);
export const TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD = 'transformOrigin';
const BOX_EXTRAS_ALLOWED_FIELDS = new Set([...BOX_EXTRAS_FIELDS, TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD]);
const BOX_EXTRAS_VERBATIM_FIELDS = Object.freeze([
  Object.freeze(['animation', 'validateAnimationRecord']),
  Object.freeze(['transition', 'validateTransitionRecord']),
]);
const BOX_EXTRAS_TYPOGRAPHY_FIELDS = Object.freeze([
  Object.freeze(['whiteSpace', WHITE_SPACE_KEYWORDS]),
  Object.freeze(['wordBreak', WORD_BREAK_KEYWORDS]),
  Object.freeze(['overflowWrap', OVERFLOW_WRAP_KEYWORDS]),
]);
const BOX_EXTRAS_SHADOW_FIELDS = Object.freeze(['boxShadow', 'textShadow']);
export const TRANSFORM_ORIGIN_FIELDS = Object.freeze(['x', 'y']);

export const TEXT_STROKE_DEFAULT = Object.freeze({ width: 0, color: Object.freeze({ r: 0, g: 0, b: 0, a: 1 }) });
export const TEXT_STROKE_ABSENT = null;
export const ANIMATION_STYLE_FIELDS = Object.freeze(['animations', 'transitions']);

export const ANIMATION_DEFAULT = Object.freeze({
  name: null,
  duration: 0,
  delay: 0,
  timingFunction: 'ease',
  iterationCount: 1,
  direction: 'normal',
  fillMode: 'none',
  playState: 'running',
});
export const TRANSITION_DEFAULT = Object.freeze({
  property: 'all',
  duration: 0,
  delay: 0,
  timingFunction: 'ease',
});

export const GRID_STYLE_FIELDS = Object.freeze([
  'templateColumns', 'templateRows', 'autoRows', 'autoColumns', 'autoFlow',
  'columnGap', 'rowGap', 'justifyItems', 'alignItems', 'alignSelf', 'justifySelf',
  'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
]);
export const GRID_STYLE_DEFAULT = Object.freeze({
  templateColumns: Object.freeze([]),
  templateRows: Object.freeze([]),
  autoRows: Object.freeze([Object.freeze({ type: 'auto' })]),
  autoColumns: Object.freeze([Object.freeze({ type: 'auto' })]),
  autoFlow: 'row',
  columnGap: 0,
  rowGap: 0,
  justifyItems: 'normal',
  alignItems: 'normal',
  alignSelf: 'auto',
  justifySelf: 'auto',
  columnStart: 'auto',
  columnEnd: 'auto',
  rowStart: 'auto',
  rowEnd: 'auto',
});

export const TIMING_FUNCTION_KEYWORDS = Object.freeze(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
export const ANIMATION_DIRECTION_KEYWORDS = Object.freeze(['normal', 'reverse', 'alternate', 'alternate-reverse']);
export const ANIMATION_FILL_MODE_KEYWORDS = Object.freeze(['none', 'forwards', 'backwards', 'both']);
export const ANIMATION_PLAY_STATE_KEYWORDS = Object.freeze(['running', 'paused']);

// VB0 pure-leaf tables mirrored verbatim from the air-style values module so
// production consumers can move onto air-contracts without importing air-style.
export const ANIMATION_LONGHAND_PROPS = Object.freeze([
  'animation-name', 'animation-duration', 'animation-delay',
  'animation-timing-function', 'animation-iteration-count', 'animation-direction',
  'animation-fill-mode', 'animation-play-state',
]);
export const TRANSITION_LONGHAND_PROPS = Object.freeze([
  'transition-property', 'transition-duration', 'transition-delay', 'transition-timing-function',
]);

const SHORTHAND_PROPS = Object.freeze([
  'margin',
  'padding',
  'inset',
  'margin-inline',
  'margin-block',
  'padding-inline',
  'padding-block',
  'inset-inline',
  'inset-block',
  'border-width',
  'border-radius',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'flex',
  'font',
  'gap',
  'grid-gap',
  'background',
  'text-stroke',
  'overflow',
  'place-items',
  'place-self',
  'grid-column',
  'grid-row',
  'grid-area',
  'grid-template',
  'animation',
  'transition',
]);

const SHORTHAND_SET = new Set(SHORTHAND_PROPS);

const TRBL_SHORTHANDS = Object.freeze({
  margin: ['margin-top', 'margin-right', 'margin-bottom', 'margin-left'],
  padding: ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'],
  inset: ['top', 'right', 'bottom', 'left'],
  'border-width': ['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width'],
  'border-radius': ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
});

const LOGICAL_SHORTHAND_PROPS = Object.freeze([
  'margin-inline', 'margin-block',
  'padding-inline', 'padding-block',
  'inset-inline', 'inset-block',
]);

const shorthandLonghandsCache = new Map();
const SHORTHAND_LONGHANDS_CACHE_LIMIT = 512;

function logicalShorthandLonghands(prop) {
  const p = String(prop).trim().toLowerCase();
  switch (p) {
    case 'margin-inline': return ['margin-inline-start', 'margin-inline-end'];
    case 'margin-block': return ['margin-block-start', 'margin-block-end'];
    case 'padding-inline': return ['padding-inline-start', 'padding-inline-end'];
    case 'padding-block': return ['padding-block-start', 'padding-block-end'];
    case 'inset-inline': return ['inset-inline-start', 'inset-inline-end'];
    case 'inset-block': return ['inset-block-start', 'inset-block-end'];
    default: return [p];
  }
}

function shorthandLonghandsUncached(p) {
  if (LOGICAL_SHORTHAND_PROPS.includes(p)) return logicalShorthandLonghands(p);
  if (TRBL_SHORTHANDS[p]) return TRBL_SHORTHANDS[p].slice();
  if (p === 'border' || p === 'border-top' || p === 'border-right' || p === 'border-bottom' || p === 'border-left') {
    const sides = p === 'border' ? ['top', 'right', 'bottom', 'left'] : [p.slice('border-'.length)];
    const out = [];
    for (const side of sides) out.push(`border-${side}-width`, `border-${side}-style`, `border-${side}-color`);
    return out;
  }
  if (p === 'flex') return ['flex-grow', 'flex-shrink', 'flex-basis'];
  if (p === 'gap' || p === 'grid-gap') return ['row-gap', 'column-gap'];
  if (p === 'overflow') return ['overflow-x', 'overflow-y'];
  if (p === 'font') return ['font-style', 'font-weight', 'font-size', 'line-height', 'font-family'];
  if (p === 'background') return [
    'background-image', 'background-position', 'background-size',
    'background-repeat', 'background-attachment', 'background-origin',
    'background-clip', 'background-color',
  ];
  if (p === 'text-stroke') return ['text-stroke-width', 'text-stroke-color'];
  if (p === 'place-items') return ['align-items', 'justify-items'];
  if (p === 'place-self') return ['align-self', 'justify-self'];
  if (p === 'grid-column') return ['grid-column-start', 'grid-column-end'];
  if (p === 'grid-row') return ['grid-row-start', 'grid-row-end'];
  if (p === 'grid-area') return ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end'];
  if (p === 'grid-template') return ['grid-template-rows', 'grid-template-columns'];
  if (p === 'animation') return ANIMATION_LONGHAND_PROPS.slice();
  if (p === 'transition') return TRANSITION_LONGHAND_PROPS.slice();
  return [p];
}

/**
 * Whether `prop` is one of the 31 CSS shorthands expanded by `shorthandLonghands`
 * (case-insensitive; non-string inputs fall back to `String(prop).toLowerCase()`
 * exactly like the air-style `isShorthand`).
 *
 * @param {*} prop
 * @returns {boolean}
 */
export function isShorthand(prop) {
  if (typeof prop === 'string') {
    if (SHORTHAND_SET.has(prop)) return true;
    const lower = prop.toLowerCase();
    return lower !== prop && SHORTHAND_SET.has(lower);
  }
  return SHORTHAND_SET.has(String(prop).toLowerCase());
}

/**
 * Static list of longhand property names produced by a shorthand (or `[prop]`
 * for a longhand / unknown property). Mirrored verbatim from the air-style
 * `shorthandLonghands` (including the 512-entry cache and fresh-copy return so
 * callers can mutate the result freely).
 *
 * @param {*} prop kebab-case property name
 * @returns {string[]}
 */
export function shorthandLonghands(prop) {
  const key = String(prop).toLowerCase();
  const hit = shorthandLonghandsCache.get(key);
  if (hit !== undefined) return hit.slice();
  const result = shorthandLonghandsUncached(key);
  if (shorthandLonghandsCache.size >= SHORTHAND_LONGHANDS_CACHE_LIMIT) shorthandLonghandsCache.clear();
  shorthandLonghandsCache.set(key, result);
  return result.slice();
}

const TEXT_OVERFLOW_MAX_TEXT_LENGTH = 4096;

/**
 * Normalize a raw `text-overflow` token to `'clip' | 'ellipsis' | null`
 * (trim + lowercase + strip trailing `!important`; non-strings, >4096 chars and
 * non-keyword tokens yield null). Mirrored verbatim from the air-style
 * `parseTextOverflow`. Never throws.
 *
 * @param {*} text
 * @returns {'clip'|'ellipsis'|null}
 */
export function parseTextOverflow(text) {
  if (typeof text !== 'string') return null;
  if (text.length > TEXT_OVERFLOW_MAX_TEXT_LENGTH) return null;
  let token;
  try {
    token = text.trim().toLowerCase();
  } catch {
    return null;
  }
  if (token.endsWith('!important')) {
    token = token.slice(0, -10).replace(/[\s\uFEFF]+$/, '');
  }
  return token === 'clip' ? 'clip' : (token === 'ellipsis' ? 'ellipsis' : null);
}

const ANIMATION_ACCEPTED_FIELDS = Object.freeze([...ANIMATION_FIELDS, 'property']);
const CSS_PROPERTY_NAME_RE = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/;
// Mirrors the CSS value parser's CSS_IDENT_RE (animation-name grammar): optional leading
// '-', then [A-Za-z_][A-Za-z0-9_-]*. Custom-property '--x' names are NOT
// valid animation names in the producer.
const ANIMATION_NAME_RE = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;
const NUMBER_TEXT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const LINEAR_STOP_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)%?(?:\s+[+-]?(?:\d+\.?\d*|\.\d+)%?)?$/;

function gridTrackKindNamesOf(kinds) {
  const out = {};
  for (const name of Object.keys(kinds)) {
    out[name.toLowerCase().replace(/_/g, '-')] = kinds[name];
  }
  return Object.freeze(out);
}

export const GRID_TRACK_KIND_NAMES = gridTrackKindNamesOf(GRID_TRACK_KIND);
const TRACK_KINDS = Object.freeze(Object.keys(GRID_TRACK_KIND_NAMES));
const TRACK_LENGTH_UNITS = Object.freeze(['px', '%', 'em', 'rem', 'vw', 'vh', 'calc']);
const TRACK_FIELDS_BY_TYPE = Object.freeze({
  length: Object.freeze(['type', 'unit', 'value', 'expression']),
  fr: Object.freeze(['type', 'value']),
  auto: Object.freeze(['type']),
  'min-content': Object.freeze(['type']),
  'max-content': Object.freeze(['type']),
  minmax: Object.freeze(['type', 'min', 'max']),
  'fit-content': Object.freeze(['type', 'value']),
  repeat: Object.freeze(['type', 'count', 'tracks']),
  'line-names': Object.freeze(['type', 'names']),
});
const GRID_LINE_NAME_RE = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;
const GRID_RESERVED_LINE_NAMES = new Set(['none', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'default']);
const GRID_AUTO_FLOW_KEYWORDS = Object.freeze(['row', 'row dense', 'column', 'column dense']);
const ALIGN_ITEMS_KEYWORDS = Object.freeze([
  'normal', 'stretch', 'center', 'start', 'end', 'flex-start', 'flex-end',
  'self-start', 'self-end', 'baseline', 'first baseline', 'last baseline',
]);
const JUSTIFY_ITEMS_KEYWORDS = Object.freeze([...ALIGN_ITEMS_KEYWORDS, 'left', 'right']);
const ALIGN_SELF_KEYWORDS = Object.freeze(['auto', ...ALIGN_ITEMS_KEYWORDS]);
const JUSTIFY_SELF_KEYWORDS = Object.freeze(['auto', ...JUSTIFY_ITEMS_KEYWORDS]);
const GRID_ALIGNMENT_KEYWORDS = Object.freeze({
  justifyItems: JUSTIFY_ITEMS_KEYWORDS,
  alignItems: ALIGN_ITEMS_KEYWORDS,
  alignSelf: ALIGN_SELF_KEYWORDS,
  justifySelf: JUSTIFY_SELF_KEYWORDS,
});
const GRID_LINE_FIELDS = Object.freeze(['columnStart', 'columnEnd', 'rowStart', 'rowEnd']);
const MAX_TRACK_DEPTH = 8;
const MAX_TRACK_LIST_LENGTH = 4096;
const MAX_CALC_EXPRESSION_LENGTH = 4096;
const MAX_CALC_DEPTH = 64;
const CLIP_LENGTH_UNITS = Object.freeze(['px', '%', 'em', 'rem', 'vw', 'vh', 'ch', 'calc']);
const CLIP_RADIUS_KEYWORDS = Object.freeze(['closest-side', 'farthest-side', 'closest-corner', 'farthest-corner']);
const CLIP_POSITION_KEYWORDS = Object.freeze(['left', 'right', 'top', 'bottom', 'center']);
const CLIP_FILL_RULES = Object.freeze(['nonzero', 'evenodd']);
const MAX_CLIP_POLYGON_POINTS = 4096;
const OBJECT_POSITION_KEYWORDS = Object.freeze(['left', 'right', 'top', 'bottom', 'center']);
const OBJECT_POSITION_LENGTH_UNITS = Object.freeze(['px', '%', 'em', 'rem', 'vw', 'vh']);
// Mirrors the CSS value parser's LENGTH_RE (parseLength token grammar; no exponent part).
const OBJECT_POSITION_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-zA-Z%]*)$/;
const FONT_VARIANT_NUMERIC_CONFLICTS = Object.freeze([
  Object.freeze(['lining-nums', 'oldstyle-nums']),
  Object.freeze(['proportional-nums', 'tabular-nums']),
  Object.freeze(['diagonal-fractions', 'stacked-fractions']),
]);
const FILTER_ADJUST_TYPES = Object.freeze(['brightness', 'contrast', 'grayscale', 'invert', 'opacity', 'saturate', 'sepia']);
const FILTER_CLAMPED_TYPES = Object.freeze(['grayscale', 'invert', 'opacity', 'sepia']);
const FILTER_VALUE_FIELDS = Object.freeze(['type', 'value']);
const FILTER_URL_FIELDS = Object.freeze(['type', 'url']);
const FILTER_DROP_SHADOW_FIELDS = Object.freeze(['type', 'offsetX', 'offsetY', 'blur', 'color']);
const MAX_FILTER_FUNCTIONS = 4096;
const MAX_FONT_VARIANT_NUMERIC_TOKENS = 4096;
const MAX_BOX_EXTRAS_SHADOW_LAYERS = 4096;
const READ_FAILED = Symbol('read-failed');
const OBJECT_PROTO = Object.prototype;

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === OBJECT_PROTO || proto === null;
  } catch {
    return false;
  }
}

function safeIsArray(value) {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeOwnKeys(obj) {
  try {
    return Object.keys(obj);
  } catch {
    return null;
  }
}

function readStrict(options) {
  if (options === null || typeof options !== 'object') return false;
  const r = safeGet(options, 'strict');
  return r.ok && r.value === true;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function describeValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') return String(value);
  if (type === 'string') {
    const clipped = value.length > 48 ? `${value.slice(0, 48)}...` : value;
    return JSON.stringify(clipped);
  }
  if (type === 'symbol') return 'symbol';
  if (type === 'function') return 'function';
  if (safeIsArray(value)) return 'array';
  return 'object';
}

function checkUnknownFields(record, allowed, label, strict, errors) {
  if (strict !== true) return;
  const keys = safeOwnKeys(record);
  if (keys === null) {
    errors.push(`${label} fields could not be inspected`);
    return;
  }
  if (allowed instanceof Set) {
    for (const key of keys) {
      if (!allowed.has(key)) errors.push(`${label}.${key} is not a declared field`);
    }
    return;
  }
  for (const key of keys) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} is not a declared field`);
  }
}

function readOptionalField(record, field, label, errors) {
  const r = safeGet(record, field);
  if (!r.ok) {
    errors.push(`${label}.${field} could not be read`);
    return { ok: false, present: false, value: undefined };
  }
  return { ok: true, present: r.value !== undefined && r.value !== null, value: r.value };
}

function checkOptionalStringField(record, field, label, errors) {
  const r = readOptionalField(record, field, label, errors);
  if (!r.ok || !r.present) return r;
  if (typeof r.value !== 'string') {
    errors.push(`${label}.${field} must be a string or null, got ${describeValue(r.value)}`);
    r.ok = false;
  }
  return r;
}

function validateTextStrokeInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`textStroke must be a plain object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, TEXT_STROKE_FIELDS, 'textStroke', strict, errors);
  const width = safeGet(record, 'width');
  if (!width.ok) {
    errors.push('textStroke.width could not be read');
  } else if (!isNonNegativeFinite(width.value)) {
    errors.push(`textStroke.width must be a finite non-negative number (px), got ${describeValue(width.value)}`);
  }
  const color = safeGet(record, 'color');
  if (!color.ok) {
    errors.push('textStroke.color could not be read');
  } else if (safeIsArray(color.value)) {
    // Normalized form (air-runtime normalizeTextStrokeRecord): [r, g, b] or
    // [r, g, b, a] with alpha defaulting to 1; channels are clamped 0..1
    // numbers by the producer, so anything outside that range is invalid.
    const lenRes = safeGet(color.value, 'length');
    const len = lenRes.ok ? lenRes.value : -1;
    if (len !== 3 && len !== 4) {
      errors.push(`textStroke.color array must have 3 or 4 channels, got length ${describeValue(len)}`);
    } else {
      for (let i = 0; i < len; i += 1) {
        const ch = safeGet(color.value, i);
        if (!ch.ok) {
          errors.push(`textStroke.color[${i}] could not be read`);
        } else if (!isFiniteNumber(ch.value) || ch.value < 0 || ch.value > 1) {
          errors.push(`textStroke.color[${i}] must be a finite number in [0, 1], got ${describeValue(ch.value)}`);
        }
      }
    }
  } else if (!isPlainRecord(color.value)) {
    errors.push(`textStroke.color must be a plain object { r, g, b, a } or an [r, g, b, a?] array, got ${describeValue(color.value)}`);
  } else {
    checkUnknownFields(color.value, TEXT_STROKE_COLOR_FIELDS, 'textStroke.color', strict, errors);
    const keys = safeOwnKeys(color.value);
    if (keys === null) errors.push('textStroke.color fields could not be inspected');
    for (const channel of TEXT_STROKE_COLOR_FIELDS) {
      const present = keys === null ? true : keys.includes(channel);
      if (!present) {
        if (strict) errors.push(`textStroke.color.${channel} is required in strict mode`);
        continue;
      }
      const r = safeGet(color.value, channel);
      if (!r.ok) {
        errors.push(`textStroke.color.${channel} could not be read`);
        continue;
      }
      if (!isFiniteNumber(r.value) || r.value < 0 || r.value > 1) {
        errors.push(`textStroke.color.${channel} must be a finite number in [0, 1], got ${describeValue(r.value)}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验 text-stroke 旁路记录 `{ width, color }`。
 * null / undefined 表示无 text-stroke（BoxExtras 中该字段缺席），校验通过。
 * width 为有限非负数（px）；color 支持两种生产形：resolver 的对象形
 * `{ r, g, b, a }`（四通道 0..1，严格模式下必须齐全）与 air-runtime
 * normalizeTextStrokeRecord 的归一化数组形 `[r, g, b]` / `[r, g, b, a]`
 * （长度恰为 3 或 4，通道均为 0..1 有限数）。对象形非严格模式缺失通道按
 * 元素颜色回退，合同上视为合法（与 resolver 的 currentColor 回退同型）。
 * 记录本身只接受普通对象或 null 原型对象；任意恶意输入都不抛错。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTextStrokeRecord(record, options) {
  try {
    return validateTextStrokeInner(record, readStrict(options));
  } catch {
    return { ok: false, errors: ['textStroke: hostile input could not be validated'] };
  }
}

function isValidTimingFunction(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  const low = trimmed.toLowerCase();
  if (TIMING_FUNCTION_KEYWORDS.includes(low)) return true;
  if (low.startsWith('cubic-bezier(') && low.endsWith(')')) {
    const inner = trimmed.slice(trimmed.indexOf('(') + 1, -1);
    const parts = inner.split(',').map((part) => part.trim());
    if (parts.length !== 4) return false;
    const nums = parts.map((part) => (NUMBER_TEXT_RE.test(part) ? Number(part) : NaN));
    if (nums.some((n) => !Number.isFinite(n))) return false;
    return nums[0] >= 0 && nums[0] <= 1 && nums[2] >= 0 && nums[2] <= 1;
  }
  if (low.startsWith('steps(') && low.endsWith(')')) {
    const inner = trimmed.slice(trimmed.indexOf('(') + 1, -1);
    const parts = inner.split(',').map((part) => part.trim());
    if (parts.length < 1 || parts.length > 2) return false;
    if (!/^[+]?\d+$/.test(parts[0])) return false;
    const count = Number(parts[0]);
    if (!Number.isInteger(count) || count < 1) return false;
    if (parts.length === 2) {
      const position = parts[1].toLowerCase();
      if (!['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end'].includes(position)) return false;
      if (position === 'jump-none' && count < 2) return false;
    }
    return true;
  }
  if (low.startsWith('linear(') && low.endsWith(')')) {
    const inner = trimmed.slice(trimmed.indexOf('(') + 1, -1).trim();
    if (inner === '') return false;
    // Stop grammar: comma-separated stops, each `<number>%?` optionally
    // followed by one `<number>%?` hint (LINEAR_STOP_RE). Empty stops
    // (leading/trailing/doubled commas) and non-numeric stops are rejected,
    // matching the producer parser (parseCssTime-style tokens).
    const stops = inner.split(',');
    if (stops.length < 2) return false;
    for (const stop of stops) {
      const s = stop.trim();
      if (s === '' || !LINEAR_STOP_RE.test(s)) return false;
    }
    return true;
  }
  return false;
}

function validateAnimationLikeInner(record, strict, kind) {
  const isTransition = kind === 'transition';
  const label = isTransition ? 'transition' : 'animation';
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`${label} must be a plain object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  const allowed = isTransition ? TRANSITION_FIELDS : ANIMATION_ACCEPTED_FIELDS;
  checkUnknownFields(record, allowed, label, strict, errors);

  const property = checkOptionalStringField(record, 'property', label, errors);
  if (property.ok && property.present && !CSS_PROPERTY_NAME_RE.test(property.value)) {
    errors.push(`${label}.property must be a CSS property name, 'all', or 'none', got ${describeValue(property.value)}`);
  }
  const duration = readOptionalField(record, 'duration', label, errors);
  if (duration.ok && duration.present && !isNonNegativeFinite(duration.value)) {
    errors.push(`${label}.duration must be a finite non-negative number (seconds), got ${describeValue(duration.value)}`);
  }
  const delay = readOptionalField(record, 'delay', label, errors);
  if (delay.ok && delay.present && !isFiniteNumber(delay.value)) {
    errors.push(`${label}.delay must be a finite number (seconds, may be negative), got ${describeValue(delay.value)}`);
  }
  const timing = checkOptionalStringField(record, 'timingFunction', label, errors);
  if (timing.ok && timing.present && !isValidTimingFunction(timing.value)) {
    errors.push(`${label}.timingFunction is not a CSS easing function or keyword, got ${describeValue(timing.value)}`);
  }
  if (isTransition) return { ok: errors.length === 0, errors };

  const animName = checkOptionalStringField(record, 'name', label, errors);
  if (animName.ok && animName.present && !ANIMATION_NAME_RE.test(animName.value)) {
    errors.push(`${label}.name must be null or a CSS identifier (producer CSS_IDENT_RE), got ${describeValue(animName.value)}`);
  }
  const direction = checkOptionalStringField(record, 'direction', label, errors);
  if (direction.ok && direction.present && !ANIMATION_DIRECTION_KEYWORDS.includes(direction.value.toLowerCase())) {
    errors.push(`${label}.direction must be one of ${ANIMATION_DIRECTION_KEYWORDS.join('|')}, got ${describeValue(direction.value)}`);
  }
  const fillMode = checkOptionalStringField(record, 'fillMode', label, errors);
  if (fillMode.ok && fillMode.present && !ANIMATION_FILL_MODE_KEYWORDS.includes(fillMode.value.toLowerCase())) {
    errors.push(`${label}.fillMode must be one of ${ANIMATION_FILL_MODE_KEYWORDS.join('|')}, got ${describeValue(fillMode.value)}`);
  }
  const playState = checkOptionalStringField(record, 'playState', label, errors);
  if (playState.ok && playState.present && !ANIMATION_PLAY_STATE_KEYWORDS.includes(playState.value.toLowerCase())) {
    errors.push(`${label}.playState must be one of ${ANIMATION_PLAY_STATE_KEYWORDS.join('|')}, got ${describeValue(playState.value)}`);
  }
  const iterationCount = readOptionalField(record, 'iterationCount', label, errors);
  if (iterationCount.ok && iterationCount.present) {
    const okNumber = isFiniteNumber(iterationCount.value) && iterationCount.value > 0;
    if (!okNumber && !(typeof iterationCount.value === 'string' && iterationCount.value.toLowerCase() === 'infinite')) {
      errors.push(`${label}.iterationCount must be a positive finite number or 'infinite', got ${describeValue(iterationCount.value)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验结构化 animation 记录 `{ name, duration, delay, timingFunction,
 * iterationCount, direction, fillMode, playState }`（默认形 ANIMATION_DEFAULT，
 * 与 air-style CSS 值解析器默认形一致）。现行 BoxExtras 不携带结构化
 * animation（仅序列化字符串）；本校验器校验 getAnimationStyle 暴露的结构化
 * 记录与解析器产物。name 须为 null 或 CSS 标识符（与生产方 CSS_IDENT_RE 同型；
 * `--x` 自定义名不是合法 animation-name）。
 * null / undefined 表示未声明。duration 为秒数（有限非负），delay 可为负有限数，
 * iterationCount 为有限正数或 'infinite'。direction / fillMode / playState 按
 * CSS 枚举值域校验，timingFunction 接受关键字或 cubic-bezier()/steps()/linear()。
 * 同时接受并类型校验 transition 的 `property` 字段（与 validateTransitionRecord
 * 共用核验规则）；strict 模式下未知字段报错，非 strict 容忍。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAnimationRecord(record, options) {
  try {
    return validateAnimationLikeInner(record, readStrict(options), 'animation');
  } catch {
    return { ok: false, errors: ['animation: hostile input could not be validated'] };
  }
}

/**
 * 校验结构化 transition 记录 `{ property, duration, delay, timingFunction }`
 * （默认形 TRANSITION_DEFAULT，strict 模式下必须通过）。null / undefined 表示
 * 未声明。property 为 CSS 属性名 / 'all' / 'none' / 自定义属性 `--x` 或 null；
 * 其余时间字段规则与 animation 相同。transition 专属字段集见 TRANSITION_FIELDS；
 * strict 模式下出现 animation 专属字段（如 name/direction）视为未知字段报错。
 * 现行 BoxExtras 不携带结构化 transition（见 validateBoxExtrasRecord）。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTransitionRecord(record, options) {
  try {
    return validateAnimationLikeInner(record, readStrict(options), 'transition');
  } catch {
    return { ok: false, errors: ['transition: hostile input could not be validated'] };
  }
}

const MAX_ANIMATION_RECORDS = 4096;

function validateAnimationLikeListInner(record, strict, kind) {
  const label = kind === 'transition' ? 'transition' : 'animation';
  const itemValidator = kind === 'transition' ? validateAnimationLikeInner : validateAnimationLikeInner;
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    // A bare list is the producer's comma-list unwrapped shape (parse*Shorthand
    // returns an array for 2+ entries, a single object for 1). The singular
    // validators reject arrays outright so a whole list is never mistaken for
    // one record; this entry point validates each item with its index labelled.
    if (safeIsArray(record)) {
      const lengthRes = safeGet(record, 'length');
      const length = lengthRes.ok && Number.isInteger(lengthRes.value) && lengthRes.value >= 0 ? lengthRes.value : -1;
      if (length < 0) {
        errors.push(`${label} list length could not be read`);
        return { ok: false, errors };
      }
      if (length > MAX_ANIMATION_RECORDS) {
        errors.push(`${label} list has ${length} entries, exceeding the supported limit ${MAX_ANIMATION_RECORDS}`);
        return { ok: false, errors };
      }
      if (length === 0) {
        errors.push(`${label} list must contain at least one record (producer emits null, a single record, or a non-empty list)`);
        return { ok: false, errors };
      }
      for (let i = 0; i < length; i += 1) {
        const itemLabel = `${label}[${i}]`;
        const entry = safeGet(record, i);
        if (!entry.ok) {
          errors.push(`${itemLabel} could not be read`);
          continue;
        }
        const item = entry.value;
        if (item === null || item === undefined) {
          errors.push(`${itemLabel} must be a plain ${label} record, null, or undefined placeholder is not a list entry, got ${describeValue(item)}`);
          continue;
        }
        const result = itemValidator(item, strict, kind);
        for (const e of result.errors) {
          errors.push(e.startsWith(`${label}.`) ? `${itemLabel}${e.slice(label.length)}` : `${itemLabel}: ${e}`);
        }
      }
      return { ok: errors.length === 0, errors };
    }
    errors.push(`${label} list must be an array, a plain record is validated by validate${kind === 'transition' ? 'Transition' : 'Animation'}Record, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  // Single plain record: accepted for symmetry with the producer's
  // single-entry unwrapped form (runtime wraps it as [record] the same way).
  const result = itemValidator(record, strict, kind);
  return result;
}

/**
 * 校验结构化 animation 记录列表（逗号列表形）：null / undefined / 单条普通
 * 对象均与单条校验同义（生产方单条不包数组），数组逐条按
 * validateAnimationRecord 校验且错误带 `[i]` 索引前缀。空数组拒绝（生产方
 * 从不发空列表，未声明用 null）。任意敌意输入都不抛错。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAnimationRecords(record, options) {
  try {
    return validateAnimationLikeListInner(record, readStrict(options), 'animation');
  } catch {
    return { ok: false, errors: ['animation: hostile input could not be validated'] };
  }
}

/**
 * 校验结构化 transition 记录列表（逗号列表形），规则同 validateAnimationRecords，
 * 逐条按 validateTransitionRecord 校验。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTransitionRecords(record, options) {
  try {
    return validateAnimationLikeListInner(record, readStrict(options), 'transition');
  } catch {
    return { ok: false, errors: ['transition: hostile input could not be validated'] };
  }
}

function validateAnimationStyleInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`animationStyle must be a plain { animations, transitions } object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, ANIMATION_STYLE_FIELDS, 'animationStyle', strict, errors);
  for (const [side, listValidator] of [['animations', validateAnimationLikeListInner], ['transitions', validateAnimationLikeListInner]]) {
    const kind = side === 'animations' ? 'animation' : 'transition';
    const r = safeGet(record, side);
    if (!r.ok) {
      errors.push(`animationStyle.${side} could not be read`);
      continue;
    }
    if (r.value === undefined || r.value === null) continue;
    const result = listValidator(r.value, strict, kind);
    for (const e of result.errors) errors.push(`animationStyle.${e}`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验 resolver `getAnimationStyle(node)` 的信封形
 * `{ animations, transitions }`（M752）：两边各自为 null（该侧无声明）/
 * 单条记录 / 非空记录数组，逐条按单条校验器校验，strict 时未知信封字段
 * 报错。null / undefined 表示无结构化动画样式（节点未解析等），通过。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAnimationStyleRecord(record, options) {
  try {
    return validateAnimationStyleInner(record, readStrict(options));
  } catch {
    return { ok: false, errors: ['animationStyle: hostile input could not be validated'] };
  }
}

function validateTransformOriginInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`transformOrigin must be a resolved { x, y } plain object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, TRANSFORM_ORIGIN_FIELDS, 'transformOrigin', strict, errors);
  for (const axis of TRANSFORM_ORIGIN_FIELDS) {
    const r = safeGet(record, axis);
    if (!r.ok) {
      errors.push(`transformOrigin.${axis} could not be read`);
      continue;
    }
    if (!isFiniteNumber(r.value)) {
      errors.push(`transformOrigin.${axis} must be a finite pixel number (resolveTransformOrigin output), got ${describeValue(r.value)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验 transform-origin 旁路记录：air-input 的 resolveTransformOrigin(raw, box)
 * 输出形 `{ x, y }`（盒内局部像素，两个有限数，可为负或超出盒尺寸）。
 * null / undefined 表示未声明（调用方回退盒中心，与 resolveTransformOrigin 的
 * 默认 50% 50% 一致）。原始 CSS 输入（字符串 / 数组 / 关键字）不是本契约的输出
 * 形，应先经 resolveTransformOrigin 解析。只接受 `{ x, y }`，旧的
 * kind/keywords 形态不再属于契约。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTransformOriginRecord(record, options) {
  try {
    return validateTransformOriginInner(record, readStrict(options));
  } catch {
    return { ok: false, errors: ['transformOrigin: hostile input could not be validated'] };
  }
}

const BOX_EXTRAS_ORIGIN_FIELDS = Object.freeze(['x', 'y', 'z']);
const TRANSFORM_ORIGIN_X_KEYWORDS = Object.freeze(['left', 'right', 'center']);
const TRANSFORM_ORIGIN_Y_KEYWORDS = Object.freeze(['top', 'bottom', 'center']);

/**
 * transform-origin 标记轴是否为生产方可能输出的位置标记（M833）：resolver
 * parseTransformOrigin 把关键字折叠为 0%/50%/100% 后输出的只有长度标记
 * （含 calc()/clamp()/min()/max() 数学标记，calc 内部 +/- 必须空格分隔、
 * 与生产方 hasSpacedCalcOps 同型；仅长度 kind 结果，见下）；air-runtime
 * normalizeTransformOriginRecord 对字符串输入保留关键字原形（左/右/上/下/
 * center，大小写原样）。非数学长度标记与生产方 parseLength 同型（数值+
 * px/%/em/rem/vw/vh 或裸 0，单位大小写不敏感），数学标记镜像到长度结果为
 * 止：resolver checkMathExpressionValid 只查 evaluateCalc 有限数值、不查
 * kind，无单位 calc 结果（calc(100)、clamp(1,2,3)、calc(1 + 2)）会被
 * parseTransformOrigin 原样保留，但 CSS 无效且消费侧
 * resolveOriginAxisPx（px/%/关键字语法）回退默认原点，故契约拒绝之
 * （M833 复审 F2，已知有意分歧）。或本轴关键字（大小写不敏感，center 双轴
 * 皆可）。裸非零数字串、deg 等非长度单位、另一轴关键字（x 轴的
 * top/bottom 与 y 轴的 left/right）都拒绝。
 */
function checkMathSpacedCalcOps(token) {
  let depth = 0;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth >= 1 && (ch === '+' || ch === '-')) {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && /\s/.test(token[prevIdx])) prevIdx -= 1;
      if (prevIdx < 0) continue;
      const prevChar = token[prevIdx];
      if (prevChar === '(' || prevChar === ',' || prevChar === '+' || prevChar === '-' || prevChar === '*' || prevChar === '/') continue;
      if ((prevChar === 'e' || prevChar === 'E') && prevIdx >= 1 && /[0-9.]/.test(token[prevIdx - 1])) continue;
      if (!/\s/.test(token[i - 1] || '') || !/\s/.test(token[i + 1] || '')) return false;
    }
  }
  return true;
}

function isTransformOriginLengthToken(token) {
  const low = token.toLowerCase();
  if (low.startsWith('calc(') || low.startsWith('clamp(') || low.startsWith('min(') || low.startsWith('max(')) {
    // 生产方保留数学标记原形（含大小写与内部空格）；calc 的 +/- 空格规则
    // 与生产方 hasSpacedCalcOps 同型。checkMathExpressionLocal 额外要求
    // 长度 kind 结果：resolver 仅查有限数值、无单位 calc 结果也被保留，
    // 但 CSS 无效且消费侧回退默认原点，故按长度结果镜像（F2）。
    return checkMathSpacedCalcOps(token) && checkMathExpressionLocal(token).valid;
  }
  return parseObjectPositionLengthToken(token);
}

function isTransformOriginAxisToken(value, axis) {
  if (typeof value !== 'string' || value === '' || value !== value.trim()) return false;
  const low = value.toLowerCase();
  const keywords = axis === 'x' ? TRANSFORM_ORIGIN_X_KEYWORDS : TRANSFORM_ORIGIN_Y_KEYWORDS;
  if (keywords.includes(low)) return true;
  return isTransformOriginLengthToken(value);
}

function isTransformOriginZToken(value) {
  if (typeof value !== 'string' || value === '' || value !== value.trim()) return false;
  // z 只可能是长度标记（生产方 parseTransformOrigin 第 3 token 须为 length）；
  // normalize 通道透传的字符串 z 同样只接受长度标记，关键字 z 拒绝。
  return isTransformOriginLengthToken(value);
}

function boxExtrasOriginZError(zRes) {
  if (!zRes.ok) return 'boxExtras.transformOrigin.z could not be read';
  if (zRes.value !== undefined && zRes.value !== null && !isTransformOriginZToken(zRes.value)) {
    return `boxExtras.transformOrigin.z must be a length token string or null, got ${describeValue(zRes.value)}`;
  }
  return null;
}

function validateShadowLayerColorInner(color, label, errors, strict) {
  if (!isPlainRecord(color)) {
    errors.push(`${label} must be a plain { r, g, b, a } color, got ${describeValue(color)}`);
    return;
  }
  checkUnknownFields(color, SHADOW_LAYER_COLOR_FIELDS, label, strict, errors);
  for (const channel of SHADOW_LAYER_COLOR_FIELDS) {
    const r = safeGet(color, channel);
    if (!r.ok) {
      errors.push(`${label}.${channel} could not be read`);
    } else if (r.value !== undefined && (!isFiniteNumber(r.value) || r.value < 0 || r.value > 1)) {
      errors.push(`${label}.${channel} must be a finite number in [0, 1], got ${describeValue(r.value)}`);
    }
  }
}

function validateShadowLayerInner(layer, label, errors, strict) {
  if (!isPlainRecord(layer)) {
    errors.push(`${label} must be a plain parseShadowList layer object, got ${describeValue(layer)}`);
    return;
  }
  checkUnknownFields(layer, SHADOW_LAYER_FIELDS, label, strict, errors);
  for (const field of ['offsetX', 'offsetY', 'spread']) {
    const r = safeGet(layer, field);
    if (!r.ok) {
      errors.push(`${label}.${field} could not be read`);
    } else if (r.value !== undefined && !isFiniteNumber(r.value)) {
      errors.push(`${label}.${field} must be a finite number (px), got ${describeValue(r.value)}`);
    }
  }
  const blur = safeGet(layer, 'blur');
  if (!blur.ok) {
    errors.push(`${label}.blur could not be read`);
  } else if (blur.value !== undefined && !isNonNegativeFinite(blur.value)) {
    errors.push(`${label}.blur must be a finite non-negative number (px), got ${describeValue(blur.value)}`);
  }
  const color = safeGet(layer, 'color');
  if (!color.ok) {
    errors.push(`${label}.color could not be read`);
  } else if (color.value !== undefined && color.value !== null) {
    validateShadowLayerColorInner(color.value, `${label}.color`, errors, strict);
  }
  const inset = safeGet(layer, 'inset');
  if (!inset.ok) {
    errors.push(`${label}.inset could not be read`);
  } else if (inset.value !== undefined && typeof inset.value !== 'boolean') {
    errors.push(`${label}.inset must be a boolean, got ${describeValue(inset.value)}`);
  }
}

function validateShadowLayersFieldInner(value, label, errors, strict) {
  if (value === null || value === undefined) return;
  if (!safeIsArray(value)) {
    errors.push(`${label} must be an array of parseShadowList layers or null, got ${describeValue(value)}`);
    return;
  }
  const lengthRes = safeGet(value, 'length');
  const length = lengthRes.ok && Number.isInteger(lengthRes.value) && lengthRes.value >= 0 ? lengthRes.value : -1;
  if (length < 0) {
    errors.push(`${label} length could not be read`);
    return;
  }
  if (length > MAX_BOX_EXTRAS_SHADOW_LAYERS) {
    errors.push(`${label} has ${length} entries, exceeding the supported limit ${MAX_BOX_EXTRAS_SHADOW_LAYERS}`);
    return;
  }
  for (let i = 0; i < length; i += 1) {
    const entry = safeGet(value, i);
    if (!entry.ok) {
      errors.push(`${label}[${i}] could not be read`);
      continue;
    }
    validateShadowLayerInner(entry.value, `${label}[${i}]`, errors, strict);
  }
}

/**
 * BoxExtras 内 transformOrigin 的双形校验（内部）：resolver
 * parseTransformOrigin 的标记形 `{ x, y, z }` 与 air-runtime
 * normalizeTransformOriginRecord 的归一化形（关键字保留原形、缺轴填
 * '50%'、数值像素原样存活、字符串/null 的 z 透传）都接受，须按轴校验
 * 标记合法性（M833）；air-input 解析后的像素形 `{ x, y }` 由
 * validateTransformOriginInner 把关。两轴必须同形：任一轴为字符串即走
 * 标记形并要求另一轴同为合法字符串标记（token/pixel 轴混形由标记形分支
 * 拒绝）；归一化通道的杂交形（数值像素两轴 + 长度标记/null 的 z）独立
 * 接受（F1）：像素轴由像素分支校验、z 按长度标记校验，两分支错误不混报。
 * null / undefined 表示未声明。
 */
function validateBoxExtrasTransformOriginInner(record, strict) {
  if (record === null || record === undefined) return { ok: true, errors: [] };
  if (!isPlainRecord(record)) {
    return { ok: false, errors: [`boxExtras.transformOrigin must be a plain object, null, or undefined, got ${describeValue(record)}`] };
  }
  const xRes = safeGet(record, 'x');
  const yRes = safeGet(record, 'y');
  const zRes = safeGet(record, 'z');
  const xIsString = xRes.ok && typeof xRes.value === 'string';
  const yIsString = yRes.ok && typeof yRes.value === 'string';
  const hasZ = zRes.ok && zRes.value !== undefined;
  if (!xIsString && !yIsString && !hasZ) {
    const result = validateTransformOriginInner(record, strict);
    return { ok: result.ok, errors: result.errors.map((e) => `boxExtras.${e}`) };
  }
  const xIsPixel = xRes.ok && isFiniteNumber(xRes.value);
  const yIsPixel = yRes.ok && isFiniteNumber(yRes.value);
  if (xIsPixel && yIsPixel && !xIsString && !yIsString) {
    // 杂交形（F1）：归一化通道的真实输出——数值像素原样存活 + z 透传
    // （消费侧对数值像素逐字解析、对 z 忽略，见
    // normalizeTransformOriginRecord / resolveOriginAxisPx）。像素轴按
    // validateTransformOriginInner 口径（仅有限数，strict 下按 {x,y} 闭合；
    // z 为已声明合法字段故改按 {x,y,z} 闭合），z 按长度标记校验；
    // 轴或 z 不合法时报错指向对应字段形，不把像素误报为 token。
    const errs = [];
    checkUnknownFields(record, BOX_EXTRAS_ORIGIN_FIELDS, 'boxExtras.transformOrigin', strict, errs);
    const zError = boxExtrasOriginZError(zRes);
    if (zError) errs.push(zError);
    return { ok: errs.length === 0, errors: errs };
  }
  const errs = [];
  checkUnknownFields(record, BOX_EXTRAS_ORIGIN_FIELDS, 'boxExtras.transformOrigin', strict, errs);
  for (const axis of ['x', 'y']) {
    const r = axis === 'x' ? xRes : yRes;
    if (!r.ok) errs.push(`boxExtras.transformOrigin.${axis} could not be read`);
    else if (!isTransformOriginAxisToken(r.value, axis)) {
      errs.push(`boxExtras.transformOrigin.${axis} must be a '${axis}'-axis position token (length token or ${axis === 'x' ? TRANSFORM_ORIGIN_X_KEYWORDS.join('|') : TRANSFORM_ORIGIN_Y_KEYWORDS.join('|')}), got ${describeValue(r.value)}`);
    }
  }
  const zError = boxExtrasOriginZError(zRes);
  if (zError) errs.push(zError);
  return { ok: errs.length === 0, errors: errs };
}

function isGridLineName(value) {
  if (typeof value !== 'string' || !GRID_LINE_NAME_RE.test(value)) return false;
  const low = value.toLowerCase();
  return low !== 'auto' && low !== 'span' && !GRID_RESERVED_LINE_NAMES.has(low);
}

function isValidNormalizedGridLine(value) {
  if (typeof value !== 'string') return false;
  if (value === 'auto') return true;
  if (/^-?[1-9]\d*$/.test(value)) return true;
  const parts = value.split(' ');
  if (parts.length === 1) return isGridLineName(parts[0]);
  if (parts.length === 2) {
    if (parts[0] === 'span') return isGridLineName(parts[1]) || /^[1-9]\d*$/.test(parts[1]);
    return isGridLineName(parts[0]) && /^-?[1-9]\d*$/.test(parts[1]);
  }
  if (parts.length === 3) {
    return parts[0] === 'span' && /^[1-9]\d*$/.test(parts[1]) && isGridLineName(parts[2]);
  }
  return false;
}

/**
 * 镜像 air-style CSS 值解析器的 checkMathExpression（零基准 evaluateCalc 合法性 +
 * isProvablyNegativeMathExpression 区间符号），供 air-contracts 在不反向依赖
 * air-style 的前提下校验 calc 轨道表达式。返回 `{ valid, provablyNegative }`。
 */
function checkMathExpressionLocal(expression) {
  if (typeof expression !== 'string') return { valid: false, provablyNegative: false };
  const source = expression.trim();
  if (!source || source.length > MAX_CALC_EXPRESSION_LENGTH) return { valid: false, provablyNegative: false };
  const n = source.length;
  let pos = 0;
  let failed = false;
  const fail = () => {
    failed = true;
    return null;
  };
  const exactInterval = (v) => ({ lo: v, hi: v });
  const zeroInterval = exactInterval(0);
  const wholeInterval = () => ({ lo: -Infinity, hi: Infinity });
  const tidy = (lo, hi) => (Number.isNaN(lo) || Number.isNaN(hi) ? wholeInterval() : { lo, hi });
  const baseInterval = (coefficient) => {
    if (coefficient === 0) return zeroInterval;
    return coefficient > 0 ? { lo: 0, hi: Infinity } : { lo: -Infinity, hi: 0 };
  };
  const addInterval = (a, b) => tidy(a.lo + b.lo, a.hi + b.hi);
  const subInterval = (a, b) => tidy(a.lo - b.hi, a.hi - b.lo);
  const isZeroInterval = (a) => a.lo === 0 && a.hi === 0;
  const scaleInterval = (a, factor) => {
    if (factor === 0 || isZeroInterval(a)) return zeroInterval;
    return factor > 0 ? tidy(a.lo * factor, a.hi * factor) : tidy(a.hi * factor, a.lo * factor);
  };
  const mulInterval = (a, b) => {
    if (isZeroInterval(a) || isZeroInterval(b)) return zeroInterval;
    const products = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of products) {
      if (Number.isNaN(p)) return wholeInterval();
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    return { lo, hi };
  };
  const divInterval = (a, b) => {
    if (b.lo === 0 && b.hi === 0) return null;
    if (isZeroInterval(a)) return zeroInterval;
    if (b.lo === b.hi) return scaleInterval(a, 1 / b.hi);
    return wholeInterval();
  };
  const minInterval = (a, b) => ({ lo: Math.min(a.lo, b.lo), hi: Math.min(a.hi, b.hi) });
  const maxInterval = (a, b) => ({ lo: Math.max(a.lo, b.lo), hi: Math.max(a.hi, b.hi) });

  const skipWs = () => {
    while (pos < n && /\s/.test(source[pos])) pos += 1;
  };
  const isDigit = (ch) => ch >= '0' && ch <= '9';
  const isAlpha = (ch) => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

  function parseNumber() {
    const start = pos;
    let sawDigit = false;
    while (pos < n && isDigit(source[pos])) {
      pos += 1;
      sawDigit = true;
    }
    if (source[pos] === '.') {
      pos += 1;
      while (pos < n && isDigit(source[pos])) {
        pos += 1;
        sawDigit = true;
      }
    }
    if (!sawDigit) {
      pos = start;
      return null;
    }
    if (source[pos] === 'e' || source[pos] === 'E') {
      const expStart = pos;
      pos += 1;
      if (source[pos] === '+' || source[pos] === '-') pos += 1;
      if (pos < n && isDigit(source[pos])) {
        while (pos < n && isDigit(source[pos])) pos += 1;
      } else {
        pos = expStart;
      }
    }
    const value = Number(source.slice(start, pos));
    return Number.isFinite(value) ? value : null;
  }

  function parseNumberWithUnit(sign) {
    if (pos >= n) return fail();
    const num = parseNumber();
    if (num === null) return fail();
    const signed = sign * num;
    let unit = '';
    if (source[pos] === '%') {
      unit = '%';
      pos += 1;
    } else {
      const uStart = pos;
      while (pos < n && isAlpha(source[pos])) pos += 1;
      unit = source.slice(uStart, pos).toLowerCase();
    }
    switch (unit) {
      case '': return { kind: 'num', exact: signed, ...exactInterval(signed) };
      case 'px': return { kind: 'len', exact: signed, ...exactInterval(signed) };
      case 'em':
      case 'rem':
      case 'vw':
      case 'vh':
      case '%': return { kind: 'len', exact: 0, ...baseInterval(signed) };
      default: return fail();
    }
  }

  function parseFunction(depth) {
    const nameStart = pos;
    while (pos < n && (isAlpha(source[pos]) || isDigit(source[pos]) || source[pos] === '_' || source[pos] === '-')) pos += 1;
    const name = source.slice(nameStart, pos).toLowerCase();
    if (!name || source[pos] !== '(') return fail();
    if (name !== 'calc' && name !== 'clamp' && name !== 'min' && name !== 'max') return fail();
    pos += 1;
    skipWs();
    if (pos >= n || source[pos] === ')') return fail();
    const args = [];
    for (;;) {
      const arg = parseSum(depth + 1);
      if (!arg) return fail();
      args.push(arg);
      skipWs();
      if (source[pos] === ',') {
        pos += 1;
        skipWs();
        continue;
      }
      if (source[pos] === ')') {
        pos += 1;
        break;
      }
      return fail();
    }
    if (name === 'calc') return args.length === 1 ? args[0] : fail();
    const kind = args[0].kind;
    for (let i = 1; i < args.length; i += 1) {
      if (args[i].kind !== kind) return fail();
    }
    if (name === 'clamp') {
      if (args.length !== 3) return fail();
      const exact = Math.max(args[0].exact, Math.min(args[1].exact, args[2].exact));
      if (!Number.isFinite(exact)) return fail();
      const iv = maxInterval(args[0], minInterval(args[1], args[2]));
      return { kind, exact, lo: iv.lo, hi: iv.hi };
    }
    let exact = args[0].exact;
    let iv = args[0];
    for (let i = 1; i < args.length; i += 1) {
      exact = name === 'min' ? Math.min(exact, args[i].exact) : Math.max(exact, args[i].exact);
      iv = name === 'min' ? minInterval(iv, args[i]) : maxInterval(iv, args[i]);
    }
    if (!Number.isFinite(exact)) return fail();
    return { kind, exact, lo: iv.lo, hi: iv.hi };
  }

  function parseValue(depth) {
    if (depth > MAX_CALC_DEPTH) return fail();
    skipWs();
    if (pos >= n) return fail();
    const ch = source[pos];
    if (ch === '(') {
      pos += 1;
      const inner = parseSum(depth + 1);
      if (!inner) return fail();
      skipWs();
      if (source[pos] !== ')') return fail();
      pos += 1;
      return inner;
    }
    if (ch === '+' || ch === '-') {
      pos += 1;
      return parseNumberWithUnit(ch === '-' ? -1 : 1);
    }
    if (isDigit(ch) || ch === '.') return parseNumberWithUnit(1);
    if (isAlpha(ch) || ch === '_' || ch === '-') return parseFunction(depth);
    return fail();
  }

  function parseProduct(depth) {
    let left = parseValue(depth);
    if (!left) return fail();
    for (;;) {
      skipWs();
      const ch = source[pos];
      if (ch !== '*' && ch !== '/') break;
      pos += 1;
      const right = parseValue(depth);
      if (!right) return fail();
      if (ch === '*') {
        if (left.kind === 'len' && right.kind === 'len') return fail();
        const kind = left.kind === 'len' || right.kind === 'len' ? 'len' : 'num';
        const exact = left.exact * right.exact;
        if (!Number.isFinite(exact)) return fail();
        const iv = mulInterval(left, right);
        left = { kind, exact, lo: iv.lo, hi: iv.hi };
      } else {
        if (right.kind !== 'num' || right.exact === 0) return fail();
        const exact = left.exact / right.exact;
        if (!Number.isFinite(exact)) return fail();
        const iv = divInterval(left, right);
        if (!iv) return fail();
        left = { kind: left.kind, exact, lo: iv.lo, hi: iv.hi };
      }
    }
    return left;
  }

  function parseSum(depth) {
    let left = parseProduct(depth);
    if (!left) return fail();
    for (;;) {
      skipWs();
      const ch = source[pos];
      if (ch !== '+' && ch !== '-') break;
      pos += 1;
      const right = parseProduct(depth);
      if (!right) return fail();
      if (left.kind !== right.kind) return fail();
      const exact = ch === '+' ? left.exact + right.exact : left.exact - right.exact;
      if (!Number.isFinite(exact)) return fail();
      const iv = ch === '+' ? addInterval(left, right) : subInterval(left, right);
      left = { kind: left.kind, exact, lo: iv.lo, hi: iv.hi };
    }
    return left;
  }

  const result = parseSum(0);
  if (!result || failed) return { valid: false, provablyNegative: false };
  skipWs();
  if (pos !== n) return { valid: false, provablyNegative: false };
  if (result.kind !== 'len' || !Number.isFinite(result.exact)) return { valid: false, provablyNegative: false };
  return { valid: true, provablyNegative: result.hi < 0 };
}

function safeField(record, key) {
  if (!isPlainRecord(record)) return undefined;
  const r = safeGet(record, key);
  return r.ok ? r.value : undefined;
}

function trackTypeOf(track) {
  const type = safeField(track, 'type');
  return typeof type === 'string' ? type : null;
}

function safeArrayLength(value) {
  const r = safeGet(value, 'length');
  return r.ok && Number.isInteger(r.value) && r.value >= 0 ? r.value : -1;
}

function readArrayItems(list, label, errors) {
  const length = safeArrayLength(list);
  if (length < 0) {
    errors.push(`${label} must be an array`);
    return null;
  }
  if (length > MAX_TRACK_LIST_LENGTH) {
    errors.push(`${label} has ${length} entries, exceeding the supported limit ${MAX_TRACK_LIST_LENGTH}`);
    return null;
  }
  const items = [];
  for (let i = 0; i < length; i += 1) {
    const r = safeGet(list, i);
    if (!r.ok) {
      errors.push(`${label}[${i}] could not be read`);
      items.push(READ_FAILED);
      continue;
    }
    items.push(r.value);
  }
  return items;
}

function isFixedBreadthTrack(track) {
  return trackTypeOf(track) === 'length';
}

function isInflexibleBreadthTrack(track) {
  const type = trackTypeOf(track);
  return type === 'length' || type === 'auto' || type === 'min-content' || type === 'max-content';
}

function isTrackBreadthTrack(track) {
  return isInflexibleBreadthTrack(track) || trackTypeOf(track) === 'fr';
}

function isFixedSizeTrack(track) {
  if (!isPlainRecord(track)) return false;
  if (isFixedBreadthTrack(track)) return true;
  if (trackTypeOf(track) === 'minmax') {
    const min = safeField(track, 'min');
    const max = safeField(track, 'max');
    return (isFixedBreadthTrack(min) && isTrackBreadthTrack(max))
      || (isInflexibleBreadthTrack(min) && isFixedBreadthTrack(max));
  }
  return false;
}

/**
 * repeat count 的规范整数形：JS 数值须为有限正整数。生产方 parseGridTrackList
 * 只接受纯数字文本（`^\+?\d+$`）并用 Number(...) 转成数值，因此记录层只认
 * 数值正整数——'2'、'2.0'、2.5 一律拒绝；数值 2.0 与 2 在 JS 中是同一个值，
 * 无法也无需在记录层区分（其文本拒绝发生在 CSS 值解析器解析文本时）。
 */
function isCanonicalRepeatCount(count) {
  return typeof count === 'number' && Number.isInteger(count) && count >= 1;
}

function isFixedRepeatTrack(track) {
  if (trackTypeOf(track) !== 'repeat') return false;
  const count = safeField(track, 'count');
  if (count === 'auto-fill' || count === 'auto-fit') return false;
  if (!isCanonicalRepeatCount(count)) return false;
  const tracks = safeField(track, 'tracks');
  if (!safeIsArray(tracks)) return false;
  const length = safeArrayLength(tracks);
  if (length < 0 || length > MAX_TRACK_LIST_LENGTH) return false;
  let fixedTracks = 0;
  for (let i = 0; i < length; i += 1) {
    const r = safeGet(tracks, i);
    if (!r.ok) return false;
    if (trackTypeOf(r.value) === 'line-names') continue;
    fixedTracks += 1;
    if (!isFixedSizeTrack(r.value)) return false;
  }
  return fixedTracks > 0;
}

function validateTrack(track, label, errors, opts) {
  if (opts.depth > MAX_TRACK_DEPTH) {
    errors.push(`${label} exceeds maximum track nesting depth ${MAX_TRACK_DEPTH}`);
    return;
  }
  if (!isPlainRecord(track)) {
    errors.push(`${label} must be a plain track object, got ${describeValue(track)}`);
    return;
  }
  if (opts.ancestors.has(track)) {
    errors.push(`${label} is a cyclic track reference`);
    return;
  }
  opts.ancestors.add(track);
  try {
    const typeRes = safeGet(track, 'type');
    if (!typeRes.ok) {
      errors.push(`${label}.type could not be read`);
      return;
    }
    const type = typeRes.value;
    if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(GRID_TRACK_KIND_NAMES, type)) {
      errors.push(`${label}.type must be one of ${TRACK_KINDS.join('|')}, got ${describeValue(type)}`);
      return;
    }
    checkUnknownFields(track, TRACK_FIELDS_BY_TYPE[type], label, opts.strict, errors);
    if (type === 'repeat' && !opts.allowRepeat) {
      const place = opts.kind === 'auto' ? 'in grid-auto-rows/grid-auto-columns' : 'inside minmax()/fit-content()/repeat()';
      errors.push(`${label} repeat() is not allowed ${place}`);
      return;
    }
    if (type === 'line-names' && !opts.allowLineNames) {
      const place = opts.kind === 'auto' ? 'in grid-auto-rows/grid-auto-columns' : 'here';
      errors.push(`${label} line-names are not allowed ${place}`);
      return;
    }
    if (type === 'length') {
      const unitRes = safeGet(track, 'unit');
      const unit = unitRes.ok ? unitRes.value : undefined;
      if (!unitRes.ok) errors.push(`${label}.unit could not be read`);
      else if (typeof unit !== 'string' || !TRACK_LENGTH_UNITS.includes(unit)) {
        errors.push(`${label}.unit must be one of ${TRACK_LENGTH_UNITS.join('|')}, got ${describeValue(unit)}`);
      }
      const valueRes = safeGet(track, 'value');
      if (!valueRes.ok) errors.push(`${label}.value could not be read`);
      else if (!isNonNegativeFinite(valueRes.value)) {
        errors.push(`${label}.value must be a finite non-negative number, got ${describeValue(valueRes.value)}`);
      } else if (unit === 'calc' && valueRes.value !== 0) {
        errors.push(`${label}.value must be 0 for calc tracks (producer always emits 0), got ${describeValue(valueRes.value)}`);
      }
      if (opts.strict && unit !== 'calc') {
        const keys = safeOwnKeys(track);
        if (keys !== null && keys.includes('expression')) errors.push(`${label}.expression is only allowed for calc tracks`);
      }
      if (unit === 'calc') {
        const exprRes = safeGet(track, 'expression');
        if (!exprRes.ok) errors.push(`${label}.expression could not be read`);
        else if (typeof exprRes.value !== 'string') {
          errors.push(`${label}.expression must be a string for calc tracks, got ${describeValue(exprRes.value)}`);
        } else {
          const check = checkMathExpressionLocal(exprRes.value);
          if (!check.valid) errors.push(`${label}.expression is not a valid CSS math expression: ${describeValue(exprRes.value)}`);
          else if (check.provablyNegative) errors.push(`${label}.expression is provably negative: ${describeValue(exprRes.value)}`);
        }
      }
      return;
    }
    if (type === 'fr') {
      const valueRes = safeGet(track, 'value');
      if (!valueRes.ok) errors.push(`${label}.value could not be read`);
      else if (!isNonNegativeFinite(valueRes.value)) {
        errors.push(`${label}.value must be a finite non-negative number for fr tracks, got ${describeValue(valueRes.value)}`);
      }
      return;
    }
    if (type === 'minmax') {
      const minRes = safeGet(track, 'min');
      const maxRes = safeGet(track, 'max');
      if (!minRes.ok) errors.push(`${label}.min could not be read`);
      else if (!isPlainRecord(minRes.value)) errors.push(`${label}.min must be a plain track object, got ${describeValue(minRes.value)}`);
      else {
        const minType = trackTypeOf(minRes.value);
        if (minType === 'minmax' || minType === 'fit-content' || minType === 'repeat' || minType === 'line-names') {
          errors.push(`${label}.min must not be a ${minType} track`);
        }
        if (minType === 'fr') errors.push(`${label}.min must not be an fr track`);
        validateTrack(minRes.value, `${label}.min`, errors, {
          kind: opts.kind, allowRepeat: false, allowLineNames: false, depth: opts.depth + 1, ancestors: opts.ancestors, strict: opts.strict,
        });
      }
      if (!maxRes.ok) errors.push(`${label}.max could not be read`);
      else if (!isPlainRecord(maxRes.value)) errors.push(`${label}.max must be a plain track object, got ${describeValue(maxRes.value)}`);
      else {
        const maxType = trackTypeOf(maxRes.value);
        if (maxType === 'minmax' || maxType === 'fit-content' || maxType === 'repeat' || maxType === 'line-names') {
          errors.push(`${label}.max must not be a ${maxType} track`);
        }
        validateTrack(maxRes.value, `${label}.max`, errors, {
          kind: opts.kind, allowRepeat: false, allowLineNames: false, depth: opts.depth + 1, ancestors: opts.ancestors, strict: opts.strict,
        });
      }
      return;
    }
    if (type === 'fit-content') {
      const valueRes = safeGet(track, 'value');
      if (!valueRes.ok) errors.push(`${label}.value could not be read`);
      else if (!isPlainRecord(valueRes.value) || trackTypeOf(valueRes.value) !== 'length') {
        errors.push(`${label}.value must be a length track for fit-content, got ${describeValue(valueRes.value)}`);
      } else {
        validateTrack(valueRes.value, `${label}.value`, errors, {
          kind: opts.kind, allowRepeat: false, allowLineNames: false, depth: opts.depth + 1, ancestors: opts.ancestors, strict: opts.strict,
        });
      }
      return;
    }
    if (type === 'repeat') {
      const countRes = safeGet(track, 'count');
      const count = countRes.ok ? countRes.value : undefined;
      const autoRepeat = count === 'auto-fill' || count === 'auto-fit';
      if (!countRes.ok) errors.push(`${label}.count could not be read`);
      else if (!(autoRepeat || isCanonicalRepeatCount(count))) {
        errors.push(`${label}.count must be a canonical integer >= 1 (numeric, not '2' or '2.0'), 'auto-fill', or 'auto-fit', got ${describeValue(count)}`);
      }
      const tracksRes = safeGet(track, 'tracks');
      if (!tracksRes.ok) errors.push(`${label}.tracks could not be read`);
      else if (!safeIsArray(tracksRes.value)) errors.push(`${label}.tracks must be a track array, got ${describeValue(tracksRes.value)}`);
      else {
        const childItems = readArrayItems(tracksRes.value, `${label}.tracks`, errors);
        if (childItems) {
          if (childItems.length === 0) {
            errors.push(`${label}.tracks must be a non-empty track array`);
          } else {
            if (autoRepeat) {
              for (let i = 0; i < childItems.length; i += 1) {
                const child = childItems[i];
                if (child === READ_FAILED) continue;
                const childType = trackTypeOf(child);
                if (childType === 'line-names') continue;
                if (childType === 'fr') errors.push(`${label}.tracks[${i}] fr tracks are not allowed inside an auto-fill/auto-fit repeat`);
                else if (!isFixedSizeTrack(child)) errors.push(`${label}.tracks[${i}] must be a fixed-size track inside an auto-fill/auto-fit repeat`);
              }
            }
            validateTrackItems(childItems, `${label}.tracks`, errors, {
              kind: 'template', allowRepeat: false, allowLineNames: true, allowEmpty: false,
              depth: opts.depth + 1, ancestors: opts.ancestors, strict: opts.strict,
            });
          }
        }
      }
      return;
    }
    if (type === 'line-names') {
      const namesRes = safeGet(track, 'names');
      if (!namesRes.ok) errors.push(`${label}.names could not be read`);
      else if (!safeIsArray(namesRes.value)) errors.push(`${label}.names must be an array of valid grid line names, got ${describeValue(namesRes.value)}`);
      else {
        const items = readArrayItems(namesRes.value, `${label}.names`, errors);
        if (items) {
          if (items.length === 0) errors.push(`${label}.names must be a non-empty array of grid line names`);
          for (let i = 0; i < items.length; i += 1) {
            if (items[i] === READ_FAILED) continue;
            if (!isGridLineName(items[i])) errors.push(`${label}.names[${i}] is not a valid grid line name: ${describeValue(items[i])}`);
          }
        }
      }
    }
  } finally {
    opts.ancestors.delete(track);
  }
}

function validateTrackItems(items, label, errors, opts) {
  if (items.length === 0) {
    if (!opts.allowEmpty) errors.push(`${label} must contain at least one track`);
    return;
  }
  let trackCount = 0;
  let prevLineNames = false;
  const autoRepeatIndexes = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === READ_FAILED) {
      prevLineNames = false;
      continue;
    }
    const type = trackTypeOf(item);
    if (type === 'line-names') {
      if (opts.allowLineNames) {
        if (prevLineNames) errors.push(`${label}[${i}] line-names must not directly follow another line-names`);
        prevLineNames = true;
      } else {
        prevLineNames = false;
      }
      continue;
    }
    prevLineNames = false;
    trackCount += 1;
    if (type === 'repeat') {
      const count = safeField(item, 'count');
      if (count === 'auto-fill' || count === 'auto-fit') autoRepeatIndexes.push(i);
    }
  }
  if (trackCount === 0) errors.push(`${label} must contain at least one non-line-names track`);
  if (autoRepeatIndexes.length > 1) errors.push(`${label} may contain at most one auto-fill/auto-fit repeat()`);
  if (autoRepeatIndexes.length > 0) {
    const autoIndex = autoRepeatIndexes[0];
    for (let i = 0; i < items.length; i += 1) {
      if (i === autoIndex || items[i] === READ_FAILED) continue;
      const item = items[i];
      const type = trackTypeOf(item);
      if (type === 'line-names') continue;
      if (type === 'repeat') {
        if (!isFixedRepeatTrack(item)) errors.push(`${label}[${i}] repeat() alongside an auto-repeat must be a fixed-size repeat`);
      } else if (!isFixedSizeTrack(item)) {
        errors.push(`${label}[${i}] must be a fixed-size track alongside an auto-repeat`);
      }
    }
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item === READ_FAILED) continue;
    validateTrack(item, `${label}[${i}]`, errors, {
      kind: opts.kind, allowRepeat: opts.allowRepeat, allowLineNames: opts.allowLineNames,
      depth: opts.depth, ancestors: opts.ancestors, strict: opts.strict,
    });
  }
}

function validateGridStyleInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`gridStyle must be a plain object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, GRID_STYLE_FIELDS, 'gridStyle', strict, errors);
  const trackFields = [
    ['templateColumns', 'template', true, true, true],
    ['templateRows', 'template', true, true, true],
    ['autoRows', 'auto', false, false, false],
    ['autoColumns', 'auto', false, false, false],
  ];
  for (const [field, kind, allowRepeat, allowLineNames, allowEmpty] of trackFields) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`gridStyle.${field} could not be read`);
      continue;
    }
    if (r.value === undefined || r.value === null) continue;
    const label = `gridStyle.${field}`;
    if (!safeIsArray(r.value)) {
      errors.push(`${label} must be a track array, got ${describeValue(r.value)}`);
      continue;
    }
    const items = readArrayItems(r.value, label, errors);
    if (!items) continue;
    validateTrackItems(items, label, errors, {
      kind, allowRepeat, allowLineNames, allowEmpty, depth: 1, ancestors: new Set(), strict,
    });
  }
  const flow = safeGet(record, 'autoFlow');
  if (!flow.ok) errors.push('gridStyle.autoFlow could not be read');
  else if (flow.value !== undefined && flow.value !== null) {
    if (typeof flow.value !== 'string' || !GRID_AUTO_FLOW_KEYWORDS.includes(flow.value)) {
      errors.push(`gridStyle.autoFlow must be one of ${GRID_AUTO_FLOW_KEYWORDS.join('|')} (resolver-normalized), got ${describeValue(flow.value)}`);
    }
  }
  for (const field of ['columnGap', 'rowGap']) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`gridStyle.${field} could not be read`);
      continue;
    }
    if (r.value !== undefined && r.value !== null && !isNonNegativeFinite(r.value)) {
      errors.push(`gridStyle.${field} must be a finite non-negative number (px), got ${describeValue(r.value)}`);
    }
  }
  for (const [field, allowed] of Object.entries(GRID_ALIGNMENT_KEYWORDS)) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`gridStyle.${field} could not be read`);
      continue;
    }
    if (r.value === undefined || r.value === null) continue;
    if (typeof r.value !== 'string' || !allowed.includes(r.value)) {
      errors.push(`gridStyle.${field} must be one of ${allowed.join('|')}, got ${describeValue(r.value)}`);
    }
  }
  for (const field of GRID_LINE_FIELDS) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`gridStyle.${field} could not be read`);
      continue;
    }
    if (r.value === undefined || r.value === null) continue;
    if (!isValidNormalizedGridLine(r.value)) {
      errors.push(`gridStyle.${field} must be a normalizeGridLine-normalized grid line, got ${describeValue(r.value)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验 grid 旁路记录（air-style resolver buildGridStyle 的输出形）。
 * null / undefined 表示无 grid 相关声明（getGridStyle 返回 null），通过。
 * templateColumns / templateRows 缺省为 []（`none`），autoRows / autoColumns
 * 缺省为 [{ type: 'auto' }]，与 resolver 的 fallbackFactory 一致。
 * templateColumns / templateRows 允许 repeat() 与 [line-names]；
 * autoRows / autoColumns 按 parseGridTrackList({ kind:'auto' }) 拒绝二者且非空。
 * 轨道语法（含 minmax 限制、fit-content 只包 length、auto-fill/auto-fit 固定
 * 尺寸体与相邻轨道规则、行名正则与保留字、calc 合法且非 provablyNegative）
 * 逐条镜像生产方。columnGap / rowGap 为有限非负 px 数；justifyItems /
 * alignItems / alignSelf / justifySelf 必须为对应属性 allowlist 的规范关键字；
 * columnStart / columnEnd / rowStart / rowEnd 必须为 normalizeGridLine 可输出
 * 的规范串（'auto' / 非零整数 / 'span [N] [name]' / 'name [N]'）。
 * 轨道递归带循环引用检测与深度/长度上限；任意恶意输入都不抛错。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateGridStyleRecord(record, options) {
  try {
    return validateGridStyleInner(record, readStrict(options));
  } catch {
    return { ok: false, errors: ['gridStyle: hostile input could not be validated'] };
  }
}

const CLIP_LENGTH_FIELDS = Object.freeze(['type', 'value', 'unit', 'expression']);
const CLIP_KEYWORD_FIELDS = Object.freeze(['type', 'value']);
const CLIP_OFFSET_FIELDS = Object.freeze(['type', 'keyword', 'offset']);
const CLIP_POLYGON_FIELDS = Object.freeze(['type', 'fillRule', 'points']);
const CLIP_INSET_FIELDS = Object.freeze(['type', 'top', 'right', 'bottom', 'left', 'round']);
const CLIP_ROUND_FIELDS = Object.freeze(['horizontal', 'vertical']);
const CLIP_CIRCLE_FIELDS = Object.freeze(['type', 'radius', 'position']);
const CLIP_ELLIPSE_FIELDS = Object.freeze(['type', 'radiusX', 'radiusY', 'position']);
const CLIP_POSITION_FIELDS = Object.freeze(['x', 'y']);

function validateClipLengthInner(len, label, errors, opts) {
  const nonNegative = opts && opts.nonNegative === true;
  const strict = opts && opts.strict === true;
  if (!isPlainRecord(len)) {
    errors.push(`${label} must be a plain { type:'length', value, unit } object, got ${describeValue(len)}`);
    return;
  }
  const typeRes = safeGet(len, 'type');
  if (!typeRes.ok) { errors.push(`${label}.type could not be read`); return; }
  if (typeRes.value !== 'length') {
    errors.push(`${label}.type must be 'length', got ${describeValue(typeRes.value)}`);
    return;
  }
  checkUnknownFields(len, CLIP_LENGTH_FIELDS, label, strict, errors);
  const unitRes = safeGet(len, 'unit');
  if (!unitRes.ok) { errors.push(`${label}.unit could not be read`); return; }
  const unit = unitRes.value;
  if (typeof unit !== 'string' || !CLIP_LENGTH_UNITS.includes(unit)) {
    errors.push(`${label}.unit must be one of ${CLIP_LENGTH_UNITS.join('|')}, got ${describeValue(unit)}`);
    return;
  }
  const valueRes = safeGet(len, 'value');
  if (!valueRes.ok) { errors.push(`${label}.value could not be read`); return; }
  if (!isFiniteNumber(valueRes.value)) {
    errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
    return;
  }
  if (unit === 'calc') {
    if (valueRes.value !== 0) {
      errors.push(`${label}.value must be 0 for calc lengths (producer always emits 0), got ${describeValue(valueRes.value)}`);
    }
    const exprRes = safeGet(len, 'expression');
    if (!exprRes.ok) errors.push(`${label}.expression could not be read`);
    else if (typeof exprRes.value !== 'string' || exprRes.value.trim() === '') {
      errors.push(`${label}.expression must be a non-empty string for calc lengths, got ${describeValue(exprRes.value)}`);
    } else {
      const check = checkMathExpressionLocal(exprRes.value);
      if (!check.valid) errors.push(`${label}.expression is not a valid CSS math expression: ${describeValue(exprRes.value)}`);
      else if (nonNegative && check.provablyNegative) errors.push(`${label}.expression is provably negative: ${describeValue(exprRes.value)}`);
    }
    return;
  }
  if (strict) {
    const keys = safeOwnKeys(len);
    if (keys !== null && keys.includes('expression')) errors.push(`${label}.expression is only allowed for calc lengths`);
  }
  if (nonNegative && valueRes.value < 0) {
    errors.push(`${label}.value must be non-negative for radii, got ${describeValue(valueRes.value)}`);
  }
}

function validateClipRadiusInner(radius, label, errors, strict) {
  if (!isPlainRecord(radius)) {
    errors.push(`${label} must be a plain clip radius object, got ${describeValue(radius)}`);
    return;
  }
  const typeRes = safeGet(radius, 'type');
  if (!typeRes.ok) { errors.push(`${label}.type could not be read`); return; }
  if (typeRes.value === 'keyword') {
    checkUnknownFields(radius, CLIP_KEYWORD_FIELDS, label, strict, errors);
    const vRes = safeGet(radius, 'value');
    if (!vRes.ok) errors.push(`${label}.value could not be read`);
    else if (typeof vRes.value !== 'string' || !CLIP_RADIUS_KEYWORDS.includes(vRes.value)) {
      errors.push(`${label}.value must be one of ${CLIP_RADIUS_KEYWORDS.join('|')}, got ${describeValue(vRes.value)}`);
    }
    return;
  }
  validateClipLengthInner(radius, label, errors, { nonNegative: true, strict });
}

function validateClipPositionInner(position, label, errors, strict) {
  if (!isPlainRecord(position)) {
    errors.push(`${label} must be a plain { x, y } position object, got ${describeValue(position)}`);
    return;
  }
  checkUnknownFields(position, CLIP_POSITION_FIELDS, label, strict, errors);
  for (const axis of CLIP_POSITION_FIELDS) {
    const itemLabel = `${label}.${axis}`;
    const res = safeGet(position, axis);
    if (!res.ok) { errors.push(`${itemLabel} could not be read`); continue; }
    const item = res.value;
    if (!isPlainRecord(item)) {
      errors.push(`${itemLabel} must be a plain keyword/length object, got ${describeValue(item)}`);
      continue;
    }
    const typeRes = safeGet(item, 'type');
    if (!typeRes.ok) { errors.push(`${itemLabel}.type could not be read`); continue; }
    if (typeRes.value === 'keyword') {
      checkUnknownFields(item, CLIP_KEYWORD_FIELDS, itemLabel, strict, errors);
      const vRes = safeGet(item, 'value');
      if (!vRes.ok) errors.push(`${itemLabel}.value could not be read`);
      else if (typeof vRes.value !== 'string' || !CLIP_POSITION_KEYWORDS.includes(vRes.value)) {
        errors.push(`${itemLabel}.value must be one of ${CLIP_POSITION_KEYWORDS.join('|')}, got ${describeValue(vRes.value)}`);
      }
    } else if (typeRes.value === 'offset') {
      // Producer edge-offset position token: { type:'offset', keyword, offset }
      // ({ type:'length', value, unit }); computed-style clipLengthToCss mirrors it.
      checkUnknownFields(item, CLIP_OFFSET_FIELDS, itemLabel, strict, errors);
      const kwRes = safeGet(item, 'keyword');
      if (!kwRes.ok) errors.push(`${itemLabel}.keyword could not be read`);
      else if (typeof kwRes.value !== 'string' || !CLIP_POSITION_KEYWORDS.includes(kwRes.value)) {
        errors.push(`${itemLabel}.keyword must be one of ${CLIP_POSITION_KEYWORDS.join('|')}, got ${describeValue(kwRes.value)}`);
      }
      const offRes = safeGet(item, 'offset');
      if (!offRes.ok) errors.push(`${itemLabel}.offset could not be read`);
      else validateClipLengthInner(offRes.value, `${itemLabel}.offset`, errors, { nonNegative: false, strict });
    } else {
      validateClipLengthInner(item, itemLabel, errors, { nonNegative: false, strict });
    }
  }
}

function validateClipPathInner(clipPath, strict) {
  const errors = [];
  if (clipPath === null || clipPath === undefined) return errors;
  if (!isPlainRecord(clipPath)) {
    errors.push(`clipPath must be a plain parseClipPath record or null, got ${describeValue(clipPath)}`);
    return errors;
  }
  const typeRes = safeGet(clipPath, 'type');
  if (!typeRes.ok) { errors.push('clipPath.type could not be read'); return errors; }
  const type = typeRes.value;
  if (type === 'polygon') {
    checkUnknownFields(clipPath, CLIP_POLYGON_FIELDS, 'clipPath', strict, errors);
    const fillRes = safeGet(clipPath, 'fillRule');
    if (!fillRes.ok) errors.push('clipPath.fillRule could not be read');
    else if (fillRes.value !== undefined && fillRes.value !== null
      && (typeof fillRes.value !== 'string' || !CLIP_FILL_RULES.includes(fillRes.value))) {
      errors.push(`clipPath.fillRule must be one of ${CLIP_FILL_RULES.join('|')}, got ${describeValue(fillRes.value)}`);
    }
    const pointsRes = safeGet(clipPath, 'points');
    if (!pointsRes.ok) { errors.push('clipPath.points could not be read'); return errors; }
    if (!safeIsArray(pointsRes.value)) {
      errors.push(`clipPath.points must be an array, got ${describeValue(pointsRes.value)}`);
      return errors;
    }
    const length = safeArrayLength(pointsRes.value);
    if (length < 0) { errors.push('clipPath.points length could not be read'); return errors; }
    if (length > MAX_CLIP_POLYGON_POINTS) {
      errors.push(`clipPath.points has ${length} entries, exceeding the supported limit ${MAX_CLIP_POLYGON_POINTS}`);
      return errors;
    }
    if (length < 3) errors.push(`clipPath.points must contain at least 3 points, got ${length}`);
    for (let i = 0; i < length; i += 1) {
      const pointLabel = `clipPath.points[${i}]`;
      const entry = safeGet(pointsRes.value, i);
      if (!entry.ok) { errors.push(`${pointLabel} could not be read`); continue; }
      const point = entry.value;
      if (!isPlainRecord(point)) {
        errors.push(`${pointLabel} must be a plain { x, y } point, got ${describeValue(point)}`);
        continue;
      }
      checkUnknownFields(point, CLIP_POSITION_FIELDS, pointLabel, strict, errors);
      for (const axis of CLIP_POSITION_FIELDS) {
        const axisRes = safeGet(point, axis);
        if (!axisRes.ok) errors.push(`${pointLabel}.${axis} could not be read`);
        else validateClipLengthInner(axisRes.value, `${pointLabel}.${axis}`, errors, { nonNegative: false, strict });
      }
    }
    return errors;
  }
  if (type === 'inset') {
    checkUnknownFields(clipPath, CLIP_INSET_FIELDS, 'clipPath', strict, errors);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const res = safeGet(clipPath, side);
      if (!res.ok) errors.push(`clipPath.${side} could not be read`);
      else validateClipLengthInner(res.value, `clipPath.${side}`, errors, { nonNegative: false, strict });
    }
    const roundRes = safeGet(clipPath, 'round');
    if (!roundRes.ok) errors.push('clipPath.round could not be read');
    else if (roundRes.value !== undefined && roundRes.value !== null) {
      const round = roundRes.value;
      if (!isPlainRecord(round)) {
        errors.push(`clipPath.round must be a plain { horizontal, vertical } object or null, got ${describeValue(round)}`);
      } else {
        checkUnknownFields(round, CLIP_ROUND_FIELDS, 'clipPath.round', strict, errors);
        for (const field of ['horizontal', 'vertical']) {
          const label = `clipPath.round.${field}`;
          const res = safeGet(round, field);
          if (!res.ok) { errors.push(`${label} could not be read`); continue; }
          if (res.value === undefined || res.value === null) {
            if (field === 'horizontal') errors.push(`${label} must be an array of 4 radii`);
            continue;
          }
          if (!safeIsArray(res.value)) { errors.push(`${label} must be an array of 4 radii, got ${describeValue(res.value)}`); continue; }
          const len = safeArrayLength(res.value);
          if (len !== 4) { errors.push(`${label} must contain exactly 4 radii, got ${len}`); continue; }
          for (let i = 0; i < 4; i += 1) {
            const entry = safeGet(res.value, i);
            if (!entry.ok) errors.push(`${label}[${i}] could not be read`);
            else validateClipLengthInner(entry.value, `${label}[${i}]`, errors, { nonNegative: true, strict });
          }
        }
      }
    }
    return errors;
  }
  if (type === 'circle') {
    checkUnknownFields(clipPath, CLIP_CIRCLE_FIELDS, 'clipPath', strict, errors);
    const radiusRes = safeGet(clipPath, 'radius');
    if (!radiusRes.ok) errors.push('clipPath.radius could not be read');
    else validateClipRadiusInner(radiusRes.value, 'clipPath.radius', errors, strict);
    const posRes = safeGet(clipPath, 'position');
    if (!posRes.ok) errors.push('clipPath.position could not be read');
    else validateClipPositionInner(posRes.value, 'clipPath.position', errors, strict);
    return errors;
  }
  if (type === 'ellipse') {
    checkUnknownFields(clipPath, CLIP_ELLIPSE_FIELDS, 'clipPath', strict, errors);
    for (const field of ['radiusX', 'radiusY']) {
      const res = safeGet(clipPath, field);
      if (!res.ok) errors.push(`clipPath.${field} could not be read`);
      else validateClipRadiusInner(res.value, `clipPath.${field}`, errors, strict);
    }
    const posRes = safeGet(clipPath, 'position');
    if (!posRes.ok) errors.push('clipPath.position could not be read');
    else validateClipPositionInner(posRes.value, 'clipPath.position', errors, strict);
    return errors;
  }
  errors.push(`clipPath.type must be one of polygon|inset|circle|ellipse, got ${describeValue(type)}`);
  return errors;
}

function validateResolvedClipPoint(point, label, errors, strict = false) {
  if (!isPlainRecord(point)) {
    errors.push(`${label} must be a plain { x, y } point with finite numbers, got ${describeValue(point)}`);
    return;
  }
  // M833: strict closes point/center shapes too (rect already closed; the
  // symbolic clipPath point/position checks close theirs the same way).
  // Non-strict tolerance of extra fields is unchanged.
  checkUnknownFields(point, CLIP_POSITION_FIELDS, label, strict, errors);
  for (const axis of ['x', 'y']) {
    const res = safeGet(point, axis);
    if (!res.ok) errors.push(`${label}.${axis} could not be read`);
    else if (!isFiniteNumber(res.value)) errors.push(`${label}.${axis} must be a finite number, got ${describeValue(res.value)}`);
  }
}

function validateResolvedRadiusArray(list, label, errors) {
  if (list === null || list === undefined) return;
  if (!safeIsArray(list)) { errors.push(`${label} must be a 4-number array, got ${describeValue(list)}`); return; }
  const len = safeArrayLength(list);
  if (len !== 4) { errors.push(`${label} must contain exactly 4 numbers, got ${len}`); return; }
  for (let i = 0; i < 4; i += 1) {
    const entry = safeGet(list, i);
    if (!entry.ok) errors.push(`${label}[${i}] could not be read`);
    else if (!isFiniteNumber(entry.value) || entry.value < 0) errors.push(`${label}[${i}] must be a finite non-negative number, got ${describeValue(entry.value)}`);
  }
}

function validateResolvedClipPathInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return errors;
  if (!isPlainRecord(record)) {
    errors.push(`resolvedClipPath must be a plain resolved-geometry object or null, got ${describeValue(record)}`);
    return errors;
  }
  const typeRes = safeGet(record, 'type');
  if (!typeRes.ok) { errors.push('resolvedClipPath.type could not be read'); return errors; }
  const type = typeRes.value;
  if (type === 'polygon') {
    checkUnknownFields(record, Object.freeze(['type', 'fillRule', 'points']), 'resolvedClipPath', strict, errors);
    const fillRes = safeGet(record, 'fillRule');
    if (!fillRes.ok) errors.push('resolvedClipPath.fillRule could not be read');
    else if (fillRes.value !== undefined && fillRes.value !== null
      && (typeof fillRes.value !== 'string' || !CLIP_FILL_RULES.includes(fillRes.value))) {
      errors.push(`resolvedClipPath.fillRule must be one of ${CLIP_FILL_RULES.join('|')}, got ${describeValue(fillRes.value)}`);
    }
    const pointsRes = safeGet(record, 'points');
    if (!pointsRes.ok) { errors.push('resolvedClipPath.points could not be read'); return errors; }
    if (!safeIsArray(pointsRes.value)) { errors.push(`resolvedClipPath.points must be an array, got ${describeValue(pointsRes.value)}`); return errors; }
    const length = safeArrayLength(pointsRes.value);
    if (length < 0) { errors.push('resolvedClipPath.points length could not be read'); return errors; }
    if (length > MAX_CLIP_POLYGON_POINTS) {
      errors.push(`resolvedClipPath.points has ${length} entries, exceeding the supported limit ${MAX_CLIP_POLYGON_POINTS}`);
      return errors;
    }
    if (length < 3) errors.push(`resolvedClipPath.points must contain at least 3 points, got ${length}`);
    for (let i = 0; i < length; i += 1) {
      const entry = safeGet(pointsRes.value, i);
      if (!entry.ok) errors.push(`resolvedClipPath.points[${i}] could not be read`);
      else validateResolvedClipPoint(entry.value, `resolvedClipPath.points[${i}]`, errors, strict);
    }
    return errors;
  }
  if (type === 'inset') {
    checkUnknownFields(record, Object.freeze(['type', 'rect', 'round']), 'resolvedClipPath', strict, errors);
    const rectRes = safeGet(record, 'rect');
    if (!rectRes.ok) errors.push('resolvedClipPath.rect could not be read');
    else if (!isPlainRecord(rectRes.value)) errors.push(`resolvedClipPath.rect must be a plain { x, y, w, h } object, got ${describeValue(rectRes.value)}`);
    else {
      checkUnknownFields(rectRes.value, Object.freeze(['x', 'y', 'w', 'h']), 'resolvedClipPath.rect', strict, errors);
      for (const key of ['x', 'y', 'w', 'h']) {
        const res = safeGet(rectRes.value, key);
        if (!res.ok) errors.push(`resolvedClipPath.rect.${key} could not be read`);
        else if (!isFiniteNumber(res.value)) errors.push(`resolvedClipPath.rect.${key} must be a finite number, got ${describeValue(res.value)}`);
      }
    }
    const roundRes = safeGet(record, 'round');
    if (!roundRes.ok) errors.push('resolvedClipPath.round could not be read');
    else if (roundRes.value !== undefined && roundRes.value !== null) {
      if (!isPlainRecord(roundRes.value)) errors.push(`resolvedClipPath.round must be a plain { horizontal, vertical } object or null, got ${describeValue(roundRes.value)}`);
      else {
        checkUnknownFields(roundRes.value, CLIP_ROUND_FIELDS, 'resolvedClipPath.round', strict, errors);
        const hRes = safeGet(roundRes.value, 'horizontal');
        if (!hRes.ok) errors.push('resolvedClipPath.round.horizontal could not be read');
        else validateResolvedRadiusArray(hRes.value, 'resolvedClipPath.round.horizontal', errors);
        const vRes = safeGet(roundRes.value, 'vertical');
        if (!vRes.ok) errors.push('resolvedClipPath.round.vertical could not be read');
        else validateResolvedRadiusArray(vRes.value, 'resolvedClipPath.round.vertical', errors);
      }
    }
    return errors;
  }
  if (type === 'circle') {
    checkUnknownFields(record, Object.freeze(['type', 'center', 'radius']), 'resolvedClipPath', strict, errors);
    const centerRes = safeGet(record, 'center');
    if (!centerRes.ok) errors.push('resolvedClipPath.center could not be read');
    else validateResolvedClipPoint(centerRes.value, 'resolvedClipPath.center', errors, strict);
    const radiusRes = safeGet(record, 'radius');
    if (!radiusRes.ok) errors.push('resolvedClipPath.radius could not be read');
    else if (!isFiniteNumber(radiusRes.value) || radiusRes.value < 0) errors.push(`resolvedClipPath.radius must be a finite non-negative number, got ${describeValue(radiusRes.value)}`);
    return errors;
  }
  if (type === 'ellipse') {
    checkUnknownFields(record, Object.freeze(['type', 'center', 'radiusX', 'radiusY']), 'resolvedClipPath', strict, errors);
    const centerRes = safeGet(record, 'center');
    if (!centerRes.ok) errors.push('resolvedClipPath.center could not be read');
    else validateResolvedClipPoint(centerRes.value, 'resolvedClipPath.center', errors, strict);
    for (const field of ['radiusX', 'radiusY']) {
      const res = safeGet(record, field);
      if (!res.ok) errors.push(`resolvedClipPath.${field} could not be read`);
      else if (!isFiniteNumber(res.value) || res.value < 0) errors.push(`resolvedClipPath.${field} must be a finite non-negative number, got ${describeValue(res.value)}`);
    }
    return errors;
  }
  errors.push(`resolvedClipPath.type must be one of polygon|inset|circle|ellipse, got ${describeValue(type)}`);
  return errors;
}

function validateClipBoxInner(box, strict) {
  const errors = [];
  if (box === null || box === undefined) return errors;
  if (!isPlainRecord(box)) {
    errors.push(`clipBox must be a plain { x, y, w, h } object or null, got ${describeValue(box)}`);
    return errors;
  }
  checkUnknownFields(box, Object.freeze(['x', 'y', 'w', 'h']), 'clipBox', strict, errors);
  for (const key of ['x', 'y', 'w', 'h']) {
    const res = safeGet(box, key);
    if (!res.ok) { errors.push(`clipBox.${key} could not be read`); continue; }
    if (!isFiniteNumber(res.value)) errors.push(`clipBox.${key} must be a finite number, got ${describeValue(res.value)}`);
    else if ((key === 'w' || key === 'h') && !(res.value > 0)) errors.push(`clipBox.${key} must be > 0, got ${describeValue(res.value)}`);
  }
  return errors;
}

function validateBoxExtrasInner(record, strict) {
  const errors = [];
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`boxExtras must be a plain object, null, or undefined, got ${describeValue(record)}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, BOX_EXTRAS_ALLOWED_FIELDS, 'boxExtras', strict, errors);
  const textStroke = safeGet(record, 'textStroke');
  if (!textStroke.ok) {
    errors.push('boxExtras.textStroke could not be read');
  } else if (textStroke.value !== undefined) {
    const result = validateTextStrokeInner(textStroke.value, strict);
    for (const e of result.errors) errors.push(e);
  }
  for (const [field, recordValidator] of BOX_EXTRAS_VERBATIM_FIELDS) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`boxExtras.${field} could not be read`);
      continue;
    }
    if (r.value === undefined || r.value === null) continue;
    if (typeof r.value !== 'string') {
      errors.push(`boxExtras.${field} must be a verbatim CSS string or null (current BoxExtras/normalizeBoxExtras shape; structured records use ${recordValidator}), got ${describeValue(r.value)}`);
    }
  }
  const fontStyle = safeGet(record, 'fontStyle');
  if (!fontStyle.ok) {
    errors.push('boxExtras.fontStyle could not be read');
  } else if (fontStyle.value !== undefined && fontStyle.value !== null) {
    if (typeof fontStyle.value !== 'string' || !FONT_STYLE_KEYWORDS.includes(fontStyle.value)) {
      errors.push(`boxExtras.fontStyle must be one of ${FONT_STYLE_KEYWORDS.join('|')} (resolver-normalized), got ${describeValue(fontStyle.value)}`);
    }
  }
  // M819 typography trio: resolver always emits normalized keywords on
  // non-null records; null/absent stays the undeclared form (normalizeBoxExtras
  // drops the three), and validateSideRecordContracts' canonical checks pin
  // the declaration so dropping a field from BOX_EXTRAS_FIELDS turns red.
  for (const [field, keywords] of BOX_EXTRAS_TYPOGRAPHY_FIELDS) {
    const keywordField = safeGet(record, field);
    if (!keywordField.ok) {
      errors.push(`boxExtras.${field} could not be read`);
    } else if (keywordField.value !== undefined && keywordField.value !== null) {
      if (typeof keywordField.value !== 'string' || !keywords.includes(keywordField.value)) {
        errors.push(`boxExtras.${field} must be one of ${keywords.join('|')} (resolver-normalized), got ${describeValue(keywordField.value)}`);
      }
    }
  }
  for (const field of BOX_EXTRAS_SHADOW_FIELDS) {
    const shadowField = safeGet(record, field);
    if (!shadowField.ok) {
      errors.push(`boxExtras.${field} could not be read`);
    } else {
      validateShadowLayersFieldInner(shadowField.value, `boxExtras.${field}`, errors, strict);
    }
  }
  const backgroundClip = safeGet(record, 'backgroundClip');
  if (!backgroundClip.ok) {
    errors.push('boxExtras.backgroundClip could not be read');
  } else if (backgroundClip.value !== undefined && backgroundClip.value !== null) {
    if (typeof backgroundClip.value !== 'string' || !BACKGROUND_CLIP_KEYWORDS.includes(backgroundClip.value)) {
      errors.push(`boxExtras.backgroundClip must be one of ${BACKGROUND_CLIP_KEYWORDS.join('|')} (resolver-normalized), got ${describeValue(backgroundClip.value)}`);
    }
  }
  const textFillColor = safeGet(record, 'textFillColor');
  if (!textFillColor.ok) {
    errors.push('boxExtras.textFillColor could not be read');
  } else if (textFillColor.value !== undefined && textFillColor.value !== null) {
    const tfc = textFillColor.value;
    let tfcOk = false;
    if (safeIsArray(tfc)) {
      const lenRes = safeGet(tfc, 'length');
      const len = lenRes.ok ? lenRes.value : -1;
      if (len === 3 || len === 4) {
        tfcOk = true;
        for (let i = 0; i < len; i += 1) {
          const ch = safeGet(tfc, i);
          if (!ch.ok || !isFiniteNumber(ch.value) || ch.value < 0 || ch.value > 1) { tfcOk = false; break; }
        }
      }
    } else if (isPlainRecord(tfc)) {
      // Mirror validateTextStrokeInner's object-color tolerance: a missing
      // channel falls back the way the element-color default does in
      // non-strict mode (normalizeColor4 likewise defaults alpha), while a
      // present channel must be a finite number in [0, 1]. Strict mode
      // requires all four channels below via the closed-shape check.
      tfcOk = true;
      const tfcKeys = safeOwnKeys(tfc);
      for (const channel of TEXT_STROKE_COLOR_FIELDS) {
        if (tfcKeys !== null && !tfcKeys.includes(channel)) {
          if (strict) { tfcOk = false; break; }
          continue;
        }
        const ch = safeGet(tfc, channel);
        if (!ch.ok || !isFiniteNumber(ch.value) || ch.value < 0 || ch.value > 1) { tfcOk = false; break; }
      }
      // M752: object-form fill must be a closed {r,g,b,a} shape in strict
      // mode, mirroring textStroke.color. Producer emits only the array form
      // today; the object form is accepted for symmetry with textStroke, so
      // an undeclared channel key must not slip through strict validation.
      if (tfcOk && strict) {
        const keys = safeOwnKeys(tfc);
        if (keys === null || keys.some((key) => !TEXT_STROKE_COLOR_FIELDS.includes(key))) tfcOk = false;
      }
    }
    if (!tfcOk) {
      errors.push(`boxExtras.textFillColor must be an [r,g,b,a] array or {r,g,b,a} object with finite 0..1 components, got ${describeValue(tfc)}`);
    }
  }
  const clipPathField = safeGet(record, 'clipPath');
  if (!clipPathField.ok) {
    errors.push('boxExtras.clipPath could not be read');
  } else if (clipPathField.value !== undefined) {
    for (const e of validateClipPathInner(clipPathField.value, strict)) errors.push(e);
  }
  const transformOrigin = safeGet(record, 'transformOrigin');
  if (!transformOrigin.ok) {
    errors.push('boxExtras.transformOrigin could not be read');
  } else if (transformOrigin.value !== undefined) {
    const result = validateBoxExtrasTransformOriginInner(transformOrigin.value, strict);
    for (const e of result.errors) errors.push(e);
  }
  const backgroundLayers = safeGet(record, 'backgroundLayers');
  if (!backgroundLayers.ok) {
    errors.push('boxExtras.backgroundLayers could not be read');
  } else if (backgroundLayers.value !== undefined && backgroundLayers.value !== null) {
    for (const e of validateBackgroundLayersInner(backgroundLayers.value)) errors.push(e);
  }
  for (const e of validateShallowBoxExtrasFieldsInner(record, strict)) errors.push(e);
  return { ok: errors.length === 0, errors };
}

const BACKGROUND_LAYER_GRADIENT_KIND_FIELDS = Object.freeze(['type', 'kind', 'gradientType']);
const MAX_BACKGROUND_LAYERS = 4096;

/**
 * backgroundLayers 图层形校验（内部，M724）：只接受数组（或调用方已排除
 * 的 null/缺席）。每层须为普通对象、`type` 须为字符串；gradient 层须带
 * 普通对象 `gradient`，kind 载体（type/kind/gradientType）中可读出的
 * 非空字符串至多一种取值——载体冲突（含 type 与 kind 一 conic 一 linear）
 * 判红；url 层须带非空字符串 `url`；其它 type（含 air-assembly 的
 * `conic-gradient` 不支持标记）仅校验 type 为字符串。conic 元数据本身
 * 合法。 hostile 读取转为结构化错误，永不抛错。
 */
function validateBackgroundLayersInner(layers) {
  const errors = [];
  if (!safeIsArray(layers)) {
    errors.push(`boxExtras.backgroundLayers must be an array or null, got ${describeValue(layers)}`);
    return errors;
  }
  const lengthRes = safeGet(layers, 'length');
  const length = lengthRes.ok && Number.isInteger(lengthRes.value) && lengthRes.value >= 0 ? lengthRes.value : -1;
  if (length < 0) {
    errors.push('boxExtras.backgroundLayers length could not be read');
    return errors;
  }
  if (length > MAX_BACKGROUND_LAYERS) {
    errors.push(`boxExtras.backgroundLayers has ${length} entries, exceeding the supported limit ${MAX_BACKGROUND_LAYERS}`);
    return errors;
  }
  for (let i = 0; i < length; i += 1) {
    const label = `boxExtras.backgroundLayers[${i}]`;
    const entry = safeGet(layers, i);
    if (!entry.ok) {
      errors.push(`${label} could not be read`);
      continue;
    }
    const layer = entry.value;
    if (!isPlainRecord(layer)) {
      errors.push(`${label} must be a plain layer object, got ${describeValue(layer)}`);
      continue;
    }
    const typeRes = safeGet(layer, 'type');
    if (!typeRes.ok) {
      errors.push(`${label}.type could not be read`);
      continue;
    }
    if (typeof typeRes.value !== 'string' || typeRes.value === '') {
      errors.push(`${label}.type must be a non-empty string, got ${describeValue(typeRes.value)}`);
      continue;
    }
    if (typeRes.value === 'gradient') {
      const gradientRes = safeGet(layer, 'gradient');
      if (!gradientRes.ok) {
        errors.push(`${label}.gradient could not be read`);
        continue;
      }
      if (!isPlainRecord(gradientRes.value)) {
        errors.push(`${label}.gradient must be a plain object, got ${describeValue(gradientRes.value)}`);
        continue;
      }
      const declaredKinds = new Set();
      let kindUnreadable = false;
      for (const field of BACKGROUND_LAYER_GRADIENT_KIND_FIELDS) {
        const kindRes = safeGet(gradientRes.value, field);
        if (!kindRes.ok) {
          kindUnreadable = true;
          continue;
        }
        if (typeof kindRes.value === 'string' && kindRes.value.trim() !== '') {
          declaredKinds.add(kindRes.value.trim().toLowerCase());
        }
      }
      if (kindUnreadable) errors.push(`${label}.gradient kind could not be read`);
      if (declaredKinds.size > 1) {
        errors.push(`${label}.gradient kind carriers conflict (${[...declaredKinds].join(' vs ')}); declare the gradient kind on exactly one carrier`);
      }
      continue;
    }
    if (typeRes.value === 'url') {
      const urlRes = safeGet(layer, 'url');
      if (!urlRes.ok) {
        errors.push(`${label}.url could not be read`);
      } else if (typeof urlRes.value !== 'string' || urlRes.value === '') {
        errors.push(`${label}.url must be a non-empty string, got ${describeValue(urlRes.value)}`);
      }
    }
  }
  return errors;
}

/**
 * 校验 BoxExtras 旁路记录（resolver getBoxExtras 输出形 + air-runtime
 * normalizeBoxExtras 归一化形的并集）。
 * BoxExtras 是 textStroke 与 animation / transition 的实际容器：textStroke
 * 仅在声明或继承生效时出现，按 textStroke 契约校验（同时接受 resolver 对象
 * 色形与归一化数组色形）；animation / transition 现行一律为序列化字符串或
 * null（resolver 级联序列化与 normalizeBoxExtras 都只保留字符串），结构化
 * 对象不是合法 BoxExtras 值——结构化 animation / transition 分别用
 * validateAnimationRecord / validateTransitionRecord 校验。backgroundLayers
 * 由 normalizeBoxExtras 恒发（数组或 null），按图层形校验（M724）：数组
 * 元素须为普通对象且 type 为字符串，gradient 层 kind 载体不得冲突，
 * url 层须带非空 url；conic 元数据本身合法。fontStyle 按
 * FONT_STYLE_KEYWORDS 枚举校验（resolver 恒发的规范输出，null/缺席视为
 * 未声明；注意 normalizeBoxExtras 当前丢弃 fontStyle，缺席合法）。
 * whiteSpace / wordBreak / overflowWrap 同按各自枚举逐字段校验
 * （WHITE_SPACE_KEYWORDS / WORD_BREAK_KEYWORDS / OVERFLOW_WRAP_KEYWORDS，
 * M819；normalizeBoxExtras 当前丢弃三者，缺席合法）。boxShadow /
 * textShadow（M819）仅在非空 effective 时出现，按 parseShadowList 图层
 * 数组校验（缺失几何/颜色按回退容忍，strict 下闭合形状）。
 * transformOrigin 是加性槽位名（不在 BOX_EXTRAS_FIELDS 内），出现时同时
 * 接受 resolver 的标记形 `{ x, y, z }` 与像素形 `{ x, y }`。
 * strict 模式下未知字段（含与 BOX_EXTRAS_FIELDS 分离的 transformOrigin 槽）
 * 按声明表检查。objectFit / objectPosition / filter / backdropFilter /
 * fontVariantNumeric 按 M804 校验规范值域（resolver 规范输出形才接受；
 * 严格模式另外闭合 filter/drop-shadow 条目形状），详见各校验器。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateBoxExtrasRecord(record, options) {
  try {
    return validateBoxExtrasInner(record, readStrict(options));
  } catch {
    return { ok: false, errors: ['boxExtras: hostile input could not be validated'] };
  }
}

/**
 * Validate a symbolic clip-path record (parseClipPath output, M775).
 * null/undefined means no clip-path and passes. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateClipPathRecord(record, options) {
  try {
    const errors = validateClipPathInner(record, readStrict(options));
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['clipPath: hostile input could not be validated'] };
  }
}

/**
 * Validate resolved clip geometry (resolveClipPathForBox output, M775).
 * null/undefined means unresolved and passes. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateResolvedClipPathRecord(record, options) {
  try {
    const errors = validateResolvedClipPathInner(record, readStrict(options));
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['resolvedClipPath: hostile input could not be validated'] };
  }
}

/**
 * Validate a clipBox reference box { x, y, w, h } (M775): finite numbers, w/h > 0.
 * null/undefined means no box and passes. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateClipBoxRecord(record, options) {
  try {
    const errors = validateClipBoxInner(record, readStrict(options));
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['clipBox: hostile input could not be validated'] };
  }
}

/**
 * Validate the explicit clip geometry computed channel (M240):
 * `{ resolvedClipPath, clipBox }` — the derived geometry pair that left the
 * BoxExtras contract (layout-box dependent values with no rev0 side slot).
 * Both fields are optional / null-able; strict mode closes the shape against
 * CLIP_GEOMETRY_FIELDS so retired BoxExtras names cannot ride here. Never
 * throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateClipGeometryRecord(record, options) {
  try {
    const strict = readStrict(options);
    const errors = [];
    if (record === null || record === undefined) return { ok: true, errors };
    if (!isPlainRecord(record)) {
      errors.push(`clipGeometry must be a plain object, null, or undefined, got ${describeValue(record)}`);
      return { ok: false, errors };
    }
    checkUnknownFields(record, CLIP_GEOMETRY_FIELDS, 'clipGeometry', strict, errors);
    const resolved = safeGet(record, 'resolvedClipPath');
    if (!resolved.ok) errors.push('clipGeometry.resolvedClipPath could not be read');
    else if (resolved.value !== undefined) {
      for (const e of validateResolvedClipPathInner(resolved.value, strict)) errors.push(e);
    }
    const box = safeGet(record, 'clipBox');
    if (!box.ok) errors.push('clipGeometry.clipBox could not be read');
    else if (box.value !== undefined) {
      for (const e of validateClipBoxInner(box.value, strict)) errors.push(e);
    }
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['clipGeometry: hostile input could not be validated'] };
  }
}

// M804 shallow BoxExtras value validators (objectFit / objectPosition /
// filter / backdropFilter / fontVariantNumeric). Each mirror below is a
// local re-derivation of the air-style producer grammar (parseFilterList,
// parseFontVariantNumeric, parseObjectPosition, resolver object-fit
// normalization) because air-contracts cannot depend on air-style; the
// producer parity tests in test/air-contracts/ pin the mirror against the
// real parsers. All seven fields share the same BoxExtras framing:
// null/undefined = absent, and a normalized (resolver) output that is not
// string-or-null / array-or-null is rejected in both modes (the value
// domain checks below are mode-independent; strict only adds the
// closed-shape unknown-field checks on filter/drop-shadow entries).

function splitObjectPositionTokens(value) {
  const tokens = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && i + 1 < value.length) {
        current += value[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function hasDoubleWhitespaceAtDepthZero(value) {
  let depth = 0;
  let prevWasWhitespace = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '(') {
      depth += 1;
      prevWasWhitespace = false;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      prevWasWhitespace = false;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (prevWasWhitespace) return true;
      prevWasWhitespace = true;
      continue;
    }
    prevWasWhitespace = false;
  }
  return false;
}

function parseObjectPositionLengthToken(token) {
  const match = OBJECT_POSITION_LENGTH_RE.exec(token);
  if (!match) return false;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return false;
  const unit = match[2].toLowerCase();
  if (unit === '') return value === 0;
  return OBJECT_POSITION_LENGTH_UNITS.includes(unit);
}

function isCanonicalObjectPositionComponent(component) {
  if (typeof component !== 'string' || component === '') return false;
  const low = component.toLowerCase();
  if (OBJECT_POSITION_KEYWORDS.includes(low)) return low === component;
  const mathStart = low.startsWith('calc(') || low.startsWith('clamp(') || low.startsWith('min(') || low.startsWith('max(');
  if (mathStart) {
    // Producer keeps math tokens verbatim (case preserved); the expression
    // check is the local interval math checker (validity only: object-position
    // accepts provably-negative lengths).
    return checkMathExpressionLocal(component).valid;
  }
  return parseObjectPositionLengthToken(component);
}

function validateObjectFitInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string' || !OBJECT_FIT_KEYWORDS.includes(value)) {
    errors.push(`${label} must be one of ${OBJECT_FIT_KEYWORDS.join('|')} (resolver-normalized) or null, got ${describeValue(value)}`);
  }
}

function validateObjectPositionInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    errors.push(`${label} must be a canonical 'x y' string (parseObjectPosition output) or null, got ${describeValue(value)}`);
    return;
  }
  if (value.trim() === '') {
    errors.push(`${label} must be a canonical 'x y' string (parseObjectPosition output) or null, got ${describeValue(value)}`);
    return;
  }
  // Canonical producer output is single-space-joined ('10px 20%' etc.),
  // but the math-expression branch keeps the producer token verbatim, so
  // internal whitespace inside calc()/min()/clamp() survives (e.g.
  // 'calc(100%  -  10px) 50%'). Only double whitespace at depth 0 is a
  // pre-normalization separator form and rejects.
  if (value !== value.trim() || hasDoubleWhitespaceAtDepthZero(value)) {
    errors.push(`${label} must be a canonical 'x y' string (parseObjectPosition output) or null, got ${describeValue(value)}`);
    return;
  }
  const parts = splitObjectPositionTokens(value);
  if (parts.length !== 2) {
    errors.push(`${label} must contain exactly two components (parseObjectPosition output), got ${describeValue(value)}`);
    return;
  }
  const [x, y] = parts;
  if (!isCanonicalObjectPositionComponent(x) || !isCanonicalObjectPositionComponent(y)) {
    errors.push(`${label} components must be resolver-normalized keywords/lengths (parseObjectPosition output), got ${describeValue(value)}`);
    return;
  }
  const xLow = x.toLowerCase();
  const yLow = y.toLowerCase();
  const xIsH = xLow === 'left' || xLow === 'right';
  const xIsV = xLow === 'top' || xLow === 'bottom';
  const yIsH = yLow === 'left' || yLow === 'right';
  const yIsV = yLow === 'top' || yLow === 'bottom';
  if ((xIsH && yIsH) || (xIsV && yIsV) || xIsV || yIsH) {
    errors.push(`${label} components are on the wrong axes (parseObjectPosition output), got ${describeValue(value)}`);
  }
}

function validateFilterColorInner(color, label, errors, strict) {
  if (!isPlainRecord(color)) {
    errors.push(`${label} must be a plain { r, g, b, a } color, got ${describeValue(color)}`);
    return;
  }
  checkUnknownFields(color, TEXT_STROKE_COLOR_FIELDS, label, strict, errors);
  const keys = safeOwnKeys(color);
  if (keys === null) {
    errors.push(`${label} fields could not be inspected`);
    return;
  }
  for (const channel of TEXT_STROKE_COLOR_FIELDS) {
    if (!keys.includes(channel)) {
      errors.push(`${label}.${channel} is required`);
      continue;
    }
    const r = safeGet(color, channel);
    if (!r.ok) errors.push(`${label}.${channel} could not be read`);
    else if (!isFiniteNumber(r.value) || r.value < 0 || r.value > 1) {
      errors.push(`${label}.${channel} must be a finite number in [0, 1], got ${describeValue(r.value)}`);
    }
  }
}

function validateFilterFunctionInner(fn, label, errors, strict) {
  if (!isPlainRecord(fn)) {
    errors.push(`${label} must be a plain filter function object, got ${describeValue(fn)}`);
    return;
  }
  const typeRes = safeGet(fn, 'type');
  if (!typeRes.ok) {
    errors.push(`${label}.type could not be read`);
    return;
  }
  const type = typeRes.value;
  if (type === 'blur' || type === 'hue-rotate' || FILTER_ADJUST_TYPES.includes(type)) {
    checkUnknownFields(fn, FILTER_VALUE_FIELDS, label, strict, errors);
    const valueRes = safeGet(fn, 'value');
    if (!valueRes.ok) {
      errors.push(`${label}.value could not be read`);
      return;
    }
    if (!isFiniteNumber(valueRes.value)) {
      errors.push(`${label}.value must be a finite number, got ${describeValue(valueRes.value)}`);
      return;
    }
    if (type === 'blur' && valueRes.value < 0) {
      errors.push(`${label}.value must be non-negative for blur radii, got ${describeValue(valueRes.value)}`);
    }
    if (FILTER_ADJUST_TYPES.includes(type) && valueRes.value < 0) {
      errors.push(`${label}.value must be non-negative for ${type}() adjustments, got ${describeValue(valueRes.value)}`);
    }
    if (FILTER_CLAMPED_TYPES.includes(type) && valueRes.value > 1) {
      errors.push(`${label}.value must be clamped to [0, 1] for ${type}() (producer clamps), got ${describeValue(valueRes.value)}`);
    }
    return;
  }
  if (type === 'url') {
    checkUnknownFields(fn, FILTER_URL_FIELDS, label, strict, errors);
    const urlRes = safeGet(fn, 'url');
    if (!urlRes.ok) errors.push(`${label}.url could not be read`);
    else if (typeof urlRes.value !== 'string' || urlRes.value === '') {
      errors.push(`${label}.url must be a non-empty string, got ${describeValue(urlRes.value)}`);
    }
    return;
  }
  if (type === 'drop-shadow') {
    checkUnknownFields(fn, FILTER_DROP_SHADOW_FIELDS, label, strict, errors);
    for (const field of ['offsetX', 'offsetY']) {
      const r = safeGet(fn, field);
      if (!r.ok) errors.push(`${label}.${field} could not be read`);
      else if (!isFiniteNumber(r.value)) {
        errors.push(`${label}.${field} must be a finite number (px), got ${describeValue(r.value)}`);
      }
    }
    const blurRes = safeGet(fn, 'blur');
    if (!blurRes.ok) errors.push(`${label}.blur could not be read`);
    else if (!isNonNegativeFinite(blurRes.value)) {
      errors.push(`${label}.blur must be a finite non-negative number (px), got ${describeValue(blurRes.value)}`);
    }
    const colorRes = safeGet(fn, 'color');
    if (!colorRes.ok) errors.push(`${label}.color could not be read`);
    else validateFilterColorInner(colorRes.value, `${label}.color`, errors, strict);
    return;
  }
  errors.push(`${label}.type must be one of blur|hue-rotate|${FILTER_ADJUST_TYPES.join('|')}|url|drop-shadow (parseFilterList output), got ${describeValue(type)}`);
}

function validateFilterChainInner(chain, label, errors, strict) {
  if (chain === null || chain === undefined) return;
  if (!safeIsArray(chain)) {
    errors.push(`${label} must be an array of filter functions (parseFilterList output) or null, got ${describeValue(chain)}`);
    return;
  }
  const lengthRes = safeGet(chain, 'length');
  const length = lengthRes.ok && Number.isInteger(lengthRes.value) && lengthRes.value >= 0 ? lengthRes.value : -1;
  if (length < 0) {
    errors.push(`${label} length could not be read`);
    return;
  }
  if (length > MAX_FILTER_FUNCTIONS) {
    errors.push(`${label} has ${length} entries, exceeding the supported limit ${MAX_FILTER_FUNCTIONS}`);
    return;
  }
  for (let i = 0; i < length; i += 1) {
    const itemLabel = `${label}[${i}]`;
    const entry = safeGet(chain, i);
    if (!entry.ok) {
      errors.push(`${itemLabel} could not be read`);
      continue;
    }
    validateFilterFunctionInner(entry.value, itemLabel, errors, strict);
  }
}

function validateFontVariantNumericInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (!safeIsArray(value)) {
    errors.push(`${label} must be a keyword array (parseFontVariantNumeric output) or null, got ${describeValue(value)}`);
    return;
  }
  const lengthRes = safeGet(value, 'length');
  const length = lengthRes.ok && Number.isInteger(lengthRes.value) && lengthRes.value >= 0 ? lengthRes.value : -1;
  if (length < 0) {
    errors.push(`${label} length could not be read`);
    return;
  }
  if (length > MAX_FONT_VARIANT_NUMERIC_TOKENS) {
    errors.push(`${label} has ${length} entries, exceeding the supported limit ${MAX_FONT_VARIANT_NUMERIC_TOKENS}`);
    return;
  }
  if (length === 0) {
    errors.push(`${label} must contain at least one keyword (undeclared uses ['normal'] or null)`);
    return;
  }
  const seen = new Set();
  for (let i = 0; i < length; i += 1) {
    const itemLabel = `${label}[${i}]`;
    const entry = safeGet(value, i);
    if (!entry.ok) {
      errors.push(`${itemLabel} could not be read`);
      continue;
    }
    const keyword = entry.value;
    if (
      typeof keyword !== 'string'
      || !FONT_VARIANT_NUMERIC_KEYWORDS.includes(keyword)
      || seen.has(keyword)
    ) {
      errors.push(`${itemLabel} must be a unique lowercase font-variant-numeric keyword, got ${describeValue(keyword)}`);
      continue;
    }
    seen.add(keyword);
  }
  if (seen.has('normal') && length > 1) {
    errors.push(`${label} 'normal' cannot be combined with other keywords`);
  }
  for (const [a, b] of FONT_VARIANT_NUMERIC_CONFLICTS) {
    if (seen.has(a) && seen.has(b)) {
      errors.push(`${label} conflicting keywords ${a} and ${b} cannot be combined`);
    }
  }
}

// M858: table style keywords + border-spacing lengths, and background
// size/position token lists. The real producer today is the air-vnode
// CSSStyleDeclaration longhand store (style.mjs via inline-core-adapter.mjs,
// Rust longhand grammar in inline_grammar.rs: borderSpacing is 1-2
// non-negative length tokens without '%' or 'auto'; tableLayout /
// borderCollapse / captionSide / emptyCells are single lowercase keywords;
// backgroundSize is per-layer 1-2 tokens with cover/contain alone on a
// layer; backgroundPosition / backgroundPositionX/Y are per-layer 1-4
// keyword/length-percent tokens). air-style expandBackground drops the
// size/position tokens and the resolver emits none of the seven through
// getBoxExtras, so these mirrors validate the author-stored strings on
// the additive BoxExtras slots; absent/null stays the undeclared form.
// Length tokens mirror the producer parseLength grammar via the existing
// object-position length check (number + px/%/em/rem/vw/vh or bare 0, no
// exponent, unit case-insensitive); math tokens keep the producer token
// verbatim but must pass the local interval math checker (validity only,
// matching parseObjectPosition).
const TABLE_KEYWORDS_BY_FIELD = Object.freeze({
  tableLayout: TABLE_LAYOUT_KEYWORDS,
  borderCollapse: BORDER_COLLAPSE_KEYWORDS,
  captionSide: CAPTION_SIDE_KEYWORDS,
  emptyCells: EMPTY_CELLS_KEYWORDS,
});
const MAX_BACKGROUND_TOKEN_LAYERS = 4096;
const MAX_BACKGROUND_TOKEN_VALUE_LENGTH = 8192;

function splitBackgroundTokenLayers(value) {
  const layers = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && i + 1 < value.length) {
        current += value[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      layers.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  layers.push(current);
  return layers;
}

function isBackgroundLengthPercentToken(token, allowPercent) {
  if (typeof token !== 'string' || token === '') return false;
  const low = token.toLowerCase();
  if (low.startsWith('calc(') || low.startsWith('clamp(') || low.startsWith('min(') || low.startsWith('max(')) {
    if (!allowPercent && token.includes('%')) return false;
    return checkMathExpressionLocal(token).valid;
  }
  if (!parseObjectPositionLengthToken(token)) return false;
  if (!allowPercent && token.endsWith('%')) return false;
  return true;
}

function isNonNegativeBackgroundToken(token, allowPercent) {
  if (!isBackgroundLengthPercentToken(token, allowPercent)) return false;
  const low = token.toLowerCase();
  if (low.startsWith('calc(') || low.startsWith('clamp(') || low.startsWith('min(') || low.startsWith('max(')) {
    return !checkMathExpressionLocal(token).provablyNegative;
  }
  const match = OBJECT_POSITION_LENGTH_RE.exec(token);
  return match !== null && Number(match[1]) >= 0;
}

function validateTableKeywordInner(value, label, errors, keywords) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string' || !keywords.includes(value)) {
    errors.push(`${label} must be one of ${keywords.join('|')} (resolver-normalized) or null, got ${describeValue(value)}`);
  }
}

function validateBorderSpacingInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    errors.push(`${label} must be one or two non-negative length tokens or null, got ${describeValue(value)}`);
    return;
  }
  if (value.length > MAX_BACKGROUND_TOKEN_VALUE_LENGTH) {
    errors.push(`${label} exceeds the supported length ${MAX_BACKGROUND_TOKEN_VALUE_LENGTH}`);
    return;
  }
  const tokens = splitObjectPositionTokens(value.trim());
  if (tokens.length < 1 || tokens.length > 2 || tokens.some((token) => !isNonNegativeBackgroundToken(token, false))) {
    errors.push(`${label} must be one or two non-negative length tokens (no percentage, no auto), got ${describeValue(value)}`);
  }
}

function validateBackgroundSizeInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    errors.push(`${label} must be a background-size token list or null, got ${describeValue(value)}`);
    return;
  }
  if (value.length > MAX_BACKGROUND_TOKEN_VALUE_LENGTH) {
    errors.push(`${label} exceeds the supported length ${MAX_BACKGROUND_TOKEN_VALUE_LENGTH}`);
    return;
  }
  const layers = splitBackgroundTokenLayers(value);
  if (layers.length < 1 || layers.length > MAX_BACKGROUND_TOKEN_LAYERS) {
    errors.push(`${label} must contain 1..${MAX_BACKGROUND_TOKEN_LAYERS} layers, got ${layers.length}`);
    return;
  }
  for (let i = 0; i < layers.length; i += 1) {
    const layerLabel = `${label}[${i}]`;
    const tokens = splitObjectPositionTokens(layers[i].trim());
    if (tokens.length === 1) {
      const token = tokens[0];
      const low = token.toLowerCase();
      if (BACKGROUND_SIZE_KEYWORDS.includes(low)) {
        if (low !== token) {
          errors.push(`${layerLabel} keywords must be canonical lowercase (producer stores author strings; canonical records are lowercase), got ${describeValue(token)}`);
        }
        continue;
      }
      if (!isBackgroundLengthPercentToken(token, true)) {
        errors.push(`${layerLabel} must be auto|cover|contain or a length/percentage token, got ${describeValue(token)}`);
      }
      continue;
    }
    if (tokens.length === 2) {
      const bad = tokens.some((token) => {
        const low = token.toLowerCase();
        return (low === 'cover' || low === 'contain')
          || (low === 'auto' ? low !== token : !isBackgroundLengthPercentToken(token, true));
      });
      if (bad) {
        errors.push(`${layerLabel} must be two auto/length/percentage tokens (cover/contain cannot combine), got ${describeValue(layers[i].trim())}`);
      }
      continue;
    }
    errors.push(`${layerLabel} must contain one or two size tokens, got ${describeValue(layers[i].trim())}`);
  }
}

function validateBackgroundPositionInner(value, label, errors) {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') {
    errors.push(`${label} must be a background-position token list or null, got ${describeValue(value)}`);
    return;
  }
  if (value.length > MAX_BACKGROUND_TOKEN_VALUE_LENGTH) {
    errors.push(`${label} exceeds the supported length ${MAX_BACKGROUND_TOKEN_VALUE_LENGTH}`);
    return;
  }
  const layers = splitBackgroundTokenLayers(value);
  if (layers.length < 1 || layers.length > MAX_BACKGROUND_TOKEN_LAYERS) {
    errors.push(`${label} must contain 1..${MAX_BACKGROUND_TOKEN_LAYERS} layers, got ${layers.length}`);
    return;
  }
  for (let i = 0; i < layers.length; i += 1) {
    const layerLabel = `${label}[${i}]`;
    const tokens = splitObjectPositionTokens(layers[i].trim());
    if (tokens.length < 1 || tokens.length > 4) {
      errors.push(`${layerLabel} must contain one to four position tokens, got ${describeValue(layers[i].trim())}`);
      continue;
    }
    const bad = tokens.some((token) => {
      const low = token.toLowerCase();
      return !(BACKGROUND_POSITION_KEYWORDS.includes(low) || isBackgroundLengthPercentToken(token, true));
    });
    if (bad) {
      errors.push(`${layerLabel} tokens must be position keywords or length/percentage tokens, got ${describeValue(layers[i].trim())}`);
    }
  }
}

function validateTableStyleFieldsInner(record, label, errors) {
  for (const field of TABLE_STYLE_FIELDS) {
    const r = safeGet(record, field);
    if (!r.ok) {
      errors.push(`${label}.${field} could not be read`);
      continue;
    }
    if (field === 'borderSpacing') {
      validateBorderSpacingInner(r.value, `${label}.${field}`, errors);
    } else {
      validateTableKeywordInner(r.value, `${label}.${field}`, errors, TABLE_KEYWORDS_BY_FIELD[field]);
    }
  }
}

function validateShallowBoxExtrasFieldsInner(record, strict) {
  const errors = [];
  const objectFit = safeGet(record, 'objectFit');
  if (!objectFit.ok) errors.push('boxExtras.objectFit could not be read');
  else validateObjectFitInner(objectFit.value, 'boxExtras.objectFit', errors);
  const objectPosition = safeGet(record, 'objectPosition');
  if (!objectPosition.ok) errors.push('boxExtras.objectPosition could not be read');
  else validateObjectPositionInner(objectPosition.value, 'boxExtras.objectPosition', errors);
  const filter = safeGet(record, 'filter');
  if (!filter.ok) errors.push('boxExtras.filter could not be read');
  else validateFilterChainInner(filter.value, 'boxExtras.filter', errors, strict);
  const backdropFilter = safeGet(record, 'backdropFilter');
  if (!backdropFilter.ok) errors.push('boxExtras.backdropFilter could not be read');
  else validateFilterChainInner(backdropFilter.value, 'boxExtras.backdropFilter', errors, strict);
  const fontVariantNumeric = safeGet(record, 'fontVariantNumeric');
  if (!fontVariantNumeric.ok) errors.push('boxExtras.fontVariantNumeric could not be read');
  else validateFontVariantNumericInner(fontVariantNumeric.value, 'boxExtras.fontVariantNumeric', errors);
  return errors;
}

/**
 * Validate the resolver-normalized object-fit keyword (M804):
 * 'fill' | 'contain' | 'cover' | 'none' | 'scale-down' or null/undefined.
 * Never throws.
 *
 * @param {*} value
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateObjectFitRecord(value, options) {
  try {
    const errors = [];
    validateObjectFitInner(value, 'objectFit', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['objectFit: hostile input could not be validated'] };
  }
}

/**
 * Validate a canonical parseObjectPosition output 'x y' (M804): exactly two
 * resolver-normalized components (keywords lowercase; lengths keep the
 * producer token verbatim). null/undefined means no position and passes.
 * Never throws.
 *
 * @param {*} value
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateObjectPositionRecord(value, options) {
  try {
    const errors = [];
    validateObjectPositionInner(value, 'objectPosition', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['objectPosition: hostile input could not be validated'] };
  }
}

/**
 * Validate one parsed filter function from parseFilterList output (M804):
 * `{ type:'blur'|'hue-rotate', value }`, `{ type:'brightness'|...|'sepia',
 * value }` (clamped types within [0, 1]), `{ type:'url', url }`, or
 * `{ type:'drop-shadow', offsetX, offsetY, blur, color:{r,g,b,a} }`.
 * null/undefined passes. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateFilterFunctionRecord(record, options) {
  try {
    const errors = [];
    if (record !== null && record !== undefined) {
      validateFilterFunctionInner(record, 'filterFunction', errors, readStrict(options));
    }
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['filterFunction: hostile input could not be validated'] };
  }
}

/**
 * Validate a filter/background-filter function chain (M804): an array of
 * parseFilterList function objects, empty for none/invalid/unset, or
 * null/undefined. Never throws.
 *
 * @param {*} chain
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateFilterChainRecord(chain, options) {
  try {
    const errors = [];
    validateFilterChainInner(chain, 'filterChain', errors, readStrict(options));
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['filterChain: hostile input could not be validated'] };
  }
}

/**
 * Validate a font-variant-numeric keyword array (M804, parseFontVariantNumeric
 * output): unique lowercase keywords, 'normal' alone, and no conflicting
 * pairs. null/undefined means undeclared and passes. Never throws.
 *
 * @param {*} value
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateFontVariantNumericRecord(value, options) {
  try {
    const errors = [];
    validateFontVariantNumericInner(value, 'fontVariantNumeric', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['fontVariantNumeric: hostile input could not be validated'] };
  }
}

/**
 * Validate one parseShadowList layer (M819): `{ offsetX, offsetY, blur,
 * spread, color: {r,g,b,a}, inset }` with finite geometry, non-negative
 * blur, 0..1 color channels and a boolean inset flag. Missing fields fall
 * back the way the producer's currentColor/geometry defaults do; strict
 * mode closes the layer and color shapes. null/undefined passes. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateShadowLayerRecord(record, options) {
  try {
    const errors = [];
    if (record !== null && record !== undefined) {
      validateShadowLayerInner(record, 'shadowLayer', errors, readStrict(options));
    }
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['shadowLayer: hostile input could not be validated'] };
  }
}

/**
 * Validate a parseShadowList layer array (M819): `boxShadow` / `textShadow`
 * BoxExtras values, emitted only when non-empty effective.
 * null/undefined means no shadows and passes. Never throws.
 *
 * @param {*} layers
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateShadowLayersRecord(layers, options) {
  try {
    const errors = [];
    validateShadowLayersFieldInner(layers, 'shadowLayers', errors, readStrict(options));
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['shadowLayers: hostile input could not be validated'] };
  }
}

/**
 * Validate a table style side record (M858): `{ tableLayout, borderCollapse,
 * borderSpacing, captionSide, emptyCells }` — lowercase keyword enums plus a
 * border-spacing of one or two non-negative length tokens (no percentage, no
 * auto, mirroring the air-vnode inline longhand grammar via
 * inline-core-adapter.mjs). Every field is optional;
 * null/undefined means undeclared and passes. Strict mode closes the shape
 * against TABLE_STYLE_FIELDS. Never throws.
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTableStyleRecord(record, options) {
  try {
    const strict = readStrict(options);
    const errors = [];
    if (record === null || record === undefined) return { ok: true, errors };
    if (!isPlainRecord(record)) {
      errors.push(`tableStyle must be a plain object, null, or undefined, got ${describeValue(record)}`);
      return { ok: false, errors };
    }
    checkUnknownFields(record, TABLE_STYLE_FIELDS, 'tableStyle', strict, errors);
    validateTableStyleFieldsInner(record, 'tableStyle', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['tableStyle: hostile input could not be validated'] };
  }
}

/**
 * Validate a background-size token list (M858): comma-separated layers, each
 * one token (`auto` | `cover` | `contain` canonical lowercase, or a
 * length/percentage token) or two `auto`/length/percentage tokens
 * (cover/contain never combine). null/undefined means undeclared. Never throws.
 *
 * @param {*} value
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateBackgroundSizeRecord(value, options) {
  try {
    const errors = [];
    validateBackgroundSizeInner(value, 'backgroundSize', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['backgroundSize: hostile input could not be validated'] };
  }
}

/**
 * Validate a background-position token list (M858): comma-separated layers,
 * each one to four keyword/length/percentage tokens (including the CSS
 * 4-value edge+offset form). null/undefined means undeclared. Never throws.
 *
 * @param {*} value
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateBackgroundPositionRecord(value, options) {
  try {
    const errors = [];
    validateBackgroundPositionInner(value, 'backgroundPosition', errors);
    return { ok: errors.length === 0, errors };
  } catch {
    return { ok: false, errors: ['backgroundPosition: hostile input could not be validated'] };
  }
}
