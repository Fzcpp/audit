# 11 · 证据账本：历史参照、M0a/M0b/M1 实测、MS1 新增证据与硬门差距对照

> 本文把 `audit` 当前所有可引用的定量证据按来源归档成表，每张表标明来源 JSON / Markdown 路径与生成（或复现）命令。写任何汇报、PR、看板文案或对外结论前，先按本文核对「证据层级、测量 commit、窗口有效性、分母口径」，禁止把历史参照当 `c8b2f04` 现测、把原型实测当 M1 达标、把【估算】当【实测】、把非独占参考窗/合成夹具子项通过当完整硬门通过。
>
> 关联文档：愿景与硬边界 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)、硬门与里程碑 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)、当前进展与路线图 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)、操作手册 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)、基线 8 组差异（静态审计 + M33 动态实测回填索引）[`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)、拍板记录 [`DECISIONS.md`](DECISIONS.md)（含 ADR-021 Rust 自有化与 ADR-022 公开开源仓/许可证对齐主仓决策）。
>
> **快照时点声明**：本文 MS1 新增章节（§6～§13）初次核对时外层基线 `tower-base-20261224` 为 `58613f0`；**现收口回填核对基点为 `tower-base-20261224 = 142a554`**，此时 **M71（merge `142a554`）、M72（merge `d359d8e`）、M73（merge `7cc4dcb`）、M74（merge `69c267d`）、M75（merge `61554b2`）均已合入主干**，正式六道闸报告已生成于 `reports/ms1/`（`ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`），M71 相关表格与测试数字已更新为主干实测值。文中仍保留的 `58613f0` / `bedb1c7` 字样若明确标注为「早期快照 / M74 初次核对时点 / M71 早期分支交付报告时点」，仅作历史对照，不代表当前主干状态；实时状态仍以 `git log --oneline tower-base-20261224` 与 `reports/ms1/` 落盘报告为准。本文所有数字均由脚本直接读取对应 JSON/MD 或实跑命令核对，未启动任何浏览器。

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

## 5. M1 / M2 正式硬门差距对照表（MS1 停点核对，早期快照 `58613f0`，已回填至收口基点 `142a554` 合入事实）

判定图例：**达标**（已有符合正式协议口径的实测证据通过）/ **子项/夹具达标（非整门）**（特定合成夹具或局部指标已过正式算法口径，但完整场景或正式窗未齐）/ **未达标**（已有实测明确超出硬门或窗口无效）/ **未测**（尚无符合正式口径的测试证据）。**M1 整体硬门仍未通过**——尤其是冷挂载正式窗 `≤20ms`、接入真实布局内核后的 L1 闭环、含文字 `ink`/`inkMass` 像素门、GL 四档计数与含 backdrop 滚动 `drawMs`；下表把已有的部分证据与缺口逐条拆开，防止误读。MS1 正式汇总另以 M73 `reports/ms1/MS1-AUDIT-REPORT.md`（合入后落盘）为准。

### 5.1 M1 显式 `mountIR` API 原型硬门（口径以 `00` §4、`06` §2.3 / §8 为准）

| # | M1 硬门条目 | 目标门值 | 当前已有证据与实测状态 | 结论 |
|---|---|---|---|---|
| M1-1 | 冷挂载峰值 `frameMs` | **≤ 20 ms**（`windowValid=true` 干净窗正式计时，同时披露 `row.t` 与 `wallToSettled`） | M35 `mountIR` 原型已合入并在腾讯云非独占参考窗实测：`chromeLockHeld=false`、`exclusiveWindowValid=false`；DPR1 `mountIR()` 同步 `syncMs` 4 次 `[17.4, 21.8, 23.7, 24.1]`（中位 **23.7ms**，波动跨 20ms），DPR2 `[16, 16.2, 18.3, 19.8]`（中位 **18.3ms**）；rAF 内峰值 `frameMs` 0.2/0.2ms（headless SwiftShader rAF 间隔 150–550ms，`row.t` 283.3/1719.3ms、`wallToSettled` 761.8/1719.6ms，非正式计时口径）。M34 基线侧两次正式窗均 `windowValid=false` | **未达标 / 未获正式窗达标确认** |
| M1-2a | 定宽数值 HUD L1 `kernel_step` 次数 | **= 0**（在完整挂载了布局内核的 IR 管线里测） | M35 HUD burst 600 次 rAF 更新 `kernel_step` 增量 **0**，但报告与源码明确声明**原型本身不实例化任何布局 wasm 内核**（`kernel_step` 包装器用 44B 最小合成 wasm 自检有牙 +1 通过）；M73 已合入（merge `7cc4dcb`），场景 B 在纯 Node MS1 管线（GL 为 mock，`l2Mode=real-lk2`）实测 600 次 L1 更新 `sendDelta`/`layoutDelta` 增量 **0**、`kernel_step` 增量 **0**（闸 3 `pass`），但仍非浏览器 `windowValid=true` 正式窗且自有内核接入浏览器 `mountIR` 的 L1 闭环未做 | **原型局部为 0，接入自有内核后的正式管线未验（未达标确认）** |
| M1-2b | 定宽数值 HUD L1 canvas `measureText` 次数 | **= 0** | M35 HUD burst（DPR1/2）与真实 AIR1 挂载+槽更新 `measureText` 增量均实测 **0**（包装 prototype `measureText` 实测，自检 +1 有牙通过）；M58 文字批原型 L1 更新 `measureText` 亦为 0（非独占参考窗）；均非 `windowValid=true` 正式 M1 管线验收 | **子项参考证据通过，正式窗整门未验** |
| M1-2c | 定宽数值 HUD L1 单槽 JS 耗时 | **≤ 0.05 ms**（无插桩污染，按 `06` §7 批处理摊薄 + 逐槽校准口径） | M35 原型快路径 K=100 批摊销 mean **0.00100ms（DPR1）/ 0.00143ms（DPR2）**，K=1000 校准 mean 0.00088/0.00106ms（`performance.now` 钳制约 0.1ms，`crossOriginIsolated=false`），对照通用 `src/runtime` 包装路径 K=100 mean 0.0516/0.0477ms；M58 文字批原型 K 批摊销 mean **0.00660/0.00646ms**（参考窗 `passBothMean=true`）；而 M21 旧整场景批更新含插桩均摊仍为 **0.1060/0.1150ms**。全部为**非独占窗原型参考值**，非正式 M1 门读数 | **非独占原型参考值低于 0.05ms，正式 `windowValid=true` 无插桩门未验** |
| M1-3a | 对 Chrome 几何盒容差（DPR1 与 DPR2） | **≤ 0.5 px**（CSS px），`onlyReference=0`、`onlyAdapted=0`，`rectDiffCount=0` | M47 `irAlignedTemplate`（与 `irOriginal`）在 DPR1/2 对同页 Chrome `getBoundingClientRect()` 32/32 盒 `maxBoxDelta=0`（`onlyReference=0/onlyAdapted=0`），但为无文本合成矢量夹具；M35 盒核对是对测试自维护输入字典的 JS 逻辑盒 `rect + translation` 自洽核对（`maxAbsDiffPx=0`），报告明确声明不等于 Chrome DOM 盒或 shader 光栅顶点对拍；M58 文本批原型参考窗盒误差 max 0 | **矢量夹具子项达 0（非 `mountIR` 全场景正式门）** |
| M1-3b | 对 Chrome `vsChrome` 像素门（DPR1 与 DPR2） | `paintMax=0.005`、`blobMax=16`、`inkMassMax=0.15`、`inkMax=0.5`（不放宽），`golden` 只来自原版 Chrome | **M47 `irAlignedTemplate`（base 与 updated，DPR1/2）官方 `vsChrome` 实测全 PASS**：`paint=0`、`blob=0`、`maxBoxDelta=0`；夹具无文本，官方非文本分支 `ink`/`inkMass` = `notApplicable`（未测 `inkMax=0.5`/`inkMassMax=0.15`）。历史 M21 `maxDelta=186/166` 未涂白口径已由 M47 查明属跨引擎 stencil 硬切 vs Skia AA 原始差（`oldPipeline` 自身对 Chrome 也是 `maxDelta=215` 且 `paint=0/blob=0`），ADR-014 已加后续实测注记 | **无文本夹具口径 PASS；含文字 `ink`/`inkMass` 与官方游戏 golden 正式门未测** |
| M1-3c | 内部两臂 `irVsOld` 停稳像素门 | **`delta>4 = 0` 且 `maxDelta ≤ 2`**（同时报 `diffPixels`） | **M47 `irAlignedTemplate`（base 与 updated，DPR1/2）实测 `delta>4=0`、`maxDelta=0`、`diffPixels=0` 全 PASS**（对真实基线 `renderer.js` `oldPipeline` 臂同引擎对拍）；对照未对齐臂 `irOriginal` 在 DPR2 `irVsOld` FAIL（base `delta>4=24331`/`maxDelta=215`/`diffPixels=29685`，updated `24119`/`215`/`29453`），根因已定位为 `irOriginal` 把 SDF 乘了 `u_scale`（设备像素）而基线用 CSS px | **`irAlignedTemplate` 夹具全过；完整 `mountIR` 管线 `irVsOld` 未测** |
| M1-3d | DPR=1 与 DPR=2 双测与 DPR 策略 | 两 DPR 都测，默认 `maxRenderScale=2 / maxPixels=2200000` 不降，回读 backing store | M47 与 M35 均做 DPR1（390×844）/DPR2（780×1688 = 1,318,080px < 220 万）双测并回读 backing 与 DPR 验证一致（renderScale `min(2,max(1,dpr))` 未压 DPR）；正式 `mountIR` 整页全场景 DPR 策略仍随 M1-c 整体验收 | **子项 backing 自检达标，整页正式门未验** |
| M1-4a | 真实 GL 计数：对战无实时 backdrop | UI `glDrawCallsUi` **≤ 40**（剔除 Three，用 `uiPassDepth` 归属包装器） | M21/M47 合成夹具 draw=6（剔除 Three 的单画布环境，未含 backdrop/完整文字批/pass 岛）；M35 冻结集稳态 draw=3（非独占参考窗、无 backdrop）；M23 `gl-counter` 与 M65 `gpu-uploader/renderer-stats`（`UI_SCOPE` vs `EXTERNAL_THREE_SCOPE`）已合入，未在正式对战场景跑 `uiPassDepth` 归属验收 | **未测（仅合成夹具 draw 数参考）** |
| M1-4b | 真实 GL 计数：保留 2 个实时 backdrop | UI `glDrawCallsUi` **≤ 120** | 原型与 M47 均未实现/测量含实时 backdrop pass 岛的正式场景计数 | **未测** |
| M1-4c | 真实 GL 计数：卡组滚动预烘 backdrop / 实时 backdrop | 预烘 **≤ 45** / 实时 **≤ 100** | M35 滚动段 `draw=2` 是无 backdrop 纯清屏底色场景；未测预烘/实时 backdrop 两档 GL 计数 | **未测** |
| M1-5 | 卡组滚动 CPU `drawMs` 均值 | 实时 backdrop **≤ 2.2 ms** / 预烘 **≤ 1.0 ms**（同报 `gpuMs` 与帧间隔 p95） | M35 滚动 30 帧 `drawMs` mean **0.443ms（DPR1）/ 0.793ms（DPR2）**、p95 0.9/2.7ms、max 0.9/3.1ms——**明确为无 backdrop 纯清屏底色场景**，报告原文注明不能代替含背景 backdrop 两档门；未测 timer query `gpuMs` 的正式窗口径 | **无 backdrop 参考值在数值线下，正式两档门未测** |
| M1-附 | M1 靶子组件公开交互用例通过率 | **100%**（`06` §2.1 DOM 行为行） | M0b 只跑了**原版** Chrome 上的 DOM 采样（clash 18/18、boxhead 15/15）；M33 跑的是 typora 基线与 Chrome 的 8 组差异对照（typora 基线侧大量 FAIL，见 §6），不是 audit `mountIR` 靶子公开交互用例 100%；M36 DOM 桥已合入但未跑 Chrome P0 双跑 100% | **未测** |

### 5.2 M2 真游戏 opt-in 硬门与前置门状态（`00` §4、`06` §8）

| 阶段 / 条目 | 硬门目标 | 当前状态 | 结论 |
|---|---|---|---|
| M0a 静态组件模板可行性 | 4 款 Top-50 `templateSourceId` 最保守覆盖率 `≥60%` 继续，`<50%` 收缩，`50–60%` 灰区 | 静态机械门 4/4 + 合并池 **100%**（`continue-component-ir`），但组数均 ≤50 饱和；非饱和最保守合并池 Top-10 **58.82%**、Top-20 **76.47%**；M0b 原版采样显示可解析元素节点 componentMatched 节点权重 clash **98.74%**、boxhead **100%** | **静态门通过（有饱和警示），组件 IR 路线继续获得运行时形态证据支持** |
| M0b 锁定基线干净窗账本与 harness 奠基（`06` §8） | `c8b2f04` 含 `#254` 后 `windowValid=true` 重测四块切屏与滚动、新鲜 bundle sha256、负例有牙 100% 拒绝、GL 包装无损自检、`kernel_step`/`measureText` 计数精确核对、批处理计时标定、冻结 M1 组件集 | **M19 原版 DOM 采样已完成**（非计时窗）；**M23 harness 6 模块与 M34 `bench-baseline` 13 文件均已合入主干**；M34 报告已产出但**两次正式窗均 `windowValid=false`**（postWindow 探针漂移 >25%，Attempt-1 另有 load 74.64% >60%，详见 §9）；M57 `golden-compare` 在官方口径像素/盒比较器与负例有牙上提供了 **15/15 负例拒绝**与 164/164 回放一致的独立证据（非 `perf-cases` harness 全轨迹验收）；`windowValid=true` 四块账本、完整 harness 正式窗验收仍未完成 | **未完成（代码与工具已合入，正式 `windowValid=true` 基线窗未达成）** |
| M2-1a ： 目标冷卡组峰值 `frameMs`  | `windowValid=true` 下 **≤20–25 ms**（承诺下沿 20ms，20–25ms 记「上沿达标」交 Chief 记录；对照历史 `eb90fb9` 97.5ms）  | 未接入任何真游戏，无 IR 臂读数  | **未测**  |
| M2-1b ： 冷卡组点击→完整上屏总墙钟 `wallToSettled`  | `windowValid=true` 下 **≤40–50 ms**（承诺下沿 40ms；对照 `row.t` 115.7ms，须与峰值同报）  | 同上  | **未测**  |
| M2-2 ： 与原版 Chrome 同游戏源码 P0 行为对拍  | **100% 通过**（事件序列/`target`/`defaultPrevented`、表单默认行为、滚动 `scrollTop`、DOM 文本/属性/子节点计数等）  | 未跑 IR 桥对拍；**基线侧差异已动态实测**：M29 夹具与 M33 报告均已合入主干（merge `8f45a71` / `ef17e62`），A1–A8 全部获得动态证据（页内 confirmed 52/93 条，外部同口径 confirmed 31 条 + A2/A8 外部铁证，见 §6），为 audit 桥 `src/dom-bridge`（M36 已合入）提供明确规避清单；但 audit IR/桥臂尚未与 Chrome 做 P0 100% 对拍 | **未测（基线缺陷动态证据已就绪，IR 桥对拍未做）**  |
| M2-3 ： 9 款游戏安全巡检 `pageerror`  | **9 款全部 `pageerror=0`**（且非 favicon 404=0、未捕获 rejection=0）  | 只在 M0b 跑了原版 clash 与 boxhead 两款（`pageerror=0`，boxhead 有 2 条 favicon 404）；9 款 IR 巡检未做  | **未测**  |
| M2-4 ： L3 回退熔断  | 同组件滑动 1s 内 L3 回退 **>5 次（第 6 次起）** 钉在 L3 至离屏，离屏后清除  | **M20 `src/runtime/fallback.mjs`（`TierController`）与熔断恢复策略 `src/fallback-policy/`（merge `8e099bf`）均已合入**，纯 Node 单测通过；M35 原型 `updateSlot` 快路径保留 `isPinned` 守卫；**未在 M2 真游戏负例组件上跑浏览器熔断验证**  | **代码已备（纯 Node 层），M2 浏览器硬门未测**  |
| M2-5：回退探测复杂度 | **O(变更槽数)**，变更槽集合为空时探测循环体执行 0 次，严禁每帧拼全树签名 | M20 `dirty.mjs`/`slots-update.mjs`、M28 调度器（merge `80a7b2b`）、M54 `src/event-geometry` 均已合入；整链路代码审计 + 变更槽数翻倍近线性实测未做 | **未测**（规范冻结） |
| M3（远景参照） | 9 款推广 + wx 包体 fail 级（主包 ≤4MB、主包+分包 ≤30MB、独立分包 ≤4MB）+ 四层微信证据 | 未进入 M3；wx 证据严格按 `07`：浏览器 mock < 插件 H5 < 模拟器 < 真机用户亲验，禁止冒称微信真机流畅 | **未开始** |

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
- **里程碑结论**：MS1 六道闸正式报告已完成「在主干跑通纯 Node 验收 harness 并如实列出留门」的停点任务；**M0b 干净窗基线未达成（M34 两次 `windowValid=false`）、M1 整体硬门未达标、M2/M3 未开始正式验收**，下一阶段动作仍按方案 A 停下等待用户拍板。

---

## 14. 账本维护规则（后续更新本文时遵守）

1. **新数据只追加/替换对应来源行，并同时改来源路径、commit 与生成日期**；历史 `eb90fb9` / `1df773d` 表保留作历史参照，除非 `DECISIONS.md` 明确归档废弃，不直接删旧行掩盖基线演进。
2. 任何 M0b/M1/M2 正式成绩必须附：`commit`、`typora` 基线 sha、fresh compat/runtime bundle sha256、Chrome 版本、GPU unmasked renderer、DPR 与实际 backing store、`windowValid` 全字段（计时门）、PNG/JSON 相对路径。
3. `docs/` 文件名引用只允许使用 §0 白名单 **13 篇（00～11 与 DECISIONS.md）** 及 `../README.md`、`../AGENTS.md`；报告/JSON 引用写仓内相对路径（如 `reports/m0a/m0a-results.json`），不要把机器绝对路径写进 Markdown 链接目标。
