# M748 air-font remaining typography/metrics gaps from M704

基线：worktree `wt-748`，分支 `feat/font-remaining-typography-and-metrics-fo`（Tower 基点 `tower-base-20261224`，开工 HEAD `ae19a764`）。
范围：`audit/src/air-font/**`、`audit/test/air-font/**`、`audit/out/m748-air-font/**`。纯 Node 20+ 验证（实测 Node `v24.15.0`），未启 Chrome、未跑 cargo、未跑 `npm install`。
行号口径：路径相对 `audit/`，行号为修复后工作树。

## 定案方法与基线

- 读 M704/M691/M678 报告在 scope 内的登记项，逐项用 probe（provider 每字 10px、空格 4px）复现定案；与 Unicode 18.0 LineBreak.txt（2026-08-07 版，与 M704 同版）逐项核对 BA/HY/SY/GL/BK 类。
- 改前定向基线：`node --test test/air-font/*.test.mjs` → 198/198 pass，exit 0【代码实证】。

## 确认缺口与修复

### 1. UAX #14 BA/HY/SY 断行机会缺失：长拉丁词连字符后不能折行【中】【代码实证】

- 位置：`text-layout.mjs` 新增 `BREAK_AFTER_RANGES`/`isBreakAfterCodePoint()`、`canBreakAtBoundary()` 末尾分派、U+2011 入 `isNoBreakAroundCodePoint()`。
- 修前 probe（maxWidth 45）：`aaaa-bbbb`、`aaaa/bbbb`、`aaaa\u2010bbbb`、`well-knownfact` 均整串单行溢出（90/140px）【代码实证】。根因：断行邻接只认 CJK/emoji/空格，HY（U+002D）/SY（U+002F）/BA 类标点后无任何机会。
- 修复：核心 BA 集（TAB、HY、SY、竖线 U+007C、软连字符 U+00AD、U+2010/U+2012–U+2013、U+2024–U+2027、U+2053、U+2E17、U+2E3A–3B、U+058A、U+1806、缅甸 U+104A–B、高棉 U+17D4–D8、蒙古 U+1804–1806）之后允许断行；全表 264 个 BA 多为脚本专用标点，收核心集并声明边界。两个既有契约不破：减号后接数字是负号（HY×NU，`-12345678` 与日期串不折）、斜杠连缀是 URL 协议前缀（`https://a.com` 整行，M569 断言）；U+2011 非断连字符是 GL 类，两侧禁折。
- 修后：上述串均在标点后断行（`aaaa-`/`bbbb` 等）【代码实证】。

### 2. 软连字符 U+00AD 无断行点且按普通字形度量【中】【代码实证】

- 位置：`grapheme-break.mjs`（`isLetterSpacingIgnoredFormat` 加 U+00AD）、`text-layout.mjs`（`canBreakAtBoundary` 软连字符例外、扫描宽度探针、目标选择、`buildRawLine` 行尾显形）。
- 修前 probe：`ab\u00adcd` 宽度 50（软连字符按普通字 10px 占位）、`abcd\u00adefgh` 在 45px 下零断点整行 90px【代码实证】——与 M704 follow-up 登记一致（「软连字符跨行插入可见连字符字形」当时判跨模块）。
- 修复：行内软连字符零宽、不可见（hidden）、不消耗 letterSpacing；恰在软折行行尾时替换为可见连字符字形（codePoint U+002D、advance 取 provider 对 U+002D 的真实度量）；断行宽度探针同步按显形宽度计（`prefixWidth`），且显形行宽超限的首机会不被选为唯一出口（整段保留一行），避免窄容器排出超宽连字符行。段落末尾不显形。`line.text === glyph chars` 不变量在显形时按替换后字符成立（测试以 `allowSoftHyphenSwap` 标注）。
- 修后 probe：行内宽 40、软折行 `abcd-`（50px）+`efgh`【代码实证】。

### 3. `text-align: justify` 被枚举接受但按 left 渲染【中】【代码实证】

- 位置：`text-layout.mjs` 对齐段（`rectWidth`/`lines` 映射）。
- 修前 probe（maxWidth 60）：三行宽度 44/44/20，与 left 完全相同、x 无拉伸【代码实证】。仓库契约枚举 `JUSTIFY: 'justify'`（`src/air-contracts/style-contract.mjs` TEXT_ALIGN）早已存在，layoutText 静默退化。
- 修复：非段落末行、含可扩张空格的行，把剩余宽度等额分摊到各空格推进；空格字形 `advancePx` 本身不变，分摊量记 `glyph.justifyExtra`，行宽按对齐盒宽计；无空格行不变形。`justifyExtra` 为加法式新字段，既有键集/不变量不变（测试断言每行 x 仍按 pen+extra 连续、width 按公式核算）。
- 修后 probe：行宽 60/60/20，第二词 x 平移 16px【代码实证】。
- **Round-2 修正（rev-m748-r1 P2-1/P2-2）**【代码实证】：① 段落末行判定改由断行时记录的行尾种类（`endKind`：软折行 `'soft-wrap'` / 硬换行前 `'hard-break'` / 段尾 `'paragraph-end'`）决定——修前只以「下一行是否空行」近似，硬换行前的段落末行（如 `aa bb\ncc dd ee` @60 pre-line，行宽曾 60/60/20）被误拉伸，现为 44/60/20；无 maxWidth 的 `a b\ncccccc`（pre）曾把第一行胀到块宽 60（justifyExtra 36），现保持自然宽 24。② 展开点只认 kind `'space'` 的 U+0020 空格（生字形内部标记 `justifySpace`，不外泄到输出字形）：NBSP 等 GL 词分隔符（U+00A0/U+1361/U+10100/U+10101/U+1039F/U+1091F）与定宽空格从不计数、不吸收对齐空间——修前 `aa\u00a0bb cc` @60 首行 justifyExtra 10 全落在 NBSP 上，现首行保持自然宽 50；混合行 `aa\u00a0bb cc dd` @80 拉伸量 6 全归真实空格。

### 4. 行尾 letter-spacing：已正确，钉住防回潮（无代码改动）【低】【代码实证】

- probe 复核：`ab`（ls=5）行宽 30（末簇带步进）、行尾折叠空格被裁后仍 30、硬换行前/软折行行尾均为 30 —— 与仓内 L1 advance-cache「每字素簇尾步进含 letterSpacing」统一约定一致；CSS Text 3 §7.2 亦允许 trailing letter-spacing 由实现决定。结论：本模块行为正确，不改；新增测试把四种行尾形态钉住，并注明若将来要改 Chrome 式 trailing 语义须先变更仓内约定。

## 验证（真实退出码）

- 改前基线：`node --test test/air-font/*.test.mjs` → 198/198 pass，exit 0【代码实证】。
- 改后同一命令 → **206/206 pass，exit 0**（新增 `test/air-font/m748-font-gaps.test.mjs` 8 项）【代码实证】；round-2 修正后同一命令 → **208/208 pass，exit 0**（round-2 新增 2 项：硬换行段落末行不拉伸、NBSP 不吸收 justifyExtra），其余计数不变【代码实证】。
- 下游只读回归（`audit/` 下实跑）：`test/air-runtime + test/air-layout` → 782/782 pass，exit 0；`test/air-assembly + test/air-font-bake` → 308/308 pass，exit 0；`test/air-render` → 171/172 pass，exit 1，唯一红 `test/air-render/m700-color-and-text-shadow.test.mjs`（parseColor 期望 RangeError）经 stash 回退基线复跑同样红（13 pass/1 fail），为既存失败、与本次改动无关【代码实证】。
- 中间态自检（开发过程）：完整目录跑曾因 `://` 注释触发源码卫生齿（盘符模式误伤）与 justify x 不变量助手口径各转红一次，均已修正并以最终 206/206 为准【代码实证】。
- 卫生：`src/air-font` 零 `node:` 导入（既有 browser/wx 安全齿通过）；新测试经不变量助手校验 `line.text === glyph chars`（软连字符显形处显式标注替换）、宽度公式、glyph.x 连续性；probe 脚本跑后已删除；仅改 scope 内 3 个源码/测试文件 + 本报告，LF 行尾。

## 跨 scope follow-up（不在 M748 修改范围，维持登记）

1. **`wordSpacing` 调用方接线仍在**：`air-runtime` `layoutOptionsFor` 与 `air-assembly` `measureText` 仍丢弃 `wordSpacing`（M704 复核仍在，待对应 scope）。
2. **variant 真整形**：`fontVariantNumeric` 等字段 air-font 侧已透传（M704），上游 runtime/air-assembly 尚未放进 `font` 描述；真正 GSUB/fvar 仍需 Rust shaper ABI + wasm 重编 + bake/图集键维度。
3. **`font-synthesis` 伪粗/伪斜、CJ 宽松模式、`tab-size` 制表位**：前两项维持 M704 登记（栅格化/合成态缓存键）；`pre` 制表符当前 advance=0（provider 返回 0 时），tab stop 语义需上层传 `tabSize` 选项，air-font 侧可后续增补。
4. **BA 全表补全（264 码点）**：本轮收核心集；泰语/老挝语等脚本专用 BA 标点按需再收（同表结构，纯加法）。
5. **justify 的 CJK 间距拉伸**：CSS 允许在字素簇间分配（text-justify: inter-character）；本轮仅空格拉伸，后续可按 `textJustify` 选项扩展。

## 修改文件

- `audit/src/air-font/text-layout.mjs`：BA/HY/SY 核心集与断行分派、U+2011 GL 禁折、软连字符显形与宽度探针、justify 拉伸、文件头契约注释同步。
- `audit/src/air-font/grapheme-break.mjs`：U+00AD 入 letter-spacing 忽略的 Cf 集（1 行）。
- `audit/test/air-font/m748-font-gaps.test.mjs`（新增 10 项，含 round-2 两项 justify 回归）。
- `audit/out/m748-air-font/report.md`：本报告。
