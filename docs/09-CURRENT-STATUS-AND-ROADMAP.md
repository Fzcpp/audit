# 09 · 当前状态与路线图（Current Status & Roadmap）

> 本文回答三个问题：**现在到底做完了什么（真实落盘可核对）**、**哪些并行模块还在评审/开发中（绝不当已完成写）**、**接下来按什么依赖顺序推进、什么情况下触发止损收缩**。
>
> 所有性能与覆盖数字均可在 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) 找到对应来源 JSON/MD、生成命令与像素尖刺根因拆解；操作步骤与 AIR1 字段契约见 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；硬门与里程碑规则以 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)、[`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 和 [`DECISIONS.md`](DECISIONS.md)（ADR-001～ADR-020）为准。

---

## 1. 一页速览（2026-12-24 阶段定位）

### 1.1 一句话定位

**M0a 静态模板覆盖扫描与 M0b 原版游戏运行时 DOM 采样（模板形态覆盖实证）已完成并合入；M1 的基础层模块大部分已合入本地 `tower-base-20261224`——截至本批定格核对（`tower-base` = `c134922`），`src/ir`（M14）、`src/runtime`（M20）、`src/lk2`（M22）、`src/reconcile`（M24）、`src/ir-loader`（M27）、`src/text-l1`（M26）、`src/render-plan`（M25）、`src/layout-scheduler`（M28）、`tools/harness`（M23）、`tools/compiler` + `reports/compiled-ir`（M37）、`audit-lab` 多报告收集（M38）与 M0a/M0b 工具报告、M21 批 A WebGL2 原型、M30 看板 UI、13 篇文档白名单入口（M40）均已合入。但是：① DOM 桥（M36，分支已提交待合）与端到端 `mountIR`（M35）尚未合入/完成，`mountIR` 端到端管线还没有在浏览器正式验收跑通；② 批 A 原型像素 `maxDelta` 尖刺未关闭（ADR-014 明确判未达标）；③ `c8b2f04` 含 `#254` 后的干净窗四块切屏基线（M34）尚未出报告。当前主卡点 = 像素 `maxDelta` 残差治理 + L2/LK2/调度/合批在 `mountIR` 上的端到端集成闭环。**

### 1.2 阶段定位速查表

| 里程碑 | 当前真实状态（2026-12-24） | 关键已完成证据 | 距离通过的硬缺口 |
|---|---|---|---|
| **M0a** 组件模板静态可行性 | **已完成并合入**（M15，M32 跨平台路径断言修复已合入） | 4 游戏 47 赋值点 = 21 清空 + 25 静态还原 + 1 非字面量；45 源码模板片段（14 循环子模板）；统一门 4/4 + 合并池 `continue-component-ir` | 静态 Top-50 全部组数 ≤50 **机械饱和 100%**（合并池非饱和最保守 Top-10 为 **58.82%**），需结合 M0b 运行时证据解读 |
| **M0b-a** 原版运行时 DOM 采样与 M0a 覆盖复核（M19） | **已完成并合入**（对应 ADR-013） | clash **18/18 步骤 PASS**、boxhead **15/15 步骤 PASS**（原版 Chrome 159，390×844 DPR1）；可解析元素节点 `componentMatched` 权重 clash **98.74%**、boxhead **100%** | 单次、单视口、非 60s 全轨迹；**不是计时门、没有 `windowValid`、未测 `frameMs`/FPS/`wallToSettled`**；L1/L2/L3 只是【估算】 |
| **M0b-b** `c8b2f04` 干净窗四块切屏/滚动基线与自有 harness（`06` §8 正式 M0b 门） | **未完成**：M34 开发中（worktree 有在制代码、尚未提交分支，1/6 tasks）；M23 harness 代码**已合入基线** | `tools/harness/`（GL 计数、`kernel_step`/`measureText` 探针、metrics 适配、防假绿 gate、fresh bundle 核验、clean-window 包装器）已合入；锁/槽与腾讯云规范、M39 LF 配置、M40 白名单已合入 | M23 只是纯 Node/单测验证的工具库，**未在浏览器跑通负例有牙、GL 包装无损自检与探针精确核对**；缺 `windowValid=true` 的 `#254` 后四块新基线（基线 LF 契约问题已由 M45 修复合入，见 §4.4） |
| **M1-a** IR 基础模块层（字节/容器/实例/脏队列/LK2/loader/keyed reconcile/Text L1/离线编译器） | **9 个代码包 + harness 已合入本地 `tower-base`**：`src/ir`、`src/runtime`、`src/lk2`、`src/reconcile`、`src/ir-loader`、`src/text-l1`、`src/render-plan`、`src/layout-scheduler`、`tools/compiler`（含 `tools/harness`） | 真实代码与 `test/ir`、`test/runtime`、`test/lk2`、`test/reconcile`、`test/ir-loader`、`test/text-l1`、`test/compiler`、`test/harness` 测试在基线树内存在 | 各模块在各自单测/契约测试中验证，**尚未组装成端到端可渲染 `mountIR` 管线**；M25 render-plan 与 M28 调度器现已合入基线（merge `6fa2d4a` 与 `80a7b2b`），但尚未在 `mountIR` 端到端联测 |
| **M1-b** 批 A 原型画质与性能验证（M21） | **批原型已实测（非 M1 验收）**，ADR-014 明确记录「draw 低已证、像素尖刺留门」 | 每帧 GL draw **6**（原型 ≤10 目标达成）、`useProgram` **1**、每帧 FBO/uniform **0/0**、稳态无脏 `bufferSubData` **0/0**、单帧更新 **7 次 / 112 B**（整缓冲 7072 B） | ADR-014 明确裁决像素**未达标**：`maxDelta` **186（DPR1）/166（DPR2）**，`delta>4` 61 / 87px、blobs 21 / 5、最大连通块 17 / 35px；K=200 均摊 **0.1060 / 0.1150 ms**（含插桩整场景批）**不等于**单槽无插桩 ≤0.05ms |
| **M1-c** 显式 `mountIR` 四维等价验收 | **未进入正式验收**（M35 `mountIR` 原型开发中） | 基础模块大部分已合入；M37 编译产物与 M27 loader 在同一基线树上互测 45/45 模板可装载（但偏移为合成占位、`statePatch` 与 `drawPlan` 为空，见 §4.3） | 冷挂载 `frameMs ≤20ms`、L1 `kernel_step=0`/`measureText=0`/单槽 ≤0.05ms、盒 ≤0.5px、`vsChrome` 与 `irVsOld`、4 档真实 GL draw 门、滚动 `drawMs` ≤2.2/≤1.0ms 全部**未在正式 `mountIR` 干净窗测出通过结果** |
| **M2** 真游戏 opt-in（DOM 桥 + 回退熔断） | **未开始真游戏接入**（M36 DOM 桥分支已提交待合并；M24 reconcile 已合入） | M20 `fallback.mjs` 三级回退与 1s >5 次熔断已合入；M24 `planReconcile` / `coalesceWrites` 已合入 `src/reconcile` | 冷卡组 `frameMs ≤20–25ms` 与 `wallToSettled ≤40–50ms`（`windowValid=true`）、P0 行为 100%、9 款 `pageerror=0`、真浏览器熔断负例、O(变更槽数) 实测均未做 |
| **M3** 规模化与微信四层证据 | **未开始** | `07`（M43 刷新版）已整理 wx 平台约束与证据层级 | 9 款推广矩阵、wx 包体 fail 级检查、开发者工具模拟器与用户真机亲验均未做 |

### 1.3 基线、仓库与协作坐标（防混淆）

| 坐标项 | 锁定 / 当前事实 | 边界 |
|---|---|---|
| typora 锁定基线 | commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，PR #284），只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`；wasm `layout-kernel/dist/layout_kernel.wasm` **733,959 B** / SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`；判定集 **208 例 / `next=221`**【代码实证】 | 所有 audit 代码/脚本**只读**该目录，不在里面跑写 `out/`、`verify-output/` 的命令，不改 wasm，不自动跟随 typora `main` 升级（升级须显式改 `typora-baseline.json` + smoke 断言 + 记 ADR） |
| `audit` 代码仓 | GitHub 私有仓 **`Fzcpp/audit`**（private，`main`，PolyForm Noncommercial 1.0.0）；本地 `D:\Projects2027\lowpoly-game\audit` 有**内层独立 `.git`**。ADR-016 记录远端 `main` 最近同步到 `5d0d67d`；主检出内层 `.git` HEAD 在本批核对时为 `ad3df99`（含 `.gitattributes` 提交 `ad3df99` 与一处 `test/m0b/runtime-report.test.mjs` 未提交改动），已落后于 Tower 最新 `tower-base` 多轮合并，远端最新 SHA 须用带 token 的 GitHub API 实时查询 | 外层 Tower 本地集成分支 `tower-base-20261224` 把 `audit/**` 当**普通文件（mode `100644`）**跟踪（`git ls-tree` 为 `040000 tree`），**绝不用 `160000` gitlink**；根仓 `origin/main`（`Fzcpp/lowpoly-game`）不动，不写根仓 `.gitmodules`、不 bump gitlink、不触发 Pages CI（ADR-001/003/016） |
| `audit-lab` 看板仓 | GitHub 私有仓 **`Fzcpp/audit-lab`**（private，`main`），本地 `D:\Projects2027\lowpoly-game\audit-lab` 内层独立 `.git`，远端已确认提交为 `81ea63d`（M30 UI）。**M38 多报告收集代码与预置 `data/` 已合入本地 `tower-base`（merge `9d5137b`）**，是否已同步推送远端内层仓由 Chief 发布节奏决定 | 同样**不登记总站 gitlink**、不进 `.gitmodules`、不挂 hub 页面，除非用户以后明确点名发布（ADR-016/017） |
| 文档集白名单 | `audit/docs/` 下固定 **13 篇（00～11 与 `DECISIONS.md`）**：`00-VISION-AND-BOUNDARIES.md`～`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`（本文）、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`DECISIONS.md`；外加 `audit/README.md` 与 `audit/AGENTS.md` | M40 已把 README/AGENTS/`test/smoke.test.mjs` 同步为 13 篇白名单并合入基线；交叉链接只允许用上述精确文件名与 `README.md`/`AGENTS.md` |
| 许可证与版权 | PolyForm Noncommercial 1.0.0；只用系统字体栈，不捆绑许可证不明字体；不复制 SWF、`decompiled/` 等研究资料 | 保持 private，不开 Pages、不发公共 npm（H7） |

---

## 2. 已合入资产清单（真实落盘可核对）

> **合入判定铁律**（与 `AGENTS.md` §2B.4 一致）：「已合入」的唯一标准是在当前基线提交 `tower-base-20261224` 的 git tree 里真实存在对应文件且 `git log` 可追溯，不是看任务口头汇报。下表核对基线为 `tower-base-20261224` **`c134922`**（含已合入的 M25、M28、M42 与 M45 LF 修复）。本文（M44）自身文件在评审合入后进入基线。仅在并行 worker 分支上提交而未合入基线的模块**不放进本表**，统一列在 §4。

### 2.1 设计文档与项目治理文件（均已合入基线）

| 路径（相对 `audit/`） | 负责范围与用途 | 状态备注（对应基线 `c134922`） |
|---|---|---|
| `AGENTS.md` | 执行 agent 硬约束：文档阅读顺序、13 篇文档白名单、§2A 已合入代码模块地图与协作禁区、§2B 诚实口径红线、零触碰清单、凭证纪律、Chrome 锁/槽、§5A 腾讯云规范、Git/Tower 协议 | **M40 刷新版已合入**（merge `6d2dca0`）；注意 §2A/§2B.4 的「已合入/未合并名单」是 M40 合入时点（`6d2dca0`）的快照，此后 M23/M26/M37/M38/M41 又合入了基线，最新名单以本文和 `git ls-tree` 为准 |
| `README.md` | 项目定位、四级基线/游戏根解析契约、常用命令、13 篇文档导航、双仓双 `.git` 轨说明 | **M40 刷新版已合入**（同样含 M40 时点的并行任务快照） |
| `typora-baseline.json` | 锁定 `c8b2f04`、wasm 字节数与 sha256、`AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`、M0a 四游戏与 M2 首选/备选名单、`cases=208 / next=221` | 已合入，`test/smoke.test.mjs` 强校验 |
| `package.json` / `.gitignore` / `LICENSE` | `private: true`、`type: module`、`PolyForm-Noncommercial-1.0.0`、`scripts.test = "node --test"`、`scripts["m0:template-scan"]`；零 `dependencies`/`devDependencies`；忽略产物目录 | 已合入；**严禁**改 `scripts.test` 列表。M39 `.gitattributes` 使 `LICENSE` 检出为 LF（4563B），其旧 CRLF 断言冲突已由 M45（merge `c134922`，`165ce79`）修复（见 §4.4） |
| `.gitattributes` | `* text=auto eol=lf`、`*.png binary`（ADR-015） | **M39 已合入**（merge `a6ff879`） |
| `docs/00-VISION-AND-BOUNDARIES.md` | 愿景、与 typora 复用关系、H1–H8 不可让渡边界、M0a–M3 统一硬门数字、历史账本与计时边界、`#279` 裁决、B18 不入门原因、防回潮红线摘要 | **M41 刷新版已合入**（merge `8bd496c`）；硬门数字与 `06` 一致 |
| `docs/01-ARCHITECTURE-OVERVIEW.md` | 端到端数据流、SoA 与三通道脏队列、G0/L2、渲染三岛、DOM 桥与三级回退、目录与 adapter、INV 不变量 | **M41 刷新版已合入** |
| `docs/02-IR-SPEC-AND-SLOTS.md` | 组件模板主键、外部依赖闭包、五类槽位、伪元素展开子槽、CSS 属性→字段偏移与脏级、变量反向索引、`statePatch`、AIR1 容器规范（§8.4 与 M27/M37 对齐） | **M41 刷新版已合入**；扩展区段契约另见 ADR-019 与 `10` §6 |
| `docs/03-RENDERING-AND-BATCHING.md` | 基线渲染成本实证、`batchKey` 与屏障、固定槽 VB + 顺序 IB、矢量批 A 与纹理/字形批 B、参数纹理、`clipSetId` 数值 intern、离屏 pass 岛、3D canvas 与 WebGL1 兜底 | **M42 刷新版已合入**（merge `144557b`，提交 `71c232b`） |
| `docs/04-LAYOUT-AND-TEXT-PIPELINE.md` | 布局计时边界、G0 相对盒平移、L2 LK2 直写与 LKO2 直读、TemplateCache 弃用论证、字体指纹与文本管线 | **M42 刷新版已合入**（merge `144557b`） |
| `docs/05-DOM-BRIDGE-AND-FALLBACK.md` | Chrome 行为 Oracle、DOM API 面、`innerHTML` 骨架指纹 keyed reconcile、同帧写合并、懒实例化真 `UINode`、事件/DOM 语义、L1/L2/L3 与熔断、`tierCounts` | **M42 刷新版已合入**（merge `144557b`） |
| `docs/06-QUALITY-GATES-AND-MILESTONES.md` | 四维等价验收、防假绿陷阱、干净窗 A/B 与 `windowValid=true` 全字段、真实 GL 计数包装器、自有 metrics-adapter、基准轨迹集、M0a–M3 Go/No-Go 与止损规则 | **M43 刷新版已合入**（merge `fe0c47d`） |
| `docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md` | 微信包体、JSVM、wasm、WebGL 矩阵、纹理上传、字体度量、显存预算与四层证据约束 | **M43 刷新版已合入**（merge `fe0c47d`） |
| `docs/08-BASELINE-DIVERGENCES.md` | Part A：A1–A8 共 8 组基线疑似缺陷（M43 版统一标【静态审计待复现】，规定 M33 后回填 `confirmed` / `not-reproduced` / `fixture-invalid`）+ Part B 防回潮全表 | **M43 刷新版已合入**（merge `fe0c47d`） |
| `docs/DECISIONS.md` | **ADR-001～ADR-020**（含 ADR-013 M0b 采样与双分母、ADR-014 矢量批直绘保留但 M21 像素尖刺留门未达标、ADR-015 LF、ADR-016 双仓双 `.git` 轨、ADR-017 switch-lab 式看板、ADR-018 腾讯云执行机、ADR-019 AIR1 区段冻结与扩展契约、ADR-020 继承模型与 503/断流现场接续） | **M40 合入版已含 ADR-001～ADR-020**（merge `6d2dca0`） |

### 2.2 已合入代码、工具、原型与报告

| 资产路径（相对 `audit/`） | 来源任务 | 模块 / 文件构成与已验证能力 | 已验证范围与边界 |
|---|---|---|---|
| `src/ir/`（4 模块） | M14 | `bytes.mjs`（LE 读写、UTF-16 辅助、varint 与固定 5B `writeVarint5At`，**不依赖 `TextEncoder`**）、`container.mjs`（AIR1 28B 头 + 20B 目录项 + 4B 对齐、零拷贝 typed 视图、UTF-16 字符串池）、`slots.mjs`（`applySlotOps`、`mergeDirtyRanges`）、`lk2-patch.mjs`（`patchNodeIds` 5B 原位补丁、`patchFrameAndViewport`、90 键 `STYLE_FIELD_KEYS`） | 已合入；`test/ir` 模块自测全绿（但同目录 `guards.test.mjs` 的 LICENSE CRLF 断言在 LF 环境受 `.gitattributes` 影响，见 §4.4）；运行代码无 `node:` 导入。`viewF32` 等须传 `sec.index` 而非 `sectionType` |
| `src/runtime/`（7 模块） | M20 | `templates.mjs`、`instances.mjs`、`dirty.mjs`（LAYOUT/GEOM/FIELD）、`geometry.mjs`（G0）、`slots-update.mjs`（`updateTextSlot` 定宽 L1 等）、`fallback.mjs`（三级回退与 1s >5 次 L3 熔断）、`metrics.mjs` | 已合入并有单测；尚未在浏览器 `mountIR` 全链路联测 |
| `src/lk2/`（4 模块） | M22（merge `abed457`） | `frame.mjs`（LK2 Full/Delta 编码、typed StyleRecord、`TextBundle`、5B 槽补丁）、`result.mjs`（`decodeLko2`、`readResultToSoA` 零每盒对象分配直读）、`session.mjs`（`Lk2Session`/`createLk2Session`，有界隔离 `tree_key` 池、`status=1` Full 重同步、`status=2` 抛错）、`style-font-id.mjs`（与 Rust 一致的 `font_metrics_id`） | 已合入并有 `test/lk2` 测试（外部基线在位时跑真实 wasm 往返）；尚未与 `mountIR` 集成 |
| `src/reconcile/`（3 模块） | M24（merge `786bafd`） | `skeleton.mjs`（HTML 词法/实体/inline style 安全解析与插值）、`reconcile.mjs`（`planReconcile`、`coalesceWrites` 同帧合并保留 flush 边界）、`snapshot.mjs` | 已合入并有 `test/reconcile` 测试；纯虚拟树操作，未接真 DOM 节点 |
| `src/ir-loader/`（5 模块） | M27（merge `0e855d9`） | `format.mjs`（冻结与扩展区段常量、`EXPECTED_SCHEMA_HASH` = `3303251327` = `0xc4e39d7f`）、`load-template.mjs`（`validatePackage`、`openTemplatePackage`、`openTemplateDescriptors`、`materializeStateOps`，未知扩展 `sectionType` 宽容忽略、已知区段严格校验）、`build-sections.mjs`、`patch-codec.mjs`、`index.mjs` | 已合入并有 `test/ir-loader` 测试；同基线树的 `reports/compiled-ir` 产物 45/45 模板装载实测全过（数据局限见 §4.3） |
| `src/text-l1/`（3 模块） | **M26（已合入，merge `c4d6edf`）** | `advance-cache.mjs`（`AdvanceCache`、kerning 索引与 compact kern 查询、advance resolver 适配）、`font-generation.mjs`（`FontGenerationController`、字宽 profile 哈希与字体代次守卫、ULP 容差）、`pen-run.mjs`（`penRun`/`planPenRun`/`measureSlotText`/`PenRunPlanner` 等字位 pen 推进规划） | 已合入基线（含评审修正 `2b3a03d`：修 kern origins、font epoch guards 与 resolver signatures）并有 `test/text-l1` 测试；尚未与 `src/runtime` 的 `updateTextSlot` 在 `mountIR` 中联测 `measureText=0` |
| `src/layout-scheduler/`（M28）与 `src/render-plan/`（M25） | M28 / M25（**已合入基线**：merge `80a7b2b`、`6fa2d4a`） | `src/layout-scheduler/scheduler.mjs`（G0/L2 路由与几何读同步 flush，含 round-3 评审修正 `soa isolation, zero-box commit and ops recovery`）；`src/render-plan/`（`batch-key.mjs`、`order.mjs`、`order-ib.mjs`、`visibility.mjs`，含 round-3 修正 pass 岛/zIndex/slot-span pool） | **已合入基线**并有各自 `test/layout-scheduler`、`test/render-plan` 测试；尚未在 M35 `mountIR` 全链路中联测 |
| `tools/harness/`（6 模块） | **M23（已合入，merge `fe3478a`）** | `gl-counter.mjs`（`buildGlCounterInitScript` 生成页面注入包装器，UI/other 分桶与 FBO/program/uniform/上传计数）、`domain-probes.mjs`（`buildDomainProbesInitScript` 包装 `WebAssembly.instantiate*` 的 `kernel_step` 与 canvas `measureText`）、`metrics-adapter.mjs`（`aggregateMetrics`/`summarizeValues`、`tierCounts` 归一）、`gate-checks.mjs`（`evaluateBudget`/`evaluateGate`/`evaluateRenderChecks`/`evaluateSampleValidity`，null/NaN/未知指标/不可达预算判 fail）、`fresh-bundles.mjs`（`verifyFreshBundles` sha256 与标记核验）、`clean-window.mjs`（排空、原子 `wx` 建锁、own token/pid 校验、`fs.renameSync` 释放、foreign chrome 闭包与 `windowValid` 计算） | **代码与纯 Node 单测已合入基线**（含评审修正 `1f7a97c`/`2275d68` 防假绿加固）；**尚未在真实 Chrome 上跑通端到端计时/像素正式门**（GL 包装开/关无损自检、`kernel_step` 精确 N 核对、负例有牙浏览器拒绝率、与 M34 正式窗联调均待实测） |
| `tools/compiler/` + `reports/compiled-ir/` | **M37（已合入，merge `ac4458a`）** | `compile-templates.mjs`（`compileAir1Package` 等 AIR1 编码器）、`from-m0a.mjs`（`compileM0aReportToAir1`、`loadM0aReport`、`writeCompiledIrArtifacts` 与 CLI 解析）；产物 `reports/compiled-ir/bin/{clash-royale,boxhead,brick-breaker,sheep-sheep}.air1` 与 `manifest.json` | 已合入基线。4 包共 45 模板 / 68 `SEC_SLOTS` / 19,600 B，`schemaHash` `0xc4e39d7f` 与 M27 一致、45/45 模板可装载；但**槽位偏移为 `synthetic-layout-v1` 合成值、`SEC_DRAW_PLAN` 与 `statePatch` 均为 0 记录**（见 §4.3），且 `manifest.json` 源 sha 在 LF 环境有红测（见 §4.4） |
| `tools/m0/` + `reports/m0a/` | M15 + M32 | `analyze.mjs`、`paths.mjs`（四级解析）、`template-scanner.mjs`、`skeleton.mjs`、`css-deps.mjs`；`reports/m0a/m0a-results.json` 与 `M0A-REPORT.md` | 已合入；4 游戏静态扫描报告齐全；M0a 判 `continue-component-ir`（带 Top-50 饱和警示） |
| `tools/m0b/` + `reports/m0b/` | M19 + M39（测试 LF） | `run-probe.mjs` CLI、`lib/` 探针/归因/分类/slot/服务/报告模块；产物 `runtime-clash-royale.json`、`runtime-boxhead.json`、`M0B-RUNTIME-REPORT.md` | 已合入；原版 Chrome clash 18/18、boxhead 15/15 PASS；非计时门、无 `windowValid` |
| `prototypes/batch/` + `tools/m1/` + `reports/m1/` | M21 | WebGL2 矢量实例批 A 原型与运行器；`reports/m1/batch-prototype.json`、`BATCH-PROTOTYPE-REPORT.md` 与 `dpr1`/`dpr2` 各 6 张 PNG | 已合入；原型 draw=6 达标，像素 `maxDelta` 186/166 被 ADR-014 判未达标（见 §3 发现 3） |
| `test/smoke.test.mjs` | M10 + M31 + M40 | 校验包配置、锁定清单、`.gitignore`、13 篇文档白名单（`09/10/11` 存在则非空）、ADR-001～020 齐全与统一锚点、`AGENTS.md` §5A 规范 | M40 版已合入基线 |
| `audit-lab/`（独立目录/内层 git） | M18 + M30 + **M38（已合入 merge `9d5137b`）** | 零依赖静态站；`tools/refresh.mjs`（M38 加入 `tools/lib/extra-reports.mjs` 多报告白名单收集，生成顶层 `m0b`、`experiments` 并写入 `data/raw/m0b/`、`data/raw/experiments/`）+ `tools/build.mjs`；预置 `data/report.json` 与 `data/raw/` 已随 M38 提交；M30 UI `index.html`/`app.css`/`app.js` | 代码与预置 `data/` 均已合入本地 `tower-base`（M38 分支下 `npm test` 实测 **34/34 绿**；远端 `Fzcpp/audit-lab` 同步由 Chief 决定）。`data/report.json` 中 M0a `done`、M0b `status:"pending"` + `evidenceStatus:"measured"`（33/33 步骤）、M1 `status:"pending"` + `evidenceStatus:"partial"`（批原型已测 + mountIR pending）。**当前 `app.js` UI 仍只渲染 M0a 明细视图与 `phases` 卡片，无 M0b/M1 专属 UI 页面**（详见 `../audit-lab/README.md`） |

---

## 3. 三大实测发现摘要（对架构投入方向的直接影响）

### 发现 1：组件源码模板在运行时高命中——可解析元素节点 `componentMatched` 权重 clash 98.74%、boxhead 100%【实测】

- **数据事实**（来源 `reports/m0b/`，详见 `11-EVIDENCE-LEDGER.md` §3.4 与 ADR-013）：
  - `clash-royale`：全程 `innerHTML` **364** 次，其中 **35 次（9.62%）是空串清空**；可解析 **329** 次、元素节点权重 **1901**。`exactComponent` 114 次 / 228 节点（写入 31.32% / 节点 11.99%），`componentExtension` 213 次 / 1649 节点（写入 58.52% / 节点 86.74%），`tagExtension` 2 次 / 24 节点（0.55% / 1.26%，`setCrowns` 内联 SVG），**`unmatched` = 0**。**`componentMatched` 合计 327 次写入（89.84%）/ 1877 节点（98.74%）；`anyTemplateMatched` 329 次 / 1901 节点（写入 90.38%、节点权重 100%）**。
  - `boxhead`：全程 `innerHTML` **134** 次，其中 **80 次（59.70%）不可解析为子元素树**（10 次空串清空 + 70 次纯文本写入 `BH.seg`）；可解析 **54** 次、节点权重 **160**，全部命中组件形态：`componentMatched` **54/54（100% 可解析写入、100% 节点权重）**，占总 `innerHTML` 写入 40.30%（`exactComponent` 47 次 / 128 节点，`componentExtension` 7 次 / 32 节点）。
- **架构含义**（ADR-013 已正式吸收）：
  1. `templateSourceId` 组件 IR 主键在运行路径上得到实证支持；模板命中统计必须按 **双分母报告**（占全部写入与占可解析节点权重同时给）。
  2. **`componentExtension` 是一等覆盖形态**：213 次中 **200 次是条件插值多出同级元素的 insertions（`span.rarity` / `span.key`），13 次是 `detail-stat` 列表展开**——对应变体（`variantId`）与列表槽能力。M24 reconcile 已支持 FragmentSlot/条件处理，M35/M37 后续补真实模板参数时也必须用变体/列表槽表达；若特定 `variantId` 组合爆炸导致体积或冷挂载超门，按 ADR-013 可推翻条件局部降级为局部 keyed reconcile 并记录范围。
  3. `boxhead` 59.70% 的 `innerHTML` 是清空或纯文本替换，DOM 桥需保留轻量「清空容器」与「纯文本替换」路径。

### 发现 2：同值短路红利巨大——稳态 10s 内近 90% 的样式变量写与 99%+ 的文本写是重复值【实测】

- **数据事实**（`clash-royale` 稳态 `battle-steady-sample` 实测 10035ms，按每帧 10 次 `--p` 反推约 **502 帧**）：
  - `style.setProperty('--p', ...)`：**5020 次写，只有 505 次值变化**（89.94% 未变）；
  - `textContent`：**2008 次写，只有 13 次字符串变化**（99.35% 未变）；即便字符串未变，原生 setter 仍替换了文本节点——MutationObserver 该段记录 `addedTexts=2008 / removedTexts=2008`；
  - `classList.toggle`：**4518 次写，0 次类值变化（100% 同值 toggle）**；
  - 全程 `clash` `innerHTML` **364/328**（35 空串）、`textContent` **3140/67**（unchanged 3073）、`classList` **6699/126**（`toggle` 6581/13）、`style.setProperty` **7309/650**（`--p` **7230/571**）、`setAttribute` **231/209**；`boxhead` 全程 `innerHTML` **134/130**（textOnly 70、emptyClear 10）、`textContent` **58/38**、`setAttribute` **60/58**（游戏内 HUD 有自身 `set()` 节流，10s 仅 20/20 次 textContent，准星 `style.transform` 产生 64 次 style 属性变更）。
- **附带源码实证**：`clash` 单次 `open-deck` 产生 **96 次 `innerHTML`、86 次 `createElement`、86 次 `appendChild`**——`openDeck()`（`games/clash-royale/src/main.ts:242-245`）先调 `renderDeck()`，再调 `showScreen("deck")`，后者（`:218-230`）又调一次 `renderDeck()`，同帧把卡组 DOM 重建两轮。
- **架构含义与边界（ADR-013 第 4 条）**：「写前比较、同值跳过标脏与提交」作为 L1/L2 公共前置能力优先落地，配合 M24 `coalesceWrites` 合并 `openDeck` 同帧双写。但必须同时记住：① 探针 `innerHTML` 的 `changed` 是「与上次写入字符串比较」而非真实 DOM 子树 diff；② **写入次数削减 ≠ 帧耗时下降百分比**——真实 `frameMs`/`syncMs` 收益必须在 M1/M2 `windowValid=true` 干净窗实测。L1/L2 优先级同时看「写入次数占比」与「实际变化占比」（clash L1 调用 56.74% / L2 变化 64.98%；boxhead L2 变化 91.18%，按游戏差异分流）。

### 发现 3：矢量实例批 A 把 draw 降到 6、上传压到 112 B，但像素尖刺被 ADR-014 明确留门【原型实测】

- **数据事实**（M21 原型，390×844，Chrome 159 headless，AMD Radeon D3D11 硬件 GPU）：
  - 32 个数据槽（208B stride，声明 13 个 `vec4` + `a_pos`，active 11）+ 2 个 stencil 模板实例；`32×8 RGBA32F` 参数纹理 init `texImage2D` 1 次、运行期 `texSubImage2D` 0 次；`clipSetId` intern 为 `0/1/2` 三档、3 个邻接 run（26 / 3 / 3）。
  - 每帧 GL draw calls **6**（3 数据 instanced draw + 3 stencil 模板 draw，原型自定 ≤10 目标达成）、`useProgram` **1**、每帧 `bindFramebuffer` / `uniform*` **0 / 0**、稳态无脏 `bufferSubData` **0 / 0**；单帧更新只发 **7 次 `bufferSubData` / 112 B**（整缓冲 7072 B 的 1.58%，上传字节减少约 98.4%）。
  - K=200 同槽往返更新均摊 JS **0.1060ms（DPR1：write 0.0515 + submit 0.0545）/ 0.1150ms（DPR2）**——含 GL 包装计数与多次 `performance.now()`，且是整场景批更新，**非无插桩单槽 L1，不能冒称满足 ≤0.05ms 硬门**。
  - 与同机 Chrome 渲染 `fixture.html` 的像素差：`delta>4` 比例 **DPR1 0.0185%（61 px）/ DPR2 0.0066%（87 px）**，blobs **21 / 5**，最大连通块 **17px / 35px**，`diffAny` **18.16% / 17.90%**（渐变内部 `>4` 为 0、`maxΔ≤1`，`diffAny` 主要是 ≤1 灰阶取整差）；**但 `maxDelta` 达 186 / 166**。
- **机制分析（源码核对，详见 `11-EVIDENCE-LEDGER.md` §4.4）**：
  - 原型 stencil 模板与基线 `setClip`（`renderer.js:4498-4515`）一样对每个 shape 做 `stencilOp(KEEP, KEEP, INCR)` 递增，片元 `if (a <= 0.0) discard` 在 **4×MSAA 下逐样本判定**（不是整像素中心 1-bit 硬写）。
  - 尖刺集中在 `clipContainers`（占 DPR1 `>4` 像素 41/61、DPR2 **87/87 = 100%**）的高对比亮青/青绿/紫色块被圆角裁剪的边缘：最大连通块 bbox `[201,418..205,430]` 落在外层 `.bar` 亮青条（`#6fe3c4`）与深蓝背景的裁剪交界处。**4×MSAA 的 stencil 覆盖量化粒度 0.25（五档）+ SDF 圆角公式与 Skia 解析覆盖的相位差**，在前后景 RGB 差 150–220 处放大成高对比像素差（精确各因子占比【未证实待验】专项拆解，候选方向亦见 ADR-014）。
- **架构含义（严格按 ADR-014 / ADR-009）**：
  1. 矢量批直绘主路径**保留，绝不回退通用 FBO `runCache` 段缓存**。
  2. **像素门明确未达标（ADR-014 第 3 条）**：禁止拿 `0.0185%` 或「主体接近」放行，禁止把 0.1060ms 去插桩估算后写成「0.05ms 达标」。先对齐基线 stencil 模板语义做 `irVsOld` 实测，再攻 `vsChrome` 双 DPR 门。

---

## 4. 进行中工作看板与合并红线

> **状态声明**：本表快照基线为 `tower-base-20261224` = **`c134922`**（含 M25 `6fa2d4a`、M28 `80a7b2b`、M42 `144557b` 与 M45 `c134922` 合入）。**状态截至 2026-12-24 本批刷新，实时状态以 Tower `tower.missions` 与 `git log` 为准。**
>
> Tower 在本批文档编写过程中高速合并了多批任务，M40 README/`AGENTS.md` §2B.4 和任务简报里较早的「进行中名单」反映各自写入时点；本文已按 `c134922` 统一重核。

### 4.1 代码与实验任务逐项核对表（M22–M39 全集）

| 任务 | Scope（相对 worktree） | 基线合入状态 | 分支最新提交 / 未提交现场 | 本文定格状态（含简报早期口径对照） | 解锁的下游 / 贡献 |
|---|---|---|---|---|---|
| **M22** LK2 直写会话 | `audit/src/lk2/**`、`audit/test/lk2/**` | **已合入**（merge `abed457`） | 已在 `src/lk2/` | **已合入基线**（简报早期「已提交」） | L2 布局 `kernel_step` 编解码会话；供 M28、M35 |
| **M23** M0b harness | `audit/tools/harness/**`、`audit/test/harness/**` | **已合入**（merge `fe3478a`，含 `1f7a97c`/`2275d68` 评审防假绿加固） | 已在 `tools/harness/`（6 模块） | **已合入基线（纯 Node 层）**（简报早期「评审中」） | 真实 GL 计数、`kernel_step`/`measureText` 探针、gate 防假绿、clean-window；待浏览器实测 |
| **M24** keyed reconcile | `audit/src/reconcile/**`、`audit/test/reconcile/**` | **已合入**（merge `786bafd`） | 已在 `src/reconcile/` | **已合入基线**（简报早期「评审中」） | `planReconcile`、`coalesceWrites`；供 M36/M35 |
| **M25** render-plan 合批规划 | `audit/src/render-plan/**`、`audit/test/render-plan/**` | **已合入**（merge `6fa2d4a`） | 已并入 `src/render-plan/`（含 round-3 修正 `dd709de`/`8933d31`） | **已合入基线**（简报早期记「P1 返工中」；后续实时状态以 `git log` 与 Tower 为准） | `batchKey`、绘制序/pass 岛切批、order IB 与脏区间提交；**M35 渲染合批的直接前置依赖** |
| **M26** Text L1 advance 表与 pen | `audit/src/text-l1/**`、`audit/test/text-l1/**` | **已合入**（merge `c4d6edf`，含 `2b3a03d` 修正） | 已在 `src/text-l1/` | **已合入基线**（简报早期「开发中」） | advance 缓存与 pen 规划；供 M35 TextSlot L1 |
| **M27** AIR1 loader | `audit/src/ir-loader/**`、`audit/test/ir-loader/**` | **已合入**（merge `0e855d9`） | 已在 `src/ir-loader/` | **已合入基线**（简报早期「接续中」） | AIR1 装载；M35/M37 已可互测 |
| **M28** 局部布局调度器 | `audit/src/layout-scheduler/**`、`audit/test/layout-scheduler/**` | **已合入**（merge `80a7b2b`） | 已并入 `src/layout-scheduler/`（含 round-3 修正 `7144bee`/`beb6844`） | **已合入基线**（简报早期「已提交评审中」） | G0/L2 路由与几何读同步 flush；M35 布局闭环直接前置 |
| **M29** 8 组差异离线夹具 | `audit/cases/baseline-divergences/**`、`audit/tools/repro/**`、`audit/test/repro/**` | **否** | 分支领先 **1 commit**，tip **`6dd0faa`**（离线夹具/runner/纯 Node 测试）；Tower status=`active`（tasks 5/5 done） | **分支已提交待合并（未合入基线）**（简报早期「接续开发中」；M43 刷新 `08` 时未落盘故 `08` 仍记接续中） | A1–A8 离线复现夹具；解锁 M33 浏览器双跑 |
| **M33** 8 组差异 Linux 实测 | `audit/reports/divergences/**`、`audit/tools/repro/run-live/**`（工作区另有 `test/repro-live/`） | **否** | 分支领先 **0 commits**；wt-33 有未跟踪 `audit/test/repro-live/`、`audit/tools/repro/`；Tower status=`active`（0/6 tasks） | **开发中（有在制未提交文件）**（与简报一致） | 原生 Chrome vs typora 双跑，回填 `confirmed` / `not-reproduced` / `fixture-invalid` |
| **M34** M0b 干净窗四块基线 | `audit/tools/bench-baseline/**`、`audit/test/bench-baseline/**`、`audit/reports/baseline/**` | **否** | 分支领先 **0 commits**；wt-34 有未跟踪 `audit/tools/bench-baseline/`、`audit/test/bench-baseline/`；Tower status=`active`（**tasks 1/6 done**，简报早期为 0/6） | **开发中（已有部分任务完成与在制文件，尚未提交分支，基线报告未出）** | `c8b2f04` 含 `#254` 后 `windowValid=true` 四块切屏基线（预期 `reports/baseline/c8b2f04-four-blocks.json`） |
| **M35** `mountIR` 端到端原型 | `audit/prototypes/mountir/**`、`audit/tools/mountir/**`、`audit/test/mountir/**`、`audit/reports/mountir/**` | **否** | 分支领先 **0 commits**；wt-35 有未跟踪 `audit/prototypes/`、`audit/reports/mountir/`、`audit/test/mountir/`、`audit/tools/mountir/`；Tower status=`active`（0/6 tasks） | **开发中（已有在制原型/测试/报告目录文件，尚未提交分支）** | 端到端 `mountIR`（预期 `reports/mountir/mountir-results.json`）；解锁 M1 四维门实测 |
| **M36** DOM 桥懒节点与钩子 | `audit/src/dom-bridge/**`、`audit/test/dom-bridge/**` | **否** | 分支领先 **1 commit**，tip **`89c00b9`**（DOM bridge guards、懒 `UINode` 工厂、computed cache、innerHTML reconcile、W3C 事件）；Tower status=`active`（6/6 tasks done） | **已提交分支待合并（未合入基线）**（简报早期「开发中」） | 懒 `UINode`、事件/dataset 守卫与 M24 对接；解锁 M2 opt-in |
| **M37** 离线 AIR1 编译器 | `audit/tools/compiler/**`、`audit/test/compiler/**`、`audit/reports/compiled-ir/**` | **已合入**（merge `ac4458a`；LF manifest 修复随 M45 `c134922` 合入） | 已在 `tools/compiler/` 与 `reports/compiled-ir/` | **已合入基线**（简报早期「开发中/接续」）；`manifest.json` LF 哈希问题已由 M45 修复（见 §4.4） | M0a → AIR1 初步编译器；后续须替换合成槽偏移并补 `statePatch`/`drawPlan` |
| **M38** `audit-lab` 多报告接入 | `audit-lab/tools/**`、`audit-lab/test/**`、`audit-lab/DATA-CONTRACT.md`、`audit-lab/README.md`、`audit-lab/data/**` | **已合入**（merge `9d5137b`） | 已在 `audit-lab/`（含 `extra-reports.mjs`、34 项测试、刷新后的 `data/`） | **已合入本地 `tower-base`**（简报早期「开发中」）；远端 `Fzcpp/audit-lab` 推送由 Chief 决定 | 数据层已收 M0b/M1 到 `data/`；前端 UI 专属 M0b/M1 视图尚未实现 |
| **M39** M0b LF 测试与 `.gitattributes` | `audit/test/m0b/**`、`audit/.gitattributes` | **已合入**（merge `a6ff879`） | 已在基线 | **已合入本地 `tower-base`**（简报早期「评审中」）；但全局 `eol=lf` 连带暴露了 `LICENSE` CRLF 断言冲突（§4.4） | M0b 报告测试 LF 规范化与 `.gitattributes` |

### 4.2 文档刷新任务（M40–M44）状态

| 任务 | Scope | 基线 `c134922` 状态 | 说明 |
|---|---|---|---|
| **M40** | `README.md`、`AGENTS.md`、`test/smoke.test.mjs`、`DECISIONS.md` | **已合入**（merge `6d2dca0`） | 13 篇文档白名单、ADR-001～020 已生效 |
| **M41** | `00`、`01`、`02` | **已合入**（merge `8bd496c`） | `00/01/02` 已刷新合入 |
| **M42** | `03`、`04`、`05` | **已合入**（merge `144557b`，提交 `71c232b`） | `03/04/05` 刷新已合入基线 |
| **M43** | `06`、`07`、`08` | **已合入**（merge `fe0c47d`） | 06/07/08 刷新已生效 |
| **M44**（本任务） | `09`、`10`、`11`、`audit-lab/README.md` | 本任务提交评审后合入 | 新建 `09/10/11` 并增量更新 `audit-lab/README.md`（基于 M38 已合入的 README 修改，对基线零冲突） |

### 4.3 M27 loader 与 M37 编译器 AIR1 对接现状（ADR-019 + 同基线实测）

ADR-019 已合入批准，`src/ir-loader`（M27）与 `tools/compiler`（M37）现**都已合入同一棵 `tower-base` 树**（下文互测数字在 `c4d6edf` 实测，其后 M45 仅做 LF 规范化修复，`c134922` 下装载行为一致）。

- **冻结区段**（严格 `02` §8.4）：`SEC_ENV_BIND=0x0001`（32B）、`SEC_STRINGS=0x0002`（stride 0，`buildStringsSection`/`decodeStringPool` UTF-16 池）、`SEC_TEMPLATES=0x0003`（32B，8×u32）、`SEC_NODES=0x0004`（32B，8×u32）、`SEC_SLOTS=0x0005`（32B，8×u32）、`SEC_DRAW_PLAN=0x0006`（16B）、`SEC_STATE_PATCH_DIR=0x0007`（16B）、`SEC_STATE_PATCH_OPS=0x0008`（16B entry：`@0` slotByteOffset、`@4` valueType 1..6、`@8` 8B 内联值、`@12` 填 0）、`SEC_STYLE_POOL_F32=0x000F`（stride 4）、`SEC_STYLE_POOL_U32=0x0010`（stride 4）。（`0x0011`–`0x0013` 已分配给 LK2 区段，不可挪用。）
- **扩展区段**：`SEC_STYLE_POOL_U16=0x0014`（stride 2，`viewU16`）/ `SEC_STYLE_POOL_U8=0x0015`（stride 1，`viewU8`）；`SEC_TEMPLATE_EXT=0x0020`（stride 48 = 12×u32，与 `SEC_TEMPLATES` 1:1 同序，8 个 ByteOffset/Length 相对各自 `SEC_STYLE_POOL_*` 区段数据起点）、`SEC_SLOT_META_EXT=0x0021`（stride 20 = 5×u32，与 `SEC_SLOTS` 1:1 同序，`targetTypeEnum` 1=f32/2=u32/4=u16/5=u8，`extFlags` bit0 HAS_MIN/bit1 HAS_MAX，`minBits/maxBits` 为 f32 位型）、`SEC_STATE_META_EXT=0x0022`（stride 8 = 2×u32，`[stateId, reserved=0]`，与 `SEC_STATE_PATCH_DIR` 1:1 同序）。
- **loader 校验与 `templateId` 语义**：对不认识的扩展 `sectionType` 宽容忽略；对识别区段严格校验 `elementStride`、`byteLength = elementCount × stride`、越界与 1:1 `elementCount` 相等。已合入 `load-template.mjs` 中 `templateId` 是模板条目的 u32 标识字段（`openTemplatePackage(bytes, { templateId })` 按 `m.templateId === opts.templateId` 做 `findIndex` 找首个匹配；`templateIndex` 才是目录顺序下标；`templateKeyU32` 是独立的 u32 查找键）。
- **同基线纯 Node 实测结果**（本文在临时目录用 `git archive c4d6edf audit/src audit/reports/compiled-ir` 解出同一棵树的代码与产物实测）：
  - 4 个 `.air1` 包合计 **19,600 B**（clash 6,288 / boxhead 8,832 / brick 3,004 / sheep 1,476），共 **45 个模板**（`SEC_TEMPLATES` = 11/24/8/2）、**68 条 `SEC_SLOTS`**（28/24/11/5）；所有包头 `schemaHash` 均为 **`0xc4e39d7f`（`3303251327`）**，与 `src/ir-loader/format.mjs` 的 `EXPECTED_SCHEMA_HASH` 完全一致。
  - 用同树 M27 `openTemplatePackage` 按 `templateIndex` 逐模板装载，**45/45 全部成功、0 抛错**（字节布局契约打通）。
  - **渲染前必须解决的产物占位（来源 `manifest.json` 自述）**：① `slotOffsetsMode = "synthetic-layout-v1"`，槽位字节偏移是按 TypedArray 游标确定性分配的**合成偏移**（M0a 报告只有桶计数、无实测 CSS 字段偏移），不是真实实例字段偏移；② `SEC_DRAW_PLAN` 以 `elementCount = 0` 产出（无预烘原语）；③ `SEC_STATE_PATCH_DIR` / `SEC_STATE_PATCH_OPS` / `SEC_STATE_META_EXT` 均为 **0 记录**（装载后各模板 `states.length = 0`）。因此当前编译产物是**容器结构与装载闭环验证品**，尚不能直接驱动正确的组件像素渲染。

### 4.4 基线 LF 契约修复记录（历史教训；已由 M45 修复合入 `c134922`）

- **当前状态（已修复合入）**：两项 LF 契约冲突已由 **M45** 修复并合入 `tower-base-20261224`（merge **`c134922`**，提交 **`165ce79`** `fix(audit): normalize LF for LICENSE guard and M0a report sha256`）。在 `c134922` 干净 LF 检出（`git archive` 到临时目录并建立同级 `games`/`typora-wt-audit` 标准 sibling 拓扑）下实测全量 `node --test` 为 **486 tests / 486 pass / 0 fail / 0 skipped**（标准 sibling 拓扑下 0 skip）；在腾讯云 Linux 标准 sibling 拓扑下亦已实测通过（同报 0 fail）。无外部兄弟目录的独立快照下，依赖外部目录的测试按设计 `t.skip`（实测 486 tests / 464 pass / 0 fail / 22 skipped）。
- **历史问题背景（留作教训，无需重做）**：M39 合入 `audit/.gitattributes`（`* text=auto eol=lf`）与 M37 合入 `tools/compiler` 后，中间基线（如 `c4d6edf`）曾在 LF 干净检出下出现 2 项红测：
  1. `test/ir/guards.test.mjs` 曾硬编码断言 `audit/LICENSE` 为 4694B CRLF（与 `typora-wt-audit/LICENSE` 逐字节相等），与 `eol=lf` 下 `LICENSE` 变为 4563B LF 冲突；
  2. M37 初始提交的 `reports/compiled-ir/manifest.json` 曾记录 CRLF 版 `m0a-results.json` 原始字节 sha256（`06d13739…`），与 LF 源字节 sha256（`4c6826c7…`）不一致。
  - M45 修复方式正是此前上报建议的方向：对 LICENSE 断言和 `loadM0aReport`（`from-m0a.mjs` 中改为读取后经 `normalizeReportBytesLf` 规范化再计算字节与 sha256）统一做 LF 规范化。**教训**：凡做跨平台哈希、行字符串比较或「逐字节一致」断言，读取端必须先 `.replace(/\r\n?/g, '\n')` 规范化，绝不能依赖 Windows 工作区恰好是 CRLF 或 LF。

---

## 5. 关键依赖链与未来 6 步行动序

### 5.1 依赖关系图（基于 `c134922` 已合入现状）

```text
【已合入基线】M14 src/ir、M20 src/runtime、M22 src/lk2、M24 src/reconcile、M27 src/ir-loader、
              M26 src/text-l1、M25 render-plan（merge 6fa2d4a）、M28 调度器（merge 80a7b2b）、
              M23 tools/harness、M37 tools/compiler（初步占位版）+ M39/M45 LF 基座（merge c134922）
   │                                         │
   ▼                                         ▼
第 1 步（已完成）：基线 LF 清理（M45）     第 3 步：像素尖刺根因治理（stencil 覆盖差）
与 M25/M28/M42 模块合并全部就位           + 真实字段偏移/预烘 drawPlan/statePatch
   │                                         │
   ▼                                         ▼
[M34 干净窗四块基线（开发中）+ M23 harness 浏览器自检] ──→ 第 5 步 M1 正式干净窗四维硬门验收
[第 4 步：M35 mountIR 组装上述已合入模块] ─────────────────┘
[M29 离线夹具（分支已提交待合）] ──→ [M33 8 组双跑实测（开发中）] ──→ P0 行为修正输入
[M36 DOM 桥（分支已提交待合）] + 已合入 M24 reconcile ──→ 第 6 步：M2 真游戏 opt-in（clash + boxhead）
（后续并行：M46 看板 M0b/experiments UI 扩展分支开发中，实时以 Tower 为准）
```

### 5.2 未来 6 步行动序

**第 1 步（已完成）：基线 LF 清理与 M25 render-plan、M28 调度器、M42、M45 合入**
- 实际已完成结果：
  - M45（merge `c134922`）已完成 `guards.test.mjs` LICENSE LF 规范化与 M37 `loadM0aReport` 源 JSON LF 规范化，`c134922` 在标准 sibling 拓扑下全量 `npm test` 为 **486 pass / 0 fail / 0 skip**；
  - M25 render-plan（merge `6fa2d4a`，squash 提交 `8933d31`）与 M28 调度器（merge `80a7b2b`，squash 提交 `beb6844`）均已合入基线（原分支提交 `dd709de`/`7144bee` 为压缩合并前的分支原始提交，不直接在 `tower-base` 祖先链里，引用基线 commit 时用 `8933d31`/`beb6844` 或 merge SHA）；M42 文档（merge `144557b`）亦已合入。
- 保持核查项：`src/**` 运行模块持续无 `node:` 导入与 `TextEncoder` 依赖；外层 `git ls-files --stage audit audit-lab` 持续无 `160000`。
- **后续下一步重点**转向尚未完成的 **M29/M33（8 组夹具合入与实测）、M34（干净窗四块基线）、M35（`mountIR` 闭环）、M36（DOM 桥合入与接入）、M46（看板新分区扩展）以及像素 `maxDelta` 尖刺收敛**（详见第 2–6 步）。

**第 2 步：拿到 M34 干净窗四块基线、M23 harness 浏览器自检与 M33 八组差异实测**
- 内容：
  - M34：用已合入的 `tools/harness/clean-window.mjs` 与 `gl-counter` 在 `c8b2f04`（含 `#254`）跑 `windowValid=true` 四块切屏（390×844、DPR=1，冷 15 / 稳 30 样本、ABBA），记录 `frameMs`、`Lp/K/C/D`、`prepMs`、`syncMs`、`row.t`、`wallToSettled`、GL 计数、实时 backdrop 数与 pre/post 探针漂移，落盘 `reports/baseline/c8b2f04-four-blocks.json`。
  - M23 配套实测：在浏览器环境完成 GL 包装开/关无损自检（停稳 `delta>4=0/maxDelta≤2`、盒 ≤0.5px）、`kernel_step`/`measureText` 包装精确计数核对、负例有牙（`fake-noop`、`fake-render-break` 位移、null/未知预算、native 不足）100% 拒绝，以及 ≤0.05ms 批摊薄计时标定（`06` §8 M0b 门）。
  - M33：基于已合入的 M29 离线夹具在授权腾讯云 Linux 环境做原生 Chrome vs typora `c8b2f04` 双跑，逐条回填 `confirmed` / `not-reproduced` / `fixture-invalid`（按 ADR-018 远端结果用于功能/像素/跨平台对照，不直接当本机 `chrome.lock` 正式性能基线）。
- 验收标准：`windowValid=true` 四块账本落盘可复算、负例有牙浏览器实测全过；M33 `results.json` 落盘并与 audit 新模块自身缺陷分开归因。

**第 3 步：像素 `maxDelta` 尖刺治理与 M37 编译产物去占位**
- 内容：
  - 渲染侧：针对 ADR-014 留门的 `maxDelta=186/166`，定量分离 4×MSAA stencil 0.25 覆盖档位与 SDF 圆角距离公式对边缘覆盖的贡献，在已对齐基线 `setClip` 语义的前提下先做 `irVsOld` 两臂停稳对拍（`delta>4=0/maxDelta≤2`），再按官方口径做 `vsChrome`（`paintMax=0.005/blobMax=16/inkMassMax=0.15/inkMax=0.5`、盒 ≤0.5px、DPR1/2 双测）；若 MSAA stencil 确实不可调和，按 ADR-009/014 可推翻条件做局部覆盖方案评审并记新 ADR，**绝不回退 FBO 段缓存、绝不降 `inkMassMax` 或 DPR**。同步收敛选中卡/胶囊描边 AA 并补齐文字/纹理批 B 与离屏效果策略。
  - 编译侧（M37 迭代）：接入 Editor 预烘或离线闭包计算，用**真实字段偏移**替代 `synthetic-layout-v1`，补齐 `SEC_DRAW_PLAN` 原语与 `statePatch` 记录（不再 0 记录）。
- 验收标准：受控夹具双 DPR 下 `irVsOld` 与 `vsChrome` 均达硬门；编译出的靶子包包含真实字段偏移与非空绘制/补丁表。

**第 4 步：M35 `mountIR` 端到端组装与 L1/L2 闭环**
- 内容：M35 把已合入的 M27 loader、M20 实例池与槽更新（同值短路、三通道脏队列）、M22 `Lk2Session`、M26 `src/text-l1`（advance 缓存与 pen 规划）、M24 reconcile 与合并后的 M28 调度器、M25 render-plan 及治理后的批渲染组装成显式 `mountIR(templateId, slotsData)`；接入 M23 `kernel_step`/`measureText`/GL 探针输出 `tierCounts`；L2 布局严格每次新 `alloc`、有界隔离 `tree_key` 池、不改只读 IR 缓冲。
- 验收标准：原型纯 Node 契约测试 + 浏览器冒烟 0 `pageerror`；定宽数值 HUD L1 的 `kernel_step` 与 `measureText` 实测增量均为 0；回退按显式 `reasonCode` 进 `TierController` 并产生正确 `tierCounts`。

**第 5 步：M1 四维硬门正式干净窗验收**
- 内容：按 `06` §2.3 / §7 / §8 跑 `m1-hud-l1-slot-burst`、`m1-cold-mount-prototype` 与场景轨迹，DPR1/2 双测（独立 context 或显式 resize 回读 backing store，保持 `maxRenderScale=2 / maxPixels=2200000`）：
  - 冷挂载峰值 `frameMs ≤20ms`（同报 `syncMs`、`row.t`、`wallToSettled`）；
  - 定宽数值 HUD L1：`kernel_step=0`、`measureText=0`、单槽 JS `≤0.05ms`（无插桩批摊薄 + 校准口径）；
  - 盒 `≤0.5px`（`onlyReference=0`、`onlyAdapted=0`）、官方 Chrome golden `vsChrome` 四项像素门、内部 `irVsOld` `delta>4=0 / maxDelta≤2`；
  - GL draw（剔除 Three，`uiPassDepth`）：对战无 backdrop ≤40、2 实时 backdrop ≤120、卡组预烘 ≤45 / 实时 ≤100；卡组滚动 `drawMs` 均值实时 ≤2.2ms / 预烘 ≤1.0ms（同报 `gpuMs` 与帧间隔 p95）；
  - 靶子公开交互用例 100%、负例有牙 100% 拒绝、`windowValid=true` 全字段满足。
- 验收标准：全项同时通过才判 M1 Go；任一不过按 §6 修补或两轮后收缩。

**第 6 步：M2 真游戏 opt-in 接入 DOM 桥（首选 `clash-royale` + `boxhead`，备选 `brick-breaker`）**
- 内容：通过外置 opt-in 开关挂载，不改 `games/*` 源码与根仓 gitlink（H1/H8）。合入并使用 M36 DOM 桥（懒 `UINode`、完整 `dataset` 六 trap、事件与 computed cache）+ 已合入 M24 `planReconcile`；未覆盖子树按 L2/L3 回退并计 `tierCounts`；DOM 行为细节吸收 M33 实测结论。
- 验收标准（全部 `windowValid=true`）：冷卡组峰值 `frameMs ≤20–25ms` 且 `wallToSettled ≤40–50ms`（同报 `row.t` 对照历史 115.7ms，按 `06` §2.3 解释区间）；P0 行为对拍 100%、9 款 `pageerror=0`（无新增非 favicon 404 与未捕获 rejection）；负例 1s 内第 6 次 L3 起 `pinnedToL3=true` 不再尝试 IR 且离屏清除；回退探测实测 O(变更槽数)（空变更集 0 次循环体执行）。

---

## 6. 止损收缩准则（严格引用 `06` §8、ADR 与 `00` §6）

> 所有收缩与路线变更若改变 `00` 已冻结的边界/数字，必须先记 [`DECISIONS.md`](DECISIONS.md) 并经 Chief/用户裁决；`inkMassMax=0.15`、盒 `≤0.5px`、`paintMax=0.005`、DPR 默认策略（`maxRenderScale=2 / maxPixels=2200000`）在任何收缩方案中都**不得下调**。

| 触发场景 | 门规则 / ADR 出处 | 强制止损 / 收缩动作 | 严禁事项 |
|---|---|---|---|
| **M0a 覆盖率 `<50%`** | `00` §4；`06` §8；ADR-005 | **收缩为「`innerHTML` reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线**，保留 SoA 实例合批与属性脏收敛底座 | 拿 `tagShapeKey` 或非保守权重过关 |
| **M0a 覆盖率 `50% ≤ p < 60%`（灰区）** | `00` §4；`06` §8 | 输出权衡报告交 **Chief/用户裁决** | agent 自行宣布通过/砍掉；裁决前大规模扩 IR |
| **M0b 窗口反复 `windowValid=false`** | `06` §4.3、§8 | **停止一切性能结论输出**，留档 `outerMeta` 排查并发与负载后重跑 | 拿脏窗更新账本（26.1fps `preChromeCount=16` 教训）；删差样本/加跑探针挑绿；拿远端非计时环境数字冒充本机干净窗 |
| **M0b 包装器/探针不合格或 `#254` 后成本剧变** | `06` §8 M0b 行 | 包装器测不到真实计数或改变像素/盒 → 先在 M0b 内修好；`#254` 后 backdrop 成本若结构性飙升写入 `DECISIONS.md` 评估预算 | 包装未过无损自检就报 GL 门；未经 Chief/用户裁决擅改 M1 硬门数值 |
| **`componentExtension` 变体组合爆炸** | ADR-013 可推翻条件 | 特定高频条件插入降级为**局部 keyed reconcile** 保留外层 `componentMatched`，记录降级范围 | 为追 `exactComponent` 比例无限膨胀 `variantId` 致包体/冷挂载失控 |
| **M1 L1 `kernel_step>0` 或 `measureText>0`** | `06` §8 M1 行 | 在 M1 内修槽位补丁直写与 advance 缓存/字体代次路径 | 放宽 `kernel_step`/`measureText` 门或换标签过关 |
| **M1 冷挂载 >20ms 或 GL 计数超门（前两轮）** | `06` §8 M1 行 | 缩减每实例 draw 段、透明层叠与脏范围，做**两个迭代窗口**正式重测 | 隐藏 backdrop、漏计 `useProgram`/`bindFramebuffer`、Three draw 混入分母作弊 |
| **M1 连续两轮正式窗口仍不达冷挂载 / GL 硬门** | `06` §8 M1 行 | **收缩 M1 范围**：先保 HUD/固定槽位 IR，滚动卡组转 `innerHTML` 池化 reconcile；或退回 M0a 灰区评审 | 放宽 `inkMassMax`/盒容差/内部 `delta>4=0` 或压低 DPR 洗绿；未达晋级 M2 |
| **M1 像素尖刺持续超门（当前留门项）** | ADR-014 第 3 条与可推翻条件；ADR-009 可推翻条件 | 先定点修覆盖差并分测 `irVsOld`/`vsChrome`；若证明 MSAA stencil 与解析 AA 不可调和且调度优化穷尽，按 ADR-009/014 对特定局部覆盖方案双 DPR 单变量验证并记新 ADR | 拿 0.0185% 小比例放行 `maxDelta=186`；回退 `runCache` FBO 段缓存；未过双 DPR 像素门默认开 SDF 多 clip |
| **M1 单槽 ≤0.05ms 口径混淆** | ADR-014 第 4 条 | 在无插桩纯 L1 路径按 `06` 标定批处理协议实测；未达前统一写「未达标/待测」 | 把含插桩 0.1060ms 四舍五入或「去插桩估算」写成 0.05ms 达标 |
| **M2 熔断未触发或探测退化为 O(全树)** | `06` §8 M2 行、§8.1 | **一票否决 M2**，不得 opt-in 晋级 | wall-clock 抖动回退；每帧 DFS 全树或 `JSON.stringify` 拼签名 |
| **M2 P0 <100% 或接入款 `pageerror>0`** | `06` §8 M2 行 | 该款 **opt-in 保持关闭**，修复后重测 | 静默 no-op 换绿；忽略非 favicon 404 / 未捕获 rejection |
| **M2 峰值 >25ms 或 `wallToSettled` >50ms** | `06` §8；§2.3 | `windowValid=true` 下维持 opt-in 默认关，归因后局部修补或退轻量 reconcile | 峰值冒充总墙钟；`brick-breaker` 备选达标自动顶替首选失败 |
| **微信端平台与证据红线** | `06` §8 M3 行；`07`；`00` H5 | wx 模拟器出现 `RET_NOT_EXISTS`/行高跳动/WebGL1 实例化丢失/GL 污染丢图标 → 该款 wx 不进发布矩阵；显存超预算优先砍 backdrop 快照频次/分辨率或改局部纹理槽 | `wx-smoke` mock 顶替模拟器/真机；宣称未验「微信真机流畅」；未点名 push 根仓 `main` |
| **并行 agent 503 / 流式中断恢复** | ADR-020 | 保留 worktree 与分支现场，先盘点 `git status`/`git diff`/`git log` 再由新 worker 接续；spawn 默认继承模型不传死 `model` | `git reset --hard` / `git clean -fd` 清半成品；两 worktree 同时 checkout 同一分支；并发重试风暴 |
| **已证伪路线防回潮** | `00` §6；`08` Part B | 新提案过「离线正确性 → 真页 engagement → `windowValid=true` 配对 A/B」三关，不复活 prewarm / LSW / TemplateCache warm / PREBAKE 长键 / CCC / CSM-1 / B5a / B4 setter 克隆 / canonical 全树长键 / `#279` 默认开 | 换名换壳重提；只拿离线微基准倍数切默认 |
