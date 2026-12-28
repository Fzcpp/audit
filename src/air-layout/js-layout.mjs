/**
 * air-layout 确定性纯 JS CSS 布局引擎（第一版）。
 *
 * 输入：任意节点树 + `getStyleRecord(node)`（返回 air-contracts 的 80-word StyleRecord，
 * 返回 null/undefined 时按 `createStyleRecord()` 默认值处理）。M794 起 `styleOf(node)`
 * 是 `getStyleRecord` 的等价别名（runtime 的注入名），两者同时给出时 `getStyleRecord`
 * 优先；两者都缺省时走默认样式源：依次探查节点字段 `styleRecord`（boot/doc-sync 盖章的
 * 计算记录）> `record`（测试夹具/mountir 形状）> `style`，仅当候选值是真实 StyleRecord
 * 形状（ArrayBuffer / TypedArray 视图 / `{buffer,f32,u32}`）时采用，字符串 style、
 * CSSStyleDeclaration 类对象与其它垃圾值回落到契约默认快照。显式 getter 的返回值不做
 * 形状过滤（与既存行为一致），默认路径的过滤只作用于节点字段探查。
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
 *   auto margin 标记按以下渠道接受（按位 OR 合并，均为可选）：
 *     1. StyleRecord 的 MT/ML/MR/MB float 槽位写入 NaN 作为 auto 标记；
 *     2. style 记录对象或节点 `node.style` / `node.styleRecord` 上的字符串形式
 *        （`marginLeft: 'auto'`、`margin: '0 auto'`、`style: 'margin-left: auto'`、CSSStyleDeclaration
 *        `getPropertyValue` 或 `cssText`）；
 *     3. `layoutTree(root, { getMarginAuto(node) })`  hook：返回对象（`{ left: true }` /
 *        `marginLeft: 'auto'` / `{ margin: '0 auto' }`）、布尔 `true`（四边）、数组（CSS 1–4 值顺序或
 *        边名列表）或字符串（`'auto 0'` 简写 / `'left right'` 边名列表）。
 *   行为：块流（root/flow-block）定宽盒的左右 auto margin 吸收剩余空间（双边居中、单边推右/推左；
 *   剩余 ≤0 时按 0）；width:auto 时 auto margin 为 0（块级垂直 auto margin 一律按 0）。flex 行/列
 *   主轴与交叉轴 auto margin 在 flex 伸缩结算后吸收正向剩余空间（先于 justify-content / align-items，
 *   并阻止交叉轴 stretch），负剩余按 0。absolute/fixed 在尺寸确定且左右或上下 inset 均非 auto 时，
 *   由 auto margin 吸收方程剩余空间（负剩余按 0）。grid 项在各自网格区域内按同一规则吸收剩余。
 *   flex/grid 的 auto margin 不参与轨道/主轴基准尺寸（按 0 计）。
 * - 长度单位：PX、PCT（百分比相对包含块内容宽/高；高度百分比在包含块高度不确定时为 auto）、
 *   EM（相对自身 fontSize）/ REM（相对根元素计算 font-size，经 `options.getRootFontSize(node)`
 *   或 `options.rootFontSize` 注入，缺省取布局根节点样式记录的 FONT_SIZE，再缺省 16px）/
 *   VW / VH；AUTO / NONE（max-* 默认 UNIT.NONE）视为无约束。
 * - 根字号：`layoutTree(root, { ..., getRootFontSize?, rootFontSize? })`；与 air-style
 *   StyleResolver 集成时可传 `getRootFontSize: (n) => resolver.getRootFontSize(n, { viewport })`，
 *   或在布局根节点即根元素时由根节点计算后的 FONT_SIZE 自动取得（覆盖根 font-size 的 calc/rem 链）。
 * - 垂直 margin 合并（M1505，CSS 2.1 §8.3.1 子集）：同一块格式化上下文中相邻块级兄弟
 *   （含中间空块的 collapse-through 链）合并，合并值 = 正 margin 最大值 + 负 margin 最小值
 *   （全正取最大、全负取最负、混合取「最大正值 + 最负负值」，如 20 与 -8 -> 12、-5 与 -8 -> -8）；
 *   行内内容、`clear:left|right|both`（clearance）与 `float:left|right` 边界两侧不合并；
 *   flex/grid 容器子项由 layoutFlex/layoutGrid 定位，margin 永不与兄弟或容器合并。
 *   未实现父子/根元素 margin 合并：父盒 border/padding 与首末子项 margin 不合并，auto 高度
 *   仍计入最后一个块级子项的 margin-bottom。
 * - 块流 width:auto 填满包含块内容宽；shrink-to-fit 只用 max-content 首选宽（不计算 min-content）。
 * - M579 内在尺寸与行内盒口径（CSS2 §10.3.1 / §9.4.2、CSS Sizing §2/§5.2）：非替换行内元素
 *   在行内格式化上下文中的 width/min-width/max-width 一律忽略（内在贡献与定位钳制都不生效，
 *   % 宽同样忽略）；百分比 width 在内在尺寸计算中按 auto 处理（定位阶段仍按包含块定尺寸）；
 *   M605 起百分比 min-width 在内在尺寸计算中按 0、百分比 max-width 按 none 处理
 *   （§5.2 循环百分比；定位阶段对确定包含块仍按百分比解析）；文本 min-content 为
 *   软换行机会处最宽的不可断片（词/CJK 单字，nowrap/pre 保持全宽）；混排子项的
 *   max/min-content 取最宽行内 run 而非跨块级子项求和；非替换行内的垂直
 *   margin 与垂直 padding/border 不影响行盒高度与内容偏移（contentY = y、auto 高度仅取
 *   内容高、paddingBox 高度与 box.h 一致；水平 margin/padding/border 照常生效，垂直
 *   padding/border 的视觉溢出绘制不在本引擎模型内）。flex/grid 项（含内在贡献与
 *   flex 基准）与绝对/固定定位盒按 blockified 语义继续尊重 width/min/max（blockified 标志
 *   显式传入内在宽度核心，不靠 display 猜测）。M740 例外（fruit-ninja `.title-slash`
 *   实证）：空（无流内子项）非替换行内元素若声明了确定宽/高，行内格式化按其声明尺寸参与
 *   行盒（宽为 advance、高贡献行盒底边），其虚构内在尺寸同时尊重该声明，否则空斜杠塌为
 *   0×0 且其绝对伪元素包含块随之塌缩；有内容行内元素的忽略规则不变。
 * - CSS 可折叠纯空白文本节点（仅含 `[ \t\r\n\f]`）在 block / flex / grid / inline 格式化中不产生
 *   item、不占 gap、不占网格单元、不产生行高（`white-space` 为 `pre` / `pre-wrap` / `break-spaces`
 *   （含枚举值 3 与原始值 5 或对应字符串）时保留并照常测量；`nowrap` / `pre-line` 仍视为可折叠）。
 *   块流行内上下文里，两个行内兄弟之间的纯空白节点折叠为 1 个空格项（连续空白节点合并），
 *   位于行内 run 首尾或与块级子项相邻时丢弃，从而保留 `inline span + 空白 + inline span`
 *   之间的有意义间距而不产生多余行盒。
 * - M740/M1505 baseline alignment for tall inline items: an empty inline box
 *   with a definite declared width/height (see the empty-inline exception above)
 *   has no in-flow line boxes, so its baseline is its content bottom edge (an
 *   empty atomic inline uses the bottom margin edge). It joins the shared line
 *   baseline (below) at that offset; undeclared and declared `baseline` both
 *   use the M1505 baseline path instead of the pre-M1505 zero offset.
 * - 行内文本节点的换行由注入的 `measureTextRun({ text, style, record, maxWidth?, availableWidth? })`
 *   决定：回调返回 `{ width, height, lines?: [{x,y,w,h}] }`，`lines` 为相对文本节点盒子左上角的行框，
 *   引擎按节点位置平移后写入该文本节点 `LayoutBox.lines`（绝对坐标）。行内格式化时 `maxWidth` 与
 *   `availableWidth` 均传入包含块 content 宽度（`ctx.width`）；回调返回多行 `lines` 时直接采用该
 *   分行结果定位文本盒：第一行相对节点第一行起始位置放置，其后各行相对包含块行内起点（`ctx.left`）
 *   放置，后续行内项从最后一行末尾继续排布；若行 2..N 的垂直区间侵入同行已放行内项
 *   （如高大的 inline-block 图标）的底部，则仅将行 2..N 下推到 `lineBottom`（文本盒高度
 *   随之扩展，第一行位置不变），避免重叠。若回调未折行（仅 1 行）且宽度超出
 *   `maxWidth`，且 `white-space` 允许软折行（normal / pre-wrap / pre-line），引擎按换行机会
 *   （空白、CJK 字符边界与必要时的硬切分）回退拆行并回填 `lines`；nowrap / pre 不软折行。
 *   未注入回调时使用确定性回退估算（width = text.length * fontSize * 0.5，
 *   height = lineHeight 或 fontSize * 1.2，单行；仅在行内超宽时按同一规则回退拆行）。
 *   `LayoutBox` 仍以单个文本节点盒输出，`lines` 携带每行行框。
 * - `text-align`（M817/R2，CSS Text 3 §5.1；M940：行末对齐 extent、盒宽与内在宽均保持未裁减的折叠宽度，与 Chrome 一致）：块流行内运行（`layoutInlineRun`）按物理行结算
 *   横向偏移——多行文本按行框逐行平移（非整盒统一偏移），尾行同行兄弟按行分组、`justify`
 *   拉伸非末行（含单节点多行文本的行框加宽；有折叠空格时空格吸收）；`left`/`start` 与未声明（默认 0）保持既存顶齐行为。文本项本身
 *   已由宿主在 `measureTextRun` 内按对齐盒定位行框（行框 x 非零）时引擎只透传不二次偏移；
 *   `ctx.textAlign` 未注入时对齐取行内运行首项样式（经 `items[0].S`），注入后覆盖。
 *   flex/grid 项与出流盒忽略（与 `vertical-align` 同边界）。回退拆行（`wrapFallbackText`）
 *   的禁则（kinsoku）扩至拉丁词边界：以禁止句首字符（`FALLBACK_PROHIBIT_START`，含
 *   U+00B7 `·`）或禁止句尾字符（`FALLBACK_PROHIBIT_END`）开头的拉丁词禁则左依附
 *   （`attachWordBoundaries`，前随空格一起并入前一词）；以禁止句首字符结尾的词不吸附
 *   下一词（`hello. world` 仍可在空格处合法断行）。`measureTextMinContent`
 *   与回退折行共用同一分词结果。M1051（CJK kinsoku）：禁止行首/禁止行尾集合补
 *   齐 CSS Text 3 / UAX #14 中文禁则——`，` `、` `）` `］` `｝` `】` `》`
 *   `」` `』` `〕` `…` 及 ASCII `,.;:!?)]}:` 禁止行首（小假名/`ー`/迭代符号
 *   同为禁止行首）；`（` `［` `｛` `【` `《` `「` `『` `〔` ASCII `([{` 及
 *   `“` `‘` 禁止行尾（开括号不能单独留行尾，开引号紧跟下一字）。为此
 *   `fallbackTokenizeLine` 在既存的禁止行首左依附与开括号 `attachNext` 之外，
 *   再把单字单元与紧随的禁止行首单字、或前随的禁止行尾单字合并成不可断
 *   片（`。` 不单独成行首、开括号不单独成行尾），且空格分隔的开括号词
 *   （`bar ( foo`）同样左依附至前词；分词结果供 `measureTextMinContent`
 *   共用。折行时（`wrapFallbackText`）保留空格/`pre-wrap` 路径与硬切分路径
 *   同样不让禁止行首字单独开行、不让禁止行尾字单独结尾：行尾多出的
 *   禁止行首字连同行内最后一个字一并移至下一行（行内只剩禁止行首字本身
 *   时保留原样以免死循环）；行首硬切分若恰在禁止行尾字后切断，连同亲和
 *   的下一个字一起切分（仅当下一字确能容纳）。
 * - `text-overflow: ellipsis` is declared by the host via
 *   `options.getTextOverflow(node)` / `options.textOverflow` / style snapshot
 *   `textOverflow` / node or style-record fields (`textOverflow` /
 *   `text-overflow`, incl. cssText and `getPropertyValue`), accepting
 *   `'clip'`/`'ellipsis'` strings (via air-style `parseTextOverflow`) and
 *   numeric enums `TEXT_OVERFLOW_CLIP` (0) / `TEXT_OVERFLOW_ELLIPSIS` (1);
 *   `clip` is the default (the 80-word record has no slot for it). Only when
 *   the text style chain (the node itself, an ancestor via `parentNode`, or
 *   the containing block element) declares ellipsis, the text style allows
 *   no soft wrap (`!allowsSoftWrap`, measured on the same snapshot),
 *   `overflow` clips (`hidden`/`clip`/`scroll`/`auto`, never `visible`), and
 *   the untrimmed single-line text width exceeds the available content width,
 *   the engine truncates to the longest grapheme-cluster prefix plus U+2026
 *   whose measured width fits inside the available width, flags
 *   `LayoutBox.ellipsis=true`, sets `LayoutBox.ellipsisText` (and non-
 *   enumerable `lines[0].text`) to `prefix + '…'`, and keeps laid-out width
 *   `<= availableWidth`. Fitting text (`<= width + 1e-3`), `clip` or
 *   non-nowrap text, `overflow: visible`, multi-line and soft-wrap flows
 *   stay intact without `…`. Non-finite widths never throw.
 * - display：支持 block / inline / inline-block / none / flex / inline-flex；display:grid / inline-grid
 *   在 `options.getGridStyle(node)` 返回声明对象时走下方 CSS Grid 近似实现；未提供回调或回调返回
 *   null/非对象时，GRID 按块流、INLINE_GRID 按行内块降级（与旧行为一致）。
 *   display:none 整棵子树不产生 LayoutBox（不在 nodes Map 中）。
 * - vertical-align（M658 旁路通道，80 字 StyleRecord 无该槽位）：`layoutTree(root, { getVerticalAlign(node) })`
 *   返回字符串（`baseline` / `top` / `middle` / `bottom` / `text-top` / `text-bottom`）或 style
 *   记录/节点 style 上的字符串字段（`verticalAlign` / `vertical-align`、cssText 或字符串 style 声明）时，仅影响
 *   块流行内运行（`layoutInlineRun`）中行内级元素（含 inline-block / inline-flex / inline-grid 降级盒）与
 *   文本项的行框对齐；flex/grid 项与出流盒忽略。空字符串/纯空白不遮蔽后续渠道（记录字段 -> style 字段 ->
 *   pseudo/node 字段 -> hook），全部为空或非字符串时视为未声明（M1505 起省略值按 `baseline` 处理，
 *   非文本行内项不再顶对齐）；`!important` 后缀统一剥除。声明/省略 `baseline` 时行内项的内部基线
 *   （原子行内盒按 CSS2 §10.8.1 取流内末行文本基线，inline-flex 取首个流内文本行，overflow 非 visible
 *   或无流内行盒时取 margin-box 底边；非替换 inline 取内部末行基线）对齐到共享行基线（见下方 M1505
 *   行盒 strut 条目）。`top` 贴当前行游标顶边
 *   （单行时即行顶；多行文本后的接续行对齐当前行游标），`bottom` 贴行底，`middle` 按 margin-box 中心与
 *   行中心对齐，`text-top` 贴该项所属行的文本顶边（多行文本折行前的项取首行、折行后的项取末行），
 *   `text-bottom` 贴最高文本底边；`middle`（M1505）按 CSS2.1 §10.8.1 将 margin-box 中点对齐父基线 +
 *   半 x-height（x-height 无宿主度量通道，回退 0.5em）；合法 `<length>`/`<percentage>`（px/em/rem/ex/ch/
 *   vw/vh/vmin/vmax/绝对单位或裸 0；em 相对元素自身 font-size，% 相对元素自身 line-height）按 §10.8.1
 *   相对父基线升高（正值）或降低（负值）该距离，`sub`/`super` 用确定性 UA 回退（相对父 font-size 下移
 *   0.2em / 上移 0.34em）；`top` 对齐 margin-box 顶边与行顶；未知/非法字符串仍回退到已声明 baseline。
 *   单行文本项的 `vertical-align` 仅在存在其他行内项（行项数 >1）时
 *   生效；跨多行的文本盒不按单盒整体平移（多片段行内盒留待后续专项），仍以其末行框顶边参与当前行 `text-top` 参照。
 * - 表格布局（M868，继 M709 降级与 M823 调研）：`air-contracts` 的 `DISPLAY` 枚举
 *   table / inline-table / table-row-group / table-header-group / table-footer-group /
 *   table-row / table-cell / table-column-group / table-column / table-caption（9..18）
 *   在快照中保留 `rawDisplay`，`display` 仍经 `normalizeDisplayValue` 映射为 `BLOCK`
 *   （枚举外/非整数/NaN 值同样归一为 `BLOCK`，既存 `CONTENTS`（8）保持行内级行为）。
 *   `layoutElement` 按 raw display 分派 `layoutTable`（9/10）做真实表格格式化：
 *   匿名盒 fixup（游离 cell/row/内容被包入匿名 cell/row/group，contents 展开、
 *   纯空白文本丢弃、caption 抽出、col/colgroup 只贡献列宽提示不生成盒子、
 *   thead 组前置/tfoot 组后置）、行优先占用放置（colspan/rowspan，rowspan=0 取
 *   本组剩余行、跨组钳制、列数上限 1000）、fixed/auto 列宽简化分配、逐单元格
 *   speculative 布局定行高（含跨行高度赤字均摊与定高表格余量均摊）、单元格
 *   vertical-align 经 `shiftRecords` 平移（未声明按 baseline）、caption 基础
 *   布局（caption-side top/bottom）、border-separate 的 border-spacing 几何
 *   （collapse 时 spacing 为 0）。脱离表格上下文的孤儿 row/group/cell/caption/col
 *   仍走 BLOCK 降级（M709 钉）。表格属性经旁路通道供给（80 字记录无槽位，
 *   M858 契约）：`options.getTableStyle(node)`→ `{ tableLayout, borderCollapse,
 *   borderSpacing, captionSide, emptyCells }` 或 style 字符串字段，跨度经
 *   `options.getTableSpan(node)`→ `{ colspan|colSpan, rowspan|rowSpan }` 或
 *   节点字段/属性（`colSpan`/`rowSpan`/`getAttribute('colspan')` 等）。
 *   简化口径：inline-table 暂按块级表格摆放（行内放置留后续）；cell margin 与
 *   row/col 的 padding/border 不参与表格几何；fixed 列宽提示按 border-box 列宽
 *   解释；colspan=0 按 1 处理；empty-cells 只影响绘制不影响几何。float / clear
 *   仍无 StyleRecord 槽位：引擎当前忽略 `float` / `clear` 字符串字段的定位语义，浮动盒仍按
 *   正常流摆放（见 audit/out/m658-air-layout/report.md）；M1505 起 `float:left|right` 与
 *   `clear:left|right|both` 字符串字段仅作为垂直 margin 合并的分隔边界（不产生浮动/清除位移）。
 * - 行内行盒 strut 与基线对齐（M1505，CSS 2.1 §10.8.1）：每个行盒以父块容器（嵌套 inline 容器用
 *   该 inline 元素自身快照）的 font-size / line-height 建立零宽 strut，按 air-font 同一回退比例
 *   （ascent=0.8em、descent=0.2em，半行距 (lineHeight-(ascent+descent))/2）计算 strutAscent/
 *   strutDescent（`textLineBaselineOffset`）。行内文本与省略 `vertical-align`（或显式 `baseline`）
 *   的 inline-block/inline-flex/inline-grid/inline-table 盒共享行基线对齐，行盒上下边界取 strut 与
 *   各基线项 margin-box 的最大上伸/下伸之和（`lineTop = min(strutTop, itemTop)` 等价于以基线为锚取
 *   maxAscent + maxDescent）；行游标按最终行盒高度推进。inline-block 基线取 overflow visible 时
 *   流内最后一个文本行基线（inline-flex 取第一个流内文本行；无流内行盒或 overflow 非 visible 取
 *   margin-box 底边）。显式 `top`/`middle`/`bottom`/`text-top`/`text-bottom` 保留既有公式；
 *   嵌套 inline 容器在内层 `layoutInlineRun` 递归结算。`measureTextRun` 无 baseline 字段，故文本/strut
 *   统一使用 0.8em 上伸部模型。
 * - grid（`options.getGridStyle(node)` 返回原始 CSS 声明对象，camelCase 与 kebab-case 键均可；
 *   注意与 air-style `StyleResolver#getGridStyle` 的结构化侧表 schema 不同，接线需适配器）：
 *   容器键：gridTemplateColumns / gridTemplateRows / gridTemplate 简写（`rows / columns`）/
 *   gridAutoColumns / gridAutoRows / gridAutoFlow（row、row dense、column、column dense，别名 autoFlow）/
 *   gap / rowGap / columnGap / alignItems / justifyItems / alignContent / justifyContent；
 *   子项键：gridColumn / gridRow（`2`、`1 / 3`、`span 2`、`2 / span 3`、`span 2 / 4`、`auto / 3`、
 *   负行号按显式轨道数换算；start/end 冲突按 CSS Grid §8.3.1 交换或去掉 end）、gridColumnStart/End /
 *   gridRowStart/End、alignSelf / justifySelf。
 *   轨道：px / % / fr / auto / min-content / max-content / minmax(min, max) / repeat(n, track-list) /
 *   em / rem / vw / vh；repeat(auto-fill|auto-fit, ...) 按「容器可用空间 ÷ 重复体最小轨道宽」
 *   计出重复次数（M844，含 gap 与相邻非重复轨道累加，取 ≥1 且受单轴总轨道上限约束；
 *   auto-fit 与 auto-fill 同样铺满轨道，空轨道在轨道定尺时自然塌陷到 min 而非移除）；
 *   fit-content(x) 近似为 minmax(auto, x)；命名线、具名区域、grid-template-areas、subgrid 忽略其名字部分（按 auto 处理）。
 *   轨道定尺：列相对容器 content 宽定尺；行在容器高度确定时相对 content 高定尺，否则按内容自动。
 *   定宽/百分比轨道为固定值；auto 轨道取网格项 max-content 近似（文本实测宽或 preferredBorderW 递归值，
 *   项的百分比 width 在 intrinsic contribution 中按 auto 处理，避免把容器宽当确定百分比基准），
 *   多轨道跨度的贡献先扣除跨内已有尺寸与 gap 再均分给可增长的轨道；minmax(a, b) 以 a 为 base、b 为
 *   growth limit。fr 轨道以 min-content 贡献为底限，按剩余空间与 fr 权重迭代分配，低于底限的轨道冻结后
 *   再分配；容器高度不确定时 fr 行轨道按内容尺寸。justify-content / align-content 为 normal 或 stretch
 *   （缺省）时，剩余空间均分给 max 为 auto 的轨道（不做整组偏移或 space-* 分布）。
 *   自动放置：按 CSS Grid §8.5 步骤 1–4：先放双轴确定项，再放「锁定流轴、叉轴 auto」项（沿叉轴
 *   顺序扫描；sparse 记住同一流轴行/列上本步已放项的叉轴游标，dense 每次从最前开始），再按
 *   grid-auto-flow（row / row dense / column / column dense）放剩余项；sparse 游标停留在已放项
 *   (flow-start, cross-start)，定叉轴项把游标叉轴设为该项起点、若小于原游标则流轴 +1；全自动项从
 *   游标向右推进到隐式网格叉轴末端，溢出则流轴 +1 并回到最前。负线越过显式网格起点时在显式网格前
 *   生成前导隐式轨道（尺寸按 grid-auto-columns/rows 从显式网格向前倒数循环取值，尾随隐式轨道正向
 *   循环取值）；单轴总轨道数（显式 + 隐式）硬上限 1000，超限线号/跨度钳制到最后可用轨道，避免
 *   异常 CSS 触发巨额分配或 OOM。空容器只保留显式模板轨道。
 *   对齐：justify-items/justify-self、align-items/align-self 支持 start / center / end / stretch
 *   （normal→stretch、auto 继承容器、baseline→start、left/right/flex-* 归一）；stretch 且对应尺寸为
 *   auto 时网格项撑满区域（扣除 margin），否则服从显式尺寸或 fit-content（min(preferred, 区域可用)）；
 *   height 百分比按网格区域高度解析。匿名文本项按容器对齐摆放实测文本框。绝对/固定定位子项按原有
 *   出流规则相对网格容器 padding box 或更近包含块布局，不参与网格放置。嵌套网格递归求值，本轮
 *   布局内按 (node, cbW) 缓存 preferred/min-content 内宽、按 (node, usedW, areaW) 缓存 naturalH，
 *   避免嵌套网格重复评估呈指数爆炸。
 *   已知近似：不支持命名线/具名区域/grid-template-areas/subgrid；repeat(auto-fill|auto-fit) 按容器可用空间与最小轨道宽计重复次数（M844，见上）；
 *   fit-content(x) 按 minmax(auto, x)；justify-content/align-content 仅控制 auto 轨道是否拉伸；
 *   文本 min-content 为软换行机会处最宽不可断片（M605）；百分比轨道在 intrinsic sizing 中按 auto。
 * - position：static / relative（left/top/right/bottom 偏移，不影响兄弟流）/ absolute（相对最近非 static
 *   祖先的 padding box，无则相对视口）/ fixed（相对视口）。absolute/fixed 的 width/height 支持
 *   left+right / top+bottom 拉伸。M605 起块流中 auto inset 的 absolute 盒按静态位置
 *   （假设在流中的位置，行内级在行内、块级在新行）放置，出流盒不影响其后流内内容的位置；
 *   flex/grid 容器内与 fixed
 *   仍按包含块原点回退。行内格式化传入的强制宽（含 flex/grid 项强制宽）只锁宽不锁高：
 *   sticky（M845 Phase A）：在流静态布局（inset 不平移 LayoutBox、布局不吃滚动偏移），
 *   并在结果旁带 `sticky` Map 记录静态边框盒 / margin 盒 / 解析后 inset（px 或 null）/
 *   钳制 CB（父 content box）/ inset 解析 CB / 子树记录区间；滚动期位移由 scroll 层计算。
 *   强制宽与声明高同时存在时声明高照常生效（`forcedBorderH` 仍可覆盖，M740）。
 * - overflow：overflowX 或 overflowY 任一为 HIDDEN / SCROLL / AUTO / CLIP 时，该盒的 padding box
 *   成为其后代的裁剪框；后代的 `clipRect` 是祖先裁剪框逐层交集（null 表示无裁剪）。
 *   盒自身的 `clipRect` 只含祖先裁剪（自身 overflow 不裁自己）。fixed 元素逃逸祖先 overflow 裁剪（clipRect=null）。
 *   非 visible 溢出容器的 `LayoutBox.scrollWidth` 为 `max(padding-box 宽, 后代最右边界 - padding-box 左 + paddingRight)`。
 * - flex：row / row-reverse / column / column-reverse；nowrap / wrap / wrap-reverse；
 *   gapX（水平 gap / column-gap）与 gapY（垂直 gap / row-gap）；flex-grow / flex-shrink；
 *   flex-basis 通过 `layoutTree` 选项 `getFlexBasis(node)` 注入（StyleRecord 没有 flex-basis 槽位），
 *   支持 number(px)、'120px'、'50%'、'auto'、{ unit|u, value|v }；缺省为 auto（回退到主轴 width/height
 *   或内容尺寸）。align-items 支持 stretch / flex-start / flex-end / center（START/END/NORMAL 归一）；
 *   M1258 起 row flex 的 align-items/align-self baseline 按首行基线对齐（0.8em 上伸部模型，
 *   行交叉尺寸计入下伸部），column flex 的 baseline 仍回退 flex-start；auto 高度 flex 容器的
 *   min-height 回灌进 flex 排版（row 单行交叉尺寸、column 主轴 justify-content/grow 与
 *   reverse 锚点），使按钮等 min-height 盒内文字垂直居中；justify-content 支持 flex-start / center / flex-end /
 *   space-between / space-around / space-evenly（NORMAL 按 flex-start）。
 *   `align-self` / `align-content` / `order`（M844，80 字 StyleRecord 无对应槽位）：
 *   经 `layoutTree` 选项 `getFlexStyle(node)` / `getAlignSelf` / `getAlignContent` / `getFlexOrder`
 *   旁路注入（返回对象 `{ alignSelf, alignContent, order }` 或单值钩子；对象键兼容 camelCase 与
 *   kebab-case，值可为 ALIGN 整数或 CSS 字符串；钩子对象也可经 `getFlexStyle` 一次给出三者），
 *   或在 style 记录/节点 `style` 字符串字段（`alignSelf`/`align-content`/`order`、cssText 或
 *   `getPropertyValue`）给出。`align-self:auto` 或未声明时继承容器的 `align-items`；`align-content`
 *   只在多行（wrap 的行或 definite 交叉尺寸下多行）容器上生效，分配行间交叉轴剩余空间
 *   （行数据模型内按 line 集分布，单行容器按 normal/stretch 处理，与 CSS Flexbox §9.3/§9.5 一致）；
 *   `order` 为整数主轴排序键（稳定排序，缺省 0）
 * - aspect-ratio（M813 旁路通道，与 vertical-align 同口径：80 字 StyleRecord 无该槽位）：`layoutTree(root, { getAspectRatio(node) })`
 *   返回声明值（`16 / 9`、`16/9`、`2`、`1.5`、数字、或 `{ width, height }`/`{ ratio }` 描述对象），
 *   或在 style 记录/节点 style 字符串字段上给出（`aspectRatio` / `aspect-ratio`、cssText 或字符串 style 声明）。
 *   语法为 `auto` / `auto && <ratio>` / `<ratio>` / `<ratio> && auto`（CSS Sizing §6.1/§6.2）：
 *   `auto` 关键字只决定是否回退到固有比（本引擎替换固有尺寸见下），其余一律强制指定比 wins。
 *   比值作用在 **content-box** 上（contentW/contentH 之比恒等于 ratio；border-box 宽高由此加回 pad/border
 *   换算，box-sizing 只决定 width/height/min/max/flex-basis 的输入解释，与 Rust `apply_aspect_ratio` 同口径）。
 *   仅当 width 与 height 中至少一轴为 auto（auto 含百分比对不定包含块解析为 null、forcedBorderW/H 传 null、
 *   flex-basis 为 auto/content；inset 拉伸式 out-of-flow 定宽/定高不算 auto）时按比补齐另一轴：
 *   宽定算高优先（双 auto 时先按当前宽定高，Rust 同口径）；高定算宽仅在高为 definite 且宽 auto 时发生；
 *   两轴都 definite 时忽略比值保留声明尺寸，flex/grid 拉伸与 forcedBorderW/H 同样锁轴不重算。
 *   补齐后的尺寸再过 min/max 约束（min 胜出，沿用既存 clampWidth/HeightConstraint）；
 *   min-width/auto、max-width、min-height/max-height 与 auto keyword 通过既存 clampWidth/HeightConstraint
 *   统一夹紧。不实现 percentage-in-min/max 与 aspect-ratio 的循环修正（M605 既存近似）。
 *   内在尺寸（preferredBorderW/minContentBorderW）：auto 宽在 aspect-ratio 存在时按 max-content/min-content
 *   高经反比推导（height definite 才生效，其余轴按内容高推导仍需 definite 高），height definite 且
 *   min/max-width 参与夹紧；非替换行内（M579/M740）忽略规则不变（空行内命名尺寸例外沿用空行内规则）。
 *   flex：row 下 item 的 crossNatural 先经比值补齐（cross 在 align-items stretch 时仍可被拉伸覆盖，
 *   与 CSS 的 stretched 后再按比重算一致近似）；column 下 crossExplicit 在 width auto 且 height definite 时经比值反推。
 * - 替换元素固有尺寸（M813 最小面，与 rust `replaced_intrinsic_size` 同口径）：节点若带
 *   `naturalWidth`/`naturalHeight`（IMG 宿主读回）或回调 `options.getIntrinsicSize(node)` 返回
 *   `{ width, height }`/`{ naturalWidth, naturalHeight }`（正有限数才生效）即视为替换元素；
 *   CSS 2.1 §10.3.2/§10.6.2：两轴都 auto 时取固有尺寸（再过 min/max 与可用宽夹紧），只给一轴时按固有比
 *   缩放另一轴。显式 aspect-ratio 优先于固有比（Rust replaced_h 抑制 apply_aspect_ratio 的同口径：
 *   已按固有比/固有尺寸定高则不再按 aspect-ratio 重算）。M841 增补内联 `<svg>`：无自然回读/宿主回调时以 viewBox 尺寸（或成对 width/height 属性，单轴属性经 viewBox 比缩放）为固有尺寸、以 viewBox 比为固有比，`width:<definite>; height:auto` 不再塌为 0 高。无固有尺寸的普通元素行为不变。
 * - 文本节点识别：带数值 `nodeType` 时仅 `nodeType === 3` 是文本节点（元素/文档/片段永不是，即便其 `text` getter 返回字符串）；无数值 `nodeType` 时回退到 `type === 'text' | '#text'` 或「带字符串 `text` 且没有子节点」。
 * - 子节点读取：优先 `childNodes`，其次 `children`。
 * - 伪元素盒（`::before` / `::after`）：`layoutTree(root, { ..., getPseudoStyle?, getPseudoBox?, getPseudoContent? })`
 *   或独立入口 `layoutPseudos(root, options)`。回调签名为 `(originNode, pseudo)`，`pseudo` 固定为规范化
 *   `'::before'` / `'::after'`（查找辅助 `lookupPseudoBox(pseudos, node, pseudo)` 亦接受 `:before` / `before` /
 *   `:after` / `after`）。`getPseudoStyle` 返回伪元素 StyleRecord（air-contracts 80-word 记录，
 *   支持 `{buffer,f32,u32}` / TypedArray 视图 / 裸 ArrayBuffer 三种形态，非法记录按无伪盒降级不抛错）；`getPseudoBox`
 *   可返回 StyleRecord 或描述对象 `{ style|styleRecord|record, content?|text?, marginAuto?, skip? }`，
 *   两者都提供时 `getPseudoBox` 优先且其非 null 返回对该伪元素权威（仅含 skip/enabled/content 的抑制描述亦不再回退）；`getPseudoContent` 返回 CSS `content` 值或原始文本：带引号字面量按
 *   CSS 字符串解码（反斜杠转义与 1–6 位十六进制转义、相邻字面量拼接），未加引号文本原样使用（`attr()` / `counter()` /
 *   `url()` 等 CSS 函数值不求值，由回调返回解析后的文本或带引号字面量），`'none'` / `'normal'` 或
 *   `{ skip: true }` / `{ enabled: false }` 表示不生成该伪元素；内容文本作为伪元素的子文本节点经
 *   既有 `measureTextRun` 测量并按伪元素样式折行。伪元素作为源元素的首（`::before`）/ 尾（`::after`）子项进入
 *   既有块流、行内流、flex、grid、绝对/固定定位与 overflow 裁剪算法，display（inline/inline-block/block/flex/
 *   grid/none…）、box-sizing、padding/border/margin 均由伪元素 StyleRecord 解释；auto margin 支持记录
 *   NaN 槽位、描述对象 `marginAuto` 字段与 `options.getMarginAuto(pseudoNode)` 钩子（合成伪节点带
 *   `pseudoOf`（源节点）与 `pseudo`（`'::before'`/`'::after'`）字段，供钩子区分）。
 *   返回对象新增 `pseudos: Map<originNode, Map<'::before'|'::after', LayoutBox>>`：每个伪元素盒为 LayoutBox
 *   形状（x/y/w/h 为 border-box、contentX/Y/W/H 为 content-box、clipRect 为祖先裁剪交集、lines 为生成内容
 *   文本的绝对行框、overflow 非 visible 时含 scrollWidth）；合成伪元素节点与内容文本节点不出现在 `nodes`
 *   中，`stats.nodeCount` 只计真实节点（`stats.measuredTextNodes` 计入伪元素内容文本测量）。启用任一伪元素
 *   回调时，每个参与布局的元素每趟布局对 `::before` / `::after` 各查询一次回调（按源节点缓存）；合成伪节点
 *   使用 `tag`/`pseudo`/`pseudoOf` 字段且不提供 `tagName`，air-style resolver 侧钩子会将其视为非元素安全
 *   返回 null。未提供 `getPseudoStyle` 或 `getPseudoBox` 时 `pseudos` 为空 Map，不调用任何伪元素回调，
 *   节点布局、裁剪、统计与旧行为完全一致（`getPseudoStyle` 返回 null 的同构降级亦然）。
 */

import {
  ALIGN,
  AUX_NONE,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POSITION,
  STYLE_U32,
  TEXT_ALIGN,
  UNIT,
  WHITE_SPACE,
  createStyleRecord,
  readStyleF32,
  readStyleI32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import { resolveTransformPercentMatrix } from '../air-style/resolver.mjs';
import {
  TEXT_OVERFLOW_CLIP,
  TEXT_OVERFLOW_ELLIPSIS,
  evaluateCalc,
  parseTextOverflow,
  textOverflowFromEnum,
} from '../air-style/values.mjs';
import { createGraphemeTracker } from '../air-font/grapheme-break.mjs';

export const LAYOUT_ENGINE_SOURCE = 'js';
export const LAYOUT_EPS = 1e-6;
export const LAYOUT_SPEC = Object.freeze({
  version: 1,
  source: LAYOUT_ENGINE_SOURCE,
  layoutBox: 'border-box',
  contentBox: 'content-box',
  boxSizingHonored: true,
  marginCollapse: 'adjacent-siblings-and-empty-block-chains',
  marginCollapseScope: 'CSS2 §8.3.1 subset: adjoining in-flow block siblings (including empty-block collapse-through chains) collapse to max(positive)+min(negative); separated by inline content, clear:left|right|both and float:left|right; flex/grid item margins never collapse; parent-child and root margin collapse not implemented (auto height still includes the last block child bottom margin)',
  units: Object.freeze(['PX', 'PCT', 'EM', 'REM', 'VW', 'VH', 'AUTO', 'NONE']),
  displays: Object.freeze(['NONE', 'BLOCK', 'INLINE', 'INLINE_BLOCK', 'FLEX', 'INLINE_FLEX', 'GRID-via-options.getGridStyle', 'INLINE_GRID-via-options.getGridStyle', 'GRID-as-block-flow-fallback', 'INLINE_GRID-as-inline-block-fallback', 'UNKNOWN-as-BLOCK', 'CONTENTS-as-inline-level', 'TABLE..TABLE_CAPTION-via-layoutTable (M868)', 'TABLE/INLINE_TABLE-via-layoutTable (M868)', 'orphan TABLE_ROW..TABLE_CAPTION-as-BLOCK fallback (M868)']),
  tableLayoutVia: 'options.getTableStyle|options.getTableSpan|style-record/node.style tableLayout|border-collapse|border-spacing|caption-side|empty-cells string fields (M868; M858 side-record keywords)',
  tableDisplayDegradation: 'M868: snapshots keep rawDisplay 9..18 while display normalizes to BLOCK; layoutElement dispatches raw TABLE/INLINE_TABLE table boxes to layoutTable, orphan row/group/cell/caption/col keep the M709 BLOCK degradation',
  verticalAlignVia: 'options.getVerticalAlign|style-record/node.style verticalAlign|vertical-align string fields (M1505: undeclared/baseline share the line strut baseline; middle=parent baseline+x-height/2; sub/super UA fallback -0.2em/+0.34em of parent font-size; <length>/<percentage> raise/lower per CSS2.1 §10.8.1; top/bottom/text-top/text-bottom explicit formulas)',
  positions: Object.freeze(['STATIC', 'RELATIVE', 'ABSOLUTE', 'FIXED', 'STICKY-in-flow+meta(SCROLL-PHASE-DISPLACEMENT)']),
  stickyVia: 'M845 Phase A: sticky boxes lay out in flow at their static position (insets never shift LayoutBox.x/y; no scroll input to layoutTree); result.sticky is a side-band Map<node, meta> with the unfaded static border box, margin box, resolved px insets (null = auto/unresolved), clamp CB = parent content box, inset-resolution CB (parent content box, or the grid area for grid items), and the [start,end) record range of the subtree; displacement is computed at scroll/paint time by the scroll layer (M822 §5).',
  flexBasisVia: 'options.getFlexBasis',
  flexStyleVia: 'options.getFlexStyle|options.getAlignSelf|options.getAlignContent|options.getFlexOrder|style-record/node.style alignSelf|align-content|order string fields (M844; align-self auto inherits align-items, align-content distributes multi-line cross free space, order is stable integer main-axis key)',
  gridAutoRepeat: 'M844: repeat(auto-fill|auto-fit) counts from container available width/height + min track size + gap, capped at GRID_MAX_TRACKS per axis',
  gridStyleVia: 'options.getGridStyle',
  remBaseVia: 'options.getRootFontSize|options.rootFontSize|root FONT_SIZE',
  transformPercentVia: 'M922: StyleRecord TRANSFORM_REF -> options.sideTables.transforms (array/Map/object/function shapes): a {matrix,pctW,pctH} record resolves its % translates against the element border box and the resolved translation shifts the laid-out subtree records (pure-translation matrices only; LayoutBox gains resolvedTransform when a % translate applied); string-node transforms never shift layout boxes',
  autoMarginsVia: 'options.getMarginAuto|NaN margin slots|style string fields',
  whitespaceCollapse: 'collapsed-whitespace-text-nodes-skipped',
  inlineTextWrap: 'measureTextRun.maxWidth|line-break-fallback',
  pseudoElementsVia: 'options.getPseudoStyle|options.getPseudoBox|options.getPseudoContent',
  pseudoBoxesKeying: 'Map<originNode, Map<"::before"|"::after", LayoutBox>>',
  emptyInlineDeclaredSize: 'M740: empty non-replaced inline with definite width/height keeps declared size in inline runs and intrinsic sizing; non-empty inline keeps M579 ignore rule',
  textOverflowVia: 'options.getTextOverflow|options.textOverflow|style snapshot textOverflow|node/record/style textOverflow or text-overflow fields (string via parseTextOverflow or numeric TEXT_OVERFLOW_CLIP=0 / TEXT_OVERFLOW_ELLIPSIS=1; clip default; ellipsis truncates single nowrap line in clipping boxes to longest grapheme-cluster prefix + U+2026 exposed as ellipsisText and lines[0].text, width <= content width)',
  textAlignVia: 'block | ctx.textAlign | first inline item style TEXT_ALIGN (M817/R2; center/right/end offset per physical line frame on untrimmed extents, justify stretches non-last lines incl. single-node line frames; host-aligned line boxes pass through)',
  styleRecordVia: 'options.getStyleRecord|options.styleOf (getStyleRecord wins; M794) | default node fields styleRecord>record>style (real StyleRecord shape only)',
  aspectRatioVia: 'options.getAspectRatio|style-record/node.style aspectRatio|aspect-ratio string fields (M813; bare ratio or auto && ratio; applies when width or height is auto, on the content box, then min/max clamps; declared aspect-ratio wins over replaced intrinsic ratio)',
  mathLengthVia: 'StyleRecord WIDTH/HEIGHT/MIN/MAX/LEFT/TOP/RIGHT/BOTTOM f32 slot carrying a { type: min|max|clamp, pct, px, cap, min } decomposition object (cssText bridge, M1166): resolved in resolveLength against the containing block (null base = auto)',
  replacedIntrinsicVia: 'node naturalWidth/naturalHeight|options.getIntrinsicSize (M813; CSS2 10.3.2/10.6.2 single-axis scaling; M841 inline <svg> viewBox/authored-attr intrinsic size and ratio)',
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
  if (v === OVERFLOW.HIDDEN || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO || v === OVERFLOW.CLIP) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === 'hidden' || s === 'scroll' || s === 'auto' || s === 'clip';
  }
  return false;
}

function isBlockLevelDisplay(d) {
  return d === DISPLAY.BLOCK || d === DISPLAY.FLEX || d === DISPLAY.GRID;
}

function isFlexDisplay(d) {
  return d === DISPLAY.FLEX || d === DISPLAY.INLINE_FLEX;
}

// M709/M868: DISPLAY 枚举外的值（含未知/非整数）归一为 BLOCK；既存 0..8
// （含 CONTENTS）原样保留。table-*（9..18）快照保留 rawDisplay（layoutTable
// 分派与匿名盒 fixup 按原始值分类），display 仍归一为 BLOCK 以保持非表格
// 上下文（孤儿 row/cell、行内/块流归类、既存 intrinsics）的安全降级。
function normalizeDisplayValue(rawDisplay) {
  if (typeof rawDisplay === 'number' && Number.isInteger(rawDisplay)) {
    if (rawDisplay >= DISPLAY.NONE && rawDisplay <= DISPLAY.CONTENTS) return rawDisplay;
    if (rawDisplay >= DISPLAY.TABLE && rawDisplay <= DISPLAY.TABLE_CAPTION) return DISPLAY.BLOCK;
  }
  return DISPLAY.BLOCK;
}

function rawTableDisplayValue(rawDisplay) {
  if (typeof rawDisplay === 'number' && Number.isInteger(rawDisplay)
    && rawDisplay >= DISPLAY.TABLE && rawDisplay <= DISPLAY.TABLE_CAPTION) {
    return rawDisplay;
  }
  return 0;
}

// M868: a snapshot paints as a real table only for raw TABLE/INLINE_TABLE.
// Row/group/cell/caption/col roots keep BLOCK degradation (M709 pins), and
// the table-internal formatters dispatch on rawDisplay instead.
function isTableDisplay(d) {
  return d === DISPLAY.TABLE || d === DISPLAY.INLINE_TABLE;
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

// M794 默认样式源（无显式 getter 时）：依次探查节点字段 `styleRecord`（boot/doc-sync 给
// 活节点盖章的计算记录，见 air-runtime/runtime.mjs:2024-2025 的 styleOf 注入路径）、
// `record`（测试夹具 el()/mountir 形状，test/air-layout/helpers.mjs:186,194）、`style`
//（少数宿主把记录放在 style 字段上）。只接受真实 StyleRecord 形状——字符串 style、
// VStyleDeclaration（air-vnode `el.style`）等字符串样式面回落契约默认快照，与
// “返回 null/undefined 时按 createStyleRecord() 默认值处理”的既存口径一致；显式 getter
// 的返回值不受此过滤（见 resolveBaseGetStyle）。
function defaultGetStyleRecord(node) {
  if (!node || typeof node !== 'object') return null;
  const keys = ['styleRecord', 'record', 'style'];
  for (let i = 0; i < keys.length; i++) {
    const candidate = readNodeFieldSafe(node, keys[i]);
    if (isStyleRecordLike(candidate)) return candidate;
  }
  return null;
}

function readNodeFieldSafe(node, key) {
  try {
    return node[key];
  } catch (_fieldError) {
    return undefined;
  }
}

// M794 样式记录 getter 解析：`getStyleRecord` 优先，`styleOf` 是 runtime 注入的同义
// 别名（runtime.mjs:2024-2025 同时给出两个同名函数）。两者都缺省 → 默认样式源。
// 显式 getter 的返回值不做形状过滤（既存行为：非法记录在快照读取时抛 TypeError 由调用方
// 负责）；伪元素路径仍在 resolvePseudoSpec 对伪元素记录做形状校验。
function resolveBaseGetStyle(options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.getStyleRecord === 'function') return opts.getStyleRecord;
  if (typeof opts.styleOf === 'function') return opts.styleOf;
  return defaultGetStyleRecord;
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

// M710：根元素身份（html）识别。真实管线中根节点是 air-vnode 的 documentElement
// （tagName/_tagLower 均为 HTML）；测试夹具则以 tag/tagName 字段标记。两者皆认，
// 大小写与 _tagLower/localName 形态一并覆盖。
function nodeTagLower(node) {
  if (!node || typeof node !== 'object') return '';
  const candidates = [node._tagLower, node.tagName, node.tag, node.localName, node.nodeName];
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i];
    if (typeof raw === 'string' && raw.trim() !== '') return raw.trim().toLowerCase();
  }
  return '';
}

function isHtmlElementNode(node) {
  return nodeTagLower(node) === 'html';
}

// ---------------------------------------------------------------------------
// 伪元素盒（::before / ::after）
// ---------------------------------------------------------------------------

export const PSEUDO_BEFORE = '::before';
export const PSEUDO_AFTER = '::after';
export const PSEUDO_ELEMENTS = Object.freeze([PSEUDO_BEFORE, PSEUDO_AFTER]);

const PSEUDO_RECORD = Symbol('airPseudoRecord');
const PSEUDO_ORIGIN = Symbol('airPseudoOrigin');
const PSEUDO_NAME = Symbol('airPseudoName');
const PSEUDO_TEXT = Symbol('airPseudoText');
const PSEUDO_PARENT = Symbol('airPseudoParent');

const PSEUDO_CONTENT_SKIP = new Set(['none', 'normal']);

function normalizePseudoName(pseudo) {
  if (typeof pseudo !== 'string') return null;
  let s = pseudo.trim().toLowerCase();
  if (s.slice(0, 2) === '::') s = s.slice(2);
  else if (s[0] === ':') s = s.slice(1);
  if (s === 'before') return PSEUDO_BEFORE;
  if (s === 'after') return PSEUDO_AFTER;
  return null;
}

function decodeCssStringEscapes(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') { out += ch; continue; }
    if (i + 1 >= text.length) break;
    const next = text[i + 1];
    if (next === '\n' || next === '\f') { i += 1; continue; }
    if (next === '\r') { i += text[i + 2] === '\n' ? 2 : 1; continue; }
    if (/[0-9a-fA-F]/.test(next)) {
      let j = i + 1;
      let hex = '';
      while (j < text.length && hex.length < 6 && /[0-9a-fA-F]/.test(text[j])) {
        hex += text[j];
        j += 1;
      }
      if (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\n' || text[j] === '\r' || text[j] === '\f')) j += 1;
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

function parsePseudoContentText(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { skip: false, text: '' };
  const first = trimmed[0];
  if (first !== '"' && first !== "'") {
    if (PSEUDO_CONTENT_SKIP.has(trimmed.toLowerCase())) return { skip: true, text: '' };
    return { skip: false, text: raw };
  }
  let out = '';
  let consumed = false;
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') { i += 1; continue; }
    if (ch !== '"' && ch !== "'") { out += trimmed.slice(i); break; }
    const quote = ch;
    let j = i + 1;
    let inner = '';
    let closed = false;
    while (j < trimmed.length) {
      const c = trimmed[j];
      if (c === '\\') {
        inner += c;
        if (j + 1 < trimmed.length) { inner += trimmed[j + 1]; j += 2; } else { j += 1; }
        continue;
      }
      if (c === quote) { closed = true; break; }
      inner += c;
      j += 1;
    }
    out += decodeCssStringEscapes(inner);
    consumed = true;
    i = closed ? j + 1 : j;
  }
  return { skip: false, text: consumed ? out : trimmed };
}

function normalizePseudoContentValue(value) {
  if (value === undefined || value === null || value === false) return { skip: false, text: '' };
  if (typeof value === 'string') return parsePseudoContentText(value);
  if (typeof value === 'number') return { skip: false, text: String(value) };
  if (Array.isArray(value)) {
    let out = '';
    for (let i = 0; i < value.length; i++) {
      const part = normalizePseudoContentValue(value[i]);
      if (part.skip) return part;
      out += part.text;
    }
    return { skip: false, text: out };
  }
  if (typeof value === 'object') {
    if (value.skip === true || value.enabled === false) return { skip: true, text: '' };
    if (value.content !== undefined) return normalizePseudoContentValue(value.content);
    if (value.text !== undefined) return normalizePseudoContentValue(value.text);
    return { skip: false, text: '' };
  }
  return { skip: false, text: '' };
}

function isStyleRecordLike(value) {
  if (!value || typeof value !== 'object') return false;
  // style-contract resolveViews 支持的三种形态：ArrayBuffer 本体 / TypedArray 视图 /
  // { buffer, f32, u32 } 包装对象；裸 ArrayBuffer 没有 .buffer/.f32/.u32 属性，
  // 需显式接受（跨 realm 时 instanceof 可能失效，toString 兜底）。
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
  if (ArrayBuffer.isView(value)) return true;
  // 包装对象必须满足 contract 的真实结构：buffer 为 ArrayBuffer 且 f32/u32 缺一，
  // 或 f32 与 u32 同为 TypedArray 视图；{ buffer: 123 } 等伪造对象在此被拒，
  // 不再穿透到 readStyleSnapshot 抛出未捕获 TypeError。
  const bufIsAB = value.buffer instanceof ArrayBuffer
    || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
  if (bufIsAB && (!value.u32 || !value.f32)) return true;
  return !!value.f32 && !!value.u32
    && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
}

function unwrapPseudoStyleValue(value) {
  if (isStyleRecordLike(value)) return { style: value, descriptor: null };
  if (!value || typeof value !== 'object') return null;
  const keys = ['styleRecord', 'style', 'record'];
  for (let i = 0; i < keys.length; i++) {
    let rec;
    try { rec = value[keys[i]]; } catch (_candidateError) { rec = undefined; }
    if (isStyleRecordLike(rec)) return { style: rec, descriptor: value };
  }
  return null;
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

function readPseudoSpec(env, origin, pseudo) {
  const state = { style: null, contentRaw: undefined, marginAuto: undefined, verticalAlign: undefined, skipped: false };
  // getPseudoBox 返回非 null/undefined 即为该伪元素的权威结果：裸 StyleRecord、
  // 带 style 的描述对象，或仅含 skip/enabled/content 的抑制/内容描述对象都不再
  // 回退 getPseudoStyle；仅当其返回 null/undefined（或非对象垃圾值）时才回退。
  let boxAuthoritative = false;
  if (typeof env.getPseudoBox === 'function') {
    let value = null;
    try { value = env.getPseudoBox(origin, pseudo); } catch (_pseudoBoxError) { value = null; }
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
        let unwrapped = null;
        try { unwrapped = unwrapPseudoStyleValue(value); } catch (_pseudoBoxUnwrapError) { unwrapped = null; }
        if (unwrapped) state.style = unwrapped.style;
      }
    }
  }
  if (!boxAuthoritative && state.style == null && typeof env.getPseudoStyle === 'function') {
    let value = null;
    try { value = env.getPseudoStyle(origin, pseudo); } catch (_pseudoStyleError) { value = null; }
    let unwrapped = null;
    try { unwrapped = unwrapPseudoStyleValue(value); } catch (_pseudoStyleUnwrapError) { unwrapped = null; }
    if (unwrapped) {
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
    try { value = env.getPseudoContent(origin, pseudo); } catch (_pseudoContentError) { value = undefined; }
    if (value !== undefined && value !== null) state.contentRaw = value;
  }
  let content;
  try { content = normalizePseudoContentValue(state.contentRaw); } catch (_contentError) { content = { skip: false, text: '' }; }
  if (content.skip) return null;
  let snap;
  try { snap = getSnapshot(env, state.style); } catch (_snapshotError) { return null; }
  if (snap.display === DISPLAY.NONE) return null;
  return { style: state.style, text: content.text, marginAuto: state.marginAuto, verticalAlign: state.verticalAlign };
}

function createPseudoNode(origin, pseudo, spec) {
  const record = spec.style;
  let textNode = null;
  if (spec.text !== '') {
    textNode = {
      type: 'text',
      nodeType: 3,
      text: spec.text,
      styleRecord: record,
      [PSEUDO_RECORD]: record,
      [PSEUDO_ORIGIN]: origin,
      [PSEUDO_NAME]: pseudo,
      [PSEUDO_TEXT]: true,
    };
  }
  const pseudoNode = {
    nodeType: 1,
    tag: pseudo,
    pseudoOf: origin,
    pseudo,
    styleRecord: record,
    childNodes: textNode ? [textNode] : [],
    [PSEUDO_RECORD]: record,
    [PSEUDO_ORIGIN]: origin,
    [PSEUDO_NAME]: pseudo,
  };
  if (textNode) textNode[PSEUDO_PARENT] = pseudoNode;
  if (spec.marginAuto !== undefined) pseudoNode.pseudoMarginAuto = spec.marginAuto;
  if (spec.verticalAlign !== undefined) pseudoNode.pseudoVerticalAlign = spec.verticalAlign;
  return pseudoNode;
}

function isPseudoNode(node) {
  return !!node && typeof node === 'object' && node[PSEUDO_RECORD] !== undefined;
}

// 取参与布局的子项列表：启用伪元素回调时在源元素首/尾注入 ::before / ::after 合成子节点（每个源节点
// 每趟布局最多解析一次，结果缓存于 env.pseudoChildrenCache；合成伪节点自身不再注入伪元素）。
function getFlowChildren(env, node) {
  const base = getChildren(node);
  if (!env.pseudoEnabled) return base;
  if (!node || typeof node !== 'object' || isTextNode(node) || isPseudoNode(node)) return base;
  if (typeof node.nodeType === 'number' && node.nodeType !== 1) return base;
  const cached = env.pseudoChildrenCache.get(node);
  if (cached !== undefined) return cached;
  const beforeSpec = readPseudoSpec(env, node, PSEUDO_BEFORE);
  const afterSpec = readPseudoSpec(env, node, PSEUDO_AFTER);
  let out = base;
  if (beforeSpec || afterSpec) {
    out = [];
    if (beforeSpec) out.push(createPseudoNode(node, PSEUDO_BEFORE, beforeSpec));
    for (let i = 0; i < base.length; i++) out.push(base[i]);
    if (afterSpec) out.push(createPseudoNode(node, PSEUDO_AFTER, afterSpec));
  }
  env.pseudoChildrenCache.set(node, out);
  return out;
}

// ---------------------------------------------------------------------------
// 空白文本折叠策略
// ---------------------------------------------------------------------------

const WHITE_SPACE_BREAK_SPACES = 5;
const COLLAPSIBLE_WS_ONLY_RE = /^[ \t\r\n\f]+$/;

function isWhitespaceOnlyText(text) {
  return typeof text === 'string' && text.length > 0 && COLLAPSIBLE_WS_ONLY_RE.test(text);
}

function normalizeWhiteSpaceName(ws) {
  if (typeof ws !== 'string') return null;
  return ws.trim().toLowerCase().replace(/_/g, '-');
}

function isPreservingWhiteSpace(ws) {
  if (typeof ws === 'string') {
    const s = normalizeWhiteSpaceName(ws);
    return s === 'pre' || s === 'pre-wrap' || s === 'prewrap' || s === 'break-spaces';
  }
  return ws === WHITE_SPACE.PRE || ws === WHITE_SPACE.PRE_WRAP || ws === WHITE_SPACE_BREAK_SPACES;
}

function allowsSoftWrap(ws) {
  if (typeof ws === 'string') {
    const s = normalizeWhiteSpaceName(ws);
    return s === 'normal' || s === 'pre-wrap' || s === 'prewrap' || s === 'pre-line' || s === 'preline' || s === 'break-spaces';
  }
  return ws === WHITE_SPACE.NORMAL || ws === WHITE_SPACE.PRE_WRAP || ws === WHITE_SPACE.PRE_LINE || ws === WHITE_SPACE_BREAK_SPACES;
}

function textStyleSnapshot(env, node, inheritedS) {
  const rec = env.getStyle(node);
  if (rec == null) return inheritedS || getSnapshot(env, null);
  return getSnapshot(env, rec);
}

// ---------------------------------------------------------------------------
// auto margin 标记解析（NaN 槽位 / 字符串 style 字段 / options.getMarginAuto）
// ---------------------------------------------------------------------------

const MARGIN_SIDE_ALIASES = Object.freeze({
  top: 'top', mt: 'top', margintop: 'top', 'margin-top': 'top',
  right: 'right', mr: 'right', marginright: 'right', 'margin-right': 'right',
  bottom: 'bottom', mb: 'bottom', marginbottom: 'bottom', 'margin-bottom': 'bottom',
  left: 'left', ml: 'left', marginleft: 'left', 'margin-left': 'left',
  'block-start': 'top', 'block-end': 'bottom', 'inline-start': 'left', 'inline-end': 'right',
});

function marginSideFromKey(key) {
  if (typeof key !== 'string') return null;
  return MARGIN_SIDE_ALIASES[key.trim().toLowerCase()] || null;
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

function applyShorthandTokens(tokens, out, tokenIsAuto) {
  const vals = tokens.map((t) => tokenIsAuto(t));
  if (vals.length === 1) {
    if (vals[0]) { out.top = true; out.right = true; out.bottom = true; out.left = true; }
  } else if (vals.length === 2) {
    if (vals[0]) { out.top = true; out.bottom = true; }
    if (vals[1]) { out.left = true; out.right = true; }
  } else if (vals.length === 3) {
    if (vals[0]) out.top = true;
    if (vals[1]) { out.left = true; out.right = true; }
    if (vals[2]) out.bottom = true;
  } else if (vals.length >= 4) {
    if (vals[0]) out.top = true;
    if (vals[1]) out.right = true;
    if (vals[2]) out.bottom = true;
    if (vals[3]) out.left = true;
  }
}

function parseMarginAutoString(raw, out) {
  if (typeof raw !== 'string') return;
  let s = raw.trim();
  if (!s) return;
  s = s.replace(/!important\s*$/i, '').trim();
  if (!s) return;
  const parts = s.split(/[,\s]+/).filter(Boolean);
  if (!parts.length) return;
  const sideNames = parts.map((p) => marginSideFromKey(p.replace(/^-/, '')));
  const hasAutoWord = parts.some((p) => p.toLowerCase() === 'auto');
  if (!hasAutoWord && sideNames.every((s) => s !== null)) {
    for (let i = 0; i < sideNames.length; i++) out[sideNames[i]] = true;
    return;
  }
  if (parts.length <= 4) {
    applyShorthandTokens(parts, out, (t) => String(t).trim().toLowerCase() === 'auto');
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
  for (let i = 0; i < decls.length; i++) {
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

function readMarginAutoFromStyleFields(source, out) {
  if (source == null) return;
  if (typeof source === 'string') { parseStyleTextMargins(source, out); return; }
  if (typeof source !== 'object') return;
  const cssText = readStyleFieldValue(source, 'cssText');
  if (typeof cssText === 'string') parseStyleTextMargins(cssText, out);
  const getProp = readStyleFieldValue(source, 'getPropertyValue');
  if (typeof getProp === 'function') {
    const props = ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left'];
    for (let i = 0; i < props.length; i++) {
      let val;
      try { val = getProp.call(source, props[i]); } catch (_getError) { val = undefined; }
      if (typeof val !== 'string' || !val.trim()) continue;
      if (props[i] === 'margin') parseMarginAutoString(val, out);
      else {
        const side = marginSideFromKey(props[i]);
        if (side && isAutoMarker(val)) out[side] = true;
      }
    }
  }
  let keys = EMPTY_ARRAY;
  try { keys = Object.keys(source); } catch (_keysError) { keys = EMPTY_ARRAY; }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === 'margin' || key === 'marginAll') {
      const v = readStyleFieldValue(source, key);
      if (typeof v === 'string') parseMarginAutoString(v, out);
      else if (Array.isArray(v)) applyShorthandTokens(v.slice(0, 4), out, isAutoMarker);
      continue;
    }
    const side = marginSideFromKey(key);
    if (!side) continue;
    if (isAutoMarker(readStyleFieldValue(source, key))) out[side] = true;
  }
  const marginsObj = readStyleFieldValue(source, 'margins');
  if (marginsObj && typeof marginsObj === 'object' && marginsObj !== source) {
    readMarginAutoFromStyleFields(marginsObj, out);
  }
}

function parseMarginAutoHookValue(value, out) {
  if (value == null || value === false) return;
  if (value === true) { out.top = true; out.right = true; out.bottom = true; out.left = true; return; }
  if (typeof value === 'string') { parseMarginAutoString(value, out); return; }
  if (Array.isArray(value)) {
    if (!value.length) return;
    const sides = value.map((v) => (typeof v === 'string' ? marginSideFromKey(v.replace(/^-/, '')) : null));
    const hasAutoWord = value.some((v) => typeof v === 'string' && v.trim().toLowerCase() === 'auto');
    if (!hasAutoWord && sides.every((s) => s !== null)) {
      for (let i = 0; i < sides.length; i++) out[sides[i]] = true;
      return;
    }
    applyShorthandTokens(value.slice(0, 4), out, isAutoMarker);
    return;
  }
  if (typeof value === 'object') parseMarginAutoFromHookObject(value, out, new Set());
}

function parseMarginAutoFromHookObject(obj, out, seen) {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
  seen.add(obj);
  if (typeof obj.getPropertyValue === 'function') readMarginAutoFromStyleFields(obj, out);
  let keys = EMPTY_ARRAY;
  try { keys = Object.keys(obj); } catch (_keysError) { keys = EMPTY_ARRAY; }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const v = readStyleFieldValue(obj, key);
    if (key === 'margin' || key === 'marginAll' || key === 'shorthand') {
      if (typeof v === 'string') parseMarginAutoString(v, out);
      else if (Array.isArray(v)) applyShorthandTokens(v.slice(0, 4), out, isAutoMarker);
      continue;
    }
    if (key === 'sides' || key === 'auto') {
      if (Array.isArray(v) || typeof v === 'string' || v === true) parseMarginAutoHookValue(v, out);
      continue;
    }
    const side = marginSideFromKey(key);
    if (side && isAutoMarker(v)) out[side] = true;
  }
}

function marginAutoOf(env, node, record) {
  if (node && typeof node === 'object' && env.marginAutoCache.has(node)) return env.marginAutoCache.get(node);
  const out = { top: false, right: false, bottom: false, left: false };
  if (record != null && typeof record === 'object') {
    try {
      if (Number.isNaN(readStyleF32(record, STYLE_U32.MT))) out.top = true;
      if (Number.isNaN(readStyleF32(record, STYLE_U32.MR))) out.right = true;
      if (Number.isNaN(readStyleF32(record, STYLE_U32.MB))) out.bottom = true;
      if (Number.isNaN(readStyleF32(record, STYLE_U32.ML))) out.left = true;
    } catch (_nanError) {
      // 非 typed StyleRecord：只读字符串字段形式。
    }
    try { readMarginAutoFromStyleFields(record, out); } catch (_recordFieldsError) { /* ignore malformed style fields */ }
  }
  if (node && typeof node === 'object') {
    try {
      if (node.styleRecord != null && node.styleRecord !== record) readMarginAutoFromStyleFields(node.styleRecord, out);
    } catch (_styleRecordError) { /* ignore */ }
    try {
      if (node.style != null) readMarginAutoFromStyleFields(node.style, out);
    } catch (_styleError) { /* ignore */ }
  }
  if (node && typeof node === 'object' && node.pseudoMarginAuto !== undefined) {
    try { parseMarginAutoHookValue(node.pseudoMarginAuto, out); } catch (_pseudoMarginAutoError) { /* ignore */ }
  }
  if (typeof env.getMarginAuto === 'function') {
    try { parseMarginAutoHookValue(env.getMarginAuto(node), out); } catch (_hookError) { /* ignore */ }
  }
  const frozen = { top: out.top, right: out.right, bottom: out.bottom, left: out.left };
  if (node && typeof node === 'object') env.marginAutoCache.set(node, frozen);
  return frozen;
}

// ---------------------------------------------------------------------------
// StyleRecord 读取（严格经 air-contracts 的 STYLE_U32 索引与 readStyle* helper）
// ---------------------------------------------------------------------------

function readLen(rec, unitKey) {
  const base = STYLE_U32[unitKey];
  return { u: readStyleU32(rec, base), v: readStyleF32(rec, base + 1) };
}

// M1166: hosts that need `min()`/`max()`/`clamp()` lengths in the
// width/height/min/max/inset slots attach a decomposition object to
// the record itself under a well-known key. It is read verbatim here
// (fail-soft) so resolveLength can fold it against the containing
// block; the plain numeric slots written by the resolver stay
// untouched for every other reader.
const MATH_LENGTH_KEY = '__airMathLengths';

// M1441: resolver-attached math decompositions for the min/max constraint
// slots (`minWidth`/`maxWidth`/`minHeight`/`maxHeight`, camelCase or kebab
// spellings) live on the StyleRecord itself under MATH_LENGTH_KEY; they fold
// against the containing block in resolveClampedConstraint instead of the
// viewport-folded PX slot written for other readers.
function readAttachedMathLengths(rec) {
  if (!rec || typeof rec !== 'object') return null;
  try {
    const attached = rec[MATH_LENGTH_KEY];
    return attached && typeof attached === 'object' ? attached : null;
  } catch (_attachedError) {
    return null;
  }
}

function pickAttachedMathDecomp(table, camelKey, kebabKey) {
  if (!table || typeof table !== 'object') return null;
  try {
    const direct = table[camelKey];
    if (direct && typeof direct === 'object') return direct;
    const dashed = table[kebabKey];
    return dashed && typeof dashed === 'object' ? dashed : null;
  } catch (_pickError) {
    return null;
  }
}

function mathLengthDecompOfRecord(env, node) {
  try {
    const cache = env && env.mathDecompCache;
    if (cache && typeof cache.get === 'function' && node && typeof node === 'object') {
      if (cache.has(node)) return cache.get(node);
    }
    let resolved = null;
    const table = env && env.mathLengthDecomps;
    if (table && typeof table === 'object') {
      if (typeof table.get === 'function') {
        const hit = table.get(node);
        if (hit && typeof hit === 'object') resolved = hit;
      } else if (!Array.isArray(table) && !ArrayBuffer.isView(table)) {
        const hit = table[node];
        if (hit && typeof hit === 'object') resolved = hit;
      }
    }
    if (!resolved && table && typeof table === 'function') {
      const hit = table(node);
      if (hit && typeof hit === 'object') resolved = hit;
    }
    if (!resolved && env && typeof env.getMathLengthDecomps === 'function') {
      const hit = env.getMathLengthDecomps(node);
      if (hit && typeof hit === 'object') resolved = hit;
    }
    if (resolved) {
      if (cache && typeof cache.set === 'function' && node && typeof node === 'object') cache.set(node, resolved);
      return resolved;
    }
    const record = env && typeof env.getStyle === 'function' ? env.getStyle(node) : null;
    if (record && typeof record === 'object') {
      const attached = record[MATH_LENGTH_KEY];
      if (attached && typeof attached === 'object') {
        if (cache && typeof cache.set === 'function' && node && typeof node === 'object') cache.set(node, attached);
        return attached;
      }
    }
    if (cache && typeof cache.set === 'function' && node && typeof node === 'object') cache.set(node, null);
  } catch (_mathLengthError) {
    return null;
  }
  return null;
}

function hasMathLengthDecomp(env, node) {
  return mathLengthDecompOfRecord(env, node) !== null;
}

// M1166: fold one decomposed math length (`min(1180px, 100%)` etc.)
// against a containing-block base. Returns null when the declaration
// carries a percentage term and the base is indefinite (cyclic
// percentage -> auto), mirroring resolveLength's PCT rule. Plain
// `calc()`/`min()` expressions without any percentage term resolve
// through evaluateCalc with the same contexts the resolver used.
function resolveMathDecomp(decomp, base, S, vp, rootFontSize) {
  if (!decomp || typeof decomp !== 'object') return null;
  const type = typeof decomp.type === 'string' ? decomp.type.toLowerCase() : '';
  const branchValue = (b) => {
    if (!b || typeof b !== 'object') return null;
    const pct = Number.isFinite(b.pct) ? b.pct : null;
    const px = Number.isFinite(b.px) ? b.px : 0;
    if (pct !== null && pct !== 0) {
      if (base == null) return null;
      return (base * pct) / 100 + px;
    }
    const expression = typeof b.expression === 'string' ? b.expression : '';
    if (expression) {
      try {
        const fs = S && Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16;
        const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
        const res = evaluateCalc(expression, {
          parentFontSize: fs,
          rootFontSize: remBase,
          viewport: vp || undefined,
          percentBase: base == null ? 0 : base,
        });
        if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value;
      } catch (_mathEvalError) {
        return null;
      }
      return null;
    }
    return px;
  };
  if (Array.isArray(decomp.branches) && decomp.branches.length > 0) {
    const values = decomp.branches.map(branchValue);
    if (values.some((v) => v === null)) {
      // A percentage branch against an indefinite base stays auto
      // (cyclic percentage), matching the PCT slot rule.
      if (base == null) return null;
      return null;
    }
    if (type === 'min') return Math.min(...values);
    if (type === 'max') return Math.max(...values);
    if (type === 'clamp' && values.length === 3) {
      return Math.min(Math.max(values[1], values[0]), values[2]);
    }
    return values[0];
  }
  const pct = Number.isFinite(decomp.pct) ? decomp.pct : null;
  const px = Number.isFinite(decomp.px) ? decomp.px : null;
  const cap = Number.isFinite(decomp.cap) ? decomp.cap : null;
  const lo = Number.isFinite(decomp.min) ? decomp.min : null;
  if (pct !== null && pct !== 0) {
    if (base == null) return null;
    let out = (base * pct) / 100 + (px || 0);
    if (type === 'max') { if (cap !== null) out = Math.max(out, cap); return out; }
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
    try {
      const fs = S && Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16;
      const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
      const res = evaluateCalc(expression, {
        parentFontSize: fs,
        rootFontSize: remBase,
        viewport: vp || undefined,
        percentBase: base == null ? 0 : base,
      });
      if (res && res.unit === 'px' && Number.isFinite(res.value)) return res.value;
    } catch (_mathEvalError) {
      return null;
    }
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
    if (cap !== null && type !== 'max') return Math.min(px, cap);
    return px;
  }
  return null;
}

function mathDecompHasPercentage(decomp) {
  if (!decomp || typeof decomp !== 'object') return false;
  if (Number.isFinite(decomp.pct) && decomp.pct !== 0) return true;
  if (Array.isArray(decomp.branches)) {
    for (let i = 0; i < decomp.branches.length; i++) {
      const b = decomp.branches[i];
      if (b && typeof b === 'object' && Number.isFinite(b.pct) && b.pct !== 0) return true;
    }
  }
  return false;
}

function mathWidthDecompOf(env, node) {
  const decomp = mathLengthDecompOfRecord(env, node);
  if (!decomp || typeof decomp !== 'object') return null;
  const widthDecomp = decomp.width || decomp;
  return widthDecomp && typeof widthDecomp === 'object' ? widthDecomp : null;
}

function hasPercentageMathWidth(env, node, S) {
  if (!S || !S.width) return false;
  if (S.width.u === UNIT.PCT || isPercentageMathLength(S.width)) return true;
  return mathDecompHasPercentage(mathWidthDecompOf(env, node));
}

function hasPercentageMathHeight(env, node, S) {
  if (!S || !S.height) return false;
  if (S.height.u === UNIT.PCT || isPercentageMathLength(S.height)) return true;
  const decomp = mathLengthDecompOfRecord(env, node);
  return !!decomp && mathDecompHasPercentage(decomp.height);
}

// Intrinsic height with an indefinite containing block: fold non-percentage
// math decompositions, and let percentage terms behave as auto (cyclic).
function intrinsicHeightSpec(env, node, S, vp, rootFontSize) {
  const mathH = mathHeightOf(env, node, null, S, vp, rootFontSize);
  if (mathH != null) return mathH;
  if (hasPercentageMathHeight(env, node, S)) return null;
  return resolveLength(S.height, null, S, vp, rootFontSize);
}

function mathWidthOf(env, node, cbW, S, vp, rootFontSize) {
  const widthDecomp = mathWidthDecompOf(env, node);
  if (!widthDecomp) return null;
  return resolveMathDecomp(widthDecomp, cbW, S, vp, rootFontSize);
}

function mathHeightOf(env, node, cbH, S, vp, rootFontSize) {
  const decomp = mathLengthDecompOfRecord(env, node);
  if (!decomp) return null;
  const heightDecomp = decomp.height;
  if (!heightDecomp || typeof heightDecomp !== 'object') return null;
  return resolveMathDecomp(heightDecomp, cbH, S, vp, rootFontSize);
}

function readStyleSnapshot(rec) {
  const f = (key) => readStyleF32(rec, STYLE_U32[key]);
  const u = (key) => readStyleU32(rec, STYLE_U32[key]);
  const rawDisplayWord = u('DISPLAY');
  const display = normalizeDisplayValue(rawDisplayWord);
  const attachedMath = readAttachedMathLengths(rec);
  return {
    display,
    rawDisplay: rawTableDisplayValue(rawDisplayWord),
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
    minWMath: pickAttachedMathDecomp(attachedMath, 'minWidth', 'min-width'),
    maxWMath: pickAttachedMathDecomp(attachedMath, 'maxWidth', 'max-width'),
    minHMath: pickAttachedMathDecomp(attachedMath, 'minHeight', 'min-height'),
    maxHMath: pickAttachedMathDecomp(attachedMath, 'maxHeight', 'max-height'),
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
    textOverflow: textOverflowFromStyleFields(rec),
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

// ---------------------------------------------------------------------------
// M922 transform percentage translates（声明 own border-box 为百分比基准）
// ---------------------------------------------------------------------------
// Style resolution cannot fold `%` translate lengths: CSS Transforms L1
// §5.2 resolves them against the element's own border-box width/height,
// which only layout knows. The resolver therefore interns such lists as
// `{ matrix, pctW, pctH }` records (absolute parts composed, percentage
// parts kept as translation-column coefficient vectors) behind
// TRANSFORM_REF. Layout resolves the record against the final border box
// and, when the resolved matrix is a pure translation, shifts the whole
// subtree record span by (tx, ty) — children, lines and padding boxes
// ride along exactly like a relative-position offset — exposing the
// resolved matrix on the LayoutBox as `resolvedTransform` (the same
// finalization pattern as sticky metadata). Non-translation matrices
// (rotate/scale/skew/matrix with linear terms) never move layout boxes:
// they stay paint-time transforms, but the resolved matrix is still
// published so paint can prefer it over the raw side-table record. Hosts
// that do not pass `options.sideTables` (or a `getSideTables` hook) keep
// the historical behavior: no layout shift and no resolvedTransform, so
// existing layout consumers are unaffected. All reads are fail-soft:
// throwing getters, hostile side tables and malformed records resolve to
// "no percent transform" instead of failing the layout pass.

function transformSideEntryAt(env, ref) {
  const table = env.transformSideTables;
  if (!table || typeof table !== 'object') return undefined;
  try {
    if (Array.isArray(table) || ArrayBuffer.isView(table)) return table[ref];
    if (typeof table.get === 'function') return table.get(ref);
    if (Object.prototype.hasOwnProperty.call(table, ref)) return table[ref];
  } catch (_sideEntryError) {
    return undefined;
  }
  return undefined;
}

function percentTransformRecordOf(env, record) {
  if (record == null || typeof record !== 'object') return null;
  let ref;
  try {
    ref = readStyleU32(record, STYLE_U32.TRANSFORM_REF);
  } catch (_refError) {
    return null;
  }
  if (typeof ref !== 'number' || !Number.isFinite(ref) || ref < 0 || ref === AUX_NONE) return null;
  const entry = transformSideEntryAt(env, ref);
  if (!entry || typeof entry !== 'object') return null;
  // A plain 6-number array carries no percentage parts (the resolver's
  // non-enumerable zero vectors included); only the record shape — or an
  // array with real enumerable coefficient vectors — qualifies.
  let hasPct = false;
  try {
    const pw = entry.pctW;
    const ph = entry.pctH;
    const live = (v) => Array.isArray(v) && (Number(v[0]) !== 0 || Number(v[1]) !== 0);
    hasPct = live(pw) || live(ph);
  } catch (_pctError) {
    return null;
  }
  return hasPct ? entry : null;
}

function resolvedPercentTransformOf(env, record, boxW, boxH) {
  const entry = percentTransformRecordOf(env, record);
  if (!entry) return null;
  let resolved = null;
  try {
    resolved = resolveTransformPercentMatrix(entry, boxW, boxH);
  } catch (_resolveError) {
    return null;
  }
  if (!resolved) return null;
  return resolved;
}

function isPureTranslationMatrix(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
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
    marAutoL: false,
    marAutoR: false,
    marAutoT: false,
    marAutoB: false,
  };
}

function edgesFor(env, node, S) {
  const E = edgesOf(S);
  if (!node || typeof node !== 'object' || isTextNode(node)) return E;
  const record = env.getStyle(node);
  const auto = marginAutoOf(env, node, record == null ? null : record);
  if (auto.left) { E.marAutoL = true; E.marL = 0; }
  if (auto.right) { E.marAutoR = true; E.marR = 0; }
  if (auto.top) { E.marAutoT = true; E.marT = 0; }
  if (auto.bottom) { E.marAutoB = true; E.marB = 0; }
  return E;
}

function distributeAutoMargins(free, leadAuto, trailAuto, leadVal, trailVal) {
  if (!(free > LAYOUT_EPS)) return { lead: leadVal, trail: trailVal };
  if (leadAuto && trailAuto) return { lead: leadVal + free / 2, trail: trailVal + free / 2 };
  if (leadAuto) return { lead: leadVal + free, trail: trailVal };
  if (trailAuto) return { lead: leadVal, trail: trailVal + free };
  return { lead: leadVal, trail: trailVal };
}

function resolveLength(len, base, S, vp, rootFontSize) {
  if (!len) return null;
  const v = len.v;
  if (!Number.isFinite(v)) return null;
  const remBase = Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
  // M1166: StyleRecords stamped by the cssText bridge encode
  // `width: min(1180px, 100%)`-style math lengths as UNIT.PX slots whose
  // f32 value slot instead carries the { pct, px, cap } decomposition
  // (a tiny object the contract readers pass through verbatim). Resolve
  // them here against the containing block: value = min/max/clamp of
  // (pct% of base + px) terms, capped at `cap` when present. Plain
  // numbers keep the historical fast path below, and a null base keeps
  // the cyclic-percentage auto behavior (callers treat null as auto).
  if (v !== null && typeof v === 'object') {
    if (base == null) return null;
    const pctTerm = Number.isFinite(v.pct) ? (base * v.pct) / 100 : 0;
    const constTerm = Number.isFinite(v.px) ? v.px : 0;
    let out = pctTerm + constTerm;
    const cap = Number.isFinite(v.cap) ? v.cap : null;
    if (cap !== null) {
      const type = typeof v.type === 'string' ? v.type.toLowerCase() : '';
      if (type === 'max') out = Math.max(out, cap);
      else if (type === 'clamp') {
        const lo = Number.isFinite(v.min) ? v.min : null;
        if (lo !== null && out < lo) out = lo;
        if (cap !== null && out > cap) out = cap;
      } else out = Math.min(out, cap);
      return out;
    }
    const type = typeof v.type === 'string' ? v.type.toLowerCase() : '';
    if (type === 'max') return out;
    if (type === 'clamp') {
      const lo = Number.isFinite(v.min) ? v.min : null;
      return lo !== null && out < lo ? lo : out;
    }
    return out;
  }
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

function mathLengthDecompOf(len) {
  if (!len || typeof len !== 'object') return null;
  const v = len.v;
  if (v === null || typeof v !== 'object') return null;
  return v;
}

function isPercentageMathLength(len) {
  const d = mathLengthDecompOf(len);
  return !!d && mathDecompHasPercentage(d);
}

// M1441: min/max constraint resolution shared by width/height clamping and
// the flex main-size paths. A resolver-attached math decomposition
// (`max-width: calc(100% - 40px)` / `min(540px, 100%)` / `clamp(...)`) folds
// against the containing block base; percentage math behaves cyclically in
// intrinsic sizing exactly like a PCT slot (min -> 0, max -> none).
function resolveClampedConstraint(S, lenKey, mathKey, base, vp, rootFontSize, intrinsicPct = false) {
  const decomp = S && S[mathKey] ? S[mathKey] : null;
  if (decomp) {
    if (intrinsicPct && mathDecompHasPercentage(decomp)) return null;
    return resolveMathDecomp(decomp, base, S, vp, rootFontSize);
  }
  const len = S ? S[lenKey] : null;
  if (!len) return null;
  if (intrinsicPct && (len.u === UNIT.PCT || isPercentageMathLength(len))) return null;
  return resolveLength(len, base, S, vp, rootFontSize);
}

function clampWidthConstraint(S, E, borderW, isBorderBox, cbW, vp, rootFontSize, intrinsicPct = false) {
  const pad = E.padH + E.borH;
  // M605: during intrinsic sizing a percentage min-width acts as 0 and a
  // percentage max-width as none (CSS Sizing §5.2 cyclic percentages),
  // instead of resolving against the outer containing block. Definite-CB
  // placement keeps resolving percentages normally.
  const minV = resolveClampedConstraint(S, 'minW', 'minWMath', cbW, vp, rootFontSize, intrinsicPct);
  const maxV = resolveClampedConstraint(S, 'maxW', 'maxWMath', cbW, vp, rootFontSize, intrinsicPct);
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
  const minV = resolveClampedConstraint(S, 'minH', 'minHMath', cbH, vp, rootFontSize, false);
  const maxV = resolveClampedConstraint(S, 'maxH', 'maxHMath', cbH, vp, rootFontSize, false);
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

// ---------------------------------------------------------------------------
// M813 aspect-ratio + replaced intrinsic sizing（CSS Sizing §6.1/§6.2、CSS2 §10.3.2/§10.6.2）
// 旁路通道与 vertical-align（M658）同构：80 字 StyleRecord 无 aspect-ratio 槽位，值经
// `options.getAspectRatio(node)` 或 style 记录/节点 style 字符串字段供给。对照 Rust
// `box_model.rs:apply_aspect_ratio` / `replaced_intrinsic_size` 口径：
//   - 比值作用在 content-box（Rust 注释「比例作用在内容盒上」），border-box 由 pad/border 加回；
//   - 高定+宽 auto → 按高算宽；宽定/双 auto → 按宽算高（双 auto 时宽度先按当前宽走，Rust 同口径）；
//   - 两轴 definite 时忽略比值；显式 height_definite 含强制高（forced_h）与 CSS height
//     （含对不定 CB 解析为 null 的百分比 height → auto）——JS 侧 resolveLength 返回 null 即 auto；
//   - replaced 固有尺寸定高后抑制 aspect-ratio 重算（Rust `replaced_h.is_none()` 门）；
//     反之 JS 侧显式 aspect-ratio 在两轴都 auto 且有固有比时优先于固有比定高（Rust 分支顺序镜像）。
// 纯解析层 `parseAspectRatioValue` 对非法/零/负分量返回 null（fail-safe 忽略比值，
// 保持既存布局），与 rust parse_f32 失败取 0 后 `rw>0 && rh>0` 门一致。
// ---------------------------------------------------------------------------

function cleanAspectRatioString(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\s*!important\s*$/i, '').trim() : '';
}

// Single <number> token for a ratio component (CSS <ratio> = <positive-number> / <positive-number>,
// decimals + optional exponent; sign rejected by the caller).
const AR_NUMBER_RE = /^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseAspectRatioComponent(text) {
  const t = String(text).trim();
  if (!AR_NUMBER_RE.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Parse a CSS `aspect-ratio` value into `{ w, h, auto }` (bare ratio w/h) or
 * `{ w: null, h: null, auto: true }` for a plain `auto`, or null when the value
 * declares no usable ratio (unset/invalid/zero/negative components; fail-safe).
 * Grammar (CSS Sizing §6): `auto` | `auto && <ratio>` | `<ratio>` | `<ratio> && auto`,
 * `<ratio>` = `<number> [ / <number> ]` (single number means `n / 1`).
 * `auto` only selects the natural-ratio fallback; a following ratio always wins.
 * Numeric input (hook returning a JS number) is treated as `n / 1`.
 * The `auto && a/b` and `a/b && auto` two-token forms collapse to their ratio.
 */
export function parseAspectRatioValue(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? { w: raw, h: 1, auto: false } : null;
  }
  if (typeof raw === 'object') {
    // Hook description shapes: { width, height } / { ratio } / { w, h }.
    const direct = typeof raw.ratio === 'number' || typeof raw.ratio === 'string' ? raw.ratio : null;
    if (direct !== null) return parseAspectRatioValue(direct);
    const wRaw = raw.width !== undefined ? raw.width : raw.w;
    const hRaw = raw.height !== undefined ? raw.height : raw.h;
    if (wRaw !== undefined || hRaw !== undefined) {
      const w = typeof wRaw === 'number' ? wRaw : parseAspectRatioComponent(wRaw == null ? '' : wRaw);
      const h = typeof hRaw === 'number' ? hRaw : parseAspectRatioComponent(hRaw == null ? '' : hRaw);
      if (w != null && h != null && w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) {
        return { w, h, auto: false };
      }
      return null;
    }
    return null;
  }
  if (typeof raw !== 'string') return null;
  const s = cleanAspectRatioString(raw).toLowerCase();
  if (!s) return null;
  if (s === 'auto') return { w: null, h: null, auto: true };
  // `auto && 16/9` / `16/9 && auto` (whitespace tolerant; bare `auto` handled above).
  const parts = s.split('&&').map((p) => p.trim());
  let ratioText = s;
  if (parts.length === 2) {
    const nonAuto = parts.filter((p) => p !== 'auto');
    if (nonAuto.length !== 1 || !nonAuto[0]) return null;
    ratioText = nonAuto[0];
  } else if (parts.length > 2) {
    return null;
  }
  if (ratioText === 'auto') return { w: null, h: null, auto: true };
  const slash = ratioText.split('/');
  if (slash.length > 2) return null;
  if (slash.length === 1) {
    const w = parseAspectRatioComponent(slash[0]);
    return w != null ? { w, h: 1, auto: false } : null;
  }
  const w = parseAspectRatioComponent(slash[0]);
  const h = parseAspectRatioComponent(slash[1]);
  if (w == null || h == null) return null;
  return { w, h, auto: false };
}

/**
 * Resolve the preferred ratio for a node: explicit `aspect-ratio` wins; a plain
 * `auto` (or no declaration) falls back to the replaced intrinsic ratio when the
 * host supplies natural dimensions. Returns `{ w, h }` or null.
 */
function preferredRatioFromDecl(decl, intrinsic) {
  if (decl && decl.w != null && decl.h != null) return { w: decl.w, h: decl.h };
  if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
    return { w: intrinsic.width, h: intrinsic.height };
  }
  return null;
}

// M841: effective contrast for svg nodes — viewBox aspect first (authored
// width/height attributes do not change the intrinsic ratio), then the
// host intrinsic-pair ratio. Non-svg nodes keep preferredRatioFromDecl.
function intrinsicRatioForNode(env, node, decl, intrinsic) {
  if (decl && decl.w != null && decl.h != null) return { w: decl.w, h: decl.h };
  if (node && typeof node === 'object' && node.nodeType === 1 && nodeTagLower(node) === 'svg') {
    const svgRatio = svgIntrinsicRatioOf(node);
    if (svgRatio) return svgRatio;
  }
  if (intrinsic && intrinsic.width > 0 && intrinsic.height > 0) {
    return { w: intrinsic.width, h: intrinsic.height };
  }
  return null;
}

function readAspectRatioFromDeclarations(text) {
  if (typeof text !== 'string' || !text) return null;
  const decls = text.split(';');
  let found = null;
  for (let i = 0; i < decls.length; i++) {
    const idx = decls[i].indexOf(':');
    if (idx < 0) continue;
    if (decls[i].slice(0, idx).trim().toLowerCase() === 'aspect-ratio') {
      const val = decls[i].slice(idx + 1).trim();
      if (cleanAspectRatioString(val)) found = val;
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
      if (fromCss != null) return fromCss;
    }
    const getProp = source.getPropertyValue;
    if (typeof getProp === 'function') {
      try {
        const v = getProp.call(source, 'aspect-ratio');
        if (typeof v === 'string' && cleanAspectRatioString(v)) return v;
      } catch (_getError) { /* ignore */ }
    }
  } catch (_fieldError) { /* ignore malformed style fields */ }
  return null;
}

/**
 * Declared `aspect-ratio` for a node (M813): style record string fields ->
 * node.style -> node.pseudoAspectRatio / node.aspectRatio -> `options.getAspectRatio(node)`
 * hook. First non-empty channel wins (same precedence as verticalAlignOf);
 * the hook may return a string, a number, or a `{ width, height }` / `{ ratio }`
 * description object. Undeclared yields null (no ratio, all existing layout intact).
 */
function aspectRatioDeclOf(env, node, record) {
  if (node && typeof node === 'object' && env.aspectRatioCache && env.aspectRatioCache.has(node)) {
    return env.aspectRatioCache.get(node);
  }
  let value = null;
  const consider = (src) => {
    if (value != null || src == null) return;
    const v = aspectRatioDeclFromStyleFields(src);
    if (v !== null && v !== undefined && v !== '') value = v;
  };
  consider(record);
  if (node && typeof node === 'object') consider(node.style);
  if (value == null && node && typeof node === 'object') {
    const pseudo = node.pseudoAspectRatio !== undefined ? node.pseudoAspectRatio : node.aspectRatio;
    if (pseudo !== undefined && pseudo !== null && pseudo !== '') value = pseudo;
  }
  if (value == null && typeof env.getAspectRatio === 'function') {
    try { value = env.getAspectRatio(node); } catch (_hookError) { value = null; }
  }
  const out = value == null ? null : parseAspectRatioValue(value);
  if (node && typeof node === 'object' && env.aspectRatioCache) env.aspectRatioCache.set(node, out);
  return out;
}

function positiveFiniteSizeField(source, widthKey, heightKey) {
  if (!source || typeof source !== 'object') return null;
  let w;
  let h;
  try {
    w = source[widthKey];
    h = source[heightKey];
  } catch (_fieldError) {
    return null;
  }
  const wn = typeof w === 'string' ? Number(w) : w;
  const hn = typeof h === 'string' ? Number(h) : h;
  if (!Number.isFinite(wn) || !Number.isFinite(hn) || !(wn > 0) || !(hn > 0)) return null;
  return { width: wn, height: hn };
}

// M841: inline <svg> intrinsic sizing. A viewBox-only <svg> (no width /
// height attributes — e.g. BH.logo() `viewBox='-0.5 -0.5 34.2 18.7'` with
// CSS `.logo svg { width: min(19rem, 100%); height: auto }`) has no
// naturalWidth/Height readback and no host getIntrinsicSize provider, so
// the replaced path above never fires: width:auto + height:auto collapses
// to content height (0 for a childless svg) and the raster quad is
// skipped. Per SVG2 §5.7 / CSS Sizing the viewBox supplies both the
// intrinsic size (its width/height) and the intrinsic aspect ratio; the
// authored width/height attributes win as the intrinsic size when both
// are absolute lengths, and fill a missing axis from the viewBox size
// otherwise (mirroring air-svg's deriveSize/deriveRasterSize). Fractional
// viewBox dimensions keep their exact ratio — no rounding here (callers
// rasterizing round at their own boundary).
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

export function svgViewBoxSizeOf(node) {
  if (!node || typeof node !== 'object' || node.nodeType !== 1) return null;
  const raw = svgAttrValueOf(node, 'viewbox');
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))
    || !(parts[2] > 0) || !(parts[3] > 0)) return null;
  return { width: parts[2], height: parts[3] };
}

function svgIntrinsicSizeOf(node) {
  if (!node || typeof node !== 'object' || node.nodeType !== 1) return null;
  if (nodeTagLower(node) !== 'svg') return null;
  const vb = svgViewBoxSizeOf(node);
  const attrW = svgLengthAttrOf(node, 'width');
  const attrH = svgLengthAttrOf(node, 'height');
  if (attrW !== null && attrH !== null) return { width: attrW, height: attrH };
  if (vb) {
    // A single authored axis rescales the other axis through the viewBox
    // aspect (SVG2 §5.7: a definite width/height attribute with a viewBox
    // derives the complementary intrinsic dimension by the ratio), so
    // `width='32' viewBox='0 0 100 50'` is intrinsically 32x16, not 32x50.
    if (attrW !== null) return { width: attrW, height: (attrW * vb.height) / vb.width };
    if (attrH !== null) return { width: (attrH * vb.width) / vb.height, height: attrH };
    return { width: vb.width, height: vb.height };
  }
  return null;
}

// SVG intrinsic aspect ratio for the replaced path: viewBox aspect first,
// then the authored width/height pair. This covers the one-authored-axis
// shape (no viewBox) where svgIntrinsicSizeOf cannot form a size pair.
function svgIntrinsicRatioOf(node) {
  const vb = svgViewBoxSizeOf(node);
  if (vb) return { w: vb.width, h: vb.height };
  const attrW = svgLengthAttrOf(node, 'width');
  const attrH = svgLengthAttrOf(node, 'height');
  if (attrW !== null && attrH !== null) return { w: attrW, h: attrH };
  return null;
}

/**
 * Replaced-element intrinsic size (M813 minimal surface, CSS2 §10.3.2/§10.6.2):
 * node `naturalWidth`/`naturalHeight` host readback first, then
 * `options.getIntrinsicSize(node)` returning `{ width, height }` or
 * `{ naturalWidth, naturalHeight }`, then (M841) the inline `<svg>`
 * viewBox / authored-attribute intrinsic size. Only both-positive finite
 * pairs count; anything else yields null (the box sizes from CSS/content
 * as before).
 */
function replacedIntrinsicOf(env, node) {
  if (!node || typeof node !== 'object') return null;
  const fromNode = positiveFiniteSizeField(node, 'naturalWidth', 'naturalHeight');
  if (fromNode) return fromNode;
  if (typeof env.getIntrinsicSize === 'function') {
    let hookValue = null;
    try { hookValue = env.getIntrinsicSize(node); } catch (_hookError) { hookValue = null; }
    if (hookValue && typeof hookValue === 'object') {
      const a = positiveFiniteSizeField(hookValue, 'width', 'height');
      if (a) return a;
      const b = positiveFiniteSizeField(hookValue, 'naturalWidth', 'naturalHeight');
      if (b) return b;
    }
  }
  // M841: inline <svg> viewBox / authored-attribute intrinsic size (see
  // svgIntrinsicSizeOf above). Host providers above still win.
  return svgIntrinsicSizeOf(node);
}

/**
 * Apply the preferred (explicit-or-intrinsic) ratio to a content-box pair.
 * Mirrors Rust `apply_aspect_ratio`: height auto (incl. double-auto) derives
 * height from the current width; height definite + width auto derives width
 * from the height; both definite keeps both. `widthDefinite`/`heightDefinite`
 * are the caller's definite flags (declared/forced/stretched sizes count as
 * definite on their axis). Returns possibly-adjusted `{ contentW, contentH }`.
 */
function applyRatioToContentBox(ratio, contentW, contentH, widthDefinite, heightDefinite) {
  if (!ratio || !(ratio.w > 0) || !(ratio.h > 0)) return { contentW, contentH };
  if (!heightDefinite) {
    return { contentW, contentH: Math.max(0, contentW) * (ratio.h / ratio.w) };
  }
  if (!widthDefinite) {
    return { contentW: Math.max(0, contentH) * (ratio.w / ratio.h), contentH };
  }
  return { contentW, contentH };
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

function widthCacheKey(maxWidth) {
  return Number.isFinite(maxWidth) && maxWidth >= 0 ? 'w' + maxWidth : 'n';
}

// M710/M940 trailing letter-spacing: the font engine folds letter-spacing
// into the last glyph advance, so a measured run width carries one extra
// spacing past the last glyph's ink, and Chrome keeps that folded extent in
// the inline box AND in the line-alignment extent (Chrome span rect 64.8125
// for `开始斩击` @15px ls1.2; centered/right glyph pen origins use untrimmed
// 64.81). The spacing is therefore recorded as informational `trailingTrim`
// and never subtracted from `measured.width`, last line `w`, or line
// alignment extents: intrinsic sizing, flex bases, wrap limits and
// center/right/end positions all use the untrimmed width (M927 proved
// trimming intrinsic width hands a span a 63.6 wrap limit for a 64.8 run,
// forcing a CJK soft wrap).
// Detection: probe whether the host folds ls (single-char delta == ls);
// hosts that ignore letter-spacing report folded=false and keep
// trailingTrim unset (0).
function letterSpacingOf(style) {
  const ls = style && Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0;
  return ls !== 0 ? ls : 0;
}

// M1441: per-line text slices ride on line frames as a non-enumerable string
// so paint-time consumers (air-runtime settled multi-line paint) can shape
// each settled line independently without re-wrapping the whole run. Kept
// non-enumerable so existing line-shape equality assertions stay intact.
function defineLineText(line, text) {
  if (!line || typeof line !== 'object' || typeof text !== 'string') return line;
  try {
    Object.defineProperty(line, 'text', {
      value: text, enumerable: false, writable: true, configurable: true,
    });
  } catch (_lineTextError) { /* ignore */ }
  return line;
}

function normalizeMeasured(out) {
  let width = 0;
  let height = 0;
  let rawLines = null;
  if (out && typeof out === 'object') {
    width = Number.isFinite(out.width) ? Math.max(0, out.width) : 0;
    height = Number.isFinite(out.height) ? Math.max(0, out.height) : 0;
    if (Array.isArray(out.lines)) rawLines = out.lines;
  }
  const lines = [];
  if (rawLines) {
    for (let i = 0; i < rawLines.length; i++) {
      const l = rawLines[i];
      if (!l || typeof l !== 'object') continue;
      const line = {
        x: finiteOr(l.x, 0),
        y: finiteOr(l.y, 0),
        w: Math.max(0, finiteOr(l.w, 0)),
        h: Math.max(0, finiteOr(l.h, 0)),
      };
      if (typeof l.text === 'string') defineLineText(line, l.text);
      lines.push(line);
    }
  }
  if (!lines.length) lines.push({ x: 0, y: 0, w: width, h: height });
  return { width, height, lines };
}

function estimateLineHeight(style) {
  const fs = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
  return Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : fs * 1.2;
}

function measureRunRaw(env, text, style, record, maxWidth) {
  if (typeof env.measureTextRun === 'function') {
    const input = { text, style, record: record == null ? null : record };
    if (Number.isFinite(maxWidth) && maxWidth >= 0) {
      input.maxWidth = maxWidth;
      input.availableWidth = maxWidth;
    }
    const measured = normalizeMeasured(env.measureTextRun(input));
    // M710/M940: record the trailing letter-spacing folded into the last
    // advance as informational `trailingTrim`; `measured.width`, line frames
    // and alignment extents all stay untrimmed so intrinsic/flex/wrap
    // budgets and line positions match Chrome. A host that ignores
    // letterSpacing probes as not folded and keeps trailingTrim unset.
    const ls = letterSpacingOf(style);
    // M993: a bounded center/right/end measure returns a container-wide box
    // (measured.width == maxWidth, glyphs offset inside the line frame), so
    // there is no folded trailing letter-spacing on the run extent to record;
    // recording it made exact-fit inline packing treat the host-aligned box
    // as an untrimmed run. The run extent is the line frame w, not width.
    const hostAlignedBox = Number.isFinite(maxWidth) && maxWidth >= 0
      && measured.lines.length === 1
      && Math.abs(measured.width - maxWidth) <= LAYOUT_EPS
      && Math.abs(finiteOr(measured.lines[0].x, 0)) > LAYOUT_EPS;
    const isCollapsedSpaceProbe = maxWidth == null && text === ' ';
    if (!isCollapsedSpaceProbe && !hostAlignedBox && ls !== 0 && typeof text === 'string' && text.length > 0) {
      const trimmedText = text.replace(/[ \t\r\n\f]+$/, '');
      if (trimmedText !== text || trimmedText.length === 0) {
        // Trailing collapsible whitespace is already trimmed by the host
        // measurer (layoutText drops it); nothing to subtract here.
      } else if (measured.lines.length <= 1) {
        const probeKey = record && typeof record === 'object' ? record : style;
        const cache = env.letterProbeCache || (env.letterProbeCache = new Map());
        let probe = cache.get(probeKey);
        if (probe === undefined) {
          // Single-char probe: if the host folds letter-spacing into the
          // advance, width('X') - width('') == advance + ls; the trimmed
          // expectation for the run is unneeded — instead check whether the
          // run width includes exactly one extra ls by comparing against a
          // no-spacing re-measure is too costly, so use the probe delta:
          // delta = advance + ls. The run's last glyph carries the same ls,
          // so trimming applies iff ls is folded (delta includes ls) which
          // holds for the air-font measurer; charMeasurer-style hosts that
          // ignore letterSpacing report delta == advance and must not trim.
          const single = normalizeMeasured(env.measureTextRun({ text: 'X', style, record: record == null ? null : record }));
          const empty = normalizeMeasured(env.measureTextRun({ text: '', style, record: record == null ? null : record }));
          const delta = single.width - empty.width;
          // advance unknown; folded iff delta differs from the no-ls delta.
          // The no-ls delta is probed once with ls=0 style clone.
          const probeStyle = Object.assign({}, style, { letterSpacing: 0 });
          const singleNoLs = normalizeMeasured(env.measureTextRun({ text: 'X', style: probeStyle, record: record == null ? null : record }));
          // delta includes ls iff single.width - singleNoLs.width == ls.
          const folded = Math.abs((single.width - singleNoLs.width) - ls) <= 1e-6;
          probe = folded;
          cache.set(probeKey, folded);
        }
        if (probe) measured.trailingTrim = ls;
      }
    }
    return measured;
  }
  const fs = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
  const width = Math.max(0, text.length * fs * 0.5);
  const height = estimateLineHeight(style);
  return { width, height, lines: [{ x: 0, y: 0, w: width, h: height }] };
}

const FALLBACK_PROHIBIT_START = new Set(Array.from('，。、；：！？）］｝】』」》〕”’…％,.;:!?)]}%·・ー'));
const FALLBACK_PROHIBIT_END = new Set(Array.from('（［｛【「『《〔‘“([{'));
const FALLBACK_PROHIBIT_START_EXTRA = new Set([
  'ぁ', 'ぃ', 'ぅ', 'ぇ', 'ぉ', 'っ', 'ゃ', 'ゅ', 'ょ', 'ゎ',
  'ァ', 'ィ', 'ゥ', 'ェ', 'ォ', 'ッ', 'ャ', 'ュ', 'ョ', 'ヮ',
  'ー', '々', '〻', 'ゝ', 'ゞ', 'ヽ', 'ヾ', '〱', '〲', '〳', '〴', '〵',
  '·', '・',
]);
function isProhibitLineStart(ch) {
  return FALLBACK_PROHIBIT_START.has(ch) || FALLBACK_PROHIBIT_START_EXTRA.has(ch);
}
function isProhibitLineEnd(ch) {
  return FALLBACK_PROHIBIT_END.has(ch);
}
function firstCodePointOf(text) {
  return text ? String.fromCodePoint(text.codePointAt(0)) : '';
}
function lastCodePointOf(text) {
  if (!text) return '';
  for (let i = text.length - 1; i >= 0; i--) {
    const cp = text.codePointAt(i);
    if (cp !== undefined) return String.fromCodePoint(cp);
  }
  return '';
}

function isCjkFallbackChar(cp) {
  return (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0x30ff)
    || (cp >= 0x3100 && cp <= 0x312f)
    || (cp >= 0x31c0 && cp <= 0x31ef)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xff00 && cp <= 0xffef)
    || (cp >= 0x20000 && cp <= 0x2fa1f);
}

// M817/R2: kinsoku word-boundary attachment (correct direction only).
// A prohibit-start char must not START a line, so a word that STARTS with
// such a char (e.g. the '·' separator token in 'FRUIT NINJA · …' with
// U+00B7 in FALLBACK_PROHIBIT_START, or '(foo' via FALLBACK_PROHIBIT_END)
// merges LEFT into the previous word — the following space is not a break
// opportunity. The reverse (a word ENDING in prohibit-start merging its
// FOLLOWING word) is never done: 'hello. world' breaks legally at the
// space ('.' stays at line end); absorbing the next word would remove a
// legal break and inflate min-content. No-space adjacency (word ending in
// a prohibit-end char) is already handled by the tokenizer's attachNext
// merge and the single-char pushUnit attach below.
function attachWordBoundaries(units) {
  const merged = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!u.space && u.text && merged.length) {
      const first = String.fromCodePoint(u.text.codePointAt(0));
      if (isProhibitLineStart(first) || isProhibitLineEnd(first)) {
        const prev = merged[merged.length - 1];
        if (prev.space && merged.length > 1) {
          const beforeSpace = merged[merged.length - 2];
          if (!beforeSpace.space) {
            beforeSpace.text += ' ' + u.text;
            merged.pop();
            continue;
          }
        }
        if (!prev.space) {
          prev.text += u.text;
          continue;
        }
      }
    }
    merged.push(u);
  }
  return merged;
}

function fallbackTokenizeLine(line) {
  const units = [];
  let word = '';
  const pushUnit = (text) => {
    if (!text) return;
    if (units.length && !units[units.length - 1].space && isProhibitLineStart(firstCodePointOf(text))) {
      const prev = units[units.length - 1];
      prev.text += text;
      return;
    }
    units.push({ text, space: false, attachNext: false });
    if (isProhibitLineEnd(lastCodePointOf(text))) {
      units[units.length - 1].attachNext = true;
    }
  };
  const flushWord = () => {
    if (word) {
      pushUnit(word);
      word = '';
    }
  };
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    if (cp === 0x20 || cp === 0x09) {
      flushWord();
      const last = units.length ? units[units.length - 1] : null;
      if (!last || !last.space) units.push({ text: ' ', space: true, attachNext: false });
      continue;
    }
    if (isCjkFallbackChar(cp)) {
      flushWord();
      pushUnit(ch);
      continue;
    }
    word += ch;
  }
  flushWord();
  const merged = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (merged.length) {
      const prev = merged[merged.length - 1];
      if (prev.attachNext && !u.space) {
        prev.text += u.text;
        prev.attachNext = isProhibitLineEnd(lastCodePointOf(prev.text));
        continue;
      }
    }
    merged.push(u);
  }
  // M1051: single-codepoint CJK units keep kinsoku adjacency even when the
  // tokenizer produced separate units (e.g. a closing punctuation after an
  // opening-bracket unit, or an opening bracket before a word unit). Merge
  // a prohibit-line-start single char LEFT and a prohibit-line-end single
  // char RIGHT until the chain is unbreakable; ASCII words keep their own
  // break rules (multi-char words are never split by this sweep).
  const swept = [];
  for (let i = 0; i < merged.length; i++) {
    const u = merged[i];
    swept.push(u);
    if (!u.space && Array.from(u.text).length === 1 && isProhibitLineEnd(u.text)) {
      u.attachNext = true;
    }
  }
  const finalUnits = [];
  for (let i = 0; i < swept.length; i++) {
    const u = swept[i];
    if (finalUnits.length && !u.space) {
      const prev = finalUnits[finalUnits.length - 1];
      if (!prev.space && prev.attachNext) {
        prev.text += u.text;
        prev.attachNext = isProhibitLineEnd(lastCodePointOf(prev.text));
        continue;
      }
      if (!prev.space && Array.from(u.text).length === 1
        && isProhibitLineStart(u.text) && Array.from(prev.text).length >= 1) {
        prev.text += u.text;
        prev.attachNext = isProhibitLineEnd(lastCodePointOf(prev.text));
        continue;
      }
    }
    finalUnits.push(u);
  }
  return attachWordBoundaries(finalUnits);
}

function wrapFallbackText(env, text, style, record, maxWidth, baseHeight) {
  const pieceCache = new Map();
  const measurePiece = (piece) => {
    let m = pieceCache.get(piece);
    if (m !== undefined) return m;
    if (!piece) {
      m = { w: 0, h: baseHeight };
    } else if (typeof env.measureTextRun === 'function') {
      // M993: measuring a lone collapsed space through measureRunRaw returns
      // the edge-trimmed 0 from hosts that drop line-edge space (layoutText),
      // so the fallback breaker packed words with no space advance
      // (等级 1 -> 等级1). Measure the separator flanked ('X X' minus the two
      // glyph advances) and synthesize the space piece from it; hosts that
      // return a real space width keep their measurement untouched.
      if (piece === ' ') {
        const lone = measureRunRaw(env, piece, style, record, null);
        if (!(lone.width > 0)) {
          const flanked = normalizeMeasured(env.measureTextRun({ text: 'X X', style, record: record == null ? null : record }));
          const glyph = normalizeMeasured(env.measureTextRun({ text: 'X', style, record: record == null ? null : record }));
          const glyphNoLsStyle = style && typeof style === 'object' ? Object.assign({}, style, { letterSpacing: 0 }) : style;
          const glyphNoLs = normalizeMeasured(env.measureTextRun({ text: 'X', style: glyphNoLsStyle, record: record == null ? null : record }));
          const sepW = flanked.width - glyph.width - glyphNoLs.width;
          if (Number.isFinite(sepW) && sepW > 0) {
            m = { w: sepW, h: lone.height > 0 ? lone.height : baseHeight };
            pieceCache.set(piece, m);
            return m;
          }
          m = { w: lone.width, h: lone.height > 0 ? lone.height : baseHeight };
          pieceCache.set(piece, m);
          return m;
        }
      }
      const raw = measureRunRaw(env, piece, style, record, null);
      m = { w: raw.width, h: raw.height > 0 ? raw.height : baseHeight };
    } else {
      const fs = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
      m = { w: Math.max(0, piece.length * fs * 0.5), h: baseHeight };
    }
    pieceCache.set(piece, m);
    return m;
  };
  const ws = style.whiteSpace;
  let preserveSpaces = false;
  let preserveNewlines = false;
  let collapseSpaces = true;
  if (typeof ws === 'string') {
    const nm = normalizeWhiteSpaceName(ws);
    preserveSpaces = nm === 'pre-wrap' || nm === 'break-spaces';
    preserveNewlines = nm === 'pre-wrap' || nm === 'pre-line' || nm === 'break-spaces';
    collapseSpaces = !preserveSpaces;
  } else {
    preserveSpaces = ws === WHITE_SPACE.PRE_WRAP || ws === WHITE_SPACE_BREAK_SPACES;
    preserveNewlines = ws === WHITE_SPACE.PRE_WRAP || ws === WHITE_SPACE.PRE_LINE || ws === WHITE_SPACE_BREAK_SPACES;
    collapseSpaces = !preserveSpaces;
  }
  const lineTexts = [];
  // M1051 kinsoku carry: a prohibit-line-start glyph must not begin a line.
  // When the next char would overflow and is prohibit-start, move the last
  // char of the current chunk together with it to the next line (only when
  // the chunk holds something besides the glyph itself, so degenerate
  // widths cannot loop). A prohibit-line-end glyph must not end a line:
  // when the following char would break after it, pull that char up too
  // when it fits together with the bracket. ASCII words are unaffected:
  // the carry only fires at the exact boundary char classes above.
  const carryToNextLine = (chunk, chunkW, nextCh) => {
    const cps = Array.from(chunk);
    if (cps.length < 2) return null;
    const last = cps[cps.length - 1];
    if (!isProhibitLineStart(nextCh)) return null;
    const moved = last + nextCh;
    const movedW = measurePiece(moved).w;
    const rest = cps.slice(0, -1).join('');
    const restW = chunkW - measurePiece(last).w;
    return { rest, restW, moved, movedW };
  };
  const pullDownProhibitEnd = (chunk, movedText) => {
    const cps = Array.from(chunk);
    if (cps.length < 2) return null;
    const last = cps[cps.length - 1];
    if (!isProhibitLineEnd(last)) return null;
    const rest = cps.slice(0, -1).join('');
    return { rest, restW: measurePiece(rest).w, moved: last + movedText, movedW: measurePiece(last + movedText).w };
  };
  const wrapPreserveSegment = (segment) => {
    let chunk = '';
    let chunkW = 0;
    for (const ch of segment) {
      const cm = measurePiece(ch);
      if (chunk !== '' && chunkW + cm.w > maxWidth + LAYOUT_EPS) {
        const carry = carryToNextLine(chunk, chunkW, ch);
        if (carry) {
          lineTexts.push(carry.rest);
          chunk = carry.moved;
          chunkW = carry.movedW;
        } else {
          const pull = pullDownProhibitEnd(chunk, ch);
          if (pull) {
            lineTexts.push(pull.rest);
            chunk = pull.moved;
            chunkW = pull.movedW;
          } else {
            lineTexts.push(chunk);
            chunk = ch;
            chunkW = cm.w;
          }
        }
      } else {
        chunk += ch;
        chunkW += cm.w;
      }
    }
    lineTexts.push(chunk);
  };
  const hardSplitToken = (tokenText) => {
    let chunk = '';
    let chunkW = 0;
    for (const ch of tokenText) {
      const cm = measurePiece(ch);
      if (chunk !== '' && chunkW + cm.w > maxWidth + LAYOUT_EPS) {
        const carry = carryToNextLine(chunk, chunkW, ch);
        if (carry) {
          lineTexts.push(carry.rest);
          chunk = carry.moved;
          chunkW = carry.movedW;
        } else {
          const pull = pullDownProhibitEnd(chunk, ch);
          if (pull) {
            lineTexts.push(pull.rest);
            chunk = pull.moved;
            chunkW = pull.movedW;
          } else {
            lineTexts.push(chunk);
            chunk = ch;
            chunkW = cm.w;
          }
        }
      } else {
        chunk += ch;
        chunkW += cm.w;
      }
    }
    return { chunk, chunkW };
  };
  const wrapCollapsedSegment = (segment) => {
    const units = fallbackTokenizeLine(segment);
    if (!units.length) {
      lineTexts.push('');
      return;
    }
    const spaceW = measurePiece(' ').w;
    let cur = '';
    let curW = 0;
    let pendingSpace = false;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.space) {
        if (cur !== '') pendingSpace = true;
        continue;
      }
      const um = measurePiece(u.text);
      const sepW = pendingSpace ? spaceW : 0;
      if (cur !== '' && curW + sepW + um.w <= maxWidth + LAYOUT_EPS) {
        cur += (pendingSpace ? ' ' : '') + u.text;
        curW += sepW + um.w;
        pendingSpace = false;
        continue;
      }
      if (cur !== '') {
        lineTexts.push(cur);
        cur = '';
        curW = 0;
      }
      pendingSpace = false;
      if (um.w <= maxWidth + LAYOUT_EPS) {
        cur = u.text;
        curW = um.w;
      } else {
        const tail = hardSplitToken(u.text);
        cur = tail.chunk;
        curW = tail.chunkW;
      }
    }
    if (cur !== '') lineTexts.push(cur);
  };
  const unified = (text == null ? '' : String(text)).replace(/\r\n?/g, '\n');
  const segments = preserveNewlines ? unified.split('\n') : [unified];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (preserveSpaces) {
      wrapPreserveSegment(seg);
    } else if (collapseSpaces) {
      wrapCollapsedSegment(preserveNewlines ? seg.replace(/[ \t\f\v]+/g, ' ') : seg.replace(/[ \t\n\f\r]+/g, ' '));
    } else {
      wrapPreserveSegment(seg);
    }
  }
  if (!lineTexts.length) lineTexts.push('');
  const lineH = baseHeight > 0 ? baseHeight : estimateLineHeight(style);
  const outLines = [];
  let maxW = 0;
  for (let i = 0; i < lineTexts.length; i++) {
    const lt = lineTexts[i];
    const w = lt ? measurePiece(lt).w : 0;
    if (w > maxW) maxW = w;
    const line = { x: 0, y: i * lineH, w, h: lineH };
    defineLineText(line, lt);
    outLines.push(line);
  }
  return { width: maxW, height: outLines.length * lineH, lines: outLines, trailingTrim: 0 };
}

function measureText(env, node, maxWidth, styleOverride) {
  const wKey = widthCacheKey(maxWidth);
  const unboundedKey = widthCacheKey(undefined);
  let byNode = env.measureCache.get(node);
  if (!byNode) {
    byNode = new Map();
    env.measureCache.set(node, byNode);
  }
  if (byNode.has(wKey)) return byNode.get(wKey);
  const text = getNodeText(node);
  const record = env.getStyle(node);
  const style = styleOverride && typeof styleOverride === 'object'
    ? styleOverride
    : getSnapshot(env, record == null ? null : record);
  if (typeof env.measureTextRun === 'function') env.measuredTextNodes.add(node);
  const softWrap = allowsSoftWrap(style.whiteSpace);
  const bounded = Number.isFinite(maxWidth) && maxWidth >= 0;
  // center/right/end 对齐即使在单行/不折行时也把 maxWidth 当作对齐盒宽度（字形 x 偏移与
  // rect 宽随 maxWidth 变化），不能复用无界测量结果；left/start/justify 才可复用。
  const align = style.textAlign;
  const alignSensitive = align === TEXT_ALIGN.CENTER || align === TEXT_ALIGN.RIGHT || align === TEXT_ALIGN.END
    || (typeof align === 'string' && /^(center|right|end)$/i.test(align.trim()));
  // 无界测量已经覆盖：① white-space nowrap/pre 不允许软折行，maxWidth 不改变测量结果；
  // ② 已有无界结果且单行宽度不超过 maxWidth，传入 maxWidth 不会折行也不改变结果。
  // 两种情况都直接复用无界缓存，避免对同一文本节点重复调用昂贵的 measureTextRun（字形整形）。
  // M940: exact-fit reuse for center/right styles. When the container width
  // equals the unbounded width (a flex item sized to its own max-content —
  // the fruit-ninja `开始斩击` shape), a bounded re-measure cannot change
  // the result (any honest host alignment offset is 0 at exact fit), so
  // reuse the unbounded frames instead of re-shaping at the same limit.
  // Wider containers keep the bounded re-measure: hosts that self-align
  // inside maxWidth report container-wide boxes there (M561 contract).
  const boundedUnchanged = (base) => !!base && base.lines.length <= 1
    && Math.abs(base.width - maxWidth) <= LAYOUT_EPS
    && (base.lines.length === 0 || Math.abs(finiteOr(base.lines[0].x, 0)) <= LAYOUT_EPS);
  if (bounded && !alignSensitive && (!softWrap || maxWidth > 0)) {
    const base = byNode.get(unboundedKey);
    if (base && (!softWrap || (base.lines.length <= 1 && base.width <= maxWidth + LAYOUT_EPS))) {
      byNode.set(wKey, base);
      return base;
    }
  }
  if (bounded && alignSensitive && softWrap && maxWidth > 0) {
    const base = byNode.get(unboundedKey);
    if (boundedUnchanged(base)) {
      byNode.set(wKey, base);
      return base;
    }
  }
  const runMaxWidth = bounded && (softWrap || alignSensitive) ? maxWidth : undefined;
  let measured = measureRunRaw(env, text, style, record == null ? null : record, runMaxWidth);
  if (bounded && maxWidth > 0 && softWrap
    && measured.lines.length <= 1 && measured.width > maxWidth + LAYOUT_EPS) {
    const baseH = measured.height > 0 ? measured.height : estimateLineHeight(style);
    measured = wrapFallbackText(env, text, style, record == null ? null : record, maxWidth, baseH);
  }
  byNode.set(wKey, measured);
  return measured;
}

function measureCollapsedSpace(env, node, style) {
  const record = env.getStyle(node);
  const recKey = record && typeof record === 'object' ? record : style;
  if (env.spaceCache.has(recKey)) return env.spaceCache.get(recKey);
  if (typeof env.measureTextRun === 'function') env.measuredTextNodes.add(node);
  let measured = measureRunRaw(env, ' ', style, record == null ? null : record, null);
  // M710/M940/M993: a lone collapsed space measured under normal white-space
  // collapses to width 0 in the font engine (edge-space trim drops it at a
  // line edge), but mid-line CSS collapses a whitespace sequence to ONE
  // preserved space whose advance is the flanked space advance (space glyph
  // advance + letter-spacing folded on it). A host that trims edge spaces
  // (layoutText) and a host that keeps the space advance agree on that
  // flanked value, so synthesize the separator from a flanked probe whenever
  // the lone-space measure does not already equal it; hosts that already
  // return the flanked width (e.g. charMeasurer) keep their measurement.
  if (!(measured.width > 0) && typeof env.measureTextRun === 'function') {
    const probeStyle = style && typeof style === 'object' ? style : null;
    const flanked = normalizeMeasured(env.measureTextRun({ text: 'X X', style: probeStyle, record: record == null ? null : record }));
    const glyph = normalizeMeasured(env.measureTextRun({ text: 'X', style: probeStyle, record: record == null ? null : record }));
    const glyphNoLsStyle = probeStyle ? Object.assign({}, probeStyle, { letterSpacing: 0 }) : probeStyle;
    const glyphNoLs = normalizeMeasured(env.measureTextRun({ text: 'X', style: glyphNoLsStyle, record: record == null ? null : record }));
    const sepW = flanked.width - glyph.width - glyphNoLs.width;
    if (Number.isFinite(sepW) && sepW > 0) {
      const h = measured.height > 0 ? measured.height : estimateLineHeight(style || {});
      measured = { width: sepW, height: h, lines: [{ x: 0, y: 0, w: sepW, h }], trailingTrim: 0 };
    }
  }
  env.spaceCache.set(recKey, measured);
  return measured;
}

function measureTextItem(env, item, maxWidth) {
  if (item.collapsed) {
    const S = item.S || textStyleSnapshot(env, item.node, null);
    return measureCollapsedSpace(env, item.node, S);
  }
  return measureText(env, item.node, maxWidth, item.S || undefined);
}

// ---------------------------------------------------------------------------
// M1404: partial-line text run splitting.
// A text run starting on a line that already holds inline content (inline
// siblings or any earlier item) and overflowing the remaining width must break
// inside the run: line 1 fills the remaining width and continuation lines wrap
// at the full container width. The host measurer accepts only one maxWidth per
// call, so the run is split at its first soft-wrap boundary (delegated to the
// host's own probe at the remaining width, or the fallback tokenizer for hosts
// that ignore maxWidth) and the remainder is measured at the container width.
// The resulting line frames are emitted as one multi-line box with x offsets
// stripped so finishLine settles left/center/right alignment per row exactly
// like an existing multi-line text run.
// ---------------------------------------------------------------------------

function preservesNewlinesWhiteSpace(ws) {
  if (typeof ws === 'string') {
    const s = normalizeWhiteSpaceName(ws);
    return s === 'pre' || s === 'pre-wrap' || s === 'prewrap' || s === 'pre-line' || s === 'preline' || s === 'break-spaces';
  }
  return ws === WHITE_SPACE.PRE || ws === WHITE_SPACE.PRE_WRAP
    || ws === WHITE_SPACE.PRE_LINE || ws === WHITE_SPACE.BREAK_SPACES;
}

function firstHardNewline(text) {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp === 10) return { start: i, end: i + 1 };
    if (cp === 13) return { start: i, end: text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1 };
  }
  return null;
}

function measureTextString(env, text, style, record, maxWidth) {
  const softWrap = allowsSoftWrap(safeGet(style, 'whiteSpace'));
  const align = safeGet(style, 'textAlign');
  const alignSensitive = align === TEXT_ALIGN.CENTER || align === TEXT_ALIGN.RIGHT || align === TEXT_ALIGN.END
    || (typeof align === 'string' && /^(center|right|end)$/i.test(align.trim()));
  const bounded = Number.isFinite(maxWidth) && maxWidth >= 0;
  const runMaxWidth = bounded && (softWrap || alignSensitive) ? maxWidth : undefined;
  let measured = measureRunRaw(env, text, style, record, runMaxWidth);
  if (bounded && maxWidth > 0 && softWrap
    && measured.lines.length <= 1 && measured.width > maxWidth + LAYOUT_EPS) {
    const baseH = measured.height > 0 ? measured.height : estimateLineHeight(style);
    measured = wrapFallbackText(env, text, style, record, maxWidth, baseH);
  }
  return measured;
}

function hostSplitTextRun(env, text, style, record, probe, remainingWidth, nl) {
  if (!probe || !Array.isArray(probe.lines) || probe.lines.length <= 1) return null;
  const fragWidth = Math.max(0, finiteOr(probe.lines[0].w, 0));
  // An unbreakable first unit wider than the remaining space (long word)
  // moves to the next line whole in CSS; never overflow a partial line with it.
  if (!(fragWidth > LAYOUT_EPS) || fragWidth > remainingWidth + LAYOUT_EPS) return null;
  const maxK = nl ? nl.start : text.length;
  if (maxK <= 0) return null;
  const cache = new Map();
  const probePrefix = (k) => {
    let entry = cache.get(k);
    if (entry !== undefined) return entry;
    const m = k > 0 ? measureRunRaw(env, text.slice(0, k), style, record, null) : null;
    if (!m || m.lines.length > 1) entry = null;
    else entry = { m, w: Math.max(0, finiteOr(m.lines.length ? m.lines[0].w : m.width, 0)) };
    cache.set(k, entry);
    return entry;
  };
  let lo = 1;
  let hi = maxK;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = probePrefix(mid);
    if (entry == null) return null;
    if (entry.w <= fragWidth + 0.01) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (best <= 0) return null;
  const chosen = probePrefix(best);
  if (!chosen) return null;
  const matchTol = Math.max(0.01, fragWidth * 1e-3);
  if (Math.abs(chosen.w - fragWidth) > matchTol) return null;
  const prefixText = text.slice(0, best);
  if (!isPreservingWhiteSpace(safeGet(style, 'whiteSpace')) && prefixText.trim() === '') return null;
  let remStart = best;
  if (nl && best >= nl.start) remStart = nl.end;
  if (remStart >= text.length) return null;
  return { prefixText, remainderText: text.slice(remStart), fragMeasured: chosen.m };
}

function fallbackSplitTextRun(env, text, style, record, remainingWidth, nl) {
  const ws = safeGet(style, 'whiteSpace');
  const preserveSpaces = isPreservingWhiteSpace(ws);
  const segmentEnd = nl ? nl.start : text.length;
  if (segmentEnd <= 0) return null;
  const rawSeg = text.slice(0, segmentEnd);
  let tokens = rawSeg;
  let offsets = null;
  if (!preserveSpaces) {
    // Collapse collapsible whitespace with the same set wrapFallbackText uses.
    const chars = [];
    const map = [0];
    let i = 0;
    while (i < rawSeg.length) {
      const ch = rawSeg[i];
      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\n' || ch === '\r') {
        i += 1;
        while (i < rawSeg.length) {
          const c2 = rawSeg[i];
          if (c2 === ' ' || c2 === '\t' || c2 === '\f' || c2 === '\v' || c2 === '\n' || c2 === '\r') i += 1;
          else break;
        }
        chars.push(' ');
        map.push(i);
      } else {
        chars.push(ch);
        i += 1;
        map.push(i);
      }
    }
    tokens = chars.join('');
    offsets = map;
  }
  const units = fallbackTokenizeLine(tokens);
  if (!units.length) return null;
  const boundarySet = new Set();
  let cursor = 0;
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    if (u.space) {
      while (cursor < tokens.length && (tokens[cursor] === ' ' || tokens[cursor] === '\t')) cursor += 1;
      if (preserveSpaces) boundarySet.add(offsets ? offsets[cursor] : cursor);
      continue;
    }
    if (tokens.startsWith(u.text, cursor)) {
      cursor += u.text.length;
    } else {
      const at = tokens.indexOf(u.text, cursor);
      if (at < 0) return null;
      cursor = at + u.text.length;
    }
    boundarySet.add(offsets ? offsets[cursor] : cursor);
  }
  const candidates = [];
  for (const off of Array.from(boundarySet).sort((a, b) => a - b)) {
    if (off <= 0 || off > segmentEnd) continue;
    if (!preserveSpaces && text.slice(0, off).trim() === '') continue;
    candidates.push(off);
  }
  if (!candidates.length) return null;
  const cache = new Map();
  const widthAt = (idx) => {
    let entry = cache.get(idx);
    if (entry !== undefined) return entry;
    const m = measureRunRaw(env, text.slice(0, candidates[idx]), style, record, null);
    entry = { m, w: Math.max(0, finiteOr(m.lines.length ? m.lines[0].w : m.width, 0)) };
    cache.set(idx, entry);
    return entry;
  };
  let lo = 0;
  let hi = candidates.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = widthAt(mid);
    if (entry.w <= remainingWidth + LAYOUT_EPS) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (best < 0) return null;
  const chosen = widthAt(best);
  if (!(chosen.w > LAYOUT_EPS)) return null;
  const chosenOff = candidates[best];
  const prefixText = text.slice(0, chosenOff);
  let remStart = chosenOff;
  if (nl && chosenOff >= nl.start) remStart = nl.end;
  if (remStart >= text.length) return null;
  return { prefixText, remainderText: text.slice(remStart), fragMeasured: chosen.m };
}

function combineSplitTextLines(style, fragMeasured, restMeasured) {
  const fallbackH = estimateLineHeight(style);
  const source = [];
  const fragLines = fragMeasured && Array.isArray(fragMeasured.lines) ? fragMeasured.lines : [];
  const restLines = restMeasured && Array.isArray(restMeasured.lines) ? restMeasured.lines : [];
  for (let i = 0; i < fragLines.length; i++) source.push(fragLines[i]);
  for (let i = 0; i < restLines.length; i++) source.push(restLines[i]);
  if (!source.length) return null;
  const lines = [];
  let y = 0;
  let maxW = 0;
  for (let i = 0; i < source.length; i++) {
    const l = source[i];
    const h = l && l.h > 0 ? l.h : (lines.length ? lines[lines.length - 1].h : fallbackH);
    const w = Math.max(0, finiteOr(l ? l.w : 0, 0));
    const line = { x: 0, y, w, h };
    if (l && typeof l.text === 'string') defineLineText(line, l.text);
    lines.push(line);
    if (w > maxW) maxW = w;
    y += h;
  }
  return { width: maxW, height: y, lines };
}

function splitTextRunAtPartialLine(env, item, style, record, remainingWidth, containerWidth) {
  const text = getNodeText(item.node);
  if (typeof text !== 'string' || text.length === 0) return null;
  if (!allowsSoftWrap(safeGet(style, 'whiteSpace'))) return null;
  const nl = preservesNewlinesWhiteSpace(safeGet(style, 'whiteSpace')) ? firstHardNewline(text) : null;
  const probe = measureRunRaw(env, text, style, record, remainingWidth);
  let split = hostSplitTextRun(env, text, style, record, probe, remainingWidth, nl);
  if (!split) split = fallbackSplitTextRun(env, text, style, record, remainingWidth, nl);
  if (!split) return null;
  const restMeasured = measureTextString(env, split.remainderText, style, record, containerWidth);
  const combined = combineSplitTextLines(style, split.fragMeasured, restMeasured);
  if (!combined || combined.lines.length < 2) return null;
  const fragLineCount = split.fragMeasured && Array.isArray(split.fragMeasured.lines)
    ? split.fragMeasured.lines.length : 0;
  const restLineCount = restMeasured && Array.isArray(restMeasured.lines)
    ? restMeasured.lines.length : 0;
  for (let i = 0; i < combined.lines.length; i++) {
    const line = combined.lines[i];
    if (typeof line.text === 'string') continue;
    if (i < fragLineCount) {
      if (fragLineCount === 1 && typeof split.prefixText === 'string') defineLineText(line, split.prefixText);
    } else if (restLineCount === 1 && typeof split.remainderText === 'string') {
      defineLineText(line, split.remainderText);
    }
  }
  return combined;
}

function refitSplitTextBox(box) {
  if (!box || !box.lines || box.lines.length < 2) return;
  let minX = Infinity;
  let maxRight = -Infinity;
  for (let i = 0; i < box.lines.length; i++) {
    const l = box.lines[i];
    if (l.x < minX) minX = l.x;
    const right = l.x + l.w;
    if (right > maxRight) maxRight = right;
  }
  if (!(minX < Infinity) || !(maxRight > -Infinity)) return;
  const dx = minX - box.x;
  box.x = minX;
  box.contentX += dx;
  if (box.paddingBox) box.paddingBox[0] += dx;
  box.w = Math.max(0, maxRight - minX);
  box.contentW = box.w;
  if (box.paddingBox) box.paddingBox[2] = box.w;
  if (typeof box.scrollRight === 'number') box.scrollRight = maxRight;
  if (typeof box.innerScrollRight === 'number') box.innerScrollRight = maxRight;
}

// M605: text min-content = widest unbreakable piece at soft-wrap
// opportunities (CSS Sizing §2). Reuses the fallback tokenizer (words,
// CJK characters) and the host measurer per piece; nowrap/pre text never
// soft-wraps, so its min-content stays the full measured width. Results
// are cached per (node, style snapshot) so repeated intrinsic passes do
// not re-measure every piece.
function measureTextMinContent(env, node, styleOverride) {
  const record = env.getStyle(node);
  const style = styleOverride && typeof styleOverride === 'object'
    ? styleOverride
    : getSnapshot(env, record == null ? null : record);
  const full = measureText(env, node, undefined, style);
  if (!allowsSoftWrap(style.whiteSpace)) return full.width;
  // Single-token text (no soft-wrap opportunity besides the whole run)
  // keeps the full width without per-piece measurement; this also keeps
  // the M561 measure-once cache contract for one-word labels.
  const text = getNodeText(node);
  if (typeof text !== 'string' || !/[\s]/.test(text)) {
    let hasCjkBreak = false;
    for (const ch of text || '') {
      if (isCjkFallbackChar(ch.codePointAt(0))) { hasCjkBreak = true; break; }
    }
    if (!hasCjkBreak) return full.width;
  }
  let byNode = env.minContentTextCache.get(node);
  if (byNode && byNode.has(style)) return byNode.get(style);
  const unified = (text == null ? '' : String(text)).replace(/\r\n?/g, '\n');
  let best = 0;
  const segments = unified.split('\n');
  for (let i = 0; i < segments.length; i++) {
    const units = fallbackTokenizeLine(segments[i]);
    for (let j = 0; j < units.length; j++) {
      if (units[j].space) continue;
      const piece = measureRunRaw(env, units[j].text, style, record == null ? null : record, null);
      if (piece.width > best) best = piece.width;
    }
  }
  if (!byNode) {
    byNode = new Map();
    env.minContentTextCache.set(node, byNode);
  }
  byNode.set(style, best);
  return best;
}

// ---------------------------------------------------------------------------
// M740 / M963: text-overflow: ellipsis（旁路声明，80 字记录无该槽位）
// CSS Text 3 §5.2：ellipsis 只在 nowrap 单行溢出且容器 overflow 非 visible 时截断。
// M963：消费者接线——支持 M945 values.mjs 数值枚举（clip=0 / ellipsis=1）、
// parseTextOverflow 字符串与样式快照 s.textOverflow；用与 measureText 同一文本样式
// 快照判定 nowrap；按扩展字素簇二分最长可容纳前缀 + U+2026（measureRunRaw 实测宽
// <= 可用宽才入选），行框宽取可用宽并输出 `ellipsisText`（非枚举 `lines[0].text`
// 同步暴露渲染文本），盒宽/行宽恒 <= 可用内容宽。
// ---------------------------------------------------------------------------

const ELLIPSIS_CHAR = '…';
const ELLIPSIS_FIT_EPS = 1e-3;
const TEXT_OVERFLOW_MAX_SOURCE_LEN = 65536;
const TEXT_OVERFLOW_MAX_DEPTH = 8;

function safeGet(obj, key) {
  try {
    if (obj == null) return undefined;
    return obj[key];
  } catch (_getError) {
    return undefined;
  }
}

function normalizeTextOverflowValue(raw, depth = 0) {
  try {
    if (raw === null || raw === undefined || depth > TEXT_OVERFLOW_MAX_DEPTH) return null;
    if (typeof raw === 'number') {
      if (raw === TEXT_OVERFLOW_CLIP) return 'clip';
      if (raw === TEXT_OVERFLOW_ELLIPSIS) return 'ellipsis';
      return textOverflowFromEnum(raw);
    }
    if (typeof raw === 'string') {
      if (raw.length > TEXT_OVERFLOW_MAX_SOURCE_LEN) return null;
      const parsed = parseTextOverflow(raw);
      if (parsed) return parsed;
      if (raw.indexOf(':') >= 0 || raw.indexOf(';') >= 0) return textOverflowFromDeclarations(raw);
      return null;
    }
    if (typeof raw === 'object') {
      const keys = ['textOverflow', 'text-overflow', 'value', 'text', 'keyword'];
      for (let i = 0; i < keys.length; i++) {
        const inner = safeGet(raw, keys[i]);
        if (inner !== undefined && inner !== raw) {
          const norm = normalizeTextOverflowValue(inner, depth + 1);
          if (norm) return norm;
        }
      }
      const css = safeGet(raw, 'cssText');
      if (typeof css === 'string') {
        const fromCss = textOverflowFromDeclarations(css);
        if (fromCss) return fromCss;
      }
      const getProp = safeGet(raw, 'getPropertyValue');
      if (typeof getProp === 'function') {
        const v = getProp.call(raw, 'text-overflow');
        const norm = normalizeTextOverflowValue(v, depth + 1);
        if (norm) return norm;
      }
    }
  } catch (_normError) {
    return null;
  }
  return null;
}

function textOverflowFromDeclarations(text) {
  try {
    if (typeof text !== 'string' || text.length > TEXT_OVERFLOW_MAX_SOURCE_LEN) return null;
    let found = null;
    const decls = text.split(';');
    for (let i = 0; i < decls.length; i++) {
      const decl = decls[i];
      const idx = decl.indexOf(':');
      if (idx < 0) continue;
      if (decl.slice(0, idx).trim().toLowerCase() !== 'text-overflow') continue;
      const norm = normalizeTextOverflowValue(decl.slice(idx + 1));
      if (norm) found = norm;
    }
    return found;
  } catch (_declError) {
    return null;
  }
}

function textOverflowFromStyleFields(source) {
  if (source == null) return null;
  if (typeof source === 'string') {
    const bare = normalizeTextOverflowValue(source);
    return bare || textOverflowFromDeclarations(source);
  }
  if (typeof source !== 'object') return null;
  const keys = ['textOverflow', 'text-overflow'];
  for (let i = 0; i < keys.length; i++) {
    const direct = normalizeTextOverflowValue(safeGet(source, keys[i]));
    if (direct) return direct;
  }
  const css = safeGet(source, 'cssText');
  if (typeof css === 'string') {
    const fromCss = textOverflowFromDeclarations(css);
    if (fromCss) return fromCss;
  }
  const getProp = safeGet(source, 'getPropertyValue');
  if (typeof getProp === 'function') {
    try {
      const norm = normalizeTextOverflowValue(getProp.call(source, 'text-overflow'));
      if (norm) return norm;
    } catch (_getError) { /* ignore */ }
  }
  return null;
}

function textOverflowExplicitOfNode(env, node) {
  if (!node || typeof node !== 'object') return null;
  const cache = env.textOverflowCache || (env.textOverflowCache = new Map());
  try {
    if (cache.has(node)) return cache.get(node);
  } catch (_cacheError) { /* ignore */ }
  let value = null;
  try {
    const record = env.getStyle ? env.getStyle(node) : null;
    if (record != null) value = textOverflowFromStyleFields(record);
  } catch (_recordError) { value = null; }
  if (value == null) value = textOverflowFromStyleFields(safeGet(node, 'styleRecord'));
  if (value == null) value = textOverflowFromStyleFields(safeGet(node, 'record'));
  if (value == null) value = textOverflowFromStyleFields(safeGet(node, 'style'));
  if (value == null) {
    value = normalizeTextOverflowValue(safeGet(node, 'textOverflow'));
    if (value == null) value = normalizeTextOverflowValue(safeGet(node, 'text-overflow'));
  }
  if (value == null && typeof env.getTextOverflow === 'function') {
    try { value = normalizeTextOverflowValue(env.getTextOverflow(node)); } catch (_hookError) { value = null; }
  }
  try { cache.set(node, value); } catch (_cacheSetError) { /* ignore */ }
  return value;
}

function textOverflowChainLookup(env, startNode, seen) {
  let cur = startNode;
  let hops = 0;
  while (cur && typeof cur === 'object' && hops < 1024) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const v = textOverflowExplicitOfNode(env, cur);
    if (v != null) return v;
    const parent = safeGet(cur, 'parentNode');
    cur = parent && typeof parent === 'object' ? parent : null;
    hops++;
  }
  return null;
}

function textOverflowDeclaredInChain(env, node, containerNode = null) {
  const seen = new Set();
  let v = textOverflowChainLookup(env, node, seen);
  if (v == null && containerNode && typeof containerNode === 'object' && !seen.has(containerNode)) {
    v = textOverflowChainLookup(env, containerNode, seen);
  }
  if (v != null) return v === 'ellipsis';
  return env.textOverflowDefault === 'ellipsis';
}

function textOverflowAllowsEllipsis(env, node, styleOverride, containerNode = null) {
  if (styleOverride && typeof styleOverride === 'object') {
    const snapVal = normalizeTextOverflowValue(safeGet(styleOverride, 'textOverflow'));
    if (snapVal != null) return snapVal === 'ellipsis';
    const kebabVal = normalizeTextOverflowValue(safeGet(styleOverride, 'text-overflow'));
    if (kebabVal != null) return kebabVal === 'ellipsis';
  }
  return textOverflowDeclaredInChain(env, node, containerNode);
}

function splitGraphemeClusters(text) {
  const src = typeof text === 'string' ? text : '';
  if (!src) return [];
  let feed;
  try { feed = createGraphemeTracker(); } catch (_trackerError) { feed = null; }
  if (typeof feed !== 'function') return Array.from(src);
  const clusters = [];
  let start = 0;
  let offset = 0;
  let first = true;
  for (const ch of src) {
    if (!first) {
      let join = false;
      try { join = feed(ch.codePointAt(0)); } catch (_feedError) { join = false; }
      if (!join) {
        clusters.push(src.slice(start, offset));
        start = offset;
      }
      offset += ch.length;
    } else {
      try { feed(ch.codePointAt(0)); } catch (_feedError) { /* ignore */ }
      first = false;
      offset += ch.length;
    }
  }
  if (start < src.length) clusters.push(src.slice(start));
  return clusters;
}

function widestEllipsisCandidate(env, clusters, style, record, budget) {
  const maxIdx = clusters.length - 1;
  if (maxIdx < 0) return null;
  let lo = 0;
  let hi = maxIdx;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = clusters.slice(0, mid).join('') + ELLIPSIS_CHAR;
    const m = measureRunRaw(env, candidate, style, record, null);
    if (m && Number.isFinite(m.width) && m.width <= budget + ELLIPSIS_FIT_EPS) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  return clusters.slice(0, best).join('') + ELLIPSIS_CHAR;
}

function createTextBox(env, node, x, y, measured, clipOwner, lineAnchorX, wrappedLineShiftY = 0, availableWidth = null, styleOverride = null, containerNode = null) {
  // M740/M963 ellipsis truncation. Conditions (CSS Text 3 §5.2): single-line
  // nowrap text style (the SAME snapshot item.S that measureText used, so a
  // text node without its own StyleRecord does not fall back to DEFAULT_RECORD
  // normal wrapping), finite non-negative available width, untrimmed measured
  // width exceeding it by more than ELLIPSIS_FIT_EPS (1e-3), clipping overflow
  // on the containing block (only clipping containers pass availableWidth;
  // overflow: visible never truncates), and an explicit ellipsis declaration
  // on the style snapshot or ancestor/container chain. Non-finite budgets
  // (NaN/Infinity) and budgets narrower than U+2026 leave text untruncated.
  let ellipsisApplied = false;
  let ellipsisText = null;
  let effectiveMeasured = measured;
  if (typeof availableWidth === 'number' && Number.isFinite(availableWidth) && availableWidth >= 0
    && measured && Array.isArray(measured.lines) && measured.lines.length <= 1
    && Number.isFinite(measured.width) && measured.width > availableWidth + ELLIPSIS_FIT_EPS) {
    let record = null;
    try { record = env.getStyle ? env.getStyle(node) : null; } catch (_styleErr) { record = null; }
    const style = styleOverride && typeof styleOverride === 'object'
      ? styleOverride
      : getSnapshot(env, record == null ? null : record);
    const nowrap = !allowsSoftWrap(safeGet(style, 'whiteSpace'));
    try {
      if (nowrap && textOverflowAllowsEllipsis(env, node, style, containerNode)) {
        const ellipsisM = measureRunRaw(env, ELLIPSIS_CHAR, style, record == null ? null : record, null);
        if (ellipsisM && Number.isFinite(ellipsisM.width) && ellipsisM.width <= availableWidth + ELLIPSIS_FIT_EPS) {
          const clusters = splitGraphemeClusters(getNodeText(node));
          const pickedText = widestEllipsisCandidate(env, clusters, style, record == null ? null : record, availableWidth);
          if (pickedText != null) {
            const truncated = measureRunRaw(env, pickedText, style, record == null ? null : record, null);
            const lineW = availableWidth;
            const lineH = truncated && Number.isFinite(truncated.height) && truncated.height > 0
              ? truncated.height
              : (measured.height > 0 ? measured.height : estimateLineHeight(style));
            effectiveMeasured = {
              width: lineW,
              height: lineH,
              lines: [{ x: 0, y: 0, w: lineW, h: lineH }],
              trailingTrim: truncated && Number.isFinite(truncated.trailingTrim) ? truncated.trailingTrim : 0,
            };
            ellipsisApplied = true;
            ellipsisText = pickedText;
          }
        }
      }
    } catch (_ellipsisError) {
      effectiveMeasured = measured;
      ellipsisApplied = false;
      ellipsisText = null;
    }
  }
  measured = effectiveMeasured;
  const lines = measured.lines.map((l, i) => {
    const line = {
      x: (i === 0 || lineAnchorX == null) ? x + l.x : lineAnchorX + l.x,
      y: y + l.y + (i > 0 ? wrappedLineShiftY : 0),
      w: l.w,
      h: l.h,
    };
    if (typeof l.text === 'string') defineLineText(line, l.text);
    return line;
  });
  if (ellipsisApplied && lines.length > 0) {
    try {
      Object.defineProperty(lines[0], 'text', {
        value: ellipsisText, enumerable: false, writable: true, configurable: true,
      });
    } catch (_textDefineError) { /* ignore */ }
  }
  const boxH = measured.height + (measured.lines.length > 1 ? wrappedLineShiftY : 0);
  const box = {
    node,
    x, y,
    w: measured.width,
    h: boxH,
    contentX: x,
    contentY: y,
    contentW: measured.width,
    contentH: boxH,
    lines,
    clipOwner: clipOwner || null,
    clipsSelf: false,
    paddingBox: [x, y, measured.width, boxH],
    scrollRight: x + measured.width,
    innerScrollRight: x + measured.width,
    scrollWidth: undefined,
    selfClip: null,
  };
  if (ellipsisApplied) {
    box.ellipsis = true;
    box.ellipsisText = ellipsisText;
  }
  // M940: informational folded trailing letter-spacing (never consumed by
  // widths or alignment extents, so host-aligned and unaligned boxes agree).
  if (typeof measured.trailingTrim === 'number' && Number.isFinite(measured.trailingTrim) && measured.trailingTrim !== 0) {
    box.trailingTrim = measured.trailingTrim;
  }
  env.records.push(box);
  if (env.stack.length > 0) env.stack[env.stack.length - 1].children.push(box);
  return box;
}

// ---------------------------------------------------------------------------
// 首选（max-content）宽度
// ---------------------------------------------------------------------------

function collectInFlowChildren(env, node, parentS) {
  const out = [];
  const kids = getFlowChildren(env, node);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      const text = getNodeText(kid);
      if (text === '') continue;
      const tS = textStyleSnapshot(env, kid, parentS);
      if (isWhitespaceOnlyText(text) && !isPreservingWhiteSpace(tS.whiteSpace)) continue;
      out.push({ kind: 'text', node: kid, S: tS });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) continue;
    out.push({ kind: 'element', node: kid, S: kS });
  }
  return out;
}

// 块容器子项归类：折叠纯空白文本节点；在两个行内兄弟之间保留 1 个折叠空格项，
// 行内 run 首尾或与块级子项相邻的空白丢弃。out-of-flow 子项按文档顺序保留 token 以便登记。
function blockFlowTokens(env, node, S) {
  const tokens = [];
  const kids = getFlowChildren(env, node);
  let pendingSpace = null;
  let hasInline = false;
  const flushPendingSpace = () => {
    if (pendingSpace && hasInline) {
      tokens.push({ kind: 'text', node: pendingSpace.node, S: pendingSpace.S, collapsed: true });
    }
    pendingSpace = null;
  };
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      const text = getNodeText(kid);
      if (text === '') continue;
      const tS = textStyleSnapshot(env, kid, S);
      if (isWhitespaceOnlyText(text) && !isPreservingWhiteSpace(tS.whiteSpace)) {
        if (!pendingSpace) pendingSpace = { node: kid, S: tS };
        continue;
      }
      flushPendingSpace();
      tokens.push({ kind: 'text', node: kid, S: tS, collapsed: false });
      hasInline = true;
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) {
      tokens.push({ kind: 'out-of-flow', node: kid, S: kS });
      continue;
    }
    if (isBlockLevelDisplay(kS.display)) {
      pendingSpace = null;
      hasInline = false;
      tokens.push({ kind: 'block', node: kid, S: kS });
    } else {
      flushPendingSpace();
      tokens.push({ kind: 'inline', node: kid, S: kS });
      hasInline = true;
    }
  }
  return tokens;
}

function preferredBorderW(env, node, cbW, ignoreWidth = false, blockified = false) {
  let byNode = env.prefWCache.get(node);
  if (!byNode) {
    byNode = new Map();
    env.prefWCache.set(node, byNode);
  }
  const key = (ignoreWidth ? 'i' : '') + (blockified ? 'b' : '') + (cbW == null ? 'n' : String(cbW));
  if (byNode.has(key)) return byNode.get(key);
  const out = preferredBorderWCore(env, node, cbW, ignoreWidth, blockified);
  byNode.set(key, out);
  return out;
}

function preferredBorderWCore(env, node, cbW, ignoreWidth, blockified) {
  if (isTextNode(node)) return measureText(env, node).width;
  const record = env.getStyle(node);
  const S = getSnapshot(env, record == null ? null : record);
  if (S.display === DISPLAY.NONE) return 0;
  const E = edgesFor(env, node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  // M579: an inline-level node ignores width/min-width/max-width in intrinsic
  // sizing only while it stays inline-level (CSS2 §10.3.1 / css-sizing).
  // Flex/grid items and abs/fixed boxes are blockified, so callers pass
  // `blockified` and their intrinsic contribution agrees with placement.
  // Percentages likewise behave as auto during intrinsic sizing (CSS Sizing
  // §5.2 cyclic percentages; cf. the grid item rule in gridIntrinsicContentWCore).
  const intrinsicInline = S.display === DISPLAY.INLINE && !blockified;
  const pctWidth = hasPercentageMathWidth(env, node, S);
  // M740: empty inline with definite width keeps it intrinsically too (see
  // emptyInlineDeclaredBorderW note); non-empty inline keeps the ignore rule.
  const emptyInlineDeclared = intrinsicInline && !ignoreWidth && !pctWidth
    ? emptyInlineDeclaredBorderW(env, node, S, cbW)
    : null;
  let specW = (ignoreWidth || intrinsicInline || pctWidth) ? null : resolveLength(S.width, cbW, S, vp, remBase);
  if (!ignoreWidth && !intrinsicInline) {
    const mathW = mathWidthOf(env, node, cbW, S, vp, remBase);
    if (mathW != null) specW = mathW;
  }
  if (specW != null) {
    const raw = isBorderBox ? specW : specW + padH;
    return Math.max(0, clampWidthConstraint(S, E, raw, isBorderBox, cbW, vp, remBase, true));
  }
  let inner = 0;
  const gridStyle = isGridDisplay(S.display) ? getGridStyleFor(env, node) : null;
  if (gridStyle) {
    inner = gridIntrinsicContentW(env, node, S, gridStyle, cbW, 'max');
  } else if (isTableDisplay(S.rawDisplay)) {
    inner = tableIntrinsicContentW(env, node, S, cbW, true);
  } else if (isFlexDisplay(S.display)) {
    const isRow = S.flexDir === FLEX_DIRECTION.ROW || S.flexDir === FLEX_DIRECTION.ROW_REVERSE;
    const gap = Math.max(0, finiteOr(isRow ? S.gapX : S.gapY, 0));
    const items = collectInFlowChildren(env, node, S);
    if (isRow) {
      let sum = 0;
      let count = 0;
      for (const it of items) {
        if (it.kind === 'text') {
          sum += measureText(env, it.node, undefined, it.S).width;
        } else {
          const iE = edgesFor(env, it.node, it.S);
          sum += preferredBorderW(env, it.node, cbW, false, true) + iE.marL + iE.marR;
        }
        count += 1;
      }
      inner = count > 0 ? sum + gap * (count - 1) : 0;
    } else {
      for (const it of items) {
        let w;
        if (it.kind === 'text') {
          w = measureText(env, it.node, undefined, it.S).width;
        } else {
          const iE = edgesFor(env, it.node, it.S);
          w = preferredBorderW(env, it.node, cbW, false, true) + iE.marL + iE.marR;
        }
        if (w > inner) inner = w;
      }
    }
  } else {
    let inlineSum = 0;
    let maxBlock = 0;
    const tokens = blockFlowTokens(env, node, S);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.kind === 'out-of-flow') continue;
      if (tok.kind === 'block') {
        // M579: a block-level child ends the current inline formatting
        // context; the max-content contribution is the widest inline run,
        // not the sum of runs separated by blocks (CSS2 §10.3.5 / Sizing §2).
        if (inlineSum > maxBlock) maxBlock = inlineSum;
        inlineSum = 0;
        const kE = edgesFor(env, tok.node, tok.S);
        const w = preferredBorderW(env, tok.node, cbW) + kE.marL + kE.marR;
        if (w > maxBlock) maxBlock = w;
      } else if (tok.kind === 'text') {
        if (tok.collapsed) inlineSum += measureCollapsedSpace(env, tok.node, tok.S).width;
        else inlineSum += measureText(env, tok.node, undefined, tok.S).width;
      } else {
        const kE = edgesFor(env, tok.node, tok.S);
        inlineSum += preferredBorderW(env, tok.node, cbW) + kE.marL + kE.marR;
      }
    }
    inner = Math.max(maxBlock, inlineSum);
  }
  // M579: inline nodes ignore min/max-width in intrinsic contributions too.
  // M740: except an empty inline whose declared width participates normally.
  if (emptyInlineDeclared != null) {
    return Math.max(0, clampWidthConstraint(S, E, emptyInlineDeclared, isBorderBox, cbW, vp, remBase, true));
  }
  // M841: a childless inline <svg> keeps its intrinsic width even at
  // inline level (a replaced box, unlike a non-replaced inline whose
  // width is ignored per CSS2 §10.3.1). A definite declared width was
  // already honored above via the M740 empty-inline path; an auto width
  // takes the natural width (or the ratio-derived width from a definite
  // declared height, handled by the M813 branch below).
  if (intrinsicInline) {
    const svgNat = svgIntrinsicSizeOf(node);
    if (svgNat && !hasChildNodes(node)) {
      const specHInline = intrinsicHeightSpec(env, node, S, vp, remBase);
      if (specHInline == null) {
        return Math.max(0, svgNat.width + padH);
      }
      // A definite declared height derives the width through the svg
      // ratio (the M813 branch below is skipped for inline nodes, so the
      // derivation happens here).
      const contentH = Math.max(0, isBorderBox ? specHInline - (E.padV + E.borV) : specHInline);
      return Math.max(0, contentH * (svgNat.width / svgNat.height) + padH);
    }
  }
  if (intrinsicInline) return Math.max(0, inner + padH);
  // M813: auto width + definite height + preferred ratio -> width derives from
  // height * ratio (content box); replaced intrinsic size contributes its
  // natural width when both axes are auto. Declared height resolves against
  // an indefinite containing block here (cbH unknown in intrinsic sizing), so
  // only non-percentage heights can be definite.
  if (!ignoreWidth) {
    const decl = aspectRatioDeclOf(env, node, record);
    const intrinsic = replacedIntrinsicOf(env, node);
    const ratio = intrinsicRatioForNode(env, node, decl, intrinsic);
    const padV = E.padV + E.borV;
    const specH = intrinsicHeightSpec(env, node, S, vp, remBase);
    if (ratio && specH != null) {
      const contentH = Math.max(0, isBorderBox ? specH - padV : specH);
      const derived = contentH * (ratio.w / ratio.h) + padH;
      return Math.max(0, clampWidthConstraint(S, E, derived, isBorderBox, cbW, vp, remBase, true));
    }
    if (intrinsic && specH == null && (!S.width || S.width.u === UNIT.AUTO)) {
      // No declared width/height at all: natural width is the contribution
      // (CSS2 replaced default). Falls through to content sizing otherwise so
      // a replaced box with children keeps its existing behavior.
      if (!hasChildNodes(node)) {
        return Math.max(0, clampWidthConstraint(S, E, intrinsic.width + padH, isBorderBox, cbW, vp, remBase, true));
      }
    }
  }
  return Math.max(0, clampWidthConstraint(S, E, inner + padH, isBorderBox, cbW, vp, remBase, true));
}

// ---------------------------------------------------------------------------
// 记录平移 & 推测布局
// ---------------------------------------------------------------------------

function shiftRecords(env, startIdx, dx, dy, endIdx) {
  const stop = endIdx === undefined ? env.records.length : Math.min(endIdx, env.records.length);
  for (let i = startIdx; i < stop; i++) {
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

function registerOutOfFlow(env, frame, node, S, flowPos) {
  if (env.speculativeDepth > 0) return;
  if (S.position === POSITION.FIXED) {
    env.fixedPending.push({ node, S });
    return;
  }
  // M605: block-flow callers pass the hypothetical in-flow (static)
  // position so auto insets can anchor there (CSS2 §10.6.4). Flex/grid
  // callers pass nothing and keep the containing-block-origin fallback.
  const entry = {
    node,
    S,
    flowX: flowPos && Number.isFinite(flowPos.x) ? flowPos.x : null,
    flowY: flowPos && Number.isFinite(flowPos.y) ? flowPos.y : null,
  };
  let target = null;
  for (let i = env.stack.length - 1; i >= 0; i--) {
    const f = env.stack[i];
    if (f.positioned) {
      target = f;
      break;
    }
  }
  if (target) target.pendingAbs.push(entry);
  else env.viewportAbs.push(entry);
}

// ---------------------------------------------------------------------------
// 块流 / 行内流
// ---------------------------------------------------------------------------

// M740 (fruit-ninja `.title-slash`): an empty non-replaced inline box with a
// definite declared width/height must keep that size in inline formatting
// (CSS2 §10.3.1 ignores width/height for non-replaced inline boxes that have
// content boxes to size around; an element with no in-flow content has no
// inline content to lay out, so honoring the declaration is the only way the
// box does not collapse to 0x0 — and its absolutely-positioned descendants'
// containing block collapses with it). Non-empty inline elements keep the
// M579 ignore rule untouched.
function inlineHasInFlowContent(env, node) {
  const kids = getFlowChildren(env, node);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      const t = getNodeText(kid);
      if (t !== '') return true;
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) continue;
    return true;
  }
  return false;
}

function emptyInlineDeclaredBorderW(env, node, S, cbW) {
  if (!S || S.display !== DISPLAY.INLINE) return null;
  if (inlineHasInFlowContent(env, node)) return null;
  let specW = resolveLength(S.width, cbW, S, env.viewport, env.rootFontSize);
  {
    const mathW = mathWidthOf(env, node, cbW, S, env.viewport, env.rootFontSize);
    if (mathW != null) specW = mathW;
    else if (cbW == null && hasPercentageMathWidth(env, node, S)) specW = null;
  }
  if (specW == null) return null;
  const E = edgesFor(env, node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  return Math.max(0, isBorderBox ? specW : specW + padH);
}

function computeInlineItemBorderH(env, item, cbH) {
  const S = item.S;
  if (!S || S.display !== DISPLAY.INLINE) return null;
  if (inlineHasInFlowContent(env, item.node)) return null;
  let specH = resolveLength(S.height, cbH, S, env.viewport, env.rootFontSize);
  {
    const mathH = mathHeightOf(env, item.node, cbH, S, env.viewport, env.rootFontSize);
    if (mathH != null) specH = mathH;
    else if (cbH == null && hasPercentageMathHeight(env, item.node, S)) specH = null;
  }
  if (specH == null) {
    // M841: a childless inline <svg> with no declared height still has an
    // intrinsic height (viewBox / authored attributes) — the inline run
    // forces it so the line box grows instead of collapsing to 0. When the
    // inline run already computed a definite border width for this item
    // (declared width via the M740 empty-inline path), the height scales
    // through the svg ratio (CSS2 replaced single-axis rule); otherwise
    // the natural height applies. The caller passes its computed border
    // width via `item._inlineBorderW` (set in layoutInlineRun just before
    // this call); an absent stamp falls back to the natural height.
    const nat = svgIntrinsicSizeOf(item.node);
    if (!nat) return null;
    const E = edgesFor(env, item.node, S);
    const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
    const padV = E.padV + E.borV;
    const padH = E.padH + E.borH;
    let contentH = nat.height;
    const stampedW = item && typeof item._inlineBorderW === 'number'
      && Number.isFinite(item._inlineBorderW) && item._inlineBorderW > 0
      ? item._inlineBorderW
      : null;
    if (stampedW !== null && nat.width > 0) {
      const contentW = Math.max(0, stampedW - padH);
      contentH = contentW * (nat.height / nat.width);
    }
    const raw = Math.max(0, contentH + padV);
    return Math.max(0, clampHeightConstraint(S, E, raw, isBorderBox, cbH, env.viewport, env.rootFontSize));
  }
  const E = edgesFor(env, item.node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padV = E.padV + E.borV;
  // M771: declared height participates in min/max-height clamping like the
  // width path (CSS Sizing §5.2); a clamped result still forces the height.
  const raw = Math.max(0, isBorderBox ? specH : specH + padV);
  return Math.max(0, clampHeightConstraint(S, E, raw, isBorderBox, cbH, env.viewport, env.rootFontSize));
}


function computeInlineItemBorderW(env, item, cbW) {
  const S = item.S;
  const E = edgesFor(env, item.node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  let borderW = null;
  if (S.display !== DISPLAY.INLINE) {
    let specW = resolveLength(S.width, cbW, S, env.viewport, env.rootFontSize);
    {
      const mathW = mathWidthOf(env, item.node, cbW, S, env.viewport, env.rootFontSize);
      if (mathW != null) specW = mathW;
      else if (cbW == null && hasPercentageMathWidth(env, item.node, S)) specW = null;
    }
    if (specW != null) borderW = isBorderBox ? specW : specW + padH;
  } else {
    // M740: empty inline with definite width keeps it (see helper note).
    borderW = emptyInlineDeclaredBorderW(env, item.node, S, cbW);
  }
  if (borderW == null) {
    const pref = preferredBorderW(env, item.node, cbW, S.display === DISPLAY.INLINE);
    const avail = Math.max(0, cbW - E.marL - E.marR);
    borderW = Math.min(pref, avail);
  }
  // M579: inline ignores min/max-width at placement too (cf. layoutElement).
  // M740: an empty inline whose borderW came from its definite declaration
  // (not from the intrinsic fallback) participates in min/max clamping.
  if (S.display === DISPLAY.INLINE) {
    const declared = emptyInlineDeclaredBorderW(env, item.node, S, cbW);
    if (declared != null && borderW === declared) {
      return Math.max(0, clampWidthConstraint(S, E, borderW, isBorderBox, cbW, env.viewport, env.rootFontSize));
    }
    return Math.max(0, borderW);
  }
  return Math.max(0, clampWidthConstraint(S, E, borderW, isBorderBox, cbW, env.viewport, env.rootFontSize));
}

const VERTICAL_ALIGN_KEYWORDS = new Set([
  'baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom', 'sub', 'super',
]);
const VERTICAL_ALIGN_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|em|rem|ex|ch|vw|vh|vmin|vmax|cm|mm|q|in|pt|pc|%)$/;

function cleanVerticalAlignString(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\s*!important\s*$/i, '').trim() : '';
}

// M1505 CSS2.1 §10.8.1 vertical-align token grammar: keywords plus <length> /
// <percentage> values (bare unitless 0 is a valid length). Invalid strings
// keep the legacy declared-baseline fallback.
function parseVerticalAlignLengthToken(token) {
  const m = VERTICAL_ALIGN_LENGTH_RE.exec(token);
  if (m) {
    const value = Number(m[1]);
    if (Number.isFinite(value)) return { value, unit: m[2] };
  }
  if (/^[+-]?0+(?:\.0*)?$/.test(token)) return { value: 0, unit: 'px' };
  return null;
}

function normalizeVerticalAlignValue(raw) {
  // Undeclared (null) is distinct from a declared 'baseline': valid keywords
  // and length/percentage tokens are preserved for §10.8.1 settlement; empty
  // values mean undeclared and unknown strings fall back to baseline.
  const s = cleanVerticalAlignString(raw).toLowerCase();
  if (!s) return null;
  if (VERTICAL_ALIGN_KEYWORDS.has(s)) return s;
  if (parseVerticalAlignLengthToken(s) != null) return s;
  return 'baseline';
}

function verticalAlignOf(env, node, record) {
  if (node && typeof node === 'object' && env.verticalAlignCache && env.verticalAlignCache.has(node)) {
    return env.verticalAlignCache.get(node);
  }
  let value = null;
  const hasText = (v) => cleanVerticalAlignString(v).length > 0;
  const fromDeclarations = (text) => {
    const decls = text.split(';');
    let found = null;
    for (let i = 0; i < decls.length; i++) {
      const idx = decls[i].indexOf(':');
      if (idx < 0) continue;
      if (decls[i].slice(0, idx).trim().toLowerCase() === 'vertical-align') {
        const val = decls[i].slice(idx + 1).trim();
        if (hasText(val)) found = val;
      }
    }
    return found;
  };
  const consider = (src) => {
    if (value != null || src == null) return;
    try {
      if (typeof src === 'string') {
        const fromStr = fromDeclarations(src);
        if (fromStr != null) value = fromStr;
        return;
      }
      if (typeof src !== 'object') return;
      const direct = hasText(src.verticalAlign) ? src.verticalAlign : src['vertical-align'];
      if (hasText(direct)) { value = direct; return; }
      const css = src.cssText;
      if (typeof css === 'string') {
        const fromCss = fromDeclarations(css);
        if (fromCss != null) { value = fromCss; return; }
      }
      const getProp = src.getPropertyValue;
      if (typeof getProp === 'function') {
        try {
          const v = getProp.call(src, 'vertical-align');
          if (hasText(v)) value = v;
        } catch (_getError) { /* ignore */ }
      }
    } catch (_fieldError) { /* ignore malformed style fields */ }
  };
  consider(record);
  if (node && typeof node === 'object') {
    consider(node.style);
  }
  if (value == null && node && typeof node === 'object' && hasText(node.pseudoVerticalAlign)) {
    value = node.pseudoVerticalAlign;
  }
  if (value == null && node && typeof node === 'object' && hasText(node.verticalAlign)) {
    value = node.verticalAlign;
  }
  if (value == null && typeof env.getVerticalAlign === 'function') {
    try { value = env.getVerticalAlign(node); } catch (_hookError) { value = null; }
  }
  const out = normalizeVerticalAlignValue(value);
  if (node && typeof node === 'object' && env.verticalAlignCache) env.verticalAlignCache.set(node, out);
  return out;
}

// M1505: parent strut metrics for an inline formatting context (CSS 2.1
// §10.8.1). Every line box starts with a zero-width strut that carries the
// block container's font-size / line-height; the baseline split uses the same
// air-font fallback ratios (ascent=0.8em, descent=0.2em, half-leading
// (lineHeight - (ascent + descent)) / 2) as textLineBaselineOffset above.
function resolveInlineStrut(env, ctx) {
  let parentS = ctx && ctx.blockStyle ? ctx.blockStyle : null;
  if (!parentS && ctx && ctx.blockNode && typeof ctx.blockNode === 'object') {
    try {
      parentS = getSnapshot(env, env.getStyle ? env.getStyle(ctx.blockNode) : null);
    } catch (_strutStyleError) {
      parentS = null;
    }
  }
  const fs = parentS && Number.isFinite(parentS.fontSize) && parentS.fontSize > 0
    ? parentS.fontSize
    : 16;
  const lh = parentS ? estimateLineHeight(parentS) : fs * 1.2;
  const ascent = textLineBaselineOffset(lh, fs);
  // Signed descent (may be negative when line-height < font-size) keeps
  // strutAscent + strutDescent === lineHeight and the line box at least lh tall.
  // x-height has no host metric channel in the 80-word StyleRecord, so the
  // deterministic 0.5em typical-font fallback backs §10.8.1 middle alignment.
  return { lineHeight: lh, ascent, descent: lh - ascent, fontSize: fs, xHeight: fs * 0.5 };
}

// M1505 CSS2.1 §10.8.1 <length>/<percentage> raise (positive) / lower
// (negative) distance for vertical-align. em/ex/ch resolve against the
// element's own font-size, rem against the root font-size, <percentage>
// against the element's own line-height (CSS2.1 §10.8.1).
function resolveVerticalAlignRaise(env, token, styleSnapshot) {
  const parsed = parseVerticalAlignLengthToken(token);
  if (!parsed) return null;
  const S = styleSnapshot && typeof styleSnapshot === 'object' ? styleSnapshot : {};
  const fs = Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16;
  const lh = estimateLineHeight(S);
  const remBase = env && Number.isFinite(env.rootFontSize) && env.rootFontSize > 0 ? env.rootFontSize : 16;
  const vp = env ? env.viewport : null;
  const v = parsed.value;
  switch (parsed.unit) {
    case 'px': return v;
    case '%': return (lh * v) / 100;
    case 'em': return v * fs;
    case 'rem': return v * remBase;
    case 'ex': return v * fs * 0.5;
    case 'ch': return v * fs * 0.5;
    case 'vw': return vp ? (vp.width * v) / 100 : null;
    case 'vh': return vp ? (vp.height * v) / 100 : null;
    case 'vmin': return vp ? (Math.min(vp.width, vp.height) * v) / 100 : null;
    case 'vmax': return vp ? (Math.max(vp.width, vp.height) * v) / 100 : null;
    case 'cm': return v * (96 / 2.54);
    case 'mm': return v * (96 / 25.4);
    case 'q': return v * (96 / 101.6);
    case 'in': return v * 96;
    case 'pt': return v * (96 / 72);
    case 'pc': return v * 16;
    default: return null;
  }
}

function inlineTextBaselineOffset(lineBoxH, styleSnapshot) {
  const fs = styleSnapshot && Number.isFinite(styleSnapshot.fontSize) && styleSnapshot.fontSize > 0
    ? styleSnapshot.fontSize
    : 16;
  const h = Number.isFinite(lineBoxH) && lineBoxH > 0 ? lineBoxH : 0;
  return textLineBaselineOffset(h, fs);
}

// Distance from an inline-level box's border-box top to its alignment baseline
// (CSS 2.1 §10.8.1): an atomic inline (inline-block/inline-flex/inline-grid/
// inline-table) with overflow visible uses the baseline of its last in-flow
// line box (inline-flex: baseline of its first in-flow line box); overflow
// other than visible or no in-flow line boxes use the bottom margin edge.
// Non-replaced inline boxes use their inner last line baseline, falling back
// to the content bottom edge.
function inlineElementBaselineOffset(env, item, box, mb, startIdx, endIdx) {
  const display = item && item.S ? item.S.display : DISPLAY.BLOCK;
  const isInlineBox = display === DISPLAY.INLINE;
  const effMb = isInlineBox ? 0 : mb;
  if (!isInlineBox && box && box.clipsSelf) return box.h + effMb;
  const isFlex = isFlexDisplay(display);
  const records = env.records;
  const stop = Math.min(endIdx == null ? records.length : endIdx, records.length);
  let firstLine = null;
  let lastLine = null;
  for (let i = startIdx; i < stop; i++) {
    const r = records[i];
    if (!r || !r.lines || !r.lines.length) continue;
    const rn = r.node;
    if (!rn || typeof rn !== 'object') continue;
    if (!isTextNode(rn) && rn[PSEUDO_TEXT] !== true) continue;
    let rS = null;
    try {
      rS = getSnapshot(env, env.getStyle ? env.getStyle(rn) : null);
    } catch (_lineStyleError) {
      rS = null;
    }
    if (rS && (rS.position === POSITION.ABSOLUTE || rS.position === POSITION.FIXED)) continue;
    const first = r.lines[0];
    if (!firstLine) firstLine = { line: first, S: rS };
    lastLine = { line: r.lines[r.lines.length - 1], S: rS };
  }
  const chosen = isFlex ? firstLine : lastLine;
  if (chosen) {
    const style = chosen.S;
    const fs = style && Number.isFinite(style.fontSize) && style.fontSize > 0
      ? style.fontSize
      : (item.S && Number.isFinite(item.S.fontSize) && item.S.fontSize > 0 ? item.S.fontSize : 16);
    const lineBase = textLineBaselineOffset(chosen.line.h, fs);
    return (chosen.line.y - box.y) + lineBase;
  }
  // No text descendant: a box whose own inline run produced line boxes (e.g.
  // display:inline wrapping an inline-block) takes that last line's baseline.
  if (box && Number.isFinite(box.inlineBaseline)) return box.inlineBaseline;
  return box.h + effMb;
}

function cleanFloatClearString(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase() : '';
}

// M1505: float / clear have no StyleRecord slot (documented M658 stub for
// positioning). String declarations on the record, node.style, node fields,
// cssText or CSSStyleDeclaration getPropertyValue are read solely to decide
// margin-collapse boundaries (CSS 2.1 §8.3.1 clearance).
function floatClearKeywordOf(env, node, prop) {
  if (!node || typeof node !== 'object') return '';
  const cacheKey = prop === 'float' ? 'floatDeclCache' : 'clearDeclCache';
  if (!env[cacheKey]) env[cacheKey] = new Map();
  if (env[cacheKey].has(node)) return env[cacheKey].get(node);
  let value = '';
  const hasValue = (v) => cleanFloatClearString(v).length > 0;
  const fromDeclarations = (text) => {
    const decls = text.split(';');
    let found = '';
    for (let i = 0; i < decls.length; i++) {
      const idx = decls[i].indexOf(':');
      if (idx < 0) continue;
      if (decls[i].slice(0, idx).trim().toLowerCase() === prop) {
        const val = decls[i].slice(idx + 1).trim();
        const cleaned = cleanFloatClearString(val);
        if (cleaned) found = cleaned;
      }
    }
    return found;
  };
  const consider = (src) => {
    if (value || src == null) return;
    try {
      if (typeof src === 'string') {
        const fromStr = fromDeclarations(src);
        if (fromStr) value = fromStr;
        return;
      }
      if (typeof src !== 'object') return;
      const direct = hasValue(src[prop]) ? src[prop] : undefined;
      if (direct !== undefined) {
        value = cleanFloatClearString(direct);
        return;
      }
      const css = src.cssText;
      if (typeof css === 'string') {
        const fromCss = fromDeclarations(css);
        if (fromCss) { value = fromCss; return; }
      }
      const getProp = src.getPropertyValue;
      if (typeof getProp === 'function') {
        try {
          const v = getProp.call(src, prop);
          if (hasValue(v)) value = cleanFloatClearString(v);
        } catch (_getError) { /* ignore */ }
      }
    } catch (_fieldError) { /* ignore malformed style fields */ }
  };
  let record = null;
  try {
    record = env.getStyle ? env.getStyle(node) : null;
  } catch (_recordError) {
    record = null;
  }
  consider(record);
  consider(node.style);
  consider(node);
  env[cacheKey].set(node, value);
  return value;
}

function isFloatedBlock(env, node) {
  const v = floatClearKeywordOf(env, node, 'float');
  return v === 'left' || v === 'right' || v === 'inline-start' || v === 'inline-end';
}

function hasClearanceBlock(env, node) {
  const v = floatClearKeywordOf(env, node, 'clear');
  return v !== '' && v !== 'none';
}

// CSS 2.1 §8.3.1 collapsed margin value: the maximum positive adjoining
// margin plus the most negative adjoining margin (0 + min when no positive).
function collapseVerticalMargins() {
  let maxPos = 0;
  let minNeg = 0;
  for (let i = 0; i < arguments.length; i++) {
    const m = arguments[i];
    if (!Number.isFinite(m)) continue;
    if (m > maxPos) maxPos = m;
    if (m < minNeg) minNeg = m;
  }
  return maxPos + minNeg;
}

function layoutInlineRun(env, items, ctx) {
  const strut = resolveInlineStrut(env, ctx);
  // M740: ellipsis available width. Only a clipping container (ctx.clipsOverflow
  // from layoutBlock's frame) may truncate; the remaining line width at the
  // item's start is the budget (multi-item lines truncate against the space
  // left on their line, matching single-line block behaviour).
  const clipsOverflow = !!ctx.clipsOverflow;
  // M658/M1505: vertical-align 在段落级、行级结算（CSS2.1 §9.4.2 / §10.8.1）。
  // 行内项按 margin 宽测量后逐行分组，先以行顶为基准排布并记录每项几何，
  // 再按共享行基线（父 strut + 文本/基线对齐项 ascent 最大值）与各类
  // vertical-align 公式平移已建记录：省略或声明 baseline 时按项内部基线
  // （原子行内末行/首行文本基线，overflow 非 visible 或无流内行盒取 margin-box
  // 底边）对齐；middle 对齐父基线 + 半 x-height；length/percentage 相对父基线
  // 升降；sub/super 使用确定性 UA 回退；top/bottom/text-top/text-bottom 使用
  // 显式公式，非法字符串回退 baseline。文本换行（多行行框）按既有下推逻辑参与
  // 行分组；跨多行文本盒按行提供 top 参照（折行前项取首行、折行后项取末行）但
  // 自身不按单盒平移（M679/R1），单行文本项 vertical-align 仅在多项同行时生效，
  // 元素 top/text-top 按该项所属行的 lineTop/firstTop 解析。
  const containerWidth = Number.isFinite(ctx.width) ? ctx.width : null;
  // M817: text-align settlement (CSS Text 3 §5.1). ctx.textAlign (injected by
  // layoutBlock from the container snapshot) wins; otherwise derive from the
  // first inline item's style. Alignment is applied per physical line when
  // finishLine closes it (and once at the end of the run for the final line):
  // center/right/end offset the whole line box; justify distributes extra
  // space into collapsible-space items on non-last lines. Lines already
  // host-aligned (a measured line frame with x != 0) are passed through.
  const resolvedTextAlign = (() => {
    const raw = ctx.textAlign !== undefined ? ctx.textAlign
      : (items.length && items[0] && items[0].S ? items[0].S.textAlign : null);
    if (typeof raw === 'string') {
      const s = raw.trim().toLowerCase();
      if (s === 'center') return TEXT_ALIGN.CENTER;
      if (s === 'right' || s === 'end') return TEXT_ALIGN.RIGHT;
      if (s === 'justify') return TEXT_ALIGN.JUSTIFY;
      return TEXT_ALIGN.LEFT;
    }
    if (typeof raw === 'number' && Number.isInteger(raw)) {
      if (raw === TEXT_ALIGN.CENTER) return TEXT_ALIGN.CENTER;
      if (raw === TEXT_ALIGN.RIGHT || raw === TEXT_ALIGN.END) return TEXT_ALIGN.RIGHT;
      if (raw === TEXT_ALIGN.JUSTIFY) return TEXT_ALIGN.JUSTIFY;
    }
    return TEXT_ALIGN.LEFT;
  })();
  const alignMode = resolvedTextAlign === TEXT_ALIGN.CENTER ? 'center'
    : resolvedTextAlign === TEXT_ALIGN.RIGHT ? 'right'
    : resolvedTextAlign === TEXT_ALIGN.JUSTIFY ? 'justify' : 'left';
  let cursorX = 0;
  let lineBottom = ctx.top;
  let itemBaseY = ctx.top;
  let inLine = false;
  let lineStartIdx = env.records.length;
  let lineHasItem = false;
  let lineItems = [];
  const finishLine = (isLastLine) => {
    if (!lineItems.length) return;
    const textBottoms = [];
    // M679 R1: top/text-top references are per-item rows, not one run-wide
    // value. A wrapping text spans several rows: items placed BEFORE it sit
    // on its first row (reference = its first-line top), items placed AFTER
    // it sit on its tail row (reference = its last-line top). Key text tops
    // by row top: first row -> firstTop, tail row -> last-line top.
    const textTopByRow = new Map();
    for (let i = 0; i < lineItems.length; i++) {
      const li = lineItems[i];
      if (li.kind !== 'text') continue;
      textBottoms.push(li.marginBottom);
      const prevFirst = textTopByRow.get(li.lineTop);
      if (prevFirst === undefined || li.firstTop < prevFirst) textTopByRow.set(li.lineTop, li.firstTop);
      if (li.multiLine) {
        const prevTail = textTopByRow.get(li.top);
        if (prevTail === undefined || li.top < prevTail) textTopByRow.set(li.top, li.top);
      }
    }
    const baseTop = lineItems[0].lineTop;
    // M1505: shared line baseline from the parent strut, text items, and
    // implicit/baseline-aligned inline-level element items. Line box height is
    // max ascent above the baseline + max descent below it; every aligned
    // item's margin box is contained in [baseTop, baseline + sharedDescent].
    let sharedAscent = strut.ascent;
    let sharedDescent = strut.descent;
    for (let i = 0; i < lineItems.length; i++) {
      const li = lineItems[i];
      if (li.baselineOffset == null || !Number.isFinite(li.baselineOffset)) continue;
      const va = li.verticalAlign;
      const baselineAligned = va == null || va === 'baseline';
      if (li.kind === 'element' && !baselineAligned) continue;
      if (li.kind === 'text' && va != null && va !== 'baseline') continue;
      const ascentRel = (li.top - baseTop) + li.baselineOffset;
      const boxH = Number.isFinite(li.borderH) ? li.borderH : 0;
      const mb = Number.isFinite(li.mb) ? li.mb : 0;
      const descentRel = boxH + mb - li.baselineOffset;
      if (ascentRel > sharedAscent) sharedAscent = ascentRel;
      if (descentRel > sharedDescent) sharedDescent = descentRel;
    }
    const baseline = baseTop + sharedAscent;
    const textBottom = textBottoms.length ? Math.max.apply(null, textBottoms) : lineItems[0].marginBottom;
    const rowTop = baseTop;
    const rowBottom = Math.max(lineBottom, baseline + sharedDescent);
    // M817 R2 (P1-1): horizontal line alignment settles per PHYSICAL line,
    // not per box. Group the settled lineItems into rows by their row top
    // (lineItems[].lineTop already keys first-row items; a multi-line text
    // following items sit on its tail row keyed by its last-line top), then
    // per row compute the used width from that row's line frames / record
    // extents and offset only that row's contribution:
    // - a multi-line text contributes one line frame per row, shifted
    //   individually (box x follows its FIRST row, w follows the widest
    //   row's right edge — see createTextBox);
    // - an element item belongs to exactly one row (its lineTop);
    // - a single-line text belongs to its (only) row.
    // A row whose text items were already host-aligned by measureTextRun
    // (lineItems[].rowHostAligned, keyed by row top) is left untouched.
    // Justify stretches non-last physical lines: collapsed-space items on
    // the row absorb the free space; a lone multi-line text stretches its
    // own lines by widening line frames (the box only grows for a widened
    // first row — later-row right edges stay on their line frames).
    const hostAlignedLine = lineItems.some((li) => li.hostAligned);
    if (containerWidth != null && alignMode !== 'left' && lineItems.length && !hostAlignedLine) {
      const rowKeys = [];
      const pushRowKey = (y) => {
        if (Number.isFinite(y) && !rowKeys.some((rk) => Math.abs(rk - y) <= LAYOUT_EPS)) rowKeys.push(y);
      };
      for (let i = 0; i < lineItems.length; i++) {
        const li = lineItems[i];
        pushRowKey(li.lineTop);
        if (li.kind === 'text' && li.multiLine) {
          pushRowKey(li.top);
          const rec = env.records[li.startIdx];
          if (rec && rec.lines) for (let j = 0; j < rec.lines.length; j++) pushRowKey(rec.lines[j].y);
        }
      }
      rowKeys.sort((a, b) => a - b);
      const rowIndexForY = (y) => {
        for (let k = 0; k < rowKeys.length; k++) {
          if (Math.abs(y - rowKeys[k]) <= LAYOUT_EPS) return k;
        }
        return -1;
      };
      // Host-aligned rows (measureTextRun already positioned the line
      // frames with x != 0) settle without engine offset, per row.
      const hostRows = new Set();
      for (let i = 0; i < lineItems.length; i++) {
        const li = lineItems[i];
        if (!li.hostAligned) continue;
        const rk0 = rowIndexForY(li.lineTop);
        if (rk0 >= 0) hostRows.add(rk0);
        if (li.kind === 'text' && li.multiLine) {
          const rec = env.records[li.startIdx];
          if (rec && rec.lines) {
            for (let j = 0; j < rec.lines.length; j++) {
              const jk = rowIndexForY(rec.lines[j].y);
              if (jk >= 0) hostRows.add(jk);
            }
          }
        }
      }
      const rowOf = (li) => rowIndexForY(li.lineTop);
      const tailRowOf = (li) => {
        const rec = env.records[li.startIdx];
        if (rec && rec.lines && rec.lines.length) return rowIndexForY(rec.lines[rec.lines.length - 1].y);
        return rowIndexForY(li.top);
      };
      const lineRowOf = (li, j) => {
        const rec = env.records[li.startIdx];
        if (rec && rec.lines && rec.lines[j]) return rowIndexForY(rec.lines[j].y);
        return j === 0 ? rowOf(li) : tailRowOf(li);
      };
      // Per-row extents from line frames where available, else record boxes.
      const rowMinX = new Array(rowKeys.length).fill(Infinity);
      const rowMaxX = new Array(rowKeys.length).fill(-Infinity);
      const growRow = (rk, a, b) => {
        if (rk < 0 || !Number.isFinite(a) || !Number.isFinite(b)) return;
        if (a < rowMinX[rk]) rowMinX[rk] = a;
        if (b > rowMaxX[rk]) rowMaxX[rk] = b;
      };
      for (let i = 0; i < lineItems.length; i++) {
        const li = lineItems[i];
        const rec = env.records[li.startIdx];
        if (!rec) continue;
        const rk = rowOf(li);
        if (li.kind === 'text' && li.multiLine && rec.lines && rec.lines.length) {
          for (let j = 0; j < rec.lines.length; j++) {
            const l = rec.lines[j];
            growRow(lineRowOf(li, j), l.x, l.x + l.w);
          }
        } else {
          growRow(rk, rec.x, rec.x + rec.w);
        }
      }
      const rowFree = rowKeys.map((_, rk) => {
        if (hostRows.has(rk)) return 0;
        if (!(rowMinX[rk] < Infinity) || !(rowMaxX[rk] > -Infinity)) return 0;
        const free = containerWidth - (rowMaxX[rk] - rowMinX[rk]);
        return free > LAYOUT_EPS ? free : 0;
      });
      const isLastRow = (rk) => rk === rowKeys.length - 1;
      // A multi-line text box created by createTextBox spans its widest
      // measured line (x = first-line x). After per-line settlement its
      // lines may start at different x, so refit the box to cover every
      // shifted line frame.
      const refitMultiLineBox = (rec) => {
        if (!rec.lines || !rec.lines.length) return;
        let minX = Infinity;
        let maxRight = -Infinity;
        for (let j = 0; j < rec.lines.length; j++) {
          const l = rec.lines[j];
          if (l.x < minX) minX = l.x;
          const r = l.x + l.w;
          if (r > maxRight) maxRight = r;
        }
        const dx = minX - rec.x;
        rec.x = minX;
        rec.contentX += dx;
        if (rec.paddingBox) rec.paddingBox[0] += dx;
        rec.w = Math.max(0, maxRight - minX);
        rec.contentW = rec.w;
        if (rec.paddingBox) rec.paddingBox[2] = rec.w;
        if (typeof rec.scrollRight === 'number') rec.scrollRight = maxRight;
        if (typeof rec.innerScrollRight === 'number') rec.innerScrollRight = maxRight;
      };
      if (alignMode === 'center' || alignMode === 'right') {
        const rowDx = rowKeys.map((_, rk) => {
          const free = rowFree[rk];
          if (!(free > LAYOUT_EPS)) return 0;
          return alignMode === 'center' ? free / 2 : free;
        });
        const boxDx = new Map();
        for (let i = 0; i < lineItems.length; i++) {
          const li = lineItems[i];
          const rec = env.records[li.startIdx];
          if (!rec) continue;
          if (li.kind === 'text' && li.multiLine && rec.lines && rec.lines.length) {
            const firstRk = rowOf(li);
            const lastRk = tailRowOf(li);
            for (let j = 0; j < rec.lines.length; j++) {
              const jk = lineRowOf(li, j);
              const dx = jk >= 0 ? (rowDx[jk] || 0) : 0;
              if (dx !== 0) rec.lines[j].x += dx;
              if (j === 0 && dx !== 0) {
                rec.x += dx;
                rec.contentX += dx;
                if (rec.paddingBox) rec.paddingBox[0] += dx;
                if (typeof rec.scrollRight === 'number') rec.scrollRight += dx;
                if (typeof rec.innerScrollRight === 'number') rec.innerScrollRight += dx;
                boxDx.set(li.startIdx, (boxDx.get(li.startIdx) || 0) + dx);
              }
            }
            refitMultiLineBox(rec);
            void firstRk;
            void lastRk;
          } else {
            const dx = rowDx[rowOf(li)] || 0;
            if (dx !== 0) {
              shiftRecords(env, li.startIdx, dx, 0, li.endIdx);
              boxDx.set(li.startIdx, (boxDx.get(li.startIdx) || 0) + dx);
            }
          }
        }
        // Children of shifted element records ride along via shiftRecords;
        // text boxes have no record children.
        void boxDx;
      } else if (alignMode === 'justify') {
        // Stretch every non-last physical row. The run's final row is the
        // last row of the last finishLine call (isLastLine); earlier
        // finishLine calls still have a following row inside this group,
        // and rows before the last row of this group are non-last.
        for (let rk = 0; rk < rowKeys.length; rk++) {
          if (isLastLine && isLastRow(rk)) continue;
          const free = rowFree[rk];
          if (!(free > LAYOUT_EPS)) continue;
          // Collapsed-space items on this row absorb the stretch.
          const spaces = lineItems.filter((li) => li.kind === 'text' && li.collapsedSpace && rowOf(li) === rk);
          if (spaces.length) {
            const per = free / spaces.length;
            let acc = 0;
            const sorted = lineItems.slice().sort((a, b) => a.startIdx - b.startIdx);
            for (let i = 0; i < sorted.length; i++) {
              const li = sorted[i];
              if (li.collapsedSpace && rowOf(li) === rk) acc += per;
              if (acc === 0) continue;
              const rec = env.records[li.startIdx];
              if (!rec) continue;
              if (li.kind === 'text' && li.multiLine) {
                // Multi-line sibling: shift only its line(s) on this row.
                if (rec.lines && rec.lines.length) {
                  for (let j = 0; j < rec.lines.length; j++) {
                    if (lineRowOf(li, j) === rk) rec.lines[j].x += acc;
                  }
                }
                if (rowOf(li) === rk) {
                  rec.x += acc;
                  rec.contentX += acc;
                  if (rec.paddingBox) rec.paddingBox[0] += acc;
                  if (typeof rec.scrollRight === 'number') rec.scrollRight += acc;
                  if (typeof rec.innerScrollRight === 'number') rec.innerScrollRight += acc;
                }
              } else if (rowOf(li) === rk) {
                shiftRecords(env, li.startIdx, acc, 0, li.endIdx);
              }
            }
            for (let i = 0; i < spaces.length; i++) {
              const rec = env.records[spaces[i].startIdx];
              if (rec) {
                rec.w += per;
                rec.contentW += per;
                if (rec.paddingBox) rec.paddingBox[2] += per;
                if (typeof rec.scrollRight === 'number') rec.scrollRight += per;
                if (typeof rec.innerScrollRight === 'number') rec.innerScrollRight += per;
                for (const l of rec.lines || []) l.w += per;
              }
            }
            continue;
          }
          // No collapsed spaces on this row: a lone multi-line text row
          // stretches by widening its line frames on this row, then the
          // box is refit to cover every (possibly widened) line frame.
          for (let i = 0; i < lineItems.length; i++) {
            const li = lineItems[i];
            if (li.kind !== 'text' || !li.multiLine) continue;
            const rec = env.records[li.startIdx];
            if (!rec || !rec.lines || !rec.lines.length) continue;
            for (let j = 0; j < rec.lines.length; j++) {
              if (lineRowOf(li, j) !== rk) continue;
              rec.lines[j].w += free;
            }
            refitMultiLineBox(rec);
          }
        }
      }
    }
    // M1505: settle every non-baseline vertical-align value with its CSS2.1
    // §10.8.1 formula relative to the shared line baseline (never baseline
    // fallback). bottom-aligned items settle in a second pass against the final
    // line bottom so items lowered by middle/length/sub can extend the line.
    let finalRowBottom = rowBottom;
    const bottomAlignIdx = [];
    for (let i = 0; i < lineItems.length; i++) {
      const li = lineItems[i];
      if (li.kind === 'text' && li.multiLine) continue;
      const va = li.verticalAlign;
      if (va === 'bottom') { bottomAlignIdx.push(i); continue; }
      let dy = 0;
      const hasBaseline = li.baselineOffset != null && Number.isFinite(li.baselineOffset);
      const baseOffset = hasBaseline ? li.baselineOffset : (li.marginBottom - li.top);
      if (hasBaseline && (va == null || va === 'baseline')) dy = baseline - (li.top + li.baselineOffset);
      else if (va === 'baseline') dy = baseline - li.marginBottom;
      else if (va === 'top') {
        // §10.8.1 top: the margin-box top aligns with the line-box top.
        const mtVal = Number.isFinite(li.mt) ? li.mt : 0;
        dy = li.lineTop - (li.top - mtVal);
      } else if (va === 'middle') {
        // §10.8.1 middle: the margin-box midpoint aligns with the parent
        // baseline plus half the parent x-height (0.5em fallback).
        const parentMid = baseline + strut.xHeight / 2;
        const mtVal = Number.isFinite(li.mt) ? li.mt : 0;
        const boxMid = ((li.top - mtVal) + li.marginBottom) / 2;
        dy = parentMid - boxMid;
      } else if (va === 'text-top') {
        const ownTextTop = textTopByRow.get(li.lineTop);
        dy = (ownTextTop === undefined ? li.lineTop : ownTextTop) - li.top;
      } else if (va === 'text-bottom') {
        dy = textBottom - li.marginBottom;
      } else if (va === 'sub' || va === 'super') {
        // CSS2.1 §10.8.1 leaves the sub/super offset UA-defined; deterministic
        // fallback relative to the parent font-size: sub lowers 0.2em, super
        // raises 0.34em.
        const shift = (va === 'super' ? 0.34 : -0.2) * strut.fontSize;
        dy = (baseline - shift) - (li.top + baseOffset);
      } else {
        const raise = resolveVerticalAlignRaise(env, va, li.alignStyle);
        if (raise != null) dy = (baseline - raise) - (li.top + baseOffset);
      }
      if (dy !== 0) shiftRecords(env, li.startIdx, 0, dy, li.endIdx);
      const movedBottom = li.marginBottom + dy;
      if (movedBottom > finalRowBottom) finalRowBottom = movedBottom;
    }
    for (let b = 0; b < bottomAlignIdx.length; b++) {
      const li = lineItems[bottomAlignIdx[b]];
      const dy = finalRowBottom - li.marginBottom;
      if (dy !== 0) shiftRecords(env, li.startIdx, 0, dy, li.endIdx);
    }
    if (finalRowBottom > lineBottom) lineBottom = finalRowBottom;
    if (ctx && typeof ctx === 'object') ctx.lastLineBaseline = baseline;
    lineItems = [];
    lineHasItem = false;
  };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let ml = 0;
    let mr = 0;
    let mt = 0;
    let mb = 0;
    let outerW = 0;
    let wrapW = 0;
    let borderW = null;
    let measured = null;
    if (item.kind === 'text') {
      measured = measureTextItem(env, item, containerWidth);
      outerW = measured.width;
      const firstLine = measured.lines.length ? measured.lines[0] : null;
      // M993: a single-line host-aligned run (bounded center/right/end
      // measure) carries its glyphs at line frame x inside a container-wide
      // box; the packing advance is the frame extent (x + w), never the
      // alignment-box width. Normalize only when this run packs BESIDE
      // siblings (items.length > 1): a lone-text row keeps the M561
      // container-wide box and its host-aligned frame untouched.
      wrapW = firstLine ? Math.max(0, firstLine.x + firstLine.w) : outerW;
      if (items.length > 1 && measured.lines.length <= 1 && firstLine && Math.abs(firstLine.x) > LAYOUT_EPS
        && (Math.abs(measured.width - ctx.width) <= LAYOUT_EPS
          || Math.max(0, firstLine.w) < measured.width - LAYOUT_EPS)) {
        // M993 r2: normalization must also fire when the frame fills the
        // alignment box exactly (right/end: x + w == width == ctx.width),
        // where the packing extent is still only the frame width w.
        measured = {
          width: Math.max(0, firstLine.w),
          height: measured.height,
          lines: measured.lines.map((l) => {
            const line = { x: 0, y: l.y, w: l.w, h: l.h };
            if (typeof l.text === 'string') defineLineText(line, l.text);
            return line;
          }),
          ...(measured.trailingTrim !== undefined ? { trailingTrim: measured.trailingTrim } : {}),
        };
        outerW = measured.width;
        wrapW = measured.width;
      } else if (items.length > 1 && measured.lines.length <= 1 && firstLine && Math.abs(firstLine.x) > LAYOUT_EPS) {
        // Host-aligned single whose box is not the container box: pack by
        // the frame extent, never by x + w against the container width.
        wrapW = Math.max(0, firstLine.w);
      }
    } else {
      const E = edgesFor(env, item.node, item.S);
      ml = E.marL;
      mr = E.marR;
      // M579: vertical margins/padding of a non-replaced inline do not affect
      // line-box height or placement (CSS2 §9.4.2, §8.3). Horizontal margins
      // still apply; vertical padding/border still paints (visual only here).
      if (item.S.display === DISPLAY.INLINE) {
        mt = 0;
        mb = 0;
      } else {
        mt = E.marT;
        mb = E.marB;
      }
      borderW = computeInlineItemBorderW(env, item, ctx.width);
      outerW = borderW + ml + mr;
      wrapW = outerW;
    }
    // M771: in a clipping nowrap line (ellipsis path), a lone overflowing
    // text item stays on the current line and truncates instead of wrapping
    // below its preceding inline siblings. Soft-wrap text keeps the wrap.
    const isEllipsisCandidate = item.kind === 'text' && clipsOverflow
      && containerWidth != null && Number.isFinite(containerWidth)
      && !allowsSoftWrap(safeGet(item.S || getSnapshot(env, env.getStyle ? env.getStyle(item.node) : null), 'whiteSpace'))
      && measured.lines.length <= 1
      && textOverflowAllowsEllipsis(env, item.node, item.S || null, ctx.blockNode || null);
    // M1404: a soft-wrappable text run that does not fit the remaining width
    // fills the partial line via intra-run breaking before any child-boundary
    // wrap is considered. justify keeps the legacy whole-run wrap: its line
    // frames are already stretched by the host and per-glyph redistribution
    // inside a split run is not representable on the current line frames.
    let splitTextRun = false;
    if (inLine && wrapW > 0 && cursorX + wrapW > ctx.width + LAYOUT_EPS && !isEllipsisCandidate
      && item.kind === 'text' && !item.collapsed && alignMode !== 'justify'
      && containerWidth != null && Number.isFinite(containerWidth) && cursorX > LAYOUT_EPS) {
      const remainingWidth = containerWidth - cursorX;
      if (remainingWidth > LAYOUT_EPS) {
        const splitStyle = item.S || textStyleSnapshot(env, item.node, null);
        if (allowsSoftWrap(safeGet(splitStyle, 'whiteSpace'))) {
          const splitMeasured = splitTextRunAtPartialLine(
            env, item, splitStyle, env.getStyle(item.node), remainingWidth, containerWidth);
          if (splitMeasured) {
            measured = splitMeasured;
            outerW = splitMeasured.width;
            const splitFirst = splitMeasured.lines.length ? splitMeasured.lines[0] : null;
            wrapW = splitFirst ? Math.max(0, splitFirst.x + splitFirst.w) : outerW;
            splitTextRun = true;
          }
        }
      }
    }
    if (!splitTextRun && inLine && wrapW > 0 && cursorX + wrapW > ctx.width + LAYOUT_EPS && !isEllipsisCandidate) {
      finishLine();
      itemBaseY = lineBottom;
      cursorX = 0;
      inLine = false;
    }
    const startCursorX = cursorX;
    const x = ctx.left + startCursorX + ml;
    const y = itemBaseY + mt;
    const startIdx = env.records.length;
    if (!lineHasItem) { lineStartIdx = startIdx; lineHasItem = true; }
    if (item.kind === 'text') {
      let wrappedShiftY = 0;
      if (measured.lines.length > 1 && inLine) {
        // 行 2..N 重新锚定到 ctx.left:若当前行上已有比某条后续行更高的
        // 行内项,其底部仍侵入该行的垂直区间,则仅把行 2..N 下推到
        // lineBottom(第一行与高行内项同行排布不变),避免重叠;行盒
        // 高度随下推量扩展,后续行内项从下推后的最后一行继续。
        const line1Bottom = lineBottom - itemBaseY;
        for (let li = 1; li < measured.lines.length; li++) {
          const lineTop = measured.lines[li].y;
          const lineBot = lineTop + measured.lines[li].h;
          if (lineTop < line1Bottom - LAYOUT_EPS && lineBot < line1Bottom + measured.lines[li].h - LAYOUT_EPS) {
            wrappedShiftY = Math.max(0, line1Bottom - lineTop);
            break;
          }
        }
      }
      const ellipsisAvail = clipsOverflow && Number.isFinite(ctx.width)
        ? Math.max(0, ctx.width - startCursorX)
        : null;
      const box = createTextBox(env, item.node, x, y, measured, ctx.clipOwner, ctx.left, wrappedShiftY, ellipsisAvail, item.S || null, ctx.blockNode || null);
      if (splitTextRun) refitSplitTextBox(box);
      const lastLine = measured.lines.length ? measured.lines[measured.lines.length - 1] : null;
      const placedLast = box.lines.length ? box.lines[box.lines.length - 1] : null;
      const textBottom = y + Math.max(box.h, placedLast ? placedLast.y - y + placedLast.h : 0);
      if (textBottom > lineBottom) lineBottom = textBottom;
      const textBoxH = textBottom - y;
      const multiLineBox = box.ellipsis ? false : measured.lines.length > 1;
      const textStyleSnap = item.S || textStyleSnapshot(env, item.node, null);
      lineItems.push({
        kind: 'text',
        startIdx,
        endIdx: env.records.length,
        top: !box.ellipsis && measured.lines.length > 1 && placedLast ? placedLast.y : y,
        firstTop: box.lines.length ? box.lines[0].y : y,
        marginBottom: textBottom,
        lineTop: itemBaseY,
        multiLine: multiLineBox,
        borderH: textBoxH,
        mt: 0,
        mb: 0,
        alignStyle: textStyleSnap,
        baselineOffset: multiLineBox ? null : inlineTextBaselineOffset(textBoxH, textStyleSnap),
        collapsedSpace: !!item.collapsed,
        hostAligned: !box.ellipsis && measured.lines.length > 0 && Math.abs(measured.lines[0].x) > LAYOUT_EPS,
        verticalAlign: items.length > 1 ? verticalAlignOf(env, item.node, item.S && env.getStyle(item.node)) : null,
      });
      if (box.ellipsis) {
        cursorX = startCursorX + box.w;
        itemBaseY = placedLast ? placedLast.y : y;
      } else if (lastLine) {
        // M993: a single-line host-aligned frame already carries its
        // alignment offset in lastLine.x; the packing cursor advances by
        // the frame extent only (the offset belongs to line alignment,
        // which finishLine settles per row), so following siblings pack
        // immediately after the glyphs instead of after the container.
        const hostAlignedSingle = measured.lines.length <= 1 && Math.abs(measured.lines[0].x) > LAYOUT_EPS;
        cursorX = box.lines.length && measured.lines.length > 1
          ? (box.lines[box.lines.length - 1].x - ctx.left) + lastLine.w
          : startCursorX + (hostAlignedSingle
            ? Math.max(0, lastLine.w)
            : lastLine.x + lastLine.w);
        itemBaseY = placedLast ? placedLast.y : y + lastLine.y;
      } else {
        cursorX = startCursorX + measured.width;
        itemBaseY = y;
      }
    } else {
      // M740: lock the empty-inline declared height explicitly so the line
      // box grows to contain it (layoutElement's declared-height path also
      // honours it now that forcedBorderW no longer suppresses height).
      // M841: stamp the computed border width so the svg intrinsic-height
      // fallback can scale through the ratio when a width was declared.
      item._inlineBorderW = borderW;
      const forcedH = computeInlineItemBorderH(env, item, ctx.cbH);
      const box = layoutElement(env, item.node, item.S, {
        mode: 'inline',
        cbX: x,
        cbY: y,
        cbW: ctx.width,
        cbH: ctx.cbH,
        forcedBorderW: borderW,
        forcedBorderH: forcedH,
        clipOwner: ctx.clipOwner,
      });
      const itemBottom = y + box.h + mb;
      if (itemBottom > lineBottom) lineBottom = itemBottom;
      const elemVa = verticalAlignOf(env, item.node, env.getStyle(item.node));
      const elemBaseline = inlineElementBaselineOffset(env, item, box, mb, startIdx, env.records.length);
      const elemStyleSnap = item.S || getSnapshot(env, env.getStyle(item.node));
      lineItems.push({
        kind: 'element',
        startIdx,
        endIdx: env.records.length,
        top: y,
        marginBottom: itemBottom,
        lineTop: itemBaseY,
        borderH: box.h,
        mt,
        mb,
        alignStyle: elemStyleSnap,
        baselineOffset: elemBaseline,
        collapsedSpace: false,
        hostAligned: false,
        verticalAlign: elemVa,
      });
      // M771: advance by the placed box width (a min/max-clamped empty
      // inline is narrower/wider than its measured outerW; siblings must
      // follow the clamped edge, matching the width clamping at placement).
      cursorX = startCursorX + ml + box.w + mr;
    }
    inLine = true;
  }
  finishLine(true);
  return inLine ? lineBottom : ctx.top;
}

function layoutBlock(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH) {
  let cursorY = contentY;
  // M1505: pendingMargin is the collapsed vertical margin accumulated at
  // cursorY waiting to be applied before the next in-flow block/line box.
  // cursorY itself is the bottom border edge of the last flow content.
  let pendingMargin = 0;
  let flowHasContent = false;
  let lastInlineBaseline = null;
  let inlineItems = [];
  // M605 fix (P1-1): speculative bottom of the current pending inline run,
  // measured while registering block-level abs/fixed boxes without flushing
  // it. Keyed by run length; reset whenever the run is really flushed.
  let pendingRunBottom = null;
  let pendingRunCount = -1;
  const flushInline = () => {
    if (!inlineItems.length) return;
    const runCtx = {
      left: contentX,
      top: cursorY + pendingMargin,
      width: contentW,
      cbH: definiteContentH,
      clipOwner: frame.clipOwner,
      clipsOverflow: box.clipsSelf === true,
      textAlign: S.textAlign,
      blockNode: node,
      blockStyle: S,
    };
    cursorY = layoutInlineRun(env, inlineItems, runCtx);
    if (Number.isFinite(runCtx.lastLineBaseline)) lastInlineBaseline = runCtx.lastLineBaseline;
    pendingMargin = 0;
    flowHasContent = true;
    inlineItems = [];
    pendingRunBottom = null;
    pendingRunCount = -1;
  };
  const tokens = blockFlowTokens(env, node, S);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'out-of-flow') {
      // M605: static position = where the box would have started in flow
      // (CSS2 §10.6.4). An inline-level abs/fixed box hypothetically sits
      // mid-line after the pending inline run; a block-level box starts a
      // new line at the content-left edge below preceding content.
      // M605 fix (P1-1): static positions are hypothetical only — measuring
      // must not lay out or clear the pending inline run, or in-flow content
      // after the out-of-flow box would reflow to a new line. The block-level
      // static Y is the bottom of the pending run as if it ended here,
      // measured speculatively (temp abs/fixed registrations inside are
      // discarded, matching speculativeLayout's other callers); consecutive
      // abs boxes over an unchanged run reuse the same bottom. Both
      // horizontal insets definite → static X unused; both vertical insets
      // definite → static Y unused and the run is not measured at all.
      const oE = edgesFor(env, tok.node, tok.S);
      const oS = tok.S;
      const d = oS.display;
      const inlineLevel = d === DISPLAY.INLINE || d === DISPLAY.INLINE_BLOCK
        || d === DISPLAY.INLINE_FLEX || d === DISPLAY.INLINE_GRID;
      let flowX;
      let flowY = cursorY + pendingMargin + oE.marT;
      if (inlineLevel) {
        const pendingInlineW = inlineItems.reduce((sum, it) => {
          if (it.kind === 'text') return sum + measureTextItem(env, it, contentW).width;
          const iE = edgesFor(env, it.node, it.S);
          return sum + computeInlineItemBorderW(env, it, contentW) + iE.marL + iE.marR;
        }, 0);
        flowX = contentX + pendingInlineW + oE.marL;
      } else {
        flowX = contentX + oE.marL;
        const vp = env.viewport;
        const remBase = env.rootFontSize;
        const topV = resolveLength(oS.top, definiteContentH, oS, vp, remBase);
        const bottomV = resolveLength(oS.bottom, definiteContentH, oS, vp, remBase);
        if (inlineItems.length && topV == null && bottomV == null) {
          if (pendingRunBottom == null || pendingRunCount !== inlineItems.length) {
            const runTop = cursorY + pendingMargin;
            pendingRunBottom = speculativeLayout(env, () => layoutInlineRun(env, inlineItems, {
              left: contentX,
              top: runTop,
              width: contentW,
              cbH: definiteContentH,
              clipOwner: frame.clipOwner,
              clipsOverflow: box.clipsSelf === true,
              textAlign: S.textAlign,
              blockNode: node,
              blockStyle: S,
            }));
            pendingRunCount = inlineItems.length;
          }
          flowY = pendingRunBottom + oE.marT;
        }
      }
      registerOutOfFlow(env, frame, tok.node, tok.S, { x: flowX, y: flowY });
      continue;
    }
    if (tok.kind === 'block') {
      flushInline();
      const kE = edgesFor(env, tok.node, tok.S);
      const floated = isFloatedBlock(env, tok.node);
      const clearance = hasClearanceBlock(env, tok.node);
      if (floated || clearance) {
        // Floats and clearance are collapse boundaries: adjoining margins
        // across them never collapse (CSS 2.1 §8.3.1).
        const flowTop = cursorY + pendingMargin + kE.marT;
        const child = layoutElement(env, tok.node, tok.S, {
          mode: 'flow-block',
          cbX: contentX,
          cbY: flowTop,
          cbW: contentW,
          cbH: definiteContentH,
          clipOwner: frame.clipOwner,
        });
        if (floated) {
          cursorY = flowTop + child.h + kE.marB;
          pendingMargin = 0;
        } else {
          // Clearance separates the element's top margin from preceding
          // margins; its own bottom margin still collapses with the next
          // in-flow sibling's top margin.
          cursorY = flowTop + child.h;
          pendingMargin = kE.marB;
        }
        flowHasContent = true;
        continue;
      }
      const flowTop = cursorY + collapseVerticalMargins(pendingMargin, kE.marT);
      const child = layoutElement(env, tok.node, tok.S, {
        mode: 'flow-block',
        cbX: contentX,
        cbY: flowTop,
        cbW: contentW,
        cbH: definiteContentH,
        clipOwner: frame.clipOwner,
      });
      const childCollapsesThrough = child.flowEmpty === true
        && child.clipsSelf !== true
        && child.h === 0
        && kE.borT === 0 && kE.padT === 0 && kE.borB === 0 && kE.padB === 0;
      if (childCollapsesThrough) {
        // Empty block: its own top/bottom margins are adjoining and join the
        // running collapsed-margin chain passed to the next sibling.
        pendingMargin = collapseVerticalMargins(pendingMargin, kE.marT, kE.marB);
      } else {
        cursorY = flowTop + child.h;
        pendingMargin = kE.marB;
        flowHasContent = true;
      }
    } else if (tok.kind === 'text') {
      inlineItems.push({ kind: 'text', node: tok.node, S: tok.S, collapsed: tok.collapsed });
    } else {
      inlineItems.push({ kind: 'element', node: tok.node, S: tok.S });
    }
  }
  flushInline();
  box.flowEmpty = !flowHasContent;
  if (lastInlineBaseline != null) box.inlineBaseline = lastInlineBaseline - box.y;
  const h = cursorY - contentY + pendingMargin;
  return h > 0 ? h : 0;
}

// ---------------------------------------------------------------------------
// 表格布局（M868，继 M709 降级与 M823 调研）
// ---------------------------------------------------------------------------

// 列数硬上限：与 grid 单轴轨道上限同数，防止异常 colspan 触发巨额分配。
const TABLE_MAX_COLS = 1000;
const TABLE_ANON_NODE = Symbol('airTableAnonNode');

function isTableAnonNode(node) {
  return !!node && typeof node === 'object' && node[TABLE_ANON_NODE] === true;
}

function cleanTableKeyword(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase() : '';
}

// border-spacing 长度 token（M858 语法：非负 lengths，无百分比/auto）解析为 px。
// em/rem/vw/vh 经 resolveLength 折算（基数 null，% 恒不可解）。
function parseTableSpacingToken(env, token, S) {
  const m = /^([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|vw|vh)?$/i.exec(String(token).trim());
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0) return null;
  const unit = (m[2] || 'px').toLowerCase();
  const unitCode = unit === 'em' ? UNIT.EM : unit === 'rem' ? UNIT.REM
    : unit === 'vw' ? UNIT.VW : unit === 'vh' ? UNIT.VH : UNIT.PX;
  const px = resolveLength({ u: unitCode, v }, null, S || getSnapshot(env, null), env.viewport, env.rootFontSize);
  return px != null && Number.isFinite(px) && px >= 0 ? px : 0;
}

/**
 * Parse a CSS `border-spacing` value into `{ x, y }` px (one token = both
 * axes, two tokens = horizontal then vertical; CSS2 §17.6.2). A JS number
 * sets both axes. Percentages, negatives and malformed tokens yield null
 * (fail-safe: the declaration is ignored), mirroring the M858 grammar.
 */
export function parseBorderSpacingValue(env, raw, S) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? { x: raw, y: raw } : null;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim().replace(/\s*!important\s*$/i, '').trim();
  if (!text) return null;
  const tokens = text.split(/[\s,]+/).filter(Boolean);
  if (tokens.length < 1 || tokens.length > 2) return null;
  const vals = [];
  for (let i = 0; i < tokens.length; i++) {
    const v = parseTableSpacingToken(env, tokens[i], S);
    if (v == null) return null;
    vals.push(v);
  }
  return vals.length === 2 ? { x: vals[0], y: vals[1] } : { x: vals[0], y: vals[0] };
}

const TABLE_LAYOUT_KEYWORDS = new Set(['auto', 'fixed']);
const BORDER_COLLAPSE_KEYWORDS = new Set(['separate', 'collapse']);
const CAPTION_SIDE_KEYWORDS = new Set(['top', 'bottom']);
const EMPTY_CELLS_KEYWORDS = new Set(['show', 'hide']);

// 表格属性旁路通道（M868；80 字记录无槽位，M858 side-record 五字段）：
// style 记录/节点 style 字符串字段 -> 节点直挂字段 -> options.getTableStyle，
// 后者优先（宿主覆盖，与 grid 钩子同口径）。未知关键字逐字段忽略。
function tableStyleOf(env, node, record) {
  if (node && typeof node === 'object' && env.tableStyleCache && env.tableStyleCache.has(node)) {
    return env.tableStyleCache.get(node);
  }
  const out = {
    tableLayout: 'auto',
    borderCollapse: 'separate',
    borderSpacing: { x: 0, y: 0 },
    captionSide: 'top',
    emptyCells: 'show',
  };
  const applySource = (src) => {
    if (src == null || typeof src !== 'object') return;
    try {
      const pick = (camel, kebab) => {
        if (src[camel] !== undefined && src[camel] !== null) return src[camel];
        return src[kebab];
      };
      const tl = cleanTableKeyword(pick('tableLayout', 'table-layout'));
      if (tl && TABLE_LAYOUT_KEYWORDS.has(tl)) out.tableLayout = tl;
      const bc = cleanTableKeyword(pick('borderCollapse', 'border-collapse'));
      if (bc && BORDER_COLLAPSE_KEYWORDS.has(bc)) out.borderCollapse = bc;
      const cs = cleanTableKeyword(pick('captionSide', 'caption-side'));
      if (cs && CAPTION_SIDE_KEYWORDS.has(cs)) out.captionSide = cs;
      const ec = cleanTableKeyword(pick('emptyCells', 'empty-cells'));
      if (ec && EMPTY_CELLS_KEYWORDS.has(ec)) out.emptyCells = ec;
      const bsRaw = pick('borderSpacing', 'border-spacing');
      if (bsRaw !== undefined && bsRaw !== null && bsRaw !== '') {
        const parsed = parseBorderSpacingValue(env, bsRaw, getSnapshot(env, record == null ? null : record));
        if (parsed) out.borderSpacing = parsed;
      }
      const css = src.cssText;
      if (typeof css === 'string' && css) {
        const decls = css.split(';');
        for (let i = 0; i < decls.length; i++) {
          const idx = decls[i].indexOf(':');
          if (idx < 0) continue;
          applySource({ [decls[i].slice(0, idx).trim().toLowerCase()]: decls[i].slice(idx + 1).trim() });
        }
      }
      const getProp = src.getPropertyValue;
      if (typeof getProp === 'function') {
        const props = [['table-layout', 'tableLayout'], ['border-collapse', 'borderCollapse'],
          ['border-spacing', 'borderSpacing'], ['caption-side', 'captionSide'], ['empty-cells', 'emptyCells']];
        for (let i = 0; i < props.length; i++) {
          let v;
          try { v = getProp.call(src, props[i][0]); } catch (_getError) { v = undefined; }
          if (typeof v === 'string' && v.trim()) applySource({ [props[i][1]]: v });
        }
      }
    } catch (_fieldError) { /* ignore malformed style fields */ }
  };
  applySource(record);
  if (node && typeof node === 'object') {
    applySource(node.style);
    applySource(node.tableStyle && typeof node.tableStyle === 'object' ? node.tableStyle : null);
    applySource(node);
  }
  if (typeof env.getTableStyle === 'function') {
    try {
      const hooked = env.getTableStyle(node);
      if (hooked && typeof hooked === 'object') {
        applySource(hooked.tableStyle && typeof hooked.tableStyle === 'object' ? hooked.tableStyle : hooked);
      }
    } catch (_hookError) { /* ignore throwing hooks */ }
  }
  const frozen = {
    tableLayout: out.tableLayout,
    borderCollapse: out.borderCollapse,
    borderSpacing: { x: out.borderSpacing.x, y: out.borderSpacing.y },
    captionSide: out.captionSide,
    emptyCells: out.emptyCells,
  };
  if (node && typeof node === 'object' && env.tableStyleCache) env.tableStyleCache.set(node, frozen);
  return frozen;
}

function parseSpanInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

function spanAttrOf(node, names) {
  if (!node || typeof node !== 'object') return undefined;
  for (let i = 0; i < names.length; i++) {
    try {
      const v = node[names[i]];
      if (v !== undefined && v !== null) return v;
    } catch (_fieldError) { /* fall through */ }
  }
  if (typeof node.getAttribute === 'function') {
    for (let i = 0; i < names.length; i++) {
      try {
        const v = node.getAttribute(names[i]);
        if (v !== null && v !== undefined && v !== '') return v;
      } catch (_attrError) { /* fall through */ }
    }
  }
  const maps = [node.attributes, node._attrs];
  for (let m = 0; m < maps.length; m++) {
    const map = maps[m];
    if (!map) continue;
    if (map instanceof Map) {
      for (let i = 0; i < names.length; i++) {
        if (map.has(names[i])) return map.get(names[i]);
        const lower = names[i].toLowerCase();
        for (const k of map.keys()) {
          if (String(k).toLowerCase() === lower) return map.get(k);
        }
      }
    } else if (typeof map === 'object') {
      for (let i = 0; i < names.length; i++) {
        if (map[names[i]] !== undefined) return map[names[i]];
      }
    }
  }
  return undefined;
}

// colspan/rowspan 读取（M868）：节点字段/属性（colSpan/colspan/columnSpan、
// rowSpan/rowspan 与 getAttribute）-> options.getTableSpan 后者胜出（宿主覆盖）。
// colspan<=0 与 rowspan<0 归一为 1（colspan=0 的 HTML「取剩余列」简化为 1，
// 见文件头）；rowspan=0 原样保留供放置层展开到本组末尾（HTML 语义）。
function tableSpanOf(env, node) {
  if (!node || typeof node !== 'object') return { colspan: 1, rowspan: 1 };
  if (env.tableSpanCache && env.tableSpanCache.has(node)) return env.tableSpanCache.get(node);
  let colspan = 1;
  let rowspan = 1;
  const csRaw = spanAttrOf(node, ['colSpan', 'colspan', 'columnSpan', 'COLSPAN']);
  const cs = parseSpanInt(csRaw);
  if (cs != null) colspan = cs > 0 ? cs : 1;
  const rsRaw = spanAttrOf(node, ['rowSpan', 'rowspan', 'ROWSPAN']);
  const rs = parseSpanInt(rsRaw);
  if (rs != null) rowspan = rs === 0 ? 0 : (rs > 0 ? rs : 1);
  if (typeof env.getTableSpan === 'function') {
    try {
      const hooked = env.getTableSpan(node);
      if (Array.isArray(hooked)) {
        const hc = parseSpanInt(hooked[0]);
        if (hc != null) colspan = hc > 0 ? hc : 1;
        const hr = parseSpanInt(hooked[1]);
        if (hr != null) rowspan = hr === 0 ? 0 : (hr > 0 ? hr : 1);
      } else if (hooked && typeof hooked === 'object') {
        const hc = parseSpanInt(hooked.colspan !== undefined ? hooked.colspan
          : (hooked.colSpan !== undefined ? hooked.colSpan : hooked.columnSpan));
        if (hc != null) colspan = hc > 0 ? hc : 1;
        const hr = parseSpanInt(hooked.rowspan !== undefined ? hooked.rowspan : hooked.rowSpan);
        if (hr != null) rowspan = hr === 0 ? 0 : (hr > 0 ? hr : 1);
        // M868: a cell hook returning only one axis must not lose the other
        // axis to the attribute default below — fields already parsed above.
      }
    } catch (_hookError) { /* ignore throwing hooks */ }
  }
  const out = { colspan, rowspan };
  if (env.tableSpanCache) env.tableSpanCache.set(node, out);
  return out;
}

// <col span> 读取：钩子 { span } -> 节点 span 字段/属性，缺省 1，上限 TABLE_MAX_COLS。
function tableColSpanOf(env, node) {
  let raw;
  if (typeof env.getTableSpan === 'function') {
    try {
      const hooked = env.getTableSpan(node);
      if (hooked && typeof hooked === 'object' && !Array.isArray(hooked) && hooked.span !== undefined) {
        raw = hooked.span;
      }
    } catch (_hookError) { /* ignore */ }
  }
  if (raw === undefined) raw = spanAttrOf(node, ['span', 'SPAN']);
  const n = parseSpanInt(raw);
  if (n == null || n < 1) return 1;
  return Math.min(n, TABLE_MAX_COLS);
}

// 匿名单元格合成节点（M823 fixup）：真实子项的容器，default 记录（block、
// 无 padding/border/margin）。合成节点不进结果 nodes（见 finalizeRecords），
// 与伪元素合成节点的纪律一致。
function makeAnonCellNode(env, contentNodes) {
  return {
    nodeType: 1,
    tag: 'table-anon-cell',
    childNodes: contentNodes.slice(),
    record: DEFAULT_RECORD,
    [TABLE_ANON_NODE]: true,
  };
}

// contents 展开后的子项收集（M823 §17.2.1）：display:contents 元素自身不生成
// 盒子，其子项在父表格上下文中分类（文本项携带父级文本样式快照）。
function collectFixupEntries(env, parent, parentS, out) {
  const list = out || [];
  const kids = getFlowChildren(env, parent);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      list.push({ node: kid, S: textStyleSnapshot(env, kid, parentS), text: true });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.CONTENTS && !isPseudoNode(kid)) {
      collectFixupEntries(env, kid, kS, list);
      continue;
    }
    list.push({ node: kid, S: kS, text: false });
  }
  return list;
}

// 匿名盒 fixup 计划（M823）：把表格子树的真实节点按 raw display 分类为
// caption / col 提示 / 行组（thead/tbody/tfoot）/ 行 / 单元格，并把游离内容
// 包入匿名单元格。合成节点只存在于计划（布局时经 layoutElement 展开、结果
// 过滤），真实 row/group/caption/col 节点在计划中保留引用供生成盒子。
function buildTablePlan(env, node, S) {
  const plan = { captions: [], cols: [], outOfFlow: [], groups: [] };
  const newGroup = (kind, gNode, gS) => {
    const g = { kind, node: gNode || null, S: gS || null, rows: [] };
    plan.groups.push(g);
    return g;
  };
  const newRow = (group, rNode, rS) => {
    const r = { node: rNode || null, S: rS || null, cells: [] };
    group.rows.push(r);
    return r;
  };
  const realCell = (entry) => ({
    node: entry.node, S: entry.S, layoutNode: entry.node, layoutS: entry.S, anon: false,
  });
  const pushAnonCell = (row, contentNodes) => {
    if (!contentNodes.length) return;
    row.cells.push({
      node: null, S: null,
      layoutNode: makeAnonCellNode(env, contentNodes),
      layoutS: getSnapshot(env, DEFAULT_RECORD),
      anon: true,
    });
  };
  const isSkippedText = (entry) => {
    if (!entry.text) return false;
    const t = getNodeText(entry.node);
    return t === '' || (isWhitespaceOnlyText(t) && !isPreservingWhiteSpace(entry.S ? entry.S.whiteSpace : null));
  };
  const fillRowCells = (row, rNode, rS) => {
    let pending = [];
    const flush = () => {
      if (pending.length) { pushAnonCell(row, pending); pending = []; }
    };
    const entries = collectFixupEntries(env, rNode, rS);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.text) {
        if (!isSkippedText(e)) pending.push(e.node);
        continue;
      }
      if (e.S.display === DISPLAY.NONE) continue;
      if (e.S.position === POSITION.ABSOLUTE || e.S.position === POSITION.FIXED) {
        plan.outOfFlow.push({ node: e.node, S: e.S });
        continue;
      }
      const raw = e.S.rawDisplay || 0;
      if (raw === DISPLAY.TABLE_CELL) {
        flush();
        row.cells.push(realCell(e));
      } else if (raw === DISPLAY.TABLE_ROW) {
        flush();
        fillRowCells(row, e.node, e.S);
      } else if (raw === DISPLAY.TABLE_CAPTION) {
        flush();
        plan.captions.push({ node: e.node, S: e.S });
      } else if (raw === DISPLAY.TABLE || raw === DISPLAY.INLINE_TABLE || isBlockLevelDisplay(e.S.display)) {
        flush();
        pushAnonCell(row, [e.node]);
      } else if (raw === DISPLAY.TABLE_COLUMN_GROUP || raw === DISPLAY.TABLE_COLUMN) {
        continue;
      } else {
        pending.push(e.node);
      }
    }
    flush();
  };
  const fillGroup = (group, gNode, gS) => {
    let pending = [];
    let anonRow = null;
    const flush = () => {
      if (pending.length) {
        if (!anonRow) anonRow = newRow(group, null, null);
        pushAnonCell(anonRow, pending);
        pending = [];
      }
    };
    const entries = collectFixupEntries(env, gNode, gS);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.text) {
        if (!isSkippedText(e)) pending.push(e.node);
        continue;
      }
      if (e.S.display === DISPLAY.NONE) continue;
      if (e.S.position === POSITION.ABSOLUTE || e.S.position === POSITION.FIXED) {
        plan.outOfFlow.push({ node: e.node, S: e.S });
        continue;
      }
      const raw = e.S.rawDisplay || 0;
      if (raw === DISPLAY.TABLE_ROW) {
        flush();
        anonRow = null;
        const row = newRow(group, e.node, e.S);
        fillRowCells(row, e.node, e.S);
      } else if (raw === DISPLAY.TABLE_CELL) {
        flush();
        if (!anonRow) anonRow = newRow(group, null, null);
        anonRow.cells.push(realCell(e));
      } else if (raw === DISPLAY.TABLE_ROW_GROUP || raw === DISPLAY.TABLE_HEADER_GROUP
        || raw === DISPLAY.TABLE_FOOTER_GROUP) {
        flush();
        anonRow = null;
        fillGroup(group, e.node, e.S);
      } else if (raw === DISPLAY.TABLE_CAPTION) {
        flush();
        plan.captions.push({ node: e.node, S: e.S });
      } else if (raw === DISPLAY.TABLE || raw === DISPLAY.INLINE_TABLE || isBlockLevelDisplay(e.S.display)) {
        flush();
        const row = newRow(group, null, null);
        pushAnonCell(row, [e.node]);
        anonRow = null;
      } else if (raw === DISPLAY.TABLE_COLUMN_GROUP || raw === DISPLAY.TABLE_COLUMN) {
        continue;
      } else {
        pending.push(e.node);
      }
    }
    flush();
  };
  const addColGroup = (cgNode, cgS) => {
    const entries = collectFixupEntries(env, cgNode, cgS);
    let sawCol = false;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.text || e.S.display === DISPLAY.NONE) continue;
      if ((e.S.rawDisplay || 0) === DISPLAY.TABLE_COLUMN) {
        sawCol = true;
        plan.cols.push({ node: e.node, S: e.S, span: tableColSpanOf(env, e.node), kind: 'col' });
      }
    }
    if (!sawCol) {
      plan.cols.push({ node: cgNode, S: cgS, span: tableColSpanOf(env, cgNode), kind: 'colgroup' });
    }
  };

  let anonGroup = null;
  let anonRow = null;
  let pending = [];
  const ensureAnonGroup = () => {
    if (!anonGroup) anonGroup = newGroup('tbody', null, null);
    return anonGroup;
  };
  const flushPending = () => {
    if (!pending.length) return;
    const g = ensureAnonGroup();
    if (!anonRow) anonRow = newRow(g, null, null);
    pushAnonCell(anonRow, pending);
    pending = [];
  };
  const entries = collectFixupEntries(env, node, S);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.text) {
      if (!isSkippedText(e)) pending.push(e.node);
      continue;
    }
    if (e.S.display === DISPLAY.NONE) continue;
    if (e.S.position === POSITION.ABSOLUTE || e.S.position === POSITION.FIXED) {
      plan.outOfFlow.push({ node: e.node, S: e.S });
      continue;
    }
    const raw = e.S.rawDisplay || 0;
    if (raw === DISPLAY.TABLE_CAPTION) {
      flushPending();
      anonRow = null;
      plan.captions.push({ node: e.node, S: e.S });
    } else if (raw === DISPLAY.TABLE_COLUMN_GROUP) {
      flushPending();
      anonRow = null;
      addColGroup(e.node, e.S);
    } else if (raw === DISPLAY.TABLE_COLUMN) {
      flushPending();
      anonRow = null;
      plan.cols.push({ node: e.node, S: e.S, span: tableColSpanOf(env, e.node), kind: 'col' });
    } else if (raw === DISPLAY.TABLE_ROW) {
      flushPending();
      const g = ensureAnonGroup();
      anonRow = null;
      const row = newRow(g, e.node, e.S);
      fillRowCells(row, e.node, e.S);
    } else if (raw === DISPLAY.TABLE_ROW_GROUP || raw === DISPLAY.TABLE_HEADER_GROUP
      || raw === DISPLAY.TABLE_FOOTER_GROUP) {
      flushPending();
      const kind = raw === DISPLAY.TABLE_HEADER_GROUP ? 'thead'
        : raw === DISPLAY.TABLE_FOOTER_GROUP ? 'tfoot' : 'tbody';
      const g = newGroup(kind, e.node, e.S);
      fillGroup(g, e.node, e.S);
      anonGroup = null;
      anonRow = null;
    } else if (raw === DISPLAY.TABLE_CELL) {
      flushPending();
      const g = ensureAnonGroup();
      if (!anonRow) anonRow = newRow(g, null, null);
      anonRow.cells.push(realCell(e));
    } else if (raw === DISPLAY.TABLE || raw === DISPLAY.INLINE_TABLE || isBlockLevelDisplay(e.S.display)) {
      flushPending();
      const g = ensureAnonGroup();
      const row = newRow(g, null, null);
      pushAnonCell(row, [e.node]);
      anonRow = null;
    } else {
      pending.push(e.node);
    }
  }
  flushPending();
  return plan;
}

function tableOrderedGroups(plan) {
  const heads = plan.groups.filter((g) => g.kind === 'thead');
  const mids = plan.groups.filter((g) => g.kind !== 'thead' && g.kind !== 'tfoot');
  const foots = plan.groups.filter((g) => g.kind === 'tfoot');
  return heads.concat(mids, foots);
}

// 行优先占用放置（M823 §放置）：逐行找首个空闲列，rowspan 占用 carried 槽位；
// rowspan=0 展开到所属组末尾（跨组钳制）。返回逐行 placements 与总列数。
function placeTableCells(env, groups) {
  const placements = [];
  let colCount = 0;
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const carried = new Map();
    for (let ri = 0; ri < group.rows.length; ri++) {
      const row = group.rows[ri];
      const rowsLeftInGroup = group.rows.length - ri;
      const occupied = new Set();
      for (const [c, rem] of carried) {
        if (rem > 0) occupied.add(c);
      }
      const nextCarried = new Map();
      for (const [c, rem] of carried) {
        if (rem - 1 > 0) nextCarried.set(c, rem - 1);
      }
      const rowPlacements = [];
      for (let ci = 0; ci < row.cells.length; ci++) {
        const cell = row.cells[ci];
        let col = 0;
        while (occupied.has(col)) col += 1;
        const span = cell.anon ? { colspan: 1, rowspan: 1 } : tableSpanOf(env, cell.node);
        const colspan = Math.min(Math.max(1, span.colspan), TABLE_MAX_COLS);
        let rowspan = span.rowspan;
        if (rowspan === 0) rowspan = rowsLeftInGroup;
        rowspan = Math.max(1, Math.min(rowspan, rowsLeftInGroup, TABLE_MAX_COLS));
        for (let k = 0; k < colspan; k++) occupied.add(col + k);
        if (rowspan > 1) {
          for (let k = 0; k < colspan; k++) nextCarried.set(col + k, rowspan - 1);
        }
        if (col + colspan > colCount) colCount = Math.min(TABLE_MAX_COLS, col + colspan);
        rowPlacements.push({ cell, col, colspan, rowspan });
      }
      carried.clear();
      for (const [c, rem] of nextCarried) carried.set(c, rem);
      placements.push({ group, row, rowIndex: placements.length, cells: rowPlacements });
    }
  }
  return { placements, colCount };
}

// 列宽提示解析（<col>/<colgroup> 与首行单元格声明）：border-box 列宽，
// 百分比按表 content 宽（availableW 确定后由分配器归一）直接折算。
function tableHintBorderW(env, hintNode, hintS, availableW) {
  if (!hintNode || !hintS) return null;
  const E = edgesOf(hintS);
  const specW = resolveLength(hintS.width, availableW, hintS, env.viewport, env.rootFontSize);
  if (specW == null) return null;
  const isBorderBox = hintS.boxSizing === BOX_SIZING.BORDER_BOX;
  return Math.max(0, isBorderBox ? specW : specW + E.padH + E.borH);
}

// 列内在贡献（border-box）：单元格 preferred/min-content（blockified），
// colspan 贡献先扣跨内已有列宽与 spacing 再均摊（简化迭代）。
function tableCellIntrinsicBorderW(env, cellNode, cellS, maxContent, cbW) {
  if (!cellNode) return 0;
  const fn = maxContent ? preferredBorderW : minContentBorderW;
  let w;
  try {
    w = cellNode && isTableAnonNode(cellNode)
      ? fn.call(null, env, cellNode, cbW, false, true)
      : fn(env, cellNode, cbW);
  } catch (_intrinsicError) {
    return 0;
  }
  return Number.isFinite(w) && w > 0 ? w : 0;
}

// fixed/auto 列宽分配（M823 简化口径）：
// fixed = col/colgroup 提示列 + 首行单元格 width 提示列 + 均分余量；
// auto = min-content 下限上按 max-content 目标在可用宽内分配（超出则按比例
// 缩放回 min? 保持 min 下限、超出部分按比例压缩到可用宽且不低于 min）。
function allocateTableColumns(env, plan, placements, colCount, availableW, spacingX) {
  const cols = new Array(colCount).fill(0);
  if (colCount === 0) return cols;
  const spacingTotal = spacingX * (colCount + 1);
  const usable = Math.max(0, availableW - spacingTotal);
  const fixedHints = new Array(colCount).fill(null);
  let colCursor = 0;
  for (let i = 0; i < plan.cols.length && colCursor < colCount; i++) {
    const hint = plan.cols[i];
    const span = Math.max(1, hint.span);
    const w = tableHintBorderW(env, hint.node, hint.S, availableW);
    for (let k = 0; k < span && colCursor < colCount; k++) {
      if (w != null && fixedHints[colCursor] == null) fixedHints[colCursor] = w / span;
      colCursor += 1;
    }
  }
  // fixed: first-row cell width hints (rowspan=1 cells only, border-box).
  const isFixed = plan.tableLayoutKind === 'fixed';
  const firstRow = placements.length ? placements[0] : null;
  if (isFixed && firstRow) {
    for (let i = 0; i < firstRow.cells.length; i++) {
      const p = firstRow.cells[i];
      if (p.cell.anon || p.rowspan !== 1) continue;
      const w = tableHintBorderW(env, p.cell.node, p.cell.S, availableW);
      if (w != null && fixedHints[p.col] == null) fixedHints[p.col] = w / p.colspan;
    }
  }
  if (isFixed) {
    let hinted = 0;
    let unhinted = 0;
    for (let c = 0; c < colCount; c++) {
      if (fixedHints[c] != null) { cols[c] = fixedHints[c]; hinted += fixedHints[c]; }
      else unhinted += 1;
    }
    const rest = usable - hinted;
    const share = unhinted > 0 ? Math.max(0, rest) / unhinted : 0;
    for (let c = 0; c < colCount; c++) {
      if (fixedHints[c] == null) cols[c] = share;
    }
    return cols;
  }
  // auto: min/max-content contributions per column.
  const minW = new Array(colCount).fill(0);
  const maxW = new Array(colCount).fill(0);
  const contribute = (widths, isMax) => {
    for (let pi = 0; pi < placements.length; pi++) {
      const cells = placements[pi].cells;
      for (let i = 0; i < cells.length; i++) {
        const p = cells[i];
        const cell = p.cell;
        let w = tableCellIntrinsicBorderW(env, cell.layoutNode, cell.layoutS, isMax, availableW);
        // colspan 贡献扣除跨内已有列宽与内 spacing 后均摊。
        if (p.colspan > 1) {
          let taken = spacingX * (p.colspan - 1);
          for (let k = 0; k < p.colspan && p.col + k < colCount; k++) taken += widths[p.col + k];
          w = Math.max(0, w - taken) / p.colspan;
        }
        for (let k = 0; k < p.colspan && p.col + k < colCount; k++) {
          if (w > widths[p.col + k]) widths[p.col + k] = w;
        }
      }
    }
  };
  contribute(minW, false);
  contribute(maxW, true);
  for (let c = 0; c < colCount; c++) {
    if (maxW[c] < minW[c]) maxW[c] = minW[c];
  }
  let sumMax = 0;
  let sumMin = 0;
  for (let c = 0; c < colCount; c++) { sumMax += maxW[c]; sumMin += minW[c]; }
  if (sumMax <= usable) {
    // 表宽大于列 max 之和：按 max 比例放缩填满（浏览器 auto 布局的经典行为：
    // 指定宽按比例放大；无 max 贡献者均分）。0 列贡献时由均分兜底。
    if (sumMax > 0) {
      for (let c = 0; c < colCount; c++) cols[c] = (maxW[c] * usable) / sumMax;
    } else {
      const share = usable / colCount;
      for (let c = 0; c < colCount; c++) cols[c] = share;
    }
    return cols;
  }
  if (sumMin >= usable && sumMin > 0) {
    // 不低于 min：按 min 比例放缩到可用宽（单列超宽时保持 min 由溢出吸收）。
    for (let c = 0; c < colCount; c++) cols[c] = minW[c];
    return cols;
  }
  // min..max 区间内按比例分配剩余。
  const extra = usable - sumMin;
  const flexSum = sumMax - sumMin;
  for (let c = 0; c < colCount; c++) {
    cols[c] = flexSum > 0 ? minW[c] + (extra * (maxW[c] - minW[c])) / flexSum : minW[c];
  }
  return cols;
}

// 表格固有宽（preferred/min-content）：summed column max/min contributions
// + spacing. Intrinsics must never run the full distribution (a definite
// containing-block width would inflate every column to fill it); instead sum
// the per-column contributions directly, mirroring §3.5.2's freeze points.
function tableIntrinsicContentW(env, node, S, cbW, maxContent) {
  const plan = buildTablePlan(env, node, S);
  plan.tableNode = node;
  plan.tableRecord = env.getStyle(node);
  plan.tableLayoutKind = tableStyleOf(env, node, plan.tableRecord).tableLayout;
  const groups = tableOrderedGroups(plan);
  const placed = placeTableCells(env, groups);
  if (placed.colCount === 0) return 0;
  const colCount = placed.colCount;
  const style = tableStyleOf(env, node, plan.tableRecord);
  const spacingX = style.borderCollapse === 'collapse' ? 0 : style.borderSpacing.x;
  const widths = new Array(colCount).fill(0);
  for (let pi = 0; pi < placed.placements.length; pi++) {
    const cells = placed.placements[pi].cells;
    for (let i = 0; i < cells.length; i++) {
      const p = cells[i];
      const cell = p.cell;
      let w = tableCellIntrinsicBorderW(env, cell.layoutNode, cell.layoutS, maxContent !== false, cbW);
      if (p.colspan > 1) {
        let taken = spacingX * (p.colspan - 1);
        for (let k = 0; k < p.colspan && p.col + k < colCount; k++) taken += widths[p.col + k];
        w = Math.max(0, w - taken) / p.colspan;
      }
      for (let k = 0; k < p.colspan && p.col + k < colCount; k++) {
        if (w > widths[p.col + k]) widths[p.col + k] = w;
      }
    }
  }
  let sum = spacingX * (colCount + 1);
  for (let c = 0; c < widths.length; c++) sum += widths[c];
  return Math.max(0, sum);
}

function makeTableBox(env, node, S) {
  const clipOwner = env.stack.length ? env.stack[env.stack.length - 1].clipOwner : null;
  const box = {
    node, x: 0, y: 0, w: 0, h: 0,
    contentX: 0, contentY: 0, contentW: 0, contentH: 0,
    lines: [], clipOwner,
    clipsSelf: isClippingOverflow(S.overflowX) || isClippingOverflow(S.overflowY),
    paddingBox: null, scrollRight: 0, innerScrollRight: 0, scrollWidth: undefined, selfClip: null,
  };
  env.records.push(box);
  if (env.stack.length > 0) env.stack[env.stack.length - 1].children.push(box);
  return box;
}

// M868 r2 (P2-2): rows/groups span the full table width, so their padding
// boxes are final at creation. Cell/caption layout (and any descendant
// pendingAbs promotion) happens afterwards; clip/scroll targets derive from
// record order (cells push into the table frame), tracked via startIndex.
// M868 r3 (P2-1): each entry's scan is bounded to its own record span — a row
// ends at the next entry box in record order (cells of the following rows
// must not inflate an earlier row's scroll geometry), a group ends at its
// last row's end. Entry endIdx values are filled in declaration order below
// (a group's last row is the entry declared last within that group).
function completeTableBoxes(env, entries) {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    entry.endIdx = i + 1 < entries.length ? entries[i + 1].startIdx : env.records.length;
  }
  // Groups wrap their rows: a group entry is declared immediately before its
  // rows, so its span ends where its last consecutive row ends.
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind !== 'group') continue;
    let last = i;
    for (let k = i + 1; k < entries.length; k++) {
      if (entries[k].kind !== 'row' || entries[k].group !== entry.group) break;
      last = k;
    }
    if (last > i) entry.endIdx = entries[last].endIdx;
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const box = entry.box;
    const E = entry.edges;
    const pbW = Math.max(0, box.w - E.borL - E.borR);
    const pbH = Math.max(0, box.h - E.borT - E.borB);
    box.paddingBox = [box.x + E.borL, box.y + E.borT, pbW, pbH];
    let childMax = -Infinity;
    const scanEnd = entry.endIdx === undefined ? env.records.length : entry.endIdx;
    for (let j = entry.startIdx + 1; j < scanEnd; j++) {
      const r = env.records[j];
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
  }
}

function layoutTableContent(env, containerNode, containerS, contentX, contentY, contentW, definiteContentH, clipOwner, frame) {
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const tableRecord = env.getStyle(containerNode);
  const style = tableStyleOf(env, containerNode, tableRecord);
  const collapse = style.borderCollapse === 'collapse';
  const spacingX = collapse ? 0 : style.borderSpacing.x;
  const spacingY = collapse ? 0 : style.borderSpacing.y;
  const plan = buildTablePlan(env, containerNode, containerS);
  plan.tableNode = containerNode;
  plan.tableRecord = tableRecord;
  plan.tableLayoutKind = style.tableLayout;
  const groups = tableOrderedGroups(plan);
  const placed = placeTableCells(env, groups);
  const placements = placed.placements;
  const colCount = placed.colCount;
  const colWidths = allocateTableColumns(env, plan, placements, colCount, contentW, spacingX);
  // 列 x 坐标（相对 content 左缘）。
  const colX = new Array(colCount + 1).fill(0);
  for (let c = 0; c < colCount; c++) colX[c + 1] = colX[c] + colWidths[c] + spacingX;
  const colXAt = (col) => colX[Math.min(col, colCount)] + spacingX;

  const captionHOf = (cap) => {
    if (!cap || !cap.node) return 0;
    const spec = speculativeLayout(env, () => layoutElement(env, cap.node, cap.S, {
      mode: 'flow-block', cbX: contentX, cbY: 0, cbW: contentW, cbH: definiteContentH, clipOwner,
    }));
    return Math.max(0, spec.h);
  };
  const topCaps = plan.captions.filter(() => style.captionSide !== 'bottom');
  const botCaps = plan.captions.filter(() => style.captionSide === 'bottom');
  let cursorY = contentY;
  const layoutCaption = (cap) => {
    const child = layoutElement(env, cap.node, cap.S, {
      mode: 'flow-block', cbX: contentX, cbY: cursorY, cbW: contentW, cbH: definiteContentH, clipOwner,
    });
    cursorY += child.h;
  };
  for (let i = 0; i < topCaps.length; i++) layoutCaption(topCaps[i]);
  cursorY += spacingY;

  const rowCount = placements.length;
  const rowHeights = new Array(rowCount).fill(0);
  const cellNaturalH = new Map();
  const cellDefiniteH = new Map();
  const measureCell = (p) => {
    const cell = p.cell;
    const spannedW = colX[Math.min(p.col + p.colspan, colCount)] - colX[p.col] - spacingX;
    const cellAvailW = Math.max(0, spannedW);
    const cE = cell.anon ? edgesOf(cell.layoutS) : edgesFor(env, cell.node, cell.layoutS);
    const availContentW = Math.max(0, cellAvailW - cE.padH - cE.borH);
    const declRawH = (!cell.anon && cell.layoutS.height && cell.layoutS.height.u !== UNIT.AUTO && cell.layoutS.height.u !== UNIT.NONE)
      ? resolveLength(cell.layoutS.height, definiteContentH, cell.layoutS, vp, remBase)
      : null;
    const declBorderH = declRawH != null && Number.isFinite(declRawH)
      ? Math.max(0, (cell.layoutS.boxSizing === BOX_SIZING.BORDER_BOX ? declRawH : declRawH + cE.padV + cE.borV))
      : null;
    // Content natural height ignores the declared cell height (which is a
    // floor): measure speculatively with height:auto so taller content can
    // grow the row (CSS2 §17.5.3 cell height is a minimum).
    const measureS = declBorderH != null
      ? Object.assign({}, cell.layoutS, { height: { u: UNIT.AUTO, v: 0 } })
      : cell.layoutS;
    const spec = speculativeLayout(env, () => layoutElement(env, cell.layoutNode, measureS, {
      mode: 'placed', cbX: 0, cbY: 0, cbW: availContentW, cbH: null,
      forcedBorderW: cellAvailW, clipOwner: null,
    }));
    const nat = Math.max(0, spec.h);
    cellNaturalH.set(p, nat);
    cellDefiniteH.set(p, declBorderH);
    return Math.max(nat, declBorderH != null ? declBorderH : 0);
  };
  for (let pi = 0; pi < rowCount; pi++) {
    let h = 0;
    const cells = placements[pi].cells;
    for (let i = 0; i < cells.length; i++) {
      if (cells[i].rowspan === 1) {
        const m = measureCell(cells[i]);
        if (m > h) h = m;
      }
    }
    rowHeights[pi] = h;
  }
  // 跨行赤字：span 行高和不足时均摊到 span 行（末行多担余数）。
  for (let pi = 0; pi < rowCount; pi++) {
    const cells = placements[pi].cells;
    for (let i = 0; i < cells.length; i++) {
      const p = cells[i];
      if (p.rowspan <= 1) continue;
      const need = measureCell(p);
      let have = spacingY * (p.rowspan - 1);
      for (let k = 0; k < p.rowspan; k++) have += rowHeights[pi + k] || 0;
      if (need > have) {
        const extra = (need - have) / p.rowspan;
        for (let k = 0; k < p.rowspan; k++) rowHeights[pi + k] += extra;
      }
    }
  }
  const gridH = rowHeights.reduce((a, b) => a + b, 0) + spacingY * Math.max(0, rowCount - 1);
  let surplusDist = 0;
  if (definiteContentH != null && rowCount > 0) {
    const capsSpace = topCaps.map(captionHOf);
    const botSpace = botCaps.map(captionHOf);
    let capsTotal = spacingY;
    for (const h of capsSpace) capsTotal += h;
    for (const h of botSpace) capsTotal += h;
    const free = definiteContentH - capsTotal - gridH;
    if (free > LAYOUT_EPS) surplusDist = free / rowCount;
  }
  if (surplusDist > 0) {
    for (let i = 0; i < rowHeights.length; i++) rowHeights[i] += surplusDist;
  }
  const rowY = new Array(rowCount + 1).fill(0);
  rowY[0] = cursorY;
  for (let i = 0; i < rowCount; i++) rowY[i + 1] = rowY[i] + rowHeights[i] + spacingY;
  const contentBottom = rowCount > 0 ? rowY[rowCount] - spacingY : cursorY;
  const cellBaselineOffset = new Map();
  const measureCellBaseline = (p) => {
    if (cellBaselineOffset.has(p)) return cellBaselineOffset.get(p);
    const cell = p.cell;
    const spannedW = colX[Math.min(p.col + p.colspan, colCount)] - colX[p.col] - spacingX;
    const cellAvailW = Math.max(0, spannedW);
    const cE = cell.anon ? edgesOf(cell.layoutS) : edgesFor(env, cell.node, cell.layoutS);
    const availContentW = Math.max(0, cellAvailW - cE.padH - cE.borH);
    let off = 0;
    const savedRecords = env.records;
    const savedFixed = env.fixedPending;
    const savedViewportAbs = env.viewportAbs;
    env.records = [];
    env.fixedPending = [];
    env.viewportAbs = [];
    env.speculativeDepth += 1;
    try {
      layoutElement(env, cell.layoutNode, cell.layoutS, {
        mode: 'placed', cbX: 0, cbY: 0, cbW: availContentW, cbH: null,
        forcedBorderW: cellAvailW, clipOwner: null,
      });
      const recs = env.records;
      let best = 0;
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        if (r.lines && r.lines.length) {
          const first = r.lines[0];
          const v = first.y + first.h;
          if (v > best) best = v;
        }
      }
      off = best;
    } catch (_baselineError) {
      off = 0;
    } finally {
      env.speculativeDepth -= 1;
      env.records = savedRecords;
      env.fixedPending = savedFixed;
      env.viewportAbs = savedViewportAbs;
    }
    cellBaselineOffset.set(p, off);
    return off;
  };

  // 逐组/行/单元格真实布局（真实节点生成盒子，合成节点展开后过滤）。
  const groupBoxes = new Map();
  const rowBoxes = new Map();
  const tableBoxEntries = [];
  const ensureGroupBox = (placement) => {
    const g = placement.group;
    if (!g.node) return null;
    if (groupBoxes.has(g)) return groupBoxes.get(g);
    const box = makeTableBox(env, g.node, g.S);
    const gRows = placements.filter((pp) => pp.group === g);
    const firstIdx = placements.indexOf(gRows[0]);
    const lastIdx = placements.indexOf(gRows[gRows.length - 1]);
    const y = rowY[firstIdx];
    const h = rowY[lastIdx + 1] - spacingY - y;
    const E = edgesOf(g.S);
    box.x = contentX;
    box.y = y;
    box.w = contentW;
    box.h = Math.max(0, h);
    box.contentX = contentX;
    box.contentY = y + E.borT + E.padT;
    box.contentW = Math.max(0, contentW - E.padH - E.borH);
    box.contentH = Math.max(0, box.h - E.padV - E.borV);
    groupBoxes.set(g, box);
    tableBoxEntries.push({ box, edges: E, kind: 'group', group: g, startIdx: env.records.indexOf(box) });
    return box;
  };
  const ensureRowBox = (placement) => {
    const r = placement.row;
    if (!r.node) return null;
    if (rowBoxes.has(r)) return rowBoxes.get(r);
    const box = makeTableBox(env, r.node, r.S);
    const y = rowY[placement.rowIndex];
    const E = edgesOf(r.S);
    box.x = contentX;
    box.y = y;
    box.w = contentW;
    box.h = Math.max(0, rowHeights[placement.rowIndex]);
    box.contentX = contentX;
    box.contentY = y + E.borT + E.padT;
    box.contentW = Math.max(0, contentW - E.padH - E.borH);
    box.contentH = Math.max(0, box.h - E.padV - E.borV);
    rowBoxes.set(r, box);
    tableBoxEntries.push({ box, edges: E, kind: 'row', group: placement.group, startIdx: env.records.indexOf(box) });
    return box;
  };
  const rowBaselines = new Map();
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const gRows = placements.filter((pp) => pp.group === g);
    if (g.node && gRows.length) ensureGroupBox(gRows[0]);
    for (let ri = 0; ri < gRows.length; ri++) {
      const placement = gRows[ri];
      if (placement.row.node) ensureRowBox(placement);
      const rowTop = rowY[placement.rowIndex];
      const rowH = rowHeights[placement.rowIndex];
      const cells = placement.cells;
      // M868 r2 (P2-2): an overflow-clipping row/group becomes the clip owner
      // for its cells (CSS clip applies to descendants).
      const rowBoxForClip = placement.row.node ? rowBoxes.get(placement.row) : null;
      const groupBoxForClip = g.node ? groupBoxes.get(g) : null;
      const effectiveClipOwner = (rowBoxForClip && rowBoxForClip.clipsSelf) ? rowBoxForClip
        : (groupBoxForClip && groupBoxForClip.clipsSelf) ? groupBoxForClip
        : clipOwner;
      // 基线：span=1 单元格首行行框底边的最大值（相对格顶）。
      let rowBaseline = 0;
      for (let i = 0; i < cells.length; i++) {
        if (cells[i].rowspan !== 1) continue;
        const b = measureCellBaseline(cells[i]);
        if (b > rowBaseline) rowBaseline = b;
      }
      rowBaselines.set(placement.rowIndex, rowBaseline);
      for (let i = 0; i < cells.length; i++) {
        const p = cells[i];
        const cell = p.cell;
        const spannedW = colX[Math.min(p.col + p.colspan, colCount)] - colX[p.col] - spacingX;
        const spannedH = rowY[placement.rowIndex + p.rowspan] - spacingY - rowTop;
        const cellX = contentX + colXAt(p.col);
        const cE = cell.anon ? edgesOf(cell.layoutS) : edgesFor(env, cell.layoutNode, cell.layoutS);
        const availContentW = Math.max(0, spannedW - cE.padH - cE.borH);
        const startIdx = env.records.length;
        layoutElement(env, cell.layoutNode, cell.layoutS, {
          mode: 'placed',
          cbX: cellX, cbY: rowTop,
          cbW: availContentW, cbH: Math.max(0, spannedH - cE.padV - cE.borV),
          forcedBorderW: Math.max(0, spannedW),
          forcedBorderH: Math.max(0, spannedH),
          clipOwner: effectiveClipOwner,
        });
        const endIdx = env.records.length;
        const va = cell.anon ? null : verticalAlignOf(env, cell.node, env.getStyle(cell.node));
        const base = va == null ? 'baseline' : va;
        if (p.rowspan === 1 && spannedH > 0) {
          let dy = 0;
          const naturalH = cellNaturalH.get(p) || 0;
          const selfBaseline = measureCellBaseline(p);
          if (base === 'top' || base === 'text-top') dy = 0;
          else if (base === 'bottom' || base === 'text-bottom') dy = Math.max(0, spannedH - naturalH);
          else if (base === 'middle') dy = Math.max(0, (spannedH - naturalH) / 2);
          else dy = Math.max(0, rowBaseline - selfBaseline);
          // M868 r2 (P2-1): vertical-align shifts cell CONTENT only; the cell
          // border box spans the row and must stay at the row top.
          if (dy !== 0) shiftRecords(env, startIdx + 1, 0, dy, endIdx);
        }
      }
    }
  }
  completeTableBoxes(env, tableBoxEntries);
  for (let i = 0; i < plan.outOfFlow.length; i++) {
    registerOutOfFlow(env, frame, plan.outOfFlow[i].node, plan.outOfFlow[i].S);
  }
  cursorY = contentBottom;
  for (let i = 0; i < botCaps.length; i++) layoutCaption(botCaps[i]);
  const totalH = cursorY - contentY;
  return { autoContentH: Math.max(0, totalH), colWidths, spacingX, spacingY, collapse };
}

function layoutTable(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH) {
  const res = layoutTableContent(env, node, S, contentX, contentY, contentW, definiteContentH, frame.clipOwner, frame);
  return res.autoContentH;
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
  if (free < 0) {
    // CSS Flexbox §8.1 / Box Alignment §8.2 overflow alignment: negative free
    // space keeps the main-end and center alignments (and the space-around /
    // space-evenly fallback to center); flex-start / normal / space-between
    // fall back to main-start.
    switch (justify) {
      case JUSTIFY.FLEX_END:
        return { lead: free, spacing: 0 };
      case JUSTIFY.CENTER:
      case JUSTIFY.SPACE_AROUND:
      case JUSTIFY.SPACE_EVENLY:
        return { lead: free / 2, spacing: 0 };
      default:
        return { lead: 0, spacing: 0 };
    }
  }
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

// M844: flex align-self / align-content / order side channels. The 80-word
// StyleRecord has no slots for them, so (like M658 vertical-align and M813
// aspect-ratio) values arrive via `options.getFlexStyle(node)` (object with
// alignSelf / alignContent / order), the single-purpose hooks
// `options.getAlignSelf` / `options.getAlignContent` / `options.getFlexOrder`,
// or string style fields (`alignSelf` / `align-content` / `order` on the
// record or node.style, cssText declarations, or getPropertyValue).
// Undeclared align-self (or the keyword `auto`) inherits the container's
// align-items; undeclared align-content keeps the legacy packed line stack.

function cleanFlexAlignString(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase() : '';
}

function normalizeFlexAlignValue(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    if (raw === ALIGN.STRETCH || raw === ALIGN.NORMAL) return 'stretch';
    if (raw === ALIGN.CENTER) return 'center';
    if (raw === ALIGN.FLEX_END || raw === ALIGN.END) return 'end';
    if (raw === ALIGN.FLEX_START || raw === ALIGN.START) return 'start';
    if (raw === ALIGN.BASELINE) return 'baseline';
    return null;
  }
  const t = cleanFlexAlignString(raw);
  if (!t || t === 'auto') return null;
  if (t === 'stretch' || t === 'normal') return 'stretch';
  if (t === 'center') return 'center';
  if (t === 'end' || t === 'flex-end' || t === 'self-end' || t === 'right') return 'end';
  if (t === 'start' || t === 'flex-start' || t === 'self-start' || t === 'left') return 'start';
  if (t === 'baseline' || t.indexOf('baseline') >= 0) return 'baseline';
  return null;
}

function normalizeFlexAlignContentValue(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    if (raw === ALIGN.STRETCH || raw === ALIGN.NORMAL) return 'stretch';
    if (raw === ALIGN.CENTER) return 'center';
    if (raw === ALIGN.FLEX_END || raw === ALIGN.END) return 'end';
    if (raw === ALIGN.FLEX_START || raw === ALIGN.START) return 'start';
    return null;
  }
  const t = cleanFlexAlignString(raw);
  if (!t || t === 'baseline' || t.indexOf('baseline') >= 0) return null;
  if (t === 'stretch' || t === 'normal') return 'stretch';
  if (t === 'center') return 'center';
  if (t === 'end' || t === 'flex-end') return 'end';
  if (t === 'start' || t === 'flex-start') return 'start';
  if (t === 'space-between' || t === 'space-around' || t === 'space-evenly') return t;
  return null;
}

function parseFlexOrderValue(raw, depth) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : null;
  if (typeof raw === 'string') {
    const t = raw.trim().replace(/\s*!important\s*$/i, '').trim();
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
    const n = Number(t);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  if (typeof raw === 'object') {
    // Guard against cyclic/hostile wrapper objects (P1-2): the self-reference
    // check alone missed a->b->a cycles. Bail out after a shallow cap so a
    // malformed order falls back to 0 instead of overflowing the stack.
    // Throwing accessors on the wrapper (P2-1) are treated as absent too,
    // mirroring readPseudoDescriptorFields: one malformed host object must
    // not crash the whole layout pass.
    const d = depth || 0;
    if (d > 8) return null;
    let inner;
    try {
      inner = raw.order !== undefined ? raw.order : (raw.value !== undefined ? raw.value : raw.v);
    } catch (_orderAccessorError) {
      return null;
    }
    return inner === raw ? null : parseFlexOrderValue(inner, d + 1);
  }
  return null;
}

function flexStyleFromDeclarations(text, kebabProp) {
  if (typeof text !== 'string' || !text) return null;
  const decls = text.split(';');
  let found = null;
  for (let i = 0; i < decls.length; i++) {
    const idx = decls[i].indexOf(':');
    if (idx < 0) continue;
    if (decls[i].slice(0, idx).trim().toLowerCase() === kebabProp) {
      const val = decls[i].slice(idx + 1).trim();
      if (val) found = val;
    }
  }
  return found;
}

function flexStyleOf(env, node, record) {
  if (node && typeof node === 'object' && env.flexStyleCache && env.flexStyleCache.has(node)) {
    return env.flexStyleCache.get(node);
  }
  let alignSelfRaw = null;
  let alignContentRaw = null;
  let orderRaw = null;
  let hasAlignSelf = false;
  let hasAlignContent = false;
  let hasOrder = false;
  const considerSource = (src) => {
    if (src == null) return;
    try {
      if (typeof src === 'string') {
        if (!hasAlignSelf) {
          const v = flexStyleFromDeclarations(src, 'align-self');
          if (v != null) { alignSelfRaw = v; hasAlignSelf = true; }
        }
        if (!hasAlignContent) {
          const v = flexStyleFromDeclarations(src, 'align-content');
          if (v != null) { alignContentRaw = v; hasAlignContent = true; }
        }
        if (!hasOrder) {
          const v = flexStyleFromDeclarations(src, 'order');
          if (v != null) { orderRaw = v; hasOrder = true; }
        }
        return;
      }
      if (typeof src !== 'object') return;
      if (!hasAlignSelf && src.alignSelf !== undefined && src.alignSelf !== null && src.alignSelf !== '') {
        alignSelfRaw = src.alignSelf; hasAlignSelf = true;
      } else if (!hasAlignSelf && src['align-self'] !== undefined && src['align-self'] !== null && src['align-self'] !== '') {
        alignSelfRaw = src['align-self']; hasAlignSelf = true;
      }
      if (!hasAlignContent && src.alignContent !== undefined && src.alignContent !== null && src.alignContent !== '') {
        alignContentRaw = src.alignContent; hasAlignContent = true;
      } else if (!hasAlignContent && src['align-content'] !== undefined && src['align-content'] !== null && src['align-content'] !== '') {
        alignContentRaw = src['align-content']; hasAlignContent = true;
      }
      if (!hasOrder && src.order !== undefined && src.order !== null && src.order !== '') {
        orderRaw = src.order; hasOrder = true;
      }
      if (!hasAlignSelf || !hasAlignContent || !hasOrder) {
        const css = src.cssText;
        if (typeof css === 'string') {
          if (!hasAlignSelf) {
            const v = flexStyleFromDeclarations(css, 'align-self');
            if (v != null) { alignSelfRaw = v; hasAlignSelf = true; }
          }
          if (!hasAlignContent) {
            const v = flexStyleFromDeclarations(css, 'align-content');
            if (v != null) { alignContentRaw = v; hasAlignContent = true; }
          }
          if (!hasOrder) {
            const v = flexStyleFromDeclarations(css, 'order');
            if (v != null) { orderRaw = v; hasOrder = true; }
          }
        }
      }
      const getProp = src.getPropertyValue;
      if (typeof getProp === 'function') {
        if (!hasAlignSelf) {
          try {
            const v = getProp.call(src, 'align-self');
            if (typeof v === 'string' && v.trim()) { alignSelfRaw = v; hasAlignSelf = true; }
          } catch (_getError) { /* ignore */ }
        }
        if (!hasAlignContent) {
          try {
            const v = getProp.call(src, 'align-content');
            if (typeof v === 'string' && v.trim()) { alignContentRaw = v; hasAlignContent = true; }
          } catch (_getError) { /* ignore */ }
        }
        if (!hasOrder) {
          try {
            const v = getProp.call(src, 'order');
            if (typeof v === 'string' && v.trim()) { orderRaw = v; hasOrder = true; }
          } catch (_getError) { /* ignore */ }
        }
      }
    } catch (_fieldError) { /* ignore malformed style fields */ }
  };
  considerSource(record);
  if (node && typeof node === 'object') considerSource(node.style);
  if (node && typeof node === 'object') {
    if (!hasAlignSelf && node.alignSelf !== undefined && node.alignSelf !== null && node.alignSelf !== '') {
      alignSelfRaw = node.alignSelf; hasAlignSelf = true;
    }
    if (!hasAlignContent && node.alignContent !== undefined && node.alignContent !== null && node.alignContent !== '') {
      alignContentRaw = node.alignContent; hasAlignContent = true;
    }
    if (!hasOrder && node.order !== undefined && node.order !== null && node.order !== '') {
      orderRaw = node.order; hasOrder = true;
    }
  }
  if (typeof env.getFlexStyle === 'function') {
    try {
      const obj = env.getFlexStyle(node);
      if (obj && typeof obj === 'object') {
        if (!hasAlignSelf && obj.alignSelf !== undefined && obj.alignSelf !== null) {
          alignSelfRaw = obj.alignSelf; hasAlignSelf = true;
        } else if (!hasAlignSelf && obj['align-self'] !== undefined && obj['align-self'] !== null) {
          alignSelfRaw = obj['align-self']; hasAlignSelf = true;
        }
        if (!hasAlignContent && obj.alignContent !== undefined && obj.alignContent !== null) {
          alignContentRaw = obj.alignContent; hasAlignContent = true;
        } else if (!hasAlignContent && obj['align-content'] !== undefined && obj['align-content'] !== null) {
          alignContentRaw = obj['align-content']; hasAlignContent = true;
        }
        if (!hasOrder && obj.order !== undefined && obj.order !== null) {
          orderRaw = obj.order; hasOrder = true;
        }
      }
    } catch (_hookError) { /* ignore throwing hooks */ }
  }
  if (!hasAlignSelf && typeof env.getAlignSelf === 'function') {
    try {
      const v = env.getAlignSelf(node);
      if (v !== undefined && v !== null) { alignSelfRaw = v; hasAlignSelf = true; }
    } catch (_hookError) { /* ignore */ }
  }
  if (!hasAlignContent && typeof env.getAlignContent === 'function') {
    try {
      const v = env.getAlignContent(node);
      if (v !== undefined && v !== null) { alignContentRaw = v; hasAlignContent = true; }
    } catch (_hookError) { /* ignore */ }
  }
  if (!hasOrder && typeof env.getFlexOrder === 'function') {
    try {
      const v = env.getFlexOrder(node);
      if (v !== undefined && v !== null) { orderRaw = v; hasOrder = true; }
    } catch (_hookError) { /* ignore */ }
  }
  let parsedOrder = null;
  if (hasOrder) {
    try {
      parsedOrder = parseFlexOrderValue(orderRaw);
    } catch (_orderParseError) { parsedOrder = null; }
  }
  const out = {
    alignSelf: hasAlignSelf ? normalizeFlexAlignValue(alignSelfRaw) : null,
    alignContent: hasAlignContent ? normalizeFlexAlignContentValue(alignContentRaw) : null,
    order: parsedOrder == null ? 0 : parsedOrder,
  };
  if (node && typeof node === 'object' && env.flexStyleCache) env.flexStyleCache.set(node, out);
  return out;
}

// M1258: first-baseline helpers for flex row baseline alignment. The 80-word
// StyleRecord carries no font ascent/descent metrics, so a text line's
// baseline is estimated with the same fallback ratio air-font uses for
// synthesized metrics: half-leading + 0.8em ascent inside the line box.
function textLineBaselineOffset(lineHeight, fontSize) {
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 0;
  const fs = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 0;
  if (!(lh > 0) || !(fs > 0)) return lh;
  return (lh - fs) / 2 + fs * 0.8;
}

function firstInFlowTextStyle(env, node, inheritedS) {
  const kids = getFlowChildren(env, node);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      const text = getNodeText(kid);
      const tS = textStyleSnapshot(env, kid, inheritedS);
      if (text === '' || (isWhitespaceOnlyText(text) && !isPreservingWhiteSpace(tS.whiteSpace))) continue;
      return { node: kid, S: tS };
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) continue;
    const nested = firstInFlowTextStyle(env, kid, kS);
    if (nested) return nested;
  }
  return null;
}

function flexItemBaselineOffset(env, item, contentW, definiteContentH) {
  if (item.kind === 'text') {
    const m = item.measured;
    const line = m && Array.isArray(m.lines) && m.lines.length ? m.lines[0] : null;
    const lineH = line ? line.h : (m ? m.height : 0);
    const lineY = line && Number.isFinite(line.y) ? line.y : 0;
    const fs = item.S ? item.S.fontSize : 0;
    return lineY + textLineBaselineOffset(lineH, fs);
  }
  let offset = item.crossNatural;
  speculativeLayout(env, () => {
    const startIdx = env.records.length;
    layoutElement(env, item.node, item.S, {
      mode: 'placed', cbX: 0, cbY: 0, cbW: contentW, cbH: definiteContentH,
      forcedBorderW: item.finalMain, clipOwner: null,
    });
    const target = firstInFlowTextStyle(env, item.node, item.S);
    if (!target) return;
    for (let i = startIdx; i < env.records.length; i++) {
      const r = env.records[i];
      if (r.node !== target.node || !r.lines || !r.lines.length) continue;
      const line = r.lines[0];
      const lineY = Number.isFinite(line.y) ? line.y : 0;
      const fs = target.S ? target.S.fontSize : 0;
      offset = lineY + textLineBaselineOffset(line.h, fs);
      return;
    }
  });
  return offset;
}

function layoutFlex(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH, minContentH = null) {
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
  // M844: effective cross alignment kind for the container's align-items and
  // for each item's align-self override (null align-self inherits this).
  const containerAlignKind = alignItems === ALIGN.CENTER ? 'center'
    : (alignItems === ALIGN.FLEX_END || alignItems === ALIGN.END) ? 'end'
    : alignItems === ALIGN.BASELINE ? 'baseline'
    : (alignItems === ALIGN.STRETCH || alignItems === ALIGN.NORMAL) ? 'stretch'
    : 'start';
  const effectiveAlignOf = (self) => (self == null ? containerAlignKind : self);

  const prepared = [];
  const kids = getFlowChildren(env, node);
  for (let k = 0; k < kids.length; k++) {
    const kid = kids[k];
    if (isTextNode(kid)) {
      const text = getNodeText(kid);
      if (text === '') continue;
      const tS = textStyleSnapshot(env, kid, S);
      if (isWhitespaceOnlyText(text) && !isPreservingWhiteSpace(tS.whiteSpace)) continue;
      const m = measureText(env, kid, undefined, tS);
      const mainSize = isRow ? m.width : m.height;
      const crossSize = isRow ? m.height : m.width;
      const textFlexStyle = flexStyleOf(env, kid, env.getStyle(kid));
      prepared.push({
        kind: 'text',
        node: kid,
        S: tS,
        measured: m,
        base: mainSize,
        minMain: 0,
        maxMain: Infinity,
        grow: 0,
        shrink: 0,
        flexOrder: textFlexStyle.order,
        flexAlignSelf: textFlexStyle.alignSelf,
        mainLead: 0,
        mainTrail: 0,
        mainLeadAuto: false,
        mainTrailAuto: false,
        crossLead: 0,
        crossTrail: 0,
        crossLeadAuto: false,
        crossTrailAuto: false,
        resolvedMainLead: 0,
        resolvedMainTrail: 0,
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
    const E = edgesFor(env, kid, kS);
    const elemFlexStyle = flexStyleOf(env, kid, env.getStyle(kid));
    const isBorderBox = kS.boxSizing === BOX_SIZING.BORDER_BOX;
    const padH = E.padH + E.borH;
    const padV = E.padV + E.borV;
    const padMain = isRow ? padH : padV;
    const padCross = isRow ? padV : padH;
    const grow = Number.isFinite(kS.flexGrow) && kS.flexGrow > 0 ? kS.flexGrow : 0;
    const shrink = Number.isFinite(kS.flexShrink) && kS.flexShrink >= 0 ? kS.flexShrink : 0;
    const mainCb = isRow ? contentW : definiteContentH;
    const minVal = resolveClampedConstraint(kS, isRow ? 'minW' : 'minH', isRow ? 'minWMath' : 'minHMath', mainCb, vp, remBase, false);
    const maxVal = resolveClampedConstraint(kS, isRow ? 'maxW' : 'maxH', isRow ? 'maxWMath' : 'maxHMath', mainCb, vp, remBase, false);
    let minMain = Math.max(0, minVal == null ? 0 : (isBorderBox ? minVal : minVal + padMain));
    // M1234 (CSS Flexbox §4.5): row items with an automatic (initial/unset)
    // min-width get their automatic minimum main size below, once the flex
    // base size (the outward specified-size suggestion) is known. Authored
    // lengths (including min-width: 0) keep their exact floor here; a
    // non-visible main-axis overflow zeroes the automatic minimum. Column
    // min-height:auto is intentionally out of scope.
    const minIsAutoRow = isRow && minVal == null
      && (!kS.minW || kS.minW.u === UNIT.AUTO || !Number.isFinite(kS.minW.v));
    const maxMain = maxVal == null ? Infinity : Math.max(0, isBorderBox ? maxVal : maxVal + padMain);
    let base = null;
    const basisSpec = typeof env.getFlexBasis === 'function' ? normalizeBasisSpec(env.getFlexBasis(kid)) : null;
    if (basisSpec) {
      const bv = resolveLength(basisSpec, mainCb, kS, vp, remBase);
      if (bv != null) base = isBorderBox ? bv : bv + padMain;
    }
    if (base == null) {
      let mv = resolveLength(isRow ? kS.width : kS.height, mainCb, kS, vp, remBase);
      const mathMain = isRow
        ? mathWidthOf(env, kid, mainCb, kS, vp, remBase)
        : mathHeightOf(env, kid, mainCb, kS, vp, remBase);
      if (mathMain != null) mv = mathMain;
      else if (mainCb == null && (isRow ? hasPercentageMathWidth(env, kid, kS) : hasPercentageMathHeight(env, kid, kS))) mv = null;
      if (mv != null) base = isBorderBox ? mv : mv + padMain;
    }
    const mainLead = isRow ? (isReverse ? E.marR : E.marL) : (isReverse ? E.marB : E.marT);
    const mainTrail = isRow ? (isReverse ? E.marL : E.marR) : (isReverse ? E.marT : E.marB);
    const mainLeadAuto = isRow ? (isReverse ? E.marAutoR : E.marAutoL) : (isReverse ? E.marAutoB : E.marAutoT);
    const mainTrailAuto = isRow ? (isReverse ? E.marAutoL : E.marAutoR) : (isReverse ? E.marAutoT : E.marAutoB);
    const crossLead = isRow ? (crossReverse ? E.marB : E.marT) : (crossReverse ? E.marR : E.marL);
    const crossTrail = isRow ? (crossReverse ? E.marT : E.marB) : (crossReverse ? E.marL : E.marR);
    const crossLeadAuto = isRow ? (crossReverse ? E.marAutoB : E.marAutoT) : (crossReverse ? E.marAutoR : E.marAutoL);
    const crossTrailAuto = isRow ? (crossReverse ? E.marAutoT : E.marAutoB) : (crossReverse ? E.marAutoL : E.marAutoR);
    let crossExplicit = null;
    let widthTarget = null;
    if (isRow) {
      let cv = resolveLength(kS.height, definiteContentH, kS, vp, remBase);
      const mathCrossH = mathHeightOf(env, kid, definiteContentH, kS, vp, remBase);
      if (mathCrossH != null) cv = mathCrossH;
      else if (definiteContentH == null && hasPercentageMathHeight(env, kid, kS)) cv = null;
      if (cv != null) crossExplicit = Math.max(0, isBorderBox ? cv : cv + padV);
      // M813 (row flex): height auto + ratio -> cross natural derives from
      // the final main size via layoutElement's pre-content ratio during the
      // speculative measurement below (forcedBorderW + auto height). No
      // explicit cross seed needed; stretch in the line pass still wins.
    } else {
      let wv = resolveLength(kS.width, contentW, kS, vp, remBase);
      const mathCrossW = mathWidthOf(env, kid, contentW, kS, vp, remBase);
      if (mathCrossW != null) wv = mathCrossW;
      if (wv != null) widthTarget = isBorderBox ? wv : wv + padH;
      else if (effectiveAlignOf(elemFlexStyle.alignSelf) === 'stretch' && !crossLeadAuto && !crossTrailAuto) widthTarget = Math.max(0, contentW - E.marL - E.marR);
      else widthTarget = Math.min(preferredBorderW(env, kid, contentW, false, true), Math.max(0, contentW - E.marL - E.marR));
      // M813 (column flex): width auto + definite height -> ratio-derived
      // cross size wins over stretch/fit-content width (CSS Sizing §5.2
      // transfer), then existing width clamps apply.
      if (wv == null) {
        const colDecl = aspectRatioDeclOf(env, kid, env.getStyle(kid));
        const colIntrinsic = replacedIntrinsicOf(env, kid);
        const colRatio = colDecl && colDecl.w != null ? { w: colDecl.w, h: colDecl.h } : intrinsicRatioForNode(env, kid, colDecl, colIntrinsic);
        const colBasisAuto = basisSpec == null;
        let specHCol = resolveLength(kS.height, definiteContentH, kS, vp, remBase);
        const mathColH = mathHeightOf(env, kid, definiteContentH, kS, vp, remBase);
        if (mathColH != null) specHCol = mathColH;
        else if (definiteContentH == null && hasPercentageMathHeight(env, kid, kS)) specHCol = null;
        if (colRatio && colBasisAuto && specHCol != null) {
          const contentHpx = Math.max(0, isBorderBox ? specHCol - padV : specHCol);
          widthTarget = contentHpx * (colRatio.w / colRatio.h) + padH;
        }
      }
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
      flexOrder: elemFlexStyle.order,
      flexAlignSelf: elemFlexStyle.alignSelf,
      minMain,
      maxMain,
      mainLead,
      mainTrail,
      mainLeadAuto,
      mainTrailAuto,
      crossLead,
      crossTrail,
      crossLeadAuto,
      crossTrailAuto,
      resolvedMainLead: mainLead,
      resolvedMainTrail: mainTrail,
      crossExplicit,
      crossAuto,
      crossNatural: 0,
      widthTarget,
      finalMain: 0,
      finalCross: 0,
    };
    if (isRow) {
      if (base == null) base = preferredBorderW(env, kid, contentW, false, true);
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
    if (minIsAutoRow && !isClippingOverflow(kS.overflowX)) {
      // Automatic minimum size (Flexbox §4.5): the smaller of the
      // content-based minimum (min-content border-box width, ignoring the
      // item's own specified width) and the specified-size suggestion
      // (the resolved flex base size). Min-content comes from the cached
      // intrinsic helper (same one grid contributions use), so a line of
      // items pays one intrinsic pass per distinct item.
      const contentMin = Math.max(0, finiteOr(minContentBorderW(env, kid, contentW, true, true), 0));
      const specBorder = Math.max(0, finiteOr(base, 0));
      minMain = Math.min(contentMin, specBorder);
      item.minMain = minMain;
    }
    item.base = Math.max(minMain, Math.min(maxMain, Math.max(0, finiteOr(base, 0))));
    prepared.push(item);
  }
  if (!prepared.length) return 0;

  // M844: stable order sort (CSS Flexbox §5.4) before line breaking / grow /
  // shrink / placement; ties keep source order. Text items default to 0.
  const ordered = prepared
    .map((it, idx) => ({ it, idx }))
    .sort((a, b) => {
      const ao = Number.isFinite(a.it.flexOrder) ? a.it.flexOrder : 0;
      const bo = Number.isFinite(b.it.flexOrder) ? b.it.flexOrder : 0;
      return ao !== bo ? ao - bo : a.idx - b.idx;
    })
    .map((entry) => entry.it);

  const containerMain = isRow ? contentW : (definiteContentH != null ? definiteContentH : null);
  // 所有方向都按文档顺序从 main-start 排布；reverse 方向由 main-start 在物理主轴另一端体现。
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
    const autoMinMain = containerMain == null && !isRow && minContentH != null && lines.length === 1;
    if (containerMain != null || autoMinMain) {
      let usedFixed = gapMain * Math.max(0, line.items.length - 1);
      let sumBase = 0;
      for (let i = 0; i < line.items.length; i++) {
        const it = line.items[i];
        usedFixed += it.mainLead + it.mainTrail;
        sumBase += it.base;
      }
      // Column flex with auto height grows flex-grow items into the resolved
      // min-height main size (CSS min-height flex container), but never shrinks
      // below auto content height.
      const basisLimit = containerMain != null ? containerMain : minContentH;
      const free = basisLimit - usedFixed - sumBase;
      if (free > LAYOUT_EPS) resolveFlexMain(line.items, usedFixed, basisLimit, true);
      else if (containerMain != null && free < -LAYOUT_EPS) resolveFlexMain(line.items, usedFixed, containerMain, false);
    }
    let mainUsed = gapMain * Math.max(0, line.items.length - 1);
    let autoMainCount = 0;
    for (let i = 0; i < line.items.length; i++) {
      const it = line.items[i];
      it.resolvedMainLead = it.mainLead;
      it.resolvedMainTrail = it.mainTrail;
      mainUsed += it.mainLead + it.finalMain + it.mainTrail;
      if (it.mainLeadAuto) autoMainCount += 1;
      if (it.mainTrailAuto) autoMainCount += 1;
    }
    if (containerMain != null && autoMainCount > 0) {
      const freeForMargins = containerMain - mainUsed;
      if (freeForMargins > LAYOUT_EPS) {
        const share = freeForMargins / autoMainCount;
        mainUsed = gapMain * Math.max(0, line.items.length - 1);
        for (let i = 0; i < line.items.length; i++) {
          const it = line.items[i];
          if (it.mainLeadAuto) it.resolvedMainLead += share;
          if (it.mainTrailAuto) it.resolvedMainTrail += share;
          mainUsed += it.resolvedMainLead + it.finalMain + it.resolvedMainTrail;
        }
      }
    }
    line.mainUsed = mainUsed;
  }

  let totalMain = gapMain * Math.max(0, lines.length - 1);
  for (let li = 0; li < lines.length; li++) totalMain += lines[li].mainUsed;
  // M1258: column flex with auto height + min-height uses the clamped floor as
  // the main-axis alignment box (single line) so justify-content and
  // column-reverse settle inside the min-height content box.
  const columnAutoMinMain = !isRow && containerMain == null && minContentH != null && lines.length === 1
    ? Math.max(totalMain, minContentH)
    : null;
  const containerMainUsed = containerMain != null
    ? containerMain
    : (columnAutoMinMain != null ? columnAutoMinMain : totalMain);

  if (isRow) {
    for (let i = 0; i < prepared.length; i++) {
      const it = prepared[i];
      it.baselineOffset = null;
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
      // M1258: row flex align-items/align-self baseline (CSS Flexbox §8.3).
      // Auto margins override baseline alignment; items without a text
      // descendant fall back to their bottom border edge as the synthesized
      // baseline.
      let maxAscent = 0;
      let hasBaseline = false;
      for (let i = 0; i < line.items.length; i++) {
        const it = line.items[i];
        if (effectiveAlignOf(it.flexAlignSelf) !== 'baseline' || it.crossLeadAuto || it.crossTrailAuto) continue;
        let off = flexItemBaselineOffset(env, it, contentW, definiteContentH);
        if (!Number.isFinite(off)) off = it.crossNatural;
        off = Math.max(0, Math.min(it.crossNatural, off));
        it.baselineOffset = off;
        const ascent = it.crossLead + off;
        if (ascent > maxAscent) maxAscent = ascent;
        hasBaseline = true;
      }
      line.baseline = hasBaseline ? maxAscent : null;
      if (!wraps && definiteContentH != null) {
        line.crossSize = definiteContentH;
      } else {
        let m = 0;
        for (let i = 0; i < line.items.length; i++) {
          const it = line.items[i];
          const c = it.crossLead + it.crossNatural + it.crossTrail;
          if (c > m) m = c;
        }
        if (hasBaseline) {
          for (let i = 0; i < line.items.length; i++) {
            const it = line.items[i];
            if (it.baselineOffset == null) continue;
            const c = maxAscent + it.crossTrail + Math.max(0, it.crossNatural - it.baselineOffset);
            if (c > m) m = c;
          }
        }
        line.crossSize = m;
      }
      // M1258: auto-height row flex container with min-height stretches its
      // single line to at least the min-height content box so align-items
      // (center/end/baseline/stretch) settles inside the clamped box.
      if (!wraps && definiteContentH == null && minContentH != null && line.crossSize < minContentH) {
        line.crossSize = minContentH;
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

  // M844: align-content distributes the multi-line cross free space
  // (CSS Flexbox §9.3/§9.5). Only meaningful with more than one line;
  // a single line container behaves as normal/stretch (the line already
  // spans the definite cross size), so align-content is ignored there.
  // Legacy behaviour (no align-content declaration) stays packed.
  //
  // P1-1 wrap-reverse (row) / column WR: leads[] are cumulative
  // extra-before-line in logical (line-sequence) space. The placement
  // loop (below) builds the physical coordinate of an item as
  //   totalCross - packedOffset - along - finalCross - crossStartPhys
  // where `along` (item cross lead, margins swapped by crossReverse)
  // and finalCross place the item inside its line. For an item
  // filling its line (along + finalCross = lineSize) the unconverted
  // result is totalCross - packedOffset - lineSize, i.e. the packed
  // stack mirrored against totalCross. The wanted physical start
  // mirrors the distributed stack against the definite cross size:
  //   definiteCross - (packedOffset + lead(li) + lineSize),
  // where lead(li) is the cumulative logical lead before this line.
  // Hence crossStartPhys = cumulativeLeadBefore - freeCross (below).
  // `stretch` grows totalCross to definiteCross with zero leads, so
  // no conversion is needed there. For column flex with wrap-reverse,
  // each line's crossSize equals contentW (the whole cross extent),
  // so freeCross = 0 and this branch never triggers from the outer
  // guard — which is why column WR was already correct.
  const containerFlexStyle = flexStyleOf(env, node, env.getStyle(node));
  const definiteCross = isRow ? definiteContentH : contentW;
  const freeCross = definiteCross == null ? 0 : definiteCross - totalCross;
  for (let li = 0; li < lines.length; li++) {
    lines[li].crossLeadOffset = 0;
    lines[li].crossExtraGap = 0;
  }
  if (lines.length > 1 && freeCross > LAYOUT_EPS && containerFlexStyle.alignContent != null) {
    const ac = containerFlexStyle.alignContent;
    if (ac === 'stretch') {
      const share = freeCross / lines.length;
      for (let li = 0; li < lines.length; li++) lines[li].crossSize += share;
      totalCross = definiteCross;
    } else if (ac === 'center') {
      for (let li = 0; li < lines.length; li++) lines[li].crossLeadOffset = freeCross / 2;
    } else if (ac === 'end') {
      for (let li = 0; li < lines.length; li++) lines[li].crossLeadOffset = freeCross;
    } else if (ac === 'space-between') {
      const sp = freeCross / (lines.length - 1);
      for (let li = 0; li < lines.length; li++) {
        if (li > 0) lines[li].crossLeadOffset = lines[li - 1].crossLeadOffset + sp;
      }
    } else if (ac === 'space-around') {
      const sp = freeCross / lines.length;
      for (let li = 0; li < lines.length; li++) {
        lines[li].crossLeadOffset = sp / 2 + li * sp;
      }
    } else if (ac === 'space-evenly') {
      const sp = freeCross / (lines.length + 1);
      for (let li = 0; li < lines.length; li++) {
        lines[li].crossLeadOffset = sp * (li + 1);
      }
    }
    // 'start' keeps the packed stack (zero offsets, extra space at the end).
  }
  if (crossReverse && lines.length > 1 && freeCross > LAYOUT_EPS
    && containerFlexStyle.alignContent != null
    && containerFlexStyle.alignContent !== 'stretch') {
    // Stored lead(li) is already the cumulative extra before line li,
    // so logicalStart = packedOffset + lead(li) and the wanted
    // physical start is definiteCross - (logicalStart + size). The
    // placement mirror gives totalCross - packedOffset - size before
    // crossStartPhys, so crossStartPhys = lead(li) - freeCross shifts
    // each line uniformly (preserving within-line item placement).
    for (let li = 0; li < lines.length; li++) {
      lines[li].crossStartPhys = lines[li].crossLeadOffset - freeCross;
    }
  }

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
    const mainAlignLimit = containerMain != null ? containerMain : columnAutoMinMain;
    if (mainAlignLimit != null) {
      const free = mainAlignLimit - line.mainUsed;
      const off = justifyOffsets(justify, free, n);
      lead = off.lead;
      spacing = off.spacing;
    }
    let mainPos = lead;
    for (let i = 0; i < n; i++) {
      const it = line.items[i];
      if (i > 0) mainPos += gapMain + spacing;
      const borderMainStart = mainPos + it.resolvedMainLead;
      const mainCoord = !isReverse
        ? mainOrigin + borderMainStart
        : mainOrigin + containerMainUsed - borderMainStart - it.finalMain;
      let finalCross;
      let stretched = false;
      if (isRow) {
        if (it.kind === 'element' && it.crossAuto && effectiveAlignOf(it.flexAlignSelf) === 'stretch'
          && !it.crossLeadAuto && !it.crossTrailAuto) {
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
      const crossFree = lineCross - it.crossLead - it.crossTrail - finalCross;
      const hasCrossAuto = it.crossLeadAuto || it.crossTrailAuto;
      if (hasCrossAuto && crossFree > LAYOUT_EPS) {
        let extraLead = 0;
        if (it.crossLeadAuto && it.crossTrailAuto) extraLead = crossFree / 2;
        else if (it.crossLeadAuto) extraLead = crossFree;
        along = it.crossLead + extraLead;
      } else if (isRow && it.baselineOffset != null && line.baseline != null) {
        along = line.baseline - it.baselineOffset;
      } else if (effectiveAlignOf(it.flexAlignSelf) === 'end') along = lineCross - it.crossTrail - finalCross;
      else if (effectiveAlignOf(it.flexAlignSelf) === 'center') along = (lineCross - it.crossLead - finalCross - it.crossTrail) / 2 + it.crossLead;
      else along = it.crossLead;
      const lineCrossLead = Number.isFinite(line.crossLeadOffset) ? line.crossLeadOffset : 0;
      const crossCoord = !crossReverse
        ? crossOrigin + lineOffset + lineCrossLead + along
        : crossOrigin + totalCross - lineOffset - along - finalCross
          - (line.crossStartPhys !== undefined ? line.crossStartPhys : 0);
      const physX = isRow ? mainCoord : crossCoord;
      const physY = isRow ? crossCoord : mainCoord;
      if (it.kind === 'text') {
        // M740: flex text items truncate only inside a clipping container;
        // budget is the remaining main-axis space on this line.
        const flexAvail = box.clipsSelf === true && Number.isFinite(contentW)
          ? Math.max(0, contentW - (physX - contentX))
          : null;
        createTextBox(env, it.node, physX, physY, it.measured, clipOwner, null, 0, flexAvail, it.S || null, node);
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
      mainPos += it.resolvedMainLead + it.finalMain + it.resolvedMainTrail;
    }
    lineOffset += lineCross + gapCross;
  }
  return isRow ? totalCross : totalMain;
}

// ---------------------------------------------------------------------------
// CSS Grid（options.getGridStyle 注入）
// ---------------------------------------------------------------------------

const AUTO_TRACK = Object.freeze({
  min: Object.freeze({ type: 'auto' }),
  max: Object.freeze({ type: 'auto' }),
});
// 单轴（列或行）显式 + 隐式轨道总数硬上限：限制异常线号/跨度触发巨额数组分配或 OOM。
const GRID_MAX_TRACKS = 1000;
// 轨道解析嵌套深度上限：超深嵌套 repeat() 或嵌套数组直接截断，避免栈溢出与逐层子串扫描的 O(depth²) 放大。
const GRID_MAX_TRACK_PARSE_DEPTH = 32;
// 单次顶层轨道解析的子项访问预算（所有嵌套层共享）：按访问次数而非产出轨道数扣减，保证任意分支/循环数组的总访问量有常数上界。
const GRID_MAX_TRACK_PARSE_VISITS = 10000;

function isGridDisplay(d) {
  return d === DISPLAY.GRID || d === DISPLAY.INLINE_GRID;
}

function getGridStyleFor(env, node) {
  if (typeof env.getGridStyle !== 'function' || !node) return null;
  const gs = env.getGridStyle(node);
  if (gs == null || typeof gs !== 'object' || Array.isArray(gs)) return null;
  return gs;
}

function pickGs(gs, names) {
  if (!gs || typeof gs !== 'object') return undefined;
  for (let i = 0; i < names.length; i++) {
    const v = gs[names[i]];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function splitTopLevelTokens(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') { depth += 1; cur += ch; continue; }
    if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); cur += ch; continue; }
    if (depth === 0 && (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',')) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function splitTopLevelComma(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0 && ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const TRACK_LEN_RE = /^(-?(?:\d+\.?\d*|\.\d+))(px|%|rem|em|vw|vh)?$/;

function parseSingleTrackSpec(raw, isMin) {
  const text = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!text) return { type: 'auto' };
  if (text === 'auto') return { type: 'auto' };
  if (text === 'min-content') return { type: 'min-content' };
  if (text === 'max-content') return { type: 'max-content' };
  if (text === 'none' || text === 'initial') return { type: 'auto' };
  const fr = /^(\d*\.?\d+)fr$/.exec(text);
  if (fr) {
    const v = Number(fr[1]);
    if (!Number.isFinite(v) || v < 0) return { type: 'auto' };
    if (isMin) return { type: 'auto' };
    return { type: 'fr', v };
  }
  const m = TRACK_LEN_RE.exec(text);
  if (m) {
    const v = Number(m[1]);
    if (!Number.isFinite(v)) return { type: 'auto' };
    const unit = m[2] || 'px';
    if (unit === 'px') return { type: 'px', v: v < 0 ? 0 : v };
    if (unit === '%') return { type: 'pct', v };
    return { type: unit, v };
  }
  return { type: 'auto' };
}

// M844: repeat(auto-fill|auto-fit, ...) repetition count. CSS Grid §7.2.2:
// the count is the largest positive integer that fits the container's
// available size without overflowing, using each track's minimum size for
// the repeated pattern. autoCtx carries { env, S, available, gap } plus the
// fixed size/count of the non-repeated sibling tracks on the same axis
// (computed by parseTrackList before expansion). Without a definite
// available size, or when any repeated track lacks a definite minimum
// (auto / content / fr min with a non-fixed max), the count falls back to
// the legacy single repetition. The result is always >= 1 and capped so
// the expanded axis never exceeds GRID_MAX_TRACKS tracks.
function isAutoRepeatTokenText(text) {
  const lower = String(text == null ? '' : text).trim().toLowerCase();
  const m = /^repeat\(([^,)]+)/.exec(lower);
  if (!m) return false;
  const countText = m[1].trim();
  return countText === 'auto-fill' || countText === 'auto-fit';
}

function trackDefiniteMinSize(track, autoCtx) {
  if (!track || !autoCtx) return null;
  if (trackSpecIsFixed(track.min)) {
    const v = resolveTrackSpec(track.min, autoCtx.available, autoCtx.env, autoCtx.S);
    return v == null ? null : Math.max(0, v);
  }
  // fit-content(x) parses to minmax(auto, x): the definite max is the
  // track's growth limit and the best available estimate of its minimum
  // footprint for repetition counting.
  if (trackSpecIsFixed(track.max)) {
    const v = resolveTrackSpec(track.max, autoCtx.available, autoCtx.env, autoCtx.S);
    return v == null ? null : Math.max(0, v);
  }
  return null;
}

function computeAutoRepeatCount(inner, autoCtx) {
  if (!autoCtx || !Number.isFinite(autoCtx.available) || !inner || !inner.length) return 1;
  let repMinSum = 0;
  for (let i = 0; i < inner.length; i++) {
    const ms = trackDefiniteMinSize(inner[i], autoCtx);
    if (ms == null) return 1;
    repMinSum += ms;
  }
  const gap = Number.isFinite(autoCtx.gap) && autoCtx.gap > 0 ? autoCtx.gap : 0;
  const denom = repMinSum + gap * inner.length;
  if (!(denom > 0)) return 1;
  const fixedSum = Number.isFinite(autoCtx.fixedSum) && autoCtx.fixedSum > 0 ? autoCtx.fixedSum : 0;
  const fixedCount = Number.isFinite(autoCtx.fixedCount) && autoCtx.fixedCount > 0 ? Math.trunc(autoCtx.fixedCount) : 0;
  // total = fixedSum + N*repMinSum + gap*(fixedCount + N*innerCount - 1) <= available
  const rhs = autoCtx.available - fixedSum - gap * (fixedCount - 1);
  const count = Math.floor(rhs / denom);
  if (!Number.isFinite(count)) return 1;
  return Math.max(1, Math.min(count, GRID_MAX_TRACKS));
}

function autoRepeatFixedBase(autoCtx, tokenTexts, depth, budget) {
  let fixedSum = 0;
  let fixedCount = 0;
  for (let i = 0; i < tokenTexts.length; i++) {
    const token = tokenTexts[i];
    if (isAutoRepeatTokenText(token)) continue;
    const parsed = parseTrackToken(token, depth, budget, null);
    for (let j = 0; j < parsed.length; j++) {
      fixedCount += 1;
      const ms = trackDefiniteMinSize(parsed[j], autoCtx);
      if (ms != null) fixedSum += ms;
    }
  }
  return { fixedSum, fixedCount };
}

function parseTrackToken(token, depth = 0, budget = null, autoCtx = null) {
  if (depth > GRID_MAX_TRACK_PARSE_DEPTH) return [AUTO_TRACK];
  const text = String(token == null ? '' : token).trim();
  const lower = text.toLowerCase();
  if (!text) return [];
  if (lower.startsWith('[')) return [];
  if (lower === 'none' || lower === 'subgrid' || lower === 'initial') return [];
  const repMatch = /^repeat\(([\s\S]+)\)$/.exec(lower);
  if (repMatch) {
    const parts = splitTopLevelComma(repMatch[1]);
    if (parts.length < 2) return [];
    const countText = parts[0].trim();
    const isAutoRepeat = countText === 'auto-fill' || countText === 'auto-fit';
    let count;
    if (isAutoRepeat) {
      count = 1;
    } else {
      count = Math.trunc(Number(countText));
      if (!Number.isFinite(count) || count <= 0) return [];
      count = Math.min(count, GRID_MAX_TRACKS);
    }
    const inner = parseTrackList(parts.slice(1).join(',').trim(), depth + 1, budget, null);
    if (!inner.length) return [];
    if (isAutoRepeat) count = computeAutoRepeatCount(inner, autoCtx);
    const reps = Math.min(count, Math.max(1, Math.floor(GRID_MAX_TRACKS / inner.length)));
    const out = [];
    for (let r = 0; r < reps; r++) {
      for (let i = 0; i < inner.length; i++) out.push(inner[i]);
      if (out.length >= GRID_MAX_TRACKS) break;
    }
    return out;
  }
  const minmaxMatch = /^minmax\(([\s\S]+)\)$/.exec(lower);
  if (minmaxMatch) {
    const parts = splitTopLevelComma(minmaxMatch[1]);
    if (parts.length < 2) return [AUTO_TRACK];
    const minSpec = parseSingleTrackSpec(parts[0], true);
    const maxSpec = parseSingleTrackSpec(parts[1], false);
    return [{ min: minSpec, max: maxSpec }];
  }
  const fitMatch = /^fit-content\(([\s\S]+)\)$/.exec(lower);
  if (fitMatch) {
    const maxSpec = parseSingleTrackSpec(fitMatch[1], false);
    return [{ min: { type: 'auto' }, max: maxSpec }];
  }
  if (lower.includes('(')) return [AUTO_TRACK];
  const fr = /^(\d*\.?\d+)fr$/.exec(lower);
  if (fr) {
    const v = Number(fr[1]);
    if (!Number.isFinite(v) || v < 0) return [AUTO_TRACK];
    return [{ min: { type: 'auto' }, max: { type: 'fr', v } }];
  }
  const spec = parseSingleTrackSpec(lower, false);
  return [{ min: spec, max: spec }];
}

function parseTrackList(value, depth = 0, budget = null, autoCtx = null) {
  if (depth > GRID_MAX_TRACK_PARSE_DEPTH) return [];
  if (!budget) budget = { left: GRID_MAX_TRACK_PARSE_VISITS };
  const out = [];
  if (value == null) return out;
  if (Array.isArray(value)) {
    const len = Math.min(value.length, GRID_MAX_TRACKS);
    // M844: for a flat sibling array the auto-repeat budget sees every
    // non-repeated sibling (fixed sum/count), matching the string path.
    // Only string elements are probed (bounded text checks, never
    // String() on nested arrays) and only when a flat element could be
    // an auto-repeat; deeply nested track arrays keep the legacy
    // budget-bounded traversal untouched.
    let arrayCtx = autoCtx;
    if (autoCtx && !autoCtx._arrayFixedComputed && value.length > 1) {
      let hasAutoRepeatSibling = false;
      for (let i = 0; i < value.length; i++) {
        const el = value[i];
        if (typeof el === 'string' && isAutoRepeatTokenText(el)) { hasAutoRepeatSibling = true; break; }
      }
      if (hasAutoRepeatSibling) {
        const siblingTexts = [];
        for (let i = 0; i < value.length; i++) {
          const el = value[i];
          siblingTexts.push(typeof el === 'string' ? el : '');
        }
        const base = autoRepeatFixedBase(autoCtx, siblingTexts, depth, budget);
        arrayCtx = {
          env: autoCtx.env, S: autoCtx.S, available: autoCtx.available, gap: autoCtx.gap,
          fixedSum: base.fixedSum, fixedCount: base.fixedCount, _arrayFixedComputed: true,
        };
      }
    }
    for (let i = 0; i < len && out.length < GRID_MAX_TRACKS; i++) {
      if (budget.left <= 0) break;
      budget.left -= 1;
      const part = parseTrackList(value[i], depth + 1, budget, arrayCtx);
      for (let j = 0; j < part.length && out.length < GRID_MAX_TRACKS; j++) out.push(part[j]);
    }
    return out;
  }
  if (typeof value === 'object') {
    if (value.min && value.max) out.push(value);
    return out;
  }
  const text = String(value).trim();
  if (!text || text.toLowerCase() === 'none') return out;
  const tokens = splitTopLevelTokens(text);
  // M844: sibling fixed-size accounting for repeat(auto-fill|auto-fit)
  // (CSS Grid §7.2.2 counts every track on the axis). Only computed when
  // the axis may contain an auto-repeat and a definite available size +
  // gap context was supplied by buildGridPlan / layoutGrid.
  let derivedCtx = autoCtx;
  if (autoCtx && tokens.length > 1 && tokens.some((t) => isAutoRepeatTokenText(t))) {
    const base = autoRepeatFixedBase(autoCtx, tokens, depth, budget);
    derivedCtx = {
      env: autoCtx.env, S: autoCtx.S, available: autoCtx.available, gap: autoCtx.gap,
      fixedSum: base.fixedSum, fixedCount: base.fixedCount,
    };
  }
  for (let i = 0; i < tokens.length && out.length < GRID_MAX_TRACKS; i++) {
    if (budget.left <= 0) break;
    budget.left -= 1;
    const parsed = parseTrackToken(tokens[i], depth, budget, derivedCtx);
    for (let j = 0; j < parsed.length && out.length < GRID_MAX_TRACKS; j++) out.push(parsed[j]);
  }
  return out;
}

function trackSpecIsFixed(spec) {
  if (!spec) return false;
  return spec.type === 'px' || spec.type === 'pct' || spec.type === 'em' || spec.type === 'rem' || spec.type === 'vw' || spec.type === 'vh';
}

function resolveTrackSpec(spec, available, env, S) {
  if (!spec) return null;
  switch (spec.type) {
    case 'px': return spec.v;
    case 'pct': return available == null ? null : (available * spec.v) / 100;
    case 'em': return spec.v * (S && Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16);
    case 'rem': return spec.v * (Number.isFinite(env.rootFontSize) && env.rootFontSize > 0 ? env.rootFontSize : 16);
    case 'vw': return env.viewport ? (env.viewport.width * spec.v) / 100 : null;
    case 'vh': return env.viewport ? (env.viewport.height * spec.v) / 100 : null;
    default: return null;
  }
}

function resolveCssLength(value, percentBase, env, S) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object') {
    const raw = value.value !== undefined ? value.value : value.v;
    const unit = value.unit !== undefined ? value.unit : (value.u !== undefined ? value.u : 'px');
    return resolveCssLength(`${raw}${unit}`, percentBase, env, S);
  }
  const t = String(value).trim().toLowerCase();
  if (!t || t === 'auto' || t === 'normal') return null;
  const m = TRACK_LEN_RE.exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] || 'px';
  if (unit === 'px') return n;
  if (unit === '%') return percentBase == null ? null : (percentBase * n) / 100;
  if (unit === 'em') return n * (S && Number.isFinite(S.fontSize) && S.fontSize > 0 ? S.fontSize : 16);
  if (unit === 'rem') return n * (Number.isFinite(env.rootFontSize) && env.rootFontSize > 0 ? env.rootFontSize : 16);
  if (unit === 'vw') return env.viewport ? (env.viewport.width * n) / 100 : null;
  if (unit === 'vh') return env.viewport ? (env.viewport.height * n) / 100 : null;
  return null;
}

function readGridTemplates(gs) {
  let colsRaw = pickGs(gs, ['gridTemplateColumns', 'grid-template-columns']);
  let rowsRaw = pickGs(gs, ['gridTemplateRows', 'grid-template-rows']);
  const shorthand = pickGs(gs, ['gridTemplate', 'grid-template']);
  if (typeof shorthand === 'string' && shorthand.includes('/')) {
    const parts = shorthand.split('/');
    if (colsRaw === undefined) colsRaw = parts.slice(1).join('/');
    if (rowsRaw === undefined) rowsRaw = parts[0];
  }
  return { colsRaw, rowsRaw };
}

function readGaps(env, S, gs, contentW, definiteContentH) {
  const gapRaw = pickGs(gs, ['gap', 'gridGap', 'grid-gap']);
  let gapRowRaw = pickGs(gs, ['rowGap', 'row-gap', 'gridRowGap', 'grid-row-gap']);
  let gapColRaw = pickGs(gs, ['columnGap', 'column-gap', 'gridColumnGap', 'grid-column-gap']);
  if (typeof gapRaw === 'number') {
    if (gapRowRaw === undefined) gapRowRaw = gapRaw;
    if (gapColRaw === undefined) gapColRaw = gapRaw;
  } else if (typeof gapRaw === 'string') {
    const parts = gapRaw.trim().split(/\s+/);
    if (parts.length >= 2) {
      if (gapRowRaw === undefined) gapRowRaw = parts[0];
      if (gapColRaw === undefined) gapColRaw = parts[1];
    } else if (parts.length === 1) {
      if (gapRowRaw === undefined) gapRowRaw = parts[0];
      if (gapColRaw === undefined) gapColRaw = parts[0];
    }
  }
  let col = gapColRaw !== undefined ? resolveCssLength(gapColRaw, contentW, env, S) : null;
  let row = gapRowRaw !== undefined ? resolveCssLength(gapRowRaw, definiteContentH, env, S) : null;
  if (col == null) col = finiteOr(S.gapX, 0);
  if (row == null) row = finiteOr(S.gapY, 0);
  col = Number.isFinite(col) && col > 0 ? col : 0;
  row = Number.isFinite(row) && row > 0 ? row : 0;
  return { columnGap: col, rowGap: row };
}

function normalizeAlign(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number') {
    if (value === ALIGN.STRETCH || value === ALIGN.NORMAL) return 'stretch';
    if (value === ALIGN.CENTER) return 'center';
    if (value === ALIGN.FLEX_END || value === ALIGN.END) return 'end';
    if (value === ALIGN.FLEX_START || value === ALIGN.START || value === ALIGN.BASELINE) return 'start';
    return fallback;
  }
  const t = String(value).trim().toLowerCase();
  if (!t || t === 'auto') return fallback;
  if (t === 'stretch' || t === 'normal') return 'stretch';
  if (t === 'center') return 'center';
  if (t === 'end' || t === 'right' || t === 'flex-end' || t === 'self-end') return 'end';
  if (t === 'start' || t === 'left' || t === 'flex-start' || t === 'self-start' || t === 'baseline') return 'start';
  return fallback;
}

function alignContentStretches(value) {
  if (value == null) return true;
  if (typeof value === 'number') return value === ALIGN.STRETCH || value === ALIGN.NORMAL;
  const t = String(value).trim().toLowerCase();
  return !t || t === 'normal' || t === 'stretch';
}

function parseAutoFlow(value) {
  if (value == null) return { mode: 'row', dense: false };
  const tokens = Array.isArray(value)
    ? value.map((t) => String(t).trim().toLowerCase())
    : String(value).trim().toLowerCase().split(/\s+/);
  let mode = 'row';
  let dense = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'column') mode = 'column';
    else if (t === 'row') mode = 'row';
    else if (t === 'dense') dense = true;
  }
  return { mode, dense };
}

function parseGridLinePart(p) {
  if (p == null) return { kind: 'auto' };
  if (typeof p === 'number') {
    const v = Math.trunc(p);
    if (!Number.isFinite(v) || v === 0) return { kind: 'auto' };
    return { kind: 'line', raw: v };
  }
  if (typeof p === 'object') {
    if (p.span != null) {
      const s = Math.trunc(Number(p.span));
      return { kind: 'span', n: Number.isFinite(s) && s > 0 ? Math.min(s, GRID_MAX_TRACKS) : 1 };
    }
    const raw = p.line != null ? p.line : (p.start != null ? p.start : p.value);
    const v = Math.trunc(Number(raw));
    if (!Number.isFinite(v) || v === 0) return { kind: 'auto' };
    return { kind: 'line', raw: v };
  }
  const t = String(p).trim().toLowerCase();
  if (!t || t === 'auto' || t === 'initial') return { kind: 'auto' };
  const sm = /^span(?:\s+(\d+))?$/.exec(t);
  if (sm) {
    const n = sm[1] === undefined ? 1 : parseInt(sm[1], 10);
    return { kind: 'span', n: Number.isFinite(n) && n > 0 ? Math.min(n, GRID_MAX_TRACKS) : 1 };
  }
  if (/^-?\d+$/.test(t)) {
    const v = Math.trunc(Number(t));
    if (!Number.isFinite(v) || v === 0) return { kind: 'auto' };
    return { kind: 'line', raw: v };
  }
  return { kind: 'auto' };
}

function parseGridAxisPlacement(raw, explicitCount) {
  const toLine = (part) => (part.raw < 0 ? explicitCount + 2 + part.raw : part.raw);
  let parts;
  if (Array.isArray(raw)) parts = raw.slice(0, 2);
  else if (typeof raw === 'string') parts = raw.split('/').slice(0, 2);
  else parts = [raw];
  if (!parts.length) return { start: null, span: 1 };
  const a = parseGridLinePart(parts[0]);
  if (parts.length === 1) {
    if (a.kind === 'line') return { start: toLine(a), span: 1 };
    if (a.kind === 'span') return { start: null, span: a.n };
    return { start: null, span: 1 };
  }
  const b = parseGridLinePart(parts[1]);
  // CSS Grid §8.3.1 grid placement conflict handling.
  if (a.kind === 'line' && b.kind === 'line') {
    let l1 = toLine(a);
    let l2 = toLine(b);
    if (l1 > l2) {
      const t = l1;
      l1 = l2;
      l2 = t;
    }
    if (l1 === l2) return { start: l1, span: 1 };
    return { start: l1, span: Math.min(l2 - l1, GRID_MAX_TRACKS) };
  }
  if (a.kind === 'line' && b.kind === 'span') return { start: toLine(a), span: b.n };
  if (a.kind === 'line') return { start: toLine(a), span: 1 };
  if (a.kind === 'span' && b.kind === 'line') {
    return { start: toLine(b) - a.n, span: a.n };
  }
  if (a.kind === 'span') return { start: null, span: a.n };
  if (b.kind === 'line') return { start: toLine(b) - 1, span: 1 };
  if (b.kind === 'span') return { start: null, span: b.n };
  return { start: null, span: 1 };
}

function readAxisPlacement(igs, axis, explicitCount) {
  if (!igs || typeof igs !== 'object') return { start: null, span: 1 };
  let raw;
  if (axis === 'column') raw = pickGs(igs, ['gridColumn', 'grid-column']);
  else raw = pickGs(igs, ['gridRow', 'grid-row']);
  if (raw === undefined) {
    const startNames = axis === 'column' ? ['gridColumnStart', 'grid-column-start'] : ['gridRowStart', 'grid-row-start'];
    const endNames = axis === 'column' ? ['gridColumnEnd', 'grid-column-end'] : ['gridRowEnd', 'grid-row-end'];
    const st = pickGs(igs, startNames);
    const en = pickGs(igs, endNames);
    if (st !== undefined || en !== undefined) {
      raw = [st === undefined ? 'auto' : st, en === undefined ? 'auto' : en];
    }
  }
  return parseGridAxisPlacement(raw, explicitCount);
}

function computeGridPlacement(inputs, explicitCols, explicitRows, flowMode, dense) {
  const n = inputs.length;
  const isRowFlow = flowMode !== 'column';

  // CSS Grid §8.5 step 3 (bounds part): explicit tracks + leading/trailing implicit tracks from
  // definite lines, capped so explicit + implicit never exceeds GRID_MAX_TRACKS per axis.
  const axisBounds = (getStart, getSpan, explicitCount) => {
    let minLine = 1;
    let maxLine = explicitCount + 1;
    for (let i = 0; i < n; i++) {
      const s = getStart(inputs[i]);
      if (s == null) continue;
      const sp = Math.max(1, Math.min(getSpan(inputs[i]), GRID_MAX_TRACKS));
      if (s < minLine) minLine = s;
      if (s + sp > maxLine) maxLine = s + sp;
    }
    const budget = Math.max(0, GRID_MAX_TRACKS - explicitCount);
    const desiredLead = Math.max(0, 1 - minLine);
    const desiredTrail = Math.max(0, maxLine - (explicitCount + 1));
    const lead = Math.min(desiredLead, budget);
    const trail = Math.min(desiredTrail, budget - lead);
    const base = 1 - lead;
    const defMax = explicitCount + 1 + trail;
    return { base, defMax, limit: base + GRID_MAX_TRACKS, lead };
  };
  const colBounds = axisBounds((it) => it.colStart, (it) => it.colSpan, explicitCols);
  const rowBounds = axisBounds((it) => it.rowStart, (it) => it.rowSpan, explicitRows);

  const clampAxis = (start, span, bounds) => {
    const spIn = Math.max(1, Math.min(Math.trunc(span), GRID_MAX_TRACKS));
    if (start == null) return { start: null, span: spIn };
    let s = start;
    if (s < bounds.base) s = bounds.base;
    if (s > bounds.defMax - 1) s = bounds.defMax - 1;
    if (s < bounds.base) s = bounds.base;
    let sp = spIn;
    const maxSpan = bounds.limit - s;
    if (sp > maxSpan) sp = Math.max(1, maxSpan);
    return { start: s, span: sp };
  };

  // Map to generic flow axes: F = flow axis (row for row flow, column for column flow),
  // X = cross axis. Everything below follows §8.5 with rows/columns swapped for column flow.
  const items = new Array(n);
  for (let i = 0; i < n; i++) {
    const it = inputs[i];
    const col = clampAxis(it.colStart, it.colSpan, colBounds);
    const row = clampAxis(it.rowStart, it.rowSpan, rowBounds);
    items[i] = isRowFlow
      ? { fStart: row.start, fSpan: row.span, xStart: col.start, xSpan: col.span }
      : { fStart: col.start, fSpan: col.span, xStart: row.start, xSpan: row.span };
  }

  const fBounds = isRowFlow ? rowBounds : colBounds;
  const xBounds = isRowFlow ? colBounds : rowBounds;
  const fMin = fBounds.base;
  const xMin = xBounds.base;
  let fMax = fBounds.defMax;
  let xMax = xBounds.defMax;
  const fLimit = fMin + GRID_MAX_TRACKS;
  const xLimit = xMin + GRID_MAX_TRACKS;

  // Bounded occupancy bitmap indexed by (flow track, cross track) offsets from grid base lines.
  const occupied = new Map();
  const freeArea = (fLine, xLine, fSpan, xSpan) => {
    const fi0 = fLine - fMin;
    const xi0 = xLine - xMin;
    if (fi0 < 0 || xi0 < 0 || fi0 + fSpan > GRID_MAX_TRACKS || xi0 + xSpan > GRID_MAX_TRACKS) return false;
    for (let fi = fi0; fi < fi0 + fSpan; fi++) {
      const arr = occupied.get(fi);
      if (!arr) continue;
      for (let xi = xi0; xi < xi0 + xSpan; xi++) if (arr[xi]) return false;
    }
    return true;
  };
  const occupy = (fLine, xLine, fSpan, xSpan) => {
    const fi0 = fLine - fMin;
    const xi0 = xLine - xMin;
    for (let fi = fi0; fi < fi0 + fSpan; fi++) {
      if (fi < 0 || fi >= GRID_MAX_TRACKS) continue;
      let arr = occupied.get(fi);
      if (!arr) {
        arr = new Uint8Array(GRID_MAX_TRACKS);
        occupied.set(fi, arr);
      }
      for (let xi = xi0; xi < xi0 + xSpan; xi++) if (xi >= 0 && xi < GRID_MAX_TRACKS) arr[xi] = 1;
    }
  };

  const placedF = new Array(n).fill(fMin);
  const placedX = new Array(n).fill(xMin);
  const place = (i, fLine, xLine) => {
    const it = items[i];
    placedF[i] = fLine;
    placedX[i] = xLine;
    occupy(fLine, xLine, it.fSpan, it.xSpan);
    if (fLine + it.fSpan > fMax) fMax = fLine + it.fSpan;
    if (xLine + it.xSpan > xMax) xMax = xLine + it.xSpan;
  };

  // Step 1: items with definite positions in both axes.
  for (let i = 0; i < n; i++) {
    const it = items[i];
    if (it.fStart != null && it.xStart != null) place(i, it.fStart, it.xStart);
  }

  // Step 2: items locked to a flow-axis line (definite F, auto X), scanning along X.
  const crossCursor = new Map();
  for (let i = 0; i < n; i++) {
    const it = items[i];
    if (it.fStart == null || it.xStart != null) continue;
    const f = it.fStart;
    let startX = xMin;
    if (!dense) {
      const prev = crossCursor.get(f);
      if (prev != null && prev > startX) startX = prev;
    }
    let foundX = null;
    const maxStartX = xLimit - it.xSpan;
    if (maxStartX >= startX) {
      for (let x = startX; x <= maxStartX; x++) {
        if (freeArea(f, x, it.fSpan, it.xSpan)) { foundX = x; break; }
      }
    }
    if (foundX == null) foundX = Math.max(xMin, maxStartX);
    place(i, f, foundX);
    if (!dense) crossCursor.set(f, foundX + it.xSpan);
  }

  // Step 3: expand the cross axis for the largest auto-positioned span.
  let maxAutoXSpan = 0;
  for (let i = 0; i < n; i++) {
    if (items[i].xStart == null && items[i].xSpan > maxAutoXSpan) maxAutoXSpan = items[i].xSpan;
  }
  if (maxAutoXSpan > 0 && xMin + maxAutoXSpan > xMax) {
    xMax = Math.min(xLimit, xMin + maxAutoXSpan);
  }

  // Step 4: remaining items in source order with the auto-placement cursor.
  let cursorF = fMin;
  let cursorX = xMin;
  for (let i = 0; i < n; i++) {
    const it = items[i];
    if (it.fStart != null) continue;
    if (it.xStart != null) {
      const x = it.xStart;
      if (!dense) {
        const prevX = cursorX;
        cursorX = x;
        if (cursorX < prevX) cursorF += 1;
      }
      const startF = dense ? fMin : Math.max(fMin, cursorF);
      let foundF = null;
      const maxStartF = fLimit - it.fSpan;
      if (maxStartF >= startF) {
        for (let f = startF; f <= maxStartF; f++) {
          if (freeArea(f, x, it.fSpan, it.xSpan)) { foundF = f; break; }
        }
      }
      if (foundF == null) foundF = Math.max(fMin, maxStartF);
      place(i, foundF, x);
      if (!dense) cursorF = foundF;
    } else {
      const maxStartF = fLimit - it.fSpan;
      const maxStartX = xMax - it.xSpan;
      const startF = dense ? fMin : Math.max(fMin, cursorF);
      const startX = dense ? xMin : Math.max(xMin, cursorX);
      let found = null;
      if (startF <= maxStartF && maxStartX >= xMin) {
        for (let f = startF; f <= maxStartF && !found; f++) {
          const fromX = f === startF ? Math.max(xMin, startX) : xMin;
          for (let x = fromX; x <= maxStartX; x++) {
            if (freeArea(f, x, it.fSpan, it.xSpan)) { found = { f, x }; break; }
          }
        }
      }
      if (!found) {
        found = { f: Math.max(fMin, maxStartF), x: Math.max(xMin, maxStartX) };
      }
      place(i, found.f, found.x);
      if (!dense) {
        cursorF = found.f;
        cursorX = found.x;
      }
    }
  }

  const colBase = colBounds.base;
  const rowBase = rowBounds.base;
  const cells = new Array(n);
  for (let i = 0; i < n; i++) {
    const it = items[i];
    const f = placedF[i];
    const x = placedX[i];
    if (isRowFlow) {
      cells[i] = { row: f - rowBase + 1, col: x - colBase + 1, rowSpan: it.fSpan, colSpan: it.xSpan };
    } else {
      cells[i] = { row: x - rowBase + 1, col: f - colBase + 1, rowSpan: it.xSpan, colSpan: it.fSpan };
    }
  }
  const colMaxLine = isRowFlow ? xMax : fMax;
  const rowMaxLine = isRowFlow ? fMax : xMax;
  const colCount = Math.max(0, colMaxLine - colBase);
  const rowCount = Math.max(0, rowMaxLine - rowBase);
  if (n === 0) {
    return { colCount: explicitCols, rowCount: explicitRows, leadCols: colBounds.lead, leadRows: rowBounds.lead, cells };
  }
  return { colCount, rowCount, leadCols: colBounds.lead, leadRows: rowBounds.lead, cells };
}

function buildGridPlan(env, node, S, gs, frame, autoRepeatCtx = null) {
  const items = [];
  const kids = getFlowChildren(env, node);
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    if (isTextNode(kid)) {
      const text = getNodeText(kid);
      if (text === '') continue;
      const tS = textStyleSnapshot(env, kid, S);
      if (isWhitespaceOnlyText(text) && !isPreservingWhiteSpace(tS.whiteSpace)) continue;
      items.push({ kind: 'text', node: kid, S: tS, igs: null });
      continue;
    }
    const kS = getSnapshot(env, env.getStyle(kid));
    if (kS.display === DISPLAY.NONE) continue;
    if (kS.position === POSITION.ABSOLUTE || kS.position === POSITION.FIXED) {
      if (frame) registerOutOfFlow(env, frame, kid, kS);
      continue;
    }
    items.push({ kind: 'element', node: kid, S: kS, igs: getGridStyleFor(env, kid) });
  }
  const tpl = readGridTemplates(gs);
  // M844: auto-repeat expansion needs the container's definite available
  // size + axis gap. layoutGrid passes { colAvailable, rowAvailable,
  // columnGap, rowGap } from its own content box; intrinsic sizing passes
  // { colAvailable: cbW } so a definite containing block still expands,
  // otherwise the legacy single repetition is kept.
  const colAutoCtx = autoRepeatCtx && Number.isFinite(autoRepeatCtx.colAvailable)
    ? { env, S, available: autoRepeatCtx.colAvailable, gap: autoRepeatCtx.columnGap }
    : null;
  const rowAutoCtx = autoRepeatCtx && Number.isFinite(autoRepeatCtx.rowAvailable)
    ? { env, S, available: autoRepeatCtx.rowAvailable, gap: autoRepeatCtx.rowGap }
    : null;
  const colTemplate = parseTrackList(tpl.colsRaw, 0, null, colAutoCtx);
  const rowTemplate = parseTrackList(tpl.rowsRaw, 0, null, rowAutoCtx);
  const explicitCols = colTemplate.length;
  const explicitRows = rowTemplate.length;
  const autoColList = parseTrackList(pickGs(gs, ['gridAutoColumns', 'grid-auto-columns']));
  const autoRowList = parseTrackList(pickGs(gs, ['gridAutoRows', 'grid-auto-rows']));
  const placementInputs = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const igs = items[i].igs;
    if (!igs) {
      placementInputs[i] = { colStart: null, colSpan: 1, rowStart: null, rowSpan: 1 };
    } else {
      const cp = readAxisPlacement(igs, 'column', explicitCols);
      const rp = readAxisPlacement(igs, 'row', explicitRows);
      placementInputs[i] = { colStart: cp.start, colSpan: cp.span, rowStart: rp.start, rowSpan: rp.span };
    }
  }
  const flow = parseAutoFlow(pickGs(gs, ['gridAutoFlow', 'grid-auto-flow', 'autoFlow']));
  const placement = computeGridPlacement(placementInputs, explicitCols, explicitRows, flow.mode, flow.dense);
  const colTracks = buildGridTracks(placement.colCount, explicitCols, placement.leadCols, colTemplate, autoColList);
  const rowTracks = buildGridTracks(placement.rowCount, explicitRows, placement.leadRows, rowTemplate, autoRowList);
  return {
    items,
    cells: placement.cells,
    colCount: placement.colCount,
    rowCount: placement.rowCount,
    colTracks,
    rowTracks,
  };
}

// 隐式轨道循环取值：尾随轨道从显式网格向后正向循环；前导轨道从显式网格向前倒数循环
// （最近显式网格的前导轨道取列表最后一项）。
function buildGridTracks(count, explicitCount, leadCount, template, autoList) {
  const tracks = new Array(count);
  const n = autoList.length;
  for (let i = 0; i < count; i++) {
    if (i < leadCount) {
      const dist = leadCount - i;
      tracks[i] = n ? autoList[(n - (dist % n)) % n] : AUTO_TRACK;
    } else if (i < leadCount + explicitCount) {
      tracks[i] = template[i - leadCount];
    } else {
      const t = i - leadCount - explicitCount;
      tracks[i] = n ? autoList[t % n] : AUTO_TRACK;
    }
  }
  return tracks;
}

function sizeTracks(tracks, available, contribs, gap, allowStretch, env, S) {
  const n = tracks.length;
  const sizes = new Array(n).fill(0);
  const limits = new Array(n).fill(Infinity);
  const flexVals = new Array(n).fill(0);
  const minKind = new Array(n);
  const maxKind = new Array(n);
  const indefinite = available == null;
  const totalGap = gap * Math.max(0, n - 1);
  for (let i = 0; i < n; i++) {
    const tr = tracks[i];
    let minSpec = tr.min;
    let maxSpec = tr.max;
    if (indefinite) {
      if (minSpec.type === 'pct') minSpec = { type: 'auto' };
      if (maxSpec.type === 'pct') maxSpec = { type: 'auto' };
    }
    if (trackSpecIsFixed(minSpec)) {
      const v = resolveTrackSpec(minSpec, available, env, S);
      sizes[i] = v != null && v > 0 ? v : 0;
      minKind[i] = 'fixed';
    } else if (minSpec.type === 'max-content') {
      minKind[i] = 'max';
    } else if (minSpec.type === 'min-content') {
      minKind[i] = 'min';
    } else {
      minKind[i] = 'auto';
    }
    if (maxSpec.type === 'fr') {
      maxKind[i] = 'flex';
      flexVals[i] = Math.max(0, maxSpec.v);
    } else if (trackSpecIsFixed(maxSpec)) {
      const v = resolveTrackSpec(maxSpec, available, env, S);
      limits[i] = v == null ? Infinity : Math.max(0, v);
      maxKind[i] = 'fixed';
    } else if (maxSpec.type === 'max-content') {
      maxKind[i] = 'max';
    } else if (maxSpec.type === 'min-content') {
      maxKind[i] = 'min';
    } else {
      maxKind[i] = 'auto';
    }
  }

  const single = [];
  const multi = [];
  for (let i = 0; i < contribs.length; i++) {
    const c = contribs[i];
    if (c.span <= 1) single.push(c);
    else multi.push(c);
  }
  multi.sort((a, b) => a.span - b.span);

  for (let k = 0; k < single.length; k++) {
    const c = single[k];
    const i = c.start;
    if (i == null || i < 0 || i >= n) continue;
    if (minKind[i] === 'auto' || minKind[i] === 'min') {
      if (c.minC > sizes[i]) sizes[i] = c.minC;
    } else if (minKind[i] === 'max') {
      if (c.maxC > sizes[i]) sizes[i] = c.maxC;
    }
  }
  const spanIndices = (c) => {
    const idx = [];
    for (let j = c.start; j < c.start + c.span && j < n; j++) idx.push(j);
    return idx;
  };
  const addSpan = (idx, eligible, target, arr) => {
    if (!idx.length) return;
    let used = gap * Math.max(0, idx.length - 1);
    for (let k = 0; k < idx.length; k++) used += arr[idx[k]];
    if (target <= used + LAYOUT_EPS) return;
    const elig = idx.filter(eligible);
    if (!elig.length) return;
    const share = (target - used) / elig.length;
    for (let k = 0; k < elig.length; k++) arr[elig[k]] += share;
  };
  for (let k = 0; k < multi.length; k++) {
    const c = multi[k];
    const idx = spanIndices(c);
    if (!idx.length) continue;
    addSpan(idx, (i) => minKind[i] === 'auto' || minKind[i] === 'min', c.minC, sizes);
    addSpan(idx, (i) => minKind[i] === 'max', c.maxC, sizes);
  }
  for (let i = 0; i < n; i++) {
    if (maxKind[i] === 'fixed' && limits[i] < sizes[i]) limits[i] = sizes[i];
  }

  for (let i = 0; i < n; i++) {
    if (maxKind[i] !== 'fixed') limits[i] = sizes[i];
  }
  for (let k = 0; k < single.length; k++) {
    const c = single[k];
    const i = c.start;
    if (i == null || i < 0 || i >= n) continue;
    if (maxKind[i] === 'auto' || maxKind[i] === 'max' || maxKind[i] === 'flex') {
      if (c.maxC > limits[i]) limits[i] = c.maxC;
    } else if (maxKind[i] === 'min') {
      if (c.minC > limits[i]) limits[i] = c.minC;
    }
  }
  for (let k = 0; k < multi.length; k++) {
    const c = multi[k];
    const idx = spanIndices(c);
    if (!idx.length) continue;
    addSpan(idx, (i) => maxKind[i] === 'auto' || maxKind[i] === 'max' || maxKind[i] === 'flex', c.maxC, limits);
    addSpan(idx, (i) => maxKind[i] === 'min', c.minC, limits);
  }
  for (let i = 0; i < n; i++) {
    if (limits[i] < sizes[i]) limits[i] = sizes[i];
  }

  if (available != null) {
    let baseSum = totalGap;
    for (let i = 0; i < n; i++) baseSum += sizes[i];
    const free = available - baseSum;
    if (free > LAYOUT_EPS) {
      let active = [];
      for (let i = 0; i < n; i++) {
        if (maxKind[i] !== 'flex' && limits[i] > sizes[i] + LAYOUT_EPS) active.push(i);
      }
      let remaining = free;
      let guard = 0;
      while (remaining > LAYOUT_EPS && active.length && guard < 10000) {
        guard += 1;
        const share = remaining / active.length;
        let consumed = 0;
        const next = [];
        for (let k = 0; k < active.length; k++) {
          const i = active[k];
          const room = limits[i] - sizes[i];
          const add = Math.min(room, share);
          if (add > 0) {
            sizes[i] += add;
            consumed += add;
          }
          if (limits[i] - sizes[i] > LAYOUT_EPS) next.push(i);
        }
        remaining -= consumed;
        active = next;
        if (consumed <= 1e-12) break;
      }
    }
  }

  let hasFlex = false;
  for (let i = 0; i < n; i++) if (maxKind[i] === 'flex') hasFlex = true;
  if (hasFlex && available != null) {
    let nonFlexSum = totalGap;
    const active = [];
    for (let i = 0; i < n; i++) {
      if (maxKind[i] === 'flex') active.push(i);
      else nonFlexSum += sizes[i];
    }
    let budget = available - nonFlexSum;
    const flexFinal = new Array(n).fill(0);
    let guard = 0;
    while (active.length && guard < 10000) {
      guard += 1;
      let sumFr = 0;
      for (let k = 0; k < active.length; k++) sumFr += flexVals[active[k]];
      if (sumFr <= 0) {
        for (let k = 0; k < active.length; k++) flexFinal[active[k]] = sizes[active[k]];
        active.length = 0;
        break;
      }
      let froze = false;
      const next = [];
      const frozenNow = [];
      for (let k = 0; k < active.length; k++) {
        const i = active[k];
        const target = (budget * flexVals[i]) / sumFr;
        if (target < sizes[i] - LAYOUT_EPS) {
          frozenNow.push(i);
          froze = true;
        } else {
          flexFinal[i] = target;
          next.push(i);
        }
      }
      if (!froze) {
        active.length = 0;
        break;
      }
      for (let k = 0; k < frozenNow.length; k++) {
        const i = frozenNow[k];
        flexFinal[i] = sizes[i];
        budget -= sizes[i];
      }
      active.length = 0;
      for (let k = 0; k < next.length; k++) active.push(next[k]);
    }
    for (let i = 0; i < n; i++) {
      if (maxKind[i] !== 'flex') continue;
      sizes[i] = Math.max(0, flexFinal[i]);
    }
  }

  if (available == null) {
    for (let i = 0; i < n; i++) {
      if (limits[i] !== Infinity && limits[i] > sizes[i]) sizes[i] = limits[i];
    }
  }

  if (available != null && allowStretch) {
    let used = totalGap;
    for (let i = 0; i < n; i++) used += sizes[i];
    const free = available - used;
    if (free > LAYOUT_EPS) {
      const elig = [];
      for (let i = 0; i < n; i++) if (maxKind[i] === 'auto') elig.push(i);
      if (elig.length) {
        const share = free / elig.length;
        for (let k = 0; k < elig.length; k++) sizes[elig[k]] += share;
      }
    }
  }
  return sizes;
}

function gridIntrinsicContentW(env, node, S, gs, cbW, mode) {
  let byNode = env.gridIntrinsicCache.get(node);
  if (!byNode) {
    byNode = new Map();
    env.gridIntrinsicCache.set(node, byNode);
  }
  const key = (cbW == null ? 'n' : String(cbW)) + '|' + mode;
  if (byNode.has(key)) return byNode.get(key);
  const out = gridIntrinsicContentWCore(env, node, S, gs, cbW, mode);
  byNode.set(key, out);
  return out;
}

function gridIntrinsicContentWCore(env, node, S, gs, cbW, mode) {
  const intrinsicGaps = readGaps(env, S, gs, Number.isFinite(cbW) ? cbW : null, null);
  // M844: even during intrinsic sizing a definite containing block width
  // expands auto-repeat (CSS Grid §7.2.2 against the available size);
  // with an indefinite cbW the legacy single repetition stands.
  const plan = buildGridPlan(env, node, S, gs, null, Number.isFinite(cbW)
    ? { colAvailable: cbW, columnGap: intrinsicGaps.columnGap }
    : null);
  const colCount = plan.colCount;
  if (colCount <= 0) return 0;
  const gaps = intrinsicGaps;
  const gap = gaps.columnGap;
  const contribs = [];
  for (let i = 0; i < plan.items.length; i++) {
    const it = plan.items[i];
    const cell = plan.cells[i];
    let minC = 0;
    let maxC = 0;
    if (it.kind === 'text') {
      const w = measureTextMinContent(env, it.node, it.S);
      minC = w;
      maxC = measureText(env, it.node, undefined, it.S).width;
    } else {
      const kE = edgesFor(env, it.node, it.S);
      // CSS Grid §12.4.1: item percentage widths behave as auto for intrinsic contributions.
      // M579: grid items are blockified; keep width/min/max for display:inline items.
      const itemCbW = it.S.width && it.S.width.u === UNIT.PCT ? null : cbW;
      maxC = Math.max(0, preferredBorderW(env, it.node, itemCbW, false, true)) + kE.marL + kE.marR;
      minC = Math.max(0, minContentBorderW(env, it.node, itemCbW, true)) + kE.marL + kE.marR;
    }
    contribs.push({ start: cell.col - 1, span: cell.colSpan, minC, maxC });
  }
  const sizes = new Array(colCount).fill(0);
  const intrinsic = new Array(colCount).fill(false);
  const useMinC = new Array(colCount).fill(false);
  for (let c = 0; c < colCount; c++) {
    const tr = plan.colTracks[c];
    const minFixed = trackSpecIsFixed(tr.min) && tr.min.type !== 'pct';
    const maxFixed = trackSpecIsFixed(tr.max) && tr.max.type !== 'pct';
    const minV = minFixed ? resolveTrackSpec(tr.min, cbW, env, S) : null;
    const maxV = maxFixed ? resolveTrackSpec(tr.max, cbW, env, S) : null;
    const base = minV != null && minV > 0 ? minV : 0;
    if (maxFixed) {
      const lim = maxV != null && maxV > 0 ? maxV : 0;
      sizes[c] = mode === 'min' ? base : Math.max(base, lim);
    } else {
      sizes[c] = base;
      intrinsic[c] = true;
      useMinC[c] = mode === 'min' || tr.max.type === 'min-content';
    }
  }
  const sorted = contribs.slice().sort((a, b) => a.span - b.span);
  for (let k = 0; k < sorted.length; k++) {
    const c = sorted[k];
    if (c.span <= 1) {
      const i = c.start;
      if (i == null || i < 0 || i >= colCount || !intrinsic[i]) continue;
      const val = (mode === 'min' || useMinC[i]) ? c.minC : c.maxC;
      if (val > sizes[i]) sizes[i] = val;
      continue;
    }
    const idx = [];
    for (let j = c.start; j < c.start + c.span && j < colCount; j++) idx.push(j);
    if (!idx.length) continue;
    const elig = idx.filter((j) => intrinsic[j]);
    if (!elig.length) continue;
    let val;
    if (mode === 'min') val = c.minC;
    else if (elig.every((j) => useMinC[j])) val = c.minC;
    else val = c.maxC;
    let used = gap * Math.max(0, idx.length - 1);
    for (let j = 0; j < idx.length; j++) used += sizes[idx[j]];
    if (val <= used + LAYOUT_EPS) continue;
    const share = (val - used) / elig.length;
    for (let j = 0; j < elig.length; j++) sizes[elig[j]] += share;
  }
  let total = gap * Math.max(0, colCount - 1);
  for (let c = 0; c < colCount; c++) total += sizes[c];
  return Math.max(0, total);
}

function minContentBorderW(env, node, cbW, blockified = false, ignoreWidth = false) {
  let byNode = env.minWCache.get(node);
  if (!byNode) {
    byNode = new Map();
    env.minWCache.set(node, byNode);
  }
  const key = (ignoreWidth ? 'i' : '') + (blockified ? 'b' : '') + (cbW == null ? 'n' : String(cbW));
  if (byNode.has(key)) return byNode.get(key);
  const out = minContentBorderWCore(env, node, cbW, blockified, ignoreWidth);
  byNode.set(key, out);
  return out;
}

function minContentBorderWCore(env, node, cbW, blockified, ignoreWidth) {
  if (isTextNode(node)) return measureTextMinContent(env, node);
  const record = env.getStyle(node);
  const S = getSnapshot(env, record == null ? null : record);
  if (S.display === DISPLAY.NONE) return 0;
  const E = edgesFor(env, node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  // M579: same intrinsic rules as preferredBorderWCore — inline (non-blockified)
  // ignores width/min/max; percentages behave as auto during intrinsic sizing.
  const intrinsicInline = S.display === DISPLAY.INLINE && !blockified;
  const pctWidth = hasPercentageMathWidth(env, node, S);
  // M740: empty inline keeps its definite declared width in min-content too.
  const emptyInlineDeclared = intrinsicInline && !pctWidth
    ? emptyInlineDeclaredBorderW(env, node, S, cbW)
    : null;
  let specW = (ignoreWidth || intrinsicInline || pctWidth) ? null : resolveLength(S.width, cbW, S, vp, remBase);
  if (!ignoreWidth && !intrinsicInline) {
    const mathW = mathWidthOf(env, node, cbW, S, vp, remBase);
    if (mathW != null) specW = mathW;
  }
  if (specW != null) {
    const raw = isBorderBox ? specW : specW + padH;
    return Math.max(0, clampWidthConstraint(S, E, raw, isBorderBox, cbW, vp, remBase, true));
  }
  let inner = 0;
  const gridStyle = isGridDisplay(S.display) ? getGridStyleFor(env, node) : null;
  if (gridStyle) {
    inner = gridIntrinsicContentW(env, node, S, gridStyle, cbW, 'min');
  } else if (isTableDisplay(S.rawDisplay)) {
    inner = tableIntrinsicContentW(env, node, S, cbW, false);
  } else if (isFlexDisplay(S.display)) {
    const isRow = S.flexDir === FLEX_DIRECTION.ROW || S.flexDir === FLEX_DIRECTION.ROW_REVERSE;
    const wraps = S.flexWrap === FLEX_WRAP.WRAP || S.flexWrap === FLEX_WRAP.WRAP_REVERSE;
    const gap = Math.max(0, finiteOr(isRow ? S.gapX : S.gapY, 0));
    const items = collectInFlowChildren(env, node, S);
    if (isRow) {
      let sum = 0;
      let count = 0;
      for (const it of items) {
        let w;
        if (it.kind === 'text') w = measureTextMinContent(env, it.node, it.S);
        else {
          const iE = edgesFor(env, it.node, it.S);
          w = minContentBorderW(env, it.node, cbW, true) + iE.marL + iE.marR;
        }
        if (wraps) {
          if (w > inner) inner = w;
        } else {
          sum += w;
          count += 1;
        }
      }
      if (!wraps) inner = count > 0 ? sum + gap * (count - 1) : 0;
    } else {
      for (const it of items) {
        let w;
        if (it.kind === 'text') w = measureTextMinContent(env, it.node, it.S);
        else {
          const iE = edgesFor(env, it.node, it.S);
          w = minContentBorderW(env, it.node, cbW, true) + iE.marL + iE.marR;
        }
        if (w > inner) inner = w;
      }
    }
  } else {
    let inlineSum = 0;
    let maxBlock = 0;
    const tokens = blockFlowTokens(env, node, S);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.kind === 'out-of-flow') continue;
      if (tok.kind === 'block') {
        // M579: same per-run reset as preferredBorderWCore.
        if (inlineSum > maxBlock) maxBlock = inlineSum;
        inlineSum = 0;
        const kE = edgesFor(env, tok.node, tok.S);
        const w = minContentBorderW(env, tok.node, cbW) + kE.marL + kE.marR;
        if (w > maxBlock) maxBlock = w;
      } else if (tok.kind === 'text') {
        if (tok.collapsed) inlineSum += measureCollapsedSpace(env, tok.node, tok.S).width;
        else inlineSum += measureTextMinContent(env, tok.node, tok.S);
      } else {
        const kE = edgesFor(env, tok.node, tok.S);
        inlineSum += minContentBorderW(env, tok.node, cbW) + kE.marL + kE.marR;
      }
    }
    inner = Math.max(maxBlock, inlineSum);
  }
  // M579: inline nodes ignore min/max-width in min-content contributions too.
  // M740: except an empty inline whose declared width participates normally.
  // M1234 (ignoreWidth): the caller's own specified width never contributes
  // to its content-based automatic minimum; the empty-inline exception is
  // skipped so a declared width cannot leak back in.
  if (emptyInlineDeclared != null && !ignoreWidth) {
    return Math.max(0, clampWidthConstraint(S, E, emptyInlineDeclared, isBorderBox, cbW, vp, remBase, true));
  }
  // M841: min-content mirrors preferredBorderWCore — a childless inline
  // <svg> contributes its intrinsic width (a definite declared height
  // derives width through the ratio in the M813 branch below).
  if (intrinsicInline) {
    const svgNat = svgIntrinsicSizeOf(node);
    if (svgNat && !hasChildNodes(node)
      && intrinsicHeightSpec(env, node, S, vp, remBase) == null) {
      return Math.max(0, svgNat.width + padH);
    }
    return Math.max(0, inner + padH);
  }
  // M813: min-content mirrors preferredBorderWCore — definite-height ratio
  // derivation, then natural width for an undeclared replaced box.
  {
    const decl = aspectRatioDeclOf(env, node, record);
    const intrinsic = replacedIntrinsicOf(env, node);
    const ratio = intrinsicRatioForNode(env, node, decl, intrinsic);
    const padV = E.padV + E.borV;
    const specH = intrinsicHeightSpec(env, node, S, vp, remBase);
    if (ratio && specH != null) {
      const contentH = Math.max(0, isBorderBox ? specH - padV : specH);
      const derived = contentH * (ratio.w / ratio.h) + padH;
      return Math.max(0, clampWidthConstraint(S, E, derived, isBorderBox, cbW, vp, remBase, true));
    }
    if (intrinsic && specH == null && (!S.width || S.width.u === UNIT.AUTO || ignoreWidth) && !hasChildNodes(node)) {
      return Math.max(0, clampWidthConstraint(S, E, intrinsic.width + padH, isBorderBox, cbW, vp, remBase, true));
    }
  }
  return Math.max(0, clampWidthConstraint(S, E, inner + padH, isBorderBox, cbW, vp, remBase, true));
}

function measureGridItemNaturalH(env, node, kS, usedW, areaW) {
  let byNode = env.naturalHCache.get(node);
  if (!byNode) {
    byNode = new Map();
    env.naturalHCache.set(node, byNode);
  }
  const key = String(usedW) + '|' + String(areaW);
  if (byNode.has(key)) return byNode.get(key);
  const spec = speculativeLayout(env, () => layoutElement(env, node, kS, {
    mode: 'placed',
    cbX: 0,
    cbY: 0,
    cbW: areaW,
    cbH: null,
    forcedBorderW: usedW,
    clipOwner: null,
  }));
  const h = Math.max(0, spec.h);
  byNode.set(key, h);
  return h;
}

function layoutGrid(env, node, S, box, frame, gs, contentX, contentY, contentW, definiteContentH) {
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const gaps = readGaps(env, S, gs, contentW, definiteContentH);
  const colGap = gaps.columnGap;
  const rowGap = gaps.rowGap;
  // M844: expand repeat(auto-fill|auto-fit, ...) against the definite
  // content box (columns: contentW; rows: definiteContentH when known).
  const plan = buildGridPlan(env, node, S, gs, frame, {
    colAvailable: Number.isFinite(contentW) ? contentW : null,
    rowAvailable: definiteContentH != null && Number.isFinite(definiteContentH) ? definiteContentH : null,
    columnGap: colGap,
    rowGap,
  });
  const items = plan.items;
  const cells = plan.cells;
  const colCount = plan.colCount;
  const rowCount = plan.rowCount;
  const containerAlignItems = normalizeAlign(pickGs(gs, ['alignItems', 'align-items']), 'stretch');
  const containerJustifyItems = normalizeAlign(pickGs(gs, ['justifyItems', 'justify-items']), 'stretch');
  const colStretch = alignContentStretches(pickGs(gs, ['justifyContent', 'justify-content']));
  const rowStretch = alignContentStretches(pickGs(gs, ['alignContent', 'align-content']));

  const colContribs = [];
  const rowContribs = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cell = cells[i];
    const spanC = cell.colSpan;
    const colStart = cell.col - 1;
    const rowStart = cell.row - 1;
    if (it.kind === 'text') {
      const m = measureText(env, it.node, undefined, it.S);
      it.measured = m;
      it.usedW = m.width;
      it.naturalH = m.height;
      colContribs.push({ start: colStart, span: spanC, minC: measureTextMinContent(env, it.node, it.S), maxC: m.width });
      continue;
    }
    const kS = it.S;
    const kE = edgesFor(env, it.node, kS);
    const isBB = kS.boxSizing === BOX_SIZING.BORDER_BOX;
    it.kE = kE;
    it.isBB = isBB;
    it.padV = kE.padV + kE.borV;
    it.justify = normalizeAlign(pickGs(it.igs, ['justifySelf', 'justify-self']), containerJustifyItems);
    it.align = normalizeAlign(pickGs(it.igs, ['alignSelf', 'align-self']), containerAlignItems);
    // CSS Grid §12.4.1: percentage widths on items act as auto for intrinsic contributions.
    // M579: grid items are blockified (see gridIntrinsicContentWCore).
    const itemCbW = kS.width && kS.width.u === UNIT.PCT ? null : contentW;
    const maxC = Math.max(0, preferredBorderW(env, it.node, itemCbW, false, true)) + kE.marL + kE.marR;
    const minC = Math.max(0, minContentBorderW(env, it.node, itemCbW, true)) + kE.marL + kE.marR;
    colContribs.push({ start: colStart, span: spanC, minC, maxC });
  }

  const colSizes = sizeTracks(plan.colTracks, contentW, colContribs, colGap, colStretch, env, S);
  const colOffsets = new Array(colCount);
  let colAcc = contentX;
  for (let c = 0; c < colCount; c++) {
    colOffsets[c] = colAcc;
    colAcc += colSizes[c] + colGap;
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cell = cells[i];
    const colStart = cell.col - 1;
    let areaW = colGap * Math.max(0, cell.colSpan - 1);
    for (let c = colStart; c < colStart + cell.colSpan && c < colCount; c++) areaW += colSizes[c];
    it.areaX = colOffsets[colStart] != null ? colOffsets[colStart] : contentX;
    it.areaW = areaW;
    if (it.kind === 'text') {
      const outerH = it.naturalH;
      rowContribs.push({ start: cell.row - 1, span: cell.rowSpan, minC: outerH, maxC: outerH });
      continue;
    }
    const kS = it.S;
    const kE = it.kE;
    const padH = kE.padH + kE.borH;
    let specW = resolveLength(kS.width, areaW, kS, vp, remBase);
    {
      const mathW = mathWidthOf(env, it.node, areaW, kS, vp, remBase);
      if (mathW != null) specW = mathW;
    }
    let usedW;
    if (specW != null) {
      usedW = Math.max(0, it.isBB ? specW : specW + padH);
    } else if (it.justify === 'stretch' && !kE.marAutoL && !kE.marAutoR) {
      usedW = Math.max(0, areaW - kE.marL - kE.marR);
    } else {
      const avail = Math.max(0, areaW - kE.marL - kE.marR);
      usedW = Math.min(Math.max(0, preferredBorderW(env, it.node, areaW, false, true)), avail);
    }
    usedW = Math.max(0, clampWidthConstraint(kS, kE, usedW, it.isBB, areaW, vp, remBase));
    it.usedW = usedW;
    it.naturalH = measureGridItemNaturalH(env, it.node, kS, usedW, areaW);
    const outerH = it.naturalH + kE.marT + kE.marB;
    rowContribs.push({ start: cell.row - 1, span: cell.rowSpan, minC: outerH, maxC: outerH });
  }

  const rowSizes = sizeTracks(plan.rowTracks, definiteContentH, rowContribs, rowGap, definiteContentH != null && rowStretch, env, S);
  const rowOffsets = new Array(rowCount);
  let rowAcc = contentY;
  for (let r = 0; r < rowCount; r++) {
    rowOffsets[r] = rowAcc;
    rowAcc += rowSizes[r] + rowGap;
  }

  const clipOwner = frame.clipOwner;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cell = cells[i];
    const areaX = it.areaX;
    const areaW = it.areaW;
    const rowStart = cell.row - 1;
    const areaY = rowOffsets[rowStart] != null ? rowOffsets[rowStart] : contentY;
    let areaH = rowGap * Math.max(0, cell.rowSpan - 1);
    for (let r = rowStart; r < rowStart + cell.rowSpan && r < rowCount; r++) areaH += rowSizes[r];
    if (it.kind === 'text') {
      const m = it.measured;
      const j = containerJustifyItems === 'center' || containerJustifyItems === 'end' ? containerJustifyItems : 'start';
      const a = containerAlignItems === 'center' || containerAlignItems === 'end' ? containerAlignItems : 'start';
      let tx = areaX;
      if (j === 'center') tx = areaX + (areaW - m.width) / 2;
      else if (j === 'end') tx = areaX + areaW - m.width;
      let ty = areaY;
      if (a === 'center') ty = areaY + (areaH - m.height) / 2;
      else if (a === 'end') ty = areaY + areaH - m.height;
      // M740: grid text items truncate against their area width only when
      // the grid container clips overflow.
      const gridAvail = box.clipsSelf === true ? Math.max(0, areaW) : null;
      createTextBox(env, it.node, tx, ty, m, clipOwner, null, 0, gridAvail, it.S || null, node);
      continue;
    }
    const kS = it.S;
    const kE = it.kE;
    const outerW = it.usedW + kE.marL + kE.marR;
    const autoXFree = areaW - outerW;
    let x;
    if ((kE.marAutoL || kE.marAutoR) && autoXFree > LAYOUT_EPS) {
      let marL = kE.marL;
      if (kE.marAutoL && kE.marAutoR) marL += autoXFree / 2;
      else if (kE.marAutoL) marL += autoXFree;
      x = areaX + marL;
    } else if (it.justify === 'center') x = areaX + (areaW - outerW) / 2 + kE.marL;
    else if (it.justify === 'end') x = areaX + areaW - outerW + kE.marL;
    else x = areaX + kE.marL;
    let specH = resolveLength(kS.height, areaH, kS, vp, remBase);
    {
      const mathH = mathHeightOf(env, it.node, areaH, kS, vp, remBase);
      if (mathH != null) specH = mathH;
    }
    let usedH;
    if (specH != null) {
      usedH = Math.max(0, it.isBB ? specH : specH + it.padV);
    } else if (it.align === 'stretch' && !kE.marAutoT && !kE.marAutoB) {
      usedH = Math.max(0, areaH - kE.marT - kE.marB);
    } else {
      usedH = it.naturalH;
    }
    usedH = Math.max(0, clampHeightConstraint(kS, kE, usedH, it.isBB, areaH, vp, remBase));
    const outerH = usedH + kE.marT + kE.marB;
    const autoYFree = areaH - outerH;
    let y;
    if ((kE.marAutoT || kE.marAutoB) && autoYFree > LAYOUT_EPS) {
      let marT = kE.marT;
      if (kE.marAutoT && kE.marAutoB) marT += autoYFree / 2;
      else if (kE.marAutoT) marT += autoYFree;
      y = areaY + marT;
    } else if (it.align === 'center') y = areaY + (areaH - outerH) / 2 + kE.marT;
    else if (it.align === 'end') y = areaY + areaH - outerH + kE.marT;
    else y = areaY + kE.marT;
    layoutElement(env, it.node, kS, {
      mode: 'placed',
      cbX: x,
      cbY: y,
      cbW: areaW,
      cbH: areaH,
      forcedBorderW: it.usedW,
      forcedBorderH: usedH,
      clipOwner,
    });
  }

  let contentH = rowGap * Math.max(0, rowCount - 1);
  for (let r = 0; r < rowCount; r++) contentH += rowSizes[r];
  return contentH > 0 ? contentH : 0;
}

// ---------------------------------------------------------------------------
// 元素布局主体
// ---------------------------------------------------------------------------

function layoutElement(env, node, S, input) {
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  const mode = input.mode;
  const E = edgesFor(env, node, S);
  const isBorderBox = S.boxSizing === BOX_SIZING.BORDER_BOX;
  const padH = E.padH + E.borH;
  const padV = E.padV + E.borV;
  const cbW = input.cbW;
  const cbH = input.cbH == null ? null : input.cbH;
  const display = S.display;
  const isFlex = isFlexDisplay(display);
  const gridStyle = isGridDisplay(display) ? getGridStyleFor(env, node) : null;
  const isGrid = gridStyle != null;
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

  // M845 Phase A (M822 §5.2): sticky boxes stay in flow at their static
  // position — insets never shift LayoutBox and layoutTree takes no scroll
  // input. At the seed point (speculativeDepth === 0 only, so measurement
  // passes never register) we capture the parent frame + this record's
  // start index; the entry is finalized lazily in finalizeRecords, once
  // every post-placement shift (inline finishLine, bottom-anchored shifts
  // of ancestors) has settled and the parent's final content box is known.
  // input.cbW/cbH are the inset-resolution bases this placement saw (for
  // grid items they are the grid area, M822 §6.4). Sticky is always in
  // flow, so this never fires for abs/fixed modes (they cannot be sticky).
  let stickySeed = null;
  if (S.position === POSITION.STICKY && env.speculativeDepth === 0 && env.stickySeeds) {
    stickySeed = {
      node,
      S,
      startIdx,
      parentBox: env.stack.length > 0 ? env.stack[env.stack.length - 1].box : null,
      insetCbW: cbW,
      insetCbH: cbH,
      marL: E.marL, marR: E.marR, marT: E.marT, marB: E.marB,
      declaredMarL: E.marAutoL ? null : E.marL,
      declaredMarR: E.marAutoR ? null : E.marR,
      declaredMarT: E.marAutoT ? null : E.marT,
      declaredMarB: E.marAutoB ? null : E.marB,
    };
    env.stickySeeds.push(stickySeed);
  }

  let insetL = null;
  let insetR = null;
  let insetT = null;
  let insetB = null;
  // M605: hypothetical in-flow (static) position recorded by block flow;
  // null when absent (flex/grid/fixed roots) → containing-block origin.
  const flowX = input.flowX != null && Number.isFinite(input.flowX) ? input.flowX : null;
  const flowY = input.flowY != null && Number.isFinite(input.flowY) ? input.flowY : null;
  if (isOutOfFlow) {
    insetL = resolveLength(S.left, cbW, S, vp, remBase);
    insetR = resolveLength(S.right, cbW, S, vp, remBase);
    insetT = resolveLength(S.top, cbH, S, vp, remBase);
    insetB = resolveLength(S.bottom, cbH, S, vp, remBase);
    if (insetL == null || insetR == null || insetT == null || insetB == null) {
      const insetDecomp = mathLengthDecompOfRecord(env, node);
      if (insetDecomp) {
        if (insetL == null && insetDecomp.left) insetL = resolveMathDecomp(insetDecomp.left, cbW, S, vp, remBase);
        if (insetR == null && insetDecomp.right) insetR = resolveMathDecomp(insetDecomp.right, cbW, S, vp, remBase);
        if (insetT == null && insetDecomp.top) insetT = resolveMathDecomp(insetDecomp.top, cbH, S, vp, remBase);
        if (insetB == null && insetDecomp.bottom) insetB = resolveMathDecomp(insetDecomp.bottom, cbH, S, vp, remBase);
      }
    }
  }

  // ---- width ----
  let borderW = null;
  let widthDefinite = false;
  if (input.forcedBorderW != null) {
    borderW = input.forcedBorderW;
    widthDefinite = true;
  } else if (!ignoreBoxProps) {
    let specW = resolveLength(S.width, cbW, S, vp, remBase);
    {
      const mathW = mathWidthOf(env, node, cbW, S, vp, remBase);
      if (mathW != null) specW = mathW;
      else if (cbW == null && hasPercentageMathWidth(env, node, S)) specW = null;
    }
    if (specW != null) {
      borderW = isBorderBox ? specW : specW + padH;
      widthDefinite = true;
    }
  }
  if (borderW == null) {
    if (isOutOfFlow) {
      if (insetL != null && insetR != null) {
        borderW = cbW - insetL - insetR - E.marL - E.marR;
      } else {
        // M605: shrink-to-fit available width starts at the static edge
        // when left is auto but right is definite from the other side.
        const staticOffX = insetL != null ? insetL : (flowX != null ? Math.max(0, flowX - input.cbX) : 0);
        const avail = cbW - E.marL - E.marR - (insetL != null ? insetL : staticOffX) - (insetR != null ? insetR : 0);
        // M579: abs/fixed boxes are blockified — intrinsic pref must honor width/min/max.
        borderW = Math.min(preferredBorderW(env, node, cbW, false, true), Math.max(0, avail));
      }
    } else if (mode === 'root' || mode === 'flow-block') {
      // M868: a width:auto table box shrink-to-fits its column max-content
      // (capped by the containing block) instead of filling it (M823 §3.1);
      // forcedBorderW/definite width above already took precedence, and
      // placed (flex/grid) tables keep the forced-width path below.
      borderW = isTableDisplay(S.rawDisplay)
        ? Math.min(preferredBorderW(env, node, cbW, false, true), Math.max(0, cbW - E.marL - E.marR))
        : cbW - E.marL - E.marR;
    } else {
      const avail = Math.max(0, cbW - E.marL - E.marR);
      // M579: 'placed' (flex/grid item) is blockified; 'inline' stays inline-level.
      borderW = Math.min(preferredBorderW(env, node, cbW, false, mode === 'placed'), avail);
    }
  }
  // M579: a non-replaced inline ignores min/max-width too (its width already
  // ignored via ignoreBoxProps); later clamps must not resurrect them.
  borderW = ignoreBoxProps
    ? Math.max(0, borderW)
    : Math.max(0, clampWidthConstraint(S, E, borderW, isBorderBox, cbW, vp, remBase));

  let marL = E.marL;
  let marR = E.marR;
  let marT = E.marT;
  let marB = E.marB;
  const autoL = !!E.marAutoL;
  const autoR = !!E.marAutoR;
  const autoT = !!E.marAutoT;
  const autoB = !!E.marAutoB;
  if (isOutOfFlow) {
    if (widthDefinite && insetL != null && insetR != null && (autoL || autoR)) {
      const free = cbW - insetL - insetR - borderW - marL - marR;
      if (free > LAYOUT_EPS) {
        if (autoL && autoR) { marL += free / 2; marR += free / 2; }
        else if (autoL) marL += free;
        else marR += free;
      }
    }
  } else if ((mode === 'root' || mode === 'flow-block') && (autoL || autoR)) {
    const free = cbW - borderW - marL - marR;
    if (free > LAYOUT_EPS) {
      if (autoL && autoR) { marL += free / 2; marR += free / 2; }
      else if (autoL) marL += free;
      else marR += free;
    }
  }

  // ---- x / y ----
  let x;
  let y;
  if (isOutOfFlow) {
    if (insetL != null) x = input.cbX + insetL + marL;
    else if (insetR != null) x = input.cbX + cbW - insetR - marR - borderW;
    else if (flowX != null) x = flowX;
    else x = input.cbX + marL;
    if (insetT != null) y = input.cbY + insetT + marT;
    else if (flowY != null) y = flowY;
    else y = input.cbY + marT;
  } else if (mode === 'root') {
    x = input.cbX + marL;
    y = input.cbY + marT;
  } else if (mode === 'flow-block') {
    x = input.cbX + marL;
    y = input.cbY;
  } else {
    x = input.cbX;
    y = input.cbY;
  }

  // ---- height (definite part) ----
  let borderH = null;
  let heightDefinite = false;
  if (input.forcedBorderH != null) {
    borderH = input.forcedBorderH;
    heightDefinite = true;
  } else if (!ignoreBoxProps) {
    // M740: forcedBorderW locks width only, but the declared-height gate
    // stays ignoreBoxProps for non-empty inline boxes (M579). Empty sized
    // inline boxes get their height via forcedBorderH from the inline-run
    // placement (computeInlineItemBorderH), which takes precedence above.
    let specH = resolveLength(S.height, cbH, S, vp, remBase);
    {
      const mathH = mathHeightOf(env, node, cbH, S, vp, remBase);
      if (mathH != null) specH = mathH;
      else if (cbH == null && hasPercentageMathHeight(env, node, S)) specH = null;
    }
    if (specH != null) {
      borderH = isBorderBox ? specH : specH + padV;
      heightDefinite = true;
    } else if (isOutOfFlow && insetT != null && insetB != null) {
      borderH = cbH - insetT - insetB - marT - marB;
    }
  }

  // ---- M813 aspect-ratio + replaced intrinsic (pre-content) ----
  // Definite flags: forced/declared/stretched sizes are definite; a width
  // resolved by fill/shrink above is definite only when it came from
  // forcedBorderW/declared width/inset stretch (widthDefinite), otherwise
  // the box is width:auto and the ratio may still derive it from a definite
  // height (or derive height from the fill/shrink width when height is auto).
  // Replaced intrinsic: supplies the ratio and, when both axes are auto and
  // the box has no in-flow content, the natural size itself (capped by the
  // shrink-to-fit available width already applied above). An explicit
  // aspect-ratio wins over the intrinsic ratio (Rust order); once the height
  // is set by intrinsic sizing the ratio does not recompute it.
  {
    const arDecl = ignoreBoxProps ? null : aspectRatioDeclOf(env, node, env.getStyle(node));
    const arIntrinsic = ignoreBoxProps ? null : replacedIntrinsicOf(env, node);
    const arRatio = arDecl && arDecl.w != null ? { w: arDecl.w, h: arDecl.h } : null;
    const effRatio = arRatio || intrinsicRatioForNode(env, node, arDecl, arIntrinsic);
    const widthAuto = !widthDefinite;
    const heightAuto = !heightDefinite && borderH == null;
    // M841: a childless inline <svg> with an intrinsic size is a plain
    // replaced box: when BOTH axes are auto it takes its natural size
    // (capped by the shrink-to-fit available width above) instead of the
    // block-fill width. Block-level svg roots are the common logo/icon
    // shape; inline-level svg (mode=inline) is already shrink-sized by the
    // inline-run placement and must not be resized here.
    if (!ignoreBoxProps && arIntrinsic && widthAuto && heightAuto && !hasChildNodes(node)
      && mode !== 'inline'
      && !(input.forcedBorderW != null || input.forcedBorderH != null)) {
      // M841 scope: only inline <svg> roots take this pre-ratio natural-size
      // branch, and only when the natural size came from the svg itself
      // (a host getIntrinsicSize / naturalWidth pair on a non-svg node
      // keeps the M813 ratio-derivation order above). When neither axis is
      // forced by placement, the natural size applies even on the
      // block-fill path (mode flow-block/root) — a childless replaced box
      // with no CSS size is its natural size, not the containing width.
      const svgNat = (node.nodeType === 1 && nodeTagLower(node) === 'svg')
        ? svgIntrinsicSizeOf(node)
        : null;
      if (svgNat) {
        const natW = Math.max(0, svgNat.width);
        const natH = Math.max(0, svgNat.height);
        borderW = Math.max(0, clampWidthConstraint(S, E, natW + padH, isBorderBox, cbW, vp, remBase));
        borderH = Math.max(0, clampHeightConstraint(S, E, natH + padV, isBorderBox, cbH, vp, remBase));
        heightDefinite = true;
      } else if (effRatio && (widthAuto || heightAuto)) {
        const curContentW = Math.max(0, borderW - padH);
        const curContentH = borderH != null ? Math.max(0, borderH - padV) : null;
        if (heightAuto) {
          const derivedH = curContentW * (effRatio.h / effRatio.w);
          borderH = Math.max(0, clampHeightConstraint(S, E, derivedH + padV, isBorderBox, cbH, vp, remBase));
          heightDefinite = true;
        } else if (widthAuto && curContentH != null) {
          const derivedW = curContentH * (effRatio.w / effRatio.h);
          borderW = Math.max(0, clampWidthConstraint(S, E, derivedW + padH, isBorderBox, cbW, vp, remBase));
        }
      }
    } else if (!ignoreBoxProps && effRatio && (widthAuto || heightAuto)) {
      const curContentW = Math.max(0, borderW - padH);
      const curContentH = borderH != null ? Math.max(0, borderH - padV) : null;
      if (heightAuto) {
        const derivedH = curContentW * (effRatio.h / effRatio.w);
        borderH = Math.max(0, clampHeightConstraint(S, E, derivedH + padV, isBorderBox, cbH, vp, remBase));
        heightDefinite = true;
      } else if (widthAuto && curContentH != null) {
        const derivedW = curContentH * (effRatio.w / effRatio.h);
        borderW = Math.max(0, clampWidthConstraint(S, E, derivedW + padH, isBorderBox, cbW, vp, remBase));
      }
    } else if (!ignoreBoxProps && arIntrinsic && widthAuto && heightAuto && !hasChildNodes(node)) {
      // Plain replaced default size (no declared ratio): CSS2 §10.3.2/§10.6.2.
      // Width already caps at available via shrink-to-fit above; keep ratio.
      borderH = Math.max(0, clampHeightConstraint(S, E, Math.max(0, borderW - padH) * (arIntrinsic.height / arIntrinsic.width) + padV, isBorderBox, cbH, vp, remBase));
      heightDefinite = true;
    }
    // Replaced with a declared height + auto width and no ratio at all:
    // width derives from the intrinsic ratio (preferredBorderWCore already
    // did this for shrink contexts; block fill needs it here too).
    if (!ignoreBoxProps && !arRatio && arIntrinsic && widthAuto && !heightAuto && borderH != null) {
      const curContentH = Math.max(0, borderH - padV);
      const derivedW = curContentH * (arIntrinsic.width / arIntrinsic.height);
      borderW = Math.max(0, clampWidthConstraint(S, E, derivedW + padH, isBorderBox, cbW, vp, remBase));
    }
  }

  // ---- relative offset ----
  if (S.position === POSITION.RELATIVE) {
    let rl = resolveLength(S.left, cbW, S, vp, remBase);
    let rr = resolveLength(S.right, cbW, S, vp, remBase);
    let rt = resolveLength(S.top, cbH, S, vp, remBase);
    let rb = resolveLength(S.bottom, cbH, S, vp, remBase);
    if (rl == null || rr == null || rt == null || rb == null) {
      const relDecomp = mathLengthDecompOfRecord(env, node);
      if (relDecomp) {
        if (rl == null && relDecomp.left) rl = resolveMathDecomp(relDecomp.left, cbW, S, vp, remBase);
        if (rr == null && relDecomp.right) rr = resolveMathDecomp(relDecomp.right, cbW, S, vp, remBase);
        if (rt == null && relDecomp.top) rt = resolveMathDecomp(relDecomp.top, cbH, S, vp, remBase);
        if (rb == null && relDecomp.bottom) rb = resolveMathDecomp(relDecomp.bottom, cbH, S, vp, remBase);
      }
    }
    if (rl != null) x += rl;
    else if (rr != null) x -= rr;
    if (rt != null) y += rt;
    else if (rb != null) y -= rb;
  }

  if (borderH != null && !ignoreBoxProps) {
    borderH = Math.max(0, clampHeightConstraint(S, E, borderH, isBorderBox, cbH, vp, remBase));
  }
  if (isOutOfFlow && heightDefinite && insetT != null && insetB != null && (autoT || autoB)) {
    const freeV = cbH - insetT - insetB - borderH - marT - marB;
    if (freeV > LAYOUT_EPS) {
      if (autoT && autoB) { marT += freeV / 2; marB += freeV / 2; }
      else if (autoT) marT += freeV;
      else marB += freeV;
    }
    y = input.cbY + insetT + marT;
  }

  const contentX = x + E.borL + E.padL;
  // M579: a non-replaced inline's vertical padding/border is visual overflow
  // only and neither pads content nor affects line-box height (CSS2 §9.4.2):
  // content starts at y. Horizontal padding/border still offsets content.
  const contentY = ignoreBoxProps ? y : y + E.borT + E.padT;
  const contentW = Math.max(0, borderW - padH);
  // M710: the ICB height (viewport) is the percentage basis only for the
  // root element's OWN height and, when that height is auto, for its
  // children's percentage heights (CSS2 §10.7 / §9.2); deeper indefinite
  // ancestors keep the usual auto basis (null).
  let definiteContentH = borderH != null ? Math.max(0, borderH - padV) : null;
  if (definiteContentH == null && mode === 'root' && !ignoreBoxProps && isHtmlElementNode(node)) {
    definiteContentH = vp ? Math.max(0, vp.height - padV) : null;
  }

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
    // M1258: auto-height flex containers clamped by min-height feed that floor
    // into flex layout (main-axis justify-content/grow for column flex and the
    // single-line cross size for row flex) instead of clamping only after items
    // were placed at the content origin.
    let flexMinContentH = null;
    if (borderH == null) {
      const minHpx = resolveClampedConstraint(S, 'minH', 'minHMath', cbH, vp, remBase, false);
      if (minHpx != null && Number.isFinite(minHpx) && minHpx > 0) {
        const minBorderH = isBorderBox ? minHpx : minHpx + padV;
        flexMinContentH = Math.max(0, minBorderH - padV);
      }
    }
    autoContentH = layoutFlex(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH, flexMinContentH);
  } else if (isGrid) {
    autoContentH = layoutGrid(env, node, S, box, frame, gridStyle, contentX, contentY, contentW, definiteContentH);
  } else if (isTableDisplay(S.rawDisplay)) {
    autoContentH = layoutTable(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH);
  } else {
    autoContentH = layoutBlock(env, node, S, box, frame, contentX, contentY, contentW, definiteContentH);
  }

  if (borderH == null) {
    // M579: non-replaced inline — vertical padding/border excluded from the
    // auto border-box height (content height only, CSS2 §9.4.2).
    borderH = ignoreBoxProps
      ? Math.max(0, autoContentH)
      : Math.max(0, clampHeightConstraint(S, E, autoContentH + padV, isBorderBox, cbH, vp, remBase));
    // M813: min-height/auto-in-minimum interacts with the ratio: when the
    // height was auto-derived above `borderH` is already set, so this path
    // only covers ratio-less boxes; an auto min-height already clamped via
    // clampHeightConstraint. Boxes whose height stayed auto because no
    // ratio applied keep max(content, ratio-derived) semantics naturally:
    // without a definite height there is nothing to derive from.
  }
  box.h = borderH;
  // M579: inline auto border-box height already excludes vertical padding.
  box.contentH = ignoreBoxProps ? Math.max(0, borderH) : Math.max(0, borderH - padV);

  // bottom-anchored out-of-flow box: shift the whole subtree to its final y
  if (isOutOfFlow && insetT == null && insetB != null) {
    const finalY = input.cbY + cbH - insetB - marB - borderH;
    const dy = finalY - box.y;
    if (dy !== 0) shiftRecords(env, startIdx, 0, dy);
  }

  const pbW = Math.max(0, box.w - E.borL - E.borR);
  // M579: inline vertical border/padding is visual overflow only, so the
  // padding box tracks the content-height box (no borT offset or borV shrink).
  const pbH = ignoreBoxProps ? Math.max(0, box.h) : Math.max(0, box.h - E.borT - E.borB);
  const pbY = ignoreBoxProps ? box.y : box.y + E.borT;
  box.paddingBox = [box.x + E.borL, pbY, pbW, pbH];

  // M922: resolve %-bearing translate records against the final border
  // box. Pure translations shift the whole subtree span (including the
  // padding box just computed, so absolutely-positioned descendants laid
  // out below against it land in visual space); other matrices stay
  // paint-time transforms and only publish `resolvedTransform`.
  if (env.speculativeDepth === 0 && env.transformSideTables) {
    const resolved = resolvedPercentTransformOf(env, env.getStyle(node), box.w, box.h);
    if (resolved) {
      box.resolvedTransform = resolved;
      if (isPureTranslationMatrix(resolved) && (resolved[4] !== 0 || resolved[5] !== 0)) {
        shiftRecords(env, startIdx, resolved[4], resolved[5]);
      }
    }
  }

  if (frame.pendingAbs.length) {
    for (let i = 0; i < frame.pendingAbs.length; i++) {
      const pend = frame.pendingAbs[i];
      layoutElement(env, pend.node, pend.S, {
        mode: 'abs',
        cbX: box.paddingBox[0],
        cbY: box.paddingBox[1],
        cbW: box.paddingBox[2],
        cbH: box.paddingBox[3],
        flowX: pend.flowX,
        flowY: pend.flowY,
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
  if (stickySeed) {
    stickySeed.endIdx = env.records.length;
    // Effective margins exactly as this placement resolved them (declared
    // px plus the auto distribution applied above for flow-block/root).
    // Flex/grid containers distribute auto margins outside this call, so
    // for placed items these stay the declared floor (M845 simplification).
    stickySeed.effMarL = marL;
    stickySeed.effMarR = marR;
    stickySeed.effMarT = marT;
    stickySeed.effMarB = marB;
  }
  return box;
}

// ---------------------------------------------------------------------------
// 收尾与对外接口
// ---------------------------------------------------------------------------

// M845 Phase A: build the side-band sticky metadata by reading FINAL
// record values (every shiftRecords pass is done by now). Insets resolve
// against the inset-resolution CB captured at seed time (parent content
// box, or the grid area for grid items); the clamp CB is always the
// parent frame's final content box (viewport for a sticky root).
function buildStickyMeta(env, seeds) {
  const sticky = new Map();
  if (!seeds || seeds.length === 0) return sticky;
  const vp = env.viewport;
  const remBase = env.rootFontSize;
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i];
    const box = env.records[seed.startIdx];
    if (!box || box.node !== seed.node) continue;
    const S = seed.S;
    const inset = (sv, base) => resolveLength(sv, base, S || {}, vp, remBase);
    const parent = seed.parentBox;
    const cbContentBox = parent
      ? { x: parent.contentX, y: parent.contentY, w: parent.contentW, h: parent.contentH }
      : { x: 0, y: 0, w: vp ? vp.width : 0, h: vp ? vp.height : 0 };
    const insetCbBox = parent
      ? { x: parent.contentX, y: parent.contentY, w: seed.insetCbW, h: seed.insetCbH }
      : { x: 0, y: 0, w: seed.insetCbW, h: seed.insetCbH };
    // Resolved margins: the effective margins layoutElement settled on
    // (declared px plus any auto-margin distribution on the flow-block /
    // root path; flex/grid-distributed auto margins stay declared-floor —
    // documented simplification). Geometric recovery from CB edges would
    // conflate ordinary flow consumption (preceding siblings on the lead
    // axis, trailing free space) with margins, so it is not used.
    const hasDeclared = seed.declaredMarL != null && seed.declaredMarR != null
      && seed.declaredMarT != null && seed.declaredMarB != null;
    const resL = seed.effMarL != null ? seed.effMarL : (seed.declaredMarL || 0);
    const resR = seed.effMarR != null ? seed.effMarR : (seed.declaredMarR || 0);
    const resT = seed.effMarT != null ? seed.effMarT : (seed.declaredMarT || 0);
    const resB = seed.effMarB != null ? seed.effMarB : (seed.declaredMarB || 0);
    sticky.set(seed.node, {
      node: seed.node,
      parentNode: parent ? parent.node : null,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      marginBox: {
        x: box.x - resL,
        y: box.y - resT,
        w: box.w + resL + resR,
        h: box.h + resT + resB,
      },
      margins: { top: resT, right: resR, bottom: resB, left: resL },
      marginsDeclared: hasDeclared ? {
        top: seed.declaredMarT, right: seed.declaredMarR,
        bottom: seed.declaredMarB, left: seed.declaredMarL,
      } : null,
      insets: {
        top: inset(S ? S.top : null, seed.insetCbH),
        right: inset(S ? S.right : null, seed.insetCbW),
        bottom: inset(S ? S.bottom : null, seed.insetCbH),
        left: inset(S ? S.left : null, seed.insetCbW),
      },
      cbContentBox,
      insetCbBox,
      recordRange: [seed.startIdx, seed.endIdx == null ? env.records.length : seed.endIdx],
    });
  }
  return sticky;
}

function finalizeRecords(env) {
  const nodes = new Map();
  const pseudos = new Map();
  const sticky = buildStickyMeta(env, env.stickySeeds);
  const count = env.records.length;
  const clipRects = new Array(count);
  for (let i = 0; i < count; i++) {
    const rec = env.records[i];
    let clipRect = null;
    if (rec.clipOwner) {
      const own = rec.clipOwner.selfClip;
      clipRect = own ? [own[0], own[1], own[2], own[3]] : null;
    }
    rec.selfClip = rec.clipsSelf ? intersectRect(clipRect, rec.paddingBox) : clipRect;
    clipRects[i] = clipRect;
  }
  const pseudoTextRecs = new Map();
  const pseudoRecs = [];
  for (let i = 0; i < count; i++) {
    const rec = env.records[i];
    const node = rec.node;
    if (isPseudoNode(node)) {
      if (node[PSEUDO_TEXT] === true) {
        const parent = node[PSEUDO_PARENT];
        if (parent) pseudoTextRecs.set(parent, rec);
      } else {
        pseudoRecs.push({ rec, idx: i, node });
      }
      continue;
    }
    // M868 r2 (P2-2): synthetic anonymous fixup cells stay out of the public
    // nodes map (same discipline as pseudo nodes).
    if (isTableAnonNode(node)) continue;
    const clipRect = clipRects[i];
    const out = {
      x: rec.x,
      y: rec.y,
      w: rec.w,
      h: rec.h,
      contentX: rec.contentX,
      contentY: rec.contentY,
      contentW: rec.contentW,
      contentH: rec.contentH,
      lines: rec.lines.map((l) => {
        const line = { x: l.x, y: l.y, w: l.w, h: l.h };
        if (typeof l.text === 'string') defineLineText(line, l.text);
        return line;
      }),
      clipRect: clipRect ? [clipRect[0], clipRect[1], clipRect[2], clipRect[3]] : null,
    };
    if (rec.scrollWidth !== undefined) out.scrollWidth = rec.scrollWidth;
    if (rec.ellipsis) {
      out.ellipsis = true;
      if (typeof rec.ellipsisText === 'string') {
        out.ellipsisText = rec.ellipsisText;
        if (out.lines.length > 0) {
          try {
            Object.defineProperty(out.lines[0], 'text', {
              value: rec.ellipsisText, enumerable: false, writable: true, configurable: true,
            });
          } catch (_textDefineError) { /* ignore */ }
        }
      }
    }
    if (rec.resolvedTransform) out.resolvedTransform = rec.resolvedTransform.slice();
    // M940: informational trailing letter-spacing, surfaced like ellipsis
    // so hosts/tests can observe it without it affecting widths/positions.
    if (rec.trailingTrim !== undefined) out.trailingTrim = rec.trailingTrim;
    nodes.set(node, out);
  }
  for (let i = 0; i < pseudoRecs.length; i++) {
    const { rec, idx, node } = pseudoRecs[i];
    const origin = node[PSEUDO_ORIGIN];
    const pseudo = node[PSEUDO_NAME];
    const clipRect = clipRects[idx];
    const textRec = pseudoTextRecs.get(node);
    const lineSource = textRec && textRec.lines && textRec.lines.length ? textRec.lines : rec.lines;
    const box = {
      x: rec.x,
      y: rec.y,
      w: rec.w,
      h: rec.h,
      contentX: rec.contentX,
      contentY: rec.contentY,
      contentW: rec.contentW,
      contentH: rec.contentH,
      lines: lineSource.map((l) => {
        const line = { x: l.x, y: l.y, w: l.w, h: l.h };
        if (typeof l.text === 'string') defineLineText(line, l.text);
        return line;
      }),
      clipRect: clipRect ? [clipRect[0], clipRect[1], clipRect[2], clipRect[3]] : null,
    };
    if (rec.scrollWidth !== undefined) box.scrollWidth = rec.scrollWidth;
    if (rec.trailingTrim !== undefined) box.trailingTrim = rec.trailingTrim;
    if (textRec && textRec.ellipsis) {
      box.ellipsis = true;
      if (typeof textRec.ellipsisText === 'string') box.ellipsisText = textRec.ellipsisText;
    }
    let byPseudo = pseudos.get(origin);
    if (!byPseudo) {
      byPseudo = new Map();
      pseudos.set(origin, byPseudo);
    }
    byPseudo.set(pseudo, box);
  }
  return { nodes, pseudos, sticky };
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
  env.mathLengthDecomps = typeof opts.mathLengthDecomps === 'function' || (opts.mathLengthDecomps && typeof opts.mathLengthDecomps === 'object')
    ? opts.mathLengthDecomps
    : null;
  env.getMathLengthDecomps = typeof opts.getMathLengthDecomps === 'function' ? opts.getMathLengthDecomps : null;
  env.mathDecompCache = new Map();
  if (!rootNode || typeof rootNode !== 'object') {
    throw new TypeError('layoutTree requires a root node object');
  }
  env.viewport = vp;
  env.getPseudoStyle = typeof opts.getPseudoStyle === 'function' ? opts.getPseudoStyle : null;
  env.getPseudoBox = typeof opts.getPseudoBox === 'function' ? opts.getPseudoBox : null;
  env.getPseudoContent = typeof opts.getPseudoContent === 'function' ? opts.getPseudoContent : null;
  env.getTextOverflow = typeof opts.getTextOverflow === 'function' ? opts.getTextOverflow : null;
  env.textOverflowDefault = normalizeTextOverflowValue(opts.textOverflow);
  env.textOverflowCache = new Map();
  env.getAspectRatio = typeof opts.getAspectRatio === 'function' ? opts.getAspectRatio : null;
  env.getIntrinsicSize = typeof opts.getIntrinsicSize === 'function' ? opts.getIntrinsicSize : null;
  env.aspectRatioCache = new Map();
  env.getFlexStyle = typeof opts.getFlexStyle === 'function' ? opts.getFlexStyle : null;
  env.getAlignSelf = typeof opts.getAlignSelf === 'function' ? opts.getAlignSelf : null;
  env.getAlignContent = typeof opts.getAlignContent === 'function' ? opts.getAlignContent : null;
  env.getFlexOrder = typeof opts.getFlexOrder === 'function' ? opts.getFlexOrder : null;
  env.flexStyleCache = new Map();
  env.getTableStyle = typeof opts.getTableStyle === 'function' ? opts.getTableStyle : null;
  env.getTableSpan = typeof opts.getTableSpan === 'function' ? opts.getTableSpan : null;
  env.tableStyleCache = new Map();
  env.tableSpanCache = new Map();
  // M922: host side tables for TRANSFORM_REF %-records. Accepted channels,
  // in order: options.sideTables.transforms / .transform (object or
  // function returning one), options.getSideTables() returning the same.
  // Read once per pass, fail-soft (throwing hooks yield no table).
  env.transformSideTables = null;
  {
    let tables = null;
    try {
      const raw = typeof opts.getSideTables === 'function' ? opts.getSideTables() : opts.sideTables;
      tables = typeof raw === 'function' ? raw() : raw;
    } catch (_sideTablesError) {
      tables = null;
    }
    try {
      if (tables && typeof tables === 'object') {
        env.transformSideTables = tables.transforms !== undefined ? tables.transforms : tables.transform;
      }
    } catch (_sideTableFieldError) {
      env.transformSideTables = null;
    }
  }
  env.pseudoEnabled = !!(env.getPseudoStyle || env.getPseudoBox);
  env.pseudoChildrenCache = new Map();
  const baseGetStyle = resolveBaseGetStyle(opts);
  if (env.pseudoEnabled) {
    env.getStyle = (node) => (isPseudoNode(node) ? node[PSEUDO_RECORD] : baseGetStyle(node));
  } else {
    env.getStyle = baseGetStyle;
  }
  if (typeof opts.getGridStyle === 'function') env.getGridStyle = opts.getGridStyle;
  else env.getGridStyle = typeof env.getGridStyle === 'function' ? env.getGridStyle : null;
  env.rootFontSize = resolveRootFontSize(env, rootNode, opts);
  env.records = [];
  env.stickySeeds = [];
  env.stack = [];
  env.fixedPending = [];
  env.viewportAbs = [];
  env.snapshots = new Map();
  env.measureCache = new Map();
  env.spaceCache = new Map();
  env.marginAutoCache = new Map();
  env.verticalAlignCache = new Map();
  env.prefWCache = new Map();
  env.minWCache = new Map();
  env.minContentTextCache = new Map();
  env.gridIntrinsicCache = new Map();
  env.naturalHCache = new Map();
  env.measuredTextNodes = new Set();
  env.speculativeDepth = 0;
  env.defaultSnapshot = null;

  if (isTextNode(rootNode)) {
    const m = measureText(env, rootNode, vp.width);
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
      flowX: pend.flowX,
      flowY: pend.flowY,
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
    defaultGetStyleRecord: resolveBaseGetStyle(opts),
    defaultMeasureTextRun: typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null,
    defaultGetFlexBasis: typeof opts.getFlexBasis === 'function' ? opts.getFlexBasis : null,
    defaultRootFontSize: opts.rootFontSize,
    defaultGetRootFontSize: typeof opts.getRootFontSize === 'function' ? opts.getRootFontSize : null,
    defaultGetGridStyle: typeof opts.getGridStyle === 'function' ? opts.getGridStyle : null,
    defaultGetMarginAuto: typeof opts.getMarginAuto === 'function' ? opts.getMarginAuto : null,
    defaultGetVerticalAlign: typeof opts.getVerticalAlign === 'function' ? opts.getVerticalAlign : null,
    defaultGetPseudoStyle: typeof opts.getPseudoStyle === 'function' ? opts.getPseudoStyle : null,
    defaultGetPseudoBox: typeof opts.getPseudoBox === 'function' ? opts.getPseudoBox : null,
    defaultGetPseudoContent: typeof opts.getPseudoContent === 'function' ? opts.getPseudoContent : null,
    defaultGetTextOverflow: typeof opts.getTextOverflow === 'function' ? opts.getTextOverflow : null,
    defaultTextOverflow: opts.textOverflow,
    defaultGetAspectRatio: typeof opts.getAspectRatio === 'function' ? opts.getAspectRatio : null,
    defaultGetIntrinsicSize: typeof opts.getIntrinsicSize === 'function' ? opts.getIntrinsicSize : null,
    defaultGetFlexStyle: typeof opts.getFlexStyle === 'function' ? opts.getFlexStyle : null,
    defaultGetAlignSelf: typeof opts.getAlignSelf === 'function' ? opts.getAlignSelf : null,
    defaultGetAlignContent: typeof opts.getAlignContent === 'function' ? opts.getAlignContent : null,
    defaultGetFlexOrder: typeof opts.getFlexOrder === 'function' ? opts.getFlexOrder : null,
    defaultGetTableStyle: typeof opts.getTableStyle === 'function' ? opts.getTableStyle : null,
    defaultGetTableSpan: typeof opts.getTableSpan === 'function' ? opts.getTableSpan : null,
    defaultGetMathLengthDecomps: typeof opts.getMathLengthDecomps === 'function' ? opts.getMathLengthDecomps : null,
    defaultMathLengthDecomps: opts.mathLengthDecomps !== undefined ? opts.mathLengthDecomps : null,
    defaultSideTables: opts.sideTables !== undefined ? opts.sideTables : null,
    defaultGetSideTables: typeof opts.getSideTables === 'function' ? opts.getSideTables : null,
  };

  function layoutTree(rootNode, callOptions = {}) {
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const env = Object.assign({}, baseEnv);
    env.measureTextRun = typeof callOpts.measureTextRun === 'function' ? callOpts.measureTextRun : baseEnv.defaultMeasureTextRun;
    env.getFlexBasis = typeof callOpts.getFlexBasis === 'function' ? callOpts.getFlexBasis : baseEnv.defaultGetFlexBasis;
    env.getGridStyle = typeof callOpts.getGridStyle === 'function' ? callOpts.getGridStyle : baseEnv.defaultGetGridStyle;
    env.getMarginAuto = typeof callOpts.getMarginAuto === 'function' ? callOpts.getMarginAuto : baseEnv.defaultGetMarginAuto;
    env.getVerticalAlign = typeof callOpts.getVerticalAlign === 'function' ? callOpts.getVerticalAlign : baseEnv.defaultGetVerticalAlign;
    env.getAspectRatio = typeof callOpts.getAspectRatio === 'function' ? callOpts.getAspectRatio : baseEnv.defaultGetAspectRatio;
    env.getIntrinsicSize = typeof callOpts.getIntrinsicSize === 'function' ? callOpts.getIntrinsicSize : baseEnv.defaultGetIntrinsicSize;
    env.getFlexStyle = typeof callOpts.getFlexStyle === 'function' ? callOpts.getFlexStyle : baseEnv.defaultGetFlexStyle;
    env.getAlignSelf = typeof callOpts.getAlignSelf === 'function' ? callOpts.getAlignSelf : baseEnv.defaultGetAlignSelf;
    env.getAlignContent = typeof callOpts.getAlignContent === 'function' ? callOpts.getAlignContent : baseEnv.defaultGetAlignContent;
    env.getFlexOrder = typeof callOpts.getFlexOrder === 'function' ? callOpts.getFlexOrder : baseEnv.defaultGetFlexOrder;
    env.getTableStyle = typeof callOpts.getTableStyle === 'function' ? callOpts.getTableStyle : baseEnv.defaultGetTableStyle;
    env.getTableSpan = typeof callOpts.getTableSpan === 'function' ? callOpts.getTableSpan : baseEnv.defaultGetTableSpan;
    env.getMathLengthDecomps = typeof callOpts.getMathLengthDecomps === 'function' ? callOpts.getMathLengthDecomps : baseEnv.defaultGetMathLengthDecomps;
    if (callOpts.mathLengthDecomps !== undefined) env.mathLengthDecomps = callOpts.mathLengthDecomps; else if (baseEnv.defaultMathLengthDecomps !== null) env.mathLengthDecomps = baseEnv.defaultMathLengthDecomps;
    const mergedOpts = Object.assign({}, callOpts);
    // M922: per-call side tables win over engine-level defaults.
    if (callOpts.sideTables === undefined && typeof callOpts.getSideTables !== 'function') {
      if (baseEnv.defaultGetSideTables) mergedOpts.getSideTables = baseEnv.defaultGetSideTables;
      else if (baseEnv.defaultSideTables !== null) mergedOpts.sideTables = baseEnv.defaultSideTables;
    }
    if (mergedOpts.rootFontSize === undefined && baseEnv.defaultRootFontSize !== undefined) {
      mergedOpts.rootFontSize = baseEnv.defaultRootFontSize;
    }
    if (typeof mergedOpts.getRootFontSize !== 'function' && baseEnv.defaultGetRootFontSize) {
      mergedOpts.getRootFontSize = baseEnv.defaultGetRootFontSize;
    }
    if (typeof mergedOpts.getPseudoStyle !== 'function' && baseEnv.defaultGetPseudoStyle) {
      mergedOpts.getPseudoStyle = baseEnv.defaultGetPseudoStyle;
    }
    if (typeof mergedOpts.getPseudoBox !== 'function' && baseEnv.defaultGetPseudoBox) {
      mergedOpts.getPseudoBox = baseEnv.defaultGetPseudoBox;
    }
    if (typeof mergedOpts.getPseudoContent !== 'function' && baseEnv.defaultGetPseudoContent) {
      mergedOpts.getPseudoContent = baseEnv.defaultGetPseudoContent;
    }
    if (typeof mergedOpts.getTextOverflow !== 'function' && baseEnv.defaultGetTextOverflow) {
      mergedOpts.getTextOverflow = baseEnv.defaultGetTextOverflow;
    }
    if (mergedOpts.textOverflow === undefined && baseEnv.defaultTextOverflow !== undefined) {
      mergedOpts.textOverflow = baseEnv.defaultTextOverflow;
    }
    if (typeof mergedOpts.getMathLengthDecomps !== 'function' && typeof mergedOpts.mathLengthDecomps !== 'function' && baseEnv.defaultGetMathLengthDecomps) {
      mergedOpts.getMathLengthDecomps = baseEnv.defaultGetMathLengthDecomps;
    }
    if (mergedOpts.mathLengthDecomps === undefined && baseEnv.defaultMathLengthDecomps !== null) {
      mergedOpts.mathLengthDecomps = baseEnv.defaultMathLengthDecomps;
    }
    if (typeof mergedOpts.getAspectRatio !== 'function' && baseEnv.defaultGetAspectRatio) {
      mergedOpts.getAspectRatio = baseEnv.defaultGetAspectRatio;
    }
    if (typeof mergedOpts.getIntrinsicSize !== 'function' && baseEnv.defaultGetIntrinsicSize) {
      mergedOpts.getIntrinsicSize = baseEnv.defaultGetIntrinsicSize;
    }
    if (typeof mergedOpts.getFlexStyle !== 'function' && baseEnv.defaultGetFlexStyle) {
      mergedOpts.getFlexStyle = baseEnv.defaultGetFlexStyle;
    }
    if (typeof mergedOpts.getAlignSelf !== 'function' && baseEnv.defaultGetAlignSelf) {
      mergedOpts.getAlignSelf = baseEnv.defaultGetAlignSelf;
    }
    if (typeof mergedOpts.getAlignContent !== 'function' && baseEnv.defaultGetAlignContent) {
      mergedOpts.getAlignContent = baseEnv.defaultGetAlignContent;
    }
    if (typeof mergedOpts.getFlexOrder !== 'function' && baseEnv.defaultGetFlexOrder) {
      mergedOpts.getFlexOrder = baseEnv.defaultGetFlexOrder;
    }
    if (typeof mergedOpts.getTableStyle !== 'function' && baseEnv.defaultGetTableStyle) {
      mergedOpts.getTableStyle = baseEnv.defaultGetTableStyle;
    }
    if (typeof mergedOpts.getTableSpan !== 'function' && baseEnv.defaultGetTableSpan) {
      mergedOpts.getTableSpan = baseEnv.defaultGetTableSpan;
    }
    // M794: engine-level getStyleRecord/styleOf default (createLayoutEngine /
    // createJsLayout options). Per-call getStyleRecord/styleOf always wins;
    // getStyleRecord wins over styleOf at both levels (resolveBaseGetStyle).
    if (typeof mergedOpts.getStyleRecord !== 'function' && typeof mergedOpts.styleOf !== 'function') {
      mergedOpts.getStyleRecord = baseEnv.defaultGetStyleRecord;
    }
    const { nodes, pseudos, sticky } = performLayout(env, rootNode, mergedOpts);
    engineState.layoutPasses += 1;
    engineState.nodeCount = nodes.size;
    engineState.measuredTextNodes = env.measuredTextNodes.size;
    return {
      nodes,
      pseudos,
      sticky,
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

/**
 * 独立伪元素布局入口：等价于 `layoutTree(rootNode, options).pseudos`。
 * 返回 `Map<originNode, Map<'::before'|'::after', LayoutBox>>`；未提供 `getPseudoStyle` / `getPseudoBox`
 * 时返回空 Map（且 `options` 语义与 `layoutTree` 完全一致）。
 * @param {object} rootNode
 * @param {object} [options]
 * @returns {Map<object, Map<string, object>>}
 */
export function layoutPseudos(rootNode, options) {
  return defaultJsLayout.layoutTree(rootNode, options).pseudos;
}

/**
 * 按 `(originNode, pseudo)` 查询伪元素 LayoutBox；`pseudo` 接受 `'::before'` / `':before'` / `'before'`
 * 及 `::after` / `:after` / `after`。找不到返回 null。
 * @param {Map<object, Map<string, object>>} pseudos
 * @param {object} node
 * @param {string} pseudo
 * @returns {object|null}
 */
export function lookupPseudoBox(pseudos, node, pseudo) {
  if (!pseudos || typeof pseudos.get !== 'function') return null;
  const byPseudo = pseudos.get(node);
  if (!byPseudo || typeof byPseudo.get !== 'function') return null;
  const name = normalizePseudoName(pseudo);
  if (!name) return null;
  const box = byPseudo.get(name);
  return box === undefined ? null : box;
}

export function getStats() {
  return defaultJsLayout.getStats();
}

export function resetStats() {
  defaultJsLayout.resetStats();
}
