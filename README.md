# audit

`audit` 是面向 `lowpoly-game` **9 款 Web 游戏**的新一代**纯 WebGL2、零 DOM 显示依赖**渲染/适配引擎。终态形态为**同一套引擎核心同时运行在微信小游戏分包合集与浏览器**（仅底层宿主接口适配层不同），以**原版 Chrome 运行同一游戏源码的真实结果**作为几何、像素与行为基准（Oracle）。终态架构愿景坚持**重 Rust 轻 JS**（ADR-030）：样式/级联、布局、shaping、render-plan、几何/裁剪/批数据准备等计算与状态内核收敛到 Rust→WebAssembly 持久核心（`.wasm.br` 优先），JS 只保留 WebGL2/GLSL、canvas 文字栅格、`wx.*`/DOM/事件/FS 桥与最小 VirtualDocument 宿主薄壳；新增计算逻辑默认 Rust crate + wasm。

> **当前阶段一句话（2026-12-30，as-of base `e415afee4049f9d4d10bab48379861694885ce62`，M246 文档同步；ADR-032 激进终态策略生效）**：`audit` 处于**终态重建加速收敛期**，工作政策为**架构优先（ADR-032，用户 2026-12-30 指令）**：终态迁移期**允许回归**（如实登记 backlog）、**逐任务定向测试与全量 `npm test` 延后到稳定化阶段**、**wall-clock/性能/计时阈值类测试（timer ceilings、microbenchmark 等）不修、不重跑、不阻塞**、**评审只阻塞架构偏离 / 数据完整性 / 内存安全 / ABI 契约四类**、**波次制每波最多 32 个并行 worker、每波收尾 commit+push**、默认 worker 模型 **UnseeFast DeepSeek V4.1 Flash 1214** + 视觉任务 **Unsee K3.2 Flash**；硬门数值与诚实红线不放宽，稳定化阶段恢复全部质量门（细则 [`docs/12`](docs/12-WORKFLOW-PR-FLOW.md) §10 / `DECISIONS.md` ADR-032）。**已合入（`e6e223f7..e415afee4` 共 21 merge + 29 非 merge 提交：M212–M241）**：style/font 零拷贝（M212/M213）、svg/anim/hit 生产适配（M214/M225/M226）、tools/wx 退役 standalone 加载器（M215/M223）、UST1 gridTracks canonical extension（M224）、Web 预烘焙默认 fail-closed 并删运行期 CSS 编译（M228）、layout 消费 UST1 side tables（M229）、arena handoff registry 与 `publish_batch`（M230/M241）、render abi-v2 filters/backdrop/text-shadow（M231）、wx/Web 切 ABI v2 `dist-v2`（M232/M233）、三轮 core 重编（M227/M234/M239）、style gridTracks + `env()` safe-area（M236）、v2 pins（M238）、文档同步（M216）；统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,655,589 B / 112 exports / 0 imports / ABI 1 / caps `0x7e`**（sha256 `580754ae…`）＋ `.br` **449,732 B**（`32deb9e8…`）；ABI v2 `dist-v2/audit_core.wasm` **2,197,205 B / 159 exports / 0 imports / ABI 2 / caps `0xffe`**（`2f8df939…`）＋ `.br` **558,910 B**（`3ade25dd…`），`abi-v2` feature 默认 off、Web/wx 运行默认已切 `dist-v2`；独立产物布局 1,015,999 B / 37、样式 674,783 B / 18、渲染 124,727 B / 46、字体 197,284 B / 18、`audit-ust1` 216,960 B / 14（仅 parity harness）、hit 62,473 B / 14、svg 272,233 B / 12、anim 439,021 B / 15，`crates/` 11 个 crate。**在途（未合入）**：M240 BoxExtras Wave C（pending review）、M242 layout abi-v3 consumer（active）、M243 render abi-v3 consumer（pending review）、M244 core rebuild with M236 style kernel（active）、M245 style abi-v3 producer（pending review）；survey M235/M237 台账已 merged。**M1/M2 正式 `windowValid=true` 硬门仍未通过（迁移期延后执行），L3/L4 未验**；终态路线图与延后测试/已知回归 backlog 见 [`docs/09`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k/§0.1i。

> **上一轮阶段一句话（as-of base `e6e223f7046bbb7ac16d58c109e559e8bb75ff78`，M216 文档同步；已被上方 as-of `e415afee4` 一句话 supersede，原文保留）**：`audit` 处于**终态重建加速收敛期**，工作政策为**架构优先（ADR-032，用户 2026-12-30 指令）**：终态迁移期**允许回归**（如实登记 backlog）、**逐任务定向测试与全量 `npm test` 延后到稳定化阶段**、**wall-clock/性能/计时阈值类测试（timer ceilings、microbenchmark 等）不修、不重跑、不阻塞**、**评审只阻塞架构偏离 / 数据完整性 / 内存安全 / ABI 契约四类**、**波次制每波最多 32 个并行 worker、每波收尾 commit+push**、默认 worker 模型 **UnseeFast DeepSeek V4.1 Flash 1214** + 视觉任务 **Unsee K3.2 Flash**；硬门数值与诚实红线不放宽，稳定化阶段恢复全部质量门（细则 [`docs/12`](docs/12-WORKFLOW-PR-FLOW.md) §10 / `DECISIONS.md` ADR-032）。**已合入（`820de50b..e6e223f7` 共 31 merge：M180–M211 + M209/M210 + M217）**：arena 四槽齐全（M180）、`__airMathLengths` 替换（M181）、style kernel UST1 v1 payload（M182）、Web boot/默认统一核心（M183）、BoxExtras Wave B（M184）、wx 单 core（M186）、删 JS arena/过渡件（M190/M191/M193）、布局 text-run authority（M192）、v1 core 重编（M195）、宿主默认对齐（M196–M198）、伪元素（M200）、hit/svg/anim 新 crate（M201–M203）、ABI v2 双 profile 工具（M204）与 abi-v2 扩面（M205/M206/M210）、UST1 gridTracks（M207）、wx 删 legacy ttf/CSS 文本回退（M208）、layout 零拷贝（M209）、ABI v2 链接与 `dist-v2`（M211）；统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,585,210 B / 112 exports / 0 imports / ABI 1 / caps `0x7e`**（sha256 `4a937cbc…c7a7`）＋ `.br` **433,649 B**（`5cc15a7c…8fe4`）；ABI v2 `dist-v2/audit_core.wasm` **2,147,427 B / 157 exports / 0 imports / ABI 2 / caps `0xffe`**（`6d25d078…53fc`）＋ `.br` **544,724 B**（`499e16ab…031b`），`abi-v2` feature 默认 off、v1 不变；独立产物布局 898,501 B / 37、样式 621,429 B / 18、渲染 124,754 B / 46、字体 192,752 B / 18、`audit-ust1` 217,608 B / 14（仅 parity harness）、hit 62,473 B / 14、svg 272,233 B / 12、anim 438,173 B / 15，`crates/` 11 个 crate。**在途（未合入）**：M212–M215、M220、M223–M229（style/font 零拷贝、svg/anim/hit 生产适配、tools/wx legacy 退役、UST1 gridTracks 消费方、core 重编、Web 预烘焙默认 fail-closed、layout UST1 消费方；M217 pr-gate crate 映射已合入 `e6e223f7`；M218/M219/M221/M222 survey 已 merged）。**M1/M2 正式 `windowValid=true` 硬门仍未通过（迁移期延后执行），L3/L4 未验**；终态路线图与延后测试/已知回归 backlog 见 [`docs/09`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1j/§0.1i。

- 许可证：**PolyForm Noncommercial 1.0.0**（`PolyForm-Noncommercial-1.0.0`；`LICENSE` 正文与主仓 `lowpoly-game` 的 `LICENSE` 一致）。`package.json` `private: true` 仅防误发 npm，GitHub 仓本身为公开开源仓（ADR-022）。
- 主开发仓（唯一开发主干）：GitHub [`Fzcpp/audit`](https://github.com/Fzcpp/audit)（`main` 分支受保护，日常开发直接在 `Fzcpp/audit` 的短命分支上 PR 合入 `main`，见 **ADR-027**）。
- 本机唯一 `audit` 工作区（2026-12-29 用户拍板）：`D:\Projects2027\lowpoly-game\audit`（外层总站的**标准 submodule 工作区**，`origin` 指向 `https://github.com/Fzcpp/audit.git`，仓根即 `package.json`/`src/` 所在层级）。日常开发直接在这里从 `origin/main` 切短命分支、commit 并 `git push origin <分支>` 到 `Fzcpp/audit` 走 PR；**禁止**在 `D:\Projects2027\` 顶层再建 `audit`、`audit-inner` 或任何 `audit-*` 目录。
- 与总站的关系（ADR-027）：外层 `lowpoly-game` `main` 中的 `audit` 是**标准 submodule gitlink**（`160000`），平时只在发布节点由 Chief bump 到 `Fzcpp/audit` 已推送到远端的提交；看板仓为 [`Fzcpp/audit-lab`](https://github.com/Fzcpp/audit-lab)，在总站 `main` 以 `games/audit-lab` 子模块挂载。
- 锁定 typora 只读对拍 oracle（ADR-021）：commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`），外部 `layout_kernel.wasm` 仅作只读对拍参照；运行期布局内核收归本仓自有 crate `crates/audit-layout-kernel`。基线判定集锁定口径为 **208 例 / `next=221`**（根仓旧文的 `136` 是历史发布口径）。
- 锁定清单：[`typora-baseline.json`](typora-baseline.json)。`npm test` 含 `test/smoke.test.mjs` 文档白名单与锚点自检。

## 1. 终态目标 vs 当前过渡形态速查

> **2026-12-30 最新状态速查（as-of `e415afee4`）**：终态方向为 ADR-030「重 Rust 轻 JS」+ ADR-028 双端同核心。已合入 21 merge + 29 非 merge（M212–M241）；统一核心 v1 1,655,589 B / 112 exports + `.br` 449,732 B，ABI v2 `dist-v2` 2,197,205 B / 159 exports / ABI 2 / `0xffe` + `.br` 558,910 B（`abi-v2` 默认 off，Web/wx 运行默认已切 `dist-v2`）；`crates/` 11 个 crate。**已切/已退役**：tools/wx 退役 standalone 加载器（M215/M223）、Web 预烘焙默认 fail-closed 并删运行期 CSS 编译（M228）、Web/wx 切 ABI v2 `dist-v2`（M232/M233）、layout 消费 UST1 side tables（M229 双读 + legacy AIRS 保留）、style gridTracks + `env()` safe-area（M236）、style/font 零拷贝（M212/M213）、svg/anim/hit 生产适配（M214/M225/M226）。**仍未切默认/未删旧**：style core 默认（bridge 无生产 importer，M235 survey 已 merged）、render-plan kernel 默认（仅注入，M243 在途）、文本 shaping 迁移、AIRS/SST1/ASV2/rev0 旧流与独立产物退役、arena handoff 生产接线（S5-1/S5-2a/S5-3 在途，S5-5 core v3 profile 未开始）。详见 [`docs/09`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k。M1/M2 正式硬门仍未通过（迁移期延后）。

> **2026-12-30 上一轮状态速查（as-of `e6e223f7`，历史保留）**：终态方向为 ADR-030「重 Rust 轻 JS」+ ADR-028 双端同核心。已合入 31 merge（M180–M211 + M209/M210 + M217）；统一核心 v1 1,585,210 B / 112 exports + `.br` 433,649 B，ABI v2 `dist-v2` 2,147,427 B / 157 exports / ABI 2 / `0xffe` + `.br` 544,724 B（`abi-v2` 默认 off）；`crates/` 11 个 crate。**仍未切默认/未删旧**：Web 预烘焙默认（R-5）、style core 默认（bridge 无生产 importer）、render-plan kernel 默认（仅注入）、文本 shaping 迁移、AIRS/SST1/ASV2/rev0 旧流与独立产物退役；wx legacy 二 wasm 退役（M223）、style/font 零拷贝（M212/M213）、svg/anim/hit 生产适配（M214/M225/M226）在途。详见 [`docs/09`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1j。M1/M2 正式硬门仍未通过（迁移期延后）。

> **2026-12-30 上一轮状态速查（as-of `820de50b`；下表为 2026-12-29 wave3 时点快照，保留作历史对照）**：终态方向仍为 ADR-030「重 Rust 轻 JS」+ ADR-028 双端同核心。已合入：UST1 codecs+parity（M134/M135/M168）、StyleRecord rev1 全链（JS resolver 默认发 rev1；M136/M141/M142/M151/M157/M167/M174/M178）、FAF1 v2 默认链（M139/M140/M158/M159/M160/M166/M171）、`crates/audit-arena` 零依赖 leaf crate + 单例与 layout/style/render 输入 staging（M138/M146/M169/M170/M175/M176/M177/M179）、BoxExtras Wave A（M172）、移除/收尾 M150/M152/M153/M155/M161/M162/M163/M169/M171/M172/M174/M178；统一核心 1,523,719 B / 112 exports / 0 imports + `.br` 418,773 B（M179）。在途：M180–M184。**未切默认/未删旧**：Web boot 统一核心默认（M183 在途）、Web 预烘焙默认（R-5）、style core 默认、render-plan kernel 默认、text shaping 迁移、AIRS/SST1/ASV2/rev0 旧流与独立产物退役；详细路线图见 [`docs/09`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) §0.1h，延后测试/已知回归 backlog 见 §0.1i。M1/M2 正式硬门仍未通过（迁移期延后）。

| 子系统 | 终态目标（无妥协唯一事实源） | 当前过渡形态现状（`main` 实证） |
|---|---|---|
| 文档树 | 唯一 `VirtualDocument` | ✅ 已到终态：树 B 与 `doc-sync.mjs` 已物理删除，单通道 dirty |
| 样式 | `air-style` 唯一解析器 + `StyleRecord v2`（128×u32）+ 12 类 typed side 表，零字符串下游 | 🟡 过渡期：解析器持续归一到 `values.mjs`；**运行时发射已落盘（PR #260）**：`resolver` 发射 v2 + typed side 表并缓存到 `node.styleRecordV2`，`style-side-tables` 已拆四模块（facade 保持 60 旧 export）；**完备性已落盘（PR #269）**：双阴影 combined、grid 双轴 both、flex-basis content/ch/linear、百分比线性 calc、edge+offset、无名 animation、caption-side left/right、百分比 translate、表内 display 降级+`tableStyles`，ASV2 side 表 v1→v2，style/contracts 1107/1107、wx bundle/minify 18/18；但运行链仍读 `STYLE_STRIDE_U32 = 80` 的 v1 槽、`BoxExtras` 与 side getter，v1 消费者尚未切换（Tower 基线 `027769bb` 已合入 M1/M12 v2 消费，main 口径仍为 v1 未切，见 `docs/09` §0.7） |
| 布局 | Rust `audit-layout-kernel` wasm ABI v2 增量持久内核（Web/微信同一份 wasm），零 JS 测宽回调、禁 0.5em 猜宽 | ✅ 运行链已切 Rust：**V2LayoutDriver 补完（#266：sticky 视口求解+输出表、伪盒 specs/输出、FontAsset/FontRun 接线、clip 输出表、rich 输出列，导出 59）**；**运行时硬切（#268）：`rust-layout.mjs` 适配器 + `air_layout_set_side_tables`（AIRS word 流）+ 5 类内核修复 + table caption 修复，`js-layout.mjs` 已退出运行时与 wx bundle 并于 Phase E（#274）物理删除**，测试 cargo 602/0、kernel 114/114、air-assembly 963/963、air-runtime 716/716、air-web-boot 508/508、air-input 495/495、air-layout 805/805、platform-wx 56/56；**v1 导出已删（#270）：删 `audit_abi.rs`（5,111 行）/23 个旧 `audit_*` 导出/AuditSource 双单态化，dist 内核 wasm 当前 37 exports / **790,805 B**（34 `air_layout_*` + memory + `__data_end`/`__heap_base`，0 imports，#273 后 sha256 `0d57e72d1105497bac4ae4723f46b76d7e94c9273704e6268b8bc58bfc2bd52d`；#270 时为 790,070 B / `2675ba9d…2e64`；仍高于历史预算 584,723 B（206,082 B），历史预算已失效/待重审、当前实测无自动门）；残余 `empty-cells` 不改几何、inline wrapper padding/border 未叠加、`scroll_w/h` 与 `FLAG_ELLIPSIS`/`FLAG_PCT_TRANSFORM` 内核输出 pending |
| 渲染 pass | 唯一 WebGL2 pass 图 + `validateSceneStrict` fail-closed；无三模式机、无离屏隔离桥、无 classic post-draw 回退 | ✅ 统一 pass 图已合入（**PR #264**：删三模式机 `AIR_WEB_BOOT_MODES`/`present-split.mjs`/`canvas-backend` 离屏隔离桥，新增 `scene-pass-graph.mjs`，接 `stencil-clip`，吸收 M1511 backdrop 语义，composite 错误改 `RenderContractError`；#265 修 bundle 回归回到 4,036,439 B；#267 补 mock GL stencil 并修空裁剪）；残余 `texture-presenter` 未并入 texture manager、stencil 深度>7/FBO mask 溢出层未做 |
| 字体 | 离线烘焙 FontAsset 随分包下发，Rust 内选面测宽 + 同源图集光栅 | 🟡 FontAsset 运行解码（`font-asset.mjs`）、Rust 解码与字链测宽桥已合入；wx 随包默认烘焙已完成（#288 `font.faf1`），Web 选项归一化/转发已合入（#277/#278）、Web 预烘焙默认（R-5）未做 |
| 预烘焙 | 离线规则表/模板 IR/FontAsset，运行期直载同 schema | wx 默认 fail-closed 读烘焙 `rules.apr1`+`keyframes.json`（#282）、`font.faf1`（#288），仅显式 `allowCssTextCompile:true` 走旧文本编译；Web 默认仍运行期编译（main 口径 R-5 未做；Tower 基线已合入 M5 默认预烘焙，见 `docs/09` §0.7） |
| 微信入口与包形态 | 薄启动主包 + 共享引擎普通分包 + wasm 分包（单实例共享）+ 各游戏数据分包 | ✅ 入口已切 `createWxAirBoot`：主包 ~17.8 KB，引擎 bundle **4,017,320 B / 93 modules**（仅官方硬限主包 4 MiB/总包 30 MiB/独立分包 4 MiB；普通分包无单包上限，3.85 MiB 与 4 MiB 自设预算均由 PR #291/#293 移除；gzip 910,568 B / Brotli 681,443 B；L1 静态口径），`audit-wasm` 含双 wasm；#270 后 `wx-wasm-loader` profile 改 v2（37 exports；旧 `wx-engine-boot` 预热文件已随 F-7/PR #290 删除）；`vm` `strings:false` 下 mock-wx 实测 `drawCalls>0`。**未做 L3 模拟器 / L4 真机验证**；Phase E JS 清扫已完成（#274）、§6.6 D1 已逐行回填（已删 17 目录、保留 `gpu-uploader`/`perf-gate`） |

### 宿主与平台定位（ADR-025 / ADR-026 / ADR-027 / ADR-028）

- **最终交付与正式验收目标平台**：**微信小游戏合集**（普通分包，非小程序 `miniprogram`；ADR-025）。终态正式性能验收以微信 L4 真机为准（L3 模拟器仅作功能佐证），由用户主导模拟器/真机测试。
- **同为终态一等宿主 + 日常主工作流**：**浏览器**。浏览器端终态也不靠 DOM 排版显示，而是同一引擎把像素画进 `<canvas>` 的 WebGL2 context。日常迭代与性能主口径按 **ADR-026** 回本机硬件 GPU `windowValid=true` 干净窗（不日常做微信校准）。
- **当前会话级状态（2026-12-29）**：用户已授权恢复 Tower 高并行开发（40 分钟巡检 cron 已于此前删除，不恢复自动巡检）。当前 Tower 波次为 M1–M65（基线 `audit-tower-base = 027769bb71d0bdbf4659a57f4c5f76acc89bec20`，as-of 2026-12-29 14:37 +0800 快照，M61 Tower 第二波次同步；`docs/09` §0.7.4 按 merged / in-flight 二分登记：M1–M29、M30、M32–M39、M43–M47 已合入，M31/M40/M41/M42/M48 与 M49–M65 为 in-flight（台账子状态与快照后分支尖只登记在台账，本行只编码二分，子状态转化不改二分行）；此后合入与台账变动以 `tower.mission` 台账与 `DECISIONS.md` 为准，本行不实时跟随），终态路线、M8/M9 结论与 flippy-knife 证据口径见 [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) §0.7。性能硬门数值全部未放宽，**M1/M2 正式 `windowValid=true` 性能硬门尚未通过，当前 AIR1 vs 原版 DOM 正式 A/B 计时未产出**。

## 2. 仓库与分支工作流（ADR-027）

- **唯一开发主干**：`Fzcpp/audit` `main`。分支从 `main` 切（`feat/...`、`fix/...`、`chore/...`、`docs/...`），PR 目标 `main`，必需 CI 三检查 `scope-guard`、`directed-tests`（Node 20，`--test-concurrency=1`）、`kernel-gate`（Rust `cargo test --locked` + wasm release 构建与导出冒烟）全绿后串行合入。
- **历史分支留档**：旧外层 `lowpoly-game` 的 `tower-base-20261224`（`audit/` 普通文件跟踪缓冲）与未合分支已归档到 GitHub `Fzcpp/audit` 远端 `archive/*` 分支：`archive/tower-base-20261224-audit-subtree`、`archive/feat/flex-automatic-min-main-size-audit-and-f`、`archive/feat/css-block-margin-collapse-and-inline-str`、`archive/feat/backdrop-filter-pass-order-and-no-self-b`、`archive/feat/air-only-18-cell-gameplay-comparison-vs`、`archive/park-old-outer-audit-snapshot`。本地 `audit-inner`、`D:\Projects2027\audit` 独立克隆与 `audit-migration-*` 目录均已清理；子树导出镜像脚本 `make-inner-sync-pr.mjs` 停用。
- **外层发布节点**：只有用户点名或明确发布节点，由 Chief 在 `lowpoly-game` 把 `audit` gitlink bump 到 `Fzcpp/audit` 远端已存在的提交并走外层 PR（`Build check`：`build` + `audit-visual-gate`）与 `Deploy game hub`。

## 3. 常用命令与 CI 预检

| 命令 / 入口 | 用途与纪律 |
|---|---|
| `npm test`（即 `node --test`） | 纯 Node 全量测试；不改 `package.json` 的 `scripts.test`；Windows 下不要用裸目录参数传给 `node --test`（用 `test/<dir>/*.test.mjs` shell glob 或显式 `.test.mjs` 列表 + `--test-concurrency=1`） |
| `node --test test/smoke.test.mjs` | 文档白名单、统一链接与宪章锚点自检（改 `README`/`AGENTS`/`00`/`01`/`DECISIONS` 必跑） |
| `node tools/pr-gate/scope-check.mjs --files-file <files.txt> --body-file <body.md>` | PR 正文 `## Scope` 与变更文件、污染类文件（`out/`、`target/`、`node_modules/` 等）检查，与 CI `scope-guard` 同脚本 |
| `node tools/pr-gate/directed-tests.mjs --files-file <files.txt>` | CI 原样定向测试脚本（Linux CI 单命令 `--test-concurrency=1`）；Windows 本地若 947+ 文件超 32K `CreateProcess` 命令行上限，用同模块 `resolveDirectedTests` 取同一集合分批串行跑并全部 exit 0 |
| `npm run m0:template-scan`（或 `node tools/m0/analyze.mjs`） | M0a 静态模板扫描；试跑加 `--out out/m0a-check` 避免覆盖 `reports/m0a/` 正式留档 |
| `cargo test --offline --locked --manifest-path crates/audit-layout-kernel/Cargo.toml` | Rust 内核测试；改 `.rs` 必须重编 `dist/audit_layout_kernel.wasm` 同提交（`CARGO_TARGET_DIR` 指系统临时目录，勿提交 `target/`），并核对 wasm 导出 profile 与预算 |
| `node tools/wx-build/build-wx.mjs --synthetic --game audit-smoke --appid <真实或测试appid> --out <专用临时目录>` | 微信单栈包构建（`--synthetic`/`--ir`/`--templates` 三模式选一；`--out` 须专用目录）；后接 `node tools/wx-package-gate/check-wx-package.mjs --dir <产物目录> --json` 跑 fail 级包体门 |
| `node tools/font-asset-bake/bake-font-asset.mjs --font <系统字体路径> --font-size-px 16 --out <out/...>` | 离线 FontAsset（FAF1）烘焙工具 |
| `capture.mjs`（模块 `captureAirSampleScreenshot` / `buildAirArmOptions`） | AIR 单格浏览器采集入口；**当前强制 SwiftShader 软光栅且非 `windowValid=true` 计时窗**，所有数字标 `windowValid=false, perfClaim=false` |

## 4. 外部只读基线与游戏路径定位（`AUDIT_TYPORA_ROOT` / `AUDIT_GAMES_ROOT`）

运行期不依赖 typora 源码或外部仓；仅部分历史对拍/oracle 测试读取外部只读基线。解析优先级（`typora-baseline.json`）：

1. 显式 CLI 参数；2. 环境变量 **`AUDIT_TYPORA_ROOT`**（typora 只读锁定工作树 `c8b2f04`，本机 `D:/Projects2027/lowpoly-game/typora-wt-audit`）与 **`AUDIT_GAMES_ROOT`**（本机 `D:/Projects2027/lowpoly-game/games`）；3. 相对默认 `../typora-wt-audit` / `../games`；4. Tower/独立仓 worktree 下通过 `git rev-parse --path-format=absolute --git-common-dir` 推导主根兄弟目录回退（标记文件校验存在才采纳）。

外部基线不存在时依赖它的测试按设计 `t.skip`，自包含测试不 skip；**绝不向 `typora-wt-audit`、`games/` 或 `typora/` 写任何文件，绝不改游戏源码（H1）**。

## 5. 文档导航（全部白名单与蓝图）

- 无妥协终态蓝图（目标架构与退役清单单一事实源）：[`docs/ARCHITECTURE-NO-COMPROMISE.md`](docs/ARCHITECTURE-NO-COMPROMISE.md)（文件名含大写字母，不违反数字前缀白名单正则，已合入仓内受跟踪文档）。
- 决策记录：[`docs/DECISIONS.md`](docs/DECISIONS.md)（ADR-001～ADR-032；当前拓扑、宿主定位与工作政策重点看 **ADR-026、ADR-027、ADR-028、ADR-030、ADR-031、ADR-032**）。
- 根入口：[`AGENTS.md`](AGENTS.md)（执行纪律、scope、Rust §2C、Chrome 锁与 §5A 腾讯云规范）、[`README.md`](README.md)。

15 篇统一编号文档导航：

- [`docs/00-VISION-AND-BOUNDARIES.md`](docs/00-VISION-AND-BOUNDARIES.md) — 愿景、不可让渡边界 H1–H8、统一硬门数字与基线账本
- [`docs/01-ARCHITECTURE-OVERVIEW.md`](docs/01-ARCHITECTURE-OVERVIEW.md) — 架构演进、模块目录与不变量（顶部含新旧架构口径分界说明）
- [`docs/02-IR-SPEC-AND-SLOTS.md`](docs/02-IR-SPEC-AND-SLOTS.md) — IR 二进制格式与槽位规范（旧 AIR1/IR 与契约模块参考）
- [`docs/03-RENDERING-AND-BATCHING.md`](docs/03-RENDERING-AND-BATCHING.md) — 渲染批处理与实例布局
- [`docs/04-LAYOUT-AND-TEXT-PIPELINE.md`](docs/04-LAYOUT-AND-TEXT-PIPELINE.md) — 布局与文字管线
- [`docs/05-DOM-BRIDGE-AND-FALLBACK.md`](docs/05-DOM-BRIDGE-AND-FALLBACK.md) — DOM 桥与回退分级（历史/兼容层参考）
- [`docs/06-QUALITY-GATES-AND-MILESTONES.md`](docs/06-QUALITY-GATES-AND-MILESTONES.md) — 质量门、干净窗协议与里程碑硬门
- [`docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md`](docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md) — 微信小游戏平台约束、官方包体规则与自设预算边界
- [`docs/08-BASELINE-DIVERGENCES.md`](docs/08-BASELINE-DIVERGENCES.md) — typora 基线已知分歧与防回潮
- [`docs/09-CURRENT-STATUS-AND-ROADMAP.md`](docs/09-CURRENT-STATUS-AND-ROADMAP.md) — 当前状态与路线图（**顶部 §0 为 2026-12-29 最新权威坐标**，下方为历史时点台账）
- [`docs/10-ENGINEERING-HANDBOOK.md`](docs/10-ENGINEERING-HANDBOOK.md) — 工程手册（**顶部 §0 为当前单仓命令与预检 SOP**，下方为历史条目）
- [`docs/11-EVIDENCE-LEDGER.md`](docs/11-EVIDENCE-LEDGER.md) — 证据台账（**顶部 §0 为当前 `main` 证据坐标**，下方为各批次历史证据）
- [`docs/12-WORKFLOW-PR-FLOW.md`](docs/12-WORKFLOW-PR-FLOW.md) — GitLab Flow（`Fzcpp/audit/main`）PR 协作工作流
- [`docs/13-P6-PERSISTENT-CORE.md`](docs/13-P6-PERSISTENT-CORE.md) — P6 持久核心统一计划与进度：单 cdylib／单内存／112 导出契约、分阶段抽取、SST1×AIRS→UST1 边表收敛、字体度量单一权威、零拷贝 arena、`.wasm.br` 双端加载、门禁矩阵与风险回退（as-of base `e415afee4`，M246 同步：M212–M241 已合入、M240/M242/M243/M244/M245 在途；`e6e223f7`/`820de50b` 快照保留）
- [`docs/14-P6-SIDETABLE-METRICS-DESIGN.md`](docs/14-P6-SIDETABLE-METRICS-DESIGN.md) — P6 边表与字体度量设计（M112 survey 定案 + M185 按 M165 订正至已实现线格式）：UST1 16-word header + 12 表目录 + 单字符串池（运行期非规范插入序、canonical 单列）、StyleRecord rev1 全链与 ref-word 身份、FAF1 v2 默认链与单一字体度量权威、audit-arena 单例与 CoreArena 阶段 0–5、负例矩阵与开放决策（D-0 已裁决；D-3/D-4/D-5 仍开）
