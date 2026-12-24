# M58 WebGL2 字形图集与文字实例批原型实测报告

> **环境定性（必须随全部数字引用）：腾讯云 Linux Chromium 140 非独占参考窗实测，非 M1 正式达标窗。**
>
> 本原型只做 `prototypes/text-batch/` 下的**文字光栅与批渲染原型**，未修改 `src/text-pack`、未依赖 M53 并行打包器模块，也未修改 `typora-wt-audit` 与 `games/*`。所有浏览器实测均在腾讯云 `audit-tencent` 上通过全局排他锁 `/usr/local/bin/audit-with-browser-lock` 串行执行（远端独占一次只开 1 个 Chromium 实例；DPR=1 与 DPR=2 各自独立 context 跑完立即 `context.close()`，全部完成后 `browser.close()` 并删除远端 `~/audit-work/m58-text-batch-*` 临时目录）。Windows 本机全程未启动任何 Chrome/Playwright 浏览器，仅运行纯 Node 测试与 SSH/SCP 编排。

## 1. 交付物与目录

| 路径 | 内容 |
|---|---|
| `prototypes/text-batch/index.html` + `app.mjs` | 可独立运行的原型页面（混合面板、HUD L1 面板、多图集页演示、无黑边探针），暴露 `window.__textBatch` API |
| `prototypes/text-batch/atlas.mjs` | `GlyphAtlas`：64×64 单元格、`padding=2px`、多图集页（`pageSize=2048`，默认 1024 格/页）、`(char, fontPx, fontWeight)` 缓存、`ensureGlyphs` 只对 miss 调 `fillText`/`measureText`、初始化预烘 `0-9 . : % + -` 进第 0 页 |
| `prototypes/text-batch/text-packer.mjs` | 纯 JS 文本断行（硬 `\n` / `nowrap` / 贪心折行）、笔位推进、`TexInstance` 128B（32 f32 / 8 vec4）字段偏移打包、固定槽位实例池（`TextInstancePool`）、尾部多余实例清零、相邻同 `(segment, atlasPage)` 合并 run |
| `prototypes/text-batch/renderer.mjs` | WebGL2 `drawArraysInstanced` 批渲染器（8 个 `vec4` 实例属性 + `a_pos`，`divisor=1`，9 个 attribute ≤ `MAX_VERTEX_ATTRIBS=16`）、`UNPACK_PREMULTIPLY_ALPHA_WEBGL=true` 纹理上传与脏子矩形 `texSubImage2D`、脏字节区间 `bufferSubData`、全量 GL 方法原型包装计数器 |
| `tools/text-batch/run-text-batch.mjs` | 双模式运行器：默认在本机经 SSH 上传快照到远端并用 `audit-with-browser-lock` 跑完回收报告；`--local` 在 Linux 执行机本地跑 Chromium 140 |
| `test/text-batch/text-packer.test.mjs`、`atlas-pages.test.mjs` | 15 项纯 Node 单测（不启动浏览器），覆盖 128B 布局/对齐、UV 与纹素钳位、断行、尾部清零、`atlasPage` 分组、多页溢出与预烘缓存命中零测量 |
| `reports/text-batch/` | `text-batch-results.json`、`environment.json` 与 DPR1/DPR2 PNG 截图 |

## 2. 图集、实例格式与混合选择（黑边规避）

### 2.1 图集与预烘计数

- 字形在离屏 `<canvas>` 的 2D context 上以**纯白色**光栅（`fillText`），key 为 `(char, fontPx, fontWeight)`（`glyphCacheKey`）。颜色不烘进 cell，由实例 `a_tint`（TexInstance `T_TINT` @48）在绘制时乘色（04 §6.2.4 白模 + 实例 tint 路径），同一字形跨颜色只存一份 cell。
- 单元格固定 `64×64` 像素，四周留 `padding=2px` 透明隔离带；采样设置 `gl.LINEAR`（`TEXTURE_MIN_FILTER` / `TEXTURE_MAG_FILTER`），`CLAMP_TO_EDGE`，**不生成 mipmap**（无跨字串色 mip 层），`a_clamp` 写入预计算的半纹素中心钳位区间（对齐 `renderer.js:2757-2760 / 2884-2891`）。
- 光栅倍率：DPR1 时 `rasterScale=1`，DPR2 时 `rasterScale=min(2, (60-2)/(inkW+2), ...)`（大字号自动回缩以保证墨迹完整落在 64×64 内并留足 2px padding），对外返回的 `w/h/bearingX/bearingY/advance` 均为 CSS 逻辑像素。
- 构造函数在默认字体规格（及 `app.mjs` 指定的 9 组 HUD/面板字号字重）下把 `'0123456789.:%+-'`（15 个字符）预光栅进第 0 页。`ctx.measureText` 与 `ctx.fillText` 在 context 实例上被包装计数。
- 实测预烘阶段共 `144` 次 `measureText`（135 次字形测量 + 9 次 `'Hg中'` 字高度量探针）与 `135` 次 `fillText`，初始面板加载后第 0 页共缓存 `254` 个字形、共 `1` 个图集页（DPR1/DPR2 一致）。

### 2.2 TexInstance 128B 布局

严格对齐 `02` §5.1 / `03` §4.1：

| 偏移 | 字段 | 本原型写入内容 |
|---:|---|---|
| 0 | `T_RECT` | `[x0, y0, x1, y1]` 目标逻辑盒（尾部清零槽写 `[0,0,0,0]`） |
| 16 | `T_UV_RECT` | `u0, v0, spanU, spanV` |
| 32 | `T_CLAMP` | 半纹素中心钳位 `[cx0, cy0, cx1, cy1]`（打包期算好，热路径不算 `Math.min/max`） |
| 48 | `T_TINT` | 文本颜色 `r,g,b,a`（直通分量，片元内乘 alpha 后预乘输出） |
| 64 | `T_MAT_LINEAR` | `[1, 0, 0, 1]` |
| 80 | `T_MAT_T_OP` | `C_x=0, C_y=0, opacity, texMode`（`texMode=1` 白模/alpha 遮罩乘实例 tint；`opacity=0` 即隐藏） |
| 96 | `T_PARAM` | `texLayer=atlasPage, filterParamRow=-1, slotStart, slotStride` |
| 112 | `T_AUX_UV` | `visible (0/1), lineIndex, x0, y1` |

### 2.3 预乘 alpha 混合选择与无黑边像素实测

- **上传**：`gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)`（首传 `texImage2D` 与增量 `texSubImage2D` 均开启，并设置 `UNPACK_FLIP_Y_WEBGL=false`；增量上传用 `UNPACK_SKIP_PIXELS/UNPACK_SKIP_ROWS` 限定到脏 cell 矩形）。Canvas 2D 的 `fillText` 内部像素本身是 premultiplied 存储，显式开启该位保证浏览器上传纹理时颜色通道与 alpha 通道严格满足 `rgb = color × a`。
- **混合方程**：`gl.enable(gl.BLEND)` + `gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)`（`blendState=2` 进 `batchKey`），WebGL context 创建参数为 `alpha: true, premultipliedAlpha: true`（与浏览器合成器预乘语义一致）。
- **片元输出**：
  - `texMode=1`（白模字形 + tint）：`outColor = vec4(v_tint.rgb * alpha, alpha)`，其中 `alpha = sampled.a * v_tint.a * opacity`。RGB 与 A 同乘一次 alpha，绝不把黑底 RGB 混进半透明边缘，因此没有黑边。
  - `texMode=0/2`（彩色位图/彩色 cell）：`outColor = vec4(sampled.rgb * v_tint.rgb * (v_tint.a * opacity), alpha)`。
- **像素实测证据**（`verifyPremultiplyNoBlackFringe`，测试态一次性 `readPixels` 读回，正常渲染路径 `readPixelsCalls=0`、`finishCalls=0`）：
  - 条件：背景清屏为 `rgb(51, 102, 153)`（`(0.2,0.4,0.6)`），白色字形 tint `[1,1,1,1]`，`opacity=0.5`。
  - 理论：预乘混合下任意像素满足 `out.g - out.r = 51 × (1 - alpha)`，取值必落在 `[0, 51]`，且任何通道都不会低于背景色（黑边会导致边缘塌陷到 `(51,102,153)` 以下）。
  - 实测（DPR1 与 DPR2 完全一致）：`G - R` 最小值 **25**、最大值 **51**（理论范围 `[0, 51]` 内），单调性违例像素 **0**，低于背景的暗陷像素 **0** → `pass: true`。
  - 面板实拍：`panel-ir-dpr1.png` / `panel-ir-dpr2.png` 在深蓝卡片底（`#1b2440`）上金色、紫色、青色文字边缘平滑干净，无黑边。

## 3. 场景①：中英文混排面板 vs 原生 Chrome DOM

### 3.1 对拍方法与判据口径

- 文案使用游戏真实文案：标题 `"圣水消耗 3"`、副标题 `"皇室战争 · 卡牌竞技场 HUD"`、卡牌名 `"骑士 Knight"`、`"暗夜女巫"`、`"巨人 Giant"`、`"皮卡超人 P.E.K.K.A"`、数值 `"3"`、`"4"`、`"生命 3275 · 伤害 211"`、HUD `"02:59"`、`"8.4/10"`、`"3 : 1"`、`"胜率 56.8% (+2.4)"`、玩法说明两行及 `"消耗 -3 奖励 +10 命中 100%"`、`"Level 12 · XP 840/1000 · 连击 x3"`，共 **21 个 TextSlot**。
- 字体一致：两侧 `font-family` 均为 `"Noto Sans CJK SC", "Noto Sans", "DejaVu Sans", sans-serif`（Linux fontconfig 解析到 `Noto Sans CJK SC`），`font-size` / `font-weight` / `line-height` / `letter-spacing: 0` 完全一致。
- 盒位置判据：每个 TextSlot 外接矩形 `irSlotRect` 与同位置 DOM 元素 `getBoundingClientRect()` 逐字段比对（差值容差 `≤ 0.5px`）。**21/21 槽 DPR1、DPR2 最大绝对误差均为 `0px`**。
- 基线对齐方式（如实说明）：DOM 用隐藏 0 宽 `inline-block` span 探针测出元素内文本的 alphabetic 基线位置，IR 将该基线作为 `baselineOffset` 输入（这等价于布局侧把 DOM/内核 FontMetrics 基线传给渲染侧）；每个字形 quad 的位置 = 行基线 `baseline` 减去字形 `bearingY`、笔位 `penX` 加 `bearingX`（`pen` 推进与 advance 同源，无双套测宽）。
- 像素靶纪律：对 Chrome DOM **不套用内部靶 A 的 `maxDelta≤2`**，也不声称逐像素全等。报告 `inkMassRatio`（定义同 `ink-mass.mjs`：区域内相对众数背景色差 `delta>8` 像素的色差累加和之比）、`inkMassDiff = |ratio - 1|`、区域平均绝对灰度差（`meanAbsGrayDiff`，0–255）以及墨迹掩码最佳整数平移对齐位移与重合率。
- 整图参考指标（`pixelmatch(threshold=0.1)`，两图共享同一组卡片背景 DOM，差异几乎全部来自文字）：DPR1 差异像素 `6152 / 614400`（**1.0013%**），DPR2 差异像素 `11321 / 2457600`（**0.4607%**）。

### 3.2 总体指标

| 指标 | DPR1（960×640 backing） | DPR2（1920×1280 backing） |
|---|---:|---:|
| 盒位置最大绝对误差（门 ≤0.5px） | **0 px（PASS）** | **0 px（PASS）** |
| `inkMassRatio` 21 槽均值 | **0.9875** | **0.9932** |
| `inkMassDiff` 21 槽均值（参考 `inkMassMax=0.15` 口径） | **0.0125** | **0.0075** |
| `inkMassDiff` 单槽最大值 | **0.0224**（`descLine1`） | **0.0145**（`descLine1`） |
| 21 槽 `meanAbsGrayDiff` 均值（0–255） | **3.0743** | **2.7481** |
| 最佳整数对齐位移 `(dx, dy)` 为 `(0,0)` 的槽数 | **21 / 21** | **20 / 21**（`footerB` 为 `(0.5, 0)` px） |
| 页面 JS 异常 / console error | **0 / 0** | **0 / 0** |

全部 21 个槽的 `inkMassDiff` 均 ≤ **0.0224**（远小于 `inkMassMax=0.15` 的参考口径），即**墨重总重量高度一致**，残差主要是局部字形边缘 AA/次像素位置差与少量拉丁 kern 位移。

### 3.3 逐槽明细（DPR1 / DPR2）

| Slot | 文案特征 | 盒误差 px (DPR1/DPR2) | `inkMassRatio` DPR1 | `inkMassDiff` DPR1 | `meanAbsGrayDiff` DPR1 | 最佳位移 DPR1 | `inkMassRatio` DPR2 | `inkMassDiff` DPR2 | `meanAbsGrayDiff` DPR2 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| title | 圣水消耗 3 | 0 / 0 | 0.9941 | 0.0059 | 0.6106 | (0,0) | 1.0022 | 0.0022 | 1.104 |
| subtitle | 皇室战争 · 卡牌竞技场 HUD | 0 / 0 | 0.9936 | 0.0064 | 0.7975 | (0,0) | 0.9936 | 0.0064 | 0.712 |
| knight | 骑士 Knight | 0 / 0 | 0.9817 | 0.0183 | 1.7733 | (0,0) | 0.9899 | 0.0101 | 1.066 |
| knightCost | 3 | 0 / 0 | 0.9910 | 0.0090 | 0.7149 | (0,0) | 0.9942 | 0.0058 | 0.4695 |
| witch | 暗夜女巫 | 0 / 0 | 0.9866 | 0.0134 | 1.1241 | (0,0) | 0.9925 | 0.0075 | 0.6678 |
| witchCost | 4 | 0 / 0 | 0.9913 | 0.0087 | 0.5949 | (0,0) | 0.9937 | 0.0063 | 0.4591 |
| giant | 巨人 Giant | 0 / 0 | 0.9850 | 0.0150 | 1.4237 | (0,0) | 0.9919 | 0.0081 | 0.5991 |
| giantStats | 生命 3275 · 伤害 211 | 0 / 0 | 0.9904 | 0.0096 | 1.6967 | (0,0) | 0.9915 | 0.0085 | 0.7709 |
| pekka | 皮卡超人 P.E.K.K.A | 0 / 0 | 0.9811 | 0.0189 | **17.9692** | (0,0) | 0.9886 | 0.0114 | **17.6119** |
| pekkaStats | 生命 3760 · 伤害 810 | 0 / 0 | 0.9877 | 0.0123 | 1.8767 | (0,0) | 0.9897 | 0.0103 | 0.8751 |
| hudTimerLabel | 剩余时间 | 0 / 0 | 0.9870 | 0.0130 | 1.9211 | (0,0) | 0.9900 | 0.0100 | 0.9023 |
| hudTimer | 02:59 | 0 / 0 | 0.9853 | 0.0147 | 1.7218 | (0,0) | 1.0012 | 0.0012 | 2.4070 |
| hudElixirLabel | 圣水 | 0 / 0 | 0.9916 | 0.0084 | 0.6639 | (0,0) | 0.9937 | 0.0063 | 0.3311 |
| hudElixir | 8.4/10 | 0 / 0 | 0.9882 | 0.0118 | 1.0672 | (0,0) | 1.0041 | 0.0041 | 1.0939 |
| hudCrowns | 3 : 1 | 0 / 0 | 0.9943 | 0.0057 | 0.5290 | (0,0) | 0.9995 | 0.0005 | 0.2077 |
| hudRate | 胜率 56.8% (+2.4) | 0 / 0 | 0.9892 | 0.0108 | 1.7369 | (0,0) | 0.9930 | 0.0070 | 0.9315 |
| descTitle | 玩法说明 | 0 / 0 | 0.9909 | 0.0091 | 1.0928 | (0,0) | 0.9942 | 0.0058 | 0.6110 |
| descLine1 | 圣水每 2.8 秒恢复 1 点… | 0 / 0 | 0.9776 | 0.0224 | 1.5084 | (0,0) | 0.9855 | 0.0145 | 1.2423 |
| descLine2 | 合理搭配地面与空中单位… | 0 / 0 | 0.9817 | 0.0183 | 1.6222 | (0,0) | 0.9866 | 0.0134 | 0.8912 |
| footerA | 消耗 -3 奖励 +10 命中 100%（含连续空格） | 0 / 0 | 0.9866 | 0.0134 | **18.1221** | (0,0) | 0.9919 | 0.0081 | **17.9985** |
| footerB | Level 12 · XP 840/1000 · 连击 x3 | 0 / 0 | 0.9819 | 0.0181 | 5.9938 | (0,0) | 0.9890 | 0.0110 | 6.7573 |

### 3.4 基线 / bearing / 字距残差归因（如实报告，不洗门）

- **基线与字形 bearing 对齐**：21 个槽里 21 个（DPR1）/ 20 个（DPR2，唯一例外 `footerB` 水平偏移 0.5px）最佳墨迹对齐位移为 `(0,0)`，说明 alphabetic 基线映射（`y + halfLeading + ascent` / DOM 探针基线）与 `(bearingX, bearingY)` 锚点公式没有系统性上下/左右偏移。`baseline` 残差主要来自字形裁剪框按整像素向下取整（`Math.floor(cropY0)`）引入的亚像素偏移（≤1 光栅像素 ≈ 1 CSS px @DPR1 / 0.5 CSS px @DPR2）。
- **拉丁 kerning 未建模（预期内残差）**：本原型按 `04` §6.2.2 用单字 `measureText(ch).width` advance 累加推进笔位（满足 L1 `measureText=0`），未引入 `(cpPrev, cpNext)` kern 修正表。实测 `"皮卡超人 P.E.K.K.A"` 的 IR 笔位累计宽比 DOM 实际排版宽 **宽 3.163px**（kern 压缩被漏算），导致后半段 `K.A` 字符局部右移，该区域二值墨迹重合率降至 `0.7953`（DPR1）/ `0.7629`（DPR2），`meanAbsGrayDiff` 升高到 `17.97 / 17.61`，但**总墨重比仍为 `0.9811 / 0.9886`**。同理 `"Level 12 · XP 840/1000 · 连击 x3"` 累计宽差 `+0.526px`，`meanAbsGrayDiff` 为 `5.99 / 6.76`。这正印证了 `04` §6.2.2「拉丁字样须配 kern 修正表或标 `kerningFree`」的设计要求。
- **CSS 连续空格折叠差异（原型简化点）**：`footerA` 原文含 `'   '`（连续 3 空格）共两组。CSS `white-space: nowrap` 会把连续空格折叠为 1 个，而本原型 `packSlot` 的 `singleLineFast` 快路径未做空格折叠（只按原字符表逐个推进），保留了 4 个额外空格（每个 advance ≈4.54px），使总笔位比 DOM **宽 18.151px**，局部 `meanAbsGrayDiff` 为 `18.12 / 18.00`，墨迹重合率 `0.6251 / 0.5728`，墨重比仍 `0.9866 / 0.9919`。后续在非定宽通用路径统一接入 `breakTextLines` 折叠规则即可消除。
- **截图辅助字段说明**：JSON 中 `descLine1/descLine2` 的 `irPenAdvanceSumCssPx` 取自 `record.lastLayout.width`，多行折行分支该字段存的是槽宽 `560`（非文字行宽），所以 JSON 中这两行对应的 `advanceWidthDiffCssPx`（`202.891 / 236`）只是槽宽与 DOM 行宽的差，不代表笔位误差；它们的实际绘制笔位对齐良好（最佳位移 `(0,0)`、灰度差 `1.51 / 1.24`）。纯定宽数字 L1 路径的笔位宽差实测在 `-0.016` ～ `-0.005px` 之间（如 `hudTimer` `-0.012px`、`knightCost` `-0.012px`）。

## 4. 场景②：HUD L1 数字连写基准

### 4.1 预烘与 L1 准入前提

- L1 基准槽字符集严格限定在预烘表内：`0-9`、`.`、`:`（不含空格或 `/`，保证预烘 key 全命中）。初始化对 `16/32/34/36px × weight 700` 等规格的 `'0123456789.:%+-'` 已光栅到**第 0 页**（`prebakedOnPage0AllAtlasPage0: true`）。
- 本原型是纯渲染侧 L1 原型：**未链接 `layout-kernel`（无内核 `step` 调用点）**，因此 `kernelCalls` 在实现上恒为 `0` 并在运行时断言记录。此结果只证明「渲染侧 L1 槽直写 + 实例打包 + VBO 局部上传」不触发内核与重光栅，**不替代包含布局内核的全链路 M1 L1 验收**。

### 4.2 纯数字 L1 四槽单 draw 实证（无其它预烘外字形）

先挂载纯 4 个 L1 数字槽（`32px/700`，全部落在预烘第 0 页，共 64 个可见实例区间）：

| 指标 | DPR1 | DPR2 |
|---|---:|---:|
| 挂载后 GL draw 次数（`drawArraysInstanced`） | **1**（实例数 64，run `atlasPage=0, segment=0, count=64`） | **1** |
| 更新 1 次（`step=7`）GL draw 次数 | **1**（`instancesDrawn=64`） | **1** |
| 更新 1 次 `bufferSubData` 次数 / 字节数 | **4 次 / 1792 B** | **5 次 / 1920 B** |
| 更新 1 次 `texSubImage2D` / `texImage2D` 次数 | **0 / 0** | **0 / 0** |

这直接证明了 `03` §4.4「同屏同图集页、同 `clipSetId` 区间文字合并为一次 `drawArraysInstanced`」与单 quad 不回退（实例数 1 的 run 也走实例 draw）。

### 4.3 600 次每 rAF 连写（`m1-hud-l1-slot-burst` 风格）

场景含 1 个静态标题 `"计时 / 圣水 L1 基准面板"`（非预烘汉字，落在第 1 页）+ 4 个动态 L1 数字槽（第 0 页）。每次 `requestAnimationFrame` 更新计时器（`MM:SS`）与圣水数字（如 `8.4` → `5.7`），共 **600 帧、600 次完整更新 + GL 提交**，实测完整完成 `600` 步：

| 指标 | DPR1 | DPR2 | 判定 |
|---|---:|---:|---|
| `measureText` 总增量（及单步最大值） | **0**（max 0） | **0**（max 0） | **PASS（=0）** |
| `fillText` 总增量（无新字形光栅） | **0** | **0** | **PASS（=0）** |
| `texSubImage2D` 总增量（及单步最大值） | **0**（max 0） | **0**（max 0） | **PASS（=0）** |
| `texImage2D` 增量 | **0** | **0** | **PASS（=0）** |
| `kernelCalls`（内核未链接） | **0** | **0** | **PASS（仅限渲染侧 L1 口径）** |
| 每次更新含绘制提交的 JS 耗时 p50 / p95 / max（ms） | 0.40 / 0.50 / 4.30 | 0.30 / 0.50 / 1.10 | 参考值（含 0.1ms timer 量化与 draw 提交） |
| 每次更新 `bufferSubData` 次数 p50 / p95（min–max） | **4 / 4**（3–5） | **5 / 5**（4–5） | 只传变化的槽/页区间 |
| 每次更新 `bufferSubData` 字节数 p50 / p95（min–max） | **1536 / 1664 B**（1536–1792 B） | **1664 / 1792 B**（1536–1792 B） | 对比整池 ≥700 KB，只传约 0.2% |
| 静态标题与预烘外字形拆页导致的 draw 数 p50 / p95 | 6 / 6 | 6 / 6 | 静态标题在第 1 页打断同段连续实例区间 |

关于 `bufferSubData` 字节数的说明：每次 L1 更新 4 个数字槽中约有 3–4 个槽数字变化（平均每次约 12 个字形实例发生变化），每个 128 B `TexInstance` 的脏块经合并后约 1536–1792 B（即每更新平均 ~1.5 KB），而不是重传全实例缓冲。

### 4.4 K=100 批摊薄纯 JS 打包 + 脏写耗时（硬门 ≤0.05ms/槽）

**口径（严格按要求防 0.1ms timer 量化）**：同一同步任务内连续执行 **K=100** 次 L1 更新（4 个数字槽的 `packSlot` 纯 JS 字段差分写入 + 合并脏字节区间 + 脏区间 `gl.bufferSubData`），区间内**不做单次 `performance.now()` 读数、不发 draw call**；每块记录一次总耗时 `T_block`，单槽 JS 耗时 = `T_block / (K × 4)`。共预热 20 块，正式采样 **80 块（80 × 100 = 8000 次批量更新 × 4 槽 = 32,000 槽更新）**，统计 80 个块样本的单槽均摊值分布：

| 指标（单位：ms） | DPR1 | DPR2 | 门 ≤0.05ms 判定 |
|---|---:|---:|---|
| 单槽均摊 **mean** | **0.00660 ms** | **0.00646 ms** | **PASS**（约 7.5× 低于门限） |
| 单槽均摊 **p50** | **0.00650 ms** | **0.00600 ms** | **PASS** |
| 单槽均摊 **p95** | **0.00850 ms** | **0.00925 ms** | **PASS** |
| 单槽均摊 **max** | **0.01100 ms** | **0.00950 ms** | **PASS** |
| 单槽均摊 **min** | 0.00500 ms | 0.00500 ms | 参考 |
| 整批 4 槽一次 L1 更新均摊 ms（mean） | 0.0264 ms | 0.0259 ms | 参考 |
| 8000 次更新的 `measureText` / `texSubImage2D` / 图集版本增量 | **0 / 0 / 0** | **0 / 0 / 0** | **PASS** |
| `bufferSubData` 总次数 / 平均每次更新次数 | 32,134 次 / **4.017 次** | 37,345 次 / **4.668 次** | 只写脏槽区间 |
| `bufferSubData` 平均每次调用字节数 / 每次更新总字节数 | **386.1 B / 1550.9 B** | **362.4 B / 1691.9 B** | 非整缓冲重传 |

补充参考（**把每次更新的 draw 提交也放进同步块内**计时，同样 K=100 批摊薄，另做 30 块）：
- DPR1：单槽含 draw 提交均摊 p50 **0.0150 ms** / p95 **0.0243 ms**（每帧 draw 提交 p50 **0.035 ms** / p95 **0.074 ms**），单槽均摊仍在 `0.05ms` 以内。
- DPR2：单槽含 draw 提交均摊 p50 **0.0183 ms** / p95 **0.0263 ms**（每帧 draw 提交 p50 **0.050 ms** / p95 **0.085 ms**）。

再次提醒：以上均测自**腾讯云非独占参考窗**，且为纯渲染侧 L1 原型（无内核布局步骤），只用于证明该机制在参考机上的可行性量级，不作为 M1 正式达标裁决。

## 5. 场景③：负对照有牙与画面非空验证

### 5.1 +3px 偏移负对照

在正常面板停稳截图 `negative-base-dpr*.png` 后，**故意只把第 0 号文字槽 `"圣水消耗 3"` 的 `x` 增加 `+3px`** 更新并重渲染一次，截图 `negative-shift3px-dpr*.png`，与正常图逐像素对比（不洗差、不掩码边缘）：

| 指标 | DPR1 | DPR2 | 判定 |
|---|---:|---:|---|
| 槽 0 邻域（含左右各 6px 余量）内 `通道差 > 32` 的像素数 | **1793 px**（邻域 432×56） | **6773 px**（邻域 864×112） | **PASS（远超「大量 >32 差异像素」阈值）** |
| 全画布 `通道差 > 32` 的像素数 | **1793 px**（占全图 0.2918%） | **6773 px**（占全图 0.2756%） | 差异 100% 落在被偏移槽附近，无误伤其它槽 |
| 最大通道差 `maxChannelDelta` | **228** | **228** | 强信号（背景暗、文字亮） |
| 偏移单次更新的 GL draw / `bufferSubData` | **1 draw**（`drawArraysInstanced=1`，共 696 实例）/ **1 次** `bufferSubData` 共 **640 B** | **1 draw**（`drawArraysInstanced=1`，共 696 实例）/ **1 次** `bufferSubData` 共 **640 B** | 局部更新生效（与 `shiftRenderInfo` 一致） |
| 非背景像素占比（正常画面 vs 背景 `(14,17,28)` 差 >20） | **56.53%**（门 >2%） | **56.52%**（门 >2%） | **PASS（截图非空）** |

`hasTeeth = true`（DPR1、DPR2 双通过）：像素对比不是「空白画布假绿」，3px 位移会产生数千个超过 32 灰阶差的像素，足以抓住真实错位回归。

## 6. 多图集页与 `atlasPage` 断批验证

- 单测（`atlas-pages.test.mjs`）在 `pageSize=128`（仅 4 格/页）与 `pageSize=512`（64 格/页）两种配置下验证了：预烘字符进第 0 页、画满后自动开新页、`batchKey` 的 `w2.texBinding` 等于 `atlasPage`，不同页绝不合并进同一 run；`ensureGlyphs` 对已缓存字符 `measureText` 增量严格为 0。
- 浏览器实测（DPR1/DPR2）：额外光栅化 900 个 CJK 字使图集从 1 页扩为 **2 页**，随后构造混排文本（数字与汉字交替 + 多个 TextSlot 相邻），`renderer.runs` 产出 6 个 draw run，依次为 `atlasPage = [1, 0, 1, 0, 1, 0]`，每个 run 内的所有实例均属同一 `atlasPage` 与同一 `segment`，**没有任何跨纹理页同批画错**。
- 工程取舍说明：因为本原型采用公共 2D 图集页 + `texBinding` 切页（`03` §4.2 M1 默认方案，未开 `TEXTURE_2D_ARRAY`），**运行期在不同字号/字重首次出现新字形时会把新页上的 glyph 与第 0 页 glyph 交错在相邻实例槽中**，相邻槽 `atlasPage` 不同就会切 run（例如混排面板第 1 页静态标签夹在数字槽中间时，draw 数从 1 变成 6）。这证明 `atlasPage` 进 batch key 生效，也提示后续工程上应按「同页相邻实例聚拢/分桶排序（保持 z 桶内按 `atlasPage` 稳定排序）或启用 `TEXTURE_2D_ARRAY`」来减少跨页交错导致的 run 碎片。纯预烘数字槽已验证可 100% 收敛为 1 次 draw。

## 7. 纯 Node 测试验证

- 目标目录单测（本机 Windows worktree）：`cd audit && node --test test/text-batch/*.test.mjs` → **15 pass / 0 fail / 0 skipped**。
- 全量测试（本机 Windows worktree）：`cd audit && npm test` → **546 tests / 546 pass / 0 fail / 0 skipped / 0 cancelled**（duration ~4s，纯 Node，未启动浏览器）。
- 全量测试（腾讯云 Linux 临时快照 `~/audit-work/m58-npm-test-*`，纯 Node 不开浏览器）：`npm test` → **545 tests / 521 pass / 0 fail / 24 skipped / 0 cancelled**（24 项 skip 为独立快照缺少 `typora-wt-audit` / `games` 兄弟仓时的设计内跳过，与 `AGENTS.md` §5A.1 记载一致）；跑完已 `rm -rf` 删除该临时目录并确认无残留进程。
- 源码纪律核查（含在单测断言中）：`prototypes/text-batch/{atlas,renderer,text-packer}.mjs` 全部为纯 ESM、零 `node:*` 导入、零 `eval(` / `new Function`、零字面 NUL 字节、纯 LF 换行；写入文件均统一 LF。

## 8. 已知边界与后续建议

1. 本报告为「腾讯云 Linux Chromium 140 非独占参考窗实测，非 M1 正式达标窗」，GPU 为 SwiftShader（`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)`），非硬件 GPU 独占干净锁窗。
2. L1 结论只覆盖渲染侧（`kernelCalls=0` 因未链接布局内核），未包含离线预烘 advance 表的字体指纹抽样校验（04 §6.2.2 步骤 2），预烘 advance 直接来自启动时 canvas 单字 `measureText` 缓存。
3. 拉丁 `P.E.K.K.A` 类字符串存在未建模 kern（笔位累计差 `+3.16px`）和 `singleLineFast` 未折叠连续空格（`footerA` 累计差 `+18.15px`）两处已确诊的局部笔位残差；两者均不恶化墨重（`inkMassDiff` ≤0.019），但影响逐像素重合度。接入 `04` §6.2.2 的 pair kern 表与非 fast 分支统一的空格折叠规则即可消除。
4. 多图集页交错实例会切 draw run；后续可评估 `TEXTURE_2D_ARRAY`（`03` §4.2 候选，需先过微信 `texImage3D` 验证门）或在保持 z 桶语义的前提下按 `atlasPage` 对同桶实例稳定聚类。
