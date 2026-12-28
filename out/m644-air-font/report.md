# M644 air-font atlas preset consumption followups（M630 余项复核）

基线：`tower-base-20261224` @ `54fea890`（worktree HEAD `986dbec4`）；范围：`audit/src/air-font/**`、`audit/tools/air-font-bake/**`、`audit/test/air-font/**`、`audit/test/air-font-bake/**`、`audit/out/m644-air-font/**`。前序：M630（`out/m630-air-font-atlas/report.md`：K1 四相位消费面、K2 bake 键归一化、K3 metricsBySize 有界均已修；K4 索引化、K5 统一校验层、K6 死参数登记）；M607（淘汰触摸、oblique 桶、Jamo）；M589/M603（orphan/页连续性已修，像素烘焙器 H2 未做）。定向测试：`node --test test/air-font/*.test.mjs test/air-font-bake/*.test.mjs`（须 glob 展开）基线 **205/205 exit 0**，修后 **211/211 exit 0**，Node v24.15.0【代码实证】。

## 管线复核（M630 修复现状）

- K1 四相位：`emitGlyphQuads({phases:4})` 已按笔位量化查 `|p{phase}` 精确键（`glyph-atlas.mjs:264-279,1009-1015`，默认 `phases:1` 逐字不变），真机 `planGlyphAtlas(phases:4)` → `createAtlasFromManifest` → emit 端到端有测（`m630-phase-and-metrics.test.mjs:60`）【代码实证】。
- K2 键归一：bake 侧 `normalizeWeight/Style/Family`（`atlas-plan.mjs:125-155`）与运行时 `fontFields` 大体同口径（`bold→700`、style trim/小写/首词、family trim），canonical 输入逐字节不变【代码实证】。
- K3 metrics 缓存：per-face `metricsBySize` 已 LRU 触摸 + 默认上限 64（构造选项 `metricsCacheLimit`，`0`=不限，`font-shaper.mjs:485,494-495,535-538,592-599`）【代码实证】。
- 运行时接线现状（只读上游）：`air-runtime/runtime.mjs:1011-1045` 经 `fontEngine.emitGlyphQuads` 透传选项但从不传 `phases`，且恒传 `keyResolver`（`makeGlyphKeyResolver:921` 只产无相位候选），故四相位 preset 在真实运行时仍不可达——属跨模块接线，**不在本作用域**，见 F1。

## 确认缺口（均经 probe 实证，`out/m644-air-font/probe.mjs` 已删，结论入测试）

### G1【中】【代码实证】运行时 family 首尾空白不裁剪（K2 残余）

- 位置：`glyph-atlas.mjs:219-230` 的 `fontFields` 对 family 只 `String()` 不 trim（bake 侧 `normalizeFamily` 已 trim）。probe：图集含 `Sans|400|normal|16|65` 时 `font:{family:'  Sans '}` 与 `{fontFamily:' Sans '}` emit 均 0 命中。
- **本作用域可修（是，已修）**：`fontFields` 改 `String(rawFamily).trim() || 'font'`，与 bake 同口径；空白-only family 回落 `'font'` 桶（与缺省一致），canonical 输入逐字节不变。回归测见 `m644-followups.test.mjs`。

### G2【中】【代码实证】`phases:4` + 仅 `fallbackFonts`（无主 font）选错相位

- 位置：`glyph-atlas.mjs:1009-1026`（M630 时 `glyphPhase` 仅主 font 存在时计算）。probe：四相位图集、`phases:4`、`fallbackFonts:[FB]`、pen=0.13 → 命中 p0（裸 cp 回查任意相位）而非 p1。
- **本作用域可修（是，已修）**：`fourPhase` 时恒计算 `glyphPhase`；且「相位模式 + 无主 font + 有 fallbackFonts」时跳过裸 cp 主查直走精确相位回退链。默认 `phases:1` 行为不变（仍走裸 cp 路径，有测钉死）。

### G3【中】【代码实证】工厂不转发 `metricsCacheLimit`（K3 残余）

- 位置：`font-shaper.mjs` 全部 9 处 `new AirFontShaper(...)`（`:233,274,294,323,338,349,363,371,375`）均未传 options，`createFontShaper({exports, metricsCacheLimit:2})` 实测得 64（probe）。即 M630 的可调上限在工厂层不可达，只能直构类时生效。
- **本作用域可修（是，已修）**：9 处统一透传 `options`；构造器仅认 `metricsCacheLimit`，其余选项忽略，签名/语义向后兼容。无效值（`2.5/-1/NaN/Infinity/'2'`→数值化后非整数）仍回落默认 64（probe 钉死）。回归测覆盖 sync exports、instantiate、async 三路。

### G4【中】【代码实证】CJK/emoji 断行：区域指示符对与肤色修饰符可被切开

- 位置：`text-layout.mjs:293-323` 的 `canBreakAtBoundary`：emoji 落入「任一侧为 emoji 即允许断行」（`:318,321`），无 RI 配对（UAX #29 GB12/13）与肤色修饰符（GB10a）守卫。probe（宽 25px、advance 10）：`a🇺🇸b` 基线断为 `a🇺/🇸b`（国旗劈开）；`👍🏽` 同理可劈。反面已守：预组合 Hangul 音节边界、Jamo L·V/(L|V)·T、组合记号粘连、`。` 后断行均正确（probe + 既有测）。
- **本作用域可修（是，已修）**：新增 `isRegionalIndicator/isEmojiModifier`，断点处修饰符禁折、RI 奇数连跑禁折（回溯计数，见自审复杂度）。两 flag 间（偶数连跑）仍可断。回归测见 `m644-followups.test.mjs`（期望按贪心宽度实测校正：`a/🇺🇸/b` 三行）。

### G5【低】【代码实证】其余 CJK/断行边缘（登记，超单点修复或属契约）

- ZWSP（U+200B）与软连字符（U+00AD）无断行机会：`isCombiningOrJoiner` 未含之，两侧 ASCII 时整行溢出（probe：`abcd\u00adefgh` 宽 45px 不断）。proper fix 需 items 层（ZWSP 作机会、SHY 断点需插入连字符字形并改宽），超单点，**本作用域否**。
- 半角片假名（U+FF66–FF9F）`isCjkCodePoint=false`，连续半角假名无断点整行溢出（probe）；把半角假名算作 CJK 会同时影响 `isProhibitLineStart` 后断行语义（`:315-319`），需与 kinsoku 表联动设计，**否**。
- 拉丁组合序列表现正确：`e\u0301` 无词内机会、整段一行（CSS/LB18 口径），非缺陷，已加测钉死。
- `isCjkCodePoint` 覆盖 Ext G/H、Nushu、Tangut 等（M586/M607 已补），无外部调用方，属内部断行谓词。

### F1【中·跨模块】【代码实证】运行时从不传 `phases`（M630 后续建议 2 之接线面）

- `air-runtime/runtime.mjs:1027-1042` 的 emit 调用无 `phases`，`font-engine.mjs:704-710` 仅透传；且 runtime 恒传 `keyResolver`，即便传了 `phases:4` 也被解析器短路（`glyph-atlas.mjs:1001-1003`）。四相位 preset 的真实消费仍需 runtime/font-engine 两模块配合（bake `phases`+`fontKey` 透传、keyResolver 相位候选），**不在 M644 作用域**，建议单开 mission。

### F2【低】【代码实证】K4/K5/K6 复测仍在（登记，不扩围）

- K4：`lookupRecord` 裸 cp 线性回查（`:662-664`）+ `pageOldestUse` 逐页全扫（`:571-577`）仍在；probe 证四相位插入序为 p3,p2,p1,p0 时 `getGlyph(65)` 返回 p3（插入序依赖），与 K1 登记一致。cp 索引化需改三处一致性，**否**。
- K5：`buildRasterRequests` 残缺条目归零坐标、`resolveGlyphQuad` 坏 index 线性扫、`createAtlasFromManifest` 不复核声明计数——未变，统一 `validateAtlasManifest` 仍为建议，**否**。
- K6：`advanceMissing`（`:950,1041-1042`）死参数复测仍在（probe：true/false 同结果）；删除属签名变更，登记不删。
