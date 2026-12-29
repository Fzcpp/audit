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

**开发主干单一轨（ADR-027，2026-12-29 起生效，取代原过渡期双轨）**：`Fzcpp/audit` 独立仓就是日常开发与 PR 合入的唯一主干（分支从 `main` 切出，PR 目标为 `main`，必需检查 `scope-guard`、`directed-tests`、`kernel-gate` 全绿后合入）。原「外层 `lowpoly-game` 的 `tower-base-20261224` 以普通文件跟踪 `audit/`、再由 Chief 脚本导出子树镜像开 PR」的双轨已退役（`tower-base` 分支保留作历史留档）；外层总站只在发布节点 bump `audit` submodule gitlink。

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
- [ ] 每 wake 三步已走：处理 inbox → 合并 CI 绿灯 PR（串行、一合一核 tree）→ 在途线程 <6 立即从真实缺口补位到 6–8（§9.8.1）
- [ ] 开 PR 先核树哈希再合且串行开单；snapshot 提交先 `rebase --onto`、三点 diff 恰为 scope、分支 ref 已推进（§9.3/§9.8.2）
- [ ] 改 `test/**` 已模拟 CI 缺外部依赖：缺 codec/基线 wasm/外部根时按既有约定 fail-closed 或 skip 并说明，不得本地绿 CI 红（§9.8.5）
- [ ] 合并方式已定：代码 merge commit、docs/chore 单提交 squash；不得降格为「能合就合」而跳过双检查/`review-clean`（§4/§9.8.3）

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
4. **【历史归档条款，ADR-027 起退役】merge tree 等价对账是双轨同步的终检**（M366，原适用于外层 `tower-base` → 内层仓子树镜像同步时期）：ADR-027 起开发直接在 `Fzcpp/audit` 分支上进行、PR 直合 `main`，不再发生子树导出镜像，本条仅作历史操作记录保留；现行核对以 PR head commit、CI 三检查绿与 squash 合入后 `main` 内容一致为准。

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

> 本节续 §9.7，只记并行维持、串行开单、真实规格 dry-run 与 CI 触发面四类新教训；与 §9.1–§9.7 重复的细节只给指针、不重抄。本节不新增、不放宽任何阈值或门禁。

- **条件更新（2026-12-30，ADR-032）**：「每 wake 三步：清 inbox → 合绿灯 PR → 不足 6 立即补位到 6–8」中的 **6–8 并行维持目标已由 §10 的波次制（每波最多 32 个并行 worker、每波收尾 commit+push）取代**；本节其余操作牙口（补位须有真实缺口出处、冲突面串行化、PR 串行开单与树哈希核对）继续有效，PR 流程在终态迁移期间按 §10.3 收窄评审阻塞面。

#### 9.8.1 每 wake 三步：清 inbox → 合绿灯 PR → 不足 6 立即补位到 6–8

- **固定顺序，不得跳步**：① `tower.inbox.list()` 处理未读消息并 `ack`（`tower.complete` 在有未读时拒绝，见 `AGENTS.md` §8）；② 合并 CI 绿灯 PR：`scope-guard` + `directed-tests` 双 `success`、`review-clean`、模板完整且分支与 `main` 同步（§4 合并准入），串行一次一合；③ 统计在途线程（`active` + 待评审未合入）：**<6 立即从真实缺口补位，目标维持 6–8**，不等下个批次。
- **补位须有真实缺口出处**，禁止为凑数开重复或空转 mission：缺口取自台账/在途证据（如 M398 全量盘点后的干净环境复验 M406、PR #164 CI 红派生的修复 M403、登录恢复后的 L3 复跑 M404），派单时在 mission Context 写明缺口来源与验证口径（`survey` 零 diff 只写 `audit/out/**`，不得冒充 `build` 交付）。
- **补位后仍守冲突面**：重复文件域的缺口先串行化（依赖或待前单合入），不在同一 wake 并行开多张抢同一文件的单（见 §9.8.2）。

#### 9.8.2 PR 串行开单与树哈希核对（snapshot 提交先去快照）

- **一次只开一单、合一单再开下一单**：开单前核三点 diff 恰为 Scope、`git rev-parse <branch>` 全 SHA 可定位；合后逐 PR 核「内层 merge tree == 分支尖 `:audit` 子树 tree」等价（§9.3.4 方法）才算同步完成，树不等价不得推送或宣称已合。
- **snapshot 提交必须先去快照再开单**：分支父提交含 snapshot payload 时，先 `git rebase --onto <当前干净基线> <snapshot-parent> <tip>`（或只 cherry-pick 业务提交）摘到干净基线，确认分支 ref 已推进（detached HEAD 上 rebase 不动分支名，§9.3.2），rebase 后旧测试数字作废、在新 tip 重跑再填（§9.3.3）；不得以两点 diff 宣称越界或干净。

#### 9.8.3 docs 与 code PR 的 merge 方式（方式不同，门禁相同）

- **code PR 用 merge commit** 合入 `main`，保留 PR 与分支历史（§1 第 5 条、§4 第 6 条）；**docs/chore 单提交 PR 可 squash**。单提交指该 PR 只有一个业务提交，不额外豁免任何项。
- **两种方式门禁完全相同**：双必需检查全绿 + `review-clean` + 模板硬门声明完整 + 串行合并，缺一不得合；CI 红的代码 PR 不得以「squash 直合」绕过（PR #164 directed 红须先由 M403 类修复转绿再合），docs PR 亦不得因「只是文档」跳过 `directed-tests` 兜底（§4 路径触发过滤）。

#### 9.8.4 跨工具一致性与真实规格 dry-run 测试模式（续 §9.7.6）

- **三层递进，缺一层不算覆盖**：① 单路纯函数（既有单测）；② 跨工具契约——两条 CLI 消费同一 bundle 逐字段同判 + exit 一致（M389 M1、M394 M2 assembly/producer）；③ runner 接线契约——默认 dry-run 计划与 orchestrator 计划字段、显式锁目标校验、拒写 `reports/`、预检 fail-closed 与独立预检 CLI（如 M391 `check-outermeta.mjs`）判定一致（M397）。
- **真实规格 dry-run（M402 模式）**：以仓内真实规格（M1 preset `390x844`、official-golden spec、formal trajectories、arm 绑定与锁定阈值）走 runner 默认 dry-run 入口（不启浏览器、不拿锁、不写 `reports/`，只许临时目录落盘），验计划结构/窗口清单/arm 绑定与真实规格一致；锁目标缺失报错、计划无 `outerMeta` 时预检 CLI fail-closed、空白/缺文件输入有牙。合成夹具只能证桥接线，不得冒充真实规格——规格改名/缺失须转红。
- 全程纯 Node、无浏览器、无锁、临时目录、输入只读；不得在测试内内联硬门阈值，委托被测工具既有常量。

#### 9.8.5 CI directed-tests 触发面：改 test 拉入整目录，须模拟 CI 缺外部依赖

- **映射是整目录，不是单文件**（`tools/pr-gate/directed-tests.mjs`）：改动 `src/<name>/**`、`tools/<name>/**` 或 `test/<name>/**` 映射到 `test/<name>/*.test.mjs` 全目录，单进程 `--test-concurrency=1` 执行；无映射才走 `test/smoke.test.mjs` 兜底。提交前自检口径须与 CI 同目录同并发，只跑自己新增的那一个文件绿 ≠ CI 绿。
- **真实翻车形态（PR #164，M403 派单依据）**：M395 改 `test/compiler` / `test/golden-compare` 后 CI directed 3/358 红——`intrinsic-width-proof` 在 CI 无 typora 基线资产时「baseline LK2 wasm got 0 / must be locatable」，`golden-compare/adversarial` 先报 `pixelmatch` 缺失而非 `/mode/` 拒绝（参数校验排在重依赖加载之后）。本地有外部资产/已装 codec 时全绿恰好掩盖这两类缺失。
- **牙口**：① 改 `test/**` 或其被映射的 `src/tools` 后，按映射整目录复跑并读真实退出码；② 模拟 CI 缺外部依赖场景（无 `pixelmatch` 等 codec、无 LK2 基线 wasm、无同级 `games/`/`typora`），缺失按既有约定 fail-closed 或显式 `skip` 并在交卷说明（`AGENTS.md` §6.2），**不得新增 skip 洗绿、不得放宽断言/阈值**；③ 参数校验须前置于重依赖加载（先判 `mode` 再加载 codec），缺依赖不得遮蔽参数错误。

## 10. 激进终态策略：架构优先与波次并行工作政策（ADR-032，2026-12-30 用户指令生效）

> 本节是 2026-12-30 用户指令（「先更新文档，然后按调整后的激进终态策略全速推进：每波最多 32 个并行 worker，每波 commit+push」）的流程单一事实源，对应 `DECISIONS.md` **ADR-032**。本节在**终态迁移期**取代与本政策冲突的早期流程条款（§4 合并准入的「全测试必绿」、§8 的「全量测试 0 fail 才开 PR」、§9.8.1 的「6–8 并行维持目标」、`AGENTS.md` §2A/§6 的「每交付必跑全量 npm test」）；硬边界 H1–H8、诚实口径红线与数值硬门本身不放宽，只是在**终态收敛完成后的稳定化阶段（stabilization）**统一恢复执行。`docs/09` §0.1h/§0.1i 维护剩余过渡形态路线图与延后测试/已知回归 backlog。

### 10.1 架构优先（architecture-first）总则

1. **目标序**：当前唯一优先是尽快收敛到 ADR-030 终态架构（重 Rust 轻 JS、单一持久核心 `audit_core.wasm`、UST1 单边表流、StyleRecord rev1 全链、FAF1 v2 单一权威、CoreArena 共享输入、删除全部过渡双轨/兼容路径）。一切任务排期、评审取舍与默认切换以终态架构收敛速度为第一判据。
2. **迁移期允许回归（regressions allowed）**：终态迁移（默认路径切换、删除旧双轨/旧格式/旧适配器、改造输入 staging、统一边表）**允许现有测试按设计转红或临时退化**。由迁移引起的红测、行为差异与未更新断言不必当场修绿：在交付报告与 backlog（`docs/09` §0.1i）如实登记，稳定化阶段统一修复；不得把已知回归隐瞒成「通过」。
3. **逐任务测试延后到稳定化阶段（per-task tests deferred to stabilization）**：迁移期 worker 只需保证**构建成功**（可编译/可打包）与**架构、数据完整性、内存安全、ABI 契约正确**；逐任务定向测试/全量 `npm test` 不强制在每单执行。文档/白名单类任务仍跑 `node --test test/smoke.test.mjs` 与 `git diff --check`。
4. **评测与计时类测试明确延后（2026-12-30 tower 补充口径）**：**wall-clock / 性能 / 计时阈值类测试失败（如 `m566-r2` timer ceilings、microbenchmark 阈值齿、墙钟漂移类断言）在终态迁移期间不修、不重跑**；性能优化与计时门禁（含 M1/M2 干净窗、ABI 计时、bench 阈值）整体延后到终态完成后的稳定化阶段。worker 直接忽略此类红测，只保持 build / ABI / memory-safety / contract correctness。
5. **评审阻塞面收窄**：终态迁移期间的评审**只阻塞四类问题**：① 架构偏离（新增 JS 重复计算、保留/引入终态已判死刑的双轨或兼容开关、偏离 ADR-030/ADR-028 终态）；② 数据完整性（错误编码、静默截断/丢数据、非法输入 fail-open）；③ 内存安全（越界、悬垂/过期指针、`memory.grow` 后旧视图、`Vec::from_raw_parts` 接管共享指针、`static mut`）；④ ABI 契约（112 导出/0 imports/能力掩码 `0x7e` 漂移、`.wasm.br` 往返破坏、协议线格式破坏、跨语言 codec 不兼容）。代码风格、覆盖面不足、测试缺失、性能/计时红测、文档措辞**不作为阻塞项**（可作 P2 附注）。

### 10.2 波次制并行与提交推送

1. **波次并行上限 32**：由主管/Tower 按波次批量派发，**每波最多 32 个并行 worker**（取代 §9.8.1 的 6–8 维持目标）；波次内冲突文件域仍按既有规则串行化或拆分 scope。
2. **每波收尾 commit+push**：每个波次收尾由 Tower/Chief 统一 **commit 并 push 到 `Fzcpp/audit`**（不再等待逐单独立 PR 评审/合并；`main` 或其波次集成分支按主管指令推进）。worker 自身仍只在各自 worktree 内按 scope 提交、不直接 push（`AGENTS.md` §7），推送由波次收尾统一执行。
3. **波次登记**：每波收尾在 `docs/09` / `docs/11` 追加当波合入/在途二分台账与本波延后测试/已知回归登记；未完成项与在途分支尖如实登记、不预写。

### 10.3 迁移期与稳定化阶段的边界

| 项 | 终态迁移期（现行，ADR-032） | 稳定化阶段（终态完成后，另行宣布） |
|---|---|---|
| 任务目标 | 架构收敛速度优先；默认切换、删旧双轨/旧格式/旧适配器 | 全面恢复质量门与性能验收 |
| 回归 | 允许；如实登记到 `docs/09` §0.1i backlog | 全部清零，逐项回归 |
| 测试 | 构建 + ABI/内存安全/契约正确；逐任务测试延后 | 恢复每单定向测试 + 全量 `npm test` 0 fail |
| 性能/计时测试 | **不修、不重跑、不阻塞**（timer ceilings、microbench 等） | 恢复全部计时门禁与 M1/M2 正式 `windowValid=true` 硬门 |
| 评审阻塞项 | 仅架构 / 数据完整性 / 内存安全 / ABI 契约 | 恢复完整评审牙口（§9.1–§9.8 全部条目） |
| 硬门数值 | 不修改、不放宽（`00` §3/§4） | 同左，恢复执行与验收 |

### 10.4 模型策略（2026-12-30 用户指令）

- **默认 worker 模型**：**UnseeFast DeepSeek V4.1 Flash 1214**（默认）。
- **视觉类任务模型**：**Unsee K3.2 Flash**（截图/像素/视觉核对类任务）。

### 10.5 诚实口径不变的例外

本政策只延后执行与阻塞，不改变证据分层与诚实红线：迁移期产生的任何临时回归/跳过/未跑测试必须在交卷与 backlog 中如实标注（【代码实证】/【估算/推断】/【未证实待验】），禁止把未跑的门、延后的计时或临时红测写成通过；已入库 `reports/` 数字不得手改。
