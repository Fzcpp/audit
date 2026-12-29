# 14 · P6 边表与字体度量设计（UST1 / StyleRecord rev1 / FAF1 v2 / CoreArena）

> **状态**：P6 设计文档（survey 产出，as-of Tower 基线 `audit-tower-base = f280b627`，与 [`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md) 同步，M137 于 2026-12-29 落盘登记；M137 r1 评审 P1-1 订正：原以 `ac493eaa` 快照口径写作，现行事实层已重锚到合并基线；r2 再锚至 `659e887d` 并资质化 M140 FAF1 v2 JS Codec、M146 CoreArena 段布局 JS 协议两处合同在先事实；r3 再锚至 `f280b627` 并资质化 M139 Rust FAF1 v2 codec／M141 rev1 发射／M138 `arena.rs` 模块／M143 authority 消费桥四处合入事实，见诚实边界与 §0/§4.2/§5）。来源：M112 边表/度量统一设计 survey（分支 `feat/survey-side-table-metrics-unification` 仍在 `0c419b9b`、无先行提交；本篇按 M112 任务单范围与现行代码事实综合定案，不是实现完成声明）。
> **诚实边界**：本文是**设计定案**，不是合入事实。UST1 单流、StyleRecord rev1 布局消费与共享身份端态接线、`FAF1 v2` 单一权威接线（阶段 3 切换）、CoreArena 核心内零拷贝交接启用与迁移阶段 0–5 均**尚未实现**；例外四处合同/模块已在基线内但均未端态接线：M140 `FAF1 v2` JS Codec（`src/air-font/font-asset.mjs`：版本 2 opt-in 编码、v1 默认/只读兼容解码，units 式存储）、M139 Rust `crates/audit-font-metrics` codec crate（未接线：无 crate 依赖、烘焙/消费仍走现行两线）、M141 样式侧 rev1 发射（Rust `rev1.rs` 校验/opt-in 发射已落，布局消费与 JS 桥消费未落）、M138 Rust `crates/audit-core/src/arena.rs` 模块（`pub mod arena` 已落，段表未写入 `ABI.md`、未启用交接）、M146 CoreArena 段布局 JS 协议层（`src/air-kernel-core/core-arena-layout.mjs`：四命名空间段布局协议，基于 M104 `SharedArena`）与 M143 text-layout authority 消费桥（JS 侧，度量缺失 fail-closed）——均为合同/模块在先、核心内端态未接线，不得升格为端态已实现。四命名空间已真链接进同一 `audit_core.wasm`（M115，基线内实测 1,498,628 B / 112 exports、`air_core_capabilities()` 返回 `0x7e`，见 `13` §0），SST1×AIRS 双流与字体度量双源仍在原地。本文不改变任何硬门数字；收益、体积、时延均为【估算/推断】或【未证实待验】，不得升格为实测结论。
> **定位**：为 `13` §4（Side 表缺口）、§5（字体度量权威）、§7（零拷贝 arena）提供可实施的数据结构与迁移契约；实施以本文定案为前置的条目在 `13` §3/§11.1 登记。硬边界以 `00-VISION-AND-BOUNDARIES.md` §3/§4/§5 为准，本文不得放宽。

## 0. 证据分层与 as-of 口径

- 【代码实证】现行双流事实与 `13` §4/§5 一致（基线 `f280b627` 本仓核对；M137 r3 复核）：样式侧 `crates/audit-style-kernel/src/side_tables.rs` 的 SST1 原型二进制 dump（magic `SST1`、version 2、12 类 typed side 表＋4 个字符串 intern 池（resources/fontFamilies/keyframes/properties），行对象镜像 JS 发射器 `style-record-v2-emit.mjs` 的 `addSideRowRuntime`，1-based 行 id 与插入序）；布局侧 `crates/audit-layout-kernel/src/layout/side_tables.rs` 的 AIRS 纯数值 u32 word 流（word0 magic `AIRS` 0x4149_5253、word1 version 1、word2 record_count，逐记录 `style_id + field_count + (field_id, payload_len, payload…)`，字段 1–20（含 18–20 字段，M117），空流清空、未知字段/畸形 payload/尾随 word/非有限 f32 原子拒绝）。StyleRecord v2 schema rev1 的 JS 合同与严格解码器已在基线内（M136，`src/air-contracts/style-record-v2.mjs`：`STYLE_RECORD_V2_SCHEMA_REV_V1 = 1`），UST1 本体仍未实现、仅有 Stage-0 黄金语料 pin（M144，`test/air-ust1/`）。同类合同/模块在先事实另有（M137 r2/r3 补记，详情见诚实边界/§4.2/§5）：FAF1 v2 的 JS Codec（M140，`src/air-font/font-asset.mjs`，版本 2 opt-in）、Rust `audit-font-metrics` codec crate（M139，未接线）、样式侧 rev1 发射（M141，`rev1.rs` opt-in，布局未消费）、CoreArena 段布局 JS 协议层（M146）与 Rust `arena.rs` 模块（M138，未写入 `ABI.md` 段表）、text-layout authority 消费桥（M143，JS 侧 fail-closed）均已在基线内，但 Rust 单一权威接线、阶段 3 切换与核心内零拷贝交接启用仍未实现。
- 【代码实证】字体度量双源：`audit-font-shaper` 的 `fs_*`（GPOS `kern` 优先＋`kern` 表回退，无 GSUB shaping，`fs_check_shaping` 41/42/43 fail-closed）与布局内核内 FontAsset/FontRun 度量桥（`crates/audit-layout-kernel/src/style/font_asset.rs` FAF1 解码、`layout/font_advance.rs`、`layout/font_run_bridge.rs`；运行期 `font-asset.mjs`、wx 侧构建期烘焙 `font.faf1`）。绑定层以 `fontHash`/`faceIndex`/`metricAlgoVersion` 防混表；`fontMetricsId`（样式字段 FNV）与行级 `fontHash` 不是同一层标识，不得混称。资质化（M137 r2/r3）：运行期 `font-asset.mjs` 的 FAF1 解码现已兼容 v1 与 M140 落地的 v2（§4.2），Rust 侧现行 `font_asset.rs` 仍只解 v1；M139 的 Rust `audit-font-metrics` crate 已备 v2 codec 但未接线（布局/样式未消费，烘焙端态仍待阶段 3）；M143 text-layout authority 桥已在 JS 侧消费 shaper 度量并对缺失度量 fail-closed。
- 【代码实证】独立四产物仍为 0 imports、各自独立线性内存，四份通用导出（`memory`/`__data_end`/`__heap_base`）各一份；统一核心 `audit_core.wasm` 已真链接四命名空间（M115，基线内以 rlib 路径依赖链入，`crates/audit-core/Cargo.toml` 四依赖齐备），实测 1,498,628 B / 112 exports / 0 imports、`air_core_abi_version()=1`、`air_core_capabilities()=0x7e`（112 项导出与能力掩码契约见 M94/M111/M110 与 `13` §0/§2）。本文设计的 UST1/FAF1 v2/CoreArena 是同一统一核心内存之内的进一步收敛（§5），不是链接本身。
- 【未证实待验】UST1/FAF1 v2/CoreArena 的体积、冷实例化、冷挂载、稳定帧时延、像素非回退均未实测（未跑正式干净窗；M1/M2 硬门现状不变）。本文一切「减少拷贝/收敛黄金」表述只描述结构目标，不承诺数值收益（ADR-030：不承诺 wasm 一定更小）。

关联：[`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md)（计划单一事实源）、[`DECISIONS.md`](DECISIONS.md) ADR-021/ADR-028/ADR-030、`crates/audit-core/ABI.md`（112 导出契约，本文增补件最终落此）。原子语义沿 AIRS「整批校验—全有或全无」；parity oracle 不放宽（逐字节/逐行）。

## 1. 目标与非目标

目标：

1. **单流单黄金**：SST1 行镜像与 AIRS word 流收敛为一条规范流 **UST1**（§2），parity 只剩一套 oracle；同一逻辑属性只有一份表示与一份校验。
2. **共享样式身份**：StyleRecord v1 以 `style_id` 为唯一行身份（§3），样式行与布局记录同键同号，消除 JS 桥手工对齐错位面。
3. **单一字体度量权威**：冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间一处计算并缓存，FAF1 v2 为其烘焙/传输形态（§4）；布局/样式消费同一结果，禁止第二条独立测宽线给出不同数值。
4. **CoreArena 零拷贝交接**（§5）：JS 一次写入、核心内按段直读，跨命名空间交接（样式行→布局、度量→断行、布局行→渲染入参）在核心内完成。
5. **分阶段可回退**（§6 阶段 0–5）：每步保持四独立 crate 可构建/可测试/可回退；双写→单写→删旧，任一阶段失败不影响现有运行链。

非目标：不做一次性全量重写；不改数值语义、硬门阈值与像素口径；不把栅格纳入核心（字形光栅化仍走宿主 canvas 族，见 §4 残余）；不删除四独立 crate 构建（退役另立任务）；不引入 JS 侧重复计算实现（ADR-030 禁令）。

## 2. UST1 统一边表：数据结构与字段总表

### 2.1 设计原则

- **以 `style_id` 为唯一行身份**：UST1 记录键即 StyleRecord rev1 的 `style_id`（§3）；废弃样式侧插入序 1-based 行 id 与布局侧 `style_id` 两套命名空间并存。
- **字段级 payload 版本化**：流头带流版本，字段带 payload 长度；未知字段、畸形 payload、尾随 word、非有限 f32、重复 `style_id` 一律整批原子拒绝（沿 AIRS 语义，保留旧表）。空流语义钉死：零长输入与「头＋record_count=0」等价于清空（§6 兼容期保留读取）。
- **热/冷分工不改**：128-word StyleRecord v2 热标量字段仍在热记录内；UST1 只承载当前 SST1×AIRS 的边表面（渐变/阴影/变换/裁剪/滤镜/背景层/动画/textExtras/tableStyles/图、grid 模板/放置、table 属性、原始 UA table display、text-overflow、transform 百分比标志、数值 vertical-align）。UST1 是边表收敛流，不是 StyleRecord 热记录本身的重定义。
- **字符串不进 word 流的数值面**：SST1 的 4 个字符串 intern 池（resources/fontFamilies/keyframes/properties）以「段」形式进入 CoreArena（§5），UST1 数值面只带池 id 索引（0=无），不拼字符串。
- **校验单点**：字段 schema 只在 UST1 解码器一处校验一次；样式命名空间与布局命名空间消费同一解码结果，禁止两侧各解一遍、各判一次合法性。

### 2.2 流格式（规范）

```text
byte 0..4   magic = "UST1" (0x5553_5431)
u32 stream_version = 1
u32 record_count
per record:
  u32 style_id          (unique, != 0; 0 保留为「无样式」哨兵)
  u32 field_count       (<= 64, 见负例矩阵上限)
  per field:
    u32 field_id        (unique within record)
    u32 payload_len     (words, <= 65536)
    payload[payload_len] (u32 words; f32 以 IEEE-754 bits 存, 文本 blob 一字节一 word 低 8 位)
```

- 对齐：与 AIRS 一致，整流按 u32 word 对齐读；byte 向段（池字符串、FAF1 载荷）走 CoreArena 段表，不混进 word 流尾随区。
- 终局校验：解码结束必须恰好消耗整流；多余 word、截断 payload、count 与实际不符均为畸形，整批拒绝并保留旧表（与 AIRS 尾随 word 拒绝同语义）。
- 兼容：`stream_version` 不符直接拒绝（不做向前猜测解码）；版本演进规则见 §8 开放决策 D-1。

### 2.3 字段总表（SST1 × AIRS 收敛映射）

下表为定案映射，「来源」列指现行流；实施时字段 id 数值以 `crates/audit-core/ABI.md` 增补件为最终清单，变更须同步修订本文并经评审。payload 语义能复用 AIRS/SST1 现行定义者原样搬运，不借收敛之名改数值。

| UST1 field | 名称 | 来源 | payload 概要 | 消费方 |
|---|---|---|---|---|
| 1 | display override | AIRS 1 | `[code]` | 布局 |
| 2–5 | grid-template-columns/rows、grid-auto-columns/rows | AIRS 2–5 | track list（trackNode kinds 沿 AIRS） | 布局 |
| 6 | grid-auto-flow | AIRS 6 | `[bits]` bit0=column, bit1=dense | 布局 |
| 7–10 | grid-column/row start/end | AIRS 7–10 | line value kinds 沿 AIRS | 布局 |
| 11 | grid-template-areas | AIRS 11 | `[byte_len, byte…]` | 布局 |
| 12 | grid-area | AIRS 12 | `[byte_len, byte…]` | 布局 |
| 13–17 | table-layout/border-collapse/border-spacing/caption-side/empty-cells | AIRS 13–17 | 沿 AIRS 编码 | 布局 |
| 18 | text-overflow | AIRS 18 | `[1=clip,2=ellipsis,(opt) advance]`；advance 改由字体权威供给（§4） | 布局＋字体 |
| 19 | transform pct flags | AIRS 19 | `[flags]` | 布局＋渲染 |
| 20 | vertical-align（数值） | AIRS 20 | `[unit, f32bits]` | 布局 |
| 21 | gradients | SST1 | 行对象字段镜像（linear/radial/conic 及 repeating） | 渲染 |
| 22 | shadows | SST1 | 行对象字段镜像 | 渲染 |
| 23 | transforms | SST1 | 行对象字段镜像（含 rotate/skew） | 渲染 |
| 24 | clipShapes | SST1 | 行对象字段镜像 | 渲染 |
| 25 | filters | SST1 | 行对象字段镜像 | 渲染 |
| 26 | backdropFilters | SST1 | 行对象字段镜像 | 渲染 |
| 27 | backgroundLayers | SST1 | 行对象字段镜像（含 3/4 值边偏移位置） | 渲染 |
| 28 | animations（animation＋transition 条目） | SST1 | 行对象字段镜像 | 渲染 |
| 29 | textExtras | SST1 | 行对象字段镜像 | 渲染 |
| 30 | tableStyles | SST1 | 行对象字段镜像 | 渲染 |
| 31 | images | SST1 | 行对象字段镜像 | 渲染 |
| 32 | gridTracks（预留） | SST1（现空） | 现行 PoC 空表；需该表的节点仍报类型化行错误，UST1 不在本期发明其内容（见 §8 D-4） | 布局 |

说明：

- SST1 行的数值保真要求不变：f64 同值、字段相等判同（沿现有行镜像语义），UST1 编码时逐字段搬运，禁止 f32 截断漂移（AIRS 面 f32 bits 沿 AIRS 现行口径，两面不得互相串改精度）。
- `text-overflow` 的 ellipsis advance 在 UST1 中仍是字段内可选 f32，但其**来源**改为字体命名空间权威出口（§4），JS 桥不得再填外部实测值。
- 字符串池（resources/fontFamilies/keyframes/properties）不占 field_id，作为 CoreArena 段随流同批校验（§5）；池 id 规则沿 SST1：1-based，0=无。

### 2.4 校验与原子性（收敛后契约）

整批校验—全有或全无：任一记录/字段畸形则整流拒绝、保留旧 UST1 表与旧池内容，不做部分提交。拒绝类目与错误码在 ABI.md 增补件逐项登记（未知 field、payload 越界、重复 style_id/field、非有限 f32、尾随/截断、版本不符、池 id 越界、blob 长度不符）。该契约同时替代 SST1 的逐字段相等＋行错误上报口径（迁移期双写阶段两套并行、单写后以 UST1 为准，见 §6）。

## 3. StyleRecord rev1：共享样式身份

- **身份定义**：`style_id` 为样式行唯一身份，由样式命名空间在注册时分配（单调发号、会话内不复用已释放号，溢出 fail-closed）；StylesRecord 热记录（现 v2 128-word）与 rev1 为同表不同版表述：热标量字段布局不变，rev1 明确「热记录第 k 字即 style_id、边表记录以同值 style_id 关联」为规范关系，禁止新增第二套行号。
- **废弃双命名空间**：SST1 插入序 1-based 行 id 在迁移完成后退役；过渡期 JS 发射器双写（行 id＋style_id 同行登记）供 parity 对拍，单写后只写 style_id。布局侧 AIRS 记录键本就是 style_id，UST1 沿用，无需改键。
- **多会话隔离**：`style_id` 的命名空间是会话（`thread_local` 会话池，`13` §6）；多会话交错下同数值 id 不同会话互不串扰，交错负例入红门（沿 `13` §10）。跨会话不得裸传 style_id 过界，必须经会话句柄带入。
- **增量重发**：同 style 的边表字段变化以「整记录替换」重发（UST1 记录级原子），不做字段级增量拼贴；热记录增量与边表替换在同一批次提交点对齐，失败整批回滚保留旧表（Full 重建语义不变）。
- **版本出口**：样式 ABI 版本沿 `air_style_abi_version` 原样保留（与核心 `air_core_abi_version` 并存，见 `13` §2）；rev1 的流版本走 UST1 头 `stream_version`，两处版本不得混用。现状（M137 r3）：M141 已落样式侧 rev1 发射与严格校验（Rust `rev1.rs`，words 120–125，rev0 输入留零），但布局消费（`TYPED_STYLE_SCHEMA_REV` 仍为 0）与 JS 桥消费未落，共享身份端态仍待实施。

## 4. 单一字体度量权威（FAF1 v2）

### 4.1 权威归属

- **唯一计算者**：冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间（`fs_*`，GPOS `kern` 优先＋`kern` 表回退）计算并缓存。布局内核内的 FontRun 度量桥与样式侧消费**同一结果**，不得再自带第二条独立测宽线。
- **缓存键收敛**：`(fontHash, faceIndex, metricAlgoVersion, codepoint/字簇)`；`metricAlgoVersion` 变更即整键失效（防混表，沿现行绑定纪律）。`fontMetricsId`（样式字段 FNV 标识）继续与行级 `fontHash` 分层，不得以一替另一。
- **舍入钉死**：`fs_*` 输出的 f32/f64 舍入规则、组合字符/变体选择符零宽、`fs_check_shaping` 41/42/43 语义原样保留并在 ABI.md 钉死；权威切换前后同一输入必须逐位一致（parity 门，见 §6 阶段 3）。41/42 命中即「不可当 plain advance 之和使用」，切换权威不改变该语义。

### 4.2 FAF1 v2（传输/烘焙形态）

- 现行 FAF1 为构建期烘焙的单 face FontAsset 二进制（Rust 侧 `style/font_asset.rs` 解码：magic `FAF1`、校验和、advance 段、kern 段、覆盖区间、行高指标，仍为 v1）。JS 侧现状（M137 r2 P2-2 资质化，r3 补 M139/M143）：M140 已在 `src/air-font/font-asset.mjs` 落 FAF1 v2 的 JS Codec（`encodeFontAsset` 版本 2 opt-in 编码、默认 v1 编码不变，`decodeFontAsset` 兼容 v1/v2，units 式存储＋显式 bake 字号/provenance；见该文件头注与 `test/air-font/font-asset-faf1-v2.test.mjs`）；M139 已在 Rust 落 `crates/audit-font-metrics`（canonical 度量模型＋FAF1 v2 codec，含 `decode_faf1_v2_with_identity` 三元组绑定）但未接线；M143 text-layout 已在 JS 侧消费 shaper 权威度量并对缺失度量 fail-closed。**v2 是 v1 的收敛版**：内容（advances/kerns/metrics/coverage/prohibit 区间）不变，变化在归属与校验面：需要注意 M140/M139 已落的 codec 与下述设计端态的区别——端态要求字体命名空间权威烘焙（Rust `fs_*` 同一算法产出）、三元组校验在消费点生效与阶段 3 度量权威切换（§6），Rust 单一权威接线与阶段 3 切换仍未实现，M140 JS Codec／M139 codec 不得读作端态已落地：
  1. 烘焙者改为字体命名空间权威（构建期由 `fs_*` 同一算法产出），烘焙字号与缩放规则在文件头显式登记，禁止「烘焙字号下数值被另一字号行私自缩放」这一隐性通道（现行 `font_advance.rs`/`font_run_bridge.rs` 的线性缩放派生须改为显式请求参数＋同源计算）。
  2. 头带 `metricAlgoVersion` 与上游 `fontHash`/`faceIndex`，解码时校验三者与缓存键一致，不一致整资产拒绝（不污染注册表，沿 `register_font_asset` 现行失败语义）。
  3. `text-overflow` ellipsis advance 由权威按面计算后写入 UST1 字段 18（§2.3），FAF1 v2 不自带「外部实测省略号宽」。
- **栅格残余**：字形光栅化（glyph ink 渲染、canvas 图集）仍走宿主 canvas 族，不进核心；核心只管度量与 shaping 数据，`fs_glyph_bbox` 的 outline bbox 仍为度量数据不冒称栅格统一（Rsk-4 既有残余不变）。
- **wx 现行口径不变**：wx 侧预烘焙 FontAsset 默认 fail-closed（#288）与构建期 `--wasm-out` 双份产物口径不因本文改变；v2 切换在阶段 3 以 parity 门把关后另立实施任务。

## 5. CoreArena：共享输入 arena 与零拷贝交接

- **统一形态**（沿 `13` §7）：JS 薄壳一次写入（UST1 流＋热记录＋文本 run＋字体面数据＋字符串池段），核心内各命名空间按段表偏移直读；跨命名空间交接（样式解析→布局行、度量→断行、布局行→渲染入参）全部在核心内完成，JS 只收最终输出表与状态码。
- **段表契约**：arena 段表（段 id、偏移、量纲、生命周期/代际）由实施任务在 `ABI.md` 增补件钉死；本文只钉不变量：0 imports、单线程持久会话、每次 `ensure_capacity` 后 JS 侧基于最新 `memory.buffer` 重建视图、Full/增量原子回滚（出错保留旧 arena 内容并置需全量）。
- **与现行 JS 件的关系**：M104 `shared-arena.mjs`（`air-kernel-core`）为先行 JS 协议件；M146 已在此之上落段布局协议层（`src/air-kernel-core/core-arena-layout.mjs`，四命名空间 `font/style/layout/render` 段布局、fail-closed 契约，见该文件头注与 `test/air-kernel-core/core-arena-layout.test.mjs`），为 JS 协议合同在先、核心内对应面未落地（M137 r2 同类资质化，与 M136/M140 JS 合同同构）（M137 r3 补记）：M138 已落 Rust 侧 `crates/audit-core/src/arena.rs` 模块（`pub mod arena`，见该文件头注）但未接线——`ABI.md` 段表未写入、交接未启用。最终以核心内段表为单一事实源，JS 侧不得另维护一份同义段表双写（迁移期双写对拍除外，见 §6）。
- **收益口径**：零拷贝只减少 JS↔核心拷贝与重复编码；收益以冷挂载/稳定帧实测为准【未证实待验】，不以字节数推算时延。

## 6. 迁移阶段 0–5（staging）

每阶段须过对应门（见 §7）才进下一阶段；阶段间默认路径不变（独立四产物），任一阶段可回退到上一阶段且不影响运行链。改 Rust 的阶段须同提交重编 `dist/*.wasm`＋`cargo test`＋定向 Node 套件（AGENTS §2C）。

| 阶段 | 内容 | 入口/验收 |
|---|---|---|
| 0 基线冻结 | 冻结 SST1（v2 dump）与 AIRS（field 1–20）现行黄金；登记逐字段对照表（UST1 field ← 来源流字段）与双流 parity 现状（哪些属性双表示、哪些单表示） | 对照表落 ABI.md 增补件草案；黄金不回改 |
| 1 UST1 编解码器（Rust） | 样式＋布局两命名空间共用同一 UST1 解码器；只读消费（双写期读旧、试算读新），整批原子拒绝语义与 §2.4 一致 | 负例矩阵全绿（§7）；SST1/AIRS 现行测试不红 |
| 2 JS 双写 | JS 发射器同批双写 SST1 镜像行＋UST1 流（style_id 同号对齐）供 parity 对拍；布局侧双读对拍（UST1 解码结果与 AIRS 解码结果逐字段等价才放行） | 双黄金逐字段等价；不等即红，不切读 |
| 3 度量权威切换（FAF1 v2） | 布局/样式度量改走字体命名空间同一缓存；FAF1 v2 烘焙/注册切换；ellipsis advance 改权威供给并写入 UST1 字段 18 | advance/kern/bbox/行高逐项逐位 parity；41/42/43 语义不变；混表键失效负例绿 |
| 4 单写单读＋CoreArena | JS 只写 UST1＋CoreArena 段；核心内零拷贝交接上线（注入臂默认不变，经 parity/像素门后才评审切默认） | 跨命名空间零拷贝链 parity 全绿；浏览器像素非回退 |
| 5 删旧双流 | 删除 SST1 dump 消费与 AIRS 旧流读取（保留 AIRS 空流清空语义映射）；字符串池段表成唯一供给；独立四产物退役另立任务 | 单一黄金；删除后全量定向套件绿 |

阶段纪律补充：阶段 2 的「双写」是过渡对拍手段，不得长期保留（删旧时点由阶段 5 门裁决）；阶段 4 切默认前默认仍为独立四产物（沿 `13` §3 P6-5 口径），切默认后回退路径为独立四产物直至退役任务完成。

## 7. 负例测试矩阵与 parity oracle

负例矩阵（每行至少一例「删断言即转红」；整批原子拒绝、保留旧表）：

| 类 | 用例 |
|---|---|
| 流头 | magic 错、stream_version 不符、record_count 与实际不符、截断、尾随 word（UST1 与 AIRS 两流迁移期各一例） |
| 记录 | 重复 style_id、style_id=0（哨兵误用）、field_count 超上限、空流两形态（零长 / count=0）等价清空 |
| 字段 | 未知 field_id、record 内重复 field_id、payload_len 超上限/与剩余不符、track/blob 长度不符 |
| 数值 | 非有限 f32（NaN/±Inf）、SST1 面 f64 同值被 f32 截断、AIRS 面误填 f64 宽度 |
| 字符串池 | 池 id 越界、池段截断、重复登记同 id 不同串 |
| 身份/会话 | 双写期行 id 与 style_id 错位、多会话交错同号不同值、跨会话裸传 style_id |
| 度量 | `(fontHash,faceIndex,metricAlgoVersion)` 任一分量漂移、FAF1 v2 头三元组不一致、41/42 序列被当 plain advance、43 未评估冒充可测宽、混表缓存命中异面数据 |
| arena | `ensure_capacity` 扩容后用旧视图写、段表偏移越界、代际过期段被读 |

parity oracle 收敛：阶段 0–2 双黄金（SST1 镜像＋AIRS 流）逐字段对拍；阶段 3 起度量单源对拍（`fs_*` 出口 vs 布局消费值逐位）；阶段 5 后单一黄金（UST1 解码结果＋权威度量表）。任何阶段 oracle 不放宽（逐字节/逐行既有口径），未跑层级只登记到已跑层级（Rust 单元→Node parity→浏览器像素非回退→干净窗正式门，沿 `13` §9 分层）。

## 8. 风险与开放决策

风险（与 `13` §10 对应条目的边表/度量分册）：

| 风险 | 缓解/回退 |
|---|---|
| UST1 收敛引入数值漂移（SST1 f64 面与 AIRS f32 面互相串改） | 阶段 0 冻结黄金＋阶段 2 双写逐字段对拍；两面精度边界在 §2.3 钉死，漂移即红不切读 |
| style_id 分配/复用错误致边表错位（双写期行 id 并存） | 单调发号不复用＋双写期同号对齐校验；单写后行 id 退役，错位面消失 |
| 度量权威合并改变既有断行（缩放派生差异） | 阶段 3 逐位 parity 门；不一致停在阶段 3，双源保留直至查清 |
| CoreArena 段表先于核心链接落地成双事实源 | 段表单一事实源纪律（§5）；JS 侧双写仅作迁移期对拍 |
| 一次性切换不可归因 | 阶段 0–5 逐级回退点（§6），每阶段独立回退 |

开放决策（须在对应实施任务开工前由主管裁决并回写本文/ABI.md，本文不代裁）：

- **D-1 流版本演进**：`stream_version` 递增规则（加字段是否升版、旧解码器遇新版字段的拒绝/跳过策略）。建议：加字段升 minor 且旧解码器整批拒绝（fail-closed 优先）。
- **D-2 field_count/payload 上限**：§2.2 暂定 64/65536（沿 AIRS 现行 `SIDE_MAX_FIELDS=32`/`SIDE_MAX_FIELD_WORDS=65536` 的上位）；是否放宽到覆盖 SST1 行对象面，须以真实语料计数定案。
- **D-3 FAF1 v2 与 v1 并存期**：双注册双读对拍的时限与删除 v1 解码的门（建议与阶段 3 parity 全绿同节点）。
- **D-4 gridTracks**：SST1 现空表在 UST1 的字段 32 预留是否在本期填充，抑或维持「需该表报类型化错误」现状另立任务。
- **D-5 ellipsis advance 的权威出口形态**：走 `fs_*` 新增出口还是核心内字体命名空间直算写字段；须与 `ABI.md` 112 导出契约对账（新增导出须走三处同步：core、门工具、校验器）。

## 9. 验证记录（本文落盘时应跑）

- `node --test test/smoke.test.mjs`：白名单/链接/锚点自检（6/6 为预期；`EXPECTED_DOC_FILENAMES` 含 `14-P6-SIDETABLE-METRICS-DESIGN.md` 且 README 导航含 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 锚点，M137 同批登记，见 `13` §12）。
- `git diff --check`：提交前执行。
- 相对链接只指向既有落盘文档与同目录文件；本文不新增未登记文件名引用（`UST1`/`FAF1 v2`/`CoreArena` 为设计名，非文件名）。
