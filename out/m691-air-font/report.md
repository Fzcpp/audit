# M691 air-font remaining gaps from M678 report

基线：worktree `wt-691`，分支 `feat/air-font-remaining-gaps-from-m678-report`（Tower 基点 `tower-base-20261224`，HEAD `4942ef20`）。
范围：`audit/src/air-font/**`、`audit/test/air-font/**`、`audit/out/m691-air-font/**`。纯 Node 20+ 验证（实测 Node `v24.15.0`），未启 Chrome、未跑 cargo、未跑 `npm install`。
行号口径：路径相对 `audit/`，行号为本分支修复后工作树（下文「改前」指 M678 报告登记时点）。
定向测试：改前基线 `node --test test/air-font/*.test.mjs` **184/184 pass，exit 0**；改后同一命令 **191/191 pass，exit 0**（新增 7 项）【代码实证】。注：`node --test test/air-font/**` 在本机 Node 24 下按目录模式多报 1 项 MODULE_NOT_FOUND（把目录当测试文件），故以 `*.test.mjs` 展开确认真实退出码。

## 四个登记缺口逐项定案

### 1. `font-variant` / `font-feature-settings` / `font-variation-settings`【中】【本作用域不可修（否），跨模块登记】

- 位置：`src/air-font/font-shaper.mjs:22-37`（14 个必需 `fs_*` ABI 无 GSUB feature 导出、无 fvar 轴设置导出）；`fs_check_shaping`（`font-shaper.mjs:36,958-971`）只返回 liga/contextual 支持布尔码；Rust crate `crates/audit-font-shaper/` 不在 scope 且本任务禁 cargo。
- 上游现状（只读核查）：`src/air-style/resolver.mjs:1803-1824` 已解析 `font-variant-numeric` 关键词数组侧记录；`src/air-runtime/render-plan.mjs:4311-4312` 仅挂 item 元数据。完整 `font-variant` 简写、`font-feature-settings`、`font-variation-settings` 在 air-style 无解析。
- 为何不在 air-font 内修：纯 JS 改 advance 不改字形替换等于伪造度量；伪造 `small-caps`（变大小 + 缩放）会解耦图集码点与绘制字符并破坏 `line.text === glyphs.map(g=>g.char).join('')` 契约。真落地需 Rust shaper ABI（GSUB tag 选择/fvar 轴）+ wasm 重编 + bake 键维度 + air-style 解析透传。
- **本作用域已做的一小步（是，已修）**：`layoutText` 的 `makeMetricReader` 现把请求方 `fontSpec` 上的 `fontVariant`/`fontFeatureSettings`/`fontVariationSettings`/`fontSynthesis` 原样透传到传给 `metricsProvider` 的 `face`（`text-layout.mjs` face 构造处），provider 可自行选真实 face/特性；缺省不新增键，face 键集向后兼容。伪造度量零发生（测试断言 advance 仍逐字来自 provider）。

### 2. `font-synthesis` 伪粗/伪斜【中】【本作用域不可修（否），跨模块登记】

- 位置：`src/air-font/font-shaper.mjs:447-464`（`pickBestFace` 静默选最近 face，请求 bold/italic 命中 400 normal 时无合成标记）；`getMetrics` 已在 M678 返回命中 face 的规范 `weight`/`style`（`font-shaper.mjs:812-815`），可供上层比较请求与命中差异；宿主栅格化器（`src/air-platform/browser-glyph-rasterizer.mjs`，scope 外）只按 `weight|style` 拼 canvas font 绘制一次，无斜切/加粗合成参数与缓存维度；air-style 全仓无 `font-synthesis` 解析。
- 为何不在 air-font 内修：在 `emitGlyphQuads` 加描边假装粗体会污染 `textStroke` 旁路；改 quad 坐标倾斜而 UV 不变会破坏像素采样。伪斜体应在栅格化或绘制变换矩阵层，伪粗体需 stencil/dilate 并在键中区分合成态。
- 已做：`fontSynthesis` 请求字段随 face 透传（见上），且 M678 的 `getMetrics` 规范化 weight/style 保留不变。跨模块落地登记为 follow-up scope（见文末）。

### 3. `word-spacing`【低】【模块内已正确（M678 已修），接线缺口在 scope 外】

- 模块内：`text-layout.mjs` 按 CSS Text 3 §7.1 叠加于 U+0020 与词分隔符（U+00A0/U+1361/U+10100/10101/U+1039F/U+1091F，`:107` 设置与 buildItems/覆盖步进/prefixWidth/buildRawLine 三处一致）；U+3000/U+2000–200A/制表符不加。本轮 probe 实证：NBSP 尾随不裁、NBSP 两侧 GL 禁折（`a NBSP b` 在 wordSpacing:20、maxWidth:19 下整行不拆）、负值与 `em` 字符串形态均正确【代码实证】。
- 缺口在调用方（scope 外，只读核查）：`src/air-runtime/runtime.mjs:1051-1072` `layoutOptionsFor` 只传 `letterSpacing` 不传 `wordSpacing`；`src/air-assembly/font-engine.mjs:674-679` `measureText` 同样丢弃。即使 air-font 支持，运行时排版与测量宽度也不带它（M678 G10 已以 tower.finding 登记，此处复核确认仍在，未重复登记）。
- 本轮动作：新增测试把上述边缘全部钉住（分隔符集合、NBSP 不裁/不折、负值、em），防回潮；接线修复留给 air-runtime/air-assembly scope。

### 4. CJK 断行边缘【中】【本作用域可修（是，已修）】

- 改前实证（probe，provider 每字 10px、maxWidth:15）：`中 + NS + 中` 对 28 个候选 NS 码点全部断成 3 行，NS 单独起行——小假名（ぁぃぅぇぉ/ァィゥェォ/ャュョ/ッ）、长音符（ー/ｰ）、重复符（々/〱–〵）、中点（・/･）、半角逗号（､）均无禁折。根因：旧 `canBreakAtBoundary`（改前 `text-layout.mjs:381-422`）行首禁则只查 `PROHIBIT_START` 标点集合（`:72`），NS 普通字形与 CJK 邻接一律放行；半角浊点靠 Extend 偶然幸免。
- 修复（`text-layout.mjs`，签名与导出谓词不变）：新增内部 `isNonstarterCodePoint` + 升序区间表（覆盖 `3005-3007, 3031-3035, 3041/43/45/47/49, 3063, 3083/85/87/8E/95-96, 30A1/A3/A5/A7/A9/C3/E3/E5/E7/EE/F5-F6/FB-FC/FD-FE, 31F0-31FF, FF64-65, FF67-70, FF9E-9F`）；三处禁折：① ZWSP 后机会前查 NS；② 普通边界行首查 NS；③ pre/pre-wrap 跳空白后查 NS；④ 空格拉回整簇条件并入 NS。是纯 O(1) 查表（区间二分等价线性序扫描，区间数 33，单次判定常数级），不引入回溯。
- 语义边界：仅禁「之前」，NS 之后断行合法（`ゃ|き`、`ァ|中` 已测）；普通 CJK 仍可自由断行（`中|中` 回归已测）；长 NS 串不会被早退守卫误并（`ツッ中` 只在 NS 后断）。
- CJ 类注记：UAX #14 中部分小假名为 CJ（条件式，日式严格禁则/宽松另论）。本实现取「严格」一侧（禁起行），与现代浏览器默认日文禁则一致；如需宽松模式应由上层选项另开 scope，本轮不扩围。

## 修改文件与验证汇总

- `audit/src/air-font/text-layout.mjs`：NS 区间表 + `isNonstarterCodePoint`；`canBreakAtBoundary` 四处 NS 禁折；空格拉回并入 NS；`makeMetricReader` face 透传 `fontVariant`/`fontFeatureSettings`/`fontVariationSettings`/`fontSynthesis`（缺省零新增键）；头部 JSDoc 补充 NS 与透传约定。
- `audit/test/air-font/m691-font-gaps.test.mjs`（新增，7 项）：全 NS 集禁起行逐码点断言、NS 后合法断行、普通 CJK 回归、空格拉回、ZWSP 后 NS、face 透传真实性（无伪造度量）、缺省键集不变、wordSpacing 边缘全钉、导出谓词不变。
- `audit/out/m691-air-font/report.md`：本报告；`probe.mjs` 为研判探针留档（out/ 下，不入库代码面）。
- 验证（`audit/` 下，真实退出码）：
  - 改前基线 `node --test test/air-font/*.test.mjs` → 184/184，exit 0。
  - 改后 `node --test test/air-font/*.test.mjs` → **191/191 pass，exit 0**；新文件单独跑 7/7 exit 0【代码实证】。
  - 变异测试：把 `isNonstarterCodePoint` 函数体短路为 `return false` → 新测试 2 项转红（NS 禁起行 + 拉回），exit 1；移除单处行首 NS 检查则被拉回层兜住仍绿（分层防御实证）；还原后 7/7 exit 0【代码实证】。
  - 不变量：每项新测试经 `assertInvariants` 校验 `line.text === glyph chars`、宽度求和、glyph.x 笔位；未启 Chrome/cargo/npm install。
- 浏览器像素/真字体验证：本任务为纯 Node 验证，未做浏览器动态复现【未证实待验】。

## Follow-up（跨模块 scope 建议，按优先级）

1. `font-variant`/`font-feature-settings`/`font-variation-settings`：Rust shaper GSUB/fvar ABI + wasm 重编 + air-style 解析 + bake/图集键维度（中）。
2. `font-synthesis` 伪粗/伪斜：宿主栅格化变换层 + 合成态缓存键，air-style 解析 `font-synthesis`（中）。
3. `wordSpacing` 接线：`air-runtime/runtime.mjs layoutOptionsFor` 与 `air-assembly/font-engine.mjs measureText` 透传 `wordSpacing`（低，已登记 finding，复核仍在）。
4. CJ 宽松/严格模式：若游戏需要非日式宽松断行，由上层以选项引入并透传 face（低）。

## Self-review

- Mission 映射：报告 ✓（本文件 ≤120 行）；局部修复 + 聚焦测试 ✓（NS 断行 + face 透传，7 新测）；删除 NS 判定变异即红 ✓；定向测试真实退出码 ✓（191/191 exit 0）；commit 仅 scope 内三目录、Conventional Commits + Refs M691（提交时执行）✓。
- 边缘矩阵：NS 前禁/后许 ✓；ZWSP 后遇 NS ✓；空格前/后遇 NS ✓；pre-wrap 跳空白查 NS ✓；普通 CJK/半角主假名不误伤（FF71-FF9D 仍可起行，由区间表构造保证，另有 M678 半角测试绿）✓；wordSpacing 正/负/em/px、尾随 NBSP、GL 禁折 ✓；face 缺省键集不变 ✓。
- 防回潮/性能：NS 判定升序区间表常数级查表，无逐点回溯；长串扫描仍由既有 `allStepsNonNegative` 早退 + O(1) 断点表守住，M678 反 O(n²) 测试保持绿（全量 191 中含之）【代码实证】。
- 向后兼容：全部签名不变；`isCjkCodePoint`/`isProhibitLineStart` 语义不变（测试钉住）；face 仅在调用方显式传字段时新增同名键；既有 184 项原样全绿，无一改期望。
- 卫生：仅改 scope 内 2 文件（src 1 + test 1）与 out 报告；src 零 `node:` 导入；LF 行尾；未用 `git add -f`。
