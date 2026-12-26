# 10 · 工程手册：仓库拓扑、命令、Chrome 锁/槽、腾讯云执行机与数据格式契约

> 本手册面向在 `audit` 与 `audit-lab` 上干活的执行 agent、评审与 Chief 发布人。所有命令的参数名均**实读脚本源码核对**；命令示例默认在 **Git Bash**（Windows，`bash.exe`）中执行，PowerShell 差异处单独给出。与 `DECISIONS.md` 的对应关系：ADR-001/003/016（`audit` 引擎独立仓双 `.git` 轨、Tower 普通文件跟踪与镜像发布纪律）、**ADR-022（MS1 收口用户拍板：`Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓 `public`、许可证保持 PolyForm Noncommercial 1.0.0 且与主仓 `lowpoly-game` `LICENSE` 正文一致、`package.json` `private: true` 仅防误发 npm、不发公共 npm 包且不为 `audit` 单独开 Pages；`audit-lab` 经用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`——修订 ADR-001/H7 私有定位与 ADR-016 中 `audit-lab` 不挂 gitlink 的旧约定，`audit` 引擎本体仍不挂根仓 gitlink）**、ADR-015（全链路 LF 规范字节）、ADR-018（腾讯云执行机与锁隔离）、ADR-019（AIR1 区段冻结与扩展区段契约）、ADR-020（Tower 默认继承模型与 503/断流保留 worktree 现场接续纪律）、**ADR-021（MS1 用户拍板：布局与字体 Rust 核心收归 audit 自有 crate `crates/audit-layout-kernel`（M71 已合入主干 merge `142a554`）与 `crates/audit-font-shaper`（M72 已合入），外部 `typora-wt-audit` 降级为只读对拍 oracle；`dist/*.wasm` 提交入库，`target/` 与字体二进制永不入库，改 Rust 源码必须重编 `dist/`）**。**ADR-023（用户出差前明确拍板：持续自治高并行推进授权，取代方案 A 的「MS1 后全部 Agent 停机等待用户审核、未经拍板不开新方向」暂停条款；六道闸自检工具、硬门不放宽、诚实证据口径、scope 隔离、独立评审、worker 不直接 push 公开仓而由 Chief 统一同步等纪律全部继续有效）**。自有 Rust crate 的构建与重编命令见 [`../README.md`](../README.md)「Rust 自有 crate 构建与直接使用」小节；MS1 方案 A 历史演进、ADR-023 当前阶段与六道闸快照说明见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §1.1–§1.3（M73 merge `7cc4dcb`、M76 merge `16e6763` 在 `142a554` 生成 `reports/ms1/` 快照；试跑命令 `node tools/ms1/run-ms1-audit.mjs --out out/ms1-recheck` 不覆盖入库快照）。上一次（M104）同步核对基点为 `294d0bc6a6ffc07f5fbebcbb375eefc93e844d22`（历史快照）；**本次（M115）同步核对基点为 `tower-base-20261224 = 381131ec8206c040577c29369a701dfcc6105301`**（短 `381131e`，2026-12-25 09:00:06 +0800 用 `git rev-parse` 实查；在途 merge 持续追加，实时以 `git rev-parse tower-base-20261224` 为准）；该核对基点下 `src/` 实测 **30 个目录**（107 个 `.mjs`）、`tools/` **27 个目录**、`reports/` **19 个目录**、`test/` **64 个测试子目录**（新增目录与明细见 `09` §2 与 `11` §14.20）。本手册其余小节若标注特定历史 commit（如 `c134922`、PR #36 时点 gitlink）属原时点留档；看板 `data/report.json` 条数、`probe.mjs` 资产路径解析等现行状态以本节下方 M115 注记为准。
>
> **最新（M227）同步核对基点（2026-12-25 13:4x +0800 实测）**：`tower-base-20261224 = 1321dc17ca6e4b86314412712868b63ed54f3bea`（短 `1321dc1`，M225 merge，13:41:27 +0800；`66530ce..1321dc1` 为 27 个 merge commit）。该基点下 `src/` **31 个目录 / 111 个 `.mjs`**（0 处 `node:` 导入）、`tools/` **33 个目录**（较 `66530ce` 新增 `font-authority-verify`）、`reports/` **23 个目录**、`test/` **72 个测试子目录** + `smoke.test.mjs`（新增 `font-authority-verify`、`m1-gate`）、`docs/` **14 篇**；全量 `node --test`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）实测 **tests 3443 / pass 3441 / fail 0 / skipped 2 / exit 0**（2 skip 为远端 SSH opt-in；无外部 env 时 pass 3437 / skipped 6）。M208（merge `a7223a7`）已把 `pr-bridge.mjs` 默认 `base` 改为 `main`；M222（merge `c11feb6`）已把 `.github/workflows/pr-gate.yml` 路径过滤补入 `docs/**`；§9.1.3/§9.1.2 已按实测同步。真实 PR #1–#29、合入批次与 M224 回归/M225 修复/M226 复验详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.5 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.37。
>
> **最新（M235）同步核对基点（2026-12-25 15:5x +0800 实测）**：`tower-base-20261224 = a1956fb25b434d6d10048b0f2d433f8bcc95b1e5`（短 `a1956fb`，M233 merge，15:54 +0800；M231/M233/M234 批次 `692d5ce..a1956fb` 为 3 个 merge + 5 个非 merge 提交：M231 `90eb499`、M234 `a341643`、M233 `a1956fb`；整个 `1321dc1..a1956fb` 为 4 个 merge + 6 个非 merge 提交，另含 M227 merge `692d5ce` 与其分支提交 `114cce3`）。**M0b-② 首次达成 `windowValid=true` 正式干净窗（attempt-5，2026-12-25）**：M232 attempt-5 `EXIT=0`、`failedChecks=[]`、`probesPass=true`、`inLockPostDriftRatio=1.1346`、`outerPostDriftRatio=0.9891`、`postDriftRatio=1.1346`、`maxLoadPctObserved=8.47%`、`foreignChromeMax=0`、样本 16/16/32/32、`lockReleased=true`、`pageErrorsTotal=0`；M233 已归档 `reports/baseline/M0B-CLEAN-WINDOW-ATTEMPT-5-REPORT.md`、`m0b-clean-window-attempt-5-formal.json`、`outerMeta-attempt-5.json`（`evaluateCleanWindow` 24/24 checks 全 true），历史 M34 attempt-1/2 `windowValid=false` 文件原样保留。M231（PR #31 merge `c6f3dcc`）把 outer pre/post CPU 探针改为全新短生命周期 Node 子进程（`cpu-probe-child.mjs` + `runCpuLoopProbeInFreshProcess`，冻结参数与 ±25% / `<60%` 硬门零放宽，失败诚实置 `null` 比值 / exit 94），修复 M230 确诊的长驻 Node V8 MemoryReducer idle Mark-Compact GC 2.8–2.9x 伪漂移；M234（PR #33 merge `db4f945`）给 `pr-gate.yml` 补 `reports/**` 触发路径。`test/bench-baseline` 现为 **40 / 40 / 0 / 0**（M231 新增 4 项）；M227 的 3443/3441/0/2 全量数字仍是 `1321dc1` 时点快照（M231 全量实测 3447 tests / 3441 pass / 0 fail / 6 skipped，无外部 env；M235 仅复跑 smoke 与 bench-baseline）。M1/M2/M3 仍未整体通过；详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.6 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.38。
>
> **最新（M242）同步核对基点（2026-12-25 16:5x +0800 实测）**：`tower-base-20261224 = 7f37f13c812b85b0fc7ccf2bd1c2e5d069aa475c`（短 `7f37f13`，M239 merge，16:54:25 +0800；`a1956fb..7f37f13` 的 `--first-parent` 为 **5 个 merge commit + 0 个非 merge 提交**：M235 docs sync `eb517fe`、M240 `af00cfc`、M237 `5046e66`、M238 `d99bf2e`、M239 `7f37f13`；GitHub 只读 API 实查 PR #34–#38 全部 `merged=true`、`base=main`、PR #1–#38 共 38 个全合并，远端 `Fzcpp/audit` `main` HEAD = `ec983ca0e32bb03e1e1decfcfc55ccd482c3fd0f`（PR #38 merge commit））。该基点下 `src/` **31 个目录 / 111 个 `.mjs`**、`tools/` **33 个目录**（M237–M239 在既有 `tools/m1/`、`tools/bench-baseline/`、`tools/gl-gate/` 内加文件）、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **73 个测试子目录** + `smoke.test.mjs`（较 `1321dc1` 新增 `m1-interactions`）、`docs/` **14 篇**。M1 工具链纯 Node 就绪：**M237** `tools/m1/formal-gate-producer.mjs` + `produce-formal-gate-report.mjs`（`audit-m1-measurement-bundle/1` → `audit-m1-formal-gate-report/1`，默认拒写 `reports/`）、**M238** `tools/bench-baseline/wrapper.mjs` `--runner-script`/`--runner-args`/`--runner-args-json`/`--sample-counts-json` + `m1-runner-hook.mjs`（M1 场景计数映射，默认基线/冻结阈值零改动）、**M239** `tools/gl-gate/m1-evidence-adapter.mjs`（GL 四档场景契约适配，缺失为 `null` 不造 0）、**M240** `test/m1-interactions/`（mountIR 公开交互套件 28 例六类，纯 Node 28/28，负控 28/28）。全量纯 Node `node --test --test-concurrency=2`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）**M241 与 M242 各自独立实测均为 tests 3504 / pass 3502 / fail 0 / skipped 2（远端 opt-in）/ exit 0**（`7f37f13`）；定向 `test/m1-gate` **66/66**、`test/bench-baseline` **51/51**、`test/gl-gate` **87/86/0/1**、`test/m1-interactions` **6/6** + `run-suite` **28/28**、`test/smoke` **6/6**（均 exit 0）。**这些只是工具链与纯 Node 测试就绪，不改变硬门结论：M1/M2/M3 仍未整体通过，`reports/` 无 `audit-m1-formal-gate-report/1` 正式产物**；详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.7 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.39，CLI 操作见本文 §2.12。
>
> **最新（M246）同步核对基点（2026-12-25 17:5x–18:0x +0800 实测）**：`tower-base-20261224 = b7e5d67e3c34c601ddc896f2f449625f054fa44c`（短 `b7e5d67`，M243 merge，17:55:11 +0800；`7f37f13..b7e5d67` 的 `--first-parent` 为 **3 个 merge commit + 0 个非 merge 提交**：M242 docs sync `15c373a`（分支 `8bd08b7`+`e026790`）、M244 `efe9093`（分支 `c9d2a23`）、M243 `b7e5d67`（分支 `0daf22e`+`da99154`）；M245 只读全量 survey 停在 `b7e5d67`、领先 0 提交。GitHub 只读 API 实查 PR #39/#40/#41 全部 `merged=true`、`base=main`（PR #40 merge `8357b5f9…`、PR #41 merge `1b2c6d1c…`），PR #1–#41 共 41 个全合并，远端 `Fzcpp/audit` `main` HEAD = `1b2c6d1cfa6eb23a47ed8b7b98d4c6d46b5791d3`）。该基点下 `src/` **31 个目录 / 111 个 `.mjs`**、`tools/` **33 个目录**、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **73 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**，`crates/*/dist/*.wasm` 未修改。**M243**（PR #41）给 `tools/mountir/run-mountir.mjs` 加 `--kernel-mode own-rust`（传 `?kernelMode=own-rust`+内核/字体 wasm 同源路由）与 `--out-dir`（默认 gitignored `audit/out/mountir`、拒写 `reports/`）、`--remote` 远程参考窗编排（ssh `audit-tencent` 的 `audit-with-browser-lock` 内运行，不触碰本机 `.team/chrome.lock`/slots），新增 `tools/mountir/mountir-bundle.mjs` 输出 `audit-m1-measurement-bundle/1`（`coldMount`/`hudL1` 实测，`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 诚实 `null`，窗口旗标全 `false`）；`coldMount.frameMs.max` 保守映射 = `max(raw rAF 样本, cold syncMs)`（R4 实跑 `89.1ms`，raw render-only 0.5ms；首轮远程 `syncMs` 67.2/77.0ms、R4 `coldSyncMs` 89.1/67.6ms），**M1 冷挂载 ≤20ms 仍未达标**；600-burst own-kernel delta 0、`measureText=0`、每 DPR tier l1=1200（`kernelModeLive=own-rust`、`mountTreeCalls=1`、`auditStepCalls=1`、`kernelBoxCount=241`）。**M244**（PR #40）把 `tools/wx-ir-audit/check-wx-sources.mjs` 的 `--out` hardlink 守卫改为 bigint `dev`/`ino` 精确比较（修复 Windows NTFS 文件 ID 超 `Number.MAX_SAFE_INTEGER` 被舍入导致的偶发误报），新增 3 项回归测试。**M245** 在 `b7e5d67` 全量 `node --test --test-concurrency=2`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）实测 **tests 3525 / pass 3523 / fail 0 / skipped 2 / exit 0**（较 `7f37f13` 的 3504/3502 净增 +21 = M243 12+6 + M244 3），`wx-ir-audit` 5× **49/49 exit 0**。**这些仍是纯 Node 测试与远程非独占参考窗证据，不改变硬门结论：M1/M2/M3 仍未整体通过，`reports/` 无 `audit-m1-formal-gate-report/1` 正式产物**；详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.8 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.40，mountIR own-rust 用法与注意见本文 §2.13。
> **最新（M251）同步核对基点（2026-12-25 18:1x–19:2x +0800 实测）**：`tower-base-20261224 = 81296660417b12125c986a332366b4fdfd053839`（短 `8129666`，M249 merge，19:16:27 +0800；`b7e5d67..8129666` 的 `--first-parent` 为 **3 个 merge commit + 0 个非 merge 提交**：M246 docs sync `948b793`（分支 `a86de30`+`369309a`）、M248 `eae9d69`（分支 `a2397c8`，18:56:56）、M249 `8129666`（分支 `e0c6322`，18:59:28）；M247/M250 为只读 survey，无提交/merge。GitHub 只读 API 实查 PR #42/#43/#44 全部 `merged=true`、`base=main`（PR #42 merge `cd660651…`、PR #43 merge `74b3d252…`、PR #44 merge `8b4f3c82…`），PR #1–#44 共 44 个全合并，远端 `Fzcpp/audit` `main` HEAD = `8b4f3c82d7605caff5ec2ece53f94323ffd32f51`；分支名与提交标题沿用了任务单早期编号，本节按 mission 编号 M248=PR #43/`a2397c8`、M249=PR #44/`e0c6322` 引用）。该基点下 `src/` **31 个目录 / 111 个 `.mjs`**、`tools/` **33 个目录**、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **73 个测试子目录** + `smoke.test.mjs`、`prototypes/` 4 个目录、`docs/` **14 篇**，`crates/*/dist/*.wasm` 未修改。**M247**（只读 survey）拆解 M243 own-rust cold mount 67–89ms：97% 耗时在 `ownController.mount()`；纯 Node 剖析冷 53.6–55.4ms vs 暖 15.2–18.7ms（冷启动开销 37.6ms/69%），冷态构成 session 编码/登记链 26.0ms（48%）、`drawPlan.mount` 10.6ms（19%）、pool sync 4.9ms（9%，含 16384×52 Float32Array=3.25MiB 零填充分配）。**M248**（PR #43，commit `a2397c8`，4 文件 +1059/−47）在 `kernel/session.mjs` 加会话级 style/text 编码缓存、fontMetricsId 缓存、tag bytes 缓存与空 bundle 跳过，`src/lk2/frame.mjs` 加字节一致的规范化编码快路径，新增 6 项回归（`test/kernel/style-text-encode-cache.test.mjs` 2 项 + `test/lk2/style-text-encode-cache.test.mjs` 4 项）。**M249**（PR #44，commit `e0c6322`，4 文件 +1080/−183）在 `prototypes/mountir/` 加 `deferPoolPacking` 跳过首遍模板打包、kernel repack 缓冲按活槽数缩容并稳态复用两块同尺寸缓冲、单遍组件展开（不再走 `componentExpander`/`getTreeModel` clone）、惰性 `componentRects`，新增 7 项回归（暖挂载 deferred median 5.234ms vs legacy 7.297ms）。**M250**（wt-250 远程参考窗复测，产物在 gitignored `audit/out/m250-post-opt/`）DPR1 **57.8ms** / DPR2 **62.7ms**，较 M243 首轮 67.2/77.0 降 **14.0%/18.6%**、较 R4 89.1/67.6 降 35.1%/7.2%，仍 >20ms 门约 2.9–3.1×；600-burst `kernelStep=0`/`measureText=0`/每 DPR `l1=1200`（`slotJsMs` K=100 中位 0.029/0.032ms）；`windowValid=false` 非正式窗。全量纯 Node `node --test --test-concurrency=2`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）M251 实测 **tests 3538 / pass 3536 / fail 0 / cancelled 0 / skipped 2 / todo 0 / exit 0**（`duration_ms` 147912.56；2 skip 为既有远端 SSH opt-in；较 `b7e5d67` 的 3525/3523/0/2 净增 +13 = M248 6 + M249 7）；定向 `test/kernel`+`test/lk2` **107/107/0/0**、`test/mountir-kernel` **66/66/0/0**、`test/smoke` **6/6/0/0**（均 exit 0）。**这些仍是纯 Node 测试与远程非独占参考窗证据，不改变硬门结论：M1/M2/M3 仍未整体通过，M1 冷挂载 ≤20ms 仍未达标，`reports/` 无 `audit-m1-formal-gate-report/1` 正式产物**；详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §7.9 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §14.41，M248–M250 优化与复测用法见本文 §2.14。
>
> **最新（M263）同步核对基点（2026-12-25 21:0x +0800 实测）**：`tower-base-20261224 = 43521636fba46e5317d360e887079933ee593182`（短 `4352163`，M254 merge，21:02:21 +0800；`cbd157a..4352163` 为 **5 个 merge commit + 0 个非 merge 提交**：M253 docs `b0a017c`（分支 `891896d`）、M256 `9e46a62`（`410c24f`）、M255 `9c3e50f`（`d908beb`+`440c476`）、M252 `0a7ae37`（`0b08e63`+`0d48f8d`）、M254 `4352163`（`b8e7c4c`+`8a5e442`+`b3169c7`）；M257/M258/M259 为只读 survey 无提交）。GitHub 只读 API 实查 PR #45–#50 全部 `merged=true`、`base=main`（#45 merge `83e973c8…`、#46 `5ca8d64b…`、#47 `e50d2c17…`、#48 `3fcdc8b0…`、#49 `2549eb5c…`、#50 squash `291329076b04d85b0acf8b750fcede5eaebc91d4`），PR #1–#50 共 50 个全合并，远端 `Fzcpp/audit` `main` HEAD = `291329076b04d85b0acf8b750fcede5eaebc91d4`（与 Tower `4352163:audit` tree 的逐 blob 等价未在本节重验）。该基点下 `src/` **31 个目录 / 111 个 `.mjs`**、`tools/` **33 个目录**、`reports/` **23 个目录**（未变）、`test/` **73 个测试子目录** + `smoke.test.mjs`、`prototypes/` 4 个目录、`docs/` **14 篇**。**M252**（PR #49）落地引擎级 boot 预热边界与 `bootPrewarmMs` 单列披露（`tools/mountir/boot-prewarm-manifest.mjs` 单一 manifest + fail-closed 证据契约，GPU 实例缓冲/glyph atlas 延后到首次计时 `mountIR`）；**M254**（PR #50）纯 Node 重放诚实升至 **135/146**（`attr-013` wrapId 修复，11 例已文档化残差）；**M255**（PR #48）M1 视觉证据适配器 + 正式环境 manifest（纯 Node fail-closed，阈值不放宽）；**M256**（PR #47）planner 计划→runtime manager 纯 Node harness。**M257** 远程参考窗（Linux Chromium 140）`coldSyncMs` 主跑 68.2/79.8ms、复跑中位 67.6/66.9ms，`bootPrewarmMs` 205.1/199.0ms；**M258** 本机参考窗（Windows Chrome `159.0.8154.113` + AMD D3D11，slot 非 `chrome.lock`）`coldSyncMs` **59.5/54.6ms**、保守 `frameMs.max=59.5ms`、`bootPrewarmMs` **405.1/120.1ms**，均 `windowValid=false` 非正式窗、≤20ms 仍未达标；**M259** 纯 Node 冷/暖拆解定位优化 A（双深拷贝）/B（style 缓冲编码）/C（glyph 子集烘焙），D（inert placeholder `audit_step`/JS rehearsal 预热）按 `06` §2.4.1 否决，A/B/C 已立项 M260/M261/M262。用法与纪律见本文 §2.15（`§2.14` 已被 M248–M250 占用，本批新节顺延）；全量复跑见 `11` §14.45。历史快照（M227/M235/M242/M246/M251）保留不回改。
>
> **最新（M271）同步核对基点（2026-12-25 22:0x +0800 实测）**：`tower-base-20261224 = 655051af08d13cc789d6afe861d963497f8a062a`（短 `655051a`，M267 merge，21:57:01 +0800；`4352163..655051a` 为 **7 个 merge commit**：M261 `fb4c10a`、M263 `96aa6c0`、M260 `93a77b3`、M262 `69fee38`、M264 `328fbe9`、M268 `9d4de34`、M267 `655051a`；M266/M269 为只读 survey 无提交，M265 在途未合入）。GitHub 只读 API 实查 PR #51–#56 全部 `merged=true`、`base=main`（#51 `cf68620…`、#52 `feeb47f…`、#53 `9d7817e…`、#54 `6a5dbbd…`、#55 `9efb69a…`、#56 `9bda1a6…` 含 M267+M268），远端 `Fzcpp/audit` `main` HEAD = `9bda1a6c0096…`。自有布局内核 wasm 已由 M267 改为 **590,910 B / sha256 `fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`**（677,514 B/`f43bf2e2…7c6` 为已合入历史节快照，保留不回改；本手册描述当前产物的表述已同步新值，见 §2.7/§2.13/§2.16）；`audit/AGENTS.md` 与 `audit/README.md` 的现行 wasm 表述不在本批 docs scope 内，另行同步。**M269** 本机参考窗组合复测 `coldSyncMs` **43.1/48.9ms**（保守 48.9，M258 为 59.5/54.6）、像素三臂与 M264 R2 逐字相同，仍 `windowValid=false` 非正式窗、≤20ms 未达标；全量复跑见 `11` §14.48，用法见本文 §2.16（` §2.15` 已被 M252–M259 占用，本批顺延）。
>
> **最新（M280）同步核对基点（2026-12-25 23:0x +0800 实测）**：`tower-base-20261224 = 5b03fb656af7be2ec1eaeceadd939221ed62c553`（短 `5b03fb6`，M265 merge，22:58:36 +0800；`655051a..5b03fb6` 为 **7 个 merge commit**：M271 `908aeb3`、M274 `a5a3b62`、M276 `8d116be`、M270 `aab9a9a`、M272 `9e42d94`、M275 `f067eb0`、M265 `5b03fb6`；M273 为只读 survey 无提交）。GitHub 只读 API 实查 PR #57–#64 全部 `merged=true`、`base=main`（#57 `6d05cb4e…` M271、#58 `0628e2bc…` M274、#59 `b7dd215f…` M276、#60 `21ddeb76…` M159 同步、#61 `5904556e…` M270、#62 `ebde4372…` M272、#63 `eeef2ac1…` M275、#64 `d1775796…` M265），远端 `Fzcpp/audit` `main` HEAD = `d17757966089…`。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（新增 `src/platform/wx/`）、`tools/` **35 个目录**（新增 `tools/m2/`、`tools/wx-build/`）、`reports/` **23 个目录**、`test/` **75 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 本批未变，仍为 **590,910 B / sha256 `fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`**（677,514 B/`f43bf2e2…7c6` 为 M71 合入时点快照，保留不回改；`audit/AGENTS.md` 与 `audit/README.md` 的现行 wasm 表述不在本批 docs scope 内，另行同步）。**M270** 本机参考窗子段实测 `bridgeLayoutFull` 27.5/21.1ms（内 `auditStep` 9.9/9.1ms）、保守 coldSync 54.3ms 仍未达标；**M265** 远端双跑 run5 `bridgeInstalled 2/2`、`pageErrors 0` 但 0/2 一致（`--detail-rarity` 缺失属真实缺陷）；**M275/M276** 均为 L1 静态层（shim 27 实现/89 拒绝、真合集静态门主包 1,771,423 B）。用法见本文 §2.17，全量复跑见 `11` §14.49。
>
> **最新（M284）同步核对基点（2026-12-26 00:1x +0800 实测）**：`tower-base-20261224 = 944bce3c8e1306a7f5645d81e294a999dc9c481e`（短 `944bce3`，M281 merge，00:11:39 +0800；`5b03fb6..944bce3` 为 **6 个 merge commit**：M277 `c78bc3a`、M279 `934e120`、M280 `cc1933a`、M278 `e0de42d`、M283 `5570db2`、M281 `944bce3`；M282 为只读 survey 无提交）。GitHub 只读 API 实查 PR #65–#70 全部 `merged=true`、`base=main`（#65 `208391e9…` M277、#66 `8f40e089…` M279、#67 `aef351f0…` M280、#68 `13697a31…` M278、#69 `9e8231b2…` M283、#70 `82f42aff…` M281），远端 `Fzcpp/audit` `main` HEAD = `82f42affe3a1…`。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**、`tools/` **35 个目录**、`reports/` **23 个目录**、`test/` **75 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 本批未变，仍为 **590,910 B / sha256 `fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`**（677,514 B/`f43bf2e2…7c6` 为 M71 合入时点快照，保留不回改；`audit/AGENTS.md` 与 `audit/README.md` 的现行 wasm 表述不在本批 docs scope 内，另行同步）。**M282** 本机参考窗 `coldSyncMs` **48.1/47.4ms**（保守 48.1，M270 为 54.3/45.4）、像素三臂与 M264 R2 逐字相同、M279 懒烘真触发残差 0；**M283** own-rust 进度条颜色修复后参考窗 `vsChrome paint` 两 DPR 过门（0.00307/0.00337）、`irVsOld` 双 DPR PASS、`blob`/`ink`/`inkMass` 仍 fail；**M281** 远端 9 款巡检 `bridgeInstalled 9/9`、全臂 `pageErrors 0`、严格一致 5/9、原生确定 4/9（M2 硬门未达成）。用法汇总与参考窗口径见本文 §2.18，全量复跑见 `11` §14.52。
>
> **最新（M290）同步核对基点（2026-12-26 01:1x +0800 实测）**：`tower-base-20261224 = 2ff181d490a2e3c3ae6a31536c25d63245e2ab24`（短 `2ff181d`，M288 merge，01:03:42 +0800；`944bce3..2ff181d` 的 `--first-parent` 为 **4 个 merge commit + 0 个非 merge 提交**：M287 `e80195f`（00:24:26 +0800）、M284 docs sync `a62df71`（00:28:07）、M285 `6f8e556`（00:59:44）、M288 `2ff181d`（01:03:42）；M286/M289 为只读 survey 无提交）。GitHub 只读 API 实查 PR #71–#74 全部 `merged=true`、`base=main`（#71 `69e225d8…` M287、#72 `0cab169a…` M284、#73 `0e8efafe…` M285、#74 `7ee7e858…` M288），远端 `Fzcpp/audit` `main` HEAD = **`7ee7e85834d0…`**（与任务单基点内层 `main 7ee7e85` 一致）。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**、`tools/` **35 个目录**、`reports/` **23 个目录**、`test/` **75 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 已由 M285 改为 **584,723 B / sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`**（590,910 B/`fe139014…a6e` 为 M267 时点快照，677,514 B/`f43bf2e2…7c6` 为 M71 合入时点快照，均保留不回改；本手册描述当前产物的表述已同步新值，见 §2.7/§2.13/§2.19）；`audit/AGENTS.md` 与 `audit/README.md` 的现行表述不在 `audit/docs/**` scope 内，仍待其 owner 同步。**M289** 本机参考窗 `coldSyncMs` **50.4/44.5ms**（复跑中位 47.7/42.9）、`poolSyncExcludingApplyMs` **1.1/1.2**（M282 为 3.1/2.6）、像素三臂与 M283 逐字相同，仍 `windowValid=false` 非正式窗、≤20ms 未达标；**M287** 纯 Node `poolSync` 冷中位 14.83→6.72ms、排除 apply 6.53→2.27ms、池字节/盒/计数逐字节一致；**M288** `wx-build` 删空 `workers` 默认 + `--appid` 注入 + `--wasm/--font` 拷入包、启动器 L3 探针（R1 模拟器实测 `subpackage loaded`/`air1 sections=2`/`canvas2d ok`，R2 后因开发者工具登录过期 `APPID_ERROR` 阻塞未重跑，`EV-WASM-01`/`EV-FONT-01` 仍 pending）。用法见本文 §2.19，全量复跑见 `11` §14.57。
>
> **最新（M304）同步核对基点（2026-12-26 01:5x +0800 实测）**：`tower-base-20261224 = 04f9425549c044a14df122c2557e21bc09340a01`（短 `04f9425`，M296 merge，01:47:49 +0800；`2ff181d..04f9425` 的 `--first-parent` 为 **7 个 merge commit + 0 个非 merge 提交**：M290 docs sync `ada9294`（01:26:30）、M299 `19bd809`（01:33:10，分支 `2d86c3b`+`fed4fe3`）、M291 `95f47dd`（01:38:08，分支 `11da0c1`+`63ca433`+`9b3e8ac`）、M302 `22577c7`（01:39:02，分支 `f5d5d41`）、M298 `5c68a55`（01:42:04，分支 `80f6385`+`8b9e916`）、M300 `46f38bd`（01:43:28，分支 `f412d90`+`a408b32`）、M296 `04f9425`（01:47:49，分支 `4327e50`+`4a46152`+`81270db`）；M297 在该基点尚未合入、写作期间以 `dd3e560`（PR #82）合入，M301 尚未合入（`04f9425` 核对时点分支 tip 为 `ada9294`；其后于 02:07 提交 `c92b3e3` 并交卷待评审，现 tip 为 `c92b3e3`，parent `ada9294`，对 `04f9425`/`dd3e560` 均非祖先），详见 `09` §7.16）。内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读 PR #76–#81 全部 `merged`（#76 squash `729834b…` M299、#77 merge `66140d6…` M291、#78 merge `4dcc17f…` M302、#79 merge `4fcd6d8…` M298、#80 merge `c0f128e…` M300、#81 merge `e9637af…` M296），落笔时 `main` 已再推进至 PR #82（`a6719b7…` M297）。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（新增 `tools/m3/`）、`reports/` **23 个目录**（未变）、`test/` **76 个测试子目录** + `smoke.test.mjs`（新增 `test/m3/`）、`docs/` **14 篇**；自有布局内核 wasm 本批未变，仍为 **584,723 B / sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`**、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`**（M299 已把 `audit/README.md` 与 `audit/AGENTS.md` 的现行表述同步至此二值；677,514 B、590,910 B 与 105,858 B 为历史时点快照保留不回改）。**M299** 已同步 README/AGENTS 当前 wasm 与 `2ff181d` 全量计数；**M291** `applyKernelDrawList` 标量快写+平坦分组+直连脏扫描（池字节/盒/sha 逐字节一致，纯 Node）；**M302** pr-gate 路径补 `README.md`/`AGENTS.md`（纯根文档-only PR 亦触发双 job）；**M298** `validatedContext` 按区间复用（上限 8、失败不缓存、错误逐字一致）；**M300** `texSubImage2DCalls` 与 `lazyBakedGlyphCount` 三路披露（缺测恒 `null`）；**M296** L4 探针（7 节）+ 设备×微信×基础库矩阵模板（7 项恒 `pending`/`unverified`）+ fail-closed 验收 CLI（`tools/m3/check-l4.mjs`，用法见 §2.20）。全量纯 Node 三跑口径（默认并发 3848/3837/9/2 exit 1；`--test-concurrency=2` 两跑均 3848/3845/1/2 exit 1，失败为墙钟预算齿跨跑轮换、隔离单跑 2/2 PASS）见 `11` §14.58。**M1/M2/M3 仍未整体通过**（M296 只补探针/模板，恒 pending）。
>
> **最新（M309）同步核对基点（2026-12-26 02:2x +0800 实测）**：`tower-base-20261224 = 594a60ca8a3491c851da3fdba120c9cd669938a6`（短 `594a60c`，M301 merge，02:23:07 +0800；`04f9425..594a60c` 的 `--first-parent` 为 **6 个 merge commit + 0 个非 merge 提交**：M297 `dd3e560`（01:54:23，分支 `9df15ad`+`fc895cd`）、M304 docs sync `1f1f364`（02:16:59，分支 `40ea9de`+`fa8aeee`）、M306 `f747afd`（02:18:26，分支 `110c62f`+`c3280eb`）、M305 `bf2b2b6`（02:19:01，分支 `983188d`+`95859fb`）、M307 `2615d52`（02:19:33，分支 `42082a3`）、M301 `594a60c`（02:23:07，分支 `81816e4`+`70b34ed`），详见 `09` §7.17）。内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读 PR #82–#87 全部 `merged`（#82 merge `a6719b7…` M297、#83 squash `14f3868…` M304、#84 merge `de14820…` M306、#85 merge `f7bf306…` M305、#86 merge `9fb713c…` M307、#87 merge `a02b24a5134a…` M301），`main` HEAD = `a02b24a`。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`docs/` **14 篇**；自有布局内核 wasm 已由 M306 更新为 **575,947 B / sha256 `fd143c86aa9666c49234cb3a0b72f6bcdbee43669343a4e98b526f9721b6ac82`**（584,723 B/`cb125300…53f` 为 M285 时点快照、573,656 B/`992c595b…` 为 R1 已证伪中间值，均保留不回改）、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`** 未变（本任务 `sha256sum`+`wc -c` 复算一致；`audit/README.md` 与 `audit/AGENTS.md` 的现行表述已由本任务同步至此二值）。**M297** DOM-mirror 文本按 preset 槽位几何绝对定位 + 不可见盒裁剪（参考窗 `vsChrome` 相对 M283 大降，`blob` 7/49、`ink` 0.685/1.414、`inkMass` 0.217/0.299 仍红）；**M305** 冷 JS 路径（别名直读/单遍 styleBuf/预分配 records，纯 Node 冷中位约减半）；**M306** touched 收缩（ASCII 比较/pub(crate) 窄化/字节窗搜索，R1 f32 直解析被评审证伪、r2 恢复 f64）；**M307** 图集烘焙 24→48px（格 32×72、图集 512×432，`ink` 0.377/1.002、`inkMass` 0.089/0.148，DPR2 `blob` 49 不变仍红）；**M301** M2 settle 等待 + metro/clash 轨迹收口（远端双跑 `nativeDeterministic`/`bridgeMatched` 均 7/9、未达 9/9）。只读 survey：**M303** 本机参考窗被他方 node 负载污染整批无效（四跑 DPR1 中位 54.4–231.4ms），但 M300 新键浏览器验证非 null（`texSubImage2DCalls` 冷挂载 1/1、real-AIR1 3/3、懒烘增量 3）；**M308**（简报称在途、落笔时已交卷）安静窗双跑保守 49.7ms 仍 ≈2.4× 门。全量纯 Node 复跑口径见 `11` §14.59。**M1/M2/M3 仍未整体通过**。
>
> **最新（M317）同步核对基点（2026-12-26 03:2x +0800 实测）**：`tower-base-20261224 = 216d2c6e86bf6f182e2c3fabd5bcaae43ba3252f`（短 `216d2c6`，M315 merge，03:21:26 +0800；`594a60c..216d2c6` 的 `--first-parent` 为 **5 个 merge commit**：M309 docs sync `5ea0cc7`（02:42:06，分支 `7c24712`+`7baaa66`）、M311 `deb5690`（02:45:37，分支 `12d0c9e`+`f47a10f`）、M312 `6f7c091`（02:46:05，分支 `d8e07c2`）、M314 `402951d`（03:20:48，分支 `5c2284e`+`f5fb7e0`）、M315 `216d2c6`（03:21:26，分支 `ee634da`），详见 `09` §7.18）。内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读 PR #89–#92 全部 `merged`（#89 merge `5629567…` M311、#90 merge `2e4846f…` M312、#91 merge `aa5c8e8…` M314、#92 merge `348b297…` M315），`main` HEAD = `348b297`（分支名中的 `m315`/`m316` 为历史沿用，内容以 tip 标题为准）。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`docs/` **14 篇**；自有布局内核 wasm 已由 M314 更新为 **565,236 B / sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`**（575,947 B/`fd143c86…ac82` 为 M306 时点快照、565,141 B 为 M314-R1 已证伪中间值、584,723 B/`cb125300…53f` 为 M285 时点快照，均保留不回改）、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`** 未变（本任务复算一致；`audit/README.md` 与 `audit/AGENTS.md` 的现行表述已由本任务同步至此二值）。**M311** draw-plan 池/脏队列/scratch 懒增长（**内存分配量下降为【代码实证】**：`slotF32`/`packedF32` 851968→26624 floats、dirty 524288→8192 项；**冷时间 delta 按 M311 R2 评审撤回归因【估算/推断】**——`before.log`→`after.log` 的 16.67→6.24 仅作原始日志，同目录 `before2.log`（02:33 与 after 同分钟，中位 `drawPlanMount` 7.76/`syncTotalMs` 49.59/`auditStep` 11.93）显示 before 两批自身差超 before→after 差、墙钟含漂移；R2 补 `packedF32` 重绑同步与真实执行的 defer-scratch 牙齿；浏览器以 M313/M316 为准）；**M312** 顶点着色器轴对齐盒整数 CSS px 半入吸附 + DOM 镜像 progress fill 圆角（参考窗重采 `blob` 7/49→0/0、`paint` 0/0、`ink`/`inkMass` 与 M307 逐字相同，`vsChrome` 仍因 DPR2 `ink` 红）；**M314** touched 第 3 轮收缩（删可达 `format!`、子解析器 `#[inline(never)]` + 默认短路、`field_index` 二分、会话预尺寸；touched 172→152、codesizes −10.2%；**R1 坑位**：feature 条目以 `=` 拼接破坏 `FontSignature` 一致性致整树 `PROTOCOL_ERROR`，**R2** 恢复空格分隔 + 7 例 feature parity）；**M315** 字形 quad 基线整数 CSS 吸附 + 图集烘焙基线 53（`startY + offset(quadH) === Math.round(designBaseline)`；参考窗 DPR1 `ink` 0.337/`inkMass` 0.069、DPR2 `ink` 0.517/`inkMass` 0.135，仍红 0.017）。只读 survey：**M313** 安静窗双跑 `coldSyncMs` 45.0/48.8 与 45.5/47.3，保守 48.8ms 与 M308 同量级（≤20ms 未达标）。落笔时点在途、其后已完成：**M316**（安静窗 survey）其后 `merged`（run1 `coldSyncMs` 42.2/40.4、`auditStep` 7.4/6.9；run2b 46.1/43.8、7.7/7.9；run2 污染 104.3/104.9 剔除，保守 46.1 仍 ≈2.3× 门，`windowValid=false` 非正式窗）；**M310**（M2 残差）其后 `completed`（远程 sweep 27/27 arms、native/bridge 均 9/9、pageErrors 0；tower `d2d8e6f`/PR #93 `b261c02` 晚于本注记基点 `216d2c6`，仅补记结果、正式窗 M2 通过仍待正式窗复测）。全量纯 Node 复跑口径见 `11` §14.60（本任务默认并发单跑 3906/3902/2/2、exit 1，2 项墙钟齿隔离 2/2 PASS）。**M1/M2/M3 仍未整体通过**。
>
> **最新（M341）同步核对基点（2026-12-26 05:28 +0800 实测）**：`tower-base-20261224 = cf6c0de7`（短 `cf6c0de7`，M340 merge；`d20dea6f..cf6c0de7` 的 `--first-parent` 为 **4 个 merge commit**：M333 `455a3472`（04:59:46）、M327 `122a3cc8`（05:01:50）、M328 `73ceec81`（05:12:26）、M340 `cf6c0de7`（05:23:20），详见 `09` §7.20）。GitHub 只读 API 实查 PR #100（M325，merge `8ea1fb2…`）、#102（M333，merge `5a1c7ddf…`）、#103（M320+M327 追平，merge `ea4fcd02…`）、#104（M328，merge `ed03e566…`）、#105（M340，merge `d0d81387…`）全部 `merged=true`、`base=main`，五 PR head 的 `directed-tests`/`scope-guard` 均为 `success`，远端 `Fzcpp/audit` `main` HEAD = `d0d81387`；在途 **M331/M335/M336/M337/M339** 经 `merge-base --is-ancestor` 实查均未合入。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`docs/` **14 篇**；自有布局内核 wasm 仍为 **565,236 B / sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`**、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`** 未变（本任务复算一致；`audit/README.md` 与 `audit/AGENTS.md` 的现行表述已由本任务同步至此二值与本批全量口径）。**M325** 冷批量写槽（简报约 −40%）；**M320+M327** 追平（`normalizeTextBundle` 回 legacy、保留 `isAlreadyNormalizedBundleForMount`，`content-key` 隔离 10/10）；**M333** 两页一行图集打包 1024×1296 ≤2048；**M328** 外尾融合 + `lastInputTrajectory` 可枚举 accessor 惰性轨迹（5 轮评审）；**M340** 熔断负例 drill（纯 Node，exit 0/1/2）；survey **M332**（`audit_step` 86–87% Liftoff 编译、11 项候选）、**M334**（M1 readiness G1–G6、dry-run 三态 fail-closed）、**M338**（M2 readiness G1–G10、估算 8–13 人日）与主管四裁决（`DECISIONS.md` ADR-024）。全量纯 Node 复跑见 `11` §14.62（本任务在 `cf6c0de7` 树默认并发单跑 4075/4071/2/2、exit 1；2 红均为墙钟齿、隔离双文件 10/10 PASS；smoke 6/6 exit 0；较 `df5c3e3` 的 3988 净增 +87 逐项对账）。**M1/M2/M3 仍未整体通过**。
>
> **最新（M353）同步核对基点（2026-12-26 06:27 +0800 实测）**：`tower-base-20261224 = 18d1ef927bfffd0163f82b179773d0996fbb3059`（短 `18d1ef92`，M347 merge，06:21:32 +0800；`cf6c0de7..18d1ef92` 的 `--first-parent` 为 **12 个 merge commit + 0 个非 merge 提交**：M331 `0fbe2f09`（05:31:49）、M337 `ae27f06c`（05:33:56）、M336 `f7dc592c`（05:34:44）、M339 `9b939218`（05:37:16）、M341 docs `168e818b`（05:45:42，分支 `2479f141`+复审修复 `da35311a`）、M344 `74b3f6b3`（05:59:23）、M335 `9186ba6b`（06:08:59）、M346 `d34bad0c`（06:09:47）、M342 `d72a87f5`（06:11:23）、M345 `f33e3ff1`（06:14:46）、M343 `ecf24c22`（06:19:36）、M347 `18d1ef92`（06:21:32），详见 `09` §7.21）。GitHub 只读 API 实查 PR #106–#117 全部 `merged=true`、`base=main`，十二 PR head 的 `directed-tests`/`scope-guard` 均为 `success`，远端 `Fzcpp/audit` `main` HEAD = **`a9fda8f5`**（PR #117 merge），内层仓 `main` tree `941ddb9f2782880de0263e4f23cc419d04cc0d71` 与 `18d1ef92:audit` 子树 tree 相同；M341 记为在途的 **M331/M335/M336/M337/M339 均已在 `18d1ef92` 合入**（M331/M337/M336/M339 早于 M341 merge，M335 于 06:08:59 合入）；未合入 **M348（active，tip `62e52b86`）、M349（completed 未合入，tip `56fb4689`）、M350/M351/M352（active，无新提交）** 与 **M326 L3 登录过期 blocker** 如实登记。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录**、`reports/` **23 个目录**、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 经 M337（536,976 B / `f41c2ac7…8e14`）与 M342 更新为 **531,906 B / sha256 `c4fe76d19f84e0b513602f49781a11340428bb62005e51f93e772a6471f96ca8`**（565,236 B / `223ba4bb…7866` 为 M314–M341 时点快照保留不回改）、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`** 未变（本任务复算一致；`audit/README.md` 与 `audit/AGENTS.md` 的现行表述已由本任务全量同步）。**M331** kernel session 冷编码（PR #106）；**M337**→**M342** wasm touched codesize 两轮收缩（touched codesize 483,264→463,816→418,164 B，布局输出 hash 不变）；**M336** glDraw/scroll 臂（仅 `battleNoBackdrop` 可测=1）；**M339** M2 正式门 schema/evaluator（15 门）；**M344** 冷卡组计时臂；**M335** official golden 采集（gitignored 参考语料 `corpusHash 891540ad…`，原版屏≠mountIR preset）；**M346** M2 producer+CLI；**M345** `goldenKind` 强制 official-golden；**M343** opt-in 双臂 + 本地 ABBA runner；**M347** M1 formal bundle 装配层。全量纯 Node 复跑见 `11` §14.63（本任务在 `18d1ef92` 树默认并发单跑 **4302/4300/0/2、exit 0**，`duration_ms` 117455.2085；smoke 6/6 exit 0；较 M341 的 4075 净增 +227 逐项对账）。**M1/M2/M3 仍未整体通过**。
>
> **最新（M366）同步核对基点（2026-12-26 07:40 +0800 实测）**：`tower-base-20261224 = 0b8328b1bb4af70e23ea276798ea9ee163f96390`（短 `0b8328b1`，M365 merge，07:35:45 +0800；`18d1ef92..0b8328b1` 的 `--first-parent` 为 **15 个 merge commit + 0 个非 merge 提交**：M349 `b5543a78`（06:35:57）、M351 `f446a605`（06:45:05）、M352 `e872a83e`（06:47:59）、M348 `462d018b`（06:52:54）、M350 `07efe7ca`（06:53:02）、M353 docs `d30d5a4a`（06:53:55）、M354 `ac6bd289`（07:02:19）、M356 `c34cf9d3`（07:04:00）、M359 `e0c6603c`（07:12:39）、M355 `66ea6bdf`（07:13:42）、M360 `91d1a89c`（07:23:06）、M362 `c34eec2f`（07:23:58）、M358 `14d39c92`（07:25:04）、M361 `0ab14453`（07:30:12）、M365 `0b8328b1`（07:35:45），详见 `09` §7.22）。GitHub 只读 API 实查 PR #118–#132 全部 `merged=true`、`base=main`，十五 PR head 的 `directed-tests`/`scope-guard` 均为 `success`，无 open PR；远端 `Fzcpp/audit` `main` HEAD = **`236ea2ee`**（PR #132 merge，2026-12-25T23:37:09Z），内层仓 `main` tree `036b9c34…` 与 `0b8328b1:audit` 子树 tree 相同。写作期间 tower-base 两次前进（M361 `0ab14453` → M365 `0b8328b1`），本任务快进后复测；M348/M349/M350/M351/M352 已合入，M357 被 abandon、M367 接管在途，M363/M368/M369 在途无新提交，M364 completed 待评审（落笔快照时点 tip `0a277f45`；交卷前已合入 `97c4fb03`，见下方补注），**M326 L3 登录过期 blocker** 未变。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录**、`reports/` **23 个目录**（`reports/dom-p0` JSON/MD 由 M365 刷新：pure-js 146/146、bridge-over-dom-adapter 139/146）、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 经 M351（530,888 B / `37c1a16e…e9cf`）与 M355 更新为 **530,643 B / sha256 `26c4d4bebb57801888668766c39cc99c30474774306888f1104b21a26f3e20ac`**（531,906 B / `c4fe76d1…6ca8` 为 M342–M349 时点值保留不回改）、FontShaper **120,527 B / `ca83ccb0…669e`** 未变（本任务复算一致）。**M349** pageerror 正式节构建器（PR #118）；**M351/M355** wasm touched 两轮收缩（touched codesize 418,164→371,564→352,904 B，布局输出 hash 不变）；**M352** 真浏览器熔断负例驱动（PR #120，假浏览器单测 19 项，真实 Chrome 未落盘【未证实待验】）；**M348/M365** DOM P0 pure-js 146/146（组件级合成差分，bridge-over-dom-adapter 139/146，非真游戏双跑）；**M350/M358** 正式 P0 轨迹 + 本机单臂参考 smoke（`ok=false`：boxhead 19/19 过，clash-royale 1 项 paired-touch travel fail-closed，非正式窗）；**M354** M2 bundle 装配；**M356/M361** pageerror 四通道采集器与 remote-worker 接线；**M359** audit bundle 指纹绑定；**M360** M2 单窗编排器；**M362** docs/05 同步。全量纯 Node 复跑见 `11` §14.64 D（本任务在 `0b8328b1` 树默认并发单跑 **4545/4541/2 fail/2 skipped、exit 1**，`duration_ms` 112519.1597；2 红均为墙钟阈值齿、隔离重跑 15/15 与 8/8 全过，smoke 6/6 exit 0；较 `18d1ef92` 的 4302 净增 +243 逐项对账）。**M1/M2/M3 仍未整体通过**。
>
> **交卷前终查补注（M366，2026-12-26 07:48 +0800 实测）**：落笔后 tower-base 再合入 `97c4fb03`（M364，07:43:26，PR #133 merge `16949ca8`，tree `24763580`）与 `6598eb63`（M367，07:46:05，PR #134 merge `a9f31450`，tree `45f5bb4a`），当前 `tower-base = 6598eb63`、远端/内层 `main` = `a9f31450`（tree `45f5bb4a` 同 `6598eb63:audit`，无 open PR）；M368/M369 completed（尖 `39dd6f62`/`032ba76f`，未合入待评审）、M370/M371/M363 active 无新提交；本文全量与定向实测数字绑定 `0b8328b1` 快照，详见 `11` §14.64 E 补注。
>
> **最新（M381）同步核对基点（2026-12-26 08:2x +0800 实测）**：`tower-base-20261224 = ba2ea37fb0d38c60c9aaa6ca67fc63a78798b777`（短 `ba2ea37f`，M373 merge，08:19:44 +0800；`082d1fd8..ba2ea37f` 的 `--first-parent` 为 **8 个 merge commit + 0 个非 merge 提交**：M371 `65fd25ba`（08:01:56）、M363 `5252dfa0`（08:02:58）、M372 `eae0f3f9`（08:07:24）、M370 `bb3790e6`（08:14:19）、M376 `c90a69b1`（08:15:51）、M374 `ab168f31`（08:16:40）、M377 `68e153c9`（08:18:41）、M373 `ba2ea37f`（08:19:44），详见 `09` §7.23）。GitHub 只读 API 实查 PR #133–#144 全部 `merged=true`、`base=main`，十二 PR head 的 `directed-tests`/`scope-guard` 均 `success`；**PR #145（M373）`state=open`、`merged=false`**（head `e8793ab6`、双检查 `success`、head tree `e5546b10` 同 `ba2ea37f:audit`）。远端 `Fzcpp/audit` `main` HEAD = **`6b28369f66e65b600205b59ae9f536ca7c7f7e65`**（PR #144 merge，2026-12-26T00:20:22Z），内层仓 `main` HEAD 同为 `6b28369f`、tree `ebdf16c8…` 与 `68e153c9:audit` 子树 tree 相同（M373 尚未进远端，Tower `ba2ea37f:audit` tree `e5546b10` 领先一个 M373 合入）。`0b8328b1`→`082d1fd8` 间已并入 M364 `97c4fb03`、M367 `6598eb63`、M368 `6f5e6a01`、M369 `a6084b8f` 与 M366 docs `082d1fd8`；在途 **M375** completed 未合入（尖 `a7bffb76`）、**M378/M379/M380/M382** active 无新提交、**M326 L3 登录过期 blocker** 未变。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录**、`reports/` **23 个目录**（本批无新报告目录；`reports/dom-p0` 未改：pure-js 146/146、bridge-over-dom-adapter 139/146）、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 经 M363（PR #139）更新为 **525,322 B / sha256 `ff2d5bc58ca4c49266d99861119f3525e61639c009ce4c5e27c70ade27efc23d`**（530,643 B / `26c4d4be…20ac` 为 M355–M362 时点值保留不回改）、FontShaper **120,527 B / `ca83ccb0…669e`** 未变（本任务复算一致）。**M371** pageerror 采集器接入 local dual-run 与 optin-arm（PR #138）；**M363** `audit_abi` 冷 outlining 与局部排序（wasm 530,643→525,322 B）；**M372** sweep-safe boxhead stage-lock / crossy-road exit 轨迹（PR #140）；**M370** M2 formal bundle assembly CLI（PR #141）；**M376** wrapper outerMeta 三方校验一致性测试（PR #142）；**M374** official golden → vsChrome 指标桥（PR #143）；**M377** docs/12 §9 经验条目 + AGENTS §1A（PR #144）；**M373** M1 formal window 默认驱动绑定（tower `ba2ea37f`，公开 PR #145 open）。全量纯 Node 复跑见 `11` §14.65 D（本任务在 `ba2ea37f` 树默认并发单跑 **4737 tests / 4735 pass / 0 fail / 2 skipped / exit 0**，`duration_ms` 96108.0209，Node `v24.15.0`；2 skip 为远端 SSH opt-in；smoke 6/6 exit 0；较 M366 `0b8328b1` 的 4545 净增 +192 逐项对账）。**M1/M2/M3 仍未整体通过**。

> **交卷前终查补注（M381，2026-12-26 08:3x +0800 实查）**：主快照落笔后 tower-base 又合入 M375 `41115701`（08:29:57，PR #146 已合并，wasm 525,322→**524,588 B / `54d657b1…b6b2`**，hygiene pin 同步）、M382 `bd70dffc`（08:31:42，PR #147 open）、M380 `7882e66e`（08:32:27，PR #148 open）→ 最新 `tower-base = 7882e66e`，最新 wasm = **524,588 B / `54d657b1b78b5c80ff234ccc468c788934790228e408f6827977f2b3e242b6b2`**；公开仓 PR #145（M373）、PR #146（M375）均已合并，远端/内层 `main` = `9bf3df32`（tree `afa49415` 同 `41115701:audit`），PR #147/#148 仍 `state=open`（双检查 `success`）；M378/M379 completed 未合入，M383/M384/M385 active 无新提交；`7882e66e` 静态口径 481 个 `.test.mjs` / 4656 声明（运行时未重跑）。本文全量与定向实测数字绑定 `ba2ea37f` 快照，详见 `11` §14.65 E 补注。

> **最新（M390）同步核对基点（2026-12-26 08:5x +0800 实测）**：`tower-base-20261224 = 602feba14df7c60e1ee7776300f6ca580a761e2f`（短 `602feba1`，M381 docs merge，08:49:07 +0800；`ba2ea37f..602feba1` 的 `--first-parent` 为 **8 个 merge commit + 0 个非 merge 提交**：M375 `41115701`（08:29:57）、M382 `bd70dffc`（08:31:42）、M380 `7882e66e`（08:32:27）、M379 `dbca68f3`（08:39:01）、M378 `b8f2b33f`（08:41:35）、M385 `bdb9da06`（08:44:03）、M386 `674c4268`（08:47:02）、M381 docs `602feba1`（08:49:07），详见 `09` §7.24）。带 token GitHub API 实查 **PR #142–#153 共 12 个全部 `merged=true`、`base=main`、`commits=1`**，各 head 的 `directed-tests`/`scope-guard` 均 `success`（#142–#145 为 M376/M374/M377/M373，已在 §2.27/`09` §7.23 登记；#146–#153 为本批 M375/M382/M380/M379/M378/M385/M386/M381 docs）；远端 `Fzcpp/audit` `main` HEAD = **`b59137f9adacbba0b8217422e45bd21a52a9a916`**（PR #153 merge，2026-12-26T00:50:30Z），tree **`25c17a63e0068d7b49149bd6458545bb311fa332`**，主检出内层仓 `main` 同 HEAD/tree，Tower `602feba1:audit` tree 亦 `25c17a63`（两轨逐 tree 等价）。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录**、`reports/` **23 个目录**（`reports/dom-p0` 未改：pure-js 146/146、bridge-over-dom-adapter 139/146）、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 经 M375（PR #146）更新为 **524,588 B / sha256 `54d657b1b78b5c80ff234ccc468c788934790228e408f6827977f2b3e242b6b2`**（525,322 B / `ff2d5bc5…c23d` 为 M363–M372 时点值保留不回改；hygiene pin 同步 524588、预算 ≤584,723 B 不变）、FontShaper **120,527 B / `ca83ccb0…669e`** 未变（本任务复算一致）。**M375** 热路径 CompiledStyle key 改 Field 直接索引（8 个 `.rs`，11 文件 +756/−115；touched/调用数/`cargo test` 71/0/定向套件 530/527/0/3 为分支与 PR 声明，本任务未重跑 trace/cargo）；**M382**（PR #147）把 M374 指标桥接入 M373 `runVsChromeArm` 的 `officialGoldenCorpus` 来源；**M380**（PR #148）交付 `tools/m1/assemble-m1-bundle.mjs` M1 装配/报告 CLI（17 项）；**M379**（PR #149）交付 `tools/m1/official-golden-metrics-run.mjs` 真实语料指标 smoke CLI（14 项）；**M378**（PR #150）交付 `tools/harness/formal-window-lock-driver.mjs` 可注入外层锁协议驱动（27 项）；**M385**（PR #151）把 M372 sweep-safe 轨迹接入 M364 默认 pageerror 驱动（10 项）；**M386**（PR #152）让 DOM P0 findings 目录按臂区分 pure-js 回归探测与 dom-adapter 既有残余（6 项，未改报告）；**M381 docs**（PR #153）为 §7.23/§2.27/§14.65。全量纯 Node 复跑见 `11` §14.66 D（本任务在 `602feba1` 树带两外部根默认并发单跑 **4823 tests / 4820 pass / 1 fail / 2 skipped / exit 1**，`duration_ms` 132285.3078，Node `v24.15.0`；1 红为 `test/css-state-compiler/r1-review-regression.test.mjs` 墙钟齿 best 2.191ms<2ms、隔离 8/8 exit 0；2 skip 为远端 SSH opt-in；smoke 6/6 exit 0；较 M381 `ba2ea37f` 4737 净增 +86 逐项对账）。**交卷前终查补注（09:0x +0800 实查，09:03 终态）**：tower-base 又合入 **M389 `14e26e51`**（08:54:29，1 文件 +640、7 项；PR #154 已于 00:58:58Z 合并，merge `6d5d8a4e`，tree `60d8b3c7` 同 `14e26e51:audit`）、**M384 `d1661532`**（08:55:18，3 文件 +3,228/−15、19 项；PR #155 已于 00:59:04Z 合并，merge `de24c7fc`，tree `44cbf6e8` 同 `d1661532:audit`）与 **M392 `5d616c7c`**（09:02:54，3 文件 +793/−8、7 项；PR #156 `state=open`，head `e51c213c` tree `d7921c8c` 同 `5d616c7c:audit`）→ 最新 `tower-base = 5d616c7c`（静态 488 个 `.test.mjs` / 4746 声明 / 514 个 `.mjs`，本任务未在新树重跑）；远端/内层 `main` = `de24c7fc`（tree `44cbf6e8`，两轨在 M384 上等价；Tower 领先 M392 一个合入）；**M383 completed（尖 `c983b09f`）/M387 completed（尖 `095c524e`）/M388 completed（尖 `4c8f5c11`）/M391 completed（尖 `262dedfa`）均未合入、不预写**；M326 L3 登录过期 blocker 未变。**M1/M2/M3 仍未整体通过**。**09:06 补记**：PR #156（M392）已合并（merge `60a3d0ed`，tree `d7921c8c`），远端/内层 `main` = `60a3d0ed`；tower-base 又合入 M387 `df872336`（09:05:33，2 文件 +5,346 / 27 项；tree `9b09f86e`，PR #157 open，head `24e6612e` tree `9b09f86e`），`df872336` 静态 489 个 `.test.mjs` / 4773 声明 / 515 个 `.mjs`；M383/M388/M391 completed 未合入；实时以 git/API 为准。

> **最新（M400）同步核对基点（2026-12-26 09:1x +0800 实测）**：`tower-base-20261224 = fe73e5b0c06e4ed76f77132da513122448583fb8`（短 `fe73e5b0`，M393 docs merge，09:15:36 +0800；`602feba1..fe73e5b0` 的 `--first-parent` 为 **10 个 merge commit + 0 个非 merge 提交**：M389 `14e26e51`（08:54:29）、M384 `d1661532`（08:55:18）、M392 `5d616c7c`（09:02:54）、M387 `df872336`（09:05:33）、M388 `fc17ecd6`（09:09:12）、M391 `968bf5b3`（09:09:43）、M383 `ab008b55`（09:11:16）、M390 docs `c5247d97`（09:13:17）、M394 `bbcff67f`（09:14:17）、M393 docs `fe73e5b0`（09:15:36），详见 `09` §7.25）。带 token GitHub API 实查 **PR #154–#163 共 10 个全部 `merged=true`、`base=main`、`commits=1`**，各 head 的 `directed-tests`/`scope-guard` 均 `success`（#154–#156 为 M389/M384/M392；#157–#163 为 M387/M388/M391/M383/M390 docs/M394/M393 docs）；远端 `Fzcpp/audit` `main` HEAD = **`3583ba2a8fe173e4cec02dad9e88f5a2a5c8bb2e`**（PR #163 merge，2026-12-26T01:18:02Z），tree **`cc7903272943e100ae5984e1a421223e036e8d78`**，主检出内层仓 `main` 同 HEAD/tree，Tower `fe73e5b0:audit` tree 亦 `cc790327`（10 个 PR merge tree 与 Tower `:audit` 子树 tree 10/10 相同、head tree 与 merge tree 9/10 相同，唯一例外 #155（head `5353a39c` tree `1cc52e79`，parent `b59137f9` 早于 #154 合并 `6d5d8a4e`；merge tree `44cbf6e8` = head tree + M389 640 行，PR 自身改动与 merge 一致，不以 head tree 对拍为准）；无 open PR）。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录 / 223 个文件**、`reports/` **23 个目录**（`reports/dom-p0` 未改：pure-js 146/146、bridge-over-dom-adapter 139/146）、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；自有布局内核 wasm 经 M383（PR #160）更新为 **523,029 B / sha256 `c5b58d46fa3d9797a4fa468f89651c6f75ea3b290580ff46022c5a50a49b8905`**（524,588 B / `54d657b1…b6b2` 为 M375–M381 时点值保留不回改；hygiene pin 同步 523029 + 该 sha、预算 ≤584,723 B 不变）、FontShaper **120,527 B / `ca83ccb0…669e`** 未变（本任务复算一致）。**M387**（PR #157）交付 `tools/m2/formal-window-run.mjs` M2 正式窗端到端 runner（27 项）；**M388**（PR #158）交付 `tools/m1/formal-window-run.mjs` M1 正式窗端到端 runner（31 项）；**M391**（PR #159）交付 `tools/harness/check-outermeta.mjs` outerMeta 预检 CLI（14 项）；**M383**（PR #160）精简 RecordView/aux 解码与冷审计分配（wasm 524,588→523,029 B，新测试 6 项）；**M390 docs**（PR #161）为 §7.24/§2.28/§14.66；**M394**（PR #162）新增 M2 assembly/producer 跨工具一致性测试（8 项）；**M393 docs**（PR #163）为 docs/12 §9.7 + §8 清单 6 项。定向复跑 `hygiene`+`m383`+`m387`+`m388`+`m391`+`m394`+`m389`+`m384`+`m392` 合计 **124/124 exit 0**，smoke **6/6 exit 0**；全量运行时未在 `fe73e5b0` 重跑（上一已登记口径为 M390 在 `602feba1` 的 4823 tests / 4820 pass / 1 fail / 2 skipped / exit 1；静态 493 个 `.test.mjs` / 4832 声明 / 519 个 `.mjs`）。未合入/在途：**M395** completed（分支尖 `a3b694b3`，13 文件 +261/−54）未合入、**M396** active（分支尖停 `ab008b55`，无新提交）、**M326 L3 登录过期 blocker** 未变。**M1/M2/M3 仍未整体通过**。

> **最新（M451）同步核对基点（2026-12-26 11:4x +0800 实测）**：`tower-base-20261224 = fad90ec33f621ac3d3c7adea1661e8a82bcddd54`（短 `fad90ec3`，M447 merge，11:40:48 +0800；上轮 M435 收尾 `f6b4a03f` 之后的 `f6b4a03f..fad90ec3` 的 `--first-parent` 为 **8 个 merge commit + 0 个非 merge 提交**：M436 `50bb1e0b`（11:19:17）、M435 docs `c59a68e9`（11:23:11）、M442 `124c7665`（11:32:51）、M445 `d86fd161`（11:37:58）、M440 `6fc2259f`（11:40:24）、M443 `58369417`（11:40:34）、M444 `034adb86`（11:40:41）、M447 `fad90ec3`（11:40:48）；M438 `f6b4a03f` 已对齐 PR #191，详见 `09` §7.28）。GitHub 只读 API 实查 **PR #191–#199 共 9 个全 `merged=true`、`base=main`、`commits=1`**、双检查 `success`、merge tree 与 Tower `:audit` tree 9/9 相同；远端/内层 `main` = **`a6f7a7306c3fbc8229f60a5a2bbf0ba74a6cba28`**（PR #199 squash，tree `9f0dd305` 同 `fad90ec3:audit`），无 open PR。该基点下 `src/` **32 个目录 / 118 个 `.mjs`**（0 `node:` 导入）、`tools/` **36 个目录 / 236 个文件**、`reports/` **23 个目录 / 263 个文件**、`test/` **76 个测试子目录** + `smoke.test.mjs`、`prototypes/` 4 个目录、`docs/` **14 篇**；静态 `test/` **526 个 `.test.mjs` / 顶层 `^test(` 声明 5134 / 全部 `.mjs` 554**（含 smoke 6 项）。committed wasm provenance：内核 **527,621 B / `da426b5f5bd40a8d7240b8cfa9861431e6fdb89dbd6f45b0b3888bc4144e1bf5`**（M440，+1,919 B 预算 584,723 不变；`f6b4a03f`..`d86fd161` 为 M434 的 525,702 B / `1128cfad…f47a`）、FontShaper **120,583 B / `0e6260b6…f136`**（M411）；**M429 起 wasm 仅作 provenance**。M446 真实 L3 端到端验证暴露 M436 探针脚本 4 缺陷（run1 假绿 / run2 正向）；M441/M446 `bootPrewarmMs` 4 次单轮观测 85–171.6 ms（单次观察非性能门）；M448/M449/M450/M452/M453 在途不预写；**M1/M2/M3 仍未整体通过**。用法见 §2.32，证据与边界见 `11` §14.71。
>
> **最新（M435）同步核对基点（2026-12-26 11:0x +0800 实测）**：本 worktree 基点 `691f56fdb9c5cb93624587a56b376169ccc1aa89`（短 `691f56fd`，M432 merge，10:54:18 +0800；`f07496a5..691f56fd` 的 `--first-parent` 为 **12 个 merge commit + 15 个非 merge 提交**：M417 `68320cb6`、M415 `8f16dce0`、M422 `7fe61d10`、M413 `219586b6`、M421 `e41e4ccd`、M425 `d33a4943`、M424 `d8c220b1`、M426 `61abf50a`、M428 `e7bd6f1a`、M429 `bb4abd1c`、M427 `d4eb4c33`、M432 `691f56fd`，详见 `09` §7.27）。带 token GitHub API 实查 **PR #174–#190 共 17 个全部 `merged=true`、`base=main`、`commits=1`、双检查 `success`**，17 个 merge tree 与 Tower `:audit` 子树 tree 17/17 相同（#181/#185 head tree ≠ merge tree 系分支落后于期间合入的 #180 M424 / #184 M427；#186/#187/#188/#189/#190 为终查期间合并，M438 未见 PR）；远端/内层 `main` = `77251f3a`（PR #190 M434，tree `29ef51f8` 同 `78f89912:audit`），无 open PR。**交卷前终查（11:08 +0800）** tower-base 已至 **`260ec90b`**（M430 `889261bd` 10:56:44 + M433 `244f47c6` 10:58:28 + M431 `260ec90b` 11:03:47），**落笔收尾再查（11:12 +0800）** 又至 **`f6b4a03f`**（M437 `53d3398b` 11:09:19 → M434 `78f89912` 11:09:52 → M438 `f6b4a03f` 11:10:57；PR #189 M437、PR #190 M434 已合并；M438 未见 PR）；本树 `691f56fd` 实测 `src/` **32 个目录 / 115 个 `.mjs`**（0 `node:` 导入；终查 `f6b4a03f` 117）；`tools/` **36 个目录 / 235 个文件**、`reports/` **23 个目录 / 263 个文件**（`reports/dom-p0` 未改）、`test/` **76 个测试子目录** + `smoke.test.mjs`、`docs/` **14 篇**；静态 **514 个 `.test.mjs` / 5005 顶层 `^test(` 声明 / 542 个 `.mjs`**（终查 `260ec90b` 517/5039/545、落笔收尾 `f6b4a03f` 520/5057/548）；committed wasm provenance：内核 **525,926 B / `6ffcd596…ac0a`**（M426；落笔收尾 `f6b4a03f` 为 M434 的 **525,702 B / `1128cfad…f47a`**）、FontShaper **120,583 B / `0e6260b6…f136`**（M411）——**M429 起 hygiene 改为预算上限 ≤584,723 B + 结构不变量，wasm 数字仅作 provenance**。M422/ADR-025 口径（wx 小游戏合集目标、boot 引擎级零模板内核预热 `bootPrewarmMs`、L4 真机性能为准/L3 模拟器仅功能行为佐证）生效，数值硬门零放宽。smoke 6/6 exit 0；全量运行时未在本树重跑（本机上一已登记 M390 `602feba1` 4823/4820/1/2 exit 1；远程 `env -i` 最新 M416 `f07496a5` 4992/4860/0/132 exit 0，报告口径）；M434 已于落笔收尾合入 `78f89912`（PR #190 `03:12:01Z` 合并）；未合入 **M436** completed（尖 `b458cc75`，2 文件 +2,088 / 18 项，未合入 `f6b4a03f`）。**M1/M2/M3 仍未整体通过**。

> **最新（M413）同步核对基点（2026-12-26 09:5x +0800 实测）**：本 worktree 基点 `a3dd83b6a8d8a8f998dbc60ab8ef564318a48216`（短 `a3dd83b6`，M412 merge，09:49:21 +0800；`fe73e5b0..a3dd83b6` 的 `--first-parent` 为 **8 个 merge commit + 9 个非 merge 提交**：M395 `9d0ec2f6`（09:26:57）、M397 `f6dbd8c0`（09:35:52）、M402 `8e94f37e`（09:36:02）、M396 `4794b198`（09:37:18）、M407 `2133ee2e`（09:41:05）、M400 docs `ab243241`（09:42:41）、M403 `eb413b05`（09:44:08）、M412 `a3dd83b6`（09:49:21），详见 `09` §7.26）。带 token GitHub API 实查 **PR #164–#173 共 10 个全部 `merged=true`、`base=main`、双检查 `success`**（#164 M395+M403 `commits=2` merge `5f8f7143`；#165 M397 `9f59fbf6`；#166 M402 `c719b72e`；#167 M396 `841d5e3d`；#168 M407 `022e89ec`；#169 M400 docs `3adb9ad1` tree `0d04092e` 同 Tower `eb413b05:audit`；#170 M412 `81fe09f2` tree `0f5b8031` 同 Tower `a3dd83b6:audit`；#171 M408 `f86948aa` tree `4bc9b8cd` 同 Tower `698d429a:audit`；#172 M411 `cb71ed22` tree `721aed7f` 同 Tower `9e61288b:audit`；#173 M409 `d2c0d6de` tree `5efc4656` 同 Tower `f07496a5:audit`）；#169 起两轨逐 tree 对齐（#164–#168 为 GitHub 累计切片，与 Tower 逐 merge 非 1:1）。**交卷前终查（10:0x +0800）**：tower-base 又前进至 **`f07496a5`**（M408 `698d429a` 09:54:13 → M411 `9e61288b` 09:56:35 → M409 `f07496a5` 09:58:20），远端/内层 `main` = `d2c0d6de`（PR #173 M409，tree `5efc4656` 同 `f07496a5:audit`，PR #170–#173 全合并、无 open PR）；本树 `a3dd83b6` 实测内核 wasm **519,216 B / `5cd5d932…b774`**（M396，hygiene pin 519216，预算 ≤584,723 B 不变）、FontShaper **120,527 B / `ca83ccb0…669e`**；终查 `tower-base f07496a5` 为内核 **520,139 B / `3d78f8f8…6427`**（M408，pin 520139）、FontShaper **120,583 B / `0e6260b6…f136`**（M411）。静态口径：本树 **496 个 `.test.mjs` / 4861 声明 / 522 个 `.mjs`**（`fe73e5b0` 493/4832/519，+3 文件/+29 声明 = M396 5 + M397 13 + M402 11；终查 `698d429a` 497/4866/523、`9e61288b` 497/4871/523、`f07496a5` 498/4882/524）。定向复跑 **34/34 exit 0**（`hygiene` 5 + `m396` 5 + `m397` 13 + `m402` 11，另受影响目录 98/98 exit 0），smoke **6/6 exit 0**；全量运行时未在本树重跑（本机上一已登记口径仍为 M390 在 `602feba1` 的 4823/4820/1/2 exit 1；M406 远程 `env -i` 在 `8e94f37e` 为 4966/4830/5/131 exit 1，5 项失败已分别由 M403/M411/M412 处理）。**M404** 恢复登录完成微信 L3 模拟器复跑（`[L3-模拟器]`：EV-WASM-01 正向成立、EV-FONT-01 部分、EV-CANVAS2D-01 窄面，无 L4 主张；证据仅在 wt-404 gitignored `audit/out/m404-l3-probe/`）；**M409** 已合入 `f07496a5`（尖 `7b78d2dc`，Tower 分支 rebase `b1d92326 → 7b78d2dc`，2,925 行 / 11 项，本任务未复跑）；M405/M410/M414 active 无提交。**收尾时（10:07 +0800）tower-base 再前进至 `68320cb6`**（M417，`Merge branch 'feat/m417-stabilize-css-state-perf-test-with'`，PR #174 已合并，1 文件 +16/−10：`test/css-state-compiler/r1-review-regression.test.mjs` 墙钟改 `process.cpuUsage()` 计时、阈值不变，静态仍 498/4882/524；不在 M413 批次内，未核对/未复跑）。**M1/M2/M3 仍未整体通过**。

> **上一（M329）同步核对基点（2026-12-26 04:38 +0800 实测，R2 订正补记）**：`tower-base-20261224 = df5c3e3`（短 `df5c3e3`，M321 merge；`216d2c6..df5c3e3` 的 `--first-parent` 为 **7 个 merge commit**：M310 `d2d8e6f`（§7.18 已补记）、M317 docs sync `5236e7d`、M318 `3eb339c`、M320 `34bd7e2`（**仅 tower-base、PR #96 未合入**，位于 M318 与 M322 之间）、M322 `84025d9`、M324 `b2d0cdd`、M321 `df5c3e3`，详见 `09` §7.19）。GitHub 只读 API 实查 PR #95/#97/#98/#99 全部 `merged=true`、`base=main`（#95 merge `8e58873…` M318、#97 merge `73e5abc…` M322、#98 merge `b0b8ecb…` M324、#99 merge `ea81e18…` M321），远端 `Fzcpp/audit` `main` HEAD = `ea81e18`（四 merge 均为祖先），四 PR head 的 `directed-tests`/`scope-guard` 均为 `success`；**PR #96（M320）仍 `open` 未合并、head `1753653` 的 `directed-tests` 为 `failure`**（唯一失败项 `textBundleContentKey never pre-reads entry fields...` getter 读序回归，子集 314/1/22），其修复 **M327**（`2cff078`+R2 `171cec7b`，parent `34bd7e2`）复审中未合入。该基点下 `src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`docs/` **14 篇**；自有布局内核 wasm 仍为 **565,236 B / sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`**、FontShaper **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`** 未变（本任务复算一致；`audit/README.md` 与 `audit/AGENTS.md` 的现行表述已由本任务同步至此二值与本批全量口径）。**M318** native 页 1:1 栅格 + 动态高度/`MAX_TEXTURE_SIZE` 守卫/懒烘契约（dom-mirror 参考窗 DPR2 `ink` 0.517→0.085 全项过门，10/10）；**M322** poolSync 骨架共享 + templateId/句柄守卫；**M324** 候选 5 证伪 + opt-in `advanceSource` 接缝（默认仍 canvas `measureText`）；**M321** 冷 normalize 热路径（PR #99）；survey **M319** per-function profile（JIT<10%）、**M323** 外尾闭合（GPU 上传/首帧 ~1.5ms、外尾 1.4–1.6ms）、**M326** L3 登录过期 blocker（二码 + 待命脚本）。**R2 补记（落笔后 tower-base 已前进）**：现 `tower-base = 492c59aa`（04:41:22 merge M325 `4ad2e7a3`，内层 PR #100 merge `8ea1fb2` 已合入）——M325 已合入，正式登记待下次 docs sync；M327 现有 R2 `171cec7b`、M328 现有 R3 `f3753191` 复审中未合入（`merge-base` 实查）。全量纯 Node 复跑见 `11` §14.61（本任务在 `df5c3e3` 树默认并发单跑 3988/3984/2/2、exit 1；2 红 = M320 content-key 确定性 1 项 pending M327 + M310 seek 墙钟齿隔离 17/17 PASS；smoke 6/6 exit 0）。**M1/M2/M3 仍未整体通过**。
>
> 阅读顺序与边界：硬约束见 `../AGENTS.md`（许可证 PolyForm Noncommercial 1.0.0、H1–H8 边界、文档白名单 **14 篇（00～12 与 `DECISIONS.md`）**），当前进度见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)，数据出处与数字见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)，硬门与像素判据见 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 与 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)。本文不再另立门值。

---

## 1. 仓库拓扑与双 `.git` 同步 SOP

### 1.1 三层 `.git` 结构图解（最容易搞错的地方）

```text
D:/Projects2027/lowpoly-game/                         ← 外层主工作树（根仓 Fzcpp/lowpoly-game 的本地克隆）
│  分支：tower-base-20261224（Tower 本地集成分支；绝不 push 到根仓 origin/main）
│  外层 .git 跟踪：
│    - audit/**            普通文件（mode 100644），外层 .git 里没有 audit/.git 记录
│    - audit-lab/**        普通文件（mode 100644；仅在 tower-base 跟踪线上如此；根仓 main 上 audit-lab 改由 games/audit-lab 子模块承载，见 ADR-022）
│    - games/<id>          gitlink（mode 160000，submodule；audit 会话绝不碰——含用户已点名授权由 Chief 维护的 games/audit-lab）
│    - typora              gitlink（mode 160000；audit 会话绝不碰）
│  外层 .gitignore 不含 audit/.git 特殊规则，但 git 在外层 add 时若看到子目录含 .git 会警告并加成 gitlink！
│    → 因此在外层 worktree 中：① 正常情况下 Tower 的 audit/ 没有内层 .git，逐文件 pathspec add；
│      ② 在主工作树同步时，外层绝不对 audit/ 跑 `git add audit`（裸目录名），只跑 `git add -- audit/<file>`，
│        并每次用 `git ls-files --stage audit` 检查 mode 全是 100644（出现 160000 立即停下修正）。
│
├── audit/                                            ← 在主检出里带【内层独立 .git】
│   ├── .git/        独立 git 仓库：origin = https://github.com/Fzcpp/audit.git（public 公开开源仓，main，ADR-022）
│   │                PolyForm Noncommercial 1.0.0（与主仓 LICENSE 正文一致）；package.json private:true 仅防误发 npm；远端 HEAD 由 Chief 同步发布更新
│   ├── docs/        14 篇固定文件名文档（00～12 + DECISIONS.md）
│   ├── src/(27 目录)  tools/(22 目录)  test/  reports/(16 目录)  prototypes/  crates/  kernel/（顶层 compiler/ 未建，离线编译器在 tools/compiler/）
│   └── typora-baseline.json   指向外部只读基线 ../typora-wt-audit（c8b2f04，只读对拍 oracle）
│
├── audit-lab/                                        ← 在主检出里带【内层独立 .git】
│   ├── .git/        独立 git 仓库：origin = https://github.com/Fzcpp/audit-lab.git（public 公开开源仓，main，ADR-022）
│   ├── data/        由 npm run refresh 生成、必须入库（LF 规范字节）
│   └── site/        由 npm run build 生成、.gitignore 忽略、不入库（根仓 main 以 games/audit-lab 子模块接入，由 Chief 发布）
│
├── typora-wt-audit/                                  ← typora 锁定只读工作树（HEAD = c8b2f04，绝不写入）
├── games/<id>/                                       ← 游戏只读源码 / site 输入（绝不修改，H1）
└── .team/                                            ← 主工作树的浏览器槽/锁目录（worktree 内没有，必须定位主根！）
    ├── chrome.lock      正式计时独占锁（同时最多 1 个）
    └── slots/           确定性非计时并发槽（同时活跃 ≤2 个）

D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/   ← 每个 Tower worker 的独立 git worktree
   - 共享外层 .git（git rev-parse --git-common-dir 返回 D:/Projects2027/lowpoly-game/.git）
   - 本 worktree 的 audit/、audit-lab/ 默认没有内层 .git（由外层 Tower git 跟踪普通文件）
   - 只改自己 mission Scope 内文件；禁止写主检出的 audit/ 与 audit-lab/（那会绕过评审直接污染发布源）
```

四层仓库对照表：

| 层级 | 本地路径 | `.git` 归属 / 远端 | 跟踪方式与 mode | 谁提交 / 推送 |
|---|---|---|---|---|
| 外层根仓 Tower 集成线 | `D:\Projects2027\lowpoly-game`（及 `.tower/worktrees/wt-N`） | 根仓 `.git`，本地分支 `tower-base-20261224`；根仓 `origin` 为 `https://github.com/Fzcpp/lowpoly-game.git` | 在 `tower-base` 跟踪线上 `audit/**` 与 `audit-lab/**` 为**普通文件（`100644`）**，**严禁在 Tower 分支造 `160000` gitlink**（根仓 `main` 上的 `games/audit-lab` gitlink 只由 Chief 在根仓发布分支操作） | worker 在各自 worktree 分支 commit（**不 push**）；Tower 独立 reviewer 评审 PASS 后由 Tower 合并进 `tower-base-20261224`；**任何 audit worker 都不 push 根仓、不碰根仓 `main`** |
| `audit` 内层独立仓（公开开源） | `D:\Projects2027\lowpoly-game\audit\.git`（仅主检出，不进 Tower worktree） | `https://github.com/Fzcpp/audit.git`（**public**，`main`，ADR-022 由私有转公开；`package.json` `private: true` 仅防误发 npm） | 普通仓库文件（`100644`/`100755`），忽略 `out/`、`verify-output/` 等 | **Chief（或 Chief 明确授权的发布步骤）**在合并后从内层 `.git` 提交并 push 到公开仓 `Fzcpp/audit`；不挂根仓 `audit` gitlink |
| `audit-lab` 内层独立仓（公开开源）+ 总站子模块 | `D:\Projects2027\lowpoly-game\audit-lab\.git`（仅主检出内层仓） | `https://github.com/Fzcpp/audit-lab.git`（**public**，`main`，ADR-022 由私有转公开） | 普通仓库文件；`data/`、`tools/` 入库，`site/` 不入库。接入总站后在根仓 `main` 上以 **`games/audit-lab`** `160000` gitlink 登记（用户点名授权，ADR-022） | 内层仓由 Chief 同步发布到 `Fzcpp/audit-lab`；`games/audit-lab` 子模块 gitlink 与根仓 `.gitmodules`/`main` 推送由 Chief 按根仓发布流程执行 |
| 外部只读基线 | `typora-wt-audit/`、`games/<id>/` | typora / 各游戏各自 git | 只读 | **只读**，audit 代码与测试绝不写这些目录 |

### 1.2 每次 Tower 合并后，从主检出 `audit/` 同步发布到 `Fzcpp/audit` 的安全 SOP（Chief / 获授权执行者专用）

> **普通 worker 不做本节发布**：worker 只在自己的 worktree 内 `git add -- <明确路径>` + `git commit`（不 push），然后 `tower.complete`。本节供 Chief 在 Tower 分支合并进 `tower-base-20261224` 之后执行，把外层已合并内容镜像进主检出的内层 `.git` 并**同步公开仓 `Fzcpp/audit` 推送**。
>
> **铁律**：
> - 全程只在 `D:/Projects2027/lowpoly-game/audit`（内层 `.git` 所在目录）里为 `Fzcpp/audit` 提交；在外层根仓目录里只为 Tower 提交 `audit/...` 相对路径普通文件。
> - **绝不推根仓 `origin`**（`Fzcpp/lowpoly-game`）、在 `audit` 引擎镜像同步中绝不改 `.gitmodules`、绝不把 `audit` 做成 gitlink、绝不为 `audit` 单独开 Pages（`Deploy game hub` 仅由根仓正常发布或 Chief 按 ADR-022 发布 `games/audit-lab` 子模块时经根仓 `main` 流程触发，不由本节 `audit` 内层同步触发）。`audit-lab` 子模块接入 `games/audit-lab` 属 ADR-022 单独授权的根仓发布步骤（见步骤 7），不在 `audit/` 内层仓操作。
> - **避免裸跑 `git ls-remote` 或不带认证的 `git fetch` 查远端（公开仓同样如此）**：目的是**避免凭据混乱与 Windows GitHub 登录框卡住 agent**，并非公开仓不带 token 不可读；远端查询一律用带 `Bearer` token 的 GitHub REST API，且先设 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`。
> - 禁止 `git add -A`、`git add .`、`git commit -a`、**禁止 `git add -f`**（防把 `out/`、`node_modules/` 或内层 `.git` 强塞进去）。

#### 步骤 1：在内层仓确认 HEAD 与工作区现状（先盘点再同步，不盲目覆盖未推送提交）

```bash
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never
cd /d/Projects2027/lowpoly-game/audit

# 确认自己在内层 .git，而不是外层根仓：
test "$(git rev-parse --show-toplevel | tr '\\\\' '/')" = "D:/Projects2027/lowpoly-game/audit"
git branch --show-current          # 预期 main
git rev-parse HEAD
git status --short
git log --oneline -5
```

若内层 `.git` 不存在或 `rev-parse --show-toplevel` 指到了外层 `D:/Projects2027/lowpoly-game`，**立刻 `cd` 退出**，说明内层 `.git` 丢失，报 Chief 按 ADR-001 恢复，**绝不继续 `git init` 覆盖外层**。

若 `git status --short` 里有上次发布未收尾的改动（例如本批核对时见过 `M test/m0b/runtime-report.test.mjs`），先 `git diff -- <path>` 看内容是否正是外层 `tower-base` 已合入的同一改动：若是，随本次同步一并提交；若不是来源不明的改动，先停下报 Chief，不擅自 `git checkout --` 丢弃。

#### 步骤 2：用 GitHub API 核对远端 `Fzcpp/audit` 的真实 `main` SHA（只读，不弹窗）

Git Bash 中可用 Node 一行脚本调用 REST API（token 只从环境变量读取，绝不 echo 打印）：

```bash
node -e '
const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
if (!tok) { console.error("缺少 GITHUB_TOKEN / GH_TOKEN 环境变量"); process.exit(2); }
(async () => {
  const res = await fetch("https://api.github.com/repos/Fzcpp/audit/commits/main", {
    headers: { Authorization: "Bearer " + tok, "User-Agent": "audit-release-check", Accept: "application/vnd.github+json" }
  });
  if (!res.ok) { console.error("HTTP", res.status); process.exit(1); }
  const data = await res.json();
  console.log("remote main sha =", data.sha, "msg =", JSON.stringify(data.commit && data.commit.message ? data.commit.message.split("\n")[0] : ""));
})().catch((e) => { console.error(e.message); process.exit(1); });
'
# 公开仓核验（可选，ADR-022 后 GitHub 仓应为 public，package.json 的 private:true 仅防 npm 误发）：
# 调 GET /repos/Fzcpp/audit 只输出 { private: d.private, visibility: d.visibility, default_branch: d.default_branch }，确认 private === false
```

#### 步骤 3：把已合并到外层 `tower-base` 的文件同步到内层工作区（只同步本次发布清单）

两种安全方式择一：

- **方式 A（按文件清单逐文件复制，推荐用于常规增量）**：先从外层确认本次合并涉及且已提交的 `audit/` 文件清单（在外层根仓执行 `git diff --name-only <上次同步基线> <本次 tower-base HEAD> -- audit`），**排除** `out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log`，然后用 Node `fs.copyFileSync` 逐个复制到 `D:/Projects2027/lowpoly-game/audit/` 对应相对路径（先确保目标父目录存在）。若某文件在外层已被删除，到内层用 `git rm -- <相对路径>` 删除（仅对确认已删除的 tracked 文件执行）。
- **方式 B（用 `git archive` 导出外层已提交快照，再覆盖内层对应文件）**：在外层根仓执行 `git archive tower-base-20261224 audit | tar -x -C <临时目录>`（解出的文件位于 `<临时目录>/audit/`），先跑步骤 4 测试通过，再按 `<临时目录>/audit` 中的文件清单复制进 `D:/Projects2027/lowpoly-game/audit/`。`git archive` 产出的 blob 是 git 库内规范内容；若仓库已配 `* text=auto eol=lf`（`audit/.gitattributes`，M39），文本即为 LF。**Windows Git Bash 的 `tar`（bsdtar）坑**：如果把临时 tar 包路径写成 Windows 盘符形式（如 `-C "C:\Users\...\Temp"` 或 `-xf C:/.../a.tar`），`tar` 会把 `C:` 当成远程主机名去连 SSH，报 `tar: Cannot connect to C: resolve failed`！解法：① 走上面的**管道**形式 `git archive ... | tar -x -C "$TMPDIR_POSIX"`（路径用 `/tmp/...` 或 `$HOME/...` 正斜杠 POSIX 路径，不出现冒号 `:`）；或② 传文件参数时加 `tar --force-local -xf "D:/.../a.tar" -C "D:/.../dir"`（`--force-local` 明确告诉 bsdtar 带冒号的路径也是本地文件）。**不要直接把压缩包覆盖解到 `D:/Projects2027/lowpoly-game/audit` 根上而不核对清单**，以免遗留内层旧文件或碰到内层 `.git`。

> 绝对不要对 `D:/Projects2027/lowpoly-game/audit` 用带 `--hard` / `git clean -fdx` 的外层命令——内层是独立 git 仓库，外层 reset 会直接把 `audit/` 当普通目录改，或把内层 `.git` 卷进错误状态。

#### 步骤 4：在内层仓跑纯 Node 测试与外部基线核对

```bash
cd /d/Projects2027/lowpoly-game/audit

# 1) 主工作树下有外部 games 与 typora-wt-audit，跑全量（应 0 fail；若个别依赖外部基线的用例按设计 skip 要记录原因）
npm test

# 2) 可选：核验锁定 typora 基线未被改动且哈希正确（只读，不写入 typora-wt-audit）
git -C /d/Projects2027/lowpoly-game/typora-wt-audit rev-parse HEAD
# 预期输出 c8b2f0486828f30492b4a9345bcd1f486a4a868e
git -C /d/Projects2027/lowpoly-game/typora-wt-audit status --porcelain
# 预期输出为空（干净）
node -e '
const fs = require("fs"), crypto = require("crypto");
const p = "/d/Projects2027/lowpoly-game/typora-wt-audit/layout-kernel/dist/layout_kernel.wasm";
const b = fs.readFileSync(p);
console.log("wasm bytes =", b.length, "sha256 =", crypto.createHash("sha256").update(b).digest("hex"));
'
# 预期：wasm bytes = 733959，sha256 = 28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526
```

发布前底线：`npm test` 必须 `fail 0`；如果有非预期 `skip` 或失败，**停止 push**，先修测试或查明并行分支依赖。

#### 步骤 5：内层 `.git` 精确 stage、提交（不碰外层 gitlink）

```bash
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never
cd /d/Projects2027/lowpoly-game/audit

git status --short
# 用明确 pathspec 逐个或按明确子路径 add（绝不 git add -A / git add . / git add -f）：
git add -- README.md AGENTS.md docs/00-VISION-AND-BOUNDARIES.md docs/01-ARCHITECTURE-OVERVIEW.md docs/DECISIONS.md
# 其余本次同步的文件继续用 `git add -- <内层仓相对路径>` 列出；
# 若一次性列出很多路径，可用 git add --pathspec-from-file=<清单文件>（清单里每行一个内层仓相对路径，不含 audit/ 前缀）。

# 检查暂存区：确认没有 out/、verify-output/、node_modules/、.cache/、.env、*.log
git diff --cached --name-only
# 确认审计文件 mode 正常（无 gitlink）：
git ls-files --stage | awk '$1 != "100644" && $1 != "100755" { print }'   # 预期无输出

git commit -m "chore(audit): sync reviewed tower changes to Fzcpp/audit"
git rev-parse HEAD
```

#### 步骤 6：用临时 `http.extraheader` + 非交互环境变量 push 到 `Fzcpp/audit`，并用 API 核对远端 SHA

Git Bash 写法（token 不拼进 remote URL，不写入 `.git/config`）：

```bash
cd /d/Projects2027/lowpoly-game/audit
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never

if [ -z "${GITHUB_TOKEN:-}" ] && [ -z "${GH_TOKEN:-}" ]; then
  echo "缺少 GITHUB_TOKEN / GH_TOKEN，停止 push" >&2
  exit 1
fi

# 临时 http.https://github.com/.extraheader 只在本条 git push 子进程的 env 中生效：
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "${GITHUB_TOKEN:-$GH_TOKEN}" | base64 -w0)" \
  git push origin HEAD:main
```

或更稳妥的 Node 子进程方式（避免 shell base64 换行差异，跨平台一致）：

```bash
node -e '
const { execFileSync } = require("child_process");
const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
if (!tok) throw new Error("missing GITHUB_TOKEN/GH_TOKEN");
const env = { ...process.env,
  GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: "AUTHORIZATION: basic " + Buffer.from("x-access-token:" + tok).toString("base64")
};
execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: "D:/Projects2027/lowpoly-game/audit", env, stdio: "inherit" });
'
```

push 后**再次调用步骤 2 的 `GET /repos/Fzcpp/audit/commits/main` API**，核对返回的 `data.sha` 严格等于本地刚提交的 `git rev-parse HEAD`。若 `git push` 被拒（non-fast-forward，说明远端有本地内层 `.git` 未包含的提交），**严禁 `--force` 强推覆盖**；先用带临时 `http.extraheader` 的 `git fetch origin main`（同样带 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`）取回 `FETCH_HEAD`，检查差异并与 Chief 确认合并方式后重走测试再推。

#### 步骤 7：`audit-lab` 公开仓同步与总站 `games/audit-lab` 子模块发布

当 `audit` 的报告更新且希望看板数据同步到公开开源仓 `Fzcpp/audit-lab`（并已按 ADR-022 接入总站 `main`）时：

1. 在已合并好代码与报告的工作树（或主检出 `audit-lab`）里先跑：
   ```bash
   cd /d/Projects2027/lowpoly-game/audit-lab
   npm run refresh      # 从 ../audit/reports 收集到 data/report.json 与 data/raw/（纯 Node，不启浏览器）
   npm test             # 必须全绿（当前 M30 基线 28/28；M38 合入后测试数以实测为准）
   npm run build        # 生成 site/ 并校验所有 raw 指针与 ?v=（site/ 不入库）
   git status --short   # 只应出现 data/**、README.md、DATA-CONTRACT.md 等预期改动（site/ 已被忽略）
   ```
2. 用 `git add -- data/report.json data/raw/<明确文件> README.md`（显式路径）提交内层 `.git`，再用步骤 6 完全相同的临时 `http.extraheader` + `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 方式 `git push origin HEAD:main` 到公开仓 `Fzcpp/audit-lab`，并用 `GET /repos/Fzcpp/audit-lab/commits/main` 核对 SHA（确认 `GET /repos/Fzcpp/audit-lab` 返回 `private: false`）。
3. **总站 `main` 子模块发布（ADR-022 用户点名授权，M74 旧「不登记 `.gitmodules`/不建 gitlink」约定已由 ADR-022 更新）**：先确认刚 push 的 commit 已在远端 `Fzcpp/audit-lab` `main` 上（上一步 API 返回 `data.sha` 等于本地 `git rev-parse HEAD`），再由 Chief 在根仓独立发布分支把 `games/audit-lab` gitlink bump 到该 commit（`.gitmodules` 保持 `[submodule "games/audit-lab"]` `path = games/audit-lab`、`url = https://github.com/Fzcpp/audit-lab.git`），用明确 pathspec `git add .gitmodules games/audit-lab`（按根仓实际变更文件列全）提交并走根仓 `main` 合并/push 流程，等 `Deploy game hub` CI 成功。根仓 `lowpoly.json`/hub 卡片是否收录 `audit-lab` 亦按用户点名授权由 Chief 处理，普通 worker 不动。
4. 外层 Tower 侧若 `audit-lab/README.md` 或 `data/**` 由并行任务改了，在 `tower-base-20261224` 上外层提交仍只用 `git add -- audit-lab/README.md ...` 普通文件路径；**Tower `tower-base` 分支上绝不出现 `audit-lab` 或 `games/audit-lab` 的 `160000` gitlink，普通 worker 绝不修改根仓 `.gitmodules` 或 bump 任何 gitlink**。

---

## 2. 本地构建、测试与基准命令（实读脚本核实）

### 2.1 `audit` 包脚本与纯 Node 测试

`audit/package.json` 关键字段【代码实证】：

```json
{
  "private": true,
  "type": "module",
  "engines": { "node": ">=20" },
  "scripts": {
    "test": "node --test",
    "m0:template-scan": "node tools/m0/analyze.mjs"
  }
}
```

- **零第三方运行时依赖**：`dependencies` 与 `devDependencies` 均未定义，`audit` 目录**不需要也不能在文档/常规开发阶段跑 `npm install`**。本机 Node 实测为 `v24.15.0`，腾讯云执行机为 `v22.14.0`（`>=20` 均满足）。
- **`private: true` 的含义（ADR-022）**：GitHub 仓 `Fzcpp/audit` 已是公开开源仓（`public`），`package.json` 的 `"private": true` 只是防止误执行 `npm publish` 把包发到公共 npm registry，许可证 `PolyForm-Noncommercial-1.0.0` 与主仓 `LICENSE` 正文一致。
- **为什么 `npm test` 不加任何参数**：`scripts.test` 固定为 `'node --test'`。不带路径参数的 `node --test` 会自动递归发现 `test/**/*.test.mjs`（以及符合默认命名规则的测试文件），因此新测试直接新建 `test/<feature>/<name>.test.mjs`，**不要改 `package.json` 去罗列测试文件列表**（多 agent 并行必冲突，`AGENTS.md` §2.3 明令保护）。
- **子集运行陷阱（已在 Node 24.15.0 实测复现）**：
  - ❌ `node --test test/ir` —— **失败**（`pass 0, fail 1`）：Node 24 的 test runner 不会把裸目录参数当作目录递归展开，而是尝试把 `test/ir` 当测试文件执行并报 `'test failed'`。
  - ✅ 用引号包住 glob（引号防止 Git Bash 在 Windows 路径下把 `*` 展开成反斜杠混杂的路径列表，交给 Node 自己的 glob 处理）：
    ```bash
    cd /d/Projects2027/lowpoly-game/.tower/worktrees/wt-<N>/audit   # 换成你自己的 worktree 路径
    node --test "test/ir/*.test.mjs"          # 实测：tests 32, pass 32, fail 0
    node --test "test/runtime/*.test.mjs"
    node --test "test/m0/*.test.mjs"
    node --test "test/m0b/*.test.mjs"
    node --test "test/m1/*.test.mjs"
    ```
  - 也可以显式列出具体文件：`node --test test/smoke.test.mjs test/ir/container.test.mjs`（文件路径不含通配符时是合法位置参数）。
  - **新增模块子集测试路径速查（在 `381131e` 核对，纯 Node 不启动浏览器；前 12 行保留 `294d0bc` 实测基线，后续补充 M115 本批实跑数字）**：
    ```bash
    node --test "test/opt-in/*.test.mjs"              # M88 opt-in 管理与 P0 比较器：45 pass / 0 fail / 0 skip
    node --test "test/mountir-kernel/*.test.mjs"       # M78 mountIR 接自有内核：带基线时 27 pass / 0 fail / 0 skip（M105 后无外部基线时外部 oracle 项按 ADR-021 条件 skip，不 fail）
    node --test "test/font-shaper-rs/*.test.mjs"      # M72+M79 字体加载与 L1 桥：35 pass / 0 fail / 0 skip
    node --test "test/text-l1/*.test.mjs"              # M26+M79 penRun/桥对拍：49 pass / 0 fail / 0 skip
    node --test "test/rust-font-baker/*.test.mjs"      # M96 .rfa1 预烘器：13 pass / 0 fail / 0 skip
    node --test "test/runtime-adapter/*.test.mjs"     # M81 AIR1→M20 桥：21 pass / 0 fail / 0 skip
    node --test "test/runtime-l1/*.test.mjs"           # M91 固定外框 L1：13 pass / 0 fail / 0 skip
    node --test "test/runtime-dirty-perf/*.test.mjs"   # M94 DirtyTracker 增量缓存：7 pass / 0 fail / 0 skip（全量并行墙钟比率项偶受 CPU 争抢影响，单跑稳定）
    node --test "test/wx-package-gate/*.test.mjs"      # M85 wx 包体门：39 pass / 0 fail / 0 skip（含 games/*/site 只读遍历）
    node --test "test/safety-audit/*.test.mjs"         # M86 巡检工具离线单测：45 pass / 0 fail / 0 skip（不启动浏览器）
    node --test "test/remote-verify/*.test.mjs"        # M84 远端编排离线单测：13 pass / 0 fail / 0 skip（不连远端跑浏览器）
    node --test "test/text-pixel-gate/*.test.mjs"      # M90 像素门离线单测：19 pass / 0 fail / 0 skip（不启动浏览器）
    # —— M115 本批新增/更新子集（本任务实测 tests / pass / fail / skipped，带 AUDIT_TYPORA_ROOT 与 AUDIT_GAMES_ROOT）——
    node --test "test/font-authority/*.test.mjs"       # M100 字体度量权威源：49 / 49 / 0 / 0（b2134d5 后 Linux 无 arial 用纯字节 liga-fixture 非 skip）
    node --test "test/aot-bundler/conditional-*.test.mjs" # M89 条件片段：30 / 30 / 0 / 0（bcdcf77 改 process.cpuUsage CPU 时间计时，阈值未动）
    node --test "test/gl-gate/*.test.mjs"              # M101+M218+M239 GL 计数包装器/裁决器/基线集成/M1 四档证据适配器：87 / 86 / 0 / 1（1 skip 为 AUDIT_RUN_REMOTE_GL_TESTS 默认关闭；M242 在 7f37f13 实测）
    node --test "test/dom-p0-verify/*.test.mjs"        # M102 DOM P0 harness 单测：20 / 19 / 0 / 1（1 skip 为 AUDIT_RUN_REMOTE_DOM_P0 默认关闭）
    node --test "test/perf-gate/*.test.mjs"            # M68+M111 perf-gate：51 / 51 / 0 / 0（含 hard-gate-integrity.test.mjs 13 项）
    node --test "test/fallback-circuit/*.test.mjs"     # M82+3de08d7 熔断与 delta-probe：53 / 53 / 0 / 0
    node --test "test/bench-baseline/*.test.mjs"       # M34/M83/M105/M231/M238 基线探针+M1 runner hook 测试：51 / 51 / 0 / 0（M231 +4、M238 +11；M242 在 7f37f13 实测）
    node --test "test/hotpath-audit/*.test.mjs"        # M103+M105 热路径审计：14 / 14 / 0 / 0（不设 env 也 14/14 非 skip）
    node --test "test/render-plan-soa/*.test.mjs"      # M95 SoA→渲染桥：50 / 50 / 0 / 0
    node --test "test/ir-wx/*.test.mjs"                # M97 UTF-16 池读取：13 / 13 / 0 / 0
    node --test "test/wx-ir-audit/*.test.mjs"          # M97 wx AST 源码审计：26 / 26 / 0 / 0
    # 以下在 381131e 精确 git archive 子树实测（M106/M107 已合入）：
    node --test "test/dom-bridge/*.test.mjs"           # M36+M77+M106 DOM 桥：139 / 139 / 0 / 0
    node --test "test/reconcile/*.test.mjs"            # M24+M107 reconcile：50 / 50 / 0 / 0
    # —— M227 核对（1321dc1）补充：66530ce 后新增/变化的测试目录（本任务实跑 tests / pass / fail / skipped，带 AUDIT_TYPORA_ROOT 与 AUDIT_GAMES_ROOT）——
    node --test "test/font-authority-verify/*.test.mjs" # M221 字体权威/文字 L1 一致性校验器：17 / 17 / 0 / 0
    node --test "test/m1-gate/*.test.mjs"              # M219+M237 M1 正式门 schema/裁决器/报告生产者与 CLI：66 / 66 / 0 / 0（M219 44 + M237 22；M242 在 7f37f13 实测）
    node --test "test/font-shaper-rs/*.test.mjs"       # M72+M79+M196+M225 字体加载/L1 桥/penRun 连字回归：59 / 59 / 0 / 0
    node --test "test/text-l1/*.test.mjs"              # M26+M79+M225 penRun/AdvanceCache：88 / 88 / 0 / 0
    node --test "test/pr-gate/*.test.mjs"              # M198+M208+M222 PR 门脚本与桥接单测：56 / 56 / 0 / 0
    # —— M242 核对（7f37f13）补充：M237–M240 M1 工具链纯 Node 测试（M242 实跑，--test-concurrency=1）——
    node --test "test/m1-interactions/*.test.mjs"      # M240 mountIR 公开交互套件：6 / 6 / 0 / 0
    node test/m1-interactions/run-suite.mjs            # M240 逐例清单：28/28 passed（100%），negatives 28/28，exit 0
    # —— M246 核对（b7e5d67）补充：M243 own-rust runner/bundle 与 M244 bigint 回归（M246 实跑，--test-concurrency=1）——
    node --test "test/mountir-kernel/*.test.mjs"       # M78+M243+M249 mountIR own-rust runner/bundle/回归：66 / 66 / 0 / 0（M243 +18 → 59；M249 +7 → 66；M251 在 8129666 实测 exit 0）
    node --test "test/wx-ir-audit/*.test.mjs"          # M97+M220+M244 wx AST 审计与 bigint hardlink 守卫：49 / 49 / 0 / 0（M244 +3；M244/M245 连续 5 次与 M246 独立复跑均 exit 0）
    # —— M251 核对（8129666）补充：M248 编码缓存与 M249 own-rust 单遍挂载回归（M251 实跑，--test-concurrency=1）——
    node --test "test/kernel/*.test.mjs" "test/lk2/*.test.mjs" # M248 style/text 编码缓存与空 bundle 跳过：107 / 107 / 0 / 0（M248 新增 2 文件 6 项：kernel 2 + lk2 4；含 frozen 241-node 缓存重挂载 median 4.58ms 诊断）
    node --test "test/mountir-kernel/m250-cold-mount-optimization.test.mjs" # M249 own-rust 单遍挂载/池复用回归：7 / 7 / 0 / 0（含于上面 mountir-kernel 66 项；暖挂载 deferred median 5.234ms vs legacy 7.297ms）
    # —— M263 核对（4352163）补充：M252 boot 预热边界、M255 视觉适配器、M256 opt-in harness、M254 dom-p0 重放（M263 定向实跑见 §2.15/§14.45）——
    node --test "test/mountir-kernel/m252-boot-prewarm-boundary.test.mjs" "test/mountir-kernel/m252-r2-p1-p2-regressions.test.mjs" # M252 boot 预热边界+披露与 R2 回归：见 §14.45
    node --test "test/m1-gate/visual-evidence-adapter.test.mjs"   # M255 M1 视觉证据适配器+正式环境 manifest 正负例：见 §14.45
    node --test "test/opt-in/planner-runtime-integration.test.mjs" # M256 planner 计划→runtime 集成 harness：见 §14.45
    node --test "test/dom-p0-verify/*.test.mjs" "test/dom-bridge/residual-p0-triage.test.mjs" # M254 纯 Node 重放 135/146：仅组件回放非 M2 双跑门；见 §14.45
    ```
- **M227 全量计数同步（核对基点 `1321dc1`，纯 Node 全量实测）**：在 `tower-base-20261224 = 1321dc17ca6e4b86314412712868b63ed54f3bea` 工作树带 `AUDIT_TYPORA_ROOT` + `AUDIT_GAMES_ROOT` 跑 `node --test`：**tests 3443 / pass 3441 / fail 0 / skipped 2 / exit 0**（duration_ms 65357.92；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` / `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in）；不设外部 env 的同树实测 **tests 3443 / pass 3437 / fail 0 / skipped 6 / exit 0**（额外 4 skip 为外部 oracle/路径条件 skip）。目录规模从 §7.4 的 `66530ce`（32 工具目录、70 测试子目录）增至 **33 工具目录 / 72 测试子目录**（新增 `tools/font-authority-verify/`、`test/font-authority-verify/`、`test/m1-gate/`），`src/` 31 目录 / 111 个 `.mjs`、`reports/` 23 目录与 `docs/` 14 篇未变。较 §2 上方 `381131e` 快照（1955 tests）与 `d12be51` 终查（2000 tests）的增长来自后续批次合入与新增测试，历史数字保留不回改。
- **M231 补充（2026-12-25 15:5x）**：M231 新增 `test/bench-baseline/m231-outer-cpu-probe-isolation.test.mjs` 4 项测试，`test/bench-baseline` 由 26 项增至 **40 项**（M231 与 M235 实测 40 / 40 / 0 / 0 exit 0）；M231 全量 `node --test --test-concurrency=1`（无外部 env）实测 **tests 3447 / pass 3441 / fail 0 / skipped 6 / exit 0**。上文 3443/3441/0/2 保留为 `1321dc1` 时点快照；M235 未重跑全量。
- **M242 全量计数同步（核对基点 `7f37f13`，纯 Node 全量实测）**：在 `tower-base-20261224 = 7f37f13c812b85b0fc7ccf2bd1c2e5d069aa475c` 工作树带 `AUDIT_TYPORA_ROOT` + `AUDIT_GAMES_ROOT` 跑 `node --test --test-concurrency=2`（日志重定向查真实退出码）：M241 实测 **tests 3504 / pass 3502 / fail 0 / cancelled 0 / skipped 2 / todo 0 / exit 0**（duration_ms 130381.51），M242 独立复跑同样 **3504 / 3502 / 0 / 2 / exit 0**（duration_ms 127676.11）；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` / `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in。目录规模：**33 工具目录 / 73 测试子目录 / 23 报告目录**（`reports/` 自 `1321dc1` 未变，无新入库报告），`src/` 31 目录 / 111 个 `.mjs`、`prototypes/` 4 目录、`docs/` 14 篇；`test/bench-baseline` 由 40 增至 **51**（M238 +11）、`test/gl-gate` 由 40 变为 **87**（M218/M239 增补后 87 tests / 86 pass / 1 skip）、`test/m1-gate` 由 44 增至 **66**（M237 +22）、新增 `test/m1-interactions`（6 tests，套件 28/28）。较 `1321dc1` 的 3443/3441/0/2 净增 +61 tests / +61 pass，fail 维持 0；历史数字保留不回改。
- **M246 全量计数同步（核对基点 `b7e5d67`，纯 Node 全量实测）**：在 `tower-base-20261224 = b7e5d67e3c34c601ddc896f2f449625f054fa44c` 工作树带 `AUDIT_TYPORA_ROOT` + `AUDIT_GAMES_ROOT` 跑 `node --test --test-concurrency=2`（日志重定向查真实退出码；M245 只读 survey 实跑、M246 复查日志）：**tests 3525 / pass 3523 / fail 0 / cancelled 0 / skipped 2 / todo 0 / exit 0**（`duration_ms` 133747.26，约 133.7 秒；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` / `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in）。较 `7f37f13` 的 3504/3502/0/2 净增 **+21 tests / +21 pass**（M243 `run-mountir-own-rust-bundle.test.mjs` 12 项 + `review-r4-regressions.test.mjs` 6 项，M244 `out-guard-file-identity.test.mjs` 3 项）。目录规模不变：**33 工具目录 / 73 测试子目录 / 23 报告目录**（`reports/` 无新入库报告），`src/` 31 目录 / 111 个 `.mjs`、`prototypes/` 4 目录、`docs/` 14 篇；`test/mountir-kernel` 由 41 增至 **59**（M243 +18），`test/wx-ir-audit` 由 46 增至 **49**（M244 +3，M244/M245 连续 5 次 49/49 exit 0）。M246 在 `b7e5d67` 定向实跑：`test/mountir-kernel/*.test.mjs` **59/59/0/0 exit 0**（duration_ms 2706.11）、`test/wx-ir-audit/*.test.mjs` **49/49/0/0 exit 0**（duration_ms 13584.73）、`test/smoke.test.mjs` **6/6/0/0 exit 0**。历史数字保留不回改。
- **M251 全量计数同步（核对基点 `8129666`，纯 Node 全量实测）**：在 `tower-base-20261224 = 81296660417b12125c986a332366b4fdfd053839` 工作树带 `AUDIT_TYPORA_ROOT` + `AUDIT_GAMES_ROOT` 跑 `node --test --test-concurrency=2`（日志重定向查真实退出码）：**tests 3538 / pass 3536 / fail 0 / cancelled 0 / skipped 2 / todo 0 / exit 0**（`duration_ms` 147912.56，约 147.9 秒；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` / `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in）。较 `b7e5d67` 的 3525/3523/0/2 净增 **+13 tests / +13 pass**（M248 `style-text-encode-cache.test.mjs` 6 项 + M249 `m250-cold-mount-optimization.test.mjs` 7 项），fail 维持 0。目录规模不变：**33 工具目录 / 73 测试子目录 / 23 报告目录**（`reports/` 无新入库报告），`src/` 31 目录 / 111 个 `.mjs`、`prototypes/` 4 目录、`docs/` 14 篇；`test/kernel`+`test/lk2` 合计 **107/107/0/0 exit 0**（`test/kernel` 10 个文件 + `test/lk2` 5 个文件；M248 新增 2 文件 6 项）、`test/mountir-kernel` 由 59 增至 **66/66/0/0 exit 0**（M249 +7）、`test/smoke.test.mjs` **6/6/0/0 exit 0**。历史数字保留不回改。
- **外部基线存在时的 skip 行为**：依赖真实 `typora-wt-audit` 或 `games/` 的测试按四级解析查找外部目录，找不到时用 `t.skip(...)` 跳过（设计如此，`AGENTS.md` §6.2 允许），核心纯逻辑测试和 smoke **不得**靠 skip 充数。**M87**（merge `e76df34`）已把 `test/kernel/` 中残留的硬编码 `D:/Projects2027/...` 路径清除，并把 `r2-regression.test.mjs` 的 `P1-2(3)` 由 `assert.ok(root, 'baseline root required')` 改为始终验证自有内核（`s2YDelta > s2BeforeY`、`ownFullDiff.err <= 0.05`）、仅在有 `baseWasm` 时追加基线 LK2 对照——实测**不设 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`** 运行 `node --test test/kernel/*.test.mjs` 仍为 **24 pass / 0 fail / 0 skip**（M84 报告里独立 clone 的 `fail=1` 是 M87 之前的历史快照记录，原 JSON 不改写）。

### 2.2 外部 `typora` 与 `games` 根的四级解析（实读 `tools/m0/paths.mjs`）

`resolveTyporaRoot(cliArg, options)` 与 `resolveGamesRoot(cliArg, options)` 的真实解析顺序（`paths.mjs:180-246`）：

| 优先级 | typora 根 | games 根 | 标记校验（实读代码） |
|---|---|---|---|
| 1 | CLI `--typora-root`（传给 `resolveTyporaRoot` 的 `cliArg`） | CLI `--games-root` | typora：目录非空且含 `package.json`；games：目录非空且要求的每个游戏子目录非空（`inspectGamesRoot` 检查 `isNonEmptyDir(<root>/<gameId>)`） |
| 2 | 环境变量 `AUDIT_TYPORA_ROOT` | 环境变量 `AUDIT_GAMES_ROOT` | 同上；显式指定（第 1、2 级）若校验失败**直接抛错**，不会静默 fallback |
| 3 | `<auditDir>/../typora-wt-audit` | `<auditDir>/../games`（且额外要求 `clash-royale` 子目录非空标记） | 同上 |
| 4 | 执行 `git rev-parse --path-format=absolute --git-common-dir` 取父目录得主根，再查 `<mainRoot>/typora-wt-audit` | 同左查 `<mainRoot>/games` | 同上；第 3、4 级都不满足才抛错并打印尝试过的路径 |

注意细节：

- `resolveGamesRoot` 默认 `requiredGames = DEFAULT_GAMES = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']`；但 `tools/m0/analyze.mjs` 调 `resolveGamesRoot(options.gamesRoot, { requiredGames: games, auditDir })` 会把 `requiredGames` 设为你通过 `--games` 传入的列表。若 `--games` 传了非默认 4 款的游戏，`inspectGamesRoot` 会检查该游戏目录存在，但后续 `analyze` 只按 M0a 扫描逻辑处理。
- 更高层的正式一致性核验（正式计时/像素门要求）：`git -C <typoraRoot> rev-parse HEAD` 等于 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`、`git status --porcelain` 为空、`layout_kernel.wasm` 字节数 `733959` 且 sha256 为 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`（见 `README.md` §4 与 `typora-baseline.json`）。
- **只读纪律**：不要往 `typora-wt-audit` 里写 `out/`、`verify-output/` 或重打 wasm；所有临时输出写到 `audit/out/`、`audit/verify-output/` 或 `os.tmpdir()` 下新建目录。

### 2.3 M0a 静态模板扫描：`tools/m0/analyze.mjs`（M15 已合入）

CLI 源码位置：`tools/m0/analyze.mjs:56-120`（`parseArgs`）与 `:905-943`（`main`）。支持 `--flag value` 与 `--flag=value` 两种写法：

```text
用法：node tools/m0/analyze.mjs [--games id1,id2] [--games-root <dir>] [--out <dir>] [--top 10,20,50] [--top-list 30] [--generated-at YYYY-MM-DD]
默认：--games clash-royale,boxhead,brick-breaker,sheep-sheep
      --out <audit>/reports/m0a
      --top 10,20,50（无论传什么正整数，都会自动并入 10/20/50 再排序去重）
      --top-list 30（每款游戏写入 topTemplates 的明细上限，默认 30）
      --generated-at 固定报告日期字符串（默认取运行当天本地日期 YYYY-MM-DD；固定它且源码不变时同日重复运行 JSON 与 MD 字节完全一致）
      --help / -h 打印帮助并退出，不写文件
```

常用命令（在 `audit/` 下运行）：

```bash
# 等价 npm run m0:template-scan（注意：默认直接覆盖写 reports/m0a/m0a-results.json 与 M0A-REPORT.md！）
npm run m0:template-scan

# 只想复核数据而不污染已入库报告 → 输出到 out/（已 gitignore）：
node tools/m0/analyze.mjs \
  --games-root D:/Projects2027/lowpoly-game/games \
  --out out/m0a-recheck \
  --generated-at 2026-12-24

# 单游戏快速扫描（会按传入列表检查目录）：
node tools/m0/analyze.mjs --games clash-royale --out out/m0a-clash --generated-at 2026-12-24
```

产物为 `<out>/m0a-results.json`（schema `m0a-static-1`）与 `<out>/M0A-REPORT.md`。**注意**：`tools/m0b/run-probe.mjs` 读 M0a 参照时硬编码读 `<audit>/reports/m0a/m0a-results.json`（`M0A_RESULTS_PATH` 常量），所以跑 M0b 前确保 `reports/m0a/m0a-results.json` 在位（已入库，正常都在）。

### 2.4 M0b 原版游戏运行时 DOM 采样：`tools/m0b/run-probe.mjs`（M19 已合入）

> **权限提醒**：此命令**会启动真实 headless Chrome**。只有任务单明确授权浏览器门时才可运行；纯文档/静态任务禁止执行。运行时必须遵守 §3 的 Chrome 槽位纪律（脚本内置了 slot 申请，但 agent 仍须确认自己处于已授权阶段）。

CLI 参数（`run-probe.mjs:42-92,962` 实读）：

| 参数 | 默认值 | 说明 / 约束 |
|---|---|---|
| `--games <a,b>` | `clash-royale,boxhead` | 只支持 `clash-royale` 和 `boxhead`（`lib/env.mjs` 的 `PROBE_GAMES`），传其他游戏直接抛错 `Unsupported probe game` |
| `--games-root <dir>` | 四级解析 | 要求 `<dir>/<game>/site/` 已存在且含 `game.html` 或 `index.html`（`gameSiteInfo` 检查）；**不会替你构建游戏** |
| `--typora-root <dir>` | 四级解析 | 用来通过 `createRequire(<typoraRoot>/package.json)` 解析 `playwright` 与 `playwright/package.json`；要求该目录有 `package.json` 且其 `node_modules` 里装有 `playwright` |
| `--out <dir>` | `<audit>/reports/m0b` | 输出目录（会自动 `mkdirSync(recursive)`）；写 `runtime-<game>.json` 与 `M0B-RUNTIME-REPORT.md` |
| `--battle-ms <ms>` | `10000` | clash 稳态战斗采样时长，`Math.max(1000, Number(v))`（小于 1000 被抬到 1000） |
| `--in-game-ms <ms>` | `10000` | boxhead 开局采样时长，`Math.max(1000, Number(v))` |
| `--generated-at <YYYY-MM-DD>` | 本地当天日期 | 固定报告 `generatedAt` 字符串 |
| `--help` / `-h` | — | 打印用法后退出，不申请 slot、不启浏览器 |

环境变量与锁/依赖行为：

- `CHROME`：Chrome 可执行文件绝对路径。`resolveChromeExecutable(process.env)` 先查 `env.CHROME`（须 `fs.existsSync` 为文件），再查默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`，都不存在则返回 `null`，此时 `chromium.launch` 使用 Playwright 自带/默认浏览器。
- 内部固定参数：`VIEWPORT = { width: 390, height: 844 }`、`DPR = 1`（写死在脚本里，无 CLI 开关）、`headless: true`。
- 锁：调 `getMainRootFromGit`（`git rev-parse --path-format=absolute --git-common-dir` 取父目录）得到 `mainRoot`，在主根 `.team/slots/` 申请唯一 `slot-audit-m0b-runtime-dom-sampling-probe-<pid>-<时间>.lock`（JSON 内容含 `owner='audit-m0b-runtime-probe'`、`task='runtime-dom-sampling-probe'`、`pid` 等）；`chrome.lock` 存在或活跃 slot ≥2 时每 12s 轮询、默认最多等 10 分钟，超时 `process.exitCode = 2` 退出、**不启动浏览器**；结束时先 `browser.close()`，再核对 `pid`/`owner` 把自有 slot `renameSync` 为 `released-...`。
- **运行限制（报告 caveat 已写明）**：两个游戏在同一个 browser 实例内顺序开独立 context 跑，同一时刻 1 个页面；本地静态服务只绑 `127.0.0.1`，伺服 `games/<id>/site`；不注入 typora，也不注入任何计时门。跑完务必核对脚本末尾打印的 `done: ... steps=18/18 / 15/15 ...` 以及 JSON 里的 `consistency.dataQualityOk === true`、`errors.pageErrors.count === 0`；boxhead 的 2 条 favicon 404 console error 属于已知本地服务现象，写报告时如实列出。

### 2.5 M21 矢量实例批 A 原型：`tools/m1/run-batch-prototype.mjs`

CLI 参数（`run-batch-prototype.mjs:51-69,883` 实读；只支持分离式 `--flag value`，**不支持 `--k=200`**）：

```text
node tools/m1/run-batch-prototype.mjs [--k 200] [--lock-poll-ms 12000] [--lock-max-wait-ms 600000] [--help]
```

- `--k <正整数>`：同槽往返更新循环次数（`UPDATE_ITERATIONS_DEFAULT = 200`）；非正整数抛 `--k must be a positive integer`。
- `--lock-poll-ms <整数>`：等待 slot 的轮询间隔 ms（默认 `12000`）。
- `--lock-max-wait-ms <整数>`：等待 slot 的最长 ms（默认 `600000` = 10 分钟）。
- **没有 `--out` / `--games-root` 参数**：原型页面固定伺服 `prototypes/batch/`（通过 `127.0.0.1` 临时静态服务，所有非本地请求 abort），报告与截图路径固定写回：
  - `reports/m1/batch-prototype.json`
  - `reports/m1/BATCH-PROTOTYPE-REPORT.md`
  - `reports/m1/batch-prototype/dpr1/` 与 `reports/m1/batch-prototype/dpr2/` 下各 6 张 PNG（`fixture.png`、`prototype.png`、`diff.png`、`fixture-updated.png`、`prototype-updated.png`、`diff-updated.png`）
- **依赖（只读借用 typora 的 node_modules，绝不 npm install）**：脚本调 `resolveTyporaRoot()`（注意这里不传 `cliArg`，所以顺序是 `AUDIT_TYPORA_ROOT` → `../typora-wt-audit` → `git-common-dir` 主根 `typora-wt-audit`），然后 `createRequire(path.join(typoraRoot, 'package.json'))` 加载 **`playwright`、`pngjs`、`pixelmatch`** 三个包。若 typora 工作树没有 `node_modules`（例如全新 worktree 没装依赖），会报模块解析失败——正确做法是设 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 指向已装好依赖的锁定只读工作树（借用它的包，不写它的目录），而不是在 `audit` 里 `npm install`。
- **Chrome 路径**：`resolveChromeExecutable()` 顺序为 `process.env.CHROME` → `C:/Program Files/Google/Chrome/Application/chrome.exe` → `C:/Program Files (x86)/Google/Chrome/Application/chrome.exe` → `null`（Playwright 默认）。
- **锁与 DPR**：占 1 个本机 slot（文件名 `slot-audit-batchproto-<pid>[-attempt].lock`），要求 `<mainRoot>/.team/slots` 目录已存在（`run-batch-prototype.mjs:109` 若不存在直接抛错——在主仓正常都有 `.team/slots`；独立克隆没有主根 `.team` 时不能直接跑该脚本）；对每个 `dpr` in `[1, 2]` 用 `browser.newContext({ viewport, deviceScaleFactor: dpr })` 独立上下文测量。结束时先关 browser、确认 `chrome` 进程回收、关 server，再 `finally` rename 释放 slot；若 `pageErrorsTotal>0` 或 `externalRequestsTotal>0` 会设 `process.exitCode=1`（但注意：**像素超过 M1 硬门不会让脚本退出码变红**，它只是原型记录器，是否达标要人按报告与 `06` 门值判读）。

### 2.6 `audit-lab` 看板：刷新、测试、构建与本地预览

`audit-lab` 零依赖纯 Node，四个常用命令（在 `audit-lab/` 下执行）：

```bash
cd /d/Projects2027/lowpoly-game/.tower/worktrees/wt-<N>/audit-lab   # 或主检出 audit-lab

npm run refresh     # 等价 node tools/refresh.mjs：收集 ../audit 报告 → data/report.json + data/raw/
npm test            # 等价 node --test：跑 test/ 下全部 *.test.mjs
npm run build       # 等价 node tools/build.mjs：data/ + 静态文件 → site/，重写 ?v= 并校验 raw 指针
```

#### `npm run refresh` 参数与数据源（实读 `tools/refresh.mjs`、`tools/lib/refresh.mjs`）

- CLI 仅支持：`--audit-root <dir>`（或 `--audit-root=<dir>`）与 `--help` / `-h`；`tools/build.mjs` **没有任何 CLI 参数**（固定用包根 `root`），传多余参数会被忽略，不要编造。
- audit 根解析优先级：`--audit-root <dir>` > 环境变量 `AUDIT_ROOT` > 默认 `path.resolve(<audit-lab>, "..", "audit")`。
  ```bash
  node tools/refresh.mjs --audit-root ../audit
  AUDIT_ROOT=D:/Projects2027/lowpoly-game/audit npm run refresh
  ```
- **M0a 基础源（必需，缺失或 schema 不对会中文报错并非零退出）**：`reports/m0a/m0a-results.json`（`schemaVersion === "m0a-static-1"`，4 款游戏及关键字段校验）、`reports/m0a/M0A-REPORT.md`、`typora-baseline.json`（读取 `commit` 写入 `source.typoraBaselineCommit`）。
- **M0b/M1 扩展源（**M38 已合入 `tower-base-20261224`（merge `9d5137b`）**；在合入 M38 前的旧版 `tools/lib/refresh.mjs` 只收 M0a）**：M38 的 `extra-reports.mjs`（已合入）会按固定白名单扫描以下路径，存在才收进 `data/raw/` 和 `experiments`/`m0b` 字段：
  - `reports/m0b/runtime-clash-royale.json`、`runtime-boxhead.json`、`M0B-RUNTIME-REPORT.md`
  - `reports/m1/BATCH-PROTOTYPE-REPORT.md`、`batch-prototype.json` 及 `reports/m1/**` 图片
  - `reports/mountir/mountir-results.json`（及 `reports/mountir/` 下报告/图片）
  - `reports/divergences/results.json`（存在才追加 `divergences-live-results`，缺失跳过不生成 pending）
  - `reports/baseline/c8b2f04-four-blocks.json`（存在才追加 `m0b-four-blocks-baseline`）
  - 后续扩展已加入的三个源（`tools/lib/extra-reports.mjs:19-24` 常量）：`reports/text-pixel-gate/text-pixel-gate-results.json` + `TEXT-PIXEL-GATE-REPORT.md`（`text-pixel-l1-gate`）、`reports/remote-verify/linux-chromium-results.json` + `REMOTE-VERIFY-REPORT.md`（`remote-linux-chromium-verify`）、`reports/ms1/ms1-audit-results.json` + `MS1-AUDIT-REPORT.md`（`ms1-six-gate-summary`）。在上述早期 8 条中，`divergences-live-results` 实验条目未写 `phase` 字段，其余 7 条中 2 条 `phase="M0b"`、5 条 `phase="M1"`（现行 13 条分布见下段）。
  - **当前 `data/report.json` 实测口径（M115 更新：远端 `Fzcpp/audit-lab` `main` `74f92a9` 与 `tower-base` `7326805` 已同步为 13 条）**：`experiments` 共 **13 条**（`status` 均为 `prototype-measured`）：上述 8 条 + **新增 5 个可选实验源** `dom-p0-bridge-diff`（M102 `reports/dom-p0`）、`gl-counter-gate-verify`（M101 `reports/gl-gate`）、`lk2-prebake-sections`（M51 `reports/lk2-prebake`）、`state-patches-bake`（M50 `reports/state-patches`）与 `font-bake-metrics`（M56 `reports/font-bake`）——新增 5 条与原 `divergences-live-results` 共 **6 条无 `phase` 字段**。`phases` 精确字段未变：`M0a` `status="done"`（无 `evidenceStatus`）；`M0b` 与 `M1` `status="pending"` 且 `evidenceStatus="measured"`（`experimentIds` 仍各为原 2 条 / 5 条）；**`M2` 与 `M3` `status="pending"` 但 JSON 中未写 `evidenceStatus` 字段（undefined）**。M78/M79/M85/M86/M88/M96 与 M100/M89/M95/M97/M98/M103 等仍未进入 `extra-reports.mjs` 收集白名单（其中多数没有对应收集器的 `reports/` 适配条目）。
  可用 `node tools/refresh.mjs --audit-root <含目标报告的 audit 根>` 指向任意含报告的只读目录收集（不会改动源报告）；注意 `refresh` 会全量重建当前 `audit-lab/data/`，若不在你任务 scope 内，请先确认 `git status` 并把非本任务预期的 `data/` 改动还原。**根仓 `main` 的 `games/audit-lab` gitlink 已随 PR #37 更新至 `74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**（根仓 `main` HEAD `6c5d70d452d42fcf6df56fca94d384b8254173e6`；历史 PR #36 时为 `da25afc`）；线上展示以 `Deploy game hub` CI 最新成功部署为准。

#### `npm run build` 做了什么（实读 `audit-lab/tools/build.mjs` CLI 入口与 `tools/lib/build.mjs` 库函数）

- 若 `data/report.json` 不存在，直接报错退出并提示先运行 `npm run refresh`（因此顺序必须 **先 `refresh` 再 `build`**）。
- 删除并重建 `site/`，复制 `index.html`、`app.css`、`app.js`、`cover.js`、`cover.svg`（存在才复制）；递归复制整个 `data/` 到 `site/data/`。
- 重写 `site/index.html` 中 `app.css`、`app.js`、`cover.js` 的 `?v=` 参数为对应文件内容 SHA-256 的前 10 位十六进制。
- 校验 `report.json` 中的 `raw` 指针（相对 `data/raw/...?v=<sha10>`）：拒绝绝对路径与含 `..` 的指针，且指向的文件必须在 `site/` 下真实存在。
- 打印摘要（位于 CLI 入口 `audit-lab/tools/build.mjs` 的 `console.log`）：`site 就绪：4 游戏 · 45 模板组 · 47 赋值点 · report ...KB`。

#### 本地浏览器预览方法（为什么不能双击 `file://`）

`app.js` 通过 `fetch('data/report.json')` 拉取数据，内嵌 Markdown 预览也通过 `fetch('data/raw/M0A-REPORT.md')` 拉纯文本。浏览器在 `file://` 协议下对 `fetch` 施加同源/CORS 限制，直接双击 `site/index.html` 会进入「加载失败」错误态（虽然此时「重试」按钮能点，但 `file://` 下重试也会失败）。

正确做法——起一个静态 HTTP 服务器伺服 **`site/` 目录**（Python 内置即可，或任何静态服务器；以下两个终端窗口方式任选）：

```bash
# 方式 1：python 命令行（在 audit-lab/ 目录下执行，伺服 site/ 到 8766 端口）
cd /path/to/audit-lab
npm run refresh && npm run build
python -m http.server 8766 --bind 127.0.0.1 --directory site
# 浏览器打开 http://127.0.0.1:8766/#/overview
# 停止：在该终端按 Ctrl+C
```

```bash
# 方式 2：纯 Node 简易静态服务器（机器无 python 时可用；保存为临时脚本运行或直接 node -e）
node -e '
const http = require("http"), fs = require("fs"), path = require("path");
const root = path.resolve("site");
const mime = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml", ".png":"image/png", ".md":"text/markdown; charset=utf-8" };
http.createServer((req, res) => {
  const u = decodeURIComponent((req.url || "/").split("?")[0]);
  let p = path.resolve(root, "." + (u === "/" ? "/index.html" : u));
  if (!p.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end("404"); }
    res.writeHead(200, { "Content-Type": mime[path.extname(p)] || "application/octet-stream" });
    res.end(data);
  });
}).listen(8766, "127.0.0.1", () => console.log("http://127.0.0.1:8766/"));
'
```

> 若要在本地测「加载失败 → 重试恢复」交互：先把 `site/data/report.json` 临时改名为 `site/data/report.json.bak`，刷新页面看到中文错误提示与 `#retry-btn`（「重试读取 data/report.json」）按钮后，把文件名改回 `report.json`，点击重试按钮即恢复（测试时只改 `site/` 产物，绝不动入库的 `data/report.json`）。

### 2.7 M78 `mountIR` 接自有 Rust 内核纯 Node 自检（`tools/mountir/run-own-kernel-check.mjs`）

- **代码位置（实读 CLI 源码 `run-own-kernel-check.mjs`）**：参数解析函数 `parseOwnKernelArgs` 支持：
  `--out <dir|file.json>`、`--baseline-root <dir>`（默认 `process.env.AUDIT_TYPORA_ROOT || ''`）、`--font <ttf/ttc 路径>`、`--seed <整数>`（默认 `20261224`）、`--synthetic`（强制合成 advance 表）、`--pretty`、`--help`。
- **性质与输出保护**：文件头注释明确 `NODE-ONLY pure Node CLI for M78 mountIR own Rust kernel + FontShaper integration check. Never launches a browser or Playwright.` 直接 `WebAssembly.instantiate` 已提交的 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（当前 **584,723 B**，sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`，M285-r2 后；590,910 B/`fe139014…a6e` 为 M267-R2 时点值、677,514 B/`f43bf2e2…7c6` 为 M71 合入时点快照）与 `audit_font_shaper.wasm`（当前 **120,527 B**），只读系统字体（如 `C:/Windows/Fonts/arial.ttf`，可用 `--font`/`--synthetic` 改变来源），有基线路径时加载外部只读 `layout_kernel.wasm` 做 LK2 对拍。
- **`--out` 防污染保护**：`resolveOutFile` 会检查目标路径是否在 `audit/reports/` 内——若是则直接抛错 `refusing --out inside committed reports/ directory`；`--out` 传目录（或后缀非 `.json` 的路径）时自动追加文件名 `mountir-own-kernel-summary.json`；不传 `--out` 只打印 JSON 到 stdout。`summary.pass === true` 退出码 0，否则 1。
- **示例（在 `audit/` 下运行）**：
  ```bash
  # 纯屏幕输出（不写任何文件），只测自有内核与字体
  node tools/mountir/run-own-kernel-check.mjs --pretty

  # 带基线 LK2 对拍并写临时文件（绝不写 reports/）
  AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit \
    node tools/mountir/run-own-kernel-check.mjs \
      --baseline-root D:/Projects2027/lowpoly-game/typora-wt-audit \
      --out out/mountir-own-kernel-recheck
  ```
- **口径提醒**：`pass=true` 是纯 Node 对拍结果（本任务实测对 Clean Full 与基线 LK2 误差 0px、600 次定宽 L1 `audit_step` 增量 0），**不是浏览器 `windowValid=true` 正式 `mountIR` 冷挂载/像素验收**。

### 2.8 M85 wx fail 级包体门检查（`tools/wx-package-gate/check-wx-package.mjs`）

- **CLI 参数与退出码（实读 `check-wx-package.mjs` `usageText()`）**：
  ```text
  Usage:
    node tools/wx-package-gate/check-wx-package.mjs --dir <目录> [--manifest <game.json路径>] [--json <输出json路径>]
    node tools/wx-package-gate/check-wx-package.mjs --zip <zip路径> [--manifest <zip内路径或外部game.json路径>] [--json <输出json路径>]

  Limits (hard fail, never warn-pass):
    main            <= 4,194,304 B (4 MiB, official; advisory warn line 3.8 MiB)
    total           <= 31,457,280 B (30 MiB, official)
    independent sub <= 4,194,304 B (4 MiB, official)
    normal sub      <= 4,194,304 B (audit engineering budget per docs/07:50,542; default fail, no CLI bypass)

  Exit codes:
    0  all size gates pass
    1  size gate failure (report printed completely before exit via process.exitCode)
    2  invalid CLI args / invalid manifest / unsafe root or zip path / IO error
  ```
- **示例（试跑写临时目录，不污染仓库）**：
  ```bash
  # 只读检查本地某个游戏 Web site/ 目录大小（注意：这是 Web 目录试算，不等于 wx 分包验收）
  node tools/wx-package-gate/check-wx-package.mjs \
    --dir D:/Projects2027/lowpoly-game/games/clash-royale/site \
    --json out/wx-package-check/clash-web-site.json
  ```
- **`--json` 原子写入**：`writeJsonReport` 先写 `<path>.tmp-<pid>-<timestamp>` 再 `renameSync` 原子替换，UTF-8 LF。纯 Node 不启动浏览器，无 `--limit` CLI 放宽项（普通分包 4 MiB 加严预算无 CLI bypass）。

### 2.9 M86 9 款游戏安全巡检工具（`tools/safety-audit/run-safety-audit.mjs`，浏览器工具）

- **执行权限**：**会启动浏览器**！只有在任务单明确授权浏览器门时才可运行；纯文档 / 未授权任务**禁止运行**（可跑 `node --test "test/safety-audit/*.test.mjs"` 离线单测）。
- **CLI 参数（实读源码 `HELP_TEXT` 与 `parseArgs`）**：`--games <逗号分隔>`（默认 9 款 `boxhead,metro-dash,fruit-ninja,brick-breaker,crossy-road,clash-royale,flippy-knife,sheep-sheep,random-dice`，传未知 id 抛错，子集结果标 `partialSelection=true`）、`--root <lowpoly-game根>`（内含 `games/<id>/lowpoly.json` 与 `site/`）、`--url-base <http(s)前缀>`（传外部已启动 HTTP 服务时不启动内置静态服务器，URL 形如 `<url-base>/games/<id>/<entryRel>`）、`--out <dir>`（默认 `audit/out/safety-audit/`，**`validateOutDir` 拒绝指向 `games/`、已提交 `reports/` 或源码目录**）、`--executable-path <chrome路径>`（或 `CHROME`）、`--playwright-root <dir>`（或 `AUDIT_PLAYWRIGHT_ROOT`）、`--typora-root <dir>`（默认 `AUDIT_TYPORA_ROOT` → `../typora-wt-audit`，仅用于解析 Playwright 包）、`--skip-lock-check`（不申请主仓 `.team/slots` 槽位，仅限 Chief 外层统一管槽时使用）、`--width`/`--height`（100..10000 正整数）、`--timeout`（默认超时）、`--headed`（默认 headless）、`--help`。
- **门判定与报告文件**：每款 `pass` = `pageErrors===0 && crashes===0 && 无白屏 && 轨迹步骤全部完成`；输出 `<out>/safety-audit-results.json` 与中文 Markdown 报告。`consoleErrors`（含 favicon 404）单独统计，不混入 `pageErrors` 也不隐瞒。当前 `reports/` 下**没有**已提交的安全巡检报告，不能把离线单测 45/45 写成浏览器巡检通过。

### 2.10 M90 含文字 L1 像素门（`tools/text-pixel-gate/run-text-pixel-gate.mjs`，浏览器工具）

- **执行权限**：**会启动浏览器（默认在腾讯云远端）**！需任务单明确授权浏览器门。离线单测可跑 `node --test "test/text-pixel-gate/*.test.mjs"`（19/19）。
- **CLI 参数（实读 `parseArgs`）**：`--local`（在本机跑 `browser-runner.mjs` 的 `runLocalBrowser`，默认不开则走远端编排 `runOrchestrated`）、`--host <SSH别名>`（默认 `process.env.AUDIT_REMOTE_HOST || 'audit-tencent'`）、`--report-dir <dir>`（**默认 `audit/reports/text-pixel-gate/`**，试跑务必改 `--report-dir out/text-pixel-gate` 避免覆盖入库正式报告）、`--skip-clone`、`--clone-timeout <秒>`（默认 45）、`--keep-all-pngs`。传其它参数抛 `unknown argument`。
- **结果口径**：复用 M57 `compare-metrics.mjs` `evaluateGolden`（`text: true`、`mode: 'golden'`）与 `pixel-gates/metrics.mjs` 内部自洽 `irVsOld`；入库报告 `reports/text-pixel-gate/text-pixel-gate-results.json` 的 `environmentLabel` 是「固定像素参考环境…非 M1 全链路组装正式达标窗」。引用必须带白名单 4 场景与参考环境限定。

### 2.11 M96 `.rfa1` 离线 advance/kern 预烘（`tools/rust-font-baker/bake-rfa1.mjs`）

- **性质**：纯 Node + `WebAssembly`（实例化 `crates/audit-font-shaper/dist/audit_font_shaper.wasm`），**绝不启动浏览器**。`--font` 与 `--out` 均为必填（不传 `--out` 报错 `'--out <dir> is required so generated files never land in unexpected repository directories'`，试跑建议显式传系统临时目录或 `out/<任务>`）。
- **CLI 参数（实读 `RFA1_CLI_HELP`）**：`--font <path>`（`.ttf/.otf/.ttc`，必填）、`--out <dir>`（必填，输出 `<name>.rfa1` 与 `meta.json`）、`--wasm <path>`（默认自有 `audit_font_shaper.wasm`）、`--face-index <n>`（默认 0）、`--font-size <px>`（默认 16）、`--codepoints <spec>`（如 `"0x20..0x7E,0x4E00..0x4EFF,U+4E2D"`，默认 ASCII `0x20..0x7E` 或 `--codepoints-from` 集合）、`--codepoints-from <path>`（可读 M56 `font-bake-manifest.json`、`{"codePoints":[...]}` JSON 或纯文本，可重复传）、`--cjk`（额外纳入 `U+4E00..U+9FFF`）、`--kern-scope <ascii-only|ascii+common|top-n|all>`（默认 `ascii+common`）、`--kern-top-n <n>`（默认 512）、`--no-kern`（flags bit0=0、`kernCount=0`）、`--letter-spacing <px>`（默认 0，独立存储不混入 advance）、`--family <name>`、`--out-name <basename>`（默认 `<family>-<face>face-<size>px.rfa1`）、`--help`。
- **示例与 stdout**：成功后 stdout 打印 JSON（`rfa1Path`、`metaPath`、`fontFamily`、`fontSizePx`、`faceIndex`、`codePointCount`、`kernPairCount`、`kernScope`、`bytes`、`sizeKB`、`timing`）。格式契约见同目录 `tools/rust-font-baker/RFA1-FORMAT.md`（位于 `tools/`，不在 `docs/` 白名单内）。
  ```bash
  node tools/rust-font-baker/bake-rfa1.mjs \
    --font C:/Windows/Fonts/arial.ttf \
    --out out/rfa1-recheck --face-index 0 --font-size 16 --codepoints "0x20..0x7E"
  ```

### 2.12 M237–M240 M1 工具链纯 Node 就绪（producer / wrapper hook / GL 适配器 / 交互套件）

> 本节为 M242 按 `7f37f13` 工作树实读源码与测试整理的**命令就绪说明**，纯 Node、不启动浏览器、不改任何硬门阈值。四件组件均**尚未被真实 M1 测量输入/真实 runner 调用过**：`reports/` 下无 `audit-m1-formal-gate-report/1` 产物，M1 正式窗仍未通过（`09` §7.7 与 `11` §14.39）。

- **M237 M1 正式门报告生产者（`tools/m1/produce-formal-gate-report.mjs`，纯 Node CLI）**：
  - 用法（实读 `USAGE`）：`node tools/m1/produce-formal-gate-report.mjs --outer-meta <path|-> --bundle <path|-> [--environment <path>] [--evidence-layers <path>] [--disclosure <path>] [--generated-at <iso>] [--out <path|->] [--verdict-out <path|->] [--verdict-format json|markdown] [--allow-reports-write] [--help]`。两个 stdin 输入（`-`）至多一个；`--out -` 与 `--verdict-out -` 不能同传；默认 `--out` 为 stdout。
  - 退出码：**0**=产出报告且 M219 evaluator `formalPass=true`；**1**=产出报告但 evaluator REJECT（报告仍按 `--out` 写出，供留档）；**2**=用法/IO/JSON 解析/生产器校验失败或写盘被拒（不落盘）。
  - 输入契约：`--outer-meta` 为干净窗 `outerMeta` 原始 JSON；`--bundle` 为 **`audit-m1-measurement-bundle/1`**（7 段：`coldMount`/`hudL1`/`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll`，可放在顶层或 `bundle.measurements`；可内嵌 `environment`/`evidenceLayers`/`disclosure` 或另传伴随文件，冲突则拒绝）；既有 `reports/mountir|gl-gate|text-pixel-gate|m1/batch-prototype` 报告会以 `bundle-schema-unsupported` 被拒绝。`outerMeta` 现场用 `src/perf-gate/window-validator.mjs` `evaluateCleanWindow` 重验（自报 `windowValid` 无效，非独占锁/失败项非空/任一 check false 均拒绝）。
  - 写盘保护：`--out` / `--verdict-out` 落在 `audit/reports/` 或任意路径含 `reports` 段（大小写不敏感）默认拒绝且零写入，须显式 `--allow-reports-write`；同时拒绝覆盖输入文件与 `--out`/`--verdict-out` 互相冲突。
  - 测试：`node --test "test/m1-gate/*.test.mjs" --test-concurrency=1`（M242 实测 66/66/0/0 exit 0，含 M237 的 `formal-gate-producer.test.mjs` 13 项与 `formal-gate-produce-cli.test.mjs` 9 项；其中 `outputs/...` 类断言全部在系统临时目录或 `out/`，不写 `reports/`）。
- **M238 通用 M1 干净窗 runner hook（`tools/bench-baseline/wrapper.mjs` + `m1-runner-hook.mjs`）**：
  - 新增参数：`--runner-script <path>`（自定义 M1 runner 脚本）、`--runner-args <raw>`（可重复，逐 token 原样透传）、`--runner-args-json <json-string-array>`、`--sample-counts-json <path>`（四块规范键或 M1 场景别名，支持 `{sampleCounts:{...}}` 包装）。非 `--runner-script` 模式传后三者会直接报错；默认 clash-royale 四块基线路径、`PROTOCOL_POLICY`（`thresholdPct=25`、比值 `[0.75,1.25]`、`maxLoadPct=60`、`minSampleCounts` 8/8/16/16）与 `lock-lib.mjs` 零改动。
  - 自定义子进程契约（实读 `m1-runner-hook.mjs` 头注释）：`node <runner-script> <runnerArgs...>`；环境变量 `M1_WRAPPER_RUNNER_JSON_OUT`（结果 JSON 落盘位置）、`M1_WRAPPER_WORK_DIR`、`M1_WRAPPER_RUN_TAG`、`M1_WRAPPER_TOKEN`、`M1_WRAPPER_LOCK_PID`、`M1_WRAPPER_CHROME_LOCK_PATH`、`M1_WRAPPER_TYPORA_ROOT`、`M1_WRAPPER_GAMES_ROOT`、`M1_WRAPPER_RUNNER_SCRIPT`，可选 `M1_WRAPPER_CHROME_PATH`、`M1_WRAPPER_SAMPLE_COUNTS_JSON`；结果 JSON 与 `runner.mjs` 同形（`bare.pageErrorsTotal/lockMissingDuringRunCount/contextsOpenAtEnd/openContextsAfterClose/contextLeakMax/contextTrackingValid/functionalPass`、`loadMetrics.allLoadsOk/maxLoadPctObserved`、`foreignSummary.foreignChromeMax/foreignAccountingConsistent/foreignCheckCount/foreignProcessListFailureCount`、`environment`、`gameCommit`）。缺失字段失败关闭（计数 -1、布尔 false、`maxLoadPctObserved=null`，`m1Hook.resultPresent=false`）。
  - `sampleCounts` 冻结映射（`M1_SAMPLE_COUNT_ALIASES`）：`m1-cold-mount→cold-deck`、`m1-hud-l1-burst→cold-battle`、`m1-scroll-prebaked-backdrop→steady-deck`、`m1-scroll-live-backdrop→steady-battle`；侧车优先于 runner 上报，同源规范键优先于别名；缺失/非法记 0 并写入 `outerMeta.m1Hook.sampleCountsProvenance/sampleCountsMissingBlocks/sampleCountsInvalidEntries/problems`。自定义成功运行 `outerMeta` 增 `runnerKind:'custom-m1'`、`runnerScript`、`runnerArgs`、`m1Hook`；包装器另写诊断 `outerMeta.m1SchemaValidation`（调 M219 `validateM1ReportSchema` 过滤 `outerMeta.*` 错误），不改变冻结 `windowValid` 裁决。
  - **授权提醒**：wrapper 真实运行会建 `.team/chrome.lock` 并在锁内计时/启动浏览器，属正式计时窗，只有任务单明确授权浏览器/正式窗才可执行；`test/bench-baseline/m238-generic-m1-runner-hook.test.mjs` 用 fake-child 与临时目录验证，不启动真浏览器。测试：`node --test "test/bench-baseline/*.test.mjs" --test-concurrency=1`（M242 实测 51/51/0/0 exit 0；其中 M231 的 10s 真实 CPU 探针项在宿主高负载下可能抖动，测试本身不改阈值）。
- **M239 M1 GL 四档证据适配器（`tools/gl-gate/m1-evidence-adapter.mjs`，无 CLI，纯 ESM 模块）**：
  - 导出：`adaptM1GlEvidence(input)`（默认导出同名）、`M1_GL_SCENARIO_CONTRACT`/`M1_GL_SCENARIO_KEYS`/`M1_GL_SCENARIO_TO_EVALUATOR`/`M1_GL_EVALUATOR_TO_SCENARIO`、`M1_GL_EVIDENCE_SCENARIO_FIELDS`、`M1_GL_DRAW_VALUE_BASIS`、`M1_GL_COUNTING_SOURCE_DEFAULT`/`M1_GL_COUNTING_METHOD_DEFAULT`。
  - 输入：`{ scenarios: { battleNoBackdrop | battleTwoBackdrops | scrollPrebakedBackdrop | scrollLiveBackdrop: { off, on, uiPassFrames (或 on.uiPassFrames), overheadSamples (或 overhead) } }, wrapperSelfCheck, windowValid, chromeLockHeld, uiPassDepthBalanced, realGameRun, counting: { source?, method?, threeExcluded: true }, thresholds?, statRule? }`；四档场景键映射到 `evaluateGlGates` 规范键（`battleTwoLiveBackdrop`/`deckScrollPrebaked`/`deckScrollLive`），阈值复用 `GL_GATE_THRESHOLDS`（≤40/≤120/≤45/≤100，只准收紧），别名重复/未知场景 fail-closed。
  - 输出：`glDraw.{battleNoBackdrop,battleTwoBackdrops,scrollPrebakedBackdrop,scrollLiveBackdrop}`（= UI 绘制帧 `glDrawCallsUi` 的 `max(mean,median)`，缺失/非法为 `null` 绝不置 0）、`disclosure.glCounting.{source,threeExcluded,method}`、`glDrawDetails`（含 `uiInstancesDrawnTotal`）、`lossless`/`overhead`（含逐场景门与聚合）、`glGate`、`baseline`、`windowFlags`、`missingScenarios`/`invalidScenarios`/`reasonCodes`/`gateStatus`/`pass`/`formalWindow`/`formalM1GlGateRunOnRealGames`。`pass=true` 需 `realGameRun=true`、四档 GL 门全过、四档严格无损、四档正式开销、wrapper 自检、正式窗旗标、`counting.threeExcluded:true` 显式担保且无缺失/非法/重复证据；只给非真游戏旗标或缺少 Three 排除担保时为 `false`。
  - 测试：`node --test "test/gl-gate/*.test.mjs" --test-concurrency=1`（M242 实测 87 tests / 86 pass / 0 fail / 1 skipped exit 0；1 skip 为 `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in）。**适配器尚未接入任何 mountIR runner；`reports/gl-gate/gl-gate-verify.json` 未改动。**
- **M240 mountIR 公开交互套件（`test/m1-interactions/`，纯 Node）**：
  - 文件：`fixtures.mjs`（shell + 22 张手牌卡 + 5 张手牌命名挂载目标）、`harness.mjs`（真实 `MountDrawPlan` + `ScrollCoordinator` 单 G0 写者桥 + `createPointerRouter` + 显式宿主焦点/键盘控制器）、`cases.mjs`（`CASES`/`CATEGORIES`/`runCase`/`runAllCases`，28 例六类）、`run-suite.mjs`（CLI，`--json <path>` 拒绝写 `reports/`）、`m1-interactions.test.mjs`（6 项 node:test，含两例有牙扰动负控与「无 DOM 全局纯 Node」检查）、`README.md`。
  - 命令：`node --test "test/m1-interactions/*.test.mjs" --test-concurrency=1`（M242 实测 6/6/0/0 exit 0）；`node test/m1-interactions/run-suite.mjs [--json out/m1-interactions.json]`（M242 实测 28/28 passed 100%，negatives 28/28，exit 0）。
  - 边界：纯 Node 组件级公开交互证据，焦点/键盘为宿主控制器（mountIR 本体无焦点模型），不启动浏览器、不占锁槽、不放宽任何硬门、不写 `reports/`；不等于 M1 正式窗或整体硬门通过。

### 2.13 M243 mountIR own-rust 远程浏览器 runner 与 M1 测量 bundle（用法与注意）

> 本节为 M246 按 `b7e5d67` 工作树实读源码/评审记录与 M243 远程运行产物（wt-243 gitignored `audit/out/m243-remote-own-rust/`、`audit/out/m243-r4-remote-own-rust/`）整理的**用法与注意**，纯文档、不启动浏览器、不改任何硬门阈值。M243 的浏览器结果均为腾讯云 Linux **非独占参考窗**（`windowValid=false`），不是 M1 正式窗；cold mount `syncMs` 65–89.1ms 仍 >20ms（`09` §7.8 与 `11` §14.40）。

- **命令（实读 `tools/mountir/run-mountir.mjs` 参数）**：
  - 本地（自备 Playwright/Chrome，占本机 slot、不占 `chrome.lock`）：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/mountir-own-rust`（`--out-dir` 可省略，默认 `audit/out/mountir`，已 gitignored；`--kernel-mode` 取 `prototype`（默认）或 `own-rust`）。
  - 远程参考窗（不占本机 `.team/slots`/`chrome.lock`）：`node tools/mountir/run-mountir.mjs --remote --kernel-mode own-rust --out-dir out/m243-r4-remote-own-rust`；可选 `--host <ssh 别名>`（默认 `audit-tencent`）、`--remote-font <远端字体路径>`、`--keep-remote`（保留远端临时目录排查）。远端在 `audit-with-browser-lock`（flock `/tmp/audit-remote-browser.lock`）内执行 `run-mountir.mjs --remote-linux --kernel-mode own-rust --out-dir "$REMOTE_DIR/out" --tools-node-modules /opt/audit-runner-tools/node_modules`，锁等待 900s、运行超时 600s、ssh 超时 1,620,000ms；远端目录 `/tmp/m243-mountir-XXXX` 默认跑完删除并核对 `verifiedAbsent`。
  - 仅重渲染已有结果：`node tools/mountir/run-mountir.mjs --post-process-only <results.json> --out-dir out/...`（与普通路径一样经 `resolveOutMountirDir` 检查，拒绝 `reports/` 及 dot-segment 目标，除非显式 `--allow-reports-write`）。
- **输出文件**（均在 `--out-dir` 下）：`mountir-results.json`（schema `audit-m35-mountir-results/v2`）、`MOUNTIR-PROTOTYPE-REPORT.md`（own-rust 模式按 kernelMode 渲染 §2A 内核/字体证据与 `syncMs` 口径，不再输出 M35 旧文案）、`mountir-measurement-bundle.json` + `MOUNTIR-MEASUREMENT-BUNDLE.md`（schema `audit-m1-measurement-bundle/1`，M237 可读；非正式窗声明使其被 producer fail-closed 拒绝）、`screenshots/`；远程运行另写 `mountir-remote-run.json`（schema `audit-m243-mountir-remote-run/1`，含 `windowValid` 等全 false、`browserLock` 获取/释放记录、`remoteExitCode`、staged/fetched 字节与 `remoteCleanup`）。**这些产物都在 gitignored `out/` 下，不提交、不手改；`reports/mountir/` 的历史 M35 报告保持不动。**
- **own-rust 页面装载**：`?kernelMode=own-rust&kernelWasm=/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm&fontShaperWasm=/crates/audit-font-shaper/dist/audit_font_shaper.wasm&font=/__mountir-font`；内核/字体 wasm 走同源静态路由（字节与 sha256 对照 committed `crates/*/dist/*.wasm`：layout kernel 当前 **584,723 B `cb125300…53f`**（M285-r2 后；M267-R2 时点为 590,910 B `fe139014…a6e`，R4 时点为 677,514 B `f43bf2e2…7c6`），font shaper 120,527 B `ca83ccb0…669e`），字体由 OS 系统字体只读提供（R4 远端为 DejaVuSans 759,720 B `ae7b7855…7280`，不入库），`textProviderKind=font-shaper-rs`。页面 boot 记录 `ownRustBoot`，冷挂载用 `MountIRKernelBridge.snapshotCounters` 证明 `mountTreeCalls=1`/`auditStepCalls=1`/`kernelBoxCount=241`。
- **`coldMount.frameMs` 保守映射（R4 起，务必按此口径引用）**：`mountir-bundle.mjs` 计算 `coldMount.frameMs.max = max(raw rAF frameMs 样本, 每 DPR 报告峰值, max(DPR1 syncMs, DPR2 syncMs))`，`samples` = raw rAF 样本 + 两个 `syncMs`，`rawRenderOnlyMax`/`rawRenderOnlySamples` 单列保留；`perDpr[*].frameMs.conservativeMax` 同理。`definitions` 与 `evidenceLayers.unverified` 明确 rAF-only 峰值不含同步 mountIR 求解，**M1 冷挂载 ≤20ms 门须以 `syncMs` 为准**。R4 实跑：`coldMount.frameMs.max=89.1ms`（raw render-only 0.5ms；`coldMount.syncMs` DPR1 89.1 / DPR2 67.6ms，取自 `dprEvidence[*].coldMount.coldSyncMs`；报告表 `mountTiming.syncTotalMs` 80.1/66.1ms 是另一字段，勿混用），4 次复跑 `syncMs` DPR1 65.2–80.1 / DPR2 65–74.2ms。M237 evaluator 的 `cold-mount-frame-ms` 门对该值判 fail（threshold-exceeded），**不会**再出现 0.5ms 假通过。
- **bundle 字段与 M237 关系**：只有 `coldMount`、`hudL1` 为实测段；`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 诚实为 `null` 且写入 `unmeasuredSections`；`windowValid`/`exclusiveWindow`/`chromeLockHeld`/`formalWindow`/`formalM1MilestoneGate` 全为 `false`。M237 `produce-formal-gate-report` 会对该 bundle 以 `bundle-window-conflict` fail-closed 拒绝（不产出 `audit-m1-formal-gate-report/1`）；去掉窗口声明后的 7 段 bundle 可被 normalizer 接受、实测字段通过 `validateM1ReportSchema`。**输出目录默认拒写 `reports/`，切勿用 `--allow-reports-write` 把参考窗 bundle 或结果写进 `reports/`；`reports/` 下无任何正式 M1 门报告。**
- **own-rust HUD burst 口径注意**：自有内核导出 `audit_step` 而非 `kernel_step`，所以 `kernel_step` wrapper 探针在 own-rust 页面计数为 0 并不能单独证明；真实证据是 `hudBurst[*].ownKernelEvidence` 控制器计数器（600-burst `deltaDuring600Burst` 全 0、`totalCallsDuring600Burst=0`、`kernelLoaded=true`），wrapper 有牙性由合成 wasm `kernelStepTeeth` 自检（ok=true、delta=1）单独证明。R4 600-burst：每 DPR `l1=1200/l2=0/l3=0`、`patchSlots=2398`、`measureText=0`、`slotJsMs` K=100 中位 0.029/0.033ms（max 0.035/0.053）——均为**非独占参考窗**读数。
- **远程与锁纪律**：`--remote` 只走 ssh `audit-tencent` 的 `audit-with-browser-lock`（一次只开 1 个 Chromium），不创建、不触碰本机 `.team/chrome.lock`/`.team/slots/`；`mountir-remote-run.json` 记 `localChromeLockTouched=false`、`localSlotTouched=false`、`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`。真实远端运行须任务单明确授权浏览器门；纯文档/静态任务不得启动。
- **测试**：`node --test "test/mountir-kernel/*.test.mjs" --test-concurrency=1`（M246 在 `b7e5d67` 实测 **59/59/0/0 exit 0**；含 M243 新增 `run-mountir-own-rust-bundle.test.mjs` 12 项与 `review-r4-regressions.test.mjs` 6 项，覆盖 bundle 诚实性/保守映射/producer 拒绝/`reports/` 写保护/ssh 超时对齐）。**M249 合入后 M251 在 `8129666` 实测 66/66/0/0 exit 0**（M249 +7，见 §2.14）。

### 2.14 M248–M250 cold mount 优化与复测用法注记（编码缓存 / 单遍挂载 / 池复用）

> 本节为 M251 按 `8129666` 工作树实读源码/测试与 wt-250 远程复测产物（gitignored `audit/out/m250-post-opt/`）整理的**用法与注意**，纯文档、不启动浏览器、不改任何硬门阈值。M248/M249 是 M247 拆解后的两步优化；M250 复测仍为腾讯云 Linux **非独占参考窗**（`windowValid=false`），cold mount `syncMs` DPR1 57.8 / DPR2 62.7ms 仍 >20ms（`09` §7.9 与 `11` §14.41）。

- **M248 kernel/lk2 编码缓存（`kernel/session.mjs` + `src/lk2/frame.mjs`）**：
  - `AuditKernelSession` 持有会话级缓存：style key/record（`_styleKeysById`/`_styleRecordsById`）、fontMetricsId（`_fontMetricsIdCache`，上限 `MAX_FONT_METRICS_ID_CACHE=1024`）、text bundle 编码（`_encodedTextById`）、tag UTF-8 字节（`_tagBytesCache`，上限 `MAX_TAG_BYTES_CACHE=512`），以 `_cacheStats`（`styleRecordEncodes`/`fontMetricsIdComputes`/`textBundleEncodes`/`emptyBundleSkips`/`tagEncodes`）计数；无文本/字体/度量输入的节点经 `_internEmptyTextBundle` 复用 8 字节空 bundle 常量（`EMPTY_TEXT_BUNDLE_BYTES = [0,0,0,0,0,0,0,0]`）；回滚（watermark 清理）同步移除 style key/record 缓存。
  - `src/lk2/frame.mjs` 新增 `styleContentKeyNormalized`、`styleFontMetricsCacheKey`、`encodeNormalizedStyleRecord`、`encodeNormalizedTextBundle`；测试断言与规范编码器输出逐字节一致。wire 格式、M110 外部 key 隔离与 M126 槽校验语义不变。
  - **用法提示**：缓存以 session 为生命周期，跨 session 不共享；比较冷/暖时请在同一 session 上做缓存重挂载并确认 `_cacheStats` 无新增编码（M248 回归里 frozen 241-node 缓存重挂载 median 4.58ms，样本 5.65/4.40/4.58，回归预算 <40ms）；`_cacheStats` 与 `_styleRecordsById`/`_encodedTextById` 为诊断内部字段，勿当公开 API 依赖。
- **M249 own-rust 单遍挂载与池复用（`prototypes/mountir/draw-plan.mjs` / `own-kernel-session.mjs` / `own-kernel-bridge.mjs`）**：
  - `MountDrawPlan.mount(instances, { deferPoolPacking: true })` 跳过模板首遍槽打包（旧路径先做 333 次 `_addPoolSlot`，新路径 0 次，由 kernel repack 单遍写入）；repack 缓冲按活槽数分配（`max(slotCount,16)*V_FLOATS`，333 槽时 `pool.slotF32.byteLength = slotCount * V_STRIDE`，不再每次挂载分配/零填充 16384×52 Float32Array=3.25MiB）；稳态复用两块同尺寸缓冲并保留 delta 脏区间。
  - 单遍组件展开/描述符生成：own-rust 全量挂载期间 `bridge.componentExpander` 与 `bridge.getTreeModel` 调用数均为 0；`getTreeModelRef(key)` 返回已存模型引用（权威），`getTreeModel(key)` 仍返回隔离 clone（修改 clone 不渗入存储模型）；`componentRects` 为惰性 getter，首次访问生成并缓存 241 条 rect Map；`normalizeKernelStyle` 快路径与旧参考逐值一致。
  - **用法提示**：`deferPoolPacking` 是 own-rust 全量挂载专用优化选项，普通/增量 `mount` 不传时保持旧路径；M249 断言与旧首遍打包在 mount + style/L1/L2/add/remove 后逐字节一致、布局盒 0px 差，并覆盖暖挂载无回退（deferred median 5.234ms / best 4.747 vs legacy median 7.297ms / best 5.667）。
- **M250 远程参考窗复测（命令与读数注意）**：
  - 命令：`node tools/mountir/run-mountir.mjs --remote --host audit-tencent --kernel-mode own-rust --out-dir out/m250-post-opt`（wt-250 HEAD `8129666`；`REMOTE_RUN_EXIT=0`，`audit-with-browser-lock` 19:20:22–19:22:33 +0800，staged 99 文件 4,720,640 B，远端清理 `verifiedAbsent=true`、残留进程 0，`localChromeLockTouched=false`、`localSlotTouched=false`）。产物均在 gitignored `out/` 下：`mountir-results.json`、`mountir-measurement-bundle.json`、`MOUNTIR-PROTOTYPE-REPORT.md`、`MOUNTIR-MEASUREMENT-BUNDLE.md`、`mountir-remote-run.json`、`screenshots/`；**不提交、不手改**。
  - 读数（非独占参考窗，单位 ms）：`coldSyncMs`（bundle `coldMount.syncMs` 来源）DPR1 **57.8** / DPR2 **62.7**；4 次复跑样本 DPR1 `[53.2, 56.2, 57.7, 60.4]`、DPR2 `[57, 60.6, 62.6, 63.8]`；`mountTiming.syncTotalMs` 56.2 / 60.6、`mountInstancesMs` 54.4 / 58.0（**与 `coldSyncMs` 是不同字段，勿混用**）；bundle 保守 `coldMount.frameMs.max=62.7`（`rawRenderOnlyMax=1.9`，samples 为 10 个 raw rAF 样本 + [57.8, 62.7]）、`perDpr[*].frameMs.conservativeMax=57.8/62.7`；`rowT` 644.1 / 1443.1、`wallToSettled` 811.5 / 2687.1。对比 M243 首轮 67.2/77.0 降 14.0%/18.6%、R4 89.1/67.6 降 35.1%/7.2%，仍 >20ms 门约 2.9–3.1×。
  - 600-burst HUD L1（每 DPR 600 次 `timer`+`elixirValue`）：`kernelStep` wrapper 0（合成 wasm `kernelStepTeeth` ok=true/delta=1）、own-kernel 控制器增量 0（`totalCallsDuring600Burst=0`）、`measureText` 0；`burst600TierCountsDelta` 每 DPR `l1=1200 / l2=0 / l3=0 / patchSlots=2398 / pinnedComponents=0`（`disclosure.tierCounts` 两 DPR 合计 `slotPatch=2400`；每 DPR 1200 = 600 次更新 × 两槽）；`slotJsMs` K=100 中位 0.029 / 0.032ms、max 0.046 / 0.037（14 样本，非隔离页面 `performance.now()` 量化约 0.1ms）。
  - bundle 诚实性：`windowValid`/`exclusiveWindow`/`chromeLockHeld`/`formalWindow`/`formalM1MilestoneGate` 全 `false`；`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 为 `null` 并列入 `unmeasuredSections`；`evidenceLayers` measured 9 / estimatedOrInference 2 / unverified 4。`producedBy` 字符串与 `MOUNTIR-PROTOTYPE-REPORT.md` 标题仍写「M243」（runner/renderer 字符串未随批次改名，属输出文案，不改变数据归属 M250）。**勿把本复测写成 M1 正式窗或达标；正式门仍须本机 `chrome.lock` 干净窗 `windowValid=true` 并产出 `audit-m1-formal-gate-report/1`。**
- **测试**：`node --test "test/kernel/*.test.mjs" "test/lk2/*.test.mjs" --test-concurrency=1`（M251 在 `8129666` 实测 **107/107/0/0 exit 0**，M248 新增 2 文件 6 项）；`node --test "test/mountir-kernel/*.test.mjs" --test-concurrency=1`（**66/66/0/0 exit 0**，M249 新增 `m250-cold-mount-optimization.test.mjs` 7 项）；`node --test test/smoke.test.mjs --test-concurrency=1`（**6/6/0/0 exit 0**）。

---

### 2.15 M252/M258/M259 boot 预热后 own-rust 参考窗用法：本机 Windows Chrome 159 命令与锁纪律、M258 数据、M259 剖析法、M257 远程 relay 注记

> 本节为 M263 按 `4352163` 工作树实读 `tools/mountir/run-mountir.mjs`/`mountir-bundle.mjs`/`boot-prewarm-manifest.mjs` 源码与 wt-257/wt-258 原始产物（gitignored `audit/out/m257-boot-prewarm/`、`audit/out/m258-local-own-rust/`）整理的**用法与注意**，纯文档、不启动浏览器、不改任何硬门阈值。编号说明：`§2.14` 已被 M248–M250 占用，本节顺延为 §2.15（mission 原案写「新增 §2.14」，落档时按现有编号避让）。M257/M258 均为**参考窗**（`windowValid=false`），不是 §3 的 `chrome.lock` 正式计时窗，字段口径以 `06` §2.4 为准（`bootPrewarmMs` 单列不计入门、保守 `max(frameMs, syncMs)`、正式环境固定本机 Windows Chrome 159 + AMD D3D11）。

- **本机参考窗命令（M258 实跑形态，实读 `run-mountir.mjs` 帮助串）**：
  ```bash
  cd /d/Projects2027/lowpoly-game/.tower/worktrees/wt-<N>/audit
  node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m258-local-own-rust
  ```
  - 本地模式默认经 Playwright 拉起本机 Chrome（`CHROME` 环境变量指向 `C:/Program Files/Google/Chrome/Application/chrome.exe` 时 bundle `environment.chrome.executable` 记该路径）；`--kernel-mode own-rust` 传 `?kernelMode=own-rust` + 内核/字体 wasm 同源路由（`kernelWasm=/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`、`fontShaperWasm=/crates/audit-font-shaper/dist/audit_font_shaper.wasm`），`--out-dir` 省略时默认 `audit/out/mountir`；**输出默认拒写已提交 `reports/`**（仅显式 `--allow-reports-write` 可覆盖，本类参考窗**禁止**使用）。
  - 可选：`--host` 仅 `--remote` 用；`--remote-font <path>` 仅远程 own-rust 指定远端字体；`--post-process-only <results.json> --out-dir <dir>` 仅重渲染已有结果（同样拒写 `reports/`）。
- **本机锁/槽纪律（M258 口径，务必照抄）**：
  - 参考窗只占**确定性浏览器 slot**（主根 `.team/slots/slot-audit-mountir-<pid>.lock`，runner 自建并在结束时改名释放为 `released-*.lock`），**不占 `.team/chrome.lock`**：启动前确认主根 `chrome.lock` 不存在、活跃槽数 ≤2 且同执行者只占 1 个；`results.slot` 须记 `chromeLockHeld=false`、`lockScope=local-windows-.team/slots`，`cleanup.slotRelease.released=true` 且其后锁文件不存在（`lockExistsAfterRelease=false`）。释放一律用改名（`Rename-Item`/`fs.renameSync`），**严禁 `Remove-Item` / `fs.unlinkSync` 删锁文件**（§3.4 红线，宿主策略拦截）。
  - **禁止误升格**：slot 参考窗无论环境指纹多么接近正式环境，都不是 `windowValid=true` 正式窗——bundle 必须保持 `windowValid=false`/`exclusiveWindow=false`/`chromeLockHeld=false`/`formalWindow=false`/`formalM1MilestoneGate=false`，`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 诚实 `null`。M1 正式门仍须持 `chrome.lock` 干净窗（§3.3 全条件）并经 M255 适配器 + M237 producer 产出 `audit-m1-formal-gate-report/1`（当前无此产物）。
  - M258 实测环境指纹（bundle `environment` 原始字段直读）：Chrome `159.0.8154.113` headless、GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`、platform `win32`、Playwright `1.65.2`——与 `06` §2.4.2 正式环境一致，但 bundle 无 `fontFingerprint` 字段（未提供正式 manifest 的 `env.fonts[]`/`env.fontFingerprint` 形状；`environment.font.sha256` 有记录）、无 `windowValid` 全字段，故仍只能称「本机正式环境参考窗」。
- **boot 预热披露读法（M252 起，`mountir-bundle.mjs` + `boot-prewarm-manifest.mjs`）**：
  - 计时内 cold mount 从 `mountIR` 调用开始；`coldMount.frameMs.max = max(raw rAF 样本, per-DPR 峰值, syncMs max)` 保持保守口径，`coldMount.syncMs` 与 `perDpr[*].syncMs` 同源，`rowT`/`wallToSettled` 强制同报。`disclosure.bootPrewarm.bootPrewarmMsPerDpr` 与每 DPR `mountTiming.bootPrewarmMs` 同值，`countedInColdMountSyncMs=false`、`includedIn20msGate=false`。
  - boot 只准引擎级一次性初始化（module load、wasm compile/instantiate、FontShaper/字体打开、WebGL context+shader 编译、静态 quad VBO≤32B、1×1 空白纹理与 VAO shell）；GPU 实例缓冲（cap 16384 / 3,407,872 B）、参数纹理与 glyph atlas 一律在首次计时 mountIR 内分配/构建（`gpuInstanceBufferAllocationDeferredFromBoot=true`、`measureTextDuringMountIR.glyphAtlasBake=95`）。证据不完整（缺键/错类型/`forbiddenPerformed` 非空）由 manifest fail-closed 判违规，**不得把缺失值默认填 0**。
  - **M259 裁决红线（`06` §2.4.1 新增注记，勿踩）**：boot 用 inert placeholder 模板预调 `audit_step`（优化 D）与 JS inert-path rehearsal 均属禁止项——`audit_step` 前置与否不看目标是否真实模板，placeholder 同样违规；合法优化只能在计时内做功（去双深拷贝、加速 style 编码、glyph 子集合成，见下）。
- **M258 本机数据表（wt-258 产物直读，单位 ms；主跑 + 复跑样本）**：

  | 指标 | DPR1 | DPR2 |
  |---|---|---|
  | `coldSyncMs`（主跑） | **59.5** | **54.6** |
  | 复跑 `syncMs` 样本（中位；含主跑 syncTotal 口径样本） | [50.3, 58.2, 59.2, 78.1]（59.2） | [52.2, 53.4, 53.5, 58.7]（53.5） |
  | `mountTiming.syncTotalMs` / `mountInstancesMs` | 58.2 / **38.8** | 53.4 / **36.6** |
  | `normalizeMs` / `runtimeAndTemplatePrepMs` | 3.1 / 14.7 | 2.6 / 12.3 |
  | `glyphAtlasBuildMs` + `UploadMs`（95 字符烘焙） | 14.1 + 0.9 | 11.7 + 1.0 |
  | `bootPrewarmMs`（主跑；分项 webgl-shader / module-load / wasm） | **405.1**（234.1 / 159.8 / 3.6） | **120.1**（10.2 / 101.9 / 2.4） |
  | bundle 保守 `coldMount.frameMs.max` | **59.5**（两 DPR max） | — |

  `rowT` 最大 80.3、`wallToSettled` 最大 120.6ms（bundle 级 max，本机 rAF 远快于远程 headless SwiftShader）。600-burst HUD L1 每 DPR `kernelStep=0`、`measureText=0`（burst）、`l1=1200/l2=0/l3=0`、K=100 `slotJsMs` 中位 0.030/0.031ms；`prototypeFunctionalAllPass=true`（36 项）。**读数结论：≤20ms 仍未达标（保守 59.5ms ≈ 2.98×），且为 slot 参考窗非正式窗。** DPR1 boot 405.1ms 的大头是首次 shader 编译（`sharedGpuPipelineInitMsOnceAtPageBoot=234.0` 与 boot 分项同源、属同一工作不同切面计数，**勿相加双计**）；单样本冷编译大头不得外推为常态【估算/推断】。
- **M259 纯 Node 剖析法（后续冷/暖分段照此口径，勿在持锁窗内跑）**：在无浏览器纯 Node 环境用当前 tower-base 代码复现 own-rust `mountInstancesMs` 分段——**fresh process 冷挂载**（新进程首次 `mountIR`/own-kernel mount，含 JS 冷 JIT + wasm 首调 + 首次编码/分配）对比**同页暖挂载**（同进程同 session 内第二次起，缓存/JIT 已热）：M259 实测 fresh 冷中位 **51.49ms** vs 同页暖 **12.62ms**。分段定位：A 双深拷贝（bridge `layoutFull` 的 `cloneModel` 冷残差减法估计约 4.2ms + mirror 再克隆约 0.36ms）、B 首次 `_writeStyleBuffer` 冷 3.71–3.97ms vs 暖 0.03ms（66 styles）、C glyph 95 字符全量烘焙（浏览器侧锚点为 M258 的 14.1/11.7ms）。A/B/C 已立项 M260/M261/M262（在途），预期收益在各自实测前均为【估算/推断】；浏览器逐段占比仍【未证实待验】，纯 Node 分段不得冒充浏览器正式窗分段。
- **M257 远程 relay 注记（出处纪律）**：M257 数据经 `--remote` 在 `audit-tencent` 的 `audit-with-browser-lock`（flock `/tmp/audit-remote-browser.lock`，一次只开 1 个 Chromium）内运行，`localChromeLockTouched=false`/`localSlotTouched=false`，产物经 `mountir-remote-run.json` relay 回 wt-257 gitignored `out/m257-boot-prewarm/`（未入库）。**引用 M257 数字必须注明出处与限定**：「M257 远程 relay（Linux Chromium `140.0.7339.16` SwiftShader 非独占参考窗，主跑 `coldSyncMs` 68.2/79.8ms、复跑中位 67.6/66.9ms，`bootPrewarmMs` 205.1/199.0ms，`windowValid=false`）」；禁止写成正式门结论或与 M258 本机数做无限定 A/B（代码版本、GPU 后端、字体与 Playwright 版本均不同，差值归因【未证实待验】）。远程命令形态（任务单明确授权浏览器门时）：`node tools/mountir/run-mountir.mjs --remote --host audit-tencent --kernel-mode own-rust --out-dir out/m257-boot-prewarm`；纯文档/静态任务禁止启动（含远端）。
- **测试**：`node --test "test/mountir-kernel/m252-boot-prewarm-boundary.test.mjs" "test/mountir-kernel/m252-r2-p1-p2-regressions.test.mjs" --test-concurrency=1`、`node --test "test/m1-gate/visual-evidence-adapter.test.mjs" --test-concurrency=1`、`node --test "test/opt-in/planner-runtime-integration.test.mjs" --test-concurrency=1`、`node --test "test/dom-p0-verify/*.test.mjs" --test-concurrency=1`（M263 在 `4352163` 定向结果见 `11` §14.45）。

### 2.16 M260–M269 组合优化后本机参考窗复测方法（子段口径、wasm 新 sha 与 M264 R2 像素对照；`655051a`）

> 本节为 M271 按 `655051a` 工作树实读源码与 wt-269/wt-264 gitignored 产物整理的**复测方法与口径**，纯文档、不启动浏览器、不改任何硬门阈值。编号说明：`§2.15` 已被 M252–M259 占用，本节顺延为 §2.16。M269/M264 均为**本机 Windows Chrome 159 + AMD D3D11 非独占参考窗**（占 1 个 `.team/slots` slot、不持 `.team/chrome.lock`，`windowValid=false`），不是 §3 的正式计时窗；字段口径以 `06` §2.4 为准。历史快照（§2.7/§2.13 中的 677,514 B/`f43bf2e2…7c6` 为 M71/R4 时点值）保留不回改，描述当前产物时用新值 **590,910 B / `fe139014…a6e`**。

- **当前内核 wasm 基准（M267-R2 后，务必按此核对）**：
  - `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **590,910 B**，SHA-256 **`fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`**（0 import / 23 exports，与旧 677,514 B 产物逐项 identical）；`test/layout-l2-own/hygiene.test.mjs` 严格钉此 size/sha 并断言 ≤590,910 B 预算。FontShaper `dist/audit_font_shaper.wasm` 120,527 B `ca83ccb0…669e` 未变。
  - 改 Rust 源码或 `Cargo.toml` 后必须重编并同提交 `dist/*.wasm`（`audit/AGENTS.md` §2C）：`cargo build --offline --release --target wasm32-unknown-unknown --manifest-path crates/audit-layout-kernel/Cargo.toml` 后拷 `target/wasm32-unknown-unknown/release/audit_layout_kernel.wasm` 覆盖 `dist/`；`register_styles` 的 wire `count` 已在 reserve 前校验（`count ≤ (len−4)/8`，畸形帧返回 PROTOCOL_ERROR 而非 trap/巨额分配，M267-R2），新增按 count 预留的代码必须先确认 count 已由帧长封顶。
  - §2.13 own-rust 页面装载与 §2.7 纯 Node 自检中描述「当前 committed 产物」的字节/sha 已同步为 590,910 B/`fe139014…a6e`；`reports/mountir/mountir-results.json` 仍指旧产物 sha 的历史留档不要手改，报告重跑时由 owner 同步。
- **组合复测命令（M269 实跑形态，实读 runner 参数）**：
  ```bash
  cd /d/Projects2027/lowpoly-game/.tower/worktrees/wt-<N>/audit
  node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m269-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"
  node tools/m1/visual-evidence-capture.mjs --out-dir out/m269-visual-evidence
  ```
  - 两条命令均经 runner 自建确定性 slot（`slot-audit-mountir-<pid>.lock` / `slot-audit-m264-visual-evidence-<pid>.lock`，原子 `wx` 创建）、`finally` 以 `renameSync` 改名释放（`released-*.lock`，`lockExistsAfterRelease=false`），全程不建 `.team/chrome.lock`；跑后核对无残留 `chrome.exe` 进程。**严禁 `Remove-Item`/`unlinkSync` 删锁/槽文件**（§3.4 红线）；纯文档/静态任务禁止启动（含远端）。
  - 产物全在 gitignored `out/`（`mountir-results.json`/`mountir-measurement-bundle.json`/`MOUNTIR-*.md`/`screenshots/` 与视觉臂 `m264-visual-evidence-results.json`/`-input.json`/`M264-VISUAL-EVIDENCE-CAPTURE.md`/`screenshots/dpr{1,2}/`），**不提交、不手改、不写 `reports/`**（runner 默认拒写 `reports/`，勿用 `--allow-reports-write`）。
- **子段口径（`mountTiming` 分段，跨轮对比必须分开读）**：
  - `coldSyncMs`（bundle `coldMount.syncMs` 来源）为冷挂载权威同步值；保守门值 `coldMount.frameMs.max = max(raw rAF, per-DPR 峰值, 两 DPR coldSyncMs)`（§2.13），`syncTotalMs` 是另一字段勿混用。M269 主跑 DPR1 **43.1** / DPR2 **48.9ms**，保守 **48.9**（M258 为 59.5/54.6、保守 59.5）。
  - 分段现行计量把 atlas 与 prep 分开：`runtimeAndTemplatePrepMs`（M269 **6.0/5.9**，M258 14.7/12.3 **含** atlas——跨轮比对须按表分开，不可直接相加比较）、`glyphAtlasBuildMs`（M269 **5.2/4.9**，M258 14.1/11.7）、`normalizeMs`（M269 2.9/3.2，M258 3.1/2.6）、`mountInstancesMs`（M269 **31.4/37.1**，仍为最大分段；M258 38.8/36.6）、`gpuParamUploadMs`/`glyphAtlasUploadMs`/`firstFrameSubmitMs`/`gpuInstanceBufferAllocMs` 单列。单次冷样本噪声仍大（M269 复跑区间 DPR1 41.3–49.8 / DPR2 42.9–47.6），判 delta 应用复跑中位而非首样本；各优化单项归因标【估算/推断】，无同窗 A/B 插桩不得写成因果定论。
  - 浏览器内子分段（`drawPlan.mount`/`_expandComponentList`/`bridge.layoutFull` 的 buildModel/`_runCanonicalFull`/`audit_step`/wrap、`mirror`、pool sync、glyph atlas 子步）**仍无浏览器实测**【未证实待验】——M259/M266 分段均为纯 Node 口径，引用时必须标明；M270 子分段插桩在途，落地前不得以 Node 分段冒充浏览器分段。
- **glyph 子集披露读法（M262 起）**：`glyphAtlasSubsetBake=true` 时 `initialSubset/subsetThisMount` 为首挂实际使用字数（M269 全场景 **11/95**）、`lazyBakeTotal/supplementalThisMount` 为运行期新字形增量（M269 均为 **0**，是真零非缺报——本场景文本仅需 11 字）；`measureTextDuringMountIR` 中烘字计数与残差须按 R2 记账读（`raw − mountBake − lazyDelta`，`glyphAtlasAccountingConsistent=false` 即 fail-closed）。GL 子上传（逐格 `texSubImage2D`，`mountir.mjs` scratch canvas 路径）在 M269 以 `glyphAtlasUploadMs` 0.4/0.5ms 实测；逐次 `texSubImage2DCalls` 总数 results 未落键【未证实待验】，勿以耗时反推次数当实测。
- **M264 R2 像素对照读法（视觉臂复跑判据）**：复跑 `visual-evidence-capture` 后须与 M264 R2 逐字对照（同环境同 runner）：`box maxDelta=0.01437`（双 DPR，compared 196）、`vsChrome` DPR1 `0.02738/1400/4.5/0.5067` / DPR2 `0.03206/10648/4.5/0.5335`、`irVsOld` `11608/46316` + `maxDelta=133`。**逐字相同才可写「未引入像素/行为变化」**；`vsChrome` 的 golden 为 runner 自建 DOM 镜像（`goldenKind:'dom-mirror'` 公开披露），**不是 official golden 语料**，其超限含镜像文本布局近似（CSS-flex Consolas bold vs preset 字形几何 + arial 度量），不得读成纯引擎差距或正式门结论；适配器 `ok=true` 仅表示三臂采全且形状合法，超限值 `pass=false` 照实输出。
- **boot 预热读法（M252/M258/M269 口径）**：`bootPrewarmMs` 单列不计入 20ms 门、首页单样本含模块图/着色器冷编译大头（如 M269 DPR1 首页 909.8ms、DPR2 138.2ms），**不可与 M258 首页 405.1/120.1ms 直接比**【估算/推断】；wasm compile/instantiate 在 boot 内仅约 3.3ms 且 `wasmInstantiateCallsDuringMountIR=0`，M267 的 Node 侧冷首调收益在浏览器侧不可与 JS 冷启分开【未证实待验】；`forbiddenPerformed=[]` 与 feature 边界证据须逐 DPR 核对。
- **测试**：`node --test "test/mountir-kernel/m260-double-clone-elimination.test.mjs" "test/mountir-kernel/m262-glyph-atlas-subset.test.mjs" "test/mountir-kernel/m262-r2-regressions.test.mjs" "test/mountir-kernel/m268-normalize-cold.test.mjs" --test-concurrency=1`、`node --test "test/kernel/fast-style-encode.test.mjs" --test-concurrency=1`、`node --test "test/m1-gate/visual-evidence-capture.test.mjs" --test-concurrency=1`、`node --test "test/layout-l2-own/hygiene.test.mjs" --test-concurrency=1`（M271 在 `655051a` 定向与全量结果见 `11` §14.46–§14.48）。

### 2.17 M270 子段口径与解读、M272 validate-once 用法、M275 wx shim/build 用法与 M265 M2 runner 用法（`5b03fb6`）

> 本节为 M280 按 `5b03fb6` 工作树实读源码与 wt-270/wt-265/wt-275 gitignored 产物整理的**子段读法与三条新链路用法**，纯文档、不启动浏览器、不改任何硬门阈值。编号说明：`§2.16` 已被 M260–M269 组合复测占用，本节顺延为 §2.17。M270 为**本机 Windows Chrome 159 + AMD D3D11 非独占参考窗**（占 1 个 `.team/slots` slot、不持 `.team/chrome.lock`，`windowValid=false`）；M265 为**远端 `audit-tencent` 非独占参考采集**（`audit-with-browser-lock` 内，不碰本机锁/槽）；两者都不是 §3 的正式计时窗，字段口径以 `06` §2.4 为准。历史快照（§2.7/§2.13 中的 677,514 B/`f43bf2e2…7c6` 为 M71/R4 时点值）保留不回改，描述当前产物时用 **590,910 B / `fe139014…a6e`**。

- **M270 子段字段与读法（`mountTiming.subSegmentsMs`，bundle 与 `mountTiming` 内嵌同值双写）**：
  - 结构：`subSegmentsMs = { source:'mountir.m270-sub-segments', timer:'performance.now()', overheadMsPerCall, overheadNote, controller:{...}, bridge:{...}, glyphAtlas:{...} }`；`controller.bridge` 与顶层 `bridge` 为同一桥段对象双写（controller 视角与 bridge 视角互引），对账时以一份为准、勿双计。三组子段均为**仅计量**：插桩不改变挂载行为与任何门判定既有字段（R2 已专门去自污染：`getImageData` 探针删除、`performance.now()` 开销估计移至 boot 并进程缓存）。
  - `controller` 子段：`totalMs` ≈ `mountInstancesMs`（DPR1 41.0 vs 41.1，0.1ms 级计时边界差）；内含 `drawPlanMountMs`、`expandComponentListMs`、`bridgeLayoutFullMs`、`mirrorSyncMs`、`poolSyncMs`（其中 `applyKernelDrawListMs` 为其内子段，另有 `poolSyncExcludingApplyMs` 派生值）、`otherMs`（残差）、`poolStatDrawItemCount`（本场景 333）。求和恒等式按「`poolSync` 含 `apply`、其余并列」读，勿把 `poolSyncExcludingApplyMs` 再加进 `totalMs`。
  - `bridge` 子段（即 `bridgeLayoutFull` 内层）：`totalMs`（27.3/20.9）与 `controller.bridgeLayoutFullMs`（27.5/21.1）差 0.2ms 为计时取边差，对账以 `bridgeLayoutFullMs` 为 coldSync 口径子段；内层 `mountTreeMs` 为主干，其下 `buildModelMs` 与 `runCanonicalFullMs` 并列（`runCanonicalFull` 再含 `buildFullRecordsMs`/`writeStyleBufferMs`/`writeBuffersToWasmMs`/`auditStepMs`），`toLayoutModelMs`/`describeMs`/`wrapMs`/`cloneMs` 与 `mountTreeMs` 并列构成 `totalMs`。**`commitMs` 与 `sessionOtherMs` 是派生残差**（`_commitModel`+`_makeResult`+未计时部分 / canonical-full 未拆部分），源码已显式标注，引用时必须带「残差」二字，不得当独立实测子段，负值守卫由测试钉住。
  - `glyphAtlas` 子段：`totalMs` 与外层 `glyphAtlasBuildMs` 同值（6.0/5.0）；`getImageDataMs` 为**文档化恒 0**（R2 删除探针后烘焙路径从不回读像素，该键保留仅为形状兼容，读 0 不得写成「实测回读 0ms」）；`measureTextMs`/`fillTextMs` 为 bake 内子步。foreign（非 own-rust）session 的 `runCanonicalFullMs` 恒 0 是哨兵不是实测 0。
  - 计时开销披露：`overheadMsPerCall`（DPR1 0.00095ms / DPR2 0.00055ms，2000 次循环每页一次、boot 窗测得）**不从子段值中扣除**，子段值含每边界开销；总量级 <0.01ms 可忽略，但引用「插桩开销」时只能引该披露值，不得另估。
  - 跨轮解读（M270 vs M269）：M269 主跑 `coldSyncMs` 43.1/48.9，M270 主跑 `syncTotalMs` 52.9/44.1（bundle `syncMs` 54.3/45.4）——两轮均为单主跑 + 复跑样本且机器负载窗不同，**差值不得读成回归或改善的确证**；可比锚点是复跑分布（M270 DPR1 `[42.8, 52.9, 53, 53.6]`、DPR2 `[44.1, 51.9, 63.3, 72.9]`）与子段内最大头是否同位（两轮最大段均为 mount/bridge 链）。判优化 delta 仍按 §2.16：用复跑中位、无同窗 A/B 的单项归因标【估算/推断】。
  - 复跑命令（M270 实跑形态）：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m270-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`（runner 自建 slot、rename 释放、不持 `chrome.lock`，产物只写 gitignored `out/`，禁写 `reports/`，细则见 §2.16）。
- **M272 validate-once 用法（`src/ir-loader`，M268 finding 的后续闭合）**：
  - 创建：`createValidatedContext(arrayBufferOrUint8Array, options)` 做一次整包校验并返回不透明 token（WeakMap 绑定、不可伪造）；无 token 时 `validatePackage`/`openTemplatePackage`/`openTemplateDescriptors` 继续每次全量校验，行为不变。
  - 复用：三入口均接受 `{ validatedContext: token }` 跳过重复整包校验（冷路径省下逐模板重校验，M268 只做到 selected-template 侧、整包校验仍逐次的残差即由此消除）。输出与错误契约与 fresh open 逐字节一致（canonical sha + 错误文本钉值）。
  - **R3 绑定纪律（必须遵守）**：带 token 时 source 必须与建上下文时字节完全一致（buffer 身份 + `byteOffset` + `byteLength`），不一致抛 `TypeError`（含 null/undefined source）；`expected*`/`expectedVersion` 等校验形选项在 token 路径按 fresh-open 同一错误文本对已解析容器头复核——token 不能绕过调用方在 open 时仍声明的校验要求。**创建后严禁原地篡改源字节**：token 路径信任创建时校验结果，视图仍别名源 buffer，篡改会污染后续结果（fresh open 则重读字节）。
  - runtime 侧：`normalizeTemplateDescriptor` 快路径（删 scratch、直接校验）无新公共 API，调用方无需改动；回归齿为结构计数（一次 heavy normalize 只构造 5 个默认视图）而非计时比值，误改回 scratch 路径会确定性红（50 构造）。
- **M275 wx shim 与 wx-build 用法（`src/platform/wx/` + `tools/wx-build/`，层级恒 `L1-static-host-shim`）**：
  - shim 入口：`import { createWxEnv, installWxEnv } from './src/platform/wx/index.mjs'`（另导出 `wx-entry` 的 launcher/`installMiniGameEntry` 等）；`WX_ENV_IMPLEMENTED_APIS`（27 项，含 `__audit_listApis` 自查枚举）与 `WX_ENV_UNSUPPORTED_APIS`（89 项 fail-closed 拒绝面）均为冻结枚举常量，新增/移除 API 必须同步枚举并补的行为测试，任何未实现 API 调用抛 `WxShimUnsupportedError`（码 `WX_SHIM_UNSUPPORTED_API`）——**不得静默 no-op 冒充已支持**。`measureText` 为文档化近似（无真实字体整形），引用文本宽度数字时必须标注。
  - 构建：`node tools/wx-build/build-wx.mjs --ir <path.air1>` 或 `--templates <dir>` 或 `--synthetic`（三模式恰一，互斥且缺一报错）、`--out <dir>`（可选，默认 `out/wx-build/`；提供时须为专用子目录，见下条守卫）、`--game <id>`、`--appid <id>`；产物为迷你小游戏形态（launcher IIFE 调 `wx.loadSubpackage`、主包 `game.json`/`project.config.json`/`game.js` + 分包内 AIR1 `.bin`），并可接 `tools/wx-package-gate/check-wx-package.mjs` 做 L1 静态字节门校验（冒烟产物已实测 PASS，该层级不等于 L3/L4）。
  - **`--out` 破坏性清理守卫（R2，硬纪律）**：`outDir` 等于 cwd / 文件系统根 / cwd 祖先 / 任一模板输入本身或祖先时直接拒收（`WX_BUILD_INVALID_OUT_DIR`）exit 2；既有非空目录无 `wx-build.marker.json` 标记时拒绝写入（需清空或显式 `--force`），清理只刷新已知生成项（`game.json`/`project.config.json`/`game.js`/`games/`）且未知文件在 `--force` 下保留。全部 AIR1 先校验通过才写入（失败不落半成品 outDir）。**禁止用 `--out .`/`--out ..` 或指向输入目录的路径跑构建。**
- **M265 M2 runner 用法与远端锁纪律（`tools/m2/run-m2-dual.mjs`，审计侧参考采集，非正式门）**：
  - 命令：`node tools/m2/run-m2-dual.mjs [--games clash-royale,boxhead] [--out-dir out/m265-m2-dom-p0] [--games-root <dir>] [--ignore-rects] [--step-timeout-ms 20000]`（参数全名实读 runner 头注释）。默认双游：clash-royale 15 步、boxhead 20 步声明式轨迹；`--ignore-rects` 仅剔除几何比较项（run5 未跑该口径，见证据节）。
  - **执行机纪律**：runner **永不在本机启动浏览器**——Chromium 只在 `audit-tencent`（`ssh audit-tencent`，BatchMode）执行，整程在远端 `audit-with-browser-lock`（`AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900`）内串行，后台锁计时窗内禁止并发启动第二个远端双跑；远端临时目录 `mktemp -d`、`finally` 清理，游戏 `site/` 树只读拷入远端临时目录，本机不建 `.team/chrome.lock`、不占 `.team/slots`（远端锁与本机锁隔离，审计 `AGENTS.md` §5A.3）。无 token 打印/落盘；ssh 只走别名免密，私钥缺失报 Chief 不改密码登录。
  - 产物：gitignored `out/m265-m2-dom-p0/` 下 `m2-dom-p0-results.json`（`m2-dom-p0/1`：`stats` + 逐游 `gameResults` 的 `nativeDeterministic`/`bridgeMatchesNative`/`determinismDiffs`/`agreementDiffs`/`failedSteps`/`pageErrors`/`bridgeInstall`）+ `M2-DUAL-RUN-REPORT.md` + `raw-traces.json`；runner **永不写 `reports/`**，产物不提交。
  - 判读（与 `11` §14.50 一致）：`bridgeInstalled` 须 `status=installed && ok=true && bridgeStats 非空` 才可计一致（R2 诚实裁决，未安装 ≠ 一致）；`flowDeterministic`/`flowAgreeing`（步骤流转层）与快照级 `nativeDeterministic`/`bridgeMatchesNative`（含几何/文本/attrs 层）分开读，前者全过后者全负时结论是「流转一致、状态快照不一致」，不得压成单一通过率；`pageErrors` 为 Playwright 通道三臂计数（native/native-again/bridge 分列），与 `consoleErrors` 分开。
  - 已知环境坑（run2 实测）：远端临时目录文件清单必须与 worker 全部 `import` 一致（R2 新增 `bridge-verdict.mjs` 时整包漏拷曾致 `ERR_MODULE_NOT_FOUND` exit 1），runner 负控测试已钉「清单完备」；新增 `tools/m2/*.mjs` 文件必须同步打包清单并跑 `test/m2`。
- **M276 报告重生成用法（`tools/wx-evidence-prep` + `tools/wx-package-gate`）**：
  - 清单重生成：`node tools/wx-evidence-prep/check-wx-evidence.mjs [--out <dir>] [--games-root <dir>] [--real-collection-dir <dir>]`（schema `wx-evidence-prep/2`）；真合集静态门由 `--real-collection-dir` 指向真合集目录实测，清单缺失或非 `wx-manifest-attributed` 时 fail-closed exit 2（R2），记入 `realCollectionStaticGate`（层级 `L1-static-bytes`）。
  - 矩阵重生成：`node tools/wx-package-gate/run-matrix.mjs` 输出 9 款 Web site 试算（`wx-package-matrix/2`，层级 `L1-static-web-site-trial`）+ 内嵌 `wx-m3-gonogo-template/1` 空模板。**两份报告的手工改数一律禁止**（报告头明示 script-computed），改口径只能改工具后重生成；`switch-lab` 试算 FAIL 是工具页视角结论，与 9 款合集门无关。
- **测试（M280 在 `5b03fb6` 实跑，日志均在 gitignored `out/`）**：`node --test "test/mountir-kernel/m270-mount-sub-segments.test.mjs" --test-concurrency=1`、`node --test "test/ir-loader/m272-cold-validate.test.mjs" "test/runtime/m272-normalize-fastpath.test.mjs" --test-concurrency=1`、`node --test "test/platform-wx/*.test.mjs" --test-concurrency=1`、`node --test "test/m2/*.test.mjs" --test-concurrency=1`、`node --test "test/wx-evidence-prep/*.test.mjs" "test/wx-package-gate/*.test.mjs" --test-concurrency=1`（各 mission 时点独立定向数与本批全量数见 `11` §14.49–§14.51；Windows 上给 `node --test` 传目录名会被当模块解析失败，须展开为 `*.test.mjs` glob 或显式文件列表）。

### 2.18 M270–M283 参考窗口径汇总、M281 M2 runner 9 款用法与 M283 视觉证据状态（`944bce3`）

> 本节为 M284 按 `944bce3` 工作树实读源码与 wt-282/wt-283/wt-281 gitignored 产物整理的**跨轮参考窗口径汇总、三项新用法与视觉证据现状**，纯文档、不启动浏览器、不改任何硬门阈值。编号说明：`§2.17` 已被 M270–M276 占用，本节顺延为 §2.18。M282/M283 均为**本机 Windows Chrome 159 + AMD D3D11 非独占参考窗**（占 1 个 `.team/slots` slot、不持 `.team/chrome.lock`，`windowValid=false`）；M281 为**远端 `audit-tencent` 非独占参考采集**（`audit-with-browser-lock` 内，不碰本机锁/槽）；三者都不是 §3 的正式计时窗，字段口径以 `06` §2.4 为准。历史快照（677,514 B/`f43bf2e2…7c6`）保留不回改，描述当前产物时用 **590,910 B / `fe139014…a6e`**。

- **参考窗口径汇总（M270–M283，判读冷挂载与像素 delta 时逐行对表）**：空间顺序（本机非独占参考窗，`windowValid=false`）：M258 `coldSync` 59.5/54.6（保守 59.5）→ M269 43.1/48.9（保守 48.9）→ M270 54.3/45.4（保守 54.3，复跑重叠、不得判回归）→ M282 48.1/47.4（保守 48.1，复跑中位 46.5/47.4——按 M282 原报告标注；按其披露的 4 个样本算术中位为 45.5/46.65）。**当前参考值为 M282 的保守 48.1ms（≈2.4× 门值）**；判 delta 必须看复跑中位与分布，单主跑差（跨轮 ±数 ms）不得写成因果。子段锚点（M282，DPR1/DPR2）：`bridgeLayoutFull` 22.5/22.9 为最大段（内 `auditStep` 9.2/9.4 —— wasm `audit_step` 本体 M277/M278/M279/M272 均未改，browser 侧与 M270 的 9.9/9.1 同量级；`buildModel` 4.3/4.6、`toLayoutModel` 2.9/2.5）、`drawPlanMount` 5.4/5.3（M278 后）、`poolSync` 6.3/5.9、`atlas` 5.8/5.1（M279 configure-once 后，`measureText` 4.3/4.1 仍为 bake 大头——首 ctx 冷字体解析未被 M279 消除）、`normalizeMs` 2.8/3.0（M272 后）。子段大于复跑噪声的单项才可谈方向，无同窗 A/B 的归因恒标【估算/推断】；`commitMs`/`sessionOtherMs` 仍为派生残差（§2.17）。
- **M1 视觉证据状态（M283 后，参考窗限定）**：`box` 双轮 PASS（`maxDelta=0.01437`、compared 196、排除 glyph 137 + DOM 文本容器 38）；`irVsOld` 自 M283 起双 DPR `deltaGt4=0`/`maxDelta=0` **PASS**（修复前 11608/46316+`maxDelta=133`）；`vsChrome`（金标 `goldenKind:'dom-mirror'`，**不是 official golden**）**仅 `paint` 过门**（M283 后 DPR1 0.00307 / DPR2 0.00337 ≤0.005），`blob` 75/379（门 ≤16）、`ink` 4.5（门 ≤0.5）、`inkMass` 0.415/0.392（门 ≤0.15）仍 fail——残差大头为 mirror 文字近似（CSS-flex Consolas bold vs preset 字形几何 + arial 度量），正式 M1 `vsChrome` 门须官方 golden 语料在 `windowValid=true` 正式窗复测【未证实待验】。`run-mountir` bundle 的 `box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 仍为诚实 `null`（由单独 `visual-evidence-capture` runner 补三臂），GL 四档与含 backdrop `drawMs` 未测。
- **M277/M278/M279 纯 Node 优化的引用纪律**：三批均为输出逐字节等价的分配/拷贝消减（M277 `buildModel`/canonical JS 侧、M278 drawPlan 原地写、M279 atlas configure-once/去重/scratch 复用），浏览器收益**只引用 M282 参考窗的同口径对照**（`bridgeLayoutFull` 27.5/21.1→22.5/22.9、`drawPlanMount` 6.7/5.4→5.4/5.3、`atlas` 6.0/5.0→5.8/5.1、`normalize` 2.8/4.0→2.8/3.0），纯 Node 侧中位数字（M277 冷总 −7.8%、M278 legacy 冷 −41%、M279 fake-DOM −47%）不得外推为浏览器百分比；M279 的浏览器 `measureText` 大头（冷字体解析）未被消除，仅批间重复配置与 no-op 成本被去除。M279 R2 修复的懒烘 scratch 作用域 bug 已在 M282 真浏览器 `updateSlot('7'/'12')` 路径验证（残差 0、`boxesOk=true`），但逐次 `texSubImage2DCalls` 仍未落 results（缺口 follow-up）。
- **M281 M2 runner 9 款用法更新（`tools/m2/run-m2-dual.mjs`，在 §2.17 两款口径之上扩展）**：
  - 命令：`node tools/m2/run-m2-dual.mjs [--games <id,...>] [--out-dir out/m281-sweep2] [--games-root <dir>] [--ignore-rects] [--step-timeout-ms 8000（源码默认 20000，8000 为 run2 实跑值）]`。默认扫 9 款（clash-royale/boxhead/metro-dash/fruit-ninja/brick-breaker/crossy-road/flippy-knife/sheep-sheep/random-dice），远端预算 1800s；远端锁纪律、mktemp 清理、永不写 `reports/`、逐臂 fault isolation 与增量落盘沿 §2.17（远端 `audit-with-browser-lock` 内串行、后台锁窗内禁止并发第二个双跑）。run1 曾因 900s 上限截断 exit 1（保留作失败证据，已由上限/增量落盘修复）。
  - 逐游轨迹要点（源码直读 `trajectories.mjs`）：clash `pause`/`resume` 用 Escape（两按钮实测不可见）、`quit-to-title` 用 force；boxhead `resume`/`quit`/`confirm` 用 force；其余 7 款为最小确定性轨迹 + `genericState` 探针；random-dice 6 步至 `menu-again` 回菜单断言（选择器 `.screen.difficulty .panel > button.ghost:last-child`，R3 收紧后未经浏览器验证，静态核对唯一性）。全臂同失败的轨迹步（clash quit、fruit sound、crossy tutorial、sheep view/pause）如实保留在轨迹中、不得删除掩盖。
  - `bridge-install` 写回机制：fresh 节点显式 style 属性文本写回（不用 per-property `setProperty`，避免 CSSOM 重序列化）；handled reconcile 后用捕获的原生 setter 把同一 html 解析进 detached twin 并按结构位置拷贝字面 style（twin-literal 拷贝）；游戏侧 `el.style.setProperty` 不拦截。clash `--detail-rarity` 修复后两臂同为字面 `--detail-rarity:#7fa8c9`。
  - **live 口径（R2 收窄后，逐游必读）**：`GAME_LIVE_FIELDS` 按 gameId 声明，默认取已扫游戏并集；sweep2 重算得 `liveFieldNames=[battleState.timerText, hudState.timeText]`——仅计时文本类字段移入 `snapshot.live` 报告展示、不参与一致性比对；`zombiesText` 回归参与比对（收窄前曾误入 live），`genericState` 无 live 条目。未知 gameId 调 `getGameLiveFields`/`unionLiveProbeFields` 抛 `Unsupported M2 game`（R3），不再静默 `{}`。报告头须披露 `liveFieldNames` 与 `ignoreRects`，引用一致率时必须连同 live 口径一起引。
  - 判读与完成度语义：`bridgeInstalled` 9/9 + 全臂 `pageErrors 0` 为巡检子项达成；严格口径（`ignoreRects=false` 含 rect）`bridgeMatched 5/9`、`nativeDeterministic 4/9`。崩溃/零步骤臂记 `missingArms`（`summarizePageErrors`），`allPageErrorsZero` 须完成臂全覆盖才可为真；抓取优先 `raw.json`、失败回退 `.arms/<game>__<arm>.json` 逐臂合并（`mergeArmFiles`，R3）。`--ignore-rects` 口径未跑【未证实待验】，不得与严格口径择优混引；flow 层与快照层分开读同 §2.17。
- **测试**：`node --test "test/mountir-kernel/m277-cold-path-equality.test.mjs" "test/mountir-kernel/m278-drawplan-cold.test.mjs" "test/mountir-kernel/m279-atlas-bake.test.mjs" "test/mountir-kernel/m283-progress-fill.test.mjs" --test-concurrency=1`、`node --test "test/m2/*.test.mjs" --test-concurrency=1`（本批定向数与全量数见 `11` §14.52–§14.54；复跑 M282/M283 视觉臂命令形态见 §2.16）。


### 2.19 M283–M289 参考窗口径更新、wx-build `--appid`/`--wasm`/`--font` 用法与 L3 登录前提、当前 kernel wasm 584,723 B（`2ff181d`）

> 本节为 M290 按 `2ff181d` 工作树实读源码与 wt-289/wt-287/wt-288/wt-286 gitignored 产物整理的**参考窗口径续表、wx-build 新参数用法与 L3 前提**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.18` 已被 M277–M283 占用，本节顺延为 §2.19。M289 为**本机 Windows Chrome 159 + AMD D3D11 非独占参考窗**（占 1 个 `.team/slots` slot、不持 `.team/chrome.lock`，`windowValid=false`）；M288 L3 为**本机微信开发者工具模拟器**（非计时窗）；两者都不是 §3 的正式计时窗，字段口径以 `06` §2.4 为准。历史快照（677,514 B/`f43bf2e2…7c6` 为 M71 时点值、590,910 B/`fe139014…a6e` 为 M267-R2 时点值）保留不回改，描述当前产物时用 **584,723 B / `cb125300…53f`**（M285-r2 后）。

- **参考窗口径续表（M282→M289，判读冷挂载 delta 时逐行对表）**：本机非独占参考窗 `coldSyncMs`（DPR1/DPR2，保守 = 两者 max）：M269 43.1/48.9（保守 48.9）→ M270 54.3/45.4（保守 54.3）→ M282 48.1/47.4（保守 48.1，复跑中位 46.5/47.4 按其原报告标注）→ **M289 50.4/44.5（保守 50.4，复跑中位 47.7/42.9；复跑样本 DPR1 `[41.4,43.6,47.7,49.1]`、DPR2 `[41.1,41.5,42.9,49.1]`）**。M289 主跑保守值较 M282 小升、复跑中位双 DPR 均降，单主跑差在跨轮噪声内【估算/推断】，**≤20ms 仍未达标（保守 50.4 ≈2.5×）**；判 delta 必须看复跑中位与分布。子段锚点（M289，DPR1/DPR2）：`bridgeLayoutFull` 26.4/19.6（M282 22.5/22.9；内 `auditStep` 11.6/8.0 对 M282 的 9.2/9.4——单样本噪声大，M285 hasher 的浏览器侧冷首调收益**未在本窗单独证**【未证实待验】；`buildModel` 5.1/3.9）、`drawPlanMount` 5.3/5.7（M282 5.4/5.3，持平）、`poolSync` 4.4/5.1（M282 6.3/5.9）且 **`poolSyncExcludingApplyMs` 1.1/1.2**（M282 3.1/2.6——M287 纯 Node 优化在浏览器路径的方向性证据，单样本）、`atlas` 6.7/5.6（M282 5.8/5.1，噪声内）、`normalizeMs` 2.9/3.0（M282 2.8/3.0）。`bootPrewarmMs` 仍单列不计入 20ms 门（M289 首页 DPR1 931.3/DPR2 123.2，单样本含模块图/着色器冷编译，不得跨轮直比）。复跑命令与锁纪律沿 §2.16（确定性 slot、`renameSync` 释放、产物只写 gitignored `out/`、拒写 `reports/`）。
- **像素三臂现状（M283 后不变，M289 复核逐字相同）**：`box` PASS（`maxDelta=0.01437`、compared 196）；`irVsOld` 双 DPR `deltaGt4=0`/`maxDelta=0` PASS；`vsChrome`（金标 `goldenKind:'dom-mirror'`，**不是 official golden**）仅 `paint` 过门（0.00307/0.00337 ≤0.005），`blob` 75/379（门 ≤16）、`ink` 4.5（门 ≤0.5）、`inkMass` 0.4147/0.3921（门 ≤0.15）仍 fail。M285/M287 组合在 M289 窗**无任何像素/行为变化**（逐字相同才可下此结论；本窗已满足）。正式 M1 `vsChrome` 门须官方 golden 语料在 `windowValid=true` 正式窗复测【未证实待验】。
- **M287 poolSync 用法注记（引用纪律）**：优化在 `own-kernel-session.mjs`（`_writeCompRectFast` + per-comp 计划缓存 + 内联几何 + 统一 drawItem 形状），`applyKernelDrawList` 本体仍在 `draw-plan.mjs` 未动。纯 Node 同脚本中位（冷 `poolSync` 14.83→6.72、`poolSyncExcludingApplyMs` 6.53→2.27、暖 `poolSync` 3.92→2.07）只作纯 Node 口径引用，浏览器侧只引 M289 子段（`poolSyncExcludingApplyMs` 3.1/2.6→1.1/1.2）；池字节/盒/drawItem 逐字节一致由 `test/mountir-kernel/m287-poolsync-cold.test.mjs`（4 项）钉住，改该路径须保留 sha256 等价断言。
- **当前 kernel wasm 基准（M285-r2 后，务必按此核对）**：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **584,723 B**，SHA-256 **`cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`**（0 import / 23 exports；590,910 B/`fe139014…a6e` 为 M267-R2 时点值、677,514 B/`f43bf2e2…7c6` 为 M71 时点值）；`test/layout-l2-own/hygiene.test.mjs` 严格钉此 size/sha 并断言 ≤584,723 B 预算。FontShaper `dist/audit_font_shaper.wasm` 120,527 B `ca83ccb0…669e` 未变。`[profile.release]` 维持 `opt-level=3`+`codegen-units=1`+`strip=true`+`lto=true`；M285 把 crate 内生产 `HashMap`/`HashSet` 换 `FxHasher`（membership-only/lookup-only 不变式，`Eq` 裁决尾随 NUL 碰撞），`touched Liftoff codesize 662,480→645,952 B`（241 节点 FULL，−2.5%，纯 Node/构建口径）。改 Rust 源码或 `Cargo.toml`/`Cargo.lock` 后必须重编并同提交 `dist/`（`audit/AGENTS.md` §2C），且 hygiene 钉值须同步更新（不得只改代码不改钉或反之）。
- **wx-build 模拟器兼容用法（`tools/wx-build/build-wx.mjs`，M288 后；参数实读 `usageText`/`parseBuildWxArgs`）**：
  - 命令形态：`node tools/wx-build/build-wx.mjs --ir <path.air1> [--game <id>] [--out <dir>] [--appid <id>] [--wasm <host.wasm[.br]> [--wasm-out <pkg.wasm[.br]>]] [--font <host.ttf> [--font-out <pkg.ttf>]] [--force]`（另有 `--templates`/`--synthetic` 形态沿 §2.17；退出码 0 ok / 1 构建或包门失败 / 2 用法或输入错误）。直调 options：`wasmSource`/`fontSource` 为**宿主文件路径**（构建时拷入包），`wasmUrl`/`fontPath` 为**包内目标路径**（供探针使用），`appId` 对应 `--appid`，`workers` 对应 options.workers（无 CLI flag）。
  - **`--appid`（L3 前提，必读）**：逐字注入 `project.config.json` 的 `appid`；无 `--appid` 时保持占位 `audit-wx-build` 且**绝不伪造真实 appid**。占位值在模拟器打开时被以 `APPID_ERROR` 拒绝——**L3 模拟器运行须注入真实小游戏测试 appid**（`--appid` 或事后改写 out 副本），凭据不得落盘入仓。登录会话过期同样报 `APPID_ERROR`（「需要重新登录」，M288 R2 复跑实测阻塞，见下），须先在开发者工具内重新登录再复跑。
  - **`workers` 默认已删**：`game.json` 永不写空 `workers:""`（模拟器 code `10009` 拒绝，M286 B2）；仅 `options.workers` 为非空字符串或非空字符串数组时写键，`''`/`null` 省略、`[]`/空白串/含空串数组显式拒绝（`WX_BUILD_INVALID_WORKERS`）。
  - **`--wasm`/`--font`（宿主拷入）**：`--wasm <host.wasm[.br]>` 把宿主文件拷入包（缺省包路径 = basename，`--wasm-out` 覆盖）；`--font <host.ttf>` 同理（缺省包路径 `fonts/<basename>`，`--font-out` 覆盖）。包目标路径在 `planWxBuild` 阶段校验（clean/写文件**之前**，非法值不清空旧产物）：拒绝 `..`/`.` 段、前导 `/`、盘符/scheme 前缀、空段、尾随空格/点段、Windows 保留设备名段（`con/prn/aux/nul/com[1-9]/lpt[1-9]`）、非法字符，以及与生成条目冲突的保留目标（`game.json`/`project.config.json`/`game.js`/`wx-build.marker.json`/`games/**`，大小写不敏感，copy 与 declared-only 两模式共用）。缺失宿主文件写前拒绝（`WX_BUILD_ASSET_NOT_FOUND`）；仅声明 `wasmUrl`/`fontPath` 无宿主源时，该路径须在构建前已存在于 outDir，否则拒绝（`WX_BUILD_ASSET_NOT_IN_PACKAGE`）。**引用纪律：`--wasm`/`--font` 的值是本机宿主路径，不得把含真机凭据/私有资产的宿主路径写进入库文档或脚本默认值。**
  - **启动器 L3 探针读法**：生成的 `game.js` 在 `loadSubpackage` 成功后跑内联探针，每项一行 `[audit-wx-build] ...` 结构化日志（`subpackage loaded` / `air1 sections=N bytes=M pool=ok poolCount=K` / `probe wasm ...` / `probe loadFont ...` / `probe canvas2d ok measure=...`），永不抛错；`wx-entry` 的 `runL3Probe(name, options)` 为同契约 Node 可测版（`options.wasmUrl`/`options.fontPath` 门控，`wx.loadFont` 仅在 `fontPath` 显式给出时调用、失效路径报 `invalid`）。无对应资产时只打 `probe wasm skipped` / `probe loadFont skipped: no font asset in package`（R2 P2-3，消除 R1 的模拟器 ENOENT `[error]` 行）。Node 侧构建回执恒为 `PASS (L1-static-file-bytes-only; L3/L4 not verified)`——**探针代码存在 ≠ L3 已验**，L3 证据须以模拟器 console 留痕为准（层级标注 `[证据层级:L3-模拟器]`）。
- **M3/L3 状态与复跑前提（M286/M288 后）**：M286 确诊开发者工具 `2.02.0`（基础库 `3.18.3`）可无人化冒烟（wechatide CLI、`open_project_window` liteMode、`simulator_refresh`、`get_simulator_console` 过滤、`simulator_screenshot`、关窗）；M288 R1 以注入测试 appid 的 `out/m288-l3` 实测 `subpackage loaded` + `air1 sections=2 bytes=168 pool=ok poolCount=1` + `canvas2d ok`（`EV-PKG-01` L3 覆盖、`EV-CANVAS2D-01` 部分探针），该轮未带 wasm 资产（`probe wasm skipped`）、`loadFont` 为 R1 无条件调用留下的 ENOENT `[error]`（R2 已门控）。**R2 后复跑因登录过期阻塞**（`get_simulator_console` 返回 `APPID_ERROR`），R2/R3 的拷贝/门控/保留目标拒绝**未在模拟器内重跑**【未证实待验】。复跑清单：① 开发者工具重新登录并以 `--appid <真实测试号>` 重打带 `--wasm`/`--font` 资产的包到 gitignored `out/`；② `open_project_window`(liteMode) → `simulator_refresh` → `get_simulator_console` 按 `[audit-wx-build]` 前缀过滤取证（`RET_NOT_EXISTS` 等已知噪声按 `docs/07` 口径标注，不得删行掩盖）；③ 核对 `probe wasm instantiate ok`（带导出名清单）与 `probe loadFont family=...` 真实调用行后回填 EV-WASM-01/EV-FONT-01；④ 截图留档后 `close_project_window`。无 L4 主张（真机流畅另行验证）。M2 状态本批不变（§2.18：严格一致 5/9、原生确定 4/9、`pageErrors 0` 子项 9/9），本节不重复。
- **测试**：`node --test "test/mountir-kernel/m287-poolsync-cold.test.mjs" "test/layout-l2-own/hygiene.test.mjs" --test-concurrency=1`、`node --test "test/platform-wx/*.test.mjs" "test/wx-package-gate/*.test.mjs" "test/wx-ir-audit/*.test.mjs" --test-concurrency=1`、`node tools/wx-ir-audit/check-wx-sources.mjs src/platform/wx tools/wx-build`（本批定向数与全量数见 `11` §14.55–§14.57；复跑 M289 参考窗命令形态见 §2.16）。

### 2.20 M291/M298/M300 冷路径与披露口、M302 pr-gate 路径、M296 L4 探针/矩阵用法（`04f9425`）

> 本节为 M304 按 `04f9425` 工作树实读源码整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.19` 已被 M283–M289 占用，本节顺延为 §2.20。历史快照（677,514 B/`f43bf2e2…7c6` 为 M71 时点值、590,910 B/`fe139014…a6e` 为 M267-R2 时点值、105,858 B 为 M72 时点值）保留不回改，描述当前产物时用 **584,723 B / `cb125300…53f`** 与 FontShaper **120,527 B / `ca83ccb0…669e`**（M285 后，本批未变）。

- **M291 `applyKernelDrawList` 注记（引用纪律）**：优化在 `prototypes/mountir/draw-plan.mjs` 的 `applyKernelDrawList` 本体（M287 时点其本体明确在 scope 外，本批正面触及）：fill/ring/gradient/glyph 标量快写器（非标量形状回退原对象式写器）、平坦分组、去分配 binding 重建、直连差异 run 脏扫描（含 shrink 尾合并修正）；R2 修评审 P2-1/P2-2/P2-3、R3 保持 width/height 溢出 `RangeError` 并钉标量 glyph `aux0`。等价证据为 `test/mountir-kernel/m291-applykerneldrawlist.test.mjs`（4 个顶层 `test()`：与导出 `pack*` 全 kind 逐字节一致、非标量回退牙齿、交错/逆序分组槽序且池/盒 sha256 一致（含冷/暖挂载与 `kernel-clean`）、原始脏队列与旧 `mergeDirtyRanges` 逐条目一致（含随机 grow/shrink/equal 例））。**纯 Node 口径**；浏览器参考窗/正式窗的 apply 子段未在本批重测【未证实待验】，不得写成冷挂载已达 ≤20ms。改该路径须保留池字节/盒 sha256 等价断言（与 §2.19 的 M287 纪律同级）。
- **M298 `validatedContext` 复用注记**：`prototypes/mountir/air1-loader-adapter.mjs` 按 `(buffer, byteOffset, byteLength)` 以 `WeakMap` 缓存 M272 `validatedContext`（上限 8 区间、失败不缓存），使 decode→normalize 链同区间只校验一次；克隆/子区间/异 buffer 恒 fresh。R2 后 token 路径错误信息与 fresh `openTemplateDescriptors` 逐字一致（composite-label 不再被前缀替换改写）。证据为 `test/mountir-kernel/m298-validated-context.test.mjs`（5 项，含 fresh-process 冷链计时牙齿）。信任边界与 M272 同口径：同一区间字节原地变异不在契约内（源码注释明示），不得外推为免校验。纯 Node 证据。
- **M300 计数披露口（`tools/mountir/`）**：`run-mountir.mjs` 以原型探针记 `texSubImage2DCalls`（`texSubImage2DCallsFromDelta`：缺失/不可读/负值记 `null`、实测 0 保留，页面侧同口径「缺测恒 `null`、绝不伪造」）与页面 API `glyphAtlasState.lazyBakedGlyphCount`（冷挂载总量、real-AIR1 窗口增量+总量；R2 修初版永不记录的假断言）；`mountir-bundle.mjs` 以 `optionalNonNegativeInteger` fail-closed 映射每 DPR 的 `texSubImage2DCalls`/`glyphAtlasLazyBakedGlyphCount`（legacy 结果恒 `null` 且不注入行，畸形值落 `null` 不抛错）；`render-report.mjs` 渲染 cold/realAir1 对应行，旧已提交报告保持逐字节不变。证据为 `test/mountir/m300-texsubimage-disclosure.test.mjs`（8 项）。**本批无浏览器实测数字回填**：M279 逐次 `texSubImage2D` 计数仍待参考窗/正式窗重跑【未证实待验】，引用 M300 时只可写「披露口已打通、缺测诚实 `null`」。
- **M302 pr-gate 路径（与 §9.1.2 对齐）**：`.github/workflows/pr-gate.yml` 的触发路径已补根级 `README.md`、`AGENTS.md`（连同既有 `src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`kernel/**`、`docs/**`、`reports/**`）；纯根文档-only PR（PR #76/M299 即此形态）同样触发 `scope-guard` + `directed-tests`（无映射走 smoke），仅扩大触发面、不放宽判定。回归为 `test/pr-gate/workflow-paths.test.mjs`（2 项）。
- **M296 L4 探针/矩阵用法（`tools/m3/`，参数实读 `parseCheckL4Args`）**：
  - `node tools/m3/check-l4.mjs template [--devices <d1,d2>] [--wechat <v>] [--sdk <v1,v2>] [--out <sheet.json>]`：生成空验收表（设备×微信版本×基础库笛卡尔积 × 7 项恒 `pending`/`unverified`/`evidence=null`，**永不预填真机结论**）；三维均可缺省，缺省维回落单点占位 `unfilled-device`/`unfilled-wechat`/`unfilled-sdk` 保持三维结构（`buildL4DeviceMatrix` 源码），故 `--devices`/`--sdk` 并非必填。未知/重复 flag、缺值均 fail-closed（`exitCode=2`）。
  - `node tools/m3/check-l4.mjs validate <sheet.json> [--probe-log <log>]`：结构校验（`validateL4DeviceMatrix`：精确覆盖、status/verdict 一致、汇总与矩阵交叉核对、parsed 标记使 `null`/`false` JSON 亦判 INVALID）；带 `--probe-log` 时额外核对日志行覆盖（`[audit-wx-l4-probe] probe=<section> status=ok`）。重复维度 `exit 2`；FBO 纹理读回在探针侧真实绑定后读回（r2），降级路径 r3 收紧。
  - 探针本体 `runL4Probe(wx, {log})`（`l4-probe.mjs`，`audit-wx-l4-probe/1`）输出 7 节结构化行（`system`/`capsule`/`text`/`gl`/`texture`/`jsvm`/`image`）+ 摘要（`summarizeForLog` 收敛不可序列化值）；矩阵本体 `buildL4DeviceMatrix`/`validateL4DeviceMatrix`/`summarizeL4DeviceMatrix`（`device-matrix.mjs`，`wx-m3-l4-device-matrix/1`，7 项 `EV-SYS-01`/`EV-CAP-01`/`EV-WEBGL2-01`/`EV-TEXT-01`/`EV-JSVM-01`/`EV-IMG-01`/`EV-GLSTATE-01`）。
  - **引用纪律**：探针在 wx-env shim 下的单测（`test/m3/` 三文件 21 项）只证明纯函数/结构契约；**7 项恒 pending，无模拟器/真机回填**，不得写成 L4 通过或 EV-* 已覆盖（`docs/07` 四层口径不变）。本节不重复 §2.19 的 L3 复跑清单。
- **测试**：`node --test "test/mountir-kernel/m291-applykerneldrawlist.test.mjs" "test/mountir-kernel/m298-validated-context.test.mjs" "test/mountir/m300-texsubimage-disclosure.test.mjs" "test/pr-gate/workflow-paths.test.mjs" "test/m3/*.test.mjs" --test-concurrency=1`（本批定向数与全量三跑口径见 `11` §14.58；参考窗命令形态见 §2.16/§2.19）。

### 2.21 M297 镜像几何、M306 新 wasm 基准、M305 冷路径、M307 图集、M301 settle 与 M303/M308 参考窗判读纪律（`594a60c`）

> 本节为 M309 按 `594a60c` 工作树实读源码与 wt-297/301/303/305/307/308 产物整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.20` 已被 M291–M296 占用，本节顺延为 §2.21。历史快照（584,723 B/`cb125300…53f` 为 M285 时点、573,656 B/`992c595b…` 为 M306-R1 已证伪中间值、677,514 B、590,910 B 与 105,858 B 为更早时点）保留不回改，描述当前产物时用 **575,947 B / `fd143c86…ac82`** 与 FontShaper **120,527 B / `ca83ccb0…669e`**（M306 后）。

- **当前 kernel wasm 基准（M306-r2 后，务必按此核对）**：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **575,947 B**，SHA-256 **`fd143c86aa9666c49234cb3a0b72f6bcdbee43669343a4e98b526f9721b6ac82`**（exports 23 / imports 0；攻坚细节见下 M306）。`test/layout-l2-own/hygiene.test.mjs` 精确等值钉 575,947 B（`assert.equal(byteLength, 575947)`）+ sha 钉 `fd143c86…`，预算 ≤584,723 B（`assert.ok(byteLength <= 584723, 'wasm size budget 584723 exceeded')`）；`font-signature-parity.test.mjs`（2 项）钉住 f64 解析坑位回归（7 评审用例经 `kernel/session` `mountTree`，R1 产物 status=2 红、终版绿）。改 Rust 源码或 `Cargo.toml`/`Cargo.lock` 后必须重编并同提交 `dist/`（`audit/AGENTS.md` §2C），且 hygiene 钉值须同步更新（不得只改代码不改钉或反之；同理不得把已证伪的 573,656 B 写回钉值）。`[profile.release]` 维持 `opt-level=3`+`codegen-units=1`+`strip=true`+`lto=true` 不变。
- **M306 touched 收缩手法（`crates/audit-layout-kernel/src/`，引用纪律）**：`layout/flex.rs` `gridAutoFlow` 用 ASCII 大小写不敏感比较替代整串 `to_lowercase()`，删 Unicode lowercase 链；`lib.rs`/`layout/mod.rs`/`v2_template.rs` 把 `input`/`layout`/`style`/`v2_template` 与 v1 JSON-oracle 入口（`run`/`run_nodes`/`run_nodes_cached`、`font_*_style_json`）收窄为 `pub(crate)`，不可达 serde_json `Value` 路径被 DCE（文件 −1,446 B，exports 不变）；`style.rs` 新增 `contains_sub` 字节窗搜索替代生产站点 `str::contains(&str)` 的 `StrSearcher` 单态化；`layout/grid.rs` track_min 后缀剥离循环替代 `trim_end_matches`。**R1 坑位（已修，勿复现）**：`fs_parse_number` 直接 `parse::<f32>()` 会使 Rust `fontMetricsId` 与 JS `Number(s)`+`Math.fround`（f64 中间量）双重舍入不一致（`oblique 0.3turn` 等 7 例），r2 已恢复 `Option<f64>` 解析。touched Liftoff 180→171 函数（bodysizes 298,840→292,359 B）为 **R1 时点测量**，r2 的 +2,291 B 文件差未重测——引用 touched 数字必须带「R1 时点」限定。验证：`cargo test --offline --locked`（在 crate 目录）+ `node --test "test/kernel/*.test.mjs" "test/layout-l2-own/*.test.mjs" "test/mountir-kernel/*.test.mjs" --test-concurrency=1`。
- **M305 冷 JS 路径注记（引用纪律）**：优化在 `kernel/session.mjs`（`_buildModelFromDescriptor` 别名直读替代逐节点 `pickField` 键数组、`normalizeBundleForNode` 零输入快路径、单遍 `_writeStyleBuffer` 记录收集、预分配 `_buildFullRecords`）与 `prototypes/mountir/own-kernel-bridge.mjs`（提升 `textProvider`/`rootPx`、`visitedKeys` 并入 `byKey`、文本路由单次 `String()`、内联 box-shorthand 格式化）；R3（`95859fb`）改懒文本转换。等价证据为 `test/mountir-kernel/m305-cold-js-path.test.mjs`（11 项 canonical 逐字节等价 + 别名快路径牙齿 + 错误契约）。**纯 Node 口径**：fresh-process 冷中位（wt-305 `out/m305-before.log`→`m305-after1b.log`，n=9）`buildModel` 15.94→6.78、`toLayout` 16.80→7.30、`writeStyleBuffer` 11.25→5.03、`syncTotal` 172.34→79.31ms（含负载漂移，只作 Node 口径）；浏览器侧以 M308 子段为旁证（§下），不得直接相加写成浏览器收益。改该路径须保留 canonical 等价断言。
- **M297 DOM-mirror 几何与 M307 图集（`tools/m1/visual-evidence-capture.mjs` + `prototypes/mountir/text-atlas.mjs`，判读纪律）**：镜像文本现按 preset 槽位几何逐字绝对定位（`computeTextSlotGeometry`，与图集同源 advance），不可见文本盒（`overflow:hidden` 祖先全裁剪）排除并披露（`fully-clipped` 行），页面内基线校准对齐图集 quad 基线 `startY + (ATLAS_CELL_H/2 + ATLAS_FONT_SIZE*0.35)*scale`。M307 后图集参数为 `ATLAS_FONT_SIZE=48`、`ATLAS_CELL_W=32`（`48*2/3`）、`ATLAS_CELL_H=72`（`48*3/2`）、95 字形 16 列 × 6 行、图集 **512×432**（原 24px：格 16×36、图集 256×216）；改图集参数须同步 `visual-evidence-capture.mjs` 的基线公式（已参数化为 `ATLAS_FONT_SIZE*0.35`，勿再写死 `24*0.35`）与 `test/mountir-kernel/m307-atlas-resolution.test.mjs`（4 项）。参考窗判读（`windowValid=false`、dom-mirror 非 official golden）：M297 后 `vsChrome` `paint` 过门、`blob` 7/49、`ink` 0.685/1.414、`inkMass` 0.217/0.299；M307 后 DPR1 `ink` 0.377/`inkMass` 0.089 双过、DPR2 `ink` 1.002 仍红、`inkMass` 0.148 压线过、`blob` 49 不变仍红，`irVsOld` 双 DPR 0/0、`box` PASS 不变。DPR2 `inkMass` 最差两行 `hud:leftCrownText` 1.148、`hud:rightCrownText` 1.136（DPR1 最差同两行 1.089/1.058；`card-1:levelText` 1.118 与 `card-6`/`card-7` 并列为 card-* 16px 行最高之一、`card-0` 1.104 约第 8–9 位）。**`blob=49` 定位**：DPR2 两块 49px 连通域（设备 [473,1505,10,13] 与 [473,1522,10,13]、CSS x≈241.5）即 `elixirBar` 进度填充右缘（24+290×0.75=241.5 分数边缘 + 半径 8 圆角）AA 覆盖差，与文字/图集无关（DPR1 同处 7px），故 M307 图集改动不影响 `blob`。复跑命令形态沿 §2.16（1 slot、rename 释放、产物只写 gitignored `out/`，如 `node tools/m1/visual-evidence-capture.mjs --out-dir out/m307-visual-evidence`）。
- **M303/M308 参考窗判读纪律（负载污染判定，本节新增）**：本机非独占参考窗判读前必须先看主机并发负载——M303 四跑（wt-303 `out/m303-local-own-rust*`）与他方 `node --test` 全量同窗，DPR1 复跑中位在 54.4–231.4ms 间散布 4×，**整批墙钟/子段差一律作无效窗处理**（只保留非计时类结论：M300 新键 `texSubImage2DCalls` 冷挂载 DPR1=1/DPR2=1（`hudBurst`=6、`scroll`=1）、real-AIR1=3/3，`glyphAtlasLazyBakedGlyphCount` 懒增量 3/总量 3（`glyphAtlasLazyBakeMeasureTextCallsTotal`=3、`glyphAtlasAccountingConsistent=true`）已在真实浏览器内验证非 null，此类计数结论不受墙钟污染影响）。M308（wt-308 `out/m308-run1-backup` + `m308-local-own-rust`，安静窗双独立进程）分跑分口径：run1 `coldSyncMs` 49.7/44.5、`syncTotalMs` 48.1/43.1、复跑中位 44.1/46.8；run2 `coldSyncMs` 48.2/47.0、`syncTotalMs` 46.7/45.6、复跑中位 46.7/46.4；保守取两跑 `coldSyncMs` max 49.7ms（非主跑 `syncTotalMs` max 48.1）与 M289 的 50.4 同量级——跨轮 2 跑样本只许下「仍 ≈2.4× 门、子段同量级」结论，`auditStep` 9.3（M289 11.6）、`buildModel` 4.5（M289 5.1）等单样本小降不得写成因果收益【估算/推断】。复跑命令：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/<job>-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`（1 slot、不持 `chrome.lock`、`renameSync` 释放、产物只写 gitignored `out/`、拒写 `reports/`；跑前记录他方 node 进程数/CPU，明显并发负载时稍候或整批作无效窗标注）。
- **M301 M2 settle 用法（`tools/m2/`，参数实读）**：
  - `tools/m2/settle-wait.mjs`：`SETTLE_WAIT_MS=3500`（共享截止，有限动画 await `finished` 双趟 + 双 rAF，无限动画 seek 相位锚点后仅快照期间 pause）、`SETTLE_EVALUATE_MS=SETTLE_WAIT_MS+500`（外层 evaluate 预算，两值须同改）；`settleWaitInPage(timeoutMs)` 为纯负载荷（页内求值、零 Node 闭包），回执含 `timedOut`/`timedOutCount`——内部截止回退必须在 worker 日志可见（R1 P2-3），只看外层 `withStepTimeout` FAIL 行不得判「已 settle」。
  - `tools/m2/remote-worker.mjs` 每步快照前对称 settle（三臂同口径）；`tools/m2/run-m2-dual.mjs --step-timeout-ms 8000` 为 sweep 调用形态（远端 `audit-tencent` + `audit-with-browser-lock`，本地不启浏览器、产物写 gitignored `out/`、不写 `reports/`）。`trajectories.mjs`：metro 已收口开局后 HUD 文本采样步（菜单轨迹）、clash 退场键序为暂停模态可见路径（`pause -> resume -> pause-again -> quit-visible -> title`，遮挡选择器不得直点）。
  - **结果判读**：M301 后远端双跑总览逐字相同——`bridgeInstalled` 9/9、全部臂 `pageErrors` 0、`nativeDeterministic` 7/9、`bridgeMatched` 7/9；仍红 `clash-royale`（首步 `rect.y` 0.08px 级亚像素抖，settle 未消除，解析守卫为零容差 analytic 口径不得放宽凑绿）与 `random-dice`（菜单演示对局随机浮字层，属 B 项裁决、未做）。引用时须写「远端参考采集非正式门、7/9 未达 9/9」。
- **测试**：`node --test "test/layout-l2-own/*.test.mjs" "test/mountir-kernel/m305-cold-js-path.test.mjs" "test/mountir-kernel/m307-atlas-resolution.test.mjs" "test/m1-gate/*.test.mjs" "test/m2/*.test.mjs" --test-concurrency=1`（本批定向数与全量复跑口径见 `11` §14.59；参考窗命令形态见 §2.16/§2.21）。

### 2.22 M311 懒增长、M312 盒吸附、M314 新 wasm 基准、M315 基线吸附与 M313/M316 参考窗判读纪律（`216d2c6`）

> 本节为 M317 按 `216d2c6` 工作树实读源码与 wt-311/312/313/315 产物整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.21` 已被 M297–M308 占用，本节顺延为 §2.22。历史快照（575,947 B/`fd143c86…ac82` 为 M306 时点、565,141 B 为 M314-R1 已证伪中间值、584,723 B/`cb125300…53f` 为 M285 时点、573,656 B 为 M306-R1 已证伪中间值）保留不回改，描述当前产物时用 **565,236 B / `223ba4bb…7866`** 与 FontShaper **120,527 B / `ca83ccb0…669e`**（M314 后）。

- **当前 kernel wasm 基准（M314-r2 后，务必按此核对）**：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **565,236 B**，SHA-256 **`223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`**（exports 23 / imports 0）。`test/layout-l2-own/hygiene.test.mjs` 精确等值钉 565236 B + sha 钉 `223ba4bb…`，预算 ≤584,723 B 不变；`font-signature-parity.test.mjs` 现 3 项（M306-r2 的 7 例 f64 解析 + M314-r2 的 7 例 feature 条目，R1 产物上红、终版绿）。改 Rust 源码或 `Cargo.toml`/`Cargo.lock` 后必须重编并同提交 `dist/`（`audit/AGENTS.md` §2C），且 hygiene 钉值须同步更新（不得只改代码不改钉或反之；不得把已证伪的 565,141 B 写回钉值）。`[profile.release]` 维持 `opt-level=3`+`codegen-units=1`+`strip=true`+`lto=true` 不变。
- **M314 touched 收缩手法与 R1 坑位（`crates/audit-layout-kernel/src/`，引用纪律）**：`compiled_style` 删可达 `format!`/`write!`/整数 Display（`style::push_u32_dec`、`key_value_string`、`fs_i64_to_string`）使 `core::fmt` 脱离 touched 集；字体子解析器 `#[inline(never)]` + 空/默认短路使默认样式不编译子路径；`field_index` 改对排序后 `FIELD_SORT_ORDER` 的二分搜索；`from_typed_entries` extras 分支抽 `#[inline(never)]` 助手；`style::contains_sub` 加 `#[inline(never)]`、`resolved` 仅首字节 c/C/m/M 才探 `math_function`；`grid`/`audit_abi` 手工拼字符串避 `format!`；`SessionTree::with_capacity` + `store_session` 预尺寸、删冗余 `sort_unstable`。**R1 坑位（已修，勿复现）**：`fs_push_feature_rep` 以 `=` 拼 `fontFeatureSettings` 条目（`tnum=1`）破坏 Rust↔JS `FontSignature` 键一致性（基准为 `tag + ' ' + value`），每个带 feature 条目的样式整树 `PROTOCOL_ERROR`；r2 恢复手工单空格拼接（`=` 仅留 7 个 key=value extras）。touched 同 harness 172→152 函数、bodysizes 293,896→260,668 B、codesizes 775,888→696,456 B（−10.2%）为 R1 时点测量（R2 的 +95 B 文件差未重测）——引用 touched 数字必须带「R1 时点」限定。验证：`cargo test --offline --locked`（在 crate 目录）+ `node --test "test/kernel/*.test.mjs" "test/layout-l2-own/*.test.mjs" "test/mountir-kernel/*.test.mjs" --test-concurrency=1`。
- **M311 draw-plan 懒增长注记（引用纪律）**：优化在 `prototypes/mountir/draw-plan.mjs`（构造懒分配池 `slotF32`/`packedF32`、脏队列起步 8192 按需翻倍、defer 文本 scratch 延至首写；逻辑容量 16384 与槽序映射仍全尺寸）；R2 补 `packedF32` 重绑同步（kernel 增长路径）与内联脏扫描越限牙齿。等价证据为 `test/mountir-kernel/m311-cold-js-round2.test.mjs`（11 项：旧尺寸参照臂 vs 优化臂池字节/bindings/boxes/segments/dirty ranges 逐项一致，含 legacy/defer 双挂载、`updateSlot` burst、重绑增长）。**分配量口径（【代码实证】）**：`slotF32`/`packedF32` **851968→26624 floats**（16384×52→512×52）、dirty **524288→8192 项**（M311 R2 评审算术复核）。**冷时间引用纪律（【估算/推断】，不可归因）**：fresh-process 冷中位（wt-311 `out/m311/`，n=7）`before.log`（02:30）→`after.log`（02:33）`drawPlanMount` 16.67→6.24、`poolSync` 8.29→3.37 仅作原始日志记录；同目录 `before2.log`（02:33，与 `after.log` 同分钟）中位 `drawPlanMount` **7.76**、`syncTotalMs` **49.59**、`auditStep` **11.93**、`poolSync` **3.84**，与 after（6.24/41.15/10.39/3.37）接近——before 两批自身差（16.67 vs 7.76）超 before→after 差，墙钟含主机/JIT 漂移。M311 R2 评审已撤回 -19.6% 归因（冷时间单项 delta 不可归因、Node 仅约 -4% 噪声量级），**不得再以 `drawPlanMount`/`poolSync` 纯 Node 对账作 JS 段收益结论**；浏览器侧以 M313/M316 为准（M313 保守 48.8、M316 保守 46.1，均与 M308 同量级、仍 ≈2.3–2.4× 门），不得直接相加写成浏览器收益。改该路径须保留参照臂等价断言。
- **M312 盒吸附与 M315 基线吸附（`prototypes/mountir/shaders.mjs` + `text-atlas.mjs`/`draw-plan.mjs`，判读纪律）**：M312 顶点着色器对非 glyph（primMode 5 豁免）且 linear 恒等的轴对齐盒四边半入吸附整数 CSS px（`floor(v + 0.5)`，SDF 盒与 quad 共用吸附几何）；DOM 镜像 progress fill 继承 preset 圆角（elixirBar 8px、rarityBar 3.5px）。M315 图集显式整数烘焙基线 `ATLAS_RASTER_BASELINE = 53`（设计值 52.8 保留），`glyphQuadBaselineOffset(quadH) = ((53−0.5)/(72−1))×quadH`，`computeTextSlotGeometry` 新增整数 `baselineY = Math.round(designBaseline)` 且 `startY + offset(quadH) === baselineY` 精确成立（`quadH` 至多吸收 1 CSS px）；`snapKernelGlyphItem` 使 own-rust 项与原型 quad 同几何；DOM 镜像以分数 `designBaseline` 为校准目标（`baselineY` 仅作吸附目标，勿混用）。参考窗判读（`windowValid=false`、dom-mirror 非 official golden）：M312 后 `blob` 7/49→0/0、`paint` 0/0、`ink` 0.377/1.002 与 `inkMass` 0.089/0.148 与 M307 逐字相同；M315 后 DPR1 `ink` 0.337/`inkMass` 0.069、DPR2 `ink` 0.517（超门 0.017）/`inkMass` 0.135，`paint`/`blob` 0/0、`box`/`irVsOld` 不变。复跑命令形态沿 §2.16（1 slot、rename 释放、产物只写 gitignored `out/`，如 `node tools/m1/visual-evidence-capture.mjs --out-dir out/m315-visual-evidence`）。改图集/基线参数须同步 `test/mountir-kernel/m315-baseline-snap.test.mjs`（5 项）与 `m307-atlas-resolution.test.mjs` 口径。
- **M313/M316 参考窗判读纪律（安静窗同量级判定）**：M313（wt-313 两独立进程，wasm 575,947 B）`coldSyncMs` run1 45.0/45.5、run2 48.8/47.3，与 M308 保守 49.7 同量级——跨轮 2 跑只许下「仍 ≈2.4× 门、子段同量级、M312 无回归」结论，`drawPlanMount` 6.2/6.5、`auditStep` 8.6/8.4 的单样本差不得写成因果收益【估算/推断】。**M316 其后已 `merged`（四项均勾选；落笔时点 03:2x +0800 尚为 `active` 在途）**：wt-316 直读 run1（19:24:32Z，wasm 565,236 B，`windowValid=false`）`coldSyncMs` **42.2/40.4**、`auditStepMs` **7.4/6.9**；run2b（19:27:08Z）**46.1/43.8**、**7.7/7.9**；run2（19:25:27Z）被他方负载污染 **104.3/104.9**（`auditStep` 16.7/16.9）剔除。两跑保守 max **46.1ms** 与 M313 保守 48.8 同量级、仍 ≈2.3× 门——M314 的浏览器 `auditStep` 冷首调收益经复测仍未成可辨识下降【报告实测·参考窗】，M315 对冷挂载无可辨识回归；正式窗未复测，≤20ms 门不变。复测命令沿 §2.21（`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/<job>-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`，1 slot、不持 `chrome.lock`、产物只写 gitignored `out/`、跑前记录他方 node 负载）。**M310 其后已 `completed`（4/4 勾选，DONE `f79f693` 为 wt-310 本地提交、tower tip `3ed73bf` 为其重放——Chief 已对账【代码实证（本批复算）】：两补丁 sha256 同为 `38cc90c2e1d41b92a0cfa0c99a99c2fe8909cfa65a4c8b7ca4c1a766fc5d9aba`、PR #93 tip `68f56dd` 的 tree 与 tower-base `3ed73bf:audit` 子树同为 `edbd131a75341d19051f4cc1fc4146c3e4d5d7ce`，差异仅 rebase，见 `09` §7.18 订正条；tower merge `d2d8e6f`、内层 PR #93 merge `b261c02` 均晚于本节基点 `216d2c6`**：远程 9 款 sweep 终报 27/27 arms（`partial=false`）、native/bridge 均 **9/9**、`pageErrors` 0（对 M301 的 7/9 更新）；该 9/9 为远程 sweep 报告口径，M2 判读仍须正式窗复测，不得据此写成 M2 硬门通过，正式登记见下批。
- **测试**：`node --test "test/mountir-kernel/m311-cold-js-round2.test.mjs" "test/mountir-kernel/m312-progress-fill-aa.test.mjs" "test/mountir-kernel/m315-baseline-snap.test.mjs" "test/layout-l2-own/font-signature-parity.test.mjs" "test/layout-l2-own/hygiene.test.mjs" --test-concurrency=1`（本批定向数与全量复跑口径见 `11` §14.60；参考窗命令形态见 §2.16/§2.22）。


### 2.23 M318 native 图集、M322 poolSync 共享、M324 advance 接缝、M321 normalize 与 M320/M327 读序纪律（`df5c3e3`）

> 本节为 M329 按 `df5c3e3` 工作树与远端 `main`（`ea81e18`）实读源码、API 对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.22` 已被 M311–M316 占用，本节顺延为 §2.23。当前产物仍为 **565,236 B / `223ba4bb…7866`** 与 FontShaper **120,527 B / `ca83ccb0…669e`**（M318/M321/M322/M324 均未改 Rust crate，复算一致）。

- **M318 native 页图集（`prototypes/mountir/text-atlas.mjs`/`draw-plan.mjs`/`mountir.mjs`/`renderer.mjs`，`test/mountir-kernel/m318-native-glyph-atlas.test.mjs` 10 项）**：偶数 DPR 按 device font（32/36/40/44px）原生尺寸规划最多 4 页确定性升序页，`snapKernelGlyphItem` 写页寻址 quad（1:1 栅格、保留 M315 基线吸附几何）；R1 图集高度随页规划动态伸缩 + `MAX_TEXTURE_SIZE` 守卫（超限钳页数、同步 `u_atlasRect`），懒烘契约：逻辑槽仍按 code-point、页格懒烘上传。判读（dom-mirror 参考窗、非 official golden）：DPR1 `ink` 0.337/`inkMass` 0.069、DPR2 `ink` 0.085/`inkMass` 0.112、`paint`/`blob` 0、`box` 0.01437、`irVsOld` 0/0——该参考窗全项过门；正式门须 official golden + `windowValid=true` 窗复测，不得直接引用为正式通过。改页规划/高度须同步该测试 10 项与 M315 基线口径（`§2.22`）。
- **M322 poolSync 骨架共享（`prototypes/mountir/own-kernel-session.mjs`，`m322-poolsync-plan-cold.test.mjs` 6 项）**：同模板实例共享计划骨架（rect 句柄表/拷贝动作一次构建），R2 钉 live warm 计划防逐出误改 + rect 句柄不匹配守卫拒绝。复跑：`node --test test/mountir-kernel/m322-poolsync-plan-cold.test.mjs test/mountir-kernel/m324-atlas-advance-source.test.mjs test/m1-gate/m324-atlas-advances-not-pixel-input.test.mjs`（本任务 **16/16 exit 0**）。浏览器收益未在本批复测，不得据此写冷挂载已达标。
- **M324 advanceSource 接缝（`text-atlas.mjs`，两测试文件静态声明 9+1 项、运行时 9+1 项）**：新增 opt-in `advanceSource` 可用 FontShaper advance 参与烘焙，但 boot FontShaper face 与 canvas 度量不一致，**默认路径保持 canvas `measureText`**；「以 FontShaper advance 替代 canvas 烘焙度量」候选 5 经 `m324-atlas-advances-not-pixel-input` 证伪——advance 是排版输入、不是像素输入，烘焙格尺寸/基线须以 canvas 栅格实测为准。启用 opt-in 前须先解决 face 一致性并补该路径视觉对拍；不得把接缝存在写成默认已切换。（R2 订正：前轮「静态 12+2 处」为含断言正则 `.test(` 调用的子串粗计数，真实顶层 `test()` 声明 9+1，不存在条件/嵌套 `test(` 差异；本任务运行时复跑：M322+M324 两文件 16/16。）
- **M321 冷 normalize（`prototypes/mountir/template-compiler.mjs` 与 `src/runtime/templates.mjs`，`m321-cold-normalize.test.mjs` 14 项，PR #99 / tower `df5c3e3`）**：冷 normalize 热路径布局与顺序优化，R2 恢复 pre-M321 normalize 布局、`maxChars` 与错误顺序。改 normalize 顺序/布局前须同步该 14 项牙齿并复跑；浏览器冷挂载收益未复测（见 `09` §7.19），不得据此写已达 ≤20ms。
- **M320/M327 getter 读序纪律（`src/lk2/frame.mjs`，合入前必读）**：M320 bundle sniff 快路径在 PR #96 上因**校验前预读 entry getter 字段**改变 legacy `normalizeTextBundle` 读序而 `directed-tests` 失败（`textBundleContentKey never pre-reads entry fields before validation`，314/1/22）；该失败在 tower-base `df5c3e3` 树上确定性复现（`test/lk2/content-key.test.mjs` 隔离 9/10、仍红）。M327 修复（`2cff078`+R2 `171cec7b`，复审中未合入，`merge-base` 实查不在 tower-base `492c59aa`/远端 `main`）使 sniff accessor-safe、不预读 getter。纪律：任何 sniff/预检**不得先读字段再校验**——校验谓词只许走 descriptor/自有属性探测，字段读取顺序须与 legacy 正规化逐字一致；新增快路径必须带非幂等 getter + setter-only/mixed accessor 牙齿（形态见 M327 `test/lk2/m327-sniff-accessor-read-order.test.mjs`，合入后为准）。
- **survey 判读（M319/M323/M326，无新命令面）**：M319 per-function profile（JIT<10%）定位冷墙钟主体在 JS 执行而非 JIT，候选清单即 M320–M325/M328 方向，数字仓内无落盘产物、引用标【估算/推断】；M323 外尾闭合（`syncTotal` 无余项、GPU 上传/首帧 ~1.5ms、外尾 1.4–1.6ms）只许下「浏览器路径外尾已无大块未归因」结论，冷挂载总量仍读 M313/M316 保守口径；M326 L3 登录过期为失败轮（EV-* 仍 pending），登录恢复后按既有 L3 探针命令复跑（`§2.17`/`§2.19` wx-build 用法不变），不得把待命脚本写成已复跑。
- **测试**：`node --test test/mountir-kernel/m318-native-glyph-atlas.test.mjs`（10/10）、`node --test test/mountir-kernel/m322-poolsync-plan-cold.test.mjs test/mountir-kernel/m324-atlas-advance-source.test.mjs test/m1-gate/m324-atlas-advances-not-pixel-input.test.mjs`（16/16）、`node --test test/mountir-kernel/m321-cold-normalize.test.mjs`（14 项，含于下行五文件 40/40 内）、`node --test test/smoke.test.mjs`（6/6），均 exit 0（本任务在 `df5c3e3` 树实测；五文件定向 `m318`+`m321`+`m322`+`m324` 两文件合计运行时 40/40 exit 0）；全量口径与 M320 确定性红归因见 `11` §14.61 D。参考窗复跑命令形态沿 `§2.22`。

### 2.24 M325 批量写槽、M327 legacy 回归、M333 图集打包、M328 惰性轨迹、M340 熔断 drill 与正式门 readiness 口径（`cf6c0de7`）

> 本节为 M341 按 `cf6c0de7` 工作树与远端 `main`（`d0d81387`）实读源码、API 对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.23` 已被 M318–M324 占用，本节顺延为 §2.24。当前产物仍为 **565,236 B / `223ba4bb…7866`** 与 FontShaper **120,527 B / `ca83ccb0…669e`**（M325/M327/M328/M333/M340 均未改 Rust crate，复算一致）。

- **M325 冷批量写槽（`prototypes/mountir/draw-plan.mjs`/`src/runtime/instances.mjs`，`m325-batch-slot-writes.test.mjs` 13 项，PR #100 / tower `492c59aa`）**：批量直写视图 + 延迟 dirty 合并，R2 预扫描缓存与单调用 fallback 重放保 getter/provider 调用日志、错误与 partial state 对 base。冷批量写槽简报约 **−40%**【估算/推断】，本任务未独立复算冷分段；改写槽快路径须同步该 13 项牙齿，浏览器冷挂载收益未复测，不得据此写已达 ≤20ms。
- **M327 legacy 回归与 sniff 保留（`src/lk2/frame.mjs`，PR #103 / tower `122a3cc8`，三审）**：`normalizeTextBundle` 恒走 canonical legacy 路径（不再调用 sniff）；`isAlreadyNormalizedBundleForMount`（`frame.mjs:912`）保留零 getter 读、size-independent 语义供显式调用方。纪律沿 §2.23：快路径不得先读字段再校验；验证命令 `node --test test/lk2/content-key.test.mjs`（本任务隔离 **10/10 exit 0**，§2.23 时 9/10 的确定性红已解除）与 `test/lk2/m327-sniff-accessor-read-order.test.mjs` + `m327-r2-sniff-size-gate.test.mjs`（9/9）。
- **M333 图集两页一行打包（`prototypes/mountir/text-atlas.mjs`/`shaders.mjs`/`renderer.mjs`，`m333-packed-glyph-atlas.test.mjs` 6 项 + `test/m1-gate/m333-packed-atlas-geometry.test.mjs` 2 项，PR #102 / tower `455a3472`）**：base + 4 native 页两页一行打包为 1024×1296（两轴 ≤ WebGL2 最小保证 2048，2048 设备保留 4 页不回退 22px）；`page = floor(g/96)`、槽位 `g − page*96`，base 页坐标不变。改打包布局须同步两文件 8 项与 `m318-native-glyph-atlas.test.mjs`（扩展后 10/10，本任务复跑全过）；参考窗像素梯度沿 M318 口径，正式门须 official golden + `windowValid=true` 窗（见 M334 条）。
- **M328 外尾融合与惰性轨迹（`prototypes/mountir/mountir.mjs`，四文件 40 项，PR #104 / tower `73ceec81`，5 轮评审）**：返回前外尾单趟融合；**`lastInputTrajectory` 现为可枚举 accessor**（首次挂载安装、轨迹树首次读取才构建），caller-owned 描述符须走路由（赋值失败面与 base 的 TypeError 逐字一致）、getter-merge 时 setter 自解除。调用方注意：枚举/序列化会触发惰性构建，`Object.keys`/JSON 展开 `apiState` 者须知悉该键现为 accessor。验证命令：`node --test test/mountir-kernel/m328-cold-outer-tail.test.mjs test/mountir-kernel/m328-r3-regressions.test.mjs test/mountir-kernel/m328-r4-regressions.test.mjs test/mountir-kernel/m328-r5-regressions.test.mjs`（本任务 **40/40 exit 0**）。冷总量仍读 M313/M316 保守口径，浏览器未复测。
- **M340 熔断负例 drill（`tools/m2/circuit-drill.mjs`，`test/m2/m340-circuit-drill.test.mjs` 17 项，PR #105 / tower `cf6c0de7`）**：纯 Node 负例（fake-clock 真实 `TierController` + counting guard 零 IR 尝试 + 确定性 `O(slots)` 探针）；CLI：`node tools/m2/circuit-drill.mjs [--skip-probe] [--browser]`，退出码 0=全过 / 1=失败（含 `--skip-probe` 故意 fail-closed）/ 2=参数错误（含 `--browser` 无宿主驱动）；浏览器臂仅接口、`not-run` 恒非 pass，默认不启动 Chrome、不写 `reports/`。验证命令：`node --test test/m2/m340-circuit-drill.test.mjs`（本任务 **17/17 exit 0**）。本 drill 是负例工具证据，不等于 M2 正式窗负例门已过。
- **survey 判读（M332/M334/M338，无新命令面；正式门执行口径见 ADR-024）**：M332 给出 `audit_step` 冷路径 **86.1%/87.3% Liftoff 编译占比**与 top 函数（`layout_box_inner` 等）、11 项候选（简报口径，逐项须回 wt-332 交卷记录）；后续削减走 M337（在途未合入）等 owner 推进，不得把剖面占比直接写成时延收益。M334 三态 dry-run 全 fail-closed：正式门只认 `outerMeta`-verified 的 `windowValid=true` + 独占窗，自报/历史 outerMeta 均拒收；当前差距 G1–G6（official golden、干净窗证据、冷挂载、glDraw/scroll 臂、hudL1 实测喂入）。M338 给出 M2 差距 G1–G10 与估算 8–13 人日【估算/推断】；正式执行冻结口径为 ADR-024 四裁决（`random-dice #floaters` 与 `timerText`/`timeText` 显式披露排除、opt-in 首选 `clash-royale`+`boxhead` 且 9 款全扫、正式运行内录制轨迹、单一干净窗完成）。
- **测试**：`node --test test/mountir-kernel/m325-batch-slot-writes.test.mjs`（13/13）、`node --test test/lk2/content-key.test.mjs`（10/10）、`node --test test/mountir-kernel/m333-packed-glyph-atlas.test.mjs test/m1-gate/m333-packed-atlas-geometry.test.mjs test/mountir-kernel/m318-native-glyph-atlas.test.mjs`（18/18）、`node --test test/mountir-kernel/m328-cold-outer-tail.test.mjs test/mountir-kernel/m328-r3-regressions.test.mjs test/mountir-kernel/m328-r4-regressions.test.mjs test/mountir-kernel/m328-r5-regressions.test.mjs`（40/40）、`node --test test/m2/m340-circuit-drill.test.mjs`（17/17）、`node --test test/smoke.test.mjs`（6/6），均 exit 0（本任务在 `cf6c0de7` 树实测）；全量口径见 `11` §14.62 D（4075/4071/2/2、exit 1，2 红为墙钟齿、隔离 10/10 PASS）。参考窗复跑命令形态沿 `§2.22`。

### 2.25 M331/M337/M342 冷路径与 wasm 新基准、M336 glDraw/scroll 臂、M339/M344/M346/M343 M2 正式门工具链、M335/M345/M347 M1 正式门工具链（`18d1ef92`）

> 本节为 M353 按 `18d1ef92` 工作树与远端 `main`（`a9fda8f5`）实读源码、CLI USAGE、API 对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.24` 已被 M325–M340 占用，本节顺延为 §2.25。当前产物为 **531,906 B / `c4fe76d1…6ca8`**（M342）与 FontShaper **120,527 B / `ca83ccb0…669e`**（M336/M339/M344/M335/M346/M345/M343/M347 未改 Rust crate；M337 中间值 536,976 B / `f41c2ac7…8e14`、旧值 565,236 B / `223ba4bb…7866` 保留）。

- **wasm 基准与 hygiene 钉值（改 Rust 必读）**：当前 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **531,906 B / sha256 `c4fe76d19f84e0b513602f49781a11340428bb62005e51f93e772a6471f96ca8`**（exports 23 / imports 0）；`test/layout-l2-own/hygiene.test.mjs` 已按 M337/M342 两轮同步 pin（预算 ≤584,723 B 不变）。改 `.rs`/`Cargo.toml`/`Cargo.lock` 后按 `AGENTS.md` §2C 用 `cargo build --release --target wasm32-unknown-unknown --manifest-path crates/audit-layout-kernel/Cargo.toml` 重编并同提交 `dist/`，再跑 `cargo test --offline --locked`（本批两轮均 63 passed / 0 failed）与定向 `node --test --test-concurrency=1 test/kernel/*.test.mjs test/layout-l2-own/*.test.mjs test/mountir/*.test.mjs test/mountir-kernel/*.test.mjs`（M342 后 513 tests / 510 pass / 0 fail / 3 skipped exit 0；本任务在 `18d1ef92` 树加 `test/lk2/*.test.mjs` 合跑 570 tests / 567 pass / 0 fail / 3 skipped、exit 0，3 项 skip 为未带 `AUDIT_TYPORA_ROOT` 时 baseline LK2 oracle 跳过；带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 复跑为 570/570/0/0、exit 0）并同步 hygiene pin；touched codesize 用 V8 `--trace-wasm-compilation-times` + `out/m332/build-map.mjs` 口径复测（M337：129→133 函数、483,264→463,816 B；M342：133→133 函数、463,816→418,164 B、`layout_box_inner` 81,268→35,712 B）。
- **M331 kernel session 冷编码（PR #106 / tower `0fbe2f09`）**：`kernel/session.mjs` 融合样式规范化 + canonical content key memo、简洁 `StyleRecord` 编码与 ASCII 值字节缓存、typed-array 节点记录/style buffer 写入、aux 内联/`EMPTY_TEXT_BUNDLE` 冻结复用、`_makeResult` 单循环；`src/lk2/style-font-id.mjs` 常量 key、单遍 `readFontSignatureStrings`、无分配 FNV。改写该路径须保「对拍 base 1052 checks 0 mismatch + `_registerStyle` memo 配对/副本/回滚语义」。验证：`node --test test/kernel/m331-style-register-and-record.test.mjs test/layout-l2-own/m331-font-metrics-fastpath.test.mjs`（13/13 exit 0）；定向合跑命令见上行。
- **M336 glDraw/scroll 臂（PR #108 / tower `f7dc592c`，R2 `76397cbc`）**：`tools/mountir/m1-gl-scroll-arms.mjs` + `run-mountir`/`mountir-bundle`/`render-report` 接线；`node --test test/mountir/m336-m1-gl-scroll-arms.test.mjs`（15/15 exit 0）。字段语义：仅 `glDraw.battleNoBackdrop` 在 mountIR 原型可测（参考窗值 1，门 40），`battleTwoBackdrops`/`scrollPrebakedBackdrop`/`scrollLiveBackdrop` 恒 `null` + `notMeasured`（`mountir-prototype-no-backdrop-pass`），scroll live/prebaked `drawMsMean` 恒 `null`（`mountir-prototype-no-backdrop-scroll`）；bundle 强制 `windowValid=false`/`chromeLockHeld=false`/`realGameRun=false`，任何「夹带伪证据」仍强制 null；改字段须保 fail-closed 与旧报告字节兼容。
- **M339 M2 正式门 schema/evaluator（PR #109 / tower `9b939218`）**：`tools/m2/formal-gate-schema.mjs`（`audit-m2-formal-gate-report/1`，`M2_THRESHOLDS` 20/25、40/50 锁定）+ `tools/m2/formal-gate-evaluator.mjs`（15 门、`evaluateCleanWindow` 重算 outerMeta、单读快照、options 只准收紧、Markdown verdict）。验证：`node --test test/m2/m339-m2-formal-gate.test.mjs`（34/34 exit 0）。正式门阈值以模块常量为准，不在报告/CLI 放宽。
- **M344 冷卡组计时臂（PR #111 / tower `74b3f6b3`，fix r1 `80356033`）**：`tools/m2/cold-deck-timing.mjs`（ABBA 校验、`worst=max(median,p95)`、outerMeta 27 字段校验 + `evaluateCleanWindow` 复核 AND、配对区间、浏览器驱动接口不启动 Chrome）。验证：`node --test --test-concurrency=1 test/m2/m344-cold-deck-timing.test.mjs`（26/26 exit 0）。
- **M346 M2 producer + CLI（PR #113 / tower `d34bad0c`）**：`node tools/m2/produce-formal-gate-report.mjs --outer-meta <path|-> --bundle <path|-> [--env <path>] [--evidence-layers <path>] [--disclosure <path>] [--generated-at <iso>] [--out <path|->] [--verdict-out <path|->] [--verdict-format json|markdown] [--allow-reports-write]`（`--help` 退出 0；退出码 0=PASS / 1=REJECT / 2=用法/IO/校验失败或拒绝写 `reports/`；默认拒绝写 `reports/` 且不落盘，需显式 `--allow-reports-write`；`-` 表示 stdin/stdout）。验证：`node --test test/m2/m346-formal-gate-producer.test.mjs`（35/35 exit 0）。
- **M335 official golden 采集（PR #112 / tower `9186ba6b`，r1 `c556dc5d`；浏览器工具，需任务单授权）**：`node tools/m1/official-golden-capture.mjs [--out-dir out/m335-official-golden] [--game-dir/--site-dir <dir>] [--chrome <path>] [--seed 1592594996] [--scenes battle,deck] [--lock-poll-ms N] [--lock-max-wait-ms N] [--allow-reports-write]`；纯 Node 校验 `node tools/m1/official-golden-capture.mjs --verify <corpus-dir>`（不占槽不启浏览器）。默认 `--out-dir` 为 gitignored `audit/out/m335-official-golden` 且拒绝写 `reports/`（需 `--allow-reports-write`）；占 1 个 `.team/slots` 槽、rename 释放、绝不持 `chrome.lock`；二进制语料留 `out/` 不入库。参考采集（本机 Chrome 159/AMD D3D11 headless，`windowValid=false`）`corpusHash 891540ad…f14947`、battle/deck × DPR1/DPR2，DPR2 backing 682×1477（pixelRatio 上限 1.75）；原版屏与 mountIR preset 的差异须随语料披露。验证：`node --test test/m1-gate/m335-official-golden-capture.test.mjs`（21/21 exit 0）。
- **M345 goldenKind 强制（PR #115 / tower `f33e3ff1`）**：`adapter`/`schema`/`producer`/`evaluator` 强制 `goldenKind==='official-golden'`（`dom-mirror` 等 fail-closed，`golden-kind-invalid@vsChrome.goldenKind`），`disclosure.golden.goldenKind` 必填。正式门 fixture 须带 `goldenKind:'official-golden'`；改 adapter/schema 须同步 `test/m1-gate/*`（本任务全量 `node --test --test-concurrency=1 test/m1-gate/*.test.mjs` **160/160 exit 0**）。
- **M343 opt-in 双臂/本地 ABBA runner（PR #116 / tower `ecf24c22`，r1 `6ffcfb47`；浏览器 runner）**：`node tools/m2/local-dual-run.mjs [--games clash-royale,boxhead] [--out-dir out/m343-optin-dual-run] [--games-root <dir>] [--bundle-script <file>] [--ignore-rects] [--step-timeout-ms 20000] [--seed <n>] [--chrome <path>] [--team-dir <dir>] [--help]`；缺 `--bundle-script` 时 exit 2 写 pending-integration 报告且**不启动 Chrome**；运行时按 1 槽租约 rename 释放、绝不触碰 `chrome.lock`、拒绝写 `reports/`。默认 seed `1592594996`；0 事件 tap/同败步骤/同 `snapshot.error` 均 fail-closed。验证：`node --test --test-concurrency=1 test/m2/m343-optin-arm.test.mjs test/m2/m343-local-dual-run.test.mjs`（53/53 exit 0）。
- **M347 M1 formal bundle 装配（PR #117 / tower `18d1ef92`）**：`tools/m1/formal-bundle-assembly.mjs` `assembleM1FormalMeasurementBundle(input, options)`（纯 JS，无 `node:`/磁盘/浏览器）；输入视觉三臂或 `visualEvidence` + mountir 四节 + 伴生环境/证据分层/披露，输出 `audit-m1-measurement-bundle/1`；`goldenKind` 强制、outerMeta 透传+冲突校验、跨臂环境绑定、深冻结、全 fail-closed。验证：`node --test test/m1-gate/m347-formal-bundle-assembly.test.mjs`（17/17 exit 0）。仍须在正式干净窗装配并交 M1 producer/evaluator；当前 `reports/` 无正式产物。
- **测试与收口**：`node --test test/smoke.test.mjs`（6/6 exit 0）；全量口径见 `11` §14.63 D（`18d1ef92` 工作树带两外部根默认并发 **4302/4300/0/2 skipped、exit 0**，`duration_ms` 117455.2085；2 skip 为既定远端 SSH opt-in）。参考窗/正式窗复跑命令形态沿 `§2.22`–`§2.24`，本轮未启动浏览器。

---

### 2.26 M349 pageerror 正式节、M351/M355 wasm 新基准、M352 熔断真浏览器驱动、M348/M365 DOM P0、M350/M358 轨迹与 smoke、M354/M356/M359/M360/M361 M2 单窗链与 M362 docs/05 同步（`0b8328b1`）

> 本节为 M366 按 `0b8328b1` 工作树与落笔时远端 `main`（`236ea2ee`；交卷前终查 `a9f31450`，见文首补注）实读源码、CLI USAGE、API 对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.25` 已被 M331–M347 占用，本节顺延为 §2.26。当前产物为 **530,643 B / `26c4d4be…20ac`**（M355）与 FontShaper **120,527 B / `ca83ccb0…669e`**（本批未改 FontShaper；M351 中间值 530,888 B / `37c1a16e…e9cf`、M342 旧值 531,906 B / `c4fe76d1…6ca8` 保留）。

- **wasm 基准与 hygiene 钉值（改 Rust 必读）**：当前 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **530,643 B / sha256 `26c4d4bebb57801888668766c39cc99c30474774306888f1104b21a26f3e20ac`**（exports 23 / imports 0）；`test/layout-l2-own/hygiene.test.mjs` 精确钉 530643 B + sha、预算 ≤584,723 B 不变。改 `.rs`/`Cargo.toml`/`Cargo.lock` 后按 `AGENTS.md` §2C 重编并同提交 `dist/`，`cargo test --offline --locked` 63 passed / 0 failed（M351/M355 两轮均），定向 `node --test --test-concurrency=1 test/kernel/*.test.mjs test/layout-l2-own/*.test.mjs test/mountir/*.test.mjs test/mountir-kernel/*.test.mjs`（M351 516/513/0/3 exit 0；M355 520/517/0/3 exit 0）；touched codesize 用 V8 `--trace-wasm-compilation-times` 口径复测（M351：133→133、418,164→371,564 B；M355：133→130、371,564→352,904 B）。M351 新测试 `test/layout-l2-own/m351-inline-block-cold-split.test.mjs` 3 项；M355 `m355-compiled-style-cold-split.test.mjs` 4 项；两文件 + hygiene 定向 9/9 exit 0。
- **M349 pageerror 正式节构建器（PR #118 / tower `b5543a78`）**：`tools/m2/pageerror-formal.mjs`（纯 Node，无 CLI）：`buildM2PageErrorSection(input)`；schema `m2-pageerror-sweep/1`（接受 `m2-optin-dual-run-raw/1` envelope、单臂 trace 或 9×4 数组）；`isFavicon404Url(url)`；9 款 × 5 臂聚合，`measured:true` 仅当全部覆盖 arm 完整且五通道实测，缺失/崩溃/零步保持 `measured:false`；favicon 404 排除按整段 URL 判断，数字型 `http404s` 拒绝。验证：`node --test test/m2/m349-pageerror-formal.test.mjs`（21/21 exit 0）。输出交由 M354 装配 / M339 evaluator fail-closed 判读。
- **M352 熔断真浏览器驱动（PR #120 / tower `e872a83e`）**：`node tools/m2/circuit-drill.mjs [--json] [--out <file>] [--step-ms <n>] [--reason-code <n>] [--skip-probe] [--browser]`（退出码 0=全过（`--browser` 时 browser 臂须 driven 且全绿）/ 1=失败或 `--browser` 无法解析浏览器（fail-closed，`not-run` 永不判过）/ 2=参数错误）；纯 Node 默认不启 Chrome；`--browser` 懒加载 `tools/m2/circuit-drill-browser.mjs`（`runCircuitDrillBrowserDriver`），1 槽原子 `wx` 创建 + rename 释放、绝不触 `chrome.lock`、不写 `reports/`。**需任务单明确授权浏览器门**才可真实运行；当前仅有 19 项注入假浏览器测试（`test/m2/m352-circuit-drill-browser.test.mjs`）+ m340 17 项，真实 Chrome 运行【未证实待验】。验证：`node --test test/m2/m352-circuit-drill-browser.test.mjs test/m2/m340-circuit-drill.test.mjs`（36/36 exit 0）。
- **M348/M365 DOM P0（PR #121 / tower `462d018b`；PR #132 / tower `0b8328b1`）**：入库 `reports/dom-p0/dom-p0-results.json` 为 M365 远程 Chromium 140 重跑刷新（`generatedAt=2026-12-25T23:30:08.022Z`；`mission` 字段沿用 `M116`，`formalTimingWindow=false`）：`pure-js-bridge-core` 146/146（100%）、`bridge-over-dom-adapter` 139/146（95.21%，7 残差 `cl-004`/`cl-005`/`cl-012`/`cl-013`/`cl-014`/`cl-017`/`html-026`；findings 3 条 `D-ATTR-01`/`D-CL-01`/`D-HTML-05` 均仅 bridge-over-dom-adapter 臂）。M348 改动 `src/dom-bridge/value-guards.mjs`（同值写宿主存储返回 `changed:false`/`dirty:'none'`、`setSrcGuarded` 默认 `skip-same` 不重载同值图片、可选 `chrome-explicit-reload`；class 双轨 `_classAttr` 原文串 + `_classes` token 集；单条 class MO 记录 `__runClassRecordScope`/`wrapClassRecordScope`）与 `tools/dom-p0-verify/{bridge-backends,findings,host-adapter,pure-mo,serializer}.mjs`。验证：`node --test test/dom-p0-verify/m348-class-record-scope.test.mjs test/dom-p0-verify/m348-dom-p0-parity.test.mjs test/dom-p0-verify/dom-p0-verify.test.mjs test/dom-bridge/residual-p0-triage.test.mjs`（55 tests / 54 pass / 0 fail / 1 skipped exit 0；skip 为远端 SSH opt-in）；离线重放测试断言 `pure-js-bridge-core` 146/146。**边界**：组件级合成差分（部分类别 `compareMo=false`、`coal-*` 由 harness 编排），非真游戏 Chrome 双跑；正式重跑工具 `node tools/dom-p0-verify/run-dom-p0.mjs --out-dir reports/dom-p0` 经 `ssh audit-tencent` + `audit-with-browser-lock`，属浏览器门需授权，勿在纯文档任务运行。`docs/05` 已由 M362 同步到 M348 语义。
- **M350/M358 正式轨迹与本地 Chrome smoke（PR #122 / tower `07efe7ca`；PR #130 / tower `14d39c92`）**：`tools/m2/formal-trajectories.mjs`（纯 JS/无浏览器）定义 `cr-60s-full-flow` 与 `boxhead-menu-and-hud`、seed `1592594996`、`toFormalConsumerAdapter(gameId)`、`evaluateFormalAssertions`、`validateFormalTrajectory`、`verifySeedReadback`、`seedInitScriptSource`、`FORMAL_DOM_READBACK_SPECS`；travel 比值冻结 `[0.9,1.11]`、`minTravelPx=200`、JS scroll 64 点表容差 0.2px。验证：`node --test test/m2/m350-formal-trajectories.test.mjs`（30/30 exit 0，选择器落点测试需 `AUDIT_GAMES_ROOT`）。`tools/m2/formal-trajectories-smoke.mjs` CLI：`node tools/m2/formal-trajectories-smoke.mjs --real-browser [--games clash-royale,boxhead] [--out-dir out/m358-formal-smoke] [--games-root <dir>] [--team-dir <dir>] [--chrome <path>] [--no-screenshots] [--no-travel] [--help]`（未传 `--real-browser` 拒绝启动 Chrome；1 槽 rename 释放、不触 `chrome.lock`、产物只写 gitignored `out/`、不写 `reports/`；**浏览器门需任务授权**）。M358 本机参考 smoke 已落盘 gitignored `out/m358-formal-smoke/formal-trajectories-smoke.json`：整体 `ok=false`，boxhead 19/19 断言过，clash-royale 17/18（`cr-deck-travel-touch` 单臂不可测、fail-closed），非正式窗；验证：`node --test test/m2/m358-formal-trajectories-smoke.test.mjs`（19/19 exit 0，假驱动）。
- **M354 M2 bundle 装配（PR #124 / tower `ac6bd289`）**：`tools/m2/formal-bundle-assembly.mjs`（纯 JS，`assembleM2FormalMeasurementBundle(input, options)`，`audit-m2-bundle-assembly/1` → `audit-m2-measurement-bundle/1`）：输入 `outerMeta` + `coldDeck`（M344 报告或 canonical 节）+ `p0`（canonical 或 M343 报告且 `formalSchemaCompliant===true`）+ `pageErrors`（M349 结果或 canonical）+ `circuitDrill`（M340/M352 `circuit-drill/1` 或扁平节）+ `environment`/`evidenceLayers`/`disclosure`（+可选 `tierCounts`/`intervalRuling`）；snake_case/原型/getter/循环键全 fail-closed、输出深冻结、`outerMeta` 仅透传查冲突。M343 现行局部 P0 投影（`formalSchemaCompliant=false`、`onlyReference/onlyAdapted=null`）被拒绝、绝不填 0。输出供 `node tools/m2/produce-formal-gate-report.mjs`（M346）→ M339 evaluator。验证：`node --test test/m2/m354-formal-bundle-assembly.test.mjs`（36/36 exit 0）。正式 bundle 未产出【未证实待验】。
- **M356/M361 pageerror 四通道采集器与 remote-worker 接线（PR #125 / tower `c34cf9d3`；PR #131 / tower `0ab14453`）**：`tools/m2/pageerror-collect.mjs`（纯 Node）：`attachPageErrorCollector(page,{context})` → `collect()` → `detach()`（在 `context.close()` 之前）；五通道 `pageErrors`/`http404s`/`unhandledRejections`/`whiteScreens`/`crashes`；缺 context/`evaluate` 时相应通道 unmeasured（绝不伪造 0）；`maxEvents` 默认 1000；不启浏览器/不写盘。M361 将其接入 `tools/m2/remote-worker.mjs`（`newPage` 后 attach、`context.close()` 前 collect/detach，五通道展开进 trace；collector 失败/畸形省略或 unmeasured；placeholder 不含伪 0）并改 `run-m2-dual.mjs` 暂存传递闭包（tar/scp/untar 保 `tools/`+`src/` 布局）。验证：`node --test test/m2/m356-pageerror-collect.test.mjs`（22/22 exit 0）与 `node --test test/m2/m361-remote-worker-pageerror.test.mjs test/m2/m2-dual.test.mjs`（35/35 exit 0）。
- **M359 audit bundle 指纹绑定（PR #126 / tower `e0c6603c`）**：`tools/m2/audit-bundle-binding.mjs`（纯 Node，仅 `node:crypto`）：`buildAuditBundleManifest`/`validateAuditBundleManifest`（`files[]` 排序、`bytes`/`sha256`/`role`、`bundleSha256`、可选 runtime/compat 角色）、`buildAuditBundleMarker`/`buildAuditBundleMarkerInitScript`（全局 `__auditBundleBinding` 深冻结）、`readAuditBundleMarkerInPage`、`validateAuditBundleMarkerReadback`（缺失/畸形/过期 fail-closed）、`buildAuditBundleBinding`/`composeAuditBundleEvidence`（产出 `env.bundles.runtimeSha256/compatSha256` + evidenceLayers）。验证：`node --test test/m2/m359-audit-bundle-binding.test.mjs`（16/16 exit 0）。
- **M360 M2 单窗编排器（PR #128 / tower `91d1a89c`）**：`tools/m2/formal-window-orchestrator.mjs`（纯 JS/无 `node:`/无磁盘/无浏览器/无锁槽）：`buildM2WindowPlan(options)`（列出 10 阶段与 6 个所需驱动）、`createM2WindowStateMachine(plan)`、`verifyWindowOuterMeta(outerMeta, options)`、`runM2FormalWindow(options)`（**默认 `dryRun=true` 绝不调用驱动**）；6 必需驱动 `prepareWindow`/`runColdDeckArm`/`runOptinDual`/`runPageErrorSweep`/`runCircuitDrill`/`readOuterMeta`；默认阶段超时 300,000ms；options 拒绝阈值/策略覆盖；真实驱动绑定由 M364 交付（落笔快照 `0b8328b1` 时在途；交卷前终查已合入 `97c4fb03` / PR #133、`6598eb63` / PR #134 为 M367，见文首交卷前终查补注与 `11` §14.64 E）。验证：`node --test test/m2/m360-formal-window-orchestrator.test.mjs`（43/43 exit 0）。真实单窗尚未运行【未证实待验】。
- **M362 docs/05 同步（PR #129 / tower `c34eec2f`）**：仅改 `docs/05-DOM-BRIDGE-AND-FALLBACK.md`（§6.3.2 同值写宿主存储、class `_classAttr` 双轨、单条 class MO 记录、update-steps 范围 `add`/`remove`/`replace` 与 `toggle`/`classList.value=` 分开语义、同值 `img.src` 默认 `skip-same` 与 Oracle 复核仍【未证实待验】）；无命令/代码改动。
- **测试与收口**：本任务在 `0b8328b1` 树定向复跑全部 exit 0（M349 21/21、M351 3/3、M352+M340 36/36、M348+M365 55/54/0/1 skipped、M350 30/30、M354 36/36、M356 22/22、M359 16/16、M355+hygiene 9/9、M360 43/43、M358 19/19、M361+m2dual 35/35、smoke 6/6）；全量口径见 `11` §14.64 D（`0b8328b1` 工作树带两外部根默认并发 **4545 tests / 4541 pass / 2 fail / 2 skipped / exit 1**，`duration_ms` 112519.1597；2 红为墙钟阈值齿、隔离 `probe-method` 15/15 与 `css-state-compiler/r1` 8/8 均 pass）。本轮未启动浏览器/模拟器；参考窗/正式窗复跑命令形态沿 `§2.22`–`§2.25`。

### 2.27 M371 pageerror 接线、M363 wasm 新基准、M372 sweep-safe 轨迹、M370 bundle CLI、M376 wrapper outerMeta、M374 official-golden 指标桥、M377 评审经验与 M373 M1 默认驱动（`ba2ea37f`）

> 本节为 M381 按 `ba2ea37f` 工作树与落笔时远端 `main`（`6b28369f`；M373 PR #145 仍 open）实读源码、CLI USAGE、API 对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.26` 已被 M349–M362 占用，本节顺延为 §2.27。当前产物为 **525,322 B / `ff2d5bc5…c23d`**（M363）与 FontShaper **120,527 B / `ca83ccb0…669e`**（本批未改 FontShaper；530,643 B / `26c4d4be…20ac` 为 M355–M362 旧值保留）。

- **wasm 基准与 hygiene 钉值（改 Rust 必读）**：当前 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **525,322 B / sha256 `ff2d5bc58ca4c49266d99861119f3525e61639c009ce4c5e27c70ade27efc23d`**（exports 23 / imports 0）；`test/layout-l2-own/hygiene.test.mjs` 精确钉 525322 B + sha、预算 ≤584,723 B 不变；M363 分支提交/hygiene 注释声明两次离线重建逐字节相同、`cargo test --offline --locked` 68 passed / 0 failed、定向 node 套件（kernel/layout-l2-own/mountir/mountir-kernel）526/523/0/3 exit 0、241-node FULL touched Liftoff 函数 130→118 / bodysizes 136,671→126,673 B / codesizes 352,904→329,108 B（−23,796 B / −6.74%）与 241-box hash `8f3ea1b6…fb83` 不变（**本任务未重跑 V8 trace/cargo**，仅复算字节/sha 并复跑 `hygiene`+`m363` **11/11 exit 0**）；touched codesize 不换算浏览器时延。新测试 `test/layout-l2-own/m363-audit-abi-cold-outline.test.mjs` 6 项。改 `.rs`/`Cargo.toml`/`Cargo.lock` 后仍按 `AGENTS.md` §2C 四件套同提交（重编 `dist/` + 同步 hygiene pin + `cargo test` + 定向 Node 套件）。
- **M371 pageerror 采集器接入 local dual-run 与 optin-arm（PR #138 / tower `65fd25ba`）**：`tools/m2/optin-arm.mjs` 导出 `M2_OPTIN_PAGEERROR_CHANNELS`（冻结五通道列表）、`attachOptinArmPageErrorCollector(page, context, deps)`、`finalizeOptinArmPageErrorCollector(collector)`、`extractOptinArmPageErrorChannels(snapshot)`、`buildOptinUnavailableCollectorOutcome(status, error, pageErrorsSource)`、`buildOptinPageErrorCollectorMetadata(outcome)`；`runTrajectoryArm` 在 `newPage` 后、`addInitScript` 前 attach，`finally` 中 `readEventTap`→`readOptinReadback`→`collect`/`detach`→`context.close`；trace 仅展开 `measured=true` 通道并保留既有字段，attach/collect 失败、畸形快照、通道污染一律省略或 unmeasured（绝不伪造 0）；`local-dual-run.mjs` 为崩溃占位 trace 写 `pageErrorCollector` 元数据（`arm-crashed`、五通道 unmeasured）。验证：`node --test test/m2/m371-pageerror-local-dual-run.test.mjs test/m2/m343-optin-arm.test.mjs test/m2/m343-local-dual-run.test.mjs --test-concurrency=1`（15+36+23，**74/74 exit 0**）。
- **M372 sweep-safe 轨迹（PR #140 / tower `eae0f3f9`）**：`tools/m2/trajectories.mjs` 导出 `BOXHEAD_SWEEP_QUALITY_SCALES`（`[1,0.85,0.72,0.6]`）、`BOXHEAD_SWEEP_STAGE_LOCK_SELECTOR`（390px 视口下四档 `#stage[width="390"]`/`"331"`/`"280"`/`"234"` 逗号选择器）、`BOXHEAD_SWEEP_STEPS`、`CROSSY_ROAD_SWEEP_STEPS`（去 `#pause-exit` 点击，改以 `waitFor #pause` 结束）、`SWEEP_GAME_STEPS` 与 `getSweepSteps(gameId)`；`tools/m2/local-sweep.mjs` 默认轨迹改用 `getSweepSteps`；共享 `GAME_STEPS`（M310/M281/M350 契约）与白屏探针不改（真白屏仍 fail-red）。验证：`node --test test/m2/m372-local-sweep-trajectories.test.mjs test/m2/m368-local-sweep.test.mjs test/m2/m2-dual.test.mjs test/m2/m310-clash-phase-random-dice-selectors.test.mjs --test-concurrency=1`（PR #140 声明定向 `tests=66 pass=63 fail=0 exit=0`；本任务带 `AUDIT_GAMES_ROOT` 复跑 **66/66 exit 0**）。
- **M368 本地 9 款 pageerror sweep runner（PR #135 / tower `6f5e6a01`）与 M364/M367/M369 基线补记**：`node tools/m2/local-sweep.mjs [--games <id,id,...>] [--out-dir out/m368-local-sweep] [--games-root <dir>] [--arm native] [--step-timeout-ms 20000] [--goto-timeout-ms 90000] [--chrome <path>] [--team-dir <dir>] [--help]`（schema `m2-local-pageerror-sweep-report/1`；真实启动本地 Chrome 需任务单授权浏览器门；占主根 `.team/slots` 1 槽、`wx` 创建 + rename 释放、不触 `chrome.lock`、只写 gitignored `out/`、不写 `reports/`、不是计时窗；唯一 arm=`native`，缺失/崩溃/部分子集均给占位 trace，由 M349 保持 `measured:false`/`allZero:false`）。同区间（`0b8328b1`→`082d1fd8`）补记：**M364**（PR #133 / tower `97c4fb03`）`tools/m2/formal-window-drivers.mjs` `createM2FormalWindowDrivers(deps)` 把 M360 的 6 个驱动绑定到 M344/M343/M356+M349/M340+M352/M359 等真实臂模块（2 文件 / 32 项测试）；**M367**（PR #134 / tower `6598eb63`）`optin-arm.mjs` P0 projection 形式记账（4 文件，`m343-optin-arm` 31→36 项、`m343-local-dual-run` 22→23 项）；**M369**（PR #136 / tower `a6084b8f`）`tools/m1/formal-window-orchestrator.mjs`（`buildM1WindowPlan` / `createM1WindowStateMachine` / `verifyM1WindowOuterMeta` / `runM1FormalWindow`，默认 `dryRun=true` 绝不调用驱动，2 文件 / 34 项测试）。
- **M370 M2 formal bundle assembly CLI（PR #141 / tower `bb3790e6`）**：`node tools/m2/assemble-formal-bundle.mjs --outer-meta <path|-> (--bundle <path|-> | --cold-deck <f> --p0 <f> --page-errors <f> --circuit-drill <f> --environment <f> --evidence-layers <f> --disclosure <f> [--tier-counts <f>] [--interval-ruling <f>]) [--report] [--out <path|->] [--bundle-out <f>] [--verdict-out <f>] [--verdict-format json|markdown] [--generated-at <iso>] [--allow-reports-write]`（`--help` 退出 0）：纯 Node，导出 `parseArgs`/`assembleFormalBundle`/`verdictFingerprint`/`verdictFingerprintsMatch`/`runCli`；`--report` 走 M346 producer + M339 evaluator 独立复核并交叉核对 verdict fingerprint（不一致 exit 2）；退出码 0=装配成功或报告 PASS、1=诚实 REJECT、2=用法/IO/校验/拒绝写 `reports/`（零落盘）；默认拒写 `reports/`、拒覆盖输入/同目标、win32 路径比较大小写折叠、`--env`/`--environment` 重复别名双顺序拒绝；不启浏览器。验证：`node --test test/m2/m370-formal-bundle-cli.test.mjs --test-concurrency=1`（**16/16 exit 0**）。
- **M376 wrapper outerMeta 三方校验一致性（PR #142 / tower `c90a69b1`）**：仅新增 `test/m2/m376-bench-wrapper-outermeta-conformance.test.mjs`（无 CLI/工具改动）：用 `tools/bench-baseline/wrapper.mjs` `runWrapper()` 默认与自定义 M1 runner 路径真实构造 outerMeta（假依赖注入），过 M344 `validateColdDeckOuterMeta`、M339 `validateM2ReportSchema`/`validateOuterMeta`、M346 `produceM2FormalGateReport`/`verifyOuterMeta` 三方校验；27 字段删任一、类型/取值畸形、旧 fixture 形状（`preLockProbeRequired:false`+`probes.preLock:null`）、自报 false/异形、样本数错配等 fail-closed。验证：`node --test test/m2/m376-bench-wrapper-outermeta-conformance.test.mjs --test-concurrency=1`（**11/11 exit 0**）；fixture 为合成 schema 数据，非实测窗口。
- **M374 official golden → vsChrome 指标桥（PR #143 / tower `ab168f31`）**：`tools/m1/official-golden-metrics.mjs`（纯 Node、无写盘/无浏览器，schema `audit-m1-official-golden-metrics/1`）导出 `OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS`（冻结 `paintMax 0.005`/`blobMax 16`/`inkMax 0.5`/`inkMassMax 0.15`，无覆盖入口）、`normalizeOfficialGoldenImage`（支持注入 `decodePng` 或已解码 RGBA）、`compareOfficialGoldenTextContents`、`computeOfficialGoldenSceneVsChromeMetrics`、`aggregateOfficialGoldenSceneMetrics`（DPR1+2 必填、跨场景 worst-case）、`computeOfficialGoldenVsChromeMetrics`、`buildOfficialGoldenVsChromeArmFromResults`（委托 M335 `buildOfficialGoldenVsChromeArm`，`goldenKind` 非 official-golden 拒绝）；公式与 M264 `computeVsChromeMetrics` 一致，`textMismatches` 仅在显式提供 candidate text 表时计算、缺失省略不伪造 0。验证：`node --test test/m1-gate/m374-official-golden-metrics.test.mjs --test-concurrency=1`（**11/11 exit 0**）；合成 RGBA 测试，正式窗未跑。
- **M373 M1 formal window 默认驱动绑定（tower `ba2ea37f`；公开 PR #145 `state=open` 未合并）**：`tools/m1/formal-window-drivers.mjs`（纯 Node 绑定，`audit-m1-formal-window-drivers/1`）导出 `createM1FormalWindowDrivers(deps)`、`M1_FORMAL_WINDOW_DRIVER_NAMES`、`M1FormalWindowDriverError`；返回 M369 所需的 9 个 driver key 并委托 M253 manifest 校验、M243 `buildMountirMeasurementBundle`、M335 `buildOfficialGoldenVsChromeArm` 等真实 M1 臂模块；factory 创建不触盘不调臂，`readOuterMeta` 单读快照不计算 window claims；缺依赖/形状不符/非 official-golden/未测 null 臂/跨臂环境冲突以 `{ code, driver, details }` fail-closed。验证：`node --test test/m1-gate/m373-formal-window-drivers.test.mjs --test-concurrency=1`（**31/31 exit 0**）；**PR #145 未合并，远端 `main` 仍 `6b28369f`**。
- **M377 评审经验（PR #144 / tower `68e153c9`）与测试收口**：`docs/12` §9（6 节）+ §8 清单 5 项 + `AGENTS.md` §1A 2 条，无命令改动。本任务在 `ba2ea37f` 树定向复跑全部 exit 0（M371 74/74、M363 hygiene+m363 11/11、M372 66/66、M370 16/16、M376 11/11、M374 11/11、M373 31/31、smoke 6/6）；全量口径见 `11` §14.65 D（`ba2ea37f` 工作树带两外部根默认并发 **4737 tests / 4735 pass / 0 fail / 2 skipped / exit 0**，`duration_ms` 96108.0209，Node `v24.15.0`）。本轮未启动浏览器/模拟器；正式窗复跑命令形态沿 `§2.22`–`§2.26`。
- **交卷前终查补注（2026-12-26 08:3x +0800 实查）**：主快照落笔后 tower-base 又合入 M375 `41115701`（PR #146 已合并，wasm 525,322→**524,588 B / `54d657b1…b6b2`**，hygiene pin 同步 524588）、M382 `bd70dffc`（PR #147 open，`tools/m1/formal-window-drivers.mjs` +110/−7、新 `m382-official-golden-corpus-driver.test.mjs` 8 项、`m373` 测试 +22）与 M380 `7882e66e`（PR #148 open，`tools/m1/assemble-m1-bundle.mjs` 910 行 + `m380-assemble-m1-bundle-cli.test.mjs` 2,026 行 / 17 项）→ 最新 `tower-base = 7882e66e`，最新 committed wasm = **524,588 B / `54d657b1b78b5c80ff234ccc468c788934790228e408f6827977f2b3e242b6b2`**（M375）；公开仓 PR #145（M373）、PR #146（M375）已合并，远端/内层 `main` = `9bf3df32`（tree `afa49415` 同 `41115701:audit`），PR #147/#148 仍 `state=open`（双检查 `success`）；M378/M379 completed（尖 `0b447bab`/`32dab01a`）未合入，M383/M384/M385 active 无新提交；M326 L3 blocker 未变。`7882e66e` 静态口径 481 个 `.test.mjs` / 4656 声明（运行时未重跑，本轮全量/定向数字绑定 `ba2ea37f` 快照）。

### 2.28 M375 wasm 新基准、M382 official-golden 语料驱动、M380 M1 装配 CLI、M379 真实语料指标 smoke CLI、M378 干净窗外层锁驱动、M385 sweep-safe sweep 驱动、M386 findings 目录按臂区分与 M381 docs（`602feba1`）

> 本节为 M390 按 `602feba1` 工作树与落笔时远端 `main`（`b59137f9`，PR #142–#153 全合并）实读源码、CLI/导出、测试对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.27` 已被 M371–M377 占用，本节顺延为 §2.28。当前产物为 **524,588 B / `54d657b1…b6b2`**（M375）与 FontShaper **120,527 B / `ca83ccb0…669e`**（本批未改；525,322 B / `ff2d5bc5…c23d` 为 M363–M372 旧值保留）。

- **wasm 基准与 hygiene 钉值（改 Rust 必读）**：当前 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **524,588 B / sha256 `54d657b1b78b5c80ff234ccc468c788934790228e408f6827977f2b3e242b6b2`**（exports 23 / imports 0）；`test/layout-l2-own/hygiene.test.mjs` 精确钉 524588 B + 该 sha、预算 ≤584,723 B 不变（本任务直读确认）；M375 分支提交与 PR #146 声明 241-box hash 不变、241-node FULL instrumented calls 34,913 → 29,773（`CompiledStyle::raw` 833 → 0、`memcmp` 7,303 → 2,439）、`cargo test` 71/0、定向 node 套件 530/527/0/3 exit 0（**本任务未重跑 V8 trace/cargo**，仅复算字节/sha 并复跑 `m375-field-raw-hot-path` **4/4** + `hygiene` **5/5** exit 0）；touched/调用数不换算浏览器时延。M375 改 `crates/audit-layout-kernel/src/layout/{block,box_model,compiled_style,engine,inline,mod,positioning,text}.rs`（11 文件 +756/−115；`compiled_style.rs` +288/−65），新测试 `test/layout-l2-own/m375-field-raw-hot-path.test.mjs` 4 项。改 `.rs`/`Cargo.toml`/`Cargo.lock` 后仍按 `AGENTS.md` §2C 四件套同提交（重编 `dist/` + 同步 hygiene pin + `cargo test` + 定向 Node 套件）。
- **M382（PR #147 / tower `bd70dffc` / 分支 `140b5562`）M374 指标桥接入 M373 vsChrome 驱动**：`tools/m1/formal-window-drivers.mjs`（+110/−7）的 `vsChrome` 新增 `officialGoldenCorpus` 来源（与 `arm`/`runner`/`officialGolden` 互斥）：`manifest`/`environment`/`entries`（非空数组）+ 注入 `pixelmatch` 必需、`decodePng` 可选；`entries` 传 M374 `computeOfficialGoldenVsChromeMetrics`，再经 `buildOfficialGoldenVsChromeArmFromResults` → M335 `buildOfficialGoldenVsChromeArm` 组装；桥拒绝 `official-golden-metrics-invalid`、M335 拒绝 `official-golden-arm-invalid` fail-closed；`prepareWindow` 的 `disclosure.golden` 可由 corpus manifest 推导；无写盘/无浏览器/无阈值覆盖。新增 `test/m1-gate/m382-official-golden-corpus-driver.test.mjs`（948 行 / 8 项），`m373` 测试 +22 行断言（声明数 31 不变）。验证：`node --test test/m1-gate/m382-official-golden-corpus-driver.test.mjs test/m1-gate/m373-formal-window-drivers.test.mjs --test-concurrency=1`（**8/8 + 31/31 exit 0**）。
- **M380（PR #148 / tower `7882e66e` / 分支 `da88fb5e`）M1 formal bundle assembly CLI**：`node tools/m1/assemble-m1-bundle.mjs --outer-meta <path|-> --manifest <path|-> --visual <path|-> (--mountir <path|-> | --cold-mount <f> --hud-l1 <f> --gl-draw <f> --scroll <f>) --environment <path|-> --evidence-layers <path|-> --disclosure <path|-> [--report] [--out <path|->] [--bundle-out <f>] [--verdict-out <f>] [--verdict-format json|markdown] [--generated-at <iso>] [--allow-reports-write]`（`--help` 退出 0）：纯 Node，导出 `assembleM1Bundle`/`parseArgs`/`runCli`/`verdictFingerprint`/`verdictFingerprintsMatch`；默认输出 `audit-m1-measurement-bundle/1`，`--report` 走 M347 装配 + M1 producer + M1 evaluator 独立复核并交叉核对 verdict fingerprint（不一致 exit 2 零落盘）；退出码 0=装配成功或 PASS、1=诚实 REJECT、2=用法/IO/校验/producer 拒绝/交叉不一致/拒写 `reports/`（零落盘）；默认拒写 `reports/`（须 `--allow-reports-write`）、拒覆盖输入/同目标、仅 camelCase 键（snake_case 别名拒绝）、输入只读、输出深冻结；不启浏览器。验证：`node --test test/m1-gate/m380-assemble-m1-bundle-cli.test.mjs --test-concurrency=1`（**17/17 exit 0**）。
- **M379（PR #149 / tower `dbca68f3` / 分支 `32dab01a`）official golden 真实语料指标 smoke CLI**：`node tools/m1/official-golden-metrics-run.mjs --corpus <dir> --candidate <scene@dpr=path|模板> [--candidate-text <scene@dpr=path>] [--out <path|->] [--arm] [--generated-at <iso>] [--modules-from <dir|package.json>] [--allow-reports-write] [--help]`：纯 Node（schema `audit-m1-official-golden-metrics-run/1`），导出 `parseOfficialGoldenMetricsRunArgs`/`resolveMetricsRunOutPath`/`resolveMetricsMainRoot`/`loadMetricsCodecModules`/`loadVerifiedOfficialGoldenCorpus`/`runOfficialGoldenMetrics`/`runCli`；经 M335 `verifyOfficialGoldenCorpus`/`buildGoldenEvidenceForAdapter` → M374 `computeOfficialGoldenVsChromeMetrics`（懒解析 `pngjs`+`pixelmatch`：`--modules-from`/`AUDIT_M1_MODULES_DIR`/`<mainRoot>/typora-wt-audit/package.json`，不静态依赖）→ 可选 `--arm`；默认写 gitignored `audit/out/m1-official-golden-metrics/official-golden-metrics-result.json` 或 `--out -`；退出码 0=已计算（阈值 pass/fail 在结果 JSON 的 `pass`/`verdicts`/`failingDprs`，失败结果仍 exit 0 原样输出）、2=fail-closed（用法/缺文件/语料校验/尺寸/解码/模块解析/臂构建/拒写 `reports/`，exit 2 零落盘）；冻结 `GOLDEN_THRESHOLDS`（`paintMax 0.005`/`blobMax 16`/`inkMax 0.5`/`inkMassMax 0.15`）无阈值覆盖参数；输出深冻结独立副本；未用真实语料运行。验证：`node --test test/m1-gate/m379-official-golden-metrics-run.test.mjs --test-concurrency=1`（**14/14 exit 0**）。
- **M378（PR #150 / tower `b8f2b33f` / 分支 `cef07292`，两提交 `33243cff`+`cef07292`）正式干净窗外层锁协议驱动**：`tools/harness/formal-window-lock-driver.mjs`（1,943 行）导出 `FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION`/`FORMAL_WINDOW_LOCK_DRIVER_TOOL`/`FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS`（27 字段，同 M1 schema）/`FORMAL_WINDOW_LOCK_DEFAULTS`/`FORMAL_WINDOW_LOCK_EXIT_CODES`/`runFormalWindowLockDriver`；纯 Node 全注入（`fs`/`probeChrome`/`listSlots`/`runProbes`/`runOuterProbe`/`runHostLoad`/`runInWindow`/`now`/`sleep`/`setTimeout`/`token`/`pid`）：preLock 探针 → drain（15s 轮询、连续 2 轮干净且间隔 ≥5s、最长 25min）→ atomic `wx` 创建 `chrome.lock` → 锁后复查 → preWindow ±25% → `runInWindow` 回调（超时/抛错 fail-closed）→ postWindow ±25% + 漂移比 → 负载 <60% → postChrome 归零等待 ≤15s → 按 pid+token 归属 `renameSync` 为 `.released-<ts>`（绝不删除、不动外来锁）→ 27 字段 outerMeta + `computeWindowValid`/`evaluateCleanWindow` 双复核；退出码 0 success / 1 in-window error / 93 window probe failed / 94 outer probe failed / 95 preLock failed / 96 driver error / 97 postLock not clean / 98 lock create failed / 99 drain timeout / 124 in-window timeout / 130 interrupted；必须显式 `teamDir` 或 `lockPath+slotsDir`（绝不默认解析真实 `.team/`）；缺失保持 null/false（fail-closed 不造 0）；无浏览器/无 `reports/` 写入、阈值只准收紧；`cef07292` fix 把 drain/postChrome 时间旋钮 clamp 回 `CLEAN_WINDOW_DEFAULTS`（poll/max/wait 只准 ≤ 默认，consecutive/interval 只准 ≥ 默认）。验证：`node --test test/m2/m378-formal-window-lock-driver.test.mjs --test-concurrency=1`（**27/27 exit 0**）；仅注入假 fs/探针测试，未执行真实干净窗。
- **M385（PR #151 / tower `bdb9da06` / 分支 `bd40fdc2`）sweep-safe 轨迹接入 M364 默认 pageerror 驱动**：`tools/m2/formal-window-drivers.mjs`（+24/−4）新增 `buildSweepGameSpec(gameId)`（entry/`readySelector`/metadata 取 `buildGameSpec`，steps 取 M372 `getSweepSteps(gameId)` 新鲜副本并 `assertValidSteps`，缺失/非法 fail-closed），`makeDefaultPageErrorDriver` 从 `buildGameSpec` 切到 `buildSweepGameSpec`；新增 `test/m2/m385-formal-window-sweep-trajectories.test.mjs`（582 行 / 10 项），`test/m2/m364-formal-window-drivers.test.mjs` +7/−4（断言改 `getSweepSteps`，不放松其它断言）。验证：`node --test test/m2/m385-formal-window-sweep-trajectories.test.mjs test/m2/m364-formal-window-drivers.test.mjs --test-concurrency=1`（**10/10 + 29/29 exit 0**）。
- **M386（PR #152 / tower `674c4268` / 分支 `9947fd1c`）DOM P0 findings 目录按臂区分**：`tools/dom-p0-verify/findings.mjs`（+58/−18）为 `D-ATTR-01`/`D-CL-01`/`D-HTML-05` 加臂感知 title/`rootCause`/`suggestedFix`：`pure-js-bridge-core` 命中＝M348/M348 后回归探测；仅 `bridge-over-dom-adapter` 命中＝原生 DOM 存储适配层既有残余（延续 M365 纯 JS 146/146、DOM 适配臂 139/146 口径）；`D-HTML-05` 若 pure-js 命中须逐条 diff 单独定性；`suggestedFix` 分流到 `value-guards`/`pure-mo` 或 `dom-storage-adapter`/`bridge-backends`；新增 `test/dom-p0-verify/m386-findings-catalog-distinguish.test.mjs`（185 行 / 6 项）；**未改 `reports/dom-p0`**（入库仍 M365 刷新：`pure-js-bridge-core` 146/146、`bridge-over-dom-adapter` 139/146，7 项披露残差 `cl-004`/`cl-005`/`cl-012`/`cl-013`/`cl-014`/`cl-017`/`html-026`；组件级合成差分非真游戏双跑）。验证：`node --test test/dom-p0-verify/m386-findings-catalog-distinguish.test.mjs --test-concurrency=1`（**6/6 exit 0**）。
- **M381 docs（PR #153 / tower `602feba1` / 分支 `f6764219`）与测试收口**：纯文档 5 文件 +144/−35（§7.23、§2.27、§14.65 与 README/AGENTS 同步），无命令改动。本任务在 `602feba1` 树定向复跑全部 exit 0（M375 4/4 + hygiene 5/5、M382 8/8、M373 31/31、M380 17/17、M379 14/14、M378 27/27、M385 10/10、M364 29/29、M386 6/6、smoke 6/6）；全量口径见 `11` §14.66 D（`602feba1` 工作树带两外部根默认并发 **4823 tests / 4820 pass / 1 fail / 2 skipped / exit 1**，`duration_ms` 132285.3078，Node `v24.15.0`；1 红为 `css-state-compiler/r1-review-regression` 墙钟齿 best 2.191ms<2ms、隔离 8/8 exit 0）。本轮未启动浏览器/模拟器；正式窗复跑命令形态沿 `§2.22`–`§2.27`。
- **交卷前终查补注（2026-12-26 09:0x +0800 实查，09:03 终态）**：主快照落笔于 `602feba1`（08:49:07）后，tower-base 又合入 3 个 merge（`602feba1..5d616c7c`）：**M389 `14e26e51`**（08:54:29，分支尖 `7e8f2e30`，1 文件 +640：`test/m1-gate/m389-m1-assembly-producer-cross-tool.test.mjs` 640 行 / 7 项；`14e26e51:audit` tree `60d8b3c7`；PR #154 已于 `00:58:58Z` 合并，merge `6d5d8a4e`，tree `60d8b3c7`）、**M384 `d1661532`**（08:55:18，分支尖 `aeb9fdd0`，3 文件 +3,228/−15：`tools/m2/local-dual-run.mjs` +1,435、新 `test/m2/m384-formal-local-dual-run.test.mjs` 1,802 行 / 19 项、`test/m2/m343-local-dual-run.test.mjs` +6（3 条断言，声明数 23 不变）；`d1661532:audit` tree `44cbf6e8`；PR #155 已于 `00:59:04Z` 合并，merge `de24c7fc`，tree `44cbf6e8`）与 **M392 `5d616c7c`**（09:02:54，分支尖 `75c64302`，3 文件 +793/−8：`tools/m2/local-dual-run.mjs` +39/−8、新 `test/m2/m392-local-dual-run-sweep-specs.test.mjs` 750 行 / 7 项、`test/m2/m343-local-dual-run.test.mjs` +4（断言，声明数 23 不变）；`5d616c7c:audit` tree `d7921c8c`；**PR #156 `state=open`**：head `e51c213c`、parent `de24c7fc`、head tree `d7921c8c` 同 `5d616c7c:audit`、预览 merge `8a5dd8d2`、scope-guard 实查 `queued`、`mergeable_state=blocked`）→ 最新 `tower-base = 5d616c7c`；静态口径 **488 个 `.test.mjs` / 4746 声明 / 514 个 `.mjs`**（相对 `602feba1` 485 / 4713 / 511 增 +3 文件 / +33 声明 = M389 7 + M384 19 + M392 7），本任务未在新树复跑运行时测试（结果与测试数以分支提交/PR 声明为准，不预写收益）；远端/内层 `main` = `de24c7fc`（tree `44cbf6e8` 同 `d1661532:audit`，两轨在 M384 上等价），Tower `5d616c7c:audit` 领先 M392 一个合入；**M383 completed（尖 `c983b09f`，09:02:41，8 文件 +862/−59）/M387 completed（尖 `095c524e`，08:59:08，2 文件 +5,346：`tools/m2/formal-window-run.mjs` 2,891 + `m387-formal-window-run.test.mjs` 2,455）/M388 completed（尖 `4c8f5c11`，09:02:35，2 文件 +5,066：`tools/m1/formal-window-run.mjs` 2,452 + `m388-formal-window-run.test.mjs` 2,614）/M391 completed（尖 `262dedfa`，09:03:25，2 文件 +1,722：`tools/harness/check-outermeta.mjs` 813 + `m391-formal-outermeta-preflight-validator.test.mjs` 909）均未合入 `5d616c7c`、不预写**；M326 L3 登录过期 blocker 未变。**09:06 补记**：PR #156（M392）已合并（merge `60a3d0ed`，tree `d7921c8c`），远端/内层 `main` = `60a3d0ed`；tower-base 又合入 M387 `df872336`（2 文件 +5,346：`tools/m2/formal-window-run.mjs` 2,891 + `test/m2/m387-formal-window-run.test.mjs` 2,455 行 / 27 项；tree `9b09f86e`），PR #157（M387）`state=open`（head `24e6612e` tree `9b09f86e`），`df872336` 静态 489 / 4773 / 515；M383/M388/M391 completed 未合入；实时以 git/API 为准。

### 2.29 M383 wasm 新基准、M387 M2 正式窗端到端 runner、M388 M1 正式窗端到端 runner、M391 outerMeta 预检 CLI、M394 M2 跨工具一致性测试、M390 docs 与 M393 docs/12 §9.7（`fe73e5b0`）

> 本节为 M400 按 `fe73e5b0` 工作树与落笔时远端 `main`（`3583ba2a`，PR #154–#163 全合并、无 open PR）实读源码、CLI/导出、测试对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.28` 已被 M375–M381 占用，本节顺延为 §2.29。当前产物为 **523,029 B / `c5b58d46…8905`**（M383）与 FontShaper **120,527 B / `ca83ccb0…669e`**（本批未改；524,588 B / `54d657b1…b6b2` 为 M375–M381 旧值保留）。

- **wasm 基准与 hygiene 钉值（改 Rust 必读，M383 / PR #160 / tower `ab008b55`）**：当前 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **523,029 B / sha256 `c5b58d46fa3d9797a4fa468f89651c6f75ea3b290580ff46022c5a50a49b8905`**（−1,559 B；`ab008b55`..`fe73e5b0` 全同；524,588 B / `54d657b1…b6b2` 为 M375–M381 时点值保留）；`test/layout-l2-own/hygiene.test.mjs` 精确钉 523029 B + 该 sha、预算 ≤584,723 B 不变（本任务直读确认）；M383 分支提交与 hygiene 注释声明：两次离线 `--locked` 重建逐字节相同、exports 23 / imports 0 不变、241-node FULL touched Liftoff 函数 119→116 / bodysizes 127,473→124,326 B / codesizes 329,736→321,020 B（−8,716 B / −2.64%）、241-box `computeKernelBoxReport` hash `8f3ea1b6…fb83` 与 full 241-row SoA hash `96691f21…cbbd` 不变、`cargo test --offline --locked` 75 passed / 0 failed（71 + 4 新 `m383_*`）、新测试 6 项在 base 与 M383 wasm 均通过并带 classify_tag `"br"→0`（5 pass / 1 fail）与 skip-UTF-8（4 pass / 2 fail）变异牙（**本任务未重跑 V8 trace/cargo**，仅复算字节/sha、pin 并复跑 `hygiene` **5/5** + `m383` **6/6** exit 0）；touched codesize 不换算浏览器时延。M383 改 `crates/audit-layout-kernel/src/audit_abi.rs`（+197/−38）与 `layout/{box_model,cache,inline,mod}.rs`（+2/−2、+42/−13、+3/−3、+26）、`dist/audit_layout_kernel.wasm`、`hygiene.test.mjs`（+60/−3），新增 `test/layout-l2-own/m383-record-decode-and-cold-alloc.test.mjs`（532 行 / 6 项），8 文件 +862/−59。改 `.rs`/`Cargo.toml`/`Cargo.lock` 后仍按 `AGENTS.md` §2C 四件套同提交（重编 `dist/` + 同步 hygiene pin + `cargo test` + 定向 Node 套件）。
- **M387（PR #157 / tower `df872336` / 分支 `8e7fd242`）M2 正式窗端到端 runner**：`node tools/m2/formal-window-run.mjs [--run] --team-dir <dir> | (--lock-path <p> --slots-dir <d>) [--driver-module <path>] [--window-id <id>] [--owner <name>] [--task <name>] [--probe-baseline <n>] [--probe-aggregate median|mean|min|max|first|single] [--phase-timeout-ms <n>] [--in-window-timeout-ms <n>] [--generated-at <iso>] [--sample-counts <path>] [--out <path|->] [--verdict-out <path|->] [--verdict-format json|markdown] [--allow-reports-write] [--help]`（`--help` 退出 0）：纯 Node、I/O/时钟/探针/驱动全注入，导出 `buildM2FormalWindowRunPlan`（确定性 dry-run 计划，绝不调驱动/探针/时钟或触盘）、`runM2FormalWindowEndToEnd`（默认 dry-run，`dryRun:false` 才执行）、`parseArgs`/`runCli`/`USAGE`、`M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION`（`audit-m2-formal-window-run/1`）/`M2_FORMAL_WINDOW_RUN_EXIT_CODES`（0=formalPass / 1=evaluator REJECT / 2=error，exit 2 零落盘）；把 M378 锁协议驱动与 M360 10 阶段编排器串成单一入口：锁外缓存 `prepareWindow` 严格输出，`runInWindow` 内跑 M360 阶段 0..4（timing-abba / p0-dual-run / pageerror-sweep / circuit-drill），进 outer-meta 阶段交还 M378 完成 postWindow 探针/负载/postChrome/归属 rename 释放与 27 字段 outerMeta，再用该 outerMeta 解析 `readOuterMeta` 并跑 `verifyWindowOuterMeta` + M344 冷卡组绑定 + M354 装配 + M346 producer + M339 evaluator，runner 再直接 `verifyWindowOuterMeta(outerMeta,{expectedColdSamples})` 与 `lockOutcome.windowValid` 交叉核对；`--run` 需显式锁目标与 `--driver-module`（导出 `createFormalWindowRunDeps(cli)`），`teamDir` 与 `lockPath+slotsDir` 互斥（矛盾判 `lock-target-conflict`），绝不默认真实 `.team/`，默认拒写 `reports/`（须 `--allow-reports-write`），不启浏览器。验证：`node --test test/m2/m387-formal-window-run.test.mjs --test-concurrency=1`（**27/27 exit 0**）；仅注入测试，未执行真实干净窗。
- **M388（PR #158 / tower `fc17ecd6` / 分支 `1d33aad9`）M1 正式窗端到端 runner**：`node tools/m1/formal-window-run.mjs [--run|--dry-run] [--team-dir <dir> | --lock-path <p> --slots-dir <d>] [--drivers-module <path>] [--probe-baseline <n>] [--window-id <id>] [--generated-at <iso>] [--phase-timeout-ms <ms>] [--owner <name>] [--task <name>] [--in-window-timeout-ms <ms>] [--out <path|->] [--report-out <path>] [--verdict-out <path>] [--allow-reports-write] [--help]`（`--help` 退出 0）：schema `audit-m1-formal-window-run/1`，导出 `buildM1FormalWindowRunPlan`、`runM1FormalWindowRunner`、`parseCliArgs`、`checkWritableTarget`、`runCli`、`USAGE`、`M1_FORMAL_WINDOW_RUN_EXIT_CODES`（0 PASS / 1 FAIL / 2 USAGE_ERROR）；默认 `dryRun:true`。锁外跑 `prepareWindow` 一次并快照，`runInWindow` 内按 M369 驱动上下文依次跑 7 个臂（`coldMount`/`hudL1`/`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll`，响应 `ctx.signal` 与每阶段超时、严格快照非法输出、缺失 `windowOutcome` 字段保持缺失、`scriptExitCode` 不伪造 0），锁释放后用锁的真实 outerMeta 作为 `readOuterMeta` 独立 `verifyM1WindowOuterMeta`，仅当 window valid 且校验通过才跑 M369 12 阶段（M347 装配 + M1 producer + M1 evaluator + 报告 outerMeta 与锁 outerMeta 规范 JSON 逐字节核对）；run 模式需显式锁目标（只校验缺失 `lock-paths`，未实现 M387 的 `lock-target-conflict` 互斥）、默认拒写 `reports/`（须 `--allow-reports-write`）、不启浏览器。验证：`node --test test/m1-gate/m388-formal-window-run.test.mjs --test-concurrency=1`（**31/31 exit 0**）；仅注入测试，未执行真实干净窗。
- **M391（PR #159 / tower `968bf5b3` / 分支 `f6125dda`）formal outerMeta 预检 CLI**：`node tools/harness/check-outermeta.mjs --outer-meta <path|-> [--milestone m1|m2|both] [--expected-cold-samples <n>] [--json] [--help]`：纯 Node 只读 CLI，导出 `MILESTONES`（`['m1','m2','both']`）、`CHECK_OUTERMETA_EXIT_CODES`（0 OK / 1 REJECTED / 2 ERROR）、`USAGE`、`checkOuterMeta`、`parseArgs`、`renderHumanResult`、`runCli`。m1 = 27 必需 own 字段 + M369 `verifyM1WindowOuterMeta`；m2 = 27 字段 + M360 `verifyWindowOuterMeta` + M344 `validateColdDeckOuterMeta`（可选 `expectedColdSamples` 同时传入 `verifyWindowOuterMeta` 与 `validateColdDeckOuterMeta` 做同窗绑定）+ M339 `validateOuterMeta`（经 `validateM2ReportSchema` 过滤 `outerMeta.*`）+ M346 `verifyOuterMeta`（经 `produceM2FormalGateReport` 固定合成探针 bundle 过滤 `outerMeta.*`）；`both` 同时执行两套。输入一次性快照成严格 JSON 树（抛错 getter/循环/深度 >64/非有限数/undefined/危险键/symbol/非 plain 对象记结构化失败不抛错），校验器只看快照；verdict deep-frozen；不写盘、不启浏览器、不触 `.team/chrome.lock`；退出码 2 时 stdout 无输出、错误写 stderr。验证：`node --test test/m2/m391-formal-outermeta-preflight-validator.test.mjs --test-concurrency=1`（**14/14 exit 0**）。
- **M394（PR #162 / tower `bbcff67f` / 分支 `11de6cae`）M2 跨工具一致性测试 + M389（PR #154 / tower `14e26e51` / 分支 `7e8f2e30`）M1 侧对照**：M394 仅新增 `test/m2/m394-m2-assembly-producer-cross-tool.test.mjs`（1,232 行 / 8 项），纯 Node 端到端：M370 `tools/m2/assemble-formal-bundle.mjs --report --bundle-out` 与 M346 `tools/m2/produce-formal-gate-report.mjs` CLI 消费同一 bundle 时 report/verdict 逐字段 `deepEqual`、exit 一致（PASS exit 0 与诚实 REJECT exit 1 双例），单字段篡改（bundle 计数/outerMeta/hash/verdict）两路同翻 reject，两 CLI 均拒写 `reports/` 且输入逐字节不变，合成夹具仅 `os.tmpdir()` 临时目录、`t.after` 清理。验证：`node --test test/m2/m394-m2-assembly-producer-cross-tool.test.mjs --test-concurrency=1`（**8/8 exit 0**）；M389 对应对照为 `test/m1-gate/m389-m1-assembly-producer-cross-tool.test.mjs`（640 行 / 7 项，**7/7 exit 0**）；均为合成夹具，非实测证据。
- **M384/M392 local dual-run 接线（PR #155/#156 / tower `d1661532`/`5d616c7c`）**：`tools/m2/local-dual-run.mjs` 增 `--formal`/`--trajectory-source m310|formal` 与 M350 formal 轨迹/断言/seed 读回/DOM readback 接线（M384，+1,420/−15，新 `m384-formal-local-dual-run.test.mjs` 1,802 行 / 19 项、`m343-local-dual-run.test.mjs` +6），其默认 specs 改走 `buildSweepGameSpec`（M392，+39/−8，新 `m392-local-dual-run-sweep-specs.test.mjs` 750 行 / 7 项、`m343` +4），`buildGameSpec` 保留共享 `GAME_STEPS`。验证：`node --test test/m2/m384-formal-local-dual-run.test.mjs test/m2/m392-local-dual-run-sweep-specs.test.mjs --test-concurrency=1` 与 `m343-local-dual-run` 合计 **26/26**（随本轮定向 124/124 一并复跑，exit 0）。
- **M390 docs（PR #161 / tower `c5247d97` / 分支 `651099d8`）、M393 docs/12 §9.7（PR #163 / tower `fe73e5b0` / 分支 `ef3ba15a`+`518bd4d9`）与测试收口**：M390 为纯文档 5 文件 +134/−32（§7.24、M390 文首注记 + §2.28、§14.66 与 README/AGENTS 同步）；M393 为 `docs/12-WORKFLOW-PR-FLOW.md` +36 行（§9.7 第二批经验条目 M373–M392 六小节 + §8 开 PR 前清单 +6 项，r1 fix `518bd4d9` 按 3 项 P2 订正 runner 归属与锁目标/arm-aware 措辞），本轮保留 docs/12 原文不动。本任务在 `fe73e5b0` 树定向复跑全部 exit 0（`hygiene` 5/5、`m383` 6/6、`m387` 27/27、`m388` 31/31、`m391` 14/14、`m394` 8/8、`m389` 7/7、`m384` 19/19、`m392` 7/7，合计 **124/124**；smoke **6/6 exit 0**）；全量运行时未在 `fe73e5b0` 重跑（上一已登记口径见 `11` §14.66 D：`602feba1` 树 4823 tests / 4820 pass / 1 fail / 2 skipped / exit 1）；静态口径 **493 个 `.test.mjs` / 4832 顶层 `^test(` 声明 / 519 个 `test/` 下 `.mjs`**（`602feba1` 485 / 4713 / 511，+8 文件 / +119 声明 = M389 7 + M384 19 + M392 7 + M387 27 + M388 31 + M391 14 + M383 6 + M394 8）。未合入/在途：**M395** completed（分支尖 `a3b694b3`，13 文件 +261/−54，未合入）、**M396** active（分支尖停 `ab008b55`，无新提交）；**M326 L3 登录过期 blocker** 未变。本轮未启动浏览器/模拟器。

### 2.30 M396 内核冷分支 wasm 519,216 B（终查 M408 520,139 B + M411 FontShaper 120,583 B）、M395/M403 跨平台路径与 CI 缺依赖、M397/M402 M1 runner 契约测试、M404 L3 模拟器复跑用法、M406 远程干净环境全量、M407 docs/12 §9.8 与 M412 rfa1 反斜杠拒绝（`a3dd83b6`）

> 本节为 M413 按本 worktree 基点 `a3dd83b6` 与交卷前终查 `tower-base`（`698d429a`→`9e61288b`）实读源码、CLI/导出、测试对账与独立复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值。编号说明：`§2.29` 已被 M383–M394 占用，本节顺延为 §2.30。本树 `a3dd83b6` 产物为内核 **519,216 B / `5cd5d932…b774`**（M396）与 FontShaper **120,527 B / `ca83ccb0…669e`**；交卷前终查 `tower-base f07496a5`（M408 `698d429a` → M411 `9e61288b` → M409 `f07496a5`）已把内核升到 **520,139 B / `3d78f8f8…6427`**（M408）、FontShaper 升到 **120,583 B / `0e6260b6…f136`**（M411），本任务未在 `698d429a`/`9e61288b`/`f07496a5` 复跑测试，实时以 `git rev-parse tower-base-20261224` 与 `hygiene.test.mjs` pin 为准。

- **wasm 基准与 hygiene 钉值（改 Rust 必读）**：本树 `a3dd83b6` 的 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` = **519,216 B / sha256 `5cd5d9329b102a43caadc1c68acdba3a433ddbd6d8883c19f4f32ced5817b774`**（M396，523,029→519,216 B，−3,813 B；`4794b198`..`a3dd83b6` 全同；523,029 B / `c5b58d46…8905` 为 M383–M395 时点值保留）；`hygiene.test.mjs` 精确钉 519216 + 该 sha、预算 ≤584,723 B 不变；M396 分支提交与 hygiene 注释声明：两次离线 `--locked` 重建逐字节相同、exports 23 / imports 0 不变、241-node FULL touched functions 116→116 / codesizes 321,020→307,000 B（−14,020 B / −4.37%）/ bodysizes 124,326→120,055 B、241-box hash `8f3ea1b6…fb83` 与 full 241-row SoA hash `96691f21…cbbd` 不变、`cargo test --offline --locked` 75/0、新测试 5 项在 base 与 M396 wasm 均通过（**本任务未重跑 trace/cargo**，复算字节/sha、直读 pin 并复跑 `hygiene` 5/5 + `m396` 5/5）。**交卷前终查（tower-base `698d429a`，M408）**：内核 wasm **519,216 → 520,139 B（+923 B）/ `3d78f8f857046ab132ea5ced208a98df832663e1ae545409a1507b9a67406427`**，hygiene pin 同步 520139 + 该 sha、预算 584,723 不变（树内直读确认；本任务未复跑）；分支提交声明 codesizes 307,000→298,676 B（−8,324）、241-box/SoA hash 不变、17 inline 夹具 bit-identical、`cargo test` 75/0、定向 Node 502/499/0/3 exit 0、`preFirstLine` 变异有牙。**FontShaper**：`a3dd83b6` 仍为 **120,527 B / `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`**；终查 `tower-base 9e61288b`（M411，分支 `650d7d1e`）为 **120,583 B / `0e6260b6035170e13cacf3f7530f3ae10c47fb171c371b3805ea77599ef7f136`**（cmap 校验跳过 format 14 UVS 子表、仍要求 format 4/12 基础 Unicode 映射；新增 fmt14 夹具与系统字体可用性守卫，分支提交声明离线两建逐字节相同、Noto Sans CJK TTC 可解析，**本任务未复跑**）。touched/codesize 不换算浏览器时延；改 `.rs`/`Cargo.toml`/`Cargo.lock` 仍按 `AGENTS.md` §2C 四件套同提交（重编 `dist/` + 同步 pin + `cargo test` + 定向 Node 套件），同步 pin 时 `m396-box-model-cold-split.test.mjs` 的 M396 artifact pin 也随 M408 一并跟踪当前 wasm（见 `698d429a` 树内测试）。
- **M395 跨平台路径解析与 M403 CI 缺依赖守则（`tools/golden-compare/run-golden-compare.mjs`、`test/compiler/intrinsic-width-proof.test.mjs`）**：M395（tower `9d0ec2f6`）把 tools/tests 中 21 处硬编码路径改为「CLI/env → 相对兄弟目录 → `git-common-dir` 检出」三级解析（与 M105 同约定，保持默认宿主行为与断言强度）；有意测试路径语义的夹具保留并记入 M395 报告。M403（tower `eb413b05`，PR #164 第 2 提交）两处修复：① `runCompare(options)` 先 `assertMode(options.mode)` 再 `loadNodeDeps`（缺 `pixelmatch`/`pngjs` 环境也回到 `/mode/` 错误，不再被依赖加载错误遮蔽）；② `intrinsic-width-proof.test.mjs` 的 R7 mixed fuzz（`lk2Checked >= 500`）与 R7 round-2 neighborhood fuzz（`>= 200`）改用 `findBaselineWasmForLk2()` 定位外部只读基线，找不到时 `t.skip('baseline layout_kernel.wasm not found ...')`（M105 可选外部基线约定），基线存在时阈值与断言不变。**验证口径**：改 `test/<name>/**` 或映射的 `tools/<name>/**` 后须按 `tools/pr-gate/directed-tests.mjs` 的整目录映射复跑（`--test-concurrency=1`），并模拟 CI 缺外部依赖/无同级 `games/`、`typora-wt-audit`、无 `.git` 的干净导出（见 `docs/12` §9.8.5 与 `AGENTS.md` §6.2；不得新增 skip 洗绿、不得放宽阈值）。
- **M397 / M402 M1 formal runner 契约测试与 M412 rfa1 守卫（纯 Node，命令实读）**：
  - `node --test --test-concurrency=1 test/layout-l2-own/hygiene.test.mjs test/layout-l2-own/m396-box-model-cold-split.test.mjs test/m1-gate/m397-m1-formal-runner-conformance.test.mjs test/m1-gate/m402-m1-formal-runner-real-spec-dryrun.test.mjs`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`；本任务在 `a3dd83b6` 树实测 **34/34 pass / 0 fail / 0 skipped / exit 0**，`duration_ms 24052.1502`，日志 gitignored `audit/out/m413/directed.log`）：`hygiene` 5、`m396` 5（M396 241-box/SoA hash 与冷分支基线等价 + artifact pin）、`m397` 13（`tools/m1/formal-window-run.mjs` 对 M369 编排器 / M378 锁驱动 / M391 `check-outermeta.mjs` / M380 装配 CLI 的跨工具契约：dry-run 计划字段一致、显式锁目标校验含 M1 相对 M2 的 `lock-target-conflict` 缺口记录、`reports/` 拒写与临时目录 `--allow-reports-write`、预检 fail-closed、真实 M378 夹具 outerMeta PASS/REJECT 与 27 字段/变异矩阵；不启浏览器、不触真实 `.team`、不内联硬门阈值）、`m402` 11（真实规格 dry-run：M1 preset 390×844、official-golden spec、formal 轨迹、arm 绑定与锁定阈值走默认 dry-run，锁目标缺失报错、计划无 outerMeta 时预检 CLI fail-closed、空白/缺文件输入有牙）。均为纯 Node/临时目录，**不等于 M1 正式窗已跑或已达标**。
  - `node --test --test-concurrency=1 test/golden-compare/*.test.mjs test/compiler/intrinsic-width-proof.test.mjs test/rust-font-baker/*.test.mjs`（带两外部根；本任务实测 **98/98 pass / 0 fail / 0 skipped / exit 0**，`duration_ms 41681.2945`，日志 `audit/out/m413/directed2.log`；覆盖 M395 改过的 `test/golden-compare/{compare-metrics,run-golden-compare}.test.mjs`、`test/compiler/intrinsic-width-proof.test.mjs`（M403 后）、`test/rust-font-baker/*.test.mjs`（含 M412 新增 4 条 `assertBareFileName` 断言））。
  - M412（PR #170，tower `a3dd83b6`）：`tools/rust-font-baker/bake-rfa1.mjs` `assertBareFileName` 无条件拒绝 `'/'` 与 `'\\'`（`basename` 与 `metaFileName` 共用；Windows `path.sep` 为 `\\`、POSIX 下 `\\` 合法但跨平台不安全），`test/rust-font-baker/rfa1.test.mjs` 增 4 条平台无关回归断言（`..\\evil.rfa1`、`\\evil.rfa1`、`sub\\meta.json`、`sub/meta.json` 均抛 `RangeError`）。
- **M404 微信 L3 模拟器复跑用法（docs/10 §2.19 清单已可执行；全部 `[L3-模拟器]` 口径，无 L4 主张）**：
  - 前提：本机微信开发者工具已扫码登录（`check_wechatide_status` → `loginExpired:false`，M326 的登录过期 blocker 已由 M404 实查解除）；用 `get_user_appids --type minigame` 取真实小游戏测试 appid，**明文只写 gitignored `out/` 产物，不进任何跟踪文件**，不打开/修改正式 `minigame-1`。
  - **CLI 调用形态**：直接用 8.3 短路径调用 `wechatide.cmd` 会因 `.ide` 目录哈希（`md5(dirname(execPath)/resources/app.asar)`）失配报 `CONNECT_ERROR`；须用长路径 `C:\Program Files (x86)\Tencent\微信web开发者工具\wechatide.cmd -c dsh <tool>`（或 `for /d` 展开全路径包装），不手工注入端口/令牌。
  - 构建与运行：`node audit/tools/wx-build/build-wx.mjs --synthetic --appid <真实测试号> --wasm crates/audit-font-shaper/dist/audit_font_shaper.wasm --font <宿主字体.ttf> --out <gitignored out 目录>` → `open_project_window --window-mode liteMode` → `simulator_refresh` → `get_simulator_console`（`grep -n audit-wx-build`、`grep -i error`、`grep -n wasm`、`grep -n loadFont`）→ `simulator_screenshot` → `close_project_window` → 复查 `project_list`/`check_wechatide_status`。
  - M404 实跑结果（wt-404 gitignored `audit/out/m404-l3-probe/report.md`，探针包 `audit/out/m404-l3/`，未入库）：开发者工具 `2.02.2612112` / 基础库 `3.18.3`，`subpackage loaded: audit-smoke`、`air1 sections=2 bytes=168 pool=ok poolCount=1`、`probe loadFont family=Arial`、`probe canvas2d ok measure=11.699981689453125`、`probe wasm instantiate ok: audit_font_shaper.wasm exports=…`（17 导出名与 Node 直读同文件逐名逐序一致），`grep -i error` 为空，`simulator-m404.png` 355×769。**EV 判定**：`EV-WASM-01` **L3-模拟器 正向成立**（限未压缩 `.wasm` 单资产、单轮，`.wasm.br`/真机解压/`WXWebAssembly.Global`/SIMD/基础库矩阵/`?v=` 负例未覆盖）；`EV-FONT-01` **L3-模拟器 部分覆盖**（`wx.loadFont` 真实返回 family 字符串；渲染字形/像素特征、`document.fonts` 假壳、`fontEpoch` 失效传播、late-load、失败返回 `null` 模拟器复现、远程字体未覆盖）；`EV-CANVAS2D-01` **L3-模拟器 窄面复证**（API 存在 + 单次 `measureText` 读数；真机 TextMetrics 回退跳动、`getImageData` 耗时、`fontVariantNumeric` 假 style、完整 2D 像素未覆盖）；`EV-PKG-01` L3 复证。**不得写成 L3 全通过或 L4 结论；L4 真机矩阵仍待验**。
- **M406 远程干净环境全量核验（只读 survey，零 diff；非正式计时窗）**：复现方式：`git archive --format=tar.gz -o out/m406/audit.tgz HEAD audit`（无 `.git`/`node_modules`/`out`/`target`）→ `scp` 到 `audit-tencent` 解压 → `env -i HOME="$HOME" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 TMPDIR=/tmp node --test > ../test.log 2>&1; echo $?` → 清理临时目录。M406 在 `8e94f37e` 快照（Node `v22.14.0`，无 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）实测 **tests 4966 / pass 4830 / fail 5 / skipped 131 / exit 1**（`duration_ms 148297.098617`）；5 项失败归因：`intrinsic-width-proof` 2 项缺外部基线 wasm（M403 修复）、Noto Sans CJK TTC cmap format 14 2 项（M411 修复，终查已合入 tower-base）、`rfa1.test.mjs:1175` POSIX 反斜杠 1 项（M412 修复）；skip 131 分桶：外部 typora/pixelmatch/冻结资产/LK2 oracle 98、外部 `games/` 14、Windows 系统字体 12、仅 Windows 守卫 4、非 git 检出 1、远端 SSH opt-in 2。报告在 wt-406 gitignored `audit/out/m406/report.md`（未入库）。**本机带外部根全量口径仍为上一已登记 M390 在 `602feba1` 的 4823/4820/1/2 exit 1**；远程 `env -i` 与本地带外部根是两套口径，不可混用（`AGENTS.md` §6.2、`docs/12` §9.8.5）。
- **M407 docs/12 §9.8 与 M400 docs**：M407（tower `2133ee2e`）仅改 `docs/12-WORKFLOW-PR-FLOW.md` +37/−1（§9.8.1–§9.8.5 五小节 + §8 开 PR 前清单增补），内容为并行维持/串行开单/merge 方式/真实规格 dry-run/CI 缺依赖四类规则，**本轮保留 docs/12 原文不动**；M400 docs（tower `ab243241`，PR #169）为 §7.25/§2.29/§14.67 + README/AGENTS 的上一轮纯文档同步，保留原文。
- **未合入 / 在途（交卷前 10:0x +0800）**：**M409** 已合入 `tower-base f07496a5`（09:58:20，PR #173 merge `d2c0d6de`，分支尖 `7b78d2dc`（Tower 分支 rebase `b1d92326 → 7b78d2dc`，`f07496a5^2`，`:audit` tree `5efc4656` 同 PR #173 head `4cab8589`），新增 `test/m2/m409-m2-formal-runner-conformance.test.mjs` 2,925 行 / 11 项；本任务未复跑）；**M405/M410/M414** active，分支尖分别停 `8e94f37e`/`2133ee2e`/`a3dd83b6`（无新提交）；**M408/M411** 已合入 `tower-base`（`698d429a`/`9e61288b`；PR #171/#172 已合并），PR #170–#173 全合并、无 open PR，本 worktree 基点 `a3dd83b6` 不含它们。M404/M406 两份 survey 已 `merged`（零 diff，证据只在各自 wt 的 gitignored `out/`）。**M1/M2/M3 仍未整体通过**，本轮未启动浏览器/模拟器。

### 2.31 M417 CPU 计时测试、M422/ADR-025 口径、M415/M426 冷拆分与 M429 hygiene 预算-only 新规、M424/M425 wx wasm loader 与引擎 bundle、M430 wx boot 预热、M431/M433 wx mount 计时/grouped counts、M428/M432 mountir 冷路径与 M421/M427 in-process launcher 用法（`691f56fd`，终查 `260ec90b`，落笔收尾 `f6b4a03f`）

> 本节为 M435 按本 worktree 基点 `691f56fd` 与交卷前终查 `tower-base`（`889261bd`→`244f47c6`→`260ec90b`→`f6b4a03f`）实读源码、导出、提交说明、测试对账与独立 smoke 复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值、不改 `docs/12`。编号说明：`§2.30` 已被 M396–M412 占用，本节顺延为 §2.31。**M429 之后 wasm size/sha 只作 provenance**（hygiene 只断言预算 ≤584,723 B + 结构不变量）；**M422/ADR-025 口径**（wx 小游戏合集为最终目标、boot 允许引擎级零模板内核编译预热并单列 `bootPrewarmMs`、正式验收环境为微信小游戏平台 L4 真机性能为准/L3 模拟器仅功能行为佐证）是当前口径单一事实源；交卷前终查（11:08）`tower-base = 260ec90b`、落笔收尾再查（11:12）`tower-base = f6b4a03f`（M430 `889261bd`、M433 `244f47c6`、M431 `260ec90b`、M437 `53d3398b`、M434 `78f89912`、M438 `f6b4a03f` 均为 11:08 后新合入/终查期间合并，PR #186–#190 已合并，M438 未见 PR；本任务未复跑，不预写结果）；`src/` 在终查树为 117 个 `.mjs`（M430 +1、M431 +1）。

- **M429 起 wasm hygiene 预算-only 新规与当前 provenance（改 Rust 必读）**：`test/layout-l2-own/hygiene.test.mjs` 已取消 `assert.equal(byteLength, N)` 与 sha256 常量等值断言，只断言 **预算 ≤584,723 B（`OWN_WASM_BUDGET`，预算不变）**、wasm magic `0061736d`/version 1、非空、`WebAssembly.Module.imports(mod).length === 0`、`exports(mod).length === 23`；`m396`/`m408`/`m415`/`m426` 测试同步删除历史 artifact 精确 size/sha pin（行为哈希、语义等价与变异牙保留）；`AGENTS.md` §1A 第 8 条④/§2B/§2C 同步。当前 dist provenance（只写 hygiene 注释/`console.log`，供评审重建核对）：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **525,926 B / sha256 `6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a`**（M426，`f07496a5` 时点 520,139 B / `3d78f8f8…6427`、M415 时点 525,973 B / `ca7b037c…57a2` 为历史 provenance）；`crates/audit-font-shaper/dist/audit_font_shaper.wasm` **120,583 B / sha256 `0e6260b6035170e13cacf3f7530f3ae10c47fb171c371b3805ea77599ef7f136`**（M411，本批未变）。**改 `.rs`/`Cargo.toml`/`Cargo.lock` 仍须**：`cargo build --release --target wasm32-unknown-unknown --offline --locked --manifest-path crates/<crate>/Cargo.toml` → 拷 `target/wasm32-unknown-unknown/release/<crate_underscored>.wasm` 覆盖 `dist/` → **源码与 `dist/*.wasm` 同提交**；评审仍在空临时 `CARGO_TARGET_DIR` 重编并核对 sha256 与提交的 dist 逐字节一致。预算内增长属正常；冷挂载优化只看冷 touched codesize 与实测时间，不追总字节。定向自检：`node --test test/layout-l2-own/hygiene.test.mjs test/layout-l2-own/m415-style-compile-cold-split.test.mjs test/layout-l2-own/m426-block-fill-cold-split.test.mjs --test-concurrency=1`（M435 未复跑）。
- **M415 / M426 内核冷分支拆分（provenance，不是浏览器时延）**：**M415**（PR #175 / tower `8f16dce0` / 分支 `95f2336d`，9 文件 +1,258/−98）实现 M401 计划：`style.rs` `is_ascii_ws`/`trim_ws` ASCII 快路径 + 冷 Unicode 回退、`fast_int` ≤15 位 f32 快路径；`layout/mod.rs`+`layout/text.rs` `line_height_kind` 把 `parse::<f32>()` 门控到纯数字字符并复用 `CachedLength`；`layout/compiled_style.rs` ASCII 借用 `fs_trim_collapse_cow` + 冷 `fs_trim_collapse_owned`、`fs_parse_px` 小写整数快路径 + 冷 `fs_parse_px_slow`（保 f64 双舍入 parity）、`fs_push_quote_escaped_unit`、`compile_font_signature` 默认形状静态模板 + 冷 `compile_font_signature_general`、`position_layout_flags` 单 match + 冷 `extended_layout_flags`；wasm 520,139→**525,973 B**（+5,834 B；`ca7b037ceca2ab8330c0b81d2c4d7e79bffc5e4c2f14bba6cc3f0fa304da57a2`）；新测试 `m415-style-compile-cold-split.test.mjs`（853 行 / 7 项）。**M426**（PR #181 / tower `61abf50a` / 分支 `e0a208e6`，7 文件 +790/−97）实现 M405 varI 计划：`layout/block.rs` `block_fill` 去重与冷外提（`self_text_empty`、`self_bfc_root`、空 floats 走冷 `clone_float_boxes`、`#[inline(never)]` `block_fill_flow_child` 与 `block_fill_tail`、`first && 无尾 run` 提前返回）；wasm 525,973→**525,926 B**（−47 B；`6ffcd596a2aa0b062ecc0e339961828bb5218864eb3cad312085d00e9285ac0a`）；新测试 `m426-block-fill-cold-split.test.mjs`（591 行 / 5 项，含 4 个单点变异 guard）。两提交均声明两次离线 `--locked` 重建逐字节相同、241-box/SoA hash（`8f3ea1b6…fb83` / `96691f21…cbbd`）不变、`cargo test --offline --locked` 75/0、定向 Node 套件与 smoke 6/6 exit 0（**M435 未复跑 trace/cargo/定向套件**；M415/M426 提交中「hygiene pin 更新」为 M429 之前时点声明，现已被 M429 预算-only 政策取代）。
- **M417 css-state CPU 计时测试**：`node --test test/css-state-compiler/r1-review-regression.test.mjs --test-concurrency=1`（单文件，不占锁）。`P1-3 后代链未命中性能` 三段计时（N=40/k=8 主循环 100 次、prevSiblings、fail-fast 1000 次）把 `performance.now()` 换成 `nowCpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }`（µs→ms，沿用 M89/M93 先例），避免全并行测试负载下跨进程 CPU 抢占拉高墙钟；预热 20 次、best-of-5 批次、`sink` 结果正确性断言、日志与全部阈值（best 单次均值 `<2ms`、best 100 次 `<200ms`、fail-fast `<0.1ms`/`<100ms`）原样不变。
- **M422 / ADR-025 口径（wx 小游戏合集、bootPrewarmMs、L4 为准/L3 佐证；单一事实源 `docs/06` §2.4.3 / `DECISIONS.md` ADR-025 / `docs/07` §8.3.1）**：① **最终目标 = 微信小游戏合集**：主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm`/`audit_font_shaper.wasm`），各分包游戏共享同一 JSVM 与同一内核实例，**不得每分包重复打包/实例化 wasm**；② **允许 boot 阶段引擎级、零模板数据的内核编译预热**：只触发 kernel 函数 **Liftoff 编译**、不接触任何模板/IR/被测数据；`bootPrewarmMs` 单列分项（至少 wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载），**不计入**每款分包游戏首次挂载的保守 `max(frameMs, syncMs)` ≤20ms 门但须并列披露，若某游戏首次触发尚未编译 kernel 函数其增量编译计入该次挂载并披露；③ **模板/组件级预热仍一律禁止并在门内**（`mountTree`、真实模板 `audit_step` 工作、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas、模板布局/绘制/字形/纹理预热）；④ 正式验收环境改为**微信小游戏平台**：**L4 真机性能为准**（`[L4-真机]`）、**L3 微信开发者工具模拟器**仅功能/行为佐证且模拟器数字不作性能门（`[L3-模拟器]`），保留 L1/L3/L4 分层标签；本机 Windows Chrome 159 + AMD D3D11 降为开发期参考/先行预检环境；⑤ **全部数值硬门原样不放宽**，历史口径/`windowValid=false` 账本不回改只追加注记，`docs/12` 未动，**M1 整体未通过现状不变**。
- **M421 M1 in-process formal launcher / 锁回调 / 驱动绑定 / outcome / env builder（纯 Node 模块，无 CLI 主入口）**：`tools/m1/formal-window-launch.mjs`（`M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION='audit-m1-formal-window-launch/1'`、`buildM1FormalWindowLaunchPlan(options)`、`runM1FormalWindowLaunch(options)`）；`formal-window-lock-callbacks.mjs`（`resolveM1FrozenProbeBaseline(options)`、`createM1FormalLockCallbacks(options)`，`M1_FORMAL_HOST_LOAD_WINDOW_MS=200`）；`formal-window-drivers-module.mjs`（`buildM1FormalWindowDriverDeps(input, options)`、`buildM1FormalWindowRunnerInput(input, options)`、`loadM1FormalWindowRunnerInputFromFile(configPath, options)`，`M1_FORMAL_WINDOW_RUNNER_INPUT`）；`formal-window-outcome.mjs`（`aggregateM1FormalWindowOutcome(input)`、`buildM1FormalWindowOutcome(input)`）；`formal-env-manifest-builder.mjs`（`buildM1FormalEnvManifest(rawFacts, options)`，`M1_FORMAL_VIEWPORT={width:390,height:844}`、`M1_FORMAL_DPRS=[1,2]`）。r1 fix 在正式锁前对 >1 arm source 判 `conflicting-sources` fail-closed、dry-run 基线解析只读、outcomeCalled spy 有牙。测试：`node --test test/m1-gate/m421-formal-window-launch.test.mjs test/m1-gate/m421-formal-window-lock-callbacks.test.mjs test/m1-gate/m421-formal-window-drivers-module.test.mjs test/m1-gate/m421-formal-window-outcome.test.mjs test/m1-gate/m421-formal-env-manifest-builder.test.mjs --test-concurrency=1`（静态 10+8+8+6+7=39 项；mission notes 记 directed 101/101 exit 0，**M435 未复跑**）；纯 Node/注入，**未执行真实干净窗、不构成 M1 正式门**。
- **M427 M2 in-process formal launcher / 锁回调 / 驱动绑定 / outcome / env builder（纯 Node 模块，无 CLI 主入口）**：`tools/m2/formal-window-launch.mjs`（`M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION='audit-m2-formal-window-launch/1'`、`buildM2FormalWindowLaunchPlan(options)`、`runM2FormalWindowLaunch(options)`）；`formal-window-lock-callbacks.mjs`（`resolveM2FrozenProbeBaseline(options)`、`createM2FormalLockCallbacks(options)`）；`formal-window-drivers-module.mjs`（`buildM2FormalWindowDriverDeps(input, options)`、`buildM2FormalWindowRunnerInput(input, options)`，拒绝 `outerMeta`/`outerMetaPath` 键）；`formal-window-outcome.mjs`（`aggregateM2FormalWindowOutcome(input)`、`buildM2FormalWindowOutcome(input)`、`toM2FormalRunnerOutcomeOptions(windowOutcome)`）；`formal-env-manifest-builder.mjs`（`buildM2FormalEnvManifest(rawFacts, options)`，必需 sections `os`/`chrome`/`gpu`/`git`/`wasm`、可选 `bundles`，拒绝 self-attestation/exemption/threshold/claim 键）。r1 fix 修 dry-run 只读基线措辞与 outcome 诊断说明。测试：`node --test test/m2/m427-formal-window-launch.test.mjs test/m2/m427-formal-window-lock-callbacks.test.mjs test/m2/m427-formal-window-drivers-module.test.mjs test/m2/m427-formal-window-outcome.test.mjs test/m2/m427-formal-env-manifest-builder.test.mjs --test-concurrency=1`（静态 14+8+6+7+7=42 项；mission notes 记 directed 86/86、full `test/m2` 739/739 exit 0，**M435 未复跑**）；纯 Node/注入，**未执行真实干净窗、不构成 M2 正式门**。
- **M424 wx wasm loader 用法（`L1-static-host-shim`，不是 L3/L4）**：`import { instantiateWxWasm, cleanPackageWasmPath, validateWasmExports, WASM_EXPORT_PROFILES, WX_WASM_ERROR_CODES, WxWasmLoaderError, AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS, AUDIT_FONT_SHAPER_REQUIRED_EXPORTS } from './src/platform/wx/wx-wasm-loader.mjs'`（`src/platform/wx/index.mjs` 已重导出全部符号）。`const r = await instantiateWxWasm('audit_layout_kernel.wasm', { profile: 'layout-kernel', host, readBytes })` 返回 `{ path, hostSource, hostKind, mode: 'wx-path'|'bytes'|'bytes-fallback', usedByteFallback, validatedExports, profile, expectedExports, exportCount, exportNames, instance, module, exports, fallbackReason }`；`options` 可注入 `host`/`hostKind`/`mode`/`imports`/`profile`/`expectedExports`/`bytes`/`readBytes`/`fetch`/`byteHost`/`allowByteFallback`。**包内路径守卫**：只接受相对 `.wasm`/`.wasm.br`，剥离至多一个前导 `./`，拒绝前导 `/`、`..`、盘符/scheme、`?`/`#`、反斜杠、字节源对象（不静默剥查询串）；**宿主适配**：默认 `globalThis.WXWebAssembly → WebAssembly`，兼容 `{instance}`/直接 instance（同步或 Promise）并原样转发 imports；路径 instantiate 失败或标准宿主时走 `arrayBuffer + instantiate` 字节兜底（非标准 wx fetch 只需 `arrayBuffer()`，不做流式编译、不隐式远程下载）；**导出校验**：`WASM_EXPORT_PROFILES` 布局内核 23 导出（必需 16 函数+memory）/字体整形 17 导出（必需列表不含 `__data_end`/`__heap_base`），缺失/类型不符抛 `WxWasmLoaderError` 且不伪造成功。测试：`node --test test/platform-wx/wx-wasm-loader.test.mjs --test-concurrency=1`（静态 12 项）；**仅 L1 静态宿主契约，不构成 L3/L4 证据**。
- **M425 wx-build 共享引擎 bundle / 双 wasm 主包用法（`L1-static-file-bytes-only`）**：`node tools/wx-build/build-wx.mjs --synthetic --appid <测试 appid> --wasm crates/audit-layout-kernel/dist/audit_layout_kernel.wasm --wasm-out <包内路径> --wasm crates/audit-font-shaper/dist/audit_font_shaper.wasm --wasm-out <包内路径> --engine-entry <host.mjs> [--font <宿主字体.ttf>] --out <gitignored out 目录>`：`--wasm` 可重复（`--wasm-out` 按出现顺序位置配对，数量不符 usage/plan 拒绝；单 `--wasm` 保持 M288 语义）；`--engine-entry <host.mjs>` 或 `--engine-bundle [<host.mjs>]`（默认入口 `tools/wx-build/engine-entry.mjs`）在 plan 阶段静态打包到主包 **`shared/audit-engine.js`**（schema `audit-wx-engine-bundle/1`，ES2018 CJS，确定性 sha256，vendored acorn AST 改写，对 `??`/可选链/可选 catch/BigInt 作用域感知降级，缺失模块/非相对 import/动态 import/import.meta/未支持语法 fail-closed）；分包 `game.js` 在工厂内惰性 `require('../../shared/audit-engine.js')` 共享同一 CommonJS 模块缓存；双 wasm launcher 探针（`WASM_URLS`/`probeWasmUrl`/`probeWasm`）；`shared/**` 为保留目标（资产目标冲突拒绝）、plan 阶段 clean 前 fail-closed、package gate 仍 fail 级（主包 >4 MiB 非零退出）。测试：`node --test test/platform-wx/wx-engine-bundle.test.mjs test/platform-wx/wx-build.test.mjs --test-concurrency=1`（静态 7 + 14 项）；**文件字节口径，不等于模拟器加载或真机可用**。
- **M430 wx engine boot prewarm 用法（tower-base `244f47c6` 已合入，#186；本树基点 `691f56fd` 不含；`L1-static-host-shim`）**：`src/platform/wx/wx-engine-boot.mjs`（schema `audit-wx-engine-boot/1`）导出 `bootAuditEngine(options)` 与 `createWxEngineBoot(options)`（`createWxEngineBoot` 在创建时记录 `moduleLoadStartMs` 或接受调用方注入，用于从 `shared/audit-engine.js` 载入前内联脚本起点计时；`boot()` 执行一次完整预热）、常量 `WX_ENGINE_BOOT_SCHEMA_VERSION`/`WX_ENGINE_BOOT_EVIDENCE_LAYER`/`BOOT_PREWARM_LOG_PREFIX='[audit-wx-engine]'`/`BOOT_PREWARM_TREE_KEY='__boot_prewarm__'`/`BOOT_PREWARM_VIEWPORT={width:390,height:844,dpr:2}`/`BOOT_PREWARM_STAGES`/`BOOT_PREWARM_BOUNDARY`/`WX_ENGINE_BOOT_ERROR_CODES`/`WxEngineBootError`。**流程**：经 M424 loader 顺序实例化 `audit_layout_kernel.wasm` 与 `audit_font_shaper.wasm`（profile 23/17），校验导出后以空 descriptor 调 `mountTree('__boot_prewarm__', { viewport })` 触发 `audit_session_new` + `audit_step(FULL, 0)`，校验 `status 0`/`boxCount 0`/`internedStyleCount 1`/`dispose true`，最后 `disposeAll`。**边界（ADR-025 / docs/06 §2.4.3）**：只做引擎级、零模板数据预热，不触碰任何模板/IR/被测数据，不做模板布局/绘制/字形/atlas 预热或实例池/缓冲预分配；`bootPrewarmMs` 分项 `wasmLayoutMs`/`wasmFontMs`/`kernelEmptyStepMs`/`moduleLoadMs` 单列披露，**不计入**每款游戏冷挂载 ≤20ms 门；输出 `[audit-wx-engine]` 结构化行（成功含分项与 `bootPrewarmMs`，失败输出 `failed` 行且绝不输出 `ok`）；可注入 `host`/`byteHost`/`hostKind`/`mode`/`imports`/`readBytes`/`fetch`/`allowByteFallback`/`layoutBytes`/`fontBytes`/`instantiate`/`clock`/`createKernelSession`/`loadFontShaper`/`log`；任意阶段失败 fail-closed 抛 `WxEngineBootError`，不伪造 0 耗时。测试：`node --test test/platform-wx/wx-engine-boot.test.mjs --test-concurrency=1`（静态 14 项，静态计数、M435 未复跑）；**L1 静态宿主契约口径，不是 L3/L4 证据，也不等于 M1 冷挂载门已达标**。
- **M431 wx engine per-game mount timing 用法（tower-base 终查 `260ec90b` 已合入，#188；本树基点 `691f56fd` 不含；`L1-static-host-shim`）**：`src/platform/wx/wx-engine-mount-timing.mjs`（952 行；schema `audit-wx-engine-mount-timing/1`、`MOUNT_TIMING_LOG_PREFIX='[audit-wx-engine]'`）导出 `withMountTiming(options)` 与 `wrapMount(mountFn, options = {})`，以及常量 `WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION`/`WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER`/`FRAME_MS_STATUS`/`WASM_COMPILE_TRACE_STATUS`/`MOUNT_TIMING_STAGES`/`MOUNT_TIMING_MS_FIELDS`/`MOUNT_TIMING_COUNT_FIELDS`/`MOUNT_TIMING_OPTIONAL_FIELDS`/`WX_MOUNT_TIMING_ERROR_CODES`/`WxEngineMountTimingError`。可注入 clock 记录每款分包游戏进入 mount 的 `syncMs` 及分项（normalize/template compile/kernel mount/font open/boxes 等按实际可得 hook），`frameMs` 未接 renderer 时恒 `null` 并显式注明 status（不以 0 冒充），缺失/非法输入 fail-closed 抛 `WxEngineMountTimingError`、不输出 misleading ok；r1 fix `46acaafc` sanitize 非法 stage 名并拒绝 round6 overflow。测试：`node --test test/platform-wx/wx-engine-mount-timing.test.mjs --test-concurrency=1`（静态 15 项，1,210 行；M435 未复跑）。**L1 静态宿主契约口径，不是 L3/L4 证据。**
- **M428 / M432 / M433 mountIR 冷 JS 路径用法与不变量（原型层，非浏览器性能门）**：`prototypes/mountir/draw-plan.mjs`：M428 把 glyph snap 拆为 `_snapNativeGlyphItem(item, glyphMetrics, nativeEntry)`/`_snapLegacyGlyphItem(item, glyphMetrics)`，`applyKernelDrawList(drawItems, options)` 仅对 `kindLabel==='glyph'` 调校验分发器、非 glyph 项原样透传；冷挂载 `deferPoolPacking` rebind 不再调 `_writeTextBinding`（kernel draw items 已写 glyph 索引/AUX0），`scratchGlyphs` 首次 `_writeTextBinding` 惰性分配。**M433**（tower-base `244f47c6` 已合入，#187；本树基点 `691f56fd` 不含）：`applyKernelDrawList(drawItems, options = {}, groupedCounts = null)` 第三参为每组件 drawItem 数（数组/typed array、长度 === `components.length`、非负整数、总和 === `drawItems.length` 才启用显式分组，否则回退 `_groupKernelDrawItemsFallback` 保持 2 参/旋转/交错输入逐字节等价）；`own-kernel-session.mjs` `_syncPoolFromKernel` 组件循环前建 `compItemCounts`（`continue` 组件记 0）并传入。`prototypes/mountir/text-atlas.mjs`：M432 `ensureNativeGlyphPages(glyphMetrics, { bundle, instancesData, usedCodePoints })` 优先用显式 `usedCodePoints`，否则当 `buildGlyphAtlas` 记录的一次性 `glyphMetrics.buildUsedGlyphCodePoints`（仅 `nativePlan.ok && maxPageIndex > 0` 时写入）存在则消费并删除，否则回退 `collectUsedGlyphCodePoints`；`options.skipClearRect === true` 才省去新画布上的 `clearRect`（默认保留守 m318 pin；O3 计时字段不变）。测试：`node --test test/mountir-kernel/m420-cold-js-path.test.mjs test/mountir-kernel/m419-atlas-cold.test.mjs test/mountir-kernel/m433-grouped-counts.test.mjs --test-concurrency=1`（静态 5 + 6 + 5 项；M432 提交声明 `test/mountir-kernel/*.test.mjs test/mountir/*.test.mjs test/smoke.test.mjs` 362/362 exit 0，**M435 未复跑**）。
- **M416 远程干净环境全量复核（survey 口径，非正式计时窗）**：M416（merged survey，零 diff，分支尖 `f07496a5`）在 `audit-tencent`（Ubuntu 24.04.4、Node `v22.14.0`）对 HEAD `f07496a5` 跑 `env -i` 全量 `node --test`：**exit 0，tests 4992 / pass 4860 / fail 0 / skipped 132 / duration 151631 ms**（报告口径；报告在 wt-416 gitignored `audit/out/m416/report.md`，未入库）；M406 的 5 项失败全部消除（R7 mixed/round-2 按 M403 转 skip，font-authority/font-shaper/rfa1 转 pass）。与 M406 在 `8e94f37e` 的 4966/4830/5/131 exit 1 对比；**远程 `env -i` 与本机带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 是两套口径不可混用**；本机上一已登记全量为 M390 在 `602feba1` 的 4823/4820/1/2 exit 1（详见 `11` §14.66 D / §14.69 F）。
- **落笔收尾新合入（11:12 +0800 时点，`tower-base f6b4a03f`；不在 M415–M432 批次、本任务未复跑）**：**M437**（PR #189，tower `53d3398b`，11:09:19，分支尖 `61528ebc`，4 文件 +816/−20：`tools/wx-build/build-wx.mjs` +165、`engine-entry.mjs` +75（把 M430 wx engine boot prewarm 接入 launcher）、新 `test/platform-wx/wx-engine-launcher.test.mjs` 566 行 / 6 项、`wx-build.test.mjs` +30；merge tree `94e85e1b` 同 PR #189 merge `2589374c`）；**M434**（PR #190，tower `78f89912`，11:09:52，分支尖 `f970a337`，6 文件 +460/−35：wasm provenance 525,926→**525,702 B / `1128cfad94e62d01117411eeabfed4a5c338d149f40eaeaaf5e46f2f6a84f47a`**（−224 B，M429 预算-only 不钉精确值）、`layout/cache.rs`/`mod.rs`/`audit_abi.rs`/`hygiene.test.mjs` + 新 `m434-cache-cold-trim.test.mjs` 330 行 / 3 项；提交声明离线两建逐字节相同、241-box/SoA hash 不变、327-box 冷夹具逐位相同、`cargo test` 75/0、定向 522/519/0/3 exit 0，**本任务未复跑**；merge tree `29ef51f8` 同 PR #190 merge `77251f3a`）；**M438**（tower `f6b4a03f`，11:10:57，分支尖 `b4f64f26`，3 文件 +595/−5：`prototypes/mountir/draw-plan.mjs` +106、`own-kernel-session.mjs` +4（same-template shared text geometry）、新 `test/mountir-kernel/m420-shared-geometry.test.mjs` 490 行 / 8 项；11:12 时点未见 GitHub PR）。
- **未合入 / 在途（交卷前 11:12 +0800）**：**M436**（wx L3 engine probe harness script，`completed` 4/4，分支尖 `b458cc75`，2 文件 +2,088：`tools/wx-evidence-prep/wx-l3-engine-probe.mjs` 998 行 + 测试 1,090 行 / 18 项；固定 13 步 wechatide 工具序列、fail-closed、仅 `[证据层级:L3-模拟器]` 标签、拒写 `audit/reports`；fake runner 单测、未启动模拟器）**未合入 `tower-base f6b4a03f`**、待评审，不预写运行结论；**M430/M431/M433** 已合入 `tower-base`（`889261bd`/`260ec90b`，PR #186/#187/#188），**M437/M434/M438** 已合入 `f6b4a03f`（PR #189/#190 已合并，M438 未见 PR）。**M1/M2/M3 仍未整体通过**，本轮未启动浏览器/模拟器。

### 2.32 M440 dec2flt 去除（numparse）/ M442 wx 最小 WebGL2 渲染器 / M443 M1 runner bootPrewarmMs 与零模板 kernel 预热 / M444 wx mount timing 接线 / M436 wx L3 探针脚本与 M446 真实 L3 暴露的 4 缺陷 / M438+M445 mountIR 原型冷路径用法（`fad90ec3`）

> 本节为 M451 按本 worktree 基点 `fad90ec3`（`tower-base-20261224` 同值）实读源码、导出、提交说明、测试对账与独立 smoke 复跑整理的**用法续表**，纯文档、不启动浏览器/模拟器、不改任何硬门阈值、不改 `docs/12`、不改 §14.70。编号说明：`§2.30` 已被 M396–M412 占用、`§2.31` 已被 M435 占用，本节顺延为 §2.32。**M429 之后 wasm size/sha 只作 provenance**（hygiene 只断言预算 ≤584,723 B + 结构不变量）；**M422/ADR-025 口径**（wx 小游戏合集为最终目标、boot 允许引擎级零模板内核编译预热并单列 `bootPrewarmMs`、正式验收环境为微信小游戏平台 L4 真机性能为准/L3 模拟器仅功能行为佐证）继续为当前口径单一事实源；PR #191–#199 全合并、远端/内层 `main` = `a6f7a730`（tree `9f0dd305` 同 `fad90ec3:audit`）；**M1/M2/M3 仍未整体通过**。

- **M440 起 wasm provenance 与 rebuild/自检命令（改 Rust 必读）**：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` 当前 **527,621 B / sha256 `da426b5f5bd40a8d7240b8cfa9861431e6fdb89dbd6f45b0b3888bc4144e1bf5`**（M440，PR #196；`f6b4a03f`..`d86fd161` 为 M434 的 525,702 B / `1128cfad…f47a`），**预算 ≤584,723 B 不变**；`crates/audit-font-shaper/dist/audit_font_shaper.wasm` **120,583 B / `0e6260b6035170e13cacf3f7530f3ae10c47fb171c371b3805ea77599ef7f136`**（M411，本批未改）。`test/layout-l2-own/hygiene.test.mjs` 只断言预算/结构不变量（magic `0061736d`/version 1/非空/imports 0/exports 23），`:703-706` 注释记 provenance（`525,702 -> 527,621 B (+1,919 B)` 与 sha）。改 `.rs`/`Cargo.toml`/`Cargo.lock` 仍须 `cargo build --release --target wasm32-unknown-unknown --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml` → 拷 `target/wasm32-unknown-unknown/release/audit_layout_kernel.wasm` 覆盖 `dist/` → **源码与 `dist/*.wasm` 同提交**；评审在空临时 `CARGO_TARGET_DIR` 重编核对 sha256。定向自检：`node --test test/layout-l2-own/hygiene.test.mjs test/layout-l2-own/m440-dec2flt-removal.test.mjs --test-concurrency=1`（静态 4 项新增；M451 未复跑）；M440 分支提交另声明 `cargo test --offline --locked` 76/0、定向 Node（layout-l2-own + kernel + mountir-kernel）545/542/0/3 exit 0、两次独立空目录重建逐字节相同（**分支声明，M451 未复跑**）。
- **M440 `layout/numparse.rs` 数字解析不变量（`crates/audit-layout-kernel/src/layout/numparse.rs`，285 行）**：`scan_number` + Clinger exact f64/f32 快路径 + `#[cold]` std `FromStr` 回退，替换 `style.rs`/`layout/mod.rs`/`compiled_style.rs`/`box_model.rs`/`grid.rs`/`intrinsic.rs` 中全部 22 处 float `parse::<f32/f64>()`；`fs_parse_number` 保持 f64→`as f32` 双重舍入（对齐 JS `Number()`+`Math.fround`，M306 P1-1）；整数 `parse` 与 `audit_abi` u32 parse 保持 std；域外值（溢出/下溢/次正规/超 19 位有效数字/巨指数/inf/nan/字母形式）走冷 std 回退并 bit-exact（Variant A：dec2flt 仍在二进制内作冷回退）。改此路径须保 241-box/SoA hash（`8f3ea1b6…fb83`/`96691f21…cbbd`）、M434 fixture 与新 146-box 数字语法 fixture `74a08b51…bb13` 逐位一致；**touched codesize 不换算浏览器时延**。
- **M442 wx 最小 WebGL2 渲染器用法（`src/platform/wx/wx-mount-renderer.mjs`，1,570 行；`L1-static-host-shim`）**：`import { createWxMountRenderer, inspectWxDrawPlan, freshWxFrameRecord, WxMountRendererError, WX_MOUNT_RENDERER_SCHEMA_VERSION, WX_MOUNT_RENDERER_EVIDENCE_LAYER, WX_MOUNT_RENDERER_BACKEND, GL_COUNTER_MODE, PARAM_TEXTURE_ROWS, DEFAULT_CLEAR_COLOR, SUPPORTED_PRIM_MODES, FRAME_MS_STATUS, WX_MOUNT_RENDERER_ERROR_CODES } from './src/platform/wx/wx-mount-renderer.mjs'`（schema `audit-wx-mount-renderer/1`、backend `webgl2-instanced`、`GL_COUNTER_MODE='internal'`、`PARAM_TEXTURE_ROWS=32`）。`const renderer = createWxMountRenderer({ canvas?, host?, gl?, clock?, ... })`（注入 wx 原生 `canvas`（无 `style`）或 wx `host.createCanvas()`、`gl`、`clock`）；消费 `MountDrawPlan` 输出（`pool.slotF32` + `flushUploads` ranges + `getDrawSegments`），按 208B/13-vec4 实例布局 + mountIR 共享 GLSL ES 3.00 shader 上传脏区并绘制 `primMode 0/1/2/5`（硬件 scissor 分段）。**fail-closed**：不支持的 primMode（3/4/其他）、非有限 primMode word、越界 gradient `paramRow`、非有限 glyph 索引在**任何 GL 调用前**抛 `WxMountRendererError`（结构化错误码 + 累计计数，不部分绘制）；`frameMs`/`frameMsStatus`/`getFrameMeasurement()` 供 M431 计时（clock 不可读/非有限/非单调时 `frameMs=null` + not-measured，不伪造 0）；另暴露内部 GL 计数、可选 timer-query `gpuMs`、GL 资源账本与幂等 `dispose()`。测试：`node --test test/platform-wx/wx-mount-renderer.test.mjs --test-concurrency=1`（1,929 行 / 21 项静态；fake GL2 + 真实 MountDrawPlan preset 集成；M451 未复跑）。**L1 静态宿主契约/纯 Node fake GL，不是 L3/L4 证据；renderer→frameMs 接线由 M450 在途推进。**
- **M443 M1 runner `bootPrewarmMs` 披露与零模板 kernel 编译预热用法（纯 Node/注入，不是 M1 正式门）**：`tools/m1/formal-window-run.mjs` 导出 `buildM1BootPrewarmDisclosure(input, options?)`、`validateM1BootPrewarmDescriptor(descriptor)`、`runM1KernelCompileWarmup(options?)` 与常量 `M1_BOOT_PREWARM_SCHEMA_VERSION='audit-m1-boot-prewarm-disclosure/1'`、`M1_BOOT_PREWARM_ITEMS`（五项 M430 对齐 `moduleLoadMs`/`wasmLayoutMs`/`wasmFontMs`/`kernelEmptyStepMs`/`webglShaderMs`）、`M1_BOOT_PREWARM_TIMING_KEYS`、`M1_BOOT_PREWARM_NEGATIVE_KEYS`、`M1_BOOT_PREWARM_BOUNDARY`（`includedIn20msGate=false`/`countedInColdMountSyncMs=false`/`completedBeforeFirstMount=true`）、`M1_BOOT_PREWARM_TREE_KEY='__boot_prewarm__'`、`M1_BOOT_PREWARM_VIEWPORT={width:390,height:844,dpr:2}`、`M1_BOOT_PREWARM_ERROR_CODES`。**用法**：runner `options.bootPrewarm` 传引擎级 boot 分项对象或 provider 函数（runtime provider 在锁前运行；`plan.bootPrewarm` 更新、`report.disclosure.bootPrewarm` 注入；outerMeta 严格快照与 M388 顶层键不变）；launcher 顶层 `bootPrewarm` 与 `callbacks.bootPrewarm` 互斥（同时提供判 `duplicate-option`），预检 exit 2、非 plain object 判 `invalid-option`，launch envelope 单列 `bootPrewarmMs`/`templateLevelWarmupPoints`/`wasmInstantiateCallsDuringMountIR`/`bootPrewarm` 并与 runner plan 交叉核对。`runM1KernelCompileWarmup` 仅用空 descriptor `mountTree('__boot_prewarm__', { viewport })` 在真实 kernel session 上触发零模板 Liftoff 预编译（模板 options/descriptor、模板触碰计数 fail-closed）；r1 `9dde60f2` 把 `layoutBytes` 路径 wasm compile/instantiate 移出 `kernelEmptyStepMs`（bucket 从 instantiate 结束起算，instantiate 单列 `wasmInstantiateMs`，非 bytes 路径 `null`）。**边界**：只允许引擎级零模板内核编译预热；模板/组件级预热（`mountTree` 真实模板、`audit_step` 真实模板工作、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas 等）仍禁止且在门内；`bootPrewarmMs` 不计入 `max(frameMs, syncMs)` ≤20ms 门但须并列披露。测试：`node --test test/m1-gate/m443-boot-prewarm.test.mjs --test-concurrency=1`（1,222 行 / 16 项静态；M451 未复跑）。**M451 未在真实干净窗执行、不构成 M1 达标。**
- **M444 wx mount timing 接线用法（`L1-static-host-shim`；`tools/wx-build/engine-entry.mjs` 与 `build-wx.mjs`）**：`engine-entry.mjs`（175 行）re-export `wxEngineBoot`/`wxWasmLoader`/`mountTiming` 命名空间并导出 `withMountTiming`/`wrapMount` 等 M431 API（保持零 `node:` 与 ES2018/CommonJS bundle 降级兼容）。存在 `--engine-bundle` 时，`build-wx` 生成的子包 `games/<id>/game.js` 工厂保留 M425 惰性 `require('../../shared/audit-engine.js')` + `{ gameId, engine }` 形状，并新增带计时入口 **`mount(mountFn, options)`** 与 **`createGame(options).mount(mountFn, options)`**（内部调共享 bundle `withMountTiming({ gameId, ... })`，稳定行 `[audit-wx-engine] mount game=<id> ...` 写 `console.log`，失败写 `console.error`）；`frameMs` 在未接 renderer 时仍 `null`/not-measured。**fail-closed**：缺失/抛错/不一致 timing API、非法或覆盖 `gameId` 的 options、非函数 mount、thenable 结果均 `ok:false` + mount failed 行（不输出误导性 ok）；`runTimedMount` 与 `mergeTimingOptions`/`pickFailureLogger` 均有异常守卫（r1 `7dab6b84`）。无 engine bundle 时子包入口与 M288/M425 逐字节相同。测试：`node --test test/platform-wx/wx-engine-mount-timing-wiring.test.mjs test/platform-wx/wx-engine-launcher.test.mjs --test-concurrency=1`（748 行 / 11 项 + 575 行 / 6 项静态；M451 未复跑）。**不是 L3/L4 证据。**
- **M436 `wx-l3-engine-probe.mjs` 用法与已知 4 缺陷（M446 真实 L3 暴露；M448 修复在途，先读 `11` §14.71 D 再用）**：`node tools/wx-evidence-prep/wx-l3-engine-probe.mjs --project <绝对 project 目录> --out <gitignored out 目录> [--wechatide <wechatide.cmd 长路径>] [--skill-version 0.4.2] [--open-wait-ms 8000] [--refresh-wait-ms 12000] [--close-wait-ms 2000] [--filter audit-wx-build --filter audit-wx-engine] [--error-pattern 'error|exception|…']`（CLI 解析 `--wechatide` > `WECHATIDE_CLI`/`WECHATIDE_PATH` > 默认长路径 `C:\Program Files (x86)\Tencent\微信web开发者工具\wechatide.cmd`）。固定 13 步（`01-status`→`02-projects-before`→`03-open(liteMode)`→8s→`04-refresh`→12s→`05-console-all`→`06-console-audit`→`07-console-error`→`08-console-wasm`→`09-console-loadfont`→`10-screenshot`→`11-close`→2s→`12-projects-after`→`13-status-after`），原始 `.out`/`.err` + `summary.json`（schema `audit-wx-l3-engine-probe/1`、`[证据层级: L3-模拟器]`、`realDeviceVerified:false`、`scopeNote` 模拟器数字不作性能门）；exit 0=ok / 1=fail-closed / 2=usage；拒写 `audit/reports`（大小写不敏感）、拒 out 等于/位于 project 内。测试：`node --test test/wx-evidence-prep/wx-l3-engine-probe.test.mjs --test-concurrency=1`（1,507 行 / 22 项静态；fake runner，M451 未复跑）。**真实 L3 已暴露 4 缺陷（M446，未修前勿把 `ok:true` 当可靠证据）**：① `:834-835` `ok` 不含正向 flag → 零证据仍 `ok:true`（run 1 假绿）；② `:418-420` error 命令 `grep -iE '…'` 在真实 wechatide 0.4.2 CLI 恒空（真实 `get_simulator_console --command` 仅字面量 substring + 独立 `-n`/`-i`，**不支持 `-E`/`-iE`/组合 flag/`|` 交替/多 `-e`**；应使用 `grep -n <单一字面量>` 如 `grep -n audit-wx-build`，客户端过滤也行）；③ `:414-416` audit 命令 `grep -nE '…|…'` 恒空 + `grep -n .` 省略 4–6 行导致缺 line 4/5 关键证据；④ `:36-38`/`:554-566` 固定 sleep 无就绪轮询/重试（run 1 首次编译偏慢只拿到 line 1）。**M448 修复并合入前，探针脚本产出仅按 M446 报告口径引用（run 2 正向证据仅 `[L3-模拟器]`，非 M436 验证通过）。**
- **M438 / M445 mountIR 原型冷路径不变量（纯 Node 原型层，非浏览器性能门）**：`prototypes/mountir/draw-plan.mjs` 与 `own-kernel-session.mjs`：M438 通过 `MountDrawPlan._sharedTextGeometry` 让同模板实例共享一个 frozen 文本几何对象（按 compiled template + node 缓存、effective-box/node-field/glyph-metrics 指纹；预设场景 38 bindings → 9；跨模板/不同盒/metrics 不共享；frozen 拒原地改；legacy mount/`applyKernelDrawList` rebind/L1 update 同源）；M445 在 poolSync plan build 跳过无槽 nodeMeta 查找（211 → 61）、仅 progress/text 节点分配 `localBox` 并写 `kernelBox: null`（211 → 61 boxes，13-key 形状不变）、`textValues.get` 单次查找 + resolved 标志保留原 has+get 回退语义与 string 快路径。测试：`node --test test/mountir-kernel/m420-shared-geometry.test.mjs test/mountir-kernel/m445-drawitems-build.test.mjs --test-concurrency=1`（490 行 / 8 项 + 524 行 / 3 项静态），并保持 M428/M433 既有哈希 `f2b575f5…`/`273d092b…` 逐字节等价（**M451 未复跑**）。**浏览器侧收益未测。**
- **M446 / M441 / M439 只读 survey 与 `bootPrewarmMs` 观测（报告在各自 wt gitignored `audit/out/`，未入库，非性能门）**：M446（`wt-446/audit/out/m446-l3-probe/report.md`）真实 L3 端到端验证：run 1 假绿、run 2 正向（`bootPrewarmMs=171.6`、双 wasm exportCount 23/17、`loadFontFamilies=["Arial"]`，但 `console.audit`/`console.error` 恒空、缺 line 4–5），并做 `diag`/`diag2` grep 语义诊断；M441 首轮（§14.70）`bootPrewarmMs=93.7`、diag1 `120.6`、diag2 `85`——4 次单轮孤立的 `bootPrewarmMs` 跨度 **85–171.6 ms**（含冷启动/时序抖动），**仅 `[L3-模拟器]` 单次观察、不是性能门，不取均值/中位数、不据此推断真机或 ≤20ms 冷挂载**。M439（`wt-439/audit/out/m439/wx-renderer-plan.md`）为 wx renderer 可行性调查（最小路径 → M442 实现，M450 接线在途）。在途（落笔时 `active`，不预写）：M448（fix wx L3 probe 4 bugs）、M449/M452（冷路径 profile survey）、M450（wire wx renderer into mount timing）、M453（stabilize remaining wall-clock test）。

---

## 3. Windows Chrome 槽位与 `chrome.lock` 规程

### 3.1 位置定位（Tower worktree 最容易犯的错）

锁和槽**永远**在主工作树根目录的 `.team/` 下，**不在你自己的 Tower worktree 里**（worktree 内通常根本没有 `.team` 目录）：

```bash
# 在任意 worktree 内求主工作树根目录（可靠算法）：
COMMON_DIR=$(git rev-parse --path-format=absolute --git-common-dir)
# 例如 COMMON_DIR = D:/Projects2027/lowpoly-game/.git
MAIN_ROOT=$(dirname "$COMMON_DIR")
echo "$MAIN_ROOT"          # D:/Projects2027/lowpoly-game
TEAM_DIR="$MAIN_ROOT/.team"
SLOTS_DIR="$MAIN_ROOT/.team/slots"
CHROME_LOCK="$MAIN_ROOT/.team/chrome.lock"
```

绝不要在 `.tower/worktrees/wt-N/.team/` 下自建锁或槽，那对其他会话完全不可见，等于没有互斥（ADR-002）。

### 3.2 三类任务的锁/槽规则（`AGENTS.md` §5.3、根 `.team/README.md`、HANDOVER `06`）

| 任务类别 | 占锁 / 占槽规则 | 具体要求 |
|---|---|---|
| 纯 Node `npm test` / 单测 / M0a 静态扫描 | **不占锁不占槽** | 任何时候单次运行都可以；不要并发循环跑多个 `npm test`；若别人正持 `chrome.lock` 做正式计时，你不要额外跑重型 Node 构建 |
| 确定性浏览器门（M0b DOM 采样、M21 批原型像素自检、像素/盒对拍等） | **占 1 个 slot（`.team/slots/`），不占 `chrome.lock`** | 启动前确认 `chrome.lock` 不存在；用 `'wx'`（原子创建，已存在即失败重试）在 `slots/` 创建唯一 `slot-<任务>-<pid>.lock`（内容写 `owner/task/pid/start`）；**目录内活跃槽总数 ≤2、同一执行者只占 1 个槽**。活跃计数过滤掉 `README.md`、`V5-CLEANUP*`、`released*` 与含 `.released-` 的文件。若运行中出现了 `chrome.lock`：不再启动新的浏览器子任务，已在跑的允许自然结束后立即释放槽 |
| 正式计时 / 性能 A/B 门（M0b 四块基线、M1 `frameMs` 硬门、M2 峰值帧与 `wallToSettled`） | **独占持 `chrome.lock`** | 建锁前严格循环排空等待：① `slots/` 活跃非计时槽 = 0；② OS 全局 `chrome.exe` 进程数 = 0（Windows 可用 `tasklist /FI "IMAGENAME eq chrome.exe" /NH` 计数，排除无匹配行的提示串）；③ `.team/chrome.lock` 不存在。连续两轮（间隔 ≥5s）均满足后用 `fs.openSync(lockPath, 'wx')` 原子建锁，内容写 `owner`、`task`、`pid`、随机 128bit `token`、`startIso`/`startEpochMs`、`quiet: 1`。建锁后立即复测 `slots` 与 `chrome.exe` 数记入 `preSlotsBeforeLock` / `preChromeCount`；若已非 0（刚挤进来别的进程），按归属释放锁并判本轮作废 |

### 3.3 正式计时 `windowValid=true` 完整条件（`06` §4.3，缺一不可）

- **排空与建锁**：`drainTimedOut=false`、`slotsBeforeLock=0`、`preSlotsBeforeLock=0`、`preChromeCount=0`、`lockCreatedByWrapper=true`（wrapper 原子 `wx` 创建）。
- **锁全程归属**：`lockHeldThroughout=true`（每次健康检查锁存在且 `pid`+随机 `token` 都匹配）、`lockMissingDuringRunCount=0`。
- **锁释放核验**：`lockReleased=true`、`lockExistsAfterRelease=false`（释放后 `.team/chrome.lock` 不存在）。
- **尾态进程与上下文**：`postChromeCount=0`（关闭 browser 后**仍持锁**实测，轮询最多 15s）、`postSlotsBeforeRelease=0`、`contextsOpenAtEnd=0` / `openContextsAfterClose=0`。
- **外来进程隔离**：`foreignChromeMax=0`——`foreign = 全部 chrome.exe − own`（`own` 为本浏览器 root PID 的 **OS 进程树后代闭包**，须包含 `--type=crashpad-handler`；CDP `SystemInfo.getProcessInfo` 会漏 crashpad，见 `#279` 实证）。
- **退出码与错误**：`scriptExitCode=0`（必须由**外层 wrapper** 在子进程退出后记录，不能由子进程退出前自报）、`pageErrorsTotal=0`、业务断言无意外失败；且 `windowValid` 必须在所有结果写盘、退出码确定之后计算（吸取 `perf-cases` U5 在 gate 前算 `windowValid` 的教训）。
- **pre/post 探针漂移门**：锁内 `preWindow` 与 `postWindow` 固定吞吐探针相对冻结基线偏离均在 **±25%** 内（比值 ∈ `[0.75, 1.25]`）且 `probesPass=true`；采样次数与取值规则跑前写死，超 25% 直接 `windowValid=false`，**禁止看数据不好后临时加跑探针挑绿**。
  - **M83（merge `91a1ce7`）探针方法更新注记（阈值未变）**：`tools/bench-baseline/wrapper.mjs` 的 `PROTOCOL_POLICY.probeMethod` 现默认 `'segmented-median-v2'`（`probe-sampling.mjs`：`KERNEL_PROBE_V2_METHOD` 为 `wasmVersion='41fca03'`、9 段 × 每段 5 pass median-of-medians、CV<3% 连续 5 次门控预热且轮数写死 6..20；锁外 CPU 探针 9 段 × 5 pass 预热 4..12 轮 CV<3%），`thresholdPct=25`、`probeRatioMin/Max=0.75/1.25`、`driftRatioMin/Max=0.75/1.25`、`maxLoadPct=60`、`postProbeRunsFixed=1` **全部保持原值零放宽**。传 `--probe-method legacy` 可切回旧 35 轮交错探针。
  - **资产路径与回退陷阱（已由 M105 更新）**：M105 后 `probe.mjs` 已移除硬编码 `D:/Projects2027/...` 路径，改为 `resolveKernelProbeAssetPaths`（支持显式参数、`AUDIT_KERNEL_PROBE_FRAMES_JSON`/`AUDIT_KERNEL_PROBE_WASM_DIR`/`AUDIT_KERNEL_PROBE_BASELINE_JSON`/`AUDIT_TYPORA_PERF_ROOT` 环境变量、`AUDIT_TYPORA_ROOT`/`AUDIT_LAYOUT_ROOT` 兄弟目录与 `git-common-dir` 推导主根下的 `typora-wt-audit`/`typora-wt-layout`/`typora-perf` 相对候选）。若外部冻结探针资产不存在，v2 探针会回退 `cpu-loop-v2-fallback` 并写 `fallbackFrom` 与 `fallbackReason: 'kernel-probe-assets-unavailable'`（不产生 `ratioValues`，因此 `lock-lib` `evaluateWindowValid` 必判 `windowValid=false` 不会洗绿）——正式报告解读必须先确认实际使用的探针 `mode`/`method` 为真实 `kernel_step` 探针而非 CPU 回退。
  - **M231 外层 CPU 探针子进程隔离注记（2026-12-25，阈值未变）**：M228 attempt-3 / M229 attempt-4 的 `outerPostDriftRatio` 2.9374 / 2.9094 经 M230 根因调查确诊为长驻 Node wrapper 进程内 V8 MemoryReducer idle Mark-Compact（reduce）GC 使纯 JS `runCpuLoopProbeV2` 从 ~1.9ms 掉档到 ~5.3ms（2.75–2.94x）的伪漂移（fresh Node 子进程 7/7 次 1.966–2.025ms；同进程 WASM `kernel_step` 正常 0.986）。**M231**（PR #31 merge `c6f3dcc`）把 `outerPreCpu`/`outerPostCpu` 改为在全新短生命周期 Node 子进程执行同一冻结 `segmented-median-v2` 探针（`tools/bench-baseline/cpu-probe-child.mjs` + `probe.mjs` `runCpuLoopProbeInFreshProcess`，`spawnSync(process.execPath, ...)`，严格校验冻结参数 `thresholdPct=25`/`aluIterationsPerPass=1000000`/`scanPassesPerPass=4`/`workArrayLength=8192`/`segmentCount=9`/`passesPerSegment=5`），`outerMeta` 记录 `outerCpuProbeTransport={isolation:'fresh-node-child-process',pre:{childPid,exitCode,ok},post:{...}}` 与 `outerCpuProbeFailure`；子进程失败时 probe 记 `mode='node-cpu-probe-child-failed'`、`primaryMs/primaryUs=null`、`pass=false`，`outerPostDriftRatio` 保持 `null` 不造数，pre 失败未建锁退出 94、post 失败置 `scriptExitCode=94` 由既有 `scriptExitCodeZero` 检查判 `windowValid=false`。`PROTOCOL_POLICY`、`CPU_PROBE_V2_METHOD`、`KERNEL_PROBE_V2_METHOD`、`lock-lib.mjs`、`applyOuterWindowVerdict` 零改动；±25% / `[0.75,1.25]` / `<60%` 硬门零放宽。
  - **历史账本边界（M235 更新）**：M34 两次 `windowValid=false` 历史报告（`reports/baseline/` 的 `outerMeta-attempt-1.json`/`outerMeta-attempt-2.json`/`c8b2f04-four-blocks.json`/`C8B2F04-BASELINE-REPORT.md`/`BASELINE-CLEAN-WINDOW-REPORT.md`）原样保留不改写；M228 attempt-3 与 M229 attempt-4 两次 `windowValid=false`（仅存 gitignored `out/`，未入库）亦如实挂账、不追溯改判。**M232 attempt-5（2026-12-25，M231 子进程隔离修复后首次正式窗）已首次达成 `windowValid=true` 干净窗**：`EXIT=0`、`failedChecks=[]`、`probesPass=true`、`inLockPostDriftRatio=1.1346`、`outerPostDriftRatio=0.9891`、`postDriftRatio=1.1346`、`maxLoadPctObserved=8.47%`、`foreignChromeMax=0`、样本 16/16/32/32、`lockReleased=true`、`pageErrorsTotal=0`；**M233**（PR #32 merge `de12954`）已归档为 `reports/baseline/M0B-CLEAN-WINDOW-ATTEMPT-5-REPORT.md`、`m0b-clean-window-attempt-5-formal.json`、`outerMeta-attempt-5.json`（`evaluateCleanWindow` 24/24 checks 全 true）。该账本是 M0b-② 基线测量，不改变 M1/M2/M3 仍未整体通过的结论。离线方法评估工具 `node tools/bench-baseline/probe-method-sim.mjs [--trials 120] [--seed 1592594996] [--json-out <临时路径>] [--real-spot-check 0]` 是纯 Node 虚拟时钟模拟（M105 内置 `FROZEN_THROUGHPUT_BASELINE_405BC22`，不依赖外部 JSON 亦可运行），`--json-out` 请写临时目录不要写 `reports/`。
- **负载门**：每轮页首 2s 负载采样 `loadAvg` 满足事先冻结阈值（历史常用 `<60%`）。

### 3.4 Windows 释放锁的红线（宿主策略拦截）

- **严禁 `Remove-Item` / `rm` / `unlinkSync` 删锁文件或槽文件**：宿主安全策略会拦截并报 `PTC_PERMISSION_DENIED`（即使偶尔未被策略拦，项目纪律也统一禁止用删除方式释放锁）。
- 一律在 `finally` 中先**核对锁归属**（`pid` + `owner` 或 `token` 匹配，不碰别人的锁！），再用 **PowerShell `Rename-Item`** 或 **Node `fs.renameSync`** 改名：
  - `chrome.lock` → `chrome.lock.released-<epochMs>`
  - `slots/<原槽名>.lock` → `slots/released-<原槽名>-<epochMs>.lock`

```js
// Node 安全释放模板（只改自己的锁；ESM 模块顶部导入）
import fs from 'node:fs';
import path from 'node:path';
function releaseOwnLock(lockPath, { pid, owner, token }) {
  if (!fs.existsSync(lockPath)) return { released: false, reason: 'already-absent', lockExistsAfterRelease: false };
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* 非 JSON（如 key=value 文本）时用字符串包含核对 */ }
  const text = meta ? '' : fs.readFileSync(lockPath, 'utf8');
  const pidOk = meta ? meta.pid === pid : text.includes(`pid=${pid}`);
  const ownerOk = !owner || (meta ? meta.owner === owner : text.includes(`owner=${owner}`));
  const tokenOk = !token || (meta ? meta.token === token : text.includes(`token=${token}`));
  if (!pidOk || !ownerOk || !tokenOk) {
    return { ok: false, released: false, reason: 'refusing to rename lock not owned by this run' };
  }
  const dir = path.dirname(lockPath);
  const base = path.basename(lockPath).replace(/\.lock$/i, '');
  const prefix = path.basename(lockPath).startsWith('slot-') ? 'released-' : '';
  const target = path.join(dir, `${prefix}${base}.released-${Date.now()}.lock`);
  fs.renameSync(lockPath, target);
  return { ok: true, released: true, releasedTo: target, lockExistsAfterRelease: fs.existsSync(lockPath) };
}
```

- 超时或异常中断后：先检查自己启动的 Chrome/Node 子进程是否已退出，确认无残留后再按归属改名释放；**锁超过 45 分钟且确认无对应 Chrome/Node 进程的陈旧锁，也只能由 Chief 清理**，普通 agent 不动别人的锁。
- 清理临时 git worktree：先摘 `node_modules` junction（Node `fs.unlinkSync(junctionPath)` 只摘链接不删目标目录），再 `git worktree remove --force <path>`，最后 `git worktree prune`；**永不删除任何备份目录**。

---

## 4. 腾讯云 Linux 执行机 `audit-tencent` 使用 SOP

### 4.1 机器环境（已实测可用）与连接配置

| 项 | 实测事实 |
|---|---|
| SSH 免密别名 | `audit-tencent`（本机 `~/.ssh/config` 已配置） |
| IP / 用户 / 私钥 | `HostName 192.144.189.93`，`User ubuntu`，`IdentityFile ~/.ssh/audit_tencent_ed25519`（即 `C:\Users\ScottMeyers\.ssh\audit_tencent_ed25519`，公钥 `.pub` 同名）；`IdentitiesOnly yes`、`StrictHostKeyChecking accept-new` |
| 密码 | **严禁在命令、文档、脚本、日志里写密码明文，也禁止用密码自动填充登录**；只走 SSH 私钥 + 别名 |
| 系统与硬件 | Ubuntu **24.04.4 LTS**，**4 vCPU**、**7.5 GiB** 内存（按 4 核 8G 预算控制负载）、165GB 磁盘 |
| Node / npm | Node **v22.14.0** 在 `/usr/local/bin/node`（PATH 中也可能有系统 apt 的旧 node，跑前用 `/usr/local/bin/node -v` 或 `which node` 确认），npm **10.9.2** |
| Playwright / Chromium | Playwright **1.55.0** 在 `/opt/audit-runner-tools/node_modules/playwright`；Chromium **140** 浏览器目录由 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright` 解析（已实测可启动、中文渲染正常） |
| sudo | `ubuntu` 用户 `sudo -n` 免密可用（仅限确实需要系统级维护且已获授权的场景；日常任务用普通用户） |

`~/.ssh/config` 格式参考（本机已配好，新机器恢复时照此写，不含密码）：

```sshconfig
Host audit-tencent
    HostName 192.144.189.93
    User ubuntu
    IdentityFile ~/.ssh/audit_tencent_ed25519
    IdentitiesOnly yes
    StrictHostKeyChecking accept-new
```

连通性与基础自检（只读命令）：

```bash
ssh -o BatchMode=yes audit-tencent 'echo OK; whoami; lsb_release -ds; nproc; free -h | head -2; /usr/local/bin/node -v; npm -v'
```

### 4.2 传输代码：优先本地 `tar` / `git archive` 管道，不从 GitHub 主站 `git clone`

已实测远端 `github.com` 主站 HTML/HTTPS 偶发超时，**不要把「在远端 `git clone https://github.com/...`」当默认路径**。推荐在本地（Windows Git Bash）用 `tar` 管道直接传输指定目录到远端 `~/audit-work/<任务名>/`，**排除 `.git`、`node_modules`、`out`、`site`**：

```bash
# 在本机 Git Bash 执行（以把某个 worktree 的 audit/ 传到远端 ~/audit-work/m44-check/audit 为例）
TASK=m44-check
SRC=/d/Projects2027/lowpoly-game/.tower/worktrees/wt-44/audit   # 换成你要传的目录

# 1) 先在远端建好本任务专属目录（不要散落在家目录根、/tmp 根或 /opt/audit-runner-tools）
ssh audit-tencent "mkdir -p ~/audit-work/$TASK/audit"

# 2) tar 管道传输（Windows bsdtar 支持 --exclude；在目标目录里打包当前 '.'，排除产物与 VCS）
tar --exclude='./.git' --exclude='./node_modules' --exclude='./out' --exclude='./verify-output' \
    --exclude='./site' --exclude='./.cache' -cf - -C "$SRC" . \
  | ssh audit-tencent "tar -xf - -C ~/audit-work/$TASK/audit"

# 3) 若测试依赖 reports 和 typora-baseline.json，确认它们已被包含（audit/ 下 reports/ 与 typora-baseline.json 在仓内，会一起传过去）
```

若需用 `git archive` 传某个干净 commit 快照（避免把工作区未提交改动或 CRLF 混入，且天然不含 `.git`）：

```bash
# 在外层根仓执行，传 audit/ 子树（保留仓内 blob 的 LF 字节）
TASK=<任务名>
git archive <commit或分支> audit | ssh audit-tencent "mkdir -p ~/audit-work/$TASK && tar -xf - -C ~/audit-work/$TASK"
# 解出后代码在 ~/audit-work/$TASK/audit
```

> **不要用 `tar` 覆盖式同步到远端别人正在用的目录**：每个任务用唯一的 `~/audit-work/<任务名>/`（带任务号或时间戳）；重跑自己任务前确认远端旧目录属于本任务再清理重建。

### 4.3 远端跑纯 Node `npm test`（跨平台 / LF 验证主力用途）

`audit` 自身零第三方依赖，传到远端后**不需要 `npm install`**，直接跑 `npm test`（或 `/usr/local/bin/node --test`）：

```bash
ssh audit-tencent 'cd ~/audit-work/<任务名>/audit && PATH=/usr/local/bin:$PATH npm test'
```

**预期的外部依赖 `skip`（5 项）说明**：

- 当远端目录只有 `audit` 快照、**没有同级 `games/` 和 `typora-wt-audit/`**（且远端 `git rev-parse --git-common-dir` 也找不到对应外部基线，或快照不含 `.git`）时，需要真实 `games` 或 typora 基线的集成测试会按设计执行 `t.skip('external ... not present ...')`。
- 已实测基准（历史时点快照）：在 M39 `.gitattributes` 合入前、无外部 `games`/`typora` 兄弟目录的独立 clone 下，依赖外部目录的集成测试按设计执行 `t.skip`，曾实测 `60 pass / 0 fail / 5 skip` 及合并 M20 后 `98 pass / 0 fail / 5 skip`（pass 数对应当时测试集规模，随新模块合入会大幅增长）。
- **两项 LF 契约冲突的历史教训（已由 M45 修复合入基线，当前已 0 fail）**：曾在 M39 合入 `.gitattributes`（`eol=lf`）后出现的两项测试红——① `test/ir/guards.test.mjs` 旧断言硬编码 `LICENSE` 为 CRLF（4694B）与 `eol=lf`（4563B LF）冲突；② M37 初始 `manifest.json` 记录了 CRLF 源 `m0a-results.json` 字节 sha（`06d13739…`）而 LF 源 sha 为 `4c6826c7…`——**均已由 M45（merge `c134922`，提交 `165ce79`）修复合入**：`guards.test.mjs` 改为 LF 规范化后比对、`from-m0a.mjs` 的 `loadM0aReport` 在算字节/sha256 前先经 `normalizeReportBytesLf` 规范化。在基线 `c134922` 下，Windows 标准 sibling 拓扑与腾讯云 Linux 标准 sibling 拓扑均实测全量 `npm test` 为 **486 tests / 486 pass / 0 fail / 0 skipped**；无外部兄弟目录的独立快照下为 `486 tests / 464 pass / 0 fail / 22 skipped`（22 个 skip 全是缺外部 `games`/`typora-wt-audit` 时的按设计 `t.skip`）。**纪律**：当前 `c134922` 基线已在标准 sibling 拓扑下做到 `fail=0, skip=0`，远端复跑若出现非预期 skip 或任何 fail 都应查明；教训是凡做跨平台哈希或字符串比较必须先 `.replace(/\r\n?/g, '\n')` 规范化，最终通过数仍以你本次远端实跑的 TAP 摘要原样记录。
- 若任务要验证「有真实 `games` / `typora-wt-audit` 时不 skip」：需要在远端对应位置准备只读基线副本并设 `AUDIT_TYPORA_ROOT` / `AUDIT_GAMES_ROOT` 指向它（注意远端跑浏览器/打 bundle 的产物仍只能写 audit 自己的 `out/`，不写基线目录）。

### 4.4 远端跑 Chromium（仅限任务单明确授权浏览器门时）

前置环境变量与 Playwright 解析方式：远端 Playwright 装在 `/opt/audit-runner-tools/node_modules`（不在 `audit/node_modules`），因此**不能直接**靠默认 `import 'playwright'` 解析，要用以下两种方式之一：

- 方式 A：`NODE_PATH=/opt/audit-runner-tools/node_modules`（对 CJS `require('playwright')` 有效；ESM `import` 不吃 `NODE_PATH`）；
- 方式 B（推荐，ESM/CJS 都稳）：用 `createRequire` 显式锚定 `/opt/audit-runner-tools/node_modules/playwright/package.json` 或建一个 `require`：

```bash
ssh audit-tencent '
  export PATH=/usr/local/bin:$PATH
  export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright
  export NODE_PATH=/opt/audit-runner-tools/node_modules
  cd ~/audit-work/<任务名>
  node -e "
    const { createRequire } = require(\"module\");
    const req = createRequire(\"/opt/audit-runner-tools/package.json\");
    const { chromium } = req(\"playwright\");
    (async () => {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.setContent(\"<meta charset=utf-8><h1>中文渲染自检</h1>\");
        console.log(\"chromium version =\", browser.version(), \"h1 =\", await page.textContent(\"h1\"));
      } finally {
        await browser.close();
      }
    })().catch((e) => { console.error(e); process.exit(1); });
  "
'
```

注意两点（实读 `audit` 现有工具与远端实测经验）：

1. **`run-probe.mjs` 与 `run-batch-prototype.mjs` 在 Windows 有本机专用逻辑**：它们通过 `tasklist` 统计 `chrome.exe`、要求 `<mainRoot>/.team/slots` 存在、默认找 `C:/Program Files/.../chrome.exe`。**把这两个脚本原封不动拷到 Linux 跑，会在 slot 创建或 `tasklist` 处失败**（`slots.mjs` 的 `countChromeProcesses` catch 返回 `null` 可容错，但 `inspectTeamState` 在 `~/audit-work` 若无 `.team/slots` 时 `acquireSlot` 虽会 `mkdirSync(recursive)` 自建目录、却违背「远端不占本机锁也不造远端假本机锁语义」的清晰边界；`run-batch-prototype.mjs:109` 更是直接因缺 `.team/slots` 抛错）。所以在远端做 Chromium 实验，优先用**远端专用的独立 runner 脚本**（放在 `~/audit-work/<任务名>/` 下，直接 `createRequire('/opt/audit-runner-tools/package.json')` 调 `playwright`），或像 M33 那样在任务自己的远端 harness 里实现适配 Linux 的流程，**不要在远端伪造本机 `.team/chrome.lock`**。
2. 远端 Chromium 与 Windows Chrome 159 版本不同（远端是 Chromium 140），像素/字体度量可能因平台字体与 Skia 版本产生差异：报告里必须写明 `Ubuntu 24.04.4 + Chromium 140`（附实际 `browser.version()`），不得把 Linux Chromium 像素直接和 Windows Chrome golden 混为一谈，也不得借换平台放宽 `inkMassMax` 或盒容差。

### 4.5 远端共享资源纪律与运维教训（都是踩坑换来的）

1. **不占本机 `.team` 锁/槽，也不在远端伪造锁**：远端 `audit-tencent` 上的浏览器门在服务器本地独立执行，**不占本机主根 `.team/slots/`、不碰本机 `chrome.lock`**；禁止在本机 `.team/` 下创建/改名/释放任何冒充远端运行的 `chrome.lock` 或 slot 文件。若同一任务同时要跑本机 Chrome 对拍，本机部分仍按 §3 单独申请锁/槽。
2. **一次只开 1 个 Chromium 实例**：服务器只有 4 vCPU / 7.5 GiB 内存，**不开多浏览器实例并行压测**；一个任务同时只保持 1 个 Chromium，串行跑 context。
3. **跑完清理进程与临时文件**：在 `finally` 里关闭 `page` / `context` / `browser` 与临时静态 HTTP 服务；退出 SSH 前自查：
   ```bash
   ssh audit-tencent "ps -eo pid,ppid,cmd | grep -E 'chrom(e|ium)|playwright|http.server' | grep -v grep || true"
   ```
   确认没有本任务遗留的 Chromium / Node 静态服务进程；任务结束删除 `~/audit-work/<任务名>/` 下不再需要的快照与构建产物（只删自己任务的目录，不删别人的目录，不动 `/opt/audit-runner-tools`）。
4. **`/opt/audit-runner-tools` 只读**：由 Chief 统一维护，普通任务不随意升级、重装或清空该目录。
5. **装 npm 包用 npmmirror 源**：远端 `api.github.com`、`registry.npmjs.org` / `registry.npmmirror.com`、`nodejs.org` 可达，但 `github.com` 网页偶发超时。若任务确需临时安装额外 npm 包（装到自己任务目录下，不改仓库 `package.json`），用：
   ```bash
   npm install --no-save --registry=https://registry.npmmirror.com <pkg>@<version>
   ```
   不往仓库提交改 registry 的 `.npmrc`。
6. **【严重教训】`apt` / `dpkg` 严禁同时跑两个进程**：曾因两个会话/脚本并发跑 `apt`/`dpkg`，造成包状态写入中断、锁冲突和半配置状态。规则：
   - 日常测试**根本不需要 `apt`/`dpkg`**（Chromium 与依赖已装好），优先不碰系统包管理器。
   - 确需 `apt`/`dpkg` 且已获 Chief 授权时，**同一时刻全局只允许一个进程**；运行前先检查是否已有别人在跑：
     ```bash
     ssh audit-tencent "ps -eo pid,etime,cmd | grep -E '(apt|apt-get|dpkg)' | grep -v grep || true; sudo -n fuser -v /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock 2>&1 || true"
     ```
     只要看到其他 `apt`/`dpkg` 进程在跑（`etime` 还在增长、属于他人或系统自动更新），**等待它自然退出**，绝不 `kill -9` 别人正在写数据库的 dpkg！
   - 若之前的中断已导致 dpkg 半配置状态（报 `dpkg was interrupted, you must manually run 'sudo dpkg --configure -a'`）：先停掉**你自己多余启动的**重复 apt 进程、确认 `/var/lib/dpkg/lock*` 已无进程占用（`sudo -n fuser` 查不到占用 PID）后，再**单独、串行、前台**执行一次：
     ```bash
     ssh audit-tencent "sudo -n dpkg --configure -a"
     ```
     等它完全退出返回 0 后，再单独跑后续单条 apt 命令；修完复测 `sudo -n dpkg --audit` 应为空。**任何情况下都不要为了「抢锁」去删 `/var/lib/dpkg/lock` 文件。**
7. **Token 不落远端**：不在服务器上保存 token 明文（`.env`、脚本、shell history、git remote URL 都禁止）；远端只跑验证，**不从远端执行 `git push`**。需要向远端传仓库代码快照时一律优先本地 `git archive` + `tar`/`scp` 上传快照（避开主站 HTTPS 超时与凭据残留）。

---

## 5. 跨平台 LF、`git add -f` 与临时 `GIT_INDEX_FILE` 纪律

### 5.1 为什么 CRLF 会在 Windows 上坑测试与哈希

本机 Git 配置 `core.autocrlf=true` 时：git 仓库 blob 里存 LF，但 **checkout 到 Windows 工作区时会变成 CRLF（`\r\n`）**。后果：

- `fs.readFileSync(file, 'utf8')` 读到的字符串带 `\r\n`，做 `.split('\n')` 后每行末尾多个 `\r`，与内存中生成的 LF 文本 `deepEqual` 或 `assert.equal` **失败**；
- 对文件字节直接 `sha256` 与「按 LF 生成的内容 sha」不一致（如报告 `?v=` 哈希、源 `sha256` 字段）；
- 同一文件在 Windows 生成 CRLF、Linux 生成 LF，`git diff` 整文件飘红，掩盖真实修改。

### 5.2 统一规范：仓库配 `.gitattributes` + 代码/测试先规范化 LF

- **仓库级配置**（`audit/.gitattributes` 已由 M39 合入、`audit-lab/.gitattributes` 早已在位）：
  ```gitattributes
  # 跨平台统一 LF：Windows / Linux 检出后的工作区与 blob 字节一致
  * text=auto eol=lf
  *.png binary
  ```
  改/加 `.gitattributes` 后，已检出的旧工作区文件**不会自动重写换行**！需要用 `git add --renormalize .`（在明确范围内做，且先核对 `git status`）或重新 checkout 对应文件让其按新属性规范化，再检查 `git diff` 确认只是换行/预期变化。**注意**：带内层 `.git` 的主检出 `audit/` 里，内层 git 也要能看到这份 `.gitattributes` 才会在内层提交时按 LF 存 blob；若内层 `.gitattributes` 缺失或尚未生效，提交前务必用 `git ls-files --eol` 检查（`i/lf` 表示 index 中是 LF，`w/crlf` 只是工作区 CRLF 可接受，`i/crlf` 才是把 CRLF 存进了 blob 的问题）。
- **代码 / 测试比较前统一 LF 规范化正则**（本项目统一写法，所有 `\r\n` 与孤立 `\r` 都归一为 `\n`）：
  ```js
  const toLf = (text) => text.replace(/\r\n?/g, '\n');
  const readTextLf = (file) => toLf(fs.readFileSync(file, 'utf8'));
  ```
  - `tools/m0b` / 测试读报告 JSON 和 MD 做字符串比较时先 `readTextLf`（M39 `test/m0b/runtime-report.test.mjs` 即此改法）；
  - `audit-lab/tools/lib/util.mjs` 的 `normalizeTextToLf(input)` 实现正是 `text.replace(/\r\n?/g, "\n")`，`data/raw/` 写入、`report.json` 序列化、源 sha256 与 `?v=` 全部基于这份 **LF 规范字节**；`generatedAt` 取源报告的固定日期而非 `new Date()`，保证连续两次 `npm run refresh` 逐字节一致。

### 5.3 防 `git add -f` 事故（force add 忽略产物是严重违规）

- `audit/.gitignore` 忽略 `node_modules/`、`out/`、`verify-output/`、`.cache/`、`*.log`；`audit-lab/.gitignore` 忽略 `node_modules/`、`site/`、`*.log`、`*.tmp`。
- **任何情况下严禁 `git add -f` / `git add --force`**（任务单与 `AGENTS.md` 明令禁止）：它会把本地临时实验输出、打包 bundle、测试截图、远端下载产物硬塞进仓库提交，造成评审 diff 爆炸、仓库混入本机路径或敏感信息/不可复现大文件。
- 如果某个你**认为应该入库**的文件被 `.gitignore` 忽略了：
  1. 先用 `git check-ignore -v <path>` 查看是哪一条规则忽略了它；
  2. 若它是合法源码/报告/测试夹具（如 `test/fixtures/...` 被某条宽泛规则误伤），正确的修法是**在你有权限改 `.gitignore` 的前提下**给 `.gitignore` 加精确例外（如 `!test/fixtures/...`）或调整目录命名避开忽略规则，并跑 `npm test` 验证；若 `.gitignore` 不在你的 scope 内，**停下来报 Chief / 用 `tower.finding` 反馈**，绝不自己 `git add -f` 绕过。
- 提交前自检清单（每次 commit 前必跑）：

  ```bash
  git status --short
  git diff --cached --name-only
  # 暂存文件里若出现下面任意路径模式，立刻 unstage 并排查：
  git diff --cached --name-only | grep -E '(^|/)(node_modules|out|verify-output|\.cache|site)(/|$)|\.log$' || true
  # 确认没有 gitlink（160000）混入：
  git ls-files --stage | awk '$1 == "160000" { print "BAD GITLINK:", $0 }'
  ```

### 5.4 用临时 `GIT_INDEX_FILE` 安全修 git ref 索引的正确姿势（不污染真实 index）

场景：有时只想在不改变当前工作区与当前分支真实暂存区（`.git/index`）的前提下，构造一个「只含指定文件树」的 tree 或临时 commit（例如从某个基线 commit 出发，只替换自己 scope 内几个文件来生成一个干净分支 commit，用来修分支 ref 落后/串文件问题）。

**核心原理**：`GIT_INDEX_FILE` 环境变量让 `git read-tree`、`git add`、`git write-tree` 操作一个**独立的临时 index 文件**，完全不读写仓库真实的 `.git/index`。操作完成后把这个临时 index 文件删掉（它是你自己刚建的普通临时文件，位于 `os.tmpdir()`，不属于 `.team` 锁文件，删它不受锁释放禁令约束），真实 `git status` 保持原样。

**正确 SOP（Node 脚本，最不容易被 shell 引号坑）**：

```bash
node -e '
const fs = require("fs"), os = require("os"), path = require("path");
const { execFileSync } = require("child_process");

const cwd = process.cwd();   // 在目标仓库（或 worktree）内运行
const tmpIndex = path.join(os.tmpdir(), `audit-tmp-index-${process.pid}-${Date.now()}.index`);

// 基础环境：只注入 GIT_INDEX_FILE 与禁止交互
const baseEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex, GIT_TERMINAL_PROMPT: "0" };
function git(args, opts = {}) {
  return execFileSync("git", args, { cwd, env: baseEnv, encoding: "utf8", ...opts });
}

try {
  // 1) 从明确的基线 commit（如某个分支 SHA 或 HEAD）初始化【临时 index】，绝不碰真实 index
  const baseCommit = "tower-base-20261224";   // 换成你要做基线的 40 位 SHA 或已确认的 ref
  git(["read-tree", baseCommit]);

  // 2) 只向临时 index 写入明确 pathspec 的文件内容（文件须已写入工作区，或用 hash-object -w 写 blob 后 update-index --cacheinfo）
  //    若工作区对应文件就是你的目标内容：
  // git(["add", "--", "audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md", "audit/docs/10-ENGINEERING-HANDBOOK.md"]);

  //    更严格的方式（不依赖工作区状态，直接从指定源 commit 取某个文件的 blob 放进临时 index）：
  const entries = [
    { mode: "100644", path: "audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md", srcCommit: "feat/audit-docs-new-status-handbook-ledger" }
  ];
  for (const e of entries) {
    const blobSha = git(["rev-parse", `${e.srcCommit}:${e.path}`]).trim();
    git(["update-index", "--add", "--cacheinfo", `${e.mode},${blobSha},${e.path}`]);
  }

  // 3) 写出临时 tree，并用「临时 index vs 基线 commit」的 cached diff 核对变更文件清单（确认只有你预期的文件变了！）
  const treeSha = git(["write-tree"]).trim();
  const diffNames = git(["diff", "--cached", "--name-only", baseCommit, treeSha]).trim();
  console.log("将变更的文件列表：\n" + diffNames);

  // 4) 确认无误后再生成 commit 对象（默认不更新任何分支 ref，只返回 commit SHA）：
  // const commitSha = execFileSync("git", ["commit-tree", treeSha, "-p", baseCommit, "-m", "docs(audit): ..."], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: ..., GIT_COMMITTER_NAME: ... }, input: "", encoding: "utf8" }).trim();
  // 移动分支 ref 属于改变 git 历史/指针的操作，必须确认目标分支未被其它 worktree checkout 占用、且获得授权后才执行：
  // git(["update-ref", "refs/heads/<目标分支>", commitSha, baseCommit])   // 第 4 个参数 oldValue 做 CAS 保护，防并发覆盖！
} finally {
  // 5) 只清理自己在 os.tmpdir() 创建的临时 index 文件
  try { fs.rmSync(tmpIndex, { force: true }); } catch {}
}
'
```

**关键防踩坑点**：

1. **`GIT_INDEX_FILE` 必须指向一个尚不存在或已被你清空的文件**：`git read-tree` 会覆盖该临时文件内容；但如果你忘了设 `GIT_INDEX_FILE` 就跑 `git read-tree` 或 `git update-index`，**会直接覆盖真实 `.git/index`**，把暂存区冲掉！所以务必在同一个脚本变量 `baseEnv` 里写死，绝不手工在多个 shell 命令间分散 export（若手工 export，用完立即 `unset GIT_INDEX_FILE`）。
2. **`--cacheinfo` 的参数格式**：git 2.53 支持逗号分隔单参数 `"<mode>,<sha>,<path>"`（注意 mode 用 `100644` 或 `100755`，绝不用 `160000`）；如果路径含空格/特殊字符，用 `execFileSync` 数组传参可避免 shell 分词，且逗号分隔单参数格式里路径部分原样作为第三段解析。
3. **路径前缀必须与目标仓库根一致**：在外层 worktree 里 `e.path` 要带 `audit/...` 前缀；如果切到内层 `audit/.git` 仓库里，`e.path` 就不能带 `audit/` 前缀（应是 `docs/...`）。用 `git rev-parse --show-prefix` 或先确认 `--show-toplevel` 防止把 `audit/audit/...` 双重前缀写进 tree。
4. **`update-ref` 加第 4 参数（CAS）**：第 4 个参数传当前期望的旧 commit SHA，若分支已被别人推进，git 会拒绝更新而不是覆盖别人提交。**当前分支正被 worktree checkout 时，不要用 `update-ref` 强移它的分支指针而不更新工作区**（那会让该 worktree 突然显示一堆未暂存回退 diff）——普通 worker 直接用正常的 `git add -- <paths> && git commit` 即可，临时 index 技巧只留给 Chief 修 detached 分支 ref 等明确场景。

---

## 6. AIR1 二进制 IR 契约（M27 loader 与 M37 编译器统一对齐）

本节汇总 M14 `src/ir/container.mjs` 容器格式、`docs/02` §8.4 冻结区段与 M27 `src/ir-loader/format.mjs`（分支 tip `8ef2a56`）扩展区段定义，供编译器（M37）与加载器（M27/M35）交叉核对。容器底层布局与字节序均已打开源码逐行核对【代码实证】。

### 6.1 容器外层布局（`src/ir/container.mjs` + `src/ir/bytes.mjs`）

- 魔数：`MAGIC = 'AIR1'`（`MAGIC_BYTES` 4 字节 ASCII）；版本 `FORMAT_VERSION`（读源码常量，容器固定头里校验）。
- 固定头 **28 字节**（`FIXED_HEADER_SIZE = 28`），`FORMAT_VERSION = 1`，小端（LE）编码；`container.mjs` 中 `HEADER_OFFSETS` 精确定义如下【代码实证】：
  - `@0` `magic`：4B ASCII `'AIR1'`（`0x41,0x49,0x52,0x31`）
  - `@4` `formatVersion`：u16（=1）
  - `@6` `headerSize`：u16（=28）
  - `@8` `flags`：u32（bit0 `HAS_ENV_BIND`、bit1 `HAS_LK2_BLOB`、bit2 预留 v1 恒 0、bit3 `HAS_FONT_PARTITION`；v1 未定义位写入与读取均为 0）
  - `@12` `schemaHash`：u32（FNV-1a 32 位 schema 摘要）
  - `@16` `engineHash`：u32
  - `@20` `fontProfileHash`：u32
  - `@24` `sectionCount`：u16（区段目录项条数）
  - `@26` `reserved`：u16（v1 写 0）
  写二进制一律用 `container.mjs` 的 `buildContainer` 生成，不要手拼裸 `Uint8Array` 头，手拼极易错位。
- 目录项：每条 **20 字节**（`SECTION_DIRECTORY_ENTRY_SIZE = 20` / `DIRECTORY_ENTRY_SIZE`）：`[sectionType u16, flags u16, elementStride u32, elementCount u32, byteOffset u32, byteLength u32]`；每个 section 的 `byteOffset` **4 字节对齐**（`align4`），section 之间填充 0。所有整数/浮点一律小端（LE），文件中不含任何可执行代码。
- 字符串池 `SEC_STRINGS`：格式为 **12B 池头 + `(stringCount+1)×u32` UTF-16 码元偏移表 + `unitCount×u16` UTF-16 码元数组**；生成用 `container.mjs` 的 `buildStringsSection` / `encodeStringPool` / `buildStringPool`，读取用 `decodeStringPool(container.viewU8(sec.index))` 得零拷贝 `{ offsets: Uint32Array, units: Uint16Array }`，再用 `getString(pool, idx)` 取 JS 字符串。`SEC_STRINGS` 的 `elementStride` 恒为 **0**、`elementCount = stringCount`（M27 `format.mjs` 注释与实现明确此约定）。
- **零拷贝视图 API 陷阱（`02` §8.3 特别强调）**：`container.viewF32` / `viewU32` / `viewI32` / `viewU16` / `viewU8` 以及 `container.section(index)` 的参数都是 **section 在目录中的数组下标（整数）**，不是 `sectionType`！`getSection`（`container.mjs:203-208`）实参名为 `indexOrType`，逻辑是「若整数落在 `[0, sectionCount)` 范围内优先当目录下标取 `this.sections[index]`，否则回退 `sectionByType`」——因此 `getSection(0x0003)` 传的小整数 `3` 小于 `sectionCount` 时会被当成**目录下标 3**（取到第 4 个区段而非 `SEC_TEMPLATES`），同样危险。正确写法统一只用 `sectionByType` 拿元数据、再传 `sec.index` 建视图：
  ```js
  const sec = container.sectionByType(SEC_TEMPLATES);
  if (!sec) throw new Error('missing SEC_TEMPLATES');
  const u32 = container.viewU32(sec.index);           // 传 sec.index，绝不能传 0x0003！
  ```
- `schemaHash` 校验：`openContainer` **只把头部 `schemaHash` 读出来放到属性上，不替你比对**（`02` §8.2）！上层加载器必须显式比对自己的 `EXPECTED_SCHEMA_HASH`。M27 `format.mjs` 里 `EXPECTED_SCHEMA_HASH`（别名 `SCHEMA_HASH`，`index.mjs` 另导出 `LOADER_EXPECTED_SCHEMA_HASH`）由 `computeSpecSchemaHash()` 计算：词表（`format.mjs` `computeSpecSchemaHash` 数组逐项核对）依次为 **`[SPEC_VERSION(=1), TEMPLATE_STRIDE, SLOT_STRIDE, NODE_STRIDE, DRAW_PLAN_STRIDE, ENV_BIND_STRIDE, STATE_PATCH_DIR_STRIDE, STATE_PATCH_OP_STRIDE, TEMPLATE_EXT_STRIDE, SLOT_META_EXT_STRIDE, STATE_META_EXT_STRIDE]`**，随后是列出的 15 个 `SEC_*` 区段号（`0x0001..0x0008`、`0x000F`、`0x0010`、`0x0014`、`0x0015`、`0x0020..0x0022`），再接 `TEMPLATE_FIELDS / SLOT_FIELDS / STATE_PATCH_DIR_FIELDS / STATE_PATCH_OP_FIELDS / TEMPLATE_EXT_FIELDS / SLOT_META_EXT_FIELDS / STATE_META_EXT_FIELDS` 这 7 张字段偏移表的所有 `Object.values`（注意源码词表中**不含** `NODE_FIELDS`），再接 `SLOT_KIND`（1..5）、4 个 `SLOT_FLAG_*`、`SLOT_TARGET_TYPE`（f32/u32/u16/u8）、`PATCH_VALUE_TYPES`（1..6）、`IR_SCHEMA_OPCODE_VALUES`（`SET_F32/SET_U32/SET_I32/APPLY_STATE_PATCH/SET_VISIBLE`）与 `DIRTY_LAYOUT / DIRTY_GEOM / DIRTY_FIELD`，组成 u32 LE 字节流做 **FNV-1a 32**（种子 `0x811c9dc5`、乘子 `0x01000193`，`Math.imul`），最后 `h ^= 0x51` 再乘一次 `0x01000193` 得结果（`3303251327` = `0xc4e39d7f`）。**M37 编译器直接复用同一公式或从同一常量源生成，绝不另起炉灶。**
- 哈希不匹配与 `0` 的语义（M27 `load-template.mjs` `checkExpectedHashes` 实读）：若 `options.expected.schemaHash`（或 `options.schemaHash`，`engineHash`/`fontProfileHash` 同理）提供且非 `undefined`，当容器头中对应哈希 `!== 0` 且 `!== expected` 时抛错拒用；容器头中为 `0` 时视为未填写而放行（M37 正式产物应写入真实非 0 `schemaHash`）。

### 6.2 冻结区段表（严格按 `docs/02` §8.4 与 ADR-019）

> 契约状态：ADR-019 已合入 `DECISIONS.md` 正式冻结本节区段编号与 stride；`src/ir-loader/`（M27，merge `0e855d9`）与 `tools/compiler`（M37，merge `ac4458a`）**均已合入 `tower-base-20261224`**，下表标注「M27 必需/可选」的规则在已合入代码里**直接生效**。两侧 `schemaHash` 一致（`0xc4e39d7f`）且同基线互测通过（见 §6.5）。

| `sectionType` | 常量名 | 视图 / `elementStride`（字节） | 记录字段与编码 |
|---|---|---|---|
| `0x0001` | `SEC_ENV_BIND` | `viewU32`（f32 位值同偏移用 `viewF32`），stride **32**（8×u32） | 每条绑定一组环境；含 `viewportWidthBits`（slot 3，`@12`，f32 位型，`viewF32` 读）等 8 个 u32 槽（详见 `02` §8.5；`flags` 位 `BIND_VIEWPORT_WH` 控制视口绑定核对） |
| `0x0002` | `SEC_STRINGS` | `viewU8` + `decodeStringPool`，stride **0** | UTF-16 码元字符串池（12B 池头 + `(N+1)×u32` offsets + `unitCount×u16` units），`elementCount = stringCount` |
| `0x0003` | `SEC_TEMPLATES` | `viewU32`，stride **32**（8×u32） | 每组件变体模板目录项：`[templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId(无则 0xFFFFFFFF = U32_NONE), nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]`（字段字节偏移 0/4/8/12/16/20/24/28） |
| `0x0004` | `SEC_NODES` | `viewU32`，stride **32**（8×u32） | 模板内逻辑节点骨架（扁平表，子项连续区间索引）：`[parentLocalIndex(根=0xFFFFFFFF), tagStrIdx, staticClassListStrIdx, childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags]`（M27 中 `SEC_NODES` 为可选区段；若提供须 stride=32 且 `byteLength === elementCount*32`） |
| `0x0005` | `SEC_SLOTS` | `viewU32`，stride **32**（8×u32） | `[slotKind(1=Text,2=Image,3=Progress,4=State,5=Visibility；docs/02 另预留 6=ListOrFragment,7=BuiltinPseudoDraw), ownerNodeLocalIndex, fieldByteOffsetInInstanceBlock, capacity, slotFlags, param0, param1, param2]`。`slotFlags`：bit0 `INTRINSIC_WIDTH_ISOLATION`（0x01 定宽封闭）、bit1 `IS_OUT_OF_FLOW`（0x02 脱流）、bit2 `HAS_TRANSITION`（0x04）、bit3 `IS_PSEUDO_SLOT`（0x08）；M27 允许 `slotFlags` 掩码 `SLOT_ALLOWED_FLAGS = 0x0f`（超出抛错） |
| `0x0006` | `SEC_DRAW_PLAN` | `viewU32`，stride **16**（4×u32） | 已按 `localOrder` 离线升序排好的原语发射计划：`[ownerSlotLocalIdx, primOrTexMode, instanceByteOffsetInDrawPool, defaultParamRowOrHint]`（内建伪子槽原语占固定发射序位，不占 `SEC_NODES` DOM 子节点下标） |
| `0x0007` | `SEC_STATE_PATCH_DIR` | `viewU32`，stride **16**（4×u32） | `statePatch` 目录项：`[entryByteOffsetInPatchOps(相对 SEC_STATE_PATCH_OPS 起始字节偏移，4 对齐), entryCount(16B entry 条数), dirtyClassMask(bit0=LAYOUT 0x01 / bit1=GEOM 0x02 / bit2=FIELD 0x04), flagsAndTransitionSpec]` |
| `0x0008` | `SEC_STATE_PATCH_OPS` | `viewU8` 或按 4 字 `viewU32`，stride **16** | 每条 entry 固定 **16B（4×u32 槽）**：`@0 u32 slotByteOffsetInPool`（目标实例块内字节偏移）、`@4 u32 valueType`（`PATCH_VALUE_TYPES`：1=`F32`、2=`U32`、3=`I32`、4=`U16`、5=`U8`、6=`I16`）、`@8` 8B 内联值槽（F32=`f32le@8`；U32=`u32le@8`；I32=`i32le@8`；U16=`u16le@8`；U8=`u8@8`；I16=`i16le@8`），除该值自身小端字节外的值槽高位字节与 `@12..15` 全部填 **0**（v1 不走间接值池） |
| `0x000F` | `SEC_STYLE_POOL_F32` | `viewF32`，stride **4**（纯 f32 列） | 模板默认实例参数初值 f32 池；实例化时从对应模板块范围 `.set(subarray)` 克隆进可写实例池，**绝不原地写只读 IR 包视图** |
| `0x0010` | `SEC_STYLE_POOL_U32` | `viewU32`，stride **4**（纯 u32 列） | 模板默认元数据初值 u32 池（字符串索引、`fontKeyId`、默认 `stateId` 等） |

（`02` §8.4 还分配了 `0x0009` `SEC_STATE_PATCH_VALUES`（v1 预留编号不产出）、`0x000A/0x000B` 变量反向索引、`0x000C` `SEC_PROP_MAP`、`0x000D/0x000E` 媒体变体、`0x0011/0x0012/0x0013` LK2 模板字节/目录/varint5 槽区段。M27 当前 `format.mjs` 定义了这些 `0x0001..0x0013` 常量以保持编号不冲突，但只对上表列出的 section 做结构与加载消费。）

### 6.3 补充默认池与 loader 扩展区段表

| `sectionType` | 常量名 | `elementStride` / 视图 | 字段布局与语义（M27 `format.mjs` / `build-sections.mjs` / `load-template.mjs` / `patch-codec.mjs` 源码核对） | 顺序与必需性 |
|---|---|---|---|---|
| `0x0014` | `SEC_STYLE_POOL_U16` | stride **2**（`viewU16`） | 默认 `u16` 实例字段初值池，元素即 `uint16` | 可选池；若存在 `byteLength` 必须等于 `elementCount * 2` |
| `0x0015` | `SEC_STYLE_POOL_U8` | stride **1**（`viewU8`） | 默认 `u8` 实例字段初值池，元素即 `uint8` | 可选池；若存在 `byteLength` 必须等于 `elementCount` |
| `0x0020` | `SEC_TEMPLATE_EXT` | stride **48**（12×u32，`viewU32`） | 每条 12 个 u32：`[templateKeyU32, templateId, statePatchStart, statePatchCount, f32ByteOffset, f32ByteLength, u32ByteOffset, u32ByteLength, u16ByteOffset, u16ByteLength, u8ByteOffset, u8ByteLength]`。其中后 8 个 `ByteOffset`/`ByteLength` **均相对各自 `SEC_STYLE_POOL_*` 区段的字节起点**（不是文件绝对偏移、也不是元素下标；且 `ByteOffset` 与 `ByteLength` 必须能被对应类型字节宽 4/4/2/1 整除且区间不超出池字节总长，具体以 loader 边界校验为准）。 | **与 `SEC_TEMPLATES` 1:1 同序**（第 `t` 条 `SEC_TEMPLATE_EXT` 描述第 `t` 条 `SEC_TEMPLATES`）；M27 中为**必需区段** |
| `0x0021` | `SEC_SLOT_META_EXT` | stride **20**（5×u32，`viewU32`） | 每条 5 个 u32：`[nameStrIdx, targetTypeEnum, extFlags, minBits, maxBits]`。`targetTypeEnum` 复用 `PATCH_VALUE_TYPES`：`1='f32'`（4B）、`2='u32'`（4B）、`4='u16'`（2B）、`5='u8'`（1B）。`extFlags`：`bit0 = HAS_MIN`（0x01）、`bit1 = HAS_MAX`（0x02），其余位必须为 0（`extFlags & ~3 !== 0` 抛错）。`minBits`/`maxBits` 为 **f32 位型**（`bitsToFloat` 用 `DataView` 读 float32），仅当对应 `HAS_MIN`/`HAS_MAX` 置位时解码生效（否则 `min`/`max` 为 `null`）；解码结果为 `NaN` 或 `min > max` 均抛错。`nameStrIdx` 指向 `SEC_STRINGS` 字符串索引（loader 用它给槽位 `name`）。 | **与 `SEC_SLOTS` 1:1 同序**；M27 中为**必需区段** |
| `0x0022` | `SEC_STATE_META_EXT` | stride **8**（2×u32，`viewU32`） | 每条 2 个 u32：`[stateId, reserved=0]`。`stateId` 为该状态补丁的稳定状态 ID，供 `statePatch` 匹配状态；同一模板自身的 `statePatchStart..+statePatchCount` 范围内 `stateId` 不允许重复（`load-template.mjs:349-355` 用 `Set` 查重，重复抛 `duplicate stateId`）。 | **与 `SEC_STATE_PATCH_DIR` 1:1 同序**；M27 中为**必需区段** |

`SEC_TEMPLATE_EXT` 中 `templateId` 与 `templateKeyU32` 的**精确语义**（以 M27 `load-template.mjs` 与 `build-sections.mjs` 源码为准）：

- 两者在 loader 里都是**模板条目的查找/标识字段**，`SEC_TEMPLATE_EXT` 第 `t` 条原样存入 `templatesMeta[t]`（`templateIndex = t` 表示模板在 `SEC_TEMPLATES` 中的顺序下标）。`openTemplatePackage` 支持三种定位方式（`resolveTemplateIndex`）：
  1. `options.templateIndex`：直接按目录顺序下标 `t` 取（整数越界抛 `RangeError`）；
  2. `options.templateId`：在 `templatesMeta` 中找**第一个 `m.templateId === options.templateId`** 的条目（找不到抛 `templateId ... not found`）；
  3. `options.templateKeyU32`：在 `templatesMeta` 中找**第一个 `m.templateKeyU32 === options.templateKeyU32`** 的条目（找不到抛 `templateKeyU32 ... not found`）；
  都不传则默认取第 0 个模板（包为空则抛错）。`buildTemplateDescriptor` 返回的对象里同时带 `templateIndex`、`templateId`、`templateKeyU32`、`nodeCount`、`slotStart`、`slotCount` 等字段。
- 在 M27 `buildTemplatePackage`（builder 侧参考实现，`build-sections.mjs:552-559`）中，这两个字段的缺省生成规则为：
  - `templateId`：若调用方传了 `t.templateId` 且为 string，则 `internString(t.templateId)`（即**字符串池 `SEC_STRINGS` 的索引 u32**）；若为数字则直接用该 u32；若 `undefined` 则默认取 `ti`（即该模板在数组中的下标 `0..N-1`）。
  - `templateKeyU32`：优先 `t.templateKeyU32`（u32）；其次若 `t.templateKey` 为 number 取其值、为 string 则取 `fnv1a32Text(t.templateKey)`（字符串 FNV-1a 32 哈希）；都未传则回退等于 `templateId`。
- **给 M37 编译器的对齐建议**：显式为每个模板设定整数 `templateId`（包内唯一，方便按 `templateId` 精确 `findIndex` 命中）并设定稳定的 `templateKeyU32`（例如 `templateSourceStrIdx` 哈希或规范键字符串的 `fnv1a32Text`），并在包内保持唯一，避免 `findIndex` 只取首个匹配造成歧义。同时确保 `SEC_TEMPLATES` 中的 `templateSourceStrIdx`/`variantKeyStrIdx` 指向正确的 `SEC_STRINGS` 字符串索引（loader 会从 `SEC_STRINGS` 读源码模板标识与变体键）。

### 6.4 loader 校验规则（M37 自检清单）

按 M27 `load-template.mjs` 实读逻辑，编译器输出包必须满足：

1. **必需区段齐全**：`load-template.mjs` 内部局部常量 `REQUIRED_SECTION_TYPES`（`load-template.mjs:106` 定义，**模块内私有、未从 `index.mjs` 导出，不要 `import { REQUIRED_SECTION_TYPES }`**）的集合为 `{ SEC_STRINGS(0x0002), SEC_TEMPLATES(0x0003), SEC_SLOTS(0x0005), SEC_STATE_PATCH_DIR(0x0007), SEC_STATE_PATCH_OPS(0x0008), SEC_TEMPLATE_EXT(0x0020), SEC_SLOT_META_EXT(0x0021), SEC_STATE_META_EXT(0x0022) }`。缺任何一个都会抛 `missing required section`。
2. **已知区段严格校验，未知扩展区段宽容忽略**：
   - 凡是 `load-template.mjs` 内部局部常量 `SECTION_LAYOUTS`（`load-template.mjs:90` 定义，同为内部未导出常量）列出的区段或 `SEC_STRINGS`，**不允许出现重复的 `sectionType`**（`duplicate sectionType` 抛错）；不在已知列表里的未知 `sectionType` 不会被拒（宽容忽略，供未来前向兼容扩展）。
   - 所有已知区段 `elementStride` 必须严格等于上表预期值，且当 `stride > 0` 时 **`sec.byteLength === sec.elementCount * stride`**（否则抛错，不允许「末尾多挂几个散字节」）。
   - 所有区间引用做越界检查：`firstSlotIndex + slotCount <= slotCount(SEC_SLOTS)`、`firstNodeIndex + nodeCount <= SEC_NODES.elementCount`（提供 `SEC_NODES` 时）、`statePatchStart + statePatchCount <= SEC_STATE_PATCH_DIR.elementCount`（注意 `statePatchStart` 是**目录项下标 `stateDirIndex`**，不是字节偏移！`load-template.mjs:351` 用 `stateDirIndex = statePatchStart + s` 去索引 `SEC_STATE_PATCH_DIR` 与 `SEC_STATE_META_EXT`；而 `SEC_STATE_PATCH_DIR[0]` 里的 `entryByteOffsetInPatchOps` 才是相对 `SEC_STATE_PATCH_OPS` 的**字节偏移**——这两个「offset」层级不同，写编译器时最容易混！），以及模板四个样式池的 `ByteOffset/ByteLength` 范围与对齐。
   - `slotKind` 在已合入 M27 的 `SLOT_KIND_NAMES` 中为 `1..5`（text/image/progress/state/visibility，`load-template.mjs:260-262` 对 `slotKind` 不在 1..5 直接抛 `expected 1..5`；`docs/02` §8.4 备注预留的 6=ListOrFragment、7=BuiltinPseudoDraw **在 M27 loader 尚未放行**——M37 当前 `manifest.json` 的 `m0aBucketProjection` 也只把 M0a 的 Text/Attr/Class/Style/Fragment 桶映射到 1..5 类型内，所以现有 4 个 `.air1` 包全部通过）。M37 若后续要把列表/伪元素槽编码为 6/7，必须先双侧同步改 loader 放行枚举并升 `schemaHash`。
   - `slotFlags` 只准低 4 位（`0x0f`），`SEC_SLOT_META_EXT.extFlags` 只准低 2 位（`0x03`），`SEC_STATE_META_EXT.reserved` 写 `0`；同模板 `stateId` 不重复，`min <= max` 且非 `NaN`。
   - **1:1 同序 `elementCount` 强制相等**（ADR-019 §4 与 M27 `load-template.mjs` 实读行 200–201、241–242、283–284 双重确认）：`SEC_TEMPLATE_EXT.elementCount` 必须严格等于 `SEC_TEMPLATES.elementCount`，`SEC_SLOT_META_EXT.elementCount` 必须严格等于 `SEC_SLOTS.elementCount`，`SEC_STATE_META_EXT.elementCount` 必须严格等于 `SEC_STATE_PATCH_DIR.elementCount`（三者都在 loader 内部 `REQUIRED_SECTION_TYPES` 集合中，不提供即报 missing，提供了数量不等即抛错）；`SEC_STRINGS.elementCount` 必须等于池头里的 `stringCount`。
3. **statePatch 运行时映射**：`materializeStateOps(templateState, instanceBaseByteOffset = 0)` 默认 `instanceBaseByteOffset = 0` 时直接返回模板加载阶段缓存的**冻结 op 数组（零临时分配）**，可直接传给 M14 `src/ir/slots.mjs` 的 `applySlotOps(target, ops, dirtyRanges)`；传非 0 实例基址时会按偏移平移 `instanceByteOffset`/`baseByteOffset`。loader 预生成的 op 形态为 `APPLY_STATE_PATCH` 指令包装，保证与 M14 `applySlotOps` 等价（`02` §7.2 要求热路径零分配循环以 `applySlotOps` 为参考 oracle 对拍逐字节相等）。

### 6.5 M27 loader 与 M37 编译器互测实录（纯 Node 验证，非浏览器门；现已同树合入）

本手册作者先在 M37 未合并时做过跨分支临时目录互测，又在两者均合入后（当时基线 `c4d6edf`；M45 后续仅改 LF 规范化不影响装载逻辑，当前基线 `c134922` 产物与 loader 未变，`git archive` 解出 `audit/src` 与 `audit/reports/compiled-ir` 到临时目录、跑完删除、不启浏览器）在同一棵树上复测确认一致：

- `EXPECTED_SCHEMA_HASH` 两边完全一致：M27 `format.mjs` 导出值为 **`3303251327`（`0xc4e39d7f`）**，与 M37 `manifest.json` 中 `hashes.schemaHash` **逐位相等**。
- 4 个 `.air1` 包**全部可被 M27 `openTemplateDescriptors` 枚举且 45/45 个模板逐一传给 `openTemplatePackage(bytes, { templateIndex })` 装载成功（0 抛错）**：

| 编译产物（已合入基线路径 `reports/compiled-ir/`） | 文件字节数 | 模板数（`SEC_TEMPLATES`） | 该包 `SEC_SLOTS` 槽位总条数 | 节点数 `SEC_NODES` / `SEC_DRAW_PLAN` 条数 / `SEC_STATE_PATCH_DIR` 条数 | `templateId` 首 / 末（非连续序号） | M27 全模板 `openTemplatePackage` 结果 |
|---|---:|---:|---:|---|---|---|
| `bin/clash-royale.air1` | 6,288 B | 11 | 28 | 33 / 0 / 0 | 20 / 42 | 11/11 装载成功 |
| `bin/boxhead.air1` | 8,832 B | 24 | 24 | 67 / 0 / 0 | 32 / 65 | 24/24 装载成功 |
| `bin/brick-breaker.air1` | 3,004 B | 8 | 11 | 14 / 0 / 0 | 8 / 20 | 8/8 装载成功 |
| `bin/sheep-sheep.air1` | 1,476 B | 2 | 5 | 5 / 0 / 0 | 4 / 10 | 2/2 装载成功 |
| **合计（`manifest.json` `totals` 与容器头交叉核对一致）** | **19,600 B**（gzip 参考 4,834 B） | **45**（与 M0a 45 个模板组一致） | **68** | `SEC_DRAW_PLAN` 与 `SEC_STATE_PATCH_DIR` 全为 0 | — | **45/45 全过** |

（注：每个包的 4 个头哈希 `schemaHash` 均为 `3303251327` = `0xc4e39d7f`，与 loader `EXPECTED_SCHEMA_HASH` 一致；`openTemplatePackage(bytes)` 不传 `templateIndex` 时默认装载第 0 个模板，因此上面同时用 `openTemplateDescriptors` 枚举 + 逐 `templateIndex` 调 `openTemplatePackage` 验证了全部 45 个模板。）

- `templateId` 实际编码（M37 `compile-templates.mjs`）：M37 给 `templateId` 赋的是数值（同一包内 `templateId` 不必等于 `0..N-1` 下标，例如 sheep 两个模板 `templateId` 为 4 和 10），`templateKeyU32` 为规范键字符串的 `fnv1a32Text`。**调用方按位置遍历用 `templateIndex`，按业务键查找才用 `templateId` 或 `templateKeyU32`。**
- **产物当前局限（必须写清，不能因「loader 能打开」就说「IR 可直接渲染」）**（来源 M37 `manifest.json` 的 `slotOffsetsDisclaimer` / `binaryFormat` 声明）：
  1. `slotOffsetsMode = "synthetic-layout-v1"`、`syntheticSlotOffsets: true`：M0a 静态报告只统计了 Text/Attr/Class/Style/Fragment 各桶**数量**，没有实测每个槽位对应的真实 CSS/布局字段字节偏移，编译器按各 TypedArray 视图游标确定性分配了互不重叠的「合成偏移」。这些偏移**不是**从计算样式解析出的真实实例字段偏移，正式 `mountIR` 渲染前必须替换为 Editor 预烘/离线计算的真实字段偏移。
  2. `SEC_DRAW_PLAN`（`0x0006`）当前以 `elementCount = 0` 产出（M0a 报告没有预烘原语发射计划，留待 Editor 预烘里程碑补齐）。
  3. `SEC_STATE_PATCH_DIR` / `SEC_STATE_PATCH_OPS` / `SEC_STATE_META_EXT` 当前以 **0 记录**产出（M0a 静态报告未预算 `statePatch`），所以实测装载后每个模板的 `states.length` 都是 `0`——loader 层因三者 1:1 同为 0 而合法通过，但这也意味着**状态切换补丁尚未编入这批 M0a 原型包**。
  4. 压缩为 `none`（原始 `.air1` 字节，无运行期 `inflate`）；`SEC_STRINGS` 为 UTF-16 码元池。

---

## 7. 一页排障速查（踩坑速查表）

| 症状 | 真实原因 | 正确处置 |
|---|---|---|
| `node --test test/ir` 报 `fail 1` / `'test failed'` | Node 24 不把裸目录参数当目录递归 | 改用 `node --test "test/ir/*.test.mjs"` 或直接 `npm test` |
| 远端 `npm test` 显示 `5 skipped` | 干净 `audit` 独立快照没有外部 `games/` 或 `typora-wt-audit/`，相关测试按设计 `t.skip` | 正常设计行为；确认 `fail = 0` 并记录实际 `pass/fail/skip`，需跑集成断言时配置 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` |
| Windows 上 MD/JSON 测试字符串比较失败，Linux 全过 | `core.autocrlf=true` 把工作区文本检出成 CRLF | 测试读取后 `.replace(/\r\n?/g, '\n')`；仓库 `.gitattributes` 配 `* text=auto eol=lf`（`*.png binary`）并用 `git ls-files --eol` 核对 index 为 `lf` |
| 外层 `git status` 把 `audit` 显示成单个子模块 / `git add` 警告 adding embedded git repository | 在带内层 `.git` 的目录里对外层用了裸 `git add audit` | 绝不 `git add audit`；用明确文件路径 `git add -- audit/docs/09-...md`；若已误 stage 成 gitlink，用 `git reset HEAD -- audit`（内层路径未提交修改不会丢）后重新逐文件 add，核对 mode `100644` |
| 查远端仓 `main` SHA 时命令卡住、弹出 GitHub 登录窗口（公开仓同样可能发生） | 裸跑了不带认证的 `git ls-remote` / `git fetch`（凭据混乱或 GCM 弹窗） | 停止裸 `git` 网络查询（公开仓统一走认证 API 是为了避免凭据混乱与弹窗，并非无 token 不可读）；远端核对改调 `GET https://api.github.com/repos/<owner>/<repo>/commits/<branch>` 带 `Authorization: Bearer` + `User-Agent`；push 必须带 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 和临时 `http.extraheader` |
| 远端 `git clone github.com/...` 长时间超时 | 腾讯云访问 GitHub 主站 HTML/HTTPS 偶发超时 | 本地 `git archive` 或 `tar --exclude` + SSH 管道传快照到 `~/audit-work/<任务>/` |
| 远端 ESM 脚本 `import 'playwright'` 找不到包 | Playwright 在 `/opt/audit-runner-tools/node_modules`，ESM 不读 `NODE_PATH` | 用 `createRequire('/opt/audit-runner-tools/package.json')('playwright')`，并设 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright` |
| `audit-tencent` 上 `apt`/`dpkg` 报锁被占用或半配置中断 | 并发跑了多个 apt/dpkg 进程 | 先 `ps` + `sudo -n fuser` 查占用，等别人 dpkg 自然结束、停掉自己多余进程后，单独串行跑一次 `sudo -n dpkg --configure -a`；绝不删 dpkg lock 文件 |
| 双击 `audit-lab/site/index.html` 显示「读取失败 / 重试」 | `file://` 下浏览器禁止 `fetch('data/report.json')` | `npm run refresh && npm run build` 后用 `python -m http.server 8766 --directory site` 伺服 `site/` |
| 释放 `.team/chrome.lock` / slot 报 `PTC_PERMISSION_DENIED` | 用了 `Remove-Item` 或删除操作 | 核对锁内 `pid`/`owner`/`token` 确属自己后，用 `Rename-Item` / `fs.renameSync` 改为 `chrome.lock.released-<ts>` / `released-...lock` |
| 提交时 `.gitignore` 里的报告被漏掉，想用 `git add -f` | 忽略了 `out/` 等目录，或者报告不在忽略目录但被通配规则命中 | **禁止 `git add -f`**；先 `git check-ignore -v` 查规则。正式入库报告必须放在不被忽略的 `reports/` 路径下，并用明确 pathspec `git add -- reports/<子目录>/<文件名>` |

---

## 8. 文档文件名白名单（交叉链接唯一允许集合）

`audit/docs/` 下固定 **14 篇（00～12 与 `DECISIONS.md`）**，任何 `docs/*.md` 交叉链接只能使用以下精确文件名，外加 `../README.md`（`README.md`）与 `../AGENTS.md`（`AGENTS.md`）：

`00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`12-WORKFLOW-PR-FLOW.md`、`DECISIONS.md`。

禁止自造 `IR-SPEC.md`、`overview.md`、带日期后缀的报告 md 放进 `docs/`（实验报告统一放 `reports/<阶段>/`）。并行期其它 worker 负责的文档可能尚未合入当前 worktree，新增测试对文档的断言应遵守 `AGENTS.md` §2.4：本任务自建文件强制断言存在，对其他并行文件只校验链接拼写属于白名单（由 M40 在 `test/smoke.test.mjs` 统一更新，本文作者不改测试文件）。

## 9. 协作工作流：GitLab Flow（release-branch 模型，GitHub 托管，2026-12-25 起）

`main` 唯一长期开发/集成主干（受保护，仅 PR 合入）+ 短命 `feat/fix/docs/test/chore/ci` 分支（合并后自动删）+ PR 必需检查 `scope-guard`/`directed-tests` + `review-clean` 标签门 + 串行合并队列；**不设 `dev` 分支**（曾建远端 `dev` 已删除）。需要版本发布时从 `main` 切受保护 `release/vX.Y`，只接受自 `main` cherry-pick 的 backport PR 并打 annotated tag `vX.Y.Z`，遵循 **upstream first**（禁止 release 反向合回 main）。提交用 Conventional Commits，`main` 以 merge commit 合入。标签语义与 Tower 状态映射：`coding` / `review-needed` / `changes-requested` / `review-clean` / `ready-to-merge` / `ci-failing` / `blocked`。PR 模板、CODEOWNERS、网关脚本在 `.github/` 与 `tools/pr-gate/`（M188 已合入）；Tower→GitHub 自动化桥接 `pr-bridge.mjs` 属第二阶段（M198 已合入并经真实 PR 验证，默认 dry-run，`--apply` 才真实调用；细则见 §9.1 与 `docs/12-WORKFLOW-PR-FLOW.md` §7 更新注记）。过渡期 worker 仍不 push、不开 PR，由 Chief 按 `docs/12-WORKFLOW-PR-FLOW.md` 与 §6 双轨规则同步公开仓。

### 9.1 PR 操作规程（开 PR、必需检查、合并与收尾；细则以 `docs/12-WORKFLOW-PR-FLOW.md` 与 `tools/pr-gate/README.md` 为准）

> 本节是可执行清单，不另立门值。所有阈值以 `00`/`06` 为准；本节出现的变化仅为流程动作（开 PR / 查 CI / 合并 / 删分支 / 同步台账），**不得**借流程调整放宽任何硬门阈值（含 `windowValid`、像素容差、退出码门），不得把局部或纯 Node 证据写成里程碑硬门全过。

#### 9.1.1 开 PR 前（作者自查）

1. 分支自最新 `main`（内层公开仓）切出，命名 `feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>` 之一；Tower worktree 分支沿用 Tower 既有命名，推送到内层仓时须映射为上述短命分支名，不得把 `tower-base-20261224` 或长期集成名推为 PR head。
2. 提交遵循 Conventional Commits（`type(scope): subject`，可选带 mission 编号）；`main` 以 merge commit 合入，仅 docs/chore 单提交可用 squash。
3. 改动全在自身 mission `Scope` 与 PR 正文 `## Scope` 声明内；本地先跑本模块定向测试（单进程 `--test-concurrency=1`，重定向日志后查真实退出码，**禁止用管道 `tail` 覆盖退出码**），并把真实命令、退出码与 `tests/pass/fail/skipped` 计数写入 PR 正文「定向测试」段；未跑项如实标注，禁止写「应该能过」。
4. PR 正文必填：mission 编号与标题、Scope 路径、基线 commit（短 SHA/完整 SHA + 基线名）、定向测试真实结果、硬门未改声明（逐项：未改容差/预算/`windowValid`、未手改已落盘报告 JSON、未伪造像素/计时通过）、证据分层标签【代码实证】【估算/推断】【未证实待验】；软上限 ≤400 行变更（不含测试/文档/lockfile/夹具），超出须在正文说明或拆 PR。
5. 卫生：PR 不混入 `out/`、`verify-output/`、`.cache/`、`node_modules/`、`target/`、`.tower/`、`*.log` 与快照临时目录；token 只从环境变量 `GITHUB_TOKEN`/`GH_TOKEN` 读取，禁止拼进命令行/URL/文件，验证只输出登录名或布尔值。

#### 9.1.2 必需检查 `scope-guard` 与 `directed-tests`（合并准入硬门）

| 检查 | 本地复现（在 `audit/` 下，单进程，重定向日志查退出码） | 失败处置 |
|---|---|---|
| `scope-guard`（`tools/pr-gate/scope-check.mjs`） | `node tools/pr-gate/scope-check.mjs --files-file <清单文件> --scope '<Scope 声明>'`；清单一行一个路径（仓库根相对或 `audit/` 前缀写法均可，脚本归一）；污染类路径（`**/out/**`、`**/verify-output/**`、`**/.cache/**`、`**/node_modules/**`、`**/target/**`、`**/.tower/**`、`*.log`）任何 scope 均不放行；空清单/声明缺失判失败 | 超 scope 须拆分或补声明并重审；混入污染文件须移出 PR 后重推；挂 `ci-failing` 直至复跑全绿 |
| `directed-tests`（`tools/pr-gate/directed-tests.mjs`） | `node tools/pr-gate/directed-tests.mjs --files-file <清单文件>`（按改动路径映射 `test/<module>/` 单进程跑，透传子进程真实退出码）；无映射且文件清单非空时改跑 `test/smoke.test.mjs` 并打出 `fallback=true` 与 `unmapped` 清单；无映射又无 smoke 直接失败；无任何映射的灰区路径须显式上报、不得静默跳过 | 定向测试非零退出即不得入队；按真实失败修代码或补测试后重跑；无映射路径须在正文标【未证实待验】并说明兜底口径 |

两检查在 CI 侧由 `.github/workflows/pr-gate.yml` 的双 job 执行（触发 `main` 与 `release/**`，路径过滤 `src/**`、`tools/**`、`test/**`、`.github/**`、`crates/**`、`kernel/**`、`docs/**`、`reports/**`、`README.md`、`AGENTS.md`；`docs/**` 由 M222 merge `c11feb6` 补入、`reports/**` 由 M234 merge `a341643`（PR #33 merge `db4f945`）补入、根级 `README.md`/`AGENTS.md` 由 M302 merge `22577c7`（PR #78）补入，纯 docs-only、纯 reports-only 与纯根文档-only PR 均触发两 job 并以 `unmapped→smoke` 兜底，仅扩大触发面、不放宽判定）。本地复跑只是预演，以 CI 双 job 真实退出码为准入依据；本节不保存任何历史退出码数字（实时结果查对应 PR 的 checks）。

#### 9.1.3 评审、标签与串行合并队列

1. PR 流程状态以标签表达：`coding`（编码中，可 Draft）→ `review-needed`（待评审）→ 评审结论落 PR 评论并打 `review-clean` 或 `changes-requested` → 双检查全绿且无 `blocked` 时打 `ready-to-merge` → 串行合并入队。`ci-failing` 优先级高于评审，任一检查红即先修门再送审。Tower 侧对应关系：worker 完工=PR Ready（`review-needed`）、独立 reviewer 结论同步为 PR 评论+标签（`review-clean`/`changes-requested`）、`tower.merge`=串行合并队列（一次一个 PR）。
2. 第一阶段标签门：同一 GitHub 账号不能原生 Approve 自己的 PR，故以「独立评审结论成为 PR 评论 + `review-clean` 标签」为准入分量，不伪造 Approve、不自批；`ready-to-merge` 必须与 `review-clean` 成对出现（`pr-bridge.mjs` 在代码层强制：`--state ready-to-merge` 而 `--review` 非 `clean` 直接拒绝）。独立 bot 双人评审为后续升级项【未证实待验：bot 账号建立与分支保护 `required_approving_review_count>=1` 尚未落地】。
3. 合入前 PR 须基于最新 `main`（up-to-date）；入队后基线推进导致冲突或检查变红，自动摘除 `ready-to-merge` 回 `ci-failing`/`changes-requested`，修复后重新检查全绿再入队。GitHub 合并队列 REST 端点在本仓计划下不支持（过渡期由 Tower 串行充当队列）。
4. 桥接脚本调用纪律：`node tools/pr-gate/pr-bridge.mjs` 默认 dry-run 只打印计划（零网络、无需 token）；真实同步须显式 `--apply`（`PR_BRIDGE_APPLY` 环境变量不启用真实调用，fail-closed）；重复执行同状态零写调用（幂等，不重建 PR、不重发评论）。**默认 base 已改为 `main`**：M208（merge `a7223a7`，对应远端 PR #4）把脚本 `DEFAULT_BASE` 与 `tools/pr-gate/README.md` 从历史 `dev` 收紧为 `main`（`1321dc1` 的 `pr-bridge.mjs:35` 实测 `const DEFAULT_BASE = 'main'`），真实开 PR 默认即面向 `main`；backport 时显式传 `--base release/vX.Y`。历史「默认 `base=dev`、须显式 `--base main`」段落由 M227 按实测更新，旧行为保留为历史记录。

#### 9.1.4 合并后收尾（删分支与台账同步）

1. 以 merge commit 合入 `main`（docs/chore 单提交可用 squash）；合并后 GitHub 侧自动删除 head 短命分支（仓库设置已开启自动删分支），Tower 侧 worktree 由 `tower.teardown` 统一清理，禁止长期保留已合分支继续叠加改动。
2. Chief 或桥脚本在合并后同步更新 `docs/09-CURRENT-STATUS-AND-ROADMAP.md`（现状/路线图）与 `docs/11-EVIDENCE-LEDGER.md`（证据账本末尾新节）对应条目：合入 SHA/merge 时间、定向测试命令与真实退出码/`tests` 计数、证据分层标签与适用边界一并落盘；未验证项标【未证实待验】，禁止改写历史快照行数字、禁止手改已落盘报告 JSON。
3. 里程碑发布时按 `docs/12-WORKFLOW-PR-FLOW.md` §5 从 `main` 切受保护 `release/vX.Y`，只接受 `git cherry-pick -x <sha>` backport PR 并打 annotated tag `vX.Y.Z`，遵循 upstream first（禁止 release 反向 merge 回 `main`）。

#### 9.1.5 内层 bump 自动化待办（未证实待验，不得写成已自动化）

- 【未证实待验】「内层 bump 自动化」——即 Tower 本地集成分支（`tower-base-20261224`）合入后自动镜像到内层公开仓 `Fzcpp/audit` 并推进整仓 `main` 的自动流程——**尚未落地**：现状仍是 §1.2 的 Chief 手工 SOP（内层仓核对远端 SHA → 逐文件/`git archive` 同步清单 → 内层仓全量定向验证 → 精确 pathspec 提交 → 临时 extraheader 推送 → API 核对远端 SHA）。`pr-bridge.mjs` 只负责分支推送与 PR 开/更、评论镜像、标签同步，**不执行**内层整仓 bump（子树镜像/远端 SHA 推进仍由 Chief 按 §1.2 人工执行并在 `11` 记账）。待办验收标准：自动 bump 须做到「按清单增量同步、推送前全量定向验证 0 fail、推送后 API 核对 SHA 与本地一致、失败不强推不洗绿」四项齐全后才可在 `09`/`11` 改标已自动化；在此之前一律标【未证实待验】。
- 同理，外层根仓 `games/audit-lab` gitlink bump 属 ADR-022 单独授权的根仓发布步骤，只由 Chief 在根仓 `main` 发布分支操作，普通 worker 不 bump 任何 gitlink；其自动化同样未落地【未证实待验】。
- 【代码实证 / 补同步待办】M227 对 `1321dc1:audit`（1034 blob）与远端 `main` `cf1db45`（1033 blob）逐 blob 比对：1031 个完全一致、0 个仅远端存在；差异 3 个文件全部来自 Tower 侧 11:56 合入、API 29 条 PR 中无对应条目的 M159（`ab0dde9`）——`tools/css-state-compiler/selector-ast.mjs` 与 `state-conditions.mjs` 远端仍为 M159 前（`ab0dde9^1`）版本，`test/css-state-compiler/adversarial-audit.test.mjs` 仅本地存在。说明手工镜像 SOP 存在漏同步缺口，由 Chief 按 §1.2 补同步（M227 仅记录证据，不改 scope 外文件；详见 `11` §14.37 B 节）。
