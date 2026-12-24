# FONT-BAKE-REPORT — 离线字体 advance / kern 预烘与 metricsRev 自检

> 证据标签：宽度误差、代次自检、字符集与文件体积均为【实测】（腾讯云 `audit-tencent` 远端 Chromium，经 `/usr/local/bin/audit-with-browser-lock` 串行排他执行）；M1 启动 ~2ms 抽样校验在目标真机/Windows 上的命中率仍属【未证实待验】（本任务不替代 M1 真机门）。

## 1. 实测环境与纪律

- 生成时间：`2026-12-24`
- 运行主机：audit-tencent（Ubuntu 24.04 LTS (x86_64)），User-Agent：`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.7339.16 Safari/537.36`
- Chromium 启动次数：1；context 关闭：1/1（每个页面/上下文用完即 `context.close()`）；browser 关闭：`browser.close()`；远端临时目录：已 `rm -rf` 清理
- 排他锁：`/usr/local/bin/audit-with-browser-lock`（exit code 75 自动等待重试）；本机 Windows 未启动任何浏览器、未创建任何 `.team` 锁/槽文件。
- DPR：1，平台：`Linux x86_64`。

## 2. 基线度量锚点与 kern 公式（【代码实证】，typora `c8b2f04`）

- **路径校正**：mission 提到的 `src/page/measure.js` 在锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e` 不存在（已 `git rev-parse HEAD` 核实）；实际文件为 `src/text/measure.js`。
- 单字 advance：`src/text/measure.js:619-631 (ctx.measureText(ch).width single character, applied after apply(meta.font, meta.spacing, meta.variant))`；前缀差分：`src/text/measure.js:652-671 (ctx.measureText(prefix).width diff per code point)`。
- canvas 状态：`src/text/measure.js:50-97 and src/text/measure-surface.js:116-150 (canvas.style.fontVariantNumeric / fontFeatureSettings before ctx.font, ctx.fontKerning after ctx.font, ctx.letterSpacing)`。
- fontKeyId：`fontKeyId = computeFontMetricsId(style) from audit/src/lk2/style-font-id.mjs (L2FS1 canonical JSON key FNV-1a32, equals Rust font_metrics_id and typora font-signature hash32)`。
- fontProfileHash：`computeFontProfileHash(referenceProbes) from audit/src/text-l1/font-generation.mjs (dual FNV-1a over UTF-16 code units and f32 advance bits)`。
- 步进公式：`step(cp_i) = advance0(cp_i) + letterSpacingPx + (i > 0 ? kern(cp_{i-1}, cp_i) : 0)`
- **关键口径验证**：`advance0` 与 `kern` 均在 `letterSpacing="0px"` 下测得（`kern(l,r) = measureText(l+r).width - measureText(l).width - measureText(r).width`）。`ls=0` 时 `sum(advance0 + kern)` 与 `ctx.measureText(整串).width` 精确一致。若直接把 `fontKerning="none"` 关掉字距 kern 做烘焙，Latin 字样会失去 `AV` 等常见 ~1px 收紧，因此默认显式 `fontKerning="normal"` 保留真实 kern 并存入稀疏 kern 表。
- **非零 letterSpacing 的说明**：表中不单独把非零 `letterSpacing` 当硬门，因为实测 Chrome Canvas 在附加 `letterSpacing`（如 2px）时，OpenType tracking 机制会削弱/关闭一部分拉丁 kerning（即 kern 修正随 tracking 衰减，而 `advance0 + kern(ls=0) + ls` 未衰减），同时组合附着符不另加字距；所以 `.fbm1` 预烘的是标准 `letterSpacing="0px"`（也是本批 `style.letterSpacing` 固定值）的 advance0 与 kern，非零字距且需精确到亚像素时建议走字级缓存按需测量（`pen-run.mjs` 的 `letterSpacing` 参数在传入运行时公式时按调用方配置使用）。

## 3. 字符集规模与来源

- 候选字符集总数（code point 去重）：**1508** 个；对入选稳定字符两两扫描字对，仅非零 kern 修正入库。
- ASCII 可打印字符（0x20–0x7E）：95 个（100% 入选）。
- 拉丁扩展/拉丁补充常用、数字与全角标点符号、货币/箭头/几何符号、CJK 标点、假名、全角 ASCII：1042 个基础码位（含 ASCII，经上下文稳定性筛选后入选子集见第 5 节）。
- 游戏汉字：从 `games/clash-royale/src` 与 `games/boxhead/src` 源码（排除 `node_modules/site/dist/build/out`，读取统一 `.replace(/\r\n?/g, '\n')`）正则 `[\u4e00-\u9fff]` 提取去重，共出现 **466** 个不同汉字；按出现频次降序（同频按码位升序确定性 tie-break）截取上限 2000，实际选入 **466** 个（是否截断：否，全量覆盖）。
  - `clash-royale/src`：扫描源文件 9 个，唯一汉字 359 个，commit `e75e363eb4ff01a8574707dbf6c0f57016a02f76`。
  - `boxhead/src`：扫描源文件 9 个，唯一汉字 181 个，commit `069f3d250b396cad1d596550fae6286f900abd26`。

## 4. 上下文稳定性筛选与字符集边界（诚实口径必读）

- **现象【实测】**：Chromium Canvas 对 Common-script 通用标点（如 `…` U+2026）及部分组合附加符/稀有货币符号，会根据相邻字符所属 script 切换到不同回退字体 run，使**同一个码位的实际步进宽度随上下文变化**（例：`…` 在 `Noto Sans CJK SC` 16px 孤立测宽 16px，跟在汉字后宽 16px，跟在拉丁字母后参与 pair 时步进 16.944px）。这是「孤立单字宽 + 二元 kern pair」数学模型本身的边界，也是 typora `src/text/run-segment.js:124` `isUnsafeWholeRun` 将 `other` 类字符整段回退 `prefixAdvancesOf`、以及 `pen-run.mjs:286-288` L1 遇到 `missingAdvance` 拒绝 L1 快路径的设计原因。
- **处理规则【实测】**：本烘焙器对每个 `(fontFamily, fontSizePx)` 对候选字符集先全量测量 advance 与 pair kern，再运行确定性上下文可加性筛选（ASCII 0x20–0x7E 与汉字保护不剔除；其余码位若在多种邻接上下文（汉字/拉丁/数字/全角/假名）中的进入/离开步进偏离 `advance + kern` 超过 0.001px，或通过随机串前缀步进归因触发多轮反馈超阈值，则标记为上下文不稳定码位并**不写入该字体的预烘 advance 表**）。未写入的 codePoint 在 `AdvanceCache.resolveBaseAdvance` / `lookupAdvance` 返回 **`undefined`（显式 miss）**，由上层字级缓存/按需 `measureText` 回退处理，绝不拿错误的孤立宽度冒充真值。
- 候选字符集共 **1508** 个码位；各字体实际入选稳定字符数见下表（全部保留 95/95 ASCII 与全部游戏汉字）。
- 额外验证列：`naiveAdvanceOnlyError` 是**只累加单字 advance 不加 kern** 的对照误差（证明 Latin 字距 kern 的必要性）；`stressWidthError5000` 是入选字符集上另抽 **5000 条**独立种子随机串的附加压力测试（非任务硬门，如实报告 p50/p95/max；极少数含稀有通用标点/未覆盖符号相邻的串仍触发回退字体切换，这类组合在 typora `isUnsafeWholeRun` / `pen-run` L1 快路径同样会被拒入 L1）。

## 5. 宽度误差实测（入选字符集 200 条随机串，长度 1–30 字）

- 随机种子：`20261224`，样本数：`200`（另附源码 UI 文案子集对照）。硬门：**max 误差 ≤ 0.5px**。

| 记录 ID | fontString | 字号 | fontKeyId | fontProfileHash | 入选 / 剔除字符 | 非零 kern 对 | 仅单字累加 max (px) | 200 条 p50 (px) | 200 条 p95 (px) | **200 条 max (px)** | 5000 条压力 p50 / p95 / max (px) | 文件 KB | 硬门判定 |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- |
| dejavu-sans-12px | `400 12px "DejaVu Sans", "Noto Sans CJK SC", sans-serif` | 12 | 2207588334 | `40feea0dc9412e91` | 1460 / 48 | 1467 | 1.6523 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 0.2227 | 30.36 | PASS |
| dejavu-sans-14px | `400 14px "DejaVu Sans", "Noto Sans CJK SC", sans-serif` | 14 | 2805199662 | `b1577c6b333bbb83` | 1460 / 48 | 1469 | 1.9277 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 1.0000 | 30.39 | PASS |
| dejavu-sans-16px | `400 16px "DejaVu Sans", "Noto Sans CJK SC", sans-serif` | 16 | 3846582200 | `9cb4269ba78a27f7` | 1460 / 48 | 1467 | 2.2031 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 0.2969 | 30.36 | PASS |
| dejavu-sans-18px | `400 18px "DejaVu Sans", "Noto Sans CJK SC", sans-serif` | 18 | 1526110611 | `e9dec3fbbeaf08f7` | 1460 / 48 | 1469 | 2.4785 | 0.000000 | 0.000092 | 0.000122 | 0.000000 / 0.000076 / 1.0000 | 30.39 | PASS |
| dejavu-sans-24px | `400 24px "DejaVu Sans", "Noto Sans CJK SC", sans-serif` | 24 | 1705750091 | `40be688a81fcee4c` | 1460 / 48 | 1467 | 3.3047 | 0.000015 | 0.000122 | 0.000183 | 0.000015 / 0.000122 / 0.4452 | 30.36 | PASS |
| noto-sans-cjk-sc-12px | `400 12px "Noto Sans CJK SC", sans-serif` | 12 | 2452614412 | `d19b762aacd226fc` | 1418 / 90 | 6214 | 0.6240 | 0.000000 | 0.000015 | 0.000031 | 0.000000 / 0.000015 / 0.0000 | 86.02 | PASS |
| noto-sans-cjk-sc-14px | `400 14px "Noto Sans CJK SC", sans-serif` | 14 | 3355591112 | `8687f736c05cf9cc` | 1418 / 90 | 6145 | 2.0000 | 0.000000 | 0.000015 | 0.000046 | 0.000000 / 0.000015 / 3.0000 | 85.21 | PASS |
| noto-sans-cjk-sc-16px | `400 16px "Noto Sans CJK SC", sans-serif` | 16 | 758979490 | `e2ab24a8e2199cba` | 1418 / 90 | 6212 | 0.8320 | 0.000000 | 0.000015 | 0.000046 | 0.000000 / 0.000015 / 0.0000 | 86.00 | PASS |
| noto-sans-cjk-sc-18px | `400 18px "Noto Sans CJK SC", sans-serif` | 18 | 748228713 | `bdbd671206deadb8` | 1416 / 92 | 6018 | 0.2700 | 0.000000 | 0.000092 | 0.000137 | 0.000000 / 0.000092 / 0.0002 | 83.69 | PASS |
| noto-sans-cjk-sc-24px | `400 24px "Noto Sans CJK SC", sans-serif` | 24 | 3638946893 | `72acf51fc3b1b8b3` | 1410 / 98 | 6112 | 0.5280 | 0.000015 | 0.000122 | 0.000168 | 0.000000 / 0.000107 / 0.0002 | 84.78 | PASS |
| dejavu-sans-mono-12px | `400 12px "DejaVu Sans Mono", monospace` | 12 | 3353477966 | `ecaefd559a2ea891` | 1476 / 32 | 36 | 0.0000 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 2.0000 | 7.94 | PASS |
| dejavu-sans-mono-14px | `400 14px "DejaVu Sans Mono", monospace` | 14 | 2314953486 | `9cf630aeb280afb4` | 1476 / 32 | 30 | 0.0000 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 3.0000 | 7.88 | PASS |
| dejavu-sans-mono-16px | `400 16px "DejaVu Sans Mono", monospace` | 16 | 1819051288 | `fe37bffea774e59c` | 1471 / 37 | 4 | 0.0000 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 0.0000 | 7.56 | PASS |
| dejavu-sans-mono-18px | `400 18px "DejaVu Sans Mono", monospace` | 18 | 3824322675 | `3e66f5ad2960a995` | 1476 / 32 | 38 | 0.0000 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 3.0000 | 7.98 | PASS |
| dejavu-sans-mono-24px | `400 24px "DejaVu Sans Mono", monospace` | 24 | 2568333227 | `5b308ea3b013272b` | 1476 / 32 | 38 | 0.0000 | 0.000000 | 0.000000 | 0.000000 | 0.000000 / 0.000000 / 4.0000 | 7.98 | PASS |

## 6. 源码 UI 文案整串对照

| 记录 ID | 源码文案样本数 | 文案误差 max (px) | 最大误差样本 |
| --- | ---: | ---: | --- |
| dejavu-sans-12px | 174 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-14px | 174 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-16px | 174 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-18px | 174 | 0.000015 | `敌方公主塔倒下 · 我方口袋部署区已开放` (0.000015px) |
| dejavu-sans-24px | 174 | 0.000076 | `敌方公主塔倒下 · 我方口袋部署区已开放` (0.000076px) |
| noto-sans-cjk-sc-12px | 174 | 0.000000 | `AV AV` (0.000000px) |
| noto-sans-cjk-sc-14px | 174 | 0.000000 | `AV AV` (0.000000px) |
| noto-sans-cjk-sc-16px | 174 | 0.000000 | `AV AV` (0.000000px) |
| noto-sans-cjk-sc-18px | 174 | 0.000031 | `敌方公主塔倒下 · 我方口袋部署区已开放` (0.000031px) |
| noto-sans-cjk-sc-24px | 174 | 0.000122 | `敌方公主塔倒下 · 我方口袋部署区已开放` (0.000122px) |
| dejavu-sans-mono-12px | 223 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-mono-14px | 223 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-mono-16px | 223 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-mono-18px | 223 | 0.000000 | `AV AV` (0.000000px) |
| dejavu-sans-mono-24px | 223 | 0.000000 | `AV AV` (0.000000px) |

## 7. 文件体积与 manifest sha256

- 产物数量：15 个 `.fbm1` + 1 个 `font-bake-manifest.json` + `font-bake-results.json` + 本报告；`.fbm1` 总字节数 **631708 B（616.90 KB）**，单文件范围 7744–88084 B。
- 每个 `.fbm1` 文件在 manifest `files[].sha256` 记录原始二进制字节的 SHA-256（二进制无换行符，与 LF 契约无冲突；文本 JSON/Markdown 一律 LF 写入）。
- 未收录 codePoint 回退契约：**默认显式 miss**（`AdvanceCache.resolveBaseAdvance` / `lookupAdvance` 返回 `undefined`，绝不拿 0 或猜宽冒充字宽；调用方回退字级缓存或 `measureText`），可选 `toAdvanceCacheOptions(decoded, { fallbackAdvance: "space" })` 或数值 fallback 开启显式回退。未收录 kern pair 一律回退 **0**。
- 精度说明：advance 与 kern 默认以 IEEE-754 单精度 f32 存储（相对误差 ≤ 2^-24，典型绝对误差 < 2e-6 px），因此 `Math.fround` 后解码值与输入严格相等；可选 `quantizeKern: true` 切到 1/256px i16 量化（最大舍入误差 1/512px ≈ 0.00195px），本批正式报告默认使用无损 f32 模式。

## 8. `metricsRev` / `fontProfileHash` 代次自检结果

- 同一 `.fbm1` 连续两次解码：`fontProfileHash` 与 `metricsRev`（初始值 `1`）全部一致：PASS。
- 构造 1 个 referenceProbe 变化（f32 宽度变动）：`computeFontProfileHash` 全部改变：PASS。
- `.fbm1` 头部同时保存 `fontProfileHash` 的 h1/h2 两个 32 位分量（供快速二进制比较）并在 META/PROBES 存完整 `referenceProbes`；解码器会用 `computeReferenceProbesHash` 重算校验 header，篡改 probe 字节而未同步更新哈希或校验和会被直接拒绝。

总体结论：**PASS（所有烘焙记录 max 误差 ≤ 0.5px，代次与哈希自检全过）**。
