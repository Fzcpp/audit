# audit

`audit` 是面向低多边形游戏厅 **9 款 Web 游戏**的下一代适配引擎，定位是「**离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥**」，在**不修改游戏源码**的前提下，突破现有 typora 在 CSS 级联 `prepMs`、逐帧 `collect` 与通用 FBO 段缓存整段重光栅上的结构性性能天花板，同时以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与 DOM 行为的等价基准（Oracle）。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`，仅限非商业用途；`audit/LICENSE` 正文与主仓 `lowpoly-game` 的 `LICENSE` 完全一致，LF 规范化后逐字节相等）。`package.json` `private: true` 仅用于防 `npm publish` 误发，仓库本身是公开开源仓（ADR-022）。
- 托管仓库：GitHub 公开开源仓 [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`https://github.com/Fzcpp/audit.git`，**public**，默认分支 `main`；按用户拍板由私有转为公开开源，见 ADR-022）。
- 看板仓库：GitHub 公开开源仓 [`Fzcpp/audit-lab`](https://github.com/Fzcpp/audit-lab)（**public**，默认分支 `main`；按用户拍板由私有转为公开开源，并已按用户明确点名以 `games/audit-lab` 子模块接入 `lowpoly-game` 总站 `main` 分支，类比 `switch-lab` 看板，见 §6 与 ADR-022）。
- 锁定 typora 只读参照基线（ADR-021 后定位为**只读对拍 oracle**）：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora `origin/main` PR #284 后状态），锁定只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`，外部参照内核 `layout_kernel.wasm` 733,959 字节，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。基线判定集为 **208 例 / `next=221`**（根 `AGENTS.md` 写的 136 是旧发布口径，勿混用）。按 **ADR-021**，运行期布局内核收归 audit 自有 crate `crates/audit-layout-kernel`（M71，已合入主干 merge `142a554`），外部基线不再作为运行时布局内核来源。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)（锁定外部只读对拍 oracle 与游戏路径契约）。`npm test` 会在纯 Node 下校验包配置、锁定清单与文档白名单锚点一致性。

## 1. 当前阶段定位与里程碑门槛（MS1 里程碑停点）

**当前阶段定位：MS1 里程碑停点收口（用户拍板方案 A：现有任务合并 + MS1 六道验收闸 + 文档 ADR 同步后，全部开发 Agent 停下等用户审核）。布局与字体 Rust 核心已按 ADR-021 收归 audit 自有 crate 并全部合入主干；MS1 六道闸正式报告已生成于 `reports/ms1/`；ADR-022 已把 `Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为公开开源仓。M0b 干净窗基线未达成、M1 与 M2 整体硬门均未达标。**

具体拆解（核对时点快照：`tower-base-20261224` 已推进至 **`142a554`**（M71 合入 merge commit），M73/M74/M75 亦已先行合入；判断「已合入」以当前 `git log` 与 git tree 实际存在的文件为准）：

- **设计规范与 ADR**：`docs/` 固定 **13 篇白名单文档**（`00`～`11` 与 `DECISIONS.md`），`DECISIONS.md` 已扩展至 **ADR-022**：ADR-021（Rust 自有化：移植 `c8b2f04` 布局核心保留 PolyForm Noncommercial 1.0.0 出处注释、不改算法语义，重写自有零拷贝共享内存 ABI；正式取代 ADR-002 中「不移植 Rust、仅外部引用 `layout_kernel.wasm`」的约定，外部基线保留只读与 sha256 锁定对拍 oracle 身份）；ADR-022（`Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓、许可证保持 PolyForm Noncommercial 1.0.0 并与主仓 `LICENSE` 一致、`audit-lab` 以 `games/audit-lab` 子模块接入总站 `main`，修订 ADR-001/H7 中私有仓表述与 ADR-016 中 `audit-lab` 不挂 gitlink 的旧约定）。
- **已合入代码与工具（真实落盘，可核对）**：
  - `src/` **26 个模块目录全部合入**：`ir`、`ir-loader`、`package-validator`、`runtime`、`lk2`、`lk2-pool`、`layout-l2`、`layout-scheduler`、`field-mapper`、`text-l1`、`font-shaper-rs`（M72 JS 加载器）、`text-pack`、`transition`、`reconcile`、`reconcile-ir`、`dom-bridge`（M36 已合入）、`event-geometry`、`scroll-controller`、`template-matcher`、`render-plan`、`scene-assembler`、`gpu-uploader`、`perf-gate`、`fallback-policy`、`contracts`、`viewport-env`。全部 `.mjs` 经扫描 **0 个 `node:` 导入**（完整逐目录清单见 [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) §2.1）。
  - `tools/` **17 个工具目录合入**（早期 16 个 + M73 新增 `ms1`）：`m0`、`m0b`、`m1`、`harness`、`compiler`、`bench-baseline`（M34）、`mountir`（M35）、`repro`（M29/M33）、`pixel-gates`（M47）、`golden-compare`（M57）、`state-baker`（M50）、`lk2-baker`（M51 批次 LK2 预烘）、`font-baker`（advance/kern `.fbm1` 预烘）、`text-batch`（M58 文字批）、`aot-bundler`（M70）、`css-state-compiler`（M66）、`ms1`（M73 六道闸验收脚本与组装胶水）。
  - **Rust 自有 crate（两个均已合入主干）**：`crates/audit-font-shaper/`（M72，merge `d359d8e`，`dist/audit_font_shaper.wasm` **105,858 B**）+ `src/font-shaper-rs/index.mjs`；`crates/audit-layout-kernel/`（M71，**已合入主干 merge `142a554`**，分支最终提交 `25fd1810a130f9a548fd27fa8f40b7ba6347e21a`，`dist/audit_layout_kernel.wasm` **677,514 B**、SHA-256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，小于基线 733,959 B）与 browser-safe 绑定 `kernel/session.mjs`。
  - `audit-lab/` 看板：M30 基础 UI、M38 多报告收集、M46 `#/m0b` 与 `#/experiments` 专属分区 UI 均已合入外层 `tower-base`（当前 `data/report.json` 含 5 条 `experiments`，详见 `../audit-lab/README.md`）；远端 `Fzcpp/audit-lab` 为 public 仓，并按 ADR-022 以 `games/audit-lab` 子模块形态接入总站 `main`。
- **MS1 收口批次合入与正式六道闸结果（全部实测落盘）**：M71（merge `142a554`）、M73（merge `7cc4dcb`）、M74（merge `69c267d`）、M75（merge `61554b2`，修复独立 clone 下 runner 与 pixel-gates 测试假设）均已合入 `tower-base-20261224`（M72 早已于 merge `d359d8e` 合入）。正式六道闸报告 `reports/ms1/ms1-audit-results.json` 与 `reports/ms1/MS1-AUDIT-REPORT.md` 已由 `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit AUDIT_GAMES_ROOT=D:/Projects2027/lowpoly-game/games node tools/ms1/run-ms1-audit.mjs` 重新生成：**闸 1 `pass`、闸 2 `pass`、闸 3 `pass`（`l2Mode = real-lk2`，场景 A/B/C/D 全过）、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`、闸 6 `pass`（`unexpectedCount = 0`）**。闸 2 逐文件 `node --test` 共 8 个文件 **33 pass / 0 fail / 0 skipped**；独立 `node --test test/ms1/*.test.mjs` **10 pass / 0 fail / 0 skip**（M71 集成测试实跑非 skip）。
- **硬门真实结论（六道闸脚本 pass ≠ M1/M2 里程碑硬门全过）**：六道闸是 MS1 停点的纯 Node 工程自检与证据汇总，**严禁据此宣称 M1/M2 硬门全过**。M0b 干净窗基线重测 **M34 两次正式窗均 `windowValid=false`**（闸 5 如实记录）；M35 `mountIR` 原型为非独占参考窗且未接布局 wasm 内核；M47 在**无文本合成夹具**上 `irAlignedTemplate` 双口径 PASS 且 draw=6，但 **DPR2 `irOriginal.irVsOld` 未达标（`delta>4=24331`、`maxDelta=215`）**，文字 `ink`/`inkMass`、正式冷挂载 ≤20ms、GL 四档、含 backdrop 滚动 `drawMs` 均未在正式 `windowValid=true` 窗验收；M57 附带发现基线 `conformance-typora.mjs` 传无 `textRects` 的 runtime 表导致 `ink` 恒 0 的边界；**尚未跑正式 Chrome 浏览器窗对 MS1 组装场景的像素/计时门**（闸 5 列出 7 项待正式浏览器窗执行清单）。**M0b 干净窗基线未达成，M1 整体硬门未达标，M2/M3 未开始正式验收。**

各阶段核心门槛速览（完整精确数字与判定口径以 `00` §4 与 `06` 为准，严禁混用）：

| 阶段 | 核心判定 | 当前状态（写实口径） |
|---|---|---|
| M0a | 4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`）Top-50 **源码模板 ID** 覆盖估算：≥60% 继续组件 IR；<50% 收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；50–60% 灰区交 Chief/用户裁决 | **静态扫描已完成并合入**：最保守权重 Top-50 覆盖 100%（≥60% 门静态通过，组数 ≤50 有饱和警示，合并池非饱和最保守 Top-10 58.82%），结合 M0b 采样继续组件 IR |
| M0b | ① 原版游戏运行时 DOM 采样归因；② 在 `c8b2f04` 干净窗（`windowValid=true`）重测 `#254` 后四块切屏五元组账本、滚动基线、真实 GL 计数与系统字体指纹抽样耗时 | ① M19 DOM 采样已合入（clash 18/18、boxhead 15/15 PASS）；② **M34 已执行两次正式窗但均 `windowValid=false`**（Attempt-2 参考中位 `frameMs` 76.85/54.5/29.65/31.25ms 仅作非正式参考不作基线），正式干净窗基线仍引用历史 `eb90fb9` 账本 |
| M1 | 显式 `mountIR` 原型：冷挂载峰值 `frameMs` ≤20ms；定宽数值 HUD L1 更新 `kernel_step`=0、`measureText`=0、单槽 JS ≤0.05ms；DPR 1/2 双测、盒 ≤0.5px、`inkMassMax=0.15` 不放宽、内部两臂停稳 `delta>4=0`/`maxDelta≤2`；真实 GL draw 计数（剔除 Three）与 CPU `drawMs` 门全过 | **整体未达标**：M47 无文本合成夹具 `irAlignedTemplate` 双 DPR 官方 `vsChrome`（`paint=0/blob=0/maxBoxDelta=0`）与内部 `irVsOld`（`delta>4=0/maxDelta=0`）全 PASS、draw=6 不变（文字 `ink`/`inkMass` 未测）；M35 原型非独占参考窗 `syncMs` 中位 DPR1 23.7ms 且不接内核；正式窗冷挂载/GL 四档/含 backdrop `drawMs` 均未验收 |
| M2 | 真游戏 opt-in（首选 `clash-royale`+`boxhead`，备选 `brick-breaker`）：`windowValid=true` 下冷卡组峰值 `frameMs` ≤20–25ms 且点击→完整上屏总墙钟 ≤40–50ms（同报）；对 Chrome 同源码 P0 行为对拍 100%；9 款巡检 `pageerror=0`；L3 熔断（同组件 1 秒 >5 次钉至离屏）与 O(变更槽数) 探测生效 | **未开始真游戏接入**：DOM 桥 `src/dom-bridge`（M36）、熔断 `src/runtime`/`src/fallback-policy`、M33 8 组基线差异动态证据均已就位，但未做 Chrome P0 100% 与 `windowValid=true` 双口径验收 |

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

### 2.5 MS1 阶段新增合入报告速览（详细数字与边界见 `11` §6～§13）

| 报告目录（相对 `audit/`） | 来源 | 核心实测结论【报告实测 / 代码实证】 | 适用边界 |
|---|---|---|---|
| `reports/divergences/`（`results.json`、`DIVERGENCES-LIVE-REPORT.md`） | M29+M33 | Chrome 原生页内 **93/93** 通过；typora 页内 confirmed **52** 条（A1～A8 为 12/0/6/13/15/5/1/0）；外部同口径探针 confirmed **31**/33（另 2 条 `diagnosticsOnly`）；A2/A8 页内两侧过但外部像素/trace 探针确认缺陷，8 组全部获动态证据 | Linux Chromium 140（SwiftShader）800×700 DPR1 对 typora 基线的缺陷对照，不是 audit 引擎 P0 验收 |
| `reports/pixel-gates/`（`pixel-gates-results.json`、`updated/`、`PIXEL-GATES-REPORT.md`） | M47 | 对齐模板臂 `irAlignedTemplate` 双 DPR、base/updated 官方 `vsChrome` `paint=0/blob=0/maxBoxDelta=0` 且 `irVsOld` `delta>4=0/maxDelta=0/diffPixels=0` 全 PASS，draw=6、`useProgram=1` 不变；基线 `oldPipeline` 对 Chrome 自身未涂白 `maxDelta` 也是 215（stencil 硬切 vs Skia 连续 AA 固有差，官方按涂白后 `paint`/`blob` 判） | 无文本合成夹具（`ink`/`inkMass` 为 `notApplicable`），非完整 `mountIR` 正式窗像素验收 |
| `reports/golden-selftest/`（`official-cache-replay.json`、`remote-results.json`） | M57 | 官方 `render-golden` 口径判定器：官方留存缓存回放 **164/164** 指标与 verdict 全一致；远端同环境 Chromium 140 正例 3/3 PASS、负例 **15/15（100%）拒绝**（0.5px 严盒容差、阈值锁死不可放宽）；附带证实官方 `conformance-typora.mjs` 传无 `textRects` 的 runtime 表导致 `ink` 恒 0（164/164 `shiftWorst=0`） | 远端 golden 在同机 Linux Chromium 自采（H3：不跨 Windows/Linux 字体环境混用 golden） |
| `reports/mountir/`（`mountir-results.json`、`MOUNTIR-PROTOTYPE-REPORT.md`） | M35 | 经 M27 真 AIR1 装载（11 模板/28 槽）；非独占参考窗 HUD L1 burst `measureText=0`、`kernel_step=0`（原型不加载布局内核），K=100 摊销 mean 0.00100/0.00143ms；冷挂载 `syncMs` 中位 DPR1 23.7ms / DPR2 18.3ms | 腾讯云非独占参考窗（`chromeLockHeld=false`），`syncMs` 波动跨 20ms，未做 Chrome 像素 golden 对拍，非 M1 达标 |
| `reports/state-patches/`（`state-patches-results.json`、`STATE-PATCHES-REPORT.md`） | M50 | 幂等全集覆盖补丁：5 夹具 60 组合、25,000 随机序列（136,480 次应用）0 失配，Chrome 反向自检 60/60（416 字段 <1e-4）100%，16B 热路径与 M14 60,000 对逐字节相等；M50 R2 独立评审另做 **200 万**条随机序列（含 100 万 B→A 链）三路径逐字节全等 | `box-shadow`/`background-image`/`filter` 参数行等在 `skippedProperties` 中明示未覆盖；评审压测数与报告 JSON 字段分开引用 |
| 自有 Rust crate（无浏览器报告，见 `crates/` 与 `src/font-shaper-rs`） | M72（已合入 merge `d359d8e`）/ M71（已合入主干 merge `142a554`，分支最终提交 `25fd181`） | M72：`cargo test --offline` **7 passed / 0 failed**、Node wasm 测试 **7 pass / 0 fail / 0 skip**（只读 `arial.ttf`/`segoeui.ttf`/`msyh.ttc` 实测非 skip），wasm **105,858 B**；M71：`cargo test --offline` **45 passed / 0 failed**（35 移植单测 + 10 `audit_abi` 单测，临时 `CARGO_TARGET_DIR` 实测并删除），`node --test test/kernel/*.test.mjs` 无外部变量 **24 pass / 0 fail / 0 skip**；历史 12 组盒对拍最大误差 **0.000000px**、1001 盒输出读取微基准从 LKO2 解码 0.2663ms 降至共享 `Float32Array` 直读 0.0236ms（约 11.3x）为分支早期交付时点口径；主干 wasm **677,514 B**、SHA-256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6` | 均为纯 Node/`cargo` 无浏览器证据；两个 crate 均已合入主干并纳入闸 2（闸 2 逐文件测试合计 **33 pass / 0 fail / 0 skipped**）；尚未接入浏览器 `mountIR` 做正式窗端到端验收 |
| `reports/ms1/`（`ms1-audit-results.json`、`MS1-AUDIT-REPORT.md`） | M73（已合入 merge `7cc4dcb`；在含 M71/M74/M75 的主干基点重跑生成） | 六道闸状态：闸 1 **pass**（`src/` 扫描 84 文件 `node:` 导入 0，`target/` 跟踪 0、字体二进制 0）、闸 2 **pass**（M71+M72 均在，8 文件 tests=33/pass=33/fail=0/skipped=0）、闸 3 **pass**（`l2Mode = real-lk2`，场景 A/B/C/D 全过；600 次 L1 更新 `kernel_step=0`/`sendDelta=0`，mock GL 增量上传 `30,480 B` 占全量基线 **1.2402%**；纯槽更新 Node 批摊薄 0.01329ms/次为非正式窗参考）、闸 4 **evidence-collected-with-scope-limits**、闸 5 **open-items-documented**（M34 `windowValid=false`，已知未达标 5 项、待正式浏览器窗清单 7 项）、闸 6 **pass**（`unexpectedCount=0`） | 纯 Node 工程自检与证据汇总（`executionMode=pure-node-no-browser`），**不是** M0b/M1/M2 正式硬门通过证明；尚未启动 Chrome 跑组装场景像素/计时门 |

## 3. 文档导航（精确文件名白名单）

`docs/` 下全部 **13 篇固定文件名文档（00～11 与 `DECISIONS.md`）**及本目录 `AGENTS.md` 如下。交叉链接只允许使用这些精确文件名；`09`/`10`/`11` 为用户/Chief 明确批准新增的文档。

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
| [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) | MS1 停点（方案 A）与六道闸、26 个 `src/` 模块与工具/crate 资产清单、MS1 验收后待用户拍板的下一阶段候选方向 |
| [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) | 工程操作手册：公开仓双 `.git` 轨同步与 `audit-lab` 总站子模块发布、LF/`.gitattributes`、GitHub API/推送认证纪律、腾讯云执行机操作与排障 |
| [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) | 证据台账：M0a/M0b/M21 及 M33/M47/M57/M34/M35/M71/M72/M50 与 MS1 正式六道闸实测原始文件位置、环境指纹、口径限制与硬门差距对照 |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | ADR-001～ADR-022 拍板决策、证据与理由、被否替代方案与可推翻条件（含 ADR-021 Rust 自有化与 ADR-022 公开开源发布/许可证对齐主仓/`audit-lab` 接入总站） |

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
├── docs/                       # 固定白名单 13 篇：00～11（11 篇编号文档）与 DECISIONS.md（严禁新建第 14 篇）
├── test/                       # node --test 自动发现全部 *.test.mjs（smoke.test.mjs + 44 个功能测试子目录）
│   └── smoke.test.mjs          # 包配置、锁定清单、.gitignore、13 篇文档白名单链接与口径锚点（含 ADR-001～022）、AGENTS 5A 检查
├── crates/                     # audit 自有 Rust crate（ADR-021；源码 + Cargo.lock + dist/*.wasm 入库，target/ 永不入库）
│   ├── audit-font-shaper/      # 已合入（M72，merge d359d8e）：字体度量整形（ttf-parser），wasm dist/audit_font_shaper.wasm = 105,858 B
│   │   ├── Cargo.toml, Cargo.lock, .gitignore（/target）
│   │   ├── src/{lib,shaper,fixture}.rs   # 持久共享 Vec C ABI（无 from_raw_parts）、advance/GPOS+kern 表 kern、纯字节 fixture
│   │   └── dist/audit_font_shaper.wasm   # release wasm，clone 即可直接实例化
│   └── audit-layout-kernel/    # 已合入主干（M71，merge 142a554）：自有布局内核（移植 c8b2f04 layout/ 保留 PolyForm 注释，不编译 v2.rs）
│                               #   wasm dist/audit_layout_kernel.wasm = 677,514 B（sha256 f43bf2e2…7c6）；src/audit_abi.rs 自有零拷贝 ABI
│                               #   cargo test --offline 45 passed / 0 failed（临时 CARGO_TARGET_DIR，target/ 永不入库）
├── kernel/                     # 已合入主干（随 M71 merge 142a554）browser-safe 绑定层（session.mjs：createAuditKernelSession）
├── src/                        # 26 个模块目录均已合入主干（全部 .mjs 实测 0 个 node: 导入）：
│   ├── ir/, ir-loader/, package-validator/         # AIR1 容器/槽位/LK2 5B 补丁、M27 装载器、M67 包校验
│   ├── runtime/, contracts/, transition/           # M20 实例/脏/G0/槽/熔断核心、M61 常量转换、M52 过渡插值
│   ├── lk2/, lk2-pool/, layout-l2/, layout-scheduler/ # LK2/LKO2 编解码与 oracle 会话、ID/租约池、M48 L2 桥、M28 调度器
│   ├── field-mapper/, text-l1/, text-pack/, font-shaper-rs/ # 样式字段/渐变映射、advance 缓存与 pen、128B TexInstance 打包、M72 字体加载器
│   ├── reconcile/, reconcile-ir/, dom-bridge/      # M24 keyed reconcile、M63 片段桥与提交合并、M36 DOM 桥（已合入）
│   ├── event-geometry/, scroll-controller/, template-matcher/, viewport-env/ # 事件路由/几何读守卫、滚动、模板匹配、环境依赖追踪
│   ├── render-plan/, scene-assembler/, gpu-uploader/, perf-gate/, fallback-policy/ # 合批绘制序、场景组装与脏批次、VBO 上传与 GL 包装、硬门判定、熔断策略
├── prototypes/                 # 已合入原型目录：batch（M21）、mountir（M35）、pixel-gates（M47）、text-batch（M58）
├── cases/
│   └── baseline-divergences/   # 已合入（M29）：8 组基线差异离线 HTML 夹具
├── tools/                      # 已合入 17 个工具目录（离线/测试工具可用 node:*，不进运行包）：
│   ├── m0/, m0b/, m1/, harness/                    # M0a 静态扫描、M0b DOM 采样、M21 批原型驱动、M23 计时/GL/探针 harness
│   ├── compiler/, state-baker/, lk2-baker/, font-baker/, aot-bundler/, css-state-compiler/ # 离线编译与烘焙工具
│   ├── bench-baseline/, mountir/, repro/, pixel-gates/, golden-compare/, text-batch/, ms1/ # 基线、mountIR、差异、像素门、判定器、文字批、MS1 六道闸（M73）
├── reports/                    # 已落盘 14 个报告目录（证据留档只读引用，勿手改数字）：m0a, m0b, m1, compiled-ir, baseline, mountir,
│                               #   divergences, pixel-gates, golden-selftest, state-patches, lk2-prebake, font-bake, text-batch, ms1
│                               #   【M73 已合入 merge 7cc4dcb；reports/ms1/ 正式六道闸报告已由 run-ms1-audit.mjs 在主干生成】
└── out/, verify-output/, .cache/ # 本地临时产物目录（gitignore 忽略，绝不提交）

平级独立工程（在主检出与 Tower tower-base 跟踪线中的位置如下；根仓 main 接入形态见 ADR-022 与 §6）：
../audit-lab/                   # 公开开源仓 Fzcpp/audit-lab 的本地工作树（自带内层 .git；根仓 main 上另以 games/audit-lab 子模块接入）：
                                #   index.html / app.css / app.js（M30 UI + M46 #/m0b、#/experiments 分区均已合入）
                                #   tools/refresh.mjs（收集 ../audit/reports/** 到 data/report.json，LF 规范化）
                                #   tools/build.mjs（拷到 site/ 并把 ?v= 重写为内容 sha256 前 10 位）
                                #   test/、data/report.json（当前含 5 条 experiments）、site/（构建产物不提交）
```

产物目录 `out/`、`verify-output/`、`.cache/`、各 Rust crate 的 `target/` 以及 `audit-lab/site/` 只在本地生成；`audit` 的 `out/`/`verify-output/`/`.cache/` 已被根 `.gitignore` 忽略、`target/` 已被各 crate 的 `.gitignore` 忽略，**绝不提交，也绝不用 `git add -f` 强制添加**（`crates/*/dist/*.wasm` 是要求入库的发布产物，不在忽略之列）。

## 5. 常用命令

要求 **Node.js >= 20**（ESM，`package.json` `type: module`）。`audit` 本仓**零外部依赖**（`dependencies`/`devDependencies` 均无），**不要执行 `npm install`**。除特别说明「在 `audit-lab/`」外，以下命令都在 `audit/` 目录内执行（在 Tower worktree 中请先 `cd D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/audit`）：

| 命令 | 等价底层命令 / 类型 | 说明与当前预期 |
|---|---|---|
| `npm test` | `node --test` | **纯 Node 全量测试，随时可跑**：不启动浏览器、不占 `.team/chrome.lock` 或 `.team/slots`、不访问网络；无外部 `typora-wt-audit`/`games` 兄弟目录时个别依赖外部基线的集成测试按设计 `skip`（早期腾讯云独立 clone 实测 0 fail / 5 skip；MS1 收口主干在带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT` 下实测 **tests 1214 / pass 1214 / fail 0 / skipped 0**），核心逻辑与 smoke 全过。改任何代码必须跑全量 `npm test`，新增测试只需放 `test/<name>.test.mjs`，不要改 `package.json` |
| `node tools/ms1/run-ms1-audit.mjs` | 纯 Node 脚本（含 WebAssembly.instantiate 与逐文件 `node --test`，不启浏览器） | **MS1 六道闸验收报告生成**（M73 已合入 merge `7cc4dcb`）：默认写 `reports/ms1/`（`ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`）。正式重跑带 `AUDIT_TYPORA_ROOT` 与 `AUDIT_GAMES_ROOT`；非正式试跑请传 `--out out/ms1-check` 避免覆盖正式报告（注意闸 6 检查 git status，工作区有非 ms1 路径改动时 `unexpectedCount` 会非 0）。当前主干正式报告：闸 1/2/3/6 `pass`（闸 3 `l2Mode=real-lk2`、闸 6 `unexpected=0`），闸 4 `evidence-collected-with-scope-limits`，闸 5 `open-items-documented` |
| `node tools/m0/analyze.mjs` 或 `npm run m0:template-scan` | `node tools/m0/analyze.mjs`（纯 Node，已可用） | **M0a 静态模板覆盖率扫描**（M15/M32 已实现落盘，不再是缺失模块）：默认扫描 M0a 四款游戏并写 `reports/m0a/`。支持 `--games id1,id2`、`--games-root <dir>`、`--out <dir>`、`--top 10,20,50`、`--top-list <n>`、`--generated-at <YYYY-MM-DD>`（不支持 `--typora-root`，纯静态扫描不读 typora）。**日常验证/试跑请显式加 `--out out/m0a-check` 到已被 gitignore 的目录**，避免覆盖已提交的 `reports/m0a/` 正式报告；需要游戏源码根时按 §7 四级解析（本机可用 `D:/Projects2027/lowpoly-game/games`） |
| `node tools/m0b/run-probe.mjs --games clash-royale,boxhead --out out/m0b-check` | 启动 Chrome（Playwright 只读复用 `typora-wt-audit`） | **M0b 运行时 DOM 采样**（已实现）：只有任务单明确授权浏览器门时才可运行；自动申请主根 `.team/slots/` 1 个槽（槽满或存在 `chrome.lock` 时按规则等待），`CHROME` 环境变量可指定本机 Chrome（默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`），playwright 从只读 `typora-wt-audit/node_modules` 解析。不传 `--out` 默认写 `reports/m0b/` |
| `node tools/m1/run-batch-prototype.mjs` | 启动 Chrome 跑批原型对拍 | **M21 批原型复测**：仅任务单授权浏览器门时运行，自动申请 `.team/slots/` 槽并遵守 `chrome.lock` 避让；支持 `--k <次数>`（默认 200）、`--lock-poll-ms`、`--lock-max-wait-ms`；产物写 `reports/m1/`（试验后注意 `git status`，不要误提交非正式重跑覆盖的报告） |
| `cd ../audit-lab && npm test` | `node --test`（在 `audit-lab/` 下） | 看板纯 Node 测试（M46 合入后测试集已扩展，以实际运行 TAP 摘要为准），不启浏览器、不联网 |
| `cd ../audit-lab && npm run refresh && npm run build` | `node tools/refresh.mjs` → `node tools/build.mjs` | 收集 `../audit/reports/**` 生成 `data/report.json`（统一 LF 规范字节保证跨平台一致），再把看板静态文件拷到 `site/` 并将 `?v=` 重写为内容 sha256 前 10 位。当前已提交 `data/report.json` 已含 M0b（含顶层 `m0b` 节点）、M1 批原型、`mountIR`、M33 差异、M34 基线共 5 条 `experiments`，前端 `#/m0b` 与 `#/experiments` UI 已由 M46 合入（见 `../audit-lab/README.md`） |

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

- **`audit` 内层独立 `.git`**：在主检出 `D:\Projects2027\lowpoly-game\audit` 目录里存在一个独立的内层 `.git`，它的 `origin` 指向 `https://github.com/Fzcpp/audit.git`（**public 公开开源仓**，`main` 分支，许可证 PolyForm Noncommercial 1.0.0，与主仓 `LICENSE` 正文一致）。从这个内层 git 根看，`package.json`、`README.md`、`docs/` 就在仓根 `./`（没有 `audit/` 前缀）。收口核对 API 时点远端 `Fzcpp/audit` `main` 最新提交为 `024eb34`（早期快照 `5d0d67d` 为历史时点；后续 Chief 每次镜像推送会推进该值，以带 token 的 GitHub API 实时查询为准）。
- **`audit-lab` 内层独立 `.git`**：主检出 `D:\Projects2027\lowpoly-game\audit-lab` 同样有自己的内层 `.git`，`origin` 指向 `https://github.com/Fzcpp/audit-lab.git`（**public 公开开源仓**，`main`）。收口核对 API 时点远端 `Fzcpp/audit-lab` `main` 最新提交为 `7caae66`（早期快照 `81ea63d` 为历史时点，随 Chief 推送推进）；根仓发布分支已将该提交登记为 `games/audit-lab` 子模块 gitlink（ADR-022）。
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
  - `crates/audit-font-shaper/dist/audit_font_shaper.wasm`（**105,858 B**，已合入主干）；
  - `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（**677,514 B**，SHA-256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，M71 **已合入主干 merge `142a554`**）。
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
- 禁止修改 `games/*`、`typora-wt-audit`（按 ADR-021 它是只读对拍 oracle，仓库本身永久只读不改）、根仓 `typora/`、根仓 `docs/`、根仓 `AGENTS.md`、根仓 `.gitignore`、根仓 `.gitmodules`、`.team/` 下任何文件内容（锁/槽文件按 §5 协议由 wrapper 原子创建与改名释放除外）；Tower worker 不修改非自己 `Scope` 的 `audit/**` 或 `audit-lab/**` 文件；`docs/` 严格保持 13 篇白名单文件名，不新建第 14 篇文档。
- 禁止 worker push 到 `origin`（`Fzcpp/lowpoly-game`）、禁止向 `Fzcpp/lowpoly-game` 开 PR、禁止 worker 直接 push 到 `Fzcpp/audit` 或 `Fzcpp/audit-lab`。本地明确 pathspec 提交后用 `tower.complete` 汇报，由 Tower 评审合并进 `tower-base-20261224`，再由 Chief 同步公开仓并推送至 `Fzcpp/audit`（独立 git 历史）。
- 完整约束请阅读 [`AGENTS.md`](AGENTS.md)、[`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) 与 [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md)。
