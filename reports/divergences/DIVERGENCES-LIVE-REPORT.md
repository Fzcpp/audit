# docs/08 八组基线分歧动态实测报告（Chrome 原生 vs typora）

## 0. 实验元数据与判定纪律

- 运行环境：Linux 6.8.0-138-generic x64，Node v22.14.0，Chromium 140.0.7339.16。
- GPU / WebGL：ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)（launch args: --no-sandbox --enable-unsafe-swiftshader）。
- typora 基线：commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（来源目录只读打包，未改动任何 typora 工作树源码/out），wasm sha256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。
- typora 运行方式（method）：`build-page` —— A) Chrome 原生臂直接加载原始 index.html（无任何 typora 脚本）；B) typora 完整引擎 boot 臂：在临时 src 副本把内联 <script> 提取为 case.js 并以 <script src="./case.js"> 引用，调用 typora tools/build-game.mjs（内部走 compat/tools/build-game.mjs + esbuild）编译 HTML/CSS，使用 esbuild 新鲜打包的 src/page/boot.js（startTypora）与 compat bundle + layout-kernel/dist/layout_kernel.wasm + WebGL2 引导页面，case 脚本在注入 shim window/document/getComputedStyle/Event/PointerEvent 等参数的 Function 作用域执行。
- 视口：800×700，deviceScaleFactor=1；单个 Chromium 实例顺序运行。
- 夹具来源：M29 分支 `feat/audit-typora-divergence-fixtures-offline`（快照 commit `70ef6275cf7b1e4af5feec950049447f56daf868`，逐字节取自 `git show` 该提交的 8 个 `index.html`，本仓库不提交这些夹具 HTML），case SHA256 见 results.json。
- 临时夹具微调说明：8 个 case HTML 零改动（逐字节通过 git show 70ef6275cf7b1e4af5feec950049447f56daf868 提取，SHA256 记录于 results.json meta.caseSha256）。仅在 typora 临时构建 src 目录做机械转换：把内联 <script> 提取为 case.js 并在临时 HTML 中以 <script src="./case.js"> 引用，以满足 typora compat build-game 要求存在 <script src>（基线 build-game.mjs:476），startTypora 通过 Function(params, source) 在 shim window/document 作用域执行该 case.js（typo 完整引擎页面的 body 由 WebGL2 canvas 接管，原始静态 HTML 节点存在于 compiled.json 构建的 UINode 树中，页内 getElementById 正常命中）。Chrome 原生臂直接加载原 index.html 完全未改。另外并行补充了 --typora-method shim-inject（compat boot 建完整 UINode 树 + DOM shim 注入后执行同一 case.js，不挂 Rust/WebGL2 布局绘制）交叉验证，结果见下方 1B 节。
- **判定纪律**：页内 check 的 `divergenceConfirmed = chromeNative.pass && !typora.pass`，只有 Chrome 原生通过且 typora 失败才计为缺陷铁证；若 Chrome 原生也未过，一律标 `fixtureInvalidOrBothDiff`（或 `bothDiff`），注明「夹具预期可能有误或 Chrome 行为差异，不能算 typora bug」。
- **同口径独立探针与引擎内部诊断严格分离**：外部独立探针只对两侧使用同一测量口径、真实测得 `actual` 的条目计算 `pass` 与 `confirmed`；`app.stats.layouts` 等 typora 内部引擎计数若 Chrome 无对应指标（Chrome 无 `__typora`），一律放进 `diagnosticsOnly`（`diagnosticOnly: true`，无 `pass` 断言、不计入 `confirmed`），与 CDP `Performance.LayoutCount` 并列展示。

## 1. 8 组总览表

| 组 | Case 目录 | Chrome 原生通过 | typora 页内通过 | 页内 confirmed | 外部独立探针 confirmed（同口径） | 组级结论 | 关键实测现象 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | `01-dataset-delete-property` | 17/17 | 5/17 | 12 | 5/5 | 确认存在缺陷 | delete el.dataset.* 后属性、in 运算符、选择器、Object.keys 全残留；70ms 延迟删除仍残留 |
| A2 | `02-filter-drop-shadow` | 4/4 | 4/4 | 0 | 2/2 | 外部证据确认缺陷 | 页内仅测 CSSOM filter 字符串与宿主 2D ctx.filter（均 pass）；外部截图 ROI 投影暗像素 Chrome=300 vs typora=0（独立探针 528 vs 0） |
| A3 | `03-attribute-value-dedup` | 13/13 | 7/13 | 6 | 6/6 | 确认存在缺陷 | setAttribute 不转字符串/不小写名/不同步 style、img.src 不解析绝对 URL（6 条）；img.src 同值重赋重置 complete，同口径外部独立探针 confirmed 6/6 |
| A4 | `04-events-w3c-semantics` | 17/17 | 4/17 | 13 | 9/9 | 确认存在缺陷 | capture 丢失、stop 混同、window once 无效、inert 不阻点击/聚焦、RO 不重报/内容宽错、MO/baseURI strict 抛错；CDP 触摸 pointerType=mouse/id=1、右键 contextmenu=0 |
| A5 | `05-innerhtml-parser` | 18/18 | 3/18 | 15 | 7/7 | 确认存在缺陷 | innerHTML getter 退化成 textContent、实体不解码、style 分号切断、innerHTML canvas 无 getContext、parentNode 全链缺失 |
| A6 | `06-font-cache-generation` | 13/13 | 8/13 | 5 | 1/2 | 确认存在缺陷 | word-spacing 折行高度不变（styleFor 丢键）、fonts 假壳缺 has/onloadingdone；sidecar 图集换字体后 widthCache 仍返旧宽且 reset 不清 |
| A7 | `07-shadow-margin-metrics` | 6/6 | 5/6 | 1 | 1/1 | 确认存在缺陷 | 页内 computed boxShadow 字符串差异 1 条；外部铁证：段 region 满视口 [0,0,800,700]、reuse 未传、隔离 live opacity 组像素 [124,44,65] vs Chrome [121,38,57] 精确命中 srcA² 预测 |
| A8 | `08-template-cache-wiring` | 5/5 | 5/5 | 0 | 0/1 | 外部证据确认缺陷 | DOM 输出正确性两侧全过（符合设计）；__typoraLayoutTrace 11 个 1-upsert 帧 templateEntries=0；插桩 15 次候选进模板门 15 次、快路径命中 0 次 |

**总计（页内口径 vs 外部同口径独立探针口径分开统计）**：Chrome 原生页内 **93/93 全部通过**（M29 修复提交 `70ef627` 后无夹具假失败，`fixtureInvalidOrBothDiff=0`）；typora 完整引擎页内 `confirmedDivergence` **52/93 条**（逐组为 12+0+6+13+15+5+1+0，按 `classifyCheck` 逐条重算自洽）。外部同口径独立场景探针共 **33 条**，其中 Chrome 通过 **33** 条、confirmed（Chrome 过而 typora 失败）**31** 条，其余 2 条为两侧一致通过；另有 **2 条**内部布局计数诊断（A3/A7 `app.stats.layouts`）列入 `diagnosticsOnly` 不计入 pass/confirmed。8 组在 `docs/08` Part A 所述缺陷**全部获得动态实测证据**（其中 A2、A8 页内 checks 按设计只测计算样式或输出正确性，由外部像素/内部指标探针给出铁证）。

## 1B. typora 第二种运行模式交叉验证（`shim-inject`：仅 compat `boot` + DOM shim 注入，不挂 Rust/WebGL2 布局绘制后端）

- 交叉验证目的：核对页内 DOM 行为分歧是否来自 compat DOM shim 本身而非 runner 的 boot/脚本注入方式；shim 模式不执行 Rust 布局与 WebGL2 绘制，因此盒几何/像素类断言不适用（盒宽高会因无布局后端为 0）。
- 生成方式：先以 `--typora-method shim-inject --out-dir <独立目录>` 单独跑一遍（runner 会在该目录自动写出 `shim-inject-crosscheck.json` 及普通 `results.json`），再以 `--crosscheck-results <独立目录>/shim-inject-crosscheck.json` 传给主 `build-page` 运行；若直接传 shim 运行的 `results.json` 也可（结构相同）。完整复现命令见第 3 节。

| 组 | 完整引擎 build-page confirmed（页内） | shim-inject confirmed（页内） | 两侧分歧集合是否完全一致 | 差异说明 |
| --- | --- | --- | --- | --- |
| A1 | 12 | 12 | 是 | 完全一致（分歧项相同） |
| A2 | 0 | 0 | 是 | 两侧页内均未抓红（一致通过） |
| A3 | 6 | 6 | 是 | 完全一致（分歧项相同） |
| A4 | 13 | 13 | 是 | 完全一致（分歧项相同） |
| A5 | 15 | 15 | 是 | 完全一致（分歧项相同） |
| A6 | 5 | 5 | 是 | 完全一致（分歧项相同） |
| A7 | 1 | 3 | 否 | header-box-size-354x168-unaffected-by-box-shadow(build-page=false, shim=true, shim actual={"width":0,"height":0})；rgba-255-channel-shadow-keeps-box-size(build-page=false, shim=true, shim actual={"width":0,"height":0}) |
| A8 | 0 | 0 | 是 | 两侧页内均未抓红（一致通过） |

## 2. 逐组明细与根因佐证

### A1 · A1 dataset Proxy 缺 deleteProperty

- **docs/08 对应代码根因锚点**：`compat/src/ui/tree.js:4307-4328`：`dataset` Proxy 只有 get/set/has/ownKeys/getOwnPropertyDescriptor 五个 trap，缺 `deleteProperty`。
- **实测结论与根因佐证综述**：确认 docs/08 A1。`delete el.dataset.foo` 在 typora 下静默删除代理目标空对象 `{}` 上的同名属性并返回 `true`，完全不触碰 `data-*` 属性；延迟 `setTimeout` 删除 `data-dragged` 同样残留为 `"1"`，直接印证 clash-royale 拖拽后点击守卫无法解除的推断。附带确认缺失键 `getOwnPropertyDescriptor` 也错误返回可枚举 descriptor，导致 `Object.keys` 混入已删键。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=12，bothPass=5，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `dataset-delete-removes-attribute` | true / `null` | false / `"bar"` | confirmedDivergence | delete el.dataset.foo removes data-foo from getAttribute |
| `dataset-delete-clears-in-operator` | true / `false` | false / `true` | confirmedDivergence | delete el.dataset.foo makes "foo" in el.dataset false |
| `dataset-delete-clears-hasAttribute` | true / `false` | false / `true` | confirmedDivergence | delete el.dataset.foo removes the attribute from hasAttribute |
| `dataset-delete-matches-css-selector` | true / `false` | false / `true` | confirmedDivergence | After deleting data-foo, el.matches("[data-foo]") is false |
| `dataset-delete-direct-getattr-null` | true / `null` | false / `"bar"` | confirmedDivergence | delete on dataset whose value came from setAttribute yields getAttribute === null |
| `dataset-delete-returns-true` | true / `true` | true / `true` | 一致通过 | delete el.dataset.foo evaluates to true |
| `dataset-reassign-after-delete` | true / `"baz"` | true / `"baz"` | 一致通过 | After delete, assigning el.dataset.foo = "baz" updates attribute to "baz" |
| `dataset-delete-missing-returns-true` | true / `{"ok":true,"value":true}` | true / `{"ok":true,"value":true}` | 一致通过 | Deleting an absent dataset property still returns true |
| `dataset-camel-to-kebab-attribute` | true / `"v1"` | true / `"v1"` | 一致通过 | dataset.myLongKey writes data-my-long-key |
| `dataset-camel-delete-removes-kebab` | true / `null` | false / `"v1"` | confirmedDivergence | delete dataset.myLongKey removes data-my-long-key |
| `dataset-existing-key-has-value-descriptor` | true / `true` | false / `false` | confirmedDivergence | getOwnPropertyDescriptor on existing dataset key has value "baz" |
| `dataset-missing-key-has-no-descriptor` | true / `true` | false / `false` | confirmedDivergence | getOwnPropertyDescriptor on absent dataset key is undefined |
| `dataset-own-keys-reflect-present-only` | true / `["foo","playerName"]` | true / `["foo","playerName"]` | 一致通过 | Object.keys(el.dataset) lists camelCase keys of present data-* attributes |
| `dataset-object-keys-after-delete` | true / `["aOne"]` | false / `["aOne","bTwo"]` | confirmedDivergence | Object.keys(dataset) reflects deletion of bTwo |
| `dataset-dragged-css-selector-cleared` | true / `false` | false / `true` | confirmedDivergence | Card with deleted data-dragged no longer matches [data-dragged="1"] selector on itself |
| `dataset-timer-delete-clears-attr` | true / `null` | false / `"1"` | confirmedDivergence | 70ms-style deferred delete el.dataset.dragged removes data-dragged attribute |
| `dataset-timer-delete-clears-dataset-read` | true / `true` | false / `false` | confirmedDivergence | After deferred delete, el.dataset.dragged === undefined |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 5 条，Chrome 通过 5/5，typora 通过 0/5，confirmedDivergence=5，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a1-delete-removes-attr` | true / `{"attr":null,"inOp":false,"ret":true}` | false / `{"attr":"bar","inOp":true,"ret":true}` | confirmedDivergence |
| `a1-camelcase-delete` | true / `null` | false / `"v1"` | confirmedDivergence |
| `a1-ownkeys-reflects-attrs` | true / `["keepMe"]` | false / `["foo","keepMe","myLongKey"]` | confirmedDivergence |
| `a1-absent-descriptor` | true / `true` | false / `false` | confirmedDivergence |
| `a1-deferred-delete` | true / `null` | false / `"1"` | confirmedDivergence |

外部引擎探针与像素/内部指标实测：
- typora GL 计数（末次采样）：{"createTexture":12,"deleteTexture":2,"texImage2D":12,"texSubImage2D":1,"blitFramebuffer":4,"blitFullViewport":4,"blitSmall":0,"lastBlitSizes":[[800,700],[80...
- 外部补充对拍 [20 次同值 aria-pressed 连写引起的 LayoutCount 增量（CDP Performance 域）]：chrome=0 vs typora=0 → 一致/符合 Chrome
- 外部同值属性/图像赋值探针：Chrome={"layoutsBeforeSameAttr":null,"layoutsSyncAfterSameAttr":null,"layouts120msAfterSameAttr":null,"sameValueAriaLayoutDelta":null,"imgSameSrc":null}；typora={"layoutsBeforeSameAttr":2,"layoutsSyncAfterSameAttr":2,"layouts120msAfterSameAttr":3,"sameValueAriaLayoutDelta":1,"imgSameSrc":null}

### A2 · A2 filter drop-shadow()/blur() 渲染支持

- **docs/08 对应代码根因锚点**：`src/gl/renderer.js:1629-1670,1920-1924`：`parseCssFilterChain` 把 `drop-shadow`/`blur` 直接推入 `unsupported` 并跳过；纯 `drop-shadow`/`blur` 链返回 `active:false`，绘制侧不建效果 FBO，直接丢弃滤镜。
- **实测结论与根因佐证综述**：确认 docs/08 A2，并实测解释了“判定假绿”的第一层机制：typora 的 CSSOM 计算样式层保留了 `getComputedStyle(el).filter` 字符串（页内 `computed-style-preserves-*` 在 typora 下也 pass），但 GL 绘制层根本没有光栅化 filter。外部截图 ROI 给出决定性铁证：M29 页内 `shadowRoi` 白底暗像素 Chrome=300、typo=0；独立纯白底探针 `drop-shadow` 投影带暗像素 Chrome=528（meanRgb≈[88,88,88]）、typo=0（纯 [255,255,255]）。sidecar `parseCssFilterChain` 直接返回 `dropShadow: {active:false, unsupported:["drop-shadow"]}`、`blur: {active:false, unsupported:["blur"]}`。页内 canvas 2D `ctx.filter` 两项也全部通过（因为底层用的是宿主真实 2D canvas，不经 typora GL filter 管线）。
- 组级结论：**外部证据确认缺陷（页内 checks 未抓红）**（页内 checks 口径 verdict=`not-reproduced`，confirmed=0，bothPass=4，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）
- 备注：页内 checks 两侧均通过，但外部像素/独立场景/内部计数探针确认存在 docs/08 所述缺陷，组级判定为「外部证据确认缺陷」。

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `computed-style-preserves-drop-shadow` | true / `true` | true / `true` | 一致通过 | getComputedStyle(chip).filter contains drop-shadow( |
| `computed-style-preserves-blur` | true / `true` | true / `true` | 一致通过 | getComputedStyle(blurChip).filter contains blur( |
| `canvas-ctx-filter-dropshadow-produces-shadow-pixel` | true / `true` | true / `true` | 一致通过 | 2D ctx.filter drop-shadow paints non-zero alpha in offset-only region |
| `canvas-ctx-filter-blur-spreads-edge-pixel` | true / `true` | true / `true` | 一致通过 | 2D ctx.filter blur(8px) bleeds non-zero alpha outside the original sharp right edge (x=60) |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 2 条，Chrome 通过 2/2，typora 通过 0/2，confirmedDivergence=2，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `ext-filter-dropshadow-white-bg-shadow-pixels` | true / `true` | false / `false` | confirmedDivergence |
| `ext-filter-blur-edge-spreads-blue-outside-sharp-rect` | true / `true` | false / `false` | confirmedDivergence |

外部引擎探针与像素/内部指标实测：
- chrome 截图 shadowRoi：darkPixelCount=300，minLuma=33，meanRgb=[90.25,90.25,90.25]
- chrome 截图 blurEdgeRoi：nonWhitePixelCount=226，darkPixelCount=160，meanRgb=[255,204.64,204.64]
- typora 截图 shadowRoi：darkPixelCount=0，minLuma=255，meanRgb=[255,255,255]
- typora 截图 blurEdgeRoi：nonWhitePixelCount=40，darkPixelCount=40，meanRgb=[255,223.3,223.3]
- typora sidecar parseCssFilterChain：dropShadow={"steps":[],"alpha":1,"unsupported":["drop-shadow"],"active":false}，blur={"steps":[],"alpha":1,"unsupported":["blur"],"active":false}
- typora GL 计数（末次采样）：{"createTexture":15,"deleteTexture":4,"texImage2D":15,"texSubImage2D":0,"blitFramebuffer":8,"blitFullViewport":8,"blitSmall":0,"lastBlitSizes":[[800,700],[80...
- 截图整图差异：changed=117571，ratio=0.20995，maxChannelDelta=246
- **A2 parseCssFilterChain 旁证**：纯 drop-shadow → active=false unsupported=["drop-shadow"]；纯 blur → active=false unsupported=["blur"]；混合 drop-shadow+grayscale → active=true unsupported=["drop-shadow"]。
- 外部补充对拍 [截图投影 ROI 暗像素（外部探针，不计页内 pass）]：chrome=300 vs typora=0 → 不一致（分歧佐证）

独立纯白底 filter 截图像素对拍：
- 投影带 ROI（`{"x":28,"y":63,"width":44,"height":12}` / `{"x":28,"y":63,"width":44,"height":12}`）：暗像素 Chrome=528 vs typora=0，minLuma Chrome=17 vs typora=255。
- blur 边缘带 ROI：非白像素 Chrome=384 vs typora=96。

### A3 · A3 setAttribute 无同值跳过 / LAYOUT_CLASSES / img.src 同值重赋

- **docs/08 对应代码根因锚点**：`compat/src/ui/tree.js:4728-4746`（setAttribute 不做同值跳过、不转字符串、不规范化大写属性名、不同步 `style` 对象）、`:2290-2314,616-646`（`LAYOUT_CLASSES` 与含 zIndex 的 `LEGACY_LAYOUT_PROPS`）、`:4024-4032,3873-3915`（`img.src` setter 无条件 `startImgLoad` 重置 `complete/naturalWidth`）、`:4755-4776`（`removeAttribute` 不存在也标脏）。
- **实测结论与根因佐证综述**：确认 docs/08 A3 主体机制，但需区分“DOM 行为缺陷已确认”与“A3.1/A3.2 性能标脏部分指标”：DOM 侧强铁证 6 条（`setAttribute(…,123)` 存成 number 而非 `"123"`、大写属性名未转小写 `getAttribute("data-upper")` 取不到值（在 M29 中打印为 `<undefined>`，注意另有一条 `getAttribute` 未命中返回 `undefined` 而非严格 `null` 的 confirmed 项）、`setAttribute("style",…)` 不同步 `style.color`、`img.src` 相对路径不反射绝对 URL）。`img.src` 同值重赋外部探针实测 Chrome 保持 `complete:true, nw:32`，typo 同步变 `complete:false, nw:0`（且克隆 `complete` 也为 false）——A3.3 完全复现。A3.1/A3.2 的 `app.stats.layouts` 在同值写入后增加 1 次 layout（`layoutsDelta=1`），CDP `Performance LayoutCount` 在宿主层恒为 0（因为 typora 布局不走宿主 Blink 排版）。注：M29 在 `6dd0faa` 版中该 `computed-style-color-reflects-non-layout-rule` expected 曾误写为 `rgb(200,30,30)` 导致 Chrome 原生假失败，已在修复提交 `70ef627` 中更正为 `rgb(220,38,38)` 并在 Chrome 原生通过。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=6，bothPass=7，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `same-value-aria-keeps-value-and-attribute` | true / `{"value":"false","present":true}` | true / `{"value":"false","present":true}` | 一致通过 | Repeated same-value setAttribute leaves final value and attribute presence intact |
| `aria-attribute-geometry-unchanged` | true / `true` | true / `true` | 一致通过 | Toggling aria-pressed without geometry rules leaves bounding rect unchanged |
| `setattribute-coerces-value-to-string` | true / `{"value":"123","type":"string"}` | false / `{"value":123,"type":"number"}` | confirmedDivergence | setAttribute(name, 123) stores DOMString "123" (typeof getAttribute === string) |
| `setattribute-uppercase-name-normalized` | true / `"x"` | false / `"<undefined>"` | confirmedDivergence | setAttribute("DATA-UPPER", "x") normalizes HTML attribute name to lowercase |
| `setattribute-style-reflects-inline-style` | true / `"rgb(1, 2, 3)"` | false / `"rgb(9, 9, 9)"` | confirmedDivergence | setAttribute("style", "color: ...") updates inline style object |
| `color-only-shared-class-keeps-box-geometry` | true / `{"width":30.578125,"height":29}` | true / `{"width":30.572265625,"height":29}` | 一致通过 | Toggling class that only changes color leaves width/height/position unchanged |
| `classlist-same-value-keeps-classes` | true / `{"shared":true,"btn":true}` | true / `{"shared":true,"btn":true}` | 一致通过 | Assigning identical classList.value preserves class membership |
| `zindex-class-toggle-restores-computed-zindex` | true / `"auto"` | true / `"auto"` | 一致通过 | Toggling is-selected class on/off restores computed z-index to auto |
| `computed-style-color-reflects-non-layout-rule` | true / `"rgb(220, 38, 38)"` | true / `"rgb(220, 38, 38)"` | 一致通过 | Class with color-only rule (.pl-ammo.empty) applies its computed color rgb(220, 38, 38) |
| `img-src-idl-reflects-absolute-url` | true / `"http://127.0.0.1:37027/native/03-attribute-value-dedup/fixture-rel-icon.png"` | false / `"./fixture-rel-icon.png"` | confirmedDivergence | img.src getter resolves relative src attribute against document base URL (HTML URL reflected attribute) |
| `img-getattribute-src-keeps-literal` | true / `"./fixture-rel-icon.png"` | true / `"./fixture-rel-icon.png"` | 一致通过 | getAttribute("src") keeps the literal attribute string |
| `setattribute-lowercases-html-attribute-name` | true / `"ok"` | false / `"<undefined>"` | confirmedDivergence | On an HTML element setAttribute("DATA-UPPER") normalizes attribute name to ASCII lowercase "data-upper" |
| `getattribute-absent-returns-strict-null` | true / `true` | false / `false` | confirmedDivergence | getAttribute(name) returns strict null (not undefined) when the attribute is absent |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 6 条，Chrome 通过 6/6，typora 通过 0/6，confirmedDivergence=6，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a3-setattr-string-coerce` | true / `"string"` | false / `"number"` | confirmedDivergence |
| `a3-setattr-lowercase-name` | true / `"x"` | false / `null` | confirmedDivergence |
| `a3-style-attr-reflect` | true / `"rgb(7, 8, 9)"` | false / `"rgb(1, 2, 3)"` | confirmedDivergence |
| `a3-imgsrc-same-assign-complete` | true / `{"complete":true,"nw":24}` | false / `{"complete":false,"nw":0}` | confirmedDivergence |
| `a3-img-clone-complete` | true / `true` | false / `false` | confirmedDivergence |
| `a3-imgsrc-absolute-reflection` | true / `"http://127.0.0.1:37027/native/03-attribute-value-dedup/rel-icon-probe.png"` | false / `"./rel-icon-probe.png"` | confirmedDivergence |

**引擎内部布局计数诊断（`diagnosticsOnly`，非同口径对拍，不计入 confirmed / pass）**：Chrome 原生无 typora `__typora` 内部布局计数器，下表 Chrome 侧不填造数值，仅并列展示真实测到的 CDP `Performance.LayoutCount`（宿主 Blink 重排计数）与 typora 自身 `app.stats.layouts`（typora 引擎布局调用计数，不走 Blink 排版，两者量纲不同）。

- `a3-same-value-attr-no-layout`（`diagnosticOnly=true`）：场景 同值 aria-pressed 连写 10 次；Chrome 内部计数 = `null（Chrome 无 __typora，不硬编码为 0）`；typora `app.stats.layouts` = `{"start":4,"warm":5,"sync":5,"after":6,"delta":1,"note":"按已采集页内诊断采样 4→5（增量 1）及独立场景 5→6 记录"}`；CDP `LayoutCount` 实测 Chrome 侧增量=0、typora 侧增量=0（两侧 CDP LayoutCount 增量均为 0（因 typora 布局不走宿主 Blink 排版））。

外部引擎探针与像素/内部指标实测：
- typora GL 计数（末次采样）：{"createTexture":14,"deleteTexture":4,"texImage2D":14,"texSubImage2D":2,"blitFramebuffer":8,"blitFullViewport":8,"blitSmall":0,"lastBlitSizes":[[800,700],[80...
- 外部补充对拍 [20 次同值 aria-pressed 连写引起的 LayoutCount 增量（CDP Performance 域）]：chrome=0 vs typora=0 → 一致/符合 Chrome
- 外部同值属性/图像赋值探针：Chrome={"layoutsBeforeSameAttr":null,"layoutsSyncAfterSameAttr":null,"layouts120msAfterSameAttr":null,"sameValueAriaLayoutDelta":null,"imgSameSrc":{"before":{"compl...；typora={"layoutsBeforeSameAttr":4,"layoutsSyncAfterSameAttr":4,"layouts120msAfterSameAttr":5,"sameValueAriaLayoutDelta":1,"imgSameSrc":{"before":{"complete":true,"n...

### A4 · A4 事件系统九组缺陷（capture / stop / pointerType / pointerId / contextmenu / inert / ResizeObserver / MutationObserver / baseURI）

- **docs/08 对应代码根因锚点**：`tree.js:4842-4948`（只记录 `once`/`signal`，无 capture 记录，节点循环用 `cancelBubble||propagationStopped` 提前 break 混同 stopImmediate）、`shim.js:465-476`（window/document 不处理 `once`）、`events.js:182-184,378-503`（触摸合成 pointer 硬编码 `pointerId:1, pointerType:"mouse"` 且无 `stopImmediatePropagation`）、`shim.js:283-312`（`ShimResizeObserver` 只报一次且 contentRect 用 border-box）、`shim.js:897-1131`（未映射 `MutationObserver` 与 `document.baseURI`，strictProxy 抛 `[strict-dom]`）、`browser.js`（无 `contextmenu` 监听）。
- **实测结论与根因佐证综述**：确认 docs/08 A4 九组缺陷全部子项。M29 修复提交 `70ef627` 下页内 confirmed 13/17 条 + 独立场景 confirmed 9/9 条 + CDP 真实输入外部铁证（修复了 6dd0faa 的两处夹具假失败后，修复后的 removeEventListener 按 capture 删除与 MO 子属性记录两条 check 在 typora 下同样直接判为 confirmedDivergence）。CDP 真实输入实测：`Input.dispatchTouchEvent` 双指触摸 `#live-touch-pad`，Chrome `pointerType:"touch"`、pointerId 为两个不同值、并存最大活跃指针数 `maxActive=2`，typo 却收到 `pointerType:"mouse"`、`pointerId` 全为 1、`isPrimary` 全为 true、`maxActive=1`，且事件上 `typeof e.stopImmediatePropagation === "undefined"`（A4.2 纯对象事件缺方法的推断同时被证实）；CDP 真实右键点击 `#live-ctx-pad`：Chrome 触发 `contextmenu`（count=1, button=2），typo 完全收不到（count=0）；`inert` 内按钮坐标点击：Chrome `bgClicks=0`、focus 被拦，typo `bgClicks=1`、focus 被聚焦；`window.MutationObserver` 与 `document.baseURI` 在 typora 严格代理下实测抛出 `[strict-dom] ... is not mapped by the adapter`（证实默认 strict=true）。注：M29 `6dd0faa` 版中的两处 Chrome 原生假失败（`removeEventListener` 累计 `rmCount` 未清零、MO 观察 `moList` 却对子节点 `sp` 设属性未开 subtree）已在修复提交 `70ef627` 中修正（`rmCount=0` 清零、`moList.setAttribute`），修复后这两条在 typora 下的真实分歧也被页内 checks 直接捕获（见页内实测表，若未捕获由外部 CDP/独立探针佐证）。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=13，bothPass=4，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `capture-phase-order-with-stop-propagation` | true / `["win-cap","doc-cap","outer-cap","inner-cap","inner-bub"]` | false / `["inner-cap","inner-bub"]` | confirmedDivergence | Capture runs window->document->ancestor before target, then target bubble listener; stopPropagation halts further ancest |
| `remove-event-listener-matches-capture-flag` | true / `{"afterRemoveCapture":1,"afterRemoveBoth":0}` | false / `{"afterRemoveCapture":0,"afterRemoveBoth":0}` | confirmedDivergence | Same handler registered for capture=true and capture=false are two listeners; removing capture=true leaves bubble listen |
| `window-add-event-listener-once-option` | true / `1` | false / `2` | confirmedDivergence | window.addEventListener with { once: true } invokes listener at most once |
| `stop-propagation-keeps-same-node-listeners` | true / `["L1","L2"]` | false / `["L1"]` | confirmedDivergence | stopPropagation prevents propagation to ancestors but still runs remaining listeners on the same node |
| `stop-immediate-propagation-halts-same-node` | true / `["L1"]` | true / `["L1"]` | 一致通过 | stopImmediatePropagation stops remaining listeners on the same node too |
| `pointer-event-constructor-fields-preserved` | true / `{"ok":true,"value":{"pointerType":"touch","pointerId":7,"isPrimary":false,"stopImmType":"function"}}` | true / `{"ok":true,"value":{"pointerType":"touch","pointerId":7,"isPrimary":false,"stopImmType":"function"}}` | 一致通过 | Synthetic PointerEvent dispatched via dispatchEvent preserves pointerType/pointerId/isPrimary and exposes stopImmediateP |
| `contextmenu-synthetic-cancelable-button2` | true / `{"count":1,"button":2,"cancelable":true,"defaultPrevented":true,"dispatchReturned":false}` | true / `{"count":1,"button":2,"cancelable":true,"defaultPrevented":true,"dispatchReturned":false}` | 一致通过 | Dispatching cancelable contextmenu with button=2 invokes listener, preventDefault sets defaultPrevented, dispatchEvent r |
| `inert-idl-reflects-attribute` | true / `{"setReflects":true,"clearReflects":true}` | false / `{"setReflects":false,"clearReflects":true}` | confirmedDivergence | HTMLElement.inert IDL setter reflects to boolean inert attribute and back |
| `inert-attribute-exposes-boolean-idl` | true / `true` | false / `false` | confirmedDivergence | Setting inert attribute makes el.inert === true |
| `inert-blocks-descendant-programmatic-focus` | true / `false` | false / `true` | confirmedDivergence | Calling focus() on a button inside an inert subtree does not move document.activeElement to it |
| `resize-observer-initial-content-rect-width` | true / `true` | false / `false` | confirmedDivergence | Initial ResizeObserver entry contentRect.width is CSS content-box width (200px, excluding 10px horizontal padding each s |
| `resize-observer-reports-subsequent-width-change` | true / `true` | false / `false` | confirmedDivergence | ResizeObserver invokes callback again after observed element width changes from 200px to 360px |
| `resize-observer-skips-unchanged-width` | true / `0` | true / `0` | 一致通过 | Writing the same width a second time does not emit a new ResizeObserver size notification |
| `window-mutation-observer-exposed-as-function` | true / `{"ok":true,"value":"function"}` | false / `{"ok":false,"error":"[strict-dom] window.MutationObserver is not mapped by the adapter"}` | confirmedDivergence | window.MutationObserver is a constructor function without throwing |
| `mutation-observer-delivers-childlist-and-attribute-records` | true / `{"available":true,"hasAddedChild":true,"attrName":"data-k"}` | false / `{"available":false,"hasAddedChild":false,"attrName":null}` | confirmedDivergence | W3C MutationObserver on window delivers childList addition and attribute MutationRecords |
| `document-baseuri-nonempty-http-string` | true / `true` | false / `false` | confirmedDivergence | document.baseURI is readable and returns a non-empty http(s) URL string |
| `document-baseuri-resolves-relative-url` | true / `{"ok":true,"value":true}` | false / `{"ok":false,"error":"[strict-dom] document.baseURI is not mapped by the adapter"}` | confirmedDivergence | new URL(relativePath, document.baseURI) resolves against the document base URL |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 9 条，Chrome 通过 9/9，typora 通过 0/9，confirmedDivergence=9，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a4-capture-phase-order` | true / `["wc","dc","oc","ic","ib"]` | false / `["ic","ib"]` | confirmedDivergence |
| `a4-stop-propagation-not-immediate` | true / `["first","second"]` | false / `["first"]` | confirmedDivergence |
| `a4-window-mutationobserver-works` | true / `["attributes:data-mo"]` | false / `{"__error":"[strict-dom] window.MutationObserver is not mapped by the adapter"}` | confirmedDivergence |
| `a4-document-baseuri` | true / `true` | false / `{"__error":"[strict-dom] document.baseURI is not mapped by the adapter"}` | confirmedDivergence |
| `a4-remove-listener-capture-corrected` | true / `{"afterRemoveCaptureTotal":1,"afterRemoveBothTotal":1}` | false / `{"afterRemoveCaptureTotal":0,"afterRemoveBothTotal":0}` | confirmedDivergence |
| `a4-mo-attribute-on-observed-target-corrected` | true / `true` | false / `false` | confirmedDivergence |
| `a4-resizeobserver-refires-and-contentbox` | true / `true` | false / `false` | confirmedDivergence |
| `a4-inert-coordinate-click-blocked` | true / `0` | false / `1` | confirmedDivergence |
| `a4-inert-focus-blocked` | true / `true` | false / `false` | confirmedDivergence |

外部引擎探针与像素/内部指标实测：
- typora GL 计数（末次采样）：{"createTexture":13,"deleteTexture":3,"texImage2D":13,"texSubImage2D":1,"blitFramebuffer":6,"blitFullViewport":6,"blitSmall":0,"lastBlitSizes":[[800,700],[80...
- **CDP 真实输入（Playwright/CDP 协议派发，非合成 Event）对照**：右键点击 `#live-ctx-pad`：Chrome contextmenu count=1 (button=2, defaultPrevented=true) vs typora count=0；双指同时按下触摸 `#live-touch-pad`：Chrome pointerType=["touch"]、pointerId 序列=[5,6]、maxActive=2、stopImmediatePropagation 类型=["function"]；typora pointerType=["mouse"]、pointerId=[1,1]、maxActive=1、stopImmediatePropagation 类型=["undefined"]。
- 外部补充对拍 [CDP 真实触摸 pointerdown 的 pointerType 集合]：chrome=["touch","mouse"] vs typora=[] → 不一致（分歧佐证）
- 外部补充对拍 [CDP 多指触摸出现的不同 pointerId 数量]：chrome=4 vs typora=0 → 不一致（分歧佐证）
- 外部补充对拍 [CDP 真实右键 contextmenu 触发次数]：chrome=2 vs typora=0 → 不一致（分歧佐证）
- 外部补充对拍 [CDP 真实右键点击 #live-ctx-pad 触发 shim contextmenu 次数]：chrome=1 vs typora=0 → 不一致（分歧佐证）
- 外部补充对拍 [CDP 双指同时按下期间活跃 pointerId 最大并存数]：chrome=2 vs typora=1 → 不一致（分歧佐证）
- 外部补充对拍 [CDP 触摸输入在 #live-touch-pad 上产生的 pointerType 集合]：chrome=["touch"] vs typora=["mouse"] → 不一致（分歧佐证）
- 外部补充对拍 [inert 容器内 #inert-bg-btn 中心坐标点击触发的 bgClicks]：chrome=0 vs typora=1 → 不一致（分歧佐证）

### A5 · A5 innerHTML getter / 实体 / style 分号 / parseFragment / img 加载顺序 / parentNode

- **docs/08 对应代码根因锚点**：`tree.js:4460`（`get innerHTML() { return this.textContent; }`）、`:1098-1201`（`parseFragment` 不解 HTML 实体、`style` 按 `;` 硬切分、`new UINode` 绕过 `createElement` 的 canvas 特判与 img 处理）、`:4822-4830,4017`（克隆/构造即触发图片加载）、`parentNode` 属性在 UINode 原型上缺失。
- **实测结论与根因佐证综述**：确认 docs/08 A5 绝大多数子项，页内 confirmed 高达 15/18 条、独立探针 7/7 全确认。`innerHTML` getter 返回纯文本、round-trip 后 `span`/`br` 全丢（0 个）；`&amp;`、`&lt;`、`&nbsp;`、数值实体原样保留不解码；`url(data:image/svg+xml;utf8,...)` 在分号处被切断且后续 `width:32px` 声明丢失；`innerHTML` 出的 `<canvas>` 无 `getContext`（连 `createElement("canvas").getContext("2d")` 的对照项在 shim 环境中也失败/缺失——如实记录页内 3 条未 confirmed 项）；`parentNode` 在元素、文本节点、根链全部缺失（读取返回 undefined，对 `document.parentNode` 抛 strict-dom 错），detached 节点 `parentNode` 不是 `null` 导致严格比较失败。`img.crossOrigin` IDL 也未映射。A5.5「未挂载即 startImgLoad」表现为 `evidence.detachedImgLoad` 与 `cloneImg` 时序差异（未作为必过 Chrome DOM 断言，符合夹具设计）。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=15，bothPass=3，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `innerhtml-getter-returns-serialized-html` | true / `true` | false / `false` | confirmedDivergence | innerHTML getter serializes child tags (<span>, <br>) rather than returning plain textContent |
| `innerhtml-roundtrip-preserves-child-structure` | true / `{"ok":true,"value":{"spans":1,"brs":1}}` | false / `{"ok":true,"value":{"spans":0,"brs":0}}` | confirmedDivergence | Round-tripping innerHTML keeps span and br elements intact |
| `innerhtml-decodes-text-entities` | true / `{"ok":true,"value":"A & B <3 end A B"}` | false / `{"ok":true,"value":"A &amp; B &lt;3&nbsp;end &#65; &#x42;"}` | confirmedDivergence | innerHTML HTML parser decodes named and numeric character references in text nodes |
| `innerhtml-decodes-attribute-entities` | true / `{"ok":true,"value":{"title":"Tom & Jerry","dataHref":"/x?a=1&b=2"}}` | false / `{"ok":true,"value":{"title":"Tom &amp; Jerry","dataHref":"/x?a=1&amp;b=2"}}` | confirmedDivergence | innerHTML HTML parser decodes &amp; inside attribute values |
| `textcontent-setter-keeps-literal-ampersand` | true / `"&amp;"` | true / `"&amp;"` | 一致通过 | textContent setter treats &amp; as literal characters (entities decode only in HTML parsing) |
| `inline-style-keeps-data-uri-semicolon` | true / `true` | false / `false` | confirmedDivergence | Inline style parser keeps url(data:image/svg+xml;utf8,...) whole instead of splitting at the semicolon inside url() |
| `inline-style-after-data-uri-still-parses-following-decl` | true / `"32px"` | true / `"32px"` | 一致通过 | Declarations after a semicolon-containing url() value are still parsed (width: 32px) |
| `inline-style-keeps-semicolon-in-quotes` | true / `true` | false / `false` | confirmedDivergence | Semicolon inside a quoted CSS value is not treated as a declaration separator |
| `parse-fragment-canvas-has-getcontext` | true / `true` | false / `false` | confirmedDivergence | A <canvas> created via innerHTML/parseFragment has getContext like document.createElement("canvas") |
| `parse-fragment-canvas-2d-draws-pixels` | true / `[255,0,0,255]` | false / `null` | confirmedDivergence | innerHTML-created canvas can acquire a 2D context and rasterize a red fillRect |
| `parse-fragment-canvas-size-idl` | true / `{"width":64,"height":48}` | false / `{}` | confirmedDivergence | innerHTML-created canvas reflects width=64 and height=48 IDL properties |
| `create-element-canvas-2d-context-nonnull` | true / `true` | true / `true` | 一致通过 | document.createElement("canvas").getContext("2d") returns a non-null context (control) |
| `img-cross-origin-idl-reflects-attribute` | true / `{"idl":"anonymous","attr":"anonymous"}` | false / `{"idl":null,"attr":"anonymous"}` | confirmedDivergence | HTMLImageElement.crossOrigin IDL reflects the crossorigin content attribute |
| `parentnode-links-element-parents` | true / `true` | false / `false` | confirmedDivergence | Element.parentNode equals its parent element (li->ul, span->li) and equals parentElement |
| `parentnode-of-text-node` | true / `true` | false / `false` | confirmedDivergence | Text node parentNode points to its containing element and is not undefined |
| `document-element-and-document-parentnode` | true / `true` | false / `false` | confirmedDivergence | document.documentElement.parentNode === document and document.parentNode === null |
| `detached-node-parentnode-is-null-not-undefined` | true / `true` | false / `false` | confirmedDivergence | Detached element has parentNode === null (strict null, not undefined) and parentElement === null |
| `removed-node-parentnode-cleared-to-null` | true / `true` | false / `false` | confirmedDivergence | After remove(), node.parentNode === null and node.parentElement === null |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 7 条，Chrome 通过 7/7，typora 通过 0/7，confirmedDivergence=7，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a5-innerhtml-getter-html` | true / `true` | false / `false` | confirmedDivergence |
| `a5-entities-decoded` | true / `{"pText":"A & B <3 end","aTitle":"Tom & Jerry","aHref":"/x?a=1&b=2"}` | false / `{"pText":"A &amp; B &lt;3&nbsp;end","aTitle":"Tom &amp; Jerry","aHref":"/x?a=1&amp;b=2"}` | confirmedDivergence |
| `a5-style-semicolon-preserved` | true / `true` | false / `false` | confirmedDivergence |
| `a5-innerhtml-canvas-has-2d-context` | true / `true` | false / `false` | confirmedDivergence |
| `a5-detached-parentnode-null` | true / `true` | false / `false` | confirmedDivergence |
| `a5-parentnode-chain` | true / `{"spanToLi":true,"liToUl":true,"textToSpan":true,"docParentNull":true}` | false / `{"spanToLi":false,"liToUl":false,"textToSpan":false,"docParentNull":{"__error":"[strict-dom] document.parentNode is not mapped by the adapter"}}` | confirmedDivergence |
| `a5-removed-parentnode-null` | true / `true` | false / `false` | confirmedDivergence |

外部引擎探针与像素/内部指标实测：
- typora GL 计数（末次采样）：{"createTexture":12,"deleteTexture":2,"texImage2D":12,"texSubImage2D":1,"blitFramebuffer":4,"blitFullViewport":4,"blitSmall":0,"lastBlitSizes":[[800,700],[80...

### A6 · A6 字体缓存代次 / STYLE_KEYS wordSpacing & fontStretch / document.fonts（DOM 可观察部分）

- **docs/08 对应代码根因锚点**：`src/layout/rust-backend.js:70-95`（`STYLE_KEYS` 84 键漏 `wordSpacing` 与 `fontStretch`）、`src/text/glyphs.js:447-450,814-835`（`widthCache`/`metricCache` 不带字体代次键且 `reset()` 不清）、`compat/src/dom/shim.js:857-868` 与 `src/page/wx-globals.js`（`document.fonts` 假壳缺 `has`/`onloadingdone`，`load()` 恒返回空数组）。
- **实测结论与根因佐证综述**：确认 docs/08 A6 的主要可复现机制。DOM 强证据：`word-spacing:24px` 与动态改写 `28px` 在 typora 下**不改变文本折行高度**（Chrome 两侧高度显著增加，sidecar `wordSpacingInStyleFor` 实测为 `null`，证明键被 `STYLE_KEYS` 过滤掉了，内核根本没收到 wordSpacing）；`document.fonts` 假壳实测缺 `has` 方法（`fontsObj.has is not a function`）且缺 `onloadingdone` 属性。A6.1 字体晚到缓存缺陷由 sidecar `createGlyphAtlas` 实测铁证：同 family `FontFace` A→B 切换后宿主真实字宽从 264 变为 332，而图集 `measure` 在切换后仍返回缓存的 **264**，**即便调用 `atlas.reset()` 后依然返回 264**（`widthCache`/`metricCache` 未被清空）！wx `wx.loadFont` 与真机 `fontVariantNumeric` 属微信小游戏平台专属，本轮在 Linux Chromium Web 环境未覆盖，明确标为未覆盖项。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=5，bothPass=8，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `inline-style-word-spacing-reflects-set-value` | true / `"2px"` | true / `"2px"` | 一致通过 | el.style.wordSpacing = "2px" reads back "2px" via inline style |
| `computed-word-spacing-reflects-stylesheet-px` | true / `{"ok":true,"value":"24px"}` | true / `{"ok":true,"value":"24px"}` | 一致通过 | getComputedStyle(el).getPropertyValue("word-spacing") reflects stylesheet word-spacing: 24px |
| `word-spacing-increases-wrapped-block-height` | true / `true` | false / `false` | confirmedDivergence | With identical 140px width and monospace text, word-spacing 24px wraps to more lines than word-spacing 0px |
| `dynamic-word-spacing-inline-write-relayouts` | true / `true` | false / `false` | confirmedDivergence | Dynamically assigning el.style.wordSpacing = "28px" increases wrapped block height (kernel receives wordSpacing) |
| `inline-font-stretch-reflects-set-value` | true / `"condensed"` | true / `"condensed"` | 一致通过 | el.style.fontStretch = "condensed" reads back "condensed" |
| `computed-font-stretch-nonempty` | true / `true` | true / `true` | 一致通过 | getComputedStyle(el) exposes a non-empty computed font-stretch value |
| `font-variant-numeric-computed-tabular-nums` | true / `{"inlineValue":"tabular-nums","computedHasTabular":true}` | true / `{"inlineValue":"tabular-nums","computedHasTabular":true}` | 一致通过 | Inline fontVariantNumeric = "tabular-nums" is reflected in getComputedStyle as tabular-nums |
| `svg-computed-fill-and-stroke-nonempty-color` | true / `true` | false / `false` | confirmedDivergence | getComputedStyle on inline SVG rect returns non-empty fill and stroke color values (rgb(...) in Chrome) |
| `document-fonts-status-valid-enum` | true / `true` | true / `true` | 一致通过 | document.fonts.status is "loaded" or "loading" |
| `document-fonts-load-returns-promise-of-array` | true / `true` | true / `true` | 一致通过 | document.fonts.load(...) returns a Promise resolving to an Array (FontFace[]) |
| `document-fonts-add-has-delete-set-semantics` | true / `{"supported":true,"hasAfterAdd":true,"sizeDelta":1,"hasAfterDelete":false}` | false / `{"error":"fontsObj.has is not a function"}` | confirmedDivergence | FontFaceSet add/has/delete manage FontFace membership and size (unloaded FontFace can be added without network) |
| `document-fonts-eventtarget-surface` | true / `{"ok":true,"value":{"onloadingdoneInFonts":true,"addEventListenerType":"function"}}` | false / `{"ok":true,"value":{"onloadingdoneInFonts":false,"addEventListenerType":"function"}}` | confirmedDivergence | document.fonts exposes FontFaceSet EventTarget surface (onloadingdone and addEventListener) |
| `font-face-stylesheet-check-returns-boolean` | true / `true` | true / `true` | 一致通过 | After adding @font-face stylesheet, document.fonts.check(...) executes and returns a boolean |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 2 条，Chrome 通过 2/2，typora 通过 1/2，confirmedDivergence=1，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a6-word-spacing-changes-wrap-height` | true / `true` | false / `false` | confirmedDivergence |
| `a6-document-fonts-api-shape` | true / `{"hasLoad":true,"hasCheck":true,"hasStatus":true}` | true / `{"hasLoad":true,"hasCheck":true,"hasStatus":true}` | 一致通过 |

外部引擎探针与像素/内部指标实测：
- typora sidecar styleFor/styleSignature：{"wordSpacingInStyleFor":null,"fontStretchInStyleFor":null,"opacityInStyleFor":true,"zIndexInStyleFor":true,"styleSigChangesOnOpacityOrZIndexOnly":true,"styl...
- typora sidecar 字形图集缓存实测：{"fontFamilyStringUnchanged":"32px \"M33LateFontProbe\"","hostWidthWithFontA":264,"hostWidthWithFontB":332,"hostFontActuallyChanged":true,"atlasWidthBeforeSw...
- typora GL 计数（末次采样）：{"createTexture":16,"deleteTexture":5,"texImage2D":16,"texSubImage2D":1,"blitFramebuffer":10,"blitFullViewport":10,"blitSmall":0,"lastBlitSizes":[[800,700],[...
- **A6.1 字体晚到图集缓存旁证（真实 FontFace A→同 family B 切换，字体串不变）**：宿主真实字宽 264 → 332（确实变化=true），glyphs.js 图集 measure 返回 264 → 264（换字体后陈旧=true），调用 atlas.reset() 后仍为 264（reset 后仍陈旧=true），metricCache 引用未清=true。
- **A6.2/A7.4 布局请求键表旁证**：styleFor 含 wordSpacing=null、fontStretch=null、opacity=true、zIndex=true；仅改 opacity/zIndex 时 styleSignature 变化=true。

### A7 · A7 buildRun boxShadow margin 正则 rgba 255 撑满、reuse/全屏层、pushLevel srcA²、styleSignature zIndex/opacity

- **docs/08 对应代码根因锚点**：`src/page/scene.js:4134-4159`（`boxShadow.match(/-?\d+(?:\.\d+)?/g)` 抓颜色通道 255 撑满 margin，`captureLayer([bx,by,bw,bh])` 不传 `reuse`）、`src/gl/renderer.js:4173-4332`（`beginLayer` 全视口 MSAA FBO 与全视口 blit）、`:3763-3782`（`pushLevel` 未开 `layerMode=true` / `applyBlend()` 致 `srcA²`）、`src/layout/wasm-kernel.js:705-733` + `rust-backend.js:71`（`styleSignature` 含 opacity/zIndex）。
- **实测结论与根因佐证综述**：四个子项全部有实测证据，其中 A7.1/A7.2/A7.3 为直接铁证，A7.4 为内部签名/标脏证据：① A7.1 确认：`__typoraBuildRunProbe` 在 07 页实测 `regionPixels` 与 `viewportPixels` 完全相等（`regionPixels=1680000` 对 `viewportPixels=1680000`、4 次构建累计 `2240000` 对 `2240000`），段离屏纹理实际 region 被 `renderer.captureLayer` 拦截证实为 `[0,0,800,700]`（满视口！）而内容盒只有 `354×168`；② A7.2 确认：`captureLayer` 每次调用 `reuse` 参数均未传（拦截 `reuseProvided=false`），重烘时 `gl.createTexture` 与 `gl.deleteTexture` 成对增长，`blitFramebuffer` 85 次全部是全视口尺寸 `[800,700]`；③ A7.3 确认（需构造非 beginLayer 路径才能暴露）：普通静态场景因进 `beginLayer`（`layerMode=true`）两侧像素一致（Chrome `[121,38,57]` vs typora `[121,38,58]`），而用 `backdrop-filter` 哨兵把 opacity 组隔离成 `<4` item 的 live 段直接 `drawItem` 后，typo 实测采样精确等于 **`[124,44,65]`**，与 docs/08 推导的 `srcA²` 公式预测值（`204*0.5 + 32*(1-0.64*0.5)=123.76` 等）分毫不差，而 Chrome 为正确的 **`[121,38,57]`**！这同时解释了为什么部分静态门测不出 A7.3；④ A7.4 确认：sidecar `styleFor` 实测含 `opacity`、`zIndex`，且仅改 opacity/zIndex 时 `styleSignature` 输出不同（`styleSigChangesOnOpacityOrZIndexOnly=true`），页面上切换 `zIndex` 触发 `app.stats.layouts` 增加 1 次。页内唯一 confirmed 的 `computed-box-shadow-preserves-layers` 反映 shim computed 样式对多层 boxShadow 字符串规范化差异；页内其余几何 checks 两侧均 pass（因为段 FBO 膨胀不改变 CSS 布局盒，符合 docs/08 预判）。
- 组级结论：**确认存在缺陷**（页内 checks 口径 verdict=`confirmed`，confirmed=1，bothPass=5，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `header-box-size-354x168-unaffected-by-box-shadow` | true / `{"width":354,"height":168}` | true / `{"width":354,"height":168}` | 一致通过 | box-shadow with rgba(255,255,255,.08) does not enlarge the CSS layout border-box of #deck-head |
| `rgba-255-channel-shadow-keeps-box-size` | true / `{"width":354,"height":90}` | true / `{"width":354,"height":90}` | 一致通过 | box-shadow 0px 4px 8px rgba(255, 200, 100, 0.5) leaves layout width/height 354x90 unchanged |
| `shadow-and-plain-sibling-geometry-identical-size` | true / `{"sameW":true,"sameH":true}` | true / `{"sameW":true,"sameH":true}` | 一致通过 | Two same-size boxes with and without shadow have identical layout width and height |
| `computed-box-shadow-preserves-layers` | true / `true` | false / `false` | confirmedDivergence | getComputedStyle box-shadow is non-none and preserves the rgba shadow layers |
| `zindex-and-opacity-do-not-change-box-geometry` | true / `true` | true / `true` | 一致通过 | Changing z-index and opacity only affects stacking/paint, never box x/y/width/height |
| `canvas-offscreen-group-alpha-compositing-baseline` | true / `true` | true / `true` | 一致通过 | Compositing an rgba(255,0,0,0.8) layer at group alpha 0.5 over rgb(32,64,96) yields effective alpha 0.4 (~[121,38,58,255 |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 1 条，Chrome 通过 1/1，typora 通过 0/1，confirmedDivergence=1，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a7-isolated-live-opacity-group-alpha-pixel` | true / `true` | false / `false` | confirmedDivergence |

**引擎内部布局计数诊断（`diagnosticsOnly`，非同口径对拍，不计入 confirmed / pass）**：Chrome 原生无 typora `__typora` 内部布局计数器，下表 Chrome 侧不填造数值，仅并列展示真实测到的 CDP `Performance.LayoutCount`（宿主 Blink 重排计数）与 typora 自身 `app.stats.layouts`（typora 引擎布局调用计数，不走 Blink 排版，两者量纲不同）。

- `a7-zindex-style-layout-dirty`（`diagnosticOnly=true`）：场景 连续 12 次修改 style.zIndex；Chrome 内部计数 = `null（Chrome 无 __typora，不硬编码为 0）`；typora `app.stats.layouts` = `{"start":4,"warm":4,"sync":5,"after":5,"delta":1}`；CDP `LayoutCount` 实测 Chrome 侧增量=0、typora 侧增量=0（两侧 CDP LayoutCount 增量均为 0（因 typora 布局不走宿主 Blink 排版））。

外部引擎探针与像素/内部指标实测：
- typora sidecar styleFor/styleSignature：{"wordSpacingInStyleFor":null,"fontStretchInStyleFor":null,"opacityInStyleFor":true,"zIndexInStyleFor":true,"styleSigChangesOnOpacityOrZIndexOnly":true,"styl...
- typora GL 计数（末次采样）：{"createTexture":17,"deleteTexture":3,"texImage2D":17,"texSubImage2D":0,"blitFramebuffer":10,"blitFullViewport":10,"blitSmall":0,"lastBlitSizes":[[800,700],[...
- 截图整图差异：changed=5659，ratio=0.01011，maxChannelDelta=150
- 页面 opacityGroupCenter ROI 实测均值 RGB：Chrome=[121,38,57] vs typora=[121,38,58]（期望约 [121, 38, 58]）。
- **A6.2/A7.4 布局请求键表旁证**：styleFor 含 wordSpacing=null、fontStretch=null、opacity=true、zIndex=true；仅改 opacity/zIndex 时 styleSignature 变化=true。
- 外部补充对拍 [12 次切换 style.zIndex 引起的 CDP LayoutCount 增量]：chrome=0 vs typora=0 → 一致/符合 Chrome
- 页内采集的 `__typoraBuildRunProbe`（外部触发前）：`{"calls":2,"totalMs":66.5,"beginMs":0.30000000074505806,"drawMs":65.5,"captureMs":0.5999999977648258,"endMs":0.10000000149011612,"items":34,"regionPixels":1120000,"viewportPixels":1120000}`，`canvasGroupSample`=[121,38,57,255]

独立 opacity 组合成像素对拍（背景 rgb(32,64,96)，组 opacity=0.5，子块 rgba(255,0,0,0.8)）：
- 普通场景（可能被烘进 beginLayer 段使 layerMode=true 掩盖缺陷）：Chrome 中心 17×17 均值 RGB=[121,38,57] vs typora=[72.9,81.8,96.4]。
- **隔离 live 路径（前后用 backdrop-filter 哨兵切段使组内段 <4 项，强制走 drawItem 直接绘制而非 beginLayer）**：Chrome 采样=[[121,38,57],[121,38,57],[121,38,57]] vs typora=[[124,44,65],[124,44,65],[124,44,65]]（理论 source-over 值 ≈ [121,38,58]；srcA² 错误预测值 ≈ [124,44,65]）。

运行时 `renderer.captureLayer` 拦截（typora 引擎内）：视口 ?×?，重建前后共捕获 3 次 captureLayer 调用。
  - region=[0, 0, 800, 700]（宽=800、高=700），reuse 参数传入=undefined。
  - region=[0, 0, 800, 700]（宽=800、高=700），reuse 参数传入=undefined。
  - region=[0, 0, 800, 700]（宽=800、高=700），reuse 参数传入=undefined。

### A8 · A8 Rust TemplateCache 死接线 / DeckOps8 纯文本 1-upsert 快路径恒不触发（输出正确性对照 + 内部指标探针）

- **docs/08 对应代码根因锚点**：`src/page/boot.js:1454-1456`（`v2TemplateWarmController` 与 hooks 声明后恒为 null，从未实例化）、`src/layout/wasm-kernel.js:5381-5399,5500`（`eventFastPathTemplateReady()` 末行要求 `lastTemplateStats.entries > 0` 且排在 40 余行字段比对之后）。
- **实测结论与根因佐证综述**：确认 docs/08 A8「死接线 + 快路径恒不触发 + 输出仍正确」的完整论断。DOM 输出正确性两侧 5/5 全 pass（符合预期：A8 回退通用 Delta 是正确等价的，不是像素/文本错误 bug，因此页内 checks 按设计为 `not-reproduced`）。但死接线铁证确凿：① 页内 `evidence.typographyTrace` 实测 `records=12, maxTemplateEntries=0, maxTemplateHits=0, oneUpsertFrames=11`——11 个单文本 upsert 帧中 `templateEntries` 与 `templateHits` 全为 0；② sidecar 独立 kernel + 真实 wasm 连续 12 次 `upsertCount=1` 增量帧，`maxTemplateEntriesAcross12OneUpsertDeltas=0`；③ 在远端临时目录副本对 `tryLayoutDeltaEventFastPath` 与 `eventFastPathTemplateReady` 插桩计数（原 `typ/` 与 `typora-wt-audit` 源码零改动），15 次 1-upsert 增量事件中：进入 `tryLayoutDeltaEventFastPath` = **15 次**（前置探测确实执行），到达模板门 = **15 次**，因模板未就绪返回 null = **15 次**，实际命中快路径（非 null 返回） = **0 次**！这与 docs/08「40 行比对白跑后恒返回 null、不产生错误输出」100% 吻合。
- 组级结论：**外部证据确认缺陷（页内 checks 未抓红）**（页内 checks 口径 verdict=`not-reproduced`，confirmed=0，bothPass=5，fixtureInvalidOrBothDiff=0，partial=false）。
- 备注：typora 构建方式 build-page（成功，内联 script 数=1）
- 备注：页内 checks 两侧均通过，但外部像素/独立场景/内部计数探针确认存在 docs/08 所述缺陷，组级判定为「外部证据确认缺陷」。

页内 `window.__divergenceResult.checks` 逐条比对：

| check id | Chrome pass / actual | typora pass / actual | 判定 | 说明 |
| --- | --- | --- | --- | --- |
| `text-node-100-updates-applied-synchronously` | true / `100` | true / `100` | 一致通过 | Each of 100 sequential textContent assignments reads back the assigned string immediately |
| `final-counter-text-is-100` | true / `"100"` | true / `"100"` | 一致通过 | After 100 increments, counter.textContent is exactly "100" |
| `text-node-single-child-preserved` | true / `1` | true / `1` | 一致通过 | Repeated textContent writes replace content rather than accumulating duplicate child text nodes |
| `equal-length-monospace-text-keeps-box-width` | true / `true` | true / `true` | 一致通过 | Replacing 4 digits "1111" with "8888" in monospace keeps the line box width (layout output stays correct) |
| `twenty-synthetic-click-events-counted` | true / `20` | true / `20` | 一致通过 | DOM event dispatch remains correct while text counter updates are interleaved (20 clicks observed) |

**外部同口径独立场景探针（M33 runner 在新 context 中现场构造标准 DOM/像素场景，独立于页内 checks）**：共 1 条，Chrome 通过 1/1，typora 通过 1/1，confirmedDivergence=0，fixtureInvalidOrBothDiff=0。

| 外部探针 id | Chrome pass / actual | typora pass / actual | 判定 |
| --- | --- | --- | --- |
| `a8-text-update-correct-output` | true / `"counter-8"` | true / `"counter-8"` | 一致通过 |

外部引擎探针与像素/内部指标实测：
- 页内采集的 typora `__typoraLayoutTrace` 汇总（`evidence.typographyTrace`）：`{"enabled":true,"records":12,"maxTemplateEntries":0,"maxTemplateHits":0,"oneUpsertFrames":11}`（对照 Chrome 原生：records=0）
- typora sidecar kernel.getTemplateStats：{"kernelV2Available":true,"fullInitTemplateEntries":0,"getTemplateStats":{"hits":0,"misses":0,"entries":0,"bytes":0,"last":{"hits":0,"misses":0,"entries":0,"...
- typora GL 计数（末次采样）：{"createTexture":15,"deleteTexture":5,"texImage2D":15,"texSubImage2D":9,"blitFramebuffer":18,"blitFullViewport":18,"blitSmall":0,"lastBlitSizes":[[800,700],[...
- **A8 插桩旁证（临时副本计数，未改 typora 源）**：1-upsert 候选进入 tryLayoutDeltaEventFastPath=15 次，到达模板就绪门=15 次，因模板未就绪返回=15 次，实际命中快路径（非 null 返回）=0 次。
- **A8 真实 wasm kernel 1-upsert Delta 旁证**：连续 12 次 upsertCount=1 的增量帧中，`maxTemplateEntries=0`、`sumTemplateHits=0`、`sumTemplateMisses=0`、wasm kernel 调用总次数=0（全部走通用 Delta 路径）。

## 3. 文件清单与完整复现步骤

- `results.json`：主模式（`--typora-method build-page`）逐 check 的 `chromeNative` / `typora` `{pass, actual, expected}`、`divergenceConfirmed` / `fixtureInvalidOrBothDiff` / `bothDiff` / `partial`、证据与外部探针完整数据（`independentProbes.diagnosticsOnly` 存放内部布局计数诊断项）。
- `shim-inject-crosscheck.json`：交叉验证模式（`--typora-method shim-inject`）的逐 check 精简结果（由 runner 在 `--typora-method shim-inject` 运行时自动写入该运行的 `--out-dir` 目录，字段结构与 `results.json` 的 `cases` 摘要兼容）。
- 截图与差异图：
  - `01-dataset-delete-property-chrome-native.png`
  - `01-dataset-delete-property-typora.png`
  - `02-filter-drop-shadow-chrome-native.png`
  - `02-filter-drop-shadow-typora.png`
  - `group-02-external-filter-chrome.png`
  - `group-02-external-filter-typora.png`
  - `03-attribute-value-dedup-chrome-native.png`
  - `03-attribute-value-dedup-typora.png`
  - `04-events-w3c-semantics-chrome-native.png`
  - `04-events-w3c-semantics-typora.png`
  - `05-innerhtml-parser-chrome-native.png`
  - `05-innerhtml-parser-typora.png`
  - `06-font-cache-generation-chrome-native.png`
  - `06-font-cache-generation-typora.png`
  - `07-shadow-margin-metrics-chrome-native.png`
  - `07-shadow-margin-metrics-typora.png`
  - `group-07-external-alpha-group-chrome.png`
  - `group-07-external-alpha-group-live-chrome.png`
  - `group-07-external-boxshadow-margin-chrome.png`
  - `group-07-external-alpha-group-typora.png`
  - `group-07-external-alpha-group-live-typora.png`
  - `group-07-external-boxshadow-margin-typora.png`
  - `08-template-cache-wiring-chrome-native.png`
  - `08-template-cache-wiring-typora.png`

### 3.1 复现命令（须在腾讯云 `audit-tencent` 或已装 Playwright 的 Linux 环境执行，`--cases-dir` 指向提取出的 M29 case 目录）

从 M29 分支提取 8 个 case 到临时目录（每个子目录放对应 `index.html`）：

```bash
COMMIT=70ef6275cf7b1e4af5feec950049447f56daf868
mkdir -p /tmp/m33-cases
for d in 01-dataset-delete-property 02-filter-drop-shadow 03-attribute-value-dedup 04-events-w3c-semantics 05-innerhtml-parser 06-font-cache-generation 07-shadow-margin-metrics 08-template-cache-wiring; do
  mkdir -p "/tmp/m33-cases/$d"
  git show "$COMMIT:audit/cases/baseline-divergences/$d/index.html" > "/tmp/m33-cases/$d/index.html"
done
```

第一步（交叉验证臂 `shim-inject`，输出到独立目录 `/tmp/m33-out-shim/`，runner 会自动在该目录写出 `shim-inject-crosscheck.json` 与普通 `results.json`）：

```bash
export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright
export NODE_PATH=/opt/audit-runner-tools/node_modules
node audit/tools/repro/run-live/run-all.mjs --remote-run \
  --cases-dir /tmp/m33-cases --typora-root /tmp/m33-typ --esbuild-dir /tmp/m33-esbuild-deps \
  --build-dir /tmp/m33-build-shim --out-dir /tmp/m33-out-shim \
  --typora-method shim-inject --source-commit "$COMMIT"
```

第二步（主臂 `build-page` 完整引擎，通过 `--crosscheck-results` 读入上一步产出的 `shim-inject-crosscheck.json` 合并出 1B 节与完整报告）：

```bash
node audit/tools/repro/run-live/run-all.mjs --remote-run \
  --cases-dir /tmp/m33-cases --typora-root /tmp/m33-typ --esbuild-dir /tmp/m33-esbuild-deps \
  --build-dir /tmp/m33-build-main --out-dir /tmp/m33-out-main \
  --typora-method build-page --crosscheck-results /tmp/m33-out-shim/shim-inject-crosscheck.json \
  --source-commit "$COMMIT"
```

runner 每次运行都会覆盖写自己 `--out-dir` 下的 `results.json` 与 `DIVERGENCES-LIVE-REPORT.md`；所有总览表、总计段、交叉验证表与复现步骤均由 `core.mjs` 的 `renderMarkdownReport` 统一生成，因此用已有 `results.json` 与 `shim-inject-crosscheck.json` 离线渲染的结果与提交的 `DIVERGENCES-LIVE-REPORT.md` 逐字节一致（已由单测断言 0 行差异）。

## 4. 未覆盖项、平台边界与诚实声明

1. **渲染后端说明**：本次在腾讯云 Linux Chromium 140 上通过 `--enable-unsafe-swiftshader` 运行 WebGL2（`WEBGL_debug_renderer_info` 实测为 `ANGLE ... SwiftShader driver` 软件光栅化后端）。typora 的 filter、段缓存 FBO、alpha 混合逻辑全部在 JS 绘制代码中决定是否调用 GL，与 GPU 硬件/软件光栅器无关（`parseCssFilterChain` 直接返回 `active:false` 可在任何 GPU 上复现）。A8 模板缓存同理在 Rust wasm 内核 `TemplateCache` 中（wasm 与 GPU 无关）。
2. **明确未覆盖的 wx 平台专属子项**：docs/08 A6.3（`wx.loadFont` 真机加载）、A6.4（`fontVariantNumeric` 在 wx 假 style 对象上的行为）属于微信小游戏 `wx` 运行时专属机制，本轮在 Linux Web 浏览器环境**未运行微信开发者工具/真机**，不作已验证结论（报告只报告了 Web 环境实测的 `@font-face`/`document.fonts` 假壳与 `wordSpacing`/`fontStretch`/`glyphs.js` 缓存缺陷）。
3. **A7.1 关于像素正确性的边界**：实测证实 `rgba(255,255,255,...)` 阴影把段离屏 `region` 撑满全视口（浪费显存与重烘面积），但段贴回时按 `entry.region` 正确截取，因此页内盒几何与段像素未发生越界错位（与 docs/08 原文「像素可能碰巧相等，单靠像素对拍抓不到面积浪费」的预判一致），故 A7.1/A7.2 的证据口径为**资源/面积/GL 调用计数铁证**而非像素错位。
4. **A8 性质边界**：A8 是死接线与快路径恒未触发的性能/架构债，docs/08 与本次实测一致确认其回退通用 Delta **输出 100% 正确**（页内 DOM checks 两侧 5/5 通过，`not-reproduced` 是预期正确结果而非漏测）；「确认存在 A8 缺陷」指的是 `TemplateCache` 死接线与 1-upsert 快路径 0 命中被实测证实。
5. **纪律核对**：全程未在本机 Windows 启动任何 Chrome；远端一次只开 1 个 Chromium 实例，每个页面跑完即关 context；`typora-wt-audit` 本机目录只读打包上传，未改任何源码或写 `out/`；远端插桩仅作用于远端临时构建目录下的副本，跑完已清理。
