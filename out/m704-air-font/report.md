# M704 air-font remaining gaps from M691

基线：worktree `wt-704`，分支 `feat/air-font-remaining-gaps-from-m691`（Tower 基点 `tower-base-20261224`，开工 HEAD `3eaf5b6a`）。
范围：`audit/src/air-font/**`、`audit/test/air-font/**`、`audit/out/m704-air-font/**`。纯 Node 20+ 验证（实测 Node `v24.15.0`），未启 Chrome、未跑 cargo、未跑 `npm install`。
行号口径：路径相对 `audit/`，行号为修复后工作树；`src/` 行号基准为本地分支 tip。

## 确认缺口与修复

### 1. UAX #14 NS/CJ 禁起行表与 Unicode 18.0 LineBreak.txt 漂移【中】【代码实证】

- 位置：`src/air-font/text-layout.mjs:131`（`NONSTARTER_RANGES`）、`:77`（`isCjkCodePoint`）。
- 对照最新 `https://www.unicode.org/Public/UCD/latest/ucd/LineBreak.txt`（**LineBreak-18.0.0.txt, 2026-08-07**）逐项核对：
  - M691 表把 **U+3006/U+3007（ID）与 U+3031–U+3034（ID）** 误当 NS，禁掉了合法起行；U+3035 实为 CM（附着前字，保留为不可起行）。
  - 漏掉的 NS 类：U+17D6、U+203C–203D、U+2047–2049、U+301C、U+303B–303C、U+309B–309C、U+309D–309E、U+30A0、U+A015、U+FE13–FE14、U+FE54–FE55、U+FF1A–FF1B、U+16FE0–16FE3、U+16FF2–16FF3、U+1F679–1F67B；U+FF64 为 CL（闭合标点）同样不可起行。
  - 漏掉的 CJ 条件小假名（取 M691 已定的严格禁起行侧）：U+1B132、U+1B150–1B152、U+1B155、U+1B164–1B168。
  - `isCjkCodePoint` 未覆盖 U+31F0–31FF（片假名语音扩展）、U+16FE0–16FF6（西夏/女书重复符、扬琴记号）、U+1B000–1B16F（变体假名/假名扩展/小假名扩展）。
- 修前 probe（provider 每字 10px、maxWidth 15）：`中\u301c中`、`中\u303b中`、`中\u309b中`、`中\u30a0中` 均断成 3 行，NS 单独起行；`中\u1b132中`（正确构造）同样可起行且 `isCjkCodePoint(0x1B132)===false`【代码实证】。
- 修复：按 Unicode 18.0 NS 全表 + CJ 严格档 + U+3035(CM) + U+FF64(CL) 重建升序区间表（保持 O(1)/早退线性扫描语义不变）；`isCjkCodePoint` 加法式补三组区间；导出谓词 `isProhibitLineStart`/`isProhibitLineEnd` 语义未改。
- 修后 probe：`中\u301c中`→`["中〜","中"]`；U+303B/303C/309B/30A0/1B132 均不单独起行；`中\u3006中`→`["中","〆","中"]`、`中\u3031中`→`["中","〱","中"]`（ID 恢复可起行）【代码实证】。
- 回归：更新 `test/air-font/m691-font-gaps.test.mjs` 移除误列的 U+3031（保留 U+3035 CM）；新增 `m704` 全表逐码点测试（含折叠空格拉回）。

### 2. `text-transform: capitalize` 在字素簇内延伸符处误断词【中】【代码实证】

- 位置：`src/air-font/text-layout.mjs:257`（`applyTextTransform`）。
- 修前 probe：`applyTextTransform('a\u0301b','capitalize') === 'A\u0301B'`（组合记号被当作词分隔符重置 `atWordStart`）；变体选择符 U+FE0F、ZWJ U+200D 同类。
- 修复：依赖已有 `isGraphemeExtend(cp)`，簇内延伸符仅原样输出、不重置词首状态；修后 `'a\u0301b'→'A\u0301b'`、`'a\u0301 b\u0301c'→'A\u0301 B\u0301c'`，既有 `'hello world-foo'→'Hello World-Foo'`/大小写模式不变。`layoutText` 的 `visualText`/`line.text` 同步正确。

### 3. `font-variant-numeric` 等 longhand 字段未透传 provider face【低】【代码实证】

- 位置：`src/air-font/text-layout.mjs:490`（`makeMetricReader` face 构造）、`:523`（透传键列表）。
- 现状：M691 已透传 `fontVariant`/`fontFeatureSettings`/`fontVariationSettings`/`fontSynthesis`，但上游 `air-style/resolver.mjs` 实际解析并记录的是 `fontVariantNumeric` 关键词数组（`render-plan.mjs` 也只挂 item 元数据），该字段在 layoutText 被丢弃。
- 修复：在有值时原样透传 `fontVariantNumeric`、`fontVariantCaps`、`fontVariantLigatures`、`fontVariantPosition`、`fontVariantEastAsian`、`fontVariantAlternates`；字段缺省时仍不新增任何 face 键（M691 旧键集测试原样通过）。仅透传不伪造度量/字形，真 GSUB/fvar 整形仍需 Rust shaper（见 follow-up）。

### 4. glyph-atlas K4：裸 cp 回查与 LRU 淘汰为全表线性扫描【低】【代码实证】

- 位置：`src/air-font/glyph-atlas.mjs:324`（新索引状态）、`:381`/`:391`（索引维护）、`:697`（`lookupRecord`）、`:600`（`pickEvictionVictim`）、`:619`（`clearDynamicPage`）。
- 存量登记：M630 K4、M644 F2（`裸 cp 线性回查 + pageOldestUse 逐页全扫`）复核仍在；`lookupRecord` 每次回查扫 `glyphs.values()`，淘汰时对每个候选页各扫全表 → O(pages×glyphs)。
- 修复（加法式，不改对外 API/语义）：新增 `cpIndex: Map<codePoint, Set<key>>` + `keyOrder: Map<key, seq>`，按 glyphs 插入序返回首个同 cp 记录；键重录且 cp 变化时同步迁出/迁入并保留原 Map 序位；`clearDynamicPage`/`clear` 同步清理；`aliases` 清理改用 Set 判断；淘汰改单趟扫 `glyphs` 求每页最小 `lastUsed` 后按 pages 序选 victim（平局取页序在前者，与旧实现一致），O(glyphs+pages)。
- 回归：新增测试覆盖重复 cp 插入序、`getGlyph('A')`/`hasGlyph('A')` 回查、preset 重录改 cp 后索引迁移、`clear()` 清空、两页满载 `evict-lru` 淘汰最旧页且被淘汰页记录从索引移除（5 记录保留）。

## 验证（真实退出码）

- 修前基线（`audit/` 下）：`node --test test/air-font/*.test.mjs` → **191/191 pass，exit 0**【代码实证】。
- 修后同一命令 → **198/198 pass，exit 0**（新增 `test/air-font/m704-font-gaps.test.mjs` 7 项）；新文件单独跑 **7/7 pass，exit 0**【代码实证】。注：默认并发下首次整目录跑曾有两个既有墙钟齿测试（M678 RI 比例、M569 32k 空格耗时）抖动转红；隔离复跑 m678 **12/12 pass**、整目录重跑 **198/198 pass** 均 exit 0，与本次新增逻辑无对应（非本次新增断言）。
- 下游直接消费方只读回归（`audit/` 下实跑，均 exit 0）：`node --test test/air-assembly/*.test.mjs test/air-font-bake/*.test.mjs test/air-render/*.test.mjs` → **443/443 pass**；`node --test test/air-runtime/*.test.mjs test/air-layout/*.test.mjs` → **721/721 pass**【代码实证】。
- 变异齿（`out/m704-air-font/.mutcheck` 隔离副本，跑后已删除）：基线 exit 0；分别移除 `fontVariantNumeric` 透传、短路 capitalize 的 `isGraphemeExtend`、把 NS 区间 0x301C 挪走、去掉 cp 索引 `keys.add` → 新测试 **4/4 转红（exit 1）**【代码实证】。
- 卫生：新测试经 `assertInvariants` 校验 `line.text === glyph chars`、宽度求和、glyph.x 相对笔位；仅改 scope 内 4 个源码/测试文件 + 本报告；`src/air-font` 零 `node:` 导入；文件 LF；未提交 probe/临时副本。

## 跨 scope follow-up（不在 M704 修改范围，已记录/维持）

1. **`wordSpacing` 运行时接线（复核仍在）**：`src/air-runtime/runtime.mjs` `layoutOptionsFor` 只传 `letterSpacing`、`src/air-assembly/font-engine.mjs` `measureText` 同样丢弃 `wordSpacing`；M678 G10 已以 `tower.finding` 登记，此处不重复登记，待 air-runtime/air-assembly scope。
2. **variant 字段上游接线与真整形**：`air-style/resolver.mjs` 已解析 `fontVariantNumeric`、`render-plan.mjs` 挂在 item 元数据，但 runtime/air-assembly 调 `layoutText` 时尚未把该字段放进 `font` 描述（air-font 侧现已可接收透传）；真正 GSUB 特性/fvar 轴仍需 Rust shaper ABI + wasm 重编 + bake/图集键维度。
3. **`font-synthesis` 伪粗/伪斜**：需 air-style 解析 + 宿主栅格化变换/合成态缓存键（M678 G9）。
4. **CJ 宽松模式**：当前按 M691 定案取严格禁起行；若产品需要非日式宽松断行，由上层传选项并在 air-font 侧透传。
5. **其他登记项**：软连字符 U+00AD 跨行插入可见连字符字形、泰/老挝 SARA AM letter-spacing 分解（依赖 GSUB）、斜体角度最近面选（M607 F3-b）、`tools/air-font-bake` 统一 `validateAtlasManifest`（M630 K5）与 `advanceMissing` 死参数清理（M630 K6，本任务确认全仓无调用但未改签名）。

## 修改文件

- `audit/src/air-font/text-layout.mjs`：NS/CJ 表与 CJK 区间更新、capitalize 延伸符修复、variant longhands 透传。
- `audit/src/air-font/glyph-atlas.mjs`：cp 索引/插入序、单趟 LRU 淘汰、淘汰/清理同步。
- `audit/test/air-font/m704-font-gaps.test.mjs`（新增 7 项）。
- `audit/test/air-font/m691-font-gaps.test.mjs`：移除误列 U+3031（2 行变更）。
- `audit/out/m704-air-font/report.md`：本报告。
