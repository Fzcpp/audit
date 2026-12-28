# M607 air-font follow-up study（M586 F1–F4：atlas 淘汰/打包、metric cache、italic/oblique、文本 CJK）

基线：tower-base-20261224；范围只读审计 `audit/src/air-font/`（font-shaper 1017 行、glyph-atlas 992 行、text-layout 757 行）+ 定向测试（test/air-font/ 四文件）（test/air-font/ 四文件）。定向基线 `node --test test/air-font/*.test.mjs` **142/142 pass，exit 0**【代码实证，M607 实跑】。M586 的 G1–G6 已在本树合入（`test/air-font/m586-gaps.test.mjs` 10 项），本报告只登记其上 F1–F4 残差中仍可证实的部分。

## F1 atlas 淘汰与打包

- **已具备**：shelf 打包（`glyph-atlas.mjs:tryPlaceOnPage`）、`overflowPolicy:'evict-lru'` 整页淘汰（`:455-473`，非 preset 页按 `pageOldestUse` 选最久未用页，`fitsBlankPage` 前置校验保证失败插入不清空缓存）、页 `glyphCount` 精确记账（M586 G5）。
- **F1-a【中，代码实证】`hasGlyph` 不刷新 `lastUsed`，与头部契约「hasGlyph 与 getGlyph 完全一致」矛盾**：`getGlyph` 在命中时 `rec.lastUsed = ++clock`（`:566-571`），`hasGlyph` 只做 `lookupRecord !== null`（`:573-575`）。实证（两页满载、`evict-lru`、`maxPages=2`）：依次 `hasGlyph(a); hasGlyph(b)` 触摸最旧页两字形后插入新字形，旧页仍被整页淘汰（a/b 全灭）；而 `getGlyph(a); getGlyph(b)` 则正确改淘汰次旧页（c/d 灭、e 入）。任何「先查后用」的调用方（存在性预检）都会误判活跃度。
- **F1-b【低，代码实证】重复 `addGlyph` 同 key 不刷新 `lastUsed`**：`addGlyph` 命中已注册 key 时直接 `return publicGlyphInfo(existing)`（`:513-514` 附近），不更新时钟；实证同上：重复 `addGlyph(a); addGlyph(b)` 后插入新字形，最旧页仍被淘汰。与 F1-a 同根（命中路径未统一走「触摸」）。
- **打包残差（不修，低）**：shelf 按到达序摆放，长寿字形与大字形混排会留下行尾碎片；无 best-fit/skyline 升级面声明——属规划项，见后续建议。
- **本作用域可修（是）**：`hasGlyph` 命中与 `addGlyph` 命中已注册 key 时统一刷新 `lastUsed`（仅时钟增量，坐标/UV/计数逐字不变）。M607 已修 + 2 个 test()。

## F2 metric cache

- **已具备**：`text-layout` 的 `makeMetricReader` 按（固定 face 的）codePoint/(left,right) 备忘（`text-layout.mjs:advanceCache/kernCache`，M586 G3，1000+ 输入回归已在案）；`font-shaper` 按 `metricsBySize` 逐字号缓存度量元组（`font-shaper.mjs:523,575`）。
- **F2-a【低，代码实证】`metricsBySize` 无界但条目微小**：每 face 一个 `Map<sizePx, metrics>`，metrics 是 ~20 字段普通对象；字号由调用方驱动，无淘汰。泄漏面 = 「同一 face 被上千个互异字号查询」的人为场景，常规文本排版字号集极小。不修：引入逐出策略的收益不可测、且改动 `font-shaper` 冷路径风险高于收益；建议仅作后续卫生项（可选上限 + LRU 一行 Map 序）。
- **F2-b【低】advance/kern 无跨 `layoutText` 缓存**：每次 `layoutText` 新建备忘 Map，重复段落重复查 provider。属调用方复用面（provider 自带缓存即可），不在本层修。
- **结论：no-code**。

## F3 italic/oblique 匹配

- **已具备**（M586 G1）：样式偏好序 italic/oblique 互为次选、normal 兜底（`font-shaper.mjs:STYLE_PREFERENCE_ORDER:407-411`）+ CSS Fonts 4 字重桶，选面与注册序无关，`m586-gaps` P2-3 回归在案。
- **F3-a【中，代码实证】`oblique <angle>` 写法完全不进 oblique 桶**：`normalizeStyle` 只做 trim+小写（`:403-405`），`oblique 20deg` / `oblique 10deg` 原样保留；`stylePreferenceRank` 在偏好表里查不到该字符串 → rank=`order.length`（最差），与注册一个 `normal` 面请求 `oblique 20deg` 时反被选中。CSS Fonts 4 的 `font-style: oblique 20deg` 是合法输入，`openFace({style:'oblique 20deg'})` 与请求侧同遭此影响。
- **F3-b【低，残差】oblique 角度最近匹配未实现**：CSS 要求按角度距离选面（及合成斜体回退）；本实现只有三档桶。角度信息若在归一化时丢弃则无法后续排序——本修只把带角度写法归一到 `oblique` 桶（保住「斜体类」语义），角度最近选面仍登记为后续项（需 face 记录存角度 + 偏好序扩展，非局部一行）。
- **本作用域可修（是，F3-a）**：`normalizeStyle` 与 atlas 侧 `fontFields` 的 style 归一统一：以首个空白切分取关键字（`oblique 20deg`→`oblique`），其余写法逐字不变。两处同口径（`glyph-atlas.mjs` 的 `fontFields` style 行）。M607 已修 + 1 个 test()（≥3 场景）。

## F4 text layout CJK 缺口

- **已具备**（M586 G6 + M569 系列）：Ext G/H（U+30000–323AF）、Nushu（U+1B170–1B2FB）已识别为 CJK 可断行；kinsoku 行首/行尾禁则、pre-wrap 空白禁则、breaking 扫描全为 O(n) 预处理 + O(1) 查表。
- **F4-a【中，代码实证】Hangul Jamo（U+1100–11FF 及扩展 A/B U+A960–A97F、U+D7B0–D7FF）不识别、无断行机会**：`isCjkCodePoint`（`text-layout.mjs:56-69`）无 Jamo 区间。实证：6 个 Jamo（L·V·T·L·V·T，假 provider 宽 10）放入 `maxWidth=30` 容器 → 单行 60px 溢出、零断行（同文本换成已识别 CJK 码点则正常两行）。且简单地把整个 Jamo 区间标 CJK 会允许在 L|V、V|T 中间断行，把一个音节拆开——必须按 Unicode LB28（音节内不折、音节间可折）处理。
- **F4-b【低，代码实证】Tangut 构件（U+18800–18AFF）与 Tangut 部首（U+17000–187FF）不识别**：同为表意文字但 `isCjkCodePoint` 未含；与 F4-a 同修法（区间并入），组件与完整字形同属宽字形流，逐码点断行可接受（无 LB28 式绑定关系）。
- **不修登记**：半角片假名（U+FF66–FF9D）、全角拉丁——其断行语义随字体/语言而异，贸然并入 CJK 会改变既有拉丁词内不断行的行为，属独立拍板项。
- **本作用域可修（是）**：区间并入 Tangut 两区；Jamo 按 LB28 分类（L/V/T/LV/LVT）做音节内禁折、音节间允许折——在 `canBreakAtBoundary` 既有「组合记号与基字不分离」的相邻禁折规则旁加一层 Jamo 音节判断（`buildItems` 无需拆 item，glyph 仍逐码点产出，与现有组合记号处理一致）。M607 已修 + 2 个 test()（其一含 1000+ 输入线性齿），共 5 个新 test()。

## 已修汇总（M607，均严格在作用域内、导出签名与既有语义向后兼容）

1. **F1** `glyph-atlas.mjs`：`hasGlyph` 命中与 `addGlyph` 命中已注册 key 时刷新 `lastUsed`；未命中路径不变，坐标/UV/计数逐字不变。
2. **F3** `font-shaper.mjs` `normalizeStyle` + `glyph-atlas.mjs` `fontFields`：style 以首个空白取关键字桶（`oblique 20deg`→`oblique`），无空白写法逐字不变。
3. **F4** `text-layout.mjs`：`isCjkCodePoint` 并入 Tangut 18800–18AFF、17000–187FF、Hangul Jamo 扩展 A960–A97F/D7B0–D7FF；新增 Jamo 音节禁折/间折规则（LB28 简化：L·V·T·(T) 序列内禁折，音节边界可折）。既有 142 项全绿。

## 后续建议（均不在 M607 作用域内直接动）

1. **F1 打包升级**：best-fit/skyline 摆放 + 碎片率观测（`getStats` 已只报 usedPixels 粗口径）；改打包属行为变更，需先拍板收益口径。
2. **F2-b**：跨调用的 advance 级缓存应落在 provider 层（`createFontMetricsProvider`），避免 `layoutText` 持有用户可变状态；如立项需定义失效语义。
3. **F3-b**：oblique 角度最近选面——face 记录存归一角度、偏好序按 |Δangle| 排序，含合成 oblique 回退决策。
4. **F4 其余**：半角片假名/全角拉丁的 CJK 并入与否需语言学口径拍板后再做。

## 证据与复现

- 基线：`node --test test/air-font/*.test.mjs` → 142/142 pass，exit 0（M607 开工实测）。
- F1 复现：两页满载 `evict-lru` 图集 → `hasGlyph(a);hasGlyph(b)` 后加字，旧页仍被淘汰（getGlyph 对照组改淘汰次旧页），见提交说明探针输出。
- F3 复现：`style:'oblique 20deg'` 归一后仍是整字符串，偏好表 rank=3（最差）。
- F4 复现：Jamo 六连字放入 30px 容器得单行溢出、无断行（对照 CJK 码点两行）。
- 变异齿：任一修复回退即对应新测转红（M607 实测，见提交说明）。
- 未证实待验：浏览器/真机像素面未测；本报告与修复均为纯 Node 层（符合本 mission 纪律）。
