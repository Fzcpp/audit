# 12 — PR 协作工作流（GitHub Flow 精简版）

> 本文件记录 2026-12-25 用户拍板的协作工作流：沿用 GitHub 仓库，采用 **GitHub Flow 精简版**（短命分支 + PR + 强制检查 + 串行合并队列 + 合并即发布基线），**不设 `dev` 分支**。它是 `audit/AGENTS.md` §1A / §7、根仓 `AGENTS.md`「audit 项目」小节与 `docs/10-ENGINEERING-HANDBOOK.md` §8 的单一事实源；后续流程变更同步更新本文件。

## 1. 结论与决策背景

- **单长期分支 `main`**：既是唯一受保护的集成基线，也是发布基线（合入即视为当前可构建、可验证状态）。
- **短命功能分支**：`feat/<mission>-<slug>`（功能/审计）、`fix/<slug>`、`docs/<slug>`、`chore/<slug>`；从 `main` 切出，合并后自动删除。目标生命周期 1–3 个工作日。
- **里程碑冻结**：到里程碑时按需从 `main` 临时切 `release/<milestone>` 并打 tag；有热修时从 `main` 切 `hotfix/<slug>`，修完回合 `main`。
- **为什么不设 `dev`**（2026-12-25 二次评估后由用户确认去掉）：
  - `audit` 是单仓单包，没有独立的生产部署流水线；`main` 本身就是随时可构建的集成基线；
  - 本地 Tower 的 `tower-base-20261224` 已经承担「多任务并行缓冲」角色，再叠一层 `dev` 只会多出一份需要手工对齐的 `stale-base` 来源；
  - 短命分支 + 必需检查 + 合并队列已经能保证 `main` 始终绿，`dev` 的收益小于维护成本；
  - 曾短暂创建远端 `dev` 分支，决策当日（2026-12-25）已删除。历史评审/合并记录保留在 Tower 的 `.tower/comms/` 与本地分支中。
- **目标态与本阶段状态（证据分层）**：
  - 【代码实证】网关脚本与模板：`audit/tools/pr-gate/scope-check.mjs`、`directed-tests.mjs`、`audit/.github/workflows/pr-gate.yml`、`audit/.github/pull_request_template.md`、`audit/.github/CODEOWNERS`、`audit/tools/pr-gate/README.md`（M188，合入 `tower-base-20261224` 的 merge `c361fa2`）。
  - 【代码实证】GitHub 侧：`Fzcpp/audit` 的 `main` 分支保护已开启（仅 PR、必需检查上下文 `scope-guard` 与 `directed-tests`、禁止强推与删除）、仓库已开启「合并后自动删除分支」、标签已建（`coding`/`review-needed`/`changes-requested`/`ready-to-merge`/`ci-failing`/`blocked`/`review-clean`）。GitHub REST API 的合并队列接口在本仓库计划下暂不支持（返回 404），第一阶段以 Tower 串行合并（严格一次一个 merge）作为合并队列替代。
  - 【未证实待验】Tower → GitHub PR 自动化桥接（`pr-bridge.mjs`，M198 `pr-flow stage2` 任务进行中）：默认 dry-run 只打印调用计划，`--apply` 才真实调用 GitHub API，负责推送短命分支、创建/幂等更新 PR、评审结论写评论并打 `review-clean`/`changes-requested` 标签、状态标签切换。在它交卷并通过评审前，PR 的推送/开 PR/标签切换仍由 Chief 手工或脚本执行。
  - 【未证实待验】独立 bot 账号原生 Approve 双人评审：当前所有 agent 共用同一 GitHub token，同一账号不能 approve 自己开的 PR，因此第一阶段用 `review-clean` 标签 + 独立评审记录作准入条件；后续如启用独立 bot 账号再升级为原生 Approve。

## 2. 分支模型

```text
main（唯一长期分支，受保护，线性/merge 提交均可，禁止强推与删除）
 ├── feat/<mission>-<slug> → PR → main（合并后自动删分支）
 ├── fix/<slug>            → PR → main
 ├── docs/<slug>           → PR → main
 ├── chore/<slug>          → PR → main
 ├── release/<milestone>   → 里程碑冻结/打 tag（可选，从 main 切）
 └── hotfix/<slug>         → PR → main（紧急修复，必要时再回合 release）
```

- 分支命名与 Tower mission 对齐：worker 在 Tower worktree 里的提交分支即最终 PR 的 head 分支（过渡期保持既有 `feat/...` 命名，不做强制改名）。
- **禁止**长期分支、`develop`/`dev` 类集成分支与「本地攒一大波再一次提交」的混合分支。
- 分支合并后由仓库设置自动删除；本地 worktree 由 `tower.teardown` 在全部 mission 关闭后批量清理。

## 3. 一条 PR 的生命周期

| 阶段 | Tower 侧 | GitHub 侧 |
|---|---|---|
| 规划 | `tower.plan` 建 mission（含 scope 路径白名单与硬门约束） | 建短命分支，开 **Draft PR**（PR 模板必须填 mission 编号、scope、基线 commit） |
| 编码 | worker 在 worktree 提交，只改 scope 内文件 | 提交推上 PR；Draft 阶段跑定向测试 |
| 交付 | worker `tower.complete` 交卷 | PR 转 Ready 并打 `review-needed` 标签 |
| 评审 | 独立 reviewer 只读审查（不复用同一上下文，不 resume） | reviewer 结论同步为 PR 评论；按结论打 `changes-requested` 或 `review-clean` |
| 返工 | 新 worker 接同一分支续改 | 在同一 PR 上追加 commit，不新建 PR；打回 `review-needed` |
| 合并 | Tower `gate` clean 后 `tower.merge`（过渡期）或合并队列（目标态） | 必需检查 `scope-guard` + `directed-tests` 通过且 `review-clean` 标签存在；合并后自动删分支 |
| 收尾 | mission 关闭，worktree 等待 teardown | 关联 issue/台账更新；同步 `docs/11-EVIDENCE-LEDGER.md` 与 `audit-lab` |

### PR 模板必填字段

- mission 编号与标题（如 `M198`）
- Scope 路径（与 mission scope 一致，一行一个 glob/路径）
- 基线 commit（分支切出时的 `main` 或 `tower-base-20261224` SHA）
- 定向测试命令与实际退出码 / pass-fail-skip 数（必须来自真实执行；禁止写「应通过」）
- 硬门未改声明（凡涉及阈值/容差/像素门必须显式声明零放宽；改了则给出授权依据）
- 证据分层标签：【代码实证】【估算/推断】【未证实待验】
- 备注：是否触碰跨模块公共 API、是否需要更新文档或报告

## 4. 必需检查与合并准入

**必需状态检查（`main` 分支保护）**：

| 检查名 | 作用 | 实现 |
|---|---|---|
| `scope-guard` | 读取 PR 改动文件清单，与 PR 正文声明的 Scope 比对；越界（含快照/临时目录污染）直接失败 | `audit/tools/pr-gate/scope-check.mjs`（M188） |
| `directed-tests` | 按改动路径映射到对应 `test/<module>/` 目录，单进程定向测试，输出真实退出码 | `audit/tools/pr-gate/directed-tests.mjs`（M188） |

**合并准入（第一阶段，标签门）**：

1. PR 为 Ready 状态，模板字段齐全；
2. 必需检查 `scope-guard`、`directed-tests` 全绿（`ci-failing` 标签不得残留）；
3. 独立评审完成且结论为 clean/merge，PR 上有 `review-clean` 标签；非 clean 结论必须附 `changes-requested` 与逐项 Findings；
4. 无冲突、分支已同步到最新 `main`（rebase 或 merge 均可，rebase 需重新跑必需检查）；
5. 串行合并：Tower 严格一次只合一个 PR；合并后删除 head 分支；
6. 证据口径红线生效：局部/纯 Node 证据不得写成里程碑硬门全过，未跑浏览器/真机须如实标注。

**合并方式**：允许 merge commit（保留 merge 历史便于追溯），squash 仅用于 docs 类小 PR；禁止强推受保护分支。

## 5. 标签语义（与 Tower 状态映射）

| 标签 | 含义 | 进入条件 | 退出条件 |
|---|---|---|---|
| `coding` | Tower 编码/修复在途 | mission 开工 | 交卷转 `review-needed` |
| `review-needed` | 等待独立评审 | worker `tower.complete` 且 PR Ready | 评审结论落 PR |
| `changes-requested` | 评审要求返工 | reviewer 给出 p1/p2 非 clean 结论 | 修复交卷并复核后移除 |
| `review-clean` | 独立评审 clean/merge | reviewer clean 结论同步为 PR 评论 | PR 合并或撤回 |
| `ready-to-merge` | 可进合并队列 | 必需检查绿 + `review-clean` | 合并后随 PR 关闭 |
| `ci-failing` | 必需检查失败 | workflow 失败 | 修复后绿 |
| `blocked` | 需要人工裁决/阻断 | 范围冲突、跨 scope 改动、基线不可用等 | 裁决解除 |

合并队列准入 = PR 具备 `review-clean` 且必需检查通过（或后续由 `pr-bridge` 读取同日结论）；`ready-to-merge` 是给人看的显式信号。

## 6. Tower 内部协议与 GitHub 的映射

- **Tower 仍是内部调度器**：`tower.plan` 拆任务、`tower.spawn` 派 worker/reviewer、`tower.review` 记评审结论、`tower.merge` 合入本地集成分支、`tower.rebase` 处理基线前进。
- **GitHub PR 是对外可见的唯一交付界面**：mission ≈ 分支 + PR；worker 交卷 ≈ PR Ready；reviewer 结论 ≈ PR 评论 + `review-clean`/`changes-requested` 标签；`tower.merge` ≈ 合并队列；`stale-base` 由合并队列/主干同步消化。
- **过渡期双轨（2026-12-25 现状）**：本地 `tower-base-20261224` 仍在承载全部在途 mission；关闭 mission 后由 Chief 按此前发布流程同步到内层 `audit/` 跑全量测试，再 push 到 `Fzcpp/audit` 的 `main`。新任务逐步改为短命分支直接对 `main` 开 PR；待 `pr-bridge` 完成并验证后切换到 PR 驱动，随后退役 `tower-base-20261224` 作为长期集成分支的角色（仅保留历史）。
- **公开仓同步规则**：只有 Chief 或经审查的桥脚本可 push 到 `Fzcpp/audit`；worker 一律不 push、不开 PR、不修改 `.github/**`（除专门任务 scope）。token 只从环境变量 `GITHUB_TOKEN`/`GH_TOKEN` 读取，禁止打印、回显、落盘或写入任何文件/日志/夹具；验证身份只输出登录名或布尔值。

## 7. 操作检查清单

**开 PR 前（worker/Chief）**：

- [ ] 改动全部在 mission scope 内，`git diff --name-only <base>...HEAD` 无临时文件（`.m*rev-tmp/`、`m*-probe.mjs`、`out/`、`verify-output/` 等）；
- [ ] 定向测试真实命令与退出码已填入 PR 正文（重定向日志查真实退出码，不用管道 `tail` 覆盖）；
- [ ] 硬门阈值零改动或有授权说明；未跑浏览器/全量测试如实标注；
- [ ] 纯 LF、无 `eval`/`new Function`、src 无 `node:` 导入等仓库约定符合。

**评审时（reviewer）**：

- [ ] 以 `git rev-parse <branch>` 的当前完整 SHA 作为 `reviewed_tip`；
- [ ] 只读审查，不改仓库；临时验证文件用完清理；
- [ ] 逐项核对 Findings 是否真修复且配先红后绿回归；不迎合作者、不捏造结论；
- [ ] 结论同步到 PR 评论，格式与 `.tower/comms/reviews/` 正文一致。

**合并后（Chief/桥脚本）**：

- [ ] 合并后同步内层公开仓并跑全量 `npm test`（`AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 视环境设置）确认 0 fail；
- [ ] 更新 `docs/11-EVIDENCE-LEDGER.md` 与 `docs/09-CURRENT-STATUS-AND-ROADMAP.md` 中的进展/证据条目（由专门的 docs 任务或 Chief 执行）；
- [ ] 删除已合并分支（GitHub 已自动开启），worktree 在 teardown 时清理；
- [ ] 如涉及 `audit-lab` 数据刷新，按 `audit-lab` 独立仓与根仓子模块发布流程执行。
