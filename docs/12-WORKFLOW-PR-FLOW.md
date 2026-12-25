# 12 — 协作工作流：GitLab Flow（release-branch 模型，GitHub 托管）

> 本文件是 `audit` 仓库协作流程的单一事实源（2026-12-25 用户拍板：采用规范的 **GitLab Flow**，仓库继续托管在 GitHub）。同步规则：`audit/AGENTS.md` §1A/§7、`audit/README.md`、`audit/docs/10-ENGINEERING-HANDBOOK.md` §9、`audit/.github/**`、`audit/tools/pr-gate/README.md` 与根仓 `AGENTS.md`「audit 项目」小节必须与本文件保持一致。

## 1. GitLab Flow 原则（为什么这样定）

GitLab Flow 是介于 Git Flow 与 GitHub Flow 之间的轻量分支模型，核心原则：

1. **`main` 永远是可构建、可验证的**：所有改动通过短命分支 + PR 合入 `main`，禁止直接 push、禁止长期积压的混合大分支。
2. **一个改动 = 一个短命分支 + 一个 PR**：分支从 `main` 切出，PR 合并后自动删除；分支与 issue/mission 一一对应，方便追踪。
3. **需要版本发布时才切 release 分支**：`main` 是开发/集成主干；到里程碑从 `main` 切受保护的 `release/vX.Y` 并打 `vX.Y.Z` 标签。没有独立的生产/预发部署环境，因此**不采用**环境分支（staging/production）变体，也**不设长期 `dev` 分支**（单仓单包 + 本地 Tower 集成分支已承担并行缓冲；曾短暂创建的远端 `dev` 已于 2026-12-25 删除）。
4. **Upstream first（上游优先）**：任何 bugfix/hotfix 必须先在 `main` 修复并通过 PR 合入，再把修复 **cherry-pick（backport）** 到受影响的 `release/vX.Y` 分支；**禁止**把 release 分支反向 merge 回 `main`，也禁止只在 release 分支上单独修复而丢掉主干修复。
5. **小步提交、清晰历史**：提交信息遵循 Conventional Commits；`main` 合入使用 merge commit 保留 PR 与分支历史（仅 docs 类单提交 PR 允许 squash）；每次合入都保留 PR 链接与 mission 编号。
6. **受保护主干 + 强制门禁**：`main` 与 `release/*` 受分支保护，必须 PR、必需检查全绿、评审通过（第一阶段 `review-clean` 标签门，独立 bot 账号后升级原生 Approve），禁止强推与删除。
7. **发布可追溯**：每次发布在 `release/vX.Y` 上打 annotated tag `vX.Y.Z`，发布说明写明包含的 PR/commit 与全量测试结果；实验/审计证据按 `docs/11-EVIDENCE-LEDGER.md` 口径记录。

## 2. 分支模型

```text
main（唯一长期开发主干；受保护；仅经 PR 合入；始终保持全量测试绿）
 ├── feat/<mission>-<slug>    → PR → main → 自动删分支
 ├── fix/<mission>-<slug>     → PR → main
 ├── docs/<slug>              → PR → main
 ├── test/<slug>              → PR → main
 ├── chore/<slug> / ci/<slug> → PR → main
 ├── release/vX.Y             （里程碑冻结：从 main 切出，受保护；仅接受 backport PR）
 │    └── tag vX.Y.Z          （annotated tag）
 └── hotfix/<slug>            （紧急修复分支：PR 到 main；必要时由 main 的修复 commit cherry-pick 到 release/vX.Y）
```

### 2.1 分支命名

| 类型 | 命名 | 说明 |
|---|---|---|
| 功能 / 审计任务 | `feat/<mission>-<short-slug>`（如 `feat/m198-pr-bridge`） | 从 `main` 切出；mission 编号可有可无但优先保留 |
| 缺陷修复 | `fix/<mission>-<short-slug>` | 从 `main` 切出 |
| 文档 | `docs/<slug>` | 只改文档与测试白名单时使用 |
| 测试加固 | `test/<mission>-<slug>` | 仅测试目录 |
| 工程/CI | `chore/<slug>`、`ci/<slug>` | 构建、流程、脚本 |
| 发布冻结 | `release/vX.Y`（如 `release/v0.1`） | 里程碑从 `main` 切出，只接受 backport PR |
| 紧急生产修复 | `hotfix/<slug>` | 从 `main` 或受影响 `release/vX.Y` 切出；修复提交须先合入 `main`，再 cherry-pick |

- 禁止长期存在的 `dev` / `develop` 类集成分支，禁止长期 feature 分支，禁止在 `main` 上直接提交。
- 禁用分支名：`master`、`develop`、`dev`、个人名字分支。
- 分支合并后由仓库设置自动删除；本地 Tower worktree 由 `tower.teardown` 统一清理。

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

## 3. PR 生命周期与模板

| 阶段 | Tower 侧 | GitHub 侧 |
|---|---|---|
| 规划 | `tower.plan` 建 mission（含 scope 与硬门约束） | 建短命分支，开 **Draft PR** |
| 编码 | worker 在 worktree 提交（只改 scope 内文件） | Draft PR 上增量推送；可挂 `coding` |
| 交付 | worker `tower.complete` 交卷 | PR 转 Ready，挂 `review-needed` |
| 评审 | 独立 reviewer 只读审查 | 评审结论同步为 PR 评论；clean 打 `review-clean`，否则打 `changes-requested` |
| 返工 | 新 worker 接同一分支续改（不复用旧上下文） | 同一 PR 追加 commit；打回 `review-needed` |
| 合并 | Tower `gate.ready` + clean → 串行合并（过渡期）；或合并队列 | 必需检查全绿 + `review-clean`；merge commit 合入 `main`；自动删分支 |
| 收尾 | mission 关闭，worktree 待清理 | 更新 `docs/09`/`docs/11` 证据台账；里程碑时按 §5 发布 |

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
- PR 合并前必须基于最新 `main`（up-to-date）；如 `main` 前进则 rebase 或 merge `main`，重新跑必需检查。

## 4. 必需检查、评审与合并准入

**必需状态检查（`main` / `release/*` 分支保护）**：

| 检查名 | 作用 | 实现 |
|---|---|---|
| `scope-guard` | PR diff 文件清单与 PR 正文 Scope 段比对；越界或污染文件即失败 | `tools/pr-gate/scope-check.mjs`（M188） |
| `directed-tests` | 按改动路径映射 module → `test/<module>/`，单进程 `--test-concurrency=1` 定向测试，透传真实退出码；无映射兜底 `test/smoke.test.mjs` | `tools/pr-gate/directed-tests.mjs`（M188） |

**路径触发过滤**（`on.pull_request.paths`，见 `.github/workflows/pr-gate.yml`）：`src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`kernel/**`、`docs/**`、`reports/**`，以及根级 `README.md`、`AGENTS.md`。纯根文档-only PR（只改根级 `README.md`/`AGENTS.md`，PR #76/M299 即此形态）也须触发 `scope-guard` + `directed-tests`（无映射走 smoke 兜底），两项必需检查须出现且全绿才能合入；此仅扩大触发面，不放宽任何门禁判定（M302 回归测试 `test/pr-gate/workflow-paths.test.mjs`）。

**合并准入（第一阶段标签门）**：

1. PR Ready，模板必填项齐全；基线 commit 可定位；
2. `scope-guard` 与 `directed-tests` 全绿（`ci-failing` 不得残留）；
3. 独立评审 clean：PR 评论有评审结论且带 `review-clean` 标签；非 clean 必须 `changes-requested` 并逐项列 Findings；
4. 分支与 `main` 同步（无冲突、非 stale）；无 `blocked` 项；
5. **提交信息与 PR 标题符合 Conventional Commits**；PR 模板硬门声明完整；
6. **串行合并**：同一时刻只合一个 PR（过渡期由 Tower 串行执行；GitHub 合并队列 REST 端点在本仓库计划暂不支持，返回 404）；`merge commit` 合入 `main`（docs/chore 单提交可用 squash）；合并后自动删 head 分支。
7. 评审/合并不得放宽任何硬门阈值（`docs/06` / `docs/00`）；静态/纯 Node 证据不得写成里程碑硬门全过。

> 同账号限制：所有 agent 共用同一 GitHub token，不能原生 Approve 自己的 PR。第一阶段以 `review-clean` 标签 + 独立评审记录为准入；后续启用独立 bot 账号后，在分支保护中开启 Required approvals（≥1 非作者）与 CODEOWNERS 路径评审，并同步修订本节。

## 5. 发布流程（release-branch 模型）

### 5.1 里程碑发布

1. 里程碑门禁达成（`docs/06` 指定的门声明、全量纯 Node `npm test` 0 fail、证据台账 `docs/11` 已更新）。
2. 从最新 `main` 创建 `release/vX.Y`（如 `release/v0.1`），对该分支开启保护（只接受 PR；套用 `scope-guard` + `directed-tests`）。
3. 在 `release/vX.Y` 上只接受 **backport PR**（cherry-pick 自 `main` 的修复 commit）；禁止在该分支做新功能。
4. 打 annotated tag：`git tag -a vX.Y.Z -m "audit vX.Y.Z"` 并推送 tag；GitHub Release 说明列出包含的 PR 编号、全量测试结果与已知限制。
5. 同步公开仓 `Fzcpp/audit` 与 `audit-lab` 数据（按 `docs/10-ENGINEERING-HANDBOOK.md` §6 / §9）；发布说明引用 `docs/11` 对应证据条目。

### 5.2 热修复 / Backport（Upstream first）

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

Tower 内部：`tower.plan` 建 mission；`tower.spawn` 派 worker/reviewer；`tower.review` 记录评审；`tower.merge` 串行合入本地集成分支；`tower.rebase` 消化基线前进。GitHub PR 是对外可见唯一交付界面。

**过渡期双轨（现状）**：在 `pr-bridge.mjs`（M198，第二阶段）交卷并通过评审前，worker 仍不 push/不开 PR，由 Chief 按本规范手工推送短命分支或同步内层公开仓；Tower 本地 `tower-base-20261224` 继续做并行集成缓冲。`pr-bridge` 评审通过后按 `docs/12` 切换为 PR 驱动（dry-run 默认，`--apply` 才真实调用 GitHub API），再同步更新本节状态。

## 7. 当前实现状态（证据分层）

- 【代码实证】`.github/pull_request_template.md`、`.github/CODEOWNERS`、`.github/workflows/pr-gate.yml`、`tools/pr-gate/scope-check.mjs`、`tools/pr-gate/directed-tests.mjs`、`tools/pr-gate/README.md` 已由 M188 合入（merge `c361fa2`）；`test/pr-gate/` 单测通过。
- 【代码实证】GitHub 侧：`Fzcpp/audit` `main` 受保护（仅 PR；必需检查 `scope-guard`、`directed-tests`；禁强推禁删除）；已开启合并后自动删除分支；标签已建：`coding`、`review-needed`、`changes-requested`、`review-clean`、`ready-to-merge`、`ci-failing`、`blocked`；`dev` 已删除（API 404）。
- 【代码实证】`pr-gate.yml` 触发分支将随本次规范更新为 `main` 与 `release/**`（不再包含 `dev`）。
- 【未证实待验】Tower → GitHub PR 自动化桥接 `tools/pr-gate/pr-bridge.mjs`（M198 第二阶段，评审返工中）：默认 dry-run、`--apply` 才调用；推送短命分支、创建/幂等更新 PR、评审评论镜像、标签切换。未通过评审并实测前不声称可用。默认目标分支为 `main`（`DEFAULT_BASE`，M208/M274 已钉住回归测试），无需显式 `--base main`；显式 `--base release/vX.Y`/`dev` 只按普通目标分支透传。
- 【未证实待验】独立 bot 账号原生 Approve 双人评审：尚未建立；建立后升级分支保护为 `required_approving_review_count>=1` 并启用 CODEOWNERS 评审。
- 【未证实待验】首个 `release/vX.Y` 分支与 `vX.Y.Z` tag 尚未创建（等首个里程碑验收后按 §5 执行）。

## 8. 检查清单

**开 PR 前（作者）**：
- [ ] 分支从最新 `main` 切出，命名为 `feat/`、`fix/`、`docs/`、`test/`、`chore/`、`ci/` 之一
- [ ] 提交信息符合 Conventional Commits，带 mission/issue 引用
- [ ] 改动全在 PR Scope 内，无临时探针/快照/输出目录/日志
- [ ] 定向测试命令 + 真实退出码 + pass/fail/skip 已填；未跑项如实标注
- [ ] 硬门声明完整；证据分层标签齐全；PR ≤400 行或说明原因

**评审时（reviewer）**：
- [ ] 以 `git rev-parse <branch>` 完整 SHA 为 `reviewed_tip`；只读审查，不改仓库
- [ ] 逐项核对 Findings 是否真修复且配先红后绿回归；不迎合作者、不捏造
- [ ] 结论同步 PR 评论；clean 打 `review-clean`，否则 `changes-requested`

**合并后（Chief/桥脚本）**：
- [ ] `merge commit` 合入 `main`，自动删除 head 分支
- [ ] 同步内层公开仓并跑全量 `npm test`（0 fail）再推送 `Fzcpp/audit`
- [ ] 更新 `docs/11-EVIDENCE-LEDGER.md` 与 `docs/09-CURRENT-STATUS-AND-ROADMAP.md` 对应条目
- [ ] 里程碑时按 §5 切 `release/vX.Y`、打 annotated tag、写发布说明

**Backport/Hotfix**：
- [ ] 修复已先合入 `main`（upstream first）
- [ ] `git cherry-pick -x <sha>` 到 `release/vX.Y` 的 backport 分支 → PR → 必需检查 + `review-clean`
- [ ] 在 release 分支打新补丁 tag；不把 release 反向合回 `main`
