# AGENTS.md — audit 执行 agent 硬约束

> 本文件约束所有在 `audit` 项目（无论位于 Tower worktree `.tower/worktrees/wt-N/audit`、本地集成分支上的 `audit/` 还是独立仓 `Fzcpp/audit` 检出）中工作的 agent。上层根仓 `AGENTS.md` 的游戏/总站规则在涉及根仓时同样适用；若上层描述与本仓锁定基线事实冲突（例如根 `AGENTS.md` 写 `136/136` 判定集），**判定集与代码行号一律以锁定基线 `c8b2f04` 实际代码为准**，根仓文件本身只读不改。

## 1. 文档阅读顺序与单一事实源

### 必读顺序

接手任何任务前按以下顺序阅读（按需精读，但前四份不可跳读）：

1. 本文件 `audit/AGENTS.md`（纪律与协作规则）。
2. `audit/README.md`（项目阶段、基线路径四级解析、可用命令）。
3. [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md)（愿景、与 typora 关系、H1–H8 不可让渡硬边界、统一硬门数字、性能账本与防回潮红线）。
4. [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md)（数据流、模块目录单向依赖、adapter 接口、INV-01～20 不变量）。
5. [`docs/DECISIONS.md`](docs/DECISIONS.md)（ADR-001～ADR-022 拍板理由、被否方案与可推翻条件；特别注意 **ADR-021** 已取代 ADR-002 中「不移植 Rust、仅外部引用 `layout_kernel.wasm`」的约定并修订 ADR-010 外部 ABI 外壳；**ADR-022** 已将 `Fzcpp/audit` 与 `Fzcpp/audit-lab` 转为 GitHub 公开开源仓、修订 ADR-001/H7 私有定位并把 `audit-lab` 以 `games/audit-lab` 子模块接入总站 `main`）。
6. 当前进展、工程操作与证据台账：[`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md)、[`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md)、[`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md)（若本 worktree 已合入则阅读）。
7. 与你任务相关的专题文档：`02`～`08`（精确文件名见下方白名单）。

### 单一事实源与冲突裁决

- **硬边界与统一数字**：以 `00` §3（H1–H8）与 §4/§5 的硬门和账本为准；里程碑执行细节与报告 schema 在 `06` 展开，但 `06` 不得把 `00` 已定的容差/阈值放宽。
- **跨文档统一文件名（交叉链接与新建文档只能用这 13 篇 `docs/*.md` 精确文件名，即 00～11 与 `DECISIONS.md`）**：
  `00-VISION-AND-BOUNDARIES.md`、`01-ARCHITECTURE-OVERVIEW.md`、`02-IR-SPEC-AND-SLOTS.md`、`03-RENDERING-AND-BATCHING.md`、`04-LAYOUT-AND-TEXT-PIPELINE.md`、`05-DOM-BRIDGE-AND-FALLBACK.md`、`06-QUALITY-GATES-AND-MILESTONES.md`、`07-WEIXIN-PLATFORM-CONSTRAINTS.md`、`08-BASELINE-DIVERGENCES.md`、`09-CURRENT-STATUS-AND-ROADMAP.md`、`10-ENGINEERING-HANDBOOK.md`、`11-EVIDENCE-LEDGER.md`、`DECISIONS.md`；外加根级 `README.md` 与 `AGENTS.md`（共 13 篇 `docs/*.md` + 2 份入口文件）。其中 `09`/`10`/`11` 是用户/Chief 明确批准新增的文档，原「白名单 10 篇」口径作废。除这 13 篇外**禁止**自造 `12-*.md`、`IR-SPEC.md`、`overview.md` 等未登记文件名，也不要创建本表之外的文档（除非用户/Chief 再次明确批准）。
- **代码引用行号基准**：所有 `src/`、`compat/`、`layout-kernel/`、`tools/`、`perf-cases/`、`conformance/` 开头的 `路径:行号` 一律相对 typora 仓根、锁定基线 **`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`）**，并在引用前于只读目录 `D:/Projects2027/lowpoly-game/typora-wt-audit` 打开核对；游戏代码写 `games/<id>/...:行号`。禁止抄旧报告里已过期的行号（例如基线里字形 `metaOf` 在 `text-batch.js:74` 而非旧报告的 `:89`，`bitmapForCanvas` 在 `scene.js:281`，`url` 背景新数组 `setClip` 在 `src/gl/renderer.js:4618` 而非 `scene.js`）。
- **判定集与 npm 数字**：基线 `c8b2f04` 的 `conformance/cases.json` 实测 **208 例 / `next=221`**【代码实证】；线上 `switch-lab`/Pages 停在 199 例（历史发布版 `03776d2`）。禁止把根 `AGENTS.md` 的 136、子仓旧 `docs/` 文首的 136/192/198 或过渡期的 199/202/206 当成当前 `c8b2f04` 判定集计数；引用历史测试通过数时必须写明当时 commit。
- **证据分层标签**：所有关键论断必须标【代码实证】、【估算/推断】或【未证实待验】之一。静态代码能证明的事实标【代码实证】，未跑浏览器验证的动态行为附注「未做浏览器动态复现」；推算收益标【估算/推断】；未在干净窗/模拟器/真机跑出的性能与像素结果标【未证实待验】并指明里程碑。禁止空话套话、禁止承诺未验证的微信真机流畅（`00` H5）。

## 2. 文件 scope 与工作树纪律

1. **先确认工作目录**：每个会话开始先运行 `pwd` 和 `git rev-parse --show-toplevel`，确认自己在分配的 Tower worktree（形如 `D:/Projects2027/lowpoly-game/.tower/worktrees/wt-N`）。所有新建/修改文件路径必须在**本 worktree 内的相对路径** `audit/...` 下。**绝对禁止**写主工作树的 `D:/Projects2027/lowpoly-game/audit`（主检出的 `audit/` 在本地还维护指向 `Fzcpp/audit` 的独立 `.git`，写它会绕过 Tower 评审直接污染工作树）。
2. **严格文件白名单**：只创建/修改你当前 mission 或任务单 `Scope` 列出的文件，其他文件（包括同目录下其他 agent 负责的文档）**一个字都不动**。不要顺手「修复」scope 外的拼写、格式化或过期数字——发现 scope 外问题用 `tower.finding` 记录或通过 `tower.send` 报给 tower，由负责该文件的 owner 修改。
3. **`package.json` 保护**：`scripts.test` 固定为 `'node --test'`。后续 agent 新增测试只需在 `test/` 下新建 `<feature>.test.mjs`，**不要为了挂新测试去改 `package.json` 的 `scripts.test` 列表**（`node --test` 会自动发现测试文件），避免多 agent 抢改 `package.json` 冲突。修改 `package.json` 任何字段都必须确认它在你的 scope 内。
4. **并行期 `npm test` 兼容性**：在测试里校验文档存在性时，只强制断言**本任务负责创建的文件**与立项基础文档（`00`～`08`、`DECISIONS.md`）存在；对并行期新增文档 `09`/`10`/`11` 采用「存在则校验非空、未落盘不报错」，对其他并行 agent 负责的文件校验链接拼写属于 13 篇白名单即可，不要在合并前因别的分支文件尚未出现而让 `npm test` 失败。

### 2A. 已合入代码模块地图与协作禁区

> **时点说明（MS1 核对）**：下方原表是 M40 文档批合入时点的基础模块表（当时只有 `ir`/`runtime`/`m0`/`m0b`/`m1` 等早期模块），表中最后一行「`compiler/`、`bridge/` 等规划/并行」及 §2B.4 的早期「进行中名单」**已经过时**——截至早期 MS1 快照 `tower-base-20261224 = 58613f0`（现收口核对基点已推进至 `142a554`，见下方 2A.1），`src/` 下 **26 个模块目录全部合入**（含 `dom-bridge`、`layout-scheduler`、`render-plan`、`text-l1` 等），离线 AIR1 编译器落在 **`tools/compiler/`**（M37 已合入，不是顶层 `compiler/`），DOM 桥落在 **`src/dom-bridge/`**（M36 已合入，顶层 `bridge/` 未建）。最新逐目录清单请直接看本节末「2A.1 MS1 已合入模块与 Rust crate 速查」与 `docs/09` §2，且**实时以 `git log` 与 `ls src/`、`ls crates/` 为准**。

以下代码、工具、原型与报告模块**已经合入**（可在本仓目录直接核对），修改它们或在其上叠加任务前必须先读懂职责与边界：

| 模块路径 | 来源任务 | 职责与关键文件 | 修改约束 / 协作禁区 |
|---|---|---|---|
| `src/ir/` | M14 | AIR1 二进制基础库：`bytes.mjs`（纯 JS UTF-8/UTF-16 与二进制读写）、`container.mjs`（28B 头 + 20B 目录项 + 4 字节对齐容器、零拷贝 typed array 视图、`buildStringsSection`/`decodeStringPool` UTF-16 字符串池）、`slots.mjs`（`applySlotOps`、`mergeDirtyRanges` 等槽位操作）、`lk2-patch.mjs`（`patchNodeIds` 等 5B 非最短 LEB128 槽原位补丁） | 已有 32 项单测全绿；**运行时代码严禁引入 `node:` 内置模块导入**（不得 `import ... from 'node:fs'` 等），**不得依赖 wx 原生 `TextEncoder`**（用 `bytes.mjs` 自带编码）；区段号遵守 `02` §8.4 冻结表与 ADR-019 |
| `src/runtime/` | M20 | 保留态运行时核心 7 模块：`templates.mjs`、`instances.mjs`（SoA 实例存储）、`dirty.mjs`（`LAYOUT`/`GEOM`/`FIELD` 三通道脏队列）、`geometry.mjs`（G0 相对盒平移）、`slots-update.mjs`（`updateTextSlot` 定宽 L1 等槽更新）、`fallback.mjs`（L1/L2/L3 三级回退与 1s >5 次 L3 熔断）、`metrics.mjs` | 纯数据/逻辑模块，同样**禁止 `node:` 导入**与运行期 DOM 预热；改动脏级语义、熔断阈值或 G0 边界必须补对应 `test/*.test.mjs` 单测 |
| `tools/m0/` | M15 + M32 | M0a 离线静态扫描器：`analyze.mjs`（入口，`npm run m0:template-scan` 即调用它）、`template-scanner.mjs`、`skeleton.mjs`、`css-deps.mjs`、`paths.mjs`（四级路径解析与标记文件校验）；产出 `reports/m0a/`（`m0a-results.json`、`M0A-REPORT.md`） | `analyze.mjs` 已实现落盘，**不是规划空文件**；它只做静态 AST/CSS 扫描，严禁改成启动浏览器扫描；默认写 `reports/m0a/` 会覆盖已提交报告，试验时请显式传 `--out out/...` |
| `tools/m0b/` | M19 | 原版游戏运行时 DOM 采样探针：`run-probe.mjs` + `lib/`（`probe-inject.mjs` 页面注入、`slots.mjs` 本机 slot 申请/释放、`static-server.mjs`、`playwright-resolver.mjs` 只读复用锁定 `typora-wt-audit` 的 playwright、`report.mjs`）；产出 `reports/m0b/` | 启动 Chrome 的浏览器工具：必须占主根 `.team/slots/` 1 个槽（§5.3），严禁在持 `chrome.lock` 计时窗内运行；`--out` 默认写 `reports/m0b/`，非正式重跑请改 `--out` 到 `out/` 避免污染已提交基线报告 |
| `tools/m1/` + `prototypes/batch/` | M21 | WebGL2 矢量实例批 A 原型与驱动脚本：`prototypes/batch/`（`app.mjs`、`instance-layout.mjs`、`instance-pool.mjs`、`param-table.mjs`、`clip-intern.mjs`、`shader-source.mjs`、`scene-spec.mjs`、`fixture.html`/`fixture.css` 等）与 `tools/m1/run-batch-prototype.mjs`；报告在 `reports/m1/` | 这是**原型验证代码**，不代表完整 M1 达标；`prototypes/batch/` 内浏览器侧模块同样不得 import `node:`；`run-batch-prototype.mjs` 占本机 slot，运行前确认 `.team/chrome.lock` 不存在 |
| `reports/m0a/`、`reports/m0b/`、`reports/m1/` | M15/M32、M19、M21 | 已落盘的实测报告与原始 JSON，是看板 `audit-lab` `tools/refresh.mjs` 的收集输入 | **报告与 JSON 是证据留档**：只读引用或经正式重跑工具生成，绝不手改 JSON 里的实测数字、绝不手工「修像素」；读取与比较文本统一先做 LF 规范化（见 §2B） |
| `compiler/`、`bridge/`、`benchmarks/`、`src/adapters/` 等 | 规划/并行任务 | `01` §4 冻结的目录职责；部分同名能力正由并行任务以 `src/` 或 `tools/` 下模块推进 | 未在仓库实际落盘的目录不要写成「已建」；并行任务文件归属以各自 mission `Scope` 为准，绝不越界代写 |

#### 2A.1 MS1 已合入模块与 Rust crate 速查（早期基点 `58613f0`；现核对基点 `tower-base-20261224 = 142a554`，M71/M73/M74/M75 均已合入）

| 范围 | 核对状态与模块清单 | 协作禁区 / 入口提示 |
|---|---|---|
| `src/`（**26 个目录全部已合入**） | `contracts`(M61)、`ir`(M14)、`ir-loader`(M27)、`package-validator`(M67)、`runtime`(M20)、`lk2`(M22)、`lk2-pool`(M69)、`layout-l2`(M48)、`layout-scheduler`(M28)、`field-mapper`(M49)、`text-l1`(M26)、`text-pack`(M53)、`font-shaper-rs`(M72)、`transition`(M52)、`reconcile`(M24)、`reconcile-ir`(M63)、`dom-bridge`(M36)、`event-geometry`(M54)、`scroll-controller`(M60)、`template-matcher`(M64)、`viewport-env`(M59)、`render-plan`(M25)、`scene-assembler`(M62)、`gpu-uploader`(M65)、`perf-gate`(M68)、`fallback-policy`(M55) | 全部 `.mjs` 实测 **0 个 `node:` 导入**、无 `TextEncoder` 强依赖；新增/改动运行模块同样禁止 `node:*` 导入。跨模块脏级别（M20 位掩码 vs M28 等级）统一经 `src/contracts` 转换；L2 当前 `src/layout-l2` 面向 LK2 会话，接自有内核走 `kernel/session.mjs` 适配 |
| `tools/`（**17 个目录已合入**：早期 16 个 + M73 `ms1`） | `m0`(M15/M32)、`m0b`(M19)、`m1`(M21)、`harness`(M23)、`compiler`(M37)、`bench-baseline`(M34)、`mountir`(M35)、`repro`(M29/M33)、`pixel-gates`(M47)、`golden-compare`(M57)、`state-baker`(M50)、`lk2-baker`(M51 LK2 预烘)、`font-baker`(M56 `.fbm1` 预烘)、`text-batch`(M58)、`aot-bundler`(M70)、`css-state-compiler`(M66)、`ms1`(M73 六道闸验收) | `tools/` 只在 Node/离线环境用，绝不进运行包（INV-18）；默认写 `reports/` 的工具试跑一律传 `--out out/...` 避免覆盖已提交报告；改 `reports/` 下正式报告只能用正式生成脚本重跑，绝不手改 JSON 数字 |
| 自有 Rust crate 与绑定（ADR-021，**两个均已合入主干**） | **M72 已合入**（merge `d359d8e`）：`crates/audit-font-shaper/`（`dist/audit_font_shaper.wasm` **105,858 B**）+ `src/font-shaper-rs/index.mjs`（`loadFontShaper`）。**M71 已合入主干**（merge **`142a554`**，分支最终提交 **`25fd181`** `25fd1810a130f9a548fd27fa8f40b7ba6347e21a`；早期 R1 快照 `bedb1c7` 已被 R1–R4 评审修复提交取代）：`crates/audit-layout-kernel/` + `kernel/session.mjs`，`dist/audit_layout_kernel.wasm` **677,514 B**（SHA-256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，0 import） | 严格按下方 **§2C Rust 自有 crate 纪律**执行；外部 `typora-wt-audit` 只作只读 oracle 对拍（`src/lk2/session.mjs` 加载基线 `layout_kernel.wasm`），运行期不强依赖外部 typora 路径 |
| 原型、夹具与报告（已合入） | `prototypes/{batch,mountir,pixel-gates,text-batch}`；`cases/baseline-divergences/`（M29 8 组夹具）；`reports/` 下 **14 个**已落盘报告目录（早期 13 个 `m0a`、`m0b`、`m1`、`compiled-ir`、`baseline`、`mountir`、`divergences`、`pixel-gates`、`golden-selftest`、`state-patches`、`lk2-prebake`、`font-bake`、`text-batch` + M73 新增 `ms1`） | M34 `reports/baseline` 结论为两次 `windowValid=false`（参考值不作基线）；M35 `reports/mountir` 为非独占参考窗且不接内核；M47 `reports/pixel-gates` 为无文本夹具双门通过（DPR2 `irOriginal` `irVsOld` FAIL）。均未代表完整 M1 硬门通过 |
| MS1 收口批次已合入项与正式六道闸 | **M71** merge `142a554`、**M73** merge `7cc4dcb`、**M74** merge `69c267d`、**M75** merge `61554b2` 均已合入 `tower-base-20261224`。正式六道闸报告已生成于 `reports/ms1/`：闸 1/2/3/6 `pass`（闸 3 `l2Mode=real-lk2`、闸 6 `unexpectedCount=0`），闸 4 `evidence-collected-with-scope-limits`，闸 5 `open-items-documented` | 六道闸是纯 Node 工程自检与证据汇总，**严禁写成 M1/M2 里程碑硬门全过**；六道闸结果只引用 `reports/ms1/MS1-AUDIT-REPORT.md` 与 `ms1-audit-results.json`；MS1 收口后全部 Agent 停下等用户审核 |

**改动上述代码/工具时的强制验证与工程纪律**：

1. **必须跑全量纯 Node 测试**：在 `audit/` 下执行 `npm test`（`node --test` 自动发现全部 `test/*.test.mjs`），确认 0 fail；不要只跑自己新增的那一个测试文件，也不要改 `package.json` 的 `scripts.test`。
2. **保持 LF 规范化**：Windows `core.autocrlf=true` 会把文本检出成 CRLF，造成字符串/哈希比对漂移。测试、报告读取与跨平台比较前统一执行 `text.replace(/\r\n?/g, '\n')`；新增/修改文本文件保持 LF 行尾，仓库以 `.gitattributes`（`* text=auto eol=lf`，M39 推进中）与代码内规范化双保险，绝不手工把 CRLF 写进 fixture 或报告。
3. **运行时与原型浏览器侧禁止 `node:` 导入**：`src/ir/`、`src/runtime/`、`prototypes/batch/` 中会被浏览器/wx 加载的模块只允许纯 JS/Web API；`node:fs`/`node:path`/`node:http` 只能出现在 `tools/`、`test/` 等 Node 侧脚本里。`src/` 也不依赖 `TextEncoder`（AIR1 内嵌字符串统一 UTF-16 码元池，LK2 用纯 JS UTF-8 编码）。
4. **禁止 `git add -f` 塞入产物**：`out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log` 已被 `.gitignore` 忽略，`target/` 已被各 crate `.gitignore` 忽略，不得用 `git add -f` 绕过忽略规则提交（`crates/*/dist/*.wasm` 是要求入库的正式产物，正常 `git add` 明确路径即可，不需要也不允许混加 `target/`）。

### 2B. 诚实口径红线提醒（写报告/文档/看板文案必读）

以下红线用于防止把「局部原型/采样结果/无效窗」误写为「里程碑已达标」，违者视为口径造假（MS1 核对时点已按主干最新事实更新）：

1. **draw 低、或单一合成夹具像素过门 ≠ M1 整体硬门达标**：M21 历史夹具每帧 GL draw **6**、`useProgram` 1、每帧 `bindFramebuffer`/uniform 0/0、稳态无脏 `bufferSubData` 0/0，K=200 整场景批均摊 JS **0.1060/0.1150ms**（含 instrumentation 非无插桩单槽 L1）。M21 当年按未涂白口径记录到 `maxDelta=186/166`；**M47 实测已查明**：基线 `oldPipeline` 自己对 Chrome 未涂白 `maxDelta` 也是 **215**（4×MSAA stencil 二值硬切 vs Skia 连续圆角 AA 的跨引擎固有差，官方 `vsChrome` 涂白强梯度边缘后 `paint=0/blob=0` PASS），对齐模板公式后的 **`irAlignedTemplate` 在无文本合成夹具上双 DPR 同时通过官方 `vsChrome`（`paint=0/blob=0/maxBoxDelta=0`）与内部 `irVsOld`（`delta>4=0/maxDelta=0`）且 draw=6 不变**。引用时**禁止**再把 M21 `maxDelta=186` 当成当前未解根因死扣，也**禁止**反过来说「M1 像素门/整体 M1 已达标」——M47 夹具**无文本（`ink`/`inkMass` = `notApplicable`）**，不含完整 `mountIR` 场景、GL 四档与 backdrop，M1 整体硬门仍未达标。
2. **M0b 运行时采样是 DOM 功能与写入形态采样，不是干净计时窗**：M19 的 `reports/m0b/`（clash 18/18、boxhead 15/15 PASS）不是持 `chrome.lock` 的 `windowValid=true` 计时窗。探针里 `innerHTML` 的 `changed` 是「与上一次写入字符串比较」而非真实 DOM 子树 diff（caveat 必须随数字一起引用）；L1/L2/L3 占比属【估算】分类。
3. **M34 已跑完两次正式窗但均 `windowValid=false`，四块切屏仍引历史 `eb90fb9` 正式参照**：历史四块切屏峰值 `frameMs` **97.5 / 48.6 / 72.0 / 34.2 ms**（`Lp` 47.9/25.9/39.65/22.25，`row.t` 115.7/72.7/86.95/53.35）测自 **`eb90fb9`（HFLUSH-1 off 臂，`windowValid=true`）**，早于 #254 backdrop 边缘修复（`0425afe`）。**M34 已合入报告（`reports/baseline/`）但两次正式持锁窗均 `windowValid=false`**（postWindow 探针最大偏差 50.6%/51.2% 超 ±25%，锁外 CPU post/pre 0.9636/1.3069，Attempt-1 负载 74.64%>60%）。因此 `c8b2f04` 正式 `windowValid=true` 账本**仍未产出**：引用 `97.5` 等必须写「历史 `eb90fb9` 参照」；引用 M34 Attempt-2 参考中位 `76.85/54.5/29.65/31.25ms` 必须紧邻写「**M34 `windowValid=false` 无效窗参考值，不作硬门或基线证据**」（且 M34 真实鼠标 `pointerUpSyncMs` 计入 `row.t` 不计入峰值 `frameMs`，裸跑 `layoutMs` 含 K 非 `Lp`，不可与历史直接做 A/B 对比）。`26.1fps`（`preChromeCount=16`）脏窗数字严禁引用为基线。
4. **模块「已合入」只以当前 git tree + `git log` 判定；MS1 收口批次已全部合入主干**：早期 M22～M39 的「开发中/评审中」名单与 M72 均已合入，`src/` 共 **26 个模块目录**全部合入；MS1 收口批次 **M71**（merge `142a554`，分支最终提交 `25fd181`）、**M73**（merge `7cc4dcb`）、**M74**（merge `69c267d`）、**M75**（merge `61554b2`）现已**全部合入** `tower-base-20261224`（M74 撰写时点 `58613f0` 曾把 M71/M73 记为待合入，属过期快照）。M71 主干 wasm 为 **677,514 B**（sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`，不再是旧 R1 分支 `672,211 B` / `bedb1c7`），`cargo test --offline` **45/45**，`test/ms1` **10 pass / 0 fail / 0 skip**。引用「已合入 / 未合入」前仍必须用 `git log -- <path>` 与 `ls` 实测。
5. **MS1 六道闸与 `mountIR` 结论以真实落盘报告为准，且严禁把六道闸 pass 当 M1/M2 硬门全过**：M37 `tools/compiler` 与 M27 `src/ir-loader` 均已合入、45/45 模板装载互测通过，区段契约遵守 `02` §8.4 + ADR-019；但 M37 初始 `reports/compiled-ir` 产物槽偏移仍是 `synthetic-layout-v1` 合成值、`SEC_DRAW_PLAN`/`statePatch` 为 0 记录（不得写成可直接渲染真组件像素）。M35 `prototypes/mountir` 已合入但属**腾讯云非独占参考窗**且**不实例化布局内核 wasm**（DPR1 `syncMs` 中位 23.7ms 波动跨 20ms），不能当 M1 正式冷挂载/L2 达标。MS1 六道闸正式报告**已生成**于 `reports/ms1/MS1-AUDIT-REPORT.md`（与 `ms1-audit-results.json`）：闸 1 `pass`、闸 2 `pass`（M71+M72 均在，8 个测试文件 33 pass / 0 fail / 0 skipped）、闸 3 `pass`（`l2Mode=real-lk2`，指真实外部 LK2 wasm + M48 bridge，自有内核在闸 2 与 `rust-kernel-integration` 对拍；GL 为 mock）、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`（M34 两次 `windowValid=false`、M1 冷挂载/GL 四档/文字 `ink` 等硬门未达标或未测、M47 DPR2 `irOriginal.irVsOld` `delta>4=24331` 未达标、待正式浏览器窗清单 7 项）、闸 6 `pass`（`unexpectedCount=0`）；M57 另附带发现基线 `conformance-typora` 传无 `textRects` runtime 表致 `ink` 恒 0 的边界。**尚未跑正式 Chrome 浏览器窗组装像素/计时门，六道闸通过绝不等于 M1/M2 里程碑硬门通过。**
6. **M33 / M57 证据口径边界**：M33（`reports/divergences/`）证实的是 **typora 基线偏离 Chrome 原生规范**（Chrome 原生页内 93/93 过，typora 页内 confirmed 52 条、外部同口径探针 confirmed 31 条、另 2 条 `diagnosticsOnly`；A2/A8 页内两侧过但外部探针确认）——audit 桥以 Chrome 为 Oracle 规避这些缺陷，不能把「基线 bug 确认数」写成「audit 行为门通过」。M57 另证实官方 `conformance-typora.mjs` 传无 `textRects` 的 runtime 表会让 `ink`（`shiftWorst`）恒为 0：今后引用任何 `ink=0` 前必须确认比较输入表的 `textRects` 非空（audit `evaluateGolden` 默认 `mode:'golden'` 用黄金表 `textRects`）。
7. **MS1 里程碑停点纪律（用户拍板方案 A）**：MS1 前在途任务合入 + M73 六道闸验收报告落盘 + M74 文档 ADR 同步合入后，**全部开发 Agent 停止开发等待用户审核**；下一阶段方向（自有内核接入 `mountIR` 闭环、干净窗 `windowValid=true` 方法改进、M2 opt-in 真游戏接入、文字光栅与 L1 字体度量统一）未经用户拍板不得擅自开工。

### 2C. Rust 自有 crate 目录与提交纪律（ADR-021，硬约束）

用户在 MS1 阶段明确拍板：「**audit 是独立的工程，typora 的 Rust 能复用的应移植过来，不够完美的结合 audit 理念重写**」，正式记入 `docs/DECISIONS.md` ADR-021（取代 ADR-002 中「不移植 Rust、仅外部引用 `layout_kernel.wasm`」的约定；外部基线仓库只读不改与 commit/wasm sha256 对拍锚定继续有效）。

**目录结构说明**：

| 目录 | 定位与内容 | 状态 |
|---|---|---|
| `audit/crates/audit-layout-kernel/` | **自有布局内核 crate**：从锁定基线 `c8b2f04` 移植 `src/layout/*.rs`（`block`/`flex`/`grid`/`inline`/`table`/`multicol`/`positioning`/`intrinsic`/`text`/`box_model`/`cache`/`compiled_style`/`engine`/`mod`）、`src/style.rs`、`src/input.rs` 与编译必需的 `src/v2_template.rs`；**不编译 `v2.rs`**（`lib.rs` 不挂 `mod v2`，强制 `TemplateMode::Off`）；自写 `src/audit_abi.rs` 提供持久共享缓冲（`audit_input_*`/`audit_style_*`/`audit_aux_*` + `ensure_capacity`）、`style_id` 样式池（64B 节点记录增量只带 `style_id` 不重传样式）、`audit_step` 直写 stride=12 共享 `Float32Array` SoA（无 LKO2 解码）与 `audit_session_free` 显式释放会话；**增量原地执行 + 出错置 `awaiting_full` 隔离 + Full 整树重建保证对外原子性且保留跨帧 `subtree_cache`，非 `IS_NEW` 未知节点（含 `REMOVE`）返回 2**；产物为 `dist/audit_layout_kernel.wasm`（**677,514 B**，sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`） | **已合入主干**（M71，merge `142a554`，分支最终提交 `25fd181`；早期 `bedb1c7` 为 R1 快照） |
| `audit/kernel/session.mjs` | 布局内核的 browser-safe JS 绑定（随 M71，**已合入主干**）：`createAuditKernelSession` / `createAuditKernelSessionSync`，封装 `treeKey ↔ session_id`、外部节点 key ↔ `u32 node_id`（`<2^24`，`nodeKeys` 映射回原始引用）、样式签名 ↔ `style_id` 注册；每次写输入用最新 `memory.buffer` 新建视图；`mountTree`/`updateDelta`/`dispose`（调 `audit_session_free`），**对 status 1（RESYNC）与 status 2（PROTOCOL_ERROR）默认各自动 Full 自愈 1 次（`options.autoResync=false` 可关）**，同批多 op 与 `invalidate` 合并 `_meta` 并以批次前快照 `committed` 比较 `changed`；仅 import 同仓纯 JS `../src/lk2/frame.mjs` 编码函数，**零 `node:` 导入** | **已合入主干**（随 M71 merge `142a554`） |
| `audit/crates/audit-font-shaper/` | **自有字体度量整形 crate**：基于 `ttf-parser`（`0.25`）直接解析字体二进制（TTF/TTC 带 `faceIndex`），持久 `thread_local` `Vec` 输入/输出缓冲（零 `from_raw_parts`），GPOS `kern` feature 优先 + `kern` 表回退，导出 `fs_*` C ABI 与精确错误码；产物为 `dist/audit_font_shaper.wasm`（105,858 B）。配套 JS 加载器在 **`src/font-shaper-rs/index.mjs`**（`loadFontShaper`/`FontShaper`，输出 `buildTextBundleAdvances` 并对接 `AdvanceCache`/`runtime.advanceProvider`） | **已合入主干**（M72，merge `d359d8e`） |

**提交与构建纪律（每条都是合并门禁级红线）**：

1. **`target/` 永不入库**：每个 crate 自带独立空 `[workspace]`（不修改、不新建根仓 `Cargo.toml`）和自己的 `.gitignore`（含 `/target`）。`cargo test` / `cargo build` 后产生的 `crates/**/target/` 绝不提交；若临时验证想完全不留 `target/` 目录，把环境变量 `CARGO_TARGET_DIR` 指到系统临时目录并在跑完删除。提交前必须 `git status --short` 与 `git diff --cached --name-only` 检查零 `target/` 文件混入，**严禁 `git add -f`**。
2. **不提交字体二进制文件**：`.ttf` / `.ttc` / `.otf` / `.woff` / `.woff2` 等字体二进制**永不入库**（版权边界 H7 与包体纪律）。测试夹具一律用代码纯字节构造最小合法 TTF（`crates/audit-font-shaper/src/fixture.rs` 与 `test/font-shaper-rs/fixture.mjs` 模式），真实字体测试只读系统已知字体路径（不存在时按规则回退候选或 `t.skip`），绝不把系统字体拷进仓库或 fixture。
3. **每改 Rust 源码必须重新编译并提交 `dist/` 下的 wasm 保持一致**：`dist/*.wasm` **提交入库**是为了让任何人 clone 后不装 Rust 直接 `npm test`；因此只要改了 crate 内任何 `.rs` 或 `Cargo.toml`/`Cargo.lock`，就必须执行 `cargo build --release --target wasm32-unknown-unknown --manifest-path crates/<crate>/Cargo.toml`，把 `crates/<crate>/target/wasm32-unknown-unknown/release/<crate_underscored>.wasm` 拷回 `crates/<crate>/dist/` 覆盖，跑过 `cargo test` 与对应 `node --test test/<...>` 后**将源码与 `dist/*.wasm` 放在同一个明确 pathspec 提交里一起提交**。只交 `.rs` 不交新 `dist/` 一律视为交付不完整。
4. **移植文件保留 PolyForm 出处注释，不改算法语义凑像素**：所有从 typora `c8b2f04` 移植的 `.rs` 文件首行必须保留 `// Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)`（许可证与主仓一致（PolyForm Noncommercial 1.0.0），仓库已公开开源；`Cargo.toml` `license` 与 `LICENSE` 均对齐主仓 `lowpoly-game` `LICENSE`）；上游算法 bugfix 同步必须显式 diff 移植并重跑基线 oracle 对拍，严禁手改 block/flex/grid 布局公式去凑像素差异。允许的机械改线仅限切断未移植模块依赖（如 M71 把 `compiled_style.rs` 两处 `crate::v2::WASM_BODY9_FAST` 改指同值 `crate::layout::WASM_BODY9_FAST`）。
5. **内存安全与 JS 侧纪律**：自有 Rust ABI **禁止 `Vec::from_raw_parts` 接管/释放共享输入指针**（只能用 `ptr::copy_nonoverlapping` 或下标读写持久 `Vec`）；JS 侧每次 `ensure_capacity` 后必须基于最新 `memory.buffer` 新建 `Uint8Array`/`Float32Array` 视图（防 `memory.grow` detach），不得缓存跨扩容的旧视图；`kernel/session.mjs` 与 `src/font-shaper-rs/` 保持纯 ESM、零 `node:` 导入、无 `eval(`/`new Function`、纯 LF。

## 3. 外部目录与根仓纪律（零触碰清单）

以下目录/文件对所有 audit agent **一律只读，严禁修改、checkout、reset、格式化或写入产物**：

- `games/**`（9 款游戏与 `switch-lab` 的源码、`site/`、`package.json`、`lowpoly.json`、git submodule HEAD）：**不改一行游戏源码**，包括不能以「优化皇战背景 Three 循环」为由直接改游戏仓（根 A 边界：需用户单独明确授权走游戏子仓独立 PR，见 `00` H1）。不得把 `games/boxhead/Boxhead_2Play.swf`、`games/*/decompiled/` 等反编译/原作研究资料复制进 `audit/` 或推上 GitHub。
- `audit-lab/**` 与主检出的 `D:\Projects2027\lowpoly-game\audit`（内层独立 `.git`）：Tower worker 在 worktree 内只写自己 mission `Scope` 列出的路径；`audit-lab` 虽在外层 `tower-base-20261224` 也按普通目录文件（mode `100644`/`100755`）跟踪，但它对应**独立公开仓 `Fzcpp/audit-lab`**（ADR-022 起为 GitHub 公开开源仓 public，并已按用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`）的镜像源，非 `audit-lab` scope 任务绝不修改；主检出 `D:\Projects2027\lowpoly-game\audit` 的内层 `.git` 只由 Chief 同步维护，worker 绝不进去 commit/push（见 ADR-016/022）。
- 所有 typora 工作树：锁定的 `D:/Projects2027/lowpoly-game/typora-wt-audit`、根仓 `typora/`，以及 `typora-wt-layout`、`typora-wt-render`、`typora-wt-verify`、`typora-perf` 等其他 agent 的 typora 工作树。连在 `typora-wt-audit` 里运行 `npm test` 以外的生成命令（如 `runtime-layout` 默认写 `out/runtime`、`conformance-typora` 写 `verify-output/`）都不允许——audit 需要的临时 bundle、emit 表、报告一律输出到 `audit/out/` 或 `audit/verify-output/`。
- 根仓非 `audit/` 范围的一切内容：`AGENTS.md`、`docs/**`、`.gitignore`、`.gitmodules`、`.github/**`、`scripts/**`、`hub/**`、`package.json`、任何 gitlink（不 bump `typora` 或 `games/*` gitlink，不用 `git add -u`）。Tower 模式下 `audit/**` 在本地 `tower-base-20261224` 上只是**普通目录文件**（git mode `100644`，严禁 `160000` gitlink），`audit/` 引擎本体不进根仓 `main`/`origin/main`、不挂 `audit` gitlink、不触发 Pages CI（`00` H8、ADR-003）；`audit-lab` 经用户明确点名以 `games/audit-lab` 子模块接入根仓 `main`（ADR-022，仅 Chief 根仓发布步骤操作，worker 不在 Tower 分支加 gitlink）。
- `.team/**` 下的看板/任务/报告文件（`board.md`、`sprint.md`、`work/**`）默认只读（除非任务明确指派你写其中某报告路径）；**绝不触碰 `.team/chrome.lock` 和 `.team/slots/` 中属于他人的文件**（具体锁规则见 §5）。
- `.tower/**`（含 `.tower/comms/` 下 `state.json`、`missions/`、`inbox/` 等）：**绝不手工创建、编辑、删除或改名**任何协议文件，所有协议操作只能通过 `TowerExec` 工具调用 `tower.*` API。也不要读取其他 agent worktree 里的未提交改动并直接复制进自己的提交。
- `minigame-1`（`C:\Users\ScottMeyers\WeChatProjects\minigame-1`）等微信正式工程默认只读，未经用户明确指令不得同步或清理；微信开发者工具 `project_import` 会污染项目列表的规则见根仓 `docs/ARCHITECTURE-AND-VISION.md:254`。

## 4. 安全与凭证纪律

- 禁止读取、打印、回显、复制或以任何形式把任何 token / PAT / 密钥明文写入代码、文档、`.env`、配置、日志、截图或对话输出。
- 若任务确需调用 GitHub API（通常只有 Chief 在发布节点做；普通 audit worker 不推远端），仅从环境变量 `process.env.GITHUB_TOKEN || process.env.GH_TOKEN` 读取使用，验证身份只调 `GET /user` 且只输出 `login`，不在命令行参数或 URL 中拼明文 token（用临时 `http.extraheader` 环境变量注入方式见根 `AGENTS.md`）。
- 遵守 PolyForm Noncommercial 1.0.0 与公开发布纪律：GitHub 仓 Fzcpp/audit 与 Fzcpp/audit-lab 已按用户拍板公开（ADR-022）；package.json 保持 private: true 仅防误发 npm，不公开发布 npm 包、不为本仓单独开 Pages；严禁密码/私钥/token 入库。许可证与主仓 lowpoly-game 的 LICENSE 正文完全一致；不默认捆绑来源/许可证不明的字体文件（ADR-004）。
- **远端查询与推送纪律**：公开仓同样统一走带 token 的 API 与临时 extraheader，避免触发 Windows 凭据弹窗与凭据混乱（并非公开仓不带 token 不可读，而是防止凭据管理器误用本机其他凭据或弹窗卡住非交互会话）。远端状态查询一律走带 `Authorization: Bearer $GITHUB_TOKEN` 与 `User-Agent` 的 GitHub API（如 `GET /repos/Fzcpp/audit/commits/main`、`GET /repos/Fzcpp/audit-lab/commits/main`）；避免裸跑不带认证的 `git ls-remote` 或 `git fetch`。Chief 执行推送时用临时 `http.extraheader` 注入 token，并带 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 禁止交互式凭据提示，绝不把 token 拼进 remote URL。

## 5. Chrome 锁、并发槽与资源纪律

### 5.1 分阶段执行权限

- **纯文档 / 纯静态任务（含本次全批文档刷新）**：任务单声明「纯文档任务」时，禁止启动 Chrome、Playwright、任何浏览器或微信模拟器（含在 `audit-tencent` 上远程启动）；禁止 `npm install`；禁止联网。只允许纯 Node 脚本、纯 Node `npm test` 和只读 `git`/`rg` 查询。日常本地开发也不要在 `audit/` 执行 `npm install`——`audit` 自身零外部依赖，浏览器工具只读复用锁定 `typora-wt-audit` 已装好的 `playwright`（见 `tools/m0b/lib/playwright-resolver.mjs`）。
- **经任务单明确授权浏览器门之后**（M0b 采样、M1 原型对拍、M34 干净窗基线等均须任务单明确授权）：也必须严格按下列锁/槽规则执行，不得因「只是冒烟一下」「只开 5 秒」绕过。

### 5.2 锁与槽的位置（Tower worktree 特别注意）

锁与槽文件位于**主工作树根目录**的 `.team/` 下（即 `<主工作树根>/.team/chrome.lock` 与 `<主工作树根>/.team/slots/`），**不在你自己的 Tower worktree 的 `.team/` 下**（worktree 内通常根本没有 `.team` 目录）。用 ADR-002 的 `git rev-parse --path-format=absolute --git-common-dir` 取父目录得到主工作树根再定位，不要把锁建在 worktree 本地导致互斥失效。

### 5.3 三类任务规则（依据 `.team/README.md:66-87` 与 HANDOVER `03`/`06`）

| 任务类别 | 是否占锁/槽 | 规则 |
|---|---|---|
| 轻量 `npm test`（纯 Node） | 不占锁不占槽 | 任何 agent 随时可单次运行；不要循环或并发跑多个 `npm test`；持 `chrome.lock` 的其他计时任务在跑时也能跑单次轻量 `npm test`，但你自己不要在持锁计时窗内额外跑重任务 |
| 确定性浏览器门（像素、盒、DOM 对拍、conformance 等） | 占 **1 个** slot，不占 `chrome.lock` | 启动前先确认主根 `.team/chrome.lock` 不存在；在 `.team/slots/` 下建自己唯一的槽文件（内容写 `owner/task/start`），确认目录内活跃槽文件总数 **≤2** 且同一执行者只占 **1** 个；已满或存在 `chrome.lock` 则等待。运行中若出现 `chrome.lock`，不新启动子任务，已在跑的允许自然结束后立即释放槽。浏览器路径通过环境变量 `CHROME` 指定本机 Chrome |
| 正式计时 / 性能 A/B 门 | 独占持 **`chrome.lock`** | 建锁前严格排空循环等待：主根 `.team/slots/` 活跃非计时槽 = 0、OS 中 `chrome.exe` 进程数 = 0、`.team/chrome.lock` 不存在（参考 `HANDOVER-2026-12-24/03:15-16,51-58`）。原子创建 `chrome.lock` 并写 `owner=...; task=...; start=...; quiet=1`。持锁期间不启动任何 slot/微信模拟器刷新/重 Node 任务、不并发跑 `npm test`、写文档/分析报告不得持锁（或先在锁外写好、锁内只跑测试脚本） |

### 5.4 Windows 释放与防残留红线（`HANDOVER-2026-12-24/06:7-16`）

- **严禁 `Remove-Item`** 删除锁文件或槽文件（宿主策略拦截报 `PTC_PERMISSION_DENIED`）：释放 `chrome.lock` 或 slot 一律用 `Rename-Item`（或 Node `fs.renameSync`）改名为 `chrome.lock.released-<时间戳>` / `released-<原名>-<时间戳>.lock`，并在 `finally` 中执行（核对锁内容确属本任务后再改名，绝不把别人的锁改名释放）。
- 超时或异常中断后，先检查自己启动的 Chrome/Node 进程是否退出；陈旧锁（>45 分钟且无对应进程）只能由 Chief 清理，普通 agent 不删别人的锁。
- 正式计时 `windowValid=true` 必须同时满足并写入报告原始元数据：建锁前 `preSlotsBeforeLock=0`、`preChromeCount=0`、跑完 `postChromeCount=0`、`lockCreatedByWrapper=true`、`lockHeldThroughout=true`（或 `lockHeldThroughoutOuterRun=true`）、`lockReleased=true`（锁已释放且释放后文件不存在 `lockExistsAfterRelease=false`）、`scriptExitCode=0`、运行期 `foreignChromeMax=0`、context 无泄漏、`pageErrors` 符合门要求，以及锁内 pre/post 宿主探针漂移在协议门内（如 ±25% 探针门、loadAvg <60%，具体见 `06`）。**任何一项不满足则本次 A/B 作废重跑，禁止拿脏窗数字下切默认结论**（26.1fps 教训：`preChromeCount=16`）。
- 临时 worktree 清理先摘 `node_modules` junction（`fs.unlinkSync(junctionPath)` 只摘链接不删目标），再 `git worktree remove --force`，最后 `git worktree prune`；永不删除任何备份目录（`06:12-14`）。

## 5A. 腾讯云 Linux 执行机（audit-tencent）使用规范

### 5A.1 连接方式与环境事实

- **免密 SSH 别名**：本机 `~/.ssh/config` 已配置别名 `audit-tencent`（`HostName 192.144.189.93`、`User ubuntu`、`IdentityFile ~/.ssh/audit_tencent_ed25519`、`IdentitiesOnly yes`），直接执行 `ssh audit-tencent` 即可免密登录，不需要也不允许在命令中传递登录密码。
- **系统与资源**：Ubuntu 24.04 LTS（24.04.4 LTS），4 vCPU、7.5GiB 内存（按 4 核 8G 预算控制负载）。
- **Node 与 Playwright 位置**：Node 22.14.0 安装在 `/usr/local`（可执行文件 `/usr/local/bin/node`）；服务器上同时可能存在系统包自带的 Node，执行前先用 `/usr/local/bin/node -v` 或确认 PATH 核对版本。Playwright/Chromium 工具安装在 `/opt/audit-runner-tools`（运行浏览器脚本时按任务说明引用该目录下的依赖与浏览器，不要默认全局已装）。
- **Playwright 与 Chromium 已验证路径（已就绪可用）**：远端 Node 模块解析目录为 **`/opt/audit-runner-tools/node_modules`**（Playwright **1.55.0**，包入口 `/opt/audit-runner-tools/node_modules/playwright`，可用 `NODE_PATH=/opt/audit-runner-tools/node_modules` 或 `createRequire` 指向该目录解析），Chromium **140** 二进制通过环境变量 **`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`** 解析（已实测可启动并正常渲染中文）；运行浏览器脚本时必须带上 `PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright` 并引用上述 `node_modules` 下的 playwright，不要默认全局已装或临时联网下载浏览器。机器另有 165GB 磁盘、npm 10.9.2，`sudo -n` 免密可用（仅按 Chief 授权的系统维护使用，受 §5A.4–5A.5 约束）。
- **Linux 实测记录**：已在远端对独立检出的 `audit` 跑通纯 Node `npm test` 全绿（无外部 `games/`/`typora` 兄弟目录时按设计 skip 5 项：如早期独立 clone 60 pass / 0 fail / 5 skip、合并 M20 后 98 pass / 0 fail / 5 skip，具体 pass 数随当时合入测试集变化，引用时注明对应 commit）；M30 看板 UI 在远端 Chromium 实测 22/22 检查通过。

### 5A.2 凭据红线

- **密码凭据禁止写入本文件或任何仓库文件**：服务器明文密码从未入库，今后也绝不入库；代码、文档、`.env`、测试夹具、提交信息、日志、截图与对话输出中都不得出现该密码。
- **只可使用本机私钥 / SSH 别名**：登录与远程执行一律走 `ssh audit-tencent` 及对应专用私钥 `~/.ssh/audit_tencent_ed25519`；禁止用密码自动填充方式登录，禁止读取或复制私钥正文到仓库、远端目录或输出中。私钥缺失或免密失效时报 Chief 处理，不自行改回密码认证。

### 5A.3 适用用途与授权边界

- **Linux 全量 `npm test` 跨平台 / LF 校验**：验证测试与脚本在 Linux 路径分隔符、大小写敏感文件系统及 LF 换行下的表现。
- **固定 Linux Chrome 像素与盒对拍**：使用 `/opt/audit-runner-tools` 中固定版本的 Playwright Chromium 做像素与盒对拍，减少 Windows 本机 Chrome 版本/字体环境波动；报告必须写明 OS、Chrome/Chromium 版本与运行环境，容差仍严格执行 §6（不得借换平台放宽 `inkMassMax`、盒容差等硬门）。
- **自有 Rust crate wasm 编译 / 重编一致性验证（ADR-021）**：在 Linux 环境用 `wasm32-unknown-unknown` target 编译 `crates/audit-font-shaper` 与（合入后）`crates/audit-layout-kernel`（构建目录限 `~/audit-work/<任务>/` 下快照内或指定临时 `CARGO_TARGET_DIR`，跑完清理），对照重编产物与仓库提交的 `crates/*/dist/*.wasm` 的一致性（哈希或导出行为）；外部只读参照 `layout_kernel.wasm` 不重编不修改。
- **与 Windows 对照的环境无关性判定**：同一 commit / 快照在 Linux 与 Windows 双端跑同一组门，区分代码逻辑缺陷与平台、换行、字体差异。
- **授权边界**：§5.1 的分阶段浏览器权限同样适用于远端——任务单未明确授权浏览器门时，在 `audit-tencent` 上只跑纯 Node 测试与编译校验，不擅自启动 Playwright/Chromium。
- **远端浏览器门与本机锁/槽隔离**：远端 `audit-tencent` 上的浏览器门在服务器本地独立执行，**不占本机主根 `.team/slots/` 槽位、不占用本机 Chrome 计时资源**；禁止在本机 `.team/` 下创建、改名或释放任何冒充远端运行的 `chrome.lock` 或槽文件（也不得在远端目录造无效的本机锁文件）；若同一任务需在本机同时跑 Chrome 对拍，本机部分仍严格按 §5.2–5.4 申请 slot / `chrome.lock`。

### 5A.4 共享资源与操作纪律

- **共享执行资源定位**：服务器属于全项目共享执行资源，不属任何单一 agent 独占，也不是生产部署机。
- **工作目录隔离与清理**：所有代码检出、构建输出与临时文件一律放在 `~/audit-work/` 下按任务命名的专用子目录（如 `~/audit-work/<任务名>/`），不得散落在家目录根、`/tmp` 根或 `/opt/audit-runner-tools` 内；不在服务器上无限堆积旧检出与产物，任务结束后删除本任务不再需要的快照、构建产物与临时凭据，并确认无本任务遗留进程。`/opt/audit-runner-tools` 由 Chief 统一维护，普通任务只读使用，不随意升级、重装或清空。
- **浏览器并发与进程收尾**：使用 Playwright / 浏览器时一次只开 **1 个 Chromium 实例**（4 核 8G 资源预算，不开多实例并行压测）；跑完在 `finally` 或退出清理逻辑中关闭 browser/context/page 以及临时静态服务器、HTTP 服务等子进程，结束后自查无残留 Chromium / 测试服务器进程。
- **不改系统与其他服务**：日常以 `ubuntu` 普通用户身份操作，不用 root 身份持久改系统（不擅自 `sudo` 改全局配置、系统服务、apt 源或环境变量）；不停止、重启或改动服务器上其他服务与他人的进程/目录。确需系统级变更时先报 Chief 审批。
- **Token 与仓库代码获取**：不在服务器上保存 token 明文（含 `.env`、脚本、shell 历史与 git 配置），不在 git remote URL 里嵌 token。需要把代码快照传到服务器时，优先在本地用 `git archive` 导出指定 commit 的工作快照（保留仓库内 LF 换行，且不含 `.git` 凭据与远端配置），再用 `scp` 传到 `~/audit-work/<任务名>/` 解压（同时避开远端访问 GitHub 主站偶发超时与凭据残留）；确需在线拉取时使用临时认证（如临时 `http.extraheader` 环境变量注入，不落 `.git/config`）或 deploy key，用完立即清理凭据文件与临时认证配置。服务器默认只跑验证、不执行 `git push`。

### 5A.5 网络特性与软件安装（已实测）

- `github.com` 主站网页 HTTPS **偶发超时**（网页访问与走主站的 HTTPS 克隆都可能卡住或超时），因此不要把服务器直接从 GitHub `git clone` 当作默认路径——优先按 §5A.4 从本地 `git archive` + `scp` 传快照。
- **已实测可达**：`api.github.com`、`registry.npmjs.org` / `registry.npmmirror.com`，以及 `nodejs.org` / npmmirror 二进制源。
- **npm 加速**：在服务器上安装 npm 依赖可使用 `npm ci --registry=https://registry.npmmirror.com`（或 `npm install --registry=https://registry.npmmirror.com`）加速；该镜像参数仅作为命令行临时参数使用，不为此在仓库内提交改写 registry 的配置文件。
- **apt/dpkg 串行铁律（已发生过的运维事故教训）**：**严禁同时运行两个 `apt`/`apt-get`/`dpkg` 进程**。曾因并发 dpkg 造成 dpkg 状态写入中断；任何系统包操作前必须确认前一个 apt/dpkg 进程已完全退出，若状态损坏须先串行执行 `sudo dpkg --configure -a` 修复后再继续，绝不在后台并行装包。

## 6. 测试、性能与像素门纪律

1. **每次交付必跑纯 Node 门**：在 `audit/` 下执行 `npm test`（等价 `node --test`）并确认 0 fail、0 非预期 skip。报告里写实际运行命令与 `pass`/`fail` 数，不要写「应该能过」。
2. **测试不依赖浏览器与外部绝对路径**：`test/*.test.mjs` 必须能在只有 `audit/` 源码的干净 clone（没有同级 `typora-wt-audit` 或 `games/`、没有 `node_modules`、未安装 Rust 工具链）下通过。自有 crate 的测试直接读取已提交入库的相对路径 `crates/<crate>/dist/*.wasm` 做 `WebAssembly.instantiate`（自包含测试永不 skip）；与外部基线 `layout_kernel.wasm` oracle 或 `games/` 对拍的集成测试可用 `process.env.AUDIT_TYPORA_ROOT` 或四级解析定位，缺外部目录时明确 `t.skip(...)` 并在总结中说明；但 smoke 与自有核心纯逻辑测试不得 skip 充数。
3. **golden 与像素门（不可让渡，`00` H2–H4）**：
   - golden/reference 只能来自原版 Chrome（官方 `tools/golden.mjs` / `tools/reference.mjs` 或等价的纯 Chrome 采集器）在**同一游戏源码**上生成；禁止手改像素、禁止拿 typora 或 audit 渲染图重生成 golden。
   - 对 Chrome 原版：`inkMassMax=0.15`（`tools/conformance-typora.mjs:44`）、`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`（`:40-42`）一律不放宽；盒容差 **≤0.5px**（比基线 conformance 的 `tolerance=3` 严，`conformance-typora.mjs:39,77`）。AA 残差如实报告，不拿 AA 当超容差借口。
   - **内部增强门** `delta>4=0` / `maxDelta≤2`（停稳）**只**用于 IR 新路径与旧管线同引擎两臂对拍；不得拿它去卡跨引擎字体 AA，也不得拿对 Chrome 的容差去放宽内部两臂回归门。
   - **DPR 策略**：默认 `maxRenderScale=2` / `maxPixels=2200000` 不妥协（`src/page/boot.js:140-156`），禁在门里注入 `dprCap` 或 `__typoraRenderScaleMax` 降分辨率；M1 必须 DPR=1 与 DPR=2 双测，报告回读实际 renderScale 与 backing store 像素（headless CDP 改 `deviceScaleFactor` 后须显式触发 resize，见 `docs/ARCHITECTURE-AND-VISION.md:150`）。
4. **双口径与防假绿**：
   - 同时报告峰值 `frameMs` 与点击→完整上屏总墙钟（附 `row.t` 与 `syncMs`），严禁把峰值帧耗时当点击总时延、严禁用分片后单帧指标冒称界面已完整呈现（`00` H6）。
   - 必须附 `tierCounts` 或等效分层证据，证明 M1/M2 达标时目标场景确实跑在 L1/L2 而不是偷偷回退 L3。
   - 真实 GL 计数用包装 context 统计 `drawArrays*`（`drawArrays`/`drawArraysInstanced`）/`useProgram`/`bindFramebuffer` 并**剔除 Three** 自身调用，报告归属判定方式。
   - 改 `compat` 级联/选择器复用代码时防陈旧 bundle 假绿：必须现打 fresh bundle 并核 sha256 与标记字符串（`00` §2.2）；不要用 `runtime-layout.mjs` 的原生 `getComputedStyle` 路径证明 audit 级联等价；注意 `__typoraLayoutTrace` 开启会改变 `rust-backend` 计时分支与 `kernelDetail` 分配（`src/layout/rust-backend.js:1910,2448`），arms 条件必须对称。
5. **对 `perf-cases` 的准确态度（基线 `c8b2f04` 现行代码已核）**：
   - **已修复，如实承认已修复**（#282/#283/#284 已合入基线【代码实证】）：`metrics-adapter.mjs:143-159` 已优先使用官方 `globalThis.__typoraMetrics` 并与 `lastFrame`/rAF 兜底对齐；`run.mjs:25` 支持 `--exclusive`，`:101` 建锁前排空等待；`perf-cases/lib/gate.mjs:187-197` 定义 `windowValid`，`:199-269` 的 `evaluateGate` 已包含负例假开关拒绝（`expectInvalid`）、非预期 invalid/`functionalOk===false` 拦截与 render-tooth / 非预期 render suspect 检查。不要再批评「v2 假开关无人管、render 负例不入门、没有 `__typoraMetrics` 对齐」这些已被 #282–#284 修掉的旧问题。
   - **仍存在、如实列为限制**：① `perf-cases/budgets.json` 中仅 1 条 `composed` 结构项 `confirmed: true`（`budgets.json:3` 注释明确说明），`engine.avg.runBuilds` 与 `raf.p95` 均 `confirmed: false`，而 `gate.mjs:203` 只评估 `confirmed === true` 预算——所以现成 `--gate` **尚不构成引擎性能硬门**；② `computeWindowValid`（`gate.mjs:187-196`）检查独占锁/进程数/context 计数等，但**不包含 `scriptExitCode=0`、宿主 pre/post 探针漂移与 loadAvg 条件**（调用点在锁释放后 `run.mjs:616-644`）；③ 其指标是 typora 口径（`runBuilds`/`collectMs`/`drawMs` 等），没有 audit 的实例 draw、槽补丁数、`tierCounts`。因此 audit 只复用其场景轨迹、`minTravelPx`、`assertState`、renderChecks 差分之差与 `--profile` 聚合思路（`run.mjs:294,313-327,627-629`），**metrics-adapter 与硬门预算由 audit 自己的 harness 重写**（详见 `06`）。

## 7. Git 本地提交规范（严禁 push）

1. **只提交自己 scope 的文件**：使用明确 pathspec，例如：
   ```bash
   git add audit/package.json audit/typora-baseline.json audit/.gitignore audit/test/smoke.test.mjs audit/README.md audit/AGENTS.md audit/docs/00-VISION-AND-BOUNDARIES.md audit/docs/01-ARCHITECTURE-OVERVIEW.md audit/docs/DECISIONS.md
   git commit -m "docs(audit): add charter, architecture overview, decisions and baseline smoke"
   ```
   **严禁** `git add -A`、`git add .`、`git commit -a`、`git commit -am`（会把别的 agent 未完成的改动、根仓已有脏状态或其他游戏 gitlink 卷进来）。
2. **提交前后核查**：
   - 提交前 `git status --short` 确认只列出你的 scope 文件（其他 worktree 文件不应出现在你 worktree 里，若出现非自己产生的改动，不要 stage、不要还原，报告 tower）。
   - 不提交 `out/`、`verify-output/`、`.cache/`、`node_modules/`、`*.log`、截图或测试生成的大 JSON；`.gitignore` 只忽略本地产物不忽略源码/docs。
   - 在 worktree 内确认 `git ls-files --stage audit`（对已跟踪项）mode 为 `100644` 普通文件，不是 `160000` gitlink；若发现 `audit/.git` 意外出现在你的 worktree（正常不应出现），不要 stage `audit` 目录，改为逐个文件显式 `git add audit/<file>` 并排查原因。
   - 提交后记录 `git rev-parse HEAD` 写入汇报。
3. **不 push、不开 PR**：不要 push 到 `origin`（`Fzcpp/lowpoly-game`）、不要建 GitHub PR、不要直接 push 到 `https://github.com/Fzcpp/audit.git`。本地提交完成后调用 `tower.complete({ report })`；Tower 独立评审后合并进本地 `tower-base-20261224`，由 Chief 统一镜像发布到公开开源仓 `Fzcpp/audit`（ADR-001/022）。`audit` 引擎发布不适用根仓 gitlink 规则（`audit` 无根仓 gitlink）；`audit-lab` 子模块 gitlink 规则仅适用于 Chief 按 ADR-022 在根仓发布分支执行 `games/audit-lab` 接入。

## 8. Tower 协作与汇报协议

所有协作协议流量只通过 `TowerExec` 工具执行 `tower.*` API，绝不手改 `.tower/comms/`：

- **任务进度维护**：开工与推进中用 `tower.mission({ id: "M<编号>", ... })` 维护状态/备注；**完工前必须把每一条 task 用 `task_done` 标记 done**（`task_done` 传单条任务文本的子串字符串，不是数组）。只有确实不适用时才用 `task_drop` 并给 `task_drop_reason` 明确理由——merge gate 会拦截 open tasks。worker 只能更新自己的 mission。
- **收件箱响应**：运行中收到新消息提醒或在步骤边界主动调用 `tower.inbox.list()` 查看；立即按消息要求调整工作，处理完用 `tower.inbox.ack({ message_ids: [...] })` 确认（ack 数组是 messageId 列表）。`tower.complete` 会在有未读消息时拒绝执行。
- **歧义升级不猜 scope**：若 mission、Context 与代码事实出现实质性冲突（例如统一数字与实测代码行为矛盾且无法按证据分层消解），或需要改动 scope 外文件才能完成任务，先 `tower.mission` 记录 blocker，并用 `tower.send({ to: "tower", subject: "clarify-request", body: "需要拍板的具体问题、已核代码证据与可选方案" })` 请求 tower 裁决；**不要直接向人类用户提问**，也不要擅自绕过 scope。
- **超 scope 发现用 `tower.finding`**：发现属于其他 owner 文件的 bug、文档过期数字或改进点，用 `tower.finding({ type, title, severity, summary, location, details, suggested_fix })` 登记（`suggested_fix` 必填），不要自己越界改。
- **完工标准动作顺序**：
  1. 跑完应跑的验证（当前阶段至少 `cd audit && npm test` 或 `node --test`）与 `git status --short` 白名单检查；
  2. 明确 pathspec 本地 commit；
  3. 调用 `tower.inbox.list()` 处理并 ack 所有未读消息，并用 `tower.mission({ id: "M<编号>" })`（不带 patch 字段）重读 mission 确认任务未被中途修改、所有 task 已 done；
  4. 调用 `tower.complete({ report })` 提交报告（在 `tower.complete` 之前不要再调用 `tower.mission` 把 status 改成别的终态，也不要手动发 `tower.send` 冒充完工）。`report` 必须包含：所建/所改文件清单、核实过的关键代码事实（附基线 `c8b2f04` `路径:行号`）、自检命令与实际输出摘要、提交 SHA，以及所有标记为待 M0/M1 实证的不确定点。
