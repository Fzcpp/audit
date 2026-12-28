# M603 air-font-bake manifest validation and runtime adapter study

基线：`tower-base-20261224`（本 worktree HEAD `c0891c46`）；范围：`tools/air-font-bake/`（`atlas-plan.mjs` 624 行、`charset.mjs` 377 行、`subset.mjs` 347 行、`index.mjs` 15 行）+ 单测 43 项 + 只读上游 `src/air-font/glyph-atlas.mjs`、`src/air-assembly/atlas-tracker.mjs`。全仓 grep 确认无外部调用方【代码实证】：运行时消费面 = 本模块导出的纯函数族（`resolveGlyphQuad`/`indexAtlasManifest`/`buildRasterRequests`/`createAtlasFromManifest`）+ 上游图集 `emitGlyphQuads`。

## 管线地图（规划 → 物化 → 运行时消费）

1. **规划**：`planGlyphAtlas`（`atlas-plan.mjs:155`）以真实 shaper wasm 墨迹盒 + shelf 打包产确定性 manifest（`pages[].pageIndex` 为 `atlas.getPages()` 顺序号，恒 0..N-1；`glyph.page=info.pageIndex`，见 `:363,384-390`）【代码实证】。
2. **物化桥**：`createAtlasFromManifest`（`:565`）校验 orphan（M589 G1 已修，`:569-578`）后按 `manifest.pages` 数组序逐页 `loadPresetPage`；上游 `makePage` 按 `pages.length` 顺序分配物理 `pageIndex`（`glyph-atlas.mjs:238`），preset 页永不被动态淘汰（`:439,460`）【代码实证】。
3. **运行时消费**：`resolveGlyphQuad` 直接把 `glyph.page` 当 `quad.pageIndex` 返回（`:515`）；`emitGlyphQuads` 按 key 查 `getGlyph` 返回物理 `info.pageIndex`（`glyph-atlas.mjs:935`）；`atlas-tracker` 以 `atlas.getPages()` 为页事实源并校验 `page.data` 字节长（`atlas-tracker.mjs:40,76`）【代码实证】。
4. **像素面**：规划层无栅格化器（M589 G5）；`createAtlasFromManifest` 重建的 preset 页 `data` 为零缓冲（实测 65536 B 全零），几何/UV/度量面可直接消费，像素面须由后续烘焙器回填或运行时栅格化【代码实证，M603 实测 E5】。

## 已实证就绪度（正向结论，勿重做）

- 定向基线：`node --test test/air-font-bake/*.test.mjs` **43/43 pass，exit 0**（Node v24.15.0）【代码实证，M603 实跑】。
- M589 两项已修确认在位：charset 环引用防环（`charset.mjs:66-69`）与 orphan 字形结构化拒收（`atlas-plan.mjs:569-578`），回归测在位（`atlas-plan.test.mjs:694`、`charset.test.mjs:216`）【代码实证】。
- 合法 manifest（规划自产，`pageIndex` 恒连续）全链一致：重建坐标/UV/度量逐项对拍、`resolveGlyphQuad` 与 `emitGlyphQuads` 页号一致（E5 实测 quad 与重建 info 一致）【代码实证】。
- preset 页永不淘汰、像素缓冲引用稳定，满足运行时按页分组上传与脏矩形跟踪的前置契约【代码实证】。

## 确认缺口

### H1【中】【代码实证】`pages[].pageIndex` 无连续性校验，非连续声明被静默重映射

- 位置：`atlas-plan.mjs:569`（仅建集合查 orphan）、`:593-620`（按数组序 `loadPresetPage`，不比对声明 `pageIndex` 与物理序位）。
- 实证（M603 probe）：仅声明 `pageIndex=2` 的 manifest 重建后字形物理页=0，而 `resolveGlyphQuad` 报 `pageIndex=2`（`agree:false`）；重复声明 `[0,0]` 时字形被静默移到第二物理页；间隙 `[0,2]` 与乱序 `[1,0]` 同理页号漂移。同一 manifest 两条运行时路径结论相反，且 `atlas-tracker` 按物理页校验使声明页与实际页错位后像素上传对象错位、坐标仍「看似正常」【代码实证】。
- **本作用域可修（是）**：`createAtlasFromManifest` 增加顺序校验——`pages[i].pageIndex === i` 对全部页成立（规划自产恒满足），否则抛 `AtlasPlanError`（`invalid-option`，附 `pageIndex`/`expectedPageIndex`/`position`）。合法 manifest 输出逐字节不变；与 orphan 检查正交（orphan∈集合外，连续性查序位）。M603 已修（见「已修」）。

### H2【中·结构性】【代码实证】像素烘焙器缺席，运行时就绪度止于几何面（承 M589 G5）

- 位置：`atlas-plan.mjs:6-7` 明示栅格化由后续烘焙器执行；`buildRasterRequests`（`:533`）仅产请求列表；`createAtlasFromManifest` 不传 `data`（`:606-611`），preset 页零缓冲。
- 结论：`resolveGlyphQuad`/`emitGlyphQuads` 的 quad 几何与 UV 已就绪，但页 `data` 全零——直接上传即空白字形。适配器缺口定位为「manifest→像素」一环：需烘焙器按 `penCellX/baselineCellY`（`:551-552`）栅格化回填各页 `data[]`（或运行时 `addGlyphFromPlatform` 补绘），不在本作用域（需字体栅格后端/平台面）【代码实证】。

### H3【低】【代码实证】`buildRasterRequests` 对残缺条目静默产出归零坐标（承 M589 G4，复测确认）

- 位置：`atlas-plan.mjs:538-556` 直接读字段经 `n0` 归一：缺 `bearingX/baseline` 的条目实测 `penCellX=0`、`baselineCellY=0`，缺失 `cellWidth/cellHeight/advancePx` 原样 `undefined`，不报错。对规划自产 manifest 无影响；对手写 manifest 是静默错误坐标【代码实证，M603 实测 E6】。
- **本作用域可修（否，暂缓）**：必填字段清单需与 `indexAtlasManifest`/`resolveGlyphQuad`/`createAtlasFromManifest` 三处契约统一拍板（见后续建议 2），超出单点修复；H1 已在 `createAtlasFromManifest` 一处收紧，不连带扩围。

### H4【低】【代码实证】`resolveGlyphQuad` 坏 `index` 静默退化线性扫描（承 M589 G3，复测确认）

- 位置：`atlas-plan.mjs:499-508`：非 Map 的 `index`（实测传 `[]`）静默全表扫描命中，无信号；大 manifest 下成 O(n) 陷阱。反面是健壮性【代码实证，M603 实测 E7】。
- **本作用域可修（否，暂缓）**：严格化（非 null 非 Map 抛 `TypeError`）属契约决策，与 H3 的统一校验层一并拍板。

### H5【低】【代码实证】`createAtlasFromManifest` 对声明 `glyphCount`/页尺寸不复核

- 位置：`:606-611` 只用页 `width/height/format`，声明 `glyphCount` 与实际条目数、`pageCount` 与 `pages.length` 不一致时不报错；页尺寸非正值经上游 `toNonNegInt` 回退默认页尺寸而非结构化拒收。规划自产恒一致，故触发面同 H1（手写/跨版本 manifest）【代码实证】。
- **本作用域可修（是，但与 H1 同层）**：可在后续统一校验层补 `glyphCount`/`pageCount` 一致性；M603 只修 H1（页连续性），H5 登记待后续。

## 已修（M603，一项，局部、低风险、向后兼容）

- **H1** `createAtlasFromManifest`：逐页校验 `pages[i].pageIndex === i`（含非整数/负数/重复/间隙/乱序/稀疏页对象），违者抛 `AtlasPlanError`（code=`invalid-option`，附 `pageIndex`/`expectedPageIndex`/`position`/`option='pages'`）；校验在 orphan 检查之后、任何 `loadPresetPage` 之前执行，失败不产生半成品图集。合法（规划自产）manifest 输出逐字节不变。
- 新增 3 个 test()（连续性拒收矩阵含重复/间隙/乱序/仅高位/非整数，合法两页不变，稀疏页对象拒收）；定向套件 43→46 项全绿；变异齿：回退校验即新测转红（M603 实测，见提交说明）。

## 后续任务建议（按优先级，均不在 M603 作用域内直接动）

1. **像素烘焙器（H2）**：新 mission 实现「manifest + 字体 → 各页像素」栅格化回填（复用 `buildRasterRequests`），验收以页 `data[]` 非零墨迹与 `atlas-tracker` 字节长校验为准；`createAtlasFromManifest` 可增可选 `pageData` 注入面（签名加法式）。
2. **统一 manifest 校验层（H3+H4+H5）**：新增 `validateAtlasManifest` 导出，供 `indexAtlasManifest`/`resolveGlyphQuad`/`buildRasterRequests`/`createAtlasFromManifest` 共用：必填字段、`glyphCount`/`pageCount` 一致性、页尺寸正值、`index` 非 Map 严格化拍板，并同步四处 JSDoc。
3. **charset→subset→plan 编排入口（承 M589 G6）**：driver 串联采集→子集→规划→写 manifest，注入 runner 测试守卫前置顺序。
4. **shaper 生命周期（承 M589 G7）**：与 `src/font-shaper-rs` 契约约定 dispose 语义后再接编排层。

## 证据与复现

- 基线：`node --test test/air-font-bake/*.test.mjs` → 43 pass / 0 fail / exit 0（M603 开工实测，Node v24.15.0）。
- H1 复现：手写 manifest（`pages=[{pageIndex:2}]` + page=2 字形）→ 重建物理页=0 vs `resolveGlyphQuad` 页=2（M603 probe E1-E4）。
- H2/H3/H4 复测：preset 页 65536 B 全零且 quad 几何正常（E5）；残缺条目 `penCellX=0/baselineCellY=0`（E6）；坏 `index=[]` 静默线性命中（E7）。
- 未证实待验：像素烘焙器（H2）、编排端到端均未实现，未跑浏览器/真机；本报告只就纯 Node 规划层与运行时纯函数层下结论。
