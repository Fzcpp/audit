/**
 * air-input 输入桥：消费 HostInputEvent（platform.onInput 或显式 handleInput），
 * 经命中测试、层叠排序与指针捕获把事件投递到 air-vnode 事件系统，并同步伪类/焦点状态。
 * 纯 JS、零外部依赖；仅从 `../air-vnode/events.mjs` 引入 VEvent，其余依赖为同目录纯函数模块
 * （样式/层叠契约常量来自 `../air-contracts/style-contract.mjs`），不触达任何宿主能力，浏览器与 Node 均可运行。
 *
 * ## 坐标与视口
 * - HostInputEvent 的 `x`/`y` 是逻辑 CSS px（air-platform/input-transform 已减去 canvas 原点，不乘 DPR）；
 *   桥默认按 doc 逻辑坐标原样使用（DPR 只影响后台绘制分辨率，不缩放输入坐标）。
 * - `viewportToDocument(x, y, { viewport, event })` 可把 canvas 坐标映射到 doc 坐标（例如宿主把
 *   物理像素坐标除以 `viewport.dpr`，或做相机/缩放变换）；返回 `{x,y}` 或 `[x,y]`。
 *   返回 null/undefined/非有限值时视为「文档之外」：命中测试失败、hover 清空，坐标事件仍以根元素
 *   （`documentElement`，否则 `body`/doc）为目标派发，便于文档级监听观察。
 * - 视口解析顺序：`options.getViewport()` → `options.viewport`（函数或对象）→ `platform.getViewport()` →
 *   `{ width: 0, height: 0, dpr: 1 }`；每次需要时实时读取。
 * - 原生 client 坐标纠偏（M1280）：`handleInput` 直收未归一化的浏览器事件（无 `x/y`、仅
 *   `clientX/clientY`）时，该坐标仍是宿主视口（client）坐标，缺省映射减去宿主画布矩形原点
 *   （`options.canvasRectOf()`/`options.getCanvasRect()` 返回值，或 `options.hostElement`/
 *   `options.canvas` 的 `getBoundingClientRect()`，实时读取）并按 `viewport 尺寸 / 矩形 CSS 尺寸`
 *   除以 CSS 缩放；取数优先级恒为 `x/y`（文档坐标原样）> `clientX/clientY` > `pageX/pageY`
 *   （文档坐标回退），`pageX/pageY` 永不优先于 `clientX/clientY`（前者含页面滚动）。DPR 不参与
 *   该映射（`clientX` 已是 CSS px，`getBoundingClientRect` 亦为 CSS px，乘/除 DPR 只会双缩放）。
 *   已由平台层归一化的 `x/y` 不重复扣偏移；显式配置 `viewportToDocument` 时由其全权映射、
 *   缺省纠偏不介入。宿主未配置矩形来源时 client 坐标按原样使用（与既有调用方一致）。
 *
 * ## 命中与层叠
 * 生产命中测试由统一核心 `air_hit_*` 命名空间（core ABI v2，`CAP_HIT_TEST = 0x100`）承担：
 * 桥把活文档树经 `hit1-pack.mjs` 打包为 HIT1 场景并调用 `hit-core-adapter.mjs`（`options.core` /
 * `unifiedCore` / `hitCore` 显式注入，或 `getCore` / `hitCoreProvider` 惰性提供；缺核心时命中
 * 失败关闭为无命中并累加 `stats.hitTestErrors`；旧 JS 命中测试 oracle 模块已退役，生产仅走 Rust `air_hit_*`）。
 * 布局矩形经 `options.getLayoutOf(node)` 或节点 `_layoutRect()`/`getBoundingClientRect()`
 * 与 `doc._layoutProvider` 读取；非零 zIndex 开启层叠上下文，按 [负 z → 常规流 → 正 z] + 前序树序决胜。
 * 无命中时事件目标回退为根元素；文本节点命中上溯到父元素。
 *
 * ## 变换命中（transform）
 * - 节点变换来自样式：`getStyleOf` 返回的普通样式对象 `transform`（矩阵/字符串）/`transformRef`，或
 *   StyleRecord（`node.styleRecord`）的 `TRANSFORM_REF` 句柄经 `options.sideTables`（对象或返回对象的函数）
 *   或 `options.getSideTables()` 解析（侧表键 `transform` / `transforms`：数组、TypedArray、Map、对象或函数）。
 *   每次命中测试实时解析 `getSideTables()`，便于样式解析器逐帧更新侧表。桥选项未提供侧表时回退到
 *   文档级 `doc._transformSideTables`（对象或返回对象的函数）；显式选项始终优先。
 * - 指针坐标先按节点变换的逆映射回未变换文档空间再判定布局盒（旋转/缩放/平移/斜切/矩阵组合精确判定，
 *   transform-origin 缺省 50% 50% 盒中心）；节点 `clipRect` 经变换后 AABB 与祖先裁剪求交；z-index 层叠、
 *   pointer-events 穿透、visibility 与文本上溯规则不变；无变换/恒等矩阵沿用原路径（结果不变）。
 * - 事件 `x`/`y` 与 `getState().lastHit.x/y` 始终是文档坐标（不因变换改写事件坐标）。
 *
 * ## 鼠标 / 指针双通道策略（显式声明）
 * - 指针事件是主通道：`pointerdown/move/up/cancel` 先按 air-vnode 事件系统派发（capture → target → bubble）。
 * - 当指针 `pointerType` 为 `mouse`（缺省）或 `pen` 且 `options.compatMouse !== false` 时，在主指针事件之后
 *   合成兼容鼠标事件：`pointerdown→mousedown`、`pointermove→mousemove`、`pointerup→mouseup`。
 *   - 主 `pointerdown` 调用 `preventDefault()` 后，该次按压序列的兼容鼠标事件被抑制；
 *     兼容鼠标事件上的 `preventDefault()` 不影响指针通道与 click 合成（它们是只读观察通道）。
 *   - `pointerType === 'touch'` 的指针事件不合成兼容鼠标事件。
 * - 显式到达的 `mousedown/move/up` 直接派发；若与刚合成的兼容鼠标事件同 `type/timeStamp/x/y/button`
 *   则视为宿主重复投递并忽略（计入 `stats.suppressedDuplicates`）。
 * - 事件类型缺省 `pointerType`：`pointer*`/`mouse*` 为 `mouse`，`touch*` 为 `touch`。
 *
 * ## 触摸 → 指针映射（显式声明）
 * - `touchstart/touchmove/touchend/touchcancel` 映射为 `pointerdown/pointermove/pointerup/pointercancel`，
 *   `pointerType: 'touch'`，`pointerId` 依次取 HostInputEvent 的 `pointerId`、原始触摸 `identifier`，
 *   再否则 0。原始 touch* 事件不重复派发。
 * - 触摸抬起（tap）在位移阈值内且 down/up 同目标时同样合成 click；触摸不产生兼容鼠标事件。
 * - 触摸的隐式指针捕获（Pointer Events 规范）：`pointerdown` 后该触摸点位被隐式捕获到按下
 *   目标，直到抬起/取消；后续 `pointermove`/`pointerup`/`pointercancel` 重定向到捕获目标。
 *   显式 `setPointerCapture` 覆盖隐式捕获；显式捕获被释放（`releasePointerCapture`、捕获节点
 *   脱离文档、或新 `pointerdown` 抢占）后，该次按压剩余部分不再回退隐式捕获而是裸命中
 *   （与规范「释放即结束捕获」一致，`hasPointerCapture` 亦随之变假）；直接对仅隐式捕获
 *   调用 `releasePointerCapture` 同样结束隐式捕获。隐式捕获生效期间再次 `setPointerCapture`
 *   仍可重新建立显式捕获。隐式捕获不派发 `got`/`lostpointercapture`，
 *   仅影响重定向口径（`stats.implicitCaptures` 计数）。
 * - 多指批次：单条 `touch*` 事件携带非空 `changedTouches` 数组时逐触点展开为多条指针事件
 *   （`touchstart`→多 `pointerdown`、`touchend/cancel`→多 `pointerup/pointercancel`）；
 *   仅含一个触点时同样展开（以该触点自身 identifier 与坐标为准，不采信可能不一致的顶层字段）。
 *   `handleInput` 返回值取首条失败即 false 的聚合口径（任一子事件被阻止则整体 false）。
 *   无 `changedTouches` 时回退单触点路径（顶层 identifier/x/y）。
 * - 平台契约依赖（air-platform 侧由 M536 处理）：当前 `air-platform/input-transform` 的
 *   `normalizePointerLike` 尚未透传 `pointerType`/`metaKey`/`deltaX`/`deltaMode`，`BrowserHost` 也只订阅
 *   `pointer*`/`wheel`/`key*` 而未转发 `touch*`。因此在平台补齐前，经真实 `BrowserHost` 到达的触摸会因
 *   缺少 `pointerType` 被当作 `mouse`（并按鼠标策略合成兼容鼠标事件）。本桥对直接传入带
 *   `pointerType: 'touch'` 的 `pointer*` 或 `touch*` 事件已按下列触摸策略处理；不在本桥内伪造平台字段。
 *
 * ## contextmenu 合成
 * - 右键（button 2）的 `pointerdown` / `mousedown`（mouse/pen 指针，未被阻止）之后向同一目标
 *   派发 `contextmenu`（bubbles/cancelable，button 2 / buttons 2）。触摸不产生 contextmenu。
 *   派发顺序：pointerdown → mousedown → contextmenu。外部直接投递的 `contextmenu` 输入事件
 *   被接受：无合成在途时直派（与 wheel 同口径）；与紧邻合成同目标/2s 窗口/8px 内的
 *   显式投递视为同一手势重复而吞掉（M828，两序均只派发一次，计 suppressedDuplicates）。
 * - `contextmenu` 与主按压事件的 `handleInput` 返回值互不影响：contextmenu 的
 *   `preventDefault()` 只体现在 contextmenu 自身的派发结果中，不计入主事件统计通道。
 *
 * ## click 合成
 * - 主按键（button 0）在 `pointerup` 时：若按下期间未超过 `clickThresholdPx`（默认 4px，按 doc 坐标的
 *   欧氏距离；移动过程中任一点超过阈值即永久标记 moved）、down/up 同目标（或指针捕获以捕获目标为准；
 *   M862：阈值内跨兄弟落到共同祖先时 click 目标升为共同祖先——与 Chrome「click 目标为最近共同
 *   祖先」一致；共同祖先须为元素、且非按下目标的祖先链外任意节点）、且 `pointerdown` 与
 *   `pointerup` 都未被 `preventDefault()`，则在 `pointerup`（以及兼容 `mouseup`）之后向 click 目标
 *   派发 `click`（bubbles/cancelable，`detail` 连续计数）。M1017：按下/抬起目标
 *   处于祖先-后代关系时 click 目标仍为二者最近共同（含）祖先（如按下按钮内 span、
 *   抬起于按钮空白处，click 冒泡至按钮监听者）；抬起目标为根元素回退（释放点无命中）
 *   时共同祖先视为释放点外，不合成。指针捕获生效时 click 目标恒为捕获元素，
 *   但抬起点已超出阈值（moved）时仍不合成（与无捕获同门控）；`pointercancel`
 *   永不合成 click/auxclick，捕获亦于 `pointerup` 后、click 目标决定前释放
 *   （但 click 目标仍取释放前的捕获目标）。
 *   `preventDefault` 门控（M1017 对齐）：主通道 `pointerdown`/`pointerup`
 *   （显式通道 `mousedown`/`mouseup`）被阻止时不合成 click/auxclick；
 *   兼容鼠标事件（`mousedown`/`mouseup` 由指针通道合成）上的
 *   `preventDefault()` 只读观察、不影响主通道与 click 合成——与浏览器中
 *   兼容鼠标事件为独立派发、click 由指针序列决定一致。
 * - 显式鼠标通道的 `mousedown→mouseup` 使用同一规则合成 click；`detail` 在同一目标、`clickIntervalMs`
 *   （默认 500ms）内且与上次点击落点距离 ≤ 链半径时递增，否则重置为 1（M799：链半径取
 *   `max(5px, clickThresholdPx)`，与 UI Events 双击近似 5px 对齐；阈值调大时仍胜出）。
 * - `dblclick`（M799）：同目标第二次连续主按键点击（`detail` 达 2）在 `click(2)` 之后向同一
 *   目标补发 `dblclick`（`detail` 2、bubbles/cancelable、button 0），第三击起不重复；click 被
 *   `preventDefault()` 不抑制 dblclick 派发（合成独立）。触摸链同样适用。
 * - `auxclick`（M799）：button 1/2（中/右键）按压未移动、未被阻止、down/up 同目标（或捕获）
 *   时在 `pointerup`/`mouseup` 之后向目标派发 `auxclick`（`detail` 1、bubbles/cancelable、对应
 *   button），不合成 `click`、无 checkbox/summary 默认动作，并作废主按键双击链。此前中/右键
 *   松开静默（含 `stats` 无计数）即本条补齐。
 *
 * ## 伪类与焦点
 * - hover：鼠标/笔的 `pointermove`/`pointerdown`/`mousemove`/`mousedown` 同步 `:hover` 到目标祖先链
 *   （含根元素）；指针捕获生效期间（鼠标/笔）hover 目标跟随捕获目标而非指针下的原始命中；
 *   `pointerup`/`pointercancel` 释放捕获后按释放点映射坐标的命中重新计算（落空则清空）。
 *   触摸按每个活动触摸指针记录当前目标：捕获生效时为捕获目标，否则为最近一次 down/move 的命中目标；
 *   触摸悬停取最近更新且仍有目标的活动触摸，触摸抬起/取消后回退到剩余触摸的目标，无剩余则清空
 *   （鼠标/笔 hover 链独立保留，此时恢复显示）。无命中且无捕获时 hover 清空。
 *   M862：`wheel` 与显式 `contextmenu` 输入同样在命中目标上惰性安装捕获 API（与 pointer/mouse
 *   通道同一 `ensureCaptureApiOnPath` + dispose 还原口径），使 `event.target.setPointerCapture`
 *   在仅 wheel/contextmenu 到达的元素上同样可用。
 *   边界事件（M743）：hover 通道切换时沿新旧链差分派发 `pointerover/out/enter/leave`
 *   与 `mouse*` 边界事件（over/out 冒泡、enter/leave 不冒泡；`relatedTarget` 指向新/旧
 *   目标），仅鼠标/笔通道生效（触摸无悬停边界事件）。派发在 `:hover` 伪类落定之后；
 *   与主事件的先后为 out/leave 先行、enter/over 随主事件后至（与浏览器 `pointerout`
 *   先于 `pointermove` 一致）。入链/离链祖先的 enter/leave 按树序（自顶向下 enters、
 *   自底向上 leaves）；`disconnect/dispose` 清空通道时补发 leaves。显式 `mouseup`
 *   同样按释放点命中对账 hover（与 `pointerup` 同口径，M773）；触摸按压临时劫持
 *   可见 hover 后松开时，鼠标链边界按差分补发（relatedTarget 指向触摸目标，
 *   M773）。
 *   M1486：静止指针下的 DOM/布局变化对账。`pointerup`（click 合成之后）与 `mouseup`
 *   末尾按最近一次鼠标/笔指针位置重跑命中，若指针下的目标链已变（例如点击菜单按钮
 *   后新页面/卡片在指针原位渲染出来，浏览器会在指针未移动时触发卡片 mouseenter）
 *   则走同一 out/leave/enter/over 差分；指针捕获生效或触摸劫持期间不改链。
 *   宿主也可在异步布局（帧驱动）后显式调用 `bridge.reconcileHover()`。
 *   `options.synthesizeHover === false` 关闭 hover 边界事件合成（`:hover` 伪类照常）。
 *   兼容 mouse 边界族与主兼容鼠标事件同口径合成（M743-R1）：指针通道仅当
 *   `pointerType` 为 mouse/pen、`compatMouse!==false` 且本次按压未被
 *   `compatSuppressed`（主 `pointerdown` 已 `preventDefault`）时派发；显式
 *   `mouse*` 通道为直派，不受该开关/抑制影响。pointer 族在鼠标/笔通道始终派发。
 *   兼容 mouse 边界事件不携带 `pointerId`/`pointerType`（与 `dispatchCompatMouse` 一致）。
 * - active：所有按下中的指针/鼠标按压目标祖先链并集同步 `:active`；按压释放/取消/断开时回收。
 * - focus：主按键（button 0 或触摸）`pointerdown`/`mousedown` 未被阻止时，把焦点移到命中目标的最近可聚焦
 *   祖先（含自身），无则让当前焦点元素失焦；派发 `blur`/`focus`（不冒泡、不可取消）并同步 `:focus`。
 *   焦点切换时对前一焦点元素无条件调用 `doc.setPseudoState(prev, 'focus', false)`（即使其 `_pseudo`
 *   未含 `focus`，例如外部 `node.focus()` 只改了 `activeElement`），保证 `:focus` 依赖样式获得
 *   `DIRTY.PSEUDO_CLASS`。桥在创建时（doc 支持 addEventListener）即挂文档捕获阶段的
 *   `blur`/`focus` 监听并保持到 `dispose()`，使外部 `node.blur()/focus()` 与首次程序化聚焦即时对账；
 *   每个被处理的输入与焦点切换也会对账。
 *   仅桥驱动的焦点切换（指针按压、Tab）在不冒泡的 `blur`/`focus` 之后附加冒泡的
 *   `focusout`/`focusin`（不可取消，`relatedTarget` 与对应事件一致；`focusout` 仅当焦点不归属
 *   原元素时派发，避免重入改焦后过期）。M722 收口：桥外的程序化 `node.focus()/blur()`
 *   同样完整——常驻捕获观察按 lastExternalFocusOwner 在目标派发前补齐本体事件的
 *   `relatedTarget`（blur→当前 activeElement、focus→前任归属者，前任为 body 时 null），
 *   切换时先给前任补发非冒泡 `blur`+冒泡 `focusout` 再走目标 `focus`/`focusin`，落定后
 *   补发冒泡对偶（不可取消，重入深度上限 8；重复 focus()/无归属 blur() 不合成对偶）。
 *   已知残差：祖先捕获在文档观察者之后 stopPropagation 时，本体不抵达目标而
 *   观察者已合成的对偶成为悬挂通知（浏览器中本体与对偶由同一 focusing steps
 *   派发、拦截只影响本体传播）；不绕过用户传播控制，伪类对账仍由
 *   handleInput 入口 reconcile 兜底。
 *   外部 `node.blur()/focus()` 或直接改 `doc.activeElement` 留下的过期 `focus` 伪类会被清除并入脏队列；
 *   `dispose()` 时移除该监听。
 * - 焦点环语义（M662，M671 模态提升、M687 同元素对账）：桥驱动焦点（指针按压、Tab）同步
 *   `:focus-visible`（按模态判定：Tab 键盘模态为真，指针/触摸模态为假；表单文本控件或
 *   contenteditable 在指针模态下也为真——与浏览器 heuristic 一致）与 `:focus-within`
 *   （新焦点元素祖先链）；失焦时对称清除。`:focus-visible` 挂在桥自己的焦点伪类通道上
 *   （同 setPseudoState / 同一跟踪集合对账），不改 air-vnode 查询侧 fallback
 *   （`:focus`/` :focus-visible` 均回退 activeElement）。
 *   模态 latch（M698 收口 M687 G1，对齐 Blink `MatchesFocusVisiblePseudoClass` / `HadKeyboardEvent`）：
 *   初始为键盘模态（浏览器初始 `LastFocusType` 非 mouse，程序化 focus 显示焦点环）。仅两类
 *   交互改写 latch：① 无 Ctrl/Alt/Meta 的 keydown（Shift 允许）置键盘模态，并在派发前即时提升
 *   当前焦点元素的 `:focus-visible`（keyup 不改写模态）；② 指针/鼠标按压真正把焦点移到可聚焦
 *   元素时（经 focusElement 的 pointer 通道，含同元素重压）置指针模态。单独的移动/悬停/抬起、
 *   滚轮与点击非可聚焦空白背景均不改写模态（保留原 latch）。外部程序化 `node.focus()/blur()`
 *   由常驻捕获监听即时 reconcile：按 latch 合成 `:focus-visible`（键盘模态或文本类控件为真，
 *   指针模态为假）与 `:focus-within`，不再恒无或滞后到下一次输入；带 Ctrl/Alt/Meta 的组合键
 *   不提升模态（Ctrl+A 保持指针模态，与 Blink KeyboardEventManager 一致）。文本类控件按
 *   `MayTriggerVirtualKeyboard` 口径：text 系 input、textarea、select、contenteditable 为真；
 *   checkbox/radio/range/color/file/button 系为假。
 *   M687 补齐：目标即当前焦点元素时按本次通道模态对账（含指针重按已键盘聚焦元素的降级）。
 * - 伪类同步一律走 `doc.setPseudoState(node, name, active)`（入队 `DIRTY.PSEUDO_CLASS` 脏位），
 *   hover/active 仅在集合进出时调用；`:focus` 的清除通知例外（见上）。
 * - scroll-into-view（M662）：桥驱动焦点（Tab 与指针按压）落地后，把新焦点元素滚动到其
 *   最近的可滚动祖先（overflow 非 visible 且有可滚动余量）与视口的可见区内（最小滚动，
 *   居中不放大）：优先调用滚动容器的 `scrollIntoView` 式钩子（节点自有 `scrollIntoView`
 *   方法不存在时按布局矩形写 `scrollTop/scrollLeft`，钳制到 [0, max]，仅写可写属性），
 *   容器无 scrollIntoView/布局信息时静默跳过。options.preventScroll=true 时跳过。
 *   air-vnode 节点的 scrollWidth/scrollHeight 恒等于 client 尺寸（无内容度量），余量
 *   由布局提供者矩形（内容盒 vs 容器盒）推导；无矩形信息时不滚动（不伪造）。
 *
 * ## 滚轮与触摸滚动（默认滚动链，M887）
 * - `wheel` 命中测试后向目标派发 `wheel`（bubbles/cancelable，含 `deltaX/deltaY/deltaMode` 与修饰键），
 *   无命中回退根元素；若输入自带已连接且可派发的 `target` 则优先派发到该 `target`（含仅传 target
 *   不传坐标场景）；`type: 'mousewheel'` 输入归一化为 `wheel` 派发并兼容 `wheelDeltaX/wheelDeltaY/wheelDelta`
 *   （符号取反），事件本身 `bubbles: true, cancelable: true`；不改变 hover/active/焦点，不合成兼容鼠标事件。
 * - 原始 `deltaX/deltaY/deltaMode` 原样透传（浏览器规范口径）；需要逻辑像素增量时调用
 *   `normalizeWheelDeltas(deltaX, deltaY, deltaMode, viewport)`（行 ×16、页 ×视口尺寸）。
 * - 默认滚动链（`options.defaultScroll !== false`，缺省启用）：`wheel` 未被
 *   `preventDefault()` 时，桥按浏览器「滚动链」语义把归一化逻辑像素增量作用到
 *   命中目标的最近可滚动祖先（含自身、含根元素）：逐轴从内向外找首个「overflow
 *   可滚动轴且当前偏移可向增量方向移动」的容器，消费该轴方向上能吃下的部分；
 *   全部可滚动轴的增量耗尽后继续向外传播，耗尽或归零即停。溢出余量按
 *   `scroll*` 属性与布局矩形估算（与 scroll-into-view 同口径）；容器写不进
 *   （只读/宿主自管）时视为该轴不可消费，继续外推。`overscroll-behavior`
 *   （单轴 `overscrollBehaviorX/Y` 优先于简写）为 `contain`（或 `none`，两者对
 *   滚动链同效）时，可滚动容器消费后不再把剩余增量传播到任何外层/`doc`
 *   元素（传播边界）；为 `auto`（缺省）时按链继续外传。`overflow: visible/clip`
 *   轴不参与任何消费。滚动落盘后向实际消费的容器派发无冒泡 `scroll` 事件
 *   （`bubbles: false, cancelable: false`，同 `scrollIntoView` 写入路径；宿主
 *   若自管滚动并在 `scroll*` 赋值时自行派发，桥不重复派发）。`handleInput`
 *   在已消费/已传播（含被 `contain` 边界截断）时仍返回 true；增量全被
 *   `preventDefault()` 阻止时返回 false（与既有口径一致，且 `preventDefault()` 在目标、祖先、
 *   `document` 或 `window`（`defaultView`）监听中调用均可阻断默认滚动）。
 * - 自定义默认滚动钩子：配置 `options.onDefaultScroll`（或 `options.defaultScrollHook`、函数形态的
 *   `options.defaultScroll`）后，未 `preventDefault()` 的 `wheel` 改调钩子 `(event, target, { deltaX, deltaY, deltaMode })`
 *   替代内建滚动链；事件一旦 `defaultPrevented === true`（含钩子内调 `ev.preventDefault()`），
 *   `handleInput` 返回 false。钩子自身返回 false（如已到滚动边界未滚动）不改写 `defaultPrevented`。
 *   `options.defaultScroll === false` 仍完全关闭默认滚动（钩子也不调用）。
 * - 触摸按压（`options.touchScroll !== false`，缺省启用）：touch 指针
 *   `pointerType === 'touch'` 的 `pointermove` 先经 `touch-action` 门控判定
 *   浏览器将接管的轴：`touch-action` 解析见 `parseTouchAction`（缺省 `auto`
 *   允许两轴；`manipulation` 等价 `pan-x pan-y pinch-zoom`，两轴皆开；
 *   `pan-x`/`pan-y` 方向变体按轴；`none` 全关）。按压目标（显式/隐式捕获
 *   生效时为捕获目标）到「该轴首个手势可滚动容器（含其自身）」链上任一元素
 *   声明禁止某轴时该轴被门控（浏览器语义：交集只取到实现该手势的滚动容器
 *   为止，其上的祖先不参与判定）；链上无该轴手势滚动容器时按普通
 *   `pointermove` 派发。位移方向选主导轴后，若
 *   该轴允许则整条按压序列被浏览器接管：先向按压目标派发 `pointercancel`
 *   （与浏览器一致，cancelable=false），随后按压在表项、捕获与 hover 链一并
 *   清理，剩余 `pointermove`/`up` 不再向原目标派发（序列结束），
 *   `handleInput` 返回 false；若该轴不允许（或位移未选出主导轴），按普通
 *   `pointermove` 派发（页面自行处理拖拽）。门控只作用于 touch 指针的
 *   `pointermove`（鼠标/笔与显式 mouse 通道、touchstart 本身不触发）。
 * - 纯函数出口：`parseTouchAction` / `parseOverscrollBehavior`
 *   （geometry.mjs，经 index.mjs 导出）供宿主/测试按同一口径解析样式字符串。
 *
 * ## 键盘（M909 key/code/keyCode 派生与状态跟踪）
 * - `keydown`/`keyup`/`keypress` 派发到 `doc.activeElement`（须可聚焦），否则回退 `doc.body`；事件冒泡到文档与
 *   `doc.defaultView`（经 air-vnode events.mjs 的 defaultView 路径）。`stopPropagation` /
 *   `stopImmediatePropagation` 由 air-vnode 分发 honored；`preventDefault()` 抑制
 *   Tab 移焦、Enter/Space 激活与 keypress 合成（见下）。
 * - key/code 规范化与互推：`key` 为空时按 `code` 推导（`KeyA`→`a`（Shift 时大写）、
 *   `Digit1`→`1`、`Space`→`' '`、箭头/`Enter`/`Tab`/`Escape` 等命名键同名）；
 *   `code` 为空时按 `key` 反推（`a`→`KeyA`、`1`/`!`→`Digit1`、`' '`→`Space`、箭头同名，
 *   `Shift`/`Control`/`Alt`/`Meta` 缺省左键位并按 `location` 精化为 `*Left`/`*Right`）。
 *   历史别名归一：`Spacebar`/`Space`（key）→`' '`、`Esc`→`Escape`、`Del`→`Delete`、
 *   `Ins`→`Insert`、`Left`/`Right`/`Up`/`Down`→`Arrow*`、`Return`→`Enter`。
 * - 遗留字段派生（游戏老代码大量读 `keyCode`/`which`）：按 `code` 优先、`key` 次之推导
 *   `keyCode`（箭头 37–40、空格 32、Enter 13、Tab 9、Escape 27、Backspace 8、字母 65–90、
 *   数字 48–57、小键盘 96–111、F1–F12 112–123、标点美式布局码等）；`keydown`/`keyup` 的
 *   `which` 与 `keyCode` 一致、`charCode` 为 0（宿主显式整数优先）；`keypress` 的
 *   `charCode`/`keyCode`/`which` 均为字符码（单字符 `charCodeAt(0)`、Enter 13）。
 *   宿主显式提供的有限整数 `keyCode`/`which`/`charCode` 优先于派生值（裁剪到合法域外才派生）。
 * - `location`：宿主显式值（0 标准 / 1 左 / 2 右 / 3 小键盘）优先，否则按 `code`
 *   推导（`Numpad*`→3、` *Right`→2、` *Left`→1、其余 0）。
 * - `repeat`：宿主显式 `repeat` 优先；否则按按下集推导（同键在已按下集中的
 *   `keydown` 自动重复为 true，首次 `keydown`、`keyup` 恒 false，`keypress` 按同
 *   按压内的重复次序推导）。按下集以规范化后的 `code`（缺失时 `key`）为身份，
 *   `keyup` 未带 `code` 时按 `key` 回退命中，下按/抬起/`disconnect`/`dispose` 维护。
 * - 修饰键状态跟踪：事件的 `ctrlKey`/`shiftKey`/`altKey`/`metaKey` 取宿主标志与
 *   按下集推导（Shift/Control/Alt/Meta 自己在集中）的并集——宿主漏报修饰键时
 *   按下 Shift 后的字母仍报 `shiftKey`；`Shift` 的 `keyup` 先退集再推导，与浏览器一致。
 *   事件附 `getModifierState(name)`（Shift/Control/Alt/Meta/AltGraph/CapsLock/
 *   NumLock/ScrollLock/Function，其余 false；lock 状态取宿主 `capsLock`/`numLock`/
 *   `scrollLock` 布尔，缺失为 false）。Tab 方向、模态提升与 radio 箭头门用生效后修饰键。
 * - `keypress` 合成（Chrome 次序 keydown→keypress→keyup）：可打印键（单字符
 *   key 或 Enter／空格）且无 Ctrl/Meta/Alt、`keydown` 未被阻止时在 `keydown` 后
 *   合成 `keypress`（`repeat` 随 `keydown`）；箭头/Tab/Escape/F 键/退格不合成。
 *   宿主已显式转发 `keypress`（如原生 window 监听转发）时，按单次 `keydown`
 *   一个已合成名额吞掉紧随的同键显式 `keypress`（计 `stats.suppressedDuplicates`），
 *   避免双发；无合成在途的显式 `keypress` 直派；`keydown` 被阻止后同按压的显式
 *   `keypress` 同样吞掉（浏览器语义）。显式与合成 `keypress` 目标/冒泡与 `keydown` 同口径。
 * - `Tab` / `Shift+Tab`（keydown 未被阻止时）：按 Tab 顺序循环移动焦点（正值 tabindex 优先，其后 DOM 序；
 *   跳过 disabled/hidden/样式隐藏与负 tabindex），派发 blur/focus 并同步 `:focus`。
 * - `Enter`（keydown 未被阻止且非 repeat）在链接/按钮/summary/role=button 上合成 click
 *   （`detail: 0`、`fromKeyboard: true`）；checkbox/radio 上 Enter 不切换（浏览器行为）。
 *   空格在 **keyup** 时合成 click（keydown 未被阻止且非 repeat、抬起时焦点未易主才激活）：
 *   作用于 button/role=button/checkbox/radio，不作用于链接（M722 对齐浏览器时序分工）。
 *   M722：click 目标为 details 的首个 summary 子元素时，在 click 派发后切换其
 *   `details` 父元素的 `open` 属性（有则删、无则置空串），对齐浏览器 summary 激活；
 *   click 被 preventDefault 时不切换。
 *
 * ## 指针捕获
 * - 显式释放触摸按压上的捕获后隐式捕获不再复活（见上文触摸映射），下文「后续重定向」
 *   恒指「显式捕获存活期间」。
 * - `bridge.setPointerCapture(pointerId, node)` / `releasePointerCapture(pointerId, node?)` /
 *   `hasPointerCapture(pointerId, node?)`；被指针派发路径触及的元素也会惰性获得同名便捷方法
 *   （如 `event.target.setPointerCapture(event.pointerId)`），dispose 时按安装前保存的自有属性描述符
 *   恢复节点（原本没有的删除，原本已有的恢复原描述符）；三种方法本已齐全的节点不接管。
 *   宽严口径：允许在按压之外预置/切换捕获（不抛 NotFoundError）；节点未接入文档或 pointerId 非法返回
 *   false；`releasePointerCapture(pointerId, node)` 的 node 与当前捕获元素不符时返回 false（不抛错）。
 * - 捕获生效时，该 pointerId 后续 `pointermove/pointerup/pointercancel` 一律重定向到捕获元素；
 *   捕获元素脱离文档则自动释放。捕获设置/释放/自动释放派发 `gotpointercapture`/`lostpointercapture`
 *   （bubbles=true, cancelable=false，按树冒泡到文档与 defaultView）。`pointerup`/`pointercancel` 后的
 *   自动释放、同 pointerId 新 `pointerdown` 抢占、捕获节点脱离文档后的惰性释放、`disconnect()` 与
 *   `dispose()` 清理捕获都走同一释放路径派发 `lostpointercapture`。例外：捕获节点已脱离文档时
 *   `lostpointercapture` 按规范改在文档上派发（不投递到脱离节点）；节点不可派发或捕获通知嵌套超过
 *   深度上限时跳过派发。
 *
 * ## 返回值约定
 * - `handleInput(event)` 返回 true 表示事件类型被识别、已按上述策略处理且主事件未被 `preventDefault()`；
 *   返回 false 表示入参非法、类型未知、重复鼠标事件被忽略、主事件被 `preventDefault()` 或桥已 dispose。
 *   被抑制的兼容鼠标事件、点击合成结果与明细统计见 `getState().stats`。
 * - `connect()` / `disconnect()` / `dispose()` 首次生效返回 true，重复或已终止状态返回 false。
 *
 * ## 生命周期
 * - `connect()` 订阅 `platform.onInput`（重复调用返回 false）；`disconnect()` 取消订阅并清理瞬态状态
 *   （按压表、捕获、hover/active 伪类），可再次 connect。
 * - `dispose()` 终止：断开订阅、清理瞬态状态并移除安装到节点上的捕获便捷方法；之后 `handleInput`
 *   返回 false、`connect` 返回 false（不抛错）。
 * - `getState()` 返回状态与统计快照（数组与统计对象均为副本，修改返回值不影响桥内部状态）。
 *
 * ## 指针位移与共合并/预测事件（M960）
 * - 指针事件（`pointer*`、`gotpointercapture`/`lostpointercapture`）与鼠标事件（`mousedown/move/up`、
 *   `click`/`dblclick`/`auxclick`/`contextmenu` 及兼容鼠标族）携带 `movementX`/`movementY`（文档坐标系增量）。
 *   按 pointerId 分别记录上一次已派发移动事件（或按下点）的文档坐标：`pointerdown`/`mousedown`
 *   记录基线且自身 `movementX`/`movementY` 为 0；后续 `pointermove` 为当前位置减该 pointerId
 *   上次记录位置（无基线的新 pointerId 首移为 0）；指针通道合成的兼容 `mousemove` 直接复用本次
 *   `pointermove` 的位移值，不二次推进基线。显式鼠标通道（`handleMouseMove`）使用独立的鼠标设备键，
 *   与指针按压共享既有重复投递去重且不互相污染基线。`pointerup`/`pointercancel`（含 touch-action
 *   手势接管取消与手势取消残留序列收口）清除该 pointerId 记录，位置表上限 64 项按最旧淘汰，
 *   `disconnect`/`dispose` 清空。
 * - 指针事件附非枚举 `getCoalescedEvents()` / `getPredictedEvents()`：宿主未提供共合并/预测批次，
 *   每次调用返回新的单元素数组（元素为当前事件对象的浅快照副本），调用方修改返回数组或元素不污染后续调用。
 */

import { VEvent } from '../air-vnode/events.mjs';
import { OVERFLOW } from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import {
  elementChainOf, normalizeRect, normalizeViewport, normalizeWheelDeltas,
  parseOverscrollBehavior, parseTouchAction,
} from './geometry.mjs';
import {
  defaultHitLayoutOf, defaultHitStyleOfNode, readHitStyleExclusion,
} from './hit1-pack.mjs';
import { createHitCoreAdapter } from './hit-core-adapter.mjs';
import {
  collectRadioGroupMembers, firstSummaryChildOf,
  isActivatableElement, isDisabledForInteraction, isFocusableElement,
  isLabelableElement, nearestFocusable, nextTabTarget, tabIndexAttribute,
} from './focus.mjs';

export const DEFAULT_CLICK_THRESHOLD_PX = 4;
export const DEFAULT_CLICK_INTERVAL_MS = 500;
export const COMPAT_MOUSE_POINTER_TYPES = Object.freeze(['mouse', 'pen']);
export const POINTER_EVENT_TYPES = Object.freeze(['pointerdown', 'pointermove', 'pointerup', 'pointercancel']);
export const MOUSE_EVENT_TYPES = Object.freeze(['mousedown', 'mousemove', 'mouseup']);
export const TOUCH_EVENT_TYPES = Object.freeze(['touchstart', 'touchmove', 'touchend', 'touchcancel']);
export const TOUCH_TO_POINTER_MAP = Object.freeze({
  touchstart: 'pointerdown',
  touchmove: 'pointermove',
  touchend: 'pointerup',
  touchcancel: 'pointercancel',
});
export const BRIDGE_INPUT_TYPES = Object.freeze([
  ...POINTER_EVENT_TYPES,
  ...MOUSE_EVENT_TYPES,
  ...TOUCH_EVENT_TYPES,
  'wheel',
  'mousewheel',
  'contextmenu',
  'keydown',
  'keyup',
  'keypress',
]);

export const KEY_EVENT_TYPES = Object.freeze(['keydown', 'keyup', 'keypress']);

// M960：位移基线表上限（pointerId / 显式鼠标设备键 → 上次记录坐标），防长会话累积泄漏。
const MOVEMENT_TRACKER_MAX_ENTRIES = 64;
const EXPLICIT_MOUSE_MOVEMENT_KEY = 'mouse:explicit';
const POINTER_FAMILY_TYPES = new Set([
  ...POINTER_EVENT_TYPES,
  'gotpointercapture',
  'lostpointercapture',
]);

// M909：键盘事件字段派生表。keyName 归一键名 -> keyCode（UI Events 遗留码）。
const KEY_NAME_TO_KEYCODE = new Map(Object.entries({
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19,
  CapsLock: 20, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, NumLock: 144, ScrollLock: 145, PrintScreen: 44, ContextMenu: 93,
  '0': 48, '1': 49, '2': 50, '3': 51, '4': 52, '5': 53, '6': 54, '7': 55, '8': 56, '9': 57,
  ';': 186, ',': 188, '.': 190, '/': 191, '`': 192, '[': 219, '\\': 220, ']': 221, "'": 222,
  '-': 189, '=': 187,
}));

// M909：code -> keyCode（物理键位优先于 key，布局无关）。
const CODE_TO_KEYCODE = new Map(Object.entries({
  Backspace: 8, Tab: 9, Enter: 13, NumpadEnter: 13, ShiftLeft: 16, ShiftRight: 16,
  ControlLeft: 17, ControlRight: 17, AltLeft: 18, AltRight: 18, Pause: 19, CapsLock: 20,
  Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  MetaLeft: 91, MetaRight: 92, ContextMenu: 93, PrintScreen: 44,
  Semicolon: 186, Comma: 188, Period: 190, Slash: 191, Backquote: 192,
  BracketLeft: 219, Backslash: 220, BracketRight: 221, Quote: 222,
  Minus: 189, Equal: 187, NumLock: 144, ScrollLock: 145,
  NumpadMultiply: 106, NumpadAdd: 107, NumpadSubtract: 109, NumpadDecimal: 110, NumpadDivide: 111,
}));

// key 归一 -> code（无 code 时反推；数字与符号按美式布局映射到 Digit 行）。
const KEY_NAME_TO_CODE = new Map(Object.entries({
  Backspace: 'Backspace', Tab: 'Tab', Enter: 'Enter', Escape: 'Escape', ' ': 'Space',
  PageUp: 'PageUp', PageDown: 'PageDown', End: 'End', Home: 'Home',
  ArrowLeft: 'ArrowLeft', ArrowUp: 'ArrowUp', ArrowRight: 'ArrowRight', ArrowDown: 'ArrowDown',
  Insert: 'Insert', Delete: 'Delete', CapsLock: 'CapsLock', NumLock: 'NumLock',
  ScrollLock: 'ScrollLock', PrintScreen: 'PrintScreen', ContextMenu: 'ContextMenu', Pause: 'Pause',
  Shift: 'ShiftLeft', Control: 'ControlLeft', Alt: 'AltLeft', Meta: 'MetaLeft',
  '0': 'Digit0', '1': 'Digit1', '2': 'Digit2', '3': 'Digit3', '4': 'Digit4',
  '5': 'Digit5', '6': 'Digit6', '7': 'Digit7', '8': 'Digit8', '9': 'Digit9',
  '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5',
  '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0',
  '-': 'Minus', '_': 'Minus', '=': 'Equal', '+': 'Equal',
  '[': 'BracketLeft', '{': 'BracketLeft', ']': 'BracketRight', '}': 'BracketRight',
  '\\': 'Backslash', '|': 'Backslash', ';': 'Semicolon', ':': 'Semicolon',
  "'": 'Quote', '"': 'Quote', ',': 'Comma', '<': 'Comma', '.': 'Period', '>': 'Period',
  '/': 'Slash', '?': 'Slash', '`': 'Backquote', '~': 'Backquote',
}));

// 命名键 key -> 首选 code（code 缺失时由 key 推导；字母/单字符回退在函数内）。
const NAMED_KEY_TO_CODE = new Map();
for (const [k, v] of KEY_NAME_TO_CODE) {
  if (k.length > 1) NAMED_KEY_TO_CODE.set(k, v);
}

const KEY_ALIASES = new Map(Object.entries({
  Spacebar: ' ', Space: ' ', Esc: 'Escape', Del: 'Delete', Ins: 'Insert',
  Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown',
  Return: 'Enter', CR: 'Enter', LF: 'Enter',
  ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Control', ControlRight: 'Control',
  AltLeft: 'Alt', AltRight: 'Alt', MetaLeft: 'Meta', MetaRight: 'Meta',
  CapsLock: 'CapsLock', NumLock: 'NumLock', ScrollLock: 'ScrollLock',
  Scroll: 'ScrollLock', Win: 'Meta',
}));

function normalizeKeyName(key, shiftKey) {
  if (typeof key !== 'string' || key === '') return '';
  const mapped = KEY_ALIASES.get(key);
  if (mapped !== undefined) return mapped;
  // 单字符大小写由宿主 key 值本身承载（Shift 按下时宿主发大写）；不在此改写，
  // 仅 code-only 推导时按 shiftKey 定大小写（见 deriveKeyFromCode）。
  return key;
}

function explicitLegacyInt(value) {
  const v = finiteOrNull(value);
  if (v !== null) return Math.trunc(v);
  return null;
}

function deriveKeyCodeFromKey(key, code) {
  // code 优先（布局无关）：字母/数字/小键盘/F 键在 code 表外按模式推导。
  if (typeof code === 'string' && code.length > 0) {
    const direct = CODE_TO_KEYCODE.get(code);
    if (direct !== undefined) return direct;
    let m = /^Key([A-Z])$/.exec(code);
    if (m) return m[1].charCodeAt(0);
    m = /^Digit(\d)$/.exec(code);
    if (m) return 48 + Number(m[1]);
    m = /^Numpad(\d)$/.exec(code);
    if (m) return 96 + Number(m[1]);
    m = /^F(\d{1,2})$/.exec(code);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 12) return 111 + n;
    }
    if (code === 'IntlBackslash') return 226;
    if (code.startsWith('Numpad')) return 0;
  }
  if (typeof key === 'string' && key.length > 0) {
    const named = KEY_NAME_TO_KEYCODE.get(key);
    if (named !== undefined) return named;
    if (key.length === 1) {
      const ch = key;
      if (ch >= 'a' && ch <= 'z') return ch.toUpperCase().charCodeAt(0);
      if (ch >= 'A' && ch <= 'Z') return ch.charCodeAt(0);
      if (ch >= '0' && ch <= '9') return 48 + Number(ch);
      const byChar = KEY_NAME_TO_KEYCODE.get(ch);
      if (byChar !== undefined) return byChar;
      return ch.charCodeAt(0);
    }
  }
  return 0;
}

function deriveCodeFromKey(key, location) {
  if (typeof key !== 'string' || key === '') return '';
  if (key.length === 1) {
    if (key >= 'a' && key <= 'z') return 'Key' + key.toUpperCase();
    if (key >= 'A' && key <= 'Z') return 'Key' + key;
    const mapped = KEY_NAME_TO_CODE.get(key);
    if (mapped !== undefined) return mapped;
    return '';
  }
  if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') {
    if (location === 2) return `${key}Right`;
    return `${key}Left`;
  }
  const named = NAMED_KEY_TO_CODE.get(key);
  return named !== undefined ? named : '';
}

function deriveKeyFromCode(code, shiftKey) {
  if (typeof code !== 'string' || code === '') return '';
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return shiftKey ? m[1] : m[1].toLowerCase();
  m = /^Digit(\d)$/.exec(code);
  if (m) return m[1];
  m = /^Numpad(\d)$/.exec(code);
  if (m) return m[1];
  m = /^F(\d{1,2})$/.exec(code);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 24) return `F${n}`;
    return '';
  }
  if (code === 'Space') return ' ';
  if (code === 'NumpadEnter') return 'Enter';
  if (code.startsWith('Shift')) return 'Shift';
  if (code.startsWith('Control')) return 'Control';
  if (code.startsWith('Alt')) return 'Alt';
  if (code.startsWith('Meta')) return 'Meta';
  if (code === 'Semicolon') return shiftKey ? ':' : ';';
  if (code === 'Comma') return shiftKey ? '<' : ',';
  if (code === 'Period') return shiftKey ? '>' : '.';
  if (code === 'Slash') return shiftKey ? '?' : '/';
  if (code === 'Backquote') return shiftKey ? '~' : '`';
  if (code === 'BracketLeft') return shiftKey ? '{' : '[';
  if (code === 'BracketRight') return shiftKey ? '}' : ']';
  if (code === 'Backslash') return shiftKey ? '|' : '\\';
  if (code === 'Quote') return shiftKey ? '"' : "'";
  if (code === 'Minus') return shiftKey ? '_' : '-';
  if (code === 'Equal') return shiftKey ? '+' : '=';
  if (code === 'NumpadMultiply') return '*';
  if (code === 'NumpadAdd') return '+';
  if (code === 'NumpadSubtract') return '-';
  if (code === 'NumpadDecimal') return '.';
  if (code === 'NumpadDivide') return '/';
  if (code === 'IntlBackslash') return '\\';
  if (NAMED_KEY_TO_CODE.has(code)) return code;
  if (code === 'ArrowLeft' || code === 'ArrowUp' || code === 'ArrowRight' || code === 'ArrowDown'
    || code === 'Enter' || code === 'Tab' || code === 'Escape' || code === 'Backspace'
    || code === 'Delete' || code === 'Insert' || code === 'Home' || code === 'End'
    || code === 'PageUp' || code === 'PageDown' || code === 'CapsLock' || code === 'NumLock'
    || code === 'ScrollLock' || code === 'PrintScreen' || code === 'ContextMenu' || code === 'Pause') {
    return code;
  }
  return '';
}

function deriveLocation(code, key) {
  if (typeof code === 'string' && code.length > 0) {
    if (code.startsWith('Numpad')) return 3;
    if (code.endsWith('Right')) return 2;
    if (code.endsWith('Left')) return 1;
    return 0;
  }
  // 无 code 时按原始 key 文本（ShiftLeft 等别名）粗推，规范化后传入的 key 多为命名键恒 0。
  if (typeof key === 'string' && (key === 'ShiftRight' || key === 'ControlRight' || key === 'AltRight' || key === 'MetaRight')) return 2;
  if (typeof key === 'string' && (key === 'ShiftLeft' || key === 'ControlLeft' || key === 'AltLeft' || key === 'MetaLeft')) return 1;
  return 0;
}

function isModifierKeyName(key) {
  return key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta';
}

function isPrintableKeypressKey(key) {
  if (typeof key !== 'string' || key === '') return false;
  if (key === 'Enter') return true;
  return key.length === 1;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function distanceBetween(ax, ay, bx, by) {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}

function defaultButtonsFor(phase, button) {
  if (phase === 'pointerdown' || phase === 'mousedown') {
    if (button === 1) return 4;
    if (button === 2) return 2;
    if (button === 3) return 8;
    if (button === 4) return 16;
    return 1;
  }
  return 0;
}

function defineHiddenMethod(target, name, value) {
  Object.defineProperty(target, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

function isMouseCompatiblePointer(pointerType, compatEnabled) {
  return compatEnabled && COMPAT_MOUSE_POINTER_TYPES.includes(pointerType);
}

/**
 * 创建 air-input 输入桥。
 * @param {{
 *   doc: object,
 *   platform?: object,
 *   viewport?: object|(() => object),
 *   getViewport?: () => object,
 *   getLayoutOf?: (node: object) => any,
 *   getStyleOf?: (node: object) => any,
 *   boxExtrasOf?: (node: object) => any,
 *   getBoxExtras?: (node: object) => any,
 *   sideTables?: object | (() => object),
 *   getSideTables?: () => object,
 *   core?: object,
 *   unifiedCore?: object,
 *   hitCore?: object,
 *   getCore?: () => object|null,
 *   hitCoreProvider?: () => object|null,
 *   viewportToDocument?: (x: number, y: number, ctx: { viewport: object, event: any }) => any,
 *   canvasRectOf?: () => ({ left?: number, top?: number, width?: number, height?: number } | null),
 *   getCanvasRect?: () => ({ left?: number, top?: number, width?: number, height?: number } | null),
 *   hostElement?: object,
 *   canvas?: object,
 *   clickThresholdPx?: number,
 *   clickIntervalMs?: number,
 *   compatMouse?: boolean,
 *   synthesizeHover?: boolean,
 *   defaultScroll?: boolean | ((event: object, target: object, deltas: { deltaX: number, deltaY: number, deltaMode: number }) => any),
 *   onDefaultScroll?: (event: object, target: object, deltas: { deltaX: number, deltaY: number, deltaMode: number }) => any,
 *   defaultScrollHook?: (event: object, target: object, deltas: { deltaX: number, deltaY: number, deltaMode: number }) => any,
 *   touchScroll?: boolean,
 *   now?: () => number,
 * }} [options]
 */
export function createAirInputBridge(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const doc = opts.doc;
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('createAirInputBridge requires { doc }');
  }
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const clickThresholdPx = nonNegativeNumber(opts.clickThresholdPx, DEFAULT_CLICK_THRESHOLD_PX);
  const clickIntervalMs = nonNegativeNumber(opts.clickIntervalMs, DEFAULT_CLICK_INTERVAL_MS);
  const compatEnabled = opts.compatMouse !== false;
  // M1486：hover 边界事件合成开关（缺省开启；关闭时 :hover 伪类跟踪不变）。
  const synthesizeHoverEnabled = opts.synthesizeHover !== false;
  const customLayoutOf = typeof opts.getLayoutOf === 'function' ? opts.getLayoutOf : null;
  const customStyleOf = typeof opts.getStyleOf === 'function' ? opts.getStyleOf : null;
  const viewportToDocument = typeof opts.viewportToDocument === 'function' ? opts.viewportToDocument : null;
  // M1280：宿主画布矩形来源（client 坐标纠偏）。canvasRectOf/getCanvasRect 优先，
  // 其次 hostElement/canvas 元素自身 getBoundingClientRect()；每次映射实时读取，
  // 页面滚动/缩放后偏移变化即时生效。未配置任一来源时不做纠偏（既有口径）。
  const canvasRectOfOption = typeof opts.canvasRectOf === 'function'
    ? opts.canvasRectOf
    : (typeof opts.getCanvasRect === 'function' ? opts.getCanvasRect : null);
  const hostRectElement = (opts.hostElement && typeof opts.hostElement === 'object')
    ? opts.hostElement
    : ((opts.canvas && typeof opts.canvas === 'object') ? opts.canvas : null);
  const getSideTablesOption = typeof opts.getSideTables === 'function' ? opts.getSideTables : null;
  const sideTablesOption = opts.sideTables !== undefined ? opts.sideTables : null;
  const getStyleRecordV2SideTablesOption = typeof opts.getStyleRecordV2SideTables === 'function'
    ? opts.getStyleRecordV2SideTables
    : null;
  const styleRecordV2SideTablesOption = opts.styleRecordV2SideTables !== undefined
    ? opts.styleRecordV2SideTables
    : null;
  const boxExtrasOption = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getBoxExtras === 'function' ? opts.getBoxExtras : null);
  const getStyleRecordV2Option = typeof opts.getStyleRecordV2 === 'function'
    ? opts.getStyleRecordV2
    : null;
  // Production hit-testing authority: the unified core `air_hit_*` namespace
  // (core ABI v2, CAP_HIT_TEST). An explicit core handle is validated eagerly
  // (fail-closed: invalid / missing CAP_HIT_TEST throws a typed
  // HitCoreAdapterError); a provider callback is resolved lazily per hit test
  // (the web boot creates the bridge before the core is loaded); without a
  // core, hit tests fail closed (no hit, error counter increments). The legacy
  // JS hit-test oracle module was retired; production uses Rust `air_hit_*`.
  const coreOption = opts.core !== undefined ? opts.core
    : (opts.unifiedCore !== undefined ? opts.unifiedCore
      : (opts.hitCore !== undefined ? opts.hitCore : null));
  const getCoreOption = typeof opts.getCore === 'function'
    ? opts.getCore
    : (typeof opts.hitCoreProvider === 'function'
      ? opts.hitCoreProvider
      : (typeof opts.coreProvider === 'function' ? opts.coreProvider : null));
  let hitAdapter = null;
  let hitAdapterCore = null;
  if (coreOption !== null && coreOption !== undefined) {
    hitAdapter = createHitCoreAdapter({ core: coreOption });
  }
  // M662：preventScroll=true 时桥驱动焦点不做 scroll-into-view（对齐 FocusOptions.preventScroll）。
  const preventScrollOnFocus = opts.preventScroll === true;
  // M887：默认滚动链（wheel）与 touch-action 手势接管门控开关（缺省启用）。
  const defaultScrollEnabled = opts.defaultScroll !== false;
  const wheelScrollHook = typeof opts.onDefaultScroll === 'function'
    ? opts.onDefaultScroll
    : (typeof opts.defaultScrollHook === 'function'
      ? opts.defaultScrollHook
      : (typeof opts.defaultScroll === 'function' ? opts.defaultScroll : null));
  const touchScrollEnabled = opts.touchScroll !== false;

  const stats = {
    received: 0, handled: 0, ignored: 0, invalid: 0, errors: 0,
    pointerdown: 0, pointermove: 0, pointerup: 0, pointercancel: 0,
    mousedown: 0, mousemove: 0, mouseup: 0,
    touchstart: 0, touchmove: 0, touchend: 0, touchcancel: 0,
    wheel: 0, contextmenu: 0, keydown: 0, keyup: 0, keypress: 0,
    clicks: 0, keyboardClicks: 0, dblclicks: 0, auxclicks: 0, compatMouse: 0, suppressedDuplicates: 0,
    wheelScrolled: 0, scrollEvents: 0, touchScrollCancels: 0,
    hitTests: 0, hits: 0, misses: 0, hitTestErrors: 0,
    focusChanges: 0, blurChanges: 0, tabMoves: 0,
    captureSets: 0, captureReleases: 0, implicitCaptures: 0,
    connects: 0, disconnects: 0, disposes: 0,
  };

  const state = {
    connected: false,
    disposed: false,
    unsubscribe: null,
    presses: new Map(),
    captures: new Map(),
    // 显式捕获曾在当前触摸按压上建立又释放的 pointerId：该次按压剩余部分禁止回退隐式捕获。
    implicitSuppressed: new Set(),
    // M887：已被 touch-action 手势接管取消（pointercancel 收口）的 touch pointerId：
    // 该序列残留 move/up/cancel 一律吞掉（不再向原目标派发），抬起/取消时清理；
    // 同 identifier 的新 pointerdown 亦清理（宿主复用 id）。
    touchScrollCancelled: new Set(),
    pointerTypes: new Map(),
    movementPositions: new Map(),
    duplicateMouse: new Map(),
    captureApi: new Map(),
    lastHit: null,
    lastClick: null,
    lastEvent: null,
  };
  let hoverSet = new Set();
  let hoverChain = [];
  let mouseHoverChain = [];
  // M743：已向场景派发边界事件的 hover 目标链（鼠标/笔通道，与触摸通道分离），
  // 用于在 hover set/chain 落定后差分派发 pointer/mouse enter/leave/over/out。
  let boundaryChain = [];
  // M773：最近一次触摸劫持期间的可见 hover 链（触摸自身无边界事件）；松开恢复
  // 鼠标链时作恢复边界的旧目标（relatedTarget 来源），恢复后清空。
  let touchHoverChain = [];
  // M1486：最近一次鼠标/笔指针的文档坐标与通道信息（静止指针下 DOM/布局变化后的
  // hover 对账用，见 reconcileHover）。
  let lastHoverPointer = null;
  let boundaryDepth = 0;
  const touchHoverOrder = [];
  const bridgeFocusNodes = new Set();
  // M662 焦点环：桥自己设置过 focus-visible/focus-within 的元素（与 focus 同集合对账）。
  const bridgeVisibleNodes = new Set();
  const bridgeWithinNodes = new Set();
  // 文档级输入模态 latch（M698，对齐 Blink HadKeyboardEvent / LastFocusType）：
  // 初始 'keyboard'；无 Ctrl/Alt/Meta 的 keydown（含 Shift）置 'keyboard'；仅当
  // 指针/鼠标按压把焦点移到可聚焦元素（focusElement 的 pointer 通道）置 'pointer'。
  // 悬停/移动/抬起/滚轮、背景按压与 keyup 不改写模态。决定外部程序化 focus() 的
  // :focus-visible 合成与文本类控件的常显环。
  let lastFocusModality = 'keyboard';
  let labelActivationDepth = 0;
  let focusObserverAttached = false;
  let syntheticFocusPairDepth = 0;
  // M799：连续点击计数（dblclick/auxclick 合成）。detail 链沿用 nextClickDetail，
  // 双击/辅助点击在 click 之后按规范次序补发（detail 2 / 任意键），并带
  // 上次可点击按压的 button 与落点。
  // M862：删除死状态 lastClickButton（仅写不读）。双击链失效已由 state.lastClick
  // 在 auxclick 合成分支置 null 完成；button 记账不参与 detail 计算，无需保留。
  // let lastClickButton = null;（已移除）
  // M828（rev round2 改 bind-to-press）：contextmenu 合成去重按「按压」绑定，
  // 不按 channel+2s 窗——旧按 channel 一条记录的账本会把 2s 内的独立右击
  // 手势误吞（S1/S3/S6 回归）。改为账本条目挂在按压对象上：
  // ctxMenuDelivered（本按压的 contextmenu 已派发过，合成/显式任一序）、
  // ctxMenuUnmatchedExplicit（按压在表时显式先派发的记录，紧随合成跳过）。
  // 按压释放/取消（pointerup/mouseup/pointercancel）即随 state.presses 删除
  // 一并失效，发布后的独立显式 contextmenu 不再被旧记录吞掉。
  const CTX_MENU_DEDUP_MAX_PX = 8;
  // M722：外部程序化 focus()/blur() 的追踪态（收口 bridge.mjs 旧「已知边界」）。
  // lastExternalFocusOwner：桥外最后观察到的真实焦点归属者（元素或 body/null），
  // 用于在捕获阶段为外部 focus/blur 补 relatedTarget 并在派发后合成冒泡对偶。
  // externalFocusPairDepth：合成对偶派发期间的重入深度上限（与桥驱动对齐 8）。
  let lastExternalFocusOwner = null;
  let externalFocusPairDepth = 0;
  // M722：Space keydown 记下待激活元素，keyup 时（未被阻止且焦点未易主）才合成 click。
  let spacePressPending = null;
  // M909：键盘按下集与 keypress 合成名额。条目另存 kb.code（派生后物理 code）供
  // 跨身份形态（key-down/code-up 互混）解析命中，见 resolveKeyPress。
  const keyPressStack = [];
  let keypressSlot = null;
  // M909r3：按下集存活至匹配 keyup 或断开/销毁，不再按代际驱逐（repeat 由
  // 「条目仍在集内」判定，与浏览器 held 集语义对齐，见 isLivePressEntry）。
  let activeSet = new Set();
  let activeChain = [];
  let captureNoticeDepth = 0;

  // 指针热路径复用 scratch（均为桥内部纯中间对象，不返回给外部；按调用深度隔离 norm 防重入）。
  const normScratchPool = [];
  let normScratchDepth = 0;
  const pointerIdentityScratch = { pointerId: 1, pointerType: 'mouse' };
  const coordsScratch = { x: 0, y: 0 };
  const hitResultScratch = { hit: null, x: 0, y: 0, outside: false };
  const movementDeltaScratch = { movementX: 0, movementY: 0 };
  const EMPTY_CHAIN = [];
  const mouseHoverChainScratch = [];
  const pointerHoverRememberScratch = {
    outside: false,
    channel: 'pointer',
    pointerId: 1,
    pointerType: 'mouse',
    compatSuppressed: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
  };
  const pointerHoverBoundaryScratch = {
    channel: 'pointer',
    x: 0,
    y: 0,
    pointerId: 1,
    pointerType: 'mouse',
    compatSuppressed: false,
    timeStamp: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
  };
  const pointerMoveInitScratch = {
    bubbles: true,
    cancelable: true,
    x: 0,
    y: 0,
    button: 0,
    buttons: 0,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    timeStamp: 0,
    detail: 0,
    movementX: 0,
    movementY: 0,
  };
  const mouseMoveInitScratch = {
    bubbles: true,
    cancelable: true,
    x: 0,
    y: 0,
    button: 0,
    buttons: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    timeStamp: 0,
    detail: 0,
    movementX: 0,
    movementY: 0,
  };
  const compatMouseInfoScratch = {
    x: 0,
    y: 0,
    button: 0,
    buttons: 0,
    norm: null,
    pointerType: 'mouse',
    movementX: 0,
    movementY: 0,
  };
  const compatMouseInitScratch = {
    bubbles: true,
    cancelable: true,
    x: 0,
    y: 0,
    button: 0,
    buttons: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    timeStamp: 0,
    detail: 0,
    movementX: 0,
    movementY: 0,
  };
  const lastEventFieldsScratch = { x: 0, y: 0, timeStamp: 0, pointerId: 0, pointerType: 'mouse' };
  const eventOptionsScratch = {
    bubbles: true,
    cancelable: true,
    detail: 0,
    timeStamp: 0,
    button: 0,
    buttons: 0,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    x: undefined,
    y: undefined,
    clientX: undefined,
    clientY: undefined,
    key: undefined,
    code: undefined,
    deltaY: undefined,
    pointerId: undefined,
  };

  // ---- 时钟 / 视口 / 样式 / 布局 ----
  function now() {
    try {
      if (typeof opts.now === 'function') {
        const t = opts.now();
        if (typeof t === 'number' && Number.isFinite(t)) return t;
      }
      if (platform && typeof platform.now === 'function') {
        const t = platform.now();
        if (typeof t === 'number' && Number.isFinite(t)) return t;
      }
    } catch {
      stats.errors += 1;
    }
    return Date.now();
  }

  function resolveViewport() {
    try {
      if (typeof opts.getViewport === 'function') return normalizeViewport(opts.getViewport());
      if (typeof opts.viewport === 'function') return normalizeViewport(opts.viewport());
      if (opts.viewport && typeof opts.viewport === 'object') return normalizeViewport(opts.viewport);
      if (platform && typeof platform.getViewport === 'function') return normalizeViewport(platform.getViewport());
    } catch {
      stats.errors += 1;
    }
    return normalizeViewport(null);
  }

  // StyleRecord v2 side tables (ref words 108..119) win over the legacy
  // transform side tables: a 128-word row's ref word only addresses v2 rows.
  function resolveV2SideTables() {
    try {
      if (getStyleRecordV2SideTablesOption) {
        const tables = getStyleRecordV2SideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (typeof styleRecordV2SideTablesOption === 'function') {
        const tables = styleRecordV2SideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (styleRecordV2SideTablesOption && typeof styleRecordV2SideTablesOption === 'object') {
        return styleRecordV2SideTablesOption;
      }
    } catch {
      stats.errors += 1;
    }
    try {
      const attached = doc._styleRecordV2SideTables;
      if (typeof attached === 'function') {
        const tables = attached();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (attached && typeof attached === 'object') return attached;
    } catch {
      stats.errors += 1;
    }
    return null;
  }

  function resolveSideTables() {
    const v2 = resolveV2SideTables();
    if (v2) return v2;
    try {
      if (getSideTablesOption) {
        const tables = getSideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (typeof sideTablesOption === 'function') {
        const tables = sideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (sideTablesOption && typeof sideTablesOption === 'object') return sideTablesOption;
    } catch {
      stats.errors += 1;
    }
    // 文档级侧表回退（附加式）：桥选项未提供侧表时读取 doc._transformSideTables
    // （对象或返回对象的函数），与打包器/适配器的入参回退保持同一契约。
    try {
      const attached = doc._transformSideTables;
      if (typeof attached === 'function') {
        const tables = attached();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (attached && typeof attached === 'object') return attached;
    } catch {
      stats.errors += 1;
    }
    return null;
  }

  function ensureHitAdapter() {
    if (hitAdapter) return hitAdapter;
    if (!getCoreOption) return null;
    let core;
    try {
      core = getCoreOption();
    } catch {
      stats.errors += 1;
      return null;
    }
    if (core === null || core === undefined) return null;
    if (core !== hitAdapterCore) {
      hitAdapter = createHitCoreAdapter({ core });
      hitAdapterCore = core;
    }
    return hitAdapter;
  }

  // A node without a stamped StyleRecord v2 row falls back to the resolver's
  // `getStyleRecordV2(node)` hook before the inline style object. Retired v1
  // `styleRecord` records are never a style source (S6-5d).
  function styleOf(node) {
    if (customStyleOf) {
      try {
        const style = customStyleOf(node);
        if (style !== null && style !== undefined) return style;
      } catch {
        stats.errors += 1;
        return null;
      }
    }
    if (getStyleRecordV2Option) {
      try {
        const row = getStyleRecordV2Option(node);
        if (row !== null && row !== undefined) return row;
      } catch {
        stats.errors += 1;
      }
    }
    return defaultHitStyleOfNode(node);
  }

  function styleInfoOf(node) {
    return readHitStyleExclusion(styleOf(node));
  }

  function isStyleExcluded(node) {
    const info = styleInfoOf(node);
    return info.displayNone || info.visibilityHidden;
  }

  function layoutOf(node) {
    try {
      return customLayoutOf ? customLayoutOf(node) : defaultHitLayoutOf(doc, node);
    } catch {
      stats.errors += 1;
      return null;
    }
  }

  function boxExtrasOf(node) {
    if (!boxExtrasOption) return null;
    try {
      const extras = boxExtrasOption(node);
      return extras && typeof extras === 'object' ? extras : null;
    } catch {
      stats.errors += 1;
      return null;
    }
  }

  // M1280：原生 client 坐标 → 文档坐标的缺省纠偏。仅当事件在 readNormalized 中
  // 落在 clientX/clientY 分支（xFromClient/yFromClient 标记）且宿主配置了画布矩形
  // 来源时生效：减矩形原点（getBoundingClientRect 的 left/top 为视口 CSS px），
  // 再按 viewport 逻辑尺寸 / 矩形 CSS 尺寸的比率缩放（宿主 CSS 缩放）。DPR 不参与：
  // clientX 与矩形尺寸同为 CSS px，乘除 DPR 会双缩放（坐标契约见头注释）。
  // 无矩形来源/矩形非法/零尺寸时按原 client 数值原样使用，与既有无宿主配置调用方一致。
  function resolveHostRect() {
    let raw = null;
    try {
      if (canvasRectOfOption) raw = canvasRectOfOption();
      else if (hostRectElement && typeof hostRectElement.getBoundingClientRect === 'function') {
        raw = hostRectElement.getBoundingClientRect();
      }
    } catch {
      stats.errors += 1;
      return null;
    }
    return normalizeRect(raw);
  }

  function mapClientCoordinates(rawX, rawY, norm) {
    const rect = resolveHostRect();
    if (!rect) {
      coordsScratch.x = rawX;
      coordsScratch.y = rawY;
      return coordsScratch;
    }
    const viewport = resolveViewport();
    const scaleX = rect.width > 0 && viewport.width > 0 ? viewport.width / rect.width : 1;
    const scaleY = rect.height > 0 && viewport.height > 0 ? viewport.height / rect.height : 1;
    // 逐轴纠偏：仅 client 来源的那一轴扣矩形原点并缩放；显式 x/y（文档坐标）
    // 来源的那一轴原样透传，混合形态事件（如 {x, clientY}）不得连带污染另一轴。
    coordsScratch.x = norm && norm.xFromClient ? (rawX - rect.x) * scaleX : rawX;
    coordsScratch.y = norm && norm.yFromClient ? (rawY - rect.y) * scaleY : rawY;
    return coordsScratch;
  }

  function mapCoordinates(rawX, rawY, rawEvent, norm) {
    if (!viewportToDocument) {
      if (norm && (norm.xFromClient || norm.yFromClient)) return mapClientCoordinates(rawX, rawY, norm);
      coordsScratch.x = rawX;
      coordsScratch.y = rawY;
      return coordsScratch;
    }
    let mapped;
    try {
      mapped = viewportToDocument(rawX, rawY, { viewport: resolveViewport(), event: rawEvent });
    } catch {
      stats.errors += 1;
      return null;
    }
    if (mapped === null || mapped === undefined) return null;
    let mx;
    let my;
    if (Array.isArray(mapped)) {
      mx = mapped[0];
      my = mapped[1];
    } else if (typeof mapped === 'object') {
      mx = mapped.x;
      my = mapped.y;
    } else {
      return null;
    }
    if (typeof mx !== 'number' || !Number.isFinite(mx) || typeof my !== 'number' || !Number.isFinite(my)) {
      return null;
    }
    coordsScratch.x = mx;
    coordsScratch.y = my;
    return coordsScratch;
  }

  function rootElement() {
    return doc.documentElement || doc.body || doc;
  }

  function keyboardFallback() {
    return doc.body || doc.documentElement || doc;
  }

  function connectedToDoc(node) {
    if (!node || typeof node !== 'object') return false;
    let cur = node;
    let guard = 0;
    while (cur && guard < 100000) {
      if (cur === doc) return true;
      cur = cur.parentNode;
      guard += 1;
    }
    return false;
  }

  // ---- 命中测试 ----
  function performHitTest(x, y) {
    stats.hitTests += 1;
    let adapter = null;
    try {
      adapter = ensureHitAdapter();
    } catch {
      adapter = null;
    }
    if (!adapter) {
      stats.hitTestErrors += 1;
      stats.errors += 1;
      state.lastHit = null;
      return null;
    }
    let res = null;
    try {
      // Fresh literal per hit: hit-core-adapter packOptionsOf caches packed options in a
      // WeakMap keyed by input object identity, so a reused scratch object would pin
      // first-call sideTables and callbacks (stale hit boxes across frames).
      res = adapter.hitTestDocument({
        doc, x, y, getLayoutOf: layoutOf, styleOf, boxExtrasOf, sideTables: resolveSideTables(),
      });
    } catch {
      stats.hitTestErrors += 1;
      stats.errors += 1;
      state.lastHit = null;
      return null;
    }
    if (res) {
      stats.hits += 1;
      const lastHit = state.lastHit;
      if (lastHit) {
        lastHit.target = res.target;
        lastHit.path = res.path;
        lastHit.x = x;
        lastHit.y = y;
      } else {
        state.lastHit = { target: res.target, path: res.path, x, y };
      }
      return res;
    }
    stats.misses += 1;
    state.lastHit = null;
    return null;
  }

  function resolveHitInto(norm, out) {
    const coords = mapCoordinates(norm.x, norm.y, norm.raw, norm);
    if (!coords) {
      stats.hitTests += 1;
      stats.misses += 1;
      state.lastHit = null;
      out.hit = null;
      out.x = norm.x;
      out.y = norm.y;
      out.outside = true;
      return out;
    }
    const cx = coords.x;
    const cy = coords.y;
    out.hit = performHitTest(cx, cy);
    out.x = cx;
    out.y = cy;
    out.outside = false;
    return out;
  }

  function resolveHit(norm) {
    return resolveHitInto(norm, { hit: null, x: 0, y: 0, outside: false });
  }

  // ---- 伪类同步 ----
  function setPseudo(node, name, active) {
    if (!node || typeof node !== 'object') return false;
    if (typeof doc.setPseudoState === 'function') {
      try {
        doc.setPseudoState(node, name, active);
        return true;
      } catch {
        stats.errors += 1;
      }
    }
    if (typeof node.setPseudoState === 'function') {
      try {
        node.setPseudoState(name, active);
        return true;
      } catch {
        stats.errors += 1;
      }
    }
    return false;
  }

  function applyPseudoDiff(prevSet, nextSet, name) {
    for (const node of prevSet) {
      if (!nextSet.has(node)) setPseudo(node, name, false);
    }
    for (const node of nextSet) {
      if (!prevSet.has(node)) setPseudo(node, name, true);
    }
  }

  function setHoverChain(chain) {
    if (chain && sameElementChain(chain, hoverChain)) return;
    const nextArr = [];
    const nextSet = new Set();
    for (const node of chain || []) {
      if (node && node.nodeType === 1 && !nextSet.has(node)) {
        nextSet.add(node);
        nextArr.push(node);
      }
    }
    // M56 round2: unchanged hover chain (same elements, same order) is a
    // no-op — applyPseudoDiff would emit zero pseudo writes, so skipping
    // the Set diff + reassignment preserves observable state exactly
    // while avoiding per-move allocations on stationary pointers.
    if (nextArr.length === hoverChain.length) {
      let same = true;
      for (let i = 0; i < nextArr.length; i += 1) {
        if (nextArr[i] !== hoverChain[i]) { same = false; break; }
      }
      if (same) return;
    }
    applyPseudoDiff(hoverSet, nextSet, 'hover');
    hoverSet = nextSet;
    hoverChain = nextArr;
  }

  // M743：hover 边界事件差分（pointer 与兼容 mouse 两族同序派发）。
  // 顺序与浏览器一致：out（旧目标，冒泡）→ leave（离链自底向上）→ enter（入链
  // 自顶向下）→ over（新目标，冒泡）。两族均为 bubbles 语义按类型区分、cancelable=false。
  // 仅在 pseudo/chain 落定之后派发；目标未变时为无操作。
  // M743-R1：兼容 mouse 族与 dispatchCompatMouse 同口径——仅当 pointerType 为
  // mouse/pen、compatMouse 未关闭、且本次按压未被 suppression（pointerdown 已
  // preventDefault）时才合成；显式鼠标通道（channel:'mouse'）为直接派发，不受
  // compatMouse 开关与按压抑制影响。pointer 族在鼠标/笔通道始终派发（触摸改写为
  // mouse 的收口补发除外，见 syncHoverBoundary）。兼容 mouse 事件不携带
  // pointerId/pointerType（与 dispatchCompatMouse 一致）。
  function dispatchHoverBoundary(prevChain, nextChain, info) {
    if (!synthesizeHoverEnabled || boundaryDepth >= 8) return;
    const prevTarget = prevChain.length ? prevChain[0] : null;
    const nextTarget = nextChain.length ? nextChain[0] : null;
    if (prevTarget === nextTarget) return;
    const prevSet = new Set(prevChain);
    const nextSet = new Set(nextChain);
    const leaves = prevChain.filter((n) => !nextSet.has(n));
    const enters = nextChain.filter((n) => !prevSet.has(n)).reverse();
    const pointerInfo = info || {};
    const mouseInfo = { ...pointerInfo };
    delete mouseInfo.pointerId;
    delete mouseInfo.pointerType;
    const emitPointer = pointerInfo.pointerType !== 'touch';
    const emitMouse = pointerInfo.channel === 'mouse'
      || (isMouseCompatiblePointer(pointerInfo.pointerType, compatEnabled)
        && pointerInfo.compatSuppressed !== true);
    boundaryDepth += 1;
    try {
      if (prevTarget) {
        if (emitPointer) dispatchEventSafe(prevTarget, buildEvent('pointerout', { bubbles: true, cancelable: true, ...pointerInfo, relatedTarget: nextTarget }));
        if (emitMouse) dispatchEventSafe(prevTarget, buildEvent('mouseout', { bubbles: true, cancelable: true, ...mouseInfo, relatedTarget: nextTarget }));
        for (const n of leaves) {
          if (!connectedToDoc(n)) continue;
          if (emitPointer) dispatchEventSafe(n, buildEvent('pointerleave', { bubbles: false, cancelable: false, ...pointerInfo, relatedTarget: nextTarget }));
          if (emitMouse) dispatchEventSafe(n, buildEvent('mouseleave', { bubbles: false, cancelable: false, ...mouseInfo, relatedTarget: nextTarget }));
        }
      }
      if (nextTarget) {
        for (const n of enters) {
          if (!connectedToDoc(n)) continue;
          if (emitPointer) dispatchEventSafe(n, buildEvent('pointerenter', { bubbles: false, cancelable: false, ...pointerInfo, relatedTarget: prevTarget }));
          if (emitMouse) dispatchEventSafe(n, buildEvent('mouseenter', { bubbles: false, cancelable: false, ...mouseInfo, relatedTarget: prevTarget }));
        }
        if (emitPointer) dispatchEventSafe(nextTarget, buildEvent('pointerover', { bubbles: true, cancelable: true, ...pointerInfo, relatedTarget: prevTarget }));
        if (emitMouse) dispatchEventSafe(nextTarget, buildEvent('mouseover', { bubbles: true, cancelable: true, ...mouseInfo, relatedTarget: prevTarget }));
      }
    } finally {
      boundaryDepth -= 1;
    }
  }

  // 推进已派发链到有效 hover 链（鼠标通道无活动触摸时可见链即鼠标链；
  // 触摸主导时可见链是触摸链，不推进——触摸无悬停边界事件，仅补发 leaves 清空）。
  // info 携带 channel（'pointer'|'mouse'）与按压的 compatSuppressed 闩锁，
  // 由 dispatchHoverBoundary 据此决定兼容 mouse 族是否合成（调用点在主事件
  // 派发前同步边界时，按压闩锁尚未落定——pointerdown 为新建按压，其 compatSuppressed
  // 此刻恒 false；move/up/cancel 经 getPress 读同一按压表项）。
  // M773：触摸劫持期间的可见 hover 链记在 touchHoverChain，便于松开时把鼠标链
  // 边界的 relatedTarget 指向触摸目标（触摸自身不派发边界事件）。
  function syncHoverBoundary(info) {
    const touchTarget = latestTouchHoverTarget();
    if (touchTarget) {
      touchHoverChain = elementChainOf(touchTarget);
      if (boundaryChain.length) {
        const boundaryInfo = info && info.pointerType === 'touch'
          ? { ...info, pointerType: 'mouse' }
          : { ...(info || {}) };
        dispatchHoverBoundary(boundaryChain, EMPTY_CHAIN, boundaryInfo);
        boundaryChain = EMPTY_CHAIN;
      }
      return;
    }
    const prev = boundaryChain;
    if (sameElementChain(prev, hoverChain)) {
      touchHoverChain = EMPTY_CHAIN;
      return;
    }
    const next = hoverChain.slice();
    const boundaryInfo = info && info.pointerType === 'touch'
      ? { ...info, pointerType: 'mouse' }
      : { ...(info || {}) };
    // M773：刚从触摸劫持恢复（boundaryChain 已空而上一可见链为触摸链）时，
    // 恢复边界的 relatedTarget 指向触摸目标（prev 语义上的旧目标）。触摸目标与
    // 恢复后的鼠标目标相同时，鼠标观察者已在劫持开始时收到 leaves，须按空前链
    // 重发 enters（同目标差分会早退）；恢复到空链同样无边界可补（触摸入链从未
    // 向鼠标观察者派发）。
    if (!prev.length && touchHoverChain.length) {
      const restoredPrev = touchHoverChain;
      touchHoverChain = EMPTY_CHAIN;
      const restoredTarget = restoredPrev.length ? restoredPrev[0] : null;
      const nextTarget = next.length ? next[0] : null;
      dispatchHoverBoundary(
        nextTarget && restoredTarget !== nextTarget ? restoredPrev : EMPTY_CHAIN,
        next,
        boundaryInfo,
      );
      boundaryChain = next;
      return;
    }
    touchHoverChain = EMPTY_CHAIN;
    dispatchHoverBoundary(prev, next, boundaryInfo);
    boundaryChain = next;
  }

  function sameElementChain(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function fillElementChain(node, out) {
    out.length = 0;
    let cur = node;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      out.push(cur);
      cur = cur.parentNode;
      guard += 1;
    }
    return out;
  }

  function assignMouseHoverChain(target) {
    if (!target) {
      if (mouseHoverChain.length !== 0) mouseHoverChain = EMPTY_CHAIN;
      return;
    }
    fillElementChain(target, mouseHoverChainScratch);
    if (!sameElementChain(mouseHoverChain, mouseHoverChainScratch)) {
      mouseHoverChain = mouseHoverChainScratch.slice();
    }
  }

  function rememberHoverPointer(x, y, info) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const lp = lastHoverPointer || (lastHoverPointer = {});
    lp.x = x;
    lp.y = y;
    lp.outside = info.outside === true;
    lp.channel = info.channel === 'mouse' ? 'mouse' : 'pointer';
    lp.pointerId = info.pointerId !== undefined ? info.pointerId : 1;
    lp.pointerType = info.pointerType || 'mouse';
    lp.compatSuppressed = info.compatSuppressed === true;
    lp.ctrlKey = info.ctrlKey === true;
    lp.shiftKey = info.shiftKey === true;
    lp.altKey = info.altKey === true;
    lp.metaKey = info.metaKey === true;
  }

  // M1486：静止指针下的 DOM/布局变化对账。Chrome 在 DOM 重建/布局变化后即使没有
  // 指针移动也会按光标位置重新命中并派发 hover 边界（clash-royale 点菜单按钮后
  // 牌组页在指针原位渲染，原版触发收藏卡 mouseenter 更新右侧详情面板；旧桥 hover
  // 仍停在旧按钮上）。按最近一次鼠标/笔位置重跑命中，鼠标 hover 链改变时走既有
  // 边界差分。触摸劫持期间与指针捕获生效期间不改链（由触摸抬起/捕获释放路径对账）。
  // pointerup/mouseup 在 click 派发后自动调用；宿主也可在异步布局后显式调用。
  function reconcileHover() {
    if (!synthesizeHoverEnabled || state.disposed) return false;
    const lp = lastHoverPointer;
    if (!lp || lp.outside) return false;
    const lpX = lp.x;
    const lpY = lp.y;
    const lpChannel = lp.channel;
    const lpPointerId = lp.pointerId;
    const lpPointerType = lp.pointerType;
    const lpCompatSuppressed = lp.compatSuppressed;
    const lpCtrlKey = lp.ctrlKey;
    const lpShiftKey = lp.shiftKey;
    const lpAltKey = lp.altKey;
    const lpMetaKey = lp.metaKey;
    if (latestTouchHoverTarget()) return false;
    const captureId = lpChannel === 'mouse' ? 1 : lpPointerId;
    if (state.captures.has(captureId)) return false;
    const hit = performHitTest(lpX, lpY);
    const nextChain = hit ? elementChainOf(hit.target) : [];
    if (sameElementChain(mouseHoverChain, nextChain)) return false;
    mouseHoverChain = nextChain;
    applyEffectiveHover();
    syncHoverBoundary({
      channel: lpChannel,
      x: lpX,
      y: lpY,
      pointerId: lpPointerId,
      pointerType: lpPointerType,
      compatSuppressed: lpCompatSuppressed,
      timeStamp: now(),
      ctrlKey: lpCtrlKey,
      shiftKey: lpShiftKey,
      altKey: lpAltKey,
      metaKey: lpMetaKey,
    });
    return true;
  }

  // 当前 pointer 族按压的兼容 mouse 抑制闩锁（无按压则 false）。仅指针通道
  // move/up/cancel 用：pointerdown 同步边界发生在按压落定之后、主事件派发之前，
  // 此时新建按压的闩锁恒为 false（主事件 preventDefault 尚未知），与 dispatchCompatMouse
  // 在 pointerdown 后才读闩锁的时序一致——down 的边界 mouse 族不可抑制。
  function compatSuppressedFor(pointerId) {
    const press = state.presses.get(`p:${pointerId}`);
    return !!(press && press.compatSuppressed);
  }

  function latestTouchHoverTarget() {
    for (let i = touchHoverOrder.length - 1; i >= 0; i -= 1) {
      const press = state.presses.get(`p:${touchHoverOrder[i]}`);
      if (press && press.pointerType === 'touch' && press.hoverTarget) return press.hoverTarget;
    }
    return null;
  }

  function applyEffectiveHover() {
    const touchTarget = latestTouchHoverTarget();
    if (touchTarget) {
      setHoverChain(elementChainOf(touchTarget));
      return;
    }
    setHoverChain(mouseHoverChain);
  }

  function markTouchHover(pointerId) {
    const idx = touchHoverOrder.indexOf(pointerId);
    if (idx >= 0) touchHoverOrder.splice(idx, 1);
    touchHoverOrder.push(pointerId);
  }

  function dropTouchHover(pointerId) {
    const idx = touchHoverOrder.indexOf(pointerId);
    if (idx >= 0) touchHoverOrder.splice(idx, 1);
  }

  function hoverTargetFor(captureTarget, hit) {
    if (captureTarget) return captureTarget;
    return hit ? hit.target : null;
  }

  function recomputeActiveChain() {
    const nextArr = [];
    const nextSet = new Set();
    for (const press of state.presses.values()) {
      for (const node of elementChainOf(press.downTarget)) {
        if (!nextSet.has(node)) {
          nextSet.add(node);
          nextArr.push(node);
        }
      }
    }
    // M799：Space 按压期间当前焦点元素（按钮类）同样进入 :active（浏览器在
    // Space keyup 激活前保持按下态）。焦点易主/失焦后归属门不再放行，
    // reconcileFocusPseudo 末尾的链重算即时回收（不依赖后续 keyup）。
    if (spacePressPending && spacePressPending === activeElementNode()) {
      for (const node of elementChainOf(spacePressPending)) {
        if (!nextSet.has(node)) {
          nextSet.add(node);
          nextArr.push(node);
        }
      }
    }
    // M56 round2: unchanged active chain (same elements, same order) is a
    // no-op — applyPseudoDiff would emit zero pseudo writes. reconcile-
    // FocusPseudo calls this on EVERY handled input, so the steady-state
    // pointermove stream paid a full Set rebuild per event.
    if (nextArr.length === activeChain.length) {
      let same = true;
      for (let i = 0; i < nextArr.length; i += 1) {
        if (nextArr[i] !== activeChain[i]) { same = false; break; }
      }
      if (same) return;
    }
    applyPseudoDiff(activeSet, nextSet, 'active');
    activeSet = nextSet;
    activeChain = nextArr;
  }

  function hasFocusPseudo(node) {
    return !!(node && node._pseudo && typeof node._pseudo.has === 'function' && node._pseudo.has('focus'));
  }

  function setFocusPseudo(node, active) {
    if (!node || typeof node !== 'object') return;
    if (active) {
      if (!hasFocusPseudo(node)) setPseudo(node, 'focus', true);
      bridgeFocusNodes.add(node);
      syncFocusObserver();
      return;
    }
    // 无条件通知：即使 node._pseudo 未含 focus（外部 node.focus() 只改 activeElement），
    // 失去 :focus 仍必须入队 PSEUDO_CLASS 脏位让依赖 :focus 的样式失效。
    setPseudo(node, 'focus', false);
    bridgeFocusNodes.delete(node);
    syncFocusObserver();
  }

  // M662 焦点环模态：Tab（键盘）→ focus-visible 为真；指针/触摸聚焦 → 默认假，
  // 但文本类控件（text 系 input/textarea/contenteditable/select）在指针模态下为真
  // （Chrome heuristic：MayTriggerVirtualKeyboard 的控件始终显示焦点环；
  // checkbox/radio/range/color/file/button 系按非文本类处理，Chrome 159 实测一致）。
  function isTextLikeFocusable(el) {
    if (!el || typeof el !== 'object') return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      let type = '';
      try { type = String(readAttrSafe(el, 'type') || el.type || 'text').trim().toLowerCase(); } catch { type = 'text'; }
      if (type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset'
        || type === 'image' || type === 'checkbox' || type === 'radio' || type === 'file'
        || type === 'range' || type === 'color') return false;
      return true;
    }
    try {
      if (el.isContentEditable === true) return true;
      // air-vnode 不实现 isContentEditable（M664 实测 undefined）：读 contenteditable 属性
      // （空串/true 为可编辑，"false" 明确关闭，与 focus.mjs isNaturallyFocusable 同口径）。
      const ce = readAttrSafe(el, 'contenteditable');
      return ce !== null && ce.trim().toLowerCase() !== 'false';
    } catch { return false; }
  }

  function readAttrSafe(el, name) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    try {
      const v = el.getAttribute(name);
      return v === undefined || v === null ? null : String(v);
    } catch { return null; }
  }

  // bridge focusElement 的通道：'keyboard'(Tab) | 'pointer'(按压)。
  function shouldShowFocusVisible(el, modality) {
    if (modality === 'keyboard') return true;
    return isTextLikeFocusable(el);
  }

  function syncFocusRingPseudos(el, modality) {
    // :focus-visible：仅模态为真时置位，为假时确保清除（上一个焦点的清除在 switch 路径处理）。
    if (shouldShowFocusVisible(el, modality)) {
      if (!hasRingPseudo(el, 'focus-visible')) setPseudo(el, 'focus-visible', true);
      bridgeVisibleNodes.add(el);
    } else if (bridgeVisibleNodes.has(el)) {
      setPseudo(el, 'focus-visible', false);
      bridgeVisibleNodes.delete(el);
    }
    // :focus-within：新焦点元素祖先链（含自身）。
    const chain = new Set(elementChainOf(el));
    for (const node of [...bridgeWithinNodes]) {
      if (!chain.has(node)) {
        setPseudo(node, 'focus-within', false);
        bridgeWithinNodes.delete(node);
      }
    }
    for (const node of chain) {
      if (!bridgeWithinNodes.has(node)) {
        setPseudo(node, 'focus-within', true);
        bridgeWithinNodes.add(node);
      }
    }
    syncFocusObserver();
  }

  function hasRingPseudo(node, name) {
    try {
      return !!(node && node._pseudo && typeof node._pseudo.has === 'function' && node._pseudo.has(name));
    } catch { return false; }
  }

  function clearFocusRingPseudos() {
    for (const node of [...bridgeVisibleNodes]) setPseudo(node, 'focus-visible', false);
    bridgeVisibleNodes.clear();
    for (const node of [...bridgeWithinNodes]) setPseudo(node, 'focus-within', false);
    bridgeWithinNodes.clear();
    syncFocusObserver();
  }

  // M722：外部程序化 focus()/blur() 观察（捕获阶段，doc 级）。
  //
  // 浏览器中 node.focus()/blur() 同样派发完整的 blur/focusout→focus/focusin
  // 序列且各事件 relatedTarget 指向新/旧焦点元素；air-vnode 的 focus()/blur()
  // 只发不冒泡本体且 relatedTarget 为 undefined（见 nodes.mjs）。桥在捕获阶段
  // （目标派发前）按 lastExternalFocusOwner 补齐 relatedTarget，并据派发后
  // activeElement 是否仍归属目标，在同一调用栈内补发冒泡的 focusout/focusin
  // 对偶（不可取消，relatedTarget 与本体一致）。仅当本次外部调用确实改变了
  // 焦点归属时才合成对偶：对已聚焦元素的重复 focus()、对未聚焦元素的
  // blur() 只对账伪类、不合成对偶（与桥驱动同元素路径不重发焦点事件一致）。
  // 桥自有派发（syntheticFocusPairDepth>0）不经本路径：focusElement 已先行
  // 更新归属跟踪，本观察者只做 lastExternalFocusOwner 同步（捕获时 activeElement
  // 已经是新元素）。
  function observeExternalFocusBlur(ev) {
    if (!ev || typeof ev !== 'object') return;
    const type = ev.type;
    if (type !== 'focus' && type !== 'blur') return;
    const target = ev.target;
    if (!target || typeof target !== 'object' || target.nodeType !== 1) return;
    const relatedForBlur = () => {
      const nowActive = activeElementNode();
      // 失焦落到 body/null 时浏览器 relatedTarget 为 null（不指向 body 元素）。
      return nowActive && nowActive !== target && nowActive !== doc.body ? nowActive : null;
    };
    // M722：文档捕获观察者在祖先捕获之前运行（仅当祖先在桥创建后才注册捕获
    // 监听时顺序才可能被改写）。合成对偶前无法预知后续拦截，故对 blur 本体
    // 派发完成后的实际抵达结果在落定检查中核验——见下方注释块（保持简单）：
    // 若祖先后续 stopPropagation，本体不抵达目标且观察者已发的对偶成为
    // 悬挂通知；已知残差（见 bridge 头注释），不绕过用户传播控制。
    if (syntheticFocusPairDepth > 0 || externalFocusPairDepth > 0) {
      // 桥驱动（或本观察者补发对偶）的本体派发：捕获时已切换/未切换，只同步归属。
      lastExternalFocusOwner = activeElementNode() || null;
      reconcileFocusPseudo();
      return;
    }
    if (type === 'blur') {
      const prevOwner = lastExternalFocusOwner;
      const wasOwner = prevOwner === target;
      const related = wasOwner ? relatedForBlur() : null;
      try { ev.relatedTarget = related; } catch { /* 只读事件：放弃补齐 */ }
      reconcileFocusPseudo();
      if (wasOwner && activeElementNode() !== target) {
        // 最后一个归属者在本次 blur 后仍是 activeElement 时（处理器内重入改焦
        // 把焦点抢回 target），与桥驱动口径一致不发过期 focusout，并把归属
        // 同步到真实 activeElement（外部调用的后续补偿由其自身 focus 观察处理）。
        dispatchExternalFocusPair('focusout', target, related);
        stats.blurChanges += 1;
      }
      lastExternalFocusOwner = activeElementNode() || null;
      return;
    }
    // type === 'focus'
    const prevOwner = lastExternalFocusOwner;
    const changed = prevOwner !== target;
    const related = changed
      ? (prevOwner && prevOwner !== doc.body ? prevOwner : null)
      : null;
    // 重复 focus()（未切换）也补齐 relatedTarget=null（air-vnode 本体为 undefined）。
    try { ev.relatedTarget = related; } catch { /* 只读事件：放弃补齐 */ }
    if (changed) {
      // air-vnode focus() 不对前任派发 blur：切换时先在前任元素上补发
      // blur（不冒泡，relatedTarget=新元素）+ focusout，再走目标 focus/focusin，
      // 与浏览器 focusing steps 的事件顺序一致。前任已脱离文档时跳过前任对偶。
      if (prevOwner && prevOwner !== doc.body && prevOwner !== target
        && connectedToDoc(prevOwner)) {
        dispatchExternalBlurBody(prevOwner, target);
        dispatchExternalFocusPair('focusout', prevOwner, target);
        stats.blurChanges += 1;
      }
    }
    reconcileFocusPseudo();
    if (changed && activeElementNode() === target) {
      dispatchExternalFocusPair('focusin', target, related);
      stats.focusChanges += 1;
    }
    lastExternalFocusOwner = activeElementNode() || null;
  }

  // 外部切换时给前任元素补发的非冒泡 blur 本体（depth 守卫使嵌套观察只同步归属）。
  function dispatchExternalBlurBody(target, relatedTarget) {
    if (!target || externalFocusPairDepth >= 8) return;
    externalFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent('blur', {
        bubbles: false,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      externalFocusPairDepth -= 1;
    }
  }

  function dispatchExternalFocusPair(bubbleType, target, relatedTarget) {
    if (externalFocusPairDepth >= 8) return;
    externalFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent(bubbleType, {
        bubbles: true,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      externalFocusPairDepth -= 1;
    }
  }

  function reconcileFocusPseudo() {
    const active = activeElementNode();
    for (const node of [...bridgeFocusNodes]) {
      if (node !== active) {
        setPseudo(node, 'focus', false);
        bridgeFocusNodes.delete(node);
      }
    }
    for (const node of [...bridgeVisibleNodes]) {
      if (node !== active) {
        setPseudo(node, 'focus-visible', false);
        bridgeVisibleNodes.delete(node);
      }
    }
    // 外部程序化 focus() 的 :focus-visible 合成（M698，M687 G1 收口）：activeElement
    // 不在桥可见集合内时按当前文档模态 latch 判定（键盘模态/文本类控件为真）并置位；
    // 模态在指针侧且非文本类则确保清除。仅对真实 activeElement 置位；常驻 focus/blur
    // 捕获监听让外部 focus()/blur() 与初始无桥输入时的首次程序化聚焦即时对账。
    if (active && active !== doc.body && !bridgeVisibleNodes.has(active)) {
      if (shouldShowFocusVisible(active, lastFocusModality)) {
        if (!hasRingPseudo(active, 'focus-visible')) setPseudo(active, 'focus-visible', true);
        bridgeVisibleNodes.add(active);
      } else if (hasRingPseudo(active, 'focus-visible')) {
        setPseudo(active, 'focus-visible', false);
      }
    }
    // :focus-within 无模态属性（规范只取决于 activeElement 祖先链）：与真实 activeElement
    // 祖先链精确 diff 同步——外部 node.focus() 换到同容器内其他节点时也清掉旧链上残留、
    // 补上真实新祖先链，不再保留「仍相交」的旧集合（M671）；外部 focus 的
    // :focus-visible 由上段按模态 latch 合成（M698）。
    const withinChain = new Set(active ? elementChainOf(active) : []);
    for (const node of [...bridgeWithinNodes]) {
      if (!withinChain.has(node)) {
        setPseudo(node, 'focus-within', false);
        bridgeWithinNodes.delete(node);
      }
    }
    for (const node of withinChain) {
      if (!bridgeWithinNodes.has(node)) {
        setPseudo(node, 'focus-within', true);
        bridgeWithinNodes.add(node);
      }
    }
    // M799 round2：焦点对账同时重算 :active 链——外部 focus()/blur() 易主后
    // Space 按压链归属门失效，须即时回收而非等到 keyup（指针链不受影响）。
    recomputeActiveChain();
    syncFocusObserver();
  }

  function syncFocusObserver() {
    // M698：监听常驻桥生命周期（直到 dispose），不再等跟踪集合非空——外部程序化
    // node.focus()/blur() 在尚未发生任何桥输入时也须即时 reconcile 并合成焦点环/within。
    const shouldAttach = !state.disposed && typeof doc.addEventListener === 'function';
    if (shouldAttach === focusObserverAttached) return;
    if (shouldAttach) {
      try {
        doc.addEventListener('blur', observeExternalFocusBlur, true);
        doc.addEventListener('focus', observeExternalFocusBlur, true);
        focusObserverAttached = true;
      } catch {
        stats.errors += 1;
      }
      return;
    }
    try {
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('blur', observeExternalFocusBlur, true);
        doc.removeEventListener('focus', observeExternalFocusBlur, true);
      }
    } catch {
      stats.errors += 1;
    }
    focusObserverAttached = false;
  }

  // ---- 事件构造与派发 ----
  // M960：按 pointerId 读写位移基线（键 `p:<pointerId>`，与显式鼠标键隔离）。
  function movementTrackerKeyForPointer(pointerId) {
    return `p:${pointerId}`;
  }

  function rememberMovementPosition(trackKey, x, y) {
    const map = state.movementPositions;
    if (map.has(trackKey)) map.delete(trackKey);
    while (map.size >= MOVEMENT_TRACKER_MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(trackKey, { x, y });
  }

  function forgetMovementPosition(trackKey) {
    state.movementPositions.delete(trackKey);
  }

  function consumeMovement(trackKey, x, y) {
    const map = state.movementPositions;
    const prev = map.get(trackKey);
    let mx = 0;
    let my = 0;
    if (prev) {
      mx = x - prev.x;
      my = y - prev.y;
      prev.x = x;
      prev.y = y;
      map.delete(trackKey);
      while (map.size >= MOVEMENT_TRACKER_MAX_ENTRIES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      map.set(trackKey, prev);
    } else {
      rememberMovementPosition(trackKey, x, y);
    }
    movementDeltaScratch.movementX = mx;
    movementDeltaScratch.movementY = my;
    return movementDeltaScratch;
  }

  function snapshotEventForSequence(ev) {
    // 浅快照：复制事件自有数据字段（不含桥内部 `_` 字段）并附带安全可调用的方法副本。
    const snapshot = {};
    try {
      for (const key of Object.keys(ev)) {
        if (key.startsWith('_')) continue;
        try {
          const val = ev[key];
          if (typeof val !== 'function') snapshot[key] = val;
        } catch {
          // 单个字段读取异常跳过
        }
      }
    } catch {
      // 自有键枚举异常兜底仍返回可用对象
    }
    // 快照上的 preventDefault/stop* 只作用于快照自身（浏览器中合成事件不阻断原事件派发），
    // 不回调 ev，避免宿主遍历 getCoalescedEvents() 调 preventDefault 意外取消主事件。
    for (const name of ['preventDefault', 'stopPropagation', 'stopImmediatePropagation', 'composedPath', 'getModifierState']) {
      let fn = null;
      try {
        if (name === 'composedPath' && ev && typeof ev.composedPath === 'function') {
          fn = (...args) => {
            try {
              const p = Reflect.apply(ev.composedPath, ev, args);
              return Array.isArray(p) ? p.slice() : [];
            } catch {
              return snapshot.target ? [snapshot.target] : [];
            }
          };
        } else if (name === 'preventDefault') {
          fn = () => {
            try {
              if (snapshot.cancelable !== false) snapshot.defaultPrevented = true;
            } catch { /* ignore */ }
          };
        } else if (name === 'stopPropagation' || name === 'stopImmediatePropagation') {
          fn = () => {
            try { snapshot._stop = true; } catch { /* ignore */ }
          };
        } else if (name === 'getModifierState') {
          fn = (key) => {
            try {
              if (key === 'Shift') return !!snapshot.shiftKey;
              if (key === 'Control') return !!snapshot.ctrlKey;
              if (key === 'Alt') return !!snapshot.altKey;
              if (key === 'Meta') return !!snapshot.metaKey;
            } catch { /* ignore */ }
            return false;
          };
        }
      } catch {
        fn = () => undefined;
      }
      Object.defineProperty(snapshot, name, {
        value: fn,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
    Object.defineProperty(snapshot, 'getCoalescedEvents', {
      value: function getSnapshotCoalesced() {
        return [snapshotEventForSequence(snapshot)];
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
    Object.defineProperty(snapshot, 'getPredictedEvents', {
      value: function getSnapshotPredicted() {
        return [snapshotEventForSequence(snapshot)];
      },
      writable: true,
      configurable: true,
      enumerable: false,
    });
    return snapshot;
  }

  function attachPointerSequenceMethods(ev) {
    if (!ev || typeof ev !== 'object') return;
    try {
      const makeList = () => {
        try {
          return [snapshotEventForSequence(ev)];
        } catch {
          return [ev];
        }
      };
      defineHiddenMethod(ev, 'getCoalescedEvents', makeList);
      defineHiddenMethod(ev, 'getPredictedEvents', makeList);
    } catch {
      // defineProperty 失败不影响事件派发
    }
  }

  function buildEvent(type, init = {}) {
    const bubbles = init.bubbles !== false;
    const cancelable = init.cancelable !== false;
    const detail = init.detail !== undefined ? init.detail : 0;
    const timeStamp = init.timeStamp !== undefined ? init.timeStamp : now();
    const button = init.button !== undefined ? init.button : 0;
    const buttons = init.buttons !== undefined ? init.buttons : 0;
    const ctrlKey = !!init.ctrlKey;
    const shiftKey = !!init.shiftKey;
    const altKey = !!init.altKey;
    const hasXY = init.x !== undefined && init.y !== undefined;
    const initX = init.x;
    const initY = init.y;
    const eventOptions = eventOptionsScratch;
    eventOptions.bubbles = bubbles;
    eventOptions.cancelable = cancelable;
    eventOptions.detail = detail;
    eventOptions.timeStamp = timeStamp;
    eventOptions.button = button;
    eventOptions.buttons = buttons;
    eventOptions.ctrlKey = ctrlKey;
    eventOptions.shiftKey = shiftKey;
    eventOptions.altKey = altKey;
    if (hasXY) {
      eventOptions.x = initX;
      eventOptions.y = initY;
      eventOptions.clientX = initX;
      eventOptions.clientY = initY;
    } else {
      eventOptions.x = undefined;
      eventOptions.y = undefined;
      eventOptions.clientX = undefined;
      eventOptions.clientY = undefined;
    }
    eventOptions.key = init.key !== undefined ? init.key : undefined;
    eventOptions.code = init.code !== undefined ? init.code : undefined;
    eventOptions.deltaY = init.deltaY !== undefined ? init.deltaY : undefined;
    eventOptions.pointerId = init.pointerId !== undefined ? init.pointerId : undefined;
    const ev = new VEvent(type, eventOptions);
    if (hasXY) {
      // M1486：VEvent 构造只透传 clientX/clientY；hover 边界等坐标事件同时携带
      // pageX/pageY（AIR 无页面滚动语义，与 client 坐标同值）。
      ev.pageX = initX;
      ev.pageY = initY;
    }
    ev.metaKey = !!init.metaKey;
    ev.repeat = !!init.repeat;
    // M909：键盘遗留字段。VEvent 构造不透传 keyCode/which/charCode/location，
    // 桥自有构造后赋值（VEvent 定义仅复制白名单键，其余靠实例属性通道）。
    if (init.keyCode !== undefined) ev.keyCode = init.keyCode;
    if (init.which !== undefined) ev.which = init.which;
    if (init.charCode !== undefined) ev.charCode = init.charCode;
    if (init.location !== undefined) ev.location = init.location;
    if (init.isComposing !== undefined) ev.isComposing = !!init.isComposing;
    if (init.getModifierState !== undefined) ev.getModifierState = init.getModifierState;
    if (init.pointerType !== undefined) ev.pointerType = init.pointerType;
    if (init.isPrimary !== undefined) ev.isPrimary = !!init.isPrimary;
    if (init.deltaX !== undefined) ev.deltaX = init.deltaX;
    if (init.deltaMode !== undefined) ev.deltaMode = init.deltaMode;
    if (init.relatedTarget !== undefined) ev.relatedTarget = init.relatedTarget;
    if (init.fromKeyboard !== undefined) ev.fromKeyboard = !!init.fromKeyboard;
    // M960：movementX/Y 为数值字段（与 clientX/pointerId 同为实例数据属性）；
    // 指针方法经 defineHiddenMethod 非枚举挂载，避免污染 for-in/Object.keys。
    ev.movementX = (init.movementX !== undefined ? finiteOrNull(init.movementX) : null) ?? 0;
    ev.movementY = (init.movementY !== undefined ? finiteOrNull(init.movementY) : null) ?? 0;
    if (POINTER_FAMILY_TYPES.has(type)) attachPointerSequenceMethods(ev);
    return ev;
  }

  function dispatchEventSafe(target, ev) {
    if (!target || typeof target.dispatchEvent !== 'function') return !ev.defaultPrevented;
    try {
      target.dispatchEvent(ev);
    } catch {
      stats.errors += 1;
    }
    return ev.defaultPrevented !== true;
  }

  // M56 round2: pointer-type memo write — skip the Map#set when the
  // recorded type already matches (the common steady-state move stream).
  // pointerTypeForCapture is the only reader; identical observable state.
  function rememberPointerType(pointerId, pointerType) {
    if (state.pointerTypes.get(pointerId) !== pointerType) {
      state.pointerTypes.set(pointerId, pointerType);
    }
  }

  function recordLastEvent(type, fields) {
    const entry = state.lastEvent || (state.lastEvent = {});
    entry.type = type;
    if (fields.x !== undefined) entry.x = fields.x;
    else if (entry.x !== undefined) delete entry.x;
    if (fields.y !== undefined) entry.y = fields.y;
    else if (entry.y !== undefined) delete entry.y;
    if (fields.timeStamp !== undefined) entry.timeStamp = fields.timeStamp;
    else if (entry.timeStamp !== undefined) delete entry.timeStamp;
    if (fields.pointerId !== undefined) entry.pointerId = fields.pointerId;
    else if (entry.pointerId !== undefined) delete entry.pointerId;
    if (fields.pointerType !== undefined) entry.pointerType = fields.pointerType;
    else if (entry.pointerType !== undefined) delete entry.pointerType;
    if (fields.key !== undefined) entry.key = fields.key;
    else if (entry.key !== undefined) delete entry.key;
    if (fields.code !== undefined) entry.code = fields.code;
    else if (entry.code !== undefined) delete entry.code;
  }

  // ---- 指针捕获 ----
  function pointerTypeForCapture(pointerId) {
    const press = state.presses.get(`p:${pointerId}`);
    if (press) return press.pointerType;
    return state.pointerTypes.get(pointerId) || 'mouse';
  }

  function notifyCapture(type, target, pointerId, pointerType, x, y, timeStamp) {
    if (captureNoticeDepth >= 8) return;
    let dispatchTarget = target;
    if (!connectedToDoc(dispatchTarget)) {
      // 与 Pointer Events 规范/WPT 一致：捕获节点已脱离文档时 lostpointercapture 改在文档上派发；
      // gotpointercapture 只能针对已接入文档的节点，脱离时放弃投递。
      if (type !== 'lostpointercapture') return;
      dispatchTarget = doc && typeof doc.dispatchEvent === 'function' ? doc : null;
    }
    if (!dispatchTarget || typeof dispatchTarget.dispatchEvent !== 'function') return;
    const press = state.presses.get(`p:${pointerId}`);
    captureNoticeDepth += 1;
    try {
      const ev = buildEvent(type, {
        bubbles: true,
        cancelable: false,
        x,
        y,
        button: 0,
        buttons: 0,
        pointerId,
        pointerType,
        isPrimary: press ? press.isPrimary : true,
        timeStamp,
        movementX: 0,
        movementY: 0,
      });
      dispatchEventSafe(dispatchTarget, ev);
    } finally {
      captureNoticeDepth -= 1;
    }
  }

  function releaseCaptureInternal(pointerId, releaseOpts = {}) {
    const target = state.captures.get(pointerId);
    if (!target) return false;
    state.captures.delete(pointerId);
    stats.captureReleases += 1;
    // 显式捕获释放 = 本次按压捕获彻底结束：触摸按压剩余部分禁止回退隐式捕获（规范口径；
    // 显式重新 setPointerCapture 会解除抑制，见 setPointerCapture）。
    const press = state.presses.get(`p:${pointerId}`);
    if (press && press.pointerType === 'touch') state.implicitSuppressed.add(pointerId);
    if (releaseOpts.dispatch !== false) {
      const press = state.presses.get(`p:${pointerId}`);
      const pType = press ? press.pointerType : (releaseOpts.pointerType || pointerTypeForCapture(pointerId));
      const x = releaseOpts.x !== undefined ? releaseOpts.x : (press ? press.lastX : 0);
      const y = releaseOpts.y !== undefined ? releaseOpts.y : (press ? press.lastY : 0);
      const timeStamp = releaseOpts.timeStamp !== undefined ? releaseOpts.timeStamp : now();
      notifyCapture('lostpointercapture', target, pointerId, pType, x, y, timeStamp);
    }
    return true;
  }

  function activeCaptureTarget(pointerId, releaseOpts) {
    if (!state.captures.has(pointerId)) return null;
    const target = state.captures.get(pointerId);
    if (!connectedToDoc(target)) {
      releaseCaptureInternal(pointerId, { dispatch: true, ...(releaseOpts || {}) });
      return null;
    }
    return target;
  }

  // 触摸隐式捕获目标：仅当显式捕获未生效、按压为 touch 且该次按压未被显式释放抑制时返回按下目标；
  // 下按目标脱离文档时与显式捕获同口径惰性失效（不派发 lostpointercapture）。
  function implicitCaptureTarget(pointerId) {
    if (state.captures.has(pointerId)) return null;
    if (state.implicitSuppressed.has(pointerId)) return null;
    const press = state.presses.get(`p:${pointerId}`);
    if (!press || press.pointerType !== 'touch') return null;
    if (!press.downTarget || !connectedToDoc(press.downTarget)) return null;
    return press.downTarget;
  }

  function effectiveCaptureTarget(pointerId, releaseOpts) {
    const explicit = activeCaptureTarget(pointerId, releaseOpts);
    if (explicit) return explicit;
    return implicitCaptureTarget(pointerId);
  }

  function setPointerCapture(pointerIdRaw, node) {
    if (state.disposed) return false;
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return false;
    if (!connectedToDoc(node)) return false;
    const prev = state.captures.get(pointerId);
    if (prev === node) return true;
    if (prev) releaseCaptureInternal(pointerId, { dispatch: true });
    // 本次显式建立解除隐式抑制（裸命中窗口内重新捕获仍生效）。
    state.implicitSuppressed.delete(pointerId);
    rememberPointerType(pointerId, pointerTypeForCapture(pointerId));
    state.captures.set(pointerId, node);
    stats.captureSets += 1;
    const press = state.presses.get(`p:${pointerId}`);
    notifyCapture(
      'gotpointercapture',
      node,
      pointerId,
      pointerTypeForCapture(pointerId),
      press ? press.lastX : 0,
      press ? press.lastY : 0,
      now(),
    );
    return true;
  }

  function releasePointerCapture(pointerIdRaw, node) {
    if (state.disposed) return false;
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (!state.captures.has(pointerId)) {
      // 仅隐式捕获在册时释放同样生效：结束该次按压的隐式捕获（不派发 lostpointercapture，
      // 与隐式捕获建立时静默一致），后续 move/up 走裸命中。
      const implicit = implicitCaptureTarget(pointerId);
      if (!implicit) return false;
      if (node !== undefined && node !== null && implicit !== node) return false;
      state.implicitSuppressed.add(pointerId);
      return true;
    }
    if (node !== undefined && node !== null && state.captures.get(pointerId) !== node) return false;
    return releaseCaptureInternal(pointerId, { dispatch: true });
  }

  function hasPointerCapture(pointerIdRaw, node) {
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (state.captures.has(pointerId)) {
      if (node === undefined) return true;
      return state.captures.get(pointerId) === node;
    }
    // 触摸隐式捕获同样使 hasPointerCapture 为真（Pointer Events 规范）。
    const implicit = implicitCaptureTarget(pointerId);
    if (!implicit) return false;
    if (node === undefined) return true;
    return implicit === node;
  }

  function installCaptureApi(node) {
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return;
    if (state.captureApi.has(node)) return;
    if (
      typeof node.setPointerCapture === 'function'
      && typeof node.releasePointerCapture === 'function'
      && typeof node.hasPointerCapture === 'function'
    ) return;
    const methods = [
      ['setPointerCapture', function capture(pointerId) { return setPointerCapture(pointerId, node); }],
      ['releasePointerCapture', function releaseCapture(pointerId) { return releasePointerCapture(pointerId, node); }],
      ['hasPointerCapture', function hasCapture(pointerId) { return hasPointerCapture(pointerId, node); }],
    ];
    const saved = new Map();
    for (const [name] of methods) {
      saved.set(name, Object.getOwnPropertyDescriptor(node, name) || null);
    }
    const installed = new Map();
    try {
      for (const [name, fn] of methods) {
        defineHiddenMethod(node, name, fn);
        installed.set(name, fn);
      }
    } catch {
      for (const [name, fn] of installed) {
        if (node[name] !== fn) continue;
        try {
          const original = saved.get(name);
          if (original) Object.defineProperty(node, name, original);
          else delete node[name];
        } catch { /* 回滚尽力而为 */ }
      }
      return;
    }
    state.captureApi.set(node, { saved, installed });
  }

  function restoreCaptureApi(node, entry) {
    if (!entry || !(entry.saved instanceof Map)) return;
    for (const [name, original] of entry.saved) {
      try {
        const installed = entry.installed ? entry.installed.get(name) : null;
        const current = Object.getOwnPropertyDescriptor(node, name);
        if (!installed || !current || current.value !== installed) continue;
        if (original) Object.defineProperty(node, name, original);
        else delete node[name];
      } catch { /* 清理异常不阻塞 dispose */ }
    }
  }

  function ensureCaptureApiOnPath(target) {
    let cur = target;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      installCaptureApi(cur);
      cur = cur.parentNode;
      guard += 1;
    }
  }

  // ---- 焦点 ----
  function activeElementNode() {
    const active = doc.activeElement;
    return active && typeof active === 'object' && active.nodeType === 1 ? active : null;
  }

  function dispatchFocusPair(bubbleType, target, relatedTarget) {
    if (syntheticFocusPairDepth >= 8) return;
    syntheticFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent(bubbleType, {
        bubbles: true,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      syntheticFocusPairDepth -= 1;
    }
  }

  function dispatchFocusEvent(type, target, relatedTarget) {
    syntheticFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent(type, {
        bubbles: false,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      syntheticFocusPairDepth -= 1;
    }
    // 冒泡对应事件（附加式，与规范顺序一致）：focusout 紧随 blur、focusin 紧随 focus。
    // 仅在焦点仍归属目标时派发，避免处理器内重入改焦后发出过期通知；
    // focusout/focusin 处理器 preventDefault 不影响既成焦点状态（cancelable=false）。
    if (type === 'blur' && activeElementNode() !== target) {
      dispatchFocusPair('focusout', target, relatedTarget);
    } else if (type === 'focus' && activeElementNode() === target) {
      dispatchFocusPair('focusin', target, relatedTarget);
    }
  }

  // 数组形态布局归一化（scroll-into-view 专用）：复用 geometry.normalizeRect。
  function rectOf(node) {
    try { return normalizeRect(layoutOf(node)); } catch { return null; }
  }

  function clampScroll(v, max) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
    const m = typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : 0;
    return Math.min(Math.max(v, 0), m);
  }

  function isTypedStyleRow(style) {
    if (!style || typeof style !== 'object') return false;
    if (typeof ArrayBuffer !== 'undefined') {
      if (style instanceof ArrayBuffer) return true;
      if (ArrayBuffer.isView(style)) return true;
    }
    return !!(style.u32 && typeof style.u32.length === 'number');
  }

  // StyleRecord v2 (128-word) rows: overflow axes live at v2 words 5/6 as
  // 1-based enum codes (0 unset, visible=1, hidden=2, scroll=3, auto=4,
  // clip=5); map them onto the legacy OVERFLOW codes the classifiers below
  // already understand. Retired 80-word v1 records are never read through the
  // v1 slot table (S6-5d): a typed row without a readable v2 word view has no
  // declared overflow (CSS initial visible on both axes).
  const V2_OVERFLOW_TO_LEGACY = Object.freeze([
    OVERFLOW.VISIBLE, OVERFLOW.VISIBLE, OVERFLOW.HIDDEN, OVERFLOW.SCROLL,
    OVERFLOW.AUTO, OVERFLOW.CLIP,
  ]);
  function styleWordLength(style) {
    try {
      if (style instanceof ArrayBuffer) return Math.floor(style.byteLength / 4);
      if (ArrayBuffer.isView(style)) {
        return typeof style.length === 'number' ? style.length : Math.floor(style.byteLength / 4);
      }
      if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number') {
        return style.u32.length;
      }
    } catch { return 0; }
    return 0;
  }
  function isV2StyleRecordLike(style) {
    return !!style && typeof style === 'object'
      && styleWordLength(style) >= STYLE_RECORD_V2_STRIDE_WORDS;
  }
  function v2WordsOf(style) {
    try {
      if (style instanceof ArrayBuffer) {
        if (style.byteLength < STYLE_RECORD_V2_STRIDE_WORDS * 4) return null;
        return new Uint32Array(style, 0, STYLE_RECORD_V2_STRIDE_WORDS);
      }
      if (ArrayBuffer.isView(style)) {
        if (style instanceof Uint32Array) {
          return style.length >= STYLE_RECORD_V2_STRIDE_WORDS
            ? style.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS) : null;
        }
        if (style.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
          return new Uint32Array(style.buffer, style.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
        }
        return null;
      }
      if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number'
        && style.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
        return style.u32;
      }
    } catch { return null; }
    return null;
  }
  function v2OverflowLegacyCode(words, word) {
    const code = words[word] >>> 0;
    return code <= 5 ? V2_OVERFLOW_TO_LEGACY[code] : OVERFLOW.VISIBLE;
  }

  // CSS overflow 值分类：'visible' | 'clip' | 'scrollable'（auto/scroll/hidden 均可编程滚动）。
  // 字符串支持多 token（如 VStyleDeclaration 双值简写 "auto scroll"），数值对应 OVERFLOW 枚举。
  function overflowValueKind(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value === OVERFLOW.HIDDEN || value === OVERFLOW.SCROLL || value === OVERFLOW.AUTO) return 'scrollable';
      if (value === OVERFLOW.CLIP) return 'clip';
      if (value === OVERFLOW.VISIBLE) return 'visible';
      return null;
    }
    if (typeof value === 'string') {
      const tokens = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!tokens.length || tokens.length > 2) return null;
      for (const t of tokens) {
        if (t !== 'visible' && t !== 'clip' && t !== 'auto' && t !== 'scroll' && t !== 'hidden') return null;
      }
      // CSS Overflow 3：仅当另一轴既非 visible 也非 clip 时，visible→auto、clip→hidden（可编程滚动）。
      if (tokens.some((t) => t === 'auto' || t === 'scroll' || t === 'hidden')) return 'scrollable';
      return tokens[0] === 'clip' && tokens.every((t) => t === 'clip') ? 'clip' : 'visible';
    }
    return null;
  }

  function readAxisOverflowRaw(raw, axis) {
    const shortKey = axis === 'x' ? 'overflowX' : 'overflowY';
    const kebabKey = axis === 'x' ? 'overflow-x' : 'overflow-y';
    let val = raw[shortKey];
    if (val === undefined || val === '') val = raw[kebabKey];
    if ((val === undefined || val === '') && typeof raw.getPropertyValue === 'function') {
      try { val = raw.getPropertyValue(kebabKey); } catch { val = undefined; }
    }
    if (val !== undefined && val !== '' && val !== null) return val;
    return raw.overflow;
  }

  function overflowAxesOf(node) {
    try {
      const raw = styleOf(node);
      if (!raw || typeof raw !== 'object') return null;
      let kx;
      let ky;
      if (isV2StyleRecordLike(raw)) {
        const words = v2WordsOf(raw);
        if (words) {
          kx = overflowValueKind(v2OverflowLegacyCode(words, STYLE_V2_WORD.OVERFLOW_X));
          ky = overflowValueKind(v2OverflowLegacyCode(words, STYLE_V2_WORD.OVERFLOW_Y));
        }
      } else if (isTypedStyleRow(raw)) {
        // Typed row without a v2 word view (retired v1 record / malformed row):
        // no declared overflow, CSS initial visible on both axes.
        kx = 'visible';
        ky = 'visible';
      } else {
        kx = overflowValueKind(readAxisOverflowRaw(raw, 'x'));
        ky = overflowValueKind(readAxisOverflowRaw(raw, 'y'));
      }
      kx = kx || 'visible';
      ky = ky || 'visible';
      // CSS Overflow 3 computed-value conversion (M687): when one axis is
      // visible/clip and the other is not visible/clip, the first computes to
      // auto (visible) / hidden (clip) — both programmatically scrollable.
      // String values already convert inside overflowValueKind; v2 enum
      // words arrive per-axis, so the conversion happens here.
      if (kx === 'visible' && ky !== 'visible' && ky !== 'clip') kx = 'scrollable';
      if (ky === 'visible' && kx !== 'visible' && kx !== 'clip') ky = 'scrollable';
      if (kx === 'clip' && ky !== 'visible' && ky !== 'clip') kx = 'scrollable';
      if (ky === 'clip' && kx !== 'visible' && kx !== 'clip') ky = 'scrollable';
      return { x: kx, y: ky };
    } catch { return null; }
  }

  function isScrollableAxis(kind) {
    return kind === 'scrollable';
  }

  function scrollRectOf(node) {
    return rectOf(node);
  }

  // position 分类：StyleRecord v2 word 2 枚举码（3 absolute / 4 fixed / 5 sticky），
  // 或行内 position 字符串 / 旧 POSITION 数值枚举（0..4 = static/relative/absolute/fixed/sticky）。
  const PLAIN_POSITION_KEYWORDS = ['static', 'relative', 'absolute', 'fixed', 'sticky'];
  function positionKindFromRaw(raw) {
    if (isV2StyleRecordLike(raw)) {
      const words = v2WordsOf(raw);
      const code = words ? (words[STYLE_V2_WORD.POSITION] >>> 0) : 0;
      if (code === 4) return 'fixed';
      if (code === 5) return 'sticky';
      if (code === 3) return 'absolute';
      return null;
    }
    if (!raw || typeof raw !== 'object' || isTypedStyleRow(raw)) return null;
    let p = raw.position;
    if (typeof p !== 'string' && (p === undefined || p === null || p === '') && typeof raw.getPropertyValue === 'function') {
      try { p = raw.getPropertyValue('position'); } catch { p = undefined; }
    }
    if (typeof p === 'string') {
      const t = p.trim().toLowerCase();
      return t === 'fixed' || t === 'sticky' || t === 'absolute' ? t : null;
    }
    if (typeof p === 'number' && Number.isInteger(p)) {
      const kw = PLAIN_POSITION_KEYWORDS[p];
      return kw === 'fixed' || kw === 'sticky' || kw === 'absolute' ? kw : null;
    }
    return null;
  }
  function styleRawOf(node) {
    try { return styleOf(node); } catch { return null; }
  }
  function positionKindOf(node) {
    return positionKindFromRaw(styleRawOf(node));
  }

  // StyleRecord v2 像素字读取（f32 位模式 -> JS number），M864 sticky 流位估计用。
  const styleF32ScratchU32 = new Uint32Array(1);
  const styleF32ScratchF32 = new Float32Array(styleF32ScratchU32.buffer);
  function f32WordToNumber(word) {
    styleF32ScratchU32[0] = word >>> 0;
    return styleF32ScratchF32[0];
  }
  function v2PxOf(words, unitWord, valueWord) {
    if (!words) return null;
    const unit = words[unitWord] >>> 0;
    if (unit !== 1) return null;
    const v = f32WordToNumber(words[valueWord]);
    return Number.isFinite(v) ? v : null;
  }
  // 父容器是否竖向块级流（sticky 流位估计用）：v2 display 0/block/table/list-item/flow-root
  // 或 plain display 字符串同名；flex/grid/inline 等按非块流处理（保守退回视觉锚定）。
  const PLAIN_DISPLAY_TO_V2 = [1, 2, 3, 4, 5, 6, 7, 8, 11, 9, 12, 9, 9, 9, 9, 13, 9, 9, 9];
  function displayIsBlockFlow(raw, words) {
    let code = 0;
    if (words) {
      code = words[STYLE_V2_WORD.DISPLAY] >>> 0;
    } else if (raw && typeof raw === 'object' && !isTypedStyleRow(raw)) {
      let d = raw.display;
      if ((d === undefined || d === null || d === '') && typeof raw.getPropertyValue === 'function') {
        try { d = raw.getPropertyValue('display'); } catch { d = undefined; }
      }
      if (typeof d === 'string') {
        const t = d.trim().toLowerCase();
        if (t === '' || t === 'block' || t === 'table' || t === 'list-item' || t === 'flow-root') code = 2;
        else if (t !== 'initial' && t !== 'unset') code = -1;
      } else if (typeof d === 'number' && Number.isInteger(d) && d >= 0 && d < PLAIN_DISPLAY_TO_V2.length) {
        code = PLAIN_DISPLAY_TO_V2[d];
      }
    }
    return code === 0 || code === 2 || code === 9 || code === 10 || code === 14;
  }
  function pxFromStyleValue(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))px\s*$/i.exec(v);
      if (m) { const n = Number(m[1]); return Number.isFinite(n) ? n : 0; }
    }
    return 0;
  }
  function plainPropOf(raw, camel, kebab) {
    let v = raw[camel];
    if ((v === undefined || v === null || v === '') && kebab) v = raw[kebab];
    if ((v === undefined || v === null || v === '') && typeof raw.getPropertyValue === 'function') {
      try { v = raw.getPropertyValue(kebab || camel); } catch { v = undefined; }
    }
    return v;
  }
  // 容器内容原点相对其 border box 左上角的偏移（border + padding px）与
  // flow 兄弟游标推进用的 margin（bottom/left）px。
  function boxMetricsOf(raw, words) {
    const top = words
      ? (v2PxOf(words, 35, 36) ?? 0) + (v2PxOf(words, 27, 28) ?? 0)
      : (raw && typeof raw === 'object' && !isTypedStyleRow(raw) && !isV2StyleRecordLike(raw)
        ? pxFromStyleValue(plainPropOf(raw, 'borderTopWidth', 'border-top-width')) + pxFromStyleValue(plainPropOf(raw, 'paddingTop', 'padding-top'))
        : 0);
    const left = words
      ? (v2PxOf(words, 41, 42) ?? 0) + (v2PxOf(words, 33, 34) ?? 0)
      : (raw && typeof raw === 'object' && !isTypedStyleRow(raw) && !isV2StyleRecordLike(raw)
        ? pxFromStyleValue(plainPropOf(raw, 'borderLeftWidth', 'border-left-width')) + pxFromStyleValue(plainPropOf(raw, 'paddingLeft', 'padding-left'))
        : 0);
    const marginBottom = words
      ? (v2PxOf(words, 23, 24) ?? 0)
      : (raw && typeof raw === 'object' && !isTypedStyleRow(raw) && !isV2StyleRecordLike(raw)
        ? pxFromStyleValue(plainPropOf(raw, 'marginBottom', 'margin-bottom'))
        : 0);
    const marginTop = words
      ? (v2PxOf(words, 19, 20) ?? 0)
      : (raw && typeof raw === 'object' && !isTypedStyleRow(raw) && !isV2StyleRecordLike(raw)
        ? pxFromStyleValue(plainPropOf(raw, 'marginTop', 'margin-top'))
        : 0);
    const marginLeft = words
      ? (v2PxOf(words, 25, 26) ?? 0)
      : (raw && typeof raw === 'object' && !isTypedStyleRow(raw) && !isV2StyleRecordLike(raw)
        ? pxFromStyleValue(plainPropOf(raw, 'marginLeft', 'margin-left'))
        : 0);
    return { top, left, marginTop, marginBottom, marginLeft };
  }
  // 元素样式元：position kind / 是否块流 / 盒内缩 / margin；读异常回退普通流默认值。
  function elementFlowMetaOf(node) {
    let raw = null;
    try { raw = styleOf(node); } catch { raw = null; }
    const words = isV2StyleRecordLike(raw) ? v2WordsOf(raw) : null;
    const kind = positionKindFromRaw(raw);
    const block = displayIsBlockFlow(raw, words);
    const metrics = boxMetricsOf(raw, words);
    return { kind, block, metrics };
  }

  // 滚动平移系数探测（M864）：同一套 bridge 既服务 M831 这种「写 scrollTop 后
  // 后代布局矩形被平移 -scrollTop」的真实布局，也服务只读静态 Map 的既有测试夹具。
  // 首次以系数 1（M831 口径）假设；观察到滚动量变化时用探针后代的布局位移/滚动位移
  // 判定系数（平移=1，静态夹具=0），并按容器缓存。仅影响把矩形还原到未滚动内容坐标
  // 时的回加量，不改变写入本身。
  const scrollTranslationAnchors = new WeakMap();
  function scrollProbeOf(container) {
    const stack = [];
    const kids = Array.isArray(container.childNodes) ? container.childNodes : [];
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    let visited = 0;
    while (stack.length && visited < 256) {
      const node = stack.pop();
      visited += 1;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 1) {
        const pk = positionKindOf(node);
        if (pk === 'fixed' || pk === 'sticky') continue;
      }
      const r = scrollRectOf(node);
      if (r) return r;
      const ck = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = ck.length - 1; i >= 0; i -= 1) stack.push(ck[i]);
    }
    return null;
  }
  function scrollTranslationFactorOf(container, axis, scrollValue) {
    const s = Number.isFinite(scrollValue) ? scrollValue : readScrollOffsetPx(container, axis);
    let anchor = scrollTranslationAnchors.get(container);
    if (!anchor) {
      anchor = { sx: null, sy: null, px: null, py: null, kx: 1, ky: 1 };
      scrollTranslationAnchors.set(container, anchor);
    }
    const sKey = axis === 'x' ? 'sx' : 'sy';
    const pKey = axis === 'x' ? 'px' : 'py';
    const kKey = axis === 'x' ? 'kx' : 'ky';
    const r = scrollProbeOf(container);
    const p = r ? (axis === 'x' ? r.x : r.y) : null;
    if (p !== null && anchor[pKey] !== null && anchor[sKey] !== null) {
      const ds = s - anchor[sKey];
      if (Math.abs(ds) > 1e-9) {
        const dr = anchor[pKey] - p;
        anchor[kKey] = (dr / ds) > 0.5 ? 1 : 0;
      }
    }
    anchor[sKey] = s;
    anchor[pKey] = p;
    return anchor[kKey];
  }
  function clipsOverflowAxis(node, axis) {
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return false;
    const axes = overflowAxesOf(node);
    if (!axes) return false;
    return axis === 'x' ? axes.x !== 'visible' : axes.y !== 'visible';
  }
  function effectiveScrollOf(node, axis, raw) {
    const s = Number.isFinite(raw) ? raw : readScrollOffsetPx(node, axis);
    // 即使 s === 0 也要记录锚点（0 → 首次滚动 的变化才能判别平移系数）。
    return s * scrollTranslationFactorOf(node, axis, s);
  }

  // 估算容器内容在未滚动内容坐标系中的最大右/下边界（M671：有界扫描带矩形后代，
  // 上限 4096 节点，防超深/超宽树爆炸）。
  // 坐标推导（M831 rust-layout 15b 后处理）：
  //   visualY = staticY - contentY - ... 具体为 rust-layout.mjs:
  //   shiftY[row] = contentY[row] + stickyY[row]（row 非 fixed），
  //   contentY = -sum(截断祖先的 scrollTop)（嵌套截断容器累加），
  //   stickyY = 祖先 sticky 的 stuck 位移之和（sticky 行再加自身位移），fixed 行 shift=0。
  // 于是 staticY = visualY + cumScrollY - stickyY，staticY - cRect.y 即未滚动内容坐标
  // （容器 border box 不随自身滚动移动，祖先滚动对 visualY 与 cRect.y 同减相消）。
  // 普通流/绝对定位后代 stickyY=0，得 staticBottom = (r.y - cRect.y) + r.height + cumEffY，
  // 即旧公式加回当前/嵌套截断滚动量；x 轴同理加 cumEffX。
  //
  // 两种特殊定位：
  //  - fixed 子树：15b shift=0 且不参与滚动范围膨胀，整棵跳过（不遍历子节点）。
  //  - sticky（M864 r2 修复）：绝不跳过其子树（其内部普通流子块必须计入真实滚动范围）。
  //    15b 给 sticky 行叠加 stuck 位移 stickyY，其后代继承该位移，导致视觉盒不能直接
  //    当静态盒用。桥内没有 rust-layout 的 stickyMap 元数据（result.sticky 未下发到
  //    input bridge 的节点或 options），因此从流兄弟累计还原 sticky 的静态占位：
  //    块级流父容器里，按 DOM 序对在流子元素推进静态流游标 cursor（跳过 absolute/fixed），
  //    sticky 子节点静态顶 = cursor，静态底 = cursor + height（正常流占位），并由
  //      stickyY = visualY + cumScrollY - staticY
  //    反推出该 sticky 的总 stuck 位移，传递给其子树后代（后代 staticY = visualY +
  //    cumScrollY - stickyY），从而子树内普通流子块也能还原未滚动静态位置且不重复计入
  //    stuck 偏移。sticky 节点自身视觉吸附盒不计入 bottom/right（防 stuck 膨胀）。
  //    非块级流父（flex/grid/inline）或无流游标时退回视觉锚定（stickyY 取 0），保守不
  //    跳过遍历。sticky 横向 stuck 同样按流游标/回退口径处理。
  function contentExtentOf(container, cRect, elRect, scrollLeft, scrollTop) {
    const sx = Number.isFinite(scrollLeft) ? scrollLeft : readScrollOffsetPx(container, 'x');
    const sy = Number.isFinite(scrollTop) ? scrollTop : readScrollOffsetPx(container, 'y');
    const ownEffX = effectiveScrollOf(container, 'x', sx);
    const ownEffY = effectiveScrollOf(container, 'y', sy);
    let contentBottom = elRect ? elRect.y - cRect.y + elRect.height + ownEffY : 0;
    let contentRight = elRect ? elRect.x - cRect.x + elRect.width + ownEffX : 0;

    const containerMeta = elementFlowMetaOf(container);
    const rootFlow = {
      enabled: containerMeta.block,
      y: containerMeta.metrics.top,
      x: containerMeta.metrics.left,
    };
    // 帧字段：node / cumX,cumY（本节点视觉盒已叠加的截断祖先有效滚动量之和）/
    // stickyX,stickyY（祖先 sticky 累计 stuck 位移）/ flow（与当前父级在流兄弟共享的可变游标）。
    const stack = [];
    const kids = Array.isArray(container.childNodes) ? container.childNodes : [];
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      stack.push({ node: kids[i], cumX: ownEffX, cumY: ownEffY, stickyX: 0, stickyY: 0, flow: rootFlow });
    }
    let visited = 0;
    while (stack.length && visited < 4096) {
      const entry = stack.pop();
      visited += 1;
      const node = entry.node;
      if (!node || typeof node !== 'object') continue;
      const isElem = node.nodeType === 1;
      let nodeEffX = 0;
      let nodeEffY = 0;
      let meta = null;
      if (isElem) {
        meta = elementFlowMetaOf(node);
        if (meta.kind === 'fixed') continue;
        if (clipsOverflowAxis(node, 'x')) nodeEffX = effectiveScrollOf(node, 'x');
        if (clipsOverflowAxis(node, 'y')) nodeEffY = effectiveScrollOf(node, 'y');
      }
      const r = scrollRectOf(node);
      const visualRelX = r ? r.x - cRect.x : 0;
      const visualRelY = r ? r.y - cRect.y : 0;
      // 视觉还原静态位（普通流/绝对定位/无流游标 sticky 的回退口径）。
      let staticY = visualRelY + entry.cumY - entry.stickyY;
      let staticX = visualRelX + entry.cumX - entry.stickyX;
      let ownStickyX = 0;
      let ownStickyY = 0;
      const inFlow = !isElem || meta.kind !== 'absolute';
      if (isElem && meta.kind === 'sticky') {
        if (inFlow && entry.flow.enabled && Number.isFinite(entry.flow.y)) {
          // sticky 正常流静态顶 = 兄弟流游标（不含视觉吸附位移）；静态底 = 静态顶 + 高度。
          staticY = entry.flow.y;
        }
        // 视觉盒含祖先与自身 stuck 位移：own = visual + cum - 祖先sticky - static。
        ownStickyY = visualRelY + entry.cumY - entry.stickyY - staticY;
        ownStickyX = 0;
      }
      const totalStickyX = entry.stickyX + ownStickyX;
      const totalStickyY = entry.stickyY + ownStickyY;

      if (r) {
        // sticky 节点自身只用静态流占位（游标锚定）的底/右，避免吸附视觉盒吹大范围；
        // 普通流/绝对定位沿用视觉还原的静态底/右。
        const bottom = staticY + r.height;
        const right = staticX + r.width;
        if (bottom > contentBottom) contentBottom = bottom;
        if (right > contentRight) contentRight = right;
      }
      // 推进父级在流兄弟共享游标：下一个在流兄弟的静态顶 >= 本元素静态底 + margin。
      if (isElem && inFlow && entry.flow.enabled && r) {
        const bottomHere = staticY + r.height + (meta.metrics.marginBottom || 0);
        if (bottomHere > entry.flow.y) entry.flow.y = bottomHere;
      }
      const ck = Array.isArray(node.childNodes) ? node.childNodes : [];
      if (ck.length === 0) continue;
      const childCumX = entry.cumX + nodeEffX;
      const childCumY = entry.cumY + nodeEffY;
      let childFlow = entry.flow;
      if (isElem && meta && meta.block && r) {
        // 块级流子元素用本节点静态位 + border/padding 起新游标（sticky 子树内子块也能
        // 从 sticky 静态基准还原，不受 stuck 位移影响）。
        childFlow = {
          enabled: true,
          y: staticY + meta.metrics.top,
          x: staticX + meta.metrics.left,
        };
      } else if (isElem) {
        // 非块级流父（flex/grid/inline 等）：子级不共用父的流游标，避免用错轴位次。
        childFlow = { enabled: false, y: NaN, x: NaN };
      }
      for (let i = ck.length - 1; i >= 0; i -= 1) {
        stack.push({
          node: ck[i],
          cumX: childCumX,
          cumY: childCumY,
          stickyX: totalStickyX,
          stickyY: totalStickyY,
          flow: childFlow,
        });
      }
    }
    return { contentBottom, contentRight };
  }

  // ---- M887：wheel 默认滚动链 / touch-action 手势门控 ----
  // 手势可滚动轴分类：auto/scroll 为 'gesture'（用户手势可滚），hidden 为
  // 'programmatic'（仅编程滚动，scrollIntoView 口径），clip/visible 原样；
  // 随后按 CSS Overflow 3 计算值转换把单轴 visible/clip 折算（visible→auto
  // 手势可滚、clip→hidden 编程可滚）。与 overflowAxesOf 同源解析（StyleRecord
  // 枚举槽 + 对象字符串/双值简写），区别仅在 hidden 不算手势可滚。
  function gestureKindOfNumber(value) {
    if (value === OVERFLOW.AUTO || value === OVERFLOW.SCROLL) return 'gesture';
    if (value === OVERFLOW.HIDDEN) return 'programmatic';
    if (value === OVERFLOW.CLIP) return 'clip';
    if (value === OVERFLOW.VISIBLE) return 'visible';
    return null;
  }

  function gestureKindOfToken(token) {
    if (token === 'auto' || token === 'scroll') return 'gesture';
    if (token === 'hidden') return 'programmatic';
    if (token === 'clip') return 'clip';
    if (token === 'visible') return 'visible';
    return null;
  }

  function gestureOverflowAxesOf(node) {
    try {
      const raw = styleOf(node);
      if (!raw || typeof raw !== 'object') return { x: false, y: false };
      let kx;
      let ky;
      if (isV2StyleRecordLike(raw)) {
        const words = v2WordsOf(raw);
        if (words) {
          kx = gestureKindOfNumber(v2OverflowLegacyCode(words, STYLE_V2_WORD.OVERFLOW_X));
          ky = gestureKindOfNumber(v2OverflowLegacyCode(words, STYLE_V2_WORD.OVERFLOW_Y));
        }
      } else if (isTypedStyleRow(raw)) {
        // Typed row without a v2 word view (retired v1 record / malformed row):
        // no declared overflow, so neither axis takes a touch gesture.
        kx = 'visible';
        ky = 'visible';
      } else {
        const axisKind = (axis) => {
          const shortKey = axis === 'x' ? 'overflowX' : 'overflowY';
          const kebabKey = axis === 'x' ? 'overflow-x' : 'overflow-y';
          let val = raw[shortKey];
          if (val === undefined || val === '') val = raw[kebabKey];
          if ((val === undefined || val === '') && typeof raw.getPropertyValue === 'function') {
            try { val = raw.getPropertyValue(kebabKey); } catch { val = undefined; }
          }
          if (val !== undefined && val !== null && val !== '') {
            if (typeof val === 'number') return gestureKindOfNumber(val);
            if (typeof val === 'string') {
              const tokens = val.trim().toLowerCase().split(/\s+/).filter(Boolean);
              return tokens.length === 1 ? gestureKindOfToken(tokens[0]) : null;
            }
            return null;
          }
          const shorthand = raw.overflow;
          if (typeof shorthand === 'number') return gestureKindOfNumber(shorthand);
          if (typeof shorthand === 'string') {
            const tokens = shorthand.trim().toLowerCase().split(/\s+/).filter(Boolean);
            if (tokens.length === 1) return gestureKindOfToken(tokens[0]);
            if (tokens.length === 2) return gestureKindOfToken(axis === 'x' ? tokens[0] : tokens[1]);
          }
          return null;
        };
        kx = axisKind('x');
        ky = axisKind('y');
      }
      kx = kx || 'visible';
      ky = ky || 'visible';
      const nonVisibleClip = (k) => k === 'gesture' || k === 'programmatic';
      if (kx === 'visible' && nonVisibleClip(ky)) kx = 'gesture';
      if (ky === 'visible' && nonVisibleClip(kx)) ky = 'gesture';
      if (kx === 'clip' && nonVisibleClip(ky)) kx = 'programmatic';
      if (ky === 'clip' && nonVisibleClip(kx)) ky = 'programmatic';
      return { x: kx === 'gesture', y: ky === 'gesture' };
    } catch {
      return { x: false, y: false };
    }
  }

  function readOverscrollAxisRaw(raw, axis) {
    if (!raw || typeof raw !== 'object' || isTypedStyleRow(raw)) return undefined;
    const shortKey = axis === 'x' ? 'overscrollBehaviorX' : 'overscrollBehaviorY';
    const kebabKey = axis === 'x' ? 'overscroll-behavior-x' : 'overscroll-behavior-y';
    let val = raw[shortKey];
    if (typeof val !== 'string' || val.trim() === '') val = raw[kebabKey];
    if ((typeof val !== 'string' || val.trim() === '') && typeof raw.getPropertyValue === 'function') {
      try {
        const viaGetter = raw.getPropertyValue(kebabKey);
        if (typeof viaGetter === 'string' && viaGetter.trim() !== '') val = viaGetter;
      } catch { /* 读取异常按无声明处理 */ }
    }
    return typeof val === 'string' && val.trim() !== '' ? val : undefined;
  }

  function overscrollAxesOf(node) {
    const fallback = { x: 'auto', y: 'auto' };
    try {
      const raw = styleOf(node);
      if (!raw || typeof raw !== 'object' || isTypedStyleRow(raw)) return fallback;
      let shorthand;
      if (typeof raw.overscrollBehavior === 'string') shorthand = raw.overscrollBehavior;
      else if (typeof raw['overscroll-behavior'] === 'string') shorthand = raw['overscroll-behavior'];
      else if (typeof raw.getPropertyValue === 'function') {
        try { shorthand = raw.getPropertyValue('overscroll-behavior'); } catch { shorthand = undefined; }
      }
      const parsed = parseOverscrollBehavior(typeof shorthand === 'string' ? shorthand : undefined);
      const xSingle = readOverscrollAxisRaw(raw, 'x');
      const ySingle = readOverscrollAxisRaw(raw, 'y');
      return {
        x: xSingle !== undefined ? parseOverscrollBehavior(xSingle).x : parsed.x,
        y: ySingle !== undefined ? parseOverscrollBehavior(ySingle).y : parsed.y,
      };
    } catch {
      return fallback;
    }
  }

  function readScrollOffsetPx(node, axis) {
    try {
      const v = Number(axis === 'x' ? node.scrollLeft : node.scrollTop);
      return Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  }

  // 写入单个滚动轴并返回实际应用的位移（读回差值）：宿主 setter 拒绝/只读/
  // 自行钳制到不同上限时按真实落盘差计入消费量；未变化返回 0。
  function writeScrollOffsetPx(node, axis, next) {
    const prop = axis === 'x' ? 'scrollLeft' : 'scrollTop';
    const before = readScrollOffsetPx(node, axis);
    try {
      node[prop] = next;
    } catch {
      return 0;
    }
    const after = readScrollOffsetPx(node, axis);
    return after === before ? 0 : after - before;
  }

  // 容器单轴最大滚动偏移：显式 scrollWidth/Height 优先（宿主真实度量），
  // 否则按后代布局矩形估算未滚动内容范围（与 scrollIntoView 同口径）；无矩形信息
  // 时为 0（不可消费，不伪造）。cRect 与传入的当前滚动偏移须来自同一次读取时刻。
  function layoutRangeMaxOf(node, axis, cRect, curLeft, curTop) {
    if (!cRect) return null;
    const sx = Number.isFinite(curLeft) ? curLeft : readScrollOffsetPx(node, 'x');
    const sy = Number.isFinite(curTop) ? curTop : readScrollOffsetPx(node, 'y');
    const effX = effectiveScrollOf(node, 'x', sx);
    const effY = effectiveScrollOf(node, 'y', sy);
    // 种子取未滚动原点（加上平移系数折算后的偏移还原后为 0），避免把当前滚动量本身算作内容下边界。
    const seed = { x: cRect.x - effX, y: cRect.y - effY, width: 0, height: 0 };
    const ext = contentExtentOf(node, cRect, seed, sx, sy);
    return axis === 'x'
      ? Math.max(0, ext.contentRight - cRect.width)
      : Math.max(0, ext.contentBottom - cRect.height);
  }

  function scrollRangeMaxOf(node, axis, cRect, curLeft, curTop) {
    try {
      const size = Number(axis === 'x' ? node.scrollWidth : node.scrollHeight);
      const client = cRect
        ? (axis === 'x' ? cRect.width : cRect.height)
        : Number(axis === 'x' ? node.clientWidth : node.clientHeight);
      if (Number.isFinite(size) && Number.isFinite(client) && size > client) return size - client;
    } catch { /* 度量读取异常走布局估算 */ }
    return layoutRangeMaxOf(node, axis, cRect, curLeft, curTop) ?? 0;
  }

  function dispatchScrollNotation(node) {
    if (!node || typeof node.dispatchEvent !== 'function') return;
    const ev = buildEvent('scroll', { bubbles: false, cancelable: false, detail: 0 });
    dispatchEventSafe(node, ev);
    stats.scrollEvents += 1;
  }

  // wheel 默认滚动链：从命中目标沿元素祖先链逐个可滚动容器消费归一化逻辑
  // 像素增量；单容器内两轴独立钳制，剩余按链外传；overscroll-behavior 为
  // contain/none 的可滚动轴在消费后截断该轴剩余（传播边界）。返回是否有
  // 任一容器实际滚动。
  function applyWheelScrollChain(target, norm) {
    const deltas = normalizeWheelDeltas(norm.deltaX, norm.deltaY, norm.deltaMode, resolveViewport());
    let remainingX = deltas.x;
    let remainingY = deltas.y;
    if (remainingX === 0 && remainingY === 0) return false;
    let consumed = false;
    // 每次消费轴都重新读取该容器的 cRect 与最新 scrollLeft/scrollTop，保证二者同一时刻，
    // 不混用上一次滚动（或 x 轴写入触发布局刷新）前的旧矩形与新滚动偏移。
    const consumeAxis = (node, axis, remaining) => {
      const cRect = scrollRectOf(node);
      if (!cRect) return 0;
      const curLeft = readScrollOffsetPx(node, 'x');
      const curTop = readScrollOffsetPx(node, 'y');
      const cur = axis === 'x' ? curLeft : curTop;
      const max = scrollRangeMaxOf(node, axis, cRect, curLeft, curTop);
      if (!(max > 0)) return 0;
      const next = clampScroll(cur + remaining, max);
      if (next === cur) return 0;
      return writeScrollOffsetPx(node, axis, next);
    };
    for (const node of elementChainOf(target)) {
      if (remainingX === 0 && remainingY === 0) break;
      const isRoot = node === rootElement();
      const gesture = gestureOverflowAxesOf(node);
      const canX = gesture.x || isRoot;
      const canY = gesture.y || isRoot;
      if (!canX && !canY) continue;
      let nodeChanged = false;
      if (remainingX !== 0 && canX) {
        const applied = consumeAxis(node, 'x', remainingX);
        if (applied !== 0) {
          remainingX -= applied;
          nodeChanged = true;
          consumed = true;
        }
      }
      if (remainingY !== 0 && canY) {
        const applied = consumeAxis(node, 'y', remainingY);
        if (applied !== 0) {
          remainingY -= applied;
          nodeChanged = true;
          consumed = true;
        }
      }
      if (nodeChanged) dispatchScrollNotation(node);
      if (remainingX !== 0 || remainingY !== 0) {
        const over = overscrollAxesOf(node);
        if (remainingX !== 0 && canX && over.x !== 'auto') remainingX = 0;
        if (remainingY !== 0 && canY && over.y !== 'auto') remainingY = 0;
      }
    }
    return consumed;
  }

  function readTouchActionRaw(node) {
    try {
      const raw = styleOf(node);
      if (!raw || typeof raw !== 'object' || isTypedStyleRow(raw)) return undefined;
      let val = raw.touchAction;
      if (typeof val !== 'string' || val.trim() === '') val = raw['touch-action'];
      if ((typeof val !== 'string' || val.trim() === '') && typeof raw.getPropertyValue === 'function') {
        try {
          const viaGetter = raw.getPropertyValue('touch-action');
          if (typeof viaGetter === 'string' && viaGetter.trim() !== '') val = viaGetter;
        } catch { /* 读取异常按无声明处理 */ }
      }
      return typeof val === 'string' && val.trim() !== '' ? val : undefined;
    } catch {
      return undefined;
    }
  }

  // touch-action 交集（逐轴）：从按压/捕获目标沿祖先链逐元素 AND，取到
  // 「该轴首个手势可滚动容器（含其自身）」为止——浏览器语义为交集取到实现
  // 该手势的滚动容器为止，其上的祖先不再收紧。未声明元素按初始值 auto 不
  // 收紧；链上无该轴手势滚动容器时该轴返回 false（无接管者，按普通拖拽走）。
  // 判定口径：链段内任一元素禁某轴 → 该轴收紧为 false；链段内全允许且
  // 段内存在该轴手势滚动容器 → true。
  function allowedTouchPanOf(start) {
    const out = { x: 'pending', y: 'pending', pinchZoom: true };
    for (const node of elementChainOf(start)) {
      const parsed = parseTouchAction(readTouchActionRaw(node));
      const axes = gestureOverflowAxesOf(node);
      if (out.x === 'pending') {
        if (!parsed.panX) out.x = false;
        else if (axes.x) out.x = true;
      }
      if (out.y === 'pending') {
        if (!parsed.panY) out.y = false;
        else if (axes.y) out.y = true;
      }
      out.pinchZoom = out.pinchZoom && parsed.pinchZoom;
      if (out.x !== 'pending' && out.y !== 'pending') break;
    }
    return {
      x: out.x === true,
      y: out.y === true,
      pinchZoom: out.pinchZoom,
    };
  }

  function hasGestureScroller(start, axis) {
    for (const node of elementChainOf(start)) {
      if (gestureOverflowAxesOf(node)[axis]) return true;
    }
    return false;
  }

  // touch-action 允许轴（已由 allowedTouchPanOf 确认链上存在手势可滚动容器
  // 且目标到该容器的交集允许）时浏览器接管手势：向按压目标补发 pointercancel
  // 并结束该按压序列（与 handlePointerCancel 同清理口径，另记
  // touchScrollCancels）。返回 handlePointerMove 的约定结果 false。
  function cancelTouchPressForScroll(pointerId, press, captureTarget, x, y, norm) {
    const target = captureTarget || press.downTarget;
    ensureCaptureApiOnPath(target);
    const prevPos = state.movementPositions.get(movementTrackerKeyForPointer(pointerId));
    const lastX = prevPos ? prevPos.x : press.lastX;
    const lastY = prevPos ? prevPos.y : press.lastY;
    const ev = buildEvent('pointercancel', {
      bubbles: true,
      cancelable: false,
      x,
      y,
      button: press.button,
      buttons: 0,
      pointerId,
      pointerType: 'touch',
      isPrimary: press.isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
      movementX: x - lastX,
      movementY: y - lastY,
    });
    dispatchEventSafe(target, ev);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true, x, y, pointerType: 'touch', timeStamp: norm.timeStamp,
      });
    }
    state.presses.delete(press.key);
    forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
    state.implicitSuppressed.delete(pointerId);
    state.touchScrollCancelled.add(pointerId);
    dropTouchHover(pointerId);
    applyEffectiveHover();
    syncHoverBoundary({
      channel: 'pointer', x, y, pointerId, pointerType: 'touch',
      compatSuppressed: press.compatSuppressed, timeStamp: norm.timeStamp,
      ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey,
    });
    recomputeActiveChain();
    stats.pointercancel += 1;
    stats.touchScrollCancels += 1;
    recordLastEvent('pointercancel', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType: 'touch' });
    return false;
  }

  // 容器内容坐标（未滚动布局盒）：contentPos = elRect - cRect，可见窗口 = [curScroll, curScroll + clientSize]。
  function scrollTargetInContainer(elRect, cRect, curTop, curLeft, maxTop, maxLeft) {
    const contentTop = elRect.y - cRect.y;
    const contentLeft = elRect.x - cRect.x;
    let nextTop = curTop;
    let nextLeft = curLeft;
    if (contentTop < curTop) {
      nextTop = contentTop;
    } else if (contentTop + elRect.height > curTop + cRect.height) {
      // 目标高于可视区时对齐其上边缘，否则最小滚动露出下边缘。
      nextTop = elRect.height > cRect.height ? contentTop : contentTop + elRect.height - cRect.height;
    }
    if (contentLeft < curLeft) {
      nextLeft = contentLeft;
    } else if (contentLeft + elRect.width > curLeft + cRect.width) {
      nextLeft = elRect.width > cRect.width ? contentLeft : contentLeft + elRect.width - cRect.width;
    }
    return { top: clampScroll(nextTop, maxTop), left: clampScroll(nextLeft, maxLeft) };
  }

  function writeContainerScroll(container, top, left) {
    let wrote = false;
    try {
      const beforeTop = Number(container.scrollTop);
      container.scrollTop = top;
      if (typeof container.scrollTop !== 'number' || !Number.isFinite(beforeTop) || Math.abs(container.scrollTop - top) <= 0.5 || container.scrollTop !== beforeTop) wrote = true;
    } catch { /* 只读忽略 */ }
    try {
      const beforeLeft = Number(container.scrollLeft);
      container.scrollLeft = left;
      if (typeof container.scrollLeft !== 'number' || !Number.isFinite(beforeLeft) || Math.abs(container.scrollLeft - left) <= 0.5 || container.scrollLeft !== beforeLeft) wrote = true;
    } catch { /* 只读忽略 */ }
    return wrote;
  }

  function scrollIntoViewForFocus(el) {
    if (preventScrollOnFocus || !el || typeof el !== 'object') return;
    // 宿主节点实现原生 scrollIntoView 时：DOM 语义是把 el 自身滚入视野，必须调在目标 el 上
    // （M662 误调在祖先 cur 上——cur.scrollIntoView 滚的是祖先自己）。宿主钩子抛错时回退本地滚动。
    if (typeof el.scrollIntoView === 'function') {
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      } catch { /* 钩子抛错：继续本地容器最小滚动 */ }
    }
    const elRect = scrollRectOf(el);
    if (!elRect) return;
    // 容器层：沿祖先链自近及远对所有可滚动祖先做最小滚动（内层先滚，外层再把内层可见区纳入）。
    // M831 后布局矩形已含 -scrollTop/-scrollLeft 屏幕平移：每轮处理祖先 cur 时重读 el 当前矩形
    // （内层写入 scrollTop 后 el 相对外层的位置也随之移动），并把 curTop/curLeft 加回
    // el 相对 cRect 的偏移还原未滚动内容坐标（窗口即 [curTop, curTop + cRect.height]）。
    let cur = el.parentNode;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      guard += 1;
      const axes = overflowAxesOf(cur);
      if (axes && (isScrollableAxis(axes.x) || isScrollableAxis(axes.y))) {
        const cRect = scrollRectOf(cur);
        const elNow = scrollRectOf(el) || elRect;
        if (cRect && elNow) {
          let curTop = 0;
          let curLeft = 0;
          try { const v = Number(cur.scrollTop); if (Number.isFinite(v)) curTop = v; } catch { curTop = 0; }
          try { const v = Number(cur.scrollLeft); if (Number.isFinite(v)) curLeft = v; } catch { curLeft = 0; }
          const effLeft = effectiveScrollOf(cur, 'x', curLeft);
          const effTop = effectiveScrollOf(cur, 'y', curTop);
          const seed = { x: cRect.x - effLeft, y: cRect.y - effTop, width: 0, height: 0 };
          const ext = contentExtentOf(cur, cRect, seed, curLeft, curTop);
          const maxScrollTop = isScrollableAxis(axes.y) ? Math.max(0, ext.contentBottom - cRect.height) : 0;
          const maxScrollLeft = isScrollableAxis(axes.x) ? Math.max(0, ext.contentRight - cRect.width) : 0;
          if (maxScrollTop > 0 || maxScrollLeft > 0) {
            const elUnscrolled = {
              x: elNow.x + effLeft,
              y: elNow.y + effTop,
              width: elNow.width,
              height: elNow.height,
            };
            const target = scrollTargetInContainer(elUnscrolled, cRect, curTop, curLeft, maxScrollTop, maxScrollLeft);
            if (target.top !== curTop || target.left !== curLeft) {
              writeContainerScroll(cur, target.top, target.left);
            }
          }
        }
      }
      cur = cur.parentNode;
    }
  }

  function focusElement(el, relatedTarget = null, modality = 'pointer') {
    if (!el || el.nodeType !== 1) return false;
    if (!connectedToDoc(el)) return false;
    if (!isFocusableElement(el, { isExcluded: isStyleExcluded })) return false;
    reconcileFocusPseudo();
    const prev = activeElementNode();
    if (prev === el) {
      // 目标已是当前焦点（如单元素页 Tab 环绕、或已键盘聚焦的元素被指针重按）：
      // 仍按本次通道模态对账 :focus-visible（M671 键盘提升、M687 指针降级；
      // 指针文本类控件保持为真）。焦点事件不重复派发。
      const nextModality = modality === 'keyboard' ? 'keyboard' : 'pointer';
      if (nextModality !== lastFocusModality || (bridgeVisibleNodes.has(el) !== shouldShowFocusVisible(el, nextModality))) {
        lastFocusModality = nextModality;
        syncFocusRingPseudos(el, lastFocusModality);
      }
      return false;
    }
    lastFocusModality = modality === 'keyboard' ? 'keyboard' : 'pointer';
    let prevFocused = null;
    if (prev && prev !== doc.body) {
      prevFocused = prev;
      setFocusPseudo(prev, false);
      if (prev !== el) {
        // 焦点环：前一元素清除 visible（with-in 在新链同步时统一清不在链上的）。
        if (bridgeVisibleNodes.has(prev)) {
          setPseudo(prev, 'focus-visible', false);
          bridgeVisibleNodes.delete(prev);
        }
      }
      if (doc.activeElement === prev) doc.activeElement = doc.body || doc.documentElement || null;
      dispatchFocusEvent('blur', prev, el);
      stats.blurChanges += 1;
    }
    doc.activeElement = el;
    setFocusPseudo(el, true);
    syncFocusRingPseudos(el, lastFocusModality);
    dispatchFocusEvent('focus', el, relatedTarget || prevFocused);
    // M722：桥驱动切换落地后同步外部归属跟踪（后续外部 focus()/blur() 的
    // relatedTarget 与对偶合成以真实归属为准；重入改焦时以派发后实际归属为准）。
    lastExternalFocusOwner = activeElementNode() || null;
    scrollIntoViewForFocus(el);
    stats.focusChanges += 1;
    return true;
  }

  function blurActiveElement(relatedTarget = null) {
    reconcileFocusPseudo();
    const prev = activeElementNode();
    if (!prev || prev === doc.body) return false;
    setFocusPseudo(prev, false);
    clearFocusRingPseudos();
    if (doc.activeElement === prev) doc.activeElement = doc.body || doc.documentElement || null;
    dispatchFocusEvent('blur', prev, relatedTarget);
    lastExternalFocusOwner = activeElementNode() || null;
    stats.blurChanges += 1;
    return true;
  }

  // ---- label / checkbox / radio 默认激活（M671） ----
  function tagUpper(el) {
    return el && typeof el === 'object' ? String(el.tagName || el.nodeName || '').toUpperCase() : '';
  }

  function inputTypeLower(el) {
    if (tagUpper(el) !== 'INPUT') return '';
    return String(readAttrSafe(el, 'type') || el.type || 'text').trim().toLowerCase();
  }

  function rootNodeOf(node) {
    let cur = node;
    let guard = 0;
    while (cur && cur.parentNode && guard < 100000) { cur = cur.parentNode; guard += 1; }
    return cur || doc;
  }

  function findByIdInTree(root, id) {
    if (!id) return null;
    // 优先文档 id 索引 O(1) 命中；未命中或宿主文档无 _idIndex 时做一次有界前序扫描（首个树序匹配）。
    if (doc && doc._idIndex instanceof Map) {
      const set = doc._idIndex.get(id);
      if (set && set.size) {
        let best = null;
        for (const n of set) {
          if (!n || typeof n !== 'object' || !connectedToDoc(n)) continue;
          if (!best) { best = n; continue; }
          const c = compareTreePosition(best, n);
          if (c > 0) best = n;
        }
        if (best) return best;
      }
    }
    const stack = [root];
    let guard = 0;
    while (stack.length && guard < 200000) {
      const node = stack.pop();
      guard += 1;
      if (!node || typeof node !== 'object') continue;
      if (node.nodeType === 1 && readAttrSafe(node, 'id') === id) return node;
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return null;
  }

  function compareTreePosition(a, b) {
    if (a === b) return 0;
    const chainA = [];
    const chainB = [];
    let cur = a;
    let guard = 0;
    while (cur && guard < 100000) { chainA.push(cur); cur = cur.parentNode; guard += 1; }
    cur = b;
    guard = 0;
    while (cur && guard < 100000) { chainB.push(cur); cur = cur.parentNode; guard += 1; }
    let i = chainA.length - 1;
    let j = chainB.length - 1;
    while (i >= 0 && j >= 0 && chainA[i] === chainB[j]) { i -= 1; j -= 1; }
    if (i < 0) return -1;
    if (j < 0) return 1;
    const kids = Array.isArray(chainA[i + 1].childNodes) ? chainA[i + 1].childNodes : [];
    return kids.indexOf(chainA[i]) - kids.indexOf(chainB[j]);
  }

  function firstLabelableDescendant(label) {
    const stack = [];
    const pushKids = (node) => {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    };
    pushKids(label);
    let guard = 0;
    while (stack.length && guard < 200000) {
      const node = stack.pop();
      guard += 1;
      if (!node || typeof node !== 'object' || node.nodeType !== 1) continue;
      if (tagUpper(node) === 'LABEL') continue; // 嵌套 label 不互抢（非规范内容，按各自最近 label 归属）
      if (isLabelableElement(node)) return node;
      pushKids(node);
    }
    return null;
  }

  function labeledControlOf(label) {
    if (!label || typeof label !== 'object') return null;
    const forAttr = readAttrSafe(label, 'for');
    if (forAttr !== null) {
      // HTML label `for`：精确 id 匹配（不 trim），首个匹配元素必须是 labelable，否则无 labeled control。
      const found = findByIdInTree(rootNodeOf(label), forAttr);
      return found && isLabelableElement(found) ? found : null;
    }
    return firstLabelableDescendant(label);
  }

  // HTML 简化 interactive content 判定（用于 label 激活边界：事件目标位于其他 interactive 后代内时 label 不动作）。
  function isInteractiveContentElement(el) {
    if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
    const tag = tagUpper(el);
    if (tag === 'LABEL') return false; // 由最近 label 归属逻辑处理，不作为阻断外层的 interactive 后代
    if (tag === 'A' || tag === 'AREA') return readAttrSafe(el, 'href') !== null;
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    if (tag === 'INPUT') return inputTypeLower(el) !== 'hidden';
    if (tabIndexAttribute(el) !== null) return true;
    if (readAttrSafe(el, 'contenteditable') !== null) return true;
    const role = readAttrSafe(el, 'role');
    return role !== null && role.trim().toLowerCase() === 'button';
  }

  function nearestLabelActivationTarget(start) {
    // 从事件目标上溯：若先遇到其他 interactive 元素则返回 null（label 对其不动作）；先遇到 label 则返回该 label。
    let cur = start;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      const tag = tagUpper(cur);
      if (tag === 'LABEL') return cur;
      if (isInteractiveContentElement(cur)) return null;
      cur = cur.parentNode;
      guard += 1;
    }
    return null;
  }

  function focusOrBlurFromTarget(target) {
    // 与 nearestFocusable 相同的向上扫描，但在路径上遇到 `<label>` 时先聚焦其 labeled control（M671 LB-1）；
    // 若 target 位于 label 内其他可聚焦元素（如 label 内的 button）上，则优先该内层可聚焦元素。
    // disabled fieldset 内（首 legend 外）的 label 不聚焦其 control（LB-3），继续向祖先找可聚焦元素。
    let cur = target;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType !== 9 && guard < 100000) {
      if (cur.nodeType === 1) {
        if (tagUpper(cur) === 'LABEL') {
          const control = labeledControlOf(cur);
          if (control && connectedToDoc(control) && !isDisabledForInteraction(cur)
            && !isDisabledForInteraction(control)
            && isFocusableElement(control, { isExcluded: isStyleExcluded })) {
            return focusElement(control, null, 'pointer');
          }
          // label 无可用 labeled control：跳过 label 本身继续向祖先找可聚焦元素（保持旧行为）。
        } else if (isFocusableElement(cur, { isExcluded: isStyleExcluded })) {
          return focusElement(cur, null, 'pointer');
        }
      }
      cur = cur.parentNode;
      guard += 1;
    }
    return blurActiveElement();
  }

  function setCheckedProperty(node, value) {
    try { node.checked = value; } catch { /* 宿主只读属性忽略 */ }
  }

  function isNodeChecked(node) {
    try { return node.checked === true; } catch { return false; }
  }

  function setRadioSelection(target, members) {
    // 只改 checkedness，不发事件；事件由调用方按是否发生实际变化决定是否发 input/change。
    let changed = false;
    if (!isNodeChecked(target)) {
      setCheckedProperty(target, true);
      changed = true;
    }
    for (const m of members) {
      if (m !== target && isNodeChecked(m)) setCheckedProperty(m, false);
    }
    return changed;
  }

  function fireInputAndChange(target) {
    if (!connectedToDoc(target)) return;
    const inEv = buildEvent('input', { bubbles: true, cancelable: false, detail: 0, timeStamp: now() });
    inEv.composed = true;
    dispatchEventSafe(target, inEv);
    const chEv = buildEvent('change', { bubbles: true, cancelable: false, detail: 0, timeStamp: now() });
    dispatchEventSafe(target, chEv);
  }

  // 完整 DOM 激活顺序（HTML legacy-pre-activation → 派发 click → 未取消则 activation behavior 发 input/change，
  // 取消则 legacy-canceled-activation 回滚 checkedness）。label 转发点击也走这里，reentrancy 深度上限 8。
  function dispatchClickWithDefaultAction(target, ev, norm, modality, depth, countKeyboard) {
    if (labelActivationDepth >= 8) {
      dispatchEventSafe(target, ev);
      return !ev.defaultPrevented;
    }
    labelActivationDepth += 1;
    try {
      const type = inputTypeLower(target);
      const canPreToggle = (type === 'checkbox' || type === 'radio')
        && connectedToDoc(target) && !isDisabledForInteraction(target);
      let prevChecked = false;
      let prevRadioChecked = null;
      let radioMembers = null;
      if (canPreToggle) {
        prevChecked = isNodeChecked(target);
        if (type === 'checkbox') {
          setCheckedProperty(target, !prevChecked);
          try { if ('indeterminate' in target) target.indeterminate = false; } catch { /* 忽略 */ }
        } else {
          radioMembers = collectRadioGroupMembers(target);
          prevRadioChecked = null;
          for (const m of radioMembers) {
            if (m !== target && isNodeChecked(m)) { prevRadioChecked = m; break; }
          }
          setRadioSelection(target, radioMembers);
        }
      }
      dispatchEventSafe(target, ev);
      if (countKeyboard) stats.keyboardClicks += 1;
      else stats.clicks += 1;
      if (ev.defaultPrevented) {
        // legacy-canceled-activation 回滚 checkedness。
        if (canPreToggle && type === 'checkbox') {
          setCheckedProperty(target, prevChecked);
        } else if (canPreToggle && type === 'radio' && radioMembers) {
          setCheckedProperty(target, prevChecked);
          for (const m of radioMembers) {
            if (m !== target) setCheckedProperty(m, m === prevRadioChecked);
          }
        }
        return false;
      }
      if (canPreToggle) {
        const changed = type === 'checkbox' ? isNodeChecked(target) !== prevChecked : (prevRadioChecked !== target);
        if (connectedToDoc(target)) {
          if (type === 'checkbox') {
            fireInputAndChange(target);
          } else if (changed && isNodeChecked(target)) {
            fireInputAndChange(target);
          }
        }
      }
      // M722：summary 激活行为——click 目标为 details 首个 summary 子元素且未被
      // preventDefault 时切换父 details 的 open 属性（与 checkbox 预切换同段，原子）。
      // 规范口径：仅 details 的第一个元素子 summary 的激活切换 open，其余 summary
      // 点击只派发 click 不切换（focus.mjs isFocusableSummary 同口径）。
      if (tagUpper(target) === 'SUMMARY' && connectedToDoc(target)) {
        const parent = target.parentNode;
        if (parent && parent.nodeType === 1 && tagUpper(parent) === 'DETAILS'
          && firstSummaryChildOf(parent) === target
          && typeof parent.getAttribute === 'function'
          && typeof parent.setAttribute === 'function'
          && typeof parent.removeAttribute === 'function') {
          try {
            if (parent.getAttribute('open') !== null) parent.removeAttribute('open');
            else parent.setAttribute('open', '');
          } catch { /* 宿主只读属性忽略 */ }
        }
      }
      // label 激活行为：对非 interactive 后代的 label 点击聚焦并转发 click 到 labeled control。
      const label = (modality === 'label-internal' || isDisabledForInteraction(target))
        ? null
        : nearestLabelActivationTarget(target);
      if (label && connectedToDoc(label) && !isDisabledForInteraction(label)) {
        const control = labeledControlOf(label);
        if (control && control !== target && connectedToDoc(control) && !isDisabledForInteraction(control)) {
          if (isFocusableElement(control, { isExcluded: isStyleExcluded })) {
            focusElement(control, label, modality);
          }
          // 转发 click 携带触发点击的坐标（M687）：原先硬编码 (0,0) 在原版为
          // 宿主原始点击坐标；pointerId/pointerType 同步透传，keyboard 触发转发保持 0/0。
          const nextEv = buildEvent('click', {
            bubbles: true,
            cancelable: true,
            detail: 0,
            x: ev.x !== undefined ? ev.x : 0,
            y: ev.y !== undefined ? ev.y : 0,
            button: 0,
            buttons: 0,
            pointerId: ev.pointerId !== undefined ? ev.pointerId : undefined,
            pointerType: ev.pointerType !== undefined ? ev.pointerType : undefined,
            timeStamp: norm && norm.timeStamp !== undefined ? norm.timeStamp : now(),
            ctrlKey: !!(norm && norm.ctrlKey),
            shiftKey: !!(norm && norm.shiftKey),
            altKey: !!(norm && norm.altKey),
            metaKey: !!(norm && norm.metaKey),
            fromKeyboard: modality === 'keyboard',
          });
          dispatchClickWithDefaultAction(control, nextEv, norm, 'label-internal', depth + 1, false);
        }
      }
      return true;
    } finally {
      labelActivationDepth -= 1;
    }
  }

  function nearestFocusableFallback(start) {
    return nearestFocusable(start, { isExcluded: isStyleExcluded });
  }

  // M909 安全读：宿主对象字段 getter 可抛（敌意输入），读取异常按缺失处理，
  // 逃生口与 hit-test 的 safeStyle/safeBox 同口径，不中断归一化。
  function safeField(raw, name) {
    try { return raw[name]; } catch { return undefined; }
  }

  // ---- 输入归一化 ----
  function readNormalized(raw, out) {
    if (!raw || typeof raw !== 'object') return null;
    const rawType = safeField(raw, 'type');
    const rawTypeStr = typeof rawType === 'string' && rawType.length > 0 ? rawType : null;
    if (!rawTypeStr) return null;
    const isWheelInput = rawTypeStr === 'wheel' || rawTypeStr === 'mousewheel';
    const type = rawTypeStr === 'mousewheel' ? 'wheel' : rawTypeStr;
    // M1280：取数优先级 x/y（文档坐标）> clientX/clientY（视口坐标，映射时纠偏）
    // > pageX/pageY（文档坐标回退）。pageX/pageY 含页面滚动，永不优先于 clientX/clientY，
    // 否则滚动页面上的同一次点击会以滚动后坐标命中错误目标。xFromClient/yFromClient
    // 标记坐标来源，供 resolveHit 的缺省映射区分「已归一化文档坐标」与「原生 client 坐标」。
    let x = finiteOrNull(safeField(raw, 'x'));
    let xFromClient = false;
    if (x === null) {
      x = finiteOrNull(safeField(raw, 'clientX'));
      xFromClient = x !== null;
    }
    if (x === null) x = finiteOrNull(safeField(raw, 'pageX')) ?? 0;
    let y = finiteOrNull(safeField(raw, 'y'));
    let yFromClient = false;
    if (y === null) {
      y = finiteOrNull(safeField(raw, 'clientY'));
      yFromClient = y !== null;
    }
    if (y === null) y = finiteOrNull(safeField(raw, 'pageY')) ?? 0;
    const button = finiteOrNull(safeField(raw, 'button'));
    const buttons = finiteOrNull(safeField(raw, 'buttons'));
    let pointerIdRaw = finiteOrNull(safeField(raw, 'pointerId'));
    if (pointerIdRaw === null) pointerIdRaw = finiteOrNull(safeField(raw, 'identifier'));
    const rawPointerType = safeField(raw, 'pointerType');
    const pointerTypeRaw = typeof rawPointerType === 'string' && rawPointerType.trim().length > 0
      ? rawPointerType.trim().toLowerCase()
      : null;
    const repeatRaw = safeField(raw, 'repeat');
    const isPrimaryRawVal = safeField(raw, 'isPrimary');
    let deltaX = finiteOrNull(safeField(raw, 'deltaX'));
    if (deltaX === null && isWheelInput) {
      const legacyX = finiteOrNull(safeField(raw, 'wheelDeltaX'));
      if (legacyX !== null) deltaX = -legacyX;
    }
    let deltaY = finiteOrNull(safeField(raw, 'deltaY'));
    if (deltaY === null && isWheelInput) {
      const legacyY = finiteOrNull(safeField(raw, 'wheelDeltaY')) ?? finiteOrNull(safeField(raw, 'wheelDelta'));
      if (legacyY !== null) deltaY = -legacyY;
    }
    // M56 round2: key/code read once each (legacy read them twice:
    // typeof check + value). A hostile getter now fires exactly once —
    // same value-or-undefined outcome per field via safeField.
    const keyRaw = safeField(raw, 'key');
    const codeRaw = safeField(raw, 'code');
    out.raw = raw;
    out.type = type;
    out.x = x;
    out.y = y;
    out.xFromClient = xFromClient;
    out.yFromClient = yFromClient;
    out.button = button === null ? 0 : button;
    out.buttonProvided = button !== null;
    out.buttons = buttons;
    out.pointerIdRaw = pointerIdRaw;
    out.pointerTypeRaw = pointerTypeRaw;
    out.deltaX = deltaX ?? 0;
    out.deltaY = deltaY ?? 0;
    out.deltaMode = finiteOrNull(safeField(raw, 'deltaMode')) ?? 0;
    out.key = typeof keyRaw === 'string' ? keyRaw : '';
    out.code = typeof codeRaw === 'string' ? codeRaw : '';
    out.ctrlKey = !!safeField(raw, 'ctrlKey');
    out.shiftKey = !!safeField(raw, 'shiftKey');
    out.altKey = !!safeField(raw, 'altKey');
    out.metaKey = !!safeField(raw, 'metaKey');
    // M909：宿主显式键盘字段（代码派生在 handleKey 内统一进行，此处只透传显式值）。
    out.repeatProvided = typeof repeatRaw === 'boolean';
    out.repeat = !!repeatRaw;
    out.keyCodeExplicit = explicitLegacyInt(safeField(raw, 'keyCode'));
    out.whichExplicit = explicitLegacyInt(safeField(raw, 'which'));
    out.charCodeExplicit = explicitLegacyInt(safeField(raw, 'charCode'));
    out.locationExplicit = explicitLegacyInt(safeField(raw, 'location'));
    out.isComposing = safeField(raw, 'isComposing') === true;
    out.capsLock = safeField(raw, 'capsLock') === true;
    out.numLock = safeField(raw, 'numLock') === true;
    out.scrollLock = safeField(raw, 'scrollLock') === true;
    out.isPrimaryRaw = typeof isPrimaryRawVal === 'boolean' ? isPrimaryRawVal : null;
    out.timeStamp = finiteOrNull(safeField(raw, 'timeStamp')) ?? now();
    return out;
  }

  function pointerIdentity(norm, defaultType) {
    const pointerType = norm.pointerTypeRaw || defaultType;
    pointerIdentityScratch.pointerType = pointerType;
    pointerIdentityScratch.pointerId = norm.pointerIdRaw !== null
      ? norm.pointerIdRaw
      : (pointerType === 'touch' ? 0 : 1);
    return pointerIdentityScratch;
  }

  function mouseButtonsMask() {
    let mask = 0;
    for (const press of state.presses.values()) {
      if (press.channel === 'mouse') mask |= (press.buttons | 0);
    }
    return mask;
  }

  // ---- 兼容鼠标事件（指针通道合成） ----
  function dupMouseKey(type, timeStamp, x, y, button) {
    return `${type}|${timeStamp}|${x}|${y}|${button}`;
  }

  function consumeDuplicateMouse(type, norm, button) {
    const key = dupMouseKey(type, norm.timeStamp, norm.x, norm.y, button);
    if (!state.duplicateMouse.has(key)) return false;
    state.duplicateMouse.delete(key);
    stats.suppressedDuplicates += 1;
    return true;
  }

  function rememberCompatMouse(type, norm, button) {
    const key = dupMouseKey(type, norm.timeStamp, norm.x, norm.y, button);
    if (state.duplicateMouse.size >= 64) {
      const oldest = state.duplicateMouse.keys().next().value;
      if (oldest !== undefined) state.duplicateMouse.delete(oldest);
    }
    state.duplicateMouse.set(key, true);
  }

  function dispatchCompatMouse(type, target, info) {
    const { x, y, button, buttons, norm } = info;
    if (!isMouseCompatiblePointer(info.pointerType, compatEnabled)) return null;
    // M960：合成兼容 mousemove 直接复用同一次 pointermove 算出的位移（不二次推进基线、不翻倍）；
    // mousedown/mouseup 与浏览器一致位移为 0。
    const movementX = type === 'mousemove' && typeof info.movementX === 'number' ? info.movementX : 0;
    const movementY = type === 'mousemove' && typeof info.movementY === 'number' ? info.movementY : 0;
    compatMouseInitScratch.x = x;
    compatMouseInitScratch.y = y;
    compatMouseInitScratch.button = button;
    compatMouseInitScratch.buttons = buttons;
    compatMouseInitScratch.ctrlKey = norm.ctrlKey;
    compatMouseInitScratch.shiftKey = norm.shiftKey;
    compatMouseInitScratch.altKey = norm.altKey;
    compatMouseInitScratch.metaKey = norm.metaKey;
    compatMouseInitScratch.timeStamp = norm.timeStamp;
    compatMouseInitScratch.movementX = movementX;
    compatMouseInitScratch.movementY = movementY;
    const ev = buildEvent(type, compatMouseInitScratch);
    dispatchEventSafe(target, ev);
    rememberCompatMouse(type, norm, button);
    stats.compatMouse += 1;
    return ev;
  }

  // ---- click 合成 ----
  // M799：双击链落点距离与移动阈值无关（UI Events 规范近似 5px；这里取
  // max(5, clickThresholdPx)——阈值仅在宿主把阈值调大到 >5 时继续胜出，默认
  // 4px 时链距离为规范的 5px）。此前复用 clickThresholdPx 使 4–5px 内的合法
  // 第二击错误地重置 detail 且不发 dblclick。
  const CLICK_CHAIN_MAX_PX = 5;
  function clickChainRadius() {
    return Math.max(CLICK_CHAIN_MAX_PX, clickThresholdPx);
  }

  // M862：click 共同祖先（Chrome/Pointer Events：down/up 目标不同但同属一按压且
  // 未超阈值时，click 目标为二者的最近共同祖先元素）。沿 up 目标祖先链（含自身）
  // 在 down 目标祖先链（含自身）中查首个命中；无共同元素祖先返回 null（不合成）。
  // 捕获生效路径不走这里（captureTarget 优先，口径不变）。
  // M1017：抬起目标为根元素回退（释放点无命中时 target=rootElement()）时，
  // 根元素虽形式上同属按下链，却代表「释放点之外」而非真实命中——Chrome 在
  // 按下后于元素外松开（无命中）不合成 click 到文档根；故此时不把根元素
  // 当作共同祖先返回 null（且按下目标本身是根元素时不走本函数近路之外
  // 由调用方 same-target 分支处理）。同理按下目标为根元素回退时亦无真实
  // 共同祖先语义，返回 null。
  function commonAncestorOf(downTarget, upTarget) {
    if (!downTarget || !upTarget || downTarget === upTarget) return downTarget || null;
    const root = rootElement();
    if (upTarget === root || downTarget === root) return null;
    const downChain = new Set(elementChainOf(downTarget));
    let cur = upTarget;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      if (downChain.has(cur)) return cur;
      cur = cur.parentNode;
      guard += 1;
    }
    return null;
  }

  function nextClickDetail(target, x, y, timeStamp) {
    const prev = state.lastClick;
    let detail = 1;
    if (
      prev
      && prev.target === target
      && timeStamp - prev.timeStamp >= 0
      && timeStamp - prev.timeStamp <= clickIntervalMs
      && distanceBetween(prev.x, prev.y, x, y) <= clickChainRadius()
    ) {
      detail = prev.detail + 1;
    }
    state.lastClick = { target, x, y, timeStamp, detail };
    return detail;
  }

  function synthesizeClick(plan) {
    const { target, x, y, pointerId, pointerType, timeStamp, norm } = plan;
    const button = plan.button !== undefined ? plan.button : 0;
    // M1017：防御性门控——无目标或非主/中/右键（3/4 前进后退键）永不合成
    // click/auxclick（调用方已按 0/1/2 门控，这里保证合成入口自身不越界）。
    if (!target || (button !== 0 && button !== 1 && button !== 2)) return false;
    if (button === 1 || button === 2) {
      // M799：中/右键不合成 click；松开且未移动时补发 auxclick（UI Events：
      // auxclick button 1/2, detail 1, bubbles/cancelable）。同时作废主按键
      // 双击链（换键后 detail 不得跨键递增），且不走 checkbox/summary 默认动作
      // （auxclick 无激活行为）。
      state.lastClick = null;
      const aux = buildEvent('auxclick', {
        bubbles: true,
        cancelable: true,
        x,
        y,
        button,
        buttons: 0,
        detail: 1,
        pointerId,
        pointerType,
        ctrlKey: norm.ctrlKey,
        shiftKey: norm.shiftKey,
        altKey: norm.altKey,
        metaKey: norm.metaKey,
        timeStamp,
      });
      dispatchEventSafe(target, aux);
      stats.auxclicks = (stats.auxclicks || 0) + 1;
      return !aux.defaultPrevented;
    }
    const detail = nextClickDetail(target, x, y, timeStamp);
    const ev = buildEvent('click', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: 0,
      buttons: 0,
      detail,
      pointerId,
      pointerType,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp,
    });
    const ok = dispatchClickWithDefaultAction(target, ev, norm, 'pointer', 0, false);
    // M799：dblclick（UI Events）：第二次连续主按键点击（detail 2）之后在
    // 同一目标补发 dblclick（detail 2, bubbles/cancelable, button 0）；浏览器
    // 次序 click(1) → click(2) → dblclick，第三击起不重复。click 被阻止时
    // 仍由默认动作回滚决定——dblclick 独立派发、不受 click 阻止影响
    // （规范中 dblclick 合成不以 click 未取消为条件）。
    if (detail === 2) {
      const dbl = buildEvent('dblclick', {
        bubbles: true,
        cancelable: true,
        x,
        y,
        button: 0,
        buttons: 0,
        detail: 2,
        pointerId,
        pointerType,
        ctrlKey: norm.ctrlKey,
        shiftKey: norm.shiftKey,
        altKey: norm.altKey,
        metaKey: norm.metaKey,
        timeStamp,
      });
      dispatchEventSafe(target, dbl);
      stats.dblclicks = (stats.dblclicks || 0) + 1;
    }
    return ok;
  }

  // ---- 指针通道 ----
  function handlePointerDown(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    rememberPointerType(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    if (pointerType !== 'touch') {
      rememberHoverPointer(x, y, {
        outside: resolved.outside,
        channel: 'pointer',
        pointerId,
        pointerType,
        ctrlKey: norm.ctrlKey,
        shiftKey: norm.shiftKey,
        altKey: norm.altKey,
        metaKey: norm.metaKey,
      });
    }
    if (state.presses.has(key)) state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    // M887：新按压抢占同 pointerId 时清除手势取消残留标记（序列已结束，新序列独立）。
    state.touchScrollCancelled.delete(pointerId);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true, x, y, pointerType, timeStamp: norm.timeStamp,
      });
    }
    const button = pointerType === 'touch' ? 0 : norm.button;
    const buttons = norm.buttons !== null ? norm.buttons : defaultButtonsFor('pointerdown', button);
    let anySameType = false;
    for (const press of state.presses.values()) {
      if (press.pointerType === pointerType) { anySameType = true; break; }
    }
    const isPrimary = norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : !anySameType;
    const press = {
      key,
      channel: 'pointer',
      pointerId,
      pointerType,
      isPrimary,
      downTarget: target,
      downX: x,
      downY: y,
      lastX: x,
      lastY: y,
      hoverTarget: hit ? hit.target : null,
      button,
      buttons,
      timeStamp: norm.timeStamp,
      moved: false,
      defaultPrevented: false,
      compatSuppressed: false,
      ctxMenuDelivered: false,
      ctxMenuUnmatchedExplicit: null,
      // M887：touch-action 手势接管判定缓存（按压落点目标链求交集的结果仅与
      // downTarget 相关，样式在序列内变化按当前样式实时求交，不缓存声明值）。
      touchPan: null,
    };
    state.presses.set(key, press);
    if (pointerType === 'touch') {
      markTouchHover(pointerId);
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    }
    applyEffectiveHover();
    syncHoverBoundary({ channel: 'pointer', x, y, pointerId, pointerType, compatSuppressed: press.compatSuppressed, timeStamp: norm.timeStamp, ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey });
    recomputeActiveChain();
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      pointerId,
      pointerType,
      isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
      movementX: 0,
      movementY: 0,
    });
    rememberMovementPosition(movementTrackerKeyForPointer(pointerId), x, y);
    dispatchEventSafe(target, ev);
    press.defaultPrevented = ev.defaultPrevented === true;
    press.compatSuppressed = press.defaultPrevented;
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && !press.compatSuppressed) {
      dispatchCompatMouse('mousedown', target, { x, y, button, buttons, norm, pointerType });
    }
    if (!ev.defaultPrevented && button === 2 && pointerType !== 'touch') {
      dispatchContextMenu(target, { x, y, buttons, norm, pointerId, pointerType, press });
    }
    if (!ev.defaultPrevented && button === 0) {
      focusOrBlurFromTarget(target);
    }
    if (pointerType === 'touch') stats.implicitCaptures += 1;
    stats.pointerdown += 1;
    recordLastEvent('pointerdown', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  function handlePointerMove(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    rememberPointerType(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHitInto(norm, hitResultScratch);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const outside = resolved.outside;
    const captureTarget = state.captures.has(pointerId)
      ? effectiveCaptureTarget(pointerId, {
        x, y, pointerType, timeStamp: norm.timeStamp,
      })
      : implicitCaptureTarget(pointerId);
    // M887：已手势取消的残留序列吞掉（按压已删除、不再派发，含 touchmove 计数口径
    // 与 handleInput 入口 touchmove 统计一致——仅 pointermove 本体不派发）。
    // 按压删除后 press 为 null，故 cancelled 标记本身即残留判据（不得再要求 press）。
    if (state.touchScrollCancelled.has(pointerId)) {
      forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
      stats.pointermove += 1;
      return false;
    }
    // M887 touch-action 门控：touch 按压位移选出主导轴后，若该轴的
    // touch-action 交集（目标到该轴首个手势滚动容器）允许，浏览器接管手势：
    // 先向按压目标派发 pointercancel 结束序列（与浏览器一致），后续残留
    // move/up 不再投递。轴不被允许（或链上无该轴手势滚动容器）时按普通
    // pointermove 走页面拖拽。
    if (touchScrollEnabled && pointerType === 'touch' && press) {
      const dx = x - press.downX;
      const dy = y - press.downY;
      const axis = (dx === 0 && dy === 0) ? null
        : (Math.abs(dy) >= Math.abs(dx) ? 'y' : 'x');
      if (axis) {
        if (!press.touchPan) press.touchPan = allowedTouchPanOf(captureTarget || press.downTarget);
        const touchPan = press.touchPan;
        const allowed = axis === 'x' ? touchPan.x : touchPan.y;
        if (allowed) {
          press.lastX = x;
          press.lastY = y;
          return cancelTouchPressForScroll(pointerId, press, captureTarget, x, y, norm);
        }
      }
    }
    const target = captureTarget || (hit ? hit.target : rootElement());
    const hoverTarget = hoverTargetFor(captureTarget, hit);
    // M56 round2: the press compatSuppressed latch is read once here
    // (it was re-looked-up in presses for both rememberHoverPointer and
    // syncHoverBoundary on every move).
    const compatSuppressed = !!(press && press.compatSuppressed);
    if (pointerType !== 'touch') {
      pointerHoverRememberScratch.outside = outside;
      pointerHoverRememberScratch.channel = 'pointer';
      pointerHoverRememberScratch.pointerId = pointerId;
      pointerHoverRememberScratch.pointerType = pointerType;
      pointerHoverRememberScratch.compatSuppressed = compatSuppressed;
      pointerHoverRememberScratch.ctrlKey = norm.ctrlKey;
      pointerHoverRememberScratch.shiftKey = norm.shiftKey;
      pointerHoverRememberScratch.altKey = norm.altKey;
      pointerHoverRememberScratch.metaKey = norm.metaKey;
      rememberHoverPointer(x, y, pointerHoverRememberScratch);
    }
    if (pointerType === 'touch') {
      if (press) {
        press.hoverTarget = hoverTarget;
        markTouchHover(pointerId);
        applyEffectiveHover();
      }
    } else {
      assignMouseHoverChain(hoverTarget);
      applyEffectiveHover();
    }
    pointerHoverBoundaryScratch.channel = 'pointer';
    pointerHoverBoundaryScratch.x = x;
    pointerHoverBoundaryScratch.y = y;
    pointerHoverBoundaryScratch.pointerId = pointerId;
    pointerHoverBoundaryScratch.pointerType = pointerType;
    pointerHoverBoundaryScratch.compatSuppressed = compatSuppressed;
    pointerHoverBoundaryScratch.timeStamp = norm.timeStamp;
    pointerHoverBoundaryScratch.ctrlKey = norm.ctrlKey;
    pointerHoverBoundaryScratch.shiftKey = norm.shiftKey;
    pointerHoverBoundaryScratch.altKey = norm.altKey;
    pointerHoverBoundaryScratch.metaKey = norm.metaKey;
    syncHoverBoundary(pointerHoverBoundaryScratch);
    let buttons = norm.buttons;
    if (buttons === null) buttons = press ? press.buttons : 0;
    if (press) {
      press.lastX = x;
      press.lastY = y;
      press.buttons = buttons;
      if (!press.moved && distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx) {
        press.moved = true;
      }
    }
    const isPrimary = press
      ? press.isPrimary
      : (norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : pointerType === 'mouse');
    ensureCaptureApiOnPath(target);
    const delta = consumeMovement(movementTrackerKeyForPointer(pointerId), x, y);
    const movementX = delta.movementX;
    const movementY = delta.movementY;
    pointerMoveInitScratch.x = x;
    pointerMoveInitScratch.y = y;
    pointerMoveInitScratch.button = norm.button;
    pointerMoveInitScratch.buttons = buttons;
    pointerMoveInitScratch.pointerId = pointerId;
    pointerMoveInitScratch.pointerType = pointerType;
    pointerMoveInitScratch.isPrimary = isPrimary;
    pointerMoveInitScratch.ctrlKey = norm.ctrlKey;
    pointerMoveInitScratch.shiftKey = norm.shiftKey;
    pointerMoveInitScratch.altKey = norm.altKey;
    pointerMoveInitScratch.metaKey = norm.metaKey;
    pointerMoveInitScratch.timeStamp = norm.timeStamp;
    pointerMoveInitScratch.movementX = movementX;
    pointerMoveInitScratch.movementY = movementY;
    const ev = buildEvent('pointermove', pointerMoveInitScratch);
    dispatchEventSafe(target, ev);
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && !(press && press.compatSuppressed)) {
      compatMouseInfoScratch.x = x;
      compatMouseInfoScratch.y = y;
      compatMouseInfoScratch.button = norm.button;
      compatMouseInfoScratch.buttons = buttons;
      compatMouseInfoScratch.norm = norm;
      compatMouseInfoScratch.pointerType = pointerType;
      compatMouseInfoScratch.movementX = movementX;
      compatMouseInfoScratch.movementY = movementY;
      dispatchCompatMouse('mousemove', target, compatMouseInfoScratch);
    }
    stats.pointermove += 1;
    lastEventFieldsScratch.x = x;
    lastEventFieldsScratch.y = y;
    lastEventFieldsScratch.timeStamp = norm.timeStamp;
    lastEventFieldsScratch.pointerId = pointerId;
    lastEventFieldsScratch.pointerType = pointerType;
    recordLastEvent('pointermove', lastEventFieldsScratch);
    return !ev.defaultPrevented;
  }

  function handlePointerUp(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    rememberPointerType(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const captureTarget = state.captures.has(pointerId)
      ? effectiveCaptureTarget(pointerId, {
        x, y, pointerType, timeStamp: norm.timeStamp,
      })
      : implicitCaptureTarget(pointerId);
    // M887：手势已接管取消的残留抬起——按压已删除，不再派发 pointerup，
    // 仅清理残留标记并计入 pointerup 口径。
    if (state.touchScrollCancelled.has(pointerId)) {
      state.touchScrollCancelled.delete(pointerId);
      forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
      stats.pointerup += 1;
      return false;
    }
    const target = captureTarget || (hit ? hit.target : rootElement());
    const button = press ? press.button : (pointerType === 'touch' ? 0 : norm.button);
    const buttons = norm.buttons !== null ? norm.buttons : 0;
    const isPrimary = press
      ? press.isPrimary
      : (norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : pointerType === 'mouse');
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      pointerId,
      pointerType,
      isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true,
        x,
        y,
        pointerType,
        timeStamp: norm.timeStamp,
      });
    }
    let clickPlan = null;
    if (press) {
      const movedTooFar = press.moved || distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx;
      let clickTarget = null;
      if (captureTarget) clickTarget = captureTarget;
      else if (press.downTarget === target) clickTarget = target;
      // M862：阈值内跨兄弟松开 → click 目标升共同祖先（Chrome 口径）。
      else clickTarget = commonAncestorOf(press.downTarget, target);
      // M799：button 0 → click（+ dblclick 链）；button 1/2 → auxclick。
      // 两者同门控（未移动/未阻止/同目标或捕获），btn 3/4 不合成。
      if (
        (press.button === 0 || press.button === 1 || press.button === 2)
        && !movedTooFar
        && clickTarget
        && !press.defaultPrevented
        && !ev.defaultPrevented
      ) {
        clickPlan = {
          target: clickTarget, x, y, pointerId, pointerType, timeStamp: norm.timeStamp, norm, button: press.button,
        };
      }
    }
    state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
    if (pointerType === 'touch') {
      dropTouchHover(pointerId);
      applyEffectiveHover();
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
      applyEffectiveHover();
    }
    // 注：压表项已在上文删除，抑制闩锁经下方预读的 press 传入。
    syncHoverBoundary({ channel: 'pointer', x, y, pointerId, pointerType, compatSuppressed: !!(press && press.compatSuppressed), timeStamp: norm.timeStamp, ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey });
    recomputeActiveChain();
    if (pointerType !== 'touch') {
      rememberHoverPointer(x, y, {
        outside: resolved.outside,
        channel: 'pointer',
        pointerId,
        pointerType,
        compatSuppressed: !!(press && press.compatSuppressed),
        ctrlKey: norm.ctrlKey,
        shiftKey: norm.shiftKey,
        altKey: norm.altKey,
        metaKey: norm.metaKey,
      });
    }
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && press && !press.compatSuppressed) {
      dispatchCompatMouse('mouseup', target, { x, y, button, buttons, norm, pointerType });
    }
    if (clickPlan) synthesizeClick(clickPlan);
    // M1486：click 处理器可能重建指针下的 DOM/布局（切屏/重渲染）——在 click 派发
    // 之后按静止指针位置对账 hover，新目标上的 mouseenter/mouseover 由此补齐。
    if (pointerType !== 'touch') reconcileHover();
    stats.pointerup += 1;
    recordLastEvent('pointerup', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  function handlePointerCancel(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    rememberPointerType(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const captureTarget = state.captures.has(pointerId)
      ? effectiveCaptureTarget(pointerId, {
        x, y, pointerType, timeStamp: norm.timeStamp,
      })
      : implicitCaptureTarget(pointerId);
    // M887：手势已接管取消的残留序列吞掉（pointercancel 已在手势取消时派发过，
    // 不再重复派发；清理残留标记）。
    if (state.touchScrollCancelled.has(pointerId)) {
      state.touchScrollCancelled.delete(pointerId);
      forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
      stats.pointercancel += 1;
      return false;
    }
    let target = captureTarget;
    if (!target && press && connectedToDoc(press.downTarget)) target = press.downTarget;
    if (!target) target = hit ? hit.target : rootElement();
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointercancel', {
      bubbles: true,
      cancelable: false,
      x,
      y,
      button: press ? press.button : norm.button,
      buttons: 0,
      pointerId,
      pointerType,
      isPrimary: press ? press.isPrimary : true,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true,
        x,
        y,
        pointerType,
        timeStamp: norm.timeStamp,
      });
    }
    state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    forgetMovementPosition(movementTrackerKeyForPointer(pointerId));
    if (pointerType === 'touch') {
      dropTouchHover(pointerId);
      applyEffectiveHover();
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
      applyEffectiveHover();
    }
    syncHoverBoundary({ channel: 'pointer', x, y, pointerId, pointerType, compatSuppressed: !!(press && press.compatSuppressed), timeStamp: norm.timeStamp, ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey });
    recomputeActiveChain();
    if (pointerType !== 'touch') {
      rememberHoverPointer(x, y, {
        outside: resolved.outside,
        channel: 'pointer',
        pointerId,
        pointerType,
        compatSuppressed: !!(press && press.compatSuppressed),
        ctrlKey: norm.ctrlKey,
        shiftKey: norm.shiftKey,
        altKey: norm.altKey,
        metaKey: norm.metaKey,
      });
    }
    stats.pointercancel += 1;
    recordLastEvent('pointercancel', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  // ---- 显式鼠标通道 ----
  function mouseDownPressKey(button) {
    return `m:${button}`;
  }

  function handleMouseDown(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mousedown', norm, button)) return false;
    const key = mouseDownPressKey(button);
    if (state.presses.has(key)) state.presses.delete(key);
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    rememberHoverPointer(x, y, {
      outside: resolved.outside,
      channel: 'mouse',
      pointerId: 1,
      pointerType: 'mouse',
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
    });
    const buttons = norm.buttons !== null ? norm.buttons : defaultButtonsFor('mousedown', button);
    const press = {
      key,
      channel: 'mouse',
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      downTarget: target,
      downX: x,
      downY: y,
      lastX: x,
      lastY: y,
      button,
      buttons,
      timeStamp: norm.timeStamp,
      moved: false,
      defaultPrevented: false,
      compatSuppressed: false,
      ctxMenuDelivered: false,
      ctxMenuUnmatchedExplicit: null,
      touchPan: null,
    };
    state.presses.set(key, press);
    mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    applyEffectiveHover();
    syncHoverBoundary({ channel: 'mouse', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: norm.timeStamp, ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey });
    recomputeActiveChain();
    const ev = buildEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
      movementX: 0,
      movementY: 0,
    });
    rememberMovementPosition(EXPLICIT_MOUSE_MOVEMENT_KEY, x, y);
    dispatchEventSafe(target, ev);
    press.defaultPrevented = ev.defaultPrevented === true;
    if (!ev.defaultPrevented && button === 2) {
      dispatchContextMenu(target, { x, y, buttons, norm, press });
    }
    if (!ev.defaultPrevented && button === 0) focusOrBlurFromTarget(target);
    stats.mousedown += 1;
    recordLastEvent('mousedown', { x, y, timeStamp: norm.timeStamp, pointerId: press.pointerId, pointerType: 'mouse' });
    return !ev.defaultPrevented;
  }

  function handleMouseMove(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mousemove', norm, button)) return false;
    const resolved = resolveHitInto(norm, hitResultScratch);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const outside = resolved.outside;
    const target = hit ? hit.target : rootElement();
    pointerHoverRememberScratch.outside = outside;
    pointerHoverRememberScratch.channel = 'mouse';
    pointerHoverRememberScratch.pointerId = 1;
    pointerHoverRememberScratch.pointerType = 'mouse';
    pointerHoverRememberScratch.compatSuppressed = false;
    pointerHoverRememberScratch.ctrlKey = norm.ctrlKey;
    pointerHoverRememberScratch.shiftKey = norm.shiftKey;
    pointerHoverRememberScratch.altKey = norm.altKey;
    pointerHoverRememberScratch.metaKey = norm.metaKey;
    rememberHoverPointer(x, y, pointerHoverRememberScratch);
    assignMouseHoverChain(hit ? hit.target : null);
    applyEffectiveHover();
    pointerHoverBoundaryScratch.channel = 'mouse';
    pointerHoverBoundaryScratch.x = x;
    pointerHoverBoundaryScratch.y = y;
    pointerHoverBoundaryScratch.pointerId = 1;
    pointerHoverBoundaryScratch.pointerType = 'mouse';
    pointerHoverBoundaryScratch.compatSuppressed = false;
    pointerHoverBoundaryScratch.timeStamp = norm.timeStamp;
    pointerHoverBoundaryScratch.ctrlKey = norm.ctrlKey;
    pointerHoverBoundaryScratch.shiftKey = norm.shiftKey;
    pointerHoverBoundaryScratch.altKey = norm.altKey;
    pointerHoverBoundaryScratch.metaKey = norm.metaKey;
    syncHoverBoundary(pointerHoverBoundaryScratch);
    const buttons = norm.buttons !== null ? norm.buttons : mouseButtonsMask();
    for (const press of state.presses.values()) {
      if (press.channel !== 'mouse') continue;
      press.lastX = x;
      press.lastY = y;
      press.buttons = buttons;
      if (!press.moved && distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx) {
        press.moved = true;
      }
    }
    // M960：显式鼠标通道用独立设备基线（不与 pointerId 指针按压互相污染）；
    // 同一次宿主重复投递已被上方 consumeDuplicateMouse 去重吞掉，不会二次推进基线。
    const delta = consumeMovement(EXPLICIT_MOUSE_MOVEMENT_KEY, x, y);
    const movementX = delta.movementX;
    const movementY = delta.movementY;
    mouseMoveInitScratch.x = x;
    mouseMoveInitScratch.y = y;
    mouseMoveInitScratch.button = button;
    mouseMoveInitScratch.buttons = buttons;
    mouseMoveInitScratch.ctrlKey = norm.ctrlKey;
    mouseMoveInitScratch.shiftKey = norm.shiftKey;
    mouseMoveInitScratch.altKey = norm.altKey;
    mouseMoveInitScratch.metaKey = norm.metaKey;
    mouseMoveInitScratch.timeStamp = norm.timeStamp;
    mouseMoveInitScratch.movementX = movementX;
    mouseMoveInitScratch.movementY = movementY;
    const ev = buildEvent('mousemove', mouseMoveInitScratch);
    dispatchEventSafe(target, ev);
    stats.mousemove += 1;
    lastEventFieldsScratch.x = x;
    lastEventFieldsScratch.y = y;
    lastEventFieldsScratch.timeStamp = norm.timeStamp;
    lastEventFieldsScratch.pointerId = 1;
    lastEventFieldsScratch.pointerType = 'mouse';
    recordLastEvent('mousemove', lastEventFieldsScratch);
    return !ev.defaultPrevented;
  }

  function handleMouseUp(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mouseup', norm, button)) return false;
    const key = mouseDownPressKey(button);
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    rememberHoverPointer(x, y, {
      outside: resolved.outside,
      channel: 'mouse',
      pointerId: 1,
      pointerType: 'mouse',
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
    });
    const buttons = norm.buttons !== null ? norm.buttons : 0;
    const ev = buildEvent('mouseup', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    let clickPlan = null;
    if (press) {
      const movedTooFar = press.moved || distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx;
      // M862：显式鼠标通道同口径——阈值内跨兄弟松开时 click 目标升共同祖先。
      const mouseClickTarget = press.downTarget === target
        ? target
        : commonAncestorOf(press.downTarget, target);
      if (
        (press.button === 0 || press.button === 1 || press.button === 2)
        && !movedTooFar
        && mouseClickTarget
        && !press.defaultPrevented
        && !ev.defaultPrevented
      ) {
        clickPlan = {
          target: mouseClickTarget, x, y, pointerId: 1, pointerType: 'mouse', timeStamp: norm.timeStamp, norm, button: press.button,
        };
      }
    }
    state.presses.delete(key);
    // M773：显式鼠标抬起按释放点对账 hover（与 pointerup 同口径：mousedown→
    // mouseup 直接跨元素松开时 hover 链与边界事件都跟到释放命中）；
    // 触摸劫持期间 applyEffectiveHover 仍显示触摸链（恢复在触摸松开时处理）。
    mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    applyEffectiveHover();
    syncHoverBoundary({ channel: 'mouse', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: norm.timeStamp, ctrlKey: norm.ctrlKey, shiftKey: norm.shiftKey, altKey: norm.altKey, metaKey: norm.metaKey });
    recomputeActiveChain();
    if (clickPlan) synthesizeClick(clickPlan);
    // M1486：显式鼠标通道同样在 click 后按静止指针位置对账 hover。
    reconcileHover();
    stats.mouseup += 1;
    recordLastEvent('mouseup', { x, y, timeStamp: norm.timeStamp, pointerId: 1, pointerType: 'mouse' });
    return !ev.defaultPrevented;
  }

  // ---- 触摸 → 指针 ----
  function readChangedTouches(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const list = raw.changedTouches;
    if (!list || typeof list.length !== 'number' || list.length === 0) return null;
    const cap = Math.min(list.length, 16);
    const out = [];
    for (let i = 0; i < cap; i += 1) {
      let item;
      try {
        item = list[i];
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const id = finiteOrNull(item.identifier);
      // M1280：触点取数优先级 x/y（文档坐标，已归一化）> clientX/clientY（视口坐标，
      // 映射时纠偏）> pageX/pageY，与顶层事件同口径。平台层归一化触点同时携带
      // clientX（原始视口坐标）与 x（已扣原点逻辑坐标）：顶层 x/y 优先使已归一化
      // 条目不再二次扣偏移；仅 client 分支打 xFromClient 标记走纠偏。
      const itemX = finiteOrNull(item.x);
      const rawCx = itemX !== null ? null : finiteOrNull(item.clientX);
      const cx = itemX ?? rawCx ?? finiteOrNull(item.pageX);
      const itemY = finiteOrNull(item.y);
      const rawCy = itemY !== null ? null : finiteOrNull(item.clientY);
      const cy = itemY ?? rawCy ?? finiteOrNull(item.pageY);
      if (id === null && cx === null && cy === null) continue;
      out.push({ identifier: id, x: cx, y: cy, xFromClient: rawCx !== null, yFromClient: rawCy !== null });
    }
    return out.length ? out : null;
  }

  function dispatchMappedTouch(mappedType, touchNorm) {
    if (mappedType === 'pointerdown') return handlePointerDown(touchNorm);
    if (mappedType === 'pointermove') return handlePointerMove(touchNorm);
    if (mappedType === 'pointerup') return handlePointerUp(touchNorm);
    return handlePointerCancel(touchNorm);
  }

  function handleTouch(norm) {
    const origType = norm.type;
    if (origType === 'touchstart') stats.touchstart += 1;
    else if (origType === 'touchmove') stats.touchmove += 1;
    else if (origType === 'touchend') stats.touchend += 1;
    else stats.touchcancel += 1;
    const mappedType = TOUCH_TO_POINTER_MAP[origType] || 'pointercancel';
    let buttons;
    if (mappedType === 'pointerdown') buttons = norm.buttons !== null ? norm.buttons : 1;
    else if (mappedType === 'pointerup' || mappedType === 'pointercancel') buttons = 0;
    else buttons = norm.buttons !== null ? norm.buttons : 0;

    const changed = readChangedTouches(norm.raw);
    // ≥1 即展开：单触点批次是单指 touchend 的常态形态，其条目 identifier/坐标应优先于
    // 可能被宿主归一化填错的顶层字段（批次分支逐条目自带 identifier/x/y）。
    if (changed && changed.length >= 1) {
      let result = true;
      for (const touch of changed) {
        const mapped = {
          ...norm,
          type: mappedType,
          x: touch.x !== null ? touch.x : norm.x,
          y: touch.y !== null ? touch.y : norm.y,
          xFromClient: touch.x !== null ? !!touch.xFromClient : norm.xFromClient,
          yFromClient: touch.y !== null ? !!touch.yFromClient : norm.yFromClient,
          pointerIdRaw: touch.identifier !== null ? touch.identifier : norm.pointerIdRaw,
          pointerTypeRaw: 'touch',
          button: 0,
          buttons,
        };
        const sub = dispatchMappedTouch(mappedType, mapped);
        if (sub !== true) result = false;
      }
      return result;
    }

    let touchId = norm.pointerIdRaw;
    if (touchId === null) {
      const ident = norm.raw && typeof norm.raw.identifier === 'number' && Number.isFinite(norm.raw.identifier)
        ? norm.raw.identifier
        : null;
      touchId = ident !== null ? ident : 0;
    }
    const mapped = {
      ...norm,
      type: mappedType,
      pointerIdRaw: touchId,
      pointerTypeRaw: 'touch',
      button: 0,
      buttons,
    };
    return dispatchMappedTouch(mappedType, mapped);
  }

  // ---- 滚轮 ----
  function handleWheel(norm) {
    const explicitTarget = safeField(norm.raw, 'target');
    const hasExplicitTarget = !!(explicitTarget && typeof explicitTarget === 'object'
      && typeof explicitTarget.dispatchEvent === 'function'
      && (explicitTarget === doc || connectedToDoc(explicitTarget)));
    const hasCoords = safeField(norm.raw, 'x') !== undefined || safeField(norm.raw, 'y') !== undefined
      || safeField(norm.raw, 'clientX') !== undefined || safeField(norm.raw, 'clientY') !== undefined
      || safeField(norm.raw, 'pageX') !== undefined || safeField(norm.raw, 'pageY') !== undefined;
    const resolved = (hasExplicitTarget && !hasCoords)
      ? { hit: null, x: norm.x, y: norm.y }
      : resolveHit(norm);
    const x = resolved.x;
    const y = resolved.y;
    // M56 round2: reuse the already-validated explicit target instead of
    // re-reading `target` and re-walking connectedToDoc in
    // resolveWheelTarget. hasExplicitTarget already encodes exactly the
    // legacy acceptance test (object + dispatchEvent + doc/connected).
    const target = hasExplicitTarget ? explicitTarget : (resolved.hit ? resolved.hit.target : rootElement());
    // M862：与 pointer/mouse 通道同口径，wheel 目标同样获得惰性捕获 API。
    ensureCaptureApiOnPath(target);
    const init = {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: norm.button,
      buttons: norm.buttons !== null ? norm.buttons : 0,
      deltaX: norm.deltaX,
      deltaY: norm.deltaY,
      deltaMode: norm.deltaMode,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (norm.pointerIdRaw !== null) init.pointerId = norm.pointerIdRaw;
    const ev = buildEvent('wheel', init);
    const dispatchOk = dispatchEventSafe(target, ev);
    // M887：默认滚动链——未被阻止的 wheel 按滚动链语义消费到可滚动祖先，
    // overscroll-behavior 在可滚动容器处截断传播（见 applyWheelScrollChain）。
    if (dispatchOk && !ev.defaultPrevented && defaultScrollEnabled) {
      if (wheelScrollHook) {
        let hookResult;
        try {
          hookResult = wheelScrollHook(ev, target, {
            deltaX: norm.deltaX, deltaY: norm.deltaY, deltaMode: norm.deltaMode,
          });
        } catch {
          stats.errors += 1;
        }
        if (hookResult !== false && !ev.defaultPrevented) stats.wheelScrolled += 1;
      } else {
        const scrollOrigin = target && target.nodeType === 1 ? target : rootElement();
        if (applyWheelScrollChain(scrollOrigin, norm)) stats.wheelScrolled += 1;
      }
    }
    stats.wheel += 1;
    recordLastEvent('wheel', { x, y, timeStamp: norm.timeStamp });
    return dispatchOk && !ev.defaultPrevented;
  }

  // M828 rev round2：contextmenu 去重按压绑定（见上方 state 声明处注释）。
  // 显式先行记录挂在按压对象上（ctxMenuUnmatchedExplicit），紧随的合成据此
  // 跳过——对称于 synth→explicit，无 dt 窗口语义（按压在表即同一手势）。
  function unmatchedExplicitMatchesPress(press, target, x, y) {
    const rec = press && press.ctxMenuUnmatchedExplicit;
    if (!rec) return false;
    return rec.target === target
      && distanceBetween(rec.x, rec.y, x, y) <= CTX_MENU_DEDUP_MAX_PX;
  }
  function dispatchContextMenu(target, info) {
    const { norm } = info;
    // M828：同一按压已由宿主显式 contextmenu 派发过时跳过合成（反序去重）。
    // info.press 为当前按压对象（pointer/mouse down 时已注册）。
    if (info.press && unmatchedExplicitMatchesPress(info.press, target, info.x, info.y)) {
      info.press.ctxMenuUnmatchedExplicit = null;
      info.press.ctxMenuDelivered = true;
      stats.suppressedDuplicates += 1;
      return null;
    }
    const init = {
      bubbles: true,
      cancelable: true,
      x: info.x,
      y: info.y,
      button: 2,
      buttons: info.buttons !== null && info.buttons !== undefined ? info.buttons : 2,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (info.pointerId !== undefined) init.pointerId = info.pointerId;
    if (info.pointerType !== undefined) init.pointerType = info.pointerType;
    const ev = buildEvent('contextmenu', init);
    dispatchEventSafe(target, ev);
    stats.contextmenu += 1;
    // M828：本按压的 contextmenu 已派发——紧随的显式孪生据此吞掉（按压释放即失效）。
    if (info.press) info.press.ctxMenuDelivered = true;
    return ev;
  }

  function handleContextMenu(norm) {
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    // M862：显式 contextmenu 目标同样获得惰性捕获 API（与 pointer/mouse 通道一致）。
    ensureCaptureApiOnPath(target);
    // M828 G1（rev round2 按压绑定）：显式 contextmenu 与合成是同一手势的
    // 重复投递（宿主转发原生 contextmenu、桥又在 down 合成一次）——按在表
    // 右键按压判定：按压已派发过本手势的 contextmenu（synth 在前）则吞显式；
    // 显式先行（按压在表、无合成在途）则直派并记账到按压上，紧随的合成跳过
    // （dispatchContextMenu 反序分支）。无活动右键按压的独立显式直派不记账
    // （M618 G5 口径不变；按压释放后记录随 press 删除作废，不再跨手势误吞）。
    // 目标/坐标须与按压落点同目标、8px 内，异目标/异点显式是新对手势直派。
    let ownerPress = null;
    for (const p of state.presses.values()) {
      if (p.button !== 2) continue;
      if (p.downTarget !== target) continue;
      if (distanceBetween(p.downX, p.downY, x, y) > CTX_MENU_DEDUP_MAX_PX) continue;
      ownerPress = p;
      break;
    }
    if (ownerPress && ownerPress.ctxMenuDelivered) {
      stats.suppressedDuplicates += 1;
      recordLastEvent('contextmenu', { x, y, timeStamp: norm.timeStamp });
      return true;
    }
    const buttons = norm.buttons !== null ? norm.buttons : 2;
    const init = {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: 2,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (norm.pointerIdRaw !== null) init.pointerId = norm.pointerIdRaw;
    if (norm.pointerTypeRaw) init.pointerType = norm.pointerTypeRaw;
    const ev = buildEvent('contextmenu', init);
    dispatchEventSafe(target, ev);
    stats.contextmenu += 1;
    // M828：活动按压内的显式直派记账到按压上——紧随的合成跳过（反序去重）。
    if (ownerPress) {
      ownerPress.ctxMenuDelivered = true;
      ownerPress.ctxMenuUnmatchedExplicit = { target, x, y };
    }
    recordLastEvent('contextmenu', { x, y, timeStamp: norm.timeStamp });
    return !ev.defaultPrevented;
  }

  // ---- 键盘（M909：规范化/派生/状态跟踪） ----
  // 按下集条目身份解析（M909r3）：先按身份串精确命中，再按物理 code 命中
  // （key-only keydown 存 key 身份但条目 code 为派生物理 code，后续同物理键的
  // codeful 事件仍须命中同一条目）；宿主给了 code 时只认精确/物理 code 命中
  // ——同 key 不同物理键（Digit1/Numpad1、ShiftLeft/ShiftRight）互不冒充，
  // repeat 与修饰保持各按各的物理键记账。宿主未给 code 时才按 key 回退命中
  // （keyup 只带 {key:'Shift'} 时命中此前 code 身份条目；大小写不敏感，
  // Shift 按下时 key 为大写 'A' 而 keyup 可能以小写 'a' 到达）。exact=false
  // 的回退命中仅供 key-only keyup 出栈与条目刷新，不构成 repeat。
  function resolveKeyPress(id, key, code, hasCode) {
    for (let i = keyPressStack.length - 1; i >= 0; i -= 1) {
      if (keyPressStack[i].id === id) return { index: i, exact: true };
    }
    if (hasCode) {
      if (code) {
        for (let i = keyPressStack.length - 1; i >= 0; i -= 1) {
          if (keyPressStack[i].code === code) return { index: i, exact: true };
        }
      }
      return { index: -1, exact: false };
    }
    if (key) {
      const lower = key.length === 1 ? key.toLowerCase() : key;
      for (let i = keyPressStack.length - 1; i >= 0; i -= 1) {
        const entryKey = keyPressStack[i].key;
        if (entryKey === key || (entryKey && entryKey.length === 1 && entryKey.toLowerCase() === lower)) {
          return { index: i, exact: false };
        }
      }
    }
    return { index: -1, exact: false };
  }

  // M909r2/r3：活条目判定与浏览器对齐——keydown 已入栈且尚未 keyup 的键再次收到
  // keydown 即自动 repeat（A,B,A 重叠保持、A,B-tap,A、中间夹指针事件均属真
  // repeat）。条目存活到匹配 keyup 或断开/销毁（clearTransient）为止，不再按
  // 输入代际驱逐：宿主漏发 keyup 的残留条目至多留到断开，代价远小于误杀真保持
  // （r2 的 seq 代际驱逐正是 A,B-tap,A 误杀的来源）。例外：焦点已易主（指针
  // 点选改焦后同键再次 keydown，如 M722 K3 的 Enter 链）时旧条目视为上一按压
  // 的残留而非当前保持——按宿主「新一轮交互」语义非活，须重新激活；同焦点内
  // 的重叠保持/指针间隔不受影响。
  function isLivePressEntry(entry, activeNow) {
    if (!entry) return false;
    return entry.active === undefined || entry.active === activeNow;
  }

  function heldModifiers(excludeIndex) {
    const held = { shift: false, ctrl: false, alt: false, meta: false };
    for (let i = 0; i < keyPressStack.length; i += 1) {
      if (i === excludeIndex) continue;
      const k = keyPressStack[i].key;
      if (k === 'Shift') held.shift = true;
      else if (k === 'Control') held.ctrl = true;
      else if (k === 'Alt') held.alt = true;
      else if (k === 'Meta') held.meta = true;
    }
    return held;
  }

  // 键盘规范化：产出生效 key/code/location/keyCode/which/charCode/repeat/修饰键与
  // getModifierState。phase 为 keydown/keyup/keypress；按下集在 handleKey 入口/出口
  // 由调用方维护（本函数只读推导，避免重复入栈）。null 表示无可派生信息（仍派发空键事件）。
  function normalizeKeyboardInput(norm, phase) {
    const rawKey = typeof norm.key === 'string' ? norm.key : '';
    const rawCode = typeof norm.code === 'string' ? norm.code : '';
    // 显式 location 仅在宿主给了 code/location 时采信；仅有 key 且无 location
    // 显式值时从 code 推（见文末）。Shift/Control 等缺省左键位由 deriveCodeFromKey 定。
    let extLocation = norm.locationExplicit !== null && norm.locationExplicit !== undefined
      && norm.locationExplicit >= 0 && norm.locationExplicit <= 3
      ? norm.locationExplicit
      : null;
    let location = extLocation !== null ? extLocation : deriveLocation(rawCode, rawKey);
    // code 反推需 location（Shift/Control/Alt/Meta 左右位）。
    let code = rawCode || deriveCodeFromKey(normalizeKeyName(rawKey, !!norm.shiftKey), location);
    let key = normalizeKeyName(rawKey, !!norm.shiftKey);
    if (!key) key = deriveKeyFromCode(code, !!norm.shiftKey);
    // key 确定后 code 仍缺失（如 key 为小键盘数字别名）时再反推一次。
    if (!code && key) code = deriveCodeFromKey(key, location);
    if (extLocation === null && code) {
      const derivedLoc = deriveLocation(code, key);
      if (derivedLoc !== 0) location = derivedLoc;
    }
    // M909：按下集身份用「物理 code 或归一 key」；当事件只给 key（code 为派生值）时
    // 身份应稳定为 key 形态，避免 code 派生漂移（如 Enter 的 code 派生恒 'Enter' 稳定，
    // 但 Shift 的 keydown(code=ShiftLeft)/keyup(key=Shift, 无 code) 须同身份）。
    // 统一规则：宿主显式 code 非空取 code 身份，否则取 key 身份；派生 code 不进身份。
    const id = rawCode ? `code:${code}` : `key:${key}`;
    const resolved = resolveKeyPress(id, key, code, !!rawCode);
    const heldIdx = resolved.index;
    // M909r2：keyup 排除的条目按已解析下标（resolveKeyPress 含 key-only 回退命中）
    // 而非原始身份串——keydown 存 'code:ShiftLeft'、keyup 只带 key:'Shift' 时
    // 身份串对不齐会留幽灵修饰位；按下标排除与 keyup 出栈命中同一条目一致。
    const held = heldModifiers(phase === 'keyup' ? heldIdx : -1);
    const ctrlKey = !!norm.ctrlKey || held.ctrl;
    const shiftKey = !!norm.shiftKey || held.shift;
    const altKey = !!norm.altKey || held.alt;
    const metaKey = !!norm.metaKey || held.meta;
    // key 本身是修饰键：keydown 本体标志恒真；keyup 本体（Shift 松开）标志已释放
    // （与浏览器一致：Shift keyup 的 shiftKey=false），除非另一侧修饰键仍在按压。
    const effCtrl = key === 'Control' ? (phase === 'keydown' ? true : ctrlKey) : ctrlKey;
    const effShift = key === 'Shift' ? (phase === 'keydown' ? true : shiftKey) : shiftKey;
    const effAlt = key === 'Alt' ? (phase === 'keydown' ? true : altKey) : altKey;
    const effMeta = key === 'Meta' ? (phase === 'keydown' ? true : metaKey) : metaKey;
    let repeat;
    if (norm.repeatProvided) {
      repeat = !!norm.repeat;
    } else if (phase === 'keyup') {
      repeat = false;
    } else if (phase === 'keydown') {
      // M909 自动重复：同键条目仍在按下集内（已按下未松开）再次 keydown 即 true；
      // 中间夹其他键/指针输入不改变成员资格（浏览器 held 集语义，r2）。
      // 身份须精确命中（resolveKeyPress exact）：key-only 形态的回退命中不构成
      // repeat——宿主 key-only keydown 无法区分同 key 的不同物理键（Digit1/
      // Numpad1、双修饰），按回退误判 repeat 同样偏离浏览器。
      // 另一例外：条目在另一焦点元素上按下、当前焦点已易主 → 非活（宿主上轮
      // 按压残留），新一轮 keydown 须重新走激活。条目 active 由 handleKey 入栈时
      // 写入；normalize 阶段用当前 activeElementNode 比对。
      const entry = heldIdx >= 0 ? keyPressStack[heldIdx] : null;
      repeat = !!entry && resolved.exact && isLivePressEntry(entry, activeElementNode());
    } else {
      repeat = heldIdx >= 0 && resolved.exact;
    }
    const derivedKeyCode = deriveKeyCodeFromKey(key, code);
    let keyCode = norm.keyCodeExplicit !== null && norm.keyCodeExplicit !== undefined
      && norm.keyCodeExplicit >= 0 && norm.keyCodeExplicit <= 255
      ? norm.keyCodeExplicit
      : derivedKeyCode;
    let which = norm.whichExplicit !== null && norm.whichExplicit !== undefined
      && norm.whichExplicit >= 0 && norm.whichExplicit <= 255
      ? norm.whichExplicit
      : keyCode;
    let charCode;
    if (phase === 'keypress') {
      if (norm.charCodeExplicit !== null && norm.charCodeExplicit !== undefined
        && norm.charCodeExplicit >= 0) {
        charCode = norm.charCodeExplicit;
      } else if (key === 'Enter') {
        charCode = 13;
      } else if (key.length === 1) {
        charCode = key.charCodeAt(0);
      } else {
        charCode = 0;
      }
      // M909r2：UI Events 历史口径下 keypress 的 which/keyCode 与 charCode 一致，
      // 但宿主显式整数优先（与本文开篇 explicit-wins 规则一致）——显式 which/
      // keyCode 不被 charCode 派生覆盖，仅未显式时从 charCode 派生。
      const explicitWhich = norm.whichExplicit !== null && norm.whichExplicit !== undefined
        && norm.whichExplicit >= 0 && norm.whichExplicit <= 255;
      const explicitKeyCode = norm.keyCodeExplicit !== null && norm.keyCodeExplicit !== undefined
        && norm.keyCodeExplicit >= 0 && norm.keyCodeExplicit <= 255;
      if (!explicitKeyCode && charCode !== 0) keyCode = charCode;
      if (!explicitWhich) which = charCode;
    } else if (norm.charCodeExplicit !== null && norm.charCodeExplicit !== undefined
      && norm.charCodeExplicit >= 0) {
      charCode = norm.charCodeExplicit;
    } else {
      charCode = 0;
    }
    const mods = {
      shift: effShift, ctrl: effCtrl, alt: effAlt, meta: effMeta,
      capsLock: !!norm.capsLock, numLock: !!norm.numLock, scrollLock: !!norm.scrollLock,
    };
    const getModifierState = (name) => {
      if (typeof name !== 'string') return false;
      switch (name) {
        case 'Shift': return mods.shift;
        case 'Control': return mods.ctrl;
        case 'Alt': return mods.alt;
        case 'Meta': return mods.meta;
        case 'AltGraph': return mods.alt && mods.ctrl;
        case 'CapsLock': return mods.capsLock;
        case 'NumLock': return mods.numLock;
        case 'ScrollLock': return mods.scrollLock;
        case 'Function': return false;
        default: return false;
      }
    };
    return {
      key, code, location, keyCode, which, charCode, repeat, id,
      ctrlKey: effCtrl, shiftKey: effShift, altKey: effAlt, metaKey: effMeta,
      isComposing: !!norm.isComposing,
      getModifierState,
      heldIndex: heldIdx,
    };
  }

  function buildKeyEvent(type, kb, timeStamp) {
    return buildEvent(type, {
      bubbles: true,
      cancelable: true,
      key: kb.key,
      code: kb.code,
      keyCode: kb.keyCode,
      which: kb.which,
      charCode: kb.charCode,
      location: kb.location,
      ctrlKey: kb.ctrlKey,
      shiftKey: kb.shiftKey,
      altKey: kb.altKey,
      metaKey: kb.metaKey,
      repeat: kb.repeat,
      isComposing: kb.isComposing,
      getModifierState: kb.getModifierState,
      timeStamp,
      detail: 0,
      button: 0,
      buttons: 0,
    });
  }

  function isActivationKey(key, code) {
    return key === 'Enter' || key === ' ' || key === 'Spacebar' || code === 'Space' || code === 'NumpadEnter';
  }

  // M722：键盘激活的浏览器分工——Enter 激活链接/按钮/summary（非 checkbox/radio，
  // 浏览器中 Enter 不切换勾选）；Space 仅在 keyup 激活按钮/role=button/checkbox/radio，
  // 且不激活链接（Space 在链接上滚动页面）。`isActivatableForKey(el, isSpace)` 按此分工。
  function isSpaceActivationKey(key, code) {
    return key === ' ' || key === 'Spacebar' || code === 'Space';
  }

  function isActivatableForKey(el, isSpace) {
    if (!el || typeof el !== 'object') return false;
    if (isSpace) {
      const type = inputTypeLower(el);
      if (type === 'checkbox' || type === 'radio') return true;
      const tag = tagUpper(el);
      if (tag === 'BUTTON' || tag === 'SUMMARY') return true;
      if (tag === 'A' || tag === 'AREA') return false;
      const role = readAttrSafe(el, 'role');
      return role !== null && role.trim().toLowerCase() === 'button';
    }
    // Enter：链接/按钮/summary 可激活；checkbox/radio 不激活。
    const type = inputTypeLower(el);
    if (type === 'checkbox' || type === 'radio') return false;
    return isActivatableElement(el);
  }

  function isStyleDisplayNone(node) {
    return styleInfoOf(node).displayNone;
  }

  function moveFocusByTab(direction) {
    const current = activeElementNode();
    const next = nextTabTarget(doc, current, direction, {
      isHidden: isStyleDisplayNone,
      isExcluded: isStyleExcluded,
    });
    if (!next) return false;
    return focusElement(next, current, 'keyboard');
  }

  function dispatchKeyboardClick(el, norm, kb) {
    const ev = buildEvent('click', {
      bubbles: true,
      cancelable: true,
      x: 0,
      y: 0,
      button: 0,
      buttons: 0,
      detail: 0,
      ctrlKey: kb ? kb.ctrlKey : norm.ctrlKey,
      shiftKey: kb ? kb.shiftKey : norm.shiftKey,
      altKey: kb ? kb.altKey : norm.altKey,
      metaKey: kb ? kb.metaKey : norm.metaKey,
      timeStamp: norm.timeStamp,
      fromKeyboard: true,
    });
    return dispatchClickWithDefaultAction(el, ev, norm, 'keyboard', 0, true);
  }

  // 键盘通道模态提升（M671 FV-3，M698 对齐 Blink UpdateHadKeyboardEvent）：无 Ctrl/Alt/Meta
  // 的 keydown（含 Shift/激活键）在派发前按 keyboard 模态补齐当前焦点元素的 :focus-visible
  // （含文本类之外的普通按钮与外部程序化聚焦元素）。
  function promoteKeyboardModality(el) {
    if (!el || typeof el !== 'object') return;
    if (!bridgeFocusNodes.has(el) && activeElementNode() !== el) return;
    lastFocusModality = 'keyboard';
    // 外部聚焦元素（M698）：不经桥 :focus 跟踪集合，仅同步可见环；:focus-within
    // 链由 reconcile 的 activeElement 链路维护。已有环也补入跟踪集合，便于失焦清理。
    if (bridgeFocusNodes.has(el)) {
      syncFocusRingPseudos(el, 'keyboard');
    } else {
      if (!hasRingPseudo(el, 'focus-visible')) setPseudo(el, 'focus-visible', true);
      bridgeVisibleNodes.add(el);
    }
    syncFocusObserver();
  }

  function isRadioArrowKey(key) {
    return key === 'ArrowDown' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowLeft';
  }

  // Radio 方向键导航（M671 RK-1）：同组内按树序环绕到下一个可交互成员，聚焦并选中它，
  // 变化时在新选成员上派发 input/change。无其他成员或移动失败时不动作。
  function moveRadioSelectionByArrow(current, key) {
    const forward = key === 'ArrowDown' || key === 'ArrowRight';
    const members = collectRadioGroupMembers(current);
    if (members.length < 2) return false;
    const idx = members.indexOf(current);
    if (idx < 0) return false;
    let next = null;
    for (let step = 1; step < members.length; step += 1) {
      const cand = forward
        ? members[(idx + step) % members.length]
        : members[(((idx - step) % members.length) + members.length) % members.length];
      if (!cand || cand === current) continue;
      if (!connectedToDoc(cand) || isDisabledForInteraction(cand)) continue;
      if (!isFocusableElement(cand, { isExcluded: isStyleExcluded })) continue;
      next = cand;
      break;
    }
    if (!next) return false;
    const wasChecked = isNodeChecked(next);
    focusElement(next, current, 'keyboard');
    if (doc.activeElement !== next) return false;
    const changed = setRadioSelection(next, members);
    if (changed && !wasChecked && isNodeChecked(next)) fireInputAndChange(next);
    return true;
  }

  function handleKey(norm, phase) {
    const kb = normalizeKeyboardInput(norm, phase);
    // M909 按下集维护（派发前入栈、派发后出栈的时序见下方 handleKey 尾）：
    // keydown 入栈、keyup 出栈；同一物理键的下一次 keydown 自动重复由
    // normalize 时读栈得 repeat=true，不重复入栈。
    let heldIndexAtEntry = kb.heldIndex;
    if (phase === 'keydown' && heldIndexAtEntry < 0) {
      keyPressStack.push({ id: kb.id, key: kb.key, code: kb.code, active: activeElementNode() });
      heldIndexAtEntry = keyPressStack.length - 1;
    } else if (phase === 'keydown' && heldIndexAtEntry >= 0) {
      // M909r3：刷新既有条目（活动焦点随当前焦点更新；id/code 随本次入站形态
      // 收敛——key-only 按压随后以 codeful 形态到达时身份统一为 code 形态）。
      keyPressStack[heldIndexAtEntry] = { id: kb.id, key: kb.key, code: kb.code, active: activeElementNode() };
    } else if (phase === 'keyup' && heldIndexAtEntry >= 0) {
      keyPressStack.splice(heldIndexAtEntry, 1);
    }
    const active = activeElementNode();
    const activeFocusable = !!(active
      && active !== doc.body
      && connectedToDoc(active)
      && isFocusableElement(active, { isExcluded: isStyleExcluded }));
    // 模态切换（M698，对齐 Blink KeyboardEventManager::KeyEvent）：仅无 Ctrl/Alt/Meta 的
    // keydown 置键盘模态（Shift 允许；repeat 同样），且在派发前即时提升当前焦点元素的
    // :focus-visible；keyup 与带 Ctrl/Alt/Meta 的组合键不改写模态（Ctrl+A 保持指针模态）。
    // M909：组合判定用生效修饰键（按下集推导并入）。
    if (phase === 'keydown' && !kb.ctrlKey && !kb.altKey && !kb.metaKey) {
      lastFocusModality = 'keyboard';
      if (activeFocusable) promoteKeyboardModality(active);
    }
    const target = activeFocusable ? active : keyboardFallback();
    if (phase === 'keypress') {
      return handleKeypress(norm, kb, target);
    }
    const ev = buildKeyEvent(phase, kb, norm.timeStamp);
    dispatchEventSafe(target, ev);
    // M722：Space 在 keyup 时激活（浏览器在按下与抬起之间保持按钮 :active 态的时序；
    // Enter 在 keydown 激活）。两者都要求对应相位事件未被 preventDefault。
    // Space keydown 排空既有待激活状态（keydown 被阻止或焦点在按压期间易主时不激活）。
    if (phase === 'keydown' && isSpaceActivationKey(kb.key, kb.code) && !kb.repeat) {
      spacePressPending = activeFocusable && !ev.defaultPrevented
        && isActivatableForKey(active, true) ? active : null;
      // M799：Space 按下后焦点元素进入 :active（与指针按压链同一通道）；
      // keyup 落定（激活或作废）在下方分支统一回收。
      recomputeActiveChain();
    }
    if (phase === 'keydown' && !ev.defaultPrevented) {
      if (kb.key === 'Tab') {
        if (moveFocusByTab(kb.shiftKey ? -1 : 1)) stats.tabMoves += 1;
        // M799 round2：Tab 移焦后立即重算 :active（Space 按压链随焦点易主回收）。
        recomputeActiveChain();
      } else if (isRadioArrowKey(kb.key) && activeFocusable
        && inputTypeLower(active) === 'radio' && !kb.ctrlKey && !kb.altKey && !kb.metaKey) {
        moveRadioSelectionByArrow(active, kb.key);
        recomputeActiveChain();
      } else if (isActivationKey(kb.key, kb.code) && !isSpaceActivationKey(kb.key, kb.code)
        && !kb.repeat) {
        // Enter（非 Space 家族）：keydown 激活链接/按钮/summary（M687/M698 提升保留）。
        if (activeFocusable && isActivatableForKey(active, false)) {
          dispatchKeyboardClick(active, norm, kb);
        }
      }
    } else if (phase === 'keyup' && !ev.defaultPrevented
      && isSpaceActivationKey(kb.key, kb.code) && !kb.repeat) {
      const toClick = spacePressPending;
      spacePressPending = null;
      // M799：抬起回收键盘 :active（在合成 click 之前落定，与指针链一致；
      // 漂移后焦点已易主时 pending 元素也不再入链——recompute 的归属门）。
      recomputeActiveChain();
      if (toClick && activeFocusable && active === toClick
        && isActivatableForKey(toClick, true)) {
        dispatchKeyboardClick(toClick, norm, kb);
      }
    } else if (phase === 'keyup') {
      spacePressPending = null;
      recomputeActiveChain();
    }
    // M909：keypress 合成（keydown 之后、keypress 之前、与浏览器一致的次序；
    // Tab 移焦/Enter 激活等默认动作在 keydown 之后、keypress 之前落定，Chrome 同序）。
    if (phase === 'keydown') {
      const wantPress = !ev.defaultPrevented
        && isPrintableKeypressKey(kb.key)
        && !kb.ctrlKey && !kb.metaKey && !kb.altKey;
      if (wantPress) {
        const kpKb = { ...kb, charCode: kb.key === 'Enter' ? 13 : (kb.key.length === 1 ? kb.key.charCodeAt(0) : kb.charCode), keyCode: 0, which: 0 };
        kpKb.keyCode = kpKb.charCode;
        kpKb.which = kpKb.charCode;
        const pressEv = buildKeyEvent('keypress', kpKb, norm.timeStamp);
        dispatchEventSafe(target, pressEv);
        stats.keypress += 1;
        keypressSlot = { id: kb.id, key: kb.key, code: kb.code };
      } else {
        // 不可打印或被阻止的 keydown：置吞噬名额（kept），后续同按压显式 keypress 吞掉；
        // 非打印键同样占名额以便紧随的宿主重复转发不双发。
        keypressSlot = { id: kb.id, key: kb.key, code: kb.code, kept: true };
      }
    } else if (phase === 'keyup') {
      if (keypressSlotMatches(keypressSlot, kb, norm.code)) {
        keypressSlot = null;
      }
    }
    // M909r3：按下集条目存活至匹配 keyup 或断开/销毁，不再按代际驱逐（r2 的
    // seq 清理误杀 A,B-tap,A 的真保持）；代价仅为漏发 keyup 的残留留到断开。
    stats[phase] += 1;
    recordLastEvent(phase, { timeStamp: norm.timeStamp, key: kb.key, code: kb.code });
    return !ev.defaultPrevented;
  }

  // M909r2/r3 名额匹配：优先物理 code。名额（keydown 侧派生 kb.code）与入站
  // keypress 双方都有物理 code 时只认同 code（Digit1 keydown 的槽不吞
  // Numpad1 keypress，key 同为 '1' 但 code 不同）；key-only keydown 的名额以
  // key 身份存、kb.code 为派生物理 code，故须比物理 code 而非 id 串——否则
  // 同按压的 codeful 显式 keypress 对不齐名额而双发（r3）。入站键缺省 code
  // 时按身份串/key 文本回退（宿主 keypress 只转发 key 时仍须命中名额去重）。
  // kb.id 是 rawCode 身份派生串，kb.code 为归一后物理 code（含反推）。
  // norm.rawCode 才区分「宿主是否显式给了 code」。A 按下后 B 按下、迟到
  // 的 'a' keypress 亦不误吞。
  function keypressSlotMatches(slot, kb, rawCode) {
    if (!slot) return false;
    if (rawCode && slot.code && kb.code) return slot.code === kb.code;
    if (rawCode && slot.id === kb.id) return true;
    return slot.id === kb.id || !!(kb.key && slot.key === kb.key);
  }

  // M909 显式 keypress：与紧邻合成的 keydown 同按压时吞掉紧随的宿主转发
  // （含 keydown 被阻止情形），计 suppressedDuplicates 并返回 true（与 contextmenu
  // 显式重复吞噬同口径）；无吞噬名额时直派，legacy 整数派生见 normalizeKeyboardInput。

  function handleKeypress(norm, kb, target) {
    const slot = keypressSlot;
    const slotMatches = keypressSlotMatches(slot, kb, norm.code);
    if (slotMatches) {
      keypressSlot = null;
      stats.suppressedDuplicates += 1;
      stats.keypress += 1;
      recordLastEvent('keypress', { timeStamp: norm.timeStamp, key: kb.key, code: kb.code });
      return true;
    }
    const ev = buildKeyEvent('keypress', kb, norm.timeStamp);
    dispatchEventSafe(target, ev);
    stats.keypress += 1;
    recordLastEvent('keypress', { timeStamp: norm.timeStamp, key: kb.key, code: kb.code });
    return !ev.defaultPrevented;
  }

  // ---- 生命周期 ----
  function clearTransient() {
    for (const pointerId of [...state.captures.keys()]) {
      releaseCaptureInternal(pointerId, { dispatch: true });
    }
    mouseHoverChain = [];
    touchHoverChain = [];
    touchHoverOrder.length = 0;
    lastHoverPointer = null;
    state.presses.clear();
    state.implicitSuppressed.clear();
    // M887：断开/销毁清理手势取消残留标记（序列随瞬态一并结束）。
    state.touchScrollCancelled.clear();
    state.pointerTypes.clear();
    state.movementPositions.clear();
    state.duplicateMouse.clear();
    state.lastClick = null;
    // M799 round2：断开/销毁时 Space 待激活一并作废（与指针按压同口径），
    // 随下方 recomputeActiveChain 回收键盘 :active 链。
    spacePressPending = null;
    // M909：断开/销毁清空键盘按下集与 keypress 名额（修饰键推导随之归零）。
    keyPressStack.length = 0;
    keypressSlot = null;
    state.lastHit = null;
    applyEffectiveHover();
    if (boundaryChain.length) {
      // disconnect/dispose 清空 hover：补发 leaves 收口已派发边界（M743）。
      // 显式 mouse 通道标记：收口残余边界两族照常派发（直派语义，不受 compatMouse
      // 开关影响——开关只约束指针通道的合成族）。
      dispatchHoverBoundary(boundaryChain, [], { channel: 'mouse', pointerId: 1, pointerType: 'mouse', timeStamp: now() });
      boundaryChain = [];
    }
    recomputeActiveChain();
  }

  function connect() {
    if (state.disposed) return false;
    if (state.connected) return false;
    if (!platform || typeof platform.onInput !== 'function') {
      throw new TypeError('air-input bridge connect() requires platform.onInput');
    }
    const unsubscribe = platform.onInput((normalized) => {
      handleInput(normalized);
    });
    state.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
    state.connected = true;
    stats.connects += 1;
    return true;
  }

  function disconnect() {
    if (!state.connected) return false;
    const off = state.unsubscribe;
    state.unsubscribe = null;
    state.connected = false;
    if (off) {
      try {
        off();
      } catch {
        stats.errors += 1;
      }
    }
    clearTransient();
    stats.disconnects += 1;
    return true;
  }

  function dispose() {
    if (state.disposed) return false;
    if (state.connected) disconnect();
    state.disposed = true;
    clearFocusRingPseudos();
    syncFocusObserver();
    bridgeFocusNodes.clear();
    clearTransient();
    for (const [node, entry] of state.captureApi.entries()) {
      restoreCaptureApi(node, entry);
    }
    state.captureApi.clear();
    if (hitAdapter && typeof hitAdapter.dispose === 'function') {
      try { hitAdapter.dispose(); } catch { /* dispose is best-effort */ }
    }
    hitAdapter = null;
    hitAdapterCore = null;
    stats.disposes += 1;
    return true;
  }

  function handleInput(ev) {
    stats.received += 1;
    if (state.disposed) {
      stats.ignored += 1;
      return false;
    }
    const depth = normScratchDepth;
    let norm = normScratchPool[depth];
    if (!norm) {
      norm = {};
      normScratchPool[depth] = norm;
    }
    normScratchDepth = depth + 1;
    try {
      if (!readNormalized(ev, norm)) {
        stats.invalid += 1;
        return false;
      }
      reconcileFocusPseudo();
      let result = false;
      switch (norm.type) {
        case 'pointerdown': result = handlePointerDown(norm); break;
        case 'pointermove': result = handlePointerMove(norm); break;
        case 'pointerup': result = handlePointerUp(norm); break;
        case 'pointercancel': result = handlePointerCancel(norm); break;
        case 'mousedown': result = handleMouseDown(norm); break;
        case 'mousemove': result = handleMouseMove(norm); break;
        case 'mouseup': result = handleMouseUp(norm); break;
        case 'touchstart':
        case 'touchmove':
        case 'touchend':
        case 'touchcancel':
          result = handleTouch(norm);
          break;
        case 'wheel': result = handleWheel(norm); break;
        case 'contextmenu': result = handleContextMenu(norm); break;
        case 'keydown': result = handleKey(norm, 'keydown'); break;
        case 'keyup': result = handleKey(norm, 'keyup'); break;
        case 'keypress': result = handleKey(norm, 'keypress'); break;
        default:
          stats.ignored += 1;
          return false;
      }
      stats.handled += 1;
      return result === true;
    } finally {
      normScratchDepth = depth;
    }
  }

  function getState() {
    const pointers = [];
    for (const press of state.presses.values()) {
      pointers.push({
        key: press.key,
        channel: press.channel,
        pointerId: press.pointerId,
        pointerType: press.pointerType,
        isPrimary: press.isPrimary,
        target: press.downTarget,
        downX: press.downX,
        downY: press.downY,
        x: press.lastX,
        y: press.lastY,
        moved: press.moved,
        button: press.button,
        buttons: press.buttons,
      });
    }
    const captures = [];
    for (const [pointerId, target] of state.captures.entries()) {
      captures.push({ pointerId, target });
    }
    return {
      connected: state.connected,
      disposed: state.disposed,
      viewport: resolveViewport(),
      activeElement: doc.activeElement || null,
      hovered: hoverChain.length ? hoverChain[0] : null,
      hoverChain: hoverChain.slice(),
      activeChain: activeChain.slice(),
      pointers,
      captures,
      lastHit: state.lastHit
        ? { target: state.lastHit.target, path: state.lastHit.path.slice(), x: state.lastHit.x, y: state.lastHit.y }
        : null,
      lastClick: state.lastClick
        ? {
          target: state.lastClick.target,
          detail: state.lastClick.detail,
          x: state.lastClick.x,
          y: state.lastClick.y,
          timeStamp: state.lastClick.timeStamp,
        }
        : null,
      lastEvent: state.lastEvent ? { ...state.lastEvent } : null,
      hitCore: hitAdapter && typeof hitAdapter.report === 'function' ? hitAdapter.report() : null,
      stats: { ...stats },
    };
  }

  // M698：常驻 focus/blur 捕获监听从创建起生效，直到 dispose。
  syncFocusObserver();

  return {
    connect,
    disconnect,
    handleInput,
    getState,
    dispose,
    setPointerCapture,
    releasePointerCapture,
    hasPointerCapture,
    reconcileHover,
  };
}
