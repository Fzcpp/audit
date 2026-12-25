# RFA1（Rust Font Advance v1）离线 advance / kern 二进制格式

RFA1 用与运行期同一个 Rust FontShaper（`crates/audit-font-shaper`，`audit_font_shaper.wasm`）离线预烘**单 face** 的逐 code point 基础 advance 与二元 kern 修正（GPOS `kern` feature PairPos → 回退 `kern` 表），替代 M56 依赖 Chromium Canvas `measureText` 的 `.fbm1`。

## 模型与契约

- **逐 code point advance + kern 二元调整模型**：不含 GSUB `liga` 连字替换，也不含上下文替换。因此对 `'ff'` 这类在 Chrome Canvas 里触发 GSUB `liga` 的字符串，M56 `.fbm1` 会把 liga 缩短量混入 `kern('f','f')`，而 RFA1 与 Rust FontShaper 一致地存 `advance('f') + advance('f') + kern('f','f')`。
- **单 face 与缺字（glyph0）**：advances 与 kern 全部来自指定 `faceIndex`（不跨字体回退 CJK），因此汉字若不在该 face 的 cmap 非零映射内，FontShaper 按其 `unwrap_or(GlyphId(0))` 规则使用 glyph0 advance。RFA1 在 header 里显式存 `glyph0AdvancePx` 并在 cmap 映射位图标记每个已收录码点是否真正映射到非零 glyph，便于调用方识别缺字回退。
- **纵向 metrics 口径**：直接取 `FontShaper.openFont` 返回值：
  - `ascentPx` = `hhea.ascender * fontSizePx / unitsPerEm`（正值向上）
  - `descentPx` = `hhea.descender * fontSizePx / unitsPerEm`（hhea descender 为负值）
  - `lineGapPx` = `hhea.line_gap * fontSizePx / unitsPerEm`（从同一 face 的 sfnt `hhea` 表第 8–9 字节精确读取）
  - `normalLineHeightPx` = `lineHeightPx`（FontShaper `fs_line_height_px()`：`(ascender - descender + line_gap) * fontSizePx / unitsPerEm`）
  - 注意与 `.fbm1` 的正数 `descent` / Canvas `fontBoundingBoxDescent` 口径区分；RFA1 的 `descentPx` 保留 FontShaper 原生符号。
- **`unitsPerEm` 与精度**：所有 advance / kern / 纵向度量按 IEEE-754 `f32` 无损写入（`FontShaper` 在 Rust 内计算 `fontSizePx * units / unitsPerEm` 本身就是 `f32`，写入 `f32le` 再读回**逐位精确相等**，舍入误差为 0）。`unitsPerEm` 在头里按任务约定存 `f32`（值等于 `fs_units_per_em()` 整数，≤65535 时精确无损），`meta.json` 里另存整数 `unitsPerEm`。
- **letterSpacing**：base advance 与 kern 均在无 letterSpacing 的 FontShaper 原值下烘焙，绝不把 letterSpacing 揉进 advance。header 另存烘焙时声明的默认 `letterSpacingPx`（默认 `0`），`fillAdvances` 默认采用表内 `letterSpacingPx`，也可由 `options.letterSpacing`（或 `options.letterSpacingPx`）按次调用覆盖。
- **步进公式**（与 `FontShaper.buildTextBundleAdvances`、`AdvanceCache.advanceOf` 一致）：
  ```
  step_0 = advance0(cp_0) + letterSpacingPx
  step_i = advance0(cp_i) + kern(cp_{i-1}, cp_i) + letterSpacingPx   (i > 0)
  ```
- **`fillAdvances` 的字符序列契约（对齐 Rust `text.chars().enumerate()`）**：
  - 输入为 `string` 时，按 Unicode code point（UTF-16 代理对合成一个 code point，等价于 Rust `str::chars()`）迭代，输出长度严格等于 code point 个数，而**不是** UTF-16 code unit（`string.length`）个数。例如 `'A😀中'` 产出 **3** 个步进值（与 `src/font-shaper-rs/index.mjs` 的 `buildTextBundleAdvances` 一致，也与 `layout-kernel/src/layout/inline.rs` 的 `text.chars().enumerate()` 索引一致）。
  - 输入也可为码点数组/TypedArray/可迭代对象（每项为整数 code point `0..0x10FFFF`）。
  - 输出按 code point 序号 `0..count-1` 写入 `out`；若字符串/输入可预先取得长度且 `out.length` 小于该长度立即抛 `RangeError`；对一般可迭代输入在写入越界时抛 `RangeError`。
  - `fillAdvances` 返回值与缺字策略：
    - 全部命中已收录码点：返回写入的 code point 个数 `count`（与 `AdvanceCache.fillAdvances` 成功返回值一致）。
    - 默认 `onMissing: 'abort'`：遇到第一个**未收录**码点时，在 `out[count]` 写入 `NaN`（显式缺失标记，绝不伪装成 `0`）并立即返回 `-1`（与 `AdvanceCache.fillAdvances` 缺失返回 `-1` 一致）。
    - `onMissing: 'nan'`：对所有未收录位置写 `NaN`，继续填充后续已收录字符，结束后返回 `-1`（若全部命中仍返回 `count`）。
    - 显式传 `fallbackAdvance`（有限数值，例如 `table.glyph0AdvancePx`）：对未收录码点使用该值作为 base advance 继续累加（这些码点的 kern 对若未收录则 kern 为 0），全部填完后返回 `count`。`onMissing: 'fallback'` 必须同时显式传有限 `fallbackAdvance`，否则在写入任何槽位前抛 `RangeError`（绝不静默退化为默认 abort 或 glyph0）。
  - 注意：Rust 内核 `inline.rs` 的 `text.chars().enumerate()` 索引同样按原始 code point 序列计下标（'\r' 与折叠空白由内核侧跳过/折叠）；本查询器不做换行/空白折叠，忠实返回每个输入 code point 的原始步进。

## 二进制布局（全小端 little-endian，总长与所有区段 4 字节对齐）

固定头 **96 字节**（`RFA1_HEADER_BYTES = 96`）：

| 偏移 | 大小 | 类型 | 字段 | 说明 |
| ---: | ---: | --- | --- | --- |
| 0 | 4 | char[4] | `magic` | ASCII `'RFA1'`（`0x52 0x46 0x41 0x31`） |
| 4 | 4 | u32 | `version` | `1` |
| 8 | 4 | u32 | `faceIndex` | 烘焙的 face 索引 |
| 12 | 4 | u32 | `flags` | bit0=`HAS_KERN`（含 kern 区段，bit0=1 当且仅当 `kernCount > 0`）；其余位必须 0 |
| 16 | 4 | u32 | `headerByteLength` | 恒 `96` |
| 20 | 4 | u32 | `totalByteLength` | 文件总字节数（必须等于输入 `byteLength` 且 % 4 === 0） |
| 24 | 4 | f32 | `unitsPerEm` | `FontShaper` `unitsPerEm`（正整数转 f32） |
| 28 | 4 | f32 | `fontSizePx` | 烘焙字号（px，非负有限数） |
| 32 | 4 | f32 | `ascentPx` | `FontShaper` `ascenderPx` |
| 36 | 4 | f32 | `descentPx` | `FontShaper` `descenderPx` |
| 40 | 4 | f32 | `lineGapPx` | `hhea.line_gap * fontSizePx / unitsPerEm` |
| 44 | 4 | f32 | `normalLineHeightPx` | `FontShaper` `lineHeightPx` |
| 48 | 4 | u32 | `codePointCount` | 已收录 code point 数 `N`（`glyphCount` / `advanceCount` 别名） |
| 52 | 4 | u32 | `kernCount` | 非零 kern 对数 `K` |
| 56 | 4 | f32 | `letterSpacingPx` | 默认附加字距（默认 0） |
| 60 | 4 | f32 | `glyph0AdvancePx` | `fs_advance_of(0xD800)`（FontShaper 对无 cmap 映射字符使用的 glyph0 advance） |
| 64 | 4 | u32 | `fontHash` | Rust FontShaper `fs_font_hash()`（字体文件 FNV-1a32） |
| 68 | 4 | u32 | `fontSha256Lo` | 字体字节 SHA-256 前 4 字节（小端读作 u32，用于快速校验，完整 hex 在 meta.json） |
| 72 | 4 | u32 | `payloadChecksum` | 区段 payload 区 `[payloadByteOffset, totalByteLength)` 的 FNV-1a32 |
| 76 | 4 | u32 | `payloadByteOffset` | payload 区起始偏移（恒 `96`） |
| 80 | 4 | u32 | `codePointByteOffset` | `codePointU32` 区段偏移（恒 `96`） |
| 84 | 4 | u32 | `advanceByteOffset` | `advanceF32` 区段偏移（恒 `96 + 4*N`） |
| 88 | 4 | u32 | `kernByteOffset` | `kernLeftU32` 区段偏移（恒 `align4(96 + 8*N + N)`） |
| 92 | 4 | u32 | `reserved` | `0` |

Payload 紧跟固定头从偏移 `96` 开始（所有偏移固定顺序推导，无目录开销）：

1. **codePointU32**：`N` 个 `u32le`，严格递增（`0 <= cp <= 0x10FFFF`）。字节范围 `[codePointByteOffset, advanceByteOffset)`，`N = 0` 时为空数组。
2. **advanceF32**：`N` 个 `f32le` 有限数，与 `codePointU32` 一一平行对应（不合并 RLE，保持定长 `O(log N)` 二分直读 TypedArray）。字节范围 `[advanceByteOffset, advanceByteOffset + 4*N)`。
3. **mappedFlags**：`N` 个 `u8`（`1` = 该 code point 在此 face 的 Unicode cmap 子表中映射到非零 glyph ID；`0` = 未映射到非零 glyph，FontShaper 对它会使用 glyph0 advance）。字节范围 `[advanceByteOffset + 4*N, advanceByteOffset + 5*N)`；之后填充 `0..3` 个 `0x00` 字节使下一个区段 4 字节对齐。
4. **kern 三个平行数组**（各 `K` 个元素，连续存放，仅 `K > 0` 时 `flags` bit0 = 1）：
   - `kernLeftU32[K]`：`u32le`（左 code point，范围 `0..0x10FFFF`），从 `kernByteOffset` 开始；
   - `kernRightU32[K]`：`u32le`（右 code point，范围 `0..0x10FFFF`），从 `kernByteOffset + 4*K` 开始；
   - `kernF32[K]`：`f32le` 非零有限值（`-0` 归一为 `+0` 后不存），从 `kernByteOffset + 8*K` 开始；
   - 下标 `0..K-1` 按 `(kernLeftU32[i], kernRightU32[i])` **字典序严格递增**。
   - 二分查找 `(l, r)`：比较 `left = kernLeft[mid]` 与 `l`（不等则左/右移），相等再比较 `right = kernRight[mid]` 与 `r`。全部是 `Uint32Array` / `Float32Array` 直接视图访问，零额外内存、零 `BigUint64Array`、支持超过 `0xFFFF` 的非 BMP 码点。
   - 解码时直接对原 `ArrayBuffer` 建 `Uint32Array` / `Float32Array` / `Uint8Array` 视图（输入视图本身非 4 字节对齐时复制一次到对齐缓冲区），热路径 **0 次 `JSON.parse`、0 个 `TextDecoder`、0 个 `node:` 导入**。

### 字节数公式

`mappedByteOffset = advanceByteOffset + 4*N = 96 + 8*N`，`kernByteOffset = align4(mappedByteOffset + N) = align4(96 + 9*N)`，`totalByteLength = align4(96 + 9*N) + 12*K`。

例如 `N = 1508`：
- `K = 96`（arial `ascii-only`）时大小为 `13668 + 12*96 = 14820` 字节（约 14.47 KiB）；
- `K = 480`（msyh `ascii+common`）时大小为 `13668 + 5760 = 19428` 字节（约 18.97 KiB），

均远小于 M56 `.fbm1` 平均 42,113.9 B（41.13 KiB），且 f32 无损。

## 运行期接口速查

- `decodeRfa1(bytesOrArrayBuffer)` / `decodeRfa1Binary`：返回表对象 `table`，直接暴露 `codePointU32`（`Uint32Array`）、`advanceF32` / `advanceData`（`Float32Array`）、`mappedFlags`（`Uint8Array`）、`kernLeftU32` / `kernRightU32`（`Uint32Array`）、`kernF32`（`Float32Array`）以及 header 全部字段。
- `lookupAdvance(table, cp)` / `getAdvance(table, cp, opts)`：O(log N) 二分，返回 f32 px；未收录返回 `undefined`（传 `{ missing: 'glyph0' }` 时返回 `table.glyph0AdvancePx`）。
- `lookupKern(table, leftCp, rightCp)` / `getKerning(table, l, r)`：O(log K) 二分，未收录或非零不存在时返回 `0`。
- `isMappedCodePoint(table, cp)`：该 code point 是否在此 face 的 Unicode cmap 中映射到非零 glyph ID。
- `fillAdvances(textOrCodePoints, table, outFloat32Array, options)`（即契约中的 `fillAdvances(text, fontInfo, outFloat32Array)`）：把 `baseAdvance + kern(prev, cur) + letterSpacing` 写入 `out`，返回写入的 code point 数 `count`，缺字默认返回 `-1` 并在 `out[count]` 写 `NaN`。
- `createRfa1AdvanceProvider(tableOrBytes, { fontKeyId } = {})`：返回绑定单 face 表的 L1/`penRun` 兼容桥接对象，可直接作为 `penRun({ text, advancesRef: provider, fontKeyId })` 或 `measureSlotText({ advancesRef: provider, fontKeyId }, text)` 的 `advancesRef`：
  - `hasKerning`（布尔，存在非零 kern 对时为 `true`）、`usesStaticPrebaked: true`。
  - `resolveBaseAdvance(fontKeyId, cp)` / `getCharAdvance(fontKeyId, cp)`（也兼容单参 `(cp)`）/ `getAdvance(cp)`（兼容 `(fontKeyId, cp)`）：返回该 face 的基础 advance。
  - `getKerning(a, b, c)`：同时兼容两参 `(leftCp, rightCp)` 与三参 `(fontKeyId, leftCp, rightCp)`（与 `FontShaper.getKerning` 一致；`penRun` 固定调用 `ref.getKerning(fontKeyId, left, right)` 三参形式）。`kerningResolver(fontKeyId, leftCp, rightCp)` 为显式三参形式（`.length === 3`），可直接传给 `penRun` / `createKerningLookup` 的 `kerningResolver` 选项。
  - 因为一张 RFA1 表只对应一个烘焙 face，`fontKeyId` 参数仅作接口兼容透传，不参与查表过滤。
- `decodeRfa1` 接受 `ArrayBuffer`、`Uint8Array` 以及 Node `fs.readFileSync` 返回的池化 `Buffer`（内部 `DataView` 起点为 `bytes.byteOffset`、长度为 `bytes.byteLength`，所有 `Uint32Array`/`Float32Array`/`Uint8Array` 视图起点均为 `bytes.byteOffset + <段相对偏移>`，支持非零且 4 对齐或非 4 对齐的 `byteOffset`）。

## 离线烘焙复杂度与 kern 查询开销说明

`bake-rfa1.mjs` 对 `N` 个候选 code point 的复杂度为：

- advance 批量计算：`O(N)`，通过一次 `FontShaper.getAdvances(codePoints)` 批量完成（实测 `N = 1508` 仅约 **0.6–1.5 ms**）。
- kern 两两查询（按 `kernScope` 选出大小为 `P` 的 kern 池）：查询次数 `O(P²)`，写入非零项 `K <= P²`，编码与文件大小 `O(N + K)`。
  - `kernScope: 'ascii-only'`：`P` = 候选集中 `0x20..0x7E` 的字符数（通常 `P = 95`，`P² = 9,025` 次查询）。
  - `kernScope: 'ascii+common'`（默认）：`P = min(N, kernTopN)`，`kernTopN` 默认 `512`（`P² = 262,144` 次查询）。
  - `kernScope: 'top-n'`：`P = min(N, kernTopN)`（可用 `--kern-top-n` / `kernTopN` 指定任意前 K 个候选码位）。
  - `kernScope: 'all'`：`P = N`（`N = 1508` 时 `P² = 2,274,064` 次查询）。

为什么单条 kern 查询比批量 advance 慢得多：当前 `crates/audit-font-shaper/src/shaper.rs` 里 `advance_of` / `kern_of` 每次调用都会重新执行 `Face::parse(&self.font_bytes, self.face_index)`（`shaper.rs:269`、`:276`），`fs_kern_of` 还要遍历 GPOS `kern` feature 的 PairPos 子表或回退 `kern` 表，而 wasm 导出只有逐个调用的 `fs_kern_of(left, right)`（`lib.rs:166`），没有批量 kern 导出函数。因此每次 `getKerning` 实际是「wasm 跨边界调用 + 整份字体 face 表目录重解析 + GPOS 查找」，单次约 **3–10 µs**（随字体 GPOS 复杂度与宿主机负载变化）。这也是离线工具默认提供 `ascii-only` / `ascii+common` / `top-n` 限定 kern 池的原因（本工具遵守 scope 约束不修改 `crates/` 的 Rust 源码，也不为此重编 wasm）。只写入非零 kern 对后，arial 在 `P=512` 的 262,144 个候选对里仅 **104** 个非零（占 0.04%），`.rfa1` 文件 kern 区段仅 `104 * 12 = 1,248` 字节。
