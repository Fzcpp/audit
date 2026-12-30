# 14 · P6 边表与字体度量设计（UST1 / StyleRecord rev1 / FAF1 v2 / CoreArena）

> **状态**：P6 边表/度量设计文档，**2026-12-30 权威快照 as-of base `820de50b17d736df2b19cac7190bea61f356b865`（M185 同步，按 M165 survey 订正 §2/§3 至已实现线格式）**。落盘沿革：M112 设计定案 → M137 落盘登记（as-of `f280b627`）→ **M185 按 M134–M179 已合入实施重写 §2/§3 并刷新 §0/§4/§5/§6/§8/§9**。**已合入实施（【代码实证】）**：M134 Rust UST1 codec（`crates/audit-ust1`，rlib + 仅 M168 parity harness 的 cdylib `dist/audit_ust1.wasm` 215,871 B / 14 exports / 0 imports）、M135 JS UST1 codec + ASV2↔UST1 translator（`src/air-contracts/ust1-codec.mjs`）、M144 golden corpus（含 UST1 非规范/规范双 pin）、M168 跨语言 parity harness；StyleRecord rev1 全链（M136 合同/严格解码、M141 Rust 发射、M142 布局消费、M151 runtime 转发 + render-plan 接受、M157 JS 布局桥、M167 resolver 默认发 rev1、M174 测试迁移 + bridge `schemaRev`、M178 bridge 输入 fail-closed）；FAF1 v2 默认链（M139 `audit-font-metrics` Rust crate、M140 JS codec、M158 布局解 v2 + font-unit 度量、M159 JS 默认 v2、M160 烘焙器 emit v2、M166 调用方迁移、M171 `fs_*` 适配面统一）；CoreArena（M138→M170 `crates/audit-arena` 零依赖 leaf crate + 单例、M146 JS 协议件、M169 core-bootstrap 去裸 arena、M175 布局/M176 样式/M177 渲染输入 staging 接 arena、M179 core 重编 1,523,719 B / `.br` 418,773 B）；BoxExtras Wave A（M172）。**尚未完成（在途/后续）**：M180 字体 Font 槽、M182 style kernel 发 UST1 payload、布局内核消费 UST1 退 AIRS、gridTracks 扩展位（D-4）、字体单一权威端态（阶段 3 尾部/ellipsis 权威 D-5）、CoreArena 阶段 4b/5 真正零拷贝与 JS arena 协议退役、阶段 5–6 删旧流/独立产物。来源：M112 边表/度量统一设计 survey（定案原文保留于 §1 目标与非目标、§7 负例矩阵等设计章节）；实施细节以本快照与 `docs/09` §0.1g/§0.1h 为准。
> **2026-12-30 最新快照（as-of base `6ac5cc67909a46a1fcbf5b76b94f5fcea29971d7`，M263 文档同步；supersede 下方 as-of `e415afee4`、`e6e223f7` 与 `820de50b` 快照中的在途/产物当期表述，原文保留）**：**UST1/布局**：`audit_ust1.wasm` 216,960 B / 14 exports 未变（M224 gridTracks canonical extension，known mask `0x1f`）；布局内核双读 UST1 side tables + 保留 legacy AIRS（M229），M247 重建 layout dist **1,015,696 B / 37 exports**（`343763df…60324`，非 `e415afee4` 的 1,015,999 B）。**Style**：M236 gridTracks + `env()` safe-area（5-pool `gridLineNames`）；M248 AST1 header bit3 `TREE_FLAG_MEDIA_CONTEXT`（pointer/hover/any-*/reduced-motion + f64 aspect_ratio）；M249 bridge 接受 gridTracks/5-pool 并编码 AST1 bit2 `TREE_FLAG_SAFE_AREA_INSETS`；M252 content/counter 解析与 always-on 校验 + 默认-off `content-info`（SCT1 v1，3 导出，**未进 core**）；M250 kernel-resolver facade stage1（`src/air-style/kernel-*.mjs`）；style dist 默认 **687,690 B / 18 exports**（`bfe4e410…`），`dist-v3` 694,301 B / 20、`dist-content` 713,194 B / 21、`dist-content-v3` 719,794 B / 23。**零拷贝**：M212 style / M213 font 输入借用 arena（Style 槽窗口/对齐 fail-closed；Font `SourceStamp`/relocation/copy-on-restage；font dist 197,284 B）。**CoreArena 阶段 5 交接**：M230 registry（thread-local 64 槽、`SegmentDesc` 32 B、kinds 1..12、error codes 0..10）+ M241 `publish_batch` + **S5-1（M245）/ S5-2a（M242）/ S5-2b（M247）/ S5-3（M243）/ S5-5（M251）/ S5-6（M254）全部合入；S5-7 删 AIRS/legacy core 路径（稳定化阶段）未开始**。**统一核心三 profile（M257 重编，feature 默认 off）**：v1 **1,722,438 B / 112 exports / ABI 1 / caps `0x7e`**（sha256 `133a6637…2238`，`.br` 466,548 B `28870d22…`）；v2 `dist-v2` **2,293,158 B / 159 exports / ABI 2 / caps `0xffe`**（`9ca21802…4e85`，`.br` 575,349 B `df3fb8fc…`）；**v3 `dist-v3` 2,315,944 B / 175 exports（172 函数 + 3 linker）/ ABI 3 / caps `0x1ffe`（bit12 `CAP_ARENA_HANDOFF 0x1000`）/ 7 `air_arena_*`**（`c0c563eb…132`，`.br` 581,686 B `0e6578f9…`）；Web/wx/tools 运行时默认已切 `dist-v3`（M256）。M253 render-plan 默认切换 survey 台账 merged（零 diff，报告未入库）。阶段 5 删旧双流/独立产物仍未做。完整表见 `docs/09` §0.1l / `docs/11` §0.1j / `docs/13` §0.1c。
>
> **上一轮快照（as-of base `e415afee4049f9d4d10bab48379861694885ce62`，M246 文档同步；已被上方 as-of `6ac5cc6` 快照 supersede，原文保留）**：**M224 已合入（`adeeec8b7`+r1 `e178ca129`）**——UST1 `gridTracks` canonical extension：删死 `templateAreas`/`area` wire 字段并重编号 bit0..4（autoFlow / placement lines / flags / autoColumns / autoRows；known mask `0x1f`、base `0x07`、derived `0x18`），ASV2 schema/validator/codec/translator 全链，`audit_ust1.wasm` **216,960 B / 14 exports**（仅 parity harness）。**M229 已合入（`d7509343e`+r1 `b4e74ab19`）**——布局内核消费 UST1 side tables（双读 UST1 + 保留 legacy AIRS 解码；行经 StyleRecord v2 ref words 110/115/117/118 解析；`rust-layout.mjs` 默认 side-table 编码切 UST1、移除 AIRS 生产字段；layout dist **1,015,999 B / 37 exports**）。**M236 已合入（`75a9af007`+r1 `31bc65f00`）**——style kernel 发射 `gridTracks` 行并支持 `env()` safe-area（AST1 header flag bit2 四 f64 安全区；新增第五 UST1 字符串池 `gridLineNames`（5-pool，旧 4-pool dump 保持可解）；无新导出，style dist **674,783 B / 18 exports**）。**零拷贝**：M212 style / M213 font 输入借用 arena（Style 槽窗口/对齐 fail-closed；Font `SourceStamp`/relocation/copy-on-restage；font dist 197,284 B）。**CoreArena 阶段 5 交接**：M230 handoff registry（thread-local 64 槽、`SegmentDesc` 32 B、kinds 1..12、error codes 0..10）+ M241 `publish_batch` 多 kind 原子替换；S5-1 style producer（M245）、S5-2a layout consumer（M242）、S5-3 render consumer（M243）在途未合入；**S5-5 core v3 profile（`--abi 3`/`dist-v3`/caps `0x1ffe`/7 `air_arena_*` 导出）未开始**（base 树 `build-wasm.mjs` 只接受 `--abi 1|2`）。**统一核心**：M239 重编 v1 **1,655,589 B / 112 exports / ABI 1 / caps `0x7e`**（sha256 `580754ae…`，`.br` 449,732 B `32deb9e8…`）与 v2 `dist-v2` **2,197,205 B / 159 exports / ABI 2 / caps `0xffe`**（`2f8df939…`，`.br` 558,910 B `3ade25dd…`），`abi-v2` feature 默认 off，但 Web/wx 运行时默认已切 `dist-v2`（M232/M233）。**已知延后**：`src/air-kernel-bridge/style-kernel-bridge.mjs` UST1 decoder 仍只接受 4-pool 并拒绝非空 `gridTracks` 行；生产 AST1 `encodeTree` 无 `TREE_FLAG_SAFE_AREA_INSETS`(bit2)/`safeAreaInsets` 编码（仅测试 tree-encode 支持）；统一核心 dist 待 M244 重编带入 M236 style kernel。阶段 5 删旧双流/独立产物仍未做。完整表见 `docs/09` §0.1k / `docs/11` §0.1i。
>
> **上一轮快照（as-of base `e6e223f7046bbb7ac16d58c109e559e8bb75ff78`，M216 文档同步；已被上方 as-of `e415afee4` 快照 supersede，原文保留）**：**M182 已合入（`beceb501`）**——`crates/audit-style-kernel` 现已发射**非规范 UST1 v1 payload**（12 表 + 单池；JS bridge magic 分发，旧 SST1 v2 dump 迁移期仍可解码），独立 dist 621,429 B / 18 exports（含 M200 伪元素规则）；**M207 已合入**（`ef21f336`）——UST1 `gridTracks` 扩展字段 autoColumns/autoRows 与 emitter 字段（`audit_ust1.wasm` 217,608 B / 14 exports，仅 parity harness）；布局内核仍只读 AIRS（UST1 双读/切换未做，M224 在途）。**CoreArena**：M180 字体 Font 槽已合入（`57983682`）→ Font/Style/Layout/Render 四槽齐全；M190 退役 JS `CoreArenaLayout`、M193 删死 `SharedArena` JS 模块；**M209 layout 零拷贝 arena 借用输入已合入（`35af7875`，dist 898,501 B）**；M212 style 零拷贝、M213 font 零拷贝、M227 core 重编在途；M218 阶段 5 交接 survey 台账已 merged。**统一核心**：v1 经 M195 重编为 **1,585,210 B / 112 exports / ABI 1 / caps `0x7e`**（sha256 `4a937cbc…c7a7`，`.br` 433,649 B `5cc15a7c…8fe4`；链接的 style 命名空间发非规范 UST1 v1 side-table stream，font 命名空间经 arena Font 槽 staging）；**M211 新增 ABI v2 双产物 `crates/audit-core/dist-v2/audit_core.wasm` 2,147,427 B / 157 exports（154 函数 + 3 linker）/ ABI 2 / caps `0xffe`** + `.br` 544,724 B（`499e16ab…031b`），`abi-v2` feature 默认 off、v1 不变（契约 `crates/audit-core/ABI.md` §10）。阶段 5 删旧双流/独立产物仍未做。完整表见 `docs/09` §0.1j。
>
> **诚实边界**：UST1 编解码器与跨语言 parity 已合入，但**生产运行链尚未消费 UST1**（`ust1-codec` 在 `src/` 无生产 importer；style kernel 仍发 SST1 v2 直到 M182；布局内核仍消费 AIRS）；rev1 已全链（JS resolver 默认发 rev1，布局内核消费 words 120–125），但 style kernel 仍 opt-in/未接默认、rev0 路径未删；FAF1 v2 已默认（JS 编码默认 v2、烘焙器 emit v2、Rust 布局解 v1/v2），但 Rust 默认**编码**版本仍 v1（只读兼容 v1/v2）、单一度量权威端态未完成；CoreArena 单例已接 layout/style/render 三槽（M180 字体在途），真正零拷贝直读（4b/5）未做、JS `core-arena-layout.mjs` 仍仅测试/协议件。四命名空间已真链接进同一 `audit_core.wasm`（M115；M179 重编 1,523,719 B / 112 exports / 0 imports，caps `0x7e`）。本文不改变任何硬门数字；收益、体积、时延均为【估算/推断】或【未证实待验】，不得升格为实测结论；ADR-032 迁移期政策只延后执行/阻塞，不改变未通过结论。
> **定位**：为 `13` §4（Side 表缺口）、§5（字体度量权威）、§7（零拷贝 arena）提供可实施的数据结构与迁移契约；实施以本文定案为前置的条目在 `13` §3/§11.1 登记。硬边界以 `00-VISION-AND-BOUNDARIES.md` §3/§4/§5 为准，本文不得放宽。

## 0. 证据分层与 as-of 口径

- 【代码实证】现行双流事实（2026-12-30 复核，as-of `820de50b`；历史 `f280b627` 快照保留于本节括号）：样式侧 `crates/audit-style-kernel/src/side_tables.rs` 仍产出 SST1 v2（magic `SST1`、version 2、12 类 typed side 表＋4 个字符串 intern 池 resources/fontFamilies/keyframes/properties，1-based 行 id 与插入序；M116 起）；M176 起输入 staging 走 `audit-arena` Style 槽；M182 在途改为 UST1 v1 payload。布局侧 `crates/audit-layout-kernel/src/layout/side_tables.rs` 仍消费 AIRS 纯数值 u32 word 流（word0 `AIRS` 0x4149_5253、word1 version 1、word2 record_count，字段 1–20（含 M117 的 18–20），原子拒绝语义不变）；M175 起输入 staging 走 `audit-arena` Layout 槽。**UST1 已实现**（M134/M135，见 §2）：`crates/audit-ust1` 与 `src/air-contracts/ust1-codec.mjs`，M144 golden corpus 增加 UST1 非规范（运行期插入序）与 canonical 双 pin、M168 跨语言 parity harness（`crates/audit-ust1/dist/audit_ust1.wasm` 驱动，44 类 `Ust1Error` 对齐与逐字节/前缀/目录/PRNG 腐蚀矩阵）。StyleRecord v2 schema rev1 合同与严格解码器（M136，`STYLE_RECORD_V2_SCHEMA_REV_V1 = 1`）已在基线；M141 Rust 发射、M142 布局消费、M151 runtime 转发 v2 side 表 + render-plan 接受 rev1、M157 JS 布局桥接受、M167 JS resolver 默认发 rev1、M174 测试迁移 + bridge `schemaRev`、M178 bridge 输入 fail-closed 均已合入。
- 【代码实证】字体度量（2026-12-30 复核）：FAF1 v2 已默认——JS `src/air-font/font-asset.mjs` `FONT_ASSET_VERSION = 2`（M159；decode 兼容 v1/v2；M140 codec）、烘焙器 `FAF1_BAKE_VERSION = 2`（`tools/font-asset-bake/bake-font-asset.mjs` M160）、`tools/browser-adapter/build-game-adapter.mjs` `PREBAKE_FONT_ASSET_VERSION = 2`、`tools/wx-build/build-wx.mjs` 烘焙 `font.faf1`（v2）且 `wx-entry.isValidFaf1` 接受 v2 全缓冲校验和（M160）；Rust `crates/audit-font-metrics`（M139）为 canonical 度量模型 + FAF1 v2 codec；布局内核 `crates/audit-layout-kernel/src/style/font_asset.rs` **解码 v1 与 v2**（M158，`FONT_ASSET_VERSION_V2 = 2`）并消费 font-unit 度量（Rust 默认编码版本仍 v1，仅解码兼容）；M166 fail-closed plain-object 策略与调用方迁移；M171 统一 `fs_*` 适配面（`font-core-adapter` canonical，`font-shaper-authority`/`font-shaper.mjs`/`font-engine`/`wx-air-font` 归一）。**单一权威端态未完成**：两条度量供给线仍并存（`fs_*` 与布局内 FontAsset/FontRun 桥），缓存键收敛/ellipsis advance 权威出口（D-5）/v1 解码退役（D-3）待后续波次；`fontHash`/`faceIndex`/`metricAlgoVersion` 绑定与 `fontMetricsId` 分层纪律继续有效。
- 【代码实证】核心与独立产物（`820de50b` 实测）：统一核心 `crates/audit-core/dist/audit_core.wasm` **1,523,719 B / 112 exports / 0 imports / 单 `memory`**（sha256 `c326576b…c843`，M179 重编），`.br` 孪生 **418,773 B**（`afd42745…4fcf`，M173 首落、M179 刷新，manifest `audit-wasm-core-pack/1`）；`air_core_abi_version()=1`、`air_core_capabilities()=0x7e`（M179 起 `CAP_ZERO_COPY_ARENA` 0x40 因 M175/M176/M177 接 arena 而名副其实，掩码不变）。独立产物布局 898,054 B / 37 exports、样式 554,018 B / 18、渲染 124,728 B / 46、字体 188,478 B / 18，均 0 imports；`crates/audit-arena`（M170，零依赖 leaf crate + 单例）与 `crates/audit-font-metrics`（M139）为 rlib 无 dist；`crates/audit-ust1` 215,871 B / 14 exports 仅 parity harness。
- 【未证实待验】UST1/FAF1 v2/CoreArena 的体积、冷实例化、冷挂载、稳定帧时延、像素非回退均未实测（未跑正式干净窗；M1/M2 硬门现状不变，迁移期由 ADR-032 延后）。本文一切「减少拷贝/收敛黄金」表述只描述结构目标，不承诺数值收益（ADR-030：不承诺 wasm 一定更小）。

关联：[`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md)（计划单一事实源）、[`DECISIONS.md`](DECISIONS.md) ADR-021/ADR-028/ADR-030、`crates/audit-core/ABI.md`（112 导出契约，本文增补件最终落此）。原子语义沿 AIRS「整批校验—全有或全无」；parity oracle 不放宽（逐字节/逐行）。

## 1. 目标与非目标

目标：

1. **单流单黄金**：SST1 行镜像与 AIRS word 流收敛为一条规范流 **UST1**（§2），parity 只剩一套 oracle；同一逻辑属性只有一份表示与一份校验。
2. **共享样式身份**：StyleRecord v1 以 `style_id` 为唯一行身份（§3），样式行与布局记录同键同号，消除 JS 桥手工对齐错位面。
3. **单一字体度量权威**：冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间一处计算并缓存，FAF1 v2 为其烘焙/传输形态（§4）；布局/样式消费同一结果，禁止第二条独立测宽线给出不同数值。
4. **CoreArena 零拷贝交接**（§5）：JS 一次写入、核心内按段直读，跨命名空间交接（样式行→布局、度量→断行、布局行→渲染入参）在核心内完成。
5. **分阶段可回退**（§6 阶段 0–5）：每步保持四独立 crate 可构建/可测试/可回退；双写→单写→删旧，任一阶段失败不影响现有运行链。

非目标：不做一次性全量重写；不改数值语义、硬门阈值与像素口径；不把栅格纳入核心（字形光栅化仍走宿主 canvas 族，见 §4 残余）；不删除四独立 crate 构建（退役另立任务）；不引入 JS 侧重复计算实现（ADR-030 禁令）。

## 2. UST1 统一边表：已实现线格式（M134/M135 实现 + M165 订正；运行期非规范插入序，canonical 形态单列）

> **2026-12-30（M185）订正说明**：M112/M137 设计稿曾把 UST1 定义为「per-record 唯一 `style_id` + `field_count` + `field_id 1..32`（AIRS 1–20 + SST1 21–32）」的字段流（原 §2.2/§2.3）。**M134/M135 实际实现并经 M144/M168 golden+跨语言 parity 钉定的线格式是：16-word header + 12 表目录（每表 6 word）+ 12 类 typed side 表（ASV2 顺序）+ 单 UTF-8 字符串池 + FNV-1a 校验和**；规范描述以 `crates/audit-ust1/README.md` 为准，JS 镜像为 `src/air-contracts/ust1-codec.mjs`。原 field_id 1..32 流不再作为实现规范（旧字段总表作废，git 历史保留）。M165 Phase 0 裁决 D-0：**采用已实现的 12 表 + 单池格式为 canonical Stage-0 线格式**。

### 2.1 设计原则（保留）

- **行身份 = StyleRecord ref-word 身份（已实现）**：12 类边表的行以 `StyleRecord v2` ref words 108..119（每表 1-based 行 id，插入序）被引用；UST1 表目录按 kind 顺序（0..11）排列，行顺序为**运行期非规范插入序**（`flags` bit0 清 0）。
- **canonical 形态单列（关键危险，M165）**：`encodeUst1(..., { canonical: true })` / Rust `encode_canonical` 会排序/去重行与字符串并**重编号 1-based 行 id**（header flag bit0 `canonicalSortedRows`）。运行期流若改用 canonical 必须原子重映射 StyleRecord ref words（否则 ref 失效）；当前**运行期只使用非规范插入序**，canonical 形态用于规范身份/对拍/金标。
- **清单表 + 字符串单池**：12 表 schema 与 ASV2 对齐（字段定义见 `crates/audit-ust1/README.md` 的 row field order），字符串统一进**一个**去重 UTF-8 池（`StringId` 1-based，0=无），不再分 SST1 的 4 个 intern 池。
- **失败整批原子拒绝、保留旧表**；空池无独立编码；f32 必须有限且 `-0.0` 归一为 `+0.0`；canonical 流拒绝 `-0.0` 位型。
- **热/冷分工不改**：128-word StyleRecord v2（含 rev1 words 120–125）仍是热记录；UST1 只承载边表。
- **校验单点**：Rust/JS 解码器同构校验（44 类 `Ust1Error` 跨语言对齐，M168 parity）。

### 2.2 线格式（已实现，normative = `crates/audit-ust1/README.md`）

```text
Header（16 个 little-endian u32 word，offset 0）
  word  0  magic = 0x31545355（LE 字节 "UST1"）
  word  1  version = 1
  word  2  schemaRev = 1
  word  3  styleSchemaRev = 1
  word  4  flags：bit0 = canonicalSortedRows，bit1 = hasStringPool；其它位拒绝（必须为 0）
  word  5  totalWords = 整条流 u32 word 数（精确长度）
  word  6  styleCount = 调用方元数据（u32；每记录无 style_id 键）
  word  7  tableCount = 12（必须）
  word  8  stringCount = 字符串数；StringId i 映射 strings[i-1]
  word  9  stringPoolOffsetWords（无池时为 0）
  word 10  stringPoolWordCount（无池时为 0）
  word 11  tableDirOffsetWords = 16（必须）
  word 12  tableDirWordCount = 72（12 项 × 6 word，必须）
  word 13  reserved0 = 0
  word 14  checksum32 = FNV-1a-32（offset basis 0x811c9dc5, prime 0x01000193），
           覆盖全流字节并先把 header bytes 56..60（即本 word）置 0
  word 15  reserved1 = 0

Table directory（word 16 起，12 项 × 6 word，按 kind 顺序 0..11）
  [kind, tableVersion, fieldMaskLo, fieldMaskHi, rowCount, rowsOffsetWords]
  - kind 必须等于条目下标 0..11（未知/重复/乱序拒绝）
  - tableVersion 必须为 1；fieldMaskHi 必须为 0
  - fieldMaskLo 只允许已知 v1 扩展位：
      gridTracks（kind 7）已知掩码 0x1f：bit0 autoFlow、bit1 placement lines
        （columnStart/columnEnd/rowStart/rowEnd）、bit2 templateAreas、bit3 area、bit4 flags
      textExtras（kind 9）已知掩码 0x01：bit0 fontChainId
      其余 kind 必须为 0
  - encoder 恒写规范全掩码（gridTracks 0x1f / textExtras 0x01 / 其余 0）；decoder
    也接受已知位的任意子集（非规范流），缺失扩展字段默认 0
  - rowsOffsetWords 必须等于运行游标：行从 word 88 起按 kind 顺序紧邻排列（空表指向当前游标）

String pool（hasStringPool 时；紧接最后一张表行之后直到 totalWords）
  - stringCount+1 个 u32 字节偏移（相对 byte area 起点；pool[0]==0、单调、
    末项 == 未补齐字节长）
  - 紧邻打包 UTF-8 字节区，0 补齐到 u32 边界
  - 字符串必须合法 UTF-8 且不得重复；flag bit0（canonical）置位时严格按 UTF-8
    字节序升序（StringId 随排序重映射）
  - hasStringPool 当且仅当 stringCount > 0；清位时 stringCount / pool 偏移与长度
    必须全 0（无独立空池编码）

数值：f32 为 IEEE-754 LE 原始位且必须有限（NaN/±Inf 拒绝）；-0.0 解码/编码归一 +0.0
（canonical 流拒绝 -0.0 位型）；布尔为 0/1；enum/u32/i32 为原始 u32。
```

### 2.3 12 张表（kind 顺序，ASV2 兼容字段定义见 `crates/audit-ust1/README.md`）

| kind | 表 | 行内容概要（详表见 audit-ust1/README.md） | 消费方（目标） |
|---|---|---|---|
| 0 | gradients | kind/angle/center/end/shape/size/stops（Color/Length） | 渲染 |
| 1 | shadows | shadow 列表（offset/blur/spread/color/inset…） | 渲染 |
| 2 | transforms | 平移/旋转/缩放/skew/transformOrigin | 渲染 |
| 3 | clipShapes | clip 形状/半径/位置轴（ASV2 radius/axis 映射） | 渲染 |
| 4 | filters | filter 函数列表（含资源 StringId） | 渲染 |
| 5 | backdropFilters | backdrop-filter 函数列表 | 渲染 |
| 6 | backgroundLayers | 背景层列表（含 3/4 值边偏移位置轴） | 渲染 |
| 7 | gridTracks | grid 模板/放置行；扩展位 0x1f（autoFlow/placement lines/templateAreas/area/flags） | 布局（待 D-4 补齐 JS 发射） |
| 8 | animations | animation + transition 条目（keyframes/properties StringId） | 渲染 |
| 9 | textExtras | 文本扩展行；扩展位 0x01（fontChainId） | 渲染（layout-options 读 textExtras） |
| 10 | tableStyles | table 属性行 | 布局/渲染 |
| 11 | images | objectFit/objectPosition 等图像替换行 | 渲染（Wave B） |

- **共享形状**：`Length` = [unit u32, value f32, pxTerm f32]；`Color` = [r,g,b,a f32]；`Axis` = [kind, keyword, unit, value f32, pxTerm f32]（position axis/radius 映射沿 ASV2）；`StringId` = u32（0=无，1..=stringCount）；`TableRef` = u32（1-based 行 id，0=无）。
- **与旧 AIRS 字段映射的关系（M165）**：AIRS 字段 1–20 与 SST1 行在实现中分别对应 12 表/扩展位（grid → gridTracks、table → tableStyles、text-overflow/transform pct/vertical-align/display override → StyleRecord rev1 words 120–125、其余 SST1 行 → 对应 typed 表）；**不再有 field_id 1..32 编号**。现状限制：JS `gridTracksRowFromStyle` 仅发射模板列/行，未发射 autoFlow/placement/templateAreas/area/flags，也无 autoColumns/autoRows 槽（D-4 开放）；`textExtras.fontChainId` word 124 为占位 0。

### 2.4 校验与原子性（已实现契约）

- 整批校验—全有或全无：任一 header/目录/表/行/池/校验和畸形即整流拒绝并保留旧表（逐字节/逐行 fail-closed）。
- 拒绝类目（Rust `Ust1Error` 44 类，JS 镜像并按类/消息对齐，M168）：magic/version/schemaRev/styleSchemaRev/flags 越界、totalWords 不符、tableCount≠12、目录偏移/长度、reserved 非 0、kind/顺序/tableVersion/fieldMaskHi/未知 mask 位、rowCount/行偏移、字段枚举/越界、非有限 f32、canonical `-0.0`、`StringId` 越界、`TableRef` 越界、池偏移/UTF-8/重复/排序、尾随/截断/校验和等；空流两形态（无池 / 空字符串池）语义钉死。
- 原子性验收：`test/air-ust1/ust1-rust-js-parity.test.mjs` 覆盖 44 类错误对齐、全单字节翻转、全 word 对齐前缀截断（含修复 totalWords/checksum）、header/目录 word 翻转与 PRNG fuzz；M144 corpus 固定每个夹具的 UST1 非规范字节、canonical 字节与 decode/re-encode 不动点。

## 3. StyleRecord rev1：已实现共享身份与旧设计差异

- **已实现模型（M136/M141/M142/M151/M157/M167/M174）**：`StyleRecord v2` 为 128×u32；`word0 = schemaRev`（`0` = rev0，`STYLE_RECORD_V2_SCHEMA_REV_V1 = 1`）。rev1 使用扩展字：**word 120 displayOverride、word 121 textOverflow、words 122–123 verticalAlign（unit + f32）、word 124 fontChainId（占位 0）、word 125 transformPctFlags**；words 126–127 必须为 0；rev0 记录 words 120–127 必须为 0 且布局保留 AIRS 回退。**边表行身份 = StyleRecord ref words 108..119**（每表 1-based 行 id，按 UST1 非规范插入序对齐）。**已合入全链**：M136 JS 合同 + 严格解码；M141 Rust style kernel rev1 发射（opt-in AST1 tree flag，rev0 默认逐字节不变）；M142 布局内核消费 rev1（words 120/121/122-123/125 覆盖 AIRS 字段 1/18/20/19）；M151 runtime 转发 v2 side 表 + render-plan 接受 rev1 fail-closed；M157 JS 布局桥接受 rev1；M167 JS resolver 默认发射 rev1；M174 测试迁移 + bridge `schemaRev` 0|1；M178 bridge 输入 ensure 0 fail-closed。
- **与旧设计 §3 的差异（M165 Q4 记录）**：旧设计以 `style_id` 为行唯一身份（SST1 插入序 1-based 行 id 与布局 `style_id` 两套命名空间合并、单调发号、多会话隔离）。M134/M135 实现采用**ref-word 身份**：UST1 header 仅带 `styleCount` 元数据、**每记录无 `style_id`**，行由 StyleRecord ref words 指向；canonical 排序会重编号行 id 从而破坏 refs（M165 指出的最高风险）。是否需要独立的 `style_id` 键控身份流（旧 §3 目标）列为后续开放决策（M165 Q4），当前以 ref-word 身份为已实现事实。
- **增量重发**：同 style 的边表字段变化以整记录替换重发（UST1 记录级原子），不做字段级增量拼贴；热记录增量与边表替换在同一批次提交点对齐，失败整批回滚保留旧表（Full 重建语义不变）。
- **版本出口**：`air_style_abi_version` 原样保留（=1）；rev1 版本走 StyleRecord word0 与 UST1 header `schemaRev/styleSchemaRev`，两处不得混用。
- **现状（`820de50b`）**：JS resolver 默认发射 rev1（M167）；style kernel 仍 opt-in/未接默认（`style-kernel-bridge.mjs`/`style-core-adapter.mjs` 在 `src/` 无生产 importer）；rev0 路径仍在（未删）；布局消费 rev1 后 AIRS 字段 1/18/19/20 已冗余，剩余 AIRS 字段为 grid 2–12 与 table 13–17（M165 Phase 3 待退）。


## 4. 单一字体度量权威（FAF1 v2）

### 4.1 权威归属

- **终态约束**：冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间（`fs_*`，GPOS `kern` 优先＋`kern` 表回退）一处计算并缓存；布局内核 FontRun 度量桥与样式侧消费同一结果，不得再带第二条独立测宽线；缓存键收敛为 `(fontHash, faceIndex, metricAlgoVersion, codepoint/字簇)`；`fontMetricsId`（样式字段 FNV）与行级 `fontHash` 分层不混称；`fs_*` 输出舍入规则与 `fs_check_shaping` 41/42/43 语义原样保留。
- **现状（as-of `820de50b`）**：M139 `crates/audit-font-metrics`（canonical 度量模型 + FAF1 v2 codec，含 `decode_faf1_v2_with_identity` 三元组绑定）+ M143 text-layout authority JS 消费桥（度量缺失 fail-closed）+ M171 统一 `fs_*` 适配面（`font-core-adapter` canonical）已落；**两条供给线仍并存**（`fs_*` 与布局内 FontAsset/FontRun 桥），单一权威端态缓存/键收敛与 Rust FontRun 断行默认切换未完成（`docs/09` §0.1h W3.3）。`air_layout_register_font_asset` 现有导出已可注册 FontAsset，但默认运行链未切。

### 4.2 FAF1 v2（传输/烘焙形态：已实现事实 + 设计端态差异）

- **已实现（M139/M140/M158/M159/M160/M166/M171）**：FAF1 为构建期单 face FontAsset 二进制（magic `FAF1`；v2 头带 version=2、flags、显式烘焙字号/缩放与 provenance、advances/kerns/metrics/coverage/prohibit 区间、全缓冲校验和）；JS `src/air-font/font-asset.mjs` **编码默认 `FONT_ASSET_VERSION = 2`**（M159；v1 编码显式可选、decode 兼容 v1/v2）；M140 JS codec 与 M139 Rust `audit-font-metrics` codec 同构；烘焙器**全部 emit v2**：`tools/font-asset-bake/bake-font-asset.mjs` `FAF1_BAKE_VERSION = 2`、`tools/wx-build/build-wx.mjs` 自动烘焙 `font.faf1`（v2）且 `wx-entry.isValidFaf1` 接受 v2 全缓冲校验和、`tools/browser-adapter/build-game-adapter.mjs` `PREBAKE_FONT_ASSET_VERSION = 2`；M158 布局内核 `crates/audit-layout-kernel/src/style/font_asset.rs` **解码 v1 与 v2**（`FONT_ASSET_VERSION_V2 = 2`，v2 分支严格镜像 M139/M140）并消费 font-unit 度量；M166 fail-closed plain-object 策略 + 调用方迁移；M171 统一 `fs_*` 适配面。**注意**：Rust 侧默认**编码**版本仍为 v1（`FONT_ASSET_VERSION = FONT_ASSET_VERSION_V1`，只读兼容 v1/v2 解码）。
- **设计端态仍待完成（阶段 3 尾部）**：① 烘焙者完全改由字体命名空间权威（`fs_*` 同一算法）产出，烘焙字号/缩放规则显式登记；② 头三元组（`metricAlgoVersion`/`fontHash`/`faceIndex`）在消费点与缓存键一致校验、不一致整资产拒绝（绑定层已有，接入权威端态后生效）；③ `text-overflow` ellipsis advance 由权威按面计算后写入 UST1（D-5），不自带外部实测省略号宽；④ v1 解码退役窗口（D-3）与 Rust 默认编码切 v2；⑤ 删除布局侧线性缩放派生与 JS 多度量源/0.5em-1.2em 启发式。
- **栅格残余**：字形光栅化（glyph ink 渲染、canvas 图集）仍走宿主 canvas 族，不进核心；核心只管度量与 shaping 数据，`fs_glyph_bbox` outline bbox 不冒称栅格统一（Rsk-4 既有残余不变）。
- **wx 现行口径**：wx 侧预烘焙 FontAsset 默认 fail-closed（#288）与构建期 `--wasm-out` 双份产物口径不变；证据仍为 L1 静态/mock 口径，L3/L4 未验。

## 5. CoreArena：共享输入 arena（已实现单例与三槽接线 + 待做零拷贝直读）

- **已实现（M138→M170→M179，【代码实证】）**：
  - `crates/audit-arena`：零依赖 leaf crate（rlib，独立 `[workspace]`/`Cargo.lock`）；`CoreArena` 值类型 + `thread_local` 单例（`stage_ensure`/`ptr`/`capacity`/`total_bytes`/`slot_layout`），`crates/audit-core/src/arena.rs` 为 `pub use audit_arena::*` 再导出。
  - 常量与语义：`SLOT_ALIGN = 64` B（最大对齐，`>64` fail-closed）、无最小容量（0）、`ARENA_MAX_BYTES = 64 MiB` 总上限 fail-closed、固定槽序 `Font(0)-Style(1)-Layout(2)-Render(3)`、`ensure` 精确 alignUp 增长并重定位全部槽（复制已用字节、bump `relocation_epoch`）、`stage_ensure` 只重置本槽 cursor 并返回槽基指针（失败保持布局/容量/cursor 不变）；frames `begin/commit/rollback`、`mark/rewind/reset`、Reservation 令牌（generation/epoch/relocation_epoch）与指针/span 校验；无 `static mut`。
  - 接线：M169 移除 core-bootstrap 对 `core.memory` 的裸 `SharedArena`（offset-0 污染隐患）；**M175 布局** `air_layout_input_ensure_capacity/ptr/capacity` → Layout 槽（超 cap 返回 0 fail-closed）、**M176 样式** `air_style_input_ensure/ptr` → Style 槽（超 64 MiB 失败、M178 bridge 对 ensure 返 0 fail-closed）、**M177 渲染** `air_render_input_ensure_capacity/capacity_u32` → Render 槽（64 MiB 上限，替换原 1 GiB）；三命名空间导出名/签名与 112 导出/`0x7e` 契约不变（复用现有 per-namespace input 导出，M164 约束：不新增 arena 导出）；M179 重编 core（1,523,719 B + `.br` 418,773 B）。
  - 契约：JS 每次 `ensure` 后基于最新 `memory.buffer` 重建视图、指针/cursor 为调用作用域不跨调用缓存；JS 写完槽窗口后到消费方调用之间不得插入其它命名空间的 `ensure`（否则重定位只复制 arena 已知 used 字节）；能力位 `0x40`（zero-copy arena）在 M179 后已名副其实，掩码仍 `0x7e`。
- **未完成**：**M180 字体 Font 槽**在途（`Engine.input` → Font 槽、64 MiB cap、高水位容量契约与 `fs_input_capacity`/`font-shaper.mjs` skip-copy 等式对齐）；JS `core-arena-layout.mjs`（M146）仍为仅测试的协议件（默认 4096/4096 已被 canonical 64/0/64 MiB 取代）→ 退役或重写为参考模型；core-bootstrap 元数据化；**阶段 4b 真正零拷贝**（session setter 停拷贝：布局 `copy_typed_slice`、样式 `register_rules_bytes/set_tree_bytes`、渲染 `copy_u32_words`、字体 `FaceMetrics::parse` 拷贝）与**阶段 5 跨命名空间核心内交接**（样式行→布局、度量→断行、布局行→渲染）未做；`ABI.md` §1.5 段表增补件未写。
- **收益口径**：零拷贝只减少 JS↔核心拷贝与重复编码；收益以冷挂载/稳定帧实测为准【未证实待验】（ADR-032 迁移期延后，不以字节数推算时延）。

## 6. 迁移阶段 0–5（staging）与当前状态

| 阶段 | 内容 | 现状（as-of `820de50b`） |
|---|---|---|
| 0 基线冻结 | 冻结 SST1 v2 / AIRS 黄金与对照表；UST1 Stage-0 黄金 | ✅ 已落：M144 golden corpus + M168 增补 UST1 **非规范（运行期插入序）与 canonical 双 pin** 及跨语言 parity harness（44 类错误、腐蚀/fuzz）；M165 D-0 确认实现 12 表+单池为规范线格式 |
| 1 UST1 编解码器 | Rust/JS 共用 UST1 解码器，fail-closed 原子拒绝 | ✅ 已落：M134 Rust `crates/audit-ust1`、M135 JS `ust1-codec.mjs`（含 ASV2↔UST1 translator）、M168 跨语言 parity（字节相等、decode/re-encode 不动点、错误类对齐）；**尚未接入生产运行链** |
| 2 接流/双读对拍 | style kernel 发 UST1；布局 UST1 双读 vs AIRS 对拍；rev1 全链 | 🟡 部分：**M182 在途**（style kernel `air_style_side_bytes_*` 由 SST1 v2 换 UST1 v1、JS bridge magic 分发）；rev1 全链已合入（M136/M141/M142/M151/M157/M167/M174/M178）；布局仍只读 AIRS（UST1 双读/切换未做，AIRS 字段 1/18/19/20 在 rev1 下已冗余，余 grid 2–12 依赖 D-4 + table 13–17） |
| 3 度量权威切换（FAF1 v2） | FAF1 v2 默认、布局消费 v2、单一权威缓存/键、ellipsis 权威 | 🟡 大部分：FAF1 v2 JS 默认（M159）、烘焙器 v2（M160）、Rust 布局解 v1/v2 + font-unit 度量（M158）、调用方迁移（M166）、`fs_*` 适配面统一（M171）已落；**未完成**：单一权威缓存/键收敛、ellipsis advance 权威出口（D-5）、Rust 默认编码切 v2、v1 解码退役（D-3）、删 JS 多度量源/启发式 |
| 4 单写单读＋CoreArena | 单一 arena 单例；命名空间输入 staging 接 arena；真正零拷贝；切默认 | 🟡 部分：M170 单例 + M169 去裸 arena + M175/M176/M177 三槽接线 + M179 core 重编；**M180 字体在途**；4b（setter 停拷贝）与 5（跨命名空间核心内直读）未做；JS CoreArenaLayout 未退役；Web boot 统一核心默认由 **M183 在途** |
| 5 删旧双流 | 删 SST1 dump/AIRS 旧流/ASV2 codec/rev0 路径/独立产物 | ⬜ 未做（`docs/09` §0.1h W4 与阶段 5–6 清单：零引用 grep + 全量定向套件 + 112/0x7e 门；稳定化阶段前按 ADR-032 允许带回归推进并登记 backlog） |

阶段纪律补充：阶段 2 的「双写」是过渡对拍手段，不得长期保留（删旧时点由阶段 5 裁决）；终态默认路径切换以 ADR-032 迁移期政策推进（允许带回归并登记 `docs/09` §0.1i），稳定化阶段统一恢复 parity/像素/正式性能门。改 Rust 阶段仍须同提交重编 `dist/*.wasm`（AGENTS §2C）。

## 7. 负例测试矩阵与 parity oracle（按已实现线格式更新）

负例矩阵（每行至少一例「删断言即转红」；整批原子拒绝、保留旧表；M168 已覆盖 44 类 `Ust1Error` 对齐）：

| 类 | 用例（已实现/待补） |
|---|---|
| 流头 | magic 错、version/schemaRev/styleSchemaRev 不符、flags 未知位、totalWords 与实际不符、tableCount≠12、tableDirOffset≠16/WordCount≠72、reserved 非 0、截断、尾随、FNV-1a 校验和错 |
| 表目录 | kind≠下标/重复/乱序、tableVersion≠1、fieldMaskHi≠0、未知 mask 位（如 gridTracks bit≥5、textExtras bit≥1）、rowsOffsetWords 非连续游标、rowCount 越界 |
| 行/字段 | 枚举/单位越界、`StringId` 越界、`TableRef` 越界、扩展字段缺失默认 0、gridTracks 0x1f / textExtras 0x01 子集 mask、hasStringPool 与 stringCount 矛盾、空流两形态（无池 / 空池）语义 |
| 数值 | 非有限 f32（NaN/±Inf）、`-0.0` 归一 +0.0、canonical 流 `-0.0` 拒绝、SST1 f64 面截断 f32 漂移 |
| 字符串池 | 偏移非单调/越界、非法 UTF-8、重复串、canonical 非升序（StringId 重映射）、池区间与 totalWords 不符 |
| 身份/canonical | 非规范插入序 vs canonical 排序/去重与 ref 重编号（gradientRef/imageRef/shadowRef 重映射）、canonical 重排破坏 StyleRecord ref words 108..119（负例）、多会话交错输出隔离 |
| 度量 | `(fontHash,faceIndex,metricAlgoVersion)` 漂移、FAF1 v2 头三元组不一致、41/42 序列被当 plain advance、43 未评估冒充可测宽、混表缓存命中异面数据 |
| arena | 扩容后用旧视图写、过期 generation/epoch/relocation 令牌、段表偏移越界、超 64 MiB 上限 fail-closed、`stage_ensure` 只重置本槽 cursor、跨命名空间 ensure 介入 staging 窗口 |

parity oracle 收敛：**已实现** M168 跨语言 parity（JS 非规范字节 == Rust 非规范字节、canonical 形态相等、双向 decode 深等、44 类错误类/消息对齐、单字节翻转/前缀截断/目录翻转/PRNG fuzz、ref 重映射）与 M144 corpus 双 pin；后续：style kernel UST1 输出逐字节 parity（M182）、布局 AIRS vs UST1 输出逐字节 parity（阶段 3）、度量单源逐位对拍（阶段 3 尾部）、阶段 5 后单一黄金。oracle 不放宽（逐字节/逐行），未跑层级只登记到已跑层级（Rust 单元 → Node parity → 浏览器像素非回退 → 干净窗正式门）。

## 8. 风险与开放决策

| 风险（已按实现复核） | 缓解/回退 |
|---|---|
| canonical 排序/去重/重编号破坏运行期 StyleRecord ref words（M165 最高风险） | 运行期强制非规范插入序（flags bit0 清 0）；canonical 形态仅用于规范身份/对拍；若切 canonical 须原子重映射 refs |
| 单字符串池的类别归属丢失（SST1 4 池 → UST1 单池） | JS 侧由引用表类型重建 4 池视图（resources/fontFamilies/keyframes/properties；gridLineNames 由 rows 形状处理）；负例覆盖引用越界/跨类别歧义 |
| SST1 f64 面 → UST1 f32 舍入漂移 | encode 时显式 f32 舍入 + 有限检查 + `-0.0` 归一；M144/M168 双 pin 与逐字节 parity 把关 |
| arena 增长重定位后 JS 写入的未跟踪字节丢失 | 契约：JS 写槽窗口到消费方调用之间不得插入其它命名空间 `ensure`；JS 每次重取指针/重建视图；后续阶段由 Rust 跟踪各槽 staged used 长度 |
| CoreArena 段表先于核心链接落地成双事实源 | 已实现 Rust 单例为唯一 arena（M170），JS CoreArenaLayout 仅测试协议件，退役/重写为参考模型待做；不新增 arena 导出（保 112 契约） |
| 度量权威合并改变既有断行（缩放派生差异） | 阶段 3 尾部逐位 parity 门；不一致停在双源保留直至查清；FAF1 v2 默认不改变既有数值语义（M158/M159/M166 测试） |
| 一次性切换不可归因 / 回归堆积 | 阶段 0–5 逐步回退点 + ADR-032 迁移期 backlog（`docs/09` §0.1i）逐项登记，稳定化阶段清零 |

开放决策状态（2026-12-30）：

- **D-0（已裁决，M165 Phase 0）**：采用 M134/M135 实现的 **12 表 + 单池** UST1 为规范线格式；旧 field_id 1..32 设计作废；本文 §2 已按此重写。
- **D-1 流版本演进**：保持 `stream_version = 1`；扩展通过已知 `fieldMask` 位与 `tableVersion`（仅在破坏兼容时升版），未知 mask/版本 fail-closed。
- **D-2 上限**：已实现 `UST1_MAX_ROWS_PER_TABLE = 1,048,576` / `MAX_CHILDREN = 4096` / `MAX_TRACK_DEPTH = 8`（`crates/audit-ust1 constants.rs`，与 ASV2 一致）；保持。
- **D-3 FAF1 v1/v2 并存期**：**仍未决**——JS 默认编码 v2、烘焙器 v2、Rust 解 v1/v2 已落，但 Rust 默认编码仍 v1、v1 解码退役窗口与阶段 3 parity 全绿同节点的时限待定。
- **D-4 gridTracks**：**部分已实现**——扩展位 0x1f（autoFlow/placement lines/templateAreas/area/flags）与 textExtras 0x01（fontChainId）已在 codec；JS `gridTracksRowFromStyle` 尚未发射扩展字段，autoColumns/autoRows 新位（bits 5/6）未批准；废止 AIRS grid 2–12 前须先补齐 emitter 与位裁决。
- **D-5 ellipsis advance 权威出口**：**仍未决**——在字体权威阶段 3 尾部落地前保留 AIRS 字段 18 的 host 实测 advance；落地后优先 UST1 扩展/font hook 供给，不新增导出（保 112 契约）；`fontChainId` word 124 维持占位 0。
- **D-6 身份模型（M165 Q4）**：当前以 ref-word 身份（StyleRecord ref words 108..119 + 非规范 UST1 行序）为已实现事实；是否需要独立 `style_id` 键控的 canonical 身份流列为后续开放议题，不阻塞当前收敛。

## 9. 验证记录（M185 同步时实测）

- `node --test test/smoke.test.mjs`：6/6 exit 0（白名单/链接/锚点自检；`EXPECTED_DOC_FILENAMES` 含 `14-P6-SIDETABLE-METRICS-DESIGN.md` 且 README 导航含 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 锚点）。
- `git diff --check`：提交前执行并记录于任务报告。
- 线格式核对：`crates/audit-ust1/README.md`（normative）、`src/air-contracts/ust1-codec.mjs`（JS 镜像）、`test/air-ust1/ust1-rust-js-parity.test.mjs`（M168 parity）、`test/air-ust1/ust1-golden-corpus.test.mjs`（M144/M168 pin）；产物字节/sha 见 `docs/13` §0（`820de50b` 实测）。
- 相对链接只指向既有落盘文档与同目录文件；本文不新增未登记文件名引用（`UST1`/`FAF1 v2`/`CoreArena` 为设计名，非文件名）。
