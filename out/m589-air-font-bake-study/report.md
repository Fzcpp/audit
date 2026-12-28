# M589 air-font-bake gap study（离线字体烘焙管线与 4 相位图集运行时就绪度）

基线：`tower-base-20261224` @ `c043c4e2`；范围：`tools/air-font-bake/`（`atlas-plan.mjs` 612 行、`charset.mjs` 372 行、`subset.mjs` 347 行、`index.mjs` 15 行）+ 其单测（41 项）+ 只读上游 `src/air-font/glyph-atlas.mjs`、`src/font-shaper-rs/index.mjs`。全仓 grep `air-font-bake|planGlyphAtlas|resolveGlyphQuad|extractCharsetFromSite|buildSubsetCommand` 仅命中本目录与本目录测试【代码实证】：当前无外部调用方，运行时消费面 = 本模块导出的纯函数族。

## 管线地图（离线烘焙 → 运行时消费）

1. **charset 采集**（`charset.mjs`）：`extractCharsetFromSite` 递归扫 `.html/.js/.mjs/.css/.json`，跳过 symlink、`node_modules`/`.git`、二进制（含 NUL）、非 UTF-8、超 `maxFileBytes` 文件；恒并入 ASCII 95 可打印字符；`normalizeCharset` 把任意形状输入（数组/Set/字符串/`{codePoints}`/`{chars}`/任意可迭代）归一为升序唯一标量序列。
2. **subset 规划**（`subset.mjs`）：`buildSubsetCommand`/`buildInstancerCommand`/`buildSelftestCommand` 只产 argv 数组（`shell:false`、无 shell 元字符）；`runCommand` 经注入 runner 执行并规范化结果；`checkFontRedistribution` 落 M510 守卫（distribution 仅 fsType==0，local-pixel-parity 恒不可分发）。
3. **atlas-plan 规划**（`atlas-plan.mjs:155 planGlyphAtlas`）：真实 shaper wasm（`fs_glyph_bbox` 墨迹包围盒 + `fs_advance_of`）× `createGlyphAtlas` shelf 打包器（含 2×padding 分隔），产确定性 manifest（`schema=air-font-bake/atlas-plan/1`，codePoint/phase 升序、无时间戳/路径）：渲染几何为设备像素、CSS 侧 `ascentPx/descentPx/lineHeightPx` 按 sizePx 口径；墨迹公式 `inkLeft=floor(xMin*scale+phaseShift)`、`bearingX=inkLeft-padding`、`baseline=inkTop+padding`；无轮廓字形 0×0 空 cell 保留 advance；未映射码点入 `missingCodePoints` 不崩溃。1 相位 / 4 相位（0/0.25/0.5/0.75 设备像素）两档，`selectPhase` 按 `q=round(penX*4)` 量化。
4. **运行时消费辅助**（同文件）：`indexAtlasManifest` [`codePoint|phase` → entry 的 Map]、`resolveGlyphQuad`（选相位→图集条目+屏幕 quad，缺字返 null）、`buildRasterRequests`（逐条目栅格请求：cell 内笔位/基线）、`createAtlasFromManifest`（按 manifest 的 key/坐标/UV/度量经 `loadPresetPage` 重建预置图集）、`stringifyAtlasPlan`（稳定键序序列化）。运行时不再 `measureText/fillText` 的口径在规划层成立，但像素栅格化烘焙器本身不在本模块（见 G5）。

## 已实证就绪度（正向结论，勿重做）

- 定向基线：`node --test test/air-font-bake/*.test.mjs` **41/41 pass，exit 0** 1.3s 内（Node 20 口径）【代码实证，M589 实跑】。
- 墨迹几何逐项对拍：单测以公式手算值钉死 A/V/中三字形 w/h/bearing/baseline/advance/UV、dpr=2 拓扑、4 相位左界 `floor` 翻转与右界 `ceil` 拓扑、shelf 无重叠（每侧扩 padding）、spill 第 2 页坐标、0×0 空字形（空格）与 missing 分离（`atlas-plan.test.mjs:75-567`）【代码实证】。
- 确定性：两次规划 `JSON.stringify` + `stringifyAtlasPlan` 逐字节一致，键序数组序钉死，无 timestamp/路径词（`:367-425`）【代码实证】。
- subset argv 精确契约（M510 六标志、name IDs/languages、drop-tables、font-number、shell 元字符拒收）与再分发守卫（fsType 矩阵、YaHei 0x8 拒收、local 恒 `nonRedistributable`）均有逐值单测（`subset.test.mjs` 全文）【代码实证】。
- charset 排序/去重/代理对按码点/ASCIIAdded 计数/maxFileBytes/控制字符过滤均有单测（`charset.test.mjs` 全文）【代码实证】。
- 结构化错误：`AtlasPlanError`（invalid-phases/max-pages/glyph-too-large/missing-wasm/font-parse-failed…）、`CharsetError`、`FontPolicyError` 三族 code/errorCode 对齐，非法输入（含 undefined/null/空字符串/混合类型）均有拒收单测【代码实证】。

## 确认缺口

### G1【中】【代码实证】orphan page 字形在 `createAtlasFromManifest` 静默丢失

- 位置：`atlas-plan.mjs:575-580`（byPage 收集）+ `:581-608`（仅遍历 `manifest.pages` 调 `loadPresetPage`）。
- 实证：构造 manifest（pages=[0]，glyphs 含 page=9 的 B）→ 重建图集 `size=1`、`getGlyph('T|66')===null`，而 `indexAtlasManifest`/`resolveGlyphQuad` 仍命中 B。同一 manifest 两条运行时路径结论相反，调用方无任何报错信号。
- 现行 `planGlyphAtlas` 自身不会产出这种 manifest（页必经 `atlas.getPages()` 登记），故触发面是**手写/跨版本/被裁剪过的 manifest**（运行时从磁盘/网络加载的正是这类输入）。
- **本作用域可修（是）**：`createAtlasFromManifest` 遍历前校验每个 glyph.page ∈ pages 集合，孤儿条目抛结构化 `AtlasPlanError`（code=`invalid-option`，附 codePoint/key/page/option=`'pages'`），签名与合法语义不变。M589 已修 + 1 个 test()（见「已修」）。

### G2【中】【代码实证】`normalizeCharset` 对循环引用输入递归爆栈

- 位置：`charset.mjs:53-83 collectCodePoints`（无 visited 集）。
- 实证：`cyc=[65]; cyc.push(cyc)` 与 `{codePoints:[…]}` 自引用经 `normalizeCharset` 均抛 `RangeError: Maximum call stack size exceeded`（非结构化错误、无定位信息）；而共享子数组（DAG，非循环）正常返回 `[67,68]`【代码实证，M589 实测】。
- 触发面：`normalizeCharset` 是 `planGlyphAtlas`（`atlas-plan.mjs:177`）、`unionCharsets`、`charsetFromText`、`codePointsToString` 的共同入口；`extractCharsetFromSite` 的结果对象 `{codePoints,chars}` 及其**自引用变体**都流经此处。消费方若从未受信 manifest/JSON 侧构造输入，循环引用真实可达。
- **本作用域可修（是）**：`collectCodePoints` 增加 `seen` 集（仅对容器对象去重进入中状态），循环一律跳过、不抛错，其余语义（顺序无关、升序去重）不变。M589 已修 + 1 个 test()（含 6 处断言场景，见「已修」）。

### G3【低·文档/语义】【代码实证】`resolveGlyphQuad` 的 `index` 参数坏 Map 静默退化为线性扫描

- 位置：`atlas-plan.mjs:499-508`：`index instanceof Map` 才走索引，否则线性扫 `manifest.glyphs`（O(n)）。
- 现象：传错非 Map（如 `[]`、普通对象）静默全表扫描而非报错；大 manifest 下成性能陷阱且无信号。反面是健壮性（不会误杀）。单测只覆盖 Map 与 null 缺省（`:631-632`）。
- **本作用域可修（是，但需取舍）**：严格化（非 null 非 Map 抛 TypeError）与宽容（保持现状）二选一属 API 契约决策；M589 未改，见「后续任务」。

### G4【低】【代码实证】`buildRasterRequests` 对残缺 glyph 条目静默产出归零坐标

- 位置：`atlas-plan.mjs:538-551` 直接读字段并 `n0` 归一（`n0` 把非有限值归 0）：残缺条目（缺 bearingX/baseline 等）实测 `penCellX=0`、`baselineCellY=0`（非有限值被 `n0` 归零，非 NaN 亦非 `padding+phaseOffset`），缺失的 `cellWidth/cellHeight/advancePx` 原样保留 `undefined`，整条请求不报错。对**本模块产出**的 manifest 无影响（字段齐全）；对外部手写 manifest 是静默错误坐标。
- **本作用域可修（否，暂缓）**：校验需先决定必填字段清单并统一 `indexAtlasManifest/resolveGlyphQuad/createAtlasFromManifest` 三处契约，超出单点修复；建议随 G3 合并做 manifest 输入校验层（`validateAtlasManifest` 新导出，见后续）。

### G5【高·结构性】【代码实证】像素栅格化烘焙器缺席（规划就绪 ≠ 烘焙就绪）

- 位置：`atlas-plan.mjs:6-7` 明示「实际像素栅格化由后续烘焙器按 manifest 执行」；`buildRasterRequests` 只给请求列表；`createAtlasFromManifest` 重建的 preset 页像素缓冲为零（`loadPresetPage` 未传 `data`，见上游 `glyph-atlas.mjs:621` 附近经 `makePage` 生成零缓冲）。
- 结论：4 相位 output 的**规划/坐标/UV/度量面已可被运行时直接消费**（`resolveGlyphQuad` + preset 图集查询），但**像素面尚无烘焙器**——manifest 落盘后没有代码把字形墨迹写进各页 `data[]`。这是管线下一环的整块工作，非局部修补，**不在本作用域**。

### G6【中·结构性】【代码实证】charset → subset → plan 无编排入口

- `charset.mjs`（采集）/`subset.mjs`（命令规划）/`atlas-plan.mjs`（规划）各自完备，但无一处把「扫 site → 写 charset.txt → 跑 pyftsubset → 规划 manifest」的顺序与 fsType 守卫串起来；`index.mjs` 仅 re-export。调用方每次需自行编排（且易漏 `checkFontRedistribution` 与 `--text-file` 一致性）。属新增编排层，**不在本作用域**，见后续建议。

### G7【低】【代码+实证】`planGlyphAtlas` 的 `shaper` 资源无显式释放面

- `loadFontShaper` 返回的 shaper（wasm 实例）在循环后无 dispose/close 调用点（`atlas-plan.mjs:182-209` 之后全文无释放）；其内存随 GC。离线一次性规划可接受；若编排层（G6）长期复用进程，值得约定生命周期。**不在本作用域**（释放 API 属上游 `font-shaper-rs` 契约）。

## 已修（M589，两项，均严格在本作用域、向后兼容）

1. **G2** `charset.mjs`：`collectCodePoints(input, out, seen)` 递归进入集防环；新增测试覆盖循环数组、循环 `{codePoints}`、循环 `{chars}`、共享 DAG 不变、深度嵌套。
2. **G1** `atlas-plan.mjs`：`createAtlasFromManifest` 校验 orphan page 条目并抛 `AtlasPlanError`（`invalid-option` + codePoint/key/page/option=`'pages'`）；合法 manifest 输出逐字节不变。注：`pages[].pageIndex` 须与 `loadPresetPage` 的顺序分配一致（现行产出恒为连续 0..N-1）；手写非连续 `pageIndex`（如仅声明 pageIndex=2）时孤儿检查可通过、但重建物理页与 `quad.pageIndex` 不一致，属后续 manifest 校验层范畴（见建议 3）。
   - 新增 2 个 test()（`charset.test.mjs` 1 个含 6 处断言场景、`atlas-plan.test.mjs` 1 个含孤儿拒收与合法不变两场景），定向套件 41→43 项、既有 41 项全绿；变异齿：回退任一修复即对应新测转红（已实测，见提交说明）。

## 后续任务建议（按优先级，均不在 M589 作用域内直接动）

1. **烘焙器（G5）**：新 mission 实现「manifest + 字体 → 各页像素」的栅格化执行器（复用 `buildRasterRequests` 的 penCellX/baselineCellY），验收以页 `data[]` 非零墨迹像素与 `createAtlasFromManifest` 后 `getPages()[i].data` 对拍为准。
2. **编排入口（G6）**：在 `tools/air-font-bake/` 新增 driver（scan→writeCharsetTextFile→fsType 守卫→buildSubsetCommand/runCommand→planGlyphAtlas→写 manifest），以注入 runner 测试编排顺序与守卫前置。
3. **manifest 输入校验层（G3+G4）**：统一 `validateAtlasManifest`（pages/glyphs/phases/必填字段/orphan 检查），供 `resolveGlyphQuad/indexAtlasManifest/buildRasterRequests/createAtlasFromManifest` 共用；`index` 非 Map 的严格化与否在此一并拍板，并同步更新四处 JSDoc；`pages[].pageIndex` 的连续性（与顺序加载位置一致）也应在这一层约束。
4. **shaper 生命周期（G7）**：与 `src/font-shaper-rs` 契约一起约定 dispose 语义后再接编排层。

## 证据与复现

- 基线：`node --test test/air-font-bake/*.test.mjs` → 41 pass / 0 fail / exit 0（M589 开工实测）。
- G1 复现：手写 manifest（pages=[0]+page=9 字形）→ `createAtlasFromManifest` 静默丢弃（size=1），`resolveGlyphQuad` 仍命中（M589 实测输出见提交说明）。
- G2 复现：`normalizeCharset([65, self])` / 自引用 `{codePoints}` → `RangeError` 爆栈（M589 实测）；修复后回归新测钉死。
- 未证实待验：烘焙器像素面（G5）、编排层端到端（G6）均未实现、未跑浏览器/真机；本报告只就纯 Node 规划层与运行时纯函数层下结论。
