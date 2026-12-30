# 02 — 组件 IR、槽位与数据格式规范（IR Spec & Slots）

> 适用范围：`audit` 离线组件模板 IR 的模板主键、外部依赖闭包、槽位模型、伪元素内建绘制子槽、CSS 属性到实例字段/脏级映射、CSS 变量反向索引、`statePatch` 状态补丁表与纯数据二进制格式。渲染合批与离屏 pass 岛见 [03-RENDERING-AND-BATCHING](03-RENDERING-AND-BATCHING.md)；布局与文本度量细节见 [04-LAYOUT-AND-TEXT-PIPELINE](04-LAYOUT-AND-TEXT-PIPELINE.md)；DOM 桥与 L1/L2/L3 回退执行体见 [05-DOM-BRIDGE-AND-FALLBACK](05-DOM-BRIDGE-AND-FALLBACK.md)；质量门见 [06-QUALITY-GATES-AND-MILESTONES](06-QUALITY-GATES-AND-MILESTONES.md)；编译器与加载器统一字节契约见 §8.7；当前任务进度、工程手册与证据台账分别见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)、[`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)、[`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)。

> **2026-12-30 状态指针（as-of base `6ac5cc6`，M263）**：本文为 IR 规范正文；当前合入状态、统一核心 v1（1,722,438 B / 112 exports / ABI 1 / `0x7e`）、ABI v2 `dist-v2`（2,293,158 B / 159 exports / ABI 2 / `0xffe`）与 **ABI v3 `dist-v3`（2,315,944 B / 175 exports / ABI 3 / `0x1ffe`，`CAP_ARENA_HANDOFF 0x1000`）** 产物数字及 M259–M262 在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l（上一轮 as-of `e415afee4` 快照见 §0.1k、`e6e223f7` 见 §0.1j）。
>
> **2026-12-30 状态指针（上一轮，as-of base `e415afee4`，M246；已被上方 as-of `6ac5cc6` supersede，原文保留）**：本文为 IR 规范正文；当前合入状态、统一核心 v1（1,655,589 B / 112 exports / ABI 1 / `0x7e`）与 ABI v2 `dist-v2`（2,197,205 B / 159 exports / ABI 2 / `0xffe`，feature 默认 off、Web/wx 运行默认已切 `dist-v2`）产物数字及本波在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k（上一轮 as-of `e6e223f7` 快照见 §0.1j）。

## 0. 基线、口径与证据分层

### 0.1 锁定基线与仓库边界【代码实证】

| 项 | 锁定值 / 规则 |
|---|---|
| typora 代码基线 | commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，typora `origin/main` PR #284）。只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`，`HEAD` 已实测为 `c8b2f048` 且工作树干净 |
| 代码引用格式 | typora 引用一律写相对 typora 仓根的 `路径:行号`（默认基线 `c8b2f04`，下文不再逐条重复 commit 号，但所有行号均在该树实测核对）；游戏引用写 `games/<id>/...:行号` |
| 只读游戏子仓版本 | 本次核验时主仓 `games/` 子仓 `HEAD`：`clash-royale` `e75e363eb4ff01a8574707dbf6c0f57016a02f76`、`boxhead` `069f3d250b396cad1d596550fae6286f900abd26`、`sheep-sheep` `df3e7e0db3ba557926805ba12a40b6fcbdcc28d7`、`brick-breaker` `9ca408fc87f88ce580fbf07aa7659b68fa7bb3d6`（`games/*` 全程只读，禁改源码） |
| 外部根解析环境变量 | `AUDIT_TYPORA_ROOT`（默认解析到 `audit` 同级的 `../typora-wt-audit`，锁定清单文件 `audit/typora-baseline.json`）；`AUDIT_GAMES_ROOT`（默认 `../games`）。在 Tower worktree 中默认相对路径不存在或 `games/<id>` 是空 submodule 目录时，回退经 `git rev-parse --path-format=absolute --git-common-dir` 定位主仓根再拼 `typora-wt-audit` / `games`（与 M14/M15 路径解析纪律一致） |
| 当前判定集代码事实 | `c8b2f04` 的 `conformance/cases.json` 实测 `cases.length = 208`、`next = 221`。子仓 `docs/` 文首历史计数与根仓旧账本数字不作验收分母；本阶段纪律禁浏览器，所有浏览器像素/计时数字均引用已落盘报告或标【估算/推断】/【未证实待验】 |
| GitHub 与许可证 | 目标仓 `Fzcpp/audit`（**public 公开开源仓**，<https://github.com/Fzcpp/audit.git>，ADR-022 由私有转公开）；许可证 PolyForm Noncommercial 1.0.0（与主仓 `lowpoly-game` `LICENSE` 正文一致，完整条款放 `audit/LICENSE`；`package.json` `private: true` 仅防误发 npm） |
| 本地与 Tower 跟踪方式 | 本地落点 `D:\Projects2027\lowpoly-game\audit`；Tower 模式下作为本地集成分支 `tower-base-20261224` 的普通目录 `audit/**` 跟踪（不进根仓 `main`/`origin/main`，不改根仓 `.gitmodules`/`.gitignore`/gitlink，不触发 Pages CI）。每次 Tower 合并后由 Chief 同步发布到 `Fzcpp/audit`（独立 git 历史），本地 `lowpoly-game/audit` 同时维护指向 `Fzcpp/audit` 的独立 `.git` |

证据标记约定：【代码实证】= 在锁定基线代码或磁盘原始 JSON/源码上直接读取或纯 Node 只读脚本复算确认；【估算/推断】= 由代码路径/静态结构外推、未在浏览器计时窗验证；【未证实待验】= 尚无直接证据、必须由 M0b 或 M1 实验闭环的不确定点。本规范阶段未启动任何浏览器、未安装依赖、未改任何 `games/*` 或 `typora-*` 文件。

### 0.2 为什么需要组件 IR：统一性能账本（引用口径，非新测）【代码实证】

下表为全系列统一账本（默认开 B5c + FSM-1，`hflush1` off 臂 `eb90fb9`，`windowValid=true`，390×844），原始来源 `.team/work/perf/hflush1-ab-report-eb90fb9.md` 与根仓 `docs/ARCHITECTURE-AND-VISION.md`。它说明 IR 主战场是级联准备 `Lp`、收集 `C` 与段重光栅 `D`，而不是纯 Rust 求解 `K`。

| 指标（ms） | 冷卡组 | 冷对战 | 稳卡组 | 稳对战 |
|---|---:|---:|---:|---:|
| `Lp = layoutMs - kernelMs`（大头为 `prepMs`） | 47.9 | 25.9 | 39.65 | 22.25 |
| `K = kernelMs`（其中纯 `wasmMs`） | 9.9（5.2） | 4.2（2.7） | 9.2（4.45） | 2.4（1.35） |
| `C = collectMs` | 16.4 | 7.4 | 12.65 | 3.85 |
| `D = paintMs - collectMs` | 22.8 | 11.0 | 8.95 | 4.8 |
| 互斥余量 | 0.6 | 0.2 | 0.6 | 0.1 |
| **峰值 `frameMs`（五项互斥和）** | **97.5** | **48.6** | **72.0** | **34.2** |
| 峰值帧外 `syncMs`（点击 handler） | 10.9 | 9.3 | 6.0 | 5.7 |
| rAF 对齐/观测间隙（`row.t - syncMs - frameMs`） | ~6.8 | ~13.9 | ~10.45 | ~14.2 |
| `row.t`（点击→见到峰值帧） | 115.7 | 72.7 | 86.95 | 53.35 |

- 【代码实证】`Lp` 内部主要是 `layoutStyleOf` 级联与 `text-batch` 规范化：`metaOf` 在查内容缓存 `metaContentCache` 之前先跑 `prepareStyle`（`src/layout/text-batch.js:74-94`），`styleCompactKeyOf` 序列化在 `src/layout/text-registry.js:75`；删 prewarm 后 `preloadEntries`（`src/layout/text-registry.js:212`）生产零写入（写入函数 `preload` 在 `src/layout/text-registry.js:315`，生产无调用），但每次请求仍经 `lookupPreload` 现算 `preloadKeyOf` 后查空表（`src/layout/text-batch.js:147-151`、`src/layout/text-registry.js:163,394-399`）。IR 槽位直接携带预注册 `fontKeyId` 与样式/字段 ID，从结构上绕开这段规范化。
- 【代码实证】计时门防混用：B18 `timer`/`elixir` 0.3/0.5 门测的是 `kernelMs`（不含级联 `prepMs`），分母为历史 `405bc22` wasm 探针而非 Chrome，协议硬要求已被 `c335c73` 删除的 prewarm（历史 763/763），原协议前提已失效；`timer` 失败主因 0.1ms 取整与小样本（wasm p50 仅 0.2ms），`elixir` 失败主因每轮只抓冷首跳变 `5→6` 触发 `reflow=74` 重复度量（暖态 elixir wasm ~0.31ms 本可过门）。详见 [08-BASELINE-DIVERGENCES](08-BASELINE-DIVERGENCES.md) 与 [06-QUALITY-GATES-AND-MILESTONES](06-QUALITY-GATES-AND-MILESTONES.md)。IR 定宽数值槽把更新移出 `kernel_step`，但验收必须同时看单槽端到端 JS 与 `measureText` 计数，不拿旧 `kernelMs` 门充数。
- 【代码实证】`#254` backdrop 边缘 kClamp 修复合入主线后，上表 `97.5ms` 等数字是 `eb90fb9` 历史干净窗参照，正式 M0b 仍要求 `c8b2f04` 干净锁窗重测（详见 `06`）。截至 MS1 核对（`tower-base=58613f0`），**M34 已执行两次正式持锁重测并合入报告（`reports/baseline/`），但两次 `windowValid` 均为 `false`**（postWindow 探针漂移超 ±25%，Attempt-1 另有负载 74.64%），故正式 `windowValid=true` 新基线仍未达成、§上表仍按历史参照引用；M34 参考中位数（76.85/54.5/29.65/31.25ms）不作基线（见 `11` §9）。已落盘的 `reports/m0b/`（M19）是原版 Chrome DOM 功能采样，不是 typora 基线切屏计时窗。

### 0.3 与 M14/M15 并行代码任务的契约对齐【代码实证】

本文二进制容器、槽位 opcode、`statePatch` 条目格式与并行任务 M14 已落盘模块逐字对齐（核对时读取自 `wt-14` 工作树，经 Tower 评审合并后落在 `audit/src/ir/`）：`bytes.mjs`（纯 JS UTF-8/UTF-16、LEB128 与 5 字节定长 `writeVarint5At`）、`container.mjs`（`AIR1` 容器与零拷贝视图、UTF-16 字符串池）、`slots.mjs`（`applySlotOps`/`mergeDirtyRanges`/`cloneInstanceBlock`）、`lk2-patch.mjs`（LK2 5 字节槽补丁与头部校验）。模板来源 ID 命名 `templateSourceId = '<relFile>:<line>:<col>'` 与 M15 `audit/tools/m0/template-scanner.mjs` 约定一致。

## 1. 组件模板主键：源码模板字面量 / 创建函数调用点 ID

### 1.1 为什么 `tag + 子元素 tag 序列` 不能做组件主键【代码实证】

【代码实证】对巡检落盘的 4 款静态初始树 `.team/work/patrol/20261224-4e6b026/site/typora/<id>/compiled.json` 的 `root` 树复算（口径：排除 `tag === '#text'` 节点，含 `<svg>` 根节点且 SVG 根在产物中为无 `children` 的叶子；骨架键 `sig = n.tag + "(" + 子元素tag序列 + ")"`；多实例分化在 `length >= 2` 的同骨架组内按实例数加权统计）：

| 游戏 | 元素数 N | 骨架种数 | `tag(子tag)` Top10 / Top20 覆盖 | Top10 内叶子骨架节点占比 | Top20 内叶子骨架节点占比 | 多实例组内 class / 文本 / 属性 / 任一字段分化 | inline style 分化 |
|---|---:|---:|---|---:|---:|---|---:|
| `clash-royale` | 289 | 72 | 61.6% / 75.8% | 87.1% | 78.1% | 59.8% / 70.9% / 36.3% / **92.8%** | 0% |
| `boxhead` | 361 | 83 | 58.7% / 74.8% | 79.2% | 71.1% | 73.9% / 74.2% / 48.7% / **94.7%** | 0% |
| `sheep-sheep` | 148 | 38 | 65.5% / 87.2% | 78.4% | 66.7% | 56.5% / 74.0% / 45.0% / **95.4%** | 0% |
| `brick-breaker` | 311 | 71 | 62.4% / 77.2% | 79.9% | 75.4% | 40.6% / 80.1% / 35.9% / **92.0%** | 8.7% |

口径对账说明（消除简报与复算数字的表面差异）：简报「Top20 覆盖 75–87%、79–87% 是叶子、92–95% 字段分化」的精确来源是上表——Top20 覆盖精确区间 **74.8%–87.2%**（四舍五入 75–87%）；「79–87% 叶子」对应 **Top10** 内叶子骨架节点占比 **78.4%–87.1%**（Top20 内叶子占比为 **66.7%–78.1%**，叶子高占比集中在排名最前的 `span()/b()/div()` 骨架）；「92–95% 字段分化」精确区间为 **92.0%–95.4%**。`tag(子tag)` 无法区分结构，给骨架加上**节点自身前 3 个 class**（`sig + '.' + classes.slice(0,3).join('.')`）后，Top10 覆盖立即跌到：

| 游戏 | `tag(子tag)` Top10 种数 / Top10 覆盖 | `tag(子tag)+前3类` 签名种数 | `tagSeq+前3类` Top10 / Top20 覆盖 |
|---|---|---:|---|
| `clash-royale` | 72 种 / 61.6% | 148 | **37.7%** / 50.9% |
| `boxhead` | 83 种 / 58.7% | 164 | **40.2%** / 50.4% |
| `sheep-sheep` | 38 种 / 65.5% | 65 | **45.9%** / 67.6% |
| `brick-breaker` | 71 种 / 62.4% | 108 | **50.2%** / 65.0% |

【代码实证】运行时扁平快照代理（`.team/work/patrol/20261224-4e6b026/evidence/{d1280,m390}/<game>/<scene>/dom-pair.json` 的 `visOrig`）同样否决 tag 骨架，但本身存在口径缺陷：采集脚本 `.team/work/patrol/20261224-4e6b026/scripts/lib4.mjs:236-264` 跳过 `script/style`、SVG 内部标签（`lib4.mjs:241-242`）、不可见节点与视口外矩形（`:243-251`），`cls` 只保留前 3 个 class（`:258`），`ownText`/`allText` 分别截断到 40/60 字（`:257,264`）。因此第 4/5 个状态类会被截掉（如手牌的 `is-disabled`/`is-selected` 后加类）；暂停页快照与底层页高度重叠（皇战 `pause` 与 `battle` 的 `visOrig` 键重合 85/85）。在可用数据上：`tag+前3类` 跨屏池化 Top10 仅 **48.8%–55.8%**、Top20 **62.2%–71.6%**（如 `d1280` 池化：皇战 Top10 48.9%、Boxhead 48.8%、羊 55.1%；四款池化 Top20 区间 62.2%–71.6%），多实例组内「纯平移（宽高、字号、直接文本全同）」仅 **7.1%–33.3%**（`d1280` 实测 7.1%–33.3%，见各场景 `visOrig` 复算）。结论：**组件 IR 复用的是样式/绘制参数模板与固定槽位结构，而不是直接复用实例像素段或几何坐标。**

### 1.2 主键定义与变体分层规范

【代码实证】9 款游戏构建以 `createElement` 工厂/循环 + `innerHTML` 模板字面量混用为主，纯 `innerHTML` 或纯 `createElement` 单一口径都会漏组件（例：皇战 `cardElement` 用 `document.createElement('button')` 建壳再写 `btn.innerHTML` 填子，`games/clash-royale/src/main.ts:428-449`）。因此主键定义为：

- **`templateSourceId`（源码模板主键，离线字符串）**：格式 `<relFile>:<line>:<col>`，相对游戏仓库根，`<line>:<col>` 取模板来源起点（与 M15 扫描器一致）：
  - **A 类：HTML 模板字面量**。取反引号起始位置 `line:col`（含 `innerHTML = ...` 直接字面量、赋给中间变量再拼接的片段，以及循环/map 子模板 `childTemplate`）。循环体内的列表项模板单独分配子 `templateSourceId`，在父模板的 `FragmentSlot` 中记录 `childTemplateId` 引用与循环上下界来源，避免「一张收藏卡」与「整个卡组列表」混为一个模板。
  - **B 类：创建函数 / 调用点模板**。对 `cardElement`（`games/clash-royale/src/main.ts:428`）、`BH.el` 工厂调用点、`h()` 工厂（`random-dice` `src/ui/dom.ts`）等 `createElement` 组件，主键取**创建函数声明起点或函数内固定 `createElement`/`innerHTML` 构建点**的 `line:col`（函数体内有多个互斥分支时，主键 = 函数构建点 ID，分支形态由下面的 `variantKey` 显式区分；若不同分支拓扑差异过大则拆为子模板 `templateSourceId` + `variantOf` 指针）。离线分析器用 AST/词法作用域解析 `createElement` 与 `innerHTML` 归属函数，运行期 M0b 探针用调用栈帧/插桩函数 ID 回验该 ID 在真实执行中确为来源（进度注记：M0a 静态估算已出；M0b 原版 Chrome 采样已给出 innerHTML 模板**形态归因**实测，逐 `templateSourceId` 的运行时 Top-50 来源栈占比表与 IR 运行期实测覆盖仍待补齐，见 §1.4 与 §9.3）。
- **`variantKey`（模板内显式子形态键，非哈希串）**：由构建函数的显式离散选项决定（如 `cardElement` 的 `opts.hand`、`opts.slot`）。**`variantKey` 只表达拓扑分支**（哪些可选子节点/片段存在），不表达文本、URL 或颜色值。例：`cardElement` 的 `hand` 布尔决定 `.rarity` 与 `.key` 两个 `FragmentSlot` 二选一存在；`slot`/`inDeck`/`is-selected`/`rarity-*` 属于 class 状态或 CSS 显隐，归入 `statePatch` 与 `StateSlot`，不另开拓扑变体。
- **运行时整数 ID**：所有 `templateSourceId` 与 `variantKey` 在 IR 二进制编译期 intern 进 `SEC_STRINGS` 字符串池，运行时模板表只存 `u32` 池索引（`templateId`/`variantId`）。运行期实例化与 reconcile 用整数相等比较，**禁止**每帧拼接模板字符串或整段 HTML 做哈希键。
- **叶子骨架不进组件库**：`span()`、`b()`、`i()`、`kbd()` 等无子元素叶子直接走「共享样式 ID + 通用矢量/纹理/字形实例池」，不占组件模板目录项；只有具备独立样式闭包/状态机或重复实例语义的容器组件进入 `SEC_TEMPLATES`。
- **DOM 身份与 reconcile 约束**：模板实例化的是逻辑槽位数据与绘制实例；需要 UINode 外壳时按同模板 keyed reconcile 复用旧节点（保留闭包监听与 `handCardEls` 等外部引用），同帧对同一容器多次 `innerHTML` 写入合并到帧末一次提交，但遇到几何同步读取（`offsetWidth`/`getBoundingClientRect`）必须先 flush 脏样式与布局、清合并批次（防吞掉皇战 `void flashEl.offsetWidth` 重启动画 `games/clash-royale/src/main.ts:714` 与 Boxhead `games/boxhead/ui/hud.js:49` 的语义）。外壳与拦截细节见 [05-DOM-BRIDGE-AND-FALLBACK](05-DOM-BRIDGE-AND-FALLBACK.md)。

### 1.3 两个决定主键形态的游戏实证反例【代码实证】

**反例 1：皇战 `cardElement` 的「同 5 个 `span`、不同子 class 序列」**

读 `games/clash-royale/src/main.ts:441-448` 的模板字面量：

| 调用形态 | 实际生成的直接子元素（DOM 中 5 个 `span`） | 子 class 序列 | 缺失 / CSS 隐藏机制 |
|---|---|---|---|
| 手牌 `cardElement(card, { hand: true, index })`（`main.ts:432,514`） | `cost` + `art` + `lvl` + `name` + `key` | `cost, art, lvl, name, key` | 模板条件 `${opts.hand ? '' : ...}`（`main.ts:443`）**不生成** `.rarity`；`.key` 由 `:447` 生成 |
| 非手牌 `cardElement(card, { slot: true })` / `{ inDeck }` / `{}`（`main.ts:255,280,529`） | `cost` + `rarity` + `art` + `lvl` + `name` | `cost, rarity, art, lvl, name` | 模板条件 `${opts.hand ? ... : ''}`（`main.ts:447`）**不生成** `.key` |

两者 `tag(子tag)` 骨架完全相同，都是 `button(span,span,span,span,span)`，但第 2 个与第 5 个子 `span` 的 class、绘制内容与位置完全不同。更进一步，`slot-card` 在 DOM 里其实有 `.rarity` 子节点，只是被 `.card.slot-card .rarity { display: none }`（`games/clash-royale/ui/game.css:543`）隐藏；而 `.card.hand-card .lvl { display: none }`（`game.css:1202`）隐藏的是 `.lvl`。所以：

- 用「子 tag 序列」会把 hand 与非 hand 错并成同一内部结构；
- 用「静态 class 全展开」又会漏掉 `.card.slot-card .rarity{display:none}` 这类**祖先/上下文类控制的子槽显隐**（模板内子节点 class 本身没变，显隐却变了）。
- 规范结论：主键 = `cardElement` 创建函数构建点 `templateSourceId`；`opts.hand` 进拓扑 `variantKey`（决定第 5 个 span 是 `.rarity` 槽还是 `.key` 槽）；`slot-card`/`in-deck`/`is-selected`/`is-disabled`/`rarity-*` 进 `StateSlot` 与外部上下文闭包（`game.css:543` 的祖先/自身组合选择器匹配结果离线编译成对应子槽的 `VisibilitySlot`/`statePatch` 字段，不在运行期重跑全选择器）。

**反例 2：皇战 `cardDetailMarkup` 的变长属性列表**

【代码实证】`cardDetailMarkup(card)`（`games/clash-royale/src/main.ts:343-376`）按卡字段条件 push 属性项（法术 `:346-351` 基础 push 4 项「范围/法术伤害/落地延迟/塔伤害」再加可选「眩晕」；非法术 `:353-361` 最多 push 9 项），最后 `${stats.map(...).join('')}` 注入 `.detail-stats`（`:374`）。对 `games/clash-royale/src/core/cards.ts:64` 导出的 22 张 `CARDS` 按上述条件逐行精确求值（纯 Node `esbuild.transformSync` 解析 TS 数据文件，未启浏览器）：

| `.detail-stats` 子项数（每个 `.detail-stat` 含 `span`+`b` 共 3 个元素） | 卡数 | 具体卡牌 | 占比 |
|---:|---:|---|---:|
| **4** | 2 | `fireball`、`arrows`（法术无 stun） | 9.1% |
| **5** | 1 | `zap`（法术有 stun） | 4.5% |
| **7** | 13 | 多数 troop / `cannon` | 59.1% |
| **8** | 6 | 其余多属性 troop | 27.3% |

勘误注记：任务书与前序报告写「`cardDetailMarkup` 5/6/7/8 四种长度骨架」，经逐行核对源码条件（法术基础 4 条而非 5 条）复算，精确分布为 **4/5/7/8 四种长度**（4 种骨架种类的结论完全成立；前序脚本把法术基数 4 误写为 5，使 5/6 各偏移 +1）。

由此得到两条硬规则：

1. **变长子片段必须单独建模为列表槽（`ListSlot`/`FragmentSlot`），不能塞进固定拓扑骨架硬凑**。`.detail-stats` 的内部行模板 `<div class="detail-stat"><span>${label}</span><b>${value}</b></div>`（`main.ts:374`）有自己的子 `templateSourceId`；详情卡组件主键对应外层固定部分（`.detail-hero` 等固定 11 个顶层外框结构 + `.detail-stats` 容器槽），属性行作为该 `ListSlot` 的可变长实例序列，行数 ∈ `{4,5,7,8}` 只改该列表槽的实例数与 `order` 区间（`GEOM` 脏，且外层尺寸若固定高度/固定槽位则不外溢父布局），而不是让整张详情卡换 4 个组件主键。若外层 `.detail-stats` 高度随条数变化且父布局 auto 高度依赖它，则升 L2 局部布局（见 `ProgressSlot`/`VisibilitySlot` 布局外溢规则）。
2. **hover 就换详情的成本可被列表池吸收**。皇战每次 `mouseenter`/`focus` 调 `renderCardDetail` → `cardDetail.innerHTML = cardDetailMarkup(...)`（`games/clash-royale/src/main.ts:258-265,283-290,379-381`），固定外层槽复用 + 最多 8 个预分配 `detail-stat` 行槽按激活数裁剪绘制（`display:none` 超出槽或 order 表跳过未激活槽），可把 hover 换详情从 L3 整段 DOM 重建降为槽位绑定。节点身份被外部缓存的边界（如详情内按钮监听）由 05 的 keyed reconcile 保证。

【估算/推断】**重建放大实证**：皇战 `openDeck()`（`main.ts:242-245`）先调一次 `renderDeck()`，随后 `showScreen('deck')` 内又调一次 `renderDeck()`（`:243` 与 `:230`）。单次 `renderDeck` 在满 8 槽、filter=all、22 张收藏卡、详情 8 项时静态推算创建 `8×7(56，槽卡) + 22×7(154，收藏卡) + 5×3(15，预设) + 8×3(24，隐藏标题预览) + (11+3×8)(35，详情) = 284` 个元素，`openDeck` 一次点击静态推算构建 **568** 个元素；单次 `openDeck` 内 568 为静态结构推算而非浏览器插桩计数，列【估算/推断】。`d1280` 快照中 deck 屏 `visOrig` 可见元素 211 个，其中 `.card` 根 20 个（8 槽卡 + 12 张视口内收藏卡），说明大量离屏收藏卡在可见屏外也被重建（`main.ts:250-290,196-214`）。IR 列表池 + 同帧写合并的目标是先消除第二次 `renderDeck` 重建与视口外绘制实例化，而非追求 HTML 解析微秒。

### 1.4 M0a / M0b 模板 ID 覆盖门与回退路线

【统一硬门 + 2026-12-24 实测进度注记】统一 M0a/M0b 门口径如下（所有文档同口径）。**当前进度**：M0a 静态扫描已落盘（`tools/m0/analyze.mjs` → `reports/m0a/`）：4 款共 47 个 `innerHTML` 赋值点（21 空串 + 25 静态还原 + 1 非字面量）、45 个源码模板片段（14 个循环子模板，`templateSourceId` 组数 clash 11 / boxhead 24 / brick 8 / sheep 2），合并池最保守循环下界=1 权重 Top-10/Top-20/Top-50 为 **58.82% / 76.47% / 100%**【估算】，最保守 Top-50 ≥60% 机械判定 4 款均 `continue-component-ir`（静态支持继续组件 IR；注意组数 ≤50 饱和效应）。M0b 原版 Chrome DOM 功能采样（`reports/m0b/`，非计时窗）已落盘：clash 18/18 步骤 PASS、boxhead 15/15 步骤 PASS；运行时 innerHTML **形态归因**【实测】：clash 全部捕获写入 364 次（其中可解析 329 次、不可解析空串清空 35 次占 9.62%；可解析节点权重 1901）中 `componentMatched` 327 次（占总捕获写入 **89.84%**、占可解析写入 **99.39%**）/ 1877 节点（占可解析节点权重 **98.74%**），`unmatched=0`（`anyTemplateMatched` 329/364 = 90.38%）；boxhead 全部捕获写入 134 次中可解析写入 `componentMatched` 54/54（100% 可解析写入与节点权重，另 80 次空串/纯文本不可解析占 59.70%）。注意 M0b 已落盘报告给出的是**模板形态匹配归因与 L1/L2/L3【估算】分类**，不是逐 `templateSourceId` 的运行时 Top-50 占比表；完整计时基线重测 M34 已执行两次但均 `windowValid=false`（正式 `windowValid=true` 基线仍未产出，见 `11` §9），真实 IR 运行期覆盖待 M1/M2 闭环。

| 门 | 范围与口径 | 判定与路线 |
|---|---|---|
| M0a 静态源码门 | 扫描 4 款游戏 `clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`；靶子页 **Top-50 源码模板 ID**（`templateSourceId`，非 tag 骨架）对**动态构建节点**的覆盖估算（工具 `tools/m0/analyze.mjs`，产物 `audit/reports/m0a/`） | 最保守权重口径 **≥60%**：判「静态支持继续组件 IR（待 M0b 运行时验证）」；**<50%**：收缩为「innerHTML reconcile 池化 + 通用实例合批 + 属性脏收敛」轻量路线；**50–60% 灰区**：出权衡报告由 Chief/用户裁决 |
| M0b 运行时复核 | 干净浏览器轨迹中插桩 `innerHTML`/`createElement` 构建点来源栈 + MutationObserver（注意现行 typora shim 未实现 W3C `MutationObserver`，探针须跑在**原版 Chrome 原生 DOM** 或引擎注入探针层，见 `05`）统计动态构建节点 Top-50 `templateSourceId` 占比 | M0b 运行时口径低于静态门预期时以实测为准裁决路线；同时量测同模板 reconcile 消除率与 L3 回退频率 |

- **验收指标**：① `SEC_TEMPLATES` 中每个组件 `templateSourceId` 唯一且能映射回源码 `file:line:col`（构建期自检 100%）；② 同一 `templateSourceId` 不同插值文本/URL 只产生槽位值差异、拓扑哈希（非键、仅校验用）一致率 100%；③ 列表槽 `ListSlot` 在 `{4,5,7,8}` 详情长度切换时实例池槽号复用率 100%、无整组件重新分配；④ M1 冷挂载峰值 `frameMs ≤20ms`（统一 M1 门）。
- **像素等价风险点**：① 把 `opts.hand` 拓扑差异误并入同一变体，导致手牌把 `.rarity` 画出来或收藏卡多出 `.key`；② 上下文隐藏（`.slot-card .rarity{display:none}`）未纳入闭包，导致槽卡多画稀有度标签；③ 变长 `.detail-stats` 超出预分配容量（如未来新卡出现 9 项）被静默截断——必须预分配容量上限 + 超限触发 L2/L3 回退，严禁静默丢行；④ 同帧多次 `innerHTML` 合并跨过 `offsetWidth` 读取或事件监听闭包重绑，改变点击/拖拽行为。
- **M1 最小验证实验**（显式 `mountIR` API，不接游戏 `innerHTML`）：用离线工具导出 `cardElement` 的 hand/slot/collection 三个 `variantKey` 与 `cardDetailMarkup` 的 4 种长度实例描述，在 390×844 与 1280×800 两个视口、`DPR=1` 与 `DPR=2` 下挂载：a) 对 Chrome 原版同源码 DOM 截图比对盒（≤0.5px）与 paint/inkMass/blob 判据（`inkMassMax=0.15` 不放宽，AA 差异如实记录）；b) 与 typora 旧管线同引擎两臂停稳对拍 `delta>4=0`、`maxDelta≤2`；c) 计数校验冷挂载峰值 `frameMs ≤20ms`，并跑一个动态超长（9 项）未预见属性行用例确认正确触发 L2/L3 回退而非截断。像素对拍门细则统一见 `06`。

## 2. 外部依赖闭包（Context Closure）

### 2.1 为什么模板不能假设「子树样式自包含」【代码实证】

- 【代码实证】现行级联 `resolveComputedStyle` 从 `INITIAL_STYLE` 出发，先从父 `_computed` 拷贝全部 `INHERITED_PROPS`（`compat/src/ui/tree.js:3604-3612`；`INHERITED_PROPS` 共 **25 个键**，含 `color`/`font*`/`lineHeight`/`letterSpacing`/`textAlign`/`visibility`/`textShadow` 等，`tree.js:653-659`），再按候选规则（含 `rule.media` 过滤，`tree.js:3615-3617`）、UA、`baseStyle`、内联样式、`!important` 与 `var()`/`currentColor` 展开，最后把非枚举 `important`/`_inheritsColor`/`_currentColorRaw`/`_vars` 挂到结果上并写入 `node._computed`（`tree.js:3761-3788`）。入口不读已有 `_computed`，每次重算并覆写（`tree.js:3783`）。
- 【代码实证】祖先文字颜色动画会使 `layoutStyleOf` 返回新展开对象（`tree.js:2840` `inheritedAnimatedColorOf`、`:2935`），`collect` 内 `!style.color` 时也会 `{...style, color: inheritedColor}` 复制样式对象（`src/page/scene.js:844`），按对象引用建立的缓存随之失效。IR 不能靠「样式对象引用不变」证明子树样式不变，必须用**值与依赖闭包**证明。
- 【代码实证】CSS 变量必须运行时求值：`compileCSS` 把所有样式表声明过的自定义属性与源码出现的 `var(--name)`（含样式表未声明、由 JS `setProperty('--p', ...)` 注入的名字）都放进 `dynamic` 集合（`compat/src/css/compile.js:394-405`）；含 `var(` 的声明值保留字符串原样，延迟到运行时按元素变量替换（`compile.js:478-483,524-528`）；`:root` 规则被剥离并汇成 `variables` 与 `dynamicVariables` 默认表（`compile.js:626-640`）。只读 `compiled.json` 实测 `dynamicVariables` 键数：皇战 **34**、Boxhead **22**、羊 **10**、砖 **19**（crossy 19、flippy 11、fruit 17、metro 15、random 28）。
- 【代码实证】统计口径说明：下文 CSS 计数均针对 9 款游戏**生产 CSS 文件**（排除 `node_modules`/`site`/`dist`/`build`/`out`/`demo` 目录与调音页 `crossy-road/sound-test.css`）静态剥离注释后统计。若误把 `sound-test.css` 计入，`@media` 会多 3 个变 43、`@keyframes` 多 1 个变 66、`var()` 多 40 处变 1294——三组差值恰好验证 `sound-test.css` 是唯一差源。选择器列表按括号/引号感知拆分（与 `compile.js` 的 `splitTopLevel` 语义一致）。

### 2.2 外部依赖闭包五维规范表

【代码实证】闭包字段由离线编译器对模板的 `componentShapeKey` 骨架做保守静态匹配（M15 `tools/m0/css-deps.mjs` 同源规则）+ 选择器分解生成，运行期只消费整数/位掩码参数。凡某维离线无法证明封闭，就把对应子树标记 `closureIncomplete=true` 并回退局部级联，不做乐观跳过。

| 闭包维度 | 实测规模与代码/游戏例证【代码实证】 | IR 闭包编码（进二进制） | 运行时触发与精确扇出 | 不满足即回退条件 |
|---|---|---|---|---|
| **继承属性**（25 键子集） | `INHERITED_PROPS` 25 键（`tree.js:653-659`）；`color`/`fontSize`/`fontFamily`/`textAlign`/`visibility` 等被子节点继承（`tree.js:3608-3611`） | 模板级 `inheritKeyMask`（25 位位掩码）+ 共享不可变 `_computed`/样式字典的 `inheritSlotIds[]`；只收本模板选择器与文本度量实际读取的键（如仅文本节点读 `fontSize`/`lineHeight`） | 祖先相关继承键值变（且非模板内部覆写）→ 仅重算该继承键派生的槽位字段（如文本 `fontKeyId` 或 `color` RGBA）或走 L2 局部级联 | 祖先出现未编入闭包的 `animation` 继承色（`inheritedAnimatedColorOf` 场景）或动态 `currentColor` 链无法静态解析 → L2 |
| **继承/作用域 CSS 变量** | `variablesFor`（`tree.js:2260-2285`）合并 `ACTIVE_VAR_DEFAULTS`（`tree.js:2013`）、父 `_vars`、规则 `rule.vars`、内联 `--*`；`compile.js:394-405` 全保留 `var()` 运行时求值 | 每模板 `consumedVarIds[]`（消费 `var(--x)` 的变量名池索引列表）与 `definedVarIds[]`（模板内部规则定义的 `--x`，对外部同名变量构成遮蔽） | 外部变量写只扇出到「消费该变量且未被内部 `definedVarIds` 遮蔽」的实例槽位（详见 §6 反向索引） | 动态未预编译的 `--name` 写入且消费点含未展开复杂 `calc`/嵌套 `var` → L2 局部变量重算 |
| **祖先类 / 组合器上下文** | 后代规则覆盖极广：皇战实测可见 266 节点中 215 个（80.8%）命中后代/子代组合规则（`.team/work/probe/prefab-coverage-empirical.md:12`）；子代 `>` 选择器 36 个（选择器级）；例 `.card.slot-card .rarity`（`game.css:543`）、`#p2-row .char-card` 类上下文 | 祖先谓词表 `ancestorPredicates[]`（每项 `{tagId/classId/attrId, op, ancestorDistanceClass}` 编码成 u32 指令）+ `ancestorClassEpochDeps[]`（依赖的具体类名 ID 列表）。当前实例只缓存「已求值谓词向量」（定长位数组） | 只订阅模板祖先链相关类位：某祖先类 `c` 变化时，通过全局「类名 → 受影响模板 ID 列表」倒排表（离线生成）定位依赖 `c` 的实例，重估其祖先谓词；谓词向量不变则样式快照继续有效 | 谓词求值失败、跨 shadow/边界或动态新增未预编译选择器 → L2 |
| **`body.*`/`html.*` 根状态类** | **28 个选择器**（分布于 **22 条规则**，选择器级复算；规则级为 22）。例：`games/boxhead/ui/game.css:84` `html.in-game:not(.menu-open) #stage`、`:261` `html.in-game #menu`、`:407` `html.has-stage .fallback`、`:644`、`:909`、`:1010` `html.loading #loading`；`games/clash-royale/ui/game.css:80` `body.placing #stage`、`:1446-1447` `body.dragging-card ...`、crossy `body.state-menu .hud`（`games/crossy-road/styles.css:73-74`）。游戏在 `main.ts:222-223` 切 `body.in-battle`/`menu-open`、`:237` 移除 `body.placing` | 根状态类位图 `rootStateBits`（把全部 28 个选择器涉及的去重 `body/html` 类名 intern 成位索引，数量 <64 用 `BigInt` 或双 u32 位图，跨平台纯整数用 **两个 u32** 存 64 位掩码，避免 `BigInt` 兼容面）+ 模板相关位掩码 `rootStateMaskLo/Hi` | `body`/`html` class 变化先算出变化的根状态位 `changedBits`；仅当 `changedBits & template.rootStateMask != 0` 时重估该模板根状态谓词并应用对应 `statePatch`/局部级联。**禁止因 `body` 类变就整树 `_computed` 失效**（对照现行 `markDirtySource` 对 `html` 节点手动连带标脏 `body`：`tree.js:5182-5185`） | 根选择器含 `:not()` 内复杂组合或新加未 intern 根类 → 只对该根规则标「动态根规则」走 L2 |
| **`:nth-child` 与结构/交互伪类** | `:nth-child` **15 个选择器（15 条规则）**（其中 12 条进 `compiled.rules`、3 条 `.score-list li:nth-child(1..3)::before` 进 `pseudoRules`，合计 15）；`:first-child` 6、`:last-child` 5、`:not()` 5、`:disabled` 13、`:hover` 73、`:active` 15（均为选择器级复算）。例：`game.css:262-266` `.menu-btn:nth-child(1..5)` 动画延迟；`game.css:1429-1432` `.hand .card:nth-child(1..4)` 四档 `rotate/translateY`；`games/crossy-road/styles.css:709-711` 前三名 `::before` 配色、`games/crossy-road/styles.css:783`、`games/metro-dash/styles.css:381-382` | `childOrderDep` 位标志（bit0 `nth-child`、bit1 `first/last/only-child`、bit2 `:empty`/结构、bit3 `hover/active/focus` 伪状态）+ 受影响的 `An+B` 参数表或固定序号集合（如手牌 `{1,2,3,4}`）+ 伪状态位映射（`:hover`→伪状态 bit、`:active`→伪状态 bit，独立映射到编译期 `.hover`/`.pressed` 规则 ID） | 列表结构变：只对序号落入 `An+B` 差集区间的兄弟实例重估相关规则字段（如手牌序号未变则 0 重算；交换位置只重算变化序位的 `transform` 槽）。交互态：hover/active 状态位翻转直接查预编译伪状态变体字段表（对应 `compile.js:542-547` 改写后的 `.hover`/`.pressed` 规则），不改作者 class | 出现未预编译 `An+B` 动态序列化或 `:focus-within` 跨子树焦点联动（`tree.js:1483-1484`）→ L2 |
| **媒体查询与断点变体表** | **40 个 `@media` 块**：24 个纯 `max-width`、5 个纯 `max-height`、6 个 `prefers-reduced-motion: reduce`、2 个 `pointer: coarse, (hover: none)`、2 个复合 `(max-height: 720px) and (min-width: 981px)`、1 个 `max-aspect-ratio: 4 / 3`（24+5+6+2+2+1=40）。去重后 **18 个唯一媒体查询条件串**（9 个纯 `max-width` 断点值：480/520/640/700/720/760/900/980/1100；5 个纯 `max-height`：520/560/620/680/720；1 个复合 `max-height+min-width`；1 reduced-motion；1 pointer/hover；1 aspect-ratio）。`compile.js:419-445` 保留 `media` 条件栈元数据，运行期 `ruleMediaMatches` 实时求值并走 `MEDIA_QUERY_CACHE`（`tree.js:1666-1699,1847-1866`） | ① 全局 `mediaCond` 表（18 项条件串/预编译媒体 AST ID）→ 运行时打包成一个 **`u32 mediaMask` 位掩码**（18 位，2 个保留位以后扩展）；② 每模板 `componentMediaMask`（只含该模板命中的媒体条件位）+ **断点变体表 `SEC_MEDIA_VARIANTS`**：`variantRow`（有效变体记录偏移）与条件组合索引。对模板相关条件位数 `k ≤ 8` 的变体生成 `2^k` 项 `Uint16Array` 直接索引表，表内存的是去重后的 `styleVariantId`（相同计算样式合并，大量组合共享同一变体） | 视口 resize、`setViewport` 或 `prefers-reduced-motion`/指针媒体环境变化使 `mediaEpoch` 递增时，每帧最多重算一次全局 `mediaMask`（18 次纯数值比较，O(18)）；每个 IR 模板仅做 `localMask = mediaMask & componentMediaMask` 后查 `variantIndexTable[localMask]`：结果 `styleVariantId` 与当前实例相同则 0 写入，不同则对该组件执行预编译 `variantPatch`（本质是一组 `statePatch` 字段写，或局部重算未预烘的个别长度 px 值）。绝不在 resize 时无差别全树 `_computed` 清空 | 模板内媒体条件含运行时不可枚举的复杂 `calc`/未支持 MQL，或 `k > 12` 导致直接索引表超预算（表项 >4096）→ 退为按 `mediaCond` 有序规则列表局部匹配（O(该模板媒体规则数)）或 L2 |
| **`+` / `~` / `:has()`** | **实测全为 0**：兄弟 `+` 选择器 0、`~` 选择器 0、`:has(` 选择器 0（源码与 `compileCSS` 规则双重核对）；`:has()` 在 shim 引擎虽有实现（`tree.js:1502` `matchHas`）但游戏不使用 | IR 免级联域**不生成任何**兄弟/相对选择器增量状态机，只存模板头 1 个只读布尔标志 `hasUnsupportedRelationalRule`（正常编译产物恒 0） | **声明出现即回退**（硬红线）：离线编译器扫到目标组件作用域内 CSS 声明含 `+`/`~` 组合器或 `:has()` → 该组件标记 `L3_ONLY`（或受限 L2 完整局部级联）不进免级联 IR；运行期若通过动态规则接口向作用域注入含 `+`/`~`/`:has()` 的规则，立即撤销该作用域 IR 免级联资格并触发局部回退。对照现行通用正则 `BROAD_STRUCTURAL_SELECTOR_RE`（`tree.js:2326`）与 `STYLE_CHANGE_ANCESTOR_SELECTOR_RE`（`:2331`）把整棵树的 `appendChild` 都拖进全子树 `_computed` 失效（`:4541-4544`）的代价 | 任何 `+`/`~`/`:has()` 命中或注入即回退，无例外白名单 |

补充结构失效实证（解释为什么 IR 必须绕开默认 `appendChild`/`setAttribute`）：由于上述 15 个 `:nth-child` 选择器命中 `BROAD_STRUCTURAL_SELECTOR_RE`，`APPEND_INVALIDATES_COMPUTED` 在 9 款游戏均为 **true**（`tree.js:2326,2340-2344`），所以现行每次 `appendChild` 都会执行 `this.invalidateComputed()`（递归把该容器**全部现有子树**的 `_computed` 置 null）和 `invalidateAncestorComputed()`（`tree.js:4541-4544,5073-5079`）。相反，`:empty`/`:has()`/`::first-letter`/`::first-line` 在 9 款编译规则中合计 **0** 条，故 `TEXT_CONTENT_INVALIDATES_COMPUTED` 为 `false`（`tree.js:2338,2353`），现行同宽 `textContent` 快路径才不 `invalidateComputed`（`:4385-4388`）——但同宽快路径仍要调 1–2 次 `textWidthHook`（见 §3.1）。IR 闭包因此把结构失效粒度从「全树布尔开关」收敛到「模板级具体依赖键」。

### 2.3 外部依赖闭包的验收、风险与 M1 最小实验

- **验收指标**：① 离线闭包扰动自检：对每个模板在 Editor 离线阶段自动扰动「闭包外祖先类/根类/非消费继承变量/无关兄弟序位」，闭包预测「0 受影响槽位」的样本与全量 `resolveComputedStyle` 结果 deepStrictEqual（构建期 fuzz，目标失配 = 0）；② 闭包内依赖变化时只重算受影响属性集合，`getComputedStyle` 干净节点读取命中率 100%（钩子要求见 `05`）；③ resize 跨断点（如宽 480→520→760px）切换时仅执行对应 `variantPatch`，未变组件槽位字段写入次数 = 0；④ 任一 `+`/`~`/`:has()` 注入用例 100% 触发回退标志。
- **像素等价风险点**：① 继承闭包漏掉某个 `var(--x)` 间接依赖（变量里再套 `var(--y)`，`compile.js:247` `resolveVars` 链式解析）——闭包必须把 `consumedVarIds` 做**传递闭包**（沿变量定义值里的 `var()` 递归展开到根依赖名），不能只收第一层；② 祖先谓词只记 class 漏掉 `[data-*]`/`[disabled]`/`type` 属性选择器——属性谓词也进 `ancestorPredicates`；③ `mediaMask` 位分配随规则增删改变而离线表与运行时表不一致——`mediaCond` 顺序必须作为常量表写进 `SEC_MEDIA_VARIANTS` 并受 `schemaHash` 保护；④ 断点切换时 `transition`/`animation` 过渡状态未按 Chrome 处理（变体 patch 改 `opacity`/`transform` 若走 `statePatch` 直写会跳过 CSS transition）——凡目标变体涉及 `TRANSITION_ANIMATABLE`（`tree.js:934-939`：`opacity`/`transform`/`color`/`backgroundColor`/`border*Color`/`boxShadow`）的属性，须由槽位过渡状态机插值或走 L2，不得瞬时跳变冒称等价。
- **M1 最小验证实验**：构造一个含 5 类外部依赖的最小复合组件（继承 `color`/`fontSize`、父级 `--accent`、祖先是 `.panel.is-open` 与 `body.menu-open`、子槽 `:nth-child(2)`、两个宽度断点 `@media (max-width:480px)` 与 `(max-width:760px)`）：在 `DPR=1/2` 下分别做 a) 正交扰动矩阵（改闭包外祖先类/无关 `:nth-child` 兄弟位置/非消费变量 → 实例字段写入字节数与受影响槽位数必须为 **0**，IR 与旧管线停稳 `delta>4=0/maxDelta≤2`）；b) 闭包内单因子扰动（逐一切换上述每个依赖源，对 Chrome 原版 computed 值与 golden 像素按 paint/inkMass/blob 判据验收、盒差 ≤0.5px）；c) 运行时动态注入一条 `.a + .b` 与一条 `:has(.c)` 规则，验证 100% 触发作用域回退且页面无 `pageerror`。

## 3. 槽位类型规范（Slot Types）

### 3.1 槽位通用约定与实例池映射【代码实证】

- 槽位是模板内固定 `slotIndex`（u16）的逻辑数据槽，描述一组实例字段（位于实例池 `Float32Array`/`Uint32Array`/`Uint16Array` 视图）与脏级规则；实例化时用 `cloneInstanceBlock` 语义把模板默认字段块拷入实例固定槽（`slots.mjs` 的 `cloneInstanceBlock(srcF32, srcU32)` 返回 `{f32, u32}` 纯拷贝），后续所有写入经 `applySlotOps(target, ops, dirtyRanges)`（`slots.mjs`）写目标 TypedArray 视图并累积脏字节区间，flush 时先 `mergeDirtyRanges` 合并再上传 GPU（渲染侧合并细节见 `03`）。
- **槽位索引 ≠ DOM 索引**：槽位下标按模板编译期拓扑固定分配，伪元素子槽、未激活的 `FragmentSlot` 分支都占**固定槽位**，只有「是否激活/进入绘制流」随状态变化；只有 `ListSlot` 允许实例化 `0..capacity` 个子项槽区间，超容量走 L2/L3。
- **脏级三档（贯穿本节与 §5、03 文档）**：
  - `LAYOUT`：需要重算布局盒几何（位置、宽高、断行或兄弟流位置）的变更；进入局部布局（G0 相对盒或 L2 LK2，见 `04`），完成后回写受影响实例的 `V_RECT`/矩阵字段。
  - `GEOM`：改变绘制实例条数、子实例拓扑或 `order` 顺序区间（glyph quad 数变、四边异色子实例数变、`display` 改变绘制参与集、`zIndex` 改变局部 `order` 序列）的变更；重写本槽位拥有的固定实例区间或局部 `order` 索引区间，**不改无关实例参数槽**。
  - `FIELD`：只写固定实例槽内的标量/向量字段（颜色、alpha、矩阵分量、`scaleX`、UV、纹理句柄 ID、`paramRow`、`visibleFlag`）；**不进布局、不重建实例条数、不重跑选择器级联**。`applySlotOps` 的 opcode `SET_F32=1`、`SET_U32=2`、`SET_I32=3`、`SET_VISIBLE=5` 均对应 `FIELD` 写（`slots.mjs:1-13,179-227`）。
  - 同一事件可组合脏位（如 `display:none` 同时影响兄弟布局与绘制参与，标 `LAYOUT|GEOM`），帧末统一按 `LAYOUT → GEOM → FIELD` 顺序 flush；flush 期间禁止再注册同轮任务（UGUI 队列纪律，见 [01-ARCHITECTURE-OVERVIEW](01-ARCHITECTURE-OVERVIEW.md)）。

### 3.2 `TextSlot`（文本槽，含 `intrinsicWidthIsolation` 定宽封闭标志）

**【代码实证】现状成本与陷阱（为什么不能沿用现行文本刷新当 L1）**

1. 现行 `textContent` 同值跳过在 `tree.js:4344-4348`；同宽快路径要求单行、非 `pre`、有 `textWidthHook` 且新旧宽差 `<0.01` 且自然行高差 `<0.01`（`tree.js:4352-4376`），满足时只改文本与 `lines`、标 `paint` 并保留 `_computed`（`:4381-4392`）。但每次更新仍同步调 `textWidthHook` 两次（`:4368,4371`），而 `boot` 注入的 hook 每次执行 `styleOfNode` + `{...source}` + `resolveViewportUnits` + `cssStyleOf` + `measure.measure`（`src/page/boot.js:1516-1521`）。
2. 一旦宽度变化超过 0.01px、多行或 `whiteSpace: pre`，走 `:4407-4431` 重建新 `#text` UINode、`markDirtyAggregate('layout')`、`markDirtySource('layout')`，进入 textBatch/delta 布局 `kernel_step` 与增量 collect。
3. 字体度量本身用 canvas `measureText` **逐前缀差分**求逐字 advance（`src/text/measure.js:652-670`，`:664` `ctx.measureText(prefix).width`），wx 上 `domProbes` 被强制关闭（`src/page/boot.js:1438` `domProbes: platform.name !== 'wx'`）使 `line-height:normal` 等行盒口径与浏览器探针不同。字体晚到 `loadingdone` 触发 `invalidateFonts`（`src/page/boot.js:1483-1492`），而字形层 `widthCache`（`src/text/glyphs.js:450,507-514`）、`metricCache`（`:448,486-499`）、`domAdvanceCache`（`:139`）在 `atlas.reset()`（`src/text/glyphs.js:814-835`）中均**不被清理**，存在「新字体配旧宽度」风险。
4. 渲染侧 `lineQuads`（`src/text/glyphs.js:645`）不直接沿用布局逐字 advance，而用 `cumulative` 再取一套前缀宽（`:669`）并按 `scale = line.width / measured` 缩放笔位（`:671-673`），造成布局笔位与绘制笔位双源。

**`TextSlot` 字段与布局（写进矢量/字形实例及槽位元数据）**

| 字段 | 存储位置/类型 | 说明 |
|---|---|---|
| `fontKeyId` / `layoutFontStyleId` | u32 | 预注册稳定字体签名 ID（启动按固定字典顺序 intern，保证跨会话稳定）与布局字体样式 ID；绕过 `fontSignatureOf` 运行时拼键与 `metaOf` |
| `textStrIdx` / `overrideStrIdx` | u32（实例槽字段） | 指向 IR 字符串池（UTF-16 码元池）或实例字符串覆盖表的索引；文本值本身不进样式键 |
| `colorRGBA` | 4×f32 | 字形/文本颜色槽（供绘制色字段或图集 cell 选择，染色像素策略见 `03`） |
| `availWidth` / `lineHeight` / `letterSpacing` / `textAlign` | 4×f32 | 编译期解析后的布局参数（逻辑 px，或绑定到断点变体表的变体字段） |
| `intrinsicWidthIsolation` | 1 个标志位（`modeFlags`/`slotFlags` u32 位） | **定宽封闭标志**，准入条件见下 |
| `fontMetricsRev` | u32 | 绑定的字体度量代次（对应 `metricsRev`/`fontGeneration`）；代次不符时拒绝使用预烘 advance 与已排 glyph 缓存 |
| `glyphSliceStart` / `glyphSliceCount` | 2×u32（或打包 1 个 u32 区间索引） | 该槽在字形批实例池中的专属固定容量子区间；glyph 数变只重写本区间（`GEOM`） |

**`intrinsicWidthIsolation = true` 的严格准入条件（全部满足才允许编译期置位）**：

1. **宽度外溢封闭**：文本所在盒宽度由显式固定值确定（固定 `px` 宽或已在当前 `variantId` 下求值为固定 px 的封闭宽），**不**由该文本的 `min-content`/`max-content`/`fit-content` 参与决定；父 flex/grid 轨道不因该文本固有宽改变而伸缩（固定轨道宽或已证明 `minmax` 下限饱和）。
2. **高度/行数封闭**：槽位为固定行数（`lineCount` 固定，如 1 行且 `whiteSpace: nowrap`，或固定行高多行框内超行被裁剪/`line-clamp` 封闭），文本值变化不会增加占用行数（对数值槽如 `#timer`、`#elixir-count`、分数、弹药计数，字符集封闭在 `0-9:`、`/ ` 等有限字符集内）。
3. **字符宽表可信**：预烘 advance/kerning 表通过**字体指纹校验**（启动对十几条参考串做轻量 `measureText` 抽样比对，误差在预定义严格阈值内才启用离线表，详见 `04`）；未命中字宽表的生僻字符直接判本次更新不可走零度量 L1。
4. **继承与 `metricsRev` 未漂移**：`fontMetricsRev` 等于当前字体代次，字体相关样式变体（字号/字重/字距）未变。

满足 1–4 时，数值/定宽文本 L1 更新路径：同值比较早退 → 用预烘 `(char,fontKeyId)` advance 表算出总宽与逐字相对笔位（布局与绘制共用**同一份笔位**，消除 `glyphs.js:669-673` 二次测宽拉伸）→ `textAlign` 为 center/right 时只平移局部笔位 → 写 `textStrIdx` 与 glyph 实例字段（glyph 数不变纯 `FIELD`；数字位数如 `9→10` 变导致 glyph 数变则 `GEOM` 重写该槽预分配 glyph 区间，**仍 0 `kernel_step`、0 `canvas.measureText`、0 全树 `_computed` 失效**）。父盒因固定宽封闭，不排父布局。

任一条不满足（`intrinsicWidthIsolation=false`）则回退 L2：只对该文本槽局部度量与局部布局（先查字级 `(fontKeyId, codePoint)` advance 缓存，禁止逐前缀 `slice` + `measureText` 差分），布局结果回写槽位几何后更新 glyph 区间。字体代次 `metricsRev` 变或字体 `loadingdone` 到达时，模板级 `fontMetricsRev` 检查失败，整组字体 advance 缓存、glyph 笔位缓存与相关图集 cell 绑定代次失效重算——顺带修正现行 `atlas.reset()` 不清 `widthCache`/`metricCache` 的晚到字体混用问题（`04`/`07` 平台字体策略详述）。

### 3.3 `ImageSlot`（图片槽）

【代码实证】现行痛点：`img.src` setter 无同值短路，每次赋值都写 `attrs.src`、`markDirty('layout')` 并调 `startImgLoad`（`tree.js:4024-4032`），而 `startImgLoad` 默认参数 `force = true`（`tree.js:3873`）会重置加载状态重新走加载流程；Boxhead 每次刷新立绘异步重赋同 URL `src`（`games/boxhead/ui/menu.js:65`）即踩此路径。`setAttribute('src', ...)` 也无同值跳过并在末尾触发 `startImgLoad`（`tree.js:4746`）。图片纹理未就绪时 `bitmapForImage` 返回空，首帧可能把无图状态画进段缓存，所以现行 `scene.js` 注释要求 `image.onload` **和 `image.onerror`** 都触发 `onImageReady`（`src/page/scene.js:262-266`）→ `boot.js` 置 `forcePaint = true; forceUi = true`（`src/page/boot.js:1881`，resize 重绑在 `:2184`）→ 下一帧 `options.redrawUi === true` 调 `clearRuns()` 清掉**全部**段纹理（`src/page/scene.js:4430`），冷卡组与冷对战大量重画由此误清引发。内联 SVG 则按当前样式序列化 markup 生成 base64 data URL 当缓存键（`src/page/scene.js:409-422`），样式/尺寸变即产生新 URL 与新 `Image`。

`ImageSlot` 字段规范：`srcPoolIdx`（u32，原始相对 `src` 字符串池索引）、`resolvedAssetKey`（u32，编译期规范化资源键：原样相对路径口径或 wx data URI 解析键，**不擅自套 `new URL(..., baseURI)`**，与 compat `get src()` 返回原 `attrs.src` 一致，`tree.js:4024`）、`textureHandle`（u32，纹理表句柄槽）、`uvRect`（4×f32，目标 UV）、`dstRect`（4×f32，目标绘制矩形）、`naturalSize`（2×f32，自然宽/高缓存）、`fitModeId`（u16，`object-fit`/`object-position` 参数索引）、`imageEpoch`（u32，图片解码版本）、`loadFlags`（u16 位：`complete`/placeholder/pending/error 状态）。槽内字段写入落在批 B 的 `T0`（`rect`）、`T1`（`uvRect`）与句柄槽（偏移表见 §5）。

行为规则：

1. **同值短路**：`src` 字符串未变（或规范化 `resolvedAssetKey` 未变）→ 0 字段写入、0 `markDirty`、0 `startImgLoad`；`img` 的 `complete`/`naturalWidth`/`naturalHeight`/`currentSrc` 读回字段（`tree.js:4033-4051` 同形状）同步维护，异步 `load`/`error` 事件按既定队列派发且不丢失。
2. **解码完成局部生效**：图片解码完成只递增该资源的纹理版本并改写引用它的 `ImageSlot.textureHandle`（`FIELD`），配合 `03` 的纹理表/图集页绑定生效；**严禁**触发 `forceUi` 或任何全批/全页 FBO 重烘。占位期间已绘其它实例完全不动。
3. **固有尺寸触发条件**：仅当 `naturalWidth/naturalHeight` 首次就绪或变化且盒尺寸 `auto` 依赖图片固有尺寸（非固定宽高盒）时才标 `LAYOUT` 局部重算；固定宽高盒（卡图 `.card .art img` 等）换 `src` 只改纹理句柄/UV（`FIELD`）。
4. **SVG 与 tint**：内联 SVG 静态图形离线预注册为纹理资产键（按内容哈希/参数化颜色键缓存），颜色参数化 SVG 的 tint 走纹理实例字段或参数化光栅缓存，避免每次 class 变重新生成 data URL 字符串并重新解码 PNG/SVG（像素等价风险与 wx data URI 要求见 `03` 与 `07`）。

### 3.4 `ProgressSlot`（进度 / 比例参数槽）

`ProgressSlot` 显式区分**变换驱动**与**宽度布局驱动**两类，严禁混为一谈：

| 子类型 | 字段与目标偏移 | 实证代码路径 | 脏级与零内核条件 | 过渡（transition）处理 |
|---|---|---|---|---|
| **P1：`--p` 伪元素变换比例** | `value`（f32 输入，原始写值字符串缓存池索引或数值）、`scaleX`（f32，写内建伪子槽 `i::after` 矢量实例 `V_MAT` 的 X 缩放分量） | 皇战 `updateHud` 每帧查 `#elixir-bar i` 对 10 段写 `setProperty('--p', String(p))`（`games/clash-royale/src/main.ts:599-603`）；CSS `i::after` `transform-origin: left`、`transform: scaleX(var(--p, 0))`、`transition: transform .08s linear`（`games/clash-royale/ui/game.css:685-693`） | `--p` 不在 `LAYOUT_PROPS`（`tree.js:620-642`），现行只标 paint + `invalidateComputed`（`tree.js:1029-1030`）；IR 中 `--p` 同值早退后直接把最终 `scaleX` 写伪子槽实例字段（`FIELD`），**0 级联、0 `_computed` 失效、0 `kernel_step`** | **必须保留 `.08s linear` 过渡语义**：`transform` 属于 `TRANSITION_ANIMATABLE`（`tree.js:934-939`）。`ProgressSlot` 内置轻量过渡状态（`fromScaleX`、`targetScaleX`、`startTimeMs`、`durationMs=80`、`easeId=linear`），每次 `--p` 真值变化时把 `scaleX` 从当前插值位置过渡 80ms 到目标值，帧首按当前时间写插值字段。若忽略此过渡直接跳值，`i::after` 充能动画轨迹与 Chrome/旧管线不一致（见风险点） |
| **P2：`width` 百分比进度条** | `value`（f32 比例）、`trackInnerWidth`（f32）、实例 `rect` 宽字段（`V_RECT` 右边界 `x1`） | 羊 `#progress-fill` `style.width = ${done.toFixed(1)}%`（`games/sheep-sheep/src/main.ts:494`）；砖 `bossFill.style.width = ${pct}%`（`games/brick-breaker/src/main.ts:314`，浮点未量化每帧写）；`width` 在 `LAYOUT_PROPS`（`tree.js:610-642`）→ 现行标 `layout`（`tree.js:1029`） | 仅当填充盒为脱流或独立填充层（如绝对定位 `left:0` 条、父轨道宽度固定、无兄弟受其推挤、无 `min-width` 突跳）时：宽度不外溢父布局，直接按 `x0 + trackInnerWidth * pct` 写填充实例 `V_RECT` 边界（`FIELD`）。否则（普通流内块宽影响父固有宽或兄弟位置）**标 `LAYOUT` 走局部布局** | `width` 不在 `TRANSITION_ANIMATABLE`（`tree.js:934-939`），CSS `width` transition 若作者在样式表声明则现行 `compile.js` 归入 motion 处理，需离线检查对应规则有无 `transition-property: width`；有则同样走槽位过渡插值，无则直写 |

### 3.5 `StateSlot`（离散状态槽）与 `VisibilitySlot`（可见性槽）

**`StateSlot`**：

- 字段：`stateValue`（u32，编码正交状态位或枚举 ID，存于 `Uint32Array` 视图）；`appliedPatchEpoch`（u16/u32，防止重复应用同一补丁）。离散状态包括 `rarity`（common/rare/epic）、`selected`、`disabled`（对应 `:disabled` 或 `.is-disabled`）、`checked`、`hover`/`pressed` 交互伪状态（独立伪状态位，见 §2.2）。
- 更新机制：写 `stateValue` 先同值短路；值变时按预编译映射取一个或多个 `statePatch` ID，经 `APPLY_STATE_PATCH=4` 写实例字段与伪子槽激活位（`slots.mjs:228-286`），脏级通常为 `FIELD`（纯颜色/alpha/变换/背景参数或伪子槽激活位变化且不影响流内几何）。仅当状态切换改变 `content`（影响文本度量）、改变盒 `border-width`/`padding`/`width`（几何）或激活**流内非脱流伪盒**时，对应字段升级为 `GEOM` 或 `LAYOUT`——由 `SEC_STATE_PATCH` 每条补丁自带的 `dirtyClassMask` 字段显式声明，运行期不猜。
- 正交拆分与冲突处理：默认把稀有度、选中、禁用拆成三个正交 `StateSlot`；离线编译器枚举组合做字段冲突检测——若两个补丁写同一字节偏移（如 `.is-selected` 写 `border-color` 为金色 `game.css:508`，而 `border` 简写又引用 `--rarity` `game.css:435`），则按级联优先级（`!important`、specificity、源序）预合并成**组合 `statePatch` 变体**或给每个冲突字段预存「来源优先级表」，保证运行期无论状态切换顺序如何都得到与级联相同的终值（这是典型「先点禁用再选中」vs「先选中再禁用」顺序无关性要求）。

**`VisibilitySlot`**：

- 明确区分 `display` 与 `visibility`（与现行 `tree.js:4510-4527` 注释及 `scene.js` 绘制行为对齐）：
  - `display:none` 让元素脱离布局且**整棵子树不绘制**（`scene.js:842` 提前 return，不递归子级；`hidden` 属性通过反射 `attrs.hidden` 支持 `[hidden]` 规则，现行 setter `tree.js:4495-4506` 标 `layout` 并 `invalidateComputed`）。
  - `visibility:hidden` **保留布局盒**，只不画自身，`visibility:visible` 的后代仍能画出（`scene.js:884-888` 仅把 `visible` 置 false 跳过本节点 item 入列，`:1043-1046` 仍继续 `collect` 子级；`visibility` 在 `INHERITED_PROPS` `tree.js:657` 中可被子级覆盖）。
- 字段：`displayFlag`（u16，1=非 none，0=none）、`localVisibilityFlag`（u16）、`effectiveVisibility`（由父链 `visibility` 与自身按覆盖关系求得的实例绘制布尔）、`visibleFlag`（写入 GPU 实例槽/可见位缓冲供 `SET_VISIBLE` 与 `order` 生成器读取）。
- 脏级规则：
  - 纯 `visibility` 变化：`FIELD`（只写 `visibleFlag` 字段，不改几何、不改兄弟位置、不跑 `kernel_step`）。但注意 `visibility` 继承给未显式声明 `visibility` 的子实例——扇出范围仅限 `visibility` 继承闭包子集，子级显式 `visibility:visible` 的实例不被父覆盖。
  - `display:none` ↔ 非 none 变化：默认 `LAYOUT|GEOM`（兄弟位置与布局占位变、绘制集合变）。仅当离线证明该盒 `position:absolute/fixed` 脱流、无兄弟序号选择器依赖其布局占位（或依赖由序号槽静态固定）且不影响祖先 auto 尺寸时，才可降为 `GEOM|FIELD`（只改局部 order 与可见位）。

### 3.6 五类槽位的统一验收、像素等价风险与 M1 最小实验

| 槽位 | 验收指标（M1 硬门/机制门） | 主要像素等价风险点 | M1 最小验证实验（显式 `mountIR`） |
|---|---|---|---|
| `TextSlot`（定宽 `intrinsicWidthIsolation=true`） | **定宽数值 HUD 槽 L1 更新：`kernel_step` 次数 = 0、canvas `measureText` 次数 = 0、单槽 JS ≤0.05ms**；盒容差 ≤0.5px；DPR=1 与 DPR=2 双测；IR 与旧管线两臂停稳 `delta>4=0/maxDelta≤2` | ① 预烘 advance 与设备实际字体不匹配导致笔位漂移/末字裁切；② `textAlign:center` 时只改字宽不改中心锚点；③ 字色烘进 RGBA 位图（`glyphs.js:525-526` cell 键含 `fill`），盲目白字 tint 改变笔画 AA 墨重；④ 字体晚到 `metricsRev` 变而旧 advance 未失效 | 皇战 `#timer`/`#elixir-count` 槽在字体指纹匹配与人为失配两种模式下各跑 200 次数字变更：包装 `kernel_step`/`measureText` 与 `performance.now()` 计数计时（≤0.05ms/槽，统计 p95/max 同时报告），同时与 Chrome golden 比对盒与字形 inkMass（≤0.15 不放宽）；再注入 `metricsRev` 变更确认旧 advance 缓存 100% 弃用 |
| `ImageSlot` | 同 URL 重写 `src` 后字段写入=0、纹理重传=0、图片请求/加载次数=0；图片晚到 `onload` 触发的无关实例重绘数=0；固定尺寸换图 `kernel_step=0` | ① 图片未就绪时把空白永久烘住或解码完成后不重画（现行 `scene.js:262-265` 注释的原始 bug，IR 用句柄更新+实例直绘消除）；② `complete`/`naturalWidth` 读回假值导致游戏分支错误；③ SVG 参数化颜色丢失或 raster 尺寸随 DPR 发糊 | 挂载 12 个 `ImageSlot` 含同 URL 重复写、慢解码延迟就绪、SVG 变色参数与固定/自动尺寸两种模式：断言同 URL 0 重载、慢图就绪只更新目标 `ImageSlot` 纹理槽且邻槽像素 0 变化（停稳 `delta>4=0`），并与 Chrome golden 比对 `<img>` 区域像素 |
| `ProgressSlot` | P1 每帧连续写 `--p`：稳态真变槽位 `kernel_step=0`、级联重算次数=0；同值 `--p` 重复写 10 次仅 1 次字段更新；P1/P2 盒容差 ≤0.5px | ① **漏掉 `.08s linear` `transform` transition** 使圣水条充能台阶化（`game.css:692`）；② `transform-origin` 非 `left` 时绕错中心缩放；③ P2 把影响兄弟的流内 `width` 当纯 paint 直写造成重叠/错位 | 场景②（对战 HUD）10 段圣水槽连续模拟 3 秒充能轨迹，逐帧与 typora 旧管线停稳帧/指定时间采样帧对拍（停稳 `delta>4=0/maxDelta≤2`），并在非对齐时间点采样核对 `.08s` 过渡中点值；P2 用羊 `#progress-fill` 与砖 `bossFill` 验证 `LAYOUT` 分支与零布局分支各自盒误差 ≤0.5px |
| `StateSlot` | 预编译状态切换 `statePatch` 应用后字段与离线级联基准逐字节一致（deepStrictEqual/字段全等）；状态切换顺序置换后终态 100% 一致；盒 ≤0.5px | ① 高优先级字段（如 `.is-selected` `border-color`）与低优先级 `var(--rarity)` 边色覆盖顺序错；② 跨状态选择器 `.hand .card.is-selected`（`game.css:1434-1440`）漏进外部闭包 | 对卡牌 `rarity×selected×disabled×context(slot/hand)` 全组合笛卡尔积跑随机顺序切换，IR 实例字段与旧管线 `layoutStyleOf` 展开字段逐项对比（100% 相等），抽样组合与 Chrome golden 像素对拍（inkMass ≤0.15、盒 ≤0.5px） |
| `VisibilitySlot` | `visibility` 翻转 `kernel_step=0`、几何字段写入=0；`visibility:hidden` 下显式 `visibility:visible` 子槽仍按序绘制；`display:none` 切换兄弟盒位置与 Chrome 差 ≤0.5px | ① 把 `visibility:hidden` 当 `display:none` 跳过子树绘制，吞掉 `visibility:visible` 子元素；② `hidden` 属性只改内存标志未反射 `[hidden]` 选择器语义（对照 `tree.js:4496-4500`） | 构造父 `visibility:hidden` + 子 `visibility:visible` 组合用例与 `[hidden]` 切屏用例，验证父隐藏子可见像素与 Chrome golden 一致，纯 `visibility` 翻转 0 `kernel_step`，`display` 翻转兄弟坐标差 ≤0.5px |

## 4. 伪元素离线展开为内建绘制子槽（46 条非 `*` 规则口径）

### 4.1 伪元素统计口径与 `pseudoRules` 62 条的关系【代码实证】

用 `c8b2f04` 的 `compileCSS`（`compat/src/css/compile.js:379`）直接编译 9 款生产 CSS（同 §2.1 排除 `sound-test.css` 口径），并用源码选择器级扫描交叉核对，得到三组**不互斥但必须分清**的数字：

| 口径 | 数量与逐游戏分布 | 代码依据 |
|---|---|---|
| 源码 `::before`/`::after` **非 `*`** 选择器数（同一选择器同时是 `:nth-child` 时仍计入本类） | **46 个选择器**（分布于 **44 条规则**；其中 **32 个选择器**所在声明块含 `content:`，规则级为 **30 条**含 `content:`）。按 `boxhead / brick / clash / crossy / flippy / fruit / metro / random / sheep` 顺序：**5 / 4 / 15 / 13 / 3 / 4 / 2 / 0 / 0 = 46** | 源码正则与括号感知分割复算；`compile.js:569-575` 只对 `::before`/`::after`（及 `::first-line`）放行伪规则 |
| `*` 通用伪元素选择器（`*::before`、`*::after`） | **16 个选择器 / 16 条编译 entry**（各游戏 `*` entry 数：`4 / 2 / 2 / 2 / 0 / 2 / 2 / 0 / 2 = 16`，顺序同上；boxhead=4 出处：`games/boxhead/ui/game.css:41-42` 与 `:1069-1070` @media(prefers-reduced-motion:reduce) 各一组 `*::before,*::after`）。**全部无 `content`**（`starWithContent=0`），声明内容仅为 `box-sizing: border-box`（基础 reset）或 reduced-motion 下的 `animation-duration: .01ms; animation-iteration-count: 1; transition-duration: .01ms` | `compileCSS` 产物 `pseudoRules` 实测；`tree.js:2787` 的 `generated = !!content && content.type !== 'none'` 为 false 时直接返回/移除伪节点（`:2788-2797`），不物化伪盒 |
| `compiled.json` / `compileCSS` 的 `pseudoRules` 条目总数 | **62 条 entry = 46 非 `*` 选择器条目 + 16 `*` 条目**（逐游戏 entry 数：`17 / 6 / 17` 易混，按固定游戏顺序列出——`boxhead 9`、`brick-breaker 6`、`clash-royale 17`、`crossy-road 15`、`flippy-knife 3`、`fruit-ninja 6`、`metro-dash 4`、`random-dice 0`、`sheep-sheep 2`，合计 **62**）。其中 4 款靶子游戏 `clash-royale / boxhead / sheep-sheep / brick-breaker` 分别为 **17 / 9 / 2 / 6** | `compile.js:587-603` 每个通过检查的选择器 push 一条 entry，并 `delete pseudoStyle.content`（`:602`），`content` 单独存 `entry.content`（`:594`）；`pseudoRules` 全量只含 `::before`/`::after`，无 `::first-line` |
| `:hover`/`:active` 内的伪元素规则处理 | 选择器含 `:hover` 或 `:active` 时在 `compile.js:542-548` 改写为 `.hover`/`.pressed` 并以 `allowPseudo = false` 调用 `emit`，导致伪元素分支被 `:572` 拒绝而不进 `pseudoRules` | 【代码实证】9 款源码 46 个非 `*` 伪选择器均不含 `:hover`/`:active`（否则编译 entry 数会小于非 `*` 选择器数；实测逐游戏非 `*` entry 数与 46 个源码非 `*` 选择器逐游戏完全相等），但 IR 编译器**不能假设未来规则没有 `:hover::before`**，须在离线规则源显式把伪状态展开进伪子槽变体，不能照搬 `allowPseudo=false` 丢弃交互伪元素 |

【代码实证】伪元素规则必须按**宿主节点合并**，不能按单条 CSS 规则孤立展开：

- 46 条非 `*` entry 按 `entry.selector + entry.pseudo` 字符串分组得到 **41 个不同的 `(基础选择器, 伪种类)` 对**，其中 **32 个对**自身含 `content` 规则，**9 个对**自身无 `content`。
- 例如皇战 `.card::after`（`game.css:444-450`）声明 `content: ""` 与常驻渐变高光；而 `.next-card .card::after { opacity: .5 }`（`game.css:1406`）基础选择器字符串是 `.next-card .card`、不含 `content`，但两者会同时命中「下一张牌里的卡」这同一个宿主元素。
- 现行 `syncPseudo(host, which)` 正是遍历所有 `rule.pseudo === which && matches(host, rule.selector)` 的伪规则合并 `style` 与最后一个非空 `content`（`tree.js:2761-2786`），`matched.sort(compareCascade)` 按级联顺序叠（`:2780`）。合并后 `content` 非 `none` 才创建/保留伪盒（`:2787-2797`）；伪盒文本由 `content` 生成字符串或 `attr(...)`（`pseudoText` `tree.js:2721-2730`），`counter()`/`counters()` 在现行 `pseudoText` 中返回空串（`:2728-2729`）。创建时 `::before` 用 `host._children.unshift(node)`、`::after` 用 `push`（`tree.js:2812-2824`），节点带 `_pseudo = '::before'|'::after'` 与 `_pseudoHost` 标记。

### 4.2 内建绘制子槽模型：固定绘制序位、不占 DOM `children` 下标

规范定义：每个 IR 组件模板节点在其外部依赖闭包覆盖的伪规则集合非空时，声明**至多 2 个内建伪绘制子槽**：`builtinPseudoBefore` 与 `builtinPseudoAfter`（有 `::before` 规则才分配前者，有 `::after` 规则才分配后者；无伪规则的节点不占这两个槽位）。

**【代码实证】不占 DOM 下标与 `:nth-child` 序号的现行依据**：

- 现行 shim 虽然把伪盒放进 `_children` 数组（`tree.js:2819-2820`），但对外 DOM 访问全部过滤 `_pseudo`：`children` 过滤 `child.nodeType === 1 && !child._pseudo`（`tree.js:4061-4063`）、`childNodes` 过滤 `!child._pseudo`（`:4066-4068`）、`textContent` 拼接过滤 `!child._pseudo`（`:4335`）；`:nth-child` 的序号 `elementIndex` 遍历的是过滤后的 `parent.children`（`tree.js:1280-1290`），`:first-child`（`:1485`）、`:last-child`/`:only-child`（`:1489-1494`）与 `:empty`（`childNodes.length === 0 && !node._text`，`:1511`）同样基于过滤后的集合。
- 但内部数组索引仍被污染：`collect` 遍历 `(node._children || node.children).filter(isElement)`，而 `isElement` 只查 `nodeType`（`scene.js:37`），`_pseudo` 伪节点**会作为真实 item 进入绘制流**（这是伪盒能画出来的原因）；同时 `_domIndex` 直接取 `domSiblings.indexOf(node)`（`scene.js:935-936`，其中 `domSiblings` 是 `_children`），伪盒 `unshift`/`splice`（`tree.js:2773,2791,2819`）会改变 `_children` 内部下标，而原地 `refreshItem` 并不更新 `clipChain` 与位置序字段（现行增量结构的隐含耦合点）。
- **IR 规范**：内建伪子槽**完全不创建 `_pseudo` UINode、不进入 `_children`/`childNodes` 数组**。因此：
  1. `children`、`childNodes`、`childElementCount`、`firstChild`、`lastChild`、`children[i]`、`elementIndex`、`:nth-child`、`:empty`、`textContent`、DOM `querySelectorAll` 的结果与索引天然不受伪子槽任何影响（DOM 查询本来也不匹配伪元素，`tree.js:1542` `if (pseudo.element) continue`）。`getComputedStyle(el, '::before')` 单独走伪样式槽只读快照接口（与 `05` 约定，不能像现行 `shim.js:510-516` 那样每次 `Object.assign` 新建临时对象却不排级联优先级）。
  2. 绘制侧每个内建伪子槽在模板的**原语发射计划（`SEC_DRAW_PLAN`）**中拥有固定 `drawSlotIndex`（槽位下标）与编译期确定的**发射序位区间**，与宿主真实子元素的序位互不挤占。槽位字段固定分配在实例池偏移处；`activeFlag`/`visibleFlag` 控制其原语是否被 `order` 生成器收录。

**内建伪子槽字段（映射到 §5 的 `VecInstance` / `TexInstance` 字段区）**

| 字段组 | 内容 | 说明 |
|---|---|---|
| 几何与圆角字段 | `V_RECT`（或盒模型 inset 展开后的逻辑盒 `[x0,y0,x1,y1]`）、`V_INSETS`、内外圆角 `V_R*`/`V_HR*` | `inset:0`（如 `.card::after` `game.css:447`）在宿主盒尺寸固定时可预折叠成与宿主盒相同的局部 `V_RECT`；宿主尺寸变时由 G0/几何公式同步重算（或预布局变体几何表直接给出） |
| 绘制参数 | `V_COLOR`/`T_TINT`、渐变 `paramRow`（如 `.card::after` 的 `linear-gradient(115deg, ...)` `game.css:449` 离线预烘 stops 进参数纹理行，实例只存 `paramRow`）、`boxShadow` 参数或阴影纹理句柄、边框参数 | 复杂背景/阴影参数放参数纹理或缓存纹理，实例字段只写参数索引或颜色标量（`FIELD`） |
| 伪文本槽 | `contentType`（0 无、1 静态字符串、2 `attr` 引用、3 `counter` 标记回退）、静态 `textStrIdx`（u32 元数据区）、`attrNameIdx`、伪盒 `TextSlot` 引用 | `content` 字符串（如 `.card.is-selected::before` 的 `"✓"`，`game.css:513`）离线直接进字符串池；`attr(data-x)` 绑定宿主属性槽；`counter()` 首版与基线一致不生成文本，若验收靶是 Chrome 原版且页面用 `counter` 产生可见文本则该模板标回退（9 款目标 CSS 中未把 `counter` 当主要视觉，离线扫描确认即可） |
| 激活与布局标志 | `activeFlag`（1×f32 或 `visible` 区字段）、`isOutOfFlow`（1 位：`position:absolute/fixed` 脱流标志）、`zIndex` 排序键、`transform` 矩阵/`scaleX` 字段 | `activeFlag = (合并后 content 非 none) && (computedDisplay !== 'none')`；若 `display:none` 的伪盒在基线中不产生可见像素（`scene.js:842`），IR 直接把其原语从 `order` 收录中排除 |

**固定绘制序位规则（与 03 两桶 `order` 和 CSS 发射序严格对齐）**：

1. 每个原语（含伪子槽展开的 1 至 N 个矢量/纹理原语）在模板内预编一个**局部发射序号 `localOrder`**。普通非定位伪子槽（`position` 非 absolute/fixed）参与宿主内容流位置；脱流伪子槽（如 `.card::after` `position:absolute` `game.css:446`、`.card.is-selected::before` `position:absolute; z-index:3` `game.css:514-515`）进入宿主所在 stacking 上下文对应定位子树序段。
2. 精确对齐现行 `scene.js` 的元素内/子级顺序（对拍旧管线的基准）：宿主 `collect` 先 `items.push(item)` 记录宿主自身盒 item（`scene.js:937-955`），再按 `negativeZ → textPass（若宿主有负 z 定位子且有自身文字，`:1032-1044`）→ flow → normalZ` 递归子节点（`:1043-1046`）；每个 `item` 内部在 `renderer.draw` 中按「外阴影倒序 → 背景色 → 背景图层倒序 → inset 阴影 → bitmap → border → range → 文字 shadows → 文字 quads → decorations」发射（`renderer.js:4989-5125`），随后 `nativeControl.parts` 紧随本盒 `renderer.draw` 之后（`scene.js:4098-4108`）。
3. 现行实现里 `_children` 首位的非定位 `::before` 在 `kids`（`scene.js:915`）中位于 `flow` 数组最前，而宿主自身文字已包含在宿主 `drawItem` 中（除 `textPass` 分趟情形），因此 IR 要「与旧管线停稳逐像素对拍」，首版 `localOrder` 直接按**现行 `collect` 展开后的 `items` 序列**离线枚举定位（即宿主盒 item → 负 z 子 item → `textPass` → 内建 `::before` 子 item 位置（按 `_children` 展开时它在 `flow` 首位）→ 其余 `flow` 子 item → `normalZ` 子 item），并对每个伪子槽的子原语用 `renderer.draw` 内部发射序展开成多个连续原语槽。
   - **【估算/推断 + 风险声明】**与 Chrome 原版 CSS Appendix E 完整 stacking 语义相比，现行 `scene.js:4405-4407` 只做全局「非定位桶在前、定位桶在后」的两桶排序（`order` 数组），并非完整 CSS z-index 树序；内联文本与定位伪盒交错等细节现行实现本身可能与 Chrome 有既有像素差。因此 IR 验收分两个靶：**对 typora 旧管线同引擎停稳对拍**严格复现现行 `localOrder`（达 `delta>4=0/maxDelta≤2`）；**对 Chrome 原版 golden** 按既有 paint/inkMass/blob 判据验收并如实报告残差（判据见 `06`），凡发现属于现行 `order` 简化引起的结构差，记录到 [08-BASELINE-DIVERGENCES](08-BASELINE-DIVERGENCES.md)，不在纯重构里偷偷改序。
4. 动态激活/显隐与 `LAYOUT` 边界：
   - 脱流伪子槽（`position:absolute/fixed`）激活位 `activeFlag` 翻转只改 `order` 是否收录该槽固定区间（`GEOM` 局部索引更新，或预编激活掩码直接过滤），**0 布局、0 DOM 结构变动**。
   - 非脱流（流内）伪子槽若激活态可变，它占据流内空间、会影响后续兄弟位置——**激活位翻转必须触发 `LAYOUT`**（或切换到预计算的该状态 G0 相对几何变体表，不跑 `kernel_step` 但更新受影响兄弟盒 `V_RECT`），严禁只切 `activeFlag` 把兄弟留在原位造成重叠。

### 4.3 伪元素展开的验收、风险与 M1 最小实验

- **验收指标**：① 9 款 46 条非 `*` 伪选择器与 16 条 `*` 规则 100% 被离线编译器显式分类（绘制子槽 / 盒模型 reset / 动画时长降级），0 条静默丢弃；② 任意状态切换下伪子槽存在性（`activeFlag`）与基线 `syncPseudo` 物化结果 + `display` 可见性 100% 一致；③ `el.children.length`、`childNodes.length`、`:nth-child` 序号、`textContent` 在伪子槽激活/隐藏前后变化量 = **0**（与 Chrome 原版 DOM 一致）；④ 激活/隐藏脱流伪子槽时无关实例字段写入 = 0；⑤ 盒容差 ≤0.5px、`inkMassMax=0.15` 不放宽，同引擎两臂停稳 `delta>4=0/maxDelta≤2`。
- **像素等价风险点**：① 只按 `entry.selector` 分组漏掉跨选择器合并（如漏画 `.next-card .card` 里继承自 `.card::after` 的高光盒）；② 漏掉 `.hand .card.is-selected::before { display:none }`（`game.css:1440`）上下文关闭条件，在手牌里画出「✓」徽章；③ 内联 SVG/伪元素 `background` 多背景层或 `background-clip` 顺序错；④ 流内伪盒显隐未触发局部布局导致兄弟重叠；⑤ 伪元素 `transition`（如伪盒 `transform`/`opacity` transition）被直写跳过。
- **M1 最小验证实验**：离线展开 6 个代表性伪元素模板（`.card::after` 常驻渐变高光、`.card.is-selected::before` 的 `"✓"` 徽章、`.elixir-bar i::after` 的 `--p` 填充伪盒、`.btn::before` 负 z 填充模式（`z-index` 负值场景）、crossy `.score-list li:nth-child(1..3)::before` 三个名次色伪盒、带 `attr()` content 的测试夹具）。在 `DPR=1/2`、390×844 与 1280×800 下：验证 DOM `children`/`childNodes`/`nth-child` 断言 100% 通过；对选中态 × hand/slot 上下文矩阵与旧管线停稳对拍 `delta>4=0/maxDelta≤2`；对 Chrome 原版 golden 用 paint/inkMass/blob 判据验收；记录流内伪盒激活时 `LAYOUT` 正确触发、脱流伪盒激活时 `kernel_step=0`。

## 5. CSS 属性 → 实例字段偏移与脏级（LAYOUT / GEOM / FIELD）映射表

### 5.1 实例池两类定长记录布局（02 与 03 共用常量）【估算/推断（工程规范定义）】

为避免每个 CSS 属性去改运行时 `style` 对象再展开，IR 把绘制实例字段预定义为两种**纯 `Float32Array` 定长记录**（整数枚举/索引以非负整数值写入 f32，值域 `< 2^24` 保证 IEEE-754 精确，不用浮点位别名，兼容 GLSL ES 1.00/3.00；M14 `applySlotOps` 的 `SET_F32=1` 拒绝 `NaN` 但不拒负数或整数值，`slots.mjs:124-130`）。

- **矢量实例槽 `VecInstance`**：步长 **`V_STRIDE = 208` 字节**（13 个 `vec4`、52 个 f32）。13 个 vec4 attribute 加 1 个 `a_pos`（`divisor=0`）共 14 个 attribute，低于 WebGL `MAX_VERTEX_ATTRIBS` 下限 16（剩 2 个余量）。
- **纹理/字形实例槽 `TexInstance`**：步长 **`T_STRIDE = 128` 字节**（8 个 `vec4`、32 个 f32）。8 个 vec4 加 `a_pos` 共 9 个 attribute。
- 大整数元数据（如 `textStrIdx`、模板 ID、`fontKeyId`、DOM 绑定引用）放在独立 **`MetaU32` 元数据区**（`Uint32Array` 视图）或字符串池，不作为 GPU attribute 上传；`applySlotOps` 的 `target` 分别提供 `{f32, u32, visible}` 视图并各自用对应偏移寻址（跨块补丁分次调用或按 `poolByteOffset` 映射，见 §7.2 的精确偏移约定）。

**`VecInstance` 208 字节字段偏移表（`slotByteOffsetInPool` 相对实例起点）**：

| 字节偏移（区间） | 字段名 | 类型 / 槽位 | 含义与对齐的基线公式 |
|---:|---|---|---|
| 0（0–15） | `V_RECT` | 4×f32（vec4 #0） | 局部盒边界 `[x0, y0, x1, y1]`。fill 类按 `snapFrame` 规则预生成：`[round(x), round(y), round(x+w), round(y+h)]`（`renderer.js:3132-3135`），真圆/轴对齐分支按 `renderer.js:3159-3179` 预计算；ring/gradient 类按 `frame(rect) = [x,y,x+w,y+h]` 未吸附边界预生成（`renderer.js:3129,3913`） |
| 16（16–31） | `V_MAT_LINEAR` | 4×f32（vec4 #1） | 2D 仿射线性部 `m0, m1, m2, m3`（对应 `matrix` 前 4 项，单位阵 `[1,0,1,0]` 格式按列主序展开见下行公式，`renderer.js:5-6`） |
| 32（32–47） | `V_MAT_T` / `V_OPACITY` / `V_PRIM_PARAM` | 3×f32 + 1×f32（vec4 #2） | `+32` `C_x`、`+36` `C_y`（预合成平移常量，公式 `C_x = m4 + ox - m0*ox - m2*oy`、`C_y = m5 + oy - m1*ox - m3*oy`，与 `scene.js:31-35` 完全同源，使 `p' = A*p + C` 等价于绕 origin 变换）；`+40` `opacity`（实例/组内乘子，无组时默认 1）；`+44` `primParam`（f32 编码整数：`primMode + subFlags*256`，`primMode` ∈ `0..15`，`subFlags` ∈ `0..255`，shader 用 `mod/floor` 解码） |
| 48（48–63） | `V_COLOR` | 4×f32（vec4 #3） | `r, g, b, a` **直通 rgb**（未预乘，与 `FRAGMENT` 输出 `vec4(u_color.rgb, u_color.a * a * u_opacity)` 一致，`renderer.js:82`；混合方程见 `03`） |
| 64（64–79） | `V_R01` | 4×f32（vec4 #4） | 外圆角左上、右上 `(rx,ry)`：`r0x, r0y, r1x, r1y`（与 `FRAGMENT` `u_r0/u_r1` 一致，`renderer.js:49-50`） |
| 80（80–95） | `V_R23` | 4×f32（vec4 #5） | 外圆角右下、左下：`r2x, r2y, r3x, r3y`（`renderer.js:51-52`） |
| 96（96–111） | `V_INSETS` | 4×f32（vec4 #6） | 环四边内缩量 `left, top, right, bottom`（`insetFill` `insets` 参数，`renderer.js:3894-3898`）；单色环 `spread` 四值同写 `spread`；无环时按 `primMode` 忽略 |
| 112（112–127） | `V_HR01` | 4×f32（vec4 #7） | 内孔圆角 `hr0x, hr0y, hr1x, hr1y`，按 `insetFill` 公式 `max(0, outerR - sideInset)` 预计算（`renderer.js:3901-3908`） |
| 128（128–143） | `V_HR23` | 4×f32（vec4 #8） | 内孔圆角 `hr2x, hr2y, hr3x, hr3y`（`renderer.js:3905-3907`） |
| 144（144–159） | `V_HOLE_COV_PARAM` | 4×f32（vec4 #9） | `+144` `holeOffX`、`+148` `holeOffY`（insets 模式默认 `(left-right)/2, (top-bottom)/2`，对齐 `renderer.js:3923`；非对称偏移环显式写值）、`+152` `covPow`（默认 `1.0`，擦除路径 `4.0`，`renderer.js:81,4116`）、`+156` `paramRow`（参数数据纹理记录行索引，无参数纹理引用写 `0` 并由 `primMode` 决定是否读取） |
| 160（160–175） | `V_AUX0` | 4×f32（vec4 #10） | 扩展参数槽 0：虚线参数（`dashLen, period, phase, dashOn` 类，对齐 `renderer.js:3926-3928`）或渐变方向/角度编码，具体由 `primMode` 决定 |
| 176（176–191） | `V_AUX1` | 4×f32（vec4 #11） | 扩展参数槽 1（复杂渐变/阴影/多参数扩展的参数纹理行范围或偏移，由 `primMode` 决定） |
| 192（192–207） | `V_AUX2` | 4×f32（vec4 #12） | 扩展参数槽 2（预留/内建附加矩形裁剪 `[x0,y0,x1,y1]` 的局部值，启用位在 `subFlags`） |

`primMode` 初版枚举约定（与 03 shader 分支表一致）：`0` = 圆角实心填充（`fill`）；`1` = 单色/四宽同色实线环（`insetFill` 无 dash，合一外盒减内孔）；`2` = 参数纹理驱动渐变/多层渐变单实例参数（`texelFetch` 读 stops 与渐变几何参数，`paramRow` 指定起始行，`V_AUX0` 可存 stop 数等整数参数）；`3` = 参数纹理驱动复杂环/虚线/多段环（`texelFetch` 多行参数）；`4` = 阴影缓存贴图/内阴影参数模式（或转批 B 纹理贴图，由 03 调度器选路）。**四边异色不定义在单实例 `V_COLOR` 内**（否则 4×rgba 超槽）：离线展开为按边/角拆分的子实例序列，每个子实例有自己的 `V_COLOR` 与 `V_INSETS`/`V_RECT` 偏移。

**`TexInstance` 128 字节字段偏移表**：

| 字节偏移 | 字段名 | 类型 | 含义与对齐基线 |
|---:|---|---|---|
| 0 | `T_RECT` | 4×f32 | `[x0, y0, x1, y1]` 目标局部盒边界（`frame(rect)`，对应 `fillTexture` 的 `u_rect` `renderer.js:2765` 与 `u_size` 宽高差 `2768`） |
| 16 | `T_UV_RECT` | 4×f32 | `u, v, spanU, spanV`（与 `TEXTURE` `u_uv` `renderer.js:220,228` 及 `GLYPH_BATCH` `a_uvRect` `2880-2883` 同义） |
| 32 | `T_CLAMP` | 4×f32 | 纹素中心钳位区间 `cx0, cy0, cx1, cy1`（`renderer.js:2757-2760` 与 `2884-2891` 公式） |
| 48 | `T_TINT` | 4×f32 | `r,g,b,a` tint（彩色位图与字形默认 `(1,1,1,1)` 不染 RGB；仅对明确白模/单色遮罩材质启用非白 tint，详见 `03`） |
| 64 | `T_MAT_LINEAR` | 4×f32 | `m0, m1, m2, m3` 2D 仿射线性部 |
| 80（80–95 整组 vec4 #5） | `T_MAT_T_OP` | 4×f32 | `+80` `C_x`、`+84` `C_y`（同 `C` 预合成公式）、`+88` `opacity`、`+92` `texModeParam`（f32 整数编码 `texMode + texSubFlags*256`：`texMode` 区分普通纹理、图集页、字形位图、`TEXTURE_2D_ARRAY`、双纹理 `clip:text` 等，`texSubFlags` 存 repeat/翻转/单叶 filter 开关等位编码） |
| 96（96–111 整组 vec4 #6） | `T_PARAM` | 4×f32 | `+96` `texLayer`（纹理页索引或 `TEXTURE_2D_ARRAY` layer 浮点整数）、`+100` `filterParamRow`（单叶颜色矩阵 filter 参数行索引，`-1.0` 表示无 filter）、`+104` `auxU`（`clip:text` 第二 UV 起始 U 或 repeat 参数）、`+108` `auxV`（备用参数） |
| 112（112–127 整组 vec4 #7） | `T_AUX_UV` | 4×f32 | 附加 UV/裁剪矩形参数（如 `background-clip:text` 双纹理采样辅助 UV 或阴影 UV 区域） |

### 5.2 现行脏标记与样式键的三处代码实证病灶

1. 【代码实证】**`LAYOUT_PROPS` 与内核真实布局掩码不一致**：`LAYOUT_PROPS`（`tree.js:620-642`，含 `LEGACY_LAYOUT_PROPS` 32 键）实测 **91 个唯一键**（`LEGACY_LAYOUT_PROPS` 32 个 + `LAYOUT_PROPS` 新增 59 个；92 是把 `...LEGACY_LAYOUT_PROPS` 展开项也计 1 的误算），含 `zIndex`（`:616`），不含 `opacity`/`visibility`；`Style` Proxy 在写值后按 `ACTIVE_LAYOUT_PROPS.has(key)` 标 `layout` 或 `paint`（`tree.js:1029`），随后**无条件** `invalidateComputed()`（`:1030` → 递归全部后代 `_computed = null`，`:5073-5079`）。但 Rust `style_key_mask` 明确将 `"opacity" | "visibility" | "zIndex"` 映射为 **`0`**（`layout-kernel/src/v2.rs:868-869`），`style_changed_mask` 对纯这三键变化返回 `0`（`v2.rs:876-892,2327-2328`）。
2. 【代码实证】**`compactStyle`/`STYLE_KEYS` 把 `opacity` 等带进样式签名，漏掉 `wordSpacing`/`fontStretch`**：`STYLE_KEYS` 共 **84 个键**（`src/layout/rust-backend.js:70-91`），其中 `:71` 含 `opacity`/`visibility`/`zIndex`；`styleFor` 用这 84 键生成 compact 对象（`rust-backend.js:93-100`），进入 `styleSig` 与 `COMPACT_STYLE_CACHE`（`rust-backend.js:310,395`）。因此纯 `opacity` 变化经 `Style` Proxy 换 `_computed` 引用后，`styleSig` 变化导致 `wasm-kernel.js` 分配新 `styleId` 并 push `OP_SET_STYLE`（`src/layout/wasm-kernel.js:6201-6206`），只要该帧还有 delta op（含这个 `SetStyle` 本身，`ops.length !== 0`）就会调 `kernel_step`；Rust 收到 `0x05 SetStyle` 更新 `style_idx` 后因 `changed_mask == 0` 且 `display` 未变而**不标任何布局脏**（`layout-kernel/src/v2.rs:1951-1984`）——白跑一趟 `kernel_step` 编解码/往返与样式表簿记。反过来，`LAYOUT_PROPS` 里有 `wordSpacing`/`fontStretch`（`tree.js:623-624`），wire 90 字段协议 `STYLE_FIELD_KEYS` 也有二者（`audit/src/ir/lk2-patch.mjs` 中 `STYLE_FIELD_KEYS` 实测长度 **90**），但 84 键 `STYLE_KEYS` 漏掉它们，导致量测与内核收不到。IR 属性映射表直接对齐 wire 90 字段语义与绘制字段，绕开 84 键集合。
3. 【代码实证】**`LAYOUT_CLASSES` 全局正则跨层级误伤 class 名**：`rebuildLayoutClasses`（`tree.js:2295-2313`）只要某规则 `style` 含任一 `ACTIVE_LAYOUT_PROPS` 键，就用 `/\.([A-Za-z0-9_-]+)/g` 对**整条 `rule.selector`** 抓所有 class（`:2301`）放进 `LAYOUT_CLASSES`——它把后代选择器里**非主体**的祖先 class、兄弟 class 以及伪类名片段一并收集。用 `compiled.json` 规则实测：`LAYOUT_CLASSES` 大小为皇战 **143**、Boxhead **140**、羊 **54**、砖 **86**。后果实例：
   - 皇战 `is-selected` 因 `.hand .card.is-selected { ... z-index: 5 }`（`game.css:1434-1438`）里的 `zIndex` 进入 `LAYOUT_CLASSES`，`classList.toggle('is-selected')` 每次真值翻转都 `markDirty('layout')`（`tree.js:872,878,894-902`）——而 `zIndex` 根本不影响盒求解（内核 mask=0）。同时 `.char-card.sel .nm { fontWeight }`（`.sel` 在祖先复合上）也把 `char-card` 拉进 Boxhead 的 `LAYOUT_CLASSES`。
   - Boxhead 弹药框 `classList.toggle('empty')`（`games/boxhead/ui/hud.js:90`）因 `.scores .empty{padding...}` 使 `empty` 进入 `LAYOUT_CLASSES`，不在 `.scores` 内也误标 `layout`。
   - `className=` 赋值（`ClassList.value` setter `tree.js:913-927`）即使新旧 class 集合完全相等（`changed.length===0`）也无同值早退，仍执行 `markDirty('style')`（`changed.length ? ... : null` 使 `detail=null` → 走 `:5192` 无差别 `invalidateComputed()`）与 `invalidateSelectorCache()`。`ClassList.add/remove` 有同状态过滤（`:870-871,882-883`），`toggle` 有状态守卫（`:900`）。
4. 【代码实证】**`setAttribute` 保守标脏**：`setAttribute` 无同值比较；非 `data-*` 键（或虽为 `data-*` 但在 `ATTRIBUTE_NAMES` 内的键）一律 `markDirty('style')` + `markDirty('layout')`（`tree.js:4741-4745`）。`ATTRIBUTE_NAMES` 按 `[attr]` 与 `attr()` 规则扫描（`:2303-2309`）加固定补充名单 `['disabled','checked','hidden','selected','readonly','required','aria-disabled','aria-checked','role']`（`:2311`），**不含 `aria-pressed`**，但 `aria-pressed` 仍因非 `data-*` 在 `:4744-4745` 标 `style`+`layout`——Boxhead 每次 `refresh` 写多个按钮 `aria-pressed`（`games/boxhead/ui/menu.js:114`）全部触发 style 失效与 layout 脏。`img.src` 同理（`tree.js:4025-4031`）。

### 5.3 CSS 属性 → 实例字段偏移与脏级映射表

表中偏移记号：`V.<Field>+k` 表示 `VecInstance` 内 `V.<Field>` 起始字节偏移 + 字段内字节位移（如 `V.V_COLOR+4` 表示 alpha 通道偏移 48+4=52）；`T.<Field>+k` 同理；`M.<name>` 表示 `MetaU32` 元数据区槽位偏移（不进 GPU attribute）；`PARAM(row, col)` 表示参数数据纹理对应行缓冲槽。脏级符号 `L`=`LAYOUT`、`G`=`GEOM`、`F`=`FIELD`，可组合；触发条件列为该脏级成立的必要条件，条件不满足按括号内升级。

| CSS 属性 / 属性族 | 实例字段偏移（目标字段） | 脏级（条件分支） | `applySlotOps` opcode | 前置条件 / 升级与回退条件 |
|---|---|---|---|---|
| `background-color` / 简写纯色 `background` | `V.V_COLOR+0..12`（RGBA 4 字段；若同时有渐变背景层则写对应层或参数纹理行色） | **F**（颜色值变且盒几何不变） | `SET_F32=1`（逐通道写或合并连续 16B 区间） | 同值短路；若颜色含未解析 `currentColor` 则先按当前 `color` 字段解析终值再写；`color` 同时是文本色时要分别扇出到文本槽字段与盒背景字段（`background-color` 不继承，`color` 继承） |
| `color`（文本色 / `currentColor` 源） | 文本 `TextSlot` 色字段（对应字形 cell/材质色参数或批 B `T.TINT`——染色策略见 `03`）+ 引用 `currentColor` 的子属性字段 | **F**（色值变且字形填充策略支持纯字段换色；若必须换 glyph atlas cell 颜色档位则 glyph UV/纹理键变 → **G\|F**，不进 LAYOUT） | `SET_F32` / `SET_U32`（写 `M` 区 `cellKeyId`） | 必须遵守位图 RGBA 不盲目 tint 红线（见 `03` §4 批 B）；祖先 `color` 变按继承闭包扇出到 `INHERITED_PROPS` 中 `color` 的消费者 |
| `opacity` | 组值参数（`groupChain` 对应 pass 岛的 `alpha` 参数槽，见 `03`）或叶子无重叠可证时的实例 `V.V_OPACITY`（偏移 40）/`T` 区 `opacity`（偏移 88） | **F**（仅改组 alpha 值或实例 alpha 字段） | `SET_F32` | **禁止**当 `opacity<1` 子树有重叠时改成逐图元乘 alpha（会破坏组透明度语义，见 `03` 组岛）；`opacity` 在 `TRANSITION_ANIMATABLE`（`tree.js:935`），有 CSS transition 时写过渡状态机目标值、帧首插值写 `opacity` 字段 |
| `zIndex` | `MetaU32` 序键字段 + 实例 `V_PRIM` 无需改；影响 `order` 列表的位置排序键 | **G**（仅重排所属 positioned 兄弟组的局部 `order` 索引区间，**不进 `LAYOUT`、不写几何参数槽**） | `SET_U32=2`（写 `M` 区排序键） | 实证依据：内核 `zIndex` `style_key_mask=0`（`v2.rs:869`）只影响绘制层序；现行 compat 却把 `zIndex` 放 `LAYOUT_PROPS`（`tree.js:616`）导致误标 layout。自动层叠上下文切换（如由 `positioned`/`zIndex:auto` 变数值引起 stacking context 归属变化）若改变分桶结构，升级 `G` 覆盖更大子序列但仍不进 Rust `kernel_step`（除 `position` 也变） |
| `transform` / `translate` / `rotate` / `scale` / `transform-origin` | `V.V_MAT_LINEAR`（16..28）、`V.V_MAT_T`（32..36）或 `T.T_MAT_LINEAR`（64..80）/`T.T_MAT_T_OP`（80..84）的 `C_x,C_y` 分量 | **F**（纯矩阵/平移参数变，盒布局尺寸不变） | `SET_F32` | 按 `C_x/C_y` 预合成公式算好 6 个仿射参数写入；若矩阵非轴对齐，`fill` 本来就不吸附（`renderer.js:3159-3161`），而 IR `V_RECT` 若已在 CPU 写槽时按轴对齐吸附生成，则**当 `axisAligned` 状态翻转时**需按 `V_RECT` 吸附/不吸附规则重算 `V_RECT`（标 **F+局部盒字段重算**，仍非 LAYOUT，因为不跑内核；规范实现上把 `V_RECT` 的吸附重算封装为 transform 字段写入器的固定尾部 6 次浮点 round，不开 layout 队列）。`transform` 在 `TRANSITION_ANIMATABLE`（`tree.js:935`），有过渡时走插值状态机 |
| `visibility` | 实例/伪子槽 `visibleFlag`（`visible` 视图区，或 `V`/`T` flags 中的可见位字段） | **F** | `SET_VISIBLE=5`（写 `target.visible` 视图并累积脏区间，`slots.mjs:197-227`） | 只关自身绘制；子级显式 `visibility:visible` 不受影响（继承扇出规则见 §3.5）。内核 `visibility` 也是 `mask=0`（`v2.rs:869`） |
| `display`（`block/flex/grid/none/inline...` 间切换） | `V_RECT`/局部盒几何字段（经局部布局回写）+ `order` 参与区间 | `none ↔ 非none`：**L\|G**；仅 `flex ↔ block` 等显示类型变且影响子盒排布：**L\|G** | 局部布局回写用 `SET_F32`；可见位用 `SET_VISIBLE` | `display` 在 `LAYOUT_PROPS`（`tree.js:614`）且 Rust `style_key_mask` 含 `display`；纯 `display:none` 子树剪枝 `scene.js:842`。若仅文本子项 span 的 `display:inline↔block` 改变行内排布也归 `L\|G` |
| `width` / `height` / `min-width` / `max-width` / `min-height` / `max-height` | `V_RECT` 右下边界（`+8` 为 `x1`、`+12` 为 `y1`）或 `T_RECT`（`+8,+12`），由布局结果回写；固定盒自绘参数也可直接改右下边界 | **默认 L**（影响盒几何/固有宽求解）；**仅当**改动目标是已定宽封闭容器内不向外传固有宽的内部自绘矩形（如 `ProgressSlot` P2 填充层）才降为 **F** | `SET_F32`（局部布局回写 `V_RECT` 或直写填充边界） | `width/height` 在 `LAYOUT_PROPS`（`tree.js:611`）；注意 `ProgressSlot` P2 降级必须满足 §3.4 父轨道固定与无兄弟推挤条件 |
| `padding-*`（含 `padding` 简写展开四长手） | 内容盒几何（经布局回写 `V_RECT` 或子槽相对偏移）；自绘内盒参数 | **L**（影响内容与盒尺寸；`box-sizing:border-box` 下固定外宽变 padding 仍改内容区与子位置） | `SET_F32` | 编译期简写先展开为四长手（含 `!important` 与源序级联），不直接 patch 简写字符串 |
| `margin-*`（含 `margin` 简写展开） | 布局盒位置/尺寸（`LAYOUT` 回写） | **L**（普通流/ flex/grid item 外边距改变兄弟位置；仅 `position:absolute/fixed` 且 `left/top` 固定时若只改自身偏移也走布局计算包含块偏移 → 仍先标 L 局部） | `SET_F32` | `margin` 简写在运行期已做四长手展开（参见 `tree.js` 级联展开规则），IR 编译期同样展开四长手 |
| `border-*-width`（四长手） | 环内缩 `V.V_INSETS`（96..112）+ 内孔圆角 `V.V_HR*`（112..144）+ 子实例拆分数（四边异宽拆分时）+ 内容盒内缩（布局） | 影响内容盒宽度/位置 → **L\|G**（border-box 固定外宽时只改内孔与内容内边距：内容区宽变仍 L）；纯装饰外环不改内容尺寸（如 outline 类）→ **G\|F** | `SET_F32` 写 `V_INSETS`/`V_HR*`；子实例数变时 `GEOM` 队列重写槽位区间 | `border*Width` 在 `LAYOUT_PROPS`（`tree.js:640`），不得把 border-width 当纯 paint 直写而漏掉内容盒偏移 |
| `border-*-color` / `border-color` | 单色环 `V.V_COLOR`（48..64）或四边异色拆出的对应边子实例 `V.V_COLOR` | **F** | `SET_F32` | 四边异色子实例在编译期已按原 `border` 分支顺序（scissor 环 `renderer.js:3317-3368` 或梯形/分段 `3372-3415`）拆好并映射各自子槽偏移；颜色在 `TRANSITION_ANIMATABLE`（`tree.js:937`）注意过渡插值 |
| `border-style` / 虚线实线切换 | `primMode`（`V_PRIM_PARAM` @44）/ 虚线参数行 `paramRow`（@156）与 `V_AUX0` 虚线参数 | 同拓扑仅换 dash 参数 → **F**；实线环 ↔ 多 dash 子实例拆分导致实例数变 → **G**（若 border 宽同时影响布局另加 L） | `SET_F32` | `insetFill` 的 `dash` uniform 分支（`renderer.js:3925-3932`）与逐段 `fill` 分支（`:3352-3411`）不能混画；虚线覆盖算法不同（`dashCoverage` 周长弧长 vs 逐像素 coverage）须按对应原 `style` 类型选 shader 分支，见 `03` |
| `border-radius`（四角半径/简写） | `V.V_R01`（64..80）、`V.V_R23`（80..96）、`V.V_HR01`（112..128）、`V.V_HR23`（128..144） | **F**（仅改圆角半径参数、不改盒外尺寸与内缩宽度；若 `overflow` 裁剪依赖圆角链则同时通知所属 `clipSetId` 更新 → 裁剪模板局部重建，见 `03` §5） | `SET_F32` | 真圆 50% 特判（`renderer.js:3164-3178`）与内孔圆角 `max(0, r-inset)` 必须同步重算；若 `border-radius` 改变 `clipChain` 数值，仅靠 `clipSetId` 旧模板会漏裁——裁剪数值哈希参与 `clipSetId` intern |
| `background-image`（渐变层 / url 图层、多层列表） | 矢量渐变实例 `primMode=2` 的 `paramRow`（@156）与层参数；或纹理实例 `T.T_RECT`/`T.T_UV_RECT`/`T_PARAM.texLayer` | 参数行/纹理句柄切换（图层数不变）→ **F**；图层数变或 `background-size`/`repeat` tile 数变（未用 shader 内 repeat）→ **G**；不影响布局盒尺寸（背景不影响 CSS 布局）→ **不加 L** | `SET_F32` / `SET_U32` | 多层背景**先写的在上、倒序画**（`renderer.js:5008-5009`），层索引与发射顺序离线固定；url 背景圆角裁剪走片元内圆角裁剪或整数 scissor，**严禁**调 `setClip(新数组)` 打断模板（`03` §5） |
| `background-size` / `background-position` / `background-repeat` | 纹理 UV 矩形 `T.T_UV_RECT`、目标 `T.T_RECT` 或参数纹理内 repeat/offset 行字段 | **F**（在 shader 内做 UV repeat/clamp 与参数寻址时）；逐 tile 提 quad 模式下 tile 数变 → **G** | `SET_F32` | `background-clip` 决定 `paintRect` 与 `paintRadii`（`renderer.js:4997-5002`）：`border-box` 用外圆角、`padding-box`/`content-box` 需相应内缩，编译期按 box 几何预计算写入 `V_RECT`/参数行 |
| `box-shadow`（外阴影，无 blur 或高 blur） | 无 blur 简单偏移/扩展色环：矢量阴影子实例 `V_RECT`/`V_COLOR`/`V_R*` 字段；高 blur 外阴影：阴影参数 key → 缓存纹理句柄 `T.T_PARAM.texLayer` + `T.T_RECT` | 改色/改偏移且形状尺寸半径不变 → **F**；改 `blur/spread` 或偏移导致缓存 key 变、需重烘阴影小纹理 → **G\|F**（离屏阴影子任务，不进主 LAYOUT；阴影本身不影响 CSS 布局） | `SET_F32`（参数）/ 纹理句柄写 | 阴影列表倒序画（`renderer.js:4989-4993`）；**严禁**用 `/(-?\d+(?:\.\d+)?)/g` 从整条 `boxShadow` 抓数字算外扩 margin（现行 `scene.js:4134-4136` 把 `rgba(255,...)` 的 255 抓成 margin=263 的 bug，见 `03` §1）；缓存 key 只取 `ox,oy,spread,blur,radii` 数值字段（对齐 `drawShadow` `localKey` `renderer.js:4028-4029` 但用结构化整数/f32 元组而非长串拼接） |
| `box-shadow`（inset） | `V` 环字段（`spread>0` 走 `insetFill` 模式）或 inset 阴影子层参数 | 参数值变 → **F**；切换 inset 渲染路径（`spread<=0,blur==0` FBO 擦除 vs 环）→ **G\|F** | `SET_F32` | 【代码实证】现行 inset 限制须如实知晓：`spread>0` 只画 `insetFill` 环且 `insets` 分支用 `(left-right)/2` 覆盖 `holeOffset`（`renderer.js:3923,5065-5075`）；`spread<=0 && blur>0` **直接跳过不画**（`renderer.js:5028`）；`spread<=0 && blur==0` 走 `targetA` FBO 擦除合成（`:5029-5063`）。IR 首版与旧管线对拍时保留这些基线路径边界；若要对 Chrome 原版补齐 blur inset 或 ox/oy，列为独立像素增强实验，不与重构混过 |
| `font-size` / `font-family` / `font-weight` / `font-style` / `line-height` / `letter-spacing` / `word-spacing` / `font-variant-numeric` / `font-feature-settings` / `font-kerning` / `text-transform` | 布局样式 ID（`M` 区 `layoutStyleId`）+ `fontKeyId` 槽字段 + `TextSlot` advance/字距参数；绘制 `font`/`spacing` 键字段 | **L\|G**（改变字宽/换行/行高与 glyph 数或 UV）；若容器几何全固定且字形位置已由字宽表重算 → 仍影响行盒高/基线时保留 **L**（除非固定行高固定槽内仅换同宽字形且行高不变经证明，才可降 `G\|F`） | `SET_U32`（写 `M` 区 `fontKeyId`/`styleId`）+ `SET_F32`（参数） | `LAYOUT_PROPS` 文字组（`tree.js:623-628`）均影响布局；`wordSpacing`/`fontStretch` 必须随 IR 90 字段样式表送入布局（不沿用漏键的 84 `STYLE_KEYS`）。CSS 编译器 `IGNORED`（38 项，`properties.js:82-92`）丢弃了 `fontVariant`（`:86`）与 `fontStretch`（`:87`）字符串属性——IR 若要支持 Chrome 的 `font-stretch`/`font-variant` 简写效果，须在离线编译期从原始 CSS 声明提取展开而非读被忽略的 computed 字段；首版未展开前标为与基线一致的已知差异 |
| `text-align` / `white-space` / `text-indent` / `vertical-align` / `direction` / `word-break` / `overflow-wrap` / `text-overflow` | 文本布局参数与 `layoutStyleId` 槽字段；几何回写 `V_RECT`/glyph slice | **L\|G**（`text-align` 只改行内 x 对齐时若行盒已固定，可只改 glyph 笔位偏移——但 `text-align` 在内核 `style_key_mask` 属 `STYLE_TEXT`（`v2.rs:853`）影响行断行/位置，首版保守标 **L\|G**，G0 固定容器局部重算或 L2 局部内核） | `SET_U32` / `SET_F32` | `text-indent` 影响固有宽（PR #259 修复，见架构账本），不可归 `F`；`text-align` 在内核属 `STYLE_TEXT` 而纯居中固定宽文本可用 G0 槽内笔位平移优化（作为 M2 优化，M1 先保守 L2） |
| `overflow` / `overflow-x` / `overflow-y`（裁剪与滚动容器） | 裁剪链数值记录（`clipSet` 元素，含 `rect/radii/world`）+ 滚动偏移字段 + 局部 `clipSetId` 字段 | **L\|G**（`overflow` 在 `LEGACY_LAYOUT_PROPS`/`LAYOUT_PROPS` `tree.js:616,638`，影响滚动容器与内尺寸/布局可见性）；纯滚动 `scrollTop` 偏移本身只改 `clip` 平移与实例矩阵偏移 → **F**（不进 layout，`SCROLL-PAINT-1` 已有基线实证） | `SET_F32`（平移/clip rect 字段）+ 裁剪模板 intern | `clipChain` 存的是**祖先**裁剪链（`scene.js:901-904,938`），本元素 `ownClip` 只传给子级；内建纹理/矩形裁剪更新按 `03` §5 规则重算 `clipSetId` |
| `position` / `top` / `left` / `right` / `bottom` / `inset` / `float` / `clear` / `flex-*` / `grid-*` / `gap` / `order`（flex item 序）/ `align-*` / `justify-*` / `box-sizing` / `aspect-ratio` | 布局盒 `V_RECT` 回写字段 + `positioned` 分桶标志（影响 `scene.js:4405-4407` 两桶归属）+ `fixedGroup` 归属元数据（`M` 区） | **L\|G**（`position`/`flex`/`grid` 布局类改变排布与两桶分桶；分桶改变使 `order` 序列重排归 G，盒求解归 L） | `SET_F32`（回写）/ `SET_U32`（分桶元数据） | `position`/`left` 等在 `LAYOUT_PROPS`（`tree.js:614,637`）与 `v2.rs:854-867` 布局掩码内；`fixedGroup` 分组规则参照 `scene.js:928-931`（`position:fixed` 或 `absolute + transform≠none + 元素子节点≥2` 自成组——IR 无段 FBO 后 `fixedGroup` 不再切 FBO 段，但仍可用于滚动包含块/合成层优化分组，不影响绘制正确性） |
| `filter`（`grayscale`/`brightness` 等颜色矩阵类、`opacity()`；多子树 filter） | 单叶纹理/矢量：批 B `T_PARAM.filterParamRow`（@100）参数行索引 + 片元矩阵参数（存参数纹理行）；多子树 `filter`：效果 pass 岛参数 | 单叶颜色矩阵参数变 → **F**（片元内直算，不开 FBO，见 `03` §9）；多子树 `filter` 参数变 → **F**（改 pass 岛合成参数）；`clip-path` 边数/形状拓扑变 → **G\|F**（效果岛参数变） | `SET_F32` | 【代码实证】现行 `filter` 只支持颜色矩阵函数与 `opacity()`（最多 `FILTER_MAX_OPS = 8` 个矩阵步骤，`renderer.js:1540,1665-1668`），`blur()`/`drop-shadow()`/`url()` 明确列入 `unsupported` 不画（`renderer.js:1629,1661-1663`）！而皇战大量图片用 `drop-shadow`（`game.css:477,1065,1229` 等 9 处）。IR 若要对齐 Chrome 原版，必须把 `drop-shadow` 缺口列为目标差异并做 pass 岛实现或如实报告（见 `08`），不能声称现行 typora 已画出卡图投影 |
| `backdrop-filter`（`blur(...)`） | backdrop pass 岛参数：`radius/sigma`、元素裁剪框、快照 `bgEpoch` 引用、`u_uvClamp` 窗口 UV | 参数（`blur` 半径）变 → **F**（更新岛参数，局部重模糊）；无布局影响 → 不进 L | `SET_F32` | `backdrop-filter` 是非结合屏障，岛参数写入与绘制顺序绑定 `03` §7；`backdropFilter` 值本身不影响布局盒 |
| `clip-path` | 自身 clip-path 参数行（进效果岛或内建裁剪原语） | 几何参数变 → **G\|F**（若改外裁剪集则触发相关裁剪模板更新；不影响元素自身布局盒宽高 → 不加 L，除非 `collect` 把 `clipPathOnly` 加进了 `next` 祖先链——它只裁子级绘制不改盒布局，`scene.js:898-904`） | `SET_F32` | 现行 `clipChain` 链内只展开 overflow 圆角框与 `inset()` 类形状，祖先 `circle/polygon` 经 `clipPathOnly`/`EFFECT` 路径处理（见 `03` §5 核实边界），IR 须按所用裁剪路径如实对拍 |
| CSS 自定义属性 `--*` | 不直接对应单一固定绘制字段；经 §6 反向索引扇出到消费属性的字段偏移或 `statePatch` | 由目标消费字段决定（`--p`→**F**，`--rarity`→**F**（离散预编色）或局部声明重算，`--accent`→**F**（4 主题预编 patch）或局部重算；只有消费值落在 `LAYOUT_PROPS`（如 `--w` 用于 `width`）才升级 **L**） | `SET_F32` / `APPLY_STATE_PATCH=4` | 编译期必须建立「`--name` → 消费属性 → 字段偏移 + 是否 `LAYOUT_PROPS`」三级反向表；禁止遇到 `--*` 写入就调用 `invalidateComputed()` 递归清子树（现行 `Style` Proxy `tree.js:1029-1030` 对 `--p` 也执行 `invalidateComputed()`） |

补充通用防线（IR 所有属性写入共享）：

1. **统一同值短路**：所有写入入口（`style.x`/`setProperty`/`setAttribute`/`dataset`/`className`/`classList`/`src`/`textContent`/`hidden`）先做终值同值比较；同值直接返回，绝不产生 `dirtyRanges`、绝不递增 `imageEpoch` 或重发 `load`。这补齐现行只做了 `Style`/`textContent`/`classList.toggle` 三处（`tree.js:1005-1016,4344-4348,900`）而漏了 `setAttribute`（`:4728`）、`src`（`:4025`）、`className=`（`:913`）的缺口。
2. **脏度按解析后真实影响计算，不按类名猜测**：废除 IR 路径上的全局 `LAYOUT_CLASSES` 机制。class 变化先查离线「类名 → 选择器 → 受影响属性 → 模板内字段偏移」反向索引；只有解析后实际受影响的属性落在 `LAYOUT_PROPS`（且不是 `zIndex` 这类内核 `mask=0` 键）时才把对应字段判为 `LAYOUT`。例如 `is-selected` 在皇战手牌上影响 `transform`/`border-color`/`box-shadow`/`z-index`/`::before` 激活与 `opacity`（非布局几何），其中 `z-index` 只重排局部 `order`（`G`），`transform` 改矩阵字段（`F`），只有 `.card` 本身因 `width`/`position` 未变而**不需要任何 `LAYOUT`**（与现行 `LAYOUT_CLASSES` 见 `is-selected` 必标 layout 形成对照）。
3. **transition / keyframes 分离处理**：【代码实证】9 款 CSS 有 **65 个 `@keyframes`**（排除 `sound-test.css` 后 65；`@keyframes` 在 `compile.js:429-433` 只作元数据保存）。离线关键帧统计（前序审计口径）帧内 `transform`（109 次）与 `opacity`（101 次）占绝对主导、`width`/`height` 关键帧属性为 **0**——由于该逐属性计数来自前序报告抽样统计，本规范标【估算/推断】并给出编译期自检规则：IR 离线编译器对所有 `animation-*`/`transition-*` 规则解析关键帧属性集合，凡关键帧只含 `transform`/`opacity`（及非 `LAYOUT_PROPS` 的颜色类字段）一律编译成**槽位时间轴插值器**直接写 `V_MAT`/`opacity`/颜色字段（`FIELD`，0 layout、0 级联）；凡出现 `LAYOUT_PROPS` 内关键帧属性或不可静态解析的 `var()` 关键帧值则标 `LAYOUT` 或 L2 回退。9 处 `void el.offsetWidth` 重启动画模式（如 `games/boxhead/ui/hud.js:49`、`games/clash-royale/src/main.ts:714`）依赖「remove class → 同步强制 flush → add class」立即完成样式与动画状态提交，DOM 桥必须在几何读时 flush 并重启对应槽位时间轴，不能被同帧写合并吞掉（见 `05`）。

### 5.4 属性映射的验收、像素等价风险与 M1 最小实验

- **验收指标**：① `SEC_PROP_MAP` 覆盖 90 个 wire `STYLE_FIELD_KEYS`（`lk2-patch.mjs` 实测长度 90）与绘制专用属性的全集映射或显式 `LAYOUT`/`L3` 标记，0 个「未定义属性静默忽略」；② 改 `color`（非 layout 类）、`transform` 平移、`opacity`（单叶或组值参数）时 `kernel_step` = 0、实例几何拓扑重建次数 = 0、仅产生合并后的少量 `bufferSubData` 字节区间（字段写区间总字节数远小于整批 VBO 字节数）；③ 纯 `opacity`/`visibility`/`zIndex` 变化在 IR L1 下 `kernel_step = 0`（对比现行 `SetStyle` 路径）；④ 所有属性写入同值时 `dirtyRanges.length = 0`。
- **像素等价风险点**：① 把 `opacity<1` 组直接乘到每个子图元 alpha（重叠处发亮/偏暗）；② `V_COLOR` 误存预乘 rgb 却仍配 `SRC_ALPHA` blend 导致颜色被乘两次 alpha（`srcA²` 偏暗），或反之类；③ `border-width`/`box-sizing` 只改外环不改内容内缩造成文字位置偏；④ 84 键 `STYLE_KEYS` 漏 `wordSpacing`/`fontStretch` 被照抄进 IR 布局键；⑤ `fontVariant`/`fontStretch` 在 `IGNORED` 中被丢导致字体表现与 Chrome 不同；⑥ 滤镜 `drop-shadow` 现状缺失若与 Chrome 对拍出现无投影差——必须明确区分「对旧 typora 同引擎门」与「对 Chrome 原版门」。
- **M1 最小验证实验**：建一张覆盖上述全部映射分支的「属性矩阵板」（含背景色、4 种边框组合（等宽同色/同宽异色不等宽圆角/四边异色/虚线）、圆角、transform 旋转+缩放+origin、opacity 父子嵌套、zIndex 兄弟换序、visibility 父子覆盖、`word-spacing`/`letter-spacing` 文本、`filter: grayscale+brightness` 单图）：逐项写入属性与同值重写各 100 次，采集 `kernel_step` 次数、实例缓冲上传字节数、VBO 重写区间数；停稳态在 `DPR=1/2` 下分别跑 IR vs 旧管线同引擎对拍（`delta>4=0/maxDelta≤2`）与 IR vs Chrome 原版 golden 对拍（paint/inkMass/blob 判据、`inkMassMax=0.15`、盒 ≤0.5px），任何失败项输出字段级 diff 定位到具体属性行。

## 6. CSS 变量反向索引表（精确扇出，禁止全树失效）

### 6.1 反向索引的数据结构与三级扇出模型

反向索引回答的问题是：「变量 `--name` 在作用域 `S` 内变成值 `V` 后，**哪些实例的哪些字节偏移**要改成什么值，以及脏级是什么」。

离线编译产物 `SEC_VAR_INDEX` 分三张表（全部整数索引，运行期零字符串拼接）：

1. **变量名 intern 表**：`varNameStrIdx`（u32，指向 `SEC_STRINGS` UTF-16 字符串池）。变量名大小写敏感（`tree.js:605-607` 对 `--*` 不做驼峰化），查找输入串必须先按原名精确匹配，禁止转 camelCase。
2. **作用域变量定义表（正向作用域解析用）**：`(scopeTemplateId, varNameId) → { defaultValueStrIdx, definedInSubtreeMask, valueTypeKind }`。变量定义作用域遵循 `variablesFor`（`tree.js:2260-2285`）：元素级规则 `rule.vars` 与内联 `--*` 覆盖父继承 `_vars`；若本模板内部某节点定义了 `--name`，则从该节点向下的子树对该变量形成**遮蔽**，外部（含 `:root`）写 `--name` 不影响被内部定义遮蔽的子树分支。运行期维护「变量作用域版本表」：每个实例槽记录其生效的变量环境引用或 `varScopeEpoch` 整数，只有对应作用域层发生变化才重估（不重拼 `variablesFor` 对象）。
3. **消费点扇出表（反向索引主体）**：对每个 `varNameId`，列出**所有消费 `var(--name)` 的规则声明记录**：
   - `consumerRuleId`（u32，预编译规则条目 ID）
   - `targetPropertyKind`（u16，目标 CSS 属性枚举，如 `transform`/`borderColor`/`color`/`backgroundImage`/`width`）
   - `consumerPseudo`（u8：`0` 普通元素、`1` `::before`、`2` `::after`）——伪元素消费点（`--p`）在这里显式指向**内建绘制子槽**字段偏移，不占 DOM
   - `fieldByteOffset` / `fieldStride`（u32，相对目标实例字段块的字节偏移与元素跨度）
   - `fanoutKind`（u16）：`0` = 直接数值公式（如 `scaleX` 数值代入线性表达式 `a*v+b`）；`1` = 离散查表 `statePatch`（预编离散值到字段补丁表）；`2` = 参数纹理行号替换（复杂渐变/`color-mix` 预编参数行 ID 写 `paramRow` 字段）；`3` = 局部声明重算（非预编任意值时，只重算这一条 `consumerRuleId` 的该声明并用同一级联优先级合并到目标属性）
   - `priorityGuard`（u16/u32，级联覆盖守卫：记录本消费声明的属性在目标属性上的竞争规则优先级与 `important` 标志；当更高优先级规则当前激活时，本扇出项**不得覆盖**目标字段！）
   - `dirtyClass`（u8：`L`/`G`/`F` 编码）与 `targetSubSelectorKey`（u32，用于在模板内定位消费该变量的具体子槽/宿主匹配谓词）

**运行期查表算法（复杂度 `O(受影响扇出项数)`，严禁全树扫描）**：

- DOM 桥收到 `el.style.setProperty('--x', v)`（或 IR 内部主题 API）时：① 同值比较（字符串终值规范化后比较），同值立即返回；② 若 `el` 不是当前激活的变量定义源（例如 `--x` 在非匹配选择器元素上写但 CSS 里该变量从祖先继承，内联写本来就覆盖自身作用域）则按正常 DOM 作用域规则处理，先确定**变量值实际发生变化的作用域节点集合**（通常 1 个节点）；③ 在变量依赖图中找到该节点到最近「内部重定义 `--x` 的子孙边界」的**受影响作用域子树集合**；④ 对每个受影响子树，用模板头预存的「本模板是否消费 `varNameId` 且未被内部 `definedVarIds` 遮蔽」位图做 O(1) 过滤；⑤ 命中模板后，用实例绑定表查到该模板实例的子槽偏移基址，遍历该 `varNameId` 的扇出项，先评估 `priorityGuard`（级联优先级守卫）与选择器匹配谓词，再按 `fanoutKind` 执行字段写、`statePatch` 或局部声明重算，合并 `dirtyRanges`。
- **为什么这比现行机制快且稳**：现行 `Style` 写 `--p` 也会走 `noteInlineCssVarUsage` → `markDirty` → `invalidateComputed()`（`tree.js:1027-1030`），递归置空整棵子树 `_computed`；而 `--p` 全 CSS 只有一个消费点。反向索引把「改 1 个变量 → 清整棵子树样式缓存 + 下帧重匹配」压缩为「写 1 个实例 `scaleX` float」。

### 6.2 三个指定实证案例的精确扇出表【代码实证】

#### 案例 A：`--p` → `i::after` `scaleX` 字段直写（单消费点、伪元素槽直驱）

【代码实证】皇战生产 CSS（`ui/game.css`）中 `var(--p` 引用精确统计：**全表仅 1 处**，位于 `transform` 属性 1 条声明、唯一选择器 `.elixir-bar i::after`：

- 消费规则：`games/clash-royale/ui/game.css:685-693` `.elixir-bar i::after { content: ""; position: absolute; inset: 0; background: linear-gradient(...); transform-origin: left; transform: scaleX(var(--p, 0)); transition: transform .08s linear; box-shadow: ... }`。
- 样式表内 `--p` 定义数为 **0**：它完全靠 JS `seg.style.setProperty('--p', String(p))`（`games/clash-royale/src/main.ts:602`）写入 `<i>`，继承给伪元素 `::after`（自定义属性可继承），且 `var(--p, 0)` 的兜底值 `0` 不能离线折叠（`compile.js:398-400` 注释明确记录这个事故：若编译期折叠为 0，运行期写 `--p` 永远看不到）。`compiled.json` 的 `dynamicVariables` 只收 `:root` 默认值（`compile.js:652`），所以 `--p` 也不在根默认值表里，但 `compile.js:401-405` 的 `referenced` 正则确保它仍进 `dynamic` 运行时求值集。
- IR 反向索引条目（离线静态写入）：

| 字段 | 值 | 说明 |
|---|---|---|
| `varNameId` | `--p` 在 `SEC_STRINGS` 的 ID | 精确原名匹配 |
| 模板/槽定位 | 圣水条段组件模板（含 `i::after` 内建伪绘制子槽 `builtinPseudoAfter`） | 10 段 `<i>` 各自实例绑定自己的伪子槽实例字段偏移；宿主 `<i>` 自定义属性 `--p` 存实例覆盖值表（只作 DOM `getPropertyValue('--p')` 读回，不进级联） |
| 扇出公式（`fanoutKind=0`） | `scaleX = clamp01(rawVarValue)`（`scaleX(var(--p, 0))` 直接代入，`--p` 解析失败/无定义时取兜底 `0`） | 写伪子槽 `V` 实例仿射矩阵的 X 缩放分量：因 `transform-origin: left`（`game.css:690`），对局部盒 `x0` 原点做水平缩放 `M` 的 `m0` 乘 `scaleX`、保持 `C_x` 左边缘不动（按 `C_x/C_y` 公式把 `m0` 缩放与 origin 合成写进 `V_MAT_LINEAR` 与 `V_MAT_T`） |
| 脏级 / opcode | `FIELD`（`SET_F32=1`，写 1 个 `scaleX` 相关矩阵字段；若矩阵只有水平缩放分量则写 1 个 float） | 0 级联、0 `_computed` 失效、0 `kernel_step` |
| 过渡参数 | `transition: transform .08s linear`（`game.css:692`） | 由 §3.4 `ProgressSlot` P1 过渡状态机执行 80ms linear 插值；`prefers-reduced-motion: reduce` 媒体条件下检查样式表是否有 reduced-motion 规则覆盖该 transition（离线闭包自动判定） |

【代码实证】圣水每帧写 10 次 `--p` 但通常 9 段值恒为 0 或 1：现行 `Style` Proxy 已用同值短路挡掉这 9 次（`tree.js:1005-1016` 注释直接引用皇战「每帧多出 9 个源 / 18 个 item 的重收」），剩下的 1 段连续浮点变化在 IR 里被压成 1 次 `scaleX` 字段浮点写 + 小脏区间（有 `.08s` 过渡时由时间轴推进该 float）。因此 IR 的额外收益不在「再挡 9 次同值写」（基线已挡），而在**消掉那 1 段真变化的 `invalidateComputed`、伪元素样式重算、text/场景样式缓存失效与 `paint` 整链扫描**，并免掉 `querySelectorAll('#elixir-bar i')` 若被桥接缓存后的重复选择器匹配（DOM 桥查询优化见 `05`）。

#### 案例 B：`--rarity` → 多属性扇出（4 类属性、6 处声明、带优先级守卫与 `color-mix`/渐变参数行）

【代码实证】皇战 `ui/game.css` 中 `var(--rarity` 共 **6 处引用（6 条声明）**，涉及 **4 个选择器、4 类 CSS 属性**：

| 选择器与行号 | 原声明 | 扇出目标属性 | 预编扇出方式（离散 `--rarity` 色值） | 优先级守卫（`priorityGuard`） |
|---|---|---|---|---|
| `.card`（`games/clash-royale/ui/game.css:435`） | `border: 2px solid color-mix(in srgb, var(--rarity) 72%, #0b111a)` | `border-color`（四边同色） | 离线对全部离散 `--rarity` 值用与运行时同一 `color-mix` 解析函数预计算 sRGB RGBA → 写 `V.V_COLOR`（或对应边框子实例 `V_COLOR`） | **有守卫**：`.card.is-selected { border-color: var(--gold-hi) }`（`game.css:508`）与 `:hover` 等更高优先级 `border-color` 激活时不写此字段（由预编级联优先级表判定）；`border` 宽度 `2px` 不变只写色（`F`） |
| `.card`（`game.css:437`） | `background: radial-gradient(circle at 50% 36%, color-mix(in srgb, var(--rarity) 24%, transparent), transparent 66%), linear-gradient(...)`（完整多背景声明 `:436-438`） | `background-image` 第 1 层 radial-gradient 的 stop 颜色 | 渐变参数放参数数据纹理静态行区：为每个离散 `--rarity` 色值离线预烘对应的完整多层背景参数行（含第 1 层 color-mix 色与第 2 层固定 linear-gradient），`statePatch` 只改实例的 `paramRow`（`@156`）或对应参数区行索引字段（`F`），运行期**不做 `color-mix` 解析、不重传 stops uniform** | 若后续更高优先级规则整体覆盖 `background`/`background-image`（如 `.card.is-disabled .cost` 是子元素不影响本卡壳；若卡壳自身有覆盖类则按离线规则表判）则跳过 |
| `.card:hover`（`game.css:451`） | `box-shadow: 0 12px 26px rgba(0,0,0,.5), 0 0 0 1px var(--rarity)` | `box-shadow` 第 2 层 1px 环色 | 离散色对应预编阴影层色 RGBA（无 blur 1px 环走矢量环子实例 `V_COLOR` `F`）或预编阴影缓存纹理句柄 `T_PARAM.texLayer`（若走高 blur/缓存路径） | `.card:hover` 伪状态未激活时该扇出项处于非激活态，切 `rarity` 只更新 `:hover` 状态的预编 patch 槽，不把 hover 阴影提前画到非 hover 态（关键！扇出表项必须携带 `activeWhenSelector` 条件） |
| `.card .rarity`（`game.css:499`） | `color: var(--rarity)` | 子槽 `.rarity` 文本色（后代槽） | 写 `.rarity` 子 `TextSlot` 的颜色字段或预编文字样式变体 ID（`F`；若位图 cell 按色烘存则选对应色 cell 键 → UV 偏移，见 `03` 批 B） | 后代选择器上下文：`.card .rarity` 命中条件离线校验；若 `.slot-card .rarity{display:none}` 隐藏该子槽，字段仍可更新但绘制不激活（不可见更新无像素副作用） |
| `.mini-card`（`game.css:1060`、`:1062`） | `border: 1px solid color-mix(in srgb, var(--rarity) 78%, #0b111a)`（`:1060`）；`background: radial-gradient(... color-mix(in srgb, var(--rarity) 26%, transparent) ...)`（`:1062`） | 迷你卡 `border-color` 与 radial-gradient 参数 | 同理按 `.mini-card` 模板预编离散 `--rarity` 字段 patch 与 `paramRow` 行号 | 仅匹配 `.mini-card` 类模板的实例执行这两行扇出；普通 `.card` 模板不执行 |

【代码实证】`--rarity` 的离散值集合在样式表中有明确定义（`game.css:428,504-506,1055`）：去重后 **4 个离散色值**——`#7fa8c9`（默认，`:428`）、`#8cb4d4`（`.rarity-common`，`:504` 与 `.mini-card` 默认 `:1055`）、`#f2a33c`（`.rarity-rare`，`:505`）、`#b05cff`（`.rarity-epic`，`:506`）；此外源码存在 JS 内联写 `--rarity`（如隐藏标题预览 `games/clash-royale/src/main.ts:210` `slot.style.setProperty('--rarity', RARITY_COLOR[card.rarity])`，其中 `RARITY_COLOR` 若与上面 4 色同源则全部落在同一离散色集合，离线编译器直接从 `RARITY_COLOR` 常量表核对）。规则：

- 当写入值 ∈ 离散色值集合（4 色）→ 走 `fanoutKind=1/2` 预编 `statePatch` 与预烘 `paramRow` 行号，**纯字段写 `FIELD`**，一次稀有度切换把边框色、渐变参数行、`hover` 环色（按 hover 激活态）、`.rarity` 文字色同时精确写到位，且只写给当前激活条件与 `priorityGuard` 允许的实例字段。
- 当写入值为集合外的任意 CSS 颜色串（如用户自定义颜色）→ 走 `fanoutKind=3` **局部声明重算**：只对上面 6 条消费声明逐条做运行时 `var()` 替换与 `color-mix`/颜色解析（仅这 ≤6 条声明，不重跑整棵子树候选规则），再按级联优先级与 `priorityGuard` 更新对应实例字段；若颜色变化间接影响布局（本例 4 类属性均非 `LAYOUT_PROPS` 布局属性，`box-shadow`/`color`/`background`/`border-color` 不改几何）则仍保持 `FIELD`（注意 `color-mix` 结果若被用于 `width` 等其他属性才升 `LAYOUT`，由 `dirtyClass` 列声明）。

#### 案例 C：`:root --accent` → 精确扇出（羊切关卡全局变量，禁止全树失效）

【代码实证】羊在 `applyTheme()` 往 `document.documentElement`（即 `:root`）写两个变量（`games/sheep-sheep/src/main.ts:45-48`）：`--accent = theme.accent` 与 `--accent-soft = theme.accentSoft`。`theme` 来自 `LEVELS[selectedLevel].theme`（`main.ts:43,46`），而 `LEVELS` 的 4 个关卡分别绑定 `THEMES.meadow / forest / volcano / snow`（`games/sheep-sheep/src/config.ts:97,102,107,112`），对应 4 组离散 `accent`/`accentSoft` 色值（`config.ts:53,60,67,74`，如 meadow `#a6e15c` 与 CSS `:root` 默认 `--accent` 相同、`forest #66dcae`、`volcano #ff9d5c`、`snow #8dd6ff`）。

`var(--accent)` 与 `var(--accent-soft)` 在 `games/sheep-sheep/styles.css` 的消费规模（脚本复算）：

| 变量 | `var()` 引用数（= 含该引用的声明数） | 涉及选择器数 | 按属性分布 | 定义与使用行号例证 |
|---|---:|---:|---|---|
| `--accent` | **26** | **20 个不同选择器** | `color` **9**、`background` **8**（含纯背景色与 `linear-gradient` 内 stop，如 `:64`、`:171`）、`border-color` **4**、`box-shadow` **3**、`border` **2** | 默认定义 `styles.css:3` `--accent: #a6e15c`；消费例：`:42`（`color`）、`:64`（渐变 stop）、`:68` `.btn.secondary`（`background: var(--accent-soft); border-color: var(--accent); color: var(--accent)` 一条规则内 3 个变量声明扇出）、`:104`、`:108`、`:117`（`.level-card.active` `border-color`/`background`/`box-shadow` 多处消费）、`:121`、`:144`（`background` + `box-shadow`）、`:154`（`color`+`border-color`）、`:171`、`:189`、`:193` 等（共 22 个含消费代码行，因部分行多条声明合计 26 处） |
| `--accent-soft` | **2** | **2 个选择器** | `background` **2**（`.btn.secondary`、`.level-card.active`） | 默认定义 `styles.css:4` `--accent-soft: rgba(166,225,92,.18)`；消费 `:68`、`:117` |

【代码实证】`var(--accent)` 只改颜色、渐变 stop、边框色与阴影色——对照 `LAYOUT_PROPS`（`tree.js:620-642`）这 5 类目标属性**均不在布局属性集内**（`border` 简写在展开后只有 `border-width` 是布局键，而 `:435`/羊侧 `border` 若含宽度过先看声明原文：羊 `border` 2 处声明需核对具体值——其中 `border: 2px solid var(--accent)` 这类声明宽度是常量 `2px` 不随 `--accent` 变，只有 `border-color` 部分消费 `var(--accent)`，因此 `--accent` 变化只改变颜色分量，宽度分量不变 → 不触发 `LAYOUT`！规范要求编译期对 `border`/`background`/`box-shadow` 简写做**分量级解构**，只有含 `var(--name)` 的那个分量被标为扇出目标，简写中的固定宽度/尺寸分量不标脏）。

IR 对 `:root` 变量的精确扇出规则：

1. **离散主题值走预编扇出补丁**：4 套 `THEMES`（及任何在离线源码常量表中能证明的固定主题集合）对应的 `--accent` 与 `--accent-soft` 组合，离线用运行时同一颜色/渐变解析函数生成 **4 份「`:root` 主题扇出 patch 集」**（每份包含按模板/选择器分组的字段写列表与预烘渐变参数行 `paramRow` 表）。切关卡写 `--accent` 时若新值对匹配 4 主题之一 → 直接按反向索引定位当前**已挂载且 DOM 可见或激活态需要的组件实例**，批量应用对应子集 patch（`APPLY_STATE_PATCH` 或分组 `SET_F32` 流），**只写 20 个选择器真正命中的实例的目标字段，不碰其余实例，不清任何 `_computed` 引用，不跑全树级联**。不可见（`display:none`）屏幕的实例可只记录「主题版本号 + 目标 `themeIndex`」并标懒同步位，待其变为可见时先补齐主题 patch 再绘制（保证切屏瞬间像素正确，同时省掉隐藏页实例的现场字段写）。
2. **任意非离散新色值走局部扇出重算**：若运行期写入不在 4 套离散主题内的任意颜色 → 走 `fanoutKind=3`：只对反向索引表列出的 **28 处消费声明（26 处 `--accent` + 2 处 `--accent-soft`）** 做局部 `var()` 替换与颜色/渐变解析，生成字段值或临时参数纹理行，再只写匹配这 20 个选择器的实例字段。全程复杂度 **O(消费声明数 × 匹配实例数)**（实测规模上界约 20 个选择器族，而非全 DOM 节点数），**严禁**拼全树签名、严禁全树 `invalidateComputed`。
3. **遮蔽与局部覆盖优先**：若某组件内部或元素内联自己定义了 `--accent`（如 `:root` 写 `--accent` 但子组件规则有自己的 `rule.vars['--accent']`），则该子组件整棵子树被内部定义遮蔽，反向索引查 `definedVarIds` 后直接跳过——与 `variablesFor` 中内联与规则 vars 覆盖父 `_vars`（`tree.js:2276-2282`）语义一致。

### 6.3 变量反向索引的验收、风险与 M1 最小实验

- **验收指标**：① `--p` 真值变更的单帧级联规则匹配次数 = 0、`_computed` 失效节点数 = 0、实例字段写入仅限该段伪子槽的 `scaleX` 矩阵字段（≤2 个 f32），单槽 JS ≤0.05ms（与 `ProgressSlot` 合并计）；② `--rarity` 在 4 个离散色间切换时与全量 `resolveComputedStyle` 展开后的消费属性值（含 `color-mix` 计算结果与 `border-color` 优先级覆盖结果）100% 相等；③ `:root --accent` 切换时无关组件（不在 20 个选择器内的实例）实例字段写入字节数 = **0**，全树 `_computed` 对象引用保持率 = **100%**；④ 含 `+`/`~` 等未支持联动或内部遮蔽边界误判导致的差异 = 0。
- **像素等价风险点**：① `var()` 嵌套依赖（`--a` 值是 `var(--b)`）只索引了第一层 `--b` 漏了 `--a` → 闭包与反向索引都必须在离线做变量引用传递闭包展开；② 简写属性解构错误（把 `border: 2px solid var(--c)` 当整条覆盖导致宽度被重置）；③ `priorityGuard` 遗漏 `!important` 或媒体变体优先级，切 `--rarity` 覆盖了 `.is-selected` 金边；④ `:hover` 未激活时把 hover 专属阴影/颜色扇出写进常驻字段；⑤ 渐变参数行索引写错导致采样到相邻渐变行；⑥ `getPropertyValue('--p')` 读回：槽位直写绘制字段后若游戏 JS 读回 `style.getPropertyValue('--p')`，DOM 桥必须同时保留内联原始写入串（存在 `MetaU32`/内联字符串表），不能只改绘制字段让 DOM 读回旧值（行为等价与像素等价同等重要）。
- **M1 最小验证实验**：在 M1 场景②（对战 HUD）挂载 10 段圣水条 `--p`（含每帧 10 次写入其中 9 次同值），同时挂载 6 张不同 `rarity` 卡牌与若干羊主题样式面板：a) 连续 120 帧写 `--p`，用包装计数断言 `kernel_step=0`、canvas `measureText=0`、无 `resolveComputedStyle` 调用，且 `--p` 中点过渡采样与 Chrome golden 区域色/inkMass 判据一致；b) 对 4 个离散 `--rarity` 与第 5 个集合外任意 hex 色各写一次，与旧管线/Chrome computed `borderColor`/`color` 对比一致，停稳像素按对应双门验收；c) 切换 4 套 `--accent` 主题并写入 1 个第 5 套非预编色值，用实例缓冲写监视器验证未命中选择器的实例字段写入 = 0、`_computed` 引用变化数 = 0，像素与 Chrome golden 按 paint/inkMass/blob 判据验收。

## 7. `statePatch` 字段补丁表（FairyGUI Controller / Gear 机制对齐）

### 7.1 机制对标：Controller 切页 → Gear 属性写回，不换拓扑、不重建 mesh

【估算/推断（架构机制借鉴，来源为 FairyGUI 公开源码与文档）】FairyGUI 的成熟机制（参考 `FairyGUI-unity` 的 `Controller.cs`、`NGraphics.cs` 与官方文档 <https://fairygui.com/docs/editor/controller/>、<https://fairygui.com/docs/unity/drawcall/>）：

- **Controller（控制器）**是一个枚举多页状态机（如按钮的 `up/over/down/disabled`、卡牌的 `normal/selected/disabled`）；Controller 切页调用 `ApplyController` 时，把各个 **Gear（齿轮）**声明的属性写回到显示对象字段上——Gear 覆盖的属性类型包括显隐（与对象自身 `visible` 做逻辑**与**）、XY 位置、大小尺寸、颜色、alpha、文本、图标 URL、字号等（对应 `GearDisplay`/`GearXY`/`GearSize`/`GearColor`/`GearAlpha`/`GearText`/`GearIcon`/`GearFontSize` 机制与 `ApplyController` 语义）。
- Gear 写回**只改目标对象的属性字段**，不删除/新建显示列表对象、不改变 mesh 拓扑；Gear 还可以带缓动（tween）插值；显示列表外的虚拟列表（GList `SetVirtual` + `itemRenderer`）复用池内对象、只重刷数据槽。

映射到 IR（结合本项目 CSS 语义修正后）：

| FairyGUI 概念 | IR 对应物 | 关键差异与 CSS 适配（防止照搬踩坑） |
|---|---|---|
| Controller 页（离散页面枚举） | `StateSlot` 的离散状态值或 `statePatch` 的 `stateId`（u16/u32 表索引）；正交状态拆多个子控制器（`rarityCtrl`、`selectedCtrl`、`disabledCtrl`） | FairyGUI Controller 通常是单一维度页面枚举；CSS 多 class 组合会形成笛卡尔积，故 IR 用「正交子状态 patch + 冲突字段预合并 patch 表」（§3.5），避免为 3×2×2 组合手写 12 份互斥大表，同时由离线级联计算保证同属性冲突时取级联终值 |
| Gear 属性（XY/Size/Color/Alpha/Text/Icon/Visible/FontSize） | 一组编译期确定的 `(目标实例内字节偏移 slotByteOffsetInPool, valueType, value)` 三元组序列（即 M14 `PATCH` 条目格式） | Gear 面向对象属性名；IR 面向**实例字节偏移**，运行期零属性名字符串查找。FairyGUI `XY/Size` 在 IR 里若属于布局尺寸则只写**预计算好目标变体几何的相对偏移**（G0 变体几何）或标 `LAYOUT`，绝不因为对齐 Gear 名字就把 CSS 布局尺寸当纯 paint 写 |
| GearDisplay 与对象 `visible` 做「与」 | `VisibilitySlot` 的 `effectiveVisible = controllerVisibleFlag & localDisplayFlag & effectiveAncestorVisibility`（按 CSS 区分 `display` 与 `visibility`） | FairyGUI 的 visible 与运算在 CSS 要拆成 `display:none`（子树隐藏且脱离布局）与 `visibility`（继承、后代可覆盖）两通道，不能单一 bool 到底（见 §3.5） |
| Gear 缓动（tween） | `statePatch` 头里的可选 `transitionSpecId`（u16）→ 槽位过渡状态机（插值 `from` 当前字段值到 `to` 目标值） | 只对可线性/曲线插值的字段类型（f32 颜色、alpha、`scaleX`、矩阵分量、位置偏移）缓动；离散枚举（`display`、`paramRow` 行号切换、`activeFlag`）必须离散跳变（对齐 CSS transition 对离散属性在特定进度点跳变的行为，非线性离散跳变点以 CSS 规则/Chrome 对拍验证） |
| `ApplyController` 不改 mesh 拓扑 | `statePatch` 条目只写定长槽位字段，实例槽在实例池中的位置与容量固定 | 只有补丁自带 `dirtyClass` 含 `G` 或 `L` 时才进入对应队列；纯 `FIELD` 补丁绝不触发实例条数或 DOM 节点变动 |
| GList 虚拟池 `GetFromPool`/`itemRenderer` | `ListSlot` 的可视窗口实例池（`K` 个预分配槽位实例）+ `bindSlot(slotHandle, dataIndex)` 字段写入序列 | M3 长列表虚拟化完整落地；M1 先用手牌 4 槽/卡组固定槽或固定小列表验证槽位复用，不承诺 M1 完成全虚拟列表 |

### 7.2 与 M14 `slots.mjs` 完全对齐的二进制 `statePatch` 表示【代码实证】

`statePatch` 在 IR 二进制中**不以 JS 对象或闭包存储**，而是纯数据表 + `u32`/`f32`/`u16` TypedArray 视图；运行时经通用解释器 `applySlotOps(target, ops, dirtyRanges)` 执行（源码 `slots.mjs`，无任何 `eval`/`Function`）。

**M14 实际接口与偏移语义核对结果（`slots.mjs` 逐行核实）**：

- Opcode 常量（`slots.mjs:1-13`）：`SET_F32 = 1`、`SET_U32 = 2`、`SET_I32 = 3`、`APPLY_STATE_PATCH = 4`、`SET_VISIBLE = 5`。
- `PATCH_VALUE_TYPES`（`slots.mjs:22-29`）：`F32: 1`、`U32: 2`、`I32: 3`、`U16: 4`、`U8: 5`、`I16: 6`。
- `APPLY_STATE_PATCH` 的 op 与 entry 形状（`slots.mjs:228-286`）：
  - op 数组形式：`[APPLY_STATE_PATCH, table]`（`basePoolOffset = 0`）或 `[APPLY_STATE_PATCH, basePoolOffset, table]`；对象形式 `{ op: 4, instanceByteOffset / baseByteOffset, patches / patchTable / table }`。
  - `table` 中每项 entry 数组形式 `[slotByteOffsetInPool, valueType, value]`（`slots.mjs:251-252`）或对象形式 `{ slotByteOffsetInPool, valueType, value }`（`:253-258`）。
  - 内部计算（`slots.mjs:263-265`）：`poolByteOffset = basePoolOffset + slotByteOffsetInPool`，`viewByteOffset = poolByteOffset - viewBasePoolOffset`（`viewBasePoolOffset` 来自 `target.poolByteOffset ?? target.viewByteOffset ?? 0`，`:108`）。随后 `viewByteOffset` 必须在目标视图范围内且按类型对齐（`f32/u32/i32` 要求 `% 4 === 0`，`u16/i16` 要求 `% 2 === 0`，`u8` 任意；`:268-283`）。
  - `dirtyRanges` 累积（`slots.mjs:112-117`）：每次 `writeF32/writeU32/...` 都会调 `pushDirty` 把本次写入的半开字节区间推入 `dirtyRanges`——注意 `pushDirty` 在 `dirty` 为空时推入的是 `{ start, end }` 对象形态，只有已有元组元素时才推 `[start, end]` 元组（`:115-116`）。因此 IR 运行时规范**统一在内部把 dirty 区间归一为 `[start, end)` 数值元组或显式传 `{start,end}` 对象**，随后调用 `mergeDirtyRanges`（`slots.mjs:296-343`：对输入不 mutate，按起点排序、合并重叠与端点相邻区间 `interval[0] <= last[1]`，返回新数组并保持输入的元组/对象形态 `:341-342`）。
  - 数值合法性约束：`SET_F32` 与 patch `f32` 值若为 `NaN` 抛 `TypeError`（`slots.mjs:126`）——**IR 规范严禁用 `NaN` 做「未设置/继承/无颜色」哨兵**；「字段是否被本 patch 覆盖」由补丁表显式列出哪些偏移决定（未列出的偏移根本不写），需要「恢复继承/默认」时在离线 patch 表里直接写入离线求好的默认 f32 值或专门字段。`f32` 值域可正可负（负数如 `filterParamRow = -1.0` 合法）。

**IR 标准偏移约定（消除歧义、避免跨 `f32`/`u32` 视图错位）**：

规定 IR 中**所有实例内字段偏移 `slotByteOffsetInPool` 一律相对于「单个实例槽字段块起点」的字节偏移**（`VecInstance` 起点为 0，范围 `[0, 208)`；`TexInstance` 起点为 0，范围 `[0, 128)`；多子槽实例块按其块内起始字节连续排布）。运行期调用 `applySlotOps` 时：

```text
instanceTarget = {
  f32: gpuF32View.subarray(baseFloat, baseFloat + instanceFloatLen), // 或实例字段池对应视图子段
  u32: metaU32View.subarray(metaBase, metaBase + instanceMetaLen),    // 仅当补丁写元数据区时另组一次调用
  visible: visView.subarray(visBase, visBase + instanceVisLen),       // SET_VISIBLE 用
  poolByteOffset: 0
}
localDirty = []  // 先传入空数组后把返回项统一规范化为 [start, end) 元组，或传预置元组格式的收集器
```

- 由于 `poolByteOffset = 0`、`basePoolOffset`（`instanceByteOffset`）= 0，代入 `slots.mjs:263-264` 得 `viewByteOffset = slotByteOffsetInPool`，与实例内字节偏移严格相等。写 `f32` 字段与写 `u32` 元数据字段**分两次调用 `applySlotOps`**（因为 `f32` 子视图与 `u32` 子视图的 `byteOffset` 各自从 0 起算，混在一起会同时去 `f32` 视图找 u32 偏移），分别收集 `dirty` 区间后由外层加上各自物理缓冲的字节基址（GPU 实例缓冲基址、`MetaU32` CPU 侧脏区间基址）再各自 `mergeDirtyRanges`。
- `SET_VISIBLE` 的数组形参陷阱注意：`slots.mjs:198` 对数组 `[SET_VISIBLE, byteOffset]` 在长度 `<3` 时把 `value` 默认为 `1`——**IR 组包规范强制三元素齐全写 `[SET_VISIBLE, byteOffset, 0|1]`**，禁止省略第 3 个参数导致隐藏指令变成显示。
- `mergeDirtyRanges` 在 `APPLY_STATE_PATCH` 执行后调用：补丁表含 K 个字段会产生 K 个离散小区间，先 `mergeDirtyRanges` 合并相邻/重叠区间（如 `V_COLOR` 4 个连续 f32 写产生 4 个相邻 4B 区间，合并成 1 个 16B 区间），再由渲染层把多个相邻实例的区间二次合并成少量 `bufferSubData` 上传（见 `03`）。

**`SEC_STATE_PATCH` 二进制表布局（section 级结构，4 字节对齐）**

`SEC_STATE_PATCH` 内分 3 个连续子块（子块间 4 字节对齐补 0；section `elementStride` 取补丁记录定长 16 字节或按子块说明，推荐把表头与三张平行表拆成独立 section 以符合 `viewF32/viewU32` 零拷贝步长约定——本文采用**拆成 3 个独立 section**：`SEC_STATE_PATCH_DIR`、`SEC_STATE_PATCH_OPS`、`SEC_STATE_PATCH_VALUES`，全部可直接 `viewU32`/`viewF32` 零拷贝读取）：

| Section（`sectionType` 常量见 §8.4） | 视图与步长 | 记录字段（每条记录定长，全部 4 字节整数或 f32） |
|---|---|---|
| `SEC_STATE_PATCH_DIR` | `viewU32`，`elementStride = 16`（每条 4 个 u32），`elementCount = patchCount` | 每条 `statePatch` 目录项：`[entryOffsetInOpsPool, entryCount, dirtyClassMask, flagsOrTransitionSpecId]`。`entryOffsetInOpsPool` 是该 patch 在 `SEC_STATE_PATCH_OPS` 字节区中的起始字节偏移（4 对齐）；`dirtyClassMask` 位编码 bit0=`LAYOUT`、bit1=`GEOM`、bit2=`FIELD`（供调度器在执行前预判需要哪些队列）；`flags` bit0..1 存过渡规格索引标记或保留 |
| `SEC_STATE_PATCH_OPS` | 逻辑上按字节偏移切分 entry；entry 固定 **16 字节（4 个 u32 槽位）** 以同时满足 f32/u32 零拷贝 4 字节对齐 | 每个 entry 物理布局：`word0 u32 = slotByteOffsetInPool`（目标实例内字节偏移）、`word1 u32 = valueType`（取 M14 `PATCH_VALUE_TYPES`：1=`F32`、2=`U32`、3=`I32`、4=`U16`、5=`U8`、6=`I16`）、`word2` 与 `word3` = 8 字节值区：对 `F32` 用 `Float32Array` 同位置读取 1 个 f32（或双 f32 打包编译器内部辅助，单 entry 只用第 1 个 f32，第 2 个槽填 0），对 `U32/I32` 用 `u32` 读，对 `U16/U8/I16` 在 value 槽低位写值。读取器按 `valueType` 从同一 16B entry 的字节偏移 `+8` 用 `bytes.mjs` 顶层导出纯函数 `readU32`/`readI32`/`readF32`（`bytes.mjs:55,61,67`，依次 `readU32` @55 / `readI32` @61 / `readF32` @67）或 `ByteReader` 实例的 `.f32()`/`.u32()` 方法取值后组装成 `[slotByteOffsetInPool, valueType, value]` 或直接调用预组包的小缓存 op 数组（每模板常见 patch 可在实例化后预组包一次 `[4, tableViewAsArray]` 运行期复用，避免每帧分配三元组数组！） |
| `SEC_STATE_PATCH_VALUES`（可选值池） | `viewF32` / `viewU32` | 当补丁值很多或需要共享重复颜色向量时，entry 的 `word2` 改存 `valuePoolIndex`（由 `SEC_STATE_PATCH_DIR.flags` 的 `USE_VALUE_POOL` 位指定该 patch 是否走值池间接引用）；首版为保持与 M14 `entry` 三元组值直写 1:1 简单映射，默认**直接内联值在 entry `word2`**，不启用间接值池（规范明确写死，避免实现分叉） |

性能纪律（【估算/推断】待 M1 计时验证）：

- 直接内联 16B entry 设计使离线表紧凑（每个字段补丁 16B，一个 10 字段补丁 160B；全游戏几百个 `statePatch` 也仅几十 KB），读取时用 `DataView`/`ByteReader` 顺序扫 entry 并写入 TypedArray（或预先在挂载时把每个 `statePatchId` 展开成 M14 要求的数组形 op `[4, table]` 缓存一次，运行期 `applySlotOps` 直接吃现成数组不再逐条构造 `{op,...}` 对象——预展开缓存必须在**实例化准备阶段**做，不能在每帧 L1 热路径里分配新数组/三元组）。
- 热路径目标：切一次 `StateSlot` 状态，JS 分配次数目标为 **0 次新建对象/数组**（`dirtyRanges` 用预分配复用数组并在 flush 后 `length = 0`，注意 `applySlotOps` 的 `pushDirty` 在 `dirty.length===0` 时推对象形态，因此运行时预填一个 dummy 或统一在 wrapper 中转换——最干净方式：IR 运行时自己写一个 15 行的热路径专用执行循环直接按 `SEC_STATE_PATCH_OPS` 的 16B 定长 entry 写 `f32` 视图并合并连续偏移，同时**离线/单测用 M14 `applySlotOps` 作为等价 oracle 对拍每个补丁结果逐字节相等**。这样既不修改 M14 模块，又消除 `pushDirty` 形态分支与临时数组分配，且正确性由 M14 参考实现背书！）。这一条写进规范作为推荐实现方式，标明【估算/推断】其 JS 耗时收益由 M1 单槽 ≤0.05ms 硬门验证。

### 7.3 离线 `statePatch` 生成与级联等价保证

【代码实证】`statePatch` 里的值**不能手工拍脑袋填**，必须离线用与运行时相同版本的 `resolveComputedStyle`（`tree.js:3604`）/ `layoutStyleOf`（`tree.js:2906`）与样式规范化函数计算：

1. 对每个组件模板和每个 `stateId`（以及正交状态组合的冲突字段预合并结果），离线 Editor 在真实 DOM 上下文夹具上实例化宿主模板，设置对应 class/属性/伪状态/`data-*`/媒体环境，调用运行时同源级联函数得到基线 `computedBase`；与默认态 `computed0` 做**字段级差分**（只比较 IR 映射表关心的绘制/布局属性键与伪元素合并样式键）。
2. 把每个差值字段经 §5 映射表转成 `(slotByteOffsetInPool, valueType, value)` entry：
   - 颜色值用 `parseColorAlpha` 同源解析成未预乘 RGBA 4 个 f32 展开成 4 个连续 entry（`offset +0, +4, +8, +12`）——注意一个 4 通道颜色在 `statePatch` 里是 4 条 entry（每条写 1 个 f32），16B 字节区间合并由 `mergeDirtyRanges` 或热路径连续写合并自动完成；
   - `transform` 矩阵/平移经 `C_x/C_y` 预合成公式与吸附规则算好后写 `V_MAT` 对应分量；
   - 伪元素 `content`/`display` 合并结果转内建伪子槽的 `activeFlag`、文本 `textStrIdx`（写 `u32` 元数据区，单独 patch 段或标目标区 ID）与绘制参数字段；
   - 含 `var()` 且值属离散已枚举变体的，离线把该离散环境值代入求终值；含 `transition` 的字段标记 `transitionSpecId` 走过渡插值而非瞬时覆盖。
3. **正反双向自检**：离线对每个 `stateId` 生成 `patch[default → stateId]` 与 `patch[stateId → default]`（或统一生成相对**实例基准默认字段块**的幂等覆盖 `patch[default → stateId]`——**规范强制 `statePatch` 相对固定基准块幂等覆盖**，即任意当前状态下应用 `statePatch[stateId]` 都把该补丁覆盖的所有字段写成 `stateId` 的确定终值，与「先经过哪个 stateId」无关！这样保证顺序无关性，避免差分链式补丁 `A→B→C` 漏还原中间字段的经典 bug），并在 Editor 内用 `applySlotOps` 应用到实例块后与全量 `resolveComputedStyle` 映射结果逐字段 `deepStrictEqual` 自检，不过不出包。
   - **幂等基准补丁的必要性**：若 patch 只存「相对前一状态的差值」，未列字段保留旧值，当 `A→B` 改了 `border-color`，随后 `B→C` 的差值若没算对就会残留 B 的颜色。规范规定 IR 编译器生成的是**「目标状态覆盖补丁」`statePatch[targetStateKey]`**：它包含**所有可能被本组件任何状态规则改动的可变字段全集**在该目标状态下的确定值（而不只是与默认态不同的字段！），这样切到任何 `targetStateKey` 都把全部可变字段统一刷成该状态确定值，天然幂等、顺序无关。代价只是多写几个本来未变的字段（由 `dirtyRanges` 合并与渲染层同值跳过进一步吸收——可在写前与目标槽当前值比较，同值不写不记 dirty），收益是彻底消除状态路径依赖。这一条作为 `statePatch` 的核心不变量写入规范。

### 7.4 `statePatch` 的验收、像素等价风险与 M1 最小实验

- **验收指标**：① 幂等性 100%：对任意状态序列 `s1 → s2 → ... → sk`，应用 `statePatch[sk]` 后实例字段块与「从初始块直接应用 `statePatch[sk]`」逐字节 `deepStrictEqual`；② 离线自检与运行时 `applySlotOps` 应用结果逐字节一致；③ 离散 `StateSlot` 纯字段切换热路径 JS 耗时（M1 定宽/离散组件参数）目标 ≤0.05ms 级（具体组件规模在 M1 冻结，至少满足 HUD 数值与圣水槽单槽 ≤0.05ms 硬门），热路径 0 次临时对象/数组分配（由 M14 参考实现等价对拍 + 分配采样验证）；④ 涉及布局字段的补丁按 `dirtyClassMask` 正确进 `LAYOUT` 队列，不偷跑 `FIELD`。
- **像素等价风险点**：① 差分非幂等补丁导致状态切换顺序不同终态不同（已通过「可变字段全集覆盖补丁」消除，需测试验证）；② 16B entry 的 `value` 偏移读错（用 `+8` 而非 `+4`）导致写进相邻浮点——必须有 `applySlotOps` 逐字节 oracle 对拍测试；③ `valueType` 把 `U32` 枚举写进 `f32` 视图或偏移未 4 对齐抛错/错位写；④ `SET_VISIBLE` 两元素数组默认 `value=1` 陷阱；⑤ 过渡状态机在切新状态时未从**当前插值位置**重新开始而从前一目标值跳起，造成动画跳帧（FairyGUI Gear tween 也是取消旧 tween 从当前值起新 tween）。
- **M1 最小验证实验**：a) **纯 Node 离线/单测**（实现阶段运行，非本阶段）：把 `SEC_STATE_PATCH_*` 三张表序列化进 `AIR1` 容器再 `openContainer` 映射回来，对每个 patch 同时跑「M14 `applySlotOps` 参考路径」与「IR 热路径 16B entry 直写循环」于 1000 个随机初始实例块，断言输出 `f32/u32` 视图逐字节相等且脏区间覆盖集合完全一致；扫源码确认无 `eval(`/`new Function`。b) **M1 浏览器原型**：卡牌 `rarity(3) × selected(2) × disabled(2)` 12 组合随机序列切换 500 次，每次切换后若停稳则对 Chrome/旧管线像素对拍，同时验证 `offsetWidth` 读触发的 flush 与过渡中点采样无跳变、数组/对象分配采样计数符合预期。

## 8. IR 纯数据二进制格式规范（`AIR1` 容器 + SoA/TypedArray 零拷贝映射）

### 8.1 微信 JSVM 硬约束与设计原则【代码实证】

| 平台硬约束 | 代码/文档证据（基线 `c8b2f04`） | IR 设计响应 |
|---|---|---|
| JSVM **禁用 `eval` 与 `Function`**（实测 `Function(...) is not a function`、`eval is not a function`） | `docs/WX-MINIGAME.md:91` | IR 文件**100% 纯数据 + 声明式槽位 opcode**（`SET_F32` 等固定枚举），由运行包内静态编译进去的通用解释器/执行循环执行；二进制里不含任何 JS 源码串、函数体或闭包引用。源码静态扫描门强制 `src/ir/` 不含 `eval(` 与 `new Function` |
| 包内 **`.js` 文件禁止 FS 读取**（`permission denied`），非 JS 数据文件可读 | `docs/WX-MINIGAME.md:92`（实测 `.js` 一律 `permission denied`，`compiled.json`/`.wasm`/GLB 可读） | IR 产物扩展名固定为 **`.bin`**（命名 `<id>-ir.bin`），放每款游戏普通分包目录（不进主包），绝不以 `.js` 形式进包，也不需要把 IR 拼成 JS 模块执行 |
| 真机 JSVM **无原生 `TextEncoder`/`TextDecoder` 全局** | `src/page/wx-globals.js:17-20` 注释明写「真机 JSVM 没有 TextEncoder/TextDecoder 全局（实测启动即 ReferenceError）」 | IR 字符串池直接用 **`Uint16Array` UTF-16 码元块**映射，`getString` 按码元 `String.fromCharCode` 分块拼接，完全不调用 `TextDecoder`；LK2 内嵌 UTF-8 字符串由 M14 纯 JS `encodeUtf8`/`decodeUtf8`（`bytes.mjs:226,282`）处理，同样不依赖原生构造器 |
| 纯 JS `inflate` 解压吃启动/切屏主线程 | `docs/WX-MINIGAME.md:340`：加载期一次性 inflate 实测最大单件 `arena.glb` 265KB 在 Node 约 **16ms**，真机 JSVM 更慢；`wx-globals.js:929-940` `.gz` 透明解压走 `inflateGzip`（`:936`） | **包内 IR `.bin` 以未压缩裸 `ArrayBuffer` 存放，运行期无 inflate 直读**：wx 用 `getFileSystemManager().readFileSync(path)`（`binary` 模式不传 encoding，`wx-globals.js:925-927` 证明返回原始字节）直接拿到 `ArrayBuffer` 调 `openContainer`；Web 用 `fetch(url).then(r => r.arrayBuffer())`（浏览器原生 HTTP 解压不经 JS）。IR 包内**不设计任何 deflate/brotli 压缩 section** |
| wx 的 `fetch` / `WXWebAssembly` 接口非标准 | `docs/WX-MINIGAME.md:93`：`WXWebAssembly.instantiate` 只收包内路径字符串；AGENTS/架构账本亦记录小游戏 `fetch` 不是标准 Response | IR 加载器平台分支显式分开：wx 走 FS `readFileSync` 同步拿 `ArrayBuffer`（避免分包 IO Promise 栈与 Response 差异）；Web 走 `fetch` `arrayBuffer()`。两路最终都汇合到同一个 `openContainer(arrayBuffer)` 纯函数入口 |

补充容错原则（外层装载入口契约，见 `06`/INV-03；注意 §8.7 的 `src/ir-loader/` loader 本体不实现 `irStats`）：任何 header 魔数、`formatVersion`、`schemaHash`、`engineHash` 不符，或视图对齐/越界检查抛错，或字体指纹/DPR 绑定分区不命中且无法局部重建时，loader 校验函数本身抛出异常（`isValidPackage` 则返回 `false`），由**外层装载入口捕获并回退**到原 DOM/Typora 管线，外层自行维护拒绝/回退 stats 计数（如外层约定的 `irStats.rejects`/`fallbacks`），**绝不把未捕获异常漏到游戏主循环阻断启动**（可用 `pageerror = 0` 巡检门验证，见 `06`）。

### 8.2 容器定长 Header 与目录（与 M14 `container.mjs` 逐字节一致）【代码实证】

以下常量与字节偏移直接核对自 M14 `audit/src/ir/container.mjs`（`MAGIC`、`FORMAT_VERSION`、`FIXED_HEADER_SIZE`、`DIRECTORY_ENTRY_SIZE`、`HEADER_OFFSETS`、`DIRECTORY_OFFSETS`、`buildContainer`、`openContainer`）：

- 常量：`MAGIC = 'AIR1'`（字节 `0x41, 0x49, 0x52, 0x31`，`container.mjs:10-11`）、`FORMAT_VERSION = 1`（`:12`）、`FIXED_HEADER_SIZE = 28`（`:13`）、`DIRECTORY_ENTRY_SIZE = 20`（`:14`）。
- 固定头 **28 字节**（全小端）：

| 字节偏移 | 字段 | 类型 | 长度 | 含义与校验责任 |
|---:|---|---|---:|---|
| 0 | `magic` | ASCII[4] | 4 | `'AIR1'`；`openContainer` 强校验（`container.mjs:263`） |
| 4 | `formatVersion` | u16 | 2 | 当前为 `1`；`openContainer` 与 `options.expectedVersion ?? FORMAT_VERSION` 比对，不等即抛错（`:266-270`） |
| 6 | `headerSize` | u16 | 2 | `= 28 + sectionCount * 20`（`:157`）；恒为 4 的倍数。`openContainer` 校验 `% 4 === 0`、`>= 28`、`<= byteLength`、目录长度不超 `headerSize`（`:279-285`） |
| 8 | `flags` | u32 | 4 | IR 容器标志位（本文定义）：bit0 `HAS_ENV_BIND`（含 `SEC_ENV_BIND`）；bit1 `HAS_LK2_BLOB`（含 LK2 预编码段）；bit2 预留（v1 恒 0，**不表示压缩**）；bit3 `HAS_FONT_PARTITION`（含字体 advance/指纹绑定分区）。v1 未定义位写入与读取均要求为 0（前向兼容拒绝未知位） |
| 12 | `schemaHash` | u32 | 4 | IR schema 摘要哈希：覆盖 `sectionType` 枚举值、各 section 记录字段顺序/宽度/语义偏移、`VecInstance`(208B) 与 `TexInstance`(128B) 字段偏移表、`SLOT_OPCODES`/`PATCH_VALUE_TYPES` 数值、`dirtyClass` 位编码、`SEC_PROP_MAP` 属性枚举表。算法固定为 **FNV-1a 32 位**（小端规范序列化后计算）。**注意：`openContainer` 只把值读出放到 `IrContainer.schemaHash` 属性上，不替你比对**（`container.mjs:273,322`），上层加载器必须显式比对本运行时的 `EXPECTED_SCHEMA_HASH`，不符整包拒用回退 |
| 16 | `engineHash` | u32 | 4 | `audit` 运行时引擎构建哈希（由 `audit` 构建脚本注入运行时只读常量与清单，标识规则编译器/运行时执行语义版本）。同样需**上层加载器显式比对** `IrContainer.engineHash`，不符整包拒用（防拿 A 版引擎的字段偏移读 B 版 IR） |
| 20 | `fontProfileHash` | u32 | 4 | 字体配置档案哈希：标识构建期字体族栈/字重样式映射/预烘 advance 表格式与版本（`fontProfile` 静态身份）。**它只绑定静态字体配置，不把动态 `metricsRev` 数值焊死在整包头上**；运行时动态字体代次 `metricsRev`/`fontGeneration` 由 `TextSlot.fontMetricsRev` 与度量缓存键逐槽核对（§3.2），这样字体晚到 `loadingdone` 只会作废度量/字形缓存，不会让几何模板整包失效。上层核对 `fontProfileHash` 不符时：拒绝预烘字宽表分区（`fontProfile` 分区）走运行时字级缓存，或整包按严格模式拒用（由 `SEC_ENV_BIND.bindFlags` 的字体严格位决定，默认只降级 advance 表、保留几何 IR） |
| 24 | `sectionCount` | u16 | 2 | section 数量 N（≤65535，受目录总字节 ≤65535 `headerSize` u16 实际上限约束：`(65535-28)/20` → **N 最大 3276 个 section**，对每款游戏绰绰有余） |
| 26 | `reserved` | u16 | 2 | 固定写 `0`（`container.mjs:170` 写 `u16(0)`，`openContainer` `:277` 读取跳过；IR 规范要求为 0，便于未来扩展校验） |

- 目录项（从字节 `28` 开始，每项 **20 字节** = `u16 + u16 + u32×4`）：`sectionType u16 @0`、`flags u16 @2`、`elementStride u32 @4`、`elementCount u32 @8`、`byteOffset u32 @12`、`byteLength u32 @16`（`container.mjs:29-36,173`）。
- 对齐与零填充布局（`container.mjs:157-174`）：
  - 第 0 个 section 的 `byteOffset = align4(headerSize)`（`headerSize` 本身已 4 对齐）；后续每个 section 的 `byteOffset = align4(上一个 section 的 byteOffset + byteLength)`，所有 `byteOffset` 都是 **4 字节对齐**。
  - 对齐间隙字节与文件末尾补齐字节全为 `0`（`new Uint8Array(totalByteLength)` 零初始化后只 `set` 各 section 原始字节，末尾 `totalByteLength = align4(cursor)`）。`openContainer` 校验每个 `byteOffset % 4 === 0`、`byteOffset >= headerSize`、范围不越界、非空 section 区间互不重叠（`container.mjs:297-320`）。注意 `openContainer` 本身**不检查**间隙字节是否为 0（只查重叠/对齐），IR 构建器保证写 0。
  - `elementStride` 单位是**字节**，`elementCount` 是记录/元素个数（`buildContainer` 在传入 `Float32Array`/`Uint16Array` 等 TypedArray 且未显式给值时自动推断 `elementStride = out.BYTES_PER_ELEMENT`、`elementCount = out.length`，见 `container.mjs:108-112`）。

### 8.3 `ArrayBuffer` 零拷贝视图映射与对齐规则【代码实证】

`openContainer(arrayBuffer)` 接受 `ArrayBuffer` 或 `Uint8Array`（内部 `asUint8Array`），返回 `IrContainer`，其 `buffer`/`byteOffset` 记录底层 `ArrayBuffer` 与偏移（`container.mjs:179-185,257`）。视图片段方法：`viewF32(indexOrType)`（`viewF32`/`viewU32`/`viewI32`/`viewU16`/`viewU8` 在 `IrContainer` 原型上定义，参数为 **section 数组下标整数**——读 `container.mjs:218-254`：`_view(index, ...)` 调 `this.section(index)`，而 `section(index)` 要求整数下标（`:196-201`）；`getSection(indexOrType)`/`sectionByType`/`hasSection` 支持按 `sectionType` 找 section（`:203-216`）——**规范调用方式统一先 `const sec = container.sectionByType(SEC_XXX)`（或目录固定下标常量）再用 `container.viewF32(sec.index)`**，不要直接把 `0x0003` 这类 `sectionType` 传给 `viewU32(sectionIndex)`，否则会被当成数组下标 3 取错 section！）。这是读 M14 源码发现的真实 API 陷阱，显式写进规范防踩坑。

视图创建与校验（`container.mjs:218-254`）：

| 方法 | 返回类型 | 对齐校验（任一不过即抛 `RangeError`） | 返回数组长度 |
|---|---|---|---|
| `viewF32(secIndex)` | `Float32Array` | `byteOffset % 4 === 0`、绝对偏移 `(container.byteOffset + byteOffset) % 4 === 0`、`elementStride % 4 === 0`、`byteLength % 4 === 0` | **`byteLength / 4`** 个 float（不是 `elementCount`！结构记录步长 >4 时调用方按 `i * (elementStride/4) + fieldIndex` 索引） |
| `viewU32(secIndex)` | `Uint32Array` | 同上（4 字节对齐） | `byteLength / 4` 个 u32 |
| `viewI32(secIndex)` | `Int32Array` | 同上（4 字节对齐） | `byteLength / 4` 个 i32（用于存 `-1` 父索引哨兵） |
| `viewU16(secIndex)` | `Uint16Array` | `byteOffset % 2 === 0`、绝对偏移 `% 2 === 0`、`elementStride % 2 === 0`、`byteLength % 2 === 0`（section 起始本身 4 对齐，故天然过） | `byteLength / 2` 个 u16（适合 UTF-16 码元块与 `u16` 变体索引表，`elementStride` 可为 2 或偶数记录步长） |
| `viewU8(secIndex)` | `Uint8Array` | 仅查 section 范围不越界（`checkRange`） | `byteLength` 字节（适合 LK2 原始字节区或交给 `decodeStringPool`） |

零拷贝性质：以上全部直接 `new Ctor(this.buffer, absOffset, length)` 在原始 `ArrayBuffer` 上建视图（`container.mjs:231,253`），**不发生任何解压、JSON.parse、字段拷贝或字符串池解码**。实例化组件时从 `SEC_STYLE_POOL_F32` 默认参数块用 `TypedArray.set` 克隆进运行期可写实例池（只读 IR 包缓冲区绝不做运行期 `set` 写入，防跨实例污染）；字符串池视图 `readStringPoolFromContainer(container, secIndex)` 内部调 `decodeStringPool` 直接返回 `Uint32Array`（`offsets`，长度 `stringCount+1`）与 `Uint16Array`（`units`）的零拷贝视图（`container.mjs:410-438,452-454`）。

**UTF-16 字符串池段内布局与读取（与 M14 `encodeStringPool`/`decodeStringPool` 逐字节一致）**：

- section 内前 **12 字节**为池头：`stringCount u32 @0`、`unitCount u32 @4`、`reserved u32 = 0 @8`（`reserved != 0` 时 `decodeStringPool` 抛错，`container.mjs:416-417`）。
- 紧跟 `offsets` 数组：`(stringCount + 1)` 个 `u32`（从 section 相对字节 `12` 开始），`offsets[i]` 为第 `i` 个字符串在 `units` 中的起始码元下标，`offsets[stringCount] = unitCount`（单调不减哨兵尾项，`buildStringPool` `container.mjs:336-344`）。
- 再紧跟 `units` 数组：`unitCount` 个 `u16` UTF-16 码元（相对字节 `12 + 4*(stringCount+1)`，因起始与步长均 4 对齐，天然也是 2 对齐；`decodeStringPool` 显式断言 `offsetsAbs % 4 === 0` 与 `unitsAbs % 2 === 0`，`:424-425`）。UTF-16 码元原样保留代理对（emoji 等 surrogate pair 占 2 个 u16 码元，`encodeUtf16Units`/`decodeUtf16Units` 在 `bytes.mjs:368-375`），按 JS `string.length` 码元语义切片无需任何 UTF-8 转码。
- 该 section 在 `buildStringsSection` 中 `elementStride` 设为 **`0`**、`elementCount` 为 `stringCount`（`container.mjs:440-450`），读取用 `viewU8` + `decodeStringPool`/`readStringPoolFromContainer`（**不要**对这个混合池 section 用 `viewU16` 去解释偏移头）。`getString(pool, idx)`（`container.mjs:368-388`）按 `offsets[idx]..offsets[idx+1]` 取子区间，按 **`POOL_CHUNK = 8192`** 分块执行 `String.fromCharCode.apply(null, slice)` 再 `parts.join('')`（`:382-386`），避免超长字符串一次性 `apply` 参数溢出调用栈；`idx` 越界或 `offsets` 非单调抛错。IR 热路径若只需文本渲染 glyph 序列，可用 `units.subarray(start, end)` 直接遍历码元/码点而**完全不必拼出 JS string**（消除动态文本每帧 `fromCharCode` 分配，这是零拷贝字符串池的最大红利；只有 DOM `textContent`/`getPropertyValue` 读回需要 JS string 时才调 `getString` 或缓存该实例字符串值）。字符串池 section 起始字节偏移为 4 对齐，池头 12B + `(N+1)*4` 后 `units` 偏移也是 4 的倍数（2 字节对齐满足），section 末尾 `unitCount*2` 可能为奇数 u16 导致 `byteLength` 非 4 倍数——`buildContainer` 会把下一个 section 的 `byteOffset` 向上 `align4` 补齐（`container.mjs:161`），因此字符串池 section 的 `byteLength` 允许是 2 的倍数而非 4 的倍数（用 `viewU8` 读取时无 `byteLength % 4` 限制，规范写 `elementStride = 0` 时校验器也跳过 stride%4 非零项——`viewU8` 不查 stride，安全）。

### 8.4 `sectionType` 与 SoA 块字段定义（02 规范专用分配表）

以下 `sectionType` 为 `u16` 编号，由 `audit` schema 常量统一导出并计入 `schemaHash`，禁止各工具自定义编号。所有 `u32` 元数据里表示「无/根」的哨兵用 `0xFFFFFFFF`（IR 元数据专用 `U32_NONE`），表示有符号 `-1` 的字段（如 LK2 根 `localParentIndex`、`filterParamRow`）放在 `Int32Array` 视图或纯 `f32` 视图，绝不混用。

| `sectionType` | 常量名 | 视图方式与 `elementStride`（字节） | 记录内容（字段按顺序排列） |
|---|---|---|---|
| `0x0001` | `SEC_ENV_BIND` | `viewU32`（f32 位值用同偏移 `viewF32` 读），`elementStride = 32`（8 个 32 位字/条），每条绑定一组环境 | 8 个 32 位槽（详见 §8.5 的 DPR/光栅/字体绑定字段定义） |
| `0x0002` | `SEC_STRINGS` | `viewU8` + `decodeStringPool`，`elementStride = 0` | UTF-16 码元字符串池（12B 池头 + `(N+1)×u32` offsets + `unitCount×u16` units） |
| `0x0003` | `SEC_TEMPLATES` | `viewU32`，`elementStride = 32`（8×u32） | 每组件变体模板目录项：`[templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId(无则0xFFFFFFFF), nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]` |
| `0x0004` | `SEC_NODES` | `viewU32`，`elementStride = 32`（8×u32） | 模板内逻辑节点骨架（扁平表，子项连续区间索引）：`[parentLocalIndex(根=0xFFFFFFFF), tagStrIdx, staticClassListStrIdx(静态类序列规范串池索引或class集合ID), childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags]`（`nodeFlags` bit0 是否为伪元素相关宿主占位等元数据标志；`parentLocalIndex` 仅供 DOM 外壳懒构建用） |
| `0x0005` | `SEC_SLOTS` | `viewU32`，`elementStride = 32`（8×u32） | 槽位描述记录：`[slotKind(1=Text,2=Image,3=Progress,4=State,5=Visibility,6=ListOrFragment,7=BuiltinPseudoDraw), ownerNodeLocalIndex, fieldByteOffsetInInstanceBlock, capacity, slotFlags, param0, param1, param2]`。`slotFlags` 位定义：bit0 `INTRINSIC_WIDTH_ISOLATION`（`TextSlot` 定宽封闭标志）、bit1 `IS_OUT_OF_FLOW`（脱流，`position:absolute/fixed`）、bit2 `HAS_TRANSITION`、bit3 `IS_PSEUDO_SLOT`、`param0..2` 按 `slotKind` 解释（如 `TextSlot` 的默认 `fontKeyId`/`layoutFontStyleId`/`defaultStrIdx`，`StateSlot` 的 `defaultStatePatchId`/`patchGroupId`/保留，`BuiltinPseudoDraw` 的伪种类（`::before`/`::after`）/`localDrawOrder`/伪默认样式槽 ID） |
| `0x0006` | `SEC_DRAW_PLAN` | `viewU32`，`elementStride = 16`（4×u32） | 已按 `localOrder` **离线升序排好序**的原语发射计划项（运行期按数组顺序读即得 CSS 发射序）：`[ownerSlotLocalIdx, primOrTexMode, instanceByteOffsetInDrawPool, defaultParamRowOrHint]`。内建伪子槽的原语作为独立项出现在固定序位，不占 `SEC_NODES` 的 DOM 子节点下标 |
| `0x0007` | `SEC_STATE_PATCH_DIR` | `viewU32`，`elementStride = 16`（4×u32） | `statePatch` 目录：`[entryByteOffsetInPatchOps, entryCount, dirtyClassMask(bit0=L,bit1=G,bit2=F), flagsAndTransitionSpec]` |
| `0x0008` | `SEC_STATE_PATCH_OPS` | `viewU8`（或 `viewU32` 按 4 字读，`elementStride = 16`） | 16 字节定长 entry：`u32 slotByteOffsetInPool @0`、`u32 valueType @4`（M14 `PATCH_VALUE_TYPES` 1..6）、`8B value @8`（`F32` 读 `@8` 的 f32，`U32/I32` 读 `@8`，`U16/U8/I16` 写低字节/半字；`@12` 保留填 0） |
| `0x0009` | `SEC_STATE_PATCH_VALUES` | 预留编号（v1 不产出，`sectionCount` 中不存在） | v1 值直接内联在 `SEC_STATE_PATCH_OPS` entry 的 `@8` 槽，避免间接寻址；保留编号防后续升级插入错位 |
| `0x000A` | `SEC_VAR_INDEX_DIR` | `viewU32`，`elementStride = 16`（4×u32） | 每个 `varNameId` 一条：`[varNameStrIdx, firstFanoutIndex, fanoutCount, flagsAndVarType]`。按 `varNameStrIdx` 离线排序，运行期对「类名/模板」已知直接整数查表，变量名 → `varNameId` 用预编译模板槽直接持有 `dirIndex`（热路径免哈希查找） |
| `0x000B` | `SEC_VAR_INDEX_FANOUT` | `viewU32`，`elementStride = 36`（9×u32） | 单消费声明扇出项（一条对应一个标量字段偏移或一个补丁组）：`[consumerRuleId, targetPropertyKind, targetFieldByteOffset, consumerPseudo(0普通/1before/2after), fanoutKind(0=DIRECT_F32,1=PARAM_ROW,2=APPLY_PATCH_GROUP,3=LOCAL_DECL_EVAL), dirtyClass(位掩码 bit0=L/bit1=G/bit2=F), activeWhenVariantOrSelectorId(:hover 等激活条件变体索引，0 表示无条件), auxId(patchGroupId 或局部求值参数 ID), priorityGuardRuleId(级联优先级守卫规则 ID)]` |
| `0x000C` | `SEC_PROP_MAP` | `viewU32`，`elementStride = 24`（6×u32） | CSS 属性映射记录：`[cssPropKeyId(wire/字符串属性枚举ID), targetFieldByteOffset, dirtyClassMask, opcode(SET_F32/SET_U32/SET_VISIBLE 等), conditionFlags, fallbackKind(L2局部级联/L3子树回退枚举)]` |
| `0x000D` | `SEC_MEDIA_VARIANTS` | `viewU32`，`elementStride = 24`（6×u32） | 模板断点变体目录：`[templateVariantOwnerId, componentMediaMask(18位内), relevantConditionBitCount(k), itemsStartIndexInU16Table, variantItemCount, defaultPatchOrVariantId]` |
| `0x000E` | `SEC_MEDIA_VARIANT_ITEMS` | `viewU16`，`elementStride = 2`（1 个 u16/项，`byteLength = 2*elementCount`） | `2^k` 直接索引表或紧凑变体 ID 表（`Uint16Array` 存 `styleVariantPatchId`，`0xFFFF` 表示该组合需走局部声明重算而非预编 patch） |
| `0x000F` | `SEC_STYLE_POOL_F32` | `viewF32`，`elementStride = 4`（纯 f32 列） | 模板默认实例参数字典初值池（按模板分段的 `VecInstance`/`TexInstance` 默认 f32 序列）；实例化用 `instanceF32.set(poolF32.subarray(start, end), base)` 一次拷贝 |
| `0x0010` | `SEC_STYLE_POOL_U32` | `viewU32`，`elementStride = 4`（纯 u32 列） | 模板默认元数据初值池（`MetaU32` 区的字符串索引、`fontKeyId`、`stateId` 默认等 u32 值） |
| `0x0011` | `SEC_LK2_TEMPLATES` | `viewU8`，`elementStride = 1` | 预编码 LK2 帧字节模板连续拼接区（帧内字符串为 UTF-8，`v2.rs:10`；各帧起始偏移在下一节给出，所有帧模板字节总长度不要求 4 倍数但每帧起始在拼接区逻辑记录里给精确偏移；拷入 wasm 内存按 `Uint8Array` 字节拷贝不受 4 对齐限制） |
| `0x0012` | `SEC_LK2_FRAME_DIR` | `viewU32`，`elementStride = 16`（4×u32） | 每个 LK2 模板帧目录项：`[lk2ByteOffsetInSection(相对SEC_LK2_TEMPLATES字节偏移), lk2ByteLength, firstSlotIndex, slotCount]` |
| `0x0013` | `SEC_LK2_VARINT5_SLOTS` | `viewI32`，`elementStride = 16`（4×i32） | 每个 LK2 varint5 槽位描述（与 M14 `patchNodeIds` descriptor 字段一一对应）：`i32 nodeIdOffset(帧内字节偏移), i32 localIndex, i32 localParentIndex(-1 表示根，非负为父 localIndex), i32 parentIdOffset(帧内字节偏移；根或无独立父槽写 -1 表示不写父槽)` |

### 8.5 版本、字体与 DPR 绑定字段、以及 LK2 内嵌段的原位补丁规范

**DPR / 环境绑定字段（`SEC_ENV_BIND` 的 32 字节记录，8 个 u32 槽）**：

| 槽下标（字节偏移） | 字段名 | 类型解释 | 含义与运行时核对规则 |
|---:|---|---|---|
| 0（0–3） | `bindFlags` | u32 位掩码 | bit0 `BIND_LOGIC_DPR`（本绑定记录对应的几何分区含 `vw/vh` 等依赖 DPR/视口逻辑的预计算或绑定逻辑 DPR 断点）；bit1 `BIND_RENDER_SCALE`（对应光栅分区含按 `renderScale` 预烘的字形 UV/像素尺寸参数）；bit2 `BIND_VIEWPORT_WH`（预烘几何绑定构建视口宽/高 px）；bit3 `BIND_ROOT_FONT_PX`（绑定 `rootFontPx`/`em`/`rem` 基准）；bit4 `STRICT_FONT_PROFILE`（字体档案不符是否整包拒用，默认 0 = 只弃用预烘字宽表） |
| 1（4–7） | `layoutDprBits` | f32 位型（按 `viewF32` 读为 float） | 绑定的**逻辑 DPR**（布局 `viewport.dpr` / 平台 `pixelRatio`，与 `window.devicePixelRatio` 同源）。核对时机：仅当 `bindFlags & BIND_LOGIC_DPR` 非 0 时要求逻辑 DPR 相等，否则纯逻辑 px 几何跨 DPR 直接复用 |
| 2（8–11） | `renderScaleBits` | f32 位型（`viewF32` 读） | 绑定的**光栅倍率 `renderScale`**。必须单独存，因为光栅倍率 ≠ 逻辑 DPR：基线 `computeRenderScaleFor` 默认 `maxRenderScale = 2, maxPixels = 2200000`（`src/page/boot.js:153`），DPR=3 设备会被 cap 到 2 或按像素预算降低（`docs/WX-MINIGAME.md:369` 文首写的「上限 3x/总像素 ≤340 万」是旧文档口径，现行代码默认以 `boot.js:153` 的 2x/220 万为准，RSCALE 差异档案见 `08`）。字形 `rasterScale`/`boost`（`src/text/glyphs.js:524`）与 FBO `PS` 绑的是这个 `renderScale` |
| 3（12–15） | `viewportWidthBits` | f32 位型 | 绑定视口宽（CSS px，`viewF32` 读）。当 `BIND_VIEWPORT_WH` 置位时核对；M1 两视口门（如 390×844 与另一尺寸）按 `SEC_ENV_BIND` 多条记录或变体表存多套绑定分区 |
| 4（16–19） | `viewportHeightBits` | f32 位型 | 绑定视口高（CSS px） |
| 5（20–23） | `rootFontPxBits` | f32 位型 | 绑定根字号 px（`rem` 计算基准，与 typora B1 时代 `rootFontPx` 分区思想一致） |
| 6（24–27） | `baselineOffBits` | f32 位型 | 绑定文本基线偏移基准（`baselineOff`，仅字体度量绑定的分区核对） |
| 7（28–31） | `reserved` | u32 = 0 | 固定写 0（`buildContainer`/`openContainer` 不读语义，IR 加载器可校验为 0） |

绑定校验算法（【估算/推断】工程规则，数值比较用 f32 bits 精确相等或规范化后比较）：

- 纯 CSS 几何若以逻辑 `px` 表达且样式不含 `vw/vh/vmin/vmax/rem` 未展开量，**几何分区本身与光栅 DPR 无关**：同一套 `VecInstance` 几何在 DPR=1 与 DPR=2 下完全相同（因为矢量实例坐标是逻辑 CSS px，由 GPU 顶点矩阵映射到物理像素；变化的是 MSAA/FBO 像素与字形 `renderScale` 图集光栅）。所以对纯 px 组件，`bindFlags` 不必设 `BIND_LOGIC_DPR` 或 `BIND_RENDER_SCALE`，一份 IR 几何跨 DPR=1/2 直接复用——这是正确的架构分层，而不是把 DPR 写进每个字段。
- 含 `vw/vh`/`rem` 或已按特定 `viewport` 预折叠局部几何的组件：置对应 `BIND_*` 位并校验 `layoutDprBits`/`viewportWidthBits`/`rootFontPxBits`（或选择另一份已预烘该视口的 `variant` 分区）；不匹配时走 G0/L2 按当前视口重算受影响盒，**不**因视口宽度变就作废无关固定尺寸组件。
- 光栅字形/纹理 UV 分区：置 `BIND_RENDER_SCALE` 校验 `renderScaleBits`；DPR=1 与 DPR=2 硬门测试时分别产生对应 `renderScale` 的分区或在运行期按当前 `renderScale` 生成 glyph UV（IR 的 `textSlot` glyph 实例 UV 绑定 `fontMetricsRev + renderScale`），不命中仅重建文字槽 UV（`G|F`），**不**重建矢量盒样式。

**LK2 预编码帧内嵌段与 5 字节 varint 原位补丁（与 M14 `lk2-patch.mjs` 和基线 `v2.rs`/`lib.rs` 对齐）【代码实证】**：

- 用途：L2 布局路径（IR 绕过 `createWasmKernel` 对象管线直发 LK2 字节给 `kernel_step`）需要预编码节点骨架与 typed `StyleRecord`，运行期只改 `NodeId`/`parentId`/`frameId`/`viewport`，详见 [04-LAYOUT-AND-TEXT-PIPELINE](04-LAYOUT-AND-TEXT-PIPELINE.md)。IR 容器用 `SEC_LK2_TEMPLATES`（`0x0011`）+ `SEC_LK2_FRAME_DIR`（`0x0012`）+ `SEC_LK2_VARINT5_SLOTS`（`0x0013`）存它们，全部是纯数据。
- LK2 帧头固定字节（`layout-kernel/src/v2.rs:10-13` 与 M14 `lk2-patch.mjs:14-36` 一致）：
  - `"LK2\0"` magic（`0..3`，`4` 字节）、`version` u16le = `2`（`4..5`）、`kind` u8（`6`：`0` Full / `1` Delta，`LK2_KIND_FULL=0, LK2_KIND_DELTA=1`）、`flags` u8（`7`：bit0 `0x01` warm、bit1 `0x02` 禁模板、bit2 `0x04` typed style；IR live 帧用 `0x04`，**warm 位恒 0**）、`frame_id` u32le（`8..11`）、`viewport` 三个 f32le（`width @12`、`height @16`、`dpr @20`）、`tree_key` str（`24` 起，varint 字节长 + UTF-8，`LK2_HEADER_FIXED_SIZE = 24`）。
- typed `StyleRecord` 头字节（`v2.rs:17-19,625-629`）：`marker u8 = 0xFF`（`+0`）、`schema_rev u8 = 2`（`+1`）、`font_metrics_id u32le`（`+2..5`），之后 `known_count` varint + 严格升序 `(field_index varint, TaggedValue)` + `extra_count` varint + `(key str, TaggedValue)`；`TaggedValue` `tag` 0=null/1=str(UTF-8)/2=f64le/3=bool（`v2.rs:19`）。`field_index` 对应 **90 项** `STYLE_FIELD_KEYS`（M14 `lk2-patch.mjs:59` 实测长度 90，含 `wordSpacing`/`fontStretch`/`opacity`/`zIndex`）。M14 提供 `validateTypedStyleRecord`（`lk2-patch.mjs:181`）与 `validateLk2Header`（`lk2-patch.mjs:117`）供离线/测试自检。
- 5 字节非最短 LEB128 槽的合法性：`Reader::varint`（`v2.rs:480-489`）循环最多 5 字节、第 5 字节要求 `<= 0x0F`（`byte > 0x0F` 返回 `Err`），遇 `byte & 0x80 == 0` 即返回，因此**接受非最短（前导冗余 continuation 组为 0）的 5 字节编码**。M14 `writeVarint5At` 按此写定长 5 字节并在 `patchNodeIds` 中做 `readVarint5` 回读校验。
- `patchNodeIds` 约束（`lk2-patch.mjs:258-384` 逐行核实；其下 `:386` 起为 `patchFrameAndViewport`）：
  - `nodeBaseId` 必须满足 `1 <= nodeBaseId < 0xFFFFFFFF`；`slots` 数组顺序中每项 `localIndex` **严格递增**（`localIndex <= prevLocalIndex` 抛错）；实际 NodeId = `nodeBaseId + localIndex` 必须 `< 0xFFFFFFFF`。
  - 非根父索引 `localParentIndex` 必须为非负整数且 **`< localIndex`**（父先子后，`localParentIndex >= localIndex` 抛错）；根用 `null` 或 `-1`（`explicitRoot` 分支把 `parentId` 写 `0xFFFFFFFF` 且仅当 `parentIdOffset` 非空时写）；**禁止**把未填哨兵 `0xFFFFFFFF` 放进 `localParentIndex`（抛错提示用 `null` 表示根）。从 `SEC_LK2_VARINT5_SLOTS` 的 `viewI32` 读出的 `localParentIndex = -1` 直接符合 `-1` 分支。
  - 5 字节槽偏移区间 `[offset, offset+5)` 不得越界、不得互相重叠；写完后逐项回读校验值相等且非错误哨兵。
- LK2 帧级与内核 ID 规则（`v2.rs` 实证）：
  - `NodeRecord` 解码（`v2.rs:811-846`）：`node_id` varint（非 0 且非 `0xFFFFFFFF`）、`parent_id`（`0xFFFFFFFF` 表根，非根不可为 0）、`order`、`style_id`（非 0）、`text_ref`（非 0）5 个 varint，随后 `tag` str、`col_span`/`row_span` varint、`flags` u8（bit0 `intrinsic` 带 2×f32，bit1 `first_line` 带 `style_id + opt FontMetrics`，bit2 `transform_cb`）。因为 varint 长度可变，**预编码模板把 `node_id`/`parent_id` 预留为固定 5 字节槽**（`tag` 等字符串长度在模板内不可原位改长度，`style_id`/`text_ref` 在 Full 帧内用固定编号）。
  - Full 帧规则：`v2.rs:1420` 对不在前序 live 中的 id 要求 `> previous.high_water`（`high_water = max(prev.high_water, max_id)`，`v2.rs:1424-1425`）；`InsertNode` 要求 `node.id > session.high_water`（`v2.rs:1770`）且父节点已存在于会话 `id_to_slot`（`v2.rs:1781-1784`）。`UpsertStyle`（`0x09`）同 `style_id` 不同 `StyleRecord` 直接报错（`v2.rs:2076-2088`，核心断言在 `:2081`）；`UpsertText`（`0x0A`）同 `text_id` 但文本/metricsRev/metrics/advances 不同报错（`v2.rs:2089` 起的 `0x0A` 分支）——所以动态文本必须带真实 `width/advances/metricsRev`（缺 advances 内核行内排版把文字当原子块、断行失效，见 `src/layout/text-registry.js` 与 `v2.rs` TextBundle 协议，完整布局规则见 `04`）。
  - **所有权红线（`layout-kernel/src/lib.rs:32-45`）**：`kernel_step(pointer, len)` 内部 `Vec::from_raw_parts(pointer, len, len)` **接管并释放该块输入内存**；输出存全局 `RESULT` Vec，下一次 `kernel_step` 会覆盖（`lib.rs:22-29,48-52`），因此：
    1. **绝不能原地修改 `SEC_LK2_TEMPLATES` 的只读/共享包内 `ArrayBuffer` 视图**，也绝不能复用同一块内存直接传给 `kernel_step` 让它释放包缓冲区。
    2. 正确顺序：先调 `wasm.exports.alloc(byteLength)` 在 wasm 线性内存拿一块**新指针** → 构造 `Uint8Array(wasmMemory.buffer, ptr, byteLength)` → 把 `SEC_LK2_TEMPLATES` 中该帧模板字节 `.set()` 拷入这块 wasm 内存 → 在这个 wasm 内存的 `Uint8Array` 视图上原地执行 `node_id`/`parent_id` 的 `writeVarint5At` 与 `frame_id`/`viewport` 覆写（`patchFrameAndViewport` 语义：固定偏移 `8` 写 `u32le` `frame_id`、`12/16/20` 写 3 个 f32le `w/h/dpr`）→ 调 `kernel_step(ptr, byteLength)`（此时所有权移交 Rust 释放）。全程只需一次模板字节拷贝进 wasm 内存，无中间 JS 临时 `ArrayBuffer` 分配。
    3. `result_ptr()` 指向的 LKO2 输出必须**在下一次 `kernel_step` 调用前**读完（规范建议直接 `DataView`/顺序偏移读进预分配 SoA `Float32Array`/`Uint32Array`，不建逐盒 JS 对象，见 `04`）。`LKO2` 头布局见 `v2.rs:32-37`（`"LKO2"`、`u16=2`、`status` 0 ok/1 resync/2 protocol_error、`frame_id` u32、flags u8、8×varint stats；`BoxDelta` 每盒固定 8 个 f32 `rect[4]+content[4]`，`v2.rs:36`）。
  - 会话隔离：`IR` 裸写 `kernel_step` 使用**固定有界 `tree_key` 池**复用会话（禁止每次切屏新 `tree_key` 造成全局 `SESSIONS` 只增不减），且**绝不与旧 `createWasmKernel` 共用同一 `tree_key`**（两侧 `pathToId/meta/high_water` 簿记会脱节）；回退 L3 交还原管线时先给旧路径发一次隔离 Full 或使用独立 `tree_key`（与 `04`/`05` 统一约定）。

### 8.6 二进制格式的验收、像素等价风险与 M1 最小实验

- **验收指标**：
  1. 格式自检（纯 Node，实现阶段命令 `node --test test/ir`）：round-trip 后所有 section `byteOffset % 4 === 0`、`byteOffset >= headerSize`、区间无重叠、padding 字节全 0；所有非法输入（坏 magic、`formatVersion=2`、非 4 对齐 `headerSize`、目录越界、`byteOffset` 非 4 对齐、section 重叠/越界、`viewF32` 的 `elementStride` 非 4 倍数）100% 抛错拒绝；`schemaHash`/`engineHash` 不符由上层加载器 100% 拒用。
  2. 零拷贝实证：对 `openContainer` 返回对象调 `viewF32`/`viewU32`/`viewU16` 后，直接修改原 `ArrayBuffer` 对应偏移字节，视图元素立即同步变化；且加载过程堆内存分配增量 ≈ 仅 `IrContainer` 与视图描述对象（不含 section 数据字节数级拷贝），由 `process.memoryUsage()` 或堆分配采样验证。
  3. wx JSVM 仿真（纯 Node `node:vm`/临时置 `globalThis.TextEncoder = undefined; globalThis.TextDecoder = undefined` 的 `try/finally` 动态 `import` 测试）：无 `TextEncoder`/`TextDecoder` 下容器构建/打开、字符串池 `getString`（含 emoji 代理对与 50,000 码元长串跨 8192 分块拼接）、`encodeUtf8`/`decodeUtf8` 与 `applySlotOps` 全部通过；`src/ir/**` 源码正则扫描 `eval(` 与 `new Function` 命中数 = 0。
  4. LK2 槽补丁：`patchNodeIds` 与 IR 按 `SEC_LK2_VARINT5_SLOTS` 直写 `writeVarint5At` 的结果逐字节全等；`frame_id`（@8）、`w/h/dpr`（@12/16/20）patch 后与 `DataView` 读回一致；重复补丁同一 scratch（模拟同缓冲多帧复用）无上一帧残留 ID。
- **像素等价风险点**：① 端序假设错误（ARM/x86 现代平台均小端，格式固定小端由 `DataView`/`ByteWriter` 小端读写而非宿主原生 TypedArray 字节序假设——注意 `new Float32Array(arrayBuffer)` 视图本身按**宿主字节序**解释！Web 与 wx JSVM 在 ARM/ARM64/x86 均为小端，但严格规范写明：**`AIR1` 格式字节序固定为小端**，加载器断言宿主小端（一行 `new Uint8Array(Uint32Array.of(1).buffer)[0] === 1` 检查）非小端平台走 `ByteReader` 显式小端读取兜底或拒用 IR，杜绝大端隐患）；② `Uint8Array` 子视图非零 `byteOffset` 导致 `viewF32` 绝对地址非 4 对齐抛错（加载器传 `ArrayBuffer` 本体给 `openContainer` 保证 `container.byteOffset = 0`）；③ 把 `sectionType` 直接当数组下标传给 `viewF32`/`viewU32` 取错 section（统一 `sectionByType(...).index`）；④ `elementStride` 当元素步长忘乘字节数，或用 `viewF32` 长度当 `elementCount`（两者仅在 `elementStride = 4` 纯列时相等）；⑤ `fontProfileHash` 与 `renderScale` 混绑导致 DPR 切换后字形 UV 未更新发虚/错位；⑥ 用原生 `Float32Array` 直接覆盖 `DataView` 已写好位模式的同一偏移——统一约定 f32 槽只存 f32 数值，整数索引不进 GPU `f32` attribute（元数据在 `u32` 区），杜绝解释冲突。
- **M1 最小验证实验**：a) 纯 Node 门（上述 1–4 全部断言，外加 LK2 补丁帧在 Node 侧 mock 一个简单 wasm `alloc` 缓冲区完成「拷贝→原位 patch→模拟 `from_raw_parts` 后检查原 IR `ArrayBuffer` 零改动」验证）；b) 在 M1 原型中分别用 Web `fetch` 和 wx FS `readFileSync` 模拟适配器（浏览器 mock wx 环境下 `wx.getFileSystemManager().readFileSync` 返回同一 `.bin` 的 `ArrayBuffer`，仅作接口通路验证，不冒称真机）装载同一份 `cardElement` + HUD + 圣水条 IR `.bin`：DPR=1 与 DPR=2 下跑 `mountIR` 冷挂载峰值 `frameMs ≤20ms` 门，检查 `fontProfileHash`/DPR 绑定分区命中与篡改 `schemaHash` 负例正确静默回退（`pageerror=0`），并与 Chrome golden / 旧管线按 §9 像素判据验收。

### 8.7 AIR1 编译器与加载器统一字节契约（2026-12-24 更新）

**定位与状态**：本节是离线 AIR1 编译器（**M37**，**已提交完成、合入流程中**，wt-37 HEAD `68de41de3e82da09b6c55f90c0ce4296ae320d64`，位于 `wt-37/audit/tools/compiler/`，尚未出现在主仓 `audit` HEAD `148cb03` 的 `tools/` 中）与运行期 AIR1 loader（**M27**，**已合入主仓 `audit`**，提交 `db919d6`，位于主工作树 `D:/Projects2027/lowpoly-game/audit/src/ir-loader/`）双方共同遵守的统一字节契约。截至本轮复核（2026-12-24），下文核对 M27 时读取主工作树 `audit/src/ir-loader/` 实际代码，核对 M37 时读取 wt-37 HEAD `68de41d` 工作树干净的 `tools/compiler/compile-templates.mjs`（任务进度见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)）。本节既写契约目标，也严格区分**当前 M27 loader 代码已经强制执行的校验子集**与**契约要求但当前代码尚未执行的校验项**（见 §8.7.3）。

容器外壳沿用 §8.2 的 M14 `src/ir/container.mjs`（已合入【代码实证】）：固定头 **28B** + 目录项 **20B**（`sectionType u16 @0`、`flags u16 @2`、`elementStride u32 @4`、`elementCount u32 @8`、`byteOffset u32 @12`、`byteLength u32 @16`），所有 section `byteOffset` **4 字节对齐**、区间不重叠、小端字节序。读取区段视图时务必遵守 §8.3 的 API 规则：先 `const sec = container.sectionByType(SEC_XXX)`（或 `section(index)` 拿 `.index`）再 `container.viewU32(sec.index)`，**禁止把 `0x0003` 这类 `sectionType` 编号直接传给 `viewU32(sectionIndex)`**。

#### 8.7.1 冻结区段（编号与 `elementStride` 严格按 §8.4，不得变更）

下表区段为**规范冻结区段**（编号与 `elementStride` **严格冻结为 §8.4 定义值**，M37 编译器与 M27 loader 均不得另改编号或 stride）。注意：**当前 M27 loader 代码实际校验哪些区段的 stride/长度，以其 `SECTION_LAYOUTS` / `internalValidatePackage` 为准**（其中 `SEC_ENV_BIND` 虽在本表冻结且被 `load-template.mjs` import 常量，但未列入当前 loader 的 `SECTION_LAYOUTS`，当前 loader 不对它校验 stride/reserved，详见 §8.7.3）：

| `sectionType` | 常量名 | `elementStride`（字节）与视图 | 记录内容 / 字段布局 |
|---|---:|---|---|
| `0x0001` | `SEC_ENV_BIND` | `32`（8×u32），`viewU32`（f32 位字段同偏移 `viewF32` 读） | 环境绑定记录 `[bindFlags, layoutDprBits, renderScaleBits, viewportWidthBits, viewportHeightBits, rootFontPxBits, baselineOffBits, reserved=0]`（8 槽精确语义与 `BIND_*` 位定义见 §8.5） |
| `0x0002` | `SEC_STRINGS` | `0`（混合池，`elementStride=0`），`viewU8` + `decodeStringPool` | UTF-16 码元字符串池：`12B` 池头（`stringCount u32 @0`、`unitCount u32 @4`、`reserved=0 @8`）+ `(stringCount+1)×u32` offsets + `unitCount×u16` units。**编码必须用 `container.mjs` 的 `buildStringsSection`**（它内部 `encodeStringPool` 并设 `elementStride=0`），读取用 `decodeStringPool` / `readStringPoolFromContainer`；不得用 `viewU16` 解释整个池 |
| `0x0003` | `SEC_TEMPLATES` | `32`（8×u32），`viewU32` | 模板目录项 `[templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId(无则0xFFFFFFFF), nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]`（§8.4） |
| `0x0004` | `SEC_NODES` | `32`（8×u32），`viewU32` | 模板内逻辑节点 `[parentLocalIndex(根=0xFFFFFFFF), tagStrIdx, staticClassListStrIdx, childStartIndex, childCount, firstSlotLocalIdx, slotLocalCount, nodeFlags]`（§8.4） |
| `0x0005` | `SEC_SLOTS` | `32`（8×u32），`viewU32` | 槽位描述 `[slotKind, ownerNodeLocalIndex, fieldByteOffsetInInstanceBlock, capacity, slotFlags, param0, param1, param2]`（`slotKind` 与 `slotFlags` 位定义见 §8.4） |
| `0x0006` | `SEC_DRAW_PLAN` | `16`（4×u32），`viewU32` | 已按 `localOrder` 离线升序排好的原语发射计划 `[ownerSlotLocalIdx, primOrTexMode, instanceByteOffsetInDrawPool, defaultParamRowOrHint]`（§8.4） |
| `0x0007` | `SEC_STATE_PATCH_DIR` | `16`（4×u32），`viewU32` | `statePatch` 目录 `[entryByteOffsetInPatchOps, entryCount, dirtyClassMask(bit0=L,bit1=G,bit2=F), flagsAndTransitionSpec]`；`entryByteOffsetInPatchOps` 相对 `SEC_STATE_PATCH_OPS` 区段字节起点且 4 对齐（当前 loader 已校验 `dirtyClassMask` 不越出 L/G/F 位、偏移 4 对齐与 `entryCount*16` 字节区间不越出 `SEC_STATE_PATCH_OPS`，且 entry 的 `slotByteOffsetInPool` 必须落在引用该补丁的模板有效字段块范围内） |
| `0x0008` | `SEC_STATE_PATCH_OPS` | `16`（每条 16B entry，按 `viewU32` 以 `i*(16/4)` 索引或 `viewU8` 顺序读） | 16 字节定长 entry：**`@0 u32 slotByteOffsetInPool`**、**`@4 u32 valueType`**（取 M14 `PATCH_VALUE_TYPES` **1..6**：`1=F32`、`2=U32`、`3=I32`、`4=U16`、`5=U8`、`6=I16`）、**`@8` 起 8B 内联值区**（`F32` 在 `@8` 读 1 个 f32，`U32/I32` 在 `@8` 读 u32/i32，`U16/U8/I16` 在低位写值，值自身小端字节之外的 `@8+valueBytes`～`@15` 高位字节（含 `@12..15`）必须全部填 0，当前 M27 loader 强制校验这些保留字节全为 0；与 §7.2 对齐） |
| `0x000F` | `SEC_STYLE_POOL_F32` | `4`（纯 f32 列），`viewF32` | 模板默认实例 f32 参数池（`VecInstance`/`TexInstance` 默认 f32 序列，实例化切片 `.set` 克隆） |
| `0x0010` | `SEC_STYLE_POOL_U32` | `4`（纯 u32 列），`viewU32` | 模板默认实例 u32 元数据池（字符串索引、`fontKeyId`、默认 `stateId` 等） |

补充说明：§8.4 中其余已分配编号（`0x0009` `SEC_STATE_PATCH_VALUES` 为 v1 预留不产出，`0x000A`～`0x000E` 反向索引/属性映射/媒体变体表，`0x0011`～`0x0013` LK2 预编码段与 varint5 槽表）**编号与既有定义同样不得挪用或改义**；M37/M27 首版按上述冻结子集 + 下述扩展区段组织模板与默认池时，未产出的可选区段直接不出现在目录中即可。

#### 8.7.2 补充默认池与 loader 扩展区段（新增固定编号与 stride）

下表为在 §8.4 之外统一新增/补充的区段，**编号与 `elementStride` 固定如下**：

| `sectionType` | 常量名 | `elementStride`（字节）与视图 | 记录字段列表（按顺序）与配对/偏移规则 |
|---|---:|---|---|
| `0x0014` | `SEC_STYLE_POOL_U16` | `2`（纯 u16 列），`viewU16` | **补充默认池**：模板默认 u16 参数池（纯 u16 值序列），供 `SEC_TEMPLATE_EXT` 的 `u16ByteOffset`/`u16ByteLength` 切片引用 |
| `0x0015` | `SEC_STYLE_POOL_U8` | `1`（纯 u8 列），`viewU8` | **补充默认池**：模板默认 u8 参数池（纯 u8 值序列），供 `SEC_TEMPLATE_EXT` 的 `u8ByteOffset`/`u8ByteLength` 切片引用 |
| `0x0020` | `SEC_TEMPLATE_EXT` | `48`（12×u32），`viewU32` | **loader 扩展**：`[templateKeyU32, templateId, statePatchStart, statePatchCount, f32ByteOffset, f32ByteLength, u32ByteOffset, u32ByteLength, u16ByteOffset, u16ByteLength, u8ByteOffset, u8ByteLength]`（共 12 个 u32）。**与 `SEC_TEMPLATES` 1:1 同序**（第 `i` 条对应第 `i` 条 `SEC_TEMPLATES`，两者 `elementCount` 必须相等）。`templateKeyU32` 与 `templateId` 的精确写入/查找规则见下方专项说明。8 个 `ByteOffset`/`ByteLength`（f32/u32/u16/u8 四组偏移+长度）**分别相对各自对应的 `SEC_STYLE_POOL_*` 区段字节起点**（**不是全文件绝对偏移，也不是 typed array 元素下标**）；当前 loader 校验每段 `offset` 与 `length` 均按对应类型字节宽（4/4/2/1）对齐且 `[offset, offset+length)` 落在该区段 `byteLength` 内。`statePatchStart`/`statePatchCount` 为在 `SEC_STATE_PATCH_DIR` 目录项数组中的起始下标与连续项数（当前 loader 校验区间不越出 `SEC_STATE_PATCH_DIR` 的 `elementCount` 且同一模板内 `stateId` 不重复） |
| `0x0021` | `SEC_SLOT_META_EXT` | `20`（5×u32），`viewU32` | **loader 扩展**：`[nameStrIdx, targetTypeEnum, extFlags, minBits, maxBits]`。`nameStrIdx` 为槽位名在 `SEC_STRINGS` 字符串池中的索引（当前 loader 校验 `< stringCount`）；`targetTypeEnum` 目标类型枚举：**`1` = f32、`2` = u32、`4` = u16、`5` = u8**（复用 `PATCH_VALUE_TYPES` 编码，当前 loader 校验必须在 `{1,2,4,5}` 内）；`extFlags` 标志位：**bit0 = `HAS_MIN`、bit1 = `HAS_MAX`**（仅当对应位置位时 `minBits`/`maxBits` 才作为有效上下限参与解码/校验，未置位时解码为 `null`、对应位槽通常填 0）；`minBits`、`maxBits` 按 `patch-codec.mjs` `decodeSlotMinMax` 约定**始终为 IEEE-754 f32 位型**（用 `DataView` 按 `f32` 解码为浮点数，**不随 `targetTypeEnum` 解释为 u32/u16/u8 整数位型**；当前 loader 校验解码结果非 `NaN` 且当 min/max 同时有效时 `min <= max`，并校验 `extFlags` 高位为 0）。**与 `SEC_SLOTS` 1:1 同序**（第 `i` 条对应第 `i` 条 `SEC_SLOTS`，两者 `elementCount` 必须相等） |
| `0x0022` | `SEC_STATE_META_EXT` | `8`（2×u32），`viewU32` | **loader 扩展**：`[stateId, reserved=0]`。`stateId` 为状态标识（u32），`reserved` 固定写 `0`。**与 `SEC_STATE_PATCH_DIR` 1:1 同序**（第 `i` 条对应第 `i` 条 `SEC_STATE_PATCH_DIR`，两者 `elementCount` 必须相等） |

**`templateId`、`templateKeyU32` 与 `variantOfTemplateId` 的实际编码与查找规则（按已核实代码写定）**：

以下结论直接核对自主工作树 M27 `audit/src/ir-loader/load-template.mjs`（`resolveTemplateIndex` `:610-631`、`buildTemplateDescriptor` `:565-575`、`internalValidatePackage` `:303-307`）与 `build-sections.mjs`（`:552-568`），以及 wt-37（HEAD `68de41d`）M37 `tools/compiler/compile-templates.mjs`（`templateId` 默认归一处 `:813-815`、`templateKeyStr`/`explicitKeyU32` 定义处 `:569,575`、`variantOfTemplateId` 写入处 `:800-802`、`< tplCount` 越界检查处 `:1753`；同时以变量名定位防行号漂移）：

1. **loader 对 `templateId` 的实际处理 = 不透明 u32 数值查找键（不查字符串池）**：`load-template.mjs` 的 `templatesMeta` 原样保存 `tplExtU32[eb + 1]`，`resolveTemplateIndex` 在传入 `options.templateId` 时执行 `ctx.templatesMeta.findIndex((m) => m.templateId === opts.templateId)` 按数值严格相等匹配；`buildTemplateDescriptor` 返回的 `templateId` 也是这个数字 `meta.templateId` 本身。**loader 不会把 `templateId` 当 `SEC_STRINGS` 索引去 `getString` 还原字符串**（`load-template.mjs` 相关行也没有专门解释 `templateId` 语义的注释；写入侧的真实编码规则在同包 `build-sections.mjs:552-559`，因此两边约定须由 builder 写入规则与 loader 数值匹配代码共同对齐）。传 `options.templateKeyU32` 查找时同理按 `m.templateKeyU32 === opts.templateKeyU32` 数值匹配（不查字符串池）。
2. **`SEC_TEMPLATE_EXT.templateId` 在 `build-sections.mjs`（M27 包内 builder）的写入优先级**（`:552-554`）：
   - 显式 `t.templateId` 为**字符串** → 写 `internString(explicitTemplateId)`，即 **SEC_STRINGS 字符串池索引（u32）**；
   - 显式 `t.templateId` 为**数字** → 写该 `u32` 值（`assertU32`）；
   - **未提供** `t.templateId`（`undefined`）→ **默认写模板目录序号 `ti`**（`[0, templateCount)`）。
   - ⚠️ **跨工具默认值差异提醒（重要）**：M37 `compile-templates.mjs` 中 `raw.templateId` 默认归一处（`:813-815`，变量名 `templateId` 三元表达式）的规则是「显式数字 `raw.templateId` → 用该 u32；否则 → 默认写 `templateSourceStrIdx`」（M37 对字符串 `raw.templateId` 也不做 `intern`，而是回落到 `templateSourceStrIdx`）。这与 `build-sections.mjs` 未提供时的默认 `ti` 不一致！**跨工具约定：编译器与外部调用方必须显式传 `templateId`（且保证包内唯一、与查找方使用的数值一致），或显式对齐两边默认规则**，严禁依赖任一侧的隐式默认值去对接另一侧；调用 `openTemplatePackage(buf, { templateId })` 时必须传入与包内写入值相同的 u32。
3. **`SEC_TEMPLATE_EXT.templateKeyU32` 的写入规则（FNV-1a 32 位哈希数值键）**：
   - M27 `build-sections.mjs:555-559` 写入优先级：显式 `t.templateKeyU32`（u32）→ 数字 `t.templateKey`（u32）→ 字符串 `t.templateKey` 的 **`fnv1a32Text(templateKey)`** → **回退为上面的 `templateId`**。
   - M37 `compile-templates.mjs`（变量 `templateKeyStr` 与 `explicitKeyU32` 定义处，当前 `:569,575`）：拼接 `templateKeyStr = templateSourceId + '#' + (variantKeyStrIdx === U32_NONE ? '' : variantKey)`，`explicitKeyU32` 取显式 `raw.templateKeyU32` 优先，否则写 **`fnv1a32Text(templateKeyStr)`**（即 `fnv1a32Text(templateSourceId + '#' + variantKey)`，`fnv1a32Text` 为 FNV-1a 32 位哈希，见 `format.mjs:386`）。
   - 因此 **`templateKeyU32` 是一个 FNV-1a 32 位哈希数值键（或显式 u32），loader 按数值相等直接匹配，不是字符串池索引、也不经 `SEC_STRINGS` 还原**。注意 FNV-1a 32 位存在理论哈希碰撞概率，若包内两个模板算出相同 `templateKeyU32`，loader 的 `findIndex` 只会命中第一条；因此包内必须保证 `templateKeyU32`（若用它做查找键）唯一（当前 loader 未做全包 `templateKeyU32`/`templateId` 唯一性强制检查，见 §8.7.3 目标校验集）。
4. **`SEC_TEMPLATES.variantOfTemplateId` 与 `SEC_TEMPLATE_EXT.templateId` 的区别**：两者名字相近但语义完全不同——`variantOfTemplateId` 字段名里虽带 `TemplateId`，在**当前 M27/M37 实现与校验约定中它是基础模板在 `SEC_TEMPLATES` 表中的行下标 `[0, templateCount)`**（无基础模板时写哨兵 `U32_NONE = 0xFFFFFFFF`），**不是任意 `SEC_TEMPLATE_EXT.templateId` 数值**。代码依据：M27 `load-template.mjs:305-307` 校验 `variantOfTemplateId !== U32_NONE && variantOfTemplateId >= templateCount` 即抛 `RangeError`（若它是任意 u32 ID 而非行下标，这个 `< templateCount` 检查就会误杀）；M37 `compile-templates.mjs` 的 `variantOfTemplateId` 越界检查（`:1753`）也做同样的 `< tplCount` 检查。两者 `build-sections.mjs:567-568` 与 `compile-templates.mjs` 的 `variantOfTemplateId` 写入处（`:800-802`）都只是原样写 `u32`（`U32_NONE` 默认），由调用方保证填入的是**行下标**而非 `templateId`。
5. **与 `src/runtime/templates.mjs` 字符串 `templateId` registry 的衔接（必须外层转换）**：`SEC_TEMPLATE_EXT.templateId` 是 `u32` 数值键，即使打包时给的是字符串 `templateId`，`build-sections.mjs` 写入的也是它的**字符串池数字索引**，装载后 `buildTemplateDescriptor` 返回的 `templateId` **仍是数字索引（number）**，**不能原样传给 `src/runtime/templates.mjs` 的字符串 `templateId` registry**（`normalizeTemplateDescriptor` / `register` / `get` 强制要求 `typeof templateId === 'string'` 的非空字符串）。外层适配器如需注册到 `templates.mjs`，必须自行显式转换（例如用 `getString(stringPool, meta.templateSourceStrIdx)` / `templateSourceId` + `variantKey` 组合成稳定的非空字符串键，或显式映射 `u32 → 字符串键`），并用 `templateIndex`（loader 同时返回的行下标 `0..templateCount-1`）或该字符串键注册。

#### 8.7.3 Loader 校验强度与容错规则（区分「契约目标校验集」与「当前 M27 已实现校验子集」）

**1. 对不认识的区段：宽容忽略（当前 M27 代码已实现）**

当前 `load-template.mjs` 的 `internalValidatePackage` 只对 `SECTION_LAYOUTS`（`:90-104`）与 `SEC_STRINGS` 做识别和校验：遇到不在识别集合中的 `sectionType`（包括 `SEC_ENV_BIND`（`0x0001`）、`0x0009`～`0x0013` 以及未来新增的未知扩展 `sectionType`），**跳过该区段、不因此拒载整包**（且未知区段不查重，只有已识别区段/`SEC_STRINGS` 出现重复 `sectionType` 才报错），保证容器目录向前兼容。

**2. 契约目标校验集 vs 当前 M27 loader 实际已实现的校验子集（按主仓 `load-template.mjs` / `patch-codec.mjs` 逐行核对）**

契约目标是「对已识别区段严格校验 stride、长度、1:1 配对、引用越界与值域」，但**当前 M27 代码只实现了其中子集**。对接与验收时必须按下面两列区分，**不得把「契约目标」写成「当前 loader 已强制」**：

| 校验类别 | 契约目标（全部应满足） | 当前 M27 loader（主仓 `db919d6`）实际已强制的校验 | 当前 M27 暂未校验、需外层装载入口补齐或后续小修补齐的项 |
|---|---|---|---|
| 容器头与哈希 | 魔数 `'AIR1'`、`formatVersion`、`headerSize`/目录合法、`reserved`、期望哈希匹配、宿主小端 | **已校验**：`openContainer` 校验魔数/版本/4 对齐/不越界/不重叠；宿主小端检查（`:124`）；header 偏移 `26` 的 `reserved u16 == 0`（`:133`）；`expected.schemaHash`/`engineHash`/`fontProfileHash`（或顶层 `options.schemaHash` 等）非 0 时与头值比对（`:70-88`，注意头值为 `0` 时不判不符） | 契约要求的非 0 固定 `EXPECTED_SCHEMA_HASH` 强制比对待外层显式传 `options.expected`（loader 默认 `expected` 为空，不会自动拒掉 `schemaHash` 与当前运行时不同但非 0 的包——外层**必须显式传** `expected.schemaHash` 等） |
| `SECTION_LAYOUTS` 与必需区段 | 已识别区段 `elementStride` 精确匹配、`byteLength == elementCount * elementStride`（stride>0 时）；必需区段齐全、不重复 | **已校验**：`SECTION_LAYOUTS` 含 `SEC_NODES`(32)、`SEC_DRAW_PLAN`(16)、`SEC_TEMPLATES`(32)、`SEC_SLOTS`(32)、`SEC_STATE_PATCH_DIR`(16)、`SEC_STATE_PATCH_OPS`(16)、`SEC_STYLE_POOL_F32`(4)、`SEC_STYLE_POOL_U32`(4)、`SEC_STYLE_POOL_U16`(2)、`SEC_STYLE_POOL_U8`(1)、`SEC_TEMPLATE_EXT`(48)、`SEC_SLOT_META_EXT`(20)、`SEC_STATE_META_EXT`(8)——**注意前两项 `SEC_NODES`/`SEC_DRAW_PLAN` 在 `SECTION_LAYOUTS` 里但不在 `REQUIRED_SECTION_TYPES` 里（存在才校验 stride，缺失不报错）**。必需区段（`REQUIRED_SECTION_TYPES`）为 `SEC_STRINGS`、`SEC_TEMPLATES`、`SEC_SLOTS`、`SEC_STATE_PATCH_DIR`、`SEC_STATE_PATCH_OPS`、`SEC_TEMPLATE_EXT`、`SEC_SLOT_META_EXT`、`SEC_STATE_META_EXT`，缺失或上述已识别区段重复均报错（`:106-115,140-155`） | 契约若要求 `SEC_NODES`/`SEC_DRAW_PLAN` 必配时，当前 loader 仅在校验模板节点区间时以 `if (nodesSec)` 条件执行（`SEC_NODES` 缺失则跳过节点区间与 `parentLocalIndex` 校验），由外层按场景要求补齐必需性检查 |
| `SEC_STRINGS` 字符串池 | `elementStride == 0`、`elementCount == stringCount`、offsets 合法且字符串引用 `< stringCount` | **已校验**：必需、`elementStride === 0`、`decodeStringPool` 解码成功、`offsets[0] === 0`、尾哨兵 `offsets[stringCount] === units.length`、`elementCount === stringCount`（`:158-173`） | 无（本项当前已覆盖） |
| 1:1 条数配对 | `SEC_TEMPLATE_EXT` 与 `SEC_TEMPLATES`、`SEC_SLOT_META_EXT` 与 `SEC_SLOTS`、`SEC_STATE_META_EXT` 与 `SEC_STATE_PATCH_DIR` 的 `elementCount` 两两相等 | **已校验**：三组 `elementCount` 严格相等均强制检查（`:200-202,241-243,283-285`） | 无（本项当前已覆盖） |
| `SEC_STATE_PATCH_DIR` / `OPS` / `SEC_STATE_META_EXT` | `valueType ∈ [1,6]`、偏移按类型对齐、`entry` 区间不越界、值合法、`reserved=0`、目录 `dirtyClassMask` 合法 | **已校验**：`SEC_STATE_META_EXT` 的 **`reserved`（第 2 个 u32）必须为 0**（`:215-217`）；`dirtyClassMask` 无 L/G/F 以外位（`:218`）；`entryByteOffsetInPatchOps` 4 对齐且 `entryByteOffset + entryCount*16` 不越出 `SEC_STATE_PATCH_OPS`（`:221-227`）；16B entry 的 `valueType ∈ [1,6]`、**值槽高位保留字节全为 0**（含 `@12..15` 及非 4B 类型的高位字节，`patch-codec.mjs:286-290`）、`slotByteOffsetInPool` 非负整数且按类型对齐、`F32` 非 `NaN`、整数类型在值域内（`patch-codec.mjs:40-58`）；同一模板引用的补丁区间内 `stateId` 不重复（`load-template.mjs:349-357`） | 无（本节覆盖的 entry/state meta 校验当前已较完整） |
| `SEC_SLOTS` 与 `SEC_SLOT_META_EXT` | `slotKind`/`targetTypeEnum`/`extFlags`/`slotFlags` 值域合法，`nameStrIdx` 不越界，偏移对齐且上下限合法 | **已校验**：`slotKind ∈ 1..5`、`slotFlags` 无允许掩码（`SLOT_ALLOWED_FLAGS=0x0f`）外位、`nameStrIdx < stringCount`、`targetTypeEnum ∈ {1,2,4,5}`、`fieldByteOffsetInInstanceBlock` 按目标类型字节宽对齐（`:260-274`）；`decodeSlotMinMax` 校验 `extFlags` 无 bit0/bit1 以外位、`minBits/maxBits` 按 f32 解码非 `NaN` 且 `min <= max`（`patch-codec.mjs:334-346`） | `SEC_SLOTS.ownerNodeLocalIndex` 是否在 `nodeCount` 内、子槽局部索引一致性当前未强制检查 |
| `SEC_TEMPLATES` 与 `SEC_TEMPLATE_EXT` | 字符串索引与行下标不越界，`variantOfTemplateId`（行下标）`< templateCount` 或为 `U32_NONE`，各区间在全局表内，8 个默认池 `ByteOffset/Length` 对齐且不越出对应池 | **已校验**：`templateSourceStrIdx < stringCount`、`variantKeyStrIdx` 若非 `U32_NONE` 则 `< stringCount`、`variantOfTemplateId` 若为 `U32_NONE` 以外则 `< templateCount`（`:303-307`）；`[firstSlotIndex, firstSlotIndex+slotCount)` 不越出全局 `slotCount`（`:309-311`）；`statePatchStart + statePatchCount` 不越出 `stateDirCount`（`:313-317`）；若存在 `SEC_NODES` 则校验 `[firstNodeIndex, firstNodeIndex+nodeCount)` 不越出 `nodesSec.elementCount`、`parentLocalIndex` 为 `U32_NONE` 或 `< nodeCount`（**模板局部 `nodeCount`**，见 `:327`）、`tagStrIdx < stringCount`（`:319-332`）；四组默认池 `ByteOffset` 与 `ByteLength` 均满足类型字节宽对齐且 `[off, off+len)` 不越出对应 `SEC_STYLE_POOL_*` 的 `byteLength`（`:334-347`） | ① **`SEC_TEMPLATES.flags` 无白名单位掩码校验**（只读入透传）；② `SEC_NODES` 的 `staticClassListStrIdx`/`childStartIndex`/`childCount`/`firstSlotLocalIdx`/`slotLocalCount` 未逐字段做字符串池或子区间越界校验（只查了 `parentLocalIndex` 与 `tagStrIdx`），`SEC_NODES.parentLocalIndex` 当前只查 `< nodeCount` 未查严格父先子后 `< n`；③ `SEC_DRAW_PLAN` 仅查 stride=16，其 `ownerSlotLocalIdx` 等字段内容未查 |
| **`SEC_ENV_BIND`（`0x0001`）** | 若产出/存在：`elementStride == 32`、`byteLength == 32*elementCount`、第 8 槽 `reserved @28 == 0`、`bindFlags` 已知位合法、各 float 槽非 NaN | **当前 M27 loader 未校验**：`SEC_ENV_BIND` 常量虽在 `load-template.mjs:11` import，但**不在 `SECTION_LAYOUTS`（`:90-104`）也不在 `REQUIRED_SECTION_TYPES`（`:106-115`）中**，`internalValidatePackage` 全文未引用它（既当未识别区段宽容忽略，也不查重复、不查 stride=32、不查 `reserved`） | **契约目标要求校验 `SEC_ENV_BIND` 的 stride=32、`byteLength` 与 `reserved=0`，但当前 M27 代码暂未对该区段做任何校验**；在 loader 后续小修补齐之前，**必须由外层装载入口（或引擎启动环境绑定检查器）自行解析 `SEC_ENV_BIND` 并按 §8.5 校验 `stride`/`reserved`/DPR/renderScale/rootPx 绑定**，不能假设 `openTemplatePackage` 已经把关 |
| 默认块内跨引用目标越界与键唯一性 | 每个槽的 `fieldByteOffset`（含宽度）与每条 patch entry 的目标偏移均落在其所属模板的有效实例块字节范围内；包内查找键唯一 | **已校验**：按模板检查其槽位与 patch entry 写入区间落在该模板对应池默认块长度 `byteLength` 内（若该模板块 `byteLength` 为 0 则回退用全局池总字节长度作上限，`load-template.mjs:377-412`）；单模板补丁范围内 `stateId` 不重复（`:349-357`） | ① **`SEC_TEMPLATE_EXT.templateId` 与 `templateKeyU32` 的全包唯一性当前 loader 未强制**（`resolveTemplateIndex` 用 `findIndex` 命中首条），若业务依赖这两个键查找，编译器须保证唯一或外层查重；② `checkExpectedHashes` 对头值 `0` 跳过比对（见容器头行） |

**3. 校验失败后的行为（loader 抛错 / 返回 false，外层捕获回退并计数）**

- **loader 本体是纯函数式接口**：`validatePackage` / `openTemplatePackage` / `openTemplateDescriptors` 在任一上述**当前已实现的校验**失败时**同步抛出 `Error`/`RangeError`/`TypeError`**；`isValidPackage` 内部 `try { validatePackage(...) } catch { return false }`，返回布尔值（`load-template.mjs:434-467,633-644`）。
- **当前 loader 内部不维护 `irStats`，也不自行触发 L3 回退**：主仓 `src/ir-loader/` 中**不存在 `irStats` 字段或 `irStats.rejects`/`irStats.fallbacks` 计数逻辑**。正确的回退接线是：由**外层装载入口**（如引擎 `mountIR`/资源装载器）调用 loader 并用 `try/catch`（或用 `isValidPackage` 预检）捕获失败，随后**由外层执行拒用该 IR、回退到原 DOM/Typora 管线，并在自己的指标对象里递增拒绝/回退计数**（确保不向游戏抛出未捕获异常、`pageerror = 0`，满足 §8.1 与 INV-03）。因此外层接入方**必须显式写回退与 stats 代码，不能指望 loader 自动完成**。
- 另注意：`materializeStateOps`（`:659` 起）与返回的 `slots`/`states`/`defaultBytes` 只是构建运行时描述符/视图（默认 `zeroCopy` 时 `defaultBytes` 是对原包 `ArrayBuffer` 的 `subarray` 视图，若需可变副本须传 `options.copy === true` 或自行拷贝；其本身也不负责调用 `templates.mjs` 的字符串注册表）。

**4. 为什么区分「宽容忽略未知扩展」与「严格校验已识别区段」以及「契约目标 vs 当前实现」**：前者让旧 loader 能安全打开含新扩展元数据的 AIR1 包（忽略自己用不到的附加表，如当前忽略 `SEC_ENV_BIND` 与 `0x0009`～`0x0013`）；后者防止已识别表的 stride/长度错位被静默按错误步长读取（例如把 48B 的 `SEC_TEMPLATE_EXT` 当 32B 读会导致后续所有字段错位并引发池越界或错槽渲染）。而明确标出当前代码尚未覆盖的校验项（如 `SEC_ENV_BIND`、`templateId` 唯一性），是为了防止外层调用方误以为 loader 已兜底而漏写校验。

**相关文档链接**：跨平台构建、报告哈希、凭证与远端执行纪律见 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)；M14 容器/槽位单测证据、M27 已合入测试与后续 M37 合入验收记录见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)；M27/M37 当前任务状态见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)。

## 9. 全机制验收汇总、统一硬门映射与待实证清单

### 9.1 M1 统一硬门与本文机制的对应关系（数字全系列一致）

【代码实证/统一硬门口径】M1 是**显式 `mountIR` API 原型**，不接游戏 `innerHTML`（DOM 桥 opt-in 属 M2）。下表把统一硬门映射到本文定义的数据结构与 `03`/`04`/`06` 的执行机制：

| 统一 M1 硬门 | 阈值（原样执行，不放宽） | 本文支撑机制 | 详细执行/合成位置 |
|---|---|---|---|
| 冷挂载峰值 `frameMs` | **≤ 20 ms** | `mountIR` 直接克隆 `SEC_STYLE_POOL_F32/U32` 初值到固定实例池 + `SEC_DRAW_PLAN` 重放，跳过 `innerHTML` 解析、`appendChild` 级联风暴（`tree.js:4541-4544`）、`metaOf` 规范化与段 FBO 首烘 | `03` 实例批提交；计时须用干净锁窗（`windowValid` 口径见 `06`） |
| 定宽数值 HUD 槽 L1 更新 | `kernel_step` 次数 **= 0**；canvas `measureText` 次数 **= 0**；单槽 JS **≤ 0.05 ms** | `TextSlot` + `intrinsicWidthIsolation` 封闭证明 + 字体指纹通过后的预烘 advance/kerning 表 + `ProgressSlot` P1 `scaleX` 直写（`FIELD`） | `04` 度量与 advance 表、`03` 脏区间 `bufferSubData` |
| 盒与像素对拍（双靶区分） | 盒容差 **≤0.5px**；**`inkMassMax = 0.15` 不放宽**；**golden 只来自原版 Chrome**；**`DPR=1` 与 `DPR=2` 双测**；**IR 与旧管线两臂停稳 `delta>4=0`、`maxDelta≤2`**；对 Chrome 原版对拍沿用现有 paint/inkMass/blob 判据并如实报告 AA 差异 | 槽位几何 G0 相对盒、`SEC_DRAW_PLAN` 固定发射序、伪子槽不占 DOM 下标、`VecInstance` 吸附/AA 参数保留（`03`） | 像素门实现与判据细节见 `06`；Chrome 基线既有残差记录 `08` |
| 真实 GL 原型计数（包装 context 统计 `drawArrays*`/`useProgram`/`bindFramebuffer`，**剔除 Three**） | 对战**无实时 backdrop ≤40**；对战**保留 2 个实时 backdrop ≤120**；卡组滚动**预烘 backdrop ≤45** / **实时 backdrop ≤100** | IR 原语流按 `batchKey` 相邻连续合批 + `clipSetId` 数值模板复用（消灭 url `setClip` 新数组重画模板）+ 三个离屏 pass 岛按需闭合 | 完整 batchKey/合批/pass 岛设计与该门的实验方案见 [03-RENDERING-AND-BATCHING](03-RENDERING-AND-BATCHING.md) |
| 卡组滚动 CPU `drawMs` 均值（同报 `gpuMs` 与帧间隔 p95） | **实时 backdrop ≤2.2ms**；**预烘 backdrop ≤1.0ms**（同时报告 `gpuMs` 与帧间隔 p95） | 纯滚动免 layout、免 `collect`（`collectMs=0`）、免段 FBO `buildRun` 重光栅，直接平移实例矩阵字段并重放实例批 | 同 `03`；注意桌面 headless ~50Hz rAF 天花板不能用 FPS 当主裁判（`06`/`08`） |
| 回退探测与熔断（M2 接入前置规范在本文冻结） | 回退探测复杂度 **O(变更槽数)**；**严禁每帧拼全树签名**；**同组件 1 秒内 L3 回退 >5 次则钉在 L3 至离屏** | `SEC_PROP_MAP`/`SEC_VAR_INDEX`/`ContextClosure` 只索引变更槽与依赖槽；槽位元数据维护每组件 `l3Timestamps` 定长环形计数（只存最近 ≤6 次 L3 时间戳或帧号，O(1) 更新；超 5 次置 `pinnedL3=true` 直至该实例离屏/销毁再清除） | 执行机制与 DOM 外壳交接见 [05-DOM-BRIDGE-AND-FALLBACK](05-DOM-BRIDGE-AND-FALLBACK.md) |

补充：M2 真游戏 opt-in 目标（在本文只登记不作本篇验证承诺，统一口径）：`clash-royale + boxhead` 首选、`brick-breaker` 备选；`windowValid=true` 下冷卡组峰值 `frameMs ≤20–25ms`、冷卡组点击→完整上屏总墙钟 **≤40–50ms**（对照 `row.t` `115.7ms`），**同时报告峰值 `frameMs` 与总墙钟、严禁混用**；与原版 Chrome 同游戏源码双跑 P0 行为对拍 **100%** 通过；9 款游戏安全巡检 `pageerror = 0`。内部增强门 `delta>4=0/maxDelta≤2` **仅**用于 IR 新路径与旧路径同引擎停稳对拍；对 Chrome 原版一律用 paint/inkMass/blob 判据并报告 AA 差异。

### 9.2 本文机制的验收责任清单（逐机制防漏自检）

| 机制（本文章节） | 验收指标位置 | 像素等价风险点位置 | M1 最小验证实验位置 |
|---|---|---|---|
| 源码模板主键与 `variantKey`/`ListSlot`（§1） | §1.4 四条验收指标 + M0a/M0b 覆盖门表 | §1.4 风险①–④ | §1.4（手牌/slot/收藏 + 4 种详情长度 + 9 项超限回退） |
| 外部依赖闭包与 40 断点变体表、`+`/`~`/`:has()` 回退（§2） | §2.3 验收①–④ | §2.3 风险①–④（含变量传递闭包、transform/color transition） | §2.3（5 类闭包正交扰动矩阵 + 运行时注入 `+`/`:has()`） |
| 五类槽位（`TextSlot`/`intrinsicWidthIsolation`、`ImageSlot`、`ProgressSlot`、`StateSlot`、`VisibilitySlot`）（§3） | §3.6 五槽位验收表 | §3.6 五槽位风险表（含 `.08s linear` `--p` 过渡、彩色位图 RGBA、固有尺寸图片、display/visibility 区分） | §3.6 五个槽位对应最小实验（全部要求 DPR=1/2 与双靶像素判据） |
| 46 条伪元素离线展开内建绘制子槽（§4） | §4.3 验收①–⑤ | §4.3 风险①–⑤（含跨选择器 `content` 合并、`.hand` 关闭条件、流内伪盒 LAYOUT） | §4.3（6 个代表伪元素模板、DOM 下标不变断言、双靶对拍） |
| CSS 属性 → 字段偏移与 `LAYOUT/GEOM/FIELD` 映射（§5） | §5.4 验收①–④ | §5.4 风险①–⑥（含 `srcA²` 双乘 alpha、border-width 内缩、84 键漏项、drop-shadow 缺口） | §5.4（属性矩阵板同值/变值写入与双靶像素验收） |
| CSS 变量反向索引（`--p`/`--rarity`/`:root --accent`）（§6） | §6.3 验收①–④ | §6.3 风险①–⑥（含嵌套 `var` 传递闭包、简写解构、`!important` 守卫、读回一致性） | §6.3（120 帧 `--p`、离散/非离散 `--rarity`、5 套 `--accent` 无关实例 0 写验证） |
| `statePatch` 字段补丁与幂等覆盖（§7） | §7.4 验收①–④ | §7.4 风险①–⑤（非幂等链、16B `+8` 偏移、`valueType`/`SET_VISIBLE` 参数长度、tween 起点） | §7.4（纯 Node M14 oracle 逐字节对拍 + 浏览器 12 组合 500 次随机序列切换） |
| `AIR1` 纯数据二进制格式与零拷贝加载（§8.1–§8.6） | §8.6 验收 1–4（含无 TextEncoder/Decoder 测试与内存零拷贝验证；M14 `test/ir/` 已部分落地） | §8.6 风险①–⑥（大小端、`Uint8Array` 偏移对齐、`sectionType` 当下标、`elementStride` 单位） | §8.6（纯 Node 容器/无原生编码器模拟 + Web/模拟 wx FS 两臂装载与哈希篡改负例） |
| AIR1 编译器与加载器统一字节契约（§8.7；M27 loader 已合入主仓 `db919d6`，M37 编译器已提交、合入流程中） | §8.7.3 当前 M27 已实现校验子集（stride/1:1 条数/池内偏移与模板块内越界/枚举值域/reserved 字节）+ 契约目标补齐项（`SEC_ENV_BIND`、键唯一性、外层哈希 `expected` 传入）与未知扩展宽容忽略双向测试 | 把 `ByteOffset` 当全文件偏移或元素下标、`templateId` 编译器默认值不一致或误传字符串 registry、`templateKeyU32` 误当字符串池索引、`variantOfTemplateId` 误填任意 ID 而非行下标、`minBits/maxBits` 误按整数位型解释、`viewU32(sectionType)` 当下标、误以为 loader 会校验 `SEC_ENV_BIND` 或自动递增 `irStats` | M27 `test/ir-loader/` round-trip 与负例测试已在主仓落盘；M37 合入后由 M37 编码 → M27 装载 round-trip 逐字段对拍 + 显式对齐 `templateId` 约定 + 外层补齐 `SEC_ENV_BIND` 与哈希/回退测试 + 追加未知 `sectionType` 正例宽容忽略 |

### 9.3 本文标记为【未证实待验】/【估算/推断】的关键不确定点（M0/M1 必须闭环）

1. 【部分已实测、运行时 IR 覆盖仍待验】**源码 `templateSourceId` 覆盖率与运行时 L1 命中**：M0a（`tools/m0/analyze.mjs`）已完成三组权重静态估算（合并池最保守循环下界=1 Top-10/20/50 = 58.82%/76.47%/100%，最保守 Top-50 100% ≥60% 判静态支持）；M0b（`tools/m0b/`）已完成原版 Chrome 真实交互轨迹 DOM 写入采样与**模板形态归因**（`componentMatched` 与 `unmatched` 为【实测】，L1/L2/L3 比例为【估算】）。尚未闭环的是：① 运行时逐 `templateSourceId` 的来源栈 Top-50 实测占比表（区别于形态匹配归因）；② 经 DOM 桥 + `mountIR` 实际运行时的 L1 命中比例、L3 回退频率与熔断触发率（M24 keyed reconcile、M27 loader 以及 M35 `mountIR` 原型、M36 DOM 桥代码均已合入主仓，但 M35 原型未接布局内核且未接真游戏 DOM 桥，仍待桥接与 `mountIR` 在真游戏端到端集成后验证）。
2. 【未证实待验】**外部依赖闭包的漏维率**：本文闭包维度来自静态规则扫描；`currentColor` 跨层链、祖先 CSS 动画色（`inheritedAnimatedColorOf`）、容器查询 `@container`（`compile.js:452-464` 保留容器条件、运行期尺寸变触发级联）与动态 `font-size` 继承组合在 M1 闭包扰动自检前无法保证 0 漏维。首版规则：`@container` 容器查询命中的模板节点 `closureIncomplete=true` 走局部容器规则重算（本文统计聚焦 `@media` 40 个断点，容器查询另按闭包动态维处理并标回退路径）。
3. 【估算/推断】**预烘字宽表跨 OS/微信命中与 `intrinsicWidthIsolation` 覆盖率**：字体指纹抽样校验能否在 Windows 构建机与目标运行机稳定判等、多少数值/标签槽能静态证明定宽封闭，需 M1 实测。若微信真机字体与构建机不同（`wx.loadFont` 全仓未接入现状，`04`/`07` 详述），预烘 advance 表在 wx 上大概率整表降级到运行时字级 advance 缓存——单槽 `measureText=0` 硬门在 wx 非匹配字体下能否通过字级缓存预热保证，属【未证实待验】，M1 报告必须分「字体指纹匹配」与「不匹配走字级缓存」两臂分别报告，不可混报。
4. 【估算/推断】**`--p` 直写的 0.05ms 预算与 `.08s` 过渡精度**：10 段圣水写 10 次含 9 次同值短路，IR 单段写 1–2 个 float + 过渡插值预计远低于 0.05ms，但含 DOM 桥读回与包装计时开销后的真实 p99 需 M1 实测。`.08s linear` 过渡插值公式与 CSS transition 起始时刻（CSS 在样式重算帧对齐时间戳 vs JS 写值时刻）若存在一帧起点差，可能导致非停稳帧中间像素差——M1 验收必须**同时**做停稳对拍与非停稳时间点采样记录，明确停稳门通过不等于每一帧过渡时刻零差。
5. 【估算/推断】**`statePatch` 与变量扇出在真组件上的压缩体积**：每字段 entry 16B、`SEC_VAR_INDEX_FANOUT` 每消费字段 36B，未压缩 `.bin` 单款几十 KB–200KB 是静态推算；M0a/M1 离线打包实测后冻结每款 raw 字节硬上限并加入构建 fail 门，若膨胀主要来自全量 `statePatch` 可变字段全集覆盖，则优先按模板聚类共享公共前缀 patch 段，**不**引入运行期 inflate 压缩换包体。
6. 【代码实证/已按合入后同步】M14 `container.mjs`/`slots.mjs`/`lk2-patch.mjs`/`bytes.mjs` 已合入 `tower-base-20261224` 的 `audit/src/ir/`（M14 合入提交 `af61361`）；本文 §7.2/§8 对 M14 的行号与签名引用（`slots.mjs` 全部引用、`bytes.mjs`、`container.mjs`、`lk2-patch.mjs`）已按合入后 `audit/src/ir/` 实测同步，本文 `container.mjs:231` 的扁平视图长度语义与 `sectionByType` 用法（`container.mjs:210-212`）均按合入后版本写明。若后续 M14 代码再修订导致 API/行号变化，须重跑 §8.6 的接口自检并同步修订本文行号/签名引用。
