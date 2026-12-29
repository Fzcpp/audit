# 13 · P6 持久核心统一计划（Persistent Core Unification）

> **状态**：计划文档，as-of Tower 基线 `audit-tower-base = 0c419b9b`（2026-12-29 核对，本工作树 `feat/docs-p6-persistent-core-plan` 起点）＋ M66 survey 结案＋ M94–M114 波次任务单。**本文不声称任何统一核心产物已经合入**：`crates/audit-core`、统一门工具、JS 注入臂均仍为在途任务，落地状态一律以各任务合入后的 `git log` 与本仓 `docs/09` §0 台账为准。
>
> **定位**：ADR-030「重 Rust 轻 JS」终态愿景在计算内核侧的工程收敛计划——把目前四份独立 Rust wasm（布局、样式、渲染计划、字体 shaping）统一为**一份持久 cdylib、单一线性内存、单一 ABI 导出面**，双宿主（微信小游戏合集／浏览器）共用同一份核心产物。本文是 P6 的单一事实源；硬边界与统一硬门数字仍以 `00-VISION-AND-BOUNDARIES.md` §3（H1–H8）与 §4/§5 为准，本文不得放宽其中任何阈值。关联：[`DECISIONS.md`](DECISIONS.md) ADR-021 / ADR-028 / ADR-030、`ARCHITECTURE-NO-COMPROMISE.md` Phase B/C 与 §6、`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7／§0.7。

## 0. 证据分层与 as-of 口径

- 【代码实证】四 crate 当前产物于基线 `0c419b9b` 本仓实测（`WebAssembly.Module.exports/imports`＋文件字节）：布局 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **882,801 B / 37 exports / 0 imports**（34 个 `air_layout_*`＋`memory`＋`__data_end`/`__heap_base`）；样式 `crates/audit-style-kernel/dist/audit_style_kernel.wasm` **536,591 B / 18 exports / 0 imports**（15 个 `air_style_*`＋3 个通用）；渲染计划 `crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm` **121,888 B / 46 exports / 0 imports**（43 个 `air_render_*`＋3 个通用）；字体 `crates/audit-font-shaper/dist/audit_font_shaper.wasm` **188,465 B / 18 exports / 0 imports**（15 个 `fs_*`＋3 个通用）。四者均为 `crate-type = ["cdylib", "rlib"]`、0 imports【代码实证】（`crates/*/Cargo.toml`）。
- 【代码实证】四份原始导出合计 37＋18＋46＋18 = **119** 项，其中每个 crate 各有一份 `memory`/`__data_end`/`__heap_base`（四份通用导出，统一后只保留一份 3 项）。**112 项是统一 ABI 的目标契约数**（34＋15＋43＋15＝107 个命名空间函数＋`air_core_abi_version`＋`air_core_capabilities`＋`memory`＋`__data_end`＋`__heap_base` = 112），由 M94 任务单定义、M111 门工具按此校验、M110 报告校验器按此复核【任务单口径】。119→112 的差额 7 项＝重复通用导出收敛 9 项（12→3，四个 crate 各一份的 `memory`/`__data_end`/`__heap_base` 三项收敛为一份三项）减新增核心导出 2 项（`air_core_abi_version`/`air_core_capabilities`）；其成立前提是四命名空间函数面在抽取时不增减（布局 34、样式 15、渲染 43、字体 15，各命名空间当前导出总数减该 crate 的 `memory`/`__data_end`/`__heap_base` 三项通用导出），且各命名空间原有 `*_abi_version` 出口原样保留（布局/样式/渲染有 `*_abi_version`，字体 `fs_*` 无，与核心版本出口并存，版本语义在 `ABI.md` 逐项对照）。**最终导出清单以 M94 落盘的 `crates/audit-core/ABI.md` 与 M111 门工具的期望表为准**；若抽取中函数面变更，须同步修订本数并经评审，不得静默漂移。
- 【未证实待验】统一核心的总体积、Brotli 压缩比、冷实例化与冷挂载耗时均未实测；四份 raw 合计约 1.73 MB 仅为上限参考（统一后共享同一份 std/运行时与单一内存，去重后通常更小，但不承诺数值）【估算/推断】。不承诺 wasm 一定更小（ADR-030）。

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
| P6-0 | `crates/audit-core` 骨架：模块命名空间占位、`air_core_abi_version/capabilities`、`ABI.md` 112 项契约、空构建 0 imports 确定性重建 | M94 | 门工具对骨架产物按「能力位掩码限定子集」口径校验（见 §8）；`cargo test --offline --locked` 过 |
| P6-1 | 布局 kernel 以 rlib 依赖链接进 core（`core_embed` API／force-link），独立 cdylib 保持 37 导出逐字节兼容 | M95（前置）＋抽取任务 | 独立产物不变；core 内 `air_layout_*` 34 项行为 parity（241-box 等既有 oracle 不变） |
| P6-2 | 样式 kernel 同法链接（15 项）；风格侧 `static mut` 全局治理（§6）与 core 单内存共存验证 | 抽取任务（待派） | 样式 parity；无重复 `memory` 导出；会话隔离（多会话交错）不串扰 |
| P6-3 | 渲染计划 kernel 链接（43 项） | 抽取任务（待派） | render-plan parity（既有 kernel-bridge parity 套件全绿） |
| P6-4 | 字体 shaper 链接（`fs_*` 15 项）；字体度量权威收敛（§5） | 抽取任务（待派）＋ M112 设计 | shaping parity；`fontHash`/`faceIndex` 绑定不漂移 |
| P6-5 | JS 注入臂切默认：布局（M113）、渲染（M114）注入臂经 parity/像素门后切默认；样式/字体绑定同法跟进 | M113／M114＋后续 | 默认路径改为单一核心实例；独立四产物保留构建与回退开关，直至退役任务另立 |
| P6-6 | 共享输入 arena 与 side 表统一（§4/§7，M112 设计定案后实施） | M112 后续实施波次 | 跨命名空间零拷贝交接；旧 SST1/AIRS 双流退役或收敛为单流（以 M112 定案为准） |

每阶段纪律：改 Rust 四件套同提交（源码＋重编 `dist/*.wasm`＋`cargo test`＋定向 Node 套件）；JS 侧默认路径不变直至该阶段 parity 门通过；阶段间可以用 v2 消费者（M1 布局消费、M12 渲染消费，Tower 基线已合入）与独立 crate 对拍，不设运行时开关跨越未验证阶段。

## 4. Side 表缺口：SST1（样式）× AIRS（布局）

现状【代码实证】：

- **样式侧表 SST1**：`crates/audit-style-kernel/src/side_tables.rs`。StyleRecord v2 的 12 类 typed side 表（渐变/阴影/变换/裁剪形/滤镜/背景层/动画/textExtras/tableStyles/图等）在 Rust 侧以行对象镜像 JS 发射器（`style-record-v2-emit.mjs` 的 `addSideRowRuntime`）逐字段同值、1-based 行 id 与插入序；`SST1` 是原型二进制 dump（magic `SST1`、version 1），供 Node parity 测试比对；`gridTracks` 表在 PoC 切片为空（需该表的节点报类型化行错误）。JS 桥：`src/air-kernel-bridge/style-kernel-bridge.mjs`。
- **布局侧表 AIRS**：`crates/audit-layout-kernel/src/layout/side_tables.rs`（`air_layout_set_side_tables`）。128-word StyleRecord v2 只带热标量字段；grid 模板/放置、table 属性、原始 UA table display、`text-overflow`（可选实测省略号 advance）、transform 百分比标志、数值 `vertical-align` 经独立纯数值 u32 word 流按 `style_id` 供给：word0 magic `AIRS`（0x4149_5253）、word1 version、word2 record_count，逐记录 `style_id + field_count + (field_id, payload_len, payload…)`；空流清空、未知字段/畸形 payload/尾随 word/非有限 f32 一律原子拒绝（保留旧表）。JS 侧：`src/air-layout/rust-layout.mjs`。

缺口（统一核心必须收敛，设计由 M112 survey 定案）：

1. **双流双黄金**：样式行供给（SST1 镜像行）与布局字段供给（AIRS word 流）是两条独立二进制流、两套 parity oracle；同一逻辑属性（如 grid 模板）在两侧各有一份表示与校验，漂移时无单一交叉校验点。
2. **身份未统一**：样式行 id（插入序 1-based）与布局 `style_id` 不是同一命名空间；StyleRecord v2 行与 AIRS 记录靠 JS 桥侧手工对齐，多会话/增量重发时错位风险无类型保护。
3. **字体度量双源**（见 §5）与 side 表的 `text-overflow` 实测 advance 耦合：省略号宽在 AIRS 里是外部实测值，与字体命名空间的度量权威尚未同源。
4. **原子性口径不一**：AIRS 整流原子拒绝；SST1 行镜像靠逐字段相等与行错误上报。统一后应收敛为单一「整批校验—全有或全无」契约（沿 AIRS 原子语义）。

M112 须产出：统一 side 表数据结构（建议以 `style_id` 为唯一行身份、字段级 payload 版本化）、ABI 变更面（`air_style_*`/`air_layout_set_side_tables` 的改法与兼容期）、迁移 staging（双写→单写→删旧）、负例测试矩阵（未知字段、畸形 payload、尾随 word、非有限数、重复 style_id、空流语义）与 parity oracle 收敛方案（单一黄金代替双黄金）。**本计划不预写 M112 的结论**；P6-2/P6-6 的实施以 M112 定案为前置。

## 5. 字体度量权威（single font metrics authority）

现状【代码实证】：字体度量存在两条供给线——`audit-font-shaper` 的 `fs_*` 命名空间（`fs_advance_of`/`fs_kern_of`/`fs_parse_face`/`fs_fill_advances` 等 15 函数，GPOS `kern` 优先＋`kern` 表回退）与布局内核内的 FontAsset/FontRun 度量桥（`font_asset`/`font_advance`/`font_run_bridge` 模块＋运行期 `font-asset.mjs` 解码器，wx 侧 `#288` 默认烘焙 `font.faf1`）。绑定层以 `fontHash`/`faceIndex`/`metricAlgoVersion` 防混表（`src/air-font` 的 authority 绑定，旧 `font-authority` JS 层已随 Phase E 删除；`fontMetricsId` 与行级 `fontHash` 是不同层标识，不得混称）。

统一目标（M112 设计域）：

- **单一权威**：同一冻结字体面（`fontHash`＋`faceIndex`）的 advance/kern/bbox/行高只由字体命名空间一处计算并缓存；布局与样式消费同一结果，禁止第二条独立测宽线给出不同数值。
- **同源缓存键**：缓存键收敛为 `(fontHash, faceIndex, metricAlgoVersion, codepoint/字簇)`，与 `fs_*` 输出位级一致（f32/f64 舍入规则在 `ABI.md` 钉死）；布局侧 FontAsset 度量与 `fs_*` 度量在 CI parity 中逐项对拍，漂移即红。
- **省略号与文本溢出**：AIRS `text-overflow` 的实测 advance 改由字体命名空间权威出口供给，消除「布局侧外部实测值」这一无源通道。
- **栅格不在核心内**：字形光栅化仍走宿主 canvas 族（Rsk-4 既有残余），统一核心只管度量与 shaping 数据，不冒称栅格统一。

## 6. 全局状态治理：static mut 移除

【代码实证，基线 `0c419b9b`】：`crates/audit-style-kernel/src/abi.rs:35-36` 仍有 `static mut SESSIONS`/`static mut INPUT` 两处无保护全局（`crates/audit-style-kernel/src/abi.rs:72-76` 的访问器直接返回 `&'static mut` 引用）；其余三 crate 已用 `thread_local!`＋`RefCell`（`audit-layout-kernel/src/v2_abi.rs:5556-5557` 注释明示「绝不使用 static mut／无保护全局」、样式池同法，render-plan `wasm_abi.rs`、font-shaper `lib.rs`、layout `compiled_style.rs` 同形）。

风险：`static mut` 在多 crate 链接进同一 cdylib 后与其它命名空间的全局状态同居一内存，借用检查被绕过、重入/交错调用即可能产生未定义行为别名；且与「持久核心单实例」假设冲突（无法安全支持多会话交错）。治理要求（P6-2 前置）：样式 kernel 改为与布局侧相同的 `thread_local! { static …: RefCell<…> }` 形态（wasm 单线程下等价安全），删除全部 `static mut`；补多会话交错负例（A/B 会话交错 resolve＋arena 交错写，输出与独立跑严格一致）；以 `grep static mut crates/` 归零作为该阶段验收项之一。**新代码禁止引入 `static mut`**；Rust 侧既有纪律（禁 `Vec::from_raw_parts` 接管共享指针、JS 侧每次扩容后基于最新 `memory.buffer` 重建视图）继续适用。

## 7. 零拷贝共享输入 arena

终态方向（M112 设计域，分阶段）：

- **现状**：四命名空间各自维护输入缓冲（布局 `air_layout_input_*`、样式 `air_style_input_*`、渲染 `air_render_input_*`、字体 `fs_input_*`），JS 薄壳逐命名空间拷贝喂入，`memory.grow` 后旧视图 detach 须逐处重建。
- **统一形态**：单一共享输入 arena——JS 侧一次写入样式行＋side 表＋文本 run＋字体面数据，核心内各命名空间按偏移量纲视图直读，跨命名空间交接（样式解析结果→布局行、字体度量→布局断行、布局输出行→渲染计划入参）全部在核心内完成，JS 只收最终输出表与状态码。arena 布局（段表、量纲、对齐、生命周期／代际）由 M112 定案并写入 `ABI.md` 增补件。
- **不变量**：仍为 0 imports、单线程持久会话；arena 每次 `ensure_capacity` 后 JS 侧基于最新 `memory.buffer` 新建视图（既有纪律）；Full 重建与增量 delta 的原子回滚语义不变（出错保留旧 arena 内容并置需全量）。
- **收益口径**：零拷贝只减少 JS↔核心拷贝与重复编码；收益以冷挂载/稳定帧实测为准【未证实待验】，不以字节数推算时延。

## 8. `.wasm.br` 双端加载（wx／浏览器）

现状【代码实证】：

- **微信**：`WXWebAssembly.instantiate` 只接受代码包内相对路径字符串（`.wasm`/`.wasm.br`），加载器 `src/platform/wx/wx-wasm-loader.mjs` 已支持 `.br` 路径校验（`WASM_URL_RE = /\.wasm(?:\.br)?$/i`，`src/platform/wx/wx-entry.mjs:63`），`tools/wx-build/build-wx.mjs` 支持 `--wasm-out <pkg.wasm[.br]>` 双份产物。当前 wx 引擎包双 wasm 为布局＋FontShaper 两份独立文件（`audit-wasm` 分包）。
- **浏览器**：`src/air-web-boot` 资源加载仍以明文 `.wasm` 为主路径；`.wasm.br` 的 fetch＋解压回退为在途任务 M109（fail-closed：解压器不可用/解压失败回退明文、尺寸上限、类型化错误码不变、src 零 `node:` 导入）。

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
| 链接后全局状态串扰（样式 `static mut`、四份会话池同居一内存） | 交错调用别名、输出污染 | P6-2 前先治理 `static mut`（§6）；多会话交错负例入红门；独立 crate 保留构建可回退 |
| 导出面漂移（112 契约与实际抽取不一致） | JS 绑定静默调空函数 | M111 期望表逐名校验＋M110 报告复核 AND；`ABI.md` 为单一清单，变更须同步三处（core、门工具、校验器） |
| `memory.grow` detach 后旧视图误用 | 拷贝写错位、脏读 | arena 单写入点＋既有「基于最新 buffer 重建视图」纪律全命名空间收敛一处；负例覆盖扩容后写 |
| side 表双流收敛引入数值漂移（SST1/AIRS 合并） | 布局/样式输出漂移 | M112 定案前双写双读对拍；原子整批校验；parity oracle 不放宽（逐字节） |
| 字体度量双源残留 | 断行漂移、省略号宽不一致 | 单一权威＋逐项对拍 CI（§5）；双源数值不一致即红，不做运行时猜测合并 |
| 统一 wasm 体积/冷实例化反优于四独立（代码膨胀、touched 面变大） | 冷挂载回退 | 每步以冷 touched codesize 与实测时间裁决（ADR-030：不承诺更小）；不达标停在该阶段不切默认 |
| `.wasm.br` 浏览器解压路径不可用（无 `DecompressionStream` 等） | 浏览器加载失败 | M109 fail-closed 回退明文；wx 路径字符串加载原生解压；双路均有旧四产物回退至切默认后 |
| 微信包体与单文件上限 | 分包超限 | 官方硬限口径（总包 30 MiB／主包 4 MiB／独立分包 4 MiB；普通分包无单包上限，ADR-029）；单 wasm 文件进 `audit-wasm` 分包，尺寸由 M111 登记披露 |
| 一次性切换引入不可归因回归 | 定位困难 | 严格分阶段（§3）：布局＋样式→渲染＋字体→注入切默认→arena；每阶段独立回退点 |

## 11. 任务映射与状态（as-of 基线 `0c419b9b`，2026-12-29）

| 任务 | 内容 | 状态口径 |
|---|---|---|
| M66 | 四 crate 统一 survey（零 diff 只读）：导出/内存清点、crate 布局、ABI、共享内存、staging、风险与测试策略 | ✅ 结案（merged） |
| M94 | `crates/audit-core` 建仓＋112 导出契约 `ABI.md`＋`air_core_abi_version/capabilities`＋0 imports 确定性重建 | 在途（active） |
| M95 | 布局 kernel rlib 嵌入 API（`core_embed`）＋独立 cdylib 37 导出兼容 | 在途（active） |
| M108 | 本文（P6 计划落盘）＋README/`09`/ARCHITECTURE 指针 | 本文档 |
| M109 | `air-web-boot` `.wasm.br` 加载回退（fail-closed） | 在途（active） |
| M110 | `perf-gate` 统一核心产物报告校验器（112/单内存/能力位掩码） | 在途 |
| M111 | `tools/air-core-gate` 导出面门工具（112 期望表＋`.br` 往返） | 在途 |
| M112 | SST1×AIRS 边表统一＋字体度量单一权威＋共享 arena 设计 survey（零 diff，产 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md`） | 在途（active） |
| M113 | `air-layout` 注入统一核心 exports＋共享 memory（默认路径不变） | 在途 |
| M114 | `air-runtime` 渲染命名空间注入臂（默认不变） | 在途 |
| 后续（待派） | 样式/渲染/字体 kernel 抽取进 core、注入臂切默认、arena 实施、独立四产物退役 | 未派发；以 `docs/09` §0 台账滚动登记 |

注：M112 的产出文件 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 与本文同属 P6 文档族，落盘时须同步登记入白名单（见 §12）。

## 12. 文档登记与关联更新

- 本文按 M108 任务单新建，已于本批提交登记入白名单：`AGENTS.md` §1 白名单扩为 15 篇（00～13＋`DECISIONS.md`）、`test/smoke.test.mjs` 的 `EXPECTED_DOC_FILENAMES` 增加 `13-P6-PERSISTENT-CORE.md`（评审 P1-1 修复，经 r1 定性「先登记后合入」）。M112 的 `14-P6-SIDETABLE-METRICS-DESIGN.md` 落盘时须按同法一并登记（在册之前不得在 README 导航以链接形式引用）。
- 关联更新：`README.md` 当前状态段与文档导航新增本文指针；`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7 增加 P6 子条、§0 新增 P6 坐标注记；`ARCHITECTURE-NO-COMPROMISE.md` 顶部状态栏增加 P6 增补行。M1/M2 正式 `windowValid=true` 硬门仍未通过，本文不改变该结论。

## 13. 验证记录（本文落盘时实测）

- 四 crate 产物字节/导出/导入：见 §0（基线 `0c419b9b` 本机 Node `WebAssembly.Module` 实测）。
- 相对链接：本文相对链接只指向既有落盘文档与同目录文件；`docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 为规划引用（M112 在途，未落盘前链接目标不存在，合入后自动成立）。
- `node --test test/smoke.test.mjs`：白名单登记后 6/6 exit 0（登记前为 5 pass / 1 fail，唯一红项即白名单断言；评审 r1 已复现并定性为 P1-1）。
- `git diff --check`：提交前执行并记录于任务报告。
