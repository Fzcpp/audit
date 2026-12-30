# 13 · P6 持久核心统一计划（Persistent Core Unification）

> **2026-12-30 第六波次权威快照（as-of base `eadcdd9ba31457ce007589b031a85d1ea47581aa`，M317 文档同步；工作政策 ADR-032 架构优先/迁移期允许回归/测试延后到稳定化）**：`668d7319a..eadcdd9ba` 共 7 merge + 8 非 merge = 15 提交合入（M295/M296/M298/M299/M300/M302/M306/M310/M314，逐项见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1n / [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §0.1l）：M295 三 profile core 重编带入 M271/M272/M268 内核（v1 **1,760,881 B / 112 exports / 0 imports / abi 1 / caps `0x7e`**（`82c23ace…76fc`）+ `.br` 478,937 B；ABI v2 `dist-v2` **2,338,256 B / 159 exports / abi 2 / caps `0xffe`**（`51b91d51…10d`，**pre-M307**）+ `.br` 589,053 B；**ABI v3 `dist-v3` 2,383,881 B / 178 exports（175 函数 + 3 linker；style 20 含 content-info）/ abi 3 / caps `0x1ffe` / handoff abi 1**（`54f6bb56…7474`）+ `.br` 599,633 B）+ anim-kernel 重编（469,859 B / 15，sha `7791d311…`）；M296 render S2i-0 f64 halo alpha + renderer 边界 parity；M302 style bridge/resolver parity 对齐 M272；M306 wx-air-boot 绑定 anim kernel adapter（`CAP_ANIM` 门 + teardown）；M310 render-plan-bridge ITEM_OFF 68–71 解码；M314 wx 预烘焙测试迁移；M300 wave5 文档同步。独立 dist 未变：布局 1,021,470 / 37（M271）、样式 693,110 / 18（M272；四变体 693,110/699,721/718,614/725,215）、渲染计划 165,656 / 46（M268）、字体 197,284 / 18、ust1 216,960 / 14、hit 62,450 / 14（M277）、svg 274,299 / 12（M278）、anim 469,859 / 15（M295 重编）；`crates/` 11 个 crate（`audit-font-metrics`/`audit-arena` 为 rlib 无 dist）；资产计数 `src/` 25 目录 / 186 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,309 `.test.mjs` / 1,356 `.mjs`）。**在途（未合入 `eadcdd9ba`，不预写）**：M297（render S2e `abi-v4`，active）、M305（anim adapter anim-v2，active）、**M307（core anim-v2 重编，completed 待评审，尖 `f02d235ca`，未合入不写重建后体积/sha）**、M308（W3.5 S1，active）、M309（W3.5 S4a，active）、**M311（style kernel rules numeric separators，completed 待评审，尖 `40dca56e8`）**、**M312（wx package-gate content-info optional，completed 待评审，尖 `1d06fea0c`）**、M313（web boot harness FontAsset，active）、M315（S2b 伪元素 staging，active）、M316（air-runtime stale harness，active）；tower 台账另见 active M318–M322。**阶段进度**：S5-0/S5-0b/S5-1/S5-2a/S5-2b/S5-3/S5-5/S5-6 已合入；**S5-7 未开始**；S5-F 仅 survey M288；S2a/S2c 内核切片已随 M295 带入默认核心三 profile；S2b 内核 kind 2 已合入但 adapter staging 未接（M315 在途）；W3.5 按 M298 S1–S6（S1=M308、S4a=M309 在途）；S2h 按 M299 S2h-1..6（S2h-5=M306 已合入、S2h-1=M307、S2h-2=M305 在途）；`renderPlanMode`/`styleKernelMode` 默认仍 `'js'`（`'kernel'` opt-in）；M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验。最新摘要见下方 §0.1e；上一轮 `668d7319a` 快照见 §0.1d、`6ac5cc6` 快照见 §0.1c、`e415afee4` 快照见 §0.1b、`e6e223f7` 快照见 §0.1a，更早 `820de50b` 快照与 §0.1 原文保留作历史。

> **2026-12-30 上一轮第五波次权威快照（as-of base `668d7319a2e846ff0148bfabc0971415dbef4ccb`，M300 文档同步；已被上方 as-of `eadcdd9ba` 快照 supersede，原文保留；工作政策 ADR-032 架构优先/迁移期允许回归/测试延后到稳定化）**：`6ac5cc6..668d7319a` 共 28 merge + 33 非 merge = 61 提交合入（M259–M294，逐项见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1m / [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §0.1k）：render-plan S1 adapter + `renderPlanMode` opt-in（M259）、assembly `styleKernelMode` opt-in（M260）、core 重编（M261/M267）、render S2a/S2c（M262/M268）、SCT1 解码/facade 优先（M264）、wx 去 v3 投影（M265）、模式全链透传（M266/M269/M275）、anim adapter ABI v2/v3（M270）、layout text gaps（M271）、style facade 收口（M272）、FontAsset 单一度量权威（M273/M291/M292）、hit-test 退役（M274/M286）、hit/svg/anim parity（M277–M279）、清理/测试/映射（M280/M282/M283/M287）、**core v3 启用 content-info（M289：175 函数 / 178 exports，可选全有或全无三导出）**。**产物实测（`668d7319a`，【代码实证】）**：v1 核心 **1,730,941 B / 112 exports / 0 imports / abi 1 / caps `0x7e`**（sha256 `9206717d…4d67`）+ `.br` 469,102 B（`61d3a09b…0eb8`）；ABI v2 `dist-v2` **2,304,056 B / 159 exports / abi 2 / caps `0xffe`**（`f27cdc9a…5c94`）+ `.br` 580,357 B（`e939188a…690f`）；**ABI v3 `dist-v3` 2,349,561 B / 178 exports（175 函数 + 3 linker；style 20 含 content-info）/ abi 3 / caps `0x1ffe` / handoff abi 1**（`2ab359ec…e6d5`）+ `.br` 589,652 B（`5a99cf82…a97c`）；独立 dist：布局 1,021,470 B / 37（M271）、样式 693,110 / 18（M272；dist-v3 699,721/20、dist-content 718,614/21、dist-content-v3 725,215/23）、渲染计划 165,656 / 46（M268）、字体 197,284 / 18、ust1 216,960 / 14、hit 62,450 / 14（M277）、svg 274,299 / 12（M278）、anim 469,859 / 15（M279）；`crates/` 11 个 crate（`audit-font-metrics`/`audit-arena` 为 rlib 无 dist）。**在途（未合入 `668d7319a`，不预写）**：M295 core 重编（completed 待评审，分支尖 `df52a724a`，非 base 祖先）、M296 render S2i-0 halo alpha/边界 parity（active）、M297 render S2e `abi-v4` filters/groups（active）、M298 survey W3.5、M299 survey S2h、M301–M304 active（均未合入）。**阶段进度**：S5-0/S5-0b/S5-1/S5-2a/S5-2b/S5-3/S5-5/S5-6 已合入；**S5-7 未开始**；S5-F FONT_ADVANCES 仅 survey M288；S2a/S2c 内核切片已合入但默认核心需重编带入（M295 在途）；S2b 内核 kind 2 已合入但 adapter staging 未接；`renderPlanMode`/`styleKernelMode` 默认仍 `'js'`（`'kernel'` opt-in）；M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验。最新摘要见下方 §0.1d；上一轮 `6ac5cc6` 快照见 §0.1c、`e415afee4` 快照见 §0.1b、`e6e223f7` 快照见 §0.1a，更早 `820de50b` 快照（下句起）与 §0.1 原文保留作历史。

> **状态**：计划与进度文档，**上一轮权威快照 as-of base `6ac5cc67909a46a1fcbf5b76b94f5fcea29971d7`（2026-12-30，M263 文档同步；已被上方 as-of `668d7319a` 快照 supersede，原文保留；工作政策 ADR-032 架构优先/迁移期允许回归/测试延后到稳定化）**——该轮摘要见 §0.1c；上一轮 `e415afee4` 快照见 §0.1b、`e6e223f7` 快照见 §0.1a，更早 `820de50b` 快照（下句起）与 §0.1 原文保留作历史。**已合入**：M94–M98 统一核心与四 kernel `core_embed` API、M99–M104 JS 核心库、M105 清单、M106 wx profile、M107 ABI 矩阵、M108 本计划、M109 浏览器 `.wasm.br` 回退、M110 校验器、M111 导出面门、M112 设计落盘（docs/14）、M113/M114 注入臂、M115 真链接、M116 SST1 v2、M117 AIRS 18–20、M118–M124 核心 bootstrap/桥/ABBA、M125 文档、M126–M128 fuzz parity、M129–M133 注入/转发/门、**M134/M135 UST1 Rust/JS codec、M136/M141/M142/M151/M157/M167/M174/M178 StyleRecord rev1 全链、M139/M140/M158/M159/M160/M166/M171 FAF1 v2 默认链、M138/M146/M169/M170/M175/M176/M177/M179 audit-arena 单例与 layout/style/render 输入 staging + core 重编、M147/M156/M173 核心门与 `.br` 孪生、M144/M168 UST1 corpus + 跨语言 parity**；**未合入（在途）**：M180 字体 Font 槽、M181 `__airMathLengths` 替换（completed）、M182 style kernel 发 UST1、M183 Web boot 默认统一核心、M184 BoxExtras Wave B。**诚实边界**：统一核心 `audit_core.wasm` 为 **1,523,719 B / 112 exports / 0 imports / 单 memory**（sha256 `c326576b…c843`），`.br` **418,773 B**（`afd42745…4fcf`，M173 首落、M179 刷新）；四独立产物保持可构建（布局 898,054 / 37、样式 554,018 / 18、渲染 124,728 / 46、字体 188,478 / 18，均 0 imports；`audit-ust1` 215,871 / 14 仅 parity harness；`audit-font-metrics`/`audit-arena` 为 rlib 无 dist）。JS 侧核心库/加载器/门工具/注入适配已落盘；**运行时默认仍以 JS resolver + Rust layout + JS render-plan 为主**（统一核心默认切换由 M183 在途），真正零拷贝跨命名空间直读（docs/14 阶段 4b/5）与旧流/旧适配删除（阶段 5–6）未完成。落地状态一律以各任务合入后的 `git log` 与本仓 `docs/09` §0.1g–§0.1i 台账为准。
>
> **定位**：ADR-030「重 Rust 轻 JS」终态愿景在计算内核侧的工程收敛计划——把目前四份独立 Rust wasm（布局、样式、渲染计划、字体 shaping）统一为**一份持久 cdylib、单一线性内存、单一 ABI 导出面**，双宿主（微信小游戏合集／浏览器）共用同一份核心产物。本文是 P6 的单一事实源；硬边界与统一硬门数字仍以 `00-VISION-AND-BOUNDARIES.md` §3（H1–H8）与 §4/§5 为准，本文不得放宽其中任何阈值。关联：[`DECISIONS.md`](DECISIONS.md) ADR-021 / ADR-028 / ADR-030、`ARCHITECTURE-NO-COMPROMISE.md` Phase B/C 与 §6、`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7／§0.7、[`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md)（边表/度量/arena 设计分册，§4/§5/§7 的定案细节）。

## 0. 证据分层与 as-of 口径

- 【代码实证】当前产物实测（本任务于 `820de50b` 树以 Node `WebAssembly.Module.exports/imports` + 文件字节 + `sha256sum` 复测；`cargo test`/全量测试按 ADR-032 迁移期口径未重跑）：统一核心 `crates/audit-core/dist/audit_core.wasm` **1,523,719 B / 112 exports / 0 imports / 单 memory**（`air_core_abi_version()=1`、`air_core_capabilities()=0x7e`；sha256 `c326576b5fbdb1515fc6cd2c2810edc0246aae941b6876d20d72934b6fc2c843`），孪生 `audit_core.wasm.br` **418,773 B**（sha256 `afd42745218b45b3b5833af1e51132178226f5a0c9234fc4970101f3595b4fcf`，ratio 0.2748，往返逐字节一致；manifest `audit-wasm-core-pack/1`）。独立四产物仍各自可构建：布局 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **898,054 B / 37 exports / 0 imports**（sha256 `1cb2c718…4b63`，M175 arena Layout 槽 + M158 FAF1 v2 解码）；样式 `crates/audit-style-kernel/dist/audit_style_kernel.wasm` **554,018 B / 18 exports / 0 imports**（`8f60c8a4…49f2`，M176 arena Style 槽）；渲染计划 `crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm` **124,728 B / 46 exports / 0 imports**（`ff173f41…7a31d`，M177 arena Render 槽）；字体 `crates/audit-font-shaper/dist/audit_font_shaper.wasm` **188,478 B / 18 exports / 0 imports**（`4ff50a71…27cb`）。另 `crates/audit-ust1/dist/audit_ust1.wasm` **215,871 B / 14 exports / 0 imports**（`ea0192ec…4f9a`，仅 M168 parity harness 的 `ust1_*` 测试导出，不进 112 契约/运行包）；`crates/audit-font-metrics` 与 `crates/audit-arena` 为 rlib、无 dist。五/八者均 `crate-type = ["cdylib", "rlib"]`（leaf crate/rlib 除外）、0 imports【代码实证】（`crates/*/Cargo.toml`；`audit-core` 以四 rlib 路径依赖链入四命名空间，并以 `audit-arena` 提供共享 arena）。
- 【代码实证】四份原始导出合计 37＋18＋46＋18 = **119** 项，其中每个 crate 各有一份 `memory`/`__data_end`/`__heap_base`（四份通用导出，统一后只保留一份 3 项）。**112 项是统一 ABI 的目标契约数**（34＋15＋43＋15＝107 个命名空间函数＋`air_core_abi_version`＋`air_core_capabilities`＋`memory`＋`__data_end`＋`__heap_base` = 112），由 M94 任务单定义、M111 门工具按此校验、M110 报告校验器按此复核【任务单口径】。119→112 的差额 7 项＝重复通用导出收敛 9 项（12→3）减新增核心导出 2 项；其成立前提是四命名空间函数面在抽取时不增减（布局 34、样式 15、渲染 43、字体 15，各命名空间当前导出总数减该 crate 的三项通用导出），且各命名空间原有 `*_abi_version` 出口原样保留。**最终导出清单以 `crates/audit-core/ABI.md` 与 M111 门工具的期望表为准**；若抽取中函数面变更，须同步修订本数并经评审，不得静默漂移。
- 【代码实证 / 估算】当前独立四产物 raw 合计 898,054＋554,018＋124,728＋188,478＝**1,765,278 B** 为独立路径上限参考；统一核心 raw 1,523,719 B 与 `.br` 418,773 B 为实测 provenance。统一后共享同一份 std/运行时与单一内存，去重后通常更小，但不承诺数值【估算/推断】；不承诺 wasm 一定更小（ADR-030）。体积不换算时延；冷实例化/冷挂载/稳定帧均【未证实待验】（未跑正式干净窗）。
- 【未证实待验】统一核心的冷实例化与冷挂载耗时、稳定帧时延均未实测；M1/M2 正式 `windowValid=true` 硬门仍未通过（ADR-032 迁移期延后执行）。

### 0.1a 上一轮波次权威快照（2026-12-30，as-of `e6e223f7`，M216 同步；已被 §0.1b supersede，历史保留）

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽。
- **本轮合入（`820de50b..e6e223f7`，31 merge：M180–M211 + M209/M210 + M217；逐项见 `docs/09` §0.1j / `docs/11` §0.1h）**：M180 字体 Font 槽 → audit-arena 四槽齐全；M181 `__airMathLengths` → typed `mathLengthDecomps`；M182 style kernel 发非规范 UST1 v1 payload；M183 Web boot/assembly 默认统一核心；M184 BoxExtras Wave B；M186 wx 单 core 打包/加载；M190/M191/M193 删 JS `CoreArenaLayout`/test-only transition/`SharedArena`；M192 布局 text-run authority；M195 核心重编；M196–M198 wx-package-gate/browser-adapter/sample-runner/demo 统一 core；M200 伪元素；M201–M203 hit/svg/anim 三个新 crate；M204 双 profile 工具；M205/M206/M210 layout/render abi-v2 扩面（含 shadows/backgroundLayers）；M207 UST1 gridTracks 扩展字段；M208 wx 删 legacy ttf/CSS 文本回退；M209 layout 零拷贝 arena 借用输入；M211 核心 ABI v2 链接并产出 `dist-v2`。
- **产物实测（`e6e223f7` 树，【代码实证】）**：v1 统一核心 `crates/audit-core/dist/audit_core.wasm` **1,585,210 B / 112 exports / 0 imports / 单 memory**（abi 1、caps `0x7e`，sha256 `4a937cbcddf02979a08ec1fcbd49369826b4461d765a7c9da5145448a94bc7a7`；M195 重编）+ `.br` **433,649 B**（`5cc15a7c…8fe4`，ratio 0.2736）；ABI v2 `crates/audit-core/dist-v2/audit_core.wasm` **2,147,427 B / 157 exports / 0 imports / 单 memory**（154 函数 + 3 linker：layout 40 / render 50 / style 15 / hit 11 / svg 9 / anim 12 / core 2 / font `fs_*` 15；abi 2、caps `0xffe`，sha256 `6d25d0783375996d75f2a5ccbcd4a56a8791fb3b4e0ad4e791cc1c92195953fc`，M211）+ `.br` **544,724 B**（`499e16ab…031b`，ratio 0.2537）；`abi-v2` Cargo feature 默认 off，v1 产物不变（ABI 契约 `crates/audit-core/ABI.md` §10）。独立产物：布局 **898,501 B / 37**（`f15ce640…`，M209）、样式 **621,429 B / 18**（`97cb3e47…`，M182+M200）、渲染计划 **124,754 B / 46**（`a40fdd62…`，M206+M210）、字体 **192,752 B / 18**（`69bf392e…`，M180）、`audit-hit-kernel` **62,473 B / 14**、`audit-svg-kernel` **272,233 B / 12**、`audit-anim-kernel` **438,173 B / 15**（均 0 imports）；`audit-ust1` **217,608 B / 14** 仅 parity harness；`crates/` **11 个 crate**（`audit-font-metrics`/`audit-arena` 仍 rlib 无 dist）。§11 任务映射表为 `820de50b` 时点快照保留。
- **阶段进度**：P6-4 字体/arena 四槽齐全（M180）；`docs/14` 阶段 2 由 M182 完成 style 侧 UST1 payload，布局仍只读 AIRS（M224 在途）；阶段 4 单写单读：M209 layout 零拷贝已在 `audit-tower-base` 合入，M212 style/M213 font 零拷贝与 M227 core 重编在途（M218 survey 已 merged）；阶段 5 删旧双流（SST1/AIRS/ASV2/rev0/独立产物）未做；Web 预烘焙默认 M228 fail-closed 在途（M221 survey 已 merged）；render-plan JS→Rust M222 survey 已 merged；wx legacy 二 wasm 退役 M223 在途；hit/anim 生产适配 M225/M226 与 layout UST1 消费方 M229 在途。
- **在途（未合入 `e6e223f7`，不预写）**：M212 style 零拷贝、M213 font 零拷贝、M214 svg 生产适配、M215 tools 单 core 旧加载器退役、M220 BoxExtras Wave C survey（completed）、M223 wx legacy 二 wasm 退役、M224 UST1 gridTracks 消费方、M225 anim 生产适配、M226 hit 生产适配、M227 core 重编（M209/M210 内核）、M228 Web 预烘焙默认 fail-closed、M229 layout UST1 side tables consumer。已合入/结案：M217 pr-gate crate 映射已合入 `e6e223f7`；survey M218/M219/M221/M222 台账已 merged（零 diff）。

### 0.1e 当前波次权威快照（2026-12-30，as-of `eadcdd9ba`，M317 同步；supersede §0.1d/§0.1c/§0.1b/§0.1a/§0.1 与 §0 中 `668d7319a`/`6ac5cc6`/`e415afee4`/`e6e223f7`/`820de50b` 产物与在途当期表述，历史行保留）

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽；无自设普通分包 4 MiB 预算（ADR-029）。
- **本轮合入（`668d7319a..eadcdd9ba`，7 merge + 8 非 merge = 15 提交：M295/M296/M300/M302/M306/M310/M314；survey M298/M299/M301/M303/M304 零 diff；逐项见 `docs/09` §0.1n / `docs/11` §0.1l）**：M295 三 profile core 确定性重编带入 M271 layout text gaps / M272 style facade / M268 render S2c 内核 + anim-kernel `#[path]` style `contract.rs` include 后重编（同 469,859 B，sha `7791d311…`）；M296 render S2i-0 f64 halo alpha reattach + renderer 边界 parity；M300 wave5 文档同步；M302 style-bridge/kernel-resolver parity 对齐 M272 gap words；M306 wx-air-boot 绑定 anim kernel adapter（`CAP_ANIM` 门 + 属主 teardown）；M310 render-plan-bridge ITEM_OFF 68–71 解码；M314 wx-prebaked-rules 测试迁移。
- **产物实测（`eadcdd9ba` 树，【代码实证】，本任务 Node `WebAssembly.Module` + 实例化 + 文件字节 + `sha256sum`）**：统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 memory**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`；M295）+ `.br` **478,937 B**（`90effde6…8b8f`）；ABI v2 `dist-v2` **2,338,256 B / 159 exports / 0 imports / abi 2 / caps `0xffe`**（`51b91d51…10d`，**pre-M307**）+ `.br` **589,053 B**（`0c187dd8…06e2`）；**ABI v3 `dist-v3` 2,383,881 B / 178 exports（175 函数 + 3 linker；arena 7 / layout 44 / style 20（17 abi-v3 + 3 content-info）/ render 55 / font 15 / hit 11 / svg 9 / anim 12 / core 2）/ 0 imports / abi 3 / caps `0x1ffe`（bit12 `CAP_ARENA_HANDOFF 0x1000`）/ handoff abi 1 / segment_count 0**（`54f6bb56…7474`，M295）+ `.br` **599,633 B**（`64765230…1fa5`）。独立产物：布局 **1,021,470 B / 37**（`11f74d41…`，M271，导出面 34/40/44 冻结）、样式 **693,110 B / 18**（`3e63d10f…`，M272 r1；`dist-v3` 699,721 B / 20、`dist-content` 718,614 B / 21、`dist-content-v3` 725,215 B / 23）、渲染计划 **165,656 B / 46**（`1c47c53e…`，M268 S2c；abi-v2 52/55、abi-v3 55/58 面不变）、字体 **197,284 B / 18**（`17abff9b…`，未变）、`audit-ust1` **216,960 B / 14**（未变，仅 parity harness）、hit **62,450 B / 14**（M277）、svg **274,299 B / 12**（M278）、anim **469,859 B / 15**（M295 重编，`7791d311…`）。`crates/` 11 个 crate（`audit-font-metrics`/`audit-arena` 仍 rlib 无 dist）。资产计数：`src/` 25 目录 / 186 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,309 `.test.mjs` / 1,356 `.mjs`）。
- **P6 阶段进度**：P6-0/1/2/3/4/5 已落地（统一核心四命名空间 + JS 注入/默认）；阶段 4 单写单读：layout（M209）+ style（M212）+ font（M213）零拷贝已合入；阶段 5 交接：**S5-0（M230）/ S5-0b（M241）/ S5-1（M245）/ S5-2a（M242）/ S5-2b（M247）/ S5-3（M243）/ S5-5（M251 core v3 + `dist-v3`）/ S5-6（M254 JS 桥消费 handoff 段）全部合入**，**S5-7（retire AIRS + legacy core paths，稳定化阶段）未开始**；M256 已让 Web/wx/tools 运行时默认切 `dist-v3`（M289 接受 175/178 exports）；M295 已把 M271/M272/M268 内核带入三 profile；**M307（core `anim-v2` 启用重编）在途未合入**；M259/M260/M266/M269/M275 已落地 `renderPlanMode`/`styleKernelMode` opt-in 全链透传，但默认仍 `'js'`，style kernel 模式 `renderFrame` fail-closed（W3.5 v2 迁移按 M298 S1–S6，M308 S1 与 M309 S4a 在途）；**`content-info` 已由 M264 接桥/facade、M289 链接进 core v3（178 exports，可选三导出全有或全无）**；S2a（M262）/S2c（M268）内核切片已随 M295 带入默认核心，S2b 内核 kind 2（M258）已合入但 adapter staging 未接（M315 在途）；S2h 按 M299（S2h-5 M306 已合入，S2h-1 M307 / S2h-2 M305 在途）；S2d/S2e/S2f/S2i 与未分配门见 `docs/09` §0.1n 路线图表；S5-F FONT_ADVANCES kind 7 仅 survey M288 未实施；Rust style emit word119 已按 M255 policy（M272）。
- **在途（未合入 `eadcdd9ba`，不预写）**：**M297** render kernel S2e `abi-v4` filters/groups — active（尖 `668d7319a`，无新提交）；**M305** anim-adapter anim-v2 ANC1/ANM1 — active（尖 `668d7319a`）；**M307** core anim-v2 enable rebuild — completed 待评审（分支尖 `f02d235ca`，1 提交非 base 祖先；**未合入不写入重建后 dist-v2/v3 体积/sha**）；**M308** W3.5 S1 render-plan v2 native normalize — active（尖 `b470a7f8f`）；**M309** W3.5 S4a style kernel fail-closed/facade getters — active（尖 `f55c5f3ed`）；**M311** style-kernel rules numeric separators — completed 待评审（尖 `40dca56e8`，1 提交非祖先）；**M312** wx package-gate content-info optional — completed 待评审（尖 `1d06fea0c`，1 提交非祖先）；**M313** air-web-boot harness FontAsset — active（尖 `f55c5f3ed`）；**M315** render-adapter S2b pseudo staging — active（尖 `f39527859`）；**M316** air-runtime stale harness migration — active（尖 `f39527859`）；tower 台账另见 active M318–M322（air-assembly stale harness、boxextras stale oracle、S3a fail-closed telemetry、survey S5 删除序列、survey wx legacy loader 退役，均无新提交）。分支/评审声明数字未复跑；合入后以新 base 复核。
- **已知延后 backlog（本轮更新）**：`anim-v2` 进 core（M307 在途）、wx package-gate content-info 可选组（M312 在途）、`kernel-rules.mjs` ES2021 语法（M311 在途）等均待合入；`crates/audit-style-kernel/README.md` 陈旧 pre-M252 表述（scope 外）等仍待后续；M1/M2 正式 `windowValid=true` 硬门、M2 十五门、M3、L3/L4 仍未通过/未验（详见 `docs/09` §0.1i/§0.1n）。**本任务按 ADR-032 未重跑 cargo/全量 `node --test`（只跑 `node --test test/smoke.test.mjs` 6/6 与 `git diff --check`）。**

### 0.1d 当前波次权威快照（2026-12-30，as-of `668d7319a`，M300 同步；supersede §0.1c/§0.1b/§0.1a/§0.1 与 §0 中 `6ac5cc6`/`e415afee4`/`e6e223f7`/`820de50b` 产物与在途当期表述，历史行保留）

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽；无自设普通分包 4 MiB 预算（ADR-029）。
- **本轮合入（`6ac5cc6..668d7319a`，28 merge + 33 非 merge = 61 提交：M259/M260/M261/M262/M263/M264/M265/M266/M267/M268/M269/M270/M271/M272/M273/M274/M275/M277/M278/M279/M280/M282/M283/M286/M287/M289/M291/M292；survey M276/M281/M284/M285/M288/M290/M293/M294 零 diff；逐项见 `docs/09` §0.1m / `docs/11` §0.1k）**：M259 render-plan S1 adapter + runtime `renderPlanMode` opt-in；M260 assembly `styleKernelMode` opt-in；M261/M267 三 profile core 确定性重编；M262 render S2a mirror/halo contract；M263 文档同步（6ac5cc6）；M264 SCT1 解码 + facade 优先内核 content 行；M265 wx 去 v3 命名空间投影；M266/M269/M275 `renderPlanMode`/`styleKernelMode` 全链透传（默认仍 js）；M268 render S2c 文本装饰/selection/省略号/文字渐变 + feature 29；M270 anim adapter 接受 core ABI v2/v3；M271 layout soft-hyphen/justify/ellipsis provider-glyph（布局 dist 1,021,470 B / 37）；M272 style facade 缺口收口 + 4 style dist 重编；M273 FontAsset 单一度量权威删 JS 回退；M274/M286 hit-test 退役；M277 hit parity（62,450 B / 14）；M278 svg parity + input cap（274,299 B / 12）；M279 `anim-v2` opt-in（469,859 B / 15，无新导出）；M280/M282/M283/M287 测试/映射/wx 工具/webhost 清理；**M289 core abi-v3 启用 style content-info（175 函数 / 178 exports，可选全有或全无三导出，dist-v3 2,349,561 B / `.br` 589,652 B）**；M291/M292 wx 移除 `fontMetricsProvider`/`strictFontAsset` 并同步文档校验。
- **产物实测（`668d7319a` 树，【代码实证】，本任务 Node `WebAssembly.Module` + 实例化 + 文件字节 + `sha256sum` + `.br` Brotli 解压往返）**：统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,730,941 B / 112 exports / 0 imports / 单 memory**（abi 1、caps `0x7e`，sha256 `9206717d…4d67`；M267）+ `.br` **469,102 B**（`61d3a09b…0eb8`）；ABI v2 `dist-v2` **2,304,056 B / 159 exports / 0 imports / abi 2 / caps `0xffe`**（`f27cdc9a…5c94`，M267）+ `.br` **580,357 B**（`e939188a…690f`）；**ABI v3 `dist-v3` 2,349,561 B / 178 exports（175 函数 + 3 linker；arena 7 / layout 44 / style 20（17 abi-v3 + 3 content-info）/ render 55 / font 15 / hit 11 / svg 9 / anim 12 / core 2）/ 0 imports / abi 3 / caps `0x1ffe`（bit12 `CAP_ARENA_HANDOFF 0x1000`）/ handoff abi 1 / segment_count 0**（`2ab359ec…e6d5`，M289）+ `.br` **589,652 B**（`5a99cf82…a97c`）。独立产物：布局 **1,021,470 B / 37**（`11f74d41…`，M271，导出面 34/40/44 冻结）、样式 **693,110 B / 18**（`3e63d10f…`，M272 r1；`dist-v3` 699,721 B / 20、`dist-content` 718,614 B / 21、`dist-content-v3` 725,215 B / 23）、渲染计划 **165,656 B / 46**（`1c47c53e…`，M268 S2c；abi-v2 52/55、abi-v3 55/58 面不变）、字体 **197,284 B / 18**（`17abff9b…`，未变）、`audit-ust1` **216,960 B / 14**（未变，仅 parity harness）、hit **62,450 B / 14**（M277）、svg **274,299 B / 12**（M278）、anim **469,859 B / 15**（M279）。`crates/` 11 个 crate（`audit-font-metrics`/`audit-arena` 仍 rlib 无 dist）。资产计数：`src/` 25 目录 / 186 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,307 `.test.mjs` / 1,354 `.mjs`）。
- **P6 阶段进度**：P6-0/1/2/3/4/5 已落地（统一核心四命名空间 + JS 注入/默认）；阶段 4 单写单读：layout（M209）+ style（M212）+ font（M213）零拷贝已合入；阶段 5 交接：**S5-0（M230）/ S5-0b（M241）/ S5-1（M245）/ S5-2a（M242）/ S5-2b（M247）/ S5-3（M243）/ S5-5（M251 core v3 + `dist-v3`）/ S5-6（M254 JS 桥消费 handoff 段）全部合入**，**S5-7（retire AIRS + legacy core paths，稳定化阶段）未开始**；M256 已让 Web/wx/tools 运行时默认切 `dist-v3`（M289 接受 175/178 exports）；M259/M260/M266/M269/M275 已落地 `renderPlanMode`/`styleKernelMode` opt-in 全链透传，但默认仍 `'js'`，style kernel 模式 `renderFrame` fail-closed（W3.5 v2 迁移待做）；**`content-info` 已由 M264 接桥/facade、M289 链接进 core v3（178 exports，可选三导出全有或全无），旧 §0.1c「content-info 未链接进任何 core profile / 桥未接」已过时**；S2a（M262）/S2c（M268）内核切片已合入，S2b 内核 kind 2（M258）已合入但 adapter staging 未接；S2d/S2e/S2f/S2h/S2i 与未分配门见 `docs/09` §0.1m 路线图表；S5-F FONT_ADVANCES kind 7 仅 survey M288 未实施；Rust style emit word119 已按 M255 policy（M272）。
- **在途（未合入 `668d7319a`，不预写）**：**M295** core rebuild with M271/M272/M268 kernels + v3 content — completed 待评审（分支 `feat/core-rebuild-m271-m272-kernels-v3-conten` 尖 `df52a724a`，2 提交，非 base 祖先；未合入不写入重建结果）；**M296** render-adapter S2i-0 halo alpha 与边界 parity — active；**M297** render kernel S2e `abi-v4` filters/groups — active；**M298** survey W3.5 style-kernel render migration — active；**M299** survey S2h animation/transition contract — active；**M301–M304** active（survey font authority 测试合同、style bridge resolver parity、survey unassigned gates visibility 15 + percent-transform、survey S2i Stage B）。分支/评审声明数字未复跑；合入后以新 base 复核。
- **已知延后 backlog（本轮更新）**：`content-info` SCT1 解码器/核心链接已由 M264/M289 解决；Rust style-kernel emit word119 与 M255 分歧已由 M272 解决；`test/air-ust1` 5 个旧 golden、legacy `getBoxExtras` 保留、`crates/audit-style-kernel/README.md` 陈旧 pre-M252 表述（scope 外）等仍待后续；M1/M2 正式 `windowValid=true` 硬门、M2 十五门、M3、L3/L4 仍未通过/未验（详见 `docs/09` §0.1i/§0.1m）。**本任务按 ADR-032 未重跑 cargo/全量 `node --test`（只跑 `node --test test/smoke.test.mjs` 6/6 与 `git diff --check`）。**

### 0.1c 当前波次权威快照（2026-12-30，as-of `6ac5cc6`，M263 同步；supersede §0.1b/§0.1a/§0.1 与 §0 中 `e415afee4`/`e6e223f7`/`820de50b` 产物与在途当期表述，历史行保留）

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽。
- **本轮合入（`e415afee4..6ac5cc6`，17 merge + 20 非 merge = 37 提交：M240/M242/M243/M244/M245/M246/M247/M248/M249/M250/M251/M252/M253 survey/M254/M255/M256/M257/M258；逐项见 `docs/09` §0.1l / `docs/11` §0.1j / [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 顶部）**：M240 BoxExtras Wave C（`computedBox` 单源，27→18 live 字段，9 退役名，legacy getter 派生保留）；M242/M247 layout abi-v3 consumer/producer（44 导出、9-kind `publish_batch`）；M243 render abi-v3 consumer（55 导出、rev1 接受 gated abi-v3）；M244 core 重编（M236 内核）+ anim `grid.rs` include 修复；M245 style abi-v3 producer（17 导出）；M246 文档同步；M248 AST1 media/state context（header bit3）；M249 bridge gridTracks/5-pool + AST1 safe-area；M250 style kernel-resolver facade stage1；M251 core ABI v3 profile + `dist-v3`（175 exports / 172 函数 / caps `0x1ffe` / 7 `air_arena_*`）；M252 style content/counters + `content-info`（默认 off，SCT1）；M253 render-plan default cutover survey（零 diff，报告未入库）；M254 JS 桥消费 handoff 段（`handoff-segments.mjs`）；M255 word119 / host-owned 词合同；M256 Web/wx/tools 切 ABI v3 `dist-v3` + 5 adapter 接受 ABI 3；M257 三 profile core 重编（M252 内核）；M258 render kernel pseudo-element node kind 2 slice（134,954 B，features 25–28）。
- **产物实测（`6ac5cc6` 树，【代码实证】，本任务 Node `WebAssembly.Module` + 实例化 + 文件字节 + `sha256sum`）**：统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,722,438 B / 112 exports / 0 imports / 单 memory**（abi 1、caps `0x7e`，sha256 `133a6637…2238`；M257）+ `.br` **466,548 B**（`28870d22…b0c0`）；ABI v2 `dist-v2` **2,293,158 B / 159 exports / 0 imports / abi 2 / caps `0xffe`**（`9ca21802…4e85`，M257）+ `.br` **575,349 B**（`df3fb8fc…e5b`）；**ABI v3 `dist-v3` 2,315,944 B / 175 exports / 0 imports / abi 3 / caps `0x1ffe`（bit12 `CAP_ARENA_HANDOFF 0x1000`）/ handoff abi 1**（`c0c563eb…132`，M257）+ `.br` **581,686 B**（`0e6578f9…62a`）。独立产物：布局 **1,015,696 B / 37**（`343763df…`，M247，非 `e415afee4` 的 1,015,999 B）、样式 **687,690 B / 18**（`bfe4e410…`，M252；另 `dist-v3` 694,301 B / 20、`dist-content` 713,194 B / 21、`dist-content-v3` 719,794 B / 23）、渲染计划 **134,954 B / 46**（`ce437a02…`，M258）、字体 **197,284 B / 18**（`17abff9b…`，M213 未变）、`audit-ust1` **216,960 B / 14**（M224 未变）、hit 62,473 B / 14、svg 272,233 B / 12、anim **468,851 B / 15**（`214b1e0e…`，M244 重编）。`crates/` 11 个 crate（`audit-font-metrics`/`audit-arena` 仍 rlib 无 dist）。资产计数：`src/` 25 目录 / 187 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,293 `.test.mjs` / 1,339 `.mjs`）。
- **P6 阶段进度**：P6-0/1/2/3/4/5 已落地（统一核心四命名空间 + JS 注入/默认）；阶段 4 单写单读：layout（M209）+ style（M212）+ font（M213）零拷贝已合入；阶段 5 交接：**S5-0（M230）/ S5-0b（M241）/ S5-1（M245）/ S5-2a（M242）/ S5-2b（M247）/ S5-3（M243）/ S5-5（M251 core v3 + `dist-v3`）/ S5-6（M254 JS 桥消费 handoff 段）全部合入**，**S5-7（retire AIRS + legacy core paths，稳定化阶段）未开始**；M256 已让 Web/wx/tools 运行时默认切 `dist-v3`，但 style/render/layout 默认帧路径仍走 staged/JS（M259 render kernel adapter 为 opt-in 未合入，M260 styleKernelMode 同上）。`content-info`（SCT1）为默认-off feature，**未链接进任何 core profile**。
- **在途（未合入 `6ac5cc6`，不预写）**：M259 render-plan-core adapter + `renderPlanMode` opt-in（completed pending review，尖 `7e932d1af`，merge-base `7cc924bfb`）、M260 assembly `styleKernelMode` opt-in（completed pending review，尖 `37d385175`，merge-base `7cc924bfb`）、M261 core 重建带 M258（completed pending review，尖 `04faff791`，merge-base `6ac5cc6`；分支声明 v1 1,730,856 / v2 2,303,020 / v3 2,325,915 B 未合入）、M262 render kernel mirrors + text-shadow halo S2a（active，尖 `6ac5cc6` 无提交）。分支/评审声明数字未复跑；合入后以新 base 复核。
- **已知延后 backlog**：Rust style-kernel `emit.rs` word119 与 M255 JS 合同分歧（未修）；`test/air-ust1` 5 个 golden 旧期望；`content-info` SCT1 解码器/JS 桥接线未做；legacy `getBoxExtras` 保留；M1/M2 正式 `windowValid=true` 硬门、M2 十五门、M3、L3/L4 仍未通过/未验（详见 `docs/09` §0.1i/§0.1l）。**本任务按 ADR-032 未重跑 cargo/全量 `node --test`（只跑 `node --test test/smoke.test.mjs` 6/6 与 `git diff --check`）。**

### 0.1b 当前波次权威快照（2026-12-30，as-of `e415afee4`，M246 同步；被 §0.1c supersede，历史保留）

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽。
- **本轮合入（`e6e223f7..e415afee4`，21 merge + 29 非 merge = 50 提交：M212/M213/M214/M215/M216/M223/M224/M225/M226/M227/M228/M229/M230/M231/M232/M233/M234/M236/M238/M239/M241；逐项见 `docs/09` §0.1k / `docs/11` §0.1i）**：M212 style 零拷贝、M213 font 零拷贝、M214 svg 适配、M215 tools 退役 standalone 加载器、M216 文档同步、M223 wx 退役 legacy 二 wasm、M224 UST1 gridTracks canonical extension（bit0..4 重编号 + ASV2 全链）、M225 anim 生产适配、M226 hit 生产适配、M227/M234/M239 三轮 core 重编、M228 Web 预烘焙默认 fail-closed 并删运行期 CSS 文本编译、M229 layout 消费 UST1 side tables（双读 + legacy AIRS 保留）、M230 arena handoff registry、M231 render abi-v2 filters/backdrop/text-shadow、M232 wx 切 ABI v2 `dist-v2`、M233 Web 切 ABI v2 `dist-v2` + hit/svg/anim adapter、M236 style gridTracks + `env()` safe-area（5-pool `gridLineNames`）、M238 v2 pins、M241 arena handoff `publish_batch`。
- **产物实测（`e415afee4` 树，【代码实证】）**：v1 统一核心 `crates/audit-core/dist/audit_core.wasm` **1,655,589 B / 112 exports / 0 imports / 单 memory**（abi 1、caps `0x7e`，sha256 `580754ae50852bc9f305f93571f994ec2081c12c95dc62f6db978db54e7d3715`；M239 重编）+ `.br` **449,732 B**（`32deb9e8…`，ratio 0.2716）；ABI v2 `crates/audit-core/dist-v2/audit_core.wasm` **2,197,205 B / 159 exports / 0 imports / 单 memory**（156 函数 + 3 linker：layout 40 / render 52 / style 15 / hit 11 / svg 9 / anim 12 / core 2 / font `fs_*` 15；abi 2、caps `0xffe`，sha256 `2f8df939a339254f5fb309ff4253beab4ee750ad3246d18d0644b9160824fe20`；M239 重编）+ `.br` **558,910 B**（`3ade25dd…`，ratio 0.2544）；`abi-v2` Cargo feature 默认 off，v1 产物不变；Web/wx 运行时默认已切 `dist-v2`（M232/M233）。独立产物：布局 **1,015,999 B / 37**（`2f1dfc0d…`，M229 UST1 consumer）、样式 **674,783 B / 18**（`3e7a69e1…`，M236 gridTracks/env）、渲染计划 **124,727 B / 46**（`039e165a…`，M231 abi-v2）、字体 **197,284 B / 18**（`17abff9b…`，M213 zero-copy）、`audit-hit-kernel` **62,473 B / 14**（未变）、`audit-svg-kernel` **272,233 B / 12**（未变）、`audit-anim-kernel` **439,021 B / 15**（M224 r1 重编，`06ac74b2…`）、`audit-ust1` **216,960 B / 14**（M224，仅 parity harness）；`crates/` **11 个 crate**（`audit-font-metrics`/`audit-arena` 仍 rlib 无 dist）。资产计数：`src/` 25 目录 / 182 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,270 `.test.mjs` / 1,316 `.mjs`）。
- **阶段进度**：P6-4 字体/arena 四槽齐全（M180）；阶段 4 单写单读：layout 零拷贝（M209）+ style 零拷贝（M212）+ font 零拷贝（M213）已合入，render 仍 staging（M177）；阶段 5 交接：M230 thread-local handoff registry（S5-0）+ M241 `publish_batch`（S5-0b）已合入，S5-1 style producer（M245）、S5-2a layout consumer（M242）、S5-3 render consumer（M243）在途未合入，**S5-5 core v3 profile（`--abi 3`/`dist-v3`/caps `0x1ffe`/7 `air_arena_*` 导出）未开始**（base 树 `build-wasm.mjs` 只接受 `--abi 1|2`）；UST1 布局消费（M229 双读）与 style gridTracks/env（M236）已合入；Web 预烘焙默认 fail-closed（M228）已合入；wx legacy 二 wasm 退役（M223）与 tools standalone 加载器退役（M215）已合入；Web/wx ABI v2 切默认（M232/M233）已合入；BoxExtras Wave C（M240）pending review；style kernel 默认切换前提 M235 survey 已 merged（content/counters 与 media AST1 仍开）；ABI v3 执行计划 M237 survey 已 merged；阶段 5–6 删旧双流（SST1/AIRS/ASV2/rev0/独立产物）未做。
- **在途（未合入 `e415afee4`，不预写）**：M240 BoxExtras Wave C retire residuals（completed pending review，尖 `34386f008`）、M242 abi-v3 layout kernel handoff consumer S5-2a（active，尖 `3a54a1410`）、M243 abi-v3 render kernel handoff consumer S5-3（completed pending review，尖 `ddcac9ed9`）、M244 core rebuild with M236 style grid/env（active，尖 `5ffa1c4ca`+`5c98c7834`）、M245 abi-v3 style kernel handoff producer S5-1（completed pending review，尖 `89a89476c`）。分支提交声明数字未复跑；合入后以新 base 复核。
- **已知延后 backlog**：`style-kernel-bridge.mjs` UST1 decoder 仍只接受 4-pool、拒绝非空 `gridTracks` 行；生产 AST1 `encodeTree` 无 `TREE_FLAG_SAFE_AREA_INSETS`（bit2）/`safeAreaInsets` 编码；base 树 core dist 待 M244 重编带入 M236 style kernel（详见 `docs/09` §0.1i/§0.1k）。
- **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 均仍未通过/未验；体积/sha 仅 provenance 不换算时延；本任务按 ADR-032 未重跑 cargo/全量 `node --test`（只跑 smoke + `git diff --check`）；「已合入」为 `git log`/祖先关系事实。

### 0.1 当前波次权威快照（2026-12-30，as-of `820de50b`，M185 同步；supersede 下方 §3–§8/§11 中「M112 实施未落、UST1/rev1/FAF1 v2/arena 未接线」等过时表述，历史行保留）

> 后续状态（as-of `e6e223f7`）见 §0.1a；本节为 `820de50b` 时点快照保留。

- **工作政策（ADR-032，`docs/12` §10）**：架构优先；迁移期允许回归并登记 backlog（`docs/09` §0.1i）；逐任务测试与全量 `npm test` 延后到稳定化；wall-clock/性能/计时阈值测试不修不重跑不阻塞；评审只阻塞架构/数据完整性/内存安全/ABI 契约；波次最多 32 并行、每波收尾 commit+push；模型策略 UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉。硬门数值与诚实红线不放宽。
- **P6 阶段对照（对应 §3 表）**：P6-0 统一核心骨架/契约 ✅、P6-1 布局链接 ✅（M115，布局输入 staging 已接 arena M175）、P6-2 样式链接 ✅（M115；rev1 发射 M141；SST1 payload 将由 M182 换 UST1，在途）、P6-3 渲染计划链接 ✅（M115；输入 staging 接 arena M177）、P6-4 字体 shaper 链接 ✅（M115；FAF1 v2 解码 M158、适配面统一 M171、Font 槽 M180 在途）、P6-5 JS 注入臂 ✅（M113/M114/M129–M132；**统一核心默认切 Web boot/assembly 由 M183 在途**，其余命名空间默认切换见 docs/09 §0.1h W3）、P6-6 边表统一/arena 🟡（UST1 codecs+parity M134/M135/M168；rev1 全链 M136/M141/M142/M151/M157/M167/M174/M178；arena leaf crate 单例 M170 + M169/M175/M176/M177/M179；stage 4b 零拷贝直读、stage 5 删旧、布局消费 UST1 待做）。
- **本轮合入（M134–M179，逐项 merge/边界见 `docs/09` §0.1g 与 `docs/11` §0.1g）**：UST1 Rust/JS codec + 跨语言 parity harness + golden corpus（UST1 非规范插入序 / canonical 双 pin）；StyleRecord rev1 合同→Rust 发射→布局消费→runtime 转发→JS 桥接受→resolver 默认翻 rev1→bridge `schemaRev`→输入 fail-closed 全链；FAF1 v2 JS codec / `audit-font-metrics` Rust crate / 布局解 v2 + font-unit 度量 / JS 默认 v2 / 烘焙器（font-asset-bake、browser-adapter、wx `font.faf1`、`wx-entry.isValidFaf1`）emit v2 / 调用方 fail-closed 迁移 / `fs_*` 适配面统一；`crates/audit-arena` 零依赖 leaf crate + 单例（64 B 对齐、0 最小容量、64 MiB 总上限 fail-closed、固定 Font-Style-Layout-Render 顺序、精确增长、`stage_ensure` 只重置本槽 cursor）+ core-bootstrap 去裸 `SharedArena`（M169）+ 布局/样式/渲染输入 staging 接 arena（M175/M176/M177）+ core 重编与 `.br` 孪生（M156/M173/M179，最终 1,523,719 B / 418,773 B）；BoxExtras Wave A（M172）；移除/收尾 M150/M152/M153/M155/M161/M162/M163/M169/M171/M172/M174/M178（另 M151/M154）。
- **在途（未合入 `820de50b`，不预写）**：M180 font Font 槽（branch `55ba1fa9`）、M181 `__airMathLengths` 替换（completed，branch `00d56a7f`）、M182 style kernel 发 UST1 payload、M183 Web boot 默认统一核心、M184 BoxExtras Wave B。
- **docs/14 订正**：UST1 线格式按 M165 改为已实现 M134/M135 的 **16-word header + 12 表目录 + 单 UTF-8 池**（运行期非规范插入序以对齐 StyleRecord ref words，canonical 形态单列），不再使用旧设计稿的 per-record `style_id + field_id 1..32` 流；`docs/14` §2/§3 已重写。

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

> **2026-12-30 更新（as-of `820de50b`，supersede 下方「现状」中 UST1 未实现的表述，历史行保留）**：**UST1 编解码器已合入**（M134 Rust `crates/audit-ust1`；M135 JS `src/air-contracts/ust1-codec.mjs` 含 ASV2↔UST1 translator；M144 golden corpus 含 UST1 规范/非规范双 pin；M168 跨语言 parity harness）；线格式为 **16-word header + 12 表目录 + 单 UTF-8 字符串池**（非规范运行期插入序 vs canonical 单列，见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §2）。**StyleRecord rev1 已全链合入**（M136/M141/M142/M151/M157/M167/M174/M178，JS resolver 默认发 rev1）。**尚未完成**：style kernel 当前仍 dump SST1 v2（M182 在途改为 UST1 payload）；布局内核仍消费 AIRS（UST1 双读/单读、gridTracks 扩展位 D-4、布局 UST1 切换待做）；ASV2/SST1/AIRS 旧流删除属 docs/14 阶段 5–6。下方原始「现状」描述对应 `f280b627` 时点。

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

> **2026-12-30 更新（as-of `820de50b`，supersede 下方「现状」中 FAF1 v2/权威未接线的表述，历史行保留）**：**FAF1 v2 默认链已合入**：M139 `crates/audit-font-metrics`（canonical 度量模型 + FAF1 v2 codec）、M140 JS codec、M158 布局内核 `font_asset.rs` 解 FAF1 v1/v2 并消费 font-unit 度量（Rust 默认编码仍 v1）、M159 JS `FONT_ASSET_VERSION=2`、M160 烘焙器（`bake-font-asset` `FAF1_BAKE_VERSION=2`、browser-adapter `PREBAKE_FONT_ASSET_VERSION=2`、wx `font.faf1` 与 `wx-entry.isValidFaf1` v2）、M166 plain-object fail-closed + 调用方迁移、M171 统一 `fs_*` 适配面（`font-core-adapter` canonical）。**尚未完成（阶段 3 端态）**：单一度量权威的缓存键/计算端态接线（布局/样式统一走字体命名空间同一缓存）、`text-overflow` ellipsis advance 由权威供给（docs/14 D-5）、Rust 默认编码版本切 v2 与 v1 解码退役窗口（D-3）、删除 `measureTextRun` hook/0.5em/1.2em 启发式/JS 多度量源（docs/09 §0.1h W3.3）。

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

> **2026-12-30 更新（as-of `820de50b`，supersede 下方「现状」中 arena 未接线的表述，历史行保留）**：**Rust CoreArena 已成为唯一 canonical arena**：M170 把 `CoreArena` 抽为 `crates/audit-arena` 零依赖 leaf crate + `thread_local` 单例（`stage_ensure`/`ptr`/`capacity`/`total_bytes`/`slot_layout`；`SLOT_ALIGN=64`、无最小容量、`ARENA_MAX_BYTES=64 MiB` 总上限 fail-closed、固定 `Font(0)-Style(1)-Layout(2)-Render(3)` 顺序、精确 alignUp 增长并重定位、`stage_ensure` 只重置本槽 cursor）；M169 移除 core-bootstrap 对 `core.memory` 的裸 `SharedArena`（offset-0 隐患）；**M175 布局（Layout 槽）、M176 样式（Style 槽）、M177 渲染（Render 槽，64 MiB 上限）输入 staging 已改走 arena 单例**，导出名/签名与 112 导出/`0x7e` 契约不变；M179 重编 core。**尚未完成**：M180 字体（Font 槽）在途；JS `core-arena-layout.mjs`（M146 协议件）仍仅测试用、需退役或重写为参考模型（M164 建议）；真正零拷贝直读（docs/14 阶段 4b：session setter 停拷贝、唯一写入点视图重建）与跨命名空间核心内交接（阶段 5）未做。下方原始「现状」描述对应 `f280b627` 时点。

终态方向（设计见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5，分阶段）：

- **现状**：四命名空间各自维护输入缓冲（布局 `air_layout_input_*`、样式 `air_style_input_*`、渲染 `air_render_input_*`、字体 `fs_input_*`），JS 薄壳逐命名空间拷贝喂入，`memory.grow` 后旧视图 detach 须逐处重建。资质化（M137 r2/r3）：M146 已在 `src/air-kernel-core/core-arena-layout.mjs` 落 CoreArena 段布局的 JS 协议层（四命名空间段布局、fail-closed；设计端态见 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5）；M138 已落 Rust 侧 `crates/audit-core/src/arena.rs` 模块（`pub mod arena`，见该文件头注）但**未接线**——段表未写入 `ABI.md`、能力位 `CAP_ZERO_COPY_ARENA（0x40）` 已占用而交接未启用，核心内零拷贝交接仍未实现。
- **统一形态**：单一共享输入 arena——JS 侧一次写入样式行＋side 表＋文本 run＋字体面数据，核心内各命名空间按偏移量纲视图直读，跨命名空间交接（样式解析结果→布局行、字体度量→布局断行、布局输出行→渲染计划入参）全部在核心内完成，JS 只收最终输出表与状态码。arena 布局（段表、量纲、对齐、生命周期／代际）由 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) §5 定案并写入 `ABI.md` 增补件。
- **不变量**：仍为 0 imports、单线程持久会话；arena 每次 `ensure_capacity` 后 JS 侧基于最新 `memory.buffer` 新建视图（既有纪律）；Full 重建与增量 delta 的原子回滚语义不变（出错保留旧 arena 内容并置需全量）。
- **收益口径**：零拷贝只减少 JS↔核心拷贝与重复编码；收益以冷挂载/稳定帧实测为准【未证实待验】，不以字节数推算时延。

## 8. `.wasm.br` 双端加载（wx／浏览器）

> **2026-12-30 更新（as-of `820de50b`）**：统一核心 `.br` 孪生已提交（M173 首落、M179 刷新：`audit_core.wasm.br` **418,773 B**，sha256 `afd42745…4fcf`，往返逐字节一致，manifest `audit-wasm-core-pack/1`；`tools/air-core-gate/check-core.mjs --br-required --probe-abi` 支持）；浏览器 `.br` 回退（M109）与 JS loader（M101/M99）在树；wx 加载器目前仍按布局+字体双 wasm 分包，单 `audit_core.wasm(.br)` 进 `audit-wasm` 分包与默认切换随 M183 等后续波次（`docs/09` §0.1h W3.1）。L3/L4 仍未验。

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

## 11. 任务映射与状态（as-of base `820de50b`，2026-12-30，M185 同步；`0c419b9b` 初版与 M137/M148 快照见文内状态栏；§0.1 为本表最新摘要）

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
| M134 | UST1 统一边表 Rust codec（`crates/audit-ust1`，rlib；16-word header + 12 表目录 + 单 UTF-8 池 + FNV-1a；非规范/canonical 分离；负例/腐蚀/canonical 测试） | ✅ merged `ec3383e1`（`68c9f2dd`+`ad15aa72`） |
| M135 | UST1 纯 JS codec + ASV2↔UST1 translator（`src/air-contracts/ust1-codec.mjs`；严格行校验、canonical、fuzz） | ✅ merged `8c447838`（`9ab35cf4`） |
| M137 | P6 设计落盘与白名单登记（docs/13/14） | ✅ merged `ecddfa1d`（`c4cba5f5` 等） |
| M143 | text-layout 字体权威消费桥（JS 侧，度量缺失 fail-closed） | ✅ merged `af59ceed` |
| M145 | 过渡形态清单 survey（只读零 diff，报告在 tower inbox） | ✅ merged survey（零 diff） |
| M148 | 文档同步（docs/13/14/09/11/README/ARCH 等） | ✅ merged `f280b627` |
| M149 | 过渡形态深审 survey（A–I + N1–N14 + Wave 0–4；只读零 diff，报告在 tower inbox） | ✅ merged survey（零 diff） |
| M150 | pr-gate CI 全量 112 导出 `check-core --probe-abi` + per-crate 测试映射 + 删 `/kernel/` CODEOWNERS 陈旧行 | ✅ merged `ee1ed651`（`5f595889`+`7eae73c4`） |
| M151 | runtime 转发 v2 side 表 + render-plan 接受 rev1（fail-closed） | ✅ merged `5d121b24`（`c42d40d8`+`27eb4719`） |
| M152 | 删 `air-layout/engine.mjs` 陈旧 probe 面 + 修 js-layout 注释漂移 | ✅ merged `ea5c6266`（`8a722c43`） |
| M153 | 删 legacy M520 render plan shapes 与 composite 平铺/radiusY 回退（fail-closed + lazy group pool） | ✅ merged `795adc22`（`06eb37f4`+`8578740d`） |
| M154 | FontAsset-only boot 不再要求 shaper | ✅ merged `66c508be`（`e23324c1`） |
| M155 | 退役 visual-regression overlay 与幻影 M2 opt-in 臂（fail-closed） | ✅ merged `5af28956`（`f4b00bfc`+`0f377c39`） |
| M156 | 以 style/layout rev1 内核重编统一核心（1,510,458 B / `68834129…`） | ✅ merged `ac5b28ea`（`a7fd9bdb`） |
| M157 | JS 布局桥接受 StyleRecord rev1（textOverflow 优先于 host hook） | ✅ merged `12986db2`（`045f1d59`+`e798600c`） |
| M158 | 布局内核解 FAF1 v2 并用 font-unit 度量（v1 解码保留） | ✅ merged `7bfb1104`（`46074304`） |
| M159 | JS `encodeFontAsset` 默认版本翻 2（v1 只读兼容） | ✅ merged `88a40315`（`5a63f026`） |
| M160 | 烘焙器 emit FAF1 v2（font-asset-bake / browser-adapter / wx `font.faf1` / `wx-entry.isValidFaf1` v2） | ✅ merged `accc284e`（`479b2064`+`3ff92325`+`27be6ba2`） |
| M161 | 修 runtime dirty 增量 M123 失效夹具 | ✅ merged `8db322be`（`0ae2cc8e`） |
| M162 | 陈旧布局 size pin 改预算检查 + M946 bench 改 CPU 时钟 | ✅ merged `46470bf4`（`9525f39d`） |
| M163 | vnode 颜色语法去重到 canonical `air-style` 表 | ✅ merged `cce16c97`（`e5aabc99`+`7ce2f1a2`） |
| M164 | CoreArena 接线计划 survey（Rust CoreArena 唯一 canonical、复用 112 导出、6 阶段；只读零 diff） | ✅ merged survey（零 diff，报告在 tower inbox） |
| M165 | UST1 接线/退役计划 survey（Phase 0–6、D-0 12 表+单池格式、canonical 危险；只读零 diff） | ✅ merged survey（零 diff，报告在 tower inbox） |
| M166 | FAF1 v2 plain-object fail-closed 策略与调用方迁移 | ✅ merged `8909007a`（`5849eef1`） |
| M167 | JS resolver 发射默认翻 rev1（`style-record-v2-emit.mjs`） | ✅ merged `db3a94e6`（`5c8afdda`） |
| M168 | UST1 Rust–JS 跨语言 parity harness（`crates/audit-ust1/dist/audit_ust1.wasm` + `test/air-ust1/ust1-rust-js-parity.test.mjs`） | ✅ merged `c3e1a700`（`bad0e655`） |
| M169 | core-bootstrap 移除对 `core.memory` 的裸 `SharedArena` | ✅ merged `f3593c91`（`9847eb0b`） |
| M170 | 抽 `crates/audit-arena` 零依赖 leaf crate + `thread_local` 单例（`stage_ensure`/`ptr`/`capacity`/`total_bytes`/`slot_layout`；64 B/0/64 MiB） | ✅ merged `68386756`（`a410e8b9`） |
| M171 | 统一 `fs_*` shaper 适配面（`font-core-adapter` canonical） | ✅ merged `a9d70912`（`4b6172f7`） |
| M172 | render-plan 优先 v2 side rows（BoxExtras Wave A） | ✅ merged `724bd0e0`（`31052bd7`） |
| M173 | 重编统一核心 + 首交 `.br` 孪生与 manifest（1,516,513 B / `c977ebad…`；M158/M170 后） | ✅ merged `44f15c5b`（`d1427f9a`） |
| M174 | 迁移 resolver rev1 波及测试 + bridge `schemaRev` | ✅ merged `c20f5482`（`6d7adc0a`） |
| M175 | 布局内核输入 staging 走 arena Layout 槽 | ✅ merged `ec20884e`（`3b16aa0a`） |
| M176 | 样式内核输入 staging 走 arena Style 槽 | ✅ merged `92fa76fb`（`e57d6e65`） |
| M177 | 渲染计划内核输入 staging 走 arena Render 槽（64 MiB 上限） | ✅ merged `e11c5003`（`74f0672c`） |
| M178 | style-kernel-bridge 在 `air_style_input_ensure` 返回 0 时 fail-closed | ✅ merged `cd97a986`（`da78feeb`） |
| M179 | 以 M175/M176/M177 arena 内核重编统一核心（**1,523,719 B / `.br` 418,773 B**） | ✅ merged `820de50b`（`0c4995e4`） |
| M180–M184 | 在途（M180 font Font 槽、M181 `__airMathLengths` 替换 completed、M182 style kernel 发 UST1、M183 Web boot 默认统一核心、M184 BoxExtras Wave B） | 🟡 未合入 `820de50b`，不预写结果 |

JS 核心库落盘面（`src/air-kernel-core/`，均纯 Node 定向测试）：`core-loader.mjs`（M99）、`abi-codec.mjs`（M100）、`br-loader.mjs`（M101）、`capability-router.mjs`（M102）、`session-lifecycle.mjs`（M103）、`shared-arena.mjs`（M104）、`core-arena-layout.mjs`（M146，CoreArena 段布局 JS 协议层，M137 r2 补记）；门工具 `tools/air-core-gate/`（M111）、报告校验器 `src/perf-gate/core-artifact-report-validator.mjs`（M110）、清单打包 `tools/wasm-pack/core-pack.mjs`（M105）。注入臂：布局 `src/air-layout/rust-layout.mjs`（M113）、渲染 `src/air-runtime/render-plan-kernel.mjs`（M114），两者默认路径仍走独立四产物、注入校验失败 fail-closed 回退。

注：M112 的产出文件 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 与本文同属 P6 文档族，已按 §12 同法登记入白名单（M137）。

### 11.1 下一波次计划（as-of `820de50b`，2026-12-30；M134–M179 已合入、M180–M184 在途；下面只登记未完成项，不预写合入时点与收益数字）

M137 的 8 条旧待办已被 M134–M179 大幅消化：旧 2（M115 真链接）与旧 5（arena 实施）中的 UST1 编解码、rev1 全链、FAF1 v2 默认链与 arena 单例 + layout/style/render staging 已合入（详见 §0.1 与 `docs/09` §0.1g）；旧 4（双门首跑）已由 M147/M173/M179 落地 `.br` 孪生与 core 门。当前未完成（按 `docs/09` §0.1h 逐项对应）：

1. **字体 Font 槽（M180 在途）**：`audit-font-shaper` 的 `Engine.input` 改走 `audit-arena` Font 槽（64 MiB cap、高水位容量契约与 `fs_input_capacity`/skip-copy 对齐、18 exports 不变）；合入后按需重编 core dist。
2. **style kernel UST1 payload（M182 在途）**：`air_style_side_bytes_*` 由 SST1 v2 改 UST1 v1（复用现有导出、不增 112 导出面），JS `style-kernel-bridge.mjs` magic 分发，Rust/JS 字节 parity；legacy SST1 解码保留迁移测试；合入后 core dist 待下次重编同步。
3. **布局内核消费 UST1 并退 AIRS**（M165 Phase 3）：AIRS 字段 1/18/19/20 在 rev1 下已冗余，剩余 grid 2–12（依赖 gridTracks 扩展位裁决 D-4：autoColumns/autoRows 与 emitter 字段）与 table 13–17（v2 tableStyles 行可推导）；AIRS vs UST1 输出逐字节 parity 后删 AIRS 编解码。
4. **统一核心默认切 Web boot/assembly（M183 在途）**：`audit_core.wasm(.br)` 为默认来源，停默认 fetch 独立 layout/font wasm，显式 legacy 路径保留或 fail-closed；随后 wx 单 `audit_core` 分包、browser-adapter/demo/sample-runner/air-perf 双 wasm 清理（`docs/09` §0.1h W3.1）。
5. **BoxExtras Wave B/C**：Wave B（M184 在途）把 objectFit/objectPosition→images 行、textStroke/textFillColor/fontVariantNumeric/fontStyle/whiteSpace/wordBreak/overflowWrap→textExtras 行；Wave C 对 6 个无 v2 槽残差字段（textGradient/textDecoration/selectionStyle/mixBlendMode/isolation/backgroundClip）定案，全消费者迁移后删 `getBoxExtras` 帧设与 BoxExtras 字段。
6. **CoreArena 阶段 4b/5 与 JS arena 协议退役**：session setter 停拷贝直读 arena、跨命名空间核心内交接；JS `core-arena-layout.mjs` 退役或重写为参考模型、core-bootstrap 元数据化（M164 Phase 3–5）。
7. **字体度量权威端态（docs/14 阶段 3 尾部）**：`air_layout_register_font_asset`/Rust FontRun 断行接管、ellipsis advance 权威出口（D-5）、Rust 默认编码切 v2 与 v1 解码退役窗口（D-3）、删除多 JS 度量源与 0.5em/1.2em 启发式。
8. **默认切换收尾**：Web 预烘焙默认（R-5）、T-1/T-2、删 `allowCssTextCompile`/legacy ttf 路径；style core 默认（依赖 UST1 payload + AST1/rules parity）；render-plan kernel 默认；text shaping/line-break 迁核心；随后 W4 独立四产物/旧 bridge/adapter 退役另立任务。
9. **双端首验与稳定化恢复**：wx L1 静态门 + L3/L4、浏览器参考窗与 `windowValid=true` 正式门全部延后到稳定化阶段（ADR-032）；`docs/09` §0.1i backlog 逐项清零后恢复逐任务/全量测试与全部硬门（硬门数值不变）。

## 12. 文档登记与关联更新

- 本文按 M108 任务单新建，已于该批登记入白名单：`AGENTS.md` §1 白名单为 16 篇（00～14＋`DECISIONS.md`，M137 起）、`test/smoke.test.mjs` 的 `EXPECTED_DOC_FILENAMES` 含 `13-P6-PERSISTENT-CORE.md` 与 `14-P6-SIDETABLE-METRICS-DESIGN.md`。M112 的 [`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 已按同法登记（M137，2026-12-29）；M125 同步只更新进度口径，不新增文档、不改白名单。
- 关联更新：`README.md` 当前状态段与文档导航新增本文指针；`09-CURRENT-STATUS-AND-ROADMAP.md` §0.6 方向 7 增加 P6 子条、§0 新增 P6 坐标注记；`ARCHITECTURE-NO-COMPROMISE.md` 顶部状态栏增加 P6 增补行。M1/M2 正式 `windowValid=true` 硬门仍未通过，本文不改变该结论。README 导航已新增 `docs/14-P6-SIDETABLE-METRICS-DESIGN.md` 指针（M137 同批；smoke 锚点门依赖此项，见 `14` §9）。

## 13. 验证记录（本文同步时实测）

- 产物字节/导出/导入：见 §0（`820de50b` 树 Node `WebAssembly.Module.exports/imports`＋`sha256sum` 实测，M185；`f280b627`/`a4e9bac0` 快照数字为历史）。
- `node --test test/smoke.test.mjs`：M185 实跑 6/6 exit 0（白名单/链接/锚点自检；README 导航锚点为独立登记项，须与本文同步）。
- `git diff --check`：提交前执行并记录于任务报告。
- 相对链接：本文相对链接只指向既有落盘文档与同目录文件；[`14-P6-SIDETABLE-METRICS-DESIGN.md`](14-P6-SIDETABLE-METRICS-DESIGN.md) 已落盘（M137），链接目标成立。
