# tools/pr-gate — 仓库侧门禁脚本（腾讯云 / 本地周期性执行，可手动 workflow_dispatch；ADR-033 日常集成 + 可选 GitHub PR 路径）

本目录只放仓库侧门禁与桥接文件（模板、CODEOWNERS、workflow、纯 Node 门脚本与桥接脚本及其单测），不改产品运行时代码。

**当前集成拓扑（ADR-027 / ADR-033）**：仓根即 audit 内容根（`src/`、`crates/`、`test/`、`tools/`、`docs/`、`AGENTS.md` 直接在仓库根下，无外层目录包裹）。日常开发由 Tower 在本地基分支 `audit-tower-base` 上经独立评审与 `tower.merge` 串行合入，随后由 Chief 直推 `audit-tower-base:main` 到 `Fzcpp/audit`；GitHub PR 流程（含 `pr-bridge.mjs`）是可选的评审/发布路径。按用户长期规则「所有的 gate 都不应该在 GitHub Actions 上跑，所有 gate 以后周期性地在腾讯云上跑」，`pr-gate.yml` 现行仅保留 `workflow_dispatch` 手动触发（运维排障用），已移除 `push` 到 `main` 与 `pull_request` 自动触发：gate 不在 GitHub Actions 自动运行，改由腾讯云 / 本地周期性主动执行，Chief 直推 `main` 不再触发 post-push CI。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `.github/pull_request_template.md` | PR 必填项：mission 编号、scope 路径、基线 commit、定向测试命令与真实退出码、硬门未改声明、证据分层标签【代码实证】【估算/推断】【未证实待验】 |
| `.github/CODEOWNERS` | 按 `src/`、`tools/`、`test/`、`crates/`、`.github/` 分工占位，owner 用 `@Fzcpp`（已删除的顶层 `kernel/` 目录不再单列，见下方 M150 注） |
| `.github/workflows/pr-gate.yml` | 触发：仅 `workflow_dispatch` 手动触发（运维排障用）；按用户长期规则所有 gate 不在 GitHub Actions 自动运行，已移除 `pull_request` 与 `push` 自动触发，改由腾讯云 / 本地周期性主动执行（原 `paths` 白名单：`src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`docs/**`、`reports/**`、`README.md`、`AGENTS.md` 保留在 workflow 注释中供恢复参考）。三个 job 内容保留：`scope-guard`（读取 PR 文件清单与 PR 正文 Scope 的步骤带 `if: github.event_name == 'pull_request'`，非 PR 事件跳过）；`directed-tests`（PR 事件按 PR diff 取清单，`push` 事件按 `git diff ${{ github.event.before }} ${{ github.sha }}` 取清单，步骤保留供需要时使用（现行手动 workflow_dispatch 触发时不执行），无映射走 `smoke` 兜底，`kernel-gate` `needs: directed-tests`）；`kernel-gate`（手动 `workflow_dispatch` 触发时直接校验 committed `dist` ABI 5 统一核心） |
| `tools/pr-gate/scope-check.mjs` | 纯 Node scope-guard：比对 PR diff 文件清单与 PR 正文 Scope 段（或 `--scope` 入参），超出声明 scope 或混入污染类文件直接失败（退出码 1） |
| `tools/pr-gate/directed-tests.mjs` | 纯 Node 定向测试：按改动路径映射到对应 `test/` 子目录单进程执行，透传子进程真实退出码；跨模块消费方/契约测试走 `PATH_TEST_MAP` 精确补充（M282，与默认同名目录映射取并集，死路径 fail-closed）；`crates/<crate>/**` 走显式 `CRATE_TEST_MAP`（test 目录 + 该 crate 的 `cargo test` 命令，未登记 crate 直接抛错/非零退出，不静默兜底）；无映射路径跑 `test/smoke.test.mjs` 兜底；`--cargo` 可先执行改动 crate 的 `cargo test` 再跑 Node 测试 |
| `test/pr-gate/*.test.mjs` | 上述两个脚本的单测（超 scope、映射缺失、正常三类用例）；`node --test` 自动发现，不改 `package.json` |
| `tools/pr-gate/pr-bridge.mjs` | 第二阶段自动化桥：worker 完工后推送短命分支并开/更新 PR 到 `main`、评审结论镜像为 PR 评论并打 `review-clean`/`changes-requested` 标签、六种状态标签映射同步；默认 dry-run 只打印调用计划 |
| `test/pr-gate/pr-bridge.test.mjs` | 桥接单测：注入式 mock fetch 覆盖创建/更新 PR、评论镜像、标签切换、dry-run 零请求、token 缺失拒绝、重复调用幂等、HTTP 错误诚实报错；无真实网络 |

## 路径归一化与安全守卫（仓根即 audit 根）

`scope-check.mjs` 与 `directed-tests.mjs` 只接受仓库根相对路径（如 `src/air-runtime/runtime.mjs`、`tools/pr-gate/**`）。路径规范化只做反斜杠转正斜杠、去开头 `./`、合并连续 `/` 与去首尾空白，**绝不剥离 `audit/` 前缀**：若输入字符串带 `audit/`，它被视为字面目录名原样处理（例如 `audit/src/x.mjs` 不会命中 `src/**`，在 `scope-check` 中判为超 scope，在 `directed-tests` 中记入 `unmapped` 走 smoke 兜底）。`scope-check.mjs` 还会拒绝任何含 `..` 路径段或绝对路径（POSIX `/...` 或盘符 `C:/...`）的改动文件与 Scope 声明（fail-closed，退出码 1）。路径规范化统一由 `normalizePath`（`scope-check.mjs` 导出）完成，不保留剥离 `audit/` 前缀的兼容别名。

## 用法

在仓库根目录本地复现 CI 行为（只跑本模块定向测试，单进程串行，重定向日志后查真实退出码、不要用管道 `tail` 覆盖退出码）：

```bash
# scope-guard：文件清单一行一个路径（仓库根相对），正文走 PR 模板那段 Scope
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

CI 中 `scope-guard` job（仅 `pull_request` 事件执行）的取数优先级：`gh api repos/<owner>/<repo>/pulls/<n>/files` 文件清单 > `git diff base...head` 兜底；PR 正文经 `PR_BODY` 环境变量传入，脚本从中解析 `## Scope` 段的反引号路径逐项与 diff 文件清单比对。`directed-tests` job 在 `pull_request` 事件复用同一清单文件，在 `push` 事件改用 `git diff --name-only ${{ github.event.before }} ${{ github.sha }}`（全零 before 或缺 commit 对象时兜底 `git diff-tree`）。现行 workflow 仅 `workflow_dispatch` 手动触发，上述 PR / push 取数步骤保留但不自动执行；gate 改由腾讯云 / 本地周期性主动运行。

污染类清单（任何 scope 声明都不放行，命中即失败）：`**/out/**`、`**/verify-output/**`、`**/.cache/**`、`**/node_modules/**`、`**/target/**`、`**/.tower/**`、`*.log`。文件清单为空或声明缺失同样判定失败（视为取数失败而非假绿）。

映射缺失兜底：改动路径在 `test/` 找不到同名子目录或子目录无 `*.test.mjs` 时，该路径记入 `unmapped` 上报；全部路径都无映射时定向测试改跑仓库 `test/smoke.test.mjs`，并在日志打出 `fallback=true` 与 `unmapped` 清单，不静默跳过。定向测试集为空（无映射且无 smoke）直接失败。**例外（M217）**：`crates/<crate>/**` 若 `<crate>` 未在 `CRATE_TEST_MAP` 登记，`resolveDirectedTests`/`resolveCargoTests` 直接抛错（CLI 打印 `FAIL` 并退出码 1），不走 smoke 兜底，防止新增 crate 的改动静默假绿。**跨模块补充（M282）**：默认同名目录映射覆盖不到跨目录消费方/契约测试时，`PATH_TEST_MAP` 按精确源文件路径或目录前缀（`.../**`）追加 test/ 下的目录或具体 `*.test.mjs` 文件（与默认映射取并集）；命中的配置目标缺失时 `resolveDirectedTests` 直接抛错（死路径 fail-closed，不静默跳过测试）。

内核 / crate 路径映射（M1418 补 Rust 改动曾只跑 smoke 的缺口；M150 按现行 crate/测试目录逐项复核；M217 枚举 `crates/` 全部 11 个 crate 改为显式 `CRATE_TEST_MAP` 登记，逐项附该 crate 的 `cargo test` 命令建模）：

> 退役注记：顶层 `kernel/` 目录（含旧 JS 绑定 `kernel/session.mjs`）与 `src/font-shaper-rs/` 均已物理删除，不再出现在 workflow `paths` 触发过滤与下表映射中；改动若落在已删除的 `kernel/**` 路径上只会走 `unmapped→smoke` 兜底并上报（见 `test/pr-gate/directed-tests.test.mjs` 的退役用例），布局绑定测试集为 `test/kernel/**`，字体绑定测试为 `test/air-font/**`。统一核心只保留 ABI 5（`dist`），`cargo test` 直接跑默认统一核心构建（kernel feature 闭包固定在 `[dependencies]` features，无 `--features abi-v5` meta-feature）。

| 改动路径 | 定向测试集 | 建模的 cargo test 命令（`--cargo` 执行） |
| --- | --- | --- |
| `crates/audit-layout-kernel/**` | `test/kernel/**` + `test/air-layout/**`（真实布局/会话测试；不跑 `test/air-runtime`——其体量约翻倍，Rust 内核几何由 air-layout + kernel 覆盖） | `cargo test --locked --manifest-path crates/audit-layout-kernel/Cargo.toml` |
| `crates/audit-font-shaper/**` | `test/air-font/**`（canonical air-font 绑定测试；旧 `test/font-shaper-rs/**` 与 `src/font-shaper-rs/` 已删除） | `cargo test --locked --manifest-path crates/audit-font-shaper/Cargo.toml` |
| `crates/audit-font-metrics/**` | `test/air-font/**` | `cargo test --offline --locked --manifest-path crates/audit-font-metrics/Cargo.toml` |
| `crates/audit-style-kernel/**` | `test/air-style-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-style-kernel/Cargo.toml` |
| `crates/audit-render-plan-kernel/**` | `test/air-render-plan-kernel/**` | `cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml` |
| `crates/audit-core/**`（含 `dist/**`、`scripts/**`） | `test/air-kernel-core/**` + `test/air-core-gate/**` + `test/air-style-kernel/**` + `test/air-render-plan-kernel/**`（统一核心聚合 layout/style/render/font 等命名空间，自身门之外连带 style/render 两域；`dist/**` 与 `scripts/**` 覆盖 `core-v5-dist-pin.test.mjs`、`abi5-tooling.test.mjs`、`core-abi-v5-acceptance.test.mjs`、`core-abi5-no-legacy-aliases.test.mjs` 与 `handoff-segments.test.mjs`） | `cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml` |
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
| `src/air-input/hit-core-adapter.mjs` | `air-kernel-core/s5-7b-adapters-abi5.test.mjs` | 统一核心 ABI5 适配器（含 hit）测试 |
| `src/air-svg/svg-core-adapter.mjs` | `air-svg-kernel/parity.test.mjs` | 统一核心 svg 命名空间生产适配器测试 |
| `src/air-style/style-core-adapter.mjs` | `air-style-kernel/input-staging.test.mjs` | 样式内核 input staging 消费测试 |
| `src/air-style/kernel-common.mjs`、`src/air-style/kernel-resolver.mjs` | `air-assembly/m260-style-kernel-mode.test.mjs` | 默认跑 `test/air-style/**`（含 `kernel-*.test.mjs`）；追加 assembly styleKernelMode 消费方 |
| `src/air-style/kernel-tree-encode.mjs` | `air-kernel-core/m545-core-ext-exports.test.mjs` | 统一核心扩展导出消费 `encodeTreeV2` 编码结果 |
| `src/platform/wx/**` | `platform-wx`（目录） | 默认仍跑 `test/platform/**`；追加 wx 宿主 34 个 platform-wx 测试（此前仅 2 个 platform 测试） |
| `tools/wx-build/**` | `platform-wx`（目录） | 无 `test/wx-build` 目录，此前落 smoke 兜底；补齐 34 个 platform-wx 测试 |
| `tools/mountir/**` | `m1-gate/m373-formal-window-drivers.test.mjs`、`m1-gate/m470-boot-prewarm-bundle.test.mjs`、`m2/m361-remote-worker-pageerror.test.mjs` | 无 `test/mountir` 目录，此前落 smoke 兜底；补齐直接 import 的 formal-gate 消费测试 |

现行统一核心测试归属（已由 `CRATE_TEST_MAP` 目录映射覆盖，单测显式断言）：`crates/audit-core` 的 `dist/**` 与 `scripts/**` → `test/air-core-gate/core-v5-dist-pin.test.mjs` + `test/air-core-gate/abi5-tooling.test.mjs` + `test/air-kernel-core/core-abi-v5-acceptance.test.mjs` + `test/air-kernel-core/handoff-segments.test.mjs`；`crates/audit-layout-kernel/**` → `test/kernel/**` + `test/air-layout/**`；`crates/audit-render-plan-kernel/**` → `test/air-render-plan-kernel/pseudo.test.mjs` 等；`src/air-style/kernel-*.mjs` → `test/air-style/kernel-*.test.mjs`（`kernel-tree-encode.mjs` 另追加 `air-kernel-core/m545-core-ext-exports.test.mjs`）。未知 crate 仍 fail-closed（不新增兜底）。

### `kernel-gate`：dist ABI 5 统一核心直接门

`kernel-gate`（`needs: directed-tests`，`timeout-minutes: 15`）在手动 `workflow_dispatch` 触发时运行（原 `pull_request` / `push` 自动触发已按用户规则移除），不读取任何 `github.event.pull_request.*` 字段。它用 `rustup run stable cargo` 显式指定 stable 工具链，依次执行：

1. `cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml`（布局内核 Rust 单测）；
2. `cargo test --offline --locked --manifest-path crates/audit-core/Cargo.toml`（统一核心 ABI 5 profile Rust 单测；kernel feature 闭包由 `[dependencies]` features 直接启用，默认构建即统一核心，无 `--features abi-v5`）；
3. 直接对**已提交** `crates/audit-core/dist/audit_core.wasm` 跑 `node crates/audit-core/scripts/verify-wasm.mjs crates/audit-core/dist/audit_core.wasm --abi 5`（322 导出 = 321 函数 + `memory`、0 globals、0 imports、`air_core_abi_version() === 5`、`air_core_capabilities() === 0x7ffffffe`）与 `node tools/air-core-gate/check-core.mjs crates/audit-core/dist/audit_core.wasm --abi 5 --br-required`（fail-closed 全量门 + 强制 `.wasm.br` 双生存在且 Brotli 往返字节一致）；
4. 用内联 Node 脚本直接实例化 committed `crates/audit-core/dist/audit_core.wasm`，断言 `air_core_abi_version() === 5`、`air_core_capabilities() === 0x7ffffffe`、`air_layout_abi_version() === 2`、非零 `air_layout_*` 导出存在、关键 layout 导出齐全且无 `audit_*` 旧导出，并实测 `air_layout_session_new()` 返回非零句柄后释放。冒烟直接以 committed `crates/audit-core/dist/audit_core.wasm` 为唯一内核来源（不依赖独立 `audit-layout-kernel` 的 wasm 产物），也不比跨路径构建字节哈希。

**为什么 CI 不重跑 `build-wasm.mjs --deterministic`**：该构建脚本只写 `dist/*.wasm` 而不重打包 `.wasm.br` 与 `wasm-core-pack.manifest.json`，在 CI 里覆盖 `.wasm` 会留下与旧 `.br` 不一致的双生；本门直接对仓库提交的 `dist` 三件套做一致性与导出面校验，保证入库产物本身为真。

## 分支与集成约定（ADR-033 日常 Tower 集成 + 可选 PR / release 路径）

- **日常集成主路径（ADR-033）**：仓根即 audit 内容根。worker 在各自 worktree 按 scope 提交且不 push；Tower 独立评审并经 `tower.merge` 合入本地 `audit-tower-base`；Chief 用临时 token `http.extraheader`（`GIT_TERMINAL_PROMPT=0`）执行 `git push https://github.com/Fzcpp/audit.git audit-tower-base:main` 直推公开仓 `main`。日常集成不要求每次合并先开 GitHub PR；`pr-gate.yml` 已按用户长期规则移除 `push` / `pull_request` 自动触发，现行仅保留 `workflow_dispatch` 手动触发（运维排障用）；gate 不在 GitHub Actions 自动运行，由腾讯云 / 本地周期性主动执行，Chief 直推 `main` 不再触发远端 CI。汇报须区分「Tower 本地评审/门禁」「腾讯云 / 本地周期性 gate」与「手动触发 GitHub Actions 排障结果」，未拿到真实运行结果前不得声称某路 gate 已通过。
- **可选 GitHub PR 路径**：需要 GitHub PR 评审界面或里程碑合入时，可从 `main` 切短命分支（`feat/<mission>-<slug>`、`fix/<mission>-<slug>` 等）开 PR 到 `main`（或 `release/vX.Y`），此时 `scope-guard`（按 PR 正文 `## Scope` 声明）、`directed-tests`、`kernel-gate` 三 job 全绿为合并准入。
- 不设 `dev`/`develop` 等长期集成分支；需要版本发布时从 `main` 切受保护的 `release/vX.Y`，只接受 cherry-pick 的 backport PR，并打 `vX.Y.Z` tag。
- **Upstream first**：bugfix/hotfix 先进入 `main` 线，再 `git cherry-pick -x <sha>` 到 `release/vX.Y`；禁止把 release 分支反向合回 `main`。
- `pr-gate.yml` 是仓库侧硬门，不替代 Tower 独立评审结论。完整发布/分支规范见 `docs/12-WORKFLOW-PR-FLOW.md`（其中与 ADR-033 日常直推拓扑冲突处以 ADR-033 为准）。

## 标签语义与 Tower 状态映射（可选 GitHub PR 路径）

以下 PR 标签与合并队列准入仅适用于走 GitHub PR 的可选评审/发布路径；ADR-033 日常 Tower `audit-tower-base` → `main` 直推不依赖 PR 标签，也不存在 PR 检查假绿。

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
2b. `kernel-gate` job PASS：layout 与 core（默认统一核心，无 `--features`）cargo test 通过，committed `dist` 通过 `verify-wasm --abi 5`、`check-core --abi 5 --br-required` 与内嵌 layout 导出冒烟。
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
# 在仓库根目录执行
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
node --test test/pr-gate/*.test.mjs --test-concurrency=1 > pr-gate-test.log 2>&1
echo "exit=$?"
```
