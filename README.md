# audit

`audit` 是面向 `lowpoly-game` **9 款 Web 游戏**的新一代**纯 WebGL2、零 DOM 显示依赖**渲染/适配引擎。终态形态为**同一套引擎核心同时运行在微信小游戏分包合集与浏览器**（仅底层宿主接口适配层不同），以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与行为基准（Oracle）。

> **当前阶段一句话（2026-12-29，核对基点 `Fzcpp/audit` `main` `d0f6bcd7`，PR #262）**：`audit` 正处于从「JS DOM shim + JS 布局 + 多模式过渡管线」向「无妥协终态（Rust wasm ABI v2 布局 + `StyleRecord v2` + 单一 WebGL2 pass 图 + 预烘焙资产）」切换的**过渡期中段**。单 `VirtualDocument` 单树与微信 `wx-air-boot` 入口单栈已经切到终态骨架；Phase B `StyleRecord v2` 运行时发射与 Phase C Rust ABI v2 导出（55 exports）、M1503/M1505 Rust 布局语义均已落盘，但浏览器和微信运行链的布局目前仍是 JS `src/air-layout/js-layout.mjs`，统一 pass 图、v2 样式消费者切换与 JS 硬切删旧导出尚未完成。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`；`LICENSE` 正文与主仓 `lowpoly-game` 的 `LICENSE` 一致）。`package.json` `private: true` 仅防误发 npm，GitHub 仓本身为公开开源仓（ADR-022）。
- 主开发仓（唯一开发主干）：GitHub [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`main` 分支受保护，日常开发直接在 `Fzcpp/audit` 的短命分支上 PR 合入 `main`，见 **ADR-027**）。
- 本机唯一 `audit` 工作区（2026-12-29 用户拍板）：`D:\Projects2027\lowpoly-game\audit`（外层总站的**标准 submodule 工作区**，`origin` 指向 `https://github.com/Fzcpp/audit.git`，仓根即 `package.json`/`src/` 所在层级）。日常开发直接在这里从 `origin/main` 切短命分支、commit 并 `git push origin <分支>` 到 `Fzcpp/audit` 走 PR；**禁止**在 `D:\Projects2027\` 顶层再建 `audit`、`audit-inner` 或任何 `audit-*` 目录。
- 与总站的关系（ADR-027）：外层 `lowpoly-game` `main` 中的 `audit` 是**标准 submodule gitlink**（`160000`），平时只在发布节点由 Chief bump 到 `Fzcpp/audit` 已推送到远端的提交；看板仓为 [`Fzcpp/audit-lab`](https://github.com/Fzcpp/audit-lab)，在总站 `main` 以 `games/audit-lab` 子模块挂载。
- 锁定 typora 只读对拍 oracle（ADR-021）：commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`），外部 `layout_kernel.wasm` 仅作只读对拍参照；运行期布局内核收归本仓自有 crate `crates/audit-layout-kernel`。基线判定集锁定口径为 **208 例 / `next=221`**（根仓旧文的 `136` 是历史发布口径）。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)。`npm test` 含 `test/smoke.test.mjs` 文档白名单与锚点自检。

## 1. 终态目标 vs 当前过渡形态速查

| 子系统 | 终态目标（无妥协唯一事实源） | 当前过渡形态现状（`main` 实证） |
|---|---|---|
| 文档树 | 唯一 `VirtualDocument` | ✅ 已到终态：树 B 与 `doc-sync.mjs` 已物理删除，单通道 dirty |
| 样式 | `air-style` 唯一解析器 + `StyleRecord v2`（128×u32）+ 12 类 typed side 表，零字符串下游 | 🟡 过渡期：解析器持续归一到 `values.mjs`；**运行时发射已落盘（PR #260）**：`resolver` 发射 v2 + typed side 表并缓存到 `node.styleRecordV2`，`style-side-tables` 已拆四模块（facade 保持 60 旧 export）；但运行链仍读 `STYLE_STRIDE_U32 = 80` 的 v1 槽、`BoxExtras` 与 side getter，v1 消费者尚未切换 |
| 布局 | Rust `audit-layout-kernel` wasm ABI v2 增量持久内核（Web/微信同一份 wasm），零 JS 测宽回调、禁 0.5em 猜宽 | 🟡 最大过渡件：运行链仍用 `js-layout.mjs`（约 8,808 行）与 `engine.mjs`；Rust ABI v2 内部模块（`v2_abi.rs`、`v2_session.rs`、`v2_layout_driver.rs`、`font_advance.rs`、`font_run_bridge.rs`、`pseudo_box.rs` 等）已合入，**`air_layout_*` 导出已落盘（PR #261：29 新 + 旧 26 = 55 exports / 0 imports）、M1503/M1505 布局语义已入 Rust（PR #262）但未接入运行链**；dist 内核 wasm 当前 55 exports / 964,250 B（v1+v2 双单态化暂时超旧预算，JS 硬切删 v1 后预计回落 ≤550 KB 待实测） |
| 渲染 pass | 唯一 WebGL2 pass 图 + `validateSceneStrict` fail-closed；无三模式机、无离屏隔离桥、无 classic post-draw 回退 | 🟡 椭圆四角 SDF（44 浮点实例 ABI）、二维高斯 box-shadow、精确 FBO、组隔离等已合入；`present-split.mjs`、`canvas-backend.mjs` 隔离桥与三模式机仍在；`stencil-clip.mjs` 尚未接消费者；backdrop pass 序修复（M1511）停在分支，待在途 Phase D 统一 pass 图重写吸收 |
| 字体 | 离线烘焙 FontAsset 随分包下发，Rust 内选面测宽 + 同源图集光栅 | 🟡 FontAsset 运行解码（`font-asset.mjs`）、Rust 解码与字链测宽桥已合入；全量替换 JS 测宽链并随包默认烘焙未完成 |
| 预烘焙 | 离线规则表/模板 IR/FontAsset，运行期直载同 schema | 🟡 `precompiledRules`（APR1）支持 opt-in 加载且 fail-closed；默认 boot 仍现场 `compileCssTextsToRules`，APR1 不含 `@keyframes`（需显式 provider） |
| 微信入口与包形态 | 薄启动主包 + 共享引擎普通分包 + wasm 分包（单实例共享）+ 各游戏数据分包 | ✅ 入口已切 `createWxAirBoot`：主包 ~17.8 KB，引擎 bundle 4,018,967 B（PR #260 后，95 loaded / 3 pruned / 92 bundled，≤ 3.85 MiB 目标），`audit-wasm` 含双 wasm；`vm` `strings:false` 下 mock-wx 实测 `drawCalls>0`。**未做 L3 模拟器 / L4 真机验证** |

### 宿主与平台定位（ADR-025 / ADR-026 / ADR-027 / ADR-028）

- **最终交付与正式验收目标平台**：**微信小游戏合集**（普通分包，非小程序 `miniprogram`；ADR-025）。终态正式性能验收以微信 L4 真机为准（L3 模拟器仅作功能佐证），由用户主导模拟器/真机测试。
- **同为终态一等宿主 + 日常主工作流**：**浏览器**。浏览器端终态也不靠 DOM 排版显示，而是同一引擎把像素画进 `<canvas>` 的 WebGL2 context。日常迭代与性能主口径按 **ADR-026** 回本机硬件 GPU `windowValid=true` 干净窗（不日常做微信校准）。
- **当前会话级状态（2026-12-29）**：用户要求暂停新后台 Agent 并删除 40 分钟巡检 cron 以完成仓库理顺与路线对齐；恢复高并行需用户点名。性能硬门数值全部未放宽，**M1/M2 正式 `windowValid=true` 性能硬门尚未通过，当前 AIR1 vs 原版 DOM 正式 A/B 计时未产出**。

## 2. 仓库与分支工作流（ADR-027）

- **唯一开发主干**：`Fzcpp/audit` `main`。分支从 `main` 切（`feat/...`、`fix/...`、`chore/...`、`docs/...`），PR 目标 `main`，必需 CI 三检查 `scope-guard`、`directed-tests`（Node 20，`--test-concurrency=1`）、`kernel-gate`（Rust `cargo test --locked` + wasm release 构建与导出冒烟）全绿后串行合入。
- **历史分支留档**：旧外层 `lowpoly-game` 的 `tower-base-20261224`（`audit/` 普通文件跟踪缓冲）与未合分支已归档到 GitHub `Fzcpp/audit` 远端 `archive/*` 分支：`archive/tower-base-20261224-audit-subtree`、`archive/feat/flex-automatic-min-main-size-audit-and-f`、`archive/feat/css-block-margin-collapse-and-inline-str`、`archive/feat/backdrop-filter-pass-order-and-no-self-b`、`archive/feat/air-only-18-cell-gameplay-comparison-vs`、`archive/park-old-outer-audit-snapshot`。本地 `audit-inner`、`D:\Projects2027\audit` 独立克隆与 `audit-migration-*` 目录均已清理；子树导出镜像脚本 `make-inner-sync-pr.mjs` 停用。
- **外层发布节点**：只有用户点名或明确发布节点，由 Chief 在 `lowpoly-game` 把 `audit` gitlink bump 到 `Fzcpp/audit` 远端已存在的提交并走外层 PR（`Build check`：`build` + `audit-visual-gate`）与 `Deploy game hub`。

## 3. 常用命令与 CI 预检

| 命令 / 入口 | 用途与纪律 |
|---|---|
| `npm test`（即 `node --test`） | 纯 Node 全量测试；不改 `package.json` 的 `scripts.test`；Windows 下不要用裸目录参数传给 `node --test`（用 `test/<dir>/*.test.mjs` shell glob 或显式 `.test.mjs` 列表 + `--test-concurrency=1`） |
| `node --test test/smoke.test.mjs` | 文档白名单、统一链接与宪章锚点自检（改 `README`/`AGENTS`/`00`/`01`/`DECISIONS` 必跑） |
| `node tools/pr-gate/scope-check.mjs --files-file <files.txt> --body-file <body.md>` | PR 正文 `## Scope` 与变更文件、污染类文件（`out/`、`target/`、`node_modules/` 等）检查，与 CI `scope-guard` 同脚本 |
| `node tools/pr-gate/directed-tests.mjs --files-file <files.txt>` | CI 原样定向测试脚本（Linux CI 单命令 `--test-concurrency=1`）；Windows 本地若 947+ 文件超 32K `CreateProcess` 命令行上限，用同模块 `resolveDirectedTests` 取同一集合分批串行跑并全部 exit 0 |
| `npm run m0:template-scan`（或 `node tools/m0/analyze.mjs`） | M0a 静态模板扫描；试跑加 `--out out/m0a-check` 避免覆盖 `reports/m0a/` 正式留档 |
| `cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml` | Rust 内核测试；改 `.rs` 必须重编 `dist/audit_layout_kernel.wasm` 同提交（`CARGO_TARGET_DIR` 指系统临时目录，勿提交 `target/`），并核对 wasm 导出 profile 与预算 |
| `node tools/wx-build/build-wx.mjs --synthetic --game audit-smoke --appid <真实或测试appid> --out <专用临时目录>` | 微信单栈包构建（`--synthetic`/`--ir`/`--templates` 三模式选一；`--out` 须专用目录）；后接 `node tools/wx-package-gate/check-wx-package.mjs --dir <产物目录> --json` 跑 fail 级包体门 |
| `node tools/font-asset-bake/bake-font-asset.mjs --font <系统字体路径> --font-size-px 16 --out <out/...>` | 离线 FontAsset（FAF1）烘焙工具 |
| `capture.mjs`（模块 `captureAirSampleScreenshot` / `buildAirArmOptions`） | AIR 单格浏览器采集入口；**当前强制 SwiftShader 软光栅且非 `windowValid=true` 计时窗**，所有数字标 `windowValid=false, perfClaim=false` |

## 4. 外部只读基线与游戏路径定位（`AUDIT_TYPORA_ROOT` / `AUDIT_GAMES_ROOT`）

运行期不依赖 typora 源码或外部仓；仅部分历史对拍/oracle 测试读取外部只读基线。解析优先级（`typora-baseline.json`）：

1. 显式 CLI 参数；2. 环境变量 **`AUDIT_TYPORA_ROOT`**（typora 只读锁定工作树 `c8b2f04`，本机 `D:/Projects2027/lowpoly-game/typora-wt-audit`）与 **`AUDIT_GAMES_ROOT`**（本机 `D:/Projects2027/lowpoly-game/games`）；3. 相对默认 `../typora-wt-audit` / `../games`；4. Tower/独立仓 worktree 下通过 `git rev-parse --path-format=absolute --git-common-dir` 推导主根兄弟目录回退（标记文件校验存在才采纳）。

外部基线不存在时依赖它的测试按设计 `t.skip`，自包含测试不 skip；**绝不向 `typora-wt-audit`、`games/` 或 `typora/` 写任何文件，绝不改游戏源码（H1）**。

## 5. 文档导航（全部白名单与蓝图）

- 无妥协终态蓝图（目标架构与退役清单单一事实源）：[`docs/ARCHITECTURE-NO-COMPROMISE.md`](docs/ARCHITECTURE-NO-COMPROMISE.md)（文件名含大写字母，不违反数字前缀白名单正则，已合入仓内受跟踪文档）。
- 决策记录：[`docs/DECISIONS.md`](docs/DECISIONS.md)（ADR-001～ADR-028；当前拓扑与宿主定位重点看 **ADR-026、ADR-027、ADR-028**）。
- 根入口：[`AGENTS.md`](AGENTS.md)（执行纪律、scope、Rust §2C、Chrome 锁与 §5A 腾讯云规范）、[`README.md`](README.md)。

14 篇统一编号文档导航：

- [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) — 愿景、不可让渡边界 H1–H8、统一硬门数字与基线账本
- [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md) — 架构演进、模块目录与不变量（顶部含新旧架构口径分界说明）
- [`docs/02-IR-SPEC-AND-SLOTS.md`](docs/02-IR-SPEC-AND-SLOTS.md) — IR 二进制格式与槽位规范（旧 AIR1/IR 与契约模块参考）
- [`docs/03-RENDERING-AND-BATCHING.md`](docs/03-RENDERING-AND-BATCHING.md) — 渲染批处理与实例布局
- [`docs/04-LAYOUT-AND-TEXT-PIPELINE.md`](docs/04-LAYOUT-AND-TEXT-PIPELINE.md) — 布局与文字管线
- [`docs/05-DOM-BRIDGE-AND-FALLBACK.md`](docs/05-DOM-BRIDGE-AND-FALLBACK.md) — DOM 桥与回退分级（历史/兼容层参考）
- [`docs/06-QUALITY-GATES-AND-MILESTONES.md`](docs/06-QUALITY-GATES-AND-MILESTONES.md) — 质量门、干净窗协议与里程碑硬门
- [`docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md`](docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md) — 微信小游戏平台约束、官方包体规则与自设预算边界
- [`docs/08-BASELINE-DIVERGENCES.md`](docs/08-BASELINE-DIVERGENCES.md) — typora 基线已知分歧与防回潮
- [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) — 当前状态与路线图（**顶部 §0 为 2026-12-29 最新权威坐标**，下方为历史时点台账）
- [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) — 工程手册（**顶部 §0 为当前单仓命令与预检 SOP**，下方为历史条目）
- [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) — 证据台账（**顶部 §0 为当前 `main` 证据坐标**，下方为各批次历史证据）
- [`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md) — GitLab Flow（`Fzcpp/audit/main`）PR 协作工作流
