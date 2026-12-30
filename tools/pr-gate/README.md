# tools/pr-gate — PR 流程门禁脚本（第一阶段 + 第二阶段桥接）

仓库侧 PR 流程第一、第二阶段落地：只放仓库文件（模板、CODEOWNERS、workflow、纯 Node 门脚本与桥接脚本及其单测），不改任何产品运行时代码。Tower 继续负责内部调度（规划/派工/评审/门禁），GitHub PR 是唯一可见交付界面；第二阶段 `pr-bridge.mjs` 负责把 Tower 状态自动化同步到 PR（开/更新 PR、评审评论镜像、状态标签切换），默认 dry-run。

## 路径映射（同步后最终路径）

外层 tower 仓路径 `audit/.github/workflows/pr-gate.yml` 同步到内层公开仓 `Fzcpp/audit` 后即仓库根 `.github/workflows/pr-gate.yml`，脚本引用写作仓库根相对 `node tools/pr-gate/scope-check.mjs`、`node tools/pr-gate/directed-tests.mjs`，与内层仓根（即 `audit/` 内容）一致。

双调用形态兼容：外层 tower 仓调用时文件清单可能带 `audit/` 前缀（如 `audit/src/air-runtime/runtime.mjs`），内层仓调用时为根相对（`src/air-runtime/runtime.mjs`）。`scope-check.mjs` 与 `directed-tests.mjs` 在比对/映射前统一用 `stripAuditPrefix` 去掉开头的 `audit/` 前缀，两种写法得到同一仓库根相对路径。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `.github/pull_request_template.md` | PR 必填项：mission 编号、scope 路径、基线 commit、定向测试命令与真实退出码、硬门未改声明、证据分层标签【代码实证】【估算/推断】【未证实待验】 |
| `.github/CODEOWNERS` | 按 `src/`、`tools/`、`test/`、`crates/`、`.github/` 分工占位，owner 用 `@Fzcpp`（已删除的顶层 `kernel/` 目录不再单列，见下方 M150 注） |
| `.github/workflows/pr-gate.yml` | 触发 `pull_request` 到 `main` 与 `release/**`（GitLab Flow release-branch 模型）；`scope-guard`、`directed-tests` 与 `kernel-gate` 三个 job（`kernel-gate` needs `directed-tests`，与前两 job 同一 `paths` 触发面、每个 PR 都跑）；路径过滤含 `src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`docs/**`、`reports/**`、`README.md`、`AGENTS.md`（含 docs-only 与 reports-only PR 也跑三 job，`docs/**`/`reports/**` 无测试映射时走 `unmapped→smoke` 兜底，确保必需检查出现且全绿才能合入；此仅扩大触发面，不放宽判定） |
| `tools/pr-gate/scope-check.mjs` | 纯 Node scope-guard：比对 PR diff 文件清单与 PR 正文 Scope 段（或 `--scope` 入参），超出声明 scope 或混入污染类文件直接失败（退出码 1） |
| `tools/pr-gate/directed-tests.mjs` | 纯 Node 定向测试：按改动路径映射到对应 `test/` 子目录单进程执行，透传子进程真实退出码；跨模块消费方/契约测试走 `PATH_TEST_MAP` 精确补充（M282，与默认同名目录映射取并集，死路径 fail-closed）；`crates/<crate>/**` 走显式 `CRATE_TEST_MAP`（test 目录 + 该 crate 的 `cargo test` 命令，未登记 crate 直接抛错/非零退出，不静默兜底）；无映射路径跑 `test/smoke.test.mjs` 兜底；`--cargo` 可先执行改动 crate 的 `cargo test` 再跑 Node 测试 |
| `test/pr-gate/*.test.mjs` | 上述两个脚本的单测（超 scope、映射缺失、正常三类用例）；`node --test` 自动发现，不改 `package.json` |
| `tools/pr-gate/pr-bridge.mjs` | 第二阶段自动化桥：worker 完工后推送短命分支并开/更新 PR 到 `main`、评审结论镜像为 PR 评论并打 `review-clean`/`changes-requested` 标签、六种状态标签映射同步；默认 dry-run 只打印调用计划 |
| `test/pr-gate/pr-bridge.test.mjs` | 桥接单测：注入式 mock fetch 覆盖创建/更新 PR、评论镜像、标签切换、dry-run 零请求、token 缺失拒绝、重复调用幂等、HTTP 错误诚实报错；无真实网络 |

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

# 可选：先对清单中改动的 crate 执行 CRATE_TEST_MAP 建模的 cargo test，再跑 Node 定向测试（需本机 Rust 工具链）
node tools/pr-gate/directed-tests.mjs --files-file pr-files.txt --cargo
echo "exit=$?"
```

CI 中 `scope-guard` job 的取数优先级：`gh api repos/<owner>/<repo>/pulls/<n>/files` 文件清单 > `git diff base...head` 兜底；PR 正文经 `PR_BODY` 环境变量传入，脚本从中解析 `## Scope` 段的反引号路径逐项与 diff 文件清单比对。`directed-tests` job 复用同一清单文件。

污染类清单（任何 scope 声明都不放行，命中即失败）：`**/out/**`、`**/verify-output/**`、`**/.cache/**`、`**/node_modules/**`、`**/target/**`、`**/.tower/**`、`*.log`。文件清单为空或声明缺失同样判定失败（视为取数失败而非假绿）。

映射缺失兜底：改动路径在 `test/` 找不到同名子目录或子目录无 `*.test.mjs` 时，该路径记入 `unmapped` 上报；全部路径都无映射时定向测试改跑仓库 `test/smoke.test.mjs`，并在日志打出 `fallback=true` 与 `unmapped` 清单，不静默跳过。定向测试集为空（无映射且无 smoke）直接失败。**例外（M217）**：`crates/<crate>/**` 若 `<crate>` 未在 `CRATE_TEST_MAP` 登记，`resolveDirectedTests`/`resolveCargoTests` 直接抛错（CLI 打印 `FAIL` 并退出码 1），不走 smoke 兜底，防止新增 crate 的改动静默假绿。**跨模块补充（M282）**：默认同名目录映射覆盖不到跨目录消费方/契约测试时，`PATH_TEST_MAP` 按精确源文件路径或目录前缀（`.../**`）追加 test/ 下的目录或具体 `*.test.mjs` 文件（与默认映射取并集）；命中的配置目标缺失时 `resolveDirectedTests` 直接抛错（死路径 fail-closed，不静默跳过测试）。

内核 / crate 路径映射（M1418 补 Rust 改动曾只跑 smoke 的缺口；M150 按现行 crate/测试目录逐项复核；M217 枚举 `crates/` 全部 11 个 crate 改为显式 `CRATE_TEST_MAP` 登记，逐项附该 crate 的 `cargo test` 命令建模）：

> 退役注记（M150 复核）：顶层 `kernel/` 目录（含旧 JS 绑定 `kernel/session.mjs`）与 `src/font-shaper-rs/` 均已物理删除，不再出现在 workflow `paths` 触发过滤与下表映射中；改动若落在已删除的 `kernel/**` 路径上只会走 `unmapped→smoke` 兜底并上报（见 `test/pr-gate/directed-tests.test.mjs` 的退役用例），现行纯 Node v2 ABI 测试集为 `test/kernel/**`，字体绑定测试为 `test/air-font/**`。

| 改动路径 | 定向测试集 | 建模的 cargo test 命令（`--cargo` 执行） |
| --- | --- | --- |
| `crates/audit-layout-kernel/**` | `test/kernel/**` + `test/air-layout/**`（真实布局/会话测试；不跑 `test/air-runtime`——其体量约翻倍，Rust 内核几何由 air-layout + kernel 覆盖） | `cargo test --locked --manifest-path crates/audit-layout-kernel/Cargo.toml` |
| `crates/audit-font-shaper/**` | `test/air-font/**`（canonical air-font 绑定测试；旧 `test/font-shaper-rs/**` 与 `src/font-shaper-rs/` 已删除） | `cargo test --locked --manifest-path crates/audit-font-shaper/Cargo.toml` |
| `crates/audit-font-metrics/**` | `test/air-font/**` | `cargo test --offline --locked --manifest-path crates/audit-font-metrics/Cargo.toml` |
| `crates/audit-style-kernel/**` | `test/air-style-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-style-kernel/Cargo.toml` |
| `crates/audit-render-plan-kernel/**` | `test/air-render-plan-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml` |
| `crates/audit-core/**`（含 `dist-v2/**`、`dist-v3/**`、`scripts/**`） | `test/air-kernel-core/**` + `test/air-core-gate/**` + `test/air-style-kernel/**` + `test/air-render-plan-kernel/**`（统一核心聚合 layout/style/render/font 命名空间，自身门之外连带 style/render 两域；`dist-v2/**` 覆盖 `core-v2-dist-pin.test.mjs` 与 `core-abi-v2-artifact.test.mjs`，`dist-v3/**` 与 `scripts/**` 覆盖 `core-v3-dist-pin.test.mjs`、`core-abi-v3-artifact.test.mjs` 与 `abi-v2-tooling.test.mjs`） | `cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml` |
| `crates/audit-svg-kernel/**` | `test/air-svg-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-svg-kernel/Cargo.toml` |
| `crates/audit-hit-kernel/**` | `test/air-hit-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-hit-kernel/Cargo.toml` |
| `crates/audit-anim-kernel/**` | `test/air-anim-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-anim-kernel/Cargo.toml` |
| `crates/audit-ust1/**` | `test/air-ust1/**` | `cargo test --offline --locked --manifest-path crates/audit-ust1/Cargo.toml` |
| `crates/audit-arena/**` | `test/air-font/**` + `test/air-kernel-core/**` + `test/air-layout/**` + `test/air-render-plan-kernel/**` + `test/air-style-kernel/**` + `test/kernel/**`（无独立 `test/air-arena`：覆盖全部 staging 消费方与 core Arena 参考模型测试） | `cargo test --offline --locked --manifest-path crates/audit-arena/Cargo.toml` |
| `crates/<未登记 crate>/**` | 无映射且**失败**：`resolveDirectedTests`/`resolveCargoTests` 抛错，CLI 非零退出（不回落 smoke） | —（须先在 `CRATE_TEST_MAP` 登记） |
| `tools/<name>/**`（含 `tools/pr-gate`、`tools/air-gate`、`tools/air-sample-runner`） | 同名 `test/<name>/**`（`tools/air-sample-runner` 的测试全程使用 fake CDP/fake Chrome 子进程，不启动真实 Chrome，故可在无 Chrome 的 GitHub Ubuntu CI 安全运行；`test/air-gate` 同理为纯 Node/vm 模拟）；`tools/wx-build/**` 与 `tools/mountir/**` 无同名测试目录，分别由 `PATH_TEST_MAP` 映射到 `test/platform-wx/**` 与 formal-gate 消费测试（见下表） | — |

### 跨模块补充映射 `PATH_TEST_MAP`（M282，与默认映射取并集）

M282 审计 `CRATE_TEST_MAP`（11 个 crate 与 `crates/` 目录逐项一致、Cargo.toml/test 目录无死路径）与默认目录映射后，补齐默认同名目录覆盖不到的跨目录消费方/契约测试（全部 key 与目标由 `test/pr-gate/directed-tests.test.mjs` 逐项验证真实存在，死路径在 resolve 时直接抛错）：

| 改动路径 | 额外定向测试目标（test/ 下相对） | 说明 |
| --- | --- | --- |
| `src/air-kernel-core/handoff-segments.mjs` | `air-kernel-bridge/handoff-segments.test.mjs`、`air-layout/handoff-segments.test.mjs` | 默认跑 `test/air-kernel-core/**`；追加直接 import 该注册表客户端的 bridge/layout handoff 测试 |
| `src/air-runtime/render-plan-core.mjs` | `air-assembly/m266-render-plan-mode.test.mjs` | 默认跑 `test/air-runtime/**`（含 `render-plan-core.test.mjs` / `render-plan-core-runtime.test.mjs`）；追加 assembly `renderPlanMode` 消费方 |
| `src/air-runtime/anim-kernel-adapter.mjs` | `air-anim-kernel/adapter.test.mjs` | 默认跑 `test/air-runtime/**`；追加 anim kernel 生产适配器测试 |
| `src/air-input/hit-core-adapter.mjs` | `air-hit-kernel/production-adapter-parity.test.mjs` | 统一核心 hit 命名空间生产适配器测试 |
| `src/air-svg/svg-core-adapter.mjs` | `air-svg-kernel/adapter.test.mjs` | 统一核心 svg 命名空间生产适配器测试 |
| `src/air-style/style-core-adapter.mjs` | `air-style-kernel/input-staging.test.mjs` | 样式内核 input staging 消费测试 |
| `src/air-style/kernel-common.mjs`、`src/air-style/kernel-resolver.mjs` | `air-assembly/m260-style-kernel-mode.test.mjs` | 默认跑 `test/air-style/**`（含 `kernel-*.test.mjs`）；追加 assembly styleKernelMode 消费方 |
| `src/air-style/kernel-tree-encode.mjs` | `air-runtime/render-plan-core.test.mjs` | `render-plan-core` 直接 import `encodeTreeV2` |
| `src/platform/wx/**` | `platform-wx`（目录） | 默认仍跑 `test/platform/**`；追加 wx 宿主 34 个 platform-wx 测试（此前仅 2 个 platform 测试） |
| `tools/wx-build/**` | `platform-wx`（目录） | 无 `test/wx-build` 目录，此前落 smoke 兜底；补齐 34 个 platform-wx 测试 |
| `tools/mountir/**` | `m1-gate/m373-formal-window-drivers.test.mjs`、`m1-gate/m470-boot-prewarm-bundle.test.mjs`、`m2/m361-remote-worker-pageerror.test.mjs` | 无 `test/mountir` 目录，此前落 smoke 兜底；补齐直接 import 的 formal-gate 消费测试 |

M282 复核的新测试归属（已由现有 `CRATE_TEST_MAP` 目录映射覆盖，测试单测已显式断言）：`crates/audit-core` 的 `dist-v3/**` 与 `scripts/**` → `test/air-core-gate/core-v3-dist-pin.test.mjs` + `test/air-kernel-core/core-abi-v3-artifact.test.mjs` + `test/air-core-gate/abi-v2-tooling.test.mjs`；`crates/audit-style-kernel/dist-v3/**` → `test/air-style-kernel/abi-v3-handoff.test.mjs`；`crates/audit-layout-kernel/**` → `test/kernel/abi-v3-handoff-{consumer,producer}.test.mjs` + `test/air-layout/handoff-segments.test.mjs`；`crates/audit-render-plan-kernel/**` → `test/air-render-plan-kernel/pseudo.test.mjs`；`src/air-style/kernel-*.mjs` → `test/air-style/kernel-*.test.mjs`；`test/air-runtime/source-scan.test.mjs` 随 `src/air-runtime/**` 默认映射运行。未知 crate 仍 fail-closed（不新增兜底）。

`kernel-gate` job（与 `scope-guard`、`directed-tests` 同由 workflow `paths` 触发面覆盖、每个 PR 都跑，`needs: directed-tests`，`timeout-minutes: 15`）：用 `rustup run stable cargo` 显式指定 stable 工具链（避免 runner 默认工具链不一致），依次跑 `cargo test --manifest-path crates/audit-layout-kernel/Cargo.toml --locked`、`cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml`、统一核心 `build-wasm.mjs --deterministic` 双构建确定性比对（同路径双 target 逐字节一致，不与 committed dist 比字节哈希）+ `verify-wasm.mjs` 全量校验（112 导出面 / abi=1 / caps=0x7e）、`check-core.mjs --probe-abi` 对 committed dist 的 fail-closed 全量门（默认 112 导出期望，exit 0 才算过；M150 已移除 158 B bootstrap 时代的「期望失败 + `--expect-file` 5 导出」双轨），并用内联 Node 脚本对**新构建** `crates/audit-layout-kernel/target/wasm32-unknown-unknown/release/audit_layout_kernel.wasm` 与**已提交** `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` 各做导出冒烟：断言 `memory`/`air_layout_abi_version`/`air_layout_session_new`/`air_layout_session_free`/`air_layout_set_tree`/`air_layout_relayout`/`air_layout_output_stride`/`air_layout_output_count` 导出存在且无旧 `audit_*` 导出，`air_layout_abi_version() === 2`、`air_layout_output_stride() > 0`、`air_layout_session_new() !== 0`。两个 wasm 只做实例化与导出冒烟，不比字节哈希（相同源码在不同构建路径下产物 md5 不同）【代码实证，M1406】。

## 分支与队列约定（GitLab Flow release-branch 模型，GitHub 实现）

- `main` = 唯一长期开发/集成主干：只接受经评审 PR 合入，禁止直接 push；始终保持可构建、全量测试绿。
- 短命分支从 `main` 切出：`feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>`，以 PR 形式合入 `main`，合并后自动删除。
- 不设 `dev`/`develop` 等长期集成分支（曾短暂创建的远端 `dev` 已删除，API 404）；需要版本发布时从 `main` 切受保护的 `release/vX.Y`，只接受 cherry-pick 自 `main` 的 backport PR，并打 `vX.Y.Z` tag。
- **Upstream first**：bugfix/hotfix 先合入 `main`，再 `git cherry-pick -x <sha>` 到 `release/vX.Y`；禁止把 release 分支反向合回 `main`。
- 串行合并队列：同一时刻只合入一个 PR（过渡期由 Tower 串行执行；GitHub 合并队列 REST API 在本仓库计划下返回 404）；入队后基线推进导致冲突或 CI 变红则回 `ci-failing`/`changes-requested`，修复后重新入队。
- Tower 继续做内部调度（mission、派工、评审、门禁结论回写 PR），GitHub PR 做唯一可见交付界面；`pr-gate.yml` 的三个 job（`scope-guard`、`directed-tests`、`kernel-gate`）是仓库侧硬门，不替代 Tower 评审结论。完整规范见根仓 `docs/12-WORKFLOW-PR-FLOW.md`。

## 标签语义与 Tower 状态映射（第一阶段）

PR 标签是第一阶段的可见状态机，含义与 Tower 内部状态一一对应，评审人改标签即推进状态：

| PR 标签 | 含义 | 对应 Tower 状态 | 推进条件 |
| --- | --- | --- | --- |
| `coding` | 作者编码中（可为 draft PR） | `coding` | 开 PR 即可挂；本门三 job 可红，不挡继续迭代 |
| `review-needed` | 待评审，CI 须三 job 全绿（真实退出码 0） | `review-needed` | scope-guard PASS 且 directed-tests、kernel-gate 退出码 0 后挂 |
| `changes-requested` | 评审有阻断意见，作者须修改后重新送审 | `changes-requested` | 评审结论（代码/口径/证据层级问题）登记后挂；回 `coding` 迭代，改完重新置 `review-needed` |
| `ci-failing` | 门红（超 scope / 定向测试失败 / 污染类文件），优先级高于评审 | `ci-failing` | 任一 job 非零退出即挂；修复并重跑全绿后摘除 |
| `blocked` | 外部依赖或 scope 外阻断（等他方合入、上游结论） | `blocked` | 须在 PR 正文写明阻断原因与解除条件；解除后回 `coding` |
| `ready-to-merge` | 可入串行合并队列 | `ready-to-merge` | 评审结论 clean 且本门三 job 全绿、无 `blocked` 项、无未决 changes-requested |

## 合并队列准入条件（第一阶段方案）

入队（挂 `ready-to-merge`）必须同时满足：

1. `scope-guard` job PASS：全部改动文件落在 PR 正文 Scope 声明内，无污染类文件混入。
2. `directed-tests` job 真实退出码 0（单进程 `--test-concurrency=1`，输出含真实 pass/fail 数）。
2b. `kernel-gate` job PASS：`cargo test --locked` 与 wasm32 release 构建成功，新构建与已提交 dist 两个 wasm 的导出冒烟均通过（不比字节哈希）。
3. PR 正文必填项齐全（mission 编号、基线 commit、定向测试命令与真实退出码、硬门未改声明、证据分层标签），且基线 commit 可定位。
4. 评审结论 `review-clean`：第一阶段以标签门为准——评审人确认无阻断意见后PR 须带有 `review-clean` 结论（Tower 评审通过回写到 PR 标签语义即 `ready-to-merge` 的评审分量）。原生 GitHub Approve 双人评审待引入独立 bot 账号后升级：届时把「评审 clean 标签」替换为「至少 1 名非作者 Approve + CODEOWNERS 覆盖路径评审」，分支保护开启 required reviews。本阶段不伪造 Approve、不自批（作者==owner 的单人仓现状下，双人评审无法真实成立，故以标签门替代并明示升级条件）【未证实待验：独立 bot 账号接入后的分支保护配置需在内层仓实测】。
5. 串行：合入 `main`（或 `release/vX.Y` backport PR）的合并队列同一时刻只放行一个 PR；入队后若基线分支推进导致冲突或 CI 变红，自动摘除 `ready-to-merge` 回 `ci-failing`/`changes-requested`，重新全绿后再入队。

未放宽任何硬门阈值（`windowValid`、像素容差、退出码门一律沿用既有口径），未手改任何已落盘报告 JSON；本目录脚本不打印任何 token，不读取仓库外绝对路径。

## 第二阶段：Tower 到 GitHub PR 自动化桥（pr-bridge.mjs）

`tools/pr-gate/pr-bridge.mjs` 把上表 Tower 状态自动化同步到 GitHub PR：推送短命分支（可选 `--push`）、按 `head`+`base` 幂等开/更新 PR（先 lookup，已有则 PATCH；创建遇 422 already exists 回查收敛）、评审结论镜像为 PR 评论（带 `<!-- tower-pr-bridge mission=... head=... review=... -->` marker 去重）、状态标签差集同步（只增删桥接管理的 7 个标签，外部标签如 `enhancement` 永不删）。

默认 **dry-run**：不加 `--apply` 只打印将执行的 GitHub API 调用计划（`lookup-pr`→`create-or-update-pr`→`list-comments`→`add-comment`→`list-labels`→`sync-labels`），零网络请求、不需要 token。显式 `--apply` 才真实调用（`fetch` + 环境变量 token）。

### Tower 状态到 PR 标签与合并队列准入映射（第二阶段）

| Tower 状态（`--state`） | PR 标签（脚本写入） | + `--review` 叠加 | 合并队列准入 |
| --- | --- | --- | --- |
| `coding` | `coding` | — | 否，继续迭代 |
| `review-needed` | `review-needed` | `review=clean` 时加 `review-clean` | 否，等评审结论 |
| `changes-requested` | `changes-requested` | `review=changes-requested` 时同名叠加（去重为一） | 否，作者改完重送审 |
| `ci-failing` | `ci-failing` | — | 否，修门后重跑全绿再摘除 |
| `blocked` | `blocked` | — | 否，正文写明阻断与解除条件 |
| `ready-to-merge` | `ready-to-merge` | `review=clean` 时加 `review-clean`（**必填**，缺失直接拒绝） | 是：须同时满足下方五条 |

合并队列准入 = 第一阶段五条（scope-guard PASS、directed-tests 退出码 0、正文必填齐全、`review-clean` 标签门、串行晋升）不变（`kernel-gate` 为并行新增的第六个仓库侧准入分量，见上「合并队列准入条件」2b 条，标签门规则本身不变）；桥接脚本在代码层强制最后一条的标签分量：`--state ready-to-merge` 而 `--review` 非 `clean` 时直接报错 `review-required-for-ready`，不放宽准入。

### review-clean 标签门（第一阶段方案）与独立 bot 双人评审升级路径

- 第一阶段（现行）：以标签门替代原生双人评审。独立评审结论 clean 后，桥接以 `--review clean` 镜像为 PR 评论（含 marker）并打 `review-clean` 标签；`ready-to-merge` 必须与之成对出现。不伪造 Approve、不自批（单人仓作者==owner 时双人评审无法真实成立）。
- 评论去重与幂等：同 mission/head/review 的镜像评论只发一次；重复执行同一状态第二遍零写调用（PR 不重建、评论不重发、标签已一致）。
- 升级路径（后续独立 bot 账号就绪后）：在内层仓 `Fzcpp/audit` 开启分支保护（`main` 与 `release/vX.Y` 禁止直推、required reviews ≥1 名非作者 Approve + CODEOWNERS 覆盖路径评审），届时把「`review-clean` 标签」替换为「原生 Approve」作为准入分量，桥接的 `--review clean` 改为只写评论存档不再单独放行；切换前需在内层仓实测分支保护生效【未证实待验】。

### 脚本用法与参数

```bash
cd audit
# 1) 只看计划（默认 dry-run，零网络、不需要 token）
node tools/pr-gate/pr-bridge.mjs --head feat/m198-pr-bridge --state review-needed --review clean --mission M198 --title 'feat(pr-gate): tower github pr bridge'

# 2) 验证登录名（只调 GET /user，只输出 login）
node tools/pr-gate/pr-bridge.mjs --check-auth

# 3) 真实同步（token 只放环境变量，禁止拼进命令行/URL/文件）
node tools/pr-gate/pr-bridge.mjs --apply --push --head feat/m198-pr-bridge --state review-needed --review clean --mission M198 --title '...' --comment 'Tower 评审记录见 mission M198'
echo "exit=$?"
```

owner/repo/base/head 可由命令行 flag（`--owner/--repo/--base/--head`，支持 `--flag=value`）或环境变量 `PR_BRIDGE_OWNER/PR_BRIDGE_REPO/PR_BRIDGE_BASE/PR_BRIDGE_HEAD`（含 `PR_BRIDGE_TITLE/BODY/STATE/REVIEW/COMMENT/MISSION/API_URL/DRAFT/PUSH`）配置，优先级 flag > `PR_BRIDGE_*` > `GITHUB_REPOSITORY`（owner/repo）> 安全默认值 `owner=Fzcpp repo=audit base=main api=https://api.github.com`（GitLab Flow 唯一长期主干；显式 `--base release/vX.Y` 供 backport 发布分支，`--base dev` 只按普通分支透传）。**例外：真实调用开关 `apply` 只认命令行 `--apply`，环境变量 `PR_BRIDGE_APPLY` 不启用真实调用（设了也保持 dry-run，fail-closed，M198 r1 P2-1）**。其余 flag：`--body/--comment`（正文/评论文本，`--body-file/--comment-file` 读文件）、`--draft`、`--api-url`（企业版 API 根，禁止带凭据）、`--dry-run`、`--help`。`head` 不猜测当前分支：缺失或与 `base` 相同、含 `..`/空格/`:`/`~` 等非法字符直接拒绝；未知 flag、位置参数、缺值 flag、`--apply` 与 `--dry-run`/`--check-auth` 冲突、以及 `--check-auth` 与 `--dry-run` 同传（M198 r1 P2-2，脚本不会带着 dry-run 发真实 `GET /user`；写 `--dry-run=false` 则不算冲突）均诚实拒绝。`ready-to-merge` 缺 `--review clean`、lookup 命中多个 open PR、需要创建却缺 `--title`、HTTP/网络错误均以 `BridgeError` 报错（stderr 含错误码与下一步人工操作，退出码 1），不假绿。

凭据纪律：token 只从环境变量 `GITHUB_TOKEN`/`GH_TOKEN` 读取，绝不进入命令行参数（`--token` 直接拒绝）、计划、结果对象或日志；所有错误信息经 `redactSecrets` 脱敏。`--push` 推送时凭据只经子进程临时 extraheader 环境变量注入（`GIT_TERMINAL_PROMPT=0`），argv 只含 `git push origin HEAD:refs/heads/<head>` refspec，不拼 token 进 remote URL、不改 git 配置。验证只输出登录名或布尔值。

### dry-run 示例输出（脱敏）

```text
[pr-gate] pr-bridge mode=dry-run owner=Fzcpp repo=audit base=main head=feat/m198-pr-bridge state=review-needed review=clean
[pr-gate] plan#1 lookup-pr GET /repos/Fzcpp/audit/pulls?state=open&base=main&head=Fzcpp%3Afeat%2Fm198-pr-bridge&per_page=100
[pr-gate] plan#2 create-or-update-pr POST/PATCH /repos/Fzcpp/audit/pulls
[pr-gate]   body={"title":"feat(pr-gate): tower github pr bridge","head":"feat/m198-pr-bridge","base":"main"}
[pr-gate] plan#3 list-comments GET /repos/Fzcpp/audit/issues/{pr}/comments?per_page=100
[pr-gate] plan#4 add-comment POST /repos/Fzcpp/audit/issues/{pr}/comments
[pr-gate] plan#5 list-labels GET /repos/Fzcpp/audit/issues/{pr}/labels?per_page=100
[pr-gate] plan#6 sync-labels POST/DELETE /repos/Fzcpp/audit/issues/{pr}/labels
[pr-gate]   body={"labels":["review-clean","review-needed"]}
[pr-gate] dry-run：未执行任何真实调用；确认计划无误后加 --apply 执行
```

### 回滚方式

桥接脚本无持久状态、不写仓库文件，回滚分两层：

1. 脚本层：删除 `tools/pr-gate/pr-bridge.mjs` 与 `test/pr-gate/pr-bridge.test.mjs`，或 `git revert` 本阶段提交即可；第一阶段两脚本（`scope-check.mjs`/`directed-tests.mjs`）与 workflow 不受影响，不依赖桥接存在。
2. GitHub 侧（已 `--apply` 写入的远端状态）：PR 评论与标签可人工删除（评论删除、标签页面摘除），PR 本身可关闭；短命分支用 `git push origin --delete <head>` 删除（需人工确认无其他引用）。因每次执行幂等，误打标签最坏后果是多一个可直接摘掉的标签，不会重复建 PR 或刷屏评论。

单测验证（只跑本模块定向测试，单进程，重定向日志查真实退出码）：

```bash
cd audit
node --test test/pr-gate/*.test.mjs --test-concurrency=1 > pr-gate-test.log 2>&1
echo "exit=$?"
```
