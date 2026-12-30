# 03 — 渲染与实例合批规范（Rendering & Batching）

> 适用范围：`audit` 保留态实例批渲染、完整 `batchKey` 与固定实例槽 `order/IB` 合批、矢量批 A 与纹理/字形批 B、硬件 stencil 裁剪与 `clipSetId`、三个离屏 pass 岛与单叶颜色矩阵 filter 直算、3D `<canvas>` 叠放契约、WebGL1 兜底。组件模板、槽位字段与 `VecInstance`/`TexInstance` 字节偏移定义见 [02-IR-SPEC-AND-SLOTS](02-IR-SPEC-AND-SLOTS.md)；布局与文本度量见 [04-LAYOUT-AND-TEXT-PIPELINE](04-LAYOUT-AND-TEXT-PIPELINE.md)；DOM 桥与 L1/L2/L3 回退执行见 [05-DOM-BRIDGE-AND-FALLBACK](05-DOM-BRIDGE-AND-FALLBACK.md)；质量门与干净锁窗口径见 [06-QUALITY-GATES-AND-MILESTONES](06-QUALITY-GATES-AND-MILESTONES.md)；微信平台约束见 [07-WEIXIN-PLATFORM-CONSTRAINTS](07-WEIXIN-PLATFORM-CONSTRAINTS.md)；基线差异档案见 [08-BASELINE-DIVERGENCES](08-BASELINE-DIVERGENCES.md)；当前状态与路线图见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)；工程手册见 [10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)；证据台账见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)（文档白名单共 13 篇 `docs/*.md`：`00`～`11` 与 `DECISIONS.md`，另含根级 `README.md` 与 `AGENTS.md`）。M21 WebGL2 批 A 原型实测见本文 §13。

> **现状对齐（wave3，2026-12-29）**：本文三模式机/present-split/隔离桥等旧渲染章节为历史规范，统一 WebGL2 pass 图已合入（#264）且 stencil 已收敛单一实现（#279：按 hunk 回退 #265 renderer 内联版、恢复 `src/air-render/stencil-clip.mjs` 栈实现，保留空区域 NEVER 语义），group FBO composite hook 已合入（#275）；旧 `src/render-plan`/`src/scene-assembler` 已删（F-3a #285、F-0 #280），活路径为唯一 pass 图。现时状态见 `docs/09` §0.1b / `docs/11` §0.1d【代码实证】。

> **2026-12-30 状态指针（as-of base `6ac5cc6`，M263）**：本文为渲染/合批规范正文；当前合入状态（统一核心 v1 1,722,438 B / 112 exports / ABI 1 / `0x7e`、v2 `dist-v2` 2,293,158 B / 159 exports / ABI 2 / `0xffe`、**v3 `dist-v3` 2,315,944 B / 175 exports / ABI 3 / `0x1ffe`**；render-plan kernel 134,954 B / 46 exports 含 **M258 伪元素 node kind 2 slice（features 25–28）**、M243 abi-v3 segment consumers；新 `audit-hit-kernel`/`audit-svg-kernel`/`audit-anim-kernel` crate 与 M214/M225/M226 生产适配；**Web/wx/tools 已切 ABI v3 `dist-v3`（M256）**）与 M259–M262 在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l（上一轮 as-of `e415afee4` 见 §0.1k、`e6e223f7` 见 §0.1j）；下方 wave3 注记为 `91e94d153` 时点快照保留。
>
> **2026-12-30 状态指针（上一轮，as-of base `e415afee4`，M246；已被上方 supersede，原文保留）**：本文为渲染/合批规范正文；当前合入状态（统一核心 v1 1,655,589 B / 112 exports / ABI 1 / `0x7e`、v2 `dist-v2` 2,197,205 B / 159 exports / ABI 2 / `0xffe`；render-plan kernel 124,727 B / 46 exports 含 M206/M210/M231 abi-v2 扩面；新 `audit-hit-kernel`/`audit-svg-kernel`/`audit-anim-kernel` crate 及 M214/M225/M226 生产适配；Web/wx 已切 ABI v2 `dist-v2`）与本波在途见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k（上一轮 as-of `e6e223f7` 快照见 §0.1j）；下方 wave3 注记为 `91e94d153` 时点快照保留。

## 0. 基线、双像素靶契约与统一硬门

### 0.1 基线与证据分层【代码实证】

- typora 基线 commit **`c8b2f0486828f30492b4a9345bcd1f486a4a868e`**（短 sha **`c8b2f04`**，PR #284），只读工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`（已实测 `git rev-parse HEAD` 为该值）。代码引用写相对 typora 仓根的 `路径:行号`（默认均在 `c8b2f04` 实测核对）；游戏引用写 `games/<id>/...:行号`（只读子仓版本同 `02` §0.1：`clash-royale` `e75e363`、`boxhead` `069f3d2`、`sheep-sheep` `df3e7e0`、`brick-breaker` `9ca408f`）。
- 配置入口环境变量：`AUDIT_TYPORA_ROOT`（默认解析到 `audit` 同级 `../typora-wt-audit`，锁定清单 `audit/typora-baseline.json`）与 `AUDIT_GAMES_ROOT`（默认 `../games`；worktree 中空 submodule 目录回退经 git common-dir 定位主仓根，规则同 `02` §0.1）。
- GitHub 目标仓 `Fzcpp/audit`（**public 公开开源仓**，<https://github.com/Fzcpp/audit.git>，ADR-022 由私有转公开），许可证 PolyForm Noncommercial 1.0.0（与主仓 `lowpoly-game` `LICENSE` 正文一致；`package.json` `private: true` 仅防误发 npm）。本地路径 `D:\Projects2027\lowpoly-game\audit`；Tower 模式下作为本地集成分支 `tower-base-20261224` 的普通目录 `audit/**` 跟踪（不进根仓 `main`/`origin/main`、不改根仓 `.gitmodules`/`.gitignore`/gitlink、不触发 Pages CI），每次 Tower 合并后由 Chief 同步发布到 `Fzcpp/audit`（独立 git 历史），本地 `lowpoly-game/audit` 同时维护指向 `Fzcpp/audit` 的独立 `.git`。
- 标记约定：【代码实证】在锁定代码或原始 JSON 上直接核对/复算；【估算/推断】由代码与旧 profile 外推、未经新浏览器计时验证；【未证实待验】必须由 M0b/M1 浏览器实验闭环。本阶段未启动浏览器、未跑任何渲染测试。
- `c8b2f04` 判定语料 `conformance/cases.json` 实测 **208 例、`next = 221`**；旧文档文首历史计数不作为门分母。

### 0.2 双像素靶契约（防止把内部对拍标准错套到 Chrome，或借「修 bug」洗绿回归）

【代码实证/规范契约】`audit` 同时面对两个不同光栅基准，所有机制验收必须显式标明在用哪一个靶，严禁混用判据：

| 靶 | 比较对象 | 像素判据（不放宽） | 几何/字体判据 | 适用范围与例外处理 |
|---|---|---|---|---|
| **靶 A：同引擎内部对拍** | `IR 新路径` vs `typora 旧管线`（同一引擎两臂） | **停稳态 `delta>4 = 0`、`maxDelta ≤ 2`**（对纯几何、无解析 AA 分歧的保持集，内部开发自测可加严到 `diffPixels = 0`） | 盒容差 **≤ 0.5px**（对 Chrome 盒对比同用 ≤0.5px；对旧管线内部保持集几何按各自声明）、**`DPR=1` 与 `DPR=2` 双测** | 用于验证实例化合批、`clipSetId`、order 重放、pass 岛重构本身没有引入渲染变化。**只用于停稳对拍**：动画过渡中点帧若时间戳未严格对齐，不用停稳门判 FAIL 也不拿中点帧冒充停稳绿 |
| **靶 B：原版 Chrome 等价基准** | `IR` vs **原版 Chrome 跑同一游戏源码** | **golden 只来自原版 Chrome**（绝不从 typora 或 IR 自身重生成期望值）；沿用现有 **paint / inkMass / blob** 判据，**`inkMassMax = 0.15` 不放宽**；**如实报告 AA 差异**（MSAA 离散子像素模板 vs 解析 SDF 连续 alpha、glyph 光栅差异等） | 盒容差 **≤0.5px**（M1 门）；DPR=1 与 DPR=2 双测 | 跨光栅器存在固有 AA 残差，因此不套用靶 A 的 `delta>4=0/maxDelta≤2` 作跨 Chrome 硬门；M2 真游戏另加行为对拍（`06`） |

**基线保持集（E1）与缺陷修正集（E2）分离原则**【代码实证/规范契约】：本篇要求保留现行正确行为，同时修正若干已坐实的基线偏差（如组 `opacity` 在 `pushLevel` 中未开 `layerMode` 且非 `directPresent` 分支时：片元着色器输出**非预乘**颜色，经 `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)` 对 RGB 与 alpha 同因子写入组 FBO，导致 **RGB 单次预乘而 FBO alpha 通道按 `srcA²` 累积**，合成后组 alpha 偏低、背景透出过多，**不是 RGB 重复乘方也不是颜色变深**；以及 url 背景 `setClip` 新数组连带把 `STENCIL_TEST` 关掉后本元素后续 border/inset 失去祖先模板裁剪，见 `renderer.js:4465-4500` 与 §1.3、§6.2）。修正项在 E2 用例上**本来就应与旧管线像素不同**，若把「IR vs 旧管线 `delta>4=0`」硬套在 E2 上就会逼迫实现保留 bug：

- **E1 基线保持集**：常规 rect/圆角/单色环/边框/渐变/图片/文字/普通祖先圆角裁剪与常规顺序场景 → 严格执行靶 A（IR vs 旧管线停稳 `delta>4=0/maxDelta≤2`）+ 靶 B（Chrome paint/inkMass/blob/inkMassMax ≤0.15、盒 ≤0.5px）。
- **E2 缺陷修正集**：专门包含「组内半透明重叠 alpha」「url 背景后接 border/inset 且触及祖先裁剪边界」等修正点的用例 → 以**靶 B（Chrome 原版 golden 的 paint/inkMass/blob 与盒判据）**为通过判据；对靶 A 只要求证明**差异像素全部落在预期修正区域内**，并单独列出修正前后新旧像素对照数据，绝不把 E2 的跨旧管线差异混进 E1 的 `delta>4=0` 统计。E2 的判定规则与差异区域掩码在 `06` 冻结并纳入 `DECISIONS.md` 记录。

### 0.3 M1 渲染相关统一硬门（真实 GL 原型计数，非 `scene.drawCalls`）【统一口径】

【代码实证】为什么不能用 `scene.drawCalls` 当 GL 门指标：`scene.js` 的 `drawCalls` 只是 `drawItem` 调用计数（`src/page/scene.js:4058-4059` 每次 `drawItem` `drawCalls += 1`；`buildRun` 内循环也调 `drawItem`（`scene.js:4155`），但 `drawLayer` 段贴图不走 `drawItem`、单 item 内 `renderer.draw` 也可能产生多次 GL draw），返回值在 `scene.js:4576` 作为 `drawCalls` 上报——它与真实 GPU draw 次数严重脱钩（如 Pass A 卡组 `scene.drawCalls` 约百级，而真实非 Three GL draw 在重烘窗口是 92.3/帧、段缓存全命中窗口又远低于此）。M1 硬门因此**只认包装 WebGL context 的原型级计数**：

- 计数器枚举与防自欺规则：包装器必须**同时枚举并统计全部 4 个绘制入口方法**：`drawArrays`、`drawArraysInstanced`、`drawElements`、`drawElementsInstanced`（总称 `glDrawCallsTotal`；若只统计名字带 `drawArrays` 的方法，本篇 `drawElementsInstanced` 主路径会被统计成 0 形成「零 draw 假绿」）。另分别统计 `useProgram`、`bindFramebuffer`、`framebufferTexture2D`、`copyTexSubImage2D`、`blitFramebuffer`、`bufferSubData`、`texImage2D`、`texSubImage2D`、`uniform1f/2f/4f/uniform4fv` 等分项供定位。
- **剔除 Three 的方法**：在 `WebGL2RenderingContext.prototype` / `WebGLRenderingContext.prototype`（或注入包装代理）上统一拦截方法，维护线程内区间标签 `globalThis.__auditGlCountScope`：IR 渲染器在自己的绘制提交入口把 scope 设为 `'audit-ui'`、出口恢复 `'game'`（Three 3D 游戏逻辑在其自身 rAF/tick 中跑时 scope 保持 `'game'`）。包装器按 scope 分桶累加，主门只读 `'audit-ui'` 桶，同时**单独输出 `'game'`（Three）桶计数作旁证**，证明被剔除的 Three draw 数非 0（防止把包装器没挂上导致的 0 当通过）。负例自检：人为在 `'audit-ui'` 区间内额外发 5 次 `drawArrays`，门计数必须精确 +5 并判超门 FAIL。
- 计数口径包含 `setClip` 模板绘制、`buildRun` 内所有 draw、组/pass 岛内部 resolve 合成 quad 与模糊 `boxPass` draw（因为全部在 `'audit-ui'` 区间内调用 GL），**不允许把离屏子 pass 的 draw 移出统计区间**（防「把 FBO 内部 draw 藏到计时/计数窗外」的作弊）。
- `drawMs` 计时口径：`performance.now()` 在 IR 绘制提交段起点/终点差（CPU 提交耗时，含 CPU 侧实例打包、状态设置与 GL 命令入队），**同时报告 `gpuMs`**（沿用 `EXT_disjoint_timer_query_webgl2` 查询机制并处理 `GPU_DISJOINT_EXT`，基线实现见 `src/gl/renderer.js:2320-2335`；不支持 timer query 的平台显式标 `gpuMs: null (unsupported)` 并说明，禁止填 0 冒充）与 **rAF 帧间隔 p95**。

统一 M1 渲染硬门数值（全系列一致）：

| 场景与硬门项 | 阈值（不放宽） | 场景定义与对照基线 |
|---|---|---|
| 对战（IR 全直绘实例批，去 `runCache` 段概念）**无实时 backdrop** 的 GL draw/帧 | **≤ 40** | `mountIR` 挂载 M1 场景②（对战 HUD + 手牌，约百项原语规模）或对应标准场景，3D 画布 Three 部分由 `'game'` scope 剔除，UI 全部原语计入 `'audit-ui'` |
| 对战**保留 2 个实时 backdrop** 的 GL draw/帧 | **≤ 120** | 同场景开启 2 个真实采样的实时 backdrop-filter 元素（backdrop 岛按 §5.2 局部化共享快照，不是把 backdrop 关掉凑数） |
| 卡组滚动**预烘/静态 backdrop** 的 GL draw/帧 | **≤ 45** | `mountIR` 场景①（卡组静态骨架 + 卡牌列表，对应约 174 item 滚动压力级）在 backdrop 背景可预烘/静态模式滚动轨迹 |
| 卡组滚动**保留实时 backdrop** 的 GL draw/帧 | **≤ 100** | 同场景保留实时 backdrop 滚动轨迹（含分数位移与粗跳两种轨迹分量） |
| 卡组滚动 CPU `drawMs` 均值：**实时 backdrop** | **≤ 2.2 ms**（同时报告 `gpuMs` 与帧间隔 p95） | 上述滚动窗均值；当前干净 OFF 基线 `drawMs` 均值约 5.3ms（其中 `buildRunMs` 约 4.5ms）作参照 |
| 卡组滚动 CPU `drawMs` 均值：**预烘 backdrop** | **≤ 1.0 ms**（同时报告 `gpuMs` 与帧间隔 p95） | 同上 |

统一性能基准账本（跨文档一致，非本篇新测）：`eb90fb9` off 臂、`windowValid=true`、390×844 下，峰值 `frameMs` 冷卡组 **97.5** / 冷对战 **48.6** / 稳卡组 **72.0** / 稳对战 **34.2 ms**；互斥五元组 `Lp=layoutMs-kernelMs` **47.9/25.9/39.65/22.25**、`K=kernelMs` **9.9/4.2/9.2/2.4**（纯 `wasmMs` **5.2/2.7/4.45/1.35**）、`C=collectMs` **16.4/7.4/12.65/3.85**、`D=paintMs-collectMs` **22.8/11.0/8.95/4.8**、余量 **0.6/0.2/0.6/0.1**；峰值帧外 `syncMs` **10.9/9.3/6.0/5.7**，rAF 对齐/观测间隙 **~6.8/~13.9/~10.45/~14.2**，`row.t`（点击→见峰值帧）**115.7/72.7/86.95/53.35 ms**。`#254` backdrop 边缘修复后主线未重测四块切屏，**M0b 必须重测**。M1 冷挂载另有峰值 `frameMs ≤20ms` 门、定宽数值 HUD L1 `kernel_step=0`/`measureText=0`/单槽 JS `≤0.05ms` 门（完整 M1/M2 门表见 `02` §9.1 与 `06`）。

关于滚动 FPS 与 perf-cases 现状的统一口径【代码实证】：

- 皇战卡组滚动 `26.1fps` 来自非干净窗（加锁时 `preChromeCount=16`）；干净窗 OFF 基线 touch **~49.03fps** / js **~50fps**，已顶本机 headless **~50Hz rAF 天花板**（`frameMs ~8.4ms`、`drawMs ~5.3ms`、`buildRunMs ~4.5ms`；touch 精确中位见 `.team/work/perf/ab-scroll-offset-cache.md` 与 `pr279-analysis-digest.txt`：`rafFps.med=49.03`、`frameMs.med=8.4`、`drawMs.med=5.27`、`buildRunMs.med=4.55`）。所以桌面 headless FPS 对内部绘制省工钝感，M1 主裁判用上面的 **GL draw 真计数 + CPU `drawMs` 均值 + `gpuMs`/帧间隔 p95 同报**，FPS 只作并列参考。
- `c8b2f04` 的 `perf-cases` 已历经 #282（`3381a03` v2 反假实验）、#283（`7d257d4` `metrics-adapter` 对齐官方 `__typoraMetrics`）、#284（`c8b2f04` 强化 `--gate` 预算/render 断言与 `--exclusive` 锁生命周期）三次升级，**已修好的部分如实承认**：`__typoraMetrics` 优先作为指标源（`perf-cases/lib/metrics-adapter.mjs:143,159,204`）；`--gate` 只评估 `confirmed:true` 预算（`perf-cases/lib/gate.mjs:203-217,242`）；`--exclusive`（`perf-cases/run.mjs:25`）记录锁前槽位与 `preChromeCount` 并纳入 `computeWindowValid`（`run.mjs:87-98,635-652`），`gate.mjs:192` 也硬查 `t.preChromeCount === 0`。**仍未标定的现状**：`perf-cases/budgets.json` 中仍只有 1 条 `confirmed:true`（`composed-scroll-layers` 的 `mutationsDelta.added`），另外 2 条引擎均值 `runBuilds` 与墙钟 `raf.p95` 项仍为 `confirmed:false`（`budgets.json` note 明写待独占标定）。因此 M1 渲染硬门不拿这 2 条未 confirmed 项充当裁决依据，直接用本规范自包装的 GL 原型计数器与干净锁窗计时直测；完整 perf-cases 门治理见 `06` 与 `08`。

## 1. 现行渲染成本实证（基线 `c8b2f04` 代码 + Pass A 原始 JSON）

### 1.1 14 个 shader program 全表【代码实证】

【代码实证】基线 `src/gl/renderer.js` 共有 **14 个 program**：7 个启动 eager 编译（`EAGER_PROGRAM_SPECS` 数组在 `renderer.js:726-734`，支持 `KHR_parallel_shader_compile`（`renderer.js:739-741`）后台并行 kick，句柄在 `renderer.js:2358` 一次性解构赋给 `shader, polyShader, insetShader, texProgram, gradProgram, compositeProgram, shadowBlitProgram`），7 个按首次使用惰性编译（lazy，经 `ensure*` 内调用 `program()`（`renderer.js:709-724`）创建并缓存句柄）。除 `GLYPH_BATCH` 外，其余 13 个 program 的顶点属性都只有 `a_pos`（`vec2`，`divisor=0`），共享 4 顶点缓冲 `[0, 0, 1, 0, 0, 1, 1, 1]`（`renderer.js:2360-2362` 创建 `buffer`；全屏缓冲 `fullscreen` 用同值数组另建于 `renderer.js:2979-2981`）。

下表 `u/槽` 列含义经源码静态提取独立复核（与审计探针一致）：`u` = 去重后的 uniform 变量名数（数组按 1 个变量名计；所有声明的 uniform 在这 14 个 shader 中均被活跃引用），`槽` = 按 `mat3` 计 3、`mat4` 计 4、数组按元素个数展开、其余类型（含 `vec2`/`float`/`sampler2D`）计 1 的 vec4 等效槽位数；`v` = 顶点 `out` 与片元 `in` 匹配的 varying 数。每行给出**直接核对过的行号锚点**（shader 常量起始行、`program` 创建行、主绘制 `draw*` 行）：

| # | Program（vertex + fragment 常量行号） | 用途与片元核心规则 | `u/槽`，`v` | attribute | program 创建行与时机 | 主 `draw*` 行号与所属 helper |
|---:|---|---|---|---|---|---|
| 1 | `VERTEX`（`:21`）+ `FRAGMENT`（`:42`）（rect） | 圆角矩形/纯色解析 SDF：直边硬 `step`（`:64`），圆角 `clamp(0.5-d)`（`:68,72`），支持 `u_covPow`（`:81`），输出直通 rgb（`:82`） | 13/15，v=1（`v_pos`） | `a_pos` | `EAGER_PROGRAM_SPECS` 第 1 项 `:727`，句柄解构 `:2358`（eager） | `gl.drawArrays` `:3191`（`fill`，`:3152`） |
| 2 | `POLY_VERTEX`（`:481`）+ `POLY_FRAGMENT`（`:503`）（poly） | 四顶点梯形多边形（边框四角切分）：直接输出 `u_color`（`:508`），**无 shader AA** | 8/10，v=0 | `a_pos` | spec `:728`，解构 `:2358`（eager） | `gl.drawArrays` `:3887`（`fillPoly`，`:3875`） |
| 3 | `VERTEX`（`:21`）+ `INSET_FRAGMENT`（`:86`）（inset） | 圆角环/边框/inset 环：外 `rounded` 乘 `(1-hole)`（`:161-163`），直边也用 `clamp(0.5-d)`（`:121`），含周长弧长虚线 `dashCoverage`（`:132-159`） | 22/24，v=1 | `a_pos` | spec `:729`，解构 `:2358`（eager） | `gl.drawArrays` `:3935`（`insetFill`，`:3890`） |
| 4 | `VERTEX`（`:21`）+ `TEXTURE_FRAGMENT`（`:215`）（tex） | 图片/SVG/纹理单 quad 贴图：纹素中心 clamp（`:231`），`sampled` 乘 `u_tint` 与 `u_opacity`（`:233`） | 11/13，v=1 | `a_pos` | spec `:730`，解构 `:2358`（eager） | `gl.drawArrays` `:2778`（`fillTexture`，`:2743`） |
| 5 | `VERTEX`（`:21`）+ `GRADIENT_FRAGMENT`（`:341`）（grad） | linear/repeating-linear/radial 解析渐变：`stops` 上限 8（`fillGradient` `:2964`），`mixPremul` 插值（`:400`），`u_kind==1` 做 `mod` repeat（`:421`），带圆角 coverage（`:425-426`） | 22/38，v=1 | `a_pos` | spec `:731`，解构 `:2358`（eager） | `gl.drawArrays` `:2976`（`fillGradient`，`:2942`） |
| 6 | `FULLSCREEN_VERTEX`（`:511`）+ `COMPOSITE_FRAGMENT`（`:521`）（composite） | 普通纹理原样/按 `u_opacity` 贴回（inset 擦除孔合成等） | 1/1，v=1（`v_uv`） | `a_pos` | spec `:732`，解构 `:2358`（eager） | `gl.drawArrays` `:3872`（`composite`，`:3860`）；`present` 非 `directBlit` 分支也用 `compositeProgram` 于 `:4854` |
| 7 | `SHADOW_BLIT_VERTEX`（`:440`）+ `SHADOW_BLIT_FRAGMENT`（`:460`）（shadowBlit / blitShadow） | 阴影缓存贴回、段图层贴图、模糊结果贴回；支持屏幕空间 UV（`u_screenUv` 见 `:436-438` 注释）与 `u_uv` 区域映射 | 8/10，v=1 | `a_pos` | spec `:733`，解构 `:2358`（eager） | `gl.drawArrays` `:4010`（`blitShadow`；`drawLayer` 经 `:4377` 调 `blitShadow`） |
| 8 | `BACKDROP_VERTEX`（`:238`）+ `BOX_FRAGMENT`（`:251`；GL1 版 `BOX_FRAGMENT_GL1` `:274`）（box） | 1D 可分离盒式模糊趟：外阴影 σ≥2 的盒核与 backdrop 盒模糊链；带 `u_uvClamp` 边界 UV 钳制（`:256,264` 及 GL1 `:278,286`） | 4/4，v=1 | `a_pos` | `ensureBoxProgram`（`:2410`）内 `:2412`（lazy） | `gl.drawArrays` `:2512`（`boxPass`，`:2495`） |
| 9 | `BACKDROP_VERTEX`（`:238`）+ `BACKDROP_FRAGMENT`（`:294`）（backdrop / 高斯） | 可分离高斯（±21 tap 口径）：外阴影 σ<2 高斯模糊趟（代码注释口径，见 `:236` 附近说明与 `blurShadow` `:3488` 分支） | 3/3，v=1 | `a_pos` | `ensureBackdropProgram`（`:2424`）内 `:2426`（lazy） | `gl.drawArrays` `:2487`（`backdropPass`，`:2472`） |
| 10 | `GLYPH_BATCH_VERTEX`（`:173`）+ `GLYPH_BATCH_FRAGMENT`（`:198`）（glyphBatch） | **唯一实例化批**：同一图集多 quad 画入，实例属性 `a_rect/a_uvRect/a_clamp` 各 1 个 vec4（`divisor=1`），`u_tint` 为 uniform（`:204,212`） | 7/9，v=3（`v_uv/v_uvRect/v_clamp`） | `a_pos` + 3 实例 `vec4` | `ensureGlyphBatch`（`:2785`）内 `:2792`（lazy） | **`gl.drawArraysInstanced` `:2909`**（全文件唯一实例化 draw，`:2909`） |
| 11 | `VERTEX`（`:21`）+ `TEXTCLIP_FRAGMENT`（`:316`）（textClip） | `background-clip:text`：背景层 FBO 与字形 alpha 遮罩双纹理合成（`TEX_BASE` 与 `TEX_BASE+1` 两单元，`renderer.js:3118-3123`） | 10/12，v=1 | `a_pos` | `ensureTextClip` 内 `:3081`（lazy） | `gl.drawArrays` `:3124`（`fillTextureClipped`，`:3099`） |
| 12 | `FULLSCREEN_VERTEX`（`:511`）+ `GROUP_FRAGMENT`（`:531`）（group） | `opacity` 组贴回：`src.rgb * u_opacity, src.a * u_opacity`（`:540`），配 `ONE, ONE_MINUS_SRC_ALPHA`（`:3657`） | 2/2，v=1 | `a_pos` | `ensureGroupProgram`（`:3524`）内 `:3526`（lazy） | `gl.drawArrays` `:3667`（`compositeGroup`，`:3642`） |
| 13 | `FULLSCREEN_VERTEX`（`:511`）+ `MASK_FRAGMENT`（`:546`）（mask） | `mask` 组贴回：双纹理（组纹理 + mask 纹理）按 alpha/luminance 模式与 `inv` 矩阵采样 | 7/9，v=1 | `a_pos` | `ensureMaskProgram`（`:3613`）内 `:3615`（lazy） | `gl.drawArrays` `:3808`（`compositeMask`，`:3783`） |
| 14 | `FULLSCREEN_VERTEX`（`:511`）+ `EFFECT_FRAGMENT`（`:577`）（effect） | 元素级 `filter` 颜色矩阵链（最多 `FILTER_MAX_OPS = 8` 步，`:1540,609-617`，每步后 `clamp`）+ `u_filterAlpha` + 自身 `clip-path` 覆盖率（circle/inset/ellipse/polygon `:619-653`）离屏合成；反预乘后重预乘（`:607-608,654-655`） | 14/52，v=1 | `a_pos` | `ensureEffectProgram`（`:3676`）内 `:3678`（lazy） | `gl.drawArrays` `:3757`（`compositeEffect`，`:3710`） |

补充代码实证要点：

- 【代码实证】除上表 14 个 program 外没有其它 `gl.createProgram` 业务调用点（`program()` 是统一创建函数，`renderer.js:709-724`；文件内 `createProgram` 出现在 `program()` `:716` 与批量并行 kick 分支 `:774`）。同一 shader 源码按「类型 + 源码」缓存在 `shaderCache` 中复用编译后的 shader 对象（`startProgramBatch` `:758-760` 一带的 `shaderFor` 逻辑），避免重复 `compileShader`，但**每个 program 绘制前仍重复 `useProgram` 和全部 uniform 上传**。
- 【代码实证】`present()` 在 `!directPresent` 且采样匹配时优先 `directBlit`（`gl.blitFramebuffer` `renderer.js:4828,4857-4859`），**0 次 draw**；仅在 `!directBlit`（如 `directPresent` 直绘模式把 UI 层叠到 three 上）时走 `compositeProgram` + `drawArrays`（`renderer.js:4847-4854`，`directPresent` 下用 `ONE, ONE_MINUS_SRC_ALPHA` 预乘叠加 `:4833-4839`）。`readPixels=0`、`finish=0`（Pass A 实测与 `gl-counts-by-arm.json` 各桶均为 0），**没有 GPU→CPU 同步回读阻塞**。

### 1.2 字形批与「按 item flush + uniform tint」回退真相（含口径勘误）【代码实证】

**结构事实**：

- 全 `src/gl/renderer.js` 中 `drawArraysInstanced` 只有两处文本命中：`:2788` 的能力检查 `typeof gl.drawArraysInstanced !== "function"` 与实际调用 **`:2909`**；**只有字形批 `GLYPH_BATCH` 走实例化**，其余所有矢量/图片/边框/渐变/阴影/组原语全是非实例化 `gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)` 单 quad 绘制。
- 字形批实例格式（`renderer.js:2783-2830`）：独立 `batchVao`（`:2798-2799`），实例缓冲 stride 固定 **`12 * 4 = 48` 字节**（`a_rect/a_uvRect/a_clamp` 各 1 个 `vec4`、`divisor=1`，`:2804-2813`）；实例化能力硬门槛为 `vao && typeof gl.drawArraysInstanced === "function" && typeof gl.vertexAttribDivisor === "function"`（`:2788`）——**WebGL1 下无内建 VAO 时直接把 `glyphBatchUnavailable` 置 true 永久回退，源码未接 `ANGLE_instanced_arrays`/`OES_vertex_array_object` 扩展**（与 `docs/WX-MINIGAME.md` 及 wx 审计一致）。实例缓冲无固定上限，按需倍增（`:2865-2866`、`:2895-2897` 初始 capacity 下限 256 float）。
- **按 item flush**：`fillTextureQuads`（`renderer.js:2835-2917`）每次被调用都现场把 `quads` 对象数组转成 scratch float 数据（`:2868-2892`，每 quad 算 12 个 float 含 `Math.min/Math.max` 纹素中心钳制 `:2884-2891`）、`bindVertexArray` + `bindBuffer` + `bufferSubData`（`:2893-2899`）、`useProgram` 与 6 个 uniform 设置 + 纹理绑定（`:2900-2908`）、一次 `drawArraysInstanced`（`:2909`），然后**恢复外层 `vao` 与 `buffer`**（`:2910-2911`）。它完全不跨 item 缓冲。且同一 item 内：
  - `glyphs.shadows` 与 `glyphs.quads` **分两次调用** `fillTextureQuads`（`renderer.js:5113,5118`），即使两者同图集、同 tint 也拆成两批；
  - `background-clip:text` 存在时**完全不走 `fillTextureQuads`**，而是 `for (const quad of glyphs.quads) fillTextureClipped(...)`（`renderer.js:5115-5116`），每字形一次完整双纹理 `drawArrays`（`renderer.js:3099-3125`）；
  - 文字装饰线 `decorations` 逐条 `fill`（`renderer.js:5120-5124`）各一次 `drawArrays`。

**回退分支与探针计数精确解剖（`renderer.js:2835-2861,2912-2915`）**：

| 分支 | 条件 | 是否计 `probe.fallbackCalls` | 是否计 `probe.batches` |
|---|---|---|---|
| 空数组早退 | `!quads \|\| !quads.length`（`:2836`） | 否（直接 `return false`） | 否 |
| 回退分支 A（计探针） | `quads.length < 2` 或 `globalThis.__typoraDisableGlyphBatch === true` 或 `ensureGlyphBatch()` 返回 null（无实例化/VAO 或开关关，`:2843-2845`） | **是**：`fallbackCalls += 1`、`fallbackQuads += quads.length`（`:2847-2849`） | 否（走 `drawFallback()` 逐 quad `fillTexture` 后 `return false`，`:2851-2852`） |
| 回退分支 B（**不计探针**） | `quads[1..]` 任一 `color` 四分量与首 quad `tint` 不全等（`:2854-2861`） | **否**（直接 `drawFallback(); return false;`，无任何 probe 写） | 否（同样产生 `quads.length` 次逐 quad `fillTexture`） |
| 成功实例化分支 | 上述都不触发 | 否 | **是**：`batches += 1`、`batchedQuads += quads.length`（`:2912-2915`） |

【代码实证】**`quad.color` 恒为 `WHITE_TINT`**：读 `src/text/glyphs.js:781`（`color: WHITE_TINT`，随后 `:783` `quads.push(quad)`）——字形 `lineQuads` 产出的每个 quad 的 `color` 都是白 tint 常量（因为字色已烘进彩色 RGBA 图集 cell，cell 键含 `fill` 与 `stroke`，见 `glyphs.js:525-526`）。因此：

1. 在当前生产字形路径下，单批次 `quads` 内各 `quad.color` 都是同一个白 tint，回退分支 B（tint 不等）**不会因字色不同触发**。
2. 所以计入 `probe.fallbackCalls` 的回退在字形实例化可用时**全部由 `quads.length < 2`（即 `quads.length === 1` 的单 quad item）触发**。

**Pass A 原始 JSON 复核与「116/157」勘误**：

数据源：`typora-perf/out/draw-collect-profile-d360c19/run-summary.json` 中 `arm === 'off'` 的 `passA` 项 `switches` 里各窗口的 `nativeProbeDiff.glyphBatch`（原始计数，非比率）。以下为直接从该 JSON 读出的两页同值窗口计数：

| 窗口（`rowCount` 为窗口帧数/页） | `batches`（成功实例化批数） | `batchedQuads`（成功批内 quad 数） | `fallbackCalls`（计探针回退次数） | `fallbackQuads`（回退 quad 数） | `fillTextureQuads` 总调用次数（`batches + fallbackCalls`） | 计探针回退占总调用比 | 平均每次回退的 quad 数（`fallbackQuads/fallbackCalls`） |
|---|---:|---:|---:|---:|---:|---:|---:|
| 冷卡组 `coldDeck`（40 帧/页） | 91 | 336 | 99 | 99 | 190 | **52.1%** | **1.00** |
| 暖卡组 `warmDeck1`（40 帧/页） | 44 | 165 | 48 | 48 | 92 | **52.2%** | **1.00** |
| 暖对战 `warmBattle1`（48 帧/页） | **157** | **613** | **116** | **116** | **273** | **42.5%** | **1.00** |
| 冷对战 `coldBattle`（48 帧/页） | 170 | 648 | 136 | 136 | 306 | **44.4%** | **1.00** |

口径勘误（必须在评审与后续实现中保持这一准确理解）：简报写「仅字形 `drawArraysInstanced` 且按 item flush + uniform tint 致 116/157 批回退」混合了三层意思，精确事实为：

- `batches=157` 与 `fallbackCalls=116` 是**互斥的两个计数器**，不是「157 批里有 116 批回退」；正确比率是 **116 / (157+116) = 42.5%** 的 `fillTextureQuads` 调用回退。
- `fallbackQuads == fallbackCalls == 116`（平均每次回退恰好 1 个 quad）+ `quad.color = WHITE_TINT` 证明：**计入探针的 116 次回退全部由 `quads.length < 2`（单 quad item）触发**，并非 tint 不等。
- `uniform tint`（`u_tint` uniform，`renderer.js:204,2904`）与**按 item flush** 的真实架构瓶颈在于：① 每个 item 调用结束立即 `bufferSubData` + draw，跨 item 的相邻文字被拆成几十次独立小调用（其中单 quad item 每次单独画 1 个实例，直接跌回 `<2` 回退的逐 quad `fillTexture` 全 uniform 流程 `renderer.js:2761-2778`）；② 变换矩阵 `u_matrix` 与 `u_origin` 也是 uniform（`renderer.js:179-181,2902`），不同变换的 item 文本也不能放进同一实例批；③ tint 作为 uniform 一旦跨 item 存在非白值差异就不能共 draw。IR 批 B 的解法是**把变换、UV、纹理/层索引、tint/opacity 全部放进实例属性**（§4.1 的 `TexInstance` 8 vec4），并**跨 item 连续攒批**，这同时消掉「单 quad item 回退」「逐 item flush」「uniform 变换/tint 限制」三个根因，而不需要把彩色字形烘成白字去染色。

### 1.3 零状态去重与 Pass A 真实 GL draw / API churn 分解【代码实证】

**零状态去重代码实证**：`renderer.js` 各绘制 helper 在每次 draw 前都无条件重做完整状态与 uniform 序列，没有「与上一次 draw 的 program/texture/blend/uniform 相同则跳过」的比较缓存：

- `fill`（`renderer.js:3152-3192`）：`useProgram`（`:3154`）→ `bindBuffer`/`enableVertexAttribArray`/`vertexAttribPointer`（`:3155-3157`）→ `uniform4f` rect、`uniform2f` canvas、矩阵、`uniform2f` size、4 次 `uniform2f` 圆角、`uniform1f` hasRadius/color/opacity/covPow 等约 13 次 uniform 调用 → `drawArrays`（`:3191`）。
- `fillTexture`（`renderer.js:2761-2778`）：同样每 quad 重设 `useProgram(texProgram)`、VAO 顶点指针、8 组 uniform 与 `activeTexture/bindTexture`，末 `drawArrays`（`:2778`）。
- `fillTextureClipped`（`renderer.js:3106-3124`）：每字形 `applyBlend()` + `useProgram` + 9 次 uniform + 双纹理单元绑定 + `drawArrays`（`:3124`）。
- `insetFill`（`renderer.js:3909-3935`）：每次 `useProgram` + 十余组 `uniform2f/4f/1f` + `drawArrays`（`:3935`）。

**`useProgram` 次数 = draw 次数的原始数据实证**：从 `.team/work/perf/draw-collect-profile-d360c19/data/passA-off-p1-profdata.json` 与 `p2` 的 `pd.gl` 计数（`gl-counts-by-arm.json` 同源聚合口径）按非 `other` draw 桶汇总除以窗口总帧数（两页帧数相加），得到每帧 `useProgram` 与所有 `draw*` 之和完全相等：

| 窗口（两页总帧数） | 非 `other` draw 桶每帧 `drawArrays` 之和 | 每帧 `drawArraysInstanced` 之和 | 每帧 `draw*` 总和 | 每帧 `useProgram` 次数 | 差值（`useProgram - draw*`） |
|---|---:|---:|---:|---:|---:|
| `coldDeck`（80 帧） | 90.075 | 2.200 | **92.275** | **92.275** | **0** |
| `warmDeck1`（80 帧） | 62.362 | 1.100 | **63.462** | **63.462** | **0** |
| `warmBattle1`（96 帧） | 72.854 | 3.271 | **76.125** | **76.125** | **0** |
| `coldBattle`（96 帧） | 84.771 | 3.542 | **88.313** | **88.313** | **0** |

即基线渲染器里**每一次 GL draw 都独立切一次 `useProgram`**（即便连续 5 个矩形用的是同一个 `rect` program 也切 5 次），零 program 状态去重。

**Pass A 各场景非 Three 真实 GL draw 分解（`off` 臂）**：

口径说明（诚实标基线差异）：Pass A 数据采集基线为 `d360c19`，**早于 B5c（PR #216 setClip 快路径与 endLayer resolve 去重）合入**；B5c 后来在正式报告 `.team/work/render/b5c-setclip-fastpath-report.md:98-100` 中实测 `setClip` 快路径命中率约 **41.9%**。因此下表的 `setClip` 模板 draw 数（35.9 等）是 **B5c 之前的基线**；M1 对比「默认开 B5c 的现行主线」时，必须在 M0b/M1 同窗对开 B5c 的基线同步插桩包装 GL 计数器取对照，不能把 92.3 当成当前默认开 B5c 基线的精确实测值。分解列取自 `gl-counts-by-arm.json`（两页均值汇总口径）并按窗口 `rowCount` 除以帧数，已用原始 JSON 复算到 3 位小数：

| 窗口（每页帧数） | `setClip` 模板绘制 draw/帧 | 直绘图元 draw/帧（不含 setClip、含 inst） | `buildRun` 内段烘焙图元 draw/帧（含 inst） | `drawLayer` 段贴图 draw/帧 | `br:fboLayer` 附带 draw/帧 | 合计（剔除 `other` 桶，精确值） | 简报约数 | 被剔除的 `other`（Three）桶 draw/帧（旁证） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 冷卡组 `coldDeck`（40） | **35.90** | **27.50**（inst 0） | **26.77**（inst 2.20） | 2.10 | 0.00 | **92.275** | **92.3（setClip 占 35.9）** | 28.35 |
| 暖卡组 `warmDeck1`（40） | 24.61 | 26.98（inst 0） | 9.80（inst 1.10） | 2.08 | 0.00 | **63.462** | **63.5** | 28.01 |
| 暖对战 `warmBattle1`（48） | 23.73 | 45.94（inst 3.06） | 3.38（inst 0.21） | 3.06 | 0.02 | **76.125** | **≈76.1** | 27.56 |
| 冷对战 `coldBattle`（48） | 27.46 | 47.19（inst 3.13） | 10.50（inst 0.42） | 3.13 | 0.04 | **88.313** | **≈88.3** | 28.13 |

洞察（与账面解释）：

- 冷卡组非 Three GL draw 里 **`setClip` 画 stencil 模板一项（35.9）就超过非段烘焙的图元直画（27.5）**：每次裁剪模板 miss 会 `clear` stencil 并对每层裁剪形状跑一次完整 `fill`（`renderer.js:4503-4509`）画圆角矩形进 stencil；段烘焙和直绘本身又带着逐 item `setClip` 与大量 uniform draw。
- 暖对战 `setClip` 仍有 23.73/帧，直绘图元 45.94/帧（含 3.06 次实例 draw，其余全是逐 quad `drawArrays`），说明稳态下模板重画与逐图元状态提交仍是持续存在的池子。
- `other` 桶主要是 3D Three 的 `drawElements` 调用（每帧约 28 次上下），Pass A 分解时已剔除；IR 的 M1 GL 门同样剔除 Three，用区间 scope 标签精确实现。

**暖对战 `dir:rendererDraw` 每帧 API churn（`passA-off-p1/p2-profdata.json` 两页 96 帧均值复算）**：

下表只统计 `dir:rendererDraw` 桶（即 `renderer.draw` 内部执行、不含 `setClip` 前缀标签桶的 GL 调用——注意 `pd.gl` 中 `setClip` 被单独记到 `*:|setClip` 桶，故下面 `useProgram/drawArrays` 是 `rendererDraw` 内部值，而 `bindFramebuffer`/`uniform2f` 等含 backdrop/组/阴影内部全部状态调用）：

| GL API | 每帧次数（精确均值） | 简报约数 | 主要代码来源（行号均实测） |
|---|---:|---:|---|
| `copyTexSubImage2D` | **2.042** | **2.04** | `backdropBlur` 整帧快照拷贝 `renderer.js:2561`（`backdropSnapGen !== backdropGen` 时全 `PW×PH` 拷入 `snapTexture`，`:2546-2563`） |
| `framebufferTexture2D` | **14.292** | **14.29** | `boxPass` 每趟绑定乒乓模糊纹理 `renderer.js:2498`；每个 backdrop 默认边缘钳制路径跑 **7 趟 `boxPass`**（`:2574-2585`），`14.292 / 2.041667 = 7.000` 精确闭合（`2.042` 与 `14.292` 比值同样为 7） |
| `bindFramebuffer` | **70.438** | **70.4** | `boxPass` 每趟 `bindFramebuffer(backdropFbo)`（`:2497`）+ 画后 `bindDrawTarget()` 切回绘制 FBO（`:2514`），以及 `backdropBlur` 首尾切回绑定（`:2558,2564,2613`）、`draw()` 组链 `syncChain`/`beginLayer`/`resolveGroupTarget`/`present` 的目标切换（`:3582-3585` 等） |
| `uniform2f` | **202.125** | **202** | `boxPass` 每趟 `uniform2f(boxStepLoc, ...)`（`:2505`）+ 每个 `fill`/`fillTexture`/`insetFill`/`fillGradient`/`glyph` 的 `u_canvas`/`u_origin`/`u_size`/`u_gradBox`/`u_pathHalf` 等 vec2 uniform 逐个上传（如 `fill` `:3181-3186` 每 rect 5 次 `uniform2f`） |
| `useProgram`（本桶） | **45.938** | — | 等于本桶 `drawArrays` `42.875` + `drawArraysInstanced` `3.063` = `45.938`，零状态去重 |
| `bindTexture` | 29.604 | — | 纹理单元重复绑定与切换（含模糊链 source 纹理 `:2503` 每趟重绑） |
| `blitFramebuffer` | 4.083 | — | MSAA `resolveScene`/`resolveGroupTarget`（每个 backdrop 快照前 resolve 等） |
| `createTexture` / `deleteTexture` | 0 / 0（本桶） | — | 暖对战 `dir:rendererDraw` 窗口内阴影缓存全命中，未新建阴影纹理（`createTexture` 主要发生在 `br` 建段窗口） |

**`backdropGen` 逐元素自增导致「同帧只取一次快照」名存实亡的实证链**：

- `backdropBlur` 代码注释声称「整帧快照……同帧只取一次」（`renderer.js:2544`），判断条件为 `if (backdropSnapGen !== backdropGen)`（`:2546`），快照时先做 `resolveScene()`（`:2550` MSAA resolve）再 `gl.copyTexSubImage2D(..., 0, 0, PW, PH)`（`:2561`），成功后 `backdropSnapGen = backdropGen`（`:2562`）。
- 但 `backdropGen` 有两处自增：`present()` 每帧一次（`renderer.js:4815`）与 **`draw()` 每次元素绘制入口都自增**（`renderer.js:4901-4903`，注释写明「每次元素绘制都会改变后续 backdrop 可采样的画面……帧内快照/模糊缓存必须按绘制推进失效」）。由于 backdrop 本身也是通过 `draw()` 绘制的元素，**每个 backdrop 进入自己的 `draw()` 时刚把 `backdropGen` 加 1**，轮到 `:4985` 调 `backdropBlur` 时 `backdropSnapGen !== backdropGen` 必然成立——因此**每个 backdrop 元素都各自做一次全屏 MSAA resolve + 全屏 `copyTexSubImage2D`**，即便两个 backdrop 紧挨着、中间什么像素都没变。暖对战 `2.042` 次/帧快照拷贝正是这一机制的实测体现。
- 同时 `#254` 的默认 `edgeClampOn` 路径（`renderer.js:2539-2540`）虽然用 `u_uvClamp`（`:2506-2507`、shader `:264`）实现了正确的 Skia `kClamp` 边框盒边界采样（`computeBackdropCropSample` 算 clamp UV 于 `:2571`），但它：
  1. **绕过了同半径共享模糊缓存 `backdropCache`**（`:2570` 注释明写「与旧的同帧同半径共享全屏模糊缓存互斥（缓存仅在下方回退分支读写）」，`:2587-2606` 只有 `else` 回退分支才读/写 `backdropCache`）；
  2. 模糊计算目标仍是**半屏分辨率全窗口 `blurW × blurH`**（`ceil(width/2) × ceil(height/2)`，`:2455-2458` 创建 `backdropA`/`backdropB`），`boxPass` 的 viewport 用整个 `blurW/blurH`（`boxPass` 默认参数 `:2495` 与 `:2574,2579,2582` 传参），只夹采样 UV 而没有把模糊光栅窗口缩到元素局部——7 趟模糊照样写半屏纹理，显存带宽与 FBO/viewport/blend 状态切换一分没少。`backdropBlur` 贴回时还在 `:2634` 新建 `savedClips.concat([ownClip])` 数组调 `setClip`、贴后 `:2640-2641` 恢复/置 null（每次 `setClip` 因数组引用变化清 stencil 重画模板），每个 backdrop 前后又多两轮模板切换。

### 1.4 `runCache` 引用相等、失效源优先级、margin 正则 bug 与 `buildRun` 99.5% 成本【代码实证】

**`runCache` 结构与引用相等命中条件**：

- 普通段切分（`scene.js:4405-4499`）：`order` 先 `!positioned` 后 `positioned`（`:4405-4407`）；`isLive` = 在 `liveItemsThisFrame` 中、或带 `canvasRef` 的 `<canvas>`（`isCanvasItem` `:4415-4418`）、或 `backdropFilter` 含 `blur(`（`hasBackdrop` `:4411-4414`），在 `:4437` 判定为 live 后单独成 `{liveItem}` 段并打断前后静态 run；静态连续项只在 `item.fixedGroup` 变化时切段（`:4442`，`fixedGroup` 由 `position:fixed` 或 `absolute + transform≠none + 元素子节点≥2` 形成，`:928-931`）。普通段**不按 `clipChain`、`groupChain` 或 z-index 切段，也没有成员数上限**（实测段内可达 151–185 item）；`segment.items.length < 4` 直接逐个 `drawItem`（`:4496`）。
- 命中判据（`scene.js:4514-4519`）：以 `head = segment.items[0]`（`:4514`）为键 `runCache.get(head)`（`:4515`），变体 `v` 命中要求 `v.items.length === segment.items.length && v.items.every((it, index) => it === segment.items[index])`（`:4517-4518`）——**纯数组长度 + 逐项对象引用 `===`**。`staticTx/staticTy` 位置复核只在 `__typoraEnableScrollLayerOffsetCache === true && offsetCacheUsedSinceClean` 时执行（`:4520-4521`），且 `runEntryMatchesPositions` 只比 `matrix[4]/matrix[5]` 平移（`:4181-4189`），不比旋转缩放。每个 `head` 最多保留 **8 个变体**，超出 FIFO 淘汰最旧（`:4538`）。
- 纹理生命周期：`fullCollect`（`scene.js:1057-1068`）每次重建空 `items`、所有节点重新 `collect` 生成**全新 item 对象引用**（`item` 对象字面量在 `:937-954`）并在末尾 `clearRuns()`（`:1067`）。`clearRuns`（`scene.js:224`）删除全部段纹理并连带清 offset 段缓存；`dropRunsContaining(changed)`（`scene.js:243-254`）扫描所有 head 变体，只要 `entry.items.some(it => changed.has(it))` 含任一变化 item 就**删掉整段变体**（连坐粒度是整段，可达 150+ item）。

**失效源优先级表**（代码路径行号均在 `c8b2f04` 亲核；触发频率引 `.team/work/render/switch-peak-cause-probe.md` 探针窗与正式 A/B 报告，探针窗行号对应其插桩版本、机制在 `c8b2f04` 已逐条复核仍在）：

| 优先级 / 失效源 | 触发条件与精确代码路径（`c8b2f04`） | 爆炸范围与实测频率 / 证据级别 |
|---|---|---|
| **P0-A：`deltaScopeGuardNeedsFull` 守卫回退 `fullCollect` → `clearRuns`** | `scene.paint` 在 `layoutDirty` 分支调 `recollectScopedIncremental(..., deltaScoped)`（`scene.js:3766-3769`）；返回 falsy 后检查 `if (deltaScoped && deltaScopeGuardNeedsFull) fullCollect()`（`:3773-3774`）→ `clearRuns()`（`:1067`）。`deltaScopeGuardNeedsFull` 在 `recollectScopedIncremental` 入口清零（`:2575`） | 【代码实证机制 + 探针实测频率】`switch-peak-cause-probe.md` 实测：**冷首切卡组、冷切对战首帧、稳态回切卡组的 `fullCollect` 100% 来自 `deltaScopeGuardNeedsFull` 守卫回退**；退出对战回标题 1.5s 内连做 **3 次**守卫回退 `fullCollect`（探针时间戳 T+110.1/164.1/331.9ms），把刚建好的标题 4 段重画 3 遍：**12 builds 中 8 次（66.7%）是重复全清重画**。`scene.drawCalls` 与布局 `layoutKind='delta'` 标签都掩盖了它（`layoutKind` 在 observer 下非强制就标 `'delta'`） |
| P0-A 的子条件族：`deltaScopeGuardNeedsFull` 为什么置位 | `recollectScopedIncremental`（`scene.js:2571`）中：① `tracked`/`layoutSourceNodes` 非数组或空（`:2581-2587`）；② overlay append 计划 `invalid`/摘除冲突或摘除项脱离 root、DOM 父子/可见兄弟顺序失配且同步失败（`:2596-2617` 一带）；③ `layoutSource` 含 root 或 `scope` 为 null/root（`:2633-2643`）；④ **源数阈值 `tracked.length > 64` 或 `layoutSourceNodes.length > 64` 或含 root/无 `markDirtySource` 方法节点**时 `guardTrusted=false`（`:2667-2685`，64 上限在 `:2670`），退为全量 style 检查，随后检出 `display/position` 或 `visibility` 变化即置 flag 返回 null（`:2698-2704`），或检出 **scope 外 item 的 `geometry`/`content` 与快照不一致**（布局溢出 scope，`:2711-2735` 一带） | 【代码实证】切屏改 `body.in-battle/menu-open` 根类（`games/clash-royale/src/main.ts:222-223`）与 `hidden` 切屏（`:220`）引起大量节点 `display` 变化及 scope 外几何外溢，直接命中③④；源数超过 64 后更多 item 需逐样式比，触发面更大。**区分**：另有一些分支只 `return null` 而**不置** `deltaScopeGuardNeedsFull`（如源缺失/batch 许可不足等），它们走 `:3775-3782` 的二级分岔：`canStayScoped = (!treeDirty \|\| sourcesCoveredByScopes(...)) && !(deltaScoped && deltaRootExternalStyleChanged)`（`:3778-3779`）为真则 `recollectScopes(scopes)`，否则也落 `fullCollect()`（`:3780-3782`） |
| **P0-B：`redrawUi`（`forceUi`）→ `clearRuns`（图片 ready 跨帧误清主凶）** | `scene.paint` 中 `if (options.redrawUi === true) clearRuns()`（`scene.js:4430`）；`redrawUi: forceUi` 由 `src/page/boot.js:2021` 传入。`forceUi = true` 全部赋值点（已逐处 grep 核实）：`boot.js:1881`（`onImageReady`，图片回调）与 resize 重建 scene 后重绑的 `:2184`、`boot.js:1892`（启动初始 `let forceUi = true`）、`:1957`（`onTextureReady` 背景图纹理解码回调）、`:2218`（`showBootLoading`）、`:2368`（`app.refresh()` 同时置 `forceLayout/forcePaint/forceUi`） | 【代码实证 + 探针实测】`textureForImage` 把 `image.onload` **和 `image.onerror`** 都绑到 `onImageReady`（`src/page/scene.js:262-266`），注释直言「首帧可能在图片解码完成前把空白烘焙进段缓存……下一帧 `clearRuns` 重建含图段」；图片 `onload` 在首帧建段后约 30–80ms 到达造成跨帧二次重画：探针实测**冷首切卡组 4 builds 中 2 个（50%）由 `redrawUi` 全清重画**，还误伤不含新图的底栏段（如 `382×64`）；冷对战一次 `redrawUi` 清全部 3 段。内联 SVG 走 `bitmapForSvg` 按当前样式序列化生成新 base64 data URL（`scene.js:409-422`）→ 新 `Image` → 新 `onload`，样式/尺寸变即反复触发这条全清链。`onTextureReady`（背景图）在同一探针窗口为 0 次 |
| **P0-C：`atlasOverflow` 连带全清** | `scene.paint` 开头 `atlasOverflow = atlas.overflow`（`scene.js:435`）时 `atlas.reset()` 并 `glyphPlanEpoch += 1`（`:436-439`）；随后顶分支 `if (!cachedItems \|\| atlasOverflow \|\| rangeChanged) fullCollect()`（`:3758-3759`）→ `clearRuns`（`:1067`） | 【代码实证路径 + 探针归因】同一文件 `:4426-4428` 注释明写「段纹理存的是像素，图集变化不影响它；这里只记录版本，不做失效」——顶分支却让 `atlasOverflow` 把段全清了，**代码注释与实际行为自相矛盾**。探针在冷对战窗口后段 T+1200ms（`treeDirty=false, layoutDirty=false, redrawUi=false`）观察到 1 次顶分支 `fullCollect` 清掉全部 3 个对战段重画；`switch-peak-cause-probe.md` 作者诚实注明未直接打印 `atlasOverflow` 变量值、是按排除法归因，因此「该次由 `atlasOverflow` 触发」标【估算/推断（排除法归因）】，而 `atlasOverflow` 必然连带 `clearRuns` 这一代码路径是【代码实证】 |
| **P1：`rangeChanged` 顶分支 `fullCollect`** | `rangeWatch` 检查 `rangeStateKey/nativeControlStateKey` 不符或 item 脱钩（`scene.js:3750-3756` 一带）→ 与 `atlasOverflow` 同一顶分支 `if (!cachedItems \|\| atlasOverflow \|\| rangeChanged)`（`:3758`） | 【代码实证】原生 range 值/状态变会整页 `fullCollect`（不是只重画那个 `<input>`），所有段纹理全清 |
| **P1：纯滚动 `recollectScrollScopes` 局部重收 → `dropRunsContaining`** | 非 `layoutDirty` 的 `treeDirty` 增量分支，滚动偏移变化且容器可滚（`SCROLL-PAINT-1` 后 `scrollTop` 默认 `markDirty('paint')`，见 `compat/src/ui/tree.js:3039` 附近开关 `__typoraScrollDirtyLayoutLegacy`）→ 默认滚动重收路径新建一批**全新 item 对象**替换 `items` 区间并调用 `dropRunsContaining(removedSet)`（`scene.js:3405`）；内部失败分支回退 `fullCollect` | 【代码实证 + 窗口实测】`layoutMs` 已为 0（纯滚动不重排），但 `recollect` 的新 item 引用变化 + `dropRunsContaining`（`scene.js:243` 按 item 引用 `Set` 连坐删整段）使 150–185 item 大段（卡组容器段）每帧 `buildRun` 重烘。这就是干净窗滚动 `buildRunMs ~4.5ms`（占 `drawMs ~5.3ms` 的约 85%）的来源；段缓存没 hit 不是因为内容变了，而是引用全换 + 主动 drop |
| **P1-b：live 集翻转 / 局部成员变化 `dropRunsContaining`** | `recollectScopedIncremental` 内各局部 drop 调用点（已核行号）：overlay 摘除 `:3171`、overlay 追加连同组现存项一起 drop `:3180-3181`、batch 插入 `:3195`、handTx `:3218`、`incLive` 与 `previousLiveItems` 不等时 drop `incLive`（`:3229`）、`incStaticChanged` 非空时 drop（`:3230`）；另有 `recollectScopes` 把 scope 内 item 放进 `removed` 后 `dropRunsContaining(removed)`（`:1174`） | 【代码实证】动画/hover 节点进出 `live` 集合的那一两帧触发局部 drop，同 `fixedGroup` 集体 drop 会把整个固定 HUD 面板段作废；1 个 HUD 数字静态化刷新可带走整段（可达 150 项）纹理。`live` 集变化同时会改变相邻静态 run 的 item 序列/`head` 造成**软 miss**（不调 `clearRuns` 但 `head` 引用查不到，走 `buildRun` 新分支 `:4522-4539`），软 miss 累积新变体并由 8 变体 FIFO（`:4538`）挤出旧纹理；位置校验 `entry = null`（`:4520-4521`）失败时也不先移除旧变体就直接 push 新变体 |
| **P2：预算与开关型全清** | ① `!layerAllowed`（`skipText`/`skipBoxes`/`uiLayer===false`/`__typoraNoLayer===true`）在绘制帧调 `clearRuns()`（`scene.js:4423-4425`）；② `runBytes + bytes > RUN_BUDGET`（`RUN_BUDGET = 256 MiB`，`:223`）时先 `clearRuns()` 再建当前段（`:4145-4148`）；③ offset 缓存开关从开切回关的首帧若 `offsetCacheUsedSinceClean` 为真调 `clearRuns()`（`:3745`） | 【代码实证】切屏探针窗口内 `!layerAllowed` 与 `RUN_BUDGET` 触发次数为 **0**（`switch-peak-cause-probe.md`），属低频保护路径而非主瓶颈；全关图层消融反而使滚动 `drawMs` 从约 14.5 升到 22.4ms 量级（`fff015e` 非干净窗参考口径，仅作「直绘不便宜」方向参考，不作当前基线数） |
| **P2：`redrawUi` 之外的间接全冷** | `applyResize`/DPR 变化直接新建 renderer 与 scene（全新空 `runCache`）并置 `forceLayout = true`（`src/page/boot.js:2175-2189` 一带，含 `:2184` 重绑 `onImageReady`、`:2189` `forcePaint`） | 【代码实证】resize 与 DPR 变化等效全冷重建，段纹理全部重建；IR 实例批无 `runCache` 纹理概念，resize 只更新视口/投影 uniform 与布局盒，**无需销毁任何实例参数** |

**背景事实补充**：树里有带 `canvasRef` 的 `<canvas>` 时，`dynamic = items.some(isCanvasNode)`（`scene.js:3980`）为 true，帧末 `boot.js` 写 `forcePaint = lastFrame.dynamic === true`（`src/page/boot.js:2136`），使下一帧即使 DOM 无脏也 `forcePaint`（直绘激活时 `boot.js:1982` 的 `dirty` 表达式还包含 `directActive`）——`scene.paint` 约 48–51 次/秒运行，但命中帧走 `runHits`、`runBuilds=0`，只画 live/backdrop 项并逐段 `drawLayer` 贴图 + `present`。所以**段缓存的问题不是「每帧都在重烘」，而是稳态靠一堆脆弱的引用身份维持命中，一旦切屏/滚动/图片 ready/图集 overflow/range 变化就被整段连带重烘，且重烘成本本身 99.5% 花在重画图元上**。

#### `boxShadow` margin 正则误匹配 `rgba` 数字，把小段 region 撑满全屏【代码实证】

`buildRun`（`src/page/scene.js:4120`）计算段包围盒外扩 margin 的代码（`scene.js:4134-4136` 逐行核实）：

```text
scene.js:4134  const shadow = String(item.style.boxShadow || "");
scene.js:4135  const numbers = shadow.match(/-?\d+(?:\.\d+)?/g);
scene.js:4136  if (numbers) for (const raw of numbers) margin = Math.max(margin, Math.abs(Number(raw)) + 8);
```

- 正则从**整条 `boxShadow` CSS 字符串**里抓所有数字，**不区分偏移/模糊/扩散长度与 `rgba(...)` 颜色分量**：`box-shadow: 0 6px 16px rgba(0,0,0,.35)` 中的 `16` 会被当 margin（合理偏大的同时），而含浅色高光或白色描边阴影 `rgba(255, 255, 255, .08)`（例如 `.card` 的 `inset 0 1px 0 rgba(255, 255, 255, .08)`，`games/clash-royale/ui/game.css:442`）时，`255` 被当成最大偏移量 → **`margin = 255 + 8 = 263px`**！
- 外扩与截断在 `scene.js:4138-4141`：`bx = max(0, floor(x0 - margin))`、`by = max(0, floor(y0 - margin))`、`bw = min(viewport.width, ceil(x1 + margin)) - bx`、`bh = ...`。一个内容包围盒只有 **`354×168`** 的 `HEADER.screen-head.deck-head` 段（`run-summary.json` `buildWhoByFrame` 字符串实证：`"HEADER.screen-head,deck-head@354x168 n=151 DIV.dbb-copy@118x31 n=6"`，共 151 个 item）加上 `margin=263` 后四向外扩 263px，再截进视口边界，直接变成 **`390×844` 全屏 region**。
- 更糟的是离屏目标**本身也固定全物理视口尺寸**：
  - `buildRun` 调用的是 `renderer.beginLayer(0)`（`scene.js:4153`）而**不是**按区域尺寸建目标的 `beginRunLayer`；`layerPools[0]` 在 `beginLayer` 内以 `makeGroupTarget()` 默认参数创建（`renderer.js:4180` 调 `makeGroupTarget()`，其签名 `makeGroupTarget(targetW = PW, targetH = PH)` 在 `renderer.js:3539`），MSAA 颜色附件与 `DEPTH24_STENCIL8` 附件都是全 `PW×PH`（`renderer.js:3557-3560`）。
  - `beginLayer` 先 `flushGroups()`（`:4178`），然后 `gl.disable(SCISSOR_TEST)`（`:4183`）对**整个 `PW×PH`** 清 `COLOR_BUFFER_BIT | STENCIL_BUFFER_BIT`（`:4185-4188`）。
  - `captureLayer([bx, by, bw, bh])`（`scene.js:4157`）内部先 `flushGroups()`（`renderer.js:4311`），再 `resolveGroupTarget(layerTarget)`（`:4338`）——`resolveGroupTarget` 用 `tw = target._tw || PW, th = target._th || PH` 对**整个 `tw×th = PW×PH`** 做 `blitFramebuffer(0, 0, tw, th, ...)`（`renderer.js:3578-3586`），最后才 `copyTexSubImage2D` 抠 `bw×bh`（`renderer.js:4345-4347`）。
  - `buildRun` 调 `captureLayer` 时**不传 `reuse`**（`scene.js:4157` 只传 1 个参数），于是 `captureLayer` 里 `let texture = reuse || null`（`renderer.js:4316`）每次为 null → **`gl.createTexture()` + `gl.texImage2D(...)` 新建纹理**（`:4320-4323`）；`buildRun` 建完 entry 后塞进 `runCache` 变体（`scene.js:4536-4538`），淘汰或清段时才 `deleteTexture` 释放。`endLayer` 靠 B5c 的 `resolvedSerials` 序列去重跳过第二次全屏 resolve（`renderer.js:4281-4291`）。

结论【估算/推断（机制推算）】：margin 正则 bug 使一个含 `rgba(255,...)` 阴影的 151 项段在**每个段变体上浪费近全屏的 FBO 清屏、全屏 MSAA resolve blit 带宽、一张约 `390×844×4 ≈ 1.31MB`（逻辑尺寸未乘 `PS` 前）的段纹理显存与拷贝**，并把段内 151 个 item 全部重画一遍。IR 取消通用段 FBO 缓存后这条路径整个不存在；若保留少量离屏像素缓存补充层（如高 blur 阴影缓存），其外扩 margin **只从解析后的数值字段 `ox/oy/blur/spread` 计算**（与 `drawShadow` 已解析好的 `shadow.ox/oy/spread/blur` 字段同源，`renderer.js:4018-4024,4064`），**严禁**对序列化字符串跑数字正则。

#### `buildRun` 99.5% 在 `drawItems` 而非 FBO 管理【代码实证】

来源报告 `.team/work/perf/draw-buildrun-collect-profile-d360c19.md:52`（Pass A 干净插桩窗口，已逐字核对）：

- `buildRun` 的四个计时区间对应 `scene.js:4153`（`beginLayer`）、`scene.js:4155`（`for (const item of segmentItems) drawItem(item)` 循环，即 `drawItems`）、`scene.js:4157`（`captureLayer`）、`scene.js:4159`（`endLayer`），计时插桩边界见 `scene.js:4151-4166`。
- 实测（报告 `:52`）：所有重建段的 `begin`（FBO/layer 准备）平均 **0–0.025ms**、`end` 平均 **0–0.05ms**、`captureLayer` 平均 **0.05–0.15ms**，三者合计占 `buildRun` **< 1%**；**`drawItems`（段内元素实际光栅进层目标）占 `buildRun` 的 99% 以上**，例如 `deck-head` 稳态 `27.85 / 27.98ms = 99.5%`（报告同段口径）。`readPixels = 0`、`finish = 0`（报告与 `gl-counts-by-arm.json` 均证实无同步回读阻塞）。
- 推论（设计红线）：**「把全屏 FBO 换成小尺寸池化 FBO」本身动的是那 <1% 的 FBO 管理时间**（尽管全屏 clear/blit 带宽在 GPU 侧有价值，CPU 计时上不占 99.5%）；真正吃掉 `buildRunMs` 的是段内上百个 item 重新执行 `glyphsFor`/`setClip`/样式解析与每个图元 10~24 次 uniform + `useProgram` + `drawArrays` 的光栅提交。同样，`runCache` 稳态命中时（R-IMG-1 报告 off 臂命中率 **95.0%–97.9%**，见根仓 `docs/ARCHITECTURE-AND-VISION.md:220`）段贴图本身很便宜（`layerMs` 约 0.05ms 级）。所以 IR 必须**既取消段重光栅，又用实例合批把每次绘制本身的 uniform/状态/draw 开销压下去**——只删段 FBO 而不实例化合批，会把每帧绘制退化成 `noLayer` 全量逐 item 慢路径。

### 1.5 #279 滚动偏移 FBO 正式干净窗 A/B 失败教训【代码实证（报告原文）】

报告：`.team/work/perf/ab-scroll-offset-cache.md`（2026-12-24，`1df773d` 测试基线，`windowValid=true`）。与 `HANDOVER-2026-12-24` 旧封档「#279 待跑 A/B」不同，#279 **已经跑完正式干净窗 A/B 并被裁决维持默认 OFF**。

| 指标（干净窗 `windowValid=true`） | OFF 基线实测 | #279 ON 实测 / 配对比值 | 结论与机理（代码位置） |
|---|---|---|---|
| touch FPS | **~49.03fps**（中位 49.03） | FPS 比仅 **1.01** | 本机 headless ~50Hz rAF 天花板；内部省工几乎全部透不过天花板反映到 FPS |
| js FPS | **~50fps**（50） | FPS 比 **0.99**（js） | 同上 |
| touch `buildRunMs` 中位 | **4.55 ms**（js 4.52） | ON 降到 **0.64 ms**（比约 0.14） | offset 命中时确实跳过了大部分普通段重烘 |
| touch `drawMs` 比值 | 中位 **5.27 ms**（js 5.30；简报统一写 ~5.3） | `drawMs` 比 **0.75**（8/8 更低） | touch 内部 CPU 绘制时间确实少了约 25%，但 `collectMs` 比 **1.13**（增量校验更重）吃掉一部分净收益 |
| js 粗跳轨迹（64 步，每步约 78px）层构建次数 | **102 次** | **~196 次**（反超近一倍） | offset 条目 88–91 次失效、`offHits` 仅 11、`offsetBuilds` 171，加 legacy 构建 25 次 ≈ 196。失效条件（`scene.js` 中 `recollectScrollScopesOffsetAware` 纯偏移校验要求 `_textPassOnly`/geometry/renderStyle/`sameGroupChain`/`transform`/clip 位移严格匹配）在粗跳与进出视口场景频繁失败回退 |
| js 粗跳 `drawMs` 比值 / `frameMs` 比值 / `collectMs` 比值 / 墙钟比 | — | **`drawMs` 比 1.21（慢 21%）**、`frameMs` 比 1.13、`collectMs` 比 **1.03**、墙钟比 **1.09**（慢 9%） | `drawOffsetSegment` 命中也要做中间 `pasteTexture` 离屏粘贴链：先 `beginRunLayer` 画底衬补洞 `setClip(null)` 逐越界项 `drawItem`（`scene.js:4378-4387`）、`drawLayer` 贴偏移纹理（`:4388-4389`），再 `captureLayer(visibleRect, entry.pasteTexture \|\| undefined)`（`:4370`）与 `endLayer`——**多画了一遍离屏中转层再贴上屏**，省下的重烘被中转拷贝与失效重建抵消；js `collectMs` 比 **1.03**（出处 `.team/work/perf/ab-scroll-offset-cache.md:30,232`） |

四条必须刻进 IR 架构红线的教训：

1. **不要把「滚动偏移缓存 FBO」换个名字带进 `audit`**：把像素烘到固定 `region` 的纹理再按 `(dx,dy)` 平移贴回，天然需要处理视口边界露出（底衬补画）、旋转/缩放非纯平移失效与 `pasteTexture` 中转层。IR 的实例化矢量/纹理原语**直接用逻辑盒 + 实例矩阵平移**（只改实例 `C_x/C_y` 或父容器偏移后重排矩阵），根本不需要把位置烘进像素纹理再平移，也不存在底衬补洞。
2. **增量等价的「事后全字段比对」成本会吃掉收益**：#279 为保证逐像素等价做了海量纯偏移校验，使 `collectMs` 反升 1.13。IR 的纯滚动 L1 应由**声明式结构闭包**保证（纯 `scrollTop` 变化在闭包里只映射到滚动容器内容偏移字段与可视 `order` 裁剪区间），**不做事后 DOM 全树快照比对、不重新 `collect`**。
3. **判定指标必须绕开桌面 headless 50Hz 天花板**：#279 touch `buildRunMs` 降了 86% 而 FPS 只动 1%。M1/M2 裁决以**真实 GL draw 计数、CPU `drawMs`/`gpuMs`、点击→完整上屏墙钟（M2）与非受限真机/压力负载**为主，FPS 只作辅助并列报告。
4. **干净窗基线只认 `windowValid=true` 与 `preChromeCount=0`**：非干净窗的 `26.1fps` 已误导过一轮架构判断；`audit` 的 M0b 基线与 M1/M2 A/B 都在干净锁窗执行（`06`），并注明基线 commit（例如 `#254` 后必须重测四块切屏）。

### 1.6 本节（成本实证与诊断口径）对应的验收 / 风险 / M1 实验

本节本身是实证事实层，但它规定了所有后续机制实验的测量与防自欺契约：

- **验收指标**：① M1 所有性能报告必须包含「环境指纹（引擎 sha、`layout_kernel.wasm` sha256、Chrome 版本、`WEBGL_debug_renderer_info` vendor/renderer 区分硬件 GPU 与 SwiftShader、逻辑 DPR 与 `renderScale`/`PS`）+ `windowValid` + `preChromeCount`」；② GL draw 计数必须分 `audit-ui` 与 `game`（Three）两桶且四项 draw 函数全统计，`readPixels`/`finish` 计数同报为 0；③ `useProgram`/`bindFramebuffer`/`uniform2f` 次数与 GL draw 数同报；④ 对照组必须跑同源码默认开 B5c+FSM-1 的基线臂（不再拿 `d360c19` 未含 B5c 的 92.3 当当前默认基线终值）。
- **像素/结论等价风险点**：① 把 `d360c19` 未开 B5c 的 35.9 `setClip` draw 当成默认开 B5c 主线现值，夸大 `clipSetId` 的净收益比例；② 把 `scene.drawCalls` 或 `drawLayer` 段 blit 当成全部绘制开销，忽略 `runCache` 命中帧本身的 cheap 与重烘帧 `drawItems` 的昂贵；③ 只报内部省工 ms 或峰值 `frameMs`，不报 `row.t` / 点击→完整上屏总墙钟与 `gpuMs`；④ 包装 GL 计数器本身带来额外 JS 开销导致被测臂变慢——包装层热路径只做整数递增与 scope 判断，不开逐调用堆栈采样（堆栈归属仅在短窗口诊断模式开启）。
- **M1 最小验证实验**：在 M1 搭建阶段先写一个 40 行的 `wrapGlPrototypeCounting()` 测试工具（挂到原型并配 `__auditGlCountScope`），自检三件事：a) 在 `'audit-ui'` 区间内分别调 `drawArrays`/`drawArraysInstanced`/`drawElements`/`drawElementsInstanced` 各 1 次（造合法最小场景）确认四类各计 1、合计 4，在 `'game'` 区间调 `drawElements` 10 次确认不计入主门而计入 `game` 桶；b) 故意注入 5 次超门 draw 确认 `--gate` 式断言判 FAIL（防「包装器没生效显示 0 draw 全 PASS」假绿）；c) 对同一干净锁窗内的现行 Typora（默认开 B5c+FSM-1）跑一遍与 M1 相同轨迹，记录**当前 `c8b2f04` 真实基线的 GL draw/`useProgram`/`bindFramebuffer`/`uniform2f` 均值**，与 `d360c19` 的 Pass A 表并排报告，差异归因写清（B5c 生效程度、`#254` 后 backdrop 差异），作为 M1 达标对比的真正对照臂。


## 2. 合批模型：完整 `batchKey`、固定实例槽与顺序 IB

### 2.1 两层结构：稳定实例槽（身份）与顺序 IB（绘制序）【工程规范 + 代码实证目标】

基线 `scene.js` 的绘制序是 `items` 数组（每次 `collect` 新建 item 对象）加 `order` 索引数组；IR 把它拆成两个互相正交的层次，实例字段的字节布局由 [02-IR-SPEC-AND-SLOTS](02-IR-SPEC-AND-SLOTS.md) §5.1 给出（`VecInstance` 208B / `TexInstance` 128B）：

| 层 | 数据结构 | 内容 | 变化来源与复杂度 |
|---|---|---|---|
| **固定实例槽** | CPU 侧 SoA 实例池 + 槽位表（`slotIndex` / `instanceId` + 代次 generation） | 每个槽位对应模板的一个固定绘制槽位（宿主盒、伪子槽、glyph 区间、纹理实例等），**身份与位置终身稳定**；字段写入一律经 `applySlotOps`（`slots.mjs`）写 TypedArray 视图并累积 `dirtyRanges` | L1/L2 槽位补丁：`FIELD` 只写若干字节区间，复杂度 **O(变更槽数)**，不重建对象、不跑 `collect` |
| **顺序 IB** | `order` 数组（u32 `instanceId` 序列）+ 段表（run table） | 当前帧将要提交的实例顺序；由模板默认发射序（`SEC_DRAW_PLAN` 的 `localOrder`，02 §4.2）+ 两桶/负 z/`nativeControl` 规则（§2.2）局部更新 | `GEOM`：`zIndex`/`display`/列表行数/`activeFlag` 变化只改局部 `order` 区间；批打包器把 `order` 序列按相邻同 `batchKey` 切段 |
| **GPU 打包实例缓冲** | `packedInstanceF32`（每批段连续）+ `slotToPack` / `packToSlot` 映射 | 按 `order` 顺序把实例属性压紧进 GPU 实例缓冲，每段对应一次 `drawArraysInstanced(TRIANGLE_STRIP, 0, 4, count)` | 字段脏 → 经 `slotToPack` 折算为打包缓冲字节区间 → `mergeDirtyRanges` → 少量 `bufferSubData`；仅 `order` 局部变化才重排受影响段（`GEOM`） |

**为什么不是「固定 slot 直接在 GPU 缓冲按任意起点实例化」**【规范事实】：WebGL2（GLES 3.0）的 `drawArraysInstanced`/`drawElementsInstanced` 没有 `baseInstance` 参数（`drawArraysInstancedBaseInstance` 属 GL 4.2 / 扩展，不在 WebGL2 核心），任意 `order` 子集无法从实例缓冲中间起画；`vertexAttribPointer` 逐属性改偏移虽可指定起点，但同一 run 的 `order` 在 slot 上不连续。因此采用「**CPU 槽位稳定 + GPU 按 `order` 打包**」：`order` 的局部重排只重写受影响段区间，`FIELD` 脏不触发重排、只做局部 `bufferSubData`。

- **打包缓冲写入规则**：打包器维护每个 run 的 `{ key, firstInstance, count, byteStart }`。字段写发生后由 flush 阶段遍历脏槽，查 `slotToPack[slot]` 得到打包序号，把槽内偏移翻译为打包缓冲字节偏移并 `mergeDirtyRanges`；多个相邻实例的相邻区间再次合并为一次 `bufferSubData`（与 02 §7.2「补丁区间合并后由渲染层二次合并上传」一致）。
- **代次防悬垂**：槽位句柄带 generation，`GEOM` 摘除（槽位回收/复用）时旧句柄失效；顺序 IB 生成时只收录当前有效句柄。禁止运行期拼模板字符串、禁止每帧扫全树重算签名（与 02 §9.1 回退探测复杂度硬门一致）。

### 2.2 必须逐条保持的顺序语义基线（合批不得改变的可观测序）【代码实证】

| 序规则 | 基线与行号（`c8b2f04`） | IR 落地 |
|---|---|---|
| **两桶顺序**：全部 `!positioned` 在前、`positioned` 在后 | `src/page/scene.js:4400-4407`（注释明写曾按「先背景后文字」画导致羊了个羊标题透到关卡卡上，Chrome 按树序逐元素画） | `order` 生成器第一层键：`positioned` 位（非定位桶先于定位桶），第二层键为树序 `localOrder` 与 `zIndex` 局部序键 |
| **树序递归**：宿主自身 item 先入 `items`，再 `negativeZ` 子项 → `textPass`（宿主内联文字补画）→ `flow` 子项 → `normalZ` 子项 | 宿主入列 `scene.js:937-955`；递归序 `scene.js:1043-1046`；`textPass` 构造 `scene.js:1032-1044`（有负 z 子项时宿主文字拆成 `_textPassOnly` 第二趟，注释说明 `.btn::before{z-index:-1}` 标准模式会吃掉文字） | 宿主各原语按 `SEC_DRAW_PLAN` 发射；`negativeZ` 子项排宿主内联文字之前；`textPass` 作为独立顺序片段参与 `order` 与 `batchKey` 切段（不得并入宿主盒 run） |
| **单 item 内原语发射序**：外阴影倒序 → 背景色 → 背景图层倒序 → inset 阴影 → 位图 → border → range 部件 → 文字 shadows → 文字 quads（或 `clip:text`）→ 文字 decorations | `src/gl/renderer.js:4989-5124`：外阴影 `:4990-4993`、背景色 `:5004-5007`、背景图层 `:5008-5009`、inset 阴影 `:5010-5075`、位图 `:5076-5081`、border `:5082`、range `:5083-5086`、文字 `:5088-5124`（shadows `:5113`、quads `:5118` 或 clip `:5115-5116`、decorations `:5120-5124`） | 编译期把每个槽位展开为固定 `localOrder` 的若干原语项（`SEC_DRAW_PLAN`，02 §8.4 `0x0006`），运行期按数组序生成 `order`；每项独立参与 `batchKey` 切段，可跨 item 相邻合批 |
| **`nativeControl.parts` 紧随宿主盒之后** | `src/page/scene.js:4098-4108`（`renderer.draw(item…)` 之后对 `parts` 逐个 `renderer.draw(part.rect, part.style, …)`，同裁剪链/同组链/同祖先变换） | 作为宿主槽位之后紧邻的附加原语项插进 `order`，位于宿主文字之后、宿主子节点之前；不得被别的同 key run 插队 |
| **内建伪子槽固定序位** | 02 §4.2（伪槽不占 DOM children 下标，有固定 `drawSlotIndex` 与发射序位；非定位 `::before` 在现行 `flow` 首位） | `order` 生成器对伪子槽与真实子槽一视同仁地按 `localOrder` 排；DOM 侧 `children`/`:nth-child` 不感知伪槽 |
| **同 key 合并只允许相邻** | （新规范） | 批打包器只合并 `order` 中**连续**且 `batchKey` 相等的片段；严禁为减少 draw 数跨过任何异 key 项或屏障把两段同 key 拉到一起 |

### 2.3 `batchKey` 完整定义（整数三元组，零字符串）【规范定义】

`batchKey` 只编码「GL 状态等价类」；**所有逐实例量（矩形、矩阵、颜色、圆角、inset、opacity、UV、tint、texLayer、`primMode`、`paramRow`、`filterParamRow`、`texMode`）都在实例属性里，绝不进 `batchKey`**，否则每个实例自成一组、跨 item 合批失效。`batchKey` 由 3 个 `u32` 组成（比较逐字整数 `===`，可放进 `order` 段表的 12 字节前缀）：

| 字段 | 位宽 | 编码与取值 | 为什么进 key |
|---|---:|---|---|
| `programKind` | 3 | `0` 批 A 矢量（rect/ring/gradient/param ring）；`1` 批 B 纹理/字形；`2` 批 B 双纹理 `clip:text`；`3` 批 A 带单叶颜色矩阵 filter 变体（可选，若 shader 用 per-instance 开关分支可并入 `0`）；其余预留 | 不同 program 不能同一次 draw |
| `samplerMode` | 3 | `0` 单 `TEXTURE_2D` 采样；`1` `TEXTURE_2D_ARRAY`（layer 在实例字段）；`2` 双纹理（纹理单元 `TEX_BASE/TEX_BASE+1`，第二纹理由 `auxTexId` 指定）；`3..7` 预留 | 决定纹理绑定与采样语句 |
| `targetId` | 6 | `0` 主目标；`1..63` 池化 pass 岛 FBO 槽（岛 ① 组/mask/filter、岛 ② backdrop、岛 ③ 缓存重烘） | 离屏目标是硬屏障（同 key 不同目标不可合并） |
| `blendState` | 2 | `0` 直通 alpha 常规混合 `SRC_ALPHA, ONE_MINUS_SRC_ALPHA`（非预乘写直绘/非预乘目标）；`1` 组/图层预积累积 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`（RGB 预乘 + alpha 真实覆盖率，见 §6）；`2` 预乘 over `ONE, ONE_MINUS_SRC_ALPHA`（岛合成贴回）；`3` 禁止混合 `NONE`（擦除/覆盖写 FBO） | 混合方程不同必须切批 |
| `clipSetId` | 32（放 word1 整字） | 数值 intern 的裁剪链 ID（§5）；`0` 表示无裁剪（`STENCIL_TEST` 关） | 裁剪链不同的相邻图元不能在同一次实例 draw 中共用 stencil 状态 |
| `scissorId` | 8 | `0` 无 scissor；非 0 为 intern 的屏幕/目标空间矩形 ID（仅 range 部件、渐变平铺等基线用 `setScissor` 的路径，`renderer.js:4740-4752`） | scissor 状态不同必须切批；优先用参数纹理 repeat 在片元内替代 scissor（§3.4）消除该项分裂 |
| `texBinding` | 16 | 批 B 图集页 ID / `TEXTURE_2D_ARRAY` 纹理 ID / 单纹理句柄 ID；批 A 恒 0（参数数据纹理全局唯一绑定） | 单 2D 图集模式下切页必须切批；用纹理数组时同一 `texBinding` 下 layer 由实例字段给出可跨页合批 |
| `auxTexId` | 8 | 批 B 双纹理模式第二纹理句柄（如 `clip:text` 的 url 背景纹理或阴影缓存页）；其余恒 0 | 第二采样器绑定不同必须切批 |
| `fragVariant` | 4 | 片元微变体（如 `u_covPow` 擦除模式、预乘/反预乘标志）；能用 per-instance 字段表达的**不得**放这里 | 减少 shader 切换 |
| `reserved` | 4 | 恒 0（前向兼容拒绝未知位） | — |

打包布局（word0/word1/word2，均小端 u32）：`word0 = programKind | (samplerMode<<3) | (targetId<<6) | (blendState<<12) | (scissorId<<14) | (fragVariant<<22) | (auxTexId<<26)`（`auxTexId` 占 26–33 位 → 改为 word2 分配，见下）；**精确分配**：`word0 = programKind[0..2] | samplerMode[3..5] | targetId[6..11] | blendState[12..13] | scissorId[14..21] | fragVariant[22..25] | reserved[26..31]`；`word1 = clipSetId[0..31]`；`word2 = texBinding[0..15] | auxTexId[16..23] | reserved[24..31]`。三维打包只做整数位运算，比较 `(w0,w1,w2)` 三元相等；**不做字符串拼接/哈希**。

**硬屏障（不进 key 但同样切断可合并域）**：以下事件处，即使前后 `batchKey` 相同也**必须 flush 当前 run、插入屏障段**，且屏障后的实例不得被前移：

1. pass 岛开/关（`opacity` 组进入与闭合、mask 组、多子树 filter、backdrop、`clip:text` FBO 回退、阴影缓存重烘、单叶 filter 走 FBO 回退）；
2. 任何 `backdrop-filter` 元素前后（背景快照内容在其后改变；后一个 backdrop 可能采到前一个的结果，见 §7）；
3. 纹理合成模式下 3D `<canvas>` 纹理项所在位置（canvas 内容按 `__drawVersion` 采样，叠放层序固定，见 §10）；
4. `blendState`/`targetId` 等 key 变化的切批点（自然屏障）；
5. L3 回退子树的插入点（L3 子树作为有序片段插入 `order`，其前后不得跨读跨写合并，见 `05-DOM-BRIDGE-AND-FALLBACK`）；
6. `flushGroups()` 等组栈同步点（基线 `renderer.js:3855-3858`）。

### 2.4 提交算法（状态缓存 + 切段）

```text
提交伪码（每帧一次，只读段表与实例缓冲，不扫树）：
  state = GLStateCache（boundProgram / boundTex[unit] / boundVAO / boundFB /
                        blendState / stencilClipSetId / stencilEpoch）
  for run of 段表:                          # 段表已按 order 顺序生成
    if run.isBarrier:                       # 岛开合/backdrop/canvas/L3…
      performBarrier(run); continue
    if state.program !== run.batchKey.programKind:   useProgram(...)
    if state.target !== run.targetId:                bindFramebuffer(...)
    if state.blend  !== run.blendKey:                applyBlend(...)
    if state.clipSetId !== run.clipSetId:            applyClipSet(run.clipSetId)   # §5
    if batch B && state.tex[0] !== run.texBinding:   bindTexture(unit0, ...)
    if batch B && samplerMode===2 && state.tex[1] !== run.auxTexId: bindTexture(unit1, ...)
    drawArraysInstanced(TRIANGLE_STRIP, 0, 4, run.count)   # 或 WebGL1 兜底 §11
  # 状态缓存命中时零冗余 useProgram / bindTexture / bindFramebuffer
```

- **状态缓存语义**：`useProgram` 仅在 `programKind` 变化时调用；`bindTexture` 仅在绑定变化时调用；`bindFramebuffer` 仅在 `targetId` 变化时调用。报告强制同报 `useProgram`/`bindFramebuffer`/`uniform*` 实测值（与 01 §3.7、06 的伴随指标一致），基线是「`useProgram` 次数 = draw 次数、差值 0」（§1.3 表）。
- **uniform 角色迁移**：基线所有逐图元量走 uniform（`fill` 约 13 次 `uniform2f`/`uniform4f`/`uniform1f` 等，§1.3）；批 A/B 里这些量全部进实例 attribute，**每次 draw 的 uniform 只剩常量级**（`u_canvas`、纹理单元索引、参数纹理尺寸、`u_cache` 句柄等；场景切换/视口变化时才更新），这是 `uniform2f` 202/帧的直接消灭路径。
- **`drawArraysInstanced` 的实例序 = 混合序**：WebGL/GLES 规范保证同一次 draw 内图元按实例索引升序光栅化（三角形按实例序提交），同 key 相邻实例的重叠半透明合成与逐个 draw 等价——这是「相邻同 key 合批」保持逐像素结果的前提【规范事实；M1 仍需重叠半透明用例双靶验证，见 §2.6】。

### 2.5 顺序 IB 的维护规则（局部更新，严禁全量重排）

- `order` 由「有序生成器」在挂载时从 `SEC_DRAW_PLAN` 全量建立；之后只在 `GEOM` 事件发生时局部更新：
  - `zIndex` 变化：只重排所属 positioned 兄弟组区间（02 §5.3 `zIndex` 行）；
  - `display:none`/脱流伪槽激活位翻转：只增删该槽位原语区间，或改预编激活掩码（02 §4.2）；
  - `ListSlot` 行数变化：只改该列表槽的实例区间（`{4,5,7,8}` 详情长度等）；
  - 纯滚动：只改滚动容器内容偏移字段与可视 `order` 裁剪区间（L1 声明式闭包，不重新 `collect`）。
- `order` 变化后，批打包器用「受影响区间起止」重跑分段：只有与变更区间相交且 key 边界的 run 需要重写实例顺序；未相交 run 原样保留。最坏复杂度 O(受影响 run 实例数)，禁止每帧拼全树签名或 O(全实例数) 重建。
- 段表本身是逐帧可重建的轻量结构（每条 run 仅 24–32B：`w0,w1,w2,firstInstance,count,barrierKind`），数量与 draw 数同阶（≤ 门限百级）。

### 2.6 本节验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① **序等价单测**（纯 Node）：对夹具模板的 `order` 重放序列 `(slotId, localOrder, 原语类型)` 与基线 `collect` + `renderer.draw` 展开序列 100% 一致（含两桶、负 z `textPass`、`nativeControl.parts`、伪子槽）；② **不跨屏障**：构造 key 序列 `A A B A` 必须产生 3 段 run（`A` 两段不相连），任何跨 `B` 合并即单测 FAIL；③ 状态命中：连续同 key run 的 `useProgram` 次数 == 不同 `programKind` 切换次数（不是 draw 次数）；④ 字段脏只触发 `bufferSubData` 区间数 == 合并后的脏区间数、不增 draw；⑤ 真实 GL 计数达到 §0.3 四组上限（40/120/45/100）。
- **像素等价风险点**：① 把负 z `textPass` 并回宿主盒 run，导致 `.btn::before{z-index:-1}` 盖住文字（基线 `scene.js:1032-1044` 的经典事故）；② 跨 `backdrop`/pass 岛/`clipSetId` 强行合批导致背景采样错代或裁剪串用；③ 实例 draw 内混合序假设在特定 GPU 驱动上不成立（须在 M1 硬件 GPU 与 SwiftShader 各跑一次重叠半透明像素对拍）；④ 同 `zIndex` 兄弟排序不稳定（生成器必须是稳定排序，保持树序）；⑤ 打包映射缺 `slotToPack` 失效保护，回收槽位后旧区间未清除导致残影；⑥ 状态缓存漏掉 `bindVertexArray`（字形批独立 VAO 与主 `vao` 交替时——基线 `fillTextureQuads` 之后手动恢复 `vao`/`buffer`，`renderer.js:2910-2911`）。
- **M1 最小验证实验**：显式 `mountIR` 合成夹具（8 个不同 `primMode`/纹理/tint 实例 + 半透明重叠矩形交错 + 带负 z `::before` 的按钮 + `<input type=range>` `nativeControl` + `zIndex` 兄弟组），在 `DPR=1/2`、两视口下：a) 导出 `order`/段表与期望序清单逐项比对；b) 停稳对拍 IR vs 旧管线（`delta>4=0`、`maxDelta≤2`）与 IR vs Chrome golden（paint/inkMass/blob，`inkMassMax=0.15`，盒 ≤0.5px）；c) 切换一个 `zIndex` 验证只变更局部 run；d) 计数器验证 draw 数 == 段表非屏障 run 数、`useProgram` == programKind 切换数。

## 3. 矢量批 A（参数化矢量实例）【规范定义 + 基线对照】

### 3.1 统一参数化实例：rect + 单色环合一，13 个 vec4 attribute

批 A 把基线里 4 个独立 program 的矢量原语——矩形填充 `FRAGMENT`（`renderer.js:42-83`）、圆角环 `INSET_FRAGMENT`（`:86-166`）、解析渐变 `GRADIENT_FRAGMENT`（`:341-430`）、梯形边框 `POLY_FRAGMENT`（`:503-509`）——统一为**一种 208 字节实例**（`VecInstance`，02 §5.1 字段偏移表），以 `primMode`（实例字段 `V_PRIM_PARAM` @44 的低 8 位）在片元内分支，attribute 槽位与基线 uniform 的对应如下：

| 实例 attribute（vec4 ×13 + `a_pos`） | `VecInstance` 偏移 | 对应基线 uniform / 语义 | 备注 |
|---|---:|---|---|
| `a_pos`（vec2，`divisor=0`） | — | 共享 4 顶点缓冲 `[0,0,1,0,0,1,1,1]`（`renderer.js:2360-2362`） | 每实例展开为 `TRIANGLE_STRIP` 4 顶点 |
| `a_rect` | 0 | `u_rect`、`u_size`（`fill` `:3167,3171-3179`） | 逻辑 px 的 `[x0,y0,x1,y1]`，吸附规则见 §3.5 |
| `a_mat_linear` | 16 | `u_matrix` 线性部（`applyMatrix` `:3143-3151`） | `m0,m1,m2,m3` |
| `a_mat_t_opacity_prim` | 32 | `u_matrix` 平移与 `u_origin`、`u_opacity`、`primMode` | `C_x,C_y` 已按 `scene.js:31-35` 同源公式预合成；`primMode = primParam mod 256` |
| `a_color` | 48 | `u_color`（未预乘 rgb + a） | 与 `FRAGMENT` 输出 `vec4(u_color.rgb, u_color.a*a*u_opacity)`（`:82`）一致 |
| `a_r01` / `a_r23` | 64 / 80 | `u_r0..u_r3`（`:49-52`） | 外圆角四角 `(rx,ry)` |
| `a_insets` | 96 | `insetFill` 的 `insets.left/top/right/bottom`（`:3894-3898`） | 单色环写四边同值 `spread` |
| `a_hr01` / `a_hr23` | 112 / 128 | `u_rh0..u_rh3`（`:3901-3908`） | 内孔圆角 `max(0, outerR - 对应边内缩)` 预计算 |
| `a_hole_cov_param` | 144 | `u_holeOffset`、`u_holeSize`、`u_covPow`、`paramRow`（`:3923-3928,81`） | `holeOffset = ((left-right)/2, (top-bottom)/2)` 对齐 `:3923`；`covPow` 擦除路径 4.0 |
| `a_aux0` | 160 | 虚线 `u_dash`/`u_pathHalf`/`u_pathCenter`/`u_pathRadius` 打包或渐变方向 | 见 §3.4 参数行分工 |
| `a_aux1` | 176 | 复杂参数行范围 / 渐变额外参数 | 由 `primMode` 解释 |
| `a_aux2` | 192 | 预留（内建附加裁剪矩形等） | v1 写 0 |

- 属性总数 **14（13 vec4 + `a_pos`）**，低于 WebGL 规范下限 `MAX_VERTEX_ATTRIBS ≥ 16`，留 2 个余量；运行时仍以 `gl.getParameter(gl.MAX_VERTEX_ATTRIBS) >= 14` 守卫，不足时该实例退回基线逐图元路径并计入回退统计（【未证实待验】真机 `MAX_VERTEX_ATTRIBS` 均 ≥16，但 wx 平台校验放 §11 清单）。
- 所有 GL 状态切换随 `batchKey`（§2.3）走状态缓存，单次 draw 的 uniform 只剩 `u_canvas`、参数纹理尺寸/单元、`u_cache` 等 batch 级常量。

### 3.2 `primMode` 分支表：先逐条对齐基线片元规则，再做实例化【代码实证】

| `primMode` | 语义 | 基线规则（`renderer.js`） | 实例化必须保留的细节 |
|---:|---|---|---|
| `0` | 圆角/直角实心填充 | `FRAGMENT` `:42-83`：无圆角时 `a=1`；有圆角时 `insideRounded`（`:55-76`）：**直边分支硬 `step(max(e.x,e.y), 0.0)`**，圆角分支等半径用精确圆 SDF `clamp(0.5-d,0,1)`（`:66-67`）、非等半径用椭圆近似 `(length(q/r)-1)*min(r)`（`:68-75`）；`r=min(cornerRadius,b)`；`covPow != 1` 时 `a=pow(a,u_covPow)`（`:81`） | **保留 `fill` 直边硬 step 与圆形分支的半像素覆盖**；不要与 `ring` 的直边 clamp 混用（两者直边 AA 规则相反，见 `primMode 1`） |
| `1` | 单色环 / 边框环 / inset 阴影环（无 dash） | `INSET_FRAGMENT` `:86-166`：外层 `rounded()` **直边分支也用 `clamp(0.5-max(e.x,e.y),0,1)`**（`:121` 注释：硬 step 会让半像素 1px 环整行 coverage=0），`a = outer * (1 - hole)`（`:161-163`），`hole` 用 `v_pos - u_holeOffset` 与 `u_holeSize`（`:160-162`） | 四边不等宽用 `a_insets`；内孔圆角按对应两条边减（`insetFill` `:3901-3908`）；等宽等色圆角边框走吸附快路径（§3.5）；`dashOn=0` |
| `2` | 解析渐变（linear / repeating-linear / radial） | `GRADIENT_FRAGMENT` `:341-430`：stops 上限 8（`fillGradient` `:2964`）、`mixPremul` 预乘插值（`:400`）、`kind==1` 做 `mod` repeat（`:421`）、带圆角 coverage（`:425-426`）；`u_gradBox/u_gradDir/u_gradOriginOffset/u_gradLen/u_gradCenter/u_gradRadii`（`fillGradient` `:2952-2961`） | 渐变几何参数与 stops 进**参数数据纹理**（§3.4），实例只带 `paramRow`；`u_size`/圆角规则同 `fill`（`frame(rect)` 不吸附，`renderer.js:3129`） |
| `3` | 复杂环/虚线（路径弧长切段） | `INSET_FRAGMENT` 的 `dashCoverage` 分支（`:132-159`，`dash` uniform `:3925-3932`）：沿边框中线圆角路径按周长参数（含角区弧长）连续切段，相位 `u_dash.w` | 路径参数（`half/radius/center/dashLen/period/phase`）进参数行（§3.4 行类型 `0x03`）；`dashOn=1` 在片元里复用同一 `dashCoverage` 公式 |
| `4` | 阴影缓存贴图 / 内阴影 FBO 合成结果 | 由批 B（纹理）承接（`drawShadow` 贴回、`composite(targetA.texture)`），不进批 A | 见 §8.3；`primMode=4` 保留但 v1 调度器改派批 B |

- **统一片元的结构**：一个顶点着色器按 `a_mat_linear/a_mat_t_opacity_prim/a_rect` 计算 `v_pos = (a_pos-0.5)*u_size` 与 `applyTransform`（同 `VERTEX` `:21-39`）；片元按 `primMode` 分支到对应 coverage/color 计算，最后统一输出 `vec4(color.rgb, color.a * cov * opacity)`（非预乘，和全部基线片元一致）。若分支导致 GPU 寄存器压力过高，允许编译期按 `primMode` 拆成 2 个 `fragVariant`（`fill/gradient` 与 `ring/dash`），但**不得改变任何数值公式**。
- **实现红线**：禁止用「统一一套圆角 AA」偷懒合并 `fill` 与 `ring` 的直边规则；禁止改动椭圆圆角近似公式与 `min(r, half)` 截断；禁止在 shader 里重算 `Math.round` 吸附（吸附在字段写入期按 §3.5 预计算进 `a_rect`，shader 只做纯浮点）。

### 3.3 四边异色边框：离线拆子实例，禁止退回逐边 draw【代码实证】

基线 `border()`（`renderer.js:3194-3425`）的四条分支：

| 基线分支 | 条件与代码 | IR 离线展开 |
|---|---|---|
| 等宽等色圆角快路径 | 有圆角 + `uniformWidth && uniformColor && allSolid`（`:3245-3261`）：吸附 `ringRect` 后一次 `insetFill(spread=top)` | **1 个 `primMode=1` 子实例**（`V_INSETS` 四边同写 `top`，`V_HR` 预计算） |
| 同色不等宽圆角 | 有圆角 + `uniformColor && allSolid`（`:3264-3267`）：`insetFill(insets{left,top,right,bottom})` | **1 个 `primMode=1` 子实例**（四边不同 inset） |
| 异色/非实线圆角（axis-aligned） | `:3275-3370` 用 `scissor` 截角区 + 四边直段，逐段 `ring()` 调 `insetFill`；同色全虚线走 `:3294-3319` 路径弧长 `dash` | 离线把每段热区展开为独立 `primMode=1/3` 子实例（每子实例自带截断后的 `V_RECT`/`V_INSETS`/`V_HR`/`V_COLOR`，自身几何已限定在角区或边段内，不再依赖 `scissor`）；子实例个数由 CSS 已知（4 角 + 4 边，虚线按 `dashLayout` 段数离线固定，动态变长走 `GEOM` 重写该槽子区间） |
| 异色/无圆角/变换矩形（bevel 梯形） | `:3375-3421` `side(0..3)` 每边 `fillPoly(points, tintOf(index))`；虚线逐像素段 `fill` 近似（`:3388-3403`） | 无圆角时每边是轴对齐矩形（或变换后的平行四边形），离线展开为最多 4 个 `primMode=0` 子实例（每边独立 `V_COLOR` 与 `V_RECT`），或 `primMode` 1 带四边不同色由参数行逐边色驱动（M1 采用固定 4 子实例的稳定槽位表，容量不随颜色变化）；变换矩形下保留 `fillPoly` 等价参数化路径（v1 该子集走 L3 回退，记为验证项） |

- **「四边异色不定义在单实例 `V_COLOR` 内」**（02 §5.1 `primMode` 说明）：一个 `VecInstance` 只有一个 `V_COLOR`；离线按上表拆成固定数量的子实例，槽位表在模板编译期固定（每子实例独立槽位、独立 `V_COLOR`），运行期换色只写对应子实例 `V_COLOR`（`FIELD`），**不改变实例条数、不触发 `GEOM`**。
- 基线用 `gl.scissor` 做角区/边段截断（`renderer.js:3317-3350`）导致 GL state 抖动；IR 展开子实例后 scissor 消失，`scissorId=0`，连带到 `batchKey` 不再被 scissor 分裂。

### 3.4 参数数据纹理（`PARAM(row, col)`）：`texelFetch` 直读，GL1 定点解码

渐变 stops、虚线路径、滤镜矩阵链等复杂参数**不塞进实例 attribute**，离线写入全局只读参数表；实例只在 `V_HOLE_COV_PARAM +12`（`paramRow`）等字段写行号。

- **逻辑行宽**：每行 **128 个 f32 槽（512 字节）**，按 `paramRow` 索引；表按行类型分块，首 4 槽为 `[rowKind, fieldCount, versionTag, reserved]`。
- **WebGL2 后端（M1 主路径）**：参数纹理为 `RGBA32F`，行 = **32 texels × RGBA（128 floats）**，`NEAREST`、`CLAMP_TO_EDGE`、无 mipmap；片元用 `texelFetch(u_paramTex, ivec2(col, row), 0)` 直读（列号 = `slot % 32`，通道 = `slot / 32 mod 4` 之类的整除取模；不依赖 filter 精度，完全确定）。
- **WebGL1 后端（无 `texelFetch`、无浮点纹理或扩展缺失）**：同一逻辑行按字节原样存为 **128 texels × RGBA8（512 字节，1 个 texel 恰好 1 个 f32 的四字节位模式）**；片元用 `texture2D(u_paramTex, texelCenter)` 取出 4 个归一化字节后在 GLSL ES 1.00 里按 IEEE-754 指数/尾数重建 f32（约 10 条算术指令、逐位一致，不依赖位运算扩展）。若目标平台连 `NEAREST` 采样非 2 的幂纹理都受限，则退化为「该渐变实例单独 uniform 绘制（每实例 1 draw，进单独 run）」或 L3 回退，并写进 M1/M2 微信验证报告——**不默认承诺 GL1 全量参数纹理可用**。
- 行内布局（节选，全部列号固定进 schema 与 `schemaHash`）：

| `rowKind` | 用途 | 槽位 |
|---:|---|---|
| `0x01` | 单层 linear / repeating-linear 渐变 | `4..5` `box(w,h)`；`6..7` `dir`；`8` `len`；`9..10` `originOffset`；`11` `repeat`；`12` `stopCount`；`13..52` 8 个 stop × `[r,g,b,a,pos]`（40 槽） |
| `0x02` | 单层 radial 渐变 | 同 `0x01`，`6..7` 为 `center`、`8..9` 为 `radii`；其余同 |
| `0x03` | 复杂环/虚线路径 | `4..11` `pathHalf(2)/pathCenter(2)/pathRadius(2)/dashLen/period`；`12` `phase`；`13` `dashOn` |
| `0x04` | 多层背景层表（`background-image` 倒序层索引） | 每层 8 槽：`kind(渐变行号/url纹理句柄)/size/position/repeat/clipFlags/radiiMode`，最多 5 层（CSS 常见上限；超限编译期拒绝升 L3） |
| `0x07` | 单叶颜色矩阵 filter 链（§9） | 每步 12 槽（3×3 矩阵 9 + 偏移 3）× `FILTER_MAX_OPS=8` 步 = 96 槽，`4` 槽头（`stepCount`、`filterAlpha`、`clampEachStep`、保留）；共 100 槽 ≤ 128 |

- 参数表在装载时一次性 `texImage2D` 上传（只读），运行期不重传；参数表内容更改（如动态新建渐变）只能走离线/重编译路径或 `statePatch` 预编行（`SEC_STATE_PATCH` 只写 `paramRow`）。**严禁运行期每帧重建参数纹理**。

### 3.5 保留 `round` 吸附与 AA 规则（字段写入期预计算，shader 只看最终值）【代码实证】

| 规则 | 基线代码 | IR 落地 |
|---|---|---|
| 轴对齐判定 | `axisAligned = m[1]===0 && m[2]===0 && m[0]===1 && m[3]===1`（`fill` `:3161`） | 在写 `V_MAT_*` 的字段写入器尾部判定并同步重算 `V_RECT`（02 §5.3 `transform` 行） |
| `fill` 吸附 | 轴对齐：`snapFrame`（`Math.round` 四边，`:3132-3135`）；**真圆**（任一角半径 ≥ `half-0.01`）：`round` 左上 + `ceil` 右下 + 直径回拉（`:3164-3179`）；非轴对齐：`frame(rect)` 不吸附 | `V_RECT` 直接写吸附后的 `[x0,y0,x1,y1]`；`V_AUX2` 或 `subFlags` 位标 `isCircle` 让 shader 用 `ceil` 直径而非盒差（`u_size` 在 `fill` `:3179` 用 `circleW/circleH`） |
| `ring`/`gradient` 不吸附 | `frame(rect)`（`:3129,3913`） | `V_RECT` 直接写未吸附边界 |
| 等宽圆角边框快路径吸附 | `ringRect` 走 `snapFrame`（`:3250-3256`） | 离线/写入器对 `primMode=1` 等宽分支同步吸附 |
| `insetFill` 不吸附 | `:3913` `frame(rect)`（注释说明全局吸附会回归） | 写 `V_RECT` 不吸附 |
| 直边/圆角 AA | `fill` 直边 `step`、圆角 `clamp(0.5-d)`；`ring` 直边也 `clamp(0.5-d)`；`covPow` 指数；`discard a<=0` | 逐 `primMode` 照抄公式，见 §3.2 |
| 阴影/边框/字形出挑 | 不改变原语几何；`ownGroups` 的 region 额外扩 48px（`renderer.js:4939-4950`） | 岛 ① 包围盒外扩规则见 §6.2（用解析后的阴影参数，不用字符串正则） |

### 3.6 批 A 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 批 A 覆盖全部 `primMode 0/1/2/3` 与四边异色拆分，9 款游戏编译产物中未映射矢量原语 = 0（否则列回退清单）；② 连续同 key 的 N 个矢量图元（N ≥ 50）只产生 **1 次** `drawArraysInstanced` 与 1 次 `useProgram`；③ 实例 attribute 数 ≤ 14 且运行时守卫通过；④ `paramRow` 参数纹理一次上传、稳态 `texImage2D` 次数 = 0；⑤ 停稳对拍 IR vs 旧管线 `delta>4=0`/`maxDelta≤2`，对 Chrome golden `paint/inkMass/blob`（`inkMassMax=0.15`、盒 ≤0.5px），`DPR=1/2` 双测。
- **像素等价风险点**：① 把 `fill` 直边 `step` 与 `ring` 直边 `clamp` 统一，半像素边界整行掉色或糊边（`renderer.js:121, 55-76`）；② 真圆的 `ceil` 直径规则丢失导致 list-markers/圆点差 1px；③ 圆角椭圆近似改用精确椭圆方程产生边角残差；④ `covPow` 擦除路径漏设导致 inset 阴影内沿硬切；⑤ 四边异色子实例 order 错（基线 scissor ring 的绘制顺序是角区先、边段后）导致同色角与边重叠处 alpha 堆积差；⑥ 参数纹理行号错位/行宽改版未进 `schemaHash`；⑦ GL1 浮点位解码误差或纹理限制未处理被当已通过；⑧ 渐变 `mixPremul` 预乘插值被改成直通插值（半透明 stop 处中间色偏）。
- **M1 最小验证实验**：构造「矢量矩阵板」模板：直角/圆角/真圆/椭圆角/四边异色/不等宽圆角/虚线环/linear+radial 渐变（含半透明 stop 与 repeat）/inset 阴影环，每种 20 个实例连续排布，在 `DPR=1/2` 与两视口下：a) 单一 drawArraysInstanced 计数断言；b) 与旧管线停稳 `delta>4=0`/`maxDelta≤2`、与 Chrome golden 过 `paint/inkMass/blob` 与盒 ≤0.5px；c) 人为把 `ring` 直边改成 `step` 与把真圆 `ceil` 改 `round` 的负例必须被像素门抓出（证明门本身有分辨力）；d) GL1 后端（`WebGLRenderingContext` 副本/无实例化 mock 上下文）单独跑一遍并报告像素与 CPU 展开耗时，不并入 GL2 结论。

## 4. 纹理/字形批 B（跨 item 攒批 + 图集）【规范定义 + 基线对照】

### 4.1 从「按 item flush + uniform tint」到「跨 item 实例属性化」

基线 §1.2 已坐实：字形批是唯一实例化 draw，但 `fillTextureQuads`（`renderer.js:2835-2917`）每次调用都 `bufferSubData` + `useProgram` + `u_matrix/u_origin/u_tint/u_opacity` uniform + 一次 `drawArraysInstanced`，且 `quads.length < 2` 永久回退为逐 quad `fillTexture`（`:2843-2852`）；暖对战每帧 `batches=157 / fallbackCalls=116`（回退数=单 quad item 数，探针口径见 §1.2）。批 B 的设计目标是把基线 `fillTexture`（`:2743-2782`）、`fillTextureQuads`、`fillTextureClipped`（`:3099-3125`）统一成一种 **128 字节 `TexInstance`**（02 §5.1 偏移表），**跨 item 连续攒批**：

| 实例属性（vec4 ×8 + `a_pos`） | `TexInstance` 偏移 | 对应基线 | 说明 |
|---|---:|---|---|
| `a_rect` | 0 | `u_rect`/`u_size`（`fillTexture` `:2765,2768`） | 目标逻辑盒 `[x0,y0,x1,y1]` |
| `a_uv_rect` | 16 | `u_uv`（`:220,228`）、`a_uvRect`（`:2880-2883`） | `u,v,spanU,spanV` |
| `a_clamp` | 32 | `u_clamp`（`:2757-2760`）、`a_clamp`（`:2884-2891`） | 纹素中心钳位区间（在实例打包时按目标纹理尺寸算好，**不再每 quad 做 `Math.min/max`**，消灭 `:2884-2889` 热循环） |
| `a_tint` | 48 | `u_tint`（`:2771`）、首 quad `tint` | 默认 `(1,1,1,1)`；非白 tint 的准入见 §4.3 |
| `a_mat_linear` | 64 | `u_matrix` 线性部 / `a_rect`+矩阵（GLYPH_BATCH 顶点式 `:173-198`） | 每实例自带矩阵，**跨 item 不同 transform 可同批**（基线字形批共享 `u_matrix` 是跨 item 不可合批的根因之一） |
| `a_mat_t_opacity_texmode` | 80 | `u_origin`、`u_opacity`、`texModeParam` | `C_x,C_y` 同源预合成；`texMode` ∈ `{0 直通 RGBA 位图, 1 白模/alpha 遮罩, 2 字形带色 cell, 3 TEXTURE_2D_ARRAY 页, 4 clip:text 背景采样, 5 阴影/缓存贴图}` |
| `a_param` | 96 | `texLayer`、`clip:text` 辅助 UV 起点、`filterParamRow` | `texLayer` = 图集页号或数组层号（整数 f32）；`filterParamRow = -1` 表示无单叶 filter |
| `a_aux_uv` | 112 | 阴影 UV 区域 / 双纹理辅助参数 | 由 `texMode` 解释 |

- **顶点与采样**：顶点着色器按 `a_mat_linear/a_mat_t_opacity_texmode/a_rect` 计算 `v_pos` 与 `v_uv`（对应基线 `TEXTURE_FRAGMENT`/`GLYPH_BATCH` 的 `v_uv` 推导）；片元对 `texMode∈{0,2,3}` 走单次 `texture`/`texture2D` 采样 + `clamp` 纹素中心坐标（与 `TEXTURE_FRAGMENT` `:231-232` 及 GLYPH 顶点/片元 `:198-214` 的 clamp 语义一致，**钳位值已在 `a_clamp` 预计算**）；`texMode=1` 用采样 alpha 乘 `a_tint`；`texMode=4` 双采样（字形 alpha 遮罩 × 背景纹理/参数行）；`a_param.filterParamRow >= 0` 时追加 §9 的颜色矩阵步骤。
- **跨 item 攒批规则**：同一 `batchKey`（同图集页/同数组、同 `clipSetId`、同 blend/target）下的相邻实例不论来自多少个 item（文字段、`<img>`、SVG、`background-image:url`、阴影缓存纹理）全部收进同一 run；只有当 `texture`/图集页/裁剪/混合/目标变化或屏障才切段。单个 quad 不再是回退条件（实例数 1 的 run 仅在该 run 孤立时出现，且不会退回逐 quad `fillTexture` 的 uniform 路径）。
- **`canvasRef` 纹理**：3D 画布（纹理合成模式，§10）与 2D 画布按 `canvas.__drawVersion()` 判断是否 `updateTexture`（基线 `scene.js:288-298`）；画布纹理作为 `texMode=0` 实例进批 B，其 item 位置是硬屏障（§2.3）。

### 4.2 公共图集、WebGL2 `TEXTURE_2D_ARRAY` 与微信验证门【规范 + 待验】

- **M1 默认：公共 2D 图集页 + `texBinding` 切页**。字形图集沿用基线 `src/text/glyphs.js` 的光栅管线（canvas 光栅 → 纹理；`atlas.reset` 清空重建，`glyphs.js:814-835`）；所有静态图片/SVG/阴影缓存纹理尝试合入少量公共图集页。**图集页数 = `batchKey.texBinding` 的取值数**，M1 目标单页或 ≤2 页（同屏）；跨页相邻实例切一个 run（`bindTexture` 一次）。图集页重建（glyph overflow/新图解码）只改对应实例的 `a_uv_rect`/`texBinding`（`GEOM|FIELD`），**不触发 `clearRuns` 式全清**（对照 §1.4 P0-C 的 `atlasOverflow → clearRuns`）。
- **WebGL2 `TEXTURE_2D_ARRAY` 候选（默认关，验证通过后启用）**：把多个图集页作为数组层一次绑定，实例 `a_param.texLayer` 选层，页切换不再切 `texBinding`、可进一步减少 run 数。启用前置门（写进 `07-WEIXIN-PLATFORM-CONSTRAINTS` 与 `06`）：① `gl.getParameter(MAX_ARRAY_TEXTURE_LAYERS)` 足够且 `TEXTURE_2D_ARRAY` 采样在 wx 模拟器/真机返回正确层像素（逐层 1×1 彩色探针）；② `texImage3D` 上传整数组的耗时与内存可接受；③ 多页 glyph atlas 与 mipmap 不需要（NEAREST，2D 数组无 mip 问题）。未过门时统一走 2D 图集页；GL1 无数组纹理（§11）。
- 图集化优先级（岛 ③ 与高 blur 阴影）：**M1 先把阴影/`clip:text` 缓存纹理放独立池化纹理复用**；图集化是 M1 之后的优化项，须过 256×256/512 页溢出与 LRU 淘汰后像素重烘门。

### 4.3 位图 RGBA 色烘内不可盲目 tint：三种 `texMode` 与 M1 验证计划【代码实证】

- 【代码实证】字形图集 cell 键含 `fill` 与 `stroke`：`glyphs.js:525-526` `key = font + "|" + letterSpacing + "|" + variant.key + "|" + fill + "|" + (stroke ? ...) + "|" + ch + "|" + bucket + "|r" + boost`——**字色被光栅进 RGBA cell**；而 `lineQuads` 产出的 quad `color` 恒为 `WHITE_TINT`（`glyphs.js:781`），基线 `fillTextureQuads` 的 `u_tint` 因此恒白。位图纹理（`fillTexture`）经 `u_tint` 乘 `sampled.rgb * tint.rgb`（`TEXTURE_FRAGMENT` `:233`）：对**带色 RGBA 位图**乘非白 tint 会把颜色乘两遍（变暗/偏色）；对**白模/alpha 遮罩**才是正确染色。
- 规范：在 IR 资产清单里给每个纹理/图集 cell 标 `texMode`（编译期静态注册 + M1 运行时探针复核）：
  - `texMode=2` 字形带色 cell：`a_tint` 必须为白（`1,1,1,1`，alpha 可带 opacity）；文本换色通过**选对应色 cell**（`a_uv_rect`/`cellKeyId` 变，标 `G|F`）或 M1 之后引入的「白模字形 + 实例 tint」模式（需单独过 inkMass 门，因其 AA 墨重与烘色 cell 不同）。
  - `texMode=0` 带色位图（照片/卡图/彩色 SVG）：`a_tint` 白（仅 `opacity` 生效）。
  - `texMode=1` 白模/单色遮罩（纯白或靠 alpha 成形的图标/单色 SVG）：允许 `a_tint.rgb` 实例染色；准入须证明源 RGB 恒为白且轮廓全靠 alpha（离线校验源文件；运行时 SVG 参数化颜色仍优先走「按颜色键预烘多份」而不是 tint）。
- **M1 验证计划**：
  1. 探针：在 M1 夹具挂载后，用 `gl.readPixels`（仅测试工具，**不进入 IR 正常渲染路径**；正常路径保持 `readPixels=0` 报告）抽检字形图集 cell 与位图纹理的通道语义（RGB 是否有色、alpha 是否独立、是否预乘）。
  2. 正例：`texMode=2` 白 tint 采样与基线逐像素 `delta>4=0`；`texMode=1` 染色图标与 Chrome golden `inkMass ≤0.15`。
  3. 负例：故意对 `texMode=2` 带色 cell 施加非白 tint（如 `(0.5,0.5,0.5)`），断言像素/inkMass 门抓出失败——证明「禁止盲 tint」规则被工具链强制。
  4. 记录两种文本染色策略的 inkMass 差（烘色 cell vs 白模 tint），作为后续是否引入 tint 字形的判据。

### 4.4 批 B 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 同屏全部文本（含多个 item）在同一图集页与同一 `clipSetId` 区间内只产生 **1 次** `drawArraysInstanced`（对照基线暖对战 273 次 `fillTextureQuads` 调用/帧、其中 116 次单 quad 回退）；② 单 quad item 不再触发回退计数器（IR 报告 `fallbackCalls=0`）；③ 跨 item 变换/opacity/tint 全部经实例属性、0 次 per-item `useProgram`；④ 纹素中心钳位与基线 `fillTexture` `:2757-2760,2884-2891` 数值全等（单测对照）；⑤ 停稳对拍双靶通过。
- **像素等价风险点**：① `a_clamp` 预计算用错纹理尺寸（`textureSizes` 对 SVG 放大后的实际像素尺寸，`renderer.js:2744-2760`）导致边缘双线性混入画外纹素；② 带色字形被非白 tint；③ 图集页溢出后 UV/页号未同步造成错字/错图；④ 位图直通 alpha 与预乘假设混用（`TEXTURE_FRAGMENT` 输出未预乘，若在岛 ① 预乘 FBO 中绘制必须走 `blendState=1` 的 `blendFuncSeparate`，而不是改片元输出）；⑤ 图集页切换漏绑定（`bindTexture` 缓存过期）导致一帧错页；⑥ `clip:text` 双纹理单元未避开 Three 占用单元（基线 `TEX_BASE=8` 的规避，`renderer.js:2312-2315`）。
- **M1 最小验证实验**：一个跨 6 个 item 的混排夹具（标题彩色字 + 数值字 + 2 张 PNG 卡图 + 1 个单色 SVG 图标 + 1 个 `clip:text` 渐变标题）在 `DPR=1/2` 下：a) 断言批 B run 数 ≤ 2（图集页数）且无单 quad 回退；b) 与旧管线停稳 `delta>4=0`/`maxDelta≤2`；c) 与 Chrome golden `paint/inkMass/blob`、`inkMassMax=0.15`、盒 ≤0.5px；d) 换色/换图只触发 `a_uv_rect`/`a_tint` 局部 `bufferSubData` 且 draw 数不变；e) 强制图集第二页后验证切页 run 与像素。

## 5. 裁剪：M1 硬件 MSAA stencil + 数值 intern `clipSetId`，灭掉 url 背景新数组

### 5.1 基线裁剪机理与失效点【代码实证】

- **裁剪链来源**：`collect` 为每个 item 建 `clipChain`：`ownClip` 在 `overflow-x/y` 命中 `hidden|clip|auto|scroll|overlay` 时生成（`scene.js:890-902`），祖先 `clip-path` 生成 `clipPathOnly` 条目（`scene.js:892-904`），`next = ownClip ? clips.concat([ownClip]) : clips`（`scene.js:904`）——**每次 collect 新建数组**；`recollectScopes` 改子项时同样 `parentItem.clipChain.concat([ownClip])`（`scene.js:1473`）。
- **`setClip(clips)`**（`renderer.js:4456-4520`）：
  - 快路径（B5c，`:4465-4482`）要求 `nonEmpty && 未禁用快路径 && clipStencilReady && lastClips === clips && lastClipTarget === drawTarget && clipStencilEpoch === lastClipStencilEpoch`，通过后**仍要**调 `clipStencilShapes(clips, activeDrawStyle)` 并与 `lastStencilShapesSnapshot` 数值逐项比对（`:4471-4472`）才命中；
  - miss 路径：`clearStencil(0)` + `clear(STENCIL_BUFFER_BIT)`、`colorMask(false…)`、`disable(BLEND)`（`:4495-4501`），对每个 shape 用 `stencilFunc(EQUAL, index)` + `stencilOp(KEEP, KEEP, INCR)` + `fill(shape.rect, [1,1,1], shape.radii)`（shape 带 `world` 矩阵则用该矩阵，`:4502-4509`）；收尾 `colorMask(true…)`、`enable(BLEND)`、`stencilFunc(EQUAL, shapes.length)`（`:4510-4513`）；空 `clips` 只 `disable(STENCIL_TEST)`（`:4485-4492`）。
  - `clipStencilShapesCached`（`:2245-2260`）：对每条 clip，`!clipPathOnly` 取 `radiusShape`；`clip.style !== activeStyle` 时取 `clipShape`（**自身 `clip-path` 不重复进 stencil**，由效果 shader 的覆盖率统一乘）。
- **快路径被打穿的真实原因**：调用侧不断造新数组/新元素——collect 的 `concat`（`scene.js:904,1473`）、backdrop 的 `savedClips.concat([ownClip])`（`renderer.js:2634`）、**url/纹理背景平铺的 `setClip([{ rect, style: clipStyle, world: currentTransform.matrix }])`（`renderer.js:4614-4618`；任务书旧引写作 `scene.js:4618`，`c8b2f04` 实测在 `src/gl/renderer.js:4618`）后 `setClip(null)`（`:4629`）**。B5c 上线后快路径命中率实测约 41.9%（`b5c-setclip-fastpath-report.md` 摘要见 §1.3）；Pass A 冷卡组（B5c 前）每帧 **35.9 次** `setClip` 模板 draw 占非 Three draw 92.3 的 38.9%（§1.3 表）。
- **基线 url 背景路径的连带状态破坏**：`drawImageLayer` 用 `setClip([自己的圆角框])` 覆盖掉元素原有的祖先裁剪链，画完再 `setClip(null)`；回到 `draw()` 继续画本元素位图/border/文字时 `STENCIL_TEST` 已关、`lastClips=null`，**本元素后续 border/inset/文字失去祖先模板裁剪**，且 `clipStencilReady=false` 使下一次任何裁剪都要全量重建。这是 E2 修正集（§0.2）的第二个坐实缺陷。
- **离屏目标 stencil 附件**：主目标 MSAA 走 `makeMsaaTarget`（`renderer.js:3043-3066`：`DEPTH24_STENCIL8` renderbuffer，失败回退单采样 `sceneTarget`）；组目标 `makeGroupTarget` 同规格（`:3539-3565`）。**任何缺 stencil 附件的离屏目标会让模板测试静默失效**（基线教训记入 `01` 与 `06`）。

### 5.2 `clipSetId` 数值 intern 规范【规范定义】

1. **不可变形状链记录**：`clipSet` 是**规范化裁剪形状列表**，每个 entry 定长 18 个 f32：`flags`（bit0 `isRadiusShape` / bit1 `isClipShape` / bit2 `hasWorld`）、`rect[4]`、`world[6]`（2D 仿射 `a,b,c,d,e,f`，无变换写单位值）、`radii[8]`（四角 `rx,ry`，直角写 0；`clipShape` 无圆角写 0）。表项一经 intern **不可变**（任何数值变化产生新 ID），杜绝「原地改数组 + 快照比对」。
2. **规范化**：-0 归一为 +0；`NaN/Inf` 拒绝（该实例标回退）；`world` 无变换归一为单位阵；形状按祖先到自身顺序；`clipPathOnly` 与「自身 clip-path 由 shader coverage 处理」的规则在**生成链时**落为对应 `flags` 位与是否收录 `clipShape`（祖先 `clip-path` 生成 `isClipShape` 条目，自身不生成）。
3. **增量 intern 与缓存**：运行期维护 `internTable`（内容键 → `clipSetId`；内容键仅在新组合出现时构造一次，命中路径是 `(parentClipSetId, ownClipCanonicalId)` 两级 memo Map 的 O(1) 查表或新键 intern；同内容不同数组引用必得同 ID，差 0.01px 必得不同 ID，见 `01` INV-15）。`clipSetId=0` 表示空链（`STENCIL_TEST` 关）。
4. **生成时机**：模板编译期预 intern 全部静态裁剪链；动态几何（滚动平移、transform、圆角变更、尺寸变化）在 `LAYOUT/GEOM/FIELD` 写入器里重算受影响实例的 own clip 规范值并 intern 出新 ID（仍是 O(变更槽)），**绝不在 draw 热路径构数组/对象**。
5. **应用与快路径**：`applyClipSet(id)` 查 intern 表得形状列表与 `shapeCount`，按 5.1 同一语义画模板（`EQUAL index → INCR`，收尾 `EQUAL shapeCount`）；**快路径判据退化为纯整数**：`lastClipSetId === id && clipStencilReady && lastClipTarget === target && clipStencilEpoch === lastEpoch` 即跳过重建（不分配快照数组、不做数值比对）；`clipStencilEpoch` 仍由 5 处 clear、切目标与 `present` 递增（对应基线 `:4421-4425` 注释）。
6. **消灭 url 背景新数组（`renderer.js:4618`）**：背景图层的裁剪是「元素当前 `clipSetId` + 本层圆角框 + 当前 world」派生出的子链：在 `GEOM/FIELD` 阶段由增量 intern 得 `bgClipSetId`，该元素背景图层原语的实例字段写 `clipSetId = bgClipSetId`；后续 border/inset/文字/border 仍用元素原 `clipSetId`（**祖先裁剪保留**、不再 `setClip(null)` 泄漏）。两个 `clipSetId` 不同只在 `batchKey` 上切一个 run，由状态缓存各应用一次模板；没有每帧新数组、没有快路径击穿、没有「后续图元丢祖先裁剪」。
7. **backdrop 自身圆角裁剪**（基线 `renderer.js:2634` `savedClips.concat([ownClip])`）同理：`internClip(parentClipSetId ⊕ ownBorderRect)` 一次 intern 并缓存到 backdrop 岛参数（§7），不每次拼数组。

### 5.3 片元 SDF 多 clip 列：后期可选，M1 默认 off【规范 + 未证实待验】

- 把多个裁剪形状塞进片元循环做 SDF 求值可进一步省 stencil 模板 draw，但它在圆角交叉、旋转嵌套、椭圆角处是**新的光栅器**，且 wx WebGL1 的循环上界/片段指令数受限。规范：**M1 一律硬件 MSAA stencil + 数值 `clipSetId`**，SDF 多列默认 off；如后期启用，须单独过 Chrome 原版像素门（含旋转嵌套圆角用例）与内部两臂 `delta>4=0`/`maxDelta<=2`，并作为独立 ADR 决策，不得与 M1 验收混谈。

### 5.4 裁剪的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 同内容不同数组引用 → 同 `clipSetId`；差 0.01px 圆角/半径或 world → 不同 ID（intern 单测）；② 连续 N 个同 `clipSetId` 图元只做 **1 次** `applyClipSet` 模板绘制（模板 draw 数 = `clipSetId` 切换次数 × shapes，状态缓存命中时 0）；③ 帧内 draw 热路径**新建数组/对象次数 = 0**（分配采样）；④ url 背景圆角卡用例：背景被自身圆角裁剪、且后续 border/文字仍被祖先圆角裁剪（E2 修正集靶 B）；⑤ 所有离屏岛 FBO 带 `DEPTH24_STENCIL8`（或 GL1 `DEPTH_STENCIL`）且 `checkFramebufferStatus=COMPLETE`；⑥ Pass A 对照重测后 `setClip` 模板 draw 占非 Three draw 显著下降并如实报数（不拿 B5c 前 35.9 当当前默认基线，见 §1.6）。
- **像素等价风险点**：① intern 键漏字段（world/radii/`clipPathOnly`/`isClipShape`）→ 错误复用模板裁错人；② 把元素自身 `clip-path` 也画进 stencil 与效果 shader 覆盖率双乘（基线 `clipStencilShapesCached` `:2255` 的 `style !== activeStyle` 条件必须在 IR 编译/生成期等价表达）；③ 祖先 `clip-path` 的 `clipShape` 缺失（只取 `radiusShape`）；④ 动态数值写入后未重 intern（复用旧数组引用）→ 旧模板残留；⑤ 离屏 FBO 缺 stencil 附件；⑥ 切目标/clear 后未失效 `clipStencilReady`，stencil 为空导致 EQUAL 测试全灭（基线 `scene.js:4963,4979` 的重放教训）；⑦ url 背景由 `setClip` 改为派生 `clipSetId` 后，图层顺序或角区绘制范围与基线 scissor/模板路径差异。
- **M1 最小验证实验**：夹具 = 三层嵌套圆角 `overflow:hidden` 容器（含旋转/缩放变换层）+ 一个祖先 `clip-path:circle/inset` + 圆角卡上 `background-image:url()` + 文字子节点 + 动态滚动/尺寸变更：a) 断言静态链全部预 intern、动态变更只增新 ID；b) 连续同 ID 实例模板 draw 次数 = 1；c) E1 保持集对旧管线停稳 `delta>4=0`/`maxDelta<=2`，E2（url 背景后接 border/文字）走靶 B 对 Chrome golden 的 `paint`/`inkMass`/`blob`（`inkMassMax=0.15`、盒 ≤0.5px）并输出修正前后差异区域；d) 人为删掉祖先 `clipShape` 的负例必须被像素门抓出；e) 全链路统计 `setClip` 模板 draw 数与 `clipSetId` 切换数。

## 6. 离屏 pass 岛 ①：`opacity` 组 / `mask` / 多子树 `filter`

### 6.1 基线组机制与 `srcA²` 偏差的精确表述【代码实证】

- **扫描期建组链**：`collect` 里每层元素维护累计 `opacity`；`ownOpacity < 1` 时向 `groupChain` 压入 `{kind:"opacity", key: node, value: 累计绝对 opacity}`（`scene.js:861-863`），有 CSS mask 时压入 `{kind:"mask", key: node, mask}`（`scene.js:863-864`、`maskDescriptorOf` `scene.js:327-347`）。`resolveChainTextures` 在绘制前把 mask 纹理解析进链。
- **组栈**：`syncChain(chain)` 按 key 前缀对齐，多余的 `popLevel`、不足的 `pushLevel`（`renderer.js:3820-3825`）。`pushLevel`（`:3763-3782`）：取 `groupTargets[depth]`（全屏 `makeGroupTarget()`）、绑定、`clear(COLOR|STENCIL)`、置 `drawTarget=target`、入栈；`opacity` 级别算 `level.alpha = parent > 0 ? entry.value / parent : entry.value`（`:3774-3781`，因父组已乘过父 alpha，只补相对比值）。`popLevel`（`:3812-3818`）：恢复 `drawTarget=baseTarget`、`resolveGroupTarget`、`kind==="mask"` 调 `compositeMask` 否则 `compositeGroup(target.texture, level.alpha)`。
- **`compositeGroup`**（`:3642-3668`）：`clipStencilReady=false`、`disable(STENCIL_TEST)`，设 `blendFunc(ONE, ONE_MINUS_SRC_ALPHA)`（`:3657`），`GROUP_FRAGMENT` 输出 `vec4(src.rgb * u_opacity, src.a * u_opacity)`（shader `:533-542`）——**它假定组纹理是「RGB 已预乘、alpha 为真实覆盖率」**。`compositeMask`（`:3783-3810`）同样按预乘 over 合成，组纹理与 mask 双采样。
- **元素自身 `opacity<1` 的 `ownGroups`**（`renderer.js:4928-4977`）：以 `ownKey = 圆角量化 rect | opacity` 查/建 `ownGroupPool`，全屏 `makeGroupTarget()`、按轴对齐元素盒 ±48px margin 的 `region` 做 scissor clear（非轴对齐退化为全屏），把本元素盒/文字都画进组 FBO，文字趟或帧末 `sealOwnGroup` 按 `absolute/baseAbsolute` 合成；`flushGroups`（`:3855-3858`）在切层、捕获段时强制闭合。
- **`srcA²` 偏差的精确机理（与 `01` INV-16 一致）**：
  - 所有绘制类片元着色器都输出**非预乘**颜色（如 `FRAGMENT` `:82`、`INSET_FRAGMENT` `:163`、`TEXTURE_FRAGMENT` `:233` 都是 `vec4(rgb, a*…)`；`GROUP_FRAGMENT` `:540` 是从预乘组纹理读出的合成输出 `vec4(src.rgb*u_opacity, src.a*u_opacity)`，配 `ONE, ONE_MINUS_SRC_ALPHA` 使用）。
  - `applyBlend()`（`:2300-2307`）：仅当 `layerMode === true`（`beginLayer` `:4195`、`beginRunLayer` `:4263` 置真、`endLayer` `:4271` 置假、effect 路径 `:4980` 置真）**或** `directPresent && 未禁用` 时用 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`（RGB 乘 `srcA` 预乘、alpha 累加真实覆盖率）。否则（`layerMode===false` 且非 `directPresent` 分支）退回 `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`——该 `blendFunc` 对 RGB 与 alpha 通道**同用 `SRC_ALPHA` 因子**。
  - `pushLevel` 与 `ownGroups` 建组时**既不设 `layerMode=true` 也不调 `applyBlend()`**（`:3763-3782`、`:4931-4956`）；正常非直绘模式下当前 blend 就是 `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`。写入清空为 `(0,0,0,0)` 的组 FBO 后：**RGB 通道 = `src.rgb·srcA + dst.rgb·(1−srcA)`（单次预乘，正确）；alpha 通道 = `srcA·srcA + dstA·(1−srcA)`（按 `srcA²` 累积）**。
  - 组末 `compositeGroup`/`compositeMask` 按预乘假设用 `(ONE, ONE_MINUS_SRC_ALPHA)` 合成：RGB 贡献被乘 `u_opacity` 一次仍正确，但读到的 `src.a` 偏低（如单层 `srcA=0.72` 时存成 `0.5184`），父目标按 `1−srcA²` 保留底下像素 → **症状 = 组 alpha 偏低、背景/底层透出过多**（基线注释 `:2293-2301` 亦记载「alpha 偏低、场景透出过多」）；**不是 RGB 重复乘方或颜色变深**。该偏差只在「`pushLevel`/`ownGroups` 打开在 `layerMode===false` 且非 `directPresent`」时出现；若当时 `layerMode` 已被外层图层/effect 置真或处于 `directPresent` 直绘分支，则 `blendFuncSeparate` 生效、组结果正确——这解释了为何同页不同路径下同一组件有时对有时错。

### 6.2 岛 ① 设计规范【规范定义】

1. **统一目标混合模式（根修）**：混合状态从全局 `layerMode` 变量改为**逐目标属性** `target.blendMode`：离屏组/岛 FBO 一律 `premultAccumulate = blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`（与基线 `layerMode` 正确路径同式，**不改任何片元输出**），合成端一律 `(ONE, ONE_MINUS_SRC_ALPHA)`；主目标/直绘目标按 §0.2 既有语义与 `directPresent` 分支保持。建组、切目标、切 blend 都经状态缓存（`batchKey.blendState`）统一设置。
2. **按视觉包围盒池化 FBO**：岛开启时不立刻分配全屏目标；由顺序 IB 先统计组内原语的目标空间 AABB（按实例最终盒/矩阵算，外扩量**来自解析字段**：外阴影 `|offset| + spread + reach(blur/2)`、字形出挑、描边/边框、`covPow` 边沿，不再用基线 `ownGroups` 的固定 48px 经验值也不必用 §1.4 的字符串正则 margin），按 32 物理像素桶向上取整（`beginRunLayer` 的 `32px` 桶思想，`renderer.js:4212-4265`），用 `_layerShift` 负偏移 viewport 让着色器继续用页面坐标（同 `beginRunLayer` 的 `_layerVx/_layerVy` 机制），FBO 池按 `(slot, bucketW, bucketH)` LRU 复用；**所有离屏目标必须带 `DEPTH24_STENCIL8`（GL2 MSAA）或 `DEPTH_STENCIL`（单采样/GL1）**。
3. **组内闭合才合成**：组岛用「延迟物化」——压栈时只登记 `groupIsland{id, targetId(bucket), clipSetId, alphaRatio, kind}`，分配 FBO 与清屏推迟到组内首个原语提交前；组内所有原语按 `order` 顺序画完，**exiting 组时才 `resolve → composite`** 回父目标（LIFO 嵌套组先内后外）；空组不分配 FBO、0 draw。任何硬屏障（切层、backdrop、canvas、L3 片段）前必须闭合当前组（对应 `flushGroups` 语义，防「组内残留被带进别的目标」，基线 `:3855-3858` 注释）。
4. **嵌套与 `ownGroups`**：元素自身 `opacity<1` 合并进同一组岛机制（作为仅包该元素原语的短岛，不单独保留基线 `ownKey` 字符串 Map；opacity 相对比值仍按 `level.alpha = value / parentAbs` 计算，`batchKey.blendState=1`）；**组岛边界进段表为屏障**，岛内原语可跨 item 合批（同 key 相邻），但不得与岛外原语合并。
5. **`mask` 组**：沿用同岛机制；mask 描述（`maskLayersOf`/`maskCompositeOf`/`maskModeOf`，`scene.js:327-347`）离线/GEOM 阶段解析出数值参数（layer 纹理句柄、tile 变换、`luminance`、`repeat`）；合成片元为 `group.rgba × mask.a`（或 luminance），输出预乘并走 `(ONE, ONE_MINUS_SRC_ALPHA)`；mask 纹理走批 B/参数纹理统一资源池。
6. **多子树 `filter`**：容器元素自身带 `filter` 且子树非空时，岛 ① 捕获**整棵子树**到池化 FBO，闭合后用 `EFFECT_FRAGMENT`（≤`FILTER_MAX_OPS=8` 步、`u_filterAlpha`、自身 `clip-path` 覆盖率，`renderer.js:577-655`）合成回父目标。**基线差异必须如实记录**：基线 `draw()` 只把元素**自身盒与文字**画进 `effectTarget`（`:4970-4980`），子元素在 effect 目标之外各自绘制、**不受容器 filter 影响**；IR 对 Chrome 原版等价需要子树级 filter，这会与旧管线在 E2 类用例上产生预期差，列入 [08-BASELINE-DIVERGENCES](08-BASELINE-DIVERGENCES.md) 并在 §12 待实证清单标注。
7. **预算**：每个关闭的组岛贡献 1 次合成 draw（外加 `resolve`/msaa 由附件属性决定），全部计入 §0.3 的 `'audit-ui'` GL 计数，禁止把岛内 draw 移出计数区间。

### 6.3 岛 ① 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 半透明嵌套组（单层 `0.72`、双层、含重叠子图元）在 `DPR=1/2` 下组 FBO 的 alpha 通道等于真实覆盖率（不是 `srcA²`），E2 用例对 Chrome golden 通过 `paint`/`inkMass`/`blob` 与盒 ≤0.5px；E1 保持集对旧管线停稳 `delta>4=0`/`maxDelta<=2`；② 组岛 FBO 分配尺寸 = 包围盒桶（非全屏），空组 0 分配 0 draw；③ 组内首原语前无错位清屏、屏障前组必闭合（单测断言 open islands 在屏障时为空）；④ mask alpha/luminance 两模式与基线 mask 门一致；⑤ 多子树 filter 与 Chrome golden 对拍并独立列出与旧管线预期差；⑥ 所有岛 FBO `checkFramebufferStatus` 完整、带 stencil。
- **像素等价风险点**：① 包围盒外扩不足裁掉外阴影/模糊/字形出挑/斜变换角（桶必须按最终矩阵后的 AABB 算再取整）；② 嵌套组 alpha 比值算错（相对父绝对值 vs 绝对，双层 opacity 相乘）；③ 合成端仍用 `SRC_ALPHA` 而非 `ONE, ONE_MINUS_SRC_ALPHA`（预乘纹理被再乘一次 alpha）；④ 组内 `clip-path`/clipSet 与组 FBO 坐标系（`_layerShift` 负 viewport 的 Y 翻转）映射错；⑤ `resolve` 前就采样组纹理（MSAA 未 resolve 采样得到空/旧内容，基线 `resolveGroupTarget` 语义 `:3578-3586`）；⑥ 组岛跨 `backdrop`/canvas/屏障未闭合造成内容串层；⑦ 多子树 filter 与基线「只滤自身」差异被误当成回归或反之被洗成通过。
- **M1 最小验证实验**：夹具 = 嵌套 opacity 组（`0.72` × `0.5`）+ 组内重叠半透明矩形 + 圆角 + 外阴影 + 子组含 `clip-path` + mask 组 + 容器 `filter: brightness(.8) contrast(1.1)` 多子树例；在 `DPR=1/2` 与两视口：a) 包装读取组 FBO 某像素（测试探针 `readPixels`，仅测试模式）验证 alpha 为真实覆盖率；b) 对 Chrome golden 与旧管线双靶按 §0.2 双集分离验收；c) 断言组 FBO 分配尺寸 = 桶尺寸（非全屏）与关闭即合成；d) 半透明层级用 E1 保持集，对比故意关掉修复（模拟旧 `srcA²`）必须被 E2 门判为差异，证明门有分辨力。

## 7. 离屏 pass 岛 ②：`backdrop-filter`（按 `bgEpoch` 共享快照 + 局部 UV 窗口模糊 + 边框盒 kClamp）

### 7.1 基线 backdrop 成本与缺陷【代码实证】（数字见 §1.3）

- **每帧快照失效链**：`backdropBlur`（`renderer.js:2525-2649`）用 `backdropSnapGen !== backdropGen` 判快照（`:2546`）：`resolveScene()`+整屏 `copyTexSubImage2D(0,0,PW,PH)`（`:2550-2561`）。但 `backdropGen` 有两处自增：`present()` 每帧（`:4815`）与 **`draw()` 每次元素入口**（`:4901-4903`）。backdrop 自身也是 `draw()` 元素，进入自己时刚自增 → 每个 backdrop 各做一次整屏 resolve + 整屏拷贝（暖对战实测 `copyTexSubImage2D` **2.042 次/帧**，`framebufferTexture2D` **14.292 次/帧** = 2.041667×7，精确吻合 7 趟 `boxPass` 每趟一次绑定，见 §1.3）。
- **模糊链与分辨率**：默认 `edgeClampOn` 路径（`:2538-2540`）：先 `boxPass` 预趟（`stepX=0,stepY=0`）再对 `boxRadiiFor(sigma/2)` 每半径做水平+垂直两趟（`:2574-2585`），全部以半分辨率全窗口 `blurW×blurH = ceil(width/2)×ceil(height/2)`（`:2455-2458`）为 viewport；每趟 `boxPass`（`:2495-2516`）做 `bindFramebuffer(backdropFbo)`、`framebufferTexture2D`、`uniform2f(boxStepLoc)`、`drawArrays`，再 `bindDrawTarget()` 切回（`:2497-2514`）。
- **kClamp 边界语义（`#254`）**：`computeBackdropCropSample(rect, activeTransform, width, height, PS)`（`:1388` 起、`:2571` 调用）把元素边框盒映射到快照 texel 中心区间作为 `u_uvClamp`（shader `:256,264`；GL1 版 `:278,286`），模糊核采样被夹在元素边框盒内（Chrome/Skia `kClamp`）。**但**该路径与旧的同半径共享缓存 `backdropCache` 互斥（`:2587-2606` 仅在 `else` 回退分支读写），且模糊光栅窗口仍是半屏全幅——只夹采样 UV，没有把模糊范围缩到元素局部。
- **每次贴回新增两轮模板切换**：`setClip(savedClips ? savedClips.concat([ownClip]) : [ownClip])`（`:2634`）→ `blitShadow`（`:2643`）→ `setClip(savedClips)`/`setClip(null)`（`:2640-2641`）；新数组打穿 B5c 快路径并重画模板（§5.1）。
- **贴回数学**：`blitShadow(rect, source, 1, { uvRect:[0,1,1,0], screenUv:true, transform: activeTransform })`（`:2643-2647`）；`SHADOW_BLIT_FRAGMENT` 在 `u_screenUv=1` 时用 `gl_FragCoord/u_canvas` 采快照（`:462-474`），使带变换元素也能采到屏幕背后的像素。

### 7.2 岛 ② 设计规范【规范定义 + 估算/推断标记】

1. **`bgEpoch`：按「目标写操作」递增的粗粒度背景代次**。`bgEpoch` 只在真实写入某个可作为 backdrop 源的目标时递增：主目标上的任意原语 draw/clear/岛合成、外层组 FBO 上的写入；**不在「进入 item」时盲增**。快照按 `(sourceTargetId, bgEpoch)` 缓存：`resolveScene`/`resolveGroupTarget` 只在代次变化时做一次，然后 `copyTexSubImage2D` 只拷贝自上次快照后**被写脏的矩形**（维护主目标/组目标的脏矩形并集，按 64px tile 粒度，`gl.scissor` + 区域拷贝），不再每 backdrop 全屏拷贝。
2. **tile 级失效 + 向后兼容的严格语义**：维护背景 tile 的本地代次表（64px tile，`Uint32Array`）；任何写入把覆盖 tile 代次设为当前 `bgEpoch`。backdrop 的采样窗口 = 元素变换后边框盒 AABB 外扩 `reach(sigma)` 取整后的 tile 集；快照若覆盖该 tile 集的最新代次则复用，否则只重拷 miss tile。**语义不变量**：若 backdrop A 的合成结果与 backdrop B 的采样窗口 tiles 相交，则 A 的合成写入递增这些 tiles 的代次 → B 必重拷（对齐「后面的 backdrop 采到前面的结果」）；若不相交（两个并排玻璃面板），B 窗口 tiles 未被写脏 → 直接复用同一快照，不重复 `resolve/copy`。
3. **局部 UV 窗口模糊**：只对元素边框盒 AABB 外扩 `reach = Σ boxRadiiFor(sigma/2)` 的屏幕矩形（裁到视口，按 8/16 px 桶对齐）建窗口乒乓目标（半分辨率，池化复用），`boxPass` 的 viewport 限制到窗口尺寸，采样仍走全屏 `snapTexture` 的屏幕 UV + `u_uvClamp`（kClamp 边界盒语义原样保留，shader 的 box 核、`boxRadiiFor(sigma/2)` 半径序列、`u_uvClamp` 计算全部逐字复用）。窗口外不写像素，GPU 填充率与半屏比按窗口面积比例下降。
4. **模糊结果缓存**：缓存键 = `(snapEpochOfWindowTiles 向量哈希, sigma 量化值 Math.round(sigma*2)/2（沿用基线 :2537）, clampBox 量化, windowBucket, PS)`；同键且 tile 代次未变复用结果纹理（池化纹理 + `reuse`）；变换元素（旋转/缩放）窗口按屏幕 AABB 算、贴回仍经 `blitShadow` 的 `u_matrix/u_origin` 与 `u_screenUv`，不因窗口局部化而改变 UV 数学。
5. **绝不跨 backdrop 前后合批**：每个 backdrop 原语在段表里是**独立屏障段**（§2.3 屏障 2）；前序原语写入 background 必须在 backdrop 快照前完成（顺序 IB 已保证），backdrop 自身与后续原语不得并入同一 run；两个 backdrop 之间即使 `batchKey` 相同也必须各自成段。
6. **backdrop 圆角裁剪**：用 §5.2 的 `internClip(parentClipSetId ⊕ ownBorderRect)` 数值 ID，不走 `savedClips.concat` 新数组；模板在岛 FBO 上应用并在离开时随目标状态失效。
7. **预烘/静态 backdrop 模式（M1 门 ≤45 draw）**：当离线/编译期证明某 backdrop 的源在目标生命周期内不变（例如纯静态渐变/图片背景、非 Three 画布背景）时，`bgEpoch` 只递增一次，模糊结果与快照常驻缓存，后续帧只做 1 次 `blitShadow` 贴回（可进批 B `texMode=5`）；实时 backdrop（源含 Three canvas/动画内容）则每帧最多按上述窗口局部重算。**M1 报告的「预烘 backdrop ≤45」与「实时 backdrop ≤100」必须分清场景模式，不得把实时 backdrop 关掉凑预烘门。**

### 7.3 岛 ② 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 对战保留 2 个实时 backdrop：GL draw ≤ **120**/帧（含 2 个 backdrop 的模糊趟与合成、UI 全部 run 与模板 draw），同报 `gpuMs` 与帧间隔 p95；卡组滚动预烘 ≤ **45** / 实时 ≤ **100**；CPU `drawMs` 均值实时 ≤ **2.2ms** / 预烘 ≤ **1.0ms**（§0.3 表）；② 并排不相交两 backdrop：第二块快照 `copyTexSubImage2D` 像素面积 = 0（tile 全命中），且 `resolve` 次数 = 1；③ 重叠/串行两 backdrop：后一块采样到前一块合成结果（语义不变量）；④ 边框盒 kClamp 边缘与 Chrome golden 一致（含圆角、旋转、缩放、祖先裁剪）；⑤ 实时 backdrop 源为 Three 画布时每帧 `bgEpoch` 递增、不误复用旧帧。
- **像素等价风险点**：① tile 漏失效导致 backdrop 采到旧背景（画面前后串层）——必须用「移动背景 + 固定玻璃」压力例逐帧对拍；② 局部窗口外扩 `reach` 少算（`boxRadiiFor(sigma/2)` 之和，`shadowReach` 同名逻辑 `renderer.js:3939-3942`）导致边缘像素漏模糊；③ 半分辨率窗口取整偏移改变像素对齐（桶与 texel 中心必须按基线 `blurW = ceil(width/2)` 的同一半分辨率映射算）；④ kClamp 边界 clamp 区间随窗口偏移算错；⑤ 旋转/缩放元素的窗口 AABB 与 `u_screenUv` 屏幕坐标不一致；⑥ 把 backdrop 前后图元合批造成采样在写入前/后错序；⑦ 预烘模式误用于源会变的场景（Three 画布每帧变），造成「不模糊刷新」结构性差。
- **M1 最小验证实验**：夹具 = 2 个实时 backdrop（一个圆角、一个带 `transform: rotate/scale`）+ 1 个静态预烘 backdrop + 一个每帧变色的背景层 + Three 空画布占位；在 `DPR=1/2`：a) 包装 GL 计数断言实时 ≤120 / 预烘轨迹 ≤45 / 实时轨迹 ≤100，同报 `gpuMs` 与帧间隔 p95、`drawMs` 均值；b) tile 失效语义：两 backdrop 不相交时第二块 0 重拷；换成相交/移动背景时每帧重算且逐帧对拍不漏帧；c) 与 Chrome golden 对 `paint/inkMass/blob`（边缘带 kClamp 重点），与旧管线停稳 `delta>4=0`/`maxDelta<=2`；d) 人为跳过某个 tile 失效的负例必须被逐帧门抓出。

## 8. 离屏 pass 岛 ③：`background-clip:text` 与高 blur `boxShadow` 参数 key 缓存

### 8.1 `background-clip:text`【代码实证 + 设计】

- **基线做法**（`renderer.js:4995-4999, 5096-5121`）：`clipText = glyphs.quads.length>0 && backgroundClip.includes("text")`；`draw()` 检测到后先把背景（色 + `drawBackgrounds(paintRect, …, true)`）画进**全屏** `textTarget` FBO（清屏 `PW×PH`，`:5098-5108`），再对**每个字形 quad** 调 `fillTextureClipped(quad.rect, glyphs.texture, quad.uv, paintTexture)`（`:5115-5116`），即每字形一次双纹理 `drawArrays`（`TEXTCLIP_FRAGMENT` 用 `TEX_BASE` 字形 alpha 遮罩 + `TEX_BASE+1` 背景纹理合成，`:3099-3125`）。一段 8 字标题 = 8+ 次 draw + 1 次离屏清屏/重烘。
- **IR 设计（两级）**：
  1. **默认路径：批 B `texMode=4` 双纹理实例**。字形 quad 仍来自公共图集；背景不另开 FBO 时，若背景是**纯色/单层或受限多层解析渐变**，在批 B 片元用 `a_aux_uv` 映射到元素局部盒后用参数行（§3.4 `rowKind 0x01/0x02`）直接算出背景色，再乘字形采样 alpha——同一 run 内所有字形实例一次 `drawArraysInstanced`，无离屏 FBO、无 per-glyph draw。多层/url 背景走下一级。
  2. **缓存路径：背景纹理参数 key + 复用**。背景本身（`paintRect` 内、`paintRadii`、层表、变换与 `PS`）与文字无关、只依赖背景规格：以 `(bgSpecRow, paintRect 量化桶, radii 量化值, transform 量化, PS)` 为 key 渲染一次「clip:text 专用背景纹理」（池化小纹理，尺寸 = `paintRect` 桶），此后批 B `texMode=4` 用 `TEX_BASE+1` 绑定该缓存纹理采样；同 key 的文本/颜色/字号变化全部复用，仅 `GEOM|F` 改 `a_uv_rect`/`a_aux_uv`。key 变化才重烘（清屏+画背景层，限制在 `paintRect` 桶内，非全屏 `textTarget`）。
- 与基线 `fillTextureClipped` 的等价要求：`TEXTCLIP_FRAGMENT`（`:316-338`）的采样坐标/遮罩算法（背景按屏幕空间采样取色）与双纹理单元偏移（`TEX_BASE/TEX_BASE+1`，`:3118-3123`）逐字沿用；背景纹理按屏幕空间相对 `paintRect` 映射时须与基线 UV 等价。

### 8.2 高 blur `boxShadow` 缓存：结构化参数 key + `reuse` + 池化/图集化【代码实证 + 设计】

- **基线现状**（`renderer.js:3959-3970, 4014-4135, 3488-3515`）：`shadowCache` 以长字符串键缓存：`localKey = rect.join(",") + "|" + radii.join(";") + "|" + shadow.color + "|" + shadow.blur + "|" + spread + "|" + shadow.ox + "|" + shadow.oy`（`:4028-4029`），`fullKey = "F|" + localKey + "|" + matrix + "|" + origin`、`translateKey = "T|" + localKey`（`:4030-4031`）；纯平移命中 `translateKey` 只做 GPU 纹理平移贴回（`:4036-4046`）；未命中时在**共享全屏 `targetA`** 上按支撑集 scissor 清、`fill(srect)`、`blurShadow(srect, blur/2)`（`boxRadiiFor(sigma)` 每半径两趟，`:3494`），再 `capture` 拷成独立纹理（`createTexture` + `copyTexSubImage2D`），`SHADOW_CACHE_MAX = 512` 超限删除最旧（`:3960,3969`）。支撑集包围盒在被视口裁掉时走 `shadowShift` 平移坐标系局部捕获（`:4054-4075`）。
- **IR 设计**：
  1. **结构化 key**：离线把 `box-shadow` 解析成数值字段 `{ox, oy, blur, spread, color RGBA4, radii[8], boxW, boxH, inset, PS 量化}`；以规范 f32 位模式（-0 归 +0）拼定长字节做 intern 得 `shadowSpecId`（u32），运行时缓存表以整数 ID + 平移向量查表，**不再每帧拼字符串**；`Inset` 阴影不进此缓存（走 `primMode=1/3` 环/擦除路径）。
  2. **按支撑集池化，而非全屏 `targetA`**：模糊支撑 bbox = 变换后 `srect` 外扩 `reach(blur/2)`（`shadowReach` 同源），按 32px 桶从池分配 ping-pong 目标，只在该窗口跑 `boxRadiiFor` 盒模糊趟；结果纹理从纹理池 `reuse` 复用（同 key 重烘不新建纹理）；`PS` 进 key（物理像素尺度改变必须重烘）。
  3. **外扩 margin 只用解析字段**：任何包围盒/段 region 的外扩 `margin = spread + max(|ox|,|oy|) + reach(blur/2) + 2` 一律由解析数值字段计算，**严禁对 `style.boxShadow` 字符串跑 `/-?\d+(?:\.\d+)?/g`**（基线 `scene.js:4134-4136` 把 `rgba(255,255,255,.08)` 的 `255` 当偏移、`margin=263` 把小段撑成全屏 390×844 的 bug，见 §1.4）。
  4. **贴回路径**：结果纹理作为批 B `texMode=5` 实例进顺序 IB（排在元素背景之前、倒序阴影列表顺序与基线 `:4990-4993` 一致）；同 run 阴影实例可与其它同 key 图元合批；`translateKey` 命中时只改实例平移字段（`FIELD`），不重烘。
  5. **图集化（后期）**：把多个小阴影缓存纹理打包进公共图集页，页内偏移进 `a_uv_rect`，减少 `texBinding` 切页；须先过 LRU 淘汰/页重排的重烘正确性门，**不列入 M1 硬门**。

### 8.3 岛 ③ 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① `clip:text` 8 字标题从基线「8+ 次 per-glyph draw + 全屏清屏」降为 **≤ 1 个批 B run（1 次 draw）**，背景纹理 key 不变时 0 次重烘；② 高 blur 阴影：同 key 第二帧 0 次 `blurShadow` 趟与 0 次 `createTexture`（`reuse` 命中），平移动画只改实例字段；③ bbox/region 外扩由解析字段计算，含 `rgba(255,255,255,.08)` 阴影的 151 项 `deck-head` 类段包围盒不再膨胀为全屏（单测断言）；④ 停稳双靶像素门通过（`clip:text` 与阴影边缘是 AA 敏感区，须 `DPR=1/2`）。
- **像素等价风险点**：① `clip:text` 背景纹理 UV 映射与基线屏幕空间采样差半像素；② 背景 key 漏掉 `radii`/`paintRect`/变换导致圆角或尺寸变化后复用旧纹理；③ 片元内解析渐变背景与基线 `GRADIENT_FRAGMENT` 的 `mixPremul`/repeat 规则不一致；④ 阴影模糊半径 `blur/2` 与 `boxRadiiFor(sigma)` 半径序列改错导致模糊强度差（对照基线 `:3494`）；⑤ `shadowShift` 视口裁切路径丢失后边缘阴影截断；⑥ 阴影池窗口尺寸少于支撑集被裁边；⑦ 图集页淘汰后旧 `a_uv_rect` 未更新出鬼影。
- **M1 最小验证实验**：夹具 = 渐变标题 `-webkit-background-clip:text`（8 字）+ 圆角卡多阴影（含 `rgba(255,255,255,.08)` inset 高光与 `0 12px 26px rgba(0,0,0,.5)` 外阴影）+ 带 `translate` 动画的阴影元素：a) 计数断言 `clip:text` 1 run、阴影同 key 第二帧 0 重烘 0 新建纹理；b) 对 Chrome golden 与旧管线双靶；c) 动画中点采样与停稳采样分报；d) 故意把 margin 换回字符串正则的负例断言 region 膨胀被单测抓住（防回潮）。

## 9. 单叶节点颜色矩阵 `filter`：片元内直算，不开 FBO【代码实证 + 规范】

### 9.1 基线 `filter` 支持面与开销【代码实证】

- **支持函数**：`parseCssFilterChain`（`renderer.js:1630-1671`）解析 `filter` 链：`brightness`、`contrast`、`grayscale`、`sepia`、`saturate`、`hue-rotate`、`invert`（`filterMatrixFor` `:1540,1565-1629` 给出每个函数的 3×3 矩阵 + 偏移），外加 `opacity()` 折叠为 `alpha` 乘子；`FILTER_MAX_OPS = 8`（`:1540`），超 8 步记 `unsupported: "chain>8"`。**`blur()` / `drop-shadow()` / `url()` / `backdrop-filter` 明确记入 `unsupported` 不绘制**（`:1629` 注释与 `:1661-1663` 分支）。
- **基线执行方式**：`effectForStyle`（`:2042` 起）把 filter 与自身 `clip-path` 合成 `effect`；`draw()` 检测到 `effect` 时**为该元素单独开全屏 `effectTarget` FBO**（`ensureEffectTarget()`=全屏 `makeGroupTarget()`；清全屏 `COLOR|STENCIL`、置 `layerMode=true`、`applyBlend`，`:4970-4980`），把该元素自身盒/背景/边框/文字全画进去，最后 `compositeEffect(effect, rect, effectFramebuffer, effectDest)`（`:3710-3765`，1 次 draw）贴回，恢复 `layerMode`（`:5126-5131`）。**子元素不在 `effectTarget` 内**（`renderer.js.draw` 只画本元素自身）——即基线 `filter` 是「元素自身级」而非 Chrome 的「子树级」。
- **`EFFECT_FRAGMENT` 数学**（`:577-655`）：`color = src.rgb / src.a`（`a>0.0001`，反预乘，`:607-608`）→ 逐步 `next = M_i·color + o_i`，**每步后 `clamp(0..1)`**（`:609-617`）→ `finalAlpha = alpha * u_filterAlpha * cover`（自身 `clip-path` 覆盖率 `cover`：`1` circle、`2` inset+圆角 `roundedCoverage`、`3` ellipse、`4` polygon≤16 边 SDF，`:619-653`）→ **输出预乘** `vec4(color * finalAlpha, finalAlpha)`（`:654-655`），混合 `(ONE, ONE_MINUS_SRC_ALPHA)`（`:3732`）。因内部 FBO 在 `layerMode=true` 下写入（RGB 单次预乘、alpha 真实），该路径本身**没有 `srcA²` 偏差**。

### 9.2 IR 规范：单叶节点颜色矩阵 `filter` 进批 A/B 片元直算

- **准入**：单个叶子节点（无子元素或子树不产生绘制）且 `filter` 仅含颜色矩阵函数 + `opacity()`（与基线同集合、≤8 步）。`filter` 链离线展开为 `rowKind 0x07` 参数行（§3.4：每步 12 槽 `[3×3, offset×3]` + 头部 `stepCount/filterAlpha/clampEachStep`），实例只写 `filterParamRow`（`TexInstance @100`、批 A 可复用 `V_AUX1` 约定槽），**不开 FBO、不增加 draw**。
- **片元数学（逐字等价基线）**：批 A/B 片元拿到的颜色本身就是**直通（非预乘）**——与基线 `src.rgb / src.a` 反预乘后的 `color` 同义（alpha≈0 像素输出 alpha 0，颜色值不影响像素）；用同一循环 `for i<stepCount: c = clamp(M_i·c + o_i, 0, 1)`，然后 `a' = a * filterAlpha`，按批常规直通输出 `vec4(c, a')` 与 `(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)` 混合——与基线「预乘输出 `vec4(c*a', a')` + `(ONE, ONE_MINUS_SRC_ALPHA)`」代数等价。**必须保留逐步 clamp**（不得离线合成单矩阵，除非编译期能证明中间值全程在 `[0,1]` 内、否则 `brightness(1.5) → contrast` 等链与 Chrome/基线不一致）。
- **与 `clip-path` 的组合**：叶子带自身 `clip-path` 时，v1 默认仍走岛 ① 的 effect FBO 路径（沿用基线 `EFFECT_FRAGMENT` 覆盖率数学，含 polygon 16 边）；「filter + clip-path 覆盖率也在片元内直算」列为 M1 之后的优化项，须过 Chrome 像素门后再启用（避免同时引入两套新覆盖率实现）。
- **多子树 `filter`（容器）**：走岛 ① 整子树捕获 + `EFFECT_FRAGMENT` 等价合成（§6.2 第 6 条），并列入 [08-BASELINE-DIVERGENCES](08-BASELINE-DIVERGENCES.md)（基线只滤自身）。
- **`drop-shadow()` / `blur()` 缺口**：基线静默不画（`renderer.js:1629,1661-1663`），而皇战卡图真实使用 `filter: drop-shadow(0 5px 6px rgba(0,0,0,.35))`（`games/clash-royale/ui/game.css:477` 等 9 处）。IR 规范：① `drop-shadow` 按「元素/子树 alpha 轮廓阴影」实现——图像/文字 alpha 光栅进池化纹理后按 §8.2 的阴影参数 key 缓存（偏移/sigma/颜色）并复用（岛 ③ 参数 key 机制）；② `blur()` 用盒式/高斯分离趟（复用 `boxRadiiFor` 同一模糊核）；③ 在实现落地并过 Chrome golden 前，含这些函数且其对像素可见的组件**如实标 L3 回退并报告占比**，绝不静默丢弃；与 Chrome 对拍出现无投影差异时判 FAIL 而非「与旧管线一致」。

### 9.3 单叶 filter 的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 单叶 `grayscale/brightness/contrast/sepia/saturate/hue-rotate/invert` 组合（≤8 步）**0 额外 FBO、0 额外 draw**（相对无 filter 同节点 draw 数不变），`filterParamRow` 改值只写 1 个字段（`FIELD`）；② 与基线 `EFFECT_FRAGMENT` 数学逐像素停稳 `delta>4=0`/`maxDelta<=2`，与 Chrome golden `inkMass<=0.15`、盒 ≤0.5px；③ 逐步 clamp 语义正例（含中间值越界的链）与离线合成单矩阵的负例被像素门抓出；④ `drop-shadow`/`blur` 按实现路径或 L3 占比如实报告，`pageerror=0`。
- **像素等价风险点**：① 预乘/反预乘口径弄反（直通输入误除 alpha 或原预乘误加一次）；② 漏逐步 clamp 或 clamp 时机错（只 clamp 最终结果）；③ `filterAlpha` 与元素 `opacity` 两次相乘重复/漏乘；④ `opacity()` 在链中位置被当矩阵步；⑤ `hue-rotate` 角度单位/弧度和 `CSS_LUMA` 系数与基线不同；⑥ 带 `clip-path` 时直接路径覆盖率与 `EFFECT_FRAGMENT` 的 `roundedCoverage/clipType` 差；⑦ 多子树 filter 被误套「逐子元素各自 filter」。
- **M1 最小验证实验**：夹具 = 单叶图片 `filter: grayscale(1) brightness(1.3) contrast(1.1)`、单叶盒 `hue-rotate(90deg) saturate(2)`、含中间值越界链 `brightness(1.8) grayscale(1)`、带 `clip-path:inset(...)` 的叶子（应走岛 ① FBO 路径）、一个容器 `filter` 多子树例（记录基线差异）；`DPR=1/2`：a) draw/FBO 计数断言；b) 与旧管线停稳对拍与 Chrome golden 双靶；c) `drop-shadow` 用例分别记录「未实现→L3」「实现→Chrome 对拍」两臂。

## 10. 3D `<canvas>` 叠放契约与 `directShared` 编译期证明【代码实证 + 规范】

### 10.1 基线直绘认领与呈现【代码实证】

- **认领条件**（`compat/src/dom/canvas.js:454-476`）：`getContext('webgl*')` 时若 `platform.directScreenCanvas === true && !platform.__directClaimed && platform.getScreenCanvas` 存在，且该 canvas 节点 `getBoundingClientRect()` 覆盖整个窗口（`x<=1 && y<=1 && width>=windowWidth-1 && height>=windowHeight-1`），则复用上屏画布：`__directClaimed=true`、`canvasRef = shared`、`node.attrs.directShared = true`，并跳过该上下文的 GL 记账补丁（`:494` `patchGlContext(gl, !directShared)`）。
- **绘制侧**：`bitmapForCanvas` 对 `directShared` 直接返回 `null`（`scene.js:282-283`），即 UI 层不再叠画 3D 画布纹理；普通模式按 `canvas.__drawVersion()` 是否变化决定 `renderer.updateTexture` 重传（`scene.js:288-298`，`__drawVersion` 由 `compat/src/dom/canvas.js` 对 draw 方法插桩计数）。
- **呈现侧**：`boot.js` 以 `platform.__directClaimed` 驱动 `directActive`（`:1941-1950, 2752`），`paint` 传 `transparentClear: directActive`（`:2018`），根背景盒被跳过（`scene.js:4091-4094`）；`renderer.directPresent` 下 `present()` 用 `(ONE, ONE_MINUS_SRC_ALPHA)` 把 UI 全屏四边形叠到默认帧缓冲（`renderer.js:4833-4855`），视口取 `drawingBufferWidth/Height`；清屏色 alpha 依 `directPresent`（`:4801`）。`applyBlend` 在 `directPresent` 时也让图元走 `blendFuncSeparate` 预乘累积（`:2303-2304`）。wx 直绘还包装 `requestAnimationFrame`：游戏回调（Three 渲染）先跑，随后保存状态并 `paintFrame(ts)` 画 UI（`boot.js:2690-2725`）。

### 10.2 IR 契约：两种互斥模式 + 编译期证明 + 运行时确定性降级

| 模式 | 允许条件（编译期证明） | 绘制与呈现 | 限制与回退 |
|---|---|---|---|
| **`directShared` 直绘共用上屏画布** | 离线/链接期以 `order` 语义**证明所有可见 UI 绘制项都排在 3D canvas 项之后（在其上）**：canvas 项是「最底」的绘制项（仅允许被显式 `background` 的根容器盒位于其下且该根背景在直绘模式可安全跳过），没有任何 `positioned`/`zIndex`/负 z/伪槽项落在 canvas 之前；**无任何 `backdrop-filter` 项（其在直绘下无法采到 3D 内容，见下）**；无「canvas 之上还压在其他 DOM 之下」的夹层 | 同帧顺序：游戏 Three 画到共享画布 → IR UI 以透明清屏 + 实例批直接画到默认帧缓冲（UI 像素与 Three 像素同缓冲混合）；保留实例批每帧只重提顺序 IB，不 `collect`、不布局 | 仅当静态证明成立才选此模式；**任一模板状态可能把某个 UI 项排到 canvas 之下**（含条件 `display`/`z-index` 状态）→ 不得选直绘，必须走纹理合成 |
| **纹理合成模式（默认安全模式）** | 其余所有情况（Web 版 `<canvas>` 在 DOM 中、存在夹层、含 backdrop 叠在 3D 上、无法穷尽状态证明） | 3D canvas 作为顺序 IB 中的一个「画布纹理项」：按 `canvas.__drawVersion()` 变化上传纹理（`FIELD` 级），进批 B `texMode=0/5` 参与合批；canvas 项在段表中是屏障位（§2.3） | 每帧上传整张画布纹理的开销保留（基线同路径 `scene.js:288-298`）；可按 `__drawVersion` 门控并在完全被不透明面板遮挡时评估节流，但**不越权暂停游戏 Three 自身 rAF**（`00` H1 边界） |

- **`directShared` + `backdrop-filter` 冲突**：直绘模式下 UI 画在离屏 FBO 再叠到已含 3D 的默认帧缓冲，快照只能采到本帧 UI FBO 而非 3D 画面；因此契约规定：**存在与 3D canvas 重叠的实时 backdrop 时禁止 `directShared`**，走纹理合成模式（backdrop 的 `bgEpoch` 随画布纹理项写入递增，可采到 3D 内容）；若 `directShared` 下检测到 backdrop，按确定性降级切到纹理合成并记录事件（不再反复抖动）。
- **编译期证明算法**：对模板图的顺序 IB 做静态分析（含全部 `statePatch`/`visibility`/`zIndex` 分支枚举）：`canvasRank` 必须小于所有非根、非透明背景项的最小 rank；任一状态组合违反即证明失败。证明通过后把 `presentMode = 1` 写进模板元数据（不复运行时判定）；证明失败 `presentMode = 0`。
- **wx 直绘与保留实例批的契合**：直绘每帧都要重画 UI（无「段纹理贴回」可缓存），IR 的顺序 IB + 实例批天然只需重提 draw call（不重 `collect`/布局/样式），正是保留态架构相对基线 `runCache` 段缓存路线的优势场景；wx 直绘的每帧 UI 提交 draw 数同样受 §0.3 GL 门约束并单列报告。

### 10.3 3D canvas 契约的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① 直绘模式：证明失败的夹具 100% 不进入直绘（强制纹理合成）；证明通过的夹具同帧「Three 帧 → UI 透明清屏直绘」顺序正确，UI 半透明像素与 3D 画面混合与 Chrome 原版（DOM 叠在 canvas 上）对拍过 `paint`/`inkMass`/`blob`；② 纹理合成模式：canvas 纹理项在段表屏障位，前后项不跨屏障合批，`updateTexture` 只在 `__drawVersion` 变化时调用；③ 直绘 + backdrop 组合 100% 触发确定性降级到纹理合成且 `pageerror=0`；④ 两种模式都不暂停游戏 rAF。
- **像素等价风险点**：① 直绘模式把应位于 canvas 之下的 UI 项画到其上（或反之）造成层序错；② 直绘下清屏未透明、或根盒背景未跳过盖住 3D（基线 `scene.js:4091-4094` 的教训）；③ 直绘下 `blendFuncSeparate` 误用/漏用导致与 `present` 预乘混合重复乘 alpha；④ 纹理合成模式 canvas 纹理与 `natural` 尺寸、DPR/`drawingBuffer` 像素比不一致导致 3D 画面缩放错；⑤ 直绘下共享上下文未还原 Three 的 GL 状态（基线 `boot.js:2694-2699` 保存/恢复与 `renderer.js:4800-4811` 重置 `colorMask/scissor/depth/cull/stencil` 的必要性）；⑥ `backdrop` 在直绘下采样到 UI FBO 空白。
- **M1 最小验证实验**：a) 证明器单测：合法全 UI 在上夹具 → `presentMode=1`；含 `z-index:-1` 覆盖 canvas 或 backdrop 叠 canvas 的夹具 → `presentMode=0`；b) 纹理合成模式：M1 夹具挂一个 `canvasRef` 假 3D 画布（测试用 2D 画布每帧改变 `__drawVersion`），验证 `updateTexture` 计数 = 版本变化次数、屏障不合并；c) mock wx 直绘：rAF 顺序 Three→UI、透明叠加停稳像素与 Chrome（DOM 叠 canvas）对拍；d) 两个模式各报 draw 数与 `gpuMs`/`drawMs`。

## 11. WebGL1 兜底：CPU 展开实例为动态 VBO `drawArrays`（不依赖 `ANGLE_instanced_arrays`）【代码实证 + 规范】

### 11.1 基线 WebGL1 能力退化实证【代码实证】

- **GL2 判定与降级**：`isGL2Context = typeof gl.blitFramebuffer === "function" && typeof gl.renderbufferStorageMultisample === "function"`（`renderer.js:711, 751` 两处；`isGL2` 同式 `:3043-3044`）；非 GL2 时 `program()` 用 `toGLSL1()` 把 GLSL ES 3.00 源降级（`in/out→attribute/varying`、`outColor→gl_FragColor`、`texture→texture2D`，`:688-707`）；`msaaSamples=1` 且 `makeMsaaTarget()` 直接返回单采样 `sceneTarget`（`:3045-3050`）；`present()` 在非 `directBlit`（GL1 无 `blitFramebuffer`）时用 `compositeProgram` 画全屏四边形（`:4828-4855`）；盒模糊 `BOX_TAP_MAX=16` 固定上界（`:273, 2508`）。
- **字形实例化在 WebGL1 直接放弃**：`ensureGlyphBatch` 要求 `vao && typeof gl.drawArraysInstanced === "function" && typeof gl.vertexAttribDivisor === "function"`（`:2788`），否则 `glyphBatchUnavailable = true` 永久走逐 quad `fillTexture`（`:2843-2852`）；**全文件无任何 `getExtension("ANGLE_instanced_arrays")` / `OES_vertex_array_object` / `OES_element_index_uint` 查询**。

### 11.2 IR 的 GL1 兜底后端（B1cpu）

- **能力探针**（初始化一次）：`webgl2 = typeof gl.blitFramebuffer === "function" && …`；`maxAttribs = gl.getParameter(gl.MAX_VERTEX_ATTRIBS)`；`instanced = typeof gl.drawArraysInstanced === "function" && typeof gl.vertexAttribDivisor === "function"`；`maxTexUnits`。三档：**B2**（WebGL2 + 实例化，M1 主路径）；**B1cpu**（无实例化：CPU 展开）；**L3**（连基本着色器/属性预算都不足时交旧管线）。报告必须写明后端档位，**不得把 B2 的计数/像素结论直接套在 B1cpu 上**。
- **CPU 展开算法**：提交循环读段表，对每个非屏障 run：按 `order` 顺序取该 run 的实例字段（`VecInstance`/`TexInstance` 的 SoA 字段），把每个实例展开为 **6 个顶点（2 个三角形 = `TRIANGLES`，顶点 `a_pos` 序列 `(0,0),(1,0),(0,1),(1,0),(1,1),(0,1)`）** 的线性交错顶点流写入预分配 `Float32Array` 暂存（每顶点携带全部实例 attribute 值 + 本地 `a_pos`），一次 `bufferSubData` + 一次 `gl.drawArrays(gl.TRIANGLES, 0, 6 * count)`。用 6 顶点 `TRIANGLES` 而非索引缓冲是为避开 `OES_element_index_uint`（16 位索引 65535 限制）与退化 `TRIANGLE_STRIP` 拼接问题；顶点数翻 1.5 倍换零扩展依赖。
- **展开成本与脏优化**【估算/推断】：批 A 每实例 14 attribute 槽（13 vec4 + a_pos）约 216 字节/顶点 × 6 = ~1.3KB/实例；300 实例 ≈ 390KB/段/帧 JS 写入 + `bufferSubData`——CPU 展开只在 B1cpu 后端执行（wx WebGL1），M1/M2 必须实测 `drawMs` 与缓冲上传字节并如实报告；优化：只重写脏段/脏区间、按 run 复用展开缓冲、热路径用扁平 `for` 循环避免对象分配。
- **属性预算硬约束**：GLES 2.0 规范最低 `MAX_VERTEX_ATTRIBS = 8`，低于批 A 的 14 与批 B 的 9【规范事实】。规范：`maxAttribs >= 14` 全量等价；`9..13` 时按 `primMode`/`texMode` 拆分精简着色器组（如纯矩形组仅 `rect/mat/color` 4 个属性、带圆角补齐 `r01/r23`；环/渐变拆到各自精简组），仍不足或 `<9` 的极低端上下文把对应实例退回基线式逐图元经典路径（或 L3）并计入回退统计——**三档都要在 M1 mock 上下文单测**（构造 `MAX_VERTEX_ATTRIBS` 为 8/12/16 的测试桩，不依赖真机）。
- **GL1 其它功能映射**：无 `TEXTURE_2D_ARRAY` → 图集页切 `texBinding`（§4.2）；无 `texelFetch`/浮点纹理 → 参数表用 RGBA8 逐字节存 f32 位模式并片元定点重建，或退化（§3.4）；无 MSAA → 单采样，`batchKey` 与像素门一致但 AA 残差不同，报告须单列后端；shader 源只维护 GLSL 3.00 一份并在编译期过 `toGLSL1` 同源转换（与基线同策略，避免两套 shader 漂移）。

### 11.3 GL1 兜底的验收、像素等价风险与 M1 最小验证实验

- **验收指标**：① B1cpu 后端：一次 run 一次 `drawArrays(TRIANGLES, 0, 6N)`，无 `drawArraysInstanced`/`ANGLE_instanced_arrays` 调用、无该扩展查询；② 与 B2 后端在同一夹具上停稳像素对比（同引擎两后端，B1cpu 无 MSAA 时允许仅 AA 级差异，须逐像素报告差值分布并另过 Chrome golden 的 `paint/inkMass/blob`）；③ `MAX_VERTEX_ATTRIBS` 三档（8/12/16）mock 上下文下属性绑定全部合法、无 GL 错误（`gl.getError()=0`）；④ 展开耗时与上传字节单列进报告；⑤ 无 MSAA 的 B1cpu 与 MSAA B2 的像素差不得混进 E1 的 `delta>4=0` 统计。
- **像素等价风险点**：① 6 顶点三角形剖分与 `TRIANGLE_STRIP` 共享对角边在 MSAA 下不同（B1cpu 无 MSAA 时差异小，但 B2 若误用 triangles 会变）；② 展开时漏拷贝 `a_pos` 或属性顺序错位；③ 属性数 <14 精简化后某参数回落到默认导致圆角/边框丢；④ RGBA8 位模式 f32 重建的符号/指数/非规格化数处理 bug；⑤ 无 `texelFetch` 时用 LINEAR 过滤采样参数纹素得到插值垃圾（必须 `NEAREST` + texel 中心）；⑥ 无 MSAA 时 `batchKey`/像素门错误假设覆盖一致；⑦ 把 `drawElements*` 统计漏掉导致计数门假绿（§0.3 已强制四项 draw 全统计）。
- **M1 最小验证实验**：用 mock `WebGLRenderingContext`（或无 `drawArraysInstanced`/无 `blitFramebuffer` 的真实 WebGL1 上下文）跑与 §3.6/§4.4 同一夹具：a) 断言走了 B1cpu（draw 为 `drawArrays(TRIANGLES)`、0 次实例化、0 次 `getExtension("ANGLE_instanced_arrays")` 依赖）；b) `MAX_VERTEX_ATTRIBS=8/12/16` 三档绑定合法；c) 与 B2 的停稳 diff 报告 + Chrome golden 判据；d) 记录 300 实例展开耗时与字节量；e) 若 wx 真机不可得，明确标【未证实待验（wx 真机）】，不拿 mock 当 wx 通过。

## 12. 全机制验收汇总、统一口径自检与待实证清单

### 12.1 逐机制验收责任表（防漏自检）

| 机制（本文章节） | 验收指标位置 | 像素等价风险点位置 | M1 最小验证实验位置 |
|---|---|---|---|
| `batchKey` 三元组、固定实例槽 + 顺序 IB、两桶/负 z `textPass`/`nativeControl` 序、不跨屏障 | §2.6 验收①–⑤ | §2.6 风险①–⑥ | §2.6 夹具 + 序重放 + 双靶对拍 |
| 矢量批 A（rect+环合一 14 attribute、`primMode 0..3`、四边异色拆子实例、参数数据纹理、round/AA 保留） | §3.6 验收①–⑤ | §3.6 风险①–⑧ | §3.6「矢量矩阵板」+ 负例 + GL1 后端 |
| 纹理/字形批 B（跨 item 攒批、实例化变换/tint/clamp、图集页/`TEXTURE_2D_ARRAY` 验证门、盲 tint 禁令） | §4.4 验收①–⑤ | §4.4 风险①–⑥ | §4.4 混排夹具 + 换色/切页 + blind-tint 负例 |
| 裁剪：硬件 MSAA stencil + 数值 `clipSetId`、消灭 url 背景新数组、SDF 多列默认 off | §5.4 验收①–⑥ | §5.4 风险①–⑦ | §5.4 嵌套圆角/变换/祖先 clip-path/url 背景夹具 |
| 岛 ①：`opacity` 组/`mask`/多子树 `filter`，修 `srcA²`、池化包围盒 FBO、组内闭合才合成 | §6.3 验收①–⑥ | §6.3 风险①–⑦ | §6.3 嵌套透明度/阴影/mask/容器 filter 夹具 |
| 岛 ②：`backdrop-filter`（tile 级 `bgEpoch` 共享快照、局部 UV 窗口模糊、边框盒 kClamp、不跨 backdrop 合批、预烘/实时分模式） | §7.3 验收①–⑤ | §7.3 风险①–⑦ | §7.3 两实时 backdrop + 预烘 + 移动背景/相交校验 |
| 岛 ③：`background-clip:text` 与高 blur `boxShadow` 参数 key 缓存 + `reuse` + 图集化候选、margin 解析字段化 | §8.3 验收①–④ | §8.3 风险①–⑦ | §8.3 渐变标题/多阴影/平移动画夹具 + 正则回潮负例 |
| 单叶颜色矩阵 `filter` 片元内直算、逐步 clamp、`drop-shadow`/`blur` 缺口处理 | §9.3 验收①–④ | §9.3 风险①–⑦ | §9.3 单叶图片/盒子/越界链/容器 filter 夹具 |
| 3D `<canvas>` 叠放契约：`directShared` 编译期证明 vs 纹理合成模式 | §10.3 验收①–④ | §10.3 风险①–⑥ | §10.3 证明器单测 + 纹理模式 + mock wx 直绘 |
| WebGL1 兜底：CPU 展开动态 VBO `drawArrays`、属性预算三档、无 `ANGLE_instanced_arrays` 依赖 | §11.3 验收①–⑤ | §11.3 风险①–⑦ | §11.3 mock/真实 GL1 与三档 `MAX_VERTEX_ATTRIBS` |

### 12.2 统一口径数字与交叉链接自检（与全系列文档逐项一致）

| 口径项 | 本文取值 / 位置 | 一致性检查 |
|---|---|---|
| typora 基线 commit | `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 `c8b2f04`，PR #284） | §0.1；与 00/01/02/06/08 同值 |
| 判定语料 | `conformance/cases.json` 208 例、`next=221` | §0.1；不引用过期 136/192/198 口径 |
| 性能账本（`eb90fb9` off 臂、`windowValid=true`、390×844） | 峰值 `frameMs` 97.5/48.6/72.0/34.2；`Lp` 47.9/25.9/39.65/22.25；`K` 9.9/4.2/9.2/2.4（纯 `wasmMs` 5.2/2.7/4.45/1.35）；`C` 16.4/7.4/12.65/3.85；`D` 22.8/11.0/8.95/4.8；余量 0.6/0.2/0.6/0.1；`syncMs` 10.9/9.3/6.0/5.7；rAF 间隙 ~6.8/~13.9/~10.45/~14.2；`row.t` 115.7/72.7/86.95/53.35 | §0.3、§1.6；`#254` 后未重测四块切屏，M0b 必测 |
| 滚动干净窗 OFF 基线 | touch ~49.03fps / js ~50fps；`frameMs` ~8.4ms、`drawMs` ~5.3ms（5.27）、`buildRunMs` ~4.5ms（4.55）；`preChromeCount=16` 的 26.1fps 非干净窗 | §0.3、§1.5 |
| #279 正式 A/B 裁决 | 默认 OFF：touch `buildRunMs` 4.55→0.64ms、FPS 比 1.01；js 粗跳层构建 196 vs 102、`drawMs` 比 1.21、墙钟比 1.09 | §1.5 |
| M1 渲染硬门（真实 GL 原型计数） | 对战无实时 backdrop ≤ **40**；保留 2 个实时 backdrop ≤ **120**；卡组滚动预烘 ≤ **45** / 实时 ≤ **100**；滚动 CPU `drawMs` 均值实时 ≤ **2.2ms** / 预烘 ≤ **1.0ms**（同报 `gpuMs` 与帧间隔 p95） | §0.3；与 01 §3.7、02 §9.1、06 §2.3 同值 |
| 其它 M1/M2 统一数字（引用不新定） | 冷挂载峰值 `frameMs ≤20ms`；HUD L1 `kernel_step=0`/`measureText=0`/单槽 JS `≤0.05ms`；盒 ≤0.5px、`inkMassMax=0.15` 不放宽；`DPR=1/2` 双测；两臂停稳 `delta>4=0`/`maxDelta≤2`；M2 冷卡组峰值 ≤20–25ms、总墙钟 ≤40–50ms；9 款 `pageerror=0`；熔断同组件 1 秒 L3 >5 次钉至离屏；回退探测 O(变更槽数) | §0.2、§0.3、§12.1；详细门表在 06 |
| 双像素靶契约 | 靶 A（同引擎 IR vs 旧管线：`delta>4=0`/`maxDelta≤2`，仅停稳）；靶 B（IR vs Chrome 原版：golden 只来自 Chrome，paint/inkMass/blob，`inkMassMax=0.15`，报告 AA 差异）；E1 保持集 / E2 修正集分离 | §0.2；与 06、08 及 `DECISIONS.md` 对应条目一致 |
| 交叉链接文件名 | `00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`DECISIONS.md` | 文内链接只用白名单 13 篇（`00`～`11` 与 `DECISIONS.md`，不含本篇自身文件名）中的精确文件名（相对同目录） |
| M21 批 A 原型实测（2026-12-24，历史口径）；**M47 对齐复测已更新像素子项结论** | M21 历史：draw=6（数据 3 + stencil 模板 3）/ `useProgram`=1 / 每帧 uniform 与 FBO=0 / 无脏 `bufferSubData`=0；更新 7 次 112B；K=200 均摊 JS 0.1060/0.1150ms（含插桩非 ≤0.05ms 证明）；未涂白 `maxDelta` 186/166。**M47 实测更新**：基线 `oldPipeline` 对 Chrome 自身未涂白 `maxDelta` 也为 215（属 stencil 硬切 vs Skia AA 跨引擎差，官方 `vsChrome` `paint=0/blob=0` PASS）；`irAlignedTemplate` 双 DPR（base/updated）官方 `vsChrome` 与内部 `irVsOld`（`delta>4=0/maxDelta=0`）**全 PASS 且 draw=6 不变**（无文本夹具，非完整 M1 门） | §13 与 §13.4 注记；详见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md) §4 与 §7，报告 `reports/m1/BATCH-PROTOTYPE-REPORT.md` 与 `reports/pixel-gates/PIXEL-GATES-REPORT.md` |

### 12.3 本文标记为【未证实待验】/【估算/推断】的关键不确定点（M0/M1/M2 必须闭环）

1. 【未证实待验】**基线 GL 对照必须重测**：§1.3 的 Pass A 数字来自 `d360c19`（早于 B5c/FSM-1/#254），`setClip` 35.9 draw/帧等不能当当前默认基线终值；M0b 重测 `#254` 后四块切屏账本，M1 同窗用 §0.3 包装计数器重测默认开 B5c+FSM-1 的 `drawArrays*`/`useProgram`/`bindFramebuffer`/`uniform2f` 基线并并排报告归因。
2. 【未证实待验】**同一次实例 draw 内的混合序**：相邻同 `batchKey` 实例的光栅化顺序（§2.4）在目标 GPU/驱动（硬件 ANGLE 与 SwiftShader）上的重叠半透明逐像素等价需 M1 实测；如任一后端不满足则同 key 合并必须按「同组全不透明或互不重叠」再加保守条件。
3. 【未证实待验】**属性预算与 wx 真机后端档位**：`MAX_VERTEX_ATTRIBS` 实测值、`TEXTURE_2D_ARRAY` 验证门、RGBA32F 参数表/GL1 RGBA8 位重建在 wx 模拟器与真机的正确性与耗时、B1cpu 展开耗时与上传字节——mock 结果不得冒称真机通过（§4.2、§11.2）。
4. 【未证实待验】**池化包围盒 FBO 的外扩公式与 MSAA resolve 成本**：岛 ①/②/③ 的包围盒外扩是否覆盖所有阴影/模糊/字形出挑（需专门夹具过边缘像素门）；区域尺寸 FBO 的 MSAA resolve、`_layerShift` 负 viewport 对 stencil/模板坐标的影响需实测（§6.2、§7.2、§8.2）。
5. 【估算/推断】**`bgEpoch` tile 级共享快照的收益**：并排不相交 backdrop 复用、相交 backdrop 失效语义正确性以夹具先行验证；真实场景（含 Three 画布背景每帧变）下能省多少 `resolve`/拷贝与模糊趟由 M1 实测；`#254` 修复后 backdrop 基线成本未在主线重测。
6. 【未证实待验】**`drop-shadow`/`blur` filter 缺口与多子树 filter 差异**：基线静默丢弃 `drop-shadow`（皇战卡图 9 处）、只滤元素自身；IR 的实现路径（岛 ③ 参数 key 阴影/模糊岛 vs L3 回退）与对 Chrome golden 的像素门结果、以及 E2 预期差均需 M1 实测并同步 `08-BASELINE-DIVERGENCES`。
7. 【估算/推断】**`clip:text` 片元解析背景与缓存背景纹理的等价与成本**：解析渐变背景在片元内重算是否与基线 `GRADIENT_FRAGMENT` 的 `mixPremul`/repeat 逐像素一致、背景纹理 key 命中率与池大小需 M1 验证。
8. 【未证实待验】**`directShared` 编译期证明完备性**：模板状态枚举是否覆盖动态 `z-index`/`display` 分支导致漏证；wx 真机直绘同帧顺序与 GL 状态保存/恢复（`saveGlState`/`restoreGlState`）在 IR 批提交下的正确性。
9. 【估算/推断】**参数表与原语覆盖全集**：9 款游戏编译产物中是否存在 `primMode 0..3` / `texMode 0..5` 未覆盖的基线图元（如 `POLY_FRAGMENT` 变换梯形边框、`paintRangePart` 原生控件外观、渐变成组 `mask`、`background-clip:text` 多层 url 背景），未覆盖项必须以 L3 回退统计上报，不得静默丢失。
10. 【代码实证/已知平台差异】**基线 `pushLevel`/`ownGroups` 的 `srcA²` 是否在当前场景触发**取决于进入组时的 `layerMode`/`directPresent` 状态（§6.1 已精确界定条件）；M1 修正后用 E2 用例同时保留「旧路径错误输出」与「IR 正确输出」两组对照数据，避免把修正误算成回归。

## 13. M21 WebGL2 批原型实测验证与差距（2026-12-24）

> **证据分层声明**：本节记录 **M21 已合入 `audit` 的单夹具 WebGL2 批 A 原型实测结果**，来源为 `audit/reports/m1/BATCH-PROTOTYPE-REPORT.md`、`audit/reports/m1/batch-prototype.json` 与 `audit/prototypes/batch/`（合入提交 `5d0d67d`）。该原型**不接 `mountIR`、不跑真实游戏源码、不含文本字形与批 B、不含离屏 pass 岛/backdrop/filter**，只覆盖合成 DOM/CSS 夹具（`prototypes/batch/fixture.html` 同页 Chrome 渲染参照）。**它证明批 A 的最小机制链路（固定槽 + 顺序 IB + 参数纹理 + `clipSetId` stencil + 状态缓存）可行且合批/上传计数达标原型自定目标，但明确不构成完整 M1 达标证据：像素对拍与单槽 L1 耗时均未过 M1 硬门。** 跨报告统一索引见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)。

### 13.1 实测环境、夹具与实例/参数纹理布局【原型实测】

- **运行环境**：Node `v24.15.0`（win32 x64）；Chrome `159.0.8154.113` headless；硬件 GPU `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`（vendor `Google Inc. (AMD)`，非 SwiftShader）。逻辑视口 **390×844**；DPR=1 画布 `390×844`、DPR=2 画布 `780×1688`（backing store = CSS×DPR），`deviceScaleFactor` 模拟 DPR。context 属性 `antialias=true`、`samples=4`（4× MSAA）、`stencilBits=8`、`depthBits=0`、`preserveDrawingBuffer=true`。外部网络请求 `0`、`pageErrors=0`、`failedRequests=0`；槽位纪律为等待主仓 `.team/chrome.lock` 不存在并持有自建槽锁 `slot-audit-batchproto-3340.lock`，结束后 rename 释放（`lockExistsAfterRelease=false`）。
- **夹具内容与规模**：深色圆角渐变面板（含描边）、3 张卡（common/rare/epic 渐变底 + 描边 + 选中态 halo/indicator）、pill/badge、进度条（f32 progress→宽度）、嵌套圆角 `overflow` 裁剪容器（外层 1 个 clip shape、内层 2 个 clip shapes，共 2 个非空 `clipSetId` 加无裁剪 `none=0`）。共 **32 个固定实例槽 + 2 个 stencil 模板实例**，顺序 IB 按 `clipSetId` 邻接切成 **3 个 run**：`clipSetId=0` 26 实例、`clipSetId=1` 3 实例、`clipSetId=2` 3 实例。
- **实例缓冲与 attribute 布局**：`VecInstance` stride **208 B**（13 个 `vec4` 字段区）；`a_pos`（location 0，`vec2`，`divisor=0`）绑定**独立共享 quad 缓冲** `[0,0,1,0,0,1,1,1]`，13 个实例 `vec4` 位于 locations `1..13`（`divisor=1`、`stride=V_STRIDE=208`、按各自字节偏移 `vertexAttribPointer`），合计声明 **14 个 attribute**（`MAX_VERTEX_ATTRIBS=16`、`MAX_VARYING_VECTORS=30`）。因原型未使用 `a_aux0`/`a_aux1`/`a_aux2` 三个预留 `vec4`，GLSL 编译器将其优化掉，实测**运行时 active attributes = 11**（active vec4 10 个 + `a_pos`）——这与「208 B / 13 vec4 声明 + `a_pos` 共 14、active 11」口径完全一致。初始全量 `bufferData` 为 `34 × 208 B = 7072 B`（32 个数据槽 + 2 个模板槽共用同一实例缓冲布局上传，其中模板 draw 3 次由 `clipSetId` 形状实例绘制）。
- **参数数据纹理**：尺寸 **`32×8 RGBA32F`**（宽 32 texel = 每行 128 f32，高 8 行），`NEAREST` 过滤、`CLAMP_TO_EDGE`；装载期 `texImage2D` **1 次**，运行期 `texSubImage2D` **0 次**。写入 8 个 `rowKind=0x01` 线性渐变行（含 4-stop epic 卡与 3-stop 面板/卡，方向 90°/180°），片元用 `texelFetch` 读 stops 与渐变几何，实例只携带 `paramRow`（`a_hole_cov_param.w`）。
- **双像素靶关系提醒（§0.2）**：本原型像素对拍参照是**同页 Chrome DOM/CSS 渲染的 `fixture.html`**（接近靶 B 的跨光栅器比较，只是合成夹具而非原版游戏 golden，且夹具无文字、不含字形 AA 差异），**不是**靶 A「同引擎 IR vs typora 旧管线停稳 `delta>4=0 / maxDelta≤2`」。由于比较双方一个是 MSAA + 1-bit stencil 的 WebGL2 片元光栅、一个是 Skia 解析覆盖 AA，边界覆盖差本就预期非零；但下述 `maxDelta` 与连通块规模仍说明存在超出常规 1px AA 灰阶差的局部问题，必须排查并分别用双靶验收。

### 13.2 GL 计数、状态缓存与局部上传实测（DPR=1 与 DPR=2）【原型实测】

计数方式：包装 WebGL2 context 方法统计（覆盖 `drawArrays`、`drawArraysInstanced`、`drawElements`、`drawElementsInstanced` 及 `useProgram`/`bindFramebuffer`/`uniform*`/`bufferSubData`/`texImage2D`/`texSubImage2D` 等分项）。以下每帧指标为稳态提交段均值/恒定值（draw 不含页面最终 present 合成 blit）：

| 指标（每帧 / 单次更新） | DPR=1 | DPR=2 | 对照目标与判读 |
|---|---:|---:|---|
| **GL draw calls 合计** | **6**（数据 instanced draw **3** + clip stencil 模板 draw **3**） | **6**（3 + 3） | 原型自定目标「不含 present ≤10」**达成**（`prototypeTargetMet=true`）；注意这只是 32 实例合成夹具，不是 M1 对战 ≤40 / 卡组滚动 ≤45/≤100 门 |
| `drawArraysInstanced` / 其余三类 draw | **6** / **0**（`drawArrays`/`drawElements`/`drawElementsInstanced` 均 0） | **6** / **0** | 四个绘制入口全部包装统计，无漏计假绿 |
| **`useProgram`** | **1** | **1** | 帧边界重置状态缓存后首 run 绑定 1 次；6 次 draw 共用同一 program，未每 draw 重切（对照基线「`useProgram` = draw 数」§1.3） |
| **`bindFramebuffer` / uniform 调用** | **0 / 0** | **0 / 0** | 直绘默认帧缓冲；uniform 仅 init 时上传 3 次（`u_canvas`/`u_paramTex`/`u_scale`），运行每帧 0 次——直接验证 §2.4「逐图元量全部进实例 attribute」的状态去重设计 |
| **稳态无脏帧 `bufferSubData`** | **0 次 / 0 B** | **0 次 / 0 B** | 无字段变化时不重传实例缓冲（对照基线 `fillTextureQuads` 每次调用必 `bufferSubData` §1.2） |
| **单帧更新 `bufferSubData`**（选中卡 1→2 + `progress` 0.62→0.78） | **7 次 / 112 B** | **7 次 / 112 B** | 7 个变化 `vec4` 字段（card1/card2 的 halo、border、indicator 各 1 块 + progress.fill 1 块，各 16 B）合并为 7 个不重叠 16 B 区间；占整缓冲 7072 B 的 **1.58%**（`112 / 7072`）。字节偏移：`1712/16`、`2128/16`、`2336/16`、`2544/16`、`2960/16`、`3168/16`、`4992/16`（`byteOffset/byteLength`） |
| clip 模板 draw / `clipSet` 切换 / 模板复用命中 | 3 / 2 / 0 | 3 / 2 / 0 | 外层 1 shape + 内层 2 shapes；同 `clipSetId` 相邻实例只画一次对应模板；首帧后 `clipStencilReady` 快路径与跨帧 stencil 保留未在本场景减少首趟 3 次模板绘制（`clipSetId` 切换 2 次：0→1→2，加上 `none` 组无裁剪 0 模板） |
| `readPixels` / `finish`（正常渲染路径） | 0 / 0 | 0 / 0 | 渲染路径无 GPU→CPU 同步回读阻塞（测试截图对拍在渲染计数窗之外读取） |

**单槽/同槽更新 K=200 均摊 JS 耗时【原型实测，含 instrumentation】**：

| 指标（K=200 次同槽交替更新 `selectedCard`/`progress`） | DPR=1 | DPR=2 |
|---|---:|---:|
| 循环总耗时 / 均摊总耗时 `avgUpdateMs` | 21.2 ms / **0.1060 ms** | 23.0 ms / **0.1150 ms** |
| 其中字段写入 `avgFieldWriteMs` | 0.0515 ms | 0.0530 ms |
| 其中绘制提交 `avgSubmitMs` | 0.0545 ms | 0.0620 ms |
| 每次均摊 `bufferSubData` / 字节数 / draw 数 | 7 次 / 112 B / 6（min=max=7，draw 恒 6） | 7 次 / 112 B / 6（min=max=7，draw 恒 6） |
| 状态往返恢复 `stateRestored` | `true`（终态 `selectedCard=2, progress=0.78`） | `true`（同左） |

**耗时口径硬约束（防误读）**：上述 0.1060/0.1150 ms **包含 GL 方法 instrumentation 计数包装与每次迭代多次 `performance.now()` 计时调用开销**，且测量的是桌面 headless Chrome 的 **CPU 字段写入 + GL 命令提交段耗时**，不含 GPU 光栅/合成时延，也不是真机端到端帧时延。它测量的对象是「7 个字段块 + 7 次 `bufferSubData` + 6 次 instanced draw」的批提交，**不是**「定宽数值 HUD 文本槽 L1 单槽 JS ≤0.05ms」路径（该路径走 `updateTextSlot` 且目标 `measureText=0`、`kernel_step=0`）。因此 **0.1060/0.1150 ms 绝不能写成「已满足或证明 M1 单槽 L1 ≤0.05ms 硬门」**；只能作为「批 A 单次局部更新在 112 B 上传 + 6 draw 规模下 CPU 提交开销约 0.1ms 量级（含插桩）」的原型参考点。

### 13.3 像素对拍结果与失败定性【原型实测】

差异定义：逐像素取 RGB 三通道最大绝对差 `maxΔ ∈ [0,255]`；`paintDiffRatio` 报告口径 = `maxΔ > 4` 像素占比（`batch-prototype.json` 中该字段存小数比值，如 `0.0001853202...`，乘以 100 即 **0.0185%**；`paintDiffRatioAny` = `maxΔ > 0` 占比）；`diffAny` = `maxΔ > 0` 像素数与占比；blobs = `maxΔ > 4` 掩码的 4 连通块；diff PNG 由 pixelmatch（`threshold=0.1`、`includeAA=true`）生成。

| 状态 | DPR（图像尺寸） | `diffAny`（`diffAnyPixels`） | `paintDiffRatio`（`maxΔ>4` 像素数） | `maxDelta` | `meanMaxChannelDelta` | blobs 数 / 最大连通块 | pixelmatch 计数 |
|---|---|---|---:|---:|---:|---|---:|
| `base` | 1（390×844，329,160 px） | **18.1590%**（59,772 px） | **0.0185%**（61 px） | **186** | 0.1914 | **21 / 17 px** | 26 |
| `updated` | 1（390×844） | **18.1590%**（59,772 px） | **0.0185%**（61 px） | **186** | 0.1914 | **21 / 17 px** | 26 |
| `base` | 2（780×1688，1,316,640 px） | **17.8990%**（235,665 px） | **0.0066%**（87 px） | **166** | 0.1835 | **5 / 35 px** | 53 |
| `updated` | 2（780×1688） | **17.8873%**（235,512 px） | **0.0066%**（87 px） | **166** | 0.1834 | **5 / 35 px** | 53 |

最大连通块 bbox（物理像素坐标 `[x0,y0..x1,y1]`，来自报告 §2，可直接用于 §13.4 定位 primitive）：

- **DPR=1（`base`）**：`size=17px bbox=[201,418..205,430]`、`size=9px bbox=[132,523..138,525]`、`size=8px bbox=[30,578..36,579]`、`size=5px bbox=[198,415..200,417]`、`size=2px bbox=[175,282..175,283]`。
- **DPR=2（`base`）**：`size=35px bbox=[393,828..408,847]`、`size=17px bbox=[409,848..411,862]`、`size=17px bbox=[60,1157..74,1159]`、`size=11px bbox=[264,1047..271,1050]`、`size=7px bbox=[272,1051..278,1051]`。

分区归因（CSS 像素 rect，base 状态；格式为 `diffAny / >4像素数 / maxΔ / meanMaxΔ`）：

| 分区 | CSS rect `[x,y,w,h]` | DPR=1 | DPR=2 |
|---|---|---|---|
| `panelInterior` | `[24,24,342,96]` | 15680 / 0 / 3 / 0.4786 | 61860 / 0 / 2 / 0.4710 |
| `card0Interior` | `[22,156,96,136]` | 7248 / 0 / 1 / 0.5551 | 27792 / 0 / 1 / 0.5322 |
| `card1Interior` | `[147,156,96,136]` | 7013 / 8 / 6 / 0.5402 | 27524 / 0 / 4 / 0.5277 |
| `card2Interior` | `[272,156,96,136]` | 7008 / 0 / 1 / 0.5368 | 28272 / 0 / 1 / 0.5414 |
| `pillBInterior` | `[176,324,84,22]` | 788 / 12 / 5 / 0.4524 | 3217 / 0 / 3 / 0.4389 |
| `clipContainers` | `[16,410,190,170]` | **13770 / 41 / 186 / 0.5187** | **55616 / 87 / 166 / 0.4755** |
| `backgroundBelow600` | `[0,600,390,244]` | 0 / 0 / 0 / 0.0000 | 0 / 0 / 0 / 0.0000 |

事实拆解（结论与假设分开）：

1. **主体渐变内部与背景基本吻合**：`backgroundBelow600` 两 DPR 均 `0/0/maxΔ=0`；`card0Interior`/`card2Interior` 的 `>4` 像素均为 0、`maxΔ=1`（f32 预乘线性插值与 Chrome 8-bit 取整的灰阶 1 级差），这正是 `diffAny ≈ 18%` 但 `paintDiffRatio`（`maxΔ>4`）仅 `0.0185%/0.0066%` 的原因——18% 的像素只是 1 灰阶微差，**不能用 `diffAny` 低占比冒充像素门接近通过**。
2. **最大尖刺明确集中在嵌套裁剪容器区**：`clipContainers`（CSS `[16,410,190,170]`）贡献了 DPR1 全部 61 个 `>4` 像素中的 **41 个（maxΔ=186）**、DPR2 全部 87 个 `>4` 像素中的 **87 个（maxΔ=166，100%）**，且上列最大 bbox（DPR1 `[201,418..205,430]` 对应 outer 右上圆角外侧、`[132,523..138,525]` 与 `[30,578..36,579]` 对应 inner/outer 底部圆角；DPR2 `[393,828..408,847]` 与 `[409,848..411,862]` 对应 outer 右上/右缘圆角、`[60,1157..74,1159]` 对应底部圆角）全部落在该区域边界。报告归因与原型源码互证（`app.mjs:554-569`、`shader-source.mjs:171-175`）：模板绘制与数据绘制**共用同一个 program 与同一个 VAO/实例缓冲**（模板实例放在 `model.slots` 之后的 2 个尾部槽位，`setInstanceOffset` 改属性字节偏移后 `drawArraysInstanced(TRIANGLE_STRIP, 0, 4, 1)`，`colorMask(false…)` + `disable(BLEND)` + `stencilOp(KEEP, KEEP, INCR)`），片元在 `primMode=0` 下仅执行 `if (a <= 0.0) discard;`（`a` 为解析 SDF 覆盖值），且 context 未开启 `SAMPLE_ALPHA_TO_COVERAGE`、未开逐 sample 着色——因此**只要像素中心 SDF 覆盖 `a>0` 不被 discard，该像素全部 MSAA sample 的 stencil 都会被写成 1**，得到 **1-bit 像素级硬切模板**；而 Chrome 对 `overflow` 圆角裁剪采用解析 AA 半覆盖像素，边界相差最多 1 物理像素，在被裁剪前景与背景高对比处产生 `maxΔ` 166–186。
3. **裁剪区外仍有少量高值残差待核**：DPR1 `card1Interior` 有 8 个 `>4` 像素（`maxΔ=6`）、`pillBInterior` 有 12 个（`maxΔ=5`），报告归因于选中卡/胶囊的描边弧线与 indicator 边界 AA（裁剪区外合计 20 个 `>4` 像素，DPR2 为 0 个、`maxΔ≤4`）。选中 halo/indicator 与渐变 border 的解析 SDF 覆盖公式是否与 Skia 圆角环 AA 完全一致，仍须按下节步骤逐项核查。
4. **DPR 带宽缩放已修对**：实例字段保持逻辑 CSS px，顶点阶段以 `u_scale=devicePixelRatio` 把 SDF/圆角/内缩/hole 偏移换算到设备像素再做 `clamp(0.5-d)`，使覆盖带宽恒为 1 物理像素。开发初版若沿用逻辑 px 带宽，DPR2 直边出现 0.25/0.75 覆盖带导致 `>4` 占比高达 **1.85%**；改为设备像素缩放后降到 **0.0066%**，且 DPR2 裁剪区外 `>4` 像素归零。这一正反对照可作为后续 DPR2 AA 回归测试的负例。

**M1 像素门裁决：未通过。** 对照 §0.2 与 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md)：

- **靶 A（同引擎 IR vs typora 旧管线，停稳 `delta>4=0`、`maxDelta≤2`）**：本原型尚未对 typora 旧管线跑该对拍；并且若 stencil 采用「`a>0` 即写」的 1-bit 模板而旧管线模板也含 AA 样本覆盖差异或反之，圆角 `clipSetId` 边界预期不能达到 `delta>4=0/maxDelta≤2`，必须在统一模板写入规则下重测。
- **靶 B（对 Chrome golden / 原版 Chrome 参照，`paint`/`inkMass`/`blob`、`inkMassMax=0.15` 不放宽）**：本夹具虽无文本且非游戏 golden，但存在 `maxDelta=186`（DPR1）/`166`（DPR2）、最大连通块 17px/35px、`diffAny` 18.16%/17.90%，说明局部高对比边缘仍有大偏差，不能宣称像素等价通过。即使 `inkMass` 因小面积而可能低于 0.15，局部尖刺与 1-bit stencil 硬边在真实卡牌/圆角容器上必须专项处置并如实报告。

### 13.4 像素尖刺专项排查的后续执行结果（M47 已实测闭合根因）与剩余正式门缺口

> **后续执行注记（MS1 刷新，M47 已合入主干 merge `2cbc7bf`）**：本节下方保留的 4 步排查计划是 **M21 当时（M47 之前）拟定的待执行清单**，原文留作历史脉络；其中**步骤①～③的机理假设与靶 A 对拍已由 M47 在独立目录 `prototypes/pixel-gates/` + `tools/pixel-gates/` 实测执行并给出结论**（报告 `reports/pixel-gates/PIXEL-GATES-REPORT.md` 与 `pixel-gates-results.json`，完整账本见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §7）：
> - **未改模板的 `irOriginal`（原 M21 臂）**：在腾讯云 SwiftShader 下对官方 `vsChrome`（涂白强梯度边缘后判 `paint`/`blob`）也是 `paint=0, blob=0` PASS；但其 `irVsOld`（对真实基线 `renderer.js` 旧臂）在 **DPR2 FAIL**（base `delta>4=24331, maxDelta=215, diffPixels=29685`；updated `24119 / 215 / 29453`），DPR1 PASS（`0 / 1 / 1426`）。根因正如下方步骤②推测方向并已被逐像素证实——`irOriginal` shader 把数据 SDF `v_pos` 乘了 `u_scale=dpr`（设备像素），而基线 `renderer.js` 的 `v_pos`/`u_size`/`insetFill` 全在 **CSS 逻辑像素**下算；另有 `card1.halo` alpha `0.55` 未做基线 `round(a*255)/255` 量化（产生 1426 个 `delta=1`）。
> - **历史 `maxDelta=186/166`（本次环境 `215`）的性质**：基线 `oldPipeline` 自己对 Chrome `fixture.html` 的未涂白 `maxDelta` 也是 **215（DPR1/DPR2）**，官方 `vsChrome` 同样 `paint=0/blob=0` PASS——它是 4×MSAA stencil `INCR`/`EQUAL` 二值模板硬切与 Chrome Skia 圆角连续 AA 在强梯度边缘上的跨引擎固有差，官方门按涂白后的 `paint`/`blob` 判，不拿未涂白 `maxDelta` 当判据。
> - **对齐模板公式后的 `irAlignedTemplate`**（模板复用 `PRIM_MODE.FILL` CSS px `insideRounded`+`discard`、数据 SDF/渐变回 CSS px、`RING` alpha 量化 `floor(a*255+0.5)/255`）：base 与 updated 双状态下 DPR1/DPR2 **官方 `vsChrome` 全 PASS（`paint=0, blob=0, maxBoxDelta=0`，32/32 盒）**且**内部 `irVsOld` 全 PASS（`delta>4=0, maxDelta=0, diffPixels=0`）**；总 draw 保持 **6** 不变（数据 instanced 3 + stencil 模板 3，`useProgram=1`、`bindFramebuffer=0`、uniform=3），负对照与包装器自检均 PASS。
> - **因此下方步骤①～③关于「需排查 M21 尖刺来源 / 靶 A 能否消掉差异」的问题已得到实证回答；下方原 4 步清单文字保留不改写以便追溯。仍需强调未完成项**：M47 夹具**无文本**（`ink`/`inkMass` = `notApplicable`，不能替代 `inkMassMax=0.15`/`inkMax=0.5` 验收）、不含 backdrop/pass 岛与真游戏组件；**步骤④（正式 `windowValid=true` 无插桩单槽 L1 ≤0.05ms 与 M1 冷挂载/GL 四档/滚动 backdrop `drawMs` 门）在正式 `mountIR` 管线上仍未验收通过**（M35 原型为非独占参考窗且未接布局内核，见 `11` §5.1）。

以下为 M21 当时拟定的原始排查清单（历史留档，执行结果见上方注记）：

1. **步骤①：用 diff PNG 与 bbox 逐像素聚类，精确映射到具体 primitive**
   - 读取 `reports/m1/batch-prototype/dpr1/diff.png`、`diff-updated.png` 与 `dpr2/` 同名 PNG（以及原始 `fixture.png`/`prototype.png`），不只看 4 连通块总数：把 `maxΔ>4` 像素连同周围 8 邻域按「所属 clip shape / 圆角弧段（外左上、外右上、内右下等）/ 边直线」做空间聚类。
   - 将 §13.3 的 bbox（如 DPR1 `[201,418..205,430]`、DPR2 `[393,828..408,847]`）与 `scene-spec.mjs` 中 `clipContainers` 的 outer 圆角矩形、inner 圆角矩形及被裁剪子实例（`a_rect`、`a_r01..r23`、`clipSetId`）做坐标反查，打印每个热点落在哪个 `instanceId`/`paramRow` 的哪条边/角上，确认尖刺是「clip 模板边界本身」还是「被裁剪子图元自身 SDF 多画/少画」叠加造成。
   - 同时区分 `base` 与 `updated`：DPR2 `updated` 的 `diffAny` 从 235,665 降到 235,512（差 153 像素）而 `maxΔ>4` 与 `maxDelta` 不变，需核对这 153 个像素是否为选中态 indicator/渐变进度变化处的正常色阶差。
2. **步骤②：核查 selected halo / indicator 与渐变 border 的 AA 与字段一致性**
   - 对照 `card1Interior`（8 个 `>4`、maxΔ=6）与 `pillBInterior`（12 个 `>4`、maxΔ=5）的 bbox 位置（含 DPR1 的 `[175,282..175,283]` 附近）：核对选中态 halo 外扩半径、`indicator` 尺寸/圆角、胶囊 border `insets` 与 `holeOffset` 是否和 `fixture.css` 的 CSS `box-shadow`/`outline`/`border` 完全同几何。
   - 重点核 `primMode=1` 环的 `outer*(1-hole)` 与渐变 `primMode=2` 圆角 coverage 在圆弧处的 `u_scale` 换算、内孔圆角 `max(0, outerR - inset)` 公式，以及选中切换时 7 个脏 vec4 是否漏写了某个关联字段（例如 `rect` 或 `r` 未随 halo 外扩同步更新）。用「关闭选中态 / 关闭 border / 关闭 indicator」消融实验分别统计 `>4` 像素数变化，定位贡献者。
3. **步骤③：检查 stencil 模板裁剪覆盖语义与 fixture overflow 圆角差**
   - 已核代码根因（`app.mjs:402,554-569` + `shader-source.mjs:171-175`）：模板槽与数据实例同走 `primMode=0` 分支，`a<=0.0` 才 `discard`，`SAMPLE_ALPHA_TO_COVERAGE` 未启用，故 `a∈(0,1)` 的像素中心半覆盖片元把整个像素的 stencil 全部 `INCR` 为 1（模板写入本身变成 1-bit 像素掩码）。下一步对照 §5.1/§5.2 与 typora `clipStencilShapes`（`renderer.js:4502-4509`）核对基线模板写入在该像素上的实际行为（基线同样用 `fill` 写 stencil，故**靶 A 同引擎对拍预期能消掉这部分差异**——尖刺主要是「1-bit 模板 vs Chrome 解析 AA」的跨光栅器差异，而非 IR 相对旧管线的逻辑错误）。
   - 分两个靶分别验证：a) **同引擎靶 A**——在干净锁窗挂载同一夹具的 typora 旧管线对照臂（含嵌套 `overflow` 圆角裁剪），按 §0.3 包装 GL 计数并做停稳像素对拍，确认 IR `clipSetId` 模板链相对旧管线达到 `delta>4=0/maxDelta≤2`（E1 保持集）；若旧管线模板亦按 MSAA 样本覆盖写入而产生差异，则逐像素对齐 `stencilOp`/`colorMask`/`discard` 规则后再测。b) **跨 Chrome 靶 B**——评估「stencil 仅做保守粗裁剪（外扩 1px 或不裁 AA 边界内环带）+ 片元内对 `clipSet` 圆角 SDF 覆盖率相乘」的混合 AA 方案（实例增加 `clipRow` 索引参数纹理中的裁剪形状行，或利用未占用的 `a_aux2` 字段携带裁剪参数行号——启用 `a_aux2` 后 active attributes 会从 11 变为 12，仍低于声明的 14），使圆角边缘恢复连续解析覆盖。同时核对 `fixture.css` 的 `overflow`/`border-radius` 是否还有 `clip-path` 或 inset 差。任何方案都必须保证「url 背景后 border/文字保留祖先裁剪」（§5.2）与 E2 像素门，不得以放宽 `inkMassMax=0.15` 或 `delta>4` 阈值换绿。
4. **步骤④：复测无 instrumentation 的纯批写与提交耗时**
   - 在正式干净独占锁窗（`windowValid=true`、`preChromeCount=0`，或按 M1 指定锁协议）下，提供「计数器关闭 / 计数器开启」双臂：关闭臂移除每次 GL 调用的 JS 包装函数与循环内逐次 `performance.now()`（只在 K=200 整段首尾各取一次 `performance.now()`，另用 `EXT_disjoint_timer_query_webgl2` 或分段少量采样报告 `gpuMs`，不支持时显式记 `null (unsupported)`），测量纯 `applySlotOps`/字段写入 + `mergeDirtyRanges` + 打包映射 + `bufferSubData` 入队的真实 CPU 耗时分布（p50/p95/p99，不只报均值）。
   - 把「纯批写」与「含 `drawArraysInstanced` 提交」拆开计时，并与 `src/runtime/slots-update.mjs` 的真实 `updateTextSlot`（定宽数值 HUD 槽，固定 `fieldOffset` 写 `SET_F32` + `contentId`）同机对测，按 M1 L1 门核验 `kernel_step=0`、`measureText=0` 与单槽 JS ≤0.05ms；同时报告上传调用次数/字节数与 GL draw 数，确认提速不是靠少传数据或合并跨 `batchKey` run 得来。
