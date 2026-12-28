# M678 air-font followups from M659 / M644 reports

基线：worktree `wt-678`，分支 `feat/air-font-followups-from-m659-report` @ `76c760dc`（Tower 基点 `tower-base-20261224`）；依赖 M668 仅因合并序列化与 `src/air-font/**` 共享，本任务**不触碰** `air-render` 或 `glyph-atlas.mjs` 描边逻辑。
范围：`audit/src/air-font/**`、`audit/test/air-font/**`、`audit/out/m678-air-font/**`。全程纯 Node 测试（实测 Node `v24.15.0`），未启动 Chrome、未跑 cargo、未跑 `npm install`。
下文「旧行号」取本分支改动前 `HEAD`（`76c760dc`），「新行号」取修复后工作树文件，路径均相对 `audit/`。
定向测试：修前 `node --test test/air-font/**` **172/172 pass，exit 0**；修后 `node --test test/air-font/**` 与 `node --test test/air-font/*.test.mjs` 均 **184/184 pass，exit 0**【代码实证】。

## 结论摘要

- M659 的 G1（字素簇内重复叠加 `letterSpacing`）只覆盖了少数手工区间（`0300..036F` 等），留下了多类**簇内断行 + 簇内多次间距**缺口；M644 遗留了半角假名断行与 RI 回溯 O(n²) 问题，M659 G5（NBSP `wordSpacing`）可用 W3C 规范直接定案，不需 Chrome 对拍。
- `font-variant`（GSUB 特性/可变轴）与 `font-synthesis`（伪粗/伪斜像素或字形生成）确认**不能**在 `air-font` 内局部、低风险实现：需要 Rust shaper ABI / 宿主栅格化器 / `air-style` / 契约跨模块协同。本任务只做了 `air-font` 侧为后续合成判定铺路的一小步（`getMetrics` 返回真实解析到的数值 `weight` 与规范 `style`）。
- 局部修复集中在 `text-layout.mjs`、新增内部模块 `grapheme-break.mjs`（纯 UAX #29 字素簇状态机 + 二分区间表）、`font-shaper.mjs` 两行字段修正，公开签名向后兼容。

## 确认缺口与处置

### G1【中】【代码实证】`letterSpacing` 簇判定漏大量组合符/SpacingMark/浊点，且与断行规则混用同一谓词

- 位置：旧 `src/air-font/text-layout.mjs:90-101`（`isCombiningOrJoiner`）、`:244-251`（`joinsPreviousCluster`）、`:288`。
- 实证（基线 probe）：
  - `か\u3099`（U+3099 浊点，位于 `isCjkCodePoint` 的 `3040..30FF` 内）基线 `maxWidth:15, letterSpacing:2` 断为 `["か","゙"]` 两行，advance `[10,12]`（浊点单独吃一份间距）；
  - SpacingMark（如天城文 `ा` U+093E，`Grapheme_Extend=false`）、希伯来元音点 U+05B8、emoji tag 标签符 U+E0020..E007F（如英格兰旗序列）都被当作新簇，既重复加间距又能从簇内断行；
  - `a\u200db` 因 `leftCp === 0x200d` 无条件粘连（`:247,357`）被当成 1 簇，而 UAX #29 / `Intl.Segmenter` 分为 `["a\u200d","b"]` 两簇；
  - Hangul GB6–GB8 漏 `L+L`、`LV(预组音节)+T`、`LVT+T`（旧 `jamoClass` 只收 Jamo `1100..11FF`），`각`（U+AC00 U+11A8）在窄宽度下被拆成两行；
  - Indic 连字簇（如 `क्ष` = U+0915 U+094D U+0937）依赖 UAX #29 GB9c（2023 起进入 ICU），旧代码完全未覆盖；
  - `buildItems` 用 `riRun` 连续计数，相邻 `RI + Extend + RI` 不在 `sameCluster` 口径中区分，分簇依据与标准 GB12/13 不一致。
- **本作用域可修（是，已修）**：新增 `src/air-font/grapheme-break.mjs` 实现完整 UAX #29 扩展字素簇状态机（GB4/5 Control、GB6–8 Hangul、GB9/9a Extend+SpacingMark+ZWJ、GB9b Prepend、GB9c Indic Consonant/Linker、GB11 `EP Extend* ZWJ × EP`、GB12/13 RI 配对），区间表采用升序不重叠 `Uint32Array` 二分查找，零运行时正则/引擎 Unicode 版本漂移，不使用 `Intl.Segmenter`（微信小游戏兼容性稳）。开发与测试中以 Node 内置 `Intl.Segmenter` 作 oracle 对拍：全量成对 + 100,000 组随机序列 **0 mismatch**，模块导出函数再经 50,000 组随机序列 **0 mismatch**【代码实证】。
  - `letterSpacing` 在扩展字素簇尾部加一次（沿用 M659 既有约定：簇尾字符携带 `+letterSpacing`，各簇间距之和 = 簇数 × ls，所有旧 M659/M569 测试原样通过）。

### G2【中】【代码实证】软折行与 kinsoku 拉回在字素簇内部切开（含禁则标点带组合记号）

- 位置：旧 `text-layout.mjs:331-369`（`canBreakAtBoundary` 只守 `isCombiningOrJoiner(right.cp)` 等少数字符）、`:707-714`（空格断点后禁则拉回 `nextPos += 1`）。
- 实证：开括号带组合记号 `（\u0301` 因为 U+3099/部分 Extend 不被旧谓词识别而可在 `（` 与记号间断开；fuzz 还发现 `ab ，\u0301cd` 走禁则拉回时只把 `，` 拉回上一行，`\u0301` 落到下一行行首。
- **本作用域可修（是，已修）**：新 `canBreakAtBoundary` 先查 `sameCluster[i]`（字素簇内部一律禁折，新 `text-layout.mjs:386`）；行尾禁则/行首禁则直接作用于 `left.cp`/`right.cp`（此时二者已是完整簇的尾/首码点）；禁则拉回改为整簇推进（`:779`）；并在每个软折行出口加 `chosenEnd` 簇边界推进兜底守卫（`:802`）。8,000 + 12,000 组含 ZWSP/NBSP/WJ/RI/Indic/Hangul/标点 的混合 fuzz 验证：**0 簇内断行、0 非折叠字符丢失**【代码实证】。

### G3【中】【代码实证】U+00A0 NBSP 被塞进 `isCombiningOrJoiner`：既不是字素簇内连接符，又允许 NBSP 后断到 CJK

- 位置：旧 `text-layout.mjs:100`（`cp === 0x00a0` 混入 `isCombiningOrJoiner`）、`:337,344`。
- 实证：UAX #29 中 NBSP 是独立字素簇（`a\u00A0` 不是 1 簇），而 UAX #14 LB12/LB12a 规定 GL（NBSP）前后均禁折。基线 `a\u00A0中`（`maxWidth:15`）断成 `["a\u00A0","中"]`，而纯拉丁 `a\u00A0b` 反而不给 NBSP 单独 `letterSpacing`（advance 被并入前一簇）。
- **本作用域可修（是，已修）**：将字素簇连接判定与断行禁折彻底解耦——NBSP 作为普通 `char` 项（独立簇、正常吃 `letterSpacing`），同时 `isNoBreakAroundCodePoint` 对 NBSP（GL）与 WJ（U+2060/U+FEFF，LB11）两侧禁折。既有 `M569` 全部测试与旧断行测试不变。

### G4【低→中】【代码实证】UAX #14 空白/连接控制符断行：ZWSP、WJ 缺规则；ZWSP 被拿去查图集

- 位置：旧 `text-layout.mjs:90-101,331-369`。
- 实证：`abcd\u200befgh`（宽 45px、每字 10px）基线完全无断点整行溢出 80px（M644 G5 已记录 ZWSP 无机会，根因是未区分「ZWSP 前禁断 LB7 / ZWSP 后可断 LB8」）；若简单放行断点，ZWSP 作为普通 `char` 会被 `runtime.mjs:998` 的 `populateMissingGlyphs` 与 `emitGlyphQuads` 拿去栅格化（可能画出豆腐块）。WJ（U+2060）与 BOM/ZWNBSP（U+FEFF）则既无 LB11 保护，又会截断周围文本的间距。
- **本作用域可修（是，已修）**：
  - ZWSP（U+200B）：前禁断、后可断（`:394-399`），自身 `baseAdvance = 0` 且输出 glyph 带**非枚举** `hidden: true`（`:257,844`）——`emitGlyphQuads`（`glyph-atlas.mjs:988`）、`air-runtime/render-plan.mjs:3176`、`air-runtime/runtime.mjs:166` 本就跳过 `g.hidden === true`，而 `glyph-atlas` / `render-plan` 都不重排 x，调用方纯靠 `x + advancePx` 笔位推导也仍对齐，且 `line.text === glyphs.map(g=>g.char).join('')` 与 enumerable 键集完全不变。
  - WJ（U+2060）/ U+FEFF 与 bidi 格式符（U+200E/F、U+202A–E、U+061C、U+180E）：按 CSS Text 3 §7.2 在 `letterSpacing` 中视同不存在（间距加到相邻可见簇尾，不在格式符上叠加），自身 advance 0 且 `hidden: true`；WJ 两侧按 LB11 禁折。注：运行时 `WHITESPACE_CODE_POINTS` 未含 U+2060，但 `hidden` 标记已使其不被 `populateMissingGlyphs` 与 `emitGlyphQuads` 绘制。

### G5【低】【代码实证】M659 G5 定案：`wordSpacing` 在 NBSP（U+00A0）及 Unicode 词分隔符上缺失

- 位置：旧 `text-layout.mjs:264-266,297,535,781`（只在 `kind === 'space'` 加 `wordSpacing`）。
- 规范实证（W3C CSS Text 3 §7.1，`https://www.w3.org/TR/css-text-3/#word-spacing-property`，已直接抓取正文核对）：word-separator characters 明确包括 **U+0020、U+00A0、U+1361（Ethiopic）、U+10100/U+10101（Aegean）、U+1039F（Ugaritic）、U+1091F（Phoenician）**；并明确说明 **U+3000 与 U+2000–U+200A 定宽空格、一般标点均不属于词分隔符**（M659 报告中「Chrome adds it to NBSP? 【未证实待验】」的疑问可由规范直接定案）。
- **本作用域可修（是，已修）**：`WORD_SEPARATOR_EXTRA`（新 `text-layout.mjs:107`）让上述非 U+0020 词分隔符作为不可裁剪的 `char` 项叠加 `wordSpacing`（`it.wordSep`，覆盖步进、`prefixWidth` 提前退出守卫与 `buildRawLine` 三处）；制表符与 U+3000/U+2003 仍不加，既有 M569 测试全部原样通过。

### G6【中】【代码实证】长国旗（RI）连跑断行判定为 O(n²) 回溯扫描

- 位置：旧 `text-layout.mjs:351-354`（`for (let k = i; k >= 0 && isRegionalIndicator(...); k -= 1)`）。
- 实证：步进全非负早退保护（`allStepsNonNegative`）在候选点超宽前会停，但基线 `maxWidth: 1e9`（宽容器未超宽）下连续 RI 串实测：2k≈9ms、4k≈16ms、8k≈53ms、16k≈212ms，每次翻倍耗时 ×4【代码实证】。
- **本作用域可修（是，已修）**：RI 配对完全由 `sameCluster`（一趟 O(n) `createGraphemeTracker` 状态机预计算）表达，`canBreakAtBoundary` 每次判定纯 O(1)，删除逐点回溯循环。修后实测 2k≈5.7ms、4k≈5.3ms、8k≈8.8ms、16k≈14ms、32k≈33ms（线性）【代码实证】。

### G7【低】【代码实证】CJK/间距边缘小项（已局部修）

- 半角片假名 U+FF66–FF9F 连续文本无折行机会（M644 G5 遗留）：新增内部 `isCjkBreakCodePoint`（新 `text-layout.mjs:115`）在断行邻接判断中把半角假名纳入 CJK 折行面，半角浊点/半浊点 U+FF9E–FF9F 由 `isGraphemeExtend` 保护不拆，`isCjkCodePoint` 导出谓词保持原义不变【代码实证】。
- `font-kerning: none` 无局部选项入口（M659 G6 中属于 `layoutText` 的部分）：`layoutText` 新增向后兼容的 `opts.fontKerning`（`'none'`/`false` 关闭，大小写/空白容错），与既有 `includeKerning:false`/`kerning:false` 等价；`font-feature-settings` 的 `kern` 标签属于 G8 GSUB 范畴【代码实证】。
- `makeMetricReader` 的 `face` 只认 `weight`/`style` 且不规范化 `'bold'`/`'ITALIC'`（旧 `:379-388`），与 `glyph-atlas`/`font-shaper` 口径不一：新 `:433-447` 兼容 `font.fontWeight`/`font.fontStyle` 别名并规范为数值 weight、小写 style（输出 `face` 键集不变）【代码实证】。
- `AirFontShaper.getMetrics`（`font-shaper.mjs:803-815`）原样回显请求方原始 `weight:'bold'`/`style:'ITALIC'`，即使实际选中的 face 是 400 normal：改为返回 `faceRec.weight`（数值）与 `faceRec.style`（规范串），让上层能可靠判断「请求与命中 face 不一致」，为后续 font-synthesis 判定提供准确输入（本作用域内 `air-font` 唯一触及 `font-shaper.mjs` 的改动，6 行）【代码实证】。

### G8【中】【本作用域不可修（否），跨模块登记】`font-variant` / `font-feature-settings` / `font-variation-settings`（M659 G3、G6 剩余部分）

- 位置：`src/air-font/font-shaper.mjs:22-37`（14 个必需 `fs_*` ABI 无任何 GSUB feature / variation axis 导出）；`crates/audit-font-shaper/src/` 仅有 `check_shaping` 连通性检查（只返回是否支持 liga/contextual 等布尔码）与 cmap advance/kern；`tools/air-font-bake` 与图集键均无 `fontVariantNumeric`/`fontFeatureSettings` 维度。
- 上游现状：`air-style/resolver.mjs:1803` 已解析 `font-variant-numeric` 关键词数组并作为 `boxExtras.fontVariantNumeric` 侧记录透传；`air-runtime/render-plan.mjs:3816` 仅把它挂在 item 元数据上；`air-style` 不解析完整 `font-variant` 简写、`font-feature-settings`、`font-variation-settings`。
- **为何不在 `air-font` 内修**：纯 JS 层改 advance 而不改字形替换/轮廓等于伪造度量；局部伪造 `small-caps` 大小写（`fontSize*0.8` + `toUpperCase`）会把图集 key 的码点与实际绘制字符解耦并破坏 `line.text === glyphs.map(g=>g.char).join('')` 契约与 kerning/折行语义。真正落地需要 `crates/audit-font-shaper`（GSUB feature tag 选择/替换与 fvar 轴）+ 重编 wasm + `air-font-bake` 键维度 + `air-style`/`air-runtime` 透传，明确跨作用域（已通过 `tower.finding` 登记）。

### G9【中】【本作用域不可修（否），跨模块登记】`font-synthesis` 伪粗体/伪斜体（M659 G4）

- 位置：`font-shaper.mjs:446-464`（`pickBestFace` 静默选最近 face）；`src/air-platform/browser-glyph-rasterizer.mjs:204-227`（`rasterizeGlyph` 只按 `weight|style` 拼 canvas `font` 字符串绘制一次，无描边加粗/斜切变换，也无合成参数缓存维度）；`air-style` 全仓无 `font-synthesis` 解析。
- **为何不在 `air-font` 内修**：若只在 `emitGlyphQuads` 给 quad 加描边来假装粗体，会把描边当成填充、污染 `textStroke` 旁路（且与本任务依赖的 M668 描边透明填充修复直接冲突）；若改 glyph 坐标倾斜，则位图 UV 不变而 quad 变形会破坏像素采样。真正的伪斜体应在栅格化（canvas transform skew）或绘制变换矩阵层完成，伪粗体需 stencil/dilate 或多次微偏移采样并在键中区分合成态。
- 本任务在 `air-font` 内完成的两项前置准备已落地：`getMetrics` 返回实际 face 的规范 `weight`/`style`，以及 `layoutText` 的 `face` 规范化 `weight`/`style`，供后续跨模块任务直接比较请求与命中差异【代码实证】。

### G10【中】【本作用域不可修（否），调用方接线缺口已用 `tower.finding` 上报】

- `wordSpacing` 在 `air-runtime` 排版桥（`runtime.mjs:916-925` `layoutOptionsFor` 只传 `letterSpacing`）与 `air-assembly` 测量（`font-engine.mjs:674-684` `measureText`）被丢弃：即使 `air-font` 支持 `wordSpacing`，真实运行时与 measure 宽度也不会带它。超出本任务 scope，已通过 `tower.finding` 提交（`wordSpacing is dropped by air-runtime layout bridge and air-assembly measureText`）。
- `font-synthesis` / `font-variant-numeric` 跨模块落地建议也已通过 `tower.finding` 单独登记。

### M659 / M644 其余登记项复核（维持不扩围）

- 泰文/老挝文 SARA AM（U+0E33/U+0EB3）的 `letter-spacing` 在 CSS Text 3 §1.3 明确要求分解后再插入间距（依赖 GSUB 整形）；当前默认 UAX #29 字素簇粒度不会拆坏文本，精细分解归入 G8 整形 scope【代码实证】。
- 软连字符 U+00AD 折行时插入可见连字符字形（需要跨行改变输出字形序列、超出当前 `line.text === glyphs chars` 纯切分模型），仍登记为跨模块改造项【代码实证】。
- M644 F1（运行时 `phases:4` 与 `keyResolver` 短路，需改 `air-runtime/runtime.mjs`）、F2（K4 裸 cp 线性回查、K5 统一 `validateAtlasManifest`、K6 `advanceMissing` 死参数）：复测仍在，均需改 `air-font` 之外的调用方或破坏性签名/额外索引结构，**不在本任务局部低风险范围内**，维持原登记【代码实证】。

## 修改文件与验证汇总

- `audit/src/air-font/grapheme-break.mjs`（新增，内部模块）：UAX #29 区间表 + `createGraphemeTracker` + 格式符分类谓词；纯 JS、无 `node:` 字样、LF。
- `audit/src/air-font/text-layout.mjs`：接入字素簇分簇与边界禁折、UAX #14 空白/GL/WJ 规则、词分隔符 `wordSpacing`、Cf 忽略与 `hidden` 非枚举标记、`fontKerning`、`font.fontWeight/fontStyle` 归一。
- `audit/src/air-font/font-shaper.mjs`：`getMetrics` 返回解析后 face 的数值 `weight` 与规范 `style`（其余字段与行为不变）。
- `audit/test/air-font/m678-followups.test.mjs`（新增）：12 项聚焦单测（含 `Intl.Segmenter` 对拍、跨模块 `emitGlyphQuads` 隐藏字形验证、16k RI 串与 30k 组合记号反 O(n²) 测试）。
- `audit/out/m678-air-font/report.md`：本报告（gitignored `out/` 下，按仓库惯例单独提交报告文件）。
- 验证命令与真实退出码（`audit/` 下执行）：
  - 修前基线 `node --test test/air-font/**` → **172 pass / 0 fail，exit 0**【代码实证】。
  - 修后 `node --test test/air-font/**` → **184 pass / 0 fail，exit 0**；`node --test test/air-font/*.test.mjs` → **184 pass / 0 fail，exit 0**【代码实证】。
  - 下游只读回归（修后实跑，均 exit 0）：`air-assembly` **243/243**、`air-runtime` **271/271**、`air-platform` **162/162**、`air-font-bake` **48/48**【代码实证】。
  - 变异测试（`out/m678-air-font/run-mutations.mjs` 在 `out/` 隔离副本上执行 13 项定向源码变异）：**13/13 全部被新测试杀死**，临时副本已自动清理【代码实证】。
  - 卫生检查：`src/air-font/**` 零 `node:` 字样/导入、无 DOM 全局、全部 LF 行尾（`font-shaper.test.mjs` 浏览器/wx 安全测试通过）；未启动 Chrome/cargo/npm install；未用 `git add -f`，未改 scope 外任何文件【代码实证】。
- 浏览器像素/真字体渲染验证：本任务按指令为纯 Node 验证，未做浏览器动态复现【未证实待验】。
