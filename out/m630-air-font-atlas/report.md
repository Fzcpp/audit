# M630 air-font atlas preset + four-phase bake consumption（bake 输出消费面）

基线：`tower-base-20261224` @ worktree HEAD `54fea890`；范围：`src/air-font/`（4 文件）+ `tools/air-font-bake/`（4 文件）+ 定向测试（`test/air-font/` 6 文件 + `test/air-font-bake/` 4 文件）+ 只读上游 `src/air-platform/browser-glyph-rasterizer.mjs`、`src/air-runtime/runtime.mjs`、`src/font-shaper-rs/index.mjs`。前序：M589（`out/m589-air-font-bake-study/report.md`：G1 orphan 静默丢失、G2 charset 防环均已修）；M603（`out/m603-air-font-bake-study/report.md`：H1 pages 连续性已修，H2 像素烘焙器、H3 残缺条目、H4 坏 index、H5 计数复核登记）；M607（`out/m607-air-font-study/report.md`：F1 淘汰触摸、F3 oblique 桶、F4 Jamo 均已修，F2 metric cache 结论 no-code）。定向基线：`node --test test/air-font/*.test.mjs test/air-font-bake/*.test.mjs` **199/199 pass，exit 0**，Node v24.15.0【代码实证，M630 实跑】；注：目录形参 `node --test test/air-font/` 在 Windows/Node24 下报 MODULE_NOT_FOUND，须用 glob 展开【代码实证】。

## 管线地图（离线 bake → 运行时消费）

1. **规划**：`planGlyphAtlas`（`tools/air-font-bake/atlas-plan.mjs:155`）以 shaper wasm 墨迹盒 + shelf 打包产 manifest；key 前缀 `keyPrefix=${family}|${weight}|${style}|${sizePx}`（`:225`，raw 输入直拼），1 相位键 `keyPrefix|cp`、4 相位键 `keyPrefix|cp|p{phase}`（`:304`）；`fontKey` 同存 `sizePx`（CSS）与 `rasterSizePx=sizePx*dpr`（`:399-409`，键内只用 CSS `sizePx`）。
2. **物化桥**：`createAtlasFromManifest`（`atlas-plan.mjs:568`）校验 orphan + 页连续性（M589 G1 / M603 H1）后逐页 `loadPresetPage`（`src/air-font/glyph-atlas.mjs:687`）；preset 页永不被动态淘汰（`ensureSpaceFor` 跳过 preset，`:517`）。
3. **运行时消费**：`emitGlyphQuads`（`glyph-atlas.mjs:915`）按 `fontKeyCandidates`（`:250-258`：`keyPrefix/cacheKey` 别名 + 竖线/冒号 canonical）精确查键；`resolveGlyphQuad`（`atlas-plan.mjs:492`）按 `selectPhase`（`:452`）选相位直查 manifest 条目；平台栅格 `addGlyphFromPlatform`（`glyph-atlas.mjs:797`）经 `canonicalPlatformFont`（`:236`）归一后调 rasterizer（`browser-glyph-rasterizer.mjs:22,197`），raster 自带 key 时登记别名。

## 已实证就绪度（正向结论，勿重做）

- 1 相位全链一致：规划自产 manifest → `createAtlasFromManifest` → `emitGlyphQuads(font)` 命中（M630 probe：quads=1，key 与 manifest 一致）【代码实证】。
- 墨迹几何/确定性/subset argv/再分发守卫/charset 排序与防环均有逐值单测（`test/air-font-bake/` 全文）【代码实证】。
- `selectPhase` 量化公式正确：`q=round(pen*4)`、负笔位相位归一（probe：`selectPhase(-0.1,4).phase=0`）、`phases=1` 恒 0【代码实证】。
- atlas 候选键含 `keyPrefix/cacheKey` 别名与冒号兼容，且显式 font 绝不回退裸 codePoint（`findGlyphForCodePoint` `:1100-1110`）【代码实证】。

## 确认缺口

### K1【高】【代码实证】4 相位 preset 在 `emitGlyphQuads(font)` 下不可达（相位后缀无消费面）

- 位置：`atlas-plan.mjs:304` 产 `|p{0..3}` 后缀键；`glyph-atlas.mjs:250-258` 的 `fontKeyCandidates` 只产无相位键与冒号键；`glyph-atlas.mjs:634-645` 的 `lookupRecord` 按 codePoint 回查取**首个**同 cp 记录（插入序 p0）。
- 实证（M630 probe，`out/m630-air-font-atlas/probe.mjs`）：4 相位 manifest 物化后 `emitGlyphQuads({font})` **quads=0**（精确键全 miss，含 font 时不回退裸 cp）；无 font 时经裸 cp 回查命中 p0，其余三相位永远不可达。`resolveGlyphQuad` 可直查四相位，但它返回裸几何（无 color/clipRect/笔偏移，非 emit 输出形），运行时主路径是 `emitGlyphQuads`，故「四相位预置集成」实际未接线。另：同 cp 四条记录在 `lookupRecord` 回查时恒返回 p0，与当前笔位相位无关。
- **本作用域可修（是，加法式）**：`emitGlyphQuads` 增可选 `phases`（默认 1 不变）：`phases:4` 时按 `penX` 量化选相位并以四相位键精确查（复用 `selectPhase` 同公式，atlas 侧本地实现避免反向依赖）；`fontKeyCandidates` 增相位候选。同理 `getGlyph` 裸 cp 回查在多相位下仍返回 p0（登记，不改既有语义）。
- M630 已修 + 回归测（见「已修」）。

### K2【中】【代码实证】bake 键归一化漂移：raw style/weight/family 直拼 vs 运行时 canonical

- 位置：`atlas-plan.mjs:119-141` 的 `normalizeWeight`（仅 `Number()`，`'bold'`→NaN 抛错）、`normalizeStyle`（仅非空校验，原样保留大小写与 `oblique 20deg`）、`normalizeFamily`（原样保留首尾空白）vs `glyph-atlas.mjs:206-231` 的 `fontFields`/`normalizeAtlasWeight`（`'bold'→700`、`'normal'→400`、style 小写 trim 取首词、family 取 `fontFamily` 回退）与 `browser-glyph-rasterizer.mjs:22-38`（weight 数值化但 style 大小写原样、family 不 trim）。
- 实证（M630 probe）：bake 以 `weight:'407'`/`style:'Normal'` 产键 `Sans|407|Normal|16|65`（或 `'bold'` 直接抛 `invalid-option`）→ 运行时 `font:{weight:407,style:'normal'}` 精确查键 miss（quads=0，仅裸 cp 的 `getGlyph(65)` 可达）。即 bake 接受的输入（如 `style:'ITALIC'`）产出自产 manifest 在运行时按 canonical font 不可达；运行时反之可达的键 bake 永不产出。另：`fontKey.sizePx` 为 CSS 口径而 raster 面为 `rasterSizePx`，运行时以设备像素字号查键必然 miss——该口径已在 manifest 注释声明（`:10-13`），运行时须以 CSS `sizePx` 查键，属契约而非缺陷，登记备查。
- **本作用域可修（是，bake 侧对齐 canonical）**：`atlas-plan.mjs` 的三归一与 `fontFields` 同口径（weight 关键字 bold→700/normal→400、style trim 小写取首词、family trim），已 canonical 输入逐字不变。M630 已修 + 回归测。

### K3【中】【代码实证】`metricsBySize` 无界增长（M607 F2-a 复测确认，本轮升级为可修项）

- 位置：`src/air-font/font-shaper.mjs:517,525,577,617`：`faceRec.metricsBySize` 为 per-face `Map<sizePx,metrics>`，每新字号 `set` 一项且 `_ensureFaceSize` 命中缓存后不更新插入序，无上限、无淘汰；`openFace` 可无限登记新 face（`:645`）。调用方以浮点字号流（缩放动画逐帧字号）驱动时条目数 = 互异字号数，线性泄漏且每次查询仍走 `_ensureFaceSize` 的 wasm 状态机比对（命中缓存直接返回，O(1)）。
- 对照：`text-layout.mjs:348,364` 的 advance/kern 备忘为单次 `layoutText` 内 Map（随调用释放）；`font-faces.mjs:439,479` 的 chainCache 有 `CHAIN_CACHE_LIMIT=512` 清空式上限；`browser-glyph-rasterizer.mjs:64` 的 raster 缓存同样无界（上游，非本作用域，登记）。
- **本作用域可修（是，加法式）**：`metricsBySize` 命中时 Map 序刷新（delete+set 实现 LRU 触摸），写入超上限（默认 64/face，可经构造选项覆盖）时淘汰最旧项；`dispose()` 已清 faces（`:994-1005`），淘汰不改已返回 metrics 对象引用。M630 已修 + 回归测（mock exports 计 `fs_parse_face` 调用次数钉死淘汰/命中）。

### K4【低】【代码实证】atlas 裸 cp 回查与淘汰选页为线性扫描（anti-quadratic 登记）

- 位置：`glyph-atlas.mjs:641-643`（`lookupRecord` 未命中精确键时扫全表找首个同 cp）、`:550-556`（`pageOldestUse` 对每页扫全表）、`:537-539`（淘汰时对每页各扫一次 → O(pages×glyphs)）。
- 评估：字形总量受 `maxPages×pageArea` 与字号集约束，常规规模线性项可接受；但四相位使同 cp 记录数 ×4，裸 cp 回查恒误中 p0（见 K1）。建 cp→记录索引需改 `recordGlyph/clearDynamicPage/clear` 三处一致性，超单点修复；登记为后续索引化项（与 K1 的相位精确查并行收益）。**本作用域可修（否，暂缓）**。

### K5【低】【代码实证】M603 H3/H4/H5 复测仍在（登记，不扩围）

- `buildRasterRequests`（`atlas-plan.mjs:533`）对残缺条目静默产归零坐标、`resolveGlyphQuad`（`:499-508`）坏 index 静默线性扫、`createAtlasFromManifest`（`:606-611`）不复核声明 `glyphCount/pageCount`——三项 M603 已登记，本轮复测代码未变；统一校验层（`validateAtlasManifest`）仍为建议，未做（契约决策面大，见后续建议 2）。**本作用域可修（否）**。

### K6【低·文档】【代码实证】`emitGlyphQuads` 的 `advanceMissing` 死参数

- 位置：`glyph-atlas.mjs:926,1002`：解构默认值恒 `false` 且缺字分支两路均 `continue`，无任何行为差异；全仓仅此两处。属历史遗留空转柄，删除需先确认无外部透传（`air-runtime` 等经裸对象透传时无害）。登记，不删（删属签名变更）。

## 已修（M630，三项，均严格在本作用域、导出签名向后兼容）

1. **K1** `src/air-font/glyph-atlas.mjs`：`emitGlyphQuads` 增 `phases` 选项（默认 1，行为逐字不变）；`phases:4` 时按 pen 量化选相位、以 `|p{phase}` 后缀键精确查（显式 key/keyResolver 路径不变），缺相位字形仍 missing 不回退它相位。`fontKeyCandidates` 增相位候选仅在相位模式下生成。`src/air-font/index.mjs` 无新导出（选项面）。
2. **K2** `tools/air-font-bake/atlas-plan.mjs`：`normalizeWeight/Style/Family` 与 atlas `fontFields` 同口径（`bold→700`、`normal→400`、style trim+小写+首词、family trim），canonical 输入输出逐字不变；`fontKey.style/weight/family` 与 `keyPrefix` 同步归一。
3. **K3** `src/air-font/font-shaper.mjs`：`metricsBySize` LRU 触摸 + 每 face 默认上限 64（构造选项 `metricsCacheLimit` 可覆盖，`0` 表示不限）；淘汰最旧项，已返回对象不变。

## 后续任务建议（均不在 M630 作用域内直接动）

1. **像素烘焙器（承 M589 G5 / M603 H2）**：manifest + 字体 → 各页像素回填；`createAtlasFromManifest` 可增可选 `pageData` 注入面。
2. **统一 manifest 校验层（承 M603 H3/H4/H5、本文 K5）+ 运行时相位接线**：`validateAtlasManifest` 共用；`air-runtime`/`font-engine` 侧把 bake 的 `phases` 与 `fontKey` 传入 `emitGlyphQuads`（跨模块，本轮只在 atlas 侧开加法面）。
3. **atlas cp 索引化（K4）**：`cp→record` 索引替代全表回查与逐页扫描，含四相位记录的确定性选择。
4. **charset→subset→plan 编排入口（承 M589 G6）** 与 **raster 缓存上限（K3 对照面，上游）**。

## 证据与复现

- 基线：`node --test test/air-font/*.test.mjs test/air-font-bake/*.test.mjs` → 199 pass / 0 fail / exit 0（M630 开工实跑，Node v24.15.0）；目录形参在 Node24/Windows 报 MODULE_NOT_FOUND，须 glob。
- K1 复现：4 相位手写 manifest → `createAtlasFromManifest` → `emitGlyphQuads({font})` quads=0、无 font 命中 p0（`out/m630-air-font-atlas/probe.mjs` 实跑输出）。
- K2 复现：bake raw 键 `Sans|bold|NORMAL|16|65` → 运行时 `weight:700/style:'normal'` 与 `bold/NORMAL` 两路 emit 均 0；`getGlyph(65)` 裸回查可达（同 probe）。
- K3 复现：`metricsBySize` 代码审查（`:517,525,577` 无上限/无触摸）+ 对照 `font-faces.mjs:439` 上限先例；淘汰行为以新测 mock 计数钉死。
- 变异齿：回退任一修复即对应新测转红（M630 实测，见提交说明）。
- 未证实待验：浏览器/真机像素面未测；烘焙器像素面与运行时相位接线未实现；本报告与修复均为纯 Node 层（符合 mission 纪律）。
