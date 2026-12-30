# 05 · DOM 兼容桥、懒实例化与三级回退（Oracle、innerHTML 桥、事件契约与回退状态机）

> 本文规定 `audit`（离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥）的等价基准 Oracle、9 款游戏 DOM/CSS 窄面事实、innerHTML 桥与懒实例化 `UINode` 规范、事件与 DOM P0 契约修正清单，以及 L1/L2/L3 三级回退状态机与遥测契约。
>
> - **代码基线（统一）**：typora `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，`origin/main` PR #284），只读锁定工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`。除特别注明外，`src/...`、`compat/...`、`layout-kernel/...`、`perf-cases/...` 均为相对 typora 仓根路径并附 `c8b2f04` 行号。配置入口：`AUDIT_TYPORA_ROOT`（默认 `../typora-wt-audit`），锁定清单 `audit/typora-baseline.json`。
> - **游戏源码引用**：`games/<id>/...:行号` 相对根仓（游戏根环境变量 `AUDIT_GAMES_ROOT`，默认 `../games`）。本文核对与静态计数使用的 9 个游戏子仓 HEAD：clash-royale `e75e363`、boxhead `069f3d2`、brick-breaker `9ca408f`、sheep-sheep `df3e7e0`、crossy-road `ec2a5f6`、flippy-knife `a520d5b`、fruit-ninja `5d9b272`、metro-dash `ae025f3`、random-dice `127d783`。
> - **外部账本/报告路径**：`docs/...`（相对根仓 `D:/Projects2027/lowpoly-game/docs`）、`HANDOVER-2026-12-24/...` 与 `.team/work/...` 为根仓/团队工作区只读材料；`HANDOVER-2026-12-24/03` 关于 #279 待跑 A/B 的旧描述已过时（正式裁决为 #279 默认 OFF，见 `04-LAYOUT-AND-TEXT-PIPELINE.md` §2.4）。不引用子仓旧文档里过时的 136/192 判定集口径。
> - **证据标签**：`【代码实证】`（已在 `c8b2f04` 或标注的游戏 HEAD 源码逐行核实 / 只读静态脚本精确统计核实）、`【估算/推断】`、`【未证实待验】`（待 M0/M1 实证闭环）。窄面统计中的计数均为**游戏源码直接调用或作者 CSS 声明**的静态计数，与 typora shim 内部是否有对应函数是两回事（文中已分别说明）。
> - **工程与仓库口径**：目标公开开源仓 `Fzcpp/audit`（`https://github.com/Fzcpp/audit.git`，**public**，ADR-022 由私有转公开），许可证 `PolyForm Noncommercial 1.0.0`（与主仓 `lowpoly-game` `LICENSE` 正文一致；`package.json` `private: true` 仅防误发 npm）。Tower 模式下跟踪在本地集成分支 `tower-base-20261224` 的普通目录 `audit/**`：不进根仓 `main`/`origin/main`、不改根仓 `.gitmodules`/`.gitignore`/gitlink、不触发 Pages CI；Tower 合并后由 Chief 镜像同步到 `Fzcpp/audit`（独立 git 历史），本地 `lowpoly-game/audit` 同时维护指向 `Fzcpp/audit` 的独立 `.git`。**硬约束：不改 `games/*` 游戏源码**，兼容能力全部放在引擎/桥层；确实无法桥接的项先记阻断项并回退，不篡改游戏代码凑绿。
> - **交叉阅读**：总体分层见 [01-ARCHITECTURE-OVERVIEW.md](01-ARCHITECTURE-OVERVIEW.md)，组件/槽位边界见 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)，绘制与 z-order 合成见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)，布局/G0/LK2/TextSlot 见 [04-LAYOUT-AND-TEXT-PIPELINE.md](04-LAYOUT-AND-TEXT-PIPELINE.md)，门与里程碑见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md)，微信约束见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md)，基线偏差与防回潮见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) 与 [DECISIONS.md](DECISIONS.md)；当前状态与路线图见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)，工程手册见 [10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)，证据台账见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)（文档白名单共 13 篇 `docs/*.md`：`00`～`11` 与 `DECISIONS.md`，另含根级 `README.md` 与 `AGENTS.md`）。M0b 原版 Chrome 运行时采样对桥设计的直接修正见本文新增 **§8**（§1～§7 保留原编号不变）。

---

> **2026-12-30 状态指针（as-of base `6ac5cc6`，M263）**：本文为 DOM 兼容桥/回退契约规范正文；Phase E 删除旧桥后的当前合入状态（M240 BoxExtras Wave C computedBox 单源/18 live 字段、M255 word119 合同、M256 切 `dist-v3` 等）与 M259–M262 在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l（上一轮 as-of `e415afee4` 见 §0.1k、`e6e223f7` 见 §0.1j）。
>
> **2026-12-30 状态指针（上一轮，as-of base `e415afee4`，M246；已被上方 supersede，原文保留）**：本文为 DOM 兼容桥/回退契约规范正文；Phase E 删除旧桥后的当前合入状态与本波在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k（上一轮 as-of `e6e223f7` 快照见 §0.1j）。

## 1. 等价 Oracle 与对拍判据

### 1.1 等价 Oracle 的定义【统一口径 + 设计规范】

**`audit` 的唯一等价 Oracle 是：原版 Chrome（不启用 typora、不挂任何 typora 运行时/compat shim）直接运行同一份未修改的游戏源码构建产物，执行完全相同的交互流程所得到的行为、DOM 状态、几何与像素结果。**

具体要求：

1. **同游戏源码、同构建产物**：`native` 臂加载 `games/<id>/site`（官方构建的原版静态产物，与 `HANDOVER-2026-12-24/03-未完成任务现场与续跑指南.md:16,20` 中 native 伺服目录口径一致）或同一 `games/<id>` commit 构建出的同一份 bundle；audit 臂不修改、不替换游戏源码业务逻辑，只在外层挂载 IR/兼容桥/适配运行时。相对路径、资源 URL、`postMessage({ type: 'lowpoly:exit' })` 等游戏原有契约保持原样。
2. **同交互流程、同视口与 DPR**：两臂用同一份声明式交互脚本（点击坐标或选择器目标、touch/wheel/key 序列、步骤间等待与停稳判据）驱动，禁止为 audit 臂手工点 DOM 内部 API 作弊（如测试脚本直接调游戏内部函数跳过真实点击链路）。视口固定记录（菜单/卡组基线 390×844），**DPR=1 与 DPR=2 双测**。
3. **明确不以 typora shim 怪癖为等价基准**：typora 的 `compat` shim 自身存在与 Chrome 不一致的行为（下文 §3、§5、§6 已逐条用 `c8b2f04` 代码行号实证，例如 `innerHTML` getter 返回 `textContent`、HTML 实体不解码、`pointerId` 恒 1、`contextmenu` 不派发、`dataset` 删除不掉属性、用 `hover`/`pressed` 假类模拟 `:hover`/`:active` 等）。规则是：
   - 当 shim/桥的行为与原版 Chrome 不同，**修正 shim/桥去对齐 Chrome**，绝不写「按 typora 现状断言通过」的假兼容测试，也不为迁就 shim 去改游戏源码。
   - 若某机制处于中间过渡状态（例如 P0 契约修复尚未完成），只能记为已知差距并列入阻断/回退计划，**不得把 shim 怪癖写成规格正解**。
   - `golden` 只能由原版 Chrome 生成（`tools/golden.mjs`/`tools/reference.mjs` 官方通道），**严禁手改 golden 或用 audit/typora 自身输出重生成期望值**；`inkMassMax=0.15` 不放宽（`docs/ARCHITECTURE-AND-VISION.md:15`）。

### 1.2 三臂模型与四类对拍判据【统一口径 + 设计规范】

为避免指标跨类误比，采用三臂命名（沿用 `HANDOVER-2026-12-24/04-动态测试架构定案与并行写用例规则.md:45-60` 的三臂思想，名称映射到 audit）：

| 臂标识 | 含义 | 作用 |
|---|---|---|
| `native` | 原版 Chrome 直接跑同一游戏源码构建页（Typora 完全关闭） | **唯一**行为/像素/性能 Oracle 与 golden 来源 |
| `v2Base` | typora 原 v2 管线（当前默认底座）跑同一游戏源码 | 同引擎旧路径基线，用于「IR 新路径 vs 旧路径」严像素门与性能配对 A/B |
| `irVariant` | audit 引擎（IR + 保留态批渲染 + DOM 桥/回退）跑同一游戏源码 | 被测新路径 |

四类判据严格分开，**不得混用**：

| 判据类别 | 对拍双方 | 判定标准（统一硬门） | 依据 / 说明 |
|---|---|---|---|
| **P0 行为对拍（M2 硬门）** | `irVariant` vs `native`（同游戏源码同交互流程） | **100% 通过**；9 款游戏安全巡检 `pageerror = 0` | 比较游戏可观测外部行为：当前屏幕与 `hidden`/`aria-*`/`class`/`dataset`/`textContent`、按钮 `disabled`、选中/拖拽投放/卡组增删结果、输入框 `value`/`checked` 原生翻转与取消回滚、图片 `complete`/`naturalWidth`、焦点 `activeElement` 与 `blur`/`focus` 事件顺序、业务事件回调序列与副作用次数（如同步点击一次只触发一次 handler）。期望值全部取自 `native` 臂同流程实测，不取自 `v2Base` shim 输出 |
| **盒几何对拍** | `irVariant` vs `native`（同时看 `irVariant` vs `v2Base` 内部回归） | **盒容差 ≤ 0.5px**（元素 `x/y/w/h` 或 rect `left/top/width/height` 差值绝对值 ≤ 0.5px） | 覆盖 G0 `getBoundingClientRect` 直读结果；跨引擎不要求浮点逐 bit（见 `04-LAYOUT-AND-TEXT-PIPELINE.md` §3.5），超 0.5px 即判几何失败或回退 |
| **像素内部增强门（仅同引擎两臂）** | `irVariant` vs `v2Base`（同一 typora/WebGL2 光栅器、同字体图集路径基线或明确对齐的光栅口径） | 停稳态 **`delta>4 = 0`、`maxDelta ≤ 2`** | **仅限 IR 新路径与旧路径同引擎对拍**（任务书统一口径），专抓 IR 改造自身引入的错位、漏画、色偏；停稳判据须排除正在播放的动画/计时器相位差（停稳或冻结可控时钟相位后比） |
| **像素跨引擎门（对 Chrome 原版）** | `irVariant` vs `native` | 沿用现有 **`paint` / `inkMass`（`inkMassMax=0.15` 不放宽）/ `blob`** 判据，并**如实报告 AA 差异** | canvas 字形位图与 Chrome LCD/灰阶 AA、亚像素相位客观存在差异，**禁止**对 `native` 硬卡 `delta>4=0/maxDelta≤2`（那会把正常 AA 差判成全红），也禁止把对 Chrome 的 `inkMass` 容差挪用到同引擎两臂上放水。复杂动态页补充记录 `dBase`/`dVar` 与差分之差思路（`HANDOVER-2026-12-24/04:56-60`）及差异热区定位，但硬门阈值以 `06-QUALITY-GATES-AND-MILESTONES.md` 统一门为准 |

性能窗口与 M0–M2 门数字与全系列保持统一【统一口径】：

- **性能有效窗**：计时 A/B 必须在 `chrome.lock` 干净独占、`windowValid=true` 下进行（现行判据锚点 `perf-cases/lib/gate.mjs:187-197`：`exclusiveRequested`、无 `fatalError`、`preSlotsBeforeLock === 0`、`preChromeCount === 0`、锁全程持有并最终正常释放、`postChromeCount === 0`、退出后无残留 context）。非独占运行所有墙钟数据标 `non-exclusive-reference` 仅供参考，不作切默认/晋级依据。
- **M0a 门**：扫描 4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`），靶子页 **Top-50 源码模板 ID（非 tag 骨架）** 对动态构建节点覆盖估算 **≥60%** 则组件 IR 继续；**<50%** 收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；**50–60% 灰区**出权衡报告由 Chief/用户裁决。
- **M1 显式 `mountIR` API 原型硬门**：冷挂载峰值 `frameMs ≤ 20ms`；定宽数值 HUD 槽 L1 更新 `kernel_step` 次数 = 0、`canvas measureText` 次数 = 0、单槽 JS ≤ 0.05ms；盒容差 ≤ 0.5px、`inkMassMax=0.15` 不放宽、golden 只来自原版 Chrome、DPR=1 与 DPR=2 双测、IR 与旧管线两臂停稳 `delta>4=0/maxDelta≤2`；真实 GL 计数（包装 context 统计 `drawArrays*`/`useProgram`/`bindFramebuffer`，剔除 Three）：对战无实时 backdrop ≤ 40、保留 2 个实时 backdrop ≤ 120、卡组滚动预烘 backdrop ≤ 45 / 实时 backdrop ≤ 100；卡组滚动 CPU `drawMs` 均值实时 backdrop ≤ 2.2ms / 预烘 ≤ 1.0ms（同报 `gpuMs` 与帧间隔 p95）。
- **M2 真游戏 opt-in 硬门**（首选 `clash-royale` + `boxhead`，备选 `brick-breaker`）：`windowValid=true` 下目标冷卡组峰值 `frameMs ≤ 20–25ms`，冷卡组点击 → 完整上屏总墙钟 ≤ 40–50ms（对照 `row.t` 115.7ms）——**同时报告峰值与总墙钟，严禁混用**；与原版 Chrome 同游戏源码双跑 P0 行为对拍 100% 通过；9 款游戏安全巡检 `pageerror=0`；同组件 1 秒内 L3 回退 > 5 次则钉在 L3 至离屏；回退探测复杂度 O(变更槽数)、严禁每帧拼全树签名。

---

## 2. 9 款游戏 DOM/CSS 实测窄面清单

### 2.1 统计口径与「全 0」清单【代码实证（只读静态精确统计）】

我们用只读 Node 脚本（纯文本扫描，不运行游戏代码、不开浏览器、不改任何文件）对上述 9 个游戏 HEAD 的源码做全量扫描：

- **纳入范围**：`games/<id>/src/**`、`games/<id>/ui/**`、`games/<id>/styles/**` 与游戏根目录 `*.html`/`*.css`/`*.ts`/`*.js`（覆盖 boxhead 的 `ui/*.js` 主 UI 代码、random-dice 的 `src/ui/**` 与 `games/random-dice/styles/game.css` 等；`@keyframes` 统计包含 `styles/**`——`games/random-dice/styles/game.css` 贡献 4 块 / 12 条且全为 TO，若漏掉 `styles/**` 则只剩 62 块 / 211 条 / 201 TO）。
- **排除范围**：`node_modules/`、`site/`、`dist/`、`.git/`、`decompiled/`、`assets/`、`demo/`、`tools/`、`public/`、打包压缩产物（`game.iife.js`、`*.min.js`、vendor/three bundle）以及与同名 `.ts` 并列的编译产物 `.js`（避免 TS 源码与编译 JS 双算）；CSS 组合符与 `:has()`/`display`/`mask`/keyframes 统计只在剥离注释后的**外部 CSS 与 HTML `<style>` 块**上做，并额外单独扫描 JS 的 `querySelector`/`querySelectorAll`/`closest` 字符串选择器。

核对结果【代码实证】：以下 11 项在 9 款游戏源码中的直接调用或作者 CSS 声明计数**全部为 0**：

| # | 窄面项 | 9 款源码计数 | 精确口径说明（以及 typora 侧对应实现是否存在，防误读） |
|---:|---|---:|---|
| 1 | `new MutationObserver` | **0** | 游戏代码从不构造标准 `MutationObserver`。typora 内部有自研的 `TreeMutationObserver` 供布局 observer pass 消费（与标准 `MutationObserver` API 不同），不受影响 |
| 2 | `getComputedStyle(...)` 直接调用 | **0** | 游戏源码从不直接调 `getComputedStyle`（9 款逐款均为 0）。但 `window.getComputedStyle` 在 shim 存在并映射（`compat/src/dom/shim.js:933,1211`），`conformance`/`switch-lab` 夹具与测试脚本会用它（如 `data/report.json` 内用例）→ 它是引擎/测试门面契约，仍需按 §5.4 修好 `shim.js:519` 读 `_computed` 快路径，而非直接删除 |
| 3 | `innerHTML` getter 读取 | **0** | 9 款源码 `.innerHTML` 共 **58 处全部是赋值写入**（clash 14、boxhead `ui/` 18、brick 11、sheep 4、crossy 6、flippy 4、metro 1，fruit/dice 为 0），**读取 `.innerHTML` 值 = 0**。注意 shim 的 getter（`tree.js:4460`）本身有简化实现，只是游戏源码不读它 |
| 4 | `insertAdjacentHTML` | **0** | 9 款源码 0 调用。shim 在 `compat/src/ui/tree.js:4642` 有方法实现（有绕过目标 setter 的坑，见 §3.2 ⑤），桥统一收口即可 |
| 5 | `outerHTML` | **0** | 9 款源码 0 读写 `.outerHTML` |
| 6 | `.matches(...)` 方法调用 | **0** | 9 款源码从不调用 `el.matches(selector)`。`UINode.prototype.matches` 本身存在（`tree.js:4810`），shim 内部伪元素规则匹配 `shim.js:514` 用 `target.matches?.(...)` 调它 |
| 7 | `+` / `~` 兄弟组合符 | **0** | 双重核实：① 9 款外部 CSS + `<style>` 选择器中，括号/属性括号深度外的 `+` 与 `~` 组合符计数均为 0；② JS 的 `querySelector`/`querySelectorAll`/`closest` 字符串选择器中含 `+`/`~` 的计数也均为 0。注意 `BROAD_STRUCTURAL_SELECTOR_RE`/`STYLE_CHANGE_ANCESTOR_SELECTOR_RE`（`tree.js:2326,2331`）检查 `+~` 为 false（但 `:nth-child`/`:last-child` 仍使部分游戏 `broad` 为 true，见 §5.4） |
| 8 | `:has()` | **0** | 9 款 CSS 与 JS 选择器中 `:has(` 均为 0。shim 内部选择器引擎支持 `:has` 是为通用判定集保留的能力，不删，只说明游戏 IR 白名单无需为 `:has` 特化 |
| 9 | `display: table`（作者 CSS 声明） | **0** | 作者 CSS 中 `display: table` 乃至 `display: table-*`（`table-row`/`table-cell` 等前缀）声明计数均为 **0**。**重要边界提醒【代码实证】**：`games/boxhead/game.html:238` 有静态 HTML 原生标签 `<table class="scores" id="score-table">`，它不靠作者 `display:table` 声明而是靠 **UA 默认 table 样式**（`tree.js:858-859` `TABLE_DISPLAY` / `defaultDisplay`、`uaStyleFor`）走表格布局！因此 boxhead `#score-table` 子树**不能**因「作者 `display:table` 为 0」被当成普通 block/flex 固定盒放进 L1/L2 简化路径，须保留表格布局能力或划为 L3/非 IR 特化子树（M0a 覆盖率统计同样要把「tag=table 走 UA 表格」与「作者 display:table 声明」分开记，防假覆盖） |
| 10 | `mask` | **0** | 作者 CSS 中 `mask` / `mask-*` / `-webkit-mask` 属性声明均为 0，JS 中 `style.mask`/`style.maskImage`/`style.webkitMask` 写入也为 0。typora 内核/渲染有 mask 判定支持（判定集用例用），IR 离线特化白名单不含 mask，遇 mask 子树回退通用/L3 绘制 |
| 11 | `@keyframes` 动画 `width`/`height` | **0** | 9 款 CSS 所有 `@keyframes` 步骤声明中没有任何 `width` 或 `height` 属性（见 §2.2 精确统计），因此没有「动画逐帧改布局宽高」的工作面 |

附加相关 0 值【代码实证】：9 款源码动态 `createElement('style')` = **0**、`createElement('script')` = **0**、innerHTML 字符串模板内含 `<style` = **0**、含 `<script` = **0**、HTML 内联 `onclick=` 属性 = **0**。这些事实界定了 §3 解析器坑对现网 9 款游戏的实际暴露面（坑是真实的引擎缺陷，但部分坑现网 9 款不触发；P0 契约仍需按 Chrome 语义收敛以防回潮）。

### 2.2 `@keyframes` 构成：95.5% 为 `transform`/`opacity`【代码实证】

- **统计口径与精确比例**：对 9 款 CSS 中所有 `@keyframes` 块逐 `from`/`to`/`N%` 步骤提取属性声明（每条步骤里的属性声明计一次，不在同帧内去重合并不同步骤）：9 款合计 **`transform` + `opacity` 声明 213 条，全部属性声明 223 条，`213 / 223 = 95.515% ≈ 95.5%`**。
  - **`opacity` 口径**：9 款 CSS 的 `@keyframes` 步骤中 `opacity` 共 **101 条**声明、出现在 **49 个**关键帧块（其中 38 块同时含 `transform`、11 块仅含 `opacity`；另有 11 块仅含 `transform`）。旧稿「26 个关键帧定义位置」无对应统计口径，已删除更正。
  - **非 transform/opacity 声明共 10 条** = `box-shadow` **8 条** + `color` **1 条** + `background` **1 条**，来自 **6 个**关键帧块（9 款 CSS 逐块核实）：
    - `games/clash-royale/ui/game.css` `clockUrgent`：2 条 `box-shadow`（步骤 `0%, 100%`/`50%`）；
    - `games/boxhead/ui/game.css` `flash`：1 条 `color`（步骤 `0%`：`color: var(--accent)`，同块另有 `transform` 声明）；
    - `games/brick-breaker/styles.css` `combo-pulse`：2 条 `box-shadow`（`from`/`to`）；
    - `games/sheep-sheep/styles.css` `incoming-glow`：2 条 `box-shadow`（`from`/`to`）；
    - `games/fruit-ninja/styles.css` `mark-pulse`：2 条 `box-shadow`（步骤 `0%, 100%`/`50%`）；
    - `games/fruit-ninja/styles.css` `life-lost`：1 条 `background`（步骤 `0%`：`background: var(--gold)`，同块另有 `transform` 声明）。
    - 恒等式核对：`transform` 112 + `opacity` 101 + `box-shadow` 8 + `color` 1 + `background` 1 = 223 条；非 TO 10 条 = 2+1+2+2+2+1 = 10。
- **补充另一分母口径（防混读）**：若按「整个 `@keyframes` 块是否只含 transform/opacity」统计，9 款共 **66 个 `@keyframes` 块**，其中 **60 个纯 transform/opacity 块**（`60/66 = 90.909% ≈ 90.9%`）= 38 块 transform+opacity + 11 块仅 opacity + 11 块仅 transform；其余 **6 个**非纯 TO 块为 4 个仅 `box-shadow` 块（`clockUrgent`/`combo-pulse`/`incoming-glow`/`mark-pulse`）+ `flash`（`color`+`transform`）+ `life-lost`（`background`+`transform`）。**跨文档统一引用的 95.5% 指「213/223 条 keyframe 步进属性声明为 transform/opacity」这一口径**，文中引用时须写明分母。两种口径共同证明：9 款 CSS 动画负载压倒性是**合成属性（transform/opacity）**，不触发几何重排，优化重点应放在合成/实例属性批更新而非布局重算；6 个含 `box-shadow`/`color`/`background` 的关键帧属于 paint-only 动画，不得送进布局内核（与 `04-LAYOUT-AND-TEXT-PIPELINE.md` §5.2 绘制参数不进内核一致）。

### 2.3 事件监听与委托窄面【代码实证】

| 游戏 | 源码字面 `addEventListener('click', ...)` 调用点数 | 委托情况与精确代码锚点 |
|---|---:|---|
| `clash-royale` | 24 | 直挂为主；源码另有 `closest` 1 处（`games/clash-royale/src/main.ts:572` 拖拽松手时查 `under?.closest('.battle-bottom, ...')` 判是否在 UI 上，**不是事件委托主链**）。另有大量监听绑在循环新建的 `btn`/`el` 上（如 `games/clash-royale/src/main.ts:258,262,283,288,304,517` 为动态数量监听器实例，表中 24 是源码静态注册表达式站点数） |
| `boxhead` | 16 | **少量委托之一**：16 个 `click` 监听注册表达式中有 **5 处**监听体内用 `closest(...)` 匹配目标：`games/boxhead/ui/core.js:399`、`games/boxhead/ui/hud.js:252`、`games/boxhead/ui/menu.js:258`、`:272`、`:316`（源码 `closest(` 总调用 6 处） |
| `brick-breaker` | 31 | 直挂为主，无 `closest` 调用（`closest` 源码计数 0） |
| `sheep-sheep` | 20 | 直挂，无 `closest` 调用 |
| `crossy-road` | 24 | `click` 本身直挂（24 处）；**少量委托在 `pointerdown` 而非 `click`**：`$('touch-pad').addEventListener('pointerdown', ...)` 内 `closest('[data-dir]')`（`games/crossy-road/src/main.ts:843-844`）。其余 `closest`（`:326,356,1131`）是过滤隐藏祖先或找父容器，非事件委托 |
| `flippy-knife` | 16 | 直挂，无 `closest` 调用 |
| `fruit-ninja` | 12 | 直挂为主（`closest` 总调用 1 处） |
| `metro-dash` | 8 | **少量委托在 `pointerdown`**：`$('touch-pad').addEventListener('pointerdown', ...)` 内 `closest('[data-action]')`（`games/metro-dash/src/main.ts:465-466`）；字面 `click` 直挂 8 处（`games/metro-dash/src/main.ts:472-478,482`），另有 `pointerdown`/`pointerup`/`pointercancel` 手势监听（`:450-463`） |
| `random-dice` | 10 | 直挂，无 `closest` 调用 |
| **合计** | **161 个源码静态注册点**（运行时实例数更多，因循环内绑定） | — |

**与统一口径「事件以 10–31 个直挂 click 为主、仅 box/crossy/metro 少量委托」的对齐说明**：

- 统一口径中的「10–31 个直挂 click」指各游戏静态 `click` 监听注册表达式的主体分布区间：9 款中有 **8 款的字面 `addEventListener('click')` 站点数在 16–31 之间**（含 boxhead 16、flippy 16、sheep 20、clash/crossy 24、brick 31 等），`metro-dash` 字面 `click` 注册点为 **8 处**（略低于 10，另有 `pointerdown` 直挂与 `touch-pad` 委托补充交互）。本文给出逐款精确整数 24/16/31/20/24/16/12/8/10，避免把区间口号当逐款精确值使用。
- 「仅 box/crossy/metro 少量委托」经源码核实成立：boxhead 在 5 个 `click` 监听器内用 `closest` 匹配（`games/boxhead/ui/core.js:399` 等 5 行）；crossy 与 metro 的少量委托是 `touch-pad` 容器上的 `pointerdown` + `closest`（`games/crossy-road/src/main.ts:843-844`、`games/metro-dash/src/main.ts:465-466`）。其余 6 款没有容器级点击事件委托主链。
- **架构推论**：
  - `innerHTML` 桥与懒实例化不能假设「所有事件都靠容器委托所以子节点换掉无所谓」——**绝大多数 click 监听是直接绑在具体 `UINode`（含循环里新建的卡片 `button`）上的**，且闭包捕获当时的循环变量（如 `games/clash-royale/src/main.ts:258-265` 捕获 `card`）。这决定了 §4.4 keyed reconcile 的节点身份与闭包处理必须极其谨慎。
  - `pointerdown`/`pointerup` 委托（crossy `games/crossy-road/src/main.ts:843`、metro `games/metro-dash/src/main.ts:465`）同样依赖 `event.target` 与 `closest` 正常工作，因此 `event.target` 必须是被命中的真实 `UINode`（不能因 G0 命中优化或懒实例化返回普通对象/错误祖先），`pointerId` 过滤（如 crossy 蓄力跳 `pointer-charge-release` 类逻辑依赖 `pointerId` 一致性）必须修对（§6.2）。

### 2.4 P0 缺口 API 在游戏源码中的真实使用量【代码实证】

任务书要求修正的事件/DOM P0 项不是抽象理论洁癖——只读检索 9 款源码（排除 `node_modules`/`site`/`decompiled`/打包产物）证明它们正被游戏直接使用，而 typora shim 存在对应缺口：

| API / 特性 | 9 款源码计数与分布 | 游戏内代表行号与行为目的 |
|---|---|---|
| `contextmenu` 监听 | **5 款共 5 处**（clash、boxhead、crossy、fruit-ninja、random-dice 各 1） | `games/clash-royale/src/game/game.ts:160`（`contextmenu` 中 `preventDefault()` **并 `this.clearSelection()`**）、`games/random-dice/src/ui/hud.ts:235-238`（`preventDefault()` 并在 `sel>=0` 或拖拽中 `this.cancel()` 取消选择/拖拽）、`games/fruit-ninja/src/main.ts:439`、`games/crossy-road/src/main.ts:840`、`games/boxhead/src/game/Game.ts:851`（后三处 `preventDefault` 防右键菜单） |
| `setPointerCapture` 调用 | **7 款共 7 处**（除 brick-breaker、sheep-sheep 外全部） | `games/clash-royale/src/main.ts:550`（**在手牌按钮 `el`（普通 `UINode`）上调**，外面套 `try/catch` 吞 TypeError）；`games/boxhead/ui/touch-controls.js:221`（在 `stick.base` 普通元素上调，try/catch）；canvas 上的调用：`games/fruit-ninja/src/main.ts:410`、`games/crossy-road/src/main.ts:775`、`games/flippy-knife/src/main.ts:318`（注释明写「合成事件没有活动指针」）、`games/random-dice/src/ui/hud.ts:842`、`games/metro-dash/src/main.ts:452`（可选链 `setPointerCapture?.(...)`） |
| `pointerId` 读取 | **7 款共 41 处**（fruit 18、crossy 10、random-dice 5、boxhead 4、clash 2、flippy/metro 各 1；按 `\bpointerId\b` 字面统计） | 用于拖拽/滑动/蓄力按下与抬起/取消的**指针身份配对**（如 crossy 蓄力跳检查 `e.pointerId === charge.pointerId`，boxhead 摇杆触控追踪） |
| `inert` 属性 | **crossy-road 3 处** | `games/crossy-road/src/main.ts:340` 打开模态时 `menuEl.setAttribute('inert', '')` 锁背景菜单，`:352`、`:541` 关闭模态时 `removeAttribute('inert')` |
| `elementFromPoint` | **clash-royale 1 处** | `games/clash-royale/src/main.ts:571` 拖拽结束 `const under = document.elementFromPoint(e.clientX, e.clientY);` 随后 `:572` `under?.closest('.battle-bottom, ...')` 判断手牌是否拖到 UI 外——**决定能否成功出牌投放（`dropAt`）** |
| `ResizeObserver` | **fruit-ninja 1 处** | `games/fruit-ninja/src/main.ts:584` `new ResizeObserver(scheduleResize).observe(app);`（期望元素尺寸变化时重排画布/布局） |
| `delete el.dataset.*` | **clash-royale 1 处** | `games/clash-royale/src/main.ts:576` `window.setTimeout(() => { delete el.dataset.dragged; }, 70);`（清除拖拽抑制标记，见 §6.2 致命后果） |
| `focus()` 调用 | **7 款共 33 处** | crossy 模态/暂停恢复焦点（`games/crossy-road/src/main.ts:357,543` 等）、boxhead 弹层/暂停恢复焦点（`games/boxhead/ui/core.js:383,427`、`games/boxhead/ui/hud.js:246` 等）、皇战自动聚焦（`games/clash-royale/src/main.ts:228` 等） |
| `getBoundingClientRect()` | **6 款共 23 处** | boxhead 8、random-dice 6、sheep 4、flippy 2、clash 1、fruit 1（瞄准、特效定位、命中辅助等） |

这些数字直接支撑 §6 为什么必须把上述项列为 P0 修正而非 P2 美化。

### 2.5 P0 / P1 / P2 API 三级表【设计规范（基于上述实测分布）】

分级原则：**P0** = 支撑 9 款游戏真实交互流程、M2 P0 行为对拍 100% 与 `pageerror=0`、以及 IR 内部闭环读回所必需的契约，任何回退级别（含 L3）都必须满足，不允许「L3 也不修」；**P1** = 游戏源码当前未直接用或仅少量使用，但引擎通用性/测试门禁/外部库需要的 API 与 CSS 特性，IR 可保留通用 v2 兼容路径或桥接实现而不做离线特化；**P2** = 低频读回美化/完整 HTML5 解析边界/已知 P2 残差项，按 Backlog 排期补齐，不阻塞 M1/M2。

| 级别 | API / 能力清单 | 9 款实测证据 | audit 支持方式与契约判据 |
|---|---|---|---|
| **P0（核心契约，全级别必须满足）** | DOM 查询与树导航：`document.createElement`（`canvas` 走 `createCanvasNode` `shim.js:796`；普通元素 `new UINode` 或桥工厂 `tree.js` 同构）、`createElementNS`（`shim.js:803-805`）、`createTextNode`（`shim.js:829-833`）、`querySelector`/`querySelectorAll`（`tree.js:4784` 起）、`getElementById`（若用）、`closest`（`tree.js:4811`）、`contains`、`children`/`childNodes`/`firstElementChild`/`parentElement`/`parentNode`、`isConnected`/`ownerDocument`、`getRootNode` | `querySelector` 43 处、`querySelectorAll` 3 处、`closest` 13 处（§2.3/脚本实测）；事件委托与 `:first` 模态焦点选择依赖（`games/crossy-road/src/main.ts:325-326`） | 返回真实 `UINode`（`instanceof` 成立）；懒实例化节点一旦对游戏可见就必须在 `_children` 树内（§5.3）；`innerHTML` 桥挂载后立即查询结果与 Chrome 一致（`QUERY_CACHE_VERSION` 失效覆盖） |
| **P0** | 结构写入：`appendChild`/`insertBefore`/`removeChild`/`remove`、`replaceChildren`（若用）、`textContent` 读写（`tree.js:4331` 起）、`innerHTML` **setter**（桥入口）、`cloneNode`（若用） | `innerHTML` 写 58 处、`createElement` 源码站点 98 处（含循环实例）、`textContent` 多处 | 桥统一收口 `innerHTML` 与 `insertAdjacentHTML`；`innerHTML=''` 清空语义保留 observer 批量协议（`tree.js:4481-4485`）；`textContent` 同宽数字快路径在 L1 必须证明盒不变 |
| **P0** | `class`/`className`/`classList`（`add/remove/toggle/replace/contains/value/length`）、`id`、`dataset`（含 **`deleteProperty`** 与 `set` 字符串化、Proxy 缓存身份）、`setAttribute`/`getAttribute`/`hasAttribute`/`removeAttribute`/`toggleAttribute`、`hidden` 反射（`tree.js:4491-4507`）、`title`/`aria-*` | `classList` 137 处、`dataset` 45 处、`setAttribute` 65 处源码站点；clash `delete dataset.dragged`（`games/clash-royale/src/main.ts:518,575-576`） | §6 全部修正：同值宿主存储写回（返回 `changed:false`/`dirty:'none'`、无 `markDirty`/`recordMutation` 钩子，标准 `MutationObserver` 仍可见，见 §6.3）、按解析后受影响属性判脏（废除 `LAYOUT_CLASSES` 全局类名误伤）、`dataset.deleteProperty` 同步删 `attrs`、同值 `setAttribute`/`img.src`/`className` 不触发布局/图片重载重跑 |
| **P0** | 内联 `style`（属性写、`setProperty`/`removeProperty`/`getPropertyValue`/`cssText`、CSS 变量 `--*`）与 `getComputedStyle` 门面（内部/测试用） | 游戏大量写 `style.width`/`style.opacity`/`setProperty('--rarity')`/`setProperty('--p')`（`games/clash-royale/src/main.ts:210,317,602` 等；`:210` `setProperty('--rarity')`、`:317` `style.opacity`、`:602` `setProperty('--p')`） | 修 `Style` 写对非继承属性的递归清 `_computed`（§5.4）；`getComputedStyle` 对有效 `_computed` 直读且保留 `_animatedStyle`/CSSOM px 门面；`cssText` 修分号解析（§3.2） |
| **P0** | 事件注册与派发：`addEventListener`/`removeEventListener`（`capture`、`once`、`signal`、`handleEvent` 对象若用）、`dispatchEvent`、`click()`（`tree.js:4968`）、`on*` IDL 属性监听、`preventDefault`/`stopPropagation`/`stopImmediatePropagation` 分离；鼠标/键盘（含 `keydown` 原生 input 默认行为 `tree.js:4962`）、pointer/mouse/wheel/scroll/resize/visibilitychange/focus/blur/focusin/focusout、**`contextmenu`** | click 161 站点、`addEventListener` 多类事件；`contextmenu` 5 款（含 `games/clash-royale/src/game/game.ts:160` `clearSelection`、`games/random-dice/src/ui/hud.ts:237` `cancel`）；`AbortSignal` 用于 boxhead 输入清理（`tree.js:4846` 注释） | §6 完整修正 capture/once/stop 两态分离、去重注册与 `removeEventListener` 匹配 `capture`、补齐 `contextmenu` 平台派发与默认行为对齐 Chrome；以 Chrome 双跑事件序列一致为准 |
| **P0** | 多指指针与捕获：`pointerId`、`pointerType`、`isPrimary`、`clientX/Y`、多 touch 独立追踪、`setPointerCapture`/`releasePointerCapture`/`hasPointerCapture`、`gotpointercapture`/`lostpointercapture`（按 Chrome 语义） | `pointerId` 7 款 41 处；`setPointerCapture` 7 款（含 clash `games/clash-royale/src/main.ts:550` 普通 `UINode`） | §6 修正：去掉单一 `POINTER_ID=1`/`'mouse'` 硬编码（`events.js:184,386`），实现 `UINode` 级指针捕获表（替代 `canvas.js:555-557` 空函数桩），确保捕获期 `pointermove/up/cancel` 路由到捕获元素且对隐藏/移除目标按 Chrome 释放 |
| **P0** | 命中与视觉几何：`getBoundingClientRect`（`tree.js:5019`）、`getClientRects`（`:5036`）、`offsetWidth/Height`、`clientWidth/Height`、`clientLeft/Top`（`:4201-4221`）、`elementFromPoint`（`shim.js:757-764,845-851` + `compat/src/boot.js:8-11`） | `getBoundingClientRect` 23 处、`offsetWidth` 13 处（含 11 处 `void offsetWidth`）、`elementFromPoint` clash `games/clash-royale/src/main.ts:571`（决定 `dropAt`） | G0 SoA 直读（`04-LAYOUT-AND-TEXT-PIPELINE.md` §3.4）与 `hitTestVisual` 视觉盒口径（`events.js:120-147`）统一；命中/读回在纯平移与 L1 场景不触发多余 layout flush；返回值与 Chrome 对拍 ≤0.5px |
| **P0** | `inert` 属性/IDL 与命中、焦点、键盘导航联动 | crossy `games/crossy-road/src/main.ts:340,352,541` 模态锁菜单 | §6 实现 `inert` 子树屏蔽：`inert` 节点及其后代不可 `focus()`、不响应指针命中交互（`hitTestAt`/`nearestInteractive` 跳过或向上穿透到非 inert 层，按 Chrome Oracle 对拍校准）、不进入 Tab 顺序 |
| **P0** | 焦点管理：`focus(options)`/`blur()`（含 `preventScroll` 参数不报错）、`document.activeElement`、`:focus`/`:focus-visible`、移除聚焦节点时的焦点释放/焦点回退 | `focus()` 33 处；`showScreen` `setTimeout(...focus, 30)`（`games/clash-royale/src/main.ts:228`） | 内层 IR 节点 `focus` 走 `UINode` 既有 `focus`/`blur` 状态（`tree.js:4994-5017`）+ 补 `inert`/detach 边界检查；`focus` 边界严禁 innerHTML 合并跨过（§4.5） |
| **P0** | 图片加载与读回：`img.src`（写触发加载、原样相对路径）、`complete`、`naturalWidth`、`naturalHeight`、`currentSrc`、`onload`/`onerror`/`load`/`error` 事件 | 卡面/图标大量 `<img src="...">`（`games/clash-royale/src/main.ts:212,365,444`）；图片 `onload` 是冷屏二次重画来源（`scene.js:261-266`） | 保留并复用 `startImgLoad`（`tree.js:3873-3915`）的 `loadSeq` 竞态保护、微任务派发 `load/error`、`complete/naturalWidth` 读回；`src` 同值不重复加载；相对路径原样存 `attrs.src`（§4.7） |
| **P0** | 原生表单控件基础 IDL 与激活：`<button>`/`input` 的 `disabled`、`type`、`value`、`checked`、`defaultChecked`、`min/max/step` 与原生 checkbox/range click/键盘行为 | 设置/难度控件与按钮 `disabled`（`games/clash-royale/src/main.ts:316` `startBattleBtn.disabled`）；P0 判定集 #215 已转正（`docs/ARCHITECTURE-AND-VISION.md` #261 记录） | 沿用 `c8b2f04` 已有 `value`/`checked`/`_applyRangePointerDefault` 等实现（`tree.js:4888-4964`）并纳入 Chrome 双跑对拍，IR 不破坏这些字段与内部反射 |
| **P0** | `ResizeObserver` 真实重发（尺寸变化触发）、内部 `TreeMutationObserver` 一致记录；标准 `MutationObserver` 对游戏暴露的最小等价（若测试/第三方库使用） | `ResizeObserver` fruit `games/fruit-ninja/src/main.ts:584` 实测使用；`new MutationObserver` 游戏源码 0 | `ShimResizeObserver`（`shim.js:283-312`）从「只报一次」升级为按渲染后尺寸比对重发（§6.2）；内部桥批量结构变化对标准 `MutationObserver`（若 P1 补全）只派发聚合真实变更，不泄漏内部暂存中间态 |
| **P1（通用兼容/非现网触发或回退承接）** | `insertAdjacentHTML`/`insertAdjacentElement`/`insertAdjacentText`、`before`/`after`/`replaceWith`（`tree.js:4638-4674`） | `insertAdjacentHTML` 游戏调用 **0**；`insertAdjacentHTML` 在 shim 存在（`tree.js:4642`） | P0 期桥先把 `insertAdjacentHTML` 收口到与 `innerHTML` 同一模板桥入口（防绕过 setter 产生不同更新路径），`insertAdjacentElement` 等按节点插入语义对齐 Chrome；DOM 侧错误恢复边角放 P1/P2 |
| **P1** | `matches(selector)` 方法（`tree.js:4810` 已有）、`:has()` 规则运行时匹配、`+`/`~` 兄弟组合符 CSS 规则匹配、`display: table*` 作者显式样式/复杂 table 布局、`mask` CSS | 游戏直接调用/声明均 **0**；boxhead 有 UA `<table>`（`games/boxhead/game.html:238`） | 通用选择器/渲染能力保留在 v2 兼容与 L3 路径（L3 原管线已支持 `:has`/`+`/`~`/table/mask 的既有实现）；IR 离线预编译白名单**不特化**这 4 类 CSS 机制（含 `:has`/`+`/`~` 的子树不进纯固定盒 IR，回退 L2 原布局或 L3）；boxhead `#score-table` 走 UA 表格或 L3 |
| **P1** | 标准 `MutationObserver` 完整对外 API（`observe` 子树/属性/字符数据/childList、`takeRecords`）与 `IntersectionObserver` | 游戏源码 `new MutationObserver` **0** | 保留 shim 现有 stub/内部类边界（`shim.js:314-320` 显示 `IntersectionObserver` 亦为 stub），对判定集或外部库要求再按 Chrome 补齐；不作为 M1/M2 游戏 P0 前置 |
| **P1** | CSS 非 transform/opacity 的 paint-only keyframes（`box-shadow`、`color`、`background`）与 CSS transition（含 `TRANSITION_ANIMATABLE`） | 6 个非纯 TO `@keyframes`（`games/clash-royale/ui/game.css` `clockUrgent`、`games/boxhead/ui/game.css` `flash`、`games/brick-breaker/styles.css` `combo-pulse`、`games/sheep-sheep/styles.css` `incoming-glow`、`games/fruit-ninja/styles.css` `mark-pulse`/`life-lost`；非 TO 10 条 = 8 `box-shadow` + 1 `color` + 1 `background`） | 不进布局内核、不触发 `kernel_step`；由动画模块 `_animatedStyle` overlay（`tree.js:2932-2959`）与绘制层承载，像素对拍在停稳终态比（运行中帧间相位差按 Oracle 停稳规范对齐） |
| **P2（低频/读回美化/边界，按 Backlog）** | **`innerHTML` getter 真实 HTML 序列化**、`outerHTML` getter/setter 完整实现 | 游戏源码调用 **0**（§2.1） | 现状 `tree.js:4460` 返回 `textContent` 属已知 P2-OBS3（`HANDOVER-2026-12-24/05-缺陷Backlog与未修事项清单.md:15`）。对外 P2 补真实 HTML 序列化；**无论补不补，audit 内部桥与脏检查永远禁止用 `innerHTML` getter 读回拼签名**（§3.2 ⑥） |
| **P2** | `keyframes width/height` 几何动画、CSS 自定义属性动画的逐帧布局特化 | 游戏源码 **0**（§2.1–2.2） | IR 不特化；若未来游戏引入直接回退 L3 原 v2 动画与布局管线，M0a/M1 不为其付出专用设计复杂度 |
| **P2** | 完整 HTML5 树构造/错误恢复（foster parenting、格式标签重开、select/table 插入模式全规则）、完整实体上下文规则微调 | 游戏 innerHTML 模板均为良好结构片段 | `parseFragment` 注释已声明 full HTML5 error recovery 不在范围（`tree.js:1090-1091`）；桥的离线模板编译器对游戏良好结构模板做严格解析 + 高风险字符回退即可覆盖 9 款，遇到畸形/上下文敏感片段回退原解析或 L3 |
| **P2** | 已知非阻塞视觉/门面残差：SVG `stroke`/`fill` computed 读回、`gridTemplateRows` 非 px 字符串读回、非覆盖式滚动条 `clientWidth` 口径、`appearance:none` 控件自定义外观全放开 | 巡检 Backlog 项（`HANDOVER-2026-12-24/05:13-16`） | 按团队 Backlog 节奏独立修复，不与 IR 桥强耦合；`inkMassMax=0.15` 与 golden 纪律不变 |

---

## 3. `innerHTML` 解析器现状坑（`tree.js` 实证）

### 3.1 解析器结构与现行写入链【代码实证】

`parseHtmlAttributes`（`compat/src/ui/tree.js:1098-1108`）与 `parseFragment(html)`（`:1110-1201`，连同上方 `VOID_TAGS` 常量与注释位于 `:1083-1200` 区段）是一个基于字符串切分 + 标签栈的轻量解析器，注释自述「full HTML5 error recovery is intentionally out of scope」（`:1090-1091`）。`set innerHTML`（`:4461-4486`）执行顺序为：回退分支直接 `this.textContent = ''` + `for (const node of parseFragment(html)) this.appendChild(node)`（`:4463-4464`）；默认 observer 修复分支记录 `previous` 旧元素子节点（`:4470-4473`）→ `TREE_MUTATION_SUSPEND += 1`（`:4474`）→ `try { this.textContent = ''; for (const node of parseFragment(html)) this.appendChild(node); } finally { TREE_MUTATION_SUSPEND -= 1; }`（`:4475-4480`）→ 循环结束后推旧节点 `remove`、一次 `op:'rebuild'`、一次 `text(scope:'self')` 记录（`:4481-4485`）。

**要点**：`parseFragment` 是在 `this.textContent = ''` 清空之后、`for` 循环内**逐个返回值逐个 append** 时调用的吗？不是——看 `:4477`：`for (const node of parseFragment(html))` 在 JS 里 `parseFragment(html)` 先完整执行返回整个数组，再逐个 `appendChild`。但 `parseFragment` 内部的 `append` 闭包（`:1115-1118`）会对**非顶层节点**直接调 `stack[stack.length - 1].appendChild(node)`（`:1116`）——**`parseFragment` 建树过程本身就已经在调 `appendChild`**（子节点 append 到尚未挂载的父节点上），外层再 `this.appendChild(topNode)`。这意味着 `parseFragment` 内部子树链接调了成百上千次 `appendChild` 完整副作用链（在 `innerHTML` 默认分支中这些调用被外层 `TREE_MUTATION_SUSPEND` 包住只挡了 `pushTreeMutation` 记录，没挡住 `appendChild` 的其它副作用——见 §5.3 与 §5.4）！这是精确而重要的事实（很多口头描述误以为 `parseFragment` 只构造孤立节点，实际上它内部 `:1116` 对每个嵌套子节点都调了 `appendChild`）。

### 3.2 逐项坑位与影响（8+1 项，全部行号核实）【代码实证】

| 坑 | 精确代码位置与机制 | 与原版 Chrome 的差异及桥层后果 |
|---|---|---|
| **① 文本与属性实体均不解码** | `parseHtmlAttributes` 正则提取后 `out[name] = match[2] ?? match[3] ?? match[4] ?? ''`（`tree.js:1105`）原样存字符串；`pushText` 在 `:1119-1124` 执行 `const node = new UINode('#text'); node.textContent = text;`（`:1122`）原样写入文本。全 `compat/src` 检索无 `&amp;`/`decodeEntit` 解码逻辑 | Chrome `innerHTML` 会把 `&amp;`→`&`、`&lt;`→`<`、`&#39;`→`'`、属性里的 `&quot;` 等按 HTML 实体规则解码。现行解析器让游戏读到 `&amp;` 字面量、绘制文本出现 `&amp;`（且解码后 `&` 的 `measureText` 宽与 `&amp;` 五个字符宽完全不同！）。**桥的离线模板解析器必须按 HTML 实体规则在离线/模板阶段完成实体解码**，并把含实体语义的槽位标清；动态插值槽位值若含 `&`/`<` 走安全降级（§4.2），不得照搬不解码行为当规格 |
| **② `style.split(';')` 切坏 data URL / 引号内分号** | `tree.js:1183` `for (const decl of String(parsed.style).split(';'))`，随后 `decl.indexOf(':')` 切 key/value（`:1184-1188`）写 `node.style[stylePropKey(key)] = value`（触发完整 `Style` Proxy set 副作用）。同类写法还在 `Style` 的 `set cssText`（`tree.js:1057` `String(text ?? '').split(';')`） | 只要内联样式含 `background:url("data:image/svg+xml;utf8,<svg .../>")`、`background-image:url(data:image/png;base64,...)`（base64 无 `;` 但 `data:` 前缀带 `;base64`——`;` 正好出现在 `data:image/svg+xml` 后的 `;base64`！）或字符串值含 `;`，就会在 `;` 处被切成两段：前半段 value 变成截断的非法 `url("data:image/svg+xml`，后半段没有冒号被 `colon<0` 丢弃或误拆成垃圾属性。Chrome 按 CSS 声明 tokenizer 解析（括号/引号内的 `;` 不分隔声明）。桥的离线模板解析器必须使用**引号感知 + `()` 括号深度感知**的声明分割器，并自行剥离/规范化合法值而不走逐属性 Proxy set 失效链 |
| **③ 用 `new UINode` 而非 `document.createElement`** | `parseFragment` 在 `:1179` 直接 `const node = new UINode(tag)`、文本在 `:1121` `new UINode('#text')`；而 `document.createElement` 在 `compat/src/dom/shim.js:794-799`：`'canvas'` → `createCanvasNode(platform, {})`（`:796`），`'image'` → `new ShimImage()`（`:797`），其余才 `new UINode(name)`（`:798`） | 后果一：innerHTML 里的 **`<canvas>`** 得到的是普通 `UINode`（没有 `canvas.js` `createCanvasNode` 附加的 `getContext`/GL 能力、`setPointerCapture` 等属性），而 `document.createElement('canvas')` 得到的是真 canvas 节点——两种 DOM 创建方式对同一标签产生不同类能力！后果二：`UINode` 构造器（`tree.js:3984-4018`）与 `document.createElement` 对 `_ownerDocument`、特殊标签（如 `<input>` 属性反射、`ShimImage` 等）的初始化路径不同（`shim.js:875-876` 给文档根/head 设 `_ownerDocument`，`ownerDocument` getter `tree.js:4053` 沿父链找）。桥的工厂与解析器对 `<canvas>` 必须调 `createCanvasNode`（或 `document.createElement('canvas')` 的工厂入口），普通元素用 §5.2 的真 `UINode.prototype` 工厂并对齐字段 |
| **④ `img` 未挂载即 `startImgLoad`** | `parseFragment` 在 `:1191` 执行 `if (parsed.src) node.src = parsed.src;` —— 它在 **`append(node)`（`:1196`）之前**执行！`set src`（`tree.js:4025-4032`）写 `this.attrs.src = String(value)`、记 `recordStyleMutation`、`markDirty('layout')`，然后 `:4031` `if (this.tagName === 'IMG') startImgLoad(this, this.attrs.src)`；`setAttribute('src')` 路径也会调 `startImgLoad`（`:4746`）。`startImgLoad`（`:3873-3915`）立即递增 `loadSeq`、置 `complete=false/naturalWidth=0`、注册 `sharedImgLoadPromise(url).then(...)` 微任务（`:3889`） | `startImgLoad` 触发时 `<img>` 的 `parentElement` 只是离屏中间父节点（或顶层 `img` 连 `parentElement` 都是 null），尚未挂到 `innerHTML` 目标 `this` 下，更未接 root；`ownerDocument` 沿 `parentElement` 找不到文档根（`:4053` 起）。并且 `parseFragment` 只特判了 `if (parsed.src)`（`:1191` 是**小写精确键 `src`**）：如果 HTML 写的是大写 `<img SRC="...">`，`parseHtmlAttributes` 正则（`:1100`）保留原大小写键 `SRC`，`parsed.src` 为 undefined，`SRC` 落到 `:1192-1194` 的 `node.setAttribute('SRC', value)`，`setAttribute` 里 `if (key === 'src' && this.tagName === 'IMG')`（`:4746`）因 `'SRC' !== 'src'` 也不触发加载（Chrome HTML 属性名大小写不敏感，`SRC` 必须等价 `src`）！此外 `parsed.src` 为空串 `src=""` 时 `if (parsed.src)` 为 false 走 `setAttribute`（会 `markDirty`）。桥层必须做到：属性名按 HTML 规则小写归一（HTML 命名空间下）、`src` 原样口径保留、图片加载统一在**挂载事务内**按最终保留节点与最终 `src` 触发（未变 `src` 的保留节点不重复触发，见 §4.7），保证加载副作用与 DOM 挂载状态及 Chrome `load` 事件时序一致 |
| **⑤ `insertAdjacentHTML`（`tree.js:4642`）绕过目标 setter** | `tree.js:4642-4648`：`const holder = new UINode('div'); holder.innerHTML = String(markup ...); for (const child of [...holder._children]) point.parent.insertBefore(child, point.reference);` | 它没有调用**目标元素 `this` 的 `innerHTML` setter**，而是借一个临时 `div` holder 的 setter 解析后再逐个 `insertBefore` 搬出来。后果：① 若桥只 hook `innerHTML` setter，对 `this.insertAdjacentHTML('beforeend', html)` 只会在临时 `holder` 上触发一次桥（上下文指纹与目标 `this` 完全不符！`holder` 是 `DIV`、无目标父链、无目标媒体/容器上下文），随后把解析好的子树 `insertBefore` 到真实位置，**完全绕过目标上下文指纹与目标的批量 `rebuild` 事务**（走逐子节点 `insertBefore` 的 `recordStructureMutation`/`markDirtyAggregate`/`markDirtySource` 等副作用，`:4566-4568`，并在 `:4569-4571` 受 `STRUCTURE_INVALIDATES_COMPUTED` 影响）；② holder 内的 `<img>` 在 holder 离屏阶段已 `startImgLoad`，搬动时不再重触发但 `load` 监听若游戏在 `insertAdjacentHTML` 后才绑已晚于同 tick（微任务顺序虽在同 tick 后，但若 holder 内后续又 `insertBefore` 移动不会重载——与 Chrome 的 `insertAdjacentHTML` 直接按目标解析上下文生成节点仍有差异）。桥必须同时拦截 `insertAdjacentHTML`（`tree.js:4642`）直接以目标节点和目标位置上下文进入桥，而不是靠临时 `holder` 间接触发 |
| **⑥ `innerHTML` getter 返回 `textContent`** | `tree.js:4460` `get innerHTML() { return this.textContent; }`（`innerText` 在 `:4488-4489` 同样映射 `textContent`） | Chrome 的 `innerHTML` getter 返回子树的**HTML 序列化标记串**（含标签、属性、转义文本），而这里只返回拼接纯文本（`textContent` `:4331-4338` 还滤掉了 `_pseudo` 生成内容 `:4335`）。后果：两个标签/类名/`src` 完全不同但文字相同的子树，读 `innerHTML` 得到**完全相同的字符串**；读它做结构签名或脏检查会把结构变化误判为未变、把文字变化误当结构变化。**因此 audit 内部严禁调用 `innerHTML` getter 读回签名或 diff**（任务书硬规则），桥的键完全来自「本次写入的 HTML 源码字符串模板化」与内部已知的 IR/模板状态，不回读 DOM 序列化。对外 `innerHTML` getter 的真实序列化按 P2-OBS3 排期（`HANDOVER-2026-12-24/05:15`） |
| **⑦ 运行时 `<style>` 不进级联** | `parseFragment` 对 `<style>` 标签只走普通 `new UINode('style')`（`:1179`）+ `pushText` 文本子节点（`:1122`）挂进 DOM；`innerHTML` setter（`:4461-4486`）没有任何 CSS 编译或注册规则的调用。运行时级联唯一读的是 `ACTIVE_RULES`（`tree.js:1658`），它只由 `setActiveRules`（`tree.js:2402-2406`，装规则时调 `rebuildLayoutClasses`/`refreshStructuralInvalidation`/`refreshActiveRuleIndex`）等显式入口设置 | Chrome 中把 `<style>.x{color:red}</style>` 放进 DOM 后 `.x` 立即匹配级联；这里 `<style>` 只是树里一个普通元素，它的文本内容**永远不会编译进 `ACTIVE_RULES`**（即便强行把 CSS 文本塞进 `textContent` 也不会被 `resolveComputedStyle` 读到，因为 `resolveComputedStyle` 只遍历 `rules` 即 `ACTIVE_RULES`/`candidateRulesForNode` `:3615-3620`）。同理动态 `<link rel="stylesheet">` 或运行时改样式表文本也不会自动进级联。【代码实证】9 款游戏源码动态 `createElement('style')`、innerHTML 内 `<style` 均为 **0**，故现网 9 款不踩此坑；桥的骨架白名单遇到 `<style>` 模板必须标记为「非直建模板」回退保守路径或 L3，并在安全巡检中监控动态 `<style>` 注入（一旦发现按阻断项处理或走受控规则重编译），绝不静默忽略样式失效 |
| **⑧ `<script>` 不执行，且无 raw-text 解析模式** | `parseFragment` 对 `<script>` 与任何普通标签一样走 `new UINode(tag)`（`:1179`）并压入栈（`:1197`），内部文本按普通 `source.indexOf('<', index)` 主循环解析（`:1126-1170`）；全 `compat/src` 无任何脚本执行器（`eval`/`new Function` 调用均为 0） | 需精确区分两点与 Chrome 的关系：第一，**HTML 规范本身规定通过 `innerHTML` 插入的 `<script>` 脚本不执行**，所以「不执行脚本」对 `innerHTML` 场景碰巧与 Chrome 一致（但与 `document.createElement('script')` + `appendChild` 在 Chrome 会执行不同——compat 的 `appendChild` 同样不执行动态 script，属于通用 script 执行缺口）。第二，`parseFragment` **没有 HTML raw-text 元素解析模式**：遇到 `<script>if (i<len) x()</script>` 时，`i<len` 中的 `<len` 满足 `:1170` `/^\s*([A-Za-z][\w:-]*)/`（`<` 后紧跟字母 `len`），会被当成一个 `<len>` 开标签解析并 `new UINode('len')` 推进栈（`:1177-1197`），直到遇到 `>` 或闭合标签才弹出，把脚本源码吞成假元素 DOM！Chrome 的 `innerHTML` 对 `<script>`/`<style>`/`textarea`/`title` 按 raw-text/RCDATA 规则把内部文本原样保留为单个 Text 节点（只认对应闭合标签），不会把 `i<len` 变成 `<len>` 元素。因此即便 script 不执行，其内部 DOM 结构与 `textContent` 读回也与 Chrome 不同。9 款 innerHTML 含 `<script` 实测为 0；桥的离线模板解析器对 `script/style/textarea/title` 必须实现 raw-text/RCDATA 扫描规则（只匹配对应 `</tag>` 闭合标签，不把内部 `<` 当开标签），遇到 `<script>` 模板默认标记回退保守处理且不执行脚本（与 Chrome `innerHTML` 一致） |
| **补充⑨ 属性名大小写与 `setAttribute` 属性键** | `parseHtmlAttributes`（`:1098-1107`）保留属性名原始大小写（`:1103` `const name = match[1]` 不 `.toLowerCase()`）；`parseFragment` 只特判小写 `id`/`class`/`style`/`src`（`:1180-1193`），其余键原样 `node.setAttribute(key, value)`（`:1194`），`setAttribute`（`:4728-4737`）`const key = String(name)` 不转小写写入 `this.attrs[key]` | HTML 命名空间下 Chrome 会把 HTML 标签与属性名统一小写（如 `<DIV CLASS="a" DATA-X="1">` 的 `class`/`data-x` 都是小写属性名）。现行代码遇到大写 `CLASS` 会走 `setAttribute('CLASS', ...)` 写进 `attrs.CLASS` 而 `className`/`_classes` 为空！游戏模板若全用小写 HTML（9 款模板主流是小写）不触发，但桥的离线模板解析器必须按 HTML 规则对标签名与属性名做 ASCII 小写归一（SVG 例外按 camelCase 调整表处理或 SVG 模板走保守回退——结合 `svg-markup.js` 的 SVG 支持，内联 SVG 子树建议标记走原解析/L3 专用路径而不混入普通 HTML 直建缓存） |

### 3.3 坑的根因归纳【估算/推断（设计判断）】

以上 9 点根因一致：`parseFragment` 是「字符串 → `new UINode` + 逐字段调 setter/`setAttribute`/`appendChild`」的**简易即时解析器**，同时承担了「HTML 文本解析」与「DOM 节点副作用执行」两件事，且解析层与 shim 创建入口（`document.createElement`）、样式规则注册（`ACTIVE_RULES`）、图片加载生命周期（`startImgLoad`）各自为政。这正是 audit 桥把它拆成两层的原因：

- **离线/模板层（纯数据、无 DOM 副作用）**：一次性把 HTML 模板解析成「骨架树计划 + 槽位描述 + 静态样式键/静态 `src` 表」，在纯数据阶段完成 HTML 实体解码、属性名小写化、`style` 引号/括号感知分割、`<script>`/`<style>`/`<textarea>`/`<title>` raw-text 扫描，**零 `UINode` 构造、零 `appendChild`、零 `startImgLoad`**。
- **实例层（真实 `UINode` 原地 reconcile / 批量挂载）**：只在真正需要新节点或更新变化槽位时才用 §5.2 工厂写 `UINode` 字段，图片 `src` 加载与 observer 记录、布局/绘制标脏统一在**挂载提交事务**一次完成。这样既绕开 `parseFragment` 的全部 setter 副作用与上述解析 bug，又保持真实 `UINode` 身份与 Chrome 等价语义。

---

## 4. innerHTML 桥方案

### 4.1 桥挂接位置与统一收口【设计规范】

桥在 compat 层挂接（不改 `games/*`），拦截所有把 HTML 字符串写入 DOM 的入口，统一进入同一个 `InnerHTMLBridge.apply(target, html, sourceKind)`：

1. **`UINode.prototype` 的 `innerHTML` setter**（现状 `tree.js:4461-4486`）：改为先进入桥分派；桥未命中白名单或主动放弃（遇到阻断模板/异常）时回退原 setter 逻辑。
2. **`insertAdjacentHTML(position, markup)`**（现状 `tree.js:4642-4648`）：**必须同步改造或拦截**，不能放任它新建临时 `div.innerHTML` 再 `insertBefore` 绕过目标桥。桥处理时以 `position` 计算出的真实目标父节点（`point.parent`，对应 `_adjacentPoint` 语义）与插入参考节点（`point.reference`）作为目标上下文与挂载位置参数，且解析上下文按 Chrome `insertAdjacentHTML` 规则考虑 `position`（如 `'beforebegin'`/`'afterend'` 的父上下文、`beforeend`/`afterbegin` 的目标上下文）。
3. **回退一致性**：无论命中 IR 桥还是回退原 v2 管线（L3），最终提交给 `TreeMutationObserver` 的结构/文本记录格式与标脏粒度必须等价（见 §4.6 与 §5.3），不能让「走了桥」和「走了原 setter」在同一游戏流程里产生两套互不兼容的 `obs.live` 视图。

### 4.2 桥键三元组：骨架指纹 + 目标 tag + 上下文指纹键【设计规范（吸收 preflight 已验证编码经验）】

命中缓存的键由三个分量组成，**全部从本次写入的 HTML 字符串与当前环境整数版本计算，绝不读取目标 `innerHTML` getter 拼键**（§3.2 ⑥）：

#### 分量一：骨架指纹（skeleton fingerprint，插值转占位符）

- 把模板 HTML 按「静态骨架部分 + 动态插值槽位」表示成**无碰撞的结构键**（编码借鉴 preflight 报告已 fuzz 验证的无碰撞方案：每段字符串用 `len + ':' + str + '|'` 长度前缀编码、节点扁平数组带 `parentIdx` 与节点类型标记 `O/C/T`，见 `.team/work/prebake/innerhtml-skeleton-preflight.md:25,32`）：
  - **入骨架的内容**：每个元素的标签名（HTML 归一小写）、`selfClosing`/void 属性（`VOID_TAGS` 表）、精确有序的**静态属性名序列**、静态属性值（非插值的完整静态属性值，如固定的 `class="card rarity-common"` 或纯静态部分）、静态文本片段、节点树父子/兄弟拓扑、以及**每个插值槽位的位置与槽位类型标记**（文本插值槽 `T`、属性值插值槽 `A(attrName)`、class 局部插值槽 `C`、布尔属性插值槽 `B`、内联 style 值插值槽 `S(prop)`）。
  - **不入骨架的内容（抽成槽位）**：每次写入会变的文本值、属性值中的动态插值段、动态 `class` 修饰段（如 `rarity-${rarity}` 中的 `${rarity}`）、`src` 动态值、`style` 动态数值。键里只记录槽位占位符序号（如 `S0`/`A1` 按预分配整数槽序号），**不把本次具体文本或属性值拼进骨架键**——因此卡面值、描述、圣水数、价格、卡名怎么变，同模板骨架键完全相同。
  - **为什么纯 class 骨架不整段入键**：若 `class="card rarity-${rarity}"` 把整串 `class` 值当静态属性入键，那么 22 种稀有度/选中态组合就会裂变成 22 个不同「骨架」，把覆盖率和缓存命中率打散（也违背组件 IR「非 tag 骨架模板 ID」精神）。所以 class 属性要拆成「静态类名集合骨架 + 动态类名槽位」，class 槽位值作为槽位数据在 reconcile 时 patch 到 `_classes`，不作为模板身份分裂键；对完全静态的 class 串才直接进骨架静态段。内联 `style` 同理拆静态声明骨架 + 动态属性值槽（动态 style 槽若是几何属性如 `width`，reconcile 时只把它标记为几何槽变化交 L2/L1 准入判定，不盲目原地文本 patch）。
- **插值边界安全闸（防对抗性输入穿骨架）**：预编译骨架把 `${...}` 视为「原子值槽」的前提是插入值不会改变周围标签/属性结构。因此运行期填槽前做快速字符预检（纯字符扫描，不解析整段 HTML）：
  - 文本槽值若含 `<` 或 `&`：含 `<` 会在 Chrome 中解析成子标签改变骨架结构，含 `&` 可能引入 HTML 实体（如用户传 `"&amp;"`）→ 该次写入标记为 **骨架外异形输入，回退完整 HTML 解析路径**（或桥的安全文本/实体规则解析慢路径），**严禁直接当纯文本写进 `_text` 充数**；
  - 双引号属性槽值若含 `"`（或单引号属性槽含 `'`）或反引号异常定界：同样可能突破属性引号注入新属性 → 回退完整属性解析慢路径，确保属性边界与 Chrome 一致；
  - 预检通过后，文本槽值直接作为已确定的文本字符串写入 `_text`（槽值本身不需再实体解码——因为模板里的静态实体已离线解码，槽值是游戏 JS 给出的运行时字符串原值，在 Chrome 中若不含 `<`/`&` 时就是原样成为文本字符！这一点与预检条件完全自洽）。

#### 分量二：目标 tag（以及位置模式）

- 键第二维为宿主标签 `target.tagName`（已是大写）加写入模式枚举（`innerHTML` 赋值为模式 0，`insertAdjacentHTML` 的 `beforebegin`/`afterbegin`/`beforeend`/`afterend` 为模式 1..4 或仅对内层模式缓存直建）。
- 原因：HTML 片段解析在不同目标标签上下文下的合法子标签与解析规则不同（典型 `<tr>`/`<td>` 在 `<table>`/`<tbody>` 与 `<div>` 下 Chrome 解析结果截然不同；ul 与 div 的 UA 默认样式/列表项上下文不同），把 `DIV.innerHTML` 解析出的子树缓存直接套到 `TBODY.innerHTML` 上会产生非法 DOM。键按目标 tag + 位置模式分桶，从结构上杜绝跨上下文串用。

#### 分量三：上下文指纹键（context fingerprint）

模板子树节点的计算样式、文本折行与结构选择器匹配依赖运行环境；上下文指纹由**一组预编码整数/位掩码元组**组成（不拼长 CSS 字符串，可打包成两个安全整数或短键字符串），包含：

| 上下文件维度 | 来源代码锚点 | 为什么必须入键 |
|---|---|---|
| 活动规则版本 `ACTIVE_RULES_VERSION` | `compat/src/ui/tree.js:1874,1881`（`refreshActiveRuleIndex` 递增） | 规则表/选择器桶改变（如桥或宿主热切换编译 CSS）时，预编译的「候选规则/命中规则 ID 列表」与共享 `_computed` 快照必须整体换版，不能跨规则版本复用 |
| 媒体环境版本（视口宽高/DPR + media 环境位） | `MEDIA_VIEWPORT`（`tree.js:1666`）、`mediaEnv`（`shim.js:599-604` 含 `reducedMotion`/`colorScheme`/`pointerCoarse`/`devicePixelRatio`）与 `ruleMediaMatches` | `@media` 条件命中随视口/DPR/`prefers-reduced-motion`/配色方案改变；变视口后模板内联预计算样式快照若不复核 media 会拿旧断点样式 |
| 容器查询环境版本（仅含 `@container` 候选规则的模板） | `rule.container` 匹配在 `resolveComputedStyle` 中 `:3618`（`containerRuleMatches`） | 带容器查询规则的组件槽样式取决于外层容器尺寸；模板所在容器实例的尺寸桶版本不同则样式槽值不同。对不含 `rule.container` 候选规则的模板，把容器维度固定为常量 0 跳过分桶（模板元数据预扫描标记） |
| 继承样式签名（字体/颜色/自定义属性链） | `INHERITED_PROPS`（`resolveComputedStyle` `tree.js:3609` 继承循环）、`parentComputed._vars`/`_inheritsColor`/`_currentColorRaw`（`tree.js:2841,3588-3594`） | 子组件从祖先继承 `font-family`/`font-size`/`color` 与 CSS 变量（如 `--character-accent`、`--rarity`）。上下文指纹取**宿主最近相关继承环境的签名/版本号**（与 §5.4 懒校验的 `inheritSig` 同一来源），宿主继承环境变了模板预计算样式表项重映射；纯静态骨架树结构本身不因颜色继承改变，但绑定的预计算 `_computed` 样式表索引必须随继承签名选桶 |
| 根字号 `rootPx` 与字体度量代次 `metricsRev` | `rootFontSizeOf`（`boot.js:1500` 附近）、`measure.getMetricsRev()`（`boot.js:1442`） | `em/rem` 折 px 与文本预烘度量/行高值依赖 `rootPx` 与字体度量代次；`metricsRev` 变时必须切到新的字体度量桶，不拿旧 advance 填新文本 |

键的存储与容量纪律：骨架模板对象用 `Map<骨架字符串键, TemplateRecord[]>`（或骨架整数哈希桶 + 完整字符串精确等值比对，绝不只用哈希整数防碰撞错配——preflight `:32` 同样要求「键直接以完整字符串作 Map key（无哈希截断碰撞问题）」，哈希只用于分桶索引，最终比完整字节/串）；每个 `TemplateRecord` 内部再按 `(targetTagMode, contextKey)` 分小桶（小 Map 或单层 Map 键元组编码），**每桶容量设上限**（如 256 条 LRU）防止动态插值污染或上下文爆炸导致内存无界增长；未命中超上限直接走桥的无缓存直建/保守解析，不驱逐热模板。模板 `TemplateRecord` 只存只读结构计划与槽位描述（含节点静态属性、槽位下标、预计算的候选样式键/规则 ID 引用、伪类依赖掩码 `pseudoPlanMask`、是否含 `<style>`/`<script>`/SVG 复杂/`<canvas>`/table 等回退标记），不存任何运行期 `UINode` 实例或可变 `_children` 引用。

### 4.3 键安全准入白名单（哪些模板才允许进桥快速路径）

为避免桥把复杂上下文模板「错配直写」，模板编译/预扫描时先算一个 `fastEligible` 位标志，满足以下全部条件才进骨架缓存快速路径：

1. 不含 `<style>` / `<script>` / `<link rel="stylesheet">`（§3.2 ⑦⑧）；
2. 不含内联 `<canvas>`（避免 `new UINode` 与 `createCanvasNode` 类型分叉——若含 `<canvas>` 走专用 canvas 节点工厂慢路径，不进通用缓存直写）、不含 `<svg>` 复杂命名空间子树（内联 SVG 已有 `svg-markup.js` 与类名 fill 注入专用链路，回退原管线更稳；**例外**：离线已注册的固定常量图标 SVG 可按 §8.5 资产化为图片槽 `image` 槽位或受控静态片段，不再视为未注册 `<svg>` 子树，见 §8.5）；
3. 不含 `<table>`/`<thead>`/`<tbody>`/`<tr>`/`<td>` 等 UA table 内部结构（boxhead `#score-table` 的 `<table>` 本身在静态 HTML 而非 innerHTML，但其他 innerHTML 若含 table 内部标签直接保守回退，防 foster parenting/table 布局差异）；
4. 选择器预扫描：模板相关候选规则（按模板静态 tag/静态 class/静态 id/静态属性名预匹配出的规则子集）不含依赖全树复杂上下文的危险结构伪类（`:has(`、`+`、`~`——9 款实测本就 0，出现即标记 `fastEligible=false` 或仍允许 reconcile 但标脏范围按全结构规则保守处理）；含 `:nth-child`/`:last-child` 等序位规则的模板**允许进 reconcile，但兄弟增删时必须按结构伪类规则标脏受影响兄弟**（不能漏 `:last-child` 状态翻转）；
5. 内联样式分割经引号/括号感知解析后无无法识别的残缺声明；文本与属性实体解码后模板静态部分确定。

不满足任一项时不报 `pageerror`，**静默回退到现有原 `innerHTML` setter / 原 v2 管线（L3）**并记录 `bridgeRejectReason` 整数枚举计数（供遥测归因），保证安全底线。

### 4.4 同模板 keyed reconcile：保 UINode 身份 / 闭包监听 / dataset【设计规范（含闭包语义防护）】

#### 4.4.1 配对键（不用动态文本做 key，不拼全树长串）

- 模板离线编译时为模板中**每个元素/文本节点位置**预分配常量整数 `templateNodeIndex`（0, 1, 2, ...）。对同一父节点下重复出现的同构兄弟（例如 `stats.map` 生成的多个 `div.detail-stat`，`games/clash-royale/src/main.ts:374`），节点的 reconcile 键为 **`(parentTemplateNodeIndex, templateNodeIndex, occurrenceIndexAmongSameTemplateSiblings)`**——即「父模板位置 + 本节点在模板中的位置 ID + 它在同父兄弟中作为第几个同模板节点出现」。
- 这样生成的 key 是**小整数元组**（可编码成单个整数键 `(a * K1 + b) * K2 + c` 在安全整数范围内，或用预分配的二维桶表直接按 `templateNodeIndex` 分桶后数组下标配对，**零字符串拼接**！），满足「O(变更槽数)」与「不拼全树签名/长 key」纪律（对比被否决的 Phase 1 子树 canonical 长串，`docs/ARCHITECTURE-AND-VISION.md:107`）。
- **严禁**把动态 `textContent`、动态价格数字或动态 `cardId` 的值本身编码进节点配对 key（数字 `3`→`4` 是内容更新不是节点身份变化）；只有当静态属性如静态 `data-key="..."` 字面量在模板中显式固定时才作为额外稳定属性区分，否则统一靠 `templateNodeIndex + occurrenceIndex`（当业务列表顺序本身重排且静态 key 缺失时，按位次配对旧节点 patch 新值是标准 reconcile 语义，文本/class/src/dataset 全部 patch 到该位次新值，结果与 Chrome 新渲染该位次内容的可见结果一致，但身份保留）——**注意位次配对的适用边界**：若业务列表重排后游戏依赖子节点上的旧闭包捕获旧 `card`，位次复用子节点会把旧闭包留在错误卡片上！所以下面 4.4.3 的监听器规则明确规定：位次复用只适用于**无业务闭包监听器**的纯展示子树；有业务闭包且闭包捕获动态变量的节点集合不做跨位次身份保留（见下）。

#### 4.4.2 原地 patch 保身份、dataset 与无差异零写入

对配对成功且允许复用的旧 `UINode` `old` 与模板新节点计划 `plan`：

1. **tag 一致才允许复用**：`old.tagName === plan.tagUpper` 且非文本/文本类型一致（文本节点 `nodeType === 3` 配文本节点）；tag 不同则新建替换（Chrome 中不同 tag 也不可能复用同一 DOM 元素对象）。
2. **`dataset` 原地 patch**：`dataset` 的值本来就存在 `node.attrs['data-*']` 里（`tree.js:4312` 读 `node.attrs`、`:4316` `set` 调 `node.setAttribute('data-...')`），因此**只要 `UINode` 身份保留，`el.dataset` 读写器、`el.dataset.foo` 读取与 `[data-*]` 属性天然连续**，无需另建 dataset 表；patch 时对比目标属性集合，**只增/改/删真正变化的属性**（同值属性按 §6.3.2 写宿主存储并保持短路契约；删除 `data-*` 用修复后的 `removeAttribute` 或补全 `deleteProperty` 路径，绝不残留旧 `data-*`）。
3. **`class`/`id`/`attrs`/`style` patch 无差异不写**：
   - `class`：按目标 `_classes` 集合与现有 `old._classes` 求差，只把新增/删除的类名交给修复后的批量类变更接口（§6.4 按解析后受影响属性判脏），完全相同则**不动 `_classes`、不递增 `QUERY_CACHE_VERSION`、不清 `_computed`**；
   - `id`：目标 id 与 `old._id` 相同则不写（`set id` 本身已有 `:4095` 同值早退，直写 path 也要保持同值不写）；
   - 普通 `attrs`：仅值变化的属性更新 `old.attrs[key]` 并按该属性名预计算的依赖标记做精确脏收敛（不再对所有属性一律 `markDirty('layout')`）；
   - `style` 静态部分：未变键不写；动态 style 槽只把变化的键值写入 `old.style._values`（或合并调用一次批量样式提交接口），并调用 `noteInlineCssVarUsage` 维护变量依赖（若值含 `var(`），统一标一次节点级样式脏而非每键一次递归清 `_computed`。
4. **文本节点原地写 `_text`**：配对的 `#text` 节点文本值未变则完全不写；变化时写 `old._text = newText`（或调同宽文本 `textContent` 快路径的等价内部接口），并仅在有 `:empty`/首字等依赖（模板 `pseudoPlanMask` 标记）时触发对应 `TEXT_CONTENT_INVALIDATES_COMPUTED` 失效（`tree.js:2338`），普通数字变化不整棵子树清样式。

#### 4.4.3 闭包监听器保护：为什么不能盲目保留「子孙上的旧业务闭包」，以及怎么做才真正等价

这是本方案最容易踩出 P0 行为 bug 的地方，必须按 Chrome Oracle 语义精确处理【代码实证 + 设计规范】：

- **代码事实**：
  - Chrome 中 `host.innerHTML = html` 会**销毁 `host` 的全部旧子节点并新建节点**；宿主 `host` **自身的** `addEventListener` 监听器不受影响，但 **`host` 内部旧子孙节点上的监听器随旧节点一起消失**。
  - 皇战 `cardElement`（`games/clash-royale/src/main.ts:428-450`）实证：`btn` 是外层 `document.createElement('button')` 创建的（`:429`），`btn.innerHTML`（`:441-448`）只写内部 `<span class="cost">`、`<span class="rarity">`、`<span class="art"><img/></span>`、`<span class="lvl">`、`<span class="name">` 这 6 个内层元素（非 hand 模式），内层节点没有任何 `addEventListener`；而游戏的监听器（如 `games/clash-royale/src/main.ts:258-265` 的 `mouseenter`/`focus`）绑在 **`cardElement` 返回的宿主 `btn` 上**，且闭包捕获了本次循环的局部变量 `card`（`detailCardId = card.id; renderCardDetail(card)`）。
  - 反过来，`dispatchEvent` 的监听器存储在 `node._listeners`（`Map<type, Set<record>>`，`tree.js:4003,4848-4851`），如果原地复用了一个已有业务闭包 `fn_old(cardA)` 的 `UINode` 同时没删它，随后游戏或外部代码又给它 `addEventListener(fn_new(cardB))`：虽然 `Set` 存的是不同 `record` 对象（`:4850-4851`），两个闭包**都会被执行**（同一点击触发两次，先跑旧 `cardA` 逻辑再跑新 `cardB` 逻辑）——直接破坏 Chrome 行为！

- **因此「保 UINode 身份 / 闭包监听 / dataset」在本桥中精确分解为三条不互相矛盾的保证**：

  1. **保宿主 `this` 的 `UINode` 身份与它自身的全部闭包监听器**（`this` 不在 `innerHTML` 替换范围内）：桥永远不替换宿主 `this` 对象，`this._listeners` 里的监听器一个不动。这同时完整保留了 `cardElement` 里绑在 `btn` 上的最新闭包（当游戏外层新建 `btn` 时 `btn` 本来就是新的；当游戏复用外层 `btn` 写 `btn.innerHTML` 时，`btn` 上的监听器按 Chrome 语义原样保留）。此外桥内部的容器级辅助监听若在 `this` 上只注册一次并做幂等守卫，绝不随多次写叠加。
  2. **对宿主内部子孙节点：只有「纯展示、无业务闭包监听」的节点才原地复用 `UINode` 保身份与 `dataset`**：
     - 准入条件（同时满足）：① 模板预扫描标记该子孙节点位置为非交互纯展示节点（无 `<button>`/`<a>`/`<input>`/`<select>`/`<textarea>`、无 `data-action` 等交互属性模板标记）；② 运行期检查旧节点 `old._listeners.size === 0`（或其中仅有桥自己注册的内部标记位监听，且桥监听只绑一次不重复绑）且 `old['onclick']` 等所有 `on*` 属性处理器均非函数（对照 `events.js:150-155` `hasOwnEventHandler` 检查法），且无未反射到 `attrs` 的易失表单状态；
     - 满足这两条时，该子孙节点上没有业务闭包可丢，保留它的 `UINode` 身份、内部桥代理监听与 `dataset`（patch 到最新值），把文本/class/src 槽 patch 到最新内容——既享受身份/引用缓存保留，又与 Chrome 最终渲染 DOM 完全一致（Chrome 新建的子孙节点本来也就没有业务监听器）。
     - **一旦某子孙节点不满足上述条件（带有业务监听器或属于交互控件）**：**按 Chrome `innerHTML` 语义处理节点身份与监听器**——不做跨位次盲目保留旧业务闭包：若本次为同模板全量替换写入，对含业务监听器的子树位置按原语义替换为新节点实例（不携带旧业务闭包），或采用「只复用无监听器的外层壳、对其有监听器的内部子子树换新节点」的细粒度策略。这样保证：旧闭包捕获过期变量的问题绝不会发生，旧闭包与新闭包叠加双触发的问题也绝不会发生。替换子树时正确断开旧子树的 `parentElement` 与旧 `_children` 引用（但不调用逐节点 `removeChild` 风暴，见 §5.3 批量挂载协议）。
  3. **对「同帧多次写合并」窗口内产生的最终代节点：完整保留最终代 `UINode` 身份、闭包监听器与 `dataset`**（见 §4.5）。因为合并窗口内的中间态节点从未逃逸给外部代码，丢弃第一遍中间节点上的监听器、保留最后一次写入挂载的带监听器节点，最终结果与「只执行最后一次写入」在 Chrome 中完全等价。

- **验收要求（用 Oracle 兜底）**：桥上线必须跑「监听器计数对拍」夹具：同一游戏流程在 `native`（Chrome）与 `irVariant` 中记录每次点击触发的业务 handler 次数（通过业务可观测结果如卡组增删计数、音量播放次数、`game.selectCard` 效果判定，不改游戏源码时用 UI 状态/事件结果断言）——确保没有任何一次点击因残留旧闭包而执行 2 次、或因误删闭包而执行 0 次。P0 行为对拍 100% 通过是硬门。

### 4.5 同帧多次写合并与「严禁跨几何读 / focus 边界」铁律

#### 4.5.1 皇战 `openDeck` 连调两次 `renderDeck` 建 568 元素的精确实证

【代码实证（游戏源码 + 团队只读运行时探针互证）】：

- **游戏调用链**（`games/clash-royale/src/main.ts`，HEAD `e75e363`）：
  - 主菜单 `[data-action="play"]` 或 `.deck-preview[data-action="deck"]` 点击处理调 `openDeck()`（`games/clash-royale/src/main.ts:747-748`）；
  - `openDeck()`（`:242-245`）同步执行 `renderDeck();`（`:243`）后立刻 `showScreen('deck');`（`:244`）；
  - `showScreen`（`:218-240`）在 `else if (name === 'deck')` 分支于 **`:229-230`** 再次调用 `renderDeck();`。
- **每遍 `renderDeck`（`:248-324`）做什么**：
  - `deckSlots.innerHTML = ''`（`:250`）→ 8 槽循环：8 个非空槽各 `cardElement` 新建 `<button>`（`:255`）并 `deckSlots.appendChild(el)`（`:266`）→ `deckSlots` 最终 8 顶层按钮 + 48 内层 = **56 个元素**；
  - `cardCollection.innerHTML = ''`（`:277`）→ 22 张可见卡（`CARDS` 实测 22 张，`games/clash-royale/src/core/cards.ts:64` 数组、`cardFilter` 默认 `'all'` `games/clash-royale/src/main.ts:134`）各 `cardElement` 新建 `<button>` 并 append（`:280-291`）→ 22 顶层按钮 + 132 内层 = **154 个元素**（`deckSlots` 56 + `cardCollection` 154 = **210**，与运行时探针实测 `dsAll=56, ccAll=154` 完全吻合）；
  - `presetList.innerHTML = ''`（`:299`）→ `DECK_PRESETS` 5 项（`games/clash-royale/src/core/cards.ts:224`）每项新建 `button` + `btn.innerHTML = <b>...</b><small>...</small>`（`games/clash-royale/src/main.ts:301-310`）→ 5 按钮 + 10 内层 = **15 个元素**；
  - 末尾 `renderCardDetail(detail)`（`:320-321` → `:379-382`）执行 `cardDetail.innerHTML = cardDetailMarkup(card)`，以及 `renderTitleDeck()`（`:322` → `:196-214`）执行 `titleDeckPreview.innerHTML = ''`（`:199`）+ 8 个 `slot = document.createElement('span')`（`:202`）+ 8 次 `slot.innerHTML = <img...><i>...</i>`（`:212`）→ 8 个 `span` + 16 内层 = **24 个元素**。
  - `cardDetailMarkup`（`:343-377`）元素数 = 11 个固定标签 + 每条 stat 3 个标签（`div.detail-stat` + `span` + `b`，`:374`）。按 `games/clash-royale/src/core/cards.ts` 各卡字段计算（仅 `games/clash-royale` 有该卡牌数据文件 `src/core/cards.ts`，其余 8 款无此文件）：6 张多单位 troop（`skeletons`/`goblins`/`archers`/`barbarians`/`skeleton-army`/`minions`，含 `CARDS[0]` `skeletons`）有 **8 条 stats** → 详情 **35** 元素；默认 `knight`（`DEFAULT_DECK[0]`）有 **7 条 stats** → 详情 **32** 元素（32 与 B4 preflight 实测 `cardDetailMarkup` 样本 `32el` 完全一致，`innerhtml-skeleton-preflight.md:79`）。
  - **因此每遍新建元素总数 = 56 + 154 + 15 + 24 + (35 或 32) = 284（8-stat 详情卡）或 281（knight 详情卡）**；`openDeck` 一遍点击连调两次 `renderDeck`，合计新建元素 = **284 × 2 = 568**（8-stat 详情卡口径，正是任务书引用的 568 实证）或 562（默认 `knight` 详情口径）。两种数字关系与差异来源在此写明，杜绝口径含糊。
- **按创建通道拆解 568（关键边界，防把外层按钮算到 innerHTML 头上）**：
  - 外层 `document.createElement` 新建元素：每遍 8 个 slot `button` + 22 个收藏 `button` + 5 个 preset `button` + 8 个标题预览 `span` = **43 个/遍**，两遍 = **86 个外层元素**——与运行时探针实测「显式 `document.createElement` 计数为 **86 次/窗**」（`.team/work/render/switch-peak-cause-probe.md:192`）**精确相等**！
  - `innerHTML` 内部解析产生的新建元素：每遍 `48 + 132 + 10 + 16 + 35 = 241` 个（8-stat 详情），两遍 = **482 个内层元素**（knight 口径则为 476）；`482 + 86 = 568`。
  - 探针同时实测（`switch-peak-cause-probe.md:177-191`）：切卡组前后 30 个顶层卡/槽 `UINode` 对象引用存活 **0（100% 换新）**，210 个卡格后代元素也全部换新；按 `cardId` 配对后 `className`/`textContent`/内联样式 **30/30（100%）完全相同**；每次 `openDeck` 同步产生 **96 次 `innerHTML` setter 写入**（`cardElement` 内 60 + `renderDeck` 直写 16 + `renderTitleDeck` 18 + `renderCardDetail` 2 = `60+16+18+2=96`），单次 DOM 重建非正式耗时约 21.7–35.5ms。这 96 次写中，绝大多是写入了**内容完全相同的骨架**却全部拆旧建新。

#### 4.5.2 压缩分两层：keyed reconcile（主力、每次写生效）+ 同帧多次写合并（有严格边界）

- **层 1：同模板 keyed reconcile 压缩内层 482 元素新建（不依赖跨函数合并，默认主力）**：
  - 对每次 `innerHTML` 写入（96 次/切），命中骨架三元组键后用 §4.4 的 keyed reconcile 替代 `this.textContent = ''` 全拆全建：第二遍 `renderDeck` 写 241 个内层元素时，模板结构与 6 子元素骨架完全相同，纯展示 `span`/`img` 配对成功原地 patch，仅更新变化的文本槽（`text`/`_text`）与未变的 `src` 跳过，未变 `class` 跳过——**第二遍纯展示内层节点的新建 `UINode` 数可压到接近 0（理论上限为 0 个元素新建，只改文本值），把对应内层 `appendChild` 副作用与批量重建一并省掉**。
  - 压缩边界诚实声明：`innerHTML` 桥**只能直接压掉 `innerHTML` 内层的 482 个元素的新建/解析开销**；外层 **86 个 `createElement` 元素（含 60 个卡片 `button` 新建与闭包绑定）由游戏外层 `document.createElement`/`appendChild` 代码产生**，不在 `innerHTML` setter 里，本桥**不冒充消除了这 86 个外层元素创建**（外层创建与闭包组装是 M0a 轻量收缩路线「通用实例合批 + 属性脏收敛」或外层 DOM 创建缓存的课题，且受闭包捕获 `card` 语义约束不能乱保留第一遍外层按钮）。同理，即使内层 UINode 新建减少，外层 `appendChild(el)` 若把已存在的 `el` 换进新容器，其布局/结构记录按真实变化提交（见 §5.3）。
  - 预期幅度【估算/推断】：内层节点新建数在典型回切同构场景减少 **50% 左右（只减第二遍重复新建部分）至更高（若单宿主同模板内层全部原地 patch）**；具体毫秒收益必须按 M1 冷挂载峰值 `frameMs ≤ 20ms` 门实测验证，不能直接把 preflight 裸 `parseFragment` 微基准外推成切屏收益（preflight 已实证原 setter 骨架无收益而直写省的是节点构造/副作用，`innerhtml-skeleton-preflight.md:15,17`）。

- **层 2：同帧多次写合并（Coalescing）——只在安全同步窗口内合并，严禁跨几何读或 `focus` 边界**：
  - **「同帧」精确含义**：指**同一个同步 JS 任务（macrotask）内、游戏代码无法观察到中间 DOM 状态的连续同步执行段**。绝不是跨过 microtask（`Promise.then`）、宏任务（`setTimeout`）、rAF 回调或事件派发回调去合并——一旦同步栈退出，Chrome 的 microtask/事件监听/rAF 回调会读到当时的 DOM（虽然 Chrome 把 `innerHTML` 布局推迟到几何读时，但 DOM 查询与事件状态是同步可见的），所以**任何异步边界、microtask checkpoint 前都必须把暂存合并事务 flush 到真实 DOM 树**。
  - **合并方式**：对同一宿主 `this` 在未越界期间的连续多次写入（如连续 `host.innerHTML = A; host.innerHTML = B;`，或 `host.innerHTML = ''` 后的离屏暂存组装段），桥先不立即把 `A` 对应的中间子树正式链接进已连接 DOM 并触发全量失效，而是把最新一次写入暂存在该宿主的 `pendingWrite` 记录里；在窗口结束时（正常同步段结束或遇到下列 barrier）只把**最终一次写入结果**一次性提交到 `this._children`、observer 记录（按最终新旧子集发聚合 `remove`/`rebuild`/`text` 记录，格式与 `tree.js:4481-4485` 一致）与标脏集合。**关键安全规则**：如果暂存的是「未挂入 `_children` 的离屏中间子树」，那它在暂存期间**不能被游戏 `this.children`/`firstChild`/`querySelector` 读到而不出现**——因此只有当桥能证明该暂存子树是**游戏同步代码内不可见的离屏构建片段**（例如 `innerHTML` 赋值内部解析阶段本身的暂存、或桥明确接管且对 DOM 读接口透明的 pending 视图）时才允许延迟挂接；**一旦游戏对宿主有任何读取子节点/DOM 查询的 API，必须立刻把 pendingWrite flush 进 `_children` 后再执行读取**，保证游戏看到的 DOM 与 Chrome 同步语义一字不差。最稳妥、语义最透明的 P0 默认实现是：**`innerHTML` setter 本身保持同步即时更新 `_children`（不做跨语句延迟挂接）**，「同帧多次写合并」作用于**副作用与记录合并层**——即同一同步段内对同一宿主的多次 `innerHTML` 写在 `_children` 上保持同步正确，但把昂贵的「子树作废/observer 多次 rebuild 批次/级联重算」合并为帧末或 barrier 前的一次提交（桥记录每宿主本同步段内最终净结构变更，中间态子树的 `remove`/`insert` 记录相互抵消不推给 observer）。这样**既不改变任何同步 DOM 可见性语义**，又消除了中间态重建触发的下游布局/observer/级联副作用。
  - **合并严格屏障（Barrier）——遇到下列任一项必须立即 flush/提交当前净变更并重置合并窗口，严禁跨过边界合并**：
    1. **几何读屏障**：任何会读取几何/强制布局的属性或方法调用——`getBoundingClientRect()`（`tree.js:5020`）、`getClientRects()`（`:5036`）、`offsetWidth`/`offsetHeight`（`:4220-4221`）、`clientWidth`/`clientHeight`（`:4202,4211`）、`clientLeft`/`clientTop`（`:4218-4219`）、`scrollWidth`/`scrollHeight`/`scrollTop`/`scrollLeft`（`:4227,4237,4246,4250`）、`elementFromPoint`（`shim.js:757`）以及 `focus({preventScroll:false})` 等浏览器会滚动的行为。特别是游戏内实证的 **11 处 `void ...offsetWidth` 强排重启**（全列表已在 `04-LAYOUT-AND-TEXT-PIPELINE.md` §3.1 列出：`games/clash-royale/src/main.ts:714`、`games/brick-breaker/src/main.ts:493,510`、`games/crossy-road/src/main.ts:253` 与 `games/crossy-road/src/sound-test.ts:108,141`、`games/fruit-ninja/src/main.ts:255,319`、`games/random-dice/src/ui/hud.ts:270`、`games/boxhead/ui/hud.js:49,190`；任务书旧口径「9 处」漏了 `games/boxhead/ui/hud.js` 两处，另 `games/random-dice/src/ui/hud.ts:348,350` 两处条件真值读 `offsetWidth` 同样强制 `flushLayout`）——它们读 `offsetWidth` 就是为了拿到刚写 DOM 后的真实几何并重启 CSS 动画，若桥跨过它们合并后面的写，会改变游戏刻意制造的动画关键帧状态或读回旧值。实现上在桥事务激活期给这些几何 getter 挂上轻量 `bridgeBarrierFlush()` 钩子（若宿主树不在 pending 合并集合内 O(1) 返回，只有命中未提交宿主才 flush）。
    2. **`focus` / `blur` 与焦点边界屏障**：`focus()`（`tree.js:4994-5008`）同步派发 `blur` 给旧焦点（`:4997` 调 `focusedNode.blur()`）并同步派发 `focus` 事件（`:5007`），而游戏在 `focus`/`blur` 监听器里会改 DOM（如 `games/clash-royale/src/main.ts:262-265` 的 `focus` 监听同步执行 `detailCardId = card.id; renderCardDetail(card);` 改写 `cardDetail.innerHTML`）。因此**任何 `focus()`、`blur()`、`activeElement` 变更、Tab 导航或焦点伪类相关 flush 前，必须先完整提交合并窗口内的所有 DOM 结构变更**；也严禁把 `focus()` 之前的 `innerHTML` 写与 `focus()` 之后的写合并成一次原子写，否则 `blur`/`focus` 事件触发顺序与监听器读到的 DOM 全错。
    3. **外部可观测回调屏障**：同步事件派发（`dispatchEvent`/`emit`/原生 input `input`/`change` 序列 `tree.js:4955-4956`）、外部 `MutationObserver` 回调触发点、游戏调用未知外部函数前无法确认不读 DOM 的扩展点（P0 默认把同步 `dispatchEvent` 一律设为 barrier，宁可少合并也绝不改变事件观察到的 DOM 时序）。
    4. **DOM 查询/引用外逃屏障（P0 保守口径）**：任何在文档 root 树范围内执行且作用域与 pending 净变更子树存在祖先/包含交集的 `querySelector`/`querySelectorAll`/`getElementById`（以及 `querySelector` 返回子节点被保存引用的情况，无法静态证明未逃逸时按外逃处理 flush），P0 默认触发 barrier flush；只有桥能通过预计算证明查询作用域与未提交合并子树**完全不相交**时才允许不中断合并（作为后续增强项，标【估算/推断】，需等价对拍验证）。
  - **对 `openDeck` 双 `renderDeck` 的合并结论（诚实区分已证与待验）**：【代码实证】两次 `renderDeck` 之间隔着 `showScreen` 的 `body.classList.toggle`/`el.hidden` 写（`games/clash-royale/src/main.ts:220-223`）以及 `cardFilters.querySelectorAll('button')`（`:293`，作用在筛选条容器而非卡列表）——若 P0 保守把 root 级查询或类变更一律设为 barrier，则两次 `renderDeck` 之间会被 barrier 分开，**不跨 `openDeck` 全程合并**；此时对 568 元素的压缩仍由层 1（每次 `innerHTML` 内的同模板 keyed reconcile 原地 patch 纯展示内层）稳定提供。只有在实现并验证了「查询作用域不相交证明 + `hidden` 切换不触发布局中间态读取」的增强版后，才可能进一步合并两次 `renderDeck` 之间的第一遍 DOM 中间态，预期额外压缩比例与闭包影响均标【未证实待验】，留 M1 用 Chrome 双跑对拍裁决，不在文档里承诺必合并。

### 4.6 批量记录与 L3 兼容提交语义

桥在提交 keyed reconcile 结果到 `TreeMutationObserver` 时遵守与 `innerHTML` 原 setter 等价的红线（吸收 `innerhtml-skeleton-preflight.md:126-128` 已验证原则，并对齐 `tree.js:4481-4485`）：

- 默认 observer 修复路径（`observerOverflowFixDisabled()` 与 `treeMutationDisabled()` 均不为 true）：
  - 批量挂载/替换过程在 `TREE_MUTATION_SUSPEND` 内直链（见 §5.3），不在循环内触发逐节点细粒度 `pushTreeMutation`；
  - 事务结束后对被替换掉的旧顶层子树逐个推 `structure` + `op:'remove'`（保留原 setter 中仅对元素子节点 `nodeType !== 3` 收进 `previous` 的口径 `tree.js:4471-4472`，文本清理由 `text` 记录覆盖），然后对目标宿主推**一次** `pushTreeMutation('structure', this, { parent: this, child: null, op: 'rebuild' })`（`tree.js:4484` 同构）与一次 `pushTreeMutation('text', this, { scope: 'self' })`（`:4485`）——**注意**：若 keyed reconcile 实际上只改了文字、DOM 子树结构（子节点 `UINode` 身份序列）完全没变，则**不应发 `structure/rebuild` 而只发 `text` 记录**（按 `rust-backend.js:2215-2223` `record.kind === 'text'` 走 `addShallow(target)` 而非 `structure` 分支触发结构重建），这样能真正保住 `obs.live`、NodeId 与增量 layout `SetText` 路径！对「结构未变只文本变」与「结构变了」两种结果分别发最小等价记录：
    - **节点身份序列未变、仅文本/属性/style patch**：发对应的 `text`（`kind:'text'`）与 `style`（`kind:'style'`，带正确 `scope`）记录，**绝不发 `structure/rebuild`**——否则 `rust-backend.js` 会把父节点下全部子节点走 `buildDeep` 重新建 entry，白白丢失 keyed reconcile 保留身份的成果。这是桥与 observer 配合最重要的一条接口契约！
    - **确有子节点增删/替换（结构序列变化）**：推必要的顶层增删 `structure` 记录（或按父级 `rebuild` 聚合，与 observer 后端处理 `structure` 记录的方式 `rust-backend.js:2247-2273` 对齐：`structure` 记录进 `addStructureParent(recParent)`，会触发对父下未覆盖新子节点的 `buildDeep` 与新父 `buildShallow`）。验证要求：L2 复用节点在 Rust 内核里的 `NodeId` 保持不变（`obs.live` 中 key 映射稳定，见 `rust-backend.js:1916-1924` `keyOf` WeakMap 以 `UINode` 对象为键给 `'k'+id`——**保 `UINode` 对象引用不变就保住了 `keyOf` 缓存键与内核 `path`/NodeId 稳定**！这是保 `UINode` 身份在布局层的直接红利：`keyOf` 在 `tree.js`/backend 里用 `obs.keys: WeakMap`（`rust-backend.js:1905,1916-1923`）按 UINode 对象映射 `'k1','k2'...` 键，`buildRequest` 以此作为节点 `path` 稳定键。保留 UINode 身份 → `keyOf` 键不变 → LK2 NodeId 不变 → 只发 `SetText`/`SetStyle` 而非 Remove+Insert！）。把这条因果链写进文档，评审能清楚看到「保 `UINode` 身份」如何一路传导到「内核 NodeId 不变、只走文本/样式增量」。

### 4.7 图片 `src` 加载 / `complete` / `naturalWidth` 等价副作用与相对路径口径

keyed reconcile 与懒实例化必须精确保留以下图片语义【代码实证 + 设计规范】：

1. **复用 `c8b2f04` 的 `#206` 图片读回机制**：`startImgLoad(node, url, force)`（`tree.js:3873-3915`）、`IMG_READBACK_STATE` 状态（经 `imgStateOf`）、`complete`（`:4033-4037`）、`naturalWidth`（`:4038-4042`）、`naturalHeight`（`:4043-4047`）、`currentSrc`（`:4048-4052`）以及 `sharedImgLoadPromise` 缓存。异步结果回来在微任务里更新 `complete=true`、`naturalWidth/Height` 并 `node.dispatchEvent({ type: 'load', bubbles: false })`（`:3905`），失败则 `complete=true`、`naturalWidth=0` 并派发 `'error'`（`:3908-3912`）；`loadSeq` 保证旧响应不覆盖新 `src`、不重复派发事件（`:3877-3878,3892`）。
2. **同值 `src` 不重复触发加载，真变才触发**：
   - 现状 `src` setter（`tree.js:4025-4032`）没有同值判断：`this.attrs.src = ...` 后每次都调 `startImgLoad(this, this.attrs.src)`（默认 `force=true`），`setAttribute('src', v)`（`:4746`）同样每次默认 `force=true` 调 `startImgLoad` —— 导致 `startImgLoad` 每次都把 `complete=false/naturalWidth=0` 重置（`:3879-3881`）并重新跑 Promise 链重发 `load`！（对比 `hydrateImgLoadsUnder` `:3926` 用 `startImgLoad(node, src, false)` 传了 `force=false` 检查 `st.loadingSrc === url`，说明代码已有 `force=false` 幂等机制只是 setter 没传。）
   - 桥的 `src` patch 规则（仅桥内部 reconcile/直建同步路径）：目标 `src` 值与 `old.attrs.src`（含原样字符串相等比较）**相同**时：完全不写 `attrs.src`、不调 `startImgLoad`、不 `markDirty('layout')`（ intrinsic 尺寸没变），保留现有 `complete`/`naturalWidth`/`currentSrc` 与已派发的加载状态——此「不写」只适用于桥内部同步（游戏未执行赋值语句），游戏显式经受守卫的 `setAttribute('src', ...)`/`img.src` 同值写入按 §6.3.2 写 `attrs.src` 存储但 `reloaded:false`；目标 `src` **不同**（或节点是新建且尚未初始化加载）时：写 `attrs.src` 并在正确的挂载提交点调用 `startImgLoad(node, src, true)`（同时标图片自身 layout 脏， intrinsic size 更新）。桥的 `set src`/`setAttribute` 通用层同值短路规范见 §6.3（注意通用层修改也要以 Chrome 对拍验证——Chrome 中给 `img.src` 赋完全相同字符串本身也会重新触发图片更新算法，而对 `innerHTML` 同模板 reconcile 来说，**DOM 属性本身没变是桥内部优化没有真实赋值**，所以桥跳过对未变 `attrs.src` 的重写是等价于「没有改动属性」，不会漏掉游戏显式写 `img.src` 的行为；游戏自己显式写 `img.src = 同值` 是否短路在 §6.3 按 Chrome 实测口径处理并如实说明——这样既保证 reconcile 内部幂等，又不改变游戏显式赋值的契约）。
3. **相对路径原样口径**：
   - `attrs.src` 与 `img.src` getter 始终保留**写入时的原始字符串**（`tree.js:4024` `get src() { return this.attrs.src || ''; }`，`set src` `:4026` `String(value)`，属性 `src` 存 `attrs.src`）。桥**绝不**把相对路径如 `assets/models/icons/unit_knight.png` 转换成 `http://...` 绝对 URL 存进 `attrs.src`。
   - 原因：① `getAttribute('src')`/`[src="..."]` 选择器匹配和读回一致性（`tree.js:4751` `getAttribute` 直接返回 `this.attrs[name]`）；② wx/小游戏平台相对路径资源解析依赖原包路径：`scene.js` 的 `textureForImage`（`src/page/scene.js:256-269`）使用 `globalThis.__typoraResolveImageSrc` 把包内相对路径解析为平台可读 data URI，`shim.js:324-326` 的 `platform.loadImage(url)` 也直接拿原样 `url`；若桥把 `src` 改成绝对 HTTP URL，wx 分包 FS 加载可能直接失败（AGENTS/文档已记录 wx 对分包相对路径只认包内路径/data URL 的坑，`scene.js:267-268` 注释）。
   - 图片真实像素纹理由渲染层 `scene.js` 的 `imageCache`（按 `src` 字符串键 `:257-260`）加载，桥的 DOM 侧 `startImgLoad`（供 `complete`/`naturalWidth` 与 `load` 事件）与渲染侧纹理解码共享 `platform.loadImage`/`Image` 缓存，桥不得在 reconcile 时另起一套重复网络加载通道。
   - `startImgLoad` 若 `uiImgLoadBridge` 尚未注入（`:3874` `if (!uiImgLoadBridge) return;`）：shim 安装时 `installDomShim` 会注入 bridge 并对已存在静态 `<img>` 调 `hydrateImgLoadsUnder(root)`（`shim.js:322-327`）；桥在 boot 期挂载的模板图片由同一 `hydrateImgLoadsUnder` 机制兜底（`force=false` 幂等），不会漏加载也不会双触发。

---

## 5. 懒实例化真实 UINode 规范

### 5.1 为什么不用「假普通对象外壳」，也不走 setter【代码实证 + 报告实证】

#### 方案 A：假普通对象外壳（`{ tagName, children, ... }` 不带 `UINode.prototype`）——否决

1. **`shim.js:501` 无 `style` 静默落到 `root`**：`getComputedStyle` 第一行（`compat/src/dom/shim.js:500-502`）是 `const target = element && element.style ? element : root;`。一个普通对象外壳如果没把 `style` 完整做成带 `_values` 的合法对象（或 `element.style` 为 undefined/null），`getComputedStyle(el)` **不会报错，而是静默改为读取 `root`（文档根）的样式返回给你**——拿到的是根节点的 `display/fontSize/color`，调用方完全察觉不到拿错了对象！
2. **`_listeners` / `_classes` / 内部字段深度耦合**：
   - `dispatchEvent` 直接访问 `node._listeners.get(evt.type)`（`tree.js:4908`），`nearestInteractive` 读 `current._listeners?.size`（`events.js:171`）与 `current.attrs`（`events.js:167,171-173`）；普通对象缺 `_listeners` 或字段形状不符时，有的在 `dispatchEvent` 里直接抛 `TypeError`，有的在 `nearestInteractive` 因 `_listeners?.size` undefined 而跳过交互识别导致按钮点不动。
   - 选择器匹配 `:hover`/`:active` 读 `node._classes.has('hover')`（`tree.js:1478,1481`），`ClassList` 所有方法读写 `node._classes` 与 `this.node._classes = next`（`tree.js:870-885,920`）——缺 `_classes` Set 即抛错；`textContent` 读 `this._text` 与 `this._children.filter`（`:4331-4337`）；`hidden` 读写 `_hidden` 和 `attrs`（`:4492-4500`）；`_computed`/`_computedStale`/`_computedTouched`/`_frame` 贯穿级联与 `clientWidth` 计算。假对象要模拟全这些私有字段，最后就变成重新手写一遍 `UINode` 构造器（还漏字段），没有任何收益反而多一层失真风险。
3. **`instanceof` 硬耦合**：
   - `shim.js` 把全局 `HTMLElement`、`Element`、`Node`、`HTMLCanvasElement` 全部映射成 `UINode`（`shim.js:924-927`，并注入 `window`/全局别名 `:1224-1231` 的 `HTMLElement/Element/Node/HTMLCanvasElement`）。因此 `el instanceof HTMLElement`、`el instanceof Element`、`el instanceof Node` 在 typora 里等价于 `UINode.prototype` 在原型链上——**普通对象字面量 `{}` 做外壳时这三个 `instanceof` 全部为 `false`**。
   - 同类原型链判断惯例在引擎代码里也被依赖（如 `canvas.js:69-73` 注释专门说明 three.js 用 `gl instanceof WebGL2RenderingContext` 选 shader 方言，compat 通过原型链保证 `instanceof` 成立；`shim.js:1227-1230` 注释也说明 three 按 `instanceof HTMLCanvasElement/HTMLImageElement` 分流，普通节点没有正确原型链会落错分支）。库代码（three.js、事件库）或测试一旦用 `instanceof`/`Node.prototype.isPrototypeOf` 判断节点类型，假外壳立即露馅。
4. 附带后果：DOM 遍历/收集（`scene` `collect`、`hitTestAt`、选择器扫描）遍历的是 `node._children` 并假设元素节点带 `UINode` 方法（`markDirty`、`dispatchEvent`、`getBoundingClientRect` 等）；假外壳必须给每个节点复制一堆方法或补原型——而补原型就等于 `Object.create(UINode.prototype)`，那就不该再叫什么「普通对象外壳」。

#### 方案 B：走原 setter / 原 `new UINode` 构建链——否决作为性能主路径

- **B4 实测数据**：统一架构账本 `docs/ARCHITECTURE-AND-VISION.md:91` 记载 **B4 骨架克隆走 `UINode` setter 加速比实测 `0.82–1.0×`**（最多省约 `1.23ms`/峰值，原整屏 innerHTML 解析建树仅 ~1.3ms 口径），裁决 B4 不立项、架构理论上限从 94 回调到 92。另附精确分母对账以防数字混读：B4 preflight 以**裸 `parseFragment`（无 suspend）**为分母测得「骨架命中原 setter UINode」为 `0.99–1.04×`（`.team/work/prebake/innerhtml-skeleton-preflight.md:14,81,96`、`docs/EDITOR-PREBAKE-ROADMAP.md:78`），真实 `innerHTML` setter 参考列 306 元素片段为 1.4587ms（`innerhtml-skeleton-preflight.md:91`）。**两组数字分母不同（带 suspend 挂载端到端口径 vs 无 suspend 裸解析口径），结论一致：走 `UINode` setter 构建基本没有加速，甚至因骨架查表额外开销慢到 `0.82×` 量级。**
- **为什么 setter 慢**（代码实证）：
  - 构造器 `UINode`（`tree.js:3984-4018`）每个节点分配：`attrs` 对象、`data` 对象、`_classes` Set、`new Style(this)`（内部 `_values` 对象 + 返回一个新 Proxy 实例 `:986-990`）、`new ClassList(this)`、`_children=[]`、`dirty={...}` 对象、`layout={...}` 对象、`_listeners = new Map()` —— 每个元素 10 个左右堆对象/集合分配。
  - setter 副作用链：例如 `set id`（`:4093-4107`）即使值不同也调 `notePseudoAttrChange` → `clearRuleCandidateCache` → `invalidateSelectorCache`（全局 `QUERY_CACHE_VERSION` 递增 `:405`）→ `recordStyleMutation` → `markDirty('style')`（含 `invalidateComputedForClassChange`/`invalidateComputed`）+ `markDirty('layout')`；`set src`（`:4025-4032`）调 `startImgLoad`；`style` Proxy `set`（`:1028-1030`）每次调 `noteInlineCssVarUsage` + `recordStyleMutation` + `markDirty` + `invalidateComputed()`（递归清子孙 `_computed` `:5078`）；`appendChild`（`:4537-4544`）每次调 `recordStructureMutation` + `markDirtyAggregate` + `child.markDirtySource`（入 `PAINT_SOURCES`）+ `invalidateSelectorCache` + `APPEND_INVALIDATES_COMPUTED` 递归清祖先 `_computed`。N 个节点串行走 setter 把本可一次提交的事务拆成 N×若干次全局缓存失效与脏标记写入。
- **走「绕过 setter 直写字段」才是 B4 实证真正快的路径**：同一 B4 preflight 报告实测「骨架 + 直写 UINode 内部字段」为 **2.98–4.09×**，而「无骨架无键单趟直写 UINode（`buildUINodeDirectFast`）」达 **3.24–4.91×**（`innerhtml-skeleton-preflight.md:15,97`）——证明**收益来自「直写内部字段、绕过 setter 副作用」，而不是来自「骨架键缓存」**。（口径标注：这些是 Node/V8 微基准对 detached 节点的非计时微基准加速比，`preflight` 同时注明未含挂载后端到端收益会更小、须 A/B 验证；我们的懒实例化规范在此基础上补齐 preflight 指出的全部字段/副作用缺口，真实收益以 M1 挂载端到端实测为准。）

### 5.2 `Object.create(UINode.prototype)` 直写字段工厂规范【设计规范（逐项对齐构造器字段与 preflight 清单）】

#### 5.2.1 工厂骨架与代理保留

- **原型与 `instanceof`**：普通元素节点用 `const node = Object.create(UINode.prototype)`（`UINode` 在 `tree.js:3983` `export class UINode`）。这样 `node instanceof UINode`、`node instanceof HTMLElement`、`node instanceof Element`、`node instanceof Node` 全部为 `true`（因 `shim.js:924-927` 将这些构造器映射为 `UINode`），且 `Object.getPrototypeOf(node) === UINode.prototype` 与 `new UINode(tag)` 完全一致。
- **特殊标签分流**（不走通用 `UINode` 工厂）：
  - `<canvas>`：调用 `createCanvasNode(platform, ...)`（或 shim 的 `document.createElement('canvas')` 工厂 `shim.js:794-799` / `compat/src/boot.js:30-33` 的 `domCanvasFactory`），保证 GL/2D context 与 `HTMLCanvasElement` 语义完整；
  - `<img>`：原型仍为 `UINode.prototype`，但字段与加载初始化按 §5.2.3 图片专规处理（确保 `IMG_READBACK_STATE` 与 `src` 触发链路完整）；
  - `new Image()` 构造器路径仍走 `ShimImage`（`shim.js:928` 映射 `Image: ShimImage`）不改；`<image>` 历史标签若出现走 `document.createElement('image')` 口径。
- **Style / ClassList Proxy 保留**：
  - `Style` 是 `export class Style`（`tree.js:986`），其 `constructor(node)` 设置 `this.node = node`、`this._values = Object.create(null)` 后 **`return new Proxy(this, {...})`**（`:987-990,1048`）。因此工厂直接写 `node.style = new Style(node)` 就得到**与原 `UINode` 完全相同的 Style Proxy 实例**（`instanceof`、原型方法、`style.setProperty`/`removeProperty`/`cssText`/`getPropertyValue` 全部可用）！
  - `ClassList` 是 `export class ClassList`（`tree.js:867`），`new ClassList(node)` 只设 `this.node = node`（`:868`），因此工厂写 `node.classList = new ClassList(node)` 即保留完整 ClassList 接口；`get className()`（`tree.js:4090` `this.classList.value`）与 `set className`（`:4091`）天然正常。
  - **直写绕过 Proxy set trap 的方法**：`node.style` 是 Proxy，`get` trap 在 `:991-994` 为 `if (prop in target) return target[prop]; return target._values[prop];`——因为 `_values` 是 `target`（`Style` 实例）的自有属性，`'_values' in target` 为真，所以读取 `node.style._values` 返回的就是底层 `_values` 对象本身（`Object.create(null)`），对它直接赋值 `values[key] = value` **不会触发** `style` Proxy 的 `set` trap！工厂用这个通道批量写初始样式键值，然后统一做一次性副作用补齐（见 5.2.3），完全绕过逐键 `markDirty`/`invalidateComputed` 风暴。

#### 5.2.2 字段直写对照表（每个字段的精确归宿）

对照 `UINode` 构造器（`tree.js:3984-4018`）与 preflight 直写字段结论（`.team/work/prebake/innerhtml-skeleton-preflight.md:34,119-125`），工厂必须写入下列字段且类型完全一致：

| 字段 | 工厂写入值 / 规则 | 对应证据 |
|---|---|---|
| `tagName` / `nodeType` | 元素：`tagName = tagUpper`（大写，如 `'DIV'`、`'SPAN'`、`'IMG'`），`nodeType = 1`；文本节点：`tagName = '#TEXT'`（构造器 `String(type).toUpperCase()` 得到 `'#TEXT'`），`nodeType = 3`。注意 `entryTagOf` 等代码用 `tagName.toLowerCase()` 兼容 | `tree.js:3985-3986`；`#text` 构造时 `nodeType = 3` |
| `_id`（注意：**不写 `attrs.id`**） | `node._id = idString`（无 id 时 `''`）。**不要把 `id` 放进 `attrs`**：`get id()` 只读 `_id`（`:4092`），原 `parseFragment` 也是 `node.id = parsed.id` 走 setter 写 `_id` 而不写 `attrs.id`（`:1180` + `:4096`）；`getAttribute('id')`（`:4749`）特判返回 `this.id` 也是读 `_id`。若误写 `attrs.id` 会造成 `attrs` 多一个键，被 `getAttributeNames`/`deepStrictEqual` 判不等 | `tree.js:4092-4096,4749`；`preflight:34,119` |
| `_classes`（Set）与 `_classAttr`（原文串，M348 双轨） | 每节点**新建独立 `new Set(classTokens)`**（去重、保持首次出现插入顺序，与原 `String(options.class).split(/\s+/)` 过滤一致）。**严禁跨节点共享可变 `Set`**（`ClassList.add` 会原地 `this.node._classes.add` 污染所有共享者）。空 class 也建各自空 Set（或经 COW 封装后才可共享，默认直接每节点独立空 Set 最安全）。同时，声明 own `_classAttr` 字段的宿主（如 `MemoryUINode`，`undefined` = 属性不存在）**双轨保存 authored 原文串**：`setAttribute('class', v)`/`className=v` 写原串到 `_classAttr`、`removeAttribute('class')` 清为 `undefined`、DOMTokenList update steps 写 token 序列串（`"b a"`）；`_classes` 仍只是去重有序 token 视图，`attrs.class` 仍缺席。`getAttribute('class')`/`className` 优先读 `_classAttr` 原文（保留字面如 `" b  a b "`），无原文时才回退 `_classes` 串接；序列化只折叠 HTML 空白、不去重 | `tree.js:3991,873,920`；`preflight:34,119`；`src/dom-bridge/value-guards.mjs`（`hasClassAttrStorage`/`writeClassAttrStorage`）；`tools/dom-p0-verify/host-adapter.mjs`（`MemoryUINode._classAttr`）；`tools/dom-p0-verify/serializer.mjs` |
| `style`（Style Proxy）与 `_values` | `node.style = new Style(node)`；向 `node.style._values`（保持 `Object.create(null)` 原型）按顺序写入已规范化驼峰键（`stylePropKey` 规则）的值（trim、过滤空值规则与原解析一致，`lineHeight`/数值单位不在 DOM `style` 层乱改，保持原字符串值口径） | `tree.js:986-990,1057-1063`；`preflight:119` |
| `_inlineBackground` | 若 `backgroundImage` 或 `background` 的值字符串包含 `'url('`，置 `node._inlineBackground = true`（缺省 false/undefined 按原 `Style` set 逻辑：每次写 `background`/`backgroundImage` 都赋布尔 `String(value).includes('url(')`）——否则运行时背景图扫描漏掉内联 `url()` 背景 | `tree.js:1002-1004`；`preflight:120` |
| CSS 变量依赖边 `noteInlineCssVarUsage` | 对任何值含 `'var('` 的内联键（含 `--*` 自定义变量与普通属性里的 `var(--x)`），调用 `noteInlineCssVarUsage(key, value)`（`tree.js:250` 起：维护 `addCssVarRefEdges`、内核布局变量 `markKernelLayoutVar` 等依赖图），或在离线模板编译时静态收集好这些 `var()` 依赖关系并在批量构建时以等价批量登记函数一次登记。**严禁省略**——preflight 明确警告直写省略它会破坏 `var(--x)` 后续失效追踪（`preflight:121`） | `tree.js:250-262,1027`；`preflight:121,138` |
| `attrs` | `node.attrs = {}`（普通 `{}` 原型，不用 `Object.create(null)`，以保持整数索引键枚举顺序与 `__proto__` 赋值语义与原 `parseHtmlAttributes` 一致，`preflight:33,122`）。写入除 `id`/`class`/`style` 特殊处理外的属性键（HTML 已小写归一）；`src` 仅非空时写 `attrs.src`（`src=""` 原解析 `if (parsed.src)` 不特判走 `setAttribute` 会写 `attrs.src=''`——见下「与原 setter 对齐还是与 Chrome 对齐」说明） | `tree.js:3989,1180-1194`；`preflight:33-34,122` |
| `data`（内部状态对象） | `node.data = {}`（UINode 的 `data` 存放 `scrollTop`/`scrollLeft` 等内部状态如 `:4231` `this.data.scrollTop`——**不是 `dataset`**！`dataset` 由 `get dataset()` 动态 Proxy 读 `attrs` 提供 `:4307`）。初始化 `{}` 与构造器 `:3990` 一致，不往 `data` 写业务 dataset 值 | `tree.js:3990,4231,4307` |
| `classList` | `node.classList = new ClassList(node)` | `tree.js:867-868,3993` |
| `_children` / `parentElement` | 初值 `node._children = []`、`node.parentElement = null`；子树构建直链时严格互指：`child.parentElement = parent` 与 `parent._children.push(child)`（或 splice 到指定 `order` 位置）同步设置，不允许单边链接。文本子节点同样进 `_children`（`tree.js:3994-3997` 注释明确「retained tree keeps every child in one array so layout and painting see text nodes」） | `tree.js:3994-3998,4335`；`preflight:125` |
| `_text`（文本内容） | 文本节点（`nodeType=3`）：`node._text = decodedText`（已实体解码后的真实文本）；元素节点：`_text` 初值 `''`（原构造器 `options.text \|\| ''`）。`get textContent()` 在有 `_children` 时返回 `this._text + kids...`（`:4337`），所以元素 `_text` 必须按解析器规则保持空串/正确值，不能把元素内全部文本冗余塞进父 `_text` 造成文本重复！ | `tree.js:3999,4331-4337` |
| `_hidden` 与 `attrs.hidden` 反射 | 若节点带 `hidden` 属性（HTML 布尔属性存在即隐藏）：`node._hidden = true` **且** `node.attrs.hidden = ''`（或属性原值——原 `set hidden` 写 `attrs.hidden = ''` `:4499`）；无 `hidden`：`_hidden = false` 且 `attrs` 中无 `hidden` 键。注意大小写 `HIDDEN` 按 HTML 小写归一后同样处理（原简易解析把大写 `HIDDEN` 当普通键是缺陷，按 Chrome 布尔属性规则应隐藏——以 Chrome Oracle 为准） | `tree.js:4492-4505`；`preflight:122` |
| `_listeners` | `node._listeners = new Map()`（新节点为空 Map；keyed reconcile 原地保留节点时**沿用原节点的 `_listeners` Map 不动**） | `tree.js:4003,4848` |
| `_clip` / `_focused` / `_focusVisible` | 初值 `false` / `false` / `false`（与 `:4004-4006` 一致） | `tree.js:4004-4006` |
| `dirty` | 初值 `node.dirty = { layout: true, paint: true }`（与 `:4001` 一致），提交挂载时按挂载源规则标一次聚合/源脏（见 §5.3）。**关于 `dirty.style`**：preflight 曾披露直写缺 `dirty.style=true`（`preflight:56,124`）；我们用脚本在 `c8b2f04` 全仓 `.js`/`.mjs` 检索 `dirty.style` 读取方结果为 **0 处**——引擎不读这个键做分支，真正起作用的是 `markDirty('style')` 同时完成的 `dirty.paint = true`（`tree.js:5177`）、`_styleSource`/`_paintSource` 设置、`PAINT_SOURCES.add` 与 `invalidateComputed`（`:5189-5195`）。因此工厂在**挂载提交入口**必须等价补齐这些真实副作用（且可顺带保持 `dirty.style` 字段形状一致用于调试快照），而不是只补一个无人读的字段而漏了 `_paintSource`/`invalidateComputed` | `tree.js:4001,5176-5195`；`preflight:56,124` |
| `layout` / `_frame` | `node.layout = { x: 0, y: 0, w: 0, h: 0 }`（或布局 SoA 引用同步前的对象形状 `{x,y,w,h}`，与 `:4002` 一致）；`node._frame = null`（`:4016`）。`_frame` 由布局后端写入供 `clientWidth` 等用，初始 null 时读回走 `clientBorderInsets` 回退（见 `scroll.test` 契约），布局/G0 完成后填 `_frame` 或由 G0 列提供等价值 | `tree.js:4002,4013-4016,4212` |
| `_computed` / `_computedStale` / `_computedTouched` | 新建未挂子节点若预计算样式可用：按 §5.2.4 赋共享冻结 `_computed` 并置 `_computedTouched = true`（或懒校验要求的标记），`_computedStale = null`；否则 `_computed = null`、`_computedStale = null`、`_computedTouched = false`（与 `:4007-4009` 一致），由首次 `resolveComputedStyle` 计算填充 | `tree.js:3774-3788,4007-4009` |
| `_bootRuleKeys` / `baseStyle` / `role` | `_bootRuleKeys = null`（非 boot 拍平样式，键都是真内联，`:4010-4011` 注释与 `:3635-3642` 过滤逻辑一致——**必须保持 null**，否则自定义内联键可能被当 boot 键跳过内联层叠！）；`baseStyle = null`；`role` 从静态 `role` 属性读或 `null`（与 `:3988,4012` 一致，`nearestInteractive` `events.js:170` 会读 `current.role`） | `tree.js:3988,4011-4012,3635`；`events.js:170` |

#### 5.2.3 身份 WeakMap 缓存与图片节点专规

- **身份 WeakMap 缓存（保同一逻辑节点跨接口拿到同一 `UINode`）**：
  - 桥维护双向映射：对 IR/模板实例内节点槽，用 `WeakMap<ComponentInstanceOrTemplateScope, SlotNodeTable>`（`SlotNodeTable` 是按模板槽位索引存 `UINode` 引用的数组或紧凑表，随外层 scope 对象回收而整体可被 GC，不泄漏已销毁组件的 `UINode`）；另用 `WeakMap<UINode, SlotHandle>` 做反查（供事件/命中拿到的节点快速找回所属 IR 槽位做 L1/L2 更新）。
  - 缓存命中规则：**命中条件必须是「同一组件实例的同一个逻辑槽位且配对 reconcile 允许复用」**，绝不用「tag+class 相同就全局共享一个 `UINode`」当缓存——那样 22 张卡会指向同一个 `UINode` 对象（DOM 树一个节点只能有一个 `parentElement`！）。WeakMap 缓存的是「组件实例 → 该实例各槽位拥有的 `UINode`」的归属关系，保证实例内部身份稳定（`el === el` 跨多次查询与闭包成立）且实例间相互独立。对**用户通过 `document.createElement` 创建、非模板 IR 实例的节点**，`document.createElement` 每次返回全新独立节点（缓存不得劫持 `createElement` 返回同一对象！），WeakMap 只缓存其附加的内部 IR 映射元数据。
  - 身份生命周期：当 reconcile 决定替换某槽位节点（tag 变了或含业务闭包需换新）时，更新 `SlotNodeTable` 中该槽引用为新 `UINode`；旧 `UINode` 从父 `_children` 摘除、`parentElement` 置 null，若它仍在 `obs.live`（内核 live map）中则由本次 `structure` 删除/rebuild 记录负责清掉内核侧旧节点（与 §4.6 批量记录一致），确保新旧不并存于内核。
- **图片（`IMG`）字段与加载专规**：
  - `IMG_READBACK_STATE` 是 WeakMap（`tree.js:4035,4040` 读取，`imgStateOf` 在首次 `startImgLoad` 时创建状态 `:3875`）。工厂创建 `IMG` 节点时先设好 `tagName='IMG'`、`nodeType=1`、完整 `attrs`（含原样 `src` 字符串）；
  - 离屏构建阶段**不立即逐个调 `startImgLoad`**（避免 `parseFragment:1191` 那种未挂载先并发触发几十个 Promise 和脏标记的乱象）；在 §5.3 **挂载提交事务**阶段，对所有带 `src` 的新建 `<img>` 统一调用一次 `startImgLoad(node, rawSrc, false)`（`force=false` 利用 `st.loadingSrc === url` 幂等检查 `tree.js:3876`，防止离屏已启过的重复启）；
  - 对已存在的复用 `<img>` 仅当 `src` 值真变时才触发新 `startImgLoad`，未变保留 `complete`/`naturalWidth`；
  - 若桥挂载发生在 `installDomShim` 注入 `uiImgLoadBridge`（`shim.js:324-325`）之前，挂载后由 `hydrateImgLoadsUnder`（`tree.js:3917-3930`，遍历已连接 `<img>` 补 `startImgLoad(..., false)`）统一回填（与静态 HTML 在 `shim.js:326` 的回填路径完全一致），保证任何启动顺序下不漏加载。

### 5.3 `attachCompiledSubtree`：`TREE_MUTATION_SUSPEND` 直链、绕开 `appendChild` 入 `PAINT_SOURCES` 与离屏记录重放陷阱【代码实证 + 设计规范】

#### 5.3.1 为什么必须绕开 `appendChild`：代码级副作用清单

看 `UINode.appendChild`（`tree.js:4529-4546`）每一行在做什么：

1. `if (child.parentElement) child.parentElement.removeChild(child);`（`:4531`）——若 child 已在别处，还会先触发一次完整 `removeChild` 副作用；
2. `child.parentElement = this; this._children.push(child);`（`:4532-4533`）——真正有用的链接动作其实只有这两句（加 insertBefore 时的位置索引）；
3. `recordStructureMutation(this, child, 'insert')`（`:4537` → `:287-293`）：内部调 `notePseudoStructureMutation`（伪类 `:first-child` 等状态维护）与 `pushTreeMutation('structure', ...)`（`TREE_MUTATION_SUSPEND > 0` 时 `pushTreeMutation` 在 `tree.js:92` 直接 return null，但 **`notePseudoStructureMutation` 在 `:288` 先执行，不受 `pushTreeMutation` 的 suspend 早退保护**——除非它内部也查 suspend，实现时须核对；若未查则 suspend 下仍做伪状态簿记）；
4. `this.markDirtyAggregate('layout')`（`:4538` → `:5198-5213`）：`this.dirty.layout = true`、`LAYOUT_VERSION += 1`（`:5201`）、沿 `parentElement` 链一路向上递归 `markDirtyAggregate` 到根；
5. `child.markDirtySource('layout')`（`:4539` → `:5154-5196`）：
   - 虽 `pushTreeMutation('style', ...)`（`:5168`）被 `TREE_MUTATION_SUSPEND` 挡掉，但 `:5174` `MUTATION_EPOCH += 1`、`:5176-5179` `dirty.layout = true; dirty.paint = true; LAYOUT_VERSION += 1`、**`:5194-5195` `this._paintSource = true; PAINT_SOURCES.add(this);` 全部照常执行，不受 `TREE_MUTATION_SUSPEND` 抑制**！
6. `if (child.nodeType !== 3) invalidateSelectorCache();`（`:4540`）——每次 append 一个元素节点都把全局 `QUERY_CACHE_VERSION` 加 1，使所有已缓存的 `querySelector` 结果跨祖先全部失效；
7. `if (APPEND_INVALIDATES_COMPUTED) { this.invalidateComputed(); this.invalidateAncestorComputed(); }`（`:4541-4544`）——当 `APPEND_INVALIDATES_COMPUTED` 为 true 时递归清当前容器及所有已挂子节点的 `_computed` 并清所有祖先 `_computed`。

结论：即使外层包了 `TREE_MUTATION_SUSPEND`，在 `for` 循环里逐节点调 `appendChild` 仍会**把每个新节点（包括离屏子树里几百个还没接 root 的内部节点）塞进全局 `PAINT_SOURCES` 并置 `_paintSource = true`、反复递增 `LAYOUT_VERSION`/`MUTATION_EPOCH`/`QUERY_CACHE_VERSION`、向上递归标脏与递归作废祖先样式**。之后一旦这些节点接上 root 或被丢弃替换，离屏阶段塞进 `PAINT_SOURCES` 的节点里可能已经有大批**后来又被丢弃的离屏节点**，到 `scene.paint` 消费 `paintSources` 时还要靠 `scene.js:3796-3798` 的 `while (attached && attached !== root)` 逐个走父链发现它们 detached 而跳过——纯纯的垃圾工作与内存滞留。

因此 `attachCompiledSubtree` 在离屏构建期**直接写 `_children` 与 `parentElement` 链接，绝不调用 `appendChild`**（内部样式直写 `_values`/`_computed` 也不调 `style` setter，自然不会把离屏内部节点加进 `PAINT_SOURCES`）。这样构建一棵 284 节点的子树对全局 `PAINT_SOURCES` 的写入次数是 **0**（而不是 284）。

#### 5.3.2 「离屏预建记录接 root 后重放」陷阱的完整机理与正确协议

**陷阱机理（两种失败模式都有明确代码根源）**【代码实证】：

- **失败模式 A：离屏预建没 suspend（或记录了中间批），接上 root 后被 observer 延迟重放**：
  - `TreeMutationObserver` 的记录先缓存在模块级缓冲 `TREE_MUTATION_RECORDS` 里（`pushTreeMutation` `tree.js:95-104` 分配 `seq` 并 push 记录），**并不是在 `appendChild` 的那一刻就同步送进布局内核**；布局内核在下一趟 `runObserverPass` 才调 `observer.takeInvalidations(root)` 一次性取走（`src/layout/rust-backend.js:2089`）。
  - 同时，observer pass 过滤记录时用 **`observerIsAttached(node, root)`（当前时点是否挂在 root 下）** 判断（`rust-backend.js:2185,2191,2229,2250,2263-2270`），而不是用「记录产生那一刻是否挂在 root 下」。
  - 如果离屏预建子树时没开 `TREE_MUTATION_SUSPEND`（或用了非原子批 `appendChild`），产生了一批 `structure/insert` 记录进缓冲，**还没调 `takeInvalidations` 排空**，桥就把这棵子树接上 root：下一趟 `takeInvalidations` 取出的记录里，离屏时期每一次中间 `appendChild`、移动、改 style 的记录现在查 `observerIsAttached` 全部返回 true！于是布局后端把这棵**已经接好**的子树里的离屏中间增删记录当成「刚在 live root 下发生的增量序列」按原 `seq` **重放处理一遍**（`addStructureParent`/`addDeep`/`addShallow` 重复收集、甚至旧记录里的 parent/child 关系与当前真实 `_children` 已不一致导致 `structure` 分类混乱，`rust-backend.js:2247-2273`）。如果 attach 时又补发了一次 `rebuild` 记录，离屏细粒度记录与 `rebuild` 记录混在一起，直接导致重复建 entry、deep/shallow 覆盖判断（`deepCovered`/`insideDeepRoot` `:2317-2345`）按意外顺序短路。
  - 另一个变体是**跨帧滞留**：若离屏预建发生在 `runPendingLayout` 取走 `takeInvalidations` 之后、下一帧 `takeInvalidations` 之前（甚至在别的事件里多次预建再拆改），缓冲里攒满几千条离屏记录，一旦逼近 `TREE_MUTATION_LIMIT`（`tree.js:95` `TREE_MUTATION_OVERFLOW = true`）还会触发整树 overflow reset 路径（`rust-backend.js:2136` overflow Full）——历史上 #204 修的就是 innerHTML 灌满记录缓冲引发整树 reset 的问题（`docs/ARCHITECTURE-AND-VISION.md:56`）。
- **失败模式 B：全程 `TREE_MUTATION_SUSPEND` 直链接 root，却一条结构记录也不发**：
  - 如果离屏全程 suspend、attach 时也只是把子节点 push 进已连接 `parent._children` 而不发任何 `structure` 记录、只靠手动 `root.dirty.layout = true`：看 `runObserverPass` 的开头与早退条件（`rust-backend.js:2089-2091,2173-2175`）：
    `const batch = observer.takeInvalidations(root);` → 若 `records` 为空且 `!viewportChanged`，执行 `if (!records.length && !viewportChanged) { const container = runAfterLayout(checkContainers); return container.changed; }` **直接返回**！
  - 也就是说 observer 后端**完全由 `observer` 的 records 驱动要不要构建 entry**，哪怕 `root.dirty.layout` 为 true、节点 `_computed` 都是新算的，只要 `records.length === 0` 就**不会调 `buildDeep`/`buildShallow`，新子树根本进不了 `kernel.layoutDelta` 的 `upsert` 列表** → 内核 `SESSIONS` 里没有这批节点的 NodeRecord、没有它们的盒 → DOM 里存在但永远不上屏/尺寸为 0！`boot.js` `runPendingLayout` 看到 `root.dirty` 变化去跑了 `compat.layout`（`boot.js:1756` 没早退），但 `compat.layout` 内部 observer pass 在 `:2173` 悄悄空跑返回，最后 `boot.js:1863` 还把 `syncedLayoutVersion` 更新成了当前 version（下一次更不会再补跑）——形成永久漏布局！
- **`attachCompiledSubtree` 正确三段式提交协议【设计规范】**：
  1. **离屏预建段（严格 suspend，直链 `_children`/`parentElement`）**：
     - 保存 `const prevSuspend = TREE_MUTATION_SUSPEND; TREE_MUTATION_SUSPEND += 1;` 用 `try { ... } finally { TREE_MUTATION_SUSPEND = prevSuspend; }` 严格配对恢复（绝不用裸 `TREE_MUTATION_SUSPEND -= 1` 漏异常路径，虽然现有代码用递减但用快照赋值更稳）。
     - 在离屏作用域内用 §5.2 工厂创建/直链整棵子树（`parent._children` 与 `child.parentElement` 互指；嵌套子树先在离屏挂好父子，**不逐层调 `appendChild`**）。内部样式直写 `_values` 与预计算共享冻结 `_computed`，**不调用 `markDirtySource`**，故不向 `PAINT_SOURCES` 添加任何节点、不递增 `LAYOUT_VERSION`、不发任何 `pushTreeMutation`。
     - 图片只设好 `attrs.src` 原样值，加载在下一步挂载提交统一触发（§5.2.3）。`_computed` 若未预填则留 `null`（`invalidateComputed` 不需要调，因为新节点 `_computed` 本来就是 null 且无旧缓存）。
  2. **接 root 原子提交段（离开 suspend 后一次性对外登记）**：
     - 先把顶层子树节点接入已连接目标 `parent` 的 `_children`（若是替换 `innerHTML` 语义：先在 suspend 内把旧子节点从 `parent._children` 摘下、`old.parentElement = null`，再链接新子节点数组进 `parent._children`，使链接过程原子完成）。
     - 在 `TREE_MUTATION_SUSPEND` 已恢复为原值后，执行一次性的全局/规则缓存批失效（调用一次 `invalidateSelectorCache` 等价的 `QUERY_CACHE_VERSION += 1`、按模板预存 `pseudoPlanMask` 对命中伪类规则的节点批量登记 `notePseudoClassChange`/`notePseudoAttrChange`（`tree.js:2557-2592`），确保选择器缓存与伪状态跟踪器不漏新节点——preflight `:130` 也要求挂载后立即 `querySelector` 正确）。
     - 对图片加载统一按 §5.2.3 调 `startImgLoad(..., false)`。
     - **精确发出一条能驱动 observer 建 entry 的挂载记录与标脏（在 suspend 外调用正式接口或封装 `notifyCompiledSubtreeAttached`）**：
       - 对**整段替换 `innerHTML` 且子节点身份/结构有变**的场景：按原 setter 等价格式推旧顶层移除记录与一次 `op:'rebuild'`（或推正确的顶层 `structure` 插入/删除记录，二选一必须和 `rust-backend.js:2247-2273` 对该记录类型的处理完全兼容——推荐直接复用 `innerHTML` setter 已验证的 `previous remove` + `rebuild` + `text` 模式 `tree.js:4481-4485` 作为结构变化时的标准批次），并对 `parent` 标一次聚合 layout 脏（使 `LAYOUT_VERSION` 递增一次、`root.dirty.layout` 为 true，保证 `boot.js:1756` 与 `syncedLayoutVersion` 正常推进）。
       - 对**节点身份序列未变、仅文本/样式值 patch**的场景（keyed reconcile 原地复用）：**绝不发 `rebuild`**（§4.6），只推对应节点的 `text` / `style` 记录，并对真正变化的节点标一次对应源脏（使 `observerIsAttached` 与 `obs.live` 键查找命中）。
       - 若为新挂载且需要让 scene 增量路径直接看到绘制源，给**挂载根/受影响源节点（不是每个离屏后代）**通过一次标准标脏入口设置 `_paintSource = true` 并 `PAINT_SOURCES.add(sourceNode)`（遵守下面的时序铁律）。这样 `rust-backend.js:2173` 因 `records.length > 0` 不会早退，`structure/rebuild` 或 `structure/insert` 会让 `:2315-2346` 对新子树 `buildDeep`，一次把整棵新子树深建进内核，`syncLiveEntries`（`:2380`）把新节点登记进 `obs.live`（`keyOf` WeakMap 按 UINode 分配稳定 key `'k...'` 并绑定 NodeId）。
  3. **重放免疫保证（可测试断言）**：
     - 开发期自检断言：离屏预建前后读取 `observer` 待处理记录数（用内部只读计数）**差值必须为 0**；`PAINT_SOURCES` 在离屏预建段前后大小不变；`TREE_MUTATION_SUSPEND` 恢复后与预建前完全相等。
     - 所有对 root 的挂载记录**只在第 2 步提交时产生一次**，随后立即被最近的 `runObserverPass` 消费；不存在任何「离屏期间攒下、接 root 后才第一次被 `takeInvalidations` 取出的离屏内部 `appendChild`/`setAttribute` 细粒度记录」——从机制上根除「离屏预建记录接 root 后重放」。
     - 若组件后来拆下（`removeChild`）再挂到另一父下：拆下与再挂若在同一个同步事务内完成，合并为一次最终 `MoveNode`/`structure` 移动提交；若跨同步任务分两次独立调用，则第一次拆下在当次任务结束前已产生 detach 记录并被正常提交，第二次插入产生新 insert 记录，中间不存在跨任务未排空记录倒灌。

### 5.4 两个必补钩子：`_computed` 干净直读与懒校验替代递归清缓存【代码实证 + 设计规范】

#### 钩子一：`shim.js:519` `getComputedStyle` 在 `_computed` 有效时干净直读 `_computed`

现状代码链【代码实证】：

- `compat/src/dom/shim.js:500-520` `getComputedStyle(element, pseudoElement = null)`：
  - `:501` `const target = element && element.style ? element : root;`（无 `style` 时静默用 `root`）；
  - `:503-517` 若传了 `pseudoElement`：`::first-line` 走 `firstLineStyleOf(target)` 或 `resolveComputedStyle`，其它伪元素 `{ ...INITIAL_STYLE }` 叠 `pseudoRules`；
  - **非伪元素分支 `:519`：`computed = resolveComputedStyle(target, rules, variables);`**；
- 而 `resolveComputedStyle(node, rules, variables)`（`tree.js:3604-3789`）**入口根本不查 `node._computed`**：第 `:3605` 行直接 `const computed = { ...INITIAL_STYLE };`，`:3607` 取父 `_computed` 或递归重算父级，`:3615-3621` 跑 `candidateRulesForNode` + `ruleMediaMatches` + `containerRuleMatches` + `matches` 完整级联匹配，末尾 `:3774-3788` 才用 `node._computedStale` 做 `sameComputedStyle` 复用旧引用（前提是之前调过 `invalidateComputed` 把 `_computed` 移到了 `_computedStale`；如果 `node._computed` 原本非 null 只是 `getComputedStyle` 进来重算，它**不会**复用当前 `_computed`——只在 `stale = node._computedStale` 非空时复用 `:3774`！），然后 `:3783` `node._computed = computed` 把新对象覆盖上去（产生新引用！）。
- 对比布局路径的 `baseLayoutStyleOf(node)`（`tree.js:2835-2838`）：`return node._computed || resolveComputedStyle(node, ACTIVE_RULES);`——**布局路径优先读 `node._computed` 缓存，而 `shim.js:519` 的 `getComputedStyle` 每次直接绕过 `_computed` 重算**！

后果：游戏或测试脚本调一次 `window.getComputedStyle(irNode)`，就把 IR 预计算好的共享冻结 `_computed` 引用替换成新算出的对象引用（或生成新引用），使 IR 按 `_computed` 引用身份关联的 `WeakMap` 样式缓存/紧凑样式键缓存全部 miss，还白跑一次完整选择器级联。

**补丁规范（`shim.js:519`）**：

- 在非伪元素分支把 `:519` 改为先查懒校验：
  ```js
  computed = (target._computed && !isComputedCacheStale(target))
    ? target._computed
    : resolveComputedStyle(target, rules, variables);
  ```
  （伪元素分支保持原 `:503-517` 逻辑不动；`isComputedCacheStale` 见下方钩子二。）
- **干净直读的含义**：
  1. 当 `target._computed` 已存在且通过懒校验时，直接让 `computed` 指向该 `_computed` 引用——**不重跑 `resolveComputedStyle`、不分配新 `_computed` 对象、不改写 `target._computed` 引用身份、不调用任何 `markDirty`**；
  2. `_computed` 对象本身保持「干净」（即**不含 `_animatedStyle` 动画 overlay 值**，与 `layoutStyleOf` 的注释契约一致：`tree.js:2929-2932` 注释明确「Apply them AFTER the cascade, on a fresh object, so the cached _computed stays clean」）；
  3. 外层 `shim.js` 的 CSSOM 门面 `api` Proxy（`:541-594`）**原样保留**在其后包装 `computed`：
     - `getPropertyValue` 里的 `_animatedStyle` 优先 overlay（`:547-552`）、`fontSize`/`lineHeight` used px 折算（`:553-560`）、`computedBoxLengthTextOf` 盒长度转 px 与未声明 `min/max` 初值 `none`/`auto`/`0px` 门面（`:561-580`）继续生效——这些都是**门面读取层换算，绝不写回共享 `_computed`**（`:523,531-532` 注释已明确此纪律）；
     - `getPropertyPriority` 读 `important.has(...)`（`:582`）、`cssText`/`item`/`length` 读 `Object.values/keys(computed)`（`:583-585`）：因为 `_computed` 同形状可枚举键齐全（§5.2.4），门面行为与 Chrome 读 computed 样式一致（SVG `stroke/fill` 空串等已知 P2-OBS 残差按 P2 处理，不冒充已解决）。
- 顺带修正 `shim.js:501` 的静默 root 回退风险（防御项）：虽然我们强制所有 IR 节点都带合法 `style`（不会触发该分支），对非 UINode 的非法参数在 strict/调试模式下建议给警告或按 Chrome 对非 Element 参数抛 `TypeError` 的语义处理（Chrome `getComputedStyle(nonElement)` 抛 `TypeError`）；是否改动默认回退行为以不影响现有 Three/库探测调用为限，M1 对拍验证。

#### 钩子二：`invalidateComputed` / `appendChild APPEND_INVALIDATES_COMPUTED` / `style` 写入递归清 `_computed` 改为「规则 rev + media/container 纪元 + 继承签名」懒校验【设计规范（基于现状代码实证）】

##### 现状三处粗暴失效的代码证据

1. **`UINode.invalidateComputed` 无条件递归清全部子孙**（`tree.js:5073-5080`）：
   ```js
   invalidateComputed() {
     if (this._computed == null && !this._computedTouched) return;
     if (this._computed != null) this._computedStale = this._computed;
     this._computed = null;
     this._computedTouched = true;
     for (const child of this._children) child.invalidateComputed();
   }
   ```
   - 无论改的是继承属性（`color`/`fontSize`）还是**非继承属性**（如 `background-color`、`opacity`），甚至 paint-only 属性，只要触发它就把**自身与所有 `_computedTouched` 子孙的 `_computed` 全部置 null**；
   - 注意早退条件是 `this._computed == null && !this._computedTouched`：一旦某节点被 touch 过（`_computedTouched = true`），即使 `_computed` 已被清成 null，后续再调 `invalidateComputed` **仍不会早退**，继续递归遍历它的 `_children` 并写 `_computedTouched = true`（直到遇到从未 touch 过的 `_computedTouched=false` 节点才停）——在反复 append 同一批已 touch 节点或连续写 style 时，产生持续的递归函数调用与字段写。
2. **`appendChild` 的 `APPEND_INVALIDATES_COMPUTED`**（`tree.js:4541-4544`）：
   - `APPEND_INVALIDATES_COMPUTED` 在 `refreshStructuralInvalidation` 中赋值为 `broad`（`:2344`），而 `broad = selectors.some((selector) => BROAD_STRUCTURAL_SELECTOR_RE.test(selector))`（`:2341`），`BROAD_STRUCTURAL_SELECTOR_RE` 为 `/:has\(|:empty|:last-child|:only-child|:nth-child|:nth-last-child|:first-of-type|:last-of-type|:only-of-type|:nth-of-type|:nth-last-of-type|[+~]/`（`:2326`）。
   - **代码内自相矛盾的实证**：`:2315-2325` 的英文注释已经正确分析了「Appending at the end cannot change `:first-child`/`:nth-child` of existing siblings, so it only needs the narrower set ... `:last-child`/`:only-child`/`:nth-last-*` on existing children」，即末尾 append 根本不需要让所有现有子节点与祖先全量失效；但 `:2326` 的正则仍把 `:last-child`、`:nth-child` 和 `:nth-child`（只有后缀 last 才受末尾 append 影响）一起放进了 `broad`，导致只要页面 CSS 有任意一条 `:nth-child` 或 `:last-child` 规则，`APPEND_INVALIDATES_COMPUTED` 就为 true，任何 `appendChild` 都走 `:4542-4543` 的全递归 `invalidateComputed()` + `invalidateAncestorComputed()`（`:5066-5071` 沿 `parentElement` 链把所有祖先 `_computed` 置 null）。
   - 【代码实证】我们统计 9 款 CSS 中 `:nth-child`/`:last-child` 出现：clash（`:nth` 9、`:last-child` 1）、boxhead（`:last-child` 3）、crossy（`:nth` 4）、flippy（`:last-child` 1）、metro（`:nth` 2）共 **5 款游戏**存在此类选择器 → 这 5 款在运行时规则含这些伪类时 `broad` 即为 true（`:nth-child` 若编译后保留在 `ACTIVE_RULES`/`ACTIVE_PSEUDO_RULES` 选择器串中即命中 `refreshStructuralInvalidation` 的扫描 `:2340`）。于是 `innerHTML` 循环 `appendChild` 每次都对父容器和祖先链做 `_computed` 失效与递归遍历。
3. **`Style` 写入的递归清 `_computed`**：
   - `Style` Proxy `set`（`tree.js:1011-1030`）的同值 noop-skip 仅对非 `TRANSITION_ANIMATABLE` 键生效（`:1012` `!TRANSITION_ANIMATABLE.has(key)`），而 `TRANSITION_ANIMATABLE`（`:934-939`）含 `opacity`、`transform`、`color`、`backgroundColor` 等——**即使这些键每次写完全相同的值，也不跳过**，每次都执行 `recordStyleMutation` + `markDirty` + `target.node.invalidateComputed()`（`:1028-1030`）→ 递归清整个子树 `_computed`；
   - `removeProperty`（`:1068-1075`）连 `previous === undefined`（本来就没这个键）都不判空，照样 `recordStyleMutation` + `markDirty` + `invalidateComputed()`；
   - 更普遍地，`color`（继承属性）改了确实要重算子孙，但 `backgroundColor`/`backgroundImage`/`opacity` 这些**非继承属性**改 inline 后也调同一个无差别的 `invalidateComputed()`（`:1030`），把不继承该属性的所有后代 `_computed` 一并清 null，逼得下趟布局对所有后代重跑 `resolveComputedStyle`。

##### 目标懒校验机制（规则 rev + media/container 纪元 + 继承签名）

核心思想：**把「写入时立刻把 `_computed` 引用清成 null 并递归传染整棵子树」改为「写入时只记录 O(1) 失效源/维度版本，`_computed` 引用保留在节点上；每次读取 `_computed` 前用 O(1) 校验判断当前 `_computed` 是否仍然新鲜」**。这样样式快照可以继续按引用共享给 WeakMap 下游，只有**真正受影响的那部分值**才在读取时重算。

1. **预计算的规则与属性依赖索引（离线/装规则时一次算好）**：
   - 对每个类名 `c` / 属性名 `attr` / tag / id 预建「规则影响摘要」（利用已有 `ACTIVE_RULE_INDEX`（`tree.js:1882` `byClass/byId/byTag/universal`）与 `CLASS_ANCESTOR_RULES`（`invalidateComputedForClassChange` 已在用 `:5093`）的构建思想）：
     - `touchedLayoutPropsMask` / `touchedPropsUnion`：该类/属性变更后可能影响的 CSS 属性并集（按 `rule.style` 的键离线收集，含 `ACTIVE_LAYOUT_PROPS` 判定——注意 `ACTIVE_LAYOUT_PROPS` 本身由规则属性得出，结合 §6.4 废除 `LAYOUT_CLASSES` 全局类名误伤后，改判「解析后受影响属性里有没有任一布局属性/字体继承属性/自定义属性 `--*`」）；
     - `affectsInherited`：受影响属性是否含 `INHERITED_PROPS`（`color`、`fontSize`、`fontFamily` 等）或 CSS 变量（`--*` / 含 `var()` 的值，影响 `_vars` 与继承变量链）；
     - `selectorDependencyBits`：选择器结构依赖位掩码——`SELF_ONLY`（只看自身 tag/id/class/attr/伪类，无结构伪类与组合符）、`HAS_SIBLING_COMBINATOR`（含 `+`/`~`——9 款实测 0）、`HAS_STRUCTURAL_PSEUDO`（含 `:first-child`/`:last-child`/`:only-child`/`:nth-*`/`:empty`/`:first-of-type` 等序位/空状态）、`HAS_HAS`（含 `:has(`——9 款实测 0）、`HAS_FIRST_LINE`（含 `::first-line`）。
2. **节点上的轻量缓存戳（每个 UINode 附加一个小整数元组字段，不污染可枚举 `_computed`）**：
   - `_computedRuleRev`：解析此 `_computed` 时所用的规则/选择器依赖版本（初始等于 `ACTIVE_RULES_VERSION` + 节点相关候选规则版本；若规则表本身没变，规则 rev 不变）；
   - `_computedMediaEpoch` 与 `_computedContainerEpoch`：解析时对应的媒体环境纪元与容器查询尺寸纪元。对不含任何 `rule.media` 候选规则的节点用位标记跳过 media epoch 检查（或只检查受影响 media 子集版本）；对不含 `rule.container` 候选规则的节点跳过 container 检查；
   - `_computedInheritRev`：解析此 `_computed` 时父节点的 `inheritRev`（或父链继承签名整数）；
   - 节点自身的 `inheritRev`：单调递增整数，表示「本节点的 `_computed` 中继承给后代的字段（`INHERITED_PROPS` 值集合 + `_vars` 内容 + `_inheritsColor`/`_currentColorRaw`）发生了变化」。
3. **写入侧行为（替代递归 `invalidateComputed`）**：
   - **`invalidateComputed`（通用入口改造）**：不再 `for (child) child.invalidateComputed()` 递归清 null，而是 O(1) 置本节点 `_selfStyleInvalid = true`（或写入一个预分配的 `styleDirtyList` 供批处理；**不立刻置 `_computed = null`**），同时根据触发源的 `affectsInherited` 位决定本节点是否带「继承可能变」标记；**子孙不立刻被遍历**，子孙的 `_computed` 保持原引用。
   - **`appendChild` / 结构变更**：替代粗暴 `APPEND_INVALIDATES_COMPUTED` 全递归：
     - 若模板/页面 `selectorDependencyBits` 中 `HAS_SIBLING_COMBINATOR` 与 `HAS_HAS` 均为 0（9 款游戏实测 `+`/`~`/`:has()` 全为 0！）且插入发生在末尾：末尾 append 按 `tree.js:2315-2325` 已写明的正确原理，**不改变任何现有兄弟的 `:first-child`、序号 `index` 或 `:nth-child` 匹配结果**，只可能影响 `:last-child`/`:last-of-type`/`:only-child`（仅当父原来只有 0/1 个子元素时）与父自身的 `:empty`——因此只需在离线规则预扫标记 `HAS_LAST_CHILD`/`HAS_ONLY_CHILD`/`HAS_EMPTY` 时才给父/相应兄弟打 `_structuralSelfInvalid` 位，**绝不调用全子树递归清 `_computed`、绝不调 `invalidateAncestorComputed()` 清整条祖先链**（因为 append 末尾不改变祖先链任何选择器匹配结果——`:has()` 与祖先属性选择器除外，而含 `:has()` 规则存在时由 `HAS_HAS` 标志显式升级处理）。
     - 若插入在中间或前面（`insertBefore` 非末尾）：只对受影响的兄弟区间（或 `:nth-*` 命中的兄弟集）打结构失效位，仍不触碰无关祖先的 `_computed`。
   - **`style` 写入（含 `TRANSITION_ANIMATABLE` 与 `removeProperty`）**：
     - 先把 `opacity`/`backgroundColor` 等写入也纳入同值 noop-skip（扩展 `:1011-1016` 去掉对 `TRANSITION_ANIMATABLE` 的无脑豁免，只保留「正在运行的 transition 不被同值写重启」的精确条件判断——用 `startTransition` 前检查现有 transition 状态而非把所有写都放过），同值且无 boot 键转内联需求时直接 return；
     - 值真变时写入 `style._values` 后：按被改属性 key 查静态属性分类表——若 key **非继承**（不在 `INHERITED_PROPS`、不是 `--*`）则只置 `node._selfStyleInvalid = true`（自身重算，不传染任何子孙！）；若 key **是继承属性或 `--*` 变量**则置 `node._selfStyleInvalid = true` 并标记 `_inheritDirtyCandidate = true`（延迟到重算时确认继承值真变了才 bump `inheritRev` 传染子孙），**不在写的那一刻递归调子孙函数**。`removeProperty` 在 `previous === undefined`（键本来就不在 `_values`）时直接返回，0 副作用。
4. **读取侧懒校验函数 `ensureComputedFresh(node)`（供 `baseLayoutStyleOf` `tree.js:2837`、`layoutStyleOf` `:2906` 上游、§钩子一 `shim.js:519` 以及其它直读 `_computed` 的内部点统一调用）**：
   - 快速路径（全部命中时 O(1)，0 级联计算）：`node._computed !== null && !node._selfStyleInvalid && node._computedRuleRev === ACTIVE_RULES_VERSION（或节点候选规则 rev） && mediaEpochOk(node) && containerEpochOk(node) && (parent == null || node._computedInheritRev === parent.inheritRev)` → **直接返回 `node._computed` 共享引用**（若父节点自己也是脏的，先递归确保父链已 `ensureComputedFresh(parent)` 再比较父 `inheritRev`——父链深度通常很浅且沿链走无数组分配，或按布局自顶向下顺序先父后子解析使父必然已最新，天然 O(1) 查父 `inheritRev`）。
   - 重算分支（任一校验失败才进入）：调 `resolveComputedStyle`（改造其内部使继承输入先确保父级 fresh）算出新 `next`，然后与旧 `prev = node._computed` 做 `sameComputedStyle(next, prev)`（`tree.js:3579-3602` 现成的逐字段 + `_inheritsColor`/`_currentColorRaw`/`_vars`/`important` 比较器）：
     - 若 `sameComputedStyle` 为真（例如 class 改了一个最终没生效/被覆盖的属性）：**保留旧 `node._computed` 引用不变**（只更新 `_computedRuleRev`/`_computedMediaEpoch`/`_computedInheritRev` 为当前最新版本戳、清 `_selfStyleInvalid`），并**不 bump `inheritRev`**——于是所有子孙的 `_computedInheritRev === parent.inheritRev` 仍然成立，**子孙一个都不需要重算**！
     - 若值有差异但**继承部分（`INHERITED_PROPS` 字段、`_vars`、`_inheritsColor`、`_currentColorRaw`）逐项比较完全没变**：更新 `node._computed`（可复用 `sameInheritedStyle` 辅助判断）但**不 bump `inheritRev`** → 子孙依然不重算；只有非继承值变化的节点自己拿到新 `_computed`（同时更新其 `_computedStale` 处理按原引用复用逻辑）。
     - 只有当继承字段确实变了时才 `node.inheritRev = (node.inheritRev + 1) | 0`，使子孙下次读取时因 `child._computedInheritRev !== node.inheritRev` 各自懒重算（并继续向下传递——只有继承链真正变化的分支才被波及，非继承分支整棵子树免疫）。
5. **不可变共享与正确性红线**：
   - 这套懒校验要求 `_computed` 对象一旦被解析出来就不再原地修改（`tree.js` 现全仓本就只整引用赋值或置 null，`docs/ARCHITECTURE-AND-VISION.md:76` 已核实；懒校验方案把「置 null」也去掉，改成保留引用 + 外部戳字段，原地不碰 `_computed` 内部字段），这与 IR 共享冻结 `_computed` 完全兼容。
   - 任何无法证明自包含的复杂选择器（如存在 `HAS_HAS` 即 `:has()`、`HAS_SIBLING_COMBINATOR` 即 `+`/`~` 时）：`selectorDependencyBits` 直接把失效范围升一级（结构变化时对相关父/兄弟标 `_selfStyleInvalid`，由它们各自重算后经继承签名决定是否再传下去），宁可多标几个 `_selfStyleInvalid` 也绝不漏失效——**漏失效导致旧样式留在屏幕上是 P0 正确性事故，懒校验的安全性优先于跳过重算的比例**。
   - 验收：对 9 款游戏巡检 + 动态类/style 翻转用例跑「懒校验路径」与「每次强制全树 `invalidateComputed` 清缓存重算」双模式对拍：节点 `_computed` 可枚举值与 `_vars`/`important` 必须 100% 等价、布局盒 ≤0.5px、Chrome Oracle 像素按 §1.2 判据过；同时检查 `WeakMap` 样式缓存命中率不因无谓置 null 下降。

#### §5.2.4（补充）共享冻结 `_computed` 的精确形状规范（在 §5.2 引用）

为保证懒实例化直接预填的 `_computed` 与 `resolveComputedStyle` 产物在 `Object.keys`、非枚举字段和 `sameComputedStyle`（`tree.js:3579-3602`）下完全同形状：

- **可枚举部分**：以 `{ ...INITIAL_STYLE }` 为基础，按与 `resolveComputedStyle` 完全相同的顺序叠加继承、`defaultDisplay`（`:3613`）、规则 `applyEntries`、内联样式（排除 `_bootRuleKeys` 后）、`var()` 展开、`currentColor` 解析（`:3743-3759`：`currentColor` 非透明 currentcolor 时替换 `COLOR_VALUE_KEYS` 中含 `currentColor` 的值，并记录 `currentColorRaw` 原 token 映射）、`accentColor` 规范化（`:3770` `normalizeAccentColor`）后的**全部字符串/值键**。严禁少键或多键：`sameComputedStyle` 在 `:3581-3586` 会检查 `Object.keys(next).length === Object.keys(prev).length` 且每个键在 `prev` 中存在——如果预计算快照漏了 `INITIAL_STYLE` 里的默认键或多塞了内部字段，每次重算都会被判不等而丢掉共享引用！
- **非枚举部分**（严格照抄 `tree.js:3761-3768` 的 `Object.defineProperty` 描述符——`writable` 未指定即默认 `false`、`enumerable: false`、`configurable: true`）：
  1. `important`：恒定义，`{ value: importantSetOrEMPTY_IMPORTANT_SET, enumerable: false, configurable: true }`（`:3761`，与 `EMPTY_IMPORTANT_SET` 常量同源）；
  2. `_inheritsColor`：恒定义，`{ value: inheritsColorBoolean, enumerable: false, configurable: true }`（`:3762`）；
  3. `_currentColorRaw`：**仅当存在非空 `currentColorRaw` 时定义**（`:3763`），值为 token 映射对象 `{ key: rawValue }`；无时不定义（`sameComputedStyle` `:3591` 以 `!!raw` 判有无，两者一致）；
  4. `_vars`：**仅当存在 `elementVars` 时定义**（`:3765-3767`），值为该元素解析后的自定义属性对象（在定义前若 `computedHasVar` 已调 `applyElementVariables(computed, elementVars)` 展开 `var()`，`:3766`）。
- **冻结与共享不可变**：
  - `Object.freeze(computed)` 深冻结要求：`important` Set 在挂上 `_computed` 后是只读的——已用脚本核实全仓 `.js`/`.mjs` 中 `important.add/delete/clear` 只出现在 `resolveComputedStyle` 的**局部变量 `important`** 构建期（`tree.js:3623` `let important = null` → `:3626` `important.add(name)`、`:3726` `important.delete(key)`），这两处都在 `:3761` 挂载到 `computed` 之前执行；挂载后所有消费点只调 `.has()`（如 `shim.js:582`、`tree.js:3599`），无任何原地修改。因此共享 `important` Set 安全（`EMPTY_IMPORTANT_SET` 共享亦安全）。`_vars` 对象若被节点独有使用，须确认下游无原地写 `_vars[key]`（全仓按 `_computed` 整体不可变约定执行）；共享缓存键含 `_vars` 内容哈希而非仅引用，避免不同节点变量对象内容相同时不必要复制，同时确保 `_vars` 内不引用可变的 DOM/state 对象（遵守 `docs/ARCHITECTURE-AND-VISION.md:31`「共享样式快照必须不可变且不含节点专属引用」）。
  - **预填 `_computed` 时同步把节点的 `inheritRev`、`_computedInheritRev`、`_computedRuleRev`、`_computedMediaEpoch`、`_computedContainerEpoch` 戳字段设为与当前环境一致的正确值**——否则工厂刚填好 `_computed`，懒校验一读因戳字段没初始化又被判过期重算，白共享了。模板 IR 预计算样式时同时产出静态 `inheritRev` 快照编号（与上下文指纹键中的继承签名对应），工厂填 `_computed` 时一并写入这些戳。

### 5.5 `syncPseudoElements`、`syncedLayoutVersion` 与 `_paintSource`/`PAINT_SOURCES` 时序铁律【代码实证 + 设计规范】

这三者是桥/懒实例化与 typora 现有布局、绘制主循环之间的三条「时间契约」，任何一条违反都会出现「DOM 明明有节点但画面不画」「改了文本却不重排」「L1 改字却触发整趟 layout」。

#### 5.5.1 `syncPseudoElements` 契约

- **调用时机**：`compat.layout(root, viewport)` 在 `compat/src/layout/index.js:93-104` 中第 **`:95` 行**先执行 `syncPseudoElements(root)`（定义于 `compat/src/ui/tree.js:2667`），然后才 `getBackend()` 与 `backend.compute(viewport, options)`（`:96-104`）。
- **它对 IR 桥的要求**：
  - 伪元素节点（`_pseudo` 为 `'::before'`/`'::after'` 的内部生成节点，由 `syncPseudoElements` 管理——它的内部结构增删会调 `recordStructureMutation(host, node, 'insert'/'remove')`，见 `tree.js:2774,2792,2821`）**不归 IR 组件模板所有**：离线 IR 模板与 `innerHTML` 桥的 keyed reconcile 在遍历 `_children` 时必须**跳过 `_pseudo` 非空的生成节点**（就像 `textContent` 过滤 `!child._pseudo` `tree.js:4335`、原 `innerHTML` setter 推 `previous` 只收 `nodeType !== 3` 但 `syncPseudoElements` 自己维护伪节点位置一样），绝不能把伪元素节点当成普通子节点拿去和模板节点配对、patch 或清掉！
  - 注意原 `innerHTML` setter 在收集 `previous` 时只过滤了 `nodeType !== 3`（`tree.js:4471-4472`）而没过滤 `_pseudo`——原 setter 依赖随后 `this.textContent = ''`（`textContent` setter 内部处理子节点）再靠下次 `syncPseudoElements` 重建伪元素。我们的桥在 key 配对时必须显式把 `_pseudo` 节点从业务子节点序列中隔离出来，挂载提交后由下一次 `compat.layout` 开头的 `syncPseudoElements(root)` 按真实宿主与最新 `_computed` 重新对齐伪元素，保证 `::before`/`::after` 顺序、文本与命中与 Chrome 一致。
  - 若 IR 走了 L2 直写 LK2 或 L1 直写而**不经过** `compat.layout`（跳过 `index.js:95` 的 `syncPseudoElements`）：只有当本次变更的组件模板预扫描确认**不含任何 `::before`/`::after` 规则或 `content` 属性依赖**（伪元素掩码 `pseudoMask === 0`）时才允许跳过；否则必须显式调用 `syncPseudoElements`（或走含它的局部布局入口）后再发增量，防止伪元素内容变更后没同步生成盒。

#### 5.5.2 `syncedLayoutVersion` 契约（`LAYOUT_VERSION` 与 dirty 位协同）

- **机制**（全部行号核实）：
  - `boot.js:1676` `let syncedLayoutVersion = -1;`；
  - `boot.js` `runPendingLayout(force)` 在 `:1757` 取 `const version = compat.layoutVersion();`（即 `tree.js:3405-3406` 的 `LAYOUT_VERSION` 整数，`layoutVersion()` 返回它）；
  - 早退条件两条：`boot.js:1756` `if (!force && (!root.dirty || !root.dirty.layout) && observerPending === 0 && !metricsRemeasure) return false;` 以及 **`:1758` `if (!force && version === syncedLayoutVersion && observerPending === 0 && !metricsRemeasure) return false;`**；
  - 正常执行完布局后在 `boot.js:1863` 写 `syncedLayoutVersion = version`；
  - `LAYOUT_VERSION` 只在这两处递增：`markDirtySource` 中 `if (kind === 'layout') { this.dirty.layout = true; LAYOUT_VERSION += 1; }`（`tree.js:5179`）与 `markDirtyAggregate` 同式（`tree.js:5201`）。
- **铁律**：
  - **需要重排的 IR 桥提交（结构变化、文本固有宽变化、布局相关 `style` 属性变化）**：必须让 `LAYOUT_VERSION` 发生递增（通过官方 `markDirty('layout')`/`markDirtyAggregate('layout')` 或在批量提交入口里一次显式递增 `LAYOUT_VERSION` 并标脏）**并且**保证 `root.dirty.layout` 被置位（或 `observerPending` 非零）以及 observer 记录非空（§5.3.2 已证 `records.length===0` 会在 `rust-backend.js:2173` 空跑）。绝不能只改 `_children`/`_text` 而忘了递增 `LAYOUT_VERSION`——否则若 `root.dirty.layout` 恰好已是 false，`:1756`/`:1758` 双双早退，布局整段跳过且 `syncedLayoutVersion` 不更新假象掩盖问题。批量 N 个节点构建时无需让每个节点把 `LAYOUT_VERSION` 加 N 次，在挂载提交函数里统一调一次正式根级/源级标脏接口（加一次 `LAYOUT_VERSION`）即可。
  - **不需要重排的 IR L1 槽位直写（纯文本同宽 patch 进常驻动态批、盒不变）**：反过来必须**严禁递增 `LAYOUT_VERSION`**、**严禁**把 `dirty.layout` 或 `root.dirty.layout` 置成 true（否则 `boot.js:1998` 的 `layoutDirty` 变 true → 触发 `runPendingLayout` → `layoutMs` 非零、`LAYOUT_VERSION` 变 → 违背 M1 L1 `kernel_step` 次数 = 0 与零布局开销的设计目标；注意 `markDirtySource('paint')` 在 `tree.js:5179` 因 `kind !== 'layout'` 不加 `LAYOUT_VERSION` 且 `:5177` 会置 `dirty.paint = true`——但即便如此若走 `scene.paint` 老路也会把节点标进 `PAINT_SOURCES` 触发 collect，所以 TextSlot L1 应直接更新常驻动态实例批而不走 `markDirtySource` 入 `PAINT_SOURCES` 的路径，与 `04-LAYOUT-AND-TEXT-PIPELINE.md` §6.2.4 一致）。

#### 5.5.3 首次 scene 收集完成前不清 `_paintSource`/`PAINT_SOURCES` 时序铁律（铁律中的铁律）

用已核实的完整代码链说明为什么这条是铁律【代码实证】：

1. **`_paintSource` 与 `PAINT_SOURCES` 的生命周期**：
   - `PAINT_SOURCES` 是 `tree.js:29` 的全局 `Set`；节点被标脏源时 `_paintSource = true`、`PAINT_SOURCES.add(this)`（`tree.js:5194-5195`）。
   - 在布局阶段 `boot.js:1842-1858`：`runPendingLayout` 先调 `compat.peekPaintSources()`（`tree.js:469-471` **非破坏**返回当前 Set 副本），过滤 `source._paintSource && source.dirty && source.dirty.layout` 挑出 `layoutSourceNodes`（`:1856`），然后 `:1862` 调 `clearLayoutSources`——它只把 `source.dirty.layout = false`（`tree.js:3391`），**故意不清 `_paintSource`**（`:3382` 注释「同步排版已经跑过：只清源节点上的 layout 标记，保留祖先聚合标记给下一帧」）。
   - 到绘制帧 `boot.js:2008`：才调用 `compat.takePaintSources()`（`tree.js:463-467`：返回 `Array.from(PAINT_SOURCES)` 后执行 **`PAINT_SOURCES.clear()`**）拿到 `trackedPaintSources` 作为 `paintSources` 传给 `scene.paint(...)`（`:2008,2023`），并同时传入 `layoutSourceNodes`（`:2032`）与 `clearDirty` 回调（`:2024-2029`）。
2. **`scene.paint` 如何依赖 `_paintSource` 和 `itemByNode`**（`src/page/scene.js`）：
   - 布局脏分支：`scene.js:3762-3769` 取 `options.layoutScopes` 与 `tracked = options.paintSources`，调 `recollectScopedIncremental(scopes || [], tracked, options.layoutSourceNodes, deltaScoped)`（`:3769`）做局部收集；若守卫不过（`deltaScopeGuardNeedsFull` 等 `:3773-3782`）回退 `fullCollect`。
   - 纯绘制脏分支（`layoutDirty` 为 false 而 `treeDirty` 为 true，`:3784` 起）：检查 `tracked = options.paintSources`（`:3791`），若它是非空数组则逐个节点检查：
     - `:3795` `if (!node || (!node._paintSource && !node._styleAffectedSource) || !isElement(node)) continue;` —— **`_paintSource` 已被提前清成 false 的节点在这里被直接跳过**；
     - `:3796-3798` 检查节点是否还 attach 在 `root` 下，不 attach 跳过；
     - `:3799` `if (!itemByNode.has(node)) { usable = false; break; }` —— 只有在节点**通过了 `:3795` 检查**之后才检查它是否已有 `item`；若它是新节点（`itemByNode` 还没它）且 `_paintSource` 仍为 true，会让 `usable = false` 触发回退全树扫描（`:3804-3814`）；
     - 若其他正常 tracked 节点使 `sources.length` 非空且 `usable` 保持 true，则 `usedTracked = true`（`:3802`），`scene` 直接按这份 `sources` 做局部收集而不扫全树；
     - 若走回退扫描（`:3806-3814`），也是栈扫描全树只收 `if (node._paintSource || node._styleAffectedSource) sources.push(node)`（`:3812`）——**同样只收 `_paintSource` 仍为 true 的节点**！
   - 最后只有在 `scene.paint` 的正常清理阶段调 `options.clearDirty(node)`（`boot.js:2024-2029` → `clearDirtyNodes` `tree.js:472-489`）时才执行 `cursor._paintSource = false;`（`tree.js:481`）清掉 `_paintSource` 并清 `dirty` 标记。

- **提前清的两种致命后果**：
  - 若节点 A 有 item 且 `_paintSource=true`，新挂载节点 B（`itemByNode` 里还没有它）的 `_paintSource` 被提前清成 false：`:3795` 会把 B **静默跳过而不设 `usable=false`**（它连 `:3799` 检查都走不到），于是 `A` 让 `sources.length=1` 且 `usable=true` → `usedTracked=true` → scene **只局部收集 A，彻底漏掉新节点 B**（画面上新卡/新文本直接不出现，直到某次偶然 `fullCollect` 才冒出来）！
  - 即使没有 A 导致回退全树扫描，`:3812` 的扫描条件 `node._paintSource || node._styleAffectedSource` 同样会因 B 的 `_paintSource` 被提前清掉而漏掉 B。布局阶段同理，`boot.js:1856` 若看到 `_paintSource` 已 false，B 不会进 `layoutSourceNodes`。
- **铁律规范条文（逐字执行）**：
  1. 对任何新建挂载或原地 patch 的组件子树，从在 `PAINT_SOURCES` 登记 / 设置 `_paintSource = true` 起，到 **`scene.paint` 完成本轮对该子树的收集（其全部应有 `item` 已写入 `items` 与 `itemByNode`、包含它们的静态段已刷新或进入保留态绘制流）且 `scene.paint` 执行完本轮 `clearDirty` 清理**为止，**禁止**桥、`attachCompiledSubtree`、G0 或 IR 层执行以下任何操作：
     - 写 `_paintSource = false`（或调用任何内部会把 `_paintSource` 置 false 的清理函数）；
     - 调用 `takePaintSources()`（`tree.js:463` 会清空全局 `PAINT_SOURCES`）抽干列表——只允许用非破坏的 `peekPaintSources()`（`tree.js:469`）观察；
     - 调用 `clearDirtyNodes(...)`（`tree.js:472-489`）或 `node.clearDirty()`（`tree.js:5215`）提前清节点 `dirty`/`_paintSource`；
     - 以「提速/防止重复收集」为由手动把 `item` 塞进 `itemByNode` 伪装已收集（必须走正常 scene `collect`/局部收集函数建 `item`）。
  2. 与 §5.3.1「离屏预建阶段绕开 `appendChild` 不入 `PAINT_SOURCES`」的关系必须写清、绝不矛盾：
     - **离屏预建段**（子树还没接 root、对游戏和 scene 不可见）：通过不调用 `appendChild`/`markDirtySource` 使离屏内部节点**根本不进入 `PAINT_SOURCES`**——这是消除垃圾噪声，完全正确；
     - **接 root 提交后（子树对 scene 可见）**：对挂载根/受影响源节点通过一次标准标脏入口**显式设置 `_paintSource = true` 并加入 `PAINT_SOURCES`**（新节点、确需重收的源），然后**完整保留到上述首次 scene 收集完成**。不能因为离屏阶段绕开了 `PAINT_SOURCES`，接 root 后就把挂载源该有的 `_paintSource` 也一并省掉或提前抹掉——那会直接踩中上面的漏收分支（若担心 scene 走 `layoutDirty` 分支由 `layoutScopes`/`rebuild` 已覆盖，也必须保证要么 `fullCollect`/包含新子树的 scope 重收确实覆盖了该挂载子树且经验证 `item` 齐全，要么保留 `_paintSource` 到 `clearDirty`——默认规范一律保留 `_paintSource` 到 `clearDirty`，最保守且逻辑自证）。
  3. 验证手段：在桥的测试钩子中记录每个挂载节点的 `_paintSource` 置位→清除时间戳与 `itemByNode.has(node)` 状态——断言**任何节点的 `_paintSource` 由 true 变 false 的那一刻，要么它是非元素/已移除节点，要么 `itemByNode.has(node)` 已为 true（且需要重收的样式/内容已同步进对应 item）**；违例立即在调试构建中抛错抓现场（生产构建只计数不抛错）。

---

## 6. 事件与 DOM P0 契约修正清单

> 下列每一项都同时给出「现状缺陷代码锚点（`c8b2f04` 实证）→ Chrome 目标语义 → 修正规范与验收对拍点」。所有修正均在 compat/shim/events 层完成，不改 `games/*`，并以 §1.2 的原版 Chrome Oracle 双跑 P0 行为对拍 100% 通过作为验收准绳。

### 6.1 总览表【代码实证 + 设计规范】

| P0 项 | 现状缺陷锚点（`c8b2f04`） | Chrome 目标语义与修正要点 |
|---|---|---|
| capture / once / stop 两态分离 | `tree.js:4842-4864,4875-4965`；`shim.js:465-492,1183-1189` | 统一监听器记录与三阶段传播模型，分离 `stopPropagation` 与 `stopImmediatePropagation`（详见 §6.2.1） |
| 多指 `pointerId`/`pointerType` 与 pointer capture | `events.js:184,218,386,429,460,500`；`shim.js:401-410`；`canvas.js:555-557` | 多指追踪、`pointerType` 正确标注、真实捕获路由（详见 §6.2.2） |
| `contextmenu` | 全 `compat/src` 检索 `contextmenu` **0 匹配**（无任何派发） | 补平台右键/长按到 `contextmenu` 派发及 `preventDefault` 语义（详见 §6.2.3） |
| `inert` | 全 `tree.js` 无 `inert` getter/setter；`hitTestAt`/`nearestInteractive`/`focus` 均不检查 `inert`（`events.js:131-174`、`tree.js:4994-5008`） | 实现 `inert` 反射属性与交互/焦点/命中屏蔽（详见 §6.2.4） |
| `elementFromPoint` | `shim.js:757-763,845-851` + `compat/src/boot.js:8-11` | 对齐视觉坐标、无多余强制 flush、G0 命中一致（详见 §6.2.5） |
| `ResizeObserver` 重发 | `shim.js:283-312` 仅 `observe` 后微任务报一次 | 按观察尺寸变化去重重发（详见 §6.2.6） |
| `dataset` `deleteProperty` | `tree.js:4307-4328` 无 `deleteProperty` 陷阱 | 补 `deleteProperty`/`getOwnPropertyDescriptor`/`ownKeys` 完整语义与字符串值转换（详见 §6.3） |
| `setAttribute` / `img.src` / `className` 同值短路 | `tree.js:4728-4747`（无短路）、`4025-4032`（无短路）、`913-927`（`ClassList.value` 无空变更短路）、`Style` set `:1011-1016`（`TRANSITION_ANIMATABLE` 豁免短路） | M348 后：同值仍写宿主存储（`attrs`/`_id`/`_classAttr`）使标准 `MutationObserver` 可见并投递 Chrome 同款 attributes 记录，但返回 `changed:false`/`dirty:'none'`、无 `markDirty`/`recordMutation` 钩子、不重载图片（详见 §6.3.2） |
| 废除 `LAYOUT_CLASSES` 全局类名误伤 | `tree.js:2290,2295-2313,872,884,919` | 改按解析后受影响属性是否含布局/继承键判脏（详见 §6.4） |
| `:hover` / `:active` 独立伪状态位 | `events.js:3-4,205-230`；`tree.js:1478,1481,2489-2498` | 从假类 `_classes` 剥离到独立状态位（详见 §6.5） |

### 6.2 事件模型修正细则

#### 6.2.1 capture / once / stop 两态分离（`stopPropagation` vs `stopImmediatePropagation`）

【代码实证现状缺陷】：

1. **监听器记录没有 `capture`、重复注册不去重**：
   - `UINode.addEventListener`（`tree.js:4842-4857`）存 `const record = { handler, once };` 然后 `this._listeners.get(type).add(record)` —— `Set` 里放的是**每次新建的 `record` 对象**，所以同一个 `handler` 对同一 `type` 调两次 `addEventListener` 会被加进 **2 个不同 record**！而 Chrome DOM 规范对相同 `(type, callback, capture)` 的重复注册**忽略第二次**（不增加监听数）。此外 `options` 里的 `capture` 被完全忽略（没读 `options.capture`），`once` 虽然存了但移除逻辑有缺陷（见下）；`handleEvent` 对象监听器（`{ handleEvent(e) {} }`）在 `:4843` 被 `if (typeof handler !== 'function') return;` **直接拒收**（Chrome 支持 `addEventListener(type, listenerObject)` 只要它有 `handleEvent` 方法——`shim.js:488` 的 `dispatchTo` 支持 `handleEvent`，`UINode` 反而不支持，两边不一致！）。
   - `UINode.removeEventListener`（`tree.js:4858-4864`）遍历 `records` 删除**所有 `record.handler === handler` 的项**，不区分 `capture`、也不管是不是本次调用匹配的那一条——例如先 `{capture:true}` 注册再默认注册，调 `removeEventListener(type, fn)`（默认 capture=false）会把 capture=true 的监听也误删掉（Chrome 只删 `capture` 标志匹配的那条）。同时 `{ once: true }` 触发时 `tree.js:4927` 调 `node.removeEventListener(evt.type, handler)` 会把同 handler 的其他非 once 注册也一并删光。
   - `document`/`window` 监听器（`shim.js:465-492` 的 `addListener`/`removeListener`/`dispatchTo`）更简化：`store` 是 `Map<type, Set<handler>>` 直接存函数引用本身（`:469-470`），`addListener` 只看 `options.signal` 和 `signal.aborted`（`:467-468`）并在 `signal` 上挂 `abort` 移除（`:471-475`），**完全没读 `options.once` 和 `options.capture`**——因此给 `window`/`document` 绑 `{ once: true }` 的监听器在 shim 里**永远不移除、每次都触发**；`Set<handler>` 存函数本身还导致同一函数以 `capture:true` 与 `capture:false` 各注册一次无法共存（去重/移除都只按函数引用，`:470,477`）。`dispatchTo`（`:484-492`）在函数/`handleEvent` 对象分支循环里只检查 `shouldBreakImmediate(event)`（`:486,489`）——该判定定义在 `:480-483`（`__typoraDisableStopImmediatePropagation !== true` 时，`immediatePropagationStopped === true` 或「平台普通对象 `stopImmediatePropagation` 只置 `propagationStopped` 且未置 `cancelBubble`」均视为立即停止），并不在函数体内检查 `cancelBubble`/`propagationStopped`；`document→window` 尾段由 `compat/src/dom/shim.js:1183-1189` 的 `setEventBubbleTail` 回调把头：仅当元素冒泡到 `documentElement`/`head`（`:1184`）且 `!(event.cancelBubble || event.propagationStopped)`（`:1185`）才调 `dispatchBubblePhase(documentListeners, ...)`（`:1186`，实现在 `:1172-1182`，循环内同样只认 `shouldBreakImmediate`），document 跑完后再检查一次 `cancelBubble || propagationStopped`（`:1187`）才派发 `windowListeners`（`:1188`）。也就是说 document/window 存储层既没有 `capture`/`once`，也不实现「停止后仍执行同节点后续监听器」的层次（尾段只在进入 document/window 前门控）。
2. **传播只有冒泡一阶段，且 `stopPropagation` 与 `stopImmediatePropagation` 混为一谈**：
   - `UINode.dispatchEvent`（`tree.js:4875-4948`）直接从 `this` 开始沿 `parentElement` 向上冒泡（`:4903-4942`），**没有 `window → document → html → body → ... → target` 的捕获阶段**（`addEventListener` 存的 `capture` 不存在，循环也不分 capture 监听与 bubble 监听）；`evt.eventPhase`（`CAPTURING_PHASE=1`/`AT_TARGET=2`/`BUBBLING_PHASE=3`）也未设置维护（`ShimEvent` `:358-381` 没有 `eventPhase` 字段）。
   - `stopPropagation` 与 `stopImmediatePropagation` 在 UINode 循环里**没有区别**：`:4898-4900` 给普通对象补的 `stopPropagation` 设置 `cancelBubble = true; propagationStopped = true`；`ShimEvent.stopPropagation`（`shim.js:377`）也设 `propagationStopped = true; cancelBubble = true`，`ShimEvent.stopImmediatePropagation`（`shim.js:378`）设 `immediatePropagationStopped = true` 并调 `this.stopPropagation()`（于是同样设了 `propagationStopped`）。然后 `tree.js:4928-4930` 的**同一节点监听器循环内**每次 handler 执行后判断 `if (evt.cancelBubble || evt.propagationStopped) { stopped = true; break; }` —— **于是只要调了标准 `e.stopPropagation()`，`tree.js:4929` 就在当前节点上 `break` 跳出剩余监听器循环，把同节点还没跑的其他监听器也掐掉了**！Chrome 标准：`stopPropagation()` **只阻止向其他节点（捕获后续或冒泡祖先）传播，绝不阻止同一节点上排在后面的其他监听器执行**；只有 `stopImmediatePropagation()` 才同时阻止当前节点剩余监听器。（c8b2f04 只在 shim 的 document/window 派发辅助 `shim.js:480-483,1172-1182` 里用 `shouldBreakImmediate` 对 `immediatePropagationStopped` 做了局部区分，`UINode.dispatchEvent` 元素循环本体尚未采用。）而 `on*` 属性处理器（`:4933-4937`）也在同一个循环链上受 `stopped` 影响，顺序也与 Chrome（`on*` 按设置顺序参与监听器序列）有出入。此外 `:4898` 只在 `stopPropagation` 不存在时补方法，**从不给普通对象合成事件补 `stopImmediatePropagation` 方法**——平台指针合成事件是普通对象字面量（`events.js:378-392` `{ type:'pointerdown', ..., bubbles:true }` 没有 `stopImmediatePropagation`），游戏 handler 若调 `e.stopImmediatePropagation()` 直接 **TypeError**！同理 `ShimEvent.preventDefault`（`shim.js:373-375`）要求 `cancelable=true` 才置 `defaultPrevented`（这符合 Chrome），但 `tree.js:4884` 给普通对象补的 `preventDefault` 是无条件 `defaultPrevented = true`（不查 `cancelable`）——两条路径对 `cancelable:false` 事件处理不一致！
   - 去重快照循环 `for (const record of [...records])`（`:4923`）复制了数组：如果前一个监听器用 `removeEventListener` 移除了后面某个监听器，Chrome 规范规定**已被移除的监听器在本次派发中不应再被调用**（监听列表在派发时是动态检查移除的），而复制数组后直接 `handler.call` 不做 `records.has(record)` 存活检查（`:4924-4928`），会把刚被移除的监听器也执行一遍。

【修正规范】（对 `UINode`、`document`、`window` 三个监听器存储体统一用同一套 `ListenerList` 语义）：

- **存储结构**：`Map<type, ListenerRecord[]>`（或保持可迭代 Set 但 `record` 按 `(handler, capture)` 复用查找去重——数组小列表线性查找更直观且去重精确，记录字段 `{ handler, capture: !!capture, once: !!once, passive: !!passive, signal, removed: false, invoke: ... }`）：
  - `addEventListener(type, callback, options)`：
    - `callback` 为 `null`/`undefined` 忽略；是函数或含可调用 `handleEvent` 的对象均接受（修 `:4843` 与 `shim.js:466`）；
    - 归一 `options`：布尔值视为 `capture`（兼容老式 `addEventListener('x', fn, true)` 布尔第三参——`tree.js:4844` 与 `shim.js:467` 目前只认 `typeof options === 'object'`，传布尔 `true` 时 `options.signal` 为 undefined 而 `capture` 丢失！补布尔 options 解析），对象读 `capture`/`once`/`passive`/`signal`；
    - `signal && signal.aborted` 不注册（保留现有 `:4847` 正确行为）；
    - **查重**：在该 `type` 的列表中查找是否已有 `r.handler === callback && r.capture === capture && !r.removed` —— 若已有则**直接返回不重复添加**（Chrome 规则：只要 `(type, callback, capture)` 三元组相同即忽略，不比较 `once`/`passive`/`signal`）；
    - 否则 push 新 record，并为 `signal` 绑 `{ once: true }` 的 `abort` 监听移除本 record。
  - `removeEventListener(type, callback, options)`：解析同一 `capture` 布尔，只把匹配 `r.handler === callback && r.capture === capture` 的 `r.removed = true`（并从列表剔除/惰性跳过）——**绝不删除其他 `capture` 值的注册项**。
  - 三阶段派发（统一 `dispatchDOMEvent(target, evt)`，供 `UINode`、`document`、`window` 共用）：
    - 构造传播路径：`target` 的祖先链（到 root / documentElement）→ `document` → `window`；若 `!evt.bubbles` 则只有 `target` 阶段（捕获路径仍按 DOM 规范：非冒泡事件捕获阶段依然触发祖先 capture 监听器！注意 Chrome 中非 `bubbles` 事件如 `focus` 在捕获阶段仍会经过祖先 capture 监听器到达 target，只是不冒泡回祖先——不能因 `bubbles:false` 连 capture 阶段也跳过，这是常见错误，写准规则：捕获阶段总是执行到 target，冒泡阶段仅当 `bubbles` 为 true 时从 target 执行回祖先与 document/window；`AT_TARGET` 阶段 `target` 上 capture 与 bubble 监听器均触发（现代 DOM 规范在 target 处两者都按注册顺序触发，不按 capture 先后分两轮——严格按 WHATWG DOM 标准：在 target 阶段，捕获与非捕获监听器按**注册顺序**一起触发，`eventPhase === AT_TARGET`！）。
    - 阶段设置：`evt.eventPhase`（1/2/3，派发结束回 0）、`evt.currentTarget`（当前处理节点，`defineEventField` 支持只读原型字段覆盖沿用 `:4918` 现法）、`evt.target`（初始 dispatch 目标，不被中途 `retarget` 除非 Shadow DOM——本项目无 Shadow DOM，`target` 保持起点）、`evt.composedPath`（返回 `[target, ...ancestors, document, window]` 快照函数而非 `ShimEvent:379` 的 `[target]` 单元素数组）。
    - 遍历当前节点监听器时：只调用 `r.capture === (phase === CAPTURING)` 的监听器（target 阶段除外按上述注册序）；调用前检查 `r.removed` 是否为 true（跳过已被本次派发中先前监听器移除的项，不依赖死数组快照）；对 `{ once: true }` 的项在**调用它之前**从列表摘除（`r.removed = true` 并 splice，只摘这一个 record 本身，不影响同 handler 其他 record）。
    - **两态停止分离**：
      - `stopPropagation()` → 只置 `propagationStopped = true`（映射到 `cancelBubble = true` 用于旧代码读取，但**内部传播决策只认新内部旗标 `__propStop` 与 `__immStop` 分离**——因为旧代码常把 `cancelBubble` 当 stopPropagation 别名读取，保留兼容同步：`stopPropagation` 设 `propagationStopped=true, cancelBubble=true`；内部循环不再用这两个字段决定是否跳出当前节点监听器循环！）；
      - `stopImmediatePropagation()` → 置 `immediatePropagationStopped = true`（内部 `__immStop = true`），并调用 `stopPropagation()` 的同等置位；
      - **当前节点监听器循环只在 `__immStop === true` 时 `break`**（`:4929` 改为判内部立即停标志，**不看 `propagationStopped`/`cancelBubble`**）——这保证同节点后续监听器在 `stopPropagation()` 后照常执行；当前节点所有该跑的监听器跑完后，外层传播循环在 `__propStop || propagationStopped` 为 true 时不再前往下一个祖先/document/window；
      - 给普通对象合成事件在统一入口补齐全部四个标准方法：`preventDefault`（检查 `evt.cancelable !== false`，修 `:4884` 无条件置位问题）、`stopPropagation`、`stopImmediatePropagation`（修缺方法 TypeError）、`composedPath`，同时保留调用方原本已实现的原型方法不被覆盖（`:4883,4898` 已判断 `typeof !== 'function'` 则补，保留此判断）。
      - `on<event>` 属性处理器整合进该节点的监听器有序列表（设置 `el.onclick = fn` 时对应一个虚拟监听器记录，重复赋值替换不叠加，位置按首次赋值或规范行为；P0 保证 `onclick` 与 `addEventListener` 都会触发且不重复执行同一赋值，`tree.js:4912,4933` 现在的每次循环另读 `node['on'+type]` 改为统一调度）。若 `passive:true` 监听器调 `preventDefault()` 忽略（修 `ShimEvent` 支持 `passive` 内部标记）——按 Chrome 规范执行。
    - `dispatchEvent` 返回值：`!evt.defaultPrevented`（沿用 `:4965` 正确语义）；原生 input `checkbox` 翻转与 `preventDefault` 回滚逻辑（`tree.js:4888-4894,4950-4957`）保留在与统一派发衔接的正确位置（在监听器前翻转、派发后检查 `defaultPrevented` 回滚并按 Chrome 决定 `input/change` 是否派发——现有 `#215` 已验证逻辑不动，只把它的调度嵌入新三阶段结束钩子上）。

#### 6.2.2 多指 `pointerId` / `pointerType` 与 pointer capture

【代码实证现状缺陷】：

- `createInput` 在 `events.js:184` 硬编码 `const POINTER_ID = 1;`，注释（`:182-183`）自承「合成指针事件共用一个 `pointerId`：游戏在 pointerdown 记下它，并在 pointermove/up/cancel 上按 id 过滤；缺字段会让松手链静默失效（PAT-32）」。随后在 `pointerdown`（`:386-388`）、`pointercancel`（`:429`）、`pointermove`（`:460`）、`pointerup`（`:500`）全部硬编码 `pointerId: POINTER_ID, pointerType: 'mouse', isPrimary: true`——**手指触摸派发出来的指针事件竟然标 `pointerType: 'mouse'` 且所有手指共用一个 id=1**！
- `toLocal`（`events.js:215-223`）取坐标只读 `event.changedTouches?.[0] || event.touches?.[0]`——**只处理手指列表里的第一根手指**，平台 `onTouchStart/Move/End` 一次回调里若带多根 changedTouches 或双指同时按下/移动，其他手指完全被忽略；`touches`/`changedTouches` 原样挂在事件对象上（`:389-390,430,461,502`）但没有逐指生成独立的 `pointerdown`/`pointermove`/`pointerup`。
- `ShimPointerEvent`（`shim.js:401-410`）与平台字面量脱节：`new PointerEvent(type, init)` 默认 `this.pointerId = Number(init.pointerId) || 1`（传 `pointerId: 0` 也会被 `|| 1` 变成 1——Chrome pointerId 可以是合法整数含特定值）、`pointerType: init.pointerType || 'touch'`（`:405` 默认 `'touch'` 而 `events.js` 硬编码 `'mouse'`，两个默认值相反！），`isPrimary: init.isPrimary !== false`（恒默认 true，多指非主指应为 false）。另外 `events.js` 派发的是**普通对象字面量而非 `ShimPointerEvent` 实例**（`:378,458,498`），导致 `e instanceof PointerEvent` 为 false（`PointerEvent` 原型方法如 `getCoalescedEvents` 也不存在），`events.js:496` `dispatchEvent` 入口才现补 `preventDefault/stopPropagation`。
- **pointer capture 形同虚设或缺失**：
  - `UINode` 类上**没有实现 `setPointerCapture`/`releasePointerCapture`/`hasPointerCapture`**（全 `compat/src` 只在 `dom/canvas.js:555-557` 有 `node.setPointerCapture = () => {}; node.releasePointerCapture = () => {}; node.hasPointerCapture = () => false;` 三个空函数桩！）；
  - 后果直接体现在游戏代码里：`clash-royale` 在普通按钮 `UINode` `el` 上调 `el.setPointerCapture(e.pointerId)`（`games/clash-royale/src/main.ts:550`）→ `el.setPointerCapture` 是 undefined → 抛 `TypeError` → 被 `try { ... } catch { /* ignore */ }` 静默吞掉，`releasePointerCapture` 同样在 `:568` try/catch 吞掉；`boxhead` 在 `stick.base` 普通元素上调（`games/boxhead/ui/touch-controls.js:221`）也靠 try/catch 吞 TypeError；7 款在 `canvas` 上调的则是调到 `canvas.js:555` 空桩函数什么都不做（无捕获效果）。
  - 捕获语义缺失的实际影响：当前 `events.js` 在 `onTouchMove` 用 `pressed`（pointerdown 时的 `nearestInteractive` 命中节点 `:352-353`）作为 `target`（`:454`），`onTouchEnd` 用 `const target = pressed || hit`（`:495`）——平台 touch 路径下碰巧用 `pressed` 把 move/up 发回按下节点，但① `nearestInteractive` 只找带监听器的最近祖先，若游戏把 `setPointerCapture` 调在另一个特定元素（如 `canvas` 或容器）上，捕获目标并不是 `pressed`；② 滚动接管时（`events.js:426-434`）直接给 `pressed` 发 `pointercancel` 并清 `pressed=null`——浏览器里如果该元素有 pointer capture，浏览器开始原生滚动时确实发 `pointercancel` 并释放捕获，但如果没有 capture 而手指移出元素，捕获目标仍应持续收到事件；③ 手动 `new PointerEvent('pointerdown', ...)` 派发的合成事件完全不进 `events.js` 的 `pressed` 路由，`pointerId` 捕获无从匹配（`switch-lab` 中 `pointer-charge-release` 用例源码注释也专门记录了 platform literal 事件 `pointerId` 链的坑）。

【修正规范】：

1. **平台触摸点逐指映射成多指针流**：
   - 为平台触摸维护 `activeTouches: Map<identifier, { pointerId, x, y, target, captureTarget }>`（`identifier` 取平台 touch 对象的 `identifier` 字段，缺省时按 slot 分配稳定序号）：每根按下手指分配**互不相同的递增 `pointerId`**（例如从 `2` 起递增、永不复用同活动期 id，`1` 可保留给鼠标主指针），第一根主手指 `isPrimary: true` 后续手指 `isPrimary: false`；触摸来源的事件 `pointerType: 'touch'`（若平台明确是鼠标事件注入则 `'mouse'`、`pointerType` 与实际输入源一致，**绝不把 touch 标成 `'mouse'`**）；抬起后回收 id 但不同步复用导致串链。
   - `onTouchStart`/`onTouchMove`/`onTouchEnd`/`onTouchCancel` 对 `changedTouches` 中的**每个 touch 点分别生成一次独立的 PointerEvent**（实例化 `ShimPointerEvent` 或带完整原型的兼容 `PointerEvent` 对象，使 `e instanceof PointerEvent` 为 true，字段含 `pointerId`/`pointerType`/`isPrimary`/`width`/`height`/`pressure`/`tiltX`/`tiltY` 默认与平台输入一致、正确的 `clientX/clientY/pageX/pageY/screenX` 经 canvas 偏移换算后保留浮点精度）。`touches`/`targetTouches`/`changedTouches` 同步生成对应 `Touch` 对象列表保持 touch 事件兼容。9 款游戏源码中 `addEventListener('touchstart'|'touchmove'|'touchend'|'touchcancel')` 直接监听计数均为 **0**（平台触摸回调只经 `events.js` 转成 pointer 事件），但规范仍要求 touch 事件字段同步正确，以覆盖判定集夹具与未来游戏。
   - `events.js` 内部滚动 slop 与手势状态（`scrollGesture` 绑定单根手指的 `pointerId` 与起始坐标）只跟踪主手势指（第一根活动手指）；第二根手指同时按下时不重置 `startPoint`/`pressed`（现在全局只有一个 `pressed`/`startPoint` 变量 `:186-188`，第二根手指按下会覆盖第一根的 `pressed` 和 `startPoint`！必须改成 **按 `pointerId` 键控的 `activePointers: Map<pointerId, { pressed, startPoint, lastPoint }>`** 替代单一全局 `pressed`/`startPoint`——这是多指能并存的关键改造，否则手指 B 按下会把手指 A 的 `pressed` 顶掉，手指 A 松开时找不到正确的按下节点！）。
2. **`UINode` 级 pointer capture 表与事件路由**：
   - 在 shim/events 层实现文档级 `pointerCaptures: Map<pointerId, UINode>` 并在 `UINode.prototype` 实现三个方法：
     - `setPointerCapture(pointerId)`：校验 `pointerId` 对应当前处于活动按下状态的指针（Chrome 对不活动的 pointerId 抛 `NotFoundError`——9 款有的用 try/catch 包，有的如 fruit `games/fruit-ninja/src/main.ts:410` `canvas.setPointerCapture(event.pointerId)` 在 `pointerdown` 里调，此时 pointer 确实 active 不抛错；合成测试里若 `pointerId` 非 active 按 Chrome 规范处理并以 Oracle 对拍）；把 `pointerCaptures.set(pointerId, this)` 记录捕获目标；
     - `releasePointerCapture(pointerId)`：若当前捕获目标为该节点则删除（否则不报错）；
     - `hasPointerCapture(pointerId)`：返回 `pointerCaptures.get(pointerId) === this`（布尔值）。
   - 替换 `canvas.js:555-557` 的空桩为同一套真实实现（canvas 节点也继承/挂载同一方法，不再恒 `() => false`）。
   - **事件派发路由优先级**（对每次指针 `pointerdown/move/up/cancel`）：先查 `pointerCaptures.get(pointerId)`——若存在且捕获元素仍连接在文档树（非 detached）则 **事件 `target` 强制为该捕获元素**（`currentTarget` 沿其祖先冒泡，不再按坐标 `hitTest` 选目标）；否则按坐标 G0/`hitTestVisual` 命中（`pointermove` 在按下期间未捕获时仍按当前目标 hit 规则，浏览器 `pointerdown` 后隐式捕获对 touch 指针默认生效：touch 在 Chrome 中 pointerdown 有**隐式 pointer capture**——规范上 touch pointer 在 down 时隐式捕获到 down target 直到 up/cancel！因此平台 touch 路径上 `pointermove`/`pointerup` 默认路由到该指自己的 `pointerdown` target（按 pointerId 查 `activePointers.get(pid).target`），除非游戏显式改 capture 到别的元素或发生隐式释放条件）。
   - **`pointercancel` / 捕获释放**：当滚动容器接管手势触发 `pointercancel`（保留现有 slop 逻辑与 `TOUCH_SCROLL_SLOP`）或指针抬起/目标从文档移除时，先派发 `lostpointercapture`（若之前持有捕获/隐式捕获），清理 `pointerCaptures` 与对应 `activePointers` 条目，保证每个 `pointerId` 的生命周期严格是 `pointerdown`（一次）→ `pointermove`* → `pointerup` 或 `pointercancel`（恰一次终态，绝不 double-up 也绝不漏 up/cancel 导致游戏 `active`/`charge` 状态卡死）。`pointerup`/`pointercancel` 后同位置 `click` 合成（`events.js:505-507` 的 `moved < 12` 阈值）只在同一 `pointerId` 的 down/up target 匹配且未取消时触发一次。
3. **与 `inert` 命中过滤的协作**：捕获目标若在后续变为 `inert`/`display:none`，按 Chrome 规则释放捕获并转 hit 路由（以 Chrome Oracle 夹具对拍确认边界细节）。

#### 6.2.3 `contextmenu` 补齐

【代码实证现状】：`compat/src` 内没有任何 `contextmenu` 事件的产生点（字符串 `contextmenu` 在整个 `compat/src` 0 匹配）。而 9 款游戏里 **5 款**显式监听 `contextmenu` 并依赖它工作（§2.4 表）：clash 的 `games/clash-royale/src/game/game.ts:160` 靠它清选择（`this.clearSelection()`）、random-dice 的 `games/random-dice/src/ui/hud.ts:235-238` 靠它取消当前选择/拖拽（`this.cancel()`），其余三款用它 `preventDefault()` 禁止右键菜单。

【修正规范】：

- 在平台层（Web `canvas` DOM 事件桥接与 wx/触摸平台）接入右键/上下文菜单来源：
  - Web 平台：监听宿主 `<canvas>` 的原生 `'contextmenu'` 事件（`platform/browser.js` 或 `shim.js` 平台事件桥，找到 `platform.on...` 注册点添加 `onContextMenu`），把它转换成标准 `MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY, button: 2, buttons: 2, pointerType: 'mouse', pointerId: 1 })` 走统一 `dispatchDOMEvent` 派发到命中目标（`hitTestVisual` / G0 命中，`pointer-events` 规则一致）；处理完检查返回的 `defaultPrevented`：若游戏 listener 调用了 `preventDefault()`，同步调用宿主原生事件的 `event.preventDefault()` 阻止浏览器默认右键菜单——**这与 Chrome 行为完全对称**（Chrome 若游戏 `contextmenu` handler 不 `preventDefault`，浏览器才弹默认菜单；在嵌入 iframe/wx 中平台默认菜单策略由平台决定，但派发与 `preventDefault` 传递必须忠实）。
  - 触摸长按触发 `contextmenu`（如移动端/无鼠标平台）：若平台层原生回调提供长按上下文菜单事件（例如平台 `onLongPress`/`contextmenu` 钩子）才派发，**不要擅自给所有 touch 长按新造一个与 Chrome 桌面鼠标右键不等价的事件流**——用 Chrome Oracle 在带 touch 模拟的鼠标右键与触屏长按两种模式下分别核对触发时机（避免一次长按先触发 `contextmenu` 又触发一堆假 `pointer` 事件）。对 9 款游戏 P0 对拍，用 Chrome `page.mouse.click(x, y, { button: 'right' })`（CDP/Playwright 右键点击）作为标准 `contextmenu` 交互轨迹，确保 clash 右键取消选中、random-dice 右键取消当前选择行为与 Chrome 100% 一致。
- `contextmenu` 事件对象字段补全：`button: 2`、`buttons: 2`（按下右键时）、`ctrlKey`/`shiftKey` 等修饰键从平台事件透传（`ShimMouseEvent` 已有这些字段 `:382-399`）。

#### 6.2.4 `inert` 实现

【代码实证现状】：crossy 在打开模态时对 `menuEl.setAttribute('inert', '')`（`games/crossy-road/src/main.ts:340`），在关闭时 `removeAttribute('inert')`（`:352,541`）。但：

- `UINode` 无 `get inert()`/`set inert(v)` IDL 反射（设 `el.inert = true` 只在普通 JS 实例上挂一个普通属性，连 `attrs.inert` 都不写）；crossy 用的 `setAttribute('inert', '')`（`tree.js:4728-4747`）写 `attrs.inert = ''`（`:4733`）后执行 `notePseudoAttrChange(this)`（`:4738`），`'inert'` 不以 `'data-'` 开头不触发 `:4741` 的 data-* 早退，于是继续执行 `recordStyleMutation`（`:4743`）+ `markDirty('style')`（`:4744`）+ `markDirty('layout')`（`:4745`）——**把一个纯交互屏蔽属性的变更误判成布局脏并推样式记录，但对交互屏蔽本身零效果**。
- `inert` 不在 `:2311` 的硬编码保底表 `['disabled', 'checked', 'hidden', 'selected', 'readonly', 'required', 'aria-disabled', 'aria-checked', 'role']` 中；`ATTRIBUTE_NAMES` 其余项由 `rebuildLayoutClasses`（`:2295-2314`）从 `ACTIVE_RULES` 的 `[attr]` 属性选择器与 `attr()` 引用扫描而来（`:2303-2310`），且该表当前只用于 `setAttribute`/`removeAttribute` 的 `data-*` 早退门（`:4741,4765`）。因此 CSS 若写 `[inert]` 会经 `[...]` 扫描进入 `ATTRIBUTE_NAMES`，但对 `inert` 自身是否标 layout 无影响（`inert` 不在 `data-*` 早退分支）；修正时把 `'inert'` 加入 `:2311` 保底表，并按 §6.4 的解析后属性判脏决定 `[inert]` 规则是否影响布局。
- 交互链完全不认 `inert`：`hitTestAt`（`events.js:126-148`）只检查 `hidden`/`display`/`visibility`/`pointerEvents`（`:131-147`）；`nearestInteractive`（`:158-178`）只检查 `disabled` 与 `aria-disabled`（`:164-170`）；`focus()`（`tree.js:4994-5008`）不检查 `inert`（也不检查祖先 `inert`）；`UINode.click()`（`:4968-4971`）只查 `input` disabled 或 `this.disabled` 不查 `inert`。`removeAttribute('inert')`（`:4755-4776`）删除 `attrs.inert` 后走非 data-* 的 `recordStyleMutation` + 标脏路径（`LEGACY_LAYOUT_CLASSIFICATION` 分支 `:4767-4775`），同样误标 layout。

【修正规范】（Chrome `inert` 语义按 HTML 规范实现，并用 Chrome Oracle 对拍 crossy 模态开关场景）：

1. **反射与判脏**：给 `UINode` 增加 `get inert() { return this.attrs.inert !== undefined && this.attrs.inert !== null; }` 与 `set inert(v) { if (v) this.setAttribute('inert', ''); else this.removeAttribute('inert'); }`；在 `ATTRIBUTE_NAMES` 的硬编码保底列表（`:2311`）加入 `'inert'`；修 `setAttribute` 对 `'inert'` 的标脏为 `style`（不触发无意义的 `layout` 标脏，除非 `[inert]` 规则含布局属性——按 §6.4 解析后受影响属性判脏自然得出）。
2. **子树 `inert` 有效判定**：节点 `isInertEffective(node)` = 节点自身或任一祖先 `attrs.inert` 存在（沿 `parentElement` 短链检查或挂载时维护 `_inertEffective` 缓存位，子树 `inert` 翻转时只更新子树位）。
3. **行为屏蔽三处生效**（均以 Chrome Oracle 对拍确认为准）：
   - **焦点**：`focus()`（`tree.js:4994`）入口若 `isInertEffective(this)` 则直接 return（不聚焦、不派发 `focus`/`blur`、不抢占当前 `activeElement`）；若当前聚焦元素后来进入 `inert` 子树，焦点处理对齐 Chrome（Chrome 会把 inert 内焦点移出/blur——对拍验证 crossy 切模态时 `menuEl` 原本聚焦按钮的焦点行为，`games/crossy-road/src/main.ts:341` 在 `setAttribute('inert')` 后立即算 `target` 并 `setTimeout(focus, 30)` 聚焦模态内目标，我们的 focus 延迟回调到时若模态非 inert 可正常聚焦）。
   - **命中与指针/鼠标事件**：`hitTestAt`（`events.js:126-148`）对 `isInertEffective` 的节点子树跳过其交互命中（在 Chrome 中 inert 子树对用户指针事件如同 `pointer-events: none` 一样不参与命中——鼠标事件穿透到下方非 inert 元素/背景）。实现时在 `hitTestAt` 遍历中把 `inert` 子树整体跳过（不返回该子树内节点），这样 `elementFromPoint`（若同样按命中规则）与点击/触摸命中都不会落到被 `inert` 的菜单按钮上——crossy 模态开着时点击背后菜单项不会再误触 `openModal`/`startGame`。同时 `dispatchEvent` 直接人为派发合成事件（游戏代码 `el.dispatchEvent(...)`）按 DOM 规范**不受 `inert` 阻止**（`inert` 挡的是用户/UA 交互不是 JS `dispatchEvent` 脚本调用——写清这个区别，避免过度屏蔽把合成测试事件也挡了；Chrome 中 `el.click()` 对 inert 元素是否触发：`HTMLElement.click()` 规范检查「disabled」不查 inert？inert 规范说 inert 节点不可被 hit-test、不可 focus、不可按 Tab——JS `click()`/`dispatchEvent` 按 Chrome Oracle 实测行为对齐，不凭猜测写死）。
   - **键盘/Tab 顺序**：`:focus` 相关候选与模态内 `focusable(root)` 查询（crossy `games/crossy-road/src/main.ts:324-326` 用 `button:not([disabled]), ...` + `!closest('[hidden]')` 过滤——游戏自己 query 时若没排除 `[inert]` 内部按钮，是因为游戏把 `inert` 设在 `menuEl` 而 `focusable` 传的是 `modalElement(which)` 模态容器（`:341`），互不重叠；但引擎 Tab 键焦点遍历应跳过 inert 子树）。
   - `setPointerCapture` 在 inert 上不另做额外阻断，按捕获通用规则处理。

#### 6.2.5 `elementFromPoint` 对齐与 G0 服务

【代码实证现状】：

- `document.elementFromPoint` 是 getter（`shim.js:845-851`）：默认（全局 `__typoraDisableElementFromPointMap` 未设置为 `undefined` 时）直接返回 `elementFromPointImpl` 函数（`:846` 的 `=== true` 不成立走 `:850`）；仅当全局 `__typoraDisableElementFromPointMap === true` 时，`strict` 下抛 `'[strict-dom] document.elementFromPoint is not mapped by the adapter'`，非 strict 返回 `undefined`（`:846-849`）。
- `elementFromPointImpl`（`:757-764`）：`if (!elementFromPointHook) return null;`（`:758`）；`px = Number(x)`、`py = Number(y)` 后非有限数返回 `null`（`:759-761`）；随后按宿主视口 `live.width/live.height` 做边界裁剪——`if (px < 0 || py < 0 || px >= live.width || py >= live.height) return null;`（`:762`），即坐标是宿主视口 client 坐标、不做 canvas rect 相减换算；最后 `return elementFromPointHook(root, px, py);`（`:763`）。正常注入了 `compat/src/boot.js:8-11` 的 hook：`setElementFromPointHook((hitRoot, x, y) => { flushLayout(); return hitTestVisual(hitRoot, x, y); })` —— **每次调用 `document.elementFromPoint(x, y)` 都先同步 `flushLayout()`，然后跑 `hitTestVisual`**。
- 坐标口径：`hitTestVisual`（`events.js:120-124`）用 `visualOnly=true` 走 `hitTestAt`（`:126-148`）与 `visualRectOf`（变换后视觉盒，`events.js:57-64` 不回落未变换 `layout`），这是 #256 已修正的正确视觉坐标方向（`docs/ARCHITECTURE-AND-VISION.md` 2026-12-24 #256 条目）。但注意：
  1. 每次 `elementFromPoint` 强制 `flushLayout()`——clash 拖拽结束（`games/clash-royale/src/main.ts:571`）在 `pointerup` 处理里已经 `elementFromPoint` 一次，此时若 DOM 有脏触发同步 `runPendingLayout`，增加事件回调延迟；
  2. `hitTestAt` 对每个访问节点调 `layoutStyleOf`（`events.js:132`）且不检查 `inert`（inert 修好后必须同步到 `hitTestAt` 或 `elementFromPoint` 专用过滤，**且注意 Chrome 中 `document.elementFromPoint` 与鼠标命中在 `inert`/`pointer-events:none` 上的表现要分别对拍 Oracle 确认，因为历史上 Chrome 的 `elementFromPoint` 与 `pointer-events:none` 语义曾按规范明确跳过 `pointer-events:none`——以本机 Chrome 实测 Oracle 为准，不自作聪明偏离 Oracle**）；
  3. `hitTestAt` 最后 `return String(style.pointerEvents || '')... === 'none' ? null : root`（`events.js:147`）——子节点已找到则直接返回子节点，若子节点 `pointerEvents === 'none'` 已在子节点自己那层返回 null（`:147` 在子节点调用返回前生效），行为由现有判定集覆盖（如 `hud-progress-overlap` 测 pause 按钮命中）；我们不改这套已通过判定的视觉盒规则，只把 G0 SoA 读盒、`inert` 过滤与「无脏时不 `flushLayout`」加上。并保证 strict 平台（wx）不会无故抛错导致游戏拖拽投放逻辑中断（`games/clash-royale/src/main.ts:571` 调 `elementFromPoint` 没有 try/catch，一旦抛错会中断 `finish` → 出牌失败）：`__typoraDisableElementFromPointMap` 默认 `undefined`，按上述 `:846` 走 `:850` 返回 `elementFromPointImpl`，只有显式设为 `true` 才进入抛错分支；audit 要求 G0/`elementFromPoint` 在 Web 与 wx 都默认可用返回命中节点，不依赖该开关路径。

【修正规范】：`elementFromPoint` 内部命中与 G0 命中走同一份视觉盒 SoA 与 z-order 缓存；仅当所查询区域所在包含块 `dirty.layout` 且 G0 缓存无效时才调一次受控 `flushLayout()` 补齐几何（纯滚动平移/纯 G0 偏移直接更新 offset 后返回结果不 flush 布局），保证 `games/clash-royale/src/main.ts:571` 读到的 `under` 与后续 `closest(...)` 判定、以及 `dropAt` 是否执行的结果与原版 Chrome 在该时刻一致。

#### 6.2.6 `ResizeObserver` 重发

【代码实证现状】：`ShimResizeObserver`（`shim.js:284-312`）在 `observe(target)` 时 `this.targets.add(target); Promise.resolve().then(() => this.report([target]));`（`:289-293`）——只在**初次 `observe`** 时排一个微任务调一次 `report`；`report` 计算 `getBoundingClientRect()` 填 `contentRect`/`borderBoxSize`/`contentBoxSize`（`:298-306`），但**之后尺寸再怎么变、窗口 resize、布局重排都不会再调 `this.report`**（没有任何代码在 layout 后调用存活 `ResizeObserver` 实例的 `report`——全文件 grep `ShimResizeObserver` 只有 `shim.js:284` 定义与 `:1232` 挂全局，`observe` 内只微任务一次）。`games/fruit-ninja/src/main.ts:584` `new ResizeObserver(scheduleResize).observe(app)` 因此只在启动收到一次回调，后续容器尺寸变化收不到通知。

【修正规范】：

- 维护文档级活跃 `ShimResizeObserver` 注册表 `activeResizeObservers: Set<ShimResizeObserver>`（`disconnect()`/`unobserve` 清空后从注册表移除防泄漏）；
- 每个 observer 记录**上次已上报的目标尺寸快照** `lastReportedSize: Map<target, { contentW, contentH, borderW, borderH }>`（每目标独立比较，重复 `observe(同一 target)` 幂等不重复注册/重复首报——修现在 `targets` 是 Set 但每次 `observe` 都再排一次微任务导致同目标重复 `observe` 会收到重复首报的问题，`:289-292`）；
- **重发触发点（批量、按帧、异步通知，绝不写在布局计算内部同步重入游戏 JS）**：在每次布局 pass 完成（`runPendingLayout` 结束或 rAF 绘制前布局稳定点，避开 `getBoundingClientRect` 内部递归重入——用刚算出的 `layout`/`_frame`/`_computed` 直接算尺寸不重新调 `flushLayout`）以及窗口视口 resize 完成后，对所有活跃 observer 的 targets 计算当前 `contentRect`（content 盒尺寸 = border 盒减 padding+border，尽量用 `_frame` 或 `clientWidth/Height` 同源口径）与 borderBox 尺寸，与 `lastReportedSize` 比较：**任一轴尺寸变化超过 0（或非零尺寸变化，`0→0` 不重复发）才把该 target 收进本次 `entries` 并更新快照**；有非空 entries 时通过微任务/rAF 后段（与 Chrome ResizeObserver 的「布局后、绘制前」通知时机对齐）调用 `this.callback(entries, this)`。
- 保持首次 `observe` 后的首报行为（Chrome 对首次 `observe` 也会在下一个渲染帧派发初始尺寸 entry，不保证是同步微任务——把首报与后续尺寸变化报告统一纳入上述「布局后批量检查」队列而非裸 `Promise.resolve().then` 立即跑，避免首次回调抢在元素首次布局前读到 `0×0` 触发 fruit-ninja 错误 resize：现状 `:292` 微任务在 boot 同步代码后跑时若 `app` 尚未布局，`getBoundingClientRect` 内部又会 `flushLayout` 提前触发一轮布局！改到布局完成后统一派发还能消掉这一次提前 flush）。`borderBoxSize`/`contentBoxSize` 提供数组格式同时兼容 Chrome 的 `ResizeObserverSize` 对象数组形状（现有 `:304-305` 形状保持并补充 `inlineSize`/`blockSize` 数值正确）。验收：fruit-ninja 模拟容器尺寸改变后 `scheduleResize` 触发次数与原版 Chrome 一致，窗口不变时 0 重发（无 resize 自激死循环——比较上次上报尺寸防回环，若回调内游戏又改尺寸则进入下一帧再比较，与 Chrome 循环限制一致）。

### 6.3 `dataset` `deleteProperty` 与 `setAttribute` / `img.src` / `className` 同值短路【代码实证 + 设计规范】

#### 6.3.1 `dataset` `deleteProperty`（已致 clash 真实逻辑 bug 的实证链）

- **现状缺陷**（`tree.js:4307-4328`）：`get dataset()` 每次访问都 `return new Proxy({}, { get, set, has, ownKeys, getOwnPropertyDescriptor })` ——
  1. **没有 `deleteProperty` 陷阱**：`delete el.dataset.dragged` 在 JS 里对 Proxy 执行 `[[Delete]]`，因无 `deleteProperty` trap 直接落到 target `{}` 上删除一个不存在的属性并返回 `true`，**完全不碰 `node.attrs['data-dragged']`**！
  2. **Proxy 每次新建且 target 为空 `{}`**：① `el.dataset === el.dataset` 返回 `false`（Chrome 中同一元素多次访问 `.dataset` 返回**同一个** `DOMStringMap` 对象，`===` 为 true）；② `Object.getOwnPropertyDescriptor(el.dataset, key)` 虽然写了 trap（`:4327` 返回 `{ configurable: true, enumerable: true, writable: true }`）但**返回值里没有 `value` 字段**（描述符缺 `value`，规范对数据属性描述符默认 `value: undefined`——某些库读 descriptor.value 会拿到 undefined 而非字符串值）；③ `ownKeys`（`:4322-4325`）把 `data-foo-bar` 映射回 camelCase `fooBar`（`.map(key => key.slice(5).replace(...))`）方向对，但若属性名含连续短横 `data--x` 或非法标识符映射回 camel 的逆转换有歧义（P2 边角，主 P0 先修 `deleteProperty`）。
  3. `set` trap（`:4315-4317`）调 `node.setAttribute('data-' + camelToKebab(prop), value)` 传原始 `value` 没先 `String(value)`，`setAttribute` `:4733` `this.attrs[key] = value` 直接存原始类型（赋数字 `5` 时 `attrs['data-x']` 存成数字 5 而非字符串 `'5'`，Chrome `dataset.x = 5` 后 `getAttribute('data-x')` 是字符串 `'5'`）。而 `dataset` 的 `get` trap `:4313` 做 `String(value)` 包了一层，所以读 dataset 是字符串、但 `getAttribute` 拿到的是未转换的原值（如数字）。
- **clash 手牌拖拽后永久点不动的实证后果链**（本文 §2.4 已给出处）：
  - `games/clash-royale/src/main.ts:518` 手牌 click 监听首行：`if (el.dataset.dragged === '1') return;`（拖拽结束后用来吞掉随后浏览器合成的 `click`，避免拖牌变选牌）；
  - `games/clash-royale/src/main.ts:575-576` 拖拽结束 `finish` 中（只要 `moved === true`，`:569` 判断移动超过 8px 阈值 `:554` 后 `moved` 为 true）：`el.dataset.dragged = '1'; window.setTimeout(() => { delete el.dataset.dragged; }, 70);`；
  - 因为 `delete el.dataset.dragged` 没有 `deleteProperty` trap，70ms 后定时器跑了但 **`node.attrs['data-dragged']` 仍然是 `'1'`**！之后玩家点这张手牌：`:518` 读到 `el.dataset.dragged === '1'` **永远为 true 直接 return**，这张手牌在**不被重建换 DOM 的情况下永远点不动**（只有手牌打出换牌 `handSignature` 变化重建手牌 DOM 后才恢复；若玩家只是拖牌到一半放弃/点在 UI 上不打出牌，`games/clash-royale/src/main.ts:571-573` `overHandUi` 时不调 `dropAt` 手牌不消耗，这张手牌就永久卡死点不动！）。
  - 这是一个可直接解释「手牌拖一下就点不动」类反馈的 P0 根因级 bug，而且修复极简确定。

【修正规范】：

- `dataset` Proxy 补齐标准陷阱并**按节点缓存同一个 Proxy 实例**（例如在节点上懒存 `_datasetProxy` 字段，第一次访问 `new Proxy` 后存起来后续直接返回，保证 `el.dataset === el.dataset === true` 且减少每次 `renderDeck` 访问创建新 Proxy 的垃圾）：
  - `get`：保持读 `node.attrs['data-' + camelToKebab(prop)]`（`prop` 非 string 如 symbol 时按规范处理，`Symbol.toStringTag` 返回 `'DOMStringMap'` 可选项）；返回值存在时 `String(value)`；
  - `set`：值先 `String(value)` 转换，键 `'data-' + camelToKebab(String(prop))` 走 `setAttribute`（内部同值短路见下，data-* 属性变更不触发无谓 layout）；
  - **`deleteProperty(_target, prop)`**：`const key = 'data-' + camelToKebab(String(prop)); if (key in node.attrs) node.removeAttribute(key); return true;`（也可直写等价 `delete node.attrs[key]`，但必须同步 Node 属性版本号）。核对 `removeAttribute(name)`（`tree.js:4755-4776`）逐行语义：`:4759` `delete this.attrs[name]` 已执行；`:4760` 对 IMG 的 `src` 调 `resetImgReadback(this)`；`:4761` 清 tabindex 双键；`:4762` `hidden` 置 false；`:4764` `notePseudoAttrChange(this)`；`:4765` `if (String(name).startsWith('data-') && !ATTRIBUTE_NAMES.has(String(name))) return;`——**早退发生在 `recordStyleMutation`（`:4766`）与标脏分支（`:4767-4775`）之前**。因此：
    - `[data-dragged]` 未出现在任何 CSS 属性选择器/`attr()` 中时（9 款游戏如此），删除 `attrs['data-dragged']` 后不推 style mutation 记录、不标 style/layout/paint 脏、不 `invalidateComputed`——就「布局与绘制不受影响」而言正确，但若 IR/桥的 L2 反向索引或 keyed reconcile 依赖 observer 记录感知属性变化，就会漏记，故在早退分支补一个不触发级联的轻量 `_attrsRev++` 节点属性版本号（供桥内部 diff/外部 P1 `MutationObserver` 使用，绝不标 `dirty.layout`/`dirty.paint`）。
    - 属性名确实出现在 CSS 属性选择器/`attr()` 或保底表中（进入 `ATTRIBUTE_NAMES`）时不会早退，继续执行 `recordStyleMutation`（`:4766`）与 `LEGACY_LAYOUT_CLASSIFICATION` 分支（`:4767-4775`：legacy 走 `markDirty('paint')` + `invalidateComputed()`（+ 祖先），否则 `markDirty('style')` + `markDirty('layout')`）。
    - 对 `data-dragged` 的实际修复目标：只需保证 `attrs['data-dragged']` 被真实删除，`el.dataset.dragged` 读回 `undefined`、70ms 后 `games/clash-royale/src/main.ts:518` 的守卫正常失效，手牌不再永久点不动。
  - **`setAttribute(name, value)`（`tree.js:4728-4747`）现状逐行**：
    ```js
    const key = String(name);
    if (key === 'class') { this.className = value; return; }
    if (key === 'id') this.id = String(value);
    else {
      this.attrs[key] = value;
      if (key === 'hidden') this.hidden = true;
    }
    notePseudoAttrChange(this);
    if (key.startsWith('data-') && !ATTRIBUTE_NAMES.has(key)) return;
    recordStyleMutation(this, key, STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    this.markDirty('style');
    this.markDirty('layout');
    if (key === 'src' && this.tagName === 'IMG') startImgLoad(this, this.attrs.src == null ? '' : String(this.attrs.src));
    ```
    可见：`data-*` 且不在 `ATTRIBUTE_NAMES` 时在 `:4741` 早退，`attrs[key]` 已写且 `notePseudoAttrChange` 已调，但不推 `recordStyleMutation`/不标脏/不触发图片加载；非 data-* 路径对任何属性都无条件 `markDirty('style')` + `markDirty('layout')`（`:4744-4745`），且未把 `value` 转 `String()`（`:4733` 存原始类型），也没有同值短路。
  - `has`：保持 `'data-...' in node.attrs`（同时排除值为 undefined 的坑：`in` 比 `!= null` 更准，现有 `:4320` 已用 `in` 正确）；
  - `getOwnPropertyDescriptor`：当 `node.attrs` 有该 `data-` 键时返回 `{ value: String(node.attrs[key]), writable: true, enumerable: true, configurable: true }`（补上缺的 `value` 字段！）；`ownKeys` 保持过滤 `data-` 前缀转 camelCase（Proxy invariant：`target` 是 `{}` 且其属性全 configurable，不会触发 ownKeys invariant 违规）。

#### 6.3.2 `setAttribute` / `img.src` / `className` / `Style` 同值短路的精确规则【代码实证 + 设计规范】

现状逐项核对（避免把 Chrome 本来就有副作用的赋值错误短路）：

1. **`setAttribute(name, value)`（`tree.js:4728-4747`）现状无同值短路**：
   - 无论 `this.attrs[key]` 是否已经等于 `String(value)`，都执行：`this.attrs[key] = value`（未 `String(value)` 转换！`setAttribute('data-x', 5)` 存数字）、`notePseudoAttrChange`（`:4738`）、若非 data 豁免则 `recordStyleMutation`（`:4743`）+ `this.markDirty('style')`（`:4744`，内部会 `invalidateComputedForClassChange` 或 `invalidateComputed`）+ **`this.markDirty('layout')`（`:4745`）**——哪怕改的是和布局无关的属性，也无条件 `markDirty('layout')`！而 `img` 的 `src` 还会额外调 `startImgLoad`（`:4746`）重置 `complete=false/naturalWidth=0` 并重发异步 `load`。
   - 已有同值短路的反面对照：`id` setter（`:4095` `if (this._id === next) return;`）、`hidden` setter（`:4494` `if (this._hidden !== next)`）、`scrollLeft`/`scrollTop` setter（`:4230,4240`）、`ClassList.add/remove/toggle`（`:871,883,900` 都有空变更早退）——说明代码作者认可「同值短路」原则，只是 `setAttribute`、`ClassList.value`、`src` setter 和 `Style` 的部分键漏了。
2. **Chrome 标准对同值赋值的语义与短路边界（务必精确区分「属性不变」和「JS 重新赋值」）**：
   - **`setAttribute('class', ...)` / `className = ...` / `classList.value = ...`**：Chrome 中设置 `class` 属性为相同字符串会走属性设置流程，但对选择器匹配结果、布局、绘制的最终计算状态**无任何变化**，也不派发任何 DOM 事件。Chrome 的 `MutationObserver` 在属性值完全相同时仍发记录：按 DOM 规范「set an attribute value」即便新旧值相同也会把旧值存入 mutation record 发一次 attributes 记录（老值=新值），但**不会重算布局/重排/改变 computed 样式结果/重启 CSS 动画**。
     - M348 后实现（`src/dom-bridge/value-guards.mjs`）：同值短路只约束桥内脏通道与钩子，**宿主存储仍要写回**，使标准 `MutationObserver` 与 Chrome 一样可见并投递 attributes 记录（纯 JS 宿主上由 `tools/dom-p0-verify/pure-mo.mjs` 观察宿主存储写入产生记录）：当新值与当前值规范化后完全相同（`String(value)` 等于当前存储字符串、且属性此前已存在）时，跳过 `markDirty('style')`/`markDirty('layout')`/`invalidateComputed`/`clearRuleCandidateCache` 等一切级联、布局与绘制重算副作用，只保留必要的轻量簿记（不递增 `LAYOUT_VERSION`），返回 `unchangedResult('same-value')`（`changed:false`、`dirty:'none'`）。分工口径：同值 `setAttribute`（非 class）仍调 `applyAttributeValue` 写宿主存储（`attrs`/`_id`/`style` 等），标准 MO 由此观测到写入并按 Chrome 语义投递 attributes 记录（`oldValue` 为操作前原串）；`src` 同值仍写 `attrs.src` 存储但走同值分支 `reloaded:false`、不重载图片（仅 `img.src`/`setSrcGuarded` 路径的 `chrome-explicit-reload` 策略可强制重载，见第 3 条；通用 `setAttributeGuarded('src', same)` 从不读取该策略，直接返回 `unchangedResult('same-value')`）。
     - class 同值与双轨（M348）：`setAttribute('class', ...)`/`className = ...` 在 token 顺序与当前 ordered set 完全相同时，仍写 authored 原串到 `_classAttr`（宿主声明该 own 字段时，`undefined` = 属性不存在）后返回 `unchangedResult('same-value')`；非同值变更同样写 `_classAttr` 为本次原串（`setAttribute`）或 token 序列串（classList update steps）。`applyClassChange` 只改 `_classes`（去重有序 token 集），`attrs.class` 仍缺席；`getAttribute('class')`/`className` 优先读 `_classAttr` 原文（如 `" b  a b "` 字面保留），无原文时回退 `_classes` 串接。
     - DOMTokenList update steps 投递条件（仅限 `add`/`remove`/`replace` 的 update-steps guard 路径，`value-guards.mjs:1564-1587`）：token 集/顺序未变时，仍按 Chrome 的 update steps 把有序 token 集重序列化写回 class 属性并投递记录——仅当 class 属性存在（`_classAttr` 非 `undefined`）或 token 集非空时才写；两者均不存在（属性缺席且 token 集为空）时在 guard 内早退，不写存储、不投递。非同值变更同样在该路径写 `_classAttr` 为 token 序列串（`:1585`）。`toggle` 不在该路径：`toggle` 的 no-op（`force` 给出的期望状态与当前状态相同，`:1617` `if (on === has) return on;`）在进入 update steps 前直接返回，不写存储、不投递记录（0 条，Chrome 同理）；真正翻转时走 `add`/`remove` 的 guard 路径。`replace` 的「旧 token 不存在」拒绝（`:1627`）同样在 update steps 前返回 0 记录。`classList.value = ...` 也不走 update steps：其 setter 直接调 `setAttributeGuarded(node, 'class', str, ctx)`（`:1647-1650`），是 setAttribute 语义——写入的是原文串 `str` 而非重序列化 token 串（属性缺席且 token 集为空时 `value = ''` 仍创建 class 属性并投递 1 条记录；token 顺序未变返回 `unchangedResult('same-value')`，但 `_classAttr` 原文串仍写宿主存储，见上一条 class 分支）。
     - 单条记录（single record per guarded class op）：一次受守卫的 class 调用（`setAttribute`/`removeAttribute`/`className`/`classList.add`/`remove`/`replace`，以及 `classList.value=` 的 setAttribute 路径）内部的中间宿主写入（`_classes` clear/add 与经 `writeClassAttrStorage` 的单次 `_classAttr` 写）经 `__runClassRecordScope(fn)` 作用域（`pure-mo` 的 `wrapClassRecordScope`；守卫侧 `runClassRecordScope`）折叠为恰一条 attributes 记录，其 `oldValue` 为该次调用前的原始 class 属性串，与 Chrome「一次调用排一条记录」一致。`removeAttribute('class')` 仅当属性此前存在（原文或 token 非空）时投递，清 `_classAttr` 为 `undefined`、置 `_classes` 空集。
     - 对 `className` 的具体实现：修 `ClassList.value` setter（`tree.js:913-927`）——算出 `changed` 数组（`:916-918`）与当前 ordered set 相等时写回 `_classAttr` 后返回 `unchangedResult('same-value')`（M348 前「空变更直接 return 不写存储」的纯短路已废止，直接 return 会漏投 Chrome 同款 attributes 记录）；同时把 `:919` 的 `layout` 判定改为基于 `added`/`removed`（实际增删的类名）而不是 `previous ∪ next`（现在 `set className` 用全量 `previous` 和 `next` 判 `LAYOUT_CLASSES`，比 `add`/`remove` 多误伤），再结合 §6.4 改成解析后受影响属性判脏（该判定只决定真变时的 layout 脏，同值分支永远 `dirty:'none'`）。
     - `setAttribute` 所有分支统一先规范化 `const strValue = String(value)`（符合 DOM `setAttribute` 把参数转字符串的规范——注意 `setAttribute('hidden', '')` 与 `setAttribute('hidden', false)`：HTML 布尔属性 `hidden` 在 `setAttribute` 中**只要属性存在就是 true**，即使传 `false` 字符串 `'false'` 也会隐藏！现状 `:4736` `if (key === 'hidden') this.hidden = true;` 是对的，保留布尔属性「存在即真」规则，同值短路比较用 `this.attrs[key] !== undefined` 且已处 hidden=true 状态），然后：
       - 若 `key === 'id'` 写 `_id` 存储（已有 `:4095` 同值早退的返回契约；`wrapId` 按 Chrome 投递 id attributes 记录）；
       - 若 `key === 'class'` 写 `_classAttr` 原文（同上双轨与单条记录）；
       - 一般属性：若当前已存在且规范化后相等（`String(prevVal) === strValue`）→ 仍写宿主存储使其对标准 MO 可见后返回 `unchangedResult('same-value')`（不 `recordStyleMutation`、不 `markDirty`、不 `startImgLoad`、不 `notePseudoAttrChange`）；已有的 `hadKey` 前提保证属性不存在时首次写入不误判同值；
       - 非 `data-*` 且值**真变**时：把现在无差别 `this.markDirty('layout')`（`:4745`）改为**按解析后受影响属性判脏**（§6.4）：只有该属性名出现在 CSS 属性选择器/`attr()`/`disabled`/`checked`/`hidden`/`inert` 等相关选择器依赖表、或其 `recordStyleMutation` 解析出的受影响属性集含布局键时才标 layout 脏，纯 `title`/`aria-label`/`alt`（不涉样式属性变化）只标必要的 style/paint 或甚至仅属性存储（按选择器预扫结果决定，保持正确性优先——无法确定时保守标 `paint`/`layout` 但同值一定短路）。
3. **`img.src` 属性/IDL 赋值的同值短路（特别小心 Chrome 的 HTML 图片加载规范）**：
   - 现状 `src` setter（`tree.js:4025-4032`）无同值检查每次都调 `startImgLoad(this, src)`（`force=true`），重置 `complete=false`、`naturalWidth=0` 并重新异步派发 `load`；`setAttribute('src', same)` 也走 `:4746` 同样重跑。
   - **Chrome 真实行为核实口径（不猜、以 Oracle 为准）**：HTML 规范中「update the image data」算法由 `src` 内容属性设置触发，历史上 Chrome 对 `img.src = img.src`（设置相同 URL 字符串）**确实会重新执行 update the image data**（很多框架依赖这点刷新图片；且 `img.src` IDL getter 在 Chrome 返回的是解析后的**绝对 URL** 而 setter 写属性，导致 `img.src = img.src` 写回绝对 URL 时和 `attrs.src` 相对串不同！typora `get src()` 返回相对原串 `attrs.src`（`tree.js:4024`），所以 `el.src = el.src` 在 typora 比较值相等而在 Chrome 因为相对/绝对转换反而触发属性设置）。因此**对游戏显式写 `img.src = v` / `setAttribute('src', v)`，是否做同值跳过加载必须与原版 Chrome 实测对齐**——如果 Oracle 实测 Chrome 对同值 `setAttribute('src', v)` 会重新触发 `load`（或 complete 重置再恢复），那 shim 就不能简单全局短路 `src` 加载而违背 Oracle！
   - 正确分层（写明两条界限，既不违背 Chrome Oracle 又消掉桥内部的无效重载）：
     - **桥内部 reconcile / 模板直建路径**：桥没有执行游戏的那句 `img.src = x` 代码，只是在同步目标 DOM 状态——若目标 `attrs.src` 本来就等于目标模板 `src` 值，桥**不做属性写入**，自然不触发 `startImgLoad`（这与 Chrome 中原 DOM 没被触碰完全一致，100% 合法且是性能大头：卡组 22 张卡的 `<img>` 每次 reconcile 如果都重置 `complete=false` 等异步重发 `load`，会引发 `src/page/boot.js:1881`（第二个 `createScenePainter` 在 `src/page/boot.js:2184`）的 `onImageReady: () => { forcePaint = true; forceUi = true; }` → `forceUi` → `clearRuns` 全清段纹理风暴——`.team/work/render/switch-peak-cause-probe.md:132`（表格「50%（2/4）」）与 `:223`（「−50%」）实测冷切 50% builds 正是图片 ready `onload` 触发 `redrawUi` 全清重画引起）。
     - **游戏显式 `img.src = ...` / `setAttribute('src', ...)` 通用 setter 路径（M348 后）**：同值时仍写 `attrs.src` 宿主存储（标准 MO 可见）但返回 `changed:false`/`dirty:'none'`/`reloaded:false`——不重复 `recordStyleMutation`/`markDirty('layout')`、不调 `startImgLoad` 重载图片（`setSrcGuarded` 的 `skip-same` 默认策略；仅显式 `chrome-explicit-reload` 策略才对同值强制重触发 `startImgLoad(..., true)`），并补 `removeAttribute('src')` 时 `resetImgReadback`（已有 `:4760`）。该同值不重载口径仍标 `【未证实待验：Chrome 对同值 img.src 赋值触发 load 事件的精确次数待 Oracle 夹具复核；若复核证明 Chrome 同值必重触发 load，则把默认策略切至 chrome-explicit-reload 而非改宿主存储与 MO 投递】`。
4. **`Style` 同值短路补齐**（`tree.js:1011-1016` 与 `removeProperty` `:1068-1075`）：
   - 取消 `TRANSITION_ANIMATABLE` 一刀切跳过同值判断：同值判断条件改为——若 `key in target._values` 且规范化后字符串值 `String(target._values[key]) === String(value)`（处理数字/字符串等价，注意现有 `:1013` 用 `===` 使 `style.opacity = 1` 与 `'1'` 不等会重算）且不属于 boot 键转内联特例时，**直接 `return true`**；若该节点上该属性**当前确有正在运行的 CSS transition/animation**（用 `node._transitions` 或 transition 管理器查询——不凭 `TRANSITION_ANIMATABLE` 静态集合猜），才走原 transition 处理路径；否则同值零副作用（不重读 `layoutStyleOf` `:1023`、不 `recordStyleMutation`、不 `markDirty`、不 `invalidateComputed`）。
   - `removeProperty`：若 `!(key in this._values)` 直接 `return ''`（或 `previous ?? ''` 即 `''`），0 标脏、0 `invalidateComputed`；值真删除后按属性是否非继承决定失效范围（配合 §5.4 懒校验只标本节点 `_selfStyleInvalid`）。

### 6.4 废除 `LAYOUT_CLASSES` 全局类名误伤，改按解析后受影响属性判脏【代码实证 + 设计规范】

现状代码与三处误伤【代码实证】：

- `LAYOUT_CLASSES` 是模块级 `Set`（`tree.js:2290`），由 `rebuildLayoutClasses()`（`:2295-2314`）构建：遍历 `ACTIVE_RULES` 中 `rule.style` 含 `ACTIVE_LAYOUT_PROPS` 任一键的规则（`:2300`），然后用正则 `/\.([A-Za-z0-9_-]+)/g`（`:2301`）把选择器串里**所有** `.xxx` 类名（包括祖先类、组合符里的中间类！）全塞进一个扁平 `LAYOUT_CLASSES` Set。
- 使用它的三处 class 写入：
  - `ClassList.add`（`tree.js:872`）：`const layout = next.some((name) => LAYOUT_CLASSES.has(name));` → `:878 if (layout) this.node.markDirty('layout');`；
  - `ClassList.remove`（`:884,890`）：同式；
  - `ClassList.value`（即 `className=`，`:919,925`）：`const layout = [...previous, ...next].some((name) => LAYOUT_CLASSES.has(String(name)));` —— **连没变化的 `previous` 里的类也算进去**。
- 误伤机制：
  1. **跨上下文全局类名污染**：假设 CSS 有 `.battle-panel .active { transform: ...; width: ... }`（布局规则），`.active` 就被塞进 `LAYOUT_CLASSES`；如果另一个完全不在 `.battle-panel` 下的按钮或标题也有 `class="badge active"` 且它的 `.active` 规则只改 `color`/`opacity`（纯绘制），给这个按钮 `classList.add('active')` 时 `LAYOUT_CLASSES.has('active')` 为 true → 误标 `markDirty('layout')` 触发重排！
  2. **组合符祖先类误伤自身**：规则 `.modal .card { width: 300px }` 把 `.modal` 和 `.card` 都塞进 `LAYOUT_CLASSES`；在某 `.card` 节点上加 `.modal`（也许改的是它自己的 display 或纯背景，或完全不匹配 `.modal .card` 因为它是 `.card` 自己不是祖先）也可能误标 layout；反之 `.foo .bar` 中改 `.bar` 类确实可能改宽，改 `.foo` 祖先类也会影响后代宽——但全局 Set 完全不知道节点上这个类充当的是选择器的**主体（右端 compound）还是祖先部分**，也看不到同选择器里其它限制条件（如 `.btn.primary` 两个类要同时存在才命中布局规则，只加一个 `.btn` 但节点没有 `.primary` 时规则根本不会命中——`LAYOUT_CLASSES` 仍因 `.btn` 在串里就判 layout dirty）！
  3. **同选择器伪类门控缺失**：规则 `.card:hover { width: ... }` 把 `card` 和 `hover` 都放进 `LAYOUT_CLASSES`（hover 虽编译为 `.hover`，但规则里若还有 `.is-active:hover` 等组合），任何带这些类名的非相关类切换都误判；此外 `ClassList.value` 用 `previous ∪ next` 使 `el.className = el.className`（没变也判 layout）。
  4. 同时注意 `markDirty('style')` 本身（`:877,889,924`）无论 `layout` 真假都会调（走 `markDirtySource('style')` → `invalidateComputedForClassChange`/`invalidateComputed`）——`layout` 标志只决定额外加不加 `markDirty('layout')`。而 `setAttribute` 非 class 分支（`:4745`）干脆无条件 `markDirty('layout')`，比 class 更粗。

目标机制：按解析后受影响属性判脏（O(1) 查表，不每次跑级联）【设计规范】：

- **离线/装规则时预计算两张映射表**（在 `setActiveRules` 装规则 `refreshActiveRuleIndex` 同一阶段一次构建，规则不变表不变）：
  1. **规则级属性分类**：对每条编译后规则，将其 `rule.style` 的键分成三个布尔位存入规则元数据位掩码（不跑运行期逐键循环）：
     - `ruleLayoutMask`：该规则声明的键与布局影响键集相交非空（布局键集以 `style::key_mask` 非零且非 paint-only 的内核布局键 `04` §5.2 的 87 键加上 `INHERITED_PROPS` 中含布局字体的键 + `fontSize/lineHeight/letterSpacing/wordSpacing/fontFamily/...` + `ACTIVE_LAYOUT_PROPS` 并集精确核对——确保任何会影响盒宽高的属性都在其中；同时把 CSS 自定义属性 `--*` 单独记一个 `ruleHasVars` 位，因为 `--*` 可能通过 `var()` 喂给布局属性，由 `cssVarConsumerAffectsKernelLayout` 判定它喂的是布局还是纯绘制——`tree.js:256` 已有 `cssVarConsumerAffectsKernelLayout(key, value)` 与 `KERNEL_LAYOUT_VARS` 精确判定函数，直接复用这套判定！这比 `ACTIVE_LAYOUT_PROPS` 粗判精确得多）；
     - `ruleInheritedMask`：声明了继承属性（`INHERITED_PROPS`）或 `--*` 变量；
     - `rulePaintOnly`：只含绘制/合成属性（颜色绘制、背景绘制、`opacity`、`zIndex`（绘制顺序键）、`box-shadow`、`filter` 等不影响布局的属性）。
  2. **按类名/属性名的主体候选影响表（带选择器依赖上下文检查）**：
     - 为每个类名 `cls` 预建 `classLayoutImpact: 'never' | 'maybe-self' | 'needs-context'`（对属性 `attr` 同样建 `attrLayoutImpact`）：
       - 若所有**选择器右端主体（subject compound）**含该类名的规则里，该类名都不在 subject 中（即它只作为祖先/兄弟类出现在 `.ancestor .child` 的左侧）→ 本节点改这个类名只会影响「把它当祖先的后代节点」，**绝不会改变本节点自身的布局样式**（但仍可能影响后代！因此标脏类型应为 `descendantLayout` 而非 `selfLayout`——由子树选择器主体索引定位受影响的后代子集标 layout 脏，本节点无 `selfLayout` 脏）；
       - 若该类名出现在规则 subject 中，则检查这些规则的 `ruleLayoutMask`：全部为 paint-only（不碰布局/字体/布局 var）→ `classLayoutImpact = 'never'`（改这个类**100% 不需要标 `layout` 脏**！哪怕 CSS 别处有同名 `.active` 布局规则，只要那条规则里 `.active` 不是 subject 或者该节点不匹配那条规则的选择器条件——进一步细化见下）；
       - **处理「同名类在两条规则中角色不同」**：表按「该类作为 subject 出现的所有规则的属性并集」建——例如 `.badge.active { color: red }` 与 `.panel .active { width: 50px }` 中，`.active` 在两条规则的 subject 中都出现，并集仍含 width。要消除这种上下文误伤，在**节点级快速门控**里用规则已有的 `candidateRulesForNode`/`matches` 轻量候选过滤：只有当「以该类名为必要条件的布局影响规则」的**其他静态选择器条件（如祖先限制、其他并列类要求）在该节点当前上下文中确实可能满足**时才算 `layout=true`。实现上复用 `CLASS_ANCESTOR_RULES`/`refreshActiveRuleIndex` 已有的按类桶候选机制：把全局 `LAYOUT_CLASSES` 粗集合升级为 `layoutCandidateRulesByClass: Map<className, RuleRef[]>`（只装 `ruleLayoutMask=true` 的规则引用），class 变更时对变更的类名（add/remove 用真实增删的 `next`/`changed`；`className` setter 只用 `changed` 且 `changed.length===0` 早退）查出少量候选规则，在节点上用**不含本次无关变更部分的选择器右端静态条件快速匹配**（或完整 `matches(node, rule.selector)` 对几条候选规则匹配——候选规则通常 0–3 条，匹配本身很快，且只在类真变时做，远比重跑整树级联便宜；对于 `.parent .active` 这类祖先规则，`matches(node, selector)` 直接判断该节点当前祖先链是否满足，天然消灭「节点不在 `.battle-panel` 下却为 `.battle-panel .active` 标 layout」的全局误伤！）。注意匹配时点对 `add` 要在**类已加进 `_classes` 之后**调 `matches`（原代码 `:873` 先加 `_classes` 再 `:877` 标脏，顺序兼容），对 `remove` 要注意旧规则曾命中过：所以检查「变更前匹配旧布局规则 或 变更后匹配新布局规则」（在改 `_classes` 前先对 `removed` 候选算一次旧匹配结果或保存 `oldMatchedLayout` 布尔，再改 `_classes` 后算新匹配——若仅当前匹配为 false 就漏掉 remove 导致宽度没恢复！这一点务必写进实现规范：remove 时只看变更后 matches 会漏掉「移除前匹配布局规则、移除后不再匹配所以宽度应变回」的情况！`ClassList.remove` 在 `:885` 先 `delete` 再判 layout 也是先改状态后判断，但因为 `LAYOUT_CLASSES` 是静态名字集合不依赖节点匹配状态所以没漏；一旦改成按节点 `matches` 判断就**必须同时看变更前后或按选择器可能匹配性保守判**——规范写明：**remove/替换类时，凡变更前或变更后任一时刻 `matches(node, rule.selector)` 为 true 即标 layout；无法做变更前匹配时（如批量直链 diff 已知旧 `changed` 类集合），对变更涉及的选择器只要节点满足其非变更类的静态结构条件即保守标 layout，绝不错漏**）。
     - 属性变更（`setAttribute`）同理：用 `attrLayoutCandidateRules`（基于 `ATTRIBUTE_NAMES` 与 `attr()` 引用表，修正 `:2303-2309` 用 `JSON.stringify(rule.style).matchAll(/attr\(/)` 收集属性名的方式保留并扩展 `inert`/`disabled`/`checked`/`type`/`src`（`src` 影响 img 固有宽）/colspan 等）查该属性名对应的候选布局规则集合，属性值真变时只在匹配候选规则涉及受影响属性（如 `width` 被 `attr(data-w)` 读取）才标 `layout`，纯 `title`/`data-*` 非 CSS 引用不标 `layout`。
  3. **保留的性能与语义保证**：判脏结果只决定「标 `layout` 还是只标 `paint`/`style`」——它**绝不跳过应该做的 `_computed` 失效检查**（伪类/变量失效仍由 §5.4 懒校验正确兜底），也绝不因判脏少标而把真正需要重排的改动漏掉。硬验收：全量动态类/属性变更测试与 Chrome Oracle 盒/像素对拍（盒 ≤0.5px、行为 100%）+ `frame-budget`/门禁确认非布局类切换 `layout` 次数为 0（或显著低于 `LAYOUT_CLASSES` 旧版）。

### 6.5 `:hover` / `:active` 独立伪状态位【代码实证 + 设计规范】

【现状缺陷实证】：

- 事件层用**往 `_classes` 塞假 CSS 类名**模拟伪类（`events.js`）：
  - `:hover`：`setHover`（`events.js:225-230`）执行 `hovered.classList.remove('hover')` / `hovered.classList.add('hover')`；`setHover` 在 `onTouchMove` 非粗指针（`:447-449`）、`refreshHover`（`:341` 等）中被调用。
  - `:active`：`setPressed`（`events.js:205-213`）用类名 `'pressed'`（注释 `:205-207` 说「The class is `pressed`, not `active` — games use `.active` for their own state」）——它只避开了 `'active'` 这个词，却仍然往真实 `_classes` 里塞了 `'pressed'` 和 `'hover'`。
- 编译层确实把伪类重写为类选择器【代码实证】：`compat/src/css/compile.js:542-548` 对任何含 `:hover\b` 或 `:active\b` 的选择器执行：
  ```js
  if (/:hover\b/.test(selector) || /:active\b/.test(selector)) {
    // Emulate browser hover/active with dedicated classes the events layer toggles.
    // `:active` must NOT become `.active`: games use `.active` for their own state ...
    const rewritten = selector.replace(/:hover\b/g, '.hover').replace(/:active\b/g, '.pressed');
    emit(normalizeSelector(rewritten), style, false);
    continue;
  }
  ```
  `emit`（`:553-618`）的 `allowPseudo=false` 只用于拒绝 `::before/::after/::first-line` 伪元素分支（`:571-575`），重写后的 `.hover`/`.pressed` 作为普通类选择器进入 `rules`（`compile.js` 编译产物因此不含 `:hover`/`:active` token）。
- 匹配与索引配套读假类【代码实证】：
  - `matchPseudo`（`tree.js:1476-1481`）：`hover` 返回 `node._classes.has('hover')`，`active` 返回 `node._classes.has('pressed')`（注释 `:1479-1480` 明确关联 `css/compile.js`）；
  - 运行时伪元素同步计划 `refreshPseudoSyncPlan`（`tree.js:2439-2505`）扫描 `ACTIVE_PSEUDO_RULES`（`::before`/`::after` 规则）的选择器，在 subject/ancestor compound 发现**原始** `:hover`/`:active` token 时把 `'hover'`/`'pressed'` 加入 `plan.subjectClasses`/`plan.ancestorClasses`（`:2489-2490,2497-2498`），作为未经 compile.js 重写输入（如夹具/运行时直传规则）的类桶兜底；
  - 事件层 `setHover`（`events.js:225-230`）与 `setPressed`（`events.js:208-213`）直接对真实 `_classes` 做 `classList.remove/add('hover')`、`classList.remove/add('pressed')`。
- 这种假类方案的副作用（编译层重写 + 事件层假类的组合）：
  1. **污染游戏可见 DOM 类状态**：`events.js:229` 调 `hovered.classList.add('hover')` 直接改 `_classes` → `el.className`（`tree.js:4090` 拼 `_classes`）、`el.classList.contains('hover')`、`el.getAttribute('class')`、`[class~="hover"]` 属性选择器、`[class*="hover"]` 匹配全部会看到 `'hover'` 这个**Chrome 里根本不存在的类**！如果游戏自己有名为 `hover` 的类或 JS 读 `className` 做状态判断，或被 observer 记录捕获属性变化，就污染业务状态；`pressed` 同理。
  2. **触发真正的 class 变更副作用链**：`classList.add('hover')` 走 `ClassList.add`（`tree.js:869-880`）→ `recordStyleMutation`（推 style mutation 记录给 observer）+ `markDirty('style', { classChange: next })`（`:5191` 触发 `invalidateComputedForClassChange` 扫描选择器）+ `invalidateSelectorCache()`（全局 `QUERY_CACHE_VERSION` 递增，把刚缓存的所有 `querySelector` 结果作废）。一次鼠标掠过按钮在 Chrome 里只是 `:hover` 伪类状态变化（只重算受 `:hover` 规则影响的样式、仅重绘必要部分），在 typora 里却变成了「DOM `class` 属性变更 + 全局 querySelector 缓存清空 + 选择器缓存重建」。
  3. **污染 `innerHTML` 桥的 class diff**：我们 §4.4 keyed reconcile 比对 `_classes` 时，如果鼠标正 hover 在某个按钮内层/节点上，假类 `'hover'`/`'pressed'` 混在 `_classes` 里会被误当成模板 class 的一部分——reconcile 若按模板静态类清掉 `'hover'` 会破坏 hover 状态（或 hover 状态变化反过来触发 bridge diff 写入）。把伪状态移出 `_classes` 后，`class` 属性永远只包含游戏真实的类，桥 diff 干净无噪声。

【修正规范】独立伪状态位，编译/匹配/索引/事件四层同步改（`c8b2f04` 目前没有任何中间态，4 层必须一起改，否则 `.hover` 类选择器失去匹配来源）：

1. **节点独立伪状态位**：在 `UINode` 增加非持久化交互状态字段 `_pseudoState`（位掩码：`PSEUDO_HOVER = 1`、`PSEUDO_ACTIVE = 2`，构造初值 0，参照 `_focused`/`_focusVisible` `tree.js:4004-4006` 的独立状态字段模式）。该字段不进入 `_classes`/`attrs`/`className`/`classList.value`/`getAttribute('class')`，也不被 `innerHTML` 桥模板类 diff 看见。
2. **编译层保留伪类 token、匹配器读位**：删除 `compile.js:542-548` 的 `.hover`/`.pressed` 重写；`selector` 原样走 `emit(selector, style, true)`（与 `:focus`/`:focus-within`/`:disabled` 等运行时伪类同路径，保留 `:hover`/`:active` token 进 `rules`），由 `matchPseudo`（`tree.js:1476-1481`）的 `hover`/`active` 分支改判 `_pseudoState & PSEUDO_HOVER` / `_pseudoState & PSEUDO_ACTIVE`（`matchPseudo` 本就支持这两个伪类名，现有分支只是读 `_classes`）。`refreshPseudoSyncPlan`（`tree.js:2439-2505`）不再把 `:hover`/`:active` 映射进 `subjectClasses/ancestorClasses` 类桶，改为记录 `plan.pseudoState` 依赖位；`refreshStructuralInvalidation`（`tree.js:2339-2360`）照 `FOCUS_AFFECTS_LAYOUT`（`:2348-2355`）方式预计算 `HOVER_AFFECTS_LAYOUT`/`ACTIVE_AFFECTS_LAYOUT`（选择器含 `:hover`/`:active` 的规则是否有布局键）与 `HOVER_ACTIVE_AFFECTS_OTHER`（`:hover`/`:active` 出现在祖先或非 subject compound，如 `.menu:hover .item`，此时影响后代/兄弟）。
3. **事件层写位不写类**：`setHover`（`events.js:225-230`）与 `setPressed`（`events.js:208-213`）保留同值早退变量（`hovered === node` / `pressedClass === node`），改调新增 `setPseudoState(node, kind, on)`：仅翻转 `node._pseudoState` 对应位；位真变时调 `invalidatePseudoInteractionStyles(node, kind)`：
   - 按预计算 `*_AFFECTS_LAYOUT` 决定 `markDirty('layout')`（纯绘制 hover/active 只 `markDirty('style')`，不递增 `LAYOUT_VERSION`）；
   - 参照 `invalidateFocusStyles`（`tree.js:1453-1474`）做 `recordStyleMutation(node, kind, ...)`（伪状态变化参与样式失效记录，但**不改 `class` 属性**）+ `markDirty('style', { pseudoChange: kind })`（与 §5.4 懒校验衔接：无继承/布局翻转时只标本节点 `_selfStyleInvalid`）；**不调用** `invalidateSelectorCache()`（`QUERY_CACHE_VERSION` 只在真实 class/属性/结构变化时递增）；
   - 若 `*_AFFECTS_OTHER` 为真（9 款游戏待 M1 静态扫描确认实际数量）：按 focus-within 同款保守处理（`tree.js:1464-1473`），登记受影响祖先/后代 `_styleSource`/`_paintSource` 到 `PAINT_SOURCES` 并清相关 `_computed`。9 款现网若命中此类规则多为 hover 变色/按压态，验收以 Chrome Oracle 对拍为准。
4. **伪元素同步登记**：新增 `notePseudoInteractionChange(node)`（并入 `PSEUDO_SYNC_STATES` 增量队列，参照 `notePseudoFocusChange` `tree.js:2595-2598` 的实现），保证 `::before`/`::after` 规则选择器含 `:hover`/`:active` 时 hover/active 翻转后 `syncPseudoElements` 仍能增量对齐，不触发全树同步。
5. **验收与回归**：Chrome 双跑对拍 P0 行为 100% 通过（hover 变色/active 按压视觉、`.active` 游戏自有选中状态完全不受输入影响）；断言任意交互序列后 `_classes`/`className`/`attrs.class`/`[class~="hover"]` 不含 `hover`/`pressed` 假类；`el.matches(':hover')` 与 `matchPseudo` 一致；回归 `conformance` 判定集与 `switch-lab` 中涉及 `:hover`/`:active`/`.active` 的用例；`frame-budget` 确认纯绘制 hover 边界翻转不递增 `LAYOUT_VERSION`、不触发全树 `_computed` 失效。

---

## 7. 三级回退状态机（L1 / L2 / L3）、O(Δ) 探测、熔断与 `tierCounts` 遥测

### 7.1 三级职责与硬约束总表【设计规范（锚点来自 `c8b2f04` 实证或 04 文档已核）】

| 层级 | 名称 | 适用 / 触发 | 更新动作与边界 | 对应硬门 |
|---|---|---|---|---|
| **L1** | 槽位直写（slot direct write） | 文本/颜色/可见性等变更满足 `04-LAYOUT-AND-TEXT-PIPELINE.md` §6.2.5 静态准入：定宽定高、`overflow` 裁剪或脱流、祖先链无内容驱动尺寸、同一已校验 `fontKeyId` 预烘表、不涉 `:empty`/`::first-line`/`:has()` 伪状态翻转、新文本字符均在预烘/字级缓存内且不改折行数 | 遍历 O(变更槽数) 校验准入 → 直写保留态 IR 实例槽位 + TextSlot 常驻动态批（04 §6.2.2–6.2.4）：**不调用 `kernel_step`、不调用 `measureText`**、不改 `_children` 树结构、不递增 `LAYOUT_VERSION`（§5.5.2）；首次挂载/首次变更仍按 §5.5.3 保留 `_paintSource` 至首次 scene 收集完成（`clearDirty`），此后稳态 L1 更新直写常驻动态批、不新增 `PAINT_SOURCES` 源也不走逐帧 collect；文本/颜色只更新实例数据与局部缓冲 | M1 定宽数值 HUD 槽：`kernel_step` 次数 = 0、`canvas measureText` 次数 = 0、单槽 JS ≤ 0.05ms（待 M1 实测）；盒 ≤0.5px、`inkMassMax=0.15` 不放宽、golden 只来自原版 Chrome、DPR=1 与 DPR=2 双测、IR/旧管线两臂 `delta>4=0/maxDelta≤2` |
| **L2** | 反向索引局部依赖重算 + 局部布局 | L1 准入不通过，但变更可局部化：文本固有宽/折行变化、槽位样式键（含继承/布局键）变化、子槽结构增删换、槽位组件重建；且变更字段在 LK2 Delta 可表达（`04` §4.8：`firstLine`/`transformCB`/`intrinsic`/`tag`/`colSpan`/`rowSpan` 变化不能走 Delta） | 由变更槽位集合 Δ 出发经**反向索引**（组件级预编译：槽位 ↔ 依赖规则/样式键 ↔ 依赖槽位/包含块）求受影响闭包 O(Δ)；只对闭包内槽位做样式重算（§5.4 懒校验）与组织 LK2 Delta（`04` §4 固定池隔离 `tree_key`、`DataView` 直读 SoA）→ `kernel_step` → LKO2 直读进预分配 SoA → G0 相对盒服务读回（`04` §3）；`extraKey` 失配或闭包越界（含块尺寸/全局 epoch 变化）不得编码进 Delta | 盒 ≤0.5px（对 native Chrome）；对 Chrome 原版沿用 `paint`/`inkMass`（`inkMassMax=0.15`）/`blob` 并如实报 AA 差；同引擎两臂停稳 `delta>4=0/maxDelta≤2`；L1/L2 生效后的 `_paintSource`/`itemByNode` 必须按 §5.5.3 时序铁律完成首次收集 |
| **L3** | 子树回退原 v2 管线（subtree fallback） | L2 闭包无法局部化（涉及 `firstLine`/`transformCB`/`intrinsic`/`tag`/`colSpan`/`rowSpan`、`:has()`/`+`/`~`/UA table/`mask`、**未注册白名单**的 SVG/`<style>`/`<script>` 等 IR 白名单外机制；离线已注册固定图标 SVG 按 §8.5 走图片槽/静态片段，不触发本行）、`innerHTML` 桥拒绝且不能安全直建、自愈 Full 失败、盒容差 >0.5px、隔离 L2 会话 `status != 0` 不可恢复 | 该子树整体交给**隔离 `tree_key` 会话**的原 v2 管线（`createWasmKernel`/`compat.layout` 通道，`04` §4.9.4）：IR 停止对该子树发 LK2 帧，原 v2 管线写 `node.layout`/`_frame`/`_computed`；DOM 仍是真实 `UINode` 树；**同帧按 z-order 合成**：IR 批与 L3 原管线绘制项进入同一 `scene.paint` 顺序流（`scene.js:4432-4448`），排序统一用 `stackingKey`/`stackingPhase`（`events.js:79-106`），不整帧延迟、不各开全屏覆盖；G0 对该子树 `valid=0`（`04` §3.5） | M2 真游戏 opt-in（`clash-royale` + `boxhead` 首选、`brick-breaker` 备选）：`windowValid=true` 下冷卡组峰值 `frameMs ≤20–25ms` 且冷卡组点击→完整上屏总墙钟 ≤40–50ms（对照 `row.t` 115.7ms，**两项同报不混用**）；与原版 Chrome 同游戏源码双跑 P0 行为对拍 100%；9 款安全巡检 `pageerror=0` |

**状态机与迁移规则【设计规范】**：

- **状态归属**：每个 IR 组件实例持有当前档位 `tier ∈ {L1, L2, L3}`；父组件为 L3 时其内部子组件自然继承 L3 且不再单独发 IR 帧；不同组件互不影响。
- **L1 判定**：每次槽位写入时 O(1) 查预计算槽位静态船票（尺寸/`overflow`/祖先链约束/字体验证状态）+ 本次文本字符集；不满足立即转 L2（记 `fallbackReasonCounts[1]`），禁止「先写进去看是否撑开」。
- **L2 探测（O(Δ)）**：变更来源必须是已知变更槽集合 Δ（IR 槽位写入 API 直接提供；外部直接改 DOM 时由桥/observer 记录映射到受影响槽位）。从 Δ 沿反向索引邻接扩展求闭包，并用 epoch 标记数组（单帧自增 stamp，避免清零/分配）做 visited；总复杂度 O(|Δ| + |E_rev(Δ)|)，与全树节点数 N 无关。闭包若触达组件根/包含块尺寸变化/全局环境 epoch 变化，不遍历全树，直接走隔离 Full 或 L3。
- **禁全树签名**：稳态帧严禁拼全树 canonical 串/结构签名或每帧 `JSON.stringify` 整树（与 `04` §4.8、`.team/work` 历史否决一致；`tierCounts.fullTreeScans` 必须为 0）。只有全局维度变化（viewport/DPR、`ACTIVE_RULES_VERSION`、`rootPx`、`textMetricsEpoch`/`metricsRev`）通过 O(1) 版本比较触发整体 epoch 递增与重排/重建，不做逐帧全树探测。
- **L2 → L3 切换协议**：
  1. 先在原 L2 `tree_key` 停止发送任何 Delta；将当前子树 live 状态整理为一次完整 Full，发送到**新的干净隔离 `tree_key`**（L2 池键与 `createWasmKernel.state.tree` 命名空间永久不相交，`04` §4.9.4；L3 专用固定池或干净备用键），或直接交回原 v2 管线在其未污染 `tree_key` 上走 `compat.layout` Full/rebuild；
  2. 收到 `status=0`（LKO2）或 v2 管线提交成功前，屏幕上保留最后一次已提交画面，不出现半帧切换；
  3. 成功后把该子树标为 L3、G0 `valid=0`、IR 侧不再写其任何 `UINode.layout` 或 `_computed` 共享快照；失败则仍停留 L3 并记原因（自愈 Full 失败原因码见 §7.4 `fallbackReasonCounts[6]`）。
- **降档条件（只允许离屏/修复后重建）**：L3 回到 L2/L1、或熔断解除，只发生在其组件离屏（detach/移出视口/切屏隐藏）、重新挂载或修复开关变更后，通过一次完整 Full/重建重新校验；热帧内不反复试探降档，避免抖动与不可预测峰值。
- **回退链**：L1 不满足 → L2；L2 遇无 Delta op 字段/协议错误/自愈 Full 失败/盒超差 → L3；L3 自身沿用原 v2 管线既有保护（observer overflow Full、JS backend 回退 `compat/src/layout/index.js:100-108`）。所有回退路径必须捕获异常并计入遥测，不得上抛为 `pageerror`。
- **与 G0/命中/读回衔接**：IR 子树几何读回与 `elementFromPoint` 走同一 G0 SoA（`04` §3.4/§3.5）；L3 子树几何读回走原 v2 `node.layout`/`visualRectOf`（`tree.js:536-556,5019-5026`）；两部分在同一次绘制顺序/命中遍历里按同一 z-order 合成，绝不同时把同一区域既归 IR 又归 L3 双画或因排序分裂产生幽灵命中。

### 7.2 熔断规则：同组件 1 秒内 L3 回退 >5 次即钉住至离屏【统一口径 + 设计规范】

- **计数对象**：按组件实例计「L2→L3 回退事件」（含自愈 Full 失败升级、盒超差升级、桥拒绝后转 L3、隔离会话 `status != 0` 升级）。L3 帧正常渲染不计数，L1/L2 正常更新不计数。
- **滑动窗口**：每组件保存定长 6 槽单调时间戳环形缓冲（`Float64Array(6)` 或 6 个数值字段，不分配对象），记录最近 L3 回退发生时刻（`performance.now()` 或注入的单调时钟）；每次新增回退时淘汰 1 秒（`1000ms`）之外的旧记录。若同组件在 1 秒内第 **6** 次（即 `>5` 次）触发 L3 回退 → 置 `pinnedL3 = true`，`openCircuit += 1`，写入 `pinnedComponents` 快照。
- **钉住语义**：`pinnedL3` 组件跳过所有 L1/L2 准入与探测，直接以 L3 原 v2 管线处理，直到该组件离屏（从 root 断开 / 不在可见屏 / 所在屏幕隐藏）；离屏时清 `pinnedL3`、清空时间戳缓冲、`circuitResets += 1`。重新上屏后允许重新从 L1 判定开始。
- **与 L3 正常回退关系**：阈值内 L3 回退后，下次该组件更新仍按状态机从 L1 准入开始判定（可因条件仍不满足而再次 L3），但 1 秒内累计第 6 次立即钉住——这是防「反复在 L2 失败重试轰击隔离会话/tree_key 池与 Full 自愈风暴」的保险丝。钉住期间不再生成隔离 Full，不再占用 L2 池轮换。
- **可观测性**：`pinnedComponents`、`openCircuit`、`circuitResets`、`fallbackReasonCounts` 均进 `__auditMetrics`（§7.4）；测试断言对刻意制造的「每次更新都使 L2 失效」用例验证第 6 次触发钉住且第 7 次不再尝试 L2。

### 7.3 三层判定输入与反向索引（离线预编译 + 运行期 O(Δ)）【设计规范】

- **离线预编译产物（随 IR 组件模板一起冻结，只读）**：
  - `slotDependents`：槽位 → 依赖它的槽位/样式槽/文本槽集合（组件内反向邻接表，用紧凑整数数组/CSR 或小数组存，键为槽位序号）；
  - `slotContainingBlock`：槽位 → 所属包含块槽与 G0 平移作用域 ID（`04` §3.2）；
  - `slotRuleDeps` / `slotAttrDeps`：槽位 → 可能影响它的规则/属性选择器/`var()` 变量链（与 `ACTIVE_RULE_INDEX` 同一套离线结果，按上下文指纹键版本绑定）；
  - `slotPseudoMask`：槽位 → 是否涉 `:hover`/`:active`/`:empty`/`::first-line` 等伪状态；
  - `slotLayoutImpact` 位图：槽位变更是否触及布局键/文本折行/固有尺寸（决定是否需 L2 而非 L1）。
- **运行期探测**：只对 Δ（本次桥/IR 提交的变更槽集合）做队列波前扩展，使用 epoch stamp 数组记录访问；每个访问槽读取上面冻结表，并把「需要重算样式」「需要内核布局」「可 L1 直写」「越界需 L3」分桶，桶计数即 `deepReads`/`patchSlots`。发现布局键影响、`firstLine`/`transformCB`/`intrinsic`/`tag` 变化、或闭包越出组件局部范围 → 升级 L3/隔离 Full，不做全树遍历。
- **全局维度变化**：viewport/DPR、`rootPx`、`ACTIVE_RULES_VERSION`、容器查询环境、`textMetricsEpoch`（`04` §6.2.4）任一变化直接作为 epoch 变更处理（O(1) 比较），不进入 O(Δ) 探测，按 04 §3.3 使相应 G0/样式缓存失效并走全量重排或重建；全局按钮事件（如主题切换）频率低，允许全量但必须是一次事务而非每帧。
- **验收断言**：稳态帧 `fullTreeScans=0`；L1 HUD 场景 `kernelSteps=0`、`measureTextCalls=0`；`deepReads` 随 Δ 线性（用测试夹具改变 1 个槽 vs 20 个槽验证不随组件规模 N 增长）。

### 7.4 `tierCounts` 等遥测字段规范【设计规范】

- **挂载点**：单一全局对象 `globalThis.__auditMetrics`（由 audit harness 安装/读取，不覆写也不依赖 typora 的 `__typoraMetrics`；`perf-cases/lib/metrics-adapter.mjs:143-159,204` 只服务 typora 官方 `__typoraMetrics`，audit 按其 `windowValid`/`start-stop` 习惯自建快照，见 `04` §2.3）。窗口化读取：`__auditMetrics.start(tag)` 清零/记录窗口起点，`__auditMetrics.stop()` 返回窗口快照并保留累计值；热路径只做整数/浮点 `+= 1`，禁止字符串拼接与对象分配，禁止帧内序列化。
- **字段表**（下文 `tierCounts.*` 均指 `__auditMetrics.tierCounts` 下字段）：

| 字段（均位于 `__auditMetrics` 下） | 类型 | 计数单位 / 语义 |
|---|---|---|
| `tierCounts.l1` / `tierCounts.l2` / `tierCounts.l3` | u64（安全整数） | 生效更新次数：每次最终以该层完成的更新/合并窗提交计 1（同一同步写合并窗口只计最终一次，详见 §4.5） |
| `tierCounts.l1ToL2` / `l1ToL3` / `l2ToL1` / `l2ToL3` / `l3ToL1` / `l3ToL2` | u64 | 档位迁移次数（升级/降级/钉住解除后重建），用于观察抖动 |
| `tierCounts.circuitOpened` / `tierCounts.pinnedComponents` / `tierCounts.circuitResets` | u32 | 熔断开启累计次数 / `stop()` 时刻钉在 L3 的组件数 / 离屏解除钉住累计次数 |
| `tierCounts.fullTreeScans` | u64 | 每帧全树签名/全树扫描次数；稳态硬门 **0**（调试 canary 校验不计入验收运行） |
| `tierCounts.kernelSteps` | u64 | IR 路径实际调用 wasm `kernel_step` 次数（对应 `04-LAYOUT-AND-TEXT-PIPELINE.md` §4.9.1 的唯一 ABI 入口，非 `layoutDeltaV2` JS 包装调用次数）；M1 L1 HUD 场景硬门 **0** |
| `tierCounts.measureTextCalls` | u64 | 包装 `measureText` 统计的 IR 路径文本测量调用次数（含字级缓存填充的实测调用）；M1 L1 HUD 槽硬门 **0**（命中预烘表/已验证指纹时） |
| `tierCounts.patchSlots` / `tierCounts.deepReads` | u64 | L1/L2 生效的槽位 patch 数 / 本次探测读取的依赖槽位数（O(Δ) 证据；`deepReads` 与 Δ 规模线性相关而非与组件节点数 N 相关） |
| `fallbackReasonCounts` | `Uint32Array(12)`（固定枚举下标，禁止字符串键） | 0=ok、1=l1AdmissionFail、2=extraKeyChange（firstLine/transformCB/intrinsic/tag/colSpan/rowSpan）、3=contextFingerprintMiss、4=fontNotVerifiedOrCharMiss、5=boxToleranceExceeded（>0.5px）、6=selfHealFullFailed、7=bridgeReject、8=unsupportedCssOrTree（`:has`/`+~`/table/mask/SVG/`<style>`/`<script>`）、9=globalEpochChanged（viewport/DPR/rootPx/ACTIVE_RULES_VERSION/textMetricsEpoch）、10=circuitOpen（钉住 L3）、11=other |
| `g0`（`g0.hits` / `g0.misses` / `g0.boxFallback` / `g0.maxAbsErrPx`） | u64 ×3 + f64 | G0 相对盒平移服务命中次数、未命中回退 `flushLayout` 次数、盒差 >0.5px 回退次数、窗口内观测到的最大盒分量绝对误差 `max(abs(Δx), abs(Δy), abs(Δw), abs(Δh))`（px，实测上报不作承诺；见 `04` §3.5） |
| `bridge`（`applied` / `rejected` / `coalescedWrites` / `sameRenderedSuppressed` / `l3Fallbacks`） | u64 ×5 | `innerHTML` 桥命中骨架键并应用次数 / 拒绝次数（白名单外或键未命中保守路径）/ 同步合并窗口内被合并掉的中间写次数 / 同模板同值跳过写入次数 / 桥拒绝后落入 L3 的子树次数（§4） |
| `tiers`（`tiers.l1` / `tiers.l2` / `tiers.l3`） | u32 ×3 | `stop()` 时刻当前处于各档位的组件数快照（与 `tierCounts` 互补：一个是窗口累计动作，一个是瞬时分布） |
| `window`（`startedAtMs` / `stoppedAtMs` / `mode` / `windowValid`） | f64 ×2 + 枚举字符串（仅 stop 报告层） | 窗口墙钟；`windowValid` 布尔沿用独占窗判据（`perf-cases/lib/gate.mjs:187-197`）；非独占结果标注 `non-exclusive-reference` 不作验收依据 |
| `clockPrecisionNote` | 报告层常量 | 未开 crossOriginIsolated 时 `performance.now()` 有效分辨率约 0.1ms（`04` §2.2 第 4 条）；毫秒汇总在报告层四舍五入 0.01ms，禁止在热路径取整 |

- **验收硬断言**：
  - M1 L1 HUD 槽场景：`tierCounts.kernelSteps === 0`、`tierCounts.measureTextCalls === 0`、`tierCounts.fullTreeScans === 0`、`tierCounts.l3 === 0` 且 `l1ToL3 === 0`、`fallbackReasonCounts[1..] === 0`（除 0=ok 外无回退）；稳态 `tierCounts.l1` 随更新次数增长。
  - M2 `clash-royale` / `boxhead`：9 款巡检 `pageerror=0`；L1/L2/L3 分布与 `fallbackReasonCounts` 按场景如实报告，不隐藏 L3 比例；`tierCounts.fullTreeScans` 全程 0；盒/像素/P0 门按 §7.1 与 `06-QUALITY-GATES-AND-MILESTONES.md` 统一口径执行。
  - 任何未达断言项只能记为未通过并附 `fallbackReasonCounts`/`bridge`/`g0` 诊断，不得放宽阈值或改动 `inkMassMax=0.15` 等既有判据。

---

## 8. 待 M0/M1 实证的不确定点汇总【未证实待验】

1. **M0a 模板覆盖**：4 款游戏（`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`）Top-50 源码模板 ID 对动态构建节点覆盖估算实际落点（≥60% 继续组件 IR / <50% 收缩轻量路线 / 50–60% 灰区出权衡报告）尚未实测，门见 `06-QUALITY-GATES-AND-MILESTONES.md`。
2. **Chrome 对同值 `img.src` / `setAttribute('src', 同值)` 的语义**：原版 Chrome 是否重新触发 update the image data 以及 `load` 事件次数须用 Chrome Oracle 夹具实测后，决定通用 `src` setter/`setAttribute` 中 `startImgLoad` 的 `force` 参数（§6.3.2）；桥内部 reconcile 跳过未变 `attrs.src` 写入的等价性按同一 Oracle 验收。
3. **`innerHTML` 桥收益**：皇战 `openDeck` 两遍 `renderDeck` 的 482 个内层元素新建实际压缩比例与耗时收益、同帧合并窗口在真实 barrier（几何读/focus/DOM 查询外逃）下的覆盖率须 M1 实测；preflight 微基准数字不得直接外推（§4.5、§5.1）。
4. **懒校验与共享 `_computed` 的真实收益/边界**：规则 rev + media/container epoch + 继承签名懒校验在真实动态类/样式变化中的命中与省重算比例、与强制全树 `invalidateComputed` 双模式对拍一致性；`Object.freeze` 共享 `_computed` 在 three/库代码读取路径是否触发未预见写入，须 M1 验证（§5.4、§5.2.4）。
5. **独立伪状态位**：9 款游戏中 `:hover`/`:active` 出现在祖先或非 subject compound 的规则数量与 `*_AFFECTS_OTHER` 触发频率、去假类后 `LAYOUT_VERSION`/帧预算的实际变化，须 M1 静态扫描 + 帧预算门实测（§6.5）。
6. **三级回退命中分布与熔断阈值**：真实负载下 L1/L2/L3 比例、`O(Δ)` 闭包规模、1 秒 >5 次 L3 熔断是否误钉或过松，须 M1/M2 用 `__auditMetrics` 实测后据实汇报（§7）。
7. **`inert`、`elementFromPoint` 与事件序的 Chrome 边界语义**：`inert` 子树在真实指针命中/`click()`/Tab 焦点/`elementFromPoint` 下的精确行为、`contextmenu` 在触屏/右键/iframe 嵌入下的触发时序、`ResizeObserver` 首报与重发时机，均以原版 Chrome Oracle 对拍为准（§6.2）。
8. **性能基线时点**：`#254` backdrop 边缘修复后四块切屏账本（97.5 / 48.6 / 72.0 / 34.2ms 为 `eb90fb9` hflush1 off 臂）须 M0b 在锁定基线干净独占窗重测替换（`04` §2.1、§7；**注意 M19 已合入的 M0b 报告是「原版 Chrome DOM 写入采样」，未测 `frameMs`/四块切屏计时账本，四块切屏干净窗计时重测已由 M34 执行并合入（merge `ae6102c`），但两次正式持锁窗均 `windowValid=false`（postWindow 探针漂移超 ±25%），正式干净窗基线仍未产出（详见 `11` §9）**）；PR #279 已正式干净窗 A/B 裁决默认 OFF，不以 26.1fps 旧脏窗数字或「#279 默认开收益」作预期。

---

## 8. M0b 运行时实测对 DOM 桥设计的直接修正（2026-12-24）

> **证据分层声明**：本节基于已合入 `audit` 的 **M19 M0b 原版游戏运行时 DOM 采样报告**（`audit/reports/m0b/M0B-RUNTIME-REPORT.md`、`runtime-clash-royale.json`、`runtime-boxhead.json`，提交 `5d0d67d`）。采样对象是**原版站点构建 `games/<id>/site`（无 typora、无 IR 注入）**在 Chrome `159.0.8154.113`（headless=true）、viewport **390×844**、DPR 1、硬件 GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)` 下的真实交互流程，探针为 `m0b-probe/1`（`addInitScript` 在页面脚本前注入）。**它是 DOM 写入频率/形态/归因的实测证据，不是计时 benchmark**（不含 `frameMs`/FPS/`drawMs`/GPU 时延/`windowValid` 窗口），其 L1/L2/L3 档位归类为规则 `m0b-tier-estimate/1` 的**【估算】**，不等于 IR 桥已实现的实测命中率。下文所有「桥必须…」均为**由实测直接推导的设计修正规范**。**相关模块合入状态（MS1 快照 `tower-base = 58613f0` 更新；实时以 `git log` 与 `ls src/` 为准）**：截至 MS1 核对，`audit/src/` 下 **26 个模块目录已全部合入主干**，包括 M24 `src/reconcile/`、**M36 `src/dom-bridge/`（merge `4340498`，含 `innerhtml-bridge.mjs`、`value-guards.mjs`、`attach-subtree.mjs`、`computed-cache.mjs`、`events.mjs` 5 个文件）**、M26 `src/text-l1/`、M28 `src/layout-scheduler/`、M25 `src/render-plan/`、M48 `src/layout-l2/`、M49 `src/field-mapper/`、M63 `src/reconcile-ir/`、M54 `src/event-geometry/` 等，以及 M22/M27/M37（`tools/compiler`）/M23（`tools/harness`）。下文个别段落/表格若残留早期「M36/M26/M28 尚未合入主干 / 开发中」字样，均属撰写时点旧快照——**M36 DOM 桥代码已合入在 `src/dom-bridge/`**；但要注意「代码合入」不等于「下述全部桥接优化与 M2 行为门已验收」：例如实读主干 `src/dom-bridge/innerhtml-bridge.mjs:60-110` 可见 `describeInnerHTMLInput` 当前返回 `{ skeleton, slotData, pureStaticString? }` 描述结构，尚未实现下方建议的返回 `{ handled:true, kind:'textOnly'|'emptyClear' }` 专用前置分支（该纯文本/空串特化优化仍是后续增强项），且 DOM 桥尚未与原版 Chrome 跑真游戏 P0 100% 行为对拍。此外 **M33 基线 8 组差异动态实测报告已合入 `reports/divergences/`**（Chrome 原生页内 93/93，typora 页内 confirmed 52 条，8 组全部获动态证据，见 `08` 与 `11` §6），桥实现规避 shim 缺陷时应同时参照 M33 实测证据。跨报告证据汇总见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)，当前模块状态与 MS1 路线图见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)。

### 8.1 实测覆盖路径与边界（clash 18/18 PASS、boxhead 15/15 PASS）【实测】

两款采样均为 **pageerror = 0**，单次运行（非 60s 全量 14 轨迹、非多视口矩阵，未覆盖 clash 完整 3 分钟对战/结算/重赛与 boxhead 死亡结算/多地图等全部路径）：

- **`clash-royale`：18/18 步骤全部 PASS**（采样时间 2026-12-24T09:48:54.789Z → 09:49:20.896Z，总时长 26.107s；console error **0**）：
  - 覆盖路径（18 步）：`title-stable`（标题稳定，主菜单 5 按钮、标题卡组预览 8 子节点）→ 点击真实 `[data-action=deck]` 按钮 `open-deck`（进卡组：22 张收藏卡、8 个卡组槽、5 个预设按钮）→ `deck-scroll-wheel`（原生滚轮滚动 `#screen-deck`，`scrollTop` 0→4xx）→ `deck-scroll-bottom`（赋 `scrollTop=1549` 滚到底，实测 `maxScroll=1549`、`scrollHeight=2393`、`clientHeight=844`）→ `deck-scroll-top`（回到 `scrollTop=0`）→ `hover-card`（真实鼠标 hover 骷髅兵卡，详情面板更新为「骷髅兵」、`detailStatRows=8`、3 个新元素子节点替换）→ `remove-card`（打开移出确认弹层并执行，卡组数 8→7，含空槽显示）→ `add-card`（加回一张，卡组恢复 8/8）→ `filter-spell`（筛选法术，可见卡 3 张、`aria-selected=true`）→ `filter-all`（恢复全部 22 张）→ `preset-click`（点击预设卡组，卡组重排仍为 8/8）→ `start-battle`（点 `#start-battle` 进对战并等倒计时结束：手牌 4 张、nextCard 1、timer `3:00`、圣水 `5`、圣水格 10 段）→ `battle-select-card`（选手牌进入 `placing` 部署态）→ `battle-clear-selection`（取消选择退出 `placing`）→ `battle-steady-sample`（稳态采样 **10.035s**，timer `3:00→2:50`、圣水 `5→8`）→ `battle-pause`（暂停弹层 `hidden=false`）→ `battle-resume`（恢复弹层 `hidden=true`）→ `return-title`（返回标题，标题可见、对战与暂停隐藏）。
- **`boxhead`：15/15 步骤全部 PASS**（采样时间 2026-12-24T09:49:21.043Z → 09:49:40.404Z，总时长 19.361s；**pageerror = 0**；console error **2 条**，经核对**全部是本地静态服务器 `/favicon.ico` 404**（`server 404 2 (/favicon.ico×2)`），与游戏业务逻辑无关——后续桥 M0b harness 断言 `consoleErrors` 时应把已知 favicon 404 与真实 JS console error 分开计数，或静态服务器对 `/favicon.ico` 返回 204，避免误判桥兼容性）：
  - 覆盖路径（15 步）：`title-stable`（标题激活，6 主菜单按钮、4 角色卡、18 地图卡、logo 8 子节点）→ `open-help-modal`/`close-help-modal`（操作说明弹层开/关，3 张帮助卡）→ `open-settings-modal`（设置弹层开：3 个 tab、`bodyRows=7`）→ `settings-tab-game`（切「游戏」tab：`selectedTab='game'`、4 行设置项，含血迹/飘字/自动暂停/操作提示开关段）→ `close-settings-modal` → `open-scores-modal`/`close-scores-modal`（排行榜弹层：`#score-table` 存在、当前 0 行、空态显示——注意此处涉及 UA `<table>`，§2.1 已列为非纯固定盒 IR 特化对象）→ `enter-lobby`（进大厅：3 模式按钮、4 难度按钮、18 地图卡）→ `lobby-toggle-adv`（高级选项开关展开/收起 `hidden` 翻转与 `aria-expanded`）→ `start-game`（点 `#start-btn` 开局进 3D HUD：score `0`、time `00:00`、wave `1`、zombies `0`、武器「手枪」）→ `in-game-sample`（鼠标移动 + 点击射击并采样 HUD **10.043s**：`pointerTicks=64`，时间 `00:00→00:10`、`zombies 0→10`，但 **`score` 保持 `0→0`、kills `0` 未击杀**，因此得分飘字/连杀等击杀分支本次未触发）→ `pause-game`（Esc 暂停）→ `resume-game`（点击继续）→ `return-title`（Esc 暂停后退出并确认返回标题，`gameCleared=true`）。

**对桥覆盖率的直接含义**：M0b 证明了这两条真实流程在 Chrome 上稳定可重复跑通且错误边界清楚，因此它们应当**直接固化为 DOM 桥与 IR 桥的 P0 行为对拍基准脚本**（即 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) 与 §1.2 的 `native` vs `irVariant` 双跑轨迹）：把上述每一步的 `detail` 断言（如 clash 的 `collectionCards=22`/`deckCountText='8/8'`/`visibleCards=3`/`timer`/`elixir`/`hidden` 翻转，boxhead 的 `tabs=3`/`bodyRows`/`mapCards=18`/`timeText`/`zombiesText`/`pauseVisible`）原样复用为桥验收断言，并补充 `pointerTicks`/`elementFromPoint` 拖拽投放（§2.4 指出 clash `elementFromPoint` 决定 `dropAt`）的专项用例——因为本探针**没有测试拖拽出牌投放**（只测了点击选牌/取消选择）。

### 8.2 修正一：纯文本 `innerHTML` 写入必须前置分流直改 Text 节点，绝不进 HTML parser（boxhead 70 次 textOnly 实证）【实测 + 代码实证】

#### 实测事实

- **boxhead 全程 `innerHTML` setter 134 次写入 / 130 次「字符串不同」（其中空串清空 `empty=10`）**。按探针解析归因：可解析为子元素树的写入只有 **54 次（40.30%）**；**不可解析写入 80 次（59.70%）= `emptyClear` 10 次 + `textOnly` 70 次（`textOnly` 单独占全部 innerHTML 写入的 52.24%，占不可解析写入的 70/80 = 87.5%）**。
- 源码机制（已在锁定 `boxhead` `069f3d2` 逐行核对）：`BH.el(tag, cls, html)`（`games/boxhead/ui/core.js:14-19`）在 `html != null` 时一律执行 **`e.innerHTML = html`**；`BH.seg`（`core.js:179-193`）生成设置开关段按钮时调 `BH.el('button', opt[0] === value ? 'sel' : '', opt[1])`，把纯文本标签 `opt[1]`（如 `'开'`/`'关'`/`'窗口'`/`'全屏'`）直接当 `innerHTML` 写；`renderSettings`（`core.js:203,207,210,219`）中的提示文本、行标题 `s.label`、描述 `s.desc`、格式化数值 `s.fmt(...)` 也全部经 `BH.el(..., 文本)` 走 `innerHTML`。同样 `ui/menu.js:159` 地图提示 `BH.el('li', '', t)` 也是纯文本 innerHTML。
- **对照原 `innerHTML` setter（`tree.js:4470-4485`）的浪费**：这 70 次写入没有 `<` 标签（纯文本），但原 setter 仍执行 `this.textContent = ''`（拆掉所有旧子节点、断开引用）→ `parseFragment(html)`（跑正则/标签栈扫描）→ `appendChild` 新 Text 节点 → 推 `previous remove` + **`structure/rebuild`** + `text` 记录。后果是：① 白跑一次 HTML 解析器；② 产生 `structure/rebuild` 让布局 observer 走 `addStructureParent`/`buildDeep` 结构重建，而不是轻量 `text` 浅更新（§4.6）；③ 子节点 `UINode` 身份 100% 换新，丢掉该文本节点/元素上任何引用与缓存。

#### 设计修正规范（插入到桥 `InnerHTMLBridge.apply` 的最前端，优先级高于骨架键查表）

1. **第一关：空串清空快速路径（`html === ''` 或 trim 后为空但需区分空白语义时按 Chrome 规则）**：clash 35 次、boxhead 10 次空串 `innerHTML = ''` 合计 **45 次**。当 `html.length === 0` 时直接走「批量清空子节点 + 一次 observer 结构/text 提交」专用路径（沿用 §5.3 的 `TREE_MUTATION_SUSPEND` 保护与 `previous remove`/`rebuild` 提交协议，**不调用 `parseFragment`**）。注意若原 children 已经为空（`this._children` 过滤 `_pseudo` 后长度为 0），按 Chrome 语义「赋空串给已空 innerHTML 不增删节点」直接早退并记录 `sameRenderedSuppressed`。
2. **第二关：纯文本快速判定（无 `<` 且无 `&`）**：
   - 若字符串 `html` **不含 `'<'` 且不含 `'&'`**（纯字符扫描一次或离线已知调用点无标签）：在 HTML5 fragment 解析中它只会生成**至多一个 Text 节点**（无标签、无实体解码、无注释）。若同时**不含 `\r`/`\n` 等需要解析器规范化的换行组合**（含换行时先按 HTML 输入流规范化 `\r\n`→`\n`），则结果确定为一个文本内容为 `html` 的文本节点。
   - **快路径动作**：若目标 `this` 当前有效子节点恰为**单个 `#text` 节点**（无 `_pseudo` 子节点）：**直接原地更新该文本节点的 `_text`（或经 §6.3 同值检查后写 `textContent`）**，子节点 `UINode` 引用不变、**0 次 `parseFragment`、0 次 `createTextNode`、0 次 `appendChild`、只发一条 `kind:'text'` 记录而绝不发 `structure/rebuild`**（对应 `rust-backend.js:2215-2223` `addShallow` 而非结构重建）；若目标当前子树为空，则只创建一个 Text 节点经批量直链挂入并提交一次插入记录；若目标当前含元素子节点，则按批量替换协议一次性换成该 Text 节点（仍然跳过 HTML parser）。文本值与当前文本完全相同时直接 `return`（同值短路，见 §8.3）。
   - **必须保留的边界守卫**：只要 `html` 含 `'<'` 就**不得**走纯文本快路径（例如 boxhead `ui/menu.js:174` `$('#diff-info').innerHTML = '起始等级 <b>' + ...` 含 `<b>`，必须走普通模板/reconcile 路径）；含 `'&'` 时因实体解码（如 `&amp;`）不能按原串直写 `_text`，交离线实体解码器或保守解析慢路径。同时 `innerHTML` 赋纯文本在 Chrome 中会销毁旧子节点上的监听器——快路径只保留**宿主 `this` 自身的监听器**（本来就在 `this` 上不动），若复用已有的单个 `#text` 节点，其自身本就不可能有元素业务监听器（文本节点无 `addEventListener` 业务挂载点，检查 `_listeners?.size` 防御即可），语义与 Chrome 完全等价。
3. **对 M24（已合入主干 `src/reconcile/`）与 M36（**已合入主干 `src/dom-bridge/`**，merge `4340498`）实现的落点要求**：
   - M24 `planReconcile`（`src/reconcile/reconcile.mjs`）入口输入为解析后的 `template` + `slotData`，适合处理含插值的结构化模板；若直接把裸字符串 `'开'` 当模板 `parseTemplate`，会产生退化模板并走 keyed reconcile 全流程。**M36 已合入 `src/dom-bridge/innerhtml-bridge.mjs` 的 `describeInnerHTMLInput` 当前把纯字符串归一为 `{ skeleton: String(...), pureStaticString: true }`（实读 `:103-110`），尚未前置产出 `{ handled: true, kind: 'textOnly' | 'emptyClear', value }` 短路标记**——因此后续迭代应在已合入的 `describeInnerHTMLInput` / `makeInnerHTMLInterceptor` 最前端**补上**该 `textOnly`/`emptyClear` 专用前置分支（早退直改 Text 节点或清空容器），不进入 `parseTemplate`/`planReconcile`（注意：这是已合入模块上的后续增强项，不是「等 M36 合入」）。
   - L1/L2 档位归属同步修正：M0b 估算规则 `classify.mjs` 目前把 boxhead 这 70 次 `textOnly` 归为 **L2 `markupTextOnlyReplace`（70/70）**（报告 §4 L2 理由栏 `markupTextOnlyReplace 70/70`）——**桥实现纯文本原地 Text 更新后，只要目标文本盒满足 §6.2.5 / 04 §6.2.5 定宽或行高不变准入，就可升入 L1 文本槽更新（盒不变、不进 `kernel_step`）；不满足定宽准入时走 L2 `SetText` 局部文本重排，而不是 `markupTextOnlyReplace` 结构重建**。这是 M0b 估算（L2 88.75%）在真实桥落地后应显著下降的主要来源之一。

### 8.3 修正二：同值短路必须放在桥与 DOM 属性层的第一优先级（文本/classList 97.9% 无效调用实证）【实测 + 代码实证】

#### 实测事实：无效调用是主体而非零头

| API 通道 | clash 全程【实测】（调用 / 值变化，未变率） | boxhead 全程【实测】（调用 / 值变化，未变率） | 桥/基线现状问题 |
|---|---:|---:|---|
| `textContent` setter | **3140 / 67**，未变 **3073（97.87%，约 97.9%）**（`#timer` 723/11、`#elixir-rate` **723/0**、`#phase-label` 723/2、`#elixir-count` 723/4） | 58 / 38，未变 20（34.48%）（boxhead 自身 `set()` 已先过滤，clash 未过滤） | `tree.js` `textContent` 赋值若不清空/重建或标脏不当会放大；即便写同值也会触发现有 `_text` 写入与记录链 |
| `classList`（add/remove/toggle/replace） | **6699 / 126**，未变 **6573（98.12%）**；稳态 10s 内 **4518 / 0（100% 未变，`classList.toggle` 每帧 9 次）**；`button.card.rarity-rare` **1448/0**、`div#battle-clock` **723/0** | **82 / 22**，未变 **60（73.17%）**（`html.menu-open.has-stage` 7/0） | `ClassList.toggle` 本身对 `force` 同值有判断，但游戏大量写 `className`/`setAttribute('class')` 与 `Style` 属性时基线**无同值短路**（`ClassList.value` `tree.js:913-927` 不比空变更就换 Set + `markDirty('style')` + 清子树 `_computed`；`Style` set `:1011-1016` 对 `TRANSITION_ANIMATABLE` 豁免短路） |
| `style.setProperty`（`--p` 等） | **7309 / 650**，其中 **`--p` 7230/571**（`--p` 92.10% 未变；稳态 10s `--p` **5020/505**，89.94% 未变） | 11 / 5（`--p` 0/0） | CSS 自定义属性经 `var()` 驱动下游布局/绘制槽；同值写 `--p` 若走 CSS 变量依赖图递归失效会把整块 HUD 标脏 |

#### 设计修正规范（三级短路次序不可颠倒）

1. **第 1 级（最外层入口同值短路，成本 O(1)，先于一切解析/查表/标脏）**：在桥挂接的 `textContent` setter、`className`/`classList`（`value`/`add`/`remove`/`toggle`/`replace`）、`setAttribute`/`removeAttribute`、`Style` `set`/`setProperty`/`removeProperty`/`cssText` 入口**先比规范化后的当前值与目标值**：
   - `textContent`：`String(value)` 与当前文本（注意排除 `_pseudo` 生成文本的口径与 Chrome `textContent` 一致——`tree.js:4331-4338` 已滤 `_pseudo`）相等 → **立即 return**，不碰 `_children`、不推 `TreeMutationObserver`、不 `markDirty`、不递增 `LAYOUT_VERSION`。（注：Chrome 中给元素赋同值 `textContent` 同样会替换文本节点、触发 MutationObserver childList 记录；此处桥内/文本快路径的同值短路仍按 §6.3.2 的等价原则处理——不触发级联/布局/绘制重算副作用。**注意与属性同值口径分开**：属性同值（§6.3.2）M348 后已改为写宿主存储并投递 attributes 记录，文本的同值 childList 记录不在该口径内，仍只在桥层返回。）
   - `classList.toggle(cls, force)`：`force` 显式传入且布尔值等于当前 `has` 时直接 return（M36 `createGuardedClassList` 的 `toggle` 在 `value-guards.mjs` 的 `createGuardedClassList` 中已实现 `if (on === has) return on;`，**这是正确的，合入时必须保留并确保 typora 原生 `ClassList` 也走同一 guard 或修复原生 `ClassList`**——不能只给 IR 内部节点装 guard 而让落在 L3/未桥接 `UINode` 上的 `classList` 继续空转，因为 M0b 测的就是游戏直接拿到的 DOM 节点！）。
   - `Style` `setProperty`：先规范化属性名与字符串值（trim、去多余空白按属性规则），若 `target._values[key] === strValue` 且**无正在运行的 CSS transition**（不用 `TRANSITION_ANIMATABLE` 一刀切豁免）→ 直接 return（§6.3.2 第 4 条），对 `--p` 自定义属性同样适用（`--p` 不在 `TRANSITION_ANIMATABLE` 内但仍需确认无 `transition: --p ...` 动画依赖；对未注册自定义属性 Chrome 本就不做 transition 插值，直接短路安全）。
2. **第 2 级（桥内 reconcile / IR 槽位层的幂等去重）**：经过第 1 级仍未变的（例如 `innerHTML` 字符串模板级对比、keyed reconcile 属性 diff），按 §4.4.2「无差异不写」原则：class 求差集为空不动 `_classes`、不递增 `QUERY_CACHE_VERSION`（原文 `_classAttr` 的同值写回与单条记录按 §6.3.2 在受守卫调用层处理，不在此层重复写）；文本值相同不重写 `_text`、不发 `structure/rebuild`。接入 IR 组件槽位时走 M20 `runtime.update*Slot`，并先完成 04 §8.1 所述 **`updateTextSlot` 同值短路前移到 `advanceProvider` 之前** 的修正。
3. **第 3 级（判脏与失效精确化）**：过了两级短路后的**真变写入**，按 §6.4 解析后受影响属性判脏（废除 `LAYOUT_CLASSES` 全局类名误伤）与 §5.4 `_computed` 懒校验（非继承属性不递归清子孙）执行。三级串起来才能把 M0b 实测的「clash `classList` 98.12% 未变、`textContent` 97.87% 未变、`--p` 92.10% 未变」从「白跑的 CPU 与失效风暴」压成「O(1) 整数/字符串相等比较即返回」。**验收硬指标**：在 M0b 同一交互脚本上包装计数比较 `irVariant` 与 `native`：桥层 `markDirty('layout')` 增量、`LAYOUT_VERSION` 增量、`kernel_step` 调用次数在稳态 10s 段对纯 `--p`/`classList.toggle` 无效写必须显著收敛，且 P0 行为对拍 100% 通过（同值短路绝不改变最终 DOM 状态）。

### 8.4 修正三：模板归因数据坐实「骨架 + 槽位 + 条件片段扩展」模型，同时纠正对 `insertions` 的读法【实测】

#### 实测模板归因数据

**clash-royale**（全部 innerHTML 捕获写入 **364** 次，ring `capacity=20000` 全保留、`overwritten=0`、`truncated=0`；可解析为子元素树 **329 次**，不可解析 **35 次** = `emptyClear` 35 次，占全部写入 **9.62%**；可解析写入的元素节点权重总和 **1901**）：

| 归因层（`componentShapeKey` / `tagShapeKey` 形态匹配） | 写入次数 | 写入占比（分母 = 364 次全部写入） | 元素节点权重 | 节点权重占比（分母 = 1901） |
|---|---:|---:|---:|---:|
| `exactComponent`（精确组件形态） | 114 | **31.32%** | 228 | **11.99%** |
| `componentExtension`（组件骨架 + 嵌套/条件扩展） | 213 | **58.52%** | 1649 | **86.74%** |
| `exactTag` | 0 | 0.00% | 0 | 0.00% |
| `tagExtension`（仅 tag 骨架扩展：`setCrowns` SVG） | 2 | **0.55%** | 24 | **1.26%** |
| `unmatched` | **0** | **0.00%** | **0** | **0.00%** |

- **汇总口径（与简报/任务书统一，写清分母防混读）**：`componentMatched`（`exactComponent` + `componentExtension`）合计 **327 次写入**，占全部 364 次写入的 **`327/364 = 89.84%`**（占可解析 329 次写入的 `99.39%`），对应节点权重 **`1877/1901 = 98.74%`**；`anyTemplateMatched`（含 `tagExtension`）为 **329 次（90.38%）/ 1901 节点（100.00%）**；`unmatched = 0`。注意 `componentMatched` 的 `89.84%` 分母是**全部 364 次写入（含 35 次空串清空）**，因此它与「可解析写入覆盖率 100%（329/329）」并不矛盾。
- **`componentExtension` 的真实构成（对 M0b JSON 逐条复算）**：213 次中——
  - **200 次来自 `cardElement` 的两个条件插值 FragmentSlot（`src/main.ts:441-448`）产生不同形态拆分（192 次 + 8 次）**：`cardElement` 模板含两个 ternary 插值 `${opts.hand ? '' : \`<span class="rarity">…</span>\`}`（位于 `.cost` 之后、`.art` 之前）与 `${opts.hand ? \`<span class="key">…</span>\` : ''}`（位于末尾 `.name` 之后）；**M0a 静态骨架（`cs_2b5502d232e930c7`）因 ternary FragmentSlot 省略了 `.rarity` 与 `.key` 两个条件节点，只保留 4 个静态 `span`（`.cost/.art/.lvl/.name`）**。200 次写入按目标选择器汇总分布为 common 102 / rare 68 / epic 30（合计 200），但按运行时形态拆分为两个子群（全部 `ins=1, expandedNodes=0`，均为 M0a 4-span 静态骨架的超集扩展）：
    1. **192 次为手牌外卡面（`opts.hand` 为假，如卡组槽/收藏卡/预设预览卡）**：运行时形态为 `root(span.cost(),span.rarity(),span.art(img()),span.lvl(),span.name())`（5 子形态），按目标 `button.card.rarity-*` 拆分为 **common 96 / rare 66 / epic 30（合计正好 192）**；相对 M0a 静态骨架多出的 1 个同级节点是 **`span.rarity`（`.rarity` 稀有度标签）**（对应 `opts.hand ? '' : ...` 分支取真），**与 `.key` 无关**（手牌外不渲染 `.key`）。
    2. **另 8 次为手牌内卡面（`opts.hand` 为真）**：运行时形态为 `root(span.cost(),span.art(img()),span.lvl(),span.name(),span.key())`（5 子形态，**没有 `.rarity`、末尾多一个 `.key`**），按目标拆分为 **common 6 / rare 2（合计 8）**；相对 M0a 静态骨架多出的 1 个同级节点是末尾的 **`.key` 快捷键标签节点**（对应 `opts.hand ? ... : ''` 分支取真）。
  - **13 次来自 `cardDetailMarkup` 的 `detail-stat` 行数展开**：`div#card-detail` 11 次 + `div#card-info-content` 2 次，`expandedNodes=1`（不同卡 stats 条数不同，如 8-stat 详情 35 元素 vs 默认 knight 7-stat 详情 32 元素，见 §4.5.1）。
  - **对桥设计的直接修正**：`componentExtension` 占节点权重 **86.74%**，说明**「严格 `exactComponent` 全等骨架才肯直建、其余全部回退」的快路径策略在运行时最多只能覆盖 31.32% 的写入 / 11.99% 的节点权重**！桥与 IR 离线编译器必须把 `componentExtension` 当成**主路径**来支持：① 对条件插值片段（如 `${showKey ? '<span class="key">…</span>' : ''}`）在离线编译期生成**显式片段槽位（FragmentSlot）与条件子模板分支**（`SEC_DRAW_PLAN` 固定发射序中给该片段分配固定区间，`insertions` 非空时按片段模板挂载，`activeFlag`/片段区间参与 `GEOM` 局部 `order` 更新，见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) §2.5）；② 对 `stats.map(...)` 这类循环片段建 **ListSlot（列表槽）**，以 `templateNodeIndex + occurrenceIndex`（§4.4.1）做 keyed reconcile，行数变化只增删差值行（M24 `planReconcile` 的 LIS `moveBefore`/增删 op 与 `fragmentInserted`/`fragmentRemoved` 计数正好对应此模型）。M0b 中 `M0a 模板组运行时命中` 表还显示 `cs_731a2160174abbbf`（`:650`）、`cs_7afcf5eaefc57007`（`:618`）等 6 个 M0a 组件模板在本次流程命中数为 0，说明**离线 M0a Top-N 排名与运行时真实权重有偏差**（例如 79 次命中的 `src/main.ts:212` `root(img(),i())` 权重 158 高于部分静态高排模板），IR 首屏编译优先级与缓存预热权重应参考 M0b 运行时节点权重（Top 权重 `src/main.ts:441` 1200、`src/main.ts:363` 449、`src/main.ts:212` 158、`src/main.ts:303` 70 合计已占绝大部分权重）。

**boxhead**（全部 innerHTML 写入 **134** 次；可解析 **54 次**，元素节点权重 **160**；不可解析 **80 次** = `emptyClear` 10 + `textOnly` 70，占全部写入 **59.70%**）：

| 归因层 | 写入次数 | 写入占比（分母 = 134 次全部写入） | 元素节点权重 | 节点权重占比（分母 = 160） |
|---|---:|---:|---:|---:|
| `exactComponent` | 47 | **35.07%** | 128 | **80.00%** |
| `componentExtension` | 7 | **5.22%** | 32 | **20.00%** |
| `exactTag` / `tagExtension` | 0 / 0 | 0.00% | 0 | 0.00% |
| `unmatched` | **0** | **0.00%** | **0** | **0.00%** |

- **汇总**：boxhead 可解析的 54 次写入 **`componentMatched` = 54/54（可解析写入 100% 组件命中、节点权重 100%）**；占总写入 134 次的 **40.30%**、节点权重占总可解析权重的 100%（占总写入口径的节点权重没有分母意义，因为另外 80 次不产生元素子节点）。boxhead 的 47 次 `exactComponent`（节点权重 80%）包含 18 次地图卡 `span.no(),span.nm()`、10 次武器槽 `span.k(),span.n(),span.a()`、8 次角色卡 `span.tag(),img(),span.nm()`，以及 **`cs_ca4d02f766d6d483`（`root(svg(path()))`）自身的全部 8 次运行时实例——该 `componentShapeKey` 自身 8 次全部是 `exactComponent`（0 次 `componentExtension`）**。而全部 **7 次 `componentExtension` 的精确拆分**（经 `runtime-boxhead.json` `attribution.recordAttribution` 逐条核对）为：**① 4 次 `BH.icon` 多子形态**（`root(svg(circle(),path()))` 2 次、`root(svg(rect(),path()))` 2 次，均为 3 元素子形态，目标均为 `span@button.mi`）+ **② 2 次 `BH.logo` 9 子形态**（`root(svg(path()×8))`，9 元素，目标分别为 `div#logo` 与 `div#logo-load`）+ **③ 1 次 banner**（`root(div.b-lbl(),div.b-main())` 即 `div.b-lbl()+div.b-main()`，2 元素，目标 `div#h-banner`，`ui/hud.js:188:16`）。前 6 次（①+②）在 `recordAttribution` 与 `templateGroups` 表中归到 **M0a 模板组 `cs_ca4d02f766d6d483`（其 `templateSourceIds` 为 `ui/core.js:124:12`）**（该模板组 `runtimeInstances` 合计 14 = 自身形态 8 次 `exactComponent` + 匹配进该组的 6 次 `componentExtension`），机制经 `tools/m0b/lib/shape-attribution.mjs:414-430` 核实：① `ui/core.js:124:12` 是 `BH.logo` 内 `return '<svg …>' + out + '<path …/></svg>'` 字符串的源码位置，M0a 在该位置静态抽取出的模板 `componentShapeKey` 恰为 `cs_ca4d02f766d6d483`（`root(svg(path()))`）；② M0b 做 `componentExtension` 归因时按**形态树超集匹配**（`matchShapeTrees(..., { allowExpansion: true })` + `pickBestExtensionMatch`）选最佳 M0a 模板组并继承该组的 `templateSourceIds`——`circle+path`、`rect+path`、`path×8` 的 SVG 子标签序列均可覆盖单个 `path` 子序列，故这 6 次不同运行形态的扩展匹配都选中了 `cs_ca4d02f766d6d483` 模板组（使 `BH.icon` 的 4 次多子形态与 `BH.logo` 的 2 次形态在模板组归因上共享了该组模板源 ID `ui/core.js:124:12`）。**因此必须区分两个统计维度**：按「运行时自身 `componentShapeKey`」统计时，`cs_ca4d02f766d6d483` 自身只有 8 次且全是 `exactComponent`（0 次扩展）；按「匹配到的 M0a 模板组 `templateGroupKey`」聚合统计时，该模板组才显示 14 实例 / `componentExtension×6`——报告 `templateGroups` 表那一行的 6 次扩展正是**跨成员形态匹配进同一模板组的聚合数字，不能记成 `cs_ca4d02f766d6d483` 自身形态发生了 6 次扩展**；第 ③ 次 banner 则匹配到 `ui/hud.js:188:16` 对应的 M0a 模板组。
- **对桥覆盖率的正确表述**：以后汇报桥「模板覆盖率」必须**同时报两个分母**：① **可解析结构写入的组件命中率**（clash `327/329 = 99.39%` 组件命中 / `329/329 = 100%` 含 tag；boxhead `54/54 = 100%`）；② **占全部 innerHTML 写入的比例**（clash `89.84%` 组件命中；boxhead `40.30%`），并**把空串清空与 textOnly 纯文本从「模板未命中/不可解析」里拆出来单列**——它们不是「IR 搞不定的复杂 HTML」，而是根本不需要 HTML 模板的独立快路径（§8.2）。拆出这两条快路径后，两款游戏在 M0b 轨迹中的 `innerHTML` 写入**没有任何一次 `unmatched`**（clash 35 空串 + 329 组件/tag 覆盖，boxhead 10 空串 + 70 纯文本 + 54 组件命中，合计 100% 有确定归属路径），唯一需要特殊处理的是下节的 SVG。

### 8.5 修正四：L3 几乎全部来自 SVG 字符串注入——提出「预编译固定 SVG 图标资产 / 图片槽」替代 L3 回退【实测 + 设计规范】

#### 实测 L3 估算分布与来源【估算（基于实测来源标签）】

一句话结论：**两款游戏 M0b 的 L3 估算写入 100%（不只「几乎全」）来自含 SVG 字符串的 `innerHTML` 注入**——clash 是 `setCrowns` 的 `CROWN_SVG` **2 次**；boxhead 是启动期的 SVG 图标与字标共 **14 次**（其中 `BH.icon` 按钮 SVG 图标 **12 次**、`BH.logo` 像素字标 **2 次**，合称「SVG icon/logo 14 次」），没有任何一次 L3 来自普通 div/span/button 结构或布局属性变更。

| 游戏 | 总包装写入（实际变化） | L1 估算（调用占比 / 变化占比） | L2 估算（调用占比 / 变化占比） | L3 估算（调用占比 / 变化占比） | L3 规则与来源【JSON 逐条核对】 |
|---|---:|---|---|---|---|
| `clash-royale` | **18416（2053）** | **10449 次（56.74%）**，实际变化 **717 次（34.92%）** | **7965 次（43.25%）**，实际变化 **1334 次（64.98%）** | **2 次（0.01%）**，实际变化 **2 次（0.10%）** | 全部 2 次均为 `markupUnsupportedFeature`（`unsupportedTags: ['svg']`）：`div#enemy-crowns` 1 次、`div#player-crowns` 1 次（`seq=340/341`，`t≈10730.5/10730.8ms`），即 `setCrowns`（`games/clash-royale/src/main.ts:620-624`，`el.innerHTML = [0,1,2].map(i => \`<span class="crown${i<count?' filled':''}">${CROWN_SVG}</span>\`).join('')`）——其形态 `root(span(svg(path(),path())),span(svg(path(),path())),span(svg(path(),path())))` 属于 `tagExtension`（仅 tag 骨架扩展，**不计入 componentMatched**；若按 `05` 原 §7.1 把「SVG」一律送 L3 原 v2 子树管线，这 2 次皇冠条更新就会触发子树 L3 切换） |
| `boxhead` | **738（646）** | **69 次（9.35%）**，实际变化 **43 次（6.66%）** | **655 次（88.75%）**，实际变化 **589 次（91.18%）** | **14 次（1.90%）**，实际变化 **14 次（2.17%）** | 全部 14 次均为 `markupUnsupportedFeature`（`unsupportedTags: ['svg']`），**且全部集中在初始页面菜单构建阶段（`seq=1..14`，`t=47.7..50.6ms`，首个 `title-stable` 步骤之前的初始化窗口），后续 15 个交互步骤中 L3 新增为 0 次**：`BH.logo()`（`ui/core.js:118-124`）写 `div#logo` 与 `div#logo-load` 各 1 次（`root(svg(path()×8))`，各 9 元素），其余 **12 次全部是 `BH.icon(name)`（`ui/core.js:83-85`）图标 SVG 字符串**（12 个按钮 `span[data-icon]`：11 次 `span@button.mi` + 1 次 `span@#play-back`；形态为 `root(svg(path()))`×8、`root(svg(circle(),path()))`×2、`root(svg(rect(),path()))`×2，每个图标仅含 1 个固定 `<svg>` 加 1～2 个固定 path/circle/rect 子节点，**颜色由 `stroke="currentColor"` 继承 CSS `color`**） |

> **重要解读（避免高估 SVG 动态开销，也避免低估静态 SVG 覆盖价值）**：boxhead 的 14 次 SVG innerHTML **全部在初始启动一次性注入**（不是每帧重绘），因此它**不是运行时帧预算的持续压力源**，但如果不做资产化处理，这 14 个节点会成为 **14 个常驻 L3 子树**（连带 icon span 及其父按钮周边被拉入原 v2 `scene.collect`/绘制流，且 boxhead 这 12 个 icon 未来换主题色/`color` 时还得走 L3 级联）。clash 的 `setCrowns` 2 次虽只发生在对战 HUD 皇冠数变化/结算刷新时（本次稳态 10s 内 0 次），但它是典型的「纯展示固定图形被当 HTML 字符串重写」模式（3 个 `<span class="crown">` 内嵌固定 `CROWN_SVG`，真正动态的只有 `filled` 类切换 0..3 个！）。此外注意 L3 估算规则（`classify.mjs:226-227`）会把 `exactTag`/`tagExtension` 中非组件形态也归入 L3（例如 clash 这 2 次 `tagExtension` 若不含 `svg` 本来也会因只匹配 `tagShapeKey` 而归 L3）——所以**L3 规则需要区分「真机制白名单外（如 UA table、mask、`:has`）」与「只是骨架签名没命中 M0a 预编译模板但结构本身简单合法」**。

#### 设计优化方案：预编译固定 SVG 图标资产 + 纹理/图片槽（替代对图标字符串的 L3 回退）

**核心观察**：两款游戏中所有触发 `markupUnsupportedFeature` 的 SVG 都是**几何路径 100% 固定、离线已知的图标/字标资产**（clash 的 `CROWN_SVG` 是常量字符串；boxhead 的 `ICONS` 是固定字典 12 个图形，`BH.logo` 是由固定 `GLYPHS` 位图生成的固定 path 集合），运行期**从不改变 SVG 内部 path 的 `d`/`cx`/`r` 几何**，只改变外层 class（如 `crown filled`）或继承色 `currentColor`。这类 SVG 完全不应该被当成「运行期动态 SVG 子树回退 L3」，而应离线资产化为以下两种 IR 原生形态之一：

1. **方案 A（首选通用）：离线 SVG → 图集纹理 / 图片槽（`TexInstance`，批 B）**
   - 在离线编译期（M37 AIR1 编译器 `tools/compiler/` 已合入主干 `0bf6e94`，配合后续图标资产烘焙扩展）把每个固定 SVG 图标按目标显示尺寸与**各静态配色变体**（例如皇冠的 `filled` 金色/亮色与未填充暗色两态、按钮图标的常规色/hover/disabled 色——或白模 alpha 遮罩 `texMode=1` 按 `color` 实例 tint，准入遵守 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) §4.3：确认源 RGB 为白/靠 alpha 成形才允许 tint，彩色 icon 用 `texMode=0` 预烘多色版）光栅化成 PNG/RGBA 位图或矢量预展开多边形图集，分配固定纹理资产 ID（`texAssetId`/`uvRect` 常量表）。
   - IR 组件模板里把图标槽声明为 **`image` 类型槽位**（M20 `templates.mjs` 已原生支持 `SLOT_TYPES` 含 `'image'`，对应 `u32` 字段类型！用 `texAssetId`/`contentId` 索引图集 UV 表）：运行期 `setCrowns` 类更新只改外层 3 个 `state` 槽（`filled` 布尔 → `updateStateSlot` 预编译 statePatch 切 icon 资产的 `texAssetId` 或 tint）与皇冠数量激活位（`visibleFlag`），**0 次 HTML 解析、0 次 SVG 字符串注入、0 次新建 `<svg>` DOM 节点、直接进批 B 合批，完全不触发 L3**。
   - 对 `currentColor` 单色线性图标（boxhead `BH.icon` 明确是 `fill="none" stroke="currentColor"`）：白模/alpha 遮罩 + 实例 tint 可让 hover/主题换色只写实例 `a_tint`（`FIELD` 更新，0 重光栅）；若边缘 premultiplied alpha 舍入超内部增强门，按 03 §4.3 退回「按颜色预烘多份纹理资产」，同样不进 L3。
2. **方案 B（保留 DOM/矢量语义时）：离线把 SVG 预展开为固定矢量原语子模板（批 A `primMode`）或受控静态 SVG DOM 片段**
   - 对简单线性 path/circle/rect 图标，离线也可编译为固定 `primMode=0/1` 矢量槽（圆/矩形环/线段）进批 A；但复杂任意 Bézier path 不适合 v1 `primMode 0..3` 覆盖范围，**v1 首选方案 A 预烘焙图集图片槽**。
   - 若某处确实要求 DOM 中存在真实 `<svg>` 节点（例如游戏脚本会 `querySelector('svg path')` 或读其属性——§2.4/§2.1 检索表明 9 款游戏没有任何读取 SVG 子树的需求，`innerHTML` getter 读取也是 0），桥仍可提供一个**「白名单静态 SVG 常量片段直建器」**：离线把 `CROWN_SVG`/`BH.icon` 这几个固定字符串解析成不可变节点计划（tag、`viewBox`、`d`、stroke/fill 属性全部离线校验无 `<script>`/事件属性/`style`/`foreignObject`），运行期用 §5.2 工厂 + `createElementNS` 正确命名空间一次创建复用，**只 patch 外层 `span` 的 `filled` class**，绝不每次重写整个 `<svg>` 字符串。这样即使不转纹理图集，也把「L3 回退原 v2 子树管线」降级为「普通 DOM 静态子树 + L1/L2 class/visible 槽位更新」。
3. **适用边界与防滥用红线**：本优化**只**适用于**离线常量白名单中的固定 SVG 资产**（按 `sha256`/常量 ID 精确匹配模板字符串）。运行期若出现任何非预注册动态 SVG 字符串、含 `<script>`/`onload`/外链 `href`/`foreignObject`/复杂滤镜的 SVG，仍按 §4.3 `fastEligible=false` 与 §7 状态机走 L3（或拒绝直建），绝不放宽白名单搞「任意 SVG 字符串直拼」。`markupUnsupportedFeature` 档位规则同步拆细：「已注册固定图标资产命中」→ 走图片槽/静态片段（不再计 L3，计入 `bridge.assetIconHits` 遥测），「未注册 SVG 标签」→ 才计 `UNSUPPORTED_CSS_OR_TREE`（`FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE = 8`，`src/runtime/metrics.mjs:10`）。

### 8.6 综合修正清单与相关模块落点对照表（状态按本次核对时点标注）

| 修正项 | M0b 实测依据（及 M33 动态证据） | 对原设计（§1–§7）的具体调整 | 实现落点（MS1 `58613f0` 合入状态已核实） | 验收判据 |
|---|---|---|---|---|
| **纯文本 / 空串 innerHTML 前置分流** | boxhead `textOnly` **70 次** + `emptyClear` 10 次（合计 59.70% 不可解析）；clash `emptyClear` **35 次**（9.62%） | 在 §4.1 `InnerHTMLBridge.apply` 最前面插入「空串清空」与「无 `<` 无 `&` 纯文本直改 Text 节点」快路径，先于骨架三元组查表与 `parseFragment`；纯文本原地 patch 只发 `text` 记录不发 `structure/rebuild`（§4.6） | M36 `src/dom-bridge/innerhtml-bridge.mjs`（**已合入主干**，merge `4340498`）：现有 `describeInnerHTMLInput` 返回 `pureStaticString: true` 描述，**前置 `{handled:true, kind:'textOnly'}` 分支仍待补**；M24 `reconcile.mjs`（已合入）无需改纯文本模板语义 | textOnly 快路径 `parseTemplate` 调用次数 = 0、`querySelector` 结果与 Chrome 一致；满足定宽准入时 IR 侧 `kernel_step=0` |
| **同值短路第一优先级** | clash `textContent` **97.87%** 未变、`classList` **98.12%** 未变、`--p` 92.10% 未变；M33 A3 外部证实同值属性写多余布局计数差异 | §6.3.2 同值短路提升为桥、原生 `ClassList`/`Style`/`textContent` 通用层**与** IR `update*Slot` 双层强制前置 | M36 `value-guards.mjs`（`createGuardedClassList`/`setAttributeGuarded`/`createDataset` 含 `deleteProperty` 等，**已合入主干**，通过 adapter/原型挂载接入运行时）+ M20 `slots-update.mjs`（已合入，`previousText` 与 `advanceProvider` 先后顺序见 04 §8.1 核对） | 同轨迹下同值短路计数覆盖上述高比例，稳态 `kernel_step`/布局计数增量受控且对 Chrome 行为对拍 100% |
| **条件片段插值与列表扩展作为主路径（FragmentSlot / ListSlot）** | clash `componentExtension` **213 次 / 58.52% 写入 / 86.74% 节点权重**；`componentMatched` **89.84% 写入 / 98.74% 节点权重**，`unmatched=0`；boxhead 可解析写入 **100%** | §4.3 准入与 IR 模板编译不能只支持 `exactComponent` 全等骨架；离线编译展开为 `FragmentSlot` / `ListSlot`（keyed reconcile） | M24 `skeleton.mjs`/`reconcile.mjs`（已合入）+ M63 `src/reconcile-ir/`（`classifyFragmentUpdate`/`commit-coalescer`，**已合入**）+ M37 `tools/compiler/`（已合入；Fragment/List 与真实偏移/图标资产烘焙仍需按产物 manifest 核对） | clash 卡组/详情/筛选/预设流程的 213 次 `componentExtension` 写入命中 Fragment/List 槽路径，`unmatched=0`，盒容差 ≤0.5px |
| **固定 SVG 图标资产化替代 L3** | L3 估算全部来自 `svg`：clash **2 次**、boxhead **14 次**；M33 A5 证实 `innerHTML` 解析器对 SVG/canvas 等节点行为亦偏离 Chrome | 区分「未注册动态 SVG」（仍 L3）与「离线常量白名单图标 SVG」（预编译图集图片槽或受控静态片段只 patch 外层 class） | M37 离线编译器（已合入；SVG 图标烘焙表为后续扩展）+ M20 `updateStateSlot`/`updateVisibilitySlot`（已合入）+ M25 `src/render-plan/`（**已合入**，merge `6fa2d4a`）与 `src/text-pack`/图集纹理通道（消费图片槽） | 两款轨迹中「已注册图标」产生的 L3 回退次数降为 **0**（未注册 SVG 仍正确回退）；图标像素对 Chrome golden 过 `paint`/`inkMass`（`inkMassMax=0.15`）门、DPR=1/2 双测 |
| **桥 P0 行为对拍基准轨迹固化** | clash 18/18、boxhead 15/15 全 PASS，pageerror 均 0（boxhead 2 条 console error 仅 favicon 404） | 把这两条 M0b 轨迹与每步 `detail` 断言直接纳入 §1.2 `native` vs `irVariant` P0 行为对拍集；补齐本探针未覆盖的拖拽出牌 `elementFromPoint` 投放、boxhead 击杀飘字分支用例 | M23 M0b harness（**已合入主干** `047c263`，`tools/harness/`）/ M34 干净窗基线（**已合入主干** merge `ae6102c`，负责四块切屏计时重测——本节 M0b 数据不含计时；M34 两次正式窗均 `windowValid=false`）/ M35 mountIR（**已合入主干** merge `3e4b481`，非独占参考窗原型且未接布局内核） | `windowValid=true` 计时窗与 P0 行为对拍窗分开报告；`pageerror=0`，console error 排除 favicon 后保持业务 0 新增 |