# tools/pr-gate — PR 流程门禁脚本（第一阶段）

仓库侧 PR 流程第一阶段落地：只放仓库文件（模板、CODEOWNERS、workflow、两个纯 Node 门脚本及其单测），不改任何产品运行时代码。Tower 继续负责内部调度（规划/派工/评审/门禁），GitHub PR 是唯一可见交付界面。

## 路径映射（同步后最终路径）

外层 tower 仓路径 `audit/.github/workflows/pr-gate.yml` 同步到内层公开仓 `Fzcpp/audit` 后即仓库根 `.github/workflows/pr-gate.yml`，脚本引用写作仓库根相对 `node tools/pr-gate/scope-check.mjs`、`node tools/pr-gate/directed-tests.mjs`，与内层仓根（即 `audit/` 内容）一致。

双调用形态兼容：外层 tower 仓调用时文件清单可能带 `audit/` 前缀（如 `audit/src/ir/bytes.mjs`），内层仓调用时为根相对（`src/ir/bytes.mjs`）。`scope-check.mjs` 与 `directed-tests.mjs` 在比对/映射前统一用 `stripAuditPrefix` 去掉开头的 `audit/` 前缀，两种写法得到同一仓库根相对路径。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `.github/pull_request_template.md` | PR 必填项：mission 编号、scope 路径、基线 commit、定向测试命令与真实退出码、硬门未改声明、证据分层标签【代码实证】【估算/推断】【未证实待验】 |
| `.github/CODEOWNERS` | 按 `src/`、`tools/`、`test/`、`crates/`、`kernel/`、`.github/` 分工占位，owner 用 `@Fzcpp` |
| `.github/workflows/pr-gate.yml` | 触发 `pull_request` 到 `main` 与 `release/**`（GitLab Flow release-branch 模型）；`scope-guard` 与 `directed-tests` 两个 job；路径过滤避免无关 PR 全量空跑 |
| `tools/pr-gate/scope-check.mjs` | 纯 Node scope-guard：比对 PR diff 文件清单与 PR 正文 Scope 段（或 `--scope` 入参），超出声明 scope 或混入污染类文件直接失败（退出码 1） |
| `tools/pr-gate/directed-tests.mjs` | 纯 Node 定向测试：按改动路径映射到对应 `test/` 子目录单进程执行，透传子进程真实退出码；无映射时跑 `test/smoke.test.mjs` 兜底 |
| `test/pr-gate/*.test.mjs` | 上述两个脚本的单测（超 scope、映射缺失、正常三类用例）；`node --test` 自动发现，不改 `package.json` |

## 用法

本地复现 CI 行为（只跑本模块定向测试，30 并行满载时单进程串行，重定向日志后查真实退出码、不要用管道 `tail` 覆盖退出码）：

```bash
cd audit
# scope-guard：文件清单一行一个路径（仓库根相对或 audit/ 前缀两种写法均可），正文走 PR 模板那段 Scope
printf '%s\n' "tools/pr-gate/README.md" > pr-files.txt
node tools/pr-gate/scope-check.mjs --files-file pr-files.txt --scope 'tools/pr-gate/**'
echo "exit=$?"

# directed-tests：按清单映射 test 子目录（如 tools/pr-gate/** -> test/pr-gate/**）
node tools/pr-gate/directed-tests.mjs --files-file pr-files.txt
echo "exit=$?"
```

CI 中 `scope-guard` job 的取数优先级：`gh api repos/<owner>/<repo>/pulls/<n>/files` 文件清单 > `git diff base...head` 兜底；PR 正文经 `PR_BODY` 环境变量传入，脚本从中解析 `## Scope` 段的反引号路径逐项与 diff 文件清单比对。`directed-tests` job 复用同一清单文件。

污染类清单（任何 scope 声明都不放行，命中即失败）：`**/out/**`、`**/verify-output/**`、`**/.cache/**`、`**/node_modules/**`、`**/target/**`、`**/.tower/**`、`*.log`。文件清单为空或声明缺失同样判定失败（视为取数失败而非假绿）。

映射缺失兜底：改动路径在 `test/` 找不到同名子目录或子目录无 `*.test.mjs` 时，该路径记入 `unmapped` 上报；全部路径都无映射时定向测试改跑仓库 `test/smoke.test.mjs`，并在日志打出 `fallback=true` 与 `unmapped` 清单，不静默跳过。定向测试集为空（无映射且无 smoke）直接失败。

## 分支与队列约定（GitLab Flow release-branch 模型，GitHub 实现）

- `main` = 唯一长期开发/集成主干：只接受经评审 PR 合入，禁止直接 push；始终保持可构建、全量测试绿。
- 短命分支从 `main` 切出：`feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>`，以 PR 形式合入 `main`，合并后自动删除。
- 不设 `dev`/`develop` 等长期集成分支（曾短暂创建的远端 `dev` 已删除，API 404）；需要版本发布时从 `main` 切受保护的 `release/vX.Y`，只接受 cherry-pick 自 `main` 的 backport PR，并打 `vX.Y.Z` tag。
- **Upstream first**：bugfix/hotfix 先合入 `main`，再 `git cherry-pick -x <sha>` 到 `release/vX.Y`；禁止把 release 分支反向合回 `main`。
- 串行合并队列：同一时刻只合入一个 PR（过渡期由 Tower 串行执行；GitHub 合并队列 REST API 在本仓库计划下返回 404）；入队后基线推进导致冲突或 CI 变红则回 `ci-failing`/`changes-requested`，修复后重新入队。
- Tower 继续做内部调度（mission、派工、评审、门禁结论回写 PR），GitHub PR 做唯一可见交付界面；`pr-gate.yml` 的两个 job 是仓库侧硬门，不替代 Tower 评审结论。完整规范见根仓 `docs/12-WORKFLOW-PR-FLOW.md`。

## 标签语义与 Tower 状态映射（第一阶段）

PR 标签是第一阶段的可见状态机，含义与 Tower 内部状态一一对应，评审人改标签即推进状态：

| PR 标签 | 含义 | 对应 Tower 状态 | 推进条件 |
| --- | --- | --- | --- |
| `coding` | 作者编码中（可为 draft PR） | `coding` | 开 PR 即可挂；本门两 job 可红，不挡继续迭代 |
| `review-needed` | 待评审，CI 须两 job 全绿（真实退出码 0） | `review-needed` | scope-guard PASS 且 directed-tests 退出码 0 后挂 |
| `changes-requested` | 评审有阻断意见，作者须修改后重新送审 | `changes-requested` | 评审结论（代码/口径/证据层级问题）登记后挂；回 `coding` 迭代，改完重新置 `review-needed` |
| `ci-failing` | 门红（超 scope / 定向测试失败 / 污染类文件），优先级高于评审 | `ci-failing` | 任一 job 非零退出即挂；修复并重跑全绿后摘除 |
| `blocked` | 外部依赖或 scope 外阻断（等他方合入、上游结论） | `blocked` | 须在 PR 正文写明阻断原因与解除条件；解除后回 `coding` |
| `ready-to-merge` | 可入串行合并队列 | `ready-to-merge` | 评审结论 clean 且本门双 job 全绿、无 `blocked` 项、无未决 changes-requested |

## 合并队列准入条件（第一阶段方案）

入队（挂 `ready-to-merge`）必须同时满足：

1. `scope-guard` job PASS：全部改动文件落在 PR 正文 Scope 声明内，无污染类文件混入。
2. `directed-tests` job 真实退出码 0（单进程 `--test-concurrency=1`，输出含真实 pass/fail 数）。
3. PR 正文必填项齐全（mission 编号、基线 commit、定向测试命令与真实退出码、硬门未改声明、证据分层标签），且基线 commit 可定位。
4. 评审结论 `review-clean`：第一阶段以标签门为准——评审人确认无阻断意见后PR 须带有 `review-clean` 结论（Tower 评审通过回写到 PR 标签语义即 `ready-to-merge` 的评审分量）。原生 GitHub Approve 双人评审待引入独立 bot 账号后升级：届时把「评审 clean 标签」替换为「至少 1 名非作者 Approve + CODEOWNERS 覆盖路径评审」，分支保护开启 required reviews。本阶段不伪造 Approve、不自批（作者==owner 的单人仓现状下，双人评审无法真实成立，故以标签门替代并明示升级条件）【未证实待验：独立 bot 账号接入后的分支保护配置需在内层仓实测】。
5. 串行：合入 `main`（或 `release/vX.Y` backport PR）的合并队列同一时刻只放行一个 PR；入队后若基线分支推进导致冲突或 CI 变红，自动摘除 `ready-to-merge` 回 `ci-failing`/`changes-requested`，重新全绿后再入队。

未放宽任何硬门阈值（`windowValid`、像素容差、退出码门一律沿用既有口径），未手改任何已落盘报告 JSON；本目录脚本不打印任何 token，不读取仓库外绝对路径。
