# AGENTS.md — audit 执行 agent 硬约束

> 本文件约束所有在 `audit` 项目（无论位于 Tower worktree `.tower/worktrees/wt-N/audit`、本地集成分支上的 `audit/` 还是独立仓 `Fzcpp/audit` 检出）中工作的 agent。上层根仓 `AGENTS.md` 的游戏/总站规则在涉及根仓时同样适用；若上层描述与本仓锁定基线事实冲突（例如根 `AGENTS.md` 写 `136/136` 判定集），**判定集与代码行号一律以锁定基线 `c8b2f04` 实际代码为准**，根仓文件本身只读不改。

## 1. 文档阅读顺序与单一事实源

### 必读顺序

接手任何任务前按以下顺序阅读（按需精读，但前四份不可跳读）：

1. 本文件 `audit/AGENTS.md`（纪律与协作规则）。
2. `audit/README.md`（项目阶段、基线路径四级解析、可用命令）。
3. [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md)（愿景、与 typora 关系、H1–H8 不可让渡硬边界、统一硬门数字、性能账本与防回潮红线）。
4. [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md)（数据流、模块目录单向依赖、adapter 接口、INV-01～20 不变量）。
5. [`docs/DECISIONS.md`](docs/DECISIONS.md)（ADR-001～ADR-024 拍板理由、被否方案与可推翻条件；特别注意 **ADR-021** 已取代 ADR-002 中「不移植 Rust、仅外部引用 `layout_kernel.wasm`」的约定并修订 ADR-010 外部 ABI 外壳；**ADR-022** 已将 `Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓、修订 ADR-001/H7 私有定位并把 `audit-lab` 以 `games/audit-lab` 子模块接入总站 `main`；**ADR-023** 记录用户出差前明确授予的持续自治高并行推进授权，取代方案 A 的「MS1 后停机等待审核」条款；**ADR-024** 记录 M2 正式门四个开放问题的主管裁决：`random-dice` `#floaters` 与 `timerText`/`timeText` 显式披露排除、opt-in 培训臂首选 `clash-royale`+`boxhead` 且 9 款全扫、正式运行内录制事件轨迹、计时+P0+9 款扫单一干净窗完成）。
6. 当前进展、工程操作、证据台账与 PR 工作流：[`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md)、[`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md)、[`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md)、[`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md)（若本 worktree 已合入则阅读）。
7. 与你任务相关的专题文档：`02`～`08`（精确文件名见下方白名单）。

### 单一事实源与冲突裁决

- **硬边界与统一数字**：以 `00` §3（H1–H8）与 §4/§5 的硬门和账本为准；里程碑执行细节与报告 schema 在 `06` 展开，但 `06` 不得把 `00` 已定的容差/阈值放宽。
- **跨文档统一文件名（交叉链接与新建文档只能用这 14 篇 `docs/*.md` 精确文件名，即 00～12 与 `DECISIONS.md`）**：
  `00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`12-WORKFLOW-PR-FLOW.md`、`DECISIONS.md`；外加根级 `README.md` 与 `AGENTS.md`（共 14 篇 `docs/*.md` + 2 份入口文件）。其中 `09`/`10`/`11` 是用户/Chief 明确批准新增的文档，`12-WORKFLOW-PR-FLOW.md` 是用户于 2026-12-25 明确要求新增的 PR 协作工作流文档。除这 14 篇外**禁止**自造 `13-*.md`、`IR-SPEC.md`、`overview.md` 等未登记文件名，也不要创建本表之外的文档（除非用户/Chief 再次明确批准）。
- **代码引用行号基准**：所有 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 一律相对 typora 仓根、锁定基线 **`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`）**，并在引用前于只读目录 `D:/Projects2027/lowpoly-game/typora-wt-audit` 打开核对；游戏代码写 `games/<id>/...:行号`。禁止抄旧报告里已过期的行号（例如基线里字形 `metaOf` 在 `text-batch.js:74` 而非旧报告的 `:89`，`bitmapForCanvas` 在 `scene.js:281`，`url` 背景新数组 `setClip` 在 `src/gl/renderer.js:4618` 而非 `scene.js`）。
- **判定集与 npm 数字**：基线 `c8b2f04` 的 `conformance/cases.json` 实测 **208 例 / `next=221`**【代码实证】；线上 `switch-lab`/Pages 停在 199 例（历史发布版 `03776d2`）。禁止把根 `AGENTS.md` 的 136、子仓旧 `docs/` 文首的 136/192/198 或过渡期的 199/202/206 当成当前 `c8b2f04` 判定集计数；引用历史测试通过数时必须写明当时 commit。
- **证据分层标签**：所有关键论断必须标【代码实证】、【估算/推断】或【未证实待验】之一。静态代码能证明的事实标【代码实证】，未跑浏览器验证的动态行为附注「未做浏览器动态复现」；推算收益标【估算/推断】；未在干净窗/模拟器/真机跑出的性能与像素结果标【未证实待验】并指明里程碑。禁止空话套话、禁止承诺未验证的微信真机流畅（`00` H5）。

### 1A. 协作工作流：GitLab Flow（release-branch 模型，GitHub 托管，2026-12-25 起生效）

完整流程以 [`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md) 为单一事实源；要点：

1. **`main` 是唯一长期开发/集成主干**（`Fzcpp/audit`，受保护：仅 PR、必需检查 `scope-guard` + `directed-tests`、禁强推禁删除、合并后自动删分支）。**不设 `dev`/`develop` 等长期集成分支**（曾建远端 `dev` 已删除）；本地 Tower `tower-base-20261224` 仅作过渡期并行集成缓冲。
2. **短命分支**从 `main` 切出：`feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>`，合并后自动删除。提交遵循 Conventional Commits（`type(scope): subject`，带 mission 编号），`main` 用 merge commit 合入（docs/chore 单提交可 squash）。
3. **版本发布（release-branch 模型）**：里程碑门禁达成后从 `main` 切受保护的 `release/vX.Y`，只接受 `git cherry-pick -x <sha>` 自 `main` 的 backport PR，并打 annotated tag `vX.Y.Z`。
4. **Upstream first**：任何 bugfix/hotfix 先在 `main` 修复并通过 PR 合入，再 cherry-pick 到受影响的 `release/vX.Y`；**禁止把 release 分支反向 merge 回 `main`**。
5. **PR 生命周期**：Draft PR → Ready（`review-needed`）→ 独立评审结论同步 PR 评论 → 必需检查全绿 + `review-clean` → 串行合并（`ready-to-merge`）→ 自动删分支。PR 模板（`.github/pull_request_template.md`）必填 mission、scope、基线 commit、定向测试命令与真实退出码、硬门未改声明与证据分层标签；软上限 ≤400 行变更。标签：`coding` / `review-needed` / `changes-requested` / `review-clean` / `ready-to-merge` / `ci-failing` / `blocked`。同一 GitHub 账号不能 approve 自己的 PR，第一阶段以 `review-clean` 标签门 + 独立评审记录为准入；独立 bot 账号原生 Approve 双人评审为后续升级项。
6. **合并队列**：Tower 串行合并（一次一个 merge）在过渡期充当合并队列；GitHub REST API 的 merge-queue 端点本仓库计划不支持（实测 404）。PR 合并前须与 `main` 同步（up-to-date）。
7. **过渡期 worker 纪律**：worker 仍只在 Tower worktree 明确 pathspec 提交并 `tower.complete`，**不得直接 push、不得直接开 PR**；由 Tower 评审合并到本地集成分支，再由 Chief 按 §7 同步并推送。待 `pr-bridge`（M198 阶段二）交卷并通过评审后，再切到 PR 驱动的推送/评论/标签自动化；切换时同步更新本文件与 `docs/12-WORKFLOW-PR-FLOW.md`。

## 2. 文件 scope 与工作树纪律

1. **先确认工作目录**：每个会话开始先运行 `pwd` 和 `git rev-parse --show-toplevel`，确认自己在分配的 Tower worktree（形如 `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N`）。所有新建/修改文件路径必须在**本 worktree 内的相对路径** `audit/...` 下。**绝对禁止**写主工作树的 `D:/Projects2027/lowpoly-game/audit`（主检出的 `audit/` 在本地还维护指向 `Fzcpp/audit` 的独立 `.git`，写它会绕过 Tower 评审直接污染工作树）。
2. **严格文件白名单**：只创建/修改你当前 mission 或任务单 `Scope` 列出的文件，其他文件（包括同目录下其他 agent 负责的文档）**一个字都不动**。不要顺手「修复」scope 外的拼写、格式化或过期数字——发现 scope 外问题用 `tower.finding` 记录或通过 `tower.send` 报给 tower，由负责该文件的 owner 修改。
3. **`package.json` 保护**：`scripts.test` 固定为 `'node --test'`。后续 agent 新增测试只需在 `test/` 下新建 `<feature>.test.mjs`，**不要为了挂新测试去改 `package.json` 的 `scripts.test` 列表**（`node --test` 会自动发现测试文件），避免多 agent 抢改 `package.json` 冲突。修改 `package.json` 任何字段都必须确认它在你的 scope 内。
4. **并行期 `npm test` 兼容性**：在测试里校验文档存在性时，只强制断言**本任务负责创建的文件**与立项基础文档（`00`～`08`、`DECISIONS.md`）存在；对并行期新增文档 `09`/`10`/`11`/`12` 采用「存在则校验非空、未落盘不报错」，对其他并行 agent 负责的文件校验链接拼写属于 14 篇白名单即可，不要在合并前因别的分支文件尚未出现而让 `npm test` 失败。

### 2A. 已合入代码模块地图与协作禁区

> **时点说明（持续自治阶段核对）**：下方原表是 M40 文档批合入时点的基础模块表（当时只有 `ir`/`runtime`/`m0`/`m0b`/`m1` 等早期模块），表中最后一行「`compiler/`、`bridge/` 等规划/并行」及早期「进行中名单」**已经过时**——本次核对基点 `tower-base-20261224 = 18d1ef927bfffd0163f82b179773d0996fbb3059`（短 `18d1ef92`，M347 merge commit，2026-12-26 06:21:32 +0800 用 `git rev-parse tower-base-20261224` 实查；历史基点 M341 `cf6c0de7`、M115 `381131e`、M104 `294d0bc` 已过时），`src/` 下已实测 **32 个模块目录**（递归共 **114 个 `.mjs`**），离线 AIR1 编译器在 **`tools/compiler/`**（M37），DOM 桥在 **`src/dom-bridge/`**（M36 + M77 快路径 + M106 语义修复），顶层 `compiler/`、`bridge/` 未建。最新逐目录清单见本节末「2A.1 已合入模块与 Rust crate 速查」与 `docs/09` §7.21 / §2；该基点下 `tools/` 为 **36 个目录**、`reports/` 为 **23 个目录**、`test/` 为 **76 个测试子目录** + `smoke.test.mjs`，全量 `node --test`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`，默认并发）实测 **4302 tests / 4300 pass / 0 fail / 2 skipped / exit 0**（`duration_ms` 117455.2085；2 skip 为远端 SSH opt-in；smoke 6/6 exit 0），committed 内核 wasm 为 **531,906 B / `c4fe76d1…6ca8`**（M337 536,976 B → M342 531,906 B），M102 `pure-js` 本地重放 **134/146**（M348 在途未合入）。实时引用一律以 `git rev-parse tower-base-20261224`、`git log` 与 `ls src/`、`ls tools/`、`ls crates/` 实测为准。

以下代码、工具、原型与报告模块**已经合入**（可在本仓目录直接核对），修改它们或在其上叠加任务前必须先读懂职责与边界：

| 模块路径 | 来源任务 | 职责与关键文件 | 修改约束 / 协作禁区 |
|---|---|---|---|
| `src/ir/` | M14 | AIR1 二进制基础库：`bytes.mjs`（纯 JS UTF-8/UTF-16 与二进制读写）、`container.mjs`（28B 头 + 20B 目录项 + 4 字节对齐容器、零拷贝 typed array 视图、`buildStringsSection`/`decodeStringPool` UTF-16 字符串池）、`slots.mjs`（`applySlotOps`、`mergeDirtyRanges` 等槽位操作）、`lk2-patch.mjs`（`patchNodeIds` 等 5B 非最短 LEB128 槽原位补丁） | 已有 32 项单测全绿；**运行时代码严禁引入 `node:` 内置模块导入**（不得 `import ... from 'node:fs'` 等），**不得依赖 wx 原生 `TextEncoder`**（用 `bytes.mjs` 自带编码）；区段号遵守 `02` §8.4 冻结表与 ADR-019 |
| `src/runtime/` | M20 + M81 + M91 + M94 | 保留态运行时核心 **8 模块**：`templates.mjs`、`instances.mjs`（SoA 实例存储）、`dirty.mjs`（三通道脏队列 + **M94 增量合并缓存**）、`geometry.mjs`（G0 相对盒平移）、`slots-update.mjs`（`updateTextSlot` 定宽 L1 + **M91 opt-in 固定外框准入**）、`fallback.mjs`（L1/L2/L3 三级回退与 1s >5 次 L3 熔断）、`metrics.mjs`、**`air1-runtime-bridge.mjs`**（**M81** M27 AIR1 → M20 `InstanceStore` 适配） | 纯数据/逻辑模块，同样**禁止 `node:` 导入**与运行期 DOM 预热；改动脏级语义、熔断阈值或 G0 边界必须补对应 `test/*.test.mjs` 单测；M91 固定外框默认关闭，不改变默认 `width !== f32[fieldIndex]` 语义 |
| `tools/m0/` | M15 + M32 | M0a 离线静态扫描器：`analyze.mjs`（入口，`npm run m0:template-scan` 即调用它）、`template-scanner.mjs`、`skeleton.mjs`、`css-deps.mjs`、`paths.mjs`（四级路径解析与标记文件校验）；产出 `reports/m0a/`（`m0a-results.json`、`M0A-REPORT.md`） | `analyze.mjs` 已实现落盘，**不是规划空文件**；它只做静态 AST/CSS 扫描，严禁改成启动浏览器扫描；默认写 `reports/m0a/` 会覆盖已提交报告，试验时请显式传 `--out out/...` |
| `tools/m0b/` | M19 | 原版游戏运行时 DOM 采样探针：`run-probe.mjs` + `lib/`（`probe-inject.mjs` 页面注入、`slots.mjs` 本机 slot 申请/释放、`static-server.mjs`、`playwright-resolver.mjs` 只读复用锁定 `typora-wt-audit` 的 playwright、`report.mjs`）；产出 `reports/m0b/` | 启动 Chrome 的浏览器工具：必须占主根 `.team/slots/` 1 个槽（§5.3），严禁在持 `chrome.lock` 计时窗内运行；`--out` 默认写 `reports/m0b/`，非正式重跑请改 `--out` 到 `out/` 避免污染已提交基线报告 |
| `tools/m1/` + `prototypes/batch/` | M21 | WebGL2 矢量实例批 A 原型与驱动脚本：`prototypes/batch/`（`app.mjs`、`instance-layout.mjs`、`instance-pool.mjs`、`param-table.mjs`、`clip-intern.mjs`、`shader-source.mjs`、`scene-spec.mjs`、`fixture.html`/`fixture.css` 等）与 `tools/m1/run-batch-prototype.mjs`；报告在 `reports/m1/` | 这是**原型验证代码**，不代表完整 M1 达标；`prototypes/batch/` 内浏览器侧模块同样不得 import `node:`；`run-batch-prototype.mjs` 占本机 slot，运行前确认 `.team/chrome.lock` 不存在 |
| `reports/m0a/`、`reports/m0b/`、`reports/m1/` | M15/M32、M19、M21 | 已落盘的实测报告与原始 JSON，是看板 `audit-lab` `tools/refresh.mjs` 的收集输入 | **报告与 JSON 是证据留档**：只读引用或经正式重跑工具生成，绝不手改 JSON 里的实测数字、绝不手工「修像素」；读取与比较文本统一先做 LF 规范化（见 §2B） |
| `compiler/`、`bridge/`、`benchmarks/`、`src/adapters/` 等 | 规划/并行任务 | `01` §4 冻结的目录职责；部分同名能力正由并行任务以 `src/` 或 `tools/` 下模块推进 | 未在仓库实际落盘的目录不要写成「已建」；并行任务文件归属以各自 mission `Scope` 为准，绝不越界代写 |

#### 2A.1 已合入模块与 Rust crate 速查（早期基点 `58613f0` → MS1 收口 `142a554` → M104 基点 `294d0bc` → **本次核对基点 `tower-base-20261224 = 18d1ef92`**，2026-12-26 06:27 +0800 实查；上一轮 M115 基点 `381131e` 与 M341 基点 `cf6c0de7` 为历史快照）

| 范围 | 核对状态与模块清单（`18d1ef92` 实测） | 协作禁区 / 入口提示 |
|---|---|---|
| `src/`（**32 个目录全部已合入**，递归共 **114 个 `.mjs`**） | 早期 26 个：`contracts`(M61)、`ir`(M14/M94)、`ir-loader`(M27)、`package-validator`(M67)、`runtime`(M20/M81/M91/M94)、`lk2`(M22)、`lk2-pool`(M69)、`layout-l2`(M48)、`layout-scheduler`(M28)、`field-mapper`(M49)、`text-l1`(M26)、`text-pack`(M53)、`font-shaper-rs`(M72/M79)、`transition`(M52)、`reconcile`(M24/**M107**)、`reconcile-ir`(M63)、`dom-bridge`(M36/M77/**M106**)、`event-geometry`(M54)、`scroll-controller`(M60)、`template-matcher`(M64)、`viewport-env`(M59)、`render-plan`(M25 + **M95 `soa/` 子目录**，目录内共 8 个 `.mjs`)、`scene-assembler`(M62)、`gpu-uploader`(M65)、`perf-gate`(M68/**M111**)、`fallback-policy`(M55 + **M82 `circuit/` 子目录**，目录内共 5 个 `.mjs`)；M88 加 `opt-in`（第 27 个）；`294d0bc` 后新增 **`font-authority`**（M100，merge `abaca6a`，5 文件）、**`ir-wx`**（M97，merge `b102cc2`，2 文件）、**`fragment-pipeline`**（M98，merge `1faca15`，3 文件）；后继批次新增 **`layout-l2-own`**（4 文件）与 **`platform`**（含 `wx/` 3 文件）。本批（`cf6c0de7`→`18d1ef92`）`src/` 无新增目录/文件 | 全部 `.mjs` 实测 **0 个 `node:` 导入**；`ir/` 与 `ir-wx/` 无 `TextEncoder/TextDecoder` 依赖（`font-authority` 源码同样 browser-safe，测试可读 `node:fs`）。跨模块脏级别统一经 `src/contracts` 转换；`src/layout-l2` 仍面向外部 LK2 会话；`font-authority` 的 `authorityId`/`fontHash`/`fontKeyId` 与 `lk2/frame.mjs` 的 `fontMetricsId`（canonical FontSignature FNV）是不同层标识；`kernel/session.mjs` 已含 **M110**（merge `381131e`）外部 key 隔离/原子性与 **M331**（merge `0fbe2f09`，PR #106）样式记录/缓冲冷编码 |
| `tools/`（**36 个目录已合入**） | 原有 22 个：`m0`、`m0b`、`m1`、`harness`、`compiler`、`bench-baseline`（M34 + M83 v2 探针 + **M105 资产路径可移植化**）、`mountir`（M35/M78）、`repro`、`pixel-gates`、`golden-compare`、`state-baker`、`lk2-baker`、`font-baker`（M56 `.fbm1`）、`text-batch`、`aot-bundler`（M70 + **M89 `conditional-fragments.mjs`** 条件片段预烘焙）、`css-state-compiler`、`ms1`（M73）、`remote-verify`（M84）、`wx-package-gate`（M85）、`safety-audit`（M86）、`text-pixel-gate`（M90）、`rust-font-baker`（M96 `.rfa1`）；`294d0bc` 后新增 5 个：**`gl-gate`**（M101 merge `56ac02c`）、**`dom-p0-verify`**（M102 merge `f31c758`）、**`hotpath-audit`**（M103 merge `729afe5` + M105 更新）、**`wx-ir-audit`**（M97 merge `b102cc2`）、**`fragment-replay`**（M98 merge `1faca15`）；后继批次新增 9 个：**`m2`**（M2 正式门工具链：`formal-gate-schema/evaluator/producer.mjs`、`produce-formal-gate-report.mjs`、`cold-deck-timing.mjs`、`optin-arm.mjs`、`local-dual-run.mjs`、`circuit-drill.mjs` 等）、**`m3`**（`check-l4.mjs`/`l4-probe.mjs`/`device-matrix.mjs`）、**`wx-build`**、**`gpu-uploader-verify`**、**`wx-evidence-prep`**、**`pr-gate`**、**`opt-in-planner`**、**`aot-baseline`**、**`font-authority-verify`**；本批在既有 `m1` 增 `official-golden-capture.mjs`/`formal-bundle-assembly.mjs`、`mountir` 增 `m1-gl-scroll-arms.mjs` | `tools/` 只在 Node/离线环境用，绝不进运行包（INV-18）；**默认写 `reports/` 的工具试跑一律传 `--out`/`--report-dir`/`--json` 到 `out/` 或系统临时目录**——注意 `tools/fragment-replay/replay-m0b.mjs`、`tools/gl-gate/run-gl-gate-verify.mjs`、`tools/dom-p0-verify/run-dom-p0.mjs` 默认写 `reports/`，`tools/m1/official-golden-capture.mjs` 与 `tools/m2/produce-formal-gate-report.mjs` 默认拒写 `reports/`（需 `--allow-reports-write`）；绝不手改 `reports/` JSON 数字 |
| 自有 Rust crate 与绑定（ADR-021，**两个均已合入主干**） | **M72**：`crates/audit-font-shaper/`（当前 wasm **120,527 B**，SHA-256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`；105,858 B 为 M72 交付时点值）+ `src/font-shaper-rs/`（3 文件）。**M71**：`crates/audit-layout-kernel/` + `kernel/session.mjs`（当前 wasm **531,906 B**、SHA-256 `c4fe76d19f84e0b513602f49781a11340428bb62005e51f93e772a6471f96ca8`，经 M267 体积收缩、M285 Fx hasher 替换、M306 touched codesize 第 2 轮收缩、M314 touched 第 3 轮收缩与 **M337（PR #107，536,976 B / `f41c2ac7…8e14`）→M342（PR #114）** 两轮 touched 收缩更新；0 import、exports 23。565,236 B / `223ba4bb…7866` 为 M314–M341 时点值、575,947 B / `fd143c86…ac82` 为 M306 时点值、584,723 B / `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f` 为 M285 时点值、565,141 B 为 M314-R1 已证伪中间值、573,656 B / `992c595b…` 为 M306-R1 已证伪中间值、677,514 B / `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6` 为 M71 时点值），M78 已接入 `prototypes/mountir`，**M110**（merge `381131e`）更新 `session.mjs` 外部 key 与内部 `kernelNodeId` 隔离、非 OK Full `needsFull` 与原子回滚、lone surrogate 编码 U+FFFD，**M331** 优化样式记录/缓冲冷编码 | 严格按下方 **§2C Rust 自有 crate 纪律**执行；外部 `typora-wt-audit` 只作只读 oracle 对拍；FontShaper/RFA1 单 face pair kern 与 M56 Canvas `.fbm1` 口径不同，M100 `font-authority` 用 `fontHash`/`faceIndex`/`metricAlgoVersion` 绑定防混表但不等于实现了 GSUB liga；M337/M342 两轮 `cargo test --offline --locked` 均 63 passed / 0 failed，241-node FULL touched codesize 483,264→463,816→418,164 B、`layout_box_inner` 81,268→35,712 B、241-box hash 与布局输出逐字节不变；touched codesize 不换算为浏览器时延 |
| 原型、测试与报告（已合入） | `prototypes/` **4 个目录**（未变）：`batch`、`mountir`、`pixel-gates`、`text-batch`；`test/` 下 **76 个测试子目录** + `smoke.test.mjs`（`294d0bc` 54 个 + `294d0bc` 后 10 个 + 后继批次 `m1-gate`、`m1-interactions`、`m2`、`m3`、`platform-wx`、`pr-gate`、`layout-l2-own`、`font-authority-verify`、`opt-in-planner`、`aot-baseline`、`gpu-uploader-verify`、`wx-evidence-prep` 12 个）；`reports/` 下 **23 个报告目录**（`294d0bc` 16 个 + `gl-gate`、`dom-p0`、`hotpath-audit` 3 个 + `aot-baseline`、`gpu-uploader`、`wx-evidence-prep`、`wx-package-gate` 4 个；本批无新入库报告） | 在 `d12be51` 精确子树带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 全量纯 Node `node --test` 实测 **2000 tests / 1996 pass / 0 fail / 4 skipped / exit 0**（历史快照）；`381131e` 为 1955/1951/0/4；**当前全量口径**以 M353 在 `18d1ef92` 工作树带两外部根独立实测单跑（2026-12-26）为准：默认并发 `node --test` **4302 tests / 4300 pass / 0 fail / 2 skipped / exit 0**（`duration_ms` 117455.2085；2 skip 为既定远端 SSH opt-in；smoke 6/6 exit 0），详见 `docs/11` §14.63 D；上一已登记口径（M341，`cf6c0de7`）4075/4071/2/2 exit 1（2 墙钟齿、隔离 10/10 PASS）保留；M329 `df5c3e3` 3988/3984/2/2 exit 1、M317 `216d2c6` 3906/3902/2/2 exit 1、M309 `594a60c` 两跑口径、M304 `04f9425` 3848/3837/9/2、M285 `2ff181d` 3808/3806/0/2、`944bce3` 3791/3789/0/2 均为历史口径保留；**本批 cf6c0de7→18d1ef92 净增 +227** = 12 个新测试文件 219 项 + M345 既有文件净增 8 项；静态口径 454 个 `.test.mjs` / 顶层 `^test(` 声明 4192（运行时与静态分开登记）；M331/M335/M336/M337/M339/M342/M343/M344/M345/M346/M347 已合入登记见 `docs/09` §7.21、`docs/10` §2.25、`docs/11` §14.63；未合入 M348（active）/M349（completed 未合入）/M350–M352（active）与 M326 L3 登录过期 blocker 如实登记；公开仓 `Fzcpp/audit` `main` HEAD = `a9fda8f5` 与 `18d1ef92:audit` 逐 tree 等价（`941ddb9f…`）；M105 腾讯云 `env -i` 1830 tests / 0 fail 为历史口径（详见 `11` §14.20/§14.25/§14.54/§14.63） |
| MS1 收口与后续合入批次 | MS1 批次（M71–M76）与 M77–M96/M88（核对至 `294d0bc`）均已合入。`294d0bc..381131e` 合入 15 个 merge 与 6 个非 merge 提交（见 `docs/11` §14.20）；`cf6c0de7..18d1ef92` 又合入 **12 个 merge commit + 0 非 merge 提交**（M331 `0fbe2f09`、M337 `ae27f06c`、M336 `f7dc592c`、M339 `9b939218`、M341 docs `168e818b`、M344 `74b3f6b3`、M335 `9186ba6b`、M346 `d34bad0c`、M342 `d72a87f5`、M345 `f33e3ff1`、M343 `ecf24c22`、M347 `18d1ef92`），对应公开 PR #106–#117 全 `merged=true` 且双检查 `success` | 六道闸（`reports/ms1/` 是 `142a554` 快照）与 `gl-gate`/`dom-p0` 报告均为各自时点与限定口径证据，**严禁写成 M1/M2 里程碑硬门全过**；M331/M335/M336/M337/M339 在 M341 §7.20 曾记在途，实查已于 05:31–06:08 合入并计入本节；引用「已合入 / 未合入」前一律用 `git log`、`git merge-base --is-ancestor` 与 `ls` 实测 |

**改动上述代码/工具时的强制验证与工程纪律**：

1. **必须跑全量纯 Node 测试**：在 `audit/` 下执行 `npm test`（`node --test` 自动发现全部 `test/*.test.mjs`），确认 0 fail；不要只跑自己新增的那一个测试文件，也不要改 `package.json` 的 `scripts.test`。
2. **保持 LF 规范化**：Windows `core.autocrlf=true` 会把文本检出成 CRLF，造成字符串/哈希比对漂移。测试、报告读取与跨平台比较前统一执行 `text.replace(/\r\n?/g, '\n')`；新增/修改文本文件保持 LF 行尾，仓库以 `.gitattributes`（`* text=auto eol=lf`，M39 推进中）与代码内规范化双保险，绝不手工把 CRLF 写进 fixture 或报告。
3. **运行时与原型浏览器侧禁止 `node:` 导入**：`src/ir/`、`src/runtime/`、`prototypes/batch/` 中会被浏览器/wx 加载的模块只允许纯 JS/Web API；`node:fs`/`node:path`/`node:http` 只能出现在 `tools/`、`test/` 等 Node 侧脚本里。`src/` 也不依赖 `TextEncoder`（AIR1 内嵌字符串统一 UTF-16 码元池，LK2 用纯 JS UTF-8 编码）。
4. **禁止 `git add -f` 塞入产物**：`out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log` 已被 `.gitignore` 忽略，`target/` 已被各 crate `.gitignore` 忽略，不得用 `git add -f` 绕过忽略规则提交（`crates/*/dist/*.wasm` 是要求入库的正式产物，正常 `git add` 明确路径即可，不需要也不允许混加 `target/`）。

### 2B. 诚实口径红线提醒（写报告/文档/看板文案必读）

以下红线用于防止把「局部原型/白名单夹具/纯 Node 模拟/采样结果/无效窗」误写为「里程碑已达标」，违者视为口径造假（已按本次核对基点 `18d1ef92` 主干最新事实更新，2026-12-26 06:27 +0800；第 1/3 条中原有的 M90/M34 历史事实保持原样，第 4 条与第 8 条同步最新批次含 M331/M335/M336/M337/M339/M342–M347 边界）：

1. **draw 低、单一夹具像素过门或白名单 4 场景文字像素过门 ≠ M1 整体硬门达标**：
   - M21 历史夹具 draw=6、含插桩批均摊 JS 0.1060/0.1150ms（非无插桩单槽 L1）。M21 未涂白 `maxDelta=186/166` 已由 **M47** 查明属跨引擎 stencil 二值硬切 vs Skia 连续 AA 的原始差（`oldPipeline` 自己对 Chrome 未涂白 `maxDelta` 也是 **215**），`irAlignedTemplate` 在**无文本合成夹具**上双 DPR 通过官方 `vsChrome` 与内部 `irVsOld` 且 draw=6 不变，但夹具 `ink`/`inkMass` 为 `notApplicable`，且 **`irOriginal` DPR2 `irVsOld` 仍 FAIL（`delta>4=24331`、`maxDelta=215`）**。
   - **M90（merge `fe09096`，报告 `reports/text-pixel-gate/text-pixel-gate-results.json`）**：在**腾讯云 Linux Chromium `140.0.7339.16`（SwiftShader，`/usr/local/bin/audit-with-browser-lock` 串行锁内）固定像素参考环境**下，对**特定白名单 4 个纯 L1 场景**（`hud-large-digits`、`mixed-cn-en-label`、`continuous-multichar`、`timer-l1-step`，每场景 2 槽）× 3 种对比 × DPR1/2 共 **24/24 `vsChrome` 文字四件套 PASS**：最大 `ink=0.384491030153969`（≤0.5）、最大 `inkMass=0.025069448862312216`（≤0.15）、`paint=0`/`blob=0`/`maxBoxDeltaPx=0`，内部自洽 `irVsOld` 8/8 全 0，600 次 L1 `measureText`/`fillText` 增量 0/0。其 JSON `environmentLabel` 原文即「**非 M1 全链路组装正式达标窗**」！引用时**严禁省略「白名单 4 场景 + 远端固定像素参考环境 + 非 M1 全场景/正式窗」限定**：① 它只测文字 L1 packer（`L1TextSlotPacker` + 同字体 canvas 图集 + `FontShaper` advance/kern），不是完整 `mountIR` + L2 内核断行全链路；② 含 `·`（U+00B7）等非白名单字符会被 `penRun` 判 `fastPath=false` 导致 `tier=2`/`needsLayout=true` 回退 L2；③ `textRects` 涂白使 `paint=0`/`blob=0` 不抓文字内部同笔画换字（`8:58` 替换 `2:58` 仅靠 `textMismatches` 拒绝，JSON `officialMaskingExplanation` 已明示），不能把 `pixelPassFour` 字段名当成「仅四像素项」。
2. **M0b 运行时采样是 DOM 功能与写入形态采样，不是干净计时窗**：M19 的 `reports/m0b/`（clash 18/18、boxhead 15/15 PASS）不是持 `chrome.lock` 的 `windowValid=true` 计时窗。探针里 `innerHTML` 的 `changed` 是「与上一次写入字符串比较」而非真实 DOM 子树 diff（caveat 必须随数字一起引用）；L1/L2/L3 占比属【估算】分类。
3. **M34 已跑完两次正式窗但均 `windowValid=false`，四块切屏仍引历史 `eb90fb9` 正式参照**：历史四块切屏峰值 `frameMs` **97.5 / 48.6 / 72.0 / 34.2 ms**（`Lp` 47.9/25.9/39.65/22.25，`row.t` 115.7/72.7/86.95/53.35）测自 **`eb90fb9`（HFLUSH-1 off 臂，`windowValid=true`）**，早于 #254 backdrop 边缘修复（`0425afe`）。**M34 已合入报告（`reports/baseline/`）但两次正式持锁窗均 `windowValid=false`**（postWindow 探针最大偏差 50.6%/51.2% 超 ±25%，锁外 CPU post/pre 0.9636/1.3069，Attempt-1 负载 74.64%>60%）。因此 `c8b2f04` 正式 `windowValid=true` 账本**仍未产出**：引用 `97.5` 等必须写「历史 `eb90fb9` 参照」；引用 M34 Attempt-2 参考中位 `76.85/54.5/29.65/31.25ms` 必须紧邻写「**M34 `windowValid=false` 无效窗参考值，不作硬门或基线证据**」（且 M34 真实鼠标 `pointerUpSyncMs` 计入 `row.t` 不计入峰值 `frameMs`，裸跑 `layoutMs` 含 K 非 `Lp`，不可与历史直接做 A/B 对比）。`26.1fps`（`preChromeCount=16`）脏窗数字严禁引用为基线。
4. **模块「已合入」只以当前 git tree + `git log` 判定；MS1 收口与后续批次均已合入主干**：本次核对基点 `tower-base-20261224 = 18d1ef927bfffd0163f82b179773d0996fbb3059`（`git rev-parse` 于 2026-12-26 06:27 +0800 实查；历史基点 `cf6c0de7`/`381131e`/`294d0bc` 为历史快照），`src/` 共 **32 个模块目录**（递归 **114 个 `.mjs`**）、`tools/` **36 个目录**、`reports/` **23 个目录**、`test/` **76 个测试子目录**。`142a554` 后至 `294d0bc` 的合入批次见 `docs/11` §14.1–§14.19；`294d0bc..381131e` 合入的 15 个 merge 与 6 个非 merge 直接提交全部已进主干；`cf6c0de7..18d1ef92` 又合入 **12 个 merge commit**（M331 `0fbe2f09`、M337 `ae27f06c`、M336 `f7dc592c`、M339 `9b939218`、M341 docs `168e818b`、M344 `74b3f6b3`、M335 `9186ba6b`、M346 `d34bad0c`、M342 `d72a87f5`、M345 `f33e3ff1`、M343 `ecf24c22`、M347 `18d1ef92`；公开 PR #106–#117 全 `merged=true` 且双检查 `success`），详见 `09` §7.21 与 `11` §14.63。M71 主干 wasm 当时为 **677,514 B**（sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，历史时点快照）；当前主干 wasm 已经 M267/M285/M306/M314/**M337（536,976 B / `f41c2ac7…8e14`）→M342** 多轮收缩更新为 **531,906 B**（sha256 `c4fe76d19f84e0b513602f49781a11340428bb62005e51f93e772a6471f96ca8`；575,947 B / `fd143c86…ac82` 为 M306 时点值、584,723 B / `cb125300…53f` 为 M285 时点值、573,656 B / `992c595b…` 为 M306-R1 已证伪中间值、565,141 B 为 M314-R1 已证伪中间值、565,236 B / `223ba4bb…7866` 为 M314–M341 时点值、536,976 B 为 M337 中间值）【代码实证】，FontShaper 当前为 **120,527 B**（`ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`）。引用「已合入 / 未合入」前必须用 `git log`、`git merge-base --is-ancestor` 与 `ls` 实测，**未合入项如实登记（M348 active tip `62e52b86`、M349 completed 未合入 tip `56fb4689`、M350/M351/M352 active 无新提交；M326 L3 登录过期 blocker）**。
5. **MS1 六道闸快照、M78 与 M88 的边界——严禁把局部/纯 Node 证据当 M1/M2 硬门全过**：
   - `reports/ms1/`（`ms1-audit-results.json`/`MS1-AUDIT-REPORT.md`）是 M76 在 `142a554` 生成的正式快照（闸 1/2/3/6 `pass`、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`，闸 1 当时扫描 84 文件、闸 2 当时 8 文件 33/33）；试跑 `run-ms1-audit.mjs` 请传 `--out out/...` 不覆盖入库快照，六道闸 pass 不等于 M1/M2 硬门全过。
   - M35 旧报告 `reports/mountir/` 仍属「不接内核 + 非独占参考窗」（DPR1 `syncMs` 中位 23.7ms）；**M78**（merge `5ef7425`）把自有内核接入 `prototypes/mountir`（`kernelMode: 'own-rust'` 可选开启）并提供了纯 Node CLI `tools/mountir/run-own-kernel-check.mjs`（本任务实跑 `pass=true`、对 Clean Full 与基线 LK2 误差 0px、`test/mountir-kernel` 27/27）——但这仍是**纯 Node WebAssembly 对拍**，未在 Chrome 正式 `windowValid=true` 窗做冷挂载 ≤20ms、Chrome DOM 盒 ≤0.5px 全场景与全场景像素门验收。
   - **M88**（merge `294d0bc`）`src/opt-in/` 与 **M86**（merge `2d30d3b`）`tools/safety-audit/` 必须分清层级：M88 是**纯 Node 组件管理器、`test/` 虚拟 DOM 模拟与 P0 事件轨迹比较器**（45/45 测试通过），`runDualSimulation` 只比较两臂回调的轨迹，**不是真游戏 Chrome 同源码双跑 P0 100% 门**；M86 的 45/45 是**离线单测**，`reports/` 下**没有已提交的 9 款浏览器巡检报告**，不能写成「9 款 `pageerror=0` 已验收」。
   - M37 `reports/compiled-ir` 槽偏移仍为 `synthetic-layout-v1`（M81 桥接对此类 u32-only 文本槽在非 `intrinsicWidthIsolation` 下诚实返回 tier 2，`compiled-ir` clash 包 L1 文本槽数为 0）；M57 关于基线 `conformance-typora.mjs` 传无 `textRects` runtime 表致 `ink` 恒 0 的边界继续有效（M90 用非空黄金表 `textRects` 专门规避并做了对照实证）。
6. **M33 / M57 证据口径边界**：M33（`reports/divergences/`）证实的是 **typora 基线偏离 Chrome 原生规范**（Chrome 原生页内 93/93 过，typora 页内 confirmed 52 条、外部同口径探针 confirmed 31 条、另 2 条 `diagnosticsOnly`；A2/A8 页内两侧过但外部探针确认）——audit 桥以 Chrome 为 Oracle 规避这些缺陷，不能把「基线 bug 确认数」写成「audit 行为门通过」。M57 另证实官方 `conformance-typora.mjs` 传无 `textRects` 的 runtime 表会让 `ink`（`shiftWorst`）恒为 0：今后引用任何 `ink=0` 前必须确认比较输入表的 `textRects` 非空（audit `evaluateGolden` 默认 `mode:'golden'` 用黄金表 `textRects`）。 M84 远端报告 `reports/remote-verify/linux-chromium-results.json` 中记录的独立 clone `npm test` `fail=1`（tests 1227/pass 1147/fail 1/skip 79）是该历史时点真实留档（不得改报告 JSON），对应缺陷已由 M87 修复。
   - **M82 探针源码 bug 与测试自包含**：`3de08d7` 修复了 `delta-probe.mjs` 在 K>128 触发 `_ensureRangeCapacity` 后仍引用旧 `_rangeS/_rangeE` 数组导致区间写丢的真实代码 bug（K=127..500 回归已入库）；M105 清除了 `bench-baseline` 探针外部资产 `D:/` 硬编码并修复了 `hotpath-audit` 2GB diff 断言 OOM 与 128MB semi-space OOM，缺冻结探针资产时 `cpu-loop-v2-fallback` 不产生 `ratioValues` 会被 `lock-lib` 判 `windowValid=false`，不可当成 `kernel_step` 干净窗通过。
8. **本批（`294d0bc` 后）新工具/模块的专项诚实边界（详表见 `docs/11` §14.21–§14.34）**：
   - **M100 `src/font-authority`（merge `abaca6a`）**：统一 `authorityId`（`fontHash`/`faceIndex`/`metricAlgoVersion` 等）绑定与 `penRun`/`TextBundle`/`TexInstance` 同源（`test/font-authority` 49/49），但 **L1 不做 GSUB `liga` 替换**（`hasLiga` 时连字序列以 `gsub-ligature-sequence` 路由出 `l1-direct`），**跨字体缺字不做自动多 face 整形回退**（默认 `glyph0`/`strict`/绑定源回退）。不要把 `authorityId`/`fontKeyId` 与 `lk2` 样式字段 `fontMetricsId` 混称。
   - **M101 `tools/gl-gate`（merge `56ac02c`）**：`reports/gl-gate/gl-gate-verify.json` 的 `pass=true` 与远端 Chromium 场景 A/B/D PASS 验证的是**GL 计数包装器计数精确、可无损 `unwrap`、像素无损及裁决器正负例自检**；入库 JSON 明确 **`formalM1GlGateRunOnRealGames=false`、`windowValid=false`、`formalWindow=false`**。严禁把 `gl-gate` 自检 PASS 或 `localMockSummary.pass` 写成**真游戏 M1 GL 四档硬门（≤40/≤120/≤45/≤100）已通过**。
   - **M102 `tools/dom-p0-verify`（merge `f31c758`）+ M106/M107**：入库 `reports/dom-p0/dom-p0-results.json` 是**组件级合成差分非计时窗**（部分类别 `compareMo=false`、`coal-*` 队列由 harness 编排），基线为 `pure-js` **117/146**、`dom-adapter` **121/146**（`selfCheck.gatesPassed=true`）。M106（`44c2660`）与 M107（`a81c958`）已合入，在核对基点 `381131e` 上 **纯 Node 本地重放 `pure-js` 为 133/146**（交卷前终查 `d12be51` 合入 `pure-mo` 修复后为 **134/146**，原 117 均零退化），仍 <100% 且未重跑浏览器更新入库 JSON，`dom-adapter` 臂仍为 121/146 基线；**不等于 M2 真游戏 Chrome 同源码双跑 P0 100% 硬门通过**。
   - **M111 `src/perf-gate`（merge `8523fc0`）**：提供 `outerMeta` 时会现场 `evaluateCleanWindow` 交叉核验取 AND、policy 只准收紧并防原型污染（`test/perf-gate` 51/51）；但**无 `outerMeta` 的纯自报报告仍是 `self-declared` 口径**，不代表窗口已被独立验证。
   - **M89 `aot-bundler` 条件片段（merge `9dc9f41`）**：M0b clash `componentExtension` **213/213（100%）** 离线 HTML 匹配+逐字节重渲染相等只针对 M0b clash 采样中该 tier 且命中两个指定模板的子集；回溯负控耗时为纯 Node CPU 时间口径（`bcdcf77` 改 `process.cpuUsage`，阈值 `<300/500/800/1000ms` 未动），不等于浏览器运行时性能门。
   - **M95/M97/M98/M103/M105 边界**：M95 `render-plan/soa`、M98 `fragment-pipeline`（含 M0b `innerHTML` 子集离线回放）均为纯 Node 证据；M97 `src/ir-wx` 与 `tools/wx-ir-audit` 不等于微信包体验收；M103 `hotpath-audit` 是静态打分与 Node 子进程微基准而非浏览器 `windowValid=true` 帧预算门；M105 跨平台 0 fail 是测试套件自包含证据，不是 M1/M2/M3 性能或平台验收。
   - **本批（`cf6c0de7`→`18d1ef92`）新工具/模块边界（PR #106–#117，详表见 `docs/11` §14.63 与 `docs/09` §7.21）**：
     - **M331（PR #106，merge `0fbe2f09`）kernel session 冷编码**：样式记录/缓冲融合编码（1052 checks 0 mismatch + 13 项新测试），PR 声明纯 Node 交错 `writeStyleBuffer` 2.78→1.45ms（−48%）【估算/推断，宿主漂移已披露；浏览器未测】；改写 `kernel/session.mjs`/`src/lk2/style-font-id.mjs` 冷路径须保 `_registerStyle` memo 配对/副本/回滚语义与 byte identity。
     - **M337（PR #107，merge `ae27f06c`）/ M342（PR #114，merge `d72a87f5`）wasm touched 两轮收缩**：wasm 565,236→536,976→**531,906 B**（`c4fe76d1…6ca8`），241-node FULL touched codesize 483,264→463,816→418,164 B、`layout_box_inner` 81,268→35,712 B，exports 23/imports 0 与 241-box hash 不变；**touched codesize 不换算为浏览器时延**，M1 冷挂载 ≤20ms 仍未达标（M313/M316 保守 46.1–48.8ms 非正式窗）；改 Rust 必须重建 `dist/*.wasm` 并同步 `test/layout-l2-own/hygiene.test.mjs` pin。
     - **M336（PR #108，merge `f7dc592c`）glDraw/scroll 臂**：仅 `battleNoBackdrop` 在 mountIR 原型可测（参考窗 `glDrawCallsUi=1`；`battleTwoBackdrops`/`scrollPrebakedBackdrop`/`scrollLiveBackdrop` 与 scroll live/prebaked `drawMsMean` 恒 `null`+not-measured），bundle 强制 `windowValid=false`/`chromeLockHeld=false`/`realGameRun=false`、不转发阈值覆盖；**不是真游戏 M1 GL 四档硬门通过**。
     - **M335（PR #112）/ M345（PR #115）/ M347（PR #117）M1 正式门工具链**：M335 只交付 `official-golden-capture.mjs` + gitignored 非独占参考语料（`corpusHash 891540ad…`、`windowValid=false`、原版屏≠mountIR preset 1:1、DPR2 682×1477，二进制不入库）；M345 全链强制 `goldenKind==='official-golden'`（dom-mirror 等 fail-closed，`golden-kind-invalid@vsChrome.goldenKind`）；M347 交付 `audit-m1-bundle-assembly/1` 装配层；**M1 正式干净窗 official golden `vsChrome` 仍未跑，`reports/` 无 `audit-m1-formal-gate-report/1`**。
     - **M339（PR #109）/ M344（PR #111）/ M346（PR #113）/ M343（PR #116）M2 正式门工具链**：15 门 `audit-m2-formal-gate-report/1` schema/evaluator（阈值 20/25、40/50 锁定）、冷卡组计时臂 harness、producer+CLI（退出 0/1/2、默认拒写 `reports/`）、opt-in 双臂+本地 ABBA runner（1 槽 rename 释放、不触 `chrome.lock`、缺 bundle exit 2 不启 Chrome）均为**纯 Node 工具/门禁/注入驱动**；ADR-024 四裁决在案，**单一干净窗正式门未跑，`reports/` 无 `audit-m2-formal-gate-report/1`**。
     - **M326 L3 blocker**：wechatide 通道 connected 但 `loginExpired:true`、`loginUser:none`（同 M288 R2 `APPID_ERROR`），未强开模拟器；`EV-WASM-01`/`EV-FONT-01` 仍 pending，用户需扫码登录后重跑 `l3-m326.ps1`；**不得写成 L3 通过**。
9. **公开仓与看板状态摘要（截至本次核对 2026-12-26 06:27 +0800 带 token API 实查）**：`Fzcpp/audit` `main` HEAD 为 **`a9fda8f526fb93b68134893f2fbad9ce5052c484`**（PR #117 merge，2026-12-25T22:22:31Z；PR #106–#117 全 `merged=true`、`base=main`，十二 PR head 的 `scope-guard`/`directed-tests` 均 `success`），本地内层仓 `main` HEAD 同为 `a9fda8f5`，tree `941ddb9f2782880de0263e4f23cc419d04cc0d71` 与 `18d1ef92:audit` 子树 tree **相同**（两轨逐 tree 等价，本任务复算）；历史远端 HEAD `2f0ac2e3`（含 M98）、`a9a6f101`（含 M105+M111，1843 tests 口径）保留为历史快照；**远端镜像推送只能由 Chief 执行**。`Fzcpp/audit-lab` `main` HEAD 为 **`74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**，`data/report.json` 含 **13 条 `experiments`**（原 8 条 + M102 `dom-p0`、M101 `gl-gate`、M51 `lk2-prebake`、M50 `state-patches`、M56 `font-bake` 5 条；新增 5 条与原 `divergences-live-results` 共 6 条无 `phase` 字段），已通过根仓 **PR #37**（`main` commit `6c5d70d452d42fcf6df56fca94d384b8254173e6`）把根仓 `games/audit-lab` gitlink 推进至 `74f92a9`。`phases` 仍为 `M0a=done`、`M0b`/`M1=pending`（`evidenceStatus="measured"`）、`M2`/`M3=pending`（无 `evidenceStatus`），**不得改成 done**。
10. **持续自治推进阶段纪律（ADR-023，取代方案 A 的 MS1 停机等待条款）**：用户在 MS1 停点完成后、出差前明确指示「**全权负责推进，并且要高并行，充分利用 kimi tower 技术，来推进咱们audit的开发。不要在里程碑停止什么的，在我回来之前，一直推进，不要停。你作为这个项目的主管，统筹一切**」。**当前不再执行方案 A 的「全部开发 Agent 停下等用户审核、下一阶段未经拍板不得开工」**；由主管统筹路线优先级与高并行 Tower 派发。继续有效的是：① MS1 六道闸自检工具与报告留档；② 硬门数值与 `windowValid` 协议零放宽（如 M83 只改探针方法、不改 ±25%/<60% 门）；③ 诚实证据分层（上述 1～9 条全部生效）；④ scope 隔离、独立评审、worker 不 push 公开仓/根仓（由 Chief 统一同步，见 §7）；⑤ 浏览器/锁槽纪律与 Rust `dist/` 重编纪律。

### 2C. Rust 自有 crate 目录与提交纪律（ADR-021，硬约束）

用户在 MS1 阶段明确拍板：「**audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写**」，正式记入 `docs/DECISIONS.md` ADR-021（取代 ADR-002 中「不移植 Rust、仅外部引用 `layout_kernel.wasm`」的约定；外部基线仓库只读不改与 commit/wasm sha256 对拍锚定继续有效）。

**目录结构说明**：

| 目录 | 定位与内容 | 状态 |
|---|---|---|
| `audit/crates/audit-layout-kernel/` | **自有布局内核 crate**：从锁定基线 `c8b2f04` 移植 `src/layout/*.rs`（`block`/`flex`/`grid`/`inline`/`table`/`multicol`/`positioning`/`intrinsic`/`text`/`box_model`/`cache`/`compiled_style`/`engine`/`mod`）、`src/style.rs`、`src/input.rs` 与编译必需的 `src/v2_template.rs`；**不编译 `v2.rs`**（`lib.rs` 不挂 `mod v2`，强制 `TemplateMode::Off`）；自写 `src/audit_abi.rs` 提供持久共享缓冲（`audit_input_*`/`audit_style_*`/`audit_aux_*` + `ensure_capacity`）、`style_id` 样式池（64B 节点记录增量只带 `style_id` 不重传样式）、`audit_step` 直写 stride=12 共享 `Float32Array` SoA（无 LKO2 解码）与 `audit_session_free` 显式释放会话；**增量原地执行 + 出错置 `awaiting_full` 隔离 + Full 整树重建保证对外原子性且保留跨帧 `subtree_cache`，非 `IS_NEW` 未知节点（含 `REMOVE`）返回 2**；产物为 `dist/audit_layout_kernel.wasm`（当前 **531,906 B**，sha256 `c4fe76d19f84e0b513602f49781a11340428bb62005e51f93e772a6471f96ca8`，经 M267 体积收缩、M285 Fx hasher 替换、M306 touched codesize 第 2 轮收缩、M314 touched 第 3 轮收缩与 **M337（536,976 B / `f41c2ac7…8e14`）→M342** 两轮 touched 收缩更新；565,236 B / `223ba4bb…7866` 为 M314–M341 时点值、575,947 B / `fd143c86…ac82` 为 M306 时点值、584,723 B / `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f` 为 M285 时点值、677,514 B / `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6` 为 M71 时点值） | **已合入主干**（M71，merge `142a554`，分支最终提交 `25fd181`；早期 `bedb1c7` 为 R1 快照） |
| `audit/kernel/session.mjs` | 布局内核的 browser-safe JS 绑定（随 M71，**已合入主干**）：`createAuditKernelSession` / `createAuditKernelSessionSync`，封装 `treeKey ↔ session_id`、外部节点 key ↔ `u32 node_id`（`<2^24`，`nodeKeys` 映射回原始引用）、样式签名 ↔ `style_id` 注册；每次写输入用最新 `memory.buffer` 新建视图；`mountTree`/`updateDelta`/`dispose`（调 `audit_session_free`），**对 status 1（RESYNC）与 status 2（PROTOCOL_ERROR）默认各自动 Full 自愈 1 次（`options.autoResync=false` 可关）**，同批多 op 与 `invalidate` 合并 `_meta` 并以批次前快照 `committed` 比较 `changed`；仅 import 同仓纯 JS `../src/lk2/frame.mjs` 编码函数，**零 `node:` 导入** | **已合入主干**（随 M71 merge `142a554`） |
| `audit/crates/audit-font-shaper/` | **自有字体度量整形 crate**：基于 `ttf-parser`（`0.25`）直接解析字体二进制（TTF/TTC 带 `faceIndex`），持久 `thread_local` `Vec` 输入/输出缓冲（零 `from_raw_parts`），GPOS `kern` feature 优先 + `kern` 表回退，导出 `fs_*` C ABI 与精确错误码；产物为 `dist/audit_font_shaper.wasm`（当前 120,527 B，sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`；105,858 B 为 M72 时点值）。配套 JS 加载器在 **`src/font-shaper-rs/index.mjs`**（`loadFontShaper`/`FontShaper`，输出 `buildTextBundleAdvances` 并对接 `AdvanceCache`/`runtime.advanceProvider`） | **已合入主干**（M72，merge `d359d8e`） |

**提交与构建纪律（每条都是合并门禁级红线）**：

1. **`target/` 永不入库**：每个 crate 自带独立空 `[workspace]`（不修改、不新建根仓 `Cargo.toml`）和自己的 `.gitignore`（含 `/target`）。`cargo test` / `cargo build` 后产生的 `crates/**/target/` 绝不提交；若临时验证想完全不留 `target/` 目录，把环境变量 `CARGO_TARGET_DIR` 指到系统临时目录并在跑完删除。提交前必须 `git status --short` 与 `git diff --cached --name-only` 检查零 `target/` 文件混入，**严禁 `git add -f`**。
2. **不提交字体二进制文件**：`.ttf` / `.ttc` / `.otf` / `.woff` / `.woff2` 等字体二进制**永不入库**（版权边界 H7 与包体纪律）。测试夹具一律用代码纯字节构造最小合法 TTF（`crates/audit-font-shaper/src/fixture.rs` 与 `test/font-shaper-rs/fixture.mjs` 模式），真实字体测试只读系统已知字体路径（不存在时按规则回退候选或 `t.skip`），绝不把系统字体拷进仓库或 fixture。
3. **每改 Rust 源码必须重新编译并提交 `dist/` 下的 wasm 保持一致**：`dist/*.wasm` **提交入库**是为了让任何人 clone 后不装 Rust 直接 `npm test`；因此只要改了 crate 内任何 `.rs` 或 `Cargo.toml`/`Cargo.lock`，就必须执行 `cargo build --release --target wasm32-unknown-unknown --manifest-path crates/<crate>/Cargo.toml`，把 `crates/<crate>/target/wasm32-unknown-unknown/release/<crate_underscored>.wasm` 拷回 `crates/<crate>/dist/` 覆盖，跑过 `cargo test` 与对应 `node --test test/<...>` 后**将源码与 `dist/*.wasm` 放在同一个明确 pathspec 提交里一起提交**。只交 `.rs` 不交新 `dist/` 一律视为交付不完整。
4. **移植文件保留 PolyForm 出处注释，不改算法语义凑像素**：所有从 typora `c8b2f04` 移植的 `.rs` 文件首行必须保留 `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)`（许可证与主仓一致（PolyForm Noncommercial 1.0.0），仓库已公开开源；`Cargo.toml` `license` 与 `LICENSE` 均对齐主仓 `lowpoly-game` `LICENSE`）；上游算法 bugfix 同步必须显式 diff 移植并重跑基线 oracle 对拍，严禁手改 block/flex/grid 布局公式去凑像素差异。允许的机械改线仅限切断未移植模块依赖（如 M71 把 `compiled_style.rs` 两处 `crate::v2::WASM_BODY9_FAST` 改指同值 `crate::layout::WASM_BODY9_FAST`）。
5. **内存安全与 JS 侧纪律**：自有 Rust ABI **禁止 `Vec::from_raw_parts` 接管/释放共享输入指针**（只能用 `ptr::copy_nonoverlapping` 或下标读写持久 `Vec`）；JS 侧每次 `ensure_capacity` 后必须基于最新 `memory.buffer` 新建 `Uint8Array`/`Float32Array` 视图（防 `memory.grow` detach），不得缓存跨扩容的旧视图；`kernel/session.mjs` 与 `src/font-shaper-rs/` 保持纯 ESM、零 `node:` 导入、无 `eval(`/`new Function`、纯 LF。

## 3. 外部目录与根仓纪律（零触碰清单）

以下目录/文件对所有 audit agent **一律只读，严禁修改、checkout、reset、格式化或写入产物**：

- `games/**`（9 款游戏与 `switch-lab` 的源码、`site/`、`package.json`、`lowpoly.json`、git submodule HEAD）：**不改一行游戏源码**，包括不能以「优化皇战背景 Three 循环」为由直接改游戏仓（根 A 边界：需用户单独明确授权走游戏子仓独立 PR，见 `00` H1）。不得把 `games/boxhead/Boxhead_2Play.swf`、`games/*/decompiled/` 等反编译/原作研究资料复制进 `audit/` 或推上 GitHub。
- `audit-lab/**` 与主检出的 `D:\Projects2027\lowpoly-game\audit`（内层独立 `.git`）：Tower worker 在 worktree 内只写自己 mission `Scope` 列出的路径；`audit-lab` 虽在外层 `tower-base-20261224` 也按普通目录文件（mode `100644`/`100755`）跟踪，但它对应**独立公开仓 `Fzcpp/audit-lab`**（ADR-022 起为 GitHub 公开开源仓 public，并已按用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`）的镜像源，非 `audit-lab` scope 任务绝不修改；主检出 `D:\Projects2027\lowpoly-game\audit` 的内层 `.git` 只由 Chief 同步维护，worker 绝不进去 commit/push（见 ADR-016/022）。
- 所有 typora 工作树：锁定的 `D:/Projects2027/lowpoly-game/typora-wt-audit`、根仓 `typora/`，以及 `typora-wt-layout`、`typora-wt-render`、`typora-wt-verify`、`typora-perf` 等其他 agent 的 typora 工作树。连在 `typora-wt-audit` 里运行 `npm test` 以外的生成命令（如 `runtime-layout` 默认写 `out/runtime`、`conformance-typora` 写 `verify-output/`）都不允许——audit 需要的临时 bundle、emit 表、报告一律输出到 `audit/out/` 或 `audit/verify-output/`。
- 根仓非 `audit/` 范围的一切内容：`AGENTS.md`、`docs/**`、`.gitignore`、`.gitmodules`、`.github/**`、`scripts/**`、`hub/**`、`package.json`、任何 gitlink（不 bump `typora` 或 `games/*` gitlink，不用 `git add -u`）。Tower 模式下 `audit/**` 在本地 `tower-base-20261224` 上只是**普通目录文件**（git mode `100644`，严禁 `160000` gitlink），`audit/` 引擎本体不进根仓 `main`/`origin/main`、不挂 `audit` gitlink、不触发 Pages CI（`00` H8、ADR-003）；`audit-lab` 经用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`（ADR-022，仅 Chief 根仓发布步骤操作，worker 不在 Tower 分支加 gitlink）。
- `.team/**` 下的看板/任务/报告文件（`board.md`、`sprint.md`、`work/**`）默认只读（除非任务明确指派你写其中某报告路径）；**绝不触碰 `.team/chrome.lock` 和 `.team/slots/` 中属于他人的文件**（具体锁规则见 §5）。
- `.tower/**`（含 `.tower/comms/` 下 `state.json`、`missions/`、`inbox/` 等）：**绝不手工创建、编辑、删除或改名**任何协议文件，所有协议操作只能通过 `TowerExec` 工具调用 `tower.*` API。也不要读取其他 agent worktree 里的未提交改动并直接复制进自己的提交。
- `minigame-1`（`C:\Users\ScottMeyers\WeChatProjects\minigame-1`）等微信正式工程默认只读，未经用户明确指令不得同步或清理；微信开发者工具 `project_import` 会污染项目列表的规则见根仓 `docs/ARCHITECTURE-AND-VISION.md:254`。

## 4. 安全与凭证纪律

- 禁止读取、打印、回显、复制或以任何形式把任何 token / PAT / 密钥明文写入代码、文档、`.env`、配置、日志、截图或对话输出。
- 若任务确需调用 GitHub API（通常只有 Chief 在发布节点做；普通 audit worker 不推远端），仅从环境变量 `process.env.GITHUB_TOKEN || process.env.GH_TOKEN` 读取使用，验证身份只调 `GET /user` 且只输出 `login`，不在命令行参数或 URL 中拼明文 token（用临时 `http.extraheader` 环境变量注入方式见根 `AGENTS.md`）。
- 遵守 PolyForm Noncommercial 1.0.0 与公开发布纪律：GitHub 仓 Fzcpp/audit 与 Fzcpp/audit-lab 已按用户拍板公开（ADR-022）；package.json 保持 private: true 仅防误发 npm，不公开发布 npm 包、不为本仓单独开 Pages；严禁密码/私钥/token 入库。许可证与主仓 lowpoly-game 的 LICENSE 正文完全一致；不默认捆绑来源/许可证不明的字体文件（ADR-004）。
- **远端查询与推送纪律**：公开仓同样统一走带 token 的 API 与临时 extraheader，避免触发 Windows 凭据弹窗与凭据混乱（并非公开仓不带 token 不可读，而是防止凭据管理器误用本机其他凭据或弹窗卡住非交互会话）。远端状态查询一律走带 `Authorization: Bearer $GITHUB_TOKEN` 与 `User-Agent` 的 GitHub API（如 `GET /repos/Fzcpp/audit/commits/main`、`GET /repos/Fzcpp/audit-lab/commits/main`）；避免裸跑不带认证的 `git ls-remote` 或 `git fetch`。Chief 执行推送时用临时 `http.extraheader` 注入 token，并带 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 禁止交互式凭据提示，绝不把 token 拼进 remote URL。

## 5. Chrome 锁、并发槽与资源纪律

### 5.1 分阶段执行权限

- **纯文档 / 纯静态任务（含本次全批文档刷新）**：任务单声明「纯文档任务」时，禁止启动 Chrome、Playwright、任何浏览器或微信模拟器（含在 `audit-tencent` 上远程启动）；禁止 `npm install`；禁止联网。只允许纯 Node 脚本、纯 Node `npm test` 和只读 `git`/`rg` 查询。日常本地开发也不要在 `audit/` 执行 `npm install`——`audit` 自身零外部依赖，浏览器工具只读复用锁定 `typora-wt-audit` 已装好的 `playwright`（见 `tools/m0b/lib/playwright-resolver.mjs`）。
- **经任务单明确授权浏览器门之后**（M0b 采样、M1 原型对拍、M34 干净窗基线等均须任务单明确授权）：也必须严格按下列锁/槽规则执行，不得因「只是冒烟一下」「只开 5 秒」绕过。

### 5.2 锁与槽的位置（Tower worktree 特别注意）

锁与槽文件位于**主工作树根目录**的 `.team/` 下（即 `<主工作树根>/.team/chrome.lock` 与 `<主工作树根>/.team/slots/`），**不在你自己的 Tower worktree 的 `.team/` 下**（worktree 内通常根本没有 `.team` 目录）。用 ADR-002 的 `git rev-parse --path-format=absolute --git-common-dir` 取父目录得到主工作树根再定位，不要把锁建在 worktree 本地导致互斥失效。

### 5.3 三类任务规则（依据 `.team/README.md:66-87` 与 HANDOVER `03`/`06`）

| 任务类别 | 是否占锁/槽 | 规则 |
|---|---|---|
| 轻量 `npm test`（纯 Node） | 不占锁不占槽 | 任何 agent 随时可单次运行；不要循环或并发跑多个 `npm test`；持 `chrome.lock` 的其他计时任务在跑时也能跑单次轻量 `npm test`，但你自己不要在持锁计时窗内额外跑重任务 |
| 确定性浏览器门（像素、盒、DOM 对拍、conformance 等） | 占 **1 个** slot，不占 `chrome.lock` | 启动前先确认主根 `.team/chrome.lock` 不存在；在 `.team/slots/` 下建自己唯一的槽文件（内容写 `owner/task/start`），确认目录内活跃槽文件总数 **≤2** 且同一执行者只占 **1** 个；已满或存在 `chrome.lock` 则等待。运行中若出现 `chrome.lock`，不新启动子任务，已在跑的允许自然结束后立即释放槽。浏览器路径通过环境变量 `CHROME` 指定本机 Chrome |
| 正式计时 / 性能 A/B 门 | 独占持 **`chrome.lock`** | 建锁前严格排空循环等待：主根 `.team/slots/` 活跃非计时槽 = 0、OS 中 `chrome.exe` 进程数 = 0、`.team/chrome.lock` 不存在（参考 `HANDOVER-2026-12-24/03:15-16,51-58`）。原子创建 `chrome.lock` 并写 `owner=...; task=...; start=...; quiet=1`。持锁期间不启动任何 slot/微信模拟器刷新/重 Node 任务、不并发跑 `npm test`、写文档/分析报告不得持锁（或先在锁外写好、锁内只跑测试脚本） |

### 5.4 Windows 释放与防残留红线（`HANDOVER-2026-12-24/06:7-16`）

- **严禁 `Remove-Item`** 删除锁文件或槽文件（宿主策略拦截报 `PTC_PERMISSION_DENIED`）：释放 `chrome.lock` 或 slot 一律用 `Rename-Item`（或 Node `fs.renameSync`）改名为 `chrome.lock.released-<时间戳>` / `released-<原名>-<时间戳>.lock`，并在 `finally` 中执行（核对锁内容确属本任务后再改名，绝不把别人的锁改名释放）。
- 超时或异常中断后，先检查自己启动的 Chrome/Node 进程是否退出；陈旧锁（>45 分钟且无对应进程）只能由 Chief 清理，普通 agent 不删别人的锁。
- 正式计时 `windowValid=true` 必须同时满足并写入报告原始元数据：建锁前 `preSlotsBeforeLock=0`、`preChromeCount=0`、跑完 `postChromeCount=0`、`lockCreatedByWrapper=true`、`lockHeldThroughout=true`（或 `lockHeldThroughoutOuterRun=true`）、`lockReleased=true`（锁已释放且释放后文件不存在 `lockExistsAfterRelease=false`）、`scriptExitCode=0`、运行期 `foreignChromeMax=0`、context 无泄漏、`pageErrors` 符合门要求，以及锁内 pre/post 宿主探针漂移在协议门内（如 ±25% 探针门、loadAvg <60%，具体见 `06`）。**任何一项不满足则本次 A/B 作废重跑，禁止拿脏窗数字下切默认结论**（26.1fps 教训：`preChromeCount=16`）。
- 临时 worktree 清理先摘 `node_modules` junction（`fs.unlinkSync(junctionPath)` 只摘链接不删目标），再 `git worktree remove --force`，最后 `git worktree prune`；永不删除任何备份目录（`06:12-14`）。

## 5A. 腾讯云 Linux 执行机（audit-tencent）使用规范

### 5A.1 连接方式与环境事实

- **免密 SSH 别名**：本机 `~/.ssh/config` 已配置别名 `audit-tencent`（`HostName 192.144.189.93`、`User ubuntu`、`IdentityFile ~/.ssh/audit_tencent_ed25519`、`IdentitiesOnly yes`），直接执行 `ssh audit-tencent` 即可免密登录，不需要也不允许在命令中传递登录密码。
- **系统与资源**：Ubuntu 24.04 LTS（24.04.4 LTS），4 vCPU、7.5GiB 内存（按 4 核 8G 预算控制负载）。
- **Node 与 Playwright 位置**：Node 22.14.0 安装在 `/usr/local`（可执行文件 `/usr/local/bin/node`）；服务器上同时可能存在系统包自带的 Node，执行前先用 `/usr/local/bin/node -v` 或确认 PATH 核对版本。Playwright/Chromium 工具安装在 `/opt/audit-runner-tools`（运行浏览器脚本时按任务说明引用该目录下的依赖与浏览器，不要默认全局已装）。
- **Playwright 与 Chromium 已验证路径（已就绪可用）**：远端 Node 模块解析目录为 **`/opt/audit-runner-tools/node_modules`**（Playwright **1.55.0**，包入口 `/opt/audit-runner-tools/node_modules/playwright`，可用 `NODE_PATH=/opt/audit-runner-tools/node_modules` 或 `createRequire` 指向该目录解析），Chromium **140** 二进制通过环境变量 **`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`** 解析（已实测可启动并正常渲染中文）；运行浏览器脚本时必须带上 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright` 并引用上述 `node_modules` 下的 playwright，不要默认全局已装或临时联网下载浏览器。机器另有 165GB 磁盘、npm 10.9.2，`sudo -n` 免密可用（仅按 Chief 授权的系统维护使用，受 §5A.4–5A.5 约束）。
- **Linux 实测记录**：已在远端对独立检出的 `audit` 跑通纯 Node `npm test` 全绿（无外部 `games/`/`typora` 兄弟目录时按设计 skip 5 项：如早期独立 clone 60 pass / 0 fail / 5 skip、合并 M20 后 98 pass / 0 fail / 5 skip，具体 pass 数随当时合入测试集变化，引用时注明对应 commit）；M30 看板 UI 在远端 Chromium 实测 22/22 检查通过。

### 5A.2 凭据红线

- **密码凭据禁止写入本文件或任何仓库文件**：服务器明文密码从未入库，今后也绝不入库；代码、文档、`.env`、测试夹具、提交信息、日志、截图与对话输出中都不得出现该密码。
- **只可使用本机私钥 / SSH 别名**：登录与远程执行一律走 `ssh audit-tencent` 及对应专用私钥 `~/.ssh/audit_tencent_ed25519`；禁止用密码自动填充方式登录，禁止读取或复制私钥正文到仓库、远端目录或输出中。私钥缺失或免密失效时报 Chief 处理，不自行改回密码认证。

### 5A.3 适用用途与授权边界

- **Linux 全量 `npm test` 跨平台 / LF 校验**：验证测试与脚本在 Linux 路径分隔符、大小写敏感文件系统及 LF 换行下的表现。
- **固定 Linux Chrome 像素与盒对拍**：使用 `/opt/audit-runner-tools` 中固定版本的 Playwright Chromium 做像素与盒对拍，减少 Windows 本机 Chrome 版本/字体环境波动；报告必须写明 OS、Chrome/Chromium 版本与运行环境，容差仍严格执行 §6（不得借换平台放宽 `inkMassMax`、盒容差等硬门）。
- **自有 Rust crate wasm 编译 / 重编一致性验证（ADR-021）**：在 Linux 环境用 `wasm32-unknown-unknown` target 编译 `crates/audit-font-shaper` 与（合入后）`crates/audit-layout-kernel`（构建目录限 `~/audit-work/<任务>/` 下快照内或指定临时 `CARGO_TARGET_DIR`，跑完清理），对照重编产物与仓库提交的 `crates/*/dist/*.wasm` 的一致性（哈希或导出行为）；外部只读参照 `layout_kernel.wasm` 不重编不修改。
- **与 Windows 对照的环境无关性判定**：同一 commit / 快照在 Linux 与 Windows 双端跑同一组门，区分代码逻辑缺陷与平台、换行、字体差异。
- **授权边界**：§5.1 的分阶段浏览器权限同样适用于远端——任务单未明确授权浏览器门时，在 `audit-tencent` 上只跑纯 Node 测试与编译校验，不擅自启动 Playwright/Chromium。
- **远端浏览器门与本机锁/槽隔离**：远端 `audit-tencent` 上的浏览器门在服务器本地独立执行，**不占本机主根 `.team/slots/` 槽位、不占用本机 Chrome 计时资源**；禁止在本机 `.team/` 下创建、改名或释放任何冒充远端运行的 `chrome.lock` 或槽文件（也不得在远端目录造无效的本机锁文件）；若同一任务需在本机同时跑 Chrome 对拍，本机部分仍严格按 §5.2–5.4 申请 slot / `chrome.lock`。

### 5A.4 共享资源与操作纪律

- **共享执行资源定位**：服务器属于全项目共享执行资源，不属任何单一 agent 独占，也不是生产部署机。
- **工作目录隔离与清理**：所有代码检出、构建输出与临时文件一律放在 `~/audit-work/` 下按任务命名的专用子目录（如 `~/audit-work/<任务名>/`），不得散落在家目录根、`/tmp` 根或 `/opt/audit-runner-tools` 内；不在服务器上无限堆积旧检出与产物，任务结束后删除本任务不再需要的快照、构建产物与临时凭据，并确认无本任务遗留进程。`/opt/audit-runner-tools` 由 Chief 统一维护，普通任务只读使用，不随意升级、重装或清空。
- **浏览器并发与进程收尾**：使用 Playwright / 浏览器时一次只开 **1 个 Chromium 实例**（4 核 8G 资源预算，不开多实例并行压测）；跑完在 `finally` 或退出清理逻辑中关闭 browser/context/page 以及临时静态服务器、HTTP 服务等子进程，结束后自查无残留 Chromium / 测试服务器进程。
- **不改系统与其他服务**：日常以 `ubuntu` 普通用户身份操作，不用 root 身份持久改系统（不擅自 `sudo` 改全局配置、系统服务、apt 源或环境变量）；不停止、重启或改动服务器上其他服务与他人的进程/目录。确需系统级变更时先报 Chief 审批。
- **Token 与仓库代码获取**：不在服务器上保存 token 明文（含 `.env`、脚本、shell 历史与 git 配置），不在 git remote URL 里嵌 token。需要把代码快照传到服务器时，优先在本地用 `git archive` 导出指定 commit 的工作快照（保留仓库内 LF 换行，且不含 `.git` 凭据与远端配置），再用 `scp` 传到 `~/audit-work/<任务名>/` 解压（同时避开远端访问 GitHub 主站偶发超时与凭据残留）；确需在线拉取时使用临时认证（如临时 `http.extraheader` 环境变量注入，不落 `.git/config`）或 deploy key，用完立即清理凭据文件与临时认证配置。服务器默认只跑验证、不执行 `git push`。

### 5A.5 网络特性与软件安装（已实测）

- `github.com` 主站网页 HTTPS **偶发超时**（网页访问与走主站的 HTTPS 克隆都可能卡住或超时），因此不要把服务器直接从 GitHub `git clone` 当作默认路径——优先按 §5A.4 从本地 `git archive` + `scp` 传快照。
- **已实测可达**：`api.github.com`、`registry.npmjs.org` / `registry.npmmirror.com`，以及 `nodejs.org` / npmmirror 二进制源。
- **npm 加速**：在服务器上安装 npm 依赖可使用 `npm ci --registry=https://registry.npmmirror.com`（或 `npm install --registry=https://registry.npmmirror.com`）加速；该镜像参数仅作为命令行临时参数使用，不为此在仓库内提交改写 registry 的配置文件。
- **apt/dpkg 串行铁律（已发生过的运维事故教训）**：**严禁同时运行两个 `apt`/`apt-get`/`dpkg` 进程**。曾因并发 dpkg 造成 dpkg 状态写入中断；任何系统包操作前必须确认前一个 apt/dpkg 进程已完全退出，若状态损坏须先串行执行 `sudo dpkg --configure -a` 修复后再继续，绝不在后台并行装包。

## 6. 测试、性能与像素门纪律

1. **每次交付必跑纯 Node 门**：在 `audit/` 下执行 `npm test`（等价 `node --test`）并确认 0 fail、0 非预期 skip。报告里写实际运行命令与 `pass`/`fail` 数，不要写「应该能过」。
2. **测试不依赖浏览器与外部绝对路径**：`test/*.test.mjs` 必须能在只有 `audit/` 源码的干净 clone（没有同级 `typora-wt-audit` 或 `games/`、没有 `node_modules`、未安装 Rust 工具链）下通过。自有 crate 的测试直接读取已提交入库的相对路径 `crates/<crate>/dist/*.wasm` 做 `WebAssembly.instantiate`（自包含测试永不 skip）；与外部基线 `layout_kernel.wasm` oracle 或 `games/` 对拍的集成测试可用 `process.env.AUDIT_TYPORA_ROOT` 或四级解析定位，缺外部目录时明确 `t.skip(...)` 并在总结中说明；但 smoke 与自有核心纯逻辑测试不得 skip 充数。
3. **golden 与像素门（不可让渡，`00` H2–H4）**：
   - golden/reference 只能来自原版 Chrome（官方 `tools/golden.mjs` / `tools/reference.mjs` 或等价的纯 Chrome 采集器）在**同一游戏源码**上生成；禁止手改像素、禁止拿 typora 或 audit 渲染图重生成 golden。
   - 对 Chrome 原版：`inkMassMax=0.15`（`tools/conformance-typora.mjs:44`）、`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`（`:40-42`）一律不放宽；盒容差 **≤0.5px**（比基线 conformance 的 `tolerance=3` 严，`conformance-typora.mjs:39,77`）。AA 残差如实报告，不拿 AA 当超容差借口。
   - **内部增强门** `delta>4=0` / `maxDelta≤2`（停稳）**只**用于 IR 新路径与旧管线同引擎两臂对拍；不得拿它去卡跨引擎字体 AA，也不得拿对 Chrome 的容差去放宽内部两臂回归门。
   - **DPR 策略**：默认 `maxRenderScale=2` / `maxPixels=2200000` 不妥协（`src/page/boot.js:140-156`），禁在门里注入 `dprCap` 或 `__typoraRenderScaleMax` 降分辨率；M1 必须 DPR=1 与 DPR=2 双测，报告回读实际 renderScale 与 backing store 像素（headless CDP 改 `deviceScaleFactor` 后须显式触发 resize，见 `docs/ARCHITECTURE-AND-VISION.md:150`）。
4. **双口径与防假绿**：
   - 同时报告峰值 `frameMs` 与点击→完整上屏总墙钟（附 `row.t` 与 `syncMs`），严禁把峰值帧耗时当点击总时延、严禁用分片后单帧指标冒称界面已完整呈现（`00` H6）。
   - 必须附 `tierCounts` 或等效分层证据，证明 M1/M2 达标时目标场景确实跑在 L1/L2 而不是偷偷回退 L3。
   - 真实 GL 计数用包装 context 统计 `drawArrays*`（`drawArrays`/`drawArraysInstanced`）/`useProgram`/`bindFramebuffer` 并**剔除 Three** 自身调用，报告归属判定方式。
   - 改 `compat` 级联/选择器复用代码时防陈旧 bundle 假绿：必须现打 fresh bundle 并核 sha256 与标记字符串（`00` §2.2）；不要用 `runtime-layout.mjs` 的原生 `getComputedStyle` 路径证明 audit 级联等价；注意 `__typoraLayoutTrace` 开启会改变 `rust-backend` 计时分支与 `kernelDetail` 分配（`src/layout/rust-backend.js:1910,2448`），arms 条件必须对称。
5. **对 `perf-cases` 的准确态度（基线 `c8b2f04` 现行代码已核）**：
   - **已修复，如实承认已修复**（#282/#283/#284 已合入基线【代码实证】）：`metrics-adapter.mjs:143-159` 已优先使用官方 `globalThis.__typoraMetrics` 并与 `lastFrame`/rAF 兜底对齐；`run.mjs:25` 支持 `--exclusive`，`:101` 建锁前排空等待；`perf-cases/lib/gate.mjs:187-197` 定义 `windowValid`，`:199-269` 的 `evaluateGate` 已包含负例假开关拒绝（`expectInvalid`）、非预期 invalid/`functionalOk===false` 拦截与 render-tooth / 非预期 render suspect 检查。不要再批评「v2 假开关无人管、render 负例不入门、没有 `__typoraMetrics` 对齐」这些已被 #282–#284 修掉的旧问题。
   - **仍存在、如实列为限制**：① `perf-cases/budgets.json` 中仅 1 条 `composed` 结构项 `confirmed: true`（`budgets.json:3` 注释明确说明），`engine.avg.runBuilds` 与 `raf.p95` 均 `confirmed: false`，而 `gate.mjs:203` 只评估 `confirmed === true` 预算——所以现成 `--gate` **尚不构成引擎性能硬门**；② `computeWindowValid`（`gate.mjs:187-196`）检查独占锁/进程数/context 计数等，但**不包含 `scriptExitCode=0`、宿主 pre/post 探针漂移与 loadAvg 条件**（调用点在锁释放后 `run.mjs:616-644`）；③ 其指标是 typora 口径（`runBuilds`/`collectMs`/`drawMs` 等），没有 audit 的实例 draw、槽补丁数、`tierCounts`。因此 audit 只复用其场景轨迹、`minTravelPx`、`assertState`、renderChecks 差分之差与 `--profile` 聚合思路（`run.mjs:294,313-327,627-629`），**metrics-adapter 与硬门预算由 audit 自己的 harness 重写**（详见 `06`）。

## 7. Git 本地提交规范（严禁 push）

1. **只提交自己 scope 的文件**：使用明确 pathspec，例如：
   ```bash
   git add audit/package.json audit/typora-baseline.json audit/.gitignore audit/test/smoke.test.mjs audit/README.md audit/AGENTS.md audit/docs/00-VISION-AND-BOUNDARIES.md audit/docs/01-ARCHITECTURE-OVERVIEW.md audit/docs/DECISIONS.md
   git commit -m "docs(audit): add charter, architecture overview, decisions and baseline smoke"
   ```
   **严禁** `git add -A`、`git add .`、`git commit -a`、`git commit -am`（会把别的 agent 未完成的改动、根仓已有脏状态或其他游戏 gitlink 卷进来）。
2. **提交前后核查**：
   - 提交前 `git status --short` 确认只列出你的 scope 文件（其他 worktree 文件不应出现在你 worktree 里，若出现非自己产生的改动，不要 stage、不要还原，报告 tower）。
   - 不提交 `out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log`、截图或测试生成的大 JSON；`.gitignore` 只忽略本地产物不忽略源码/docs。
   - 在 worktree 内确认 `git ls-files --stage audit`（对已跟踪项）mode 为 `100644` 普通文件，不是 `160000` gitlink；若发现 `audit/.git` 意外出现在你的 worktree（正常不应出现），不要 stage `audit` 目录，改为逐个文件显式 `git add audit/<file>` 并排查原因。
   - 提交后记录 `git rev-parse HEAD` 写入汇报。
3. **不 push、不开 PR（过渡期仍生效；PR Flow 目标态由 Chief/桥脚本执行）**：worker 不要 push 到 `origin`（`Fzcpp/lowpoly-game`）、不要建 GitHub PR、不要直接 push 到 `https://github.com/Fzcpp/audit.git`。本地提交完成后调用 `tower.complete({ report })`；Tower 独立评审后合并进本地 `tower-base-20261224`，由 Chief（或评审通过的 `tools/pr-gate/pr-bridge.mjs --apply`）按 [`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md) 统一镜像发布到公开开源仓 `Fzcpp/audit`（ADR-001/022），并在 PR Flow 切换后以 `main` 唯一长期主干 + 短命分支 + PR 必需检查 + 串行合并队列运作。`audit` 引擎发布不适用根仓 gitlink 规则（`audit` 无根仓 gitlink）；`audit-lab` 子模块 gitlink 规则仅适用于 Chief 按 ADR-022 在根仓发布分支执行 `games/audit-lab` 接入。

## 8. Tower 协作与汇报协议

所有协作协议流量只通过 `TowerExec` 工具执行 `tower.*` API，绝不手改 `.tower/comms/`：

- **任务进度维护**：开工与推进中用 `tower.mission({ id: "M<编号>", ... })` 维护状态/备注；**完工前必须把每一条 task 用 `task_done` 标记 done**（`task_done` 传单条任务文本的子串字符串，不是数组）。只有确实不适用时才用 `task_drop` 并给 `task_drop_reason` 明确理由——merge gate 会拦截 open tasks。worker 只能更新自己的 mission。
- **收件箱响应**：运行中收到新消息提醒或在步骤边界主动调用 `tower.inbox.list()` 查看；立即按消息要求调整工作，处理完用 `tower.inbox.ack({ message_ids: [...] })` 确认（ack 数组是 messageId 列表）。`tower.complete` 会在有未读消息时拒绝执行。
- **歧义升级不猜 scope**：若 mission、Context 与代码事实出现实质性冲突（例如统一数字与实测代码行为矛盾且无法按证据分层消解），或需要改动 scope 外文件才能完成任务，先 `tower.mission` 记录 blocker，并用 `tower.send({ to: "tower", subject: "clarify-request", body: "需要拍板的具体问题、已核代码证据与可选方案" })` 请求 tower 裁决；**不要直接向人类用户提问**，也不要擅自绕过 scope。
- **超 scope 发现用 `tower.finding`**：发现属于其他 owner 文件的 bug、文档过期数字或改进点，用 `tower.finding({ type, title, severity, summary, location, details, suggested_fix })` 登记（`suggested_fix` 必填），不要自己越界改。
- **完工标准动作顺序**：
  1. 跑完应跑的验证（当前阶段至少 `cd audit && npm test` 或 `node --test`）与 `git status --short` 白名单检查；
  2. 明确 pathspec 本地 commit；
  3. 调用 `tower.inbox.list()` 处理并 ack 所有未读消息，并用 `tower.mission({ id: "M<编号>" })`（不带 patch 字段）重读 mission 确认任务未被中途修改、所有 task 已 done；
  4. 调用 `tower.complete({ report })` 提交报告（在 `tower.complete` 之前不要再调用 `tower.mission` 把 status 改成别的终态，也不要手动发 `tower.send` 冒充完工）。`report` 必须包含：所建/所改文件清单、核实过的关键代码事实（附基线 `c8b2f04` `路径:行号`）、自检命令与实际输出摘要、提交 SHA，以及所有标记为待 M0/M1 实证的不确定点。
