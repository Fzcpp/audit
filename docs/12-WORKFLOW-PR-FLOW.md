# 12 — 协作工作流：GitLab Flow（release-branch 模型，GitHub 托管）

> 本文件是 `audit` 仓库协作流程的单一事实源（2026-12-25 用户拍板：采用 **GitLab Flow（release-branch 模型）**，仓库托管在 GitHub `Fzcpp/audit`；2026-12-31 按 **ADR-033** 细化当前 Tower 阶段日常集成拓扑与清理/验收时点政策，2027-01-01 按 **ADR-034** 修订模型策略并将并行度改为弹性目标约 60，随后按 **ADR-035** 将并发收敛为硬上限 32、持续目标约 26–30，最后由 **ADR-036** 将全员后台 worker 与 reviewer 模型统一为显式 `Unsee/kimi-k3.2-flash`（max 思考，取代 ADR-034/035 的 `UnseeFast/deepseek-v4.1-flash-1214` 模型条款））。当前流程分两条明确路径：**日常路径（现行）**走本地 `audit-tower-base` + Tower 独立评审与 `tower.merge` + Chief 直推 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`；**GitHub PR / 里程碑发布路径（可选或里程碑节点）**走 `release/vX.Y`、backport PR、`scope-guard`/`directed-tests`/`kernel-gate` 与标签门。同步规则：`AGENTS.md` §1A/§7、`README.md`、`docs/10-ENGINEERING-HANDBOOK.md` §9、`.github/**`、`tools/pr-gate/README.md` 与外层根仓 `AGENTS.md`「audit 项目」小节必须与本文件保持一致（路径均相对本仓仓根，仓根即 audit 内容，无 `audit/` 外层前缀）。

## 1. GitLab Flow 原则与当前 Tower 日常集成拓扑

GitLab Flow 是介于 Git Flow 与 GitHub Flow 之间的轻量分支模型。在 `audit` 仓库，它用于 **GitHub PR 与里程碑发布路径**；当前 Tower 高并行阶段的日常集成按 **ADR-033** 在其上作阶段细化。核心原则：

1. **主干永远可构建、可验证**：远端 `main`（`Fzcpp/audit`）是唯一长期远端主干；当前 Tower 阶段日常改动在短命任务分支上开发，经 **Tower 独立评审（`tower.review`）+ `tower.merge`** 合入本地集成分支 **`audit-tower-base`**，再由 **Chief** 显式推送 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`（ADR-033 日常路径，不逐合并走 GitHub PR）。走 GitHub PR 路径时，改动通过短命分支 + PR 合入目标分支，禁止绕过评审直推、禁止长期积压的混合大分支；任何角色都禁止强推（`--force`）远端历史。
2. **一个改动 = 一个短命任务分支（PR 路径再配一个 PR）**：日常 Tower 任务分支基于 `audit-tower-base`（或由 Tower 分配基线）切出，与 mission 一一对应，合入后由 `tower.teardown` 清理 worktree；启用 GitHub PR 路径时，分支从目标 `main`（或 `release/vX.Y`）切出，PR 合并后自动删除。
3. **需要版本发布时才切 release 分支**：远端 `main` 是长期主干；到里程碑从 `main` 切受保护的 `release/vX.Y` 并打 `vX.Y.Z` 标签。没有独立的生产/预发部署环境，因此**不采用**环境分支（staging/production）变体，也**不设远端长期 `dev` 分支**（单仓单包 + 本地 `audit-tower-base` 承担日常并行集成；曾短暂创建的远端 `dev` 已于 2026-12-25 删除）。
4. **Upstream first（上游优先，里程碑/发布政策保留）**：任何 bugfix/hotfix 必须先在主干修复（日常先进本地 `audit-tower-base` 并由 Chief 同步到远端 `main`；PR 路径经 PR 合入 `main`），再把修复 **`git cherry-pick -x`（backport）** 到受影响的 `release/vX.Y` 分支；**禁止**把 release 分支反向 merge 回 `main`，也禁止只在 release 分支上单独修复而丢掉主干修复。
5. **小步提交、清晰历史**：提交信息遵循 Conventional Commits；Tower 日常合入用 `tower.merge`（merge commit），GitHub PR 路径代码用 merge commit 保留 PR 历史（docs/chore 单提交 PR 可用 squash）；每次合入保留 mission 编号（走 PR 时附 PR 链接）。
6. **门禁与评审分离（两条路径如实区分）**：
   - **日常 Tower 路径（现行 ADR-033）**：准入 = 独立 Tower reviewer 评审 clean（`tower.review`）+ Tower merge gate + §10 迁移期底线（build 成功、架构/数据完整性/内存安全/ABI 契约正确；文档/白名单任务另跑 `node --test test/smoke.test.mjs` 与 `git diff --check`）。Chief 直推 `audit-tower-base:main` **不会触发** GitHub PR 必需检查（`scope-guard`/`directed-tests`/`kernel-gate`），文档与汇报**严禁声称这些 PR 检查在 Tower 直推上运行或通过**。
   - **GitHub PR 与 `release/*` 路径**：在启用 PR 路径（外部协作、用户点名或里程碑 backport PR）时，`main` 与 `release/*` 的 PR 准入要求必需检查（`scope-guard`、`directed-tests`、`kernel-gate`）全绿 + 评审通过（第一阶段 `review-clean` 标签门，独立 bot 账号后升级原生 Approve）；`release/*` 只接受 backport PR；禁止强推与删除受保护分支。

## 2. 分支模型

```text
【日常 Tower 集成路径（现行，ADR-033）】
本地 audit-tower-base（本地日常集成分支，承载 Fzcpp/audit 内容树，仓根无 audit/ 前缀）
 ├── feat/<mission>-<slug> / fix/<mission>-<slug> / docs/<slug> ...  （位于 .tower/worktrees/wt-N，从 audit-tower-base 或 Tower 分配基点切出）
 │    → worker 按 scope 提交（不 push）→ tower.review 独立评审 → tower.merge → 本地 audit-tower-base
 └── Chief 显式推送：git push https://github.com/Fzcpp/audit.git audit-tower-base:main
      （用临时 http.extraheader + GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never；绝不推本地 main 或默认 origin）

【GitHub PR / 里程碑发布路径（可选路径 + 里程碑发布政策）】
main（Fzcpp/audit 远端唯一长期主干；里程碑来源；PR 路径受分支保护）
 ├── feat/<mission>-<slug>    → PR → main → 自动删分支
 ├── fix/<mission>-<slug>     → PR → main
 ├── docs/<slug>              → PR → main
 ├── test/<slug>              → PR → main
 ├── chore/<slug> / ci/<slug> → PR → main
 ├── release/vX.Y             （里程碑冻结：从 main 切出，受保护；仅接受 cherry-pick -x backport PR）
 │    └── tag vX.Y.Z          （annotated tag）
 └── hotfix/<slug>            （紧急修复分支：PR 到 main；必要时由 main 的修复 commit cherry-pick -x 到 release/vX.Y）
```

### 2.1 分支命名

| 类型 | 命名 | 说明 |
|---|---|---|
| 日常集成分支 | `audit-tower-base`（仅本地） | 当前 Tower 阶段本地日常基分支，树即 audit 内容（无 `audit/` 前缀）；由 Tower `tower.merge` 合入、Chief 推送 `audit-tower-base:main` |
| 功能 / 审计任务 | `feat/<mission>-<short-slug>`（如 `feat/m198-pr-bridge`） | 日常 Tower 从 `audit-tower-base`（或 Tower 分配基点）切出；PR 路径从 `main` 切出；优先保留 mission 编号 |
| 缺陷修复 | `fix/<mission>-<short-slug>` | 同上，按所选路径从 `audit-tower-base` 或 `main` 切出 |
| 文档 | `docs/<slug>` | 只改文档与测试白名单时使用；Tower worktree 分支沿用 Tower 分配的 `feat/<mission>-...` 名亦可 |
| 测试加固 | `test/<mission>-<slug>` | 仅测试目录 |
| 工程/CI | `chore/<slug>`、`ci/<slug>` | 构建、流程、脚本 |
| 发布冻结 | `release/vX.Y`（如 `release/v0.1`） | 里程碑从 `main` 切出，只接受 backport PR |
| 紧急生产修复 | `hotfix/<slug>` | 从 `main` 或受影响 `release/vX.Y` 切出；修复提交须先合入 `main`（或日常经 `audit-tower-base` 同步至 `main`），再 `cherry-pick -x` |

- 禁止远端长期 `dev` / `develop` 类集成分支，禁止长期 feature 分支；worker 禁止直接在 `main`（无论远端 `main` 还是本地外层历史 `main`）上 commit 或 push。
- 禁用分支名：`master`、`develop`、`dev`、个人名字分支。
- 分支合并后由仓库设置自动删除（PR 路径）；本地 Tower worktree 与任务分支由 `tower.teardown` 统一清理。

### 2.2 提交信息规范（Conventional Commits）

```text
<type>(<scope>): <subject ≤72 chars>

<body: 动机 / 关键决策 / 关联 mission 或 issue>
<footer: Refs: M198 / Backport-of: <sha> / Signed-off-by?>
```

- `type`：`feat`、`fix`、`docs`、`test`、`refactor`、`perf`、`chore`、`ci`、`build`。
- `scope`：模块名（`ir-loader`、`dom-bridge`、`pr-gate`、`workflow` 等）。
- 一个 commit 只做一件事；大改拆分 commits；禁止把生成物、日志、临时探针混入提交。
- mission 编号写在 subject 或 body（如 `(M198)` 或 `Refs: M198`）。

## 3. 生命周期与 PR 模板（日常 Tower 路径 vs 可选 GitHub PR 路径）

日常合并**不要求**开 GitHub PR；下表「Tower 日常路径」列是当前默认执行链，「可选 GitHub PR 路径」列仅在启用 PR 流（外部协作评审、用户点名或里程碑 backport PR）时执行：

| 阶段 | Tower 日常路径（现行，ADR-033） | 可选 GitHub PR 路径 |
|---|---|---|
| 规划 | `tower.plan` 建 mission（含 scope 与硬门约束） | 从目标 `main` 切短命分支，开 **Draft PR** |
| 编码 | worker 在 `.tower/worktrees/wt-N` 按 scope 提交（**不 push**） | Draft PR 分支增量提交并由获授权者推送；可挂 `coding` |
| 交付 | worker `tower.complete` 交卷 | PR 转 Ready，挂 `review-needed` |
| 评审 | 独立 Tower reviewer 只读审查，用 `tower.review` 记录结论（绑定 `reviewed_tip`） | 评审结论同步为 PR 评论；clean 打 `review-clean`，否则打 `changes-requested` |
| 返工 | 新 worker 接同一分支续改（不复用旧上下文），重审 `reviewed_tip` | 同一 PR 追加 commit；打回 `review-needed` |
| 合并 | 评审 clean + merge gate → `tower.merge` 串行合入本地 `audit-tower-base` → Chief 直推 `audit-tower-base:main` 到 `Fzcpp/audit` | 必需检查（`scope-guard`/`directed-tests`/`kernel-gate`）全绿 + `review-clean`；合入 `main`；自动删分支 |
| 收尾 | mission 关闭，worktree 由 `tower.teardown` 清理；台账按派单 scope 更新 | 更新 `docs/09`/`docs/11` 证据台账；里程碑时按 §5 发布 |

### PR 模板必填字段（`.github/pull_request_template.md`）

- Mission 编号（`Mxxx`）与任务标题
- Scope：逐行声明允许改动的路径（`scope-guard` 按此比对 diff，超出即失败）
- 基线 commit：分支切出时的 `main` / 本地基线 SHA
- 定向测试：真实命令 + 真实退出码 + pass/fail/skip 数（重定向日志查退出码，禁止管道覆盖）
- 硬门声明：逐项勾选未改容差/预算/`windowValid`、未手改已落盘报告 JSON、未伪造像素/计时通过
- 证据分层：【代码实证】【估算/推断】【未证实待验】
- 关联 issue/mission；是否跨模块公共 API；是否需要更新文档/台账

### PR 规模与卫生

- 一个 PR 只做一件事；软上限 **≤400 行变更**（不含测试/文档/lockfile/夹具），超出应在 PR 正文说明理由或拆分。
- 禁止混入：`out/`、`verify-output/`、`.cache/`、`node_modules/`、`target/`、`.tower/`、`*.log`、快照临时目录（如 `.m*rev-tmp/`、`m*-probe.mjs`）。
- PR 合并前必须基于最新目标分支（up-to-date）；如目标分支前进则 rebase 或 merge 同步，重新跑必需检查。注意：本节 rebase/同步纪律只针对走 GitHub PR 的短命分支；Tower worker 日常分支按 Tower 指令集成，worker 不自行 push 或 force-push。

## 4. 必需检查、评审与合并准入（GitHub PR 路径准入；日常 Tower 路径见 §10.2）

> **适用边界（ADR-033）**：本节 `scope-guard` / `directed-tests` / `kernel-gate` 与 `review-clean` 标签门是 **GitHub PR 路径**（外部协作、用户点名走 PR、里程碑 `release/vX.Y` backport PR）的合并准入规则。当前 Tower 日常合并走「独立 Tower 评审 + `tower.merge` 入本地 `audit-tower-base` + Chief 直推 `audit-tower-base:main`」，**不会触发也不会运行这些 GitHub PR 必需检查**；任何文档或汇报不得把 Tower 直推写成「已通过 `scope-guard`/`directed-tests`/`kernel-gate`」。

**必需状态检查（GitHub PR 路径，`main` / `release/*` PR 触发）**：

| 检查名 | 作用 | 实现 |
|---|---|---|
| `scope-guard` | PR diff 文件清单与 PR 正文 Scope 段比对；越界或污染文件即失败 | `tools/pr-gate/scope-check.mjs`（M188） |
| `directed-tests` | 按改动路径映射 module → `test/<module>/`，单进程 `--test-concurrency=1` 定向测试，透传真实退出码；无映射兜底 `test/smoke.test.mjs` | `tools/pr-gate/directed-tests.mjs`（M188） |
| `kernel-gate` | Rust 内核与统一核心门：`cargo test`、wasm32 构建、统一核心导出面/ABI 校验与 `check-core` 检查 | `.github/workflows/pr-gate.yml` `kernel-gate` job（具体核心导出面与 ABI pin 以 workflow 与 `tools/air-core-gate/` 实时源码为准，历史 `112`/`0x7e` 注释不作现行 pin） |

**路径触发过滤**（`on.pull_request.paths`，以 `.github/workflows/pr-gate.yml` 实时文件为准；本任务核对为 `src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`docs/**`、`reports/**`，以及根级 `README.md`、`AGENTS.md`）：纯根文档-only PR（只改根级 `README.md`/`AGENTS.md`，PR #76/M299 即此形态）也须触发 `scope-guard` + `directed-tests`（无映射走 smoke 兜底）+ `kernel-gate`，三项检查须出现且全绿才能走 PR 合入；此仅扩大触发面，不放宽任何门禁判定（M302 回归测试 `test/pr-gate/workflow-paths.test.mjs`）。

**合并准入（GitHub PR 路径，第一阶段标签门）**：

1. PR Ready，模板必填项齐全；基线 commit 可定位；
2. `scope-guard`、`directed-tests` 与 `kernel-gate` 全绿（`ci-failing` 不得残留）；
3. 独立评审 clean：PR 评论有评审结论且带 `review-clean` 标签；非 clean 必须 `changes-requested` 并逐项列 Findings；
4. 分支与 `main` 同步（无冲突、非 stale）；无 `blocked` 项；
5. **提交信息与 PR 标题符合 Conventional Commits**；PR 模板硬门声明完整；
6. **串行合并**：同一时刻只合一个 PR（GitHub 合并队列 REST 端点在本仓库计划暂不支持，返回 404）；按 §1 第 5 条以 `merge commit`（docs/chore 单提交可 squash）合入目标分支；合并后自动删 head 分支。
7. 评审/合并不得放宽任何硬门阈值（`docs/06` / `docs/00`）；静态/纯 Node 证据不得写成里程碑硬门全过。

> 同账号限制：所有 agent 共用同一 GitHub token，不能原生 Approve 自己的 PR。第一阶段以 `review-clean` 标签 + 独立评审记录为准入；后续启用独立 bot 账号后，在分支保护中开启 Required approvals（≥1 非作者）与 CODEOWNERS 路径评审，并同步修订本节。

## 5. 发布流程（release-branch 模型，里程碑发布政策保留）

> 本节里程碑发布、backport `git cherry-pick -x`、annotated tag `vX.Y.Z` 与 upstream first 规则**不受 ADR-033 日常 Tower 直推拓扑影响，继续完整保留**。按 ADR-033，浏览器冒烟、像素/盒对齐、性能优化与 M1/M2/M3/L3/L4 硬门验收在架构达到 100% 最终形态之后统一运行；只有相应里程碑硬门真实达成后才执行对应里程碑发布，不得提前宣称门已过（M1/M2/M3/L3/L4 在实测通过前维持未通过/未验表述）。

### 5.1 里程碑发布

1. 里程碑门禁达成（`docs/06` 指定的门声明、全量纯 Node `npm test` 0 fail、证据台账 `docs/11` 已更新；架构未达 100% 终态而处于延后执行期时，对应硬门尚未达成，不得切正式里程碑发布冒充验收完成）。
2. 从最新 `main` 创建 `release/vX.Y`（如 `release/v0.1`），对该分支开启保护（只接受 PR；套用 `scope-guard` + `directed-tests`）。
3. 在 `release/vX.Y` 上只接受 **backport PR**（cherry-pick 自 `main` 的修复 commit）；禁止在该分支做新功能。
4. 打 annotated tag：`git tag -a vX.Y.Z -m "audit vX.Y.Z"` 并推送 tag；GitHub Release 说明列出包含的 PR 编号、全量测试结果与已知限制。
5. 同步公开仓 `Fzcpp/audit` 与 `audit-lab` 数据（按 `docs/10-ENGINEERING-HANDBOOK.md` §6 / §9）；发布说明引用 `docs/11` 对应证据条目。

### 5.2 热修复 / Backport（Upstream first；backport 到 `release/*` 走 PR 路径）

```text
1. 在 main 上开 fix/<mission>-<slug> 分支 → PR → 必需检查 + review-clean → merge commit 合入 main。
2. 对每个受影响的 release/vX.Y 开 backport/<version>-<slug>（或直接 cherry-pick 到 hotfix 分支）：
   git checkout -b backport/v0.1-<slug> release/v0.1
   git cherry-pick -x <main-fix-sha>
   → PR 目标 release/v0.1（模板 Scope/硬门声明/测试结果照填）→ 必需检查 + review-clean → 合入 release/v0.1。
3. 在 release/v0.1 上打补丁 tag vX.Y.Z+1 并发布说明。
4. 严禁把 release/v0.1 merge 回 main；若修复尚未在 main，一律先补 main（upstream first）。
```

## 6. 标签语义（Tower 状态映射）

| PR 标签 | 含义 | 进入条件 | 退出条件 |
|---|---|---|---|
| `coding` | 编码/修复在途（可为 Draft） | 开 PR / mission 开工 | 交卷转 `review-needed` |
| `review-needed` | 等待独立评审 | worker `tower.complete`，PR Ready | 评审结论落 PR |
| `changes-requested` | 评审要求返工 | reviewer 非 clean 结论 | 修复并复核后摘除 |
| `review-clean` | 独立评审 clean/merge | reviewer clean 结论同步 PR 评论 | PR 合并或关闭 |
| `ready-to-merge` | 可进串行合并队列 | 必需检查绿 + `review-clean` | 合并后随 PR 关闭 |
| `ci-failing` | 必需检查失败 | workflow 失败 | 修复后重跑绿 |
| `blocked` | 外部依赖/需要人工裁决 | 写明阻断原因与解除条件 | 解除后回 `coding` |

Tower 内部：`tower.plan` 建 mission；`tower.spawn` 派 worker/reviewer；`tower.review` 记录评审；`tower.merge` 串行合入本地集成分支 `audit-tower-base`；`tower.rebase` 消化基线前进。GitHub PR 标签语义（上表）只在启用 GitHub PR 路径时映射到 PR；日常 Tower 路径以 Tower mission/review 状态与合入提交记录为准。远端 `Fzcpp/audit` `main` 是对外唯一源码真源；日常阶段交付证据是 Tower 评审记录 + `audit-tower-base` 合入提交 + Chief 推送后的远端 `main`（里程碑/PR 路径另有 GitHub PR 记录）。

**远端源码真源单一轨 + 当前日常集成拓扑（ADR-027 源码真源不变，ADR-033 细化日常载体与推送方式）**：GitHub `Fzcpp/audit` 独立仓 `main` 是唯一远端源码真源；原「外层 `lowpoly-game` 的 `tower-base-20261224` 以普通文件跟踪 `audit/`、再由 Chief 脚本导出子树镜像开 PR」的双轨已退役（`tower-base` 分支保留作历史留档）。当前 Tower 阶段日常开发在本地 `audit-tower-base` 与 `.tower/worktrees/wt-N`（**仓根即 audit 内容，无 `audit/` 前缀**）进行，经 Tower 独立评审与 `tower.merge` 合入本地 `audit-tower-base` 后由 Chief 直推 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`；GitHub PR（`scope-guard`、`directed-tests`、`kernel-gate` 全绿 + `review-clean`）为可选评审/发布路径。外层 `lowpoly-game` 的 `audit` submodule gitlink 只在用户点名或发布节点由 Chief bump。

## 7. 当前实现状态（证据分层）

- 【代码实证 / ADR-033 拓扑事实】本 checkout `origin` 指向 `https://github.com/Fzcpp/lowpoly-game.git`（外层仓）；本地分支 `main` 为外层 `lowpoly-game` 历史（含 `audit` gitlink，与 `audit-tower-base` 无 merge-base），本地分支 `audit-tower-base` 树直接是 audit 内容（`src/`、`crates/`、`docs/`、`test/`、`AGENTS.md` 在根下）；主检出 `D:/Projects2027/lowpoly-game` 当前检出 `audit-tower-base`，Tower worktree 位于 `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N`。日常推 `Fzcpp/audit` 必须显式写 `https://github.com/Fzcpp/audit.git` 与 refspec `audit-tower-base:main`。
- 【代码实证】`.github/pull_request_template.md`、`.github/CODEOWNERS`、`.github/workflows/pr-gate.yml`、`tools/pr-gate/scope-check.mjs`、`tools/pr-gate/directed-tests.mjs`、`tools/pr-gate/README.md` 已由 M188 合入（merge `c361fa2`）。
- 【历史时点记录，PR 路径配置快照】GitHub 侧 `Fzcpp/audit` `main` 分支保护曾配置仅 PR 合入、必需检查 `scope-guard`/`directed-tests`（后增 `kernel-gate`）、禁强推禁删除与合并后自动删分支；当前远端分支保护实时设置以 GitHub API 实查为准，且 Tower 日常直推 `audit-tower-base:main` 本身不运行 PR 触发的 `pr-gate.yml` 检查（汇报不得混同）。标签已建：`coding`、`review-needed`、`changes-requested`、`review-clean`、`ready-to-merge`、`ci-failing`、`blocked`；远端 `dev` 已删除（API 404）。
- 【代码实证】`pr-gate.yml` 触发分支为 `main` 与 `release/**`（不包含 `dev`）。
- 【未证实待验】Tower → GitHub PR 自动化桥接 `tools/pr-gate/pr-bridge.mjs`（M198 第二阶段，评审返工中）：默认 dry-run、`--apply` 才调用；推送短命分支、创建/幂等更新 PR、评审评论镜像、标签切换。未通过评审并实测前不声称可用。默认目标分支为 `main`（`DEFAULT_BASE`，M208/M274 已钉住回归测试），无需显式 `--base main`；显式 `--base release/vX.Y`/`dev` 只按普通目标分支透传。
- 【未证实待验】独立 bot 账号原生 Approve 双人评审：尚未建立；建立后升级分支保护为 `required_approving_review_count>=1` 并启用 CODEOWNERS 评审。
- 【未证实待验】首个 `release/vX.Y` 分支与 `vX.Y.Z` tag 尚未创建（等首个里程碑验收后按 §5 执行）。

## 8. 检查清单

**日常 Tower 交卷与合并检查（现行默认路径，ADR-033）**：
- [ ] 确认在 `.tower/worktrees/wt-N/`（仓根即 audit 内容，无 `audit/` 前缀），`git status --short` 只列 Scope 内文件，`git diff --check` 干净、LF 行尾
- [ ] 显式 pathspec `git add <file>` 后本地 commit（Conventional Commits 带 mission 号），**不执行任何 `git push`**，调用 `tower.complete` 并 ack 全部未读 inbox
- [ ] 独立 Tower reviewer 评审 clean（`tower.review`）→ `tower.merge` 串行合入本地 `audit-tower-base`；由 Chief 用临时 `http.extraheader` + `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 执行 `git push https://github.com/Fzcpp/audit.git audit-tower-base:main`（绝不推本地 `main`、绝不推默认 `origin`、绝不 force-push、不虚报 GitHub PR 检查已跑）
- [ ] 文档/白名单任务实跑 `node --test test/smoke.test.mjs`（6 pass / 0 fail，真实 rc=0）；代码任务满足 build 成功与架构/数据完整性/内存安全/ABI 契约正确（§10.1）

**开 PR 前（作者，仅 GitHub PR 路径）**：
- [ ] 分支从最新 `main`（backport 则从对应 `release/vX.Y`）切出，命名为 `feat/`、`fix/`、`docs/`、`test/`、`chore/`、`ci/` 或 `backport/` 之一
- [ ] 提交信息符合 Conventional Commits，带 mission/issue 引用
- [ ] 改动全在 PR Scope 内，无临时探针/快照/输出目录/日志
- [ ] 定向测试命令 + 真实退出码 + pass/fail/skip 已填；未跑项如实标注
- [ ] 硬门声明完整；证据分层标签齐全；PR ≤400 行或说明原因
- [ ] 路径守卫（`--out`、拒写 `reports/`、拒覆盖输入/同目标）比较大小写不敏感，并有大小写变体与别名参数双顺序负例（§9.2）
- [ ] `outerMeta`/fixture 用真实 wrapper 形状；自报 `windowValid=false`/非布尔按 AND 拒绝，不以复核值翻案（§9.1）
- [ ] 分支父提交已核不是 snapshot payload；三点 diff 面恰为 scope；rebase 后已在新 tip 重跑测试再引用数字（§9.3）
- [ ] 改 Rust：`dist/*.wasm` 与 `hygiene.test.mjs` pin 同提交，交卷报 size/sha/exports/imports（§9.4）
- [ ] 浏览器门：本地 1 槽 rename 释放（不持 `chrome.lock`）或远程 `audit-with-browser-lock`；seed/domReadback/probes 缺一 fail-closed，smoke 结论标参考窗非正式窗（§9.5–9.6）
- [ ] official golden 链路：`goldenKind`/`goldenSource`/`goldenCorpusHash` 三字段强制非空，缺一 fail-closed（§9.7.1）
- [ ] 时间旋钮只收紧：`drain`/`postChrome`/`health` 选项 clamp 回 `CLEAN_WINDOW_DEFAULTS`，不得放宽硬门（§9.7.2）
- [ ] sweep 默认轨迹用 sweep-safe 版（boxhead 四档任一、crossy-road 不点 `#pause-exit`），共享 `GAME_STEPS` 不动（§9.7.3）
- [ ] 缺陷目录按臂分文案：M348 相关规则 pure-js 命中标回归探测、D-HTML-05 等 pure-js 命中单独定性；仅 dom-adapter 命中标既有残余（§9.7.4）
- [ ] runner 默认 dry-run + 预检；执行须显式锁目标（`teamDir` 或 `lockPath`+`slotsDir`），绝不默认真实 `.team/`；输出默认拒写 `reports/`（§9.7.5）
- [ ] 跨工具改动配一致性测试：两条 CLI 消费同一 bundle 须逐字段同判（§9.7.6）；runner/orchestrator 接线补真实规格 dry-run 集成（§9.8.4）
- [ ] （PR 路径）每 wake 处理 inbox、串行处理 CI 绿灯 PR（一合一核 tree）；并行度按 §10.2 并发硬上限 32（worker 与 reviewer 合并计数、以 harness `TaskList` 在跑任务为准，持续目标约 26–30 个真实有用的并行任务，真活优先、不强凑，ADR-035 取代 ADR-034 的弹性 ~60）而非旧 6–8 目标（§9.8.1）
- [ ] 开 PR 先核树哈希再合且串行开单；snapshot 提交先 `rebase --onto`、三点 diff 恰为 scope、分支 ref 已推进（§9.3/§9.8.2）
- [ ] 改 `test/**` 已模拟 CI 缺外部依赖：缺 codec/基线 wasm/外部根时按既有约定 fail-closed 或 skip 并说明，不得本地绿 CI 红（§9.8.5）
- [ ] 合并方式已定：代码 merge commit、docs/chore 单提交 squash；PR 路径不得跳过 `scope-guard`/`directed-tests`/`kernel-gate`/`review-clean`（§4/§9.8.3）

**评审时（reviewer）**：
- [ ] 以 `git rev-parse <branch>` 完整 SHA 为 `reviewed_tip`；只读审查，不改仓库
- [ ] 逐项核对 Findings 是否真修复；迁移期阻塞面按 §10.1（架构/数据完整性/内存安全/ABI 契约四类），已删契约旧测试直接删，不迎合作者、不捏造
- [ ] 日常路径用 `tower.review` 记录结论；PR 路径将结论同步 PR 评论（clean 打 `review-clean`，否则 `changes-requested`）

**合并后（Tower / Chief）**：
- [ ] 日常路径：`tower.merge` 合入本地 `audit-tower-base` 后由 Chief 直推 `https://github.com/Fzcpp/audit.git` 的 `audit-tower-base:main`（API 核对远端 `main` SHA 与本地 `audit-tower-base` HEAD 一致）；PR 路径：合入目标分支并自动删除 head 分支
- [ ] 迁移期按 §10.1/§10.3 口径执行测试与质量门（浏览器冒烟、像素/性能硬门与全量质量门在架构 100% 终态后完整恢复执行）
- [ ] 更新 `docs/11-EVIDENCE-LEDGER.md` 与 `docs/09-CURRENT-STATUS-AND-ROADMAP.md` 对应条目
- [ ] 里程碑时按 §5 切 `release/vX.Y`、打 annotated tag、写发布说明

**Backport/Hotfix**：
- [ ] 修复已先合入 `main`（upstream first）
- [ ] `git cherry-pick -x <sha>` 到 `release/vX.Y` 的 backport 分支 → PR → 必需检查 + `review-clean`
- [ ] 在 release 分支打新补丁 tag；不把 release 反向合回 `main`

## 9. 经验条目（M341–M372 大批评审沉淀，2026-12-26 固化）

> 本节只固化可复用的评审牙口与流程纪律，不新增硬门、不放宽任何阈值；与 `00`/`06` 的数值冲突时以 `00`/`06` 为准，操作细节与 `docs/10` §1/§3/§4 对齐。引用条目时给出 mission 编号即可定位原始评审。

### 9.1 常见缺陷模式与评审牙口清单（fixture 与真实形状、AND 语义、fail-closed、无抛错穿透）

1. **fixture 必须用真实 wrapper 形状**（M344）：`cleanOuterMeta` 曾写 `preLockProbeRequired:false` + `probes.preLock:null`，与 `tools/bench-baseline/wrapper.mjs` 恒置 `preLockProbeRequired=true` 且 `probes.preLock` 为探针对象的真实输出不一致，结果「只校验 own-property 存在」的校验放行了 `foreignAccountingConsistent/probesPass/allLoadsOk:null`、`postSlotsBeforeRelease:null` 并判 `windowValid=true`。牙口：布尔字段逐个断言 `=== true/false`，计数断言非负整数；补 `null`/`undefined`/字符串负例；fixture 名与真实形状逐字段对得上。
2. **自报与复核取 AND，复核不得把自报 false 翻成 true**（M344）：自报 `windowValid:false`/`exclusiveWindow:false` 或非布尔值必须判冲突并置 false（与 M339 `formal-gate-evaluator` 的 `evaluateWindowContext`、M360 `verifyWindowOuterMeta` 同口径）。只判「自报 true 且复核 false」是 fail-open。
3. **own-property 必须到底、快照必须有界、字段读取必须不抛错**：嵌套 `peak.frameMs` 曾漏走 ownProp 采信原型继承值（M344 P2-3）；`snapshotPlain` 无深度上限时深层 `outerMeta` 抛 `RangeError`（M344 P2-4）；`clonePlain` 裸读数组 `length` 使 Proxy 抛错穿透 producer（M346 P2-1）。同口径：M339 的 `snapshotValue` 是单一范本——深度上限（64）、getter/Proxy 失败记 `unreadable-field` 结构化错误、循环/原型污染键 fail-closed。评审时对每个新快照/校验函数各补一条原型继承、一条深嵌套、一条抛错 getter 负例。
4. **新校验分支必须有牙的负例，变异存活即视为未覆盖**：`evaluator-verdict-mismatch` 交叉复核被删除时 13/13 仍全绿（M370 P2-2）；M350 的 selector 落点测试漏检 3 个变异；M358 靠 7 个单点变异（容差放宽、native-rounded 表被精确表替换、关掉逐位置校验、`page-errors-zero`/`travel-measured`/`dom-readback` 强制 true、`backing` 策略放宽）全转红才算有牙。牙口：提交前至少做一个「删掉/改宽本分支断言 → 测试转红」的变异自检并在交卷注明。
5. **缺失通道绝不伪造 0**（M361 P2-1）：无 `measured` 的快照曾被当作五通道全 measured 而放行；缺 context/`evaluate` 通道必须 `unmeasured`。凡输入契约含「缺失即未测」语义时，`measured` 缺失/非布尔/非 plain object 一律 fail-closed，绝不默认补 0。
6. **同根因要横扫同类分支**：M344 的字段校验、M349 对 M343 原始轨迹（`opt-in-again` 臂 + `m2-optin-dual-run-raw/1` 信封）与 favicon 排除过宽、M350 未被断言引用的步骤零见证、M348 未批处理 class 写入多发 MO 记录、M362 文档把 `toggle` 无操作与 `value=` 误归 update steps——都是「修了主路径、同类旁路漏检」。牙口：修一处时 grep 同函数的其余分支与同名口径调用点，成对语义（如 `toggle`/`value=`、flat/canonical 两种输入形态）逐对补测。

### 9.2 Windows 路径大小写不敏感：路径守卫必须按大小写折叠比较

- **踩坑**（M370 P2-1）：Windows 文件系统大小写不敏感，`--out` 用大小写变体（如 `OUT.JSON` vs `out.json`）即可绕过「拒覆盖输入文件/同目标拒绝」实测覆盖真输入；`--env`/`--environment` 别名重复参数只在一个顺序下被拒绝（P2-3）。M237 起 `--out`/`--verdict-out` 拒写 `reports/` 的守卫同样必须是大小写不敏感（`docs/10` §2.12 已记）。
- **牙口**：一切路径等值/包含/覆盖比较先做大小写折叠（必要时再解析绝对路径），并对大小写变体、别名参数双顺序、尾随空格/点段各补一条负例；「只有一个顺序拒绝」的别名处理视为未实现同目标拒绝。

### 9.3 双轨同步、snapshot 去除与 merge tree 对账（外层/内层 git、rebase --onto、tip 卫生）

1. **三点 diff 是唯一口径，分支父提交必须核**（M333）：Tower 分配的分支 tip 的 parent 可能带主检出未提交残留的 snapshot payload（M333 parent 含 7 文件含 M320 测试回退），两点 diff 误报 18 文件而 scope 实际只有 6；残余须用 `git rebase --onto <当前 tower-base> <snapshot-parent> <tip>` 把业务提交摘到干净基线上（或仅 cherry-pick 业务提交）、复核三点 diff 面恰为 scope、tree 不变后再交卷。两点 diff/`tower-base..tip` 不得用来宣称越界或干净。
2. **detached HEAD 上 rebase 不动分支 ref**（M222）：worktree 内对 detached HEAD 跑 `rebase --onto` 只挪 HEAD、不挪分支名；交卷前必须 `git rev-parse <branch>` 核 tip 已推进，并 `git for-each-ref --contains <新 tip>` 非空。评审以 `reviewed_tip` 全 SHA 为准（`tower.review` 同步绑定）。
3. **rebase 后旧测试数字作废**（M344/M350/M357）：交卷数字若测于 rebase 前快照（基线文件增减后不再复现），评审按 tip 重跑为准、旧数只能标注「pre-rebase 时点」。凡基线前进过，第 8 节开 PR 前清单要求在新 tip 上重跑定向测试再填数字，不得沿用旧日志。
4. **【历史归档条款，ADR-027 起退役】merge tree 等价对账是双轨同步的终检**（M366，原适用于外层 `tower-base` → 内层仓子树镜像同步时期）：ADR-027 起不再发生子树导出镜像（当前日常在仓根即 audit 内容的 `audit-tower-base` 与 `.tower/worktrees/wt-N` 上进行，由 Chief 直推 `audit-tower-base:main` 到 `Fzcpp/audit`），本条仅作历史操作记录保留；现行核对以 `git rev-parse audit-tower-base` 与 Chief 推送后用 API 实查的 `Fzcpp/audit` `main` SHA 一致为准（PR 路径另核对 PR head 与合入后目标分支内容一致）。

### 9.4 wasm 重建与 pin 同步（改 Rust 一个提交四件套）

- **四件套同提交**（M342/M351/M355/M363）：改 `.rs`/`Cargo.toml`/`Cargo.lock` → `cargo build --release --target wasm32-unknown-unknown`（+离线时 `--offline --locked`）→ 拷 `dist/*.wasm` → 同步 `test/layout-l2-own/hygiene.test.mjs` 的精确 size/sha pin（预算上界不变）→ `cargo test --offline --locked` 与定向 Node 套件全绿。只改代码不改 pin、或 pin 与 dist 不一致，评审直接打回（M351/M355 评审均有「AGENTS/README 仍钉旧 sha」残差登记，属 docs 同步欠账，不得据此宣称 pin 已同步）。
- **可复现性终检**：评审在空临时 `CARGO_TARGET_DIR` 全新重编须逐字节同 size/sha（M355 实测通过），并核 exports 23/imports 0、241-box hash 不变。交卷报 dist 的 size/sha256/exports/imports 与 touched codesize 口径；**touched codesize 不换算浏览器时延**，收益数字标【估算/推断】、浏览器未测标【未证实待验】。
- **当前 pin 以 hygiene 为准**：本文不另钉数字——引用 wasm 大小/sha 前先读 `test/layout-l2-own/hygiene.test.mjs` 的精确断言与 `dist/` 实测字节（`AGENTS.md` §2C 的快照值可能滞后，该文件是单一事实源）。

### 9.5 浏览器渠道与 slot 纪律（本地 vs 远程，绝不混轨）

- **本地确定性门占 1 槽、不持 `chrome.lock`**：启动前确认主根 `.team/chrome.lock` 不存在、活跃槽 ≤2 且同执行者只占 1；`wx` 原子创建 + `finally` 中 `renameSync` 改名释放（严禁 `Remove-Item`/`unlinkSync`，`AGENTS.md` §5.4）。正式计时窗才独占 `chrome.lock` 且须 `windowValid` 全条件（`docs/10` §3.3）。
- **远程只走 `audit-tencent` + `audit-with-browser-lock`**：整程在远端锁（flock `/tmp/audit-remote-browser.lock`）内串行、一次只开 1 个 Chromium，产物经 relay 回 gitignored `out/`；远端不碰本机 `.team/chrome.lock`/slots（`AGENTS.md` §5A.3、`docs/10` §4.4）。同一任务两轨都要跑时分别记账，严禁在本机造远程的假锁或反之。
- **远程重跑刷新入库报告的形态**（M365）：`node tools/dom-p0-verify/run-dom-p0.mjs --out-dir reports/dom-p0` 经 ssh 远程重跑后只入库该报告目录与对应工具/测试文件，commit 父提交须干净（§9.3 三点 diff 核对），报告中 `coverageBoundary.formalTimingWindow=false`/`formalTimingStatement` 等诚实旗标不得改写。纯文档/纯 Node 任务禁止以「顺带远程跑一下」为由启动远程浏览器（`AGENTS.md` §5.1）。

### 9.6 本地 Chrome smoke 的 seed / DOM readback 证据口径

- **seed 读回只许在最后一步、绝不回填前步**（M358）：`verifySeedReadback`/`seedInitScriptSource`/`FORMAL_DOM_READBACK_SPECS`（`tools/m2/formal-trajectories.mjs`）在 smoke 末尾只读核验 seed 状态，缺失即 `ok=false` fail-closed，不得用读回值倒推中间步骤已过。「单臂不可测」（如 M358 的 `cr-deck-travel-touch`）必须如实 `fail-closed`、诚实 `travel-measured=false`，绝不自比值、绝不填 0。
- **有界 snapshot 树之外必须直接 DOM readback**（M350）：`#screen-battle`/`#pause-modal` 在有界 body 快照树（maxChildren 限制）之外，步骤断言不得只信快照，须走直接 DOM readback 并把 `domReadback` 纳入 fail-closed 检查项（缺 probes/domReadback/seed 任一即整跑 `ok=false` 并写明缺项）。
- **smoke 结论口径**：本机参考 smoke 是 slot 非独占窗（`windowValid=false`、`chromeLockHeld=false`），引用时连同整体 `ok`、逐游戏断言数与单臂 fail-closed 项一起引（如「boxhead 19/19 过、clash-royale 17/18，`cr-deck-travel-touch` 单臂不可测」），不得升格为正式窗或 M2 正式门结论。

### 9.7 第二批经验条目（M373–M392）

> 本节续 §9.1–§9.6，只记 M373–M392 新增的可复用牙口，不重复既有条目；数值一律以 `00`/`06` 与各工具常量为准，本节不新增、不放宽任何阈值。

#### 9.7.1 official golden 链路字段强制（三路一致 fail-closed）

- **goldenKind/goldenSource/goldenCorpusHash 三字段缺一即拒**（M373/M382）：M1 正式链的 `vsChrome` 臂在静态 arm、`runner(ctx)` 与 `officialGolden`（M335 builder）三路必须一致校验——`goldenKind==='official-golden'`（dom-mirror 等合成参考判 `golden-kind-invalid`）、`goldenSource` 为必填非空字符串、`goldenCorpusHash` 缺键/空/null 判 `golden-corpus-hash-missing`、其余非字符串判类型错误；`goldenEnvironment` 须锚定 `prepare.manifest` 且 `formal-clean`。只判 present 不判非空是 fail-open（M373 R1 两处宽松条件被变异验牙打回）。驱动只委托 M374 指标桥（`tools/m1/official-golden-metrics.mjs`）→ M335 `buildOfficialGoldenVsChromeArm`，不得在驱动内内联阈值/像素公式；超门数值照实传递判 REJECT，绝不 clamp 成绿。`textMismatches>0` 必须拒，`textRectsCount`/`evaluatedInkMassBands` 为 0 判未测 fail-closed（M382）。
- **真实语料入口同样 fail-closed**（M379，`tools/m1/official-golden-metrics-run.mjs`）：缺语料/非 hex 哈希/篡改哈希/非 official-golden manifest/坏 PNG/尺寸不匹配/codec 缺失一律 exit 2 且无结果 JSON；普通超门指标原样输出不 clamp。合成夹具通过只证桥接线，不得写成正式干净窗已跑。

#### 9.7.2 时间旋钮 clamp 只收紧不放宽（锁协议驱动）

- **drain/postChrome/health 七项全部 clamp 回默认硬门**（M378，`tools/harness/formal-window-lock-driver.mjs` 委托 `tools/harness/clean-window.mjs` 的 `CLEAN_WINDOW_DEFAULTS`）：`drainConsecutiveClean>=2`、`drainMinCleanIntervalMs>=5000`、`drainPollMs<=15000`、`drainMaxMs<=1500000`、`postChromeWaitMs<=15000`、`postChromePollMs<=250`、`healthPollMs<=350`；含别名（`pollIntervalMs`/`maxWaitMs`）同样钳制，非法值（NaN/负数/字符串/Infinity）回落默认不抛错。既有四项探针/负载上限（preLock 0.20/window 0.25/drift 0.25/load 60）保持不动。评审牙口：松选项夹具（如 `drainConsecutiveClean:1`+`postChromeWaitMs:60000`）须被钳回并在尾态未归零时判 `windowValid=false`；逐项去掉 clamp 变异须转红（M378 R2 三变异均落对应断言）。

#### 9.7.3 sweep-safe 默认轨迹（共享轨迹不动、默认路径切换）

- **sweep 场景默认用 sweep-safe 轨迹**（M372/M385/M392，`tools/m2/trajectories.mjs` 的 `SWEEP_GAME_STEPS`/`getSweepSteps`）：boxhead 以四档自适应 QUALITY 宽度任一（`390/331/280/234`）作为 stage-lock，不得只等 tier0 宽度；crossy-road 以 `waitFor #pause` 结束、绝不点 `#pause-exit`（扫完退出会污染下一款）。其余 7 款复用共享数组。M364 formal sweep 驱动（`tools/m2/formal-window-drivers.mjs` 的 `buildSweepGameSpec`）与 M392 的 `local-dual-run` 默认 specs 均已切换到 `getSweepSteps`；共享 `GAME_STEPS` 与 M310 pins 不动，`buildGameSpec` 保持共享口径供显式调用，formal/注入路径不受默认切换影响。真白屏仍 fail-red，不得用 sweep-safe 名义放宽步骤断言。

#### 9.7.4 arm-aware 缺陷目录文案（命中臂决定归因）

- **标题/根因/修复建议必须按命中臂分流**（M386，`tools/dom-p0-verify/findings.mjs` 的 `D-ATTR-01`/`D-CL-01`/`D-HTML-05`）：纯 JS 臂（`pure-js-bridge-core`）命中时，仅 `D-ATTR-01`/`D-CL-01` 标「M348/M348 后回归探测」且双臂命中合并两路；`D-HTML-05` 的 pure-js 命中须以本条逐条真实 diff 单独定性（先排除纯 JS 序列化/属性快照写回问题）、不得套用回归探测标签，双臂命中拆开处理；仅 DOM 适配臂（`bridge-over-dom-adapter`）命中须标「原生 DOM 存储适配层既有残余、不宣称 pure-js 回归」并指向 `dom-storage-adapter.mjs`/`bridge-backends.mjs`。无条件标题「（M348 修复后回归）」会把既有残余误报为回归（M365 口径：pure-js 146/146、dom-adapter 139/146，7 残差为 dom-only）。只改文案分类、不改匹配谓词/用例清单/严重度/数字；判别准则：改一臂文案后另一臂期望不得变，翻转文案分支须有变异转红。

#### 9.7.5 runner 预检与显式锁目标（默认 dry-run、绝不默认真实 .team）

- **runner 默认 dry-run、执行前预检**（M387/M388 runner `tools/m2/formal-window-run.mjs` / `tools/m1/formal-window-run.mjs`，委托 M360/M369 `formal-window-orchestrator.mjs`，口径见各 runner 的 dry-run 说明）：无 `dryRun:false` 只出计划（阶段/驱动绑定/锁协议预检），不调驱动、不建锁、不启浏览器、不写文件，`formalPass` 恒 false。执行模式预检须覆盖：选项/驱动完整性、锁目标、输出路径拒写 `reports/`（未显式 `--allow-reports-write` 一律拒，exit 2 零落盘）；预检失败 fail-closed，不半执行。
- **锁目标必须显式、绝不默认真实 `.team/`**（M387/M388）：执行须显式给 `teamDir` 或 `lockPath`+`slotsDir`（仅 M387 m2 runner 实现二者互斥、矛盾组合判 `lock-target-conflict`；M388 m1 runner 目前只校验显式锁目标缺项 `lock-paths`、未实现 `lock-target-conflict`；只给其一判不完整）；缺失时 dry-run 计划如实报缺项、执行直接拒绝，绝不回落解析主工作树真实 `.team/`（那会误占/误释放他人锁槽，见 `AGENTS.md` §5.2）。测试一律注入临时 team 目录与虚拟时钟，不碰真实 `.team`。注：M387/M388 runner 文件截至本条落笔仍在各自短命分支未合入主干，引用执行能力前先以 `git log`/`ls` 实测在树状态，不得写成主干已交付。

#### 9.7.6 跨工具一致性测试（同一 bundle 双路同判）

- **两条工具链消费同一输入须逐字段同判**（M389，`test/m1-gate/m389-m1-assembly-producer-cross-tool.test.mjs`）：真实 spawn M380 装配 CLI（`tools/m1/assemble-m1-bundle.mjs`）产出 bundle 后，独立 M1 producer/evaluator CLI（`tools/m1/produce-formal-gate-report.mjs` 等）消费同一 bundle 文件，PASS（exit 0）与诚实 REJECT（exit 1）两例的 report/verdict 全字段 `deepEqual`、exit 一致；单字段篡改（冷挂载/GL 超门）须双路同翻 false。只测单路纯函数、或两路各用各的夹具副本，都测不出装配侧与生产侧口径漂移；夹具全置 `os.tmpdir()`、跑后逐字节不变、两 CLI 拒写 `reports/` 均须断言。M376 的三方校验一致性、M370 的 verdict 交叉核对同属此类，新增跨工具接线时按此补双路对拍测试。

### 9.8 并行自动维持与巡检补位规则（M393–M404 批次）

> 本节续 §9.7，只记并行维持、串行开单、真实规格 dry-run 与 CI 触发面四类新教训；与 §9.1–§9.7 重复的细节只给指针、不重抄。本节不新增、不放宽任何阈值或门禁。**ADR-032/ADR-033/ADR-034/ADR-035 覆盖说明**：本节成文于「每 wake 合绿灯 PR、6–8 并行」时期；现行日常合并走本地 `audit-tower-base` 的 `tower.review` + `tower.merge`（PR 与 CI 检查条款仅用于可选 GitHub PR 路径），并行度按 §10.2 并发硬上限 32（持续目标约 26–30，真活优先、不强凑，ADR-035 取代 ADR-034 的弹性 ~60）。

- **条件更新（2026-12-30 ADR-032；2026-12-31 ADR-033 细化；2027-01-01 ADR-034 修订；同日 ADR-035 再修订并发上限）**：「每 wake 三步：清 inbox → 合绿灯 PR → 不足 6 立即补位到 6–8」中的 **6–8 并行维持目标已由 §10 的并发硬上限 32（持续目标约 26–30 个真实有用的并行任务，真活优先、不强凑，ADR-035 取代 ADR-034 的弹性 ~60 / 不设死线）取代**，「合绿灯 PR」在日常 Tower 路径改为「合 Tower 独立评审 clean 的分支入 `audit-tower-base`」；本节其余操作牙口（补位须有真实缺口出处、冲突面串行化、开单/合并串行与树哈希核对）继续有效，评审阻塞面在终态迁移期间按 §10.1/§10.3 收窄为四类。

#### 9.8.1 每 wake 调度顺序：清 inbox → 合评审 clean 的分支 → 按弹性并发目标补位（旧 6–8 目标已由 §10 取代）

- **固定顺序，不得跳步**：① `tower.inbox.list()` 处理未读消息并 `ack`（`tower.complete` 在有未读时拒绝，见 `AGENTS.md` §8）；② 日常路径合并评审 clean 的分支：独立 Tower reviewer `tower.review` clean + Tower merge gate 通过（§10.1 四类阻塞面）、scope 无冲突，由 Tower `tower.merge` 串行一次一合入本地 `audit-tower-base`（PR 路径才按 §4 核 `scope-guard`/`directed-tests`/`kernel-gate` + `review-clean`）；③ 统计在途线程（`active` + 待评审未合入）：在并发硬上限 32（§10.2，worker 与 reviewer 合并计数，以 harness `TaskList` 在跑任务为准；持续目标约 26–30 个真实有用的并行任务，真活优先、不强凑，ADR-035 取代 ADR-034 的弹性 ~60）内从真实缺口补位，不再按旧「<6 补到 6–8」目标执行。
- **补位须有真实缺口出处**，禁止为凑数开重复或空转 mission：缺口取自台账/在途证据（如 M398 全量盘点后的干净环境复验 M406、PR #164 CI 红派生的修复 M403、登录恢复后的 L3 复跑 M404），派单时在 mission Context 写明缺口来源与验证口径（`survey` 零 diff 只写 `audit/out/**`，不得冒充 `build` 交付）。
- **补位后仍守冲突面**：重复文件域的缺口先串行化（依赖或待前单合入），不在同一 wake 并行开多张抢同一文件的单（见 §9.8.2）。

#### 9.8.2 PR 串行开单与树哈希核对（snapshot 提交先去快照）

- **串行合并、合一单再核一单**：日常路径同一时刻只合一个分支入 `audit-tower-base`，核三点 diff 恰为 Scope、`git rev-parse <branch>` 全 SHA 可定位；合后核对 merge 结果包含该分支改动且无冲突残留（PR 路径另核 PR 合入后目标分支内容一致）。原「内层 merge tree == 分支尖 `:audit` 子树 tree」为历史双轨子树时期口径（见 §9.3.4 历史归档说明），现行 `audit-tower-base` 仓根即 audit 内容、无 `audit/` 前缀。
- **snapshot 提交必须先去快照再开单**：分支父提交含 snapshot payload 时，先 `git rebase --onto <当前干净基线> <snapshot-parent> <tip>`（或只 cherry-pick 业务提交）摘到干净基线，确认分支 ref 已推进（detached HEAD 上 rebase 不动分支名，§9.3.2），rebase 后旧测试数字作废、在新 tip 重跑再填（§9.3.3）；不得以两点 diff 宣称越界或干净。

#### 9.8.3 docs 与 code 的合并方式（按路径区分，门禁不混用）

- **日常 Tower 路径**：统一经 `tower.merge` 串行合入本地 `audit-tower-base`，准入为独立 Tower 评审 clean + §10.1 迁移期底线（build + 四类契约/安全正确；文档任务另跑 smoke 6/6 与 `git diff --check`），不依赖 GitHub PR CI。
- **GitHub PR 路径**：code PR 用 merge commit 合入目标分支，保留 PR 与分支历史（§1 第 5 条、§4 第 6 条）；docs/chore 单提交 PR 可 squash（单提交指该 PR 只有一个业务提交）。走 PR 路径时两种方式门禁相同：`scope-guard`/`directed-tests`/`kernel-gate` 全绿 + `review-clean` + 模板硬门声明完整 + 串行合并，缺一不得合；CI 红的代码 PR 不得以「squash 直合」绕过（PR #164 directed 红须先由 M403 类修复转绿再合），docs PR 亦不得因「只是文档」跳过 `directed-tests` 兜底（§4 路径触发过滤）。

#### 9.8.4 跨工具一致性与真实规格 dry-run 测试模式（续 §9.7.6）

- **三层递进，缺一层不算覆盖**：① 单路纯函数（既有单测）；② 跨工具契约——两条 CLI 消费同一 bundle 逐字段同判 + exit 一致（M389 M1、M394 M2 assembly/producer）；③ runner 接线契约——默认 dry-run 计划与 orchestrator 计划字段、显式锁目标校验、拒写 `reports/`、预检 fail-closed 与独立预检 CLI（如 M391 `check-outermeta.mjs`）判定一致（M397）。
- **真实规格 dry-run（M402 模式）**：以仓内真实规格（M1 preset `390x844`、official-golden spec、formal trajectories、arm 绑定与锁定阈值）走 runner 默认 dry-run 入口（不启浏览器、不拿锁、不写 `reports/`，只许临时目录落盘），验计划结构/窗口清单/arm 绑定与真实规格一致；锁目标缺失报错、计划无 `outerMeta` 时预检 CLI fail-closed、空白/缺文件输入有牙。合成夹具只能证桥接线，不得冒充真实规格——规格改名/缺失须转红。
- 全程纯 Node、无浏览器、无锁、临时目录、输入只读；不得在测试内内联硬门阈值，委托被测工具既有常量。

#### 9.8.5 CI directed-tests 触发面：改 test 拉入整目录，须模拟 CI 缺外部依赖

- **映射是整目录，不是单文件**（`tools/pr-gate/directed-tests.mjs`）：改动 `src/<name>/**`、`tools/<name>/**` 或 `test/<name>/**` 映射到 `test/<name>/*.test.mjs` 全目录，单进程 `--test-concurrency=1` 执行；无映射才走 `test/smoke.test.mjs` 兜底。提交前自检口径须与 CI 同目录同并发，只跑自己新增的那一个文件绿 ≠ CI 绿。
- **真实翻车形态（PR #164，M403 派单依据）**：M395 改 `test/compiler` / `test/golden-compare` 后 CI directed 3/358 红——`intrinsic-width-proof` 在 CI 无 typora 基线资产时「baseline LK2 wasm got 0 / must be locatable」，`golden-compare/adversarial` 先报 `pixelmatch` 缺失而非 `/mode/` 拒绝（参数校验排在重依赖加载之后）。本地有外部资产/已装 codec 时全绿恰好掩盖这两类缺失。
- **牙口**：① 改 `test/**` 或其被映射的 `src/tools` 后，按映射整目录复跑并读真实退出码；② 模拟 CI 缺外部依赖场景（无 `pixelmatch` 等 codec、无 LK2 基线 wasm、无同级 `games/`/`typora`），缺失按既有约定 fail-closed 或显式 `skip` 并在交卷说明（`AGENTS.md` §6.2），**不得新增 skip 洗绿、不得放宽断言/阈值**；③ 参数校验须前置于重依赖加载（先判 `mode` 再加载 codec），缺依赖不得遮蔽参数错误。

## 10. 激进终态策略与 100% 终态零历史包袱工作政策（ADR-032 经 ADR-033 细化、ADR-034 修订，2027-01-01 起现行）

> 本节是终态迁移期执行政策的流程单一事实源，对应 `DECISIONS.md` **ADR-032**（2026-12-30 用户指令：架构优先、迁移期允许回归、测试延后、评审四类阻塞面、原波次 32 并行）与 **ADR-033**（2026-12-31 用户指令：100% 终态零历史包袱、过渡债立即专项清理、浏览器冒烟与 pixel/box/性能及 M1/M2/M3/L3/L4 硬门后置到架构 100% 之后、Tower 日常 `audit-tower-base` + Chief 直推拓扑），以及 **ADR-034**（2027-01-01 用户指令：核心展平/二进制收口路线；其原 `UnseeFast/deepseek-v4.1-flash-1214` 模型条款已由 **ADR-036** 取代为全员显式 `Unsee/kimi-k3.2-flash`，其弹性并发目标约 60 已由 **ADR-035** 取代为并发硬上限 32、持续目标约 26–30）。终态方向遵循 **ADR-030**（重 Rust 轻 JS）与 **ADR-028**（双端同核心、微信最终验收）。
>
> **覆盖与保留关系**：ADR-033 第 2 项细化 ADR-032 第 2/3/8 条中「把过渡代码与测试债清理统一留到稳定化阶段」的时点（改为立即专项清理）；第 4 项取代 ADR-032 第 7 条模型策略（其模型条款经 **ADR-034** 后现由 **ADR-036** 最终修订为全员显式 `Unsee/kimi-k3.2-flash`，ADR-034/035 的 `UnseeFast/deepseek-v4.1-flash-1214` 仅作历史记录，ADR-033 其余 100% 零包袱与硬门后置条款继续有效）；第 5 项明确 ADR-032 第 6 条「每波收尾 commit+push」的当前 Tower 拓扑与对 ADR-027 第 1/3/5 条日常路径的细化；第 3 项与 ADR-032 第 3/4/8 条关于全量 `npm test`、wall-clock/性能硬门在架构收敛后恢复的时点一致，并扩展覆盖浏览器冒烟、pixel/box 对齐与 M3/L3/L4。ADR-032 的架构优先（第 1 条）、四类评审阻塞面（第 5 条）继续有效；原「波次最多 32 并行」经 **ADR-034** 一度改为弹性并发目标约 60，现由 **ADR-035**（2027-01-01 用户最新指令「并行度上限 32」）取代为**并发硬上限 32（worker 与 reviewer 合并计数，以 harness `TaskList` 在跑任务为准；持续目标约 26–30 个真实有用的并行任务，真活优先、不强凑）**。本节在终态迁移期取代与之冲突的早期流程条款（§1 第 1/6 条逐合并 PR 与 PR 必需检查要求、§4 合并准入「仅 PR」、§9.8.1「6–8 并行维持目标」、`AGENTS.md` §2A/§6「每交付必跑全量 npm test」）；**硬边界 H1–H8、数值硬门本身（`00` §3/§4）与诚实口径红线从不放宽**。

### 10.1 架构优先与 100% 终态零历史包袱总则

1. **目标 = 100% 最终形态、零历史包袱（ZERO historical baggage），不是 99%**：当前一切排期、评审取舍与默认切换以尽快收敛到 ADR-030/ADR-028 终态架构（重 Rust 轻 JS、单一持久统一核心 `audit_core.wasm`、UST1 单边表流、StyleRecord rev1 全链、FAF1 v2 单一权威、CoreArena 共享输入）为第一判据。终态零包袱范围覆盖**生产代码**（`src/`、`crates/` 等）、**测试**（`test/`）、**构建链**（`tools/` 构建/打包/重编脚本、Cargo/wasm 构建与产物发布链）、**产物目录命名**与**文档**（`AGENTS.md`、`docs/` 等全部在效说明）。终态只允许一套权威实现、一套权威契约与一套权威产物路径；仅因历史版本存在过的兼容壳、开关或目录都不构成保留理由。
2. **过渡包袱立即在专项清理波次物理删除或重写（细化 ADR-032 延期删债条款）**：以下对象不再作为「永久债务」或长期 backlog 挂账留到稳定化阶段，而是**现在（NOW）在专门清理波次（dedicated cleanup waves）中立即物理删除或重写为最终形态**：
   - 过渡代码与已被终态判死刑的双轨/回退实现；
   - 假兼容别名（`*_V2 = *_V5` 等旧名转口常量）——调用点直接改用唯一权威名；
   - `*_MODE_JS` 常量及对应 JS 回退模式开关与分支——调用方只保留终态内核路径；
   - **ABI 1–4 profiles**（旧 ABI 1/2/3/4 profile 常量表、分支、loader 兼容判断与测试 profile 参数）——唯一权威 ABI profile 以实时契约文件为准（当前 ABI 5）；
   - 已退役的多 rev / 多版本解码兼容分支——格式/schema 升版后旧 rev 解码分支同步删除，只保留当前唯一 rev；
   - 已退役的 standalone dist wasm 二进制（不再被终态加载链引用的独立 wasm 及 `.br`/manifest 副本；仍在役 crate 的 `dist/*.wasm` 按其自身终态职责处理）；
   - 历史 profile 目录命名（已清理旧 `dist-v1..v4`（含旧 ABI 1 `dist` 档）目录并将 `dist-v5` 归一化为唯一权威 `crates/audit-core/dist`），并在**同一波次/同一提交原子更新全部代码、loader、构建脚本、测试、打包配置与 manifest 引用**，严禁留下悬空引用或长期 `dist-vN` 并存；
   - 已删契约的过时测试与测试专用死 oracle（如 `test/air-contracts/oracle/v1-style-contract-oracle.mjs`、legacy `test/air-runtime/oracle/render-plan-oracle.mjs`，随其所服务的旧契约退役一并删除；两文件及 `oracle/` 目录已于 M596 `fd31f2ca` 物理删除（该提交删除 2 个 oracle 文件并修改 7 个引用文件））；
   - 被取代的文档快照块（执行指令文件中已被取代的历史坐标/速查块物理删除，历史追溯走 git 历史）。
3. **迁移期允许回归（仅限仍保留的终态契约测试）**：默认路径切换、删旧双轨/旧格式/旧适配器、输入 staging 改造引起的**仍保留的终态测试**转红或临时退化允许存在，由 worker 在交付报告（及获 scope 授权的台账任务在 `docs/09` §0.1i）如实登记，架构收敛后统一修绿；**已删契约的测试直接随契约删除**，不得用「跳过/容忍失败」把已判死刑的旧契约测试永久留在树里或 backlog 里。严禁隐瞒回归或把红测写成通过。
4. **验收硬门与浏览器冒烟后置到架构 100% 之后（迁移期保留的底线不变）**：**浏览器冒烟测试（browser smoke）、像素/盒对齐（pixel/box alignment）、性能优化与 wall-clock/performance 计时硬门（timer ceilings、microbenchmark 阈值齿等），以及 M1/M2/M3/L3/L4 硬门验收，全部在架构达到 100% 最终形态之后运行**。wall-clock/性能/计时类红测迁移期不修、不重跑、不阻塞迁移；上述硬门与全量浏览器冒烟在架构收敛后**仍会完整执行**，只是当前不用于阻塞架构迁移（后置是时间顺序调整，不是取消硬门）。**迁移期仍保留的底线**：build 成功（可编译/可打包）+ 架构/数据完整性/内存安全/ABI 契约正确；文档/白名单类任务仍跑 `node --test test/smoke.test.mjs`（6/6）与 `git diff --check`。
5. **评审阻塞面收窄为四类（ABI 契约按现行 ABI 5 统一核心核验）**：终态迁移期间评审**只阻塞四类问题**：① **架构偏离**（新增 JS 重复计算、保留/引入终态已判死刑的双轨或兼容开关或 ABI 1–4/JS mode 回退、偏离 ADR-030/ADR-028 终态）；② **数据完整性**（错误编码、静默截断/丢数据、非法输入 fail-open）；③ **内存安全**（越界、悬垂/过期指针、`memory.grow` 后旧视图、`Vec::from_raw_parts` 接管共享指针、`static mut`）；④ **ABI 契约**——以**现行 ABI 5 统一核心**为唯一基准：
   - **唯一 ABI profile = ABI 5**（`CORE_ABI_VERSION = 5`，`CORE_ABI_VERSIONS` 仅 `[5]`；ABI 1–4 已退役，重新引入 `abi 1..4` 多 profile 或兼容分支属架构/ABI 偏离）；
   - **能力掩码 `caps = 0x7ffffffe`**（`KNOWN_MASK = 0x7ffffffe`，bits 1..30；bit 0 保留必须为 0，mask 之外未知位拒绝，不得宽松 mask 掉未知位）；
   - **产物路径以实时 loader 为准**：`src/air-kernel-core/core-loader.mjs` `CORE_WASM_RELATIVE_PATH = 'crates/audit-core/dist/audit_core.wasm'`（ADR-033 目录归一已完成，由 `core-loader.mjs` 实时指向唯一权威 `crates/audit-core/dist`，以 live loader 为准）；
   - **导出数量与导出面读 live pin，不写死数字**：函数导出表/必需导出表/数量实时读取 `src/air-kernel-core/core-loader.mjs`（`CORE_FUNCTION_EXPORTS_V5` / `CORE_REQUIRED_EXPORTS_V5` / `CORE_FUNCTION_EXPORT_COUNT`），门禁 pin 读取 `tools/air-core-gate/core-gate.mjs`（`EXPECTED_EXPORTS` / `EXPECTED_EXPORT_COUNT`）并用 `node tools/air-core-gate/check-core.mjs <core.wasm> --abi 5 --probe-abi` 实测核验；**严禁把历史 `112 exports` 或任一静态导出数（如 291）硬编码成现行门阈值**——后续链接波次（如 Mission A 等）会增加导出，导出面随权威 core 重编与 pin 同步原子更新；
   - 其余 ABI 不变量：`0 imports`、单一 `memory`、`.wasm.br` 孪生与 `.wasm` 逐字节往返一致、`air_core_abi_version()=5` / `air_core_capabilities()` 与 `0x7ffffffe` 契约一致、协议线格式与跨语言 codec 兼容。
   代码风格、覆盖面不足、测试缺失、性能/计时红测与文档措辞**不作为阻塞项**（可作 P2 附注）。

### 10.2 弹性并发、日常集成拓扑与推送纪律

1. **并发硬上限 32（ADR-035，2027-01-01 用户最新指令，取代 ADR-034 弹性目标约 60）**：用户原话「并行度上限 32，如果能提升并行度尽量提升到 32，全力以赴！」。在途后台 agent **硬上限 32**（worker 与 reviewer 合并计数，以 harness `TaskList` 实时在跑任务为准，不以陈旧 roster 条目计数），**持续目标约 26–30 个真实有用的并行任务**，由主管/Tower 按真实缺口派发；ADR-034 的弹性 ~60 / 不设死线条款已由 ADR-035 取代（取代 §9.8.1 旧 6–8 维持目标）；**严禁制造无价值任务凑并发**——要做有用的工作而不是凑数。冲突文件域仍按既有规则串行化或拆分 scope。
2. **日常开发、合并与推送链路（ADR-033 第 5 项）**：
   - **工作区与分支**：worker 在各自 Tower worktree `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/`（或 Tower 分配的对应 worktree）工作，**仓根即 `Fzcpp/audit` 内容**（`src/`、`crates/`、`tools/`、`test/`、`docs/`、`AGENTS.md`、`package.json` 直接在仓根下，**无 `audit/` 外层前缀**）。本地日常基分支为 **`audit-tower-base`**，检出在 Chief 使用的本地主检出（当前 `D:/Projects2027/lowpoly-game`）；worker 不进入主检出写入或提交。
   - **日常合并链路**：worker 在各自 worktree 按 scope 显式 `git add <path>` + `git commit`（**worker 绝不执行 `git push`，也绝不自己开 GitHub PR**）→ `tower.complete` → 独立 Tower reviewer 评审（`tower.review`）→ Tower 经 `tower.merge` 串行合入本地 `audit-tower-base`。
   - **Chief 显式推送 `audit-tower-base:main` 到 `Fzcpp/audit`**：每波/批次收尾由 Chief 在本地 `audit-tower-base` 上用临时 token `http.extraheader`（HTTP 认证头，仅在该条 git 子进程 `-c` 或临时 env 配置中注入）并设置 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` **显式指定 URL 与 refspec** 推送，形如：
     `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git -c http.extraheader="<authorization-header>" push https://github.com/Fzcpp/audit.git audit-tower-base:main`
     铁律：**绝不推送本地 `main`**（本 checkout 中本地 `main` 是外层 `Fzcpp/lowpoly-game` 历史分支，含 `audit` submodule gitlink，与 `audit-tower-base` 无共同祖先，推到 `Fzcpp/audit` 会串仓）；**绝不推送到 worktree 默认 `origin`**（本 checkout 的 `origin` 实测为 `https://github.com/Fzcpp/lowpoly-game.git`，默认 `git push` 或 `git push origin ...` 会推错仓）；**绝不 `--force` 强推覆盖远端历史**。token 绝不写入仓库文件、脚本入库内容、持久 remote URL 或打印进报告/日志。
3. **与 GitHub PR 流及 `tools/pr-gate` 的关系（可选路径，严禁虚报 PR 检查）**：`tools/pr-gate`（`tools/pr-gate/scope-check.mjs`、`tools/pr-gate/directed-tests.mjs`、`tools/pr-gate/pr-bridge.mjs`）与 GitHub PR 流程（§3–§6：`scope-guard`/`directed-tests`/`kernel-gate`、标签门、squash/merge commit、串行合并队列）是**独立的可选评审/发布路径**——在外部协作评审、用户点名走 PR 或里程碑发布 backport PR 时启用，**不是当前 Tower 日常合并的必经环节**。Tower 直推 `audit-tower-base:main` 到 `main` **不会运行 GitHub PR 必需检查**（`scope-guard`、`directed-tests`、`kernel-gate` 的 `pull_request` 触发检查）；文档与汇报**严禁假装/声称这些检查在 Tower 直推上运行或通过**。当前每次合并的实际质量闸是：**独立 Tower 评审 + Tower merge gate + §10.1 迁移期底线**（build + 四类阻塞面；文档任务加 smoke 6/6 与 `git diff --check`）。里程碑发布继续遵循本文 **§5** 与 release-branch（`release/vX.Y`、backport `git cherry-pick -x`、annotated tag `vX.Y.Z`）及 **upstream first** 约定；外层 `lowpoly-game` 的标准 submodule `audit` gitlink bump 仅由 Chief 在用户点名或发布节点执行。
4. **波次登记**：每波收尾由获对应 scope 授权的台账 owner（或 Chief）在 `docs/09` / `docs/11` 追加当波合入/在途二分台账与延后测试/已知回归登记；未完成项与在途分支尖如实登记、不预写。普通 worker 严格不越 scope 改台账。

### 10.3 迁移期与架构 100% 终态后（稳定化/验收阶段）的边界

| 项 | 终态迁移期（现行，ADR-032 经 ADR-033 细化） | 架构 100% 终态后（稳定化/验收阶段） |
|---|---|---|
| 任务目标 | 100% 终态零历史包袱收敛（非 99%）；单一权威实现/契约/产物路径 | 全面恢复并跑通全部质量门与正式验收 |
| 过渡包袱清理 | 过渡代码、兼容别名、`*_MODE_JS`、ABI 1–4 profile、旧 rev 解码、退役 dist、旧 `dist-vN` 目录、死 oracle、被取代文档快照**立即在专项清理波次物理删除或重写** | 维持零包袱，禁止历史包袱回潮 |
| 回归 | 仅未删除的终态契约测试允许因迁移转红并如实登记；已删契约测试随契约删除 | 全部清零，逐项回归通过 |
| 测试 | build 成功 + 架构/数据完整性/内存安全/ABI 契约正确；逐任务定向测试与全量 `npm test` 不强制每单跑；文档/白名单任务仍跑 smoke 6/6 + `git diff --check` | 恢复每单定向测试 + 全量 `npm test` 0 fail + 全量浏览器冒烟 |
| 浏览器冒烟 / 像素盒 / 性能计时 | **浏览器冒烟、pixel/box 对齐、性能优化与计时硬门全部延后到架构 100% 后**（当前不阻塞迁移，wall-clock/timer ceilings/microbench 红测不修、不重跑、不阻塞） | 完整执行浏览器冒烟、pixel/box 对齐（`00` 容差不放宽）、全部性能/计时门禁与 M1/M2 正式 `windowValid=true` 硬门 |
| M1/M2/M3/L3/L4 正式验收 | 全部后置到架构 100% 之后；当前一律维持「未通过 / 未验（NOT-passed）」现状表述 | 实跑正式硬门验收（M2 排除披露按 ADR-024、微信 L4 真机性能为准/L3 佐证按 ADR-025）；未真实通过前绝不写成已过 |
| 评审阻塞项 | 仅 ① 架构 / ② 数据完整性 / ③ 内存安全 / ④ ABI 契约（现行 ABI 5 `dist-v5` live pin、`0x7ffffffe`）四类 | 恢复完整评审牙口（§9.1–§9.8 适用条目） |
| 日常集成与推送 | 独立 Tower 评审（`tower.review`）+ `tower.merge` 入本地 `audit-tower-base` → Chief 临时 `http.extraheader` + `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 直推 `https://github.com/Fzcpp/audit.git` 的 `audit-tower-base:main`（worker 不 push；GitHub PR 流为可选路径，不虚报 PR 检查） | 日常路径是否调整由用户拍板；里程碑发布始终按 §5 release-branch / cherry-pick `-x` / upstream first |
| 模型 | 后台 worker 与 reviewer 统一显式 **`Unsee/kimi-k3.2-flash`**（max 思考，`tower.spawn` 不得省略 `model`；ADR-036 取代 ADR-034/035 的 `UnseeFast/deepseek-v4.1-flash-1214` 模型条款，ADR-035 并发硬上限 32 不变） | 变更仅用户本人拍板可改（ADR-036） |
| 硬门数值与诚实红线 | 不修改、不放宽（`00` §3/§4）；H5 诚实红线与 PolyForm Noncommercial 1.0.0、锁定基线 `c8b2f04` 只读纪律不变 | 同左，恢复执行与验收 |

### 10.4 模型策略（ADR-036：后台 worker 与 reviewer 统一显式 `Unsee/kimi-k3.2-flash`，取代 ADR-034/035 模型条款）

- **统一模型（所有后台 worker 与 reviewer）**：编码、清理、文档、视觉（截图/像素核对）及独立评审的**所有后台 worker 与 reviewer 统一使用 `Unsee/kimi-k3.2-flash`**（**max 思考强度**）。Chief 调用 `tower.spawn` 时 worker 与 reviewer（含 `kind: 'reviewer'`）都必须**显式传 `model: 'Unsee/kimi-k3.2-flash'`**，**不得省略 `model` 走 Tower 内置默认**（内置默认可能落到非指定渠道或 `kimi-code/k3.2-flash` 等非目标标识）。本条对应 **ADR-036**（2027-01-01 用户原话「后台Agent统一用 Unsee 的 kimi-k3.2-flash，继续优化」），**取代 ADR-034 第 1 项（a）与 ADR-035 第 2 项（b）的 `UnseeFast/deepseek-v4.1-flash-1214` 模型条款**；ADR-035 其余条款（并发硬上限 32、每波收尾 Chief 统一 commit+push）、ADR-033 100% 终态零包袱与硬门后置条款、诚实红线全部继续有效。
- **历史沿革（仅作历史记录，不再作为现行执行依据）**：ADR-033（2026-12-31）曾为 `Unsee/kimi-k3.2-flash`（用户原话「用unsee的kimi没问题，加油」，当时未指定 Unsee 渠道前缀与现行精确标识）→ ADR-034/035（2027-01-01）曾为 `UnseeFast/deepseek-v4.1-flash-1214` → **ADR-036（2027-01-01）最终统一为 `Unsee/kimi-k3.2-flash`**。模型选型结论以用户拍板为准；通道表现为会话运行观测记录（非本仓代码单元测试可证事实，也不对外部服务商内部机制做因果断言）。

### 10.5 诚实口径与红线绝不放宽

本政策只调整执行时点、清理顺序与日常集成载体，不改变证据分层与诚实红线（`00` H5、`AGENTS.md` §2B）：

- **绝不伪造通过（never fake passes）**：迁移期产生的任何临时回归/跳过/未跑测试必须在交卷（及台账 scope 内的 backlog）中如实标注（【代码实证】/【估算/推断】/【未证实待验】），禁止把未跑的门、延后的计时或临时红测写成通过；已入库 `reports/` 数字不得手改，历史报告不回改、不补写成通过。
- **未测量与窗口有效性**：未测量字段保持 `null`、严禁填 `0`；`windowValid=false` 的 smoke/参考窗绝不升格为正式门结论；模板/组件级预热禁令（ADR-012/ADR-025）与 golden 只来自原版 Chrome 等硬边界不变。
- **里程碑未通过状态不变**：在正式门真实跑通前，**M1 / M2 / M3 / L3 / L4 一律维持「未通过 / 未验（NOT-passed）」现状表述**，不得因「硬门后置」写成已通过或豁免验收。
- **不虚报 CI/PR 检查与凭据安全**：Tower 日常直推不运行 `scope-guard`/`directed-tests`/`kernel-gate`，严禁写成已运行或通过；严禁把 token/私钥写入仓库文件、持久 remote URL 或输出；严禁向 `Fzcpp/audit` 强推（`--force`）。

### 10.6 零容错零回退与 100% 终态收口评审/合并门（ADR-037，2027-01-02 用户指令）

用户原话（2027-01-02）【用户裁决】：「咱们不要任何容错性，不要任何防御性回退。你提到的这些问题，都要解决，咱们要百分百最终形态！」完整条款以 [`DECISIONS.md`](DECISIONS.md) **ADR-037** 为单一事实源，执行摘要见 [`../AGENTS.md`](../AGENTS.md) **§1C**。本节规定 ADR-037 清理任务在 Tower 独立评审（`tower.review`）与合并门上的硬约束（GitHub PR 可选路径同样适用）：

1. **评审阻塞面补充（ADR-037 任务必须 block 的情形）**：在 §10.1 第 5 条四类阻塞面（① 架构偏离 ② 数据完整性 ③ 内存安全 ④ ABI 契约）之内并针对 ADR-037 清理任务强化执行，reviewer 发现以下任一情形**必须阻塞合并（block）**：
   - **新增或残留应删的 fallback / 吞错容错**：新引入或在该任务应清理范围内继续保留 `catch {}`、`catch { return fallback; }`、`catch { /* best-effort */ }` 等吞错后继续/返回兜底值的写法，或保留/新增双路径回退（shader prelink 失败/超时回退同步 `compileShaderProgram`、composite prewarm 未 ready 取消后回退 `compileAndLinkCompositePrograms`、air-adapter legacy delete-on-finish parallel-link warmup bridge 回退、旧格式/旧 ABI/旧 decoder 兼容回退、契约规定具体类型处的 custom-object `.get` 兼容回退），或为已迁入 Rust 持久核心的路径保留/新增 **JS fallback 副本实现**。
   - **违反允许的 `try` 模式或错误通道契约**：把异常吞成 `null`/`false`/空数组/降级像素继续跑，而不是 `try { ... } finally { ... }` 确定性清理或 `catch (err) { ...最小确定性清理...; throw err; }`（或包装成带 `cause` 的 typed error 重抛）；shader 编译/链接失败、wasm ABI/export 不符、必需 font/texture/sidecar 缺失或损坏、非预期 GL 异常未以 typed error（带 `code`/`cause`）走到文档化错误通道、出现静默降级像素或伪造成功/ready。
   - **误删显式 fail-closed 校验**：误删 `boot.mjs` `LEGACY_BOOT_OPTION_KEYS` 等退役 mode knob 的入口拒绝、ABI 5 / `0x7ffffffe` caps 或未知 capability 位拒绝、显式类型/契约校验（显式 fail-closed 校验必须保留，删的是回退路径）。
   - **scope / 波次纪律违规**：改动超出 mission `Scope`（含未获授权改 `src/`/`crates/`/`tools/`/`test/` 或跨 scope 代改文档台账）、违反单条 Rust cargo 线、裸跑 `node --test`/`npm test` 绕过 `safe-node-test.mjs` 全局 4 槽闸、worker 自行 `git push`、未核实依赖就物理删除非运行时历史资产。
   - **误删 CI / 自动化 / 看板在用输入**：删除外层 `lowpoly-game` deploy/`build-site` 自动化、audit auto-sync、`kernel-gate`/`check-core` 等 CI 必需脚本/工作流输入，或 `audit-lab` 看板消费的输入，而未在同一协调步骤原子更新全部引用并验证。
2. **过时回退 pin 测试必须同一 commit 更新/删除**：
   - ADR-037 **显式取代**「测试 pin 锁住回退/fail-open 代码就保留该代码」的任何早期惯例。对明确在 ADR-037 下立项的清理 mission，凡函数体 sha256、source slice 匹配、call count 计数或 fail-open/fallback 行为断言锁定了本次移除的回退/容错行为，**必须在同一个 commit 中删除该过时测试或改写为断言 typed fail-closed 错误**（断言错误类型/`code` 及失败时不产出降级结果）。
   - **不允许的折中**：保留回退代码迁就旧测试；把代码与测试 pin 拆到两个独立提交造成中间态必红；把 obsolete fallback-pin 测试改 `skip`/`todo` 或按 ADR-032 留红挂账到稳定化（ADR-032 迁移期允许回归**只**适用于未锁定被删回退的其余终态契约测试）。
   - **pin 文件不在 `Scope` 内时的处理**：若锁定回退的测试文件不在当前 mission `Scope` 内，worker 不得越界改文件、也不得为躲 pin 保留回退——必须在开工/发现时通过 `tower.send` 请求 Chief 扩充 `Scope` 或由 Chief 协调同批原子提交；reviewer 对「代码已删回退但对应 pin 测试未在同一提交同步」的残缺交付同样 block。
   - **scope 外 pin 不变**：ADR-037 清理 scope 之外的 ABI / contract / memory pins 继续按原规则严格执行。
3. **非运行时资产清理与文档白名单门禁**：物理删除 `prototypes/`、历史 `reports/`、早期 `tools/`（`m0`/`m0b`/`m1`/`m2`/`m3`/`mountir`/`lk2` 等）、死 oracle 或过时迁移 pin 测试前，交付报告必须附依赖核验证据（全仓 `git grep`、workflow/`tools/pr-gate` 映射、外层 `build-site`/deploy/auto-sync 只读核对、`audit-lab` 看板收集输入核对）；文档 `09`/`11` 等更新由获 scope 授权的后续文档波次如实完成，普通 worker 不越界代写。任何任务均不得新增未登记的 `docs/*.md` 文件，严格保持 16 篇 `docs/*.md` 白名单（见 `AGENTS.md` §1「单一事实源」）。文档/白名单改动仍跑 gated `test/smoke.test.mjs`（`SAFE_TEST_MAX_SEC=90 node D:/Projects2027/lowpoly-game/out/safe-node-test.mjs test/smoke.test.mjs`）与 `git diff --check`。
4. **不变红线与日常合并链路**：模型继续全员显式 `Unsee/kimi-k3.2-flash`（ADR-036，§10.4）；本机 21.4 GB 主机并发按 `AGENTS.md` §5B 第 5 条持续 **10–14**、硬上限 **16**（ADR-035 的 32 在本机仅作理论参考）+ 全局 4 槽测试闸 + 单 cargo 线 + `safe-node-test.mjs` 唯一测试入口；诚实红线（§10.5）不变——`windowValid=false` 绝不升格正式窗、未测保持 `null` 不填 `0`、**M1/M2/M3/L3/L4 仍全部未通过/未验、L4 未测量**。诚实预期同样写入评审口径：移除容错后非契约/损坏环境显式抛 typed error 是**预期终态行为**，不得以此为由要求或重新塞回回退代码；但若在符合契约的正常环境触发报错，应按真实 bug 修根因。日常合并链路不变：worker 按 scope `git add <显式路径>` + commit 不 push → `tower.review` → `tower.merge` 入本地 `audit-tower-base` → Chief 直推 `audit-tower-base:main` 到 `https://github.com/Fzcpp/audit.git`（§10.2，不虚报 GitHub PR 必需检查）。
