# 11 · 证据账本：历史参照、M0a/M0b 实测、M1 原型实测与硬门差距对照

> 本文把 `audit` 当前所有可引用的定量证据按来源归档成表，每张表标明来源 JSON / Markdown 路径与生成（或复现）命令。写任何汇报、PR、看板文案或对外结论前，先按本文核对「证据层级、测量 commit、窗口有效性、分母口径」，禁止把历史参照当 `c8b2f04` 现测、把原型实测当 M1 达标、把【估算】当【实测】。
>
> 关联文档：愿景与硬边界 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md)、硬门与里程碑 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md)、当前进展与路线图 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)、操作手册 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)、基线 8 组静态差异 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)、拍板记录 [`DECISIONS.md`](DECISIONS.md)。

## 0. 基线、许可证与证据分层总则

| 项 | 固定事实 / 口径 |
|---|---|
| typora 只读锁定基线 | commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，PR #284），只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`；`layout-kernel/dist/layout_kernel.wasm` 为 **733,959 B**，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`；判定集 **208 例 / `next=221`**【代码实证】 |
| 游戏源码版本（M0a 扫描时） | `clash-royale` `e75e363eb4ff01a8574707dbf6c0f57016a02f76`、`boxhead` `069f3d250b396cad1d596550fae6286f900abd26`、`brick-breaker` `9ca408fc87f88ce580fbf07aa7659b68fa7bb3d6`、`sheep-sheep` `df3e7e0db3ba557926805ba12a40b6fcbdcc28d7`，源码目录均干净（来源 `reports/m0a/m0a-results.json`）【代码实证】 |
| 许可证与私有边界 | `PolyForm Noncommercial 1.0.0`（`PolyForm-Noncommercial-1.0.0`）；私有仓 `Fzcpp/audit` 与 `Fzcpp/audit-lab` 保持 private，不开 Pages、不发公共 npm；`games/*` 与 typora 只读基线只读不改（H1/H7/H8） |
| 证据标签 | **【实测】**：原版 Chrome 运行探针真实读数；**【原型实测】**：受控原型夹具在 Chrome 中的读数（非完整 M1 验收）；**【代码实证】**：源码/JSON 字段直接核对；**【估算/推断】**（或报告内简写【估算】）：由静态权重或规则推导的估计；**【历史参照】**：旧 commit 上的历史干净窗/非干净窗记录，非 `c8b2f04` 现测；**【未证实待验】**：尚无实测证据 |
| 文档白名单 | `docs/` 下固定 **13 篇（00～11 与 DECISIONS.md）**：`00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`DECISIONS.md`；外加 `../README.md` 与 `../AGENTS.md` |

---

## 1. typora 历史性能参照账本（历史参照，非 `c8b2f04` 现测）

### 1.1 四块切屏峰值与互斥五元组（`eb90fb9`，HFLUSH-1 off 臂）

- **历史参照声明**：以下数字测自 commit **`eb90fb9`**（早于 `#254` backdrop 边缘修复 `0425afe`），配置为当时默认开 **B5c + FSM-1**（SCROLL-PAINT-1 亦默认开），`windowValid=true`，视口 `390×844`、DPR=1（冷 n=15、稳 n=30 有效样本）。**它们不是 `c8b2f04` 的现测成绩**；`c8b2f04`（含 `#254` 按元素各自模糊链、绕过共享整屏 blur 缓存）干净窗四块切屏重测由 M34 承担（开发中，未出报告）。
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

## 5. M1 / M2 正式硬门差距对照表（截至 2026-12-24 本批文档刷新）

判定图例：**达标**（已有符合正式协议口径的实测证据通过）/ **未达标**（已有实测明确超出硬门）/ **未测**（尚无符合正式口径的测试证据，或只有不等价原型的局部观察）。**当前没有任何一项 M1 正式硬门在完整 `mountIR` 管线上被正式判为「达标」**；下表把已有的部分证据与缺口逐条拆开，防止误读。

### 5.1 M1 显式 `mountIR` API 原型硬门（口径以 `00` §4、`06` §2.3 / §8 为准）

| # | M1 硬门条目 | 目标门值 | 当前已有证据与实测状态 | 结论 |
|---|---|---|---|---|
| M1-1 | 冷挂载峰值 `frameMs` | **≤ 20 ms**（干净窗正式计时，同时披露 `row.t` 与 `wallToSettled`） | M21 批原型不是 `mountIR` 冷挂载测试；单帧记录里 `firstFrame.frameMs` 为样本值 0.4ms（非冷挂载组件集峰值统计，且非 `chrome.lock` 干净窗）。M35 `mountIR` 端到端原型与 M34 干净窗 wrapper 均在开发中，未出报告 | **未测** |
| M1-2a | 定宽数值 HUD L1 `kernel_step` 次数 | **= 0** | M0b 是原版 DOM 采样（未跑 IR）；M21 原型不调 wasm 布局但也不是 HUD TextSlot L1 管线。M22 LK2、M27 loader、M26 Text L1、M25 render-plan 与 M28 scheduler（`src/layout-scheduler/`）均已合入 `tower-base`（当前基线 `c134922`），M35 `mountIR` 仍在开发 | **未测** |
| M1-2b | 定宽数值 HUD L1 canvas `measureText` 次数 | **= 0** | 同上；M26 Text L1（advance cache + pen planner，`src/text-l1/`）已合入 `tower-base`（merge `c4d6edf`），但与 `src/runtime` TextSlot 的完整文本槽 L1 链路未在 `mountIR` 中浏览器联测 | **未测** |
| M1-2c | 定宽数值 HUD L1 单槽 JS 耗时 | **≤ 0.05 ms**（无插桩污染，按 `06` §7 批处理摊薄 + 逐槽校准口径） | 已有 M21 原型 **K=200 整场景更新均摊 0.1060ms（DPR1）/0.1150ms（DPR2）**，含 7 个字段块写 + 6 draw 提交 + instrumentation 与多次 `performance.now()`，**对象与口径都不等价于单槽 TextSlot 无插桩 L1**，且数值本身高于 0.05ms | **未测**（原型批均摊值不可冒称过门；也无证据证明正式口径已达 ≤0.05ms） |
| M1-3a | 对 Chrome 几何盒容差（DPR1 与 DPR2） | **≤ 0.5 px**（CSS px），`onlyReference=0`、`onlyAdapted=0`，`rectDiffCount=0` | M21 未做 IR 槽位与 Chrome `getBoundingClientRect()` 逐盒配对（`fixtureBoxes` 仅记录参照页 8 个选择器矩形，未做 IR 输出盒对拍） | **未测** |
| M1-3b | 对 Chrome `vsChrome` 像素门（DPR1 与 DPR2） | `paintMax=0.005`、`blobMax=16`、`inkMassMax=0.15`、`inkMax=0.5`（不放宽），`golden` 只来自原版 Chrome | ADR-014 已明确裁决当前 M21 原型像素**未达标**（`maxDelta` 186 / 166、`delta>4` 像素非零 61 / 87 个，禁止拿 0.0185% 比例放行）；且参照为同机 Chrome 渲染 `fixture.html`（非官方游戏 golden），`inkMass`/`ink` 与官方 `paint`/`blob` 口径未按正式门测 | **未达标**（依 ADR-014 明确裁决；正式 `vsChrome` 口径待 M35 重测） |
| M1-3c | 内部两臂 `irVsOld` 停稳像素门 | **`delta>4 = 0` 且 `maxDelta ≤ 2`**（同时报 `diffPixels`） | 尚未在同引擎旧管线两臂上跑 IR 停稳对拍（M35 开发中；`src/ir/`、`src/runtime/`、`src/lk2/`、`src/reconcile/`、`src/text-l1/` 等已合入基础模块，但 M25 render-plan/M28 调度器已合入基线，但完整 IR 渲染管线未组装） | **未测** |
| M1-3d | DPR=1 与 DPR=2 双测与 DPR 策略 | 两 DPR 都测，默认 `maxRenderScale=2 / maxPixels=2200000` 不降，回读 backing store | M21 原型已做 DPR1/2 双测并核对 `390×844` 与 `780×1688` backing（`dprVerified=true`，390×844 DPR2 共 1,318,080px < 220 万上限）；但这是原型画布校验，非 `mountIR` 整页 DPR 策略验收 | **未测**（仅原型 backing 自检达标） |
| M1-4a | 真实 GL 计数：对战无实时 backdrop | UI `glDrawCallsUi` **≤ 40**（剔除 Three，用 `uiPassDepth` 归属包装器） | 仅 M21 最小夹具原型 `6 draw`（自定 ≤10 目标过），非对战场景、非 `mountIR`、未含 backdrop/文字图集批/pass 岛；M23 GL 计数包装器 `tools/harness/gl-counter.mjs` 已合入基线 | **未测** |
| M1-4b | 真实 GL 计数：保留 2 个实时 backdrop | UI `glDrawCallsUi` **≤ 120** | 原型未实现 backdrop pass 岛，M34 实时 backdrop 基线未重测 | **未测** |
| M1-4c | 真实 GL 计数：卡组滚动预烘 backdrop / 实时 backdrop | 预烘 **≤ 45** / 实时 **≤ 100** | 原型未实现卡组滚动轨迹与 backdrop 模式；M21 的 6 draw 只证明批 A 基础合批结构可行 | **未测** |
| M1-5 | 卡组滚动 CPU `drawMs` 均值 | 实时 backdrop **≤ 2.2 ms** / 预烘 **≤ 1.0 ms**（同报 `gpuMs` 与帧间隔 p95） | 原型未测 `drawMs` 分段、`gpuMs`（timer query）与帧间隔 p95；M34/M35 未出数据 | **未测** |
| M1-附 | M1 靶子组件公开交互用例通过率 | **100%**（`06` §2.1 DOM 行为行） | M0b 只跑了**原版** Chrome 上的 DOM 采样步骤（clash 18/18、boxhead 15/15），没有 IR/桥接臂参与；M35/M36 开发中 | **未测** |

### 5.2 M2 真游戏 opt-in 硬门与前置门状态（`00` §4、`06` §8）

| 阶段 / 条目 | 硬门目标 | 当前状态 | 结论 |
|---|---|---|---|
| M0a 静态组件模板可行性 | 4 款 Top-50 `templateSourceId` 最保守覆盖率 `≥60%` 继续，`<50%` 收缩，`50–60%` 灰区 | 静态机械门 4/4 + 合并池 **100%**（`continue-component-ir`），但组数均 ≤50 饱和；非饱和最保守合并池 Top-10 **58.82%**、Top-20 **76.47%**；M0b 原版采样显示可解析元素节点 componentMatched 节点权重 clash **98.74%**、boxhead **100%** | **静态门通过（有饱和警示），组件 IR 路线继续获得运行时形态证据支持** |
| M0b 锁定基线干净窗账本与 harness 奠基（`06` §8） | `c8b2f04` 含 `#254` 后 `windowValid=true` 重测四块切屏与滚动、新鲜 bundle sha256、负例有牙 100% 拒绝、GL 包装无损自检、`kernel_step`/`measureText` 计数精确核对、批处理计时标定、冻结 M1 组件集 | **M19 已完成原版游戏运行时 DOM 采样**（非干净窗计时、不含 typora 旧管线基线）；**M34**（四块干净窗基线）开发中（工作区已有未跟踪 `tools/bench-baseline/`、`test/bench-baseline/`，尚无分支提交）、未出报告；**M23**（harness：GL 计数、domain-probes、metrics-adapter、gate-checks、fresh-bundles、clean-window）**已合并进 `tower-base-20261224`**（merge `fe3478a`），但其纯 Node 工具库尚未在真实浏览器门中联测验收；`windowValid=true` 新四块账本、负例有牙浏览器实测、包装无损自检均未落盘 | **未完成（原型采样已做，正式 M0b 干净窗账本与 harness 验收未完成）** |
| M2-1a ： 目标冷卡组峰值 `frameMs`  | `windowValid=true` 下 **≤20–25 ms**（承诺下沿 20ms，20–25ms 记「上沿达标」交 Chief 记录；对照历史 `eb90fb9` 97.5ms）  | 未接入任何真游戏，无 IR 臂读数  | **未测**  |
| M2-1b ： 冷卡组点击→完整上屏总墙钟 `wallToSettled`  | `windowValid=true` 下 **≤40–50 ms**（承诺下沿 40ms；对照 `row.t` 115.7ms，须与峰值同报）  | 同上  | **未测**  |
| M2-2 ： 与原版 Chrome 同游戏源码 P0 行为对拍  | **100% 通过**（事件序列/`target`/`defaultPrevented`、表单默认行为、滚动 `scrollTop`、DOM 文本/属性/子节点计数等）  | 未跑 IR 对拍；`08`（M43 刷新版）静态审计列出 A1–A8 共 8 组基线 shim 差异，明确保持【静态审计待复现】；M29 离线复现夹具已在分支提交（`6dd0faa`，Tower status=`completed` 5/5，未合入 `tower-base`），M33 原生 Chrome vs typora 双跑实测仍在开发中（0/6 tasks，分支尚无新提交），尚无动态复现报告落盘  | **未测**  |
| M2-3 ： 9 款游戏安全巡检 `pageerror`  | **9 款全部 `pageerror=0`**（且非 favicon 404=0、未捕获 rejection=0）  | 只在 M0b 跑了原版 clash 与 boxhead 两款（`pageerror=0`，boxhead 有 2 条 favicon 404）；9 款 IR 巡检未做  | **未测**  |
| M2-4 ： L3 回退熔断  | 同组件滑动 1s 内 L3 回退 **>5 次（第 6 次起）** 钉在 L3 至离屏，离屏后清除  | **M20 已合入 `src/runtime/fallback.mjs`**（`TierController`，`L3_WINDOW_MS`、`L3_RING_SIZE`、`L3_PIN_THRESHOLD` 常量与纯 Node 单测），但**未在 M2 真游戏负例组件上跑浏览器熔断验证**  | **代码已备（纯 Node 层），M2 浏览器硬门未测**  |
| M2-5：回退探测复杂度 | **O(变更槽数)**，变更槽集合为空时探测循环体执行 0 次，严禁每帧拼全树签名 | M20 `dirty.mjs`/`slots-update.mjs` 提供三通道脏追踪，M28 布局调度器已合入基线（merge `80a7b2b`）；整链路代码审计 + 变更槽数翻倍近线性实测未做 | **未测**（规范冻结） |
| M3（远景参照） | 9 款推广 + wx 包体 fail 级（主包 ≤4MB、主包+分包 ≤30MB、独立分包 ≤4MB）+ 四层微信证据 | 未进入 M3；wx 证据严格按 `07`：浏览器 mock < 插件 H5 < 模拟器 < 真机用户亲验，禁止冒称微信真机流畅 | **未开始** |

---

## 6. 账本维护规则（后续更新本文时遵守）

1. **新数据只追加/替换对应来源行，并同时改来源路径、commit 与生成日期**；历史 `eb90fb9` / `1df773d` 表保留作历史参照，除非 `DECISIONS.md` 明确归档废弃，不直接删旧行掩盖基线演进。
2. 任何 M0b/M1/M2 正式成绩必须附：`commit`、`typora` 基线 sha、fresh compat/runtime bundle sha256、Chrome 版本、GPU unmasked renderer、DPR 与实际 backing store、`windowValid` 全字段（计时门）、PNG/JSON 相对路径。
3. `docs/` 文件名引用只允许使用 §0 白名单 **13 篇（00～11 与 DECISIONS.md）** 及 `../README.md`、`../AGENTS.md`；报告/JSON 引用写仓内相对路径（如 `reports/m0a/m0a-results.json`），不要把机器绝对路径写进 Markdown 链接目标。
