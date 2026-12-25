# 11 · 证据账本：历史参照、M0a/M0b/M1/M2 局部实测、MS1 与持续自治批次证据对照

> 本文把 `audit` 当前所有可引用的定量证据按来源归档成表，每张表标明来源 JSON / Markdown 路径与生成（或复现）命令。写任何汇报、PR、看板文案或对外结论前，先按本文核对「证据层级、测量 commit、窗口有效性、分母口径」，禁止把历史参照当 `c8b2f04` 现测、把原型实测当 M1 达标、把【估算】当【实测】、把非独占参考窗/合成白名单夹具/纯 Node 模拟子项通过当完整硬门通过。
>
> 关联文档：愿景与硬边界 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)、硬门与里程碑 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)、当前进展与路线图 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)、操作手册 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)、基线 8 组差异（静态审计 + M33 动态实测回填索引）[`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)、拍板记录 [`DECISIONS.md`](DECISIONS.md)（ADR-001～ADR-023，含 ADR-021 Rust 自有化、ADR-022 公开开源仓/许可证对齐主仓与 ADR-023 持续自治推进授权）。
>
> **快照时点声明**：本文 §6～§13 初次核对时外层基线为 `58613f0`，MS1 收口回填基点为 **`142a554`**（M71 merge `142a554`、M72 merge `d359d8e`、M73 merge `7cc4dcb`、M74 merge `69c267d`、M75 merge `61554b2` 均已合入，正式六道闸报告落盘于 `reports/ms1/`）。随后 **M76（merge `16e6763`）** 在该 `142a554` 基点上重跑并入库了当前 `reports/ms1/` 正式快照。上一次 M104 同步（merge `7846a39`）的核对基点为 **`294d0bc6a6ffc07f5fbebcbb375eefc93e844d22`（短 `294d0bc`）**：自 `142a554` 至 `294d0bc` 主干合入 **17 个 merge commit** 与 **2 个非 merge 同步 commit**（`0e09f84`、`e6790a5`），对应台账原样保留在 **§14.1–§14.19**（含 `294d0bc` 时点的公开仓/看板 8 条实验快照，不回改）。
>
> **本次（M115）核对基点**：`git rev-parse tower-base-20261224` = **`381131ec8206c040577c29369a701dfcc6105301`**（短 **`381131e`**，M110 merge commit，于 **2026-12-25 09:00:06 +0800** 实查；全量测试在 09:00:05–09:01:35 +0800 于该精确 `git archive` 子树跑完）。自 `294d0bc` 至 `381131e`，`--first-parent` 共推进 **21 个提交**（**15 个 merge commit** + **6 个非 merge 直接提交**）。**特别注意写作期间的主干推进**：任务简报发出时（基点 `bcdcf77`），M106 与 M107 尚在分支评审修复中（在途未合入）；在本文撰写过程中，二者分别于 **08:54:41 +0800（M107，merge `a81c958`）**、**08:55:15 +0800（M106，merge `44c2660`）** 正式合入 `tower-base-20261224`，随后 **08:57:55 +0800** M110（merge `381131e`）合入。本文严格区分三种时点口径：① 入库落盘报告原始快照（如 M102 `dom-p0-results.json` 的 117/146、121/146，永不改 JSON）；② `bcdcf77` 简报时点的「在途分支进展」（M106 本地重放 130/146、M107 使 `html-013/019/020/029` 转为 `matched:true`）；③ 本核对基点 `381131e` 的「主干已合入」实测（`pure-js` 本地重放 **133/146**，全量 `node --test` **1955 tests / 1951 pass / 0 fail / 4 skipped**）。**当前阶段仍为用户 ADR-023 授权的持续自治高并行推进阶段（不再执行 MS1 后停机等待）**，在途任务仍在继续合入，实时状态以最新 `git log` 与 `git ls-tree` 为准。§6～§13、§5 及 §14.1～§14.19 中原标注 `142a554`/`294d0bc` 的历史报告与快照数字保持原时点原样不改写（§5 硬门差距表与 §14.34 汇总表按本次核对基点补充最新证据行）；`294d0bc` 之后的新证据按 §14 编号惯例顺延追加在 **§14.20–§14.34**（账本维护规则仍为 §15）。本文所有数字均由脚本直接读取对应 JSON/MD、Git 对象或实跑纯 Node 命令核对，**本次文档任务全程未启动任何浏览器**。

## 0. 基线、许可证与证据分层总则

| 项 | 固定事实 / 口径 |
|---|---|
| typora 只读锁定基线（ADR-021 后定位：**只读对拍 oracle**） | commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，PR #284），只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`；外部参照 `layout-kernel/dist/layout_kernel.wasm` 为 **733,959 B**，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`；判定集 **208 例 / `next=221`**【代码实证】。按 ADR-021，运行期布局内核收归 audit 自有 crate `audit/crates/audit-layout-kernel`（M71，已合入主干 merge `142a554`），该外部 wasm 仅用于测试对拍 oracle 与 L3/桥接参照（MS1 闸 3 `real-lk2` L2 bridge 亦用它），不再作为 audit 运行期布局内核唯一来源 |
| 游戏源码版本（M0a 扫描时） | `clash-royale` `e75e363eb4ff01a8574707dbf6c0f57016a02f76`、`boxhead` `069f3d250b396cad1d596550fae6286f900abd26`、`brick-breaker` `9ca408fc87f88ce580fbf07aa7659b68fa7bb3d6`、`sheep-sheep` `df3e7e0db3ba557926805ba12a40b6fcbdcc28d7`，源码目录均干净（来源 `reports/m0a/m0a-results.json`）【代码实证】 |
| 许可证与公开开源边界（ADR-022 修订） | `PolyForm Noncommercial 1.0.0`（`PolyForm-Noncommercial-1.0.0`）；`Fzcpp/audit` 与 `Fzcpp/audit-lab` 已按用户拍板转为 **GitHub 公开开源仓（public）**，许可证与主仓 `lowpoly-game` `LICENSE` 正文完全一致；`package.json` `private: true` 仅防误发 npm，不发公共 npm 包、不为 `audit` 单独开 Pages；`audit-lab` 经用户点名以 `games/audit-lab` 子模块接入根仓 `main`；密码/私钥/token 永不入库，`games/*` 与 typora 只读基线只读不改（H1/H7/H8/ADR-022） |
| 证据标签 | **【代码实证】**：源码/测试/构建产物直接核对（含 `cargo test`、Node `WebAssembly.instantiate` 纯 Node 复跑）；**【报告实测】**：已入库或已交付报告 JSON/MD 中记录的实测结果（引用时须连同该报告自带的环境与窗口声明一起引用）；**【实测】**：原版 Chrome 运行探针真实读数；**【原型实测】**：受控原型夹具在 Chrome/Chromium 中的读数（非完整 M1 验收）；**【估算/推断】**（或报告内简写【估算】）：由静态权重或规则推导的估计；**【历史参照】**：旧 commit 上的历史干净窗/非干净窗记录，非 `c8b2f04` 现测；**【未证实待验】**：尚无实测证据 |
| 文档白名单 | `docs/` 下固定 **13 篇（00～11 与 DECISIONS.md）**：`00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`DECISIONS.md`；外加 `../README.md` 与 `../AGENTS.md` |

---

## 1. typora 历史性能参照账本（历史参照，非 `c8b2f04` 现测）

### 1.1 四块切屏峰值与互斥五元组（`eb90fb9`，HFLUSH-1 off 臂）

- **历史参照声明**：以下数字测自 commit **`eb90fb9`**（早于 `#254` backdrop 边缘修复 `0425afe`），配置为当时默认开 **B5c + FSM-1**（SCROLL-PAINT-1 亦默认开），`windowValid=true`，视口 `390×844`、DPR=1（冷 n=15、稳 n=30 有效样本）。**它们不是 `c8b2f04` 的现测成绩**；`c8b2f04`（含 `#254` 按元素各自模糊链、绕过共享整屏 blur 缓存）干净窗四块切屏重测任务 **M34 已交付并合入**（报告见 `reports/baseline/BASELINE-CLEAN-WINDOW-REPORT.md`），但**两次正式持锁窗均为 `windowValid=false`**（详见本文 §9），因此 `c8b2f04` 至今**仍无正式 `windowValid=true` 四块切屏基线账本**，本表继续作为唯一正式干净窗历史参照（标注为历史参照）。
- 原始数据路径：`typora-perf/out/phase1-ab-rebench/hflush1-eb90fb9-20261223-065441/phase1-ab-analysis.json`；报告摘要：根仓 `.team/work/perf/hflush1-ab-report-eb90fb9.md`；在 `00-VISION-AND-BOUNDARIES.md` §5.1 与 `06-QUALITY-GATES-AND-MILESTONES.md` §1.1 中逐项转录并复核。

| 指标（ms，中位数） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 `frameMs` | **97.5** | **48.6** | **72.0** | **34.2** |
| `Lp = layoutMs - kernelMs` | **47.9** | **25.9** | **39.65** | **22.25** |
| `K = kernelMs` | **9.9** | **4.2** | **9.2** | **2.4** |
| 　└ 其中纯 `wasmMs`（K 子集，**不再相加**） | 5.2 | 2.7 | 4.45 | 1.35 |
| `C = collectMs` | **16.4** | **7.4** | **12.65** | **3.85** |
| `D = paintMs - collectMs` | **22.8** | **11.0** | **8.95** | **4.8** |
| 余量 `frameMs - layoutMs - paintMs` | **0.6** | **0.2** | **0.6** | **0.1** |
| 峰值帧外 `syncMs`（同步 click handler） | 10.9 | 9.3 | 6.0 | 5.7 |
| rAF 对齐 / 观测间隙 `median(t - frameMs - syncMs)` | ~6.8 | ~13.9 | ~10.45 | ~14.2 |
| `row.t`（`clickToPeakObservedMs`，点击→观测到峰值帧） | **115.7** | **72.7** | **86.95** | **53.35** |

读表纪律（`00` §5.1 / H6）：

1. 逐帧单样本满足 `Lp_i + K_i + C_i + D_i + 余量_i = frameMs_i`，但各列独立取中位数后相加为 `97.6 / 48.7 / 71.05 / 33.4`，与 `frameMs` 中位 `97.5 / 48.6 / 72.0 / 34.2` 存在正常统计差，**不得强求中位数线性相加**。
2. `Lp` 内最大头是 CSS 请求准备 `prepMs`（四块 `prepMs` 中位分别为 **42.6 / 23.1 / 35.3 / 19.05 ms**，`peakTrace.prepMs`）；`Lp` 与 `prepMs` 差来自计时起止边界不同（`src/layout/rust-backend.js:2088,2368` vs `src/page/boot.js:2001-2041`）。
3. `frameMs` **不含** click handler 的 `syncMs`；`row.t` 到观测到峰值帧时刻、含 rAF 对齐间隙，也不等于点击→完整上屏总墙钟 `wallToSettled`。

### 1.2 卡组滚动基线与 `#279` 正式裁决（`1df773d` 干净窗，历史参照）

- 来源：根仓 `.team/work/perf/ab-scroll-offset-cache.md`（2026-12-24 完成，8 对 ABBA，`windowValid = true`：外层 7/7 + raw 4/4 全过，`pageErrorsTotal = 0`）；开关 `__typoraEnableScrollLayerOffsetCache` 在 `c8b2f04` 默认 `false`（`src/page/scene.js:4520`）【代码实证】。

| 项 | 数值 / 结论 | 口径说明 |
|---|---|---|
| 干净窗 OFF 基线（`1df773d` 默认 OFF） | touch `rafFps` 中位 **49.03**（p95 20.1ms；`frameMs` 中位 **8.40ms**、`drawMs` **5.27ms**、`buildRunMs` **4.55ms**）；js `rafFps` **50**（p95 20.1ms；`frameMs` **8.53ms**、`drawMs` **5.30ms**、`buildRunMs` **4.52ms**） | 已顶本机 headless **~50Hz rAF 天花板**（native 参考 50.0fps / p95 20.1ms）；`frameMs ~8.4ms` 远低于 20ms 调度周期，FPS 比对帧内工作变化钝感 |
| `#279` ON vs OFF 裁决 | **维持默认 OFF，不提切默认 PR** | touch `buildRunMs` 4.55→0.64ms、`drawMs` 比 0.75、`frameMs` 比 0.89，但 **FPS 比仅 1.01** [0.980,1.041]、墙钟比 1.000、`collectMs` 比 1.13；js 粗跳 ON 层构建总数约 **196 vs OFF 102**（`offHits` 11、`offsetBuilds` 171 + legacy 25）、`drawMs` 比 **1.21（慢 21%，0/8 对更优）**、墙钟比 **1.09（慢约 9%）**、`>25ms` 长步 4→11 |
| 正确性旁证与既有残差 | 停稳 OFF vs ON 内部对拍 `delta>4=0`、`maxDelta≤2`、`rectDelta=0` | ON 对原生 Chrome 仍有既有结构性像素/盒差（touch 段参考约 92k 像素 `delta>4`、盒高差 10.67px，非 `#279` 引入） |
| 「皇战卡组滚动 26.1fps」旧数字（**禁用**） | 来自 `fff015e` 非干净窗归因运行，建锁瞬间 `preChromeCount=16`、`windowValid=false`（触摸 ~26.11fps、JS ~36.9fps） | 只能用于 CPU profile 归因（Three 背景循环占 CPU 39.8%–42%），**严禁**作为干净基线引用（26.1fps 教训） |

### 1.3 B18 `timer 0.3` / `elixir 0.5` 门为什么不作验收门

来源：根仓 `.team/work/perf/B18-step2d-rerun-timing-report-d4c580b.md`（`:88-89`）、`B18-wasm-fixedcost-split-50e8605.md`、`B18-elixir-miss-rootcause.md`；详见 `00` §5.4。

| 问题 | 实证内容 | 结论 |
|---|---|---|
| 计时对象偏差 | 测的是 `kernelMs`（`laid - built`，`src/layout/rust-backend.js:2370-2378`），不含级联 `prepMs`（`:2088-2368`） | 漏掉皇战切屏主矛盾 `Lp`/`prepMs` 与 `C`/`D` |
| 分母非 Chrome | 用历史 `405bc22` wasm 吞吐探针（固定 38 帧回放 ±25%）做归一化 | 只校正宿主相对旧探针速度，不是与原版 Chrome 对拍 |
| 协议前提失效 | 硬要求 `prewarm 763/763`，而 `c335c73`（PR #249）已物理删除 `src/page/prewarm.js` 与 warm manifest | 在当前基线上物理不可复现 |
| `timer` 未过 0.3ms 的主因 | 原始 `kernel` p50 **0.4ms**（n=20，0.1ms 取整量化），其中 `wasm p50 0.2ms`、归一化后 0.37ms FAIL | 小样本 + 0.1ms 时钟量化主导，非内核布局能力不达标 |
| `elixir` 未过 0.5ms 的主因 | 每轮只抓 idle `count 5→6` 冷首跳变（n=5，原始值 `0.7/0.8/0.8/0.8/0.8`），触发 `reflow=74` 重复度量；早期汇总暖态 `wasm ~0.31ms`【未证实待验：待 M0b 暖态 ≥100 样本复核】 | 冷暖混测失真；audit 微事件门须自定暖态 ≥100 次重复采样、微秒级计时 |

---

## 2. M0a 静态账本（4 游戏源码模板扫描）【估算】

- **来源文件**：`reports/m0a/m0a-results.json`（`schemaVersion: "m0a-static-1"`，`generatedAt: "2026-12-24"`）、`reports/m0a/M0A-REPORT.md`。
- **生成命令**（在 `audit/` 目录下运行，纯 Node、零浏览器、零网络；默认读取只读 `../games` 并写回 `reports/m0a/`）：
  ```bash
  node tools/m0/analyze.mjs
  # 或 npm run m0:template-scan
  # 指定输出目录与游戏根（不覆盖入库报告）：
  node tools/m0/analyze.mjs --games-root D:/Projects2027/lowpoly-game/games --out out/m0a-recheck --generated-at 2026-12-24
  ```
- **方法**：纯静态词法/模板扫描 + 容错 HTML 骨架解析 + 保守 CSS 匹配；所有节点数、实例数与覆盖率权重均为静态【估算】，不是运行时实测。

### 2.1 生产 `innerHTML` 赋值点完整账目

恒等式：`总赋值点 = 空串清空 + 可静态还原 + 非字面量无法静态还原`。

| 游戏 | innerHTML 总赋值点 | 空串清空 | 非空赋值 | 可静态还原 | 非字面量无法静态还原 | 非字面量占非空比 | 提取 HTML 片段（`childTemplate`） | `BH.el` 类 helper HTML 调用点 | 背景：`createElement` / 入口静态元素 |
|---|---:|---:|---:|---:|---:|---:|---|---:|---|
| `clash-royale` | 14 | 6 | 8 | 8 | 0 | 0.00% | 11（6） | 0 | 13 次 / 311 个 |
| `boxhead` | 18 | 8 | 10 | 9 | 1 | 10.00%（占总 5.56%） | 24（4） | 3 | 14 次 / 368 个 |
| `brick-breaker` | 11 | 5 | 6 | 6 | 0 | 0.00% | 8（3） | 0 | 9 次 / 323 个 |
| `sheep-sheep` | 4 | 2 | 2 | 2 | 0 | 0.00% | 2（1） | 0 | 7 次 / 156 个 |
| **合计** | **47** | **21** | **26** | **25** | **1** | **3.85%** | **45（14）** | 3（含于源码扫描） | — |

补充事实【代码实证】：

- 唯一非字面量点：`boxhead` `ui/core.js:17:25` `e.innerHTML = html`（`BH.el(tag, cls, html)` 内部形参转发，`ui/core.js:14`）；全项目 `BH.el` 调用 10 次，其中含静态 HTML 模板 3 处已按 `html-helper` 提取，不重复计入 innerHTML 赋值点总数。
- 45 个源码模板片段含 **14 个循环子模板（`childTemplate`）**：按游戏 `clash-royale` 6（片段总 11）、`boxhead` 4（总 24）、`brick-breaker` 3（总 8）、`sheep-sheep` 1（总 2）；其中静态可证循环长度 `5 / 3 / 1 / 1` 个，不可静态确定 `1 / 1 / 2 / 0` 个（不可静态确定时 `loopBoundEstimate=null`，回退静态出现次数给主估算权重）。
- `templateSourceId` 源码模板组数：`clash-royale` **11**、`boxhead` **24**、`brick-breaker` **8**、`sheep-sheep` **2**，合并池 **45**；`componentShapeKey` 组数分别为 **10 / 16 / 4 / 2**（合并池 **30**），`tagShapeKey` 组数分别为 **7 / 15 / 4 / 2**（合并池 **24**）。

### 2.2 Top-N 覆盖率关键值（`templateSourceId` 统一门口径，全部【估算】）

权重公式：
- `estimated`（主估算）：`weight = skeletonElementCount × estimatedInstances`（`estimatedInstances = loopBoundEstimate !== null ? max(1, loopBoundEstimate) : staticOccurrenceCount`）。
- `occurrence`（静态出现次数）：`skeletonElementCount × staticOccurrenceCount`。
- `lowerBound`（最保守循环下界=1）：`skeletonElementCount × 1`。

| 范围 | 组数 | `estimated` Top-10 / 20 / 50 | `occurrence` Top-10 / 20 / 50 | `lowerBound` Top-10 / 20 / 50 | 最保守 Top-10 / Top-20 / Top-50 | 统一门 `verdictCode` |
|---|---:|---|---|---|---|---|
| `clash-royale` | 11 | 98.82% / 100% / 100% | 98.00% / 100% / 100% | **96.97%** / 100% / 100% | 96.97% / 100.00% / **100.00%** | `continue-component-ir` |
| `boxhead` | 24 | 87.29% / 96.61% / 100% | 78.57% / 94.29% / 100% | 79.10% / 94.03% / 100% | **78.57%** / **94.03%** / **100.00%** | `continue-component-ir` |
| `brick-breaker` | 8 | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100.00% / 100.00% / 100.00% | `continue-component-ir` |
| `sheep-sheep` | 2 | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100.00% / 100.00% / 100.00% | `continue-component-ir` |
| **合并池 `overall`** | **45** | **70.04% / 86.92% / 100%** | **63.31% / 79.14% / 100%** | **58.82% / 76.47% / 100%** | **58.82% / 76.47% / 100.00%** | `continue-component-ir` |

对照口径补充（来源 `coverageByKey`）：

- `componentShapeKey` 最保守 Top-50：4 款与合并池均为 **100%**（组数 30，亦 ≤50 饱和）；合并池最保守 Top-10/20 = **65.55% / 88.24%**（`lowerBound`），`estimated` = 72.57% / 93.67%，`occurrence` = 67.63% / 89.93%。
- `tagShapeKey`（纯 tag 骨架虚高对照，不作门）：合并池 `estimated` Top-10/20 = 75.11% / 97.05%，`occurrence` = 72.66% / 94.96%，`lowerBound` = 70.59% / 94.12%。

### 2.3 非饱和集中度表（`lowerBound` 权重下的 `concentration` / `nonSaturatedReference`，直接读自 JSON）

以下数值均从 `m0a-results.json` 的 `games[].m0aConclusion.nonSaturatedReference.templateSourceId` 与 `overall.m0aConclusion.nonSaturatedReference.templateSourceId` 读取核对【代码实证】：

| 范围 | 口径 | 组数 | Top-1 占比 | Top-5 占比 | `nToCover60` | `nToCover80` |
|---|---|---:|---:|---:|---:|---:|
| `clash-royale` | `templateSourceId` | 11 | 33.33% | 75.76% | 4 | 6 |
| `boxhead` | `templateSourceId` | 24 | 28.36% | 64.18% | 4 | 11 |
| `brick-breaker` | `templateSourceId` | 8 | 21.43% | 78.57% | 4 | 6 |
| `sheep-sheep` | `templateSourceId` | 2 | 80.00% | 100.00% | 1 | 1 |
| **合并池** | `templateSourceId` | **45** | **15.97%** | **46.22%** | **11** | **23** |
| `clash-royale` | `componentShapeKey`（对照） | 10 | 33.33% | 75.76% | 4 | 6 |
| `boxhead` | `componentShapeKey`（对照） | 16 | 28.36% | 73.13% | 3 | 7 |
| **合并池** | `componentShapeKey`（对照） | **30** | **15.97%** | **48.74%** | **9** | **16** |

（注：各游戏 `nonSaturatedReference.componentShapeKey` 的 `boxhead` Top-5 占比在 `m0a-results.json` 为 `73.1343%`，而 `coverageByKey.componentShapeKey.lowerBound.concentration.top5Share` 为 `73.1343%`，与上表一致；`brick-breaker` `componentShapeKey` 为 28.57% / 100.00% / 3 / 4，`sheep-sheep` 为 80% / 100% / 1 / 1。）

### 2.4 M0a 门规则与饱和警示

- **门规则**（`00` §4 / `06` §8）：取三组权重方案 Top-50 `templateSourceId` 覆盖率的最小值（阈值判断用未四舍五入比值）：`≥60%` → `continue-component-ir`；`<50%` → `shrink-to-reconcile-batching`（收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」）；`0.50 ≤ p < 0.60` → `gray-zone`（交 Chief/用户裁决）。
- **饱和警示（必读）**：4 款游戏与合并池的 `templateSourceId` 组数（`11/24/8/2/45`）**全部 ≤50**，`m0aConclusion.saturation.templateSourceIdTop50Saturated = true`，Top-50 已囊括全部源码模板组，故 **Top-50=100% 是组数机械饱和而非少数模板高度集中**；它不构成单独推进组件 IR 的充分证据。合并池非饱和最保守 Top-10 仅 **58.82%**（略低于 60%），必须结合 Top-10/20、`nToCover60/80`、非 `innerHTML` 来源（`createElement`/入口静态 DOM）以及 M0b 运行时采样解读。
- **其他静态局限**：CSS 外部祖先类保守匹配占比 100% 是裸 `<span>/<b>` 标签带来的「静态可能性上界」，非实际计算样式命中；4 款生产 CSS 中 `+`、`~` 组合器与 `:has(` 扫描计数均为 0（`+`/`~`/`:has` 表见 `M0A-REPORT.md` §3）。

---

## 3. M0b 运行时 DOM 采样账本【实测】（部分归类为【估算】）

- **来源文件**：`reports/m0b/runtime-clash-royale.json`、`reports/m0b/runtime-boxhead.json`（schema `m0b-runtime-report/1`）、`reports/m0b/M0B-RUNTIME-REPORT.md`。
- **生成命令**（在 `audit/` 目录下，需已获浏览器门授权并遵守本机 slot 纪律；脚本只连 `127.0.0.1` 本地静态服务）：
  ```bash
  # 在 audit/ 下（--out 默认 reports/m0b，--games 只支持 clash-royale,boxhead）
  CHROME="C:/Program Files/Google/Chrome/Application/chrome.exe" \
    node tools/m0b/run-probe.mjs --games clash-royale,boxhead \
      --games-root D:/Projects2027/lowpoly-game/games \
      --typora-root D:/Projects2027/lowpoly-game/typora-wt-audit \
      --battle-ms 10000 --in-game-ms 10000
  # 只重跑其中一款且不覆盖另一份正式 JSON 时，写到 out/：
  node tools/m0b/run-probe.mjs --games boxhead --out out/m0b-boxhead --generated-at 2026-12-24
  ```
- **依赖与前提（实读 `tools/m0b/run-probe.mjs`、`lib/env.mjs`、`lib/playwright-resolver.mjs`）**：
  - 支持游戏 `PROBE_GAMES = ['clash-royale', 'boxhead']`（传其他游戏直接报错）；要求 `<gamesRoot>/<id>/site/` 已构建存在（含 `game.html` 或 `index.html`），直接伺服原版 `games/<id>/site`，**不注入 typora 兼容层、不改游戏源码**。
  - Playwright 从 `<typoraRoot>/node_modules` 用 `createRequire` 只读解析（要求 typora 根含 `package.json`，本次实测解析到 `playwright 1.65.2`）；`--typora-root` 在这里**只用于解析 Playwright 包**，不作为页面运行时底座。Chrome 可执行文件优先 `process.env.CHROME`，否则回退 `C:/Program Files/Google/Chrome/Application/chrome.exe`，再找不到则交给 Playwright 默认浏览器。
  - 读取 `reports/m0a/m0a-results.json` 的 `topTemplates` 做形态匹配参照（要求 M0a 报告已在位）。
  - 通过 `git rev-parse --path-format=absolute --git-common-dir` 的父目录定位主工作树 `mainRoot`，在主根 `.team/slots/` 申请确定性 slot（`chrome.lock` 不存在且活跃槽 <2，默认最多等 10 分钟、每 12s 轮询），用 `addInitScript(installRuntimeProbe)` 在页面脚本前注入探针 `m0b-probe/1`；结束在 `finally` 中关闭 browser 并把自有 slot 文件 rename 为 `released-...`（核对 `pid` 与 `owner`），**从不启动多个 Chrome 实例，也不占 `chrome.lock`**。

### 3.1 采样环境与步骤通过率【实测】

| 环境项 | `clash-royale` | `boxhead` |
|---|---|---|
| 对象 | 原版构建 `games/clash-royale/site/game.html`（无 typora） | 原版构建 `games/boxhead/site/game.html`（无 typora） |
| 浏览器 / Playwright | Chrome `159.0.8154.113`（headless）/ Playwright `1.65.2` | 同左 |
| 视口 / DPR | `390×844` / `DPR=1` | `390×844` / `DPR=1` |
| GPU（`WEBGL_debug_renderer_info`） | `Google Inc. (AMD)` / `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`（硬件 GPU） | 同左 |
| 采样时间 / 流程墙钟 | `2026-12-24T09:48:54.789Z → 09:49:20.896Z`（26107 ms） | `2026-12-24T09:49:21.043Z → 09:49:40.404Z`（19361 ms） |
| 步骤通过 | **18 / 18 PASS** | **15 / 15 PASS** |
| `pageErrors` | **0** | **0** |
| `consoleErrors` | **0** | **2**，全部为本地静态服务 `/favicon.ico` 404（`server.notFoundPaths = {"/favicon.ico": 2}`），非业务脚本错误 |
| 槽位纪律 | 申请前活跃槽仅他任务 1 个、自建 slot 等待 0ms，结束 `lockExistsAfterRelease=false` | 同一 Chrome 实例顺序跑第二个 context，复用同一已申请的 slot（整个 run-probe 进程只占 1 个 slot） |

### 3.2 关键交互步骤与业务状态核对【实测】

`clash-royale` 18 步（`title-stable` → `open-deck` → `deck-scroll-wheel` → `deck-scroll-bottom` → `deck-scroll-top` → `hover-card` → `remove-card` → `add-card` → `filter-spell` → `filter-all` → `preset-click` → `start-battle` → `battle-select-card` → `battle-clear-selection` → `battle-steady-sample` → `battle-pause` → `battle-resume` → `return-title`）：

| 步骤名 | 实测结果与状态证据（来源 `steps[].detail`） | 关键探针增量（调用/变化） |
|---|---|---|
| `title-stable` | 标题可见、`loading` 隐藏、主菜单按钮 5 个、标题卡组预览子元素 8 | 0 writes |
| `open-deck` | 点真实 `[data-action="deck"]` 进卡组：收藏卡 22、卡组槽子项 8（槽卡 8）、预设按钮 5、详情 hero 存在 | `innerHTML` 96、`createElement` 86、`appendChild` 86（**单次进卡组两轮渲染实证**，对应 `openDeck()` 先调 `renderDeck()` 再 `showScreen("deck")` 重复调用，`src/main.ts:242-245,218-230`） |
| `deck-scroll-wheel` | 滚轮 `deltaY=420` 后原生容器 `#screen-deck` `scrollTop` 从 0 移到约 420（`maxScroll=1549`，`scrollHeight=2393`） | 0 markup writes（纯滚动不重建 innerHTML） |
| `deck-scroll-bottom` / `deck-scroll-top` | `scrollTop` 设到底部 `1549`、再回 `0` 均精确生效 | 0 writes |
| `hover-card` | hover 第一张卡：详情名 **骷髅兵**（`skeletons`）、`detailStatRows = 8` 项详情统计 | `innerHTML` 1（详情局部重绘） |
| `remove-card` / `add-card` | 打开 `#card-info-modal` 点「移出卡组」：卡组内卡 `8→7`（`deckCountText` 对应变化）、槽卡减少；再点「加入卡组」：`7→8`（`8/8`）、空槽 0 | 分别 `innerHTML` 48 / 51（整片收藏列表重建） |
| `filter-spell` / `filter-all` | 筛选 `spell` 后可见卡 **3** 且 `aria-selected=true`；恢复 `all` 后可见卡 **22** | `innerHTML` 29 / 48 |
| `preset-click` | 点首个预设「均衡推进」：卡组保持 8 张、槽卡 8、详情 hero 存在 | `innerHTML` 48 |
| `start-battle` | 点 `#start-battle` 进 `#screen-battle` 并等倒计时隐藏：手牌 4、下一张子节点 1、`timerText="3:00"`、圣水 `"5"`（圣水段 10） | `innerHTML` 16、`textContent` 731/7、`classList` 1334/10、`style` 1460/10（`--p` 1460/10） |
| `battle-select-card` / `battle-clear-selection` | 点手牌第一张进入放置态（`body.placing=true`、选牌 1）；按 `Escape` 清除（`placing=false`、选牌 0、暂停窗未开） | `classList` 145/2、154/2；`style` 160/16、170/16（`--p` 160/16、170/16） |
| `battle-steady-sample` | 稳态实测 **10035 ms**（请求 10000ms）：timer `"3:00"→"2:50"`、圣水 `"5"→"8"`、战斗屏可见、反推游戏帧数 **约 502 帧**（按每帧 10 次 `--p` 反推） | 见 §3.3 稳态段表 |
| `battle-pause` / `battle-resume` | 点 `#pause-btn` 弹 `#pause-modal`（`hidden` 属性切换），点 `#resume-btn` 恢复战斗 | `hidden` MutationObserver 记录增加（暂停步骤 `hiddenAttrMutations=18`，含稳态余波），`textContent` 68/0、72/1 |
| `return-title` | 再暂停后点 `#quit-battle-btn` 返回标题：标题可见、战斗/暂停/结算均隐藏 | `innerHTML` 9、`createElement` 20 |

`boxhead` 15 步（`title-stable` → `open-help-modal` → `close-help-modal` → `open-settings-modal` → `settings-tab-game` → `close-settings-modal` → `open-scores-modal` → `close-scores-modal` → `enter-lobby` → `lobby-toggle-adv` → `start-game` → `in-game-sample` → `pause-game` → `resume-game` → `return-title`）：

| 步骤名 | 实测结果与状态证据（来源 `steps[].detail`） | 关键探针增量 |
|---|---|---|
| `title-stable` | `window.__bh.ready=true`、标题可见、主菜单按钮 6、角色卡 4、**地图卡 18**、Logo 子节点 8 | 0 writes（首屏初始化在 `pre-flow` 前已完成：菜单构建累计 `innerHTML` 66、createElement 87、appendChild 56） |
| `open-help-modal` / `close-help-modal` | 打开 `#m-help` 全屏 390×844 可见（帮助卡 3），点 `[data-close]` 关闭隐藏 | `classList` 1/0、`mutAttr` 2 |
| `open-settings-modal` / `settings-tab-game` / `close-settings-modal` | 设置 3 个 tab：初始 `video` 行 7；切 `game` tab 后 `selectedTab="game"`、行 4（血迹/得分飘字/自动暂停/开局提示）；关闭后隐藏 | `open-settings` `innerHTML` 31 / `createElement` 51；`tab-game` `innerHTML` 17 / `createElement` 28 |
| `open-scores-modal` / `close-scores-modal` | 排行榜浮层可见、表格存在、当前无记录 `rows=0` 且空态 `emptyVisible=true`；关闭隐藏 | `innerHTML` 1 |
| `enter-lobby` / `lobby-toggle-adv` | 点「开始游戏」进大厅：模式按钮 3（当前「单人」）、难度按钮 4、P1 角色 4、**地图卡 18**、开始按钮存在；高级选项展开（`hidden=false, aria-expanded=true`）再收起（`hidden=true, aria-expanded=false`） | `lobby-toggle-adv` `setAttribute` 2/2 |
| `start-game` | 点 `#start-btn` 开局进 3D 场景：`inGame=true`、HUD 可见、`scoreText="0"`、`timeText="00:00"`、`waveText="1"`、`zombiesText="0"`、武器「手枪」 | `innerHTML` 17、`createElement` 27、`appendChild` 10、`textContent` 21/2、`classList` 21/6 |
| `in-game-sample` | 实测 **10043 ms** 内模拟鼠标移动+点击射击：`pointerTicks=64`，时间 `00:00→00:10`、僵尸数 `zombies 0→10`（`wave=1`），**`score 0→0`、kills `0`（未击杀）**，弹药 `∞`、HP `200`、暂停窗未开 | `textContent` 20/20、`mutAttr` 83（其中 `style` 属性变更 64，对应准星 `style.transform` 命名属性写入） |
| `pause-game` / `resume-game` | `Esc` 暂停：面板可见、`menuOpen=true`、标题含「角斗场 · 单人 · 入门」；点继续后恢复 `inGame=true`、`menuOpen=false` | `pause`：`textContent` 1/1、`classList` 2/2；`resume`：`createElement` 1、`textContent` 1/1 |
| `return-title` | 再 `Esc` 暂停并确认退出返回标题：`inGame=false`、`titleActive=true`、游戏清理 `gameCleared=true`、暂停/确认框隐藏 | `innerHTML` 2、`textContent` 4/3 |

### 3.3 全程写入计数与稳态段同值短路红利【实测】

`changed` 语义来自 `tools/m0b/lib/probe-inject.mjs` 包装器实测：写前读旧值、写后读新值（或比对记忆串），不同记 `changed=1`。

| 写入 API | `clash-royale` 全程 total / changed（unchanged） | `clash-royale` 备注 | `boxhead` 全程 total / changed（unchanged） | `boxhead` 备注 |
|---|---|---|---|---|
| `Element.innerHTML` setter | **364 / 328**（36） | `empty=35`（空串清空），`truncated=0`，`textOmitted=0`，`bytes=69471` | **134 / 130**（4） | `empty=10`，`textOnly=70`（纯文本串），`bytes=28426` |
| `insertAdjacentHTML` | 0 / 0 | — | 0 / 0 | — |
| `createElement` / `createElementNS` | **357 / 0** | top：button×235, span×80, canvas×41, div×1 | **230 / 0** | top：div×71, button×69, canvas×67, img×18 |
| `appendChild` | 316 / 316 | — | 145 / 145 | — |
| `insertBefore` | 0 / 0 | — | 18 / 18 | — |
| `removeChild` / `replaceChildren` | 0 / 0 | — | 0 / 0 | — |
| `textContent` setter | **3140 / 67**（3073） | 同值未变率 **97.87%**；top：`b#timer` 723/11、`span#elixir-rate` 723/0、`span#phase-label` 723/2、`b#elixir-count` 723/4 | **58 / 38**（20） | `b#h-time` 12/11、`b#h-zombies` 11/10、`span.a` 10/1 |
| `classList`（add/remove/toggle/replace 合计） | **6699 / 126** | `add` 113/113、`remove` 5/0、`toggle` **6581/13**、`replace` 0/0 | **82 / 22** | 来源 `runtimeCapture.classList` 各方法相加 |
| `style.setProperty` | **7309 / 650**（6659） | 其中 `--p` **7230 / 571**；`--rarity` 79/79 | **11 / 5**（6） | `--p` 0/0；`--ui-scale` 1/1、`--game-x` 5/1、`--game-y` 5/3 |
| `setAttribute` | **231 / 209**（22） | `aria-label` 200/200、`aria-selected` 28/8、`aria-checked` 2/0、`data-engine` 1/1 | **60 / 58**（2） | `aria-pressed` 26/26、`data-level` 18/18、`data-char` 8/8、`aria-expanded` 4/2 |

> **关于 `innerHTML` changed 的关键 caveat**：`innerHTML` 的 `changed`（`probe-inject.mjs:374-375`）是拿本次写入字符串与 `lastInnerMap` 中**上次写入字符串**比较（首次写视为 changed），**不是与实际 DOM 子树序列化比较**，也不是「当前 DOM 与写入前 DOM 是否不同」。因此即使两次写入同一字符串，DOM 子树仍可能被浏览器重新解析重建；反过来 `innerHTML` 写入串相同也仍会触发 `textContent` 文本节点 replace（稳态段 `mutations` 中 `addedTexts=2008, removedTexts=2008` 即源于此——每帧给 4 个 HUD 文本节点写同值 `textContent`，探针虽判 `textContent changed=13`，但原生 setter 仍执行并重建了文本节点，共 2008 次文本节点移除/新增！）。**这正是「游戏侧先同值判断再写、或引擎桥侧做真同值短路」能避免大量 DOM 突变的原因**（同值短路收益方向成立，但真实省下的重排/绘制成本须 M1/M2 实测，不能直接把 97.87% 换算成帧耗时降幅）。

`clash-royale` 稳态 10.035s 段（`battle-steady-sample` `delta.counters`，约 502 个游戏帧，`probeFlushBuckets` rAF 分桶 251）【实测】：

| 指标 | 调用 total | 实际值变化 changed | 未变化 unchanged | 每反推游戏帧均值 |
|---|---:|---:|---:|---:|
| `textContent`（4 个 HUD 节点） | **2008** | **13** | 1995（99.35% 未变） | 4 次写 / 帧（实测约 3.996） |
| `style.setProperty`（全部 `--p` 进度条） | **5020**（`--p` 5020） | **505** | 4515（89.94% 未变） | 10 次 `--p` 写 / 帧（`pPerSecond=500.25`） |
| `classList`（全部为 `.toggle`） | **4518**（`toggle` 4518） | **0** | 4518（**100% 未变**） | 9 次 toggle / 帧（`classListPerInferredFrame≈9`） |
| `innerHTML` | 0 | 0 | 0 | 0 |
| `createElement` | 2 | — | — | 低频 |
| `setAttribute` | 0 | 0 | 0 | 0 |
| MutationObserver 副作用 | 记录 3015 条：属性变更 1007（`hidden` 502 + `style` 505）、文本节点增/删各 2008 | — | — | 即便 `classList` 0 变化，属性 `hidden`/`style` 仍产生记录 |

来源 `knownFlowEvidence.battle-hud-per-frame`：`updateHud()` 每帧无条件写 `#timer/#elixir-rate/#phase-label/#elixir-count` 4 次 `textContent` 与 10 个 `<i>` 的 `--p`；`updateHand()` 在签名未变时对 4 张手牌各 `toggle` 2 个类，加 `battleClock` `toggle("urgent")` 共 9 次 `classList.toggle`（对应源码 `games/clash-royale/src/main.ts:583-616,497-533,972-980`）。**结论：同值短路在写入入口侧即可消除 `textContent` 约 99.35%、`--p` 约 89.94% 的同值 DOM 写，以及全部 `classList.toggle` 的类串变化开销；注意 `setProperty` 与 `toggle` 探针读的是 DOM 当前值，因此 `--p` 的 505 次变化对应真实属性值变化（10s 内圣水条约 0.5s 步进一次）与 MutationObserver `style` 变更 505 条一致。**

### 3.4 运行时模板形态归因【实测】（对照 M0a `topTemplates` 形态索引）

来源：`runtime-*.json` 的 `attribution`（`attribution.totals`、`attribution.coverage`）与 `M0B-RUNTIME-REPORT.md` §3。分母定义：

- **写入占比分母** = 捕获到的 markup 写入总数（`capturedMarkupWrites` = `innerHTML + insertAdjacentHTML` 次数）；
- **节点权重占比分母** = 可解析写入的元素节点总数（`parsedElementNodes`）；不可解析写入只计入写入占比、不进入节点权重分母。

#### `clash-royale`（捕获 markup 364 次；可解析 **329** 次；不可解析 **35** 次空串清空，占全部写入 **9.62%**；可解析元素节点权重 **1901**）

| 归因层 | 写入次数 | 写入占比（/364） | 元素节点权重 | 节点权重占比（/1901） |
|---|---:|---:|---:|---:|
| `exactComponent`（精确组件形态） | 114 | 31.32% | 228 | 11.99% |
| `componentExtension`（组件扩展，含条件插值多出同级元素与嵌套片段展开） | 213 | 58.52% | 1649 | 86.74% |
| `exactTag` | 0 | 0.00% | 0 | 0.00% |
| `tagExtension`（tag-only 扩展） | 2 | 0.55% | 24 | 1.26% |
| `unmatched`（完全未命中） | 0 | 0.00% | 0 | 0.00% |
| **汇总 `componentMatched`（exact + componentExtension）** | **327** | **89.84%**（JSON `0.898352`） | **1877** | **98.74%**（JSON `0.987375`） |
| **汇总 `anyTemplateMatched`（含 tag 扩展）** | **329** | **90.38%**（JSON `0.903846`） | **1901** | **100.00%** |
| 不可解析（`unparseable`） | 35（`emptyClear=35`） | 9.62% | 不计入分母 | — |

`componentExtension` 213 次内部构成（来源 `M0B-RUNTIME-REPORT.md` 与归因栈核对）：**200 次**为 `src/main.ts:441:19` 卡片模板在三元 `opts.hand` 等条件插值下多出 `span.rarity` / `span.key` 同级元素的 `insertions`（典型签名 `root(span.cost(),span.rarity(),span.art(img()),span.lvl(),span.name())` 192 实例 + `root(...,span.key())` 8 实例），**13 次**为详情面板 `detail-stat` 列表展开（`src/main.ts:363:10`，11 个 35 元素签名 + 2 个 32 元素签名，对应详情统计行 5/6/7/8 变体）。`tagExtension` 2 次（节点权重 24）来自 `setCrowns` 写入 3 个 `<span class="crown"><svg><path/><path/></svg></span>`（`div#enemy-crowns` / `div#player-crowns` 各 1 次），匹配源码片段 `src/main.ts:443:24` 等单 `<span>` 模板的兄弟级 tag 扩展。**`unmatched=0` 意味着在本次已跑路径里，凡可解析为元素子树的 `innerHTML` 写入，100% 节点权重都落在 M0a 已识别的源码模板形态或其条件插值扩展内。**

#### `boxhead`（捕获 markup 134 次；可解析 **54** 次；不可解析 **80** 次 = `emptyClear` 10 + `textOnly` 70，占全部写入 **59.70%**；可解析元素节点权重 **160**）

| 归因层 | 写入次数 | 写入占比（/134） | 元素节点权重 | 节点权重占比（/160） |
|---|---:|---:|---:|---:|
| `exactComponent` | 47 | 35.07% | 128 | 80.00% |
| `componentExtension` | 7 | 5.22% | 32 | 20.00% |
| `exactTag` / `tagExtension` | 0 / 0 | 0.00% / 0.00% | 0 / 0 | 0.00% / 0.00% |
| `unmatched` | 0 | 0.00% | 0 | 0.00% |
| **汇总 `componentMatched`** | **54** | **40.30%**（占总写入） | **160** | **100.00%**（可解析节点内占 100%；`54/54` 写入） |
| **汇总 `anyTemplateMatched`** | **54** | **40.30%** | **160** | **100.00%** |
| 不可解析（`unparseable`） | 80（`emptyClear=10` + `textOnly=70`） | 59.70% | 不计入分母 | — |

`boxhead` 形态补充：70 次 `textOnly` 来自 `BH.seg` 纯文本按钮文案（走 `innerHTML = text`），10 次 `emptyClear` 为容器清空；它们不产生元素子树，因此在元素节点口径下 `componentMatched` 占总写入 40.30%，但占**可解析写入 54/54（100%）与可解析节点权重 160/160（100%）**。运行期命中 Top 形态为 `ui/menu.js:94:9` 地图卡（18 实例 / 36 节点，`exactComponent`）、`ui/core.js:124:12` SVG 图标片段（14 实例 / 46 节点，8 exact + 6 extension）、`ui/hud.js:98:40` 武器槽（10 实例 / 30 节点）等。

> 归因边界 caveat：形态匹配只比较**拓扑与静态 class**，不证明计算样式、几何布局或像素等价；索引只取 M0a `topTemplates`（两款当前 11/11、24/24 全列出，`m0aIndexComplete=true`）；采样只覆盖本次跑通的交互路径（皇战未跑完整 3 分钟结算/重赛，boxhead 未跑完整死亡结算与多地图），未出现的 M0a 模板组命中为 0 不代表游戏里永远不用（如皇战结算统计模板 `src/main.ts:650:21` 本次路径未触发）。

### 3.5 L1 / L2 / L3 档位分类【估算】

来源：`runtime-*.json` 的 `tierEstimate`（规则版本 `m0b-tier-estimate/1`），按被包装 API 调用计数；**这是基于 API 语义与来源栈的估算，不是 IR 实现运行结果，严禁当作 M1 已验证档位分布**。

| 档位【估算】 | `clash-royale` 调用 / 占比 | `clash-royale` 变化次数 / 占比 | `boxhead` 调用 / 占比 | `boxhead` 变化次数 / 占比 |
|---|---|---|---|---|
| **L1（可直写槽位）** | **10449（56.74%）** | **717（34.92%）** | **69（9.35%）** | **43（6.66%）** |
| **L2（需局部 reconcile / 状态补丁）** | **7965（43.25%）** | **1334（64.98%）** | **655（88.75%）** | **589（91.18%）** |
| **L3（需回退 / 不支持特性）** | **2（0.01%，精确 0.0109%）** | **2（0.10%，精确 0.0974%）** | **14（1.90%，精确 1.897%）** | **14（2.17%，精确 2.167%）** |
| 合计（守恒核对 `wrappedCalls = L1+L2+L3`，`unclassified=0`） | **18416 / 18416**（变化 **2053**） | 100% | **738 / 738**（变化 **646**） | 100% |

构成明细【估算规则映射】：

- `clash-royale` L1 = `customPropertySlotPatch`（`style.setProperty` 全部自定义属性）7309/650 + `directTextSlotLeaf`（`textContent`）3140/67；L2 主要项 = `classStatePatch` 6687/120、`domElementAllocation`（`createElement`）357/357、`structureMutation`（`appendChild`）316/316、`attributeStatePatch`（`setAttribute`）231/209、`templateFragmentExpansion` 213/206、`templateComponentRebuild` 114/114、`markupClearContainer` 35/6、`rootStateClassToggle` 12/6；L3 = `markupUnsupportedFeature` **2/2**（2 次含 `<svg>` 的 `setCrowns` `innerHTML` 写入）。
- `boxhead` L1 = `directTextSlotLeaf` 58/38 + `customPropertySlotPatch` 11/5；L2 = `domElementAllocation` 230/230、`structureMutation`（`appendChild` 145 + `insertBefore` 18）163/163、`markupTextOnlyReplace`（纯文本 `innerHTML`）70/70、`attributeStatePatch` 60/58、`classStatePatch` 57/12、`templateComponentRebuild` 39/39、`rootStateClassToggle` 25/10、`markupClearContainer` 10/6、`templateFragmentExpansion` 1/1；L3 = `markupUnsupportedFeature` **14/14**（内嵌 `<svg>` 的 Logo/按钮图标 `innerHTML` 写入）。
- **重要 caveat**：
  1. `L3` 在这里仅表示「含内联 SVG 等当前分类器标为 unsupported 的 `innerHTML` 模板片段」，占比极低（0.01% / 1.90%），**不代表整款游戏 1.9% 时间都在 DOM 回退**；
  2. 该分类**未计入** `el.style.<prop> = value` 命名属性赋值与 `el.hidden = ...` 属性反射调用（它们不经 `setProperty`/`setAttribute` 包装器，只在 MutationObserver 里留下 `style`/`hidden` 属性变更记录，如皇战稳态 `hiddenAttrMutations=502`、boxhead `style` 属性变更 64/90）。若把 `hidden` 反射写入纳入，L2/L1 归属需按目标属性重新评估；
  3. `innerHTML` 的 `changed` 是「与上次写入字符串不同」口径（见 §3.3），因此 `tierEstimate` 里的「变化占比」也不是 DOM 子树真实差异占比；真实 L1/L2/L3 比例、回退频率与 1s >5 次熔断触发情况必须在 M1/M2 用 IR 运行时 `tierCounts` 实测。

---

## 4. M21 批 A WebGL2 原型账本【原型实测】

- **来源文件**：`reports/m1/batch-prototype.json`（含 `environment`、`lock`、`summary`、`dpr["1"]`、`dpr["2"]`）、`reports/m1/BATCH-PROTOTYPE-REPORT.md`。
- **原型代码路径**：`prototypes/batch/`（`app.mjs`、`clip-intern.mjs`、`instance-layout.mjs`、`instance-pool.mjs`、`param-table.mjs`、`scene-spec.mjs`、`shader-source.mjs`、`fixture.html`、`fixture.css`、`index.html`）与 `tools/m1/run-batch-prototype.mjs`。
- **生成 / 复现命令**（在 `audit/` 下，需获浏览器门授权，占 1 个本机确定性 slot）：
  ```bash
  node tools/m1/run-batch-prototype.mjs --k 200
  # 可选参数（实读 parseArgs）：--k <正整数>（默认 200） --lock-poll-ms 12000 --lock-max-wait-ms 600000
  ```
- **依赖解析（实读 `tools/m1/run-batch-prototype.mjs:277-312`）**：用 `resolveTyporaRoot()`（四级解析：CLI 不适用，走 `AUDIT_TYPORA_ROOT` → `../typora-wt-audit` → `git-common-dir` 主根 `typora-wt-audit`，要求含 `package.json`）找到 typora 根，再用 `createRequire` 只读加载 **`playwright`、`pngjs`、`pixelmatch`**（本次实测 `playwright 1.65.2 / pngjs 7.0.0 / pixelmatch 5.3.0`，来自 `D:\Projects2027\lowpoly-game\typora-wt-audit\node_modules`），`audit` 自身零 `npm install`。Chrome 可执行文件查找顺序为 `process.env.CHROME` → `C:/Program Files/Google/Chrome/Application/chrome.exe` → `C:/Program Files (x86)/Google/Chrome/Application/chrome.exe`，找不到则用 Playwright 默认浏览器。

### 4.1 环境与槽位元数据【原型实测】

- 生成时间 `2026-12-24T09:48:57.537Z`；Node `v24.15.0`（win32 x64）；Chrome `159.0.8154.113`（`C:/Program Files/Google/Chrome/Application/chrome.exe`，headless）。
- GPU：`ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`（unmaskedVendor `Google Inc. (AMD)`）。
- 窗口与网络：仅本地 `127.0.0.1` `node:http` 静态服务；`externalRequestsTotal=0`、`pageErrorsTotal=0`、`failedRequestsTotal=0`（`consoleErrorsTotal` 亦在 `errors` 中记录）。
- 锁/槽记录：自建 slot `slot-audit-batchproto-3340.lock`，`finally` 中 rename 释放，`lockExistsAfterRelease=false`；全局 `chrome.exe` 数 before=8 / afterClose=8（包含其他并行 slot 的 Chrome，非独占 `chrome.lock` 计时窗）。**本实验没有 `windowValid` 计时窗判定**。
- 参照臂性质：参照图 `fixture.png` 是**同一台机器同一 Chrome 渲染同目录 `fixture.html` 的 DOM/CSS 页面**，不是原版游戏截图，也不是官方 `tools/golden.mjs` 生成的游戏 golden；夹具无文本元素，不含字形差异项。

### 4.2 实例、参数纹理、裁剪与绘制结构【原型实测】

| 结构项 | 实测 / 配置值 | 来源字段 / 说明 |
|---|---|---|
| 场景与固定实例槽 | `slotCount=32` 个数据实例槽 + `templateCount=2` 个 stencil 模板实例，`instanceBufferCapacity=34` | `prototype.scene`：深色圆角渐变面板 + 3 张稀有度卡（common/rare/epic）+ pill/badge + 进度条（`progress 0.62→0.78`）+ 嵌套圆角 `overflow` 裁剪容器 |
| 实例步长与 attribute | `VecInstance` stride **208 B**；声明 13 个 `vec4` 实例 attribute + `a_pos` = **14** 个 attribute（`location 0..13`），驱动实际 **active attributes = 11**（3 个预留 `a_aux0/1/2` 未用被优化掉） | `MAX_VERTEX_ATTRIBS=16`、`MAX_VARYING_VECTORS=30`；整实例缓冲 `34×208 = 7072 B`（init `bufferData` 2 次共 7104 B，其中主实例缓冲 `gpuInitialBytes=7072`，`initialUploadRanges` 6656 B 为 32 个数据槽） |
| 参数纹理 | **`32×8 RGBA32F`**（每行 32 texels = 128 f32，共 8 行渐变 stop 参数） | init `texImage2D=1`、init `texSubImage2D=0`；运行期（首帧/稳态/单帧更新/循环）`texImage2D=0`、`texSubImage2D=0`；片元 `texelFetch` 读取，实例只带 `paramRow` |
| `clipSetId` 数值 intern | `none=0, outer=1, inner=2`（2 个 clip shape，2 个 clipSet） | `(parentClipSetId, shapeKey)` 两级 memo 按规范化几何值 intern（`clip.interned.stats`：`shapeLookups=3, shapeHits=1, shapeMisses=2`）；同值不同数组引用同 ID |
| `order` run 分组（按 `clipSetId` 邻接） | **3 段 run**：`clipSetId=0` count **26**（slot 0..25）、`clipSetId=1` count **3**（slot 26..28）、`clipSetId=2` count **3**（slot 29..31） | `runs` 数组；`orderChanges=1`（仅初始化排序）；`clip` `lastFrame`：`clipTemplateDraws=3`、`clipSetSwitches=2`、`clipSetCacheHits=0`、`stencilClears=3` |
| WebGL2 上下文属性 | `antialias=true, stencil=true, depth=false`；实测 `samples=4, stencilBits=8, depthBits=0, alphaBits=0`；`preserveDrawingBuffer=true`（供截图对比） | backing 尺寸 DPR1 `390×844`、DPR2 `780×1688`（CSS `390×844`），`dprVerified=true`（`window.devicePixelRatio` 与 backing 均匹配） |
| 硬编码 AA 与精度规则 | 片元 `u_scale=devicePixelRatio` 把 SDF 换到设备像素再算 1 物理像素覆盖带宽；`fill` 直边 `step` 与 `ring` 直边 `clamp(0.5-d)` 保留基线不同规则 | 开发期曾用逻辑 px 带宽导致 DPR2 直边 0.25/0.75 覆盖带（`>4` 占比 1.85%），改为设备像素后 DPR2 `>4` 降到 0.0066% |

### 4.3 每帧 GL 计数、上传与同槽更新耗时【原型实测】（DPR1 与 DPR2 相同处合并标注）

| 指标（每帧，不含 present） | DPR=1 | DPR=2 | 来源 / 说明 |
|---|---:|---:|---|
| GL draw calls 合计（`drawArraysInstanced`） | **6**（3 数据 run + 3 clip stencil 模板 draw） | **6**（同左） | 原型自定目标 `≤10` 达成（`summary.drawCallsPerFrame.prototypeTargetMet=true`）；`drawArrays/drawElements/drawElementsInstanced` 均 0 |
| `instancesDrawn`（6 次 draw 的实例数累加） | 35 | 35 | `firstFrame.instancesDrawn` |
| `useProgram`（每帧调用 / `programSwitches`） | **1 / 0** | **1 / 0** | 状态缓存跨 run 复用程序，仅帧边界重置状态缓存后绑 1 次（`cumulative.programSwitches=0`） |
| `bindFramebuffer` / `uniform*` 调用 | **0 / 0** | **0 / 0** | 直画默认帧缓冲；`uniform*` 仅 init 3 次（`u_canvas/u_paramTex/u_scale`） |
| `readPixels` / `gl.finish` | **0 / 0** | **0 / 0** | 无热路径同步回读 |
| 稳态无脏帧 `bufferSubData` | **0 次 / 0 B** | **0 次 / 0 B** | `steadyFrameBeforeUpdate`（`frameMs` 样本 0.4ms，仅单点记录非统计分位） |
| 单帧业务更新（选中卡 `selectedCard 1→2` + 进度条 `progress 0.62→0.78`）触发的 `bufferSubData` | **7 次 / 112 B** | **7 次 / 112 B** | 7 个变化字段块（`card1/card2` 的 `halo/border/indicator` 共 6 块 + `progress.fill` 1 块）各对应 1 个 16B `vec4` 脏区间，合并后 7 个区间（`byteOffset=1712,2128,2336,2544,2960,3168,4992`，`byteLength` 均 16）；占整缓冲 7072B 的 **1.58%** |
| 同槽更新循环 `K=200` 总墙钟 / 均摊 JS `avgUpdateMs` | 21.2 ms / **0.1060 ms**（`write 0.0515 + submit 0.0545`） | 23.0 ms / **0.1150 ms**（`write 0.0530 + submit 0.0620`） | `summary.updateLoop`；循环内每次均 7 次 `bufferSubData` / 112 B / 6 draw，`stateRestored=true`（结束后回到 `selectedCard=2, progress=0.78`） |

> **为什么不能拿 0.1060 ms 去对 M1 `≤0.05ms` 单槽门判达标**：
> 1. 这个 0.1060ms 是**整个场景更新（7 个实例字段块、6 张卡/进度组件属性）+ 6 次 `drawArraysInstanced` 提交 + instrumentation 包装计数**的批均摊耗时，不是「定宽数值 HUD 单文本槽 L1 更新」耗时（单槽 0.1060ms 中含 write 0.0515ms、submit 0.0545ms；若只看单字段写部分也不等于 HUD TextSlot 路径）；
> 2. 每次迭代内部做了多次 `performance.now()` 掐表与计数对象读写（含观察者效应），不是关闭 trace 的无插桩测量；
> 3. 原型**没有接入 `mountIR`、没有调用布局内核**，因此 `kernel_step=0` 与 `canvas.measureText=0` 在该原型里属于「未走内核/文本路径」，不等于在完整 IR 管线里已验证（结论：`≤0.05ms` 无插桩 L1 单槽硬门 **未证实待验**，须在 M26 + M35 集成后用 `06` §7 批量摊薄计时协议正式测）。

### 4.4 像素对比全表（原型 vs 同页 Chrome `fixture.html` DOM/CSS 参照）【原型实测】

差异定义（`BATCH-PROTOTYPE-REPORT.md` §2 与 `batch-prototype.json` `diff`）：逐像素取 RGB 三通道最大绝对差（0–255）；`paintDiffRatio` = `maxDelta>4` 像素占比；`diffAny` = `maxDelta>0`；blobs 为 `maxDelta>4` 掩码的 4 连通块；diff PNG 用 `pixelmatch(threshold=0.1, includeAA=true)` 生成。注意这里的 `paintDiffRatio` 分母口径与阈值（`delta>4` 直接比例）**不同于** `06`/`00` 对 Chrome 硬门的 `paintMax=0.005`（官方 `conformance` 口径含 pixelmatch/边缘处理），不能直接拿 0.0185% 去宣称过 Chrome `paintMax`。

| 状态 | DPR | 截图尺寸（像素） | 总像素数 | `diffAnyPixels`（`diffAny` 占比） | `delta>4` 像素数（`paintDiffRatio`） | `maxDelta` | `meanMaxChannelDelta` | blobs 数 / 最大连通块（px） | `pixelmatchCount` |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| `base` | 1 | 390×844 | 329,160 | 59,772（**18.1590%**） | **61**（**0.0185%**，精确 `0.018532%`） | **186** | 0.191390 | **21 / 17** | 26 |
| `updated` | 1 | 390×844 | 329,160 | 59,772（**18.1590%**） | **61**（**0.0185%**，精确 `0.018532%`） | **186** | 0.191408 | **21 / 17** | 26 |
| `base` | 2 | 780×1688 | 1,316,640 | 235,665（**17.8990%**） | **87**（**0.0066%**，精确 `0.006608%`） | **166** | 0.183516 | **5 / 35** | 53 |
| `updated` | 2 | 780×1688 | 1,316,640 | 235,512（**17.8873%**） | **87**（**0.0066%**，精确 `0.006608%`） | **166** | 0.183393 | **5 / 35** | 53 |

**最大连通块位置（bbox，物理像素坐标 `[x0,y0..x1,y1]`，来源 `diff[base/updated].blobs.topBlobs`）**：

| DPR / 状态 | Top-1（size, bbox） | Top-2 | Top-3 | Top-4 | Top-5 |
|---|---|---|---|---|---|
| DPR=1 `base` | 17px `[201,418..205,430]` | 9px `[132,523..138,525]` | 8px `[30,578..36,579]` | 5px `[198,415..200,417]` | 2px `[175,282..175,283]` |
| DPR=1 `updated` | 17px `[201,418..205,430]` | 9px `[132,523..138,525]` | 8px `[30,578..36,579]` | 5px `[198,415..200,417]` | 2px **`[300,282..300,283]`**（随选中卡从 card1 移到 card2 而移动） |
| DPR=2 `base` | 35px `[393,828..408,847]` | 17px `[409,848..411,862]` | 17px `[60,1157..74,1159]` | 11px `[264,1047..271,1050]` | 7px `[272,1051..278,1051]` |
| DPR=2 `updated` | 35px `[393,828..408,847]` | 17px `[409,848..411,862]` | 17px `[60,1157..74,1159]` | 11px `[264,1047..271,1050]` | 7px `[272,1051..278,1051]` |

分区归因（`base` 状态，`diff.*.regions`）：

| 区域 | CSS rect | DPR=1 `diffAny / >4 / maxΔ` | DPR=2 `diffAny / >4 / maxΔ` | 归因说明 |
|---|---|---|---|---|
| `panelInterior` | `[24,24,342,96]` | 15680 / 0 / 3 | 61860 / 0 / 2 | 渐变底色仅 8-bit 取整差（≤1 灰阶），落入该矩形的圆角弧像素贡献 `maxΔ=3/2` |
| `card0Interior` / `card2Interior` | `[22,156,96,136]` / `[272,156,96,136]` | 7248/0/1、7008/0/1 | 27792/0/1、28272/0/1 | 渐变内部 `>4` 像素为 **0**，解释 `diffAny` 约 18% 但全为 1 灰阶微差 |
| `card1Interior`（base 选中卡） | `[147,156,96,136]` | 7013 / **8** / **6** | 27524 / 0 / 4 | 少量 `>4` 来自选中态描边弧线与 indicator 的 SDF AA 覆盖差 |
| `pillBInterior` | `[176,324,84,22]` | 788 / **12** / **5** | 3217 / 0 / 3 | 胶囊描边弧/indicator AA 小残差 |
| **`clipContainers`（裁剪容器区）** | `[16,410,190,170]` | 13770 / **41** / **186** | 55616 / **87** / **166** | **主要尖刺来源**：占全部 `>4` 像素 41/61（67.2%，DPR1）与 **87/87（100%，DPR2）**；最大连通块 bbox 也全落在外层右上/左下圆角、内层圆角与右缘交界（物理坐标约 x=198..205,y=415..430 与 x=30..36,y=578..579 等） |
| `backgroundBelow600` | `[0,600,390,244]` | 0 / 0 / 0 | 0 / 0 / 0 | 背景色 `[15,20,32]` 与 CSS 背景逐像素完全一致 |

**像素残差根因研判（区分源码实证机制、推断与待验证项；同时对照 ADR-009 / ADR-014 已拍板口径）**：

1. **stencil 模板到底怎么画（源码核对修正报告文字简写）**：
   - 基线 `setClip`（`typora-wt-audit/src/gl/renderer.js:4498-4515`）是：开启 `STENCIL_TEST`、`colorMask(false,...)`、关 `BLEND`、清 stencil 为 0；对裁剪链第 `index` 个形状 `stencilFunc(EQUAL, index, 0xff)` + `stencilOp(KEEP, KEEP, INCR)`，调用基线 `fill(rect, ..., radii, 1)` 画模板；最后 `stencilFunc(EQUAL, shapes.length, 0xff)` 并恢复 `colorMask(true,...)` / `BLEND`。
   - 原型 `prototypes/batch/app.mjs:537-574`（`applyClipSet`）采用的是**同一套多重采样 stencil 递增机制**：同样对每个 chain shape 以 `EQUAL(i)` + `INCR` 画 1 个实例模板（`clipTemplateDraws=3`：clipSet 1 画 1 个外层 shape，clipSet 2 画外层+内层 2 个 shape，合计 3 次模板 draw），最后以 `EQUAL(chain.length)` 通过裁剪。
   - 片元着色器（`prototypes/batch/shader-source.mjs:173-180`）在 `primMode=0`（模板实例由 `packFillInstance` 构造，`app.mjs:340-344`，`covPow=1`）时执行 `a = insideRoundedFill(...)` 后 **`if (a <= 0.0) discard;`**——与基线 `renderer.js` 的 `FRAGMENT`（`insideRounded` + `if (a <= 0.0) discard`）同源。由于开启 4×MSAA（实测 `samples=4`），每个片元样本有各自插值得到的 `v_pos` 并独立决定是否 `discard`，因此 **stencil 更新是按 MSAA 样本粒度发生的，而不是「整像素中心判定 1-bit、完全不随 MSAA 样本变化」**（`BATCH-PROTOTYPE-REPORT.md` §2 中「不随 MSAA 样本覆盖变化」的文字简写按上述源码机制修正理解）。
2. **那为什么 `maxDelta` 仍高达 186 / 166？（机制级【估算/推断】解释，精确贡献比待专项实测拆解）**：
   - 看最大连通块 bbox 对应的几何位置即可对上号：
     - DPR1 Top-1 bbox `[201,418..205,430]` 落在外层裁剪框右上角圆角区（`clipOuter` 右缘 x=`16+190=206`，圆角 22），正好压住**外层 `.bar` 亮青圆角条**（`left:154, top:4, w:64, h:20` → 绝对 `x=170..234, y=414..434`，颜色 `#6fe3c4`）与**外层深蓝渐变背景**（`#1e2a46` 等）的交界。该处亮青 RGB（约 `111,227,196`）与深蓝背景 RGB（约 `30,42,70`）的单通道差高达 **140–185**。
     - DPR1 其余 Top bbox（`[132,523..138,525]`、`[30,578..36,579]`）落在内层裁剪容器 `.clip-inner`（绝对 `x=124..242, y=440..526`）边缘：内部 `.swipe`（青绿渐变 `#59e0a8→#35b8d8`，绝对 `x=150..260`，右端超出内层右缘 `242` 被裁）与 `.bottom`（紫色 `#b06ef0`，`top:54` 起绝对 `y=494..566`，下端超出内层底缘 `526` 被裁）都是高饱和亮色块，压在深蓝 `#223052` 背景上，边缘覆盖差 0.5px 就足以产生 100+ 灰阶差。
   - 在这种**前景与背景 RGB 差 150–220 的极亮/极暗交界**上，有效覆盖率的微小差别会被放大成大灰阶差：
     - **4×MSAA stencil 的覆盖量化粒度**：每个像素的 stencil 只累计到 4 个 MSAA 样本中的几个通过 `discard` 测试，通过样本数经 resolve 平均后，有效裁剪权重只能取 `0 / 0.25 / 0.5 / 0.75 / 1` 五档（粒度 **0.25**）；
     - **SDF `clamp(0.5 - d)` 与 Chrome Skia 圆角解析覆盖的曲线公式/相位差**：原型 SDF 距离场在圆角象限与 Skia 精确圆/椭圆解析覆盖模型在切线附近存在零点几像素的覆盖相位差；当覆盖差达到 0.2–0.4（如 MSAA 落在 0.25 档而 Skia 在 0.65、或 MSAA 0.75 而 Skia 0.35）时，乘以 180–220 的通道对比度，单像素最大通道差就会达到 **80–186** 量级。
   - 结论：**主体渐变底色没问题（内部 `>4` 为 0、`maxΔ≤1`），残差高度集中在「高对比子元素被外层/内层圆角 stencil 裁剪的那 1px 边界带」**——本质是 **MSAA 离散 stencil 裁剪 + SDF 覆盖公式 vs Chrome 解析圆角裁剪连续 AA** 的覆盖精度差。ADR-014 同时指出候选排查方向还包括「渐变 stop 插值与圆角 AA 覆盖公式、选中态 halo/indicator 细节、stencil 模板光栅化边缘覆盖」，所以最终定量拆解（MSAA 档位量化 vs SDF 距离公式 vs CSS 裁剪盒曲线各贡献多少像素）仍列为【未证实待验】专项排查项，不把推断当已证唯一根因。
3. **次要小残差**：裁剪区外 DPR1 仅 20 个 `>4` 像素（`maxDelta≤6`，在 `card1Interior` 8 个 / `pillBInterior` 12 个选中态描边与 indicator 处），DPR2 为 0 个（`maxDelta≤4`）；主要来自解析 SDF `clamp(0.5-d)` 覆盖曲线与 Skia AA 的小差异。
4. **对 M1 硬门的影响（严格按 ADR-014 裁决执行，绝不拿比例小洗绿）**：
   - ADR-014（已批准）第 3 条已明确拍板：当前 M21 夹具的 `maxDelta=186`（DPR1）/`166`（DPR2）与 `delta>4` 非零像素**明确判定为未达标**，禁止用「比例只有 0.0185%」「主体接近」放行；M1 渲染主路径必须同时满足 ① 对 Chrome golden 像素门（`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`、盒 ≤0.5px、DPR1/2 双测）和 ② 内部 `irVsOld` 停稳 `delta>4=0 / maxDelta≤2` 才算过门。因此下表 M1-3b / M1-3c 按此口径判**未达标 / 未在正式管线测过**。
   - **为什么不回退 FBO 段缓存**（ADR-014 第 1 条）：矢量批直绘 + 参数纹理 + 数值 `clipSetId` 仍是主路径，像素尖刺用定点修复解决，绝不退回 `runCache` FBO 段缓存。
   - **关于内部 `irVsOld` 的重要推断与测试要求**：由于 typora 旧管线 `setClip` 本身也使用同一套 MSAA stencil + `fill` `insideRounded` `discard` 公式，若 IR 渲染器按 ADR-009 对齐基线 stencil 模板几何与状态机，**内部 `irVsOld` 的裁剪差很可能远小于对 Chrome 的差**——但这是【估算/推断】，必须在同引擎旧管线两臂上实测验证（M35 阶段），不能提前当作 0 差结论。对 Chrome `vsChrome` 若 MSAA 离散裁剪在特定高对比边缘超门，ADR-009 允许的可推翻路径是：先做不改模板几何覆盖算法的调度优化，若仍无法同时满足像素门与 draw 门，再按 ADR-009 可推翻条件单变量评审片元/局部覆盖增强方案（须 DPR1/2 像素门全过并记新 ADR）。

### 4.5 报告 PNG 文件相对路径清单（相对 `audit/` 仓根，均已入库）

DPR=1（目录 `reports/m1/batch-prototype/dpr1/`）：
- `reports/m1/batch-prototype/dpr1/fixture.png`（base Chrome DOM/CSS 参照）
- `reports/m1/batch-prototype/dpr1/prototype.png`（base 原型 WebGL2 输出）
- `reports/m1/batch-prototype/dpr1/diff.png`（base pixelmatch 差异图）
- `reports/m1/batch-prototype/dpr1/fixture-updated.png`（updated 参照，`selectedCard=2, progress=0.78`）
- `reports/m1/batch-prototype/dpr1/prototype-updated.png`（updated 原型）
- `reports/m1/batch-prototype/dpr1/diff-updated.png`（updated 差异图）

DPR=2（目录 `reports/m1/batch-prototype/dpr2/`）：
- `reports/m1/batch-prototype/dpr2/fixture.png`
- `reports/m1/batch-prototype/dpr2/prototype.png`
- `reports/m1/batch-prototype/dpr2/diff.png`
- `reports/m1/batch-prototype/dpr2/fixture-updated.png`
- `reports/m1/batch-prototype/dpr2/prototype-updated.png`
- `reports/m1/batch-prototype/dpr2/diff-updated.png`

以上路径与 `batch-prototype.json` 中 `dpr["1"].diff[base/updated].files`、`dpr["2"].diff[...].files` 及 `dpr.*.screenshots` 字段逐一对应。

### 4.6 M21 未覆盖项（报告 §4 原文核对）

- 未接入 `mountIR` 与游戏源码，未跑 `cr-60s-full-flow` / `m1-cold-mount-prototype` / `m1-hud-l1-slot-burst` 轨迹；
- 未测 4 个正式 GL 场景门（对战无实时 backdrop / 2 实时 backdrop / 卡组预烘 backdrop / 卡组实时 backdrop）与滚动 `drawMs` 均值门；
- 未覆盖 `primMode=3`（虚线环/路径弧长）、四边异色拆子实例之外的复杂态、非轴对齐 transform（字段已留位写恒等矩阵未启用）、纹理/字形批 B（文字与图集）、`clip-path` 形状、离屏 pass 岛 / `backdrop-filter` / `filter`（`drop-shadow` 等）；
- `devicePixelRatio` 由 Playwright `deviceScaleFactor` 模拟，未在真机或多种 GPU/驱动、微信 WebGL1 上验证。

---

## 5. M1 / M2 正式硬门差距对照表（早期快照 `58613f0` → MS1 收口 `142a554` → `294d0bc` → 本次核对基点 `381131e`）

判定图例：**达标**（已有符合正式协议口径的实测证据通过）/ **子项/夹具达标（非整门）**（特定合成夹具或局部指标已过正式算法口径，但完整场景或正式窗未齐）/ **未达标**（已有实测明确超出硬门或窗口无效）/ **未测**（尚无符合正式口径的测试证据）。**截至本次核对基点 `381131e`（2026-12-25 09:00 +0800 核对），M0b 干净窗基线、M1 整体硬门、M2 整体硬门与 M3 整体硬门均未通过**：`294d0bc` 时的 M90/M78/M88/M85/M86 局部证据，以及其后合入的 M100 字体度量权威源、M89 条件片段 AOT、M101 GL 计数包装器自检、M102 DOM P0 harness、M105 跨平台自包含测试、M111 perf-gate outerMeta 交叉核验、M95 SoA→渲染桥、M98 统一片段管线、M107/M106 DOM 桥与解析器语义修复、M110 内核会话 key 隔离，全部属于模块、工具、离线/本地重放或合成夹具层的证据——它们都**不能**顶替下表标为「未达标/未测」的正式硬门（详见 §14.34 最新总对照表；§14.19 保留 `294d0bc` 历史对照快照）。MS1 汇总快照见 `reports/ms1/MS1-AUDIT-REPORT.md`（`142a554` 时点）。

### 5.1 M1 显式 `mountIR` API 原型硬门（口径以 `00` §4、`06` §2.3 / §8 为准）

| # | M1 硬门条目 | 目标门值 | 当前已有证据与实测状态 | 结论 |
|---|---|---|---|---|
| M1-1 | 冷挂载峰值 `frameMs` | **≤ 20 ms（保守 `max(frameMs, syncMs)`）**（`windowValid=true` 干净窗正式计时，本机 Windows Chrome 159 + AMD D3D11；计时自 `mountIR` 调用开始，引擎级 boot 预热单列 `bootPrewarmMs` 披露、不计入门值，禁止模板/组件级预热，见 `06` §2.4；同时披露 `row.t` 与 `wallToSettled`） | M35 `mountIR` 原型已合入并在腾讯云非独占参考窗实测：`chromeLockHeld=false`、`exclusiveWindowValid=false`；DPR1 `mountIR()` 同步 `syncMs` 4 次 `[17.4, 21.8, 23.7, 24.1]`（中位 **23.7ms**，波动跨 20ms），DPR2 `[16, 16.2, 18.3, 19.8]`（中位 **18.3ms**）；rAF 内峰值 `frameMs` 0.2/0.2ms（headless SwiftShader rAF 间隔 150–550ms，`row.t` 283.3/1719.3ms、`wallToSettled` 761.8/1719.6ms，非正式计时口径）。M34 基线侧两次正式窗均 `windowValid=false`。**M243（PR #41 merge `b7e5d67`）** own-rust 远程参考窗（`windowValid=false`、`exclusiveWindow=false`）实测 `kernelModeLive=own-rust`、`mountTreeCalls=1`/`auditStepCalls=1`/`kernelBoxCount=241`，cold mount `syncMs` 首轮 67.2/77.0ms、R4 `coldSyncMs` 89.1/67.6ms（4 次复跑 65.2–80.1 / 65–74.2ms），保守 `coldMount.frameMs.max=89.1ms`（raw render-only 0.5ms）——仍远高于 ≤20ms 且非正式窗（§14.40）。**M250（§14.41）** 远程参考窗复测 `coldSyncMs` DPR1 **57.8** / DPR2 **62.7**ms（保守 `coldMount.frameMs.max=62.7ms`），仍约 2.9–3.14× 门值且 `windowValid=false`。**2026-12-25 用户拍板（§14.42 / `06` §2.4）**：允许引擎级 boot 预热单列 `bootPrewarmMs` 披露（不计入 ≤20ms 门、禁止模板/组件级预热），计时自 `mountIR` 开始、门继续保守 `max(frameMs, syncMs)`；正式 golden/浏览器环境固定本机 Windows Chrome 159 + AMD D3D11，远程 Linux Chromium 140 SwiftShader 仅参考；拍板不放宽门、不改变本行「未达标」结论 | **未达标 / 未获正式窗达标确认** |
| M1-2a | 定宽数值 HUD L1 `kernel_step` 次数 | **= 0**（在完整挂载了布局内核的 IR 管线里测） | M35 旧原型不加载内核；M73 场景 B 在纯 Node MS1 管线（GL mock、`l2Mode=real-lk2` 外部 LK2）600 次 L1 `kernel_step`/`sendDelta` 增量 0。**新增（`294d0bc`）**：M78 `mountIR` 自有内核桥在**纯 Node** 自检（`run-own-kernel-check.mjs`）中接入了真实 `audit_layout_kernel.wasm`：600 次定宽 L1 `wasmAuditStepDelta=0` 且 `jsUpdateDeltaDelta=0`（负对照关闭 L1 或去掉宽度约束后 `wasmAuditStepDelta=1`）；M90 白名单 4 场景 600 次 L1 的 `kernelSteps=0` 由 `L1TextSlotPacker` 返回且报告注明该 pack 路径本就不调用布局内核 wasm。以上均为纯 Node 或 pack 局部计数；**M243（merge `b7e5d67`）** 腾讯云非独占参考窗 `?kernelMode=own-rust` 600-burst：`kernel_step` wrapper 增量 0（自有内核导出 `audit_step`，wrapper 有牙性由合成 wasm teeth delta=1 自证）、own-kernel 控制器 600-burst 增量 0、`measureText` 0、每 DPR tier l1=1200（§14.40），仍非正式窗 | **纯 Node 接内核局部为 0（有负对照有牙）；浏览器正式 `windowValid=true` 完整管线未验** |
| M1-2b | 定宽数值 HUD L1 canvas `measureText` 次数 | **= 0** | M35 HUD burst（DPR1/2）与真实 AIR1 挂载+槽更新 `measureText` 增量均实测 **0**（包装 prototype `measureText` 实测，自检 +1 有牙通过）；M58 文字批原型 L1 更新 `measureText` 亦为 0（非独占参考窗）；均非 `windowValid=true` 正式 M1 管线验收；**M243 own-rust 参考窗** 600-burst `measureText=0`（§14.40） | **子项参考证据通过，正式窗整门未验** |
| M1-2c | 定宽数值 HUD L1 单槽 JS 耗时 | **≤ 0.05 ms**（无插桩污染，按 `06` §7 批处理摊薄 + 逐槽校准口径） | M35 原型快路径 K=100 批摊销 mean **0.00100ms（DPR1）/ 0.00143ms（DPR2）**，K=1000 校准 mean 0.00088/0.00106ms（`performance.now` 钳制约 0.1ms，`crossOriginIsolated=false`），对照通用 `src/runtime` 包装路径 K=100 mean 0.0516/0.0477ms；M58 文字批原型 K 批摊销 mean **0.00660/0.00646ms**（参考窗 `passBothMean=true`）；而 M21 旧整场景批更新含插桩均摊仍为 **0.1060/0.1150ms**。全部为**非独占窗原型参考值**，非正式 M1 门读数；**M243 own-rust 参考窗** 600-burst K=100 中位 0.029（DPR1）/ 0.033ms（DPR2）、max 0.035/0.053ms（DPR2 max 略超 0.05ms，§14.40），仍非正式门 | **非独占原型参考值低于 0.05ms，正式 `windowValid=true` 无插桩门未验** |
| M1-3a | 对 Chrome 几何盒容差（DPR1 与 DPR2） | **≤ 0.5 px**（CSS px），`onlyReference=0`、`onlyAdapted=0`，`rectDiffCount=0` | M47 `irAlignedTemplate`（与 `irOriginal`）在 DPR1/2 对同页 Chrome `getBoundingClientRect()` 32/32 盒 `maxBoxDelta=0`（`onlyReference=0/onlyAdapted=0`），但为无文本合成矢量夹具；M35 盒核对是对测试自维护输入字典的 JS 逻辑盒 `rect + translation` 自洽核对（`maxAbsDiffPx=0`），报告明确声明不等于 Chrome DOM 盒或 shader 光栅顶点对拍；M58 文本批原型参考窗盒误差 max 0 | **矢量夹具子项达 0（非 `mountIR` 全场景正式门）** |
| M1-3b | 对 Chrome `vsChrome` 像素门（DPR1 与 DPR2） | `paintMax=0.005`、`blobMax=16`、`inkMassMax=0.15`、`inkMax=0.5`（不放宽），`golden` 只来自原版 Chrome | **M47 `irAlignedTemplate`** 无文本夹具 `paint=0/blob=0/maxBoxDelta=0`（`ink`/`inkMass` = `notApplicable`）。**新增 M90（merge `fe09096`）**：在腾讯云 Linux Chromium `140.0.7339.16` 固定像素参考环境（`environmentLabel` 明写「非 M1 全链路组装正式达标窗」）下，**4 个白名单纯 L1 场景**（`hud-large-digits`、`mixed-cn-en-label`、`continuous-multichar`、`timer-l1-step`）× 3 种对比（L1 更新后 vs Chrome 更新后、冷挂载 initial vs Chrome initial、冷挂载 target vs Chrome 更新后）× DPR1/2 共 **24/24 `vsChrome` 全 PASS**（显式 `text: true`、`mode: 'golden'`、非空 `textRects` 与行带，复用 M57 `evaluateGolden`）：全部 24 项 `paint=0`、`blob=0`、`maxBoxDeltaPx=0`；全 24 项最大 `ink = 0.384491030153969`（≤0.5）、最大 `inkMass = 0.025069448862312216`（≤0.15）；内部自洽 `irVsOld`（L1 更新 target vs 冷挂载 L1 target）8/8 `deltaGt4Pixels=0/maxDelta=0/diffAnyPixels=0`。详见 §14.12 | **无文本夹具与 M90 特定白名单 4 场景文字四件套均 PASS；官方游戏 golden/全场景 `mountIR` 含文字像素正式门未过** |
| M1-3c | 内部两臂 `irVsOld` 停稳像素门 | **`delta>4 = 0` 且 `maxDelta ≤ 2`**（同时报 `diffPixels`） | **M47 `irAlignedTemplate`（base 与 updated，DPR1/2）实测 `delta>4=0`、`maxDelta=0`、`diffPixels=0` 全 PASS**（对真实基线 `renderer.js` `oldPipeline` 臂同引擎对拍）；对照未对齐臂 `irOriginal` 在 DPR2 `irVsOld` FAIL（base `delta>4=24331`/`maxDelta=215`/`diffPixels=29685`，updated `24119`/`215`/`29453`），根因已定位为 `irOriginal` 把 SDF 乘了 `u_scale`（设备像素）而基线用 CSS px | **`irAlignedTemplate` 夹具全过；完整 `mountIR` 管线 `irVsOld` 未测** |
| M1-3d | DPR=1 与 DPR=2 双测与 DPR 策略 | 两 DPR 都测，默认 `maxRenderScale=2 / maxPixels=2200000` 不降，回读 backing store | M47 与 M35 均做 DPR1（390×844）/DPR2（780×1688 = 1,318,080px < 220 万）双测并回读 backing 与 DPR 验证一致（renderScale `min(2,max(1,dpr))` 未压 DPR）；正式 `mountIR` 整页全场景 DPR 策略仍随 M1-c 整体验收 | **子项 backing 自检达标，整页正式门未验** |
| M1-4a | 真实 GL 计数：对战无实时 backdrop | UI `glDrawCallsUi` **≤ 40**（剔除 Three，用 `uiPassDepth` 归属包装器） | M21/M47 合成夹具 draw=6；M35 冻结集稳态 draw=3（非独占参考窗）。**M101（merge `56ac02c`）** 已交付 `tools/gl-gate/` 零 `Proxy` 计数包装器与裁决器：远端 Chromium 自检中 Three 外部 7 次 draw 正确归入 `otherDrawCalls=7`、IR `glDrawCallsUi=6`（batch 3 + text 2 + backdrop 1），包装 OFF/ON 停稳像素 `delta>4=0/maxDelta=0`；入库 `reports/gl-gate/gl-gate-verify.json` 的 **`formalM1GlGateRunOnRealGames=false`**、`windowValid=false`、`formalWindow=false`（§14.23）。**它证明计数包装器与裁决器自检通过，不是真游戏对战场景 GL 门通过** | **未测（工具自检 PASS；真游戏正式窗未跑）** |
| M1-4b | 真实 GL 计数：保留 2 个实时 backdrop | UI `glDrawCallsUi` **≤ 120** | 原型与 M47 均未实现/测量含实时 backdrop pass 岛的正式场景计数 | **未测** |
| M1-4c | 真实 GL 计数：卡组滚动预烘 backdrop / 实时 backdrop | 预烘 **≤ 45** / 实时 **≤ 100** | M35 滚动段 `draw=2` 是无 backdrop 纯清屏底色场景；未测预烘/实时 backdrop 两档 GL 计数 | **未测** |
| M1-5 | 卡组滚动 CPU `drawMs` 均值 | 实时 backdrop **≤ 2.2 ms** / 预烘 **≤ 1.0 ms**（同报 `gpuMs` 与帧间隔 p95） | M35 滚动 30 帧 `drawMs` mean **0.443ms（DPR1）/ 0.793ms（DPR2）**、p95 0.9/2.7ms、max 0.9/3.1ms——**明确为无 backdrop 纯清屏底色场景**，报告原文注明不能代替含背景 backdrop 两档门；未测 timer query `gpuMs` 的正式窗口径 | **无 backdrop 参考值在数值线下，正式两档门未测** |
| M1-附 | M1 靶子组件公开交互用例通过率 | **100%**（`06` §2.1 DOM 行为行） | M0b 只跑了**原版** Chrome 上的 DOM 采样（clash 18/18、boxhead 15/15）；M33 跑的是 typora 基线与 Chrome 差异对照。**M102（merge `f31c758`）** 建立了以腾讯云原生 Chromium 140 为 Oracle 的 146 例 DOM 桥 P0 差分 harness：入库基线 `pure-js` 117/146、`dom-adapter` 121/146（§14.24）。M106（`44c2660`）与 M107（`a81c958`）合入后在 `381131e` 的**本地纯 Node 重放** `pure-js` 达 **133/146**（基线 117 零退化；`d12be51` 后再升至 134/146，§14.35）。**M240（merge `af00cfc`，PR #35）** 新增纯 Node `test/m1-interactions/` mountIR 公开交互套件（`MountDrawPlan` + `ScrollCoordinator` + `createPointerRouter`，28 例六类 scroll/slot-click/toggle-visibility/style-state-patch/focus-keyboard/pointer-routing，另有负控 28/28；`test/m1-interactions` 6/6；§14.39）。该套件为**组件级纯 Node**证据（焦点/键盘为宿主控制器，mountIR 本体无焦点模型），不是浏览器正式窗 | **组件级纯 Node 套件 28/28（M240）；浏览器正式窗 M1 靶子交互与 DOM 桥 P0 100% 双跑仍未验** |

### 5.2 M2 真游戏 opt-in 硬门与前置门状态（`00` §4、`06` §8）

| 阶段 / 条目 | 硬门目标 | 当前状态 | 结论 |
|---|---|---|---|
| M0a 静态组件模板可行性 | 4 款 Top-50 `templateSourceId` 最保守覆盖率 `≥60%` 继续，`<50%` 收缩，`50–60%` 灰区 | 静态机械门 4/4 + 合并池 **100%**（`continue-component-ir`），但组数均 ≤50 饱和；非饱和最保守合并池 Top-10 **58.82%**、Top-20 **76.47%**；M0b 原版采样显示可解析元素节点 componentMatched 节点权重 clash **98.74%**、boxhead **100%** | **静态门通过（有饱和警示），组件 IR 路线继续获得运行时形态证据支持** |
| M0b 锁定基线干净窗账本与 harness 奠基（`06` §8） | `c8b2f04` 含 `#254` 后 `windowValid=true` 重测四块切屏与滚动、新鲜 bundle sha256、负例有牙 100% 拒绝、GL 包装无损自检、`kernel_step`/`measureText` 计数精确核对、批处理计时标定、冻结 M1 组件集 | **M19 原版 DOM 采样已完成**（非计时窗）；**M23 harness 6 模块与 M34 `bench-baseline` 13 文件均已合入主干**；M34 报告已产出但**两次正式窗均 `windowValid=false`**（postWindow 探针漂移 >25%，Attempt-1 另有 load 74.64% >60%，详见 §9）；M57 `golden-compare` 在官方口径像素/盒比较器与负例有牙上提供了 **15/15 负例拒绝**与 164/164 回放一致的独立证据（非 `perf-cases` harness 全轨迹验收）；`windowValid=true` 四块账本、完整 harness 正式窗验收仍未完成 | **未完成（代码与工具已合入，正式 `windowValid=true` 基线窗未达成）** |
| M2-1a ： 目标冷卡组峰值 `frameMs`  | `windowValid=true` 下 **≤20–25 ms**（承诺下沿 20ms，20–25ms 记「上沿达标」交 Chief 记录；对照历史 `eb90fb9` 97.5ms）  | 仍未接入真游戏 IR 臂，无浏览器 `windowValid=true` 冷卡组读数。M88（merge `294d0bc`）虽在配置中支持 `maxFrameMs` 预算参数并在纯 Node 单测验证参数校验/熔断逻辑，但**纯 Node 模拟耗时不是浏览器帧时序**（§14.18） | **未测**  |
| M2-1b ： 冷卡组点击→完整上屏总墙钟 `wallToSettled`  | `windowValid=true` 下 **≤40–50 ms**（承诺下沿 40ms；对照 `row.t` 115.7ms，须与峰值同报）  | 同上，无真游戏浏览器 `windowValid=true` IR 臂 `wallToSettled` 读数（M35 非独占参考窗 761.8/1719.6ms 是原型历史参考，不是 M2 冷卡组） | **未测**  |
| M2-2 ： 与原版 Chrome 同游戏源码 P0 行为对拍  | **100% 通过**（事件序列/`target`/`defaultPrevented`、表单默认行为、滚动 `scrollTop`、DOM 文本/属性/子节点计数等）  | 未跑 IR 桥对拍；基线侧 M33 8 组差异证据已就绪（见 §6）。**新增 M88（merge `294d0bc`）**：`src/opt-in/trace.mjs` 实现 `createP0Recorder`/`normalizeP0Events`/`compareP0Traces`/`snapshotP0Tree`/`runDualSimulation`，在**纯 Node 虚拟 DOM 测试夹具**（`test/opt-in/helpers/virtual-dom.mjs` 与 `reconcile-committer.mjs`）上做了 1500 步（seed `1592594996`）及 7 种子 × 1200 步双模拟 `passRate=1`（45/45 测试），负对照能检出错误槽值/坏 reconcile/丢 native fallback；但 `runDualSimulation` 只是比较调用方传入 `runReference`/`runCandidate` 回调的事件轨迹与快照，**不是真游戏页在 Chrome 与 audit 引擎中的同源码双跑**（§14.18）。**后续（`381131e` 核对补充）**：**M102** 提供以腾讯云原生 Chromium 140 为 Oracle 的组件级 146 例对拍 harness（入库基线 `pure-js` **117/146（80.14%）**、`dom-adapter` **121/146（82.88%）**）；**M106（`44c2660`）/M107（`a81c958`）** 合入后在 `381131e` 上 `pure-js` 本地纯 Node 重放达 **133/146（91.10%）**、原 117 例零退化（§14.24/§14.32），剩余 13 例含刻意性能取舍（同值不投递 MO、保留 Text 身份）与类模型/工具模拟层差异；`dom-adapter` 臂合入后 Chrome 重跑尚未入库。**所有上述均非「真游戏页面在 Chrome 与 audit 引擎同源码双跑 P0 100%」** | **未达标 / 未测（组件级本地重放子项 133/146；纯 Node 模拟器已备；真游戏 Chrome 双跑 P0 100% 未做）** |
| M2-3 ： 9 款游戏安全巡检 `pageerror`  | **9 款全部 `pageerror=0`**（且非 favicon 404=0、未捕获 rejection=0）  | M0b 只在原版 Chrome 跑了 clash 与 boxhead（`pageerror=0`，boxhead 有 2 条 favicon 404）。**新增 M86（merge `2d30d3b`）**：交付 `tools/safety-audit/` 9 款巡检工具（`GAME_IDS` 覆盖 `boxhead`/`metro-dash`/`fruit-ninja`/`brick-breaker`/`crossy-road`/`clash-royale`/`flippy-knife`/`sheep-sheep`/`random-dice`；每款 `game.pass` 要求 `pageErrors===0 && crashes===0 && 无白屏 && 轨迹全部完成`；`consoleErrors` 含 favicon 404 单独统计），离线单测 **45/45 pass**；但**本任务未运行其浏览器巡检，仓库 `reports/` 下无已提交的 9 款巡检 JSON/MD**（默认输出到 gitignored `out/safety-audit/`），且 IR 接入臂巡检未做（§14.10）  | **工具与离线测试已备；9 款正式浏览器巡检报告与 IR 臂 `pageerror=0` 未验**  |
| M2-4 ： L3 回退熔断  | 同组件滑动 1s 内 L3 回退 **>5 次（第 6 次起）** 钉在 L3 至离屏，离屏后清除  | **M20 `TierController` 与 M55 `fallback-policy` 已合入**。**新增 M88（merge `294d0bc`）**：`src/opt-in/manager.mjs` 实现 opt-in 级 L1→L2→L3 路由与 1s 窗口熔断（`L3_WINDOW_MS`、`L3_PIN_THRESHOLD`），纯 Node 测试断言第 6 次失败钉住、随后 20 次写入 0 次 IR 调用且 DOM 与纯 native 完全一致、离屏解钉（`test/opt-in` **45/45**）；**但未在 M2 真游戏浏览器负例组件上验证**（§14.18）  | **纯 Node 逻辑验证通过（45/45）；M2 真浏览器硬门未测**  |
| M2-5：回退探测复杂度 | **O(变更槽数)**，变更槽集合为空时探测循环体执行 0 次，严禁每帧拼全树签名 | M20/M28/M54 已合入；**新增 M94（merge `0009cae`）** `DirtyTracker` 增量合并缓存（`test/runtime-dirty-perf` **7/7**，断言 3200 次写 `mergeWorkTotal < 102400` 线性上界）与 **M88** `src/opt-in` 纯 Node 测试 `O(|Δ|) dirty slot probing tracks only changed slot IDs, never scans full tree` 通过；真浏览器 IR 整链路审计与正式窗实测未做（§14.11/§14.18） | **纯 Node 结构与工作计数验证通过；真浏览器整链路未验**（规范冻结） |
| M3（远景参照） | 9 款推广 + wx 包体 fail 级（主包 ≤4MB、主包+分包 ≤30MB、独立分包 ≤4MB）+ 四层微信证据 | **新增 M85（merge `0ddb4f5`）**：`tools/wx-package-gate/` 实现 fail 级包体检查器与纯 Node zip 读取器（主包 ≤4 MiB=4,194,304 B、总包 ≤30 MiB=31,457,280 B、独立分包 ≤4 MiB，普通分包默认按 audit 加严预算 >4 MiB 判 fail；`test/wx-package-gate` **39/39 pass**，含对 5 个真实 `games/<id>/site` 目录只读字节核对，其中 `switch-lab` 5,385,453 B 正确判 fail）。其余 9 款 wx 推广、真 wx 分包构建链路与微信四层证据仍未做（§14.5） | **包体检查工具已备（纯 Node）；9 款 wx 接入与四层微信证据未开始** |

---

## 6. M33 · typora 基线 8 组差异动态实测账本【报告实测 + 代码实证】（M29/M33 已合入主干）

- **来源文件（均已合入 `58613f0`）**：`reports/divergences/results.json`（541,909 B 全量逐条明细，`schemaVersion: 1`，`mission: "M33-audit-8-divergences-live-linux"`，`generatedAt: "2026-12-24T11:57:38.259Z"`）、`reports/divergences/DIVERGENCES-LIVE-REPORT.md`、`reports/divergences/shim-inject-crosscheck.json`、各组 `chrome-native`/`typora` 对比截图与 `group-02`/`group-07` 外部探针截图；离线夹具在 `cases/baseline-divergences/`（8 组 HTML，逐字节取自 M29 提交 `70ef627`，case SHA-256 记录在 `meta.caseSha256`）。
- **合入与生成方式**：M29 离线夹具 merge `8f45a71`，M33 实测 merge `ef17e62`（评审修复把内部布局计数与可同口径探针严格分离）。复现命令与参数见 `DIVERGENCES-LIVE-REPORT.md` §3（在腾讯云 `audit-tencent` 远端运行，runner 为 `tools/repro/run-divergence-cases.mjs` 与 `tools/repro/run-live/`；**只读打包**锁定基线源码到临时目录构建，不改任何 typora 工作树）。
- **环境与引擎口径【报告实测】**：Linux 6.8.0-138-generic x64，Node `v22.14.0`，Chromium `140.0.7339.16`（SwiftShader Vulkan 软件 GL，`--no-sandbox --enable-unsafe-swiftshader`）；视口 **800×700，DPR=1**，单 Chromium 实例顺序运行。typora 基线 `commit = c8b2f0486828f30492b4a9345bcd1f486a4a868e`，wasm sha256 = `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。
- **双臂方法（`build-page`）**：A 臂 Chrome 原生直接加载原 `index.html`（零 typora 脚本）；B 臂 typora 完整引擎（在临时 src 副本把内联 `<script>` 机械提取为 `case.js` 外链以满足 `build-game.mjs` 要求，用 esbuild 新鲜打包 `startTypora` boot + compat bundle + 基线 `layout_kernel.wasm` + WebGL2 引导页执行同一 `case.js`）。
- **判定铁律【代码实证（报告 §0 规则）】**：`divergenceConfirmed = chromeNative.pass && !typora.pass`；若 Chrome 原生也未过，标 `fixtureInvalidOrBothDiff`，绝不算 typora bug。外部独立探针只用两侧同一测量口径且真实测得 `actual` 的条目判 `confirmed`；typora 内部引擎计数（如 `app.stats.layouts`，Chrome 无对应 `__typora` 指标）一律归入 `diagnosticsOnly`（`diagnosticOnly: true`，无 `pass` 断言、不计入 `confirmed`）。

### 6.1 总量指标（`results.json` `summary` 逐字段直读）【报告实测】

| 字段 | 实测值 | 口径解释 |
|---|---:|---|
| `totalCases` | **8** | A1～A8 八组 |
| `confirmedCases` / `pageConfirmedCases` | **6 / 6** | 页内 checks 口径判 `confirmed` 的组数（A1、A3、A4、A5、A6、A7） |
| `notReproducedCases` / `pageNotReproducedCases` | **2 / 2** | 页内 checks 口径判 `not-reproduced` 的组数（**A2、A8**——页内 checks 按设计只测计算样式字符串或 DOM 输出正确性，两侧页内均过，但外部探针确认缺陷） |
| `partialConfirmedCases` / `fixtureInvalidCases` / `inconclusiveCases` | **0 / 0 / 0** | 无部分确认、无夹具失效、无悬置组 |
| `totalChecks` / `totalConfirmedChecks` | **93 / 52** | 页内 checks 总条数 93，其中 `confirmedDivergence` **52** 条 |
| `totalFixtureInvalidChecks` | **0** | Chrome 原生页内通过 **93/93（100%）**，无一条夹具假失败（M29 `70ef627` 修复后 `bothDiff` 也为 0） |
| `independentTotalChecks` / `independentChromePassed` / `independentConfirmedChecks` | **33 / 33 / 31** | 外部同口径独立探针共 33 条，Chrome 通过 33 条，typora 失败（confirmed）**31** 条，其余 **2 条**为两侧一致通过（A6 1 条 + A8 1 条，见 6.2 分布） |
| `independentDiagnosticsOnlyItems` | **2** | 引擎内部诊断项（A3/A7 `app.stats.layouts` 布局计数对比）单列展示，**不计入**上面 33 条的 pass/confirmed 分母 |
| `overallConfirmedCases` | **8** | 结合页内 checks 与外部独立像素/指标探针后，**8 组缺陷全部获得动态实测证据** |

### 6.2 逐组分布（组级表直接读取 `results.json` `cases[]` 与报告 §1）

| 组 | 目录 | Chrome 原生页内 | typora 页内通过 | 页内 confirmed（组内分布合计核对） | 外部同口径探针（confirmed / 总条数） | 页内 verdict / 组级结论 | 关键实测铁证摘要 |
|---|---|---:|---:|---:|---:|---|---|
| A1 | `01-dataset-delete-property` | 17/17 | 5/17 | **12** | **5/5** | `confirmed` / 确认存在缺陷 | `dataset` Proxy 缺 `deleteProperty`：`delete el.dataset.*` 后 `getAttribute`、`in`、CSS 选择器、`Object.keys` 全残留，70ms 延迟删除 `data-dragged` 仍残留；缺失键 `getOwnPropertyDescriptor` 也错误返回 descriptor |
| A2 | `02-filter-drop-shadow` | 4/4 | 4/4 | **0** | **2/2** | `not-reproduced`（页内）/ **外部证据确认缺陷** | 页内只测 CSSOM `filter` 字符串与宿主 2D `ctx.filter`（均 pass）；外部纯白底截图 ROI `drop-shadow` 暗像素 Chrome=528 vs typora=0（页内 `shadowRoi` Chrome=300 vs typora=0，meanRgb 纯 255），GL `parseCssFilterChain` 把 `drop-shadow`/`blur` 推入 `unsupported` 跳过 |
| A3 | `03-attribute-value-dedup` | 13/13 | 7/13 | **6** | **6/6** | `confirmed` / 确认存在缺陷 | `setAttribute` 不转字符串/不小写属性名/不同步 `style`、`img.src` 不解析绝对 URL（6 条页内 confirmed）；同值 `img.src` 重赋重置 `complete` 在外部同口径探针确认。另 1 条 `app.stats.layouts` 计入 `diagnosticsOnly`（`sameValueAriaLayoutDelta` 对照见报告 §A3） |
| A4 | `04-events-w3c-semantics` | 17/17 | 4/17 | **13** | **9/9** | `confirmed` / 确认存在缺陷 | capture 阶段丢失、`stopPropagation` 与 `stopImmediatePropagation` 混同、window `once` 无效、`inert` 不阻点击/聚焦、RO 不重报/内容宽错、MO/`baseURI` strict 抛错；外部 CDP 触摸 `pointerType=mouse`/`pointerId=1`、右键 `contextmenu=0` |
| A5 | `05-innerhtml-parser` | 18/18 | 3/18 | **15** | **7/7** | `confirmed` / 确认存在缺陷 | `innerHTML` getter 退化成 `textContent`、HTML 实体不解码、内联 `style` 按分号错误切断、`innerHTML` 创建的 `<canvas>` 无 `getContext`、`parentNode` 父链缺失 |
| A6 | `06-font-cache-generation` | 13/13 | 8/13 | **5** | **1/2**（1 条两侧一致通过） | `confirmed` / 确认存在缺陷 | `word-spacing` 改变折行高度不变（`styleFor` 84 键漏 `wordSpacing`）、`document.fonts` 假壳缺 `has`/`onloadingdone`；外部探针证实 sidecar 图集换字体后 `widthCache` 仍返回旧宽且 reset 不清 |
| A7 | `07-shadow-margin-metrics` | 6/6 | 5/6 | **1** | **1/1** | `confirmed` / 确认存在缺陷 | 页内 computed `boxShadow` 字符串差 1 条；外部铁证：段 `region` 被 boxShadow 正则抓 `255` 撑满视口 `[0,0,800,700]`、`reuse` 未传，隔离 live opacity 组像素 `[124,44,65]` vs Chrome `[121,38,57]` 精确命中 `srcA²` 预乘平方预测。另 1 条内部布局计数在 `diagnosticsOnly` |
| A8 | `08-template-cache-wiring` | 5/5 | 5/5 | **0** | **0/1**（1 条两侧一致通过，外部内部指标探针确认 `templateEntries=0`） | `not-reproduced`（页内 DOM 输出）/ **外部证据确认缺陷** | DOM 输出正确性两侧全过（死接线不影响输出正确性，符合设计）；外部探针实测 `__typoraLayoutTrace` 11 个 1-upsert 帧 `templateEntries=0`，插桩 15 次候选进模板门 15 次、快路径命中 0 次（`TemplateCache` 控制器死接线 + 死探测排在字段比对前） |
| **合计** | 8 组 | **93/93** | — | **12+0+6+13+15+5+1+0 = 52** | **5+2+6+9+7+1+1+0 = 31**（分母 5+2+6+9+7+2+1+1 = 33） | 6 组页内 confirmed + 2 组外部确认 | 外加 `diagnosticsOnly` **2 条**（A3、A7 内部布局计数） |

### 6.3 `shim-inject` 交叉验证与适用边界

- **交叉验证结果【报告实测】**：用 `--typora-method shim-inject`（仅 compat `boot` + DOM shim 注入执行 `case.js`，**不挂 Rust 布局与 WebGL2 绘制后端**）交叉跑同一批夹具（`shim-inject-crosscheck.json`），结果与主 `build-page` 对比：A1（12）、A2（0）、A3（6）、A4（13）、A5（15）、A6（5）、A8（0）七组页内分歧集合**完全一致**；仅 **A7** shim-inject 为 confirmed 3 条而 build-page 为 1 条——多出的 2 条是 `header-box-size-354x168-unaffected-by-box-shadow` 与 `rgba-255-channel-shadow-keeps-box-size`，原因是 shim-inject 无布局后端盒宽高为 0（`actual={width:0,height:0}`），属测量臂本身无布局的几何产物，**不是新的 shim 分歧**。
- **适用边界（必读）**：
  1. 这些证据的结论是「**typora `c8b2f04` 相对 Chrome 原生规范行为存在偏离**」，不是「audit 新引擎已通过行为对拍」。audit 做 DOM 桥（`src/dom-bridge`）时**以 Chrome 原生行为为 Oracle**（ADR-011），显式规避上表根因，绝不能为「和 typora 一致」去复刻这些 shim bug。
  2. 环境是 Linux Chromium 140 + SwiftShader（非本机 Windows Chrome 159 硬件 GPU）。像素/阴影类读数（A2/A7）反映该固定环境下真实渲染差异；在 Windows Chrome 上字体 hinting 与 GPU 驱动不同，具体像素值会有环境差，但 `dataset`/`setAttribute`/`innerHTML`/事件/W3C 语义的 DOM 逻辑差异已由页内跨环境逻辑和 `shim-inject` 交叉验证支撑。
  3. 上游 typora 修复流程不变：若要向 typora 上游提修复 PR，仍须先在 typora 仓 `conformance/pending/` 写有牙用例并向 Chief 申请 `next` 编号（基线 `208` 例 / `next=221`）；audit worker **不在 `typora-wt-audit` 内改任何文件**。

---

## 7. M47 · 像素门两套口径与 stencil 模板对齐实测账本【报告实测 + 代码实证】（M47 已合入主干）

- **来源文件（均已合入）**：
  - 主报告（base 状态，`selectedCard=1, progress=0.62`）：`reports/pixel-gates/pixel-gates-results.json`（380,556 B，`state: "base"`，采集 `2026-12-24T13:29:02.433Z`～`13:29:13.664Z`）与 `reports/pixel-gates/PIXEL-GATES-REPORT.md`，PNG 在 `reports/pixel-gates/dpr1/`、`dpr2/`；
  - 补充复跑（updated 状态，`selectedCard=2, progress=0.78`）：`reports/pixel-gates/updated/pixel-gates-results.json`（`2026-12-24T13:31:11.824Z`～`13:31:22.825Z`）与 `reports/pixel-gates/updated/` 下 PNG。
- **合入与代码位置**：merge `2cbc7bf`；纯指标函数 `tools/pixel-gates/metrics.mjs`，运行器 `tools/pixel-gates/run-pixel-gates.mjs` 与远端编排 `run-remote.mjs`，三臂页面 `prototypes/pixel-gates/`（`app.mjs`、`shader-source.mjs`、`scene-items.mjs` 及只读复用 `prototypes/batch` 的纯数据模块；M21 原目录零修改）。
- **环境【报告实测】**：腾讯云 `audit-tencent`（Ubuntu 24.04.4，Chromium `140.0.7339.16`，Playwright `1.55.0`），ANGLE **SwiftShader**（CPU 软件光栅化，`--enable-unsafe-swiftshader`），非物理 GPU。WebGL2 `alpha:false, antialias:true, depth:false, stencil:true, preserveDrawingBuffer:true`，实测 `gl.SAMPLES=4`、8-bit stencil；DPR1 backing `390×844`、DPR2 backing `780×1688`，`renderScale = min(2, max(1, dpr))`（DPR1=1、DPR2=2，未注入 `dprCap` 或压分辨率）；远端每次仅 1 个 Chromium 并用 `/usr/local/bin/audit-with-browser-lock` 串行互斥，`pageErrors` 与 `consoleErrors` 全空，外部请求拦截为 0。所有三臂在同一 WebGL2 context 渲染并停稳 4 帧后截图。
- **三臂定义**：
  - `oldPipeline`：真实调用基线 `createRectRenderer` 的 `clear / setClip / draw / present`（设 `__typoraDisableSetClipFastpath=true` 与 `__typoraDisableDrawStyleCache=true` 消除引用快路径不确定性，报告声明对旧臂像素结果无回退）；
  - `irOriginal`：M21 原始 `prototypes/batch` 结构与 shader 逐字节原样（数据 `ring` alpha 未量化，数据/渐变 SDF 的 `v_pos` 乘了 `u_scale=devicePixelRatio`）；
  - `irAlignedTemplate`：保持 M21 的 `InstancePool`、`orderSlots`（26/3/3）、`buildRuns`、`ParamTable`、`ClipInterner` 完全不变，只对齐三处基线语义——① 模板直接复用 `packFillInstance` 走 `PRIM_MODE.FILL` 与基线逐字相同的 `insideRoundedFill` + `if (a<=0.0) discard`（在 **CSS 逻辑像素**下算，不乘 `u_scale`）；② 数据 SDF 与渐变投影同样回到 **CSS px**（与基线 `VERTEX` `v_pos=(a_pos-0.5)*u_size` 和 `GRADIENT_FRAGMENT` 一致）；③ `PRIM_MODE.RING` 的 `v_color.a` 做基线 `parseColorAlpha` 同源量化 `floor(a*255+0.5)/255`（0.55 → `140/255 ≈ 0.54902`）。迭代记录：只改 CSS px 时剩余 `delta=1` 共 1426 像素 100% 来自 `card1.halo` 半透明环 `0.55` vs `140/255` 舍入差，补上 alpha 量化后立即归零到 `diffPixels=0`。

### 7.1 官方 `vsChrome` 门与内部 `irVsOld` 门总表【报告实测】

**两套门的计算口径（严格不混用，`06` H4 / ADR-009 / `metrics.mjs`）**：
- **官方 `vsChrome`**（对齐基线 `tools/render-golden.mjs:362-439`）：在参考图上找右邻 `(x+1,y)` / 下邻 `(x,y+1)` RGB 最大差 **>8** 的强梯度像素，把 `(x,y)` 与相邻像素两个位置在 `actual` 与 `expected` 两边都涂成 `(255,255,255,255)`（`textRects` 遮罩按 `golden.nodes` 同样处理；本夹具非文本分支 `ink`/`inkMass` 记 `notApplicable`）；然后 `pixelmatch(threshold:0.12)`（默认 `includeAA:false`）得 `paint = changed/(W*H)`（门 `≤0.005`）；`blob` 在非 `edge` 像素取 RGB 最大差 `>32` 的 **4-连通块最大像素数**（门 `≤16`）；盒 `maxBoxDelta ≤0.5px`。原始未涂白 `maxDelta` **只作参考披露，不作判据**。
- **内部 `irVsOld`**：IR 新路径与同引擎基线 `renderer.js` 旧臂停稳图直接逐像素对拍（不涂白跨引擎 AA 差），门为 **`delta>4 = 0` 且 `maxDelta ≤ 2`**，同时披露 `diffPixels`（RGB 差 >0 像素数）。

**① base 状态（`reports/pixel-gates/pixel-gates-results.json` `summary.dpr1`/`summary.dpr2` 与报告 §4.1）**：

| 臂 | DPR | 官方 `vsChrome`：`paint` / `blob` / `maxBoxDelta` / `ink` / `inkMass` | `vsChrome` 结论 | 参考性原始未涂白 `maxDelta` | 内部 `irVsOld`：`delta>4` / `maxDelta` / `diffPixels` | `irVsOld` 结论 |
|---|---:|---|---|---:|---|---|
| `irAlignedTemplate` | 1 | **0 / 0 / 0**（32/32 盒，onlyRef=0/onlyAdapted=0） / `notApplicable` / `notApplicable` | **PASS** | **215**（非边缘 maxΔ=2） | **0 / 0 / 0** | **PASS** |
| `irAlignedTemplate` | 2 | **0 / 0 / 0** / `notApplicable` / `notApplicable` | **PASS** | **215**（非边缘 maxΔ=3） | **0 / 0 / 0** | **PASS** |
| `irOriginal`（对照） | 1 | **0 / 0 / 0** / `notApplicable` / `notApplicable` | **PASS** | 215 | **0 / 1 / 1426** | **PASS**（勉强，1426 个 delta=1 像素来自未量化 halo alpha） |
| `irOriginal`（对照） | 2 | **0 / 0 / 0** / `notApplicable` / `notApplicable` | **PASS** | 207 | **24331 / 215 / 29685** | **FAIL** |
| `oldPipeline`（基线自身参照） | 1 | **0 / 0 / 0** / `notApplicable` / `notApplicable` | **PASS** | **215**（`delta>4` 像素 1063 个） | — | — |
| `oldPipeline`（基线自身参照） | 2 | **0 / 0 / 0** / `notApplicable` / `notApplicable` | **PASS** | **215**（`delta>4` 像素 24374 个） | — | — |

- base 涂白强梯度边缘像素数：DPR1 为 **20,631 / 329,160**（6.27%），DPR2 为 **42,023 / 1,316,640**（3.19%）。非边缘像素上 `irAlignedTemplate` 与 Chrome 的最大通道差仅 **2（DPR1）/ 3（DPR2）**（远小于 `blobDelta=32`），因此 `blob=0`。
- **updated 状态（`updated/pixel-gates-results.json`）【报告实测】**：`irAlignedTemplate` 在 DPR1/DPR2 下 `irVsOld` 均为 `pass=true, deltaGt4=0, maxDelta=0, diffPixels=0`，`vsChrome` 同样 `paint=0, blob=0, maxBoxDelta=0` PASS；`irOriginal` updated 对照为 DPR1 `irVsOld` `pass=true (deltaGt4=0, maxDelta=1, diffPixels=1424)`、DPR2 `pass=false (deltaGt4=24119, maxDelta=215, diffPixels=29453)`。

### 7.2 GL draw 计数不变与「maxDelta=215 固有差异」机制解释

- **draw 计数对比（每帧，base，DPR1 与 DPR2 相同）【报告实测】**：

| 臂 | `drawArrays` / `drawArraysInstanced` | **总 drawCalls** | `useProgram` / `programSwitches` | `bindFramebuffer` | `uniformCalls` | `clear` / `stencilClear` / `blitFramebuffer` | `clipTemplateDraws` / `dataDrawCalls` |
|---|---|---:|---|---:|---:|---|---|
| `oldPipeline`（基线旧管线） | 38 / 0 | **38** | **38 / 24** | **38** | **594** | 7 / 13 / 1 | 0 / 38 |
| `irOriginal` | 0 / **6** | **6** | **1 / 1** | **0** | **3** | 3 / 6 / 0 | 3 / 3 |
| `irAlignedTemplate` | 0 / **6** | **6** | **1 / 1** | **0** | **3** | 3 / 6 / 0 | 3 / 3 |

  - 对齐模板公式后 draw 结构**零回退**：数据 draw 仍为 3 次 instanced（run 26/3/3），stencil 模板 draw 仍为 3 次（仅 clipSet 切换时画），总 draw 仍为 **6**；迭代中进一步把模板复用 `packFillInstance` 消除了单独 `u_isTemplate` uniform 分支，使 `uniformCalls` 也保持与 M21 相同的 **3** 次。
  - `summary.dpr1.negativeControlsPass = true`、`summary.dpr1.wrapperSelfCheckPass = true`（负对照有牙与 GL 包装无损自检均过）。

- **为什么跨引擎 `maxDelta=215`（M21 历史 AMD GPU 上为 186/166）在 `oldPipeline` 自身对 Chrome 中也存在，且官方 `vsChrome` 判 PASS【代码实证 + 报告实测】**：
  1. **基线 `setClip` 写的是二值（1-bit 效果）stencil 裁剪**（`src/gl/renderer.js:4456-4523`）：对裁剪链第 `index` 个 shape 设 `stencilFunc(EQUAL, index, 0xff)` + `stencilOp(KEEP, KEEP, INCR)`，调 `fill(shape.rect, [1,1,1], shape.radii, 1)`，片元用 `insideRounded` 算 `a` 后 `if (a<=0.0) discard`（`:79`）。4×MSAA 下 `insideRounded` 在样本位置为 `>0` 就把该样本 stencil 加 1；最终数据片段绘制时 stencil `EQUAL shapes.length` 一旦通过，quad 在片元层面以全像素覆盖绘制不透明前景（模板写入不乘连续 alpha）。加上 `snapFrame`（`round` 吸附 rect 边界）与 `u_size` 用 CSS px 的 `fill` 规则，外轮廓边缘是**硬切边界**。
  2. **Chrome Skia 对 `overflow:hidden + border-radius` 用连续解析覆盖率 AA**：在圆角弧边外沿 1px 过渡带上，Skia 给像素 0.2～0.8 的部分覆盖，而 stencil 二值模板给出「完全裁掉（0）或完全不透明画满（1）」的跳变。
  3. **逐像素实证位置**（报告 §5.1 点 A，CSS `(31,579)`）：该像素中心距外圆角圆心 `(38,558)` 距离 `sqrt(6.5²+21.5²)=22.46px`，圆角半径 `r=22`（`d≈+0.46px`，已在边界外侧），Chrome Skia 覆盖极低给出底色 `[15,20,32]`；而 `oldPipeline` 与 `irAlignedTemplate` **给出完全相同的颜色 `[230,115,68]`**（内层橙色带 `clip.outer.band`）——两者 RGB 最大差 `230-15 = 215`！这说明该差异**不是 IR 新引入的渲染误差，而是基线 stencil 二值裁剪与 Skia 连续 AA 的跨引擎固有差**。M21 当年的 `maxDelta=186/166` 与 61/87 个 `>4` 像素也是同一机制在 Windows Chrome 159 + AMD D3D11 驱动 MSAA 采样点位置下的表现。
  4. **为什么官方门按 `paint`/`blob` 判**：上述硬切像素全部紧邻参考图圆角边界的强梯度带（相邻像素 RGB 差 >8），在 `render-golden.mjs` 官方算法里两边一起涂白排除抗锯齿边缘不确定性；涂白后非边缘像素几乎没有颜色误差（maxΔ 2～3），`pixelmatch(0.12)` `changed=0`（`paint=0`）、`blob=0`——这正是官方 `conformance` 门设计用来容忍「不同合法抗锯齿采样相位」的机制。反过来，若拿**未涂白 `maxDelta`** 卡跨引擎对比，基线 `oldPipeline` 自己都过不了自己的门（maxDelta=215）。
  5. **但内部 `irVsOld` 为什么不能借用「跨引擎 AA」当借口**：同引擎 `irVsOld` 里 IR 和旧臂用的是**同一个 `renderer.js` stencil 语义**，本应逐像素一致。`irOriginal` 在 DPR2 出现 `delta>4=24331 / maxDelta=215` 就是因为 M21 shader 把 SDF `v_pos` 乘了 `u_scale=2`（变成 2 物理像素覆盖带宽）而基线 SDF 全部在 CSS px 下算（1 CSS px 带宽），DPR=1 时 `u_scale=1` 掩盖了这个 bug；`irAlignedTemplate` 修正坐标系后 `irVsOld` 降到 **0 / 0 / 0**。这是一个「两套口径各自抓不同问题、互为补充」的典型实证。

- **适用边界（严禁夸大）**：① 本夹具是**无文本**纯矢量合成夹具，不是 208 例 `conformance` 或真游戏官方 golden，`ink`/`inkMass` 未测（加文字必须设 `TYPORA_TEXT=1` 并满足 `ink≤0.5`、`inkMass≤0.15`）；② 平台是腾讯云 SwiftShader 而非 Windows AMD 硬件 GPU（不同 MSAA 采样位置会影响未涂白 `maxDelta` 具体值，但双口径逻辑不变）；③ 未测 backdrop/filter 离屏 pass 岛、四档真游戏 GL 计数与冷挂载性能。故 **M1 像素子项在此夹具上得证，M1 整体硬门仍未达标**。

## 8. M57 · 官方口径像素/盒判定器 `golden-compare` 自检账本【代码实证 + 报告实测】（已合入主干）

- **来源文件（均已合入，merge `a7988dd`）**：`tools/golden-compare/compare-metrics.mjs`（核心纯函数，**零 `node:` 导入**、零外部包依赖、不改输入像素，注入 `pixelmatch` 使用）、`tools/golden-compare/run-golden-compare.mjs`（CLI，Windows 本机硬性拒绝启动浏览器退出码 2）、`tools/golden-compare/verify-against-official-cache.mjs`（离线回放核验）；报告与数据在 `reports/golden-selftest/`（`GOLDEN-SELFTEST-REPORT.md`、`official-cache-replay.json`、`remote-results.json`、`remote-run-status.json`，及 `remote-artifacts/` 下 PNG/盒表/CLI 报告）。
- **模块交付时测试**：M57 报告 §3.2 记录其分支 `npm test` 为 **550 pass / 0 fail / 0 skipped**（当时基线 531 + 新增 19）；后续主干又合入更多模块，全量 `npm test` 计数随合入增长，引用时须注明对应提交。

### 8.1 官方 `render-golden.mjs` / `ink-mass.mjs` 精确计算顺序【代码实证】

`compare-metrics.mjs` 的 `evaluateGolden` 严格复刻官方 `tools/render-golden.mjs`（基线 `c8b2f04`）的步骤顺序——**顺序错一点都会导致数值不同**：

1. **先在未做任何遮罩的原图上算 `ink`（`computeInkShift` / `shiftWorst`）与 `inkMass`（`computeInkMass` / `inkMassWorst`）**：
   - `ink` 剖面位移：取节点 `textRects`，对剖面权重 `255*3 - (R+G+B)` 减均值后在 `shift = -4..+4` 整数范围找最小 `profileCost`（越界补 0、不缩短窗口、除以 `want.length`），再做抛物线亚像素插值，取 `shiftWorst`；
   - `inkMass` 行带：只来自持久化黄金 `golden/<case>.json` 的 `lines`（`rect = [line.x-1, baseline - size*1.1, width+2, size*1.5]`，`size = parseFloat(fontSize)||16`），用 `ink-mass.mjs` 外扩环带最大 4-连通域众数色估计背景（环带 <8 像素回退内盒众数），内盒 RGB 三通道平均偏差 **>8** 的像素把偏差量本身累加为 `mass`；`want <= 2000` 跳过且不进行列表；`ratio = have/want`，`delta = |ratio-1|`；自身 `opacity < 1` 或 `shape.scale` 偏离 1 超 0.01 记入 `inkMassSkippedWorst`（不判失败）。**关键细节**：配对查 `scale` 用未截断 `line.text`（`fullText`），而官方 `--report` 落盘会把 `shape[].text` 截断到 24 字（`:485`）——回放时必须用 `golden.lines` 还原全文，否则 `text-decorations` 这类 >24 字行会漏配 `scale`（M57 已实证）。
2. **`mask(actual); mask(expected)`（无条件执行，不受 `config.text` / `--no-text` 控制）**：遍历 `--golden` 参数传入表的 `golden.nodes` 的 `node.textRects`，`Math.round` 后外扩 `pad=1` 涂白为 `(255,255,255,255)`。
3. **可选 `--mask <path>`**：按 `node.path === maskPath` 对该节点 `node.rect` **无 pad** 涂白（注意比较盒用 `layout` 而 `--mask` 用 `rect`）。
4. **强梯度边缘涂白**：在涂白后的 `expected` 上只比较右邻 `(x+1,y)` 和下邻 `(x,y+1)`，RGB 三通道最大差严格 **`>8`**（恰好 8 不涂）时把两个相邻像素都标 `edge` 并两边涂白。
5. **`pixelmatch` 算 `paint`**：`pixelmatch(..., { threshold: 0.12 })`（`includeAA` 默认 `false`），`paint = ratio = changed/(W*H)`（未四舍五入原值）。
6. **`blob` 最大 4-连通块**：在**非 `edge`** 像素上算 RGB 最大差严格 **`> blobDelta`**（默认 32，恰好 32 不进），做 **4-邻域**洪泛取最大连通块像素数 `largest`。
7. **PASS 判定**：`ratio <= 0.005 && largest <= 16 && (!config.text || shiftWorst <= 0.5) && (!config.text || inkMassWorst <= 0.15) && errors.length === 0`。
8. **盒容差收紧为 audit 的 `0.5px`**：`compareBoxTree` 用 **`boxTolerancePx = 0.5`**（而非基线 conformance 的 `tolerance=3`），要求 `onlyReference=0`、`onlyAdapted=0`、文本序列一致。
9. **阈值锁死防洗绿**：`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`、`boxTolerancePx=0.5` 为硬上限——向 `evaluateGolden`/`resolveThresholds` 传任何更宽松值（含 `threshold`/`blob`/`ink`/`inkMass`/`tolerancePx`/`tolerance` 别名）直接抛 **`RangeError`**；只允许传更严值。

### 8.2 官方留存产物回放与远端正负例实测【报告实测】

**A. 官方缓存离线回放（`official-cache-replay.json`，`available: true`，核对时间 `2026-12-24T13:30:30.089Z`）**：

| 指标 | 数值 | 说明 |
|---|---:|---|
| 回放样本总数 `totalCases` | **164** | 来自只读 `typora/verify-output/conformance-typora/<id>/render-cache.json` 等官方留存产物（含 `adapted.png` 与 `reference.png`） |
| `exactMetricMatchCount` | **164 / 164** | `ratio` 严格 `===` 浮点相等、`largest`/`diffPixels`/`changed` 严格相等、`inkMassWorst`（误差 <1e-12，实测全 0 差）、`inkMassSkippedWorst`、`shiftWorst` 全部一致 |
| `passVerdictMatchCount` | **164 / 164** | 官方缓存 `report.json` 为 161 PASS / 3 FAIL（3 个 FAIL 全部是 `ink-mass` 超 0.15），audit 判定重现 164/164 完全一致 |
| 非零残差覆盖（证明非只对全 0 样本凑对） | `nonZeroRatio=7`、`nonZeroLargest=13`、`nonZeroInkMass=93`、`nonZeroInkMassSkipped=7` | 如 `anonymous-inline-block` ratio≈0.00000208/largest=1、`grid-gap` ratio≈0.00000625/largest=3 均精确复现；还原未截断 `fullText` 后 `text-decorations` 行宽差 skip 也精确一致 |
| 0.5px 严盒容差对照 | `auditBox05pxDiffersFromZeroMismatchCount = 0`、`maxLegacy3pxWouldPassInOfficialCache = 0` | 这 164 例官方 golden 与 runtime 表盒差本来就 ≤0.5px，3px 旧容差未在这批样本里掩盖盒差，但 audit 坚持锁 0.5px 防未来退化 |

**B. 腾讯云远端同平台正负例自检（`remote-results.json`，`overallPass: true`，Chromium `140.0.7339.16`，Playwright `1.55.0`）**：

- **H3 同环境 golden 实证（为什么不能跨 Windows/Linux 直接比像素/盒）【报告实测】**：持久化 `typora-wt-audit/golden/*.json` 与本地 `reference.png` 是 **Windows Chrome 159.0.8154.58** 采集的；直接在 Linux Chromium 140 跑未改动的原始 case 与 Windows `reference.png` 对比，未遮罩 raw pixelmatch 差异就有 `flex-button-zfill` **0.473%**、`hud-topbar-row` **0.144%**、`ui-controls` **0.437%**，盒宽最大差达 **`flex-button-zfill` 7.97px、`hud-topbar-row` 3px、`ui-controls` 18px**（Linux 无 Windows Microsoft YaHei/mono 字体，CJK/等宽回退不同），导致正例被 `rects >0.5px` 正确判 FAIL（记录于 `remote-results.json` `cases[].positive.againstPersistedGoldenMetadata`）。因此远端自检遵守 H3：在同一台机器的同一次原生 Chromium 140 上打开未改动的原始 case（冻结 animation/transition、等 `document.fonts.ready` + 2 帧 rAF）采集 `chrome-reference.png` 与 `chrome-golden.json` 作为唯一参考源，绝不把候选图反哺 golden。参考图与正例 PNG sha256 记入 `cases[].artifacts`。
- **正例（原样全新 context 重渲染）【报告实测】**：3 个代表用例（含圆角渐变、伪元素、中英文/tabular-nums 文本）全部 PASS，CLI 子进程退出码全为 **0**：

| 用例 | `paint` | `blob` | `ink`（px） | `inkMass` | `maxBoxDeltaPx` | 可比盒数 |
|---|---:|---:|---:|---:|---:|---:|
| `flex-button-zfill` | 0 | 0 | 0.03287 | 0 | 0 | 8 |
| `hud-topbar-row` | 0 | 0 | 0.0426（报告 0.043） | 0 | 0 | 21 |
| `ui-controls` | 0 | 0 | 0.0530 | 0 | 0 | 29 |

- **负例（5 种扰动 × 3 用例 = 15 个负例）【报告实测】**：**15/15 全部 FAIL（拒绝率 100%）**，全部命中预期检查项：

| 负例类型 | 扰动方式 | 预期门 | 3 个用例实测拒绝情况 |
|---|---|---|---|
| 负例 1（视觉位移不改 layout） | `transform: translateY(1.2px)` | `ink` / `blob` | **3/3 全由 `ink` 命中**（`ink` = 0.964 / **1.054** / 0.989 >0.5；其中 `hud-topbar-row` `paint=0, blob=0`，**只靠 `ink=1.054` 抓住**；另两例 `blob` 238 / 64 同时超门） |
| 负例 2（视觉位移 4px） | `transform: translateX(4px)` | `blob` / `ink` | **3/3 全拒绝**：`blob` 72–124px + `ink` 3.99–4.01px；`hud-topbar-row` 另触发 `ink-mass` 0.166 >0.15 |
| 负例 2b（布局盒位移 4px） | `position: relative; left: 4px` | `rects`（0.5px 盒门） | **3/3 全拒绝且 `reasons` 100% 含 `rects`**：`maxBoxDeltaPx = 4.00px`（同时 `ink≈4px`） |
| 负例 3a（漏画子元素） | `display: none` 隐藏子元素 | `rects` / `text` / `ink` / `inkMass` / `blob` | **3/3 全拒绝**：盒几何归零 `maxBoxDelta` 194–260px + 断行文本序列 `text` 不一致 + `ink=4px` / `inkMass` 0.94–1.00 等 |
| 负例 3b（IR 漏节点） | DOM `removeChild` 删除子元素 | `structure` / `onlyReference` | **3/3 全拒绝且 `reasons` 100% 含 `structure`**：`onlyReference = 1` |
| CLI 端到端 | `--capture-url` + `--candidate-boxes-from-page`（`flex-button-zfill`） | 正/负判定 | `cliChecks` 正例 3 项退出码全 0、负例 3 项退出码全 1；`captureUrlChecks` 正例 `pass:true`（8 盒 maxDelta 0），`shiftChild` 4px 负例 `pass:false`（`reasons=['blob','ink','rects']`、maxBoxDelta=4），`ok` 全为 true |

### 8.3 附带重大观察：官方 `conformance-typora.mjs` 传 runtime 表导致 `ink` 恒 0【代码实证 + 报告实测】

- **观察事实**：官方 `typora/tools/conformance-typora.mjs:117` 调用 `render-golden.mjs` 时把 `--golden` 传成 **`out/runtime/<id>.json`（运行时布局表）**，而 `render-golden.mjs:250` 计算 `shiftWorst`（`ink`）与 `:339` `mask()` 遍历的正是 `--golden` 文件的 `nodes[].textRects`。M57 实测 `typora/out/runtime` 下 **167 份 JSON 中 `textRects` 非空的节点数为 0**；同时检查本机留存的 **164 份官方 `render-cache.json`**，`shiftWorst === 0` 与 `shiftTotal === 0` 的占比均为 **164/164（100%）**。
- **有牙实证（负例漏放）**：在远端 Chromium 对 `hud-topbar-row` 的 `.stat-main` 注入 `transform: translateY(1.2px)`：
  - audit 安全口径 `mode: 'golden'`（`textRects` 取自黄金表 `golden.nodes`）：**判 `FAIL`，`reasons = ['ink']`**（`paint=0`、`blob=0`，但 `ink=1.054px > 0.5`）；
  - 模拟官方 `conformance-typora` 传 runtime 表的方式 `mode: 'conformance'`：**漏放判 `PASS`，`reasons = []`**（实测该项 `paint=0, blob=0, ink=0, inkMass=0.0036`）！
- **机制原因**：① CSS `transform` 不改 `layout`（`golden.mjs` 在恒等变换窗口量 `layout`），故盒差 `maxDelta=0`；② 文字与圆角边框轮廓位移像素大多落在相邻 RGB>8 的强梯度边缘上被 `edge` 涂白，故 `paint=0, blob=0`；③ `inkMass` 行带按固定 `baseline` 框取，下移 1.2px 后笔画仍在原行带框内，故 `inkMassWorst=0.0036` 远低于 0.15；④ 唯一能抓这种「纯视觉平移」的是 `ink`（剖面位移），而 `--golden` 传无 `textRects` 的 runtime 表使 `node.textRects` 遍历为空 → `shiftWorst` 恒为 0 → **`ink` 门失效**。
- **audit 对策与边界**：`compare-metrics.mjs` 的底层纯函数给相同输入表产出与官方逐位一致的数值（164/164 已证）；但汇总入口 `evaluateGolden` 与 CLI **默认 `mode: 'golden'`**（`textRects` 取黄金表）让 `ink` 真正生效；若调用方显式指定 `mode: 'conformance'` 且表无 `textRects`，数值仍复刻官方 `ink=0` 但同时返回非空 **`warnings`**（`ink-textrects-empty: ... shiftWorst 恒为 0`）提醒门失效，绝不静默当安全结论用。该问题位于 `typora/tools/conformance-typora.mjs`（外部只读基线，不在 audit scope 内），**audit 未改动基线文件**，已留档供 Chief/用户决定是否在上游修复。**对 audit 自身的意义**：未来任何 M1/M2 报告若引用「`ink=0`」作为文字对齐证据，必须先确认传入比较器的 `textRects` 非空（来自黄金表或完整测量表），否则该 `ink=0` 可能是空集零值而非真实零位移。

---

## 9. M34 · `c8b2f04` 干净窗四块切屏基线重测账本（两次 `windowValid=false`，仅参考）【报告实测】（已合入主干）

- **来源文件（均已合入）**：`reports/baseline/c8b2f04-four-blocks.json`（167,695 B，顶层 `windowValid: false`、`statusLabel`/`windowValidLabel` 标明无效窗仅参考）、`reports/baseline/BASELINE-CLEAN-WINDOW-REPORT.md`（29,328 B；同目录 `C8B2F04-BASELINE-REPORT.md` 为同尺寸同名内容报告）、`reports/baseline/outerMeta-attempt-1.json` 与 `outerMeta-attempt-2.json`（各约 15.8 KB 原始外层元数据）。
- **合入位置**：工具 `tools/bench-baseline/`（13 个 `.mjs`）与报告已合入主干（merge **`ae6102c`**，squash 提交 `5978e5b`，评审 P2 措辞修正 `8550451`）；M23 harness `tools/harness/clean-window.mjs` 已在此前合入（merge `fe3478a`）。
- **环境【报告实测】**：本机 Windows，`390×844` DPR=1，headless Chrome **159**（`C:/Program Files/Google/Chrome/Application/chrome.exe`），WebGL `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11)` 硬件 GPU；CPU AMD Ryzen 7 5800H（16 逻辑核），电源计划「平衡」（基准 3201MHz），Node `v24.15.0`。锁定基线 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（含 `#254`），游戏 `clash-royale` commit `e75e363eb4ff01a8574707dbf6c0f57016a02f76`；seed `1592594996`（LCG 1664525/1013904223），真实 `page.mouse.click` 点击目标按钮中心。生成时间 `2026-12-24T12:05:48.411Z`。

### 9.1 两次正式窗 `windowValid` 判定明细【报告实测】

| 字段 | Attempt-1（`formal-attempt-1`） | Attempt-2（`formal-attempt-2`） | `docs/06` §4.3 要求 / 结论 |
|---|---|---|---|
| 顶层 **`windowValid`** | **`false`** | **`false`** | 必须 `true`；**两次均无效** |
| `windowValidFailedChecks` | `probesPass`、`postWindowProbeWithin25Pct`、`postDriftWithinThreshold`、`allLoadsOk` | `probesPass`、`postWindowProbeWithin25Pct`、`postDriftWithinThreshold` | 必须为空数组 `[]` |
| 排空与锁纪律字段 | `drainTimedOut=false`（等待 5.805s），`slotsBeforeLock=0`、`preSlotsBeforeLock=0`、`postSlotsBeforeRelease=0`、`preChromeCount=0`、`postChromeCount=0`、`foreignChromeMax=0`、`lockCreatedByWrapper=true`、`lockHeldThroughout=true`、`lockMissingDuringRunCount=0`、`lockReleased=true`、`lockExistsAfterRelease=false`（rename 释放 `chrome.lock.released-1798111584716`） | 同左（等待 5.769s，rename 释放 `chrome.lock.released-1798113671815`） | **锁/槽/进程排空与释放纪律全部通过** |
| 脚本/错误/上下文 | `scriptExitCode=0`、`pageErrorsTotal=0`、`contextsOpenAtEnd=0`、`contextLeakMax=0` | 同左全为 0 / true | **全部通过** |
| 功能断言与样本数 | `functionalPass=true`；样本数 cold-deck 15 / cold-battle 15 / steady-deck 32 / steady-battle 32（`sampleCountsMeetMinimum=true`） | 同左（报告汇总 Attempt-2 全量功能有效样本四块 `n=16/16/32/32`、0 样本剔除，详见原报告样本筛选说明） | `sampleCountsMeetMinimum` 为 `true` |
| 宿主负载 | `maxLoadPctObserved = 74.64%` → `allLoadsOk = false` | `maxLoadPctObserved = 34.77%` → `allLoadsOk = true` | 要求 `<60%`（Attempt-1 超负载线） |
| `probesPass` / `preWindowProbeWithin25Pct` | **`false`** / `true`（锁内 preWindow 最大偏差 **18.6%**，`aggregate18Us=18505.5`；锁外 pre-lock 偏差 22.8%） | **`false`** / `true`（锁内 preWindow 最大偏差 **23.9%**，`aggregate18Us=18885.6`；锁外 pre-lock 偏差 21.8%） | pre 窗内通过，但 **`probesPass` 整体为 false** |
| 锁内 postWindow 探针（单次、事先冻结不重跑） | `aggregate18Us` pre→post 比值 **`1.4763`**，6 指标 `maxDeviationPct = 50.6%`（各比值 1.4519–1.5124 区间） → `postWindowProbeWithin25Pct=false` | 比值 **`1.4613`**，`maxDeviationPct = 51.2%`（各比值 1.461–1.5124） → `postWindowProbeWithin25Pct=false` | 要求偏差 ∈ ±25%（`[0.75, 1.25]`），**两次 post 探针均变慢约 46%～51%** |
| 锁内 `post/pre` 总比值 `inLockPostOverPreRatio` | `1.2552`（微超 1.25 上限） | `1.2174`（锁内比值本身在 [0.75,1.25] 内，但 postWindow 6 指标 maxDeviation 超线） | 报告 `postDriftRatio` 保守取 `max(inLock, outerCpu)` |
| **锁外纯 Node CPU 固定循环探针** `outerPostOverPreCpuRatio` | pre=`82.453ms` → post=`79.451ms`，post/pre = **`0.9636`** | pre=`74.654ms` → post=`97.566ms`，post/pre = **`1.3069`** | **两次锁外纯 CPU post/pre 方向完全相反**（A1 快 3.6%，A2 慢 30.7%），是诊断「探针漂移来源（宿主频率/GC/预热而非仅窗口内负载）」的关键线索 |
| `postDriftRatio`（保守取偏离 1 大者） | `1.2552` → `postDriftWithinThreshold=false` | `1.3069` → `postDriftWithinThreshold=false` | 须 ∈ `[0.75, 1.25]` |

- **收卷判定【报告原文纪律】**：M34 按任务约定在连续两次正式窗 `windowValid=false` 后**停止重跑、未放宽 `docs/06` §4.3 任何门**（没有改 ±25% 探针容差、没有删 post 探针、没有挑好样本重跑覆盖），结论明确写为「**无效窗仅参考（`windowValid=false`）**」。

### 9.2 非正式参考中位数（`referenceFourBlocks`，仅作非正式参考，不作硬门证据）

以下数字取自 `c8b2f04-four-blocks.json` `referenceFourBlocks`（`caveat` 原文：「非正式达标窗参考值，不作为 M0b 硬门通过证据（所属正式窗 windowValid=false）」；`referenceSourceAttempt = 2`，`allFunctionalSamplesCount = 96`，`loadPassingSamplesCount = 96`，所属 Attempt-2 `maxLoadPct=34.77%`、`foreignChromeMax=0`、负载门全过、功能断言全过，**仅探针/漂移门未过**）【报告实测】：

| 指标（median，ms） | 冷首切卡组 `cold-deck` | 冷首切对战 `cold-battle` | 稳态回切卡组 `steady-deck` | 稳态切对战 `steady-battle` |
|---|---:|---:|---:|---:|
| 样本数 `n` | 16 | 16 | 32 | 32 |
| **峰值 `frameMs` 中位（min / p95 / max）** | **76.85**（66.5 / 108.275 / 140.3） | **54.5**（48.9 / 78.65 / 110.6） | **29.65** | **31.25** |
| `layoutMs`（未扣 K，裸跑未开 trace）中位 | **1.7** | 21.15 | 1.3 | 18.15 |
| `collectMs` 中位 | **42.4** | 16.9 | 15.9 | 5.55 |
| `paintMs` 中位 | **74.6** | 33.3 | 28.0 | 12.55 |
| `drawMs` 中位 | 31.95 | 16.6 | 11.1 | 7.05 |
| `D = paintMs - collectMs` 中位 | 32.05 | 16.7 | 11.2 | 7.15 |
| `syncMs`（`click` `dispatchEvent` 同步段）中位 | 13.45 | 11.45 | 9.3 | 7.3 |
| `pointerUpSyncMs`（宿主整个 `pointerup` 同步段）中位 | **169.25** | **99.45** | **92.70** | **59.45** |
| `rowT`（`clickToPeakObservedMs`）中位 | **255** | 170.8 | 130.4 | 101.85 |
| `wallToSettled` 中位 | **360.3** | 248.05 | 233.5 | 176.2 |
| `backdropNMedian` / `backdropMsMedian` | 2 / 0.2 | — | — | — |

与历史 `eb90fb9` 非配对趋势对照（`comparisonVsEb90fb9` 字段，报告明确标注「跨窗口非配对比较只作趋势对照，不作单变量 A/B 裁决」）：四块 `frameMs` 比值 `0.7882 / 1.1214 / 0.4118 / 0.9137`（几何平均比 `0.7594`）——**冷首切对战 `frameMs` 反而比 `eb90fb9` 高 12.14%（54.5 vs 48.6ms），`rowT` 四块全部大幅高于历史（255 vs 115.7、170.8 vs 72.7、130.4 vs 86.95、101.85 vs 53.35）**，`wallToSettled` 高达 176.2–360.3ms。

**原报告 §4 已给出的口径解释【报告实测 + 代码实证，必须随数字一起读】**：
1. **真实鼠标 `pointerup` 同步段不计入峰值行 `frameMs`，但计入 `row.t` 与 `wallToSettled`**：M34 用真实 `page.mouse.click`（而历史 `phase1-ab-rebench.mjs` 用页内 `dispatchEvent`），实测 `pointerUpSyncMs`（宿主整个 `pointerup` 同步处理耗时）中位为 **169.25 / 99.45 / 92.70 / 59.45ms**，远大于按钮 `click` 派发的 `syncMs`（13.45 / 11.45 / 9.30 / 7.30ms）。`t0` 定义在 `click` 同步派发前，而 `pointerup` 同步段落在 `t0` 之后、`row.t` 终点之前，因此它**必然计入 `row.t` 和 `wallToSettled`，但不计入 rAF 峰值行 `frameMs`**——这解释了为何 `frameMs` 看着比历史低而 `row.t`/`wallToSettled` 反而高得多。历史脚本与 M34 触发路径、测量窗口停稳规则不同，不能直接当单变量 A/B 对比（如「冷卡组 97.5→76.85ms 提升 21%」是**错误解读**）。
2. **裸跑 `layoutMs` 含 `K`（`kernelMs`），不能当 `Lp` 用**：不开 `__typoraLayoutTrace` 时 `lastFrame` 无 `kernelMs`（`boot.js:2041-2052`），只有 trace 分支才写 `kernelMs`（`rust-backend.js:1910-1911,2033-2042`）。所以裸跑互斥分解是 **`layoutMs + C(collectMs) + D(paintMs-collectMs) + 余量 = frameMs`**（`layoutMs` 未扣 `K`，各列独立取中位数后相加为 `77.3 / 54.55 / 29.35 / 32.3`，与 `frameMs` 中位 `76.85 / 54.5 / 29.65 / 31.25` 存在正常统计差，不得强求线性相加），不能拿 1.7ms 去和历史 `Lp=47.9ms` 比。
3. **插桩 `Lp` 归并陷阱**：报告诊断窗开 trace 后曾出现「峰值行 `layoutMs` 减去 `peakTraceSum.kernelMs` 得负 `Lp`」的现象，原因是 `drainTrace` 把两次 rAF tick 之间所有 trace（含 click 后 `pointerup` 尾部同步 `flushLayout` 和未更新 `lastFrame` 的局部布局调用）归并到下一行，与「该行峰值 `layoutMs`」不是同一组布局调用——故报告**明确不给出插桩 `Lp` 账本结论**，`frameMs`/`syncMs`/`row.t`/`wallToSettled` 均以不开 trace 裸跑为准；`pointerup` 同步布局与 rAF 布局各占多少毫秒，因未聚合逐样本 `lastFrame.syncLayoutMs`/`layoutWho` 分布且 `layoutMs>0` 时 `boot.js:2048` 的 `syncLayoutMs` 恒为 0，报告**未作归因定论**。

- **适用边界（铁律）**：
  1. `c8b2f04` 的 **M0b 正式干净窗基线仍未建立**。所有文档/汇报在引用 `frameMs=76.85/54.5/29.65/31.25` 时必须紧邻写出「**M34 无效窗（`windowValid=false`）参考中位数，不作 M0b 硬门或正式基线证据**」。
  2. 历史 `eb90fb9` 的 **97.5 / 48.6 / 72.0 / 34.2 ms**（`row.t` 115.7/72.7/86.95/53.35ms，`windowValid=true`）仍是目前唯一有效的正式干净窗参照（标注历史 commit 与 `#254` 之前），不能拿 M34 无效窗去覆盖它。
  3. `26.1fps`（`preChromeCount=16`）脏窗数字继续禁用。

## 10. M35 · 显式 `mountIR` 端到端原型账本【报告实测·腾讯云 Linux 非独占参考窗】（已合入主干）

- **来源文件（均已合入，merge `3e4b481`）**：`reports/mountir/mountir-results.json`（107,309 B，`schema` 字段见 JSON）与 `reports/mountir/MOUNTIR-PROTOTYPE-REPORT.md`（修订版 **R2**），截图在 `reports/mountir/screenshots/`；代码在 `prototypes/mountir/`（`mountir.mjs`、`template-compiler.mjs`、`air1-loader-adapter.mjs`、`draw-plan.mjs`、`renderer.mjs`、`shaders.mjs`、`text-atlas.mjs`、`presets.mjs`、`expected-boxes.mjs`、`batch/`）与运行器 `tools/mountir/run-mountir.mjs`、`render-report.mjs`。
- **页面入口【代码实证】**：`prototypes/mountir/mountir.mjs` 导出 `createMountIRPageApi(options)`，在页面暴露 `window.mountIR(templateSpecOrAir1, instancesData, options?) -> MountResult` 与 `window.__mountIR`（冷挂载 / HUD burst / 滚动 / 盒核对 / 负对照辅助函数）。
- **窗口声明（必须随全部性能数字引用，`windowDeclaration` 与 `exclusivity` 字段原文）**：
  - **环境**：腾讯云 `audit-tencent`（Ubuntu 24.04，Linux `6.8.0-138-generic`），Node `v22.14.0`，Playwright `1.55.0`，Chromium `140.0.7339.16`（SwiftShader），DPR1 `390×844`、DPR2 `780×1688`（backing 实测匹配，`dprEvidence` 在 JSON）。
  - **非独占参考窗（非正式达标窗）**：`exclusivity = { chromeLockHeld: false, exclusiveWindowValid: false, windowValidNote: "Only 1 non-exclusive reference slot/mutex held; chrome.lock never acquired.", browserInstancesLaunched: 1 }`。远端使用临时进程互斥锁（跑完释放成功），不占用本机 Windows `.team/slots`、不启动本机 Chrome、不碰本机 `chrome.lock`。
  - **口径声明（报告文首原文纪律）**：① 所有 `syncMs`/`frameMs`/`drawMs`/L1 摊销均为非独占窗原型参考值，M1 正式验收须在 `windowValid=true` 干净窗重测；② **未做原版 Chrome 字体像素等价对拍**（无 Chrome golden、未跑 `vsChrome`/`irVsOld`）；③ 盒核对属于**矢量实例逻辑几何自洽盒核对**（`rect + translation` 与测试脚本独立维护的意图字典公式比对，容差 ≤0.01px），不等于完整 Chrome DOM 盒对拍，也不等于 shader 实际光栅四边形顶点对拍；④ 早期本机 19:26 与 M34 重叠的非独占试跑数字已声明**全部作废**，仅以 R2 报告为准。
  - **原型功能检查**：`prototypeFunctionalAllPass = true`（`prototypeFunctionalChecks` 各项 `pass: true`，含初态非主色像素占比 0.8616>0.05、更新前后差异像素 5974、独立盒误差 ≤0.01px、真实扰动 +1px 负对照被拒、`measureText` 探针牙齿 +1、L1 `measureText=0`/`kernel_step=0`、滚动位置公式误差 ≤0.000029px 且视口非空非底色像素占比 89.12% 等）；`pageErrors=0`、`consoleErrors=0`、非本地网络请求 0。

### 10.1 真实 AIR1 装载（M27 `src/ir-loader`）【报告实测 + 代码实证】

- **【代码实证】移除私有 JSON 序列化路径**：`template-compiler.mjs` 与 `air1-loader-adapter.mjs` 中已无 `JSON.parse` 业务路径（全目录 grep 仅一行说明注释）；收到 AIR1 字节时走 `air1-loader-adapter.mjs` → M27 `src/ir-loader/index.mjs` 的 `openTemplateDescriptors` / `openTemplatePackage` 解码真实 section（`0x0002` UTF-16 字符串池、`0x0003` `SEC_TEMPLATES`、`0x0004` `SEC_NODES`、`0x0005` `SEC_SLOTS`、`0x0020`/`0x0021` 扩展元数据等）。
- **M27 AIR1 不含 CSS 绘制盒尺寸的边界**：M0a 编译产物只记录 tag 骨架与槽位布局（`nodeCount`、slot `byteOffset`/`targetType`/`min`/`max`），不内建 CSS 绘制盒；原型挂载层用**显式样式参数**（规则网格盒 + 调色板，文本槽绑文字节点、进度槽绑 `progress` 盒）把 M27 解码出的 `nodes`/`slots` 实例化为绘制计划，**但运行时槽写入严格使用 M27 声明的 `byteOffset`**。

| 真实 AIR1 装载项（`realAir1`） | 实测值（DPR1 / DPR2 相同处合并） |
|---|---|
| 输入 A：仓库已提交离线产物 `reports/compiled-ir/bin/clash-royale.air1` | **6,288 B**，`magic = "AIR1"`，共 **15 个 section**：`0x0001(1×32B)`、`0x0002(70×0B，2432B 字符串池)`、`0x0003(11×32B)`、`0x0004(33×32B)`、`0x0005(28×32B)`、`0x0006/0x0007/0x0008(均 0 条)`、`0x000f(1×4B)`、`0x0010(22×4B)`、`0x0014(5×2B)`、`0x0015(0×1B)`、`0x0020(11×48B)`、`0x0021(28×20B)`、`0x0022(0×8B)` |
| M27 解码出包内模板数 / 槽位总数 | **11 个模板 / 28 个槽** |
| 挂载模板 #0 来源与展开规模 | `src/main.ts:363:10`：`nodeCount=11`、`slotCount=9`，挂载后 **36 个 VecInstance** |
| 槽位实际偏移映射（来自 M27 声明） | `TextSlot_0(text@0)`、`TextSlot_1(text@4)`、`TextSlot_2(text@8)`、`TextSlot_3(text@12)`、`TextSlot_4(text@16)`、`TextSlot_5(text@20)`、`StyleSlot_0(progress@0)`、`FragmentSlot_0(visibility@0)` |
| `updateSlot` 写真实 M27 偏移验证 | `StyleSlot_0(progress)` → `tier=1` 偏移处读回 `0.8500`；`TextSlot_0/1` → `tier=1` 读回 `2`/`3`；`FragmentSlot_0(visibility)` → `tier=1` 读回 `1` |
| 独立意图字典公式盒核对 | `ok=true`、`maxAbsDiffPx=0`（DPR2 同为 `ok=true`、0）；真实 AIR1 挂载+槽更新 `measureText` 增量 **0**（DPR1/2 均 0） |
| 输入 B：M37 `compileM0aReportToAir1` 现场编译 `m0a-results.json` 首包 | **6,288 B**，同样 M27 解码 11 模板 / 28 槽，`mountIR` 挂载成功 |

### 10.2 冷挂载、HUD L1 burst 与滚动实测（非独占参考窗）【报告实测】

- **冻结组件集**：组件实例 **29**（`deckShell`×1 + `cardTile`×22 + `battleHud`×1 + `handCard`×5），4 种模板，逻辑节点 **211**，展开后 VecInstance **333**（矢量 196 + 字形 137，`prototypeTextBlock=0`）；初始/稳态 draw 段按 `scissorId` 分 3 段（scissor 0 / 卡组滚动裁剪 scissor 1 / scissor 0）。GPU 管线（context/program/VAO/VBO/字形纹理）在页面 boot 初始化一次（单列披露，不塞进 `mountIR`）；`mountIR` 内无隐藏 `gl.finish()`。

| 指标 | DPR=1（非独占参考窗） | DPR=2（非独占参考窗） | 口径解读 |
|---|---:|---:|---|
| 主运行 `mountIR()` 同步 JS 墙钟 `syncMs` (ms) | **23.7** | **19.8** | `details[0]` 主运行值 |
| 独立复跑 4 次 `syncMs` 样本（含主运行） | `[17.4, 21.8, 23.7, 24.1]`（min 17.4 / **median 23.7** / max 24.1） | `[16, 16.2, 18.3, 19.8]`（min 16 / **median 18.3** / max 19.8） | **DPR1 中位数与 max 均超 20ms，波动跨 20ms 线**；评审上一轮复跑亦曾见 20.1–21.4ms，报告明确「不拿某一次较低单点值当稳定代表上界」 |
| GPU 管线 boot 一次性初始化（单列） | 45.8 ms | 24.1 ms | 不计入 `mountIR()` 同步耗时，但属真实冷启动成本 |
| 首帧绘制提交 `firstFrameMs` (ms) | 0.6 | 0.4 | 同步首帧提交段 |
| rAF 窗口内峰值 `frameMs` (ms) / p50 / p95 / max | 0.2 / 0.2 / 0.2 / 0.2 | 0.2 / 0.1 / 0.2 / 0.2 | headless SwiftShader 合成器帧间隔极大，帧内 rAF 片段耗时低不代表界面早可用 |
| rAF 帧间隔 p50 / p95 (ms) | 150 / 283.4 | 383.4 / 550 | 无 vsync 节流的 headless 环境特征 |
| `row.t` (ms，含 rAF 对齐) | 283.3 | 1719.3 | 点击/trigger 到观测峰值 rAF 回调结束 |
| `wallToSettled` (ms，≥3 稳定 rAF + 一次 `gl.finish()`) | **761.8** | **1719.6** | 被 rAF 间隔拉长（`coldMountRepeats` 各 run 约 657–670ms / 1838–1936ms），如实同报 |
| 稳态每帧 GL draw calls / `useProgram` | **3 / 1** | **3 / 1** | 3 个 scissor run 合批 |
| 稳态无脏槽 `bufferSubData` | 0 次 / 0 B | 0 次 / 0 B | 无脏不上传 |
| 冷挂载 `measureText` / wasm 实例化增量 | 0 / 0 | 0 / 0 | **原型本身不加载任何布局 wasm 内核**（`pageOriginNote: "mountIR prototype only — no typora boot, no kernel wasm instantiated by mountIR"`），故 wasm 实例化为 0 是原型设计事实 |

- **定宽数值 HUD L1 burst（`hudBurst`，挂载 `battleHud`×1 + `handCard`×5，组件 6 / VecInstance 74，N=600 次 rAF 更新 `timer` 与 `elixirValue`）**：

| 指标 | DPR=1 | DPR=2 | 口径说明 |
|---|---:|---:|---|
| `kernel_step` 调用增量（测量窗内） | **0**（`kernelStepTotalDelta=0`，`kernelStepsMetricsTotalDelta=0`） | **0**（同左） | 原型不加载内核，故结构上不调 `kernel_step`；包装器有牙性由 `kernelStepTeeth` 独立证明 |
| `kernel_step` wrapper 牙齿自检（`kernelStepTeeth`） | `ok=true`，`wasmByteLength=44` 最小合成 wasm 含 `kernel_step` 导出，测量完成后单独 instantiate 并调用 1 次，`wasmInstantiateDeltaDuringTeeth=1`、`kernelStepWrappedCallDelta=1` | 同左 | 证明若管线调了 `kernel_step` 包装器能数到；同时反向证明原型冷挂载/L1/滚动窗内 `wasm` 加载增量确实为 0 |
| canvas `measureText` 调用增量（`measureTextTotalDelta`） | **0**（场景外自检 +1） | **0**（场景外自检 +1） | 包装 prototype `measureText` 实测 |
| `cascadeVisitedTotalDelta` | **0** | **0** | 未走级联遍历 |
| 槽更新 `tierCounts`（`TierController.recordTier` 真实记账）L1 / L2 / L3 | **7600 / 0 / 0**（取自 `hudBurst` 该统计窗 `kernelPathEvidence.runtimeMetricsDelta`：`slotWrites=15198`、`l1=7600`、`l2=0`、`l3=0`；另一按 timer 更新次数统计的口径 `burst600PerRaf.tierDistributionPerTimerUpdate` 为 l1=600/other=0、`slotsUpdatedTotal=1200`，`allTier1=true`） | **7600 / 0 / 0** | 非硬编码自增 `metrics.tierCounts.l1++` |
| 两槽更新单次 CPU 统计（n=600，受 0.1ms 钳制） | mean 0.045ms / p50 0 / p95 0.1 / p99 0.2 / max 0.7ms | 详见 JSON `hudBurst["2"]` | 单槽单次受 `performance.now` 0.1ms 量化严重失真（`crossOriginIsolated=false`，实测最小正增量 `0.09999999962747097ms`），故用批摊销 |
| K=100 同步批摊销单槽 JS mean / min / max (ms)（7 次重复） | **0.00100 / 0 / 0.002** | **0.00143 / 0.001 / 0.003** | 同一同步任务连续 100 次总耗时 ÷100，摊薄时钟量化；报告判「≤0.05ms **参考判定** true」 |
| K=1000 校准批摊销 mean (ms/槽) | **0.00088**（单批总耗时 mean 0.88ms） | **0.00106**（单批 1.06ms） | 把 0.1ms 时钟量化摊到 <0.0002ms |
| 对照：通用 `src/runtime` 包装路径 K=100 mean (ms) | 0.0516 | 0.0477 | 每轮清 dirty 走完整通用 `updateTextSlot`→`writeSlotOps`→`applySlotOps` 路径作对照 |
| 600 次 rAF burst 引擎 `frameMs` mean / max (ms) | 0.142667 / 2.3 | 0.1475 / 2.8 | 含 `bufferSubData` 上传与 draw |
| 600 次 rAF burst 每帧 GL draw calls mean / max | **1 / 1**（手牌 scissor 同组） | **1 / 1** | 未因槽更新拆批 |

- **滚动/位移场景（`scroll`，30 帧，`deckShell`×1 + `cardTile`×22，目标行程 120px，`scrollTopMax=119.824` 后回 0）**：
  - R2 关键修复：`src/runtime` 的 `updateGeometryOffset`（`setOffset`）是**绝对偏移赋值语义**而非增量累加，R2 改为每帧传目标绝对偏移 `(0, -nextScrollTop)`，修掉了旧版传增量导致累加发散至 -2213px 的 bug。
  - 实测【报告实测·非独占参考窗】：CPU `drawMs` mean **0.4433ms（DPR1）/ 0.7933ms（DPR2）**（p50 0.4/0.8，p95 0.9/2.7，max 0.9/3.1）；`uploadMs` mean 0.2067ms、`originUpdateMs` mean 0.33ms；引擎 `frameMs` mean 0.65/1.09ms（p95 1.3/3.1）；每帧 draw calls 恒 **2**，`bufferSubData` 平均 **225.87 次 / 1806.93 B**（注：220 多个实例卡片的 origin 字段分散在各 208B 槽内，按 vec4 脏区间上传产生多次小区间 `bufferSubData`，后续可由 `scene-assembler`/`gpu-uploader` 合并优化）；FBO 重建/`bindFramebuffer` 增量 0/0；`gpuMsStats.n = 0`（`gpuMs` 为 `null` 未取到 timer query 值）；帧间隔（`frameIntervalStatsMs`）p50 100ms / p95 116.7ms 为 **DPR1** 读数（**DPR2** 为 p50 550ms / p95 716.6ms；非 vsync 环境）。
  - 正确性：30 帧独立公式盒核对全过（最大误差 `0.00006103515625px`，屏幕 y 公式误差 `0.00002832031248090061px` <0.05px），第 30 帧回到初始 `baseY` 最大误差 **0**；视口内实际相交卡数最少/中点/终态 = **12 / 15 / 12**（报告注：公式期望终态注释列为 0 是独立期望数组按终态位置公式给出的静态对照注记，实际由浏览器视口相交判定为 12 张且在 `prototypeFunctionalChecks` 中记录 `visibleEnd=12, minVisible=12` 并判 `pass: true`，同时视口内部非底色像素占比 **89.12% / 卡牌色像素占比 85.7%** 证明画面非空）；滚动段 `kernel_step` / `measureText` 增量 **0 / 0**。
  - **边界**：滚动 `drawMs` 在无 backdrop 纯底色下测得，**不能替代** M1 预烘 backdrop ≤1.0ms / 实时 backdrop ≤2.2ms 两档硬门。

### 10.3 L1 直写路径守卫与适用边界总结

- **L1 快路径保留全部 `src/runtime` 不变量【代码实证】**：M35 `updateSlot` 默认快路径虽直接写 `InstanceStore` TypedArray 视图与 `pool.slotF32`，但完整执行 ① `tierController.isPinned` 熔断守卫（pinned 时 `recordBlocked` 返回 `{tier:3, reason:"circuit-open", changed:false}` 不写数据）；② `runtime.advanceProvider` 真实定宽准入检查（宽度不符返回 `tier:2, reason:"width-changed"` 并 `recordTier`）；③ 无 `statePatch` 的 state 槽返回 `tier:2, reason:"state-patch-missing"` 不写槽；④ 写 `addFieldRange` 脏区间（state 槽直接调 `store.applyCompiledBatches`）与 `TierController.recordTier`/`metrics.recordSlotWrite` 记账。
- **为什么不能据此判 M1 Go**：
  1. **窗口非正式**：`windowValid=false`（`chromeLockHeld=false`），`syncMs` 中位数 DPR1 23.7ms 已超 20ms，总墙钟 `wallToSettled` 761–1720ms 受 rAF 环境支配；
  2. **内核未接入**：原型不实例化布局内核，L2 局部布局与真实 Rust `kernel_step` 调用计数未验证（这恰是 ADR-021 后要把自有 `audit-layout-kernel` 接进 `mountIR` 的原因）；
  3. **像素与 DOM 行为未对拍 Chrome**：只做了 JS 逻辑盒与输入字典的自洽核对、非空像素占比和负对照，没有做 Chrome golden `vsChrome`/`irVsOld` 或 Chrome DOM 盒对拍；
  4. **场景覆盖窄**：无 backdrop pass 岛、无完整真游戏 CSS/离线真实字段偏移（槽偏移来自 M27 声明但绘制盒尺寸来自挂载层显式样式参数）。

---

## 11. 自有 Rust crate 证据账本（ADR-021）：M72 字体度量与 M71 布局内核（均已合入主干）【代码实证 + 实测】

> **合并状态声明（收口回填核对基点 `tower-base-20261224 = 142a554`）**：
> - **`crates/audit-font-shaper`（M72）已合入主干**（merge `d359d8e`，squash 提交 `74132ce`），`dist/audit_font_shaper.wasm`（**105,858 B**）在库；本收口任务在当前 worktree 用临时 `CARGO_TARGET_DIR` 直接复跑了 `cargo test --offline` → **7 passed / 0 failed**（跑完临时 target 已删除）。
> - **`crates/audit-layout-kernel` 与 `kernel/session.mjs`（M71）已合入主干**：merge commit **`142a554`**（`142a5540bd78e26af6e7b5bbdb1f69fdf5039cfa`），M71 分支最终提交 **`25fd1810a130f9a548fd27fa8f40b7ba6347e21a`**（短 **`25fd181`**，merge 第二父提交）。早期 M74 撰写时记录的分支 tip `bedb1c7736eb14c8700f08cae3e21b6f13a08180`（wasm 672,211 B、`cargo test` 39 项）是 R1 交付时点快照，之上又合入了 `62da6f9`（delta 原子性/subtree/text/tag/firstLine/replaceChildren/会话池上限）、`2a99457`（同批多 op 与 invalidate 标志合并、协议码对齐、原地保留 subtree cache）与 `25fd181`（invalidate 合并、未知 REMOVE 协议码对齐、性能测试断言稳定化）后形成最终 `25fd181`。现主干 `dist/audit_layout_kernel.wasm` 实测 **677,514 B**、SHA-256 **`f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`**，`cargo test --offline` **45 passed / 0 failed**；下方 M71 字节数/sha256/`cargo test` 均已更新为主干实测值，12 组对拍与 11.3x 微基准保留标注其来源时点。

### 11.1 两个 crate 与产物基本事实对照

| 项 | `crates/audit-font-shaper`（字体度量，M72） | `crates/audit-layout-kernel`（布局内核，M71） |
|---|---|---|
| 主干合入状态（收口回填 `142a554`） | **已合入**（merge `d359d8e`） | **已合入主干**（merge **`142a554`**，M71 分支最终提交 **`25fd181`** `25fd1810a130f9a548fd27fa8f40b7ba6347e21a`；早期 `bedb1c7` 为 R1 时点快照） |
| `Cargo.toml` | 空 `[workspace]`；`ttf-parser = "0.25"`（`Cargo.lock` 锁 `0.25.1`）；`crate-type = ["cdylib", "rlib"]`；release `opt-level = "s"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`；`license = "PolyForm-Noncommercial-1.0.0"` | 空 `[workspace]`；`serde = { version = "1", features = ["derive"] }`、`serde_json = "1"`；`crate-type = ["cdylib", "rlib"]`；release `opt-level = 3`, `lto = true`；`license = "PolyForm-Noncommercial-1.0.0"` |
| `.gitignore` | `/target`（只有这一行，独立 crate 根生效） | 含 `/target` 与 `target/`（16 B） |
| 源码文件 | `src/lib.rs`（343 行，持久 `thread_local! RefCell<Engine>` 与全部 `extern "C"` ABI + 7 个 `#[test]`）、`src/shaper.rs`（306 行，`FaceMetrics`/`ttf-parser` 解析、kern/GPOS、FNV-1a32、错误码）、`src/fixture.rs`（338 行，纯字节构造最小 TTF / 2-face TTC / kern / GPOS PairPos fixture，**零字体二进制文件**） | 移植自基线 `c8b2f04`：`src/lib.rs`（164 B，挂 `input`、`layout`、`style`、`v2_template`、`audit_abi`，**不挂 `v2`**）、`src/input.rs`（8,863 B）、`src/style.rs`（13,737 B）、`src/v2_template.rs`（42,348 B）、`src/layout/` 14 个文件（`mod.rs`、`engine.rs`、`block.rs`、`flex.rs`、`grid.rs`、`inline.rs`、`table.rs`、`multicol.rs`、`positioning.rs`、`intrinsic.rs`、`text.rs`、`box_model.rs`、`cache.rs`、`compiled_style.rs`，约 1.4 万行级布局算法）；**新写外壳** `src/audit_abi.rs`（**95,646 B / 2,535 行**（本收口 `wc -lc` 实测），`SessionTree` + 零拷贝 ABI + **10 个 Rust `#[test]` 单测**） |
| PolyForm 出处注释【代码实证】 | 原创自有 crate（非移植 typora 布局代码），`Cargo.toml` 声明 PolyForm-Noncommercial-1.0.0 | **每个移植文件首行均为** `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)`（本任务用 `git show` 抽查 `lib.rs`、`layout/block.rs` 确认存在） |
| 对移植源码的最小改动 | — | 仅将 `layout/compiled_style.rs` 中两处 `crate::v2::WASM_BODY9_FAST` 改指 `crate::layout::WASM_BODY9_FAST`（常量在 `layout/mod.rs` 定义且同为 `true`），从而**完全不需要编译 `v2.rs`**；不启用 warm/template 插入路径（`TemplateMode::Off` + `disable=true`） |
| 提交入库的 wasm | `dist/audit_font_shaper.wasm` = **105,858 B**（`fs.statSync` 实测），wasm **import 数 = 0**，16 个导出 | `dist/audit_layout_kernel.wasm` = **677,514 B**（本收口任务在主干 worktree `fs.statSync` / `wc -c` 实测），SHA-256 **`f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`**（`sha256sum` 实测一致），wasm **import 数 = 0**、导出数 **23**（早期 `bedb1c7` R1 快照为 672,211 B / sha256 `06989bdb…24d`） |
| 对比基线外部 `layout_kernel.wasm` | — | 基线外部参照 wasm 为 **733,959 B**（sha256 `28cc01e7…c526`），自有内核去掉 `v2.rs` 协议壳后为 **677,514 B**，**小 56,445 B（约 -7.69%）**（早期 `bedb1c7` R1 快照曾小 61,748 B / -8.41%） |
| JS 绑定/加载层 | `src/font-shaper-rs/index.mjs`（384 行，纯 ESM、零 `node:` 导入）：导出 `FontShaper`、`FontShaperError`、`loadFontShaper`（默认导出同名） | `audit/kernel/session.mjs`（**已合入主干**，67,861 B / 1,802 行）：导出 `createAuditKernelSession(wasmSourceOrExports, options)`（async）、`createAuditKernelSessionSync(exportsOrInstance, options)` 及常量 `AUDIT_NODE_STRIDE`(64)、`AUDIT_NODE_OFFSETS`、`AUDIT_NODE_FLAGS`、`AUDIT_OUTPUT_STRIDE`(12)、`AUDIT_OUT_COLUMNS`、`AUDIT_ABI`、`AUDIT_STATUS_*`、`AUDIT_STEP_*`；纯 browser-safe，仅 import 同仓纯 JS `../src/lk2/frame.mjs` 复用 `encodeStyleRecord`/`encodeTextBundle` 编码格式 |

### 11.2 自有 ABI 设计要点（ADR-021 的代码落地核对）

**A. `audit-font-shaper` C ABI 与 JS API【代码实证 + 实测】**
- C ABI 导出：`fs_input_ptr() -> *mut u8`、`fs_input_capacity() -> u32`、`fs_input_ensure_capacity(bytes: u32) -> *mut u8`（持久 `Vec<u8>` resize 到请求长度并返回最新指针）；`fs_parse_face(face_index: u32, font_size_px: f32) -> i32`（0=成功；非 0 错误码：1 `UnknownMagic`、2 `FaceIndexOutOfBounds`、3 `MalformedFont`、4 `NoHead`、5 `NoHhea`、6 `NoMaxp`、7 `InvalidFontSize`、8 `ZeroUnitsPerEm`）；`fs_units_per_em() -> u32`、`fs_font_hash() -> u32`（字体二进制 FNV-1a 32）、`fs_ascender_px()` / `fs_descender_px()` / `fs_line_height_px()`（`(ascender - descender + line_gap) * size / upem`）；`fs_advance_of(code_point: u32) -> f32`、`fs_kern_of(left_cp: u32, right_cp: u32) -> f32`、`fs_output_ptr() -> *mut f32`、`fs_fill_advances(code_point_count: u32) -> u32`（从共享输入缓冲头部读 count 个 LE u32 codePoint，把 f32 advances 写入独立 `output` `Vec`，返回写入数，未 parse 成功返回 0）。
- 内存安全【代码实证，评审复核】：**零 `Vec::from_raw_parts`**，输入/输出缓冲指针均只通过下标或 `ptr::copy_nonoverlapping` 访问，输入由持久 `Vec` 持有绝不释放；`FaceMetrics` 自持字体字节副本，后续写输入缓冲不会破坏已解析 face。JS 侧 `_writeInputBytes` / `getAdvances` 每次先 `fs_input_ensure_capacity` 再基于最新 `this.memory.buffer` 新建 `Uint8Array`/`DataView`（防 `memory.grow` 后旧 buffer detached）。
- 度量与 kern 规则：`code_point` 经 `char::from_u32` + `face.glyph_index`（未映射回落 glyph 0）+ `face.glyph_hor_advance` 得 units advance，按 `font_size_px * advance_units / units_per_em` 缩放 f32 px；kern **优先 GPOS `kern` feature**（收集 Script 默认/语言 LangSys 的 kern lookup，解析 `PositioningSubtable` 的 PairPos Format1/2 与 Extension type 9 解包，返回 `x_advance` 调整），未命中回退 `kern` 表（水平非 variable 非 cross-stream 的 format 0/2/3 求和），都无则 0。
- **能力边界（源码注释与交付报告明确声明）**：只支持**直接双字形 pair positioning**；**不做** contextual / chained contextual pair positioning、lookup flag 的 mark/ligature 跳过过滤、超出语言系统切换的复杂 feature 编排、OpenType Device 表 hinting delta 或 variation-store（`0x8000`）delta；不支持可变字体的完整 variation 插值承诺（以 `ttf-parser` 基础表读取为准）。

**B. `audit-layout-kernel` 自有零拷贝 ABI（M71 已合入主干）【代码实证（主干源码）】**
- 会话管理（`HashMap<u32, SessionTree>`，`session_id` 由 JS 分配单调递增 u32，节点用 `u32 node_id`）：
  - `audit_session_new(session_id: u32, width: f32, height: f32, dpr: f32) -> i32`（创建/重置，成功 0，非法视口 2）；
  - **`audit_session_free(session_id: u32)`**（从 HashMap 移除并释放子树缓存/样式表/节点表）——**解决基线 `SESSIONS` 全局 HashMap 无淘汰永久驻留问题**；
  - 可观测辅助：`audit_session_exists(session_id) -> u32`、`audit_session_count() -> u32`。
- 三类持久共享缓冲（Rust 静态持有 `Vec`，绝不 `from_raw_parts` 释放，扩容保留已有字节）：
  - 节点记录缓冲（`audit_input_ptr` / `audit_input_capacity` / `audit_input_ensure_capacity`），定长 **64B stride（小端）**：`@0 u32 node_id`（>0 且 != 0xFFFFFFFF）、`@4 i32 parent_local`（-1=根，>=0 本批父记录下标，-2 不变/配合 `PARENT_BY_ID`）、`@8 u32 style_id`、`@12 u32 flags`、`@16 u32 text_byte_offset`（AUX 中 TextBundle 字节偏移）、`@20 u32 order`、`@24 u32 first_font_metrics_offset`、`@28 u32 first_style_id`、`@32/@36 f32 intrinsic_w/h`、`@40/@44 u32 col_span/row_span`、`@48/@52 u32 tag_off/tag_len`、`@56 u32 parent_node_id`、`@60 u32 reserved(0)`；flags 位含 `REMOVE=1`、`REPLACE_CHILDREN=2`、`HAS_TEXT=4`、`IS_NEW=8`、`MOVE=16`、`SET_STYLE=32`、`SET_TEXT=64`、`HAS_INTRINSIC=128`、`TRANSFORM_CB=256`、`FIRST_LINE=512`、`KEEP_PARENT=1024`、`HAS_FONT_METRICS=2048`、`HAS_FIRST_FONT_METRICS=4096`、`NO_TEXT_METRICS=8192`、`PARENT_BY_ID=16384`。
  - 样式池缓冲（`audit_style_*`）：`u32 count` + `count × (u32 style_id, u32 record_len, typed CompiledStyle record)`。首次上传解析为 `CompiledStyle` 存入会话表按 `style_id` 直查（内核 typed 格式 `marker=0xFF`、schema rev 2、FNV-1a32 `fontMetricsId` 校验）；**后续增量帧已上传的 `style_id` 完全不重传**（只传本批新注册 `style_id`），同 `style_id` 不同内容返回 `PROTOCOL_ERROR` 防串样式。
  - 辅助区缓冲（`audit_aux_*`）：UTF-8 `tag`、与基线 `encodeTextBundle` 同构的 `TextBundle` 字节流（含 text UTF-8 / inline entries / **advances f32 数组** / textMetrics / fontMetrics / metricsRev）与 firstLine fontMetrics 35B 块。
- 步进与输出：
  - `audit_step(session_id, kind, node_count, viewport_w, viewport_h) -> i32`（主干最终实现，【代码实证 `audit_abi.rs:1333-1368,1370-1405`（`layout_and_write` 缓存回收见 `:392-423`，入口 `audit_step` 见 `:1811`）】）：`kind=0` Full 在临时新 `SessionTree` 上整树构建（`build_full_session`）并完成 `layout_and_write` 后一次性 `SESSIONS.insert` 整树替换旧会话并写出完整快照，**不原地改旧树节点**；若 Full 构建或布局失败，则写入 `awaiting_full=true` 的隔离会话并返回非 0（`output` 清空、`box_count=0`），后续 Delta 一律先返回 RESYNC 直到 Full 成功，JS 侧只在 `status===OK` 时才 `_commitModel` 提交 JS 模型——因此**对外不暴露半树/部分盒结果或半成品增量，具备对外原子性**。跨帧 `subtree_cache` 方面，`layout_and_write` 每帧用 `std::mem::take` 把 `subtree_cache`/`cache_scratch` 移交 `LayoutCache` 用后写回 `self.subtree_cache`（视口不变时**增量 Delta 不清空 `subtree_cache`**，跨帧持续复用缓存命中；仅视口变化才 `clear` 并标全脏；单测 `delta_preserves_subtree_cache_across_frames` 实证 Full 后连续纯样式 Delta 的 `subtree_cache` 指针与长度不变）；`kind=1` Delta 在会话树上**原地执行**（`apply_delta_body` 原地改槽/样式/文本/父子与顺序/intrinsic，复用 `LayoutCache` + `subtree_cache` + dirty 集，继承属性或文本变化标脏子树、盒模型非继承属性走祖先链标脏，强制 `TemplateMode::Off`），一旦任一步失败返回 `Err(code)`，**原会话立即置 `awaiting_full = true` 且清空 `output` 做失败隔离**，后续所有 Delta 在 `awaiting_full` 下直接返回 RESYNC(1)，直到下一次 Full 成功重建（`awaiting_full=false`）。**非 `IS_NEW` 的未知 `node_id`（含 `REMOVE` 记录，因为 `!exists && !(flags & IS_NEW)` 判断在 `REMOVE` 分支之前）返回 `2`（`PROTOCOL_ERROR`）**，与基线 `RemoveSubtree` 对未知 id 返回 status 2 对齐，混合批 `[IS_NEW 新节点] + [未知无 IS_NEW]` 整批拒绝、不留幽灵节点。返回码：`0=OK`、`1=RESYNC`（会话不存在或 `awaiting_full`）、`2=PROTOCOL_ERROR`。辅助查询 `audit_status()`、`audit_box_count()`、`audit_output_ptr()`、`audit_output_stride()`（固定 **12**）。
  - **输出共享 f32 行（stride=12 f32 = 48B）**：`[0] node_id`（按 `<2^24` 安全整数存 f32，JS `>>>0` 还原）、`[1..4] x,y,w,h`（border box）、`[5..8] contentX,contentY,contentW,contentH`、`[9] baselineY`（无行盒为 0）、`[10] boxFlags`（bit0=rect, bit1=content）、`[11] lineCount`。JS 一次 `new Float32Array(memory.buffer, audit_output_ptr(), boxCount*12)` + `dst.set(src)` 批量拷入预分配 SoA（列数组 `nodeIds/x/y/w/h/contentX/Y/W/H/baselineY/flags/lineCount` 及兼容 LK2 的 `boxIds/boxRect/boxContent`），**零 per-box 对象分配、零 LKO2 varint 解码**；`boxesSoA.nodeKeys` 数组把外部原始 key（字符串/对象/数值）映射回原始引用（不依赖 f32 精度）。
- JS `createAuditKernelSession` 方法：`mountTree(treeKey, descriptor)`、`updateDelta(treeKey, patch, options)`（返回 `{ status, boxesSoA, boxCount, needsFull, resyncRecovered, kind, viewport }`）、`dispose(treeKey)`（调 `audit_session_free`）、`disposeAll()`、`sessionInfo(treeKey)`、`rawOutputView()`。样式规范化签名（`styleContentKey`）↔ `u32 style_id` 全局注册表相同内容只编码上传一次；每次写输入前 `ensure_capacity` 后**从最新 `api.memory.buffer` 新建视图**；**对 `status===1`（RESYNC）与 `status===2`（PROTOCOL_ERROR）默认各触发一次 Full 自愈重试**（`options.autoResync !== false` 时调 `_runCanonicalFull` 用最新完整树模型重建，成功返回 `status=0` 且 `resyncRecovered=true`、`kind:'delta'`，失败则返回错误码不循环重试；`options.autoResync=false` 时不重试并置 `record.live=false` 返回 `needsFull`）；**同批多 op 与 `invalidate` 合并进节点 `_meta`**（`includeText`/`includeParent`/`includeFirstLine`/`extraFlags` 位合并），并**以批次前已提交快照 `committed` 与批次后模型比较 `changed`** 推导变更/脏标志（`kernel/session.mjs:1097,1167-1196,1362-1367`），避免同批多次改写互相覆盖丢变更。

### 11.3 测试与对拍实测结果

**A. M72 字体度量（本任务在 `58613f0` 直接复跑 + M72 分支交付/评审记录）**：

| 验证项 | 本任务实测结果（当前 worktree） | 环境 / 命令 | 适用边界 |
|---|---|---|---|
| `cargo test`（`audit-font-shaper`） | **7 passed; 0 failed**（doc-tests 0/0） | cargo `1.96.1` / rustc `1.96.1`，系统临时 `CARGO_TARGET_DIR`（跑完删除，仓库内零 `target/`），`--offline` | 覆盖 fixture 解析、advance/kern 精度、GPOS 优先与 `kern` 表回退、TTC `faceIndex` 选择/越界、坏字节/截断/缺表非 0 错误码、FNV-1a 哈希确定性 |
| `node --test test/font-shaper-rs/font-shaper.test.mjs` | **tests 7 / pass 7 / fail 0 / skipped 0**（duration 381ms，其中真实系统字体测试 150ms） | 本机 Windows Node `v24.15.0`，直接实例化已提交 `dist/audit_font_shaper.wasm`（无需 Rust 工具链） | 含 4 种实例化输入（Uint8Array/ArrayBuffer/Instance/exports）、5000 批量扩缓冲精度、错误后恢复、GPOS 优先级、`TextBundle` LK2 编码、`AdvanceCache`/`penRun` 集成、真实系统字体非 skip |
| 合成最小 TTF 精确值（`fontSizePx=16`, `upem=1000`） | `ascenderPx=12.8`、`descenderPx=-3.2`、`lineHeightPx=16.0`；`A=9.6`、`V=9.92`、`kern(A,V)=-0.8`（GPOS 开时 `-0.64`）、`kern(V,A)=-0.48`、`中(0x4E00)=16.0`、emoji（未映射 glyph0=500 units）`8.0` | `closeTo` 容差 `<1e-4` 全过 | `buildTextBundleAdvances("AV")` 第 2 项步进为 `9.92-0.8`（含 kern）；`includeKerning:false` 时为 `9.92`；`buildTextBundleAdvances("A😀中")` 长度严格 **3**（按 codePoint 迭代）且通过 `normalizeTextBundle`/`encodeTextBundle` |
| 真实系统字体只读核对（本任务 Node 脚本直接调 `loadFontShaper` + `getAdvance`） | 见下表 | 只读读取 `C:/Windows/Fonts/{arial.ttf, segoeui.ttf, msyh.ttc}`（`fontSizePx=16`），未复制字体文件、未写任何字体二进制 | 反映 `ttf-parser` 对单字体 face 的 `hmtx`+`cmap` 解析结果（不含系统字体 fallback 到另一字体的逻辑） |

**真实系统字体 16px 实测数值表（本任务直接运行 `src/font-shaper-rs/index.mjs` 输出）【实测】**：

| 字体文件 | `unitsPerEm` | `ascenderPx` | `descenderPx` | `lineHeightPx` | `getAdvance("A")` | `getAdvance("W")` | `getAdvance("i")` | `getAdvance("中")`（未映射回落 glyph0 或真 CJK） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `arial.ttf` | 2048 | 14.484375 | -3.390625 | 18.3984375 | **10.671875** | 15.1015625 | 3.5546875 | 12（Arial 不含中文，回落 glyph0） |
| `segoeui.ttf` | 2048 | 17.265625 | -4.015625 | 21.28125 | **10.3203125** | 14.9453125 | 3.875 | 10.328125（Segoe UI 无中文，回落 glyph0） |
| `msyh.ttc`（faceIndex=0） | 2048 | 16.9296875 | -4.1875 | 21.1171875 | **11.2578125** | 16.28125 | 4.2578125 | **16**（雅黑真 CJK 全角 1em） |

- 补充核对项【代码实证 + 实测】：本任务另在 16px 下实测 `arial.ttf` 的 `'0'` advance 为 **`8.8984375px`**、`kern('A','V') = -1.1875px`（对应 20px 字号下 `'A'` 基础 advance 按 upem 2048 比例换算即评审复核记录里的 `A=13.34`、20px 下 `'0'` 约 `11.123px`——评审记录使用的是不同字号上下文，引用 `arial` advance 必须同时写明 `fontSizePx`）；评审独立复测同时验证批量 50,000 字符扩缓冲数值精确、`msyh.ttc` `faceIndex=0/1` 均可解析、`W > i`、不同字体二进制 `fontHash` 互不相同且同字节重复 `openFont` `fontHash` 稳定；M72 分支交付时全量 `npm test` 记录为 **1049 pass / 0 fail / 0 skip**（M72 合并时点，后续主干合入更多模块后总数继续增加）。

**B. M71 布局内核（M71 分支交付报告数据 + 本任务临时目录 `cargo test` 与 sha256 复算）**：

| 验证项 | 结果与数字 | 证据来源 / 复跑状态 | 适用边界 |
|---|---|---|---|
| `cargo test`（`audit-layout-kernel`） | **45 passed; 0 failed; 0 ignored**（doc-tests 0/0；移植代码自带 **35** 个单测 + `audit_abi` **10** 个 `#[test]` 单测） | **本收口任务已在主干 worktree 直接复跑核实**：`CARGO_TARGET_DIR=<系统临时目录> cargo test --offline --manifest-path audit/crates/audit-layout-kernel/Cargo.toml`（cargo 1.96.1 / rustc 1.96.1）→ **45 passed; 0 failed**，跑完临时 target 目录已删除，`git ls-files` 无 `target/`（早期 R1 分支 `bedb1c7` 报告值 39 passed / 4 个 `audit_abi` 单测已随评审修复扩展至 45/10） | 覆盖共享缓冲扩容保留、SoA 偏移与 Delta 兄弟保持、`session_free` 后 RESYNC 与同 id 重建、delta 协议错误原子性与 `awaiting_full`、非 IS_NEW 未知节点（含 REMOVE）返回 2、`subtree_cache` 跨帧保留、同批多 op 与 invalidate 合并等 |
| 自包含 wasm 测试（`test/kernel/session.test.mjs`） | **3 个测试用例全过**（flex 3 子项+gap、grid 多列+span、带 advances 文本折行盒宽高非 0 且排列合理；改单子项宽后对应盒变且未变兄弟不清零，**连续 1000 次 `updateDelta` 后 `audit_input_capacity()` 与首次完全相同**；RESYNC 自动 Full 恢复 / `autoResync=false` / 协议错误报告 / dispose 后重挂与其他 `treeKey` 互不污染） | 核自 M71 分支 `test/kernel/session.test.mjs` 源码与交付报告（分支自包含直接读 `dist/audit_layout_kernel.wasm`，无需基线即可跑） | 纯 Node `WebAssembly.instantiate`，不启动浏览器 |
| `test/kernel/` 全部 Node 测试（主干） | **24 pass / 0 fail / 0 skip**（不设 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 实测 **tests 24 / pass 24 / fail 0 / skipped 0**；带 `AUDIT_TYPORA_ROOT` 时基线对拍同样全过 0 skip） | 本收口任务在主干 worktree 直接 `node --test test/kernel/*.test.mjs` 实测（6 个文件：`baseline-equivalence` 3 + `crate-hygiene` 2 + `r2-regression` 8 + `r3-regression` 6 + `r4-regression` 2 + `session` 3 = **24** 项；早期 R1 分支交付时为 8 项，评审修复轮次扩充了 R2–R4 回归测试） | 纯 Node 运行，不启动浏览器；M73 闸 2 亦逐文件跑了这 6 个文件，全部 exitCode=0 |
| `test/ms1/` MS1 集成测试（主干） | **tests 10 / pass 10 / fail 0 / skipped 0**（其中 M71 自有内核集成测试实跑非 skip） | 本收口任务带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT` 独立运行 `node --test test/ms1/*.test.mjs` 实测；`M71 own Rust kernel integration` 对 block/flex/grid 三场景 `baselineMaxErrPx` 均为 **0** 且 `updateDeltaRecoveredViaFull=false`（原地增量直接成功，非全靠 Full 兜底）；闸 2 另单独跑 `rust-kernel-integration.test.mjs` 2/2 通过 | 纯 Node WebAssembly.instantiate；证明 M71 合入后真实自包含可实例化、增量与基线一致 |
| 主干全量 `npm test`（收口复跑） | **tests 1214 / pass 1214 / fail 0 / skipped 0** | 在主干 worktree `audit/` 下带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行 `npm test` 实测（早期 M71/M72 分支合入前各自报告记为 1049 pass） | 纯 Node 全量门 0 fail / 0 skip；与浏览器 M1 正式窗硬门严格区分 |
| 12 组布局场景与基线 wasm 逐盒对拍（硬门 ≤0.05px） | **全部 `0.000000px`（overall = 0.000000px）**：`block-nesting-padding-margin`、`flex-row-justify-align-gap`、`flex-column-align-gap`、`flex-wrap-multi-line`、`flex-grow-shrink`、`grid-template-fr-three-columns`、`grid-column-span`、`position-relative-absolute`、`text-wrap-with-advances`、`percent-border-box`、`inline-block-siblings`、`multicol-container` | 核自 M71 分支交付报告与 `baseline-equivalence.test.mjs:246-301`（对基线 `layout_kernel.wasm` 用 `createLk2SessionFromWasm` 做 oracle） | 通过 `src/lk2` 编码喂基线、通过自有 `audit_abi` 喂自有内核，比较对应节点 `x/y/w/h`；证明移植算法语义未被改动 |
| 负对照（对拍有牙） | 故意把 flex 子项宽 +30px，对拍脚本检出 **≥29.9px** 差异（断言通过） | 核自 M71 分支 `baseline-equivalence.test.mjs:324` | 证明 0px 不是「两边都空/没比较」的假绿 |
| 4 步连续增量 `updateDelta` 序列对基线 `sendDelta`（SetStyle 改宽、InsertNode、RemoveNode 删子树、SetViewport） | **max error across 4 steps = `0.000000px`**（硬门 ≤0.05px） | 核自 M71 分支 `baseline-equivalence.test.mjs:421-522` 与交付报告 | 验证 Delta 稀疏合并与缓存 dirty 传播等价 |
| 解码/拷贝微基准（Node 24，同场景 **1001 个盒**） | 旧路径：基线 LKO2 帧经 `src/lk2/result.mjs` `readResultToSoA`（300 次均值）= **0.2663 ms/帧**（多次运行区间约 0.235–0.266 ms）；新路径：直读 `audit_output_ptr()` 共享 Float32Array `dst.set(src)`（2000 次均值）= **0.0236 ms/帧**（p50 **0.0226 ms**，mean 区间约 0.0215–0.0236ms）→ **提速约 11.3x（区间 10–12x）** | 核自 M71 分支交付报告 §6（脚本在 `baseline-equivalence.test.mjs:329` `microbenchmark` 测试内） | **只测输出解码/拷贝段耗时**，不含输入样式准备与布局求解本身耗时；输入侧 `alloc`+`memcpy` 在自有 ABI 也已消除，但端到端 L2 帧耗时收益仍须在 `mountIR` 集成后正式窗实测（不能直接把 11.3x 外推为整帧加速比） |
| M71 分支交付时全量 `npm test` | **1049 pass / 0 fail / 0 skip**（分支报告值） | 核自 M71 交付报告 §5 | 分支合入主干后与 M72 等其他已合入模块叠加，主干全量 `npm test` 数以 M73/合并后实测为准 |

**适用边界（两个 crate 共同与各自）**：
1. **不启动浏览器验证过的范围**：以上全部 Rust/wasm 证据均为纯 Node + `WebAssembly.instantiate` 或 `cargo test`，未在 Chrome 页面里跑过 `mountIR` 端到端集成，更未做微信小游戏模拟器或真机验证（H5）。
2. **`kernel/session.mjs` 依赖关系**：自有绑定层为了与基线 typed 样式和 `TextBundle` 编码 100% 对齐，复用 `../src/lk2/frame.mjs` 的 `encodeStyleRecord`/`encodeTextBundle`（纯 JS、无 `node:` 导入）——所以它消除的是**内核 ABI 边界上的字节协议帧（LK2 帧头/op 流与 LKO2 输出帧）与每帧 `alloc` 拷贝**，内部单条样式/TextBundle 编码仍用兼容 typed 格式，这一点是设计取舍而非疏漏。
3. **文本 shaping 边界**：`audit-font-shaper` 只算 advance 与直接 pair kern；遇到复杂连字/contextual shaping/阿拉伯文变形/非零 `letterSpacing` 下 OpenType tracking 改变 kern 等情形，需要按 INV-14 字体能力规则显式回退或接入完整 shaping，不能把 pair advance 总和当所有文字串的绝对真值。

## 12. M50 · 幂等 `statePatch` 离线烘焙与对拍账本【报告实测 + 代码实证】（已合入主干）

- **来源文件（均已合入，merge `88e1974`）**：`reports/state-patches/state-patches-results.json`、`reports/state-patches/STATE-PATCHES-REPORT.md`、`reports/state-patches/state-patches-chrome-computed.json`（原始 Chrome computed 采集留档）及 `reports/state-patches/air1/*.air1.bin`（5 个烘焙 AIR1 包）。
- **代码位置**：`tools/state-baker/`——`state-patch-core.mjs`（`buildIdempotentStatePatches`、`buildAir1CompilerInput`、`applyStatePatch16B`/`applyStatePatch16BToBlock`/`applyStatePatch16BByPool`、`verifyHotPathOracle`、`createHotPathWorkspace`/`createWorkspaceWithScratch`、`beginBatch`/`endBatch`，纯 JS 零 `node:` 导入）、`field-plan.mjs`（内置颜色 RGBA/oklab/oklch/`color(srgb)`/`display-p3`/hsl 解析、px 长度、2D `matrix`/`matrix3d` 与 `aboutOrigin` 预合成 `C_x=m4+ox-m0*ox-m2*oy`、内缩圆角/边宽 `insetFill` 同源字段转换器）、`fixtures.mjs`、`browser-collector.mjs`、`run-bake.mjs`（CLI `--mode remote|collected` / `--out`）。
- **核心不变量【代码实证】**：`statePatch[targetStateKey]` 覆盖**全部可变字段**在该目标状态下的确定终值（`mutableFieldNames` 显式指定优先，未出现的可变字段回填基准默认 `defaultValue` 或 `baseVal`），**绝不用「相对前一状态的差值」做链式差分**，从根上消除 `A→B→C` 残留 `B` 字段的顺序依赖。单测先构造链式差分残留 B 字段的反例证明旧法有 bug，再证明全集覆盖法无此 bug。
- **环境【报告实测】**：远端 Chromium `140.0.7339.16`（腾讯云 `audit-tencent`，Playwright `1.55.0`，通过 `/usr/local/bin/audit-with-browser-lock` 全局 flock 排他，单次仅 1 个 Chromium，`finally` 关闭并清理远端临时目录；Windows 本机未启动任何浏览器、未建任何本机锁）。采集时注入 `transition:none!important; animation:none!important` 取停稳终值（实测不加会采到 `.card` `.14s` `border-color` 过渡中点的 `oklab(...)` 字符串而非 `rgb(...)`）。

### 12.1 `state-patches-results.json` `totals` 与逐夹具结果【报告实测】

顶层 `totals` 与 `invariants` 直接读数：
- `fixtureCount = 5`，`totalCombinations = 60`；
- `totalRandomSequences = 25,000`（每个夹具 5,000 条随机状态序列），`totalSequenceApplications = 136,480`（平均每条约 5.46 次连续状态切换后再应用目标补丁），各夹具 `idempotency.mismatches = 0`、`passRate = 1`（链式应用结果与「从基准块直接应用 `statePatch[sk]`」逐字节 `deepStrictEqual`）；
- `totalReverseCheckedStates = 60`，`totalReverseComparedFields = 416`，**`overallChromeReversePassRate = 1`（100%）**——把远端 Chrome 各状态真实 `getComputedStyle` 反向映射解码，与「基准块 + statePatch」解码字段在 f32 容差 `<1e-4` 下全部一致（代码在 mismatch>0 时直接 throw，不过不出包）；
- `hotPathOracleComparedPairs = 60,000`（每个夹具 1000 个随机初始字段块 × 该块全部 patch，`hotPathVsM14Oracle` 记录 `blocksByteIdentical=true`、`dirtyCoverageIdentical=true`）：16B 热路径直写与 M14 `applySlotOps` 输出逐字节相等且合并后 `dirtyRanges` 覆盖一致。

| 夹具 ID | 游戏 / DOM 来源 | 状态组合数 | 可变字段数 | 代表 `dirtyClassMask` | 幂等随机序列 / 应用次数 / 失配 | Chrome 反向自检 | 热路径 16B vs M14 对拍对数 |
|---|---|---:|---:|---|---|---|---:|
| `clash-royale-slot-card` | clash `cardElement(card, { slot:true })`（`.rarity` 因 `.slot-card` `display:none` 隐藏） | 12（rarity 3×selected 2×disabled 2） | 6（四边 `border*Color`、`opacity`、`transform`） | `0x4`（纯 FIELD，12 组） | 5,000 条 / 27,296 次 / **0** | 12/12（100%） | 12,000（逐字节+脏区间一致） |
| `clash-royale-hand-card` | clash `cardElement(card, { hand:true })` inside `.hand`（渲染 `.key` 而非 `.rarity`，`.is-selected` 带 `z-index:5`） | 12 | 7（上述 6 + `zIndex`） | `0x6`（GEOM\|FIELD，12 组） | 5,000 条 / 27,296 次 / **0** | 12/12（100%） | 12,000 |
| `clash-royale-slot-card-toggle-children` | slot-card 变体（保留 `.rarity` 可见） | 12 | 6（含 `.rarity` 子槽 `color` 扇出） | `0x4`（12 组） | 5,000 条 / 27,296 次 / **0** | 12/12（100%） | 12,000 |
| `boxhead-seg-button` | boxhead `.seg > button`（`sel`×`aria-pressed`×`disabled`） | 8 | 8（`backgroundColor`、四边 `border*Color`、`color`、`fontWeight`、`outlineColor`） | `0x7`（LAYOUT\|GEOM\|FIELD，因 `fontWeight` 600→700 归 LAYOUT，8 组） | 5,000 条 / 27,296 次 / **0** | 8/8（100%） | 8,000 |
| `boxhead-btn-variant` | boxhead `.btn` 变体（normal/primary/ghost/danger × selected × disabled） | 16 | 7 | `0x4`（16 组） | 5,000 条 / 27,296 次 / **0** | 16/16（100%） | 16,000 |
| **合计** | 5 个夹具 | **60** | — | — | **25,000 条 / 136,480 次 / 0 失配** | **60/60、416 字段全过（f32 <1e-4）** | **60,000 对全等** |

- **AIR1 编码往返【代码实证】**：各包通过 M37 `compileAir1Package` + `verifyCompiledPackage`，`SEC_STATE_PATCH_DIR`（`0x0007`）与 `SEC_STATE_PATCH_OPS`（`0x0008`）stride 均为 **16B**、`entryOffset` 16B 连续对齐；`DIR` 16B 四字段 `[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsOrTransitionSpecId]`，`OPS` entry `word0=slotByteOffsetInPool`、`word1=valueType (1=F32..6=I16)`、`@+8` 8B 值区（F32 用 DataView `setFloat32(..., true)` 写单个 f32，高保留字节为 0）；M27 `openTemplatePackage` 解码回全部 stateId 并可 `materializeStateOps` 交给 M14 `applySlotOps`。
- **无碰撞字段布局【代码实证】**：`V_COLOR`（@48..64）只映射 `backgroundColor`；`color` 与四边 `border*Color` 分别映射到各自独立的 16B 对齐 f32 RGBA 槽（偏移 ≥208），杜绝把不同颜色属性压进同一个 `V_COLOR`。含 `LAYOUT` 的补丁绝不标成纯 `FIELD`（`0x7` 组合掩码），`zIndex` 标 `GEOM`（`0x2`，`style_key_mask=0` 不进内核布局表）。

### 12.2 「200 万随机序列幂等对拍」出处与边界（防止误写报告文件）

- **入库报告 JSON 内的数字**是上面 §12.1 的 **25,000 条序列 / 136,480 次应用**（外加 `test/state-baker/` 单测里另跑合成模板各 5,000+ 序列和已提交真实 AIR1 包各 5,000 序列）。
- **「200 万随机序列幂等对拍通过」来自 M50 Round-2 独立评审记录**（只读核对 `.tower/comms/reviews/review-feat-audit-offline-style-field-diff-and-state-audit-rev-state-baker-r2-r1.md` 第 55 行原文）：R2 评审在验证 R1 回归修复时写明——「规范/简写字段（`borderWidth`/`border-width`/`transformX`）与显式 `mutableFieldNames` 严格校验、未映射 key 入 `excludedFields` 均已生效，**在 200 万条随机序列（含 100 万条以 B→A 结尾的链）上 M14 `applySlotOps`、16B 热路径与 M27 `materializeStateOps` 逐字节相等**」；同一评审还核实 `poolCursor` 批次复位（连续调用 1000 次 `tuplePool.length` 恒为初始值 4、稳态零新建元组）与 scratch 容量不足自动倍增后稳态不扩容。R2 后续 round 的评审记录亦覆盖了默认模式 `dirtyRanges` 清零同步复位、`accumulateDirty`/`beginBatch`/`inBatch` 三种累积模式、自定义描述符 `defaultValue` 与 `css` 别名查找一致等边界回归。`test/state-baker/` 在 `58613f0` 下含 `idempotency`、`air1-layout`、`hot-path-oracle`、`chrome-collected-report` 与 R1/R2 regressions 共 6 个测试文件（M50 R2 汇报时 `node --test test/state-baker/*.test.mjs` 为 **23 pass / 0 fail / 0 skipped**，后续评审再加回归测试以实际文件测试数为准）。
- **引用规范**：写「M50 幂等对拍」时，若引用 **25,000 条 / 136,480 次**标注【报告实测：`state-patches-results.json`】；若引用 **200 万条（含 100 万 B→A 链）**标注【代码实证/评审实测：M50 R2 独立评审复核记录】，不要把 200 万写成「`state-patches-results.json` 里的字段」。
- **适用边界（不覆盖项）**：
  1. `skippedProperties` 明确记录了未纳入即时字段补丁的属性与原因：`background-image` 渐变 stops（各夹具 3/3 变化项）、`box-shadow`（3/3）、`filter`（3/3）以及不随状态变化或关键字非 px 值（如 `max-width:none`、`top:auto`、`gap:normal` 等）；未映射原始输入键全部进 `excludedFields`（含 `reason`），绝不静默丢弃。CSS transition 动画中点插值由 `transitionSpecId` / M52 `src/transition` 过渡层承担，本 baker 只负责停稳终值目标。
  2. `width`/`height` 在状态补丁中写扩展布局元数据 px 槽，由后续 L2 局部布局回写 `V_RECT`（**不直接改写 VecInstance 的 `V_RECT`**）。
  3. 同模板的 `statePatch` 是「全可变字段并集覆盖」：只要并集含 `zIndex`（GEOM）或 `fontWeight`/`width`（LAYOUT），该模板所有 patch 的 `dirtyClassMask` 就带相应位（`0x6`/`0x7`）；若要纯 `0x4`（FIELD）正交子控制器需调用方按维度拆 `StateSlot` 或传正交子集 `perStateFields`。
  4. 独立颜色子槽（偏移 ≥208）需在接入绘制管线时按子实例绑定表对接，本 baker 验证到字段块字节级一致，不替代 M1 像素门。

---

## 13. 其他已合入的 MS1 前实测补充证据（M51 LK2 预烘、字体 advance/kern 预烘、M58 文字批原型）【报告实测 + 代码实证】

以下三组报告均已随主干落盘，作为 MS1 证据包背景；它们均**不单独构成 M1 或 M0b 正式硬门通过**。

### 13.1 LK2 离线模板预烘焙（`tools/lk2-baker/` + `reports/lk2-prebake/`，merge `e3a31ab`）

- **来源**：`reports/lk2-prebake/lk2-prebake-results.json`、`LK2-PREBAKE-REPORT.md`、`manifest.json` 与 `bin/` 下 `.air1` 包（烘焙器版本 `lk2-prebake-1`）。**纯 Node + `WebAssembly` 验证，浏览器启动数 = 0（本机与任何环境均未启动浏览器）**（JSON `browserLaunchedOnWindows=false`、`browserLaunchedAtAll=false`）。
- **总体结果【报告实测】**：顶层 `pass = true`；`totals = { gameCount: 4, templateCount: 45, nodeCount: 119, varint5SlotCount: 119, componentSlotCount: 68, lk2TemplatesBlobBytes: 39,715, air1PackageCount: 5 }`。4 个分游戏包字节数为 clash `20,292`（11 帧/33 varint5 槽/28 组件槽）、boxhead `27,632`（24/67/24）、brick-breaker `9,044`（8/14/11）、sheep-sheep `2,664`（2/5/5），合并包 `all-games-lk2.air1` **57,592 B**（45 帧）；所有包 `schemaHash = 0xc4e39d7f` 且通过 M27 `validatePackage`。`wasmVerification.localNodeWasm`（win32-x64，Node v24.15.0）直帧验证 **45/45 pass、`maxDeltaOverall = 0`**（盒差容差硬门 ≤0.01px），合并 AIR1 与分游戏 AIR1 实例化同样 `maxDeltaOverall = 0`（对只读基线 `layout_kernel.wasm` sha256 `28cc01e7…c526`）。
- **契约要点【代码实证】**：写入扩展区段 `0x0011`（`SEC_LK2_TEMPLATES`，stride 1）/`0x0012`（`SEC_LK2_FRAME_DIR`，16B `[lk2ByteOffset, lk2ByteLength, firstSlotIndex, slotCount]`）/`0x0013`（`SEC_LK2_VARINT5_SLOTS`，16B 4×i32 `[nodeIdOffset, localIndex, localParentIndex, parentIdOffset]`）并置容器 flag `HAS_LK2_BLOB (0x02)`，同时保留 `schemaHash`（因 M37 `compileAir1Package` 固定列表与 `verifyCompiledPackage` 不认识 `0x0011`–`0x0013`，先编基础包再合并段；M27 `load-template.mjs` 对 `0x0011`–`0x0013` 按未知扩展宽容忽略，故由 `tools/lk2-baker/lk2-sections.mjs` 自研 `decodeLk2Sections` 严格校验 stride、越界、槽区间唯一覆盖与 `localParentIndex` 合法性）。`tree_key` 预留 **7B 等长占位 `'ir:l2:_'`** 与默认池键 `'ir:l2:0'`..`'ir:l2:7'` 等长，运行期 `instantiateLk2TemplateForSession` 原位覆写 key 字节并把所有 `UpsertStyle`/`UpsertText` 定义槽与 `InsertNode` 引用槽同步重基址；推荐主路径 `mountPrebakedTemplateOnLk2Session` 转成 `Lk2Session.sendDelta` 标准 payload 提交，由 session 自维护 `highWater` 与影子树（首次空池槽自动 `sendFull` 建基线）。
- **适用边界**：① 预烘样式取自基线 `compileCSS` + `layoutStyleOf` + `compactStyle`（87 样式键折算）对静态骨架与静态占位插值的初始求值结果，动态插值文本/样式变化仍需状态补丁或 `SetText`/`SetStyle`；② `TextBundle` 对静态/占位文本使用**离线估算 `fontMetrics`/`textMetrics`**（`inline=null`），不是 M72 `FontShaper` 或浏览器真字宽（接真实 `advances` 属下一阶段方向 1/4）；③ 槽位偏移仍注明是 TypedArray 顺序占位布局偏移而非 `field-mapper` 实测绘制偏移；④ 走的是外部基线 LK2 协议帧格式，与 ADR-021 自有 `audit_abi`（不走 `v2.rs` LK2 字节协议）是两条不同接口路径，自有内核复用的是其离线骨架/样式预计算思路而非直接吃 `0x0011` LK2 帧。

### 13.2 离线字体 advance / kern 预烘（`tools/font-baker/` + `reports/font-bake/`，merge `ec13893`）

- **来源**：`reports/font-bake/font-bake-results.json`（`font-bake-manifest.json` 与 15 个 `.fbm1` 二进制表）、`FONT-BAKE-REPORT.md`。
- **总体结果【报告实测，腾讯云 Chromium `140.0.7339.16` DPR=1 采集，`audit-with-browser-lock` 排他单实例】**：`totals = { fileCount: 15, totalBytes: 631,708, totalKB: 616.902, allWidthPass: true, allGenerationPass: true, overallPass: true }`；`summary`：`allWidthPass=true`、`allGenerationPass=true`、`maxErrorAcrossAllRecordsPx = 0.00018310546875`、`maxP95AcrossAllRecordsPx = 0.0001220703125`。
- **采集口径【代码实证（`measure.js` 行号已校正）】**：单字 advance 来自 `ctx.measureText(ch).width`（`src/text/measure.js:619-631`，前缀差分参考 `:652-671`）；`fontKeyId` 用 `src/lk2/style-font-id.mjs` 的 `computeFontMetricsId`（L2FS1 规范 JSON 键 FNV-1a32，与 Rust `font_metrics_id` 一致），`fontProfileHash` 用 `src/text-l1/font-generation.mjs` 的 `computeFontProfileHash` 做代次守卫。`advance0` 与 `kern` 均在 `letterSpacing="0px"`、`fontKerning="normal"` 下测（`kern(l,r) = measureText(l+r).width - measureText(l).width - measureText(r).width`），保留真实 Latin kerning（如 `AV` 约 -1px 收紧）；步进公式 `step(cp_i) = advance0(cp_i) + letterSpacingPx + (i>0 ? kern(cp_{i-1}, cp_i) : 0)`。
- **字符集与上下文稳定性筛选【报告实测】**：候选字符集去重 **1,508** 个码位 = 95 个可打印 ASCII（`0x20–0x7E`）+ 1,042 个拉丁扩展/数字/全角标点/货币/箭头/几何/CJK 标点/假名/全角 ASCII 基础码位（含 ASCII 在内合计基础码位 1042 口径见原报告 §3）+ 从 `clash-royale/src`（9 文件 359 个唯一汉字）与 `boxhead/src`（9 文件 181 个唯一汉字）源码正则提取的 **466 个去重汉字**（并集去重后计入候选总数 1508；汉字全量入选未截断）。报告实测 Chromium Canvas 对 Common-script 通用标点（如 `…` U+2026）与部分附加符/稀有符号会随相邻字符 script 切换回退字体，导致单码位步进随上下文变化（例 `…` 孤立测宽 16px，跟在拉丁字母后参与 pair 步进 **16.944px**）——故烘焙器做**确定性上下文可加性筛选**（ASCII 与汉字保护不剔除；其余码位在多种邻接上下文偏离 `advance + kern` 超 `0.001px` 或随机串前缀归因超阈值则标为不稳定**不写入预烘表**）。被剔除码位在 `AdvanceCache.resolveBaseAdvance`/`lookupAdvance` 返回 **`undefined`（显式 miss）** 交上层回退，绝不拿错误孤立宽度冒充真值。例如 `dejavu-sans-12px` 入选 `advanceCount=1460`、剔除 `excludedCodePointCount=48`（候选 1508 - 48 = 1460，守恒），200 条随机串（长度 1–30，seed `20261224`）宽度误差 `min/p50/p95/max = 0 / 0 / 0 / 0px`（硬门 ≤0.5px，`pass=true`）。每条记录还额外做 **5000 条独立种子随机串压力测试**（`stressWidthError5000`）——极少数含稀有通用标点相邻的串仍会因回退字体切换超 0.5px，如实披露（这类组合在基线 `isUnsafeWholeRun` 与 `pen-run` L1 同样被拒入 L1）。
- **与 M72 的关系及适用边界**：① 该预烘源来自 **Chromium Canvas `measureText`**（含 Skia 平台字体回退行为），而 M72 `audit-font-shaper` 直接解析**指定字体文件二进制**的 `hmtx`/`cmap`/GPOS（不含跨字体 fallback）——两者在含回退字体的混排文本上天然可能不同，必须在「全链路字体度量统一」（`09` 候选方向 4）中确定唯一主源并用 `fontHash` + 度量源标识绑定缓存；② 非零 `letterSpacing` 下 Chrome Canvas 的 OpenType tracking 会削弱部分拉丁 kerning，公式 `advance0 + kern(ls=0) + ls` 未建模衰减（组合附加符也不另加字距），故非零字距且要亚像素精度时需走字级缓存按需测量；③ 报告明确说明「M1 启动 ~2ms 抽样校验在目标真机/Windows 上的命中率仍属【未证实待验】」，不替代 M1 真机门。

### 13.3 M58 WebGL2 字形图集与文字实例批原型（`prototypes/text-batch/` + `reports/text-batch/`，merge `2607f34`）

- **来源**：`reports/text-batch/text-batch-results.json`、`TEXT-BATCH-REPORT.md`、`environment.json` 与 DPR1/DPR2 PNG（初态混合面板 `panel-*`、HUD L1 `hud-l1-*`、多页 `multipage-*`、负对照 `negative-*`）；纯逻辑单测 `test/text-batch/`（报告记 15 项 Node 单测）。
- **环境声明【报告实测】**：腾讯云 `audit-tencent` Chromium `140.0.7339.16`，远端 `audit-with-browser-lock` 排他串行（远端一次仅 1 个 Chromium，DPR1/DPR2 各自独立 context 用完即关），**非独占参考窗，非 M1 正式达标窗**；原型只做文字光栅与批渲染验证，未改 `src/text-pack`、未依赖 M53 `src/text-pack`（自带 `prototypes/text-batch/text-packer.mjs`），未改 `typora-wt-audit` 与 `games/*`。
- **关键结构【代码实证】**：离屏 2D canvas 以**纯白色** `fillText` 光栅字形（cell 固定 `64×64`、四边 `padding=2px`、多图集页 `pageSize=2048` 默认 1024 格/页、`gl.LINEAR` + `CLAMP_TO_EDGE` 不生成 mipmap、`a_clamp` 预计算半纹素中心钳位），颜色不烘进 cell 而由 `TexInstance` 的 `a_tint`（`T_TINT` @48）乘色；key 为 `(char, fontPx, fontWeight)`（`ensureGlyphs` 只对 miss 调 `fillText`/`measureText`），构造预烘 `'0123456789.:%+-'` 15 字符。实测预烘阶段共 **144 次 `measureText`**（135 字形 + 9 次 `'Hg中'` 高度探针）与 **135 次 `fillText`**，初始面板加载后第 0 页共缓存 **254** 个字形（1 个图集页，DPR1/2 一致）。`TexInstance` 严格 **128B**（32 f32 / 8 个 `vec4` + `a_pos` 共 9 个 attribute ≤ `MAX_VERTEX_ATTRIBS=16`），字段布局 `T_RECT@0`、`T_UV_RECT@16`、`T_CLAMP@32`、`T_TINT@48`、`T_MAT_LINEAR@64`、`T_MAT_T_OP@80`（含 `opacity` 与 `texMode`）、`T_PARAM@96`（含 `texLayer=atlasPage`、`filterParamRow`、`slotStart/Stride`）、`T_AUX_UV@112`。
- **实测门结果（`text-batch-results.json` `gates`）【报告实测·非独占参考窗】**：

| 检查项 | 实测值 | 判定 |
|---|---|---|
| `boxLe0_5BothDpr` / `boxMaxAbsErrorBothDpr` | 双 DPR 盒误差最大绝对值 **0px** | true（参考窗内达标） |
| `measureTextZeroInL1` / `kernelCallsZero` | L1 文本更新窗口 `measureText` 增量 = 0、`kernel` 调用 = 0（负对照自检有牙 `negativeControlTeethBothDpr=true`） | true |
| `texSubImage2DZeroWhenNoMiss` | 无新字形 miss 时 `texSubImage2D` 上传次数为 0（只上传 miss 字形的脏子矩形 `UNPACK_PREMULTIPLY_ALPHA_WEBGL=true`） | true |
| `batchKPerSlotJsLe0_05`（K 批摊销纯 JS） | DPR1 mean **0.00660ms**、DPR2 mean **0.0064625ms**，`passBothMean=true`、`passBothP95=true` | true（非独占参考窗均值口径，非正式 `windowValid=true` 无插桩门） |
| `premultiplyNoBlackFringeBothDpr` | 预乘 alpha（白模 + tint）半透边缘**无黑边**像素实测双 DPR 通过 | true |
| `multiPageSplitVerifiedBothDpr` | 超单页容量后多图集页切分与按 `(segment, atlasPage)` 合并 run 双 DPR 验证通过 | true |
| `nonBackgroundOver2PctBothDpr` | 非背景像素占比 >2% 证明画面确实画出文字（非空白假绿）双 DPR 通过 | true |
| `inkMassNote`（跨引擎文字对 Chrome Skia 边界） | 报告原文：`Cross-engine Skia DOM vs WebGL2 textured quad comparison: report inkMassRatio/inkMassDiff and placement residuals honestly; do NOT apply internal target-A maxDelta<=2 gate.` | 文字跨引擎对比如实披露 `inkMassRatio`/`inkMassDiff` 与位置残差，不把内部 0 差门硬套跨引擎 Skia；正式文字像素仍按 `06` H4 官方 `paint`/`blob`/`inkMass≤0.15`/`ink≤0.5` 门判 |

- **适用边界**：原型自带 `text-packer.mjs` 未复用 `src/text-pack`（M53），也未接 `FontShaper`（advance 来自原型浏览器 canvas 测量）；接入正式 `mountIR` 与自有 Rust 字体度量后需重跑像素、盒与正式 `windowValid=true` 计时门。

### 13.4 MS1 端到端组装与正式六道闸报告账本（M73 已合入，正式报告已生成于 `reports/ms1/`）【报告实测 + 代码实证】

- **来源文件与生成命令【代码实证】**：`reports/ms1/ms1-audit-results.json`（`schemaVersion: "audit-ms1-audit-1"`、`mission: "M73"`、`milestone: "MS1"`、`executionMode: "pure-node-no-browser"`）与 `reports/ms1/MS1-AUDIT-REPORT.md`，由 M73 `tools/ms1/run-ms1-audit.mjs` 自动生成（JSON 数字全部由脚本实时读取文件或运行真实管线计算填入，**未手改 JSON 数字**）。M73 合入主干 merge 为 **`7cc4dcb`**（分支头 `83b3d26`）。本收口在 M71（merge `142a554`）、M72、M73、M74（merge `69c267d`）、M75（merge `61554b2`）全部合入后的干净基点 **`tower-base-20261224 = 142a554`** 上执行：
  `cd audit && AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node tools/ms1/run-ms1-audit.mjs`
  重新生成正式报告。外部 `typora-wt-audit` 全程只读（`rev-parse HEAD` = `c8b2f0486828f30492b4a9345bcd1f486a4a868e`，`git status --porcelain` 为空），**全程未启动任何 Chrome/Playwright/浏览器窗**。

**六道闸正式 status 与关键数字对照（直接读自 `ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`）**：

| 闸 | 正式 `status` | 关键实测字段与数字 | 证据性质与口径边界 |
|---|---|---|---|
| 闸 1 独立自包含与运行时零 `node:` 导入 | **`pass`** | `runtimeSrcScannedFileCount=84`、`runtimeSrcNodeImportCount=0`；`cratesWasmCount=2`（`crates/audit-font-shaper/dist/audit_font_shaper.wasm`、`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`）；`trackedTargetPathCount=0`、`trackedFontBinaryCount=0` | 静态源码扫描 + `git ls-files` 仓库卫生检查 |
| 闸 2 自有 Rust 内核与自有字体 shaping | **`pass`** | `layoutKernel.merged=true`、`fontShaper.merged=true`、`missingComponents=[]`；逐文件独立 `node --test` 共 **8 个文件**，`crateTestsRun`：`totalTests=33`、`totalPass=33`、`totalFail=0`、`totalSkipped=0`、`allExitZero=true`。逐文件 pass：`test/kernel/baseline-equivalence` 3、`crate-hygiene` 2、`r2-regression` 8、`r3-regression` 6、`r4-regression` 2、`session` 3（kernel 小计 **24/24**），`test/font-shaper-rs/font-shaper` **7/7**，`test/ms1/rust-kernel-integration` **2/2**（M71 集成测试 `executed=true`、`pass=2`、`skipped=0`，非 skip） | 纯 Node wasm 测试；`cargo test` 不在此闸内自动跑，已由本收口任务单独实测 M71 **45/0**、M72 **7/0**（见 §11.3） |
| 闸 3 端到端组装真实数据流（场景 A–D） | **`pass`** | `l2Mode=real-lk2`、`l2BridgePresent=true`，`checks` A/B/C/D 全 `true`。AIR1：`compiledIr` ok/validationOk=true、6,288 B、11 模板/28 槽；`lk2Prebake` present=true、ok=true、20,292 B、11 模板/28 槽；管线状态补丁包 validationOk=true、2,256 B、4 状态；初始场景 drawCalls=**1**（instanced=1，实例 6）。场景 A：openDeck 提交 2→1（domOps 7→5），纯文本 5 写提交 5→1（`mergedReconcileCalls=0`、文本写 5→1、`layoutDeltaCalls=0`、`fingerprintMatchesTarget=true`），class+文本 5 写提交 5→1（domOps 18→2，`finalDomContainsLastSuffix=true`）。场景 B：600 次 L1 更新（timer 300 + elixir 300）`layoutDeltaCallsDelta=0`、`kernelStepCountDelta=0`、`bridgeSendDeltaRequestsDelta=0`；mock GL `bufferSubData` **305 次 / 30,480 B**（单次最大 256 B），占全量池上传基线 2,457,600 B 的 **1.2402%**；纯槽更新 K=100 均摊 **0.01329 ms/次**（批中位折算 0.01305 ms），含 M53/uploader staging 管线全路径均摊 **0.49613 ms/次**（20 批共 992.26 ms）；M68 `gateSubsetPass=true`（3/3，`partial=true`）。场景 C：纯滚动前/后各 15 次 `kernelDeltaCalls=0`，中途几何读 `guardSyncFlush` 增量 **+1**、误差 **0px**（<0.01），最终误差 **0px** 不重复叠加。场景 D：1000 随机步（200 次过渡打断 + 800 停稳步）+ 1000 纯随机切换，4 目标状态 M14 `applySlotOps` 全部逐字节相等，负向对照检出残留 `=true` | **纯 Node 数据流证据**：GL 为 `mock-gl` 计数（非真实 GPU）；`l2Mode=real-lk2` 指**真实外部基线 LK2 wasm + M48 bridge**（自有 M71 内核对拍由闸 2 与 `rust-kernel-integration` 承担）；Node 计时不是浏览器 `windowValid=true` 帧耗时，M68 子集评估 `note` 亦声明 `windowValid` 仅作规则引擎数值裁决输入 |
| 闸 4 像素与行为已合入证据汇总 | **`evidence-collected-with-scope-limits`** | `pixel-gates`/`divergences`/`golden-selftest`/`statePatches`/`fontBake` 均 `collected`。M47：`vsChromePaintAndBlobPass=true`（DPR1/DPR2 各臂 `paint=0/blob=0`，`maxBoxDelta=0`），但 `irVsOldDeltaGt4AllZero=false`、`irVsOldMaxDeltaAllLe2=false`：`irAlignedTemplate` DPR1/DPR2 `delta>4=0/maxDelta=0` PASS，而 **`irOriginal` DPR2 `irVsOld` `deltaGt4=24331`、`maxDelta=215`、`diffPixels=29685`、`pass=false` 未达标**（`irOriginal` DPR1 `delta>4=0/maxDelta=1` pass）；draw 均 6（oldPipeline 38）。M33：Chrome **93/93**（`chromeAllPass=true`）、typora **41/93**，`totalCases=8`、`confirmedCases=6`、`notReproducedCases=2`、`overallConfirmedCases=8`，`totalConfirmedChecks=52/93`、`independentChecksConfirmed=31/33`。M57：`overallPass=true`、正例 **3/3**、负例拒绝 **15/15**（`negativeAllRejected=true`），CLI 正负例亦全符预期 | 只读汇总既有离线/合成夹具/远端 Chromium 报告；M47 无文本（`ink`/`inkMass` = `notApplicable`），**尚未完成 MS1 组装管线在正式浏览器窗对皇战真实手牌/HUD 的集成像素与行为对拍** |
| 闸 5 已知留门与未达标项清单 | **`open-items-documented`** | `m34WindowValidActual=false`（M34 `status=invalid-windows-reference-only`、`formalAttemptsExecuted=2`、`formalAttemptsWindowValidTrue=0`，参考中位 76.85/54.5/29.65/31.25ms 不作基线）。`knownUnmet` **5 项**：① M34 `windowValid=false`；② MS1 冷挂载正式窗与真实浏览器 L1/滚动/`innerHTML` 帧时序未测（`not-measured-in-formal-browser-window`）；③ M47 纯矢量无文本夹具非组装场景像素证据；④ M33 分歧已知（typora 41/93，非 MS1 harness 修复）；⑤ DPR2 `irOriginal.irVsOld` `deltaGt4=24331` 未过内部停稳门。`pendingBrowserWindowChecklist` **7 项**（MS1 组装 Chrome 像素对拍 DPR1/2 含 ink/inkMass、M34 `windowValid=true` 重测、M1 冷挂载 ≤20ms 与 L1 ≤0.05ms 正式计时、MS1 harness 浏览器集成、M57 远端正负例重放、M33 正式 Chrome 复测、字体 canvas kerning 预烘） | 全部未达标项如实挂账；**严禁把六道闸脚本 pass 写成 M1/M2 里程碑硬门通过**。另保留 M57 附带发现边界：官方 `conformance-typora.mjs:117` 传无 `textRects` 的 runtime 表会让 `ink`（`shiftWorst`）恒 0（引用 `ink=0` 必须先核 `textRects` 非空） |
| 闸 6 Git 卫生 | **`pass`** | 生成脚本执行闸 6 时点（脚本写盘前）：`gitStatusAvailable=true`、`totalChangedOrUntrackedEntries=0`、`ms1ScopeFileCount=0`、**`unexpectedCount=0`**（检查范围 `audit/` 与 `audit-lab/`） | 报告落盘后 `audit/reports/ms1/` 自身出现预期 `M` 变更属正常生成产物；本收口提交前 `git status` 只含 scope 内文件 |

- **配套独立测试实测（本收口复跑）**：
  - `node --test test/ms1/*.test.mjs`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）：**tests 10 / pass 10 / fail 0 / skipped 0**（M71 集成非 skip）。
  - 不设 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 跑 `node --test test/kernel/*.test.mjs`：**tests 24 / pass 24 / fail 0 / skipped 0**。
  - 带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT` 全量 `npm test`：**tests 1214 / pass 1214 / fail 0 / skipped 0**。
- **里程碑结论（保留 `142a554` 历史判定，更新当前阶段说明）**：MS1 六道闸正式报告已完成「在主干跑通纯 Node 验收 harness 并如实列出留门」的停点任务；截至 `142a554` 报告生成时点 **M0b 干净窗基线未达成（M34 两次 `windowValid=false`）、M1 整体硬门未达标、M2/M3 未开始正式验收**。至本次核对基点 `294d0bc`，M0b/M1/M2/M3 整体硬门仍未全过（新增局部证据见 §14）；**但项目阶段安排已由用户最新指令变更为 ADR-023 持续自治高并行推进，不再执行方案 A 的「停下等待用户拍板」条款**（方案 A 的六道闸自检工具、硬门不放宽与诚实证据口径继续有效）。另请注意：本表 §13.4 的闸 1 扫描数（84 文件）与闸 2 测试数（33 项）是 `142a554` 报告内嵌的历史快照值，当前 `294d0bc` 的 `src/` 已增至 **91 个 `.mjs`**、测试集已大幅扩充。

---

## 14. `142a554` 后持续自治批次证据索引（M76–M96、M88 与看板状态，核对基点 `294d0bc`）

> **阅读总则**：本节覆盖 `142a554..294d0bc6a6ffc07f5fbebcbb375eefc93e844d22` 之间 `git log --first-parent` 全部 **19 个 commit**（**17 个 merge commit** + **2 个非 merge `chore(audit-lab)`/`chore(audit)` 同步 commit**）。每条均列出：来源任务号、merge commit SHA（经 `git log --merges` / `git show --stat` 实核）、落盘文件或代码/测试路径、核心数字与验证层级。**两类数字严格区分**：①「落盘报告 JSON/MD 数字」直接读自入库的 `reports/**/*.json` 或 `.md`；②「本任务实跑数字」为本任务在 `294d0bc` worktree 内实跑纯 Node `node --test` 或纯 Node CLI（带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games`，特别注明无外部变量的除外）得到的结果。对于**没有入库报告 JSON** 的任务（如 M78 自检、M85 包体门、M86 巡检工具、M88 opt-in、M96 `.rfa1`），明确标注「未落盘正式报告 JSON」，绝不把测试通过数写成浏览器硬门成绩。本节全程未启动浏览器。

### 14.1 核对基点、merge 清单与本任务纯 Node 实跑汇总

**核对基点**：`git rev-parse tower-base-20261224` = **`294d0bc6a6ffc07f5fbebcbb375eefc93e844d22`**（M88 merge commit）。在途任务仍在按 ADR-023 持续合入，阅读时请以实时 `git rev-parse tower-base-20261224` 与 `git log` 为准。

**`142a554..294d0bc` 完整 first-parent 序列（新→旧，`git log --first-parent --oneline` 实读）**：

| 顺序 | Commit | 类型 / 对应任务 | 合入内容摘要（`git show --stat` 核对） |
|---:|---|---|---|
| 1 | `294d0bc` | merge · **M88** | `src/opt-in/` 4 文件、`test/opt-in/` 7 个测试文件 + 2 个虚拟 DOM/reconcile helper |
| 2 | `91a1ce7` | merge · **M83** | `tools/bench-baseline/` 新增 `probe-sampling.mjs`、`probe-method-sim.mjs`，改 `probe.mjs`/`wrapper.mjs`/`make-report.mjs`，新增 `test/bench-baseline/probe-method.test.mjs` |
| 3 | `ee75ff2` | merge · **M96** | `tools/rust-font-baker/`（`bake-rfa1.mjs`/`rfa1-encoder.mjs`/`rfa1-reader.mjs`/`RFA1-FORMAT.md`）与 `test/rust-font-baker/rfa1.test.mjs`（含 R1 修复提交 `71e21b4`） |
| 4 | `48c0ab2` | merge · **M79** | `src/font-shaper-rs/l1-bridge.mjs`、`sfnt-info.mjs` 与 `test/font-shaper-rs/l1-bridge.test.mjs` 等（含 R1/R2 评审修复 `faa110b`/`2f6a382`） |
| 5 | `e6790a5` | 非 merge commit | `chore(audit-lab): sync refreshed dashboard data and raw evidence (incl. explicit PNG evidence copies) into tower-base`（同步 `audit-lab/data/report.json` 8 条实验与 raw 证据） |
| 6 | `b31112b` | merge · **M93** | `test/kernel/r2-regression.test.mjs`、`test/ms1/integration-assembly.test.mjs`、`test/repro/helpers-mini-dom.mjs` 并发/计时测试稳定化（含提交 `0f42c82`/`d8905ad`/`69b5899`） |
| 7 | `5ef7425` | merge · **M78** | `prototypes/mountir/{own-kernel-bridge,own-kernel-session,font-metrics-provider}.mjs`、改 `mountir.mjs`/`draw-plan.mjs`/`index.html`、`tools/mountir/{own-kernel-summary,run-own-kernel-check}.mjs`、`test/mountir-kernel/`（含 R1–R3 修复 `97237fe`/`b502e9b`） |
| 8 | `fe09096` | merge · **M90** | `tools/text-pixel-gate/` 8 文件、`reports/text-pixel-gate/`（JSON + MD + 26 张 PNG）、`test/text-pixel-gate/` 2 个测试文件（含 R1 修复 `116d020`） |
| 9 | `0009cae` | merge · **M94** | `src/runtime/dirty.mjs`、`src/ir/slots.mjs` 与 `test/runtime-dirty-perf/dirty-tracker-incremental.test.mjs` |
| 10 | `7a49e7e` | merge · **M91** | `src/runtime/slots-update.mjs` 与 `test/runtime-l1/text-slot-real-advances.test.mjs`（含 R1 修复 `de60ef4`） |
| 11 | `2d30d3b` | merge · **M86** | `tools/safety-audit/{run-safety-audit,page-checks,trajectories}.mjs` 与 `test/safety-audit/` 5 个测试文件（含修复 `d123b0b`） |
| 12 | `82dafdf` | merge · **M77** | `src/dom-bridge/innerhtml-bridge.mjs` 与 `test/dom-bridge/{textonly-fastpath,textonly-fastpath-regressions}.test.mjs`（含 R1 修复 `782f190`） |
| 13 | `75c7a20` | merge · **M92** | `test/css-state-compiler/r1-review-regression.test.mjs` P1-3 三段性能测试 best-of-5 稳定化（提交 `90fc794`） |
| 14 | `9b90782` | merge · **M81** | `src/runtime/air1-runtime-bridge.mjs` 与 `test/runtime-adapter/air1-runtime-bridge.test.mjs`（含 `0cd1001` 修复） |
| 15 | `0ddb4f5` | merge · **M85** | `tools/wx-package-gate/{package-gate,zip-reader,check-wx-package}.mjs` 与 `test/wx-package-gate/` 4 个测试文件（含 `8f47b38` zip 绕过修复） |
| 16 | `e76df34` | merge · **M87** | `test/kernel/{baseline-equivalence,r2-regression,r3-regression,r4-regression}.test.mjs`、`test/layout-l2/helpers.mjs`、`test/repro/runner-unit.test.mjs`（提交 `25c6dff`） |
| 17 | `fc12520` | merge · **M84** | `tools/remote-verify/` 8 文件、`reports/remote-verify/`（JSON + MD）、`test/remote-verify/remote-verify.test.mjs` |
| 18 | `0e09f84` | 非 merge commit | `chore(audit): sync audit-lab public license/manifest and doc SHA notes into tower-base`（`audit-lab/LICENSE`、`package.json`/`lowpoly.json` 等公开开源对齐） |
| 19 | `16e6763` | merge · **M76** | ADR-022 写入 `DECISIONS.md`、全库公开开源与 MS1 正式报告回填（`reports/ms1/` 在 `142a554` 重跑）、`test/css-state-compiler` best-of-5 初修 |

**本任务在 `294d0bc` worktree 实跑的纯 Node 测试矩阵**（命令均在 `audit/` 下执行，带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`；每组单独执行 `node --test <pattern>` 读取 TAP 汇总 `ℹ tests / pass / fail / skipped`）：

| 测试范围 | 命令 / glob | tests | pass | fail | skipped | 证据层级与说明 |
|---|---|---:|---:|---:|---:|---|
| `test/opt-in/`（M88） | `node --test test/opt-in/*.test.mjs` | **45** | **45** | **0** | **0** | 纯 Node + 虚拟 DOM 模拟；非真游戏 Chrome P0 门 |
| `test/mountir-kernel/`（M78） | `node --test test/mountir-kernel/*.test.mjs` | **27** | **27** | **0** | **0** | 纯 Node `WebAssembly.instantiate` 自有内核 + FontShaper；基线 LK2 对拍非 skip |
| `test/font-shaper-rs/`（M72+M79） | `node --test test/font-shaper-rs/*.test.mjs` | **35** | **35** | **0** | **0** | 纯 Node wasm + 只读系统字体 `arial.ttf`/`segoeui.ttf`/`msyh.ttc` 非 skip |
| `test/text-l1/`（M26+M79） | `node --test test/text-l1/*.test.mjs` | **49** | **49** | **0** | **0** | 纯 Node `penRun`/`AdvanceCache` 与 FontShaper 桥对拍 |
| `test/rust-font-baker/`（M96） | `node --test test/rust-font-baker/*.test.mjs` | **13** | **13** | **0** | **0** | 纯 Node `.rfa1` 编码/解码/CLI 测试 |
| `test/runtime-adapter/`（M81） | `node --test test/runtime-adapter/*.test.mjs` | **21** | **21** | **0** | **0** | 纯 Node AIR1 编译/校验/解码→M20 `InstanceStore` 桥 |
| `test/runtime-l1/`（M91） | `node --test test/runtime-l1/*.test.mjs` | **13** | **13** | **0** | **0** | 纯 Node 固定外框 L1 准入与行数/宽度回退测试 |
| `test/runtime-dirty-perf/`（M94） | `node --test test/runtime-dirty-perf/*.test.mjs` | **7** | **7** | **0** | **0** | 纯 Node DirtyTracker 增量缓存一致性与线性工作量测试 |
| `test/runtime/`（M20 等） | `node --test test/runtime/*.test.mjs` | **37** | **37** | **0** | **0** | 纯 Node 保留态运行时核心回归 |
| `test/dom-bridge/`（M36+M77） | `node --test test/dom-bridge/*.test.mjs` | **111** | **111** | **0** | **0** | 纯 Node DOM 桥测试（含外部基线集成文件，在本机基线存在下 0 skip） |
| `test/dom-bridge` M77 专项 | `node --test test/dom-bridge/textonly-fastpath.test.mjs test/dom-bridge/textonly-fastpath-regressions.test.mjs` | **23** | **23** | **0** | **0** | 纯 Node textOnly/emptyClear 快路径与 R1 回归 |
| `test/wx-package-gate/`（M85） | `node --test test/wx-package-gate/*.test.mjs` | **39** | **39** | **0** | **0** | 纯 Node 包体门/zip 测试 + 真实 `games/*/site` 只读目录遍历（无浏览器） |
| `test/safety-audit/`（M86） | `node --test test/safety-audit/*.test.mjs` | **45** | **45** | **0** | **0** | **离线单测**（CLI 解析/静态服务/汇总判定/轨迹结构/R1 回归），**未启动浏览器巡检** |
| `test/remote-verify/`（M84） | `node --test test/remote-verify/*.test.mjs` | **13** | **13** | **0** | **0** | 离线单测（bundle 过滤、脱敏、参数与路径校验），非重跑远端浏览器 |
| `test/text-pixel-gate/`（M90） | `node --test test/text-pixel-gate/*.test.mjs` | **19** | **19** | **0** | **0** | 离线单测（槽几何/静态服务/报告校验），**非重跑浏览器像素门** |
| `test/bench-baseline/`（M34+M83） | `node --test test/bench-baseline/*.test.mjs` | **23** | **23** | **0** | **0** | 纯 Node 基线脚本参数/报告与 M83 探针方法测试 |
| `test/css-state-compiler/`（M66/M92） | `node --test test/css-state-compiler/*.test.mjs` | **40** | **40** | **0** | **0** | 纯 Node CSS 编译器与 P1-3 best-of-5 回归测试 |
| `test/ms1/` | `node --test test/ms1/*.test.mjs` | **10** | **10** | **0** | **0** | 纯 Node MS1 组装测试（含 M71 内核集成实跑非 skip，M93 更新场景 B 断言后仍 10 项全过） |
| 全量 `npm test`（带两个外部根） | `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games npm test` | 1530 | 1530 | 0 | 0 | **本任务提交前前台独占实跑**（纯 Node，无浏览器）；早期 `142a554` 历史快照为 1214/1214/0/0，不可混作当前总数 |

`test/ms1` 与 `test/kernel`（无外部变量）补充实测见下方具体命令输出复核（`test/ms1`：**tests 10 / pass 10 / fail 0 / skipped 0**；`test/kernel` 无外部变量：**tests 24 / pass 24 / fail 0 / skipped 0**）。

### 14.2 M76（merge `16e6763`）· ADR-022 与 MS1 正式报告收口回填

- **来源与合入状态**：任务 **M76**，merge commit **`16e6763`**（完整 `16e6763...` 以 `git show 16e6763` 为准；其 parents 为 `142a5540bd78e26af6e7b5bbdb1f69fdf5039cfa` 与分支头 **`90b9599a6273371c2decfdec261c244ecc05cf63`**）。**已合入 `tower-base-20261224`**（旧文档「评审中」已作废）。
- **关键路径**：`docs/DECISIONS.md`（ADR-022）、`reports/ms1/ms1-audit-results.json`、`reports/ms1/MS1-AUDIT-REPORT.md`、`test/css-state-compiler/r1-review-regression.test.mjs`（M76 先做了一段 best-of-5 与 `test/smoke.test.mjs` 文档锚点调整）。
- **落盘报告 JSON 实测数字**（本任务用 Node 直接读取当前 `reports/ms1/ms1-audit-results.json`）：
  - `schemaVersion="audit-ms1-audit-1"`、`mission="M73"`、`executionMode="pure-node-no-browser"`；`summary`：`gate1Status="pass"`、`gate2Status="pass"`、`gate3Status="pass"`、`gate4Status="evidence-collected-with-scope-limits"`、`gate5Status="open-items-documented"`、`gate6Status="pass"`、`m34WindowValid=false`、`m71MergedInCheckout=true`、`ms1DataFlowScenariosPass=true`。
  - 闸 1：`runtimeSrcScannedFileCount=84`、`runtimeSrcNodeImportCount=0`、`cratesWasmCount=2`、`trackedTargetPathCount=0`、`trackedFontBinaryCount=0`（**这是 `142a554` 时点的 84 文件快照**；`294d0bc` 实测 `src/` 已为 **91 个 `.mjs`**、0 个 `node:` 导入）。
  - 闸 2：`crateTestsRun`：`fileCount=8`、`totalTests=33`、`totalPass=33`、`totalFail=0`、`totalSkipped=0`、`allExitZero=true`（kernel 6 文件 24 项 + `font-shaper` 7 项 + `rust-kernel-integration` 2 项）。
  - 闸 6：`unexpectedCount=0`。M34 在闸 5 中仍为 `m34WindowValidActual=false`（`formalAttemptsWindowValidTrue=0`）。
- **验证层级与边界**：纯 Node 工程自检报告 + Git 文件树证据。闸 3 为 `l2Mode=real-lk2`（外部基线 LK2 wasm + M48 bridge，GL 为 mock），不证明自有内核在浏览器 `mountIR` 或 M1/M2 硬门通过；M34 `windowValid=false` 原样保留。

### 14.3 M84（merge `fc12520`）· 远端 Linux Node 与 Chromium 自有内核/字体验证

- **来源与合入状态**：任务 **M84**，merge **`fc12520`**（分支提交 `efac5b0`），**已合入**。
- **关键路径（均在 git tree）**：
  - 落盘报告：**`reports/remote-verify/linux-chromium-results.json`**（1,323 行 diff）与 **`reports/remote-verify/REMOTE-VERIFY-REPORT.md`**；
  - 工具：`tools/remote-verify/run-remote-verify.mjs`（编排入口）、`remote-runner.mjs`、`browser-check.mjs`、`scenarios.mjs`、`static-server.mjs`、`browser-fixture.html`、`lib/common.mjs`；
  - 离线测试：`test/remote-verify/remote-verify.test.mjs`（本任务实跑 **13 pass / 0 fail / 0 skip**）。
- **环境与落盘 JSON 字段实测值**（本任务用 Node 读 `linux-chromium-results.json`）：
  - 顶层 `mission` 对应 M84，`gitCommit = "901e7fafb6041b21a0a0567bf6b5fabc43cd2639"`（本地基础提交），`generatedAt = "2026-12-24T18:39:42.553Z"`，**`overallPass: true`**。
  - 远端环境（`environment` 与报告 §1）：`audit-tencent` Ubuntu 24.04.4 LTS（kernel `6.8.0-138-generic` x64），4 核 / 7.51 GiB，Node `v22.14.0`，未安装 cargo（直接测已提交 `dist/*.wasm`：布局 **677,514 B**、字体 **105,858 B**），Chromium **`140.0.7339.16`**（Playwright 1.55.0，args `['--no-sandbox']`）。
  - **远端独立 clone 无外部基线的 `npm test`**（JSON `npmTest`）：`exitCode=1`，`summary` = **tests `1227`、pass `1147`、fail `1`、skipped `79`**、cancelled `0`、todo `0`（duration `19627.9ms`）。唯一失败：`test/kernel/r2-regression.test.mjs` 的 `P1-2(3): Delta tag (span->br) and firstLine updates match Full and baseline LK2` 报 `baseline root required`（当时 `:436` 有 `assert.ok(root, 'baseline root required')`）。**注意：此 JSON 原样留档未改，该失败是当时真实历史结果**（后续 M87 已修复，见 §14.4）。
  - **Linux Node 自包含直测 wasm**（`nodeSelfContained`）：自有布局内核 flex / grid / 中文多行文本 3 组 `mountTree` 盒几何非零合理（`allNonZeroOk=true`），100 次文本+样式 `updateDelta` 非 OK 次数 **0**、与 Clean Full 最大误差 **0 px**（逐位一致），输入缓冲容量首末均 **384 B**，大文本使内存总线 `2,097,152 B → 5,373,952 B` 扩容后误差仍 **0 px**，`dispose` 正常释放；`FontShaper` 对 3 个真实系统字体（`DejaVuSans.ttf`、`NotoSansCJK-Regular.ttc` faceIndex 2、`LiberationSans-Regular.ttf`）`openFont` 成功 **3/3**。
  - **Linux Chromium 页面内实测**（`browser`）：`ok=true`、`pageErrorCount=0`、`consoleErrorCount=0`；`instantiateStreaming` 成功（MIME `application/wasm`）且原生 `TextEncoder` 可用；页面内 100 次 `updateDelta` 非 OK **0**、RESYNC **0**、与 Clean Full 误差 **0 px**；大文本使页面内存从 `1,310,720 B` → `2,097,152 B` → `9,043,968 B`（`memory.grow` 后无 detached 视图异常）。
  - **跨环境确定性**（`crossEnvironment`，`crossEnvironmentAllBitExact=true`）：`flex-row-chinese-mixed`（比较 60 个浮点）、`grid-template-three-columns`（60 个）、`multi-line-chinese-wrap`（20 个）、`delta100After100Deltas`（70 个）四组 `maxAbsError` 全为 **0**、`bitExact=true`。
  - **字体度量对拍**（`browser.result.fonts` 与报告 §4）：DejaVuSans 与 LiberationSans 全部整串样本与 Chromium `measureText` 误差 **0 px**（`stringAdvanceError.max=0`）；`NotoSansCJK-Regular.ttc`（faceIndex=2）单字符平均/最大误差 **0/0 px**、整串平均/最大误差 **0.0006 / 0.0009 px**（报告 §4 表值，最大单样本 `464` vs `464.001` px）；3 款字体 5 组换行样本内核 `lineCount` 折算行高与 DOM `offsetHeight` 行数 **5/5 一致**。
- **验证层级与未覆盖边界**：远端固定 Chromium 的**功能/数值确定性验证**，不是 `windowValid=true` 性能计时窗；页面只 import 了 `kernel/session.mjs` 与 `src/font-shaper-rs/index.mjs` 直接测内核和 shaper，**不是浏览器 `mountIR` 端到端组装像素/冷挂载验收**；其报告的独立 clone `npm test` 1 fail 是 M87 前历史事实。

### 14.4 M87（merge `e76df34`）· 跨平台硬编码路径清理与 kernel 测试自包含

- **来源与合入状态**：任务 **M87**，merge **`e76df34`**（提交 `25c6dff test(audit): remove hardcoded D drive baseline paths and self-contain kernel checks`），**已合入**。
- **关键路径与改动事实【代码实证（`git show 25c6dff`）】**：改动 6 个测试/辅助文件（0 个 `src/` 运行时改动）：`test/kernel/{baseline-equivalence,r2-regression,r3-regression,r4-regression}.test.mjs`、`test/layout-l2/helpers.mjs`、`test/repro/runner-unit.test.mjs`。
  - 移除 `test/kernel/r2-regression.test.mjs` 等处硬编码的 `'D:/Projects2027/lowpoly-game/typora-wt-audit'` 回退路径，改为基于 `AUDIT_TYPORA_ROOT` 与相对/`git-common-dir` 候选目录查找 `layout-kernel/dist/layout_kernel.wasm`；
  - `P1-2(3)` 不再 `assert.ok(root, 'baseline root required')`，改为 `baseWasm = root ? readFileSync(...) : null`：始终用自有 `audit_layout_kernel.wasm` 验证 `tag: 'span' -> 'br'` Delta 使后续兄弟节点换行（`s2YDelta > s2BeforeY`）且 `ownFullDiff.err <= 0.05`，仅在 `if (baseWasm)` 存在时才追加外部基线 LK2 对照。
- **实测验证（本任务在 `294d0bc` 实跑）**：**不设 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`** 运行 `node --test test/kernel/*.test.mjs` → **tests 24 / pass 24 / fail 0 / skipped 0**（证明 M84 暴露的「无外部基线强制 assert 失败」已消除）。
- **未覆盖边界**：① 这是纯 Node 测试自包含修复，不是浏览器/性能证据；② 工具代码里的硬编码绝对路径**未全部清除**——例如 `tools/bench-baseline/probe.mjs` 的 `KERNEL_PROBE_ASSET_PATHS`（`typora-wt-layout/out/...`、`typora-perf/out/...`）和 `tools/safety-audit/run-safety-audit.mjs` 的部分默认提示字符串仍存在本机绝对路径（已用 `tower.finding` 或列入方向 5 跟进范围）。

### 14.5 M85（merge `0ddb4f5`）· wx fail 级包体大小门与纯 Node zip 读取

- **来源与合入状态**：任务 **M85**，merge **`0ddb4f5`**（功能提交 `7eea29c` + 安全修复 `8f47b38 fix(audit): close zip dir-attribute size-gate bypass and support zero-byte deflate files`），**已合入**。
- **关键路径与落盘状态**：`tools/wx-package-gate/package-gate.mjs`（1,147 行）、`zip-reader.mjs`（475 行）、`check-wx-package.mjs`（164 行 CLI）；`test/wx-package-gate/{cli,package-gate,zip,real-smoke}.test.mjs`。**未落盘报告 JSON/MD**：`reports/` 下无 `wx-package-gate` 目录，工具按需输出检查结果到 stdout 或指定输出位置。
- **硬门常量【代码实证（`package-gate.mjs:19-28`）】**：`MiB = 1024*1024`；`DEFAULT_LIMITS`：`mainBytes = 4*MiB`（**4,194,304 B**）、`totalBytes = 30*MiB`（**31,457,280 B**）、`subpackageBytes = 4*MiB`（**普通分包为 audit 自加严工程预算**，超 4 MiB 默认判 fail，豁免须事先由 Chief/用户记入 ADR）、`independentSubpackageBytes = 4*MiB`；`mainHeadroomWarningBytes = Math.floor(3.8*MiB)`（仅 warn 提示余量不足 5%，不判 fail）。`DEFAULT_TOP_FILES_LIMIT = 20`，JS 扫描字节上限默认 4 MiB。
- **本任务实测验证（纯 Node，0 浏览器）**：
  - `node --test test/wx-package-gate/*.test.mjs`（带 `AUDIT_GAMES_ROOT`）：**tests 39 / pass 39 / fail 0 / skipped 0**。覆盖 zip 中央目录/目录属性绕过拒绝、零字节 deflate 文件、多分包/独立分包分类统计、CLI 退出码（pass=0 / fail=1）与真实目录字节守恒。
  - `real-smoke.test.mjs` TAP diagnostic 实读 5 个真实 `D:/Projects2027/lowpoly-game/games/<id>/site` 目录（注意：是 **Web `site/` 构建目录**不是打包后的 wx 包）：
    - `clash-royale`：**2,599,932 B**（63 文件）→ `pass=true`、`mainOverBy=0`（最大文件 `demo/game.js` 1,282,735 B）；
    - `boxhead`：**1,682,313 B**（63 文件）→ `pass=true`（最大文件 `demo/game-demo.js` 1,183,376 B）；
    - `brick-breaker`：**188,656 B**（4 文件）→ `pass=true`（`game.js` 144,804 B）；
    - `sheep-sheep`：**1,160,750 B**（6 文件）→ `pass=true`（`game.js` 1,117,883 B）；
    - `switch-lab`：**5,385,453 B**（603 文件）→ **`pass=false`、`mainOverBy=1,191,149`**（超 4 MiB 主包硬限，证明 fail 门有牙；`switch-lab` 按根 AGENTS 本就列入微信合集默认排除 `COLLECTION_EXCLUDE`）。
- **验证层级与未覆盖边界**：纯 Node 静态目录/zip 字节门工具。不能据此宣称微信小游戏包体已验收（未构建真 wx 分包、未跑微信开发者工具模拟器、未做真机测试），更不能据此宣称 M3 四层证据达成。

### 14.6 M81（merge `9b90782`）· M27 AIR1 loader → M20 InstanceStore 桥

- **来源与合入状态**：任务 **M81**，merge **`9b90782`**（提交 `acd4c52` + `0cd1001 fix(audit): bind u32 text slot content to AIR1 slot byteOffset by default`），**已合入**。
- **关键路径**：`src/runtime/air1-runtime-bridge.mjs`（1,367 行新增，纯 ESM browser-safe，无 `node:` 导入、无 `TextEncoder/Decoder` 强依赖）与 `test/runtime-adapter/air1-runtime-bridge.test.mjs`（1,238 行）。`src/runtime/` 目录文件数因此由 7 变为 **8**。**未落盘单独报告 JSON/MD**（证据在代码与单测断言中）。
- **接口与坐标映射【代码实证】**：导出 `AIR1_BRIDGE_VERSION='air1-m20-runtime-bridge-v1'`、`adaptAir1TemplateForRuntime`、`buildRuntimeTemplatesFromAir1`、`materializeRuntimeStateOps`、`deriveAir1TemplateId`（源码名 `deriveAir1RuntimeTemplateId`）/`deriveAir1ComponentShapeKey` 等。核心解决 **AIR1 per-pool `byteOffset`**（相对各自 f32/u32/u16/u8 池）与 **M20 `regions[type].base + offset` / region-local `field.byteOffset`** 两套坐标约定不一致的问题：direct `SET_F32/SET_U32` 用 region-local 偏移，`APPLY_STATE_PATCH` 用 `blockOffset`；无法映射的槽显式记入 `descriptor.unmappedSlots`（支持 `unmappedPolicy: 'record'|'omit'|'error'`），绝不伪造偏移。
- **测试断言中的精确统计（源码核对 + 本任务实跑 `test/runtime-adapter` 21/21 pass / 0 fail / 0 skip）**：
  - 对仓库 **9 个受版本管理的 `.air1` 文件**（4 个 `compiled-ir/bin/*.air1` + 5 个 `lk2-prebake/bin/*.air1`，含合并包）逐一 `validateAir1Bytes`（M67）→ 桥接 → `register` → `mountInstance` → 校验 `defaultBytes` 与映射槽偏移，全部通过：合计 **`sumTemplates=135`、`sumSlots=204`、`sumMapped=198`、`sumDirectMount=129`**（注意 `sumTemplates=135` 与 `sumSlots=204` 是 **9 个包累加**口径，含重复游戏模板在不同包中的出现，不是去重后的模板数）。
  - `compiled-ir/bin/clash-royale.air1` 明细：`syntheticTemplateCount=11`、`mappedSlotCount=27`、`unmappedSlotCount=1`、`nonIsolatedTextSlotCount=17`、**`l1TextSlotCount=0`**（11 个模板全部带 `synthetic-layout-v1` 警告标记，非真实绘制偏移产物）。
  - `lk2-prebake/bin/clash-royale.air1` 明细：`syntheticTemplateCount=0`、`mappedSlotCount=27`、`unmappedSlotCount=1`，槽类型计数 `{ text: 17, progress: 1, image: 3, state: 2, visibility: 4 }`；进度/可见性槽 L1 可写，无 `statePatch` 的 state 槽返回 `tier=2 state-patch-missing`，非 `intrinsicWidthIsolation` 的文本槽返回 **tier 2**。
  - u32-only text 槽（如 `compiled-ir` 的 `u32@4`/`u32@0`）：默认把文本 `contentId` 绑定到各自 AIR1 `byteOffset`（R1 回归测试覆盖逆序 u32 槽不串写），派生 f32 自然宽字段而不改动 `defaultBytes`；**只有显式 `intrinsicWidthIsolation=true`** 时 L1 `updateTextSlot` 才准入，且 L1 写入的宽度写入派生的 f32 宽度槽而非内容 u32 槽。
- **验证层级与未覆盖边界**：纯 Node 运行时数据桥。它把 AIR1 描述符适配成 M20 模板，但**不生成真实 CSS 绘制矩形/字距像素**，对 `compiled-ir` 初始合成偏移包明确打 `synthetic-layout-v1` 标记且不直接放行文本 L1；未在浏览器 `mountIR` 全链路或 M2 Chrome P0 对拍中验收。

### 14.7 M92（merge `75c7a20`，及 M76 内同文件初修）· CSS 编译器性能测试 flaky 治理

- **来源与合入状态**：任务 **M92**，merge **`75c7a20`**（提交 `90fc794 test(audit/css-state-compiler): best-of-5 all P1-3 perf segments without in-loop asserts`），**已合入**。前置部分修复在 **M76**（merge `16e6763`）中已先做一段 best-of-5。
- **关键路径与改动事实【代码实证（`git show 90fc794`）】**：仅改 `test/css-state-compiler/r1-review-regression.test.mjs`（0 个编译器源码文件改动）。
  - 把 P1-3 三段性能测试（`N=40/k=8` 最坏选择器 100 次 `evaluate`、`prevSiblings` 50 个兄弟节点场景、subject 不匹配 `fail-fast` 1000 次场景）统一改为：先预热（前 20 次断言正确），再跑 **5 批**、每批内只累加 `sink += compiled.evaluate(...) !== false ? 1 : 0`（**不在计时循环内调 `assert.equal`**，避免断言开销混入被测时间），循环外用 `assert.equal(sink, 0)` 断言逻辑正确性，取 **best-of-5 最小批耗时**。
  - **阈值原样未放宽**：第一段 `bestAvgMs < 2`（ms）且 `bestElapsedMs < 200`（ms）；第二段 `bestT2AvgMs < 2` 且 `bestT2ElapsedMs < 200`；第三段 fail-fast `bestT3AvgMs < 0.1`（ms）且 `bestT3ElapsedMs < 100`（ms）。
- **本任务实测**：`node --test test/css-state-compiler/*.test.mjs`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）→ **tests 40 / pass 40 / fail 0 / skipped 0**。
- **验证层级与边界**：纯 Node 单测稳定性治理（消除并发负载下循环内断言造成的时间尖刺假红），不证明任何 M1/M2 浏览器性能硬门。

### 14.8 M77（merge `82dafdf`）· DOM 桥 innerHTML `textOnly` / `emptyClear` 快路径

- **来源与合入状态**：任务 **M77**，merge **`82dafdf`**（提交 `287cdce` + R1 修复 `782f190 fix(audit-dom-bridge): address M77 R1 review P1/P2 textOnly and L1 paint semantics`），**已合入**。
- **关键路径**：`src/dom-bridge/innerhtml-bridge.mjs`（修改 +877/-15 行）、`test/dom-bridge/textonly-fastpath.test.mjs`（1,023 行）、`test/dom-bridge/textonly-fastpath-regressions.test.mjs`（551 行）。无入库报告 JSON/MD。
- **实现语义【代码实证（`innerhtml-bridge.mjs:23-27,134-144,2061-2372`）】**：
  - `describeInnerHTMLInput` 在进入骨架指纹查询、HTML 解析与 `reconcile` 之前识别两类输入：
    - **`emptyClear`**：严格 `input === ''`（**纯空白如 `'   '` 不是 `emptyClear`**，按 Chrome 规则保留 Text 节点走常规路径）；
    - **`textOnly`**：字符串不含 `<` 且不含 `&`（除非调用方传 `callOptions.trustedPlainText === true` 声明 `&` 已解码；`\r` 按 HTML input stream 规则归一为 `\n`）。
  - 命中后 `handled: true`、`shortCircuited` 语义明确，非短路结构化写入保持 `kind: 'reconcile'`、`shortCircuited: false`；同值 `textOnly` 写记录 `sameValueNoop`，`emptyClear` 在同空渲染态下记录 `sameRenderedSuppressed`，L1 文本直写分支（`:2120` `canTryL1`）满足条件时保持 tier 1 语义；`makeInnerHTMLInterceptor` 暴露 `fastPathStats.textOnly` / `fastPathStats.emptyClear` 计数器。
- **本任务实测**：`node --test test/dom-bridge/textonly-fastpath.test.mjs test/dom-bridge/textonly-fastpath-regressions.test.mjs` → **tests 23 / pass 23 / fail 0 / skipped 0**；完整 `test/dom-bridge/*.test.mjs` → **111 pass / 0 fail / 0 skip**。
- **验证层级与未覆盖边界**：纯 Node DOM 桥单测（用测试用 DOM/adapter 桩验证操作与计数）。**未在真游戏 Chrome 双跑 P0 100% 中验证**，也未在 `windowValid=true` 正式窗测量 `textOnly`/`emptyClear` 相比 M0b 原版写入的端到端 `frameMs` 收益（M0b 采样仅显示 boxhead `innerHTML` 中 `textOnly=70`、`emptyClear=10` 的高占比【历史采样事实】，收益不可直接按次数折算成毫秒）。

### 14.9 M86（merge `2d30d3b`）· 9 款游戏 `pageerror` / 崩溃 / 白屏安全巡检工具

- **来源与合入状态**：任务 **M86**，merge **`2d30d3b`**（提交 `30e940d` + 加固 `d123b0b fix(audit): harden fruit-ninja pause timing and console 404 merging for safety audit`），**已合入**。
- **关键路径与落盘状态**：`tools/safety-audit/run-safety-audit.mjs`（1,944 行 CLI 主入口）、`page-checks.mjs`（746 行）、`trajectories.mjs`（291 行）；`test/safety-audit/` 5 个测试文件（`cli`、`r1-review-regressions`、`static-server`、`summary-and-page-checks`、`trajectories`）。**未落盘正式巡检报告**：`reports/` 下无 `safety-audit` 目录；工具默认 `--out` 为 gitignored 的 `audit/out/safety-audit/`（写 `safety-audit-results.json` 与对应中文 MD），并在 `validateOutDir` 中**硬性拒绝**把 `--out` 指向游戏源码目录、`games/` 或已提交 `reports/`。
- **硬门判定与计数口径【代码实证（`HELP_TEXT` 与 `trajectories.mjs:26`）】**：
  - 默认巡检 **9 款**（`GAME_IDS`）：`boxhead`、`metro-dash`、`fruit-ninja`、`brick-breaker`、`crossy-road`、`clash-royale`、`flippy-knife`、`sheep-sheep`、`random-dice`（不含工具页 `switch-lab`）。
  - 每款 `game.pass` 判定：`pageErrors === 0`、`crashes === 0`、**无白屏**且**巡检轨迹步骤全部完成**；全部目标游戏 `pass=true` 才 `exit 0`（`--games` 显式子集会在报告标 `partialSelection=true`）。
  - 四源交叉计数：`windowErrorEvents`、`unhandledRejections`、`pageErrors`、`crashes` 均写入报告（`window 'error'` 与 `unhandledrejection` 用于交叉核对）；`consoleErrors`（含 `favicon.ico` 404）单独统计并单列 favicon 类数量，**不混入 `pageErrors` 也不隐瞒**（`d123b0b` 专门加固了 fruit-ninja 暂停时序与 console 404 合并逻辑）。
  - 入口目标：读取各游戏 `games/<id>/lowpoly.json` 的 `entry` 与轨迹 `entryPath`（默认 `site/index.html`），在内置本地 HTTP 服务（或 `--url-base` 外部服务）下访问 **`games/<id>/site` 原版构建页面**；`--typora-root` / `AUDIT_TYPORA_ROOT` 在此工具中用于**只读 `createRequire` 解析 Playwright 包**（绝不 `npm install`），不是往页面注入 typora 运行时。
- **本任务实测（离线纯 Node）**：`node --test test/safety-audit/*.test.mjs` → **tests 45 / pass 45 / fail 0 / skipped 0**。
- **验证层级与未覆盖边界（红线）**：① 45/45 是**离线单测**（参数解析、静态文件服务器、结果汇总规则、轨迹定义结构与 R1 审查回归），**不是 9 款游戏在浏览器里跑过且 `pageerror=0` 的证据**；② 工具默认巡检的是原版 `site/` 页面安全基线，**不能证明 audit IR 接入臂 9 款 `pageerror=0`**；③ 本任务 scope 禁止浏览器，故未执行 `run-safety-audit.mjs` 的真实浏览器轨迹。

### 14.10 M91（merge `7a49e7e`）· M20 `updateTextSlot` 固定外框 L1 准入与真实 advance

- **来源与合入状态**：任务 **M91**，merge **`7a49e7e`**（提交 `e9a4426` + R1 修复 `de60ef4 fix(audit-runtime): static text frame field ownership and per-runtime config scope`），**已合入**。
- **关键路径**：`src/runtime/slots-update.mjs`（+245 行改动）、`test/runtime-l1/text-slot-real-advances.test.mjs`（851 行新增）。无入库报告 JSON/MD。
- **实现契约【代码实证（提交说明与 `slots-update.mjs:53-174`）】**：
  - **默认语义不变**：未开启固定外框配置时，`updateTextSlot` 仍要求自然宽 `width === f32[fieldIndex]`，不一致则按 `width-changed` 回退 L2，L1 通过时把自然宽写入 `fieldIndex`（不会静默改变现有调用方行为）。
  - **opt-in 固定外框模式**：通过 descriptor 槽配置、runtime 选项或单次调用选项传入 `fixedFrameWidth`（数值上限或 `true`）、`frameWidthFieldName`、`widthTolerancePx` 启用。`fixedFrameWidth === true`（或仅给 `widthTolerancePx`）或配 `frameWidthFieldName` 时主字段代表外框宽、**L1 直写绝不覆盖外框字段**；数值 `fixedFrameWidth`（无 `frameWidthFieldName`）仅作准入上限，主字段仍写自然宽。
  - 准入要求自然宽 `<= frameWidth + widthTolerancePx`（`frameWidth = fixedFrameWidth` 数值或当前框字段值）且行数不超过 `fixedLineCount`；超宽回退 L2 原因 `width-exceeds-frame`、超行回退 `line-count-changed`；R1 修复把「主字段是否外框字段」改为**纯静态声明决定**（不随运行期字段值翻转写操作）、合并优先级固定为 **`opts > runtime options > slot config`**、slot 配置移入 `createRuntime` 闭包（去掉跨 runtime 共享 registry 时模块级 WeakMap 泄漏）、非整数/非正/非有限 `provider lineCount`（含 Infinity/NaN）回退 `line-count-invalid`。
- **本任务实测**：`node --test test/runtime-l1/*.test.mjs`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）→ **tests 13 / pass 13 / fail 0 / skipped 0**。
- **验证层级与边界**：纯 Node `updateTextSlot` 准入与回退逻辑验证（需要外部注入真实 advance provider / lineCount provider 才能发挥真实 advance 效果）。**不是浏览器 `windowValid=true` 正式窗 L1 计时（≤0.05ms），也不是 Chrome 视觉盒/像素验收**。

### 14.11 M94（merge `0009cae`）· `DirtyTracker` 增量脏区间合并缓存

- **来源与合入状态**：任务 **M94**，merge **`0009cae`**（提交 `60b44f0 perf(audit): incremental dirty range merge cache in DirtyTracker`），**已合入**。
- **关键路径**：`src/runtime/dirty.mjs`（+212 行）、`src/ir/slots.mjs`（改动 81 行）与 `test/runtime-dirty-perf/dirty-tracker-incremental.test.mjs`（496 行新增）。无入库报告 JSON/MD。
- **实现机制【代码实证（`dirty.mjs:129-245`）】**：`DirtyTracker` 新增 `_mergedCache`、`_cachedRawCount`、`_cachedRawArray`、`_mergeWorkCount`、`_mergeBatchCount`（及只读 getter `mergeWorkTotal`、`mergeBatchTotal`）。当 `fieldRanges` 数组引用未变且只是尾部追加（`rawLength >= cachedCount`）时，只对**新增区间做合并**再与已缓存的 disjoint 有序区间做线性归并（`insertDisjointMany` / `mergeTwoSortedDisjoint`），不再每次从第 0 个元素全量重排；数组引用被替换或长度回缩（清脏/reset）时回退一次性 `mergeDirtyRanges` 重建缓存。`src/ir/slots.mjs` 的 `mergeDirtyRanges` 同步配合导出可复用的区间规范化/合并逻辑。
- **测试断言中的精确数字（`test/runtime-dirty-perf` 源码核对 + 本任务实跑 **7 pass / 0 fail / 0 skip**）**：
  - **oracle 一致性**：与独立朴素 `mergeDirtyRanges` 在格式/顺序/相邻/异常输入上全等；**600 组随机 1–200 步序列**增量缓存与朴素全量合并结果完全一致；相邻、重叠、逆序、互不相交插入合并结果与一次性合并全等；非法 snapshot 条目原子抛错且不污染后续合法写入；`InstanceStore` 的 `getDirty`/`takeDirty`/`clearDirty` 语义保持不变。
  - **线性工作量确定性断言**：`writeField N=n` 时 `dt.mergeWorkTotal` 小于线性上界 `linearBound`（测试注释指出朴素全量重扫为平方级 `quadraticNaiveScans`）；3200 次追加下断言 `dt.mergeWorkTotal < 3200 * 32`（即 **`< 102,400`**，对照朴素全量扫描 **`5,128,000`**）；best-of-5 计时断言只要求 `t3200 < t800 * 8` 且均摊每次成本比 `(t3200/3200)/(t200/200) < 6`（宽松的抗噪声非平方退化门，**不是 M1 硬门阈值**）。具体毫秒数在测试运行时动态变化、未落盘到报告 JSON，故本文**不引用具体毫秒值**，只引用上述确定性 `mergeWorkTotal` 断言常量。
- **验证层级与未覆盖边界**：纯 Node 数据结构正确性与算法工作量验证，证明脏区间合并不随写入次数平方膨胀；不等于 GPU 实际上传次数/字节减少比例（映射到 `slotToPack` 与 `scene-assembler` 合并后的 `bufferSubData` 收益须在管线实测），也不是浏览器正式窗计时成绩。

### 14.12 M90（merge `fe09096`）· 远端 Linux 含文字 L1 TextSlot 像素硬门（特定白名单 4 场景）

- **来源与合入状态**：任务 **M90**，merge **`fe09096`**（提交 `88f1717` + R1 修复 `116d020 fix(audit-text-pixel-gate): address M90 R1 review P1 postprocessing safety and pure L1 admission`），**已合入**。
- **关键路径**：
  - 落盘证据：**`reports/text-pixel-gate/text-pixel-gate-results.json`**、`reports/text-pixel-gate/TEXT-PIXEL-GATE-REPORT.md` 以及同目录下 **26 张平铺 PNG**（`evidenceFiles.keptPngs` 长度 **26**，`totalPngBytes = 400,822`，`noFontBinariesInRepo` 校验）；
  - 工具与测试：`tools/text-pixel-gate/`（`run-text-pixel-gate.mjs`、`browser-runner.mjs`、`browser-entry.mjs`、`slot-geometry.mjs`、`report-markdown.mjs`、`static-server.mjs`、`index.html`），`test/text-pixel-gate/{slot-geometry,static-server-and-report}.test.mjs`（本任务离线实跑 **19 pass / 0 fail / 0 skip**）。
- **环境标签与运行参数（直接读 JSON 字段）**：
  - `environmentLabel`：**`"腾讯云 Linux Chromium 固定像素参考环境（/usr/local/bin/audit-with-browser-lock 串行浏览器锁内执行；非 M1 全链路组装正式达标窗）"`**（`summary.nonExclusiveReferenceNote` 同此句）。这是**远端固定像素参考环境**（串行浏览器锁保证远端单 Chromium 不互相干扰，但**不是本机 M1 `windowValid=true` 正式性能/像素达标窗**）。
  - 采集窗口 `2026-12-24T20:07:39.290Z` ～ `20:08:00.619Z`；`runtime`：Node `v22.14.0`、OS `Linux 6.8.0-138-generic x64`、CPU `Intel(R) Xeon(R) Platinum 8255C CPU @ 2.50GHz`（4 核）、Chromium **`140.0.7339.16`**（Playwright `1.55.0`、`pixelmatch 5.3.0`、`pngjs 7.0.0`）；WebGL renderer（`perDpr.dpr1.setupInfo`）为 `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) ...), SwiftShader driver)`（**软件光栅**）。
  - `pageErrors = []`、`consoleErrors = []`（数组长度均 0）；`remoteExecution`：`hostAlias="audit-tencent"`、远端匿名 `git clone --depth 1 https://github.com/Fzcpp/audit.git` 成功后覆盖 tar 快照（`usedGitArchiveFallback=false`）、`remoteDirRemovedAfterRun=true`。
- **阈值与方法（`thresholds`、`method`）**：阈值 `paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`、`boxTolerancePx=0.5`（`tolerance=0.5`、`blobDelta=32`、`edgeGradientDelta=8`、`pixelmatchThreshold=0.12`），直接复用 M57 `tools/golden-compare/compare-metrics.mjs` 的 `evaluateGolden` 等函数，全部显式传 `text: true`、`mode: 'golden'`，并要求 `textRectsCount > 0` 与 `evaluatedInkMassBands > 0`。DPR=2 下把 `textRects`、`line.x/width/baseline` 与 `fontSize` 统一乘 2 转为设备像素后再交给官方函数。三臂对比口径（每场景 3 项 `vsChrome`）：`initialL1VsChromeInitial`、`l1UpdatedVsChromeUpdated`、`coldTargetVsChromeUpdated`。
- **字体与两臂来源（内存字节，零字体文件入库）**：
  - 字体均来自远端系统 `NotoSansCJK-Regular.ttc`（weight 400，`bytesInMemoryOnly = 16,437,340 B`）与 `NotoSansCJK-Bold.ttc`（weight 700，`bytesInMemoryOnly = 17,002,224 B`）的 **faceIndex=2 `Noto Sans CJK SC`**，纯 JS sfnt 抽取器重算 checksum 后在内存中提供；`writtenToRepoDisk=false`，许可证 **SIL Open Font License 1.1**；`fontCoverageChecks` 两条均 `ok:true`（各检查 36 字符、missing 空）。
  - 臂 A：真实 DOM `<div>` + `FontFace` 加载上述 OTF 渲染；黄金 `textRects`/`lines`/baseline 用官方 `golden.mjs` 同构方法在页内 DOM Range 采集。臂 B：同一 `FontFace` 在离屏 canvas 按设备像素 `fontPx * dpr` 白色 `fillText` 光栅裁剪字形位图，advance/pair kern 全部来自 M72 `FontShaper` wasm 解析同一 OTF 字节预烘进表，L1 更新调 **`L1TextSlotPacker`**（`src/text-pack/l1-text-slot.mjs`，输出 128B `TexInstance`），用复用 M58 shader/attribute 布局的内联函数 `renderL1Webgl()` 调 `gl.drawArraysInstanced` 绘制（**不是 `mountIR` 全链路、不是 `TextBatchRenderer` 类实例 `.render()`、未接 L2 布局内核行带输出**）。
- **核心结果（用 Node 遍历 `summary.rows[*].byDpr` 实测汇总）**：
  - `summary` 标志：`scenarioCount=4`、`allPureL1ScenariosAdmittedBothDpr=true`、`allVsChromeTextGatesPassBothDpr=true`、`negativeControlsAllTeethVerified=true`、`measureTextZeroInL1BothDpr=true`。
  - **24/24 `vsChrome` 通过**：4 场景 × 2 DPR × 3 对拍 = **24 项全部 `pass=true`**；24 项 `paint` **全为 0**、`blob` **全为 0**、`maxBoxDeltaPx` **全为 0**；**全 24 项最大 `ink = 0.384491030153969`**（出现在 `timer-l1-step` DPR1 L1 更新后与冷 target 对 Chrome 更新后）、**全 24 项最大 `inkMass = 0.025069448862312216`**（出现在 `timer-l1-step` DPR1 冷挂载 initial 对 Chrome initial）。仅看主口径 `l1UpdatedVsChromeUpdated`（8 项）：8/8 PASS，最大 `ink = 0.384491030153969`、最大 `inkMass = 0.02159305808913381`。
  - 逐场景主口径（`l1UpdatedVsChromeUpdated`）未舍入原值：

| 场景 `id` | DPR1 `ink` / `inkMass` | DPR2 `ink` / `inkMass` | `paint` / `blob` / `maxBoxDeltaPx`（两 DPR） | 每场景槽数 / 纯 L1 准入（两 DPR） |
|---|---|---|---|---|
| `hud-large-digits` | `0.26524340604443175` / `0.02159305808913381` | `0.28712609015989776` / `0.004536564616609007` | 0 / 0 / 0 | 2 槽，`tierCounts {tier1:2,tier2:0,tier3:0}`、`needsLayoutCount=0`、`pureL1Pass=true` |
| `mixed-cn-en-label` | `0.17665225996215858` / `0.00992661534883621` | `0.05834110688180304` / `0.003541965963812954` | 0 / 0 / 0 | 同上 |
| `continuous-multichar` | `0.2196500906515918` / `0.0054019804415164074` | `0.12196507738240552` / `0.012243881087118158` | 0 / 0 / 0 | 同上 |
| `timer-l1-step` | `0.384491030153969` / `0.017680465064894513` | `0.37214621015814153` / `0.004449364066501094` | 0 / 0 / 0 | 2 槽（含 1 槽 `reason: same-value`），`tier1:2`、纯 L1 `pass=true` |

  - **内部自洽 `irVsOld`**：4 场景 × DPR1/2 共 8 项（`irVsOldUpdateVsColdTarget`）全部 `deltaGt4Pixels=0`、`maxDelta=0`、`diffAnyPixels=0`、`pass=true`（证明 L1 增量更新停稳后与直接冷挂载同目标文本的 L1 逐像素全等，**这是 IR 内部两臂一致性，不是对 Chrome 的 `irVsOld`**）。
  - **`FontShaper` Σ(advance+kern) vs Chrome DOM Range 行宽**（`shaperVsDomWidthChecks`，36px / weight 700）：`EPIC 传奇卡牌 12` 差 `-0.012377738952636719 px`（284.472 vs 284.484375）、`3:00` 差 `-0.0018758773803710938 px`、`圣水 8/10` 差 `-0.0041255950927734375 px`。
  - **L1 600 次切换计数（`perDpr.dpr1.l1MeasureTextBurst` / `dpr2`）**：包装范围是全局 `CanvasRenderingContext2D.prototype.measureText` 和 `prototype.fillText`——600 次内 `l1ProtoMeasureDelta=0`、`l1ProtoFillDelta=0`、`atlasRasterCountDeltaDuringBurst=0`、`glTexSubImage2DDuringBurst=0`、`kernelSteps=0`（JSON `kernelScopeNote` 明确说明："`L1TextSlotPacker` L1 slot pack path does not call layout-kernel wasm; kernelSteps is reported by packer result and asserted 0"）；`glDrawCallsTotal=600`（每步 min/max/mean 均为 **1** 次 `drawArraysInstanced`）、`vboUploadBufferSubDataCalls=1269`、`glBufferSubDataCallsDuringBurst=2538`、每步上传均字节 `vboBytesUploadedPerStepMean=283.52`；含渲染提交的每步 JS `p50=0.2ms`、`p95` DPR1 `0.4ms` / DPR2 `0.6ms`（**参考窗读数，不冒充 M1 单槽 ≤0.05ms 无插桩门**）；负对照单次原生 `measureText` 增量 **1**、非定宽测量 580 字符增量 **580** 均按预期计到（`l1MeasureTextZeroPass=true`）。
- **负对照有牙结果（`negativeControls`，`teethVerified` DPR1/DPR2 均 `true`）**：
  - `shift2px`（向右 +2 CSS px 平移）：DPR1 `ink=2.0163574154049853`（>0.5，`reasons:["ink"]`）、`inkMass=0.017680465064894513`；DPR2 `ink=4.037357247952655`（对应 4 设备像素平移）、`inkMass=0.003627404441942206`；两者 `rejected=true`、`passGateAfterInjection=false`。
  - `wrongChar`（`2:58` 漏末位成 `2:5`）：DPR1 `ink=0.3859150800190815`（未超 0.5 但 `inkMass` 超门）、`inkMass=0.3529897927932919`（>0.15）、`textMismatches=1`；DPR2 `ink=0.3774348990226165`、`inkMass=0.33571042794293104`、`textMismatches=1`；`reasons=["ink-mass","text"]`、`rejected=true`。
  - `m57EmptyTextRectsBlindnessProof`：同一张 +2px 偏移图上，传无 `textRects` 的运行时式空表时 `samplesWithEmptyTable=0`、`inkWithEmptyRuntimeStyleTable=0`（复现 M57 恒 0 陷阱）；传真实黄金表 `textRects` 时 `samplesWithRealTable=2`、`inkWithRealGoldenTextRects=2.0163574154049853`（DPR1）/ `4.037357247952655`（DPR2）。
  - `sameDensityDigitSwapDisclosure`（同笔画密度单字替换 `2:58 → 8:58`，**诚实披露项，不计入负对照拒绝失败**）：DPR1 `paint=0`、`blob=0`、`ink=0.4489865119812446`（<0.5）、`inkMass=0.04417389310052244`（<0.15），整体 `summary.pass=false` 但 `reasons=["text"]`（`textMismatches=1`，靠 `compareBoxTree` 文本序列检查拒绝）；DPR2 `ink=0.3154324168139405`、`inkMass=0.05763353639081159` 同理。JSON 自带 `officialMaskingExplanation` 原文明确承认：官方 `computePaintBlob` 在 pixelmatch/blob 前无条件涂白 `textRects`（+1px pad），**若替换字形笔画墨重与质心接近，官方四像素阈值会合法放行，故必须靠 `textMismatches` 校验逐字内容**。源码核对（`slot-geometry.mjs:497`）确认 `pixelPassFour` 字段直接等于 `evaluateTextPixelGateResult` 的 `pass`，而后者汇总了 `evaled.reasons`（含 `evaluateGolden`/`compareBoxTree` 产出的 `text` 原因）以及非空 `textRects`/`evaluatedBands`/盒容差检查——所以此处 `pixelPassFour=false` 正是因为带上了 `text` 原因，**不能把这个 `pixelPassFour` 字段名误读成「仅 `paint`/`blob`/`ink`/`inkMass` 四项」**。
- **L1 白名单边界实证（报告 §4.4 与源码）**：含 `·`（U+00B7）等不在 `pen-run.mjs` `classifyFastPathCodePoint` 白名单内字符时，`penRun` 返回 `fastPath=false`（`reason: non-whitelist-codepoint`），`pack-text-slots.mjs` 因 `!pen.fastPath` 把 `missingAdvance` 置 `true`，进而 `needsLayout = overflow || missingAdvance || missingGlyph` 为 **`true`**，`L1TextSlotPacker.update` 返回 **`tier: 2, needsLayout: true, reason: 'advance-missing'`**——即便 advance 实际已从 `GlyphAtlasTable` 全部命中！这说明：① 外层运行时看到 `needsLayout=true`/`tier=2` 必须走 L2；② M90 主表 4 个场景是**特意选用全部通过白名单准入的字符**才拿到纯 L1 分子，非白名单文本不在该 PASS 覆盖范围内。
- **验证层级与未覆盖边界（一句话铁律）**：**这是特定白名单 4 场景（每场景 2 个文字槽）在远端 Chromium 140 SwiftShader 固定像素参考环境的实测通过证据，不等于 M1 全场景 / 官方游戏 golden / `windowValid=true` 正式窗全过**，也不证明接入了布局内核行带与断行后的完整文字链路。

### 14.13 M78（merge `5ef7425`）· 自有 Rust 内核与 FontShaper 接入 `mountIR`

- **来源与合入状态**：任务 **M78**，merge **`5ef7425`**（功能提交 `e1145c5` + 评审修复 `97237fe`、`b502e9b`），**已合入**。
- **关键路径**：`prototypes/mountir/own-kernel-bridge.mjs`（1,303 行）、`own-kernel-session.mjs`（1,227 行）、`font-metrics-provider.mjs`（467 行），并修改 `prototypes/mountir/mountir.mjs`、`draw-plan.mjs`、`index.html`；工具 `tools/mountir/own-kernel-summary.mjs`、`tools/mountir/run-own-kernel-check.mjs`（纯 Node CLI，**拒绝 `--out` 指向已提交 `reports/` 目录**，且不写 `reports/`）；测试 `test/mountir-kernel/`（6 个 `.test.mjs` + `helpers.mjs`）。**未落盘正式报告 JSON 到 `reports/`**：`reports/mountir/` 下仍是 M35 的旧报告，M78 自检结果由 CLI 输出到 stdout 或调用者 `--out` 指定的 `out/`/临时目录。
- **代码架构【代码实证】**：
  - `own-kernel-bridge.mjs`：`MountIRKernelBridge` 通过 `createAuditKernelSession` 加载自有 `audit_layout_kernel.wasm`；`normalizeKernelStyle` 把 shorthand 样式展开成长hand px 值；`buildLayoutModel`/`modelToMountDescriptor`/`diffModelsForKernel` 把布局模型映射为 `mountTree`/`updateDelta` 描述符，同时提供基线 LK2 `buildLk2OpsBetweenModels` 对拍路径与 `soaToRectMap`/`compareRectMaps`（默认容差 `DEFAULT_TOLERANCE_PX = 0.05`）；`air1ToLayoutNodes` 把 AIR1 节点映射进内核。
  - `own-kernel-session.mjs`：`OwnRustKernelMountController` 管理组件展开树（`expandComponentsToLayoutTree`）与 L1/L2 路由：`isModelNodeStyleL1Eligible`/`isTextNodeL1Eligible` 判断固定 px 宽度与无溢出条件是否满足 L1；定宽 L1 文本更新直接改 `InstanceStore`/槽位与 GPU 脏区间而不调内核，非定宽折行高度变化、flex 兄弟挤压、`width:auto` 样式改动与结构增删路由到 L2 `updateDelta`（`kind='delta'`），并与 Clean Full 及基线 LK2 对拍；维护 slot text、`contentId`、图集 AUX0 与内核模型文本一致（R2/R3 回归覆盖无关样式 patch 不回滚 L1 文本、L1 跳过文本后改 `width:auto` 时先同步最新文本再 reflow）。
  - `font-metrics-provider.mjs`：`createFontShaperTextProvider` / `createTextMeasurementProvider` 支持注入字体 `ArrayBuffer` 与 `audit_font_shaper.wasm` 字节（browser-style byte inputs，无外部路径也可自包含），也支持合成固定 advance 表（`createSyntheticAdvanceTable`）作为无系统字体环境兜底。
  - **默认兼容边界**：`mountir.mjs` 默认 `kernelMode` 保持 M35 旧行为（`mountir-own-rust.test.mjs` 测试名：「`kernelMode` default stays backward-compatible (no kernel bridge attached...)」），只有显式传 `kernelMode: 'own-rust'` 才挂载自有内核控制器。
- **本任务实跑纯 Node CLI（带 `AUDIT_TYPORA_ROOT` 指向只读基线以启用 LK2 对照）**：
  命令：`AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit node tools/mountir/run-own-kernel-check.mjs`（stdout JSON 用 Node 解析，未写任何仓库文件）。
  - `schema = "audit-mountir-own-kernel-check/1"`、`mode = "pure-node-webassembly"`、`browserLaunched = false`、顶层 **`pass = true`**；环境：Node `v24.15.0`、`win32`、自有内核 wasm **677,514 B**、FontShaper wasm **105,858 B**、系统字体只读路径 `C:/Windows/Fonts/arial.ttf`（未复制入库）、基线 LK2 wasm 来自 `AUDIT_TYPORA_ROOT`。
  - **`bridgeScenarios`**（`block-padding-margin` 3 盒、`flex-row-gap` 3 盒、`grid-span-2` 4 盒）：全部 `status=0`、`cleanFullMaxErrPx=0`、`lk2MaxErrPx=0`；`overallCleanFullMaxErrPx=0`、`overallLk2MaxErrPx=0`。
  - **`l1FixedWidth`**：`slotUpdates=600`、`l1AcceptedCount=600`、`jsUpdateDeltaDelta=0`、`wasmAuditStepDelta=0`、`jsMountTreeDelta=0`、`cleanFullAfterL1Ok=true`、`mountKernelVsCleanFullMaxErrPx=0`。
  - **`negativeControls`**：关闭 L1（`l1Disabled`）时 `jsUpdateDeltaDelta=1`、`wasmAuditStepDelta=1`（证明计数器不是假 0）；去掉宽度约束（`widthConstraintRemoved`）返回 **`tier=2`、`kernelRoute="L2-kernel-updateDelta"`**，`wasmAuditStepDelta=1`、`cleanFullMaxErrPx=0`；恢复约束（`widthConstraintRestored`）回到 `tier=1`、增量 0。
  - **`l2NonFixedAndStructure`**：非定宽折行使文本高由 **42 px → 126 px**、后续兄弟节点 `y` 由 **50 px → 134 px**，`l2KernelCalled=true`、`l2UpdateDeltaDelta=1`、`l2AuditStepDelta=1`、`l2KernelKind="delta"`，`flexSqueezeCleanFullMaxErrPx=0`、`flexSqueezeLk2MaxErrPx=0`、`cleanFullWrapOk=true`。
  - **`random100StepSequence`**（`seed=20261224`、`steps=100`：`l1Steps=45`、`l2TextSteps=26`、`structSteps=29`）：`l1KernelCallMax=0`、`l2KernelCallMin=2`（L2 步内核调用非零）、`maxCleanFullErrPx=0`、`maxDrawPlanKernelErrPx=0.0000034570693969726562`（≈`3.46e-6 px`）；`baselineLk2Comparison`：`baselinePresent=true`、`bridgeScenariosMaxErrPx=0`、`random100FinalMaxErrPx=0`。
  - **`disposeCleanup`**：`sessionDisposed=true`、`auditSessionFreeCallsDelta=1`、`hasMountedTreeAfterDispose=false`（会话显式释放，无驻留）。
- **本任务实跑 `test/mountir-kernel/*.test.mjs`**：**tests 27 / pass 27 / fail 0 / skipped 0**（带 `AUDIT_TYPORA_ROOT` 时基线 LK2 对拍非 skip，包含 AIR1 二进制包映射、`setNodeStyles`/`setTextByNodeKey`/`ops` 混合随机 100 步、共享 `kernelSession` 计数不重复与释放等 R2/R3 回归）。
- **验证层级与未覆盖边界**：**纯 Node WebAssembly 布局/槽位/绘制计划数据流证据**（字体度量在 Node 侧来自只读系统字体文件或合成表，不是浏览器内 L2 断行 + 字形光栅全链）。① 未在 Chrome 页面里跑 `kernelMode: 'own-rust'` 的 `windowValid=true` 正式冷挂载 `frameMs ≤20ms` 与 L1 单槽 ≤0.05ms；② 盒核对是与内核 Clean Full / 基线 LK2 比（容差 0.05px），**尚未对 Chrome DOM `getBoundingClientRect` ≤0.5px 全场景验收**；③ 未做该 `mountIR` 接内核模式的 `vsChrome`/`irVsOld` 全场景像素门、GL 四档计数与含 backdrop `drawMs`；④ M35 旧 `reports/mountir/mountir-results.json` 仍是「不接内核、非独占参考窗」历史报告，不可与 M78 混写为同一次浏览器实测。

### 14.14 M93（merge `b31112b`）· 并发敏感计时测试稳定化

- **来源与合入状态**：任务 **M93**，merge **`b31112b`**（分支 3 个提交 `0f42c82`、`d8905ad`、`69b5899`），**已合入**。
- **关键路径与改动事实【代码实证（`git show` 三个提交 diff）】**：仅改 3 个测试文件/测试辅助，不改任何 `src/` 生产代码，也不改 `docs/06` 或工具 `PROTOCOL_POLICY` 的正式硬门：
  1. `test/ms1/integration-assembly.test.mjs`（场景 B）：
     - 保留并加强确定性功能断言：600 次 L1 写入 `l1WritesDelta=600`、`l1TierAcceptedWrites === totalSlotUpdates`（L1 命中率 100%）、`layoutDelta`/`sendDelta`/`kernel_step` 增量全 0；
     - 不再对非干净窗下算出的 `b.m1PerfGateEvaluation.gateSubsetPass` 硬卡 `true`（注释说明 `windowValid=true` 在该子集评估里只是让 M68 规则引擎裁决数值子集的输入，纯 Node 并发测试非干净窗），改为断言 `b.timing.hardGateSlotJsMs === 0.05`（**正式硬门 0.05ms 常量保持不变**，明确只在 `windowValid=true` 干净浏览器窗裁决），并另跑独立预热（5 批预热 + 7 批 `refK=100` 纯槽更新批）取 `bestOf7SlotJsMs < 0.1`（**0.1ms 抗 CPU 竞争参考上限**，与正式 0.05ms 门分开）。
  2. `test/repro/helpers-mini-dom.mjs`（mini-DOM 的 `ResizeObserver` 与 `MutationObserver` 测试模拟）：让 `ResizeObserver` 对新 observe 目标按规范排队初始尺寸回调，把 `MutationObserver` 记录投递从定时器改为 **microtask checkpoint 投递**（`d8905ad`），消除定时器调度抖动导致的跨测试顺序偶发漏记录/多记录。
  3. `test/kernel/r2-regression.test.mjs`（P2-2 10k insert/remove churn + 10k SetText churn 后的开关样式微基准）：
     - 改为预构造 `switchPatches`（width `80px`/`100px`）避免每次循环拼模板字符串，取 **best-of-7 批均值**（`measureSwitchMsBest(500, 7)`），同时保留 `cleanRawMeanMs`/`afterRawMeanMs` 在 diagnostic 中披露；
     - `69b5899` 把预热从 20 次扩大到 `Math.max(500, iterations)`（即 ≥500 次），使 JIT/GC 进入稳态后再测 churn 前后比值，避免前几个计时批次受到分配压力污染。
- **本任务实测**：`test/ms1/*.test.mjs` 与 `test/kernel/*.test.mjs`（带与不带 `AUDIT_TYPORA_ROOT` 两种情形）均 0 fail（精确 pass/skip 数见 §14.1 汇总表）；`test/repro` 包含在全量 `npm test` 中一并验证。
- **验证层级与边界（重要口径声明）**：这是**纯 Node 测试 harness 稳定性治理**，目的是消除无关并发负载下的 flaky 误报。它**没有放宽任何里程碑硬门**（M1 正式单槽 0.05ms 门、M0b/M1 `windowValid` 判定阈值全部原值保留），同时意味着：测试里出现的 `bestOf7 < 0.1ms` 或 `churn` 比值断言**只能当作抗干扰测试稳定性阈值引用，绝不能写成「正式 M1 L1 ≤0.05ms 硬门已达标」**。

### 14.15 M79（merge `48c0ab2`）· Rust `FontShaper` 桥接 L1 `advanceProvider`、`TextBundle` 与 `sfnt` 信息读取

- **来源与合入状态**：任务 **M79**，merge **`48c0ab2`**（功能提交 `f3271d0` + R1 修复 `faa110b` + R2 修复 `2f6a382`），**已合入**。
- **关键路径**：`src/font-shaper-rs/l1-bridge.mjs`（1,750 行）、`src/font-shaper-rs/sfnt-info.mjs`（273 行）——因此 `src/font-shaper-rs/` 文件数由 1 增至 **3**（`index.mjs` 原有未删）；测试 `test/font-shaper-rs/l1-bridge.test.mjs`（1,159 行）、`test/font-shaper-rs/ttf-builder.mjs`、`test/text-l1/font-shaper-l1-bridge.test.mjs`（204 行）。无入库报告 JSON/MD。
- **导出与契约【代码实证（源码导出与测试名核对）】**：
  - `l1-bridge.mjs` 导出 `createFontShaperAdvanceProvider`（默认导出）、`measureRun`、`buildTextBundleFromShaper`、`createFontMetricsResolver`、`createFontShaperGlyphProvider` 与 `FontShaperBridgeError`，并原样 re-export `FontShaper`/`FontShaperError`/`loadFontShaper`。
  - 生成的 provider 既可作为整串 `advanceProvider(text, context)` 调用（内部 `measureRun` 得宽度，`intrinsicWidthIsolation === false` 时返回 `NaN` 拒绝 L1），也通过 `advanceResolver`/`perCharAdvanceResolver` 暴露 `(fontKeyId, codePoint)` 逐字接口、`getKerning`/`kerningResolver`（2 参/3 参 kern 契约对齐 `penRun`/`measureSlotText`/`AdvanceCache`）、`measureRun`/`buildTextBundle`/`getFontMetrics`/`forFontSize`/`registerFontForSize`/`dispose` 等方法。
  - **kern 与线高契约（R1/R2 修复锁死）**：R1 修正直接 `kerningResolver`/`toAdvanceResolver` 展开时 `AV` 含 kern 宽度不丢 kern（测试基准 kern 后 `AV` 宽 **21.6px**，裸 `advancesRef`/`advanceProvider` 无 kern 感知时不给假 `tier=1`）；`lineHeight` 支持 CSS 字符串（`1.5`、`150%`、`24px`、`1.5em`）与数值因子（`0 < n < 4` 视为倍数，与 CSS/内核规则一致）；TTC `faceIndex` 覆盖同步切换 `unitsPerEm`/advance/metrics/cmap 且派生视图 `dispose()` 不销毁根 provider 核心；有界共享实例池（50 种字号创建 ≤2 个 wasm 实例/条目）。
  - `sfnt-info.mjs` 导出 `resolveSfntOffset`、`readSfntFaceInfo`、`createSfntGlyphLookup`：纯 JS `DataView` 解析 TTF/TTC（`ttcf`/`OTTO`/`0x00010000`）`cmap` format 4 与 format 12、`head`/`hhea` 表偏移与 family 名，**零 `TextEncoder`/`TextDecoder`、零 `node:` 导入**。
- **本任务实跑测试（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）**：
  - `node --test test/font-shaper-rs/*.test.mjs` → **35 pass / 0 fail / 0 skip**（含原 M72 7 项 + M79 新增 28 项；真实系统字体 `arial.ttf`/`segoeui.ttf`/`msyh.ttc` 测试非 skip，18.8 MB `msyh.ttc` 5 字号外部内存增量断言 `<60MB`）；
  - `node --test test/text-l1/*.test.mjs` → **49 pass / 0 fail / 0 skip**（含 letterSpacing 一致性、`createTextSlotPacker` 用 Rust advance 打包数字串 `measureText=0`/`kernelSteps=0`、M71 `mountTree` 多宽度强制折行 0px 盒差等）。
- **验证层级与未覆盖边界**：纯 Node wasm + JS 度量桥接与缓存测试（`font-shaper-l1-bridge.test.mjs` 静态断言 `src/text-l1` 原有模块未被改动）。provider 自报 `usesStaticPrebaked=false`、`isRuntimeCharCache=true`（属于运行期字级缓存桥，不是离线静态预烘表命中证明）；模型仍是**直接双字形 advance + pair kern**（无 GSUB `liga`、contextual GPOS、mark/ligature 跳过或跨字体自动 fallback），复杂串须由 `missingGlyphPolicy` 或上层 shaping 回退处理；未在浏览器 `windowValid=true` 正式窗测 L1 ≤0.05ms。

### 14.16 M96（merge `ee75ff2`）· 基于 Rust `FontShaper` 的 `.rfa1` 离线 advance/kern 预烘器

- **来源与合入状态**：任务 **M96**，merge **`ee75ff2`**（功能提交 `aabdccc` + R1 修复 `71e21b4 fix(audit): address M96 review R1 (DataView byteOffset, penRun kern contract, flag sort, f32 lineGap)`），**已合入**。
- **关键路径与落盘状态**：新增工具目录 `tools/rust-font-baker/`（因此 `tools/` 总数 +1）：
  - **`tools/rust-font-baker/RFA1-FORMAT.md`**（112 行格式规范文档，位于 `tools/` 下而非 `docs/`，不影响 `docs/` 13 篇白名单）；
  - `bake-rfa1.mjs`（679 行，CLI + `bakeRustFontAdvanceTable`：在 Node 中直接用 `audit_font_shaper.wasm` 烘焙，支持 `--codepoints-from` 读取 M56 manifest 候选码位、`kernScope` 模式与输出 `meta.json`）；
  - `rfa1-encoder.mjs`（387 行，browser-safe 纯 JS 编码器）与 `rfa1-reader.mjs`（545 行，零拷贝 TypedArray 视图读取器）。
  - 测试 `test/rust-font-baker/rfa1.test.mjs`（909 行）。**未落盘报告 JSON/MD**：`reports/` 下无 rfa1 烘焙报告目录，烘焙产物按需写到指定输出目录，不入库。

**格式与模型契约【代码实证（`RFA1-FORMAT.md`）】**：
- **格式**：全小端，固定头 **96 字节**（`RFA1_HEADER_BYTES = 96`，magic `'RFA1'` = `0x52 0x46 0x41 0x31`、version `1`、`faceIndex`、`flags` bit0=`HAS_KERN`、`headerByteLength=96`、`totalByteLength` 4 字节对齐），数据区存 `f32` base advances、排序后的 `Uint32` kern left/right 数组 + `Float32` kern 值、逐码点 `mappedFlags`（`Uint8Array` 标记该码点是否映射到非零 glyph 而非 glyph0 回落）、checksum；`meta` 另存 `fontSha256` 与整数 `unitsPerEm`。
- **度量模型与 `.fbm1`（M56）的根本区别**：
  1. **同源确定性**：直接用与运行期同一个 `audit_font_shaper.wasm` 离线烘 `f32` 值，写入再读回 IEEE-754 逐位相等（`Object.is` 逐值断言精度误差 0），无需浏览器 `measureText`。
  2. **单 face、不跨字体回退**：只查指定 `faceIndex`；汉字不在该 face cmap 时按 FontShaper `unwrap_or(GlyphId(0))` 用 glyph0 advance，header 显式存 `glyph0AdvancePx`，`mappedFlags` 供调用方识别真映射还是 glyph0 回落。
  3. **不含 GSUB `liga` / contextual**：`RFA1-FORMAT.md` 明确举例 `'ff'` 在 Chrome Canvas 触发 GSUB `liga` 时 M56 `.fbm1` 会把连字缩短量混进 `kern('f','f')`，而 **RFA1 存 `advance('f') + advance('f') + kern('f','f')`**，与 Rust FontShaper 完全一致。
  4. **纵向 metrics 符号与 lineGap**：`ascentPx` 正、`descentPx` 保留 hhea 负值（区别于 `.fbm1` 正 `descent`），`lineGapPx` 从 sfnt `hhea` 第 8–9 字节按 Rust f32 运算顺序读算，`normalLineHeightPx = (asc - desc + lineGap) * size / upem`。
  5. **码点索引与缺失策略**：`fillAdvances` 对字符串按 Unicode **code point** 迭代（代理对合成为一个码点，与 Rust `str::chars()` 和 `TextBundle.advances` 索引一致，如 `'A😀中'` 长度严格 **3** 而非 UTF-16 `length` 4）；未收录码点默认 `onMissing: 'abort'` 在缺失位置写 **`NaN`** 并返回 **`-1`**（**绝不把未收录伪装成 advance=0**），另支持 `'nan'` 模式与显式 `fallbackAdvance`。
  6. **letterSpacing 分离**：base advance 与 kern 不揉入 letterSpacing；`step_0 = advance0 + ls`，`step_i = advance0 + kern(prev, cur) + ls`。
  7. **R1 修复点**：`DataView` 从非零 `bytes.byteOffset` 起读（支持 4 对齐非零偏移子数组与池化 `fs.readFileSync` Buffer）；`createRfa1AdvanceProvider` 暴露 `hasKerning`、2/3 参 `getKerning` 与显式 `kerningResolver` 以兼容 L1 `penRun`/`measureSlotText`；`mappedFlags` 与 codePoints/advances 同步排序。

- **本任务实测**：`node --test test/rust-font-baker/*.test.mjs`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）→ **tests 13 / pass 13 / fail 0 / skipped 0**（源码确认含 `arial.ttf` 与 `msyh.ttc` `faceIndex` 0/1 真实系统字体非 skip 精确往返、fixture TTF/TTC、零拷贝视图与偏移子数组、笔位 `AVATAR` 对拍、损坏数据/CLI 防护测试）。
- **验证层级与未覆盖边界**：纯 Node 离线预烘器与读取器正确性测试；尚未接入 `mountIR` 或真游戏运行期作为唯一 advance 来源做浏览器像素/计时门；单 face 不含跨字体 fallback 与 GSUB/contextual shaping，接入时必须与字体栈回退和 `fontHash`/`fontSha256` 指纹绑定校验。

### 14.17 M83（merge `91a1ce7`）· `segmented-median-v2` 干净窗吞吐探针方法（只改探针方法，硬门零放宽）

- **来源与合入状态**：任务 **M83**，merge **`91a1ce7`**（提交 `52d7855` 冻结方法与离线模拟 + `15f2ecd` 回应 R1 P2 评审），**已合入**。
- **关键路径与落盘状态**：`tools/bench-baseline/` 新增 `probe-sampling.mjs`（155 行）与 `probe-method-sim.mjs`（812 行，确定性虚拟时钟离线模拟与 CLI），修改 `probe.mjs`（+441 行规模重构）、`wrapper.mjs`、`make-report.mjs`；新增测试 `test/bench-baseline/probe-method.test.mjs`。**未产生新的正式基线报告 JSON**：`reports/baseline/` 下仍只有 M34 的 `c8b2f04-four-blocks.json` 与 `outerMeta-attempt-1/2.json` 等原有文件，本次核对字节内容与历史 `windowValid=false` 账本完全一致（未篡改）。离线模拟报告默认只输出 stdout，只有传 `--json-out <path>` 才写 JSON（本任务写到系统临时目录实跑后已清理，未入库）。
- **冻结探针方法参数【代码实证（`probe-sampling.mjs:1-30`、`wrapper.mjs:27-43`）】**：
  - 方法 ID：`PROBE_METHOD_SEGMENTED_V2 = 'segmented-median-v2'`（另有 `'legacy'`，`wrapper.mjs` 默认 `probeMethod` 已设为 `segmented-median-v2`，CLI 支持 `--probe-method`）。
  - **内核吞吐探针 v2（`KERNEL_PROBE_V2_METHOD`）**：`wasmVersion='41fca03'`、`segmentCount=9`（K=9 奇数写死）、`passesPerSegment=5`（每段 S=5 次 38 帧 fresh-instance pass），先取段内 median 再取 9 个段中位数的 **median-of-medians**（各分项指标分别取中位数后合成 `aggregate18Us`）；CV 门控预热：针对 `41fca03` `aggregate18Us` 连续 `warmupCvWindow=5` 次 **CV < 3%（0.03）**，最少 `warmupMinRounds=6` 轮、最多 `warmupMaxRounds=20` 轮（**写死上限，达上限无论 CV 是否达标都进入正式采样、不补跑挑绿**）。
  - **锁外 CPU 探针 v2（`CPU_PROBE_V2_METHOD`）**：同样 `segmentCount=9`、`passesPerSegment=5`、`aluIterationsPerPass=1,000,000`、`scanPassesPerPass=4`、`workArrayLength=8192`、`workSeed=0x9e3779b9`（十进制 `2,654,435,769`），预热 `warmupMinRounds=4`/`max=12`、`warmupCvWindow=3`、`warmupCvMax=0.03`。
  - **硬门阈值零放宽【代码实证（`PROTOCOL_POLICY` 与 `SIM_FROZEN_DEFAULTS.thresholdsUnchanged`）】**：`thresholdPct = 25`、`probeRatioMin = 0.75`、`probeRatioMax = 1.25`、`driftRatioMin = 0.75`、`driftRatioMax = 1.25`、`maxLoadPct = 60`（`maxLoadPctObserved < 60%`），`postProbeRunsFixed = 1`（post 探针仍固定 1 次，禁止看数据不好临时加跑）。`windowValid` 仍需 preWindow/postWindow 相对冻结基线 `405bc22`（`aggregate18Us` 基线值 `15733.5` us）偏离在 ±25% 内、锁内 `post/pre` 与锁外 CPU `post/pre` 均在 `[0.75, 1.25]`、负载 <60%，以及 `06` §4.3 全部锁/排空/错误字段通过。
  - **legacy 方法保留对照**：legacy 内核探针为 5 版本（`517a423`/`d1`/`d2`/`stageR`/`41fca03`）交错 35 轮、每轮 1 次 38 帧 pass，丢弃前 5 轮后取 30 次样本上中位数 `upperMedian`，无 CV 门控；`probe.mjs` 在 v2 资产（`wasm-41fca03.wasm`、captured frames、`throughput-baseline-405bc22.json`）缺失时回退 legacy 并在结果写 **`fallbackFrom`** 与 `fallbackReason: 'kernel-probe-assets-unavailable'`（引用报告必须检查该字段，不能把 legacy 回退当 v2 测了）。
- **离线确定性模拟数字（本任务调用 `runProbeMethodSimulation({ trials: 120, seed: 1592594996, realCpuSpotCheckPairs: 0 })` 直接从模块返回值读取；虚拟时钟模型，非真实机器计时）**：
  - 模型假设【模拟设定，非实测事实】：38 帧耗时按 `405bc22` 冻结基线反推（`timer9MedUs=4152.7`、`elixir3MedUs=1905.7`、`idle16TotalUs=7620.7`、`deckUs=6220.1`、`battleUs=1883.7`）；JIT 初期减速 `A=0.35, tau=18`；正态抖动 `CV=0.025`；每次 pass 以 `p=0.03` 概率在某帧 `kernel_step` 计时内注入均值 `45,000 us` 停顿；v2 与 legacy 在各 trial 内用**独立对称模型实例与独立种子流**（R1 P2 对称性修复，互不推进对方 `versionCalls`/rng）。
  - 各场景 v2 与 legacy 对比（`trials=120`）：

| 模拟场景（均 120 trials） | 方法 | post/pre 漂移 p95 (%) | post 对冻结基线最大偏差 p50 / p95 (%) | `postWindowFail25Rate` (%) | `windowValidRatePct` (%) | 预热轮数 p50 |
|---|---|---:|---:|---:|---:|---:|
| `cleanControlSteady`（干净稳态对照） | **v2 `segmented-median`** | **2.6** | 5.5 / 6.9 | **0** | **100** | 6 |
| 同上 | legacy | 1.87 | 9.15 / 10.7 | 0 | 100 | — |
| `cleanControlColdStartStress`（冷启动 JIT 压力对照） | **v2 `segmented-median`** | **5.44** | **18.7 / 22** | **0** | **100** | 7 |
| 同上 | legacy | 3.09 | **26.95 / 29.71** | **89.2** | **2.5** | — |
| `supplementaryContinuousJitColdStart`（不重置 JIT 的连续退化补充参考） | **v2 `segmented-median`** | 14.96 | 3.6 / 4.81 | 0 | **100** | 7 |
| 同上 | legacy | 16.01 | 8.7 / 10.1 | 0 | **9.2** | — |

  - **瞬时尖刺免疫力（`transientSingleSegmentSpikeImmunity`）**：post 内连续 5 个 pass（恰好 1 个 v2 小段）变慢 **4×（`spikeSlowdownMultiplier=4`）**：`v2K9S5MedianOfMedians` 漂移 p50 **0.67%** / p95 **1.98%** / max **3.35%**，**`over25PctRate = 0%`**；同数据均值法 `fiveReps9PassMeanOfReps` 漂移 p50 **33.23%**、**`over25PctRate = 96.7%`**（均值法被单段尖刺打穿，中位数-of-中位数法免疫孤立段尖刺）。
  - **真实吞吐下跌灵敏度（`throughputDropSensitivity`）——真退化不被掩盖**：模拟已知吞吐下跌 **20% / 30% / 40% / 70%** 时，v2 的 `windowValidRatePct` **全为 0%**，且 **`postWindowFail25Rate` 全为 100%**（post 窗相对冻结基线最大偏差 p50 分别达 **31.5% / 50.5% / 75.7% / 251.6%**，全部超 25%）。其中 20% 吞吐下跌的理论耗时比 `theoreticalTimeRatio` 为 **1.25**（`theoreticalTimeDeviationPct=25`），而在该模拟模型下 `post` 窗 6 指标相对冻结基线最大偏差的 p50 实测为 **31.5%**（模型含 38 帧基础耗时近似反推与正态抖动），故 `postWindowFail25Rate` 为 100%；若只看 post/pre 漂移比值超 25% 的比例（`over25PctRatePostPreDrift`），20% 下跌时为 **47.5%**，30%/40%/70% 下跌时为 **100%**——这提示正式门判定时应同时关注 `postWindowProbeWithin25Pct`（对冻结基线偏离）与 `postDriftRatio`（post/pre 漂移）两项检查。
  - **M34 类似持续节流场景（`m34LikeSustainedThrottleAfterElevatedPre`）**：post 对冻结基线最大偏差 p50 v2 **53.7%**（legacy **59.4%**），两者 `postWindowFail25Rate` 均 **100%**、`windowValidRatePct` 均 **0%**——**新探针不会把 M34 那种真实 postWindow 相对冻结基线变慢 50% 的脏窗洗成 `windowValid=true`**。

- **验证层级、边界与历史账本保护**：
  1. 上述模拟数字全部来自**确定性离线数学模型**（`noWorkersNoEval: true`、虚拟时钟），**不能替代真实硬件上的吞吐探针读数**；
  2. **M34 既有两次 `windowValid=false` 历史账本（`reports/baseline/c8b2f04-four-blocks.json`、`outerMeta-attempt-1/2.json`、`BASELINE-CLEAN-WINDOW-REPORT.md`）原样未动**（M83 未改 `reports/baseline/` 任何文件），其参考中位 `76.85 / 54.5 / 29.65 / 31.25 ms` 继续标为无效窗参考值；
  3. **新探针（`segmented-median-v2`）的正式持锁浏览器窗尚未跑出新的 `windowValid=true` 基线账本**——当前 M0b-b 正式 `windowValid=true` 四块基线依然缺失，唯一正式干净窗四块参照仍是历史 `eb90fb9`（97.5/48.6/72.0/34.2ms，`#254` 之前）；
  4. （以下为 M83 合入时点 `294d0bc` 前的历史状态，**已由 M105 在 merge `eb1a260` 修复，见 §14.25**）`probe.mjs` 中 `KERNEL_PROBE_ASSET_PATHS` 原硬编码指向 `D:/Projects2027/lowpoly-game/typora-wt-layout/out/captured-idle-frames.json`、`D:/Projects2027/lowpoly-game/typora-wt-layout/out/analysis-41fca03` 与 `D:/Projects2027/lowpoly-game/typora-perf/out/b18-step2d/throughput-baseline-405bc22.json`（当时本机这三个路径存在，其他机器缺资产会回退 legacy 并写 `fallbackFrom`）——**M105 现已清除这些 `D:/` 硬编码，改为 `resolveKernelProbeAssetPaths` 多级解析，缺资产回退 `cpu-loop-v2-fallback` 且必判 `windowValid=false`**；
  5. 本任务实测 `node --test test/bench-baseline/*.test.mjs` → **tests 23 / pass 23 / fail 0 / skipped 0**（纯 Node）。

### 14.18 M88（merge `294d0bc`）· M2 opt-in 组件管理器、熔断与 P0 轨迹对拍器

- **来源与合入状态**：任务 **M88**，merge **`294d0bc6a6ffc07f5fbebcbb375eefc93e844d22`**（即当前核对基点 `294d0bc`；分支含 `1b651fc` 初版 + R1/R2/R3 评审修复 `35210cf`、`82bece9`、`79686ff` 与日志提交 `3302042`），**已合入**。
- **关键路径与落盘状态**：新增 `src/` 第 27 个目录 **`src/opt-in/`**（4 个 `.mjs`）与 `test/opt-in/`（7 个 `.test.mjs` + `helpers/virtual-dom.mjs` + `helpers/reconcile-committer.mjs`）。**无浏览器实测报告、无 `reports/` 落盘 JSON**。
- **模块构成与接口【代码实证（`src/opt-in/index.mjs` 与各文件导出）】**：
  - `config.mjs`：`OPT_IN_SCHEMA_VERSION = 1`、`KNOWN_GAME_IDS`（9 款游戏，不含 `switch-lab`）、`OPT_IN_MODES = ['ir', 'reconcile', 'off']`、`COMPONENT_KEYS`、`validateOptInConfig`、`isOptInEnabledForGame`、`resolveComponentOptIn`（支持 `mode` 为 `ir`/`reconcile`/`off` 的组件级 opt-in 解析与 `budgets.maxL3PerWindow`/`l3WindowMs`/`maxFrameMs`/`maxWallToSettledMs` 等预算参数校验）。
  - `manager.mjs`：`createOptInManager`、`OPT_IN_MANAGER_VERSION = 1`、`L3_WINDOW_MS`、`L3_PIN_THRESHOLD`、`FALLBACK_REASON_CODES`。
    - **三级路由**：组件默认按配置进入 IR L1（定宽/隔离等 L1 准入满足时直写），L1 准入失败（非隔离 `intrinsicWidthIsolation` 或 `width-changed` 等）转 L2（经 `onL2SetText` / `onL2Delta` / `layoutBridge`），L2 失败再升 L3 native DOM 写入；reconcile 模式下 `innerHTML` 经 `classifyFragmentUpdate` 分流到 `patch-slots`、keyed reconcile 或 L3 bridgeReject。
    - **L3 熔断与解钉**：同组件滑动 **1s 窗口内 L3 回退 >5 次（第 6 次起）** 钉住（pinned）在 L3，后续写入直接走 native 不再尝试 IR；离屏后解除钉住；支持外部 `circuitCoordinator` 注入（与 M55 `createFallbackPolicy` 对接测试通过）。
    - **脏槽探测与生命周期**：只追踪变更槽 ID 集合的 **O(|Δ|)** 探测（测试断言 `O(|Δ|) dirty slot probing tracks only changed slot IDs, never scans full tree`）；注销组件 `unregisterComponent` 清理运行时实例，未知组件 key 路由回 native；支持 pin 生命周期、onscreen 可见性幂等与配置动态开关。
  - `trace.mjs`：`createP0Recorder`、`normalizeP0Events`（规范化事件名，R2 修复保留非等价 `type` 字段如 click vs contextmenu，防止把不同事件规范化成同名误判等价；默认可选忽略时间戳字段配置）、`compareP0Traces`（返回 `{ pass, matchedCount, totalReference, mismatches, passRate }`，支持 `strictOrder` 等选项）、`snapshotP0Tree`、`collectVisibleTexts`、`runDualSimulation`。
- **本任务实跑纯 Node 测试**：`node --test test/opt-in/*.test.mjs`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）→ **tests 45 / pass 45 / fail 0 / skipped 0**（7 个测试文件：`config`、`edge-cases`、`p0-dual-simulation`、`r1-review-p1`、`r1-review-p2`、`r2-review`、`routing-circuit`）。
  - 测试内关键规模与断言（源码 `test/opt-in/p0-dual-simulation.test.mjs` 与 `routing-circuit.test.mjs` 核对）：
    - 虚拟 DOM 双模拟：主用例 **1500 步**（seed `1592594996`）`reconcile` 的 `patch-slots` 与 `keyed-reconcile` 真实应用到虚拟 DOM，`reconcileError === 0`，`compareP0Traces` **`passRate = 1`**；额外 **7 个确定性 seed × 1200 步**（共 **8,400 步**）断言 `reconcileStats` 实际成功数 >0、`reconcileError === 0` 且每 seed `cmp.pass === true`、`passRate === 1`；
    - 熔断负例：第 6 次 L3 失败触发 pin，随后 **20 次**写入 IR 调用 **0** 次且 DOM 与纯 native 完全一致，离屏后解钉恢复；
    - 负对照有牙：错误 IR 槽补丁值、坏 keyed reconcile commit、错误 L1 槽映射、丢失 L3 native fallback 写入均被 `compareP0Traces` 判 `pass=false` 捕获；而「commit hook 抛错后回退 native 写入成功」的正例被正确判 `pass=true`。
- **验证层级与未覆盖边界（核心红线）**：
  1. 这是**纯 Node 组件管理器、`test/` 内自建虚拟 DOM（`virtual-dom.mjs`）模拟与 P0 事件轨迹比较器**。`runDualSimulation` 只是接收调用方传入的 `runReference(ctx)` 与 `runCandidate(ctx)` 两个 JS 回调，在同一组 `operations` 上分别执行并比较两者记录的 trace 与最终状态——测试里的 reference 和 candidate 都跑在 Node 虚拟 DOM 上。
  2. **它不是在原版 Chrome 里运行真游戏源码，也没有把 IR 桥接进真游戏页面做 Chrome 同源码双跑**。因此 M88 45/45 pass **绝不等于 M2「对原版 Chrome 同源码 P0 行为对拍 100% 通过」硬门达标**（后者仍为未测/未达标确认，见 §14.19 总表）。
  3. 配置里的 `maxFrameMs`/`maxWallToSettledMs` 是管理器参数接口，**不代表已经测出 `windowValid=true` 冷卡组 `frameMs ≤20–25ms` / `wallToSettled ≤40–50ms`**；浏览器端真实 L3 熔断负例与 O(变更槽数) 全链路性能审计亦未做。

### 14.19 `audit-lab` 开源状态、总站子模块接入与整体硬门差距总对照（截至核对时点）

#### A. 开源仓可见性与许可证（带 `GITHUB_TOKEN` 的 GitHub REST API 实测【API 实证】）

- **`Fzcpp/audit`**：`GET /repos/Fzcpp/audit` 返回 **`private: false`、`visibility: "public"`、`default_branch: "main"`**（`license.spdx_id` 为 `"NOASSERTION"`，原因是 GitHub 许可证自动识别器未收录 PolyForm Noncommercial，非许可证缺失）。
- **`Fzcpp/audit-lab`**：`GET /repos/Fzcpp/audit-lab` 同样返回 **`private: false`、`visibility: "public"`、`default_branch: "main"`**。
- **许可证一致性**：通过带认证 API 读取两仓 `main` 分支的 `LICENSE`（`GET /repos/<owner>/<repo>/contents/LICENSE?ref=main`）并做 LF 规范化：两仓首行均为 `# PolyForm Noncommercial License 1.0.0`，LF 后字节数均为 **4,563 B**，SHA-256 均为 **`ffcca38841adb694b6f380647e15f17c446a4d1656fed51a1e2041d064c94cc8`**——与主仓 `lowpoly-game` `LICENSE`（git blob `1a71cb64397535482ff19542d1093c0d4a6442d0`）正文完全一致。`audit/package.json` `private: true` 继续仅为防 `npm publish` 误发（ADR-022）。
- **`Fzcpp/lowpoly-game` `main` 接入与子模块状态（API + git 对象双重核对）**：
  - **PR #35**（`GET /repos/Fzcpp/lowpoly-game/pulls/35`）：`state="closed"`、**`merged=true`**、`merged_at="2026-12-24T17:56:48Z"`、merge commit **`a2badccf68b13d407f9589c40ebe47617ca773d2`**（标题 `feat(hub): register audit-lab dashboard and link open-source audit engine`）。
  - **PR #36**（数据/gitlink bump PR）：`state="closed"`、**`merged=true`**、`merged_at="2026-12-24T20:34:00Z"`、merge commit **`3812df335ebcfffab81eef23b3d337df66a31f9b`**（标题 `chore(hub): bump audit-lab with text pixel gate and remote verify reports`）。
  - 本次核对时点 `GET /repos/Fzcpp/lowpoly-game/commits/main` 返回 HEAD **`3812df335ebcfffab81eef23b3d337df66a31f9b`**（本地 `origin/main` 亦指向 `3812df3`，`a2badcc` 与 `3812df3` 均为其祖先）；其 `games/audit-lab` 路径 `type="submodule"`（gitlink `160000`）指向 commit **`da25afc0bd7e23b0074b3fa3fbc6705d1cbd8241`**，根仓 `.gitmodules` 含 `[submodule "games/audit-lab"]`。
  - 线上看板地址：**`https://fzcpp.github.io/lowpoly-game/#/game/audit-lab`**（PR #35 已部署并经此前浏览器冒烟；本任务未再启动浏览器复测线上页面）。
  - **双轨跟踪与同步边界**：外层本地 `tower-base-20261224` 仍把 `audit-lab/**` 当普通目录文件（`100644`）跟踪（无 `160000` gitlink）；`tower-base` 上后来又有直接提交 `e6790a5` 把包含 8 条实验的 `data/report.json` 同步进了 Tower 跟踪树。**`tower-base` 上 `audit/` 的最新代码报告与 `audit-lab/` 的最新 data 是否已镜像推送到 `Fzcpp/audit` / `Fzcpp/audit-lab` 的 `main`、并 bump 根仓 `games/audit-lab` gitlink 上线，取决于 Chief 最近一次发布动作**（根仓 `main` 上 PR #36 合入的是 `da25afc`，后续 Chief 若继续推送公开仓并 bump gitlink，根仓 `main` HEAD 会随之推进，以实时 API 为准）。

#### B. `audit-lab/data/report.json` 精确字段核对（用 Node 读取 `tower-base` git tree 与主检出落盘文件）

- **实验条数**：`tower-base-20261224:audit-lab/data/report.json` 与主检出 `D:/Projects2027/lowpoly-game/audit-lab/data/report.json` 均实测含 **8 条 `experiments`**（数组长度 8，不再是旧的 5 条），每条 `status` 均为 **`"prototype-measured"`**：

| # | `experiments[].id` | `name`（看板标题） | `phase` 字段 | `status` |
|---:|---|---|---|---|
| 1 | `m0b-runtime-sampling` | M0b 运行时 DOM 采样与模板覆盖复核 | `"M0b"` | `prototype-measured` |
| 2 | `m1-batch-prototype` | M1 批 A WebGL2 实例合批原型实测 | `"M1"` | `prototype-measured` |
| 3 | `m1-mountir-prototype` | M1 mountIR 显式挂载原型实测 | `"M1"` | `prototype-measured` |
| 4 | `divergences-live-results` | typora 基线偏离动态复现结果 | **未设置 `phase` 字段**（`undefined`） | `prototype-measured` |
| 5 | `m0b-four-blocks-baseline` | c8b2f04 干净基线四块切屏与滚动重测 | `"M0b"` | `prototype-measured` |
| 6 | `text-pixel-l1-gate` | 含文字 L1 文本槽像素硬门实测（M90 数据） | `"M1"` | `prototype-measured` |
| 7 | `remote-linux-chromium-verify` | 远端 Linux Chromium 自有内核与字体跨平台验证（M84 数据） | `"M1"` | `prototype-measured` |
| 8 | `ms1-six-gate-summary` | MS1 六道闸端到端组装汇总（M73 数据） | `"M1"` | `prototype-measured` |

- **`phases` 各阶段 `status` 与 `evidenceStatus` 精确核对（纠正口头简写误差，严格按落盘 JSON）**：
  - 代码依据在 `audit-lab/tools/lib/extra-reports.mjs`（约 `:1559-1571`）：收集器只对 **`["M0b", "M1"]`** 两个阶段循环计算 `evidenceStatus`（当关联实验全部 `prototype-measured` 时写 `"measured"`），再写入 `phaseUpdates`。
  - 落盘 JSON 实测结果：
    - `M0a`：`status = "done"`，**无 `evidenceStatus` 字段**（`undefined`）；
    - **`M0b`**：**`status = "pending"`、`evidenceStatus = "measured"`**（关联 `experimentIds` 为 `m0b-runtime-sampling`、`m0b-four-blocks-baseline` 共 2 条）；
    - **`M1`**：**`status = "pending"`、`evidenceStatus = "measured"`**（关联 `experimentIds` 为 `m1-batch-prototype`、`m1-mountir-prototype`、`text-pixel-l1-gate`、`remote-linux-chromium-verify`、`ms1-six-gate-summary` 共 5 条）；
    - **`M2`**：**`status = "pending"`，但 JSON 中未写入 `evidenceStatus` 字段（值为 `undefined`）**，`experimentIds` 为空；
    - **`M3`**：**`status = "pending"`，同样未写入 `evidenceStatus` 字段（值为 `undefined`）**，`experimentIds` 为空。
  - **口径警示**：`status="pending"` 才是里程碑硬门未通过的标志（`evidenceStatus="measured"` 仅表示「该 phase 当前挂接的实验数据文件已收集到」）；**切勿笼统写成「M0b/M1/M2/M3 四个 phase 全部 `evidenceStatus=measured`」**——在 `294d0bc` 树内与 `origin/main`（`da25afc`）看板数据里，`evidenceStatus === "measured"` 的只有 **M0b 与 M1** 两项，M2/M3 只有 `status="pending"`。
  - **看板覆盖滞后**：`extra-reports.mjs` 白名单目前不收集 M78、M79、M85、M86、M88、M96 等证据（其中多数也没有 `reports/` 目录产物），后续如需纳入看板，须另派有 `audit-lab` scope 的任务扩展收集器与测试，再由 Chief 刷新 `data/`、推送公开仓并走根仓 PR bump `games/audit-lab` gitlink。

#### C. 持续自治批次后「已验证局部证据」vs「仍未通过整体硬门」总对照（防回潮速查）

| 维度 | ① 已验证的局部能力证据（可如实引用，须带边界标签） | ② 仍未通过 / 未验的整体硬门（严禁宣称已达标） |
|---|---|---|
| **M0b 干净窗基线（M34 / M83）** | M83 `segmented-median-v2` 探针方法合入并设为默认：9 段 × 5 pass median-of-medians + CV<3% 预热；离线确定性模拟中单段 4× 尖刺 `over25PctRate=0%`、20%–70% 持续吞吐下跌 `postWindowFail25Rate=100%`；硬门 ±25% / [0.75,1.25] / `<60%` **零放宽**；M34 两次 `windowValid=false` 账本原样保留 | **`c8b2f04`（含 #254）正式 `windowValid=true` 四块切屏基线账本仍未产出**（M34 Attempt-1/2 `windowValid=false` 为无效窗，参考中位 `76.85/54.5/29.65/31.25ms` 不作基线；M83 新探针尚未跑出正式 `windowValid=true` 窗）；GL 包装正式窗无损自检闭环仍未验 |
| **M1 布局与桥接模块层** | `src/` **27 目录 / 91 个 `.mjs` / 0 个 `node:` 导入**；M78 自有 `audit_layout_kernel.wasm` + FontShaper 接入 `prototypes/mountir`（纯 Node CLI `pass=true`、对 Clean Full 与基线 LK2 误差 0px、600 次定宽 L1 `audit_step` 增量 0、`mountir-kernel` 27/27）；M81 AIR1→M20 桥 21/21；M91 固定外框 L1 13/13；M94 脏区间增量缓存 7/7；M77 `textOnly`/`emptyClear` 快路径 `dom-bridge` 111/111；M79 `FontShaper` L1 桥 35/35 与 text-l1 49/49 | ① **浏览器内完整 `mountIR`（AIR1→DOM 桥→自有内核 L2→文字批 B→真 GL）正式 `windowValid=true` 窗冷挂载峰值 `frameMs ≤20ms` 未验**（M35 旧非独占参考窗 DPR1 `syncMs` 中位 23.7ms 且不接内核）；② 接入自有内核后的**浏览器正式窗**定宽 HUD L1 `kernel_step=0`/`measureText=0`/单槽无插桩 **`≤0.05ms`** 未验；③ M73 闸 3 与 `ms1-audit-results.json` 仍是 `142a554` 快照（`real-lk2` 外部 LK2 wasm + mock GL） |
| **M1 像素与盒门（M47 / M90）** | M47 无文本合成夹具 `irAlignedTemplate` 双 DPR 官方 `vsChrome`（`paint=0/blob=0/maxBoxDelta=0`）与内部 `irVsOld`（`0/0/0`）PASS、draw=6；**M90** 在远端 Chromium `140.0.7339.16` SwiftShader 固定像素参考环境对 **4 个白名单纯 L1 场景**（每场景 2 槽）× 3 对拍 × DPR1/2 取得 **24/24 `vsChrome` 文字四件套 PASS**（最大 `ink=0.384491030153969≤0.5`、最大 `inkMass=0.025069448862312216≤0.15`、`paint=0`、`blob=0`、`maxBoxDeltaPx=0`），内部自洽 `irVsOld` 8/8 全 0，600 次 L1 `measureText`/`fillText` 增量 0/0，负对照有牙 | ① **M90 是特定白名单夹具在远端像素参考环境的通过，不等于 M1 全场景/正式窗全过**（非 `mountIR` 全管线、非 L2 内核断行输出、非 `windowValid=true` 正式窗；含 `·` 等非白名单字符会回退 `tier=2/needsLayout=true`；`textRects` 涂白使同笔画字替换须靠 `textMismatches` 而非 `paint` 兜底）；② **M47 `irOriginal` DPR2 `irVsOld` 仍 FAIL（`delta>4=24331`、`maxDelta=215`）**；③ `mountIR` 完整场景对 Chrome 真实 DOM 盒 `≤0.5px`（`onlyRef=0/onlyAdapted=0`）与全场景 `vsChrome`/`irVsOld` 像素门未过；④ 官方游戏 golden / 208 例像素门未验收 |
| **M1 真实 GL 计数与滚动 `drawMs`** | 合成夹具 draw=6（M21/M47）、M90 白名单 L1 burst 每步 WebGL draw=1（内联绘制函数，含 instrumentation 计数）、M35 无 backdrop 滚动 `drawMs` mean 0.443/0.793ms（非独占参考窗） | **四档真游戏 GL 门全未验**（对战无实时 backdrop UI draw `≤40`、保留 2 个实时 backdrop `≤120`、卡组滚动预烘 backdrop `≤45` / 实时 backdrop `≤100`，均须 `uiPassDepth` 包装剔除 Three）；**含 backdrop 滚动 CPU `drawMs` 均值门未验**（实时 `≤2.2ms`、预烘 `≤1.0ms`，同报 `gpuMs` 与帧间隔 p95） |
| **M2 真游戏 opt-in（M36/M77/M81/M88/M86）** | M88 `src/opt-in/` 组件管理/L1→L2→L3 路由/1s 内第 6 次熔断钉住离屏解钉/O(\|Δ\|) 变更槽追踪与 P0 轨迹比较器（`compareP0Traces`/`runDualSimulation`）纯 Node 单测 **45/45**（虚拟 DOM 双模拟 1500 步 + 7 种子 × 1200 步 `passRate=1` 及负对照）；M86 `tools/safety-audit/` 9 款巡检工具与离线测试 **45/45** | ① **与原版 Chrome 同游戏源码双跑 P0 行为对拍 100% 未做**（M88 是 Node 虚拟 DOM 模拟，不是真游戏 Chrome 双跑）；② **`windowValid=true` 下冷卡组峰值 `frameMs ≤20–25ms` 且 `wallToSettled ≤40–50ms` 未测**；③ **IR 臂 9 款 `pageerror=0`（非 favicon 404=0、未捕获 rejection=0）未验**，且 M86 **尚无入库的浏览器巡检报告**（原版页 9 款浏览器实测报告也未提交入库）；④ 真浏览器熔断负例、全链路 O(变更槽数) 代码审计与性能实测未做 |
| **M3 微信规模化与四层证据（M85）** | M85 `tools/wx-package-gate/` fail 级包体检查器（主包 ≤4 MiB、总包 ≤30 MiB、独立分包 ≤4 MiB、普通分包默认加严 ≤4 MiB、3.8 MiB warn 不 fail）与纯 Node zip 读取器（含目录属性绕过防护）通过 **39/39** 测试；自有布局/字体 wasm 均 0 import、体积小（677,514 B / 105,858 B） | ① 9 款 wx 推广与真 wx 分包构建链路未接入（`games/*/site` 只读试算不等于 wx 包体验收，`switch-lab` 试算超 4 MiB 正确判 fail 且本就默认不进 wx 合集）；② **微信开发者工具模拟器证据未做**；③ **真机与用户亲验证据未做**（H5 严格分层：浏览器 mock < 插件 H5 < 模拟器 < 真机用户亲验，禁止宣称未验「微信真机流畅」） |
| **测试与开源工程基础设施** | M84 证实自有内核/字体 wasm 在远端 Linux Node 与 Chromium 140 跨环境逐位一致（4 组场景 `bitExact=true`、100 delta 误差 0px）；M87 修复 kernel 测试硬编码路径与独立 clone 强 assert（无外部变量 `test/kernel` **24/24**）；M92/M93 治理 CSS 编译器与 ms1/mini-DOM/churn 并发计时测试 flaky（**里程碑硬门数值零放宽**）；`Fzcpp/audit`、`Fzcpp/audit-lab` 均 public、PolyForm Noncommercial 1.0.0 与主仓 `LICENSE` 一致；`audit-lab` 经 PR #35/#36 挂 `games/audit-lab` 接入总站 `main`（PR #36 后 gitlink `da25afc`），`tower-base` `data/report.json` 已 8 条实验 | ① 文档更新任务自身的最新全量 `npm test` 在提交前前台独占实跑全量 `npm test` 为 `tests 1530 / pass 1530 / fail 0 / skipped 0`（见 §14.1）；后续改动代码仍须保持全量 `npm test` 0 fail；② `probe.mjs` v2 探针资产路径等工具内绝对路径仍有跨平台硬编码待清理；③ `audit-lab` 看板 `data/report.json` 仅 8 条实验（M78/M79/M85/M86/M88/M96 未接入），`phases` 中 M0b/M1 为 `status=pending`+`evidenceStatus="measured"`、M2/M3 为 `status=pending`（无 `evidenceStatus` 字段），远端公开仓 `main` 与根仓 gitlink 最新同步由 Chief 统一推送；④ worker 直推公开仓或根仓 `main` 仍严格禁止（ADR-023） |

---

### 14.20 `294d0bc..381131e` 核对基点、`--first-parent` 完整清单与全量测试规模实测

- **核对基点**：`git rev-parse tower-base-20261224` = **`381131ec8206c040577c29369a701dfcc6105301`**（短 `381131e`，2026-12-25 **09:00:06 +0800** 实查；其 `audit/` 子树 git tree hash 为 `41aed5864e5f258a2045a586e11c4dd75437dd56`）。上一历史核对基点 `294d0bc6a6ffc07f5fbebcbb375eefc93e844d22`（M88 merge）保持不变地留档于 §14.1–§14.19。
- **资产目录实测计数（`git ls-tree` 对 `381131e` 核对）**：`src/` **30 个模块目录**（`294d0bc` 27 个 + 新增 `font-authority`（M100，5 个 `.mjs`）、`ir-wx`（M97，2 个 `.mjs`）、`fragment-pipeline`（M98，3 个 `.mjs`）），`.mjs` 递归共 **107 个**（`294d0bc` 91 个 + 上述 10 个 + `src/render-plan/soa/`（M95）4 个 + `src/fallback-policy/circuit/`（M82）2 个），`git grep` 实测 `node:` 导入为 **0**；`tools/` **27 个工具目录**（新增 `gl-gate`、`dom-p0-verify`、`hotpath-audit`、`wx-ir-audit`、`fragment-replay`）；`reports/` **19 个报告目录**（新增 `gl-gate`、`dom-p0`、`hotpath-audit`）；`prototypes/` **4 个目录**（未变）；`test/` **64 个测试子目录**（`294d0bc` 54 个 + 新增 `dom-p0-verify`、`fallback-circuit`、`font-authority`、`fragment-pipeline`、`fragment-replay`、`gl-gate`、`hotpath-audit`、`ir-wx`、`render-plan-soa`、`wx-ir-audit` 共 10 个）+ `smoke.test.mjs`；`docs/` 仍为 **13 篇 Markdown**。
- **`294d0bc..381131e` 完整 `--first-parent` 序列（新→旧，`git log --first-parent` 实读，共 21 个提交 = 15 个 merge + 6 个非 merge 直接提交）**：

| 顺序 | Commit | 完整 SHA（`git rev-parse`） | 类型 / 业务任务（附分支） | 合入内容摘要（`git show --stat` 核对） |
|---:|---|---|---|---|
| 1 | `381131e` | `381131ec8206c040577c29369a701dfcc6105301` | merge · **M110**（`feat/m110-kernel-session-external-key-vs-inte`） | `kernel/session.mjs` 外部 key 与内部 `kernelNodeId` 隔离、非 OK Full live state 原子同步；新增 `test/kernel/refspace-atomicity.test.mjs` |
| 2 | `44c2660` | `44c266024ac7a8546bae4cf3f9032d7f20865b51` | merge · **M106**（`feat/m106-fix-verified-src-dom-bridge-p0-sema`） | `src/dom-bridge/{value-guards,innerhtml-bridge,events}.mjs` 对齐 Chromium 140 P0 语义；新增 `review-p0-chrome-fixes.test.mjs` 与 `review-r2-p2-regressions.test.mjs` 并更新 2 处与 Chrome 冲突的旧断言 |
| 3 | `a81c958` | `a81c958a7ee5d69d567ac5b4dfb164985db9c18c` | merge · **M107**（`feat/m107-html-parser-newline-comment-and-str`） | `src/reconcile/{skeleton,reconcile}.mjs` HTML5 换行/注释/游离 `</p>`/pre 首 LF/bogus/PI 保真；新增 `test/reconcile/html5-parse-fidelity.test.mjs` |
| 4 | `7326805` | `73268054f2803ae8a66346f160cad3564b01db78` | 非 merge 同步 commit | `chore(audit-lab): mirror 5 new experiment sources into outer tree`（外层树 `audit-lab/data/report.json` 扩为 13 条实验、收录 M102/M101/M51/M50/M56 报告与 raw 证据） |
| 5 | `1faca15` | `1faca156d24fa8dabd7e5fdd5b08cccbfefb7bcd` | merge · **M98**（`feat/audit-unified-fragment-pipeline-connecti`） | `src/fragment-pipeline/`（3 文件）、`tools/fragment-replay/replay-m0b.mjs`、`test/fragment-pipeline/` 与 `test/fragment-replay/` |
| 6 | `bcdcf77` | `bcdcf778aa1dfb9172c73e29f427c2f2d07dcc52` | 非 merge 直接提交 | `test(audit): measure M89 conditional-perf budgets in CPU time to ignore cross-process CPU preemption`（`conditional-perf.test.mjs` 改用 `process.cpuUsage` 计 CPU 时间，阈值不动） |
| 7 | `8523fc0` | `8523fc0c18fc2a5888e70a97773e6405d02cb95f` | merge · **M111**（业务分支 `feat/m112-perf-gate-outermeta-cross-check-and`） | `src/perf-gate/{evaluator,window-validator}.mjs` outerMeta 交叉核验、policy 只准收紧与防原型污染；新增 `test/perf-gate/hard-gate-integrity.test.mjs` |
| 8 | `db9a4d7` | `db9a4d76c2f4ac39a02f150f813c7ea3f8b73559` | 非 merge 直接提交 | `test(audit): make M89 R4 perf budget sampling contention-resistant without relaxing thresholds`（`timedMedianRun` 超预算有限重采样） |
| 9 | `eb1a260` | `eb1a2602d98bc0a05f50a73fbc2016d3a629823d` | merge · **M105**（`feat/m105-standalone-public-clone-cross-platf`） | `tools/bench-baseline`、`tools/hotpath-audit`、`reports/hotpath-audit` 及对应 `test/bench-baseline`、`test/hotpath-audit`、`test/mountir-kernel` 跨平台自包含修复（18 文件） |
| 10 | `b2134d5` | `b2134d52b300db41532c037412430ed4ddd4f856` | 非 merge 直接提交 | `test(audit): make liga and metricsRev tests self-contained on Linux and perf gate contention-resistant`（M100 测试用 `liga-fixture` 兜底 + `conditional-perf` 采样轮数调整） |
| 11 | `3de08d7` | `3de08d7bdbed912455e51d040d3b9ec725b90520` | 非 merge 直接提交 | `fix(audit): preserve dirty ranges across probe capacity growth beyond 128 and stabilize O(K) test`（`delta-probe.mjs` 先扩容再取数组引用 + K=127..500 回归） |
| 12 | `abaca6a` | `abaca6ab86b1f568fb01827ee850dc3c583e54e5` | merge · **M100**（`feat/m100-unified-font-metrics-authority-and`） | `src/font-authority/`（5 文件）与 `test/font-authority/`（7 测试文件 + `liga-fixture.mjs` helper），含 R1–R5 评审修复 |
| 13 | `9dc9f41` | `9dc9f4108cab925bfe5c8018621664fe02857cfe` | merge · **M89**（`feat/audit-aot-conditional-componentextension`） | `tools/aot-bundler/conditional-fragments.mjs` 与 `test/aot-bundler/conditional-{fragments,invariants,perf}.test.mjs`（含 R1–R4 修复） |
| 14 | `f31c758` | `f31c758d56c2e5697ded754b3e1b796cf9014f17` | merge · **M102**（`feat/m102-dom-bridge-p0-differential-verifica`） | `tools/dom-p0-verify/`（16 文件）、`reports/dom-p0/`（`dom-p0-results.json` + `DOM-P0-DIFF-REPORT.md`）与 `test/dom-p0-verify/` |
| 15 | `56ac02c` | `56ac02c10b2df7f7585dd0232178c5f10bb33a61` | merge · **M101**（`feat/m101-gl-counter-wrapper-lossless-self-ch`） | `tools/gl-gate/`（3 文件）、`reports/gl-gate/`（JSON + MD + 3 PNG）与 `test/gl-gate/`（5 个测试文件） |
| 16 | `3574951` | `3574951662d529654f92310402282c817ddd4349` | merge · **M95**（`feat/audit-kernel-soa-to-render-plan-and-scen`） | `src/render-plan/soa/`（4 文件）与 `test/render-plan-soa/`（5 测试文件 + `test-utils.mjs`） |
| 17 | `f1d1d20` | `f1d1d2083acd77bb37caed13cc8fc5d37da9ed41` | 非 merge 直接提交 | `test(audit): make M97 src scan count assertion dynamic after sibling module merges` |
| 18 | `b102cc2` | `b102cc23f6bef035d55e44284cacbcd23cdb34e5` | merge · **M97**（`feat/audit-zero-textdecoder-utf16-ir-string-p`） | `src/ir-wx/`（2 文件）、`tools/wx-ir-audit/`（`check-wx-sources.mjs` + vendor Acorn）与 `test/ir-wx`、`test/wx-ir-audit` |
| 19 | `7846a39` | `7846a394f63e3040b785185b77a29da355418c9b` | merge · **M104**（`feat/m104-sync-audit-status-ledger-docs-with`） | `AGENTS.md`、`README.md` 与 `docs/{09,10,11,DECISIONS}` 同步至 `294d0bc` 并写入 ADR-023 |
| 20 | `7faf801` | `7faf8019c479df36c8e4a17363387bb96a2c750b` | merge · **M82**（`feat/audit-unified-l3-circuit-breaker-and-del`） | `src/fallback-policy/circuit/{circuit-coordinator,delta-probe}.mjs` 与 `test/fallback-circuit/` 12 个测试文件 |
| 21 | `729afe5` | `729afe524e402dd3db834f77cca1e0d245f2a6f0` | merge · **M103**（`feat/m103-ir-package-and-textbundle-hot-path`） | `tools/hotpath-audit/`（3 文件）、`reports/hotpath-audit/`（JSON + MD）与 `test/hotpath-audit/`（2 测试文件） |

- **本任务在精确 `git archive` 子树上的全量纯 Node 测试矩阵（未启动任何浏览器）**：

| 代码树（对应 `git rev-parse <ref>:audit`） | 运行方式 | tests | pass | fail | skipped | exitCode | 说明 |
|---|---|---:|---:|---:|---:|---:|---|
| `bcdcf77:audit`（`4b257492…`，与公开仓 `a9a6f10` tree 相同） | 本机 worktree，带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`，`node --test` | **1843** | 1840 | 1 | 2 | 1 | 唯一失败为 `test/runtime-dirty-perf/dirty-tracker-incremental.test.mjs:420` 墙钟比率断言（`t3200=94.22ms < t800=7.30ms*8` 不满足，ratio 12.90，全量并行 CPU 争抢抖动）；单独重跑 `node --test test/runtime-dirty-perf/*.test.mjs` **7/7 pass / exit 0** |
| `bcdcf77:audit` | 同一 worktree，**不设 `AUDIT_*` 环境变量**（`env -u AUDIT_TYPORA_ROOT -u AUDIT_GAMES_ROOT node --test`） | **1843** | 1840 | **0** | 3 | **0** | 3 skip = 2 个远端 SSH opt-in + 1 个 esbuild 未安装（`esbuild` 解析自外部 `typora-wt-audit`）跳过；duration_ms 56082.77 |
| `bcdcf77:audit`（同公开仓 `a9a6f10` tree） | 临时目录 `git archive` 剥离前缀（无 `.git`、无兄弟目录），`env -i PATH="C:\nvm4w\nodejs;C:\Windows\System32" ... node --test`（本机 Windows 干净环境隔离） | **1843** | **1751** | **0** | **92** | **0** | duration_ms 86306.99；92 skip 均为缺外部 typora/games/冻结资产/远端 opt-in 的条件 skip。独立复现了简报「1843 tests / 0 fail」规模与 0 fail 结论（pass/skip 分布随平台与可用外部资产不同而不同） |
| `1faca15:audit` 与 `7326805:audit`（二者 `audit/` 子树完全相同，即公开仓当前 `2f0ac2e` 的 tree `0ffd3ca4…`） | 临时目录 `git archive`，带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`（因子树位于系统 temp 无外层 git 根回退不到 sibling，2 项 `test/m0` 路径用例条件 skip） | **1900** | **1896** | **0** | **4** | **0** | 两次分别实跑均为 1900/1896/0/4（duration_ms 分别 66,041.73 与另一次 1faca15 全量亦 1900/1896/0/4）；4 skip = 2 个远端 SSH opt-in + 2 个 `test/m0` `external sibling typora-wt-audit/games not present in this checkout`；比 1843 多 57 项 = M98 新增 56 个 test + 裸 `node --test` 把 `test/fragment-pipeline/helpers.mjs` 作为测试文件多算的 1 项 |
| `44c2660:audit`（M107+M106 刚合入，尚未含 M110） | 临时目录 `git archive`，带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT` | **1943** | **1939** | **0** | **4** | **0** | 同上 4 skip；duration_ms 81695.25 |
| **`381131e:audit`（本次核对基点）** | 临时目录 `git archive`，带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` | **1955** | **1951** | **0** | **4** | **0** | duration_ms 80618.36；4 skip 明细：① `AUDIT_RUN_REMOTE_DOM_P0=1` 默认关闭；② `AUDIT_RUN_REMOTE_GL_TESTS=1` 默认关闭；③④ `test/m0` 两项 `external sibling typora-wt-audit/games not present in this checkout`（因在系统 temp 无外层 git 仓 sibling） |

> **关于测试数增量的已核实对应关系（含裸 `node --test` 对 `test/**/*.mjs` 的发现口径）**：公开仓 M105 评审分支 `cfadf45`（merge-base `b2134d5`，尚不含 M111）在腾讯云与本机实测全量均为 **1830 tests**；随后主干合入 **M111**（`8523fc0`）新增了测试文件 `test/perf-gate/hard-gate-integrity.test.mjs`，本任务单跑该文件 TAP 实测为 **13 tests / 13 pass / 0 fail / 0 skip**，恰好对应 `1830 + 13 = 1843`（即公开仓 `a9a6f10` 与 `bcdcf77:audit` 的 1843 tests）。**M98**（`1faca15`）新增 6 个 `.test.mjs`（53 个 test）+ 1 个 `replay.test.mjs`（3 个 test）+ 1 个被裸 `node --test` 默认 glob 匹配执行的 `test/fragment-pipeline/helpers.mjs`（1 项）共 **+57**，对应 `1843 + 57 = 1900`（`1faca15` 与 `7326805:audit` 全量实测均 **1900**）。随后 **M107**（`a81c958`）与 **M106**（`44c2660`）合入（`git diff --name-status 7326805 44c2660` 确认仅改动 `src/dom-bridge`、`src/reconcile` 及 `test/dom-bridge`、`test/reconcile` 下测试文件，新增 3 个 `.test.mjs` 文件）：本任务带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`（0 skip）对两批精确子树分别实跑这两个目录——在 `7326805` 子树 `node --test test/dom-bridge/*.test.mjs test/reconcile/*.test.mjs` 合计为 **146 tests**（其中 `test/dom-bridge` **111**、`test/reconcile` **35**），在 `381131e` 子树分别单跑为 `test/dom-bridge` **139 tests**、 `test/reconcile` **50 tests**，合计 **189 tests**，净增 **189 − 146 = 43**（`dom-bridge` +28，`reconcile` +15），恰好等于全量 `1943 − 1900 = 43`（其余目录测试文件在 `7326805..44c2660` 间 0 改动，完全闭合）。最后 **M110**（`381131e`）新增单文件 `test/kernel/refspace-atomicity.test.mjs` 实测 **12 tests**，恰好对应 `1943 + 12 = 1955`（本核对基点 `381131e` 的全量测试规模，且 `44c2660` 到 `381131e` 的 diff 仅含 `kernel/session.mjs` 与该测试文件）。各数字均直接读自对应提交/文件的实跑 TAP 汇总与 `git diff` 文件清单核对。

### 14.21 M100（merge `abaca6a`）· 统一字体度量权威源与 L1 笔位同源（`src/font-authority/`）

- **来源与合入状态**：任务 **M100**（`feat/m100-unified-font-metrics-authority-and`），merge **`abaca6ab86b1f568fb01827ee850dc3c583e54e5`**（`git show --stat abaca6a` 核对：13 个文件、+7,537 行，含 `authority.mjs` 3,533 行、`fingerprint.mjs` 180 行、`index.mjs` 50 行、`routing.mjs` 241 行、`snapshots.mjs` 747 行，以及 7 个测试文件与 `test/font-authority/liga-fixture.mjs` 193 行），分支内含 R1–R5 评审修复提交 `721e1ef`/`0c62c7a`/`71ed219`/`a5cbd06`/`b92db9c`/`4891943`。**已合入主干，非在途**。
- **目录与位置（`git ls-tree` 实查，确为 `src/font-authority/` 而非其他名字）**：`src/font-authority/` 共 **5 个 `.mjs`**；对应测试目录 **`test/font-authority/`**（8 个文件，其中 7 个 `.test.mjs`：`font-authority.test.mjs`（12 项）、`review-r1-regressions.test.mjs`（15 项）、`review-r2`（6）、`review-r3`（6）、`review-r4`（4）、`review-r5`（3）、`source-hygiene.test.mjs`（3），合计 49 个 test，外加纯字节 GSUB `liga` TTF 构造器 `liga-fixture.mjs`）。
- **核心机制与同源接口【代码实证】**：
  - **统一绑定标识**：每个活动绑定 `binding.authorityId` 为不可变对象 `{ sourceKind, fontHash, faceIndex, metricAlgoVersion, fontSizePx, letterSpacingPx, fontKerning }`（`DEFAULT_METRIC_ALGO_VERSION = 'audit-metrics-v1'`），内部另配 `fontKeyId`（字体面分配键）、`fontProfileHash`（字形探针 profile 哈希）与 `FontGenerationController` 的 `metricsRev`/`epoch` 代次守卫；字体字节变更或 `epoch`/`metricsRev` 变化会使旧 `AdvanceCache` 与旧 `penRun` spec 失效关闭（`fastPath:false`）。**注意字段名区分**：`src/` 中既有 `fontMetricsId` 出现在 `src/lk2/frame.mjs`（`computeFontMetricsId(style)` canonical FontSignature FNV-1a32，写入样式记录）与 `src/ir/lk2-patch.mjs`（`validateTypedStyleRecord` 校验 `font_metrics_id`），而 `font-authority` 自身的绑定标识是 `authorityId`/`fontHash`/`fontKeyId`；两者属于不同抽象层，不可混写为一个字段。
  - **SFNT 指纹与 `fontHash`/`faceIndex` 绑定**：`fingerprint.mjs` 解析 TTF/TTC SFNT 表目录（含 `faceIndex`），计算 FNV-1a32 字体指纹与 `hasLigaFeature`（检查 `GSUB` 表 `liga` feature）；注册 `.rfa1`（M96 格式，96B 固定头）或 `.fbm1`（M56 Canvas 预烘格式，72B 固定头）快照时可要求与真实字体 SFNT 指纹匹配（R1 修复 `0c62c7a` 强制 face 级指纹核对），并拒绝无 `fontHash` 来源证明、跨字体 `fontHash` 不符、`faceIndex` 不符、`metricAlgoVersion` 不符、环境标签缺失等预构建 `AdvanceCache`（`REJECT_REASONS` 共 21 个显式拒绝码，预建缓存绑定后度量一律经 FontShaper oracle 复核）。
  - **与 L1 `penRun` / `TextBundle` / `text-pack` 同源**：`FontMetricsAuthority` 内部直接复用 M26 `src/text-l1/pen-run.mjs` 的 `penRun`/`measureSlotText`/`createTextAdvanceProvider`、M53 `src/text-pack/` 的 `packTextRun`/`createTextSlotPacker` 与 `src/lk2/frame.mjs` 的 `encodeTextBundle`/`normalizeTextBundle` 及 M72/M79 `FontShaper`/`createFontShaperAdvanceProvider`。测试断言布局累计笔位 `layoutPenX`、`penRun.x` 与绘制 `TexInstance` 笔位 `texPenOriginX` 逐点相等（`maxPenRunDeltaPx < 0.01px`），`buildTextBundle` 可被自有 `audit_layout_kernel.wasm` 布局消费且 advance 总跨度与 `penRun.width` 一致；`createSlotPacker` 在 `bindFontFace` 切换 `letterSpacing`（如 0→2→0 或跨字体切换）后未显式锁定字距时自动跟随活动绑定字距并保持 packer 尾部清理（R3/R5 修复），`measureSlotText` 透传 `fontMetricsRev` 使 M26 能正确判 `metrics-rev-mismatch`（返回 `tier:2` 而非误放 L1）。
  - **liga 与 kerning 判定**：`hasLiga` 从 SFNT `GSUB` 表自动检测（也可由 spec 显式覆盖并受 `fontVariantLigatures`/`fontFeatureSettings` 的 `liga` 开关影响——代码注释明确 `CSS font-kerning` 控制 pair kern 而非 GSUB liga）；`fontKerning` 支持 `'auto'/'normal'/'none'` 并映射是否启用 pair kern；非零 `letterSpacing` 与 kern pair 组合有专门路由原因码 `letter-spacing-with-kern-pair`。
- **实测验证（本任务实跑）**：`node --test test/font-authority/*.test.mjs`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）→ **tests 49 / pass 49 / fail 0 / skipped 0**。**`b2134d5` 修复的 Linux 自包含问题**：原测试在无 `arial.ttf`（无 msttcorefonts）的 Linux 独立 clone 上会跳过或 `review-r5` 缺 kern pair 失败，`b2134d5` 改为优先用真实 `arial.ttf`、不存在时用 `liga-fixture.mjs` 纯字节构造的 GSUB `liga` TTF，保证 `hasLiga=true` 与 `ffi` 路由断言在 Linux 独立 clone 上**非 skip 实跑**；`review-r5` 兜底字体也补上了 `kernUnits: { 'A,V': -80 }`。
- **诚实边界（必须随证据一起引用）**：
  1. **未在 L1 实现 GSUB `liga` 替换**：`resolveShapingRoute`（`routing.mjs`）对 `ffi`、`fi`（字体有 `hasLiga` 时）返回非 `l1-direct` 路由，原因码 `gsub-ligature-sequence`（允许 `l2-layout-fallback` 或 `browser-canvas-fallback`）；组合符（U+0300–U+036F 等）、变体选择符、emoji ZWJ、非 BMP、阿拉伯/印度等复杂文字脚本、RTL 方向、`letterSpacing≠0`、`pre-wrap` 等亦全部回退非 L1 路由并给出显式 `reasonCode`。
  2. **跨字体回退未做自动多 face 整形**：绑定是单 face 粒度（`faceIndex` 严格匹配）；缺字时按 `defaultMissingGlyphPolicy` 处理（`.rfa1` 快照默认 `'glyph0'` 使用 glyph0 宽度，`live` face 默认 `'strict'` 交给 `missingGlyphFallbacks` 尝试同绑定 authority 源回退），没有自动选择系统回退字体 face 并切换字体度量的多字体回退栈；所谓「跨字体测试通过」是 `bindFontFace` 从字体 A 切换到字体 B 后 packer 跟随新绑定，而非同一字符串内混排两种字体的自动 fallback。
  3. **对 M1 全场景文字的推进定位**：M100 解决了「`.rfa1`（Rust FontShaper 单 face pair kern）与 `.fbm1`（Canvas `measureText`，可能混入 liga/tracking/平台回退）两套度量来源混表、布局 advance 与绘制笔位漂移、缓存跨字体污染」的绑定与同源问题，是 INV-14 防混表与 L1 度量一致性的关键基础；但它**没有扩大 L1 可直接处理的字符集合**（`·` 等不在简单字符集/触发非 L1 条件的文本仍回退），也**不是 M1 全场景像素硬门已通过**（M90 仍限于 4 个白名单场景，见 §14.12）。

### 14.22 M89（merge `9dc9f41`）· AOT 条件片段预烘焙与防指数回溯匹配 + 计时测试治理

- **来源与合入状态**：任务 **M89**（`feat/audit-aot-conditional-componentextension`），merge **`9dc9f4108cab925bfe5c8018621664fe02857cfe`**（4 个新增文件、+4,806 行：`tools/aot-bundler/conditional-fragments.mjs` 2,775 行、`test/aot-bundler/conditional-fragments.test.mjs` 809 行、`conditional-invariants.test.mjs` 512 行、`conditional-perf.test.mjs` 710 行）。分支含初版 `81f2c03` 及 R1–R4 修复 `4f2cfe0`（XSS 转义/共享 token/位置锚点）、`dfdae98`（逻辑 memo 键与实例数剪枝）、`5be982f`（文本变体剪枝与分隔符实例数提示）、`2c9f2dc`（cont memo 按剩余实例数 `rem` 归一与去作用域 text token 键）。**已合入主干，非在途**。
- **模型与匹配机制【代码实证】**（schema `CONDITIONAL_BUNDLE_SCHEMA_VERSION = 'aot-conditional-bundle-1'`，工具纯 Node/离线、不进运行包，源码 0 `node:` 导入、无 `eval`/`new Function`）：
  - **显式声明（`compileConditionalTemplateBundle`）**：接收基础模板与 `conditionalSlots` 列表，每个槽支持 `name`、位置描述（`slotIndex`、`m0Index`、`position`、`beforeNodeIndex`/`beforeAnchor`、`childIndex`、`elementIndex`/`gap`/`childSpan`；`beforeNodeIndex` 会解析为父节点 `childIndices` 中的 `childIndex` 锚点），`minCount`/`maxCount` 多实例重复、自定义 `separator` 以及 `before`/`after`/`empty` 包裹字符串（按纯文本转义防 XSS，R1 修复包裹串不转义与共享 token 匹配 bug）。`instantiateConditionalTemplate`/`renderConditionalHtml`/`resolveConditionalVariant`/`conditionalVariantKey` 负责渲染与变体键解析（不同变体共享 `conditionalShapeKey`）。
  - **样本归纳（`extractConditionalFragmentModel`）**：从 ≥N 个样本 HTML 字符串归纳可选兄弟片段位置（`placement.type = childSpan`/`childIndex` 与 `startChildIdx`/`endChildIdx`）与候选 `variantTemplates` 池，并在 `model.meta.conditionalInduction` 记录 `sampleCount`/`matchedSampleCount`；归纳模型亦回写为可 JSON 序列化恢复的纯数据模型（`withConditionalTemplates` 合并进 M70 AOT bundle）。`analyzeOptionalChildTemplateCoverage` 提供可选子项模板可表达性统计。
  - **memo + pruning 防指数回溯**：`matchConditionalHtml`（别名 `matchConditionalTemplate`）把 HTML 解析为 token 序列后做递归回溯匹配；`tokenLogicKey` 构造**只依赖后续匹配可达性**的逻辑状态键（cont 步骤键为 `c${fragIndex}:${step}:${rem}`，其中 `rem = max(0, totalCount - nextInstanceIndex)` 为剩余实例数；text token 的 seg 逻辑键只含静态文本 `seg.s` 与类型 `seg.k`、不含仅影响成功捕获值写入的 `scopeTag`），配合 `canFitRemainingInstances` 按剩余输入节点数与剩余实例数 min/maxCount 做可行性剪枝。一致性由暴力对照保证：`__matchConditionalHtmlWithOptions(m, html, { disableFailCache: true, disablePruning: true })` 与公开接口在数百至数千组 fuzz 样本上 `matched`/`variantSelection`/`slotValues` 完全一致。
- **M0b 组合匹配率实测口径与数字【测试断言 + 本任务实跑核对】**：
  - **M0b 真实运行时 `componentExtension` 写入回放匹配率 = 213/213（100%）**：`test/aot-bundler/conditional-fragments.test.mjs:632-772`（测试 ⑤）读取已入库的 `reports/m0b/runtime-clash-royale.json` 与 `m0a-template-skeletons` 快照，定位 `attribution.recordAttribution` 中 `tier === 'componentExtension'` 的全部 **213 次写入**（合计元素节点权重 1,649），按 `seq` join `runtimeCapture.markupSamples.text`（要求 `truncated === false`），选用条件 AOT 模型 `src/main.ts:363:10` 或 `src/main.ts:441:19` 经 `JSON.parse(JSON.stringify(...))` 序列化恢复后执行 `matchConditionalHtml`，断言 **`matchedCount = 213`、`byteIdenticalCount = 213`（重渲染与原始 HTML 逐字节相等）、`shapeKeyMatchCount = 213`（`componentShapeKey` 与 M0b 归因一致）**。本任务在全量测试日志中直接看到 `[M89 real-data] ... M0b componentExtension matched & byte-identical=213/213`。
  - **口径边界**：这 213 次是 M19 在 **clash-royale 单款游戏**采样中已被 M19 归为 `componentExtension`（模板+条件插值扩展）且被两个选定模板覆盖的写入（M0b 总 `innerHTML` 364 次中 `componentMatched` 为 327 次 = 89.84%，其中 `exactComponent` 114 次走精确模板即可，`componentExtension` 213 次 = 58.52%）；**不是 9 款游戏、也不是全部未匹配模板的通用 100% 匹配率**。M0b 本身也不是干净计时窗。
  - 其他测试内组合覆盖【代码实证】：显式声明 2 个条件槽 × 3 变体选项 = **9 种组合**全部 DOM 等价且 round-trip；自动归纳测试以 **14 个训练组合**（要求 ≥12 样本）训练出 3 个可选兄弟位置（`matchedSampleCount = 14`），在 **16 个未出现在训练集中的组合**中抽取 10 个未见随机组合 100% 匹配并 DOM 等价；`analyzeOptionalChildTemplateCoverage` 在 clash `totalTopTemplates=11`、`childTemplatesInReport=6` 下统计 `templatesWithFragmentSlotPlaceholder=4`、`expressibleSingleOptionalChildCount=4`、`childTemplatesExpressibleCount=2`（`src/main.ts:441:19` 与 `363:10`）；模型不变量 sweep 对每类模型验证 **≥16 种组合**；fuzz 对照实测日志为 `cache+pruning vs brute-force` **1,394 例 0 mismatch**（348 `matched:true`、1,046 `matched:false`）与 `R3 pruning fuzz` **4,800 例 0 mismatch**（1,933 `matched:true`）。
- **回溯负控耗时（从测试断言与本次实跑读取，严格标口径）**：
  - **计时口径演进（阈值从未放宽）**：M89 初版/R4 原用 `performance.now()` 墙钟测中位数，全量并行 `node --test` 时跨进程 CPU 抢占多次打挂测试。主干三个直接提交逐步稳定测试计时方法而**预算阈值原样不动**：`b2134d5` 把 `timedMedianRun` 轮数改为 5 并取 5 次最小值（`min-of-5`）；`db9a4d7` 允许在超预算时有限补采样（最多额外 8 次，deadline `max(2000, budgetMs*4)`，指数回溯每次都超预算故无法被掩盖）；**`bcdcf77`** 把 `timedMedianRun` 计时源改为 **`process.cpuUsage()` 的 `(user + system)/1000`（进程 CPU 时间，ms）**，并把 R2 的 5 处单次 `performance.now()` 测量也统一收敛到 `timedMedianRun`（5 轮 min），**彻底排除跨进程 CPU 时间片抢占造成的墙钟膨胀**；`b2134d5` 的 min-of-5 写法在 `bcdcf77` 中保留（变量名仍沿用 `median`，代码实际取 `Math.min(...times)` 并另存 `rawMedian`）。
  - **负控硬阈值（未动）**：R2-1/R2-2（合成 3 变体 `maxCount:32`、childIndex 点插入 3 变体）负控 `n=8/10/12/16` 预算 **<300 ms**；R2-3/R2-4 真实 M0a `363:10` 双同构 `detail-stat` 变体（`maxCount:16`）混入非法兄弟节点 `WRONG_TAIL` 负控 `n=12/14/16` 预算 **<300 ms**（同模型正例 `n=16` 亦 `<300 ms` 且变体选择为 `s1`/`s2` 精确恢复）；R4-A 裸 1 文本槽变体（`['__M0_EXPR_0__']`）`maxCount:16` 尾部 `WRONG` 负控 `n=16/24/32` 预算 **<500 ms**；R4-B 2 裸文本槽变体 `maxCount:32`（`separator` 为 `"|"` 或 `""`）负控 `n=16/24/32` 预算 **<800 ms**，3 变体混合（含内嵌 `|` 模板 `'__M0_EXPR_2__|__M0_EXPR_2__'`）负控 `n=24/32` 预算 **<1000 ms**。
  - **本任务在 `bcdcf77` CPU 时间口径下实跑的负控耗时**（摘自本任务带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT` 全量 `node --test` 标准输出 `[M89 perf ...]` 日志，单位 ms；该次全量运行中 `test/aot-bundler/conditional-perf.test.mjs` **全部通过**，当次全量唯一 fail 是无关的 `test/runtime-dirty-perf` 墙钟比率项）：

| 负控场景（全部 `matched:false` 且 `variantSelection=null`、`slotValues=null`） | 阈值预算（CPU ms） | 本任务实测 CPU 时间（ms，5 轮 min） | 结果 |
|---|---:|---|---|
| 合成 3 变体 `maxCount:32` `WRONG_TAIL` `n=8/10/12/16` | <300 | `0.00 / 0.00 / 0.00 / 0.00`（CPU 时钟分辨率量化） | PASS |
| childIndex 3 变体 `maxCount:32` `n=8/16` | <300 | `0.00 / 0.00` | PASS |
| M0a `363:10` 双同构变体 rogue 兄弟 `n=12/14/16` | <300 | `0.00 / 0.00 / 16.00`（正例 `n=16` 为 0.00ms） | PASS |
| R4-A 裸 1 文本槽 `sep=""` `n=16/24/32` | <500 | `63.0 / 187.0 / 359.0` | PASS |
| R4-A 裸 1 文本槽 `sep="\|"` `n=16/24/32` | <500 | `31.0 / 62.0 / 109.0` | PASS |
| R4-B 2 裸文本槽 `sep="\|"` `n=16/24/32` | <800 | `31.0 / 141.0 / 219.0` | PASS |
| R4-B 2 裸文本槽 `sep=""` `n=16/24/32` | <800 | `156.0 / 360.0 / 703.0` | PASS（贴线，`n=32` 703 < 800） |
| R4-B-mix 3 变体（含内嵌 `\|`）`n=24/32` | <1000 | `484.0 / 860.0` | PASS |

  - 另附 M89 R4 修复提交报告中的历史对照（非本任务实测，仅作根因说明）：修复前 `sep=""` 2 裸文本槽 `n=32` 回溯超 10s 被强杀、评审基线 n=24 达 7.89s，R4 逻辑 memo 键改 `rem` 后降到百毫秒级。**边界**：上述均为纯 Node 字符串模板匹配 CPU 微基准，不是浏览器运行耗时，更不等于 M0b/M1/M2 里程碑硬门通过；`test/aot-bundler/conditional-*.test.mjs` 本任务单组实跑 **30 tests / 30 pass / 0 fail / 0 skip**。

### 14.23 M101（merge `56ac02c`）· GL 计数器硬门工具与自检（验证包装器/裁决器，不是真游戏 GL 门已过）

- **来源与合入状态**：任务 **M101**（`feat/m101-gl-counter-wrapper-lossless-self-ch`），merge **`56ac02c10b2df7f7585dd0232178c5f10bb33a61`**（13 文件、+9,491 行），**已合入主干，非在途**。
- **关键文件与落盘报告【代码实证】**：
  - `tools/gl-gate/gl-counter-init.mjs`（`AUDIT_GL_COUNTER_VERSION = 2`，`buildAuditGlCounterInitScript`）：页面 init-script 计数包装器，文件头明示 **zero `node:*` imports and zero `Proxy` usage**，通过包装 `WebGL2RenderingContext.prototype` 方法与 `HTMLCanvasElement.prototype.getContext`（亦支持实例级包装与 `unwrap` 恢复原函数引用）实现计数；提供 `beginUiPass(kind)/endUiPass(kind)`/`uiPassDepth` 显式作用域归属（`UI_PASS_KINDS`：batch/slot/backdrop/text/direct 等，`uiPassDepth=0` 时的 draw 计入 `otherDrawCalls` 从而剔除 Three 外部渲染）；统计 draw calls（`drawArrays`/`drawArraysInstanced`/`drawElements`/`drawElementsInstanced` 与实例数 `instancesDrawnTotal`）、FBO 绑定/切换/冗余绑定（per-context 影子绑定态 WeakMap，跨 context 隔离，`resetCounters()` 默认只清计数保留影子绑定态）、`useProgram` 调用/切换、`uniform*` 调用、buffer/纹理上传等；`wrapSelfCheck` 为只读自检。
  - `tools/gl-gate/gl-gate-evaluator.mjs`：纯 JS 硬门裁决器 `evaluateGlGates(records, options)`，`GL_GATE_THRESHOLDS = { battleNoBackdrop: 40, battleTwoLiveBackdrop: 120, deckScrollPrebaked: 45, deckScrollLive: 100 }` **锁死**（`options.thresholds` 只准传更严值，放宽会被判 `threshold-loosening-attempt:*` 并 `invalid`）；固定 `mean-and-median` 判定规则（单场景 pass 要求参与 UI 绘制帧的 `mean` 与 `median` 同时 ≤ 阈值）；递归扫描 options、envelope、records、场景 map、帧 `window`/`windowInfo`/`gl` 子对象等所有来源的窗口标志（`windowValid`/`chromeLockHeld`/`wrapperLosslessPass`/`exclusiveWindow`）与 `pageErrors`，显式 `false`、非布尔值、跨来源 `true/false` 冲突、`uiPassDepth≠0`、恒等式不平（`allGlDrawCalls ≠ glDrawCallsUi + otherDrawCalls` 等）或非法统计值一律判 `status='invalid'`；四场景证书 `fullM1FourScenarioCertificate` 仅在默认全四场景模式、全部通过且窗口证据全齐时签发（单场景或 `requireAllScenarios:false` 永不签发）。
  - `tools/gl-gate/run-gl-gate-verify.mjs`：验证编排器（默认远端 SSH `audit-tencent` 并在 `audit-with-browser-lock` 内跑真实 Chromium，支持 `--local-mock` 纯 Node fake-GL 自检）。
  - 落盘报告：**`reports/gl-gate/gl-gate-verify.json`**（`schemaVersion=2`、`reportRevision='R1-fixed'`、`generatedAt='2026-12-24T22:12:07.269Z'`）、`GL-GATE-VERIFY-REPORT.md` 与 `png/{wrapper-off,wrapper-on,lossless-diff}.png`（已用 Node 直接读取 JSON 逐字段核对）。
- **入库报告 JSON 真实结论【报告实测】**：
  - 顶层状态：**`pass = true`**，但 **`windowValid = false`、`chromeLockHeld = false`、`formalWindow = false`、`formalM1GlGateRunOnRealGames = false`**；`remoteBrowserFlockHeld = true`、`remoteBrowserLockHeldDuringRun = true`（远端串行锁 wrapper 为 `audit-with-browser-lock (flock /tmp/audit-remote-browser.lock, AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900)`），`executionMode = 'remote-real-chromium-via-ssh-and-audit-with-browser-lock'`。环境：腾讯云 Ubuntu（kernel 6.8.0-138-generic）、Node `v22.14.0`、Chromium **`140.0.7339.16`**（`--no-sandbox --use-gl=angle --use-angle=swiftshader`，WebGL2 renderer 为 ANGLE Vulkan SwiftShader CPU 软件光栅），Playwright `1.55.0`。远端临时目录 `/tmp/m101-gl-gate-eiCc2d` 已删除且 `leftoverProcessesForTempDir=0`。
  - **`localMockSummary`（纯 Node mock）**：`mode='local-mock'`、`pass=true`、`windowValid=false`、`browserStarted=false`；8 个小节 `fboProgramUniform`/`drawAttribution`/`nestingAndExceptionSafety`/`wrapSelfCheck`/`instanceModeWrapUnwrap`/`unwrapRestoration`/`evaluatorNegativeAndPositive`/`hotPathStaticAudit` 全部 `pass=true`。
  - **真实 Chromium 自检 `scenarios`**：
    - 场景 A（`A_counterCorrectnessAndUnwrap`，`pass=true`，12 项 assertions 全 `true`）：在 `uiPassDepth=0` 先画 7 次模拟 Three draw 再画 IR batch 3（16/8/4 实例）+ text 2 + backdrop 1，实测 `otherDrawCalls=7`、`glDrawCallsUi=6`、`allGlDrawCalls=13`、`irGlDrawCallsBatch=3`/`Text=2`/`Backdrop=1`/`Slot=0`、`instancesDrawnTotal=28`，Three 7 次 draw 全部计入 `otherDrawCalls`；`fboBindCalls=18`/`fboSwitches=6`/`redundantFboBinds=12`、`useProgramCalls=6`/`programSwitches=4`、`uniformCalls=10` 精确匹配；混合 FBO target（FRAMEBUFFER/DRAW_FRAMEBUFFER/READ_FRAMEBUFFER）、双 context 交错重绑、非法 target（`invalidTarget=1`）、0 实例 drawArraysInstanced（`zeroInstanceDrawCallsUi=1` 不判 invalid）与 `unwrap` 恢复全部 PASS，结束后 `uiPassDepth=0`。
    - 场景 B（包装器无损自检，`pass`）：wrapper OFF vs ON 停稳截图 `pixelmatch` 变化像素 **0/102,400**、`delta>4` 像素 **0**、`maxDelta` **0**（≤2）、`maxBoxDelta` **0 px**（≤0.5px）；真实 GPU Transform Feedback 读回 20 实例 × 6 顶点 × vec2 共 240 个 float **完全一致**（`glError=0`）；`readPixels` FNV-1a 哈希一致（OFF=ON=`5bdef036`）；`pageErrors` OFF/ON 均 0。
    - 场景 C（非正式窗开销粗测，`windowValid=false`，**仅供参考不作低开销达标**）：每轮 60 帧 × 每帧 2,000 次 GL 状态调用、5 轮全新 context，OFF 帧中位的中位 **0.3 ms/帧**、ON **0.4 ms/帧**，配对差中位 **0.15 ms/帧**，中位差 **0.1 ms/帧**（按 2,000 次摊销约 **0.05 µs/次**）；因 `performance.now` 在 headless SwiftShader 下 0.1ms 量化且绝对增量 <0.2ms/帧，满足报告非正式参考线，但 JSON/报告明写**正式 `<3% / <0.2ms` 低开销门必须在真场景 `frameMs`/`drawMs` 正式窗另行标定**。
    - 场景 D（裁决器负例拒绝与正例自检，`pass=true`）：浏览器内负例全拒（报告 §5 列出 20 个显式用例，另加裁决器恒等式/`programSwitches>useProgramCalls` 等交叉拒绝），正例放行；阈值回读 `{40,120,45,100}`。
  - 报告 JSON 内嵌 `unitTests` 字段：`command='node --test test/gl-gate/*.test.mjs (3 files)'`、`exitCode=0`、**tests=31 / pass=29 / fail=0 / skipped=2**——报告 §8 已注明这是写盘前（3 文件、回避自引用断言）的生成器内嵌口径；merge `56ac02c` 实际入库了 **5 个** `test/gl-gate/*.test.mjs`（`gl-counter-init`、`gl-gate-evaluator`、`gl-gate-evaluator-r2`、`gl-gate-evaluator-r3`、`run-gl-gate-verify`）。**本任务在合并后代码上实跑 `node --test test/gl-gate/*.test.mjs`（带两个外部根）结果为 tests 40 / pass 39 / fail 0 / skipped 1**（1 skip 为默认关闭的 `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 SSH 测试）。
- **核心边界（硬红线）**：`pass=true` 与场景 A/B/D PASS 证明的是**「GL 计数包装器计数精确、无 `Proxy` 且可干净 `unwrap`、包装对像素与顶点输出无损、裁决器正负例判定正确」**；**它没有在任何真游戏上挂载 `mountIR` 跑正式 `windowValid=true` M1 GL 四档硬门**，入库 JSON 自己就把 `formalM1GlGateRunOnRealGames` 写为 **`false`**。此外真实接入仍需 IR 各 pass 入口与 `scene.paint`/`buildRun` 边界显式调用 `beginUiPass`/`endUiPass` 归属，并用 Three `renderer.info.render.calls` 交叉抽检（`docs/06` §5.2）。M1-4a～M1-4d 四档 GL 门**全部仍为未验/未达标**（见 §5.1 与 §14.34）。

### 14.24 M102（merge `f31c758`）DOM 桥 P0 对拍 harness，以及 M106 / M107 修复进展（严格区分在途时点与主干合入时点）

- **来源与合入状态**：M102 任务（`feat/m102-dom-bridge-p0-differential-verifica`）merge **`f31c758d56c2e5697ded754b3e1b796cf9014f17`**（18 个新增文件、+95,273 行），**已合入主干**。
- **工具与 harness 构成【代码实证】**：`tools/dom-p0-verify/` 共 16 个文件（`cases.mjs` 1,019 行定义 **146** 个独立 P0 用例；`bridge-backends.mjs` 879 行实现三臂后端；`host-adapter.mjs`、`serializer.mjs`、`normalizer.mjs` trace 比较器、`pure-mo.mjs` 纯 JS 微任务 MutationObserver 模型、`dom-storage-adapter.mjs`、`plan-executor.mjs`、`findings.mjs` 根因归类、`report-md.mjs`、`run-dom-p0.mjs` 本地/远端 SSH 编排入口、`bundle.mjs` 页面打包、`browser-entry.mjs` 等）；测试 `test/dom-p0-verify/dom-p0-verify.test.mjs`（本任务实跑 `test/dom-p0-verify` 目录为 **tests 20 / pass 19 / fail 0 / skipped 1**，1 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` 远端 SSH 重跑默认关闭）。
- **入库基线报告 `reports/dom-p0/dom-p0-results.json` / `DOM-P0-DIFF-REPORT.md` 精确数据【报告实测，用 Node 读 JSON 核对】**：
  - 元数据：`schemaVersion='dom-p0-results/1'`、`mission='M102'`、`generatedAt='2026-12-24T22:20:05.051Z'`、`oracle='Tencent Cloud native Chromium 140 real DOM (armMode="chrome-native"); never typora shim'`。环境为腾讯云 `audit-tencent` Linux x86_64、Chromium **`140.0.7339.16`**（`--no-sandbox`，`viewport 800×700, DPR=1`）、Playwright `1.55.0`、远端串行锁 `audit-with-browser-lock`；`coverageBoundary.formalTimingWindow=false`，明确**非正式计时窗，不作为 M1/M2 性能达标或 `windowValid=true` 基线证据**。
  - **两臂通过率（Oracle 为 `chrome-native`）**：`pure-js-bridge-core` **`pass=117`、`fail=29`、`passRate=0.8014`（117/146 = 80.14%）**；`bridge-over-dom-adapter` **`pass=121`、`fail=25`、`passRate=0.8288`（121/146 = 82.88%）**。`mismatchList` 共 **54** 条（29+25，按「用例 × 臂」计），`findings` 归为 **13** 个根因分组（D-EVENT-01/02/03、D-DS-01、D-CL-02、D-ATTR-01、D-ATTR-02、D-CL-01、D-HTML-01～05）。
  - **自检 `selfCheck`**：**`gatesPassed = true`**；`chromeNativeDeterministic=true`（`chromeNativeRunsCompared=2`）、`pureJsCoreDeterministic=true`、`bridgeOverDomAdapterDeterministic=true`；`negativeControlsTotal=3`（`ev-001` 交换事件顺序、`ev-005` 破坏 once 抑制、`ds-003` 篡改 dataset 删除同步），`negativeControlsDetected=3`、`negativeControlsAllDetected=true`。
  - **分类明细（pure-js / dom-adapter，分母为类别用例数）**：`dataset` **14/16 与 14/16**、`classlist` **8/18 与 9/18**、`attributes` **13/18 与 14/18**、`innerhtml` **24/30 与 25/30**、`coalesce` **8/8 与 8/8**、`events` **28/32 与 28/32**、`activation` **15/16 与 16/16**、`geometry` **7/8 与 7/8**。
  - **三条覆盖边界（来自 JSON `coverageBoundary` 与报告 §1.1/§2/§2.1，引用数字必须带上）**：① `innerhtml`/`coalesce`/`activation` 类别设 **`compareMo=false`**（桥 `TreeMutationObserver` 与 W3C MO 机制不同，不比对中间态 MO 批次条数，但事件序列、`outerHTML`/`innerHTML`/`textContent`、属性与 `dataset` 终态仍 100% 严格比对）；`dataset`/`classlist`/`attributes`（除 `attr-011` 外）严格比对 MO。② `pure-js-bridge-core` 的 checkbox 默认激活/label 转发由 harness 宿主输入层按 `docs/05 §6.2.1` 契约实现（非 `events.mjs` 提供），MO 为纯 JS 模拟，盒模型为受控近似，HTML5 树构建只做常用子集；`bridge-over-dom-adapter` 底层存储与 `innerHTML` 回退解析/`getBoundingClientRect`/原生 MO/序列化来自原生 DOM，**只证明桥守卫、事件包装与拦截桥未破坏原生 DOM 语义，不证明纯 JS 解析器独立等价**。③ 8 个 `coal-*` 用例的同帧写队列与屏障触发时机由 **harness 宿主层编排**（调用桥纯函数 `coalesceSameFrameWrites` 做按目标合并），不证明桥内部自研调度器自主批处理与 Chrome 等价。
- **后续修复进展——三种时点严格分层（绝不混淆「在途」与「已合入」）**：
  - **时点 A：简报发出时主干核对点 `bcdcf77`（2026-12-25 08:29:41 +0800）——M106 与 M107 均「在途未合入」**：
    - **M106（分支 `feat/m106-fix-verified-src-dom-bridge-p0-sema`，当时状态 active，正在 R1/R2 评审修复，未合入主干）**：在分支工作区把 `pure-js-bridge-core` 对 `dom-p0-results.json` 落盘 Chromium 140 Chrome trace 的**本地纯 Node 重放**推进到 **130/146**，且**原 117 个 PASS 零退化（`pass→fail = []`）**。当时新增 `fail→pass` 的 13 例精确为：`ds-011, cl-009, cl-010, cl-011, cl-012, cl-017, attr-012, html-013, ev-002, ev-004, ev-024, ev-025, act-008`。剩余 16 个未匹配：D-ATTR-01 同值不投递 MO 刻意取舍 8 例（`ds-014, cl-005, cl-013, attr-002, attr-013, attr-015, attr-016, geo-008`）、D-HTML-03 保留 Text 身份 2 例（`html-010, html-015`）、当时尚在 `src/reconcile/skeleton.mjs` scope 外的 HTML5 解析 3 例（`html-019, html-020, html-029`）与 D-CL-01/宿主序列化/工具模拟层 3 例（`cl-004, cl-014, cl-007`）。
    - **M107（分支 `feat/m107-html-parser-newline-comment-and-str`，当时同样在途未合入）**：修改 `src/reconcile/skeleton.mjs` 与 `reconcile.mjs`（HTML5 输入流换行归一、注释解析与含注释模板回退宿主解析、游离 `</p>` 补空 `<p>` 恢复），在其分支工作树中把 **`html-013`、`html-019`、`html-020`、`html-029` 四例在 `pure-js-bridge-core` 臂转为 `matched: true`**。M107 单分支本地纯 Node 重放总通过数由 **117/146 提升到 121/146**（恰为新增上述 4 例、0 退化；M107 分支报告另记录其用本机 Chrome 159 跑 DOM 臂相对已提交 Chromium 140 trace 由 121/146 到 125/146，同样 +4 例）。M107 交卷报告亦诚实指出：仅 DOM（不含 MO）比对中这 4 例早已 DOM 一致，初版全 trace 匹配受注释/换行回退时 `host-adapter.mjs` 纯 JS fallback parser 逐个 `appendChild` 产生多条 MO 记录影响，需通过回退宿主解析让 DOM/innerHTML 终态与事件满足官方 `compareMo` 口径。
    - **本任务对上述在途证据的独立复核**：任务执行中（2026-12-25 08:46 +0800 前后），本任务用纯 Node 只读脚本对 M106 分支工作树（当时 HEAD `97ecc76` 与随后更新 `e9b9277`）和 M107 分支工作树（当时 `aba855b`）分别 import 各自的 `tools/dom-p0-verify` 重放落盘 `r.traces.chrome`，实测确认：M106 分支 `pure-js` **130/146、原 117 例退化列表 `[]`、新增 13 例与上面清单完全一致**；M107 分支 **`html-013/019/020/029` 四例 `matched` 全部由 `false` 变为 `true`、全 146 例通过数 121/146**。（注：`bridge-over-dom-adapter` 臂调用 `createBridgeBackend` 在无 `document`/`window` 的纯 Node 下会抛 `'bridge-over-dom-adapter requires real DOM document/window (run inside Chromium)'`，因此纯 Node 只能重放 `pure-js` 臂，不能伪造 dom-adapter 数字。）
  - **时点 B：本文定稿核对基点 `381131e`（2026-12-25 09:00 +0800）——M106 与 M107 已正式合入主干**：
    - M107 于 **08:54:41 +0800** 以 merge **`a81c958`** 合入，M106 于 **08:55:15 +0800** 以 merge **`44c2660`** 合入（详见 §14.32）。
    - 本任务在 `381131e` 精确 `git archive` 子树上执行纯 Node 本地重放：M106 和 M107 的改善合并叠加并略有协同变化——`pure-js-bridge-core` **通过数 = 133/146**，`basePass=117` 中 **`pass→fail` 退化列表为 `[]`（0 退化）**，相对基线 `fail→pass` 共净增 **16 例**，精确清单为：`ds-011, cl-009, cl-010, cl-011, cl-012, cl-017, attr-012, html-013, html-019, html-020, html-029, ev-002, ev-004, ev-024, ev-025, act-008`（即 M106 单支的 13 例 + M107 分支独有的 `html-019`/`020`/`029` 3 例；`html-013` 两边都已修，合并后只计一次；133 = 117 + 16）。
    - 入库文件 `reports/dom-p0/dom-p0-results.json` 与 `DOM-P0-DIFF-REPORT.md` **未被 M106/M107 修改**（二者 scope 均只允许改 `src/` 与 `test/`），因此仓库里的正式报告基线仍然是 **117/146 与 121/146**；**133/146 是在 `381131e` 源码上用已落盘 Chromium 140 Chrome trace 重放 `pure-js` 臂得出的本地计算结果**，尚未重跑远端 Chromium 重新生成入库报告，也没有更新 `bridge-over-dom-adapter` 臂的新成绩。

### 14.25 M105（merge `eb1a260`）公开仓跨平台测试 0 fail、`b2134d5` Linux 自包含与 `3de08d7` delta-probe 扩容丢区间真 bug 修复

- **来源与合入状态**：任务 **M105**（`feat/m105-standalone-public-clone-cross-platf`），merge **`eb1a2602d98bc0a05f50a73fbc2016d3a629823d`**（2026-12-25 07:54:53 +0800，18 文件改动，含分支提交 `d9281b9` 与合入主干 `b2134d5` 后的 `cfadf45`）。**已合入主干，非在途**。相关前后主干直接提交：`3de08d7`（07:22:41，`delta-probe` 真 bug 修复）、`b2134d5`（07:31:10，M100 Linux 自包含与计时稳定）。
- **M105 要解决的公开仓干净 clone 失败背景**：Chief 在腾讯云对公开仓 `Fzcpp/audit` 匿名干净 `git clone` 后跑纯 Node `node --test`，发现 **7 个失败**（在无 `D:/Projects2027` 盘、内存较小的 Ubuntu 24.04 环境暴露，本机被硬编码路径与充足内存掩盖）。M105 按三类根因修复：
  1. **M83 `bench-baseline` 外部资产路径硬编码（4 项 ENOENT）**：原 `tools/bench-baseline/probe.mjs` 与 `probe-method-sim.mjs` 硬编码 `'D:/Projects2027/lowpoly-game/typora-wt-layout/out/captured-idle-frames.json'`、`'.../out/analysis-41fca03'`、`'D:/Projects2027/lowpoly-game/typora-perf/out/b18-step2d/throughput-baseline-405bc22.json'`，Linux 上 `test/bench-baseline/probe-method.test.mjs` 报 ENOENT，另有 `runKernelStepProbeV2 status 失败重试使用全新实例` 测试因硬编码 wasmDir 提前 ENOENT 未进入重试分支。修复后（本任务实读 `probe.mjs:21-148` 核对）：
     - 导出 `KERNEL_PROBE_ASSET_RELATIVE_PATHS`（相对路径 `out/captured-idle-frames.json`、`out/analysis-41fca03`、`out/b18-step2d/throughput-baseline-405bc22.json`）与 `KERNEL_PROBE_ENV_VARS`（`AUDIT_KERNEL_PROBE_FRAMES_JSON`、`AUDIT_KERNEL_PROBE_WASM_DIR`、`AUDIT_KERNEL_PROBE_BASELINE_JSON`、`AUDIT_TYPORA_PERF_ROOT`），由 `resolveKernelProbeAssetPaths(options)` 按 **显式 options/CLI 参数 → 环境变量 → `AUDIT_TYPORA_ROOT`/`AUDIT_LAYOUT_ROOT` 兄弟目录与 `git-common-dir` 推导主根下的 `typora-wt-audit`/`typora-wt-layout`/`typora-perf` → audit 本地相对路径** 解析，**0 个 `D:/` 硬编码字面量**。
     - `probe-method-sim.mjs:45` 新增内置常量 **`FROZEN_THROUGHPUT_BASELINE_405BC22`**（6 个字段：`4152.7 / 1905.7 / 7620.7 / 6220.1 / 1883.7 / 15733.5`，M105 评审逐项核对与外部真实 `throughput-baseline-405bc22.json` 的 `newBaseline` **逐值相等**，未篡改），使纯参数/纯模拟 CLI 测试不依赖外部 JSON 文件即可运行；外部冻结产物存在时核对一致性、不存在时条件 `t.skip`。
     - 重试测试改用自造真实可实例化的最小合法 WASM module（在 `result_ptr+6` 写入真实 LKO2 status 字节）走真实 `runKernelPassTimes` 判定重试与抛错，独立 clone 中**实跑不 skip**。
     - 外部 kernel 探针资产缺失时探针回退 `cpu-loop-v2-fallback`（`fallbackFrom` 标记原探针、`fallbackReason: 'kernel-probe-assets-unavailable'`）；**硬门安全核实**：`cpu-loop-v2-fallback` 不产出 `ratioValues` 数组，未改动的 `lock-lib.mjs` `evaluateWindowValid` 因 `ratioValues.length > 0` 不满足而判 `preWindowOk/postWindowOk=false` → `windowValid=false`，CPU 回退绝不会洗绿成 `kernel_step` 正式窗。`PROTOCOL_POLICY`（0.75/1.25、25%、load 60%）与 `KERNEL_PROBE_V2_METHOD`（9×5、CV 0.03、threshold 25）零改动，`lock-lib.mjs` 0 行 diff。`wrapper.mjs`/`runner.mjs` 的 `chromePath` 改为 `CHROME` → Windows `PROGRAMFILES` 拼接 → 空字符串（空时交 Playwright 默认浏览器），不绕过 `chrome.lock`。
  2. **M103 `hotpath-audit` OOM（SIGABRT）与报告确定性耦合**：原 `test/hotpath-audit/measure-and-report.test.mjs` 断言实时默认扫描（文件数随 `src/` 合入从 29 变 33）与已提交 `reports/hotpath-audit/hotpath-audit-results.json` 全等——后续合入 `src/render-plan/soa/` 等新文件后必然失败；且在腾讯云 Linux Node 22 上 `assert.deepEqual(committed.scan, freshScan)` 断言失败时，Node 22 断言 diff 生成器为约 2MB 的大对象构造差异字符串分配超 **2GB** 内存，撑爆默认 ~2GB 堆触发 `FATAL ERROR: Reached heap limit Allocation failed (OOM)` SIGABRT（即便纯静态扫描测试 T4/T5 也会 19s OOM）；同时 benchmark 子进程传 `--max-semi-space-size=128 --min-semi-space-size=128`（128MB 大半空间加速老生代膨胀），测试文件内多个用例各自重复 spawn 全量 15 批基准（每次 12–16s）进一步放大内存驻留。修复后（本任务读 `tools/hotpath-audit/measure-hotpath.mjs:16-17` 核对）：
     - `DEFAULT_MEASURE_OPTIONS.semiSpaceSizeMb` 由 **128 改为 16**，新增 **`maxOldSpaceSizeMb: 1024`**，所有基准子进程统一传 `--max-semi-space-size=16 --min-semi-space-size=16 --max-old-space-size=1024`；批间让出由 `setTimeout(0)`（Windows 钳制约 12ms）改为 `setImmediate`。
     - 测试与报告解耦：测试顶层用**懒加载单例 Promise 共享同一次全量基准结果**（15 批仅跑一次，不重复 spawn 3 次）；大对象比较改用紧凑 `JSON.stringify` 避免 Node 22 diff 生成器超 2GB 分配；排序由 `localeCompare`（受系统 ICU 影响）改为确定性 code-unit 比较；断言改为「同一组显式 `targets` 文件列表重扫结果完全一致 + `runFullAudit` 多次写盘逐字节相等 + committed 报告内部自洽（`files.length === summary.fileCount` 等）+ 以其已收录文件子集为 `targets` 重扫不受新增 `src/` 目录干扰」。M105 用正式 CLI 重新生成了 `reports/hotpath-audit/hotpath-audit-results.json` 与 `.md`（当前 `scan.summary.fileCount=33`、`totalFunctionCount=1432`），非手改数字。遵守与在途 M108 的协调裁决：不断言 `textBundleContentKey` 必须调用 `JSON.stringify`，只断言 `jsonStringifyCallsPerOp ∈ [0,1]` 且 `jsonHookRestored===true`。
  3. **M78 `mountir-kernel` 缺外部基线硬失败改 ADR-021 条件 skip**：`test/mountir-kernel/review-r3-regressions.test.mjs:148` 等处原先 `assert.ok(baselinePath, '... non-skip')`（缺 `AUDIT_TYPORA_ROOT` 时报 `'baseline LK2 wasm must exist on this machine — non-skip'`），改为 `findBaselineWasmPath` 按 options/env/manifest 相对路径/`git-common-dir` 解析（去除硬编码 `D:/`），缺失时 `t.skip('baseline LK2 wasm not present (optional oracle)')` 后 return，**有基线时完整实跑不 skip**。
- **主干直接提交 `b2134d5`（2026-12-25 07:31:10，`test(audit): make liga and metricsRev tests self-contained on Linux and perf gate contention-resistant`）**：在 M105 合入前由 Chief 直接落在主干、并被 M105 merge 纳入（M105 评审 merge-base 即 `b2134d5`），改动 3 个测试文件：① `test/font-authority/font-authority.test.mjs` 把原先 `if (SYSTEM_ARIAL)` 才执行的 `arial.ttf` `hasLiga=true` / `ffi` `gsub-ligature-sequence` 断言改为「有真实 `arial.ttf` 且 `hasLiga===true` 用 `arial.ttf`，否则用 M100 纯字节 `buildGsubLigaTtf` fixture」，使 Linux 无 msttcorefonts 环境**不 skip 必跑**（并保证 `metricsRev` 相关断言自包含）；② `test/font-authority/review-r5-regressions.test.mjs` 为兜底合成 TTF 补 `kernUnits: { 'A,V': -80 }`；③ `test/aot-bundler/conditional-perf.test.mjs` 把 `timedMedianRun` 轮数 3→5 并采用 min-of-5 抗竞争（随后 `db9a4d7` 加有限超预算重采样、`bcdcf77` 改 `process.cpuUsage` CPU 时间计时，阈值全程未动）。
- **主干直接提交 `3de08d7`（2026-12-25 07:22:41，`fix(audit): preserve dirty ranges across probe capacity growth beyond 128 and stabilize O(K) test`）——M82 `delta-probe` 真 bug 根因与修复**：
  - **影响代码**：M82（merge `7faf801`）合入的 `src/fallback-policy/circuit/delta-probe.mjs` 中 `DirtyProbeLayout`（默认 `_rangeCap` 容量 **128**）的 `collectFromDirtyRanges` / 区间归并路径。
  - **根因**：函数在区间数量 `ranges.length`（即 K）**超过初始容量 128** 时，原代码先 `const sArr = this._rangeS; const eArr = this._rangeE;` 缓存数组引用，再调用 `this._ensureRangeCapacity(len)`。扩容后 `_rangeS`/`_rangeE` 被替换为更大的新 TypedArray，而局部变量 `sArr`/`eArr` 仍指向**已被丢弃的旧数组**——后续归并结果写进旧数组，`this._rangeS`/`_rangeE` 保持全 0，导致返回的脏区间全为 0、**K > 128 的脏变更被漏报为 0 个脏槽位**（`git show 3de08d7` 实测源码 diff 仅 4 行 `+/-` 顺序调整，另有测试更新）。
  - **修复**：改为先 `this._ensureRangeCapacity(len);` 完成可能的扩容，再 `const sArr = this._rangeS; const eArr = this._rangeE;` 读取当前有效数组引用（`audit/src/fallback-policy/circuit/delta-probe.mjs`）。
  - **回归测试（`test/fallback-circuit/delta-probe.test.mjs`）**：新增测试 `'delta probe preserves every dirty range across internal _rangeCap growth (K = 127, 128, 129, 200, 256, 500 > default 128)'`，循环覆盖 **`[127, 128, 129, 200, 255, 256, 257, 500]`** 非重叠 strided 区间逐一核对输出区间与槽位计数，并稳定化 O(K) 计时测试（充分 warm-up 500 次 + 7 轮交错批中位数，`K 32→128` 比值约束在 `(1.5, 8)`、`K 128→256` 在 `(0.8, 4.5)`）。本任务实测 `node --test test/fallback-circuit/*.test.mjs` → **tests 53 / pass 53 / fail 0 / skipped 0**。这是真实代码逻辑 bug 的修复，不只是测试治理；但同样属于纯 Node 算法层验证，未替代浏览器 M2 O(|Δ|) 实测门。
- **M105 实测验证数字（M105 交卷报告与独立评审记录 + 本任务复核）**：
  - **腾讯云 Linux `env -i` 无 `AUDIT_*` 环境独立目录全量测试（强验收口径）**：环境 `audit-tencent` Ubuntu 24.04、Node **v22.14.0**；代码以 `git archive` 打 tar 包传至远端 `mktemp -d /tmp/m105-verify-XXXX` 解压并剥离 `audit/` 前缀（**无 `.git`、无兄弟 `typora-wt-audit`/`games` 目录、无 `node_modules`、无 `D:` 盘**）；执行命令 `env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp LANG=C.UTF-8 timeout 300 /usr/local/bin/node --test`。
    - **M105 合入时点结果（M105 交卷报告与 reviewer `m105-rev-r2` 独立复核一致，reviewer 跑 `cfadf45`）**：**`exitCode = 0`，`tests = 1830`、`pass = 1722`、`fail = 0`、`skipped = 108`、`cancelled = 0`**（duration_ms 约 60,969 / 62,087ms）。108 个 skipped 经 reviewer 逐条聚合核查全部为外部基线/冻结吞吐资产/外部 games 根/pixelmatch/esbuild/系统字体/opt-in SSH/Windows 平台护栏等**按契约条件 skip**，无自包含核心测试被洗成 skip；日志 `ENOENT=0`、`heap limit/Allocation failed=0`；跑完远端目录已 `rm -rf`、无残留 `node` 进程。对照修复前同一独立快照：`tests=1740 / pass=1634 / fail=6`（另含早先公开仓报告的 `mountir-kernel` 失败合计 7 项问题）。
    - **本机 Windows worktree 全量 `npm test`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）**：M105 报告 **1830 tests / 1828 pass / 0 fail / 2 skipped / exit 0**（2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0`/`AUDIT_RUN_REMOTE_GL_TESTS` 默认关闭）；reviewer 在隔离无 `.git` 导出目录带两个 env 跑 `cfadf45` 实测 **tests=1830 / pass=1826 / fail=0 / skipped=4**（另 2 skip 为临时目录不在 git 内时 `../games` sibling 解析测试按原逻辑条件 skip）。
  - **M105 合入后公开仓 `a9a6f10`（含 M111，tree 与 `bcdcf77:audit` 相同）规模变为 1843 tests**：本任务在本机 Windows 对 `bcdcf77:audit` 精确 `git archive` 独立目录做 `env -i` 隔离实测为 **1843 tests / 1751 pass / 0 fail / 92 skipped / exit 0**（详表见 §14.20），证实 **1843 tests / 0 fail** 全量规模与零失败结论成立（pass/skip 分布因 OS、平台字体与外部条件项不同而不同；在带 `AUDIT_*` 且 sibling 可解析的环境，skipped 主要来自默认关闭的远端 SSH opt-in 与无 git 根时的 sibling 探测）。

### 14.26 M111（merge `8523fc0`）· perf-gate outerMeta 交叉核验、policy 只准收紧与硬门防篡改

- **来源与合入状态**：业务任务 **M111**（Tower mission id 为 `M111`，title 前缀 `M112`，分支 **`feat/m112-perf-gate-outermeta-cross-check-and`**；阅读 `git log` 时以分支与 merge SHA 为准），merge **`8523fc0c18fc2a5888e70a97773e6405d02cb95f`**（2026-12-25 08:23:03 +0800），改动 3 文件（+1,354 / −274）：`src/perf-gate/evaluator.mjs`、`src/perf-gate/window-validator.mjs`、新增 `test/perf-gate/hard-gate-integrity.test.mjs`（725 行，含分支提交 `6a36a7b` 与 R1 P2 修复 `c4f70ca`）。**已合入主干，非在途**。
- **核心改动【代码实证（`git show` 与当前源码 `grep` 核对）】**：
  1. **`outerMeta` 现场交叉核验（`resolveWindowContext`）**：当 `report.outerMeta` 或 `options.outerMeta` 提供原始外层元数据时（仅 `undefined` 视为未提供；显式 `outerMeta: null` 视为已提供但非对象，失败关闭判 `windowValid=false`），调用同模块 `window-validator.mjs` 的 `evaluateCleanWindow`（与 `perf-cases`/`lock-lib` 的 `evaluateWindowValid` 24 个 check key 对齐——M111 worker 开工备注确认代码实际是 **24 个 check keys**）现场复核原始证据（探针漂移比值、样本数 `minSampleCounts`、负载 `maxLoadPct`、锁/槽/进程排空、`scriptExitCode`、`lockHeldThroughout` 等）。现场复核结果与自报 `report.windowValid`/`meta.windowValid` **取 AND**：任一方 `false` 即 `false`；`report.outerMeta.windowValid=false` 更保守时也取 `false`；`exclusiveWindow` 要求自报与 outerMeta 实测同时满足；`options.requireExclusiveWindow === false` 被显式忽略并写入 `warnings`（性能计时硬门始终要求 `windowValid=true && exclusiveWindow=true`）。计时类门在窗口未验证时 `status='not-measured'`、`reason='unverified-window'`，`overallPass/allPass=false`；`windowEvidenceSource` 标记为 `'outerMeta-verified'` 或 `'self-declared'`。
  2. **policy 只准收紧（防放宽窗口判定阈值）**：`window-validator.mjs` 中 `resolveUpper` 用 `Math.min(default, raw)`、`resolveLower` 用 `Math.max(default, raw)`、`minSampleCounts` 用 `Math.max(default, raw)` 钳制 `windowPolicy`/`policy`——`probeRatioMin`（默认 0.75）、`driftRatioMin` 只能调大不能调小；`probeRatioMax`（默认 1.25）、`preLockProbeMaxDeviationPct`（默认 25）、`driftRatioMax`、`maxLoadPct`（默认 60）只能调小不能调大；`minSampleCounts` 只能调高不能调低。非法值回退默认值，任何被收紧钳制的键记入非枚举 `clampedPolicyKeys`（`relaxation-clamped-to-default`）/ `policyClampDetails`。`evaluator.mjs` 中 `M1_THRESHOLDS` 等阈值同样只准收紧。
  3. **防原型污染与 own-property 加固**：`evaluator.mjs` 新增 `hasOwn`/`ownProp` 辅助，将指标/统计元数据读取从 `'mean' in obj`、`obj[key]` 改为 `Object.prototype.hasOwnProperty.call(obj, key)` 判断（拒绝原型链上的伪造属性/污染属性），合并/克隆对象时显式跳过 `'__proto__'`、`'constructor'`、`'prototype'` 键；`window-validator.mjs` 同样以 `hasOwnKey`/`ownProp` 读取 `outerMeta.probes` 等容器（若 `outerMeta.probes` 已提供但缺 `preWindow`/`ratioValues`，按 `outerMeta` 原样判 `false` 而不拿外部独立参数补齐洗绿，独立参数只作附加 AND 约束）。对 `stats.samples` 非数组、空数组、含非有限数/负数的样本与 `count !== validCount`、`nonFiniteCount > 0` 等直接判 `statsMetaProblem` 不合法；`c4f70ca` 另加固 `formatValue`/`renderSummaryMarkdown`（导出该函数并支持单参数传 `evaluateM1Gates` 返回值），对函数、`Symbol`、循环引用或自定义抛错 `toString` 的值安全兜底输出字符串而不抛错。
- **本任务实测验证**：`node --test test/perf-gate/*.test.mjs`（带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`）→ **tests 51 / pass 51 / fail 0 / skipped 0**（其中 M111 新增 `hard-gate-integrity.test.mjs` 单独实跑 **13 / 13 / 0 / 0**，原有 perf-gate 测试 38 项全保持通过）；M111 分支提交报告另核对 `test/ms1/*.test.mjs` **10/10**。
- **明确边界（必须如实写出）**：**未提供 `outerMeta`（或值为 `undefined`）的纯自报报告仍走 `self-declared` 口径**——`evaluator.mjs:818-826` 原文即 `'windowValid=true 且 exclusiveWindow=true（证据来源：self-declared 纯自报，未提供 outerMeta 原始证据）'`，`source: 'self-declared'`。因此 M111 加固的是「提供了 `outerMeta` 时防止假自报 `windowValid=true`、防 policy 放宽与原型污染」；**它不能把纯自报报告变成已验证的干净窗证据**，也不能让当前尚未产出 `windowValid=true` 实测数据的 M1 性能指标凭空达标（当前 M1 各计时门仍因缺正式窗实测而 `not-measured`/`unverified-window`）。

### 14.27 M95（merge `3574951`）· 自有内核 SoA 到渲染计划与实例池的桥接（纯 Node）

- **来源与合入状态**：任务 **M95**（分支 `feat/audit-kernel-soa-to-render-plan-and-scen`），merge **`3574951662d529654f92310402282c817ddd4349`**（2026-12-25 06:32:11 +0800，`git show --stat`：10 文件、+6,097 行，含 R1–R4 评审修复至分支头 `fafcf76`）。**已合入主干**。
- **关键路径与导出【代码实证】**：新增 `src/render-plan/soa/` 4 个 `.mjs`（`kernel-soa-bridge.mjs`、`draw-plan-from-soa.mjs`、`instance-mapping.mjs`、`index.mjs`；`src/render-plan/` 目录 `.mjs` 数因此由 4 增至 **8**），使 `src/render-plan/` 保持目录内聚（`scene-assembler` 测试未改，桥接逻辑集中在 `soa/` 子目录）。`index.mjs` 导出 `KernelSoaRenderBridge`/`createKernelSoaRenderBridge`、`writeSoaBoxesToInstancePool`（把自有内核 stride 共享 `Float32Array` SoA 盒输出写入 `VecInstance`/`TexInstance` 实例池）、`buildDrawPlanFromSoa`/`buildPackedUploadsFromSoa`/`commitSceneBuilderFromSoa`（对接 M25 `render-plan` 与 M62 `scene-assembler`）、`uploadPoolRangesWithBufferUploader`（对接 M65 `gpu-uploader` 脏字节区间上传）、`computeSoaFieldPatches`、`resolveSoaMapping`/`readKernelSoa`、`INSTANCE_FIELD_BYTE_OFFSETS`、`createNumericClipInterner`（跨帧稳定 `clipSetId`）及 packed 与 fixed-slot 两种实例缓冲模式辅助。
- **验证与边界**：本任务实测 `node --test test/render-plan-soa/*.test.mjs` → **tests 50 / pass 50 / fail 0 / skipped 0**（测试覆盖 GPU backing store 模拟 `drawArraysInstanced` 绘制序列断言、packed 与 fixed-slot 切换 mirror 失效重传、混合 vec-a/tex-b 按 programFamily stride 生成顺序 IB、SDF/HR 字段映射等）。**边界**：纯 Node 数据/模拟 GPU backing store 证据，未在浏览器真 GPU 上以 `windowValid=true` 正式窗验证 `mountIR` 冷挂载 `≤20ms` 或真像素门；`mountIR` 默认配置亦未因此自动切换到此桥。

### 14.28 M97（merge `b102cc2` + `f1d1d20`）· wx 零 TextDecoder UTF-16 字符串池与 Acorn AST wx 源码审计

- **来源与合入状态**：任务 **M97**（分支 `feat/audit-zero-textdecoder-utf16-ir-string-p`），merge **`b102cc23f6bef035d55e44284cacbcd23cdb34e5`**（9 文件、+9,527 行）与紧随其后的主干直接提交 **`f1d1d2083acd77bb37caed13cc8fc5d37da9ed41`**（2026-12-25 06:00:08 +0800，把 `test/wx-ir-audit/acorn-ast-checker.test.mjs` 对 `src/` 扫描文件数的硬编码断言改为动态计数，以适应后续其他模块合入 `src/` 新目录）。**均已合入主干**。
- **关键路径与职责【代码实证】**：
  - `src/ir-wx/`（2 文件）：`utf16-pool.mjs`（453 行）与 `air1-pool-view.mjs`（101 行）。按 AIR1 `SEC_STRINGS` 布局（12B 头：`u32 stringCount, u32 unitCount, u32 reserved=0` + `(stringCount+1)` 个 `u32` 码元偏移 + `unitCount` 个 `u16` 码元）直接用纯 JS 读取 UTF-16 码元字符串池，**零 `TextDecoder`/`TextEncoder`、零 `node:`、零 `eval`**（对应 `docs/07` §3.4 微信小游戏 JSVM 无 `TextDecoder` 约束）。
  - `tools/wx-ir-audit/check-wx-sources.mjs`（834 行）与 `tools/wx-ir-audit/vendor/acorn/`（内嵌 vendored Acorn AST 解析器与 `LICENSE`，非 npm 依赖、零外部安装需求）：离线解析游戏/兼容层源码 AST 检查微信禁用/高风险 API（如 `eval`/`new Function`/`TextDecoder` 等），`test/wx-ir-audit/` 3 个测试文件。
- **验证与边界**：本任务实测 `test/ir-wx/*.test.mjs` **13/13 pass / 0 fail / 0 skip**，`test/wx-ir-audit/*.test.mjs` **26/26 pass / 0 fail / 0 skip**。这是纯 Node 数据层与离线 AST 静态检查能力，**不等于 wx 分包已构建或微信模拟器/真机验收通过**（M3 四层证据仍未做）。

### 14.29 M103（merge `729afe5`）· IR 包与 TextBundle 热路径分配审计

- **来源与合入状态**：任务 **M103**（分支 `feat/m103-ir-package-and-textbundle-hot-path`），merge **`729afe524e402dd3db834f77cca1e0d245f2a6f0`**（7 文件，+69,735 行，绝大部分为落盘 JSON 报告），**已合入主干**。其后测试与报告经 **M105** 重构治理（§14.25）。
- **关键路径与落盘报告【代码实证 + 报告实测】**：`tools/hotpath-audit/scan-allocations.mjs`（静态扫描函数内对象/数组字面量、spread、typed array、`new` 对象、闭包、模板字符串、for-of 迭代器分配等 16 类分配类型并按循环深度/次数加权打 `allocScore`）、`measure-hotpath.mjs`（子进程 `--expose-gc` 微基准测量单次操作堆净增长 `heapBytesPerOp` 与耗时）、`run-audit.mjs`；落盘 `reports/hotpath-audit/hotpath-audit-results.json` 与 `HOTPATH-AUDIT-REPORT.md`。
- **当前报告 JSON 摘要（本任务用 Node 读取 M105 更新后的报告）**：`scan.summary`：`fileCount=33`（M105 重生成时默认扫描的 `src/` 顶层相关模块文件数，包含当时新增的 `src/render-plan/soa` 文件；当前 `381131e` 全 `src/` 总文件数为 107，扫描范围以工具 `collectTargetFiles` 配置为准）、`totalFunctionCount=1432`、`candidateFunctionCount=426`、`functionsWithAllocations=312`、`totalAllocScore=160241`；`typeTotals` 前几项（count / score）：`template-string` 524 / 40,388，`string-concat` 4 / 20，`object-enumeration` 14 / 320，`json-stringify` 12 / 1,425，`object-literal` 553 / 27,400，`new-object` 560 / 39,768，`array-literal` 479 / 34,792，`closure` 213 / 1,470，`for-of` 155 / 3,144（注：JSON 中另有 `for-of` 相关汇总字段与 `typeTotals` 分类计数，此处按 `typeTotals` 原始键值直读）；`topOffenders` 首条为 `src/render-plan/soa/instance-mapping.mjs` `writeSoaBoxesToInstancePool` 中循环内 `throw new RangeError(...)` 模板字符串与对象构造分支（`weight=12000`，throw 分支静态权重放大所致，非热路径每次必分配）。`recommendations` 共 **5 条**。测试 `test/hotpath-audit` 本任务实测 **14/14 pass**（无环境变量也 14/14 非 skip）。
- **边界**：静态启发式分配权重与 Node 子进程微基准（`heapBytesPerOp` 受 Scavenge 回收影响）用于定位优化候选，**不是浏览器 `windowValid=true` 帧预算或 GC 停顿实测门**；报告数字是留档快照，测试已按 M105 改为不对后续无关源码行号变化做全等绑定。

### 14.30 M82（merge `7faf801`）· 统一 L3 熔断协调器与 O(K) 脏变更探针（含 `3de08d7` 修复后现状）

- **来源与合入状态**：任务 **M82**（分支 `feat/audit-unified-l3-circuit-breaker-and-del`），merge **`7faf8019c479df36c8e4a17363387bb96a2c750b`**（2026-12-25 05:46:04 +0800，13 文件、+7,599 行），**已合入主干**；其核心探针在 `07:22:41` 又接受主干直接提交 **`3de08d7`** 修复 K>128 扩容丢区间真 bug（根因与修复详情见 §14.25）。
- **关键路径与职责【代码实证】**：`src/fallback-policy/circuit/circuit-coordinator.mjs`（3,085 行）导出 `UnifiedCircuitCoordinator`/`createUnifiedCircuitCoordinator`（统一组件级 L3 回退计数、1s 窗 `>5` 次第 6 次 pin 与离屏解钉/冷却恢复，协调 M20 `TierController`、M55 `FallbackPolicy` 与 M28 调度器原先的「熔断器双份状态：一边 pin 了另一边还发 Delta」阻抗问题，`CIRCUIT_DECISION`、`ComponentProbeTracker`）与 `src/fallback-policy/circuit/delta-probe.mjs`（1,043 行，导出 `DirtyProbeLayout`/`createDirtyProbeLayout` 等，支持按脏区间列表与槽索引数组以 O(K) 工作收集变更槽/字节区间，`PROBE_STRIDE_BYTES`、`DEFAULT_RING_SIZE` 等常量）；`src/fallback-policy/index.mjs` 已 re-export 上述接口，使 `src/fallback-policy/` 文件数由 3 变为 **5**。测试目录 `test/fallback-circuit/` 含 12 个测试文件（`circuit-breaker`、`delta-probe`、`integration-bridges` 及 R1–R5 回归测试）。
- **验证与边界**：本任务实测 `node --test test/fallback-circuit/*.test.mjs` → **53 pass / 0 fail / 0 skipped**。这是纯 Node 熔断状态机与区间数据结构验证（含 O(K) 计数与线性比值断言），**真游戏浏览器端负例组件熔断触发、钉住后 native DOM 行为与性能耗时对比仍未在 M2 正式窗实测**（`src/opt-in/manager.mjs` 自有的 opt-in 级熔断与 `UnifiedCircuitCoordinator` 是两层接口，接入真游戏装配时需明确接线）。

### 14.31 M98（merge `1faca15`）· 统一片段更新调度管线与 M0b 真实写入轨迹离线回放

- **来源与合入状态**：任务 **M98**（分支 `feat/audit-unified-fragment-pipeline-connecti`），merge **`1faca156d24fa8dabd7e5fdd5b08cccbfefb7bcd`**（2026-12-25 08:41:06 +0800，12 文件、+8,189 行，含 R1–R4 评审修复 `de65b80`/`a6e1f4e`/`7a35d55`/`ca8414e` 至分支头 `ca8414e`）。**已合入主干**。注意 `src/` 下新增的是 **`src/fragment-pipeline/`**，而 `tools/` 下新增的是 **`tools/fragment-replay/`**（本任务在工作树 `ls` 时因基点 `bcdcf77` 早于 `1faca15` 曾未见二者，故上述路径与下文数字均以 `git archive 7326805` / `381131e` 精确快照核实）。
- **关键路径与接口【代码实证（`git show tower-base-20261224:...` 核对）】**：
  - `src/fragment-pipeline/pipeline.mjs`（3,293 行）与 `index.mjs`（4 行，导出 `createFragmentPipeline`/`collectLiveDomSlots` 及默认导出）与 `dom-adapter.mjs`（1,262 行，导出 `createDomAdapter`、`serializeDomChildren`、`snapshotDomNode`、`treesDeepEqual`）：把此前各自独立的 innerHTML 处理模块串成一条统一调度链——M77 `describeInnerHTMLInput` / textOnly 与 emptyClear 前置短路 → 同骨架槽 patch（M63 `classifyFragmentUpdate` 的 `patch-slots`，再经 L1 定宽 `updateTextSlot` 或 L2 文本路由）→ M24 keyed reconcile（M107 后具备注释兼容回退）→ L3 native 兜底与统一熔断协调；DOM 适配层用 WeakMap 维护外部 DOM 节点到内部槽/属性状态映射并加 keyed 节点引用不变性守卫（R4 修复）。
  - `tools/fragment-replay/replay-m0b.mjs`（632 行）：纯 Node CLI/库（可用 `node:fs`，注释明确 never launches a browser），回放只读 `reports/m0b/runtime-*.json` 中 `runtimeCapture.markupSamples` 里 `kind === 'innerHTML'` 且未 `truncated`、未 `textOmitted` 的真实 `innerHTML` 写入序列（按 `seq` 顺序，分母 N = `totalWrites`）。支持 4 种回放配置（profiles）：`physical-m63-strict`、`physical-bridge-keyed`、`site-m63-strict` 等（下表列主要的物理模型两种与 `site-m63-strict`），分桶键 `BUCKET_KEYS` 为 `textOnlyL1` / `textOnlyL2` / `emptyClear` / `slotPatch` / `keyedReconcile` / `l3Fallback` / `noop`。CLI **默认输出到 `reports/`**（`--out` 可改），本任务在临时目录 `git archive 7326805` 快照中以 `--out <临时目录>/replay-out` 实跑（exitCode=0，未写任何 worktree `reports/`）。
- **本任务实跑 M0b 离线回放精确分桶数字（`7326805` 快照，分母为 `innerHTML` 写入子集：boxhead `N=134`、clash-royale `N=364`）**：

| 游戏（innerHTML 写入分母 N） | 回放配置（profile） | `textOnlyL1` | `textOnlyL2` | `emptyClear` | `slotPatch` | `keyedReconcile` | `l3Fallback` | `noop` | DOM 一致 / 物理元素 LRU changed 一致率 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| `boxhead`（N=134） | `physical-m63-strict` | 0 (0.00%) | 70 (52.24%) | 6 (4.48%) | 0 (0.00%) | 0 (0.00%) | 54 (40.30%) | 4 (2.99%) | DOM 一致=true；LRU 重建与 Chrome `changed` 标志一致率 **100.00% (134/134)** |
| `boxhead`（N=134） | `physical-bridge-keyed` | 0 (0.00%) | 70 (52.24%) | 6 (4.48%) | 0 (0.00%) | **40 (29.85%)** | **14 (10.45%)** | 4 (2.99%) | DOM 一致=true；`planReconcileCalls=40`、`innerHtmlFullWrites=14`、`kernelStepCalls=0`（内核步计数为 0 因回放不挂真内核） |
| `boxhead`（N=134） | `site-m63-strict` | 0 (0.00%) | 60 (44.78%) | 0 (0.00%) | 33 (24.63%) | 0 (0.00%) | 21 (15.67%) | 20 (14.93%) | DOM 一致=true |
| `clash-royale`（N=364） | `physical-m63-strict` | 0 (0.00%) | 0 (0.00%) | 6 (1.65%) | 114 (31.32%) | 0 (0.00%) | 208 (57.14%) | 36 (9.89%) | DOM 一致=true；LRU 一致率 **100.00% (364/364)** |
| `clash-royale`（N=364） | `physical-bridge-keyed` | 0 (0.00%) | 0 (0.00%) | 6 (1.65%) | **114 (31.32%)** | **206 (56.59%)** | **2 (0.55%)** | 36 (9.89%) | DOM 一致=true；`planReconcileCalls=206`、`innerHtmlFullWrites=2`（仅 2 次整 HTML 兜底写入） |

- **回放报告 JSON 自带的分母说明（`denominatorStatement`，引用数字必须照抄口径）**：
  1. 分母只含 `innerHTML` 写入（boxhead **134** 次、clash **364** 次），**不含** `textContent`、`classList`、`style.setProperty`、`setAttribute`、`createElement`；而 M0b 报告标题的 L1 占比【估算】（clash `56.74%`、boxhead `9.35%`）分母是全量包装 API `wrappedCalls`（clash **18,416**、boxhead **738**），其 L1 大头来自 `style.setProperty`（`--p`）与 `textContent` 属性写，**两套分母绝对不可混比**。
  2. M0b 原【估算】规则把所有 `innerHTML` 纯文本写入归为 L2（`markupTextOnlyReplace`）、空串 `innerHTML` 归 L2 等；而在统一管线实际执行中，`textOnly` 在 L1 直写（L1 packer 准入时）或落 `textOnlyL2`（如 `physical-bridge-keyed` 下 boxhead 70 次 textOnly 落 `textOnlyL2`），`noop`（同值未变化写入，boxhead 4 次、clash 36 次）与 `emptyClear`（本回放对 `emptyClear` 短路计数为 6/6 而非源空串总数 10/35——因部分空串输入由同值 noop/既有状态分类先命中，具体以回放执行桶为准）按真实调度路径归桶。
  3. M0b【估算】的 `innerHTML` 子集 L1/L2/L3 标签对比值为 boxhead L1 0.00% / L2 89.55% / L3 10.45%，clash L1 0.00% / L2 99.45% / L3 0.55%；统一管线把 boxhead 的 L3 从 14/134（10.45%）保持或经 keyed 路由后 `physical-bridge-keyed` 为 14/134（10.45%）的 L3 写入与 40 次 keyed reconcile 分开呈现（`physical-bridge-keyed` 下 boxhead L3 仍是 14 次=10.45%，而 `physical-m63-strict` 下 L3 为 54 次=40.30%——说明 key 化分支显著减少了 boxhead 结构变化导致的整树 L3 回退）；clash 在 `physical-bridge-keyed` 下 L3 仅 **2/364（0.55%）**，其余 206 次由 keyed reconcile 承接、114 次走 `slotPatch`。
  4. 测试规模（解释 `1900 − 1843 = 57` 与定向跑 56 的 1 项差异，已实跑核实）：`test/fragment-pipeline/` 下有 6 个 `.test.mjs`（`pipeline`、`review-r1-regressions`、`review-r2-regressions`、`review-r3-regressions`、`review-r4-regressions`、`slot-details`）与 1 个 `helpers.mjs` helper。按 `test/fragment-pipeline/*.test.mjs` glob 单跑为 **53 tests / 53 pass / 0 fail / 0 skip**，`test/fragment-replay/replay.test.mjs` 单跑为 **3 tests / 3 pass / 0 fail / 0 skip**，两者相加 **56**。而全量裸 `node --test`（不加路径参数，Node 默认匹配 `test/**/*.mjs`）会把 `test/fragment-pipeline/helpers.mjs` 也作为测试文件执行并计入 1 个通过项（全量日志中出现 `✔ test\fragment-pipeline\helpers.mjs`），因此全量口径增量为 **53 + 3 + 1 = 57**，恰好对应 `1faca15`（与 `7326805:audit` 子树相同）全量实跑的 **1900 tests**（`1900 − 1843 = 57`；`1faca15` 本任务全量实跑也是 `tests 1900 / pass 1896 / fail 0 / skipped 4 / exit 0`）。全部结果均为**纯 Node 离线回放与虚拟 DOM 适配层**，**未启动浏览器、未挂真 GPU/真内核 `audit_step`（回放 `kernelStepCalls=0`）**，因此**不能当作 M1 或 M2 浏览器 P0/性能硬门成绩**。

### 14.32 M106（merge `44c2660`）与 M107（merge `a81c958`）· DOM 桥 P0 语义与 reconcile HTML5 解析保真修复（已合入详账）

> 本节与 §14.24 互为补充：§14.24 给出 M102 harness 基线与「在途时点 vs 已合入时点」的三段演进，本节记录两个 merge 合入主干后的**具体代码改动、既有测试断言变更授权、测试规模与剩余差异构成**。两项任务在本任务开始核对时（`bcdcf77`）均在途，在本文写作期间先后合入；以当前核对基点 `381131e` 判定均为**主干已合入**。

#### A. M107（分支 `feat/m107-html-parser-newline-comment-and-str`，merge `a81c958a7ee5d69d567ac5b4dfb164985db9c18c`）

- **合入事实（`git show --stat a81c958`）**：2026-12-25 **08:54:41 +0800** 合入，父提交 `7326805` 与分支头 `9738927`；改动严格 5 个 scope 文件（+1,282 / −44）：`src/reconcile/skeleton.mjs`（+446 行级别改动）、`src/reconcile/reconcile.mjs`（+57/−改动）、`test/reconcile/html5-parse-fidelity.test.mjs`（765 行，新建）、`test/reconcile/reconcile.test.mjs`、`test/reconcile/skeleton.test.mjs`。分支含 `fbbc7f2`（初版）、`190b090`（R1 P1 回退 `parseHtml` 默认契约）、`9738927`（`<?` bogus/PI、template 插入模式 `</p>` 与变长 LF 字符引用统一）三次提交。
- **最终契约（以主干合并后代码与 R1 修复后交卷报告为准，注意与 M107 初版报告措辞的区别）**：
  - **换行归一**：`tokenizeHtml` 默认在入口把 `\r\n` 与孤立 `\r` 替换为 `\n`（HTML5 输入流预处理规则；无 `\r` 零分配），`parseHtml`/`parseTemplate` 支持 `{ normalizeNewlines: false }` 关闭；HTML 实体（`decodeHtmlEntities`/`compileParts`）在换行归一之后解码，因此 `&#13;` 解码出的 `\r` 按规范保留为 CR。
  - **`parseHtml` 默认保持 element+text 契约（向后兼容）**：R1 评审发现初版默认 `preserveComments:true` 改变节点编号/树 schema 并导致 MS1 序列化器输出 `<#comment>`，故 R1 把 `parseHtml` 默认改为 **`preserveComments === true` 才产出 comment vnode**（`{ type:'comment', nodeType:8, tag:'#comment', text, data, ... }`），默认与 `{ preserveComments:false }` 完全 `deepStrictEqual`（对 13 组含注释/属性/实体语料与 base 版 `parseHtml` 逐一 deepStrictEqual 13/13 一致，注释两侧文本节点保持独立不跨注释合并，`id` 序列不受注释影响）。
  - **`parseTemplate` 注释标记与安全宿主回退**：`parseTemplate` 通过 `buildPlanTree` 的 token 流级 `hasSourceComment`（无论 `preserveComments` 取值，只要源 token 流含 comment 即置位）标记 `hasComments: true`；源含注释且未显式允许时默认 **`fastEligible: false`、`ineligibleReason: 'comment-nodes'`**，使 DOM 桥 `writeInnerHTML` 返回 `{ handled:false, fallback:'parseFragment' }` 回退宿主原生 `innerHTML`（真实 Chrome DOM 保留 Comment）或纯 JS fallback 解析器，不在 `innerhtml-bridge.mjs` 尚不支持物化 `nodeType:8` Comment 节点（会对 `'#comment'` 调 `createElement` 抛 `InvalidCharacterError`）时强行走内联 reconcile。显式 `parseHtml(html, { preserveComments: true })` 支持完整 comment vnode 序列化（`serializeHtml`/`nodeToHtml`/`commentDataFromRaw`/`textContentOf` 排除注释子树，文本转义 `-->`/`--!>` 防逃逸）。
  - **游离 `</p>` 与 HTML5 词法细节**：`buildPlanTree` 按 button scope 查找未闭合 `p`（栈顶为 button scope 边界如 `applet`/`caption`/`table`/`td`/`button`/`template` 等则停止），无开启 `p` 且非 `<template>` 直接子插入上下文时在当前父末尾追加立即闭合的空 `<p></p>`（仅对 `</p>` 生效，`</div>`/`</span>` 仍忽略）；`</p>` 在 `<template>` 直接栈顶按 in-template 插入模式忽略；`P_CLOSERS` 补全常用块级关闭 `p` 标签。`<pre>`/`<listing>`/`<textarea>` 开启标签后紧邻的首个 LF 字符 token（含 `\r\n` 归一后的 `\n` 与 `&#10;`/`&#xA;` 变长数字字符引用，**不剥** `&#xA0;`/`&#13;`；若紧跟 `<!--c-->` 则 `\n` 不剥）按 HTML5 规则忽略。注释扫描用状态机 `scanCommentToken`（正确处理 `<!-->`、`<!--->`、`<!--a--!>` 等 HTML5 边界，R0 报告记录与本机 Chrome 差分 fuzz 5,324 组 0 mismatch）；`<!` 非注释/非 doctype 按 bogus comment 处理，`</>` 忽略，`</` 后非字母非 `>` 按 bogus comment 处理，doctype 忽略；`< ?` 处理上 R1 后按本机 Chrome 实测校准（`<?xml ...>`/`<?xml-stylesheet ...>` target 精确为 `xml`/`xml-stylesheet`（不区分大小写）时进 bogus comment，`data` 自 `?` 起如 `'?xml version="1.0"?'`；其他 `<?...?>` 生成独立 `type:'pi'` token 并在 `parseTemplate` 标 `ineligibleReason:'processing-instruction'`、`fastEligible:false` 回退宿主生成真实 `ProcessingInstruction` 节点；EOF 未闭合 PI 丢弃，与 Chrome 实测一致）。
  - **`reconcile.mjs` 虚拟树规划支持 comment**：`compatPair`/`structuralNodeCompatible`/`buildFresh`/`diffNode` 等支持 comment 节点（text 与 comment 严格互不配对，避免跨注释文本粘连或错配），支持 `updateComment` op 与 comment 的插入/删除/reuse；`treeStats` 仍只计 element+text 节点以保持既有计数契约。
- **既有测试断言变更（scope 内已评审）**：`skeleton.test.mjs` 在 R1 后恢复了 base 原有的 `['img','br','br','input']` 等默认无注释断言并追加 `{ preserveComments:true }` 与 `deepEqual` 等价断言，更新 `parseTemplate` 含注释模板默认 `fastEligible:false`（`ineligibleReason:'comment-nodes'`）断言；`reconcile.test.mjs` 将含注释插值模板默认行为断言改为 `fullReplace`（`ineligible-template:comment-nodes`），另补显式 `preserveComments:true + allowIneligible:true` 的纯虚拟树 comment reconcile 分支；`guards.test.mjs` 未改并通过。
- **实测验证与对 M102 的贡献**：本任务在 `381131e` 精确子树实测 `node --test test/reconcile/*.test.mjs` → **50 tests / 50 pass / 0 fail / 0 skip**；M107 交卷报告另实测 `test/reconcile` + `test/reconcile-ir` 73/73 pass、5,324 组注释词法 fuzz 0 mismatch。M107 合入后使 `html-019`（游离 `</p>` 补空 p）、`html-020`（注释保留与文本 `ab`）、`html-029`（注释与 `&nbsp;` 实体混合）、`html-013`（CRLF/CR 换行归一，与 M106 入口归一协同）在 `pure-js-bridge-core` 全 trace（含官方 `compareMo` 设置）比对下 `matched: true`。
- **scope 外已知后续项（M107 已用 `tower.finding` 上报，未在本任务越界修改）**：① `src/dom-bridge/innerhtml-bridge.mjs` 物化 `<template>` 子节点时挂到元素自身而非 `template.content`（base 即存在，影响带 `<template>` 标签 DOM 输出）；② `tools/dom-p0-verify/host-adapter.mjs` 纯 JS fallback parser 对部分 bogus/`--!>`/EOF 注释切片 `raw.slice(4,-3)` 的文本提取偏差（建议优先用 `tok.data`）。

#### B. M106（分支 `feat/m106-fix-verified-src-dom-bridge-p0-sema`，merge `44c266024ac7a8546bae4cf3f9032d7f20865b51`）

- **合入事实（`git show --stat 44c2660`）**：2026-12-25 **08:55:15 +0800** 合入（在 M107 `a81c958` 之后），merge 父为 `a81c958` 与分支头 `e97da65`；改动严格 8 个 scope 文件（+1,671 / −129）：`src/dom-bridge/events.mjs`、`innerhtml-bridge.mjs`、`value-guards.mjs`，以及 `test/dom-bridge/` 下 `events.test.mjs`、`review-p0-chrome-fixes.test.mjs`（660 行，新建）、`review-r1-regressions.test.mjs`、`review-r2-p2-regressions.test.mjs`（700 行，新建）、`value-guards.test.mjs`。**0 改动** `tools/`、`src/reconcile/`、`docs/`、`package.json`（注意：相对其分支早期 base，`44c2660` 合并后 diff 中出现 `review-r2-p2-regressions.test.mjs` 700 行是合并基线差异所致；以 `git show --stat 44c2660` 实际合并 diff 8 文件为准）。
- **修复的 Chromium 140 真实规范偏离（代码实证与任务修复清单核对）**：
  1. **dataset（D-DS-01 + R1/R2 P2）**：`createDataset` 的 `set`/`defineProperty` 对属性名含 U+002D `-` 等非法 DOMStringMap 键（如 `'foo-bar'`、`'data-foo'`）抛出 `DOMException`（`name === 'SyntaxError'`，无 DOMException 环境回退 `Error` 并设 `name='SyntaxError'`）且**绝不写 `attrs`**；`get`/`has`/`delete`/`getOwnPropertyDescriptor` 对非法键安全返回 `undefined`/`false`/`true` 且不创建属性。双向命名转换不再复用 CSS `--` 自定义属性短路（新增 `datasetPropToSuffix`/`suffixToDatasetProp`，支持 `--A → data---A` 与 `'data----a'` 等合法往返），`ownKeys` 基于 `Object.keys(node.attrs)` 过滤 `data-` 前缀并应用同样的守卫（支持 `data-` 空键 `''` 等）。合法 `camelCase ↔ kebab-case` 保持兼容。
  2. **classList（D-CL-02 + R2/R3 P2）**：`createGuardedClassList` 对空串 token 抛 `SyntaxError`、对含 ASCII 空白（`[\t\n\f\r ]`，用正则而非 `\s` 以免误杀合法的 `\u00A0`/`\v`/`\uFEFF`）的 token 抛 `InvalidCharacterError`；`add`/`remove`/`replace`/`toggle` 先**一次性校验全部参数**（全有或全无原子性，失败时 `_classes`/`attrs`/DOM `classList` 完全不变），校验通过后应用；`toggle(token, force)` 返回切换后 token 是否存在。`parseClassTokens` 只按 HTML 空白正则切分（不用 `.trim()` 或 `\s+` 误拆 `\u00A0`），并在 native 路径走原生增量 `classList.add/remove` 后精确同步 `_classes` 顺序、`invalidateComputed()` 与缓存失效，避免 `classList.value` 字符串往返二次拆散非 ASCII 空白 token（R3 最终提交 `e97da65` 确保原子单次 classList 值写入与顺序变更缓存失效）。**保留刻意约定 D-CL-01**：`_classes` Set 仍是 class 唯一事实源（序列化输出规范化的 `tokens.join(' ')`）。
  3. **布尔属性字符串值（D-ATTR-02 + R2 P2-4）**：`setAttribute('disabled', 'false')`/`setAttribute('hidden', '')` 等在 `attrs`/`getAttribute`/`outerHTML` 中**保留原始传入字符串**（`''` 或 `'false'` 等），布尔语义由 `hasAttribute`/`_disabledAttr` 存在性判断；同时删掉原先 `isBooleanAttr && hadKey` 对**不同字符串值二次写入**的错误早退（现在只有 `prevVal === strValue` 才真正同值短路；`'false'→''→'false'` 均正常更新 `attrs` 与 `outerHTML`）。同值二次写仍 `changed:false, dirty:'none'`、0 `markDirty`、0 MO 记录（D-ATTR-01 刻意设计未动）；`checkbox.checked` IDL 布尔路径未改。
  4. **属性名 ASCII 小写化**：HTML 分支属性名归一改为 `asciiLower`（只把 `[A-Z]` 转小写，遇到全小写名零新字符串分配；`É`/`Ü` 不再被 JS Unicode `.toLowerCase()` 错误转成小写），SVG/非 HTML 命名空间不 lower；使 `setAttribute('data-É', 'x')` 与 `ds['É']` 读写对称一致。
  5. **`innerHTML` 输入流换行归一（D-HTML-01）**：在 `innerhtml-bridge.mjs` 拦截器入口与 `computeKey` 处统一做 `html.replace(/\r\n?/g, '\n')` 一次（仅 reconcile 路径一次，textOnly 快路径原有归一保持幂等不重复做），保证 `<p>a\r\nb\rc</p>` reconcile 后 DOM 文本为 `'a\nb\nc'`，与 M107 的 `tokenizeHtml` 默认归一叠加兼容。
  6. **W3C 事件派发对齐 Chromium 140（D-EVENT-01/02/03）**：`events.mjs` 在到达 target（`eventPhase === AT_TARGET`）时**先执行 `capture:true` 监听组（保持组内注册序）、再执行 `capture:false` 监听组**（例：注册 `b1, c1, b2, c2` → Chrome 顺序 `c1, c2, b1, b2`）；AT_TARGET 下 capture 组调 `stopPropagation()` 阻止后续 bubble 监听组（与原错误地继续触发 bubble 组不同），而 `stopPropagation()` 允许**当前监听组内后续监听器**跑完（只停后续节点/后续组，停当前节点全部监听才用 `stopImmediatePropagation()`）；监听列表快照改为**按节点到达时快照**（per-node visit snapshot 记录 `nodeStartSeq`），使派发途中向**尚未到达的祖先/目标节点**新注册的监听器在轮到该节点时能触发（`ev-024`），对已经处理过的节点则不触发。
- **经授权的既有测试断言修改（共 3 处断言块，依据均为 Chromium 140 真值表实测）**：
  1. `test/dom-bridge/events.test.mjs`：原假设「派发入口一次性 `startSeq` 过滤所有后续节点新增监听器」改为 per-node 到达起点快照语义（祖先新增监听在到达该祖先时触发，依据 Chromium 140 与 `ev-024` Chrome trace）。
  2. `test/dom-bridge/review-r1-regressions.test.mjs`：原期望 `getAttribute('disabled')` 返回字面 `'disabled'`，改为断言 `getAttribute('disabled')` 保留原始字符串 + presence IDL（`_disabled`/`disabled` 布尔语义）+ `[disabled]` 属性选择器（宿主 `tree.js` 中遗留 `!!attrs.disabled` 非空串判断问题已另行 `tower.finding` 上报，未越界改 `typora` 文件）。
  3. `test/dom-bridge/value-guards.test.mjs`：原 `hidden` 断言块在上一行断言 `attrs.hidden === 'false'` 后又期望第二次写 `''` `changed:false`（自相矛盾），改为断言第二次不同值写 `''` `changed===true` 且 `attrs.hidden === ''`，第三次同值写 `''` 仍 `changed:false, dirty:'none'`（守住 D-ATTR-01）。此外 `events.test.mjs`/`review-r1-regressions` 对旧 AT_TARGET 顺序的断言按 Chromium 140 `capture 组先于 bubble 组` 修正（M106 初版说明）。
- **本任务实测验证（`381131e` 精确子树）**：`node --test test/dom-bridge/*.test.mjs`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`，只读 import `typora-wt-audit` `UINode`）→ **tests 139 / pass 139 / fail 0 / skipped 0**。M106 单分支（未含 M107）本地重放 `pure-js` 为 **130/146（原 117 零退化）**；与 M107 合入后在 `381131e` 重放 `pure-js` 为 **133/146（原 117 零退化，`pass→fail=[]`）**（重放明细见 §14.24）。
- **剩余 13 个未 `matched:true` 用例的构成（在 `381131e` 上 `146 − 133 = 13` 实算对照）**：133/146 之后剩余的 13 个 caseId 精确为 **`ds-014, cl-004, cl-005, cl-007, cl-013, cl-014, attr-002, attr-013, attr-015, attr-016, html-010, html-015, geo-008`**（按类别分布：`ds-014`、`cl-005`、`cl-013`、`attr-002`、`attr-013`、`attr-015`、`attr-016`、`geo-008` 共 **8 例**属 D-ATTR-01 同值短路不投递 W3C MO 的刻意性能设计（`docs/05` §6.3.2）；`html-010`、`html-015` 共 **2 例**属 D-HTML-03 `textContent`/textOnly 同值保留 Text 节点身份（`docs/05` §8.3）；`cl-004`、`cl-014`、`cl-007` 共 **3 例**属 `serializer.mjs` 从 `_classes` 归一化 class 字符串与 `pure-mo.mjs` `oldCls || null` 把空串 `oldValue` 写成 `null` 的 **harness 模拟层保真问题**——**该方向正是分支 `feat/m113-dom-p0-verify-harness-serializer-an`（`tools/dom-p0-verify` scope）的修复目标**。后继核对：该分支在 `09:05` 核查时确在在途，已于 `09:24:02` 以 merge **`d12be51`** 合入（实际改 `pure-mo.mjs` 与 `bridge-backends.mjs`，未改 `serializer.mjs`），在 `d12be51` 上本地重放升至 **134/146**（消除 `cl-007`，剩 12 例，`cl-004`/`cl-014` 的 `serializer.mjs` 差异仍在，详见 §14.35）。

#### C. 相邻任务在途状态核查（区分 `09:05` 核查时点与 `09:25:45` 交卷前终查）

为避免后续阅读混淆，先记录本任务 **09:05 +0800 核查时点**通过 `tower.missions` 与 `git merge-base --is-ancestor` 确认仍**未合入 `tower-base-20261224`** 的分支，再写明它们在 **09:25:45 交卷前终查**时的最新合入状态：

- **`feat/m113-dom-p0-verify-harness-serializer-an`**（分支名前缀 M113，Tower mission id 为 `M112`，title `M113 DOM P0 verify harness serializer and MO oldValue fidelity fixes`）：scope 为 `audit/tools/dom-p0-verify/**` 与 `audit/test/dom-p0-verify/**`，目标是修 `serializer.mjs` 的 class 原始形态保真与 `pure-mo.mjs` 中 `oldValue` 空串被写成 `null` 的问题（对应 `cl-004`、`cl-014`、`cl-007`）。09:05 核查时其分支头为 `a689c7c`，当时 `git merge-base --is-ancestor` 确认尚未合入（`status=active`）。**但交卷前终查确认它已于 09:24:02 以 merge `d12be51` 合入 `tower-base-20261224`**——实际合入 diff 为 `pure-mo.mjs`、`bridge-backends.mjs` 与测试文件，**未改 `serializer.mjs`**，故只消除了 `cl-007`（`pure-js` 本地重放升至 **134/146**），`cl-004`/`cl-014` 的 class 序列化差异仍在（详见 §14.35）。
- 其他相邻分支（09:05 核查时亦均未合入）：分支 `feat/m111-gpu-uploader-vbo-growth-retention-z`（GPU uploader VBO 扩容保留与零分配热路径，title 前缀 `M111`，Tower mission id `M110`，与已合入的 `perf-gate` M111/分支 `feat/m112-...` **不是同一个任务**，切勿混淆）与 `feat/m108-zero-allocation-content-keys-in-lk2`（LK2 content key 零分配，M105 已与其协调 `textBundleContentKey` 测试断言）——**二者在交卷前终查时已分别于 09:09:35（merge `81bf272`）与 09:20:53（merge `8f2f5c8`）合入 `tower-base-20261224`**（详见 §14.35）。它们均不在 `381131e` 核对基点内（故 `381131e` 的资产/测试数字不含它们），但已包含在 `d12be51` 终查基点内。

### 14.33 M110（merge `381131e`）· 内核会话外部 key 与内部 `kernelNodeId` 隔离及 Full/增量原子性

- **来源与合入状态**：业务分支 **`feat/m110-kernel-session-external-key-vs-inte`**（提交信息未带 M110 编号，分支前缀与合并时间为 2026-12-25 08:57:55 +0800，即本核对基点），merge **`381131ec8206c040577c29369a701dfcc6105301`**，父提交 `44c2660` 与分支头 `db21aec`（含分支提交 `20461f3` 与 `db21aec`）。**已合入主干，且构成本次核对基点 `381131e` 本身**。
- **改动范围与机制【代码实证（`git diff 44c2660 381131e` 与 `git show db21aec` 核对）】**：严格改动 2 个文件：`audit/kernel/session.mjs` 与新增 **`audit/test/kernel/refspace-atomicity.test.mjs`**（合并 diff 1,521 行）。
  - 外部调用方传入的节点/tree key（外部引用空间 key，包括含特殊字符串或易与数字 `kernelNodeId` 混淆的键）与内核 ABI 使用的内部整数 `kernelNodeId` 隔离，确保在构造/更新 patch（`style_id`/节点 key 映射）时不会把外部 key 与内部 nodeId 混用写错节点；模型侧状态更新改为先暂存再提交、失败回滚（原子性），对 interned 字符串池在失败时调用 `_rollbackUncommittedInterns(internMark)` 回滚未提交 intern 记录。
  - 非 OK Full 返回路径把记录标记 `record.live = false`、回滚未提交 intern，并在结果中显式携带 **`needsFull: true`**（`needsFull: meta.needsFull !== undefined ? Boolean(meta.needsFull) : status === AUDIT_STATUS_RESYNC`），保证调用方看到非 OK Full 后知道下次必须走 Full 重建而不是误以为增量可直接继续；同时同步非 OK Full 的 `live` 状态。
  - `encodeUtf8Local` 修复孤高代理项（lone high surrogate 后非 low surrogate 或位于串尾）与孤低代理项（lone low surrogate）编码：按 WHATWG UTF-8 规则统一编码为 **U+FFFD（`0xFFFD` → `0xEF 0xBF 0xBD`）**，不再把非法代理项原样编码成非法 UTF-8 字节序列传给 Rust 内核（与 Rust `String::from_utf8_lossy`/标准 UTF-8 替换字符行为对齐）。
- **本任务实测验证**：单跑 `node --test test/kernel/refspace-atomicity.test.mjs` → **tests 12 / pass 12 / fail 0 / skipped 0**（这也正是全量测试数从 `44c2660` 的 **1943** 净增 12 到 `381131e` 的 **1955** 的来源）；在 `381131e` 全量测试中该文件随 `test/kernel` 一并 0 fail 通过。边界：纯 Node WebAssembly 会话协议与原子性测试，不是浏览器正式 `mountIR` 计时或像素门。

### 14.34 公开仓与看板最新状态（`Fzcpp/audit` `a9a6f10` → `2f0ac2e`、`Fzcpp/audit-lab` `74f92a9` 与 PR #37）及整体硬门差距总对照（截至核对基点 `381131e`）

#### A. 公开仓 `Fzcpp/audit` 已推送 commit 与双 `.git` 轨同步边界【带 token GitHub REST API 实证 + git tree 哈希比对】

本任务于 2026-12-25 09:00–09:05（+0800）用 `Authorization: Bearer <GITHUB_TOKEN>` 与 `User-Agent: agent` 调 GitHub REST API 只读实查（未输出任何 token 明文，worker 全程未 push 任何远端）：

- **`Fzcpp/audit` 当前 `main` HEAD**：`GET /repos/Fzcpp/audit/commits/main` 返回 **`sha = 2f0ac2e31c637d6ec08072cade2e9e46edfc785a`**，首行提交说明 **`feat(audit): unified fragment update pipeline with key identity and adapter safety gates (M98)`**，提交内 `commit.tree.sha = 0ffd3ca44ca9971404317feabad4c75ffdb9cabc`。
  - **树一致性精确验证**：在本地外层 Tower 仓执行 `git rev-parse <ref>:audit` 比对子树 tree 对象：
    - 远端当前 `2f0ac2e` 的 `tree` = **`0ffd3ca44ca9971404317feabad4c75ffdb9cabc`**，与本地 `1faca15:audit`（M98 merge）及 `7326805:audit`（仅改外层 `audit-lab`，`audit/` 未变）的 `audit/` 子树 tree **完全相同（逐字节一致）**。在该 tree 的 `git archive` 子树上本任务带外部根实测全量为 **1900 tests / 1896 pass / 0 fail / 4 skipped / exit 0**。
  - **任务简报中点名的 `a9a6f101495db955c0c708cd0a79d925e624fa3d`（含 M105 + M111 与 1843 tests 全量记录的那版公开仓 commit）**：它是 `2f0ac2e` 的祖先链上更早一版远端 HEAD（主检出内层独立仓 `D:/Projects2027/lowpoly-game/audit` 的 `git log` 显示其前序为 `1dbb723 test(audit): standalone cross-platform zero-fail test gates (M105) and M89 perf budget sampling resilience` 等，提交时间 2026-12-25 08:31:58 +0800）。其 `^{tree}` = **`4b2574923ec54b2fb078dfa511cb49a34627805d`**，与本任务 worktree `HEAD`（`bcdcf778aa1dfb9172c73e29f427c2f2d07dcc52`）的 `git rev-parse bcdcf77:audit` **完全相同（逐字节一致）**。在该 tree 上：
    - 全量测试总数为 **1843 tests**（由 `1830 + 13` M111 新增测试精确构成，见 §14.20）。
    - 本任务 `env -i` 干净环境独立快照实测 **1843 tests / 1751 pass / 0 fail / 92 skipped / exit 0**；不设 `AUDIT_*` 普通环境变量（保留 PATH/HOME）在 worktree 实测 **1843 tests / 1840 pass / 0 fail / 3 skipped / exit 0**。这验证了简报所述「公开仓 `a9a6f10` 含 M105 + M111 与 1843 tests / 0 fail」的真实性与口径（`0 fail` 成立；具体 pass 数取决于运行平台、系统字体/兄弟资产可用性和默认关闭的远端 opt-in 开关数，引用时必须同时写明 pass/skip 与环境）。
  - **本地 `tower-base-20261224` 与远端 `Fzcpp/audit` 的差值（重要诚实边界）**：本核对基点 `381131e:audit` 的 tree 为 **`41aed5864e5f258a2045a586e11c4dd75437dd56`**，比当前远端 `2f0ac2e` 多出 **M107（`a81c958`）、M106（`44c2660`）与 M110（`381131e`）三个 merge**（本地全量 1955 tests vs 远端 `2f0ac2e` tree 1900 tests，`1955 − 1900 = 55` 恰好等于 `43 + 12`）。**这三个 merge 是本地 Tower 基线已合入但截至本任务核查时尚未镜像推送到 `Fzcpp/audit` 的最新代码**；内层 `Fzcpp/audit` 镜像推送与 commit 由 Chief 统一执行（ADR-016/022/023），远端后续 HEAD 以实时带 token API 查询为准。`D:/Projects2027/lowpoly-game/audit` 主检出内层 `.git` 在 08:31 同步到 `a9a6f10` 后、本任务核查其工作区 `git status --short` 为干净，仅作只读核对、未做任何写操作。

#### B. `Fzcpp/audit-lab` 看板与根仓子模块最新状态（含 `phases` 精确核对）【API 实证 + 落盘 JSON 读取】

- **远端公开仓 `Fzcpp/audit-lab`**：带 token API 实查 `main` HEAD = **`74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**（首行说明 `feat(audit-lab): add 5 optional experiment sources (Chief 委派的看板数据扩充任务)`，`commit.tree.sha = 8cb227bb8fc4698f81ec1d11be6ce536d49cf2a4`）。
  - 远端 `data/report.json`（经 GitHub API 读取 `ref=main` 原始内容）实测含 **13 条 `experiments`**，`status` 全部 **`"prototype-measured"`**：原 8 条（`m0b-runtime-sampling`、`m1-batch-prototype`、`m1-mountir-prototype`、`divergences-live-results`、`m0b-four-blocks-baseline`、`text-pixel-l1-gate`、`remote-linux-chromium-verify`、`ms1-six-gate-summary`）+ **新增 5 条**：`dom-p0-bridge-diff`（M102 DOM 桥 P0 差分对拍，报告 `dom-p0`）、`gl-counter-gate-verify`（M101 GL 计数包装器与硬门裁决器自检，报告 `gl-gate`）、`lk2-prebake-sections`（M51 LK2 离线预烘）、`state-patches-bake`（M50 `statePatch` 幂等烘焙）与 `font-bake-metrics`（M56 字体 advance/kern 预烘与 `metricsRev` 自检）。**注意 `phase` 字段口径**：新增 5 条在 JSON 中**均未设置 `phase` 字段（值为 `undefined`）**，与原 `divergences-live-results` 一样属于未挂阶段归属的实验卡片；因此 M0b/M1 的 `experimentIds` 未因这 5 条而增加（也没有把 M102/M101 错挂成 M1 里程碑达标证据）。
  - **`phases` 字段（JSON 数组顺序 0..4，`id` 分别为 `M0a`/`M0b`/`M1`/`M2`/`M3`）精确核对**：
    - `M0a`：`status = "done"`，无 `evidenceStatus` 字段；
    - `M0b`：`status = "pending"`、`evidenceStatus = "measured"`，`experimentIds` 仍为 `["m0b-runtime-sampling", "m0b-four-blocks-baseline"]`（2 条）；
    - `M1`：`status = "pending"`、`evidenceStatus = "measured"`，`experimentIds` 仍为原 5 条（`m1-batch-prototype`、`m1-mountir-prototype`、`text-pixel-l1-gate`、`remote-linux-chromium-verify`、`ms1-six-gate-summary`）；
    - `M2` 与 `M3`：`status = "pending"`，**均无 `evidenceStatus` 字段**（`undefined`），无 `experimentIds` 字段。
  - **根仓 `Fzcpp/lowpoly-game` `main` 接入**：带 token API 实查 `GET /repos/Fzcpp/lowpoly-game/commits/main` 返回 HEAD **`6c5d70d452d42fcf6df56fca94d384b8254173e6`**（提交说明 `chore(games): bump audit-lab gitlink to include 5 new audit experiment reports (#37)`，即 **PR #37** 已合入）；`GET /repos/Fzcpp/lowpoly-game/contents/games/audit-lab?ref=main` 返回 **`type = "submodule"`、`sha = 74f92a9e527d3ec6e4c8f38fd32de77ba98cd1ae`**（gitlink `160000` 指向 `Fzcpp/audit-lab` 的 `74f92a9`）。历史 PR #35（`a2badcc`）与 PR #36（`3812df3`）为早期接入里程碑，现已不是根仓 `main` 最新 HEAD。
  - **Tower 外层 `audit-lab/` 镜像同步（commit `7326805`）**：`7326805 chore(audit-lab): mirror 5 new experiment sources into outer tree` 已把看板新增 5 条实验源、`extra-reports.mjs` 白名单扩展、`test/append-reports.test.mjs` 与更新后的 `data/report.json`（13 条实验）镜像进外层 `tower-base-20261224` 跟踪树。本任务下载远端 `74f92a9` tarball 与 `git archive tower-base-20261224 audit-lab` 做 `diff -rq` 比对：二者唯一差异是**远端多出 `data/raw/experiments/mountir/screenshots` 目录**（历史截图 raw 文件），`data/report.json`、源码与文档一致。线上地址仍为 `https://fzcpp.github.io/lowpoly-game/#/game/audit-lab`（本任务纯文档范围未启动浏览器查看线上部署页面，Pages 部署完成状态以 GitHub Actions `Deploy game hub` 为准）。
  - **仍未接入看板的已合入证据**：M78/M79/M85/M86/M88/M91/M94/M96（前批）以及本批的 M100（无 `reports/` JSON）、M89（无独立 `reports/` JSON，其 M0b 匹配在测试里）、M95/M97/M103（M103 有 `reports/hotpath-audit/` 但看板未收）、M98（离线回放未落盘正式 `reports/`）等尚未进入 `extra-reports.mjs` 的 13 条 `experiments`；后续如需展示须另派 `audit-lab` scope 任务。

#### C. 截至核对基点 `381131e` 的「已验证局部证据」vs「仍未通过整体硬门」总对照（当前最新防回潮速查表）

> §14.19 C 表是 `294d0bc` 时点的历史快照（保留原样），**当前最新判断以下表为准**。里程碑阶段状态严格保持：`M0a` 与 `M0b-①` 已完成；`M0b-②` `windowValid=true` 基线**仍未达成**；`M1`/`M2`/`M3` 硬门**均未整体通过**。

| 维度 | ① 已验证的局部能力证据（可如实引用，须带边界标签） | ② 仍未通过 / 未验的整体硬门（严禁宣称已达标） |
|---|---|---|
| **M0b 干净窗基线（M34 / M83 / M105）** | M83 `segmented-median-v2` 探针设为默认（±25% / [0.75,1.25] / `<60%` 零放宽）；**M105** 清除 `probe.mjs` 硬编码 `D:/` 路径改为参数/环境变量/相对多级解析并内置 `FROZEN_THROUGHPUT_BASELINE_405BC22`（与外部逐值相等），CPU 回退 `cpu-loop-v2-fallback` 因无 `ratioValues` 必被判 `windowValid=false` 不可洗绿；M34 两次 `windowValid=false` 账本原样保留 | **`c8b2f04`（含 #254）正式 `windowValid=true` 四块切屏基线账本仍未产出**（M34 Attempt-1/2 `windowValid=false`，参考中位 `76.85/54.5/29.65/31.25ms` 不作基线）；新探针正式持锁窗未跑出；正式窗 `wrapperLosslessPass` 与 GL 包装正式低开销门未闭环 |
| **M1 布局、SoA 渲染桥与片段管线模块层** | `src/` **30 目录 / 107 个 `.mjs` / 0 个 `node:` 导入**；M78 `mountIR` 接自有内核纯 Node 27/27；M81 AIR1→M20 桥、M91 固定外框、M94 DirtyTracker；**M95** `src/render-plan/soa/` 内核 SoA→绘制计划/实例池桥纯 Node **50/50**；**M98** `src/fragment-pipeline/` 统一片段调度管线纯 Node 测试与 M0b 离线回放（`physical-bridge-keyed` 下 clash 364 次 innerHTML 写入 DOM 一致=true、l3Fallback 仅 2/364=0.55%，boxhead 134 次 L3 14 次=10.45%）；**M110**（`381131e`）内核会话外部 key 隔离与非 OK Full `needsFull` 原子回滚 | ① **浏览器内完整 `mountIR`（AIR1 → 片段/DOM 桥 → 自有内核 L2 → 文字批 B → M95 SoA/真 GL）正式 `windowValid=true` 窗冷挂载峰值 `frameMs ≤20ms` 未验**（M35 旧报告不接内核且 `windowValid=false` DPR1 中位 23.7ms）；② 接真内核完整管线的浏览器正式窗 L1 `kernel_step`/`audit_step=0`、`measureText=0`、无插桩单槽 **`≤0.05ms`** 未验（M95/M98/M110 均为纯 Node 证据，回放 `kernelStepCalls=0`）；③ M73 闸 3 与 `ms1-audit-results.json` 仍是 `142a554` 快照（`real-lk2` 外部 LK2 + mock GL） |
| **M1 字体度量统一与文字像素门（M79/M90/M96/M100）** | **M100** `src/font-authority/` 统一 `authorityId`（`fontHash`/`faceIndex`/`metricAlgoVersion` 等）绑定 `.rfa1`/`.fbm1` 与 SFNT 指纹，拒绝跨字体/无来源缓存污染，`penRun`/`TextBundle`/`TexInstance` 笔位同源（<0.01px），`test/font-authority` **49/49**（含 `b2134d5` Linux 纯字节 `liga-fixture` 自包含）；M90 白名单 4 场景远端像素参考环境 `vsChrome` 24/24 PASS（`ink≤0.38449`、`inkMass≤0.02507`） | ① **M100 未在 L1 实现 GSUB `liga` 替换**（`hasLiga` 时 `ffi`/`fi` 等回 `l2-layout-fallback`/`browser-canvas-fallback`，原因码 `gsub-ligature-sequence`），非零 `letterSpacing`/组合符/emoji ZWJ/复杂脚本仍回退；② **跨字体缺字未做自动多 face 整形回退**（`glyph0` 或绑定源回退），`fontMetricsId`（LK2 样式 FNV）与 `authorityId` 分层未在真 `mountIR` 全链路自动串通验收；③ M90 仍限于 4 个白名单纯 L1 场景与远端参考环境（`textRects` 涂白须靠 `textMismatches`），`irOriginal` DPR2 `irVsOld`（`delta>4=24331`）仍 FAIL，全场景/官方 208 例/正式窗像素门未过 |
| **M1 真实 GL 计数与滚动 `drawMs`（M101）** | **M101** `tools/gl-gate/` 零 `Proxy` init-script 包装器（可 `unwrap` 恢复原型、`uiPassDepth` 剔除 Three）与纯 JS 裁决器已合入；入库 `gl-gate-verify.json` `pass=true`、`localMockSummary.pass=true`：远端 Chromium `140.0.7339.16` 自检中 Three 7 draw 归 `other`、IR `glDrawCallsUi=6`，包装 OFF/ON 像素 `delta>4=0/maxDelta=0`、盒差 0、Transform Feedback 与 `readPixels` 哈希一致；裁决器四档阈值 `{40,120,45,100}` 锁死只准收紧、负例全拒；合并后 `test/gl-gate` 实测 40 tests / 39 pass / 0 fail / 1 skip | **四档真游戏 GL 门全未验**：入库 JSON 明确 **`formalM1GlGateRunOnRealGames = false`**、`windowValid=false`、`formalWindow=false`、`chromeLockHeld=false`。场景 C 开销粗测（配对差 0.15ms/帧、中位差 0.1ms/帧）是 SwiftShader 非正式窗参考。真游戏 IR pass/`scene.paint` 边界接入 `uiPassDepth` 标记、真对战/滚动四档计数、含 backdrop `drawMs`（`≤2.2/1.0ms`）与正式低开销门全部未验 |
| **AOT 条件片段预烘焙（M89）** | `tools/aot-bundler/conditional-fragments.mjs` 支持显式 `conditionalSlots` 与样本归纳、position/`beforeNodeIndex`/`childIndex` 锚点、memo（`rem` 剩余实例数逻辑键）+ pruning 防指数回溯；M0b clash 213 次 `componentExtension` 写入 **213/213 匹配且重渲染逐字节相等**；回溯负控 `<300/<500/<800/<1000ms` 预算未放宽，`bcdcf77` 改为 `process.cpuUsage` CPU 时间计时后本任务实测各档均 PASS（如 R4-A sep="" n=32 359ms、R4-B sep="" n=32 703ms、mix n=32 860ms） | ① 213/213 仅针对 M0b clash 采样中已被归为 `componentExtension` 且匹配两个选定模板的写入子集（非 9 款游戏、非全部 `innerHTML` 分母）；② 全部为纯 Node 离线字符串匹配 CPU 时间微基准，不是浏览器帧预算或干净窗性能收益；③ 复杂条件片段组合爆炸止损规则（`09` §6 ADR-013 行）仍需在真组件接入时监控 |
| **M2 DOM P0 对拍与 opt-in（M88/M102/M106/M107/M82/M86）** | **M102** 以腾讯云原生 Chromium 140 为 Oracle 的 146 例 DOM 桥 P0 harness 已合入，基线 `pure-js` 117/146、`dom-adapter` 121/146，`selfCheck.gatesPassed=true`、负对照 3/3 检出；**M106（`44c2660`）/M107（`a81c958`）** 合入后在 `381131e` `pure-js` 本地重放达 **133/146**（基线 117 零退化，`test/dom-bridge` 139/139、`test/reconcile` 50/50）；**M82** 统一熔断与 O(K) delta-probe（含 `3de08d7` K>128 修复）`test/fallback-circuit` **53/53**；M88 `opt-in` 45/45 | ① **本地重放 133/146 <100%**，剩余 13 例含刻意取舍（同值不投递 MO 8 例、Text 身份保留 2 例）与 harness 模拟失真 3 例（`cl-004`/`014`/`007`，其中 `cl-007` 已由交卷前终查确认的 merge `d12be51`（分支 `feat/m113-dom-p0-verify-harness-serializer-an`）修复，使 `d12be51` 本地重放升至 **134/146**；`cl-004`/`014` 因 `d12be51` 未改 `serializer.mjs` 仍需后续治理，见 §14.35）；`dom-adapter` 臂合入后 Chrome 重跑未入库（仍是 121/146 基线）；② **M2 真游戏 Chrome 同源码双跑 P0 100% 未做**（M88 是虚拟 DOM，M102 是组件级合成计划且部分类别 `compareMo=false`、`coal-*` 队列由 harness 编排）；③ `windowValid=true` 冷卡组 `frameMs ≤20–25ms` / `wallToSettled ≤40–50ms` 未测；④ IR 臂 9 款 `pageerror=0` 正式报告未入库（M86 只有离线 45/45）；⑤ 真浏览器 L3 熔断与 O(\|Δ\|) 实测未做 |
| **M1/M2 硬门判定工具自身完整性（M111）** | **M111**（merge `8523fc0`）`src/perf-gate` 对提供的 `outerMeta` 现场 `evaluateCleanWindow` 交叉核验并与自报取 AND、`windowPolicy` 只准收紧（上下限/minSampleCounts 钳制）、own-property 防原型污染、`null` outerMeta 失败关闭；`test/perf-gate` **51/51** | **无 `outerMeta` 的纯自报报告仍是 `self-declared` 口径**（结论明示未提供原始证据）；工具加固只保证判定器不被假元数据/放宽策略洗绿，**不代表已有真游戏正式窗测量数据输入并通过 M1/M2 硬门** |
| **M3 微信规模化与四层证据（M85/M97）** | M85 wx fail 级包体检查器 `39/39`（Web `site/` 试算）；**M97** `src/ir-wx/` 零 `TextDecoder` UTF-16 池读取（13/13）与 `tools/wx-ir-audit/` Acorn AST 源码审计（26/26） | 9 款真 wx 分包构建接入、微信开发者工具模拟器证据、**真机用户亲验**四层证据全部未做（`games/*/site` 试算、`ir-wx` 纯 Node 测试与离线 AST 审计均非 wx 平台验收） |
| **测试与公开仓基础设施（M105/M87/M111 等）** | M105 修复 `bench-baseline` 资产路径、`hotpath-audit` 2GB diff + 128MB semi-space OOM 与 `mountir-kernel` oracle skip，腾讯云 `env -i` 独立快照 **1830 tests / 1722 pass / 0 fail / 108 skip / exit 0**；公开仓 `a9a6f10`（= `bcdcf77:audit` tree）规模 **1843 tests / 0 fail**（本任务 `env -i` 独立实测 `1751 pass / 92 skip`）；远端 `Fzcpp/audit` 已推至 `2f0ac2e`（= `1faca15:audit` tree，本任务实测 `1900 / 1896 / 0 / 4`）；本地核对基点 `381131e` 实测 **1955 / 1951 / 0 / 4**；`Fzcpp/audit-lab` `74f92a9` 13 条实验已经 PR #37 更新到根仓 `main` gitlink | ① **`tower-base` 比远端 `Fzcpp/audit` 多 M107/M106/M110 三个 merge**（远端 `2f0ac2e` → 本地 `381131e`），公开仓镜像推送由 Chief 执行；② 全量并行 `node --test` 下非 CPU 时间计时的墙钟比率测试（如 `runtime-dirty-perf` `t3200/t800`）仍可能受跨进程 CPU 争抢偶发超阈（单独重跑通过），后续测试治理须继续用 CPU 时间或确定性工作量指标且不放宽正式硬门；③ 看板新增 5 条实验无 `phase` 字段，`phases` 中 M0b/M1 仍 `pending`+`measured`、M2/M3 仍 `pending`；④ worker 直推公开仓/根仓 `main` 仍严格禁止 |

### 14.35 交卷前终查推进（`381131e` → `d12be51`）：写作期间随后合入的 3 个 merge 与最新实测指标

> **为什么单列本节而不改写 §14.20–§14.34 的基点数字**：正文 §14.20–§14.34 以及 `09`/`README`/`AGENTS` 的逐目录文件数与全量测试矩阵绑定的是 **2026-12-25 09:00:06 +0800 实查的核对基点 `381131ec8206c040577c29369a701dfcc6105301`**（精确 `git archive` 子树复现全量 1955 tests）。在本任务写作收尾期间，主干又以高并行节奏合入了 3 个 merge，使 `git rev-parse tower-base-20261224` 于 **2026-12-25 09:25:45 +0800** 再查时已推进至 **`d12be5178054138dde64cf8089ad496210da64cf`**。为避免把两套不同 commit 的计数混写进同一张表，这里把后继基点 `d12be51` 的真实证据单独成节列出；`09`/`README`/`AGENTS` 顶部亦同步给出该指针。

- **后继合入序列（`git log --first-parent --format='%h %ad %s' 381131e..d12be51` 实读，`git show --stat` 核对文件清单）**：
  1. **`81bf272`**（完整 `81bf272f6fc686774c56ffe08eb79494668cda24`，2026-12-25 **09:09:35 +0800**）`Merge branch 'feat/m111-gpu-uploader-vbo-growth-retention-z'`（业务分支前缀 `m111`，对应 GPU uploader VBO 扩容保留与真 WebGL2 `getBufferSubData` 读回验证；注意与已合入的 `perf-gate` M111（分支 `feat/m112-...`，merge `8523fc0`）区分）：14 文件、+3,897/−142 行。改 `src/gpu-uploader/buffer-uploader.mjs` 与 `state-cache.mjs`；新增 **`tools/gpu-uploader-verify/`**（4 文件：`bench-hotpath-alloc.mjs`、`browser-scenario.mjs`、`remote-worker.mjs`、`run-webgl2-readback.mjs`）与 **`reports/gpu-uploader/`**（`heap-alloc-bench.json` 159 行、`webgl2-readback-verify.json` 524 行）及 `test/gpu-uploader/` 新增测试。入库 `webgl2-readback-verify.json` 顶层 `pass=true`、`generatedAt='2026-12-25T00:29:17.910Z'`，报告自带 `evidenceScopeNote` 明写「本报告是 `src/gpu-uploader`（`buffer-uploader`/`state-cache`/`instrumentGL`）模块级真 WebGL2 功能正确性与上传调用形态实证（腾讯云 Chromium `140.0.7339.16` SwiftShader + `audit-with-browser-lock` 内 `gl.getBufferSubData` 逐字节读回比对），**不是 M1 全链路组装正式窗，也不作为 `windowValid=true` 性能计时基线**；`heapBytesPerOp` 为本地 Node（`--expose-gc --max-semi-space-size=32`）非录制 GL 桩实测」。
  2. **`8f2f5c8`**（完整 `8f2f5c8975187b6b19d27dfe06607ce88deac5fa`，2026-12-25 **09:20:53 +0800**）`Merge branch 'feat/m108-zero-allocation-content-keys-in-lk2'`（**M108**）：4 文件、+1,498/−18 行。改 `src/ir/bytes.mjs` 与 `src/lk2/frame.mjs`（优化 `textBundleContentKey`/`styleContentKey` 等热路径内容键计算减少分配，并带 `DataView` 缓存），新增 `test/ir/bytes-datacache.test.mjs` 与 `test/lk2/content-key.test.mjs`。
  3. **`d12be51`**（完整 `d12be5178054138dde64cf8089ad496210da64cf`，2026-12-25 **09:24:02 +0800**）`Merge branch 'feat/m113-dom-p0-verify-harness-serializer-an'`（分支名前缀 M113 的 DOM P0 harness 保真修复；**该分支在本任务 09:05 核查时尚处于在途 `active` 状态，09:24:02 正式合入主干**）：3 文件、+358/−17 行——实际合入改动为 `tools/dom-p0-verify/pure-mo.mjs`、`tools/dom-p0-verify/bridge-backends.mjs` 与 `test/dom-p0-verify/dom-p0-verify.test.mjs`（**未修改 `serializer.mjs`**）。

- **`d12be51` 精确子树实测资产与测试指标（本任务实跑，纯 Node 无浏览器）**：
  - 资产目录计数（`git ls-tree` 对 `d12be51` 核对）：`src/` **30 个目录 / 107 个 `.mjs`**（与 `381131e` 相同）、`tools/` **28 个目录**（比 `381131e` 多 `gpu-uploader-verify`）、`reports/` **20 个报告目录**（比 `381131e` 多 `gpu-uploader`）、`test/` **64 个测试子目录**（与 `381131e` 相同）+ `smoke.test.mjs`、`docs/` **13 篇 Markdown**（未变）。
  - **全量纯 Node `node --test`**（在 `git archive d12be5178054138dde64cf8089ad496210da64cf audit` 剥离前缀后的系统临时目录、带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行）：**tests 2000 / pass 1996 / fail 0 / skipped 4 / cancelled 0 / exitCode = 0**（duration_ms 101856.92；4 skip 与 §14.20 相同的 2 个远端 SSH opt-in + 2 个系统 temp 非 git 根下 `test/m0` sibling 条件 skip）。相比 `381131e` 的 1955 净增 **+45**（`2000 − 1955 = 45`）。
  - 定向子集实测（`d12be51` 精确子树）：`test/gpu-uploader/*.test.mjs` **39/39 pass（0 fail / 0 skip）**（其中 M111-gpu-uploader 新增/核心四个文件 `buffer-uploader`/`growth-retention`/`state-cache-vao`/`verify-tooling` 单跑 **28/28 pass**）；`test/lk2/*.test.mjs` **42/42 pass**；`test/ir/*.test.mjs` **41 tests / 40 pass / 0 fail / 1 skipped**（1 skip 为只读外部基线核对条件 skip）；`test/dom-p0-verify/*.test.mjs` **26 tests / 25 pass / 0 fail / 1 skipped**（测试数从 `381131e` 的 20 增至 26）。
  - **M102 `pure-js-bridge-core` 本地纯 Node 重放（对落盘 `dom-p0-results.json` 的 Chromium 140 Chrome trace）**：在 `d12be51` 上通过数由 `381131e` 的 **133/146 进一步提升至 134/146**——`d12be51` 合入的 `pure-mo.mjs` 修复使 **`cl-007` 转为 `matched:true`**（相对 133/146 净增 1 例），剩余未匹配降为 **12 例**：`ds-014, cl-004, cl-005, cl-013, cl-014, attr-002, attr-013, attr-015, attr-016, html-010, html-015, geo-008`（`cl-004`/`cl-014` 因合入的 `d12be51` **未修改 `serializer.mjs`** 而仍为 harness 模拟层差异；其余 10 例为 D-ATTR-01 同值不投递 MO 8 例 + D-HTML-03 Text 身份保留 2 例刻意设计取舍）。由于通过的 134 例是 `381131e` 133 例的超集（133 + `cl-007`），基线 **117 例仍然保持 0 退化（`pass→fail=[]`）**。同样，`reports/dom-p0/dom-p0-results.json` 入库文件未被修改（仍为 117/146 与 121/146 基线），134/146 是本地重放计算结果，**不是 M2 真游戏 Chrome P0 100% 硬门通过**。
  - **公开仓远端状态提醒**：`d12be51` 与 `381131e` 同样属于本地 `tower-base-20261224` 已合入的最新代码，是否已由 Chief 镜像推送到远端 `Fzcpp/audit` 须实时查 GitHub API（本任务最后一次 API 查询时远端 `Fzcpp/audit` `main` 为 `2f0ac2e`，早于 `81bf272`/`8f2f5c8`/`d12be51`）。

---

### 14.36 PR Flow 拍板落地、真实 PR #1–#3 与合入批次（`d12be51` → `66530ce`，2026-12-25 12:09 +0800 实测）

> 本节沿 §14.35 的惯例单列：`381131e`/`d12be51` 两套快照计数保留在 §14.20–§14.35 原处不改写，本节给出后继基点 `66530ce` 的真实证据。所有数字来自落笔命令输出（`git rev-parse` / `git log --first-parent` / `ls`/`find`/`grep` 计数 / GitHub REST API 只读查询 / 定向测试 TAP 汇总），未验证项标【未证实待验】。本节只证明流程与纯 Node 定向证据，**不改变 §14.34 C 表与 §5 的结论：M0b-②仍未达成、M1/M2/M3 仍未整体通过**。

- **PR Flow 拍板方案【代码实证 + API 实证】**（单一事实源 [`12-WORKFLOW-PR-FLOW.md`](12-WORKFLOW-PR-FLOW.md)，2026-12-25 经提交 `6c9e417` 正式化为 GitLab Flow · release-branch 模型）：
  1. `main` 唯一长期开发/集成主干（受保护：仅 PR、必需检查 `scope-guard` + `directed-tests`、禁强推禁删除、合并后自动删分支）；**不设 `dev`/`develop` 长期集成分支**（远端 `dev` 已删，API 404）。任务简报曾出现的「`main` 生产 / `dev` 集成」口径已被本拍板纠正，引用时以 `main` 唯一主干为准（`tower-base-20261224` 仅为 Tower 本地过渡缓冲）。
  2. 短命分支 `feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>` 自 `main` 切出、合并后自动删；Conventional Commits（`type(scope): subject` + mission 编号）；`main` 以 merge commit 合入（docs/chore 单提交可 squash）；PR 软上限 ≤400 行。
  3. 里程碑发布从 `main` 切受保护 `release/vX.Y`，只接受 `git cherry-pick -x <sha>` backport PR 并打 annotated tag `vX.Y.Z`；upstream first，禁止 release 反向 merge 回 `main`。
  4. 必需检查：`scope-guard`（`tools/pr-gate/scope-check.mjs`，diff 清单对 PR 正文 `## Scope` 段，污染类路径任何 scope 不放行，空清单/缺声明判失败）与 `directed-tests`（`tools/pr-gate/directed-tests.mjs`，按路径映射 `test/<module>/` 单进程 `--test-concurrency=1` 透传真实退出码，无映射跑 `test/smoke.test.mjs` 并上报 `unmapped`，两者皆无判失败），由 `.github/workflows/pr-gate.yml` 双 job（触发 `main` 与 `release/**`）执行。
  5. 标签门第一阶段：同账号无法原生 Approve，准入以「独立评审结论同步为 PR 评论 + `review-clean` 标签」为准；`ready-to-merge` 须与 `review-clean` 成对（`pr-bridge.mjs` 代码层强制）。标签全集 `coding`/`review-needed`/`changes-requested`/`review-clean`/`ready-to-merge`/`ci-failing`/`blocked`。独立 bot 双人评审【未证实待验：尚未落地】。
  6. 串行合并队列：同一时刻只合一个 PR（GitHub merge-queue REST 端点本仓 404，过渡期由 Tower 串行充当）；合并前须与 `main` 同步。
  7. Tower 状态映射：`tower.plan` 建 mission → worker worktree 提交 → `tower.complete` 交付（PR Ready/`review-needed`）→ reviewer 独立评审同步评论+标签 → `tower.merge` 串行合入。过渡期 worker 不 push、不开 PR，由 Chief（或已评审桥脚本）推送与同步；**内层整仓 bump 自动化【未证实待验：未落地】**，现行仍是 `10` §1.2 Chief 手工 SOP（见 `10` §9.1.5 待办口径）。

- **合入批次（`git log --first-parent` 实读）**：自 `d12be51`（2026-12-25 09:24:02 +0800）至 `66530ce`（完整 `66530ceb25bbb2bbd5e59f9555cc0a7b61dd705f`，12:02:06 +0800）共推进 **89 个 first-parent 提交**（**87 个 merge commit** + **2 个非 merge 文档提交** `9bf2569` 11:38:40、`6c9e417` 11:51:55）。PR Flow 时间线：第一阶段 CI 门 `c361fa2`（11:20:21，Merge `feat/m191-pr-flow-rollout-stage1-ci-gate-temp`，模板/CODEOWNERS/workflow/双脚本+单测 8 文件合入）→ 文档同步 `9bf2569` → GitLab Flow 正式化 `6c9e417`（改写 `12` 并同步根/内层 `AGENTS.md`、`README.md`、`10` §9、`pr-gate.yml`，7 文件）→ 第二阶段桥 Tower 侧合入 `91ac818`（12:01:06，Merge `feat/pr-flow-stage2-tower-github-pr-automatio`，`tools/pr-gate/pr-bridge.mjs` + `test/pr-gate/pr-bridge.test.mjs` + README 共 3 文件 +1,537/−2，含 R1 收口 `174ba09`）→ 复核批次 `0469d86`（M192）、`66530ce`（M196）收尾。其余 merge 为同期模块复核批次，逐项枚举见 `git log --merges d12be51..66530ce`。

- **真实 PR #1–#3 与远端 `main`【API 实证，2026-12-25 12:09 +0800 只读查询，未输出任何凭据明文】**：
  - PR #1 `feat(pr-gate): M198 Tower→GitHub PR automation bridge`：head `feat/m198-pr-bridge` `6a77f34fa74b8afa5fc076c3c978ea765b302973` → base `main`，`merged=true`，merge commit `372ef35beec945ba0d9544e351e5c0c26546ae20`。
  - PR #2 `fix(layout-scheduler): M192 recheck audit fixes`：head `feat/m192-layout-scheduler-recheck` `f679653a657d3579b8192f3ba501fefd86a10728` → base `main`，`merged=true`，merge commit `9e76db667d1de15b3fdbda1643e1442df5ecab8a`。
  - PR #3 `fix(text-l1): M196 recheck audit fixes`：head `fix/m196-text-l1-recheck` `f085568c2b76a79f0060b52bc290a9d4e24a1569` → base `main`，`merged=true`，merge commit `8503a96e1820511842423fe0418b1bd8f053e546`。
  - 远端 `Fzcpp/audit` `main` HEAD = `8503a96e1820511842423fe0418b1bd8f053e546`（即 PR #3 merge commit），tree `973014fbc7d269303f346376835ccefa971e3bf2`。此订正 §14.34 A 节「远端为 `2f0ac2e`、多出三个 Tower merge 未推送」的快照状态（原文保留作历史时点）。
  - **双轨非同一 tree【代码实证】**：`git rev-parse 66530ce:audit` = `3d8228baa9fb44b7e5df0be36e0bf11f882e40f1` ≠ 远端 tree `973014fb…`；`91ac818:audit` = `64c6de9f…`、`ab0dde9:audit` = `284b66ef…` 亦互不等。Tower 集成线（普通文件跟踪 + 双轨文档提交）与内层公开仓（短命分支 PR 合入）提交图不同。**逐文件内容是否等价未经 `git archive` 全量比对，标【未证实待验】**，不得仅凭编号对应宣称字节一致；后续镜像仍以实时 API + `ls-tree` 核对和 `10` §1.2 SOP 为准。

- **`66530ce` 资产计数【代码实证，`ls`/`find`/`grep` 实测】**：`src/` 31 目录 / 111 个 `.mjs`（较 `381131e` 新增 `src/layout-l2-own/` 等，M99 起合入），`node:` 导入 0 处；`tools/` 32 目录；`reports/` 23 目录；`test/` 70 子目录 + `smoke.test.mjs`。与 `381131e`（30/107、27、19、64）及 `d12be51` 终查（30/107、28、20、64）的差异来自后续批次，旧节数字不回改。

- **本轮定向测试【实测】**（只跑文档存在性与 PR 门定向测试，单进程 `--test-concurrency=1`、重定向日志查真实退出码，未跑全量 `npm test`、未启浏览器、未写任何 `reports/`）：
  - `node --test test/smoke.test.mjs --test-concurrency=1`（在 `audit/` 下）→ **exit 0，tests 6 / pass 6 / fail 0 / skipped 0**；
  - `node --test "test/pr-gate/*.test.mjs" --test-concurrency=1`（在 `audit/` 下）→ **exit 0，tests 55 / pass 55 / fail 0 / skipped 0**。
  - 边界：`pr-bridge.mjs` 默认 `base=dev`（脚本 `DEFAULT_BASE` 与 `tools/pr-gate/README.md` 均明示）与现行 `main` 规范不一致，真实调用须显式 `--base main`，该差距本轮只记录不修复（`tools/pr-gate/` 不在本任务三文件白名单内）；本地 55/55 不等于内层 CI 双 job 结果（以对应 PR checks 为准，本任务未查 CI 运行态，标【未证实待验】）。PR #1 的 `merged=true` 证明桥接真实调用路径曾成功合入，但不证明每次 `--apply` 必成功、也不证明整仓 bump 已自动化。

- **硬门对照（本节结论，覆盖 §14.34 C 表的流程维度，其余维度原样）**：PR Flow 与双轨同步完成的是「协作流程与纯 Node 门禁」证据；M0b-② `windowValid=true` 基线仍未达成（M34 两次 `windowValid=false` 账本未被本轮触及）、M1 正式窗冷挂载/像素/GL 四档、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款巡检、M3 微信四层证据均**仍未整体通过**（详见 §5 与 §14.34 C 表）。`reports/ms1/` 六道闸快照、`reports/gl-gate/`、`reports/dom-p0/` 等落盘 JSON 本轮均未修改、未手改数字。

---

### 14.37 M198–M225 合入批次、真实 PR #1–#29、M224 回归与 M225 修复及全量复验（`66530ce` → `1321dc1`，2026-12-25 13:4x +0800 实测）

> 本节沿 §14.35/§14.36 惯例单列追加：`381131e`/`d12be51`/`66530ce` 三套快照数字保留在 §14.20–§14.36 原处不改写，本节给出后继基点 `1321dc1` 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / `git ls-tree -r` / GitHub REST API 只读查询只输出编号与 SHA 统计 / `node --test` TAP 汇总），**未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、blob 比对与本节独立复跑的测试结果标【代码实证】；未入库的 M224 原始日志、未拉取的 PR checks/标签/评审评论及其他未验证事项标【未证实待验】。本节不改变 §5 与 §14.34 C 表结论：**M0b-② 仍未达成，M1/M2/M3 仍未整体通过**。

#### A. Tower 合入批次（27 个 merge，`66530ce..1321dc1`）与远端真实 PR #1–#29

- **Tower 头（`git rev-parse tower-base-20261224`）**：`1321dc17ca6e4b86314412712868b63ed54f3bea`（短 `1321dc1`，`Merge branch 'feat/m225-fix-text-l1-penrun-generationtag-re'`，2026-12-25 13:41:27 +0800）。`git rev-list --first-parent --count 66530ce..1321dc1` = **27**，其中 `--merges` = **27**、`--no-merges` = **0**；时间跨度 12:19:33–13:41:27（+0800）。M198 的 Tower merge `91ac818` 在 `66530ce` 之前，已见 §14.36。

| #（旧→新） | 时间（+0800） | Tower merge | 第二父提交（分支提交主题） | 远端 PR（merge commit 短 SHA） |
|---:|---|---|---|---|
| 1 | 12:19:33 | `a7223a7` | `fix(pr-gate): default pr-bridge base to main (M208)` | PR #4（`4fc2d808`） |
| 2 | 12:19:48 | `7bc754d` | `fix(opt-in): M154 R6 — forged knownTemplates hidden-key parity ...` | PR #5（`35d34d07`） |
| 3 | 12:21:38 | `fb40920` | `fix(batch-prototype): close residual honesty gaps from M206 review r1 (M206)` | PR #7（`0a8b7433`） |
| 4 | 12:21:44 | `215ff5e` | `fix(fallback-policy): read nested reason-count maps defensively in diagnose (M202)` | PR #6（`09b8f05d`） |
| 5 | 12:23:19 | `2fab273` | `fix(package-validator): snapshot game-entry synthetic fields against hostile accessors (M203)` | PR #8（`a01a2b1d`） |
| 6 | 12:25:37 | `0eda2b9` | `fix(scene-assembler): M201 r2 — unify progress clear semantics across plan and pool bytes` | PR #9（`99f0be1a`） |
| 7 | 12:26:57 | `ea3dd91` | `fix(bench-baseline): M209 close clean-window formal readiness gaps` | PR #10（`50d3fba2`） |
| 8 | 12:31:08 | `0690e2e` | `fix(harness): harden clean-window gates and perf-gate outerMeta handoff (M210)` | PR #11（`88fc4b19`） |
| 9 | 12:32:58 | `c11feb6` | `ci(pr-gate): trigger required checks on docs-only PRs (M222)` | PR #12（`eb038c7b`） |
| 10 | 12:33:33 | `3abde28` | `feat(audit): M221 font-authority and text-l1 advance consistency verifier` | PR #13（`13422b0c`） |
| 11 | 12:34:25 | `2a928de` | `fix(runtime): M204 recheck harden G0 f32 bounds, content intern atomics, AIR1 bridge validation ...` | PR #14（`00ec408a`） |
| 12 | 12:35:02 | `4e407c5` | `fix(dom-bridge): M212 enforce WebIDL Symbol rejection and pin P0 residual triage` | PR #15（`1225802a`） |
| 13 | 12:37:28 | `e11a722` | `docs(audit): fix tower-base full SHA typo and trailing blank line in 11 (M207 R2)` | PR #16（`a0469aef`） |
| 14 | 12:37:56 | `b4da91f` | `fix(fragment-replay): honest L3 truncation summary and seedInitialHtml validation (M216)` | PR #17（`6de50538`） |
| 15 | 12:41:36 | `4ee56e4` | `feat(mountir): M211 own-kernel end-to-end assembly verification and fixes` | PR #20（`b5ac91b6`） |
| 16 | 12:41:49 | `6f17dff` | `fix(lk2-baker): stage shared delta layout module in remote verification list (M205)` | PR #18（`45eff707`） |
| 17 | 12:43:16 | `415085a` | `fix(m1-gate): reject notApplicable exemptions, require outerMeta probe/lock fields, validate renderScale (M219)` | PR #19（`50758618`） |
| 18 | 12:46:05 | `6fc2abd` | `fix(opt-in-planner): M213 r2 align image slots with M154 and harden game-plan fixtures` | PR #21（`5bff52f7`） |
| 19 | 12:47:18 | `df42255` | `fix(package-validator): M223 r2 probe detached buffers without Node 21 APIs` | 无 PR 条目（远端 main 提交 `4e1f5573`） |
| 20 | 12:48:22 | `d3bb44c` | `fix(render-plan): preserve recycle dirty, reject untrackable stride, ... (M217)` | PR #22（`f05a6bd2`） |
| 21 | 12:51:51 | `79ea14b` | `fix(gl-gate): harden M218 baseline-integration honesty edges per R1 review (M218)` | PR #23（`c4da23eb`） |
| 22 | 13:08:51 | `b9e4454` | `fix(audit): M215 R2 fix CSS parse loop, typeof guard direction, bottom anchor and inline style boundary` | PR #24（`13cefb9d`） |
| 23 | 13:12:19 | `eb675f5` | `fix(gpu-uploader): M199 r3 — reject nested order uploads, shared binding epoch, restore guard (M199)` | PR #25（`03a12681`） |
| 24 | 13:12:32 | `86dcb48` | `fix(audit): M214 verifier fail-open edges, non-pure admission flag, and fullwidth-punct coverage claim` | PR #26（`f86549b4`） |
| 25 | 13:13:55 | `0fbbccc` | `fix(template-matcher): M200 r3 isolate result fields and align sort key with clone order` | PR #27（`684a88b4`） |
| 26 | 13:16:42 | `073b81a` | `fix(wx-ir-audit): prove parameter binding position in tokenizer fallback (M220 r3)` | PR #28（`881c14dd`） |
| 27 | 13:41:27 | `1321dc1` | `fix(text-l1): stable generation snapshot for read-counting sources (M225)` | PR #29（`cf1db45b`） |

- **真实 PR 统计【API 实证，`GET /repos/Fzcpp/audit/pulls?state=all&per_page=100`，2026-12-25 13:4x +0800 只读查询，仅输出编号/SHA/状态，不输出任何凭据】**：共 **29 个 PR**，全部 `state=closed`、`merged=true`、`base=main`，open 0、closed 未合并 0。PR #1–#3（M198 `372ef35b`、M192 `9e76db66`、M196 `8503a96e`）见 §14.36；**PR #4–#29 共 26 个** merged_at 范围为 2026-12-25T04:19:17Z（#4）–05:42:42Z（#29）＝ 12:19:17–13:42:42 +0800，与上表 26 个 Tower merge 对应（PR 编号顺序与 Tower 合入顺序不同）。
- **M223 说明【代码实证 + 未证实待验】**：API 返回的 29 条 PR 中无 M223 编号条目；远端 `main` 上 `src/package-validator/validate-bundle.mjs` 的提交历史含 `4e1f5573`（`fix(package-validator): M223 Node 20 detached-buffer probe and test portability (Refs: M223)`，04:47:29Z），且其 blob 与本地 `1321dc1` 一致。是否曾开 PR 后直接合入或以直推方式进入远端 `main`，API PR 列表未体现，标【未证实待验】。
- **远端 `main` 头与 tree【API 实证】**：`cf1db45bcc0f67f83d712c1a898358ef1b42f377`（`Merge pull request #29 from Fzcpp/fix/m225-text-l1-generationtag`，committer date 2026-12-25T05:42:42Z），tree `4e39beca598414078f4dbfb045859ce422d1b61b`；`1321dc1:audit` tree = `3e3d06d91f51b1d3ac8482949021e152f2234c4f`（两轨提交图不同）。

#### B. 双轨逐 blob 比对（`1321dc1:audit` vs 远端 `main` `cf1db45`）【代码实证】

- 本地 `git ls-tree -r 1321dc1:audit`：**1034 个 blob**；远端 `GET /repos/Fzcpp/audit/git/trees/cf1db45bcc0f67f83d712c1a898358ef1b42f377?recursive=1`：**1033 个 blob**。
- 逐路径核对：**1031 个 blob SHA 完全一致**；**0 个仅远端存在**；差异 3 个文件：
  1. `test/css-state-compiler/adversarial-audit.test.mjs`：仅本地存在（本地 blob `e223c3f2…`）；
  2. `tools/css-state-compiler/selector-ast.mjs`：本地 `6967da02…`（M159 后）≠ 远端 `f4580e75…`（= 本地 `ab0dde9^1` M159 前版本）；
  3. `tools/css-state-compiler/state-conditions.mjs`：本地 `64b9281b…`（M159 后）≠ 远端 `e8d42b4a…`（= 本地 `ab0dde9^1` M159 前版本）。
- 归因【代码实证】：3 个差异文件均只被 Tower 侧 `ab0dde9`（`Merge branch 'feat/m159-css-state-compiler-adversarial-audi'`，11:56，M159）改动；该 merge 在 API 29 条 PR 中无对应 PR 条目，其内容未进入远端 `main`。`docs/` 全部文档与 `src/`、其余 `tools/`/`test/` 均逐 blob 一致。**修复归属**：Chief 按 `10` §1.2 镜像 SOP 补同步 M159；M227 scope 仅三篇文档，已通过 `tower.finding` 登记，未改任何代码文件。双轨「是否逐文件等价」由 §14.36 的【未证实待验】升级为本节对当前头的逐 blob 实测结论（差异 3 文件，非逐字节一致）。

#### C. 资产计数（`1321dc1` 工作树 `ls`/`find`/`grep` 实测）【代码实证】

- `src/` **31 个目录 / 111 个 `.mjs` / `node:` 导入 0 处**（与 `66530ce` 相同，未变）；`docs/` **14 篇**未变。
- `tools/` **33 个目录**：较 `66530ce`（32 个）新增 `tools/font-authority-verify/`（M221）；较 `381131e`（27 个）累计 +6（`aot-baseline`、`font-authority-verify`、`gpu-uploader-verify`、`opt-in-planner`、`pr-gate`、`wx-evidence-prep`，其中 `pr-gate` 在 `c361fa2` 合入）。
- `reports/` **23 个目录**：与 `66530ce` 相同（未变；本轮未修改任何已入库报告 JSON）。
- `test/` **72 个测试子目录** + `smoke.test.mjs`：较 `66530ce`（70 个）新增 `test/font-authority-verify/`（M221）与 `test/m1-gate/`（M219）。新/变化目录定向测试（M227 实跑 `--test-concurrency=1`，带外部 env 口径）：`test/font-authority-verify` **17/17/0/0**、`test/m1-gate` **44/44/0/0**、`test/font-shaper-rs` **59/59/0/0**、`test/text-l1` **88/88/0/0**、`test/pr-gate` **56/56/0/0**（exit 0）。

#### D. M224 发现 4 fail → M225 修复 → M226 全量复验（纯 Node 前后对照）【代码实证（本任务独立复跑）】

- **M224 发现 4 fail（Tower 记录 + 本任务复现）**：Tower 侧 M224 全量校验在 M225 之前报告 **4 fail**，归属 PR #3/M196 的 `test/font-shaper-rs/penrun-ligature-regression.test.mjs`；M224 原始全量日志未入库（其原始统计标【未证实待验】）。本任务用 `git archive 1321dc1^1 audit`（`1321dc1^1` = `073b81ae6df92cfb7631e3a95d456963856b18f5`，M220 merge）在系统临时目录导出精确快照复跑：
  - 全量 `node --test`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）：**tests 3439 / pass 3430 / fail 4 / skipped 5 / exit 1**（5 skip = 2 个远端 SSH opt-in + 3 个系统临时目录非 git 检出/无 sibling 条件 skip）；4 个失败测试为：
    1. `R3 P1-2: ffi refuses L1 via toAdvanceResolver(cp_prev) AdvanceCache; fi control tier 1`；
    2. `R4 P1-1: external cp_prev AdvanceCache is order-independent (fi->ffi, ff->fi->ffi, fresh fi)`；
    3. `R5 P1-1: unbound external AdvanceCache fails closed (fi->ffi, ffi again, fresh ffi)`；
    4. `R5 P1-2: bound cache fillAdvances refuses ffi; advanceOf triple/pair-start chains refuse`。
  - 失败根因【代码实证】：4 例报错均为 `font-generation-mismatch`（`penRun` 前后 `generationTag()` 不相等）或由此导致的 `fi` 控制组掉到 tier 2；M196 R4 为了让绑定的 `AdvanceCache` 每次 lookup 都丢弃缓存店并重放 run 窗口，把 `toAdvanceResolver()` 默认 generation source 设为 read-counting（每读一次 `epoch` 自增）；`penRun` 在同一次调用前后各读一次 `generationTag()`，读到两个不同 `epoch` 便被判代次变化，掩盖了 `advance-missing` 且使 `fi` 合法路径也被降级。
- **M225 修复【代码实证】**：Tower merge `1321dc1`（13:41:27 +0800），分支提交 `67d98ecca79db793a1923b2ccda0958f2c86cd13`（`fix(text-l1): stable generation snapshot for read-counting sources (M225)`），4 文件 +159/−19：`src/font-shaper-rs/index.mjs`、`src/text-l1/advance-cache.mjs`、`test/font-shaper-rs/penrun-ligature-regression.test.mjs`、`test/text-l1/advance-cache.test.mjs`。改法：`advance-cache.mjs` 新增 `STABLE_GENERATION_SNAPSHOT = Symbol.for('audit.text-l1.stableGenerationSnapshot')`；`generationTag()` 在 source 提供该 snapshot 时读取逻辑快照（read-counting source 发布冻结的 `{epoch:'read-counting', metricsRev:0}`）做前后比对，不再被逐次自增的计数 epoch 欺骗；`FontShaper` 包装用户 generation source 时转发 snapshot；同时 `_syncGeneration()` 仍读取实时 `epoch`，每次 lookup 照旧丢弃缓存店（回归断言 `generationDrops` 递增、`stats.charHits===0`，M124 R4 语义不回退）。新增 4 项回归测试（1 项在 `penrun-ligature-regression.test.mjs`，3 项在 `advance-cache.test.mjs`）。
- **M226 全量复验与 M227 独立复跑【代码实证】**：在 `1321dc1` 工作树带 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit` 与 `AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 跑 `node --test`：**tests 3443 / pass 3441 / fail 0 / skipped 2 / exit 0**（duration_ms 65357.92；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` 与 `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in），与 M226 记录一致。同树不设外部 env 实测 **tests 3443 / pass 3437 / fail 0 / skipped 6 / exit 0**（额外 4 skip 为 oracle/外部路径条件 skip，非失败）。修复后定向两文件 **30 tests / 30 pass / 0 fail / 0 skipped / exit 0**（较修复前 26 项新增 M225 的 4 项回归测试）。**前后对比**：M225 前快照全量 **3439 tests / 4 fail / exit 1** → M225 后 **3443 tests / 0 fail / exit 0**；测试总数净增 **+4**（全部为 M225 新增回归测试），4 个失败全部转绿，无原通过用例退化。

#### E. 证据分层与硬门边界

- 【代码实证】Tower `--first-parent` 27 个 merge（27 merge / 0 非 merge）与 `1321dc1` 头；API 返回 29 个 PR 全部 merged/base=main、0 open/0 unmerged；远端 `main` HEAD `cf1db45` 与 tree `4e39bec`；`1321dc1:audit` vs 远端逐 blob 比对（1031 一致 / 1 仅本地 / 2 内容不同 / 0 仅远端，差异全部归属 M159）；资产计数（31/111、33、23、72+smoke、14 篇）；M225 前后全量/定向测试实测；M225 commit `67d98ec` 文件与 diff 统计。
- 【未证实待验】M224 会话的原始全量输出未入库（本任务已在同一提交快照复现同 4 个失败）；各 PR 的 CI checks、评审评论、标签与合并准入流程是否全部按 `12-WORKFLOW-PR-FLOW.md` 执行未逐项查 API；M223 是否曾经 PR 流程未在 API 列表体现；M159 漏同步由 Chief 补同步前，远端 `Fzcpp/audit` `main` 与本地 `tower-base` 仍差该 3 个文件；`10` §9.1.5 内层 bump 自动化仍未落地。
- **不改变里程碑结论**：本节仅证明协作流程、合入批次与纯 Node 测试证据。`reports/ms1/`（`142a554` 快照）、`reports/gl-gate/`、`reports/dom-p0/` 等已入库报告 JSON 本轮均未修改、未手改数字；M0b-② `windowValid=true` 干净窗基线仍未达成（M34 两次 `windowValid=false` 账本原样），M1 正式窗冷挂载/像素/GL 四档、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款巡检、M3 微信四层证据均**仍未整体通过**（§5 与 §14.34 C 表原样有效）。

---

### 14.38 M228–M234 证据链：attempt-3/4 失败归因、M230 V8 MemoryReducer 根因、M231 修复、M232 attempt-5 首次 `windowValid=true`、M233 归档与 M234 CI（`1321dc1` → `a1956fb`，2026-12-25 15:5x +0800 实测）

> 本节沿 §14.35–§14.37 惯例单列追加：`381131e`/`d12be51`/`66530ce`/`1321dc1` 四套快照数字保留在 §14.20–§14.37 原处不改写，本节给出后继基点 `a1956fb` 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / GitHub REST API 只读查询仅输出编号与 SHA / `node --test` TAP 汇总）与已归档报告文件（`reports/baseline/M0B-CLEAN-WINDOW-ATTEMPT-5-REPORT.md`、`m0b-clean-window-attempt-5-formal.json`、`outerMeta-attempt-5.json`），**未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、归档报告/JSON 字段、代码 diff 与本节独立复跑的测试结果标【代码实证】；V8 内部精确机制、未入库的 attempt-3/4 原始产物、未拉取的 PR checks/标签/评审评论标【未证实待验】或【估算/推断】。本节**更新** §14.34 C 表与 §14.37 的 M0b-② 状态：**M0b-② 已由 M232 attempt-5 首次达成 `windowValid=true` 正式干净窗（2026-12-25）；M1/M2/M3 仍未整体通过**。

#### A. Tower 合入批次与远端真实 PR #30–#33【代码实证 + API 实证】

- **Tower 头**：`git rev-parse tower-base-20261224` = **`a1956fb25b434d6d10048b0f2d433f8bcc95b1e5`**（短 `a1956fb`，`Merge branch 'feat/m233-archive-m0b-2-attempt-5-valid-clean'`，2026-12-25 15:54 +0800）。M231/M233/M234 批次（`692d5ce..a1956fb`）的 `--first-parent` 实测 **3 个 merge commit + 5 个非 merge 提交**：`90eb499`（15:35，M231 merge，分支提交 `c92a642` 15:12、`0a33dc1` 15:20、`b241dac` 15:29）、`a341643`（15:52，M234 merge，分支提交 `9429b42` 15:50）、`a1956fb`（15:54，M233 merge，分支提交 `2fb3af1` 15:45）。整个 `1321dc1..a1956fb` 为 **4 个 merge commit + 6 个非 merge 提交**（另含 M227 文档同步 merge `692d5ce` 14:05 与其分支提交 `114cce3`），`692d5ce` 位于 `1321dc1` 之后、`90eb499` 之前。
- **真实 PR #30–#33【API 实证，`GET /repos/Fzcpp/audit/pulls/{n}` 与 `commits?sha=main`，2026-12-25 15:5x +0800 只读查询，仅输出编号/SHA/状态，不输出任何凭据】**：
  - PR #30（M227 docs sync，merge `8bfbef2`）；
  - **PR #31**（M231）`fix(bench-baseline): M231 run outer CPU probes in fresh Node processes`：head `fix/m231-bench-baseline-cpu-probe-isolation` `0244866` → base `main`，`merged=true`，merge commit **`c6f3dccdd9041f5a3e4a412571620b1c3bc52227`**，merged_at `2026-12-25T07:36:35Z`（15:36:35 +0800），2 commits / 4 files；
  - **PR #33**（M234）`ci(pr-gate): trigger gate on reports/** paths`：head `ci/m234-pr-gate-reports-trigger` `8f3752b` → base `main`，`merged=true`，merge commit **`db4f945601543c86b197a52ffe83b240fd9768ff`**，merged_at `2026-12-25T07:54:08Z`（15:54:08 +0800），1 commit / 2 files；
  - **PR #32**（M233）`chore(reports): M233 archive M0b-2 attempt-5 clean-window valid report`：head `chore/m233-archive-m0b-attempt5` `1091bba` → base `main`（`base.sha=db4f945`），`merged=true`，merge commit **`de129544e14c46b5b0f7960c496674bed38456e9`**，merged_at `2026-12-25T07:55:59Z`（15:55:59 +0800），1 commit / 3 files。
  - **PR #1–#33 共 33 个全部 `state=closed`、`merged=true`、`base=main`**；远端 `Fzcpp/audit` `main` HEAD = **`de129544e14c46b5b0f7960c496674bed38456e9`**（PR #32 merge commit，已含 M231/M234/M233）。各 PR 的 CI checks、标签与评审评论本轮未逐项拉取，标【未证实待验】。

#### B. M228 attempt-3 / M229 attempt-4：两次 `windowValid=false` 失败账本（原样保留，不追溯改判）【报告实测】

| 项目 | attempt-3（M228，06:08–06:14Z） | attempt-4（M229） |
|---|---|---|
| `windowValid` / `failedChecks` | `false` / `["postDriftWithinThreshold"]`（仅 1/24 失败） | `false` / `["probesPass","postWindowProbeWithin25Pct","postDriftWithinThreshold"]` |
| `probesPass` | `true` | `false` |
| preLock / preWindow maxDev | 2.8% / 2.8%（15377.1µs） | 2.8% / 1.7%（15808.8µs） |
| postWindow maxDev | 7.8%（16892.2µs） | **36.2%**（21037.7µs） |
| `inLockPostDriftRatio` | 1.0985 | 1.3308 |
| `outerPreCpu → outerPostCpu` | 1.854ms → 5.446ms | 1.965ms → 5.717ms |
| `outerPostDriftRatio` / `postDriftRatio` | **2.9374** / 2.9374 | **2.9094** / 2.9094 |
| `maxLoadPctObserved` / `allLoadsOk` | 9.11% / true | 24.32% / true |
| `foreignChromeMax` / 样本 | 0 / 16/16/32/32（kept 96，excluded 0） | 0 / 16/16/32/32 |
| `functionalPass` / `pageErrorsTotal` / `scriptExitCode` | true / 0 / 0 | true / 0 / 0 |
| wrapper 退出码 | 1 | 1 |
| 锁 | `lockCreatedByWrapper=true`、`lockHeldThroughout=true`、`lockReleased=true`、`lockExistsAfterRelease=false` | 同左 |

- 两次均未写入 `reports/`（原始产物在各自 worktree `audit/out/baseline-runs/attempt-{3,4}-formal/`，gitignored，未入库）；按协议连续两次 `windowValid=false` 停止浏览器重跑、不放宽阈值、不追溯改判，转只读根因调查（M230）。数字来自 M228/M229 交卷记录与 M230 复测报告；原始 `outerMeta.json` 未入库，标【未证实待验：原始文件未入库，数字经 M230 复测交叉核对】。

#### C. M230 根因调查：长驻 Node V8 MemoryReducer idle Mark-Compact GC 使纯 JS outer 探针掉档 2.8–2.9x【实测 + 推断】

- **结论【实测】**：2.9x 不是宿主 CPU 变慢，而是探针方法/执行上下文伪漂移——wrapper 同一长驻 Node 进程内，`runCpuLoopProbeV2` 纯 JS 负载（`aluIterationsPerPass=1,000,000`、`scanPassesPerPass=4`、`workArrayLength=8192`、单 pass ~2ms）在空闲 ≥~8s 触发 V8 MemoryReducer Mark-Compact（reduce）GC 后掉档到 ~5.3ms（2.75–2.94x），探针自带 warmup（4–12 轮 CV 门控）+ 45 passes 无法恢复。
- **对照数据【实测】**：
  - fresh Node 子进程（每分钟新起，同一探针）：**1.966, 1.979, 1.971, 1.968, 1.975, 1.983, 2.025 ms**（7/7 次，6 分钟窗口，max/min 1.030）；
  - 同进程 WASM `kernel_step` 探针正常：hot 15576.6→15352.0µs（post/pre 0.986）、cold 15305.4→15090.0µs（0.986）；
  - 长驻进程 hot 复测：t=0 1.998ms → t=60 5.729ms（2.87x）→ t=120..300 5.635–6.017ms；cold 长驻（仅 t=0 与 t≈363 两次）post 5.457/5.509/5.466/5.305ms（2.70–2.80x）；
  - 宿主采样（每 30s，n=15）：全机近似 busy 0.99–2.13%（mean 1.54%，median 1.47%）、无 chrome 进程、Defender 空闲（QuickScan 2026-12-19）、无电源事件、System/Application 日志无 Warning/Error。
- **机制实验【实测】**：idle 5s 快（1.930ms）/ idle 10s 慢（5.543ms）/ idle 12–65s 均慢（5.27–5.57ms）；`--no-memory-reducer` 下 12s/65s 均快（1.862/1.834ms）；`perf_hooks` GC observer 在 8.22s/8.84s 观测到 major GC（kind 8/4，flags=32）；`--trace-gc` 显示 Mark-Compact（reduce）在 8305ms/8917ms，POST 仅重编译 MAGLEV OSR + TURBOFAN OSR、未回到非 OSR TURBOFAN；`--no-flush-bytecode` 与 `--no-efficiency-mode` 仍慢，排除字节码刷新与效率模式。
- **与 attempt-3/4 的对应【实测 + 推断】**：attempt-3 仅由该伪漂移触发（23/24 true，仅 `postDriftWithinThreshold` 失败；kernel 侧 preWindow 2.8%/postWindow 7.8%/inLock 1.0985 全部正常）；attempt-4 ≈ 伪漂移（~2.2x）× 真实尾部变慢（~1.33x，kernel postWindow 36.2%、hostLoad 33.45% 正确拦截）。**V8 内部精确机制（reduce GC 后优化代码回收/反馈重置使短 warmup 仅剩 MAGLEV/OSR 层）为【估算/推断】，未对照 V8 源码验证**。
- **建议（M230 finding，已由 M231 采纳）**：外层 pre/post CPU 探针改在全新短生命周期 Node 子进程执行，保留冻结 v2 参数与 ±25% 硬门；不追溯改判 attempt-3/4；修复后跑一次正式干净窗。

#### D. M231 修复：outer CPU 探针 fresh 子进程隔离、诚实失败 `null` 比值与 Node 20 兼容【代码实证】

- **PR #31（merge `c6f3dcc`，Tower merge `90eb499`）三提交**：
  1. `c92a642`（`fix(bench-baseline): run outer CPU probes in fresh Node child processes (M231)`，4 文件 +621/−5）：新增 `tools/bench-baseline/cpu-probe-child.mjs`（18 行，位置参数 `<label> <method>`，stdout 仅输出单行 JSON，异常写 stderr 并 exit 1）；`probe.mjs` 新增 `parseCpuLoopProbeChildOutput` 与 `runCpuLoopProbeInFreshProcess`（`spawnSync(process.execPath, [childScriptPath, label, method], {encoding:'utf8', timeout:120000, maxBuffer:8MB, windowsHide:true})`，严格校验 JSON 根、`mode`/`method`/`label`、`primaryMs`/`primaryUs` 有限正数、`maxDeviationPct` 有限非负、`timesMs` 非空、`thresholdPct===25` 及冻结参数 `aluIterationsPerPass=1000000`/`scanPassesPerPass=4`/`workArrayLength=8192`/`segmentCount=9`/`passesPerSegment=5`，任何不匹配拒绝为 `{ok:false, probe:null}`）；`wrapper.mjs` 新增 `OUTER_CPU_PROBE_FAILURE_EXIT_CODE=94`、`OUTER_CPU_PROBE_ISOLATION='fresh-node-child-process'`、`createFailedOuterCpuProbe`/`runOuterCpuProbe`/`recordOuterCpuProbeFailure`，`outerPreCpu`/`outerPostCpu` 均改走 fresh 子进程，`outerMeta` 新增 `outerCpuProbeTransport`/`outerCpuProbeFailure`。
  2. `0a33dc1`（`fix(bench-baseline): keep outer post drift ratio null on probe failure and harden child output parsing (M231)`，3 文件 +106/−12）：新增 `computeOuterPostDriftRatio`/`composePostDriftRatio`，任一探针失败时 `outerPostDriftRatio` 保持 `null` 不造数；加固子进程输出解析。
  3. `b241dac`（`test(bench-baseline): make M231 idle-GC regression cross-Node robust (M231)`，1 文件 +62/−10）：Node 20 Linux CI / V8 11.3 实测旧同进程 idle 后 pre 2.498ms → post 2.513ms ratio 1.006，不触发 MemoryReducer 降档，原硬断言 `legacyRatio > 1.5` 失败；改为 `classifyLegacyIdleDrop` 仅诊断（`observed` 不参与硬门），fresh 子进程 pre/post 比值仍硬断言 ∈ `[0.75,1.25]`。
- **硬门零放宽【代码实证】**：`PROTOCOL_POLICY`、`CPU_PROBE_V2_METHOD`、`KERNEL_PROBE_V2_METHOD`、`lock-lib.mjs`、`applyOuterWindowVerdict` 零改动；`thresholdPct=25`、`probeRatioMin/Max=0.75/1.25`、`driftRatioMin/Max=0.75/1.25`、`maxLoadPct=60` 保持原值。子进程失败诚实失败：probe 记 `mode='node-cpu-probe-child-failed'`、`primaryMs/primaryUs=null`、`pass=false`；pre 失败未建锁退出 94；post 失败保留 `runnerScriptExitCode` 并置 `scriptExitCode=94`，由既有 `scriptExitCodeZero` 检查判 `windowValid=false`。
- **测试【代码实证（M235 独立复跑）】**：`cd audit && node --test test/bench-baseline/*.test.mjs --test-concurrency=1` → **tests 40 / pass 40 / fail 0 / skipped 0 / exit 0**（duration_ms 13271.54；M231 新增 `test/bench-baseline/m231-outer-cpu-probe-isolation.test.mjs` 454 行 4 项测试）。M231 全量 `node --test --test-concurrency=1`（无外部 env）实测 **tests 3447 / pass 3441 / fail 0 / skipped 6 / exit 0**（M231 交卷记录；M235 未重跑全量）。

#### E. M232 attempt-5：首次 `windowValid=true` 正式干净窗【报告实测 + 代码实证】

- **运行**：M232 于 2026-12-25 15:36:15–15:42:35 +0800（`07:36:15.898Z`–`07:42:35.358Z`，wall 381s）在 `wt-232` 用 M231 修复版 `wrapper.mjs` 跑正式 attempt-5（`--run-tag attempt-5`，含锁外新鲜构建，未跳过构建；`sha256VerificationPass=true`、`markerPass=true`、`freshMtimePass=true`）。**EXIT=0、`windowValid=true`、`windowValidFailedChecks=[]`（24/24 checks 全 true）、`probesPass=true`**。
- **关键字段（`outerMeta-attempt-5.json` / `m0b-clean-window-attempt-5-formal.json`）**：

| 字段 | 实测值 |
|---|---|
| `inLockPostDriftRatio` | **1.1346**（preWindow 14945.8µs maxDev 5.6% → postWindow 16957.6µs maxDev 8.4%） |
| `outerPostDriftRatio` | **0.9891**（outerPreCpu 2.016ms → outerPostCpu 1.994ms） |
| `postDriftRatio` | **1.1346**（取偏离 1 更大者） |
| `outerCpuProbeTransport` | `isolation='fresh-node-child-process'`；pre `{childPid:33272, exitCode:0, ok:true}`；post `{childPid:30112, exitCode:0, ok:true}`；`outerCpuProbeFailure=null` |
| preLock probe | attempt 1/3 accepted：primaryUs 15054.9、maxDev 4.9% |
| `maxLoadPctObserved` / `allLoadsOk` | **8.47%** / true |
| `foreignChromeMax` | **0**（`foreignCheckCount=48`、`foreignProcessListFailureCount=0`、`foreignAccountingConsistent=true`） |
| `sampleCounts` | cold-deck 16 / cold-battle 16 / steady-deck 32 / steady-battle 32（kept 96 / excluded 0） |
| `scriptExitCode` / `functionalPass` / `pageErrorsTotal` | **0** / true / **0** |
| 锁与上下文 | `lockCreatedByWrapper=true`、`lockHeldThroughout=true`、`lockMissingDuringRunCount=0`、`outerLockMissingCount=0`（182 次外层检查）、`lockReleased=true`、`lockExistsAfterRelease=false`（rename 至 `chrome.lock.released-1798184555118`）、`contextsOpenAtEnd=0`、`openContextsAfterClose=0`、`contextLeakMax=0` |
| 环境 | Chrome `159.0.8154.113`、Node `v24.15.0`、AMD Ryzen 7 5800H（16 逻辑核）、20.92GB、ANGLE D3D11、390×844 DPR1；typora `c8b2f0486828f30492b4a9345bcd1f486a4a868e`、clash-royale `e75e363eb4ff01a8574707dbf6c0f57016a02f76` |

- **四块裸跑主判定（median / p95 / max，ms；n=16/16/32/32）【报告实测】**：

| 指标 | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 `frameMs` | 55.75 / 70.35 / 70.50 | 41.25 / 43.33 / 44.90 | 20.50 / 24.00 / 26.00 | 22.85 / 24.14 / 26.70 |
| `layoutMs`（未扣 K，含 K） | 1.30 / 1.52 / 1.60 | 15.95 / 17.25 / 18.00 | 0.90 / 1.10 / 1.20 | 13.60 / 14.09 / 14.60 |
| `C = collectMs` | 32.20 / 39.92 / 43.60 | 12.75 / 13.68 / 14.50 | 11.50 / 14.14 / 15.40 | 4.20 / 4.50 / 4.60 |
| `D = paintMs - collectMs` | 21.80 / 27.20 / 30.20 | 12.00 / 13.53 / 14.20 | 7.40 / 10.19 / 10.70 | 4.95 / 6.00 / 7.40 |
| `drawMs`（D 内子项，不加） | 21.80 / 27.15 / 30.00 | 12.00 / 13.50 / 14.10 | 7.40 / 10.14 / 10.70 | 4.90 / 5.89 / 7.20 |
| `syncMs` | 9.95 / 11.53 / 11.60 | 8.65 / 9.95 / 10.10 | 6.40 / 7.20 / 7.50 | 5.20 / 5.95 / 6.20 |
| `pointerUpSyncMs` | 126.50 / 131.53 / 132.50 | 73.05 / 76.70 / 77.60 | 67.65 / 71.03 / 75.60 | 42.35 / 45.47 / 49.10 |
| `row.t` | 186.55 / 197.57 / 202.30 | 126.65 / 130.82 / 134.50 | 94.15 / 100.14 / 108.60 | 74.10 / 78.29 / 84.50 |
| `wallToSettled` | 287.40 / 302.20 / 304.60 | 200.75 / 215.00 / 218.00 | 171.60 / 185.03 / 190.00 | 154.90 / 156.99 / 158.50 |

- 与历史 `eb90fb9` 四块几何平均比值 **0.5512**（跨窗、跨触发方式非配对，仅趋势对照，不作单变量归因）；裸跑 `layoutMs` 含 K 不冒称 `Lp`，精确 `Lp=layoutMs-kernelMs` 仅在另附插桩诊断轮（n=2/块）给出，不与裸跑混算。

#### F. M233 归档【代码实证】

- **PR #32（merge `de12954`，Tower merge `a1956fb`，分支提交 `2fb3af1`）仅新增 3 文件（+21,845 行）**：`reports/baseline/M0B-CLEAN-WINDOW-ATTEMPT-5-REPORT.md`（232 行，官方 `make-report.mjs --in <attempt-5 result> --run-tag attempt-5` 生成）、`reports/baseline/m0b-clean-window-attempt-5-formal.json`（20,196 行，与源 JSON 深度相等）、`reports/baseline/outerMeta-attempt-5.json`（1,417 行，与源 `outerMeta.json` 字节一致，sha256 `62b4defb11ba5ae3888c76387b263a8a7af2b78550ed9c1e02f14e0fad0af566`）。
- **历史文件未改动**：M34 attempt-1/2 的 `outerMeta-attempt-1.json`、`outerMeta-attempt-2.json`、`c8b2f04-four-blocks.json`、`C8B2F04-BASELINE-REPORT.md`、`BASELINE-CLEAN-WINDOW-REPORT.md` 原样保留。
- **现场复核**：`evaluateCleanWindow({ outerMeta: 归档 outerMeta })` → `windowValid=true`、`failedChecks=[]`、`exclusiveWindow=true`、24/24 checks 全 true；`node --test test/bench-baseline/*.test.mjs --test-concurrency=1` → 40/40/0/0 exit 0。
- **已知小瑕疵（M233 已登记 finding，未改工具/未手改报告）**：`tools/bench-baseline/make-report.mjs:277` §7 模板硬编码旧路径 `audit/reports/baseline/c8b2f04-four-blocks.json`，新报告 §7「完整原始 JSON」指向历史 M34 文件而非本次归档的 `m0b-clean-window-attempt-5-formal.json`；引用新报告 §7 时以本节与 `m0b-clean-window-attempt-5-formal.json` 为准。

#### G. M234 CI 触发路径【代码实证】

- **PR #33（merge `db4f945`，Tower merge `a341643`，分支提交 `9429b42`）**：`audit/.github/workflows/pr-gate.yml` 的 `on.pull_request.paths` 在 `docs/**` 后新增 `'reports/**'` 并同步头部注释（纯 docs-only 与纯 reports-only PR 均触发 `scope-guard` + `directed-tests`，无映射走 `unmapped→smoke`；仅扩大触发面、不放宽判定），`tools/pr-gate/README.md` 同步触发范围说明（2 文件 +3/−2）。
- **测试**：M234 定向测试 `node --test test/smoke.test.mjs test/pr-gate/*.test.mjs --test-concurrency=1` → **tests 62 / pass 62 / fail 0 / skipped 0 / exit 0**（M234 交卷记录；M235 独立复跑 `test/smoke.test.mjs --test-concurrency=1` 见 §H）。

#### H. M235 文档同步自检【代码实证】

- `cd audit && node --test test/smoke.test.mjs --test-concurrency=1` → **exit 0，tests 6 / pass 6 / fail 0 / skipped 0**（文档白名单与跨文档锚点门）。
- `cd audit && node --test test/bench-baseline/*.test.mjs --test-concurrency=1` → **exit 0，tests 40 / pass 40 / fail 0 / skipped 0**（含 M231 4 项）。
- `git diff --check` 干净；`git diff --name-only` 仅 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`、`audit/docs/10-ENGINEERING-HANDBOOK.md`、`audit/docs/11-EVIDENCE-LEDGER.md` 三文件；未启动浏览器、未改任何 `reports/` JSON、未改任何硬门阈值。M235 未重跑全量 `node --test`（全量 3443/3441/0/2 为 `1321dc1` 时点快照，M231 全量 3447/3441/0/6 为 M231 时点记录）。

#### I. 证据分层与硬门边界

- 【代码实证】Tower `--first-parent` 3 merge + 5 非 merge 与 `a1956fb` 头；API 返回 PR #30–#33 全部 merged/base=main、PR #1–#33 共 33 个全合并、远端 `main` HEAD `de12954`；M231 三提交 diff 与冻结参数/硬门零改动；M232 attempt-5 归档报告/JSON 字段（`windowValid=true`、`failedChecks=[]`、24/24 checks、比值/样本/锁/负载/错误数）；M233 三文件新增与历史文件未改、`evaluateCleanWindow` 24/24；M234 `reports/**` 触发与 62/62；M235 smoke 6/6 与 bench-baseline 40/40。
- 【估算/推断】V8 MemoryReducer reduce GC 后优化代码回收/反馈重置导致短 warmup 仅剩 MAGLEV/OSR 层的内部精确机制（M230 由 trace 与 flag 实验推断，未对照 V8 源码验证）；attempt-4 ≈ 伪漂移 × 真实尾部变慢的分解。
- 【未证实待验】M228/M229 attempt-3/4 原始 `outerMeta.json` 未入库（数字来自 M228/M229/M230 报告与 M230 复测）；PR #30–#33 的 CI checks、标签与评审评论未逐项拉取；M231 全量 3447/3441/0/6 为 M231 交卷记录（M235 未重跑全量）；`make-report.mjs:277` §7 旧路径瑕疵待工具 owner 修复。
- **里程碑边界**：attempt-5 是 `c8b2f04` 首个 `windowValid=true` 四块基线账本，只证明 **M0b-② 干净窗基线达成**；M34 两次 `windowValid=false` 与 M228/M229 两次 `windowValid=false` 历史账本原样保留；**M1 正式窗冷挂载/像素/GL 四档、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款巡检、M3 微信四层证据均仍未整体通过**（§5 与 §14.34 C 表其余维度原样有效）。

---

### 14.39 M235–M241 证据链：M237 报告生产者、M238 通用干净窗 hook、M239 GL 四档证据适配器、M240 mountIR 交互套件、M241 全量复核与 M242 独立复跑（`a1956fb` → `7f37f13`，2026-12-25 16:5x +0800 实测）

> 本节沿 §14.35–§14.38 惯例单列追加：`381131e`/`d12be51`/`66530ce`/`1321dc1`/`a1956fb` 各套快照数字保留在 §14.20–§14.38 原处不改写，本节给出后继基点 **`7f37f13`** 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / `git ls-tree` / `ls` 计数、GitHub REST API 只读查询仅输出编号与 SHA、`node --test` TAP 汇总）与已入库测试源文件；**未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件阅读与本节独立复跑的测试结果标【代码实证】；M237–M239 组件在真实 M1 测量输入下的端到端行为、PR #34–#38 的 CI checks/标签/评审评论、两轨逐 blob 等价标【未证实待验】。本节**更新** §5.1 M1-附 行与 §14.38 的「M1 工具链缺口」状态：**M1 工具链纯 Node 组件补齐；M0b-② 已由 attempt-5 首次达成 `windowValid=true`（§14.38 原样有效）；M1/M2/M3 仍未整体通过**。

#### A. Tower 合入批次与远端真实 PR #34–#38【代码实证 + API 实证】

- **Tower 头**：`git rev-parse tower-base-20261224` = **`7f37f13c812b85b0fc7ccf2bd1c2e5d069aa475c`**（短 `7f37f13`，`Merge branch 'feat/m239-m1-gl-evidence-adapter-four-tier-sc'`，2026-12-25 16:54:25 +0800）。`a1956fb..7f37f13` 的 `--first-parent` 实测 **5 个提交 = 5 个 merge commit + 0 个非 merge 提交**：`eb517fe`（16:08:23，M235 docs sync，分支提交 `009d4e1` 16:00:45、`f0a9d36` 16:05:57）、`af00cfc`（16:30:14，M240，分支提交 `aca12cf` 16:25:12）、`5046e66`（16:36:00，M237，分支提交 `9b5da61` 16:35:58）、`d99bf2e`（16:39:20，M238，分支提交 `5289279` 16:39:18）、`7f37f13`（16:54:25，M239，分支提交 `af8fd41` + 修复 `59bf21d`，均 16:54:24）。
- **真实 PR #34–#38【API 实证，`GET /repos/Fzcpp/audit/pulls/{n}` 与 `pulls?state=all&per_page=100`，2026-12-25 16:5x +0800 只读查询，仅输出编号/SHA/状态，不输出任何凭据】**：

| PR | 任务 | 标题 | head → base | 状态 | merge commit | merged_at（UTC；+0800） | 规模 |
|---|---|---|---|---|---|---|---|
| **#34** | M235 | `docs(audit): M235 sync M0b-2 attempt-5 valid clean window evidence` | `docs/m235-m0b-attempt5-evidence` → `main` | `merged=true` | `59c35f1868c1397be9f853e2f5b132adcb36fdf3` | `2026-12-25T08:09:34Z`（16:09:34） | 1 commit / 3 files / +139 −5 |
| **#35** | M240 | `test(m1): M240 mountIR public interaction suite` | `feat/m240-m1-interactions-suite` → `main` | `merged=true` | `e4517e9bd3b572bbbeb40a66ae574bd90852bb34` | `2026-12-25T08:31:28Z`（16:31:28） | 1 commit / 6 files / +1315 |
| **#36** | M237 | `feat(m1-gate): M237 M1 formal report producer and bundle normalizer` | `feat/m237-m1-formal-report-producer` → `main` | `merged=true` | `5e831d47f01ba42500f856d9b47de1b915183ed4` | `2026-12-25T08:38:26Z`（16:38:26） | 1 commit / 5 files / +1757 |
| **#37** | M238 | `feat(bench-baseline): M238 generic M1 clean-window runner hook` | `feat/m238-m1-clean-window-runner-hook` → `main` | `merged=true` | `ba6848c29a81e6076f49fa8a08972c97f8b1d3f0` | `2026-12-25T08:42:27Z`（16:42:27） | 1 commit / 3 files / +1259 −49 |
| **#38** | M239 | `feat(gl-gate): M239 M1 GL evidence adapter four-tier scenario contract` | `feat/m239-m1-gl-evidence-adapter` → `main` | `merged=true` | `ec983ca0e32bb03e1e1decfcfc55ccd482c3fd0f` | `2026-12-25T08:57:15Z`（16:57:15） | 1 commit / 2 files / +1655 |

- **PR #1–#38 共 38 个全部 `state=closed`、`merged=true`、`base=main`**（open 0、closed 未合并 0）；远端 `Fzcpp/audit` `main` HEAD = **`ec983ca0e32bb03e1e1decfcfc55ccd482c3fd0f`**（PR #38 merge commit，tree `fd1c6a9bc7509fe15ebd17e2681289d8d6f6d32c`）。各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】；Tower 合入轨（`tower-base` 的 merge SHA）与公开仓 PR 轨（merge commit 对象不同）逐 blob 逐文件等价未在本节重验【未证实待验】。§14.38 E 的 M232 attempt-5 归档与 §14.37 的 PR #1–#29 记录原样有效。
- **资产计数（`7f37f13` 工作树实测）**：`src/` **31 个目录 / 111 个 `.mjs`**；`tools/` **33 个目录**（M237–M239 均在既有 `tools/m1/`、`tools/bench-baseline/`、`tools/gl-gate/` 内加文件，无新工具目录）；`reports/` **23 个目录**（未变，无新入库报告）；`test/` **73 个测试子目录** + `smoke.test.mjs`（较 `1321dc1` 的 72 个新增 `m1-interactions`）；`prototypes/` 4 个目录；`docs/` 14 篇。`crates/*/dist/*.wasm` 未修改。

#### B. M235（Tower merge `eb517fe`，PR #34 merge `59c35f18`）文档同步【代码实证】

- 分支提交 `009d4e1`（3 文件 +139/−5：`docs/09` +16/−2、`docs/10` +7/−3、`docs/11` +116/−0）把 M0b-② attempt-5 `windowValid=true` 与 M228–M234 证据写入 `09` §7.6 / `10` 文首 M235 注记 / `11` §14.38；`f0a9d36`（3 文件 +3/−3，各 1 行替换）修正 `1321dc1..a1956fb` 提交区间计数。内容已在 §14.38 记载，本节不复述数字。

#### C. M237（Tower merge `5046e66`，PR #36 merge `5e831d47`）· M1 正式门报告生产者与 bundle normalizer【代码实证】

- **文件（5 个，+1757）**：`tools/m1/formal-gate-producer.mjs`（765 行，纯 JS、零 `node:*` 导入、无文件写入）、`tools/m1/produce-formal-gate-report.mjs`（276 行 Node CLI）、`test/m1-gate/formal-gate-producer.test.mjs`（417 行，13 个 test 块）、`test/m1-gate/formal-gate-produce-cli.test.mjs`（273 行，9 个 test 块）、`test/m1-gate/helpers.mjs`（+26 行合成 bundle 夹具）。
- **测量 bundle 契约**：`M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION='audit-m1-measurement-bundle/1'`（可选 `kind='audit-m1-measurement-bundle'`）；7 个必需段 `coldMount`/`hudL1`/`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll`（顶层或 `bundle.measurements`，两处相等重复可接受、不等拒绝），可选伴随 `environment`/`evidenceLayers`/`disclosure`（可与 bundle 内嵌互换，冲突拒绝）；不接受既有行内报告格式（`bundle-schema-unsupported`）。
- **失败关闭语义**：`normalizeM1MeasurementBundle` 安全克隆（拒 `__proto__`、抛错 getter、循环引用）；`produceM1FormalGateReport` 要求独立 `outerMeta` + bundle，对 `outerMeta` 现场调用 `evaluateCleanWindow` 重验（非独占锁、`windowValid!==true`、`exclusiveWindow!==true`、`windowValidFailedChecks` 非空、任一 `windowValidChecks.*===false`、`fatalError` 全部拒绝），拒绝嵌入 `outerMeta` 不一致（`outer-meta-conflict`）、bundle 窗口声明冲突（`windowValid`/`exclusiveWindow`/`exclusiveWindowValid`/`chromeLockHeld`/`formalWindow*`/`windowValidFailedChecks`/`exclusivity.*`）、全部豁免字段（`capabilities`/`textMode`/`notApplicable`/`sceneKind`/`sceneType`/`pureVector`/`vectorOnly`/`hasText`/`inkApplicable`/`inkMassApplicable` → `forbidden-exemption-field`）、缺段/缺字段/伴随冲突。组装规范 `audit-m1-formal-gate-report/1` 后先跑 M219 `validateM1ReportSchema`（失败返回 `source:'schema'` 不产出报告）再跑 `evaluateM1FormalGateReport(report)`（不传 options，17 门阈值与窗口策略零放宽）；测量超门仍产出诚实报告 + `verdict.formalPass=false`。
- **CLI**：`--outer-meta <path|-> --bundle <path|-> [--environment ...] [--evidence-layers ...] [--disclosure ...] [--generated-at <iso>] [--out <path|->（默认 stdout）] [--verdict-out <path|->] [--verdict-format json|markdown] [--allow-reports-write] [--help]`；至多一个 stdin 输入；`--out -` 与 `--verdict-out -` 同传拒绝。退出码 **0=产出且 formalPass=true；1=产出但 REJECT（仍按 `--out` 写报告）；2=用法/IO/解析/生产器校验失败或写盘被拒（零落盘）**。`checkWritableTarget` 默认拒绝写入 `<auditRoot>/reports` 或任何含 `reports` 路径段（大小写不敏感）的目标、拒绝覆盖输入文件、拒绝 `--out`/`--verdict-out` 相同；仅显式 `--allow-reports-write` 放行校验通过的 reports 路径。
- **测试证据（M237 交卷记录 + M242 独立复跑）**：`cd audit && node --test "test/m1-gate/*.test.mjs" --test-concurrency=1` → M242 实测 **tests 66 / pass 66 / fail 0 / skipped 0 / exit 0**（M219 既有 44 项 + M237 新增 22 项：13 个生产器测试含归档 `outerMeta-attempt-5.json` 重验产出 schema 合法 17/17 PASS 报告、拒绝 `mountir`/`gl-gate`/`text-pixel-gate`/`m1/batch-prototype` 旧报告与 attempt-1 `windowValid=false` 归档、超门下游诚实 REJECT、getter/循环/`__proto__` 安全；9 个 CLI 测试含 `--out -`/stdin/markdown verdict/reports 写拒绝零落盘/退出码 0/1/2）。M237 交卷时全量 `node --test` 为 3469/3463/0/6 exit 0（其分支时点快照，历史保留）。
- **边界**：`reports/` 下**没有任何 `audit-m1-formal-gate-report/1` 正式产物**，也**没有任何真实 M1 测量 bundle**；生产器只在合成夹具与归档 attempt-5 `outerMeta` 上验证；不启动浏览器、不改任何阈值。

#### D. M238（Tower merge `d99bf2e`，PR #37 merge `ba6848c2`）· 通用 M1 干净窗 runner hook【代码实证】

- **文件（3 个，+1259/−49）**：`tools/bench-baseline/wrapper.mjs`（+207/−49）、`tools/bench-baseline/m1-runner-hook.mjs`（262 行，纯 JS，仅 import `../m1/formal-gate-schema.mjs`）、`test/bench-baseline/m238-generic-m1-runner-hook.test.mjs`（790 行，11 个 test 块）。
- **wrapper CLI 增量**：`--runner-script <path>`、`--runner-args <raw>`（可重复，逐 token 原样消费）、`--runner-args-json <json-string-array>`、`--sample-counts-json <path>`；后三者无 `--runner-script` 时抛错。自定义模式（`runnerKind='custom-m1'`，`mission='M1'`，锁 owner `audit-m1-custom-runner`、task `M1`）跳过 clash-royale 构建，spawn `node <runner-script> ...`；外层仍跑锁前 CPU 探针、排空循环、preLock/preWindow/postWindow kernel 探针、原子建锁 + 所有权检查、post 排空、锁 rename 释放、outer post fresh 子进程 CPU 探针、冻结 `evaluateWindowValid(PROTOCOL_POLICY)`。默认路径（`runnerKind='clash-royale-baseline'`，锁 owner `audit-m34-baseline`、task `M34`，硬编码 `runner.mjs` 四块参数）与 `PROTOCOL_POLICY`/`minSampleCounts` 8/8/16/16/`lock-lib.mjs` 零改动，`outerMeta` 只增 `runnerKind`/`runnerScript`/`runnerArgs`/`m1Hook` 附加键。
- **runner 结果契约**：环境变量 `M1_WRAPPER_RUNNER_JSON_OUT`（输出路径）、`M1_WRAPPER_WORK_DIR`、`M1_WRAPPER_RUN_TAG`、`M1_WRAPPER_TOKEN`、`M1_WRAPPER_LOCK_PID`、`M1_WRAPPER_CHROME_LOCK_PATH`、`M1_WRAPPER_TYPORA_ROOT`、`M1_WRAPPER_GAMES_ROOT`、`M1_WRAPPER_RUNNER_SCRIPT`，可选 `M1_WRAPPER_CHROME_PATH`、`M1_WRAPPER_SAMPLE_COUNTS_JSON`；结果 JSON 与 `runner.mjs` 同形（`bare.*`/`loadMetrics`/`foreignSummary`/`foreignChromeMax`/`environment`/`gameCommit`，或同名字段平铺）。缺失字段失败关闭：计数 -1、布尔 false、`maxLoadPctObserved=null`、`m1Hook.resultPresent=false`、`problems[]` 记录原因。
- **sampleCounts 映射（`m1-runner-hook.mjs`）**：`M1_SAMPLE_COUNT_BLOCKS` = `cold-deck`/`cold-battle`/`steady-deck`/`steady-battle`；`M1_SAMPLE_COUNT_ALIASES` = `m1-cold-mount→cold-deck`、`m1-hud-l1-burst→cold-battle`、`m1-scroll-prebaked-backdrop→steady-deck`、`m1-scroll-live-backdrop→steady-battle`；`resolveM1SampleCounts` 优先级 `--sample-counts-json`（侧车，支持 `{sampleCounts:{...}}` 包装）> runner 上报，同源规范键 > 别名；缺失/非法（非整数/负数/字符串）记 0 并记 `sampleCountsProvenance`/`sampleCountsMissingBlocks`/`sampleCountsInvalidEntries`/`problems`，由未改动的 `evaluateWindowValid` 诚实判 `sampleCountsMeetMinimum` 失败。`validateOuterMetaAgainstM1Schema` 用最小骨架报告调用 M219 `validateM1ReportSchema` 并只取 `outerMeta.*` 错误写入诊断字段 `outerMeta.m1SchemaValidation`，不改变冻结 `windowValid` 裁决。
- **测试证据（M238 交卷记录 + M242 独立复跑）**：`cd audit && node --test "test/bench-baseline/*.test.mjs" --test-concurrency=1` → M242 实测 **tests 51 / pass 51 / fail 0 / skipped 0 / exit 0**（duration ~13.5s；较 M231 的 40 项 +11 项 M238 测试：fake-child 成功（env/argv/lock 证据 + schema ok + `evaluateCleanWindow`/`evaluateWindowValid` 24/24 true）、非零退出无 JSON 诚实失败、计数缺失/不足、场景键映射、child 篡改锁、已存在 chrome.lock EEXIST exit 98 不覆盖不 spawn、排空超时 exit 99 不建锁、参数/侧车锁外失败、默认基线路径与冻结策略回归、纯 LF/无 `node:`/无 `eval`/`new Function` 检查）。M238 交卷时全量 `node --test` 为 3458/3452/0/6 exit 0（其分支时点快照，历史保留）；M238 记录一次 M231 10s 真实 CPU 探针在宿主负载下的瞬时抖动（ratio 0.6791），隔离重跑 4/4 与后续两次全目录 51/51 通过，未改 M231 测试/探针/阈值。
- **边界**：hook 只做干净窗计量与 `outerMeta`，尚无任何真实 M1 runner 经它跑正式窗；自定义模式真实运行会建 `.team/chrome.lock`（正式计时窗，须授权）；其测试全部 fake-child + 临时目录，不启动浏览器。

#### E. M239（Tower merge `7f37f13`，PR #38 merge `ec983ca0`）· M1 GL 四档证据适配器【代码实证】

- **文件（2 个，分支净 diff +1655/−0：`af8fd41` 新增 +1620，`59bf21d` 修复 +37/−2）**：`tools/gl-gate/m1-evidence-adapter.mjs`（905 行，纯 ESM、零 `node:*` 导入、零 DOM；`af8fd41` 初版 885 行 → `59bf21d` 后 905 行）、`test/gl-gate/m1-gl-evidence-adapter.test.mjs`（750 行，14 个 test 块；修复 `59bf21d` 在既有测试内增补冲突 tier 断言 + `uiInstancesDrawnTotal` 断言、实现侧 +22/−2 收紧冲突别名 tier 的 per-scenario lossless 为 `null`）。
- **四档场景契约（`M1_GL_SCENARIO_CONTRACT`，阈值从 `GL_GATE_THRESHOLDS` 导入，绝不重定义/放宽）**：`battleNoBackdrop→battleNoBackdrop（≤40）`、`battleTwoBackdrops→battleTwoLiveBackdrop（≤120）`、`scrollPrebakedBackdrop→deckScrollPrebaked（≤45）`、`scrollLiveBackdrop→deckScrollLive（≤100）`；评估器别名（`GL_GATE_SCENARIO_ALIASES`）输入侧接受，同一场景重复别名与未知场景键 fail-closed。
- **输入**：`{ scenarios: { <key>: { off, on, uiPassFrames（别名 on.uiPassFrames）, overheadSamples（别名 overhead）, vertices?, sceneHashes?, pixelComparison? } }, wrapperSelfCheck, windowValid, chromeLockHeld, uiPassDepthBalanced, realGameRun, counting: { source?, method?, threeExcluded: true }, thresholds?, statRule? }`。
- **管线**：逐场景 `evaluateWrapperLosslessGate` → 聚合严格无损门（仅当四档均为严格 pass 时 `isStrictLosslessGatePass`；像素/盒最大与累加偏差、`pageErrors` 为空）；逐场景 `validateWrapperSnapshot` + uiPassDepth 扫描 + `evaluateWrapperOverheadGate`（严格 <3% 或 <0.2ms）；`evaluateGlGates`（规范键映射 + 有效窗口旗标）；`evaluateBaselineGlGate`（聚合无损、`wrapperSelfCheck`、最差场景原始开销样本）。最差场景按 (invalid>fail>pass, max deltaPct) 选。
- **输出**：`glDraw.{battleNoBackdrop,battleTwoBackdrops,scrollPrebakedBackdrop,scrollLiveBackdrop}` = UI 绘制帧（`glDrawCallsUi > 0`）`glDrawCallsUi` 的 `max(mean, median)`（mean-and-median 门值的精确单值投影；mean/median/max/frames/threshold 披露在 `glDrawDetails`，另附 `uiInstancesDrawnTotal` 的 count/mean/median/max/sum）；`disclosure.glCounting.{source,threeExcluded,method}`（`threeExcluded=true` 只在调用方字面担保 `counting.threeExcluded===true` 时给出）；`lossless`/`overhead` 聚合与逐场景门；`glGate`、`baseline`、`windowFlags`、`missingScenarios`、`invalidScenarios`、`reasonCodes`、`gateStatus`、`pass`、`formalWindow`、`formalM1GlGateRunOnRealGames`。缺失场景/空帧/零 UI 帧 → `glDraw[key]===null`（绝不置 0）且 `gateStatus='invalid'`；敌对 getter/非对象输入返回 invalid 不抛且不部分产出。`pass`/`formalM1GlGateRunOnRealGames=true` 需要 `realGameRun=true` + 四档 GL 门全过 + 四档严格无损 + 四档正式开销 + 基线证书/自检 + 正式窗旗标 + 显式 Three 排除担保 + 无缺失/非法/未知/重复/缺失项；冲突别名 tier 的 per-scenario lossless 门为 `null`。
- **测试证据（M239 交卷 + M242 独立复跑）**：`cd audit && node --test "test/gl-gate/*.test.mjs" --test-concurrency=1` → M242 实测 **tests 87 / pass 86 / fail 0 / skipped 1 / exit 0**（1 skip 为 `AUDIT_RUN_REMOTE_GL_TESTS=1` 远端 opt-in；目录含 M101/M218/M239 及对抗/r2/r3 共 9 个测试文件；M239 新文件 14 个 test 块覆盖契约/卫生/正例/非真游戏诚实失败/缺失场景 null/超限与 max(mean,median) 尖刺/无损失败/开销边界/窗口自检/别名与重复/arm 别名与重复/disclosure 默认与畸形/收紧与放宽阈值/敌对访问器/冲突 tier null）。M239 交卷时全量 `node --test --test-concurrency=1` 为 3461/3455/0/6 exit 0（其分支时点快照，历史保留）。
- **边界**：适配器尚未接入任何真实 mountIR runner 或被真游戏场景调用；入库 `reports/gl-gate/gl-gate-verify.json` 未改动（仍 `pass=true` 仅包装器/裁决器自检、`windowValid=false`、`formalM1GlGateRunOnRealGames=false`）；四档真游戏 GL 门仍未测。

#### F. M240（Tower merge `af00cfc`，PR #35 merge `e4517e9b`）· mountIR 公开交互套件（纯 Node）【代码实证】

- **文件（6 个，+1315）**：`test/m1-interactions/fixtures.mjs`（194 行，shell + 22 张手牌卡 `cardTile` 含 progress/level/selected + `cardStyle` 状态徽章 + 5 张手牌）、`harness.mjs`（466 行，真实 `prototypes/mountir/draw-plan.mjs` `MountDrawPlan` + 真实 `src/scroll-controller` `ScrollCoordinator` 单 G0 写者桥 + 真实 `src/event-geometry` `createPointerRouter` + 显式宿主焦点/键盘控制器）、`cases.mjs`（477 行，`CASES`/`CATEGORIES`/`runCase`/`runAllCases`，28 例六类）、`m1-interactions.test.mjs`（79 行，6 个 test 块）、`run-suite.mjs`（60 行 CLI，`--json` 拒绝写 `reports/`）、`README.md`（39 行）。
- **28 例六类**：scroll 6（`scroll-programmatic`/`scroll-clamp-bounds`/`scroll-coalesce-writes`/`scroll-visibility-window`/`scroll-hit-routing`/`scroll-round-trip`）、slot-click 5（`slot-click-selects-card`/`slot-click-blank-miss`/`slot-click-hand-card`/`slot-click-progress-patch`/`slot-text-update`）、toggle-visibility 4、style-state-patch 5、focus-keyboard 4、pointer-routing 4；每例断言可观察状态（逻辑盒坐标、槽值、上传字节范围、命中 target、焦点 id、click 目标）并带实时负控（`negative.ok`）。
- **实测（M240 交卷 + M242 独立复跑）**：`node test/m1-interactions/run-suite.mjs` → **28/28 passed（100%），negatives 28/28，exit 0**；`node --test test/m1-interactions/m1-interactions.test.mjs --test-concurrency=1` → **tests 6 / pass 6 / fail 0 / skipped 0 / exit 0**（注册表六类唯一 id、100% + 负控、无 skip/todo、扰动滚动期望被拒的有牙测试、空白点点击不得伪造 target、无 DOM 全局纯 Node 检查）。M240 交卷时全量 `npm test` 为 3457/3451/0/6 exit 0（分支时点快照，历史保留）；首次先红 22/28 经修正 harness 双 G0 写与断言 oracle 消除，未放宽门。
- **边界**：纯 Node 组件级公开交互套件（对应 `docs/06` §2.1「M1 靶子组件公开交互用例通过率 100%」条目），**不等于**浏览器正式窗或 M1 全链路验收；焦点/键盘为宿主侧控制器（mountIR 本体无焦点模型，已核 `mountir.mjs`/`draw-plan.mjs`）；不启动浏览器、不占锁槽、不写 `reports/`、不改 `package.json`（`node --test` 自动发现）。`docs/06` 文本仍保留历史「M1 正式门未过」表述，未在 M242 scope 内改写。

#### G. M241 全量复核与 M242 独立复跑【代码实证（本任务实跑）】

| 项目 | M241（`wt-241`，`7f37f13`） | M242（`wt-242`，`7f37f13`，本任务） |
|---|---|---|
| 命令 | `AUDIT_TYPORA_ROOT=... AUDIT_GAMES_ROOT=... node --test --test-concurrency=2` | 同 env、同命令 |
| Node | v24.15.0 | v24.15.0 |
| 真实退出码 | **EXIT=0** | **EXIT=0** |
| 计数 | **tests 3504 / pass 3502 / fail 0 / cancelled 0 / skipped 2 / todo 0** | **tests 3504 / pass 3502 / fail 0 / cancelled 0 / skipped 2 / todo 0** |
| 耗时 | `duration_ms` 130381.5054（约 2 分 10 秒） | `duration_ms` 127676.1073（约 2 分 08 秒） |
| skipped | 2 项均为远端 SSH opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1`、`AUDIT_RUN_REMOTE_GL_TESTS=1`） | 同样 2 项（日志 :641 / :1175） |

- **对比历史基线**：M226（`1321dc1`）3443 tests / 3441 pass / 0 fail / 2 skipped → `7f37f13` 3504/3502/0/2，净增 **+61 tests / +61 pass**，fail 维持 0、skipped 仍为同样 2 个 opt-in。全量日志无 `not ok` / `✖`；日志中的 `golden-compare` 安全红线报错与 `switch-lab` 超 4 MiB `pass=false` 均为预期断言用例且测试本身通过。
- **M242 定向测试（`--test-concurrency=1`，日志重定向查真实退出码）**：`test/smoke.test.mjs` **6/6/0/0 exit 0**；`test/m1-gate/*.test.mjs` **66/66/0/0 exit 0**；`test/bench-baseline/*.test.mjs` **51/51/0/0 exit 0**；`test/gl-gate/*.test.mjs` **87/86/0/1 exit 0**；`test/m1-interactions/m1-interactions.test.mjs` **6/6/0/0 exit 0**；`test/m1-interactions/run-suite.mjs` **28/28，negatives 28/28 exit 0**。未启动浏览器、未占锁槽、未写 `reports/`、未改任何阈值。

#### H. M242 文档同步自检【代码实证】

- 本任务只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.7）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M242 注记、§2.1 测试速查与全量计数、新增 §2.12）、`audit/docs/11-EVIDENCE-LEDGER.md`（§5.1 M1-附 行证据补充、追加 §14.39）三文件，纯 LF；`git diff --check` 干净；`node --test test/smoke.test.mjs --test-concurrency=1` → **6/6/0/0 exit 0**；`git status --short` 仅三文档。未改 `reports/`、`src/`、`tools/`、`test/`、阈值或 `package.json`。
- 另记：`docs/06` §2.1/§8 仍把 M1 公开交互用例列为未提供套件的历史表述（不在 M242 scope），以本节 §F 与 `11` §5.1 M1-附 行为准。

#### I. 证据分层与硬门边界

- 【代码实证】Tower `--first-parent` 5 merge（`eb517fe`/`af00cfc`/`5046e66`/`d99bf2e`/`7f37f13`）与 `7f37f13` 头；API 返回 PR #34–#38 全部 merged/base=main、PR #1–#38 共 38 个全合并、远端 `main` HEAD `ec983ca0`（tree `fd1c6a9b…`）；M237 producer/bundle 契约与 CLI 退出码/写盘保护、M238 wrapper 四参数/子进程契约/sampleCounts 映射/默认路径冻结策略零改动、M239 四档契约/阈值复用/null 语义/`59bf21d` 冲突 tier 修复、M240 28 例六类与真实组件（`MountDrawPlan`/`ScrollCoordinator`/`createPointerRouter`）+ 宿主焦点控制器；M242 全量 3504/3502/0/2 exit 0 及全部定向测试真实退出码。
- 【未证实待验】M237–M239 组件在真实 M1 测量 bundle / 真实 mountIR runner / 真游戏场景下的端到端行为（尚无任何真实 bundle、正式窗或适配器调用）；PR #34–#38 的 CI checks、标签与评审评论；Tower 轨与公开仓 PR 轨逐 blob 等价；`docs/06` 对 M1 交互套件表述的后续同步。
- **里程碑边界**：M237–M240 是**纯 Node 工具链/测试组件就绪**，M241/M242 是**全量纯 Node 测试全绿复核**；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告，`reports/baseline/` 仍只有 M0b-② attempt-5 四块基线（§14.38 原样有效）。**M1 正式窗冷挂载 ≤20ms、L1 无插桩单槽 ≤0.05ms、全场景盒 ≤0.5px 与像素门、GL 四档（≤40/≤120/≤45/≤100）、含 backdrop 滚动 `drawMs`（≤2.2/≤1.0ms）、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据均仍未整体通过/未验**（§5 与 §14.34 C 表其余维度原样有效）。

---

### 14.40 M243–M245 证据链：M243 mountIR own-rust 远程浏览器 runner 与测量 bundle、M244 wx-ir-audit bigint 文件标识修复、M245 全量 3525/3523/0/2 与 wx-ir-audit 5×49/49（`7f37f13` → `b7e5d67`，2026-12-25 17:5x–18:0x +0800 实测）

> 本节沿 §14.35–§14.39 惯例单列追加：`7f37f13` 及更早各套快照数字保留在 §14.20–§14.39 原处不改写，本节给出后继基点 **`b7e5d67`** 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / `git diff --stat` / `git ls-tree` / `ls` 计数、GitHub REST API 只读查询仅输出编号与 SHA、`node --test` TAP 汇总）、已入库测试源文件与 wt-243 的 gitignored 远程运行产物（`audit/out/m243-remote-own-rust/`、`audit/out/m243-r4-remote-own-rust/`）；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件阅读与本任务独立复跑的测试结果标【代码实证】；M243 远程浏览器数字标【报告实测·非独占参考窗】（产物未入库，经 M243 评审 R1/R2 原始 fetch 记录与本任务现场读取核对）；M243 组件在正式干净窗下的端到端行为、PR #39–#41 的 CI checks/标签/评审评论、两轨逐 blob 等价标【未证实待验】。**M0a/M0b-① 已完成、M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38，无新增）；M1/M2/M3 仍未整体通过，M1 冷挂载 ≤20ms 仍未达标。**

#### A. Tower 合入批次与远端真实 PR #39–#41【代码实证 + API 实证】

- **Tower 头**：`git rev-parse tower-base-20261224` = **`b7e5d67e3c34c601ddc896f2f449625f054fa44c`**（短 `b7e5d67`，`Merge branch 'feat/m243-mountir-own-rust-remote-browser-run'`，2026-12-25 17:55:11 +0800）。`7f37f13..b7e5d67` 的 `--first-parent` 实测 **3 个 merge commit + 0 个非 merge 提交**：`15c373a`（17:19:12，M242 docs sync，分支提交 `8bd08b7` 17:08:21 + `e026790` 17:16:28，3 文件净 +136/−4）、`efe9093`（17:30:23，M244，分支提交 `c9d2a23` 17:23:24，2 文件 +165/−5）、`b7e5d67`（17:55:11，M243，分支提交 `0daf22e` + `da99154`（R4），7 文件 +2326/−75）。M245 只读 survey 分支 `feat/m246-post-m243-m244-full-suite-integrati` 停在 `b7e5d67`（领先 0 提交），未产生树改动、无独立 merge/PR。
- **真实 PR #39–#41【API 实证，`GET /repos/Fzcpp/audit/pulls/{n}` 与 `pulls?state=all&per_page=100`，2026-12-25 17:5x–18:0x +0800 只读查询，仅输出编号/SHA/状态，不输出任何凭据】**：

| PR | 任务 | 标题 | head → base | 状态 | merge commit | merged_at（UTC；+0800） | 规模 |
|---|---|---|---|---|---|---|---|
| **#39** | M242 | `docs(audit): M242 sync M237-M241 M1 tooling and full-suite evidence` | `docs/m242-m1-tooling-evidence` → `main` | `merged=true` | `3873797279c78d39b509d6acb92eebfd96cb28c6` | `2026-12-25T09:20:21Z`（17:20:21） | 1 commit / 3 files / +136 −4 |
| **#40** | M244 | `fix(wx-ir-audit): M244 bigint file identity for hardlink guard on Windows` | `fix/m244-wx-ir-audit-bigint-identity` → `main` | `merged=true` | `8357b5f9db11811c02e0bdb003e9ef4b1250a770` | `2026-12-25T09:31:41Z`（17:31:41） | 1 commit / 2 files / +165 −5 |
| **#41** | M243 | `feat(mountir): M243 own-rust remote browser runner and M1 bundle` | `feat/m243-mountir-own-rust-runner` → `main` | `merged=true` | `1b2c6d1cfa6eb23a47ed8b7b98d4c6d46b5791d3` | `2026-12-25T09:57:42Z`（17:57:42） | 1 commit / 7 files / +2326 −75 |

- **PR #1–#41 共 41 个全部 `state=closed`、`merged=true`、`base=main`**（open 0）；远端 `Fzcpp/audit` `main` HEAD = **`1b2c6d1cfa6eb23a47ed8b7b98d4c6d46b5791d3`**（PR #41 merge commit）。各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】；Tower 合入轨与公开仓 PR 轨提交对象不同（GitHub PR #41 为 1 commit，Tower `b7e5d67` 为 2 个分支 commit 的 merge），逐 blob 逐文件等价未在本节重验【未证实待验】。
- **资产计数（`b7e5d67` 工作树实测）**：`src/` **31 个目录 / 111 个 `.mjs`**；`tools/` **33 个目录**（M243 在既有 `tools/mountir/` 加 `mountir-bundle.mjs`）；`reports/` **23 个目录**（未变，无新入库报告）；`test/` **73 个测试子目录** + `smoke.test.mjs`（M243 在既有 `test/mountir-kernel/` 加 2 文件、M244 在既有 `test/wx-ir-audit/` 加 1 文件，无新测试目录）；`prototypes/` 4 个目录；`docs/` 14 篇。`crates/*/dist/*.wasm` 未修改（layout kernel 677,514 B sha256 `f43bf2e2…7c6`；font shaper 120,527 B sha256 `ca83ccb0…669e`）。

#### B. M243（Tower merge `b7e5d67`，PR #41 merge `1b2c6d1c`）· mountIR own-rust 远程浏览器 runner 与 M1 测量 bundle【代码实证 + 报告实测·非独占参考窗】

- **文件（7 个，+2326/−75）**：`tools/mountir/run-mountir.mjs`（现 1617 行，+637/−39）、`tools/mountir/mountir-bundle.mjs`（新增 527 行）、`tools/mountir/render-report.mjs`（现 382 行，+92/−12）、`prototypes/mountir/index.html`（现 131 行，+88/−23）、`prototypes/mountir/mountir.mjs`（现 1359 行，+44/−1）、`test/mountir-kernel/run-mountir-own-rust-bundle.test.mjs`（新增 586 行，12 个 `test()`）、`test/mountir-kernel/review-r4-regressions.test.mjs`（新增 352 行，6 个 `test()`）。本地 `0daf22e` + `da99154` 净 diff 与 GitHub PR #41 files 统计一致。
- **CLI 与远程编排（代码实证）**：`--kernel-mode own-rust|prototype`（`MOUNTIR_KERNEL_MODES` 冻结为两者；own-rust 传 `?kernelMode=own-rust&kernelWasm=/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm&fontShaperWasm=/crates/audit-font-shaper/dist/audit_font_shaper.wasm&font=/__mountir-font`）；`--out-dir` 默认 gitignored `audit/out/mountir`，`resolveOutMountirDir` 拒绝写入 `audit/reports/` 及 dot-segment 目标（除非显式 `--allow-reports-write`），`--post-process-only` 路径同样先过该守卫；`--remote`/`--host`/`--keep-remote`/`--remote-font` 走 ssh `audit-tencent`，远端在 `audit-with-browser-lock`（flock `/tmp/audit-remote-browser.lock`，等待 900s、运行 `timeout --kill-after=15s 600s`、ssh exec 超时 `(900+600+120)*1000=1,620,000ms`）内执行 `run-mountir.mjs --remote-linux --kernel-mode own-rust --out-dir "$REMOTE_DIR/out" --tools-node-modules /opt/audit-runner-tools/node_modules`，远端目录 `/tmp/m243-mountir-XXXX` 跑完删除并核对 `verifiedAbsent`；远程结果 schema `audit-m243-mountir-remote-run/1`，记 `windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`、`localChromeLockTouched=false`、`localSlotTouched=false`。`render-report.mjs` 改为 kernelMode-aware（own-rust 标题/§2A 内核与字体 sha256 + boot 证据/§4 `syncMs` 冷挂载口径/§5 own-kernel 计数与诚实 teeth 说明；不再输出「不加载任何 wasm 内核」「m35-mountir」「git add -f」等 M35 旧文案；prototype 模式输出与入库 `reports/mountir/MOUNTIR-PROTOTYPE-REPORT.md` 字节一致）。
- **bundle 契约与诚实性（代码实证 + 产物实读）**：`buildMountirMeasurementBundle` 输出 `schemaVersion='audit-m1-measurement-bundle/1'`、`kind='audit-m1-measurement-bundle'`、`producedBy='tools/mountir/run-mountir.mjs (M243, browser reference-window measurement bundle)'`；仅 `coldMount`/`hudL1` 为实测段，`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 全部 **`null`** 并逐项写入 `unmeasuredSections`；`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`、`formalM1MilestoneGate=false`；`disclosure.golden=null`、`disclosure.glCounting=null`；`evidenceLayers` = measured 9 / estimatedOrInference 2 / unverified 4。`coldMount` 保守映射：`frameMs.max = max(raw rAF 样本, 每 DPR 峰值, DPR1/DPR2 syncMs 最大)`，`samples` = raw rAF 样本 + 两个 syncMs，`rawRenderOnlyMax`/`rawRenderOnlySamples` 单列，`definitions.frameMs/syncMs` 与 `unverified` 明示 `syncMs` 是 M1 冷挂载 ≤20ms 权威口径。M237 producer/fail-closed 验证（M243 评审 R1/R2 实测）：真实 bundle 被 producer 以 **5 个 `bundle-window-conflict`** 拒绝且不产出报告；剥离窗口声明后的 7 段 bundle 可被 normalizer 接受、实测字段通过 `validateM1ReportSchema`；放入 `helpers.mjs makeGoodReport()` 的冷挂载评估得 `cold-mount-frame-ms` **fail / threshold-exceeded / measured 89.1**（修复前 0.5ms 会假 PASS）。**`reports/` 下无任何 `audit-m1-formal-gate-report/1` 产物，M243 也未新增入库报告。**

- **远程实测（R4 最终轮，产物在 wt-243 gitignored `audit/out/m243-r4-remote-own-rust/`，未入库）**：
  - 运行：2026-12-25 17:46:44–17:48:54 +0800 远端 `audit-with-browser-lock` pid 633450 获取/释放；`remoteExitCode=0`；staged 99 文件 4,700,160 B；取回 `MOUNTIR-MEASUREMENT-BUNDLE.md`、`MOUNTIR-PROTOTYPE-REPORT.md`、`mountir-measurement-bundle.json`、`mountir-results.json`、`screenshots/` 共 532,480 B（gzip 328,193 B）；远端 `/tmp/m243-mountir-mXefXX` `remoteCleanup.removed=true`、`verifiedAbsent=true`、`leftoverProcessesForTempDir=0`；`localChromeLockTouched=false`、`localSlotTouched=false`；`error=null`。
  - 环境：腾讯云 `audit-tencent`（Ubuntu 24.04，Linux 6.8.0-138-generic，host VM-0-15-ubuntu，Node v22.14.0，Playwright 1.55.0，`/opt/audit-runner-tools`）；Chromium `140.0.7339.16` headless（Playwright default 可执行）；GPU `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`；视口 390×844，DPR1/DPR2 双测。
  - own-rust 装载：`kernelModeBoot.kernelModeLiveDpr1='own-rust'`、`kernelModeLiveDpr2='own-rust'`；`ownRustBoot` kernelWasm `/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` 677,514 B sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`；fontShaperWasm `/crates/audit-font-shaper/dist/audit_font_shaper.wasm` 120,527 B sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`；OS 只读字体 `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf` 759,720 B sha256 `ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280`（os-system-font, not committed）；`textProviderKind='font-shaper-rs'`。冷挂载 own-kernel：DPR1/DPR2 均 `kernelBoxCount=241`、`kernelStatus=0`、`mountTreeCalls=1`、`auditStepCalls=1`、`auditStepFullCalls=1`；冷挂载期间 wasm 实例化增量 0（boot 时实例化）。
  - 冷挂载数值与未达标判定：R4 `coldMount.frameMs.max=89.1ms`（保守值；`rawRenderOnlyMax=0.5ms`；samples 12 个）；`coldMount.syncMs=89.1ms`（DPR1 `coldSyncMs=89.1`、DPR2 `coldSyncMs=67.6`）；`rowT=836.2ms`、`wallToSettled=2694.3ms`（DPR1 336.8/825.9、DPR2 836.2/2694.3）；4 次复跑 `syncMs` 样本 DPR1 `[65.2, 66.9, 76, 80.1]`（中位 76）、DPR2 `[65, 66.1, 67.4, 74.2]`（中位 67.4）。首轮远程参考窗（`audit/out/m243-remote-own-rust/`，17:27:40–17:29:51 +0800）主运行 `syncMs` DPR1 **67.2** / DPR2 **77.0** ms，`frameMs.max=0.5ms`（R1 评审 P2-1 发现该非保守映射，R4 已修复）。（`mountTiming.syncTotalMs` 80.1/66.1 为另一字段，勿与 `coldSyncMs`/bundle `syncMs` 混用。）**结论：M1 冷挂载 ≤20ms 未达标**（65–89.1ms，约 3.3–4.5× 门值），且为非独占参考窗，不能作为正式门读数。
  - HUD L1 600-burst（每 DPR 600 次 `timer`+`elixirValue` 每 rAF 一次；`kernelMode=own-rust`、`kernelLoaded=true`）：`kernelStep`（wrapper）**0**、own-kernel 控制器 600-burst 增量 **0**（`deltaDuring600Burst` 各调用 0、`totalCallsDuring600Burst=0`、`maxPerFrameCallsDelta=0`；前后快照 `mountTree=1/auditStep=1 → 1/1`）、`measureText` **0**；`burst600TierCountsDelta` 每 DPR **l1=1200 / l2=0 / l3=0 / patchSlots=2398 / pinnedComponents=0 / kernelSteps=0 / measureTextCalls=0**（`disclosure.tierCounts` 和为 `slotPatch=2400, componentLocal=0, domFallback=0, pinnedL3=0`）；K=100 批摊销 `slotJsMs` 中位 **0.029ms（DPR1）/ 0.033ms（DPR2）**、max 0.035/0.053ms（14 样本；非隔离页面 `performance.now()` 量化约 0.1ms）。DPR 回读：DPR1 `devicePixelRatio=1, renderScale=1`，backing 390×844；DPR2 `devicePixelRatio=2, renderScale=2`，backing 780×1688（1,318,080px < 220 万）。30 帧无 backdrop 滚动 `drawMs` mean 0.463333ms（DPR1）/ 0.446667ms（DPR2）、draws mean 2（参考值，不含 backdrop/gpuMs）。
  - 测试（代码实证）：M243 评审 R2 实跑 `node --test "test/mountir-kernel/*.test.mjs" --test-concurrency=1` → **59 tests / 59 pass / 0 fail / exit 0**；`test/mountir`+`test/m1-gate` → **87 pass / 0 fail exit 0**；`test/mountir/mountir-cli-report.test.mjs` → **5/5**；本任务在 `b7e5d67` 独立实跑 `test/mountir-kernel/*.test.mjs` → **59/59/0/0 exit 0**（duration_ms 2706.11）。

#### C. M244（Tower merge `efe9093`，PR #40 merge `8357b5f9`）· wx-ir-audit `--out` hardlink 守卫 bigint 文件标识修复【代码实证 + 评审实测】

- **根因**：Windows 64 位 NTFS 文件 ID（`dev`/`ino`）超过 `Number.MAX_SAFE_INTEGER`，`fs.statSync` 默认 number 版 `ino` 会舍入把不同文件映射到同一 `ino`（评审在本机实测真实 ino `12103424002441904`/`11540474049020593` 超安全整数；`13229323909306111n` 与 `13229323909306113n` 均舍入为 `13229323909306112`）；`isSameFileIdentity` 因而把无关 `--out` 目标误判为输入文件的 hardlink 别名，触发 `test/wx-ir-audit/m220-evidence-integrity.test.mjs:241` 偶发失败（M242 评审在 wt-242 单次失败、4/5 隔离重跑通过）。
- **修复（2 文件 +165/−5）**：`tools/wx-ir-audit/check-wx-sources.mjs` 导出 `isSameFileIdentity` 改为精确 **bigint** 比较：`typeof statA.ino !== 'bigint' || typeof statB.ino !== 'bigint'` 返回 `false`（number 统计永不参与匹配），`ino === 0n` 视为无标识，否则 `dev === dev && ino === ino`；三处身份 stat（`outAbs`、`inAbs`、`collectInputFileTargets` 返回的 `fileAbs`）全部改为 `fs.statSync(path, { bigint: true })`。路径/realpath 相等、扫描扩展名目录守卫、overwrite 守卫与既有断言零放宽；真实 hardlink 别名仍以 exit 2 拒绝且源文件不被修改。
- **回归测试（新增 1 文件 +156，3 个 `test()`）**：`test/wx-ir-audit/out-guard-file-identity.test.mjs` 用 mocked `fs.statSync` 构造 number 精度碰撞（不依赖偶然 ino 值）、覆盖 dev 不等、`0n`、number stats 不匹配、真实 hardlink 拒绝（支持平台上有条件断言）以及「无遗留非 bigint 身份读取」断言。评审独立验证红转绿：base 实现（仅补导出）exit 1 复现同一 false positive，修复后 3/3 通过。
- **验证**：M244 交卷、M245 复核 `node --test "test/wx-ir-audit/*.test.mjs" --test-concurrency=1` 连续 **5 次均 49/49/0/0 exit 0**（M245 耗时 14766/14747/15317/15125/15467 ms；`test/wx-ir-audit` 由 46 tests 增至 **49**，+3）；**本任务在 `b7e5d67` 独立复跑 49/49/0/0 exit 0**（duration_ms 13584.73）。M244 分支时点全量 `node --test`（尚未合入 M243，无外部 env 时点快照）实测 3507/3501/0/6 exit 0，历史保留。

#### D. M245 全量复核（只读 survey，无提交）【代码实证（M245 实跑 + M246 复查日志）】

- **基点与干净度**：wt-245 分支 `feat/m246-post-m243-m244-full-suite-integrati` 停 `tower-base-20261224 = b7e5d67e3c34c601ddc896f2f449625f054fa44c`（领先 0 提交）；`git status --short` 全程为空（根仓与 `audit/` 均干净；测试后 `GUARD_AFTER=0`）。
- **全量命令与结果**：在 `audit/` 下 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2 > /tmp/m246-full.log 2>&1`（日志重定向查真实退出码）：**EXIT=0**、**tests 3525 / pass 3523 / fail 0 / cancelled 0 / skipped 2 / todo 0**，`duration_ms 133747.2589`（约 133.7 秒；2026-12-25 17:57:11 → 17:59:25 +0800）。2 项 skipped 均为既有远端 SSH opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1`、`AUDIT_RUN_REMOTE_GL_TESTS=1`，日志 :644 / :1178）；日志无 `not ok` / `✖`。
- **增量剖析**：较 M241/M242 在 `7f37f13` 的 3504/3502/0/2 净增 **+21 tests / +21 pass**，fail 维持 0、skip 维持 2；来源精确对应 M243 `run-mountir-own-rust-bundle.test.mjs` 12 个 `test()` + `review-r4-regressions.test.mjs` 6 个 `test()`（`test/mountir-kernel` 41 → 59）与 M244 `out-guard-file-identity.test.mjs` 3 个 `test()`（`test/wx-ir-audit` 46 → 49）。
- **wx-ir-audit 稳定性**：`node --test test/wx-ir-audit/*.test.mjs --test-concurrency=1` 5 次独立运行全部 **EXIT=0、49 tests / 49 pass / 0 fail / 0 skipped**（耗时 14766 / 14747 / 15317 / 15125 / 15467 ms），M244 bigint 回归 3 项在每轮与全量中都通过。
- **本任务独立定向复核（`b7e5d67`，wt-246，--test-concurrency=1，真实退出码）**：`test/smoke.test.mjs` **6/6/0/0 exit 0**（duration_ms 124.93）；`test/mountir-kernel/*.test.mjs` **59/59/0/0 exit 0**（duration_ms 2706.11）；`test/wx-ir-audit/*.test.mjs` **49/49/0/0 exit 0**（duration_ms 13584.73）。

#### E. 证据分层、own-rust 参考窗边界与硬门未达标项

- 【代码实证】Tower 头 `b7e5d67` 与 `7f37f13..b7e5d67` 的 3 个 merge（`15c373a`/`efe9093`/`b7e5d67`）及 0 个非 merge；API 返回 PR #39–#41 全部 merged/base=main、PR #1–#41 共 41 个全合并、远端 `main` HEAD `1b2c6d1c`；M243 CLI/远程编排/保守映射/bundle 诚实性（`windowValid=false`、`unmeasuredSections` 5 项 null、M237 producer 5 个 `bundle-window-conflict` 拒绝、`cold-mount-frame-ms` fail@89.1）；M244 bigint 身份比较与 3 项回归；M245 全量 3525/3523/0/2 exit 0 与 wx-ir-audit 5×49/49 exit 0；本任务定向 6/6、59/59、49/49 exit 0。
- 【报告实测·非独占参考窗（未入库）】M243 浏览器 own-rust 证据来自 gitignored `audit/out/m243-r4-remote-own-rust/` 与 `audit/out/m243-remote-own-rust/`（wt-243），经 M243 评审 R1/R2 原始 fetch 核对：`kernelModeLive=own-rust`（两 DPR）、`mountTreeCalls=1`/`auditStepCalls=1`/`kernelBoxCount=241`、600-burst own-kernel delta 0/`measureText=0`/每 DPR l1=1200、`syncMs` 65–89.1ms、`coldMount.frameMs.max=89.1ms`。**边界**：`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`、`formalM1MilestoneGate=false`；远端只用了 `audit-with-browser-lock` 串行浏览器锁（flock `/tmp/audit-remote-browser.lock`），不是 `.team/chrome.lock` 正式干净窗，未走 M238 wrapper 干净窗协议/`outerMeta` 探针漂移门，也未产出 M237 `audit-m1-formal-gate-report/1`。`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 五段为诚实 `null`（无 Chrome DOM 盒 oracle、官方 golden、旧管线臂、M101 GL 四档、backdrop+gpuMs/帧间隔）。
- 【未证实待验】M243 own-rust 组件在 `windowValid=true` 正式干净窗下的冷挂载 ≤20ms、全场景盒/像素/GL/滚动门；M237–M239 组件在正式真实 bundle 上的端到端行为；PR #39–#41 的 CI checks、标签与评审评论；Tower 轨与公开仓 PR 轨逐 blob 等价；`docs/06` 对 M1 交互套件表述的后续同步（历史未改）。
- **里程碑边界（不改变结论）**：**M1 冷挂载 ≤20ms 仍未达标**（own-rust 参考窗 `syncMs` 65–89.1ms、保守 `coldMount.frameMs.max=89.1ms`；M35 原型旧参考值 DPR1 中位 23.7ms 亦未获正式窗确认）；HUD L1 600-burst 的 own-kernel delta 0 / `measureText=0` / 每 DPR l1=1200 / K=100 中位 0.029–0.033ms 只是参考窗证据（DPR2 max 0.053ms 略超 0.05ms），不等于 `windowValid=true` 无插桩正式门；**M1 其余维度（全场景盒 ≤0.5px 与像素门、GL 四档 ≤40/≤120/≤45/≤100、含 backdrop 滚动 `drawMs` ≤2.2/≤1.0ms、`irOriginal` DPR2 `irVsOld`）、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据均仍未整体通过/未验**。`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告；M0a 与 M0b-① 已完成，M0b-② attempt-5 `windowValid=true` 四块基线仍为唯一正式干净窗（§14.38 原样有效）。

#### F. M246 文档同步自检【代码实证】

- 本任务只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.8）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M246 注记、§2.1 测试速查与全量计数、新增 §2.13）、`audit/docs/11-EVIDENCE-LEDGER.md`（§5.1 M1-1/2a/2b/2c 行参考窗证据补充、追加 §14.40）三文件，纯 LF；`git diff --check` 干净；`node --test test/smoke.test.mjs --test-concurrency=1` → **6/6/0/0 exit 0**；`git status --short` 仅三文档。未改 `reports/`、`src/`、`tools/`、`test/`、阈值或 `package.json`。

---

### 14.41 M246–M250 证据链：M247 cold mount 67–89ms 拆解、M248 kernel/lk2 编码缓存与空 bundle 跳过、M249 own-rust 单遍挂载/池复用、M250 复测 DPR1 57.8 / DPR2 62.7ms 仍 >20ms（`b7e5d67` → `8129666`，2026-12-25 18:1x–19:2x +0800 实测）

> 本节沿 §14.35–§14.40 惯例单列追加：`b7e5d67` 及更早各套快照数字保留在 §14.20–§14.40 原处不改写，本节给出后继基点 **`8129666`** 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / `git diff --stat` / `ls` 计数、GitHub REST API 只读查询仅输出编号与 SHA、`node --test` TAP 汇总）、已入库测试源文件、M247/M250 mission 记录与 wt-250 的 gitignored 远程运行产物（`audit/out/m250-post-opt/`、`audit/out/m250-remote-run.log`）；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件阅读与本任务独立复跑的测试结果标【代码实证】；M247 纯 Node 冷/暖剖析标【代码实证（M247 实跑剖析）】；M250 远程浏览器数字标【报告实测·非独占参考窗】（产物未入库，本任务现场读取核对）；M243/M250 单提交独立收益拆分、PR #42–#44 的 CI checks/标签/评审评论、两轨逐 blob 等价标【未证实待验】。**M0a/M0b-① 已完成、M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38，无新增）；M1/M2/M3 仍未整体通过；M1 冷挂载 ≤20ms 仍未达标（M250 复测 57.8/62.7ms，较 M243 首轮 67.2/77.0 降 14.0%/18.6%，仍约 2.9–3.1× 门值）**。

#### A. Tower 合入批次与远端真实 PR #42–#44【代码实证 + API 实证】

- **Tower 头**：`git rev-parse tower-base-20261224` = **`81296660417b12125c986a332366b4fdfd053839`**（短 `8129666`，`Merge branch 'feat/m250-own-rust-mount-single-pass-delayed'`，2026-12-25 19:16:27 +0800）。`b7e5d67..8129666` 的 `--first-parent` 实测 **3 个 merge commit + 0 个非 merge 提交**：`948b793`（18:20:35，M246 docs sync，分支提交 `a86de30` 18:10:45 + `369309a` 18:17:16，3 文件净 +109/−4）、`eae9d69`（19:07:15，M248，分支提交 `a2397c8` 18:56:56，4 文件 +1059/−47）、`8129666`（19:16:27，M249，分支提交 `e0c6322` 18:59:28，4 文件 +1080/−183）。M247（只读 survey，wt-247，scope `audit/docs/**` 未改任何文件）与 M250（远程复测 survey，wt-250，scope `audit/out/**`，产物仅 gitignored `out/`）均无提交/merge/PR。分支名与提交标题沿用了任务单早期编号（M248 分支 `feat/m249-kernel-lk2-style-text-encoding-cach`、M249 分支 `feat/m250-own-rust-mount-single-pass-delayed` 且提交标题写 `(M250)`），本节按 mission 编号 **M248=PR #43/`a2397c8`/merge `eae9d69`**、**M249=PR #44/`e0c6322`/merge `8129666`** 表述。
- **真实 PR #42–#44【API 实证，`GET /repos/Fzcpp/audit/pulls/{n}` 与 `pulls?state=all&per_page=100`，2026-12-25 19:2x +0800 只读查询，仅输出编号/SHA/状态，不输出任何凭据】**：

| PR | 任务 | 标题 | head → base | 状态 | merge commit | merged_at（UTC；+0800） | 规模 |
|---|---|---|---|---|---|---|---|
| **#42** | M246 | `docs(audit): M246 sync M243-M245 own-rust evidence and seed` | `docs/m246-own-rust-evidence-sync`（`294b2ab4`）→ `main`（`1b2c6d1c`） | `merged=true` | `cd660651fcca6d31094bc9f4719c8ae66743afb0` | `2026-12-25T10:21:46Z`（18:21:46） | 1 commit / 3 files / +109 −4 |
| **#43** | M248 | `perf(kernel): M248 style-text encoding cache and empty bundle skip` | `perf/m248-kernel-encode-cache`（`3a807d30`）→ `main`（`cd660651`） | `merged=true` | `74b3d25242780b1040cc130bb22dd12e370170a8` | `2026-12-25T11:08:34Z`（19:08:34） | 1 commit / 4 files / +1059 −47 |
| **#44** | M249 | `perf(mountir): M249 own-rust mount single-pass and pool reuse` | `perf/m249-own-rust-mount-optimization`（`9eac2cf9`）→ `main`（`74b3d252`） | `merged=true` | `8b4f3c82d7605caff5ec2ece53f94323ffd32f51` | `2026-12-25T11:19:21Z`（19:19:21） | 1 commit / 4 files / +1080 −183 |

- **PR #1–#44 共 44 个全部 `state=closed`、`merged=true`、`base=main`**（open 0、未合并 0）；远端 `Fzcpp/audit` `main` HEAD = **`8b4f3c82d7605caff5ec2ece53f94323ffd32f51`**（PR #44 merge commit）。PR #43/#44 正文自记 `m248-rev-r1` / `m249-rev-r1` 评审结论 clean/merge；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】；Tower 合入轨与公开仓 PR 轨提交对象不同（GitHub PR 为 1 commit，Tower 为分支 commit 的 merge），逐 blob 逐文件等价未在本节重验【未证实待验】。
- **资产计数（`8129666` 工作树实测）**：`src/` **31 个目录 / 111 个 `.mjs`**；`tools/` **33 个目录**；`reports/` **23 个目录**（未变，无新入库报告）；`test/` **73 个测试子目录** + `smoke.test.mjs`（M248 在既有 `test/kernel/`、`test/lk2/` 各加 1 文件，M249 在既有 `test/mountir-kernel/` 加 1 文件）；`prototypes/` 4 个目录；`docs/` 14 篇。`crates/*/dist/*.wasm` 未修改（layout kernel 677,514 B sha256 `f43bf2e2…7c6`；font shaper 120,527 B `ca83ccb0…669e`）。

#### B. M247 cold mount 67–89ms 拆解（只读 survey，无提交）【代码实证（M247 实跑剖析）+ 报告实测（M243 参考窗）】

- **基线数字**（M243 R4/首轮，产自 wt-243 gitignored `audit/out/m243-r4-remote-own-rust/`、`audit/out/m243-remote-own-rust/`，本任务现场读取复核）：首轮 `coldSyncMs` DPR1 **67.2** / DPR2 **77.0** ms（`syncTotalMs` 65.7/75.0，`mountInstancesMs` 63.8/72.8）；R4 `coldSyncMs` DPR1 **89.1** / DPR2 **67.6** ms（`syncTotalMs` 80.1/66.1，`mountInstancesMs` 78.2/64.1；bundle 保守 `frameMs.max=89.1`）。
- **拆解结论**：
  1. **97% 耗时在 `ownController.mount()`**：`mountInstancesMs` 63.8–78.2ms、`syncTotalMs` 65.7–80.1ms；`normalize`/`prep`/`gpuParam`/`firstFrame` 合计仅 1.9–2.2ms；对照 ≤20ms 门超 3.3–4.5×。
  2. 同环境同矩阵 M35 旧原型 `syncTotalMs` **23.7/19.8ms**（样本 17.4–24.1 / 16–19.8），own-rust 路径新增 **43–60ms**。
  3. 本地纯 Node 冷/暖剖析（同 29 组件 / 241 节点 / 333 VecInstance，DejaVuSans + FontShaper + 自有内核）：**冷 53.6–55.4ms vs 暖 15.2–18.7ms，冷启动开销 37.6ms（69%）**；wasm 首调 `audit_step` 10.7ms vs 暖 1.1ms，JS 冷 JIT 约 28ms。
  4. 冷态构成：session 编码/登记链 **26.0ms（48%：`buildModel` 6.0 + `runCanonical` 19.1，其中 `audit_step` 10.7 / `writeStyleBuffer` 4.4 / `buildFullRecords` 2.8）**、`drawPlan.mount` **10.6ms（19%）**、pool sync **4.9ms（9%，含 16384×52 Float32Array=3.25MiB 分配）**、`toLayoutModel` 4.7ms（9%）、`expand#1` 1.4ms、mirror 0.5ms、`mount()` 外 3.5ms；FontShaper textBundle 仅 2.0ms（3.8%），非瓶颈。
  5. 浏览器每次复跑均 `newContext`/`newPage`（`run-mountir.mjs:1503-1515`），全部是冷启动样本；浏览器逐段实测与同页暖底值【未证实待验】，首要后续是浏览器细粒度插桩。
- **后续任务建议（M247 提出）**：浏览器插桩+冷/暖拆分；kernel/session style+text 编码缓存与空 bundle 跳过 → 落地为 **M248**；own-rust 单遍挂载/去重复展开克隆/延迟首包/池分配 → 落地为 **M249**；优化后参考窗复测 + docs 同步 → **M250/M251**。
- **未决问题（M247 登记，待用户拍板）**：boot 期 wasm 预热（类似现有 GPU boot 初始化 21–31ms 单列）是否被 M1 冷挂载门接受；若 Chromium 冷启动开销 ~35–50ms，则 ≤20ms 可能需架构级削减。

#### C. M248（Tower merge `eae9d69`，PR #43 merge `74b3d252`，分支提交 `a2397c8`）· kernel/lk2 编码缓存与空 bundle 跳过【代码实证 + 本任务实跑测试】

- **文件（4 个，+1059/−47）**：`kernel/session.mjs`（现 2240 行）、`src/lk2/frame.mjs`（现 1640 行）、新增 `test/kernel/style-text-encode-cache.test.mjs`（450 行，2 个 `test()`）、新增 `test/lk2/style-text-encode-cache.test.mjs`（319 行，4 个 `test()`）。
- **实现（代码实证）**：`AuditKernelSession` 新增会话级缓存 `_styleKeysById`/`_styleRecordsById`/`_fontMetricsIdCache`/`_encodedTextById`/`_tagBytesCache` 与 `_cacheStats`（5 项计数）；`_registerStyle` 改用 `styleContentKeyNormalized`；无 bundle 输入时 `normalizeBundleForNode` 返回 `null`，`_internEmptyTextBundle` 复用 `EMPTY_TEXT_BUNDLE_KEY` 与 8 字节 `EMPTY_TEXT_BUNDLE_BYTES`；`_encodedTextBundleBytes` 对已登记 textRef 复用编码字节并对空 bundle 直接返回常量；缓存上限 `MAX_TAG_BYTES_CACHE=512`、`MAX_FONT_METRICS_ID_CACHE=1024`；`_internWatermarks` 回滚同步清理 `_styleKeysById`/`_styleRecordsById`。`src/lk2/frame.mjs` 新增 `styleContentKeyNormalized`、`styleFontMetricsCacheKey`、`encodeNormalizedStyleRecord`、`encodeNormalizedTextBundle`，与规范编码器字节一致。wire 格式、M110 外部 key 隔离、M126 槽校验语义不变。
- **回归与诊断（本任务在 `8129666` 实跑）**：`node --test test/kernel/style-text-encode-cache.test.mjs test/lk2/style-text-encode-cache.test.mjs --test-concurrency=1` → **6 / 6 / 0 / 0 exit 0**（kernel 2 + lk2 4）。冻结 241 节点场景断言：空 bundle 节点 ≥200 全部跳过、`styleRecordEncodes=styles.length`、`fontMetricsIdComputes=共享 font 签名 key 数`、`textBundleEncodes=非空唯一文本数`、`tagEncodes=唯一 tag 数`、`emptyBundleSkips=空节点数`；跨 session byte-identical、盒 SoA 0px 差；同 session 缓存重挂载 0 次新编码，诊断 **`frozen 241-node cached remount median=4.58ms`**（样本 5.65/4.40/4.58，回归预算 <40ms）。
- **定向测试**：`node --test "test/kernel/*.test.mjs" "test/lk2/*.test.mjs" --test-concurrency=1` → **107 / 107 / 0 / 0 exit 0**（本任务实跑，`test/kernel` 10 文件 + `test/lk2` 5 文件；PR #43 正文记其执行 exit 0）。

#### D. M249（Tower merge `8129666`，PR #44 merge `8b4f3c82`，分支提交 `e0c6322`）· own-rust 单遍挂载、延迟池打包与池复用缩容【代码实证 + 本任务实跑测试】

- **文件（4 个，+1080/−183）**：`prototypes/mountir/draw-plan.mjs`（现 1563 行）、`prototypes/mountir/own-kernel-session.mjs`（现 1260 行）、`prototypes/mountir/own-kernel-bridge.mjs`（现 1372 行）、新增 `test/mountir-kernel/m250-cold-mount-optimization.test.mjs`（572 行，7 个 `test()`）。
- **实现（代码实证）**：own-rust 全量挂载向 `MountDrawPlan.mount` 传 `deferPoolPacking: true` 跳过模板首遍槽打包（旧路径 kernel repack 前先做 333 次 `_addPoolSlot`，新路径 0 次）；kernel repack 缓冲按活槽数缩容（`max(slotCount,16)*V_FLOATS`，333 槽时 `pool.slotF32.byteLength = slotCount * V_STRIDE`，不再每次挂载零填充 16384×52 Float32Array=3.25MiB），稳态复用两块同尺寸缓冲并保留 delta 脏区间；单遍组件展开/描述符（own-rust 挂载期间 `bridge.componentExpander` 与 `bridge.getTreeModel` 调用 0 次），`getTreeModelRef(key)` 返回存储模型权威引用而 `getTreeModel(key)` 仍返回隔离 clone；`componentRects` 为惰性 getter 并缓存 241 条 rect Map；`normalizeKernelStyle` 快路径与旧参考逐值一致。
- **回归（7 项，本任务在 `8129666` 实跑 `test/mountir-kernel/*.test.mjs` → 66 / 66 / 0 / 0 exit 0，M243 时 59 + M249 7）**：① 单遍挂载 + 缩容池（pre-M250 实现会因首遍打包与 16384 槽分配转红；断言 `deferPoolPacking=true`、`addSlotCalls=0`、`expanderCalls=0`、`getTreeModelCalls=0`、`mountTreeCalls=1`、`auditStepFullCalls=1`、`updateDeltaCalls=0`、`pool.slotCount=333`、`pool.slotF32.length < 16384*V_FLOATS`、`componentRects` 惰性缓存）；② 与旧首遍打包在 mount + style/L1/L2/add/remove 后逐字节一致（legacy 对照 `addSlotCalls=333`）；③ kernel repack 稳态复用两块同尺寸缓冲并保持 delta 脏区间（addComponents 后池增长）；④ 单遍展开描述符与 `bridge.componentExpander` 路径一致（含 `layoutOverrides`）；⑤ `modelToMountDescriptor` 顺序与参考 `siblingIndexInModel` 一致；⑥ 暖挂载无回退：诊断 **deferred median 5.234ms / best 4.747**（样本 [6.05,5.23,5.51,6.96,4.83,4.77,4.75]）vs **legacy median 7.297ms / best 5.667**（[10.72,6.02,7.3,11.54,5.67,5.72,10.44]），断言 `deferredBest <= legacyBest*1.05`；⑦ `normalizeKernelStyle` 快路径与旧参考在字符串/数字/rem/简写/kebab/边界键上一致。PR #44 正文记其执行 exit 0。

#### E. M250（只读 survey，wt-250；产物 gitignored `audit/out/m250-post-opt/`，未入库）· 远程参考窗复测与对比【报告实测·非独占参考窗】

- **命令与隔离**：`node tools/mountir/run-mountir.mjs --remote --host audit-tencent --kernel-mode own-rust --out-dir out/m250-post-opt`（wt-250 HEAD `8129666`，`REMOTE_RUN_EXIT=0`）。`mountir-remote-run.json`：`schema=audit-m243-mountir-remote-run/1`、`generatedAt=2026-12-25T11:18:52.308Z`（bundle `11:20:23.277Z`）、`sshHost=audit-tencent`、`kernelMode=own-rust`；`audit-with-browser-lock`（flock `/tmp/audit-remote-browser.lock`）19:20:22–19:22:33 +0800 获取并释放；`remoteExitCode=0`、`error=null`；staged 99 文件 4,720,640 B；取回 `MOUNTIR-MEASUREMENT-BUNDLE.md`、`MOUNTIR-PROTOTYPE-REPORT.md`、`mountir-measurement-bundle.json`、`mountir-results.json`、`screenshots/`（tar 532,480 B，gzip 328,255 B）；远端 `/tmp/m243-mountir-Gc6vO4` `remoteCleanup.removed=true`、`verifiedAbsent=true`、`leftoverProcessesForTempDir=0`；`localChromeLockTouched=false`、`localSlotTouched=false`；`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`。日志 `audit/out/m250-remote-run.log`（260 B）。
- **环境与装载**：`audit-tencent`（Ubuntu 24.04，Linux 6.8.0-138-generic，host VM-0-15-ubuntu，Node v22.14.0，Playwright 1.55.0，pngjs 7.0.0），Chromium `140.0.7339.16` headless，GPU `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`；视口 390×844，DPR1/DPR2。`kernelModeLive=own-rust`（两 DPR），`ownRustBoot` 内核 wasm 677,514 B sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`、FontShaper 120,527 B `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`、OS 只读 DejaVuSans 759,720 B `ae7b7855e115a5966d8b1b3f80f254ccc117ec86f9965e202ee2940453837280`、`textProviderKind=font-shaper-rs`；冷挂载 own-kernel：两 DPR 均 `kernelBoxCount=241`、`kernelStatus=0`、`mountTreeCalls=1`、`auditStepCalls=1`、`auditStepFullCalls=1`，`wasmInstantiateCallsDuringMountIR=0`、`measureTextCallsDuringMountIR=0`，`runtimeMetricsAfterMount.tierCounts l1=88 / patchSlots=123`。
- **冷挂载对比（ms；`coldSyncMs`/bundle `syncMs` 为 M1 冷挂载权威口径）**：

| 指标 | M243 首轮 | M243 R4 | **M250 复测** | M250 vs 首轮 / R4 |
|---|---|---|---|---|
| DPR1 `coldSyncMs` | 67.2 | 89.1 | **57.8** | **−14.0% / −35.1%** |
| DPR2 `coldSyncMs` | 77.0 | 67.6 | **62.7** | **−18.6% / −7.2%** |
| 4 次复跑 `syncMs` 样本 DPR1 | — | [65.2, 66.9, 76, 80.1] | **[53.2, 56.2, 57.7, 60.4]**（min/median/max 53.2/57.7/60.4） | — |
| 4 次复跑 `syncMs` 样本 DPR2 | — | [65, 66.1, 67.4, 74.2] | **[57, 60.6, 62.6, 63.8]**（min/median/max 57/62.6/63.8） | — |
| `mountTiming.syncTotalMs` | 65.7 / 75.0 | 80.1 / 66.1 | **56.2 / 60.6** | — |
| `mountInstancesMs` | 63.8 / 72.8 | 78.2 / 64.1 | **54.4 / 58.0** | — |
| `coldMount.frameMs.max`（bundle 保守） | 0.5（R1 非保守，R4 已修） | 89.1 | **62.7**（`rawRenderOnlyMax=1.9`） | — |

- **M250 明细**：DPR1 `normalizeMs=0.6`、`runtimeAndTemplatePrepMs=0.5`、`gpuParamUploadMs=0.4`、`firstFrameSubmitMs=0.3`、`sharedGpuPipelineInitMsOnceAtPageBoot=30.6`；DPR2 对应 0.9 / 0.8 / 0.4 / 0.5 / 21.5；`rowT` 644.1 / 1443.1；`wallToSettled` 811.5 / 2687.1（`dprEvidence[*].coldMount`）；bundle `coldMount.frameMs.max=62.7`、`rawRenderOnlyMax=1.9`、`samples=[0.3,0.2,0.2,1.9,0.1,0.5,0.2,0.3,0.3,0.1,57.8,62.7]`（10 个 raw rAF 样本 + 两 DPR `syncMs`）、`perDpr[*].frameMs.conservativeMax=57.8/62.7`、`coldMount.syncMs=62.7`。**结论：M1 冷挂载 ≤20ms 仍未达标**（DPR1 57.8 = 2.89×、DPR2 62.7 = 3.14× 门值；保守 bundle 62.7 = 3.14×），且为非独占参考窗。
- **600-burst HUD L1（每 DPR 600 次 `timer`+`elixirValue` 每 rAF 一次）**：`kernelStep` wrapper **0**（合成 44B wasm `kernelStepTeeth` ok=true、delta=1）、own-kernel 控制器 600-burst 增量 **0**（`totalCallsDuring600Burst=0`、`maxPerFrameCallsDelta=0`、前后快照 1/0/1 → 1/0/1）、`measureText` **0**；`burst600TierCountsDelta` 每 DPR **l1=1200 / l2=0 / l3=0 / patchSlots=2398 / pinnedComponents=0**（`disclosure.tierCounts` 两 DPR 合计 `slotPatch=2400 / componentLocal=0 / domFallback=0 / pinnedL3=0`；每 DPR 1200 对应 600 次更新 × timer/elixirValue 两槽，任务简报「l1=600/DPR」是每次更新的槽更新口径）；`slotJsMs` K=100 中位 **0.029（DPR1）/ 0.032（DPR2）** ms、max 0.046 / 0.037（14 样本；bundle 汇总 median 0.03 / max 0.046）；K=1000 校准均值 0.02708 / 0.02748 ms/槽；600-burst 引擎 `frameMs` mean/max 0.0905/0.8（DPR1）、0.094333/6.3（DPR2），每帧 draw calls mean 1。DPR 回读：DPR1 dpr=1 scale=1 backing 390×844；DPR2 dpr=2 scale=2 backing 780×1688。
- **功能与 bundle 诚实性**：`prototypeFunctionalAllPass=true`（两 DPR 盒核对 333 盒 maxAbsDiff `0.0000152587890625`px、+1px 负对照被 `compareLogicalBoxes` 拒绝、pageErrors 0、glError 0）；bundle `schemaVersion=audit-m1-measurement-bundle/1`、`kind=audit-m1-measurement-bundle`、`producedBy='tools/mountir/run-mountir.mjs (M243, browser reference-window measurement bundle)'`、`kernelMode=own-rust`、`generatedAt=2026-12-25T11:20:23.277Z`；`windowValid`/`exclusiveWindow`/`chromeLockHeld`/`formalWindow`/`formalM1MilestoneGate` 全 `false`；仅 `coldMount`/`hudL1` 实测，`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 全 `null` 并列入 `unmeasuredSections`；`evidenceLayers` measured 9 / estimatedOrInference 2 / unverified 4；`disclosure.golden=null`、`glCounting=null`；`MOUNTIR-PROTOTYPE-REPORT.md` 标题仍为「M243 · …」（renderer 字符串未改名，数据归属 M250）。**`reports/` 下无任何 `audit-m1-formal-gate-report/1` 产物，M250 未新增入库报告。**

#### F. 待用户拍板项（本批只登记，不改口径）

1. **boot 期 wasm 预热是否计入 M1 cold mount 门**：`mountIR` 页在 boot 一次性初始化 GPU 管线（M250 DPR1/DPR2 `sharedGpuPipelineInitMsOnceAtPageBoot` 30.6 / 21.5ms，独立单列），自有内核与字体 wasm 也在 boot 实例化（`wasmInstantiateCallsDuringMountIR=0`）。M247 纯 Node 剖析显示冷启动开销 37.6ms（69%，含 wasm 首调 `audit_step` 10.7ms 与 JS 冷 JIT 约 28ms）；若 Chromium 冷启动开销约 35–50ms，≤20ms 可能需架构级削减。需拍板：是否允许把 boot 期 wasm 实例化/预热（或首调/JIT 预热）单列、不计入 cold mount ≤20ms 门；若允许，如何防止用预热掩盖真实冷挂载成本。拍板前继续按现行严格口径判未达标。
2. **跨环境 golden 与测量口径**：M250 复测在腾讯云 Linux（Chromium 140 SwiftShader、DejaVuSans）非独占参考窗完成，与 Windows 本机 Chrome/字体环境不同；像素 golden 与 Chrome DOM 盒对拍尚未接入该 runner。需拍板：golden 是否统一以固定远端参考环境为唯一口径，或要求 Windows 本机与远端各出 golden；非独占远端参考窗能否继续作为优化迭代口径（正式门仍须本机 `.team/chrome.lock` 干净窗 `windowValid=true`）。
3. **是否立项浏览器细粒度仪表**：M247 段级拆解（session 编码链 26.0ms、drawPlan.mount 10.6ms、pool sync 4.9ms 等）来自纯 Node 剖析，浏览器内逐段拆分与同页暖底值仍为【未证实待验】。需拍板：是否优先安排浏览器细粒度插桩/冷-暖对照（在 own-rust 页面记录各段耗时），再据此决定下一轮优化方向或架构级削减。

#### G. 证据分层、参考窗边界与硬门未达标项

- 【代码实证】Tower 头 `8129666` 与 `b7e5d67..8129666` 的 3 个 merge（`948b793`/`eae9d69`/`8129666`）、3 个分支提交（`a86de30`+`369309a`、`a2397c8`、`e0c6322`）；API 返回 PR #42–#44 全部 merged/base=main、PR #1–#44 共 44 个全合并、远端 `main` HEAD `8b4f3c82`；M248 会话级缓存/空 bundle 跳过/规范化快路径与 6 项回归；M249 `deferPoolPacking`/缩容与双缓冲复用/单遍展开/惰性 `componentRects` 与 7 项回归；本任务全量 `node --test --test-concurrency=2`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）**tests 3538 / pass 3536 / fail 0 / cancelled 0 / skipped 2 / todo 0 / exit 0**（`duration_ms` 147912.56；2 skip 为 `AUDIT_RUN_REMOTE_DOM_P0=1` / `AUDIT_RUN_REMOTE_GL_TESTS=1`），较 M246 的 `b7e5d67` 3525/3523/0/2 净增 **+13 tests / +13 pass**（M248 6 + M249 7）；定向 `test/kernel`+`test/lk2` **107/107/0/0**、`test/mountir-kernel` **66/66/0/0**、`test/smoke.test.mjs` **6/6/0/0** exit 0；M248 诊断 `frozen 241-node cached remount median=4.58ms`（5.65/4.40/4.58）；M249 诊断暖挂载 deferred median 5.234ms / best 4.747 vs legacy median 7.297ms / best 5.667。
- 【代码实证（M247 实跑剖析）】M243 own-rust cold mount 97% 在 `ownController.mount()`（`mountInstancesMs` 63.8–78.2ms）；同矩阵 M35 旧原型 `syncTotalMs` 23.7/19.8ms；纯 Node 冷 53.6–55.4ms vs 暖 15.2–18.7ms（冷启动开销 37.6ms/69%；wasm 首调 10.7ms vs 1.1ms；JS 冷 JIT 约 28ms）；冷态构成 session 编码/登记链 26.0ms（48%）、drawPlan.mount 10.6ms（19%）、pool sync 4.9ms（9%，含 3.25MiB 分配）、toLayoutModel 4.7ms（9%）、expand#1 1.4ms、mirror 0.5ms；FontShaper textBundle 2.0ms（3.8%）。
- 【报告实测·非独占参考窗（未入库）】M250 浏览器 own-rust 证据来自 wt-250 gitignored `audit/out/m250-post-opt/`（本任务现场读取核对）：`kernelModeLive=own-rust`（两 DPR）、`mountTreeCalls=1`/`auditStepCalls=1`/`kernelBoxCount=241`、`wasmInstantiateCallsDuringMountIR=0`/`measureTextCallsDuringMountIR=0`；`coldSyncMs` DPR1 57.8 / DPR2 62.7ms（4 次复跑 53.2–60.4 / 57–63.8ms）、`mountInstancesMs` 54.4/58.0、bundle 保守 `coldMount.frameMs.max=62.7`（raw 1.9）、`coldMount.syncMs=62.7`；600-burst `kernelStep=0`/own-kernel delta 0/`measureText=0`/每 DPR `l1=1200`、`slotJsMs` K=100 中位 0.029/0.032ms（max 0.046/0.037）；`prototypeFunctionalAllPass=true`；`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`、`formalM1MilestoneGate=false`；`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 五段为诚实 `null`。**边界**：只用了远端 `audit-with-browser-lock` 串行浏览器锁（flock `/tmp/audit-remote-browser.lock`），不是 `.team/chrome.lock` 正式干净窗，未走 M238 wrapper 干净窗协议/`outerMeta` 探针漂移门，也未产出 M237 `audit-m1-formal-gate-report/1`。
- 【未证实待验】M248/M249 各自对浏览器 cold mount 的独立贡献（M250 仅测两优化合并后的综合结果，未做逐提交 A/B）；M247 段级占比在浏览器内逐段实测与同页暖底值；M250 own-rust 组件在 `windowValid=true` 正式干净窗下的冷挂载 ≤20ms、全场景盒/像素/GL/滚动门；PR #42–#44 的 CI checks、标签与评审评论；Tower 轨与公开仓 PR 轨逐 blob 等价；boot 期 wasm 预热是否计入 M1 cold mount 门（待用户拍板）、跨环境 golden 口径（待用户拍板）、浏览器细粒度仪表是否立项（待用户拍板）。
- **里程碑边界（不改变结论）**：**M1 冷挂载 ≤20ms 仍未达标**（M250 参考窗 `syncMs` DPR1 57.8 / DPR2 62.7ms、保守 `coldMount.frameMs.max=62.7ms`，较 M243 首轮 67.2/77.0 降 14.0%/18.6%、较 R4 89.1/67.6 降 35.1%/7.2%，仍约 2.9–3.1× 门值）；HUD L1 600-burst 的 `kernelStep=0`/own-kernel delta 0/`measureText=0`/每 DPR `l1=1200`/K=100 中位 0.029–0.032ms 只是参考窗证据，不等于 `windowValid=true` 无插桩正式门；**M1 其余维度（全场景盒 ≤0.5px 与像素门、GL 四档 ≤40/≤120/≤45/≤100、含 backdrop 滚动 `drawMs` ≤2.2/≤1.0ms、`irOriginal` DPR2 `irVsOld`）、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据均仍未整体通过/未验**。`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告；M0a 与 M0b-① 已完成，M0b-② attempt-5 `windowValid=true` 四块基线仍为唯一正式干净窗（§14.38 原样有效）。

#### H. M251 文档同步自检【代码实证】

- 本任务只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.9）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M251 注记、§2.1 测试速查与全量计数、§2.13 测试数字补注、新增 §2.14）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.41）三文件，纯 LF；`git diff --check` 干净；`node --test test/smoke.test.mjs --test-concurrency=1` → **6/6/0/0 exit 0**；`git status --short` 仅三文档。未改 `reports/`、`src/`、`tools/`、`test/`、阈值或 `package.json`。

### 14.42 M253 M1 cold mount 引擎级 boot 预热与正式环境固定用户拍板落档（`cbd157a` 起，2026-12-25）

> 本节沿 §14.35–§14.41 惯例单列追加：`cbd157a` 及更早各套快照数字保留在 §14.20–§14.41 原处不改写，本节记录用户 2026-12-25 对 §14.41 F「待用户拍板项」第 1、2 项的正式裁决及其影响。**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：用户拍板内容标【用户拍板 2026-12-25】；git 头、文件落档位置、文档/测试自检结果标【代码实证】；M250/M90 等历史读数沿用【报告实测·非独占参考窗】或原报告限定，仅作参考证据。**M0a/M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38，无新增）；M1/M2/M3 仍未整体通过；M1 cold mount >20ms 现状不变**。

#### A. 用户拍板（2026-12-25，正式决策）

- **拍板原文**：用户 2026-12-25 明确确认**按推荐执行**：①「**M1 cold mount 允许引擎级 boot 预热并披露，禁止组件级预热，计时从 mountIR 开始、门用保守 max**」；②「**M1 正式 golden/浏览器环境统一为本机 Windows Chrome 159 + AMD D3D11，远程 Linux Chromium 140 仅参考**」。
- **裁决对象**：§14.41 F 与 `09` §7.9 登记的待拍板项 **第 1 项**（boot 期 wasm 预热是否计入 M1 cold mount 门）与 **第 2 项**（跨环境 golden 与测量口径）由本拍板正式裁决；**第 3 项**（是否立项浏览器细粒度仪表）不在本次拍板范围内，仍按 §14.41 F 登记待定。
- **单一事实源**：正式决策口径写在 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) **§2.4**（「2026-12-25 用户拍板：M1 cold mount boot 预热与正式环境固定」），并对齐 §2.3 M1 行、§4.1 环境记录、§4.3 后注、§8 M1 行；`09` 新增 §7.10 并补 §1.4 M1-c 行；本节为证据/决策账本条目。

#### B. 正式口径摘要（以 `06` §2.4 为准）【用户拍板 2026-12-25 + 代码实证（落档核对）】

1. **M1 cold mount 允许引擎级 boot 预热，必须单列披露**：
   - 允许范围仅限与**被测模板/组件无关**的引擎级一次性初始化：wasm compile/instantiate（自有布局内核 `audit_layout_kernel.wasm`、`audit_font_shaper.wasm`）、FontShaper/系统字体打开与解析、WebGL context 创建与 shader 编译/链接、引擎模块加载。
   - 耗时单独记为 **`bootPrewarmMs`**，按项目分项清单（至少拆分 wasm compile/instantiate、FontShaper/字体打开、WebGL context/shader 编译、模块加载等）写入报告与 M1 manifest；**不计入 cold mount ≤20ms 门**，但必须与冷挂载读数并列披露，不得省略或混入其它桶。
   - 报告/manifest 须含 `bootPrewarmMs` 分项清单与各项耗时、引擎级预热调用点，以及「`wasmInstantiateCallsDuringMountIR=0` / 模板级预热点为 0」的负向核验；任何被测模板/组件工作发生在 `mountIR` 之前的测量判 **invalid**。
2. **禁止任何被测模板/组件级预热**：`mountTree`、`audit_step`、style/text 编码、`drawPlan` 构建、组件池/实例池/缓冲预分配、glyph atlas 生成，以及被测模板的任何布局/绘制/字形/纹理预热等，均不得前置到 boot 或 `mountIR` 计时开始之前；不得以「预热」为名把冷挂载工作量搬到计时外。
3. **计时与门**：cold mount 计时**从 `mountIR` 调用开始**；冷挂载峰值门**继续保守 `max(frameMs, syncMs)` ≤20ms**（不改为仅 `frameMs`、不放宽到只看 rAF 帧）；同时按 `06` §2.3 继续强制披露 `row.t` 与 `wallToSettled`。
4. **M1 正式 golden/浏览器环境固定**：
   - 正式门与 official golden 固定**本机 Windows Chrome 159（基准完整版本 `159.0.8154.113`）+ AMD D3D11 硬件后端**（`ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`），同时满足 `06` §4 的 `chrome.lock` 干净窗与 `windowValid=true` 协议。
   - Chrome 完整版本号与机器指纹（OS/平台、GPU vendor/renderer、字体环境等）写入 M1 报告与 manifest（`env` 字段）；**M1 期间不升级** Chrome/GPU 驱动/字体环境。
   - 远程 Linux Chromium 140（SwiftShader，`audit-tencent`，如 M243/M250 参考窗）**仅用于开发/回归参考**，**不用于正式门或 official golden**；其 `windowValid=false` 读数不得写成 M1 正式门结论。
   - **golden 必须与正式门同环境、同 Chrome 版本采集**（本机 Windows Chrome 159 + AMD D3D11），仍只能由原版官方 Chrome 在同一游戏源码上生成。
   - 改环境（升级 Chrome、换机器/GPU/驱动/OS/字体环境等）须**重新采集 golden 并单独记录**（变更内容、新环境指纹、重采前后 golden 差异与原因），不得沿用旧环境 golden 顶替或静默换环境。

#### C. 影响与未变结论【代码实证 + 报告限定沿用】

- **不放宽任何数值硬门**：`06` §2.3 / §8 的 ≤20ms、盒 ≤0.5px、`inkMassMax=0.15`、`paint≤0.005`/`blob≤16`/`ink≤0.5`、GL 四档 ≤40/≤120/≤45/≤100、滚动 `drawMs` ≤2.2/≤1.0ms、`irVsOld` `delta>4=0`/`maxDelta≤2`、`windowValid` 全条件均原样保留；拍板只明确「boot 引擎级预热的归属与披露方式」与「正式环境固定」。
- **M1 整体未通过、cold mount >20ms 现状不变**：M250 结果仍为腾讯云 Linux 非独占参考窗（`windowValid=false`、`exclusiveWindow=false`、`chromeLockHeld=false`、`formalWindow=false`），DPR1 `coldSyncMs` **57.8ms** / DPR2 **62.7ms**、保守 `coldMount.frameMs.max=62.7ms`（约 2.9–3.14× 门值，§14.41 E）；按新拍板它仍只是**远程参考证据**，不是正式门结论。要通过 M1 冷挂载门，仍须在**本机 Windows Chrome 159 + AMD D3D11** 的 `windowValid=true` 干净窗跑出正式报告（单列 `bootPrewarmMs`、守组件级预热禁令、用保守 `max(frameMs, syncMs)`）。
- M90 的腾讯云 Linux Chromium 140 SwiftShader 白名单 4 场景像素参考（24/24，`environmentLabel` 已明写「非 M1 全链路组装正式达标窗」）按新拍板同样仅作**参考证据**，不用于 official golden 或正式 M1 像素门。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 其余门（全场景盒 ≤0.5px 与像素门、GL 四档、含 backdrop 滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`）、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告。§5.1 M1-1 行已按 `06` §2.4 同步门定义并补 M250 读数与拍板注记。

#### D. 文档同步自检【代码实证】

- 本任务只改 `audit/docs/06-QUALITY-GATES-AND-MILESTONES.md`（新增 §2.4 并对齐 §2.3 M1 行、§4.1 第 4 条、§4.3 后注、§8 M1 行）、`audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（§1.4 M1-c 行补第 ⑥ 项、追加 §7.10）与 `audit/docs/11-EVIDENCE-LEDGER.md`（§5.1 M1-1 行同步门定义/M250/拍板注记、追加 §14.42）三文件，纯 LF；`git diff --check` 干净；`node --test test/smoke.test.mjs --test-concurrency=1` → **6/6/0/0 exit 0**；`git status --short` 仅三文档。未改 `reports/`、`src/`、`tools/`、`test/`、阈值或 `package.json`。

---

### 14.43 M252–M256 代码证据链：boot 预热边界实现、dom-p0 135/146、M1 视觉适配器与 M2 opt-in harness（Tower `0a7ae37`/`9c3e50f`/`9e46a62`/`4352163`，PR #47–#50，2026-12-25 实测）

> 本节沿 §14.35–§14.42 惯例单列追加：`4352163` 及更早各套快照数字保留在 §14.20–§14.42 原处不改写，本节给出后继批次 M252–M259 与 PR #45–#50 的真实证据。所有数字来自本任务落笔时真实命令输出（`git rev-parse` / `git log --first-parent` / `git diff --stat`、`ls` 计数、GitHub REST API 只读查询仅输出编号与 SHA、`node --test` TAP 汇总）、已入库源码/测试文件与 wt-257/wt-258 gitignored 远程/本机运行产物（`audit/out/m257-boot-prewarm/`、`audit/out/m258-local-own-rust/`）及 M259/M260–M262 Tower mission 记录；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件直读与本任务独立复跑的测试结果标【代码实证】；M257/M258 浏览器数字标【报告实测·参考窗】（产物未入库，本任务现场逐字段直读核对）；M259 纯 Node 分段中的减法估计标【估算/推断】；两轨逐 blob 等价、各 PR 的 CI checks/标签/评审评论、浏览器逐段占比标【未证实待验】。**M0a/M0b-① 已完成、M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38，无新增）；M1/M2/M3 仍未整体通过；M1 冷挂载 ≤20ms 仍未达标。**

#### A. 核对基点、合入批次与 PR #45–#50【代码实证 + API 实证】

- **Tower 头**：`tower-base-20261224 = 43521636fba46e5317d360e887079933ee593182`（短 `4352163`，M254 merge，2026-12-25 21:02:21 +0800）。`cbd157a..4352163` 的 `--first-parent` 为 **5 个 merge commit + 0 个非 merge 提交**：`b0a017c`（20:00:57，M253，分支 `891896d`）、`9e46a62`（20:35:09，M256，分支 `410c24f`）、`9c3e50f`（20:41:54，M255，分支 `d908beb`+`440c476`）、`0a7ae37`（20:51:19，M252，分支 `0b08e63`+`0d48f8d`）、`4352163`（21:02:21，M254，分支 `b8e7c4c`+`8a5e442`+`b3169c7`）。M257（wt-257）/M258（wt-258）/M259（wt-259）为只读 survey（scope `audit/out/**`、status merged），无树改动、无独立 merge/PR，HEAD 均停在 `0a7ae37`（M252 merge 时点）；M260（去双克隆）/M261（style 快速编码）/M262（glyph 子集，依赖 M260）为在途 build missions，未合入本基点。
- **远端两轨【API 实证，2026-12-25 21:0x +0800 只读查询，仅输出编号/SHA/状态，不输出凭据】**：`Fzcpp/audit` **PR #45**（M251 docs sync → merge `83e973c8c9b30ec8c7abf7eb920aada5827c5e66`，merged `11:52:56Z`，3 files / +158 −2）、**PR #46**（M253 `docs(audit): M253 record…` → `5ca8d64bd99cf726dc88d974512c7935c87682f4`，`12:02:15Z`，3/+87 −5）、**PR #47**（M256 `feat(opt-in):…` → `e50d2c17bf45b01bdcebec59aaad572d98e79f9c`，`12:36:07Z`，2/+775 −0）、**PR #48**（M255 `feat(m1-gate):…` → `3fcdc8b0937be9b41dc804a93ab72d86b44b3173`，`12:44:39Z`，4/+1554 −0）、**PR #49**（M252 `feat(mountir):…` → `2549eb5c36fc2557991a847cf15164d8f9f2e23d`，`12:53:58Z`，9/+2958 −65）、**PR #50**（M254 `fix(dom-p0):…` → squash `291329076b04d85b0acf8b750fcede5eaebc91d4`，`13:05:31Z`，3/+83 −22）。PR #1–#50 共 50 个全部 `state=closed`、`merged=true`、`base=main`（open 0）；远端 `main` HEAD = `291329076b04d85b0acf8b750fcede5eaebc91d4`。主检出 `audit/` 内层仓实测停在旧头 `d84c9ce`（非本批同步对象，本任务未触碰）。Tower 轨（`4352163:audit`）与 PR 轨逐 blob 逐文件等价未在本节重验【未证实待验】；各 PR 的必需检查结果、标签与评审评论未逐项拉取【未证实待验】。

#### B. M252（PR #49）引擎级 boot 预热边界与披露【代码实证】

- **落点（9 文件 +2958/−65）**：新增 `tools/mountir/boot-prewarm-manifest.mjs`（622 行，纯 JS 单一事实源：schemas `mountir-boot-prewarm/1` 与 `mountir-boot-prewarm-disclosure/1`；允许项 `module-load`/`wasm-compile`/`wasm-instantiate`/`font-shaper-open`/`webgl-context-shader-compile-link`/`gl-pipeline-static-resources`/`engine-init`，禁止项含 `template-compile-target-bundle`、`mount-tree-target-template`、`audit-step-target-template`、`style-text-encode-target-template`、`text-shaping-target-strings`、`draw-plan-target-template`、`instance-pool-target-instances`、`glyph-atlas-rasterize`、`gl-buffer-upload-target-data`；boot `bufferData` 字节上限 `BOOT_PREWARM_MAX_GL_BUFFER_DATA_BYTES=32`；fail-closed 契约 `BOOT_PREWARM_REQUIRED_EVIDENCE` 分 zeroCounters/zeroFlags/nonNegativeIntegers/booleans/strings 五组，缺键或错类型即违规、永不默认 0/false）。
- **计时与延后（`prototypes/mountir/mountir.mjs` 509 行变更 + `renderer.mjs`/`index.html`/`run-mountir.mjs`/`mountir-bundle.mjs`/`render-report.mjs`）**：显式 engine-level boot prewarm 阶段在任何 `mountIR` 前完成并分项计时；删除 boot 期目标模板 compile、`MountDrawPlan` 构造、实例池与 glyph atlas 预建；GPU 实例缓冲分配延后到首次计时 mountIR（cap 16384 / 3,407,872 B，`gpuInstanceBufferAllocationDeferredFromBoot=true`），glyph atlas 在首次 mount 内构建/上传（`measureText` 的 95 次全部记为 `glyphAtlasBake`、excludingGlyphAtlasBake=0）；`timingStart=mountIR-invocation`，保守 `coldMount.frameMs.max=max(raw rAF, peak, syncMs max)` 未改，`bootPrewarmIncludedInSyncMs=false`。
- **回归（新增 2 文件共 18 项顶层 `test()`）**：`test/mountir-kernel/m252-boot-prewarm-boundary.test.mjs`（705 行、顶层 11 项）断言 manifest 边界/允许禁止清单/`forbiddenPerformed=[]`/计时起点/bundle 字段/旧 prototype 兼容与证据 fail-closed；`m252-r2-p1-p2-regressions.test.mjs`（769 行、顶层 7 项）覆盖 R2 的 boot GPU 缓冲延后、atlas/report 与 module-load 披露回归。M252 mission Notes 自记当时定向 98/98、full 3543 pass（其时点口径），本节全量数以 §14.45 在 `4352163` 的独立复跑为准，不沿用自记数顶替。

#### C. M254（PR #50）dom-p0 pure-js 重放 135/146【代码实证】

- **演进与回退（3 文件 +83/−22；分支 `b8e7c4c`→`8a5e442`→`b3169c7`）**：初版 `b8e7c4c` 在 pure-mo 观察 `_id` 并排队同值 MO 记录使重放冲到 142/146；评审 R2（`8a5e442`）指出同值 MO 合成与引擎 D-ATTR-01 短路语义冲突而回退（`bridge-backends` 与基线 `b0a017c` 逐字节一致），仅保留 `wrapId`+`notifyAttr` 使 `attr-013` outright matched；R2A（`b3169c7`）同步 `test/dom-bridge/residual-p0-triage.test.mjs` 的 triage 断言。终版诚实重放 **135/146**（已入库 134 + `attr-013`，0 回归），`test/dom-p0-verify/dom-p0-verify.test.mjs` 以锁定测试（断言 `passIds.size===135`）固化。
- **机制（`tools/dom-p0-verify/pure-mo.mjs`）**：宿主 `id` 存 `_id` 字段（`docs/05` §5.2.2）不经 attrs Proxy，`wrapId` 安装 `_id` accessor 投递等价 `id` attributes 记录（`''→'x'` 时 `oldValue` 省略键而非写 `'null'`、`'x'→'y'` 带旧值、守卫清空带旧值）；同值写被 value-guards 短路（`changed===false` 不写 host、不投递），保持 D-ATTR-01 刻意取舍（`docs/05` §6.3.2）。剩余 **11 例**：7 例 D-ATTR-01（同值不投递 MO）+ `cl-004`/`cl-014` 2 例 D-CL-01 class-string 模型 + `html-010`/`html-015` 2 例 D-HTML-03 Text 身份保留（`docs/05` §8.3），均为已文档化设计取舍，未靠放宽比对消除。
- **边界（硬红线）**：135/146 是**纯 Node 离线重放对已入库 Chromium 140 Oracle trace 的回放数**（host-adapter/pure-mo 层），不是 holdout 新 trace、更不是 M2 真游戏 Chrome 同源码双跑 P0 100%；`dom-adapter` 臂仍为入库基线 121/146（本批未重跑浏览器更新）。M2-2 行结论不变（见 §5.2）。

#### D. M255（PR #48）M1 视觉证据适配器 + 正式环境 manifest【代码实证】

- **落点（4 文件 +1554/−0）**：`tools/m1/visual-evidence-adapter.mjs`（628 行，纯 JS fail-closed）消费三臂浏览器证据输出 `box`（Chrome DOM `getBoundingClientRect` vs 冻结 mountIR 集：`maxBoxDelta`/`rectDiffCount`）/`vsChrome`（paint/blob/ink/inkMass，`goldenProvenance` 必须 `official-chrome` 且 golden 环境与正式 manifest 同 OS/GPU/Chrome major）/`irVsOld`（IR vs 真实 old-pipeline arm settled 帧 `deltaGt4`/`maxDelta`）；公式自洽 boxes 与 L1 自洽 arm 拒绝、缺 DPR1/DPR2 或缺 ink 四件套整批拒绝、超门值原样 `pass=false` 输出不钳制；阈值统读 `src/perf-gate/evaluator.mjs` 的 `M1_THRESHOLDS` 且传入更宽阈值直接拒绝输入。`tools/m1/formal-env-manifest.mjs`（351 行）固定 `os.platform==='win32'`、Chrome major===159、GPU 必含 `AMD`+`D3D11` 且禁 `SwiftShader`/`linux`/`LLVMPipe`/`Vulkan`，formal-only 时要求字体指纹（`env.fonts[]`/`env.fontFingerprint`），只管形状与跨环境混用不定义阈值。
- **测试**：`test/m1-gate/visual-evidence-adapter.test.mjs`（503 行、22 项）+ `test/m1-gate/helpers.mjs` 扩展，覆盖伪造 provenance/跨环境混用/DPR 双测/阈值锁定/缺证据 fail-closed 正负例。**适配器是纯 Node 契约组件，未在真实 M1 浏览器采集输入上端到端验证**；M257/M258 bundle 的 `box`/`vsChrome`/`irVsOld` 仍为诚实 `null`（§14.44），不得写成视觉门已接入正式报告。

#### E. M256（PR #47）M2 opt-in planner→runtime harness【代码实证】

- **落点（2 文件 +775/−0）**：`tools/opt-in-planner/runtime-integration.mjs`（363 行，`opt-in-runtime-integration-v1`）把 M213 的 clash-royale/boxhead 静态计划喂给 `src/opt-in` manager + `src/runtime`（`validateOptInConfig`/`createOptInManager`/`adaptAir1TemplateForRuntime`/`createRuntime`），验证 enable/disable、slot patch、降级/回退与非法计划诚实拒绝；模块内证据声明自带 `pureNodeOnly:true`、`realGameChromeDualRun:false`、`browserVerified:false`、`hardGateEvaluated:false`、`hardGateClaim:'none'`。`test/opt-in/planner-runtime-integration.test.mjs`（412 行、顶层 7 项）覆盖集成场景与先红后绿回归。
- **边界**：这是 planner 计划到 runtime manager 的**纯 Node 管道闭环**，关闭了 M236 指出的「计划未接 manager」缺口，但**不等于** M2 真游戏 Chrome 双跑 P0、`windowValid` 冷卡组计时或 9 款 `pageerror=0` 硬门通过（M2-1～M2-4 结论不变，见 §5.2）。

### 14.44 M257 远程 relay 与 M258 本机正式环境参考窗：boot 预热后 cold mount 双窗直读对照（均 `windowValid=false` 非正式窗）【报告实测·参考窗】

> 本节沿 §14.41 惯例续记：M257（wt-257，远程 relay）与 M258（wt-258，本机）均为只读 survey，产物在各自 gitignored `audit/out/` 未入库、不可手改，数字为本任务现场对 `mountir-measurement-bundle.json`/`mountir-results.json`/`mountir-remote-run.json` 逐字段直读结果（非转抄 survey 自报）。两窗共用 M252 后的 runner 口径：`bootPrewarmMs` 单列不计入门、保守 `frameMs.max`、`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 诚实 `null`。**两窗均不是 M1 正式门**（`windowValid=false`/`formalWindow=false`），本节只作优化迭代与环境差的参考证据。

#### A. M257 远程 relay（出处：wt-257 gitignored 产物经 `audit-with-browser-lock` relay 回传）【报告实测·腾讯云 Linux 非独占参考窗】

- **运行**：`node tools/mountir/run-mountir.mjs --remote --host audit-tencent --kernel-mode own-rust --out-dir out/m257-boot-prewarm`（wt-257 HEAD `0a7ae37`）；`mountir-remote-run.json` `generatedAt=2026-12-25T12:53:07Z`、`remoteExitCode=0`、远端 flock 锁内单 Chromium、`remoteCleanup.removed=true`/`verifiedAbsent=true`/`leftoverProcessesForTempDir=0`、`localChromeLockTouched=false`、`localSlotTouched=false`；bundle `generatedAt=12:54:39Z`。环境：Linux Chromium `140.0.7339.16` headless（Playwright 1.55.0）、GPU `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device…), SwiftShader driver)`、视口 390×844 DPR1/2。
- **cold mount（单位 ms）**：主跑 `coldSyncMs` DPR1 **68.2** / DPR2 **79.8**，保守 `coldMount.frameMs.max=79.8`（raw render-only max 0.8）；4 次复跑样本（含主跑）DPR1 `[63.3, 65.4, 67.6, 72.3]`（min 63.3 / 中位 **67.6** / max 72.3）、DPR2 `[62.6, 66.4, 66.9, 76.8]`（中位 **66.9**，其中主跑样本 76.8）。`syncTotalMs` 65.4/76.8、`mountInstancesMs` **52.0/63.7**、`normalizeMs` 3.8/4.1、`runtimeAndTemplatePrepMs` 6.3/4.9、`gpuParamUploadMs` 2.6/3.3、glyph 5.3+2.0 / 4.0+2.3（`glyphAtlasBuiltThisMount=true`，mount 内 measureText raw=95 全为烘焙）、`gpuInstanceBufferAllocMs` 0.2/0.2（延后标记 true，cap 16384/3,407,872 B）、`rowT` 651.3/2072.5、`wallToSettled` 813/2702.6（远程 headless rAF 间隔大，如实同报）。
- **boot 预热披露**：`bootPrewarmMs` 主跑 DPR1 **205.1** / DPR2 **199.0**（复跑 132.8–175.9），DPR1 分项 module-graph-load 121.7 + module-byte-fetch 36.4（module-load 合计 158.1）+ font-shaper-open 8.6 + engine-init 0.8 + webgl-context-shader-compile-link 17.4 + wasm-compile-instantiate 19.5；`evidenceCompleteAll=true`、`forbiddenPerformed=[]`、`includedIn20msGate=false`、`countedInColdMountSyncMs=false`。
- **HUD L1 与功能**：600-burst 每 DPR `kernel_step` wrapper 0（合成 teeth ok）、own-kernel 控制器增量 0、`measureText` burst 0、每 DPR `l1=1200/l2=0/l3=0/patchSlots=2398`；K=100 `slotJsMs` 中位 0.029/0.031ms（bundle 汇总 median 0.0305 / max 0.038，14 样本）；`prototypeFunctionalAllPass=true`（36/36）。**判读：boot 预热单列后计时内 cold mount 无改善（主跑高于 M250 的 57.8/62.7、复跑中位 67.6/66.9 与 M250 同量级），仍远高于 ≤20ms；M250（pre-M252）与 M257（post-M252）不构成严格同口径 A/B（代码版本相隔 M252、主跑单样本、复跑 n=4），「无改善」差值的精确归因标【未证实待验】，可确定的是差距主体在计时内 `mountInstancesMs` 52–64ms（与 M259 survey 定位一致）。**

#### B. M258 本机正式环境参考窗（出处：wt-258 gitignored 产物，本机 slot 非 `chrome.lock`）【报告实测·本机参考窗（非正式计时窗）】

- **运行**：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m258-local-own-rust`（wt-258 HEAD `0a7ae37`，exit 0）；slot `slot-audit-mountir-32448.lock`（`lockScope=local-windows-.team/slots`、`chromeLockHeld=false`、acquired `12:58:28Z`、waited 1ms、activeSlotsBefore=[]）、结束 rename 释放（`released=true`、`lockExistsAfterRelease=false`）、chrome 前后计数 0。环境指纹与 `06` §2.4.2 正式环境逐字段一致：Chrome `159.0.8154.113`（executable `C:/Program Files/Google/Chrome/Application/chrome.exe`，Playwright 1.65.2）、GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`、platform `win32`；但 bundle 无 `fontFingerprint` 字段（未提供正式 manifest 的 `env.fonts[]`/`env.fontFingerprint` 形状；`environment.font.sha256` 有记录）、无宿主探针/`windowValid` 全字段——**只能称本机正式环境参考窗，不能称正式干净窗**（正式窗的 pre/post 探针漂移、`loadAvg`、`foreignChromeMax` 等均未测）。
- **cold mount（单位 ms）**：主跑 `coldSyncMs` DPR1 **59.5** / DPR2 **54.6**，保守 `coldMount.frameMs.max=59.5`；复跑样本 DPR1 `[50.3, 58.2, 59.2, 78.1]`（中位 59.2、max 78.1 为离群高样本，如实保留不删）、DPR2 `[52.2, 53.4, 53.5, 58.7]`（中位 53.5）。`syncTotalMs` 58.2/53.4、`mountInstancesMs` **38.8/36.6**、`normalizeMs` 3.1/2.6、`runtimeAndTemplatePrepMs` 14.7/12.3、`gpuParamUploadMs` 1.2/1.4、glyph **14.1+0.9 / 11.7+1.0**（95 字符 `measureText` 全在 mount 内烘焙）、GPU 缓冲 mount 内分配（延后标记 true）；`rowT` 最大 80.3、`wallToSettled` 最大 120.6（本机 rAF 正常帧率使 `rowT`/`wall` 比远程小一个量级，如实同报、勿拿远程 `rowT` 与本机 `syncMs` 混算）。
- **boot 预热披露**：`bootPrewarmMs` 主跑 DPR1 **405.1** / DPR2 **120.1**；DPR1 分项 module-load 159.8（graph 117.1 + fetch 42.7）+ font-shaper-open 6.3 + engine-init 0.7 + **webgl-context-shader-compile-link 234.1** + wasm-compile-instantiate 3.6；DPR2 分项仅 10.2/101.9/2.4（font 4.5 + engine 0.6），复跑 boot 落在 92.7–115.9ms。**诚实读法**：DPR1 首窗含首次 AMD D3D11 shader 冷编译大头（与 `sharedGpuPipelineInitMsOnceAtPageBoot=234.0` 同源同切面、**不得与 boot 分项相加双计**），DPR2 及其复跑才是该管线热态的近似量级；「首窗冷编译 234ms」本身是单样本事实，其是否常态化标【估算/推断】。`forbiddenPerformed=[]`、`evidenceCompleteAll=true` 两 DPR 均成立。
- **HUD L1 与功能**：与 M257 同口径全过（每 DPR `kernelStep=0`/own-kernel 增量 0/burst `measureText=0`/`l1=1200`、K=100 中位 0.030/0.031ms、bundle median 0.030/max 0.037）；`prototypeFunctionalAllPass=true`（36/36）。bundle 五窗声明全 `false`、`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 仍 `null`。
- **跨窗对照（仅参考，禁止无限定 A/B）**：本机主跑 59.5/54.6 vs 远程主跑 68.2/79.8（DPR1 −12.8% / DPR2 −31.6%【算术直算】）、复跑中位 59.2/53.5 vs 67.6/66.9；但两窗代码同为 `0a7ae37` 而环境四轴全异（GPU 后端 SwiftShader vs AMD D3D11、字体 DejaVuSans vs 本机字体、Playwright 1.55.0 vs 1.65.2、CPU/负载），各分量贡献标【未证实待验】。两窗共同结论不变：**≤20ms 未达标**（本机保守 59.5ms≈2.98×、远程保守 79.8ms≈3.99×），差距主体在计时内 `mountInstancesMs`（本机 36.6–38.8、远程 52.0–63.7）与 glyph 烘焙（本机 11.7–14.1ms 占比更高）。

#### C. 里程碑边界（不改变结论）

- **M1 冷挂载 ≤20ms 仍未达标**（本机/远程参考窗保守值 59.5/79.8ms 均为 `windowValid=false`，且本机窗无正式窗探针全字段）；HUD L1 600-burst 的 `kernelStep=0`/`measureText=0`/每 DPR `l1=1200`/K=100 中位约 0.03ms 只是参考窗证据，不等于 `windowValid=true` 无插桩正式门；`box`/`vsChrome`/`irVsOld`（≤0.5px、`delta>4=0`/`maxDelta≤2`）、GL 四档（≤40/≤120/≤45/≤100）、含 backdrop 滚动 `drawMs`（≤2.2/≤1.0ms）均**未测**（M255 适配器已就绪但无真实采集输入端到端验证）；M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据仍未整体通过/未验。`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告；M0a 与 M0b-① 已完成，M0b-② attempt-5 `windowValid=true` 四块基线仍为唯一正式干净窗（§14.38 原样有效）。M259 的计时内优化定位与 D 否决裁决见 §14.45（与全量复跑同节落档）。

### 14.45 M259 cold-mount 拆解与优化裁决（D 否决、A/B/C 立项）、`4352163` 全量复跑与本批文档同步自检

> 本节沿 §14.35–§14.44 惯例单列追加本批收口证据。所有数字来自本任务落笔时真实命令输出（Tower mission 记录直读、`git log --first-parent`/`git diff --stat`/`ls` 计数、`node --test` TAP 汇总与真实退出码）与已入库源码直读；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：M259 分段中实测计时项标【代码实证（M259 实跑剖析）】、减法估计标【估算/推断】、浏览器逐段占比与 A/B/C 预期收益标【未证实待验】；全量测试与本批定向结果标【代码实证】。**M1/M2/M3 仍未整体通过；M1 cold mount ≤20ms 仍未达标。**

#### A. M259 纯 Node 冷/暖拆解（survey 交卷记录 + M260–M262 mission 上下文互证）

- **方法与总量**：纯 Node（不启动浏览器）用当前 tower-base 代码复现 own-rust 挂载计时内剩余耗时——fresh process 冷挂载 `mountInstancesMs` 中位 **51.49ms** vs 同进程同页暖挂载 **12.62ms**，冷暖差约 **38.9ms** 为 JS 冷 JIT + wasm 首次路径 + 首次编码/分配的一次性成本（定性归因；浏览器内同口径拆分未做【未证实待验】）。该总量与 M247 纯 Node 冷 53.6–55.4ms 同量级（同一 29 组件/241 节点场景在 M248/M249/M252 优化后的再测，下降幅度不足以单独归因）。
- **优化 A（双深拷贝，立项 M260）**：own-rust 挂载路径 `prototypes/mountir/own-kernel-bridge.mjs` 的 `layoutFull` 存 `cloneModel(model)`（冷残差**减法估计约 4.2ms**【估算/推断】）+ `own-kernel-session.mjs` 的 `_syncLocalMirrorFromBridge` 再克隆（约 **0.36ms**）；M260 目标为 layoutFull 不深拷贝整模型、mirror 改 byKey 索引视图 + clone-on-write 保持 `updateDelta`/patch 隔离与 M249 `getTreeModel`/`getTreeModelRef` 语义，收益以其 fresh 冷 ≥3 次 + 暖 ≥5 次 before/after 实测为准（当前预期值【未证实待验】）。
- **优化 B（style 缓冲编码，立项 M261）**：首次挂载 `kernel/session.mjs` `_writeStyleBuffer` 冷 **3.71–3.97ms**（66 styles）vs 暖 **0.03ms**；M248 的会话缓存已生效，冷开销在编码本身（逐字段 `DataView` 写 + 6 次 `fontMetricsId` 计算，唯一入口 `_styleRecordBytes`）；M261 只准加速（游标写/合并计算/减分配）、wire 字节格式必须逐字节不变、**不得移到 boot**（`06` §2.4.1），收益待实测【未证实待验】。
- **优化 C（glyph 子集烘焙，立项 M262，依赖 M260 串行合入）**：现状 `buildGlyphAtlas()` 对整段 ASCII 0x20–0x7e 共 **95** 字符逐个 `measureText`+绘制（浏览器侧锚点：M258 `glyphAtlasBuildMs` 14.1/11.7ms，`measureTextDuringMountIR.glyphAtlasBake=95`）；M262 改为按首挂实际使用字形子集烘焙 + 运行期新字形增量烘焙，保持网格/UV/code point 槽位不变（已烘字形与全量逐位一致）、HUD L1 `measureText` 仍 0、图集仍在首次计时 mountIR 内构建（boot 建图集禁止不变）；浏览器 `vsChrome` DPR1/2 像素回归在 M262 交卷时明确登记为未验（需后续参考窗），本节不预支其通过与否。
- **优化 D 否决（裁决，非待办）**：M259 提议在 boot 用 inert placeholder 做 `audit_step` 预热（及同类 JS inert-path rehearsal）已被否决——依据 `06` §2.4.1 禁止行「`mountTree`、`audit_step`……均不得前置到 boot」，`audit_step` 前置与否不取决于目标是否为真实被测模板，placeholder 同样违规；JS 路径预演同理把计时内冷启动工作搬到计时外。已在 `06` §2.4.1 表内新增「M259 裁决注记」行落档（一律禁止 + 不放宽数值门 + 合法路径只剩 A/B/C 的计时内优化），本批同步在 `09` §7.11、`10` §2.15 复述执行口径。**任何后续任务不得以 D 或其变体（惰性路径预演、占位模板预调内核）绕过裁决；若需推翻裁决须用户重新拍板并修订 `06` §2.4.1。**

#### B. 全量纯 Node 复跑（`4352163`，本任务独立实测）

- **命令与结果**：在 `tower-base-20261224 = 4352163` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2` 全量运行（日志重定向 `out/m263-full-test.log` 后取真实退出码）：**tests 3586 / suites 0 / pass 3584 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 194500.097 / exit 0**。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0`/`AUDIT_RUN_REMOTE_GL_TESTS` 默认关闭的 SSH 远程项），非核心逻辑 skip。较 M251 在 `8129666` 的 3538/3536/0/2（`duration_ms` 147912.56）净增 **+48 tests / +48 pass**，fail 维持 0（增量构成可精确对上：M252 新增 18 项顶层 `test()` + M255 新增 22 项 + M256 新增 7 项 + M254 净增 1 项（`test/dom-p0-verify/dom-p0-verify.test.mjs` 顶层 `test(` 31→32，`test/dom-bridge/residual-p0-triage.test.mjs` 9→9 不变）= **+48**，与 3538→3586 的独立复跑总数一致）；`duration_ms` 194500.097（约 194.5 秒，含本机负载波动，仅作时点记录）。**这是纯 Node 测试套件全绿证据，不得写成 M1/M2/M3 里程碑硬门全过**；其中浏览器路径（M257/M258 参考窗、M255 适配器真实输入端到端）仍为【未证实待验】，与 §14.44 的参考窗限定一致。
- **定向复跑（同树，`--test-concurrency=1`，日志重定向取退出码）**：`node --test "test/mountir-kernel/m252-boot-prewarm-boundary.test.mjs" "test/mountir-kernel/m252-r2-p1-p2-regressions.test.mjs" --test-concurrency=1` → **18/18/0/0 exit 0**（duration_ms 483.484；两文件顶层 `test()` 共 18 项（11+7）、无 `t.test(`/`subtest(`/`it(` 子测试，runner TAP 汇总结数 18 与顶层声明数一致）；`test/m1-gate/visual-evidence-adapter.test.mjs` → **22/22/0/0 exit 0**；`test/opt-in/planner-runtime-integration.test.mjs` → **7/7/0/0 exit 0**（顶层 `test()` 7 项，与 runner 汇总 7 一致）；`test/dom-p0-verify/*.test.mjs` → **32 tests / 31 pass / 0 fail / 1 skipped exit 0**（1 skip 为远端 opt-in；135/146 锁定重放断言含于该套件）；`test/smoke.test.mjs` → **6/6/0/0 exit 0**。五组定向均与全量同树 exit 0 互证，不另启动浏览器。

#### C. 本批文档同步自检与未变结论

- 本任务只改 `audit/docs/06-QUALITY-GATES-AND-MILESTONES.md`（§2.4.1 表新增 M259 裁决注记一行）、`audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.11）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M263 注记、§2.1 子集速查补 M252/M254/M255/M256 行、新增 §2.15）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.43–§14.45）四文件，纯 LF。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载/像素/GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告（本批未改任何 `reports/` 文件）。§5.1 M1-1 行与 §5.2 M2 行的结论口径经本批核对不变：M258 本机参考值与 M254 的 135/146 仅为参考/组件证据，不回改 §5 的「未达标/未测」判定（§14.44 C 已述），故本批不改写 §5 历史行，仅以 §14.43–§14.45 追加证据。

### 14.46 M260–M262 计时内优化（去双拷贝 / style 快路径 / 子集 atlas，均含 R2）与 M266 `audit_step` Liftoff 根因证据链（Tower `fb4c10a`/`93a77b3`/`69fee38`，PR #51/#53/#54，2026-12-25 实测）

> 本节沿 §14.43–§14.45 惯例单列追加：`655051a` 及更早各套快照数字保留在 §14.20–§14.45 原处不改写（其中 **677,514 B / `f43bf2e2…7c6`** 为 M71 合入时点快照，保留为历史值；当前 committed 内核 wasm 为 M267 的 **590,910 B / `fe139014…a6e`**，见 §14.47）。所有数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、`sha256sum`+`wc -c`、GitHub REST API 只读查询仅输出编号与 SHA）、已入库源码/测试直读与各 mission 交卷记录；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件直读标【代码实证】；纯 Node fresh-process 计时标【代码实证（纯 Node 实测）】并注明负载窗；浏览器侧收益标【报告实测·本机参考窗】（M269，见 §14.48）；减法估计与归因标【估算/推断】；浏览器逐段占比、Chrome embedder 冷编译标【未证实待验】。**M0a/M0b-① 已完成、M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38，无新增）；M1/M2/M3 仍未整体通过；M1 冷挂载 ≤20ms 仍未达标。**

#### A. 核对基点、合入批次与 PR #51–#56【代码实证 + API 实证】

- **Tower 头**：`tower-base-20261224 = 655051af08d13cc789d6afe861d963497f8a062a`（短 `655051a`，M267 merge，2026-12-25 21:57:01 +0800）。`4352163..655051a` 的 `--first-parent` 为 **7 个 merge commit + 0 个非 merge 提交**：`fb4c10a`（M261，分支 `2a57be7`）、`96aa6c0`（M263 docs，分支 `99ebbe7`+`3e85746`；M263 已落档于 §7.11/§14.43–§14.45，本节不重复）、`93a77b3`（M260，分支 `186e8a8`+`4d50d3d`）、`69fee38`（M262，分支 `b7a5675`+`237b3c6`）、`328fbe9`（M264，分支 `811186f`+`fee2bc7`）、`9d4de34`（M268，分支 `f6498b2`+`bb1f48a`）、`655051a`（M267，分支 `0e945ac`+`0a9d419`）。M266（只读 survey，零提交，时 HEAD `fb4c10a`）与 M269（只读 survey，零提交，时 HEAD `655051a`）无树改动；M265 在途未合入，本账本不写其数字。`4352163..655051a` 的 audit diff 为 **26 文件 +4826/−229**（含 M263 的 4 个 docs 文件；代码/测试其余 22 文件：kernel/crates/mountir 源码、6 个新增测试文件（`test/kernel/fast-style-encode.test.mjs`、`test/m1-gate/visual-evidence-capture.test.mjs`、`test/mountir-kernel/m260-double-clone-elimination.test.mjs`、`test/mountir-kernel/m262-glyph-atlas-subset.test.mjs`、`test/mountir-kernel/m262-r2-regressions.test.mjs`、`test/mountir-kernel/m268-normalize-cold.test.mjs`）、1 个新工具 `tools/m1/visual-evidence-capture.mjs`）。
- **远端两轨【API 实证，2026-12-25 22:0x +0800 只读查询，仅输出编号/SHA/状态，不输出凭据】**：`Fzcpp/audit` **PR #51**（M261 → merge `cf686206c1a3…`，`13:21:34Z`，2 files / +341 −11）、**PR #52**（M263 → `feeb47f1eacd…`，`13:27:28Z`，4/+140 −0）、**PR #53**（M260 → `9d7817e0e516…`，`13:39:13Z`，3/+555 −53）、**PR #54**（M262 → `6a5dbbd5438e…`，`13:41:02Z`，8/+1066 −66）、**PR #55**（M264 → `9efb69a0702c…`，`13:43:00Z`，2/+2100 −0）、**PR #56**（M268，含 M267 → `9bda1a6c0096…`，`14:00:31Z`，7/+624 −99）。六个 PR 全部 `closed`/`merged=true`/`base=main`（任务单所列短 sha `cf68620`/`feeb47f`/`9d7817e`/`6a5dbbd`/`9efb69a`/`9bda1a6` 与 API 返回逐一一致）；远端 `main` HEAD = `9bda1a6c0096…`（PR #56 merge）。主检出 `audit/` 内层仓停在旧头 `d84c9ce`（非本批同步对象）。Tower 轨与 PR 轨逐 blob 等价未在本节重验【未证实待验】；各 PR 必需检查/标签/评论未逐项拉取【未证实待验】。

#### B. M260（PR #53）去双深拷贝：存引用 + COW + byKey 镜像【代码实证】

- **落点（R1 3 文件 +387/−50，R2 2 文件 +169/−4；PR 3 文件 +555/−53）**：`prototypes/mountir/own-kernel-bridge.mjs` 的 `layoutFull`/`layoutDelta`/`_toLayoutModel`/`buildLayoutModel`（已模型入参）改存模型引用（删三处 `cloneModel(model)` 与 `_trees.descriptor` 冗余快照，descriptor 仍随 result 返回）、`diffModelsForKernel` 去 `n.textBundle` 突变；`applyPatchToLocalModel` 改 clone-on-write（浅拷贝 viewport/nodes/roots/byKey、仅被写节点克隆、children 首次写 slice、未触节点结构共享、抛错不替换已存模型、kernel 失败不提交）；`own-kernel-session.mjs` 的 `_bridgeModel` 改 `getTreeModelRef` 引用读、`_syncLocalMirrorFromBridge` 改 byKey 视图（viewport/nodes/roots/nodesByKey 同引用）+ `nodeMeta.l1Eligible` 活检 side table；`computeKernelBoxReport` 显式走 `getTreeModel` 隔离克隆再覆写；`getTreeModel` 仍返回隔离克隆（M249 语义保持）。
- **R2 修复（评审 p2 两项）**：P2-1——`layoutDelta` 两 full 分支（数组树/`__fullSnapshot`/`ops:Full`）存模型 `textProvider` 为 `undefined` 致紧随 text delta 丢 `textBundle`（盒仍 ok 故隐蔽），修复为四分支 `nextModel.textProvider = this.textProvider` 回填 + `applyPatchToLocalModel` 新增透传参统一重建；P2-2——COW 的 `byKey` 重建乱序致 `appliedKernelPatch.remove` 由 DFS 序漂移，修复为 rebuild 时同步按 DFS `set`。**字节对拍**：五序列 21 步新旧实现逐步比 `ok/status/kind/kernelPatchKind/resyncRecovered/boxCount`、stored 序列化全字段含 `textBundle` 真值与 byKey 序、appliedKernelPatch（nodes/remove）、Clean Full——`ALL IDENTICAL`；防回退：还原 R1 前 bridge 新测 exit 1（4 pass/2 fail）。新增 `test/mountir-kernel/m260-double-clone-elimination.test.mjs`（410 行，6 例）。
- **实测【代码实证（纯 Node 实测）】**：本机多 agent 并行负载窗 fresh-process ×5 冷 `mountInstancesMs` 中位 **74.14→49.39ms**（−24.75ms，样本 before `[77.73,71.98,74.14,69.17,79.07]` / after `[47.41,47.09,50.26,49.39,57.95]`）、同页暖 ×6 中位 17.21→11.86ms；定向 `test/mountir-kernel` R1 88/88、R2 后 90/90（exit 0）。**诚实读法**：before 绝对值高于 M259 的 51.49/12.62ms（并行负载+口径时点不同），before/after 同脚本连续测 delta 可比，但 −24.75ms 含负载漂移与 JIT/GC 交互，隔离克隆本身按 M259 减法估计冷约 4.2ms 量级【估算/推断】，**不得把全部 delta 归因于克隆消除**；精确单项 ms 拆分需独占窗【未证实待验】。浏览器组合收益见 §14.48（prep 14.7/12.3→6.0/5.9ms，含 M261 同落点，单项归因【估算/推断】）。残余：调用方若在 `layoutFull` 后外部改写已存模型对象将污染权威模型（仓库内已审计无此模式，无运行时冻结保护）；`buildLayoutModel` 同一模型喂两 treeKey 将共享节点对象（仓库内无此用法）。

#### C. M261（PR #51）style 首编码快路径：逐字节一致【代码实证】

- **落点（2 文件 +341/−11）**：`kernel/session.mjs` 新增模块级游标编码器（`writeU32AtFast`/`writeVarintAtFast`/`writeUtf8AtFast`/`writeTaggedValueAtFast`、number 经 scratch Float64 写 8B、UTF-8 内联复刻含 lone surrogate→U+FFFD、known 按 field 升序/extras 按 key 升序），`_styleRecordBytes` 冷路径改预扫单次分配直写；`_writeStyleBuffer` 去中间 `encoded[]` 与逐字段 DataView，改长度预扫+`buf.set`+游标 u32；`fontMetricsId` 沿用既有签名缓存不改计数口径；移除无用 import。wire 格式与规范 `src/lk2/frame.mjs` `encodeStyleRecordBytes`（marker 0xFF/rev 2/u32 fontMetricsId/varint known+extra）逐字节一致，未移 boot（`06` §2.4.1 原样）。
- **回归（新增 `test/kernel/fast-style-encode.test.mjs` 156 行 3 项）**：17 组 style 组合（空/数/布尔/null/extra/Unicode/lone surrogate/大数）与规范编码逐字节一致 + 非有限数双向抛错；`_writeStyleBuffer` 布局与规范拼接一致、空上传 4B 零字、空文本 bundle 与规范一致；双 fresh session 挂载后 style buffer 与 box SoA 逐字节一致。定向：新文件 3/3、`test/kernel` 62/62、`test/lk2` 48/48（exit 0）。快路径与规范编码器双实现靠此回归锁字节一致，今后改规范编码器必须同步（测试会拦漂移）。
- **实测【代码实证（纯 Node 实测）】**：fresh-process×3（66 styles，双缓存清零重编码）：冷 `_writeStyleBuffer` 中位 **2.62→0.49ms**（约 5.3×；样本 before 5.56/2.62/2.22、after 0.49/0.44/0.50），暖前后均约 0.020ms，`coldLen=4556`/`coldEncodes=66`/`coldComputes=6` 前后一致；任务单口径「2.62→0.49ms」与本测中位一致。`syncTotalMs` 中位 79.1→54.5ms 含 JIT 冷启波动仅作方向，不单独归因。M259 的冷 3.71–3.97ms（暖 0.03ms）为不同时点口径，引用须分开标注；浏览器收益 M261 时点【未证实待验】，组合值见 §14.48。

#### D. M262（PR #54）子集 atlas + 懒烘 + GL 子上传 + R2 记账【代码实证】

- **落点（R1 5 文件 +649/−60，R2 6 文件 +434/−23；PR 8 文件 +1066/−66）**：`text-atlas.mjs` 新增 `collectUsedGlyphCodePoints(bundle, instances)`（node.text + 文本槽 initialValue + instance 文本槽 override）与 `bakeGlyphsIntoAtlas`（跳过无效/已烘、计数 `measureText`），格公式与全量共用（slot=code−0x20、16 列、advance/槽位/UV 为码点纯函数）使已烘字形与全量逐位一致，并修 baseline `layoutTextQuads` 的 `const startY` 必崩 bug（行为不变）；`mountir.mjs` 首挂子集烘焙（仍在首次计时 mountIR 内，boot 建图集禁止不变）、懒烘（updateSlot/applyLayoutPatch 新字形逐字 `measureText` 并以 scratch canvas 逐格 `texSubImage2D` 子上传、full upload 仅首次）、HUD burst 预烘数字/冒号池保持 burst `measureText=0`，披露全计数（`glyphAtlasBuildMs`/`…BakeMeasureTextCallsDuringMountIR`/`…InitialBake…`/`…Supplemental…`/`…LazyBake…Total`/`bakedGlyphCountTotal`/`totalGlyphCount=95`）。
- **R2 修复（逐项对审）**：P1-1（阻断，`run-mountir.mjs`）——real-AIR1 的 `measureText` 残差改 `raw − mountBake − lazyBakeDelta` 并披露 `…LazyBake…Delta/Total` 与 `glyphAtlasAccountingConsistent`（残差<0 fail-closed），使 `updateSlot('7'/'12')` 懒烘不再误红 `realM27Air1BoxesIndependentOk`；P2-1——`collectPatchTextCodePoints` 补齐 setTextByNodeKey 数组/`textBundle`/`bundle`/`ops[].bundle/textBundle`/InsertNode 文本覆盖；P2-2——m252 boot 断言改回 `/buildGlyphAtlas\s*\(/g count===1`（无参全量调用也会红）、m262 删恒真 UV 自比较改 `glyphCellOrigin` 公式对拍全 95 槽；minor 含 glyphMetrics 归一化+镜像 seed、pending 格重试、懒烘移至 disposed 检查后。新增/改：`m262-glyph-atlas-subset.test.mjs`（322 行）+ `m262-r2-regressions.test.mjs`（255 行）+ `run-mountir-own-rust-bundle.test.mjs` 增 44 行 + m252 两文件计数断言更新；R2 时点定向 119/119（exit 0，一次 m250 时序 flake 隔离复跑+两轮全定向复绿，定性为主机抖动）。
- **边界（诚实）**：M262 时点浏览器 DPR1/DPR2 像素回归与真实 `glyphAtlasBuildMs` 收益、GL 子上传经 scratch canvas 的预乘往返均**未验**【未证实待验】（任务单明示需后续参考窗）；当前浏览器实测由 M269 补齐（§14.48：11/95 字、`glyphAtlasBuildMs` 5.2/4.9ms、逐格子上传 0.4/0.5ms、三臂像素与 M264 R2 逐字相同）。残余：`collectUsedGlyphCodePoints` 扫全部模板（含未挂载）为保守超集只多烘不漏；controller 直达 `setTextByNodeKey` 等绕页面懒烘的字形格在烘焙前采样空白（后续需 controller 级钩子，另行立项）；子集大小比（HUD 6/95、全场景 11/95）仅计数推算，非时延结论【估算/推断】。

#### E. M266 `audit_step` 首调 Liftoff 根因（只读 survey，零提交）【代码实证（纯 Node 实测剖析）】

- **方法**：Node `v24.15.0` Windows、零仓库改动（`git status` 干净，HEAD `fb4c10a`）、脚本在系统临时目录；合成 241 节点描述符（flex 根+240 子、4-style 池、textBundle 尺寸与 M259 同量级：input 15,424 B / style cap 4,556 B / aux 7,683 B），`createAuditKernelSessionSync` 新鲜 Instance 并包裹 raw 导出与 JS 私有方法分段计时。
- **数据**：原始 `audit_step` FULL `n=241` 首调 **16.1/16.1/17.3/17.8/18.5ms**、二调起 **1.26–2.07ms** 拉平；`n=1` 首调 9.27ms、`n=0` 首调 1.28–2.54ms（暖 0.08–0.15ms）、非法 kind=9 首调 0.41–0.47ms；序次探针 `n=1,10,50,241,500` 首触值 9.27/5.03/0.74/2.11/2.44ms（随已触达代码衰减，非规模正比）；`--no-wasm-tier-up` 首调 15.57ms 与默认无别（排除 tier-up）、`--no-liftoff` 首调 **426.9ms**（开销为编译非执行）、同进程第二个 fresh Instance 首调 1.34ms（代码按进程共享）；`--trace-wasm-compilation-times` 首调触达 **206 函数、codesize 1,127,976 B**（最大 fn79 15,405/36,688、fn157 7,199/16,892、fn158 4,868/12,096、fn87 4,748/10,648、fn494 5,099/7,956）；trivial 导出首调 0.04–0.45ms、`ensure_capacity` 首触总计 ≤0.7ms（排除 memory.grow 主因）；JS 准备嵌套：`buildModelFromDescriptor` 冷 5.0–14.5 vs 暖 2.5–2.8、`buildFullRecords` 1.07–1.45 vs 0.22–0.29、raw `audit_step` 占冷 `_runCanonicalFull` 约 70–85%。
- **根因【实测，高置信】**：首调 FULL 冷差（取 11–16ms 区间，与 M259 的 12.3–13.1ms 不同描述符/包裹口径互证）主因是 V8 懒 Liftoff 编译首调触达的约 206 个 wasm 函数（delta 在 raw 调用内、随二调拉平、`n=0/1` 仍贵而随代码量衰减、第二 Instance 暖、`--no-liftoff` 把成本前移为 TurboFan 急编译、38B 小模块对照首调仅 0.079ms）；排除 tier-up 与 memory.grow；Rust 首触尾部小（`SessionTree` 6 个 HashMap 增长 + thread_locals，`n=0` 残差约 1.3ms 含 codegen，其 Rust/codegen 分拆【未证实待验】）。**合法建议（M253/`06` §2.4.1 禁令下）**：S2 boot 期仅代码生成（允许的 `wasm-compile` 项、零 `audit_step` 执行）的浏览器 A/B 为首选 spike（预期 −8~−14ms 依 embedder；M266 未跑浏览器、未单独 `await compile()`，browser A/B 为决定性验证【未证实待验】）、S3 HashMap 预分配（−0.5~−1.5ms，M267 已落地）、S1 缩小触达集风险高；`n=0` placeholder 只暖子集且不覆盖真实函数，执行期占位预调维持禁止，D 否决（§14.45 A）原样有效。Chrome 159 embedder 编译吞吐/后台争用差异【未证实待验】；脚本与 M259 的 51.5ms 冷总量对照：即使消除 wasm delta 仍剩约 35ms JS 项，单点 Liftoff 非 ≤20ms 唯一门槛。

### 14.47 M264 三臂视觉采集 runner（R2 紧致 textRect/真实文本比对/dom-mirror 披露）、M267 wasm 590,910 B 与畸形帧校验、M268 normalize 提速与 R2 契约恢复证据链（Tower `328fbe9`/`655051a`/`9d4de34`，PR #55/#56，2026-12-25 实测）

> 本节沿 §14.46 惯例单列追加 M264/M267/M268 与 M269 组合复测的证据（M269 数字见 §14.48，本节只登记其对照基线 M264 R2）。**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：落点/钉值/契约标【代码实证】；本机浏览器数值标【报告实测·本机非独占参考窗】（产物 gitignored 未入库）；跨轮归因标【估算/推断】；正式窗/懒烘触发/逐次子上传计数标【未证实待验】。

#### A. M264（PR #55）M1 三臂视觉证据浏览器采集 runner + R2【代码实证 + 报告实测·本机参考窗】

- **落点（PR 2 文件 +2100/−0；R2 后 runner 1626 行、测试 474 行）**：新增 `tools/m1/visual-evidence-capture.mjs`——`box`（同冻结 presets 场景下 Chrome DOM `getBoundingClientRect` 镜像页 vs mountIR own-rust `getLogicalBoxes`，按稳定 id `componentKey:nodeId[:track|:fill]` 配对 ≤0.5px，字形 quad 与 DOM 文本容器盒排除并披露计数）、`vsChrome`（official paint/blob/ink/inkMass，行带用真实字形矩形与 Canvas 度量基线）、`irVsOld`（own-rust vs prototype JS 管线，2 warmup + 12 rAF、末 4 帧零上传且签名恒定判停稳），统一过 M255 `normalizeVisualEvidence` 且超限值原样输出（退出码 0 语义=三臂采全且适配器接受，非硬门通过）。新增 `test/m1-gate/visual-evidence-capture.test.mjs`（R2 后定向 **104/104 exit 0**）。
- **R2 逐项修复（评审 P1 两项 + P2 四项）**：P1-1 紧致 `textRects`——paint/blob 与 ink 均改用真实字形矩形涂白（container 回退仅缺失/无效时并计 `textRectFallbackCount`+形状披露；有牙用例证明 pill 带差异在紧致下 `paint>0/blob>0`、container 下被掩为 0）；P1-2 真实 `textMismatches`——新增 `compareTextContents`（node→文本槽名映射 + DOM `textBoxes[].text` vs own-rust `getLogicalSlotValues`，38 框真比对、未解析槽计 mismatch），删恒 0 硬编码与不可达分支；P2-1 dom-mirror 披露——`vsChrome` 臂载 `goldenKind:'dom-mirror'` + 来源说明（runner 自建 DOM 镜像、同浏览器合成参考、**非 `06` §2.1/§2.4 official golden 语料**）；P2-2 镜像文本近似披露（Consolas bold+preset 几何+arial 度量为近似，ink/inkMass 超限不得纯归引擎）；P2-3 环境派生（platform/arch/headless/captured DPRs/renderScale 以 backing store 回读 390/390=1、780/390=2）；P2-4 测试缺口（缺 pngjs 时 `t.skip` 不静默返回）；P2-5 跨臂签名一致性 fail-closed（两臂 `instancesDrawn/drawCallsTotal=333/3`）；P2-6 死代码清理。
- **R2 真实数值【报告实测·本机参考窗（Chrome `159.0.8154.113`，占 1 slot、不持 `chrome.lock`、`windowValid=false`）】**：box 双 DPR `maxDelta=0.014373779296875`、`rectDiff/onlyRef/onlyAdapt=0`、compared **196**（排除 glyph 137、DOM 文本容器 38）、`textMismatches=0/38` **pass**；`vsChrome` DPR1 `paint=0.027378782355085673/blob=1400/ink=4.5/inkMass=0.506732073896254`、DPR2 `0.03205887714181553/10648/4.5/0.533500010730313`（`textRects=38`、`bands=29`、`textRectFallback=0`）**四项全 fail**；`irVsOld` DPR1 `deltaGt4=11608/maxDelta=133`、DPR2 `46316/133` **fail**；适配器聚合 `box pass=true`、`vsChrome`/`irVsOld fail`。产物在 gitignored `audit/out/m264-visual-evidence/`。超限根因（行级实测）：卡片 levelText 行 have/want 约 0.49–0.66（字形粗细/advance 差）、`ink ±4px`、环形/填充引擎差，含镜像近似分量（P2-2），与 own-rust 进度填充缺失（既有 finding）叠加。**M264 不构成 M1 像素硬门通过**；正式门仍需 official golden + `windowValid=true` 窗。

#### B. M267（Tower `655051a`，PR #56 同批）wasm 预分配、体积收缩与畸形帧校验：677,514 → 590,910 B【代码实证】

- **落点（R1 4 文件，`0e945ac`；R2 3 文件，`0a9d419`）**：`crates/audit-layout-kernel/src/audit_abi.rs` 的 `register_styles` 按 count 预留 `style_ids`/`styles`、`build_full_session` 按 node_count 预留 slots/id_to_slot/texts/text_refs/text_ref_counts/live_slots 与 `children_map`——`with_capacity(count)`；`Cargo.toml` `[profile.release]` 保留 `opt-level=3`+`lto=true` 新增 `codegen-units=1`+`strip=true`（附实测选型注释；`opt-level=s` 暖 +约23%、`z` 暖约 2× 出局，`panic=abort`/`lto=false` 与基线无别已实测排除）；`dist/audit_layout_kernel.wasm` **677,514 B（`f43bf2e2…7c6`）→591,061 B（`40d18bd9…`）→590,910 B（`fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`）**（0 import / 23 exports 与旧产物逐项 identical，ABI 对拍）；`test/layout-l2-own/hygiene.test.mjs` 严格钉 590,910/`fe139014…` 并加 ≤590,910 B 预算断言（opt-level=3/lto=true 与 40ms 门断言原样）。本任务在 `655051a` 工作树 `sha256sum`+`wc -c` 复算一致（590,910 B / `fe139014…a6e`）。
- **R2 畸形帧修复（评审真缺口）**：`register_styles` 在校验前对 wire `count` 直接 reserve——`count=0xFFFFFFFF`（64B 帧）panic trap（`panic=abort` 陷阱化实例）、`count=1_000_000` 先涨 memory 至约 1.3GiB 再返回 PROTOCOL_ERROR；修复为 reserve 前校验 `count ≤ (style_bytes.len().saturating_sub(4))/8`（每记录 8B 头）不满足直接 `Err(PROTOCOL_ERROR)`，新增 Rust 回归 `register_styles_rejects_forged_counts_without_panic_or_huge_reserve`（覆盖 `0xFFFFFFFF` 与 `1_000_000` 畸形帧 + 合法 FULL/DELTA 恢复 + 边界直调，`cargo test` **60/0**；Node 直测两畸形 count 均返回 2 且 memory 1152KB 不变、随后空 FULL 返回 0，旧 wasm 同路径 RuntimeError 复现）。同类复核无缺口：`build_full_session` reserves 与 `touched_records` 经 `step_on_input` 前置校验（`node_count ≤1_000_000` 且 `input ≥ node_count×64`）封顶；decode 路径先 `ByteReader::count()`（≤remaining）后 `with_capacity`。定向 Node（kernel/lk2/layout-l2-own/mountir-kernel/font-shaper-rs/text-l1）402 tests / 399 pass / 0 fail / 3 skipped exit 0。
- **选型计数【代码实证（纯 Node 实测）】**：241 节点 fresh-process 首调 FULL——基线原 wasm 冷 13.4–24.4/17.0–21.5ms 两批、暖中位 1.06–1.98ms、trace 193 函数 codesize 675,272 B；预分配-only（o3）冷 13.9–15.1ms、codesize 677,288 B（预分配不缩代码，收益只在执行路径）；选定 o3+codegen-units=1+strip 冷 13.7–16.2ms（变体连测）/ 最终 dist 13.7–14.7ms、暖 1.17–1.85ms、触达 171 函数 codesize 668,668 B（−1%）；相对基线冷中位约 **−17%**（任务单口径），暖无回归（同负载复测基线暖 1.35–1.93 vs 选定 1.17–1.28）。主机负载跨批漂移 ±30%，收益为同批对照口径【实测】；字节数 −13%（86,604 B）是文件体积收益，冷首调仍被懒 Liftoff 主导（约 14ms），预分配按 M266 上限仅 0.5–1.5ms。**Chrome 159 embedder 未实测【未证实待验】**（M269 浏览器侧 wasm 在 boot 内仅 3.3ms、`wasmInstantiateCallsDuringMountIR=0`，收益不可单独证明，见 §14.48）。残余：`test/mountir-kernel` 旧 677514/`f43bf2e2` 为假 sha fixture（`'f'.repeat(64)` 自洽，中性通过）、`reports/mountir/mountir-results.json` 仍指旧产物（历史报告，owner 重跑时同步，均不在 M267 scope）。

#### C. M268（Tower `9d4de34`，PR #56）normalize 提速（输出等价）与 R2 选项/解码契约恢复【代码实证】

- **落点（R1 3 文件 +327/−87，`f6498b2`；R2 3 文件 +225/−68，`bb1f48a`）**：`air1-loader-adapter.mjs` selected-template 解码（`templateIndices` 给定时跳过全量 N 模板物化）、PALETTE/色常数外提、单遍 node+slot 物化（去二次 wiring 与逐槽 `.some()/.find()` 重扫）、progress 字段 Set 去重、normalize 去无谓 options spread；`template-compiler.mjs` 的 `assertBox`/`assertColor` 已合规时返原数组零拷贝、共享冻结默认色、重复槽检查并入单遍、`internGradient` 改 `Map.get`。**被回退的尝试如实登记**：逗号拼接 gradient key 因 `([1,23],…) vs ([12,3],…)` 碰撞回退 `JSON.stringify(spec)`、sorted-key stringify 因丢嵌套 stop 字段回退。逐字节等价以 canonical sha 钉（R1 12 组：full-scene `2728b273…9c6`、decode `9af5c8fe…e60`、真实 clash tpl0/subset-10/全解码等 goldens 前后 diff IDENTICAL，含 throw 文案）。
- **R2 契约修复（评审 P1 两项）**：P1-1 选项透传——`normalizeAir1Bundle` name-only 快路径放宽曾吞掉 fontSize/maxChars/renderTextNodes 等额外选项，修复为仅当键集 ⊆ {templateIndices,bundleId,names,perTemplate,_diagnosticCounter} 且 `baseOpts===options` 才走快路径，否则恒 `{...baseOpts, name}`（六组真实 clash 选项 sha `dff8f486…`/`f9a1a807…`/`c57070be…`/`b92a11de…`/`d6fe65f8…`/`5078bc61…` 与基线逐一一致，A/B 验证）；P1-2 解码契约——`decodeAir1WithM27` 恢复公开契约（一律全 11 模板按 templateIndex 索引、忽略 `templateIndices` 含 `[99]`/`'0'`/5 均返回全解码 sha），selected-template 工作移入私有路径复用单次 `openTemplateDescriptors` 的 `descriptors[ti]`（subset 全程只校验一次 vs R1 的 1+N 次重校验），错误契约保留（非数组→TypeError `.map is not a function`、越界→读 `desc` TypeError、字符串 `'0'`→OK）；`air1ToLayoutNodes` `[1]`→3 节点、`[0,2]`→15 节点且 `templateCount=11`。确定性回归齿改为 `_diagnosticCounter` 调用计数（tpl0 `{0:1}`、subset-10 不含未选 tpl6），统计型耗时比值测试（min-ratio <0.75）仅辅助（优化 0.53–0.76 vs 基线 0.84–0.97 分布重叠已披露）；负控以新测对 pre-M268 源码 exit 1（9 pass/4 fail）。
- **实测【代码实证（纯 Node 实测）】**：`decodeAir1WithM27` 冷 1.40–3.23→0.48–0.72ms；tpl0 暖中位约 0.39–0.44→0.10–0.16ms、subset-10 暖约 0.46–0.49→0.16–0.21ms（单次校验约 0.12ms，subset-10 省约 10 次）；冷 tpl0 5.2–9.3ms 受 `ir-loader` 首触校验主导仅方向（中位约 6.0 vs 7.3ms）；full-scene 暖中位不变（`normalizeTemplateDescriptor`/`buildGradientSpec` 主导，属 scope 外）。定向 R2 后 `test/mountir*` **118/118 exit 0**（两轮）、m268 文件 13/13 连跑 6 次。**浏览器收益未单独复测【未证实待验】**（M269 组合 `normalizeMs` 2.9/3.2ms 与 M258 3.1/2.6ms 同量级、单样本噪声内，见 §14.48，不得写成 M268 浏览器收益已证）。残余（已登记 finding 不越界修）：`src/ir-loader` 逐次全包重校验的 validate-once 上下文 API 缺失；clash 模板 6 visibility `byteOffset!=0` 全包 throw 为既有钉死行为；共享冻结色数组今后原地变异将大声 TypeError（设计如此）；`assertBox`/`assertColor` 零拷贝别名已在源码注释披露。

### 14.48 M269 本机组合复测与 M264 R2 像素逐字对照、`655051a` 全量复跑与本批文档同步自检

> 本节沿 §14.46–§14.47 惯例单列追加本批收口证据与 M269 survey 数据。所有数字来自本任务落笔时真实命令输出（Tower survey 交卷记录直读、`git log --first-parent`/`git diff --stat`/`sha256sum` 复算、`node --test` TAP 汇总与真实退出码）与已入库源码直读；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：全量/定向测试与 wasm 复算标【代码实证】；M269/M264 浏览器数字标【报告实测·本机非独占参考窗】（产物 gitignored 未入库）；组合 delta 归因标【估算/推断】；正式窗、`windowValid=true` 结论、浏览器内子分段、懒烘触发与逐次子上传计数标【未证实待验】。**M1/M2/M3 仍未整体通过；M1 cold mount ≤20ms 仍未达标。**

#### A. M269 本机参考窗组合复测（wt-269 只读 survey，零提交，HEAD `655051a`）【报告实测·本机非独占参考窗】

- **运行**：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m269-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`（exit 0，35.8s，Playwright 1.65.2/pngjs 7.0.0 经 typora-wt-audit）与 `node tools/m1/visual-evidence-capture.mjs --out-dir out/m269-visual-evidence`（exit 0，6.6s，`allArms=true adapterOk=true blockers=[]`）；两轮均占 1 个 `.team/slots` slot、不持 `.team/chrome.lock`，`finally` rename 释放（`lockExistsAfterRelease=false`）、跑后无活跃槽、无残留 Chrome 进程、`git status` 干净（产物全在 gitignored `audit/out/m269-*`，未写 `reports/`）。环境指纹与 `06` §2.4.2 一致：Windows 11（win32、host `DESKTOP-33US06J`、Node `v24.15.0`）、Chrome `159.0.8154.113` headless、GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`、WebGL 2.0、视口 390×844（DPR1 backing 390×844 / DPR2 780×1688）；内核 wasm **590,910 B `fe139014…a6e`**（M258 为 677,514 B，M269 时点产物 sha 与 committed dist 一致）、FontShaper 120,527 B、字体 `arial.ttf` 只读；窗口旗标全 `false`（`windowValid=false`/`exclusiveWindow=false`/`chromeLockHeld=false`/`formalWindow=false`/`formalM1MilestoneGate=false`）。
- **冷挂载与分段（ms；括号为 M258 基线）**：主跑 `coldSyncMs` DPR1 **43.1**（59.5，−16.4）/ DPR2 **48.9**（54.6，−5.7），保守 `frameMs.max` **48.9**（M258 59.5；`rawRenderOnlyMax=0.5`）；4 次复跑 `syncMs` DPR1 `[41.3, 41.6, 42.6, 49.8]`（M258 `[50.3, 58.2, 59.2, 78.1]`）、DPR2 `[42.9, 43.0, 46.4, 47.6]`（M258 `[52.2, 53.4, 53.5, 58.7]`），离群收敛；`syncTotalMs` 41.6/47.6、`rowT` 最大 67.4、`wallToSettled` 最大 100.5。分段：`normalizeMs` 2.9/3.2（M258 3.1/2.6，单样本噪声内，M268 浏览器收益不可由此单独证明）、`runtimeAndTemplatePrepMs` **6.0/5.9**（M258 14.7/12.3 **含 atlas**）、`mountInstancesMs` **31.4/37.1**（M258 38.8/36.6，仍为最大分段，DPR 间分化提示单样本噪声大）、`glyphAtlasBuildMs` **5.2/4.9**（M258 14.1/11.7）、`glyphAtlasUploadMs` 0.4/0.5（逐格子上传）、`gpuParamUploadMs` 0.8/0.9、`gpuInstanceBufferAllocMs` 0.1（延后分配成立）。**跨轮读法**：M258 prep 计量含 atlas、M269 prep 与 atlas 分开披露，对照须按此表分开读。
- **boot/边界/内核/burst/功能**：`bootPrewarmMs` 首页 DPR1 909.8（module-load 752.0 含 graph 718.1+fetch 33.9、webgl/shader 147.9、wasm 3.3）/ DPR2 138.2，同页复跑约 95–107ms；首页含首次模块图/着色器冷编译，**不可与 M258 首页 405.1 直接比**【估算/推断】；边界双 DPR `evidenceComplete=true`、`boundaryViolations=[]`、`forbiddenPerformed=[]`（boot 期 `mountTree`/`audit_step`/style 编码均 0、`glBufferData` 仅 1 次 32B 静态 quad）。字形披露双 DPR 一致：`initialSubset=11`、initial bake `measureText=11`、`supplemental=0`、`lazyBakeTotal=0`、baked 11/95（本场景仅需 11 字，lazy=0 为真零）；GL 子上传路径【代码实证】（`mountir.mjs` 逐格 scratch+`texSubImage2D`、仅传 pending 格）+ 耗时【报告实测】，results 未落 `texSubImage2DCalls` 总数故逐次计数【未证实待验】。内核冷路径双 DPR `mountTreeCalls=1`/`auditStepCalls=1`(FULL)/`kernelBoxCount=241`/`kernelStatus=0`、tier `l1=88/l2=0/l3=0`、`patchSlots=123` 未回退 L3。600-burst 双 DPR `kernelSteps=0`/`measureText=0`/`l1=1200`、`slotJsMs` K=100 中位 0.026/0.027（bundle 聚合中位 0.028/max 0.044，与 M258 同量级）；`initialBoxes maxAbsDiff=0.0000153px` 双 DPR 与 M258 逐字相同、负控 +1px 被拒、`pageErrors` 全 0、`initialVsUpdated changed` 4750/18314px 与 M258 逐字相同、`prototypeFunctionalAllPass=true`（36 项，M258 为 35 项，新增子集披露项）。
- **像素对照【报告实测·同环境同 runner】**：视觉臂与 M264 R2（§14.47 A）**逐字相同**——`box maxDelta=0.01437` 双 DPR、`rectDiff/onlyRef/onlyAdapt=0`、compared 196、`textMismatches=0/38 pass`；`vsChrome` DPR1 `0.02738/1400/4.5/0.5067`、DPR2 `0.03206/10648/4.5/0.5335`；`irVsOld` 11608/46316、`maxDelta=133`、双臂 settle=true、backing 一致。适配器聚合仍 `box pass=true`、`vsChrome`/`irVsOld fail`（退出码 0 仅表示三臂采全且形状合法）。**判读【代码实证+报告实测】**：M260/M261/M262/M267/M268 组合未引入任何像素或行为变化，既有超限原样保留非本轮回归。组合 delta（保守 59.5→48.9，约 −10.6ms / −17.8%）分摊到 atlas 子集（−8.9/−6.8）与 prep（−8.7/−6.4）等为分段占比【估算/推断】，无同窗 A/B 不得写成单项因果；后续判 delta 应用复跑中位（如 42.1/44.7）而非首样本。用 48.9ms（复跑区间 41.3–49.8）作后续本机优化对照口径；≤20ms 仍约 **2.4×** 未达标。未证实项：①`windowValid=true` 正式窗 ≤20ms 与全场景硬门；②懒烘场景外新字形触发时像素/耗时（本轮 lazy=0 未覆盖）；③`texSubImage2D` 逐次计数落盘；④跨机/远程 Linux 复测；⑤M267 wasm 首调收益在浏览器 boot 口径下是否已消除（本轮 wasm boot 内 3.3ms、mountIR 内调用 0 次，不可单独证明）；⑥浏览器内 `mountInstancesMs` 子分段耗时（M270 在途）。

#### B. 全量纯 Node 复跑（`655051a`，本任务独立实测）

- **命令与结果**：在 `tower-base-20261224 = 655051a` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2` 全量运行（日志重定向 `out/m271-full-test.log` 后取真实退出码）：**tests 3638 / suites 0 / pass 3636 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 169775.4628 / exit 0**。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0`/`AUDIT_RUN_REMOTE_GL_TESTS` 默认关闭的 SSH 远程项）。较 §14.45 在 `4352163` 的 3586/3584/0/2（duration 194500.097）净增 **+52 tests / +52 pass**，fail 维持 0（增量构成与新增顶层 `test()` 精确对账：M261 `fast-style-encode` 3 + M260 6 + M262 subset 8 + M262-r2 5 + M264 capture 16 + M268 13 = **51**，另 `run-mountir-own-rust-bundle.test.mjs` R2 增 44 行含 1 项新顶层 `test()`（12→13）= **52**，与 3586→3638 的独立复跑总数一致；`hygiene.test.mjs` 仅改钉值 5 项不变、m252 两文件仅改断言不变）。`duration_ms` 169775.4628（约 169.8 秒，含本机负载波动，仅作时点记录）。**这是纯 Node 测试套件全绿证据，不得写成 M1/M2/M3 里程碑硬门全过**；其中浏览器路径（M269/M264 参考窗、M255 适配器端到端输入）仍为【未证实待验】，与 §14.48 A 的参考窗限定一致。各 mission 时点定向数（M260 90/90、M261 kernel 62/62、M262 119/119、M264 capture 104/104、M267 402/399/0/3skip、M268 118/118）为其时点口径，本节全量数以 `655051a` 独立复跑为准。

#### C. 本批文档同步自检与未变结论

- 本任务只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.12）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M271 注记、§2.7 与 §2.13 两处现行 wasm 表述同步至 590,910 B/`fe139014…a6e` 并注明历史快照、新增 §2.16）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.46–§14.48）三文件，纯 LF（`git ls-files --eol` 三文件 `i/lf w/lf`、工作树 CR 字节 0、`git diff --check` 干净），未改 `reports/`、未改任何硬门阈值、未启动浏览器。**wasm 表述处置**：历史节/历史报告中的 677,514/`f43bf2e2` 一律保留不回改（`docs/00`/`01`/`04`/`06`/`07`/`DECISIONS`/`11` 历史节与 `reports/` 均属此类）；仅更新描述**当前产物**的表述——`docs/10` §2.7/§2.13/§2.16 已同步新 sha/size 并在新节注明变更；`docs/09` 仅新增 §7.12 记录新值 590,910 B/`fe139014…a6e`，§1–§6（含 §1.5「自有 Rust 布局内核」行）保持 M115/`381131e` 历史快照（677,514 B/`f43bf2e2…7c6`）不回改；本批新建的任何「当前 wasm」表述均用 590,910 B。`audit/AGENTS.md` 与 `audit/README.md` 的现行表述不在 `audit/docs/**` scope 内，另行同步（已在 `docs/09` §7.12 M267 bullet 与 `docs/10` 文首 M271 注记登记）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载/像素（`vsChrome`/`irVsOld` 仍 fail、golden 仍为 dom-mirror 非 official）/GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物、无新入库报告（本批未改任何 `reports/` 文件）。§5.1 M1-1 行与 §5.2 M2 行的结论口径经本批核对不变：M269 本机参考值（48.9ms）与 M264 像素值仅为参考/组件证据，不回改 §5 的「未达标/未测」判定，故本批不改写 §5 历史行，仅以 §14.46–§14.48 追加证据。

---
### 14.49 M270 本机参考窗子分段实测与 M272 validate-once/normalize 快路径、M274 默认 base 钉住证据（`655051a` → `5b03fb6`）

> 本节沿 §14.48 惯例单列追加 M270/M272/M274 三批的证据（M271 已落档 §14.46–§14.48，M275/M276 见 §14.51、M265 见 §14.50）。所有数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、GitHub REST API 只读查询仅输出编号与 SHA、`sha256sum`+`wc -c` 复算 committed wasm、wt-270 gitignored 产物 JSON 直读、已入库源码/测试直读与各 mission 交卷记录）；**本任务为纯文档任务，未启动浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图、API 统计、代码/测试文件直读标【代码实证】；M270 浏览器分段数标【报告实测·本机非独占参考窗】（产物 gitignored 未入库）；跨轮占比与单项归因标【估算/推断】；正式窗结论、浏览器内 M272 收益标【未证实待验】。**M1/M2/M3 仍未整体通过；M1 冷挂载 ≤20ms 仍未达标。**

#### A. M270（Tower `aab9a9a`，PR #61）子分段插桩与首个浏览器内分段表【代码实证 + 报告实测·本机非独占参考窗】

- **落点（7 文件 PR +932/−11；R1 `5e60562`、R2 `a8ea6b6`、R3 `d575d1e`）**：`prototypes/mountir/own-kernel-bridge.mjs`/`own-kernel-session.mjs`/`mountir.mjs`/`text-atlas.mjs` 加 `mountTiming.subSegmentsMs`（`controller`/`bridge`/`glyphAtlas` 三组），`tools/mountir/mountir-bundle.mjs`/`render-report.mjs` 透传与渲染；新增 `test/mountir-kernel/m270-mount-sub-segments.test.mjs`（R3 后 515 行、14 项顶层 `test()`，另含子例）钉字段存在/有限非负/层级合理/不改既有 gate 判定。**R2**（+243/−50）：删 `buildGlyphAtlas` 的 1×1 `getImageData` 探针（`getImageDataMs` 文档化恒 0）、开销估计（2000 次 `performance.now()`）移至 `createMountIRPageApi` boot 窗并按进程缓存、foreign session `runCanonicalFullMs=0`、残差字段显式标注。**R3**（+149/−9）：子段快照冻结（浅拷贝 + unwrap 恢复原描述符）、supplemental atlas bake 单列披露。
- **运行**：`node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m270-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`，wt-270 在 `5e60562`+R2/R3 后树上本机 Windows Chrome `159.0.8154.113` headless + AMD D3D11、视口 390×844、占 1 个 `.team/slots` slot 不持 `chrome.lock`（rename 释放，前后 Chrome 进程 0），产物 `mountir-measurement-bundle.json`（`generatedAt 2026-12-25T14:30:28.069Z`）+ `MOUNTIR-PROTOTYPE-REPORT.md`（标题仍 M243 口径），`windowValid=false`/`formalWindow=false`。内核 wasm 590,910 B `fe139014…a6e`、FontShaper 120,527 B（与 committed dist 一致，本任务复算同值）。
- **主跑与复跑（ms）**：bundle `coldMount.syncMs` DPR1 **54.3** / DPR2 **45.4**，保守 `frameMs.max = max(raw rAF 峰值 0.4/0.5, 两 DPR syncMs) = 54.3`（`syncTotalMs` 字段为 52.9/44.1，勿混用，读法见 `10` §2.17）；复跑 4 次（含主跑）`syncMs` DPR1 `[42.8, 52.9, 53, 53.6]`、DPR2 `[44.1, 51.9, 63.3, 72.9]`。对照 M269（43.1/48.9）：两轮主跑差 +11.2/−3.5ms，复跑区间大面积重叠——**不得判回归**【估算/推断】；保守值仍 ≈2.7× 门值，≤20ms 未达标不变。`bootPrewarmMs` DPR1 483.1 / DPR2 138.0（单列不计入 20ms 门，首页含模块图/着色器冷编译，不可跨轮直比）。
- **子分段表（主跑，ms；DPR1/DPR2）【报告实测】**：外层 `normalizeMs 3.3/2.9`、`runtimeAndTemplatePrepMs 7.0/5.9`（prep 与 atlas 分开计量，口径同 M269）、`mountInstancesMs 41.1/33.4`、`gpuParamUploadMs 1.0/1.4`、`glyphAtlasBuildMs 6.0/5.0`、`glyphAtlasUploadMs 0.5/0.9`、`firstFrameSubmitMs 0.5/0.5`。`controller.totalMs 41.0/33.4`：`drawPlanMount 6.7/5.4`、`expandComponentList 1.0/0.7`、`bridgeLayoutFull 27.5/21.1`（最大子段）、`mirrorSync 0.2/0.3`、`poolSync 5.4/5.7`（含 `applyKernelDrawList 2.8/3.5`）。`bridgeLayoutFull` 内层（`bridge.totalMs 27.3/20.9`）：`toLayoutModel 3.2/2.3`、`describe 0.4/0.3`、`mountTree 23.2/17.9` ⇒ `buildModel 6.7/3.9` + **`runCanonicalFull 15.2/13.0`**（内：`buildFullRecords 1.3/0.8`、`writeStyleBuffer 2.3/1.9`、`writeBuffersToWasm 0.2/0.2`、**`auditStep 9.9/9.1`**）+ `commit(残差) 1.3/1.0` + `sessionOther(残差) 1.5/1.0` + `wrap(_wrapResult SoA→Map) 0.5/0.3` + `clone 0`。glyph：`atlas total 6.0/5.0`（`bake 4.9/3.9`，内 `measureText 4.7/3.6`、`fillText 0.0/0.1`、`getImageDataMs 0/0` 文档化恒值）。冷计数双 DPR `mountTreeCalls=1`/`auditStepCalls=1`/`kernelBoxCount=241`、tier `l1=88`；600-burst `kernelSteps=0`/`measureText=0`/`l1=1200`、`slotJsMs` K=100 中位 0.027/0.024ms；`measureTextDuringMountIR` raw=11（全为 atlas bake）、excluding=0。**判读**：与 M266 纯 Node Liftoff 定位同向——`auditStep` 9.9/9.1ms 是 `runCanonicalFull` 的最大内段（约 65%/70%），但浏览器侧单一主跑无复跑分布、双 DPR 差 0.8ms 已在噪声内，占比精确值标【估算/推断】；`buildModel 6.7/3.9` 的 DPR 分化同为单样本读法。此前「浏览器内子分段无实测」缺口自本批起关闭（口径/残差读法见 `10` §2.17），但正式窗分段结论仍【未证实待验】。

#### B. M272（Tower `9e42d94`，PR #62）validate-once + normalize 快路径【代码实证】

- **落点（5 文件 PR +624/−44；R1 `f1986dc`、R2 `a5fdb6d`、R3 `2ac0c89`）**：`src/ir-loader/load-template.mjs` 新增 `createValidatedContext`（`src/ir-loader/index.mjs:5` 再导出），三入口 `validatePackage`/`openTemplatePackage`/`openTemplateDescriptors` 凭 `{ validatedContext }` 复用一次 `internalValidatePackage` 结果（WeakMap 绑定、无任意输入身份缓存），`VALUE_TYPE_POOL_KEY`/`SEC_NODES` 视图外提、字符串池内联短解码；`src/runtime/templates.mjs` 删逐 descriptor/逐 slot scratch、`compileStatePatch` 双遍 scratch 校验改直接检查（错误文本逐字不变）、`FIELD_TYPE` Set + 普通对象布局表。新增测试 `test/ir-loader/m272-cold-validate.test.mjs`（8 项）+ `test/runtime/m272-normalize-fastpath.test.mjs`（4 项）：真实 clash-royale.air1 + 合成包 canonical sha 前后一致、上下文隔离、错误契约钉值、输入不被变异。
- **R2（仅测试，`a5fdb6d`）**：R1 的逐次计时比值齿（bound 16）经接管实测在本机不可达（post-M272 fresh-process 单次比值 16.1–22.9、pre-M272 23.6–40.4），换批量计时（128 次/样本 min-of-5：pre 38–47、post 21–26，bound 34）——该齿本身对 pre-M272 代码可放行（10/10），已由 R3 结构齿取代，引用 R2 数值时不得写成「计时齿钉死回归」。
- **R3（`2ac0c89`，+173/−81）**：评审 P1——token 路径原忽略 source 参数（可冒充不同字节打开）已收紧：`assertContextSource` 校验 buffer 身份+`byteOffset`+`byteLength` 全等（不一致 `TypeError`，含 null source），`checkContextExpected` 对 `expectedVersion`/`expected*` 按 fresh-open 错误文本复核容器头；runtime 齿换为确定性结构齿（typed-array 构造计数：post-M272 heavy/rich 均 5，pre-M272 heavy 50/rich 15，base `655051a` 同机实测口径）。**残余风险（明示）**：创建后原地篡改源字节在 token 路径不可见（文档 MUST NOT mutate，视图别名源 buffer）；消费者若违反将静默得到旧校验结果——属契约风险非本次回归，fresh open 仍重读字节。浏览器 `normalizeMs` 收益未单独复测【未证实待验】（M270 3.3/2.9 与 M269 2.9/3.2 同量级、单样本噪声内）。

#### C. M274（Tower `a5a3b62`，PR #58）pr-gate 默认 base【代码实证】

- **核查结论**：`tools/pr-gate/pr-bridge.mjs:35` `const DEFAULT_BASE = 'main'`——已由 M208（`f82d504`，merge `a7223a7`）定锚合入，任务单「仍写死 dev」前提经代码直读证伪，本批**未改该常量**。落点 2 文件 +14/−1：`test/pr-gate/pr-bridge.test.mjs` 新增顶层 1 项（`resolveConfig` 默认 `base==='main'`、dry-run 计划 base `main`、显式 `--base dev` 与 `PR_BRIDGE_BASE=dev` 透传不回落），`docs/12` 桥接条目同步「默认目标分支为 `main`，无需显式 `--base main`」。残留 `base=dev` 仅 `docs/09:311,315`、`docs/11:1703` 历史快照（scope 外保留）。硬门/检查逻辑零改动。
- **未变结论**：M1 cold mount ≤20ms 仍未达标（M270 保守 54.3ms、参考窗）；`box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 在 M270 bundle 仍为 `null`、GL 四档与 backdrop `drawMs` 未测；M272 输出/错误契约等价只证纯 Node 层，浏览器收益与正式窗仍【未证实待验】。

### 14.50 M265 远端双跑 runner 与 run5 首轮参考采集裁决（`5b03fb6`，PR #64）

> 本节登记 M2 真游戏双跑首个真浏览器透镜子批次的原始证据与判读边界。所有数字为 wt-265 gitignored 产物直读（`audit/out/m265-m2-dom-p0/m2-dom-p0-results.json` + `M2-DUAL-RUN-REPORT.md` + `raw-traces.json`，run5 日志 `out/m265-r2-run2/run5.log`）与已入库 `tools/m2/`/`test/m2/` 源码直读；**本任务未重跑双跑、未启动任何浏览器**。**证据分层**：代码落点/测试计数标【代码实证】；run5 数值标【报告实测·远端非正式参考窗】；缺陷归因标【代码实证+报告实测】或【估算/推断】并逐项标注；`--ignore-rects` 口径、容差分离、正式窗标【未证实待验】。**M2 仍未整体通过。**

#### A. 落点与纪律【代码实证】

- **R1（`451d41c`，9 文件 +1849）**：新增 `tools/m2/` 8 模块（`run-m2-dual.mjs` 编排、`remote-worker.mjs`、`snapshot.mjs`、`trace-normalize.mjs`、`compare.mjs`、`bundle.mjs`、`bridge-install.mjs`、`trajectories.mjs`；第 9 个模块 `bridge-verdict.mjs` 于 R2 加入，本批终态共 9 模块）+ `test/m2/m2-dual.test.mjs`（R3 后 17 项顶层；R1 的 9 文件 = 8 模块 + 该测试文件）。runner 纪律（源码直读）：永不在本机启浏览器，Chromium 只在 `audit-tencent` 的 `audit-with-browser-lock`（`AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900`）内，经 `ssh -o BatchMode=yes audit-tencent` 别名执行；远端在 `mktemp -d` 临时目录跑、游戏 `site/` 只读拷入、`finally` 清理远端临时目录；输出只写 gitignored `out/m265-m2-dom-p0/`，**永不写 `reports/`**（测试以源码断言钉住 remote-only + lock + cleanup + no-reports-writes 四条）；无 token 打印/落盘。
- **R2（`c74c1a6`，10 文件 +989/−81）**：桥由「声明式守卫描述」升级为**真实页面内安装**（`bridge-install.mjs` 在页面注入 `setAttribute`/`removeAttribute`/`innerHTML`/`dataset`/`classList` 守卫拦截 + 原生 DOM 终写回，含 reentrancy-safe 守卫与同值短路），新增 `bridge-verdict.mjs` 诚实裁决（仅 `installStatus=installed && ok && bridgeStats 非空` 计一致，未安装不计）；新增 `test/m2/bridge-install-fake-dom.test.mjs`（5 项）+ `compare-verdict.test.mjs`（6 项），含 fake-DOM 真实安装、守卫计数、markdown 披露失败步/安装状态/`ignoreRects`/`consoleErrors` 的负控齿。
- **收尾（`86020b0`，+22/−2）**：`resolveGamesRoot` 测试自包含化——临时构造带 `games.json`/`lowpoly.json` 标记的假根并断言解析/报错清单，不再要求同级真实 `games/`（audit-only 独立检出可跑，R3 后 `test/m2` 28/28 exit 0，wt-265 日志直读）。

#### B. run5 运行事实【报告实测·远端非正式参考窗】

- **命令与窗**：`node tools/m2/run-m2-dual.mjs`（默认双游）经 ssh 编排，远端临时目录 `/tmp/m2-dual-y5iMGx`，Chromium `140.0.0.0` headless（`/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome`，Linux x86_64，DPR1）串行跑三臂（native / native-again / bridge-guard），`audit-with-browser-lock` 锁窗 22:41:31–22:48:37 +0800（pid 708298，获取后约 7 分钟），runner `EXIT_CODE:0`。总览（`m2-dom-p0/1`，`ignoreRects=false`）：`games=2`、`totalSteps=35`（clash-royale 15、boxhead 20）、**`bridgeInstalledGames=2`、`bridgePageErrorsTotal=0`、`nativeDeterministicGames=0`、`bridgeMatchedGames=0`**。逐游：两游 `bridgeInstall.status=installed ok=true`；`pageErrors` 三臂均 0；`consoleErrors` clash 三臂 0 / boxhead native 首臂 1、余臂 0；clash 三臂共同失败步 `pause-battle`（`#pause-btn` click 20s 超时），boxhead 无失败步；`flowDeterministic=true`、`flowAgreeing=true`（两游）——**流程层确定且两臂一致，分歧全在快照状态层**。
- **轮次教训（同 worktree 日志留档）**：run2 因 R2 新增文件未进远端打包清单以 `ERR_MODULE_NOT_FOUND (bridge-verdict.mjs)` exit 1 失败（同进程由 run3–run5 修正后收口）；引用 run5 为首个完整轮次，前序失败不得计入结果统计，亦不得删除其日志证据链。

#### C. 差异清单与归因【代码实证+报告实测】

- **clash-royale（agreementDiffs 16 / determinismDiffs 16）**：① `attrs.style` 的 `--detail-rarity`——steps 1–4 桥臂**缺失**（`expected:"--detail-rarity:#7fa8c9" actual:null reason:"missing-in-actual"`），steps 5–14 桥臂**重序列化**（`actual:"--detail-rarity: #7fa8c9;"`，多空格 + 尾分号；共 **4 缺失 + 10 重序列化**——`agreementDiffs 16` 只是 `tools/m2/compare.mjs` 的 `maxDiffs=16` 截断视图（4 step-0 几何 + steps 1–12 的 12 条 rarity 撑满上限），steps 13–14 的两条重序列化被截断未入清单；对 `raw-traces.json` 直读确认 bridge-guard steps 5–14（含 13/14）均带 `--detail-rarity: #7fa8c9;` 而 native/native-again 为 `--detail-rarity:#7fa8c9`，与 M265 R3 以 `ignoreRects=true` 复算的 14 条 rarity 口径一致）；native 二遍无此项（不在 determinismDiffs），故为**桥守卫对 CSS 自定义属性 style 写的真实行为差**（写入被拦截/规范化路径与原生 `setAttribute('style',…)`/`cssText` 终值不一致），判【真实缺陷】，须修桥的 style 写路径后重跑，不得以归一化掩盖。② 几何漂移：step0 `rect.y` native 二遍 247.31→247.35、桥臂 247.36（0.04–0.05px）；step13/14 另有 0.01–0.29px 差（determinismDiffs 含 x 向 0.01–0.10px）——native 自身二遍即不确定，量级为亚像素布局/字体度量时序噪声【估算/推断】，但严格口径（`ignoreRects=false`）下计为不一致，本批未做容差分离实验。③ `pause-battle` 三臂同超时为轨迹/页面时序问题（原生臂同现），非桥引入【报告实测】。
- **boxhead（agreementDiffs 7 / determinismDiffs 7，两清单同项）**：step13 `aim-move` 的 `hudState.timeText 00:01≠00:00`、`zombiesText 1≠0`（及同值文本节点两处）——video/计时驱动的墙钟状态在三臂间不同步，native 二遍与桥臂同向同首分歧步，判**墙钟噪声主导**【报告实测】；step17 `attrs.class "hints hide"≠"hints"`（`hide` token 缺失）为计时驱动提示隐藏的时序差【估算/推断】。本游无几何项、步骤全 ok，但严格快照口径下仍判不一致。
- **裁决边界**：`bridgeInstalled 2/2` + `pageErrors 0` 只证守卫真实安装且未产页面错误【实测】；`0/2` 一致证首轮**未通过 M2 参考口径**（更未触正式硬门）。修复序建议：① 修 `--detail-rarity` style 写路径（真实缺陷优先）；② 为几何项设独立容差口径单独计数、为墙钟探针（boxhead `timeText`/`zombiesText` 类计时状态）设剔除/对齐规则并在报告分列——两项分离前不得以「大体一致」改写本轮裁决；③ 以 `--ignore-rects` 复跑留对照行。以上三项均为【未证实待验】（本批未跑），事件派发仍走宿主原生路径（组件级语义由 `tools/dom-p0-verify` 覆盖），非正式计时窗、不测 `frameMs`、浏览器为远端 Chromium 140（非 `06` §2.4.2 本机 Chrome 159 正式环境）。

### 14.51 M275 wx shim/build 链、M276 wx 证据刷新、PR #57–#64 与 `5b03fb6` 全量复跑及 wasm 旧值处置

> 本节登记 M3 静态层双批（M275 shim 链 + M276 证据刷新）、M271 同批公开轨 PR #57–#64 对账、本任务在 `5b03fb6` 的全量复跑与 docs wasm 旧值处置。报告数字为 M276 工具正式重生成产物直读（已随 PR #59 入库，本批 docs 任务未再重生成、未手改）；**证据分层**：代码/报告直读标【代码实证】；本任务测试数标【代码实证（纯 Node 实测）】并注明时点；套件全绿标【代码实证】但限定为纯 Node 证据；微信运行时/正式窗结论标【未证实待验】。**M3 仍未整体通过；wx 硬门阈值零放宽。**

#### A. M275（Tower `f067eb0`，PR #63）wx-env shim + wx-entry + wx-build【代码实证】

- **落点（8 文件 +2811/−0；R1 `52b6668`、评审修复 R1 `d1b1ac2`、R2 `043fea9`）**：`src/platform/wx/wx-env.mjs`（PR tip 1163 行；R1 时点 `52b6668` 为 1135 行，`audit-wx-env/1`、`L1-static-host-shim`）、`wx-entry.mjs`、`index.mjs`；`tools/wx-build/build-wx.mjs`（PR tip 531 行，R1 时点 385 行；`WX_BUILD_MARKER_FILE='wx-build.marker.json'`）；`test/platform-wx/{wx-env,wx-entry,wx-build}.test.mjs` + `helpers.mjs`。**API 面实测枚举**（Node 直读冻结常量）：`WX_ENV_IMPLEMENTED_APIS.length=27`（系统信息/胶囊/canvas/image/offscreen/FS/loadSubpackage/preload/loadFont/文本行高/rAF + touch/resize/show-hide/生命周期 + `__audit_*` 审计钩子，均有真实行为非零 stub）、`WX_ENV_UNSUPPORTED_APIS.length=89`（含 login/storage/request/audio/video/AR/定位等，一律 `WX_SHIM_UNSUPPORTED_API` fail-closed）。JSVM 纪律：shim 无 `eval(`/`new Function`【代码实证：源码直读】，Canvas 2d 度量为文档化近似（无真实字体整形，不得作像素/行高真机证据）。
- **评审轮次**：R1 修 P2 六项（launcher App()→mini-game IIFE 调 `wx.loadSubpackage` + vm 沙箱形态测试；`appendFile` packageFiles 只读守卫；`saveFile` fail-closed 双码；AIR1 全量先校验后写入；重建清 outDir；unsupported 89 计数订正）+ 次要项（async FS 错误通道、部分 resize 合并、`--templates` 缺目录 exit 2、模式互斥、token 一致性等）。R2 修破坏性清理（`planWxBuild` 拒 cwd/根/祖先/输入目录、未标记非空拒写、`--force` 只刷已知生成项），负控测试覆盖 `--out .`/`..`/根/含模板/未标记/`--force` 保留未知文件七路，同目录合法重建通过。M275 时点定向（wt-275 日志）：`test/platform-wx` 29/29（R1 后 41/41）；三目录合并跑 `test/platform-wx`（41）+ `test/wx-package-gate`（M275 时点 57）+ `test/wx-ir-audit`（49）= **147/147**（wt-275 `out/m275-r2-directed3.log`；147 是三目录合计数，不是 package-gate+ir-audit 两目录之和）；M275 终审（R3）三目录跑在 platform-wx 增长至 45 后为 **151/151**（package-gate 57 + ir-audit 49 构成不变）；冒烟包过 `check-wx-package`（主包/总包/分包字节门 PASS，日志明示 `L1-static bytes only; L3/L4 not verified`）。
- **证据边界**：shim 为纯 Node 宿主模拟，层级恒 `L1-static-host-shim`——**不证明** JSVM 禁 eval 兼容真机表现、GL/字体/行高真机形态、开发者工具导入与提审包形态；不得冒充 L1-mock wx-smoke 结果，更不得冒充 L3 模拟器/L4 真机。解 BLK-WXSTUB-01 的「无自有 shim/入口」缺口，运行时验收缺口不变。

#### B. M276（Tower `8d116be`，PR #59）证据刷新与真合集静态门【代码实证（报告由工具重生成直读）】

- **落点（10 文件 +2327/−86；R1 `f5ecffa`、R2 `b1821b1`）**：`tools/wx-evidence-prep/{check-wx-evidence,evidence-report}.mjs` + `tools/wx-package-gate/run-matrix.mjs`；两份入库报告经工具重生成（`wx-evidence-checklist` schema 升至 `wx-evidence-prep/2`，`generatedAt 2026-12-25T14:29:32.935Z`；矩阵 `wx-package-matrix/2`）；测试 `evidence-report.test.mjs` 同步 /2 钉值（无新增顶层）、新增 `test/wx-evidence-prep/m276-evidence-refresh.test.mjs`（7 项）+ `test/wx-package-gate/m276-matrix-template.test.mjs`（3 项）。
- **清单刷新读数**：四层矩阵 L1-mock=`not-executed`、L2-H5=`not-executed`、L3=`pending-simulator-verify`、L4=`pending-real-device-verify`；缺口 12 条 = L4 待验 7（`EV-SYS-01`/`EV-CAP-01`/`EV-WEBGL2-01`/`EV-TEXT-01`/`EV-JSVM-01`/`EV-IMG-01`/`EV-GLSTATE-01`）+ L3 待验 3（`EV-CANVAS2D-01`/`EV-WASM-01`/`EV-FONT-01`）+ L1 静态已覆盖 2（`EV-PKG-01`/`EV-H5-01`，仍需 L3/L4 实测）；胶囊重叠候选 5 项（5 款）。**真合集静态门（`L1-static-bytes`，`realCollectionStaticGate`）**：来源 minigame-1 按 `game.json subpackages` 归属实测，主包 **1,771,423 B**、总包 **3,773,660 B**、9 分包逐项 PASS（boxhead 369,258 / brick-breaker 103,360 / clash-royale 555,234 / crossy-road 111,549 / flippy-knife 157,443 / fruit-ninja 94,232 / metro-dash 77,057 / random-dice 475,020 / sheep-sheep 59,084），整体静态门 PASS 仅限 `L1-static-bytes`。**9 款 Web site 试算（`L1-static-web-site-trial`，矩阵分开记录）**：measured=9 PASS=9 FAIL=0（clash-royale 2,599,932 B 最大、random-dice 1,446,098、boxhead 1,682,313、flippy-knife 1,328,617、crossy-road 1,305,859、metro-dash 1,187,739、sheep-sheep 1,160,750、brick-breaker 188,656、fruit-ninja 175,079）；`switch-lab` 5,385,453 B FAIL（工具页、默认不进合集，矩阵单列）。
- **空模板与 R2**：矩阵内嵌 `wx-m3-gonogo-template/1`（9 款 × 检查项恒 `pending/unverified`，`evidencePolicy` 明示不升级结论）；R2 使真合集门在 manifest 缺失/`artifactKind` 非 `wx-manifest-attributed` 时 fail-closed（CLI exit 2），来源后缀随实际 `artifactKind`，报告数字重生成不变。硬阈值未动（主包 ≤4 MiB / 总包 ≤30 MiB / 独立分包 ≤4 MiB）。**M276 时点定向（R2 评审三目录跑）**：`node --test test/wx-evidence-prep/*.test.mjs test/wx-package-gate/*.test.mjs test/wx-ir-audit/*.test.mjs --test-concurrency=1` **160/160 pass / 0 fail / exit 0**（本节 R2 复核在当前 `5b03fb6` 树以同一命令独立复跑 **tests 160 / pass 160 / fail 0 / skipped 0 / exit 0**，`duration_ms 27165.7101`，日志 `out/m280r2-m276-160.log` gitignored）。**M280 自己的合并 glob 跑（口径不同，勿与上行混同）**：`test/wx-evidence-prep/*.test.mjs` + `test/wx-package-gate/*.test.mjs` + `test/platform-wx/*.test.mjs` 以 glob 展开运行 **156/156 pass / 0 fail / exit 0**（`duration_ms 9062.1062`；误以目录名传参的首次尝试因 Windows 模块解析失败 exit 1 并已废弃该次结果，不计入证据，正确形态见 `10` §2.17 测试节）——156 是 M280 以 platform-wx 替换 wx-ir-audit、wx-package-gate 已含后续批次增长后的当前树合并数，不是 M276 时点数。

#### C. PR #57–#64 与 M159 同步、Tower 头对账【API 实证】

- GitHub REST API 只读实查（本任务 2026-12-25 23:0x +0800，仅输出编号/SHA/状态）：#57 M271 `6d05cb4e…`（3 files +122/−2，`14:20:51Z`）、#58 M274 `0628e2bc…`（2/+14/−1）、#59 M276 `b7dd215f…`（10/+2327/−86）、#60 M159 同步 `21ddeb76…`（3/+377/−76）、#61 M270 `5904556e…`（7/+932/−11）、#62 M272 `ebde4372…`（5/+624/−44）、#63 M275 `eeef2ac1…`（8/+2811/−0）、#64 M265 `d1775796…`（12/+2777/−0）——八 PR 全部 `closed`、`merged=true`、`base=main`，合入窗 `14:20:51Z–15:02:01Z`。远端 `Fzcpp/audit` `main` HEAD = **`d17757966089…`**（与任务单内层基点一致），open PR 0。
- **M159 同步性质**：#60 标题 `chore(sync): port M159 css-state-compiler fixes from tower-base to mai…（n）` 为 Tower→main 移植同步；M159 四提交（R1 `df5d554`、R2 `8303083`、R4 `b648818`、R5 `8b2b5bf`）经 `merge-base --is-ancestor` 实测均为 `5b03fb6` 祖先（Tower 轨既有合入），#60 不构成功能增量记账；两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】。

#### D. 全量复跑（`5b03fb6`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与结果**：在 `tower-base-20261224 = 5b03fb6` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2` 全量运行（日志重定向 `out/m280-full-test.log` 后取真实退出码）：**tests 3749 / suites 0 / pass 3747 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 205646.5283 / exit 0**。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1` 的 SSH DOM P0 重跑、`AUDIT_RUN_REMOTE_GL_TESTS=1` 的远端 GL 验证，默认关闭）。较 §14.48 在 `655051a` 的 3638/3636/0/2（duration 169775.4628）净增 **+111 tests / +111 pass**，fail 维持 0。增量对账（`git diff 655051a..5b03fb6 -- audit/test/` 新增行 `test(` 计数 112、删行 0；112 中含 2 处 `.test(src)` 字符串字面量——`test/m2/m2-dual.test.mjs`（grep 18 vs 顶层 17）与 `test/mountir-kernel/m270-mount-sub-segments.test.mjs:70`（grep 15 vs 顶层 14），112−2=110 顶层新增；净增 +111 = 110 + 1 dynamic/subtest 计数差（全树静态 `^test(` 3529→3639 同为 +110），非字面量所致）：M270 子段 14 + M272 validate 8 + M272 normalize 4 + M275 三文件 23+8+14=45 + M276 refresh 7 + M276 template 3 + M265 三文件 17+5+6=28 + M274 pr-bridge 1 = **110**，另 `evidence-report.test.mjs` 仅改钉值（schema /1→/2、CLI 参数形状，顶层数不变）——以独立复跑总数 3638→3749 的 +111 为准（静态顶层对账 110 + 1 dynamic/subtest = 111）。`duration_ms` 205646.5283（约 205.6 秒，本机负载波动仅作时点记录）。**这是纯 Node 测试套件全绿证据，不得写成 M1/M2/M3 里程碑硬门全过**；M270/M265 浏览器路径恒为参考窗限定，与 §14.49/§14.50 一致。各 mission 时点定向数（M270 14 项文件、M272 8+4 且 R2 三目录评审跑 `ir-loader + runtime + lk2` 150/150、M275 两轮 29/41 与三目录合并 147 及终审 151、M265 R3 28/28、M276 本节 B 的时点三目录 160；§14.51 B 中 156/156 为 M280 自己的合并 glob 跑、非 M276 时点数）为其时点口径，本节全量数以 `5b03fb6` 独立复跑为准。

#### E. 资产计数、wasm 旧值处置与未变结论

- **资产计数（`5b03fb6` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（较 `655051a` 新增 `platform/wx/` 一目录 3 文件，余为既有目录内增改）、`tools/` **35 个目录**（新增 `m2/`、`wx-build/`）、`reports/` **23 个目录**（无新目录；M276 重生成既有两份报告）、`test/` **75 个测试子目录** + `smoke.test.mjs`（新增 `m2/`、`platform-wx/`；`ir-loader`/`runtime`/`mountir-kernel`/`wx-evidence-prep`/`wx-package-gate`/`pr-gate` 均既有目录加文件）、`prototypes/` 4 个目录、`docs/` 14 篇。committed wasm 本批未改：`audit_layout_kernel.wasm` **590,910 B** sha256 `fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`（本任务 `sha256sum` 复算一致，`test/layout-l2-own/hygiene.test.mjs` 钉值且全量绿）、`audit_font_shaper.wasm` **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`。
- **wasm 旧值处置（本任务 task 4 的核查结论）**：全仓直读确认——`docs/09`/`10`/`11` 中 677,514 B/`f43bf2e2…` 残留**全部位于历史时点节**（M71/M78/M90/M115–M269 各批快照与 §14.46 自述的「历史值保留」说明），描述**当前产物**的表述已在本批及此前批次统一为 590,910 B/`fe139014…`（`10` §2.7/§2.13/§2.16/本节 §2.17 与文首 M280 注记、`09` §7.12/§7.13、`11` §14.47 起）。按「旧快照留档、新节更新」惯例**不回改历史节数字**，亦不把历史值冒充现行值；本任务新增的任何「当前 wasm」表述均用 590,910 B。`audit/AGENTS.md` 与 `audit/README.md` 仍有现行表述停留在旧值（§2A 表 677,514 B 等），但二者不在 `audit/docs/**` scope 内（M271 §7.12 已登记待同步），本任务仅登记为 follow-up，不越界修改。FontShaper 历史 105,858 B 同理为时点快照、当前 120,527 B。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.13）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M280 基点注记、新增 §2.17）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.49–§14.51）三文件，纯 LF（自检见交卷记录：`git ls-files --eol` 与 CR 字节扫描、`git diff --check`），未改 `reports/`、未改任何硬门阈值、未启动浏览器、未跑全量之外的重型命令（定向 wx 合并 156 例与全量同批日志均落 gitignored `out/`）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载/像素/GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100% 与 IR 臂 9 款 `pageerror=0`、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物（M276 的两份 wx 报告为 L1 静态层在库报告，不属 M1 正式门报告）。§5 的历史判定行经本批核对不变：M270 分段、M265 双跑、M275/M276 静态层均为参考/组件证据，不回改 §5「未达标/未通过」判定。

### 14.52 M277/M278/M279 冷路径优化、M282 本机参考窗复测与 M279 懒烘真浏览器验证证据（`5b03fb6` → `944bce3`，M282 survey 于 `e0de42d`）

> 本节登记 M277（own-kernel JS 冷路径）、M278（drawPlan 冷挂载）、M279（atlas 烘焙成本）三批纯 Node 优化的落点与 R 轮修复、以及 M282 只读 survey 在 `e0de42d` 本机非独占参考窗的组合复测（含 M279 懒烘真路径触发）。所有数字来自已入库源码/测试直读、各 mission 交卷/评审记录与 wt-282 gitignored 产物直读；**本任务（M284）为纯文档任务，未重跑浏览器、未手改任何 `reports/` JSON、未改任何硬门阈值**（M282 本身亦为零提交 survey）。**证据分层**：代码落点/测试计数标【代码实证】；M282 浏览器数标【报告实测·本机非独占参考窗】（产物 gitignored 未入库）；纯 Node before/after 标【代码实证（纯 Node 实测·同机）】并注明负载窗；跨轮归因标【估算/推断】；正式窗结论标【未证实待验】。**M1/M2/M3 仍未整体通过；M1 冷挂载 ≤20ms 仍未达标。**

#### A. M277（Tower `c78bc3a`，PR #65）own-kernel JS 冷路径【代码实证】

- **落点（3 文件 PR +517/−117；R1 `7028a77`、R2 `93be016`）**：`prototypes/mountir/own-kernel-session.mjs`（`parseFixedPxWidth` char-code 扫描 + `FIXED_WIDTH_CACHE` cap 4096、`isModelNodeStyleL1Eligible` 无分配、`.find` 改循环、`applyKernelDrawList` 外提）、`own-kernel-bridge.mjs`（`kebabToCamelString` 缓存 cap 4096、`isRemSuffixed` 复用、`makeTextBundleForNode` 热内分离、`siblingIndex` 内联、冻结空 options）；新增 `test/mountir-kernel/m277-cold-path-equality.test.mjs`（9 项顶层：27 组宽度解析等价、L1 门槛等价、kebab/rem 等价、空文本跳过、任意可迭代 `advances`、双挂盒/计数逐字节一致）。**R2**（评审 P2 两项，`93be016`）：恢复任意可迭代 `advances`（仅 `typeof length==='number'` 走索引快路径，Set/generator 走 `Array.from`；旧实现 `[NaN]` 失败消除、Array/TypedArray 输出不变）+ expand 首槽/L1 测试牙齿（last-slot 扫描必红）；R2 后定向 `test/mountir-kernel` **140/140 exit 0**。各批回执引用的评审期 SHA 经核不在当前 HEAD 祖先链，当前树等价提交为 `7028a77`+`93be016`（本节只引当前树 SHA）。
- **before/after（纯 Node 同脚本换文件 A/B，本机负载窗中位；冷=fresh process 首挂 3 次中位，暖=同页 3 次预热后 7 次中位）**：接管轮冷总 48.61→44.80ms（−7.8%）、`bridgeLayoutFull` 33.88→31.30（−7.6%）、`buildModel` 4.68→4.11（−12.1%）、`canonical` 22.18→21.01（−5.3%；内 `auditStep` 16.25→14.93 为 wasm 同体跨窗波动【估算/推断】，本体未改）、`toLayoutModel` −13.9%、`describe` −18.2%、`expandComponentList` −19.9%、`drawPlanMount` −6.6%；暖中位总 5.03→3.95ms（−22%）。前一位工人冷测（37.07→57.57ms）为负载/GC 尖峰污染窗，不作回归信号（已在回执披露）。**浏览器收益在 M277 时点未单独复测【未证实待验】**，由 §14.52 D 的 M282 组合对照覆盖。残余：两缓存 cap 4096 只停插入不淘汰（正确性无关、内存有界，评审已确认）。

#### B. M278（Tower `e0de42d`，PR #68）drawPlan 冷挂载【代码实证】

- **落点（2 文件 PR +521/−63；R1 `8ae4514`、R2 `0b74ca0`）**：`prototypes/mountir/draw-plan.mjs` —— legacy 挂载经既有 `write*InstanceAt` 直写池槽（消除每槽 52-float 临时 `Float32Array` 分配+拷贝，全场景 333 槽）、文本节点 geometry 每组件只算一次并缓存供绑定复用、visibility 绑定改扁平扫描（此前每槽 `indexOf` + 双重循环）、`_syncOrderAndSegments` 改组件顺序单趟扫描（删两张逐槽 Map 与每段 `makeBatchKey` 全量校验，`scissorRect` 保持 last-wins）、`mount()` 增量维护 `_order`；新增 `test/mountir-kernel/m278-drawplan-cold.test.mjs`（现 7 项：双挂池字节逐字节相等、defer 契约、333 次 `_addPoolSlot(null)` claim 牙齿、geometry/AUX0 一致、`_order` 连续性、容量/溢出语义）。**R2**（评审 P2 两项，`0b74ca0`）：`_order` 增量 push 移至组件块末尾（`initial-overrides` 全成功后与 `components.push` 同处，失败 `mount()` 不留孤儿槽）且 `_syncOrderAndSegments` 改从 `components.poolSlots` 派生 packed order（`_order`/`pool.order`/`drawSegments` 不可能分叉）；测试改为与 `packFillInstance`/`packRingInstance`/`packGradientInstance`/`buildGlyphInstance` 逐字节对拍并补 AUX0 glyph 索引断言。R2 后定向 `test/mountir` + `test/mountir-kernel` **159/159 exit 0**（R2 新增用例 158→159）。
- **before/after（纯 Node）**：fresh-process 冷中位 legacy 19.87ms（R1 工人基线，7 次）→14.79ms（−26%）；独立评审同口径 5 次交替复现 legacy **28.73→16.82ms（约 −41%）**——两组基线绝对值不同（负载窗不同），**只引用同批 A/B 的相对差、不得跨批拼绝对值**。暖中位持平（旧 2.47ms vs 新 2.41ms，评审口径），**不宣称 warm 收益**；defer 路径未改打包，−20% 量级属噪声不宣称。浏览器侧收益 M278 时点为同比例外推【估算/推断】，M282 实测 `drawPlanMount` 6.7/5.4→5.4/5.3ms（§14.52 D）。残余（评审非阻断，已验证与旧实现逐字节等价）：scissor 注释自相矛盾、`_textGeometryByNode` 挂载后几何引用残留、progress `localRect` 别名共享，留后续清理。

#### C. M279（Tower `934e120`，PR #66）atlas configure-once/去重 + R2 懒烘真 bug 修复【代码实证】

- **剖析结论（fake-DOM 纯 Node）**：`bakeGlyphsIntoAtlas` 原已每批只设一次 `ctx.font`（非每字形）；可删成本为 ① 每批无条件重配 ctx（100 次同 ctx 烘焙→100 次 font 设置，优化后 1 次）、② 无 `segmentsOut` 时仍每字形 2 次 `perfNow`、③ 批内重复码点无 `bakedSlots` 时重复度量/绘制、④ `uploadGlyphCellsToRenderer` 每懒烘新建 scratch canvas+ctx。每字形约 0.43ms 的浏览器 `measureText` 本体与冷字体解析一致【未证实待验】（fake-DOM 不可证），逐字形批量度量因记账契约（恰一 `measureText`/已烘字形）与比例 advance 不可逐位拆分被否决。落点（3 文件 PR +562/−16；R1 `0e05356`、R2 `0d28dbd`）：`text-atlas.mjs` pending 先行收集（越界/已烘/批内重复跳过）、空 pending 提前返回零触碰、`configureAtlasContext` 每 ctx 至多一次（回读校验、扰动态恰重配一次）、无 segments 时零 `perfNow`；`mountir.mjs` scratch canvas+ctx 模块级复用。`advance`/UV/`fillText` 坐标/`bakedSlots`/度量记账与旧实现逐位一致，M252 boot 边界（`buildGlyphAtlas` 恰一 call site、`getImageData` 零调用）不变。新增/扩展 `test/mountir-kernel/m279-atlas-bake.test.mjs`（8 项）。fake-DOM 同口径 bench（2000×11 字形）：segments-off 45.38→24.21ms（−47%）、font 设置 2000→1、no-op 烘焙 font 设置 1→0；segments-on 单次冷跑 45.0 vs 70.8 抖动大不宣称。R1 后定向 `test/mountir-kernel` 137/137（本批 mountir-kernel 子集口径）。
- **R2（评审 P1 + P2×2，`0d28dbd`）真 bug 与修复**：R1 把 scratch 创建移入 `if(!glyphCellScratch){ const scratch = … }` 后循环仍引用块作用域 `scratch`，`texSubImage2D` 抛 `ReferenceError` 被 catch 吞掉→懒烘子上传恒失败、GL 滞留 TEXTURE1、`pendingUploadSlots` 永不清除。修复：子上传传 `glyphCellScratch.canvas`（内层 ctx 改名 `scratchCtx`）、`prevActive` 提升至函数作用域并在 `finally` 中恢复调用方激活单元（守卫 `undefined` + 内层 try/catch）。新增 2 项非 headless fake-GL 测试：成功路径经公开 `ensureGlyphsForText` 断言恰 1 次 `texSubImage2D`（TEXTURE_2D/0/origin/RGBA/UNSIGNED_BYTE/scratch 源）+ 激活单元恢复 + pending 清除 + scratch 跨次复用；失败路径投掷后 pending 保留且激活单元恢复、重试成功清除；**还原到 R1 代码 2 项全红（6 pass/2 fail）有牙**。P2-2 更正 configure-once 注释（删除「scratch 共享 atlas ctx」失真声明，注明真浏览器 font getter 序列化差异时守卫退化为每批重配、正确性不受影响）。R2 后定向 `test/mountir-kernel` 139/139 exit 0（首跑 138/139 的唯一失败为 m250 时序抖动，单独复跑 7/7 转绿——宿主负载脆弱性、非本批回归，如实登记）。

#### D. M282（只读 survey，HEAD `e0de42d`）本机参考窗组合复测 + M279 懒烘真触发【报告实测·本机非独占参考窗】

- **运行**：wt-282 在 `e0de42d` 树上以确定性 slot（不持 `chrome.lock`，rename 释放、跑后 `chrome.lock` 不存在、Chrome 进程 0、git status 干净）跑 `node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m282-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`（exit 0）与 `node tools/m1/visual-evidence-capture.mjs --out-dir out/m282-visual-evidence`（exit 0）；环境 Windows Chrome `159.0.8154.113` headless + AMD D3D11、视口 390×844、内核 wasm 590,910 B `fe139014…a6e` / FontShaper 120,527 B 与 committed dist 一致；`windowValid=false`/`formalWindow=false`。产物在 gitignored `audit/out/m282-*`（未入库、不可手改）。
- **冷挂载与子段（主跑，ms；DPR1/DPR2）**：`coldSyncMs` **48.1/47.4**（M270 54.3/45.4、M269 43.1/48.9；保守 `frameMs.max` 54.3→**48.1**）；4 次复跑（含主跑）`syncMs` DPR1 `[44.5,44.5,46.5,68.5]` 中位 **46.5**、DPR2 `[45,45.9,47.4,47.6]` 中位 **47.4**（上二「中位」为 M282 原报告标注，按同句 4 样本算术中位为 45.5/46.65）（较 M270 R2 中位双 DPR 均降；较 M269 中位 42.1/44.7 小升——方向判定以中位为准、单样本差标【估算/推断】）。外层：`normalizeMs` 2.8/3.0（M270 2.8/4.0）、`runtimeAndTemplatePrepMs` 6.6/6.1、`mountInstancesMs` 35.6/35.3、`glyphAtlasBuildMs` 5.8/5.1、`glyphAtlasUploadMs` 0.6/0.5、`gpuParamUploadMs` 1.0/1.0、`bootPrewarmMs` 974.4/173.7（单列不计门，首页含模块图/着色器冷编译、不可跨轮直比）。`controller` 内：`drawPlanMount` **5.4/5.3**（M270 6.7/5.4）、`expandComponentList` 0.9/0.9、**`bridgeLayoutFull` 22.5/22.9**（M270 27.5/21.1；DPR1 −5.0、DPR2 +1.8，DPR 间分化在噪声内）、`mirrorSync` 0.2/0.2、`poolSync` 6.3/5.9（M270 5.4/5.7，微升噪声内；内 `applyKernelDrawList` 3.2/3.3）。`bridge` 内层：`toLayoutModel` 2.9/2.5、`describe` 0.4/0.2、`mountTree` 18.6/19.7（`buildModel` 4.3/4.6 vs M270 6.7/3.9、**`runCanonicalFull` 13.2/13.8** vs 15.2/13.0，内 `buildFullRecords` 0.8/1.0、`writeStyleBuffer` 2.0/2.1、`auditStep` **9.2/9.4** vs 9.9/9.1——wasm 本体未改、持平在噪声内；`commit(残差)` 1.1/1.3、`sessionOther(残差)` 1.0/0.9）、`wrap` 0.3/0.4、`clone` 0。glyph：`atlas total` 5.8/5.1（`bake` 4.7/4.3，内 `measureText` 4.3/4.1、`getImageDataMs` 0 文档化恒值；子集 11/95 字、lazy（冷挂载页）=0、supplemental=0）。冷计数双 DPR `mountTreeCalls=1`/`auditStepCalls=1`（FULL）/`kernelBoxCount=241`、tier `l1=88`；600-burst `kernelSteps=0`/`measureText=0`/`l1=1200`、`slotJsMs` K=100 中位 0.029/0.027ms；`prototypeFunctionalAllPass=true`（36 项）。组合判读：对 M270 R2 方向为温和改善（`bridge`/`buildModel`/`drawPlan`/`normalize` 下降、`poolSync` 微升、`auditStep`/`atlas` 持平），但 DPR 间单点噪声（±数 ms）大于多数单项 delta，**单项归因标【估算/推断】**；保守 48.1ms 仍 ≈2.4× 门值，≤20ms 未达标不变。最大残余分段仍为 `bridgeLayoutFull`（含 `auditStep` Liftoff 与 `buildModel`）与 `poolSync`。
- **M279 懒烘真触发验证**：real-AIR1 场景（6288B/15 sections/11 templates）经 `updateSlot(comp,'TextSlot_0','7')` 与 `updateSlot(comp,'TextSlot_1','12')` 触发新字形懒烘（冷首挂子集仅 `{'0'}` 1 字）：`glyphAtlasLazyBakeMeasureTextCallsDelta=3`（`7`+`1`+`2`）、会计残差 `measureTextDeltaDuringMountAndUpdates=0`、`glyphAtlasAccountingConsistent=true`、四项更新 tier=1、`boxesOk=true`、`maxAbsDiffPx=0`、`pageErrors=[]`（双 DPR 完全一致）。代码路径【代码实证】：`prototypes/mountir/mountir.mjs:553` `flushPendingGlyphUploads` 与 `:1204` `updateSlot`、`tools/mountir/run-mountir.mjs:967-974` 写 `7`/`12`。结论：M279-R2 的 scratch 作用域与激活单元恢复修复在真浏览器懒烘路径上成立（无 pageError、盒正确、残差 0）；**逐次 `texSubImage2DCalls` 总数仍未落 results JSON**（grep=0；子上传代码路径为【代码实证】、逐次计数【未证实待验】，建议给 runner 补落计数键，记为 follow-up）。本轮 headless=true 且仅 3 新字形、headless 时 `flushPendingGlyphUploads` 跳过 GL 子上传——像素正确性由 `boxesOk` 与会计残差间接证明，非 headless 真机路径像素未直测【未证实待验】。
- **像素三臂（与 M264 R2 全精度逐字相同）**：`box maxDelta=0.014373779296875` 双 DPR、`rectDiff/onlyRef/onlyAdapt=0`、compared 196（排除 glyph 137、DOM 文本容器 38）、`textMismatches=0/38` pass；`vsChrome` DPR1 `paint=0.027378782355085673/blob=1400/ink=4.5/inkMass=0.506732073896254`、DPR2 `0.03205887714181553/10648/4.5/0.533500010730313` 四项全 fail；`irVsOld` DPR1 `deltaGt4=11608`、DPR2 `46316`、`maxDelta=133` fail。判读：M272/M277/M278/M279 组合在本窗**未引入任何像素或行为变化**（连 `paint` 全精度与 `changedPixels` 一致），既有超限原样保留——本节记录的 M283 修复前基线以此为准（M283 后的变化见 §14.53）。

### 14.53 M283 own-rust 进度条填充颜色修复证据：`vsChrome paint` 过门、`irVsOld` 双 DPR PASS，`blob`/`ink`/`inkMass` 仍 fail（`5570db2`，PR #69）

> 本节登记 M283 进度条 track/fill 颜色根因、修法与参考窗前后对照。所有数字为已入库源码/测试直读与 wt-283 gitignored 产物（`audit/out/m283-visual-evidence/`）直读；**本任务未重跑视觉臂**。**证据分层**：根因/修法/测试标【代码实证】；参考窗像素标【报告实测·本机非独占参考窗】；残差归因标【估算/推断】；正式窗/官方 golden 结论标【未证实待验】。**M1 仍未整体通过。**

#### A. 根因与修法【代码实证】

- **根因**：prototype 路径 `MountDrawPlan.mount()` 对 `kind='progress'` 以 `node.trackColor` 写 track 实例、以 `node.fillColor` 写 fill 实例（`draw-plan.mjs` mount 分支），颜色正确；own-rust 路径不走 `mount()` 打包，而是 `_syncPoolFromKernel` 构造 track/fill drawItems 后由 `applyKernelDrawList`→`writeKernelInstanceF32` 重打包，该函数只特判 glyph/prototypeTextBlock/ring/gradient，track/fill 落入默认分支用 `node.color` 绘制（compiled 节点默认 `[0.2,0.3,0.5,1]`，presets 的 progress 节点未设 `color` 字段）。几何（`computeProgressBox` 按 `progressValues`/`initialProgress`）与实例计数（196 vector）一直正确、`box` 门通过，但填充颜色错误→own-rust 截图卡片进度条仅剩灰色 nameBar、无蓝填充，底部圣水条无紫填充；同时污染 `vsChrome` 的 paint/blob 与 `irVsOld`（两臂同几何、不同色）。
- **修法（2 文件 +110/−0，`851e1d1`）**：`writeKernelInstanceF32` 新增 `kindLabel='track' → node.trackColor`、`kindLabel='fill' → node.fillColor` 两分支，与 `mount()` 路径逐字一致；后续 `applyKernelDrawList` 的 progress rebind 只改 fill rect 的 x/y/x1/y1 floats、不碰颜色，更新进度后颜色保持。未改 kernel 协议、盒子、renderer 与任何硬门阈值。残余风险：仅覆盖该两分支，若未来新增 progress 子标签或改 `kindLabel` 命名会再次落入默认 `node.color`（新回归测试对当前 presets 全量语义有齿、对未知标签无保护）；AIR1 loader 路径经同一 `writeKernelInstanceF32` 同受保护但未单独做颜色断言（代码实证、同函数）。
- **回归测试**：新增 `test/mountir-kernel/m283-progress-fill.test.mjs`（102 行、1 项顶层）：纯 Node 双臂对照（prototype vs own-rust 同 bundle/instances）断言每条 track/fill 实例 COLOR_FLOAT 四通道等于 `node.trackColor`/`node.fillColor` 且与 prototype 逐通道一致、fill rect 正宽高、`updateSlot('hud','elixirProgress',0.8)` tier=1 后颜色保持且宽度增大。负控：stash 掉修复后单测 exit 1（own-rust `card-0:rarityBar:track` channel 0 expected 0.1 got 0.20000000298 = `node.color[0]`），恢复后 exit 0——有牙。定向套件 `test/mountir-kernel` **156/156 exit 0**（M283 时点口径）。

#### B. 参考窗前后对照（vs M264 R2，同环境同 runner）【报告实测·本机非独占参考窗】

- **运行**：`node tools/m1/visual-evidence-capture.mjs --out-dir out/m283-visual-evidence` exit 0；占 1 个 `.team/slots` slot、rename 释放（`lockExistsAfterRelease=false`）、未持 `.team/chrome.lock`（跑前/跑后均不存在）、跑后 Chrome 进程 0；Windows Chrome `159.0.8154.113`、slot 非独占、`windowValid=false`；产物在 gitignored `audit/out/m283-visual-evidence/`（未入库）。M282 复测（`e0de42d`，§14.52 D）已确认修复前三臂与 M264 R2 逐字相同，故下表 delta 干净归属于本修复【代码实证+报告实测】。
- **数值对照**：`vsChrome` DPR1 `paint` **0.027378782355085673→0.0030744926479523635（过 ≤0.005 门）**、`blob` 1400→**75**（门 ≤16 仍 fail）、`ink` 4.5→4.5（不变，门 ≤0.5 fail）、`inkMass` 0.506732073896254→**0.4147361133301376**（门 ≤0.15 fail），failing 由四项收窄为 `blob,ink,inkMass`；DPR2 `paint` **0.03205887714181553→0.0033707011787580507（过门）**、`blob` 10648→**379**（仍 fail）、`ink` 4.5 不变、`inkMass` 0.533500010730313→**0.3920876609986311**（仍 fail）。`irVsOld` DPR1 `deltaGt4` 11608/`maxDelta` 133 → **0/0 PASS**；DPR2 46316/133 → **0/0 PASS**（两臂截图字节级一致：DPR1 sha256 前 16 `a7ccbd612860f846` 两臂同、35102B；DPR2 `bd51102869ca4e61` 两臂同、87823B）。`box` 两轮均 PASS（`maxDelta=0.014373779296875`、compared 196）。视觉复核：修复后 own-rust 截图卡片蓝填充与底部紫色圣水填充均可见，与 prototype/DOM golden 一致。
- **剩余差距（如实记录）**：`vsChrome` 仍 FAIL 于 `blob`（75/379 > 16）、`ink`（4.5 > 0.5）、`inkMass`（0.415/0.392 > 0.15）。runner 自述 DOM-mirror 文字近似（CSS-flex Consolas bold vs mountIR `charAdvance`+arial.ttf 固定槽几何）贡献 `ink` 类差异大头【估算/推断】，属参考窗口径限制而非本修复范围；`blob` 75/379 的构成未做单独归因探针。**正式 M1 `vsChrome` 门仍须官方 golden 语料（`06` §2.1/§2.4）在 `windowValid=true` 正式窗复测【未证实待验】**；本参考窗（`windowValid=false`、金标 `goldenKind:'dom-mirror'`）数字不得写成硬门全过。`run-mountir` bundle 内 `box`/`vsChrome`/`irVsOld` 仍为 `null`（视觉臂由独立 runner 补齐），GL 四档与含 backdrop `drawMs` 未测。

### 14.54 M281 9 款 dual-run 巡检、PR #65–#70 对账与 `944bce3` 全量复跑

> 本节登记 M281（style 写回 twin-literal + live 口径收窄 + 9 款巡检 + R2/R3）的落点与巡检裁决、PR #65–#70 公开轨对账、本任务在 `944bce3` 的全量复跑与附带文件处置。巡检数字为 wt-281 gitignored 产物（`audit/out/m281-sweep2/`）与各轮交卷记录直读；**本任务未重跑远程采集**。**证据分层**：代码/测试落点标【代码实证】；巡检数值标【报告实测·远端非正式参考窗】；轮次教训标【报告实测】；正式窗/容差分离结论标【未证实待验】。**M2 仍未整体通过（pageerror 子项 9/9、严格一致 5/9）。**

#### A. M281 落点与 R 轮（Tower `944bce3`，PR #70）【代码实证】

- **R1（`dfa3c05`，10 文件 +925/−71）**：`tools/m2/bridge-install.mjs` 改 fresh 节点显式 style 属性文本写回（弃 per-property `setProperty` 的 CSSOM 重序列化）+ handled reconcile 后以捕获的原生 setter 把同一 html 解析进 detached twin、按结构位置拷贝字面 style（消除 run5 的 clash `--detail-rarity` 4 处缺失 + 10 处 rgb/重排；游戏侧 `el.style.setProperty` 不拦截）；`trace-normalize.mjs`/`compare.mjs`/`trajectories.mjs` 落 live 字段口径（计时文本移入 `snapshot.live`）；`trajectories.mjs`：clash `pause`/`resume` 改 Escape、`quit-to-title` 改 force，boxhead `resume`/`quit`/`confirm` 改 force，其余 7 款补最小确定性轨迹 + `genericState` 探针，random-dice 仅 4 步菜单面（诚实最小）；`remote-worker.mjs` 每臂 fault isolation + 增量写 `raw.json`（partial 标记）；`run-m2-dual.mjs` 远端预算 1800s、`scp -O`、容忍 partial 并记录 `remoteExitCode`；`snapshot.mjs` 新增 `genericState`。测试强化：fake DOM 改 CSSOM-faithful（属性即真相、rgb 展开、live childNodes、原生 `innerHTML` 子集解析）+ 4 项 teeth，新增 `test/m2/m281-trajectories-compare.test.mjs`，同步 9 款默认/1800s 断言。R1 定向 `test/m2` **39/39 exit 0**。各批回执引用的评审期 SHA 经核不在当前 HEAD 祖先链，当前树等价提交为 `dfa3c05`+`d2c6545`+`9477109`（本节只引当前树 SHA）。
- **R2（评审 P2 四项，`d2c6545`，8 文件 +268/−104，定向 40/40）**：P2-1 诚实 missing 口径——`summarizePageErrors` 把任一臂 `flowErrors` 或零步骤记为 `missing`（`perGame[].missingArms`），崩溃占位不再假绿，`allPageErrorsZero` 须完成臂全覆盖才可为真；`remote-worker` 每臂落 `completedArm`/`expectedSteps`，`environment.partial` 由 `completedArmCount<totalArms` 推导。P2-2 live 收窄——`hudState` 只留 `timeText`（`zombiesText` 回归参与比对）、删 `genericState` 死条目、`GAME_LIVE_FIELDS` 按 gameId 真正声明（`getGameLiveFields(gameId)`）、`liveFieldNames(fields)` 尊重参数。P2-3 头注释更正为 twin-literal 机制、删未用 `styleBagToAttrText`。P2-4 步数门恢复 5（random-dice 补第 5 步）、逐臂文件落盘（`<out>.arms/<game>__<arm>.json` 原子 rename）、`keyboard.press` 改走 `withStepTimeout`。本地以新代码重算 sweep2 `raw-traces.json`（27 traces）：`liveFieldNames=[battleState.timerText, hudState.timeText]`，逐款裁决与 R1 完全相同——**收窄未改变已交付数字**【代码实证】。
- **R3（评审 P2 两项 + 非阻塞两项，`9477109`，6 文件 +176/−11，定向 45/45）**：P2-1 random-dice `return-to-title` 选择器收紧为 `.screen.difficulty .panel > button.ghost:last-child`（静态核对 `games/random-dice/src/ui/screens.ts` 与 `site/dist/game.js` 同构唯一命中；「出战」在 `.diff-card`、「编辑卡组」在 `.diff-current`，均不在 `.panel >` 直达层级）+ 第 6 步 `menu-again`（`waitFor .screen.menu`）断言回菜单，测试钉选择器字符串并禁 `:last-of-type` 回归；未经浏览器验证（下次远程采集时验证）。P2-2 逐臂抓取回退——`run-m2-dual.mjs` 新增 `mergeArmFiles`（按声明序合并、跳过不可读项），抓取改为 `raw.json` 优先、失败递归抓 `.arms` 目录逐臂合并，双失败明确报错。非阻塞：markdown 占位段诚实标注「崩溃占位…不计 ok=true」不再自相矛盾；`unionLiveProbeFields` 改经 `getGameLiveFields`，未知 gameId 抛 `Unsupported M2 game`。本轮为纯抓取/渲染/选择器修复，不改变已交付采集数字。

#### B. 9 款巡检 run2 与裁决边界【报告实测·远端非正式参考窗】

- **运行事实**：`node tools/m2/run-m2-dual.mjs --out-dir out/m281-sweep2 --step-timeout-ms 8000`，远端 `audit-tencent` 的 `audit-with-browser-lock` 内（23:41→23:52 +0800），远端 mktemp 已清理、未写 `reports/`、未打印 token，runner exit 0；**27 臂（9 款 × native/native-again/bridge-guard），`ignoreRects=false` 严格口径（含 rect）**。run1 因 900s 上限截断 exit 1（无 reports 污染）保留作失败证据，已由上限提升 + 增量落盘修复，不计入结果统计。
- **结果**：**`bridgeInstalled 9/9`（status=installed && ok=true）、全臂 `pageErrors` 合计 0（每臂 0）、`bridgeMatched 5/9`、`nativeDeterministic 4/9`**。逐游（确定/桥一致/失败步）：clash-royale 确定否（`rect.y` 亚像素）/桥是/`quit-to-title,title-again`；boxhead 是/是/无；metro-dash 否（start-run 文本）/否/无失败步；fruit-ninja 否（`rect.y`）/否/`toggle-sound`×2；brick-breaker 否（`rect.y`）/否/无；crossy-road 是/是/`open-tutorial`；flippy-knife 是/是/无；sheep-sheep 是/是/`toggle-view`×2,`pause`,`resume`,`pause-again`,`quit`；random-dice 否/否/无步失败。clash `--detail-rarity` 两臂快照同为字面 `--detail-rarity:#7fa8c9`（R1 缺陷已修复，M265 的 4 缺失+10 重序列化不再出现）。失败步均为全臂同失败的轨迹/选择器问题（原生臂同现，非桥引入），原样保留未掩盖。
- **裁决边界**：`bridgeInstalled 9/9` + 全臂 `pageErrors 0` 只证桥守卫真实安装且 9 款巡检无页面错误【报告实测】，**严格一致仅 5/9 证首轮巡检未通过 M2 参考口径**（更未触正式硬门）。原生二遍非确定 5/9 的来源（亚像素几何漂移 vs 墙钟状态）未做容差分离实验；`--ignore-rects` 口径未跑【未证实待验】，不得择优混引；事件派发仍走宿主原生路径（组件级语义由 `tools/dom-p0-verify` 146 例覆盖）；非正式计时窗、不测 `frameMs`、浏览器为远端 Chromium（非 `06` §2.4.2 本机正式环境）。**M2 硬门（真游戏同源码双跑 P0 100% + 9 款 `pageerror=0`）仍未达成：pageerror 子项 9/9 已达成，一致性 5/9 未达成**；后续须先分离几何容差口径与墙钟探针（live 收窄已落一层）再以 `--ignore-rects` 对照行重跑，不得以本轮宣称 M2 子门（一致性）通过。

#### C. PR #65–#70 与 Tower 头对账【API 实证】

- GitHub REST API 只读实查（本任务 2026-12-26 00:1x +0800，仅输出编号/SHA/状态）：#65 M277 `208391e981ea…`（3 files +517/−117，`15:30:21Z`）、#66 M279 `8f40e089b3ba…`（3/+562/−16，`15:31:38Z`）、#67 M280 `aef351f0415a…`（3/+128/−0，`15:35:52Z`）、#68 M278 `13697a31970f…`（2/+521/−63，`15:40:46Z`）、#69 M283 `9e8231b29cbe…`（2/+110/−0，`15:49:58Z`）、#70 M281 `82f42affe3a1…`（10/+1271/−88，`16:14:22Z`）——六 PR 全部 `closed`、`merged=true`、`base=main`，合入窗 `15:30:21Z–16:14:22Z`。远端 `Fzcpp/audit` `main` HEAD = **`82f42affe3a1…`**（与任务单内层基点 `82f42af` 一致）。Tower `944bce3` 合入序为 M277→M279→M280→M278→M283→M281（6 merge + 0 非 merge；M282 survey 无提交），与公开轨 PR 号序一致。两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】。

#### D. 全量复跑（`944bce3`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与结果**：在 `tower-base-20261224 = 944bce3` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2` 全量运行（日志重定向 `out/m284-full-test.log` 后取真实退出码）：**tests 3791 / suites 0 / pass 3789 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 222195.2631 / exit 0**。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1` 的 SSH DOM P0 重跑、`AUDIT_RUN_REMOTE_GL_TESTS=1` 的远端 GL 验证，默认关闭）。较 §14.51 在 `5b03fb6` 的 3749/3747/0/2（duration 205646.5283）净增 **+42 tests / +42 pass**，fail 维持 0。增量对账（`git diff 5b03fb6..944bce3 -- audit/test/` 新增行 `test(` 计数 44、删行 0；44 中含 2 处新引入的 `.test(` 字面量——`test/mountir-kernel/m279-atlas-bake.test.mjs:485` 的 `!/\.getImageData\s*\(/.test(src)` 与 `test/m2/m281-trajectories-compare.test.mjs:72` 的 `forbidden.test(s.selector)`，另 `test/m2/m2-dual.test.mjs:199` 的 `.test(src)` 为既有行（仅行号位移）不在新增行内；44−2=42 顶层新增，与独立复跑总数 3749→3791 的 +42 一致，无 dynamic/subtest 计数差）：M277 9 + M278 7 + M279 8 + M283 1 + M281 三文件净增（`m281-trajectories-compare` 11 顶层 + `bridge-install-fake-dom` 增至 9 + `m2-dual` 增至 19，合计净增 **17**；三文件现行顶层计数 39 与 R3 定向 45 的差的构成：三文件顶层 39（`m281-trajectories-compare` 11 + `bridge-install-fake-dom` 9 + `m2-dual` 19）+ 既有 `compare-verdict.test.mjs` 6 = 45，与 R3 定向 `test/m2/*.test.mjs` 45/45 一致）= **42**。`duration_ms` 222195.2631（约 222.2 秒，本机负载波动仅作时点记录）。**这是纯 Node 测试套件全绿证据，不得写成 M1/M2/M3 里程碑硬门全过**；M282/M283/M281 浏览器路径恒为参考窗限定，与 §14.52/§14.53/§14.54B 一致。各 mission 时点定向数（M277 R2 后 140/140、M278 159/159、M279 R2 后 139/139、M283 156/156、M281 R1 39/39 → R2 40/40 → R3 45/45）为其时点口径，本节全量数以 `944bce3` 独立复跑为准。

#### E. 资产计数、附带文件处置与未变结论

- **资产计数（`944bce3` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **35 个目录**（未变；M281 仅在既有 `tools/m2/` 内改 7 文件）、`reports/` **23 个目录**（未变，无新入库报告——M282/M283/M281 产物全在各自 worktree gitignored `out/`）、`test/` **75 个测试子目录** + `smoke.test.mjs`（M277/M278/M279/M283 在既有 `test/mountir-kernel/` 加文件、M281 在既有 `test/m2/` 加文件，均无新测试目录）、`prototypes/` 4 个目录、`docs/` 14 篇。committed wasm 本批未改：`audit_layout_kernel.wasm` **590,910 B** sha256 `fe1390145d604824bc3fbb8f2dd2de852a1b2ce992d0bfc52c6df037a7768a6e`（本任务 `sha256sum`+`wc -c` 复算一致，`test/layout-l2-own/hygiene.test.mjs` 钉值且全量绿）、`audit_font_shaper.wasm` **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`。
- **附带文件处置（任务单点名的两项）**：① 内层 `main 82f42af`（PR #70 merge）已由 §14.54 C 的 API 实查对账（远端 HEAD 与任务单基点一致），Tower 轨 `944bce3` 与之合入序一致、逐 blob 等价未重验【未证实待验】。② `audit/README.md` 的现行测试数字待其 owner 更新为 3791 口径，且不在 `audit/docs/**` scope 内——其数字应更新为本节的 `944bce3` 口径（3791/3789/0/2/exit 0），本任务仅登记为 follow-up，不越界修改。`audit/AGENTS.md` 与 `audit/README.md` 的现行 wasm 表述仍停留在旧值 677,514 B（§2A 表等），同为 scope 外 follow-up（M271/M280 已登记待同步）。本文 §0 白名单（13 篇 00～11）与 §15 第 3 条的「13 篇」表述为 M115 时点快照（`12-WORKFLOW-PR-FLOW.md` 已于 2026-12-25 经用户批准新增为第 14 篇，见 §14.49 引用的 `docs/12`）；按「旧快照留档」惯例不回改历史行，现行白名单以 `audit/AGENTS.md` §1 与 `docs/10` 文首为准（14 篇）。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.14）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M284 基点注记、新增 §2.18）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.52–§14.54）三文件，纯 LF（自检见交卷记录：`git ls-files --eol` 与 CR 字节扫描、`git diff --check`），未改 `reports/`、未改任何硬门阈值、未启动浏览器（全量纯 Node 复跑日志落 gitignored `out/m284-full-test.log`）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M282 参考值 48.1ms）/官方 golden `vsChrome`（M283 后 `paint` 过门、`blob`/`ink`/`inkMass` 仍 fail）/GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M281 巡检严格一致 5/9、原生确定 4/9；`pageerror=0` 子项 9/9 已达成）、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。§5 的历史判定行经本批核对不变：M277–M283 均为参考/组件证据（M283 `irVsOld` PASS 与 `paint` 过门、M281 `pageerror` 子项达成均为参考窗限定改善），不回改 §5「未达标/未通过」判定。

### 14.55 M285 Fx hasher wasm 收缩、M287 poolSync 冷路径优化与 M289 参考窗复测证据（`6f8e556`/`e80195f`，PR #73/#71；M289 survey 于 `6f8e556`）

> 本节登记 M285（Fx hasher、wasm 584,723 B、touched codesize −2.5% + r2/r3/r4）、M287（poolSync 冷路径、纯 Node A/B）与 M289（M285+M287 后本机参考窗复测、像素无回归）的落点与数值。浏览器数字为 wt-289/wt-287 gitignored 产物（`audit/out/m289-*`、`audit/out/m287-*.json`）与各 mission 交卷记录直读；**本任务未重跑浏览器复测**。**证据分层**：git 图/API/代码/测试直读标【代码实证】；纯 Node 计时标【代码实证（纯 Node 实测）】并注明负载窗；参考窗数字标【报告实测·本机非独占参考窗】；浏览器侧单项归因标【估算/推断】；浏览器冷首调收益标【未证实待验】。**M1 仍未整体通过（cold mount 保守 50.4ms ≈2.5×，非正式窗）。**

#### A. M285 落点与 R 轮（Tower `6f8e556`，PR #73）【代码实证】

- **R1（`af0d65d`，8 文件 +145/−74）**：`crates/audit-layout-kernel/src/audit_abi.rs` 新增 `FxHasher`，crate 内全部生产 `HashMap`/`HashSet` 改用该 hasher（`src/layout/block.rs`、`src/layout/cache.rs`、`src/layout/grid.rs`、`src/layout/mod.rs`、`src/v2_template.rs` 同步），FULL 首调不再为默认 SipHash 付 Liftoff 编译；`Cargo.toml` `[profile.release]` 保持 M267 的 `opt-level=3`+`codegen-units=1`+`strip=true`（附选型注：`opt-level=s/z`、`panic=abort`、删 serde-derive 均实测 byte-identical 或冷/暖更差被拒）。产物 590,910 B → **584,617 B**；`touched Liftoff codesize 662,480 → 645,952 B`（241 节点 FULL 口径）；`test/layout-l2-own/hygiene.test.mjs` 改钉新 size/sha。
- **r2（评审 P2，`b8cc49a`，4 文件 +50/−12）**：P2-1 删 `layout/cache.rs` 未用 `HashMap`/`HashSet` import、`LayoutCache::new` 收窄 `pub(crate)`（消 `unused-imports` + `private_interfaces` 警告，lib 警告 14→12）；P2-2/P2-3 重写 `audit_abi.rs` FxHasher 注释为真实不变式（内部 Map membership-only/lookup-only，含 String/u64 键的 `parse_areas`、`V1Source::paths`、`seen_extra`、`digest_index`/`quick_index`、`runs_before`/逐表 sort/逐条目/membership 命名的 `find_named any()`；尾随 NUL 零填充碰撞由 `Eq` 裁决），hash 逻辑不变。重编产物 **584,723 B / sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`**（两次 fresh 构建 byte-identical；函数数 526→525、exports 23/imports 0 不变）。代码段位移归因（评审在 unstripped 重编上实测、受控构建复现）：被消除的是 `LayoutCache::new_with_scratch`（r1 独立体 1,995 B）内联进唯一调用方 `SessionTree::layout_and_write`（12,890→14,994 B），函数序重排、余体非全同尺寸（净体字节 +109）；data 段 117 B 差异为 96 条 panic 位置条目 +31 位移（注释新增行）+13 条 −1 位移（删 import 行），段大小 30,751 B 不变。`cargo test` 60/0；定向 `test/kernel`+`test/lk2`+`test/layout-l2-own`+`test/mountir-kernel`+`test/font-shaper-rs`+`test/text-l1` 回执 exit 0（474/471/0/3 skipped，r2 时点口径）。
- **r3/r4（`17c2d1d`/`7c60d53`，仅 hygiene 钉注释）**：订正 r2 代码段位移归因与 data 段差异归因的注释表述，不改 Rust 源码与产物字节（584,723 B 终值不变）。
- **终值核对（本任务实测）**：`sha256sum`+`wc -c` 复算 `dist/audit_layout_kernel.wasm` = **584,723 B / `cb125300…53f`** 与钉值一致；`audit_font_shaper.wasm` 120,527 B `ca83ccb0…669e` 未变。**Fx hasher 不变式是合法性边界**：键序不进输出时廉价 hasher 安全；不得外推为通用 HashMap 替换建议。

#### B. M287 落点与纯 Node A/B（Tower `e80195f`，PR #71）【代码实证 + 代码实证（纯 Node 实测）】

- **落点（`c725cd7`，2 文件 +418/−54）**：仅 `prototypes/mountir/own-kernel-session.mjs`（`draw-plan.mjs` 不在 M287 scope，`applyKernelDrawList` 本体未动）：`_writeCompRectFast` 绕 `writeField` 直写 rect 四字段（`Object.is` 未变不记 dirty、单字段变只记一条区间、NaN/溢出回退抛错的 `writeField` 且值不变）、per-comp 计划 WeakMap 缓存（结构新增后按组件重验证，冷/暖/直连同 hash）、内联 glyph 几何标量（与 `computeTextSlotGeometry` 逐值同算术）、可复用 glyph scratch、统一 drawItem 字段集/序（13 键单形状、预分配数组）。未改协议/计数器/错误语义/槽序。新增 `test/mountir-kernel/m287-poolsync-cold.test.mjs`（4 项：直写等价+ ≥100 例几何对拍+统一形状+计划缓存再验证；池 sha256（333 槽×52 float 活字节）与盒 sha256 冷/暖/直连一致、`kernel-clean`、L1/L2 路由回归）。
- **A/B 数值（fresh-process 同脚本，before=其时点树/after=优化树，各 3 次独立进程，wt-287 `audit/out/m287-base{1,2,3}.json`/`m287-after{1,2,3}.json` 直读，本任务以中位数复算）**：冷 `poolSync` 中位 **14.83→6.72ms**（样本 before 10.66/14.83/17.36、after 6.72/6.63/7.40）；冷 `applyKernelDrawList` **8.30→4.55ms**（before 6.60/8.30/10.65、after 4.36/4.55/5.13）；冷 `poolSyncExcludingApplyMs` **6.53→2.27ms**（before 4.06/6.53/6.71、after 2.36/2.08/2.27）；冷总 `totalMs` 90.34→58.29ms（**总差含主机负载漂移，不得全归因 poolSync**）。暖 `poolSync` 全 15 样本中位 3.92→2.07ms、暖排除 apply 1.96→0.57ms；直连 `_syncPoolFromKernel`（×20 中位的中位）1.52→0.93ms。基线时点 before 树冷 `poolSync` 含首访冷态大头，after 仍含冷启残余——**本 A/B 为同机中位对照、非独占窗**，引用须带「纯 Node」限定；浏览器方向性证据见 §14.55 C（M289 子段单样本）。残余：`applyKernelDrawList` 本体在 `draw-plan.mjs`（scope 外），其 4.55ms 冷中位未被本批触及，后续优化须另立单（finding 已由该批登记口径延续）。

#### C. M289 参考窗复测（只读 survey，HEAD `6f8e556`）【报告实测·本机非独占参考窗】

- **运行**：wt-289 在 `6f8e556` 树上以确定性 slot（不持 `chrome.lock`，rename 释放、跑后 `chrome.lock` 不存在、Chrome 进程 0、git status 干净）跑 `node tools/mountir/run-mountir.mjs --kernel-mode own-rust --out-dir out/m289-local-own-rust --chrome "C:/Program Files/Google/Chrome/Application/chrome.exe"`（exit 0）与 `node tools/m1/visual-evidence-capture.mjs --out-dir out/m289-visual-evidence`（exit 0）；环境 Windows Chrome `159.0.8154.113` headless + AMD D3D11、视口 390×844、内核 wasm **584,723 B `cb125300…53f`** / FontShaper 120,527 B 与 committed dist 一致（bundle 环境指纹登记，本任务直读核对）；`windowValid=false`/`formalWindow=false`。产物在 gitignored `audit/out/m289-*`（未入库、不可手改）。
- **主跑与复跑**：`coldSyncMs` DPR1 **50.4** / DPR2 **44.5ms**（M282 为 48.1/47.4；保守 max 48.1→**50.4**）；4 次复跑 `syncMs` 中位 DPR1 **47.7**（样本 `[41.4,43.6,47.7,49.1]`）/ DPR2 **42.9**（`[41.1,41.5,42.9,49.1]`）——复跑中位双 DPR 均低于 M282 主跑，单主跑差在噪声内【估算/推断】，不得写成回归或收益定论。子段（DPR1/DPR2，M282 对照）：`bridgeLayoutFull` **26.4/19.6**（22.5/22.9；内 `auditStep` 11.6/8.0 对 9.2/9.4、`buildModel` 5.1/3.9 对 4.3/4.6）、`drawPlanMount` **5.3/5.7**（5.4/5.3，持平）、`poolSync` **4.4/5.1**（6.3/5.9）、**`poolSyncExcludingApplyMs` 1.1/1.2**（3.1/2.6）、`atlas` 6.7/5.6（5.8/5.1）、`normalizeMs` 2.9/3.0（2.8/3.0）。`auditStep` DPR1 9.2→11.6 的上升与 DPR2 9.4→8.0 的下降同窗反向，证单样本段差不可作 M285 浏览器收益误读【未证实待验：须正式窗复跑分布】。两 DPR 冷计数 `mountTreeCalls=1`/`auditStepCalls=1`（FULL）/`kernelBoxCount=241`，600-burst 每 DPR `kernelSteps=0`/`measureText=0`/`l1=1200`、`prototypeFunctionalAllPass=true`（36 项）、real-AIR1 懒烘 3 字会计一致双 DPR；`bootPrewarmMs` DPR1 931.3/DPR2 123.2 单列不计入门（首页含冷编译，单样本不可跨轮直比）。
- **像素三臂（与 M283 修复后逐字对照）**：`box` 双 DPR PASS（`maxDelta=0.014373779296875`、compared 196、glyphExcluded 137、textMismatches 0）；`vsChrome` DPR1 `paint=0.0030744926479523635`/`blob=75`/`ink=4.5`/`inkMass=0.4147361133301376`、DPR2 `paint=0.0033707011787580507`/`blob=379`/`ink=4.5`/`inkMass=0.3920876609986311`（与 §14.53 M283 后值逐字相同；`paint` 过门、`blob`/`ink`/`inkMass` 仍 fail，金标 `goldenKind:'dom-mirror'` 非 official golden）；`irVsOld` 双 DPR `deltaGt4=0`/`maxDelta=0`/`diffPixels=0` PASS。**结论：M285+M287 组合未引入任何像素/行为变化**【报告实测】；既有超限原样保留非本轮回归。`run-mountir` bundle 内 `box`/`vsChrome`/`irVsOld`/`glDraw`/`scroll` 仍为 `null`（视觉臂由独立 runner 补齐），GL 四档未测。

### 14.56 M286 L3 可行性探测与 M288 wx-build 模拟器兼容/L3 探针证据：R1 模拟器实测、R2 登录过期阻塞、EV 覆盖边界（`2ff181d`，PR #74）

> 本节登记 M286（只读 survey，开发者工具无人化可行性 + B1/B2 阻断确诊）与 M288（wx-build 删空 workers、`--appid` 注入、`--wasm`/`--font` 拷入包、启动器 L3 探针 + R2/R3 评审修复）的落点、模拟器留痕与 pending 项。模拟器数字为 wt-286/wt-288 gitignored 产物（`audit/out/m286-*`、`audit/out/m288-*`）与各轮交卷记录直读；**本任务未启动微信开发者工具、未重跑模拟器**。**证据分层**：代码/测试落点标【代码实证】；模拟器 console 留痕标【报告实测·L3-模拟器】并限定轮次；登录阻塞标【报告实测·L3-模拟器（失败轮）】；R2/R3 模拟器行为标【未证实待验】。**M3 仍未整体通过（L1 静态层 + R1 一轮 L3 启动器探针；无 L4）。**

#### A. M286 可行性探测（只读 survey，HEAD `944bce3`）【报告实测·L3-模拟器探测】

- **事实**：本机微信开发者工具 `2.02.0`（基础库 `3.18.3`）+ wechatide CLI 可无人化冒烟：构建最小 wx-build 合成产物至 gitignored `audit/out/m286-wx-build/`，以 `open_project_window`（liteMode）打开、`loadSubpackage` 成功留痕（`audit/out/m286-probe/*.log` 直读核对）；未改仓库受版本控制文件、未写 `reports/`、未改正式工程 `minigame-1`。确诊阻断 **B1**（默认 appid 占位 `audit-wx-build` → `APPID_ERROR`，须 `--appid` 注入真实测试号、不得伪造）与 **B2**（默认 `workers:""` → 模拟器 code `10009`），两项均由 M288 修复。M286 时点启动器未触达 AIR1/`WXWebAssembly`/`wx.loadFont`/canvas2D，EV-WASM-01/EV-FONT-01/EV-CANVAS2D-01 仍 pending。

#### B. M288 落点与 R 轮（Tower `2ff181d`，PR #74）【代码实证】

- **R1（`4b22405`，4 文件）**：`tools/wx-build/build-wx.mjs`——`game.json` 不再写空 `workers`（用 `options.workers` 非空才写，修 B2）；`--appid`/`options.appid` 逐字注入（默认占位不变、绝不伪造，修 B1 的注入面）；`--wasm` 宿主文件线程为包路径 `wasmUrl`；生成启动器内联 L3 探针（`loadSubpackage` 成功后 AIR1 头/目录+字符串池校验、`WXWebAssembly.instantiate` 按包路径、`wx.loadFont`、2D canvas `measureText`，`[audit-wx-build]` 单行日志、永不抛错）。`src/platform/wx/wx-entry.mjs` 导出 `runL3Probe`（`readAir1Package`→`openContainer`+ir-wx 池校验同契约）与 `PROBE_LOG_PREFIX`/`WASM_URL_RE`，`index.mjs` 同步导出。新增 `test/platform-wx/wx-probe.test.mjs`（探针日志/报告、wasm 宿主分支、vm 沙箱启动器、`workers` 缺省/`--appid` 注入/包门 PASS）。R1 回执：定向 `test/platform-wx`+`test/wx-package-gate`+`test/wx-ir-audit` **161/161 exit 0**、`check-wx-sources src/platform/wx tools/wx-build` exit 0（4 文件 0 错误）。
- **R2（评审 P2 三项，`f4d4583`，4 文件）**：P2-1 `workers`/`wasm`/`font` 校验（含宿主资产字节载入）前移 `planWxBuild`（在 `assertSafeOutDir`/`cleanWxBuildOutDir` 之前），非法值旧产物字节不变、无半成品目录；P2-2 `--wasm`/`--font` 改宿主文件拷入包（`--wasm-out`/`--font-out`，默认 `basename`/`fonts/<basename>`，缺失宿主写前拒、仅声明路径须预置于 outDir）；P2-3 启动器 `probeLoadFont` 与 `runL3Probe` 仅在字体入包时调用 `wx.loadFont`，否则打 `skipped`（消除 R1 模拟器 ENOENT `[error]` 行）；`PROBE_LOG_PREFIX`/`WASM_URL_RE` 改从 wx-entry 导入。R2 回执：定向 **165/165**、`check-wx-sources` PASS。
- **R3（评审 P2 两项，`a356c67`，4 文件）**：P2-1 资产目标保留拒绝——与生成条目冲突的目标（`game.json`/`project.config.json`/`game.js`/`wx-build.marker.json`/`games/**`，大小写不敏感）在 `planWxBuild` 拒绝（copy 与 declared-only 共用；评审复现的「拷资产覆盖启动器仍 exit 0 PASS」与「declared-only 预置保留目标被 clean 删除仍报成功」双绕过均被堵，旧产物不变）；P2-2 段级对齐包门 `normalizeSubpackageRoot`（前导 `/` 显式拒、盘符/scheme 前缀、尾随空格/点段、Windows 保留设备名段、非法字符），`workers []` 文案与行为一致（`''`/`null` 省略、`[]` 拒），删无引用 `PROBE_FONT_PATH`（`wx-entry`/`index` 均不再导出，测试钉 `in` 为假）。R3 后定向（`test/platform-wx`+`test/wx-package-gate`+`test/wx-ir-audit`）任务单记 **167/167**（本任务全量 `test/platform-wx` 58 项全绿，另见 §14.57 对账；本任务在 `2ff181d` 复跑三目录为 **167/167**（58+60+49）、exit 0，与 R3 回执一致）。
- **未改面**：证据层级恒 `L1-static-host-shim`/`L1-static-file-bytes-only`（Node 侧不自称 L3）；包门（`tools/wx-package-gate` fail 级）阈值不变；`WXWebAssembly.instantiate` 仅按包内 `.wasm`/`.wasm.br` 路径调用（字节 instantiate 在 wx 不可靠，`docs/07` §4 口径）。

#### C. L3 模拟器证据与 pending（分轮限定，禁止合并外推）【报告实测·L3-模拟器（R1 一轮）/ 失败轮】

- **R1 实测（`out/m288-l3`，注入真实测试 appid、liteMode `s0`）**：`get_simulator_console` 过滤命中 `[audit-wx-build] subpackage loaded: audit-smoke`、`[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke`、`[audit-wx-build] probe canvas2d ok measure=11.699981689453125`；`probe wasm skipped: no wasm asset in package`（该包未带 wasm 资产）；`probe loadFont family=undefined` 一行 + 一条 broker `[error]` ENOENT（宿主对探针 ttf 路径抛错——R1 无条件调用缺陷，R2 P2-3 已门控，纯 Node 侧以「无资产不调用」齿钉住）。覆盖判定：**EV-PKG-01 的 L3 分包加载成立**（`loadSubpackage`+AIR1 池校验在模拟器真实执行）、**EV-CANVAS2D-01 部分覆盖**（仅 `createCanvas`+2D `measureText`，未覆盖完整绘制/像素）、**EV-WASM-01/EV-FONT-01 仍 pending**（无资产轮 + 缺陷轮均未构成通过）；截图 `out/m288-probe/simulator.png`，窗口已关闭。构建回执恒打 `PASS (L1-static-file-bytes-only; L3/L4 not verified)`，包门 `PASS`（main 5,988 B、total 6,465 B，该轮合成包）。
- **R2 后复跑失败轮（登录过期）**：R2 构建 `out/m288-r2-l3`（8 文件，package gate PASS，main 1,172,632 B/total 1,173,109 B，含拷入的 wasm/font 资产）后，`get_simulator_console` 返回 `APPID_ERROR`「需要重新登录」（`out/m288-r2-probe/console-audit.out` 直读），R2/R3 的拷贝/门控/保留拒绝在模拟器内**未重跑**【未证实待验】。复跑须先在开发者工具重新登录，再以 `--appid <真实测试号>` + `--wasm`/`--font` 资产重打包，按 §2.19 复跑清单取证并回填 EV-WASM-01（`probe wasm instantiate ok`+导出清单）/EV-FONT-01（真实 `wx.loadFont` 调用与 family 行）。**无 L4 主张**；M3 四层（L1 静态已成、L2/L3/L4 按 `docs/07` §8.2 分层）不得以 R1 一轮合并写成「L3 通过」。
- **诚实边界**：模拟器为本机开发者工具 `2.02.0`+基础库 `3.18.3` 单机单轮（非真机、非多端矩阵）；`measure=11.699981689453125` 为该轮宿主 `measureText` 读数，不得外推为 canvas 渲染正确性或帧率证据；登录态/测试 appid 属凭据面，本节不记录其明文（仅记「已注入真实测试号」事实）。

### 14.57 PR #71–#74 对账、`2ff181d` 全量复跑与附带文件处置

> 本节登记 PR #71–#74 公开轨对账、本任务在 `2ff181d` 的全量复跑、增量对账、资产计数与 wasm 旧值处置、附带文件处置。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、`sha256sum`+`wc -c`、GitHub REST API 只读查询仅输出编号/SHA/状态）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值**。**证据分层**：git 图/API/代码/测试直读标【代码实证】；全量计时标【代码实证（纯 Node 实测）】。**M1/M2/M3 仍未整体通过。**

#### A. PR #71–#74 与 Tower 头对账【API 实证】

- GitHub REST API 只读实查（本任务 2026-12-26 01:0x +0800，仅输出编号/SHA/状态）：#71 M287 `69e225d8cb61…`（2 files +418/−54，`2026-12-25T16:27:42Z`）、#72 M284 `0cab169a0041…`（3/+106/−0，`16:30:45Z`）、#73 M285 `0e8efafe0491…`（8/+197/−75，`17:02:48Z`）、#74 M288 `7ee7e85834d0…`（4/+1064/−14，`17:07:03Z`）——四个 PR 全部 `closed`、`merged=true`、`base=main`，合入窗 `16:27:42Z–17:07:03Z`。远端 `Fzcpp/audit` `main` HEAD = **`7ee7e85834d0…`**（与任务单基点内层 `main 7ee7e85` 一致）。Tower `2ff181d` 合入序为 M287→M284→M285→M288（4 merge + 0 非 merge；M286/M289 survey 无提交），与公开轨 PR 号序一致。两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】。`944bce3..2ff181d` 树差 17 文件 +1785/−143（其中 docs 三文件即 M284 的 §7.14/§2.18/§14.52–§14.54），本节不重复 §14.54 内容、仅对账。

#### B. 全量复跑（`2ff181d`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与结果**：在 `tower-base-20261224 = 2ff181d` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node --test --test-concurrency=2` 全量运行（日志重定向 `out/m290-full-test.log` 后取真实退出码）：**tests 3808 / suites 0 / pass 3806 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 186324.1806 / exit 0**（日志末行 `EXIT=0` 实测）。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1` 的 SSH DOM P0 重跑、`AUDIT_RUN_REMOTE_GL_TESTS=1` 的远端 GL 验证，默认关闭）。较 §14.54D 在 `944bce3` 的 3791/3789/0/2（duration 222195.2631）净增 **+17 tests / +17 pass**，fail 维持 0。增量对账（`git diff 944bce3..2ff181d -- audit/test/` 新增行 `test(` 计数 **18**，含 1 行改名的 hygiene 用例标题（M267→M285/r2，非新增）→ 净新增顶层 **17**）：M287 `m287-poolsync-cold.test.mjs` 4 项 + M288 `wx-probe.test.mjs` 13 项 = **17**，与独立复跑总数 3791→3808 的 +17 一致，无 dynamic/subtest 计数差。`duration_ms` 186324.1806（约 186.3 秒，本机负载波动仅作时点记录）。**这是纯 Node 测试套件全绿证据，不得写成 M1/M2/M3 里程碑硬门全过**；M289/M287/M288 浏览器/模拟器路径恒为参考窗限定，与 §14.55/§14.56 一致。各轮回执定向数（M285-r2 定向 474/471/0/3、M287 `test/mountir-kernel` 全绿、M288 R1 161/R2 165/R3 167）为其时点口径，本节全量数与 `test/platform-wx` 58 项全绿（全量日志内）以 `2ff181d` 独立复跑为准，不逐项重跑对账（本任务三目录复跑 167/167 与回执 167 一致，见 §14.56 B）。

#### C. 资产计数、wasm 旧值处置与未变结论

- **资产计数（`2ff181d` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变；M288 在既有 `src/platform/wx/` 内改 2 文件）、`tools/` **35 个目录**（未变；仅既有 `tools/wx-build/` 内改文件）、`reports/` **23 个目录**（未变，无新入库报告——M287/M288/M289/M286 产物全在各自 worktree gitignored `out/`）、`test/` **75 个测试子目录** + `smoke.test.mjs`（M287 在既有 `test/mountir-kernel/` 加 1 文件、M288 在既有 `test/platform-wx/` 加 1 文件、M285 改既有 hygiene 钉值，均无新测试目录）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 更新：`audit_layout_kernel.wasm` **584,723 B** sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`（本任务 `sha256sum`+`wc -c` 复算一致，`test/layout-l2-own/hygiene.test.mjs` 钉值且全量绿）、`audit_font_shaper.wasm` **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`。
- **wasm 旧值处置（本任务 task 4 的核查结论）**：按「旧快照留档、新节更新」惯例——`docs/09`/`10`/`11` 中 677,514 B/`f43bf2e2…` 与 590,910 B/`fe139014…` 残留**全部位于历史时点节**（M71/M78/M90/M115–M284 各批快照、文首 M271/M280/M284 基点注记、§2.16/§2.17/§2.18 节首注记），不回改、不冒充现行值。仅同步描述**当前产物**的表述：`docs/10` §2.7（纯 Node 自检）与 §2.13（own-rust 页面装载）的「当前 committed 产物」已更新为 **584,723 B / `cb125300…53f`** 并标注 M267-R2/M71 历史值；`docs/09`/`10`/`11` 本批新建的任何「当前 wasm」表述（§7.15/§2.19/§14.55–§14.57、文首 M290 注记）均用 584,723 B。`audit/AGENTS.md` 与 `audit/README.md` 的现行表述仍停留在旧值（§2A 表 677,514 B 等），但二者不在 `audit/docs/**` scope 内（M271 起已登记待其 owner 同步），本任务仅登记为 follow-up，不越界修改。FontShaper 历史 105,858 B 同理为时点快照、当前 120,527 B。
- **附带文件处置**：① 内层 `main 7ee7e85`（PR #74 merge）已由 §14.57 A 的 API 实查对账（远端 HEAD 与任务单基点一致），Tower 轨 `2ff181d` 与之合入序一致、逐 blob 等价未重验【未证实待验】。② `audit/README.md` 的现行测试数字待其 owner 更新为 3808 口径，且不在 `audit/docs/**` scope 内——其数字应更新为本节的 `2ff181d` 口径（3808/3806/0/2/exit 0），本任务仅登记为 follow-up，不越界修改。本文 §0 白名单（13 篇 00～11）与 §15 第 3 条的「13 篇」表述为 M115 时点快照（`12-WORKFLOW-PR-FLOW.md` 已于 2026-12-25 经用户批准新增为第 14 篇，见 §14.49 引用的 `docs/12`）；按「旧快照留档」惯例不回改历史行，现行白名单以 `audit/AGENTS.md` §1 与 `docs/10` 文首为准（14 篇）。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.15）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M290 基点注记、§2.7 与 §2.13 两处现行 wasm 表述同步至 584,723 B/`cb125300…53f` 并注明历史快照、§2.7 FontShaper 当前值同步 105,858 B → 120,527 B（R2，sha `ca83ccb0…669e`）、新增 §2.19）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.55–§14.57）三文件，纯 LF（自检见交卷记录：`git ls-files --eol` 与 CR 字节扫描、`git diff --check`），未改 `reports/`、未改任何硬门阈值、未启动浏览器/模拟器（全量纯 Node 复跑日志落 gitignored `out/m290-full-test.log`）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M289 参考值保守 50.4ms）/官方 golden `vsChrome`（M283 后 `paint` 过门、`blob`/`ink`/`inkMass` 仍 fail，本批像素逐字不变）/GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M281 巡检严格一致 5/9、原生确定 4/9；`pageerror=0` 子项 9/9 已达成，本批未重跑）、M3 微信四层证据（L1 静态 + M288 R1 一轮 L3 启动器探针，EV-WASM-01/EV-FONT-01 pending、无 L4）仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。§5 的历史判定行经本批核对不变：M285–M289 均为参考/组件/静态探针证据（M287 `poolSync-excl` 子段改善、M285 touched codesize 收缩均为限定口径改善），不回改 §5「未达标/未通过」判定。后续项：M288 登录恢复后 L3 复跑回填 EV-WASM-01/EV-FONT-01、M285 浏览器冷首调正式窗分布验证、`draw-plan.mjs` 内 `applyKernelDrawList` 本体优化另立单、`audit/README.md`/`audit/AGENTS.md` 现行 wasm 与测试数同步（均 scope 外，按 owner 推进）。

### 14.58 M291/M299/M302/M298/M300/M296 同步、PR #76–#81 对账、`04f9425` 全量三跑与附带文件处置

> 本节登记 PR #76–#81（及写作期间合入的 PR #82/M297）公开轨对账、本任务在 `04f9425` 的全量三跑、增量对账、资产计数与 wasm 未变结论、README/AGENTS 现行计数处置。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、`sha256sum`+`wc -c`、内层仓本地 `main` 已合并提交直读）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值、未新建任何 `docs/*.md`**。**证据分层**：git 图/代码/测试直读标【代码实证】；全量计时标【代码实证（纯 Node 实测）】并写明三跑退出码。**M1/M2/M3 仍未整体通过。**

#### A. PR #76–#81 与 Tower 头对账【代码实证】

- 内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读（仅输出编号/SHA/状态）：#76 M299 squash `729834b57b568f`（2 files +12/−12，01:46:14 +0800）、#77 M291 merge `66140d6562b4`（2/+1004/−62，01:44:34）、#78 M302 merge `4dcc17f8c707`（3/+60/−1，01:44:40）、#79 M298 merge `4fcd6d8…`（2/+296/−2，01:45:30）、#80 M300 merge `c0f128e8b4cb`（4/+526/−5，01:45:36）、#81 M296 merge `e9637af25ca7`（6/+1519/−0，01:49:16）——六个 PR 全部合入 `main`，合入窗 `01:44:34–01:49:16 +0800`。远端 `Fzcpp/audit` `main` HEAD 在该窗后为 **`e9637af…`**；落笔时已再推进至 **PR #82**（M297 merge `a6719b72a528`，01:56:25 +0800）。Tower `04f9425` 合入序为 M290（`ada9294`）→M299（`19bd809`）→M291（`95f47dd`）→M302（`22577c7`）→M298（`5c68a55`）→M300（`46f38bd`）→M296（`04f9425`）（7 merge + 0 非 merge，与公开轨 PR 号序 #76–#81 一致，#76 为 squash）。**任务简报口径订正**：简报称「M296/M297/M301 尚未合入」与实查不符——M296 已在 `04f9425` 合入两轨并完整记账（B 节）；M297 在 `04f9425` 时点尚未合入、写作期间以 `dd3e560`（Tower）/`a6719b7`（PR #82）合入（单独记账，见 B 末）；M301 的 Tower 分支在 `04f9425` 核对时点 tip 为 `ada9294`（M290 merge 节点）；其后 M301 worker 于 02:07 提交 `c92b3e3` 并交卷待评审，现 tip 为 `c92b3e3`（parent `ada9294`，对 `04f9425`/`dd3e560` 均非祖先），**仍未合入**。两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】。`2ff181d..04f9425` 树差 22 文件 +3518/−84（其中 docs：M290 的 09/10/11 三文件 + M302 的 `docs/12` 两行，其余 README/AGENTS 为 M299 同步），本节不重复 §14.55–§14.57 内容、仅对账。

#### B. M291/M299/M302/M298/M300/M296 落点（Tower merge / PR / 分支）【代码实证】

- **M299（PR #76，tower `19bd809`，分支 `2d86c3b`+`fed4fe3`）**：`audit/README.md` 与 `audit/AGENTS.md` 的现行 wasm 表述更新为 584,723 B / `cb125300…53f` 与 120,527 B / `ca83ccb0…669e`（旧值降为时点值并列），全量口径更新为 `2ff181d` 的 3808/3806/0/2/exit 0。来源数字未改口径（仍为 M290 复跑）。
- **M291（PR #77，tower `95f47dd`，分支 `11da0c1`+R2 `63ca433`+R3 `9b3e8ac`）**：`prototypes/mountir/draw-plan.mjs` 的 `applyKernelDrawList` 冷路径——标量快写器（fill/ring/gradient/glyph，非标量回退原写器）、平坦分组、去分配 binding 重建、直连差异 run 脏扫描（shrink 尾合并修正）；R2 P2-1/2/3、R3 RangeError 与 glyph `aux0` 钉住。新增 `test/mountir-kernel/m291-applykerneldrawlist.test.mjs`（4 项）。纯 Node 等价（池字节/盒 sha、原始脏队列逐条目、冷/暖一致、`kernel-clean`）。
- **M302（PR #78，tower `22577c7`，分支 `f5d5d41`）**：`.github/workflows/pr-gate.yml` 路径补根 `README.md`/`AGENTS.md`；`docs/12` 补路径触发段；新增 `test/pr-gate/workflow-paths.test.mjs`（2 项）。仅扩大触发面。
- **M298（PR #79，tower `5c68a55`，分支 `80f6385`+R2 `8b9e916`）**：`air1-loader-adapter.mjs` 按 `(buffer, byteOffset, byteLength)` 的 `WeakMap` 缓存（上限 8、失败不缓存）；R2 composite-label 错误逐字保真。新增 `test/mountir-kernel/m298-validated-context.test.mjs`（5 项，含冷链计时牙齿）。
- **M300（PR #80，tower `46f38bd`，分支 `f412d90`+R2 `a408b32`）**：`run-mountir.mjs`（`texSubImage2DCallsFromDelta` + 页面 `lazyBakedGlyphCount` 实读）、`mountir-bundle.mjs`（fail-closed 映射）、`render-report.mjs`（渲染行）；R2 以页面实读替换初版假断言，legacy 报告逐字节不变。新增 `test/mountir/m300-texsubimage-disclosure.test.mjs`（8 项）。
- **M296（PR #81，tower `04f9425`，分支 `4327e50`+r2 `4a46152`+r3 `81270db`）**：新增 `tools/m3/{l4-probe,device-matrix,check-l4}.mjs` 与 `test/m3/` 三文件（21 项：check-l4 7 + device-matrix 5 + l4-probe 9）。探针 7 节（system/capsule/text/gl/texture/jsvm/image）、矩阵 7 项（EV-SYS-01/EV-CAP-01/EV-WEBGL2-01/EV-TEXT-01/EV-JSVM-01/EV-IMG-01/EV-GLSTATE-01）恒 `pending`/`unverified`；r2 FBO 读回/parsed 标记/精确覆盖、r3 畸形 cell 与降级收紧。**无真机/模拟器回填，L4 不升级**。
- **M297 后续合入（PR #82，tower `dd3e560`，分支 `9df15ad`+R1 `fc895cd`）**：`tools/m1/visual-evidence-capture.mjs` DOM-mirror 文本几何对齐 preset 槽位 + 不可见文本盒裁剪/校准空间统一（2 文件 +481/−60）。**不在 `04f9425` 全量复跑范围内**（复跑锚定 `04f9425`），其定向/全量数字留待下批；几何结论为单测口径，未做正式窗像素复测【未证实待验】。M301 未合入：`04f9425` 核对时点分支 tip 为 `ada9294`，其后于 02:07 提交 `c92b3e3` 并交卷待评审，现 tip 为 `c92b3e3`（parent `ada9294`，对 `04f9425`/`dd3e560` 均非祖先），见 A。

#### C. §14.57 C 类处置：README/AGENTS 现行计数同步（本任务已办）

- §14.57 C 登记的 follow-up「`audit/README.md` 的现行测试数字待其 owner 更新为 3808 口径」已办两级：M299（PR #76）先把 README/AGENTS 更新为 `2ff181d` 的 3808/3806/0/2/exit 0；本任务再把「当前全量口径」指针更新为 `04f9425` 三跑口径（见 D；README §5 与 AGENTS §2A 表），历史时点数字（142a554/294d0bc/381131e/944bce3）原样保留。`docs/10` §9.1.2 路径清单同步 M302（补 `README.md`、`AGENTS.md`）；`docs/10` 文首新增 M304 基点注记、新增 §2.20。

#### D. 全量复跑（`04f9425`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与三跑结果**：在 `04f9425` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行 `node --test`（日志重定向 `/tmp/m304-full.log` 后取真实退出码）：**tests 3848 / suites 0 / pass 3837 / fail 9 / cancelled 0 / skipped 2 / todo 0 / duration_ms 245506.3953 / exit 1**。续跑口径复核（M290 同款）：`node --test --test-concurrency=2`（日志 `/tmp/m304-full-c2.log`）：**3848 / 3845 / 1 / 2 / duration_ms 315602.2715 / exit 1**（唯一失败 P1-3 后代链性能齿）；再跑一轮（日志 `/tmp/m304-full-c2b.log`）：**3848 / 3845 / 1 / 2 / duration_ms 260708.2818 / exit 1**（唯一失败轮换为 M250 暖挂载不劣化齿）。2 项 skipped 为既定远端 opt-in（`AUDIT_RUN_REMOTE_DOM_P0=1` 的 SSH DOM P0 重跑、`AUDIT_RUN_REMOTE_GL_TESTS=1` 的远端 GL 验证，默认关闭；日志行 `﹣ ... skipped by default` / `﹣ ... (opt-in with ...)` 实读）。**9/1/1 项失败经核均为既有墙钟预算/计时齿**（perf R4-A/R4-B、M231 outer 探针比值、离线对称确定性模拟、`runBenchmarkSuite` 子进程、M272/M268 冷段守卫、29 组件冻结挂载、P1-3、M250），非本批 M291/M298/M299/M300/M302/M296 引入的功能回归：`--test-concurrency=2` 下失败收敛为 1 项且跨跑轮换；两项轮换失败项隔离单跑 `node --test --test-concurrency=1 --test-name-pattern="P1-3 后代链未命中性能|M250 warm mount"`（`css-state-compiler/r1-review-regression` + `mountir-kernel/m250-cold-mount-optimization`）：**2 pass / 0 fail / exit 0**（P1-3 best 100 次 87.61ms <200ms 门、单次均值 0.8761ms <2ms；M250 deferred 中位 7.351ms vs legacy 8.900ms 不劣化）。增量对账（`git diff 2ff181d..04f9425 -- audit/test/` 新增文件顶层 `test(` 计数：M291 4 + M298 5 + M302 2 + M300 8 + M296 21 = **40**，与基线 3808→3848 的 +40 一致，无 dynamic/subtest 计数差）。**本节如实登记三跑 exit 1（默认并发 9 fail、并发 2 两跑各 1 fail），不写成 exit 0 全绿**；在干净负载窗下全量复跑取 exit 0 仍待下批（负载敏感墙钟齿的既定风险，与 `audit/README.md` §5（常用命令表 `npm test` 行）的「全量并行下个别非 CPU 时间计时墙钟比率测试可能受跨进程 CPU 争抢偶发抖动」口径一致（同口径另见 `docs/09` 第 228 行））。**这是纯 Node 测试套件证据，不得写成 M1/M2/M3 里程碑硬门全过**；M291/M298/M300 浏览器路径、M296 真机层恒为未验限定，与 B 节一致。

#### E. 资产计数、wasm 未变结论、本任务改动与自检

- **资产计数（`04f9425` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（新增 `tools/m3/`）、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **76 个测试子目录** + `smoke.test.mjs`（新增 `test/m3/`，`2ff181d` 为 75 个）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 未变：`audit_layout_kernel.wasm` **584,723 B** sha256 `cb12530099ae8b63e9c31f55a3b6228a6b0e35966df87aef7bf972f8efcef53f`、`audit_font_shaper.wasm` **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`（本任务 `sha256sum`+`wc -c` 复算一致）。历史 677,514 B/`f43bf2e2…`、590,910 B/`fe139014…` 与 105,858 B 均为时点快照保留不回改。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.16）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M304 基点注记、§9.1.2 路径清单同步、新增 §2.20）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.58）、`audit/README.md` 与 `audit/AGENTS.md`（现行全量计数指针更新至 `04f9425` 三跑口径，历史数字保留）五文件，纯 LF（自检见交卷记录：`git ls-files --eol` 与 CR 字节扫描、`git diff --check`），未改 `reports/`、未改任何硬门阈值、未启动浏览器/模拟器（全量日志落系统临时目录 `/tmp/m304-full*.log`，未入库）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M289 参考值保守 50.4ms）/官方 golden `vsChrome`（M283 后 `paint` 过门、`blob`/`ink`/`inkMass` 仍 fail，本批未重跑浏览器、像素不变）、GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M281 严格一致 5/9、原生确定 4/9；`pageerror=0` 子项 9/9，本批未重跑）、M3 微信四层证据（L1 静态 + M288 R1 一轮 L3 启动器探针 + M296 L4 探针/矩阵模板（纯函数、恒 pending），EV-WASM-01/EV-FONT-01 仍 pending、无 L4 验收）仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。§5 的历史判定行经本批核对不变：M291/M298/M300/M296 均为纯 Node 等价/契约/模板证据（M300 浏览器逐次计数未回填、M296 真机层未验），不回改 §5「未达标/未通过」判定。后续项：干净负载窗全量复跑取 exit 0、M291/M298 浏览器冷挂载子段复测、M300 浏览器逐次 `texSubImage2D` 回填、M296 真机逐格回填、M297（PR #82）定向/全量复跑对账、M301 若合入另批记账（均按 owner 推进）。

### 14.59 M297/M304/M306/M305/M307/M301 同步、PR #82–#87 对账、M303 负载污染与 M308 安静窗证据、`594a60c` 全量复跑与附带文件处置

> 本节登记 PR #82–#87 公开轨对账、M303/M308 两份只读 survey 证据、本任务在 `594a60c` 的全量复跑、增量对账与资产计数、README/AGENTS 现行计数处置。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、`sha256sum`+`wc -c`、内层仓本地 `main` 与分支 tip 直读、wt-297/301/303/305/307/308 gitignored `out/` 产物直读）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值、未新建任何 `docs/*.md`**。**证据分层**：git 图/代码/测试直读标【代码实证】；参考窗墙钟/像素标【报告实测·参考窗】并写明 `windowValid`；构造了无效窗（M303）与安静窗旁证（M308）的区别须随数字一并引用。**M1/M2/M3 仍未整体通过。**

#### A. PR #82–#87 与 Tower 头对账【代码实证】

- 内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读（仅输出编号/SHA/状态）：#82 M297 merge `a6719b72a528`（2 files +481/−60，01:56:25 +0800，tip `0172907`）、#83 M304 squash `14f3868`（5/+73/−3，02:18:03，tip `afb3bb3`）、#84 M306 merge `de14820`（12/+157/−44，02:20:32，tip `c4430c9`）、#85 M305 merge `f7bf306`（3/+614/−43，02:21:30，tip `b587082`，tip parent `14f3868`，merge 树含前序合入即 #84 的 12 文件）、#86 M307 merge `9fb713c`（3/+110/−7，02:21:37，tip `c56142e`，tip parent `14f3868`，merge 树含前序合入）、#87 M301 merge `a02b24a5134a`（6/+566/−11，02:24:41，tip `27a3afc`，parents `9fb713c`+`27a3afc`）——六个 PR 全部合入 `main`，`main` HEAD = `a02b24a`。Tower `594a60c` 合入序为 M297（`dd3e560`，01:54:23）→M304（`1f1f364`，02:16:59）→M306（`f747afd`，02:18:26）→M305（`bf2b2b6`，02:19:01）→M307（`2615d52`，02:19:33）→M301（`594a60c`，02:23:07）（6 merge + 0 非 merge，与公开轨 PR 号序 #82–#87 一致，#83 为 squash）。**简报口径订正**：§7.16 记 M297（`dd3e560`）为写作期间合入、M301 尚未合入（tip `c92b3e3`）——本节按实查更新：M297/M301 均已合入两轨（M301 Tower 分支经 rebase 后 tip 为 `70b34ed`，PR tip 为其 squash 形态 `27a3afc`）；M308 简报称在途，落笔时已交卷（mission 全 task 勾选、wt-308 HEAD=`2615d52`、`2615d52:audit` 树上双跑产物直读一致），按已交卷参考窗 survey 记账（见 C），仍恒 `windowValid=false` 不升级。两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】。`04f9425..594a60c` 树差 30 文件 +1997/−164（其中 docs 5 文件 +73/−3 为 M304 的 §7.16/§2.20/§14.58 与 README/AGENTS），本节不重复 §14.58 内容、仅对账。

#### B. M297/M304/M306/M305/M307/M301 落点（Tower merge / PR / 分支）【代码实证】

- **M297（PR #82，tower `dd3e560`，分支 `9df15ad`+R1 `fc895cd`）**：`tools/m1/visual-evidence-capture.mjs` DOM-mirror 文本改 preset 槽位几何逐字绝对定位（`computeTextSlotGeometry` 同源 advance）+ R1 不可见文本盒裁剪（`overflow:hidden` 祖先全裁剪排除、披露 `fully-clipped`）+ 校准空间统一（页内 alphabetic baseline 对齐图集 quad 基线）；`test/m1-gate/visual-evidence-capture.test.mjs` 16→21 项（+5）。参考窗（Chrome 159.0.8154.113 + AMD D3D11，1 slot 非独占，`windowValid=false`，wt-297 `out/m297-visual-evidence/m264-visual-evidence-results.json` 本任务直读）：`vsChrome`（`goldenKind:'dom-mirror'` 非 official golden）`paint` 0.00001822821728034998/0.00007291286912139993（过门）、`blob` 7/49（门 ≤16，DPR2 红）、`ink` 0.6848244756221686/1.4142413058763763（门 ≤0.5 红）、`inkMass` 0.21740721539446972/0.2993855257168949（门 ≤0.15 红）；`box` PASS（`maxDelta 0.01437`）、`irVsOld` 双 DPR `deltaGt4=0`/`maxDelta=0` PASS、定向 `test/m1-gate` 106/106 exit 0（wt-297 `m297-m1gate-tests-final.log` 尾行）。较 M283（`blob` 75/379、`ink` 4.5、`inkMass` 0.4147/0.3921）大降：约 11px 镜像偏移已消除，残差转为已绘制字形栅格差（M307 处理）。**dom-mirror 非正式门，不得写成 `vsChrome` 通过。**
- **M304（PR #83，tower `1f1f364`，分支 `40ea9de`+R1 `fa8aeee`）**：docs sync 5 文件 +73/−3（`09` §7.16、`10` §2.20 + 文首基点注记 + §9.1.2 路径清单、`11` §14.58、README/AGENTS 计数指针至 `04f9425` 三跑），仅交叉引用本节不重复记账；其全量三跑（默认 3848/3837/9/2 exit 1、并发 2 两跑 3848/3845/1/2 exit 1）为本节增量对账基线。
- **M306（PR #84，tower `f747afd`，分支 `110c62f`+r2 `c3280eb`）**：`crates/audit-layout-kernel/src/` 9 文件 + dist wasm——`flex.rs` gridAutoFlow ASCII 比较删 Unicode lowercase 链；`lib.rs`/`layout/mod.rs`/`v2_template.rs` 窄化为 `pub(crate)` DCE 不可达 serde_json Value 路径（−1,446 B）；`style.rs` `contains_sub` 字节窗搜索替代 `str::contains(&str)` 单态化；`grid.rs` track_min 后缀剥离循环；`compiled_style.rs`/`inline.rs`/`intrinsic.rs` 配合同步。**R1（`110c62f`）** 573,656 B / `992c595b…`（touched 统计时点：180→171 函数、bodysizes 298,840→292,359 B、V8 codesizes 781,944→772,224 B，`--trace-wasm-compilation-times`）；评审 P1-1 证伪其 `fs_parse_number` 直 f32 解析（Rust↔JS `fontMetricsId` 双重舍入不一致，7 例：`oblique 0.3turn`/`0.123456789turn`/`1.0000000596046448deg`、fontSize 双重舍入 + `1e39px`、fontStretch `/`letterSpacing`），**r2（`c3280eb`）** 恢复 `Option<f64>` 解析终值 **575,947 B / `fd143c86aa9666c49234cb3a0b72f6bcdbee43669343a4e98b526f9721b6ac82`**（较 584,723/…53f −8,776 B；+2,291 B 恢复差未重测 touched），exports 23/imports 0、离线重编逐字节一致；新增 `test/layout-l2-own/font-signature-parity.test.mjs`（2 项，R1 产物红/终版绿）、同步 `hygiene` 钉值（精确等值钉 575,947 B + sha 钉 `fd143c86…`，预算 ≤584,723 B）。`cargo test --offline --locked` 60 passed/0 failed；定向 294 tests/291 pass/0 fail/3 skipped exit 0（提交信息实读，首跑 41.92ms 撞 40ms remount 守卫、洁净复跑中位 17.65ms）。**纯 Node/构建证据，浏览器冷首调收益未单独证**【未证实待验】（M308 `auditStepMs` 9.3 单样本旁证见 C）。
- **M305（PR #85，tower `bf2b2b6`，分支 `983188d`+R3 `95859fb`）**：`kernel/session.mjs`（别名直读、零输入快路径、单遍 styleBuf 记录收集、预分配 `_buildFullRecords`）+ `own-kernel-bridge.mjs`（提升 textProvider/rootPx、visitedKeys 并入 byKey、单次 `String()`、内联 box-shorthand）+ R3 懒文本转换与牙齿；新增 `test/mountir-kernel/m305-cold-js-path.test.mjs`（11 项）。fresh-process 冷计时（wt-305 `out/m305-before.log`/`m305-after1b.log` 本任务直读，n=9 中位）：before→after `syncTotalMs` 172.34→79.31、`bridgeTotalMs` 106.11→46.98、`toLayoutMs` 16.80→7.30、`buildModelMs` 15.94→6.78、`writeStyleBufferMs` 11.25→5.03、`auditStepMs` 42.22→19.63（wasm 冷编译子段口径漂移大）、`normalizeMs` 15.40→6.90；定向 `test/mountir`+`test/mountir-kernel` 267/267 exit 0（`m305-full.log` 尾行）。**纯 Node 口径，浏览器收益待 M308 旁证、正式窗未证**【未证实待验】。
- **M307（PR #86，tower `2615d52`，分支 `42082a3`）**：`prototypes/mountir/text-atlas.mjs` 烘焙字号 24→48px（`ATLAS_CELL_W=48*2/3=32`、`ATLAS_CELL_H=48*3/2=72`，95 字 × 16 列 × 6 行 → 图集 **512×432**，原 256×216）、`visual-evidence-capture.mjs` 基线公式参数化（`ATLAS_FONT_SIZE*0.35`，3 处注释/公式同步）；新增 `test/mountir-kernel/m307-atlas-resolution.test.mjs`（4 项）。同口径参考窗复跑（wt-307 `out/m307-visual-evidence/` 本任务直读，Chrome 159 + AMD D3D11，`windowValid=false`）：`vsChrome` DPR1/DPR2 `paint` 0.00001822821728034998/0.00007291286912139993（与 M297 逐字相同）、`blob` 7/**49 不变**、`ink` **0.3769859278298415/1.0020335659719863**（M297 为 0.6848244756221686/1.4142413058763763）、`inkMass` **0.08898908400569527/0.14819952111213275**（M297 为 0.21740721539446972/0.2993855257168949）；`irVsOld` 双 DPR 0/0 PASS、`box` 不变。判定：DPR1 `ink`/`inkMass` 双双过门、DPR2 `inkMass` 0.148 压线过门（门 0.15）、DPR2 `ink` 1.002 与 `blob` 49 仍红——**`vsChrome` 整体仍 FAIL**；残差行直读（`perDpr.2.arms.vsChrome.inkMassRows` 25 行全部参评、`skippedLowMassBands=0`）：DPR2 `inkMass` 最差两行 `hud:leftCrownText` ratio 1.148、`hud:rightCrownText` 1.136（DPR1 最差同为 `hud:leftCrownText` 1.089、`hud:rightCrownText` 1.058）；`card-1:levelText` 1.118 与 `card-6`/`card-7` 并列为 card-* 16px 行最高之一、`card-0` 1.104 与 `card-5` 并列约第 8–9 位。**`blob=49` 定位（M307 交卷）**：DPR2 两块 49px 连通域在设备 [473,1505,10,13] 与 [473,1522,10,13]（CSS x≈241.5），即 `elixirBar` 进度填充右缘（24+290×0.75=241.5 分数边缘 + 半径 8 圆角）AA 覆盖差——金侧 Chrome CSS 盒锐边 AA、候选 SDF 圆角 AA，与文字/图集无关（DPR1 同处两块 7px）；因此 M307 图集改动不影响 `blob`。图集放大真实降低墨量残差（引擎侧保语义修复，非镜像口径调整），但仍属 dom-mirror 参考窗、非正式门。
- **M301（PR #87，tower `594a60c`，分支 `81816e4`+R1 `70b34ed`，PR tip `27a3afc`）**：新增 `tools/m2/settle-wait.mjs`（126 行：`SETTLE_WAIT_MS=3500` 共享截止、有限动画过滤 infinite 后 await `finished` 双趟 + 双 rAF、无限动画 seek 相位锚点仅快照期间 pause、`timedOut`/`timedOutCount` 回执）、`remote-worker.mjs` 每步快照前对称 settle（旧固定 320ms 等待删除、内部截止 LOG 可见）、`trajectories.mjs` metro 菜单轨迹收口 + clash 退出键序订正（可见路径，R1 analytic 零容差守卫）、`run-m2-dual.mjs` 步超时接线；新增 `test/m2/m301-settle-trajectory.test.mjs`（15 项）+ `m281-trajectories-compare.test.mjs` 订正。定向 `test/m2` 57/57 exit 0（wt-301 `m301-m2-tests.log` 尾行）。远端 sweep 两跑（wt-301 `out/m301-sweep-run1` 2026-12-25T17:49Z / `out/m301-sweep` 18:07Z，本任务直读，两跑总览逐字相同）：`bridgeInstalled` 9/9、全部臂 `pageErrors` 0、`nativeDeterministic` **7/9**、`bridgeMatched` **7/9**（较 M281 的 5/9·4/9 进步：metro 转双确定；`fruit-ninja` 转确定为 settle 生效例证；`boxhead` 首个 native 臂自带 console error 1 条（`consoleErrors={native:1, nativeAgain:0, bridge:0}`、`pageErrors` 各臂 0、`bridge` 0）、不影响确定性计数）。**仍红**：`clash-royale`（`#0 title-stable` 两遍 `rect.y` 差在 0.08px（252.97↔253.05）与 5.07px（248.75↔253.82）两跑间轮换、settle 未消除）、`random-dice`（菜单演示对局随机浮字、属 B 项裁决未做）。**M2 硬门未达成（7/9 ≠ 9/9）**；远端参考采集非正式门（`audit-with-browser-lock` 锁内采集、不测 frameMs）。

#### C. M303 负载污染无效窗与 M308 安静窗双跑证据【报告实测·参考窗】

- **M303（只读 survey，wt-303 HEAD=`04f9425`，无提交）四跑墙钟全部无效【报告实测·无效窗】**：产物 `out/m303-local-own-rust{-run1,-run3,-run4}` 本任务逐份直读（加载 wasm 584,723 B/`cb125300…`，`windowValid=false`/`formalWindow=false` 恒定）：主跑（17:50Z）DPR1 复跑中位 231.4（样本 [215.7, 229, 231.4, 309.6]）、run1（17:49Z）DPR1 123.3/DPR2 83.4、run3（18:04Z）DPR1 54.4/DPR2 57.1、run4（18:05Z）DPR1 118.8/DPR2 68.0。简报称「仅 run3 CPU 21.7% 略干净」与直读订正：run3 只是四跑中最低，仍较 M289（50.4/44.5）高、且同期主机被他方 `node --test` 全量（含 M304 三跑）负载占用——**整批墙钟与 mountTiming 子段差不得作 M291/M298/M300 的 before/after 结论**，至多证明「该负载窗内冷挂载量级在数十至两百余 ms 散布」。**非计时结论有效**：run3 bundle/results 直读 M300 新键在真实浏览器内非 null——`texSubImage2DCalls` 冷挂载 DPR1=1/DPR2=1（`coldMount.perDpr.1/2.texSubImage2DCalls` 均为 1；`hudBurst`=6、`scroll`=1）、real-AIR1 DPR1=3/DPR2=3（`realAir1.clashRoyaleAir1.texSubImage2DCalls`），冷挂载 `glyphAtlasLazyBakedGlyphCount`=0、real-AIR1 窗口增量 3/总量 3（`glyphAtlasLazyBakeMeasureTextCallsTotal`=3、`glyphAtlasAccountingConsistent=true`）。§14.58「M300 浏览器逐次计数未回填」据此补参考窗回填（非正式窗数字）。
- **M308（只读 survey，wt-308 HEAD=`2615d52`，简报称在途、落笔时已交卷；无提交）安静窗双跑【报告实测·参考窗】**：产物 `out/m308-run1-backup`（18:22Z）+ `out/m308-local-own-rust`（18:23Z）本任务直读（加载 wasm 575,947 B/`fd143c86…`、FontShaper 120,527 B 核对一致）：分跑分口径（`mountTiming.syncTotalMs` 为报告行「主运行 syncMs」、`coldSyncMs` 为冷挂载总时）：run1（`m308-run1-backup`）`coldSyncMs` 49.7/44.5、`syncTotalMs` 48.1/43.1、复跑中位 44.1/46.8（样本 [39.9,42.5,44.1,48.1]/[40.7,43.1,46.8,47.8]）；run2（`m308-local-own-rust`）`coldSyncMs` 48.2/47.0、`syncTotalMs` 46.7/45.6、复跑中位 46.7/46.4（样本 [42.8,46.3,46.7,47.2]/[43.7,45.6,46.4,51.9]）；保守取两跑 `coldSyncMs` max **49.7ms**（run1 DPR1；非主跑 `syncTotalMs` max 48.1）；子段（第二跑 DPR1 主跑）`bridgeLayoutFullMs` 23.4、`auditStepMs` 9.3、`buildModelMs` 4.5、`toLayoutModelMs` 3.1、`writeStyleBufferMs` 2.2、`poolSyncExcludingApplyMs` 1.1、`glyphAtlas.totalMs` 6.1（DPR2 6.4）——对 M289 子段（bridge 26.4/19.6、auditStep 11.6/8.0、buildModel 5.1/3.9、atlas 6.7/5.6）仅同量级，48px 图集未见数量级上升（仅 2 跑，结论强度低）。M300 新键复现（`texSubImage2DCalls` 冷挂载 DPR1=1/DPR2=1、`hudBurst`=6、`scroll`=1，real-AIR1=3/3；`glyphAtlasLazyBakedGlyphCount` 懒烘增量 3/总量 3、`glyphAtlasLazyBakeMeasureTextCallsTotal`=3、`glyphAtlasAccountingConsistent=true`）。两跑均 `windowValid=false` 非正式窗、≤20ms 未达标（49.7 ≈2.4×）：M305/M306 的浏览器侧收益至多子段同量级小降【估算/推断】，跨轮单样本差（49.7↔50.4）不得写成确定下降或达标。

#### D. 全量复跑（`594a60c`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与两跑结果**：在 `594a60c` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行（日志均重定向后取真实退出码）：**跑 1** `node --test --test-concurrency=2`（日志 `/tmp/m309-full-c2.log`）：**tests 3885 / suites 0 / pass 3883 / fail 0 / cancelled 0 / skipped 2 / todo 0 / duration_ms 168993.2121 / exit 0**；**跑 2** 默认并发 `node --test`（日志 `/tmp/m309-full-default.log`，紧接跑 1 后在本机他方负载窗内）：**3885 / 3881 / 2 / 2 / duration_ms 82844.3509 / exit 1**（唯一失败 2 项：`P1-3 后代链未命中性能`（`css-state-compiler/r1-review-regression`，1203.7893ms）与 `frozen 29-component mount`（`kernel/style-text-encode-cache`，remount 中位 40.58ms ≥ 40ms 守卫、490.1313ms）——均为既有墙钟预算齿，非本批 M297/M301/M305/M306/M307 引入的功能回归）。2 项 skipped 为既定远端 opt-in（默认关闭）。**隔离复测**（`node --test --test-concurrency=1 --test-name-pattern="P1-3 后代链未命中性能|frozen 29-component mount"` 两文件，日志 `/tmp/m309-isolated.log`）：**2 pass / 0 fail / exit 0**（P1-3 best 100 次 71.59ms <200ms 门、单次均值 0.7159ms；frozen remount 中位 5.27ms << 40ms），证实跑 2 两红为负载墙钟抖动、非确定性失败。增量对账（`git grep` 顶层 `test(` 静态计数 `04f9425` 3740 → `594a60c` 3777，净 **+37** = M297 `visual-evidence-capture` +5（16→21）+ M301 `m301-settle-trajectory` 15 + M305 `m305-cold-js-path` 11 + M307 `m307-atlas-resolution` 4 + M306 `font-signature-parity` 2；`hygiene` 与 `m281-trajectories-compare` 净持平），与全量基线 3848→3885 的 +37 一致（helpers 等非 `.test.mjs` 文件计入裸 `node --test` 的既有口径不变，两跑 tests 总数均为 3885 互证）。定向 smoke：`node --test test/smoke.test.mjs --test-concurrency=1` **6/6 exit 0**（日志 `/tmp/m309-smoke.log`）。本节如实登记：并发 2 口径 exit 0（3883 pass）、默认并发 exit 1（3881 pass、2 项墙钟齿）——**不得只引用 exit 0 一跑掩盖另一跑**；在干净负载窗默认并发复跑取 exit 0 仍待下批（与 §14.58 三跑同类既定风险）。**这是纯 Node 测试套件证据，不得写成 M1/M2/M3 里程碑硬门全过**。

#### E. 资产计数、wasm 更新结论、本任务改动与自检

- **资产计数（`594a60c` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变，无新测试目录）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 更新：`audit_layout_kernel.wasm` **575,947 B** sha256 `fd143c86aa9666c49234cb3a0b72f6bcdbee43669343a4e98b526f9721b6ac82`、`audit_font_shaper.wasm` **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`（本任务 `sha256sum`+`wc -c` 复算一致）。历史 584,723 B/`cb125300…`（M285 时点）、573,656 B/`992c595b…`（M306-R1 已证伪中间值）与更早 677,514 B、590,910 B、105,858 B 均为时点快照保留不回改。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.17）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M309 基点注记、新增 §2.21）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.59）、`audit/README.md` 与 `audit/AGENTS.md`（现行 wasm 表述更新为 575,947 B/`fd143c86…`、当前全量计数指针更新至 `594a60c` 复跑口径，历史数字保留）五文件，纯 LF（自检见交卷记录：`git diff --check` 与 CR 字节扫描），未改 `reports/`、未改任何硬门阈值、未启动浏览器/模拟器（全量日志落系统临时目录 `/tmp/m309-full*.log`，未入库）。
- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M308 安静窗保守 49.7ms、仍 ≈2.4× 门，非正式窗）/官方 golden `vsChrome`（M297/M307 dom-mirror 参考窗 DPR2 `blob` 49、`ink` 1.002 仍红，正式门未复测）、GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M301 后严格一致 7/9、原生确定 7/9、`pageerror=0` 子项 9/9，仍红 `clash-royale` 亚像素抖与 `random-dice` 演示层）、M3 微信四层证据（L1 静态 + M288 R1 一轮 L3 启动器探针 + M296 L4 探针/矩阵模板恒 pending，EV-WASM-01/EV-FONT-01 仍 pending、无 L4 验收）仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。§5 的历史判定行经本批核对不变：M305/M306 为纯 Node/构建证据（浏览器收益未单独证【未证实待验】）、M297/M307 为 dom-mirror 参考窗像素（非 official golden）、M301 为远端参考采集（非正式门）、M303 墙钟为无效窗——均不回改 §5「未达标/未通过」判定。后续项：干净负载窗全量复跑取 exit 0（或隔离确认墙钟齿）、`clash-royale` 0.08px 抖根因（settle 外几何确定性）、`random-dice` 演示层确定化裁决（B 项）、DPR2 `blob=49`/`ink=1.002` 残差定位、M296 真机逐格回填、M288 R2/R3 登录恢复后 L3 复跑（均按 owner 推进）。

### 14.60 M311/M312/M313/M314/M315 同步、PR #89–#92 对账、M310/M316 落笔时点在途与其后完成订正与 `216d2c6` 全量复跑

> 本节登记 PR #89–#92 公开轨对账、M311 冷 JS 第 2 轮、M312 blob 归零、M313 安静窗只读 survey（无提交）、M314 wasm touched 第 3 轮（含 R1 分隔符坑位 → R2 修复）、M315 基线吸附的证据，以及本任务在 `216d2c6` 的全量复跑、增量对账与资产计数、README/AGENTS 现行计数处置。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`/`git diff --stat`、内层仓本地 `main` 与分支 tip 直读、wt-311/312/313/315 gitignored `out/` 产物直读、wasm 字节与 SHA-256 复算）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值、未新建任何 `docs/*.md`**。**证据分层**：git 图/代码/测试直读标【代码实证】；参考窗墙钟/像素标【报告实测·参考窗】并写明 `windowValid` 与成绩口径（wt-312/315 为 dom-mirror 同浏览器合成参照，**不是 official golden**）。**落笔时点（03:2x +0800）M310（M2 残差）与 M316（post-M314/M315 安静窗 survey）尚在途、仅按在途记账；其后均已完成（M316 `merged`、M310 `completed`），本批 R1 已按当前事实补记其结果、并保留落笔时点快照说明**（见 F）。**M1/M2/M3 仍未整体通过。**

#### A. PR #89–#92 与 Tower 头对账【代码实证】

- 内层仓 `Fzcpp/audit` 本地 `main` 已合并提交直读（仅输出编号/SHA/状态）：#89 M311 merge `5629567`（02:47:14 +0800，tip `a83f5ef`，parents `68bf077`+`a83f5ef`）、#90 M312 merge `2e4846f`（02:47:59，tip `83d83ef`，parents `5629567`+`83d83ef`）、#91 M314 merge `aa5c8e8`（03:22:39，tip `fa1cbfb`，parents `2e4846f`+`fa1cbfb`）、#92 M315 merge `348b297`（03:23:24，tip `a4ef62a`，parents `aa5c8e8`+`a4ef62a`）——四个 PR 全部合入 `main`，`main` HEAD = `348b297`。**命名说明**：PR #91 的分支名带 `m315-audit-step-...`、PR #92 的分支名带 `m316-vschrome-ink-...`，均为历史分支名沿用；内容上 #91 是 M314（wasm 收缩）、#92 是 M315（基线吸附，tip 提交标题即 `M315`），mission 编号以 tip 提交与本节登记为准；M316 survey 落笔时点尚在途、其后已 `merged`（见 F）。**其后 PR（晚于 `348b297`、不在本节 PR #89–#92 对账范围）**：tower merge `d2d8e6f`（03:33:39 +0800，M310，tip `3ed73bf`）与内层 PR #93 merge `b261c02`（03:35:08 +0800，tip `68f56dd`）——本批仅补记 M310 结果，不回改上行对账（M310 两轨等价已由 Chief 对账：两补丁 sha256 `38cc90c2…` 一致、PR #93 tip tree 与 tower-base `3ed73bf:audit` 子树 `edbd131a…` 同值，仅 rebase 差异，见 F）。Tower `216d2c6` 合入序为 M309 docs sync（`5ea0cc7`，02:42:06）→M311（`deb5690`，02:45:37，分支 `12d0c9e`+R2 `f47a10f`）→M312（`6f7c091`，02:46:05，分支 `d8e07c2`）→M314（`402951d`，03:20:48，分支 `5c2284e`+r2 `f5fb7e0`）→M315（`216d2c6`，03:21:26，分支 `ee634da`），`594a60c..216d2c6` 的 `--first-parent` 为 **5 个 merge commit**（含 M309 本身），完整提交序另含 6 个分支提交（`7c24712`/`7baaa66`/`12d0c9e`/`f47a10f`/`d8e07c2`/`5c2284e`/`f5fb7e0`/`ee634da` 中非 merge 部分）；`594a60c..216d2c6` 树差 25 文件 +1536/−145。**简报口径确认**：任务简报称基点为 tower-base `216d2c6` / 内层 main `348b297`，与实查一致（`git rev-parse tower-base-20261224` = `216d2c6e86bf6f182e2c3fabd5bcaae43ba3252f`；内层 `main`/`origin/main`/`HEAD` 三者同为 `348b297573a9067c27a358ccc64f685b5bbddac3`）。两轨逐 blob 等价仍以 Chief 同步记录为准【未证实待验】；各 PR 的 CI checks、标签与评审评论本轮未逐项拉取【未证实待验】。

#### B. M311/M312/M314/M315 落点（Tower merge / PR / 分支）【代码实证】

- **M311（PR #89，tower `deb5690`，分支 `12d0c9e`+R2 `f47a10f`）draw-plan 池/脏队列/scratch 懒增长：内存分配量下降为【代码实证】，冷时间单项 delta 按 M311 R2 评审撤回归因【估算/推断】，浏览器以 M313/M316 为准【报告实测·参考窗】**：内层 2 文件 +395/−4（Tower 轨 `12d0c9e` 2 文件 +270/−4 + `f47a10f` 2 文件 +141/−16；公开轨 `a83f5ef` 为 squash/等价形态）。`prototypes/mountir/draw-plan.mjs` 改为懒增长：构造不再按 `capacity`（逻辑容量仍 16384、槽序号映射仍全尺寸）预分配 `slotF32`/`packedF32` 大池与 `capacity*32` 脏队列（脏队列起步 8192）、defer 路径文本 scratch 延至首次写入才分配；等价牙齿为旧尺寸参照臂 vs 优化臂在 mount（legacy + defer 双路径）、`updateSlot` burst 与 flush 下池字节/bindings/boxes/segments/dirty ranges 逐项一致。**R2（`f47a10f`，评审后修复）**：补 `applyKernelDrawList` 重绑路径的 `packedF32` 增长同步（M-2 潜在漂移）、内联脏扫描越过初始上限及多次翻倍增长（M-1/M-5），并把 R1 中选择谓词永不命中、断言从未执行的 defer-scratch 测试改为真实执行（P2-1）。新增 `test/mountir-kernel/m311-cold-js-round2.test.mjs`（11 个顶层 `test()`；文件内第 12 处 `test(` 为错误正则字符串，非测试）。**分配量（【代码实证】）**：`slotF32`/`packedF32` **851968→26624 floats**（16384×52→512×52）与 dirty **524288→8192 项**，由 M311 R2 评审算术复核（`review-feat-m311-mountir-cold-js-round-2-drawplanmou-m311-rev-r2-r1.md` P2-2：交卷报告已撤回 -19.6% 归因、冷时间单项 delta 标【估算/推断】，Decision 记「Node 仅约 -4% 噪声量级」）。**冷时间仅作原始日志记录、不可归因【估算/推断】**：fresh-process 纯 Node 冷计时（wt-311 `out/m311/` 直读，n=7 中位，`cold-bench.mjs` 每轮新建 page 首挂）`before.log`（02:30:49）→`after.log`（02:33:09）：`syncTotalMs` 111.09→41.15、`drawPlanMount` 16.67→6.24、`poolSync` 8.29→3.37、`normalizeMs` 9.45→3.77、`runtimeAndTemplatePrepMs` 1.68→0.76、`mountInstancesMs` 99.42→36.23、`wall` 117.48→43.83、`auditStep` 25.17→10.39；但同目录 `before2.log`（02:33:21，与 `after.log` 同分钟、紧邻其后）同口径中位为 `drawPlanMount` **7.76**、`syncTotalMs` **49.59**、`auditStep` **11.93**、`poolSync` **3.84**（本批 R1 直读七行复算：drawPlanMount 排序中位 7.7629、syncTotalMs 49.5911、auditStep 11.9289、poolSync 3.8421），与 `after.log` 中位（6.24/41.15/10.39/3.37）接近——before 两批自身墙钟差（02:30 批次中位 sync 111.09 vs 02:33 批次 49.59）已超 before→after 差量级，`wall`/`auditStep` 大差含主机/JIT 状态漂移（M311 未动 wasm/内核），**不得再以 `drawPlanMount`/`poolSync` 纯 Node 对账作 JS 段收益结论**（仅分配量下降与等价断言可引）；定向 `test/mountir`+`test/mountir-kernel` **221/221 exit 0**（wt-311 `m311-suite.log`/`m311-suite2.log` 尾行）。浏览器侧以 M313 为准（同量级，见 C）并由 M316 复核（见 F），**不得写成浏览器冷挂载已达 ≤20ms 或确定下降**。
- **M312（PR #90，tower `6f7c091`，分支 `d8e07c2`）轴对齐盒整数 CSS px 吸附 + 镜像 fill 圆角：`blob` 7/49→0/0，`vsChrome` 仍因 DPR2 `ink` 红【代码实证 + 报告实测·参考窗】**：3 文件 +208/−7（tip `83d83ef`）。`prototypes/mountir/shaders.mjs` 顶点着色器对「非 glyph（primMode 5 豁免）且 linear 为恒等」的轴对齐盒按 Blink `PixelSnappedIntRect` 口径把平移后四边各 `floor(v + 0.5)` 半入吸附到整数 CSS px，SDF 盒与光栅 quad 共用吸附后几何（`size = snappedHi - snappedLo`）；`tools/m1/visual-evidence-capture.mjs` 的 DOM 镜像让 progress fill 子元素继承 preset 圆角（`elixirBar` 8px、`card-*:rarityBar` 3.5px，半径 0 不发 `border-radius`），fill 布局宽仍为精确 `290×0.75=217.5`、逻辑盒仍分数（box 臂读 `getBoundingClientRect` 不受像素吸附影响）。吸附常数来自真实 Chrome 159.0.8154.113 探针（DPR2 圆角 fill 218×16 CSS、半径 8 CSS，track `rgb(41,20,66)`、fill `rgb(184,71,250)`；右缘 241.5→242 CSS）。新增 `test/mountir-kernel/m312-progress-fill-aa.test.mjs`（3 项）。同口径参考窗重采（wt-312 `out/m312-visual-evidence/` 本任务直读，2026-12-25T18:33:15Z，Chrome 159.0.8154.113 + AMD D3D11，1 slot 非独占，`windowValid=false`，`goldenKind:'dom-mirror'` 非 official golden）：`vsChrome` DPR1/DPR2 `paint` **0/0**（门 ≤0.005 过）、`blob` **0/0**（门 ≤16，此前 M297/M307 为 7/49，双双过门）、`ink` **0.376986/1.002034**（与 M307 逐字相同）、`inkMass` **0.088989/0.148200**（与 M307 逐字相同）；`box` PASS（`maxDelta 0.01437px`）、`irVsOld` 双 DPR `deltaGt4=0`/`maxDelta=0` PASS。判定：**`vsChrome` 整体仍 FAIL（仅 DPR2 `ink` 1.002 红）**，dom-mirror 参考窗非正式门，不得写成正式 `vsChrome` 通过；M307 的 `blob=49` 定位（`elixirBar` 填充右缘）至此闭环。
- **M314（PR #91，tower `402951d`，分支 R1 `5c2284e`+r2 `f5fb7e0`）`audit_step` touched 冷编译第 3 轮：575,947→565,236 B，R1 的 `fontFeatureSettings` 分隔符坑位经评审 P1-1 拦下并由 R2 修复【代码实证（构建实测）】**：内层 tip `fa1cbfb` 7 文件 +375/−85（`dist` wasm + `audit_abi.rs`/`compiled_style.rs`/`grid.rs`/`style.rs` + `font-signature-parity`/`hygiene` 两测试）。**R1 手法**（`5c2284e`，产物 565,141 B / sha256 `617bed4d840fb4eebc80986ba3330f70840ff5f6e4d404b10d4cea38c334f414`）：`compiled_style` 删除可达的 `format!`/`write!`/整数 Display（`style::push_u32_dec`、`key_value_string`、`fs_i64_to_string`），使 `core::fmt` 脱离 touched 集；字体子解析器加 `#[inline(never)]` + 空/默认短路（默认样式永不编译 family/weight/style/stretch/spacing/enum/variant-numeric/features 子路径）；`field_index` match 改对排序后 `FIELD_SORT_ORDER` 的二分搜索；`from_typed_entries` extras 分支抽 `#[inline(never)]` 助手；`style::contains_sub` 加 `#[inline(never)]`、`resolved` 仅当首字节为 c/C/m/M 才探 `math_function`；`grid`/`audit_abi` 手工拼后缀/路径字符串避开 `format!`；`SessionTree::with_capacity` + `store_session` 预尺寸 maps/Vecs（冷路径不再 `reserve_rehash`）、`children_map` 只留可达性（删未用排序/元组）、小 children/roots（≤16）稳定插入排序。**R1 坑位（已修，勿复现）**：`fs_push_feature_rep` 经 `key_value_string` 以 `=` 拼接 feature 条目（`tnum=1`），而 JS oracle 与 Rust 基准均用空格分隔（`tnum 1` 的 `tag + ' ' + value`），`FontSignature` 键不一致导致每个解析出 feature 条目的样式在 `decode_style_typed` 被拒、整树 `PROTOCOL_ERROR`（status=2 / 0 盒）。**R2 修复**（`f5fb7e0`）：feature 条目恢复手工单空格拼接，`key_value_string` 的 `=` 仅留给 7 个 key=value extras；终值 **565,236 B / sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`**（565,141 B 为已证伪中间值、575,947 B/`fd143c86…` 为 M306 时点快照，均保留不回改），+95 B 修复差，两次全新离线重编逐字节一致，exports 23 / imports 0，仍在 584,723 B 预算内；`fs_parse_number` 保持 `Option<f64>` 解析 + `as f32`（M306-r2 的 f64 双重舍入教训未回退）。同 harness 测量（冷编译 + 11 节点 `buildMixedTree` 经真实 bridge + dispose，`--trace-wasm-compilation-times`，各 3 跑）：touched Liftoff 函数 **172→152**、bodysizes 293,896→260,668 B、V8 codesizes 775,888→696,456 B（**−10.2%**）、模块函数数 504→483；wasm 文件 575,947→565,141 B（R1 时点；R2 终值 565,236 B）。fresh-process 探针冷挂载中位 29.56→28.06ms（各 5 跑，非隔离主机、整数毫秒和 4→3，粗口径）。新增 feature parity 回归：`test/layout-l2-own/font-signature-parity.test.mjs` 增 `FEATURE_PARITY_CASES` 7 例（`tnum` 1 / `liga` 0+`kern` on / 裸 `tnum` / `007` / 单引号 tag / 重复 tag / 与 combo extras 组合；R1 破损产物上 status=2 盒 0、终版 status=0 盒 2），`hygiene` 钉值同步 565,236 B + 新 sha（预算 ≤584,723 B 不变）。验证：`cargo test --offline --locked` **60 passed / 0 failed / exit 0**；R2 定向 `test/kernel`+`test/layout-l2-own`+`test/mountir-kernel`（concurrency=1）**324 tests / 321 pass / 0 fail / 3 skipped / exit 0**（R1 时点为 323/320/0/3，两跑制；首跑曾有 m270 墙钟齿 1.56ms vs 1.5ms，隔离 3/3 PASS）。**纯 Node/构建证据；浏览器 `auditStep` 冷首调收益其后经 M316 安静窗复测仍未成可辨识下降（见 F，落笔时点标【未证实待验】）**，不得写成冷挂载已达标。
- **M315（PR #92，tower `216d2c6`，分支 `ee634da`）字形 quad 基线整数 CSS 吸附：DPR2 `ink` 1.002→0.517，仍红 0.017【代码实证 + 报告实测·参考窗】**：10 文件 +483/−41（tip `a4ef62a`）。根因（wt-315 探针实测，Chrome 159）：Chrome DOM 文本基线按整数 CSS px 绘制（半 CSS px 阈值整步移动），canvas 2D 图集烘焙同理把设计基线 52.8 栅格化到行 53；而旧实现图集采样的等效基线为 `(53−0.5)/(72−1)×quadH = 1.10915×fontSize`（设计值 1.1×fontSize），DOM 镜像又恒画 `round(designBaseline)`，两者在 24px 字号差 +1.24 设备 px、16px 差 −0.51 设备 px（DPR2）。修复：`prototypes/mountir/text-atlas.mjs` 显式整数烘焙基线 `ATLAS_RASTER_BASELINE = 53`（`ATLAS_BASELINE_OFFSET = 52.8` 保留为设计值，`bakeGlyphsIntoAtlas` 在 `origin.y + 53` 烘焙），`glyphQuadBaselineOffset(quadH) = ((53−0.5)/(72−1))×quadH`；`prototypes/mountir/draw-plan.mjs` 的 `computeTextSlotGeometry` 新增整数 `baselineY = Math.round(designBaseline)` 与吸附后 `startY`/`quadH`（`quadH` 至多吸收 1 CSS px 吸附余量，水平/步进算术不变），`startY + glyphQuadBaselineOffset(quadH) === baselineY` 精确成立，`snapKernelGlyphItem` 让 own-rust 内核字形项与原型 quad 写出同一吸附几何（非 glyph 项原样透传，退化/非有限量守卫不吸附）；`tools/m1/visual-evidence-capture.mjs` 的 DOM 镜像改以分数 `designBaseline` 为校准目标（保持 `textRect`/`baselineCss` 稳定），`baselineY` 整数仅作引擎吸附目标。锚点：timerText 24px 设计基线 41.4→41、`startY` 15→14、`quadH` 36.514；levelText 16px 125.6→126；elixirNum 768.4→768；costText 13.8→14；crown 42.2→42。新增 `test/mountir-kernel/m315-baseline-snap.test.mjs`（5 项，含 preset 全文本节点吸附不变量与 own-rust 端到端池字节对账）；`m278`/`m279`/`m287`/`m291`/`m307` 五个既有测试同步更新期望（+8/+5/+17/+18/+25 行级订正，非放宽断言）。同口径参考窗重采（wt-315 `out/m315-visual-evidence/` 本任务直读，2026-12-25T19:11:12Z，Chrome 159.0.8154.113 + AMD D3D11，1 slot 非独占，`windowValid=false`，dom-mirror）：`vsChrome` DPR1 `ink` **0.337444**（M312 为 0.376986，门 ≤0.5 过）、`inkMass` **0.068789**（M312 为 0.088989，过）；DPR2 `ink` **0.517170**（M312 为 1.002034，仍红，超门 **0.017**）、`inkMass` **0.134917**（M312 为 0.148200，过）；`paint`/`blob` 双 DPR **0/0**、`box` PASS（`maxDelta 0.01437px`）、`irVsOld` 双 DPR 0/0 不变。DPR2 `ink` 最差样本现为 `hud:leftCrownText` dy −0.517（其余行均 ≤0.41），M315/M316 简报口径记剩余 0.017 为栅格化极限【估算/推断】（M316 本身为冷挂载 survey、不裁决该像素残差）。判定：**`vsChrome` 整体仍 FAIL（DPR2 `ink` 0.517 > 0.5）**，且为 dom-mirror 参考窗非正式门；DPR1 `ink`/`inkMass` 改善真实（0.377→0.337、0.089→0.069）。

#### C. M313 安静窗 survey（只读，无提交）【报告实测·参考窗】

- **M313（mission `merged`，survey 无代码提交；分支 tip 即 `6f7c091`）post-M311/M312 安静非独占参考窗双跑**：wt-313 `out/m313-local-own-rust/` 本任务直读两独立进程（run1 `mountir-results-run1.json` 2026-12-25T18:49:05Z、run2 `mountir-results-run2.json` 18:50:15Z；`mountir-results.json` 与 run2 内容相同；均 1 slot、不持 `chrome.lock`、`windowValid=false` 非正式窗，加载 wasm 为 M306 时点 575,947 B）：分跑分口径 `coldSyncMs` 为冷挂载总时、`syncTotalMs` 为报告行主运行同步总时——run1 DPR1/DPR2 `coldSyncMs` **45.0/45.5**（`syncTotalMs` 43.7/44.1）；run2 `coldSyncMs` **48.8/47.3**（`syncTotalMs` 47.5/45.7）。保守取两跑 `coldSyncMs` max **48.8ms**（run2 DPR1），与 M308 保守 49.7ms（49.7/44.5 + 48.2/47.0）同量级——**M311 的纯 Node 冷路径收益未在浏览器侧形成可辨识的冷挂载下降**（跨轮 2 跑样本差在噪声内，不得写成「已确定下降」），**≤20ms 仍未达标（≈2.4×）**。子段直读（run1 DPR1）：`drawPlanMount` 6.2、`runtimeAndTemplatePrep` 6.4、`normalize` 3.1、`bridgeLayoutFull` 22.1（内 `auditStep` 8.6、`buildModel` 4.2、`toLayoutModel` 3.3、`writeStyleBuffer` 2.1）、`poolSync` 3.1（排除 apply 1.3）、`glyphAtlas` 5.5（`measureText` 4.3）——`drawPlanMount` 与 M308 的 6.7/5.8 同量级，M312 的着色器吸附未见冷挂载回归。附带正确性结论（非计时）：双跑 `instancesDrawn=333`、稳态 `drawCallsTotal=3`、字形图集子集烘焙 11 字形计数一致，功能与新键口径未回退。**其后 M316 复测（post-M314/M315）见 F**：有效两跑保守 46.1ms 与本节 48.8 同量级、仍 ≈2.3× 门，子段 delta 在噪声内。

#### D. 全量复跑（`216d2c6`，本任务独立实测）【代码实证（纯 Node 实测）】

- **命令与单跑结果（真实退出码 exit 1，不写成 exit 0）**：在 `216d2c6` 工作树 `audit/` 下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行默认并发 `node --test`（日志重定向到 gitignored `out/m317/full-node-test.log` 后取真实退出码）：**tests 3906 / suites 0 / pass 3902 / fail 2 / cancelled 0 / skipped 2 / todo 0 / duration_ms 83860.2315 / exit 1**。唯一失败 2 项均为既有墙钟/负载齿：① `M231 idle-GC 伪漂移回归`（`test/bench-baseline/m231-outer-cpu-probe-isolation.test.mjs`，fresh 子进程 pre 2.842ms → post 9.189ms、比值 3.2333 超 [0.75,1.25]）；② `stationary component ... O(1) idle ratio < 3x`（`test/fallback-circuit/delta-probe.test.mjs`，N=64 vs N=2048 比值 3.656）。紧接隔离复测（`node --test --test-concurrency=1 --test-name-pattern="M231 idle-GC|stationary component"` 两文件）：**2 pass / 0 fail / exit 0**（`duration_ms` 11755.5893），证实两红为全量并行负载下的墙钟抖动、非本批 M311–M315 引入的功能回归。2 项 skipped 为既定远端 opt-in（默认关闭）。**增量对账**（`216d2c6` 与 `594a60c` 两树逐 `.test.mjs` 文件 `^test(` 静态计数）：419→422 个 `.test.mjs` 文件、顶层 `test(` 3775→3796，净 **+21** = M311 新增文件 11 + M312 新增文件 3 + M315 新增文件 5 + `font-signature-parity` 2→3（+1，M314 feature parity）+ `visual-evidence-capture` 21→22（+1，M315 镜像测试）逐项对账；全量 tests 3885→3906 净增同为 +21，与本任务单跑 tests 总数一致。smoke 单独复跑 `test/smoke.test.mjs` **6/6 pass / exit 0**。上一已登记口径（M309，`594a60c`）：`--test-concurrency=2` 3885/3883/0/2 exit 0、默认并发 3885/3881/2/2 exit 1（`duration_ms` 168993.2121/82844.3509），与本节单跑互为时点快照，不互相覆盖。

#### E. 资产计数、wasm 更新结论、本任务改动与自检

- **资产计数（`216d2c6` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变，M311–M315 均在既有目录内改文件）、`reports/` **23 个目录**（未变，无新入库报告——M312/M313/M315 产物全在各自 worktree gitignored `out/`）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变，无新测试目录）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 更新：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **565,236 B** sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`（本任务复算 `wc -c`+SHA-256 一致，内层 `main` 与 Tower 树同值；575,947 B/`fd143c86…ac82` 为 M306 时点快照、565,141 B/`617bed4d…414` 为 M314-R1 已证伪中间值、584,723 B/`cb125300…53f` 与更早 677,514 B、590,910 B 均为时点快照保留不回改）、FontShaper **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e` 未变（本任务复算一致）。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（追加 §7.18）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M317 基点注记、新增 §2.22）、`audit/docs/11-EVIDENCE-LEDGER.md`（追加 §14.60）、`audit/README.md` 与 `audit/AGENTS.md`（现行 wasm 表述更新为 565,236 B/`223ba4bb…`、当前全量计数指针更新至 `216d2c6` 单跑口径并如实记 exit 1，历史数字保留）五文件，纯 LF（自检见交卷记录：`git diff --check` 与 CR 字节扫描），未改 `reports/` JSON、未改任何硬门阈值、未启动浏览器/模拟器（全量日志落 gitignored `out/m317/`，未入库；wt-311/312/313/315 的 `out/` 产物仅只读引用，未复制进本提交）。

#### F. 落笔时点在途与其后完成订正（M310/M316）【代码实证（mission 状态直读）+ 报告实测·参考窗/远程 sweep】

- **M310（M2 残差第 2 轮）落笔时点 `active` 在途、其后已 `completed`**：落笔时点（03:2x +0800）Tower mission 直读——前两项任务（复现根因、实现修复含 15–16 项牙齿测试）已勾选，远程 9 款 sweep 终跑与交卷两项**未勾选**，notes 记首轮 sweep 为 9/9 原生确定、8/9 桥臂一致（仅 boxhead 适配质量竞态）且终跑在途，本节原只登记「在途、终跑未出终报」、不预写其 sweep 结论。**其后已完成（本批 R1 按 tower 状态实查补记）**：mission **`completed`（4/4 勾选）**，notes 记 DONE `f79f693`（为 wt-310 本地提交；tower 轨 tip `3ed73bf` 为其重放提交，两提交主题相同但 SHA 不同、互非祖先。**Chief 已对账【代码实证（本批复算）】**：`git diff 594a60c..f79f693` 与 `git diff 216d2c6..3ed73bf` 的补丁 sha256 同为 `38cc90c2e1d41b92a0cfa0c99a99c2fe8909cfa65a4c8b7ca4c1a766fc5d9aba`，差异仅 rebase 到新基点；内层 PR #93 tip `68f56dd` 的 tree 与 tower-base `3ed73bf:audit` 子树同为 `edbd131a75341d19051f4cc1fc4146c3e4d5d7ce`。本节只记终值）；tower merge `d2d8e6f`（2026-12-26 03:33:39 +0800，parents `216d2c6`+`3ed73bf`）、内层 PR #93 merge `b261c02`（03:35:08 +0800，tip `68f56dd`）均晚于本节落笔/PR #89–#92 对账基点，仅补记结果。**终报（远程 sweep，严格口径）**：9 款 27/27 arms（`partial=false`）、`nativeDeterministic` **9/9**、`bridgeMatched` **9/9**、`bridgeInstalled` 9/9、`pageErrors` **0**、`failedSteps` 0、`seekPending` 0；对 M301 基线（27 臂、双 7/9）native/bridge 均 7/9→9/9（clash crown y=249.31 三臂一致、random-dice 经声明的 per-game `#floaters` 子树忽略区转绿且 `ignoreRects=false`/live 字段全局不变）。该 9/9 为远程 sweep 报告口径，**不据此写成 M2 正式窗硬门通过**（正式窗复测仍待做）；M2 上一已登记结论 7/9（M301，§14.59）至此更新，正式登记见下批 §14.61。
- **M316（post-M314/M315 安静窗 survey）落笔时点 `active` 在途、其后已 `merged`**：落笔时点 Tower mission 直读四项任务均未勾选（安静窗复测、子段核对、功能/新键复核、交卷均待做），其简报基线即 M313 的 run1/run2 `coldSyncMs` 45.0/48.8 与 45.5/47.3、`auditStep` 8.6/8.4、`drawPlanMount` 6.2/6.5（见 C），原记「M316 本身的复测尚未发生、M314/M315 浏览器收益待其裁决【未证实待验】」。**其后已完成（tower 状态 `merged`、四项均勾选；wt-316 `audit/out/` 三跑产物本批直读）**：run1（`m316-local-own-rust-run1/mountir-results.json`，generatedAt 2026-12-25T19:24:32Z，加载 wasm 565,236 B / `223ba4bb…7866`、FontShaper 120,527 B，`windowValid=false` 非正式窗）DPR1/DPR2 `coldSyncMs` **42.2/40.4**（`syncTotalMs` 40.9/39.2）、`auditStepMs` **7.4/6.9**；run2b（19:27:08Z）`coldSyncMs` **46.1/43.8**（`syncTotalMs` 44.6/42.4）、`auditStepMs` **7.7/7.9**；run2（19:25:27Z）被他方负载污染 `coldSyncMs` **104.3/104.9**（`auditStep` 16.7/16.9）剔除。有效两跑保守 max **46.1ms**（run2b DPR1），与 M313 保守 48.8、M308 保守 49.7 同量级，仍 ≈2.3× ≤20ms 门——**M314 浏览器 `auditStep` 冷首调收益经安静窗复测仍未成可辨识下降**（run1 `auditStep` 7.4/6.9 对 M313 的 8.6/8.4 为子段单样本差、跨轮噪声内【估算/推断】），**M315 对冷挂载无可辨识回归**；正式窗未复测，不得写成已达标。注意与 A 的命名说明区分：分支名含 `m316` 的 PR #92（`348b297`）合入的是 **M315** 内容，与 M316 survey 本身（已 `merged`）不冲突。
- **未变结论（含其后完成后的口径）**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M313 保守 48.8ms、M316 有效两跑保守 46.1ms 均仍 ≈2.3–2.4× 门，非正式窗）/官方 golden `vsChrome`（M312/M315 dom-mirror 参考窗 DPR2 `ink` 1.002→0.517 仍红，正式门未复测）、GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M310 远程 sweep 已达 9/9 报告口径、正式窗复测仍待做，见上）、M3 微信四层证据（L1 静态 + M288 R1 一轮 L3 启动器探针 + M296 L4 探针/矩阵模板恒 pending，EV-WASM-01/EV-FONT-01 仍 pending、无 L4 验收）仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。§5 的历史判定行经本批核对不变：M311–M315 均为纯 Node/构建或 dom-mirror 参考窗证据（非正式窗、非 official golden），M313 墙钟为安静窗旁证（2 跑同量级）——均不回改 §5「未达标/未通过」判定。后续项：M314/M315 正式窗复测（安静窗裁决已由 M316 给出「无可辨识收益/无回归」、正式窗仍待做）、M2 正式窗复测（远程 sweep 9/9 已出终报，见上）、`clash-royale` 0.08px 抖根因（settle 外几何确定性，M310 已以相位提交修复三臂一致、正式窗仍待验）、`random-dice` 演示层确定化裁决（B 项，M310 已以声明忽略区转绿、披露在案）、干净负载窗全量复跑取 exit 0（或隔离确认墙钟齿）、M296 真机逐格回填、M288 R2/R3 登录恢复后 L3 复跑（均按 owner 推进）。

### 14.61 M318/M321/M322/M324 同步、PR #95/#97/#98/#99 对账、survey M319/M323/M326 与 PR #96 getter 读序失败登记、`df5c3e3` 全量复跑

> 本节登记 PR #95/#97/#98/#99 公开轨对账、M318 native 页栅格（dom-mirror 参考窗全项过门）、M322 poolSync 骨架共享、M324 候选 5 证伪与 opt-in 接缝、survey M319/M323/M326，以及**未合入状态如实登记**：M320（tower `34bd7e2`、PR #96 `directed-tests` failure，getter 读序回归）、M327 修复复审中（R2 `171cec7b`）、M325 已合入补记（tower `492c59aa`/PR #100 `8ea1fb2`）、M328 复审中分支（R3 `f3753191`）。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`、`git merge-base --is-ancestor`、带 token GitHub API 只读实查 PR #95/#96/#97/#98/#99 与 check-runs、PR #96 job 日志直读、wasm 字节与 SHA-256 复算）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值、未新建任何 `docs/*.md`**。**证据分层**：git 图/代码/测试直读标【代码实证】；M318 像素为 dom-mirror 参考窗【报告实测·参考窗】（**不是 official golden**）；M319/M323 为 mission 简报给定、仓内无落盘产物，标【估算/推断】待原产物复算。**M1/M2/M3 仍未整体通过。**（R1 订正 2026-12-26：前轮以 spawn 快照 `c984ab02` 为基点并把 M321 记未合入，R1 去快照后改按 `df5c3e3` 与远端 `ea81e18` 实查订正，前轮 3958 口径作废，见 D。）

#### A. PR #95/#97/#98/#99 与 Tower 头对账【代码实证】

- 带 token GitHub API 只读实查 + 远端 `main` 直读（仅输出编号/SHA/状态）：**PR #95** M318 `merged=true`（merged_at 2026-12-25T20:10:47Z，merge `8e58873`，head `154ae94`，分支 `feat/m318-ink-dpr2-final-residual-native-size`）、**PR #97** M322 `merged=true`（2026-12-25T20:27:08Z，merge `73e5abc`，head `46b0963`）、**PR #98** M324 `merged=true`（2026-12-25T20:26:44Z，merge `b0b8ecb`，head `403f0ce`）、**PR #99** M321 `closed` 且 `merged=true`（2026-12-25T20:33:51Z，merge `ea81e18`，head `654b43d`，分支 `feat/m321-mountir-cold-js-normalize-template`），`base=main`；四 merge 均为远端 `main` HEAD `ea81e18` 的祖先（API `commits?sha=main` 直读 + 头 SHA 比对实查），四 PR head 的 `directed-tests`/`scope-guard` check-runs 均为 `success`。Tower 轨：`216d2c6..df5c3e3` 的 `--first-parent` 为 7 个 merge（`d2d8e6f` M310 → `5236e7d` M317 docs sync → `3eb339c` M318 → `34bd7e2` M320 → `84025d9` M322 → `b2d0cdd` M324 → `df5c3e3` M321；`34bd7e2` parents=`3eb339c`+`020168e`、`84025d9` parents=`34bd7e2`+`c3f40f8`，M320 的 tower merge 位于 M318 与 M322 之间——R2 订正：前轮计数误记 6、顺序误置 M322 之后），分支提交 M318 `702abe0`+`dbda8b8`、M322 `5b2d808`+`c3f40f8`、M324 `5ae0e96`、M321 `8efa2eb`+R2 `7d03d8c`，与 PR 号序 #95→#97→#98→#99 一致。**R2 补记**：落笔后 tower-base 已前进至 `492c59aa`（04:41:22 merge M325 `4ad2e7a3`），内层 PR #100 merge `8ea1fb2` 已合入远端 `main`（`D:/Projects2027/lowpoly-game/audit` 本地 `main` 直读 `8ea1fb2`）；M325 正式登记待下次 docs sync。**R1 去快照**：前轮工作树基点为 spawn 快照 `c984ab02`（主 checkout 未提交 WIP，`kernel/session.mjs`/`prototypes/mountir/own-kernel-bridge.mjs`/`src/lk2/frame.mjs` 共 +6/−391，删 M320 sniff 导出与接线），R1 已 `git reset --soft df5c3e3` 去掉该父提交并以 `git checkout HEAD -- audit/kernel audit/prototypes audit/src audit/test` 恢复代码至 `df5c3e3` 版本（自证：`git diff --stat df5c3e3..HEAD -- audit/` 仅 5 个文档文件），快照差异不进现行口径，见 D。**PR #96（M320）`state=open`、`merged=false`**（head `1753653`，分支 `feat/m320-mountir-cold-js-round-3-style-key-m`）：唯一未合入项，见 C。两轨逐 blob 等价未在本节重验【未证实待验】。

#### B. M318/M321/M322/M324 落点（已合入）【代码实证】

- **M318（PR #95，tower `3eb339c`，分支 `702abe0`+R1 `dbda8b8`）字图集 native 页 1:1 栅格 + 动态高度/MAX_TEXTURE_SIZE 守卫/懒烘契约：dom-mirror 参考窗 `vsChrome` 全项过门【代码实证 + 报告实测·参考窗】**：偶数 DPR 下按 device font（32/36/40/44px）原生尺寸烘焙页（规划确定性、升序、最多 4 页），`snapKernelGlyphItem` 写页寻址 quad 且与原型 native quad 逐项一致、保留 M315 基线吸附；R1 图集高度随页规划动态伸缩、`MAX_TEXTURE_SIZE` 守卫钳制并同步 `u_atlasRect`、`buildGlyphAtlas` 只分配已规划页，懒烘槽位契约（懒烘只上传页格、逻辑盒仍 code-point 槽、已页寻址项幂等）。新增 `test/mountir-kernel/m318-native-glyph-atlas.test.mjs`（**10 项**顶层 `test(`，本任务独立复跑 10/10 exit 0）。同口径 dom-mirror 参考窗（mission 给定，与 §14.60 M315 后基线对账：DPR2 `ink` 0.517 红 → 过门）：DPR1 `ink` **0.337**/`inkMass` **0.069**、DPR2 `ink` **0.085**/`inkMass` **0.112**、`paint`/`blob` 双 DPR **0**、`box` **0.01437** PASS、`irVsOld` 双 DPR **0/0**（`delta>4=0`/`maxDelta=0`）——判定 **`vsChrome` 全项通过（该参考窗口径）**；非 official golden、非 `windowValid=true` 正式窗，不得写成正式门通过。
- **M322（PR #97，tower `84025d9`，分支 `5b2d808`+R2 `c3f40f8`）poolSync 计划骨架共享 + templateId/句柄守卫【代码实证】**：`own-kernel-session.mjs` 同模板实例共享 poolSync 计划骨架（rect 句柄/拷贝动作一次构建复用），R2 钉 live warm 计划（在用计划不逐出）并守卫 rect 句柄不匹配。新增 `m322-poolsync-plan-cold.test.mjs`（6 项；与 M324 两文件本任务复跑合计 16/16 exit 0）。浏览器冷挂载收益未复测【未证实待验】。
- **M324（PR #98，tower `b2d0cdd`，分支 `5ae0e96`）候选 5 证伪 + opt-in `advanceSource` 接缝，默认不变【代码实证】**：`text-atlas.mjs` 加 opt-in `advanceSource`（FontShaper advance 参与烘焙），但 boot FontShaper face 与 canvas 度量不一致，默认仍 canvas `measureText`；候选「以 FontShaper advance 替代 canvas 烘焙度量」经 `m324-atlas-advances-not-pixel-input.test.mjs`（静态声明 1 项、运行时 1 项）证伪——advance 是排版输入、非像素输入；接缝本体由 `m324-atlas-advance-source.test.mjs`（静态声明 9 项、运行时 9 项，含 opt-in 开闭与默认路径不变断言）钉住。不改默认度量/像素结果（本任务复跑：M322+M324 两文件运行时 16/16 exit 0）。注：真实顶层 `test()` 声明合计 9+1；前轮「静态 12+2 处」为含断言正则 `.test(` 调用的子串粗计数（多出的 3+1 为 `.test(`），不存在条件/嵌套 `test(` 差异（R2 订正）。
- **M321（PR #99，tower `df5c3e3`，分支 `8efa2eb`+R2 `7d03d8c`）冷 normalize 热路径【代码实证】**：`prototypes/mountir/template-compiler.mjs` 与 `src/runtime/templates.mjs` 冷 normalize 布局/顺序优化（`b2d0cdd..df5c3e3` 两文件 125+/63−），R2 恢复 pre-M321 normalize 布局、`maxChars` 与错误顺序。新增 `test/mountir-kernel/m321-cold-normalize.test.mjs`（14 项；`b2d0cdd..df5c3e3` 测试树仅此一文件新增）。本任务五文件定向复跑（含 m321）**40/40 exit 0**。浏览器冷挂载收益未复测【未证实待验】。

#### C. 未合入项如实登记：M320（PR #96 CI 失败）/ M327 修复复审中 / M328【代码实证】；M325 已合入补记（R2）

- **M320（tower `34bd7e2`，PR #96 `open` 未合并）getter 读序回归致 `directed-tests` failure**：三提交 `cf9e134`（cold memo + bundle sniff）/`ec7a0dc`（R2 pairing-safe key、provider-scoped shape memo、own-prop sniff）/`020168e`（R3 first_line alias 守卫、`-0` u32 拒绝、accessor style memo miss）已进 tower-base，但内层 PR #96 head `1753653` 的 check-runs 为 `directed-tests=failure`、`scope-guard=success`（本任务 API 复查仍同）；job 日志（run 51841398170）直读：唯一失败 `textBundleContentKey never pre-reads entry fields before validation (R1 P2-1 regressions)`——`getter read sequence matches legacy normalizeTextBundle exactly` 断言失败，即 sniff 在校验前预读 getter 字段、改变读序；定向子集尾行 **314 pass / 1 fail / 22 skipped**、`[pr-gate] child exit code=1`。**M320 不得登记为已合入**；该回归在 tower-base `df5c3e3` 树确定性复现（D：`test/lk2/content-key.test.mjs` 隔离 9/10），pending M327。
- **M327（分支 `feat/m327-fix-m320-bundle-sniff-getter-read-o`，提交 `2cff078`「make bundle sniff accessor-safe without pre-reading getters」+ R2 `171cec7b`，含 `test/lk2/m327-sniff-accessor-read-order.test.mjs`）复审中修复**：parent 即 `34bd7e2`；本任务 `merge-base --is-ancestor` 实查 **不在 tower-base `df5c3e3`/`492c59aa`、不在远端 `main`**——登记为复审中，**尚未合并，不得写成已合入**，其合入与 PR #96 复绿以届时实查为准。
- **M325 已合入补记（R2）**：tower merge `492c59aa`（分支 tip R2 `4ad2e7a3`，前轮快照 `3878580` 已不在 tip、系重放）+ 内层 PR #100 merge `8ea1fb2` 进远端 `main`，`merge-base` 实查在 tower-base 内；功能落点/测试数正式登记待下次 docs sync，本节仅补记合入事实。**M328**（R2 `e432cb3`+R3 `f3753191`，`feat/m328-mountir-cold-outer-tail-snapshot-as`）：同法实查仍复审中、仅存于特性分支、未进 tower-base/远端 `main`，仅登记存在与复审状态（主题见分支名与提交标题），收益未验、不预写。
- **survey 证据（只读，无代码提交）**：**M319** 冷挂载 per-function profile——JIT 占比 **<10%**、冷墙钟主体在 JS 执行，给出候选清单【估算/推断】；**M323** 浏览器外尾闭合——`syncTotal` 子段无余项、GPU 上传/首帧合计 ~**1.5ms**、外尾 **1.4–1.6ms**【估算/推断】；二者仓内无落盘产物（无 `reports/` 新目录、`wt-329` 无对应 `out/`），本节按 mission 简报登记并标层级，数值复算须回原 worktree 产物【未证实待验】，且不据此更新冷挂载总量口径（仍 §14.60 保守 46.1/48.8ms、≈2.3× 门）。**M326** M3 L3 微信开发者工具登录过期 blocker（`APPID_ERROR`，与 M288 R2 同根）+ 二维码材料 + 待命复跑脚本【报告实测·L3-模拟器（失败轮）】——EV-WASM-01/EV-FONT-01 仍 pending，登录恢复后复跑前不得写成 L3 证据齐备。

#### D. 全量复跑（`df5c3e3` 工作树，独立实测）【代码实证（纯 Node 实测）】

- **命令与单跑结果（真实退出码 exit 1，不写成 exit 0）**：在 `wt-329/audit` 工作树（代码基点 `df5c3e3`，R1 去快照后）下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行默认并发 `node --test`（日志重定向到 gitignored `out/m329r1/full-node-test.log` 后取真实退出码）：**tests 3988 / suites 0 / pass 3984 / fail 2 / cancelled 0 / skipped 2 / todo 0 / duration_ms 122427.543 / exit 1**。2 项失败归因分两类：① **1 项确定性失败（M320 已知回归，pending M327）**——`textBundleContentKey never pre-reads entry fields before validation (R1 P2-1 regressions)`（`test/lk2/content-key.test.mjs:630`，getter 读序与 legacy 不一致，与 PR #96 CI 唯一失败同项）；隔离单跑同文件 **tests 10 / pass 9 / fail 1 / exit 1**，确定性复现，不得写成 exit 0 或已修复。② **1 项墙钟齿**——`M310 teeth: seek waits for the pause commit (ready) before resolving — sync old seek fails this`（`test/m2/m310-clash-phase-random-dice-selectors.test.mjs:127`，全量并行负载下 ready settlement 计数为 0）；隔离单跑该文件 **17/17 PASS exit 0**。2 项 skipped 为既定远端 opt-in。smoke 单独复跑 `test/smoke.test.mjs` **6/6 pass / exit 0**；定向五文件（`m318`+`m321`+`m322`+`m324` 两文件）运行时合计 **40/40 exit 0**（静态声明 = 运行时 = 40：10+14+6+9+1；前轮「静态 44」为混计——m318 按声明 10、M324 两文件按子串 12+2（内含断言正则 `.test(` 调用 3+1）；五文件纯子串计数 11+14+6+12+2=45；真实顶层声明 9+1，不存在条件/嵌套 `test(` 差异，R2 订正）。**前轮口径作废说明**：前轮在快照 `c984ab02` 变体树（删 `isAlreadyNormalizedBundleForMount` 导出）单跑 3958/3949/7/2 exit 1（6 项快照变体红 + 1 墙钟齿）已随 R1 去快照作废，不得再引用为 `df5c3e3` 口径；上一已登记口径（M317，`216d2c6`）：3906/3902/2/2 exit 1（`duration_ms` 83860.2315）。

#### E. 资产计数、wasm 未变结论、本任务改动与自检

- **资产计数（`df5c3e3` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变，无新入库报告——M318/M319/M323/M326 产物在各自 worktree gitignored `out/`）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 未变：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **565,236 B** sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`（本任务复算一致，内层 `main` 与 Tower 树同值；历史快照保留不回改）、FontShaper **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e` 未变（复算一致）。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（§7.19）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M329 基点注记、§2.23）、`audit/docs/11-EVIDENCE-LEDGER.md`（§14.61）、`audit/README.md` 与 `audit/AGENTS.md`（现行全量计数指针更新至本节口径并如实记 exit 1 及 M320 确定性红归因，wasm 表述复算未变、历史数字保留）五文件，纯 LF（自检见交卷记录：`git diff --check` 与 CR 字节扫描），未改 `reports/` JSON、未改任何硬门阈值、未启动浏览器/模拟器（全量日志落 gitignored `out/m329r1/`，未入库）。

#### F. 未变结论

- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载（M313 保守 48.8ms、M316 有效两跑保守 46.1ms 均仍 ≈2.3–2.4× 门，非正式窗；M319/M323 survey 不改总量口径）/官方 golden `vsChrome`（M318 dom-mirror 参考窗全项过门、正式门未复测）、GL 四档/滚动 `drawMs`、`irOriginal` DPR2 `irVsOld`、M2 真游戏 Chrome 双跑 P0 100%（M310 远程 sweep 9/9 报告口径、正式窗复测仍待做）、M3 微信四层证据（L1 静态 + M288 R1 一轮 L3 探针 + M296 L4 探针/矩阵模板恒 pending，EV-WASM-01/EV-FONT-01 仍 pending、无 L4 验收；M326 登录过期失败轮不改变该状态）仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。后续项：M318 正式窗/official golden 复测、M320→M327 合入与 PR #96 复绿（届时以实查为准）、M328 合入评审（M325 已合入，正式登记待下次 docs sync）、M321/M322/M324 浏览器收益复测、M2 正式窗复测、M3 登录恢复后 L3 复跑（均按 owner 推进）。

### 14.62 M325/M320+M327/M333/M328/M340 同步、PR #100/#102/#103/#104/#105 对账、survey M332/M334/M338 与 ADR-024 登记、`cf6c0de7` 全量复跑

> 本节登记 PR #100/#102/#103/#104/#105 公开轨对账、M325 冷批量写槽、M320+M327 getter 读序追平、M333 两页一行图集打包、M328 外尾融合与惰性轨迹、M340 熔断负例 drill，survey M332/M334/M338 与主管四裁决（ADR-024），以及在途未合入登记 M331/M335/M336/M337/M339。全部数字来自本任务落笔时真实命令输出（`git log --first-parent`、`git merge-base --is-ancestor`、带 token GitHub API 只读实查 PR #100–#105 状态、check-runs 与远端 `main` HEAD、wasm 字节与 SHA-256 复算）与独立全量复跑；**本任务为纯文档任务，未启动浏览器/模拟器、未手改任何 `reports/` JSON、未改任何硬门阈值、未新建任何 `docs/*.md`**。**证据分层**：git 图/代码/测试直读标【代码实证】；M332 为纯 Node 剖面产物直读【报告实测·剖面】；M334/M338 为离线 dry-run【代码实证（dry-run 实测）】；简报给定的 −40% 与 8–13 人日标【估算/推断】。**M1/M2/M3 仍未整体通过。**

#### A. PR #100–#105 与 Tower 头对账【代码实证】

- 带 token GitHub API 只读实查（仅输出编号/SHA/状态）：**PR #100** M325 `merged=true`（merge `8ea1fb2`，head `f2d8e279`）、**PR #102** M333 `merged=true`（merge `5a1c7ddf`，head `f39c2d5c`）、**PR #103** M320+M327 追平 `merged=true`（merge `ea4fcd02`，head `dd0f9ad6`）、**PR #104** M328 `merged=true`（merge `ed03e566`，head `4d200901`）、**PR #105** M340 `merged=true`（merge `d0d81387`，head `51c8d5ef`），`base=main`，五 PR head 的 `directed-tests`/`scope-guard` 均为 `success`；远端 `main` HEAD = `d0d81387`（2026-12-25T21:24:47Z），五 merge 均为其祖先。PR #101（M329 docs sync，merge `7a656df0`）在 §14.61 未登记、本节 §14.62 首次登记。**M340 状态订正**：首次 API 查询时 #105 显示 `open`，复查为 `merged=true` 且远端 HEAD 推进至其 merge `d0d81387`，本节以复查为准（与 §14.61「M320/M327 未合入」时点快照不冲突，属落笔后推进）。Tower 轨：`d20dea6f..cf6c0de7` 的 `--first-parent` 为 **4 个 merge**：`455a3472`（M333，04:59:46）→ `122a3cc8`（M327，05:01:50）→ `73ceec81`（M328，05:12:26）→ `cf6c0de7`（M340，05:23:20），与 PR 号序 #102→#103→#104→#105 一致；分支提交 M333 `409d1327`、M327 `e713c581`+`ec388ebd`+`d1816632`、M328 `fba1bf9d`+`e12ad22e`+`042edf28`+`4230011c`+`5bfcb4f1`、M340 `8713f021`+`425cddc4`。M325 tower merge `492c59aa`（分支 `cb4ec9a3`+`4ad2e7a3`）在 M329 之前，§14.61 已补记合入事实，本节补功能登记。两轨逐 blob 等价未在本节重验【未证实待验】。

#### B. M325/M327/M333/M328/M340 落点（已合入）【代码实证】

- **M325（PR #100，tower `492c59aa`）冷批量写槽【代码实证】**：`draw-plan.mjs`/`instances.mjs` 批量写槽快路径（direct view writes、延迟 dirty 合并），R2 预扫描缓存 + 单调用 fallback 重放（getter/provider 调用日志、错误与 partial state 对 base）；简报口径约 **−40%**【估算/推断】。新增 `m325-batch-slot-writes.test.mjs` 13 项，本任务复跑 13/13 exit 0。浏览器收益未复测【未证实待验】。
- **M320+M327（PR #103 追平，tower `122a3cc8`）回 legacy + 保留 sniff【代码实证】**：R3 实测 descriptor 嗅探无形状稳定胜过 legacy 且预检可触 accessor，故 `normalizeTextBundle` 恒走 canonical 路径；`isAlreadyNormalizedBundleForMount`（`src/lk2/frame.mjs:912`）保留零 getter 读语义。新增 `m327-sniff-accessor-read-order.test.mjs`（4 项）+ `m327-r2-sniff-size-gate.test.mjs`（5 项），本任务复跑全过，`content-key.test.mjs` 隔离 10/10 exit 0（§14.61 时 9/10 确定性红解除；PR #96 failure 随追平消解）。
- **M333（PR #102，tower `455a3472`）两页一行打包【代码实证】**：512×2160 单列改 1024×1296（base + 4 native 页两页一行，两轴 ≤2048），`text-atlas.mjs:24-32`/`147-157` 钉住布局与 2048 容量；2048 设备保留 4 页无 22px 回退，2048 计划与桌面未钳制几何一致（测试断言）。新增 `m333-packed-glyph-atlas.test.mjs`（6 项）+ `m333-packed-atlas-geometry.test.mjs`（2 项），本任务 8/8 exit 0；`m318-native-glyph-atlas.test.mjs` 扩展后复跑 10/10 exit 0。参考窗像素复测未做【未证实待验】。
- **M328（PR #104，tower `73ceec81`）外尾融合 + 惰性轨迹【代码实证】**：单趟融合装配 + `lastInputTrajectory` 可枚举 accessor 惰性构建（`mountir.mjs:1221` 起注释与安装点实读；R2–R5 边界：失败暴露 `{}`、caller-owned 描述符路由、getter-merge setter 自解除）。新增四文件 40 项（19+6+10+5），本任务复跑 40/40 exit 0。冷总量口径不变（M313/M316 保守值）。
- **M340（PR #105，tower `cf6c0de7`）熔断负例 drill【代码实证】**：`tools/m2/circuit-drill.mjs` 纯 Node 负例（fake-clock 真实 `TierController` + counting guard 零 IR 尝试断言 + 确定性 `O(slots)` 探针；CLI exit 0/1/2；`--skip-probe` fail-closed、浏览器臂 `not-run` 恒非 pass）。新增 `m340-circuit-drill.test.mjs` 17 项，本任务 17/17 exit 0；非正式窗真浏览器负例证据。

#### C. survey 与裁决登记【代码实证（dry-run/剖面直读）】

- **M332（只读 survey，wt-332 `out/m332/m332-analysis.json` 直读）**：2×2 V8 矩阵得编译占比 **86.1%（无 tier）/ 87.3%（默认 tier）**——落笔简报「85–88%」由本任务复算区间覆盖；top 编译 `layout_box_inner` 17.8% 等与 `analysis-report.txt` 一致；touched 129 函数、内部 92。候选 **11 项**仅简报口径（JSON 无 candidates 字段），标【未证实待验】待 wt-332 交卷记录复核。
- **M334（只读 survey，wt-334 `out/m334/` 三 verdict 直读，另 `adapter-recheck.json` 与 `producer-missing-outermeta.json` 两份 JSON）**：三态均 `formalPass=false`（诚实 15 项 schema 缺失；自报 true 13 项 + 窗口来源拒收；伪造 true + 历史 outerMeta 冲突拒收），producer 缺 `outerMeta` 直接 fail-closed。adapter 复验收口径数值与 M318 一致。G1–G6 结构差距见 `09` §7.20。
- **M338（只读 survey，wt-338 `out/m338/dry-run-results.json` 直读，checks 16/16）**：D1–D16 校验全过，结构差距 G1–G10 与估算 **8–13 人日**【估算/推断】见 `09` §7.20；四裁决全文落 `DECISIONS.md` ADR-024。
- **在途未合入（`merge-base --is-ancestor` 实查）**：M331 tip `374521ad`、M335 tip `44dcb62f`、M336 tip `54ca3a4c`、M337 tip `c89b353c`、M339 tip `18312b10` 均不在 `cf6c0de7`、不在远端 `main`。

#### D. 全量复跑（`cf6c0de7` 工作树，独立实测）【代码实证（纯 Node 实测）】

- **命令与单跑结果（真实退出码 exit 1，不写成 exit 0）**：在 `wt-341/audit` 工作树下以 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games` 运行默认并发 `node --test`（日志重定向到 gitignored `out/m341/full-node-test.log` 后取真实退出码）：**tests 4075 / suites 0 / pass 4071 / fail 2 / cancelled 0 / skipped 2 / todo 0 / duration_ms 117938.0101 / exit 1**。2 项失败均为墙钟齿：① `frozen 29-component mount ... canonical and stable`（`test/kernel/style-text-encode-cache.test.mjs:110`，全量负载下 cached remount median 127.45ms ≥ 40ms 门）；② `P1-3 后代链未命中性能`（`test/css-state-compiler/r1-review-regression.test.mjs`，实际断言失败为 `prevSiblings best 单次均值 2.0932ms 必须 < 2ms`、200ms 断言通过，2397.5056ms 为该测试整体耗时）。隔离双文件复跑（`--test-concurrency=1` 两文件）：**10/10 PASS exit 0**。2 项 skipped 为既定远端 opt-in。smoke 单独复跑 `test/smoke.test.mjs` **6/6 exit 0**；本批定向复跑：M325 13/13、M327 两文件 9/9、`content-key` 10/10、M328 四文件 40/40、M333 两文件 8/8 + `m318` 10/10、M340 17/17，均 exit 0。**增量对账**：4075 − 3988（§14.61 `df5c3e3` 口径）= **+87** = M325 13 + M327 9 + M328 40 + M333 8 + M340 17，逐项吻合（`m318` 扩展不新增顶层声明）。**静态口径分开登记**：442 个 `.test.mjs` 文件、顶层 `^test(` 声明 **3965**（子串 `.test(` 混计不入账，与运行时 tests 差额为 helper 文件计入与参数化展开，本任务不作等式宣称）。

#### E. 资产计数、wasm 未变结论、本任务改动与自检

- **资产计数（`cf6c0de7` 工作树实测）【代码实证】**：`src/` **32 个目录 / 114 个 `.mjs`**（未变）、`tools/` **36 个目录**（未变）、`reports/` **23 个目录**（未变，无新入库报告）、`test/` **76 个测试子目录** + `smoke.test.mjs`（未变）、`prototypes/` 4 个目录、`docs/` **14 篇**。committed wasm 未变：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` **565,236 B** sha256 `223ba4bbdbf985c9f355524d6517e4b0938f52554a3d8ce5c7182d96b2aa7866`、FontShaper **120,527 B** sha256 `ca83ccb0fb06aed082d730b5a0536d8ff9e0ae21b485a8adfbf6241ee0e3669e`（本任务复算一致）。
- **本任务改动与自检**：只改 `audit/docs/09-CURRENT-STATUS-AND-ROADMAP.md`（§7.20）、`audit/docs/10-ENGINEERING-HANDBOOK.md`（文首 M341 基点注记、§2.24）、`audit/docs/11-EVIDENCE-LEDGER.md`（§14.62）、`audit/docs/DECISIONS.md`（ADR-024 + 速查表行）、`audit/README.md` 与 `audit/AGENTS.md`（现行全量计数指针更新至本节口径并如实记 exit 1，wasm 表述复算未变、历史数字保留）六文件，纯 LF（自检见交卷记录：`git diff --check` 与 CR 字节扫描），未改 `reports/` JSON、未改任何硬门阈值、未启动浏览器/模拟器（全量日志落 gitignored `out/m341/`，未入库）。

#### F. 未变结论

- **未变结论**：M0a 与 M0b-① 已完成；M0b-② attempt-5 `windowValid=true` 仍为唯一正式干净窗（§14.38 原样有效）；M1 正式窗冷挂载/官方 golden、M2 正式窗双跑 P0 100%（M338 G1–G10 与 ADR-024 在案，正式窗仍待做）、M3 微信四层证据仍未整体通过/未验；`reports/` 下仍无 `audit-m1-formal-gate-report/1` 产物。后续项：M331/M335/M336/M337/M339 合入评审、M1/M2 正式窗执行（official golden 捕获 + 单一干净窗，ADR-024 口径）、M332 候选立项、M3 登录恢复后 L3 复跑（均按 owner 推进）。

## 15. 账本维护规则（后续更新本文时遵守）

1. **新数据只追加/替换对应来源行，并同时改来源路径、commit 与生成日期**；历史 `eb90fb9` / `1df773d` 表保留作历史参照，除非 `DECISIONS.md` 明确归档废弃，不直接删旧行掩盖基线演进。
2. 任何 M0b/M1/M2 正式成绩必须附：`commit`、`typora` 基线 sha、fresh compat/runtime bundle sha256、Chrome 版本、GPU unmasked renderer、DPR 与实际 backing store、`windowValid` 全字段（计时门）、PNG/JSON 相对路径。
3. `docs/` 文件名引用只允许使用 §0 白名单 **13 篇（00～11 与 DECISIONS.md）** 及 `../README.md`、`../AGENTS.md`；报告/JSON 引用写仓内相对路径（如 `reports/m0a/m0a-results.json`），不要把机器绝对路径写进 Markdown 链接目标。

---
