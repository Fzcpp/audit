# audit

`audit` 是面向低多边形游戏厅 **9 款 Web 游戏**的下一代适配引擎，定位是「**离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥**」，在**不修改游戏源码**的前提下，突破现有 typora 在 CSS 级联 `prepMs`、逐帧 `collect` 与通用 FBO 段缓存整段重光栅上的结构性性能天花板，同时以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与 DOM 行为的等价基准（Oracle）。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`，与 typora PR #278 对齐，仅限非商业用途）。
- 托管仓库：GitHub 私有仓 [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`https://github.com/Fzcpp/audit.git`，**private**，默认分支 `main`）。
- 看板仓库：GitHub 独立私有仓 [`Fzcpp/audit-lab`](https://github.com/Fzcpp/audit-lab)（**private**，默认分支 `main`，类比 `switch-lab` 的实验报告看板，与 `audit` 平级独立管理，见 §6）。
- 锁定 typora 基线：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora `origin/main` PR #284 后状态），锁定只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`，内核 wasm `layout_kernel.wasm` 733,959 字节，SHA-256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。基线判定集为 **208 例 / `next=221`**（根 `AGENTS.md` 写的 136 是旧发布口径，勿混用）。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)。`npm test` 会在纯 Node 下校验包配置、锁定清单与文档白名单锚点一致性。

## 1. 当前阶段定位与里程碑门槛

**当前阶段定位：设计规范完备 + IR 基础库/运行时核心/M0a 静态分析/M0b 运行时采样/WebGL2 批原型已合入，M1/M2 集成推进中。**

具体拆解（判断「已合入」以当前 git tree 实际存在的文件为准）：

- **设计规范已冻结**：`docs/00`～`08` 与 `docs/DECISIONS.md` 已完整建立（H1–H8 硬边界、架构数据流与 INV-01～20、AIR1 区段规范、渲染/布局/文本/DOM 桥/质量门/微信约束/基线差异、ADR 决策）。本批文档刷新将白名单从 10 篇扩展为 **13 篇**（新增 `09`/`10`/`11`），并把 ADR 扩展至 ADR-020。
- **已合入代码与工具（真实落盘，可运行/核对）**：
  - `src/ir/`（M14）：AIR1 容器、字节编解码（不依赖 `TextEncoder`）、槽位操作与 LK2 5B 槽补丁基础库，32 项单测全绿。
  - `src/runtime/`（M20）：模板、SoA 实例、三通道脏队列（`LAYOUT`/`GEOM`/`FIELD`）、G0 几何、槽更新（含定宽 L1 `updateTextSlot`）、三级回退与 1s >5 次 L3 熔断、指标共 7 个纯 JS 模块。
  - `tools/m0/` + `reports/m0a/`（M15 + M32）：M0a 静态模板扫描器与 4 款游戏实测报告。
  - `tools/m0b/` + `reports/m0b/`（M19）：原版游戏 Chrome 运行时 DOM 写入采样探针与 clash-royale / boxhead 实测报告。
  - `prototypes/batch/` + `tools/m1/` + `reports/m1/`（M21）：WebGL2 矢量实例批 A 原型、参数纹理与数值 `clipSetId` 硬件 stencil 验证及实测报告。
- **并行开发中、尚未合并进本基线的任务（只能记为「进行中/评审中」，严禁写成已完成）**：M22 LK2 直写（已提交待合）、M23 M0b harness（评审中）、M24 keyed reconcile（评审中）、M25 render-plan（P1 返工中）、M26 Text L1（开发中）、M27 AIR1 loader（新 worker 接续中）、M28 layout scheduler（评审中）、M29 8 组差异离线夹具（接续开发中）、M33 8 组差异腾讯云实测（开发中）、M34 M0b 干净窗四块切屏基线 `chrome.lock`（开发中）、M35 `mountIR` 端到端原型（开发中）、M36 DOM 桥库（开发中）、M37 离线 AIR1 编译器（开发中）、M38 audit-lab 多报告接入（开发中）、M39 LF 测试修复与 `.gitattributes`（评审中）。
- **尚未完成的关键集成**：完整离线 AIR1 编译器（M37）、AIR1 loader 装载闭环（M27）、`mountIR` 端到端冷挂载（M35）、DOM 桥 P0 行为对拍（M36/M24）、Text L1 与 LK2 直写全链路接入（M26/M22）、M0b `c8b2f04` 干净窗四块切屏基线（M34）、M1/M2 正式硬门验收。**M1 与 M2 硬门目前均未达标。**

各阶段核心门槛速览（完整精确数字与判定口径以 `00` §4 与 `06` 为准，严禁混用）：

| 阶段 | 核心判定 | 当前状态（写实口径） |
|---|---|---|
| M0a | 4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`）Top-50 **源码模板 ID** 覆盖估算：≥60% 继续组件 IR；<50% 收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；50–60% 灰区交 Chief/用户裁决 | **静态扫描已完成并合入**：最保守权重口径 Top-50 覆盖 100%（≥60% 门静态通过），4 款均静态支持继续组件 IR（见 §2.1） |
| M0b | ① 原版游戏运行时 DOM 采样归因；② 在 `c8b2f04` 干净窗（`windowValid=true`）重测 `#254` 后四块切屏五元组账本、滚动基线、真实 GL 计数与系统字体指纹抽样耗时 | ① 运行时 DOM 采样已合入（clash 18/18、boxhead 15/15 步骤 PASS，见 §2.2）；② **干净窗四块切屏基线重测（M34）仍在开发中**，当前仍只能引用历史 `eb90fb9` 参照账本 |
| M1 | 显式 `mountIR` 原型：冷挂载峰值 `frameMs` ≤20ms；定宽数值 HUD L1 更新 `kernel_step`=0、`measureText`=0、单槽 JS ≤0.05ms；DPR 1/2 双测、盒 ≤0.5px、`inkMassMax=0.15` 不放宽、内部两臂停稳 `delta>4=0`/`maxDelta≤2`；真实 GL draw 计数（剔除 Three）与 CPU `drawMs` 门全过 | **未达标、集成推进中**：仅 WebGL2 矢量批原型（M21）验证了单帧 draw calls=6 等局部指标；像素 `maxDelta=186`（DPR1）未过像素门，含插桩均摊 JS 0.1060ms 也非 ≤0.05ms 达标；端到端 `mountIR`（M35）等仍在开发 |
| M2 | 真游戏 opt-in（首选 `clash-royale`+`boxhead`，备选 `brick-breaker`）：`windowValid=true` 下冷卡组峰值 `frameMs` ≤20–25ms 且点击→完整上屏总墙钟 ≤40–50ms（同报）；对 Chrome 同源码 P0 行为对拍 100%；9 款巡检 `pageerror=0`；L3 熔断（同组件 1 秒 >5 次钉至离屏）与 O(变更槽数) 探测生效 | **未开始正式验收**：运行时核心已有三级回退与 L3 熔断纯逻辑实现（M20），真游戏接入与对拍依赖 M1/M2 并行模块合入 |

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

### 2.4 四块切屏性能基线口径（`eb90fb9` 历史参照 vs M34 重测）

- 系列统一账本的四块切屏峰值 `frameMs` **97.5 / 48.6 / 72.0 / 34.2 ms**（冷卡组 / 冷对战 / 稳卡组 / 稳对战）、`Lp` **47.9 / 25.9 / 39.65 / 22.25 ms**、`row.t` **115.7 / 72.7 / 86.95 / 53.35 ms**，测自 **`eb90fb9`（HFLUSH-1 off 臂，`windowValid=true`）**。
- 该账本**早于 #254 `backdrop-filter` 边缘修复（squash `0425afe`）**，而锁定基线 `c8b2f04` 已包含 #254。因此在 **M34（`c8b2f04` 干净持 `chrome.lock` 窗四块切屏重测）完成并落盘正式 `windowValid=true` 报告之前**，四块切屏数字一律标注为「**历史 `eb90fb9` 参照账本**」，不得写成「`c8b2f04` 实测现状」。脏窗 26.1fps（`preChromeCount=16`）永远不作基线。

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
| [`docs/08-BASELINE-DIVERGENCES.md`](docs/08-BASELINE-DIVERGENCES.md) | typora `c8b2f04` 静态审计疑似缺陷 8 组（离线夹具 M29 与腾讯云动态实测 M33 并行推进中）与历史防回潮清单全表 |
| [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) | 当前已合入成果、并行任务（M22～M39）真实状态、里程碑缺口与后续推进路线（本批新增） |
| [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) | 工程操作手册：双仓双 `.git` 轨同步、LF/`.gitattributes`、GitHub API/推送认证纪律、腾讯云执行机操作与排障（本批新增） |
| [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) | 证据台账：M0a/M0b/M21 等实测数据的原始文件位置、环境指纹、口径限制与可推翻条件索引（本批新增） |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | ADR-001～ADR-020 拍板决策、证据与理由、被否替代方案与可推翻条件 |

推荐阅读顺序：`AGENTS.md` → 本 `README.md` → `00` → `01` → `DECISIONS.md` → `09`（当前状态）→ 按任务选读 `02`～`08`、`10`（工程操作）、`11`（证据台账）。若并行期本 worktree 尚未合入 `09`/`10`/`11`，可先读 `10` 对应的 `AGENTS.md` §2A/§5A/§7 规则。

## 4. 目录结构

```text
audit/                          # 在根仓本地 tower-base-20261224 上的路径前缀（镜像到 Fzcpp/audit 时剥离此前缀位于仓根）
├── package.json                # 已建：name=audit, private, type=module, version=0.1.0, license=PolyForm-Noncommercial-1.0.0, engines>=20
│                               #   scripts.test="node --test"，scripts["m0:template-scan"]="node tools/m0/analyze.mjs"；零外部依赖
├── typora-baseline.json        # 已建：锁定 typora commit c8b2f04、wasm 字节/sha256、判定集 208/next=221、路径解析与 games 契约
├── LICENSE                     # 已建：PolyForm Noncommercial 1.0.0 全文
├── .gitignore                  # 已建：忽略 node_modules/ out/ verify-output/ .cache/ *.log（不忽略 docs、src、tools、reports）
├── README.md                   # 本文件
├── AGENTS.md                   # 执行 agent 硬约束
├── docs/                       # 白名单 13 篇：00～11（11 篇编号文档）与 DECISIONS.md
├── test/                       # node --test 自动发现全部 *.test.mjs（smoke、src/ir、src/runtime、tools/m0、原型纯逻辑等测试）
│   └── smoke.test.mjs          # 包配置、锁定清单、.gitignore、13 篇文档白名单链接与口径锚点、AGENTS 5A 检查
├── src/
│   ├── ir/                     # 已合入（M14）：AIR1 基础库（纯 JS，无 node: 导入、无 TextEncoder 依赖）
│   │   ├── bytes.mjs           #   字节读写、UTF-8/UTF-16 编解码
│   │   ├── container.mjs       #   AIR1 容器（28B 头 + 20B 目录 + 4B 对齐）、零拷贝视图、UTF-16 字符串池
│   │   ├── slots.mjs           #   applySlotOps、mergeDirtyRanges 等槽位操作
│   │   └── lk2-patch.mjs       #   patchNodeIds 等 LK2 5B varint 原位补丁
│   └── runtime/                # 已合入（M20）：保留态运行时核心 7 模块（纯 JS，无 node: 导入）
│       ├── templates.mjs       #   运行时模板结构
│       ├── instances.mjs       #   SoA 实例存储与生命周期
│       ├── dirty.mjs           #   LAYOUT / GEOM / FIELD 三通道脏标记与队列
│       ├── geometry.mjs        #   G0 相对盒平移
│       ├── slots-update.mjs    #   updateTextSlot 定宽 L1 等槽位更新
│       ├── fallback.mjs        #   L1/L2/L3 三级回退与 1s >5 次 L3 熔断
│       └── metrics.mjs         #   运行时计数与指标记录
├── prototypes/
│   └── batch/                  # 已合入（M21）：WebGL2 矢量实例批 A 原型（浏览器侧 ES 模块 + 夹具 HTML/CSS）
│       ├── app.mjs, scene-spec.mjs, fixture.html, fixture.css
│       ├── instance-layout.mjs, instance-pool.mjs, param-table.mjs
│       └── clip-intern.mjs, shader-source.mjs, index.html
├── tools/
│   ├── m0/                     # 已合入（M15/M32）：M0a 纯 Node 静态扫描器（analyze.mjs 入口 + 扫描/CSS 依赖/路径解析模块）
│   ├── m0b/                    # 已合入（M19）：M0b 原版 Chrome 运行时 DOM 采样探针（run-probe.mjs + lib/，需授权与 slot）
│   └── m1/                     # 已合入（M21）：run-batch-prototype.mjs 批原型驱动器（需授权与 slot）
├── reports/                    # 已落盘实测报告（audit-lab 收集器的数据源；只读引用，勿手改数字）
│   ├── m0a/                    #   M0A-REPORT.md, m0a-results.json
│   ├── m0b/                    #   M0B-RUNTIME-REPORT.md, runtime-clash-royale.json, runtime-boxhead.json
│   └── m1/                     #   BATCH-PROTOTYPE-REPORT.md, batch-prototype.json, batch-prototype/
├── compiler/                   # 规划目录（01 §4 职责定义；离线 AIR1 编译器由并行任务 M37 开发中，具体落盘路径以 M37 合入为准）
├── bridge/                     # 规划目录（01 §4 职责定义；DOM 桥库由并行任务 M36 开发中，具体落盘路径以 M36 合入为准）
└── benchmarks/                 # 规划（基准轨迹与预算配置；M23 M0b harness 评审中）

平级独立工程（不在 audit/ 目录内，也不挂根仓 gitlink）：
../audit-lab/                   # 独立私有仓 Fzcpp/audit-lab 的本地工作树（自带内层 .git），看板源码在仓根：
                                #   index.html / app.css / app.js（M30 已合并推送：中文深色街机 UI、hash 深链、详情抽屉、375px 无横向溢出）
                                #   tools/refresh.mjs（收集 ../audit/reports/** 到 data/report.json，LF 规范化）
                                #   tools/build.mjs（拷到 site/ 并把 ?v= 重写为内容 sha256 前 10 位）
                                #   test/（npm test 当前 28/28 绿）、data/report.json、site/（构建产物）
```

产物目录 `out/`、`verify-output/`、`.cache/` 以及 `audit-lab/site/` 只在本地生成；`audit` 的 `out/`/`verify-output/`/`.cache/` 已被 `audit/.gitignore` 忽略，绝不提交，也绝不用 `git add -f` 强制添加。

## 5. 常用命令

要求 **Node.js >= 20**（ESM，`package.json` `type: module`）。`audit` 本仓**零外部依赖**（`dependencies`/`devDependencies` 均无），**不要执行 `npm install`**。除特别说明「在 `audit-lab/`」外，以下命令都在 `audit/` 目录内执行（在 Tower worktree 中请先 `cd D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N/audit`）：

| 命令 | 等价底层命令 / 类型 | 说明与当前预期 |
|---|---|---|
| `npm test` | `node --test` | **纯 Node 全量测试，随时可跑**：不启动浏览器、不占 `.team/chrome.lock` 或 `.team/slots`、不访问网络；无外部 `typora-wt-audit`/`games` 兄弟目录时个别依赖外部基线的集成测试按设计 `skip`（在腾讯云独立 clone 实测 0 fail，skip 数随当时测试集为 5 项），核心逻辑与 smoke 全过。改任何代码必须跑全量 `npm test`，新增测试只需放 `test/<name>.test.mjs`，不要改 `package.json` |
| `node tools/m0/analyze.mjs` 或 `npm run m0:template-scan` | `node tools/m0/analyze.mjs`（纯 Node，已可用） | **M0a 静态模板覆盖率扫描**（M15/M32 已实现落盘，不再是缺失模块）：默认扫描 M0a 四款游戏并写 `reports/m0a/`。支持 `--games id1,id2`、`--games-root <dir>`、`--out <dir>`、`--top 10,20,50`、`--top-list <n>`、`--generated-at <YYYY-MM-DD>`（不支持 `--typora-root`，纯静态扫描不读 typora）。**日常验证/试跑请显式加 `--out out/m0a-check` 到已被 gitignore 的目录**，避免覆盖已提交的 `reports/m0a/` 正式报告；需要游戏源码根时按 §7 四级解析（本机可用 `D:/Projects2027/lowpoly-game/games`） |
| `node tools/m0b/run-probe.mjs --games clash-royale,boxhead --out out/m0b-check` | 启动 Chrome（Playwright 只读复用 `typora-wt-audit`） | **M0b 运行时 DOM 采样**（已实现）：只有任务单明确授权浏览器门时才可运行；自动申请主根 `.team/slots/` 1 个槽（槽满或存在 `chrome.lock` 时按规则等待），`CHROME` 环境变量可指定本机 Chrome（默认 `C:/Program Files/Google/Chrome/Application/chrome.exe`），playwright 从只读 `typora-wt-audit/node_modules` 解析。不传 `--out` 默认写 `reports/m0b/` |
| `node tools/m1/run-batch-prototype.mjs` | 启动 Chrome 跑批原型对拍 | **M21 批原型复测**：仅任务单授权浏览器门时运行，自动申请 `.team/slots/` 槽并遵守 `chrome.lock` 避让；支持 `--k <次数>`（默认 200）、`--lock-poll-ms`、`--lock-max-wait-ms`；产物写 `reports/m1/`（试验后注意 `git status`，不要误提交非正式重跑覆盖的报告） |
| `cd ../audit-lab && npm test` | `node --test`（在 `audit-lab/` 下） | 看板纯 Node 测试（当前 28/28 绿），不启浏览器、不联网 |
| `cd ../audit-lab && npm run refresh && npm run build` | `node tools/refresh.mjs` → `node tools/build.mjs` | 收集 `../audit/reports/**` 生成 `data/report.json`（统一 LF 规范字节保证跨平台一致），再把看板静态文件拷到 `site/` 并将 `?v=` 重写为内容 sha256 前 10 位。当前看板数据源已含 M0a（M0b 等多报告 UI 接入由并行 **M38 开发中**，未合入前看板页面展示口径以其实际代码为准） |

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

预览结束后关闭该本地静态服务器进程。看板页面支持 hash 深链（如 `#/overview`、`#/m0a/<game>`、`#/raw`），右上角退出按钮 `#exit-btn` 在 iframe 嵌入时发送 `postMessage({ type: 'lowpoly:exit' })`。再次提醒：纯文档任务禁止启动浏览器，以上预览方式供后续获授权的工程/验收任务使用。

## 6. 双仓、双 `.git` 轨与同步机制（重要）

`audit` 与 `audit-lab` 同时存在于**两套互不混淆的 Git 轨道**上，理解这一点能避免 90% 的「误提交成 gitlink / 写错工作树 / 推错远端」事故（完整操作步骤与排障见 [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) 与 ADR-016）：

### 6.1 轨道一：外层根仓本地 Tower 基线 `tower-base-20261224`

- 外层根仓本地分支 `tower-base-20261224` 把 `audit/**` 和 `audit-lab/**` 都当作**普通目录文件树**跟踪（`git ls-tree tower-base-20261224` 中 `audit` 与 `audit-lab` 均为 `040000 tree`，内部文件 mode 为 `100644`/`100755`，**绝不出现 `160000` gitlink**）。可用以下命令只读核验：
  ```bash
  git ls-tree HEAD audit audit-lab
  git ls-files --stage audit | head
  ```
- Tower worker 在分配的 worktree（`.tower/worktrees/wt-N`）内工作，分支形如 `feat/audit-...`；worktree 里的 `audit/` **没有内层 `.git`**。只改 mission `Scope` 白名单内的文件，明确 pathspec `git add`（禁 `git add -A` / `git add .` / `git commit -a`），本地 commit 后**不 push**，调用 `tower.complete` 交 Tower 独立评审后合入 `tower-base-20261224`。
- **根仓远端 `origin/main`（`Fzcpp/lowpoly-game`）完全不动**：不登记 `.gitmodules`、不加 gitlink、不合入根仓 `main`、不触发 GitHub Pages `Deploy game hub` CI（ADR-003、H8）。`.gitmodules` 里现有的 `games/*` 与 `typora` 子模块与 `audit`/`audit-lab` 无关。

### 6.2 轨道二：独立私有仓与主检出内层 `.git`

- **`audit` 内层独立 `.git`**：在主检出 `D:\Projects2027\lowpoly-game\audit` 目录里存在一个独立的内层 `.git`，它的 `origin` 指向 `https://github.com/Fzcpp/audit.git`（private，`main` 分支，许可证 PolyForm Noncommercial 1.0.0）。从这个内层 git 根看，`package.json`、`README.md`、`docs/` 就在仓根 `./`（没有 `audit/` 前缀）。截至本次文档快照，远端 `Fzcpp/audit` `main` 最新提交为 `5d0d67d`（后续 Chief 每次镜像推送会推进该值，以带 token 的 GitHub API 实时查询为准）。
- **`audit-lab` 内层独立 `.git`**：主检出 `D:\Projects2027\lowpoly-game\audit-lab` 同样有自己的内层 `.git`，`origin` 指向 `https://github.com/Fzcpp/audit-lab.git`（private，`main`）。截至本次文档快照，远端 `Fzcpp/audit-lab` `main` 最新提交为 `81ea63d`（同样随 Chief 推送推进）。
- **外层根仓与内层 `.git` 如何共存**：外层 `tower-base-20261224` 通过 tree 对象记录文件内容，不跟踪目录里的 `.git` 文件夹；因此主检出 `audit/` 里即使有内层 `.git`，只要不在外层根仓执行 `git add audit`（无明确文件 pathspec）或 `git add -A`，就不会把它加成 `160000` gitlink。在主检出操作内层仓库时用 `git -C D:/Projects2027/lowpoly-game/audit ...` 显式指定目录，并先确认 `git -C <dir> rev-parse --show-toplevel` 返回的是 `.../audit` 本身而非外层根仓。

### 6.3 同步与发布顺序（只有 Chief 做镜像发布）

1. **Worker**：只在 Tower worktree 提交 scope 内文件 → `tower.complete` → 独立 reviewer 评审 → Tower 合并进本地 `tower-base-20261224`。
2. **Chief 镜像同步**：从 `tower-base-20261224` 的 `audit/`（或 `audit-lab/`）子树导出文件（用 `git archive` 或读取 tree 对象逐文件写入并做 sha256 校验，**禁止** `git add` 嵌套目录把 `.git` 带进去），同步到主检出的 `D:\Projects2027\lowpoly-game\audit`（或 `audit-lab`），确认内层 `git status` 只包含预期文件后，在内层仓库 commit 并 push 到 `Fzcpp/audit`（或 `Fzcpp/audit-lab`）的 `main`。
3. **换行与哈希一致性**：Windows `core.autocrlf=true` 会把文本文件在检出时转成 CRLF，导致跨平台 sha256 或字符串比较不一致。所有报告、raw 文本与测试比较统一先做 LF 规范化（`.replace(/\r\n?/g, '\n')`），仓库通过 `.gitattributes`（`* text=auto eol=lf`；`audit-lab/.gitattributes` 已存在，`audit/.gitattributes` 由并行 M39 评审推进）固定 LF 检出。
4. **远端查询与推送认证**：查询私有仓远端 commit 一律用带 `Authorization: Bearer $GITHUB_TOKEN` 与 `User-Agent` 的 GitHub REST API（例如 `GET https://api.github.com/repos/Fzcpp/audit/commits/main`），**绝不裸跑不带认证的 `git ls-remote` / `git fetch`**（会触发 Windows GitHub 登录弹窗）。推送使用临时 `http.extraheader` 环境变量注入凭据，并设置 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never`；token 绝不写进 remote URL、文件或日志。

## 7. 外部基线与游戏根定位方法

`audit` **不**把 `typora` 或游戏源码复制进本仓，也不在 `.gitmodules` 中声明子模块；它通过 `typora-baseline.json` 的清单契约在运行时/构建期定位**外部只读目录**。解析严格遵循以下四级优先级（前一级通过全部校验即采用，不再往下找）：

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

四级全部失败时，工具必须报错退出，并打印每一级尝试的绝对路径与缺失的标记文件清单；**禁止**静默回退到 `../typora`（根仓 `typora/` submodule 的 gitlink 停在用户上次点名发布版本，不是锁定的 `c8b2f04`）或临时联网 clone 一份代码充当锁定基线。

### 正式门的基线一致性核验与只读纪律

正式计时、像素、行为验收门在解析出 `typoraRoot` 后还必须检查：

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

## 8. 当前阶段执行纪律与禁令速查

- **纯文档 / 未授权浏览器任务**：禁止启动 Chrome、Playwright、任何浏览器（含在腾讯云 `audit-tencent` 远程启动）或微信开发者工具模拟器；禁止 `npm install`；禁止联网。只允许纯 Node 脚本、`npm test` 和只读 `git`/`rg` 查询。
- **已授权浏览器任务**：严格遵守 [`AGENTS.md`](AGENTS.md) §5 的本机 slot / `chrome.lock` 规则（锁与槽在主工作树根 `.team/` 下；释放一律 rename，禁止 `Remove-Item`），或按 §5A 使用腾讯云 `audit-tencent`（一次只开 1 个 Chromium、工作目录在 `~/audit-work/<任务>/`、跑完清理、不占也不伪造本机 `.team` 锁槽、密码永不入库）。
- 禁止修改 `games/*`、`typora-wt-audit`、根仓 `typora/`、根仓 `docs/`、根仓 `AGENTS.md`、根仓 `.gitignore`、根仓 `.gitmodules`、`.team/` 下任何文件内容（锁/槽文件按 §5 协议由 wrapper 原子创建与改名释放除外）；Tower worker 不修改非自己 `Scope` 的 `audit/**` 或 `audit-lab/**` 文件。
- 禁止 worker push 到 `origin`（`Fzcpp/lowpoly-game`）、禁止向 `Fzcpp/lowpoly-game` 开 PR、禁止 worker 直接 push 到 `Fzcpp/audit` 或 `Fzcpp/audit-lab`。本地明确 pathspec 提交后用 `tower.complete` 汇报，由 Tower 评审合并进 `tower-base-20261224`，再由 Chief 镜像同步并推送到私有仓（独立 git 历史）。
- 完整约束请阅读 [`AGENTS.md`](AGENTS.md)、[`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) 与 [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md)。
