# 00 · 愿景与不可让渡边界（项目宪章）

> 本文是 audit 项目的愿景、与 typora 的关系、不可让渡硬边界、性能基准账本与统一硬门数字的顶层事实源。架构总览见 [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md)，当前阶段坐标、进行中任务与路线图见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)（速览见本文 §0.1），拍板理由与被否方案见 [`DECISIONS.md`](DECISIONS.md)，门禁执行细则见 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)。专题文档不得另立与本文件冲突的数字或边界；确需修订硬门时必须先改本文件、同步核对 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 并在 [`DECISIONS.md`](DECISIONS.md) 记录推翻依据。

## 0. 引用基线与证据分层约定

- **typora 锁定基线**：commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，对应 typora `origin/main` PR #284 合入后状态）。本系列文档中所有以 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 均相对 typora 仓根，且已在只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`（HEAD = `c8b2f04`）逐行打开核对。基线入库内核 `layout-kernel/dist/layout_kernel.wasm` 为 733,959 字节，SHA-256 = `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`【代码实证】。
- **游戏代码引用**：写作 `games/<id>/...:行号`，只读核对于主检出当前 submodule 提交（`clash-royale` `e75e363`、`boxhead` `069f3d2`、`brick-breaker` `9ca408f`、`sheep-sheep` `df3e7e0`）【代码实证】；M0a/M2 运行前须回读实际 `git rev-parse HEAD` 并在报告中记录。
- **报告类引用**：`.team/work/...`、`docs/ARCHITECTURE-AND-VISION.md`、`HANDOVER-2026-12-24/...` 均指 `lowpoly-game` 根仓只读参考材料，只作离线证据引用，绝不作为 audit 运行期依赖、不打进运行包、不随 `Fzcpp/audit` 外发内部未公开材料。
- **判定集计数口径**：基线 `c8b2f04` 的 `conformance/cases.json` 实测 `cases.length = 208`、`next = 221`（最大编号 220）【代码实证】；线上 Pages 与 `switch-lab` 看板仍停在用户上次点名发布的 `T_rel = 03776d2`（199 例），属有意未同步（根仓 `docs/ARCHITECTURE-AND-VISION.md:292`、HANDOVER `05` §3）。根仓 `AGENTS.md` 的 `136/136` 与子仓 `typora/docs/` 文首残留的 `136/192/198` 均为过期数字，禁止再当现行口径抄写；历史防回潮叙述中引用历史实测计数（如某 PR 当时 192/192）时必须写明当时 commit，不得冒充当前门分母。

证据标签统一只有三类，所有关键论断必须归入其一：

| 标签 | 含义 | 使用约束 |
|---|---|---|
| 【代码实证】 | 在锁定基线/游戏源码/清单中逐行核实的事实，或正式报告原文给出且已从原始 JSON 复算一致的读数 | 注明文件:行号或报告路径；若仅证明静态机制而未跑浏览器，附注「未做浏览器动态复现」 |
| 【估算/推断】 | 由实测占比、采样折算或结构模型推算的覆盖估算、预期收益、成本上限 | 必须写清推算依据与不确定来源，严禁当作已测成绩汇报 |
| 【未证实待验】 | 尚未在干净持锁浏览器窗、微信模拟器或真机上验证的机制行为与目标可达性 | 必须指明验证里程碑（M0a/M0b/M1/M2/M3）与验证入口 |

### 0.1 当前阶段坐标（最新核对：2026-12-29；下方保留 2026-12-25 历史快照）

**2026-12-30 最新坐标（ADR-032，as-of base `e6e223f7046bbb7ac16d58c109e559e8bb75ff78`，M216 文档同步）**：`820de50b..e6e223f7` 共 31 个 merge 合入（M180–M211 + M209/M210 + M217，逐项见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1j）：`audit-arena` 四槽齐全（M180 Font 槽）、`__airMathLengths` 隐藏通道已替换（M181）、style kernel 发非规范 UST1 v1 payload（M182）、Web boot/assembly 默认统一核心（M183）、BoxExtras Wave B（M184）、wx 单 core 打包/加载（M186）、JS `CoreArenaLayout`/`SharedArena` 等 JS 侧模块删除（M190/M191/M193）、布局字体 text-run authority（M192）、v1 核心重编（M195）、browser-adapter/sample-runner/demo 默认统一核心（M197/M198）、style kernel 伪元素（M200）、`audit-hit-kernel`/`audit-svg-kernel`/`audit-anim-kernel` 三个新 crate（M201–M203）、ABI v2 双 profile 工具（M204）与 layout/render abi-v2 扩面（M205/M206/M210）、UST1 gridTracks 扩展字段（M207）、wx 删 legacy ttf 与 CSS 文本编译回退（M208）、layout 零拷贝 arena 借用输入（M209）、核心 ABI v2 链接并产出 `dist-v2`（M211）。当前产物（`e6e223f7` 实测）：v1 统一核心 `crates/audit-core/dist/audit_core.wasm` **1,585,210 B / 112 exports / 0 imports / ABI 1 / caps `0x7e`**（sha256 `4a937cbc…c7a7`）+ `.br` **433,649 B**（`5cc15a7c…8fe4`）；ABI v2 `crates/audit-core/dist-v2/audit_core.wasm` **2,147,427 B / 157 exports / 0 imports / ABI 2 / caps `0xffe`**（`6d25d078…53fc`）+ `.br` **544,724 B**（`499e16ab…031b`），`abi-v2` Cargo feature 默认 off、v1 不变；`crates/` **11 个 crate**（新增 hit/svg/anim）；独立 dist：布局 898,501 B / 37、样式 621,429 B / 18、渲染计划 124,754 B / 46、字体 192,752 B / 18、`audit-ust1` 217,608 B / 14（仅 parity harness）、hit 62,473 B / 14、svg 272,233 B / 12、anim 438,173 B / 15，均 0 imports。在途：M212–M215、M220、M223–M229（style/font 零拷贝、svg/anim/hit 生产适配、tools 单 core 退役、wx legacy 二 wasm 退役、UST1 gridTracks 消费方、core 重编、Web 预烘焙默认 fail-closed、layout UST1 消费方；M217 pr-gate crate 映射已合入 `e6e223f7`；M218/M219/M221/M222 survey 已 merged）；路线图与 backlog 见 `docs/09` §0.1j/§0.1i。**硬门数值（§3/§4/§5）与诚实红线不因政策放宽，M1/M2 正式 `windowValid=true` 硬门仍未通过（迁移期延后执行，不冒称）**；稳定化阶段恢复全部质量门。

**2026-12-30 工作政策与当前坐标（ADR-032，as-of base `820de50b17d736df2b19cac7190bea61f356b865`，M185；上一轮快照保留）**：用户 2026-12-30 指令确立**激进终态策略（架构优先）**：终态迁移期允许回归（如实登记 backlog，不阻塞）；逐任务定向测试与全量 `npm test` 延后到稳定化阶段；wall-clock/性能/计时阈值类测试（timer ceilings、microbenchmark 等）不修、不重跑、不阻塞；评审只阻塞**架构偏离 / 数据完整性 / 内存安全 / ABI 契约**四类；波次制每波最多 **32 个并行 worker**、每波收尾由 Tower/Chief 统一 **commit+push**；模型策略 **UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉**。**硬门数值（§3/§4/§5）与诚实口径红线不因政策放宽**，稳定化阶段恢复全部质量门。截至 `820de50b`：UST1 codecs + 跨语言 parity、StyleRecord rev1 全链、FAF1 v2 默认链、`audit-arena` 单例与 layout/style/render 输入 staging、BoxExtras Wave A 已合入；M180–M184 在途；剩余过渡形态路线图与延后测试/已知回归 backlog 见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1h/§0.1i。


**最新坐标（2026-12-29，`Fzcpp/audit` `main` 核对）**：项目处于**无妥协 AIR1 重建的过渡期中段**（终态蓝图见 [`docs/ARCHITECTURE-NO-COMPROMISE.md`](ARCHITECTURE-NO-COMPROMISE.md)，不再处于早期 `mountIR` 原型或「MS1 方案 A 停机等待」阶段——ADR-023 已取代方案 A 停机条款；2026-12-29 用户为完成仓库拓扑统一与路线讨论**临时要求暂停新后台 Agent 并停止 40 分钟巡检 cron**，属会话级暂停而非终止长期方向）。

- **终态双端同核心（ADR-028 固化）**：最终交付与正式验收目标平台是**微信小游戏分包合集**（ADR-025，普通分包；非小程序 `miniprogram`），终态性能以微信 L4 真机为准、由用户主导验收；**浏览器同时是终态一等宿主与日常开发/像素/性能主工作流**（ADR-026/ADR-028），两端跑同一引擎核心、同一 Rust 布局 wasm（ABI v2）、同一 `VirtualDocument`、同一 `StyleRecord v2` 与同一 WebGL2 pass 图，**浏览器端也不用浏览器 DOM 排版显示**（像素画进 `<canvas>` WebGL2）。
- **过渡期现实（2026-12-29 订正，以 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0/§0.7 与蓝图顶部状态栏为准）**：`doc-sync` 已删、单树已成；微信 `wx-entry`/打包已切到 `createWxAirBoot` 单栈；**布局运行链已切 Rust ABI v2**（#268 硬切 `rust-layout.mjs`、#270 删 v1 导出；wasm `Fzcpp/audit main` wave3 坐标 790,805 B / 37 exports（#273 后），本 Tower 基线 `027769bb` 坐标布局 **827,203 B / 37 exports**（M39 后）、FontShaper **180,252 B / 18 exports**（M20 后），另有 style kernel **400,394 B / 18 exports**（M15 合入、第四 crate）与 render-plan **65,108 B / 32 exports**（M17），均为 0 imports，详见 `09` §0.7.1），`js-layout.mjs` 已随 Phase E 清扫（#274）物理删除，`present-split`、离屏隔离 `canvas-backend` 与三模式机已随统一 pass 图（#264）删除；**样式消费者切换**：发射已落盘（#260/#269 + Tower M6 可表示性补齐已合入），Tower 基线 `027769bb` 已合入布局 v2 消费（M1 `eb8f0c81`）与 render-plan v2 消费（M12 `a7c55eaf`），但 `Fzcpp/audit main` 口径 v1 消费者仍未切、`STYLE_STRIDE_U32=80` 的 v1 槽 + `BoxExtras` + side getter 仍保留待 main 消费面归零后删除；wx 预烘焙/FontAsset 已默认（#282/#288），Web 预烘焙默认在 Tower 基线已合入（M5 `15c0d615`；main 口径 R-5 仍未做）、T-1/T-2 未做。当前 Tower 波次（M1–M65，as-of `027769bb`，M61 同步）状态、M8/M9 survey 结论与 flippy-knife 证据口径见 `09` §0.7。
- **仓库拓扑（ADR-027 及 2026-12-29 用户修订）**：日常开发与 PR 全部直接走 GitHub `Fzcpp/audit` 仓 `main`；**本机唯一 `audit` 工作区为外层标准 submodule `D:\Projects2027\lowpoly-game\audit`**（在其内切短命分支开发并 `git push origin <分支>` 到 `Fzcpp/audit` 开 PR，不在 `D:\Projects2027` 顶层保留任何其他 `audit*` 目录）。`Fzcpp/audit` 源码已同步至 PR #255（squash merge `d1e0d71`）及后续合入。外层 `lowpoly-game` 中 `audit` 为 gitlink（`160000`），仅在发布节点 checkout 到已推送提交后 bump。
- **性能与硬门诚实口径（不放宽）**：§3 H1–H8 与 §4 全部硬门数值（含 ≤20ms 挂载、`inkMassMax=0.15`、盒 ≤0.5px 等）**继续有效不放宽**；M1/M2 正式 `windowValid=true` 性能硬门**仍未通过**。当前 AIR1 引擎 vs 原版 DOM 的同环境正式 A/B 计时**未产出**：近期浏览器采集报告均为 `windowValid=false, perfClaim=false`，采集工具强制 SwiftShader 软光栅且 `browser-boot.mjs` 未记录 `frameMs`；正式日常性能窗按 ADR-026 回**本机硬件 GPU `windowValid=true`**（微信校准按用户安排后移）。下表为 **2026-12-25 `142a554` 历史快照**（保留留档不回改；其中方案 A 停机、26 目录与 mountIR 旧主线描述均已过时，以 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) 顶部 §0 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) 顶部 §0 为准）：

**当前坐标：MS1 里程碑停点收口阶段（用户拍板方案 A：现有任务合并 + MS1 六道验收闸 + 文档 ADR 同步后全部开发 Agent 停下等用户审核）。截至现核对基点 `tower-base-20261224 = 142a554`（早期 M74 快照基点为 `58613f0`），`src/` 26 个模块目录、`tools/` 17 个工具目录（含 M73 `ms1`）已合入；自有 Rust 字体度量 crate `crates/audit-font-shaper`（M72）与自有 Rust 布局内核 crate `crates/audit-layout-kernel`（M71，merge `142a554`）均已合入主干；M73（merge `7cc4dcb`）、M74（merge `69c267d`）、M75（merge `61554b2`）均已合入，MS1 六道闸正式报告已生成于 `reports/ms1/`。按 ADR-022，`Fzcpp/audit` 与 `Fzcpp/audit-lab` 已转为 GitHub 公开开源仓（public）。硬门诚实口径：M0a 静态门与 M0b-a 原版 DOM 采样完成；M0b-b 干净窗基线（M34）两次正式窗均 `windowValid=false`；M1 像素子项在 M47 无文本合成夹具上 `irAlignedTemplate` 双口径通过，但 M1 整体硬门、M2、M3 均未在正式 `windowValid=true` 窗验收达标，六道闸脚本 pass 不等于 M1/M2 硬门全过。** 详细模块清单、MS1 六道闸定义与下一阶段候选方向以 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) 为准，逐项原始数字与边界见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)。

| 维度 | 已落盘事实（截至现核对基点 `142a554`） | 证据边界 / 尚未完成项 |
|---|---|---|
| 仓库与工程形态（ADR-022 修订） | `audit` 与看板仓均为 **GitHub 公开开源仓**：`Fzcpp/audit`（**public**，`main`，PolyForm Noncommercial 1.0.0，`LICENSE` 正文与主仓 `lowpoly-game` `LICENSE` 完全一致；`package.json` `private: true` 仅防误发 npm）与 `Fzcpp/audit-lab`（**public**，`main`）。本地 `audit/` 内层独立 `.git` 指向 `Fzcpp/audit`；外层 Tower 分支 `tower-base-20261224` 以普通文件（mode `100644`）跟踪 `audit/**` 与 `audit-lab/**`。`audit` 引擎本体仍不进根仓 `main`、不挂 `audit` gitlink（H8）；`audit-lab` 经用户明确点名以 **`games/audit-lab` 子模块**接入 `lowpoly-game` 总站 `main`（ADR-022 授权的根仓变更） | 外层 Tower 基线合入不等于已推到 `Fzcpp/audit`/`Fzcpp/audit-lab` 远端；镜像推送与根仓 `games/audit-lab` gitlink 发布由 Chief 统一执行（ADR-001/016/022；远端查询统一走带 token 的 API 防凭据弹窗） |
| M0a 静态源码扫描（M15+M32） | 4 款游戏共 **47** 个生产 `innerHTML` 赋值点 = **21** 空串清空 + **25** 可静态还原 + **1** 非字面量；提取 **45** 个源码模板片段（含 **14** 个循环子模板）。合并池最保守循环下界=1 权重 Top-10/Top-20/Top-50 覆盖为 **58.82% / 76.47% / 100%**【估算】；统一门 4/4 与合并池 `continue-component-ir` | Top-50=100% 含组数 ≤50 机械饱和效应；静态权重为【估算】非运行时节点实测 |
| M0b-a 原版 Chrome DOM 采样（M19） | 原版游戏构建、Chrome `159.0.8154.113`、390×844 DPR=1 硬件 GPU 下 clash **18/18**、boxhead **15/15** 步骤 PASS（boxhead 2 条 console error 均为 favicon 404）。可解析元素节点权重 `componentMatched` clash **98.74%**（1877/1901，写入占全部 89.84% = 327/364）、boxhead **100%**（160/160，占总写入 54/134 = 40.30%），`unmatched=0` | 功能 DOM 采样而非计时 benchmark：未测 `frameMs`/FPS/`wallToSettled`，不含 `windowValid=true`；L1/L2/L3 归类为【估算】，`innerHTML` `changed` 为「与上次写入串比较」 |
| Rust 自有化（ADR-021：M71 + M72） | 用户拍板「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」。M72 `crates/audit-font-shaper`（wasm **105,858 B**，0 import）+ `src/font-shaper-rs/` 已合入（`cargo test` 7/7、Node wasm 测试 7/7 复跑全过）；M71 `crates/audit-layout-kernel`（移植 `c8b2f04` `layout/` 核心保留 PolyForm 注释、不编译 `v2.rs`、持久共享缓冲 + `style_id` 样式池 + stride 12 f32 SoA 输出 + `audit_session_free`）**已合入主干 merge `142a554`**（分支最终提交 `25fd181`），wasm **677,514 B**（SHA-256 `f43bf2e2…7c6`，< 基线 733,959 B），主干 `cargo test --offline` **45 passed / 0 failed**、无外部变量 `test/kernel/*.test.mjs` **24 pass / 0 fail / 0 skip** | M71 已合入主干（早期 `58613f0` 时点未落盘的记录已过期）；`audit-font-shaper` 仅做直接双字形 GPOS `kern`/`kern` 表定位（非完整复杂 shaping）；两者尚未接入浏览器 `mountIR` 做正式 `windowValid=true` 验收 |
| IR、运行时、DOM 桥与工具层（26 个 `src/` 目录） | `src/` 下 IR/loader/validator/runtime/lk2/lk2-pool/layout-l2/layout-scheduler/field-mapper/text-l1/text-pack/font-shaper-rs/reconcile/reconcile-ir/**dom-bridge（M36 已合入）**/event-geometry/scroll-controller/render-plan/scene-assembler/gpu-uploader/perf-gate/fallback-policy/contracts/transition/viewport-env/template-matcher 共 **26** 个目录全部合入，全部 `.mjs` 经扫描 **0 个 `node:` 导入**【代码实证】 | 模块单测覆盖各自契约，但跨模块纯 Node 组装数据流已由 **M73**（merge `7cc4dcb`，闸 3 `pass`）验证并生成正式六道闸报告；浏览器内真实 `mountIR` + 自有内核端到端正式窗仍未做；早期「M36/M28/M26 未合入」口径已过期 |
| M33 / M47 / M57 / M50 / M35 / M34 实测摘要 | **M33**：8 组基线差异全部获动态证据，Chrome 原生页内 93/93，typora 页内 confirmed **52**（12/0/6/13/15/5/1/0），外部同口径 confirmed **31**（另 2 条 `diagnosticsOnly`）；**M47**：`irAlignedTemplate` 双 DPR 官方 `vsChrome` `paint=0/blob=0/maxBoxDelta=0` 且 `irVsOld` `delta>4=0/maxDelta=0/diffPixels=0`、draw=6 不变；**M57**：官方缓存回放 **164/164** 一致、远端负例 **15/15** 拒绝（并发现基线 `conformance-typora` 传 runtime 表致 `ink` 恒 0）；**M50**：25,000 随机序列（136,480 次应用）0 失配、60/60 状态反向自检通过（R2 评审另做 200 万序列压测全等） | 全部细节与适用边界见 `11` §6～§13：M47 为无文本合成夹具（`ink`/`inkMass` 未测）且 `irOriginal` DPR2 `irVsOld` `delta>4=24331` 未达标；M35 `mountIR` 原型（已合入）在非独占参考窗 `syncMs` DPR1 中位 23.7ms（波动 17.4–24.1ms）且不接布局 wasm 内核、未做 Chrome 像素 golden 对拍；**M34 已合入并跑完两次正式窗但均 `windowValid=false`**（postWindow 探针漂移 >25%），参考中位数不作基线 |
| 里程碑硬门整体结论 | 硬门数字（§4 与 §3 H4）保持冻结不放宽 | **M0b 干净窗基线未达成；M1 整体硬门未达标；M2 未开始真游戏 opt-in；M3 未开始。** MS1 六道闸正式报告已生成于 `reports/ms1/MS1-AUDIT-REPORT.md`（闸 1/2/3/6 `pass`、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`，非 M1/M2 硬门通过） |

- **P6 统一核心增补（历史快照 as-of base `820de50b`，M185；最新 as-of `e6e223f7` 见 §0.1 顶部最新坐标）**：统一核心已由 M115 真链接、经 M156/M173/M179 重编为 **1,523,719 B / 112 exports / 0 imports / 单 `memory`**（sha256 `c326576b…c843`）＋ `.br` **418,773 B**（`afd42745…4fcf`，M173 首落、M179 刷新）；四独立产物同步在树（布局 898,054 B / 37、样式 554,018 B / 18、渲染 124,728 B / 46、字体 188,478 B / 18，均 0 imports；另 `audit-ust1` 215,871 B / 14 仅 parity harness，`audit-font-metrics`/`audit-arena` 为 rlib 无 dist）。**已合入**：UST1 codecs+跨语言 parity（M134/M135/M168）、StyleRecord rev1 全链（M136/M141/M142/M151/M157/M167/M174/M178）、FAF1 v2 默认链（M139/M140/M158/M159/M160/M166/M171）、`audit-arena` 单例与 layout/style/render 输入 staging（M138/M146/M169/M170/M175/M176/M177/M179）、BoxExtras Wave A（M172）；**在途**：M180 字体 Font 槽、M181 `__airMathLengths` 替换（completed）、M182 style kernel 发 UST1、M183 Web boot 默认统一核心、M184 BoxExtras Wave B。运行时默认仍以 JS resolver + Rust layout + JS render-plan 为主（统一核心默认由 M183 在途）；**工作政策为 ADR-032 架构优先激进终态策略**（迁移期允许回归、逐任务测试与计时类测试延后到稳定化、评审只阻塞架构/数据完整性/内存安全/ABI 契约、波次最多 32 并行、每波 commit+push），详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1g–§0.1i 与 [`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md) §10。**M1/M2 正式 `windowValid=true` 硬门仍未通过（迁移期延后执行，不冒称）**；逐项合入 SHA、体积表与在途清单见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1g 与 [`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md)。下方 §0.1 历史快照与 §2.1 M71/M72 时点数字保留不回改。

另注：腾讯云 Linux 执行机（SSH 别名 `audit-tencent`，Ubuntu 24.04、Node v22.14.0、Playwright 1.55.0 / Chromium 140）可用于远端纯 Node 测试与单实例 Chromium 交叉验证（不占本机 `.team/slots`，远端同样须用 `/usr/local/bin/audit-with-browser-lock` 串行一次只开 1 个 Chromium）。环境操作细则见 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)。

## 1. 愿景与定位

audit 是面向低多边形游戏厅 **9 款 Web 游戏**的下一代适配引擎：`boxhead`、`metro-dash`、`fruit-ninja`、`brick-breaker`、`crossy-road`、`clash-royale`、`flippy-knife`、`sheep-sheep`、`random-dice`（`switch-lab` 是第 10 个仓库的判定集看板工具页，不计入 9 款游戏，但它自身接入边界同样不可越界）。引擎由三要素组成：

1. **离线组件 UI 预编译 IR**：在开发期/打包前由 Compiler/Harvester 分析游戏 DOM/CSS/模板创建点，生成纯数据二进制 IR；编译器、选择器分析器与开发期依赖**零进运行包**。运行期只装载只读 IR 数据并填充实例槽位。
2. **保留态实例批渲染**：界面节点以 SoA 实例槽常驻内存，配固定实例槽 VB 与顺序 IB 表达绘制序；变更只通过 `LAYOUT` / `GEOM` / `FIELD` 三通道脏队列打补丁到受影响槽位，渲染按参数化矢量批 A、跨 item 纹理/字形批 B、`clipSetId` 硬件裁剪与三个离屏 pass 岛合并提交 GL。
3. **DOM 兼容桥 + 三级回退**：不改游戏源码，游戏继续写 `innerHTML`、`createElement`、`classList`、`dataset`、`style`、`addEventListener`；桥按需提供**懒实例化的真 `UINode`**（保持身份、`instanceof`、闭包监听与 `dataset`），未命中 IR 覆盖或超预算的局部按 L1 → L2 → L3 状态机回退并带熔断。

等价基准只有一个是终极裁判：**原版 Chrome 运行同一份游戏源码、执行同一交互流程的真实结果**（几何、像素、DOM 行为、事件与回读）【硬边界】。typora 兼容层（shim）的现有行为只是参考实现与可复用底座，不是等价 Oracle（见 [`DECISIONS.md`](DECISIONS.md) ADR-011）。

### 1.0 终态架构愿景：重 Rust 轻 JS（ADR-030，用户 2026-12-29 明确）

终态审计引擎坚持**重 Rust 轻 JS**：凡是不依赖宿主 API 的**计算与状态内核**（样式解析/级联、选择器匹配、`StyleRecord v2` 发射、布局、文本 shaping/度量、render-plan/打包/diff、几何/裁剪/SVG 序列化、批处理实例数据准备、图集/资源规划等）最终都应收敛到 Rust→WebAssembly（持久线性内存 + 零拷贝 ABI，引擎可预热），形成「持久 Rust 引擎核心 + 极薄 JS 宿主壳」。

- **JS 只保留不可回避的宿主薄壳**：WebGL2 `gl.*` 调用与 GLSL 编译、canvas 文字栅格化（`measureText`/`fillText`）、`wx.*`/DOM/事件/网络/FS 桥，以及游戏脚本直接可见的最小 `VirtualDocument` 兼容对象层；不得在 JS 层新增或保留与 Rust 核心重复的引擎计算逻辑。
- **新增模块取向**：新计算能力默认用 Rust crate → wasm 实现（`.wasm.br` 原生解压优先），JS 侧只做薄适配；按真实浏览器分段 profiling 与 parity/像素/性能门分阶段迁移，不做一次性全量重写。
- **不承诺 wasm 一定更小**：Rust wasm 与 minified JS 各有标准库归属与压缩特性差异，体积/性能/冷启动必须按「wasm.br + JS 胶水 vs minified JS + br」实测对比决定；本条是架构与性能的收敛方向，不是拍脑袋的字节承诺。

### 1.1 为什么现有 typora 打补丁路线触顶

typora 现架构是「即时 DOM shim → 每轮级联与请求准备 → wasm 布局 → 每帧 `collect` 重建绘制项 → 按引用 `runCache` 离屏段缓存合成」。截至 `c8b2f04`，主线默认开启优化收敛为 **B5c + FSM-1 + SCROLL-PAINT-1**（均经 `windowValid=true` A/B 验证；RSCALE-1 固定默认 2x/220 万像素预算），而大量后续补丁路线被正式干净窗 A/B 证伪（详见 §6 与 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)）。触顶不是某个函数写得不够快，而是四个结构性天花板：

| 天花板 | 互斥账本位置（§5.1） | 代码级根因【代码实证】 | 已证伪的补丁路线【代码实证（报告实测）】 |
|---|---|---|---|
| CSS 级联与请求准备 `prepMs` 税 | `Lp = layoutMs - kernelMs` 冷卡组 47.9ms / 稳卡组 39.65ms（`Lp` 含 `prepMs` 与 scope/apply 壳层） | `layoutStyleOf` → `baseLayoutStyleOf` → `resolveComputedStyle`（`compat/src/ui/tree.js:2835-2837,2906-2907,3604`）每次全量重建 `{ ...INITIAL_STYLE }` 并匹配规则，末尾才比值复用引用（`:3774-3783`）；`innerHTML` 重建产生新节点/新对象使按引用 WeakMap 必 miss；`metaOf` 在 WeakMap miss 后先跑 `prepareStyle`/`computeSig`/`styleCompactKeyOf` 再拼 `contentKey` 查内容缓存（`src/layout/text-batch.js:74-110`，先算后查在 `:80-94`）；FSM-1 命中前仍 `JSON.stringify` 19 元数组（`src/text/font-signature.js:754-779`） | CCC v3 冷命中率仅 15.33%/16.99%、冷切回退 +11.22%；CSM-1 冷卡组 `prepMs` 省 7.8ms 但 `collectMs` 暴涨 14.6ms；P-ENTRY 短键优化 `prepMs` 42.6→43.0ms 零收益（`csm1-ab-report-e164cb3.md`、`pentry-ab-report-7bee893.md`） |
| 逐帧 `collect` 重建绘制项 | `C = collectMs` 16.4 / 7.4 / 12.65 / 3.85 ms | `boot.js` 每帧调用 `scene.paint`（`src/page/boot.js:2015`），内部按脏源收集 item 并做 `cssStyleOf`、单位换算、字形计划与样式规范化（`.team/work/perf/prep-collect-profile-690371c.md` §2：冷 `cssStyleOf` 桶占 19.7%，`resolveViewportUnits` 14.9%）；每次新建 item 对象又反过来破坏段缓存引用命中 | R-COL-1 仅透传父样式与局部削减 `collectMs` 16.3→16.1ms 无正收益（PR #232 关闭）；#279 偏移缓存在 touch 轨迹 `collectMs` 比升至 1.13（3.03→3.50ms，js 轨迹为 1.03，3.19→3.26ms，见 `ab-scroll-offset-cache.md:30-31,176-180`） |
| FBO 段缓存整段重光栅与失效耦合 | `D = paintMs - collectMs` 22.8 / 11.0 / 8.95 / 4.8 ms | `runCache` 以 `segment.items[0]` 为键并逐项 `it === segment.items[index]` 引用比对（`src/page/scene.js:4514-4519`），全量重收必换引用即整段 miss；`drawItem` 每项先 `renderer.setClip(item.clipChain)`（`scene.js:4083`），而 `setClip` B5c 快路径要求 `lastClips === clips` 同引用（`src/gl/renderer.js:4468`），url/纹理背景每次新建 `setClip` 数组（`src/gl/renderer.js:4614-4618`）；boxShadow margin 正则抓 `rgba` 全部数字（`src/page/scene.js:4134-4136`）把 `deck-head`（内容 354×168）撑到 390×844=329,160px（1.31MB）离屏纹理，单次 build 冷 36.78ms 且冷切画两遍（`.team/work/perf/draw-buildrun-collect-profile-d360c19.md:12,35,52`，其中 `drawItems` 占 `buildRun` 99.5%） | B5a 段身份稳定签名四块全负（`b5a-ab-report-e164cb3.md`）；R-IMG-1 局部失效净收益在噪声内；#279 滚动偏移 FBO 缓存在 js 粗跳轨迹层构建约 196 vs 102、`drawMs` 慢 21%，裁决默认 OFF（`ab-scroll-offset-cache.md`） |
| 内核外固定税与同步 DOM 重建 | `K` 中纯 `wasmMs` 5.2 / 2.7 / 4.45 / 1.35 ms；帧外 `syncMs` 10.9 / 9.3 / 6.0 / 5.7 ms | `wasmMs` 计时窗含 `api.alloc` 与 JS→wasm `set` 拷贝（`src/layout/wasm-kernel.js:4931-4940`），且 Rust `kernel_step` 用 `Vec::from_raw_parts` 接管释放输入（`layout-kernel/src/lib.rs:43`）；绘制专用字段 `opacity`/`visibility`/`zIndex` 也进 LK2 字段表与 `UpsertStyle`（`wasm-kernel.js:48`、`layout-kernel/src/v2.rs:1958-1965`）；`openDeck()` 一次调用连续执行两次 `renderDeck()`（`games/clash-royale/src/main.ts:242-245` 与 `:229-230`） | HFLUSH-1 把 hover flush 推迟到 rAF，`layoutMs`/`prepMs` 总量不动、峰值配对比 1.00（`hflush1-ab-report-eb90fb9.md`）；B4 骨架克隆走 `UINode` setter 加速比 0.82–1.0×，实测否决关闭（`docs/ARCHITECTURE-AND-VISION.md:91`） |

结论【估算/推断，依据上表互斥账本】：峰值帧里纯 wasm 求解只占 5.2ms（冷卡组），真正的主池是 `Lp`（47.9ms，其中 `prepMs` 中位 42.6ms，见 `phase1-ab-analysis.json` `peakTrace.prepMs`）与 `C + D`（39.2ms）以及帧外 `syncMs`（10.9ms）。audit 的结构路线是：**离线把可静态证明的样式/级联/伪元素/绘制参数编译成 IR 字段与槽位映射，消灭运行期逐节点级联与 `metaOf` 拼键；以保留态实例存储消灭逐帧 `collect` 新建 item；以参数化矢量实例批消灭通用 FBO 段缓存整段重光栅；以 DOM 桥保身份 reconcile 与懒实例化削减 `syncMs` 而不改变游戏源码**。

## 2. 与 typora 的关系：Rust 求解核心自有化移植 + 锁定基线只读对拍（ADR-021）

### 2.1 复用什么、不复用什么（含 ADR-021 对早期 ADR-002 的正式修订）

> **ADR-021 决策变更（用户于 MS1 阶段明确拍板）**：用户明确指示「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」。因此早期 ADR-002 中「不把 Rust 源码移植进 audit / 运行与编译仅通过外部 adapter 引用外部 `layout_kernel.wasm`」的约定**已被 ADR-021 取代**；ADR-002 中继续有效的只有：外部基线仓库 `typora-wt-audit` **只读不改**、对拍 oracle 锚定 `c8b2f04` 与外部 wasm sha256 `28cc01e7…c526`（`typora-baseline.json` 继续锁定用于交叉对拍）、以及外部目录四级路径解析与标记校验契约（供游戏源码扫描、Playwright 只读解析与 oracle 对拍测试使用）。「不 fork 死代码」现在精确指：**不整仓复制 `tree.js`/`scene.js`/`v2.rs`/warm 死代码包袱做不可追踪分叉，而是只把已验证的纯 Rust 布局求解核心 `layout/` 移植进 audit 自有 crate，外壳 ABI 按 audit 理念重写**。

audit 不是 typora 的 git 分支，不挂 submodule、不改 `.gitmodules`。运行期布局内核与字体度量归 audit 自有 crate；外部 `typora-wt-audit`（`c8b2f04`）降级为**算法逐盒对拍与像素/行为对照的只读参照物（oracle）**，audit 自包含运行与基础自包含测试**不再强依赖外部 typora 仓库路径**。

| 类别 | 复用方式（ADR-021 现行口径） | 基线锚点（基线 c8b2f04）【代码实证】 | 约束 |
|---|---|---|---|
| Rust 布局内核（自有 crate） | 运行期 L2 布局使用 audit 自有 crate `audit/crates/audit-layout-kernel`（M71，已合入主干 merge `142a554`）编译出的 `dist/audit_layout_kernel.wasm`（**677,514 B**，sha256 `f43bf2e2…7c6`）与 browser-safe 绑定 `kernel/session.mjs`（`createAuditKernelSession`）：持久共享输入缓冲 + `ensure_capacity` 最新 `memory.buffer` 视图（零 `alloc` 拷贝）、`style_id` 整数直查样式池（增量不重传样式）、`audit_step` 盒结果直写共享 `Float32Array` SoA（stride 12，零 LKO2 解码与 per-box 对象）、`audit_session_free` 显式释放会话。算法层从 `c8b2f04` 移植 `layout/`、`style.rs`、`input.rs`、`v2_template.rs`，**不编译 `v2.rs`** | 移植自 `layout-kernel/src/layout/`、`layout-kernel/src/style.rs`、`input.rs`；基线旧 ABI 对照 `lib.rs:32-53` | **每个移植文件保留** `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)` 注释；**不手改算法语义凑像素**（仅允许最小依赖改线如 `WASM_BODY9_FAST` 常量改指）；**`target/` 永不入库、字体二进制永不入库**，每次改 Rust 源码必须重编并提交 `dist/*.wasm`；纯绘制字段 `opacity`/`visibility`/`zIndex` 不进布局样式 Upsert |
| 外部基线 `layout_kernel.wasm`（只读 oracle） | **仅作测试与验收对照的只读参照物**：M71/M73 测试用 `src/lk2/session.mjs` 加载基线 `layout-kernel/dist/layout_kernel.wasm`（733,959 B，sha256 `28cc01e7…c526`）与自有内核逐盒/增量对拍；或作 L3/旧管线参照臂 | `layout-kernel/src/lib.rs:32-53`、`layout-kernel/src/v2.rs`（基线 LK2/LKO2 线格式）、`src/layout/wasm-kernel.js:3558-3568` | 外部基线仓库只读零写入；`typora-baseline.json` 锁定 commit 与 sha256 用于**交叉对拍校验**而非自有内核运行绑定；若运行时仍需兼容基线 LK2 会话（如未迁移桥接段），会话与 `tree_key` 隔离规则见 ADR-010 后续修订注记 |
| 字体度量整形（自有 crate） | `audit/crates/audit-font-shaper`（M72 已合入）编译出的 `dist/audit_font_shaper.wasm`（**105,858 B**）+ `src/font-shaper-rs/index.mjs`（`loadFontShaper`）：`ttf-parser` 直接读字体二进制产出精确 advance、GPOS `kern`/`kern` 表 kern 与 `buildTextBundleAdvances`（填入 `TextBundle.advances`），对接 `AdvanceCache` 与 `runtime.advanceProvider` | 对照基线 `src/text/measure.js:619-671`（canvas `measureText` 度量源）与 `layout/inline.rs`（`TextBundle.advances` 消费） | 解决跨平台 `measureText` 字体回退不一致与 wx 无完整字体 API 问题；当前仅支持直接双字形 pair 定位（复杂 shaping 显式路由/回退，不静默给错宽）；字体二进制文件绝不提交入库 |
| CSS 选择器与规则结构 | **离线** Compiler 复用基线选择器解析/匹配语义做静态闭包与依赖分析；运行期只对未建模子树（L3）或经桥接的增量失效使用底座选择器 | `compat/src/ui/tree.js:3604-3622`（`resolveComputedStyle` 候选与匹配语义）、`candidateRulesForNode` 入口 `:3615` | L1 热路径禁止每槽调 `resolveComputedStyle`；运行期不重跑 `styleCompactKeyOf` 长串键 |
| 字形位图光栅与图集 | 复用位图字形光栅与图集装载底座，文字槽绑定离线预注册 `fontKeyId` 与布局/绘制同源笔位 | `src/text/glyphs.js:518`（`cellFor`）、`src/text/measure.js:652-665`（canvas `measureText` 度量源） | 字形仅保留位图路径（glyph SDF 已删除，不恢复）；不沿用逐前缀 `slice` 测量；图集缓存键必须含字体代次 |
| WebGL2 GL 原语与圆角/合成着色器语义 | 经 `RenderPrimitiveAdapter` 复用圆角 AA 覆盖、混合与 stencil 状态约定、纹理创建上传与 backdrop 模糊采样边界规则 | `src/gl/renderer.js:17`（圆角/阴影覆盖注释）、`:2418`（`u_uvClamp`）、`:4456`（`setClip` stencil 语义）、`src/page/scene.js:281-299`（`bitmapForCanvas` 上传与 `directShared` 语义） | 不直接调用 `scene.paint` 的逐 item `drawItem` 主循环做 IR 主路径；batch 状态由 audit 自己管理，不与 Three VAO 混用（基线独立 VAO 经验见 `renderer.js:2336-2340`） |

**明确不作为主路径继承的 typora 机制**：逐帧 `collect` 与 item 引用 `runCache`（`src/page/scene.js:4514-4519`）、`styleFor` 的 84 键有损投影（`src/layout/rust-backend.js:70-98`，漏 `wordSpacing`/`fontStretch`）、`metaOf`/`styleCompactKeyOf` 运行期长键拼装（`src/layout/text-batch.js:74-124`、`src/layout/text-registry.js:75`）、`styleSignature` + 非零才跳过的 `UpsertStyle` 空转、加载期 `prewarm`/`warm-manifest`（代码已删）与 Rust warm `TemplateCache`（控制器死接线，见 [`DECISIONS.md`](DECISIONS.md) ADR-012）、已证伪默认 off 实验的设计思路（CCC/CSM-1/B5a/CASC-1 等）。`#279` 的 `__typoraEnableScrollLayerOffsetCache` 在基线代码中仍存在且默认 `false`（`src/page/scene.js:4520`【代码实证】），audit 不继承该路径。

### 2.2 adapter 原则（硬约束）

1. **唯一入口**：运行与编译代码不得跨目录深层 import typora 内部实现文件并散落在各模块里；所有底座调用集中在 `src/adapters/`（目录职责见 [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) §4）。`runtime/` 通过构造参数接收 adapter 接口，本身不 import typora 文件，保证 IR 核心可在纯 Node 下做单测。
2. **底座只读**：运行期与编译期绝不写 `typora-wt-audit` 工作树内任何文件（含 `out/`、`verify-output/`、`layout-kernel/dist/`）。产物、报告、bundle 只能写到 audit 自己的 `out/` 或 `verify-output/`（已 gitignore）。
3. **新鲜构建与哈希核验**：凡复用 typora compat 源码打包，必须用当前锁定源码现打 esbuild bundle 并在每页记录 SHA-256 与标记字符串。基线已有血泪教训：`template-gate.mjs` 只重打 `typora-runtime.js` 不重打 `typora-compat.js`，而 `boot.js` 优先加载 compat bundle，导致改 `tree.js` 级联却测到旧代码的假绿（根仓 `docs/ARCHITECTURE-AND-VISION.md:149`【代码实证（账本记录）】）。同理，typora 自带 `tools/runtime-layout.mjs` 主布局样式走 Chrome 原生 `getComputedStyle` 而非 `tree.js` 级联（同条账本），不得拿它证明 audit 级联等价。
4. **基线升级是显式事件**：日常 typora `main` 前进不自动改变 audit 行为。升级基线必须同时更新 `typora-baseline.json` 的 `commit`/`shortCommit`/`wasm` 哈希/判定集计数、更新 `npm test` 对应断言，并在干净窗重跑像素/行为/性能全套门与 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 对拍，记 ADR。
5. **自有内核 ABI 演进不再等待 typora 上游（ADR-021）**：早期「向 typora 上游提 borrowed 输入导出 PR、等上游合并后再升 `layout_kernel.wasm`」的路线已被 ADR-021 取代——省去每次 `alloc` 拷贝、LKO2 解码与 `SESSIONS` 驻留已通过 audit 自有 crate 的持久共享缓冲 + `audit_session_free` 在仓内直接实现；外部 typora 基线只作为对拍 oracle，不为配合自有 ABI 去修改 `typora-wt-audit`。

## 3. 不可让渡硬边界（优先级高于一切性能数字）

以下任何一条被突破，即便性能数字再漂亮也一律判 FAIL、不得晋级、不得合并：

| 编号 | 硬边界 | 具体要求与核验方式 | 依据 / 反例锚点 |
|---|---|---|---|
| H1 | **`games/*` 源码只读** | 禁止修改任何 `games/<id>/` 下的源文件、样式、HTML、`package.json` 或 `lowpoly.json`；M2 的 opt-in 接入只能通过外置构建期编译/适配产物或经用户明确授权的独立子仓 PR（参照 `lowpoly.json` 流程），audit 仓脚本绝不写 `games/`。游戏侧工作循环（如皇战卡组页背后的 Three.js rAF）引擎不得越权强杀；如需游戏侧配合，属 `games/` 边界，必须单独取得用户授权（HANDOVER `02` §3 根 A） | HANDOVER `02` §3 根 A 明确「引擎不能越权杀掉游戏 JS」「截至封档用户尚未授权」 |
| H2 | **画质不降；DPR 2x / 220 万像素默认策略不因速度妥协** | 禁止下调 `maxRenderScale`（默认 2）与 `maxPixels`（默认 2,200,000）默认值，禁止在测试里用 `dprCap`、`__typoraRenderScaleMax`、`__typoraRenderMaxPixels` 往下压分辨率洗门。默认公式保持 `s = min(2, max(1, dpr))`，仅在像素总量超 220 万时按 `while (s > 1 && w*s*h*s > maxPixels) s *= 0.9` 收缩（`src/page/boot.js:140-156`【代码实证】）。390×844 在 DPR=2 下为 780×1688 = 1,318,080 像素 < 220 万，满 2x 生效；更大视口触顶 220 万预算属基线既有默认行为，必须如实报告实际 renderScale 而非宣称恒定原生 DPR。字形只走位图路径，不恢复字形 SDF。M1 必须 DPR=1 与 DPR=2 双测；headless Chrome 159 下 CDP 改 `deviceScaleFactor` 不自动派发 resize/MQL change（`docs/ARCHITECTURE-AND-VISION.md:150`），测试须显式触发 resize 并回读实际 backing store 尺寸 | `src/page/boot.js:130-156`；`02-性能与质量历史定论防回潮档案.md` §1（RSCALE-1 固定 2x） |
| H3 | **golden 只来自原版 Chrome** | 所有 golden / reference 图与参考盒表只能由官方 Chrome（typora `tools/golden.mjs`、`tools/reference.mjs` 或 audit 等价的纯 Chrome 采集器）在原始游戏/夹具源码上生成；禁止手改像素、禁止用 typora 或 audit 渲染输出重新生成 golden、禁止从别的测试目录拷来路不明的截图充数。每次报告记录 golden 来源命令与文件 sha256 | `docs/ARCHITECTURE-AND-VISION.md:15`；`HANDOVER-2026-12-24/03:161` |
| H4 | **像素与几何容差不放宽，内外两套门不混用** | 对 Chrome 原版对拍：`paintMax=0.005`（paint ≤0.5%）、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`（`tools/conformance-typora.mjs:40-44,176-179`【代码实证】）**一律不放宽**；盒容差执行 audit 更严的 **≤0.5px**（注意：基线 typora 现行 conformance 的 `compareBoxes` 用 `tolerance = 3`、判 `delta > tolerance` 为 mismatch，`conformance-typora.mjs:39,77`【代码实证】，audit 不得拿 3px 旧容差冒充自己的 0.5px 门），文本断行序列与节点结构仍零差异。对 Chrome 的 AA 亚像素残差必须如实报告，不藏进均值。内部增强门 `delta>4=0` / `maxDelta≤2` **仅**用于 IR 新路径与旧管线同引擎两臂停稳对拍，不用于对 Chrome 判等 | `tools/conformance-typora.mjs:39-44,61-88,176-183`；统一口径第 4 条 |
| H5 | **证据分层，严禁冒称高层结论** | 分层权重严格为：纯 Node/mock（最低）< 浏览器内 wx mock（`wx-smoke` 类）< 插件 H5 近似预览 < 微信开发者工具模拟器 < 真机（仅用户或用户授权设备亲验）【铁律】。任何一层不得冒称更高层结论：未做真机实测前，文档、README、PR/汇报一律禁止出现「微信真机流畅」「真机 60fps 已达」等表述；模拟器通过只能写「模拟器层通过，真机待用户亲验」。本机 headless rAF ~50Hz 天花板（native 中位 50fps/p95 20.1ms，`ab-scroll-offset-cache.md:34`）下的 ~49–50fps 是环境上限，不得外推手机真机帧率 | `.team/README.md:95-105`（四层证据与报告格式）；`ab-scroll-offset-cache.md:34`（天花板与外推禁令） |
| H6 | **双口径诚实：峰值帧与总墙钟同报，严禁混用** | 每次性能报告必须同时给出「峰值帧 `frameMs` 中位（及最坏/p95）」与「点击→完整上屏总墙钟（附 `row.t` 观测峰值时刻作辅助口径）」，并标明 `syncMs`、rAF 对齐/观测间隙是否计入。分片/推迟工作把单帧 `frameMs` 做低不等于界面更快可用；用切片后单帧指标冒充界面即时呈现一律判违规（`docs/ARCHITECTURE-AND-VISION.md:103`）。子计时若为包含/嵌套关系（如 `paintMs` 含 `collectMs`、`kernelMs` 含 `wasmMs`）禁止相加冒充总耗时 | `src/page/boot.js:2041-2045`（`layoutMs`/`paintMs`/`frameMs` 计时边界【代码实证】）；`docs/ARCHITECTURE-AND-VISION.md:103` |
| H7 | **许可证 PolyForm Noncommercial 1.0.0 与公开发布纪律（ADR-022 修订私有表述）** | 目标远端仓为 **GitHub 公开开源仓 `Fzcpp/audit`**（`https://github.com/Fzcpp/audit.git`，**public**，`main`；`Fzcpp/audit-lab` 同为 public——按用户拍板由私有转为公开开源，原私有仓定位与「严禁转为公开仓」条款由 **ADR-022** 正式修订）；`package.json` `license` 固定 `PolyForm-Noncommercial-1.0.0`（`audit/LICENSE` 正文与主仓 `lowpoly-game` `LICENSE` 完全一致，`typora-wt-audit/LICENSE:1` 同源【代码实证】），`private: true` **仅用于防 `npm publish` 误发**。严禁用于商业用途/商业交付；**不发公共 npm 包、不为 `audit` 仓单独开启 GitHub Pages**（`audit-lab` 看板经用户点名以 `games/audit-lab` 子模块接入总站 Pages 展示）；公开仓代码的分发与衍生仍受 PolyForm Noncommercial 1.0.0 非商业许可约束。字体默认使用系统字体栈，不捆绑来源或许可不明的中文字体/商业字体（ADR-004）。严禁把 `games/*` 内原作 SWF（如 `games/boxhead/Boxhead_2Play.swf`）、`decompiled/` 反编译输出或研究素材复制进 `audit/` 或推上 GitHub。密码/私钥/token 永不入库；GitHub 凭据只从环境变量 `GITHUB_TOKEN`/`GH_TOKEN` 读取，禁止打印、回显或写入任何文件/日志/提交信息 | `audit/LICENSE` 与主仓 `LICENSE`（sha256 `ffcca388…cc8`）；ADR-022；根仓 `AGENTS.md`「版权边界」「GitHub 凭证与发布」 |
| H8 | **根仓 CI / gitlink / `.team` 零触碰边界（`audit-lab` 子模块例外见 ADR-022）** | audit 引擎代码在 Tower 模式下仅作为本地集成分支 `tower-base-20261224` 的普通目录文件 `audit/**` 跟踪（git mode `100644`/`100755`，**严禁**变成 `160000` gitlink）。绝不把 `audit/` 引擎合进或推到根仓 `main` / `origin/main`（`Fzcpp/lowpoly-game`），也不挂 `audit` gitlink；普通 agent 绝不改根仓 `.gitmodules`、`.gitignore`、`.github/workflows/`、`AGENTS.md`、`docs/`、`scripts/` 或任何 submodule gitlink（含 `games/audit-lab` gitlink，worker 一律不碰）。**唯一经用户授权的根仓接入例外**：`audit-lab` 按用户明确点名以 `games/audit-lab` 子模块登记进根仓 `main`（ADR-022 修订 H8 对 `audit-lab` 的适用口径，更新 M74 时未接入的约定），由 Chief 在根仓独立发布分支维护 `.gitmodules` 与 `games/audit-lab` gitlink、确认子模块提交已推送远端后合入/push `main` 并等 `Deploy game hub` CI（`.github/workflows/deploy.yml:3-6` 只在 push `main` 或手动触发【代码实证】）。Tower `tower-base` 分支上的 `audit-lab/**` 仍保持普通文件跟踪。不碰 `.team/chrome.lock` 与 `.team/slots/` 的文件内容（写文档阶段零锁零槽；后续浏览器门严格按 §3.1 纪律申请与改名释放） | 统一口径第 1 条；`.github/workflows/deploy.yml:3-6`；`DECISIONS.md` ADR-001/003/022 |

### 3.1 Chrome 锁与并发槽边界（为后续执行 agent 预立铁律）

- **文档编写任务期（纯文档会话纪律）**：纯文档编写/刷新会话禁止启动 Chrome、Playwright、任何浏览器或微信模拟器，禁止 `npm install`，禁止联网，禁止跑任何浏览器测试；只允许纯 Node 文件读取与 `npm test`（纯 `node --test`）。后续浏览器门会话（如 M0b 功能采样、M34 干净窗计时）按下列锁/槽规则执行，其已产出报告可在文档中按【实测】引用。
- **后续允许浏览器门的阶段**：轻量 `npm test`（纯 Node）随时可跑，不需要锁/槽，但不要并发循环跑（`.team/README.md:81-82`）。
- **确定性浏览器门**（像素、盒、DOM 对拍、conformance 类）：先确认 `<主工作树根>/.team/chrome.lock` 不存在，再在 `.team/slots/` 下创建唯一槽文件，**目录内活跃槽文件总数 ≤2、同一执行者只占 1 个槽**；看到 `chrome.lock` 出现不新启动任务，已在跑的自然结束（`.team/README.md:75-79`）。
- **正式计时 / 性能 A/B 门**：必须独占持 `<主工作树根>/.team/chrome.lock`，且建锁前严格排空循环等待「活跃非计时槽 = 0 且 `chrome.exe` 进程数 = 0 且 `chrome.lock` 不存在」，写清 `owner/task/start/quiet=1`；持锁期间不启动任何其他确定性重任务、不跑微信模拟器刷新、不并发循环 `npm test`（`.team/README.md:69-73`、`HANDOVER-2026-12-24/03:15-16,55-58`）。
- **释放方式（Windows 红线）**：严禁 `Remove-Item`（宿主策略拦截报 `PTC_PERMISSION_DENIED`），一律用 `Rename-Item` / Node `fs.renameSync` 改名为 `chrome.lock.released-<时间戳>` 或 `released-<原名>-<时间戳>.lock`，并在 finally 路径核对锁确已释放、无残留 Chrome 进程（`HANDOVER-2026-12-24/06:9-12`、`03:57-58`）。

## 4. 统一目标与里程碑硬门数字

下表所有数字为跨文档统一硬门口径（与 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 的 Go/No-Go 表一一对应；详细阈值推导与测试方法在 `06` 展开，本表是数字上限/下限的基准锚）。**所有标为硬门的条目，未达即 No-Go 或触发对应收缩路线，不允许靠放宽画质、放宽像素容差或压低 DPR 过关。**

| 阶段 | 范围与前置条件 | 硬门 / 判定规则（数字精确口径） | 不达标处置 |
|---|---|---|---|
| **M0a**（组件 IR 可行性门） | 纯静态/离线扫描 **4 款游戏**：`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`（不启浏览器也可先跑离线扫描；动态构建节点清单来源与采样方法见 `02`/`06`）。统计靶子页 **Top-50 源码模板 ID**（源码模板字面量/创建函数调用点 ID，**非 tag 骨架**）对动态构建节点的覆盖估算 | 覆盖率 **≥60%** → 组件 IR 路线继续；**<50%** → 收缩为「**innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛**」轻量路线（不走完整组件 IR）；**50% ≤ p < 60%（50–60% 灰区）** → 输出权衡报告（分项收益池、复杂度、回退面）交 **Chief/用户裁决**，agent 不得自行宣布通过 | 触发 `<50%` 收缩时同步停用组件模板重投入，保留 SoA 实例合批与属性脏收敛等可复用底座（见 `DECISIONS.md` ADR-005） |
| **M0b**（锁定基线账本重测与底座标定） | 在锁定基线 `c8b2f04`（含 `#254` backdrop 边缘修复）上，用严格排空持 `.team/chrome.lock`、`windowValid=true` 的干净窗重测 §5.1 四块切屏账本与 §5.3 滚动基线，并标定真实 GL 计数包装器与系统字体指纹抽样校验耗时 | 产出 `windowValid=true` 的新基线报告（四块 `frameMs`、五元组、`syncMs`、间隙、`row.t`、GL draw/program/fbo 计数、DPR=1 与 DPR=2 实测 renderScale）；旧 `eb90fb9` 账本仅作历史对照。**本阶段不预设必须优于旧账本的硬数值**，但报告必须给出配对差与 hostFactor | 若 `windowValid` 任一项不成立，本次测量作废重跑，不得拿脏窗数据更新账本（M0b 具体交付清单见 `06`） |
| **M1**（显式 `mountIR` API 原型硬门） | 通过显式 `mountIR` API 挂载 IR 原型（不依赖改游戏源码自动全量切换），IR 新路径与同引擎旧管线两臂对比 + 对原版 Chrome golden 对比；**DPR=1 与 DPR=2 双测** | ① 冷挂载峰值 **`frameMs` ≤ 20ms**；② 定宽数值 HUD 槽 L1 更新：**`kernel_step` 次数 = 0**、**canvas `measureText` 次数 = 0**、**单槽 JS ≤ 0.05ms**；③ 对 Chrome 盒容差 **≤ 0.5px**、**`inkMassMax=0.15` 不放宽**（并沿用 `paintMax=0.005`/`blobMax=16`/`inkMax=0.5`）、**golden 只来自原版 Chrome**；IR 与旧管线两臂停稳 **`delta>4=0` / `maxDelta≤2`**；④ **真实 GL 原型计数**（包装 context 统计 `drawArrays*` / `useProgram` / `bindFramebuffer`，**剔除 Three** 自身 draw）：对战无实时 backdrop **≤ 40**、保留 2 个实时 backdrop **≤ 120**；卡组滚动预烘 backdrop **≤ 45** / 实时 backdrop **≤ 100**；⑤ 卡组滚动 CPU **`drawMs` 均值**：实时 backdrop **≤ 2.2ms** / 预烘 **≤ 1.0ms**（**同报 `gpuMs` 与帧间隔 p95**） | 任一硬门不过不得晋级 M2；逐项写失败归因，禁止通过隐藏 backdrop、漏计 `useProgram`/`bindFramebuffer` 或把 Three draw 混入分母作弊 |
| **M2**（真游戏 opt-in 硬门） | 首选 **`clash-royale` + `boxhead`**，备选 **`brick-breaker`**；`windowValid=true` 干净窗；与原版 Chrome **同一游戏源码**双跑对比 | ① 目标冷卡组峰值 **`frameMs` ≤ 20–25ms**，冷卡组**点击→完整上屏总墙钟 ≤ 40–50ms**（对照 `row.t` **115.7ms**），**峰值与总墙钟同时报告、严禁混用**；② 与原版 Chrome 同游戏源码双跑 **P0 行为对拍 100% 通过**；③ **9 款游戏安全巡检 `pageerror=0`**；④ 回退熔断规则生效：**同组件 1 秒内 L3 回退 > 5 次则钉在 L3 至离屏**；⑤ 回退探测复杂度 **O(变更槽数)**、**严禁每帧拼全树签名** | 未过 `windowValid=true` 性能双口径或 P0 100% 对拍不得切默认、不得宣称等价达成；安全巡检出现非基线归因 `pageerror` 即阻断 |
| **M3**（推广与平台收口） | 更多游戏 opt-in 与微信小游戏平台层验收（分层证据） | 具体交付、预算与门限以 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 和 [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md) 为准；本文不另立 M3 数值 | 证据层级按 H5 标注，真机结论只能来自用户亲验 |

**像素门边界再强调**：`delta>4=0` / `maxDelta≤2` 是**同引擎内部增强门**（IR 新路径 vs 旧路径两臂停稳），用来抓内部回归；对**原版 Chrome** 的对拍永远沿用 `paint` / `inkMass` / `blob` / `ink` / 盒容差（≤0.5px）判据并**如实报告 AA 差异**（`HANDOVER-2026-12-24/05:9` 已记录 SVG 描边 AA 过渡锐度差与亚像素相位差属于对 Chrome 的已知残差形态，不能拿内部两臂 `maxDelta≤2` 去要求跨引擎 AA 完全一致，也不能反过来用 AA 差异给内部两臂 `delta>4>0` 开脱）。

## 5. 性能基准账本与计时精确边界

### 5.1 四块切屏峰值与互斥五元组账本（历史锁定对照基线）

口径：typora 默认开 **B5c + FSM-1**（SCROLL-PAINT-1 亦默认开），取 **HFLUSH-1 正式 A/B 的 off 臂（`eb90fb9`）**，`windowValid=true`（`correctnessPass=true` canonical 20/20、`prewarmPass=true` 763/763 为当时协议历史条件），视口 `390×844`、DPR=1（冷 n=15、稳 n=30 有效样本）。原始文件：`typora-perf/out/phase1-ab-rebench/hflush1-eb90fb9-20261223-065441/phase1-ab-analysis.json`（报告摘要 `.team/work/perf/hflush1-ab-report-eb90fb9.md`）。以下数字全部已从原始 JSON 重新计算中位数核对一致【代码实证（原始数据复算）】：

| 指标（ms，中位数） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 `frameMs` | **97.5** | **48.6** | **72.0** | **34.2** |
| `Lp = layoutMs - kernelMs`（逐行差后取中位） | **47.9** | **25.9** | **39.65** | **22.25** |
| `K = kernelMs`（逐帧取中位） | **9.9** | **4.2** | **9.2** | **2.4** |
| 　其中纯 `wasmMs` 中位（参考，不另加） | 5.2 | 2.7 | 4.45 | 1.35 |
| `C = collectMs`（逐帧取中位） | **16.4** | **7.4** | **12.65** | **3.85** |
| `D = paintMs - collectMs`（逐行差后取中位） | **22.8** | **11.0** | **8.95** | **4.8** |
| 余量 `frameRemainderMs = frameMs - layoutMs - paintMs`（逐行差后取中位） | **0.6** | **0.2** | **0.6** | **0.1** |
| 峰值帧外 `syncMs`（同步 click handler，中位） | 10.9 | 9.3 | 6.0 | 5.7 |
| rAF 对齐/观测间隙 `median(t - frameMs - syncMs)` | ~6.8 | ~13.9 | ~10.45 | ~14.2 |
| `row.t`（点击→观测到峰值帧 `clickToPeakObservedMs`，中位） | **115.7** | **72.7** | **86.95** | **53.35** |

读表纪律（防误读）：

- **逐行互斥、中位数不线性相加**：每个样本行内严格满足 `Lp_i + K_i + C_i + D_i + 余量_i = frameMs_i`（其中 `K` 即 `kernelMs`，`wasmMs` 是 `kernelMs` 的子集分项，绝不可再把 `wasmMs` 加一次）。但表内各列是**各自独立取中位数**，因此各列中位数之和与 `frameMs` 中位数存在小差（例如冷卡组 `47.9+9.9+16.4+22.8+0.6 = 97.6` vs `97.5`；稳卡组 `39.65+9.2+12.65+8.95+0.6 = 71.05` vs `72.0`），这是中位数非线性的正常数学现象，不是数据矛盾【代码实证（复算验证）】。
- **`Lp` 与 `prepMs` 的关系**：`Lp` 里最大头是 CSS/布局请求准备 `prepMs`（四块 `prepMs` 中位分别为 **42.6 / 23.1 / 35.3 / 19.05 ms**，`peakTrace.prepMs`），其余为 `textBatchMs`（`passBatch.finalize()`）、`applyMs` 与 `boot.js` 外层 scope 规划/伪元素同步等壳层。由于 `boot.js` 的 `layoutMs` 计时起止点比 `rust-backend.js` 的 `prepMs` 更外层（见 §5.2），`Lp` 与 `prepMs` 的差不是单一函数耗时。
- **`syncMs` 不在峰值 `frameMs` 内**：`row.t`（点击到观测到峰值帧的墙钟）大致由 `syncMs` + 点击后等 rAF 对齐/调度间隙 + 峰值帧 `frameMs` 构成；表中「间隙」列是逐 run 计算 `t - frameMs - syncMs` 后的中位数，与中位数直接相减（如冷卡组 `115.7-97.5-10.9 = 7.3`）会有几 ms 统计差。对外承诺时延改善时必须直接测**点击→完整上屏总墙钟**（M2 ≤40–50ms），不能只拿峰值 `frameMs` 降幅推算。

### 5.2 计时字段精确边界（写探针与读报告前必查）

以下区间边界均已在基线 `c8b2f04` 逐行核对【代码实证】：

| 字段 | 计时起止与代码位置（基线 c8b2f04） | 包含 / 不包含与陷阱 |
|---|---|---|
| `prepMs` | `src/layout/rust-backend.js:2088`（`passStarted`）→ `:2368`（`entriesBuilt`），差值见 `:2119` / `:2157` / `:2387` | 含 `observer.takeInvalidations`（`:2089`）、脏分类、`buildDeep`/`buildShallow`/`buildRequest` 与 `layoutStyleOf` 级联、`compactStyle`、text-batch 入队 `metaOf`；**不含** `:2369` 的 `passBatch.finalize()`（其耗时分计为 `textBatchMs`）与 `:2371` 的 `layoutDelta` |
| `textBatchMs` / `buildMs` | `entriesBuilt`（`:2368`）→ `built`（`:2370`）；`buildMs = prepMs + textBatchMs`（精确等式见 `rust-backend.js:2368-2370,2387-2390`：`prepMs = entriesBuilt - passStarted`、`textBatchMs = built - entriesBuilt`、`buildMs = built - passStarted`） | `textBatchMs` 是 `passBatch.finalize()`（`:2369`）耗时；与 `prepMs` 互斥可相加为 `buildMs` |
| `kernelMs` | `built`（`:2370`）→ `laid`（`:2378`），即 `kernel.layoutDelta(...)`（`:2371-2377`）全程 | **不等于纯 wasm 执行**：包含 JS `opsPrep`（拼 op/编码前处理）、LK2 帧编码、`rawStep`（`wasmMs`）、LKO2 解码（`decodeMs`/`jsonParseMs`）与物化/对账（`materializeMs` 等）。分项映射见 `rust-backend.js:1697-1701`（`opsPrepMs`/`encodeMs`/`wasmMs`/`decodeMs`/`materializeMs`） |
| `wasmMs` | `detail.wasmCallMs`，在 `src/layout/wasm-kernel.js:4931`（`started`）→ `:4935`（`finished`）计时，`:4940` 累加 | **包含 `api.alloc(frameBytes.length)`（`:4932`）与 `new Uint8Array(...).set(frameBytes)` 拷贝（`:4933`）**以及 `api.kernel_step`（`:4934`）；`kernel_step` 内部含 Rust 侧帧解码、字符串 arena/String 分配与布局计算。Rust 侧 `alloc` 用 `Vec::with_capacity` + `mem::forget`（`layout-kernel/src/lib.rs:33-38`），`kernel_step` 用 `Vec::from_raw_parts` 接管并释放输入（`lib.rs:43`） |
| `applyMs` | `laid`（`:2378`）→ `applied`（`:2382`），含 `applyBoxes`（`:2381`）与 `removeLiveSubtrees` 前段（`:2380-2382` 区间） | 是把盒结果写回 DOM/shim 节点的阶段；与 `prepMs`/`kernelMs` 互斥 |
| `boot.js` `layoutMs` | `src/page/boot.js:2001`（`layoutStart`）→ `:2012`（`paintStart`），赋值于 `:2041`（`paintStart - layoutStart`） | 包住 `runPendingLayout`（`:2002`），其中先做 `pendingObserverInvalidations`/`planV2DeltaLayoutScopes` 等 scope 规划（`:1774-1783`），`compat.layout` 内还先跑 `syncPseudoElements(root)`（`compat/src/layout/index.js:93-95`）；同步输入回调内触发的布局不在此列而计入 `lastSyncLayout`/`syncLayoutMs`（`boot.js:2048`） |
| `paintMs` / `collectMs` / `drawMs` | `paintStart`（`boot.js:2012`）→ `scene.paint` 返回后（`:2015-2042`）；`collectMs` 与 `drawMs` 在 `scene.js` paint 内部统计 | `collectMs` 与 `D = paintMs - collectMs` 互斥拆 `paintMs`（`drawMs` 与 `collectMs` 不可不加区分地直接相加，因为段缓存 `buildRun` 发生在 paint/draw 阶段且存在嵌套计时——M1 以 audit 自有互斥计时器显式打点为准） |
| `frameMs` | `boot.js:2044`：`performance.now() - frameStart`（rAF 帧内） | **不含** click 同步回调的 `syncMs`，也不含点击后到 rAF 回调开始的浏览器调度/对齐间隙；含帧内 game `tickMs`、dirty/background 扫描、layout、paint |
| 子计时开关陷阱 | `src/layout/rust-backend.js:1910`：`const trace = globalThis.__typoraLayoutTrace` | 大量 `performance.now()` 打点与 `kernelDetail`（`:2448`）受 `__typoraLayoutTrace` 是否开启控制（`:2470-2475` 推送 trace），**开 trace 会改变执行路径与分配行为**；正式基线 A/B 必须用 arms 一致的开/关条件，并另配不插桩 CDP Profiler 交叉归因 |
| `perfAcc` / `__typoraMetrics` | 槽位键定义 `src/page/boot.js:1088-1097`，控制器 `createFrameMetricsController` 在 `:1119` 导出、`:1899-1900` 挂 `globalThis.__typoraMetrics`（PR #281 已合入基线【代码实证】） | 官方 `__typoraMetrics` 默认不启动（`active=false` 无 ring buffer），`start(label, opts)` 后才采样；`perf-cases` 适配器已优先读它（`perf-cases/lib/metrics-adapter.mjs:143-159`）。audit 遥测另加 IR 专有字段，不挤占官方 21 个数值槽语义 |

### 5.3 卡组滚动账本与 #279 正式裁决（纠正交接旧文）

HANDOVER `02`/`03` 写「#279 尚未跑正式 A/B」已成过去时。真实最终结果见 `.team/work/perf/ab-scroll-offset-cache.md`（2026-12-24 14:28 完成，`windowValid = true`：外层 7/7 + raw 4/4 全过，8 对 ABBA，`pageErrorsTotal = 0`）【代码实证（报告原文与 JSON）】：

| 口径 | 数据 | 结论与注意 |
|---|---|---|
| 「皇战卡组滚动 26.1 fps」旧数字 | 来自非干净窗归因运行（建锁瞬间 `preChromeCount=16`、`windowValid=false`），见 `clash-deck-scroll-fff015e.md` 与 HANDOVER `02:77-83` | **禁止**把 26.1 fps 当干净基线引用；该报告仅用于 CPU profile 归因（Three 背景循环占 CPU 39.8%–42%、暂停游戏循环近邻 FPS ×1.364；Typora `recollectScrollScopes` + `dropRunsContaining` 重画大段） |
| 干净窗 OFF 基线（`1df773d` 默认 OFF） | touch `rafFps` 中位 **49.03**（p95 20.1ms，`frameMs` 中位 **8.40ms**、`drawMs` **5.27ms**、`buildRunMs` **4.55ms**）；js `rafFps` 中位 **50**（p95 20.1ms，`frameMs` **8.53ms**、`drawMs` **5.30ms**、`buildRunMs` **4.52ms**）（`ab-scroll-offset-cache.md:176,179`） | 已顶本机 headless **~50Hz rAF 天花板**（native 参考 50.0fps、p95 20.1ms）。`frameMs ~8.4ms` 远低于 20ms 帧预算，因此 **FPS 比与固定 3s 墙钟比对该负载钝感**，必须同时看内部耗时（`drawMs`/`buildRunMs`）、长步与内部层构建数 |
| PR #279 正式 A/B 裁决 | **维持默认 OFF，不提切默认 PR**（开关 `__typoraEnableScrollLayerOffsetCache` 默认 `false`，代码在 `src/page/scene.js:4520`【代码实证】） | touch：`buildRunMs` **4.55→0.64ms**、`drawMs` 比 **0.75**、`frameMs` 比 **0.89**，但 **FPS 比仅 1.01**（[0.980, 1.041]）、`collectMs` 比 **1.13**、墙钟比 **1.000**（3s 定长）。js 粗跳（64 步约 78px/步）：`offHits` 仅 11、`offsetBuilds` 171 加 legacy 25 → **ON 层构建总数约 196 vs OFF 102**、`drawMs` 比 **1.21（慢 21%，0/8 对更优）**、`frameMs` 比 **1.13**、**墙钟比 1.09（慢约 9%）**、`over25` 合计 4→11 |
| 正确性旁证 | OFF vs ON 停稳 8 位置内部对拍 `delta>4=0`、`maxDelta≤2`、`rectDelta=0`、layout=0（`ab-scroll-offset-cache.md:23`） | 再次印证「内部像素等价通过 ≠ 性能值得切默认」；但 ON 对原生仍有既有结构性像素/盒差（touch 段参考约 92k 像素 `delta>4`、盒高差 10.67px，报告 §8 明确非 #279 引入），对 Chrome 等价问题须另行解决 |

### 5.4 B18 timer / elixir 0.3 / 0.5 计时门为什么不作 audit 验收门

| 问题点 | 实证与来源 | 对 audit 的影响 |
|---|---|---|
| 测的是 `kernelMs`，不含级联 `prepMs` | B18 门列名为 `timer kernel p50` / `elixir kernel p50`（`.team/work/perf/B18-step2d-rerun-timing-report-d4c580b.md:88-89`），计时对应 `laid - built`（`src/layout/rust-backend.js:2370-2378`），`prepMs`（`:2088-2368`）在门外 | 皇战真实切屏大头在 `Lp`/`prepMs` 与 `C`/`D`，拿 `kernelMs` 0.3/0.5ms 门当 audit 优化目标会漏掉主矛盾 |
| 分母是历史 `405bc22` wasm 吞吐探针而非 Chrome | 归一化因子来自 `throughput-baseline-405bc22.json` 固定 38 帧回放 ±25% 探针（`d4c580b` 报告 `:10-11,64-71`） | 它只校正「当前宿主相对历史 wasm 探针速度」，不是与原版 Chrome 等价或性能对拍 |
| 协议硬要求 `prewarm` 763/763 已随代码删除而失效 | `d4c580b` 协议要求 20/20 轮 prewarm `status=done`、`763/763`、`budgetMs=5000`（`:11,28,59-60`）；而 `c335c73`（PR #249）已彻底删除 `src/page/prewarm.js` 与 `warm-manifest`（`docs/ARCHITECTURE-AND-VISION.md:267`【代码实证（账本与删除记录）】） | 原协议前提（763/763 预热完成 + 静态 manifest 加载）在当前基线物理上不可复现，照搬协议只能得到 `prewarm` 失败或假填字段 |
| timer 0.3ms 门失败主因是 0.1ms 取整 + 小样本 | `d4c580b` timer 原始 p50 **0.4ms**（mean 0.39、min 0.2/max 0.6、n=20）、**`wasm p50 0.2ms` / mean 0.22ms**、`opsPrep` mean 0.05ms，归一化后 0.37ms（门 0.3）FAIL（`:88`）【代码实证（报告原文）】 | 0.2ms 级 wasm 耗时被 `0.1ms` 量化步长放大到 0.4ms kernel 中位；小样本 + 量化噪声主导，不能据此判定内核布局能力不达标 |
| elixir 0.5ms 门失败主因是每轮只抓冷首跳变触发重复度量 | `d4c580b` elixir 每轮仅 **1 次**事件（5 轮合计 n=5，值 `0.7/0.8/0.8/0.8/0.8`，`:62,89`），抓 idle `count 5→6` 冷首跳变触发 `reflow=74` 重复度量（`B18-elixir-miss-rootcause.md:49`）；统一账本口径记录暖态 elixir `wasm ~0.31ms` 本可过门（暖态值来源为早期 B18 诊断汇总口径，原始探针分项待 M0b 用暖态多样本脚本复核）【未证实待验（M0b 复核暖态数值）】 | 若 audit 需要微事件布局指标，必须自定「暖态 ≥100 次重复采样、微秒级计时、剔除冷首跳变或冷/暖分开报告」的协议，不继承 B18 这组失真门 |

### 5.5 `#254` backdrop 边缘修复后未重测声明（M0b 强制项）

基线 `c8b2f04` 已包含 PR #254（squash `0425afe` 入主线、后随多笔提交推进至 `c8b2f04`）的 `backdrop-filter` 边缘采样修复：对模糊采样 UV 逐次 clamp 到元素世界边框盒对应的半分辨率 texel 中心区间（`u_uvClamp`），且该模式**按元素各自模糊链计算、绕过共享整屏 blur 缓存**（`docs/ARCHITECTURE-AND-VISION.md:273`；基线代码中 `boxProgram` 确有 `u_uvClamp` uniform：`src/gl/renderer.js:2418`【代码实证】）。统一账本 §5.1 测自 `eb90fb9`（早于 `#254`），**`#254` 合入后主线未重测四块切屏峰值与互斥五元组**。

因此：

1. §5.1 数字是**最后已知干净窗对照基线**，必须明确标注其测量 commit 为 `eb90fb9`、配置为当时默认开 B5c+FSM-1，**不得**写成「`c8b2f04` 当前实测就是 97.5ms」。
2. **M0b 必须在 `c8b2f04` 干净窗重测四块切屏**（同口径 390×844、DPR=1、冷 15 / 稳 30 样本、`windowValid=true`），同时记录实时 backdrop 个数与 `backdropMs`/`drawMs` 变化，作为 M1 实时 backdrop 计数门（≤120 / ≤100）与 CPU `drawMs` 门（≤2.2ms）的真实对照分母。**进度注记（2026-12-24 MS1 核对）**：**M34 已执行两次正式持锁重测并合入报告（`reports/baseline/c8b2f04-four-blocks.json` 与 `BASELINE-CLEAN-WINDOW-REPORT.md`，merge `ae6102c`），但两次 `windowValid` 均为 `false`**（共同卡在 `postWindowProbeWithin25Pct` 与 `postDriftWithinThreshold`：锁内 post/pre 比值 1.2552/1.2174、postWindow 探针最大偏差 50.6%/51.2%，锁外 CPU post/pre 0.9636/1.3069；Attempt-1 另有 `maxLoadPct=74.64%`）。按协议已停止重跑且未放宽门。因此 **`c8b2f04` 至今仍未产出正式 `windowValid=true` 四块基线账本**，§5.1 的 `97.5`（`row.t` `115.7`）等 `eb90fb9` 数字仍是最后已知正式干净窗参照（标注历史 commit）。M34 的参考中位数 `frameMs` 76.85/54.5/29.65/31.25ms **仅作非正式参考**，且 M34 用真实 `page.mouse.click`（`pointerUpSyncMs` 计入 `row.t`/`wallToSettled` 但不计入峰值行 `frameMs`）、裸跑 `layoutMs` 含 K（非 `Lp`），不能与 §5.1 历史口径直接当 A/B 比较（详见 `11` §9）。已落盘的 `reports/m0b/`（M19）则是原版 Chrome DOM 功能采样而非 typora 切屏计时窗，三者口径互不混用。

## 6. 防回潮与已证伪路线止损红线（摘要）

完整清单与 audit 准入前提见 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md) Part B，以及 [`DECISIONS.md`](DECISIONS.md) 对应 ADR。以下路线已被严格实验或实证探针止损，**严禁换名换壳重新作为默认主路径提出**：

| 已止损路线 | 关键实测证据（均来自指定报告/账本原文） | 基线 `c8b2f04` 代码现状【代码实证】 | audit 红线 |
|---|---|---|---|
| 加载期 `prewarm` / `warm-manifest` | 真机 `invalid url` 请求与跨机字体/视口不匹配；`c335c73` 决策删除 | **已物理删除**（`src/page/prewarm.js` 与 manifest 生成/请求不存在） | 禁止任何形式的启动加载预热水层/manifest 网络请求 |
| Live Self-Warm（加载幕内真实 DOM 自采样预热，PR #248） | `windowValid=true` n=16：撤幕净推迟中位 **+54.65ms**（524.6 vs 460.35ms）、burst 墙钟比 **1.021**、`dtP95` 比 **1.035（慢 3.5%）**、`>25ms` 长步 **14 vs 0**、`dLayouts` **16/16 对恒为 1**（关臂 0）、静置后确定性像素差 **16/16 对恒为 26,160 像素**（`ab-live-self-warm-775fd09.md`） | PR #248 关闭未合并；残留门控已清理 | 禁止「加载幕里跑真实 DOM 度量/预热字形图集」路线。唯一重提前提（仍须先证明、默认不支持）：①预灌度量/字形与按需路径逐像素一致；②只暖首帧极小集合；③`windowValid=true` 下揭幕总墙钟配对净减少 |
| Rust warm `TemplateCache` / 运行期模板预热 | warm 帧只写不查、live 帧只查不写（`layout-kernel/src/v2_template.rs:6`【代码实证】）；拒收脱流与 grid 子树、key 绑 `text` 与 `viewport_gen`（`v2_template.rs:372,382,631-637,866`） | `createV2TemplateWarmController` 在 `src/page/boot.js:405` 定义但**全仓 0 调用**，`v2TemplateWarmController` 恒 `null`（`boot.js:1456,2173,2390`），连带 DeckOps8 快路径因 `lastTemplateStats.entries > 0` 不成立而恒不触发（`wasm-kernel.js:5398,5500`） | 不把 Rust TemplateCache 当性能支柱；IR 模板主键是源码创建点 ID（离线稳定 ID），不是运行时文本+viewport_gen 内容哈希键 |
| PREBAKE B1 / B1b 预烘样式键与度量 meta 表 | PREBAKE-2 组合 on 冷卡组仅 −2.0%、冷对战慢 3.3%、稳对战慢 6.8%，裁决不切默认（`docs/ARCHITECTURE-AND-VISION.md:118`） | **已物理删除**（PR #252 `ec200e9` 删除 13 文件，`--prebake` 仅剩兼容 no-op；账本 `:271`） | 不复活「运行时拼 `styleCompactKeyOf`/`computeSig` 再去查预烘表」；audit 离线 IR 直接给字段偏移与常量表，运行期 O(1) 零拼串寻址 |
| CCC 共享 `_computed` 快照 / 运行期 Auto-Prefab / Style Sharing | CCC v3 冷命中 15.33%/16.99%、冷卡组 +11.22% 回退；Auto-Prefab 266 可见节点仅 42（15.8%）可缓存、折算收益 1–2ms（`docs/ARCHITECTURE-AND-VISION.md:82,199`）；Style Sharing 冷卡组命中 16.2%、bypass >40%（账本 `:235`） | CCC 代码已在 `c335c73` 清零；Auto-Prefab/Style Sharing 未合入 | 运行期不做跨节点 `_computed` 内容键缓存或原型内容共享缓存；离线共享冻结 `_computed` 仅限 IR 内静态模板实例经 `02`/`05` 闭包证明安全 |
| CASC-1 / CSM-1 / B5a / R-IMG-1 / HFLUSH-1 / P-ENTRY / R-COL-1 | CSM-1 四块全负（冷卡组 −4.1%、稳卡组 −10.49%、稳对战 −11.52%，`csm1-ab-report-e164cb3.md`）；B5a 四块全负（−3.08%/−4.51%/−4.51%/−4.6%，`b5a-ab-report-e164cb3.md`）；P-ENTRY `prepMs` 不动且冷对战 +0.7ms 回退（`pentry-ab-report-7bee893.md`）；其余见账本 §4 各条 | CCC/CASC-1/B5a/CSM-1/R-IMG-1/HFLUSH-1 代码在 PR #249 清零；P-ENTRY（#231）/R-COL-1（#232）未合入 | 禁止再做 WeakMap 键长缩短、`collect` 局部透传、段缓存全量签名比对类微优化提案；没有新数量级结构证据不提此类 A/B |
| B4 `innerHTML` 骨架克隆 + `UINode` setter 填充 | 骨架等价对拍 142,400 次 0 失配，但 `parseFragment` 本身仅 ~1.3ms，setter 克隆加速比 **0.82–1.0×**（更慢或持平），`syncMs` 大头在外层 DOM API 组装与失效标记 | 未合入（B4 已关闭） | 组件实例化与 DOM 桥都不走「克隆骨架再逐个 setter 写属性」（ADR-008 用直字段工厂 + 槽位补丁） |
| PR #210 子树 canonical 长串键 + NodeId 转移/盒恢复 + L3 collect replay | on 比 off 慢 49.7%/27.8%/7.7%/39.7%，L1 命中率 3.77%，且引入 f32 加和顺序差（`docs/ARCHITECTURE-AND-VISION.md:107`） | 已关闭不合并 | 严禁每帧拼整子树 JSON/canonical 长串做键；严禁用 JS 重放 collect 列表替代直接实例批 |
| #279 滚动偏移 FBO 缓存默认开启 | 正式干净窗 js 层构建约 196 vs 102、`drawMs` 慢 21%、墙钟慢 9%，touch FPS 比仅 1.01（`ab-scroll-offset-cache.md`） | 代码保留但默认 OFF（`src/page/scene.js:4520`） | audit 不做偏移 FBO 平移贴图主路径；滚动只更新保留态实例的变换/可见窗口参数与实例批 |

## 7. 系列文档地图与阅读顺序

文档白名单固定为 **`audit/docs/` 下 13 篇 Markdown**（`00`～`11` 编号文档与 `DECISIONS.md`），外加根级 `audit/README.md` 与 `audit/AGENTS.md`；交叉链接只允许指向这 13 篇精确文件名及 `../README.md` / `../AGENTS.md`（或同目录 `README.md` / `AGENTS.md`）。其中 `09`、`10`、`11` 为用户/Chief 明确批准新增的文档（全批合入前，其他并行 worktree 内可能暂未落盘，属正常并行状态）。

| 顺序 | 文件 | 负责内容（一句话边界） |
|---|---|---|
| 1 | `README.md`（[`../README.md`](../README.md)） | 项目简介、当前阶段状态、目录结构、外部基线与游戏根解析方法、命令说明、文档导航 |
| 2 | `AGENTS.md`（[`../AGENTS.md`](../AGENTS.md)） | 后续执行 agent 的硬约束：scope、只读外部目录、Chrome 锁/槽纪律、测试与像素门、Git 与 Tower 协作 |
| 3 | `00-VISION-AND-BOUNDARIES.md`（本文） | 愿景、当前阶段坐标速览（§0.1）、typora 复用边界、不可让渡硬边界 H1–H8、统一目标硬门数字、性能账本与防回潮红线 |
| 4 | [`01-ARCHITECTURE-OVERVIEW.md`](01-ARCHITECTURE-OVERVIEW.md) | 端到端架构图与数据流、模块目录划分与单向依赖（含已落盘/进行中状态）、typora adapter 边界、关键不变量 INV 清单 |
| 5 | [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md) | 组件模板主键、外部依赖闭包、五类槽位、伪元素子槽、CSS→实例字段偏移与 LAYOUT/GEOM/FIELD 脏级映射、变量反向索引与 `statePatch`、IR 纯数据二进制格式与编译器/加载器统一字节契约（§8.7） |
| 6 | [`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md) | 现行渲染成本实证、batchKey、固定槽 VB + 顺序 IB 合批、矢量批 A 与纹理/字形批 B、`clipSetId` 与裁剪、三个离屏 pass 岛、3D canvas 叠放契约与 WebGL1 兜底 |
| 7 | [`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md) | 布局计时边界、G0 相对盒平移、L2 LK2 直写完整协议与 LKO2 直读、TemplateCache 弃用论证、字体指纹与文本管线 |
| 8 | [`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md) | Chrome 行为 Oracle 与 P0/P1/P2 API 面、`innerHTML` 骨架指纹 keyed reconcile、懒实例化真 `UINode` 工厂与钩子、事件/DOM P0 修正、L1/L2/L3 状态机与熔断、`tierCounts` |
| 9 | [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) | 四维等价验收、工具链防假绿、干净窗正式 A/B 协议、真实 GL 计数包装器、audit 自有基准 harness、M0a→M3 完整里程碑门与止损规则 |
| 10 | [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md) | 微信包体/JSVM/wasm/WebGL 矩阵/纹理上传/字体度量/显存约束与证据分层官方依据 |
| 11 | [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md) | Part A：typora `c8b2f04` 静态审计 8 组缺陷与 M33 动态实测状态回填索引；Part B：历史防回潮全表与 audit 准入前提 |
| 12 | [`DECISIONS.md`](DECISIONS.md) | ADR-001～ADR-022 拍板决策、理由、被否替代方案与可推翻条件（含 ADR-021 Rust 自有化与 ADR-002/010 修订关系） |
| 13 | [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) | MS1 里程碑停点（方案 A）与六道闸状态、26 个 `src/` 模块与工具/crate 资产清单、MS1 验收后待用户拍板的下一阶段候选方向（动态现状单一入口） |
| 14 | [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md) | 工程操作手册：本地与腾讯云 Linux 执行机环境、Chrome 锁/槽与远端单浏览器纪律、Git/凭证/LF 跨平台与远端认证查询规范 |
| 15 | [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) | 证据台账：M0a/M0b/M21 与 M33/M47/M57/M34/M35/M71/M72/M50 等实测数字、证据层级、适用边界与原始 JSON/报告路径索引 |
