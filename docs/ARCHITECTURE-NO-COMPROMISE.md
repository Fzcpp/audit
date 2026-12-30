# ARCHITECTURE-NO-COMPROMISE — 无妥协重建蓝图（单一事实源）

> 本文状态：蓝图定版（2026-12-28）。依据四份只读勘测报告合成：S1 `M1407`（双树 / 预烘焙现状）、S2 `M1408`（样式与布局双引擎）、S3 `M1409`（渲染 fail-soft 与 GL 桥）、S4 `M1410`（假绿门禁与 51 目录分类）。文中全部 `路径:行号` 与数字均出自上述四份报告的实测记录（基点 `wt-1407/1408/1409` 的 `HEAD fe8b760f`），未在四份报告之外新编行号；性能数字标注证据层级：【代码实证】= 源码阅读或纯 Node 探针，【估算/推断】= 合成页基准，【未证实待验】= 本轮未跑浏览器像素门。
>
> 术语锚定：`AIR1` = 离线预编译模板包格式；`预烘焙/prebake` = 构建期离线编译 CSS 规则、选择器表、静态模板与字体资产，运行期只加载二进制产物；`无妥协 WebGL2` = 唯一共享主 WebGL2 context 与唯一有序场景 pass 图，见 §4；`浏览器工作流高速迭代、面向微信` = 浏览器（Chrome 原版像素门）是开发期唯一像素 oracle，微信小游戏与 Web 共用同一内核与同一文档树契约（Phase E），真机验收分层另行登记，不冒称。
>
> 与既有文档的关系：本文取代 `01-ARCHITECTURE-OVERVIEW.md` 中与双树、双引擎、三模式机相关的旧表述；硬边界与统一硬门数字继续以 `00-VISION-AND-BOUNDARIES.md` §3（H1–H8）与 §4/§5 为准，本文不得放宽其中任何阈值。被本文判死刑的旧路径在 §6 给出完整退役清单，删除前以各 Phase 的零引用 grep 为凭据。

> **【2026-12-29 执行进度状态栏（当前蓝图状态的唯一速查；配合 ADR-027 / ADR-028）】** 核对基点为 `Fzcpp/audit` `main`（PR #270 合入提交 `cb7390f63`；第二波：PR #255 `d1e0d715` 拓扑统一、#256 `826e1d86` ADR-028 与全量文档、#257 `946e61ab` 覆盖层抗饥饿修复、#258 `2f6abe93` 唯一本地工作区与 `archive/*` 归档、#259 `f15fa5e8` 浏览器采样测量闭环、#260 `0669150a` Phase B 运行时发射、#261 `fefa4396` Phase C ABI v2 导出、#262 `d0f6bcd7` Phase C Rust 布局语义；第三波：#264 `70a79dbd` Phase D 统一 WebGL2 pass 图、#265 `d51bc3c3` wx bundle 回归修复、#266 `745dad4f` V2LayoutDriver 补完、#267 `17c08be2` mock GL stencil 补齐与空裁剪修复、#268 `ea89f23d` Phase C 运行时布局硬切、#269 `44b73a62` Phase B StyleRecord v2 完备性、#270 `cb7390f6` Phase E 首步删 v1 导出）。旧外层 `tower-base` 开发缓冲与 `audit/` 普通文件子树镜像同步已退役；下文 §2、§7 里的行号与「现状」来自 2026-12-28 勘测基点 `fe8b760f`，属**蓝图立项时点勘测快照**，判断代码是否已合入一律以本节与 `git log` 为准。
>
> | Phase / 领域 | 蓝图终态目标 | 截至 `main` `d1e0d71` 真实落盘状态 | 状态判定 |
> |---|---|---|---|
> | **Phase 0 黄金与门禁基线** | 原版 Chrome 黄金集、假绿门封堵 | 9 款菜单黄金与 18 张原版对局黄金（sha 校验齐）已采集为参考资产（`windowValid=false`）；`run-sample`/`sample-gate` 假绿口（`screenshot.errors`、`stepsPass=false`、`stepsTimedOut`、canvas 残图回退与 `sample-gate` 自报复核 AND）已由 **M1512** 合入 `main` | **大部分落地**（正式 `windowValid=true` 基线账本仍未产出） |
> | **Phase A 单文档树** | 唯一 `VirtualDocument`，删树 B/`doc-sync` | 已合入 `main`：`src/air-web-boot/doc-sync.mjs` 物理不存在；像素非回退门 20/20 硬门过（tol24 平均 5.079%→5.025%，`windowValid=false, perfClaim=false`） | **已到终态骨架** |
> | **Phase B 样式/解析收敛** | 唯一 `StyleRecord v2`（128×u32）+ side 表，零字符串下游 | `values.mjs` 解析归一已合入 color/filter/clip/背景几何/阴影/layout-options/color-tween 等；`parseColorMix` 已支持 srgb/srgb-linear/lab/oklab/lch/oklch/hsl/hwb（`display-p3`/`xyz` 仍 null，有测试钉死）；**运行时发射已落盘（PR #260 `0669150a`）**：`resolver` 运行时发射 `StyleRecord v2`（128×u32）+ typed side 表并缓存盖章到 `node.styleRecordV2`，API `getStyleRecordV2`/`getStyleRecordV2Error`/`getStyleRecordV2SideTables`，`resolveTree`/`resolveDirty` 返回 `stylesV2`/`sideTablesV2`；`style-side-tables.mjs` 拆为 `-core`/`-validate`/`-codec`/`-schema`（facade 保持 60 旧 export）；**完备性补齐已落盘（PR #269 `44b73a62`）**：双阴影 combined、grid 双轴 both、flex-basis content/ch/linear、百分比线性 calc、edge+offset、无名 animation、caption-side left/right、百分比 translate、表内 display 降级 + `tableStyles`，ASV2 side 表二进制格式 v1→v2，并修复 #268 后 `test/air-style` 两处集成红测（style/contracts 1107/1107、wx bundle/minify 18/18）；仍不可表示：非线性百分比 min/max/clamp、背景三/四值百分比 offset、百分比 border-spacing（返回 `styleRecordV2=null` + error 且 v1 不变）；**v1 消费者尚未切换、`STYLE_STRIDE_U32` 仍为 80 保留**，布局/渲染计划仍读 v1 槽+`BoxExtras`+side getter；`__airMathLengths` 隐藏键待与布局/渲染同 PR 消除 | **发射 + v2 完备性已落盘，consumer 切换未做（v1 消费者未切、`STYLE_STRIDE_U32=80` 仍在）** |
> | **Phase C 唯一 Rust ABI v2 布局** | wasm `air_layout_*` 导出接管 Web 与微信布局，**同一 PR 删除 `js-layout.mjs`/`engine.mjs` JS 面（硬切、无运行时开关、无 fallback 引擎）** | Rust 内部模块（`style_from_typed_words`、sticky、`clip_resolve`、`font_asset`/`font_advance`/`font_run_bridge`、`rich_output`、`v2_tree`/`v2_session`/`v2_layout_driver`、`pseudo_box`、`paint_order`、`v2_abi`）与运行期 `font-asset.mjs` 解码器已合入；**ABI v2 导出（#261，29 个 `air_layout_*`）与 M1503/M1505 语义进 Rust（#262，29 Rust 单测，`inline-block-siblings` 根盒 27.36 有意冻结为 28.2、0.05px 容差未改）**；**V2LayoutDriver 补完已落盘（PR #266 `745dad4f`）**：sticky 视口求解+输出表、伪盒 specs/输出、FontAsset/FontRun 接线、clip 输出表、rich 输出列，导出 59、wasm 1,036,041 B；**运行时布局硬切已落盘（PR #268 `ea89f23d`）**：新增适配器 `src/air-layout/rust-layout.mjs`（3.5k 行），`air-assembly`/`pseudo-elements`/`air-web-boot`/`wx-air-boot`/`wx-entry` 改用 Rust ABI v2；新 ABI `air_layout_set_side_tables`（AIRS word 流：display override/grid/table）+ 5 类内核修复（grid、混合 inline 多 run 跨行、table display/样式、flex align-content、绝对定位 auto margin）+ table caption 修复；导出 60、wasm 1,079,759 B；**`js-layout.mjs` 已退出运行时与 wx bundle（文件仍在磁盘待 Phase E 清理删除）**，测试 cargo 602/0、kernel 114/114、air-assembly 963/963、air-runtime 716/716、air-web-boot 508/508、air-input 495/495、air-layout 805/805、platform-wx 56/56；**v1 导出已删（PR #270 `cb7390f6`）**：删 `audit_abi.rs`（5,111 行）/23 个旧 `audit_*` wasm 导出/AuditSource 双单态化，新增 `fx_hash.rs`，wasm 1,079,759→**790,070 B（−289,689 B / −26.8%）、导出 60→37**（34 `air_layout_*` + memory + `__data_end`/`__heap_base`）、0 imports，sha256 `2675ba9d14793ef6f012d4157a160a5f31c06b971b4860badacf2ceacf4c2e64`，删 15 个旧 v1 test/kernel 文件；**诚实披露**：790,070 B 仍高于历史预算 584,723 B（205,347 B），但仓库已无自动化测试读取该数字（旧 hygiene 测试不在树中），历史预算记为失效/待重新审定、当前实测 790,070 B 无自动门，不伪称达标也不私自写入新预算。残余：`empty-cells` 不改几何；inline wrapper padding/border 未叠加；`scroll_w/h`、`FLAG_ELLIPSIS`/`FLAG_PCT_TRANSFORM` 内核输出 pending；stencil 深度>7 抛错/FBO mask 溢出层未做（见 Phase D 行）；`texture-presenter` 独立 2D quad 程序未并入 texture manager；未跑真实浏览器像素门（Phase C Chrome 像素验证在途） | **JS 硬切 + v1 导出删除已落盘（运行链已切 Rust ABI v2），Chrome 像素验证与 JS 物理删文件在途** |
> | **Phase D 统一 WebGL2 pass 图** | 单 context、树形 world 变换、局部 SDF/裁剪、backdrop 在自身背景前、删三模式机/`present-split`/隔离桥/classic post-draw/错误吞没 | 此前组件层已合入：四角椭圆 SDF 与 44 浮点实例 ABI（**M1492**）、backdrop mask RGBA32F 表到 4096 点（M1476）、裁剪多边形到 4096 超限抛错（M1473）、精确 content-size FBO 与超限 `RenderContractError`（M1477）、组隔离 fail-fast（M1474）、`gpu-uploader` 脏区间上传（M1447）、backdrop viewport 保存恢复（M1499）、圆角外渗修复（M1489）、**二维高斯 box-shadow 真卷积**（**M1510**）、`runtime.mjs` 脏域收敛（M1493）。**统一 pass 图已落盘（PR #264 `70a79dbd`）**：删三模式机 `AIR_WEB_BOOT_MODES`/`present-split.mjs`（−6.7k 行含旧测试）/`canvas-backend` 离屏隔离 context 桥，新增 `scene-pass-graph.mjs`，接 `stencil-clip`（65 点/4097 抛错测试），吸收 M1511 backdrop 语义（backdrop 在自身 bg 前、分段防自模糊），composite 错误改 `RenderContractError`；**bundle 回归修复（PR #265 `d51bc3c3`）**：`stencil-clip.mjs`（+33 KB）曾致 4,069,267 B 超 3.85 MiB 目标，renderer 内联紧凑位平面 stencil + 删 batch 死代码回到 4,036,439 B（余 578 B，95/3/92），renderer 内联与 `stencil-clip.mjs` 临时双份待收敛；**mock GL 与空裁剪修复（PR #267 `17c08be2`）**：补 air-assembly/air-runtime 的 mock GL stencil API，修真实 renderer 空裁剪 bug（零半径/零宽 inset 不再抛 `RenderContractError`，改为 `stencilFunc(NEVER)` 空 draw），air-assembly 963/963、air-runtime 716/716 恢复绿。残余：`texture-presenter` 独立 2D quad 程序未并入 texture manager；stencil 深度>7 抛错、FBO mask 溢出层未做；个别防御 catch 保留 | **统一 pass 图已合入（#264，含 #265/#267 修复），残余见左** |
> | **Phase E 微信同栈与物理删除** | wx 与 Web 共用 ABI v2 引擎核心；旧 `mountir`/LK2/`font-shaper-rs`/`text-l1` 链零引用后物理删除 | **入口与打包单栈已切并合入 `main`（M1491）**：`wx-entry.mjs` 零依赖纯入口 + `createWxAirBoot` 单树 boot；`engine-entry.mjs` 只导出 AIR1 面；`build-wx.mjs` 产出主包薄启动器（~17.8 KB，零引擎 JS/wasm）、`audit-engine` 普通分包 `game.js` bundle、`audit-wasm` 分包双 wasm、各游戏分包 `template.html`/`package.bin`/字体；`vm codeGeneration:{strings:false,wasm:true}` 下 mock-wx E2E 出 `drawCalls>0` 并干净 dispose；旧 `mountPipeline`/`mountir`/`font-shaper-rs` 在 bundle 零引用。**ABI v2 预热已迁（PR #270）**：`wx-wasm-loader` profile 改 v2（37/35）、`wx-engine-boot` 预热改 v2（1 合成探针节点，abiVersion 2）；`.github/workflows/pr-gate.yml` 的 kernel-gate 冒烟改校验 v2 `air_layout_*` 且禁止 `audit_*`；`kernel/session.mjs` 已无生产 import。**在途（不记为完成）**：Phase E JS 死代码清扫在途（删 `js-layout.mjs`/`lk2`/`layout-l2`/`layout-scheduler`/`text-l1`/`font-shaper-rs`/`font-authority`/`text-pack`/`wx-mount-pipeline` 与旧测试），已知范围外遗留 `test/font-authority`、`test/font-shaper-rs`、`test/mountir*`、`test/render-plan-soa`、`test/text-l1`、`test/remote-verify`、`test/m1-gate/m443-boot-prewarm` 与 `tools/m1/formal-window-run.mjs` 仍引用旧 v1/`kernel/session`，随后续清理 PR 删除；预烘焙默认收尾（APR1/模板/FontAsset 默认）未做；`wx-air-boot` 路径**未在真微信模拟器（L3）或真机（L4）运行过**（仅 L1-static/mock-wx 证据） | **入口单栈 + ABI v2 预热已迁，旧 JS 链清理在途，物理清理与 L3/L4 验证未做** |
>
> **跨合并集成实测注记（bundle 预算）**：M1491 评审分支当时引擎 bundle 为 3,953,994 B（91 bundled）；合入后受 M1494 `layout-options` 引用 `side-records` 关键词及 `resolver` 静态挂 v2 parity 发射器影响，在合并结果上膨胀到 **4,192,779 B**（超 M1491 自设 3.85 MiB = 4,037,017 B 舒适目标）。仓库统一 PR #255 在**不改动 3.85 MiB 目标与 4 MiB 自设分包预算、也不放宽任何硬门**的前提下做了集成修复：① 三组文本关键词（`WHITE_SPACE_KEYWORDS`/`WORD_BREAK_KEYWORDS`/`OVERFLOW_WRAP_KEYWORDS`）收敛到 `values.mjs` 单一导出，`side-records`/`resolver`/`layout-options` 共用；② 生产调用为 0 的 parity-only `emitNodeStyleRecordV2` 移出核心 `resolver`，parity 测试直调 `emitStyleRecordV2ForNode(resolver,...)`。最终 `main` 实测：**引擎 bundle 3,906,776 B（3.73 MiB）、92 loaded / 3 pruned / 89 bundled**（对比 M1491 只净增 1 个运行模块 `font-asset.mjs`，净减 3 个 Phase B v2 编解码模块），本地与云端 `directed-tests`（947 文件 11,679 tests / 11,668 pass / 0 fail / 11 skipped）与 `kernel-gate` 全绿。**PR #260 Phase B 运行时发射后** bundle 为 **4,018,967 B（≤ 3.85 MiB 目标 4,037,017 B）、loaded 95 / pruned 3 / bundled 92**（`style-side-tables` 拆为 `-core`/`-validate`/`-codec`/`-schema`，facade 保持 60 旧 export 兼容）；`air-contracts`+`air-style` 1106/1106、wx bundle+minify 18/18 通过。预算常量未改。**第三波（#264–#270）后**：#264 接 `stencil-clip`（+33 KB）曾致 bundle 4,069,267 B 超 3.85 MiB 目标，#265 以 renderer 内联紧凑位平面 stencil + 删 batch 死代码回到 **4,036,439 B（余 578 B）**，模块 95 loaded / 3 pruned / 92 bundled（诚实注记：renderer 内联与 `stencil-clip.mjs` 形成临时双份，待后续收敛）；#268 Phase C 运行时布局硬切后 `js-layout.mjs` 退出运行时与 wx bundle，bundle 4,036,439→**3,938,662 B**（仍 95/3/92，余 ~98 KB，3.85 MiB 目标当前通过但余量靠 JS 硬切释放）；wasm 侧 #268 时 1,079,759 B / 60 exports，#270 删 v1 导出后为 **790,070 B / 37 exports**（34 `air_layout_*` + memory + `__data_end`/`__heap_base`，0 imports，sha256 `2675ba9d14793ef6f012d4157a160a5f31c06b971b4860badacf2ceacf4c2e64`）；历史预算 584,723 B 已失效且仓库已无自动化测试读取该数字（旧 hygiene 测试不在树中），新基线待重新审定，不伪称达标、亦不私自写入新预算。
>
> **已写代码但未合入 `main` 的分支（2026-12-29 第三波同步；严禁当成已在主干）**：
> - **M1503/M1505 已移植进 Rust 主线并经 #268 硬切接入运行链**：语义经 PR #262 `d0f6bcd7` 移植进 Rust `layout/`，PR #268 `ea89f23d` 以 `rust-layout.mjs` 适配器切运行时布局（`js-layout.mjs` 退出运行时与 wx bundle，文件仍在磁盘待删），旧 JS archive 分支仅作历史参考，不再按原 JS 形态合入；移植内容与残余见上 Phase C 行。
> - **M1511 已被 Phase D 吸收合入**：backdrop pass 顺序 / 分段防自模糊 / fail-closed 语义经 PR #264 `70a79dbd` 统一 pass 图吸收（原分支 `feat/backdrop-filter-pass-order-and-no-self-b` @ `cf32bc5b` 仅作历史参考，GitHub `archive/*` 归档分支同样仅历史）；`V2LayoutDriver` 收尾已由 PR #266 `745dad4f` 补完合入（导出 59），不再在途。
> - **当前在途（不记为完成）**：Phase E JS 死代码清扫（删 `js-layout.mjs`/`lk2`/`layout-l2`/`layout-scheduler`/`text-l1`/`font-shaper-rs`/`font-authority`/`text-pack`/`wx-mount-pipeline` 与旧测试；范围外遗留 `test/font-authority` 等随后续清理 PR 删除）；真实 Chrome Phase C 像素验证在途（另有 agent 在验证）；预烘焙默认收尾（APR1/模板/FontAsset 默认）未做。
> **【wave3 增补（2026-12-29，PR #272–#290，基线 `91e94d153`；本节 supersede 上方状态栏中「Phase E JS 清扫在途 / 预烘焙默认未做 / wasm 790,070 B」等当期表述，历史行保留作快照）】** 已合入 PR：#272 Chrome canary 修复（`beedc3fde`）、#273 Rust flex 固有宽修复 `intrinsic_width_uncached`（`a4c42aca2`，wasm **790,805 B / 37 exports / 0 imports**，sha256 `0d57e72d1105497bac4ae4723f46b76d7e94c9273704e6268b8bc58bfc2bd52d`）、#274 Phase E JS 清扫（`5fe21f159`，删 372 文件、−178k 行，含 `js-layout`/`lk2`/`font-shaper-rs`/`text-l1`/`font-authority`/`text-pack`/`render-plan-soa`/`wx-mount-pipeline`/`kernel` 等，bundle 3,951,820 B / 92 modules）、#275 group-FBO composite hook（`8d05be565`）、#276 基线红测修复（`cde71a6a9`）、#277 F-1 assembly FontAsset 透传（`1295bc372`）、#278 F-2 Web boot FontAsset 归一化/取字节/转发（`f592750fd`，错误码 `AIR_WEB_BOOT_FONT_ASSET_LOAD_FAILED` 字面常量）、#279 stencil 单一实现（`8e6c171bc`，按 hunk 回退 #265 内联版并恢复 `stencil-clip.mjs` 栈实现、保留空区域 NEVER 语义，bundle 4,006,686 B / 96 loaded / 93 bundled）、#280 F-0（`764543a76`）、#281 F-1 死目录（`f309de3e3`）、#282 wx APR1 预烘焙链（`7d58363de`）、#283 F-5a（`52153102a`）、#284 F-6a（`43fae765a`）、#285 F-3a（`5e94a4e40`）、#286 F-6b（`92e79d552`）、#287 F-5b（`e4b133a76`）、#288 wx FontAsset 预烘焙链（`34be10271`）、#289 F-6c（`6fff5558a`）、PR #290 F-7（分支头 `91e94d153`，本批即将合入；工具侧内联 `tools/wx-build/air1-container.mjs` 568 行并删 `src/ir`/`src/ir-loader`/`tools/compiler`/`tools/state-baker` 及退役 wx-mount 三文件与 4 测试，字节等价 golden 测试通过）【代码实证】。
> **体积门禁口径更新（2026-12-29，PR #291 + PR #293/ADR-029）**：自设 3.85 MiB 引擎 bundle 舒适目标（PR #291）与普通分包 4 MiB 工程预算（PR #293/ADR-029）均已按用户决策移除（普通分包官方不限单包大小；压缩后 gzip 910,568 B / Brotli 681,443 B 余量宽裕）；仅保留官方硬限（主包 4 MiB、总包 30 MiB、独立分包 4 MiB）与 3.8 MiB 主包 warning；上方历史注记中 3.85 MiB / 4 MiB 普通分包预算均为当时口径。当前引擎 bundle 4,017,320 B / 93 modules（不属于主包/独立分包，受总包 30 MiB 约束）。
>
> **Phase F 预烘焙默认化（wx 侧已落地）**：#282 `build-wx` 自动烘焙 `rules.apr1` + `keyframes.json`（`@keyframes` 旁路 sidecar，APR1 v1 格式未变；`--site`/`siteDir` 优先，inline/synthetic 烘焙 inline `<style>`、外链 `<link>` 硬失败；manifest 记 sha256/bytes/ruleCount/diagnostics/sourceCssSha256 与 keyframes；`wx-entry.bootGame` 默认 fail-closed 读 rules/keyframes，仅显式 `allowCssTextCompile:true` 走旧文本；`wx-air-boot` 转发并跳过 collectStyleTexts；主包 `.apr1` 判负 `PRECOMPILED_RULES_IN_MAIN_PACKAGE`）；#288 `build-wx` 在 host TTF + site 时自动烘焙 `font.faf1`（`kernScope:'ascii+common'`、`kernTopN:512`，漏字抛 `WX_BUILD_FONT_ASSET_MISSING_GLYPHS`），`wx-entry.bootGame` 默认注入 `fontAsset`/`fontAssetFamily`/`strictFontAsset` 并与 legacy ttf 互斥、损坏 fail-closed。当前 bundle 实测 **4,017,320 B / 93 modules**（3.85 MiB 目标 4,037,017 B 余 **19,697 B**；4 MiB 硬限余约 177 KB；L1 静态口径）【代码实证】。Chrome 复测（#273 生效）：fruit-ninja 主菜单双视口 tol24 像素差 **3.52%/3.24%**（新采原版）或 **3.73%/3.70%**（Phase 0 黄金），低于 Phase 0 基线 3.87%/5.83%，塌陷消失、零 console/page error【报告实测，SwiftShader 参考窗 `windowValid=false/perfClaim=false`，产物在仓外 `verify-output/audit-migration-work/verify-273-fruit-ninja/` 不入库】。全量基线：`node --test` **13,791 tests / 13,776 pass / 15 skipped / 0 fail / exit 0**（124.9s，bundle/minify 门全过）【报告实测】。未决：L3/L4 未验（wx 全链仅 L1）、Rsk-4 字形栅格化仍走平台 canvas 族、预烘焙运行时耗时收益【未证实待验】、F-2/R-5/R-6/T-1/T-2 未做（见 §7.7 wave3 注记与 §6.6 回填）。
> **【2026-12-31 终态收敛第十八波次同步（M476，wave12g，as-of base `f34934b6`，ADR-032；本条 supersede 上方 M457 wave12f 状态块中 `00c5016c` 产物数字与「M456/M458/M459 在途」，历史行保留）】**
>
> - **产物（`f34934b6` 实测【代码实证】）**：**本轮 dist 变化 3 文件** = 统一核心 `dist-v5` wasm（**2,654,928 B / 242 exports（239 函数 + 3 linker）/ 0 imports / 单 memory / `air_core_abi_version()=5` / caps `0x3fffffe`（bits 1..25；新 bit24 `CAP_LAYOUT_STICKY_V1 0x1000000`、bit25 `CAP_STYLE_SELECTOR_QUERY 0x2000000`）/ handoff abi 1 / `30d1d84a…3ef7`**，M456 确定性重编，+44,328 B；命名空间 core 2 / arena 7 / layout 53 / style 33 / render 88 / font 18 / hit 11 / svg 15 / anim 12；+9 导出 = 4 layout sticky-v1 + 5 style selector-query，对 v4 共 46 additive）+ `.br` **670,140 B** `cbd0f5fc…eda6` + manifest 1,259 B；**core v1–v4 字节未变**（v1 1,760,881 / 112 / `0x7e` `82c23ace…76fc`；v2 2,358,756 / 159 / `0xffe` `be7ea663…a74a`；v3 2,404,605 / 178 / `0x1ffe` `52a51cc0…7530`；v4 2,439,332 / 196 / `0x7ffe` `73a56f79…beb7`）；layout 默认 dist **1,024,806 B / 37** `a5225b6e…c159`、render-plan **165,908 B / 46** `8d1b4e4f…b597`、anim **470,239 B / 15** `38311a46…e499`、style 6 个 dist（702,357·708,968·727,853·734,462·769,450·804,376 B）与其余独立 dist（字体 197,284 / 18 + `dist-atlas-plan` 201,484 / 21、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12 + `dist-query` 302,735 / 18）字节未变；`crates/` 11 个 crate；`src/` 25 目录 / 196 `.mjs`（+6 新文件全部来自 M459 `render-plan-{base,style,pack,pseudo,view,anim-records}.mjs`；0 `node:` 导入）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,382 `.test.mjs` / 1,435 `.mjs`**；+1 新测试文件 9 项）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`00c5016c..f34934b6` 5 merge + 8 非 merge = 13 提交）**：**M456 core ABI v5 扩展**（`abi-v5` 追加 layout `sticky-v1` + style `selector-query`，`dist-v5` 242 exports / `0x3fffffe`；`ABI.md` §13.5a/§13.6a/§13.11；`tools/air-core-gate` 与 `test/air-core-gate` 同步；JS 侧 loader/adapter pins 未同步）；**M459 S5-D1a render-plan 分区拆分**（`render-plan.mjs` 12,692→5,470 行 + 6 分区模块，导出面 57→57 不变，`index.mjs` +6 `export *`，无 importer 改写）；**M460 bg-geometry `abi-v10` 内核行接 assembly draw 边界**（`applyKernelBackgroundGeometryToPlan` 657 行 + 9 项真实 `dist-v5` parity 测试；`plan.bgGeometry` 非空优先内核、无效/回退走 JS oracle）；**M461 wx 陈旧 ABI 注释/legacy 清理**（4 个 wx 模块注释 + 删死 helper `finiteOrNull`，行为不变）；M457 docs（wave12f 全文档同步）。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、`styleKernelMode` 默认 `'kernel'`、`renderPlanFallback` 已移除；Web/wx/tools 默认统一核心 `dist-v5`（M446）；`STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3`；`sticky-v1`/`selector-query` 已链接进 `dist-v5`。
> - **在途（未合入 `f34934b6`，不预写）**：**M462** hooks1 phase A（`completed`，尖 `ac0cede3`，merge-base `00c5016c` 未 rebase）、**M463** S6-1 computed-style v2（`completed`，尖 `6059cb10`）、**M464** ABI5 JS pins 242/`0x3fffffe`（`completed`，尖 `780b03a8`）、**M467** ES2019 sweep（`completed`，尖 `179aa696`）、**M465**/**M466**/**M471**/**M472**/**M473** active 无提交；survey **M468/M469/M470** 已结案（`merged`、零 diff），**M474/M475** active。
> - **M470 live finding**：`dist-v5` caps `0x3fffffe` 被仍 pin `0xfffffe` 的 ABI-5 校验器拒绝；M464 只修 loader/router/bootstrap/handoff/boot/wx-loader/layout-options/build-wx/package-gate，**7 个 namespace adapter 仍 pin `0xfffffe`**（`style-core-adapter.mjs:128`、`render-plan-core.mjs:485`、`rust-layout.mjs:207`、`hit-core-adapter.mjs:69`、`svg-core-adapter.mjs:118`、`font-core-adapter.mjs:105`、`anim-kernel-adapter.mjs:183`），M453 默认 kernel 路径在此 base 上 fail-closed → M471 承接。
> - **已知红测/陈旧（本任务未复跑）**：M467 后 `src/` 仍余 22 个 `no-es2019-builtins`（9 个 scope 外文件，M473 承接）；M459 定向 2 红 / M460 5 组红 / M461 整目录 29 红均为 base `00c5016c` 复现既有红（迁移期允许回归）。
> - **路线图（下一波）**：合入 M464 + M471 恢复默认 kernel 路径；M462 rebase 后合入；M463/M465/M466/M472 推进 S6；M473 清剩余 ES2019；M468 COMP-1a/b/c、M469 S5-7a/b/c/d、M470 S6-5a/b/c/d + PARSE-1a/b/c/d 派生。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；本任务为纯文档同步，未启动浏览器/模拟器、未改代码/`reports/` JSON/硬门阈值，未重跑 cargo/全量测试。

> **【2026-12-31 终态收敛第十七波次同步（M457，wave12f，as-of base `00c5016c`，ADR-032；本条 supersede 上方 M449 wave12e 状态块中 `2f4143fc` 产物数字与「M445–M448 在途」，历史行保留）】**
>
> - **产物（`00c5016c` 实测【代码实证】）**：**本轮 dist 变化 3 文件** = layout kernel 默认 dist（**1,024,806 B / 37 exports / 0 imports / `air_layout_abi_version()=2` / `a5225b6e…c159`**，M455，+1,299 B）+ render-plan kernel 默认 dist（**165,908 B / 46 exports / 0 imports / `air_render_abi_version()=3` / `8d1b4e4f…b597`**，M447，+8 B）+ anim kernel dist（**470,239 B / 15 exports / 0 imports / `air_anim_abi_version()=1` / `38311a46…e499`**，M455，+162 B）；**统一核心 v1–v5 字节未变**（v1 1,760,881 / 112 / `0x7e` `82c23ace…76fc`；v2 2,358,756 / 159 / `0xffe` `be7ea663…a74a`；v3 2,404,605 / 178 / `0x1ffe` `52a51cc0…7530`；v4 2,439,332 / 196 / `0x7ffe` `73a56f79…beb7`；v5 2,610,600 / 233 / `0xfffffe` `1bcdceb8…4581` + `.br` 658,414 B `2f6a10d7…2ca5` + manifest 1,259 B）；style 6 个 dist（702,357·708,968·727,853·734,462·769,450·804,376 B）与其余独立 dist（字体 197,284 / 18 + `dist-atlas-plan` 201,484 / 21、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12 + `dist-query` 302,735 / 18）字节未变；`crates/` 11 个 crate；`src/` 25 目录 / 190 `.mjs`（+3 新 air-vnode 文件：`query-core-adapter.mjs`/`query-state.mjs`/`vq1-encode.mjs`；0 `node:` 导入）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,381 `.test.mjs` / 1,434 `.mjs`**；+10 新测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`2f4143fc..00c5016c` 10 merge + 11 非 merge = 21 提交）**：**M446 默认统一核心翻 `dist-v5`**（`resources.mjs:934`、`boot.mjs` 默认候选、`build-wx.mjs:168-181` 默认 staged pair `dist-v5`（231 required / 233 allowed / `0xfffffe`）；`dist-v4` 仍被接受；7 个 pin 测试更新）；**M453 S3b `styleKernelMode` 默认翻 `'kernel'`**（`assembly.mjs:391`、`boot.mjs`；显式 `'js'` 保留 legacy oracle；`seedKernelSideTablePools` 补 kernel side table 字符串池 interner 种子；4 个默认-js 测试迁移）；**M445 dist-v5 真实核心 feature parity 测试**（1,780 行 / 18 项：S2f/S2i/filter-matrix/text-layout/selector-parse/svg-query/atlas-plan）；**M448 sticky-v1 adapter + runtime paint 接线**（`rust-layout.mjs`/`runtime.mjs`；`sticky-v1` 仍默认-off 未进 core）；**M447 StyleRecord v2 rev3 消费**（render kernel + `render-plan-core`/`style-record-v2-normalize`/`render-plan.mjs`；render dist 165,908 B）；**M450 GEOM-1 clip-path 内核接线**（`assembly.mjs`/`clip-path.mjs`）；**M452 bg-geometry `abi-v10` adapter**（`render-plan-core.mjs` feature-detect + stride 24 f32 解码 + fail-closed，缺导出保持 JS 重算）；**M451 selector query 调用方接 Rust query kernel**（`query-core-adapter.mjs`/`query-state.mjs`/`vq1-encode.mjs` + `query.mjs`/`document.mjs` 路由与回退；默认核心未链 `selector-query`，默认路径保持 JS oracle）；**M455 layout/anim 内核接受 rev3 + JS resolver emit rev3**（`style-record-v2-emit.mjs` 在 `background-clip:text` 时发 rev3 + bit20；layout 1,024,806 B / anim 470,239 B）；M449 wave12e docs。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、**`styleKernelMode` 默认 `'kernel'`**、`renderPlanFallback` 已移除；**Web/wx/tools 默认统一核心 `dist-v5`**；`STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3`；`sticky-v1` 仍默认-off 未进 core；`selector-query` 未进 core（默认核心上 `query-core-adapter` 返回 `null` 走 JS 匹配器）。
> - **已知陈旧/红测（本任务未复跑，静态/评审口径）**：M409 finding 21 个 `no-es2019-builtins` src 违规 → 4 个 platform-wx scan 测试保持红；M453/M446 迁移的 4 个默认-js 测试与 7 个 dist-v5 pin 测试按分支/评审口径转绿、未复跑；M447/M455 的 Rust 重建/测试结论以各自 ABI.md/README provenance 与任务台账为准（commit body 未列计数）、本任务未复跑 cargo/定向套件；M415 `--features abi-v9` 下 4 个 legacy export-surface 红（未复核）；21 个测试文件依赖 gitignored `out/abi-v*` standalone 产物（缺则 skip）。
> - **在途（未合入 `00c5016c`，不预写）**：**M456** `core-abi-v5-rebuild-rev3-sticky-selectorquery`（`completed`，分支尖 `51c2939f`，不在 `00c5016c` 祖先内；其 v5 扩展数字不写入本树）、**M457** 本 docs 同步、**M458** `survey-s6-v1-retirement-readiness`（active，无提交）、**M459** `s5-d1a-extract-render-plan-partitions`（active，无提交）、**M460–M462** active（无提交）。
> - **路线图（下一波）**：M458 S6 style v1 退役 readiness survey → S6 退役切片；M459 S5-D1a 拆分 render-plan 分区；M460 bg-geometry assembly 接线；M461 wx 陈旧注释/legacy 清理；M462 hooks1 phase A layout extras；M456 若合入把 sticky-v1/selector-query 链接进 `dist-v5` 并同步 JS pins 与默认路径；M409 ES2018 修复切片。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；本任务为纯文档同步，未启动浏览器/模拟器、未改代码/`reports/` JSON/硬门阈值，未重跑 cargo/全量测试。

> **【2026-12-31 终态收敛第十六波次同步（M449，wave12e，as-of base `2f4143fc`，ADR-032；已被上方 M457 wave12f 状态块 supersede，历史行保留）】**
>
> - **产物（`2f4143fc` 实测【代码实证】）**：**本轮 dist 变化 10 文件** = core `dist-v5` wasm/.br/manifest（M439：**2,610,600 B / 233 exports（230 函数 + 3 linker）/ 0 imports / abi 5 / caps `0xfffffe`（bits 1..23）/ handoff abi 1 / sha `1bcdceb8…4581`** + `.br` **658,414 B** `2f6a10d7…2ca5` + manifest 1,259 B；v1–v4 未变：v1 1,760,881 / 112 / `0x7e` `82c23ace…76fc`、v2 2,358,756 / 159 / `0xffe` `be7ea663…a74a`、v3 2,404,605 / 178 / `0x1ffe` `52a51cc0…7530`、v4 2,439,332 / 196 / `0x7ffe` `73a56f79…beb7`）+ layout kernel 默认 dist（**1,023,507 B / 37 exports / 0 imports / `air_layout_abi_version()=2` / `c458372b…5133`**，M438，+1,828 B）+ style kernel 6 个 dist（M432 新增 `dist-selector-query` 803,868 B / 31 exports → M441 后 804,376 B；M441 全部 6 个各 +508 B：**702,357 / 18** `8d9c5a21…d810`、**708,968 / 20** `27dc3da8…100b`、**727,853 / 21** `8db55567…50d0`、**734,462 / 23** `f1afb4ac…148d`、**769,450 / 26** `06537abb…e4b1`、**804,376 / 31** `0acb519a…881a`）；render-plan kernel（165,900 / 46 / `496f8d57…9d36`）、anim（470,077 / 15 / `ab73945b…dbc28`）与其余独立 dist 字节未变。
> - **已合入（`8b431ab2..2f4143fc` 8 merge + 10 非 merge = 18 提交）**：**M432 VNODE-1b selector query 内核切片**（`selector-query = ["selector-parse"]` 默认-off、5 additive `air_style_selector_query_*`、`src/selector_query.rs` 2,076 行，未进 core）；**M439 core `abi-v5` 聚合 render `abi-v10`**（render 88 函数 = 73 + 4 S2f + 3 S2i + 2 GEOM-1 + 3 COMP-1 + 3 GEOM-2；新 bit22 `CAP_RENDER_FILTER_MATRIX 0x400000` / bit23 `CAP_RENDER_BG_GEOMETRY 0x800000`）；**M437 S5-D0 删 legacy `src/air-runtime/render-plan-kernel.mjs`（1,218 行）+ `src/air-kernel-bridge/render-plan-bridge.mjs`（3,113 行）+ 3 测试文件**（22 文件 +134/−9,394；`runtime.mjs` 只认 core adapter、`resolveRenderPlanKernel` 导出移除、`assembly.mjs` 不再转发 `renderPlanBridge`）；**M438 layout 内核 + JS 桥接受 StyleRecord v2 rev2**（`style.rs`/`rust-layout.mjs`/`engine.mjs` 缓存指纹）；**M441 StyleRecord v2 rev3 `background-clip:text`**（word 126 bit 20、`STYLE_V2_REV3_FLAG.KNOWN_MASK = 0x1fffff`、tree flag bit5、`STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3` 协商回 rev2）；**M442 JS ABI 5 pins 同步 233/`0xfffffe`**（core-loader 230 函数 / 231 必需 / 233 exports、capability-router/core-bootstrap/handoff-segments/layout-options/boot/wx-wasm-loader/package-gate/build-wx）；**M444 7 个 namespace adapter + `render-plan-core` 接受 ABI 5 / `0xfffffe`**；**M443 survey 已结案（merged、零 diff、报告未入库）**：dist-v5 默认翻转 **NOT READY**（as-of `a493b715`），前置 (1)(2) 已由 M442/M444 补齐，剩真实核心 parity（M445）与默认翻转（M446）。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、`styleKernelMode` 仍 `'js'`、`renderPlanFallback` 已移除；**Web/wx/tools 默认核心仍 `dist-v4`**（`resources.mjs:934`、`build-wx.mjs:168-176`；`dist-v5` 已被 loader/gate/adapters 接受但仍非默认）；`render-plan-core.mjs` 接受 core ABI `[2,3,4,5]` 与 V5 mask `0xfffffe`；`kernel-resolver` `STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3`；`TREE_FLAG_SCHEMA_REV3 = 1 << 5`。
> - **已知陈旧/红测（本任务未复跑，静态/评审口径）**：M409 finding 21 个 `no-es2019-builtins` src 违规 → 4 个 platform-wx scan 测试保持红；M443 survey 在 `a493b715` 实测的 6 组 v5 pin 红由 M442/M444 按分支/评审口径对齐、未复跑；M437/M438/M441 迁移的既有测试按分支/评审口径转绿、未复跑；18 个测试文件依赖 gitignored `out/abi-v*` standalone 产物（缺则 skip）。
> - **在途（未合入 `2f4143fc`，不预写）**：**M445** v5-feature-parity-tests、**M446** dist-v5-default-core-flip、**M447** style-rev3-consumption、**M448** sticky1-adapter-wiring（均 active、分支尖 `2f4143fc`、无提交）、**M449** 本 docs 同步。
> - **路线图（下一波）**：M445 真实核心 parity（dist-v5 233/`0xfffffe`：S2f/S2i/filter-matrix/text-layout/selector-parse/svg-query/atlas-plan）→ M446 默认核心翻 `dist-v5`；M447 render kernel 接受 rev3 + 重建 render dist + adapter/normalize 消费；M448 sticky-v1 adapter wiring；派生 bg-geometry adapter；M409 ES2018 修复切片。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；本任务为纯文档同步，未启动浏览器/模拟器、未改代码/`reports/` JSON/硬门阈值，未重跑 cargo/全量测试。
>
> **【2026-12-31 终态收敛第十五波次同步（M440，wave12d，as-of base `8b431ab2`，ADR-032；本条 supersede 上方 M434 wave12c 状态块中 `a0ca9d04` 产物数字与「M423/M424/M429/M431/M432 在途」，历史行保留）】**
>
> - **产物（`8b431ab2` 实测【代码实证】）**：**本轮 dist 变化 15 文件** = anim kernel（**470,077 B / 15 exports / 0 imports / `air_anim_abi_version()=1` / sha `ab73945b…dbc28`**，M435，+218 B）+ core `dist-v2..dist-v5` wasm/.br/manifest（M435 重建：v2 **2,358,756 B / 159 exports / `0xffe` / `be7ea663…a74a`** + `.br` 595,415 B；v3 **2,404,605 B / 178 exports / `0x1ffe` / `52a51cc0…7530`** + `.br` 606,093 B；v4 **2,439,332 B / 196 exports / `0x7ffe` / `73a56f79…beb7`** + `.br` 613,285 B；v5 **2,597,230 B / 227 exports / `0x3ffffe` / `19093ce6…bf14`** + `.br` 653,885 B）+ layout kernel 默认 dist 同尺寸重编（**1,021,679 B / 37 exports / `air_layout_abi_version()=2` / `fa3c8683…9a21`**，M423 `sticky-v1` 默认-off）+ render-plan kernel 默认 dist 同尺寸重编（**165,900 B / 46 exports / `air_render_abi_version()=3` / `496f8d57…9d36`**，M424 `abi-v10` 默认-off）；**core v1 未变**（1,760,881 B / 112 exports / `0x7e` `82c23ace…76fc` + `.br` 478,937 B）；其余独立 dist 未变（样式 701,849·708,460·727,345·733,954 / 18·20·21·23 + `dist-selector` 768,942 / 26、字体 197,284 / 18 + `dist-atlas-plan` 201,484 / 21、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12 + `dist-query` 302,735 / 18）；`crates/` 11 个 crate；`src/` 25 目录 / 189 `.mjs`（0 `node:` 导入；无新增；13 文件修改）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,369 `.test.mjs` / 1,421 `.mjs`**；+4 新测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`a0ca9d04..8b431ab2` 9 merge + 9 非 merge = 18 提交；M418/M426 已在上一轮按 tower-base 登记）**：**M423 STICKY-1 layout 内核切片**（`sticky-v1 = []` 默认-off、4 additive `air_layout_sticky_set_scroll`/`_disp_count`/`_disp_ptr`/`_disp_stride_u32` stride 4 u32、复用 `positioning::solve_sticky_tree`、feature-on 38 函数 / 41 exports，未进 core）；**M424 GEOM-2 background geometry `abi-v10` 内核切片**（`abi-v10 = ["abi-v9"]` 默认-off、3 additive `air_render_bg_geometry_count`/`_ptr`/`_stride_floats` stride 24 f32、消费 UST1 `backgroundLayers` 逐层几何并发 per-tile 行、abi-v10 on 88 函数 / 91 exports，未进 core）；**M431 `render-plan-core` 消费 render `abi-v9` filter-matrix 行**（feature-detect 3 导出 + stride 20 f32 探针 → `filterMatrixAvailable`，S2e 路径解码 20-f32 行 fail-closed 校验，缺导出回落 JS `filterMatrixFor`/`composeFilterMatrices` 重算；`STRIDE_MISMATCH`/`STRIDE_PROBE_FAILED`）；**M429 JS StyleResolver 发/消费 StyleRecord v2 rev2 extras end-to-end**（`extrasRev2FromEffective`/`recordCurrentColor`、`v2Rev2ExtrasStyleFields`、`render-plan.mjs` 混合路径 rev2 extras 优先于 legacy）；**M436 7 文件陈旧测试迁移**（kernel-resolver*/style-kernel-bridge/m275/platform-wx `renderPlanFallback` 旧引用与 ABI mock）；**M435 anim kernel 接受 StyleRecord v2 rev2 + 重建 anim 与 core `dist-v2..v5`**（`decode_style_row` 接受 `schema_rev 2` + `validate_rev2_extras`、`output.rs` 对 `schema_rev >= 1` 重算 word 125；m260 移除 `transitionRegistry:false` workaround、`schemaRev===2`、extras-only 改 rev2 可解析）；M434 docs（as-of `a0ca9d04`）。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、`styleKernelMode` 仍 `'js'`、`renderPlanFallback` 已移除（`src/` 0 处）；Web/wx/tools 默认核心仍 `dist-v4`（ABI 4-only；M435 重建后 2,439,332 B）；`render-plan-core.mjs` 接受 core ABI `[2,3,4,5]` 与 StyleRecord v2 rev2；`kernel-resolver` `STYLE_KERNEL_RESOLVER_SCHEMA_REV = 2`；`sticky-v1`/`abi-v10` 均默认-off 且未链接进任何 core profile。
> - **已知陈旧/红测（本任务未复跑，静态/评审口径）**：M409 finding 21 个 `no-es2019-builtins` src 违规 → 4 个 platform-wx scan 测试保持红；M435/M436 迁移的陈旧项按分支/评审口径转绿、未复跑；M415 `--features abi-v9` 下 4 个 legacy export-surface 红（M424 已给 `abi_v9.rs` 加 cfg 臂，`abi_v5..v8.rs` 未复核）；M418 既有红（air-kernel-core 1、air-web-boot 24、wx-air-boot 5、engine-bundle/minify/entry 8）；`test/air-svg-kernel/adapter.test.mjs:183` 既有 1 红。
> - **在途（未合入 `8b431ab2`，不预写）**：**M432**（VNODE-1b query kernel slice，tower 台账 `completed`，分支尖 `192ecb36`，不在 `8b431ab2` 祖先内；`selector-query` 默认-off、5 导出、`dist-selector-query` 803,868 B 未进树）、**M437**（S5-D0 删 legacy kernel bridge，active）、**M438**（layout rev2 接受，active）、**M439**（core `abi-v5` 聚合 render `abi-v10`：render 88 函数 / 总 230 函数 / 233 exports、caps bit22/23，active）、**M440**（本 docs 同步）；只读 survey M407（PARSE-1）/M430（`background-clip:text` slot 设计）/M433（S3b 翻转就绪 wave13）已结案（merged、零 diff、报告未入库）。
> - **路线图（下一波）**：M439 把 render `abi-v10` 聚合进 core `abi-v5`（230 函数 / 233 exports，caps bit22/23）→ 评估/派生默认核心翻 `dist-v5`；M438 layout rev2 接受 → W3.5 S6 style v1 退役；M437 S5-D0 删 legacy render-plan bridge；M432 合入 → vnode `query.mjs` 调用方迁移；派生 `abi-v10` bg-geometry adapter、`background-clip:text` rev3 slot、S3b 翻转切片、src ES2018 修复切片；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1w / `docs/11` §0.1u 为本轮权威台账；M423/M424/M429/M431/M435/M436 的测试数为评审/分支声明、未复跑；M407/M430/M433 为 survey 口径、未复跑其探针。

> **【2026-12-31 终态收敛第十四波次同步（M434，wave12c，as-of base `a0ca9d04`（同步时 `audit-tower-base` 已前进 2 merge 至 `131c8516`），ADR-032；本条 supersede 上方 M421 wave12b 状态块中 `748d3687` 产物数字与「M407/M415/M417–M423 在途」，历史行保留；已被上方 M440 wave12d 状态块 supersede）】**
>
> - **产物（`a0ca9d04` 实测【代码实证】）**：**本轮 dist 变化仅 render kernel 默认 dist 同尺寸重编**（`crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm` **165,900 B / 46 exports / 0 imports / `air_render_abi_version()=3` / sha `bd93c869…126a`**，原 `04243b9d…dd0c`；M415 `abi-v9 = ["abi-v8"]` 默认-off、+3 导出 `air_render_filter_matrix_count/_ptr/_stride_floats`、abi-v9 on = 85 函数/88 exports；`crates/audit-core` 未改）；**统一核心 v1–v5 与 `.br` 字节未变**（v1 1,760,881 / 112 / `0x7e` `82c23ace…76fc`；v2 2,357,956 / 159 / `0xffe` `c03c56d8…fe7e`；v3 2,403,805 / 178 / `0x1ffe` `02d1b9f1…ec1d`；v4 2,438,594 / 196 / `0x7ffe` `a56aab42…4242`；v5 2,596,901 / 227 / `0x3ffffe` `2f7f13d6…9462`；`.br` 478,937 / 594,810 / 605,172 / 613,023 / 652,984 B 未变）；其余独立 dist 未变（布局 1,021,679 / 37、样式 701,849·708,460·727,345·733,954 / 18·20·21·23 + `dist-selector` 768,942 / 26、字体 197,284 / 18 + `dist-atlas-plan` 201,484 / 21、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12 + `dist-query` 302,735 / 18、anim 469,859 / 15）；`crates/` 11 个 crate；`src/` 25 目录 / 189 `.mjs`（0 `node:` 导入；无新增）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,362 `.test.mjs` / 1,414 `.mjs`；tower-base `131c8516` 1,365 / 1,417）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（wave12c：`748d3687..a0ca9d04` 9 merge + 9 非 merge = 18 提交 + tower-base 2 merge = M418/M426）**：**M415 render `abi-v9` filter-matrix 内核切片**（默认-off，f64 合成 + 单次 f32 舍入、20 f32 行、既有 stride 不动）；**M417 `render-plan-core` 接受 Core ABI 5（`[2,3,4,5]`、v5 mask `0x3ffffe`、ABI 6 拒）与 StyleRecord v2 rev2**（`decodeStyleRecordV2Strict`、ABI 2 fail-closed 不降级）；**M420 kernel rev2 接线**（tree encoder bit4 `TREE_FLAG_SCHEMA_REV2`、resolver `STYLE_KERNEL_RESOLVER_SCHEMA_REV=2`、extras-free 行保持 rev1、旧 kernel fail-closed BAD_FLAG）；**M419 S3b B1 修复**（host-animation-sampler `sideTablesUst1Input` 接受解码含字符串池容器、移除 v2-only `transitions:false` workaround）；**M422 m260 fixture 迁 `dist-v4`**（15/15/0，含临时 `transitionRegistry:false`）；**M425 runtime 测试迁移**（34 文件，1024/1001/0/23 exit 0）；**M418 loader/gate/web boot/wx loader 接受 ABI 5**（core-loader 224/225/227、capability-router V5 profile、handoff-segments `[3,4,5]`、wx-wasm-loader/package-gate V5 表、boot `[3,4,5]`；**默认核心仍 `dist-v4`**）；**M426 air-assembly 测试迁移**（7 文件，1071/1067/0/4 exit 0）；M414 applyGroups、M399 AD-vis、M421 docs（见 `docs/09` §0.1u 已登记）。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、`styleKernelMode` 仍 `'js'`、`renderPlanFallback` 已移除（`src/` 0 处）；Web/wx/tools 默认核心仍 `dist-v4`（ABI 4-only；`dist-v5` 已被 `render-plan-core`/loader/gate 接受但仍非默认）；**M405 的 S3b P0 阻塞 B1（M419）与 B2（M420）已修**，B3 由 M422 修。
> - **已知陈旧/红测（本任务未复跑，评审/静态口径）**：M409 finding 21 个 `no-es2019-builtins` src 违规 → 4 个 platform-wx scan 测试保持红；`test/platform-wx` 26 处 `renderPlanFallback` 旧引用（`wx-air-boot.test.mjs` 16 / `wx-entry.test.mjs` 10）；M420 rev2 后旧测试变红（`kernel-resolver-negative.test.mjs:530`、`kernel-resolver.test.mjs:906`、`kernel-resolver-content.test.mjs:557`、`style-kernel-bridge.test.mjs:703`、`m260-style-kernel-mode.test.mjs:396` `report.schemaRev===1` 与 M347 extras-only 用例，M426 评审在 tower-base 实测 m260 13 pass/2 fail）；M415 `--features abi-v9` 下 4 个 legacy export-surface 红 + 既有 `abi_v2` UST1 fixture 红；M418 既有红（air-kernel-core 1、air-web-boot 24、wx-air-boot 5、engine-bundle/minify/entry 8）；`test/air-svg-kernel/adapter.test.mjs:183` 既有 1 红。
> - **在途（未合入 `a0ca9d04`/`131c8516`，不预写）**：**M423**（STICKY-1 layout kernel 切片，completed，分支尖 `725a396f`）、**M424**（GEOM-2 `abi-v10` 切片，completed，分支尖 `e4fd4abd`）、**M407**（PARSE-1 survey，completed、零 diff）、**M429**（JS resolver rev2 end-to-end，active）、**M431**（comp1 `abi-v9` adapter wiring，active）、**M432**（vnode1b query kernel slice，active）；**M433**（S3b 翻转就绪 survey wave13）已结案（merged、零 diff、报告未入库）；**M434**（本 docs 同步）；只读 survey M427（VNODE-1b 计划）/M428（S6 style v1 退役计划）/M430（`background-clip:text` slot 设计）已结案（merged、零 diff、报告未入库）。
> - **路线图（下一波）**：评估/派生默认核心翻 `dist-v5`（解锁 S2f/S2i 与五个切片、`abi-v9` 经 M431 接线后）→ 派生 S3b 翻转（M433 复核后；仍余 `background-clip:text` slot、wx 旧测试、m260 rev2 测试债）→ M429 JS resolver rev2 → W3.5 S6 → S5 删 JS render-plan body/bridge（M406 计划）→ S5-7 退役旧 ABI/legacy 路径（M416 P0-4）；派生 src ES2018 修复切片与 `test/platform-wx` 旧测试迁移；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1v / `docs/11` §0.1t 为本轮权威台账；M414/M399/M422/M415/M417/M420/M419/M425/M418/M426 的测试数为评审/分支声明、未复跑；M427/M428/M430 为 survey 口径、未复跑其探针。

> **【2026-12-31 终态收敛第十三波次同步（M421，wave12b，as-of base `748d3687`（同步时 `audit-tower-base` 已前进 2 merge 至 `e4521ecb`），ADR-032；已被上方 M434 wave12c 状态块 supersede，历史行保留）】**
>
> - **产物（`748d3687` 实测【代码实证】）**：**统一核心新增 ABI v5 `dist-v5`**（`crates/audit-core/dist-v5/audit_core.wasm` **2,596,901 B / 227 exports（224 函数 + 3 linker）/ 0 imports / 单 memory / ABI 5 / caps `0x3ffffe` / handoff abi 1**，`2f7f13d6…9462` + `.br` **652,984 B** `3465c457…ec80`；命名空间 layout 49 / style 28 / render 82 / svg 15 / font 18 / hit 11 / anim 12 / arena 7 / core 2 + 3 linker；`abi-v5` feature 默认-off）；**v1–v4 与全部独立 dist 字节未变**（v1 1,760,881 / 112 / `0x7e`；v2 2,357,956 / 159 / `0xffe`；v3 2,403,805 / 178 / `0x1ffe`；v4 2,438,594 / 196 / `0x7ffe`；本轮 `git diff --name-status 225ee052..748d3687 -- 'crates/**/dist*'` 仅新增 `dist-v5` 3 文件）；独立 dist：布局 1,021,679 / 37、样式 701,849/708,460/727,345/733,954 / 18/20/21/23 + `dist-selector` 768,942 / 26、渲染 165,900 / 46、字体 197,284 / 18 + `dist-atlas-plan` 201,484 / 21、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12 + `dist-query` 302,735 / 18、anim 469,859 / 15 均未变；`crates/` 11 个 crate；`src/` 25 目录 / 189 `.mjs`（14 文件修改、无新增）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,355 `.test.mjs` / 1,407 `.mjs`，+6 新测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（wave12b 13 merge：`225ee052..748d3687` 11 merge + 11 非 merge = 22 提交 + tower-base 2 merge）**：**M396 core ABI v5 聚合 `dist-v5`**（`abi-v5 = ["abi-v4", render abi-v8, layout text-layout-v1, style selector-parse, svg svg-query, font atlas-plan]`；caps bits 15..21 新位）；**M413 S4 移除 `renderPlanFallback`**（`src/` 0 处残留；runtime/assembly/boot/wx-air-boot/wx-entry 移除选项/校验/getter/rescue 分支，保留 `recordKernelFailClosed` + rethrow）；**M400–M404 五个 adapter**（clip-path abi-v8 / text-layout / selector / svg-query / atlas-plan；feature-detect + JS fallback、默认-off，`dist-v4` 上仍走 JS oracle）；**M414 applyGroups instance-range 修复**（`composite-pipeline.mjs` + `renderer.mjs` repack gate）；**M399 AD-vis adapter parity**（`render-plan-core.mjs`）；M397 s2d parity 改绑 `dist-v4`、M398 s3a telemetry 断言更新、M409 wx 测试债务迁 ABI v4 `dist-v4`（411/407/4）、M410 wave12 文档同步。
> - **默认与 opt-in**：`renderPlanMode` 默认 `'kernel'`、`styleKernelMode` 仍 `'js'`、`renderPlanFallback` 已移除；Web/wx/tools 默认核心仍 `dist-v4`（ABI 4-only）；`render-plan-core.mjs:369-373` 仍只接受 core ABI `[2,3,4]`、loader/gate 仍列 ABI 1..4（**M417/M418 在途**）。**S3b 就绪复核（M405 survey）NOT READY**：**B1**（`host-animation-sampler.mjs` 不接 kernel 解码含字符串池 side tables 容器 → 默认组合每帧 `ANIM_KERNEL_ADAPTER_INVALID_SIDE_TABLES`）、**B2**（kernel 不能发 StyleRecord v2 rev2：`kernel-resolver.mjs` 恒发 rev1、`kernel-tree-encode.mjs` 拒 rev2、`render-plan-core.mjs:2224` 拒 rev>1）。
> - **M409 finding（bug/high）**：`src/` **21 个 `no-es2019-builtins` 违规**（`globalThis`/`trimEnd`/`Object.fromEntries`/`matchAll`/`flatMap`/`trimStart`/`Promise.allSettled`）→ 4 个 platform-wx scan-clean 测试保持红（断言未削弱）；M413 移除 `renderPlanFallback` 后 `test/platform-wx` 26 处旧引用（4 个测试新增失败，M413 声明）。
> - **在途（未合入 `748d3687`，不预写）**：**M407**（PARSE-1 survey）、**M415**（COMP-1 render `abi-v9` filter matrix）、**M417**（render-plan-core 接受 ABI 5）、**M418**（loader/gates 接受 ABI 5）、**M419**（S3b B1）、**M420**（S3b B2）、**M421**（本 docs 同步）、**M422**（S3b B3 m260 fixture 迁移）、**M423**（STICKY-1 layout kernel 切片）；只读 survey M405/M406/M408/M411/M412/M416 已结案（merged、零 diff、报告未入库）。
> - **路线图（下一波）**：M417/M418 接 ABI 5 → 评估默认核心翻 `dist-v5`（解锁 S2f/S2i 与五个新切片）→ M419/M420/M422 解 S3b B1/B2/B3 → S3b 翻转（web-only vs wx 同翻待拍板）→ W3.5 S6（rev2 接受）→ S5 删 JS render-plan body/bridge（M406 计划）→ S5-7 退役旧 ABI/legacy 路径（M416 P0-4）；派生 src ES2018 修复切片；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1u / `docs/11` §0.1s 为本轮权威台账；M400–M404/M409/M413/M414/M399 的测试数为分支评审声明、未复跑；M405/M406/M408/M411/M412/M416 为 survey 口径、未复跑其探针。

> **【2026-12-30 终态收敛第十二波次同步（M410，wave12，as-of base `225ee0522bb2dba38276b3f34e5b5ac7867c8227`，ADR-032；已被上方 M421 wave12b 状态块 supersede，历史行保留）】**
>
> - **产物（`225ee052` 实测【代码实证】）**：**统一核心 `dist`/`dist-v2`/`dist-v3`/`dist-v4` 与 `.br` 全部未变**（v1 1,760,881 B / 112 exports / abi 1 / caps `0x7e` `82c23ace…76fc` + `.br` 478,937 B；v2 `dist-v2` 2,357,956 B / 159 exports / abi 2 / caps `0xffe` `c03c56d8…fe7e` + `.br` 594,810 B；v3 `dist-v3` 2,403,805 B / 178 exports / abi 3 / caps `0x1ffe` / handoff abi 1 `02d1b9f1…ec1d` + `.br` 605,172 B；v4 `dist-v4` 2,438,594 B / 196 exports（193 函数 + 3 linker；render 73 = v3 55 + S2e 13 + S2d 5；style 20 必需）/ abi 4 / caps `0x7ffe` / handoff abi 1 `a56aab42…4242` + `.br` 613,023 B；**无 `dist-v5`**，M396 在途）。**本轮变化 = 7 个既有 dist 重编 + 3 个新 feature profile dist 新增**：布局 **1,021,679 B / 37**（`27fc62d6…b878`，M389 重编 +209 B）、样式 **701,849/708,460/727,345/733,954 B**（18/20/21/23，M392 重编；`dist-content` −8 B 字符串池重排；sha `e495302a…dfbd`/`8f68c7b5…5b60`/`68d17d6c…c738`/`4d4b403a…31c`）+ **`dist-selector` 768,942 B / 26**（`da73d94d…5e33`，`selector-parse` 默认-off）、渲染计划 **165,900 B / 46**（`04243b9d…dd0c`，M390 同尺寸重编，feature-off，`air_render_abi_version()=3`；`abi-v4` 68/71、`abi-v5` 73/76、`abi-v6` 77/80、`abi-v7` 80/83、`abi-v8` 82/85 均默认-off）、字体 197,284 B / 18（未变）+ **`dist-atlas-plan` 201,484 B / 21**（`e33e4fd8…24f6`，`atlas-plan` 默认-off）、ust1 216,960 / 14、hit 62,450 / 14、svg **274,299 B / 12**（`7014c7f5…0544`，M393 重编）+ **`dist-query` 302,735 B / 18**（`3316cbfc…0797`，`svg-query` 默认-off）、anim 469,859 / 15；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 189 `.mjs`（0 个 `node:` 导入；+1 新文件 `src/air-texture/atlas-plan-kernel.mjs`，9 文件修改）、`tools/` 34 目录 / 232 文件（2 文件修改：`build-wx.mjs`、`package-gate.mjs`）、`test/` 69 子目录 + smoke（**1,349 `.test.mjs` / 1,401 `.mjs`**，+11 新测试文件 +3 helper，另修改 15 个测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`923f22e0..225ee052` 10 merge + 12 非 merge = 22 提交：M386/M387/M388/M389/M390/M391/M392/M393/M394/M395）**：**M386 默认统一核心翻 `dist-v4`**（`src/air-web-boot/resources.mjs:931` `CORE_WASM_REL` → `dist-v4`；`tools/wx-build/build-wx.mjs:169-170` 默认 staged pair `dist-v4`（194 required / 196 allowed、`0x7ffe`/`0x711e`）；`tools/wx-package-gate/package-gate.mjs:301-303` ABI 4-only（ABI v3 核心 fail-closed `ABI_VERSION_MISMATCH`）；`src/platform/wx/wx-wasm-loader.mjs:65-66` ABI v4-only；8 个测试文件更新）；**M387 `renderPlanMode` 默认翻 `'kernel'`**（`runtime.mjs:2006`、`assembly.mjs:413-415`、`boot.mjs:8750-8753`；`styleKernelMode` 仍 `'js'`、`renderPlanFallback` 仍 null；5 个测试文件更新）；M388 S2f render-plan-core adapter（feature-detect 4 个 `abi-v6` 导出、`s2fAvailable`、build-wide gradient context、conic kind 10、bg-layer info 表 stride 12 f32）；M393 SVG-1 query 切片（`query.rs` 986 行、`svg-query` 默认-off、6 新导出 `air_svg_query_*`、`dist-query` 302,735 B / 18、svg 默认 dist 同尺寸重编）；M390 GEOM-1 clip-path `abi-v8` 切片（2 新导出 `air_render_set_clip_refbox` / `air_render_clip_refbox_stride_u32`、rect()/xywh() kinds 5/6、em/rem/vw/vh/ch、per-node clip refbox；82 函数 / 85 exports；render dist 同尺寸重编 165,900 B）；M392 VNODE-1a selector parser（`selector_parse.rs` 3,456 行、`selector-parse` 默认-off、8 新导出 `air_style_selector_*`、`dist-selector` 768,942 B / 26、四个 style dist 确定性重编）；M394 S2i adapter instance-range 接线（feature-detect 3 个 `abi-v7` 导出、`s2iAvailable`、range decode、`drawPacked` compaction、fail-closed 不变量）；M395 RES-1 atlas-plan（`atlas_plan.rs` 610 行、`atlas-plan` 默认-off、3 新导出 `fs_atlas_plan*`、`dist-atlas-plan` 201,484 B / 21）；M389 TEXT-1 text-layout（`text_layout.rs` 807 行、`text-layout-v1` 默认-off、5 新导出 `air_layout_text_*`、layout dist 重编 1,021,679 B）；M391 wave11 文档同步。
> - **默认与 opt-in**：**S3a 已翻**：`renderPlanMode` 默认 `'kernel'`（显式 `'js'` 保留纯 JS oracle）、Web/wx/tools 默认核心 `dist-v4`（ABI 4-only）；`styleKernelMode` 默认仍 `'js'`、`renderPlanFallback` 默认 null/off；S3b 未翻。5 个新内核切片（`text-layout-v1`/`abi-v8`/`selector-parse`/`svg-query`/`atlas-plan`）均默认-off 且未链接进统一核心（M396 在途负责 ABI v5 聚合与 `dist-v5`）。
> - **在途（未合入 `225ee052`，不预写）**：**M396–M412 共 17 个 active**（M396 core ABI v5 聚合 `dist-v5`、M397 s2d parity 改绑 `dist-v4`、M398 s3a telemetry 断言、M399 AD-vis adapter parity、M400 GEOM-1 clip-path adapter、M401 TEXT-1 adapter、M402 VNODE-1b selector adapter、M403 SVG-1 query adapter、M404 RES-1 atlas-plan adapter、M405–M408/M411/M412 六个只读 survey、M409 wx 测试债务、M410 本 docs 同步）；已知陈旧红测（未复跑，断言仍在）：`test/air-runtime/s3a-render-plan-telemetry.test.mjs:241,245`（M398 在途）、`test/air-runtime/render-plan-core-s2d.test.mjs:66` 仍绑独立 `out/abi-v5`（M397 在途）。只读 survey 台账 merged、零 diff：M380（S3a 就绪复核，base `ff890da9`）、M348/M352/M353/M356/M357/M358。
> - **路线图（下一波）**：S3a 收尾 M397/M398/M399 → 新切片 adapter M400–M404 与 core ABI v5 聚合 M396（`dist-v5`）→ W3.5 S6；S3b wx style-kernel 默认 survey（M405）；S5 JS render-plan 删除就绪 survey（M406）；S5-7 稳定化待做；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1t / `docs/11` §0.1r 为本轮权威台账；M386–M395 分支声明数字未复跑。

> **【2026-12-30 终态收敛第十一波次同步（M391，wave11，as-of base `923f22e0c03cb655775185a6bacbcbf03b796c3f`，ADR-032；已被上方 M410 wave12 状态块 supersede，历史行保留）】**
>
> - **产物（`923f22e0` 实测【代码实证】）**：本轮**仅 render kernel 独立 dist 同尺寸重编**（`crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm` 165,900 B / 46 exports / 0 imports / `air_render_abi_version()=3` / sha256 `b85dbaa23978dc95286642cee26b04381ff39ae88cef74edba9f77df2bf32a85`，`f3288340…bd1d` → `b85dbaa2…2a85`，feature-off；`abi-v4` 68/71、`abi-v5` 73/76、`abi-v6` 77/80、`abi-v7` 80/83 默认-off）；**core `dist`/`dist-v2`/`dist-v3`/`dist-v4` 与其余独立 dist 未变**。统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，`82c23ace…76fc`）+ `.br` **478,937 B**（`90effde6…8b8f`）；ABI v2 `dist-v2` **2,357,956 B / 159 exports / abi 2 / caps `0xffe`**（`c03c56d8…fe7e`）+ `.br` 594,810 B（`9a92615e…bd3a`）；ABI v3 `dist-v3` **2,403,805 B / 178 exports（175 函数 + 3 linker）/ abi 3 / caps `0x1ffe` / handoff abi 1**（`02d1b9f1…ec1d`）+ `.br` 605,172 B（`6e62717c…ecff`）；**ABI v4 `dist-v4` 2,438,594 B / 196 exports（193 函数 + 3 linker；render 73 = v3 55 + S2e 13 + S2d 5；style 20 必需）/ 0 imports / abi 4 / caps `0x7ffe`（bit13 `CAP_RENDER_FILTERS_GROUPS` 0x2000、bit14 `CAP_RENDER_RESOURCES` 0x4000）/ handoff abi 1**（`a56aab42…4242`）+ `.br` **613,023 B**（`5aa16515…99bd`）；独立 dist：布局 1,021,470 / 37（未变）、样式 **701,849/708,460/727,353/733,954 B**（18/20/21/23，未变）、渲染计划 **165,900 B / 46**（`b85dbaa2…2a85`，M381 重编，feature-off）、字体 197,284 / 18、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12、anim 469,859 / 15；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 188 `.mjs`（2 文件修改：`layout-options.mjs` M384、`render-plan-core.mjs` M383）、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,338 `.test.mjs` / 1,387 `.mjs`**，+2 新测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`c7707d00..923f22e0` 4 merge + 4 非 merge = 8 提交：M381/M383/M384/M385）**：M384 core ABI v4 layout cap mask 与测试债（`layout-options.mjs` `LAYOUT_CORE_KNOWN_CAP_MASK=0x7ffe`，仅 core 自报 ABI 4 时启用，v1–v3 保持 `0x1ffe`；4 个测试文件更新）；M385 wave10 文档同步；M383 W3.5 S5 render-plan-core v2-only staging（`styleOf` 可省/返回 null + `styleRecordV2Of`/`getStyleRecordV2` provider、`sideTablesUst1Input`、`stats.v2OnlyRows`；仍拒绝 schema rev > 1；新测试 848 行）；M381 render kernel S2i Stage B 默认-off `abi-v7`（内核实例展开 4 类：glyph text-shadow halo taps / glyph stroke split / per-side solid border strips / glyph text-gradient fill + gradient 表 append；新导出 `air_render_item_instance_range_count/_ptr/_stride_u32` u32 stride 2 表；80/83；`crates/audit-core` 未改；`src/s2i.rs` 1,007 行 + `tests/abi_v7.rs` 1,130 行 + JS 测试 863 行）。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`（`runtime.mjs:1960`）、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化；S3a/S3b 未做）；Web/wx/tools 默认核心仍 `dist-v3`（`resources.mjs:929`）。
> - **在途（未合入 `923f22e0`，不预写）**：**M386**（S3a 默认核心翻 `dist-v4`，active，无提交）、**M387**（S3a `renderPlanMode` 默认翻 `'kernel'`，active，无提交）、**M388**（S2f adapter，active，无提交）、**M389**（TEXT-1 Rust 文本布局，active，无提交）、**M390**（GEOM-1 clip-path Rust，active，无提交）、**M391**（本 docs 同步）；各 worktree HEAD 均停 `923f22e0`。只读 survey 台账 merged、零 diff：**M380**（S3a 就绪复核，base `ff890da9`）、M348/M352/M353/M356/M357/M358。
> - **路线图（下一波）**：W3.5 S5（M383）已合入 → S6；S2i Stage B 内核切片（M381）已合入默认-off，adapter/core 接线待派生；S2f 内核切片（M378）已合入默认-off，adapter（M388 active）与 core 重编待派生；S3a 翻默认（M386 默认核心翻 `dist-v4`、M387 `renderPlanMode` 默认翻 `'kernel'`、s2d parity 改绑 `dist-v4`、剩余陈旧红测（M383 已更新 visibility 断言，`s3a-render-plan-telemetry.test.mjs:245` 仍待更新）、AD-vis adapter parity）；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1s / `docs/11` §0.1q 为本轮权威台账；M381/M383/M384 分支声明数字未复跑。

> **【2026-12-30 终态收敛第十波次同步（M385，wave10，as-of base `c7707d00ea7c513c6f9f4be050f2e1299770787b`，ADR-032；已被上方 M391 wave11 状态块 supersede，历史行保留；本条 supersede 上方 M373 wave9 状态块中 `2da5f651` 产物数字与「M363/M368/M369/M370/M371/M372 在途」，历史行保留）】**
>
> - **产物（`c7707d00` 实测【代码实证】）**：本轮 core **`dist-v2`/`dist-v3`/`dist-v4` 经 M374（M346/M369 内核）与 M382（M378 render kernel）两轮确定性重编**，style 4 dist 与 render kernel 独立 dist 亦变化（M369/M378），v1 与其余独立 dist 未变。统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`，未变）+ `.br` **478,937 B**（`90effde6…8b8f`）；ABI v2 `dist-v2` **2,357,956 B / 159 exports / abi 2 / caps `0xffe`**（`c03c56d8…fe7e`，M382 重编）+ `.br` 594,810 B（`9a92615e…bd3a`）；ABI v3 `dist-v3` **2,403,805 B / 178 exports（175 函数 + 3 linker）/ abi 3 / caps `0x1ffe` / handoff abi 1**（`02d1b9f1…ec1d`，M382 重编）+ `.br` 605,172 B（`6e62717c…ecff`）；**ABI v4 `dist-v4` 2,438,594 B / 196 exports（193 函数 + 3 linker；render 73 = v3 55 + S2e 13 + S2d 5；style 20 必需）/ 0 imports / abi 4 / caps `0x7ffe`（bit13 `CAP_RENDER_FILTERS_GROUPS` 0x2000、bit14 `CAP_RENDER_RESOURCES` 0x4000）/ handoff abi 1**（`a56aab42…4242`，M382 重编）+ `.br` **613,023 B**（`5aa16515…99bd`）；独立 dist：布局 1,021,470 / 37（未变）、样式 **701,849/708,460/727,353/733,954 B**（18/20/21/23，M369 重编）、渲染计划 **165,900 B / 46**（`f3288340…bd1d`，M378 重编；`abi-v4` 68/71、`abi-v5` 73/76、`abi-v6` 77/80 仍默认-off，已提交 dist 仍 feature-off 46 exports）、字体 197,284 / 18、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12、anim 469,859 / 15；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 188 `.mjs`（21 文件修改、无新增）、`tools/` 34 目录 / 232 文件（2 文件修改）、`test/` 69 子目录 + smoke（**1,336 `.test.mjs` / 1,385 `.mjs`**，+9 新测试文件）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`2da5f651..c7707d00` 14 merge + 16 非 merge = 30 提交：M363/M368/M369/M370/M371/M372/M373/M374/M375/M376/M377/M378/M379/M382）**：M363 S2h-4 runtime kernel-mode host animation sampling + cached plan meta symbol copy（`runtime.mjs` +318）；M368 S2d adapter resources/images staging + mirrors（`render-plan-core.mjs` +882）；M369 W3.5 S4b StyleRecord v2 rev2 extras slots（words 126/127；style 4 dist 重编 + render kernel dist 165,864→165,900 B）；M370 AD-baked percent-transform adapter（非 segment 路径）；M371 wx abi4 测试债务清理；M372 hygiene token 边界修复；M373 wave9 文档同步；M374 core `dist-v2/v3/v4` 重编（M346/M369 内核）；M375 core ABI v4 profile 接入 loaders/gates/web boot（候选 [3,4]，默认核心仍 `dist-v3`）+ r1 双 ABI wx loader/package-gate（v3 176/178/`0x1ffe`，v4 194/196/`0x7ffe`）；M376 10 个 core adapter 接受 ABI 4 / caps `0x7ffe`；M377 S2e adapter filters/groups（Core ABI 4、blend rows、roles 11/12、group/filter-state 表、`plan.groups`/`plan.filters`）；M378 render kernel S2f `abi-v6` 默认-off（77/80；conic kind 10、repeating 22/23 退休、unit context、bg-layer info 表 stride 12 f32）；M379 JS 测试接受 StyleRecord v2 rev2；M382 core `dist-v2/v3/v4` 再重编带入 M378 render kernel（feature-off）。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化；S3a/S3b 未做）；Web/wx/tools 默认核心仍 `dist-v3`（`dist-v4` 为默认-off profile，M375 后 loader/gate 接受 [3,4]）；`render-plan-core` 仍拒绝 StyleRecord v2 rev2（`schema-rev-unsupported`，W3.5 S5/S6 潜在门）；M369 后 style kernel 4 dist 与 render kernel dist 已带入 rev2 内核。
> - **在途（未合入 `c7707d00`，不预写）**：**M381**（S2i Stage B kernel instance-range，active，无提交）、**M383**（W3.5 S5 render-plan-core v2-only staging，completed 待评审，分支尖 `67ca90d8`，未合入）、**M384**（ABI 4 测试债 layout mask，active，无提交）、**M385**（本 docs 同步）。只读 survey 台账 merged、零 diff：**M380**（S3a 就绪复核，base `ff890da9`；报告两条陈旧红测，本任务核对 `c7707d00` 树两处断言仍在、未复跑）、M348/M352/M353/M356/M357/M358。
> - **路线图（下一波，按 M380 survey）**：S2h 全闭（S2h-4 M363 已合入）；S2d/S2e adapter 已合入并随 ABI 4 可达；S2f 内核切片（M378）已合入默认-off 且 M382 已带入 core v2/v3/v4；W3.5 S5（M383 completed 待评审）→ S6；S3a 翻默认剩余清单 = s2d parity 改绑 `dist-v4`、Web boot/wx-build/package-gate 默认核心翻 `dist-v4`、两条陈旧红测、AD-vis adapter parity、S3a 翻默认切片本身（`runtime.mjs`/`assembly.mjs` 默认与转发、boot diagnostics、wx S3b 决策与测试更新）；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **核对差异披露**：本任务首次落笔 base 为 `32c628ab`（M375），随后 `audit-tower-base` 前进至 `c7707d00`（合入 M382 `a765f090`，core `dist-v2/v3/v4` 各 −57 B、`.br` 变化），本 worktree rebase 到 `c7707d00` 后重新实测全部 dist 并改写本块数字；M383 于 22:05:40 提交 `67ca90d8`（未合入）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1r / `docs/11` §0.1p 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量 `node --test`/浏览器（只跑 smoke 6/6、`git diff --check`）。

> **【2026-12-30 终态收敛第九波次同步（M373，wave9，as-of base `2da5f651162838c4166eec7c9526a22e866a4f10`，ADR-032；已被上方 M385 wave10 状态块 supersede，历史行保留；本条 supersede 上方 M350 wave8 状态块中 `4bf92825` 产物数字与「M345–M354 在途」，历史行保留）】**
>
> - **产物（`2da5f651` 实测【代码实证】）**：本轮新增 core **ABI v4 `dist-v4`**（`abi-v4 = ["abi-v3", "audit-render-plan-kernel/abi-v5"]` 默认-off）且 render kernel 独立 dist 变化（M346 r1）。统一核心 v1 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`，未变）+ `.br` **478,937 B**（`90effde6…8b8f`）；ABI v2 `dist-v2` **2,352,248 B / 159 exports / abi 2 / caps `0xffe`**（`d709ac69…f54a`，未变）+ `.br` 592,735 B；ABI v3 `dist-v3` **2,397,872 B / 178 exports（175 函数 + 3 linker）/ abi 3 / caps `0x1ffe` / handoff abi 1**（`de5f9f04…d939`，未变；M349 收紧 JS/gate 校验为 176 required / 178 allowed）+ `.br` 603,194 B；**ABI v4 `dist-v4` 2,433,006 B / 196 exports（193 函数 + 3 linker；render 73 = v3 55 + S2e 13 + S2d 5；style 20 必需）/ 0 imports / abi 4 / caps `0x7ffe`（bit13 `CAP_RENDER_FILTERS_GROUPS` 0x2000、bit14 `CAP_RENDER_RESOURCES` 0x4000）/ handoff abi 1**（`862eb0e4…5d67`）+ `.br` **611,149 B**（`e76bc8d4…d4b2`）；独立 dist：布局 1,021,470 / 37（未变）、样式 696,542/703,153/722,038/728,647 B（18/20/21/23，未变）、渲染计划 **165,864 B / 46**（`dd5ee027…c2e1`，M346 r1 重编；`abi-v4` 68/71、`abi-v5` 73/76 仍默认-off）、字体 197,284 / 18、ust1 216,960 / 14、hit 62,450 / 14、svg 274,299 / 12、anim 469,859 / 15；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 188 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,327 `.test.mjs` / 1,376 `.mjs`**）、`reports/` 23 目录 / 278 文件、`docs/` 17 篇。
> - **已合入（`4bf92825..2da5f651` 16 merge + 18 非 merge = 34 提交：M350 docs 自身 + M345/M346/M347/M349/M351/M354/M355/M359/M360/M361/M362/M364/M365/M366/M367）**：M345 S2h-3 host-sampled animation contract + `host-animation-sampler.mjs`（`input.hostSampledAnimation`、单一持久 anim kernel session、ANC1/ANM1）；M346 KG-vis visibility hidden/collapse 内核切片（word 87 `VISIBILITY` 枚举 0/1/2、feature 15 退休、hidden 跳自身绘制与 paint-only SideRef 112/113/114/119，独立 render kernel dist 165,864 B，统一核心 v1–v3 未重编）；M347 W3.5 S3 style-kernel 渲染解锁（移除 `styleKernelRenderUnsupportedError`，`styleKernelMode='kernel'` 可渲染）；M349 core v3 content-info 176 required / 178 allowed；M351 规范 AIR1 容器读取器单一事实源（`wx-entry.mjs` `openAir1Container`、`air1-container.mjs` import 包装）；M354 wx-air-boot 严格选项白名单 `WX_AIR_BOOT_OPTION_KEYS`；M359 engine bundle 去 `globalThis` attach 且 BigInt 字面量 fail-closed；M360/M364 wx ES2018 host-global 修复 + `buildProfileSets`；M366 provider/shorthand 动画行合成与 ANC1 pause 条目；M367 core ABI v4 聚合 render profile（`dist-v4`，render 73、style 20 必需、caps `0x7ffe`）；M355/M361/M362/M365 wx 测试迁移。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化；S3a/S3b 未做）；Web/wx/tools 默认核心仍 `dist-v3`（`dist-v4` 默认-off）；wx 侧 M351/M354/M359/M360/M364 已合入；M349 后 `wx-wasm-loader`/`package-gate` 为 176 required / 178 allowed。
> - **在途（未合入 `2da5f651`，不预写）**：**M363**（S2h-4 runtime kernel-mode host animation sampling，completed 待评审，尖 `5430673b0`）、**M368**（S2d adapter resources/images staging，completed 待评审，尖 `b3f491529`，已 rebase 到 `2da5f651`）、**M369**（W3.5 S4b style record rev2 slots，active，无提交）、**M370**（AD-baked percent-transform adapter，completed 待评审，尖 `3ba841884`）、**M371**（wx abi4 test debt cleanup，active，无提交）、**M372**（style hygiene document token fix，completed 待评审，尖 `1c38c2ca2`）、**M373**（本 docs 同步）。只读 survey 台账 merged、零 diff：M348/M352/M353/M356/M357/M358。
> - **路线图（下一波）**：W3.5 S1（M308）/S2（M340）/S3（M347）/S4a（M309）已合入，S4b（M369 active）→ S5 → S6 待派生；S2h S2h-1（M307）/S2h-2（M305）/S2h-3（M345）/S2h-5（M306）已合入、S2h-6 相关 provider/shorthand 合成与 ANC1 pause（M366）已合入、S2h-4（M363 待评审）未合入；S2b（M315）已合入；S2d 内核切片（M335 `abi-v5`）+ core 聚合（M367 `dist-v4`）已合入默认-off，adapter S2d-3（M368 待评审）未合入；S2e 内核 `abi-v4`（M297）+ core 聚合（M367）已合入默认-off，S2e-4 adapter 未派生；未分配门 visibility 内核切片（M346）已合入独立 dist（统一核心重编未做）、percent-transform（M370 待评审）未合入；S3a 翻默认前仍被 S2h-4/S2d adapter/统一核心重编阻塞；MoonBit 见 `DECISIONS.md` OI-001（WX WASM-GC 当前不可用，维持 Rust 主线）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1q / `docs/11` §0.1o 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量 `node --test`/浏览器（只跑 smoke 6/6、`git diff --check` 与定向复跑）。

> **【2026-12-30 终态收敛第八波次同步（M350，wave8，as-of base `4bf9282550f4aeac2eb3b93e7f020d61fe922bbe`，ADR-032；已被上方 M373 wave9 状态块 supersede，历史行保留）】**
>
> - **产物（`4bf92825` 实测【代码实证】）**：本轮**无 dist 变化**（`git diff --name-status 62d7d6af..4bf92825 -- 'crates/**/dist*'` 为空）。v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`）＋ `.br` **478,937 B**（`90effde6…8b8f`）；**ABI v2 `dist-v2`** **2,352,248 B / 159 exports / 0 imports / abi 2 / caps `0xffe`**（`d709ac69…f54a`，`anim-v2` 已链接）＋ `.br` **592,735 B**（`8f951ff2…410b`）；**ABI v3 `dist-v3` 2,397,872 B / 178 exports（175 函数 + 3 linker；style 20 含 content-info）/ 0 imports / abi 3 / caps `0x1ffe` / handoff abi 1**（`de5f9f04…d939`）＋ `.br` **603,194 B**（`4f8af4b3…0523`）；独立 dist：布局 **1,021,470 B / 37**（M271）、样式 **696,542 B / 18**（M309 重编；四变体 696,542/703,153/722,038/728,647 B，导出面 18/20/21/23 不变）、渲染计划 **165,656 B / 46**（M268；M297 `abi-v4` 与 **M335 `abi-v5 = ["abi-v4"]` 均默认-off**，`abi-v5` 开启时 73 函数 / 76 exports、roles 13/14/15、`TEXTURE_QUAD` kind 4、word 119 `ImagesRow`，已提交 dist 仍 feature-off）、字体 197,284 B / 18、ust1 216,960 B / 14、hit 62,450 B / 14、svg 274,299 B / 12、anim 469,859 B / 15；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 187 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（**1,319 `.test.mjs` / 1,368 `.mjs`**）。
> - **已合入（`62d7d6af3..4bf92825` 5 merge + 9 非 merge = 14 提交）**：M335 render kernel S2d `abi-v5` 默认-off 内核切片（`src/s2d.rs` 846 行、`plan.rs` +761、`core_embed.rs` +190、`ABI.md` +324、Rust `abi_v5.rs` 1,484 行、JS `abi-v5-images.test.mjs` 891 行；core profile 接线与 S2d-3 adapter 未做）；M315 render adapter S2b 伪元素 staging（4 提交；`render-plan-core.mjs` +1,134 行，node kind 2 行、features 25–29、role 8 `pseudo-content`、移除 `STAGING_UNSUPPORTED_PSEUDO` pre-scan、`render-plan-core-pseudo.test.mjs` 1,269 行）；M340 W3.5 S2 runtime v2-native style access（`runtime.mjs` +155 行，`readStyleRecordV2Metrics`/`hasV2StyleSource`/`styleOfV2Inherited`、`layoutTree` 透传 v2 getters、`runtime-v2-only-frame.test.mjs` 603 行）；M341 wx-build probe-only 路径退役（`resolveBuildMode` 默认 `'engine-bundle'`，唯一真实构建 = engine bundle + 规范统一核心对，`--probe-only` 仅显式证据/测试开关，`wasmSource`/`wasmUrl` 单值别名退役，去 `globalThis` 回退，探针 host 只用 `WXWebAssembly`）；M339 wave7 文档同步。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化；S3a/S3b 未做）；wx 侧 M306 anim adapter 绑定仍仅 L1 mock 证据（L3/L4 未验）；`wx-wasm-loader` 173 required / 178 allowed、known `0x1ffe`、required `0x111e`（M349 active 收紧 content-info 为 178 必需）。
> - **在途（未合入 `4bf92825`，不预写）**：**M345–M354** 共 10 个 active（M345 S2h-3 host-sampled animation contract + sampler；M346 KG-vis visibility kernel；M347 W3.5 S3 assembly unlock（deps M345）；M348 core profile abi-v4/v5 聚合 survey；M349 core-require-content-info-178；M350 本 docs 同步；M351 wx AIR1 container parity pin；M352 GEOM Rust 迁移 survey；M353 TEXT-1 Rust 迁移 survey；M354 wx-air-boot strict option allowlist）。
> - **路线图（下一波）**：W3.5 S1（M308）/S2（M340）/S4a（M309）已合入，S3（M347 active）→ S4b → S5 → S6 待派生；S2h S2h-1（M307）/S2h-2（M305）/S2h-5（M306）已合入，S2h-3（M345 active）/S2h-4/S2h-6 待派生；S2b（M315）已合入；S2d 内核切片（M335 `abi-v5`）已合入默认-off，adapter S2d-3 + core profile 待派生（M348 survey active）；S2e 内核 `abi-v4` 已合入默认-off，S2e-4 adapter + S2e-5 core profile 待派生；未分配门 visibility 15（M346 active）与 percent-transform（AD-baked）按 M303；S3a 翻默认前仍被 S2h/S2d adapter/S2e adapter/未分配门阻塞；S5 删除序列按 M276/M321；S5-7 稳定化阶段；wx 加载/构建链 M336/M341 已合入，M351/M354 active（M342 S3a 就绪复核已 merged）；JS 计算 Rust 迁移 survey M352/M353 active。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1p / `docs/11` §0.1n 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量 `node --test`/浏览器（只跑 smoke 与 `git diff --check`）；在途分支声明数字未复跑、不预写。

> **【2026-12-30 终态收敛第七波次同步（M339，wave7，as-of base `62d7d6af330de8eeff4edb4a6ea23bbcb6d2b54e`，ADR-032；已被上方 M350 wave8 状态块 supersede，历史行保留）】**
>
> - **产物（`62d7d6af3` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`，未变 M295 重编）＋ `.br` **478,937 B**（`90effde6…8b8f`）；**ABI v2 `dist-v2`** **2,352,248 B / 159 exports / 0 imports / abi 2 / caps `0xffe`**（`d709ac69…f54a`，M331 重编；`anim-v2` 已链接）＋ `.br` **592,735 B**（`8f951ff2…410b`）；**ABI v3 `dist-v3` 2,397,872 B / 178 exports（175 函数 + 3 linker；style 20 含 content-info）/ 0 imports / abi 3 / caps `0x1ffe` / handoff abi 1**（`de5f9f04…d939`，M331 重编）＋ `.br` **603,194 B**（`4f8af4b3…0523`）；独立 dist：布局 **1,021,470 B / 37**（M271）、样式 **696,542 B / 18**（M309 重编；四变体 696,542/703,153/722,038/728,647 B，导出面 18/20/21/23 不变）、渲染计划 **165,656 B / 46**（M268；M297 增默认-off `abi-v4 = ["abi-v3"]`，开启时 68 函数 / 71 exports、roles 11/12 group markers，已提交 dist 仍 feature-off）、字体 197,284 B / 18、ust1 216,960 B / 14、hit 62,450 B / 14、svg 274,299 B / 12、anim 469,859 B / 15（M295 重编）；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 187 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,316 `.test.mjs` / 1,365 `.mjs`）。
> - **已合入（`eadcdd9ba..62d7d6af3` 28 merge + 32 非 merge = 60 提交）**：M307 core 启用 `anim-v2` 并重编（v2 2,349,007 / v3 2,394,631 B）→ M331 以 M309 style kernel 再确定性重编 v2/v3（2,352,248 / 2,397,872 B）；M297 render S2e `abi-v4` 内核切片；M305 anim adapter ANC1/ANM1 + feature probe；M308 W3.5 S1 纯 JS 叶模块 `style-record-v2-normalize.mjs`（1,893 行，`render-plan.mjs` 净 −906 行（+140/−1,046，合计 1,186 行变动））；M309 style kernel extras-only fail-closed（行错误 2 `NODE_ERR_UNSUPPORTED`）+ facade getters + 4 dist 重编；M311 `kernel-rules.mjs` ES2018 数值分隔符修复；M312 wx package-gate content-info 可选全有或全无组；M320 S3a render-plan fail-closed telemetry（runtime 计数 + boot diagnostics + wx `getStats()`，仅 L1 证据）；M323 wx-entry 严格选项白名单 `WX_ENTRY_BOOT_OPTION_KEYS`（103 键）+ FAF1 v2-only；M324 wx-air-font 自加载退役（仅预注入 `coreExports`）；M325 wx package-gate / M326 wx-build / M329 wx-wasm-loader 规范 `audit-wasm/audit_core.wasm(.br)` 路径规则（M329 另删死命名空间投影）、M336 wx loader/boot 退役环境性字节兜底并收缩 passthrough 键/合并 core provenance；M327 wx-ir-audit `no-es2019-builtins`；M313/M316/M318/M319/M332/M333/M334/M337/M338/M343/M344 测试护栏迁移；M317 wave6 文档同步；survey M321/M322/M328/M330/M342 零 diff。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化；S3a/S3b 未做）；wx 侧 M306 anim adapter 绑定仍仅 L1 mock 证据（L3/L4 未验）；`wx-wasm-loader` 173 required / 178 allowed、known `0x1ffe`、required `0x111e`。
> - **在途（未合入 `62d7d6af3`，不预写）**：M315 S2b 伪元素 staging（completed 待评审，尖 `867e9d481`，2 提交）；M335 render kernel S2d `abi-v5`（active，无提交）、M340 W3.5 S2（active，无提交）、M341 wx-build probe-only 路径退役（active，无提交）。（M339 r1 返工追记：as-of `62d7d6af3` 之后 base 已合入 M335 `e05da43b1`、M315 `0a09d3bff`、M340 `2bd3baf0c`；M341 completed 待评审（尖 `b0af8d4e0`）未合入；未预写上述合入结果。）
> - **路线图（下一波）**：W3.5 S1（M308）/S4a（M309）已合入，S2 M340 active，S3 assembly unlock → S4b → S5 → S6 待派生；S2h S2h-1（M307）/S2h-2（M305）/S2h-5（M306）已合入，S2h-3 render-plan-core host-sampled contract + sampler、S2h-4 runtime 集成、S2h-6 provider/pause 待派生；S2b 合入 M315 后复核；S2d 按 M290（M335 active）；S2e 派生 S2e-4 adapter + S2e-5 core profile 决策；未分配门 visibility 15（KG-vis）与 percent-transform（AD-baked）按 M303；S3a 翻默认前仍被 S2b/S2d/S2h/未分配门阻塞；S5 删除序列按 M276/M321；S5-7 稳定化阶段；wx 加载/构建链 M336 已合入、M341 active（M342 S3a 就绪复核已 merged）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance，不换算时延；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1o / `docs/11` §0.1m 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量 `node --test`/浏览器（只跑 smoke 6/6 + `git diff --check`）；在途分支声明数字未复跑、不预写。

> **【2026-12-30 终态收敛第六波次同步（M317，wave6，as-of base `eadcdd9ba31457ce007589b031a85d1ea47581aa`，ADR-032；本条 supersede 上方 M300 状态块中 `668d7319a` 产物数字与「M295–M304 在途」，历史行保留）】**
>
> - **产物（`eadcdd9ba` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,760,881 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `82c23ace…76fc`，M295 重编）＋ `.br` **478,937 B**（`90effde6…8b8f`）；**ABI v2 `dist-v2`** **2,338,256 B / 159 exports / abi 2 / caps `0xffe`**（`51b91d51…10d`，**pre-M307**）＋ `.br` **589,053 B**（`0c187dd8…06e2`）；**ABI v3 `dist-v3`** **2,383,881 B / 178 exports（175 函数 + 3 linker；arena 7 / layout 44 / style 20（17 abi-v3 + 3 content-info）/ render 55 / font 15 / hit 11 / svg 9 / anim 12 / core 2）/ abi 3 / caps `0x1ffe`（`CAP_ARENA_HANDOFF 0x1000`）/ handoff abi 1 / segment_count 0**（`54f6bb56…7474`，M295 重编）＋ `.br` **599,633 B**（`64765230…1fa5`）；`abi-v2`/`abi-v3` feature 默认 off（`abi-v3` implies `abi-v2` + layout/render/style `abi-v3` + style `content-info`），**Web/wx/tools 运行时默认 `dist-v3`（M256；M289 接受 175/178 exports，content-info 三导出全有或全无）**。独立 dist：布局 **1,021,470 B / 37**（`11f74d41…`，M271；导出面 34/40/44 冻结）、样式 **693,110 B / 18**（`3e63d10f…`，M272 r1；`dist-v3` 699,721 B / 20、`dist-content` 718,614 B / 21、`dist-content-v3` 725,215 B / 23）、渲染计划 **165,656 B / 46**（`1c47c53e…`，M268 S2c；abi-v2 52/55、abi-v3 55/58 面不变）、字体 197,284 B / 18、`audit-ust1` 216,960 B / 14、hit **62,450 B / 14**（M277）、svg **274,299 B / 12**（M278）、anim **469,859 B / 15**（M295 重编，`7791d311…`）；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 186 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,309 `.test.mjs` / 1,356 `.mjs`）。
> - **已合入（`668d7319a..eadcdd9ba` 7 merge + 8 非 merge = 15 提交）**：M295 三 profile core 重编（带入 M271/M272/M268 内核）+ anim-kernel `#[path]` style contract include 重编、M296 render S2i-0 f64 halo alpha reattach + renderer 边界 parity、M300 wave5 文档同步、M302 style-bridge/kernel-resolver parity 对齐 M272、M306 wx-air-boot 绑定 anim kernel adapter（`CAP_ANIM` 门 + 属主 teardown）、M310 render-plan-bridge ITEM_OFF 68–71 解码、M314 wx-prebaked-rules 测试迁移；survey M298（W3.5 S1–S6）/M299（S2h S2h-1..6）/M301（font authority 测试合同）/M303（visibility KG-vis + percent-transform AD-baked 未分配门）/M304（S2i Stage B 重设计）台账 merged（零 diff，报告未入库）。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`styleKernelMode` 默认 `'js'`、`renderPlanFallback` 默认 null/off（本轮无变化）；wx 侧动画采样已绑定内核适配器（M306；仅 L1 mock 证据，L3/L4 未验）。
> - **在途（未合入 `eadcdd9ba`，不预写）**：M297 render S2e `abi-v4` filters/groups（active，尖 `668d7319a`）、M305 anim adapter anim-v2（active，尖 `668d7319a`）、**M307 core anim-v2 重编（completed 待评审，尖 `f02d235ca`，未合入不写重建后体积/sha）**、M308 W3.5 S1 render-plan v2 normalize（active，尖 `b470a7f8f`）、M309 W3.5 S4a style kernel fail-closed/facade getters（active，尖 `f55c5f3ed`）、**M311 style kernel rules numeric separators（completed 待评审，尖 `40dca56e8`）**、**M312 wx package-gate content-info optional（completed 待评审，尖 `1d06fea0c`）**、M313 web boot harness FontAsset（active）、M315 S2b 伪元素 staging（active，尖 `f39527859`）、M316 air-runtime stale harness（active，尖 `f39527859`）；tower 台账另见 active M318–M322。
> - **路线图（下一波）**：W3.5 S1–S6 按 M298（S1=M308、S4a=M309 在途；S2 runtime v2-native、S3 assembly unlock、S4b rev2 slots、S5 render-plan staging、S6 退休待派生）；S2h 按 M299（S2h-1=M307、S2h-2=M305 在途、S2h-5=M306 已合入；S2h-3 render-plan-core host-sampled contract + sampler、S2h-4 runtime 集成、S2h-6 provider/pause 待派生）；S2b 伪元素 staging（M315 在途）；S2d images/SVG/object-fit（未派生，按 M290）；S2e filters/groups（M297 在途）；S2i Stage B 内核化（M304 重设计 per-item instance-range 表，待 M297 合入后派生，保留 renderer repack 为 S3a 迁移合同）；未分配门 visibility 15（KG-vis 内核切片）与 percent-transform（AD-baked adapter-only 切片，M296 合入后可做）；S3a 翻默认前仍被 S2h/S2b/S2d/S2e/未分配门阻塞，S3a 保持 `styleKernelMode='js'`、`renderPlanFallback` off；S3b/S4/S5/S5-7 依次收尾；**MoonBit**：`DECISIONS.md` OI-001 评估记录，WX WASM-GC 当前不可用，维持 ADR-030 Rust 主线、不启动迁移。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1n / `docs/11` §0.1l 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量测试（只跑 smoke 6/6 + `git diff --check`）。

> **【2026-12-30 终态收敛第五波次同步（M300，wave5，as-of base `668d7319a2e846ff0148bfabc0971415dbef4ccb`，ADR-032；本条 supersede 上方 M263 状态块中 `6ac5cc6` 产物数字与「M259–M262 在途」，历史行保留）】**
>
> - **产物（`668d7319a` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,730,941 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `9206717d…4d67`，M267 重编）＋ `.br` **469,102 B**（`61d3a09b…0eb8`）；**ABI v2 `dist-v2`** **2,304,056 B / 159 exports / abi 2 / caps `0xffe`**（`f27cdc9a…5c94`）＋ `.br` **580,357 B**（`e939188a…690f`）；**ABI v3 `dist-v3`** **2,349,561 B / 178 exports（175 函数 + 3 linker；arena 7 / layout 44 / style 20（17 abi-v3 + 3 content-info）/ render 55 / font 15 / hit 11 / svg 9 / anim 12 / core 2）/ abi 3 / caps `0x1ffe`（`CAP_ARENA_HANDOFF 0x1000`）/ handoff abi 1 / segment_count 0**（`2ab359ec…e6d5`，M289 重编）＋ `.br` **589,652 B**（`5a99cf82…a97c`）；`abi-v2`/`abi-v3` feature 默认 off（`abi-v3` implies `abi-v2` + layout/render/style `abi-v3` + style `content-info`），**Web/wx/tools 运行时默认 `dist-v3`（M256；M289 接受 175/178 exports，content-info 三导出全有或全无）**。独立 dist：布局 **1,021,470 B / 37**（`11f74d41…`，M271；导出面 34/40/44 冻结）、样式 **693,110 B / 18**（`3e63d10f…`，M272 r1；`dist-v3` 699,721 B / 20、`dist-content` 718,614 B / 21、`dist-content-v3` 725,215 B / 23）、渲染计划 **165,656 B / 46**（`1c47c53e…`，M268 S2c；abi-v2 52/55、abi-v3 55/58 面不变）、字体 197,284 B / 18、`audit-ust1` 216,960 B / 14、hit **62,450 B / 14**（M277）、svg **274,299 B / 12**（M278）、anim **469,859 B / 15**（M279）；`crates/` 11 个 crate；资产计数 `src/` 25 目录 / 186 `.mjs`、`tools/` 34 目录 / 232 文件、`test/` 69 子目录 + smoke（1,307 `.test.mjs` / 1,354 `.mjs`）。
> - **已合入（`6ac5cc6..668d7319a` 28 merge + 33 非 merge = 61 提交）**：M259 render-plan S1 adapter + `renderPlanMode` opt-in、M260 assembly `styleKernelMode` opt-in、M261/M267 core 重编、M262 render S2a mirror/halo contract、M263 文档同步、M264 SCT1 解码 + facade 优先内核 content、M265 wx 去 v3 命名空间投影、M266/M269/M275 模式全链透传（默认仍 js/off）、M268 render S2c 文本装饰/selection/省略号/文字渐变（feature 29）、M270 anim adapter ABI v2/v3、M271 layout text gaps、M272 style facade 收口 + 4 style dist 重编 + emit word119 M255 policy、M273/M291/M292 FontAsset 单一度量权威并移除 `metricsProvider`/`strictFontAsset`、M274/M286 hit-test 退役、M277/M278/M279 hit/svg/anim parity 与 `anim-v2`、M280/M282/M283/M287 清理/测试/映射、**M289 core v3 启用 content-info（175 函数 / 178 exports）**；survey M276（S5 删除图）/M281（S2i）/M284（content-info 方案）/M285（S2e）/M288（S5-F FONT_ADVANCES）/M290（S2d）/M293（S2f）/M294（S3a）台账 merged（零 diff，报告未入库）。
> - **默认与 opt-in（未翻默认）**：`renderPlanMode` 默认 `'js'`、`'kernel'` opt-in（M259/M266/M269/M275；`renderPlanFallback` 默认 off）；`styleKernelMode` 默认 `'js'`、`'kernel'` opt-in（M260/M269/M275；kernel 模式 `renderFrame` fail-closed，W3.5 待做）。
> - **在途（未合入 `668d7319a`，不预写）**：**M295** core 重编（completed 待评审，分支尖 `df52a724a`，非 base 祖先，未合入不写重建结果）、**M296** render S2i-0 halo alpha 与边界 parity（active）、**M297** render S2e `abi-v4` filters/groups（active）、**M298** survey W3.5（active）、**M299** survey S2h（active）、**M301–M304** active（survey font authority 测试合同、style bridge resolver parity、survey unassigned gates visibility 15 + percent-transform、survey S2i Stage B）。
> - **路线图（M294 S3a）**：S3a 翻默认前必需 **S2h（最高优先硬阻塞：word 116 覆盖 animations+transitions、默认 transitionRegistry 恒激活、4 款扫描游戏均有关键帧）**、**S2b 伪元素 adapter staging**（内核 kind 2 已合入但 adapter 仍 `STAGING_UNSUPPORTED_PSEUDO`）、**S2d images/SVG/object-fit**（clash-royale/boxhead 真实 `<img>`/`<svg>`）、**S2e filters/groups/mix-blend**（M297 `abi-v4` 在途）；**未分配门 visibility 15 + percent-transform 预扫**（M303 survey 在途）；可延后 **S2f**（M293 survey）/ **S2g 3D** / **S2i**（M281 survey；M296 Stage A 在途、M304 Stage B survey）/ **S0b 残项**（M272 已补 Rust emit policy，需 core 重编带入）。S3a 仅翻 `renderPlanMode`（runtime 与 assembly 默认必须同提交），保持 `styleKernelMode='js'`、`renderPlanFallback` off，要求目标游戏轨迹 fail-closed 率 0；S3b wx 顺序、S4 去 fallback、S5 删 JS render-plan body/bridge（M276 删除图，oracle 留 test-only）、S5-7 稳定化。**MoonBit**：`DECISIONS.md` OI-001 评估记录；WX WASM-GC 当前不可用（官方未声明支持、无 `WebAssembly.Module`/`compile`），现阶段维持 ADR-030 Rust 主线、不启动迁移，保留权衡与复评条件。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance；无自设普通分包 4 MiB 预算（仅官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限，ADR-029）；`docs/09` §0.1m / `docs/11` §0.1k 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量测试（只跑 smoke 6/6 + `git diff --check`）。

> **【2026-12-30 终态收敛第三波次同步（M263，as-of base `6ac5cc67909a46a1fcbf5b76b94f5fcea29971d7`，ADR-032；本条 supersede 上方 M246 状态块中 `e415afee4` 产物数字与「M240–M245 在途」，历史行保留）】**
>
> - **产物（`6ac5cc6` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,722,438 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `133a6637…2238`，M257 重编）＋ `.br` **466,548 B**（`28870d22…b0c0`）；**ABI v2 `dist-v2`** **2,293,158 B / 159 exports / abi 2 / caps `0xffe`**（`9ca21802…4e85`）＋ `.br` **575,349 B**（`df3fb8fc…e5b`）；**ABI v3 `dist-v3`** **2,315,944 B / 175 exports（172 函数 + 3 linker；arena 7 / layout 44 / style 17 / render 55 / font 15 / hit 11 / svg 9 / anim 12 / core 2）/ abi 3 / caps `0x1ffe`（`CAP_ARENA_HANDOFF 0x1000`）/ 7 `air_arena_*`**（`c0c563eb…132`，M257 重编）＋ `.br` **581,686 B**（`0e6578f9…62a`）；`abi-v2`/`abi-v3` feature 默认 off，**Web/wx/tools 运行时默认已切 `dist-v3`（M256）**。独立 dist：布局 **1,015,696 B / 37**（`343763df…`，M247；`e415afee4` 的 1,015,999 B 已过时）、样式 **687,690 B / 18**（`bfe4e410…`，M252；另有 `dist-v3` 694,301 B / 20、`dist-content` 713,194 B / 21、`dist-content-v3` 719,794 B / 23）、渲染计划 **134,954 B / 46**（`ce437a02…`，M258 pseudo slice）、字体 197,284 B / 18、`audit-ust1` 216,960 B / 14、hit 62,473 B / 14、svg 272,233 B / 12、anim **468,851 B / 15**（`214b1e0e…`，M244 重编），均 0 imports；`crates/` 11 个 crate。
> - **已合入（`e415afee4..6ac5cc6` 17 merge + 20 非 merge = 37 提交）**：M240 BoxExtras Wave C（`computedBox` 单源，27→18 live 字段 + 9 退役名，legacy `getBoxExtras` 派生保留）、M242/M247 layout abi-v3 consumer/producer（44 导出、9-kind `publish_batch`）、M243 render abi-v3 consumer（rev1 接受 gated abi-v3）、M244 core 重编 + anim grid.rs 修复、M245 style abi-v3 producer、M246 文档同步、M248 AST1 media/state context（bit3）、M249 bridge gridTracks/5-pool + AST1 safe-area、M250 style kernel-resolver facade stage1、M251 core ABI v3 + `dist-v3`、M252 style content/counters + SCT1、M253 render-plan default cutover survey（零 diff，报告未入库）、M254 JS 桥消费 handoff 段、M255 word119/host-owned 词合同、M256 Web/wx/tools 切 ABI v3 `dist-v3` + 5 adapter 接受 ABI 3、M257 三 profile core 重编、M258 render kernel pseudo node kind 2 slice（134,954 B，features 25–28）。
> - **在途（未合入 `6ac5cc6`，不预写）**：M259 render-plan-core adapter + `renderPlanMode` opt-in（completed pending review，尖 `7e932d1af`，merge-base `7cc924bfb`）、M260 assembly `styleKernelMode` opt-in（completed pending review，尖 `37d385175`，merge-base `7cc924bfb`）、M261 core 重建带 M258（completed pending review，尖 `04faff791`，merge-base `6ac5cc6`；分支声明 v1 1,730,856 / v2 2,303,020 / v3 2,325,915 B 未合入）、M262 render kernel mirrors/text-shadow halo S2a（active，尖 `6ac5cc6` 无提交）。ABI v3 handoff **S5-0/S5-0b/S5-1/S5-2a/S5-2b/S5-3/S5-5/S5-6 已合入，S5-7（retire AIRS + legacy core paths）稳定化阶段待做**；`content-info` 默认 off 未进 core；Rust style-kernel `emit.rs` word119 与 M255 JS 合同分歧未修（backlog）。
> - **诚实边界**：M1/M2 正式 `windowValid=true` 硬门、M3、L3/L4 仍未通过/未验；体积/sha 仅 provenance；`docs/09` §0.1l / `docs/11` §0.1j 为完整台账与证据；本任务按 ADR-032 未跑 cargo/全量测试（只跑 smoke 6/6 + `git diff --check`）。
>
> - **M1496** 18 格对局 AIR vs 原版黄金图 Chrome 对拍：因采集墙钟过慢与超时已于 2026-12-29 由 Chief 标记 `paused`（worker `timed_out`），**18 格完整对拍未产出**。

> **【ADR-030 终态愿景：重 Rust 轻 JS（2026-12-29 用户决策）】** 引擎终态的计算与状态内核（样式解析/级联、选择器匹配、`StyleRecord v2` 发射、布局、字形 shaping/度量、render-plan/打包/diff、几何/裁剪/SVG 序列化、实例批数据准备、图集/资源规划等）归入 Rust→WebAssembly，向「持久 Rust 核心（vnode/style/layout/render-plan 常驻 wasm 线性内存）+ 零拷贝 typed-array ABI」收敛；JS 只保留不可回避的宿主薄壳（WebGL2 `gl.*` 与 GLSL 编译、canvas 文字栅格、`wx.*`/DOM/事件/网络/FS 桥、游戏可见的最小 `VirtualDocument` 对象层）。新增计算逻辑默认 Rust crate + wasm，不在 JS 层重复实现；按真实 Chrome profiling 驱动分阶段迁移（先 `.wasm.br` + profiling 再逐热点 PoC），不承诺 wasm 一定更小、不做一次性全量重写。详见 ADR-030。
> **【2026-12-29 P6 持久核心统一计划增补（M108，as-of Tower 基线 `0c419b9b`）】** ADR-030 的计算内核收敛在 P6 落地为工程计划（详见 [`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md)）：四独立 Rust wasm（布局 882,801 B／37 导出、样式 536,591 B／18、渲染计划 121,888 B／46、字体 188,465 B／18，均 0 imports【代码实证】）收敛为一份持久 cdylib `crates/audit-core`、单一线性内存、112 项导出契约（四命名空间前缀原样保留＋`air_core_abi_version/capabilities`）； staging 为布局＋样式先行、渲染计划＋字体随后，每步 parity 门后才切 JS 默认路径。在途任务 M94（建仓＋`ABI.md` 契约）、M95（布局 rlib 嵌入）、M109（`.wasm.br` 加载回退）、M110/M111（报告校验与导出面门）、M112（SST1×AIRS 边表统一＋字体度量单一权威＋共享 arena 设计）、M113/M114（布局/渲染注入臂）。本条仅登记计划坐标，不改变 Phase B/C/D/E 状态行与 §6 退役清单，不预写统一核心的体积与耗时结论。
> **【2026-12-29 Tower 第二波次增补（M61，as-of 基线 `audit-tower-base = 027769bb71d0bdbf4659a57f4c5f76acc89bec20`；本条 supersede 上方状态栏与 M18 增补中「M1/M5/M12/M15 在途、crates 三个、布局 wasm 813,246 B」等当期表述，`Fzcpp/audit main` wave3 历史行保留作快照）】** `ab30befb` 之后 Tower 基线 `--first-parent` 合入 18 个 merge（【代码实证】，`git log` + `git ls-tree` + Node `WebAssembly.Module.exports/imports` + `sha256sum` 于 `027769bb` 树实测）：M29 文档同步（`27ad5313`）、M36 composite 热路径（`f547ee27`）、M1 布局 v2 消费者（`eb8f0c81`）、M5 Web 预烘焙默认（`15c0d615`，仅 Tower 基线；main 口径 R-5 仍未做）、M32 vnode（`18a7f0cc`）、M30 ABBA runner（`e202e822`）、M24 canvas-host（`67559296`）、M15 Rust style kernel PoC（`2394b5b8`，**新增第四 crate** `crates/audit-style-kernel`，wasm **400,394 B / 18 exports / 0 imports**）、M19 font 宿主（`8e31178e`）、M20 FontShaper 优化（`fdea0ade`，wasm 176,642→**180,252 B**）、M47 ABBA 浏览器 executor（`ff9c401c`）、M37 render（`7700e74b`）、M12 render-plan v2 消费（`a7c55eaf`）、M45 contracts（`dd500016`）、M43 air-assembly（`bc12fa67`）、M44 web-boot 冷启（`0c633ede`）、M46 viewport-env（`45252ff3`）、M39 布局增量 Stage 1（`027769bb`，实现 `2ce886c8`；布局 wasm 813,246→**827,203 B / 37 exports / 0 imports**）。render-plan crate 仍为 M17 时点 **65,108 B / 32 exports**（M41 plan-core 扩面已交卷未合入）。在途（已交卷未合入，不记为完成）：M31 JS resolver 热路径（尖 `6548b4dd`）、M40 style slice 2（尖 `996c8ed2`）、M41 render-plan plan-core（尖 `1e0bdb42`）、M42 JS 桥 minimal dirty、M48 visual-gate final-form（尖 `b89b7f32`）；下一波次 M49 布局增量 Stage 2、M50–M63 热路径 round-2、M64 transition round-2（planned）、M65 硬件 GPU 测量 runner（planned）为计划项，本条不预写其收益。蓝图 Phase B/C/D/E 的终态目标与硬门不变：样式消费者切换在 Tower 基线已由 M1/M12 落地、main 口径仍待合入；**无 `windowValid=true` 正式窗证据，M1/M2 正式硬门仍未通过**，§6 退役清单与 §7 风险表不因本波改写。逐项 SHA 与计数见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.7.4/§0.7.4b，证据行见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §0.1e。

>
> **【2026-12-29 P6 真链接增补（M148 同步，Tower 合入尖 `a4e9bac0` / mission as-of `73b42ed1`（r2/r4 时点尖为 `659e887d`，r5 rebase 至 `audit-tower-base=a4e9bac0`，含 M136/M140/M146/M139/M141/M138 合入；本条 supersede 上方 M108 计划增补中「骨架/未链接/四独立收敛计划中」当期表述，历史行保留作快照）】** 四 kernel 已真链接进一份持久核心：`crates/audit-core/dist/audit_core.wasm` **1,498,628 B / 112 exports / 0 imports / 单 `memory`**（sha256 `087db090…cfd03`，caps `0x7e`，M115 `965def3e` + M116 SST1 v2/字符串池重编）；四独立产物同步在树（布局 886,395 B / 37、样式 544,935 B / 18（M141 rev1 emit 后）、渲染计划 122,163 B / 46、字体 188,478 B / 18，均 0 imports；另 `crates/audit-font-metrics` Rust crate（M139）已合入在树，无独立 dist wasm）【代码实证】。JS 核心库/加载器/门工具与四注入适配（M118–M120/M129–M132）、AIRS fields 18–20（M117）、M136 rev1 contracts、M141 style rev1 emit、M140 FAF1 v2 JS codec、M139 FAF1 v2 Rust crate、M146 CoreArena JS 协议、M138 Rust `CoreArena` 模块均已合入，但**运行时默认仍走旧独立产物/纯 JS 路径**（注入/opt-in）。**妥协残留（蓝图 §1.2 判死刑项尚未全部执行）**：双边表流未统一（SST1 v2 × AIRS 双 oracle，UST1 仅 M144 Stage-0 golden，M134/M135 截至 base `a4e9bac0` 尚未合入（后续状态以 Tower 台账为准））；零拷贝 arena 未接线至运行链（M146 JS 协议已合入、M138 Rust `CoreArena` 模块已合入 `a4e9bac0`，但统一核心未接线）；StyleRecord rev1 未闭环（M136 合入、M141 style emit 已合入 `1c6c86bf`，仅 M142 layout consume 截至 base `a4e9bac0` 尚未合入（后续状态以 Tower 台账为准））；字体权威未切默认（M120 适配器、M140 JS codec 与 M139 Rust crate 已合入，M143 text-layout 接线 截至 base `a4e9bac0` 尚未合入（后续状态以 Tower 台账为准））；M112 设计 survey 已 survey-merge 结案但设计文档未落盘（M137 截至 base `a4e9bac0` 尚未合入（后续状态以 Tower 台账为准））；legacy removal inventory（M145）已 survey-merge 结案但清单未落盘、未执行删除。**无 `windowValid=true` 正式窗证据，M1/M2 正式硬门仍未通过**，§6 退役清单不因本波改写，删除仍以各 Phase 零引用 grep 为凭据。逐项 SHA 与下一波次顺序见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1d 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §0.1f。
>
> **【2026-12-30 激进终态策略与 M134–M179 波次同步（M185，as-of `820de50b17d736df2b19cac7190bea61f356b865`，ADR-032；本条 supersede 上方各状态栏中「UST1/rev1/FAF1 v2/arena 未接线、默认未切」等过时表述与 `docs/13`/`docs/14` M137/M148 快照，历史行保留）】**
>
> - **工作政策（ADR-032，用户 2026-12-30 指令）**：架构优先——终态迁移期**允许回归**（如实登记 backlog，不阻塞）；**逐任务定向测试与全量 `npm test` 延后到稳定化阶段**；**wall-clock/性能/计时阈值类测试（timer ceilings、microbenchmark 等）不修、不重跑、不阻塞**；评审只阻塞**架构偏离 / 数据完整性 / 内存安全 / ABI 契约**四类；波次制每波最多 **32 个并行 worker**、每波收尾由 Tower/Chief 统一 **commit+push**；模型策略 **UnseeFast DeepSeek V4.1 Flash 1214 默认 + Unsee K3.2 Flash 视觉**；硬门数值与诚实红线不放宽，稳定化阶段恢复全部质量门。细则见 `docs/12` §10。
> - **统一核心与产物（`820de50b` 实测【代码实证】）**：`crates/audit-core/dist/audit_core.wasm` **1,523,719 B / 112 exports / 0 imports / 单 `memory`**（sha256 `c326576b5fbdb1515fc6cd2c2810edc0246aae941b6876d20d72934b6fc2c843`，M179 重编自 M175/M176/M177 arena 内核）＋ `.br` **418,773 B**（sha256 `afd42745218b45b3b5833af1e51132178226f5a0c9234fc4970101f3595b4fcf`，ratio 0.2748，M173 首落、M179 刷新，`.br` 往返逐字节一致；`air_core_abi_version()=1`、`air_core_capabilities()=0x7e`）。独立 dist：布局 898,054 B / 37、样式 554,018 B / 18、渲染计划 124,728 B / 46、字体 188,478 B / 18、`audit-ust1` 215,871 B / 14（仅 M168 parity harness，未进 112 契约）；`crates/` 8 个 crate（新增 `audit-arena`/`audit-ust1`/`audit-font-metrics`）。
> - **已合入终态收敛（M134–M179）**：① **UST1**：M134 Rust codec、M135 JS codec + ASV2 translator、M144 golden corpus（含 UST1 非规范/规范双 pin）、M168 跨语言 parity harness（44 类 `Ust1Error`、逐字节/前缀/目录/PRNG 腐蚀矩阵）；线格式为 16-word header + 12-table directory + 单 UTF-8 字符串池，**运行期非规范插入序、canonical 形态单列**（`docs/14` §2/§3 已按 M165 订正）；② **StyleRecord rev1 全链**：M136 contracts + 严格解码、M141 Rust style kernel rev1 发射、M142 布局消费 words 120–125、M151 runtime 转发 v2 side 表 + render-plan 接受 rev1、M157 JS 布局桥接受 rev1、M167 JS resolver 发射默认翻 rev1、M174 测试迁移 + bridge `schemaRev`、M178 style-kernel-bridge 输入 ensure 0 fail-closed；③ **FAF1 v2 默认**：M139 `audit-font-metrics` Rust crate、M140 JS codec、M158 布局内核解 v2 并消费 font-unit 度量、M159 JS 编码默认 v2、M160 烘焙器（font-asset-bake / browser-adapter / wx `font.faf1`）emit v2、M166 调用方迁移与 plain-object fail-closed、M171 统一 `fs_*` 适配面（`font-core-adapter` canonical）；④ **CoreArena/arena 接线**：M138→M170 抽 `crates/audit-arena` 零依赖 leaf crate + 单例（64 B 对齐 / 0 最小容量 / 64 MiB 总上限 / 固定 Font-Style-Layout-Render / 精确增长）、M169 移除 core-bootstrap 裸 `SharedArena`、M175 布局 / M176 样式 / M177 渲染输入 staging 接 arena、M179 core 重编；⑤ **BoxExtras Wave A**（M172）：render-plan 优先 v2 side rows（clipShapes/filters/backdropFilters/shadows/animations/transforms/backgroundLayers）；⑥ **移除/收尾**：M150 pr-gate CI 全量 112 导出门 + per-crate 映射、M152 删陈旧布局 probe 面、M153 删 legacy M520 render shapes/composite fallbacks、M155 退役 visual-regression overlay 与幻影 M2 opt-in 臂、M161/M162 修基线红测、M163 vnode 颜色语法去重、M171/M172/M174/M178 见上。
> - **在途（未合入 `820de50b`，不预写）**：M180 字体 kernel 输入接 arena Font 槽（分支 1 提交 `55ba1fa9`）、M181 替换 `__airMathLengths` 隐藏通道（completed 未合入，分支 `00d56a7f`）、M182 style kernel 改发 UST1 payload、M183 Web boot 默认统一核心、M184 BoxExtras Wave B（images/textExtras 行）；survey M149（过渡形态深审）/M164（CoreArena 接线计划）/M165（UST1 风格双写计划）已结案（只读零 diff，报告仅在 tower inbox）。
> - **剩余过渡形态路线图**：见 `docs/09` §0.1h（按 M149/M164/M165 波次逐项标注已落地/在途/待做：Wave 1 双轨接线与删旧多已落地；Wave 2 边表/度量/rev1/arena 已主体落地，余 M182/M180；Wave 3 默认切换仅 M183 在途，其余（Web 预烘焙默认 R-5、字体度量权威端态、style core 默认、render core 默认、text shaping 迁移）待做；Wave 4 独立产物/旧工具/overlay 退役待做；BoxExtras Wave B/C 余 M184/残差字段）；**延后测试与已知回归 backlog** 见 `docs/09` §0.1i。**M1/M2 正式硬门仍未通过（迁移期延后，不冒称）。**

>
> **【2026-12-30 终态收敛波次同步（M216，as-of base `e6e223f7046bbb7ac16d58c109e559e8bb75ff78`，ADR-032；本条 supersede 上方 M185 状态块中 `820de50b` 产物数字与「M180–M184 在途」，历史行保留）】**
>
> - **产物（`e6e223f7` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,585,210 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `4a937cbcddf02979a08ec1fcbd49369826b4461d765a7c9da5145448a94bc7a7`，M195 重编）＋ `.br` **433,649 B**（`5cc15a7c4d3e3b59a21310f11120b51380beb587fd75260b3e86b3397ce38fe4`，ratio 0.2736）；**ABI v2 双产物** `crates/audit-core/dist-v2/audit_core.wasm` **2,147,427 B / 157 exports**（154 函数 + 3 linker；layout 40 / render 50 / style 15 / hit 11 / svg 9 / anim 12 / core 2 / font `fs_*` 15）/ **ABI 2 / caps `0xffe`**（`6d25d0783375996d75f2a5ccbcd4a56a8791fb3b4e0ad4e791cc1c92195953fc`，M211）＋ `.br` **544,724 B**（`499e16ab6dc4a16949cc98387c14a5a76e0477337f28a33f88e055b2c1df031b`），Cargo feature `abi-v2` **默认 off**、v1 不变。独立 dist：布局 898,501 B / 37（M209 零拷贝）、样式 621,429 B / 18（M182 UST1 + M200 伪元素）、渲染计划 124,754 B / 46（M206 + M210 abi-v2）、字体 192,752 B / 18（M180 Font 槽）、`audit-ust1` 217,608 B / 14（仅 parity harness）、`audit-hit-kernel` 62,473 B / 14、`audit-svg-kernel` 272,233 B / 12、`audit-anim-kernel` 438,173 B / 15，均 0 imports；`crates/` **11 个 crate**。
> - **已合入（`820de50b..e6e223f7` 31 merge：M180–M211 + M209/M210 + M217）**：arena 四槽齐全（M180 Font 槽）、`__airMathLengths`→`mathLengthDecomps`（M181）、style kernel 发非规范 UST1 v1 payload（M182）、Web boot/assembly 默认统一核心（M183）、BoxExtras Wave B（M184）、wx 单 core 打包/加载（M186）、删 JS `CoreArenaLayout`/test-only transition/`SharedArena`（M190/M191/M193）、布局 text-run authority（M192）、v1 核心重编（M195）、wx-package-gate/browser-adapter/sample-runner/demo 统一 core（M196–M198）、style 伪元素（M200）、hit/svg/anim 新 crate（M201–M203）、ABI v2 双 profile 工具（M204）、layout/render abi-v2 扩面（M205/M206/M210）、UST1 gridTracks 扩展（M207）、wx 删 legacy ttf/CSS 文本编译回退（M208）、layout 零拷贝（M209）、ABI v2 链接 + `dist-v2`（M211）、M217 pr-gate crate 映射（`e6e223f7`）。
> - **在途（未合入 `e6e223f7`，不预写）**：M212 style 零拷贝、M213 font 零拷贝、M214 svg 生产适配、M215 tools 单 core 旧加载器退役、M223 wx legacy 二 wasm 退役、M224 UST1 gridTracks 消费方、M225 anim 生产适配、M226 hit 生产适配、M227 core 重编、M228 Web 预烘焙默认 fail-closed、M229 layout UST1 side tables consumer；M220 BoxExtras Wave C survey（completed）；survey M218/M219/M221/M222 台账已 merged（零 diff）。
> - **路线图/政策/模型策略**：终态路线图（W3.x/W4/BoxExtras/Stage 4b/5）见 `docs/09` §0.1j；ADR-032 波次政策与模型策略（UnseeFast DeepSeek V4.1 Flash 1214 默认 / Unsee K3.2 Flash 视觉）继续有效；M1/M2 正式 `windowValid=true` 硬门仍未通过、L3/L4 未验。
>
> **【2026-12-30 终态收敛第二波次同步（M246，as-of base `e415afee4049f9d4d10bab48379861694885ce62`，ADR-032；本条 supersede 上方 M216 状态块中 `e6e223f7` 产物数字与「M212–M229 在途」，历史行保留）】**
>
> - **产物（`e415afee4` 实测【代码实证】）**：v1 默认核心 `crates/audit-core/dist/audit_core.wasm` **1,655,589 B / 112 exports / 0 imports / 单 `memory`**（abi 1、caps `0x7e`，sha256 `580754ae50852bc9f305f93571f994ec2081c12c95dc62f6db978db54e7d3715`，M239 重编）＋ `.br` **449,732 B**（`32deb9e8a402a9b26009e3afc7bc51dd39d88ad0afc1371150a3e849e9d5a67d`，ratio 0.2716）；**ABI v2 双产物** `crates/audit-core/dist-v2/audit_core.wasm` **2,197,205 B / 159 exports**（156 函数 + 3 linker；layout 40 / render 52 / style 15 / hit 11 / svg 9 / anim 12 / core 2 / font `fs_*` 15）/ **ABI 2 / caps `0xffe`**（`2f8df939a339254f5fb309ff4253beab4ee750ad3246d18d0644b9160824fe20`，M239 重编）＋ `.br` **558,910 B**（`3ade25dd81cf7f4610e9deb4a9752bfc810af0c5035be776c46e267c6e6ab11b`），Cargo feature `abi-v2` 默认 off、v1 不变；**Web/wx 运行时默认已切 `dist-v2`（M232/M233）**。独立 dist：布局 **1,015,999 B / 37**（`2f1dfc0d…`，M229 UST1 side-table consumer）、样式 **674,783 B / 18**（`3e7a69e1…`，M236 gridTracks + `env()` safe-area）、渲染计划 **124,727 B / 46**（`039e165a…`，M231 abi-v2 filters/backdrop/text-shadow）、字体 **197,284 B / 18**（`17abff9b…`，M213 零拷贝）、`audit-ust1` **216,960 B / 14**（M224）、`audit-hit-kernel` 62,473 B / 14、`audit-svg-kernel` 272,233 B / 12、`audit-anim-kernel` **439,021 B / 15**（M224 r1 重编），均 0 imports；`crates/` **11 个 crate**。
> - **已合入（`e6e223f7..e415afee4` 21 merge + 29 非 merge）**：M212 style 零拷贝、M213 font 零拷贝、M214 svg 适配、M215 tools 单 core 旧加载器退役、M216 文档同步、M223 wx legacy 二 wasm 退役、M224 UST1 gridTracks canonical extension、M225 anim 适配、M226 hit 适配、M227/M234/M239 core 重编、M228 Web 预烘焙默认 fail-closed、M229 layout UST1 side-table consumer、M230 arena handoff registry、M231 render abi-v2 filters/backdrop/text-shadow、M232 wx 切 ABI v2 `dist-v2`、M233 Web 切 ABI v2 `dist-v2` + hit/svg/anim adapter、M236 style gridTracks + `env()` safe-area、M238 v2 pins、M241 arena handoff `publish_batch`；survey M235（style-kernel default cutover）/ M237（ABI v3 handoff execution plan）台账已 merged（零 diff，报告未入库）。
> - **在途（未合入 `e415afee4`，不预写）**：M240 BoxExtras Wave C retire residuals（completed pending review）、M242 abi-v3 layout handoff consumer S5-2a（active）、M243 abi-v3 render handoff consumer S5-3（completed pending review）、M244 core rebuild with M236 style grid/env（active）、M245 abi-v3 style handoff producer S5-1（completed pending review）；S5-5 core v3 profile 未开始。
> - **路线图/政策/模型策略**：终态路线图（W2.x/W3.x/W4/BoxExtras/Stage 4b/5）见 `docs/09` §0.1k；ADR-032 波次政策与模型策略（UnseeFast DeepSeek V4.1 Flash 1214 默认 / Unsee K3.2 Flash 视觉）继续有效；M1/M2 正式 `windowValid=true` 硬门仍未通过、L3/L4 未验。
>
> **【2026-12-29 Tower 波次增补（M18，基线 `audit-tower-base = 9173dc54`；本条 supersede 上方状态栏中「Phase E JS 清扫在途 / 预烘焙默认未做」等当期表述，历史行保留作快照）】** 已合入 `audit-tower-base`：M2 布局内核残余（`813f8133`+`b926ee76`）、M3 stencil 深度溢出/单一路径（`7d9c000d`）、M4 texture-presenter 并入 texture manager（`debed066`）、M6 `StyleRecord v2` 发射可表示性缺口关闭（`5600a81e`）、M7 平台死代码 `getIsolatedWebGL2Context` 删除（`c6cd01f1`），以及只读 survey 结案 **M8**（Rust style/cascade 内核设计：`air_style_*` ABI + APR1 原生解码 + bucket 选择器 + 级联/v2/12 类 side 表，纯 Node 探针冷全量 resolve 约 237–256 ms/526 节点、选择器线性扫约占 3%）与 **M9**（Rust render-plan/instance-prep 设计：先 instance-prep 逐字节 parity 切片、再 plan-core 子集；机制证据含 `emitItem` 克隆、默认 transition 每节点采样、每帧 batch 重算、共享 GL 每 tick 最多 3 快照+4 恢复）。在途（不记为完成）：M1 布局 v2 消费者（r2 返工，持久会话 + `air_layout_apply_delta`）、M5 Web 预烘焙默认（completed 待合入，T-1/T-2 未做）、M10 脏区间 VBO、M11 GL 状态快照去除、M12 render-plan v2 消费者、M13 engine v2 缓存（completed 待合入）、M14 host shim 热路径（completed 待合入）、M15 `audit-style-kernel` PoC、M16 硬件 GPU 分段计时 + 10Hz HUD 压力 harness、M17 `audit-render-plan-kernel` PoC。flippy-knife 侧证据口径：仓外 profiling 脚本测得 JS `buildMs` ~17 ms（HUD 更新帧）与 JS resolver/layout 主池为【报告实测（仓外脚本转引）】、`windowValid=false` 参考窗；精确分项待 M16 硬件窗冻结后归因【未证实待验】。门禁渠道不变：GitHub Actions（`pr-gate.yml` 三检查 + `notify-hub.yml` + 总站 `Deploy game hub`）只跑构建/部署轻门，正式性能/像素门在本机硬件 GPU 与腾讯云主动周期跑（见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.7）。数值硬门零放宽，M1/M2 正式 `windowValid=true` 仍未通过。

## 目录

1. 背景与铁律
2. 现状实证总账
3. 无妥协目标架构（五大唯一事实源）
4. 唯一 WebGL2 场景 pass 图
5. 硬门禁与测试纪律
6. 退役清单
7. 分阶段 GitLab Flow 执行路线图
8. 在途兼容修复与新架构的关系
9. 风险与未决问题

---

## 1. 背景与铁律

### 1.1 用户拍板（不可让渡）

> 不做妥协、不留兼容性包袱、只对准 WebGL2、面向微信但用浏览器工作流高速迭代、有完美和妥协选择时宁可推翻重来。

逐条落为工程铁律：

1. **完美优先于兼容**：当「精确实现」与「近似能跑」冲突时，选精确实现，即使这意味着删除整条旧链路、重写 ABI。近似绘制、静默降级、metadata-only 占位都视为缺陷而非降级策略。
2. **不留双轨开关**：迁移期允许存在新旧实现共存的中间提交，但每个 Phase 合并时新实现必须全量接管，旧实现同 PR 删除。禁止用 `options.mode`、feature flag、fallback 开关把双引擎/双树永久留在运行路径上。回滚方式是 `git revert` 整个 PR，不是代码里留第二条路（见 §7.7）。
3. **只对准 WebGL2**：渲染目标只有 WebGL2（ES 3.0）一个后端。WebGL1 兼容层、Canvas2D 软件回退、离屏隔离纹理桥都不是产品面，全部退役。
4. **浏览器工作流高速迭代**：开发期以本机 Chrome 原版像素门为唯一像素 oracle（原版 Chrome 黄金样本，`golden` 只来自原版，任何实现不得自产期望值；与 `00` 硬边界一致）。迭代速度靠门禁自动化（§5），不靠放宽阈值。
5. **面向微信，但同一事实源**：微信小游戏与 Web 共用同一布局内核 wasm、同一 ABI v2、同一文档树 IR 契约（Phase E）。微信侧的旧 LK2 链（`src/lk2`、`src/layout-l2*`、`prototypes/mountir` 等）是待收敛的第二引擎，不是「微信专用优化」的保留理由。

### 1.2 正式判死刑的旧设计（不再保留）

| # | 旧设计 | 现状规模【代码实证】 | 判死刑理由（一句话） | 替代（本文节） |
|---|---|---|---|---|
| D-1 | 三模式机 `dom-ui` / `canvas2d` / `webgl2-3d`（`AIR_WEB_BOOT_MODES`，`boot.mjs:76-78,401`） | 每模式帧序、上传、present、drain 时点全不同（S3 §3.1） | 同一游戏在三种模式下是三种程序行为，像素与时序不可统一验证 | §4 统一场景 pass 图，模式枚举删除 |
| D-2 | 双 `VirtualDocument` 树 A/树 B + `doc-sync.mjs` 镜像 | `doc-sync.mjs` 1,825 行；树 B 由 `buildAssemblyHtml` 序列化重解析（`resources.mjs:1792-1815`） | 镜像必然漂移（§2.1 四类已证实不同步），配对成本每会话 ~147ms+64ms | §3.1 唯一文档树 |
| D-3 | Web JS `js-layout` 与微信 LK2 双布局引擎 | `js-layout.mjs` 8,360 行；微信侧 LK2 JS 目录合计 21,516 行（S2 §2.2） | 两套引擎必然在边界行为上分叉，修复要改两处 | §3.3 唯一 Rust 内核 ABI v2 |
| D-4 | 80 字 `StyleRecord` + 27 项 `BoxExtras` + 10 个 side getter + 21 个 layout hook 的多轨样式 | `STYLE_STRIDE_U32=80`（`style-contract.mjs:25`）；`BOX_EXTRAS_FIELDS` 27 项（`side-records.mjs:174`）；10 getter（S2 §1.2）；21 hook（`engine.mjs:186-211`） | 同一属性有多个真相源，布局层被迫字符串二次解析 | §3.2 唯一 `StyleRecord v2` |
| D-5 | CSS 字符串重复解析（每属性多个独立 parser） | color 44 fn/14 模块、clip-path 17 fn/6 模块等（S2 §1.4 全表） | 解析器之间已实测互相矛盾（S2 §1.5） | `air-style` 全局唯一解析器（§3.2） |
| D-6 | canvas 离屏隔离纹理桥 + root-prefix present-split 启发式 | `present-split.mjs` 728 行；隔离 context 路径（S3 §3.2） | 把 3D 游戏当贴图画，场景序与变换全部丢失 | §4 Game3DNode 场景插入 |
| D-7 | fail-soft：metadata-only 近似绘制、`catch`-to-null 静默吞错、fail-open 裁剪 | render-plan 25 条近似项（S3 §1）；`polygon >64` 点 fail-open（`batch.mjs:4775`） | 错误像素静默通过，无人知晓 | §4 `validateSceneStrict` fail-fast |
| D-8 | 假绿 `run-sample` pass 与 mock/spy-only 测试 | 9 处假绿漏洞（S4(a)）；`air-render` 76% 文件纯 mock（S4 §3） | 门禁绿不等于像素对 | §5 硬门禁与测试纪律 |

上表八项与 §6 退役清单一一对应：凡出现在 §6 的文件/目录，其删除时点由 §7 各 Phase 的验收门决定，删除前必须满足「零引用 grep」证据（§7.7）。

### 1.3 铁律的执法方式

- 任一 PR 若引入新的运行时模式开关、新的近似绘制路径、新的字符串二次解析点，评审直接驳回，不进入「先合入后补齐」。
- 任何「暂时先这样、以后再修」的妥协代码必须同 PR 写明所属 Phase 与删除条件；没有删除条件的妥协不许合入。
- 证据分层标签（【代码实证】【估算/推断】【未证实待验】）沿用 `audit/AGENTS.md` 纪律：未跑浏览器像素门的结论不得写成达标。

---

## 2. 现状实证总账

本节把四份报告的关键数字与 bug 证据浓缩为可查表格。数字出处标注 `S1/S2/S3/S4` 并给出报告内行号索引；完整证据链以四份 survey-summary 原文为准。

### 2.1 运行时与双树（S1）

**双树构建流程**【代码实证，S1 §1.1】：

| 环节 | 位置 | 行为 |
|---|---|---|
| 树 A（游戏面） | `boot.mjs:6384` `buildDocumentFromHtml(htmlText)` | 全部游戏脚本对其运行（`boot.mjs:6515` `runScripts`） |
| 树 B 构造 | `boot.mjs:6837` → `resources.mjs:1792-1815` | `documentElement.cloneNode(true)`、剥 `<style>`、`serializeNode(clone)` 全量序列化为 HTML 字符串 |
| 树 B 解析 | `assembly.mjs:1295` `normalizeHtml` → `:1452` `buildDocumentFromHtml(html)` | 无 `options.doc` 入口，每会话重解析 |
| CSS 重编译 | `assembly.mjs:1456,1498,1508` | `compileCssTextsToRules` + 新 `StyleResolver` + `setRules`，文本每会话重编译 |
| JS 布局引擎 | `assembly.mjs:1537` | `createLayoutEngine`（实为 JS 引擎，见 §2.2） |
| runtime 初始化 | `assembly.mjs:2201` | `runtime.init({root, doc})` 传树 B doc |

**跨树桥与缓存全清单**【代码实证，S1 §1.2】：`doc-sync.mjs` 双向 `WeakMap` 节点配对（`liveToAsm`/`asmToLive`，`:479-480`；`pairNodes :531`、`pairSubtree :548`、`pairAll :582`、`pairClonedSubtree :589`、`unpairSubtree :517`）；镜像缓存群（`dirtyStyleGen`、`refreshedStyleGen`、`siblingContextCache`/`hasContextCache`、`pendingAffected`、`bufferedDirty`、`inlineFallbackCache`、`staleLiveNodes`、`healingLiveSubtrees`，`:484-496`）；`syncBatch :1238`、`flushLiveDirty :1427`、`syncWholeTree :1017` 三条同步通道；`attachResolver`/`wrapResolverMethod :1539-1583` 包装 resolver 五方法并把结果经 `applyStyleResult :1503-1517` 拷回树 A。`boot.mjs` 每帧调 `syncLiveDocument` 两次（`:5798` 媒体门前、`:5925` 游戏 drain 后），另有 ~40 处 `docSync` 引用。`layout.mjs`（1,009 行）以 assembly 节点为键建 boxes `WeakMap`，靠 `pairDocuments` 结构配对回退（`:365,896-898`）。`getComputedStyle` 有**三套解析面**：树 A 自有 resolver 回退（`air-webhost/computed-style.mjs:1971-2045`）、树 B assembly resolver、wrapper 分层（`boot.mjs:6487-6493` 注入 + `:7186-7307` M897 env/inset wrapper 与 doc-sync wrapper 叠装，恢复逻辑靠函数名识别 wrapper，`:7285-7297`）。

**`REFLECTED_FIELDS` 镜像缺口（纯 Node 探针实证，S1 §1.3）**：镜像字段共 15 个（`doc-sync.mjs:39-43`）。已证实不同步项：

| # | 缺口 | 证据 |
|---|---|---|
| G-1 | `_outputDefaultOverride` 未镜像：树 A `override='hi'` 后 `syncWholeTree` 树 B 仍为 `null`；`defaultValue` 在 override 非空时写入树 B 陈旧 | 字段在 `nodes.mjs:3580,985-1005,2787`，不在 `REFLECTED_FIELDS`；探针 `probe2` 【代码实证】 |
| G-2 | `select.value='b'` 翻转树 A option `_selected`，逐帧 `syncBatch`/`flush` 后树 B options 仍 `(true,false)`；仅显式 `syncWholeTree`（不逐帧调）才愈合 | `nodes.mjs:1454-1515` 父 API 改子字段不入队；【代码实证+探针】 |
| G-3 | 图片加载簿记 `_imgLastSrc`/`_decodedImage`/`_imgPendingSrc`/`_imgLoadSeq` 不在镜像表、clone 不拷贝，树 B 无解码缓存 | `nodes.mjs` `installImageSurface`；【代码实证】 |
| G-4 | 自定义/expando 属性（探针 `root.__gameState` 树 B 为 `undefined`）、`_listeners`（`events.mjs:135-139`）、WAAPI `_animations` 只存树 A | 【代码实证+探针】 |
| G-5 | detached 活节点经 `resolveAssemblyNode` 仍映射到旧树 B 孤儿镜像（`parentNode=null`），因 `:1062-1063` 直接返回配对不查连通性 | 【代码实证+探针】 |
| G-6 | 文档级状态（`activeElement`、`_layoutProvider`、`_canvasBackend`、`_transformSideTables`、`_idIndex` 等）只在树 A，树 B 全无——这正是 SVG/图片/transform/layout 手工桥存在的根源 | 【代码实证】 |
| G-7 | `selectionStart/End/Direction` 在 air-vnode 上不存在（grep 0 命中），当前无陈旧面，未来 API 须先定镜像契约（双树删除后此问题消解） | 【代码实证】 |

同类隐患：radio 互斥 `enforceRadioGroupExclusivity`（`nodes.mjs:1699`）部分路径不给兄弟节点入队，而 `form.reset`（`nodes.mjs:2032`）入队——同一类父驱动子状态变更，行为不一致（S1 §4）。

**规模与成本**【代码实证 + 估算/推断，S1 §1.4】：`doc-sync.mjs` 1,825 行；`air-web-boot` 10 文件 15,778 行（`boot.mjs` 7,853）；`air-vnode` 13 文件 11,627 行；`air-webhost` 14 文件 13,427 行；`audit/src` 全量 254 文件 / 307,938 行。纯 Node 合成页（400 行表，1,205 元素 / ~2,605 配对节点）基准（Node v24，【估算/推断】）：树 B 构建 `cloneNode+serialize` 73.3ms + 重解析 74.1ms ≈ **147ms/会话**（不含 CSS 解析）；`pairAll+syncWholeTree` 63.8ms 一次性；空闲 `flushLiveDirty` 每帧 ~0.001–0.002ms（干净时可忽略）；100 行变更波 flush 约 2.8–3.3ms、记录放大 ~1.5x（4,020 记录产生 6,030 siblingInvalidations）；`refreshLiveStyle` 干净时 ~25µs/次、脏路径 0.5–1.3ms/次（100 次脏刷新 75–137ms，无已渲染帧清 `dirtyStyleGen` 时干净调用也 ~0.9ms/次）。真实 Chrome 游戏页成本【未证实待验】。

**dirty 双通道冗余**【代码实证，S1 §1.2 末】：runtime 订阅树 B `doc.onDirtyBatch`（`runtime.mjs:2733-2745`）与 boot 手工转发树 A 批次（`boot.mjs:2851-2860`）并存；doc-sync 多以直写字段改树 B，使 `onDirtyBatch` 通道基本闲置。唯一树下两条通道的实际有效者是手工转发——单树化后天然收敛为一条（§3.1）。

### 2.2 预烘焙/IR 现状：建成但未接线（S1）

| 项 | 实证 |
|---|---|
| 浏览器 boot 零预编译 IR | `browser-boot.mjs:97` 只 import `createAirGameBoot`；runner 每会话服原始 HTML/CSS/JS 现场编译（`boot.mjs:6365-6384` 取 HTML、`:6837` 串行化、`:1456` 重编译 CSS 文本）【代码实证，S1 §2.1】 |
| `air-web-boot/index.mjs` 静态闭包 108 文件 | air-assembly(15)…air-webhost(14) 等 20 目录；`air-ir`、`ir`、`ir-loader`、`reconcile*`、`fragment-pipeline`、`scene-assembler`、`template-matcher`、`runtime`、`render-plan`、`field-mapper` 在闭包内可达节点 = **0**【代码实证，S1 §2.2】 |
| `tools/air-compiler` 2,686 行（selector-compile 1,946 / css-extract 561 / rule-adapter 179） | **0 生产引用**，仅 `test/air-compiler/` 引用；且 `rule-adapter.mjs` 自述 producer/consumer 形状不匹配、运行期二次解析选择器【代码实证】 |
| `src/air-ir` 1,683 行（6 文件） | src/tools 内 **0 importers**（仅测试引用），死代码【代码实证】 |
| `tools/compiler` 7,319 行 → `reports/compiled-ir/*.air1` 4 包 | `SEC_DRAW_PLAN elementCount=0`、`statePatch` 每包 0 记录、`SYNTHETIC_SLOT_OFFSETS_MODE='synthetic-layout-v1'`——**空壳产物**；消费者仅 `aot-baseline`、`wx-build --templates`、测试，浏览器 boot 不消费【代码实证】 |
| 第二引擎（微信链） | `src/platform/wx/` 读 AIR1 `.bin` 走 `ir/container` + `ir-wx`，`wx-mount-pipeline` 用 `prototypes/mountir/*` + `runtime/slots-update`——与 air-assembly 完全不连通【代码实证】 |
| 两套 render-plan | 活路径是 `air-runtime/render-plan.mjs`（9,894 行）；`src/render-plan`（8,267 行）+`src/scene-assembler`（3,197 行）是为从未被消费的 compiled-IR 路径另建的实例批计划【代码实证】 |

模块级存废表（行数+消费者）见 S1 §2.3 全表（`src/runtime` 5,727 行、`src/ir-loader` 2,639 行、`src/field-mapper` 5,099 行等），§6 退役清单据此编排。

### 2.3 样式三世界与重复解析器（S2）

**三套样式世界并存**【代码实证，S2 §1.1】：

| 世界 | 载体 | 关键事实 |
|---|---|---|
| A：air-contracts 80 字扁平记录 | `style-contract.mjs:25` `STYLE_STRIDE_U32=80`，320B/节点 | 无 transform-origin、animation/transition、grid tracks、aspect-ratio、vertical-align、flex-basis、align-self/order、float/clear、math-length 槽位（`:13-19` 自述）；GRAD_REF/BG_IMAGE_RES_ID/AUX_SHADOW_REF/TRANSFORM_REF/FONT_FAMILY_STR_ID 五个 ref 槽指向 side 表 |
| B：field-mapper 向量槽 ABI | `style-to-slots.mjs:1227-1284` | 唯一外部消费者 `tools/ms1/pipeline.mjs:13`，其余为自有测试（26 文件提及） |
| C：LK2 90 键字符串池 | `ir/lk2-patch.mjs:59`（SCHEMA_REV=2）；Rust `serde_json::Value` 解析（`style.rs:4`） | Rust 侧与 JS 侧各有一份 90 键表（`compiled_style.rs:61-152` 对 `lk2-patch.mjs:59`），靠人工对齐 |

**旁路通道总账**【代码实证，S2 §1.2】：`BOX_EXTRAS_FIELDS` 27 项（`side-records.mjs:174`）+ `transformOrigin`（`:176`，实为 28）；resolver 属性集 17 项（`resolver.mjs:2337-2357`）；`buildBoxExtras :2930-3041` 实际发射 16 个字面键 + 赋值项；**10 个 side getter**：`getFlexBasis:5031`、`getCalcLengths:5058`、`getMarginAuto:5093`、`getGridStyle:5120`、`getTableStyle:5145`、`getBackgroundLayers:5163`、`getAnimationStyle:5183`、`getBoxExtras:5208`、`getStyleShadows:5244`、`getPseudoContent:5288`；resolver 写记录点 23×`writeStyleF32` + 14×`writeStyleU32` + 2×`writeStyleI32`。`tableStyle`/`backgroundSize`/`backgroundPosition` 在合约声明但 resolver 不交付（`side-records.mjs:111-123` 自述），animation/transition 在 extras 中只有字符串。

**重复 parser 全表**（独立实现计数，S2 §1.4）：

| 属性 | 函数数/模块数 | 代表性重复点 |
|---|---|---|
| color | **44 / 14** | 正典 `air-style/values.mjs:574 parseColor`；`air-render/batch.mjs:623`、`filter-exec.mjs:1007`、`field-mapper/values.mjs:1088`、`text-pack:124`、`color-tween.mjs:410` 各一份 |
| font-family/font 简写 | **64 / 15** | 正典 `air-font-stack/index.mjs:624`；`render-plan.mjs:1381` 宽容第二解析器、`resources.mjs:633`、`font-authority:378` 等 |
| gradients/background | **30 / 5** | `values.mjs:2689` vs `gradient-params.mjs:1031` vs `background-geometry.mjs` vs `render-plan.mjs` 多份 |
| text-stroke/decoration/overflow | **22 / 6** | `values.mjs`、`render-plan.mjs`、`glyph-atlas.mjs`、`batch.mjs`、`js-layout.mjs`、`layout-options.mjs` |
| transform/transform-origin | **21 / 6** | `resolver.mjs:1899/2044` vs `air-input/transform.mjs:197/646` vs `hit-test.mjs:541`（重复实现）等 |
| box-shadow/text-shadow | **20 / 5** | `values.mjs:2576` vs `filter-exec.mjs:1084` vs `group-layer.mjs:519` vs `batch.mjs` 等 |
| clip-path | **17 / 6** | `values.mjs:3830-4215` 一组；`clip-path.mjs:1120` 重复 tokenizer、`:1324` 包装器改语义；`batch.mjs:4769`、`group-layer.mjs:893` 渲染侧再解析 |
| filter/backdrop-filter | **16 / 5** | `values.mjs:4432` vs `filters.mjs:1239` vs `filter-exec.mjs:1243` vs `render-plan.mjs:1796` 等 |
| border-radius | **12 / 7** | `render-plan.mjs:905-1088`、`hit-test.mjs:265`、`vec-layout.mjs:648`、`batch-key.mjs:1315`、`style.mjs:360` 等 |
| table | 2 处 | `table-style.mjs:103/165` vs `js-layout.mjs:3972` 第二份 border-spacing |

**实测漂移点**【代码实证+纯 Node 差分探针，S2 §1.5】：

| 属性 | 漂移实证 |
|---|---|
| color-mix | `values.parseColor('color-mix(in srgb, red 50%, blue)')` = `{r:0.5,g:0,b:0.5,a:1}`；field-mapper 返回数组 `[0.5,0,0.5,1]`（返回值形状都不同）；**`air-render/batch.mjs:623 parseColor` 在 `color-mix` 上抛 `TypeError: parseColor: unsupported color value`（`batch.mjs:706`）** |
| clip-path `rect()`/`xywh()` | air-style `parseClipPath` 返回 `null`；`clip-path.mjs:1324 parseBasicClipPath` 返回 rect/xywh 型对象（calc 表达式）——同一输入两套语义 |
| transform-origin | resolver 返回符号令牌 `{x:'50%',y:'50%',z:null}`（`resolver.mjs:1899`）；air-input 返回已解析 px `{x:50,y:25}`（`transform.mjs:646`） |
| kinsoku 禁则表 | `air-font/text-layout.mjs:119-120` 与 `js-layout.mjs:2005-2013` 两张表分叉：小 kana「ぁぃ…ー々・」仅后者有（探针：`isProhibitLineStart` 对「ー」「々」「ぁ」前者 false、后者 true；「，」两边 true） |
| render-plan clip | `render-plan.mjs:4424` 在符号 `clipPath===null` 时把 `resolvedClipPath`/`clipBox` 清零；`:7705-7708` 自述其为 metadata（矩形 scissor 不变、多边形切角在渲染消费者 tessellate 前照常绘制） |

### 2.4 布局双引擎与字体测宽（S2）

**浏览器生产引擎 = JS `js-layout.mjs`（8,360 行）+ `engine.mjs`（983 行）**【代码实证，S2 §2.1】：`engine.mjs:186-211` 硬编码构造 JS 引擎（wasm 仅探针），向其转发 **21 个 option hook**（`getStyleRecord`、`styleOf`、`measureTextRun`、`getFlexBasis`、`getGridStyle`、`getRootFontSize`、`rootFontSize`、`getMarginAuto`、`getVerticalAlign`、`getAspectRatio`、`getIntrinsicSize`、`getPseudoStyle`、`getPseudoBox`、`getPseudoContent`、`getFlexStyle`、`getAlignSelf`、`getAlignContent`、`getFlexOrder`、`getTableStyle`、`getTableSpan`、`getMathLengthDecomps`/`mathLengthDecomps`）；`engine.mjs:157` 结果缓存快照全部 hook 调用与样式字符串，并自述无法观测 `measureTextRun` 闭包状态。同一属性双真相源遍布：text-overflow（`:1258`→`:2606` 字符串解析 + hook 并存）、margin auto（NaN 槽 `:1017-1020` 后再走字符串链 `:931-969`+`:912`+hook）、vertical-align（`:3270-3330` 四路）、table（`:3999-4059` 字符串+hook 双路）、grid（`:5930-5935` 要求无 schema 的裸对象，`engine.mjs:173-180` 自述与 resolver 的 `getGridStyle` 形状不一致）、math 长度藏于记录隐藏键 `__airMathLengths`（`:1060`）。

**js-layout 近似清单**（`LAYOUT_SPEC` 头 `:327-359` 与正文，共 56 处近似标注）【代码实证】：无 margin collapse（`:43`）；shrink-to-fit 只有 max-content 无 min-content（`:45`）；无测宽时回退 `width = text.length * fs * 0.5`（`:2000`、`:2203-2205`）；`wrapFallbackText` 自带启发式断行与自有 kinsoku 表（`:2168,2005-2013`）；Grid 近似（`fit-content(x)` 当 `minmax(auto,x)` `:185`；无命名线/命名区/subgrid `:185,208`；`repeat(auto-fill)` 每容器只数一次 `:182-184`；track 硬上限 1000 `:199`；百分比 track 固有尺寸按 auto 算 `:210`）；table 简化（inline-table 按 block 放 `:165`；cell margin 与 row/col padding/border 不计 `:166`；`colspan=0` 当 1 `:167,4126`；fixed/auto 列分配简化 `:155,4505`；行高缺口平均分 `:4490`）；float/clear 无槽忽略（`:167-169`）；嵌套 inline baseline 不传播、基线用 0.8em 模型估（`:170-172,231-232,5321`）；sticky 只有静态位 + side Map 无滚动位移（`:217-219,340`）；aspect-ratio 无百分比循环修正（`:257`）、flex cross 拉伸近似（`:261-262`）；伪元素 JS 合成且描述符缺 `layoutBox`（`:271-293`）。`engine.mjs:46-58 WASM_MIGRATION_GAPS` 自列 13 项与 Rust 内核的差距（ABI、扁平节点树、测宽回调、富输出、flex-basis、grid side 表、paint order、伪盒、aspect-ratio、sticky、table 等）。

**微信生产引擎 = Rust LK2 内核 + JS LK2 帧编解码**【代码实证，S2 §2.2】：`layout-l2`（5,664 行：bridge 2,370/descriptor 1,864/geometry-sync 888/style-normalize 542）+ `layout-l2-own`（6,487 行）+ `lk2`（5,029 行：frame 2,112/result 1,168/session 943/style-font-id 806）+ `lk2-pool`（1,398 行）+ `layout-scheduler`（2,938 行）= **21,516 行**。消费者分裂：`layout-l2-own`/`lk2-pool` 无任何外部 src/tools/prototypes importer（仅自有测试，分别为 30 与 8 个测试文件提及）；`layout-l2`/`layout-scheduler` 唯一外部消费者 `tools/ms1/pipeline.mjs`；微信链经 `wx-engine-boot.mjs:27-32`（`kernel/session.mjs`→`lk2/frame`）+ `wx-mount-pipeline.mjs:34-39`（`prototypes/mountir`）+ `engine-entry.mjs:27-32`。结论：**Web = JS js-layout + 80 字记录 + 21 hook；微信 = Rust LK2 + 90 键字符串池——两个生产引擎、两套样式 schema**。

**Rust 内核现状**【代码实证，S2 §2.3】：`crates/audit-layout-kernel/src` 21 个 `.rs` 共 **24,193 行**（`audit_abi.rs` 5,111、`compiled_style.rs` 3,335、`cache.rs` 2,085、`inline.rs` 1,861、`grid.rs` 1,834、`flex.rs` 1,825 等；源出 typora 内核 `c8b2f04`，PolyForm Noncommercial 1.0.0）。旧 ABI：64B 节点记录（`audit_abi.rs:118-137`）、输出 stride 12（`:162-174`：node_id/x/y/w/h/content/baseline/flags/line_count）、行缓冲 stride 8（`:192-203`）；**输出无 clipRect/scrollWidth/sticky/transform/伪盒列**；sticky 在 crate src 中 **0 处**；伪盒只有 `advanceOnly` 文本占位（`input.rs:188-192`），不合成盒；样式仍由 Rust 以 JSON 字符串自解析（`style.rs:4`，`numparse.rs` 459 行）——即 Rust 侧还多一个 CSS 数值解析器。已有 flex/grid/table/multicol/inline/cache 等模块（`layout/mod.rs:72-85`），持久会话与子树缓存（`cache.rs` 2,085 行）可复用。

**字体测宽路径**【代码实证，S2 §2.4】：浏览器生产链 `font-engine.mjs:39-45` → `air-font/font-shaper.mjs`（14 个 `fs_*` wasm 导出）+ `glyph-atlas` + `text-layout.mjs:1432 layoutText`（断行在 JS，禁则表 `:119-120`）→ `runtime.mjs:2148-2175,2957` 适配为 `js-layout` 的 `measureTextRun` 回调。测宽扇出源：js-layout 每次测宽前还有空格/letter-spacing 探针（`:1982-1988,:2185-2188,:2454-2457`）。静默猜宽回退共五处：`font-engine.mjs:1302-1330`（无 face 时 `getAdvance = sizePx*0.5`、ascent 0.8em、`unitsPerEm=1000`）、`:1460`（lineHeight 猜 1.2em）、`runtime.mjs:2953`（无测宽器时宽=0）、`js-layout.mjs:2000,2203-2205`（0.5em 猜宽）、`mountir/font-metrics-provider.mjs:10-20,65-80`（fallbackAdvanceEm 0.5、1.2 行高、合成 advance 表）。**两套同 wasm 的 JS 封装**并存：`air-font/font-shaper.mjs` 与 `font-shaper-rs/index.mjs:3-18`（REQUIRED_EXPORTS 同为 14 个 `fs_*`，各自缓存与行为）。

### 2.5 渲染：25 条近似项与 pass 序错误（S3）

**render-plan metadata-only/近似项全表**（`air-runtime/render-plan.mjs`，S3 §1 编号 1–25，此处按主题重排，逐条保留行号）：

| 类 | 条目（行号） | 行为 |
|---|---|---|
| clip 元数据 | `:7705-7708` resolvedClipPath 仅 metadata（多边形切角照常绘制）；`:4424` 符号 clip 为 null 时清零 resolved；`:7702-7728` 非数组 filter/backdrop 链静默丢弃、不验 clip 形状、不测 clipBox | 子树裁剪仍靠矩形 scissor + 扁平继承启发式（§2.6） |
| filter 吞没 | `:2702-2728` 敌意链 fail-closed 为 null；`:2646-2677,2736-2745` identity/url-only 链不发 item、元素无过滤静默绘制；`supported:false` 仍发 LAYER_QUAD（`:8901-8943`）而执行层跳过（`filter-exec.mjs:59-66`） | 不支持的 filter = 无过滤绘制，无报错 |
| backdrop 错序 | `:8850-8887` **BACKDROP_BLUR 在元素 shadow/bg/border/image（`:8424-8715`）之后发射**；镜像 `plan.backdropBlurs` 只有 nodeId/itemIndex/bounds/rect/radius/blur/opacity，**无 resolvedClipPath/clipPath**；`:7581-7601,4415-4416` backdrop 非 blur 函数仅元数据，`backdropBlur` 只由 `blur()` 平方根和导出 | 自身背景被卷入模糊；镜像走圆角矩形 mask 回退 |
| 渐变/背景近似 | `:305-309,7819-7831,7887-7893` repeating 渐变五种回退（角度/圆角/tile 预算/零周期/长度 stop 未解析）只发一张 GRADIENT_REPEAT 近似项且不按 border-radius 裁剪；`:311-317,8399-8408,8524-8530` url 未解析/不支持层/`background-clip:text` 层变 `paint:'metadata-only'` 只发 reason 不绘制；`:8361-8363,9093-9099,9292-9298` background-clip:text 用字形中心采样色近似；`assembly.mjs:2074-2088` conic 层 metadata-only | 缺失即少画，无诊断动作 |
| 变换不传播 | `:7337-7347,9475-9506` transform 严格逐元素；**字形项恒用 `IDENTITY_MATRIX`（`:9326`）不继承父变换**；只有纯平移 layout-baked 变换带动后代，父级 scale/rotate/skew 不传子代与文字 | 旋转/缩放容器内文字与子元素错位 |
| 圆角压圆 | `:1088-1097,1066-1082` 椭圆角 `[rx,ry]` 塌缩为标量 `min(rx,ry)*f`；shader 逐角钳制非 CSS 全局重叠缩放（`shaders.mjs:422-433`） | 椭圆 border-radius 变圆角 |
| 文字近似 | `:6015-6025` **ellipsis U+2026 复用首个被丢字形的 atlas UV/页**（专用条目是未做跟进），可画错字形；`:471-474,9088-9145` 无 layoutPseudoBox 时伪元素回退元素 rect、伪内容变彩色占位 BOX；`:167-171,6079` wavy 下划线用交替半波长 BOX 条近似、无波形几何；`:7375-7436,7446-7479` 装饰/选区为近似 BOX 条 | 字形/波形错画 |
| blend 缺席 | `:132-139` 全文件 **0 处 blend 引用**；`mix-blend-mode` 被 air-style 解析（`resolver.mjs:2398,2677`）但 plan 从不读 → DOM UI 的 mix-blend 静默按 normal 画（blend 只在 `group-layer.mjs:2079-2094` 等直连消费者存在） | 属性被吞 |
| 余项 | `:130-139,1158-1226,4386-4390` 默认值 extras 被丢/无效 objectPosition 回 50%/50%；`:9444-9455,8729-8732` SVG 无 registry 回退 legacy 子树走（可能双画）；`:107-112,224-251,7098-7110` font/animation 静默近似；`:1210-1218,1286-1291` textStroke 等无槽字段原始透传缺失即 null；`:910-1010,1270-1350` normalize 的 finiteOr/enum 回退把坏样式降级为默认值不抛错；`render-anomaly-probe.mjs:1-67` 仅事后扫描非渲染门 | 一切坏输入→默认值 |

**GPU 侧近似与 fail-open**【代码实证，S3 §2.1-2.3,2.6】：多边形裁剪顶点上限 `MAX_CLIP_POLYGON_POINTS=64`（`shaders.mjs:207`），但上游合法到 4,096 点（`side-records.mjs:278`、`clip-path.mjs:156`），65–4,096 点在 `normalizeResolvedClipShape`（`batch.mjs:4769-4880`）返回 null → 清 `FLAG_CLIP_PATH`、aux=-1（`:4281-4285`）**整盒不裁剪静默绘制**；缺裁剪纹理时默认全零纹理 → `shapeKind 0` → `clipShapeCoverage` 返回 1.0（`shaders.mjs:650-730`）同样 fail-open。祖先裁剪靠 `planItemInheritedClipShapes` 扁平列表启发：下一项 rect 不与 clip rect 重叠（`rectsOverlap :798-801`）即弹栈（`:774-812`），嵌套交集是文档明示的 follow-up（`:745-751`）；裁剪覆盖在布局坐标求值（`:354,363-364,651-685`），旋转/缩放元素的裁剪掩膜不随变换旋转。box-shadow 是 SDF normal-CDF 近似非真二维高斯（`shaders.mjs:744-776`，角部/大模糊偏离）；字形描边 8-tap 覆盖环 SDF 近似（`:993-1028`）；非 solid outline 样式（dashed/dotted/double/groove/ridge/inset/outset/auto）明确不绘制（`batch.mjs:140-145`）；blur 多边形 mask 上限 64 点、超限逐项跳过（`blur.mjs:65-68,49-51`）。

**backdrop/filter pass 序根因**【代码实证，S3 §2.4-2.5】：`runtime.mjs:386-408` 分段时「backdrop item 之前画的 items 与 backdrop item 同在一段」，`runtime.mjs:3211-3288` 在调 `compositeSnapshotFn` 前先画整段——快照因此包含元素自身 bg/border/image，模糊后盖回自身之上（CSS 应只采元素之下内容）。无快照钩子时走 classic post-draw 回退（`runtime.mjs:3336-3347`：全画完含自身文字后快照再盖回），且默认 composite 错误被吞为 `undefined`（`boot.mjs:6961-6974`）——失败帧像素错误但无信号。webgl2-3d 下 boot composite 钩子在 drawPlan 之后跑（`boot.mjs:6856-6859` 自注该重排仍是 finding）。

### 2.6 数据纹理上传、FBO 桶与纹理管理器重复（S3）

**裁剪/渐变纹理高度切换删除重绑 bug**【代码实证，wt-1416 复核】：`ensureClipTableGLTexture`（`audit/src/air-render/batch.mjs:5118`）与 `ensureGradientTableGLTexture`（`:5216`）同型：高度/宽度变化触发 `needNewTexture` 时先切到 clip/grad 纹理单元并读回 `prevBinding`（`:5144-5149`），随后 `gl.deleteTexture(state.texture)` 删除旧纹理并新建（`:5155-5160`）；若被借用单元上原本绑的正是将被删的旧表纹理（上一帧该单元闲置留绑旧表，见 `:5198-5202` 注释语义），`finally` 里 `gl.bindTexture(TEXTURE_2D, prevBinding)`（`:5203-5205`，grad 版 `:5300-5302`）重绑已删纹理——WebGL2 规范下重绑已删纹理为错误操作，单元绑定失效，依赖该绑定缓存的后续批次采样到未定义纹理 → 实例 discard（现状报告记录 16 实例 discard）且跨切片祖先 clip 丢失。修复方向不是补丁式判等，而是 §3.5 单一纹理管理器统一数据纹理生命周期（禁止 delete 与 restore 交错）。

**FBO 桶尺寸与 UV 错位**【代码实证，S3 §4.1】：`fbo-pool.mjs:59-61,313-317` 默认桶 32px 上取整，1000×900 → **1024×928**（+5.59% 像素）。M1389 已修 backdrop/filter 快照路径的显式 contentRect UV（`backdrop-blur-pass.mjs:885-929,1940-2080`；`filter-exec.mjs:2706-2745`），但仍存五项：① **group-layer CSS blend backdrop 分支漏修（主 bug）**：`group-layer.mjs:1804-1855,1952-1954` 以桶宽高为 `backdropFrameSize` 上传，内容以 (0,0) 拷贝，而片元按桶高算 UV（`blur.mjs:1515-1517`）→ 内容在桶内上移 `padY/bucketH`，1000×900 于 1024×928 时 **UV 上移 28/928 ≈ 3.0%**，且顶部 padding 行**从未 clear**（`group-layer.mjs:1804-1845` 无 clear，`fbo-pool` clearOnAcquire 默认 false `:179`），池中旧像素可漏入 blend backdrop；② blit 回退拉伸（`backdrop-blur-pass.mjs:2234-2240`、`filter-exec.mjs:3213-3219`：以 NEAREST 拉到桶宽高，1000×900→1024×928 非均匀拉伸，仅当 `copyTexSubImage2D` 缺失时达，mock/旧路径风险）；③ 主层 UV 已正确但 extent 上限静默截窗（`group-layer.mjs:2351-2376`）；④ backdrop 路径临时改 `gl.viewport` 高度（`backdrop-blur-pass.mjs:2063-2066`）宿主回调中途可见；⑤ clip 表宽恒 129 texel（1+2×64 点，`shaders.mjs:234-244`）每行 RGBA32F 2,064B 不分形状，grad 表恒宽不分种类——数据纹理按最坏情况常驻。

**纹理上传五实现并存 + gpu-uploader 被闲置**【代码实证，S3 §4.1-7/8】：`texture-manager.mjs`（2,607 行，texStorage2D/脏合并/预算淘汰）被 `texture-pipeline.mjs`（air-assembly，2,008 行，图集页+图片纹理、IMAGE_PAGE_BASE 65536）包裹；`image-resource-uploader.mjs`（1,782 行）另起平行图片池（同 IMAGE_PAGE_BASE、指纹、预乘/flipY）；`texture-presenter.mjs`（2,898 行）默认绕过全部，自管 texStorage/脏子矩形/内置 quad 程序；`boot.mjs` 另有镜像页池（`:208-225`）。GL 状态快照/恢复与 program cache 在 `renderer.mjs:1129-1545`、`blur.mjs:1570` 与 `gpu-uploader` 三处重复。`gpu-uploader/buffer-uploader.mjs`（1,460 行，脏区间合并 gap 64 + 状态缓存 601 行）唯一 src 消费者是死路径 `render-plan/soa/kernel-soa-bridge.mjs:25`；**活渲染器每帧全量 `gl.bufferSubData(0, view)`**（`renderer.mjs:1922-1944`）并以 2 的幂 `bufferData` 重分配（`:1910-1920`）——已写好的脏区间上传器在生产路径上不用。

### 2.7 三模式机与离屏桥（S3）

**模式判定与帧序分叉**【代码实证，S3 §3.1】：`detectCanvasMode`（`resources.mjs:1875-1890`）凭残留 canvas 元素定模式；`syncAutoMode`（`boot.mjs:4270-4313`）翻转模式时 acquire/dispose presenter。帧序：dom-ui 立即 drain 游戏 rAF（`:5896,5911-5914`）；canvas2d 先 `uploadMainCanvas`（`:5926`）再经 root-prefix split 切「根背景→present→后缀 UI」（`:4777-5056`）；webgl2-3d 的 drain **推迟到 split 点**（`:5888-5924,4461-4530,5028-5056`），未达 split 时帧末补 drain（`:5981-5998`），并用 viewport letterbox 代理子矩形（`:2244-2620`）。root-prefix 启发式（`present-split.mjs`：`rootBackgroundPrefixCount:53-64`、`fullViewportVeilCount:84-96`、`rootProppedBackgroundPrefixCount:132-171`、`evidence fallback :110-130`）在 nodeId 不匹配时猜切点，猜错即不透明传播盖住 3D 或 canvas 盖住 UI。webgl2-3d 的 snapshot 还在 overlay 之后（§2.5）。

**M1338 隔离 WebGL2 纹理桥**【代码实证，S3 §3.2】：boxhead 的 canvas 在 `getContext('webgl2')` 时 detached（M1314），`canvas-backend.mjs:2404-2416,2497-2498` 拒绝共享绑定、另铸隔离原生 context（`:2449-2554`）；`hasConnectedWebGL2Binding`（`boot.mjs:4261-4263`）见隔离即返回 false → 模式无法升 webgl2-3d → 诊断把 3D 游戏报成 **canvas2d**；presenter 以全量 texStorage/texSubImage 把原生 WebGL2 canvas 拷贝进共享 GL 纹理（`texture-presenter.mjs:1-49`，M943 的脏子矩形已被停用），在 split 点以纹理 quad 按虚拟 rect 画回（`boot.mjs:5124-5138,5267-5287`）。桥上 fail-soft 链：upload/draw 错误被 `presentWithIsolation` catch（`:4347-4356`）、仅在 `:5976-5980` 条件重抛，`presentSkipped` 只计数（`:5289-5290`）、镜像尺寸同步 try/catch 吞错（`:2626-2639`）、composite 默认管线错误吞为 undefined（`:6961-6974`）。3D 游戏被当作贴图、场景序/变换/裁剪全部旁路，是模式机最尖锐的行为证据。

### 2.8 测试假绿与 CI 空转（S4）

**`run-sample.mjs` 假绿漏洞 9 处**【代码实证，S4(a)】（`buildSampleReport :1641`，退出码 `:3443`）：

| # | 漏洞 | 证据 |
|---|---|---|
| L1 | `screenshot.errors` 被忽略：settle 超时记入 errors（`screenshot.mjs:416`）仍返回字节，`run-sample:1744-1760` 只拷进报告，唯一截图门是 `present==字字节非空`（`:1754,1801-1804`），`pass:1806` 只看 reasons+failures；`settleStable/settlePolls` 从不门禁 | wt-1396 b-deck 实证：`ok=true pass=true` 而 `screenshot.errors=["stage settle failed: CDP Runtime.evaluate timed out after 40000ms"]` |
| L2 | settle 是 best-effort：`screenshot.mjs:34-36` 失败照走；step 检查点用 ≤2 轮快速 settle（`:191`、run `:2592`），永不判稳 | 【代码实证】 |
| L3 | `stepsPass` 按设计不入 pass（头注 `:45-49`、`:1910-1915`「pass deliberately ignores steps」）；`air-gate/sample-gate.mjs` 对 `stepsPass` 0 引用只看 `report.pass`（`:820,1232`）。软失败实证：wt-1396 step4 在全部盒 w=h=0 时 `ok=true`；检查点在 `metrics.present=false` 时仍 `ok=true`（`:2615,2641`） | 【代码实证】 |
| L4 | 点击零尺寸元素被拒（`:2212-2219`）但因 L3 非致命；且 runner 全文无同步布局 flush | 【代码实证】 |
| L5 | **pass 内无像素差**：runner 内 grep tol24/golden/pixel-gate = 无；真实像素门在 `air-visual-diff/compare.mjs:1074` 与 `sample-gate.mjs:647`（tol=0），但 run-sample 从不调用、CI 也从不调用 | 【代码实证】 |
| L6 | console 门窄（`:1149-1162`，仅 error 级 + pageErrors） | 【代码实证】 |
| L7 | 帧底版过低：`minFrames` 默认 3（`:1677`）、截图门仅 `byteLength>0` | 【代码实证】 |
| L8 | canvas 截图回退（`screenshot.mjs:471`）把残图救成 `present=true` | 【代码实证】 |
| L9 | `stepsTimedOut` 只下调 `stepsPass`（`:1932`），不入 pass | 【代码实证】 |

**测试普查**【代码实证，S4 §3，词法扫描】：`test/` 共 107 子目录、1,581 个 `.mjs`、1,536 个 `*.test.mjs`、17,704 个 `^test(` 声明。`test/air-layout` 43 文件中 29 个（67%）用 `charMeasurer`（211 处）、仅 4 个提 `layoutText`，其 `helpers.mjs:205-213` 是 `width=len*charWidth`（10px/字形无任何度量）对真 `text-layout.mjs:1432 layoutText`（要求 `getAdvance:1241`）；`test/air-render` 41 文件中 31 个（76%）用 `mockGL`（172 处）、20 个断言调用次数（101 处）、**0 处 `readPixels`/`getImageData`**。全域 1,536 文件：mockGL 210 文件/1,418 处、call-count 断言 220 文件/964 处、内部 `.calls/callCount` 150 文件/1,310 处、spy 50 文件/659 处、readback 模式 67 文件/531 处——即以「mock 认为被调用」代替「像素被画对」为大宗。

**CI 现实**【代码实证，S4 §4】：`.github/workflows/pr-gate.yml:16-99` 只有两个 job（`scope-guard`、`directed-tests`），Node 20 Ubuntu，**从不跑 Chrome、构建、像素、smoke、全量测试**；`directed-tests.mjs:39-69,98` 把 `src|tools|test/<name>` 只映射到 `test/<name>`，kernel/crates/.github/docs/prototypes 未映射一律只跑 `smoke.test.mjs`（`:65`）；`package.json:12` 的全量 `node --test` 在 CI 中永不执行。`perf-gate` 等名词命中为文档字面而非执行。

### 2.9 五十一目录分类（S4(b)，全文保留）

分类方法：静态追踪 specifier（动态 `import(variable)` 仅 `air-webhost` page-loader 一处，不达 src 目录；wx bundle 拒动态 import，`engine-bundle.mjs:625`）。镜像计数：`src/` 顶层 51 目录（A 20 + C 8 + D 23，B 无独占）。

**A 类 — 浏览器核心（20，随 `air-web-boot/index.mjs` 108 文件静态闭包存活）**：
`air-assembly`、`air-audio`、`air-canvas-host`、`air-composite`、`air-contracts`、`air-font`、`air-font-stack`、`air-input`、`air-layout`、`air-platform`、`air-render`、`air-runtime`、`air-style`、`air-svg`、`air-texture`、`air-vnode`、`air-web-boot`、`air-webhost`、`transition`、`viewport-env`。

**B 类 — 预烘焙共享（无 B 独占）**：`ir`（经 `tools/compiler/compile-templates.mjs:12,17,25`）；`air-style`（经 `tools/air-compiler/rule-adapter.mjs:46`，同时属 A）。

**C 类 — 微信链（8）**：`platform`、`ir`、`ir-loader`、`ir-wx`（`wx-entry.mjs:21-23`，4 目录/7 文件）+ `font-shaper-rs`、`lk2`、`runtime`、`text-l1`（`tools/wx-build/engine-entry.mjs:19,23-32`；`kernel/session`→`src/lk2/frame`；`wx-mount-pipeline`→`runtime`）。其中 `runtime`/`text-l1`/`lk2`/`font-shaper-rs` 为 C 独占。

**D 类 — 遗留（23）**：

| 分档 | 目录 | 唯一/主要消费者（处置依据） |
|---|---|---|
| D0（src+tools+kernel 零 importer） | `air-ir`、`contracts`、`layout-l2-own`、`lk2-pool` | 无——可直接删除（连同其自有测试） |
| D1（仅 tools 引用） | `dom-bridge`(dom-p0-verify×10)、`event-geometry`(dom-p0-verify、ms1)、`fallback-policy`(tools/m2/circuit-drill)、`field-mapper`(hotpath-audit、ms1)、`font-authority`(font-authority-verify 独占)、`fragment-pipeline`(fragment-replay；prototypes/mountir/e2e-assembly 注释链，不在 wx bundle 内)、`gpu-uploader`(gpu-uploader-verify、ms1)、`layout-l2`(ms1 独占)、`layout-scheduler`(ms1 独占)、`opt-in`(m2、opt-in-planner)、`package-validator`(ms1 独占)、`perf-gate`(harness、m1、m2×15)、`reconcile`(aot-bundler、dom-p0×13)、`reconcile-ir`(ms1 独占)、`render-plan`(text-pixel-gate、prototypes)、`scene-assembler`(ms1 独占)、`scroll-controller`(ms1 独占)、`template-matcher`(aot-baseline)、`text-pack`(ms1、text-pixel-gate) | 随对应 tools 删除或改接线后删除（§6 批次表） |

终态只留 **A + B 共享（`ir`、`air-style`）+ C**，且 C 在 Phase E 后收敛为与 A/B 同一 ABI 契约的另一宿主入口，不再是独立引擎（§7 Phase E）。

---

## 3. 无妥协目标架构（五大唯一事实源）

目标态五个子系统各有唯一的事实源，互不复制语义：文档树（§3.1）、样式（§3.2）、布局（§3.3）、场景 pass 图（§4）、资源/GL 设施与字体管线（§3.5）、真预烘焙（§3.6）。任何子系统出现第二实现即未达标。

### 3.1 唯一 VirtualDocument（`air-vnode` 单棵树）

**唯一树原则**：一棵 `VirtualDocument`（`air-vnode`）同时供脚本（`air-webhost`）、CSS 级联（`air-style`）、布局（Rust ABI v2）、渲染计划（`air-runtime`）、命中测试（`air-input`）、SVG/图片资源与 `getComputedStyle` 直接读写。不存在树 B，不存在配对 `WeakMap`，不存在 HTML 序列化往返，不存在 styleRecord 拷回。

**单通道 dirty**：全部突变只经文档 dirty 队列 `doc._enqueueDirty`（`document.mjs:506-528`，已按节点合并）→ `flushDirtyBatch`（`:602-606`）→ `doc.onDirtyBatch`（`:628`）。`air-runtime` 在 `init` 时直接订阅同一 doc（`runtime.mjs:2733-2745` 已有此订阅形态），`handleDirty`（`:2757-2785`）合并记录置 `styleDirty/layoutDirty`，帧流 `resolveTree/resolveDirty → layoutTree → buildRenderPlan`（`:2905-2965`）直连。boot 不再转发记录，`markAssemblyDirtyRecords`（`boot.mjs:2851-2860`）删除。

**盖章与扩展**：

- resolver 在同一节点上直接盖章 `node.styleRecord = record`（一行写入；删除 doc-sync 的 `applyStyleResult/applyResolvedChain` 拷回与 `pseudoStatesOf` 桥，因 `resolver.mjs:3458-3460,3650-3653` 本就直读 `node._pseudo`）。
- sibling/`+`/`~` 与结构性 `:has` 的展开从 `doc-sync forwardStructural`（`doc-sync.mjs:1180-1214`，及 resolver 规则 AST 扫描 `:440-466`）迁入 `StyleResolver.expandDirty(records)`：仅当 resolver 存在相应组合子/结构规则时才产出父/祖先/兄弟记录。展开是纯 resolver 语义，不涉及任何节点配对。
- `getComputedStyle` 只保留借用模式：级联在脚本运行前由初始 CSS + 预取的 link 文本建唯一 resolver，脚本新增样式时更新同一 resolver；删除 `computed-style.mjs` 的 owned-resolver 回退（`:1971-2045`）、懒借用适配（`:1951-1964,2049-2059`）与 nodeMapper（`:2053-2060`）——三套解析面收敛为一套（对应 S1 §1.2）。
- SVG 注册表直扫唯一 doc；`svgResourceOf(node)` 直读节点 registry key；删除 `createLiveSvgStyleBridge`（`boot.mjs:3145-3157`）与 `resolveLiveNode` 跳转（`:3253-3272`）。图片加载器直挂唯一 doc（现挂树 A，`boot.mjs:3124-3132`），资源映射不再跨树合并。

**同步读布局（ensureLayoutCurrent）**：游戏代码在脏状态下读 `getBoundingClientRect`/`clientWidth`/`offsetWidth`/`scrollWidth`（现经 `nodes.mjs:4315-4388 _layoutRect()` → `doc._layoutProvider`）或 `air-input` 命中测试读样式时，必须先同步收敛：

1. `runtime.ensureLayoutCurrent()`（或 `assembly.syncForRead(node)`）：文档有 pending dirty 时，先 `flushDirtyBatch` → `resolver.resolveDirty`（若 styleDirty）→ `layoutEngine.layoutTree(root, ctx)` 并清 dirty 位，再返回盒。
2. 重入保护：`ensureLayoutCurrent` 执行中（布局回调再读几何）直接返回上一帧已发布盒，禁止递归布局；重入计数超限抛错（ fail-fast，不静默返回陈旧）。
3. 命中测试 `getStyleOf(node)` 改为 `ensureStyleCurrent(node)`（只 flush+`resolveNode`），取代 `refreshLiveStyle` 的全量 re-flush/re-buffer/扫描（S1 实测其脏路径 0.5–1.3ms/次的放大源头随 doc-sync 一并删除）。
4. 盒查询直读 `boxes.get(node)` 或 `runtime.getLayoutBox(node)`（`runtime.mjs:2750` 已有入口）；`layout.mjs` 删除 `resolveNode`/`pairs`/`pairDocuments`/resolver `_cache` 窥探，只留单树盒捕获（保留 `createLayoutFeedback` 的盒捕获形态：包 `layoutTree` 回调登记盒，`:926-957`）。

**assembly 入口改造**：`createAir1RuntimeAssembly` 接受 `options.doc`（活树）而非 `options.html` 字符串；`assembly.mjs:1452` 仅在未传 doc 时建树（保留给纯 Node 测试/工具入口），`:1456-1537` 的 resolver/layout 接线与 `:2201 runtime.init({root, doc})` 不变语义但 doc 为唯一树。boot 删除 `buildAssemblyHtml`、`assemblyHtmlInfo`（`boot.mjs:6837-6842`）与 doc-sync 创建/配对/包装栈（`boot.mjs:7328-7334,7186-7307`）。

**节点 nodeId 统一**：`present-split` 的 `collectRootNodeIds(handle.doc)`（`boot.mjs:4805`）在单树下与游戏代码读到的 nodeId 一致（每 VNode 单调分配，`nodes.mjs:2647`）；split 机制本身在 §4 随模式机一并删除，此条只保证迁移期（Phase A）计划 nodeId 与脚本可见 nodeId 一致可验。

### 3.2 唯一样式编译与表示（`StyleRecord v2`）

**唯一解析器**：`air-style`（`values.mjs` + `resolver.mjs` + `selector.mjs`）是全局唯一 CSS 解析器与级联器。S2 §1.4 的每一行重复实现按下列归并表收敛，验收是「每个 CSS 属性在 `air-style` 之外无 `parse*`/`resolve*` 定义」（CI grep，见 §5.4）：

| 属性 | 唯一归属 | 删除的重复实现（出处见 §2.3 表） |
|---|---|---|
| color（含 color-mix/lab/oklch/hwb） | `values.mjs:574 parseColor`（CSS Color 4 全集） | batch/filter-exec/field-mapper/text-pack/color-tween/canvas-backend 六份 |
| clip-path 解析与符号求值 | `values.mjs` 一组 parse + 一个 resolve | `clip-path.mjs:1120` 重复 tokenizer、`:1324` 包装分叉、batch/group-layer 渲染侧再解析 |
| filter/backdrop-filter 链 | `values.mjs:4432 parseFilterList` | filters/filter-exec/render-plan/image-resources 四份 |
| transform / transform-origin | `resolver.mjs:2044/1899`（符号→数值在 resolver 内一次求值） | air-input/transform、hit-test 重复、render-plan、vec-layout、air-input/hit-test 五份 |
| border-radius | air-style 一份（长手展开+全局缩放归一在此） | render-plan/hit-test/vec-layout/batch-key/vnode-style 六份 |
| gradients/background | `values.mjs:2689/2814` | gradient-params/background-geometry/render-plan/batch 四份 |
| box-shadow/text-shadow | `values.mjs:2576` | filter-exec/group-layer/render-plan/batch/canvas-backend 四份 |
| text-stroke/decoration/overflow | `values.mjs:2940/3221` 等一组 | render-plan/glyph-atlas/batch/js-layout/layout-options 五份 |
| font-family/font 简写 | `air-font-stack/index.mjs:624`（字体域唯一） | render-plan 宽容第二解析器（`:1381`）等六份 |
| table | `air-style/table-style.mjs` | js-layout 第二份 border-spacing |
| kinsoku 禁则表 | Rust FontAsset 烘焙类表（§3.3），JS 仅图集期一张镜像且只读 | `js-layout` 自有表删除；`text-layout` 表与烘焙表同源生成 |

漂移裁决原则：两份解析器结果不一致时，以**权威 CSS 规范文本 + 原版 Chrome 实测**为准定唯一实现，先落 per-property golden fixture 再删重复（S2 §3.6 Phase 0），禁止取任一现有实现「先赢后补」。

**StyleRecord v2 紧凑二进制槽**：新建带版本字段的固定步长记录，取代 80 字记录+BoxExtras+隐藏键三轨。步长取 **128 个 u32 字（512B）**：前段为现 80 槽的等价物（布局/绘制热字段：display/position/尺寸/边距/边框/背景/字体/flex 基础），后段补齐现无槽字段；全部 extras 与 side 数据按 `style_id` 索引进入 §3.2.1 的唯一 side-table 集合。硬约束：

- 记录内**零字符串字段**；`cssText`、`getPropertyValue` 字符串、记录隐藏键 `__airMathLengths` 一律禁止出现在布局与渲染计划的代码路径。math 长度（min/max/clamp/calc）在 resolver 求值期展开为数值槽，或进 side 表的 typed AST 节点（§3.2.1），布局层只读数值。
- ref 槽（grad/shadow/clip/filter/bg-layers/grid/anim/table/text-stroke/transform）只存 side 表索引（u32，0 = 无），side 表行结构由单一 schema 模块定义并导出 validator，下游只引索引不持原文。
- 版本字段单调递增；ABI 版本与内核 `air_layout_abi_version()` 一致（§3.3），记录布局变更须同步改 Rust 侧编译表与 JS 序列化器（§7 Phase B/C 门禁含 parity harness）。

#### 3.2.1 side-table 完整清单（按 style_id 索引，唯一 schema）

| side 表 | 内容（typed，无字符串原文） | 现来源（合并自） |
|---|---|---|
| `gradients[]` | 每停点 offset（数值/百分比已解）、color RGBA f32×4、几何参数（角度/端点/形状/尺寸） | GRAD_REF、backgroundLayers 渐变层、gradient-params |
| `shadows[]` | box/text 两类：offset/blur/spread/color/inset 标志 | AUX_SHADOW_REF、`getStyleShadows`、BoxExtras boxShadow/textShadow |
| `transforms[]` | 3×3 矩阵元素、percent 系数（translate % 的 w/h 基准已绑定）、transform-origin 数值（对盒已解或符号+盒解算在 Rust） | TRANSFORM_REF、`percentTransformRecordOf`、transformOrigin extras |
| `clipShapes[]` | 符号 shape（kind/点表/半径/位置令牌）+ fill rule；**resolved 几何由 Rust 按盒求解**（§3.3 输出 resolved clip 列），JS 不再 `resolveClipPathForBox` | clipPath/resolvedClipPath/clipBox 三 extras、`attachResolvedClipPath` |
| `filters[]` / `backdropFilters[]` | 链步：kind + 数值参数数组（blur 半径、亮度矩阵、drop-shadow 引用 shadows[] 等），无字符串 | filter/backdropFilter extras、`getBoxExtras` |
| `bgLayers[]` | 每层：类型（color/gradient/image/text）、size/position 数值、repeat、clip、image 资源 id | `getBackgroundLayers`、backgroundSize/Position（现声明不交付，v2 必须交付） |
| `gridTracks[]` | 行/列 track 定义（px/fr/%/minmax/fit-content 已归一）、命名区（可选，具名时进表） | `getGridStyle`、getFlexBasis 之外的 grid 面 |
| `flexExtras`（并入记录槽优先） | flex-basis、align-self/content、order、justify-self、aspect-ratio、vertical-align、float/clear、text-overflow、text-decoration、objectFit/Position | 80 字缺槽项 + `getFlexBasis`/`getMarginAuto`/`getTableStyle` 等 getter 分散面 |
| `animations[]` | keyframes 引用、duration/delay/easing 数值、填充模式；transition 长手展开数值 | animation/transition extras（现仅字符串）+ `getAnimationStyle` |
| `textExtras` | textStroke（width/color）、textFillColor、fontVariantNumeric、whiteSpace/wordBreak/overflowWrap、fontStyle | textStroke/textFillColor 等 extras + getter |
| `tableStyle`（并入记录槽优先） | tableLayout、borderCollapse、borderSpacing（数值）、captionSide、emptyCells | tableStyleOf 字符串链 + `getTableStyle` |
| `images[]` | 资源 id、intrinsic 宽高、object-fit 参数（与文档树资源表同源） | BG_IMAGE_RES_ID、图片表面状态（单树后直读） |

迁移原则：(1) 先以现 resolver 输出建 v2 golden（每节点 v1 记录+extras+10 getter 快照），parity 以「v2 解码回 JS 对象与 golden 逐字段等」为门；(2) 消费者逐属性切换（布局→渲染计划→命中测试），切换期只许内部 adapter，Phase B 合并时 adapter 删除（§7）；(3) resolver 的 10 个 side getter、`getBoxExtras` 克隆面（`:5208-5222` 克隆 shadow 数组）、`buildBoxExtras` 发射面全部删除，改为「记录槽 + side 表视图」只读接口。

### 3.3 唯一布局引擎 = Rust 增量持久内核（ABI v2）

**引擎唯一性**：Web 与微信小游戏共用同一 `audit-layout-kernel` wasm 与同一 ABI v2。JS 侧只保留「级联 → 二进制序列化器」与字形光栅图集（§3.3.4），布局求值零 JS。现 Rust 内核已有 flex/grid/table/multicol/inline/cache（`layout/mod.rs:72-85`）与持久子树缓存（`cache.rs` 2,085 行）、逐字形 advance 输入面（`input.rs:180-182`），在此之上正面补齐：typed StyleTable ABI、sticky、伪元素合成、rich 输出列、FontAsset（见 ABI v2 设计）。

#### 3.3.1 ABI v2 输入（SoA 列，little-endian，4 字节对齐；会话内缓冲跨帧持久）

**Header**：`abi_version`、`flags`（full/incremental）、`viewport_w/h`、`root_font_size`、`node_count`、`style_count`、`text_run_count`、`font_asset_id`、`scroll_x/scroll_y`（sticky/clip 视口基准）、`dpr`。

**节点列**（每节点一行，`node_index` 为行号，外部 id 单独映射）：

| 列 | 类型 | 说明 |
|---|---|---|
| `parent_index` | i32（-1 为根） | 父行号 |
| `children_csr` | CSR：`child_offset[node_count+1]` + `child_index[]` | 子行区间 |
| `style_id` | u32 | 索引 StyleRecord v2 表（§3.2） |
| `flags` | u32 | has_text、display_none、fixed、absolute、sticky、伪元素 kind（before/after，见下）、first_line、transform_cb、replaced_intrinsic、order 存在位 |
| `text_run_id` | u32 / NONE | 索引文本运行表 |
| `intrinsic_w/h` | f32×2 | replaced 元素固有尺寸（SVG viewBox 等） |
| `col_span/row_span` | u16×2 | table 跨度 |
| `external_node_id` | u32 | 回映射文档节点/命中测试 |

**StyleTable**：固定步长 128×u32（与 §3.2 同布局），枚举/单位/数值全 typed；每 style_id 的 side 表索引内嵌于对应 ref 槽（gradient/shadow/transform/clipShape/filter/backdropFilter/bgLayers/gridTracks/animation/textStroke/table）。Rust **禁止** `serde_json::Value` 字符串解析（现行 `style.rs:4` 与 459 行 numparse 的字符串面在 ABI v2 中删除；旧 LK2 90 键字符串池（`compiled_style.rs:61-152`）仅在 Phase C 临时并存、Phase 末删除，§7）。

**文本运行表**：UTF-8/UTF-16 字节缓冲 + 每 run 的 `style_id`（字体槽：face 链 id、size、weight、style、letter/word spacing、line-height、white-space、transform、align、direction）；可选逐字 advance 覆盖列（仅测试 oracle 用，生产禁填）；伪内容走 `advance_only` 面（现 `input.rs:188-192` 形态保留并入文本运行）。

**FontAsset 烘焙段**（构建期生成，运行期只读，见 §3.3.3）：face 表（metrics：unitsPerEm/ascent/descent/lineGap/xHeight）、cmap 覆盖区间、逐字形 advance 行（稠密表或 delta 编码）、kern 行、断行类表（UAX#14 核心 + kinsoku 禁则类区间）。每 run 的 face 链以区间表在内核内选面——**Rust 内零 JS 测宽回调、拒绝 0.5em 猜宽**：面缺字或资产未覆盖 → 编译期/烘焙期报错，运行期无猜测分支。

**伪元素输入**：origin 节点行号 + 伪 style_id + 内容 text_run_id 挂入节点列的 pseudo_kind 位；**Rust 合成伪盒**进输出行（带 `pseudo_kind`、`origin_index` 列），JS 不再合成合成节点（删除 `js-layout:686-730` 三 getter 合成面与 `pseudos` 结果表）。

**sticky 输入**：由节点 `position:sticky` 槽 + inset 槽 + scroll 视口（Header `scroll_x/y`）在内核内求解；输出 sticky 表（§3.3.2）。scroll 容器位移由宿主以 `air_layout_relayout` 的命中范围参数触发 sticky 子树重算，内核负责钳制（cb 矩形/intersection 规则）——sticky 不再是「静态位 + side Map」（现 `js-layout:217-219,340` / Rust 0 实现的双缺口一次补齐）。

#### 3.3.2 ABI v2 输出（SoA 列，每存活节点一行含合成伪盒）

| 输出列 | 内容 |
|---|---|
| `rect_border` x/y/w/h | 边框盒（f32×4） |
| `rect_content` x/y/w/h | 内容盒 |
| `rect_margin` x/y/w/h | 外边距盒（含 auto 解析后值） |
| `baseline_y` | 首基线（替代 0.8em 估算模型） |
| `line_start/line_count` | 断行表索引（见下） |
| `scroll_w/h` | scroll 宽高（现 JS 引擎独有面，Rust 旧 ABI 缺，v2 补齐） |
| `clip_rect` x/y/w/h | 祖先 overflow 交集（fixed 逃逸为哨兵） |
| `flags_out` | clipped/fixed/sticky/pseudo/ellipsis/display_none/transform_cb |
| `sticky_index` | sticky 表行号或 -1 |
| `transform_resolved` | 6×f32 矩阵 + pct 已应用标志（world 累乘在渲染层做，§4；布局层给局部已解值） |
| `clip_resolved` | resolved clip 几何表索引（Rust 由 clipShape side 表 + border 盒求解：多边形点表/圆椭圆参数/inset；删除 JS `resolveClipPathForBox`） |
| `paint_order_key` | (z_index, 树序) 排序键（现 Rust 无 paint/hittest 序，v2 补齐） |
| `external_node_id` | 回映射 |

**行表**：node 行、line_index、start/end_char、x/y/w/h、baseline_y、flags（first/last/ellipsis）。**sticky 表**：node 行、margin 盒、钳制 cb 矩形、inset 起止（px/auto）、子树区间。**resolved clip 几何表**：node 行 + shape 点/矩形/半径（§4 stencil 与 SDF 共用）。**dirty/touched 范围**：行号表 + 子树 [start,end) 区间，宿主只重传/重画 touched 行（与 §3.5 脏区间上传衔接）。

**入口导出清单**（`air_layout_*`）：`air_layout_abi_version()`、`air_layout_session_new()`、`air_layout_set_tree(全量列)`、`air_layout_apply_delta(节点/样式/文本增量)`、`air_layout_relayout(dirty ptr, count, viewport)`、`air_layout_output_ptr()/stride()/count()`、`air_layout_lines_ptr()/stride()/count()`、`air_layout_sticky_ptr()/count()`、`air_layout_clip_ptr()/count()`、`air_layout_touched_ptr()/count()`、`air_layout_session_free()`。增量语义：节点/style 缓冲持久、按 style_id/内容/gen 键子树重算、输出原地写行 + 行 gen 计数（复用 `cache.rs` 子树缓存）。旧 LK2 导出命名空间在 Phase C 末整批删除。

#### 3.3.3 FontAsset 烘焙器（构建期，Node 工具 + 同一 `fs_*` wasm）

- 烘焙器用 `crates/audit-font-shaper` 的 **14 个 `fs_*` 导出**（现行 `air-font/font-shaper.mjs:28-48` 清单）对每 face/实例发射：unitsPerEm、ascent/descent/lineGap/xHeight、cmap 覆盖区间、逐字形 advance（稠密行或 delta）、kern 行/对、断行禁则类区间（UAX#14 核心类别 + 中日韩 kinsoku 起止类，两张分叉表自此同源，§2.3 漂移关闭）、连字存在标志。
- 复杂整形（GSUB 连字、可变字体 variation 实例）现行 shaper 无导出（`font-shaper.mjs:50-57` 自述）：烘焙期若面含此类需求 → 静态实例烘焙或构建报错，**禁运行期静默回退**；决策随 Phase C 的资产尺寸预算一并冻结（微信主包字体压力见 S2 §4，须子集化预算，数字在 Phase C PR 内以实测为准）。
- 运行期光栅化（glyph atlas，平台 canvas）按烘焙 face id 与 metrics 索引，Rust 与图集共用同一 advance 真值，不再有 JS 测宽器与烘焙资产两份度量。

#### 3.3.4 JS 只保留两件事

1. 级联 → 二进制序列化器：`air-style` 解析一次产出 StyleRecord v2 + side 表二进制（§3.2），零字符串下游。
2. 字形光栅图集：按 FontAsset metrics 光栅化并登记 atlas 页（§3.5 资源层统一上传）。`measureTextRun` 回调、21 hook、0.5em 回退、`wrapFallbackText`、js-layout 自有 kinsoku/探针扇出（`:1982-1988` 等）随 js-layout 删除（§6）。

### 3.4 真预烘焙管线（构建期离线编译接线）

现状是「编译器建成、无人消费」（§2.2）。真预烘焙的接线契约：

1. **CSS 规则/选择器预编译表**：修好并接通 `tools/air-compiler` 与运行时格式契约——现状 `rule-adapter.mjs` 自述形状不匹配并运行期二次解析，此契约必须在 Phase B 以「离线产物与运行期 `compileCssTextsToRules` 结果逐规则深等」测试定版。运行期删除 `compileCssTextsToRules` 现场文本编译（`assembly.mjs:1456`）与 `rule-adapter` 二次解析；boot 启动直接反序列化选择器桶索引与规则结构（对齐愿景路线 B2：启动直接加载索引而非重编译）。
2. **静态模板/组件 IR 直载**：`tools/compiler` 产物必须消除空壳——`SEC_DRAW_PLAN elementCount=0`、`statePatch 0 记录`、`synthetic-layout-v1` 槽偏移三项现状（S1 §2.2）逐项消除，产物经 `air-assembly` 直载到唯一文档树（模板骨架节点 + 槽位表），浏览器 boot 与微信 wx-entry 消费同一包格式与同一契约测试。`src/air-ir`（0 引用死代码）与 `tools/compiler` 的容器实现二选一收敛为唯一 AIR1 实现，另一删除（Phase B 决策，证据写进 PR）。
3. **字体 FontAsset**：§3.3.3 烘焙器产物随游戏包进分包（微信主包零增量约束见 §5.2 门禁：烘焙数据进分包不进主包，与愿景 B1b 的分包口径一致）。
4. **动态层**：预编译只覆盖静态规则/模板/字体；内联样式、脚本新增样式与动态类变更走运行期增量级联产出同一 StyleRecord v2（§3.2）——预编译与增量产出同 schema，不存在「烘焙样式」与「运行时样式」两套记录。
5. **禁止二次预热**：与 `audit/docs/00-VISION-AND-BOUNDARIES.md` §6「防回潮与已证伪路线止损红线」的「启动期 `prewarm` 已整层删除」结论一致（该节表格行：`c335c73` 决策删除、`src/page/prewarm.js` 已物理删除，禁止任何形式的启动加载预热水层/manifest 网络请求）：预烘焙是构建期数据，不是运行期自采样；运行期不做 Live Self-Warm 类自举。

### 3.5 唯一资源/GL 设施与字体管线

**单一纹理管理器**（合并五实现，§2.6）：`texture-manager`（texStorage2D 语义、逐纹理 `texParameteri` 缓存、UNPACK 保存/恢复、脏合并、预算淘汰）为底座，吸收 `texture-pipeline` 的图集页/图片页划分（IMAGE_PAGE_BASE 65536、SVG_PAGE_BASE、典范 URL 键、别名/引用计数、异步去重）与 `image-resource-uploader` 的图片池（指纹/预乘/flipY）与 boot 镜像页池；`texture-presenter` 的独立 quad 程序与自管上传删除，canvas 纹理只经此管理器以脏子矩形上传（M943 曾停用的脏子矩形路径以管理器脏合并语义恢复）。数据纹理（grad/clip 表）**同一 RGBA32F 表一次绑定**：生命周期归管理器独占，禁止 `deleteTexture` 与绑定恢复交错（§2.6 的重绑已删纹理 bug 类自此不可能）。

**单一上传与状态**：实例 VBO 统一走 `gpu-uploader` 脏区间上传（gap 合并 64 语义保留），渲染器现行每帧全量 `bufferSubData(0, view)`（`renderer.mjs:1922-1944`）删除；GL 状态缓存、`program` 缓存、VAO/VBO、纹理单元归一（合并 `gpu-uploader/state-cache.mjs` 601 行与 `renderer.mjs:1129-1545`、`blur.mjs:1570` 三处快照/恢复实现为一）；`GL_FALLBACK` 枚举表去重（现 ~10 模块重复）。grad/clip 数据纹理全帧/全 pass 只绑定一次（消灭 batch 级重绑断裂，§4.4）。

**字体管线唯一**：只保留一个 Rust shaper wasm 与唯一 JS 封装 `air-font/font-shaper.mjs`（14 `fs_*`）；删除 `font-shaper-rs/index.mjs` 第二封装与 `l1-bridge` 简写解析（`l1-bridge.mjs:159,210`）；构建期烘焙器与浏览器运行期共用同一封装的导出面（烘焙走 Node 侧同一入口）。`font-authority`（仅 `tools/font-authority-verify` 消费，S2 §2.4）与 `text-l1`/`text-pack` 的浏览器外路径随 Phase E 收敛处置（§6）。

### 3.6 五源总览

| 事实源 | 唯一实现 | 禁止的第二实现 |
|---|---|---|
| 文档树 | `air-vnode` 唯一 VirtualDocument（§3.1） | 树 B、`doc-sync`、任何镜像/配对层 |
| 样式 | `air-style` 解析器 + StyleRecord v2 + side 表 schema（§3.2） | BoxExtras 旁路、字符串字段、第二 parser |
| 布局 | Rust `audit-layout-kernel` ABI v2（§3.3） | js-layout、LK2 90 键字符串池、任何 JS 布局求值 |
| 场景绘制 | 唯一 WebGL2 pass 图 + `validateSceneStrict`（§4） | 三模式机、split、离屏桥、metadata-only |
| 资源/字体 | 单一 texture manager + gpu-uploader + 单 shaper 封装 + FontAsset（§3.3.3/3.5） | 五上传实现、第二 shaper 封装、0.5em 回退 |

预烘焙（§3.4）横贯列 1–3 的构建期：规则表、模板 IR、FontAsset 在构建期以与运行期**同一 schema** 产出，运行期加载而非重解析。

计算/状态内核归属（ADR-030 终态愿景）：五源中的计算与状态逐步全部收敛到 Rust/wasm 持久核心（样式/级联、布局、shaping、render-plan、几何/裁剪、批数据准备等），JS 仅保留宿主薄壳与最小 VirtualDocument 对象层；详见 ADR-030 与 `docs/00` §1.0。

---

## 4. 唯一 WebGL2 场景 pass 图

### 4.1 共享主 context 与节点类型（无模式机、无桥）

- boot 从启动即创建**唯一共享主 WebGL2 context**。游戏对每个主画布调用 `getContext('webgl2')` **一律路由到该共享 context**，包括尚未挂载 DOM 的 canvas（detached 的 boxhead 场景，S3 §3.2 的 M1314 根因在此消解）；拒绝铸造孤立 context、拒绝「原生 canvas → 纹理拷贝上屏」的桥。游戏若可达第二 context（无法拦截的原生铸造）则在启动门报错（fail-fast），以便接入时纠正游戏代码而非引擎侧打桥。
- 场景节点类型（同一有序 paint 列表，按树 paint order / z-index 展开，每节点展开为显式 pass op）：
  - `Game3DNode`：游戏在自身场景槽位以插入回调直绘主帧缓冲；视口/裁剪/letterbox 从节点 world rect 求出。非纹理、非离屏。
  - `Game2DTextureNode`：2D canvas 只以脏子矩形上传进纹理管理器（§3.5），作为普通纹理节点按场景序、带完整 transform/clip/opacity 绘制。
  - `DomNode` / `DomTextNode`：背景/边框/阴影/渐变、图片/SVG quad、字形；world transform 树形累乘、clip 栈树形嵌套。
  - `GroupNode`：opacity<1 隔离、`mix-blend-mode`、`filter`、`clip-path`、mask 的组边界，展开为 push/execute/pop 的 FBO pass。
- 删除：`AIR_WEB_BOOT_MODES` 模式机与 `detectCanvasMode`/`syncAutoMode`；`present-split.mjs` 全部启发式；isolated-context 铸造与 presenter 桥；`createDrawRenderPlan` 双视图（`render-plan.mjs:9767-9827`）与 `isFilterRenderItem` 角色启发（`:9716-9732`）。

### 4.2 每元素严格 CSS 画序

每个元素的 paint 列表严格按 CSS 规范序展开：

```
backdrop-filter  →  background/border/box-shadow  →  children/text  →  outline
```

- **backdrop-filter 在自身背景之前执行**（杜绝 §2.5 的 pass 序 bug）：backdrop pass 在元素槽位从当前 target 拷贝元素之下区域（§4.3），故只采元素之下内容；自身 bg/border 随后正常画在其上；子代/文字画在其上且不被回卷模糊。
- 删除 classic post-draw 复合回退（`runtime.mjs:3336-3347`、`boot.mjs:7058-7077` 的 snapshot-null 路径）与 composite 错误吞没（`boot.mjs:6961-6974`）。
- `mix-blend-mode` 进 GroupNode 隔离 pass（§4.1），由场景序合成（删除 `render-plan` 0 引用静默吞属性，§2.5）；opacity<1 且无隔离触发属性时才乘入颜色，**有隔离属性必须走组 FBO**（组不透明度作用于整组渲染结果，禁止父 opacity 逐子乘法代偿组隔离，现行 `:8428` 等乘法点只对非隔离场景成立）。

### 4.3 FBO 精确尺寸纪律

- backdrop/filter/组 FBO 一律 **exact content-size**：`contentW=ceil(R.w*dpr)`、`contentH=ceil(R.h*dpr)`，R 为目标区域与元素边框盒的交。池租约携带显式 `contentW/H`；一切采样走显式 `contentRect` UV 映射；**padding 强制 clear**（租约 acquire 时清整桶或清 padding 区，二选一写死在管理器契约），杜绝 §2.6 的池旧像素漏入与 UV 上移（1000×900 于 1024×928 的 28/928 位移类 bug 在显式 contentRect 下构造性消除，并以该尺寸对为回归用例）。
- blit/copy 源目标均不得拉伸（源视口 = 内容矩形，目标视口 = 内容矩形）；32px 桶只允许作池分配粒度，不得进入任何 UV 计算。
- filter 子树 FBO 尺寸 = 元素绘制范围（盒 + filter 外延：drop-shadow 足迹/blur 外扩）与设备上限的交；超限或不支持的链 → `RenderContractError`（§4.5），禁止截窗静默绘制（现 `group-layer:2351-2376` 的静默截窗删除）。

### 4.4 变换、圆角与子树裁剪

- **变换树形累乘**：每节点 `world = parent * local`（transform-origin 在局部空间应用），字形携带完整 world matrix。删除逐元素 transform 与 `IDENTITY_MATRIX` 字形（§2.5）；2×3 仿射足够覆盖 CSS 2D transform，3D/perspective 在 Rust 输出与契约层显式拒绝（编译/开发门报错，不静默压平）。
- **局部空间求值**：一切逐片元测试（SDF/裁剪/阴影/纹理）在元素局部坐标进行（varying 传局部坐标或逆 world），旋转/缩放/镜像元素与子代几何精确跟随——消灭现行裁剪在布局坐标求值不随变换（S3 §2.1）与边框半径 SDF 局部/裁剪全局的方向不一致。
- **椭圆角精确 SDF**：四角独立椭圆半径 `vec2 radii[4]`（或等价 radii4×2）进 shader；CSS 全局角重叠缩放（所有角按规范比例统一缩放）在 plan 期对八个半径一次性应用，删除逐角 `min(rx,ry)` 压圆（`render-plan:1066-1097`）与逐角钳制（`shaders:422-433`）。
- **子树裁剪 = stencil clip 栈**：多边形/inset/圆/椭圆/圆角矩形均可作裁剪形状。pass 图以 `CLIP_PUSH/CLIP_POP` op 操作 DEPTH24_STENCIL8 target：`colorMask(false)` 画形状入 stencil（even-odd 用 INVERT 累积，nonzero 用增减计数）、画子树时 `STENCIL_TEST` 要求当前深度、嵌套深度计数管理出栈恢复。深度平面用尽（>7 层多边形嵌套）时溢出到 FBO mask 层（组内递归）。彻底淘汰：扁平列表继承启发式（`planItemInheritedClipShapes`）、rect 重叠弹栈猜测、以及「靠 clipCov discard 赌纹理」（全零纹理/超 64 点 fail-open）。
- **多边形数据表无上限**：动态 RGBA32F 数据纹理行宽按本帧最大点数定（`2+2*maxPoints` texel），packing 存头（kind/fill-rule/点数/边范围），**无 64 点上限**；溢出当前纹理容量 → 扩表重传（管理器策略），不丢弃、不整盒放行。上游 4,096 点域（`side-records:278`）全域合法。
- **批合并只看真实状态**：program、纹理绑定、scissor（只作快粗剔除且与 stencil 取交）、clip/stencil 状态、pass 边界。grad/clip 数据纹理全帧一次绑定，不逐批重绑断链（§2.6）。诊断必须输出按原因分账的 draw-call 计数（program/texture/grad/clip/scissor/pass 各几刀）——S3 记录 deck 66 次 drawCall 的断裂归因从此可查（静态机制已定位未重测，见 §9）。

### 4.5 fail-fast 契约（validateSceneStrict）

pass 图构建前对每个节点/抽取 op 做契约校验，失败抛类型化 `RenderContractError` 并使该帧失败（开发门与像素门同时红）：

- rect/matrix/半径/颜色/UV 有限性、world matrix 可逆、clip 形状合法且点数在动态表容量内（超限先扩表，扩表失败才抛）、纹理页句柄存在、filter 链受支持、backdrop mask 受支持、z-order 全序。
- 每条 CSS 属性要么精确实现，要么在校验期报错（错误信息含属性名、node id、值）。删除清单（与 §2.5 逐条对应）：missingTexturePolicy 跳过、unsupported-filter 跳过、`metadata-only` 背景层、repeating/conic 渐变单项近似、polygon 超限 fail-open、非 solid outline 静默不画、identity/unsupported 链静默 no-op、双份 GRAD_REF 发射序、classic composite 回退、composite 错误吞没、ellipsis 复用错误字形 UV（§3.3.3 烘焙表出专用 U+2026 advance/图集条目后，此近似结构性删除）、SVG 无 registry 的 legacy 双画回退（改为契约缺少资源 → 报错或显式空树由校验结论决定，不猜）。
- `render-anomaly-probe`（事后扫描）降为诊断附件，不得充当门禁（§2.5）。

---

## 5. 硬门禁与测试纪律

### 5.1 `run-sample` 严格 pass（替换现行判定，不双轨保留）

现行 `pass`（`run-sample.mjs:1806`）的九处漏洞（§2.8）整批修复，**替换而非叠开关**：

```
pass = ready ∧ scripts-ok ∧ diagnostics-ok ∧ runtime-ok ∧ console/JS/GL 零错误
     ∧ screenshot.present ∧ screenshot.errors == []
     ∧ settleStable == true
     ∧ (steps 请求时) stepsPass == true
     ∧ 全程无 CDP/settle/frame-wait/capture 超时或异常
     ∧ pixel.pass（§5.2）∧ 结构断言（§5.3）
```

- 任一 CDP/settle 超时、`screenshot.errors` 非空、`stepsPass=false`、console/JS/GL 错误一律 `pass=false`（对应 L1/L2/L3/L6/L9）。`screenshot.mjs:34-36` 的「失败照走」与 `:471` 的 canvas 残图回退删除：无稳定截图 = 失败，不救残图（L8）。
- `air-gate/sample-gate.mjs` 同步改判 `report.pass ∧ ok ∧ stepsPass ∧ pixel.pass`，删除「设计上忽略 steps」（L3）的头注契约。
- 采样模式（无黄金对照的探索运行）必须强制 `ok=false` 并标注 incomplete，禁止以采样绿进入任何门禁结论（防 L7/L8 式假绿再生）。

### 5.2 原版 Chrome 黄金像素门（强制）

- 每游戏/每屏幕在**至少两个视口尺寸**对拍冻结黄金（golden 只来自原版 Chrome，愿景硬边界不变）。用既有 `computeVisualDiff`（`tools/air-visual-diff/compare.mjs:1074`）的 tol 口径：报告必须含 `pixel.goldenId`、`pixel.diffRatio`、`pixel.tol` 与 `pixel.pass`，超阈值即红；**门禁模式下缺黄金 = `pass=false`**。
- 现成两门（`compare.mjs` tol24 与 `sample-gate.mjs:647` tol=0 两套口径）收敛为一：预算阈值写入门禁配置单点定义，两工具共读，禁止各定阈值（防一处放宽）。
- 黄金集选取（每款游戏的菜单/玩法/HUD 关键屏、低高两视口、含 3D 场景的机型）为 Phase 0 任务（§7），选取清单入仓，新增屏必须先采原版黄金再开工。

### 5.3 结构断言

像素门之外每样本必须过结构断言：`drawnBoxes>0`、`sharedGlPresentedFrames>0`（webgl2-3d 场景）、检查点 AX 结构断言（`metrics.present==true` 才可绿，消灭 §2.8 L3 中 `present=false` 仍 ok 的软失败）、步骤语义断言（点击目标零尺寸盒、位移阈值、文本非空等从「诊断」升为 pass 条件，S4(c) P4）。webgl2-3d 场景另断言「零隔离 context」（§4.1）：出现第二 context 即红。

### 5.4 CI 与测试重写原则

CI 现状（S4 §4：两 job、从不跑 Chrome/构建/像素、全量测试永不执行）整批改造：

| 改造项 | 内容 |
|---|---|
| 内核门 | `cargo test`（`crates/audit-layout-kernel` + `crates/audit-font-shaper`）进 CI 必需检查；wasm 与 `dist/` 一致性检查（重编逐字节核对，沿用 audit-layout-kernel 既有 hygiene 纪律：预算上限 + 结构不变量 + provenance） |
| 浏览器像素门 job | render/layout/font/boot 触碰 PR 必跑 §5.2 像素门（双视口 + 原版黄金）；确定性门占槽纪律沿用既有 `.team/slots`/chrome.lock 规则（见 audit `AGENTS.md` §1A.9），本蓝图不另立渠道 |
| 全量纯 Node 测试 | `node --test` 全量进 CI（现 `package.json:12` 从未在 CI 执行）；`directed-tests` 映射补齐 kernel/crates：未映射目录不再回退 `smoke.test.mjs`（S4 §4 的核心空转点） |
| 真字体度量测试 | layout 文本用例以真 `layoutText` + `FontShaper`/FontAsset 度量替代 `charMeasurer`（`test/air-layout/helpers.mjs:205-213` 的 `len*charWidth` 退出）；kinsoku/断行/spacing 探针用例逐项真实化 |
| 渲染读回测试 | `air-render` 的 mock-gl 仅留 smoke 级；新增 `readPixels`/`getImageData` 对黄金的像素读回用例（现 0 处） |
| grep 守卫 | CI 增加静态守卫脚本：①运行路径零 CSS 字符串二次解析（`cssText`/`getPropertyValue` 在 layout/render 路径零命中，函数级白名单除外且注明）；②布局零 hook 参数（`createJsLayout` 21 hook 名零命中）；③每属性 parser 唯一性（§3.2 归属表逐行建 grep）；④无 `fallback-policy`/`opt-in` 残留引用进运行路径（§6） |

**测试删减/重写原则**（与 §6 退役联动）：(1) 只测已删代码的测试随代码删除（layout-l2 系 14、layout-l2-own 30、lk2 61、lk2-pool 8、layout-scheduler 38、field-mapper 26 个提及文件先归档差异再删，见 S2 §4）；(2) mock call-count 断言为主的用例（全域 call-count 220 文件/964 处）不逐一修补：能以像素/结构断言替换的替换，纯属内部接线证据的降为 smoke 并标注「非门禁」；(3) 新增用例必须能「删实现即转红」（变异负例纪律沿用 audit 既有 M344/M346 规则：自报 false 直接判冲突、缺通道绝不伪造 0）。

> **【渠道口径订正（2026-12-29，用户决策；supersede 上表「浏览器像素门 job 进 CI 必需检查」「全量纯 Node 测试进 CI」的当期表述）】** GitHub Actions 只跑构建/部署类轻门：`pr-gate.yml` 三检查（`scope-guard` + `directed-tests` + `kernel-gate` cargo/wasm 导出冒烟）、`notify-hub.yml` 与总站 `Deploy game hub`；**正式性能窗（`windowValid=true` ABBA）与像素正式门不在 GitHub Actions 跑**，改在本机硬件 GPU 与腾讯云 `audit-tencent` 主动周期执行（本机出正式结论，云端只作纯 Node 全量与单实例 Chromium 参考交叉验证，不占本机锁/槽）——细则见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.7.5。理由：正式窗须本机零负载持锁排空 + 硬件 GPU，云端 runner 无法满足该协议；CI 保持轻量快速只守合入准入。门禁阈值本身不因渠道变更而放宽。

---

## 6. 退役清单

删除秩序：先零引用者（D0 与死代码），后随 Phase 消费面归零的活链。行数为 S1/S2 实测。每项删除前在 PR 描述附零引用 grep 证据（§7.7）。

### 6.1 单树化（Phase A）

| 文件/目录 | 行数 | 删除条件 |
|---|---|---|
| `audit/src/air-web-boot/doc-sync.mjs` | 1,825 | `options.doc` 直通 + 单通道 dirty 全绿（§7 Phase A 门） |
| `resources.mjs` 中 `buildAssemblyHtml`/`serializeDocumentHtml`（`:1774-1815`） | — | 同上 |
| `boot.mjs` doc-sync 调用面（创建/包装/保形三组）与 `refreshLiveStyle`、`markStylesResolved` 链、resolver wrapper 叠装（M897+doc-sync） | — | 同上 |
| `layout.mjs` 的 `resolveNode`/`pairDocuments`/配对缓存面 | — | 直读盒 + `ensureLayoutCurrent` 落地 |
| `computed-style.mjs` owned-resolver 回退与 nodeMapper | — | 借用模式唯一化 |
| `images.mjs` live→asm SVG 样式桥、`boot.mjs` SVG 双向桥（`:3145-3157,3253-3272`） | — | 单树直扫 |

### 6.2 样式与预烘焙（Phase B）

| 文件/目录 | 行数 | 删除条件 |
|---|---|---|
| 80 字记录 schema（`air-contracts/style-contract.mjs` 80 槽面）与 `BOX_EXTRAS_FIELDS` 27 项 + `side-records` validator 旧面 | 320B 记录 | StyleRecord v2 parity 全绿后同 PR 删除 v1（禁止 v1/v2 双写） |
| 10 个 resolver side getter 与 `buildBoxExtras`/`getBoxExtras` 发射克隆面 | — | v2 side 表视图接管 |
| S2 §1.4 全部重复 parser 文件面（batch/filter-exec/field-mapper/text-pack/color-tween 的 color；filters 的 filter；transform 双实现；radius 五处；gradient-params/background-geometry 双实现；shadow 四处；clip-path 双 tokenizer 与包装分叉；font-family 宽容第二解析器等） | — | §3.2 归属表逐行完成 |
| `tools/air-compiler`（未接线现状）或 `src/air-ir`（1,683 行，0 引用）二选一 | 2,686 / 1,683 | Phase B 决策点：接通为真预编译管线（§3.4）或删除；保留者须以接线门禁证明非死代码 |
| `rule-adapter.mjs` 运行期二次解析路径 | — | 离线契约接通 |

### 6.3 布局与字体（Phase C）

| 文件/目录 | 行数 | 删除条件 |
|---|---|---|
| `audit/src/air-layout/js-layout.mjs` | 8,360 | Rust ABI v2 在浏览器全量接管像素门全绿的**同一 PR 删除**（不留切换开关） |
| `air-layout/engine.mjs` 的 JS 适配面（21 hook 转发、结果缓存快照、WASM_MIGRATION_GAPS） | 983 | 同上（engine.mjs 的 wasm 探针面随之消亡） |
| LK2 JS 栈：`src/layout-l2`(5,664)、`src/layout-l2-own`(6,487)、`src/lk2`(5,029)、`src/lk2-pool`(1,398)、`src/layout-scheduler`(2,938) | 合计 21,516 | Phase C 的 Rust ABI v2 + Phase E 的 wx 收敛完成后删除；含各自单测（提及文件数：layout-l2 14、layout-l2-own 30、lk2 61、lk2-pool 8、layout-scheduler 38） |
| `kernel/session.mjs` 旧 LK2 ABI 会话层、`tools/lk2-baker` | — | ABI v2 入口清单（§3.3.2）接管后 |
| `field-mapper`（样式→向量槽管线，5,099 行） | 5,099 | Phase B 样式收敛后（唯一外部消费者 `tools/ms1/pipeline.mjs` 同步迁移） |
| `font-shaper-rs/` 第二 JS 封装（`index.mjs` 1,023 + `l1-bridge.mjs` 2,419） | 3,442 | 唯一封装 `air-font/font-shaper.mjs` 接管（wx/tools 引用方改接） |
| `text-l1`/`text-pack` 的 JS 测宽面（advance-cache/pen-run 等） | — | FontAsset 布局真值接管后（Phase C/E 边界划分见 §7） |
| 0.5em 猜宽五回退点（§2.4 清单） | — | 随各文件改造删除 |

### 6.4 渲染与 GL（Phase D）

| 文件/目录 | 行数 | 删除条件 |
|---|---|---|
| `present-split.mjs`（root-prefix 启发式） | 728 | Game3D/Game2D 节点化（§4.1） |
| 三模式机（`AIR_WEB_BOOT_MODES`、`detectCanvasMode`、`syncAutoMode` 三模式帧序分支） | — | 统一 pass 图 |
| 隔离 context 铸造与 canvas2d 纹理桥（`canvas-backend` isolated 面、presenter 独立 quad 程序面） | — | 共享 context 路由 |
| `createDrawRenderPlan` 双视图、`isFilterRenderItem`/`isBackdropBlurRenderItem` 启发、`planItemInheritedClipShapes` 扁平clip、`metadata-only` 发射面（render-plan §2.5 全表对应分支） | — | pass 图 + stencil 栈 + fail-fast（§4.5） |
| 旧 SoA 线：`src/render-plan`（8,267 含 `soa/`）与 `src/scene-assembler`(3,197) | 11,464 | 活路径 pass 图接管后（消费者为 scene-assembler/scroll-controller/text-pack 与 tools/ms1，§6.6 一并处置） |
| 五上传实现中的重复面（`texture-pipeline` 独立页池、`image-resource-uploader` 平行池、`texture-presenter` 自管上传、boot 镜像页池） | 2,008+1,782+2,898 | 单一 texture manager（§3.5） |
| renderer 全量上传面（`bufferSubData(0,view)`） | — | gpu-uploader 脏区间接管 |

### 6.5 微信老链（Phase E）

| 文件/目录 | 删除条件 |
|---|---|
| `src/platform/wx` 的 mountir 链（`wx-mount-pipeline` → `prototypes/mountir/*` + `runtime/slots-update`）、`tools/wx-build/engine-entry` 的老导出面（mountPipeline + kernel/session + font-shaper-rs + text-l1 pen-run，`:27-32` 现行导出） | wx 切同一 ABI v2 + 同一文档树 IR 契约后删除；`tools/wx-build/build-wx.mjs` 与 `wx-entry.mjs` 同 PR 改接 |
| `src/runtime` 老 M20 运行时（5,727 行：templates/instances/dirty/geometry/slots-update/fallback/metrics + `air1-runtime-bridge.mjs`） | 零消费者后删除（现消费者 fragment-pipeline/layout-l2/opt-in/platform-wx/tools m2/ms1/opt-in-planner 全部先行迁移或删除） |
| `src/ir-loader`（2,639 行）中的 wx/legacy 模板链、`src/ir-wx`、`src/ir` 中仅供老链的部分 | AIR1 唯一实现（§3.4-2）定版后删除另一实现与老链消费者 |
| `prototypes/mountir`（own-kernel-bridge/font-metrics-provider 等） | wx 收敛后；其 fixture 若有像素价值先迁黄金集（§5.2）再删 |
| `src/ir`、`src/ir-loader`、`tools/compiler`、`tools/state-baker` 与退役 `wx-mount-renderer`/`wx-engine-boot`/`wx-engine-mount-timing`（F-7 PR #290） | **已删**：AIR1 容器/区段常量内联至 `tools/wx-build/air1-container.mjs`（568 行，字节等价 golden 测试通过）；未来 AIR1 规范变更须同步内联副本【代码实证】 |

### 6.6 D 类分批（D0 先行，D1 随 tools）

D0 四目录（零 importer，可直接删除，连同同名测试目录）【代码实证，S4(b)】：

| 目录 | 处置 |
|---|---|
| `src/air-ir`（1,683 行，已在 §6.2 决策） | D0 删除（或 Phase B 接线二选一，见 §6.2） |
| `src/contracts` | 删除 |
| `src/layout-l2-own`（6,487 行） | 删除（其 30 个提及测试文件同步删除/改写） |
| `src/lk2-pool`（1,398 行） | 删除 |
> **wave3 注（【代码实证】）**：D0 四目录（`src/air-ir`、`src/contracts`、`src/layout-l2-own`、`src/lk2-pool`）wave3 实测均已不存在于 `src/`；上表为立项时点处置计划，删除批次以 `git log` 为准。

D1 十九目录按「消费者 tools 同批处置」删除（每目录一行，消费者为删除前置条件）：

| 目录 | wave3 处置 | 前置条件 / 理由与证据 |
|---|---|---|
| `dom-bridge` | **已删**（F-5b #287） | `tools/dom-p0-verify` 已同删；M2 双跑链改双臂 native + native-again（schema `m2-dual-run/1`，pageerror 臂 5→4）【代码实证】 |
| `event-geometry` | **已删**（残件 F-6c #289） | `sync-read-guard` 残件已删、`DIRTY_GEOM` 引用切断；纯几何 draw-plan 函数保留于 `prototypes/mountir/draw-plan.mjs`（`tools/m1` 取证链在用）【代码实证】 |
| `fallback-policy` | **已删**（F-6b #286） | 含 `circuit/` 子目录与 tools fallback-circuit；M2 circuitDrill 收口为扁平节、嵌套 adapter 已删，缺 runner 即 missing-runner fail-closed，四道熔断门/阈值/拒绝码不变【代码实证】 |
| `field-mapper` | **已删**（F-1 #281） | `tools/ms1` 消费者已于 Phase E（#274）删除；与 template-matcher/aot-baseline/fragment-pipeline/fragment-replay 同批【代码实证】 |
| `font-authority` | **已删**（Phase E #274） | 独占消费者 `tools/font-authority-verify` 已同删【代码实证】 |
| `fragment-pipeline` | **已删**（F-1 #281） | `tools/fragment-replay` 已同删【代码实证】 |
| `gpu-uploader`※ | **保留**（例外） | §3.5/§4.4 唯一上传器升格保留，在 wx bundle 内，不得按 D1 删除【代码实证：`src/gpu-uploader` 存在】 |
| `layout-l2` | **已删**（Phase E #274） | `tools/ms1` 独占消费者已删；与 §6.3 LK2 JS 栈同批【代码实证】 |
| `layout-scheduler` | **已删**（Phase E #274） | 同上【代码实证】 |
| `opt-in` | **已删**（F-6a #284） | `tools/opt-in-planner` 已同删；M2 optin 旧臂链由 F-5b（#287）双臂化收口【代码实证】 |
| `package-validator` | **已删**（F-6c #289） | `tools/ms1` 消费者已删【代码实证】 |
| `perf-gate` | **保留**（暂留，F-4 条件批） | M1/M2 阈值单一事实源，`tools/harness`/`tools/m1`/`tools/m2` 仍引用（15 处）；M1 门保留决策下暂留，待 F-4 条件批另定【代码实证】 |
| `reconcile` | **已删**（F-6c #289） | aot-bundler/dom-p0/ms1 消费者均已先行删除【代码实证】 |
| `reconcile-ir` | **已删**（F-6c #289） | `tools/ms1` 消费者已删【代码实证】 |
| `render-plan`（`src/`） | **已删**（F-3a #285） | 与 scroll-controller/pointer-routing/`test/m1-interactions` 同批；活路径 `air-runtime/render-plan.mjs` 非此目录，不在删除面【代码实证】 |
| `scene-assembler` | **已删**（F-0 #280） | 与 `ir-wx` 同批删除；`tools/ms1` 消费者已删【代码实证】 |
| `scroll-controller` | **已删**（F-3a #285） | 与 render-plan/pointer-routing 同批【代码实证】 |
| `template-matcher` | **已删**（F-1 #281） | `tools/aot-baseline` 已同删【代码实证】 |
| `text-pack` | **已删**（Phase E #274） | `tools/ms1`/`text-pixel-gate` 消费者已处置【代码实证】 |

> **wave3 回填总注（【代码实证】，2026-12-29 `ls`/`grep` 实测）**：D1 十九目录已删 17、保留 2（`gpu-uploader` 例外、`perf-gate` 暂留）。另保留 `src/viewport-env`、`src/transition`（非 D1 目录，仍在运行/门链中）；`tools/m1`/`tools/m2`/`tools/harness` 为正式门工具链保留（M2 circuit-drill 无内置钻取臂后需外部注入 runner，缺失即 missing-runner fail-closed）；`tools/mountir` 与 `prototypes/mountir` 剩余部分（presets/draw-plan/text-atlas/renderer/shaders/batch）属 F-2 待定（`tools/m1` 取证链依赖，需先定 M1 门去留）。`tools/ms1` 已随 Phase E（#274）删除，D1 长杆消费者就此解除。F-7（PR #290）后 `src/ir`/`src/ir-loader` 已删，wx-build 构建期改用工具侧内联副本 `tools/wx-build/air1-container.mjs`（568 行，字节等价 golden 测试通过）；未来 AIR1 规范变更须同步该内联副本。

`tools/ms1` 是 layout-l2/layout-scheduler/field-mapper/package-validator/reconcile-ir/scene-assembler/scroll-controller/text-pack 的共同独占/主要消费者（S2 §2.2、S4(b)）；ms1 的迁移或删除是 D1 批次的长杆，Phase F 启动前须先定 ms1 去留（删除优先：其证据口径见 audit `AGENTS.md` §2B «MS1 六道闸快照≠M1 硬门»，不得以「保 ms1」为由保留死链）。

其余在迁移完成、引用归零后删除的旧层（S1 §3.1 末项）：`src/reconcile`、`src/reconcile-ir`、`src/fragment-pipeline`、`src/scene-assembler`、`src/template-matcher`、`src/field-mapper`、`src/render-plan`、`src/dom-bridge`、`lk2*`、`layout-l2*`、`opt-in`、`fallback-policy`——已在上表逐项对账，不另立项。

---

## 7. 分阶段 GitLab Flow 执行路线图

分支模型沿用 `audit/AGENTS.md` §1A（GitLab Flow）：`main` 唯一长期主干，短命分支 `feat/<mission>-<slug>`，PR 必需检查 `scope-guard`+`directed-tests`，评审 `review-clean` 后串行合并，合后自动删分支。**每 Phase 一个短生命周期 PR（组），验收全绿即合入，不留永久双引擎/双树 flag**；Phase 内提交可以多条，但合并点上旧实现必须已删（代码级回滚 = revert 整 PR，§7.7）。

### 7.1 Phase 0 — 冻结基线与黄金集（前置，无生产代码变更）

| 项 | 内容 |
|---|---|
| 输入依赖 | 无 |
| 改动范围 | 仅测试夹具与黄金：两视口原版 Chrome 黄金集（§5.2）、`run-sample` 硬门改造（§5.1）先行合入并对现行代码跑红/跑绿定标、per-property parser golden fixtures（S2 §3.6 Phase 0）、FBO 尺寸回归夹具（1000×900 vs 1024×928，§2.6-①）、25 条近似项的像素问题样本登记 |
| 验收硬门 | 硬门版 `run-sample` 对当前代码正确报红（已知问题全部可见）；黄金集双视口字节稳定复采两次一致；§2.9 分类表以 grep 脚本复核入仓 |
| 退出 | 基线确定，后续 Phase 的「不倒退」均以此为锚 |

### 7.2 Phase A — 单文档树直切

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase 0 黄金集+基线 |
| 改动文件 | `air-web-boot/boot.mjs`（删 doc-sync 调用面与 wrapper 栈、删 `buildAssemblyHtml` 链）、`resources.mjs`（删 `:1774-1815`）、`layout.mjs`（删配对面）、`computed-style.mjs`（删 owned 回退）、`images.mjs`（删 SVG 桥）、`air-assembly/assembly.mjs`（接 `options.doc`）、删除 `doc-sync.mjs` |
| 关键动作 | ①`createAir1RuntimeAssembly` 支持 `options.doc`，boot 在脚本+CSS 收集后直传活 doc（树 A），删序列化重解析；②runtime 直订阅 `doc.onDirtyBatch`（切换前先落 `resolver.expandDirty` 承接 sibling/:has 扩展，逻辑移植自 `doc-sync:1180-1214` 及 resolver `:440-466`，并迁移 `test/doc-sync*` 用例改测 expandDirty）；③resolver 直盖章 `node.styleRecord`；④`ensureLayoutCurrent` + 重入保护（§3.1）落地，`getBoundingClientRect`/`clientWidth`/`air-input` 命中同步读收敛 |
| 验收硬门 | air-web-boot/air-assembly/air-runtime/air-input 全量测试绿 + Chrome 原版像素对拍不倒退（与 Phase 0 基线逐屏 diff，tol 内）+ 树 A/B 已在代码中消亡的 grep 证据（`doc-sync`/`buildAssemblyHtml`/`REFLECTED_FIELDS` 零命中）+ 探针复跑 G-1/G-2/G-5 三缺口已不可能出现（单树构造性使然，纯 Node 探针留档） |

### 7.3 Phase B — 唯一 StyleRecord v2 + 单 CSS 解析器收敛 + 离线规则表接入

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase A（单树上盖章成本才低） |
| 改动文件 | `air-contracts/style-contract.mjs`、`air-contracts/side-records.mjs`、`air-style/{values,resolver,selector}.mjs`、`air-assembly/css-text.mjs`（退出运行路径）、`tools/air-compiler`（接线或删除决策）、各重复 parser 文件面（§3.2 表）、`tools/compiler` 或 `air-ir` 二选一 |
| 关键动作 | ①StyleRecord v2（128 字）+ side 表 schema（§3.2.1）+ 唯一序列化器；②消费者逐属性切换到记录槽/side 视图（布局热字段先行、渲染计划次之），布局零字符串读取；③离线 CSS 规则/选择器预编译表接入 boot（启动反序列化选择器桶，删 `compileCssTextsToRules` 现场编译与 `rule-adapter` 二次解析）；④AIR1 唯一实现定版并入 §3.4（`SEC_DRAW_PLAN` 空壳随编译器接线消除，此项可与 Phase E 的模板直载共用契约测试，但不阻塞 Phase B 合并——若模板侧未竟，B 的边界是规则表） |
| 验收硬门 | v1/v2 parity golden 逐字段等（§3.2 迁移原则 1–3）+ 每属性 parser 唯一性 grep 全绿 + 布局路径零字符串读取 grep + 像素门不倒退 + `__airMathLengths`/cssText 旁路在运行路径零命中 |

### 7.4 Phase C — Rust ABI v2 + FontAsset + 浏览器切换（同一里程碑删除 js-layout）

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase B（typed StyleTable 供体） |
| 改动文件 | `crates/audit-layout-kernel`（ABI v2 输入/输出全列，§3.3）、`crates/audit-font-shaper` 导出面复用、FontAsset 烘焙器新工具、三 `dist/*.wasm` 重编入库、`air-assembly` 布局接线、`air-runtime` 渲染计划读新输出列、删除 `air-layout/js-layout.mjs`+`engine.mjs` JS 面（同 PR） |
| 关键动作 | ①ABI v2 实现：typed StyleTable、FontAsset 段、sticky 求解、伪盒合成、rich 输出（§3.3.2 八表）；Rust 零 JSON 字符串解析；②烘焙器产物（face 指标/cmap/advance/kern/禁则类）双端同源（Node 烘焙与浏览器运行共同一 `fs_*` 面）；③浏览器布局直切 Rust（单开关、无 fallback 引擎）；④旧 LK2 导出命名空间在 Phase 末删除，为 Phase E 清道 |
| 验收硬门 | Rust `cargo test` 全绿 + Node parity harness（Rust ABI v2 对 js-layout 历史 fixture 的盒/行/clipRect/sticky 对拍，<=0.5px 盒差、行断点逐字等）+ 像素门全绿（双视口）+ 真字体度量测试（§5.4）+ wasm 与 dist 一致性（重编逐字节）+ 21 hook 与 0.5em 回退点 grep 零命中 |

### 7.5 Phase D — 统一 WebGL2 pass 图

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase A（单树 nodeId 与计划一致）、Phase C（resolved clip/transform 输出列供 pass 图消费） |
| 改动文件 | `air-web-boot/boot.mjs`（删模式机与 split 调用）、删除 `present-split.mjs`、`air-canvas-host`（删隔离铸造与桥面）、`air-runtime/render-plan.mjs`（重写为 pass 图发射，删 25 条近似分支）、`air-render`（stencil 栈、椭圆 SDF、精确 FBO)、`air-composite`（删 bucket UV 面与 classic fallback）、`air-texture`+`gpu-uploader`（合并 §3.5） |
| 关键动作 | ①共享主 context 全路由（含未挂载 canvas），零隔离 context 结构断言；②Game3DNode/Game2DTextureNode 节点化，删三模式与 split；③backdrop 先于 bg、GroupNode 支持 mix-blend/opacity 隔离、子树 filter FBO（§4.2–4.3）；④stencil clip 栈 + 动态多边形表（无 64 上限）+ world 累乘 + 椭圆精确 SDF（§4.4）；⑤`validateSceneStrict` fail-fast + `RenderContractError` 前置违约拦截；⑥单一纹理管理器 + 脏区间上传（§3.5） |
| 验收硬门 | 像素门全绿（含 3D 游戏直绘断言与两视口）+ 结构断言（§5.3：零隔离 context、drawnBoxes>0）+ GPU 计数分账（§4.4：按原因分账输出，66 刀类回归可定位）+ 纯 Node 契约测试（pass 序快照、64+ 点多边形裁剪、1000×900 桶回归、backdrop 序用例）全绿 + `metadata-only`/`presentSkipped`/`classic fallback` 相关符号 grep 零命中 |

### 7.6 Phase E — 微信切同一 ABI 与同一 IR 契约

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase B（ AIR1/规则表 schema）、Phase C（ABI v2）、Phase D（pass 图契约可供 wx 渲染器按节点消费） |
| 改动文件 | `src/platform/wx/wx-entry.mjs`、`tools/wx-build/{build-wx,engine-entry,engine-bundle}.mjs`、`src/platform/wx/wx-mount-pipeline.mjs`（改接）、删除 §6.5 老链文件面 |
| 关键动作 | ①wx-entry 与 build-wx 同步改到同一文档树 IR 契约与同一 ABI v2（内核 wasm 同产物、FontAsset 同格式）；②删除老 LK2 链（§6.3 的 21,516 行栈在 Phase C 拆分删除后剩余 wx 消费面在此归零）、mountir 运行时链、老 `runtime` M20 链 |
| 验收硬门 | wx 冒烟过（浏览器 mock wx 三款适配游戏——沿用 audit 既有 wx smoke 口径，证据层级如实标注）+ wasm 体积在主包预算内（FontAsset 进分包，§3.4-3）+ 老链零引用 grep + Web 像素门不倒退回归 |
| wave3 状态（2026-12-29） | Phase E JS 清扫已完成（#274）；wx 预烘焙默认化已落地（#282 APR1 + keyframes 旁路、#288 FontAsset `font.faf1`，均 fail-closed）；Web 侧 FontAsset 选项（#277/#278）已合入但 Web 预烘焙默认（R-5）与 assembly 层默认收紧（R-6）未做；`src/ir`/`src/ir-loader` 已删、wx-build 用内联副本（PR #290）。验收仍为 L1-static/mock-wx，L3 模拟器与 L4 真机未验【未证实待验】 |

### 7.7 Phase F — 死代码与旧测试大清扫 + 无妥协 CI 终审

| 项 | 内容 |
|---|---|
| 输入依赖 | Phase A–E 全部合入 |
| 改动范围 | §6.6 D1 批次逐批删除（ms1 去留先定）、各目录同名测试同步删改、`tools/ms1` 处置、文档回填（`01` 旧表述标注作废于本文 §首注关系） |
| 关键动作 | ①grep 守卫（§5.4）全量开启并入必需检查；②`fallback-policy`/`opt-in` 与运行路径零链接终检；③测试删减/重写（§5.4 原则）落盘；④CI 终态：cargo+wasm 一致性+像素门（双视口）+全量 Node+真实字体度量全绿 |
| 验收硬门 | 全仓 grep 三禁（运行路径零 CSS 字符串二次解析、布局零 hook 参数、零 fallback-policy/opt-in 残留）+ 51 目录终态 = A + B 共享 + C 收敛入口（§2.9 终态）逐项对账 + 里程碑硬门零放宽声明（阈值以 `00` §4/§5 为准，不以终审为名放宽） |
| wave3 状态（2026-12-29） | D1 十九行已逐行回填（§6.6：已删 17、保留 `gpu-uploader`/`perf-gate`）：F-0 #280、F-1 #281、F-5a #283、F-6a #284、F-3a #285、F-6b #286、F-5b #287、F-6c #289、F-7 #290（PR #290 本批即将合入）；Phase E 另删 LK2 栈/`js-layout`/`font-authority`/`text-pack` 等（#274）。未做：F-2（mountir/M1 门去留，需先定 M1 门）、F-4 条件批（`perf-gate`）、R-5、R-6、T-1、T-2；预烘焙耗时收益【未证实待验】 |

**回滚方式（全 Phase 通用）**：任一 Phase 验收不绿即不合并；已合并后发现回归，以 `git revert` 整 PR 回滚到上一 Phase 终态，禁止在代码中保留「新旧双开」开关作为回退手段。Phase 内中途提交可以保留新旧共存（内部 adapter），但合并点必须单实现。

**执行纪律**：每 Phase 一张 mission、一个短命分支；scope 与 §6/§7 文件面逐字对账；大批评审纪律（audit `AGENTS.md` §1A.8：outerMeta AND 校验、Windows 路径大小写守卫、分支父提交非 snapshot payload、Rust 四件套同提交）全程适用；浏览器确定性门占槽/持锁纪律（§1A.9）不因本蓝图而改。

---

## 8. 在途兼容修复与新架构的关系

**原则一句话**：在途修复沉淀的原版像素黄金基准与 CSS/GL 语义知识全部继承到新架构的像素门；老双树上的临时补丁在对应 Phase 完成时随旧模块一起删除。

展开三条：

1. **黄金与知识继承**：在途兼容修复（双树/JS 布局/三模式机之上的修补）产出的原版 Chrome 黄金样本、像素差归因、CSS 语义裁决（如性能分账、裁剪语义、字体度量口径）是不可再生资产，Phase 0 起全部登记进 §5.2 黄金集与结构断言；修复者当时的最小复现页转为新架构的回归用例（先红后绿于新路径）。
2. **临时补丁随旧码死**：在 `doc-sync`、`js-layout`、三模式机、`render-plan` 旧发射面上的补丁，只为保住在途游戏可用性而存在；对应 Phase 合并时补丁连同宿主模块删除，其行为由新路径等价用例接管，禁止「把补丁移植进新架构留作开关」。
3. **在途修复的评审口径**：蓝图生效后，在 §6 待删文件内新增逻辑默认按「延寿成本」评审——证明其语义知识已沉淀进黄金/用例、或其宿主模块延寿至哪个 Phase，二选一写进 PR。无此证明的兼容补丁不予合入（铁律 §1.3 的执行细则）。

---

## 9. 风险与未决问题

| # | 风险/问题 | 出处 | 处置 |
|---|---|---|---|
| R-1 | deck 66 drawCall 断裂归因未重测（静态机制已定位：program/texture 页/scissor/grad 表四断点 + renderer mixed-page 分裂，S3 §2.7） | S3 §5.3 | Phase D 以纯 Node plan dump（按原因分账，§4.4）实测定账，不沿用估算 |
| R-2 | >64 点裁剪在已发布游戏中的实际出现未证实；group-layer 桶位移为代码证据未浏览器复现 | S3 §5.3 | Phase 0 登记样本；Phase D 用例覆盖后以 pixel 门结案 |
| R-3 | CSS 规范级裁决点（color-mix/rect()/xywh()/oklch/lab 数值、transform-origin z、kinsoku 小 kana 归属） | S2 §4 | Phase 0 per-property fixture 以规范+Chrome 实测逐项裁决，先于删除 |
| R-4 | FontAsset 尺寸预算（逐字形稠密表 vs 区间 delta；wx 主包压力）与复杂整形（GSUB 连字/可变字体）的烘焙策略 | S2 §4 | Phase C PR 内以实测数字冻结（子集化/静态实例/fail-closed 三选一写死） |
| R-5 | sticky 在 ABI v2 的求解口径（静态盒+meta vs 滚动位移）与 scroll 容器契约 | S2 §4、§3.3.1 | Phase C parity harness 以现 JS 静态位+meta 为基线对拍，滚动位移由宿主 relayout 范围参数驱动 |
| R-6 | 四份勘测均为纯静态/纯 Node，未跑浏览器像素门；`refreshLiveStyle` 等成本为合成页量级 | S1 §4、S2 §4、S4 限制项 | Phase 0 黄金基线建立后，所有「不倒退」结论以双视口像素门为准 |
| R-7 | Rust crate 行数口径差（任务书称 ~32.5k，S2 实测 src 24,193 行） | S2 §2.3 | 不影响设计；Phase C 以实测 src+tests 行数立账 |
| R-8 | `tools/ms1` 去留未定（D1 长杆消费者） | §6.6 | Phase F 前由 mission 定案；默认倾向删除（证据口径见 audit `AGENTS.md` §2B） |
| R-9 | 微信真机证据分层（L3 模拟器≠L4 真机） | audit `AGENTS.md` §1A/ADR-025 | Phase E 验收只认模拟器冒烟+体积门，真机另行登记，不冒称 |
| R-10 | 在 §6.1–6.6 删除批次中，测试与工具的连带删除面大（提及文件合计逾 150），漏删引用会以红测形式在 Phase 门暴露 | S2 §4 | 每 Phase 验收含全量 `node --test`（现 CI 从不跑，Phase F 前在 PR 本地跑全量） |
| R-11 | MoonBit 替代 Rust 作为内核语言（评估记录，2026-12-29 记录、2026-12-30 补充结论） | `docs/DECISIONS.md` OI-001 | 不改变 ADR-030：WX WASM-GC 当前不可用（官方未声明支持、无 `WebAssembly.Module`/`compile`），现阶段维持 Rust 主线、不启动 MoonBit 迁移；保留权衡记录，仅当微信真机确认支持 wasm-gc 且真实 kernel 性能显著优于 Rust 时复评 |

---

## 附录 A：五源接口速查（实现期契约索引）

| 接口 | 定义节 | 关键符号 |
|---|---|---|
| 文档 dirty 单通道 | §3.1 | `doc._enqueueDirty`、`flushDirtyBatch`、`onDirtyBatch`、`resolver.expandDirty`、`runtime.ensureLayoutCurrent` |
| StyleRecord v2 | §3.2 / §3.2.1 | 128×u32、side 表 12 类（gradient/shadow/transform/clip/filter/backdrop/bgLayers/grid/flexExtras/animation/textExtras/table/images…以表为准） |
| ABI v2 | §3.3.1–3.3.2 | `air_layout_abi_version/session_new/set_tree/apply_delta/relayout/output_*/lines_*/sticky_*/clip_*/touched_*/session_free` |
| pass 图 | §4 | `Game3DNode/Game2DTextureNode/DomNode/GroupNode`、`validateSceneStrict`、`RenderContractError`、stencil clip 栈 |
| 资源 | §3.5 | 单一 texture manager（texStorage2D/脏合并/预算淘汰）、`gpu-uploader` 脏区间、单 `font-shaper.mjs` 封装、FontAsset |

## 附录 B：数字索引（四报告关键计数一览）

| 计数 | 值 | 出处 |
|---|---|---|
| 双树会话构建成本 | ~147ms（73.3+74.1）+ 配对同步 63.8ms | S1 §1.4【估算/推断】 |
| REFLECTED_FIELDS | 15 字段，已证实不同步 ≥4 类（G-1/G-2/G-5 等） | S1 §1.3 |
| `doc-sync.mjs` / `boot.mjs` / `air-web-boot` 总行 | 1,825 / 7,853 / 15,778 | S1 §1.4 |
| `tools/air-compiler` 生产引用 | 0；`src/air-ir` 引用 0；compiled-ir 4 包 `elementCount=0` | S1 §2.2 |
| 样式三世界 | 80 字记录（320B）/ field-mapper 向量槽 / LK2 90 键字符串池 | S2 §1.1 |
| BOX_EXTRAS / getter / hook | 27（+transformOrigin）/ 10 / 21 | S2 §1.2–1.3 |
| parser 重复峰值 | color 44fn/14 模块、font 64fn/15 模块；batch color-mix 抛错 | S2 §1.4–1.5 |
| js-layout / LK2 JS 栈 / Rust 内核 | 8,360 行 / 21,516 行 / 24,193 行（21 文件） | S2 §2.1–2.3 |
| render-plan 近似项 | 25 条（含 backdrop 错序、字形恒等矩阵、椭圆压圆、>64 fail-open、ellipsis 错 UV、blend 吞没） | S3 §1 |
| FBO 桶 | 32px 上取整，1000×900→1024×928（+5.59%）；group-layer UV 上移 28/928≈3.0% | S3 §4.1 |
| 纹理上传实现 | 5 套并存；gpu-uploader 活路径不用、渲染器每帧全量上传 | S3 §4.1 |
| run-sample 假绿 | 9 洞（L1–L9）；wt-1396 超时仍绿实证 | S4(a) |
| 测试普查 | 107 目录/1,581 mjs/1,536 test/17,704 声明；air-layout 67% charMeasurer、air-render 76% mockGL、0 readPixels | S4 §3 |
| CI | 2 job、无 Chrome/无像素/全量测试从不跑 | S4 §4 |
| src 51 目录 | A 20 / B 无独占 / C 8 / D 23（D0 4 + D1 19） | S4(b) |
