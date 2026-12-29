# 13 · P6 持久核心统一计划（Persistent Core Unification）

> **状态**：计划与进度文档，as-of Tower 基线 `audit-tower-base = f280b627`（2026-12-29 核对；初版落盘基线为 `0c419b9b`，M108）＋ M66 survey 结案 ＋ M94–M114 波次同步（M125）＋ M112 设计落盘登记（M137）＋ M115 真链接同步（M137 r1 P1-1 重锚，r2 再锚至 `659e887d` 并资质化 M140/M146 JS 合同在先事实，r3 再锚至 `f280b627` 并资质化 M139 Rust FAF1 v2 codec／M141 rev1-emit／M138 `arena.rs` 模块／M143 authority 消费桥四处合入事实）。**已合入**：M94 统一核心建仓、M95–M98 四 kernel `core_embed` rlib 嵌入 API、M99–M104 JS 核心库、M105 wasm-pack 清单、M106 wx 导出 profile、M107 ABI 矩阵测试、M108 本计划、M109 浏览器 `.wasm.br` 回退、M110 报告校验器、M111 导出面门工具、M113 布局注入臂、M114 渲染注入臂；M112 的设计结论已落盘为 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md)（UST1／StyleRecord rev1／FAF1 v2 单一权威／CoreArena／阶段 0–5／负例矩阵与开放决策，设计定案而非实现）。**尚未合入**：M112 设计的实施（边表/度量收敛与 UST1/FAF1 v2/CoreArena 为后续波次，见 §11.1；四 kernel 真链接已由 M115 合入）。**诚实边界**：`crates/audit-core/dist/audit_core.wasm` 已由 M115 真链接四命名空间（基线内实测 1,498,628 B / 112 exports、`air_core_capabilities()` 返回 `0x7e`，四 rlib 以路径依赖链入同一 cdylib）；112 导出与能力掩码 `0x7e` 已是当前产物事实而非仅目标契约（见 §0/§11）。落地状态一律以各任务合入后的 `git log` 与本仓 `docs/09` §0 台账为准。
>
> **定位**：ADR-030「重 Rust 轻 JS」终态愿景在计算内核侧的工程收敛计划——把目前四份独立 Rust wasm（布局、样式、渲染计划、字体 shaping）统一为**一份持久 cdylib、单一线性内存、单一 ABI 导出面**，双宿主（微信小游戏合集／浏览器）共用同一份核心产物。本文是 P6 的单一事实源；硬边界与统一硬门数字仍以 `00-VISION-AND-BOUNDARIES.md` §3（H1–H8）与 §4/§5 为准，本文不得放宽其中任何阈值。关联：[`DECISIONS.md`](DECISIONS.md) ADR-021 / ADR-028 / ADR-030、`ARCHITECTURE-NO-COMPROMISE.md` Phase B/C 与 §6、`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7／§0.7、[`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md)（边表/度量/arena 设计分册，§4/§5/§7 的定案细节）。

## 0. 证据分层与 as-of 口径

- 【代码实证】五 crate 当前产物实测（Node `WebAssembly.instantiate` 的 exports＋文件字节，M137 r1 于 `51f40bf9` 实测、r2 复核至 `659e887d`、r3 于 `f280b627` 以 `WebAssembly.Module.exports/imports`＋文件字节复测五份 dist；`659e887d..f280b627` 区间仅样式 dist 随 M141 变化，其余四份 blob 未变）：统一核心 `crates/audit-core/dist/audit_core.wasm` **1,498,628 B / 112 exports / 0 imports**（M115 真链接四命名空间，实测 `air_core_abi_version()=1`、`air_core_capabilities()=0x7e`）；独立四产物仍各自可构建（布局 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **886,395 B / 37 exports / 0 imports**；样式 `crates/audit-style-kernel/dist/audit_style_kernel.wasm` **544,935 B / 18 exports / 0 imports**（M141 rev1 发射合入后）；渲染计划 `crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm` **122,163 B / 46 exports / 0 imports**；字体 `crates/audit-font-shaper/dist/audit_font_shaper.wasm` **188,478 B / 18 exports / 0 imports**）。五者均为 `crate-type = ["cdylib", "rlib"]`、0 imports【代码实证】（`crates/*/Cargo.toml`；`audit-core` 以四 rlib 路径依赖链入四命名空间）。
- 【代码实证】四份原始导出合计 37＋18＋46＋18 = **119** 项，其中每个 crate 各有一份 `memory`/`__data_end`/`__heap_base`（四份通用导出，统一后只保留一份 3 项）。**112 项是统一 ABI 的目标契约数**（34＋15＋43＋15＝107 个命名空间函数＋`air_core_abi_version`＋`air_core_capabilities`＋`memory`＋`__data_end`＋`__heap_base` = 112），由 M94 任务单定义、M111 门工具按此校验、M110 报告校验器按此复核【任务单口径】。119→112 的差额 7 项＝重复通用导出收敛 9 项（12→3，四个 crate 各一份的 `memory`/`__data_end`/`__heap_base` 三项收敛为一份三项）减新增核心导出 2 项（`air_core_abi_version`/`air_core_capabilities`）；其成立前提是四命名空间函数面在抽取时不增减（布局 34、样式 15、渲染 43、字体 15，各命名空间当前导出总数减该 crate 的 `memory`/`__data_end`/`__heap_base` 三项通用导出），且各命名空间原有 `*_abi_version` 出口原样保留（布局/样式/渲染有 `*_abi_version`，字体 `fs_*` 无，与核心版本出口并存，版本语义在 `ABI.md` 逐项对照）。**最终导出清单以 M94 落盘的 `crates/audit-core/ABI.md` 与 M111 门工具的期望表为准**；若抽取中函数面变更，须同步修订本数并经评审，不得静默漂移。
- 【未证实待验】统一核心的 Brotli 压缩比、冷实例化与冷挂载耗时、稳定帧时延均未实测（raw 1,498,628 B 已实测，见上行；压缩与时延口径仍待 M110/M111 双门登记）；四个独立 crate raw 合计 886,395＋544,935＋122,163＋188,478＝**1,741,971 B**（`f280b627` 实测）为独立路径上限参考，统一后共享同一份 std/运行时与单一内存，去重后通常更小，但不承诺数值【估算/推断】。不承诺 wasm 一定更小（ADR-030）。

## 1. 目标

1. **单一产物**：一份 `crates/audit-core` cdylib wasm（`audit_core.wasm`）同时服务布局、样式、渲染计划、字体四命名空间；JS 侧不再分别实例化四份 wasm、不再维护四份独立 `memory` 视图与四套加载失败路径。
2. **单一内存**：四命名空间共用同一线性内存与同一套常驻状态（会话、样式池、side 表、字体面缓存）；跨命名空间零拷贝交接（样式行→布局、字体度量→布局、布局行→渲染计划）成为可能，最终收敛到共享输入 arena（§7）。
3. **单一 ABI 契约**：112 项导出面＋`air_core_capabilities()` 位掩码＋`air_core_abi_version()` 版本出口，命名空间前缀原样保留（`air_layout_*`/`air_style_*`/`air_render_*`/`fs_*`），现有 JS 绑定改动最小化；漂移由门工具 fail-closed 检出（§8）。
4. **双宿主同核心**：微信（`WXWebAssembly.instantiate` 路径字符串加载 `.wasm`/`.wasm.br`）与浏览器（`WebAssembly.instantiate` 字节加载）消费同一份产物与同一 ABI；宿主差异只留在加载器与 JS 薄壳（ADR-028 同核心定位）。
5. **分阶段可回退**：每一步保持四独立 crate 可构建、可测试、可回退；统一核心先以注入臂并行验证（默认路径不变），parity 全过才切默认，任何一步失败不影响现有运行链。

非目标：不做一次性全量重写；不改数值语义、硬门阈值与像素口径；不删除四独立 crate 的构建（直至统一核心正式门通过后另立退役任务）；不引入 JS 侧重复计算实现（ADR-030 禁令）。

## 2. 统一产物契约（112 导出）

`crates/audit-core` 形态（M94 任务单）：Rust cdylib＋rlib，`wasm32-unknown-unknown`，**0 imports**，导出 `memory`、`__data_end`、`__heap_base`（cdylib 默认）与 109 个命名空间函数（含 2 个核心出口），总计 **112 项导出**。构成表：

| 命名空间 | 函数数 | 前缀 | 来源 crate | 备注 |
|---|---|---|---|---|
| 布局 | 34 | `air_layout_*` | `audit-layout-kernel` | 含 `air_layout_abi_version`，统一后原样保留，与核心版本出口并存（见 §0 算术口径） |
| 样式 | 15 | `air_style_*` | `audit-style-kernel` | 含 `air_style_abi_version`，原样保留同上 |
| 渲染计划 | 43 | `air_render_*` | `audit-render-plan-kernel` | 含 `air_render_abi_version`，原样保留同上 |
| 字体 shaping | 15 | `fs_*` | `audit-font-shaper` | 无独立版本出口（现 18 项＝15 函数＋3 通用） |
| 核心 | 2 | `air_core_*` | `audit-core` | `air_core_abi_version() -> u32`（初值 1）、`air_core_capabilities() -> u32`（位掩码，逐位定义见 `ABI.md`） |
| 通用 | 3 | — | cdylib | `memory`、`__data_end`、`__heap_base`（四 crate 各一份，统一后一份） |
| **合计** | **112** | | | |

契约纪律：

- **命名不变**：四命名空间函数名原样保留，JS 绑定（`src/air-layout/rust-layout.mjs`、`src/air-kernel-bridge/*`、`src/air-font/*` 等）只换实例来源，不换调用名。
- **版本与能力**：`air_core_abi_version()` 返回统一 ABI 版本（与各命名空间旧 `*_abi_version` 的数值版本语义分开登记，`ABI.md` 逐项对照）；`air_core_capabilities()` 位掩码声明已链接的命名空间与可选能力，JS 注入臂启动时 fail-closed 校验（版本不符或能力缺失即拒绝注入、回退默认独立路径，不得静默降级）。
- **0 imports 不变**：统一核心仍为宿主零依赖模块（无 WASI、无 JS 回调导入）；字体二进制、规则文本等一律由 JS 薄壳经共享内存喂入。
- **确定性重建**：`--offline --locked` 空临时 `CARGO_TARGET_DIR` 重编与提交 `dist/` 逐字节一致（沿用 AGENTS §2C Rust 纪律）；`dist/audit_core.wasm` 与源码同提交。
- **体积口径**：统一核心 raw/Brotli 尺寸由 M110 报告校验器与 M111 门工具登记（raw、`.br` 双份、导出计数、单内存），不设自设字节预算目标（沿 ADR-029 与现行口径：仅官方包体硬限）；冷路径优化只看冷 touched codesize 与实测时间，不追总字节。

## 3. 分阶段抽取计划（staging）

阶段顺序：**布局＋样式先行，渲染计划＋字体随后**（M66 survey 结论：布局/样式已有 v2 消费与 side 表契约，耦合面最先收敛；渲染计划与字体在 JS 注入臂就绪后跟进）。前置：M94 建仓＋M95 布局 rlib 嵌入 API。

| 阶段 | 内容 | 入口任务 | 验收要点 |
|---|---|---|---|
| P6-0 | `crates/audit-core` 骨架：模块命名空间占位、`air_core_abi_version/capabilities`、`ABI.md` 112 项契约、空构建 0 imports 确定性重建 | M94 ✅ merged（`3a3aee58`，含 r2 `100d8cc0` 能力掩码 `0x7e`） | 门工具对骨架按「能力位掩码限定子集」口径校验（见 §8）；M115 真链接后骨架阶段已完成（core 现 1,498,628 B / 112 exports） |
| P6-1 | 布局 kernel 以 rlib 依赖链接进 core（`core_embed` API／force-link），独立 cdylib 保持 37 导出兼容 | M95 embed API ✅ merged（`de38306a`/`1d9ba696`）；真链接入 core 已由 M115 合入（见 §11） | 独立产物保持可构建（基线内 886,395 B / 37 exports）；core 内 `air_layout_*` 34 项行为 parity（241-box 等既有 oracle 不变）——真链接后 parity 验收按 M115 双门登记 |
| P6-2 | 样式 kernel 同法链接（15 项）；风格侧 `static mut` 全局治理（§6）与 core 单内存共存验证 | M96 embed API＋`thread_local` 治理 ✅ merged（`58067e1d`/`1d56b0cd`）；真链接入 core 已由 M115 合入 | 样式 parity；无重复 `memory` 导出；会话隔离（多会话交错）不串扰——`static mut` 已归零【代码实证】 |
| P6-3 | 渲染计划 kernel 链接（43 项） | M97 embed API ✅ merged（`d33acc4f`/`06364223`）；真链接入 core 已由 M115 合入 | render-plan parity（既有 kernel-bridge parity 套件全绿）——真链接后 parity 验收按 M115 双门登记 |
| P6-4 | 字体 shaper 链接（`fs_*` 15 项）；字体度量权威收敛（§5，设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §4） | M98 embed API ✅ merged（`f8e111a8`/`7d36b75f`）；真链接入 core 已由 M115 合入；M112 设计实施（FAF1 v2 单一权威）仍待后续波次 | shaping parity；`fontHash`/`faceIndex` 绑定不漂移 |
| P6-5 | JS 注入臂：布局（M113）、渲染（M114）注入臂已落盘（默认路径不变）；经 parity/像素门后才切默认；样式/字体绑定同法跟进 | M113 ✅ merged（`0cbe20a3`）、M114 ✅ merged（`ac493eaa`）；切默认待后续波次评审（M115 真链接已使 112 导出/能力掩码成为产物事实） | 注入臂 fail-closed（版本/能力不符回退独立路径）；默认仍为独立四产物，直至退役任务另立 |
| P6-6 | 共享输入 arena 与 side 表统一（§4/§7，设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §2/§5/§6） | M112 设计已落盘 docs/14（M137 登记，实施待后续波次）；M104 JS arena 协议 ✅ merged（`9d32d991`）为先行件 | 跨命名空间零拷贝交接；旧 SST1/AIRS 双流按 docs/14 §6 阶段 0–5 双写→单写→删旧收敛为 UST1 单流 |

每阶段纪律：改 Rust 四件套同提交（源码＋重编 `dist/*.wasm`＋`cargo test`＋定向 Node 套件）；JS 侧默认路径不变直至该阶段 parity 门通过；阶段间可以用 v2 消费者（M1 布局消费、M12 渲染消费，Tower 基线已合入）与独立 crate 对拍，不设运行时开关跨越未验证阶段。

## 4. Side 表缺口：SST1（样式）× AIRS（布局）

现状【代码实证】：

- **样式侧表 SST1**：`crates/audit-style-kernel/src/side_tables.rs`。StyleRecord v2 的 12 类 typed side 表（渐变/阴影/变换/裁剪形/滤镜/背景层/动画/textExtras/tableStyles/图等）在 Rust 侧以行对象镜像 JS 发射器（`style-record-v2-emit.mjs` 的 `addSideRowRuntime`）逐字段同值、1-based 行 id 与插入序；`SST1` 是原型二进制 dump（magic `SST1`、version 2（`SST1_VERSION=2`，M137 r2 P2-1 订正；12 类 typed side 表后附 4 个字符串 intern 池 resources/fontFamilies/keyframes/properties，`SST1_STRING_POOL_COUNT=4`），供 Node parity 测试比对；`gridTracks` 表在 PoC 切片为空（需该表的节点报类型化行错误）。JS 桥：`src/air-kernel-bridge/style-kernel-bridge.mjs`。
- **布局侧表 AIRS**：`crates/audit-layout-kernel/src/layout/side_tables.rs`（`air_layout_set_side_tables`）。128-word StyleRecord v2 只带热标量字段；grid 模板/放置、table 属性、原始 UA table display、`text-overflow`（可选实测省略号 advance）、transform 百分比标志、数值 `vertical-align` 经独立纯数值 u32 word 流按 `style_id` 供给：word0 magic `AIRS`（0x4149_5253）、word1 version、word2 record_count，逐记录 `style_id + field_count + (field_id, payload_len, payload…)`；空流清空、未知字段/畸形 payload/尾随 word/非有限 f32 一律原子拒绝（保留旧表）。JS 侧：`src/air-layout/rust-layout.mjs`。

缺口（统一核心必须收敛，设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §2）：

1. **双流双黄金**：样式行供给（SST1 镜像行）与布局字段供给（AIRS word 流）是两条独立二进制流、两套 parity oracle；同一逻辑属性（如 grid 模板）在两侧各有一份表示与校验，漂移时无单一交叉校验点。
2. **身份未统一**：样式行 id（插入序 1-based）与布局 `style_id` 不是同一命名空间；StyleRecord v2 行与 AIRS 记录靠 JS 桥侧手工对齐，多会话/增量重发时错位风险无类型保护。
3. **字体度量双源**（见 §5）与 side 表的 `text-overflow` 实测 advance 耦合：省略号宽在 AIRS 里是外部实测值，与字体命名空间的度量权威尚未同源。
4. **原子性口径不一**：AIRS 整流原子拒绝；SST1 行镜像靠逐字段相等与行错误上报。统一后应收敛为单一「整批校验—全有或全无」契约（沿 AIRS 原子语义）。

M112 的定案见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §2/§6/§7：统一流 **UST1**（`style_id` 为唯一行身份、字段级 payload 版本化、整批原子拒绝）、迁移 staging 双写→单写→删旧、负例矩阵（未知字段、畸形 payload、尾随 word、非有限数、重复 style_id、空流语义等）与 parity oracle 收敛（单一黄金代替双黄金）；ABI 变更面（`air_style_*`/`air_layout_set_side_tables` 改法与兼容期）以 docs/14 定案＋后续 `ABI.md` 增补件为准。P6-2/P6-6 的实施以 docs/14 为前置（设计已定案，实施待后续波次；M144 Stage-0 黄金语料已在基线，M136 rev1 JS 合同已合入；M141 已落样式侧 rev1 发射——Rust rev1 校验/发射（`rev1.rs`，opt-in）已合入，但布局消费（`TYPED_STYLE_SCHEMA_REV` 仍为 0）未落，JS 桥消费仍待后续波次）。

## 5. 字体度量权威（single font metrics authority）

现状【代码实证】：字体度量存在两条供给线——`audit-font-shaper` 的 `fs_*` 命名空间（`fs_advance_of`/`fs_kern_of`/`fs_parse_face`/`fs_fill_advances` 等 15 函数，GPOS `kern` 优先＋`kern` 表回退）与布局内核内的 FontAsset/FontRun 度量桥（`font_asset`/`font_advance`/`font_run_bridge` 模块＋运行期 `font-asset.mjs` 解码器，wx 侧 `#288` 默认烘焙 `font.faf1`）。绑定层以 `fontHash`/`faceIndex`/`metricAlgoVersion` 防混表（`src/air-font` 的 authority 绑定，旧 `font-authority` JS 层已随 Phase E 删除；`fontMetricsId` 与行级 `fontHash` 是不同层标识，不得混称）。资质化（M137 r2/r3）：M140 已在 `src/air-font/font-asset.mjs` 落 FAF1 v2 的 JS Codec（版本 2 opt-in、v1 默认/只读兼容；设计端态细节见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §4.2）；M139 已落 Rust 层 `crates/audit-font-metrics`（canonical 度量模型＋FAF1 v2 codec）但**未接线**——无 crate 依赖它、构建期烘焙与运行期消费仍走现行两线；M143 的 text-layout authority 消费桥已落 JS 侧（度量缺失 fail-closed）。Rust 单一权威接线与阶段 3 切换仍未实现。

统一目标（设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §4）：

- **单一权威**：同一冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间一处计算并缓存；布局与样式消费同一结果，禁止第二条独立测宽线给出不同数值。
- **同源缓存键**：缓存键收敛为 `(fontHash, faceIndex, metricAlgoVersion, codepoint/字簇)`，与 `fs_*` 输出位级一致（f32/f64 舍入规则在 `ABI.md` 钉死）；布局侧 FontAsset 度量与 `fs_*` 度量在 CI parity 中逐项对拍，漂移即红。
- **省略号与文本溢出**：AIRS `text-overflow` 的实测 advance 改由字体命名空间权威出口供给，消除「布局侧外部实测值」这一无源通道。
- **栅格不在核心内**：字形光栅化仍走宿主 canvas 族（Rsk-4 既有残余），统一核心只管度量与 shaping 数据，不冒称栅格统一。

## 6. 全局状态治理：static mut 移除

【代码实证，基线 `f280b627`】：样式 kernel 的两处无保护全局已由 M96（`1d56b0cd`）治理完成——`crates/audit-style-kernel/src/abi.rs` 现为 `thread_local! { static SESSIONS: RefCell<…>; static INPUT: RefCell<…> }`，全仓 `grep "static mut" crates/` 仅剩注释提及（布局 `v2_abi.rs` 的「绝不使用 static mut」注释与 render-plan `core_embed.rs` 的文档说明），无实际 `static mut` 声明。其余三 crate 同为 `thread_local!`＋`RefCell` 形态（布局 `v2_abi.rs:5557`、render-plan `wasm_abi.rs`、font-shaper `lib.rs`、layout `compiled_style.rs` 同形）。

残余风险：真链接进同一 cdylib 后，多命名空间的 `thread_local` 状态同居一内存，仍须以多会话交错负例（A/B 会话交错 resolve＋arena 交错写，输出与独立跑严格一致）验收隔离性；`thread_local` 在 wasm 单线程下与原进程级语义等价，native 多线程下天然隔离。**新代码禁止引入 `static mut`**；Rust 侧既有纪律（禁 `Vec::from_raw_parts` 接管共享指针、JS 侧每次扩容后基于最新 `memory.buffer` 重建视图）继续适用。

## 7. 零拷贝共享输入 arena

终态方向（设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5，分阶段）：

- **现状**：四命名空间各自维护输入缓冲（布局 `air_layout_input_*`、样式 `air_style_input_*`、渲染 `air_render_input_*`、字体 `fs_input_*`），JS 薄壳逐命名空间拷贝喂入，`memory.grow` 后旧视图 detach 须逐处重建。资质化（M137 r2/r3）：M146 已在 `src/air-kernel-core/core-arena-layout.mjs` 落 CoreArena 段布局的 JS 协议层（四命名空间段布局、fail-closed；设计端态见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5）；M138 已落 Rust 侧 `crates/audit-core/src/arena.rs` 模块（`pub mod arena`，见该文件头注）但**未接线**——段表未写入 `ABI.md`、能力位 `CAP_ZERO_COPY_ARENA（0x40）` 已占用而交接未启用，核心内零拷贝交接仍未实现。
- **统一形态**：单一共享输入 arena——JS 侧一次写入样式行＋side 表＋文本 run＋字体面数据，核心内各命名空间按偏移量纲视图直读，跨命名空间交接（样式解析结果→布局行、字体度量→布局断行、布局输出行→渲染计划入参）全部在核心内完成，JS 只收最终输出表与状态码。arena 布局（段表、量纲、对齐、生命周期／代际）由 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5 定案并写入 `ABI.md` 增补件。
- **不变量**：仍为 0 imports、单线程持久会话；arena 每次 `ensure_capacity` 后 JS 侧基于最新 `memory.buffer` 新建视图（既有纪律）；Full 重建与增量 delta 的原子回滚语义不变（出错保留旧 arena 内容并置需全量）。
- **收益口径**：零拷贝只减少 JS↔核心拷贝与重复编码；收益以冷挂载/稳定帧实测为准【未证实待验】，不以字节数推算时延。

## 8. `.wasm.br` 双端加载（wx／浏览器）

现状【代码实证】：

- **微信**：`WXWebAssembly.instantiate` 只接受代码包内相对路径字符串（`.wasm`/`.wasm.br`），加载器 `src/platform/wx/wx-wasm-loader.mjs` 已支持 `.br` 路径校验（`WASM_URL_RE = /\.wasm(?:\.br)?$/i`，`src/platform/wx/wx-entry.mjs:63`），`tools/wx-build/build-wx.mjs` 支持 `--wasm-out <pkg.wasm[.br]>` 双份产物。当前 wx 引擎包双 wasm 为布局＋FontShaper 两份独立文件（`audit-wasm` 分包）。
- **浏览器**：M109（`603354a3`）已合入——`src/air-web-boot/resources.mjs` 提供 fail-closed `.wasm.br` 加载回退（解压器不可用/解压失败回退明文、尺寸上限、类型化错误码、src 零 `node:` 导入）；JS 侧另有 M101 透明 `.wasm.br` loader（`src/air-kernel-core/br-loader.mjs`，注入/流式解压器）与 M99 统一核心 loader（`core-loader.mjs`）。

统一核心加载契约：

1. **同一份产物双端**：核心只产出 `audit_core.wasm` 与孪生 `audit_core.wasm.br`；wx 侧单文件进 `audit-wasm` 分包（现双文件收敛为一），浏览器侧优先 `.br`、失败回退明文（M109 路径），两端由同一 `air_core_abi_version/capabilities` 自检把关，版本/能力不符 fail-closed 回退独立四产物（迁移期内）或硬错（切默认后）。
2. **Brotli 往返门**：M111 门工具校验 `.br` 孪生存在性、解压往返逐字节相等与压缩尺寸登记；`.br` 损坏或往返不等即红，不上线。
3. **体积账**：现行参考（main wave3 口径：布局 raw 790,805→Brotli 231,843 B、FontShaper 176,642→62,587 B【代码实证】）；统一核心的 raw/br 尺寸以上述门工具登记为准，不预填数字。

## 9. 门禁与测试矩阵

| 门 | 工具／任务 | 校验内容 | 失败语义 |
|---|---|---|---|
| 导出面门 | M111 `tools/air-core-gate` | magic/version、0 imports、单 memory、112 导出期望表（四命名空间＋核心 2 项）、`memory`/`__data_end`/`__heap_base` 唯一、`.br` 孪生往返与尺寸报告；确定性 JSON | 任一不符 exit 非 0、fail-closed，不写「通过」报告 |
| 报告与自报复核 | M110 `src/perf-gate` 核心报告校验器 | 报告内 raw/br 尺寸、导出 112、imports 0、单内存、能力位掩码期望；未知键/漂移拒绝；自报与门工具复核取 AND | 漂移或未知键即拒收；无 `measured` 通道不伪造 0（沿 perf-gate 既有纪律） |
| Rust 单测 | 各 crate `cargo test --offline --locked` | 命名空间语义、会话隔离、负例（畸形输入/原子回滚） | 红即阻断合入 |
| 确定性重建 | 空临时 `CARGO_TARGET_DIR` 重编 | 与提交 `dist/audit_core.wasm` 逐字节一致 | 不一致即阻断（评审复核项） |
| Node parity | 定向套件（layout/style/render/font-shaper/bridge） | 独立产物 vs 统一核心输出逐字节／逐行一致（241-box、行哈希、SST/AIRS parity oracle） | 任一漂移即红；切默认前全绿 |
| JS 注入臂 | M113（布局）／M114（渲染） | 注入 exports＋共享 memory、能力/版本 fail-closed、默认路径零变化负例（删断言即转红） | 注入校验不过回退默认独立路径 |
| 像素/性能门 | 既有正式门（`windowValid=true` 干净窗） | 统一核心接入后跑原版 Chrome 像素对拍与冷挂载计时 | 未跑正式窗前不宣称收益；M1/M2 硬门不变 |
| 双端加载 | wx L1 静态门＋浏览器参考窗 | `.wasm.br` 路径校验、回退明文、版本自检 | L1 静态过门不升格为 L3/L4 证据 |

测试矩阵分层（沿用既有纪律：自包含测试不 skip、外部 oracle 缺失才 skip）：Rust 单元（数值/负例）→ Node parity（独立 vs 统一双臂）→ 浏览器像素非回退 → 干净窗正式门。任何一层未跑，结论只登记到已跑层级。

## 10. 风险与回退

| 风险 | 影响 | 缓解／回退 |
|---|---|---|
| 链接后全局状态串扰（四份会话池同居一内存；样式 `static mut` 已由 M96 治理，见 §6） | 交错调用别名、输出污染 | 多会话交错负例入红门；独立 crate 保留构建可回退 |
| 导出面漂移（112 契约与实际抽取不一致） | JS 绑定静默调空函数 | M111 期望表逐名校验＋M110 报告复核 AND；`ABI.md` 为单一清单，变更须同步三处（core、门工具、校验器） |
| `memory.grow` detach 后旧视图误用 | 拷贝写错位、脏读 | arena 单写入点＋既有「基于最新 buffer 重建视图」纪律全命名空间收敛一处；负例覆盖扩容后写 |
| side 表双流收敛引入数值漂移（SST1/AIRS 合并） | 布局/样式输出漂移 | 按 docs/14 §6 阶段 2 双写双读对拍；原子整批校验；parity oracle 不放宽（逐字节） |
| 字体度量双源残留 | 断行漂移、省略号宽不一致 | 单一权威＋逐项对拍 CI（§5）；双源数值不一致即红，不做运行时猜测合并 |
| 统一 wasm 体积/冷实例化反优于四独立（代码膨胀、touched 面变大） | 冷挂载回退 | 每步以冷 touched codesize 与实测时间裁决（ADR-030：不承诺更小）；不达标停在该阶段不切默认 |
| `.wasm.br` 浏览器解压路径不可用（无 `DecompressionStream` 等） | 浏览器加载失败 | M109 fail-closed 回退明文；wx 路径字符串加载原生解压；双路均有旧四产物回退至切默认后 |
| 微信包体与单文件上限 | 分包超限 | 官方硬限口径（总包 30 MiB／主包 4 MiB／独立分包 4 MiB；普通分包无单包上限，ADR-029）；单 wasm 文件进 `audit-wasm` 分包，尺寸由 M111 登记披露 |
| 一次性切换引入不可归因回归 | 定位困难 | 严格分阶段（§3）：布局＋样式→渲染＋字体→注入切默认→arena；每阶段独立回退点 |

## 11. 任务映射与状态（as-of 基线 `f280b627`，2026-12-29，M125 同步＋M137 r1–r3 重锚；`0c419b9b` 初版口径见文内状态栏）

`0c419b9b..f280b627` 累计合入含 M115 真链接、M116 SST1 v2＋4 pool、M117 AIRS 字段 18–20、M136 StyleRecord v2 rev1 合同、M144 UST1 Stage-0 黄金语料与 M147 core dist pin 门、M140 FAF1 v2 JS Codec 与 M146 CoreArena 段布局 JS 协议（M137 r2 重锚；两者为 JS 合同在先、Rust 端态未落）、M139 Rust FAF1 v2 codec crate（未接线）、M141 样式侧 rev1 发射（布局消费未落）与 M138 `arena.rs` 模块（未接线）、M143 text-layout authority 消费桥（M137 r3 重锚补记），逐任务以 `git log` 合入 SHA 对账【代码实证】：

| 任务 | 内容 | 状态（合入 SHA） |
|---|---|---|
| M66 | 四 crate 统一 survey（零 diff 只读）：导出/内存清点、crate 布局、ABI、共享内存、staging、风险与测试策略 | ✅ 结案（merged） |
| M94 | `crates/audit-core` 建仓＋112 导出契约 `ABI.md`＋`air_core_abi_version/capabilities`（已知能力掩码 `0x7e`，bit0 保留）＋0 imports 确定性重建 | ✅ merged `3a3aee58`（实现 `f2b0b9db`＋r2 `100d8cc0`）；骨架阶段 158 B / 5 exports（历史）；core 现已由 M115 真链接为 1,498,628 B / 112 exports、能力返回 `0x7e` |
| M95 | 布局 kernel rlib 嵌入 API（`core_embed`）＋force-link，独立 cdylib 37 导出兼容 | ✅ merged `de38306a`（`1d9ba696`）；独立 wasm 882,768 B |
| M96 | 样式 kernel `core_embed` API＋安全 `thread_local` ABI 状态（`static mut` 治理） | ✅ merged `58067e1d`（`1d56b0cd`）；独立 wasm 540,220 B |
| M97 | 渲染计划 kernel `core_embed` API 与嵌入测试 | ✅ merged `d33acc4f`（`06364223`）；独立 wasm 121,888 B 未变 |
| M98 | 字体 shaper `core_embed` API 与嵌入契约测试 | ✅ merged `f8e111a8`（`7d36b75f`）；独立 wasm 188,465 B 未变 |
| M99 | `air-kernel-core` 独立核心 loader（统一 `audit_core.wasm`） | ✅ merged `9efc76a1`（`abfb3421`，`core-loader.mjs`） |
| M100 | 统一核心 ABI LE codec（header/descriptors/capabilities，fail-closed） | ✅ merged `eb6544ea`（`67f47518`＋r1 `c73e4d9e`，`abi-codec.mjs`） |
| M101 | 透明 `.wasm.br` loader（注入/流式解压器，fail-closed 上限） | ✅ merged `c0e1efd1`（`cfb23be0`＋`c2a30a4a`＋`ce30033d`，`br-loader.mjs`） |
| M102 | 纯 JS 能力路由器（双路径迁移，敌意 getter/坏选项 fail-closed，dist 前缀钉定） | ✅ merged `2439dc66`（`73b556cf`＋`26cae18a`＋`4f27f3ad`，`capability-router.mjs`） |
| M103 | JS 会话生命周期包装（引用计数/泄漏守卫） | ✅ merged `92e1c6b2`（`1bcc9599`，`session-lifecycle.mjs`） |
| M104 | 共享线性内存 arena JS 协议 | ✅ merged `9d32d991`（`a8651a04`，`shared-arena.mjs`） |
| M105 | 统一核心 manifest pack＋validate（`tools/wasm-pack`，路径守卫与预算复算） | ✅ merged `2a66d229`（`f17ea91e`＋`ba270b53`＋`5b055d36`） |
| M106 | wx 加载器统一 `audit-core` 导出 profile | ✅ merged `cf30aa45`（`edaafed1`，`wx-wasm-loader.mjs`） |
| M107 | 跨 kernel ABI 矩阵测试（四份 dist wasm） | ✅ merged `1131bd88`（`10351791`，`test/air-kernel-core/abi-matrix.test.mjs`） |
| M108 | 本文（P6 计划落盘）＋README/`09`/ARCHITECTURE 指针＋白名单登记 | ✅ merged `7a075094`（`7d7357e4`＋r2 `04615bc1`） |
| M109 | `air-web-boot` `.wasm.br` 加载回退（fail-closed） | ✅ merged `261ba45e`（`603354a3`，`resources.mjs`） |
| M110 | `perf-gate` 统一核心产物报告校验器（112/单内存/能力位掩码） | ✅ merged `45cc41f9`（`08345ee5`，`core-artifact-report-validator.mjs`） |
| M111 | `tools/air-core-gate` 导出面门工具（112 期望表＋section/index 结构校验＋`.br` 往返，r1–r3 加固） | ✅ merged `718bd0c4`（`d0948535`＋`9bff657c`＋`8e016728`＋`db450eae`） |
| M112 | SST1×AIRS 边表统一＋字体度量单一权威＋共享 arena 设计 survey（零 diff，产 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md`） | ✅ 设计落盘（M137 登记 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md`，UST1／StyleRecord rev1／FAF1 v2／CoreArena／阶段 0–5；实施待后续波次，原 survey 分支仍在 `0c419b9b`） |
| M113 | `air-layout` 注入统一核心 exports＋共享 memory（默认路径不变） | ✅ merged `0cbe20a3`（`8fdee8f6`＋`3c855579`，`rust-layout.mjs` 注入臂） |
| M114 | `air-runtime` 渲染命名空间注入臂（默认不变，fail-closed ABI/能力检查） | ✅ merged `ac493eaa`（`0d07afdd`＋`2f78be4b`，`render-plan-kernel.mjs`） |

JS 核心库落盘面（`src/air-kernel-core/`，均纯 Node 定向测试）：`core-loader.mjs`（M99）、`abi-codec.mjs`（M100）、`br-loader.mjs`（M101）、`capability-router.mjs`（M102）、`session-lifecycle.mjs`（M103）、`shared-arena.mjs`（M104）、`core-arena-layout.mjs`（M146，CoreArena 段布局 JS 协议层，M137 r2 补记）；门工具 `tools/air-core-gate/`（M111）、报告校验器 `src/perf-gate/core-artifact-report-validator.mjs`（M110）、清单打包 `tools/wasm-pack/core-pack.mjs`（M105）。注入臂：布局 `src/air-layout/rust-layout.mjs`（M113）、渲染 `src/air-runtime/render-plan-kernel.mjs`（M114），两者默认路径仍走独立四产物、注入校验失败 fail-closed 回退。

注：M112 的产出文件 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 与本文同属 P6 文档族，已按 §12 同法登记入白名单（M137）。

### 11.1 下一波次计划（后续波次，自 `f280b627` 起；M115 真链接已合入，本节只登记未完成项；M137 r3 重锚订正原「锚点已越过」的过期口径——M139/M141/M138/M143 实施件已于 `659e887d` 后合入本基线，下列待办为其未接线面）

本节只登记顺序与验收要点，不预写合入时点与收益数字；每项仍须 parity/像素/确定性重建门：

1. **M112 设计已落盘**：SST1×AIRS 边表统一＋字体度量单一权威＋共享 arena 设计已落盘 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 并登记白名单（M137）；P6-2/P6-6 的真实施以 docs/14 定案为前置。
2. **四 kernel 真链接已合入（M115）**：布局（34）＋样式（15）＋渲染（43）＋字体（15）已链入同一 `audit_core.wasm`（1,498,628 B / 112 exports），`air_core_capabilities()` 返回 `ABI.md` 已知掩码 `0x7e`（bits 1–6；bit0 与 7–31 保留须为 0）；独立四 cdylib 保持可构建/可回退。后续只剩 core 内四命名空间与独立产物的 parity 长尾对拍（241-box、行哈希、SST/AIRS oracle）及注入臂扩面（见下条），不再重复「真链接待办」。
3. **注入臂扩面与切默认评审**：样式/字体 JS 绑定同法接注入臂（M113/M114 模式）；布局/渲染注入臂经 parity＋浏览器像素非回退门全绿后，才评审是否切默认（切默认前默认独立路径不变）。
4. **双门首跑**：集成产物以 M111 门工具（112 期望表＋`.br` 往返）与 M110 校验器双复核 AND；登记 raw/`.br` 尺寸与导出计数（不设自设字节预算，沿 ADR-029 口径）。
5. **arena 实施**（按 docs/14 §6 阶段 0–5）：M138 `arena.rs` 模块与 M146 段布局 JS 协议已在基线（未接线），待办为段表写入 `ABI.md` 并启用交接；§7 共享输入 arena 落地，跨命名空间零拷贝交接；旧 SST1/AIRS 双流按 docs/14 双写→单写→删旧收敛为 UST1 单流；M139 Rust FAF1 v2 codec 与 M141 rev1 发射已在基线（未接线／布局未消费），待办为度量权威接线（阶段 3）与布局 rev1 消费。
6. **度量权威消费扩面**：M143 text-layout authority 桥已合入（JS 侧 fail-closed），待办为布局/样式度量改走字体命名空间同一缓存的端态接线（docs/14 §4/§6 阶段 3）。
7. **双端首验**：wx 侧单文件 `audit_core.wasm[.br]` 进 `audit-wasm` 分包（现双文件收敛）、浏览器侧 M109/M101 回退路径，以 L1 静态门＋浏览器参考窗登记；L3/L4 与 `windowValid=true` 正式窗未跑前不宣称性能/像素结论。
8. **退役另立**：独立四产物删除/退役与 JS 重复计算清扫另立任务，不在本波次预告删除时点。

## 12. 文档登记与关联更新

- 本文按 M108 任务单新建，已于该批登记入白名单：`AGENTS.md` §1 白名单为 16 篇（00～14＋`DECISIONS.md`，M137 起）、`test/smoke.test.mjs` 的 `EXPECTED_DOC_FILENAMES` 含 `13-P6-PERSISTENT-CORE.md` 与 `14-P6-SIDETABLE-METRICS-DESIGN.md`。M112 的 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 已按同法登记（M137，2026-12-29）；M125 同步只更新进度口径，不新增文档、不改白名单。
- 关联更新：`README.md` 当前状态段与文档导航新增本文指针；`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7 增加 P6 子条、§0 新增 P6 坐标注记；`ARCHITECTURE-NO-COMPROMISE.md` 顶部状态栏增加 P6 增补行。M1/M2 正式 `windowValid=true` 硬门仍未通过，本文不改变该结论。README 导航已新增 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 指针（M137 同批；smoke 锚点门依赖此项，见 `14` §9）。

## 13. 验证记录（本文同步时实测）

- 五 crate 产物字节/导出/导入：见 §0（基线 `f280b627` 本机 Node `WebAssembly.Module.exports/imports`＋文件字节实测，M137 r3 重锚——`659e887d..f280b627` 区间仅样式 dist 随 M141 变化（541,537→544,935 B），其余四份 blob 逐字节未变；`ac493eaa` 时点骨架数字为历史快照）。
- 相对链接：本文相对链接只指向既有落盘文档与同目录文件；[`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 已落盘（M137），链接目标成立。
- `node --test test/smoke.test.mjs`：见 M137 任务报告（白名单/链接/锚点自检；README 导航锚点为独立登记项，须与本文同步）。
- `git diff --check`：提交前执行并记录于任务报告。
