# audit

`audit` 是面向低多边形游戏厅 **9 款 Web 游戏**的下一代适配引擎，定位是「**离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥**」，在**不修改游戏源码**的前提下，突破现有 typora 在 CSS 级联 `prepMs`、逐帧 `collect` 与通用 FBO 段缓存整段重光栅上的结构性性能天花板，同时以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与 DOM 行为的等价基准（Oracle）。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`，仅限非商业用途；`audit/LICENSE` 正文与主仓 `lowpoly-game` 的 `LICENSE` 完全一致，LF 规范化后逐字节相等）。`package.json` `private: true` 仅用于防 `npm publish` 误发，仓库本身是公开开源仓（ADR-022）。
- 托管仓库：GitHub 公开开源仓 [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`https://github.com/Fzcpp/audit.git`，**public**，默认分支 `main`；按用户拍板由私有转为公开开源，见 ADR-022）。
- 看板仓库：GitHub 公开开源仓 [`Fzcpp/audit-lab`](https://github.com/Fzcpp/audit-lab)（**public**，默认分支 `main`；按用户拍板由私有转为公开开源，并已按用户明确点名以 `games/audit-lab` 子模块接入 `lowpoly-game` 总站 `main` 分支，类比 `switch-lab` 看板，见 §6 与 ADR-022）。
- 锁定 typora 只读参照基线（ADR-021 后定位为**只读对拍 oracle**）：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora `origin/main` PR #284 后状态），锁定只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`，外部参照内核 `layout_kernel.wasm` 733,959 字节，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。基线判定集为 **208 例 / `next=221`**（根 `AGENTS.md` 写的 136 是旧发布口径，勿混用）。按 **ADR-021**，运行期布局内核收归 audit 自有 crate `crates/audit-layout-kernel`（M71，已合入主干 merge `142a554`），外部基线不再作为运行时布局内核来源。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)（锁定外部只读对拍 oracle 与游戏路径契约）。`npm test` 会在纯 Node 下校验包配置、锁定清单与文档白名单锚点一致性。

## 1. 当前阶段定位与里程碑门槛（持续自治高并行推进阶段，ADR-023）

**当前阶段定位：用户授权的持续自治高并行推进阶段，不再执行 MS1 后停机等待（见 [`docs/DECISIONS.md`](docs/DECISIONS.md) ADR-023）。** 用户在 MS1 停点收口完成后、出差前明确指示：「**全权负责推进，并且要高并行，充分利用 kimi tower 技术，来推进咱们audit的开发。不要在里程碑停止什么的，在我回来之前，一直推进，不要停。你作为这个项目的主管，统筹一切**」。该新指令**正式取代**了此前 MS1 方案 A 中「六闸收口后全部开发 Agent 停下等待用户审核、未经拍板不开新方向」的暂停条款；方案 A 的 **MS1 六道闸自检工具**、**硬门不放宽**与**诚实证据口径**继续有效。历史演进：ADR-021（Rust 自有化）→ MS1 方案 A 停点 → ADR-022（公开开源 + `audit-lab` 子模块接入总站）→ **ADR-023（持续自治推进）**。

具体拆解（本次 M381 核对时点快照：`tower-base-20261224` 核对至 **`ba2ea37fb0d38c60c9aaa6ca67fc63a78798b777`**（短 `ba2ea37f`，M373 merge commit，**2026-12-26 08:19:44 +0800** 用 `git rev-parse tower-base-20261224` 实查；上一次 M366 核对基点 `0b8328b1`、M353 核对基点 `18d1ef92`、M341 基点 `cf6c0de7` 与更早 M115 核对基点 `381131e` 仅作历史快照保留）。**在途任务仍在继续合入，实时判断「已合入」以最新 `git log`、`git rev-parse tower-base-20261224` 与 git tree 实际文件为准**；**交卷前终查补注（2026-12-26 08:3x +0800 实查）**：落笔后 tower-base 又合入 M375 `41115701`、M382 `bd70dffc`、M380 `7882e66e` → 最新 tower-base = `7882e66e`，最新 wasm = **524,588 B / `54d657b1…b6b2`**（M375）；公开仓 PR #145（M373）与 #146（M375）已合并、远端/内层 `main` = `9bf3df32`（tree `afa49415`），PR #147（M382）/#148（M380）仍 open；M378/M379 completed 未合入，M383/M384/M385 active；本文全量与定向实测数字均绑定 `ba2ea37f` 快照，详见 `docs/11` §14.65 E 补注）：

- **设计规范、ADR 与工作流**：`docs/` 固定 **14 篇白名单文档**（`00`～`12` 与 `DECISIONS.md`；`12-WORKFLOW-PR-FLOW.md` 为 2026-12-25 用户批准新增的 PR 协作工作流），`DECISIONS.md` 已扩展至 **ADR-024**：ADR-021（Rust 自有化，取代 ADR-002 中「不移植 Rust、仅外部引用 wasm」约定，外部基线保留只读 sha256 锁定对拍 oracle）；ADR-022（`Fzcpp/audit` 与 `Fzcpp/audit-lab` 公开开源、许可证 PolyForm Noncommercial 1.0.0 与主仓一致、`audit-lab` 以 `games/audit-lab` 子模块接入总站 `main`）；ADR-023（持续自治推进授权与工程纪律延续）；ADR-024（M2 正式门四裁决：显式披露排除、opt-in 培训臂首选 `clash-royale`+`boxhead` 且 9 款全扫、正式运行内录制轨迹、单一干净窗完成）。
- **已合入代码与工具（真实落盘，可核对）**：
  - `src/` **32 个模块目录全部合入**（递归共 **114 个 `.mjs`**，扫描 **0 个 `node:` 导入**）：早期 26 个（`ir`、`ir-loader`、`package-validator`、`runtime`、`lk2`、`lk2-pool`、`layout-l2`、`layout-scheduler`、`field-mapper`、`text-l1`、`font-shaper-rs`、`text-pack`、`transition`、`reconcile`、`reconcile-ir`、`dom-bridge`、`event-geometry`、`scroll-controller`、`template-matcher`、`render-plan`、`scene-assembler`、`gpu-uploader`、`perf-gate`、`fallback-policy`、`contracts`、`viewport-env`）+ M88 的 **`opt-in`** + `294d0bc` 后新增的 **`font-authority`**（M100，merge `abaca6a`，5 文件，统一字体度量权威源）、**`ir-wx`**（M97，merge `b102cc2`，2 文件，零 `TextDecoder` UTF-16 字符串池读取）与 **`fragment-pipeline`**（M98，merge `1faca15`，3 文件，统一片段更新调度管线）+ 后继批次新增 **`layout-l2-own`**、**`platform`**（含 `wx/` 子目录）。其中 `runtime` 8 文件、`font-shaper-rs` 3 文件，`render-plan` 含 M95 `soa/` 子目录 4 文件共 **8 文件**，`fallback-policy` 含 M82 `circuit/` 子目录 2 文件共 **5 文件**；`dom-bridge` 已含 **M106**（merge `44c2660`）Chromium 140 P0 语义修复与 **M348**（merge `462d018b`）同值宿主存储写回 / class `_classAttr` 双轨 / 单条 class MO 记录，`reconcile` 已含 **M107**（merge `a81c958`）HTML5 换行/注释/游离 `</p>` 保真，`perf-gate` 已含 **M111**（merge `8523fc0`）`outerMeta` 交叉核验与硬门防篡改，`kernel/session.mjs` 已含 **M110**（merge `381131e`）外部 key 隔离与原子性及 **M331**（merge `0fbe2f09`，PR #106）样式记录/缓冲冷编码优化。
  - `tools/` **36 个工具目录合入**：早期 22 个（`m0`、`m0b`、`m1`、`harness`、`compiler`、`bench-baseline`（M34+M83 v2 探针 + **M105** 去 `D:/` 硬编码 + 内置冻结基线）、`mountir`（M35+M78）、`repro`、`pixel-gates`、`golden-compare`、`state-baker`、`lk2-baker`、`font-baker`、`text-batch`、`aot-bundler`（M70 + **M89 `conditional-fragments.mjs`**）、`css-state-compiler`、`ms1`、`remote-verify`、`wx-package-gate`、`safety-audit`、`text-pixel-gate`、`rust-font-baker`）+ `294d0bc` 后新增 5 个（**`gl-gate`** M101、**`dom-p0-verify`** M102、**`hotpath-audit`** M103、**`wx-ir-audit`** M97、**`fragment-replay`** M98）+ 后继批次新增 9 个（**`m2`**、**`m3`**、**`wx-build`**、**`gpu-uploader-verify`**、**`wx-evidence-prep`**、**`pr-gate`**、**`opt-in-planner`**、**`aot-baseline`**、**`font-authority-verify`**）。本批（`cf6c0de7` → `18d1ef92`）在既有 `m1`/`m2`/`mountir` 内加文件（`tools/m1/official-golden-capture.mjs`、`formal-bundle-assembly.mjs`，`tools/m2/formal-gate-schema/evaluator/producer.mjs`、`cold-deck-timing.mjs`、`optin-arm.mjs`、`local-dual-run.mjs`、`produce-formal-gate-report.mjs`，`tools/mountir/m1-gl-scroll-arms.mjs`；工具目录数未变）；**本批（`18d1ef92` → `0b8328b1`，PR #118–#132）** 仍在既有 `m2`/`dom-p0-verify` 内加/改文件（`tools/m2/pageerror-formal.mjs`、`circuit-drill-browser.mjs`、`formal-trajectories.mjs`、`formal-trajectories-smoke.mjs`、`formal-bundle-assembly.mjs`、`pageerror-collect.mjs`、`audit-bundle-binding.mjs`、`formal-window-orchestrator.mjs`；M348 更新 `tools/dom-p0-verify/{bridge-backends,findings,host-adapter,pure-mo,serializer}.mjs`；M352 更新 `tools/m2/circuit-drill.mjs`；M361 更新 `tools/m2/remote-worker.mjs`/`run-m2-dual.mjs`；M365 更新 `tools/dom-p0-verify/report-md.mjs`；工具目录数仍 36）；**本批（`0b8328b1` → `ba2ea37f`，PR #133–#145）** 仍在既有 `m1`/`m2` 内加/改文件：M364 增 `tools/m2/formal-window-drivers.mjs`、M368 增 `tools/m2/local-sweep.mjs`、M369 增 `tools/m1/formal-window-orchestrator.mjs`、M370 增 `tools/m2/assemble-formal-bundle.mjs`、M373 增 `tools/m1/formal-window-drivers.mjs`、M374 增 `tools/m1/official-golden-metrics.mjs`；M367/M371 改 `tools/m2/optin-arm.mjs`（M371 另改 `tools/m2/local-dual-run.mjs`）、M372 改 `tools/m2/trajectories.mjs`/`local-sweep.mjs`；M376 仅加测试、M377 仅改 `docs/12`+`AGENTS.md`；工具目录数仍 36）。
  - **Rust 自有 crate（两个均已合入主干）**：`crates/audit-font-shaper/`（M72，merge `d359d8e`，`dist/audit_font_shaper.wasm` 当前 **120,527 B**、SHA-256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`；M72 交付时点为 105,858 B）+ `src/font-shaper-rs/`；`crates/audit-layout-kernel/`（M71，merge `142a554`，`dist/audit_layout_kernel.wasm` 当前 **525,322 B**、SHA-256 `ff2d5bc58ca4c49266d99861119f3525e61639c009ce4c5e27c70ade27efc23d`，经 M267→M285→M306→M314→**M337（PR #107，536,976 B / `f41c2ac7…8e14`）→M342（PR #114，531,906 B / `c4fe76d1…6ca8`）→M351（PR #119，530,888 B / `37c1a16e…e9cf`）→M355（PR #127，530,643 B / `26c4d4be…20ac`）→M363（PR #139）** 多轮收缩更新（530,643 B 为 M355–M362 时点值、531,906 B 为 M342–M349 时点值、530,888 B 为 M351–M359 时点值、536,976 B 为 M337 中间值、565,236 B / `223ba4bb…7866` 为 M314–M341 时点值、575,947 B / `fd143c86…ac82` 为 M306 时点值、584,723 B / `cb125300…53f` 为 M285 时点值、573,656 B 为 M306-R1 已证伪中间值、565,141 B 为 M314-R1 已证伪中间值），exports 23 / imports 0 不变；M71 交付时点为 677,514 B / `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`）与 browser-safe 绑定 `kernel/session.mjs`，并已由 **M78** 接入 `prototypes/mountir`、由 **M95**（merge `3574951`）在 `src/render-plan/soa/` 提供 SoA→实例池/绘制计划桥。
  - `prototypes/` **4 个目录**（`batch`、`mountir`、`pixel-gates`、`text-batch`）；`reports/` **23 个报告目录**（原 16 个 + **`gl-gate`**（M101）、**`dom-p0`**（M102）、**`hotpath-audit`**（M103）+ 后继批次 `aot-baseline`、`gpu-uploader`、`wx-evidence-prep`、`wx-package-gate` 4 个；本批无新入库报告）；`test/` 下 **76 个测试子目录** + `smoke.test.mjs`（原 54 个 + `294d0bc` 后 10 个 + 后继批次 `m1-gate`、`m1-interactions`、`m2`、`m3`、`platform-wx`、`pr-gate`、`layout-l2-own`、`font-authority-verify`、`opt-in-planner`、`aot-baseline`、`gpu-uploader-verify`、`wx-evidence-prep` 12 个；至 `ba2ea37f` 测试文件总数 **478 个 `.test.mjs`**，见 `docs/11` §14.65 D）。
  - **公开仓 `Fzcpp/audit` 状态（带 token GitHub API 于本次核对时点实查）**：`Fzcpp/audit` `main` HEAD = **`6b28369f66e65b600205b59ae9f536ca7c7f7e65`**（PR #144 merge，2026-12-26T00:20:22Z；PR #133–#144 全 `merged=true`、`base=main`、`commits=1`，各 head 的 `scope-guard`/`directed-tests` 均 `success`；**PR #145（M373）`state=open`、`merged=false`（head `e8793ab6`、双检查 `success`、head tree `e5546b10` 同 `ba2ea37f:audit`）**，是当前唯一 open PR；PR #133–#137 依次为 M364/M367/M368/M369/M366 docs，PR #138–#144 依次为 M371/M363/M372/M370/M376/M374/M377）。内层仓 `main` HEAD 同为 `6b28369f`，其 tree `ebdf16c804e8857edf34e5a30f2f885d02550912` 与 `68e153c9:audit` 子树 tree **相同**（两轨在公开快照上等价；Tower `ba2ea37f:audit` tree `e5546b10` 含 M373 尚未进远端）；落笔快照 `0b8328b1` 时点远端/内层为 `236ea2ee`（PR #132，tree `036b9c34…` 同 `0b8328b1:audit`），历史内层 `main` `a9f31450`（PR #134，tree `45f5bb4a…` 同 `6598eb63:audit`）、`a9fda8f5`（tree `941ddb9f…` 同 `18d1ef92:audit`）、`6164f208`（tree `a06f4987…` 同 `14d39c92:audit`）、`848199f0`（tree `ccdb20fc…` 同 `0ab14453:audit`）与历史远端 HEAD `2f0ac2e3`（含 M98）、`a9a6f101`（含 M105+M111，tree `4b257492…` 同 `bcdcf77:audit`，1843 tests 口径）保留为历史快照。**交卷前终查补注（08:3x +0800 实查）**：PR #145（M373）已于 `2026-12-26T00:26:48Z` 合并（merge `0726ddb7`）、PR #146（M375）已于 `00:31:30Z` 合并（merge `9bf3df32`），远端/内层 `main` 已推进至 `9bf3df32`（tree `afa49415` 同 `41115701:audit`）；PR #147（M382）与 #148（M380）仍 `state=open`（双检查 `success`，#149/#150 为 404）；Tower `7882e66e:audit` tree `20a199a6` 领先远端 M382+M380 两个合入。
  - **`audit-lab/` 看板状态（API 实查）**：远端 `Fzcpp/audit-lab` `main` HEAD 为 **`74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**，`data/report.json` 含 **13 条 `experiments`**（原 8 条 + 新增收录的 M102 `dom-p0-bridge-diff`、M101 `gl-counter-gate-verify`、M51 `lk2-prebake-sections`、M50 `state-patches-bake`、M56 `font-bake-metrics` 共 5 条，`status` 全为 `prototype-measured`；其中新增 5 条与原 `divergences-live-results` 共 6 条无 `phase` 字段）。根仓 `Fzcpp/lowpoly-game` 已通过 **PR #37**（`main` HEAD `6c5d70d452d42fcf6df56fca94d384b8254173e6`，早期 PR #35/#36 保留为历史）把 `games/audit-lab` gitlink 推进至 **`74f92a9`**（线上 `https://fzcpp.github.io/lowpoly-game/#/game/audit-lab`，本纯文档任务未开浏览器看线上部署页面）。`tower-base` 亦已通过 `7326805` 镜像了这 5 个新实验源与 13 条实验数据。`phases` 仍为 `M0a status=done`（无 `evidenceStatus`），`M0b`/`M1` 为 `status=pending` 且 `evidenceStatus="measured"`，`M2`/`M3` 为 `status=pending`（无 `evidenceStatus` 字段）。
- **MS1 收口与后续合入（全部经 Tower 独立评审后 merge）**：MS1 批次 M71–M76 与 M77–M96/M88（至 `294d0bc`）均已合入。正式六道闸报告 `reports/ms1/ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md` 是 **`142a554` 时点**生成的快照：**闸 1 `pass`（当时扫描 84 文件）、闸 2 `pass`（当时 8 文件 33/33/0/0）、闸 3 `pass`（`l2Mode=real-lk2`，场景 A/B/C/D 全过）、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`、闸 6 `pass`（`unexpectedCount=0`）**；`node --test test/ms1/*.test.mjs` 仍保持 **10 pass / 0 fail / 0 skip**。`cf6c0de7..18d1ef92` 新合入批次（`--first-parent` 12 个 merge commit + 0 非 merge）：M331（`0fbe2f09`，PR #106）、M337（`ae27f06c`，PR #107）、M336（`f7dc592c`，PR #108）、M339（`9b939218`，PR #109）、M341 docs（`168e818b`，PR #110）、M344（`74b3f6b3`，PR #111）、M335（`9186ba6b`，PR #112）、M346（`d34bad0c`，PR #113）、M342（`d72a87f5`，PR #114）、M345（`f33e3ff1`，PR #115）、M343（`ecf24c22`，PR #116）、M347（`18d1ef92`，PR #117）；明细见 [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) §7.21 与 [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) §14.63（更早的 `294d0bc..381131e` 与 `d12be51` 快照见 `11` §14.20–§14.35）。**本批新增合入（`18d1ef92..0b8328b1`，`--first-parent` 15 个 merge commit + 0 非 merge）**：M349（`b5543a78`，PR #118）、M351（`f446a605`，PR #119）、M352（`e872a83e`，PR #120）、M348（`462d018b`，PR #121）、M350（`07efe7ca`，PR #122）、M353 docs（`d30d5a4a`，PR #123）、M354（`ac6bd289`，PR #124）、M356（`c34cf9d3`，PR #125）、M359（`e0c6603c`，PR #126）、M355（`66ea6bdf`，PR #127）、M360（`91d1a89c`，PR #128）、M362（`c34eec2f`，PR #129）、M358（`14d39c92`，PR #130）、M361（`0ab14453`，PR #131）、M365（`0b8328b1`，PR #132）；明细见 `09` §7.22 与 `11` §14.64。**未合入/在途如实登记（落笔快照 `0b8328b1` 时点，07:40）**：M357 已于 07:31:48 +0800 被 tower `abandoned`（tip `49aeae40`），由 M367（当时 active，接管分支尖 `5109bde0`）接续；M364 completed 待评审（分支尖 `0a277f45`，3 文件 +4,020）；M363/M368/M369 当时无新提交；**M326 L3 微信开发者工具仍为登录过期 blocker**（`loginExpired:true`，EV-WASM-01/EV-FONT-01 pending，需用户扫码登录后重跑）。**交卷前终查补注（07:48 +0800 实查）**：tower-base 已再前进至 `6598eb63`——M364 **已合入** `97c4fb03`（07:43:26，PR #133 merge `16949ca8`，tree `24763580`），M367 **已合入** `6598eb63`（07:46:05，PR #134 merge `a9f31450`，tree `45f5bb4a`）；**M368** completed（4/4，尖 `39dd6f62`，2 文件 +2,860，未合入待评审）、**M369** completed（4/4，尖 `032ba76f`，2 文件 +4,299，未合入待评审）、**M370/M371/M363** active（尖停 `97c4fb03`/`6598eb63`/`66ea6bdf`，无新提交）；本文全量与定向实测数字绑定 `0b8328b1` 快照（详见 `11` §14.64 E 补注）。**本批新增合入（`082d1fd8..ba2ea37f`，`--first-parent` 8 个 merge commit + 0 非 merge）**：M371（`65fd25ba`，PR #138）、M363（`5252dfa0`，PR #139）、M372（`eae0f3f9`，PR #140）、M370（`bb3790e6`，PR #141）、M376（`c90a69b1`，PR #142）、M374（`ab168f31`，PR #143）、M377（`68e153c9`，PR #144）、M373（`ba2ea37f`，PR #145 仍 open）；基点 `082d1fd8` 之前 `0b8328b1..082d1fd8` 另并入 M364 `97c4fb03`（PR #133）、M367 `6598eb63`（PR #134）、M368 `6f5e6a01`（PR #135）、M369 `a6084b8f`（PR #136）与 M366 docs `082d1fd8`（PR #137）。**未合入/在途如实登记（落笔快照 `ba2ea37f` 时点）**：**M375** completed 未合入（分支尖 `a7bffb76`，Rust scope）；**M378/M379/M380/M382** active 无新提交；**M373** 仅 tower-base 已合入、公开 PR #145 待合并；**M326 L3 微信开发者工具仍为登录过期 blocker**（`loginExpired:true`，EV-WASM-01/EV-FONT-01 pending，需用户扫码登录后重跑）。明细见 `09` §7.23 与 `11` §14.65。**交卷前终查补注（08:3x +0800 实查）**：落笔后 tower-base 又合入 M375 `41115701`（PR #146，wasm 525,322→524,588 B）、M382 `bd70dffc`（PR #147 open）、M380 `7882e66e`（PR #148 open），当前 `tower-base = 7882e66e`；M378 completed（尖 `0b447bab`）、M379 completed（尖 `32dab01a`）均未合入；M383/M384/M385 active 无新提交；PR #145（M373）与 #146（M375）已合并，远端/内层 `main` = `9bf3df32`。
- **硬门真实结论（六道闸 pass、纯 Node 对拍、白名单像素门 ≠ M0b/M1/M2/M3 整体硬门全过）**：
  - **M0b**：**M0a 与 M0b-① 已完成**（M0a 静态扫描；M0b-① M19 原版 DOM 采样 clash 18/18、boxhead 15/15 PASS）。**M0b-② 正式干净窗已由 attempt-5 达成**：M232/M233 于 2026-12-25 产出 attempt-5 `windowValid=true`（`EXIT=0`、`probesPass=true`、`inLockPostDriftRatio=1.1346`、`outerPostDriftRatio=0.9891`、`maxLoadPctObserved=8.47%`、`foreignChromeMax=0`、`lockReleased=true`、`pageErrorsTotal=0`；`reports/baseline/m0b-clean-window-attempt-5-formal.json`、`outerMeta-attempt-5.json` 归档，`evaluateCleanWindow` 24/24 checks 全 true），为唯一正式干净窗；M34 两次正式窗均 `windowValid=false`（历史参考中位 `76.85/54.5/29.65/31.25ms` 不作基线，账本原样保留）；M83 改了吞吐探针方法（`segmented-median-v2`）、M231 改全新短生命周期 CPU 探针子进程，**±25% / 负载 <60% 硬门零放宽**。
  - **M1**：**M1 整体硬门未达标**。M47 `irOriginal` DPR2 `irVsOld` 仍 FAIL（`delta>4=24331`、`maxDelta=215`）；M90 白名单 4 场景文字像素参考环境 24/24 PASS 但非全场景/正式窗；M315 后 DPR2 `ink` 0.517（残差 0.017）仍红，M318 native 页 1:1 栅格后 dom-mirror 参考窗 `vsChrome` 全项过门（DPR2 `ink` 0.517→0.085、M312 后 `blob` 0/0）为**参考窗证据，非 official golden、非正式窗**；M313/M316 安静窗冷挂载保守 `coldSyncMs` **46.1–48.8ms** 仍 ≈2.3–2.4× 门且 `windowValid=false`，≤20ms 未达标。**本批新增工具/语言证据**：**M331** kernel session 样式记录/缓冲冷编码（纯 Node 交错 `writeStyleBuffer` 2.78→1.45ms，浏览器未测）；**M337/M342** 两次 wasm touched codesize 收缩（565,236→536,976→**531,906 B**，241-node touched codesize 483,264→418,164 B、`layout_box_inner` 81,268→35,712 B，布局输出 hash 不变）不换算为浏览器时延；**M336** 把 glDraw uiPass/scroll backdrop-split 臂接入 mountir bundle，但仅 `battleNoBackdrop` 可测（参考窗 1；其余 3 档与 live/prebaked backdrop 恒 `null`+not-measured，`windowValid=false`）；**M335** 交付 official golden 采集工具（gitignored `out/` 参考语料 `corpusHash 891540ad…`，原版屏≠mountIR preset 1:1、DPR2 682×1477、`windowValid=false`）；**M345** adapter/schema/producer/evaluator 全链强制 `goldenKind==='official-golden'`（拒绝 dom-mirror）；**M347** 交付 `audit-m1-bundle-assembly/1` 装配层；**本批** M351/M355 两轮 wasm touched 收缩（531,906→530,888→530,643 B）之后，**M363（PR #139）** 再做 `audit_abi` 冷 outlining 与局部排序，wasm **530,643→525,322 B**（`ff2d5bc5…c23d`，touched codesize 声明 352,904→329,108 B，241-box hash 不变，不换算为浏览器时延）；M350/M358 交付正式 P0 轨迹与单臂本机参考 smoke（boxhead 19/19 过、clash-royale 1 项 paired-touch travel fail-closed，`ok=false`，非正式窗）；**本批（`082d1fd8..ba2ea37f`）** M369 交付 M1 单窗编排器（默认 dry-run）、M373 交付 M1 formal window 9 驱动默认绑定（tower `ba2ea37f`，PR #145 open）、M374 交付 official golden → vsChrome 纯 Node 指标桥（冻结阈值、合成 RGBA 测试）；上述均未在正式干净窗复测；**交卷前终查补注**：落笔后 M375（PR #146）已合入并再缩 wasm 525,322→524,588 B（`54d657b1…b6b2`，hygiene pin 同步），M382（PR #147 open）把 M374 指标桥接入 M373 vsChrome 驱动，M380（PR #148 open）交付 M1 bundle assembly CLI，M378/M379 completed 未合入；均未在正式干净窗复测。完整 `mountIR` 正式 `windowValid=true` 窗冷挂载 `frameMs ≤20ms`、official golden `vsChrome` 正式门、全场景 Chrome DOM 盒 ≤0.5px 与像素门、真游戏 GL 四档计数与含 backdrop 滚动 `drawMs` 均未达标/未验（`reports/` 无 `audit-m1-formal-gate-report/1`）。
  - **M2**：**M2 整体硬门未达标**。**M102** 交付 DOM 桥 P0 差分 harness（146 例，非计时窗；历史入库基线 `pure-js` 117/146、`dom-adapter` 121/146，`selfCheck.gatesPassed=true`，负对照 3/3 检出）；M106/M107 合入后 `pure-js` 本地重放达 **134/146**（`d12be51` 后；原 117 均零退化）；**M348 已合入（PR #121，离线重放对存储 Chromium 140 oracle 146/146，含 M116 报告 12 项 mismatch 全部转 match）**，**M365 已合入（PR #132）** 以官方工具远程 Chromium 140 重跑刷新 `reports/dom-p0/dom-p0-results.json` 与报告：**`pure-js-bridge-core` 146/146（100%）**、**`bridge-over-dom-adapter` 139/146（95.21%，7 项披露残差 `cl-004`/`cl-005`/`cl-012`/`cl-013`/`cl-014`/`cl-017`/`html-026`；findings 3 条 `D-ATTR-01`/`D-CL-01`/`D-HTML-05` 仅该臂）**；仍属**组件级合成差分计划**（部分类别 `compareMo=false`、`coal-*` 由 harness 编排），**非真游戏 Chrome 双跑、不等同 M2 P0 100% 硬门**。**M310** 远程 sweep 报 9/9 原生确定与桥臂一致、`pageErrors=0`（远程报告口径，非正式窗）。**M2 正式门工具链合入**：**M339** `audit-m2-formal-gate-report/1` schema + fail-closed evaluator（15 门、阈值 `20/25`、`40/50` 锁定、`evaluateCleanWindow` 重算 outerMeta）；**M344** 冷卡组计时臂 harness（ABBA、双口径、outerMeta 消费，不启 Chrome）；**M346** M2 producer + CLI（退出 0/1/2、默认拒写 `reports/`）；**M343** opt-in 双臂驱动 + 本地 ABBA runner（默认 seed 1592594996、不触 `chrome.lock`）；**M340** 纯 Node 熔断负例 drill（§7.20）；**本批新增**：**M349** pageerror 正式节构建器、**M350** 正式 P0 轨迹套件（`cr-60s-full-flow`/`boxhead-menu-and-hud`）、**M352** 真浏览器熔断负例驱动（仅假浏览器单测 19 项，真实 Chrome 未落盘）、**M354** `audit-m2-bundle-assembly/1` 装配、**M356** pageerror 四通道采集器、**M359** audit bundle 指纹绑定、**M360** 单窗运行编排器（10 阶段/6 驱动，默认 dry-run）、**M361** 采集器接入 remote-worker 与暂存闭包、**M358** M350 本机 Chrome 参考 smoke（`ok=false`：boxhead 19/19 过、clash-royale 17/18，`cr-deck-travel-touch` 单臂不可测 fail-closed，非正式窗）；M364 默认驱动绑定在落笔时在途、交卷前终查已合入（`97c4fb03` / PR #133，详见交卷前终查补注）；**本批（`082d1fd8..ba2ea37f`）新增**：**M368** 本地 9 款 pageerror sweep runner（PR #135，`local-sweep.mjs`，1 槽 rename 释放、不触 `chrome.lock`、只写 `out/`）、**M367** opt-in P0 projection 形式记账（PR #134）、**M370** formal bundle assembly CLI（PR #141，`assemble-formal-bundle.mjs`，退出 0/1/2、默认拒写 `reports/`）、**M371** pageerror 采集器接入 local dual-run 与 optin-arm（PR #138）、**M372** sweep-safe boxhead stage-lock / crossy-road exit 轨迹（PR #140）、**M376** wrapper outerMeta 三方校验一致性测试（PR #142）；均纯 Node/注入测试，未启真实 Chrome 正式窗。ADR-024 四裁决在案；**单一干净窗的正式门报告仍未跑出**（`reports/` 无 `audit-m2-formal-gate-report/1`）。真游戏 Chrome 同源码双跑 P0 100%、`windowValid=true` 冷卡组 `frameMs ≤20–25ms` / `wallToSettled ≤40–50ms`、IR 臂 9 款 `pageerror=0` 均未验。
  - **M3**：**M3 未开始正式验收**。**M85** wx 包体 fail 级检查工具（39/39）、**M97** `src/ir-wx` 零 `TextDecoder` 池读取（13/13）/`tools/wx-ir-audit` AST 审计（26/26）、**M296** L4 探针/矩阵模板（恒 pending，`tools/m3/check-l4.mjs`）已合入，但全部是纯 Node/Web 目录试算与模板。**M326（merged survey）确认 L3 仍被微信开发者工具登录过期阻塞**：wechatide 通道 connected 但 `loginExpired:true`、`loginUser:none`（同 M288 R2 `APPID_ERROR`），未强开模拟器；`EV-WASM-01`/`EV-FONT-01` 仍 pending，`EV-CANVAS2D-01` 仅 M288-R1 窄面覆盖；用户需在微信开发者工具扫码登录后重跑 `l3-m326.ps1`。9 款真 wx 分包构建、模拟器与**真机用户亲验**四层证据未做。

各阶段核心门槛速览（完整精确数字与判定口径以 `00` §4 与 `06` 为准，严禁混用）：

| 阶段 | 核心判定 | 当前状态（写实口径） |
|---|---|---|
| M0a | 4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`）Top-50 **源码模板 ID** 覆盖估算：≥60% 继续组件 IR；<50% 收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；50–60% 灰区交 Chief/用户裁决 | **静态扫描已完成并合入**：最保守权重 Top-50 覆盖 100%（≥60% 门静态通过，组数 ≤50 有饱和警示，合并池非饱和最保守 Top-10 58.82%），结合 M0b 采样继续组件 IR |
| M0b | ① 原版游戏运行时 DOM 采样归因；② 在 `c8b2f04` 干净窗（`windowValid=true`）重测 `#254` 后四块切屏五元组账本、滚动基线、真实 GL 计数与系统字体指纹抽样耗时 | ① **M19 DOM 采样已完成**（clash 18/18、boxhead 15/15 PASS，非计时窗）；② **M0b-② 正式干净窗已由 attempt-5 达成**（`windowValid=true`，`evaluateCleanWindow` 24/24 checks 全 true，为唯一正式干净窗；M34 两次 `windowValid=false` 保留为无效窗；M83/M231 改探针方法、±25%/<60% 硬门零放宽） |
| M1 | 显式 `mountIR` 原型：冷挂载峰值 `frameMs` ≤20ms；定宽数值 HUD L1 更新 `kernel_step`=0、`measureText`=0、单槽 JS ≤0.05ms；DPR 1/2 双测、盒 ≤0.5px、`inkMassMax=0.15` 不放宽、内部两臂停稳 `delta>4=0`/`maxDelta≤2`；真实 GL draw 计数（剔除 Three）与 CPU `drawMs` 门全过 | **整体未达标（局部模块/工具证据增强，硬门缺口未变）**：M47 `irOriginal` DPR2 `irVsOld` FAIL；M90 白名单 4 场景 24/24 PASS 但非全场景/正式窗；M318 dom-mirror 参考窗 `vsChrome` 全项过门为参考窗证据；M313/M316 冷挂载保守 46.1–48.8ms 未达 ≤20ms；M100/M101/M111 边界同前；**本批** M331 纯 Node 冷编码、M337/M342/M351/M355 wasm touched 收缩（531,906→530,888→530,643 B）、M336 glDraw/scroll 臂仅 `battleNoBackdrop` 可测、M335 official golden 采集工具（gitignored 参考语料）、M345 强制 official-golden、M347 bundle 装配层、M350/M358 正式轨迹 + 本机单臂参考 smoke（非正式窗、1 项 paired-travel fail-closed）、**本批 M363 wasm 525,322 B（PR #139）、M369 M1 单窗编排器、M373 M1 默认驱动绑定（PR #145 open）、M374 official-golden 指标桥（合成 RGBA 测试）**均**未在正式干净窗复测**，`reports/` 无 `audit-m1-formal-gate-report/1`；交卷前终查补注：M375（PR #146）已合入并再缩 wasm 至 524,588 B（`54d657b1…b6b2`），M382/M380 仍 PR #147/#148 open |
| M2 | 真游戏 opt-in（首选 `clash-royale`+`boxhead`，备选 `brick-breaker`）：`windowValid=true` 下冷卡组峰值 `frameMs` ≤20–25ms 且点击→完整上屏总墙钟 ≤40–50ms（同报）；对 Chrome 同源码 P0 行为对拍 100%；9 款巡检 `pageerror=0`；L3 熔断（同组件 1 秒 >5 次钉至离屏）与 O(变更槽数) 探测生效 | **工具、管理与组件级局部修复已合入，真游戏接入验收未做、硬门未达标**：M88/M81/M77/M86/M82 已合入；M102 DOM P0 harness 基线 `pure-js` 117/146、`dom-adapter` 121/146，M106/M107 合入后 `pure-js` 本地重放 **134/146**（`d12be51` 后）；**M348/M365 合入后入库报告 `pure-js-bridge-core` 146/146（100%）、`bridge-over-dom-adapter` 139/146（7 残差披露）**——组件级合成差分，非真游戏双跑；M310 远程 sweep 9/9 报告口径；**本批** M339 schema/evaluator（15 门）、M344 冷卡组计时臂、M346 producer+CLI、M343 opt-in 双臂+ABBA runner、M349 pageerror 正式节、M350 正式轨迹、M352 熔断驱动（假浏览器单测）、M354 bundle 装配、M356 四通道采集器、M359 bundle 指纹绑定、M360 单窗编排器、M361 采集器接入 remote-worker 合入（纯 Node/纯 JS），M364 默认驱动绑定落笔后在交卷前终查已合入（`97c4fb03`）；**本批再合入** M367 P0 projection 记账、M368 本地 9 款 sweep runner、M370 formal bundle CLI、M371 采集器接 local dual-run/optin-arm、M372 sweep-safe 轨迹、M376 wrapper outerMeta 一致性测试；ADR-024 四裁决在案，**单一干净窗正式门未跑**（无 `audit-m2-formal-gate-report/1`）；真游戏 Chrome P0 100%、`windowValid=true` 冷卡组计时与 IR 臂 9 款 `pageerror=0` 未验 |

## 2. 实测快照速览

以下数字全部来自本仓 `reports/` 下已落盘报告的实测结果。阅读与引用时必须连同「证据性质」一栏一起理解，严禁跨口径顶替。

### 2.1 M0a 静态模板覆盖扫描（`reports/m0a/`，纯静态估算【估算/推断】）

- 扫描 4 款 M0a 游戏源码（不启动浏览器）：共 **47 个 `innerHTML` 赋值点** = **21 个空串清空 + 25 个可静态还原模板 + 1 个非字面量**；还原出 **45 个源码模板片段**（含 **14 个循环子模板**；源码模板组数：clash **11** / boxhead **24** / brick-breaker **8** / sheep-sheep **2**）。
- 最保守权重口径覆盖率：**Top-10 = 58.82%、Top-20 = 76.47%、Top-50 = 100%**。按 M0a 硬门关注的 **Top-50 ≥60%** 判据，4 款游戏均静态支持继续走组件 IR 路线。
- 注意口径：这是**离线源码静态覆盖估算**（最保守权重），不是运行时逐帧 DOM 覆盖率，也不是 M0b 干净窗性能收益；运行时真实模板形态归因见下节 M0b。

### 2.2 M0b 原版游戏运行时 DOM 采样（`reports/m0b/`，M19 已合入）

- **环境与证据性质**：Chrome **159.0.8154.113**、视口 **390×844 / DPR=1**、硬件 GPU ANGLE **AMD Radeon D3D11**、原版游戏源码页面（只注入采样探针）。**这是 DOM 功能与写入形态采样，不是持 `chrome.lock` 的 `windowValid=true` 计时窗**，不能用来证明任何 `frameMs` 性能门达标。
- **交互步骤实测结果**【实测】：
  - `clash-royale`：**18/18 步骤全 PASS**（真进卡组、滚动 0→420→1549→0、hover 骷髅兵显示 8 项详情、移出卡组 8→7 / 加回 7→8、筛选法术 3 / 全部 22、预设、进战斗、稳态 10.035s 内 timer 3:00→2:50 且圣水 5→8、暂停恢复并返回标题）；`pageErrors=0`、`consoleErrors=0`。
  - `boxhead`：**15/15 步骤全 PASS**（帮助/设置切 tab/排行榜浮层、进大厅 18 地图、开局 3D HUD、10.043s 内 `pointerTicks=64`、时间 00:00→00:10、`zombies` 0→10 但 `score` 0→0（本段未击杀）、暂停退出返回标题）；`pageerror=0`；`console error` 有 2 条，**全部是本地静态服务 `favicon.ico` 404**，非游戏脚本错误。
- **DOM 写入计数与「同值短路」红利**【实测】：

| 游戏 | `innerHTML`（写入 / 与上次串不同） | `createElement` | `textContent`（写 / 变化） | `classList`（写 / 变化） | `style.setProperty`（写 / 变化） | `setAttribute`（写 / 变化） |
|---|---|---|---|---|---|---|
| clash-royale 全程 | **364 / 328**（含 35 次空串清空） | 357 | **3140 / 67**（unchanged 3073） | **6699 / 126** | **7309 / 650**（其中 `--p` **7230 / 571**） | 231 / 209 |
| boxhead 全程 | **134 / 130**（textOnly 70、emptyClear 10） | 230 | **58 / 38**（unchanged 20） | **82 / 22**（toggle 70/14） | **11 / 5** | 60 / 58 |

  - clash 稳态 10s 段约 **502 帧**内：`--p` 写入 **5020 次仅 505 次变化**、`textContent` 写入 **2008 次仅 13 次变化**、`classList.toggle` 写入 **4518 次 0 变化**——大量写入是同值重复写，**「同值短路」红利巨大**。
  - **口径 caveat（必须随数字引用）**：探针对 `innerHTML` 统计的 `changed` 是「与上一次写入字符串是否相同」，**不是对真实 DOM 子树做 diff 后的变化率**。

- **运行时 `innerHTML` 模板形态归因**【实测】：
  - **clash-royale**：364 次 `innerHTML` 写入中可解析为元素树的 **329 次**（其余 **35 次为空串清空，占 9.62%**，不可解析为子元素树）；可解析部分元素节点权重共 **1901**：
    - `exactComponent`（精确组件模板命中）：**114 次写入（占全部 364 次的 31.32%）/ 228 节点（11.99%）**；
    - `componentExtension`（组件模板 + 条件插值扩展）：**213 次（58.52%）/ 1649 节点（86.74%）**，其中 200 次为条件插值多出同级元素（insertions）、13 次为 `detail-stat` 列表展开；
    - `tagExtension`：**2 次（0.55%）/ 24 节点（1.26%）**（`setCrowns` SVG；`exactTag` 为 0）；
    - **`componentMatched` 合计 = 327 次写入（89.84%）/ 1877 节点（98.74%）**；`anyTemplateMatched` = **329 次写入（90.38%）/ 1901 节点（100.00% 节点权重）**；`unmatched` = **0（0.00%）**。
  - **boxhead**：134 次 `innerHTML` 写入中 **80 次为空串清空或纯文本 `innerHTML`**（**59.70%** 不可解析为子元素树，对这类写入做「子元素模板匹配」本身不适用）；可解析的 **54 次**（节点权重 160）中 `componentMatched` = **54/54（占可解析写入 100%、占可解析节点权重 100%）**，占总写入次数 **40.30%**。看覆盖率必须分清「占总写入」与「占可解析写入」两个分母。
- **L1 / L2 / L3 写入脏级分类**【估算】（基于探针分类规则推算，非直接计时）：
  - clash：总包装写入 **18416** / 实际变化 **2053**：L1 **10449（56.74%）**/ 717 变化（34.92%），L2 **7965（43.25%）**/ 1334（64.98%），L3 仅 **2（0.01%）**（`setCrowns` SVG）。
  - boxhead：总包装写入 **738** / 实际变化 **646**：L1 **69（9.35%）**/ 43（6.66%），L2 **655（88.75%）**/ 589（91.18%），L3 **14（1.90%）**（SVG logo/icon）。
  - 结论指向【估算/推断】：clash 写入次数大头在 L1 属性/变量层（尤其 `--p`），boxhead 写入大头在 L2（样式/类相关变更），后续 L1/L2 优先级与收益估算需结合真实变化率（括号右侧）而非裸写入次数判断。

### 2.3 M21 WebGL2 矢量实例批 A 原型（`reports/m1/`，原型实测，非完整 M1 达标）

- **场景与环境**：390×844 合成夹具（圆角渐变面板、common/rare/epic 三张卡、选中态、进度条、嵌套圆角 `overflow` 裁剪），Chrome 159 headless、AMD Radeon D3D11、DPR 1 / 2 双测。
- **结构**：**32 个固定内容实例槽**（另有 2 个 stencil 模板实例，平面缓冲共 34×208B = **7072 B**）；`VecInstance` stride **208B**（声明 13 个 vec4 实例 attribute + `a_pos` 共 14 个 location，驱动优化后 active attribute **11** 个，`MAX_VERTEX_ATTRIBS=16`）；参数纹理 **32×8 RGBA32F**（初始化 1 次 `texImage2D`，运行期 `texSubImage2D` = **0**）；按内容 intern 的数值 `clipSetId`（夹具 intern 出 clipSetId 0/1/2）驱动硬件 stencil，按 `clipSetId` 邻接分 **3 runs（26 / 3 / 3）**。
- **GL 计数与上传实测**【原型实测】：

| 指标 | DPR=1 | DPR=2 | 判定说明 |
|---|---:|---:|---|
| 每帧 GL draw calls（不含 present） | **6**（数据 instanced draw 3 + stencil 模板 draw 3） | **6**（同左） | 原型自定目标 ≤10 **达成**（不等于 M1 真游戏 draw 门已达成） |
| 每帧 `useProgram` / `bindFramebuffer` / uniform 调用 | **1 / 0 / 0** | **1 / 0 / 0** | 原型场景达标 |
| 稳态无脏时 `bufferSubData` | **0 次 / 0 B** | **0 次 / 0 B** | 无字段变化不上传 |
| 单帧更新（选中卡 1→2 + progress 0.62→0.78） | **7 次 `bufferSubData` / 112 B** | **7 次 / 112 B** | 只传脏 vec4 区间，未整缓冲重传 7072 B |
| 同槽更新 K=200 均摊 JS | **0.1060 ms**（write 0.0515 + submit 0.0545） | **0.1150 ms**（write 0.0530 + submit 0.0620） | **含 instrumentation 计数包装与每次 2 次 `performance.now`**；既不是纯无插桩 L1 计时，数值也**高于 M1 ≤0.05ms 硬门** |
| `maxDelta > 4` 像素占比 | **0.0185%（61 px）** | **0.0066%（87 px）** | 超阈像素比例很小，但**非 0** |
| **`maxDelta`（最大单像素通道差）** | **186** | **166** | **未过像素硬门** |
| blobs / 最大连通块面积 / `diffAny` | 21 / 17 px / 18.16% | 5 / 35 px / 17.90% | 主体接近，但存在局部小区域高对比边缘尖刺 |

- **诚实结论**：M21 证明了「矢量实例批直绘 + 参数纹理 + 数值 `clipSetId` stencil」这条路在 draw 数与上传字节量上的结构性优势；但**像素门未过**（距内部两臂停稳 `delta>4=0` / `maxDelta≤2` 与 Chrome golden 像素门都有差距），局部高对比尖刺原因待专项排查（候选方向：渐变/圆角 AA 公式差异、选中态细节、stencil 二值边缘覆盖），严禁写成「M1 渲染已验收通过」。

### 2.4 四块切屏性能基线口径（`eb90fb9` 历史参照 vs M34 两次无效窗）

- 系列统一账本的四块切屏峰值 `frameMs` **97.5 / 48.6 / 72.0 / 34.2 ms**（冷卡组 / 冷对战 / 稳卡组 / 稳对战）、`Lp` **47.9 / 25.9 / 39.65 / 22.25 ms**、`row.t` **115.7 / 72.7 / 86.95 / 53.35 ms**，测自 **`eb90fb9`（HFLUSH-1 off 臂，`windowValid=true`）**。
- 该账本**早于 #254 `backdrop-filter` 边缘修复（squash `0425afe`）**，而锁定基线 `c8b2f04` 已包含 #254。**M34 已执行两次正式持锁重测并合入报告（`reports/baseline/c8b2f04-four-blocks.json`、`BASELINE-CLEAN-WINDOW-REPORT.md`），但两次 `windowValid` 均为 `false`**（postWindow 宿主探针最大偏差 50.6%/51.2% 超 ±25%，锁外 CPU post/pre 为 0.9636/1.3069，Attempt-1 另有负载 74.64%），按协议已停止重跑且未放宽门。因此在拿到正式 `windowValid=true` 报告前，四块切屏数字一律标注为「**历史 `eb90fb9` 参照账本**」，M34 Attempt-2 的参考中位 `frameMs` **76.85 / 54.5 / 29.65 / 31.25 ms** 必须标注「**M34 `windowValid=false` 无效窗参考值**」且不得当基线（M34 真实鼠标 `pointerUpSyncMs` 169.25ms 计入 `row.t` 不计入峰值 `frameMs`，与历史 `dispatchEvent` 口径不同）。脏窗 26.1fps（`preChromeCount=16`）永远不作基线。

### 2.5 MS1 阶段已合入报告速览（详细数字与边界见 `11` §6～§13；`142a554` 后批次见 §2.6 与 `11` §14）

| 报告目录（相对 `audit/`） | 来源 | 核心实测结论【报告实测 / 代码实证】 | 适用边界 |
|---|---|---|---|
| `reports/divergences/`（`results.json`、`DIVERGENCES-LIVE-REPORT.md`） | M29+M33 | Chrome 原生页内 **93/93** 通过；typora 页内 confirmed **52** 条（A1～A8 为 12/0/6/13/15/5/1/0）；外部同口径探针 confirmed **31**/33（另 2 条 `diagnosticsOnly`）；A2/A8 页内两侧过但外部像素/trace 探针确认缺陷，8 组全部获动态证据 | Linux Chromium 140（SwiftShader）800×700 DPR1 对 typora 基线的缺陷对照，不是 audit 引擎 P0 验收 |
| `reports/pixel-gates/`（`pixel-gates-results.json`、`updated/`、`PIXEL-GATES-REPORT.md`） | M47 | 对齐模板臂 `irAlignedTemplate` 双 DPR、base/updated 官方 `vsChrome` `paint=0/blob=0/maxBoxDelta=0` 且 `irVsOld` `delta>4=0/maxDelta=0/diffPixels=0` 全 PASS，draw=6、`useProgram=1` 不变；基线 `oldPipeline` 对 Chrome 自身未涂白 `maxDelta` 也是 215（stencil 硬切 vs Skia 连续 AA 固有差，官方按涂白后 `paint`/`blob` 判） | 无文本合成夹具（`ink`/`inkMass` 为 `notApplicable`），非完整 `mountIR` 正式窗像素验收 |
| `reports/golden-selftest/`（`official-cache-replay.json`、`remote-results.json`） | M57 | 官方 `render-golden` 口径判定器：官方留存缓存回放 **164/164** 指标与 verdict 全一致；远端同环境 Chromium 140 正例 3/3 PASS、负例 **15/15（100%）拒绝**（0.5px 严盒容差、阈值锁死不可放宽）；附带证实官方 `conformance-typora.mjs` 传无 `textRects` 的 runtime 表导致 `ink` 恒 0（164/164 `shiftWorst=0`） | 远端 golden 在同机 Linux Chromium 自采（H3：不跨 Windows/Linux 字体环境混用 golden） |
| `reports/mountir/`（`mountir-results.json`、`MOUNTIR-PROTOTYPE-REPORT.md`） | M35 | 经 M27 真 AIR1 装载（11 模板/28 槽）；非独占参考窗 HUD L1 burst `measureText=0`、`kernel_step=0`（原型不加载布局内核），K=100 摊销 mean 0.00100/0.00143ms；冷挂载 `syncMs` 中位 DPR1 23.7ms / DPR2 18.3ms | 腾讯云非独占参考窗（`chromeLockHeld=false`），`syncMs` 波动跨 20ms，未做 Chrome 像素 golden 对拍，非 M1 达标 |
| `reports/state-patches/`（`state-patches-results.json`、`STATE-PATCHES-REPORT.md`） | M50 | 幂等全集覆盖补丁：5 夹具 60 组合、25,000 随机序列（136,480 次应用）0 失配，Chrome 反向自检 60/60（416 字段 <1e-4）100%，16B 热路径与 M14 60,000 对逐字节相等；M50 R2 独立评审另做 **200 万**条随机序列（含 100 万 B→A 链）三路径逐字节全等 | `box-shadow`/`background-image`/`filter` 参数行等在 `skippedProperties` 中明示未覆盖；评审压测数与报告 JSON 字段分开引用 |
| 自有 Rust crate（无浏览器报告，见 `crates/` 与 `src/font-shaper-rs`） | M72（已合入 merge `d359d8e`）/ M71（已合入主干 merge `142a554`，分支最终提交 `25fd181`） | M72：`cargo test --offline` **7 passed / 0 failed**、Node wasm 测试 **7 pass / 0 fail / 0 skip**（只读 `arial.ttf`/`segoeui.ttf`/`msyh.ttc` 实测非 skip），wasm 当前为 **120,527 B**（SHA-256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`；105,858 B 为 M72 交付时点值）；M71：`cargo test --offline` **45 passed / 0 failed**（35 移植单测 + 10 `audit_abi` 单测，临时 `CARGO_TARGET_DIR` 实测并删除），`node --test test/kernel/*.test.mjs` 无外部变量 **24 pass / 0 fail / 0 skip**；历史 12 组盒对拍最大误差 **0.000000px**、1001 盒输出读取微基准从 LKO2 解码 0.2663ms 降至共享 `Float32Array` 直读 0.0236ms（约 11.3x）为分支早期交付时点口径；当前主干 wasm 为 **530,643 B**、SHA-256 `26c4d4bebb57801888668766c39cc99c30474774306888f1104b21a26f3e20ac`（M351 530,888 B / `37c1a16e…e9cf` 与 M355 两轮收缩后；M342 时点 531,906 B / `c4fe76d1…6ca8`、M337 536,976 B / `f41c2ac7…8e14`、M314 时点 565,236 B / `223ba4bb…7866`、M306 时点 575,947 B / `fd143c86…ac82`、M285 时点 584,723 B / `cb125300…53f`、M71 时点 677,514 B / `f43bf2e2…7c6` 保留为历史快照；M337/M342/M351/M355 四轮 `cargo test --offline --locked` 均 63 passed / 0 failed） | 均为纯 Node/`cargo` 无浏览器证据；两个 crate 均已合入主干并纳入闸 2（闸 2 逐文件测试合计 **33 pass / 0 fail / 0 skipped**）；尚未接入浏览器 `mountIR` 做正式窗端到端验收 |
| `reports/ms1/`（`ms1-audit-results.json`、`MS1-AUDIT-REPORT.md`） | M73（merge `7cc4dcb`；**M76** merge `16e6763` 在 `142a554` 基点重跑生成） | 六道闸状态：闸 1 **pass**（`142a554` 时点 `src/` 扫描 84 文件 `node:` 导入 0；当前 `294d0bc` 已 91 个 `.mjs`）、闸 2 **pass**（8 文件 tests=33/pass=33/fail=0/skipped=0）、闸 3 **pass**（`l2Mode = real-lk2`，场景 A/B/C/D 全过；600 次 L1 `kernel_step=0`，mock GL 上传 30,480 B 占 1.2402%）、闸 4 **evidence-collected-with-scope-limits**、闸 5 **open-items-documented**、闸 6 **pass**（`unexpectedCount=0`） | `142a554` 时点纯 Node 工程自检快照（`executionMode=pure-node-no-browser`），**不是**当前代码全量重跑或 M0b/M1/M2 硬门通过证明 |

### 2.6 `142a554` 后持续自治批次报告与纯 Node 证据速览（详见 `11` §14）

| 来源任务（merge SHA） | 关键落盘报告 / 代码路径 | 核心实测或实跑结论（全部本任务读 JSON 或纯 Node 实跑核对） | 适用边界 |
|---|---|---|---|
| M84（`fc12520`） | `reports/remote-verify/linux-chromium-results.json`、`REMOTE-VERIFY-REPORT.md` | 远端 Linux Node `v22.14.0` 与 Chromium `140.0.7339.16` 下自有 wasm `overallPass=true`：跨环境 4 组场景 Float32 逐位一致（60/60/20/70 个值误差全 0）、100 次 delta 对 Clean Full 0px、`memory.grow` 后无 detached 崩溃，3 款系统字体 5 组换行行数 5/5 一致；**但当时独立 clone 无外部基线 `npm test` 为 tests 1227 / pass 1147 / fail 1 / skip 79** | 远端功能/数值确定性验证（非计时窗）；独立 clone 的 1 fail（`r2-regression` `baseline root required`）是 M87 前历史事实，已由 M87 修复 |
| M90（`fe09096`） | `reports/text-pixel-gate/text-pixel-gate-results.json`、`TEXT-PIXEL-GATE-REPORT.md`（+26 PNG） | 远端 Chromium 140 SwiftShader 固定像素参考环境，4 个白名单纯 L1 场景 × 3 对拍 × DPR1/2 = **24/24 `vsChrome` 文字四件套 PASS**：最大 `ink=0.384491030153969`（≤0.5）、最大 `inkMass=0.025069448862312216`（≤0.15）、`paint=0`/`blob=0`/`maxBoxDeltaPx=0`；内部自洽 `irVsOld` 8/8 全 0；600 次 L1 `measureText`/`fillText` 增量 0/0、每步 WebGL draw 1；负对照 `teethVerified=true` | `environmentLabel` 明确「非 M1 全链路组装正式达标窗」；特定白名单夹具，不等于 M1 全场景/正式窗全过；含 `·` 等非白名单字符会落 L2 |
| M78（`5ef7425`） | `prototypes/mountir/{own-kernel-bridge,own-kernel-session,font-metrics-provider}.mjs`、`tools/mountir/run-own-kernel-check.mjs`（**无入库报告 JSON**） | 本任务实跑纯 Node CLI：`pass=true`、`browserLaunched=false`；3 组 bridge 场景对 Clean Full 与基线 LK2 误差 0px；600 次定宽 L1 `wasmAuditStepDelta=0`（负对照去 L1/去宽限变 1）；非定宽折行使文本高 42→126px 走真实 `updateDelta`；100 步随机序列 `maxCleanFullErrPx=0`；`test/mountir-kernel` **27/27** | 纯 Node WebAssembly 对拍；默认 `kernelMode` 仍兼容旧原型（不挂内核），浏览器 `windowValid=true` 正式窗冷挂载/像素/盒门未验 |
| M79（`48c0ab2`）/ M96（`ee75ff2`） | `src/font-shaper-rs/{l1-bridge,sfnt-info}.mjs`；`tools/rust-font-baker/`（`RFA1-FORMAT.md`、`bake-rfa1.mjs` 等） | 纯 Node 测试：`test/font-shaper-rs` **35/35**、`test/text-l1` **49/49**、`test/rust-font-baker` **13/13**（均 0 skip）。`.rfa1` 固定头 96 B、f32 advance/kern、codePoint 迭代与缺失返回 -1/NaN 契约 | 均为纯 Node 证据；FontShaper 是单 face pair kern（无 GSUB `liga`/跨字体 fallback），RFA1 与 M56 Canvas `.fbm1` 是两套口径不可混表 |
| M81（`9b90782`）/ M77（`82dafdf`）/ M91（`7a49e7e`）/ M94（`0009cae`） | `src/runtime/air1-runtime-bridge.mjs`、`slots-update.mjs`、`dirty.mjs`；`src/dom-bridge/innerhtml-bridge.mjs` | 纯 Node 测试：`runtime-adapter` **21/21**（9 个真实 AIR1 包累加 135 模板/204 槽：映射 198、直接挂载 129，`compiled-ir` 的 clash 文本 L1 槽数 0 因非隔离且偏移合成）、`runtime-l1` **13/13**、`runtime-dirty-perf` **7/7**、`dom-bridge` **111/111**（M77 专项 23/23） | 全部纯 Node；M81 对合成偏移包打 `synthetic-layout-v1` 标记且不强放文本 L1；未做真游戏 Chrome P0 或正式窗计时 |
| M85（`0ddb4f5`）/ M86（`2d30d3b`） | `tools/wx-package-gate/`（3 文件）；`tools/safety-audit/`（3 文件）——**均无入库报告 JSON** | 纯 Node 测试：`wx-package-gate` **39/39**（含 5 个 `games/*/site` Web 目录只读试算，`switch-lab` 5,385,453 B 正确判超 4 MiB fail）；`safety-audit` **45/45**（离线单测） | M85 是 Web 目录试算非 wx 分包验收；M86 的 45/45 是离线单测，**未跑真浏览器 9 款巡检**，无入库巡检结果 |
| M83（`91a1ce7`） | `tools/bench-baseline/{probe-sampling,probe-method-sim}.mjs`、改 `probe.mjs`/`wrapper.mjs`；报告仍在 `reports/baseline/`（M34 原文件未动） | `segmented-median-v2`（9 段×5 pass median-of-medians，CV<3% 预热）设为默认探针方法；**±25% / [0.75,1.25] / 负载 <60% 零放宽**；离线模拟（120 trials）干净冷启动压力下 v2 `windowValidRatePct=100%` vs legacy **2.5%**，持续吞吐下跌 20%–70% 两者 `postWindowFail25Rate` 均 **100%**；`test/bench-baseline` **23/23** | 模拟数字来自离线虚拟时钟模型；**M34 历史 `windowValid=false` 账本未改，新探针正式 `windowValid=true` 基线账本尚未跑出** |
| M88（`294d0bc`） | `src/opt-in/`（4 文件）与 `test/opt-in/`（**无入库报告 JSON**） | `test/opt-in` **45/45 pass / 0 fail / 0 skip**（虚拟 DOM 1500 步 + 7 种子×1200 步双模拟 `passRate=1`、1s 第 6 次 L3 熔断钉住/离屏解钉、O(\|Δ\|) 槽追踪、P0 trace 比较器负对照有牙） | **纯 Node 组件管理器与 P0 轨迹比较器**（虚拟 DOM 模拟），不是真游戏 Chrome 双跑 P0 100% 硬门通过 |
| M87（`e76df34`）/ M92（`75c7a20`）/ M93（`b31112b`）/ M76（`16e6763`） | 对应 `test/kernel`、`test/css-state-compiler`、`test/ms1`、`test/repro` 测试文件 | 纯 Node 测试稳定性与自包含修复：M87 后无外部变量 `test/kernel` **24/24**（0 skip）；M92 P1-3 三段 best-of-5 阈值未放宽（`test/css-state-compiler` **40/40**）；M93 mini-DOM 微任务投递与 best-of-7 参考计时（正式 M1 0.05ms 门常量不变） | 测试 harness 治理，不改变任何 `00`/`06` 硬门数值；M76 为文档/报告回填 merge |

### 2.7 `294d0bc` 后至核对基点 `381131e` 新合入批次证据速览（详见 `11` §14.20–§14.34）

| 来源任务（merge SHA / commit） | 关键落盘路径 | 核心实测或落盘 JSON 结论（已逐项核实） | 适用边界（不可省略） |
|---|---|---|---|
| M100（`abaca6a`）+ `b2134d5` | `src/font-authority/`（5 文件）、`test/font-authority/`（49 项） | `FontMetricsAuthority` 绑定 `authorityId`（`fontHash`/`faceIndex`/`metricAlgoVersion`/字号/letterSpacing/fontKerning）与 SFNT 指纹，支持 `.rfa1`/`.fbm1` 快照与 FontShaper oracle 缓存校验，`penRun`/`TextBundle`/`TexInstance` 笔位同源；`test/font-authority` **49/49 pass / 0 fail / 0 skip**（本任务实跑） | L1 不做 GSUB `liga` 替换（`hasLiga` 连字路由出 `l1-direct`）；跨字体缺字无自动多 face 整形回退（`glyph0`/`strict`/绑定源回退）；不是 M1 全场景文字像素门已通过 |
| M89（`9dc9f41`）+ `db9a4d7`/`bcdcf77` | `tools/aot-bundler/conditional-fragments.mjs`、`test/aot-bundler/conditional-*.test.mjs` | 显式 `conditionalSlots` + 样本归纳、position/`beforeNodeIndex`/`childIndex` 锚点、cont memo（`rem` 键）+ 实例数剪枝；M0b clash `componentExtension` **213/213（100%）** `matched:true` 且重渲染逐字节相等；回溯负控预算 `<300/500/800/1000ms` 未动，`bcdcf77` 改 `process.cpuUsage` CPU 时间计时后本任务实测全过（`conditional-*.test.mjs` 30/30） | 213/213 仅覆盖 M0b clash 采样中已归类 `componentExtension` 且命中 2 个指定模型的写入子集；CPU 时间为纯 Node 字符串匹配微基准，非浏览器帧预算 |
| M101（`56ac02c`） | `tools/gl-gate/`（3 文件）、`reports/gl-gate/gl-gate-verify.json` 与报告/PNG | 零 `Proxy` init-script 包装器 + 纯 JS 裁决器；入库 JSON `pass=true`、`localMockSummary.pass=true`、远端 Chromium `140.0.7339.16` 场景 A/B/D PASS（Three 7 draw 归 other、IR draw=6，包装 OFF/ON 像素 `delta>4=0/maxDelta=0`，盒差 0）；当前 `test/gl-gate` 实测 **40 / 39 / 0 / 1**（报告内嵌 `unitTests` 为写盘前 31/29/0/2 口径） | **验证的是 GL 计数器与裁决器自检**：入库 JSON **`formalM1GlGateRunOnRealGames=false`**、`windowValid=false`、`formalWindow=false`，**不是真游戏 M1 GL 四档硬门已通过** |
| M102（`f31c758`）+ M106（`44c2660`）/ M107（`a81c958`） | `tools/dom-p0-verify/`、`reports/dom-p0/dom-p0-results.json` 与报告；`src/dom-bridge`（M106）与 `src/reconcile`（M107） | 腾讯云原生 Chromium `140.0.7339.16` 为 Oracle（不用 typora shim）：146 例，入库基线 `pure-js` **117/146（80.14%）**、`dom-adapter` **121/146（82.88%）**，`selfCheck.gatesPassed=true`、负对照 **3/3**。**时点区分**：简报基点 `bcdcf77` 时 M106/M107 **在途未合入**（M106 在途分支本地重放 `pure-js` **130/146**、原 117 零退化；M107 在途分支把 `html-013/019/020/029` 转为 `matched:true`，单支 pure-js 121/146）；本文核对基点 `381131e` 二者**均已合入主干**，本任务实测纯 Node 重放 `pure-js` 达 **133/146**（原 117 零退化，净增 16 例），`test/dom-bridge` 139/139、`test/reconcile` 50/50 | 入库 JSON 保持 117/146 与 121/146（未改报告）；133/146 是合入后源码对落盘 Chrome trace 的本地纯 Node 重放，仍 <100% 且未重跑远端更新报告（`dom-adapter` 无合入后新报告）。属组件级合成差分（部分类别 `compareMo=false`、`coal-*` 由 harness 编排），**不是 M2 真游戏 Chrome 同源码双跑 P0 100%** |
| M105（`eb1a260`）+ `3de08d7` | `tools/bench-baseline`、`tools/hotpath-audit`、`reports/hotpath-audit`；`src/fallback-policy/circuit/delta-probe.mjs` 修复 | M105 清除探针资产 `D:/` 硬编码、修 `hotpath-audit` 2GB 断言 diff 与 128MB semi-space OOM 和 committed 报告漂移耦合（semi-space 16MB / old-space 1024MB、显式 `targets`、共享单次基准）、`mountir-kernel` 外部 oracle 缺失按 ADR-021 `t.skip`；腾讯云 `env -i` 无 `AUDIT_*` 独立快照全量 **`node --test` 1830 tests / 1722 pass / 0 fail / 108 skipped / exit 0**。`3de08d7` 修 M82 `delta-probe.mjs` 先缓存 `sArr/eArr` 再 `_ensureRangeCapacity` 导致 K>128 扩容后写旧数组丢区间（K>128 误报 0 脏槽）的真 bug，回归覆盖 K=127/128/129/200/255/256/257/500 | 跨平台测试 0 fail 是测试自包含成果，非性能/平台硬门成绩；缺探针资产 `cpu-loop-v2-fallback` 无 `ratioValues` 必判 `windowValid=false`（不洗绿）；`delta-probe` 修复为纯 Node 数据结构修复 |
| M111（`8523fc0`，业务分支 `feat/m112-...`） | `src/perf-gate/evaluator.mjs`、`window-validator.mjs`、`test/perf-gate/hard-gate-integrity.test.mjs` | `outerMeta` 经 `evaluateCleanWindow` 现场复核并与自报取 AND；`windowPolicy` 上下限与 `minSampleCounts` 只准收紧；`hasOwnProperty` 防原型污染与 `__proto__`/`constructor`/`prototype` 键跳过；`outerMeta: null` 失败关闭；`test/perf-gate` **51/51 pass** | **无 `outerMeta`（或为 `undefined`）的纯自报报告仍是 `self-declared` 口径**（报告内明示 `证据来源：self-declared 纯自报`）；不证明 M1/M2 计时门已有实测通过数据 |
| M82（`7faf801`）/ M95（`3574951`）/ M97（`b102cc2` + `f1d1d20`）/ M103（`729afe5`）/ M98（`1faca15`）/ M110（`381131e`） | `src/fallback-policy/circuit/`、`src/render-plan/soa/`、`src/ir-wx/` + `tools/wx-ir-audit/`、`tools/hotpath-audit/`、`src/fragment-pipeline/` + `tools/fragment-replay/`、`kernel/session.mjs` | 全部已合入主干：`test/fallback-circuit` **53/53**、`test/render-plan-soa` **50/50**、`test/ir-wx` **13/13** 与 `test/wx-ir-audit` **26/26**、`test/hotpath-audit` **14/14**；M98 测试 `.test.mjs` 53+3=56 个（裸 `node --test` 另执行 `helpers.mjs` 计 1 项）；M110 `refspace-atomicity.test.mjs` **12/12**。`381131e` 精确子树全量带外部根 `node --test` 实测 **1955 tests / 1951 pass / 0 fail / 4 skipped / exit 0** | 全部为纯 Node 数据/协议/离线回放证据（M98 回放 `kernelStepCalls=0` 且分母仅为 `innerHTML` 子集）；M97/M103 不等于 wx 平台验收或浏览器帧预算门；M110 已随 `18d1ef92` 与远端 `a9fda8f5` 逐 tree 等价（§7.21）；`18d1ef92` 之后批次见 §14.64（`0b8328b1` 与远端 `236ea2ee` tree `036b9c34…` 对齐）；`0b8328b1` 之后批次见 §14.65（`68e153c9` 与远端 `6b28369f` tree `ebdf16c8…` 对齐；Tower `ba2ea37f` 含 M373，PR #145 open） |

## 3. 文档导航（精确文件名白名单）

`docs/` 下全部 **14 篇固定文件名文档（00～12 与 `DECISIONS.md`）**及本目录 `AGENTS.md` 如下。交叉链接只允许使用这些精确文件名；`09`/`10`/`11` 为用户/Chief 明确批准新增的文档，`12-WORKFLOW-PR-FLOW.md` 为用户于 2026-12-25 批准的 PR 协作工作流文档。

| 文件 | 内容概要 |
|---|---|
| [`AGENTS.md`](AGENTS.md) | 面向后续执行 agent 的硬约束（scope、只读边界、已合入模块地图与协作禁区、诚实口径红线、Chrome 锁/槽、腾讯云执行机 5A、Git/Tower 纪律） |
| [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) | 愿景、与 typora 关系（复用底座不 fork）、不可让渡硬边界 H1–H8、统一硬门数字与历史性能基准账本 |
| [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md) | 端到端架构图与冷挂载/稳态数据流、SoA 与三通道脏队列、G0/L2、渲染三岛、DOM 桥与三级回退、目录与 adapter、INV-01～20 |
| [`docs/02-IR-SPEC-AND-SLOTS.md`](docs/02-IR-SPEC-AND-SLOTS.md) | 组件模板主键、外部依赖闭包、五类槽位、伪元素子槽、属性字段偏移与脏级映射、变量反向索引与 `statePatch`、AIR1 二进制规范（§8.4 区段冻结表） |
| [`docs/03-RENDERING-AND-BATCHING.md`](docs/03-RENDERING-AND-BATCHING.md) | 现行渲染实证、batchKey 与固定槽 VB + 顺序 IB、矢量批 A 与纹理/字形批 B、`clipSetId` 裁剪、三个离屏 pass 岛、3D canvas 契约与 WebGL1 兜底 |
| [`docs/04-LAYOUT-AND-TEXT-PIPELINE.md`](docs/04-LAYOUT-AND-TEXT-PIPELINE.md) | 布局计时精确边界、G0 相对盒平移、L2 LK2 直写与 LKO2 直读规范、TemplateCache 弃用论证、字体指纹与文本管线 |
| [`docs/05-DOM-BRIDGE-AND-FALLBACK.md`](docs/05-DOM-BRIDGE-AND-FALLBACK.md) | Chrome 行为 Oracle、`innerHTML` 骨架指纹 keyed reconcile、懒实例化真 `UINode` 与钩子、事件/DOM P0 契约、L1/L2/L3 与熔断、`tierCounts` |
| [`docs/06-QUALITY-GATES-AND-MILESTONES.md`](docs/06-QUALITY-GATES-AND-MILESTONES.md) | 四维等价验收、防假绿工具链陷阱、干净窗正式 A/B 协议、真实 GL 计数包装器、audit 自有基准 harness、M0a→M3 完整里程碑门 |
| [`docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md`](docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md) | 微信包体、JSVM、wasm、WebGL 矩阵、纹理上传、字体与文本、显存性能约束与证据分层（附官方 URL） |
| [`docs/08-BASELINE-DIVERGENCES.md`](docs/08-BASELINE-DIVERGENCES.md) | typora `c8b2f04` 静态审计 8 组缺陷（已回填 M33 动态实测结论）与历史防回潮清单全表 |
| [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) | 当前持续自治推进阶段（ADR-023）与 MS1 方案 A 演进、六道闸快照、**32 个 `src/` 模块与 36 个 `tools/` 目录**（核对基点 `ba2ea37f`，§7.23 最新同步；§7.22 及以前为历史基点）/crate 资产清单、持续推进方向与止损准则 |
| [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) | 工程操作手册：公开仓双 `.git` 轨同步与 `audit-lab` 总站子模块发布、新工具目录 CLI 入口、LF/`.gitattributes`、GitHub API/推送认证纪律、腾讯云执行机操作与排障 |
| [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) | 证据台账：M0a/M0b/M21、M33/M47/M57/M34/M35/M71/M72/M50、MS1 六道闸与 §14 `142a554` 后持续自治批次（§14.1–§14.19 为 `142a554`/`294d0bc` 历史核对快照；§14.20–§14.34 为 `381131e` 时点；§14.35–§14.62 为后继批次；§14.63 为 `cf6c0de7`→`18d1ef92`；§14.64 为 `18d1ef92`→`0b8328b1`（M348–M362/M361/M365）、PR #118–#132；**§14.65 为 `082d1fd8`→`ba2ea37f` 最新合入批次（M371/M363/M372/M370/M376/M374/M377/M373）、PR #133–#145 与公开仓证据**） |
| [`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md) | 协作工作流：GitLab Flow（release-branch 模型，GitHub 托管，2026-12-25 起）：`main` 唯一长期主干（不设 `dev`）、短命分支与 Conventional Commits、`release/vX.Y` 与 `vX.Y.Z` 标签、upstream-first/backport、必需检查 `scope-guard`/`directed-tests`、标签门与 Tower 状态映射、串行合并队列 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | ADR-001～ADR-024 拍板决策、证据与理由、被否替代方案与可推翻条件（含 ADR-021 Rust 自有化、ADR-022 公开开源发布、ADR-023 持续自治推进授权与 ADR-024 M2 正式门四裁决） |

推荐阅读顺序：`AGENTS.md` → 本 `README.md` → `00` → `01` → `DECISIONS.md` → `09`（当前状态）→ 按任务选读 `02`～`08`、`10`（工程操作）、`11`（证据台账）。若并行期本 worktree 尚未合入 `09`/`10`/`11`，可先读 `10` 对应的 `AGENTS.md` §2A/§5A/§7 规则。

## 4. 目录结构

```text
audit/                          # 在根仓本地 tower-base-20261224 上的路径前缀（镜像到 Fzcpp/audit 时剥离此前缀位于仓根）
├── package.json                # name=audit, private=true(仅防误发npm,GitHub仓为public), type=module, version=0.1.0, license=PolyForm-Noncommercial-1.0.0
│                               #   scripts.test="node --test"，scripts["m0:template-scan"]="node tools/m0/analyze.mjs"；零 npm 依赖
├── typora-baseline.json        # 锁定外部只读 oracle：typora commit c8b2f04、参照 wasm 字节/sha256、判定集 208/next=221、路径契约
├── LICENSE                     # PolyForm Noncommercial 1.0.0 全文
├── .gitignore                  # 根忽略 node_modules/ out/ verify-output/ .cache/ *.log；各 crate 自带 .gitignore 忽略 /target
├── .gitattributes              # * text=auto eol=lf，*.png binary（M39 已合入）
├── README.md                   # 本文件
├── AGENTS.md                   # 执行 agent 硬约束
├── docs/                       # 固定白名单 14 篇：00～12（12 篇编号文档）与 DECISIONS.md（严禁新建第 15 篇）
├── test/                       # 测试目录：node --test 自动发现 test/ 下测试文件（smoke.test.mjs + 76 个测试子目录，至 ba2ea37f 共 478 个 .test.mjs，见 11 §14.65 D 静态口径说明）
│   └── smoke.test.mjs          # 包配置、锁定清单、.gitignore、14 篇文档白名单链接与口径锚点（含 ADR-001～022 检查，ADR-023/024 已向后兼容并存）、AGENTS 5A 检查
├── crates/                     # audit 自有 Rust crate（ADR-021；源码 + Cargo.lock + dist/*.wasm 入库，target/ 永不入库）
│   ├── audit-font-shaper/      # 已合入（M72，merge d359d8e）：字体度量整形（ttf-parser），当前 wasm dist/audit_font_shaper.wasm = 120,527 B（ca83ccb0…669e；105,858 B 为 M72 时点值）
│   │   ├── Cargo.toml, Cargo.lock, .gitignore（/target）
│   │   ├── src/{lib,shaper,fixture}.rs   # 持久共享 Vec C ABI（无 from_raw_parts）、advance/GPOS+kern 表 kern、纯字节 fixture
│   │   └── dist/audit_font_shaper.wasm   # release wasm，clone 即可直接实例化
│   └── audit-layout-kernel/    # 已合入主干（M71，merge 142a554）：自有布局内核（移植 c8b2f04 layout/ 保留 PolyForm 注释，不编译 v2.rs）
│                               #   当前 wasm dist/audit_layout_kernel.wasm = 525,322 B（sha256 ff2d5bc5…c23d，M363 更新；530,643 B/26c4d4be…20ac 为 M355–M362 时点值、530,888 B/37c1a16e…e9cf 为 M351–M359 时点值、531,906 B/c4fe76d1…6ca8 为 M342–M349 时点值、536,976 B/f41c2ac7…8e14 为 M337 中间值、565,236 B/223ba4bb…7866 为 M314–M341 时点值、575,947 B/fd143c86…ac82 为 M306 时点值、584,723 B/cb125300…53f 为 M285 时点值、677,514 B/f43bf2e2…7c6 为 M71 时点值；交卷前终查：M375/PR #146 已合入再缩至 524,588 B / 54d657b1…b6b2，tower 7882e66e 为准，525,322 B 为 M363–M372 时点值）；src/audit_abi.rs 自有零拷贝 ABI
│                               #   cargo test --offline --locked 63 passed / 0 failed（M337–M355 实测）→ 68 passed / 0 failed（M363 分支提交/hygiene 注释声明，本任务未复跑；临时 CARGO_TARGET_DIR，target/ 永不入库）
├── kernel/                     # 已合入主干（随 M71 merge 142a554）browser-safe 绑定层（session.mjs：createAuditKernelSession）
├── src/                        # 32 个模块目录均已合入主干（核对基点 ba2ea37f 实测 114 个 .mjs 含子目录、0 个 node: 导入）：
│   ├── ir/, ir-loader/, package-validator/, ir-wx/ # AIR1 容器/槽位/LK2 5B 补丁、M27 装载器、M67 包校验、M97 零 TextDecoder UTF-16 池读取（ir-wx）
│   ├── runtime/, contracts/, transition/, opt-in/, fragment-pipeline/ # M20 运行时（含 M81 bridge、M91 固定外框、M94 缓存）、M61、M52、M88 opt-in、M98 统一片段调度管线（fragment-pipeline）
│   ├── lk2/, lk2-pool/, layout-l2/, layout-l2-own/, layout-scheduler/ # LK2/LKO2 编解码与 oracle 会话、ID/租约池、M48 L2 桥、自有内核 L2 适配（layout-l2-own，4 文件）、M28 调度器
│   ├── field-mapper/, text-l1/, text-pack/, font-shaper-rs/, font-authority/ # 样式映射、advance 缓存与 pen、打包、M72/M79 字体桥、M100 统一字体度量权威源（font-authority）
│   ├── reconcile/, reconcile-ir/, dom-bridge/      # M24+M107 HTML5 换行/注释/游离 p 保真、M63 片段桥、M36+M77+M106+M348 DOM 桥（快路径与 Chromium 140 P0 语义对齐；M348 同值宿主存储写回、class `_classAttr` 双轨与单条 class MO 记录）
│   ├── event-geometry/, scroll-controller/, template-matcher/, viewport-env/, platform/（wx/） # 事件路由/几何读守卫、滚动、模板匹配、环境依赖追踪、微信平台 shim（src/platform/wx/ 3 文件）
│   ├── render-plan/（含 soa/ 子目录 M95）, scene-assembler/, gpu-uploader/, perf-gate/（含 M111）, fallback-policy/（含 circuit/ 子目录 M82 与 3de08d7 修复） # 合批绘制序、SoA→实例池桥、VBO 上传、硬门判定与 outerMeta 核验、熔断策略
├── prototypes/                 # 已合入 4 个原型目录：batch（M21）、mountir（M35 + M78 自有内核接入）、pixel-gates（M47）、text-batch（M58）
├── cases/
│   └── baseline-divergences/   # 已合入（M29）：8 组基线差异离线 HTML 夹具
├── tools/                      # 已合入 36 个工具目录（离线/测试工具可用 node:*，不进运行包）：
│   ├── m0/, m0b/, m1/, harness/                    # M0a 静态扫描、M0b DOM 采样、M21 批原型驱动 + M1 正式门工具链（formal-gate-*/official-golden-capture/formal-bundle-assembly/formal-window-orchestrator(M369)/formal-window-drivers(M373)/official-golden-metrics(M374)）、M23 计时/GL/探针 harness
│   ├── compiler/, state-baker/, lk2-baker/, font-baker/, aot-bundler/（含 M89 conditional-fragments.mjs）, css-state-compiler/ # 离线编译、预烘与条件片段 AOT
│   ├── bench-baseline/, mountir/, repro/, pixel-gates/, golden-compare/, text-batch/, ms1/ # 基线（M34+M83+M105）、mountIR（M35+M78）、差异、像素门、判定器、文字批、MS1 六道闸（M73）
│   ├── remote-verify/, wx-package-gate/, safety-audit/, text-pixel-gate/, rust-font-baker/ # M84、M85、M86、M90、M96 工具
│   ├── gl-gate/（M101）, dom-p0-verify/（M102）, hotpath-audit/（M103）, wx-ir-audit/（M97）, fragment-replay/（M98） # M101–M103/M97/M98 工具（试跑带输出目录参数防覆盖 reports/）
│   └── m2/（M2 正式门工具链：formal-gate-*/cold-deck-timing/optin-arm/local-dual-run/circuit-drill/pageerror-formal/pageerror-collect/formal-trajectories/formal-trajectories-smoke/formal-bundle-assembly/audit-bundle-binding/formal-window-orchestrator/formal-window-drivers(M364)/local-sweep(M368)/assemble-formal-bundle(M370) 等）, m3/（L4 探针/矩阵）, wx-build/, gpu-uploader-verify/, wx-evidence-prep/, pr-gate/, opt-in-planner/, aot-baseline/, font-authority-verify/ # 后继批次新增 9 个工具目录
├── reports/                    # 已落盘 23 个报告目录（证据留档只读引用，勿手改数字）：原 16 个（m0a, m0b, m1, compiled-ir, baseline, mountir,
│                               #   divergences, pixel-gates, golden-selftest, state-patches, lk2-prebake, font-bake, text-batch, ms1,
│                               #   remote-verify, text-pixel-gate）+ gl-gate（M101）、dom-p0（M102）、hotpath-audit（M103）+ 后继批次
│                               #   aot-baseline、gpu-uploader、wx-evidence-prep、wx-package-gate 4 个（`cf6c0de7`→`18d1ef92`、`18d1ef92`→`0b8328b1` 与 `0b8328b1`→`ba2ea37f` 三批均无新增报告目录；`reports/dom-p0` JSON/MD 由 M365 合入刷新，M381 未改）
└── out/, verify-output/, .cache/ # 本地临时产物目录（gitignore 忽略，绝不提交）

平级独立工程（在主检出与 Tower tower-base 跟踪线中的位置如下；根仓 main 接入形态见 ADR-022 与 §6）：
../audit-lab/                   # 公开开源仓 Fzcpp/audit-lab 的本地工作树（自带内层 .git；根仓 main 上以 games/audit-lab 子模块接入，PR #35/#36 已合入）：
                                #   index.html / app.css / app.js（M30 UI + M46 #/m0b、#/experiments 分区均已合入）
                                #   tools/refresh.mjs（收集 ../audit/reports/** 到 data/report.json，LF 规范化）
                                #   tools/build.mjs（拷到 site/ 并把 ?v= 重写为内容 sha256 前 10 位）
                                #   test/、data/report.json（当前含 13 条 experiments）、site/（构建产物不提交）
```

产物目录 `out/`、`verify-output/`、`.cache/`、各 Rust crate 的 `target/` 以及 `audit-lab/site/` 只在本地生成；`audit` 的 `out/`/`verify-output/`/`.cache/` 已被根 `.gitignore` 忽略、`target/` 已被各 crate 的 `.gitignore` 忽略，**绝不提交，也绝不用 `git add -f` 强制添加**（`crates/*/dist/*.wasm` 是要求入库的发布产物，不在忽略之列）。

## 5. 常用命令

要求 **Node.js >= 20**（ESM，`package.json` `type: module`）。`audit` 本仓**零外部依赖**（`dependencies`/`devDependencies` 均无），**不要执行 `npm install`**。除特别说明「在 `audit-lab/`」外，以下命令都在 `audit/` 目录内执行（在 Tower worktree 中请先 `cd D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/audit`）：

| 命令 | 等价底层命令 / 类型 | 说明与当前预期 |
|---|---|---|
| `npm test` | `node --test` | **纯 Node 全量测试**：不启动浏览器、不占 `.team/chrome.lock` 或 `.team/slots`、不访问网络（个别测试只读本机 `games/` 目录或系统字体）；无外部 `typora-wt-audit`/`games` 兄弟目录时依赖外部基线的集成测试按设计 `skip`（早期独立 clone 曾记 5 skip，M87 已把 kernel 测试强 assert 改为自有内核自包含验证、无外部变量 `test/kernel` 24/24 非 skip）。带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 的全量实测数字（历史快照）：`142a554` 为 **1214/1214/0/0**、`294d0bc` 为 **1530/1530/0/0**（见 `docs/11` §14.1）；**核对基点 `381131e`** 在精确 `git archive` 子树带两个外部根实测 **tests 1955 / pass 1951 / fail 0 / skipped 4**（4 skip 为 2 个默认关闭远端 SSH opt-in 加系统 temp 目录非 git 根导致的 2 个 `test/m0` sibling 条件 skip，见 `docs/11` §14.20）——此为历史快照；**当前全量口径**（M381 在 `ba2ea37f` 工作树带两外部根独立实测单跑，2026-12-26）：默认并发 `node --test` **tests 4737 / pass 4735 / fail 0 / skipped 2 / exit 0**（`duration_ms` 96108.0209，Node v24.15.0；2 skip 为既定远端 SSH opt-in `AUDIT_RUN_REMOTE_DOM_P0`/`AUDIT_RUN_REMOTE_GL_TESTS`；smoke **6/6** exit 0），详见 `docs/11` §14.65 D；交卷前终查补注：tower-base 已前进至 `7882e66e`（M375/M382/M380 合入），静态口径 481 个 `.test.mjs` / 4656 声明（+3 文件/+29 = M375 4 + M382 8 + M380 17），运行时未在该树重跑，本口径绑定 `ba2ea37f` 快照；上一已登记口径（M366 在 `0b8328b1` 工作树）默认并发 **4545/4541/2 fail/2 skipped、exit 1**（`duration_ms` 112519.1597；2 红均为墙钟阈值齿——`test/bench-baseline/probe-method.test.mjs` 60 组模拟 4807ms 要求 <4s、`test/css-state-compiler/r1-review-regression.test.mjs` best 2.257ms 要求 <2ms，隔离重跑 **15/15** 与 **8/8** pass、`test/kernel/style-text-encode-cache.test.mjs` 隔离 **2/2** pass）保留；写作期间两次中间全量（`14d39c92` 4529/4526/1/2 exit 1；`0ab14453` 4545/4541/2/2 exit 1）如实保留；上一已登记口径（M353，`18d1ef92`）4302/4300/0/2 exit 0（`duration_ms` 117455.2085）保留；上一已登记口径（M341，`cf6c0de7`）4075/4071/2/2 exit 1（`duration_ms` 117938.0101；2 红均为墙钟齿、隔离双文件 10/10 PASS；exit 1 如实登记）保留；上一已登记口径（M329，`df5c3e3`）3988/3984/2/2 exit 1（`duration_ms` 122427.543；2 红 = M320 content-key 确定性 1 项 pending M327 + M310 seek 墙钟齿）保留（前轮快照变体树 3958 口径已作废）；M317 在 `216d2c6` 的 3906/3902/2/2 exit 1（`duration_ms` 83860.2315）再往前保留；M309 在 `594a60c` 的两跑口径（`--test-concurrency=2` 3885/3883/0/2 exit 0；默认并发 3885/3881/2/2 exit 1）为上一已登记口径，`04f9425` 时点 3848/3837/9/2/exit 1（M304 三跑）再往前保留，`2ff181d` 时点 3808/3806/0/2/exit 0、`944bce3` 的 3791/3789/0/2 与 `381131e` 的 1955 均为更早历史快照，保留不用作现行数。独立公开仓自包含口径：腾讯云 Linux `env -i`（M105 时点）**1830 tests / 1722 pass / 0 fail / 108 skip / exit 0**；公开仓 `a9a6f10`（tree 同 `bcdcf77:audit`，1843 tests 规模）本任务 `env -i` 独立实测 **1843 tests / 1751 pass / 0 fail / 92 skip / exit 0**。注意裸 `node --test` 会把 `test/` 下非 `.test.mjs` 命名的 `helpers.mjs` 也作为测试文件执行计入测试数；全量并行下个别非 CPU 时间计时墙钟比率测试可能受跨进程 CPU 争抢偶发抖动（单独重跑确认）。改代码必须跑全量 `npm test`，新增测试放 `test/<name>.test.mjs` 或子目录，不要改 `package.json` |
| `node --test test/font-authority/*.test.mjs test/aot-bundler/conditional-*.test.mjs test/perf-gate/*.test.mjs test/fallback-circuit/*.test.mjs` | 纯 Node 测试（无浏览器） | **本批新增模块/工具定向纯 Node 单测**（已实测全过）：`font-authority` **49/49**（M100）、`conditional-*` **30/30**（M89）、`perf-gate` **51/51**（M68+M111）、`fallback-circuit` **53/53**（M82+`3de08d7`）；另有 `render-plan-soa` 50/50、`ir-wx` 13/13、`wx-ir-audit` 26/26、`hotpath-audit` 14/14。**全部为纯 Node 局部证据，不能替代浏览器正式窗或真游戏 P0 硬门**；不要为跑这些测试去改 `package.json` |
| `node --test test/kernel/m331-*.test.mjs test/layout-l2-own/m331-*.test.mjs test/layout-l2-own/m337-*.test.mjs test/layout-l2-own/m342-*.test.mjs test/layout-l2-own/hygiene.test.mjs test/mountir/m336-*.test.mjs test/m1-gate/*.test.mjs test/m2/m339-*.test.mjs test/m2/m344-*.test.mjs test/m2/m346-*.test.mjs test/m2/m343-*.test.mjs` | 纯 Node 测试（无浏览器） | **本批（`cf6c0de7`→`18d1ef92`）新增/修改测试定向复跑**（均 exit 0，本任务 2026-12-26 实测）：M331 13/13、M337 2/2、M336 15/15、M339 34/34、M344 26/26、M335 21/21、M346 35/35、M342+hygiene 8/8、`test/m1-gate/*` 160/160（含 M345 修改 + M347）、M343 53/53、M347 17/17；`test/kernel/*`+`test/layout-l2-own/*`+`test/lk2/*`+`test/mountir/*`+`test/mountir-kernel/*`（`--test-concurrency=1`）**570/567/0/3 exit 0**。**纯 Node 局部证据，不能替代浏览器正式窗或真游戏 P0 硬门**；不要为跑这些测试去改 `package.json` |
| `node --test test/m2/m349-pageerror-formal.test.mjs test/m2/m352-circuit-drill-browser.test.mjs test/m2/m340-circuit-drill.test.mjs test/m2/m350-formal-trajectories.test.mjs test/m2/m354-formal-bundle-assembly.test.mjs test/m2/m356-pageerror-collect.test.mjs test/m2/m359-audit-bundle-binding.test.mjs test/m2/m360-formal-window-orchestrator.test.mjs test/m2/m358-formal-trajectories-smoke.test.mjs test/m2/m361-remote-worker-pageerror.test.mjs test/m2/m2-dual.test.mjs`；`node --test --test-concurrency=1 test/layout-l2-own/m351-inline-block-cold-split.test.mjs test/layout-l2-own/m355-compiled-style-cold-split.test.mjs test/layout-l2-own/hygiene.test.mjs`；`node --test test/dom-p0-verify/m348-class-record-scope.test.mjs test/dom-p0-verify/m348-dom-p0-parity.test.mjs test/dom-p0-verify/dom-p0-verify.test.mjs test/dom-bridge/residual-p0-triage.test.mjs` | 纯 Node 测试（无浏览器） | **本批（`18d1ef92`→`0b8328b1`，M348–M362/M361/M365）新增/修测定向复跑**（本任务 2026-12-26 在 `0b8328b1` 树实测，全部 exit 0）：M349 **21/21**、M351 **3/3**、M352+M340 **36/36**、M348+M365 批次 **55/54/0/1 skipped**、M350 **30/30**、M354 **36/36**、M356 **22/22**、M359 **16/16**、M355+hygiene **9/9**、M360 **43/43**、M358 **19/19**、M361+m2-dual **35/35**、smoke **6/6**。**全部为纯 Node 局部证据，不能替代浏览器正式窗或真游戏 P0 硬门**；不要为跑这些测试去改 `package.json` |
| `node --test test/m2/m371-pageerror-local-dual-run.test.mjs test/m2/m343-optin-arm.test.mjs test/m2/m343-local-dual-run.test.mjs`；`node --test --test-concurrency=1 test/layout-l2-own/hygiene.test.mjs test/layout-l2-own/m363-audit-abi-cold-outline.test.mjs`；`node --test test/m2/m372-local-sweep-trajectories.test.mjs test/m2/m368-local-sweep.test.mjs test/m2/m2-dual.test.mjs test/m2/m310-clash-phase-random-dice-selectors.test.mjs`；`node --test test/m2/m370-formal-bundle-cli.test.mjs test/m2/m376-bench-wrapper-outermeta-conformance.test.mjs`；`node --test test/m1-gate/m374-official-golden-metrics.test.mjs test/m1-gate/m373-formal-window-drivers.test.mjs` | 纯 Node 测试（无浏览器） | **本批（`082d1fd8`→`ba2ea37f`，M371/M363/M372/M370/M376/M374/M377/M373）新增/修测定向复跑**（本任务 2026-12-26 在 `ba2ea37f` 树带两外部根实测，全部 exit 0）：M371 **74/74**、M363+hygiene **11/11**、M372 批次 **66/66**（带 `AUDIT_GAMES_ROOT`）、M370 **16/16**、M376 **11/11**、M374 **11/11**、M373 **31/31**、smoke **6/6**。**全部为纯 Node 局部证据，不能替代浏览器正式窗或真游戏 P0 硬门**；不要为跑这些测试去改 `package.json` |
| `node tools/m2/produce-formal-gate-report.mjs --outer-meta <path\|-> --bundle <path\|-> [--env <path>] [--evidence-layers <path>] [--disclosure <path>] [--out <path\|->] [--verdict-out <path\|->] [--verdict-format json\|markdown] [--allow-reports-write]` | 纯 Node CLI（M346，已合入 merge `d34bad0c`，PR #113） | **M2 正式门报告 producer + CLI**：默认输出到 stdout（`-`），退出码 **0=PASS / 1=产出但 REJECT / 2=用法/IO/校验失败或拒绝写 `reports/`**；默认拒绝写 `reports/` 且零落盘（须显式 `--allow-reports-write`）；正式干净窗产物尚未跑出（`reports/` 无 `audit-m2-formal-gate-report/1`）。不启动浏览器 |
| `node tools/m1/official-golden-capture.mjs [--out-dir out/m335-official-golden] [--scenes battle,deck] [--seed 1592594996]` / `... --verify <corpus-dir>` | 浏览器工具（M335，已合入 merge `9186ba6b`，PR #112）；`--verify` 纯 Node | **official golden 采集/校验**：采集需任务单授权浏览器门、占 1 个 `.team/slots` 槽（rename 释放、不持 `chrome.lock`）；默认写 gitignored `audit/out/m335-official-golden`（拒写 `reports/`），二进制语料不入库；`--verify` 不占槽不启浏览器只验哈希/环境/goldenKind。**非正式计时窗；原版屏≠mountIR preset** |
| `node tools/m2/local-dual-run.mjs [--games clash-royale,boxhead] [--out-dir out/m343-optin-dual-run] [--bundle-script <file>] [--seed <n>] [--help]` | 浏览器 runner（M343，已合入 merge `ecf24c22`，PR #116） | **M2 opt-in 双臂本地 ABBA runner**：缺 `--bundle-script` 时 exit 2 写 pending-integration 报告且**不启动 Chrome**；运行时按 1 槽租约 rename 释放、不触 `chrome.lock`、拒写 `reports/`，默认 seed 1592594996；浏览器运行需任务单授权。**本批未跑真实 Chrome 双跑** |
| `node tools/m2/circuit-drill.mjs --browser`；`node tools/m2/formal-trajectories-smoke.mjs --real-browser [--games clash-royale,boxhead] [--out-dir out/m358-formal-smoke] [--games-root <dir>] [--team-dir <dir>] [--chrome <path>] [--no-screenshots] [--no-travel] [--help]` | 浏览器工具（M352 已合入 merge `e872a83e`，PR #120；M358 已合入 merge `14d39c92`，PR #130） | **M2 熔断真浏览器负例驱动与 M350 轨迹本机 Chrome smoke**：**均需任务单明确授权浏览器门**；各自占 1 个 `.team/slots` 槽（原子 `wx` 创建 + rename 释放）、绝不触碰 `chrome.lock`、不写 `reports/`（产物只写 gitignored `out/`）；M352 `--browser` 无可用浏览器时 exit 1 fail-closed（`not-run` 永不算 pass），M358 未传 `--real-browser` 拒绝启动 Chrome；M358 参考 smoke（gitignored `out/m358-formal-smoke/`）整体 `ok=false`：boxhead 19/19 断言过、clash-royale 17/18（`cr-deck-travel-touch` 单臂不可测 fail-closed），非正式窗。纯 Node 测试形态见上两行 |
| `node tools/gl-gate/run-gl-gate-verify.mjs --local-mock [--json]`（纯 Node mock 自检，只输出到 stdout） | 纯 Node fake-GL（无 ssh、无浏览器、不写盘） | **M101 GL 包装器纯 Node mock 自检**（本任务实跑 `--local-mock`：**exitCode=0**，输出 `[gl-gate] local-mock self-check: PASS (browserStarted=false)`；`--json` 时打印 JSON 结果）。**`--local-mock` 不写盘；但远端模式（不带 `--local-mock`，默认 `--host audit-tencent`、`--out-dir` 默认 `audit/reports/gl-gate`）默认会写 `reports/gl-gate/` 覆盖入库报告**——非正式试跑必须传 `--out-dir out/gl-gate-check` 到临时目录，且远端模式需任务明确授权浏览器门。无论 local-mock PASS 还是远端自检 `pass=true` 都**不等于真游戏 M1 GL 四档硬门通过** |
| `node tools/ms1/run-ms1-audit.mjs` | 纯 Node 脚本（含 WebAssembly.instantiate 与逐文件 `node --test`，不启浏览器） | **MS1 六道闸验收报告生成**（M73 已合入 merge `7cc4dcb`）：默认写 `reports/ms1/`（`ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`）。正式重跑带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`；非正式试跑请传 `--out out/ms1-check` 避免覆盖正式报告（注意闸 6 检查 git status，工作区有非 ms1 路径改动时 `unexpectedCount` 会非 0）。当前主干正式报告：闸 1/2/3/6 `pass`（闸 3 `l2Mode=real-lk2`、闸 6 `unexpected=0`），闸 4 `evidence-collected-with-scope-limits`，闸 5 `open-items-documented` |
| `node tools/m0/analyze.mjs` 或 `npm run m0:template-scan` | `node tools/m0/analyze.mjs`（纯 Node，已可用） | **M0a 静态模板覆盖率扫描**（M15/M32 已实现落盘，不再是缺失模块）：默认扫描 M0a 四款游戏并写 `reports/m0a/`。支持 `--games id1,id2`、`--games-root <dir>`、`--out <dir>`、`--top 10,20,50`、`--top-list <n>`、`--generated-at <YYYY-MM-DD>`（不支持 `--typora-root`，纯静态扫描不读 typora）。**日常验证/试跑请显式加 `--out out/m0a-check` 到已被 gitignore 的目录**，避免覆盖已提交的 `reports/m0a/` 正式报告；需要游戏源码根时按 §7 四级解析（本机可用 `D:/Projects2027/lowpoly-game/games`） |
| `node tools/m0b/run-probe.mjs --games clash-royale,boxhead --out out/m0b-check` | 启动 Chrome（Playwright 只读复用 `typora-wt-audit`） | **M0b 运行时 DOM 采样**（已实现）：只有任务单明确授权浏览器门时才可运行；自动申请主根 `.team/slots/` 1 个槽（槽满或存在 `chrome.lock` 时按规则等待），`CHROME` 环境变量可指定本机 Chrome（默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`），playwright 从只读 `typora-wt-audit/node_modules` 解析。不传 `--out` 默认写 `reports/m0b/` |
| `node tools/m1/run-batch-prototype.mjs` | 启动 Chrome 跑批原型对拍 | **M21 批原型复测**：仅任务单授权浏览器门时运行，自动申请 `.team/slots/` 槽并遵守 `chrome.lock` 避让；支持 `--k <次数>`（默认 200）、`--lock-poll-ms`、`--lock-max-wait-ms`；产物写 `reports/m1/`（试验后注意 `git status`，不要误提交非正式重跑覆盖的报告） |
| `cd ../audit-lab && npm test` | `node --test`（在 `audit-lab/` 下） | 看板纯 Node 测试（M46 合入后测试集已扩展，以实际运行 TAP 摘要为准），不启浏览器、不联网 |
| `node tools/mountir/run-own-kernel-check.mjs` | 纯 Node `WebAssembly.instantiate`（M78，已合入 merge `5ef7425`） | **自有 Rust 内核 + FontShaper 接入 `mountIR` 纯 Node 自检**：不启动浏览器；带 `AUDIT_TYPORA_ROOT`（或 `--baseline-root`）时额外对拍基线 LK2 wasm；支持 `--out <dir或json文件>`（拒绝写进 `reports/`）、`--font`、`--seed`（默认 `20261224`）、`--synthetic`（强制合成 advance 表自包含）。`pass=true` 时退出码 0 |
| `node tools/wx-package-gate/check-wx-package.mjs --dir <目录>`（或 `--zip <zip路径>`） | 纯 Node 包体检查（M85，已合入 merge `0ddb4f5`） | **wx fail 级包体门检查**：参数 `--dir`/`--zip`、`--manifest <game.json路径>`、`--json <输出json路径>`（试跑请写系统临时目录或 `out/`）；主包 ≤4 MiB（3.8 MiB 仅 warn）、总包 ≤30 MiB、独立分包 ≤4 MiB、普通分包默认 >4 MiB 判 fail（无 CLI 绕过）。退出码：0 全过、1 尺寸超限、2 参数/manifest/IO 错误 |
| `node tools/safety-audit/run-safety-audit.mjs [--games id1,id2] [--out <dir>]` | 启动 Chrome 跑 9 款安全巡检（M86，已合入 merge `2d30d3b`） | **9 款 `pageerror`/崩溃/白屏巡检工具**（**需任务单明确授权浏览器门**，本纯文档任务禁跑）：默认 9 款 `GAME_IDS`（不含 `switch-lab`），默认 `--out` 为 `audit/out/safety-audit/`（严禁指向 `games/` 或 `reports/`）；`--root`（含 `games/` 的 lowpoly-game 根）、`--url-base`、`--playwright-root`/`AUDIT_PLAYWRIGHT_ROOT`、`--typora-root`、`--skip-lock-check`（仅 Chief 外层统一管槽时用） |
| `node tools/rust-font-baker/bake-rfa1.mjs --font <字体.ttf/.ttc> --out <目录> [--face-index N] [--font-size 16] [--codepoints-from <manifest.json>] [--codepoints "0x20..0x7E"] [--kern-scope ascii+common]` | 纯 Node + `audit_font_shaper.wasm`（M96，已合入 merge `ee75ff2`） | **离线 `.rfa1` advance/kern 预烘**：纯 Node 不启动浏览器；`--font` 与 `--out` 必填（试跑 `--out` 用系统临时目录或 `out/`），产 `<name>.rfa1` + `meta.json`；Rust 单 face pair kern 口径（非 M56 Canvas `.fbm1` 口径） |
| `node tools/text-pixel-gate/run-text-pixel-gate.mjs [--host audit-tencent] [--report-dir <dir>]`（浏览器像素门） | SSH 远端 Chromium 或 `--local`（M90，已合入 merge `fe09096`） | **含文字白名单 L1 像素门**：**需任务单明确授权浏览器门**（纯文档任务禁跑）；默认经 SSH 在 `audit-tencent` 远端用 `/usr/local/bin/audit-with-browser-lock` 执行并写 `reports/text-pixel-gate/`（非正式试跑务必传 `--report-dir out/text-pixel-gate` 避免覆盖入库报告；`--local` 在本机跑浏览器）。判定结果不等于 M1 全场景/正式窗通过 |
| `cd ../audit-lab && npm run refresh && npm run build` | `node tools/refresh.mjs` → `node tools/build.mjs` | 收集 `../audit/reports/**` 生成 `data/report.json`（统一 LF 规范字节保证跨平台一致），再把看板静态文件拷到 `site/` 并将 `?v=` 重写为内容 sha256 前 10 位。远端 `Fzcpp/audit-lab` `main`（`74f92a9`）已提交 `data/report.json` 含 **13 条 `experiments`**（原 8 条 + M102 `dom-p0`、M101 `gl-gate`、M51 `lk2-prebake`、M50 `state-patches`、M56 `font-bake` 5 条新增可选源；详见 `11` §14.34 B），`phases` 硬门状态未放宽（`M0b`/`M1` 仍 `pending`+`measured`，`M2`/`M3` 仍 `pending`）。根仓 `games/audit-lab` gitlink 已随 **PR #37** 更新到 `74f92a9`；`audit-lab` 后续数据刷新与 gitlink bump 仍由 Chief 执行 |

### audit-lab 本地 HTTP 预览

`audit-lab` 页面通过 `fetch` 读取 `./data/report.json` 等数据，**不能用 `file://` 双击 `index.html` 或 `site/index.html` 预览**（浏览器 CORS/fetch 限制会失败，此时页面会显示加载错误态与重试按钮）。正确预览方式：

```bash
cd ../audit-lab
npm run refresh
npm run build
# 用任意本地静态 HTTP 服务器伺服构建产物 site/，例如：
python -m http.server 8766 --directory site
# 然后浏览器打开 http://127.0.0.1:8766/
```

预览结束后关闭该本地静态服务器进程。看板页面支持 hash 深链（如 `#/overview`、`#/m0a/<game>`、`#/m0b`、`#/experiments`、`#/raw`），右上角退出按钮 `#exit-btn` 在 iframe 嵌入时发送 `postMessage({ type: 'lowpoly:exit' })`。再次提醒：纯文档任务禁止启动浏览器，以上预览方式供后续获授权的工程/验收任务使用。

## 6. 公开开源仓、双 `.git` 轨与总站子模块同步机制（重要）

> 按 ADR-022，`Fzcpp/audit` 与 `Fzcpp/audit-lab` 现均为 GitHub **public 公开开源仓**（由私有转公开），许可证 PolyForm Noncommercial 1.0.0 与主仓 `lowpoly-game` `LICENSE` 正文一致；`audit-lab` 经用户明确点名以 `games/audit-lab` 子模块接入总站 `main`。

`audit` 与 `audit-lab` 同时存在于**两套互不混淆的 Git 轨道**上，理解这一点能避免 90% 的「误提交成 gitlink / 写错工作树 / 推错远端」事故（完整操作步骤与排障见 [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) 与 ADR-001/016/022）：

### 6.1 轨道一：外层根仓本地 Tower 基线 `tower-base-20261224`

- 外层根仓本地分支 `tower-base-20261224` 把 `audit/**` 和 `audit-lab/**` 都当作**普通目录文件树**跟踪（`git ls-tree tower-base-20261224` 中 `audit` 与 `audit-lab` 均为 `040000 tree`，内部文件 mode 为 `100644`/`100755`，**绝不出现 `160000` gitlink**）。可用以下命令只读核验：
  ```bash
  git ls-tree HEAD audit audit-lab
  git ls-files --stage audit | head
  ```
- Tower worker 在分配的 worktree（`.tower/worktrees/wt-N`）内工作，分支形如 `feat/audit-...`；worktree 里的 `audit/` **没有内层 `.git`**。只改 mission `Scope` 白名单内的文件，明确 pathspec `git add`（禁 `git add -A` / `git add .` / `git commit -a`），本地 commit 后**不 push**，调用 `tower.complete` 交 Tower 独立评审后合入 `tower-base-20261224`。
- **根仓 `main` / `origin/main`（`Fzcpp/lowpoly-game`）边界按 ADR-022 区分**：① **`audit` 引擎本体不动**：不登记 `audit` 到 `.gitmodules`、不加 `audit` gitlink、不合入根仓 `main`、不触发 `audit` 自身的 Pages CI（ADR-003、H8 对 `audit` 引擎继续有效）。② **`audit-lab` 看板**：按用户明确点名（ADR-022）以 **`games/audit-lab` 子模块**接入根仓 `main`（`.gitmodules` 增加 `[submodule "games/audit-lab"]`，gitlink `160000` 指向已推送到 `Fzcpp/audit-lab` 的 commit，随总站 `Deploy game hub` CI 统一构建 Pages）。这是用户授权的根仓变更，**只由 Chief 在根仓发布分支执行**；worker 在 Tower `tower-base` 分支上仍绝不把 `audit-lab/` 加成 gitlink。

### 6.2 轨道二：独立公开开源仓与主检出内层 `.git`

- **`audit` 内层独立 `.git`**：在主检出 `D:\Projects2027\lowpoly-game\audit` 目录里存在一个独立的内层 `.git`，它的 `origin` 指向 `https://github.com/Fzcpp/audit.git`（**public 公开开源仓**，`main` 分支，许可证 PolyForm Noncommercial 1.0.0，与主仓 `LICENSE` 正文一致）。从这个内层 git 根看，`package.json`、`README.md`、`docs/` 就在仓根 `./`（没有 `audit/` 前缀）。历史收口时点远端 `Fzcpp/audit` `main` 提交曾为 `024eb34`（早期 `5d0d67d`、`a9a6f101`、`2f0ac2e3` 均为历史时点）；**本次任务（M381）于 2026-12-26 08:2x +0800 用带 token 的 GitHub API 实查**：远端 `Fzcpp/audit` `main` HEAD 为 **`6b28369f66e65b600205b59ae9f536ca7c7f7e65`**（PR #144 merge，2026-12-26T00:20:22Z），本地内层仓 `main` HEAD 同为 `6b28369f`，其 tree **`ebdf16c804e8857edf34e5a30f2f885d02550912`** 与本地 Tower `68e153c9:audit` 子树 tree **逐 tree 相同**（两轨在公开快照上等价）；PR #133–#144 全 `merged=true`、`base=main`（各 PR head 的 `scope-guard`/`directed-tests` 均 `success`），**PR #145（M373）`state=open`、`merged=false`**（head `e8793ab6`、双检查 `success`、head tree `e5546b10` 同 `ba2ea37f:audit`）为当前唯一 open PR（`0b8328b1` 落笔时点为 `236ea2ee` / tree `036b9c34…` 同 `0b8328b1:audit`；历史 PR #106–#117 已登记全 `merged=true` 且当时内层 `main` 为 `a9fda8f5` / tree `941ddb9f…`；PR #130 时点 `6164f208` / tree `a06f4987…`、PR #131 时点 `848199f0` / tree `ccdb20fc…`、PR #134 时点 `a9f31450` / tree `45f5bb4a…` 同 `6598eb63:audit` 均保留为历史快照）。**本地 `tower-base` 当前已推进至 `ba2ea37f`（含 M371/M363/M372/M370/M376/M374/M377/M373，PR #145 仍 open），比远端 `main` 多 M373 一个合入**；Chief 后续每次推送都会推进远端 HEAD，实时状态以带 token 的 GitHub API 实时查询为准。**交卷前终查补注（08:3x +0800 实查）**：PR #145（M373，merge `0726ddb7`）与 PR #146（M375，merge `9bf3df32`）已合并入 `main`，远端/内层 `main` = `9bf3df32`（tree `afa49415` 同 `41115701:audit`）；PR #147（M382）/#148（M380）仍 open；Tower `7882e66e:audit` tree `20a199a6` 领先远端 M382+M380 两个合入。
- **`audit-lab` 内层独立 `.git` 与根仓 gitlink**：主检出 `D:\Projects2027\lowpoly-game\audit-lab` 同样有自己的内层 `.git`，`origin` 指向 `https://github.com/Fzcpp/audit-lab.git`（**public 公开开源仓**，`main`）。远端历史 HEAD 依次为 `7caae66`（PR #35 接入时点 gitlink）、`da25afc`（PR #36 gitlink）等；本次带 token API 核对远端 `Fzcpp/audit-lab` `main` HEAD 为 **`74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**（含 13 条实验的新 `data/report.json`），根仓 `Fzcpp/lowpoly-game` `main` HEAD 为 **`6c5d70d452d42fcf6df56fca94d384b8254173e6`**（**PR #37** 合入后），`games/audit-lab` gitlink（`160000`）指向 **`74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**。`tower-base` 内 `audit-lab` 也已经 `7326805` 镜像到 13 条实验数据（与远端 `74f92a9` tarball 仅差远端多出的 `data/raw/experiments/mountir/screenshots` 截图目录）。远端最新 commit 与线上 Pages 实际内容仍以带 token API 与 CI 状态为准。
- **外层根仓与内层 `.git` 如何共存**：外层 `tower-base-20261224` 通过 tree 对象记录文件内容，不跟踪目录里的 `.git` 文件夹；因此主检出 `audit/` 里即使有内层 `.git`，只要不在外层根仓执行 `git add audit`（无明确文件 pathspec）或 `git add -A`，就不会把它加成 `160000` gitlink。在主检出操作内层仓库时用 `git -C D:/Projects2027/lowpoly-game/audit ...` 显式指定目录，并先确认 `git -C <dir> rev-parse --show-toplevel` 返回的是 `.../audit` 本身而非外层根仓。

### 6.3 同步与发布顺序（只有 Chief 做镜像发布）

1. **Worker**：只在 Tower worktree 提交 scope 内文件 → `tower.complete` → 独立 reviewer 评审 → Tower 合并进本地 `tower-base-20261224`。
2. **Chief 镜像同步**：从 `tower-base-20261224` 的 `audit/`（或 `audit-lab/`）子树导出文件（用 `git archive` 或读取 tree 对象逐文件写入并做 sha256 校验，**禁止** `git add` 嵌套目录把 `.git` 带进去），同步到主检出的 `D:\Projects2027\lowpoly-game\audit`（或 `audit-lab`），确认内层 `git status` 只包含预期文件后，在内层仓库 commit 并 push 到 `Fzcpp/audit`（或 `Fzcpp/audit-lab`）的 `main`。
3. **换行与哈希一致性**：Windows `core.autocrlf=true` 会把文本文件在检出时转成 CRLF，导致跨平台 sha256 或字符串比较不一致。所有报告、raw 文本与测试比较统一先做 LF 规范化（`.replace(/\r\n?/g, '\n')`），仓库通过 `.gitattributes`（`* text=auto eol=lf`，`audit/.gitattributes` 由 M39 合入、`audit-lab/.gitattributes` 已存在）固定 LF 检出。
4. **远端查询与推送认证（避免凭据混乱与交互弹窗）**：公开仓同样统一走带 token 的认证请求与临时 extraheader，目的是**避免凭据混乱与 Windows 凭据交互弹窗**，而不是因为公开仓不带 token 不能读。查询远端 commit 一律用带 `Authorization: Bearer $GITHUB_TOKEN` 与 `User-Agent` 的 GitHub REST API（例如 `GET https://api.github.com/repos/Fzcpp/audit/commits/main`），**避免裸跑不带认证的 `git ls-remote` / `git fetch`**（防命中本机其他账号凭据或弹出 Windows GitHub 登录弹窗卡住会话）。推送使用临时 `http.extraheader` 环境变量注入凭据，并设置 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`；token 绝不写进 remote URL、文件或日志。

## 7. 外部基线与游戏根定位方法

> **ADR-021 后本节适用边界**：`typora-baseline.json` 的外部 `typora-wt-audit` 目录定位契约现在服务于 **① 外部只读对拍 oracle（`layout_kernel.wasm` sha256 锁定参照、基线盒/像素对照测试）；② Playwright 包只读解析来源；③ 游戏源码扫描（`AUDIT_GAMES_ROOT`）**。按 ADR-021，audit **运行期布局内核**来自自有 crate `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（已提交入库）、字体度量来自自有 crate `crates/audit-font-shaper/dist/audit_font_shaper.wasm`（已提交入库），**普通使用与自包含测试运行不强依赖外部 `typora-wt-audit` 路径存在**（缺外部目录时，仅依赖外部 oracle 或 `games/` 的集成测试按设计 `t.skip`）。

`audit` **不**把游戏源码复制进本仓，也不在 `.gitmodules` 中声明子模块（外部 `typora-wt-audit` 同样不进 `.gitmodules`）；对需要访问外部只读参照目录或游戏源码目录的工具/测试，通过 `typora-baseline.json` 的清单契约按以下四级优先级定位（前一级通过全部校验即采用，不再往下找）：

| 优先级 | 来源 | typora 根 | 游戏根（`AUDIT_GAMES_ROOT`） |
|---|---|---|---|
| 1 | 显式 CLI 参数（最高优先级） | `--typora-root <absPath>` | `--games-root <absPath>` |
| 2 | 环境变量 | `AUDIT_TYPORA_ROOT` | `AUDIT_GAMES_ROOT` |
| 3 | 相对 audit 包根的默认路径 | `typora-baseline.json` 的 `defaultLocalPath`：`../typora-wt-audit` | `games.defaultLocalPath`：`../games` |
| 4 | `git-common-dir` 推导主工作树根（Tower worktree 回退） | 见下方算法，推导出的 `<主工作树根>/typora-wt-audit` | `<主工作树根>/games` |

### 为什么必须有第 3 级标记文件检查与第 4 级回退

在标准主工作树布局（`D:\Projects2027\lowpoly-game\`）下，`audit/` 与 `typora-wt-audit/`、`games/` 是同级目录，`../typora-wt-audit` 与 `../games` 直接可用。但在 **Tower worktree**（`.tower/worktrees/wt-N/audit`）中，`audit` 的上级是 `.tower/worktrees/wt-N` 与 `.tower/worktrees`——`../typora-wt-audit` 与 `../games` **并不存在**（或不是有效检出）。此外，`audit` 也可能被单独 clone 到任意目录（包括腾讯云 Linux 执行机上的独立检出，此时无外部 `games`/`typora` 兄弟目录，纯 Node 测试按设计跳过依赖外部目录的用例）。

因此第 3、4 级候选路径**必须验证标记文件**（全部存在才算通过，防止把空目录或同名错误目录误当基线）：

- **typora 根标记校验**（读取 `typora-baseline.json` 的 `markerFiles` 与 `markerPackageName`）：
  1. `package.json` 存在，且解析其 JSON 满足 `name === "typora"`；
  2. `src/layout/wasm-kernel.js` 存在；
  3. `layout-kernel/dist/layout_kernel.wasm` 存在。
- **games 根标记校验**：按命令实际需要的游戏 ID 检查 `<gamesRoot>/<id>/lowpoly.json` 存在（`typora-baseline.json` 的 `games.markerFiles` 给出默认四项 M0a 游戏标记列表，可用 `m0aGames` 等列表推导）。

### 第 4 级 `git-common-dir` 推导算法

1. 在调用方工作树内执行：
   ```bash
   git rev-parse --path-format=absolute --git-common-dir
   ```
   返回主工作树共享的公共 `.git` 目录绝对路径（在 linked worktree 中返回的是**主仓 `.git` 目录**，不是本 worktree 的 `.git/worktrees/wt-N` 私有目录）。已在 Tower worktree 实测该命令返回 `D:/Projects2027/lowpoly-game/.git`。
2. 取该路径的父目录 `dirname(gitCommonDir)` 作为**主工作树根目录**（例：`D:/Projects2027/lowpoly-game/.git` → `D:/Projects2027/lowpoly-game`）。
3. 拼接 `<主工作树根>/typora-wt-audit` 与 `<主工作树根>/games`，并执行上面的标记文件校验；校验通过才采纳。
4. 若 `--git-common-dir` 位于非标准外置 `GIT_DIR` 导致父目录下找不到标记文件，可按 ADR-002 的可推翻条件扩展（如在主工作树上下文解析 `--show-toplevel`），但**标记文件校验永远不可省略**。

当工具/测试声明需要外部基线（oracle 对拍、Playwright 解析）或游戏源码时，若四级全部失败，必须清晰报错（或纯 Node 测试按约定显式 `t.skip` 注明缺外部参照目录），并打印每一级尝试的绝对路径与缺失的标记文件清单；**禁止**静默回退到 `../typora`（根仓 `typora/` submodule 的 gitlink 停在用户上次点名发布版本，不是锁定的 `c8b2f04`）或临时联网 clone 一份代码充当锁定基线。纯自包含测试（直接实例化已提交 `crates/*/dist/*.wasm`）不走这条外部路径解析，永不因缺外部目录失败。

### 正式门的基线一致性核验与只读纪律（针对外部 oracle / 对拍参照）

需要外部只读基线做 oracle 对拍或旧管线参照臂的正式验收门，在解析出 `typoraRoot` 后还必须检查：

1. `git -C <typoraRoot> rev-parse HEAD` 严格等于 `typora-baseline.json` 的 `commit`（`c8b2f0486828f30492b4a9345bcd1f486a4a868e`）。
2. `git -C <typoraRoot> status --porcelain` 输出为空（基线工作树无未提交改动）。
3. `layout_kernel.wasm` 文件字节数等于 `wasm.bytes`（`733959`）且 SHA-256 等于 `wasm.sha256`（`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`）。
4. `gamesRoot` 下各被测游戏的 `git rev-parse HEAD` 记录进报告元数据，保证后续可追溯。

以上检查只读执行。任何工具、adapter 或测试**严禁写入 `typoraRoot` 与 `gamesRoot` 内部**（包括不在 `typoraRoot` 里写 `out/`、`verify-output/`、重打覆盖 `layout_kernel.wasm` 或打包覆盖它的 `node_modules/`）。需要现打 bundle 或落盘中间产物时，一律写到 `audit/out/` 或 `audit/verify-output/`。

设置环境变量示例（仅按需手动指定时使用）：

```bash
# Git Bash
export AUDIT_TYPORA_ROOT="D:/Projects2027/lowpoly-game/typora-wt-audit"
export AUDIT_GAMES_ROOT="D:/Projects2027/lowpoly-game/games"
```

```powershell
# PowerShell
$env:AUDIT_TYPORA_ROOT = 'D:\Projects2027\lowpoly-game\typora-wt-audit'
$env:AUDIT_GAMES_ROOT  = 'D:\Projects2027\lowpoly-game\games'
```

## 8. Rust 自有 crate 构建与直接使用（ADR-021）

`audit` 的布局内核与字体度量核心收归本仓自有 Rust crate（决策依据与算法/ABI 边界见 [`docs/DECISIONS.md`](docs/DECISIONS.md) ADR-021，实测数字见 [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) §11）。**用户原话拍板**：「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」。

### 8.1 普通使用：clone 后直接 `npm test`，无需安装 Rust

- 两个 crate 编译好的 release wasm **已经提交入库**（各 crate 的 `dist/*.wasm` 文件，0 个 wasm import）：
  - `crates/audit-font-shaper/dist/audit_font_shaper.wasm`（当前 **120,527 B**，SHA-256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`，已合入主干；105,858 B 为 M72 交付时点值）；
  - `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（当前 **525,322 B**，SHA-256 `ff2d5bc58ca4c49266d99861119f3525e61639c009ce4c5e27c70ade27efc23d`，M71 **已合入主干 merge `142a554`**，经 M267→M285→M306→M314→**M337（PR #107，536,976 B / `f41c2ac7…8e14`）→M342（PR #114，531,906 B / `c4fe76d1…6ca8`）→M351（PR #119，530,888 B / `37c1a16e…e9cf`）→M355（PR #127，530,643 B / `26c4d4be…20ac`）→M363（PR #139）** 多轮收缩更新至当前值；530,643 B 为 M355–M362 时点值、531,906 B 为 M342–M349 时点值、530,888 B 为 M351–M359 时点值、565,236 B / `223ba4bb…7866` 为 M314–M341 时点值、536,976 B 为 M337 中间值、575,947 B / `fd143c86…ac82` 为 M306 时点值、584,723 B / `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f` 为 M285 时点值、573,656 B / `992c595b…` 为 M306-R1 已证伪中间值（f32 直解析破坏 `fontMetricsId` 一致性，r2 已恢复 f64 解析）、565,141 B 为 M314-R1 已证伪中间值（`fontFeatureSettings` 以 `=` 拼接破坏 `FontSignature` 一致性，r2 已恢复空格分隔）；677,514 B / `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6` 为 M71 时点值）；**交卷前终查补注（08:3x +0800 实查）**：M375（PR #146，tower `41115701`）已再缩至 **524,588 B / `54d657b1b78b5c80ff234ccc468c788934790228e408f6827977f2b3e242b6b2`**（525,322→524,588 B，hygiene pin 同步），当前 tower-base `7882e66e` 的 committed wasm 为此值，525,322 B 为 M363–M372 时点值。
- 因此普通用户、CI 纯 Node job 或微信打包前检查，**clone 仓库后不需要安装 Rust / cargo / wasm32 target**，直接在 `audit/` 目录运行 `npm test`（即 `node --test`）即可；自包含测试通过相对路径 `../../crates/<crate>/dist/*.wasm` 用 `WebAssembly.instantiate` 直接实例化。
- JS 侧直接用浏览器安全的纯 ESM 加载器（均无 `node:` 导入、支持传入 `Uint8Array` / `ArrayBuffer` / `WebAssembly.Module` / `Instance` / `exports`）：
  - 字体度量：`import { loadFontShaper } from './src/font-shaper-rs/index.mjs'` → `const shaper = await loadFontShaper(wasmBytes); shaper.openFont(fontBytes, { fontSizePx: 16 }); shaper.getAdvance('A'); shaper.buildTextBundleAdvances('AV中');`（`buildTextBundleAdvances` 按 Unicode codePoint 迭代返回 `TextBundle.advances`；还提供 `toAdvanceResolver()` / `createAdvanceCache()` / `createRuntimeAdvanceProvider()` 对接 `src/text-l1` 与 `src/runtime`）。
  - 布局内核（M71 已合入主干 merge `142a554`）：`import { createAuditKernelSession } from './kernel/session.mjs'` → `const session = await createAuditKernelSession(wasmBytes); session.mountTree(treeKey, descriptor); const r = session.updateDelta(treeKey, patch); session.dispose(treeKey);`（`r.boxesSoA` 为预分配列 TypedArray 视图，`dispose` 内部调用 `audit_session_free` 释放 Rust 侧会话内存；对 `status===1` RESYNC 与 `status===2` PROTOCOL_ERROR 默认各限 1 次自动 Full 自愈恢复，可用 `options.autoResync=false` 关闭）。

### 8.2 修改 Rust 源码时：必须重编 release wasm 并同步提交 `dist/`

只有修改了 crate 内 `.rs` 或 `Cargo.toml` 时才需要本机 Rust 工具链（含 `wasm32-unknown-unknown` target）。在 **`audit/` 目录**下执行（把 `<crate>` 换成 `audit-layout-kernel` 或 `audit-font-shaper`）：

```bash
# 1. 先跑 Rust 单元测试（在系统临时目录设 CARGO_TARGET_DIR 可完全避免本地留 target/）
cargo test --manifest-path crates/<crate>/Cargo.toml

# 2. 编译 release wasm（各 crate 自带空 [workspace] 独立编译，不会改根仓 Cargo.toml）
cargo build --release --target wasm32-unknown-unknown --manifest-path crates/<crate>/Cargo.toml

# 3. 把编译产物拷回该 crate 的 dist/（布局内核文件名 audit_layout_kernel.wasm，字体为 audit_font_shaper.wasm）
#    源路径：crates/<crate>/target/wasm32-unknown-unknown/release/<crate 下划线名>.wasm
#    例（audit-font-shaper）：
cp crates/audit-font-shaper/target/wasm32-unknown-unknown/release/audit_font_shaper.wasm \
   crates/audit-font-shaper/dist/audit_font_shaper.wasm
#    例（audit-layout-kernel）：
cp crates/audit-layout-kernel/target/wasm32-unknown-unknown/release/audit_layout_kernel.wasm \
   crates/audit-layout-kernel/dist/audit_layout_kernel.wasm

# 4. 跑纯 Node wasm 测试确认新 dist 二进制行为正确
node --test test/font-shaper-rs/*.test.mjs
# M71 合入后：
# node --test test/kernel/*.test.mjs
```

### 8.3 Rust 提交铁律（违反即拦截）

1. **严禁提交 `target/`**：任何 `crates/**/target/` 目录或编译中间文件永不入库；各 crate 的 `.gitignore` 已写 `/target`，提交前仍必须执行 `git status --short` 与 `git diff --cached --name-only` 核对。
2. **严禁提交字体二进制文件**：`.ttf`、`.ttc`、`.otf` 等字体文件永不入库（H7 版权边界 + 包体纪律）；测试只用代码纯字节构造 fixture（`src/fixture.rs` / `test/font-shaper-rs/fixture.mjs`）或只读加载系统已知路径字体（如 `C:/Windows/Fonts/arial.ttf`，缺失时 Linux 候选或按规则 `t.skip`）。
3. **改 Rust 源码必须同步更新 `dist/*.wasm`**：不允许「只提交 `.rs` 源码改动而 `dist/` 还是旧编译产物」——干净 clone 的用户直接加载的是 `dist/`，漏重编会造成源码与二进制行为不一致的假测试。提交时 `src/`、`Cargo.toml`/`Cargo.lock` 与 `dist/*.wasm` 用明确 pathspec 一起提交。
4. **移植文件保留 PolyForm 出处注释与算法语义**：从 typora `c8b2f04` 移植的布局文件首行必须保留 `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)` 注释，本仓整体许可证为 **PolyForm Noncommercial 1.0.0**（与主仓 `lowpoly-game` `LICENSE` 正文一致；GitHub 仓已为公开开源仓 public，`package.json` `private: true` 仅防误发 npm，ADR-022）；**不手改移植的布局算法语义去凑像素**（只允许最小机械依赖改线，如切断对 `v2.rs` 引用的常量改指）。
5. **纯 Node / cargo 测试纪律**：纯自包含 wasm 测试直接读已提交 `dist/*.wasm`；与外部基线 `layout_kernel.wasm` 的对拍测试通过 `AUDIT_TYPORA_ROOT` 或四级路径解析找只读 oracle，找不到外部基线时按设计 `t.skip`（自包含测试永不因此 skip），且绝不向 `typora-wt-audit` 写任何文件。

---

## 9. 当前阶段执行纪律与禁令速查

- **纯文档 / 未授权浏览器任务**：禁止启动 Chrome、Playwright、任何浏览器（含在腾讯云 `audit-tencent` 远程启动）或微信开发者工具模拟器；禁止 `npm install`；禁止联网。只允许纯 Node 脚本、`npm test` 和只读 `git`/`rg` 查询。
- **已授权浏览器任务**：严格遵守 [`AGENTS.md`](AGENTS.md) §5 的本机 slot / `chrome.lock` 规则（锁与槽在主工作树根 `.team/` 下；释放一律 rename，禁止 `Remove-Item`），或按 §5A 使用腾讯云 `audit-tencent`（一次只开 1 个 Chromium、工作目录在 `~/audit-work/<任务>/`、跑完清理、不占也不伪造本机 `.team` 锁槽、密码永不入库）。
- 禁止修改 `games/*`、`typora-wt-audit`（按 ADR-021 它是只读对拍 oracle，仓库本身永久只读不改）、根仓 `typora/`、根仓 `docs/`、根仓 `AGENTS.md`、根仓 `.gitignore`、根仓 `.gitmodules`、`.team/` 下任何文件内容（锁/槽文件按 §5 协议由 wrapper 原子创建与改名释放除外）；Tower worker 不修改非自己 `Scope` 的 `audit/**` 或 `audit-lab/**` 文件；`docs/` 严格保持 14 篇白名单文件名（00～12 与 `DECISIONS.md`），不新建第 15 篇文档。
- 禁止 worker push 到 `origin`（`Fzcpp/lowpoly-game`）、禁止向 `Fzcpp/lowpoly-game` 开 PR、禁止 worker 直接 push 到 `Fzcpp/audit` 或 `Fzcpp/audit-lab`。本地明确 pathspec 提交后用 `tower.complete` 汇报，由 Tower 评审合并进 `tower-base-20261224`，再由 Chief 同步公开仓并推送至 `Fzcpp/audit`（独立 git 历史）。
- 完整约束请阅读 [`AGENTS.md`](AGENTS.md)、[`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) 与 [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md)。
