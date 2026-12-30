# 06 · 质量门、基准协议与里程碑（06-QUALITY-GATES-AND-MILESTONES）

> 本文定义 audit 的四维等价验收口径、工具链防假绿规则、干净窗正式 A/B 协议、真实 GL 计数包装器、audit 自有基准 harness 与 M0a→M0b→M1→M2→M3 里程碑 Go/No-Go 门。所有硬门数字与项目统一口径一致，其它文档引用性能/质量门时以本节数字为准，不另立数字。
> 关联文档（白名单共 13 篇 `docs/*.md`：00～11 与 `DECISIONS.md`）：[00-VISION-AND-BOUNDARIES.md](00-VISION-AND-BOUNDARIES.md)、[01-ARCHITECTURE-OVERVIEW.md](01-ARCHITECTURE-OVERVIEW.md)、[02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)、[03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)、[04-LAYOUT-AND-TEXT-PIPELINE.md](04-LAYOUT-AND-TEXT-PIPELINE.md)、[05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md)、[07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md)、[08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md)、[09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)、[10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)、[11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)、[DECISIONS.md](DECISIONS.md)。另见根级 [README.md](../README.md) 与 [AGENTS.md](../AGENTS.md)。

> **【2026-12-29 门禁适用与当前状态注记】** 本文全部数值硬门、像素容差、`windowValid=true` 干净窗条件与防假绿协议**原样有效、零放宽**。环境优先级按 ADR-025 与 ADR-026 的先后修订关系理解：**最终交付与正式验收目标平台为微信小游戏（L4 真机性能为准、L3 模拟器不作性能门）**，但**日常迭代与性能达标主口径按 ADR-026 回本机硬件 GPU（本机 Windows Chrome 159 + AMD D3D11）`windowValid=true` 干净窗**，日常暂不做微信模拟器/真机校准（浏览器全达标后由用户主导）。当前 `main` 真实状态：① M1/M2 正式 `windowValid=true` 硬门**仍未通过**（旧文 `mountIR` 原型数字属非独占窗或纯 Node，不可当当前 AIR1 直驱成绩）；② 现行 AIR1 浏览器采集脚本 `tools/air-sample-runner/browser-boot.mjs` **尚未采集 `frameMs`/`layoutMs`/`drawMs`**，必须先在单干净窗补齐帧分项计时与点击 `wallToSettled` 再跑正式 A/B；③ 工具链默认 Chrome 参数含 `--use-angle=swiftshader`（CPU 软光栅），软光栅下的墙钟卡顿/超时**不得**直接当成硬件 GPU 正式性能结论，必须与硬件 GPU 分开标注；④ M1512 已合入封堵 `screenshot.errors`/`stepsPass=false`/`stepsTimedOut`/canvas 残图回退在 `run-sample` 与 `sample-gate` 的假绿；⑤ 历史 milestone 表中的 `mountIR`/`LK2` 路线名称为立项时命名，终态架构验收对象以 [`ARCHITECTURE-NO-COMPROMISE.md`](ARCHITECTURE-NO-COMPROMISE.md) 与 ADR-028 的同核心引擎为准。

> **2026-12-30 状态指针（as-of base `6ac5cc6`，M263）**：本文硬门数值、像素容差、`windowValid=true` 条件与防假绿协议原样有效（ADR-032 迁移期延后执行、不放宽）；当前产物与合入坐标见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l（统一核心 v1 1,722,438 B / 112 exports / ABI 1 / `0x7e`；ABI v2 `dist-v2` 2,293,158 B / 159 exports / ABI 2 / `0xffe`；**ABI v3 `dist-v3` 2,315,944 B / 175 exports / ABI 3 / `0x1ffe`**，Web/wx/tools 默认已切 `dist-v3`；上一轮 as-of `e415afee4` 见 §0.1k、`e6e223f7` 见 §0.1j）。
>
> **2026-12-30 状态指针（上一轮，as-of base `e415afee4`，M246；已被上方 supersede，原文保留）**：本文硬门数值、像素容差、`windowValid=true` 条件与防假绿协议原样有效（ADR-032 迁移期延后执行、不放宽）；当前产物与合入坐标见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k（统一核心 v1 1,655,589 B / 112 exports / ABI 1 / `0x7e`；ABI v2 `dist-v2` 2,197,205 B / 159 exports / ABI 2 / `0xffe`；上一轮 as-of `e6e223f7` 快照见 §0.1j）。

## 0. 基线坐标、引用约定与证据标签

| 项 | 固定值 / 规则 |
|---|---|
| typora 只读锁定基线 | commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora PR #284） |
| 基线路径配置 | 环境变量 `AUDIT_TYPORA_ROOT`（默认解析到 `audit/` 同级的 `../typora-wt-audit`）；锁定清单文件 `audit/typora-baseline.json` |
| 游戏源码/产物根 | 环境变量 `AUDIT_GAMES_ROOT`（默认 `../games`）；`games/*` 只读，不改游戏源码 |
| 仓库与许可证 | GitHub 目标仓 `Fzcpp/audit`（**public 公开开源仓**，`https://github.com/Fzcpp/audit.git`，ADR-022 由私有转公开）；许可证 PolyForm Noncommercial 1.0.0（与主仓 `lowpoly-game` `LICENSE` 正文一致；`package.json` `private: true` 仅防误发 npm，不发公共 npm 包、不单独开 Pages） |
| 本地目录与发布边界 | 本地 `D:\Projects2027\lowpoly-game\audit`；在 Tower 模式下作为本地集成分支 `tower-base-20261224` 的普通目录 `audit/**` 跟踪（`audit/` 引擎不进根仓 `main`/`origin/main`、不挂 `audit` gitlink、不触发 `audit` 自身 Pages CI）；每次 Tower 合并后由 Chief 同步发布到公开开源仓 `Fzcpp/audit`（独立 git 历史），本地 `lowpoly-game/audit` 同时维护指向 `Fzcpp/audit` 的独立 `.git`。看板 `audit-lab` 经用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`（ADR-022） |
| 代码引用写法 | typora 路径写相对 typora 仓根的 `路径:行号`（默认均指基线 `c8b2f04`）；游戏写 `games/<id>/...:行号`；根仓文档/报告显式加「根仓」前缀 |

证据标签约定（全文统一）：
- **【代码实证】**：已在 `typora-wt-audit` `c8b2f04` 打开源码逐行核对（部分纯 JS 逻辑另用 Node 只读调用 `UINode`/`parseFragment` 核对，未启动浏览器）。
- **【估算/推断】**：由静态结构、占比或工程经验折算/估计的量，或本文给出的工程设计参数，须标明验证阶段。
- **【未证实待验】**：必须在指定里程碑用真实 Chrome/设备运行验证后才能升格为结论的事项。

本文档历次刷新（含 MS1 停点 M74 同步）只修改 Markdown 文档，未启动 Chrome/Playwright/任何浏览器，未改 `typora-wt-audit` 与 `games/*` 任何文件，未触碰根仓 `.team/chrome.lock` 与 `.team/slots`。下文引用的 M0b 运行时 DOM 采样（M19）、M1 批 A 原型实测（M21）以及 MS1 新增合入报告（M33 divergences、M34 baseline、M35 mountir、M47 pixel-gates、M50 state-patches、M57 golden-selftest 等）均为**已落盘的运行报告或已交付报告**，本文只读核对落盘 JSON/报告与源码并标清各自窗口/环境边界，绝不把非干净窗、非独占参考窗或无文本合成夹具结果冒称为干净窗计时基线或完整 M1 达标。跨文档证据索引与逐项原始数据见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)。

> **MS1 里程碑停点说明（用户拍板方案 A）**：用户在 MS1 阶段拍板：①「audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写」（记入 [`DECISIONS.md`](DECISIONS.md) **ADR-021**，布局与字体 Rust 核心归 audit 自有 crate，外部 `typora-wt-audit` `c8b2f04` 降级为只读对拍 oracle，运行期不再强依赖外部 `layout_kernel.wasm`）；② 执行 **MS1 停点（方案 A）**：现有任务（关键在途为 M71 自有布局内核 crate、M73 MS1 组装验收 harness，以及本文档同步 M74）完成合并后，运行 **MS1 六道验收闸**（由 M73 `tools/ms1/run-ms1-audit.mjs` 纯 Node 自动执行，定义见 `09` §1.3），随后**全部开发 Agent 停下等待用户审核**。六道闸是 MS1 停点的工程自检与证据汇总，**不取代也不放宽**本节 §4 的 `windowValid=true` 协议和 §8 的 M0b/M1/M2 Go 硬门数字（`inkMassMax=0.15`、盒 `≤0.5px`、冷挂载 `≤20ms` 等一律原样保留）。收口回填更新：M71（merge `142a554`）、M73（merge `7cc4dcb`）、M74（merge `69c267d`）、M75（merge `61554b2`）均已合入 `tower-base-20261224`，`reports/ms1/MS1-AUDIT-REPORT.md` 与 `ms1-audit-results.json` 已由 `run-ms1-audit.mjs` 在主干正式生成：闸 1/2/3/6 `pass`（闸 3 `l2Mode=real-lk2`、纯 Node + mock GL；闸 6 `unexpectedCount=0`）、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`（M34 `windowValid=false` 等未达标项如实列出）。六道闸通过仅代表 MS1 纯 Node 工程自检与证据汇总完成，**不代表本节 M0b/M1/M2 Go 硬门通过**。

---

## 1. 当前性能基准账本（统一口径，禁止改写）

### 1.1 切屏基线：默认开 B5c + FSM-1，`hflush1` off 臂 `eb90fb9`

来源：根仓 `.team/work/perf/hflush1-ab-report-eb90fb9.md`（off 臂 97.5 / 48.6 / 72 / 34.2 ms，配对比 1.00/1.01/0.99/1.00，`windowValid=true`，390×844）。当前基线 `c8b2f04` 默认开性能底座为 **B5c + FSM-1 + SCROLL-PAINT-1**（根仓 `docs/ARCHITECTURE-AND-VISION.md:263,267`；`__typoraEnableFontSigMemo` 默认开逻辑见 `src/text/font-signature.js:794-796`，`setClip` 快路径见 `src/gl/renderer.js:4462-4466`）。注意以下硬边界：

- **#254 backdrop 边缘修复（squash `0425afe`）合入后仍缺 `windowValid=true` 的新四块基线，M0b 必须拿到正式重测。** #254 改为按元素世界边框盒逐元素模糊链采样（绕过共享整屏 blur 缓存），所以 `eb90fb9` 的四块数字只能作参照账本，不能直接当 `c8b2f04` 的现测成绩。**M34 进度更新（MS1 核对）**：M34 已在本机 Chrome 159 按锁协议跑了两次正式持锁重测并落盘合入 `reports/baseline/`（merge `ae6102c`），但两次 `windowValid` 均为 **`false`**（postWindow 宿主探针漂移 50.6%/51.2% 超 ±25%、`postDriftRatio` 1.2552/1.3069 超线，Attempt-1 另有 `maxLoadPct=74.64%>60%`），按协议停止重跑未放宽门。故 `c8b2f04` 正式 `windowValid=true` 账本仍未产出；M34 Attempt-2 参考中位数 `76.85/54.5/29.65/31.25ms` 仅作非正式参考，且 M34 用真实 `page.mouse.click`（`pointerUpSyncMs` 169.25ms 等计入 `row.t` 但不计入峰值行 `frameMs`）、裸跑 `layoutMs` 含 K（非 `Lp`），不可与下表直接当配对 A/B（详见 `11` §9）。
- 所有四块数字为 390×844、DPR=1、headless Chrome 正式持锁窗口的中位数；跨表不同窗口数字只作趋势参考。

| 指标（390×844，`windowValid=true`） | 冷卡组 | 冷对战 | 稳卡组 | 稳对战 | 口径说明 |
|---|---:|---:|---:|---:|---|
| 峰值 `frameMs`（ms） | **97.5** | **48.6** | **72.0** | **34.2** | rAF 回调内总帧耗时中位，不含点击帧外 `syncMs` |
| Lp = `layoutMs - kernelMs`（ms） | 47.9 | 25.9 | 39.65 | 22.25 | 互斥五元组第 1 项：级联 prep + apply 等布局非 kernel 部分 |
| K = `kernelMs`（ms） | 9.9 | 4.2 | 9.2 | 2.4 | 互斥五元组第 2 项：JS `kernel.layout` 墙钟 |
| └ 其中纯 `wasmMs`（ms，非独立相加项） | 5.2 | 2.7 | 4.45 | 1.35 | K 的子集，含 `alloc` 与拷贝（见 §3），**不得与 K 相加** |
| C = `collectMs`（ms） | 16.4 | 7.4 | 12.65 | 3.85 | 互斥五元组第 3 项：场景收集 |
| D = `paintMs - collectMs`（ms） | 22.8 | 11.0 | 8.95 | 4.8 | 互斥五元组第 4 项：绘制减收集 |
| 余量（ms） | 0.6 | 0.2 | 0.6 | 0.1 | 互斥五元组第 5 项 |
| 峰值帧外 `syncMs`（ms） | 10.9 | 9.3 | 6.0 | 5.7 | click `dispatchEvent` 同步耗时中位 |
| rAF 对齐 / 观测间隙（ms，约值） | ~6.8 | ~13.9 | ~10.45 | ~14.2 | 点击返回到观测到峰值帧之间的调度间隙 |
| `row.t`（点击→见峰值帧，ms） | **115.7** | **72.7** | **86.95** | **53.35** | 观测 rAF 回调里记录的 `now - t0`，含 rAF 对齐间隙 |

> **中位数不可相加提醒（【代码实证】由表内数字直接验证）**：上表 Lp/K/C/D/余量是对每一列独立取中位数。五列相加得 **97.6 / 48.7 / 71.05 / 33.4 ms**，与峰值 `frameMs` 中位 **97.5 / 48.6 / 72.0 / 34.2 ms** 相差 +0.1 / +0.1 / −0.95 / −0.8 ms。逐帧单帧互斥加和成立，不代表「各分量中位数之和 = 峰值中位数」。同理 `syncMs + 间隙 + 峰值 frameMs` 只能近似对照 `row.t`（四块算得 115.2 / 71.8 / 88.45 / 54.1 ms），不能当精确恒等式。

### 1.2 滚动基线与计时门纠正

| 事项 | 正确口径与数字 | 来源 / 证据标签 |
|---|---|---|
| 「皇战卡组滚动 26.1fps」 | 来自非干净窗：`fff015e` 归因窗建锁瞬间 `preChromeCount=16`、`windowValid=false`（触摸 ~26.11fps、JS `scrollTop` ~36.9fps），**不得作为当前干净窗基线** | 【代码实证·报告核对】根仓 `.team/work/perf/ab-scroll-offset-cache.md:233`、根仓 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md:56,83` |
| 干净窗 OFF 滚动基线（`1df773d` 树，`windowValid=true`） | touch **~49.03fps**、js **~50fps**；已顶本机 headless **~50Hz rAF 天花板**（native touch 参考 50.0fps / p95 20.1ms）；`frameMs` 均值中位 ~8.4ms（OFF touch 8.40 / OFF js 8.53ms）、`drawMs` ~5.3ms（5.27/5.30ms）、`buildRunMs` ~4.5ms（4.55/4.52ms） | 【代码实证·报告核对】根仓 `.team/work/perf/ab-scroll-offset-cache.md:176-181,230` |
| PR #279 滚动偏移 FBO 缓存正式干净窗 A/B 裁决 | **裁决默认 OFF（当前 `c8b2f04` 默认 false）**：touch `buildRunMs` 4.55→0.64ms、legacy buildRun 244→35.5，但 touch FPS 比仅 **1.01** [0.980,1.041]（3s 定长驱动墙钟比 1.000）；js 粗跳轨迹层构建 **196 vs 102**（offsetBuilds 171 + legacy 25 vs legacy 102）、`drawMs` 比 **1.21（慢 21%）**、`frameMs` 比 1.13、墙钟比 **1.09（慢约 9%）**、FPS 比 0.99、`>25ms` 长步 4→11。停稳像素 `delta>4=0`、`maxDelta≤2`、`rectDelta=0` | 【代码实证·报告核对】根仓 `.team/work/perf/ab-scroll-offset-cache.md:14-32,201,232-240`；开关默认 false 见 `src/page/scene.js:53`（`scrollLayerOffsetCacheEnabled = () => globalThis.__typoraEnableScrollLayerOffsetCache === true`） |
| B18 `timer` / `elixir` 0.3 / 0.5 门 | 测的是 **`kernelMs`**（`laid - built`，不含级联 `layoutStyleOf`/`prepMs`，含 opsPrep/encode/alloc/拷贝/wasm/decode），**不是 Chrome 端到端时延**；分母是历史 `405bc22` wasm 吞吐探针归一化而非 Chrome 原版；协议硬要求 `prewarm 763/763` 已在 `c335c73` 删除加载 prewarm 层后失效 | 【代码实证】`src/layout/rust-backend.js:2119-2122,2387-2390`；根仓 `.team/work/perf/B18-gate-threshold-recalibration-20261222.md:8-10`；`c335c73` 删除 `src/page/prewarm.js` 与 `tools/template-gate.mjs`（`git show --stat c335c73`） |
| timer / elixir 未过门的真实主因 | timer 主因是 **0.1ms 取整 + 小样本**（纯 wasm `step` p50 仅约 0.2ms：raw p50 235µs，扣时钟后 mean 236µs）；elixir 失败主因是每轮只抓冷首跳变 5→6 触发 `reflow=74` 重复度量（冷 elixir 扣时钟 mean ~567µs，而**暖态 elixir wasm p50 ~0.31ms** 本可过门） | 【代码实证·报告核对】根仓 `.team/work/perf/B18-wasm-fixedcost-split-50e8605.md:11-14,41-64`；`d4c580b` 正式报告 timer 0.37 / elixir 0.75 见根仓 `.team/work/perf/B18-step2d-rerun-timing-report-d4c580b.md:17` |

判定集与单测现行口径（防止抄过期 136/141/192/198 数字）：
- 【代码实证】`c8b2f04` 的 `conformance/cases.json` 为 **208 例、`next=221`、最大已用 `number=220`**（Node 直接读取核对）。
- 【代码实证】`c8b2f04` 的 `package.json` `scripts.test` 是纯 `node --test <显式文件列表>`（无浏览器）；其中仍包含 `test/template-warm.test.mjs`（测 `boot.js:405` 导出的 `createV2TemplateWarmController`，该控制器在生产 `boot.js` 内从未实例化，见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part A 第 8 组）。本轮未执行 `npm test` 全量，故不宣称 `c8b2f04` 的具体 npm 通过数；最近可查的合并树 QA 记录在 `1df773d` 为 733/733（根仓 `HANDOVER-2026-12-24/02:82`，#281 又加了 `test/p0-boot-dpr-sync.test.mjs` 用例）。
- 【代码实证】typora 仓内 `docs/PERFORMANCE.md:5,73`（写 `192/192`、`147f2f9`、`763/763`）与 `docs/WX-PERFORMANCE.md` 文首（写 `136/136`、`141/141`）以及根仓 `docs/ARCHITECTURE-AND-VISION.md:138-139`（写 `192/192`、`template-gate` 763/763）的对应条目**均已过期**，audit 一律以代码和现行报告为准，不在任何文档中把 136/192 当现行基线。线上 Pages 停在用户点名的 `T_rel=03776d2`（判定集 199/`next=214`），与 `c8b2f04` 子仓代码不同步（根仓 `docs/ARCHITECTURE-AND-VISION.md:286-292` 及后续发布记录、根仓 `HANDOVER-2026-12-24/README-00-START-HERE-新Harness接手指南.md:11`）。

---

## 2. 四维等价验收定义（几何盒 / 像素画质 / DOM 行为 / 性能双口径）

**Oracle 总原则**：
1. **几何与 DOM 行为的最高 Oracle 是原版官方 Chrome 运行同一游戏源码、同一输入脚本的实际结果**，绝不是 typora 兼容层 shim 或 `out/runtime` 表的自产读数（typora 兼容层本身存在已审计存量缺陷，见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part A；拿有缺陷的 shim 当 Oracle 会把 bug 复制进 audit）。
2. **golden 只能由官方 Chrome 生成**（typora 侧工具为 `node tools/golden.mjs --case <id>` 生成 `golden/<id>.json`、`node tools/reference.mjs --case <id>` 生成 `verify-output/conformance/<id>/reference.png`），绝不手改、绝不用 audit 或 typora 截图当参考（根仓 `HANDOVER-2026-12-24/02:12`、根仓 `HANDOVER-2026-12-24/06:41-43`）。
3. **两种像素对拍严格分开命名、分开报告**：`vsChrome`（audit/IR 对原版 Chrome）与 `irVsOld`（同引擎内 IR 新路径对旧管线两臂对拍）。`delta>4=0` / `maxDelta≤2` **只用于 `irVsOld` 内部增强门**；对 Chrome 原版沿用 paint/inkMass/blob 判据并如实报告 AA 差异，绝不用内部 0 差宣称「与 Chrome 像素全等」。

### 2.1 四维等价总表

| 维度 | 精确阈值（硬门） | Oracle 来源 | 测量条件与必须并列披露项 |
|---|---|---|---|
| **几何盒** | 目标节点 border-box `x/y/w/h` 最大偏差 **≤0.5px**（CSS 逻辑像素，`maxBoxDelta ≤ 0.5`）；IR/audit 内部两臂停稳 `maxBoxDelta` 亦 ≤0.5px 且 `rectDiffCount`（x/y/w/h 任一项 >0.5px 的盒数）=0 | 原版官方 Chrome `getBoundingClientRect()`（真实 DOM、冻结动画或明确停稳态采集）；内部对照为旧管线 `getBoundingClientRect` | **DPR=1 与 DPR=2 双测**（均按 CSS px 判 ≤0.5px，不乘 DPR 放宽）；并列报告 compared 盒数、`onlyReference`/`onlyAdapted`（必须为 0，防用截断数组或改选择器掩盖缺失节点）；**不沿用** `conformance-typora.mjs` 的 `tolerance=3`（`tools/conformance-typora.mjs:39,77`） |
| **像素画质（对 Chrome `vsChrome`）** | `paint ≤ 0.005`（≤0.5% 可见色差占比，`paintMax`）、最大连通块 `blob ≤ 16`（`blobMax`）、`inkMass ≤ 0.15`（`inkMassMax`，墨迹重量比容差 **不放宽**）、墨迹剖面位移 `ink ≤ 0.5`（`inkMax`），四者不放宽；另如实报告文本可见计数与 AA 差异 | 官方 Chrome 生成的 `golden/<id>.json` 与 `reference.png`；页面级动态场景用同 seed 同输入原版 Chrome 停稳/固定相位截图 | **DPR=1 与 DPR=2 双测**；字形 canvas 位图 vs DOM LCD 次像素 AA 差异必须单列说明，不拿 `inkMass=0.15` 掩盖整片字形缺失或错位；动态 3D `<canvas>` 自噪声须先测同臂自差并记录掩码区域占比（参考水果忍者画布噪声约 2%、基线漂移 3–4% 的历史定性，根仓 `AGENTS.md`） |
| **像素画质（内部 `irVsOld` 增强门）** | 停稳后 **`delta>4 = 0`（差值 >4 灰阶的像素数为 0）且 `maxDelta ≤ 2`**（0–255 灰阶绝对差）；并列报告 `diffPixels`（任意非零差） | 同一浏览器、同一 GPU/ANGLE 后端、同一旧管线 OFF（或旧路径）停稳截图 | 必须先确认两臂 `scrollTop`（连续 3 个 rAF 稳定 + 重申目标值，防惯性 fling 覆写，根仓 `.team/work/perf/ab-scroll-offset-cache.md:92`）、动画时钟与 `items/texts` 计数一致；未停稳单帧只作观察，不作 PASS 依据 |
| **DOM 行为** | M2：与原版 Chrome 同游戏源码双跑 **P0 行为对拍 100% 通过**；9 款游戏安全巡检 **`pageerror=0`**（且新增非 favicon 404=0、未捕获 promise rejection=0）；M1 靶子组件公开交互用例通过率 100% | 原版官方 Chrome 在相同输入事件序列、相同随机种子（默认 `seed=1592594996`）下录制的状态/行为轨迹 | 对拍项：界面路径与可达性、事件触发类型/顺序/`target`/`currentTarget`/`defaultPrevented`、表单原生默认行为（checkbox/radio 翻转与回滚、`input`/`change` 顺序）、拖拽/点选状态、滚动位置与停稳 `scrollTop`、DOM 文本/关键属性/子节点计数、业务回调可观察状态；发现 IR/桥接不支持 API 时显式走回退并计入 `tierCounts`，**禁止静默 no-op 换绿** |
| **性能双口径（同时报，严禁混用）** | 口径 A：**峰值 `frameMs`**；口径 B：**点击→完整上屏总墙钟 `wallToSettled`**。M1 与 M2 阈值见 §2.3 与 §8；内部 A/B 还须满足 `windowValid=true` 与单变量配对比 | 同一游戏、同一路径、同一轨迹的 OFF/ON 配对实测；上限参考为同窗口 `native`（原版 Chrome）等样本对照 | 同时报告：`syncMs`、rAF 间隔 p50/p95/p99 与 `>25ms`/`>40ms` 长步数、内部互斥分段（Lp/K/C/D）、`drawMs` 均值、`gpuMs`、GL 计数、结构指标 `tierCounts`、窗口 `windowValid` 全字段 |

> **盒口径说明**：typo 现行 `conformance-typora.mjs` 的 `paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15` 代码位置在 `tools/conformance-typora.mjs:39-44,176-179`；其中 `inkMax`（剖面位移）与 `inkMass`（墨重比）是两个不同指标，不得混写。它的盒差旧参数 `tolerance=3`（`:39`）与 `compareBoxes` 用 `golden` 表格盒对 `out/runtime` 表盒比较（`:61-88`），既非对 Chrome 实时 DOM 测量，也宽于 audit 的 ≤0.5px 盒门。audit 对 Chrome 原版盒测量必须直接取真实 DOM `getBoundingClientRect()`（在官方 Chrome 页面侧采集 JSON，再与 audit 页面对应逻辑节点/槽位的盒一一按稳定模板 ID/路径键配对，禁止按下标 zip）。

### 2.2 DPR 双测与像素采样的硬约束

- **DPR=1 与 DPR=2 都必须实测**，不互相替代。每次测量记录 `devicePixelRatio`、画布 `width/height`（backing 像素）与 `getBoundingClientRect()` CSS 尺寸；RSCALE 固定默认 `maxRenderScale=2` / `maxRenderPixels=2200000`（根仓 `docs/ARCHITECTURE-AND-VISION.md:11`），严禁用降渲染倍率、降 DPR 或放宽 `inkMassMax` 换性能。
- 【代码实证】本机 Chrome 159 headless 下，CDP `Emulation.setDeviceMetricsOverride` 只改 `deviceScaleFactor` **不会自动派发 resize / resolution MQL change**（根仓 `docs/ARCHITECTURE-AND-VISION.md:150`、`docs/PERFORMANCE.md:68`）。因此 audit 的 DPR 双测**默认用 `browser.newContext({ viewport, deviceScaleFactor: dpr })` 新建独立上下文**；若测试中途切 DPR，必须显式触发 `window.dispatchEvent(new Event('resize'))` 并断言布局请求 `viewport.dpr` 与 backing 尺寸已同步。
- 截图必须在同一页面 `devicePixelRatio` 下截取，比较前核对两张 PNG 像素宽高一致（DPR 不同导致图像素尺寸不同时先报错，禁止缩放后比对假装逐像素对拍）。

### 2.3 性能双口径的阶段硬门汇总（与统一口径逐字一致）

| 阶段 / 范围 | 口径 A：峰值帧 / 内部工作硬门 | 口径 B：时延硬门 | 计数与像素绑定硬门 |
|---|---|---|---|
| **M1 显式 `mountIR` API 原型**（靶子页挂载，非真游戏自动替换） | 冷挂载峰值**保守 `max(frameMs, syncMs)` ≤20ms**（计时自 `mountIR` 调用开始；引擎级 boot 预热单列 `bootPrewarmMs` 披露、不计入门值，禁止模板/组件级预热，见 §2.4）；卡组滚动 CPU `drawMs` 均值：实时 backdrop **≤2.2ms** / 预烘 backdrop **≤1.0ms**（**同报 `gpuMs` 与帧间隔 p95**） | 冷挂载同时报告 `row.t` 与 `wallToSettled` 实测分布（M1 硬门先卡峰值 ≤20ms，总墙钟作强制披露项） | 定宽数值 HUD 槽 L1 更新：**`kernel_step` 次数 = 0、canvas `measureText` 次数 = 0、单槽 JS ≤0.05ms**；盒 **≤0.5px**、`inkMassMax=0.15` 不放宽、golden 只来自原版 Chrome 且与正式门同环境同 Chrome 版本（本机 Windows Chrome 159 + AMD D3D11，见 §2.4）、DPR=1/2 双测、`irVsOld` 停稳 **`delta>4=0` / `maxDelta≤2`**；真实 GL 计数（剔除 Three 见 §5）：对战无实时 backdrop **≤40**、保留 2 个实时 backdrop **≤120**、卡组滚动预烘 backdrop **≤45** / 实时 backdrop **≤100** |
| **M2 真游戏 opt-in**（`clash-royale` + `boxhead` 首选，`brick-breaker` 备选） | `windowValid=true` 下目标冷卡组峰值 **`frameMs ≤ 20–25ms`**（同时报峰值 `frameMs` 与分布，不取最好一次） | `windowValid=true` 下冷卡组**点击→完整上屏总墙钟 ≤40–50ms**（对照基线 `row.t` **115.7ms**；注意 `row.t` 本身还只是到峰值帧时刻，口径 B 到完整上屏更严格或同级披露，严禁拿峰值 20ms 冒充时延 40ms） | 与原版 Chrome 同游戏源码双跑 **P0 行为对拍 100%**；9 款游戏安全巡检 **`pageerror=0`**；回退熔断：**同组件 1 秒内 L3 回退 >5 次则钉在 L3 至离屏**；回退探测复杂度 **O(变更槽数)**、**严禁每帧拼全树签名** |

> 关于「20–25ms」「40–50ms」区间写法：本文与统一口径保持一致写为区间。为避免执行时被任意解释成「选宽上限」，正式裁决采用**下沿为承诺目标、上沿为可接受门槛的显式记录**：M2 报告须写清实际测得的峰值 `frameMs` 中位与 p95、`wallToSettled` 中位与 p95；若峰值落在 (20, 25] ms 或总墙钟落在 (40, 50] ms 区间，标记为「上沿达标/目标区间未满分」，由 Chief/用户在 `DECISIONS.md` 记录是否准入 opt-in 默认策略；若 >25ms 或 >50ms 一律判 No-Go。该解释是执行纪律说明，不改变统一区间数字本身。

> **2026-12-26 用户修订对齐引用（单一事实源见 §2.4.3 与 [`DECISIONS.md`](DECISIONS.md) ADR-025）**：最终产品目标为**微信小游戏合集**（主包一份 audit 引擎与内核 wasm `audit_layout_kernel.wasm` / `audit_font_shaper.wasm`，各分包游戏共享同一 JSVM 与同一内核实例，不得每分包重复打包/实例化 wasm）；正式验收环境改为**微信小游戏平台**（L4 真机性能为准，L3 微信开发者工具模拟器作功能/行为佐证且模拟器数字不作性能门；保留 L1 静态/L3/L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签），本机 Windows Chrome 159 + AMD D3D11 改为开发期参考/先行预检环境；boot 阶段允许**引擎级、零模板数据的内核编译预热**（仅触发 kernel 函数的 Liftoff 编译，不接触任何模板/IR/被测数据）并单列 `bootPrewarmMs` 分项（wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载），**不计入**每款分包游戏首次挂载的保守 `max(frameMs, syncMs)` ≤20ms 门，模板/组件级预热仍一律禁止。上表所有数值门保持原样不放宽。

**「完整上屏 `wallToSettled`」的测量定义（【估算/推断·规范设计】，待 M0b 计时基线/harness 冻结实现；截至 2026-12-24 尚未冻结实测）**：
- 起点 `t0`：点击事件 `dispatchEvent`（或真实 CDP 输入落点）开始前读取的 `performance.now()`；同时单独记录 `syncMs`（同步派发返回耗时）。
- 终点条件（同时满足）：① 目标界面所有业务断言 `assertState` 为真；② 目标区域盒与停稳参考盒差 ≤0.5px；③ 连续 ≥3 个 rAF 内无新增 `layoutMs`（纯布局）、无新增静态段/run 纹理重烘（或 IR 对应纹理重传/重建计数增量为 0）、无未完成的图片解码占位切换；④ 该帧 `gl.finish()`（仅在终点检查点调用一次，不在逐帧热路径调用）或经 FBO 像素读回确认后记录 `performance.now() - t0`。
- 严禁把 `capFrames`/`capMs` 固定采样窗结束时刻（`wallMs`）当作 `wallToSettled`（见 §3 陷阱 8）。

### 2.4 2026-12-25 用户拍板：M1 cold mount boot 预热与正式环境固定（单一事实源）

> 背景：M250 远程参考窗复测后，M251 已把两项待拍板项登记在 `09` §7.9 与 `11` §14.41。用户于 **2026-12-25** 明确确认**按推荐执行**：① M1 cold mount 允许引擎级 boot 预热并披露，禁止组件级预热，计时从 `mountIR` 开始、门用保守 max；② M1 正式 golden/浏览器环境统一为本机 Windows Chrome 159 + AMD D3D11，远程 Linux Chromium 140 仅参考。本节是这两项拍板的**单一事实源**；§2.3 M1 行、§4.1 环境记录、§4.3 后注与 §8 M1 行均按本节对齐。**本拍板不放宽 §2.3 / §8 的任何数值硬门，也不改变 M1 整体未通过的现状。**

#### 2.4.1 拍板一：M1 cold mount 允许引擎级 boot prewarm（禁止组件级预热）

| 项 | 拍板口径 |
|---|---|
| 允许的预热范围 | **仅限引擎级 boot 预热**：wasm compile/instantiate（自有布局内核 `audit_layout_kernel.wasm`、`audit_font_shaper.wasm`）、FontShaper/系统字体打开与解析、WebGL context 创建与 shader 编译/链接、引擎模块加载等与**被测模板/组件无关**的一次性引擎初始化 |
| 单列披露 | boot 预热的耗时单独记为 **`bootPrewarmMs`** 并按项目分项清单披露（至少拆分 wasm compile/instantiate、FontShaper/字体打开、WebGL context/shader 编译、模块加载等），写入报告与 M1 manifest；**不计入** cold mount ≤20ms 门，但必须与冷挂载读数并列披露，不得省略或混入其它桶 |
| 禁止项 | **禁止任何被测模板/组件级预热**：`mountTree`、`audit_step`、style/text 编码、`drawPlan` 构建、组件池/实例池/缓冲预分配、glyph atlas 生成，以及被测模板的任何布局/绘制/字形/纹理预热等，均不得前置到 boot 或 `mountIR` 计时开始之前；不得以「预热」为名把冷挂载工作量搬到计时外 |
| M259 裁决注记（inert 预热禁止，2026-12-25） | M259 对 M252 后计时内剩余 cold mount 的纯 Node 冷/暖拆解提出「优化 D」：在 boot 用 **inert placeholder 模板预调 `audit_step`** 预热内核/JS 路径（另含同类 **JS inert-path rehearsal**，即以空/惰性路径预演计时内 JS 路径）。**裁决：两项均属禁止项，一律不允许**——`audit_step` 前置与否不取决于目标是否为真实模板，placeholder 模板的调用同样是把计时内挂载工作（内核首调与 JS 冷路径）搬到计时外，与上行禁止项及「模板级预热点为 0」的负向核验直接冲突；JS inert-path rehearsal 同理（预演惰性路径仍属前置被测路径的冷启动工作）。**本裁决不放宽任何数值门**（≤20ms 及本节其余口径原样）；合法的后续优化只在计时内做功：M259 定位的 A（mountIR own-rust 路径双深拷贝：cold 约 4.2ms 减法估计 + mirror 克隆约 0.36ms，立项 M260）、B（kernel session 首次 style 缓冲编码冷 3.71–3.97ms 的逐字段 DataView 写加速，字节格式不变，立项 M261）、C（glyph atlas 按首挂实际使用字形子集烘焙 + 新字形增量烘焙，图集仍在首次计时 mountIR 内构建，立项 M262）——预期收益均待各自立项实测【估算/推断】，细节见 `09` §7.11 与 `11` §14.45 |
| 计时起点 | cold mount 计时**从 `mountIR` 调用开始**（`mountIR` 入口到完成同步挂载工作）；boot 阶段发生的引擎级预热发生在计时起点之前，不计入 |
| 门的统计量 | 冷挂载峰值门**继续保守 `max(frameMs, syncMs)` ≤20ms**（不改为仅 `frameMs`，也不放宽到只看 rAF 帧）；同时按 §2.3 强制披露 `row.t` 与 `wallToSettled` |
| 披露与审计 | 报告/manifest 必须列出 `bootPrewarmMs` 分项清单与各项耗时、引擎级预热调用点，以及「`wasmInstantiateCallsDuringMountIR=0` / 模板级预热点为 0」的负向核验；若任何被测模板/组件工作发生在 `mountIR` 之前，该次测量判 **invalid**，不得作为 M1 正式门证据 |
| 现状不变 | 本拍板只定义「什么算 cold mount、什么可单列」，**不追溯改变** M250 远程参考窗读数（DPR1 57.8 / DPR2 62.7ms，仍远高于 ≤20ms 且 `windowValid=false` 非正式窗）；**M1 cold mount ≤20ms 仍未达标、M1 整体仍未通过** |

#### 2.4.2 拍板二：M1 正式 golden 与浏览器环境固定（本机 Windows Chrome 159 + AMD D3D11）

| 项 | 拍板口径 |
|---|---|
| 正式环境 | M1 正式门与 official golden 固定为**本机 Windows Chrome 159（基准完整版本 `159.0.8154.113`）+ AMD D3D11 硬件后端**（`WEBGL_debug_renderer_info` 记录 `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`），同时满足 §4 的 `chrome.lock` 干净窗与 `windowValid=true` 协议 |
| manifest 记录 | Chrome 完整版本号与机器指纹（OS/平台、GPU vendor/renderer、字体环境等）写入 M1 报告与 manifest（`env` 字段，与 §4.1 第 4 条一致）；**M1 期间不升级** Chrome/GPU 驱动/字体环境 |
| 远程环境定位 | 远程 Linux Chromium 140（SwiftShader，`audit-tencent`，如 M243/M250 参考窗）**仅用于开发/回归参考**（非正式窗，可作优化迭代对照），**不用于正式门，也不用于 official golden**；其 `windowValid=false` 读数不得写成 M1 正式门结论 |
| golden 采集 | **golden 必须与正式门同环境、同 Chrome 版本采集**（本机 Windows Chrome 159 + AMD D3D11）；golden 只能由原版官方 Chrome 在同一游戏源码上生成，仍遵守 §2.1 Oracle 总原则与「golden 只来自原版 Chrome」 |
| 环境变更 | 改环境（升级 Chrome、更换机器/GPU/驱动/OS/字体环境等）须**重新采集 golden 并单独记录**（变更内容、新环境指纹、重采前后 golden 差异与原因），不得沿用旧环境 golden 顶替，也不得静默换环境 |
| 现状不变 | 本拍板只固定正式口径的环境，不改变任何像素/盒/性能硬门数值；此前 M90 的远端白名单 4 场景像素参考结果与 M250 的远程参考窗读数均保持其原有限定（参考证据），**不使 M1 像素门/整体硬门达标** |

#### 2.4.3 2026-12-26 用户修订：最终目标改用微信小游戏合集、引擎级零模板内核编译预热与正式验收平台（单一事实源续）

> 背景：用户于 **2026-12-26** 明确最终产品面向**微信小游戏平台**，并确认 Liftoff 惰性编译等内核首次编译属**引擎级 boot 成本**、不同界面/分包游戏共用这一次耗时，应扣除后看冷挂载是否 <20ms。据此对 §2.4.1/§2.4.2 的 2026-12-25 拍板与 M259 裁决做口径修订，并记入 [`DECISIONS.md`](DECISIONS.md) ADR-025。**本节是 2026-12-26 修订的单一事实源**；§2.4.1/§2.4.2 与 §2.3/§4/§8 的 2026-12-25 历史文字原样保留不回改（只追加引用），与本节冲突处以本节为准；**本节不改任何硬门数值、不放宽 `≤20ms` 等既有阈值**。

| 项 | 2026-12-26 修订口径 |
|---|---|
| 最终目标（微信小游戏合集） | 最终产品面向**微信小游戏合集**：主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏**共享同一 JSVM 与同一内核实例**，**不得每分包重复打包/实例化 wasm**（工程约束见 [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §3.2/§3.3/§9.4） |
| 允许的预热范围（修订 §2.4.1） | 在 §2.4.1 引擎级初始化（wasm compile/instantiate、FontShaper/系统字体打开与解析、WebGL context 创建与 shader 编译/链接、引擎模块加载等）之外，**允许 boot 阶段做引擎级、零模板数据的「内核编译预热」**：只触发 kernel 函数的 **Liftoff 编译**，**不接触任何模板、IR 或被测数据**；`audit_step` 的模板/IR 执行不在允许范围内 |
| boot 分项披露 | boot 预热耗时单列 **`bootPrewarmMs`** 分项披露，至少拆分 **wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载**；写入报告与 manifest，**不计入**每款游戏的冷挂载 ≤20ms 门，但必须与冷挂载读数并列披露，不得省略或混入其它桶 |
| 对 M259 裁决的覆盖关系 | M259（§2.4.1 注记）关于 **inert/placeholder 预热禁止仅对「模板/被测数据相关」调用维持**（例如用 inert placeholder 模板预调 `audit_step`、触碰任何模板/IR/被测数据的预热仍一律禁止）；**引擎级零模板内核编译预热按本裁决允许**（见上行）。除本裁决明确的引擎级零模板内核编译预热外，其余前置被测路径/模板的预热（含以空/惰性路径预演计时内 JS 被测路径的 rehearsal）仍属禁止项 |
| 仍一律禁止的模板/组件级预热 | **`mountTree`、真实模板的 `audit_step` 工作、style/text 编码、`drawPlan` 构建、组件池/实例池/缓冲预分配、glyph atlas、模板布局/绘制/字形/纹理预热都在门内**，一律不得前置到 boot 或计时开始之前（与 §2.4.1 禁止项一致，不因本次修订放宽） |
| 冷挂载门计时与统计量 | boot 预热完成后**每款分包游戏首次挂载**的保守 **`max(frameMs, syncMs)` ≤20ms**（§2.4.1 计时起点与保守统计量不变，范围落到每款分包游戏的首次挂载）；**若某游戏首次触发尚未编译的 kernel 函数，其增量编译计入该次挂载并披露**（不得以「boot 未预热到」为由移出计时） |
| 正式验收环境 | **正式验收环境改为微信小游戏平台**：以 **L4 真机性能**为准，**L3 微信开发者工具模拟器**作功能/行为佐证且**模拟器数字不作性能门**；保留 **L1 静态 / L3 / L4** 分层证据与 **`[L3-模拟器]`/`[L4-真机]`** 标签（[`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §8.2 分层铁律继续有效） |
| 本机 Chrome 环境定位（修订 §2.4.2） | 本机 **Windows Chrome 159 + AMD D3D11** 改为**开发期参考 / 先行预检环境**，不再作最终正式门环境；历史报告口径（含 §2.4.2 原拍板、M250/M258/M90 等历史读数与 `windowValid=false` 账本）**不回改，只追加修订注记** |
| 维持不放宽 | `max(frameMs, syncMs)` ≤20ms 门值与 §2.3/§8 的其余数值硬门（L1 `kernel_step=0`/`measureText=0`/单槽 ≤0.05ms、盒 ≤0.5px、`inkMassMax=0.15`、内部 `delta>4=0`/`maxDelta≤2`、GL 四档 ≤40/≤120/≤45/≤100、`drawMs` ≤2.2/≤1.0ms 等）全部原样；golden 仍只来自原版官方 Chrome（§2.1 Oracle 总原则不变）；ADR-012 对 manifest prewarm / Live Self-Warm / 模板与组件预热的禁止继续有效；**M1 整体未通过现状不变** |

---

## 3. 测试工具链防假绿陷阱全表

下表每条都给出基线 `c8b2f04` 的代码/文件行号或历史报告实证。凡 audit 修改或依赖级联、解析器、`boot.js`、`scene.js`、`tree.js` 的对比测试，必须先过本表的对策检查。

| # | 陷阱 | 证据（基线 `c8b2f04` 或标明来源） | 假绿机理 | audit 强制对策 |
|---|---|---|---|---|
| 1 | **`template-gate` 不重打 compat bundle；且 `c8b2f04` 上该脚本已被删除** | 历史实证：`tools/template-gate.mjs` 只重建 `typora-runtime.js` 不重打 `typora-compat.js`，而 `boot.js` 优先加载 compat bundle（根仓 `docs/ARCHITECTURE-AND-VISION.md:149`、typo `docs/PERFORMANCE.md:65-67`）。代码实证：`loadCompat(base, bundle)` 在 `bundle` 非空时直接 `import(resolveAgainstBase(bundle))`（`src/page/boot.js:277-281`）；`tools/build-game.mjs:84-115` 用 esbuild 把 `compatEntry` 打成 `outDir/typora-compat.js`（`:100`）并写入 `compatBundle: "./typora-compat.js"`（`:131`）。**基线现状**：`tools/template-gate.mjs` 与 `package.json` 的 `check:template-gate` 已在 PR #249（`c335c73`）删除，`git show --stat c335c73` 显示该文件删除 1111 行；`--prebake`/`--no-prebake` 也已是兼容 no-op（`tools/build-game.mjs:33`、`tools/build-collection.mjs:38`），但根仓 `docs/ARCHITECTURE-AND-VISION.md:139` 与 typo `docs/PERFORMANCE.md:65` 仍写旧 `template-gate` | 页面加载了磁盘上旧的 `typora-compat.js`，新改的 `tree.js` 级联/解析器根本没进浏览器；或反过来读到旧表造成「零收益」假结论。在 `c8b2f04` 直接调 `npm run check:template-gate` 还会因脚本不存在失败或被人改用陈旧预建页绕过 | audit harness 每次构建或每次运行开始**现打 runtime 与 compat 两个 bundle**（调用 `tools/build-game.mjs` 并核输出目录内 `typora-compat.js`、`typora-runtime.js` 均更新），计算并落盘两者 **sha256**，检查构建期注入的标记字符串（开关名/构建 nonce）存在；HTTP 服务从内存快照伺服，核对每次响应 body 的 sha256 与现打包产物一致；页内回读运行时标记与 `flagReadback`；禁止复用 `site/typora/` 或 `out/` 旧夹具。参考正面实践：根仓 `.team/work/perf/prebake2-combined-ab-report.md` §1–2 的 fresh compat + served sha 核验 |
| 2 | **`runtime-layout.mjs` 走原生 `getComputedStyle`，`conformance` 用 `render-golden` 出图，均不证 `tree.js` 级联与生产 `scene.js` 合成** | `tools/runtime-layout.mjs:96` 在普通真实 DOM 页面 `goto`（无 compat shim 接管），`:107-110` 动态 import `measure.js`/`rust-backend.js`/`wasm-kernel.js`，`:134,154,245,251,265,303,335` 直接调用页面原生 `getComputedStyle(...)`；`:516-518` 写 `<emit-dir>/<id>.json` 与 `<id>.request.json`。`tools/conformance-typora.mjs:24` 硬编码 `runtimeDir = path.join(root, "out", "runtime")`（不支持 `--runtime` 参数），`:115` 调 `tools/render-golden.mjs` 渲染表，盒容差 `tolerance=3`（`:39,77`） | 改了 `compat/src/ui/tree.js` 级联，`runtime-layout` 与 `conformance` 照样全绿，因为样式来自 Chrome 原生级联而非 `tree.js`；且 `render-golden` 投影不走生产 `scene.js` 的 `collect`/`runCache`/分段/backdrop 调度；3px 盒容差也会掩盖 audit 的 0.5px 级盒误差 | 级联改动必须用「新鲜 compat bundle + 真机 shim 内 `getComputedStyle`/`layoutStyleOf` 对原版 Chrome」做等价验证（可参考 `tools/runtime-cascade.mjs` 思路但须核其当前实现与新鲜 bundle）；盒门用实时 DOM ≤0.5px；像素门同时补真实生产路径（IR 挂载页与旧管线页）的截图对拍，不把 `conformance` PASS 当级联/渲染等价证明 |
| 3 | **`--emit-dir` 相对路径与 `out/runtime` 旧表掩盖缺表** | `conformance-typora.mjs:24` 硬编码读工作树根 `out/runtime`；`runtime-layout.mjs:35,515-518` 把 `emit-dir` 按调用方 cwd 解析写盘；根仓 `docs/ARCHITECTURE-AND-VISION.md:271` 与根仓 `HANDOVER-2026-12-24/06:44-47` 记录了「相对 `--emit-dir` 写到调用方目录、旧表掩盖新例缺表」与「208 主表 + 208 request 共 416 个 JSON 须逐个 sha256 同步到 `<root>/out/runtime`」教训 | 新生成的表写到了别的目录，`conformance` 读的是 `out/runtime` 里的旧表，新增/修改用例假绿 | audit 若调用 `runtime-layout`，强制传**绝对路径** `--emit-dir`，再逐文件复制 `<id>.json` 与 `<id>.request.json` 到工作树 `out/runtime/` 并逐文件 sha256 核对 `mismatch=0`、文件数齐全；`verify-output/conformance/<id>/reference.png`（`conformance-typora.mjs:140`）必须来自官方 Chrome `reference.mjs`，缺图先用原版 Chrome 补齐，绝不从其他引擎截图代替。audit 自有基准默认**不依赖** `out/runtime` 表 |
| 4 | **`__typoraLayoutTrace` 开启才走 Acc/detail 分支，改变执行路径（观察者效应）** | `src/layout/rust-backend.js:1910-1911,2448`：`kernelDetail = globalThis.__typoraLayoutTrace ? makeKernelDetail() : null`，把它作为 `detail` 传给 `kernel.layout`。`src/layout/wasm-kernel.js:5852-5855`：`if (... && detail !== null && !opsPrepDeep ...) activeOpsPrepFlags.deckOps6Acc = new Float64Array(32)`；`:4562-4564`：`deckOps6Acc !== null` 时改走 `prepareNodePayloadDeckOps6Acc(...)`（Acc 专用路径）；`:1221` `styleSignatureNewDeckOps6Acc` 与 `:1132` `styleSignatureNewDeckOps6Level0` 分离；`:5863` `if (detail && !deep ...) opsForFlush = ops` 额外收集 op；各阶段 `detail ? now() : 0` 计时调用也只在 `detail` 非空发生（`:5849,4931`） | 开 `__typoraLayoutTrace` 做 profile 时，程序走的是 Acc 计数分支并多执行大量 `performance.now()` 与对象/字段读写；关掉 trace 的正式跑走的是非 Acc 分支。两套分支的微架构、缓存与耗时结构不同，用开 trace 的 profile 占比直接折算正式帧时间会失真 | audit 结构计数探针与耗时计时分离：热路径只做固定槽位整数自增（不每步调 `performance.now()`）；CPU profile 用 CDP `Profiler` 零函数包裹采样（参照根仓 `.team/work/perf/prep-collect-profile-690371c.md` 的「零函数插桩」与 `draw-buildrun-collect-profile-d360c19.md` 的 Pass D 干净 profile 分层），并做开/关探针的配对 A/B 校准观察者开销 |
| 5 | **`layoutKind='delta'` 只是标签，不代表局部增量生效** | `src/page/boot.js:1770-1786`：`else if (observerActive())` 分支里，先调 `planV2DeltaLayoutScopes`，只有 `deltaPlanInfo` 非空才设 `deltaScopes` 与 `lastLayoutDeltaScoped=true`（`:1778-1781`）；若 `deltaPlanInfo` 为 null，`deltaScopes` 仍为 `null`（`lastLayoutScopes = null` 见 `:1784`），但 `:1786` **仍无条件执行 `lastLayoutKind = 'delta'`**。`boot.js:1848-1849` 也特意用 `lastLayoutKind === 'delta' && lastLayoutDeltaScoped === true` 双条件区分真局部化。`lastFrame.layoutKind` 只是读 `lastSyncLayout.kind`（`:2050`） | 报表里 `layoutKindCounts.delta` 很高或 `layoutKind='delta'`，就被当成「增量布局成功、范围很小」，实际上可能整棵 root 全量 collect | 验收只看可验证结构计数：实际 layout 次数、scope 数、`upserts`/`remove`/`reflow`/`kernelCalls`/`reset`（来自非计时段或专门对拍采样）、`collectMs` 与 IR 的 `cascadeVisitedNodes`/`slotPatches`。IR 路径不沿用 `layoutKind` 字符串标签作为硬门 |
| 6 | **`wasmMs` 含 `alloc` 与拷贝；`kernelMs` 含 JS 编解码/物化，二者都不含级联** | `src/layout/wasm-kernel.js:4930-4940` `rawStep`：`started = now()` 在 `api.alloc(frameBytes.length)`（`:4932`）与 `new Uint8Array(...).set(frameBytes)`（`:4933`）**之前**，`finished` 在 `api.kernel_step`（`:4934`）之后，`wasmCallMs += finished - started`；输出 `outputView`/`slice`（`:4936-4938`）在 `finished` 之后。`src/layout/rust-backend.js:2110-2122,2380-2390`：`kernelMs = laid - built`，`applyMs = applied - laid`（`applyBoxes` 不在 `kernelMs` 内），`prepMs = entriesBuilt - passStarted`；`:1694-1700` `wasmMs: round(detail.wasmCallMs)` 只在 `kernelTimingTraceFields(detail)`（`detail` 非空）产出，**`lastFrame` 与 `__typoraMetrics` 均无 `wasmMs`/`kernelMs` 字段**（`boot.js:2041-2052,1099-1113`） | 把 `wasmMs` 当「纯 Rust 计算时间」或当「与 Chrome 可比的内核布局总时延」；或反过来拿 `kernelMs` 小（如 timer 0.2ms）宣称点击响应快，忽略前面几十 ms 的级联 prep 与后面的 collect/paint/sync | 报告分开写 `wasmCallMs`（注明含 alloc+copy）、`opsPrepMs`/`encodeMs`/`decodeMs`/`materializeMs`、`kernelMs`、`prepMs` 与完整 `layoutMs`；涉及级联或端到端体验的门一律用端到端 `frameMs`/`wallToSettled` 裁决，禁止用 `kernelMs`/`wasmMs` 替代 |
| 7 | **峰值 `frameMs` 不含 `syncMs`，也不证明 GPU 完成** | `src/page/boot.js:2001-2044`：`frameMs = performance.now() - frameStart` 在 rAF 回调内收尾计算；点击处理器同步 `dispatchEvent` 发生在 rAF 之外（根仓 `.team/work/perf/phase1-ab-page-hooks.mjs:238-243` 单独测 `syncMs`）。`boot.js:2048` 的 `lastFrame.syncLayoutMs` 只是同步布局子项，不等于整个 click handler `syncMs`；`gpuMs` 来自异步 GPU timer query（`src/gl/renderer.js:2325-2352` 轮询 `QUERY_RESULT_AVAILABLE`） | 分片或延后工作把单帧 `frameMs` 压小，但点击 handler 里同步 `innerHTML`/DOM 组装 `syncMs` 仍然很高，或峰值帧后还排着多次重烘帧——「单帧漂亮、用户仍等很久」 | 执行根仓 `docs/ARCHITECTURE-AND-VISION.md:103` 的**双口径诚实原则**：每次验收并列给出峰值 `frameMs`（含 p50/p95/max）与点击→完整上屏总墙钟（`syncMs` + rAF 间隙 + 完整呈现），严禁用 `frameMs` 峰值单指标充当界面即时呈现 |
| 8 | **`row.t` 含 rAF 对齐间隙；固定 `wallMs` 窗非完成时延** | 根仓 `.team/work/perf/phase1-ab-page-hooks.mjs:238-266,283-289`：`t0` 在点击前取，`tick` 由 `requestAnimationFrame(tick)` 驱动，观测到 `lastFrame !== prev` 时记 `row.t = nowPerf - t0`，结束条件是 `rows.length < capFrames && nowPerf - t0 < capMs` 跑满 40/48 帧或 `capMs` 截止后算 `wallMs`。根仓 `.team/work/perf/gen-prebake2-report.mjs:301,310` 明确写明 `wallMs` 是固定采样窗长而非最后一帧完成时刻；PR #279 touch 3s 定长驱动 `wallMsRatio=1.000`（根仓 `.team/work/perf/ab-scroll-offset-cache.md:18,119,230`） | ① `row.t` 从点击前计到观测 rAF 回调，包含下一次 vsync/rAF 对齐等待（headless ~20ms 周期），不是引擎纯工作耗时；② 固定窗 `wallMs` 几乎等于常数，被误当「界面完成加载时间」 | audit 同时报告：`syncMs`、点击→首个有效绘制帧 `row.firstPaint`、`row.t`（到峰值帧时刻，注明含 rAF 对齐）、以及 §2.3 定义的 `wallToSettled`（完整上屏总墙钟）；定长轨迹（如 3s touch 流）不看 `wallMs` 比，改看帧工作耗时、长步分布与结构计数 |
| 9 | **stack 区间 / 嵌套子计时不可相加** | 【代码实证】`lastFrame.layoutMs` 含 `kernelMs`/`prepMs`，`paintMs` 含 `collectMs` 与 `drawMs`，`drawMs` 内又含 `buildRunMs`/`rendererDrawMs`/`glyphsMs` 等（`boot.js:2041-2042`、`scene.js:4057,4578-4579`）；profile 侧根仓 `.team/work/perf/B18-layout-solve-split-9912cda.md:15,31` 明确标注「互有重叠，不可相加」、递归 inclusive 会重复计入；§1.1 表已实证互斥桶独立中位数相加也不等于峰值中位 | 把嵌套桶或带重叠的栈区间百分比相加得出 >100% 或虚假收益池；或把各段 p95 相加当总帧 p95 | 自报指标分两套：① **逐帧互斥分解**（单帧内满足 `Lp + K + C + D + 余量 = frameMs`），展示时用「每帧先互斥再算分位/均值」或注明为独立中位；② 嵌套指标只以父子层级展示，禁求和；CPU profile 统一用 self（exclusive）桶归一化到 100% |
| 10 | **headless ~50Hz rAF 天花板使 FPS 比钝感** | 根仓 `.team/work/perf/ab-scroll-offset-cache.md:34,176-181,230-233`：OFF touch 49.03fps、OFF js 50fps、native 50fps、p95 20.1ms，而 `frameMs` 仅 8.4–8.5ms 远低于 20ms 调度周期；PR #279 touch 内部 `drawMs` 降 25%（比 0.75）但 FPS 比只有 1.01 | 在 20ms 调度天花板下，把帧内工作从 8ms 降到 6ms 不改变 rAF 间隔，FPS 比恒 ~1.0——既会把真省工误判为「完全没收益」，也会让「打平 50fps」掩盖低端机/真机上的瓶颈 | 主结论看 CPU 帧耗时（`frameMs`/`drawMs`/`collectMs` 均值与中位）、>25ms/>40ms 长步、结构计数与 GL 计数；同时构造**超过 20ms 预算的重负载变体**（更多组件/更高分辨率纹理/真实 backdrop）或在 GPU 真机层验证，并明确标注「桌面 headless 50Hz 上限内结论不可直接外推 wx 真机」 |
| 11 | **`__typoraMetrics` 槽位口径与 `lastFrame` 差异** | `src/page/boot.js:1099-1113` 槽位为固定 21 个数值字段（无 `kernelMs`/`wasmMs`/`prepMs`/`syncMs`），`recordFrame` 在 `:2053` 以 `frameStart` 记入 `t`；`syncLayoutMs` 在 `:2048` 仅当本帧 `!layoutStart` 时取 `lastSyncLayout.ms`。`perf-cases/lib/metrics-adapter.mjs:103-124` 只映射这 21 个字段 | 从 `__typoraMetrics` 取不到 `kernelMs`/`prepMs` 时以为引擎 `kernelMs=0`；或把 `syncLayoutMs` 当点击 `syncMs` | audit 自有 metrics-adapter 直接采 IR 原生计数与包装器计数（§6.4），不依赖 typora 槽位里没有的字段；同步时延显式在事件驱动入口用一次 `performance.now()` 差值测量 |
| 12 | **离线微基准 / 子函数加速 ≠ 端到端正收益** | 根仓 `docs/ARCHITECTURE-AND-VISION.md:80,177,235`：CCC v2 本地 `buildRequest` 快 −2.62ms 但真窗冷切回退；CSM-1 离线 HIT 快 **10.15×** 正式 A/B 四块慢 4.1%–11.52%（`.team/work/perf/csm1-ab-report-e164cb3.md`）；Style Sharing 盒子全等但命中仅 16.2%（根仓 `.team/work/probe/style-share/style-share-report.md`） | 在隔离循环里缓存命中率被人为造高或跳过了真实 miss 路径，正式页面里 miss 成本反噬 | 任何优化/新机制必须过「离线正确性 → 真页 engagement 证明 → `windowValid=true` 正式配对 A/B」三关；离线数字只用于决定是否值得做原型，不进发布说明的「性能收益」栏 |
| 13 | **`wx-smoke` 是浏览器 mock（详见 07）与 `npm test` 纯 Node** | `tools/wx-smoke.mjs:7-11,45-99,253-255` 用 Chrome 真 DOM/canvas/Image 模拟 `wx`；`package.json` `scripts.test` 是 `node --test` | 浏览器 mock 下 WebGL2、图片解码、FS 读取全部走 Chrome 原生能力，微信 JSVM 的缺失全局与包限制完全测不到 | 证据分层严格按 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §8：mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；任何一层不得冒称更高层结论 |

---

## 4. 干净窗正式 A/B 协议（`chrome.lock` / `slots` 纪律与 `windowValid`）

### 4.1 锁与槽硬纪律（跑在 lowpoly-game 宿主机器上时无条件遵守）

依据：根仓 `.team/README.md:66-86`、根仓 `HANDOVER-2026-12-24/06-主机工具链操作与防踩坑手册.md:9-13`、PR #279 干净窗实践（根仓 `.team/work/perf/ab-scroll-offset-cache.md:46-96`）。

1. **权限与边界**：协议描述的是未来获得浏览器运行授权后的正式测试规程。当前文档撰写阶段**绝不创建、修改或删除 `.team/` 下任何文件，绝不碰 `chrome.lock` 和 `slots`**。
2. **两类并发机制不得混用**：
   - `.team/slots/`（最多 **≤2** 个活跃确定性非计时任务）：适用功能回归、像素/盒确定性门、`conformance`、非计时巡检。创建前先确认 `.team/chrome.lock` 不存在且当前活跃非计时槽数 **<2**（过滤文件名含 `released`、以及 `README.md`/`V5-CLEANUP*` 等非槽文件后计数，与 `perf-cases/run.mjs:43-45` 同口径），创建唯一 `slot-<任务>-<pid>.lock`（写 owner/task/pid/start），**同一执行者同时最多占 1 个 slot**。若运行期间发现 `chrome.lock` 出现，不新启动确定性任务（已跑的允许自然结束，计时者继续等）。结束用 **`Rename-Item`（或 Node `fs.renameSync`）改名为 `released-...`** 释放，**严禁 `Remove-Item`**。
   - `.team/chrome.lock`（计时独占锁）：正式计时/A/B 必须持 `chrome.lock`（`quiet=1`）。持锁期间**不得新启动任何 slot/确定性重任务**，不得开微信开发者工具刷新/预览编译，不得并发跑循环 `npm test` 或 cargo 构建；写文档/离线分析/提交代码在释放锁之后做。锁超过 45 分钟且无对应 Chrome/Node 进程才可由 Chief 清理（根仓 `.team/README.md:73`）。
3. **释放必须核对归属**：外层包装持有锁时记录 `pid` 与随机 `token`，释放前核对锁文件仍含本 `token`/`pid`，再用 `Rename-Item` 改名为 `chrome.lock.released-<时间戳>`（Windows 不用删除）。若锁已不存在或 pid/token 不符（外来锁），**绝不动外来文件**，并立即判本次 `windowValid=false`（参考 `perf-cases/run.mjs:106-129` 对 pid 的检查，audit 再加 `token` 防同 pid 复用误判）。
4. **机器与工具环境记录**：每次正式窗记录 `env`：引擎 git SHA、`layout_kernel.wasm` sha256、compat/runtime bundle sha256、Chrome 版本、GPU `WEBGL_debug_renderer_info` 的 vendor/renderer（区分硬件 GPU 如 `ANGLE (AMD ... D3D11)` 与 SwiftShader；参考根仓 `HANDOVER-2026-12-24/02:52` 硬件 GPU 实证）、`viewport`、DPR/RSCALE、seed、负载电源/节流标志。**M1 正式门环境按 §2.4 固定为本机 Windows Chrome 159 + AMD D3D11**，Chrome 完整版本号与机器指纹写入 manifest，M1 期间不升级；改环境须重采 golden 并单独记录。（**2026-12-26 修订**：正式验收环境改为微信小游戏平台，本机 Windows Chrome 159 + AMD D3D11 改为开发期参考/先行预检环境，见 §2.4.3 与 [`DECISIONS.md`](DECISIONS.md) ADR-025；历史文字不回改。）

### 4.2 建锁前严格排空循环 → 原子建锁流程

采用「先排空、再原子建锁、建锁后立即复核」顺序（修正历史上「锁已建但 `preChromeCount=16`」的污染方式）：

```
外层包装（PowerShell 或 Node wrapper，负责 outerMeta 记录）：
1. 清理本进程历史残留 context 配置，确认本次不需要 Chrome 的准备工作（构建 bundle、写夹具）全部在锁外做完，并记录各 bundle sha256。
2. 严格排空循环（间隔 15s 一轮，最长等待 1500s = 25min；超时置 drainTimedOut=true 并直接退出，绝不带污染建锁）：
     activeSlots = 统计 .team/slots 下非 released、非 README/V5-CLEANUP 的文件数
     chromeProcs = 系统 chrome.exe 进程数（同时用 OS 进程树排除脚本自身 Node 以外的误判；直接要求全局 chrome.exe=0）
     lockExists  = .team/chrome.lock 是否存在
     记录本轮 { ts, activeSlots, chromeProcs, lockExists } 到 outerDrainLog
   连续满足 activeSlots == 0 && chromeProcs == 0 && !lockExists 才进入下一步（建议连续 2 轮观察均为 0，间隔 ≥5s，防其它 wrapper 正在建锁瞬间）。
3. 原子建锁（fs.openSync(lockPath, 'wx') 或 PowerShell FileMode.CreateNew），内容写 { owner, task, pid, token(随机128bit), startIso, quiet:1, slotsBeforeLock, chromeBeforeLock }。
   写锁后立即再测一次 slots 与 chrome.exe 数，记入 preSlotsBeforeLock / preChromeCount；若此时已非 0（外部并发恰好挤入），立即按归属释放锁并判 preChromeCount>0，本轮作废不挑样本重跑。
4. 持锁跑正式 A/B（脚本内部每对/每场景检查锁存在、token/pid 匹配，并统计 foreignChrome）。
5. 子进程结束（不提前 process.exit，先关 HTTP server、关全部 context、browser.close() 并等 OS chrome 进程归零）：
   - 外层 wrapper 记录 scriptExitCode（真实子进程退出码）；
   - 在**仍持有锁**的状态下测 postChromeCount 与 postSlotsCount、openContextsAfterClose；
   - 确认锁 token/pid 仍匹配后，Rename-Item 把 .team/chrome.lock 改名为 chrome.lock.released-<ts>；
   - 确认 .team/chrome.lock 已不存在（lockExistsAfterRelease=false）；
   - 最后一次性写 outerMeta JSON。
```

> 注意已知坑：包装脚本若用 PowerShell `[DateTime]::Parse` 解析 UTC ISO 字符串当本地时间，会出现 `waitForQuietSec=28935.51` 这种装饰性假值（根仓 `.team/work/perf/ab-scroll-offset-cache.md:63,66` 已实证）；所有时间戳统一存 epoch ms（`Date.now()`）做差，ISO 仅作展示。`scriptExitCode` 必须由**外层 wrapper** 在子进程退出后记录，绝不能用子进程内部在退出前自报的变量冒充。

### 4.3 `windowValid=true` 硬条件清单（缺一不可）

下表合并统一口径、PR #279 外层 7 项 + raw 4 项（根仓 `.team/work/perf/ab-scroll-offset-cache.md:50-81`）与 B18/phase1 探针漂移经验，作为 audit 正式窗判定公式。所有项必须同时满足；任一不满足则整窗标 `windowValid=false`，结果只可留档诊断，**不得用于切默认或里程碑 Go 裁决，也不允许「删掉差的样本再判有效」**（协议内事先声明的负载/轨迹无效样本剔除规则除外，且须记录 `excludedSamples` 及原因、有效对数仍须达配对下限）。

| 类别 | 硬条件字段与阈值 |
|---|---|
| 排空与建锁 | `drainTimedOut=false`；`slotsBeforeLock=0`（锁创建前）；`preSlotsBeforeLock=0`；`preChromeCount=0`；`lockCreatedByWrapper=true`（本 wrapper 原子 `wx` 创建） |
| 锁全程归属 | `lockHeldThroughout=true`（全程每次检查 pid+token 一致，锁存在）；`lockMissingDuringRunCount=0`（如 #279 的 49 次检查全 `lockPresent=true`）；锁检查覆盖从首对开始前到最后一对结束 |
| 锁释放核验 | `lockReleased=true`（用 `Rename-Item`/`renameSync` 按归属改名释放）；`lockExistsAfterRelease=false`（释放后 `.team/chrome.lock` 不存在） |
| 尾态进程与上下文 | `postChromeCount=0`（浏览器关闭后在持锁下实测；允许包装器在关闭后轮询等待归零，最多 15s，超时记非 0 判 false）；`postSlotsBeforeRelease=0`（本任务未额外占 slot）；`contextsOpenAtEnd=0` / `openContextsAfterClose=0`（`contextLeakMax=0`） |
| 外来进程隔离 | `foreignChromeMax=0`：每次健康检查 `foreign = 全部 chrome.exe − own`，其中 `own` 是**本浏览器 root PID 的 OS 进程树后代闭包**（含 `--type=crashpad-handler`；CDP `SystemInfo.getProcessInfo` 会漏 crashpad 子进程，根仓 `.team/work/perf/ab-scroll-offset-cache.md:93` 已实证），并记录 `totalChromeCount`/`ownChromeCount` 满足 `foreign == total - own` |
| 退出码与错误 | **`scriptExitCode=0`**（外层 wrapper 实测子进程退出码，0 才有效；若有 fatalError/writeError/gate 失败导致退出码非 0 直接判 false）；`pageErrorsTotal=0`；未剔除的原生/引擎业务断言无意外失败 |
| pre/post 探针漂移门 | 锁前固定吞吐探针（锁外水位预探针建议 `maxDeviationPct < 20%`）PASS 后建锁；锁内 `preWindow` 与 `postWindow` 固定帧吞吐探针相对冻结基线偏离均在 **±25%**（比值 ∈ `[0.75, 1.25]`）内，且 `probesPass=true`。`post` 探针的采样次数与取值规则（如沿用单次或事先冻结的 3 次中位）必须在跑窗前写死，**一旦超 25% 即判 `windowValid=false`，不得跑完看数据不好临时加跑探针或连跑挑绿**（反面案例：CASC-1 第 2 轮 post `maxDev=37.1%` 判 `windowValid=false`，根仓 `.team/work/perf/casc1-ab-report-rerun.md`；正面参考：CCC v3 pre 2.1% / post 14.5% PASS，根仓 `.team/work/perf/ccc-v3-ab-report-f4795a1.md`） |
| 负载门 | 每轮页首 2s 负载采样 `loadAvg` 阈值按事先冻结协议（历史常用 `<60%` 记 `allLoadsOk`，正式低噪窗参考优秀基线的均值 2.5–6.3%）；任何超过阈值的轮次按事先声明规则标无效样本留档，不靠主观挑选 |

> **M1 正式门环境固定（§2.4，2026-12-25 用户拍板）**：M1 正式门与 official golden 的环境固定为**本机 Windows Chrome 159 + AMD D3D11**，Chrome 完整版本号与机器指纹写入 manifest，M1 期间不升级；远程 Linux Chromium 140 SwiftShader 仅作开发/回归参考，不用于正式门或 official golden；改环境须重采 golden 并单独记录。此条为 M1 正式门的附加环境前提，不替代、不放宽上表任一 `windowValid` 条件。
>
> **2026-12-26 修订注记（§2.4.3、ADR-025）**：正式验收环境改为**微信小游戏平台**（L4 真机性能为准，L3 微信开发者工具模拟器作功能/行为佐证且模拟器数字不作性能门；保留 L1 静态/L3/L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签），本机 Windows Chrome 159 + AMD D3D11 改为**开发期参考/先行预检环境**，不再作最终正式门环境；上一段 2026-12-25 原文作为历史口径保留不回改。上表 `windowValid` 条件继续适用于本机 Chrome 参考/预检窗与历史正式窗，不放宽。

### 4.4 ABBA 交错配对与 `native` 等样本配对

1. **单变量配对**：A/B 两臂除被测开关外必须同 HEAD、同 bundle sha256（通过运行时开关切换而非两份不同编译产物时，仍需在页面内回读开关值和 engaged 计数证明差异真的打开）。每对样本用全新 `browser.newContext()`、测完立即 `ctx.close()`，任意时刻只有一个前台页面（参考 LSW/PR #279 协议）。
2. **严格 ABBA 交错**：正式配对以「对」为单位交错：对 `1, 5, 9...` 顺序 `A → B`，对 `2, 6, 10...` 顺序 `B → A`（即 `ABBA` 排列 `A,B,B,A` 在一个 4 元超块内对称），或直接采用 #279 的「奇对 `OFF>ON`、偶对 `ON>OFF`」交替并固定每对内部 close 后开新 context。报告必须同时给出**配对差/配对比的中位数、配对胜率（如 `ON 胜 k/n`）与配对样本区间**，不只给两个独立总均值之比。
3. **native 等样本配对，绝不只跑 1 次**：`native`（原版 Chrome）参考臂必须与 OFF/ON 按**相同或固定比例但非 1 次**的样本数采集——正式验收要求 native 有效样本数 **n ≥ 主对比每臂有效对数的一半且 ≥8 次**（推荐每 1 对插 1 次 native，或按 `native` 每对固定位置穿插使 `nNative == nPairs` 形成三臂等样本），native 的 FPS/p95 报告中位数与 [min, max] 区间，不能只给一个单点 native 值。若 native 是「与主对比逐对相邻配对」的参考，须报告 `nNativeAdjacent`。
   - 教训实证：PR #279 中 js 段 native 8/8 因 `JS_TRAVEL_EXPECT=2139.34`（0.2px 容差）而原生 `scrollTop` 整数回读 `2140` 被全部剔除，`nNativeAdjacent=0`（根仓 `.team/work/perf/ab-scroll-offset-cache.md:33,79,207`）。audit 规则：**主对比（IR vs 旧管线）轨迹容差绝不放宽**；native 若因宿主原生取整导致同一轨迹位置存在固定整数舍入差，必须在协议设计阶段用原生轨迹精度预算（如 native 专用轨迹校验容差事先写明，并在轨迹 generator 里原生端也取整后生成期望表），使 native 能按事先公开的规则产等样本，而不是跑完后临时放宽。
   - CDP touch 下原生 Chrome 可能不滚动或 `travel=0`（`ab-scroll-offset-cache.md:43,213` 记载 headless 原生 CDP touch 不产生位移；`gate-lock-report.md:111` 也观察到 native touch `travelPx=0`）。若 native 用 JS `scrollTop` 驱动代替，必须明确标 `nativeDrive: "js-scrollTop"`，**不得把它写成原生手指触摸惯性对照**。

---

## 5. 真实 GL 计数包装器规范

目标：给 M1 的 GL 硬门（对战无实时 backdrop ≤40、保留 2 个实时 backdrop ≤120、卡组滚动预烘 ≤45 / 实时 ≤100）提供**不可作弊、归属清晰、低开销**的真实底层 GL 调用计数。

### 5.1 包装方式与原型链安全

- 【代码实证】不用 `Proxy(gl)` 包 WebGL context：`compat/src/dom/canvas.js:67-73` 注释记录 three 按 `gl instanceof WebGL2RenderingContext` / `gl.constructor.name` 判定 dialect，Proxy 会破坏 `instanceof` 并导致 three 误加 `#extension GL_OES_standard_derivatives` 被驱动拒绝。audit 包装器采用 **原地 `Object.defineProperty(gl, method, { value: wrapped, writable: true, configurable: true })`** 挂在 context 实例自有属性上，保留原型链；若宿主属性只读则尝试原型层挂接或记录「包装失败 → 本次 GL 门判 invalid」，绝不静默返回未计数结果。
- 包装器安装时机：`ctx.addInitScript`（在页面任何脚本和 `getContext` 之前注入），包装 `HTMLCanvasElement.prototype.getContext`（或 wx 的 `wx.createCanvas` 返回对象）返回的真实 `WebGLRenderingContext` / `WebGL2RenderingContext` 实例，并保证同一 `gl` 只包装一次（WeakSet 去重）。退出或卸载时 `unwrapGl(gl)` 恢复原函数，便于验证「包装本身不改变行为」。

### 5.2 Typora/audit UI 调用与 Three 调用的区分（剔除 Three 的可靠规则）

仅靠包装 GL 全局方法无法天然知道这次 `drawArrays` 是谁发的，必须显式划界：

| 方法 | 做法 | 防作弊核对 |
|---|---|---|
| **显式 pass 作用域标记（主方法）** | 在旧管线的 `scene.paint`/`renderer.draw` 外层与 IR 渲染器的各 pass 入口（`beginIrFrame`/`drawIrBatch`/`endIrPass` 等）包一层作用域计数器 `uiPassDepth++ / uiPassDepth--`（同步函数边界用 `try/finally` 保证成对恢复），GL 包装函数内只检查一个整数 `uiPassDepth > 0`。发生在 `uiPassDepth > 0` 内的 GL 调用计入 `ui*`，其余计入 `other*` | 页面 `evaluate` 读取计数器时核对 `uiPassDepth` 回到 0（若不为 0 说明异常路径漏 `finally`，本次样本 `valid=false`）；`other*` 数量必须单列展示，**严禁把 `other` 从总 GL 活动日志里删掉** |
| **Three 归属交叉核验** | 对 Three 的 draw 入口（包装 `WebGLRenderer.prototype.render` 或页内 Three 实例计数器，仅在诊断抽检时开启）统计 `threeRenderCalls` 与期间 GL draw 数，与 `otherDrawCalls` 比对；若出现 `uiPassDepth` 内混入大量 Three draw（例如直绘下 UI 在 Three rAF 里调用），用调用栈抽样（每 N 次或每个 pass 首 draw 取一次 `new Error().stack` 顶层函数名，不每 draw 取栈）抽查归属 | Three 渲染器的 `renderer.info.render.calls` 可作为辅助参照（非精确等同，因为阴影 pass/post pass 口径不同），仅作交叉 sanity check，不作硬门 |
| **GL 提交帧边界对齐** | 包装 `requestAnimationFrame` 回调边界或使用 `lastFrame` 帧序号/`glFrameSerial` 给计数打帧标签，区分「游戏 Three 帧」「UI 绘制帧」「present 提交」；纹理上传（`texImage2D`/`texSubImage2D`）单独计入纹理指标，不混进 draw call 上限，但用来解释 `gpuMs`/`drawMs` | 在合成/直绘同画布模式下（`directPresent`），UI 直接画在上屏缓冲上，必须明确 UI draw 的 `uiPassDepth` 边界与 Three render 边界互不嵌套（若嵌套以显式 UI pass 标记优先） |

### 5.3 必须输出的计数字段

所有字段按「每帧值」记录进 ring（同时输出窗口 sum/mean/median/p95/max），硬门按场景规定的统计量（默认轨迹窗内 UI 绘制帧的均值/中位按里程碑口径写明：GL draw 门默认对轨迹采样窗内**参与 UI 绘制的帧**取均值与中位并同时报告 max；正式冻结在 M0b）判定：

| 字段名（audit 规范） | 统计来源（GL 函数） | 定义与说明 |
|---|---|---|
| `glDrawCallsUi`（总 UI draw，主门基数） | `drawArrays` + `drawElements` + `drawArraysInstanced` + `drawElementsInstanced` 在 `ui*` 内的调用次数 | 一次 GL draw 函数调用计 1（含实例化 draw 计 1 次 draw call，同时另记实例数） |
| `glDrawCallsTypora` / `glDrawCallsDirect` | `uiPassDepth` 内 draw 调用，按旧管线阶段标记细分 | 旧管线（typora 对照臂）总 draw 与直接绘制阶段 draw；在 typora 旧管线内对应 `lastFrame.diagDrawCalls`（`boot.js:2093` 累计字段，注意核对它是 draw 计划计数还是 GL 调用计数——因此 audit **以真实 GL 包装计数为准**，`diagDrawCalls` 只并列参考） |
| `glDrawCallsBuildRun` | `scene.js` `buildRun`（或包装 `renderer.beginLayer`→`endLayer` 窗口）期间的 GL draw 调用 | 静态段 FBO 重烘产生的 draw 次数，是滚动卡顿与切屏重光栅的核心来源；`buildRun` 内调用也计入 `glDrawCallsUi` 总量（标明包含关系，禁止把 `glDrawCallsDirect + glDrawCallsBuildRun` 当互斥和，除非先证明分桶互斥——audit 实现时把 `direct` 与 `buildRun` 定义为**互斥子桶**：`inBuildRun` 内计入 `BuildRun`，其余 `ui` 计入 `Direct`，保证 `Ui = Direct + BuildRun + OtherUiBucket`） |
| IR 等效项：`irGlDrawCallsBatch` / `irGlDrawCallsSlot` / `irGlDrawCallsBackdrop` / `irGlDrawCallsText` | IR 各绘制 pass 边界内的 draw 调用 | 分别对应实例合批主 pass、未合批/特殊槽位 pass、backdrop 模糊/快照链 pass、文字/图集 pass；四者设计为互斥分桶，`irGlDrawCallsUi = batch + slot + backdrop + text + otherIrPass`，报告同时给总和与分项 |
| `otherDrawCalls`（Three / 非 UI draw） | `uiPassDepth == 0` 内的全部 draw 函数调用 | 单列报告以验证「剔除 Three」只是把 Three 分开统计而非让 Three 消失了；同时报告 `allGlDrawCalls = glDrawCallsUi + otherDrawCalls` |
| `fboSwitches` | `bindFramebuffer`（区分 `FRAMEBUFFER`/`DRAW_FRAMEBUFFER`/`READ_FRAMEBUFFER` 三列） | 每次 `bindFramebuffer` 调用次数 `fboBindCalls`，以及**目标绑定对象变化次数 `fboSwitches`**（跟踪上次各 target 绑定的 FBO 句柄，同句柄重复 bind 记 `redundantFboBinds` 而不计 `fboSwitches`；句柄用 WeakMap 分配整数 ID 计数映射，不用字符串拼接） |
| `programSwitches` | `useProgram` | `useProgram` 调用次数与程序句柄变化次数分开记录 |
| `uniformCalls` | `uniform1f/2f/3f/4f`、`uniform1i/2i/3i/4i`、`uniform1ui…`、`uniformMatrix2fv/3fv/4fv`、`uniform*fv` 系列 | 全部 `uniform*` 函数调用总数；另记录 `uniformBlockCalls`（`uniformBlockBinding`）单列 |
| `instanceRangeResubmits`（实例重提区间数）与实例结构指标 | 包装 `drawArraysInstanced`/`drawElementsInstanced`（记录 `mode`、实例数 `instanceCount`、若包装了 `draw*InstancedBaseInstance` 也记录 base）以及实例缓冲 `bufferSubData`/`bufferData`（通过绑定缓冲句柄 ID 归属到实例 VBO 集合） | **精确定义**：实例缓冲以槽位段（IR 中每个 draw item / 组件批次占用的实例区间 `[startInstance, endInstance)`）组织。① `instanceBufferUploads`：实例 VBO 的 `bufferData`/`bufferSubData` 调用次数；② `instancesDrawnTotal`：每帧实例化 draw 的 `instanceCount` 累加；③ `instanceRangeResubmits`：同一帧同一 `uiPass` 内，已经提交过一次 GL 实例 draw 的槽位区间再次被 draw 覆盖的次数（包含因桶溢出/闪退把同一区间拆成多次 draw 重提的部分——简化可审计口径：对实例缓冲按固定 stride 计算每次 draw 覆盖的实例下标区间，在帧末统计「实例下标总提交数 − 实例缓冲内去重后实际有效实例数」及「同一下标被提交 >1 次的区间个数 `overlappingInstanceRanges`」）。M1 若 IR 采用单写顺序追加实例流（无原地槽位段模型），则改为报告 `instanceBufferUploads`、每 draw 平均实例数与「同一实例批次对象在一帧内被重复绘制次数」，具体映射在 M1 按 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) 的最终缓冲布局冻结（此处机制映射标【未证实待验·M1 冻结】） |
| `texUploadCalls` / `texUploadPixels` | `texImage2D` / `texSubImage2D` | 区分全量纹理重建与局部 `texSubImage2D` 次数及上传像素量（解释 `gpuMs`/`drawMs` 与图集重传） |
| `resolveBlitCalls` / `readPixelsCalls` | `blitFramebuffer` / `readPixels` | MSAA resolve 次数与同步回读次数（同步 `readPixels` 在热路径必须为 0） |

### 5.4 包装器自身正确性与开销门

- **无损自检（每次正式 GL 门前做一次）**：同场景 `wrapper OFF` vs `wrapper ON` 各跑一组停稳截图与盒对拍，要求停稳像素 `delta>4=0`、`maxDelta≤2`、盒差 ≤0.5px、轨迹终态一致、`pageErrors=0`。
- **低开销**：包装函数内只做整数自增与 WeakMap 整数 ID 查表（预建句柄→整数 ID 映射），**不在每次 GL 调用里 `new` 对象、拼字符串、取 `performance.now()` 或 `Error.stack`**。开/关包装器的 `frameMs`/`drawMs` 配对开销在 M0b 实测标定，目标开销增量中位 <3% 或 <0.2ms/帧【估算/推断·M0b 验证】。
- **M1 GL 硬门适用条件**：按统一口径「包装 context 统计 `drawArrays*`/`useProgram`/`bindFramebuffer`，剔除 Three」，报告主门用 `glDrawCallsUi`（含 IR 实例化 draw 按 1 次 GL draw 计，同时披露 `instancesDrawnTotal` 防用超大实例掩盖 GPU 负载），`useProgram`/`bindFramebuffer` 对应 `programSwitches`/`fboSwitches`/`fboBindCalls`/`uniformCalls` 作为同报辅助指标。

---

## 6. audit 自有基准 harness 设计

### 6.1 总原则：不复用未核的 `perf-cases` 硬门

- **不在运行时依赖或 import `typora-wt-audit/perf-cases/run.mjs`** 作为 audit 的裁决器。原因：① `perf-cases` 的指标语义绑死 typora 旧管线（`runBuilds`/`diagBuildRunMs`/`layoutKind`），不度量 IR 槽位、实例合批与回退档位；② 它在 `c8b2f04` 仍存在 §6.2 列出的未修缺陷，尤其 `renderChecks` 无像素比对、`native` 只跑 1 次或 0 次、`windowValid` 缺退出码与探针门；③ 直接依赖被测仓的 `perf-cases` 会导致审计方与基线工具链耦合。
- audit 在自身仓库内实现独立 `harness/`（纯 ESM Node 脚本，属于后续实现任务，不在本文档任务中创建代码），只从 `AUDIT_TYPORA_ROOT`（默认 `../typora-wt-audit`）的当前锁定源码构建**对照旧管线夹具**，并对照 `AUDIT_GAMES_ROOT`（默认 `../games`）下的原版游戏 `site/`。锁定基线 commit 与 sha256 写进 `audit/typora-baseline.json` 和每次报告 `env`，启动时 `git -C $AUDIT_TYPORA_ROOT rev-parse HEAD` 校验必须等于锁定 commit（若用户显式允许在非锁定工作树做开发冒烟，输出打 `nonBaselineDev:true` 水印且不得作为正式门证据）。

### 6.2 `perf-cases` 在 `c8b2f04` 上（#282/#283/#284 之后）已修 vs 未修逐项核对

以下核对基于 `c8b2f04` 实际代码（包含已合入的 #281 `__typoraMetrics`、#282 perf-cases v2、#283 metrics-adapter 对齐、#284 gate/锁加固）。【代码实证】全部行号已打开核对；未改已修项的好机制，也不放过未修项。

#### A. 已修复、应如实承认的部分

| 历史旧缺陷 | `c8b2f04` 现状与证据 | 结论 |
|---|---|---|
| `build-game.mjs --out` 不在固定目录层级时 `compatBase`/`wasmUrl` 解析 404，Typora 臂全挂 | `perf-cases/run.mjs:146` 显式传 `--compat-prefix ../compat/src --wasm ../layout-kernel/dist/layout_kernel.wasm`（`--out` 在 `<out>/build/<game>_<WxH>`） | **已修**（仍要求 `AUDIT_TYPORA_ROOT` 正确；audit 自建构建也显式传 prefix） |
| 假开关消融只写 `<style>` 字节就判 engaged，Typora shim `document.head` 动态 `<style>` 不进构建期级联 | `perf-cases/run.mjs:266-267,312` `variant.verify` 返回 `engaged===false` 记 `variant-not-engaged` 使 `valid=false`；`perf-cases/lib/ablation.mjs` 增加 `inlineTransformVariant` 与带 `rectSelector` 的 `cssAblation`（`getBoundingClientRect` 前后 `maxShiftPx` 回读，见根仓 `.team/work/probe/perf-suite-v2-report.md:19-24`）；`fake-noop` 标 `expectInvalid:true` 并被 gate 正确拒绝 | **已修**（ engagement 必须含行为/几何回读的原则被实现） |
| `fake-render-break` 负例位移不生效导致 `suspect=false` | `cr-deck-scroll.mjs` 改用 `inlineTransformVariant('#card-collection > *', 'translateY(10px)', { minShiftPx: 8 })`（根仓 `.team/work/probe/perf-suite-v2-report.md:33,77` 实测 `maxShiftPx:10`、`renderRegressionSuspect` 6 组全 true） | **已修负例夹具本身**（但见未修项：`renderChecks` 只靠盒且只看第 1 个样本） |
| `cr-help-scroll` 点错按钮进隐藏 `#screen-deck`、`sh>=ch` 的 `0>=0` 放水通过 | `cr-help-scroll.mjs:45-47`（报告 `:41-47`）改为点 `[data-action="help"]`、轮询 `#screen-help` 可见且 `.help-card>0`，断言 `scrollHeight > clientHeight+40`、`traceTravelPx>=400` 等，实测 `traceTravelPx=643` | **已修** |
| `cpuprofile-summary.mjs` 读不存在的 `node.parent` 导致 `topEdges` 恒空、`fn.name` 全 `(anonymous)` | 现 `perf-cases/lib/cpuprofile-summary.mjs` 改为从 `node.children` 反推父节点、`callFrame.functionName`（验证报告根仓 `.team/work/probe/perf-suite-v2-report.md:49-51`：`topEdges=15`、`topInclusive=15`） | **已修**（audit 的 `--profile` 聚合只借鉴此已修逻辑） |
| `metrics-adapter` 与官方 `__typoraMetrics` 生命周期/字段名不匹配 | #283 已对齐：`perf-cases/lib/metrics-adapter.mjs:143-169` 检查 `snapshot`/`isActive()`，`stop({ includeFrames: true })` 停止并取 `snap.frames`，`mapOfficialSlot`（`:103-124`）把 `diagDrawCalls`/`diagBuildRunMs`/`diagBackdropMs` 映射为标准字段，输出 `crossCheck` 与 `probeFrameMsMean` 差值；`present-but-inactive` 时不冒充官方源（`:170-178`）。`boot.js:1099-1236` 官方 ring 默认 `active=false` 零缓冲分配 | **已修接口对齐**（但官方槽位本身没有 IR 指标和 `kernelMs`/`wasmMs`，见未修项 7） |
| `--gate` 未知指标/未知 op/0 匹配样本静默放绿；负例意外通过不判红；渲染负例不检查 | #284 新增 `perf-cases/lib/gate.mjs`：`resolveMetricValue`（`:12`）、`evaluateBudget`（`:55`）只评 `confirmed:true`，点路径解析、`engine.*` 默认跳过 native，0 匹配报 `noSamplesEvaluated`、`null`/非有限报 `unresolvedMetric`（除非 `allowNull:true`）、未知 `op`/`limit` 报错；`evaluateRenderGate`（`:143`）检查 `expectRenderRegression` 与意外 `suspect`；业务样本 `!valid || functionalOk===false` 记 `unexpectedInvalid`、负例意外 `valid` 记 `negativeControlUnexpectedlyValid`（`gate.mjs:216-231` 一带）；`run.mjs:733` 在写文件后才设置 `process.exitCode` | **已修 gate 纯函数失败关闭与退出码写盘顺序** |
| `--exclusive` 不排空直接建锁、异常时残留浏览器/锁、提前 `process.exit` 丢报告 | `run.mjs:75-105` 轮询最多 20min 等 `activeSlotCount()===0 && chromeCount()===0 && !lockExists`，`openSync(CHROME_LOCK,'wx')` 原子建锁前二次复核；`:66-73` 持锁核对 `pid`；`:585-620` `finally` 先 `closeAllConnections`+关 server、`browser.close()` 15s race 超时后 `kill`、轮询 `postChromeCount===0`（最长 15s）、记录 `openContextsAfterClose`，核对 pid 后 `fs.renameSync` 改名为 `chrome.lock.released-<ts>`（不用 unlink），不碰外来锁；`:733` 写完 summary/report 后设 `exitCode` | **已修锁生命周期与清理顺序主体**（`windowValid` 公式本身仍不全，见未修项 5） |
| touch 轨迹惯性 fling 残余 scrollTop 造成各臂 end rect 假 `renderRegressionSuspect` | `cr-deck-scroll.mjs` touch 轨迹两次 CDP 往返后把 `scrollTop` 归零再读 end（根仓 `.team/work/probe/perf-suite-v2-report.md:34-35,76` 确认残余假阳性消除） | **已修**（但只归零一次未像 #279 那样先等连续 3 个 rAF 停稳并防 fling 重启，多场景复用须用 §4/§2 的更严停稳法） |

#### B. 在 `c8b2f04` 仍未修复的缺陷（audit 绝不照搬的部分）

| # | 未修缺陷 | `c8b2f04` 代码实证 | 对硬门的危害 |
|---|---|---|---|
| U1 | **`renderChecks` 完全没有像素对比，PNG 截图只写不读；盒检查只看首样本、按索引 zip、漏比 `w`、空集合放行** | `perf-cases/run.mjs:1-11` 无 `pngjs`/`pixelmatch` 导入；`captureRender` 在 `:237-244` 写 PNG（`--functional-only` 时 `needsShot=false` 根本不截图），`computeRenderChecks`（`:415-448`）只比较 `rects` 数组：无任何 `diffPixels`/`maxDelta`/`excessDiffPixels` 计算（对比根仓 `HANDOVER-2026-12-24/04:55-60` 承诺的 `excessDiffPixels` 与 `diffPixels` 未落地）；`:424` `pick` 每组只取 `[0]` 第一个 valid 样本；`maxBoxDelta`（`:400-406`）与 `rectDiffCount`（`:407-413`）用 `Math.min(a.length,b.length)` 按下标配对（多余元素静默忽略，长度不等不报）；`rectDiffCount` 在 `:411` **漏比 `a.w - b.w`**（只比 x/y/h）；`maxBoxDelta` 空数组返回 `null`（`:401`），`:443` 在 `vb===null` 时也不置 suspect | 「渲染牙齿」名不副实：改坏文字颜色、纹理、阴影、透明、字体字形或超出前 60 个选择器（`:232` `.slice(0, 60)`）的元素，只要前 60 个盒前几个的 x/y/h 没变就能过 gate；`--gate` 在非截图模式下宣称检查渲染，会误导验收 |
| U2 | **真实游戏场景大多没跑 `native` 臂；设了 `nativeArm` 的也只跑 1 次** | `run.mjs:556-557`：`if (scenario.nativeArm && isFirstItem)`（`isFirstItem = item === order[0]`，`:556`）只在第一项加一次 `{ arm: 'native' }`；`nativeArm: true` 仅存在于 `composed-scroll-layers.mjs:9`（纯 HTML 合成页，`isT=false` 无 Typora）和 `cr-deck-scroll.mjs:78`；`boxhead-overlay.mjs`、`cr-help-scroll.mjs`、`rd-battle-hud.mjs` 均**未设** `nativeArm`（grep 全 `scenarios/` 核实） | 除 `cr-deck-scroll-*` 外没有 `native` 参考臂；`cr-deck-scroll-*` 的 native 无论 `--pairs`/`--trials` 多少永远只有 **1 个样本**（印证 `gate-lock-report.md:107` 全量只出 `renderChecks` 27 组而非每对一组）；无法做 native 等样本对照 |
| U3 | **非严格 ABBA 配对；`pairComparisons` 跨变体两两 zip 配对；`intervalRatioMedian` 恒 null** | `run.mjs:549-552` 按 round 奇偶把**整个 `variantList`**（如 6 个变体）正序/倒序排列；`:553-559` 每个 variant 只跑自己对应的 `typVariant`（baseline 才跑 `typBase`），不会为同一变体同时采 OFF 和 ON；`pairComparisons`（`:449-481`）把所有 variant 名两两组合 `i<j`，按插入数组下标 `k` 比 `fa[k] > fb[k]`（`:464-468`）而非同轮配对；`:475` `intervalRatioMedian: null` 硬编码 | 多候选/消融矩阵里样本时间顺序混杂，胜率与配对比不可信；`intervalRatioMedian` 字段占位恒 null 也容易被误读为「无差异」 |
| U4 | **`minTravelPx` 与业务断言有多处可绕过；无 `workloadMismatch`** | `travelOf`（`:217-224`）只读 `trace.start/mid/end` 的 `scrollTop` 三点差并 `Math.round`，返回 `{travelPx:null}` 当无 `scrollTop`；`run.mjs:314` 仅在 `travel.travelPx !== null` 时检查 `< minTravelPx`（缺 trace 或 `null` 直接跳过）。`boxhead-overlay.mjs:33` 返回 `{opened, end}`（无 `scrollTop`），且 `assertState`（`:39-42`）计算了 `st.hasModal` 却**不放进 `ok`**（`ok` 只看 `helpers.opened && bodyLen>0`，`opened` 仅是按钮文本非空字符串）；`rd-battle-hud.mjs:36-55,63` 统计了 `clicks`（12 次循环实际点击成功数）却**不在 `assertState` 里断言**（`ok` 只看 `enteredBattle && hasSummonText`）。全 `perf-cases/` grep `workloadMismatch` 为 **0**（根仓 `HANDOVER-2026-12-24/04:39` 承诺的配对负载不一致判无效未实现） | 弹窗根本没打开、12 次召唤 0 次点中，样本仍能 `valid=true, functionalOk=true`；两臂滚动行程差一倍也不报错。其自身 #282 报告（根仓 `.team/work/probe/perf-suite-v2-report.md:80-85`）里 `boxhead-overlay` 和 `rd-battle-hud` 的 `travel` 列就是 `-`（null） |
| U5 | **`windowValid` 缺 `scriptExitCode` / 探针漂移 / `foreignChrome`，且在 gate/写盘结果出来前计算** | `perf-cases/lib/gate.mjs:187-197` `computeWindowValid` 只看 `exclusiveRequested`、`!fatalError`、`preSlotsBeforeLock===0`、`preChromeCount===0`、`lockHeldThroughout`、`lockReleased`、`postChromeCount===0`、`openContextsAfterClose===0`。`run.mjs:635-658` 先算 `windowValid` 存进 `timing`（`:645-648`），之后才算 `gate`（`:658`）并写文件（`:676-727` 可产生 `writeError`），最后在 `:733` 设置 `process.exitCode` | 当 `gate.failed > 0` 或写盘失败使进程最终 `exitCode=1` 时，`summary.timing.windowValid` 仍已被写为 `true`（与「`windowValid` 含 `scriptExitCode=0`」冲突）；没有 `pre/post` 探针漂移门和 `foreignChrome` 检查，也无法验证 `scriptExitCode`；锁校验只看 `pid` 无随机 token |
| U6 | **`--baseline` 对比是未配对中位数比且只比 4 个指标，不校验两臂环境可比性** | `run.mjs:703-720`：`--baseline` 读入任意 JSON 后按 `scenarioId|variant|viewport` 匹配，`:711` 硬编码只比 `fpsMedian`/`intervalP95Median`/`engineAvg.runBuilds`/`engineAvg.collectMs` 四个聚合中位数的 `deltaPct`（不读每对原始配对、不检查基线与本次 `env.gitSha`/`wasmSha256`/`chromeVersion`/`gpu` 是否匹配） | AI 拿到 `compare.json` 里 `deltaPct` 就直接当「优化快了多少 %」汇报，忽略它是跨时间两次非独占运行中位数的比，而非同窗配对收益 |
| U7 | **引擎指标无 IR 维度，`source` 字段内部矛盾；无统一 settle 门导致冷暖混算；buffer 仅 2000 槽** | `metrics-adapter.mjs:66-80` `summarizeFrames` 固定返回 `source: list.length ? 'lastFrame-rAF-probe' : 'none'`，`run.mjs:300-302` 只另设 `engine.metricSource = engineRaw.source` 而不改 `engine.source`，导致同一 `engine` 对象里 `source='lastFrame-rAF-probe'` 与 `metricSource='__typoraMetrics'` 并存（根仓 `.team/work/probe/perf-suite-v2-report.md` 或代码逻辑核对）；`startMetricsProbe`（`metrics-adapter.mjs:206`）写死 `capacity: 2000`；`runOne`（`:264-265`）在 `scenario.setup` 结束后立即 `startMetricsProbe`，没有统一的帧稳定/idle 过滤（冷启动首帧与稳态滚动帧混进同一 `engine.avg` 和 `p95`） | 数据源标签自相矛盾时下游工具读错来源；容量 2000 帧在 50Hz 下只覆盖 40s（皇战 60s 全流程会环形覆盖前 20s 数据，丢失冷首切/冷卡组段！）；冷切屏帧混入稳态滚动均值拉高峰值和均值 |

> U7 中「`capacity: 2000` 在 50Hz 下覆盖 40s、60s 轨迹丢前 20s」是【代码实证】直接推导：`capacity` 固定 2000（`metrics-adapter.mjs:206`），环形缓冲覆写最旧槽（`boot.js:1134` `state.writePos = state.writePos + 1 === state.capacity ? 0 : state.writePos + 1`），60s × 50fps ≈ 3000 帧 > 2000 槽，前约 1000 帧（含冷启动与冷切屏段）会被覆盖丢失！这是一个非常具体的硬伤，audit 必须按场景分段 `start/stop` 或按轨迹时长配置容量（如 60s 全段容量 ≥6000 并分段打 tag）。

### 6.3 audit harness 对 `perf-cases` 的取舍白名单

| 可复用（思想/已验证逻辑，重写到 audit 自有目录） | 不复用（必须由 audit 重写或替换） |
|---|---|
| 场景模块结构（`id/game/viewports/setup/runTrace/assertState`）与**页面进入轨迹**（如 `cr-deck-scroll` 等 `#screen-title` 可见后再点 `[data-action="deck"]` 并等 22 卡、`cr-help-scroll` 点 `[data-action="help"]` 的真实入口流程） | `run.mjs` 的 `order`/`pairComparisons`/`aggregateResults`/`compare.json` 配对与统计（全部用 audit 的 ABBA 逐对配对器重写） |
| `minTravelPx` **概念**与负载下限思想（但必须改为：轨迹驱动器返回**逐位置序列或逐步累计行程 `travelPx`（不四舍五入成整数）**，`travelPx` 为 null/缺失即 `invalid`，配对要求 `travelRatio ∈ [0.9, 1.11]` 或场景指定的更严范围，且校验终点 `scrollTop`/状态满足期望） | `travelOf` 的三点折叠与 `travelPx===null` 跳过逻辑（`run.mjs:217-224,314`） |
| `assertState` **形式**（返回 `{ ok, detail }` 并附结构化状态 JSON，所有关键字段进 `detail`） | `boxhead-overlay` 漏断言 `hasModal`、`rd-battle-hud` 漏断言 `clicks` 的宽松写法（audit 场景硬断言表见 §7） |
| `renderChecks` 的**差分之差思想**（保留 `baselineKnownDiff` 记录引擎对原版的既有差异，把变体新增差异单独标红） | `computeRenderChecks` 的 rect-only 实现；audit 自己实现真像素解码（PNG 逐像素差）+ 完整选择器集合（去重键配对、数量不等报错）+ 每对样本逐对检查 |
| `--profile` 时 CDP `Profiler.enable/setSamplingInterval/start/stop` 流程与**已修好的** CPU profile 聚合逻辑（从 `node.children` 反推父、`callFrame.functionName`、计算 self/topEdges/topInclusive，参考 `perf-cases/lib/cpuprofile-summary.mjs` 现行实现重写为 audit 模块） | `metrics-adapter.mjs` 全部 typora 字段映射（改为 §6.4 IR 指标适配器） |
| 已加固的部分锁思想（`wx` 原子建锁、pid 检查、`finally` 先关 server 和 browser、后测 `postChromeCount` 再 `renameSync` 释放、写文件后设 `exitCode`） | 在此基础上**补齐** §4 的 token 随机标识、连续排空、`scriptExitCode` 外层记录、`probesPass`、post 门、`foreignChrome`（OS 后代闭包含 crashpad）、以及 `windowValid` 在所有结果和退出码确定后由外层 wrapper 计算 |

### 6.4 audit 自有 `metrics-adapter`（IR 指标）与非侵入计数挂载

**输出 Schema（`irMetricsSchemaVersion: 1`，每帧槽位预分配固定键对象，开录制才分配 ring，关录制热路径仅一次布尔判断）**：

| 字段族 | 字段 | 定义 / 单位 | 对应验收用途 |
|---|---|---|---|
| 实例与合批 | `irInstanceDrawCalls`、`irInstancesTotal`、`irBatchesFlushed` | 每帧 IR 提交的实例 draw 数、实例总数、批次 flush 次数（与 §5 GL 包装器实测 `glDrawCallsUi` 交叉核对：`abs(irInstanceDrawCalls - glDrawCallsUi - otherIrDraws)` 应闭合或写明差异项） | 验证保留态实例合批是否真正生效、是否存在每帧实例重提 |
| 槽位补丁 | `slotPatchesTotal` 及分项 `slotPatchText`、`slotPatchNum`、`slotPatchColor`、`slotPatchTransform`、`slotPatchTexture` | 每帧实际执行 L1 槽位更新的次数（按槽类型计数） | M1 定宽 HUD L1 更新与 O(变更槽数) 探测验证 |
| 级联与树访问 | `cascadeVisitedNodes`（级联节点访问数）、`cascadeCandidateRules`、`layoutKernelSteps`（`kernel_step` 调用次数） | L1 槽更新路径必须满足 `kernel_step=0` 且 `cascadeVisitedNodes=0`；若 L2 局部更新允许走级联，按档位分开统计 | M1 L1 硬门 `kernel_step=0`、L2/L3 回退归因 |
| 文本度量 | `canvasMeasureTextCalls`（包装 canvas 2d `measureText` 计数）、`textMeasureCacheHits`、`glyphRasterCount` | L1 定宽数值槽更新 `canvasMeasureTextCalls` 必须 = 0 | M1 L1 硬门 `measureText=0`、字体度量回归 |
| Collect/物化分配 | `collectItemAllocs`（`collect` item 新建数：IR 路径新分配的 render item/临时收集对象数）、`retainedNodeCount`、`retiredNodeCount` | 对照旧管线 `collect` 每帧新建 item 的现象（根仓 `.team/work/perf/draw-buildrun-collect-profile-d360c19.md` 指出全量 collect 每次新建 item 对象使引用全换）；IR 稳态 L1 更新 `collectItemAllocs` 目标趋近 0 | 验证保留态实例池是否消除逐帧收集分配 |
| 回退与档位分布 | `tierCounts`（对象：`{ slotPatch: n, componentLocal: n, domFallback: n, pinnedL3: n }`——键名与 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md) / [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md) 的档位编号一一映射，同时输出 `tierCountsByNumber` 数值键便于工具聚合）、`fallbackEvents`（窗内累计）、`l3FallbackEvents`（窗内累计）、`l3PinnedComponentCount` | `tierCounts` 统计每帧处于各更新/渲染档位的组件实例数（按变更/活跃组件计，非整树总数，口径写进每行 schema） | 监控回退熔断（同组件 1 秒内 L3 >5 次钉住）与轻量路线收缩判据 |

**非侵入计数挂载方案（不改 `typora-wt-audit` 源码）**：
1. **`kernel_step` 计数**：在 `ctx.addInitScript` 包装 `WebAssembly.instantiate` / `WebAssembly.instantiateStreaming`（wx 下同时包装 `WXWebAssembly.instantiate`），在 Promise resolve 的 `{ instance, module }` 上返回一个薄包装 `instance`：用 `Proxy(instance, { get(t, prop) { if (prop !== 'exports') return Reflect.get(t, prop); return new Proxy(t.exports, { get(e, name) { if (name !== 'kernel_step') return e[name]; return wrappedKernelStep; } }); } })`，其中 `wrappedKernelStep` 做 `window.__irProbe.kernelStepCalls++` 后 `Reflect.apply` 原函数并返回原结果。这样 `boot.js` 调用 `api.kernel_step(...)` 时必被计数，原 wasm 实例不动。M0b 须用一个已知有 N 次 layout 的用例核对计数差精确等于预期 N（防重复包装或漏包装）。
2. **canvas `measureText` 计数**：包装 `CanvasRenderingContext2D.prototype.measureText`（或 compat 对 2D context 的包装出口）做计数自增；wx 层则在 wx 2d context 适配层包同一计数器。检查 L1 数值槽更新时计数增量为 0。
3. **collect item 新建数 / 槽位补丁数**：旧管线对照臂通过包装 `scene.paint` 返回 `items` 引用与 WeakSet 统计新 item 对象数（诊断臂用，非正式计时臂；正式计时臂以 CDP profile/结构快照抽测），IR 臂由 IR 渲染器暴露只读计数器快照（定义在 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)），每帧只累加到固定数组槽位。
4. **热路径禁忌**：以上计数器未开启 `recording` 时只允许一次布尔判断返回；开启录制时不分配对象、不拼 key、不调 `performance.now()`（每帧边界只由帧循环记录一次帧耗时）。同时按 §4 跑「探针 ON vs 探针 OFF」配对开销标定，证明探针本身不改变被测硬门结论。

---

## 7. 基准轨迹集设计

### 7.1 轨迹设计通则

- **轨迹可重复与输入等价**：能用确定性 JS 轨迹（精确定位表、已知累计行程）的负载，用确定性轨迹作主对照；涉及真实输入栈（CDP `touchStart`/`touchMove`/`touchEnd` 触摸流、真实鼠标 hover/点击）单独作为一条轨迹报告，**不与 JS 轨迹混成同一个均值**。随机种子固定 `seed=1592594996`（与历史基线一致，须在页加载前注入并核对回读）。
- **分段（segment）独立出指标**：60s 全流程轨迹必须按事件子段打标签，报告每段的 `frameMs`（mean/p50/p95/max）、`wallToSettled`（切屏子段）、`drawMs`/`collectMs`/`gpuMs`、帧间隔 p95、`>25ms` 与 `>40ms` 次数、GL 计数与 IR 指标。**严禁用 60s 总均值掩盖 5 次冷/稳切屏尖峰**。
- **采样容量与分段录制**：每个 segment 开始前重置或切换 recorder 槽位标签（或按整段时长预分配 ≥1.5× 预期帧数的 ring，60s 按 ≥6000 槽预留），避免 `perf-cases` `capacity:2000` 覆盖前段的错误（§6.2 U7）。
- **环境矩阵**：Web 主计时为 390×844、DPR=1、headless 官方 Chrome（硬件 GPU 优先，记录 `WEBGL_debug_renderer_info`）；像素与盒对拍为 390×844 下 **DPR=1 与 DPR=2** 双测；补充桌面宽屏 800×997 与 1280×800（对照历史 `page-diff` 至少两尺寸传统）做视觉结构回归；wx 相关显存与平台约束按 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) 另行分层验证。

### 7.2 轨迹清单与断言

| 轨迹 ID | 游戏与入口 | 时长 / 时间轴与动作 | 负载与状态硬断言（不满足即样本 `invalid`） | 主裁决指标 |
|---|---|---|---|---|
| `cr-60s-full-flow` | `clash-royale` 390×844 DPR1，seed `1592594996` | **0–5s** 冷启动到标题稳定（记录启动分段与首次内容出现）；**5–6s** 点击进卡组（**冷卡组切屏**）；**6–13s** 卡组滚动段 A：CDP touch 60Hz 正弦流（3s 驱动 + 停稳），**13–20s** 滚动段 B：JS 精确 64 点半正弦往返（参照 #279 的 `scrollTop=30+1070*sin(πs/63)`，起止精确 30，累计行程按位置表算精确值）；**20–24s** 切回标题再进对战（**冷对战切屏**）；**24–52s** 对战段：定时采样圣水/timer HUD，按固定坐标/卡槽执行数次出牌与拖拽（牌数/费用满足时）、一次暂停/恢复或设置开关；**52–60s** 退出对战回到卡组（**稳卡组回切**）与结算/界面停留 | 每段 `pageErrors=0`；冷卡组进 `#screen-deck` 可见且卡片数 ≥20（基线 22 卡，与 DOM 终态一致）；touch 行程 ≥200px 且对内行程比 ∈[0.75,1.35]（或更严 [0.9,1.11]，事先冻结）；JS 轨迹累计行程精确等于位置表计算值（容差事先写明，如 ≤0.2px 且在 native 端用相同整数舍入生成期望表）；对战段断言确实进入战斗屏（非停在标题）且指定 HUD 元素存在、选定的确定性状态序列（如 timer 递减、圣水在允许窗口内变化）两臂一致 | 冷卡组/冷对战/稳卡组 `frameMs` 峰值、`syncMs`、`row.t`、`wallToSettled`；滚动段 `drawMs` 均值、`collectMs` 均值、`gpuMs`、帧间隔 p95、GL 计数、IR `slotPatches`/`collectItemAllocs`/`tierCounts`；停稳像素 `vsChrome` 与 `irVsOld` |
| `cr-deck-scroll-clean`（滚动专项，对照 #279） | `clash-royale` 390×844 DPR1 | 标题→卡组预热完成后分两条独立轨迹：① touch 3s CDP 60Hz 流；② js 64 点正弦往返（步间固定延时并记 `setterMsSum`） | 纯滚动段 `layoutMs`/`layout` 增量记录（旧管线核对 `SCROLL-PAINT-1` 下纯滚动 layout=0，IR 核对 `kernel_step` 增量与 `cascadeVisitedNodes`）；终态 `items`/`texts`/`scrollTop` 两臂相等（停稳方法按 §2.1：先等 3 个 rAF 连续稳定再连续 4 帧重申目标 scrollTop）；`foreignChromeMax=0` | 旧管线 vs IR 的 `drawMs`（实时 backdrop / 预烘 backdrop 分场景对照 M1 ≤2.2ms / ≤1.0ms）、`frameMs`、长步、`glDrawCallsUi`、停稳像素 `irVsOld` `delta>4=0/maxDelta≤2` 与 `vsChrome` paint/blob/inkMass |
| `boxhead-menu-and-hud` | `boxhead` 390×844 DPR1 | 标题稳定后：① 打开帮助/设置/菜单浮层（点击真实存在的按钮，轮询等待）→ 6 点 `mouse.move` 悬停轨迹（约 5–6s）→ 关闭；② 进入单人/合作开局路径（按游戏实际菜单文本点选，进 3D 场景后记录 HUD）→ 模拟射击/受击或 HUD 更新窗口（固定时长 15s）→ 暂停菜单开关 → 返回菜单（测稳回切与残留状态） | **`hasModal` 必须为 true**（明确断言 `.modal/[class*=modal]/.sheet` 或经 M0b 确认的真实 boxhead 菜单面板选择器可见且尺寸 >0，**不允许只看 `bodyLen>0`**）；进入对局断言 3D HUD 关键节点可见且 `canvas` 尺寸正确；悬停/返回路径 `pageErrors=0`；返回菜单后无残留战斗 HUD（`onlyAdapted` 检查） | 浮层开合峰值 `frameMs` 与 `wallToSettled`、悬停期 `drawMs` 均值/p95 与 GL draw 计数、3D 背景共存时 `otherDrawCalls` 与 UI `glDrawCallsUi` 分离核对（防把 Three draw 算进或漏算 UI 合成）、DPR1/2 盒 ≤0.5px |
| `brick-hud-and-screens` | `brick-breaker` 390×844 DPR1 | 菜单 → 玩法说明/记录页（若可滚动则长页往返）→ 返回；开局进入打砖块 → 技能 chip / 生命（`lives`）/计分板 HUD 更新段 20s（`innerHTML` 重建型 HUD，见 `games/brick-breaker/src/main.ts:326-340,464`）→ 静音/技能按钮 `aria-pressed` 切换段（`src/main.ts:391,398,426`）→ 暂停/继续与返回菜单 | 滚动段实测 `scrollHeight > clientHeight + 40` 且累计行程 ≥ `minTravelPx`（无可滚动容器则显式跳过该子段并标 `notApplicable`，**严禁把 `minTravelPx` 写成 0 放水**）；对局段断言砖块/球/生命 HUD 存在且生命或分数状态文本与业务预期一致；`aria-pressed` 属性值按点击翻转且重设同值不引发 layout（IR 侧用 `cascadeVisitedNodes=0` 验证） | HUD 更新帧 `slotPatches`/`collectItemAllocs`/`kernel_step` 次数、峰值 `frameMs`、GL draw 计数、`vsChrome` 行为与像素门 |

M1 显式 `mountIR` 另配两条**受控原型微轨迹**（不依赖游戏完整启动，直接在靶子页挂载 IR 与旧管线对照）：
- `m1-hud-l1-slot-burst`：挂载含定宽数值 HUD 槽的 IR 组件，以固定速率（如每 rAF 或每 16ms）更新数值槽位文本 N=600 次；**每帧断言** L1 槽更新路径 `kernel_step` 增量=0、canvas `measureText` 增量=0，单槽 JS 耗时中位与 max 均按 ≤0.05ms 判定（在关闭其它 trace 的干净计时方式下测单槽 JS：通过批量区间总耗时 / 槽更新次数与逐槽高精度采样双口径核对，防单次 `performance.now()` 量化 0.1ms 误差把 ≤0.05ms 测假——**重要方法说明**：`performance.now()` 在非 COOP/COEP 环境下精度常为 0.1ms 或更低，单槽 0.05ms 门槛单次掐表会被量化噪声淹没，必须采用「同一同步任务内连续更新同一槽 K 次（如 K=100）测总墙钟 ÷ K」的批处理摊薄计时，或 COOP/COEP 隔离下测量，并两种口径在 M0b 校准），同时测盒 ≤0.5px、DPR1/2 与 `irVsOld` 停稳像素门。
- `m1-cold-mount-prototype`：在靶子页用显式 `mountIR(templateId, slotsData)` 冷挂载冻结的目标组件集（组件构成与节点/实例规模在 M0b 写入 `audit/typora-baseline.json` 或 M1 基线清单冻结），裁决冷挂载峰值 `frameMs ≤ 20ms`、真实 GL 计数门（对战无实时 backdrop ≤40 / 保留 2 个实时 backdrop ≤120 / 卡组滚动预烘 ≤45 / 实时 ≤100）、卡组滚动 CPU `drawMs` 均值（实时 ≤2.2ms / 预烘 ≤1.0ms，同报 `gpuMs` 与帧间隔 p95）与像素/盒门。

---

## 8. 里程碑 M0a → M0b → M1 → M2 → M3 总表与止损规则

时间估计全部为 **【估算/推断】**（按专注工程小队等效人日粗估，不含排队等待共享机 `chrome.lock` 或用户真机亲验的日历等待，不构成承诺日期）。

下表「当前状态（截至 2026-12-24）」列记录的是已落盘事实与并行在途任务的边界；Go 硬门与 No-Go 止损规则本身**保持原阈值不放宽**。当前并行在途任务总览与逐任务状态另见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)。

| 阶段 | 目标与范围 | 核心交付物 | 时间估计【估算/推断】 | Go 硬门（全过才进下一阶段） | No-Go / 止损回退规则 | 当前状态（截至 2026-12-24） |
|---|---|---|---|---|---|---|
| **M0a 组件模板覆盖率实证** | 回答「源码模板 IR 能否覆盖动态构建节点」：扫描 4 款游戏 `clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep` 靶子页的 Top-50 **源码模板 ID（非 tag 骨架）** 对动态构建节点的覆盖估算 | `audit/tools/m0/**` 分析器（M15，已合入；M32 报告/口径复核已合入）、`audit/reports/m0a/` 报告与 JSON：4 款各自 Top-50 源码模板 ID 列表（以源码模板标识/函数/类名为键，禁止用裸 `div`/`span` tag 骨架充当模板 ID）、命中动态构建节点数、未覆盖节点归因（动态手写 createElement、第三方/three DOM、纯文本等）、灰区组件风险清单 | 1–2 天 | **覆盖率估算 ≥60%**（4 款整体与分款报告同时给出；Go 判据按统一口径：≥60% 则组件 IR 继续）。配套前置条件：`AUDIT_TYPORA_ROOT` 锁定 `c8b2f04` 与 `audit/typora-baseline.json` 就绪 | **<50%**：**收缩为「`innerHTML` reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线**（不再以全组件 IR 预编译为主路线，M1 改为验证池化 reconcile 组件）。**50–60% 灰区**：不擅自继续也不擅自砍掉，输出专门权衡报告（分游戏收益池、轻量路线替代估算、混合方案）交 Chief/用户裁决，裁决前不启动大规模 IR 规格扩展 | **已完成并合并（M15 + M32）**。`tools/m0/` 与 `reports/m0a/`（`M0A-REPORT.md`、`m0a-results.json`）已落盘：4 游戏 47 处 `innerHTML` 赋值点 = 21 空串清空 + 25 可静态还原 + 1 非字面量，提取 45 个源码模板片段（含 14 个循环子模板；片段组数 clash 11 / boxhead 24 / brick 8 / sheep 2）。最保守 `templateSourceId` + `lowerBound`（循环下界=1）权重口径下整体 Top-10 **58.82%**、Top-20 **76.47%**、Top-50 **100%**（Top-20 分款保守下界：clash 100%、boxhead 94.03%、brick 100%、sheep 100%），4 款静态结论均支持继续组件 IR（注意：该口径是静态源码权重【估算】，不是运行时实测节点数；`templateSourceId` 主估算权重 Top-10/20 为 70.04%/86.92%） |
| **M0b-① 运行时 DOM 采样探针**（M0b 拆分子项一：功能与写入形态采样，**非计时基线**） | 在真实原版游戏运行时采集 DOM 写入 API 计数、运行时模板形态归因与 L1/L2/L3 估算分类，验证 M0a 静态预判并量化「同值短路」收益池 | `audit/tools/m0b/` 探针与运行器（M19）、`audit/reports/m0b/`（`M0B-RUNTIME-REPORT.md`、`runtime-clash-royale.json`、`runtime-boxhead.json`） | 已交付 | 功能采样步骤 PASS、探针数据自洽守恒（此项是 M19 探针自身验收，**不替代下方 M0b-② 计时基线 Go 门**） | 采样失败或探针覆盖不全则不计入形态证据；任何情况下不得把本项功能采样读数当作 `windowValid=true` 性能基线 | **已完成并合并（M19）**。详见下方 §8.1 实测数字：clash-royale **18/18 步骤 PASS**（pageErrors=0、consoleErrors=0）、boxhead **15/15 步骤 PASS**（pageerror=0，console error 2 条均为本地静态服务 `favicon.ico` 404）；clash 可解析 `innerHTML` 写入的 `componentMatched` 占写入 **89.84%（327/364）**、占元素节点权重 **98.74%（1877/1901）**，boxhead 可解析写入 **54/54（100%）** 命中组件模板；两者只证明「功能路径与模板形态覆盖」，**未测 `frameMs`/`wallToSettled`/FPS，不含 `windowValid`** |
| **M0b-② 计时基线重测与自有 harness 奠基**（M0b 拆分子项二：正式计时与干净窗基线） | 在 `c8b2f04` 上按干净窗协议重测 #254 之后四块切屏与滚动基线；建成 audit 自有 harness（不依赖 `perf-cases` 硬门）、GL 包装计数器、IR metrics-adapter、干净窗 wrapper 与像素/盒/DOM 对拍器 | ① `c8b2f04` 新鲜 compat/runtime sha256 核验脚本与基线报告（四块 `frameMs` 峰值、`Lp/K/C/D` 互斥五元组、`syncMs`、`row.t`、`wallToSettled` 实测新基线，替换/并列 `eb90fb9` 账本）；② 干净窗 A/B wrapper（满足 §4 全部 `windowValid` 条件）与外层 `outerMeta`；③ GL 计数包装器及包装开/关无损自检报告；④ IR metrics 适配器与 `kernel_step`/`measureText` 计数挂载验证报告；⑤ §7 基准轨迹集（`cr-60s-full-flow` 等）跑通与逐段基线报告；⑥ 负例有牙自检报告；⑦ 冻结 M1 原型组件集与节点/槽规模清单、冻结单槽 ≤0.05ms 批处理计时方法 | 3–5 天 | ① 基线重测窗口 **`windowValid=true`**（§4.3 全项满足，#254 后四块新基线落盘）；② 新鲜 bundle sha256 与页内回读核验 100% 通过；③ **负例有牙 100% 拒绝**：假开关 `fake-noop` 100% 被 engagement 拒绝、注入 `translateY(10px)` 位移的 `fake-render-break` 100% 被盒/像素 `renderChecks` 判 suspect、不可达预算/未知指标/0 匹配样本 gate 100% 判失败、native 故意少跑/0 行程样本 100% 判 `valid=false`；④ GL 包装器开/关停稳 `delta>4=0/maxDelta≤2`；⑤ `kernel_step`/`measureText` 包装计数在已知测试用例上与预期精确一致；⑥ 单槽批处理计时在合成已知延时上误差经标定可分辨 0.05ms | 若基线窗口反复 `windowValid=false`（如 `preChromeCount>0`、post 探针超 25%），**停止一切性能结论输出**，先排查外部调度/构建并发并留档失败 outerMeta，绝不拿无效窗数字推进 M1；若包装器测不到真实计数或影响像素，先在 M0b 内修复，不得带病进 M1；若基线重测发现 #254 后 backdrop 路径成本结构性飙升，把结果写入 `DECISIONS.md` 重新评估 M1 backdrop 相关计数/预算（M1 数值硬门本身未经用户/Chief 裁决不擅改） | **工具代码已合入，正式 `windowValid=true` 基线未达标**：M23 harness 6 模块（merge `fe3478a`）与 M34 `tools/bench-baseline`（merge `ae6102c`）**均已合入主干**；M34 已跑两次正式窗但**两次 `windowValid=false`**（postWindow 探针漂移超 ±25%，Attempt-1 load 74.64%），报告收卷为无效窗仅参考（Attempt-2 参考中位 `frameMs` 76.85/54.5/29.65/31.25ms 不作基线）。§1.1 的 `97.5 / 48.6 / 72.0 / 34.2 ms` 仍是 `eb90fb9` 唯一正式干净窗参照。M57 `golden-compare`（merge `a7988dd`）独立证明官方口径像素/盒判定 164/164 回放一致、15/15 负例拒绝；M47 证明无文本合成夹具像素双门可达。但完整 harness 在 `windowValid=true` 窗内的 GL 包装无损、正式四块账本与 `wallToSettled` 基线仍未齐套。**严禁用 M19 功能采样或 M34 无效窗参考值替代本项计时基线** |
| **M1 显式 `mountIR` API 原型** | 在靶子页通过显式 `mountIR` API 挂载 IR 组件（不做真游戏自动替换），验证保留态实例合批与槽位 L1 更新能压掉 `prepMs`/`collect`/FBO 重光栅天花板 | 可运行的显式 `mountIR` 原型（靶子页 demo + 开关）、IR 模板与槽位运行时（对应 02/03/04 文档）、L1 槽更新与局部 L2 回退路径、GL 计数与 IR metrics 接入报告、M1 四维等价验收报告（DPR1/2、内部两臂与 Chrome 双对拍） | 2–4 周 | **全部满足 §2.3 M1 行硬门与 §2.4 拍板口径（含 §2.4.3 的 2026-12-26 修订：允许 boot 引擎级零模板内核编译预热并单列 `bootPrewarmMs`；正式验收环境改为微信小游戏平台、每款分包游戏首次挂载保守 `max(frameMs, syncMs)` ≤20ms）**：冷挂载峰值**保守 `max(frameMs, syncMs)` ≤20ms**（计时自 `mountIR` 调用开始；引擎级 boot 预热单列 `bootPrewarmMs` + 分项清单披露、不计入门值，禁止模板/组件级预热，见 §2.4.1）；定宽数值 HUD 槽 L1 更新 **`kernel_step=0`、`measureText=0`、单槽 JS ≤0.05ms**；盒 **≤0.5px**、`inkMassMax=0.15` 不放宽、golden 只来自原版 Chrome 且与正式门同环境同 Chrome 版本（本机 Windows Chrome 159 + AMD D3D11，见 §2.4.2）、DPR=1 与 DPR=2 双测、`irVsOld` 停稳 **`delta>4=0/maxDelta≤2`** 且 `vsChrome` 满足 paint ≤0.5%/blob ≤16/inkMass ≤0.15/ink ≤0.5；GL 计数：对战无实时 backdrop **≤40**、2 个实时 backdrop **≤120**、卡组滚动预烘 **≤45** / 实时 **≤100**；卡组滚动 CPU `drawMs` 均值实时 **≤2.2ms** / 预烘 **≤1.0ms**（同报 `gpuMs` 与帧间隔 p95）。同时强制披露 `wallToSettled` 与 `row.t` | 若 L1 更新出现 `kernel_step>0` 或 `measureText>0`：判定 L1 路径被级联/文本度量污染，先在 M1 内修槽位补丁直写路径（不通过放宽 `kernel_step` 门或换标签过关）；若冷挂载 >20ms 或 GL 计数超门：先在 M1 内缩减每实例 draw 段/透明层叠与槽位脏范围，做两个迭代窗口；连续两轮正式窗口仍不达则**收缩 M1 范围**（先保 HUD/固定槽位 IR，滚动卡组转向 `innerHTML` 池化 reconcile）或退回 M0a 灰区收缩路线评审；绝不允许通过放宽 `inkMassMax` 或盒容差「洗绿」 | **模块大规模合入、M47 夹具像素子项已过，但 M1 整体硬门未达标（不能判 M1 Go）**：截至 `58613f0`，`src/` **26 个模块目录全部合入**（含 M22 lk2、M24 reconcile、M25 render-plan、M26 text-l1、M27 ir-loader、M28 layout-scheduler、M36 dom-bridge、M48 layout-l2、M49 field-mapper、M53 text-pack、M62 scene-assembler、M65 gpu-uploader、M68 perf-gate 等，见 `09` §2.1），M72 自有字体 crate（105,858 B wasm，merge `d359d8e`）与 M71 自有布局内核 crate（**677,514 B wasm**，sha256 `f43bf2e2…7c6`，ADR-021，merge **`142a554`** 已合入主干，分支最终提交 `25fd181`）均已合入。**已闭合/推进的子项**：① **M47 像素夹具（merge `2cbc7bf`）**：`irAlignedTemplate`（对齐基线 stencil/CSS px SDF/alpha 量化）在 DPR1/2、base/updated 下官方 `vsChrome`（`paint=0, blob=0, maxBoxDelta=0`）与内部 `irVsOld`（`delta>4=0, maxDelta=0, diffPixels=0`）**全 PASS 且 draw=6 不变**；历史 M21 未涂白 `maxDelta=186/166` 已查明属跨引擎 stencil 硬切 vs Skia AA 固有差（`oldPipeline` 对 Chrome 自身也是 `maxDelta=215` 而 `paint=0/blob=0`），不再是像素口径争议的依据——但 M47 夹具**无文本**（`ink`/`inkMass` = `notApplicable`），不等于含文字像素门通过。② **M35 `mountIR` 原型已合入**（merge `3e4b481`，`prototypes/mountir` 经 M27 真 AIR1 装载 11 模板/28 槽）：非独占参考窗 HUD L1 burst `kernel_step`/`measureText` 增量 0（但原型本身不实例化布局内核）、K=100 摊销 mean 0.0010/0.00143ms；冷挂载 `syncMs` DPR1 4 次 `[17.4, 21.8, 23.7, 24.1]`（中位 **23.7ms**，波动跨 20ms）、DPR2 中位 **18.3ms**（16–19.8ms），`windowValid=false`（未持 `chrome.lock`）。**仍未达标/未测的硬缺口**：正式 `windowValid=true` 冷挂载 `≤20ms`；接入自有内核后的 L1/L2 `kernel_step` 计数与无插桩正式窗单槽 `≤0.05ms`；含文字 `TYPORA_TEXT=1` 的 `ink≤0.5`/`inkMass≤0.15` 与官方游戏 golden；完整 `mountIR` `irVsOld`；GL 四档（≤40/≤120/≤45/≤100，剔除 Three）与含 backdrop 滚动 `drawMs`（≤2.2/≤1.0ms 同报 `gpuMs`）；公开交互用例 100%。M73 场景 A–D 纯 Node 组装数据流验收已合入（merge `7cc4dcb`）并在正式报告闸 3 `pass`（`l2Mode=real-lk2`，GL 为 mock，非浏览器正式窗）。**2026-12-25 用户拍板（§2.4）**：M1 cold mount 允许引擎级 boot 预热并单列 `bootPrewarmMs` 披露（不计入 ≤20ms 门；禁止模板/组件级预热；计时自 `mountIR` 调用开始；门继续保守 `max(frameMs, syncMs)`），正式 golden/浏览器环境固定本机 Windows Chrome 159 + AMD D3D11（远程 Linux Chromium 140 SwiftShader 仅开发/回归参考）；**该拍板不改变 M1 整体未通过现状**，M250 远程参考窗 cold mount DPR1 57.8 / DPR2 62.7ms 仍 >20ms 且 `windowValid=false`（详见 `09` §7.10 与 `11` §14.42） |
| **M2 真游戏 opt-in 接入** | 首选 `clash-royale` + `boxhead`，备选 `brick-breaker`（首选两款之一受阻时可先用 `brick-breaker` 补齐第三验证点，不擅改首选名单）；通过 opt-in 配置启用（默认不改游戏源码、不改根仓 gitlink/Pages） | audit 对真游戏的 opt-in 接入层与配置开关、回退熔断与 O(变更槽数) 探测模块、P0 行为双跑对拍报告（IR vs 原版 Chrome）、M2 性能双口径 A/B 报告、9 款安全巡检报告、回退演练记录 | 3–5 周 | `windowValid=true` 下目标冷卡组峰值 **`frameMs ≤20–25ms`** 且冷卡组**点击→完整上屏总墙钟 ≤40–50ms**（对照 `row.t` 115.7ms；两口径同时报告严禁混用，区间解释见 §2.3）；与原版 Chrome 同游戏源码双跑 **P0 行为对拍 100%**；**9 款游戏**（`boxhead`、`metro-dash`、`fruit-ninja`、`brick-breaker`、`crossy-road`、`clash-royale`、`flippy-knife`、`sheep-sheep`、`random-dice`）安全巡检 **`pageerror=0`**（且审计开启的页面无崩溃/无白屏）；回退熔断验证：**同组件 1 秒内 L3 回退 >5 次则钉在 L3 至离屏**（用故意制造连续 L3 失败的负例组件实测触发熔断并钉住）；回退探测复杂度 **O(变更槽数)**、**严禁每帧拼全树签名**（代码审计 + 变更槽数翻倍耗时近线性、静止组件增量=0 实测） | 熔断在负例上未触发或探测复杂度退化为 O(全树)：**一票否决 M2**；P0 行为对拍 <100% 或任何接入款 `pageerror>0`：该款 **opt-in 保持关闭**（回退旧路径），定位根因修复后重测，不带病合入默认；冷卡组峰值 >25ms 或 `wallToSettled` >50ms（`windowValid=true`）：**维持 opt-in 默认关**，分析未达项是在级联残留、实例重提还是文本度量，按 M1/M0a 收缩规则决定是局部修补还是把该款退到轻量 reconcile 路线；`brick-breaker` 备选达标不能自动顶替 `clash-royale` 首选失败去宣布整体 M2 通过（须 Chief 记录决策） | **未启动（依赖 M1 达标与 M0b-② 干净窗基线）** |
| **M3 多游戏规模化与 wx 分层验收、发布准备** | 将 IR/轻量路线按各款实测结果推广到 9 款游戏矩阵；落地 wx 包体 fail 级检查、JSVM/wx 约束适配（见 07）与四层微信验证；形成 `Fzcpp/audit` 发布候选 | 9 款逐款 Go/No-Go 矩阵与 opt-in 配置清单、wx 包体 fail 级校验器（audit 自有工具，不去改 `typora-wt-audit`）、wx 构建产物与 IR 二进制格式（`Uint16Array` 码元/ArrayBuffer 视图，零运行时 `inflate` 热路径）、四层微信证据报告、迁移与回退操作手册（进 `audit/README.md` / `audit/AGENTS.md` 更新建议） | 4–8 周（另计用户真机亲验排期） | Web：每款启用 IR 的游戏均过其对应 M2 级硬门（或 M0a 裁决后的轻量路线对应等价门），未达款明确不启用；9 款巡检 `pageerror=0`；P0 行为 100%。包体（wx 构建 fail 级）：主包 ≤4MB、主包+分包总 ≤30MB、独立分包 ≤4MB（普通分包官方不限单包大小、audit 不设单包上限，ADR-029；见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §2），超限直接非零退出（非 warn）。wx 证据：浏览器 mock PASS（仅作底线）+ 开发者工具模拟器关键路径通过（截图 + 过滤 console 0 error，标明「模拟器层」）；**真机层指标仅在用户亲验后记录为「真机用户已验」**，未验前文档只写待验清单，不宣称真机流畅 | 任一款 wx 模拟器出现 `RET_NOT_EXISTS`、字体行高跳动、WebGL1 实例化丢失或 GL 状态污染图标消失：该款 wx 端不进发布矩阵（回退非合批/非直绘兜底或保持未适配），不得拿浏览器 mock PASS 顶替；显存或 FBO 快照成本超预算时优先砍 backdrop 快照分辨率/频次或改局部纹理槽更新（见 07 §5–§6），**禁止降 DPR/RSCALE 发糊换性能**；未经用户点名绝不触发根仓 `main`/gitlink/Pages 发布 | **未启动（依赖 M1/M2 达标）**；其中 wx 相关纯数据基础 `src/ir/` 已合入并实测无 `TextEncoder`/`eval`/`new Function` 依赖，但 **audit 独立引擎尚未接入 `build-wx` 打包链路与分包 fail 级体积门**（详见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §9），wx 侧无任何 L2/L3/L4 新证据 |

> **2026-12-26 用户修订对齐（§2.4.3、[`DECISIONS.md`](DECISIONS.md) ADR-025）**：最终产品目标为**微信小游戏合集**——主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏共享同一 JSVM 与同一内核实例，**不得每分包重复打包/实例化 wasm**；正式验收环境改为**微信小游戏平台**（**L4 真机性能为准**，L3 微信开发者工具模拟器作功能/行为佐证且**模拟器数字不作性能门**，保留 L1 静态/L3/L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签），本机 Windows Chrome 159 + AMD D3D11 改为**开发期参考/先行预检环境**。上表 Go 硬门的所有数值（含 M1 冷挂载 `max(frameMs, syncMs)` ≤20ms、M2 20–25/40–50ms、M3 包体上限与 wx 分层）**全部原样不放宽**；boot 阶段引擎级零模板数据的内核编译预热按 §2.4.3 单列 `bootPrewarmMs`（wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载）且不计入每款分包游戏首次挂载的 ≤20ms 门，若某游戏首次触发尚未编译的 kernel 函数其增量编译计入该次挂载并披露，模板/组件级预热仍一律禁止。M3 的 wx 四层验收相应以 L4 真机性能为准、L3 模拟器仅作功能/行为佐证。

### 8.1 当前里程碑进度与已落盘实测摘要（截至 2026-12-24，防把在途写成完成）

#### A. M0a（已完成合并）与 M0b 两条线的严格区分

1. **M0a 已完成合并（M15 + M32）**：交付物位于 `audit/tools/m0/` 与 `audit/reports/m0a/`。静态扫描结果为【估算】口径，不是运行时节点计数：
   - 4 款游戏生产源码 `innerHTML` 赋值点共 **47** 处 = **21** 处空串清空 + **25** 处可静态还原 HTML + **1** 处非字面量（`boxhead/ui/core.js:17:25` 的 `BH.el` 形参转发）；提取 **45** 个源码模板片段，其中循环子模板 **14** 个（片段组数：`clash-royale` 11、`boxhead` 24、`brick-breaker` 8、`sheep-sheep` 2）。
   - `templateSourceId` 主键 + 最保守 `lowerBound`（循环下界取 1）权重：整体 Top-10 **58.82%**、Top-20 **76.47%**、Top-50 **100%**；Top-20 分款保守下界 `clash-royale` 100%、`boxhead` 94.03%（精确 0.9402985…）、`brick-breaker` 100%、`sheep-sheep` 100%，均超过 ≥60% Go 线，故静态结论支持继续组件 IR 路线。`templateSourceId` 主估算权重整体 Top-10/20/50 为 70.04% / 86.92% / 100%，静态出现次数权重为 63.31% / 79.14% / 100%。
2. **M0b-① 运行时 DOM 采样探针已完成合并（M19）**：交付物位于 `audit/tools/m0b/` 与 `audit/reports/m0b/`（`m0b-probe/1` 通过 `page.addInitScript` 注入，采样对象是**原版游戏站点构建、无 typora 注入**）。环境与流程事实：
   - 环境：Chrome `159.0.8154.113`（headless）、390×844、DPR=1、硬件 GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`。
   - `clash-royale` **18/18 步骤全 PASS**：真进卡组（22 卡）、滚轮滚动 `scrollTop` **0→420**、滚到底 **1549**、回顶 **0**、hover 骷髅兵显示 **8** 项详情 stat、移出卡组 8→7 / 加回 7→8、筛选法术 **3** / 全部 **22**、点预设、点 `#start-battle` 进战斗、稳态采样 **10.035s**（timer `3:00`→`2:50`、圣水 `5`→`8`）、暂停/恢复、返回标题；`pageErrors=0`、`consoleErrors=0`。
   - `boxhead` **15/15 步骤全 PASS**：帮助/设置切 tab/排行榜浮层、进大厅 **18** 张地图、开局 3D HUD、10.043s 内 `pointerTicks=64`、时间 `00:00`→`00:10`、zombies `0`→`10` 但 score `0`→`0`（**未发生击杀**，如实记录）、暂停退出返回标题；`pageerror=0`，console error **2** 条全部是本地静态服务 `favicon.ico` 404。
   - **性质红线**：M19 报告原文明确声明「不是计时 benchmark，未测 `frameMs` / FPS / GPU / `wallToSettled`，不含 `windowValid` 计时窗口，不构成 M1/M2 性能结论」；其 L1/L2/L3 分类也是**【估算】**而非 IR 实跑档位。采样纪律上 M19 当时只占非计时 `.team/slots/` 槽锁，释放前/后全局 `chrome.exe` 计数为 0/8（存在其它并发 slot 浏览器），进一步说明它不是干净独占计时窗。
3. **M0b-② harness 基础件与基线采集代码均已合入，但正式干净窗基线仍 `windowValid=false` 未完成**：M23 harness（merge `fe3478a`）与 M34 `bench-baseline`（merge `ae6102c`）已合入主干；M34 执行了两次正式持锁窗（preChromeCount=0、foreignChromeMax=0、锁全程持有并 rename 释放、functionalPass=true），但**两次 `windowValid` 均为 `false`**（Attempt-1 失败项 `probesPass, postWindowProbeWithin25Pct, postDriftWithinThreshold, allLoadsOk`（load 74.64%）；Attempt-2 失败项 `probesPass, postWindowProbeWithin25Pct, postDriftWithinThreshold`），已按 §4.3 纪律停止重跑、未放宽门。截至 MS1 核对（`58613f0`），`c8b2f04` 仍**没有**新的 `windowValid=true` 四块切屏计时账本；§1.1 表中的 `97.5 / 48.6 / 72.0 / 34.2 ms` 与 `row.t` `115.7 / 72.7 / 86.95 / 53.35 ms` 仍是 `eb90fb9`（`#254` 之前）唯一正式参照账本。M34 Attempt-2 参考中位数（`76.85 / 54.5 / 29.65 / 31.25 ms`）**仅作非正式参考**，不作硬门或基线证据。M0b-② 整体**不能标为已完成**（详见 `11` §9）。

#### B. M0b-①（M19）实测关键数字（供质量门设计与收益池估算引用，均非 IR 实跑结果）

| 维度 | `clash-royale`【实测】（除注明【估算】外） | `boxhead`【实测】（除注明【估算】外） | 口径与 caveat |
|---|---|---|---|
| 全程 `innerHTML` | **364** 写 / **328** 上次串不同（unchanged 36；空串清空 **35**，占 9.62%）；`createElement` **357** | **134** 写 / **130** 上次串不同（unchanged 4；空串清空 **10**、纯文本 `textOnly` **70**）；`createElement` 230 | 探针 `innerHTML` 的 `changed` 是「本次字符串 vs 该节点上次写入字符串」比较（`probe-inject.mjs` `prev !== str`），**不是实际 DOM 子树 diff 比较** |
| 全程 `textContent` | **3140** 写 / **67** 变（unchanged **3073**）；如 `#timer` 723/11、`#elixir-rate` 723/0、`#phase-label` 723/2、`#elixir-count` 723/4 | **58** 写 / **38** 变（unchanged 20） | 比较的是写入字符串值前后是否相同；同值写不产生值变化但游戏代码仍发起调用 |
| 全程 `classList` | add/remove/toggle/replace 合计 **6699** 写 / **126** 变（其中 `toggle` 全段 **6581** 写 / **13** 变：`is-disabled` 2896/0、`is-selected` 2896/2、`urgent` 723/0 等） | 合计 **82** 写 / **22** 变 | `changed` 为调用前后 `classList.value` 字符串是否变化（`before !== after`） |
| 全程 `style.setProperty` / `setAttribute` | `style.setProperty` **7309/650**（其中 `--p` **7230/571**）；`setAttribute` **231/209**（`aria-label` 200/200、`aria-selected` 28/8、`aria-checked` 2/0） | `setAttribute` **60/58**（`aria-pressed` 26/26、`aria-expanded` 4/2 等） | `setAttribute`/`style.setProperty` 的 `changed` 为 `getAttribute`/`getPropertyValue` 前后值比较 |
| 稳态 10s 段（`battle-steady-sample`） | 时长 **10035ms**，按 10 次 `--p` 写推算约 **502 帧**：`--p` **5020** 写仅 **505** 变；`textContent` **2008** 写仅 **13** 变；`classList` **4518** 写（全部是 `toggle`）**0** 变 | —（本次 M19 未对 boxhead 单独划 10s 对战稳态段做同表拆解） | 「同值短路」红利巨大：稳态段绝大部分包装写入不改变值，支撑 L1 槽位补丁 + 同值跳过策略 |
| 模板形态归因 | 可解析 **329** 次（不可解析 35 次空串清空，占 9.62%），元素节点权重 **1901**：`exactComponent` **114** 写（31.32%）/228 节点（11.99%）；`componentExtension` **213** 写（58.52%）/1649 节点（86.74%，其中 200 次为条件插值多出同级元素 insertions、13 次为 detail-stat 展开）；`tagExtension` **2** 写（0.55%，`setCrowns` SVG）；`unmatched=0`。**`componentMatched` 合计 327 写（89.84%）/ 1877 节点（98.74%）**；`anyTemplateMatched` 329 写（90.38%）/ 1901 节点（100%） | 134 次写入中 **80** 次为空串清空/纯文本（59.70% 不可解析为子元素树），可解析 **54** 次（元素节点权重 **160**）：`componentMatched` **54/54（占可解析写入 100%、占可解析节点权重 100%）**，占总捕获写入 **40.30%**（`exactComponent` 47 写/128 节点，`componentExtension` 7 写/32 节点），`unmatched=0` | 分母必须写清：clash 的 89.84% 分母是全部 364 次捕获 markup 写入，98.74% 分母是 1901 个可解析元素节点；boxhead 的 100% 分母是 54 次可解析写入 / 160 个可解析元素节点，占总写入是 40.30%（54/134） |
| L1 / L2 / L3 分类【估算】 | 总包装写入 **18416** / 实际变化 **2053**：L1 **10449（56.74%）/ 717 变（34.92%）**，L2 **7965（43.25%）/ 1334 变（64.98%）**，L3 **2（0.01%）/ 2 变（0.10%）**（`setCrowns` SVG） | 总包装写入 **738** / 实际变化 **646**：L1 **69（9.35%）/ 43 变（6.66%）**，L2 **655（88.75%）/ 589 变（91.18%）**，L3 **14（1.90%）/ 14 变（2.17%）**（SVG logo/icon） | 规则版本 `m0b-tier-estimate/1`，由探针调用与 M0a 模板匹配推导【估算】；受上述 `innerHTML changed` 按上次字符串比较的 caveat 约束 |

#### C. M1 当前边界（IR 核心与批 A 原型已合入，但 M1 未达标）

- **已合入的基础模块（可核对落盘文件）**：
  - `src/ir/`（M14）：`bytes.mjs`（纯 JS UTF-8/UTF-16/varint 编解码）、`container.mjs`（AIR1 容器：28B 固定头 + 20B 目录项 + 4 字节对齐 + 零拷贝 `viewF32`/`viewU32`/`viewU16`/`viewU8` 视图 + UTF-16 字符串池 `buildStringsSection`/`decodeStringPool`/`getString`）、`slots.mjs`（`applySlotOps`、`mergeDirtyRanges`、`PATCH_VALUE_TYPES`、`SLOT_OPCODES`）、`lk2-patch.mjs`（`patchNodeIds` 5B varint 槽原位补丁等），32 个单测全绿，源码静态守卫确认不含 `TextEncoder`/`TextDecoder`/`eval(`/`new Function`。
  - `src/runtime/`（M20）：`templates.mjs`、`instances.mjs`、`dirty.mjs`（`DIRTY_LAYOUT`/`DIRTY_GEOM`/`DIRTY_FIELD`）、`geometry.mjs`（G0 相对盒/平移与 `canUseG0`/`resolveG0Route`）、`slots-update.mjs`（`updateTextSlot`/`updateProgressSlot`/`updateStateSlot`/`updateVisibilitySlot`/`updateGeometryOffset` 等）、`fallback.mjs`（L1/L2/L3 三级回退、`L3_WINDOW_MS`/`L3_PIN_THRESHOLD`/`L3_RING_SIZE` 与 1s>5 次 L3 熔断 `TierController`）、`metrics.mjs`（`createMetrics`），共 **7** 个模块。
- **批 A 原型（M21）已证与未证**：
  - 已证（原型夹具范围）：32 固定实例槽（stride **208B**，声明 13 个 `vec4` + `a_pos` 共 14 个 attribute，active **11**）+ 参数纹理 **32×8 RGBA32F**（init 1 次 `texImage2D`、运行期 `texSubImage2D=0`）+ `clipSetId` 数值 intern 硬件 stencil（3 个 run：clip 0/1/2 各 **26/3/3** 实例）在 390×844 Chrome 159 headless（AMD Radeon D3D11）下，每帧 GL draw calls **6**（数据 `drawArraysInstanced` 3 + stencil 模板 draw 3，原型自定目标 ≤10 达成）、`useProgram` **1**、每帧 `bindFramebuffer`/`uniform` **0/0**、稳态无脏 `bufferSubData` **0/0**，单帧脏更新只发 **7 次 `bufferSubData` / 112 B**（整实例缓冲 7072B）。
  - 未证一（单槽 JS ≤0.05ms 硬门）：同槽更新 K=200 均摊 JS **0.1060ms（DPR1，write 0.0515 + submit 0.0545）/ 0.1150ms（DPR2）**，含 instrumentation 计数包装与每次多次 `performance.now()`，既不是无插桩干净计时，也不是定宽 TextSlot L1 文本槽更新，**不能写成满足 M1 ≤0.05ms**。
  - 像素口径更新（M21 历史记录保留，M47 已查明根因并更新子项结论）：M21 历史驱动按「不涂白任何像素、直接对 IR 与 Chrome `fixture.html` 截图算 RGB 差」的口径记录到 `maxDelta` **186 / 166**、`delta>4` 像素 61 / 87 个、`blobs` 21 / 5——按 ADR-014 当时裁决判该口径未达标。M47（已合入，报告 `reports/pixel-gates/PIXEL-GATES-REPORT.md`）进一步用真实基线 `renderer.js` 做 `oldPipeline` 臂证明：① 基线旧管线自己对 Chrome 的未涂白 `maxDelta` 也是 **215**（stencil 二值硬切 vs Skia 连续 AA 的跨引擎固有差），而官方 `render-golden` 口径（涂白强梯度边缘后 `pixelmatch(0.12)` + 非边缘 `>32` 4-连通 `blob`）下 `oldPipeline` 与 IR 均为 **`paint=0, blob=0` PASS**；② 对齐基线 stencil/CSS px SDF/alpha 量化后的 `irAlignedTemplate` 在 DPR1/2（base/updated）同时满足官方 `vsChrome`（`paint=0/blob=0/maxBoxDelta=0`）与内部 `irVsOld`（`delta>4=0/maxDelta=0/diffPixels=0`）且 draw=6 不变；未对齐的 `irOriginal` 在 DPR2 `irVsOld` FAIL（`delta>4=24331, maxDelta=215`）的根因是 SDF 误乘 `u_scale`。**边界**：M47 是无文本合成夹具（`ink`/`inkMass` = `notApplicable`），**含文字的 `inkMassMax=0.15`/`inkMax=0.5` 像素门与完整 `mountIR` 双靶像素门仍未正式验收**。
  - 未证三（端到端 `mountIR` 正式硬门）：M35 原型**已合入**（`prototypes/mountir` + `tools/mountir` + `reports/mountir`），经 M27 装载真实 AIR1 并在腾讯云**非独占参考窗**跑通原型流程（`prototypeFunctionalAllPass=true`，逻辑盒自洽误差 0，L1 burst `measureText=0`、因原型不接布局 wasm 而 `kernel_step=0`、K=100 摊销 mean 0.0010/0.00143ms，滚动 `drawMs` mean 0.443/0.793ms 但为无 backdrop 场景）。但它是**非独占窗（`chromeLockHeld=false`）**，DPR1 `mountIR` 同步 `syncMs` 中位 **23.7ms**（样本 17.4–24.1ms）波动跨 20ms 线，`wallToSettled` 达 761.8/1719.6ms，未做 Chrome DOM 盒与 Chrome golden 像素对拍——故冷挂载 `≤20ms`、完整 GL 四档门（≤40/≤120/≤45/≤100）、含 backdrop `drawMs`（≤2.2/≤1.0ms，同报 `gpuMs`）、接入真实内核后的 `kernel_step=0` 与单槽 ≤0.05ms、`inkMassMax=0.15` **均未做正式验收达标**。

#### D. 当前任务与 MS1 停点的对应关系（只标真实进度，实时以 `git log` 与 M73 报告为准，详见 09）

- **已合入主干（截至收口基点 `142a554`）**：M22～M28（`lk2`/harness/`reconcile`/`render-plan`/`text-l1`/`ir-loader`/`layout-scheduler`）、M29（`cases/baseline-divergences` + `tools/repro`）、M33（`reports/divergences` 动态差异实测）、M34（`tools/bench-baseline` + `reports/baseline`，两次 `windowValid=false`）、M35（`prototypes/mountir` + `reports/mountir`）、**M36（`src/dom-bridge`）**、M37（`tools/compiler`）、M38 与 M46（`audit-lab` 多报告收集与 `#/m0b`/`#/experiments` UI，`data/report.json` 已含 M0b、M33 divergences、M34 baseline、M35 mountIR 等 5 条 `experiments`）、M39/M40/M45、M47～M70 全部已合入项，以及 **M72 自有 Rust 字体度量 crate**（`crates/audit-font-shaper` + `src/font-shaper-rs`）。
- **MS1 收口批次均已合入主干（`tower-base-20261224`，实时以 `git log` 为准）**：
  - **M71 自有 Rust 布局内核 crate**（`feat/audit-own-rust-layout-kernel-crate-zero` 分支最终提交 `25fd181`，已合入 merge **`142a554`**，主干 wasm **677,514 B** / sha256 `f43bf2e2…7c6`）；
  - **M73 MS1 端到端组装验收 harness 与六道闸脚本**（merge **`7cc4dcb`** 已合入主干，`tools/ms1/`、`test/ms1/`、`reports/ms1/` 均已落盘）；
  - **M74 MS1 文档与 ADR-021 同步**（merge **`69c267d`** 已合入）与 **M75 独立 clone 测试假设修复**（merge **`61554b2`** 已合入）。
- **MS1 停点规则与正式六道闸结果（用户拍板方案 A）**：正式报告已由 `run-ms1-audit.mjs` 纯 Node 生成落盘于 `reports/ms1/ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`（闸 1 独立自包含与产物/`target`/字体二进制检查 `pass`；闸 2 自有 Rust 内核与字体测试 `pass`（33/33 非 skip）；闸 3 组装数据流场景 A–D `pass`（`l2Mode=real-lk2`、GL 为 mock）；闸 4 像素与行为已合入证据汇总 `evidence-collected-with-scope-limits`（DPR2 `irOriginal.irVsOld` `delta>4=24331` 未达标）；闸 5 已知留门与未达标项清单 `open-items-documented`（M34 `windowValid=false` 等）；闸 6 Git 卫生 `pass`（`unexpected=0`））。随后**全部开发 Agent 停下等用户审核**。看板侧 `audit-lab` 的 `phases[].status` 仍按统一硬门保持 `M0b/M1/M2/M3 = pending`（用 `evidenceStatus` 表达实测进度），不因原型或夹具证据改为 `done`。各任务与资产索引见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md) 与 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)。

### 8.2 回退熔断与 O(变更槽数) 探测的精确实现约束（供 05 与 M2 实现对齐）

为避免「回退探测本身变成新的逐帧性能税」，规定如下【估算/推断·设计契约】：
- **O(变更槽数) 探测**：脏槽集合由槽写入接口（或 MutationObserver/属性脏记录去重集合）维护。每帧只对「本帧实际发生写入的去重槽 ID 列表」遍历一次，复杂度严格 `O(|Δslots|)`；`|Δslots|=0` 时探测循环体执行次数为 **0**（禁止每帧 DFS 遍历全部 IR 节点或 DOM 节点拼签名、禁止 `JSON.stringify` 整棵子树/全树 style 对象——PR #210 的 canonical 长串教训见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part B）。
- **L3 触发条件显式化**：仅当槽位值类型/范围超出 IR 表达、遇到未编译选择器依赖、遇到不支持的 DOM API 事件序列、外部脚本直接改写非受管结构等明确原因码 `reasonCode` 才进入回退；禁止「耗时看起来超了就把整帧切 L3」这种基于 wall-clock 抖动的非确定性振荡回退。
- **滑动 1s 窗口计数与 >5 次熔断**：
  - 每个组件实例维护固定长度的最近 L3 回退时间戳环形数组（长度固定 **6** 或 8，O(1) 覆盖写指针）与 `pinnedToL3` 布尔位。每次该组件发生一次 L3 回退时：写入当前时间戳，向前扫描最多 6 个槽（常数上限，仍 O(1)）统计满足 `now - ts[i] < 1000ms` 的次数；**当 1 秒窗口内 L3 回退次数 >5（即第 6 次发生起）**，置 `pinnedToL3 = true`。
  - `pinnedToL3` 后该组件后续更新**直接走 L3（DOM 兼容桥/非 IR 快路径）**，不再重复尝试 IR 快路径制造每帧回退抖动；直到该组件**离屏/卸载**（`disconnect`/组件 dispose，或滚动虚拟化判定离屏出驻留区——具体离屏判定与 05 文档对齐）时清除 `pinnedToL3` 与环形时间戳，下次重新挂载才允许重试 IR。
  - 验收指标：`fallbackEventsByReason`（按原因码聚合计数）、`l3FallbackEventsTotal`、`l3PinnedComponentsCount` 必须进入 IR metrics；负例测试构造同组件在 1s 内连续 8 次触发 L3，断言第 6 次起 `pinnedToL3=true` 且后续同窗口内不再尝试 IR（IR 尝试计数增量为 0），组件离屏后 `pinnedToL3` 清除。

---

## 9. 与其它文档的衔接检查点

- 槽位类型、L1/L2/L3 档位定义与 `mountIR` 接口签名以 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md) 和 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md) 为准；若编号命名微调，本文 `tierCounts` 的语义键（`slotPatch`/`componentLocal`/`domFallback`/`pinnedL3`）保持不变，实现层同时输出数字键映射，防止跨文档只写 `L1/L3` 裸数字造成歧义。
- 实例缓冲、GL pass 与 backdrop 预烘/实时模式的结构以 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) 为准；本文 §5.3 的 `instanceRangeResubmits` 区间映射在 M1 按最终实例缓冲布局冻结。
- 字体度量与 `measureText` 消除路径以 [04-LAYOUT-AND-TEXT-PIPELINE.md](04-LAYOUT-AND-TEXT-PIPELINE.md) 为准；wx 侧字体加载、行高、纹理上传与 GL1 CPU 展开兜底的硬约束见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md)。
- 历史已证伪的优化与 typora 存量缺陷见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md)；跨文档重大口径裁决记录进 [DECISIONS.md](DECISIONS.md)。
- 当前各里程碑与并行任务（M22–M39）的最新落地状态、已完成项与阻塞项以 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md) 为索引；跨平台 LF、Git 提交/推送、腾讯云执行机与干净窗操作步骤见 [10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)；实测报告、代码落盘与证据分级台账见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)。
