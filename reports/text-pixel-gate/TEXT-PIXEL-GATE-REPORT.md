# M90 远端 Linux 含文字 L1 TextSlot 像素硬门（ink / inkMass）实测报告

> **环境定性**：腾讯云 Linux Chromium 固定像素参考环境（/usr/local/bin/audit-with-browser-lock 串行浏览器锁内执行；非 M1 全链路组装正式达标窗）
> 运行时间：2026-12-24T20:07:39.290Z ～ 2026-12-24T20:08:00.619Z；Chromium **140.0.7339.16**（Playwright 1.55.0，pixelmatch 5.3.0，pngjs 7.0.0，Node v22.14.0）。
> Windows 本机全程未启动任何浏览器/Chrome/Playwright；远端只启动 1 个 Chromium 实例，经 `/usr/local/bin/audit-with-browser-lock` 串行浏览器锁执行，结束后关闭浏览器与本地 HTTP 服务、删除远端临时目录并核查无残留 chrome 进程。

## 1. 官方口径与阈值（不放宽）

- 判定函数：直接复用已合入 `audit/tools/golden-compare/compare-metrics.mjs` 的 **`evaluateGolden` / `computeInkShift` / `computeInkMass` / `computePaintBlob`**（内部调用 `GOLDEN_THRESHOLDS`）。
- 常量名与锁定值：`GOLDEN_THRESHOLDS = { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 }`；`GOLDEN_PIXEL_OPTIONS = { blobDelta: 32, edgeGradientDelta: 8, pixelmatchThreshold: 0.12 }`（对应 typora `c8b2f04` `tools/conformance-typora.mjs:40-44` 与 `tools/render-golden.mjs`）。
- **text 开关**：全部调用显式传 `text: true`（等价于 `TYPORA_TEXT=1` 开启墨迹位移与墨重检查）。
- **规避 M57 ink 恒 0 陷阱**：显式传 `mode: 'golden'`，`golden.nodes[].textRects` 与 `lines` 由 Chrome 页内真实 DOM Range 按官方 `tools/golden.mjs` 同构采集，全部非空（每场景 textRects 计数见表），`inkMass` 行带真实参与计算（`evaluatedBands > 0` 硬校验，为 0 直接判 FAIL）。
- **DPR=2 坐标换算说明**：官方 `tools/golden.mjs:942` 固定 `deviceScaleFactor: 1` 生成黄金表，因此官方 `computeInkShift`/`computeInkMass` 把 CSS 坐标直接当 PNG 像素用。本工具在 DPR=1 下 CSS 坐标即设备像素；在 **DPR=2** 下把 `textRects`、`line.x/width/baseline`、`style.fontSize` 统一乘以 `dpr=2` 换算成设备像素后再传给官方判定函数，避免 DPR2 下在错误位置采样导致指标失真。
- **内部自洽对照**：除「L1 vs Chrome」外，另做同引擎内部 `irVsOld`（`tools/pixel-gates/metrics.mjs` 的 `computeIrVsOld`）：**L1 更新到目标文本的停稳图 vs 直接冷挂载同一目标文本的 L1 图**，判据 `delta>4 = 0` 且 `maxDelta ≤ 2`。

## 2. 字体来源与同一字节保证

- 所有场景（含中文）统一使用远端系统字体文件 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`（weight 400）与 `NotoSansCJK-Bold.ttc`（weight 700）中 **faceIndex = 2 的 `Noto Sans CJK SC`**（用纯 JS sfnt 抽取器按表偏移重打包为独立 OTF 字节，重新计算表 checksum 与 head.checkSumAdjustment）。
- **同一字体文件字节**：抽出的 OTF 字节只在远端内存中通过本地 HTTP 提供，同时交给 ① 页面 `FontFace`（DOM 排版与 Canvas `fillText` 字形光栅）与 ② M72 `FontShaper` wasm（`openFont(bytes, {faceIndex:0})` 读 advance 与 GPOS/kern 表）。字体二进制**不写入仓库磁盘、不提交入库**（报告中 `bytesInMemoryOnly` 记录字节数，`writtenToRepoDisk=false`）。
  - `noto-regular`：来源 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`（TTC face 2，Noto Sans CJK SC，weight 400），抽取后内存字节 **16437340 B**，许可证：**SIL Open Font License 1.1 (fonts-noto-cjk, /usr/share/doc/fonts-noto-cjk/copyright)**，全场景字符 cmap 覆盖 `cmapCoverageOk=true`。
  - `noto-bold`：来源 `/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc`（TTC face 2，Noto Sans CJK SC，weight 700），抽取后内存字节 **17002224 B**，许可证：**SIL Open Font License 1.1 (fonts-noto-cjk, /usr/share/doc/fonts-noto-cjk/copyright)**，全场景字符 cmap 覆盖 `cmapCoverageOk=true`。
- 字体许可证核对：Ubuntu `fonts-noto-cjk` 包 `/usr/share/doc/fonts-noto-cjk/copyright` 声明为 **SIL Open Font License 1.1**（上游 https://github.com/notofonts/noto-cjk）。

## 3. 两臂真实渲染路径

- **臂 A（Chrome 原生参考）**：页面内真实 DOM `<div>`，显式设置 `font-family: GateNotoSC`（`FontFace` 加载上述 OTF）、`font-size` / `font-weight` / `line-height` / `letter-spacing: 0px` / `font-kerning: normal` / `white-space: pre`，纯白背景 `#ffffff`（与官方 `mask()` 涂白 RGBA=255 一致，不产生涂白框边缘假梯度）。截图用 Playwright `#stage` PNG（DPR1 为 960×480 backing，DPR2 为 1920×960 backing，已核对 `devicePixelRatio` 与画布 backing 尺寸）。
- **臂 B（IR/L1 TextSlot 批渲染）**：
  1. 字形位图：同一 `FontFace` 字体在离屏 canvas 用**设备像素字号 `fontPx × dpr`** 在恒等变换（identity transform）下做 `fillText` 白色 alpha 光栅（每字符 cell 128×128 设备像素，先光栅再扫描非零 alpha 像素取整像素裁剪框外扩 1 设备像素边距，保证 1 texel = 1 屏幕设备像素、零重采样模糊；quad 的 `widthPx/heightPx/bearingX/bearingY` 全部按 `/dpr` 换算回 CSS 逻辑像素，`texWidth/texHeight` 精确）。
  2. 度量：advance 与 pair kern 全部来自 M72 `FontShaper` wasm 对同一 OTF 字节的解析结果，预烘进 `GlyphAtlasTable`（`sizeBucketPx=0` 精确表）；L1 更新阶段零 `measureText`、零 `fillText`、零图集重光栅。
  3. 基线：每个槽的 alphabetic 基线由 Chrome DOM 行内 0 高 baseline 探针实测（对齐 layout 传给渲染侧的基线），L1 侧按 `baselineY` 落位。
  4. L1 TextSlot 更新与绘制：调用已合入的 **`L1TextSlotPacker`**（`src/text-pack/l1-text-slot.mjs`）把文本直接打包为 128B `TexInstance`（`texMode=1` 白模乘 tint，`GL_RGBA` 预乘白模 alpha + tint）。实例池用干净的 `Float32Array` 承载，冷挂载清零重置，L1 更新只对脏字节区间调 `gl.bufferSubData` 上传；绘制是**复用 M58 TextBatchRenderer 的 shader（`TEXT_VERTEX_SHADER` / `TEXT_FRAGMENT_SHADER`）、`TEXT_ATTRIBUTES` 实例属性布局（8 个 vec4，stride 128B）与 `instrumentWebGl` 计数器的内联实例批绘制**（本工具 `browser-entry.mjs` 的 `renderL1Webgl` 内调用 `gl.drawArraysInstanced`，`blendFunc(ONE, ONE_MINUS_SRC_ALPHA)`，SwiftShader WebGL2），并非调用 `TextBatchRenderer` 类实例的 `.render()`。为避免不同字号字形跨页交错拆批，本验证器按 `(fontKey, fontPx, fontWeight)` 分组预烘到独立图集页。L1 切换仅更新槽实例缓冲，不重新 layout、不重光栅。
  5. **L1 准入严格纪律**：只有 `packer.update` 返回 `tier === 1 && needsLayout === false` 的槽才计入「纯 L1 槽更新 PASS」。非白名单标点（如 `·` U+00B7）会让 `penRun` 返回 `fastPath=false`，`pack-text-slots.mjs:980-983` 将其归并为 `missingAdvance=true` 从而使 `packTextRun` 在 `:1175` 算出 **`needsLayout = true`、`tier = 2`（L2 回退，而非仅 reason 标签问题）**。外层真实运行时必须把这种槽路由到 L2；本工具主表 4 个纯 L1 场景的文本已改为全部通过白名单准入的文本（逐槽 `tier`/`needsLayout`/`reason` 见 §4.4），含 `·` 的 L2 回退行为另在 §4.4 末段如实旁证。

## 4. 四场景 DPR=1 / DPR=2 实测结果（L1 vs Chrome `vsChrome`）

| 场景 | DPR | 对拍口径 | textRects 数 | ink (≤0.5) | inkMass (≤0.15) | paint (≤0.005) | blob (≤16) | maxBoxDeltaPx | 综合判定 |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| hud-large-digits | 1 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.2652（PASS） | 0.02159（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| hud-large-digits | 1 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.3241（PASS） | 0.02477（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| hud-large-digits | 1 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.2652（PASS） | 0.02159（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| hud-large-digits | 2 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.2871（PASS） | 0.00454（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| hud-large-digits | 2 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.307（PASS） | 0.004（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| hud-large-digits | 2 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.2871（PASS） | 0.00454（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 1 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.1767（PASS） | 0.00993（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 1 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.1808（PASS） | 0.00955（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 1 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.1767（PASS） | 0.00993（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 2 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.0583（PASS） | 0.00354（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 2 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.0633（PASS） | 0.00304（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| mixed-cn-en-label | 2 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.0583（PASS） | 0.00354（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 1 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.2197（PASS） | 0.0054（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 1 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.2226（PASS） | 0.00451（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 1 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.2197（PASS） | 0.0054（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 2 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.122（PASS） | 0.01224（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 2 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.1232（PASS） | 0.01257（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| continuous-multichar | 2 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.122（PASS） | 0.01224（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 1 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.3845（PASS） | 0.01768（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 1 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.3256（PASS） | 0.02507（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 1 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.3845（PASS） | 0.01768（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 2 | L1 槽更新后 vs Chrome 更新后 | 2（行带 2） | 0.3721（PASS） | 0.00445（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 2 | 冷挂载 L1 initial vs Chrome initial | 2（行带 2） | 0.3594（PASS） | 0.00445（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |
| timer-l1-step | 2 | 冷挂载 L1 target vs Chrome 更新后 | 2（行带 2） | 0.3721（PASS） | 0.00445（PASS） | 0（PASS） | 0（PASS） | 0 | PASS |

### 4.1 内部自洽 `irVsOld`（L1 更新到 target vs 冷挂载 L1 target）

| 场景 | DPR | delta>4 像素数（=0） | maxDelta（≤2） | diffAnyPixels | 判定 |
| --- | ---: | ---: | ---: | ---: | --- |
| hud-large-digits | 1 | 0 | 0 | 0 | PASS |
| hud-large-digits | 2 | 0 | 0 | 0 | PASS |
| mixed-cn-en-label | 1 | 0 | 0 | 0 | PASS |
| mixed-cn-en-label | 2 | 0 | 0 | 0 | PASS |
| continuous-multichar | 1 | 0 | 0 | 0 | PASS |
| continuous-multichar | 2 | 0 | 0 | 0 | PASS |
| timer-l1-step | 1 | 0 | 0 | 0 | PASS |
| timer-l1-step | 2 | 0 | 0 | 0 | PASS |

**含文字纯 L1 `vsChrome` 硬门总判定（全部 4 场景 × 3 种对比 × 双 DPR，且要求每场景全部槽为 tier=1 且 needsLayout=false 的纯 L1）**：PASS。

### 4.2 真实残差归因（AA / hinting / 笔画粗细 / 位移）

- **hud-large-digits（DPR1，L1 更新后 vs Chrome 更新后）**：ink=`0.26524340604443175`（未舍入原值；最大 |dx|=`0.0687`@hud-large-digits/timer，最大 |dy|=`0.2652`@hud-large-digits/timer），centroidWorst=`0.9098` px，inkMass=`0.02159305808913381`（ @hud-large-digits/timer ×0.978「3:01」），paint=`0`，blob=`0`。
- **mixed-cn-en-label（DPR1，L1 更新后 vs Chrome 更新后）**：ink=`0.17665225996215858`（未舍入原值；最大 |dx|=`0.1767`@mixed-cn-en-label/labelMain，最大 |dy|=`0.0036`@mixed-cn-en-label/labelSub），centroidWorst=`0.4109` px，inkMass=`0.00992661534883621`（ @mixed-cn-en-label/labelSub ×1.010「经典卡组 Elixir 12」），paint=`0`，blob=`0`。
- **continuous-multichar（DPR1，L1 更新后 vs Chrome 更新后）**：ink=`0.2196500906515918`（未舍入原值；最大 |dx|=`0.2197`@continuous-multichar/rareLine，最大 |dy|=`0.0211`@continuous-multichar/rareLine），centroidWorst=`0.937` px，inkMass=`0.0054019804415164074`（ @continuous-multichar/epicLine ×1.005「EPIC 传奇卡牌 13」），paint=`0`，blob=`0`。
- **timer-l1-step（DPR1，L1 更新后 vs Chrome 更新后）**：ink=`0.384491030153969`（未舍入原值；最大 |dx|=`0.0541`@timer-l1-step/fixedLabel，最大 |dy|=`0.3845`@timer-l1-step/countdown），centroidWorst=`1.0145` px，inkMass=`0.017680465064894513`（ @timer-l1-step/countdown ×0.982「2:58」），paint=`0`，blob=`0`。
- **hud-large-digits（DPR2，L1 更新后 vs Chrome 更新后）**：ink=`0.28712609015989776`（未舍入原值；最大 |dx|=`0.2311`@hud-large-digits/timer，最大 |dy|=`0.2871`@hud-large-digits/timer），centroidWorst=`0.7745` px，inkMass=`0.004536564616609007`（ @hud-large-digits/timer ×0.995「3:01」），paint=`0`，blob=`0`。
- **mixed-cn-en-label（DPR2，L1 更新后 vs Chrome 更新后）**：ink=`0.05834110688180304`（未舍入原值；最大 |dx|=`0.0583`@mixed-cn-en-label/labelMain，最大 |dy|=`0.0092`@mixed-cn-en-label/labelSub），centroidWorst=`1.0719` px，inkMass=`0.003541965963812954`（ @mixed-cn-en-label/labelMain ×1.004「经典卡组 圣水回复」），paint=`0`，blob=`0`。
- **continuous-multichar（DPR2，L1 更新后 vs Chrome 更新后）**：ink=`0.12196507738240552`（未舍入原值；最大 |dx|=`0.122`@continuous-multichar/epicLine，最大 |dy|=`0.0274`@continuous-multichar/rareLine），centroidWorst=`0.961` px，inkMass=`0.012243881087118158`（ @continuous-multichar/epicLine ×1.012「EPIC 传奇卡牌 13」），paint=`0`，blob=`0`。
- **timer-l1-step（DPR2，L1 更新后 vs Chrome 更新后）**：ink=`0.37214621015814153`（未舍入原值；最大 |dx|=`0.2464`@timer-l1-step/countdown，最大 |dy|=`0.3721`@timer-l1-step/countdown），centroidWorst=`0.5342` px，inkMass=`0.004449364066501094`（ @timer-l1-step/fixedLabel ×1.004「圣水 8/10」），paint=`0`，blob=`0`。

### 4.3 FontShaper advance/kern 与 Chrome DOM 实测行宽一致性

在验证页内把 M72 `FontShaper`（同一 OTF 字节，`getAdvance` + GPOS `getKerning`）累加出的行宽与 Chrome DOM `Range.getBoundingClientRect().width` 实测宽度对比（36px / weight 700）：

| DPR | 文本 | FontShaper Σ(advance+kern) CSS px | Chrome DOM Range 宽度 CSS px | 差值 CSS px |
| ---: | --- | ---: | ---: | ---: |
| 1 | EPIC 传奇卡牌 12 | 284.472 | 284.4844 | -0.01238 |
| 1 | 3:00 | 75.42 | 75.4219 | -0.00188 |
| 1 | 圣水 8/10 | 157.824 | 157.8281 | -0.00413 |
| 2 | EPIC 传奇卡牌 12 | 284.472 | 284.4844 | -0.01238 |
| 2 | 3:00 | 75.42 | 75.4219 | -0.00188 |
| 2 | 圣水 8/10 | 157.824 | 157.8281 | -0.00413 |

说明：advance/kern 总宽与 DOM 实测行宽只差约 0.002–0.012 CSS px（来自 f32 量化与 Chrome 布局步进取整）。位图字形与 DOM 文字都来自同一浏览器同一 `FontFace` OTF：L1 路径把每个字形按整设备像素从离屏 canvas 光栅裁剪进图集、再按 1:1 纹素比以浮点 `a_rect` 贴回 `baseline + (bearingX, bearingY) + penAdvance` 位置。因此残差主要来自：① 字形裁剪框外扩 1 设备像素边距与 Chrome/Skia DOM 逐字符亚像素定位之间的局部亚像素相位差（各场景 L1 更新后对比 Chrome 更新后的最大 `|dx|` 在 0.04–0.25 CSS px、最大 `|dy|` 在 0.02–0.39 CSS px 区间，均远低于 0.5 门限）；② Canvas 单字符 `fillText` 光栅与 DOM 排版在像素 hinting/抗锯齿边缘覆盖上的细微差，使 `inkMass` 保持在 0.0025–0.0216 的低百分比。上方 §4.2 与下方 JSON 均直接给出 `compare-metrics.mjs` 的**未四舍五入原值**，原样报告不凑 0。

同时解释为什么正常对比的 `paint=0` / `blob=0`：这是官方 `render-golden.mjs` / `computePaintBlob` 的**设计行为**（先对 `golden.nodes[].textRects` 外扩 1px 涂白再算 pixelmatch 与非边缘 blob，文字位移交给 `ink`、墨重交给 `inkMass`），本工具绝不借此宣称「文字像素零差异」，也绝不把 `textRects` 留空——`ink`/`inkMass` 的非零小残差与下方负对照共同证明文字确实被真实测量与约束。

### 4.4 L1 分层准入证据（tierCounts / needsLayoutCount / pureL1Pass）

| 场景 | DPR | tierCounts (L1 / L2 / L3) | needsLayoutCount | 逐槽 `(tier, needsLayout, reason)` | pureL1Pass（像素门 + 纯 L1 准入） |
| --- | ---: | --- | ---: | --- | --- |
| hud-large-digits | 1 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| mixed-cn-en-label | 1 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| continuous-multichar | 1 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| timer-l1-step | 1 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, same-value) | PASS |
| hud-large-digits | 2 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| mixed-cn-en-label | 2 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| continuous-multichar | 2 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, ok) | PASS |
| timer-l1-step | 2 | 2 / 0 / 0 | 0 | (1, false, ok), (1, false, same-value) | PASS |

**关于 `·`（U+00B7）等白名单外标点的诚实附注**：M90 实测中（含 R1 初版场景②曾使用 `经典卡组 · 圣水消耗 / 经典卡组 · 圣水回复` 时）确认：`L1TextSlotPacker.update` 对含 `·`（U+00B7）等不在 `pen-run.mjs` `classifyFastPathCodePoint` 白名单内字符的字符串，底层 `penRun` 返回 `fastPath: false`（`reason: non-whitelist-codepoint`），`pack-text-slots.mjs:980-983` 因 `pen.fastPath === false` 把 `missingAdvance` 置为 `true`（尽管 advance 实际已从 `GlyphAtlasTable` 全部命中），进而使 `:1175` 的 `needsLayout = overflow || missingAdvance || missingGlyph` 为 **`true`**，最终 `L1TextSlotPacker` 返回 **`tier: 2, needsLayout: true, reason: advance-missing`**。这证明 packer 的 L1/L2 分层保护确实在工作：外层运行时看到 `needsLayout=true / tier=2` 必须将该槽路由到 L2 布局路径，绝不能当作纯 L1 槽直写。因此本报告主表只统计白名单内纯 L1 场景（4 个场景全部槽 `tier=1, needsLayout=false, reason=ok`），不把含 `·` 的 L2 回退槽混入 L1 分子；`missingAdvance` 归并导致 `reason` 字符串误写的问题也已另行 `tower.finding` 登记给 `src/text-pack` owner。

## 5. 负对照与 M57 `ink` 恒 0 陷阱实证

### DPR1
- **+2px 平移负对照**：把 L1 更新后的文本向右平移 2 CSS px（等价于 DPR1 下 2 设备像素）后，`ink = 2.01636`（阈值 ≤0.5，`ink>0.5` 为 true），`inkMass = 0.01768`，`paint = 0.000002`，`blob = 1`，注入后门判定 `pass = false`（预期 FAIL，被正确拒绝：true）。
- **漏字/截断错字负对照**：把「2:58」末位漏写为「2:5」（2:5 (missing last character of 2:58)）后，`ink = 0.38592`，`inkMass = 0.35299`，`paint = 0`，`blob = 0`，`compareBoxTree.textMismatches = 1`（候选盒 lines 已用实际绘制文本 `'2:5'`），注入后门判定 `pass = false`（被 inkMass 与文本序列双重拒绝：true）。
- **M57 `ink` 恒 0 陷阱直接实证（同一张 +2px 偏移图）**：传**无 `textRects` 的运行时式空表**给 `computeInkShift` 时，返回 `samples.length = 0`、`ink = 0`（位移被漏放，恒 0！）；传本工具**真实非空 `textRects` 黄金表**时，返回 `samples.length = 2`、`ink = 2.01636`。
- **Node 侧直接调用官方函数交叉核对**：`computeInkShift` 在 +2px 图上 ink=`2.01636`（`shift2pxInkPass=false`，`samples=2`），`computeInkMass` 在错字图上 `inkMassWorst=0.35299`（`pass=false`）。
- **诚实边界披露（官方 `textRects` 涂白机制）**：官方 `computePaintBlob` 在 pixelmatch 之前会**无条件把 `textRects` 外扩 1px 涂成纯白**（`render-golden.mjs:339-340,138-154`），因此文字区域内的差异不会体现在 `paint`/`blob`，只能靠 `ink` 与 `inkMass` 抓。实测同笔画密度单字替换 `'2:58' → '8:58'`：`paint=0`、`blob=0`、`ink=0.44899`、`inkMass=0.04417`，官方四件套判定 `pass=false`。这说明官方像素门防的是「落点偏移、丢字/多字、整体笔画粗细微观质量差」，**不能替代字符串内容校验**（`compareBoxTree` 的 `textMismatches` 才负责逐字比对 `lines[].text`）；若把 `textRects` 留空（M57 口径），连 `ink` 都会失效。
- **有牙结论**：**PASS（平移与漏字负对照全部被门拒绝，证明 ink 与 inkMass 对本输入格式不是恒 0）**

### DPR2
- **+2px 平移负对照**：把 L1 更新后的文本向右平移 2 CSS px（等价于 DPR2 下 4 设备像素）后，`ink = 4.03736`（阈值 ≤0.5，`ink>0.5` 为 true），`inkMass = 0.00363`，`paint = 0.000001`，`blob = 8`，注入后门判定 `pass = false`（预期 FAIL，被正确拒绝：true）。
- **漏字/截断错字负对照**：把「2:58」末位漏写为「2:5」（2:5 (missing last character of 2:58)）后，`ink = 0.37743`，`inkMass = 0.33571`，`paint = 0`，`blob = 0`，`compareBoxTree.textMismatches = 1`（候选盒 lines 已用实际绘制文本 `'2:5'`），注入后门判定 `pass = false`（被 inkMass 与文本序列双重拒绝：true）。
- **M57 `ink` 恒 0 陷阱直接实证（同一张 +2px 偏移图）**：传**无 `textRects` 的运行时式空表**给 `computeInkShift` 时，返回 `samples.length = 0`、`ink = 0`（位移被漏放，恒 0！）；传本工具**真实非空 `textRects` 黄金表**时，返回 `samples.length = 2`、`ink = 4.03736`。
- **Node 侧直接调用官方函数交叉核对**：`computeInkShift` 在 +2px 图上 ink=`4.03736`（`shift2pxInkPass=false`，`samples=2`），`computeInkMass` 在错字图上 `inkMassWorst=0.33571`（`pass=false`）。
- **诚实边界披露（官方 `textRects` 涂白机制）**：官方 `computePaintBlob` 在 pixelmatch 之前会**无条件把 `textRects` 外扩 1px 涂成纯白**（`render-golden.mjs:339-340,138-154`），因此文字区域内的差异不会体现在 `paint`/`blob`，只能靠 `ink` 与 `inkMass` 抓。实测同笔画密度单字替换 `'2:58' → '8:58'`：`paint=0`、`blob=0`、`ink=0.31543`、`inkMass=0.05763`，官方四件套判定 `pass=false`。这说明官方像素门防的是「落点偏移、丢字/多字、整体笔画粗细微观质量差」，**不能替代字符串内容校验**（`compareBoxTree` 的 `textMismatches` 才负责逐字比对 `lines[].text`）；若把 `textRects` 留空（M57 口径），连 `ink` 都会失效。
- **有牙结论**：**PASS（平移与漏字负对照全部被门拒绝，证明 ink 与 inkMass 对本输入格式不是恒 0）**

## 6. 定宽数值槽连续 600 次 L1 切换：`measureText = 0` 与 WebGL draw 实证

计数方式：在页面加载后立即包装 **`CanvasRenderingContext2D.prototype.measureText`** 与 **`prototype.fillText`** 计数（比只包某个 atlas 实例更严格，覆盖页内全部 2D context）。600 次定宽槽（`MM:SS` 计时器与 `N.N` 数值，字符全在预烘表中）在测量窗口外预热，测量窗口内执行 `L1TextSlotPacker.update` + 脏区间 `bufferSubData` + 内联实例批绘制 `renderL1Webgl()`（内部 `gl.drawArraysInstanced`）。本项为参考窗数据，不冒充 M1 正式持锁计时门。

| 指标 | DPR1 | DPR2 |
| --- | ---: | ---: |
| L1 600 次 `prototype.measureText` 增量（门 = 0） | 0 | 0 |
| L1 600 次 `prototype.fillText` 增量（门 = 0） | 0 | 0 |
| 600 次 L1 切换累计 WebGL draw calls | 600 | 600 |
| 每步 WebGL draw calls（min / max / mean） | 1 / 1 / 1 | 1 / 1 / 1 |
| 600 次期间 `texSubImage2D` 次数（图集未重传） | 0 | 0 |
| 600 次 VBO 上传 `bufferSubData` 调用次数（含 pack+upload） | 1269 | 1269 |
| 每步 VBO 上传平均字节数 | 283.5 | 283.5 |
| 每步含渲染提交的 JS ms（p50 / p95，参考窗） | 0.2 / 0.4 | 0.2 / 0.6 |
| 负对照 A：直接调 1 次原生 `measureText` 的计数增量（预期 1） | 1 | 1 |
| 负对照 B：非定宽逐字测量 20×29=580 字符的计数增量（预期 580） | 580 | 580 |
| `measureText = 0` 判定 | PASS | PASS |

## 7. 运行纪律、证据文件与边界声明

- 远端代码获取：优先在 `~/audit-work/m90-text-pixel-<ts>/` 下匿名 `git clone --depth 1 https://github.com/Fzcpp/audit.git`（不携带任何 token/凭据；若 GitHub 主站超时则回退本地上传 `git archive` 快照），再用本地 tar 覆盖本分支最新 `src/`、`tools/`、`prototypes/text-batch/` 与 `crates/audit-font-shaper/dist/`，通过 `ssh -o BatchMode=yes audit-tencent` 执行，跑完删除整个远端任务目录并确认无残留 chrome 进程。
- 提交的证据：本文件、`text-pixel-gate-results.json` 与本报告目录下的关键对比 PNG（平铺存放而非 `screenshots/` 子目录以符合根 `.gitignore` 规则；每张 <200KB，仅保留代表性场景图，无字体二进制）。
- 本结果覆盖的是**含文字 L1 TextSlot 渲染侧像素硬门**（字体度量来自真实 `FontShaper` + `L1TextSlotPacker`，光栅来自同一字体 Canvas `fillText` 预烘位图），**不代表**已验证「MS1 组装 IR + 自有 Rust 布局内核 + 布局内核行带/断行完整链路」的全部 M1 硬门；M1 冷挂载 `frameMs ≤20ms`、GL 四档计数、卡组滚动 `drawMs` 等不在本任务范围内。
