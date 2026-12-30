# 07 · 微信平台约束与适配红线（07-WEIXIN-PLATFORM-CONSTRAINTS）

> 本文汇总 audit 面向微信小游戏平台（JSVM、包体、WXWebAssembly、WebGL、纹理、字体文本、共享 GL 上下文）的本地代码实证、真机实测教训与微信官方文档核实结论。所有性能/质量硬门与 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) 一致；IR 格式与槽位定义交叉引用 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)，渲染合批与实例缓冲交叉引用 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)，字体度量交叉引用 [04-LAYOUT-AND-TEXT-PIPELINE.md](04-LAYOUT-AND-TEXT-PIPELINE.md)，DOM 回退交叉引用 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md)，总边界见 [00-VISION-AND-BOUNDARIES.md](00-VISION-AND-BOUNDARIES.md) 与 [01-ARCHITECTURE-OVERVIEW.md](01-ARCHITECTURE-OVERVIEW.md)。
>
> 关联文档（白名单共 16 篇 `docs/*.md`：00～14 与 `DECISIONS.md`）：另见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md)、[09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)、[10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)、[11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)、[12-WORKFLOW-PR-FLOW.md](12-WORKFLOW-PR-FLOW.md)、[13-P6-PERSISTENT-CORE.md](13-P6-PERSISTENT-CORE.md)、[14-P6-SIDETABLE-METRICS-DESIGN.md](14-P6-SIDETABLE-METRICS-DESIGN.md)、[DECISIONS.md](DECISIONS.md)，以及根级 [README.md](../README.md) 与 [AGENTS.md](../AGENTS.md)。纯数据 AIR1 落地现状与「尚未接入 wx 打包链路」的工程边界见本文 **§9**。

> **【2026-12-30 最新同步速查（as-of base `6ac5cc6`，M263；ADR-032 政策）】**
> - **wx ABI v3 切默认（本波合入）**：**M256** 把 wx/Web/tools 统一切到 core ABI v3 `dist-v3/audit_core.wasm(.br)`：`wx-wasm-loader` 钉 ABI v3（173 required exports = 170 命名空间函数 + 2 core + memory；175 allowed names 含 `__data_end`/`__heap_base`；known caps `0x1ffe`；required `0x111e` 含 `CAP_ARENA_HANDOFF 0x1000`；旧 v2/v1 与 standalone 拒绝），`wx-wasm-loader`/gate/build 按新 profile 校验，5 个下游 adapter（hit/layout-options/svg/font/style）接受 ABI v3 同时保留 v1/v2；Web boot 默认 `CORE_WASM_REL='crates/audit-core/dist-v3/audit_core.wasm'` + ABI 3 复核（v1/v2 fail-closed）；browser-adapter/sample-runner/demo 切 `dist-v3`。核心 v1 1,722,438 B / 112 exports / ABI 1 / `0x7e`（`.br` 466,548 B）、v2 `dist-v2` 2,293,158 B / 159 exports / ABI 2 / `0xffe`（`.br` 575,349 B）、**v3 `dist-v3` 2,315,944 B / 175 exports / ABI 3 / caps `0x1ffe`**（`.br` 581,686 B），三 profile 为 M257 重编、feature 默认 off。ABI v3 handoff S5-0/S5-0b/S5-1/S5-2a/S5-2b/S5-3/S5-5/S5-6 全合入，S5-7 稳定化待做；M240/M242/M243/M244/M245/M247/M248/M249/M250/M251/M252/M254/M255/M257/M258 合入；在途 M259/M260/M261（completed）、M262（active）。台账见 `docs/09` §0.1l。
> - **延后测试/已知回归**：见 `docs/09` §0.1i（本轮新增 M240–M258 行、Rust style-kernel word119 分歧、content-info 接线延后、README 陈旧表述等）；wx L3 模拟器/L4 真机仍未验。
>
> **【2026-12-30 上一轮同步速查（as-of base `e415afee4`，M246；已被上方 as-of `6ac5cc6` 速查 supersede，原文保留）】**
> - **wx 单 core ABI v2 与旧路径退役（本波合入）**：M223 删 wx legacy 二 wasm standalone mode/profile/loader（`build-wx` 只 stage 单 `audit_core.wasm(.br)`；`wx-package-gate` 对包内独立 `audit_layout_kernel.wasm`/`audit_font_shaper.wasm` 无条件 `STANDALONE_KERNEL_WASM_PRESENT` fail-closed）；M232 wx 单 core 切 ABI v2 `dist-v2/audit_core.wasm(.br)`（159 exports / ABI 2 / caps `0xffe`）+ hit bridge core handle（r1 对 preloaded font coreExports 强制 ABI v2 probe）；M208 已删 wx legacy ttf/CSS 文本编译回退；Web 侧 M228 默认 fail-closed 预烘焙并删 `allowCssTextCompile`（上一轮遗留的 Web dev 回退已删除）。核心 v1 1,655,589 B / 112 exports / ABI 1 / `0x7e`（`.br` 449,732 B），v2 `dist-v2` 2,197,205 B / 159 exports / ABI 2 / `0xffe`（`.br` 558,910 B，M239 重编）；wx 运行默认已切 `dist-v2`。在途：M240 BoxExtras Wave C、M242/M243 abi-v3 consumer、M244 core 重编（M236 style kernel）、M245 style abi-v3 producer（台账见 `docs/09` §0.1k）。
> - **延后测试/已知回归**：见 `docs/09` §0.1i（本轮新增 M212–M241 行与 style-kernel-bridge/AST1 safe-area/core 重编延后行）；wx L3 模拟器/L4 真机仍未验。
>
> **【2026-12-30 上一轮同步速查（as-of base `e6e223f7`，M216；已被上方 as-of `e415afee4` 速查 supersede，原文保留）】**
> - **wx 单 core 与旧回退删除（本波合入）**：M186 `9389ff76` 把 wx 打包/加载切到单统一 `audit_core.wasm(.br)`（显式 legacy 二 wasm 路径在 r1 `e2c6d30c` 恢复可用、legacy+engine-bundle 冲突 fail-closed）；M196 `25701e82` 让 wx-package-gate 接受单 core 放置并保留显式 legacy 模式；**M208 `efa32497` 删除 wx 侧 legacy ttf 字体度量路径与 CSS 文本编译 `allowCssTextCompile` 回退**（`wx-entry`/`wx-air-boot` 对旧 .ttf/`allowCssTextCompile` 选项 fail-closed，要求烘焙 `rules.apr1`/`font.faf1`）；ABI v2 核心 `dist-v2/audit_core.wasm(.br)` 157 exports / ABI 2 / caps `0xffe` 已随 M211 落盘（`abi-v2` feature 默认 off，v1 产物 112 exports / ABI 1 / `0x7e` 不变）。在途：M223 wx 单 core legacy 二 wasm 退役、M214 svg / M225 anim / M226 hit 生产适配、M215 tools 单 core 旧加载器退役（M217 pr-gate 映射已合入 `e6e223f7`；台账见 `docs/09` §0.1j）。
> - **延后测试/已知回归**：见 `docs/09` §0.1i；M208 删除的 legacy ttf/CSS 文本编译路径测试按该任务报告登记，Web 侧 `air-web-boot` 的 `allowCssTextCompile` 显式 dev 回退仍保留（R-5 Web 预烘焙默认未做，M221 survey 在途/台账标 merged）。
>
> **【2026-12-30 同步速查（as-of base `820de50b`，M185；上一轮快照保留）】**
> - **工作政策（ADR-032 / `docs/12` §10）**：架构优先激进终态策略——迁移期允许回归（登记 backlog）、逐任务测试延后到稳定化、wall-clock/性能/计时阈值类测试不修不重跑不阻塞、评审只阻塞架构/数据完整性/内存安全/ABI 契约、波次最多 32 并行、每波收尾 commit+push；硬门数值与环境证据分层红线不放宽；wx L3/L4 仍延后未验。
> - **已合入相关事实**：FAF1 v2 默认链已落——JS `encodeFontAsset` 默认 `FONT_ASSET_VERSION=2`（M159）、烘焙器全 emit v2（`bake-font-asset` `FAF1_BAKE_VERSION=2`、`browser-adapter` `PREBAKE_FONT_ASSET_VERSION=2`、`build-wx` 烘焙 `font.faf1` v2、`wx-entry.isValidFaf1` 接受 v2 全缓冲校验和，M160）、布局内核解码 v1/v2（M158）；统一核心经 M179 重编为 **1,523,719 B / 112 exports / 0 imports** + `.br` **418,773 B**（M173 首落、M179 刷新），`audit-arena` 单例已接 layout/style/render 三槽输入 staging（M175/M176/M177），**字体 Font 槽 M180 在途**；`wx-entry` 当前仍按布局 + FontShaper 双 wasm 进 `audit-wasm` 分包（单 `audit_core.wasm(.br)` 进分包随后续波次）；**M183 Web boot 默认统一核心在途**（仅 Web 侧 boot/assembly）、M184 BoxExtras Wave B 在途。**L3 模拟器/L4 真机仍未验**；`font.faf1` v2 的 wx 侧验证仍为 L1 静态/mock 口径。
> - **延后测试/已知回归**：见 `docs/09` §0.1i（wx 迁移相关项：legacy ttf 路径与 `allowCssTextCompile` 尚未删除、单 core 分包未做）。

> **【2026-12-29 包体与入口现状速查】**
> - **官方硬限（§2.1 表已核实官方原文）**：官方小游戏硬限为 **主包 ≤4M、总包 ≤30M、独立分包 ≤4M、单个普通分包官方不限制大小**。本仓 `package-gate.mjs` 只执行这三项官方硬限；此前 audit 自设的 3.85 MiB 舒适目标（PR #291）与普通分包 4 MiB 工程预算（PR #293 / ADR-029）均已移除，单个普通分包无单包上限，仅受官方 30 MiB 总包约束。汇报时不得把任何自设预算写成「微信官方 4M 分包上限」。
> - **M1491 单栈切后实测包形态（L1-static / `vm` 层，未做 L3/L4）**：主包 ~17.8 KB（仅启动 `game.js` + 配置 + 最小字体，远低于官方 4M）；共享引擎放 `audit-engine` **普通分包**（`game.js` bundle 实测 **3,906,776 B ≈ 3.73 MiB**，89 bundled 模块；普通分包无单包上限，自设 3.85 MiB/4 MiB 预算均已移除）；双 wasm 放 `audit-wasm` 分包（约 725 KB，包内实例化一次共享）；各游戏分包放 `template.html`/`package.bin`/字体。`vm` `codeGeneration:{strings:false,wasm:true}` 下 `createWxEntry().bootGame()` 实测 `drawCalls>0`。**L3 模拟器与 L4 真机均未验证**。
> - **gzip / Brotli 使用边界**：① **wasm 推荐用官方原生 `.wasm.br`**（`WXWebAssembly.instantiate` 原生支持 `.wasm`/`.wasm.br`，基础库 ≥2.14.0，微信原生解压不占 JS 主线程，见 §4；低于 2.14.0 需回退或声明最低基础库）。② **JS bundle 严禁「gzip 入包 + 运行期 JS `inflate` 再执行」**：JSVM 禁 `eval`/`new Function`，解压出的 JS 字符串无法合法执行；JS 瘦身必须走离线构建期压缩与死代码/模块裁剪。③ 微信上传工具自身的压缩行为不能作为放宽官方主包 4 MiB / 总包 30 MiB / 独立分包 4 MiB 硬限的依据，本仓继续按磁盘未压缩字节对官方硬限做保守 fail 门；自设 3.85 MiB 舒适目标与普通分包 4 MiB 工程预算均已移除（PR #291 / PR #293 ADR-029；实测当前引擎 bundle minified 4,017,320 B，gzip 910,568 B / Brotli 681,443 B，压缩后余量宽裕），普通分包仅受 30 MiB 总包硬限约束。
> - **wave3 预烘焙默认（#282/#288，更新上方 M1491 时点包形态）**：`build-wx` 自动烘焙 `rules.apr1` + `keyframes.json`（`@keyframes` 旁路，APR1 v1 未变）与 `font.faf1` 入游戏分包，`wx-entry.bootGame` 默认 fail-closed 读取（仅显式 `allowCssTextCompile:true` 走旧文本），主包 `.apr1` 判负 `PRECOMPILED_RULES_IN_MAIN_PACKAGE`【代码实证】。当前引擎 bundle 4,017,320 B / 93 modules（普通分包无单包上限，仅受官方 30 MiB 总包硬限约束；gzip 910,568 B / Brotli 681,443 B；L1 静态口径）；L3/L4 仍未验【未证实待验】，预烘焙耗时收益【未证实待验】。

## 0. 基线、证据标签与核实方式

- typora 锁定基线：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`）。下文代码引用 `路径:行号` 均指 `typora-wt-audit`（相对 typora 仓根）在该 commit 的行号，已逐行打开核对；游戏代码写 `games/<id>/...:行号`；根仓报告/手册加「根仓」前缀。
- 环境变量与清单：引擎根 `AUDIT_TYPORA_ROOT`（默认 `../typora-wt-audit`）、锁定清单 `audit/typora-baseline.json`、游戏根 `AUDIT_GAMES_ROOT`（默认 `../games`）。
- 证据标签：
  - **【代码实证】**：本地 `c8b2f04` 源码/文件行号直接核实（含 grep 全仓计数或 Node 纯逻辑核对）。
  - **【官方核实】**：本轮通过只读网页抓取/检索核对了微信开放文档 `developers.weixin.qq.com` 原文（标注「正文已抓取」或「检索摘要」；本轮未启动任何浏览器，仅静态抓取公开文档页）。
  - **【真机实测·历史】**：引自 typora 仓内 `docs/` 或根仓已归档的真机实测报告/注释（均为历史设备读数，注明设备/基础库与日期，不外推到当前未测设备）。
  - **【估算/推断】** 与 **【未证实待验】**：工程估算/设计与尚需在模拟器或真机验证的假设。**任何标注【未证实待验】的项目在真机实测前不得写成「微信真机已达标」**。
- 铁律：不改 `games/*` 游戏源码；本轮也不改 `typora-wt-audit` 代码（下文提到 `build-collection.mjs` 或 `renderer.js` 的「应改」均指 audit 自有构建/渲染层必须实现的规则，以及对上游修复的建议方向）。

---

## 1. 官方文档核实清单（URL 与原文要点）

下表 URL 均为本轮实际访问核实过的官方页面；本地代码与官方描述存在出入处单列「差异与 audit 口径」。

| 主题 | 官方文档 URL（本轮核实） | 官方原文要点【官方核实】 | 本地代码核对与差异 / audit 口径 |
|---|---|---|---|
| 普通分包加载与包体上限 | https://developers.weixin.qq.com/minigame/dev/guide/base-ability/subPackage/useSubPackage.html （正文已抓取） | 大小限制四条原文：① 整个小游戏所有主包+分包大小不超过 **30M**；② 主包不超过 **4M**；③ **单个普通分包不限制大小**；④ 单个独立分包不超过 **4M**。`game.json` 用 `subpackages`（文档示例大小写均有展示，配置键 `subpackages`/`name`/`root`），未列入分包的目录/js 打进主包；`wx.loadSubpackage` 下载完会**自动执行代码**；`wx.preDownloadSubpackage`（基础库 **3.4.9+**）**只下载不执行**，需再调 `wx.loadSubpackage` 执行。老版本兼容：基础库 **2.1.0 以下**无 `wx.loadSubpackage`，微信后台编译两份代码包（分包版与整包兼容版），老客户端下载整包；微信 **6.6.7 以下**开发版/体验版无法打开分包小游戏 | **勘误二手口径**：任务简报曾写「普通分包与独立分包 ≤4MB」，官方现行小游戏原文是**普通分包不限大小、独立分包 ≤4MB**（≤4MB 的旧说法是早期 2018 年规则或小程序旧规则）。audit 硬 fail 门按官方三项硬限（主包 4MB、总 30MB、独立分包 4MB）；普通分包无单包上限（旧 audit 自设 4 MiB 工程预算已由 ADR-029/PR #293 移除）。代码实证 `tools/build-collection.mjs:615` 写 `subpackages: builtGames.map(g => ({ name: g.id, root: 'games/' + g.id + '/' }))`（普通分包，未用独立分包） |
| 独立分包与 <7.0.13 回退 | https://developers.weixin.qq.com/minigame/dev/guide/base-ability/independent-sub-packages.html （正文已抓取） | 微信客户端 **7.0.13**、基础库 **2.12.1** 起支持；`independent: true` 声明；**独立分包中不能依赖主包和其他分包中的内容，包括 js 文件和资源文件**；独立分包内可用 `wx.loadSubpackage({ name: '__GAME__' })` 下载主包；只对冷启动有效；普通分包的所有限制对独立分包有效。**低版本兼容原文：「低于 7.0.13 的微信客户端版本不支持小游戏独立分包特性，会默认使用主包启动」** | **勘误与澄清**：「客户端 <7.0.13 回退主包」准确含义是**独立分包启动特性**在低版本客户端回退为主包启动（要求独立分包不能硬依赖主包内容，否则回退主包启动路径与独立路径行为不一致）；普通分包的旧版回退门槛是基础库 2.1.0 / 微信 6.6.7。audit 当前沿用普通分包（`independent` 未设），若未来为分享卡片秒开引入独立分包，独立分包内 IR runtime/wasm/字体必须自包含或走其官方允许的 `__GAME__` 下载主包流程 |
| 模块化与 CommonJS | https://developers.weixin.qq.com/minigame/dev/guide/base-ability/module.html （正文已抓取） | 模块通过 `module.exports` 或 `exports` 暴露（`exports` 是 `module.exports` 引用，改指向会出错，推荐 `module.exports`）；文件作用域变量互不影响；跨文件全局传值用 **`GameGlobal`**；不支持直接引入 `node_modules`（需拷贝代码进目录或用 npm 功能） | 本地 `tools/build-collection.mjs:432` 分包入口用 `const { startWxGame } = require("../../shared/typora.js");`，`:419` 用 `require("../../shared/three.js")`——分包 CommonJS `require` 主包模块共享同一 `module.exports` 缓存。官方 `module.html` 未写「分包 JS 可卸载」，也无任何卸载 API（见 §3.3） |
| JSVM 运行限制与 Promise 时序 | https://developers.weixin.qq.com/minigame/dev/guide/runtime/js-support.html （正文已抓取） | **不支持 `eval`、不支持 `new Function`**；`core-js` polyfill 只补部分标准 API；**无法被 Polyfill 的 API** 列出 **`Proxy` 对象**（部分低版本客户端无法使用）；**iOS 15 及以下 `Promise` 是用 `setTimeout` 模拟的 Polyfill，微任务变成普通任务**（官方示例输出 `[1,2,3,4,6,5,7]` 而非 `[1,2,3,4,5,6,7]`），iOS 16 及以上无差异 | 本地实证：`tools/build-wx.mjs:148-159` 注释「包内 .js 用文件系统读不到（permission denied），且 JSVM 禁用 Function/eval」，故构建期静态内联 `runGame`；`src/page/wx-entry.js:51-53` 同述。`Proxy` 风险：compat 大量用 `Proxy`（`tree.js:990` Style Proxy、`:4309` dataset Proxy、`shim.js:60` strictProxy），audit IR 数据/解码层**不依赖 `Proxy`**（兼容桥仅在被桥组件启用）。Promise 时序：`boot.js` 大量依赖微任务排序（如图片 `startImgLoad` `tree.js:3889` 注释「微任务回调：必然晚于同步脚本 tick」在 iOS 15 及以下 `Promise` 是宏任务时仍晚于同步 tick，但相对其它 `setTimeout(0)` 的顺序会变）——IR 初始化与分包切换**不得依赖 Promise 微任务与 `setTimeout(0)` 的精确交错顺序** |
| `WXWebAssembly` | https://developers.weixin.qq.com/miniprogram/dev/framework/performance/wasm.html （正文已抓取） | 基础库 **v2.13.0** 起全局可用，v2.15.0 起 Worker 内可用；`WXWebAssembly.instantiate(path, imports)` 第一个参数**只接受一个字符串类型的代码包路径**，支持 **`.wasm` 和 `.wasm.br`** 后缀（`.wasm.br` 自基础库 **v2.14.0** 起）；支持 `Memory`/`Table`/`Global`，但 **iOS 平台暂不支持 `Global` 导出**；微信 **8.0.25** 起支持 SIMD；**Worker 内 `.wasm` 不能放 worker 目录**（worker 目录只打包 `.js`） | 本地实证：`src/page/boot.js:1281-1287` `WXWebAssembly` 存在且 `wasmHref` 非 http 时剥 `./` 与前导 `/` 调 `WXWebAssembly.instantiate(packagePath, {})`；`docs/WX-MINIGAME.md:111-114` 记录传字节/非 `.wasm` 后缀抛 `only support file type .wasm or .wasm.br`。当前 kernel 导出仅函数/Memory，无 `Global` 导出故不受 iOS `Global` 限制（audit 若扩展 wasm ABI **禁用 Global 导出与 SIMD 硬编码**） |
| `wx.loadFont` | https://developers.weixin.qq.com/minigame/dev/api/render/font/wx.loadFont.html （正文已抓取） | `string wx.loadFont(string path)`；`path` **支持本地路径、代码包路径**；**返回字符串 family**（成功返回 family 值），**失败返回 `null`**；Windows/Mac/鸿蒙版标注支持 | 本地 grep `loadFont` 在 `src/`、`compat/`、`tools/` **0 调用**【代码实证】；官方参数明确是**本地/代码包路径**，不含 `https://` 远程 URL，故远程字体必须先下载到本地路径再调用（见 §7.1） |
| `wx.getTextLineHeight` | https://developers.weixin.qq.com/minigame/dev/api/render/font/wx.getTextLineHeight.html （正文已抓取） | `number wx.getTextLineHeight(Object object)`，**不支持 Promise 风格调用**（同步返回 `number`，另有 `success/fail/complete` 回调）；参数：`fontFamily`（string，**必填**）、`text`（string，**必填**）、`fontSize`（number，默认 16）、`fontStyle`（合法值仅 `normal`/`italic`）、`fontWeight`（合法值仅 `normal`/`bold`） | 本地仓 0 调用（grep `getTextLineHeight` 0 匹配）；`compat/src/platform/wx.js:81` `fontLineHeight()` 恒返回 `null`。接入评估见 §7.4：只可作低频粗粒度校准，不可作热路径逐文本度量 |
| `wx.createImage` / `Image` | https://developers.weixin.qq.com/minigame/dev/api/render/image/wx.createImage.html 与 https://developers.weixin.qq.com/minigame/dev/api/render/image/Image.html （正文已抓取） | `Image` 基础库 **2.7.0** 起支持；`Image.src` **v2.11.0 起支持传递 base64 Data URI**；含 `width/height/onload/onerror/referrerPolicy`（2.13.0）。**官方 `Image.html` 未列出支持的图片编码格式清单，也未承诺 WebP** | 本地 `docs/WX-MINIGAME.md:366`【真机实测·历史】明确「**WebP 虽更小但 wx 图片链路不认，勿用**」；`wx-globals.js:179-185,732-735` 实测分包相对路径返回 `RET_NOT_EXISTS`、URL 编码 SVG data URI 被当路径。audit 规则见 §6.3–§6.4：禁用 WebP，SVG 统一 `;base64,`，小图标 `<512KB` 走 base64 |
| `wx.createCanvas` / `Canvas.getContext` | https://developers.weixin.qq.com/minigame/dev/api/render/canvas/wx.createCanvas.html 与 https://developers.weixin.qq.com/minigame/dev/api/render/canvas/Canvas.getContext.html （正文已抓取） | `wx.createCanvas()` **首次调用创建显示在屏幕上的画布，之后调用创建的都是离屏画布**；`Canvas.getContext(contextType)` 基础库 2.7.0 起支持，合法值 `2d`、`webgl`、`webgl2`，**其中 `webgl2` 最低基础库版本为 `2.24.0`** | 本地 `src/gl/context.js:21-26` `createGLContext` 先取 `webgl2` 再退 `webgl`/`experimental-webgl`；`compat/src/platform/wx.js:63-78` 用模块级 `sharedScreenCanvas` 保证只拿一张上屏画布（首帧画布被复用）；**基础库 2.7.0–2.23.x 即使设备支持 WebGL2，`getContext('webgl2')` 按官方版本表也不保证可用，必须安全退 WebGL1**（audit 的 WebGL1 路径见 §5.4 为必过路径，非边角分支） |
| WebGL2.0 支持矩阵与已知缺陷 | https://developers.weixin.qq.com/minigame/dev/guide/game-engine/unity-webgl-transform/Design/WebGL2.html （正文已抓取） | Android 小游戏在 **8.0.24**（2022 年中版本）已支持 WebGL2；iOS **高性能模式需 iOS ≥15.0**；**高性能+ 模式可支持 iOS ≥14.0** 使用 WebGL2。**官方明示：「iOS 高性能使用 WebGL2 会存在较多问题，平台暂不保证所有能力完善」**；已知兼容问题：① iOS 高性能模式开启 GPU Instance 出现**模型闪烁/消失/不绘制**（uniform 变量过多时绘制不正确、不绘制、效率变低，官方建议减少 instance props 大小、限制每 draw instance count、iPhone 7P 及以下进一步限制）；② DrawMeshInstanced 批次较大时**显示错乱**（官方建议 iOS 将 matrices/count 降为 **32 或更小**） | 直接决定 audit 在 iOS 上的实例合批红线：**iOS 实例批次单 draw 实例数上限保守起始档取 ≤32**（按官方建议值，真机 A/B 后再调，标【未证实待验】）；shader uniform 实例属性精简；任何实例化路径必须有非实例化/CPU 展开降级开关。不得因 `webgl2` context 创建成功就宣称 iOS WebGL2 实例化可靠 |
| `wx.downloadFile`（远程字体/资源） | https://developers.weixin.qq.com/minigame/dev/api/network/download/wx.downloadFile.html （正文已抓取） | HTTPS GET 下载到本地临时路径，单次最大 **200MB**；`filePath`（1.8.0 起可指定存储路径）不传时成功回调返回 `tempFilePath`，传入时返回 `filePath`；**官方示例注释明确：只要服务器有响应数据就会写入文件并进入 `success`，业务需自行判断 `statusCode`**；要求服务端 header 带合理 `Content-Type`；不支持 Promise 风格调用（返回 `DownloadTask`） | 下载域名需在小程序/小游戏后台配置 downloadFile 合法域名（HTTPS）【官方网络规则通用要求，具体后台配置项见官方「网络使用说明」】；字体子集下载后先查 `res.statusCode === 200` 再 `wx.loadFont`，见 §7.1 |

> 证据边界说明：上述 `js-support.html` 与 `module.html` 部分段落文字沿用微信「小程序」统称（页面托管在 `/minigame/` 目录下）；小游戏 JSVM 在 iOS 真机用 JavaScriptCore、Android 用 V8、开发者工具模拟器用 NW.js（浏览器内核实测参照见 `docs/WX-MINIGAME.md:14,202`）。凡官方页面未给出某 API 在特定客户端版本号的地方（如 `wx.getTextLineHeight` 的最低基础库版本栏未显示），本文一律要求 `typeof wx.<api> === 'function'` 守卫并把最低可用基础库标【未证实待验】，不杜撰版本号。

---

## 2. 包体限制与 fail 级构建门

### 2.1 平台硬上限、老版本回退与本地基线

| 包类别 | 官方平台硬上限【官方核实】 | 低版本客户端行为【官方核实】 | audit 门分级（自有构建脚本执行） |
|---|---|---|---|
| 主包（所有不在任何 `subpackages` root 下的文件） | **≤4MB**（代码按 `4 * 1024 * 1024` = 4MiB 判定；为防平台按十进制/二进制细微差异卡线，安全线建议再留 ≥5% 余量，即自检警戒线 ≤3.8MiB） | 所有客户端必需下载主包 | **fail 级硬门**：超限 `process.exitCode = 1`，报告超出的精确字节与最大文件清单 |
| 全部主包 + 分包总和 | **≤30MB** | 基础库 <2.1.0 客户端下载的是**整包兼容代码包**（近似全量包），包越大老客户端首包越慢 | **fail 级硬门**：总和 >30MiB 即退出码 1；同时单列基础库 <2.1.0 整包兼容包估算大小 |
| 普通分包 | **官方原文：单个普通分包不限制大小** | 基础库 ≥2.1.0 按分包下载；<2.1.0 并入整包兼容代码 | 官方硬门不拒、**本仓也不设普通分包单包上限**（旧 audit 自加严 4 MiB 工程预算已由 ADR-029/PR #293 移除；只计入官方 30 MiB 总包硬限） |
| 独立分包（`independent: true`） | **≤4MB**（且受普通分包规则与不能依赖主包内容约束） | **微信客户端 <7.0.13 不支持独立分包特性，默认使用主包启动**（要求基础库 ≥2.12.1） | 若使用独立分包：**fail 级硬门 ≤4MiB**，并检查其目录内不得依赖未打包进该分包的主包资源/JS 引用 |

### 2.2 `build-collection.mjs:648-649` 的 warn 缺陷与正确计量方法

【代码实证】逐行核对 `tools/build-collection.mjs`：

- 第 **638** 行 `mainBytes` 计算方式（第 637 行只是 `// ---- 体积汇报 ----` 注释）：
  `statSync(distDir/game.js).size + statSync(sharedFile).size + (sharedThreeFile ? statSync(sharedThreeFile).size : 0) + statSync(distDir/wasmAssetName).size + dirBytes(distDir/lobby)`。
  它**只加了 4 个指定文件 + `lobby/` 目录**——主包根下的 `game.json`、`project.config.json`、其它根文件、`shared/` 目录中除 `typora.js` 和 three 之外的文件、以及主包其它静态资源**全部漏算**！若以后在主包放了字体、图集或配置文件，`mainBytes` 会显著低报主包真实字节。
- 第 **642–646** 行（`for (const g of builtGames)` 循环体，`totalBytes` 于第 639 行以 `mainBytes` 起算）：循环累加每个分包 `dirBytes(games/<id>)` 得 `totalBytes` 并打印各分包 KB；**未把每个分包字节数单独与任何上限比较**（连独立分包 4MB 也不检查）。
- 第 **648–649** 行原文：
  ```js
  if (mainBytes > 4 * 1024 * 1024) console.warn("[collection] 警告：主包超过 4MB 平台上限");
  if (totalBytes > 30 * 1024 * 1024) console.warn("[collection] 警告：总包超过 30MB 平台上限");
  ```
  只 `console.warn`，**不改 `process.exitCode`、不 `throw`、不阻止后续构建成功退出**（第 650 行照常打印 `mode` 并正常结束，退出码为 0）。且脚本第 **14** 行 import 了 `rmSync`，第 **2** 节外部 CI 若只看 exit code 就会放绿超包。
- **开发者工具预览 8M 放宽项陷阱**：`docs/WX-MINIGAME.md:236` 明确「预览时主包/分包上限调为 8M」设置项**不勾**，该项只放宽预览不改变正式版限制——所以「开发者工具里预览能打开」不能证明 ≤4MB 平台硬限通过。
- **上游修复建议（供 typora 仓后续独立 PR，不在本轮修改 typora 文件）**：把 `:638` 改为主包根目录**全文件递归 `dirBytes` 减去各分包 root 目录占用**（或直接遍历 `distDir` 所有文件，凡绝对路径不以任一 `subpackages[i].root` 开头者全部计入主包），补齐单分包与独立分包检查，超限时 `process.exitCode = 1`（并保持不提前 `process.exit` 丢报告）。
- **audit 侧强制实现**：audit 的 wx 包检查器（放在 audit 自有工具目录）**独立于**上游脚本，直接扫描最终产物目录（若 `minigame-1` 或用户工程目录只读不改，则在 audit 自己输出的构建目录扫描）：
  1. 解析产物 `game.json` 的 `subpackages` 数组取得各分包 `root`（统一规范化分隔符与末尾 `/`）与 `independent` 标志；
  2. 遍历产物目录全部文件（含隐藏文件除 `.git`），按真实路径归属到主包或某分包；凡被多个分包 root 前缀重叠包含的报错（配置非法）；
  3. 计算每个包未压缩字节总和，分别按上表硬门与工程预算判定，任一 fail 项即打印详细超限表并以**退出码 1**结束；
  4. 同时输出包内最大 Top-20 文件清单，便于发现误把 GLB/原图/整包字体塞进主包或分包。

### 2.3 主包实测基线（~1.17MB 的准确出处与现测边界）

【代码实证·报告核对】`docs/WX-MINIGAME.md:215` 记录了正式压缩组合命令 `node tools/build-wx.mjs <game> --subpackage --minify --wasm-br --shared-three` 的实测：

- **主包原始约 1,169,575 B**（即十进制约 **1.17 MB**、二进制约 1.115 MiB；`docs/WX-MINIGAME.md:236` 简写为「主包约 1.17 MB、分包约 74 KB」）。
- 构成（`docs/WX-MINIGAME.md:215`）：minify 后共享 runtime `321,728 B`（含 `inflate`）+ 共享 three `708,665 B` + `layout_kernel.wasm.br` `137,820 B` + 启动器余量。
- 同段还记录了 `compiled.json` 词典编码 + gzip 效果（216 KB → 66 KB → **10,392 B**）、wasm 剥 `name` 段（约省 49 KB）再 Brotli 11（532 KB → 135 KB）、esbuild `target: "es2018"`（开发者工具关闭「将 JS 编译成 ES5」、开启 SWC 编译时 ES2020 `?.`/`??` 会在预览校验报 `Unexpected token .`，必须打包期编译掉）、预览总包从 1,446,567 B 降到 1,241,540 B。
- **不可照抄为 `c8b2f04` 现测值**：上述 1,169,575 B 是早期正式压缩样板（12-13 前后）读数；此后主线增删了大量代码（如 `c335c73` 删除 prewarm/CCC 等、#281 增加 `__typoraMetrics`；根仓 `.team/work/wx/minigame-1-sync-rel2-03776d2.md:16,25` 记录 `03776d2` 时合集总 `3,752,520 B`、未压缩的 `shared/typora.js` 为 `818,802 B`）。因此 **~1.17MB 只是「主包余量充足、4MB 硬限有 3 倍以上空间」的历史基线参考**；audit 当前包体必须以每次正式构建实测落盘字节为准（标【未证实待验】直到本轮首次 wx 构建实测），但设计原则不变：**共享 runtime、three（若共享）、`layout_kernel.wasm.br` 放主包单例，各游戏 IR 数据/compiled/图标放各自分包，绝不把全量字体或大图集塞进主包**。

---

## 3. JSVM 限制、分包模块共享与多代切换生命周期

### 3.1 禁 `Function`/`eval`、包内 `.js` FS 读 `permission denied`

- 【官方核实】`js-support.html`：不支持 `eval`、不支持 `new Function`（页面标题为「JS 支持情况」，运行限制基于安全考虑）。
- 【代码实证】本地注释与代码三重印证：
  - `src/page/boot.js:1305-1310` 注释：「小游戏包内 .js 文件无法用文件系统读取（实测 permission denied）、JSVM 也禁用 Function/eval」（随后 `runGame` 分支优先于字符串脚本拉取）；`tools/build-wx.mjs:148-159` 同样记录「包内 .js 用文件系统读不到（permission denied），且 JSVM 禁用 Function/eval，字符串执行不可行」，故构建期生成静态内联 `runGame(scope)`。
  - `tools/build-collection.mjs:59` banner：「JSVM 无 Function/eval，游戏代码构建期静态内联」；`:380-389` `gameBodyLines` 把整段游戏 IIFE 源码文本放进 `async function __typoraRunGameInner(<GAME_SCOPE_NAMES>) { ... }` 函数体内，由 `__typoraRunGame(scope)` 按 scope 字段注入 `document/window/...` 调用，再经 `boot` 以 `await runGame(scope)` 执行（`boot.js:2734` `runPromise = runGame(scope)`）。
  - 因此**游戏源码绝不能依赖运行时 `new Function` 模板、`eval` 动态表达式、JSON 里写函数体再 eval、或 `require` 远程 JS 文本执行**。例如部分游戏配置/关卡里的字符串表达式（如数值公式）若原版用 `Function` 求值，必须改由 IR/兼容层自带纯 JS 解析器（无 `eval` 的表达式 AST 解释器）执行——这属于「不改游戏源码」边界下由适配层提供解释器的范畴，审计时发现任何游戏 `Function(` 调用须登记进兼容矩阵【未证实待验：9 款全量 `Function(`/`eval(` 源码扫描在 M0b 用只读 grep 盘点】。
- **包内 FS 可读的扩展名边界**：`.json`、`.wasm`/`.wasm.br`、图片/字体等二进制与非 `.js` 资产可用 `wx.getFileSystemManager().readFileSync` 读（本地 `wx-globals.js:154-165,913-928` 实证 `.gz`/`.json` 包内读取可行；`.js` 被客户端拒绝读取报 `permission denied`）。**注意不要把 IR 二进制伪装成 `.js` 后缀存放**，就用 `.bin`/自定义扩展名（若客户端对未知扩展名 FS 限制再退 `.bin`——IR 打包时在模拟器与真机验证扩展名可读性，建议优先用 `.json` 之外经验证可读的 `.bin`，M3 验证【未证实待验】；`.wasm` 除外，wasm 必须走 `WXWebAssembly`）。

### 3.2 分包 `require` 主包共享 runtime 的模块缓存语义

- 【代码实证】`tools/build-collection.mjs:432` 每个分包 `game.js` 顶部 `require("../../shared/typora.js")`；`:419` 共享 three 模式下分包顶部 `globalThis.__typoraSharedThree = require("../../shared/three.js")`；主包 `shared/typora.js` 只打包一份 runtime（`:59` banner）。按 CommonJS 语义与官方 `module.html`（`module.exports` 暴露、文件作用域隔离、`GameGlobal` 全局共享），**主包模块在首次 `require` 时求值一次并缓存在客户端模块注册表中，后续任意分包再 `require` 拿到同一个 `module.exports` 对象**。
- 这带来三个直接设计后果：
  1. **模块顶层副作用只发生一次且跨游戏存活**：`build-collection.mjs:390` 注释明确「require 缓存不会重跑顶层自动启动，所以不再在顶层自动 startWxGame」，因此分包模块导出的是一个**可重入启动函数 `module.exports = function(typoraOpts) { ... }`**（`:391-404`），每次进游戏调用它生成新 boot 实例。audit 的分包入口模块也**必须在顶层只导出工厂函数/纯常量表，不在模块顶层创建 canvas、GL program、纹理或启动 rAF**，否则第一次 `require` 创建的实例会泄漏给后续游戏或状态错乱。
  2. **`require("../../shared/three.js")` 跨代共享同一个 Three 模块对象**：模块级缓存（如 Three `Cache` 中的贴图/几何缓存、静态计数器）跨游戏切换保留；若游戏 A 通过共享 three 改了模块级全局（如 `THREE.Cache.enabled`、默认 `Texture` 参数或挂在 `globalThis.__typoraSharedThree` 上的自定义属性），会影响游戏 B。audit 若共享 three，切代时须重置对共享 three 模块状态做的全局修改。
  3. **导出启动器内共享状态归属**：`startWxGame`/`startTypora` 返回的 app 状态（DOM root、kernel session、scene 缓存）必须是**每次启动新建**的对象，不能缓存在 `shared/typora.js` 模块级单例里跨代串用（`wx-entry.js:103` 每次 `startBoot` 新建 `bootToken` 正是这个边界）。

### 3.3 分包 JS 不可卸载：`bootToken` 代次守卫 + GL 资源全释放

- **不可卸载事实**：微信官方文档未提供卸载已加载分包或清除其 `require` 模块缓存的 API；`wx.loadSubpackage` 下载后会自动执行代码包（官方 `useSubPackage.html`【官方核实】）。因此一旦进过 N 款游戏，N 个分包模块的代码对象常驻 JSVM 堆——**包体上分包是为了下载分散，不是为了 JS 内存可回收**。
- **入口层的分包预载副作用**：【代码实证】`src/page/wx-entry.js:165-183` 在大厅稳定 **1.5s** 后按小→大顺序每隔 **1.2s** 后台调 `loadSubpackageAsync(wx, id)`（内部 `wx.loadSubpackage`，`:57-67`）预载全部分包——虽然当前包装模块只导出函数不自动启动游戏，但这意味着**大厅停留几秒后全部分包 JS 都会被下载并执行模块顶层代码，常驻内存**。audit 若要做后台预下载：基础库 ≥3.4.9 优先用 `wx.preDownloadSubpackage`（官方核实只下载不执行）并在真正进入时 `wx.loadSubpackage` 触发执行；同时注意**预载策略不得与 Live Self-Warm/manifest prewarm 混为一谈**（预下载代码包网络字节可以，但不要在大厅空闲期执行游戏脚本/度量/字形/GL 预热制造缓存污染——LSW 教训见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part B）。

**audit 代次守卫要求（在 typora 已有机制基础上补强）**：

| 层 | typora 现状【代码实证】 | audit 必须保证 |
|---|---|---|
| 代次令牌 `bootToken` | `src/page/wx-entry.js:25` 单游戏创建 `{ stopped: false }`，`:103` 每次 `startBoot` 新建令牌传给 `startWxGame`/`startTypora`；`src/page/boot.js:2388` `stopBoot` 里置 `bootTokenObj.stopped = true` | 每次 IR 实例挂载/组件树启动也绑定当前 `bootToken`；IR 的异步资源加载（字体、图标、分包 IR 文件读取回调）resolve 后**第一行检查 `bootToken.stopped`**，已停止则直接丢弃结果，不触碰新代组件树或已销毁 GL 资源 |
| 定时器与 rAF | `src/page/wx-globals.js:241-266` 包装 `setTimeout`/`setInterval`/`requestAnimationFrame`，`isStopped()` 时不调 `fn` 或不再续帧，interval 发现 stopped 自清除；`setGlobal`（`:848-850`）在只读 realm 失败时静默保留原值（注释 `:237-240` 承认 NW 模拟器 realm 若拒绝全局赋值守卫退化，仅靠 boot 侧 stopped 检查兜底主循环） | IR 内部所有 `setTimeout`/`setInterval`/rAF **同时**在闭包里捕获本代 `bootToken` 并做局部 `if (token.stopped) return` 双保险（不依赖全局 `setTimeout` 是否被替换成功）；游戏脚本里若直接拿到宿主原始 `GameGlobal.setTimeout`（绕过了 `win.setTimeout`），只能靠入口每次包装与事件源头守卫减少漏网——切换后验收「旧代业务回调计数为 0」 |
| 触摸与生命周期事件 | 合集切换器只在入口注册一次 `wx.onTouchStart/Move/End/Cancel` 与 `onShow/onHide`（`wx-entry.js:86-95`），经 `current.platform.__wxTouch` 分发；`compat/src/platform/wx.js:24-40` `emit` 首行 `if (isStopped()) return;`；`registerWxListeners:false` 防每代叠加原生监听（`wx.js:268-277`） | audit 新增的任何 `wx.on*` 监听（如 `wx.onMemoryWarning`、`wx.onWindowResize` 或音频中断）也必须**只注册一次并分发到当前代**，禁止每代 boot 累加 `wx.on*` 监听（`wx.on*` 没有对称 off API 时叠加即永久泄漏回调） |
| 音频 | `compat/src/platform/wx.js:27,135-155` `liveAudios` 集合记录本代 `InnerAudioContext`，`__deactivate()` 逐个 `stop()`/`destroy()`，由 `stopBoot`（`boot.js:2399`）调用 | IR 若接音频节点同样登记进代次资源表，随 `stop` 全量销毁 |
| GL 资源释放 | `stopBoot`（`boot.js:2386-2406`）调用 `compat.disposeCompatGlContexts()` 与 `renderer.dispose()`（`renderer.js:4887` 调 `disposeGlObjects(gl)`；`renderer.js:1420-1513` 追踪 GL 创建对象并删除，`renderer.js:3569-3577` `disposeGroupTarget` 删除 FBO/resolve FBO/颜色与模板 renderbuffer/纹理） | `renderer.dispose()` 只删 typora 渲染器追踪器 `track` 的对象；而 **IR 资源、游戏 Three 在同一共享上下文里自建的对象不一定全在该追踪器里**（`sharedScreenCanvas` 与它的 GL context 是模块级跨代保留的，见 `wx.js:16,61-73`）。audit 必须自建**按 `bootToken` 归属登记的 GL 资源账本**，`stop()` 时逐项调用 `deleteBuffer`、`deleteTexture`、`deleteFramebuffer`、`deleteRenderbuffer`、`deleteVertexArray`（WebGL2）或 `ext.deleteVertexArrayOES`（若有 OES 扩展）、`deleteProgram`、`deleteShader`，并把 JS 侧引用全部置 `null`（让大 `Float32Array`/`ArrayBuffer` 可被 GC）。切换压测（大厅→A→大厅→B 循环 20 次）在模拟器与真机记录 `disposedGl` 计数和内存趋势，验证 GL 对象数回到基线（真机内存读数标【未证实待验】） |

### 3.4 JSVM 缺失的 Web 标准全局、IR 数据格式与避免主线程 `inflate`

- **【代码实证】真机 JSVM 缺失的宿主全局（模拟器/浏览器 mock 都有，两道既有门均测不出）**：
  - `TextEncoder`/`TextDecoder`：`docs/WX-MINIGAME.md:97,148-153` 记录真机启动即 `ReferenceError: TextEncoder is not defined`（`boot.js` 内核 JSON 编解码 `new TextEncoder()` 抛错、整屏黑屏，模拟器 NW 与浏览器都有原生实现）；`src/page/wx-globals.js:17-27,56,101-121` 用纯 JS `TextEncoderShim`/`TextDecoderShim`（`encode`/`encodeInto`/`decode`，坏字节转 U+FFFD、BOM 对齐原生）做懒包装回退，原生存在时仍优先原生。
  - `Path2D`：`docs/WX-MINIGAME.md:268-272` 记录真机 JSVM 无 `Path2D` 全局（random-dice 画爱心图标 `ReferenceError` 整局崩溃，fruit-ninja 刀光路径同受影响）；`src/page/wx-globals.js:373-376,426,729,880,894` 预装记录-回放式 `Path2DShim`（构造时解析 SVG 路径串 + 椭圆弧，`fill/stroke/clip` 时由 compat 的 2D 包装回放，原生存在时不覆盖）。
  - 其它同类风险面：`Request`/`Headers`/`Response`（three `FileLoader` 的 `new Request` 报 `ReferenceError`，`docs/WX-MINIGAME.md:96`）、`Blob`、`URL.createObjectURL`、`structuredClone`——`docs/WX-MINIGAME.md:153` 的教训原文要求「凡 JSVM 可能缺失的 Web 标准全局，在 wx 启动路径上先假设缺失：要么预装 shim，要么 `typeof` 守卫，并逐个用真机日志确认」。
- **audit IR 数据格式为何用 `Uint16Array` 码元表 + 纯 `ArrayBuffer`/TypedArray 视图**：
  1. JS 字符串本身就是 UTF-16 码元序列：IR 字符串池直接存 `Uint16Array` 码元 + `(offset, length)` 整数表，运行时按码元切片重组字符串（分块 `String.fromCharCode`），**零 `TextDecoder`/`TextEncoder` 依赖**，不重蹈 `boot.js` 解码链依赖宿主 `TextEncoder` 的真机黑屏坑。
  2. 模板、槽位描述、样式表、字体 advance 表全部用 `Int32Array`/`Uint32Array`/`Uint16Array`/`Float32Array` 直接建在同一个 `ArrayBuffer` 的整数字节偏移视图上（`new Int32Array(buffer, byteOffset, length)` 零拷贝），**不 `JSON.parse` 大字符串、不建逐节点 JS 对象、不用 `Proxy`、不拼字典短码**；一次 `arrayBuffer()` 拿到字节即完成「加载」（格式细节见 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)）。
  3. 没有宿主 `TextEncoder`/`Path2D`/`Request` 也能挂载与绘制：IR 字形全部来自离线位图图集与预编度量表，运行期不调 `Path2D` 解析 SVG 路径；SVG 图标离线转 base64 / RGBA 图集（见 §6.3）。
- **避免主线程 `inflate` 成本**：
  - 【代码实证】typora 现行 wx 包为省包体对 `compiled.json` 做词典编码再 gzip 一层（`docs/WX-MINIGAME.md:215`：216 KB → 66 KB → 10,392 B；`tools/build-wx.mjs:385-388`），运行时在 `boot.js` 用纯 JS `inflateGzip`（`src/page/inflate.js:1-10`；`boot.js:1272` `decodeUtf8(inflateGzip(bytes))` 后再 `decodeCompiled(JSON.parse(text))`）解压，`.gz` 资产也在 `wx-globals.js:936` 透明 `inflate`。`docs/WX-MINIGAME.md:340` 实测 Node 里单件 `arena.glb` 265KB 的 inflate 约 **16ms**，并注明「真机 JSVM 更慢但仍是加载阶段」——这还是启动期的单个文件，若放进切屏/槽位更新热路径会被放大为每帧卡顿。
  - **audit 规则**：① IR 二进制随分包**原样（未压缩）入包**，运行时只做 `ArrayBuffer` 切片与 TypedArray 视图；若确需压缩进包，只接受 `WXWebAssembly.instantiate("*.wasm.br")` 这类原生解压（不占 JS 主线程），**不在 JS 主线程跑 `inflate` / `JSON.parse` / `decodeCompiled`**；② 不退化成「gzip 文本 + 词典解码」格式；③ 若包体预算评审要求对非热路径资产（音频/大图）保留 `.gz`，仅首次加载解压一次并把 `inflateMs` 计入启动分段账，严禁在切屏/槽位更新热路径上重复解压或重建视图；④ 度量表/模板表尺寸本身受 §2.3 包体预算约束，离线构建时用结构压缩（同值合并/整数编码）控体积，而不是把解压成本推给运行时主线程。

---

## 4. wasm 加载与 WXWebAssembly 硬约束

1. **只接受包内 `.wasm` / `.wasm.br` 路径字符串**【官方核实 + 代码实证】：
   - 官方 `wasm.html`：`WXWebAssembly.instantiate(path, imports)` 的 `path` 是代码包内路径字符串，支持 `.wasm` 和 `.wasm.br`；`.wasm.br` 需基础库 **v2.14.0+**；`WXWebAssembly` 本体需基础库 **v2.13.0+**。
   - 真机/模拟器实证报错：传 `ArrayBuffer` 字节或非 `.wasm/.wasm.br` 后缀会抛 `WXWebAssembly.instantiate: only support file type .wasm or .wasm.br`（`docs/WX-MINIGAME.md:111-114`）。这也是 `src/page/boot.js:1281-1287` 特判 `typeof WXWebAssembly !== "undefined"` 时直接走 `WXWebAssembly.instantiate(packagePath, {})`（剥 `./` 与前导 `/`）的原因。
2. **远程 http wasm 不可行，必须打进代码包**：
   - 【代码实证】`src/page/boot.js:1284` 条件带 `!/^https?:/i.test(wasmHref)`——若 `wasmUrl` 是远程 https URL，会跳过 `WXWebAssembly` 落到 `:1293-1296` 的 `fetch(...).arrayBuffer()` + `WebAssembly.instantiate(bytes)` 分支；而在 wx 真机上 `wx-globals.js:886-888` 把全局 `WebAssembly` 设成了 `WXWebAssembly`（若无原生 `WebAssembly` 全局），`WXWebAssembly` 对字节 instantiate 的支持与标准不一致/不支持。`docs/WX-MINIGAME.md:422` 已明确实测结论：**「远程 http 路径……远程 wasm 无法用 WXWebAssembly 路径加载，真机远程模式不可行，现按打包进包为准」**。
   - audit 规则：布局内核或任何辅助 wasm **一律随代码包分发**（优先主包单例 `layout_kernel.wasm.br` 或分包自带副本，路径相对代码包根规范化后传给 `WXWebAssembly.instantiate`）。切勿发明「远程下载 wasm 字节再实例化」的方案；若未来要把 IR 辅助 wasm 放分包，必须在 `wx.loadSubpackage` 成功回调之后、用该分包内正确包根相对路径实例化，并在基础库 <2.14.0 环境准备未压缩 `.wasm` 回退（或明确最低基础库 ≥2.14.0 写进项目配置）。
3. **包路径字符串规范**：
   - `WXWebAssembly.instantiate` 收到的路径是**代码包内相对路径**（不含前导 `/` 或 `./`，本地 `boot.js:1285` `.replace(/^\.\//, "").replace(/^\/+/, "")` 是正确归一化做法；无查询串/hash——`boot.js` 的 `wasmHref` 若带 `?v=` 参数，`boot.js:1285` **没有去掉 `?` 查询串**！【代码实证】核对 `boot.js:1284-1286`：`packagePath` 只剥了 `./` 和 `/`，若 `wasmUrl` 带 `?v=123` 会变成 `layout_kernel.wasm.br?v=123` 传给 `WXWebAssembly.instantiate`，后缀校验将因 `?` 结尾不是 `.wasm.br` 而抛 `only support file type`！）。所以 audit 传入 `startTypora` 的 `wasmUrl` 必须保证是**干净的 `.wasm` 或 `.wasm.br` 包路径、绝不拼接 `?v=` 缓存串**（`build-wx.mjs:70` 与 `build-collection.mjs:393` 拼出的路径均无查询串，保持这一约定）。这一点是代码直接对照出的具体踩坑点。
4. **ABI 与特性边界**：
   - 官方 `wasm.html`：export 支持函数/Memory/Table，**iOS 暂不支持 `Global`**；微信 8.0.25 起支持 SIMD。因此 audit 若编译自己的 wasm 组件：ABI 只导出函数、`memory`（Memory）与必要 `Table`（若无需 Table 不导）；不导出 `Global`；默认编译**非 SIMD** 基线（或双模块按运行时支持探测，非 SIMD 兜底始终随包）。
   - `WXWebAssembly.Memory` 与 `WebAssembly.instantiate` 返回结构：真机 `WXWebAssembly.instantiate` 返回值在部分版本是 `{ module, instance }`、部分包装下直接是 instance——本地 `boot.js:1287-1290` 用 `instance: (result && result.instance) || result` 兼容两种形状，audit 沿用这一防御写法。
   - 微信小游戏 `fetch` 非标准 Response，加载回退必须保留 `arrayBuffer` + `instantiate` 兜底（根仓 `AGENTS.md` 与 `boot.js:1291-1301` 均已注明）；但在真机本地包路径分支优先走 `WXWebAssembly` 路径字符串，不应走到字节分支。
   - **Worker 内限制**：若 audit 未来把非 IR 重活放 Worker，Worker 内 `WXWebAssembly` 需基础库 ≥2.15.0，且 `.wasm` 文件**必须放在 worker 目录之外**（官方核实 `wasm.html`）。

---

## 5. WebGL 矩阵、构造名补丁、实例化与共享上下文状态同步

### 5.1 上下文创建与 WebGL 版本矩阵

- `src/gl/context.js:7-28`【代码实证】`createGLContext(canvas, options)`：
  - 默认先 `canvas.getContext("webgl2", attrs)`（`:22`），拿到即返回 `{ gl, version: 2 }`；未拿到（`null`）再依次 `canvas.getContext("webgl", attrs)`、`canvas.getContext("experimental-webgl", attrs)`（`:25`），返回 `{ gl, version: 1 }` 或 `{ gl: null, version: 0 }`（`boot.js:1409-1410` 对 `!gl` 抛 `[typora] WebGL 不可用`）。
  - `attrs`（`context.js:9-19`）：`alpha: false`、`antialias: true`、`depth: options.depth === true`（直绘时才 true，因 three 共用上下文需要深度缓冲，注释 `:12`）、`stencil: true`、`premultipliedAlpha: false`、`preserveDrawingBuffer: options.depth !== true`（非直绘默认 true 供截图/保留缓冲，直绘 false——`:16-18` 注释记录真机实测开 `preserveDrawingBuffer:true` 会每帧强制 resolve，使 three 回调从约 **3ms 涨到约 15ms**！）。
  - `forceGL1` 由 `wantsGL1()` 决定（`context.js:31-33`：`globalThis.__typoraForceWebGL1 === true` 或 URL 含 `?gl=1`；wx 下 `wx-globals.js:722` `win.location` 是 `{ search: '', href: 'wx://game/' }`，默认 `location.search` 为空，须靠 `globalThis.__typoraForceWebGL1` 注入做 GL1 回归测试）。
- **WebGL2 可用性必须同时满足三层条件**（任何一层不满足都走 WebGL1 路径）：

| 层 | 条件【官方核实】 | 后果 / 检测口径 |
|---|---|---|
| 基础库 API 层 | `Canvas.getContext('webgl2')` 官方最低基础库 **2.24.0**（`Canvas.getContext.html`） | 基础库 <2.24.0 上 `getContext('webgl2')` 不保证返回 WebGL2 context，必须判返回对象非空且版本字符串/方法符合再启用 WebGL2 分支 |
| 客户端/系统层 | Android 微信 **8.0.24+** 支持 WebGL2；iOS **高性能模式需 iOS ≥15.0**，**高性能+ 模式可支持 iOS ≥14.0**（`WebGL2.html`） | iOS 普通模式（非高性能、非高性能+）即便系统 ≥15 也可能只有 WebGL1——不能只看 `systemInfo` 的 iOS 版本号判断，**以实际 `getContext('webgl2')` 返回与 `gl.getParameter(gl.VERSION)` 为准** |
| 稳定性层 | 官方明示 iOS 高性能模式 WebGL2「存在较多问题，平台暂不保证所有能力完善」，含 GPU Instance 闪烁/消失/不绘制与大批次 instanced 显示错乱 | iOS 上即使 `webgl2` 成功创建，实例化批次仍需限批并备降级路径（§5.3） |

- **【代码实证】`wx-smoke` 完全测不到 WebGL1 退化路径**：`tools/wx-smoke.mjs:59` mock `wx.createCanvas()` 直接 `document.createElement('canvas')` 返回真实浏览器 canvas（默认支持 WebGL2），`:234` 用 `typeof app.gl.blitFramebuffer === 'function' ? 2 : 1` 判断版本并在 `:253` 硬门要求 `info.version === 2`。因此 mock `wx-smoke` 恒走 WebGL2；**audit 必须额外做 `forceGL1`（WebGL1）浏览器强制臂**（包装 canvas `getContext` 让 `'webgl2'` 返回 `null` 的测试 harness，占非计时 slot）+ 微信模拟器强制 GL1 + 真机 GL1 机型验证。

### 5.2 `WebGL2RenderingContext` 构造名补丁与防 three 误判

- **背景【代码实证】**：`src/page/wx-globals.js` 不装 `WebGL2RenderingContext` 全局；真机 JSVM 无此全局构造名，且开发者工具/真机 wx WebGL context 的实例 `constructor.name` 可能被 WAGame 打包混淆成非 `WebGL2RenderingContext`（`compat/src/dom/canvas.js:75-86` 注释实证）。新版 three 判定 WebGL2 用 `typeof WebGL2RenderingContext !== "undefined" && gl.constructor.name === "WebGL2RenderingContext"`（`canvas.js:83`），老版 three 用 `gl instanceof WebGL2RenderingContext`（`canvas.js:69`）。误判成 WebGL1 后 three 会生成带 `#extension GL_OES_standard_derivatives` 的 ES1.00 shader 被 WebGL2 驱动拒绝，或触发 `sRGBToLinear` 对非 canvas 对象 `image.data` 调 `.slice()` 崩溃（`docs/WX-MINIGAME.md:133,161-162`）。
- **typora 现有补丁与缺口**【代码实证，`compat/src/dom/canvas.js:78-113`】：
  - `patchGlContext` 以 `VERSION` 前缀 `'WebGL 2'` 或方法组（`createVertexArray` + `drawBuffers` + `createTransformFeedback` 函数均存在，`:93-95`）判定 WebGL2（`:96`）。
  - 当 `globalThis.WebGL2RenderingContext` 为 `undefined` 时设一个构造器（若原 `gl.constructor.name` 已是 `'WebGL2RenderingContext'` 则用原构造器，否则 `function WebGL2RenderingContext() {}`，`:97-102`）；当 `gl.constructor.name !== 'WebGL2RenderingContext'` 时 `Object.defineProperty(gl, 'constructor', { value: WebGL2RenderingContextShim })`（`:104-110`，`WebGL2RenderingContextShim` 在 `:78-79` 显式设了 name）。
  - **audit 复核发现的缺口（【代码实证】逻辑核对，真机表现【未证实待验】）**：在原 `gl.constructor.name` 被混淆不等于 `'WebGL2RenderingContext'` 的情况下，`:99-101` 赋给全局 `WebGL2RenderingContext` 的是一个新建函数 `F_global`，而 `:107` 赋给实例的 `gl.constructor` 是另一个函数 `WebGL2RenderingContextShim`（`F_shim`）；`F_global !== F_shim`，且 `Object.getPrototypeOf(gl)` 仍然是**原宿主构造器的 prototype**（既不等于 `F_global.prototype` 也不等于 `F_shim.prototype`，因为 `Object.defineProperty` 只改了实例的 `constructor` 属性，没有改 `__proto__`）。结果：
    - `typeof WebGL2RenderingContext !== 'undefined' && gl.constructor.name === 'WebGL2RenderingContext'` → **true**（所以 typora 注释说新版 three 已修好）；
    - 但 **`gl instanceof globalThis.WebGL2RenderingContext` → false**（原型链不匹配）！若某游戏或插件走 `instanceof` 分支仍会误判。
- **audit 补丁规范（同时满足 `constructor.name` 与 `instanceof`，且绝不污染 WebGL1）**：
  - 仅在确认是 WebGL2（`VERSION` 以 `'WebGL 2'` 开头或三项 WebGL2 独有方法齐全）时执行：
    1. 令 `proto = Object.getPrototypeOf(gl)`；
    2. 构造/复用一个构造器 `C`：`C` 的 `name` 属性通过 `Object.defineProperty(C, 'name', { value: 'WebGL2RenderingContext' })` 固定为 `'WebGL2RenderingContext'`，并令 `C.prototype === proto`（若 `proto` 可扩展且尚未挂构造器标记，定义 `Object.defineProperty(C, 'prototype', { value: proto })`，同时 `proto.constructor` 保持指回原型原构造器或设为 `C`——注意若把 `proto.constructor` 改成 `C` 要确保 `gl.constructor === C` 一致，最简单做法：**直接令 `globalThis.WebGL2RenderingContext = C` 且 `C.prototype = proto`，并在 `gl` 实例自有属性上设 `constructor: C`**，这样 `gl.constructor === C`、`gl.constructor.name === 'WebGL2RenderingContext'` 且 `gl instanceof C` 为 true——因为 `C.prototype` 就是 `Object.getPrototypeOf(gl)`！）；
    3. 若宿主全局 `WebGL2RenderingContext` 已存在但 `instanceof` 不符（宿主全局原型与 `proto` 不同），优先保持实例与全局同一个真构造器（若宿主全局 `.prototype === proto` 则直接用宿主全局作 `C`，不替换 `gl.constructor`），并断言三条件全 true：`gl instanceof globalThis.WebGL2RenderingContext === true`、`gl.constructor === globalThis.WebGL2RenderingContext`、`gl.constructor.name === 'WebGL2RenderingContext'`；
    4. WebGL1 context 上**不设置** `globalThis.WebGL2RenderingContext`（或确保它不存在于该 realm 时不被误定义成 `instanceof` 全 true 的宽泛类），并确保 `gl instanceof globalThis.WebGL2RenderingContext` 对 WebGL1 context 为 false；同时将 compat shim 的 `HTMLCanvasElement` 映射（`shim.js:1231`）规则保留给桥接层，避免 three 在 WebGL1 下把 canvas 节点误判为 DataTexture（`docs/WX-MINIGAME.md:161-162`）。

### 5.3 实例化硬编码无 ANGLE 兜底 → audit 自做 WebGL1 CPU 展开兜底

- 【代码实证】`src/gl/renderer.js` 实例化路径：
  - `:2339` `const vao = typeof gl.createVertexArray === 'function' && typeof gl.bindVertexArray === 'function' ? gl.createVertexArray() : null;`（`:2340,2342` 绑 VAO）——WebGL1 下 `createVertexArray` 非原生函数，`vao` 为 `null`。
  - `:2788` `ensureGlyphBatch`：`if (!vao || typeof gl.drawArraysInstanced !== "function" || typeof gl.vertexAttribDivisor !== "function") { glyphBatchUnavailable = true; return null; }`——WebGL1 直接永久关闭字形实例合批，退逐 quad 路径（`docs/WX-PERFORMANCE.md:116` Round 8 也写明「微信上下文没有 `drawArraysInstanced`/自有 VAO 时自动保留逐 quad 路径」）。
  - `:2798` 直接 `gl.createVertexArray()`，`:2807,2810,2813` 直接 `gl.vertexAttribDivisor(...)`，`:2909` 直接 `gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads.length)`。
  - **全 `src/` 目录 grep `ANGLE_instanced` 与 `OES_vertex_array` 结果均为 0**（已实测命令核对）——`renderer.js` 没有任何 `gl.getExtension('ANGLE_instanced_arrays')` 或 `OES_vertex_array_object` 回退代码！
- **对 typora 的影响**：在 WebGL1 设备上字形实例合批直接失效退逐 quad 画（draw call 数成倍增加），而 `wx-smoke` 因为 mock 恒有 WebGL2 完全暴露不出这个问题。
- **audit 必须自做 WebGL1 CPU 展开兜底（不依赖扩展也能保住合批 draw call 数）**：
  - **双/三档后端分级**（IR 实例合批器在初始化时选定，写入 `rendererCaps.batchMode` 并落报告）：
    1. **`webgl2-instanced`**：`gl.drawArraysInstanced`/`drawElementsInstanced` 可用（WebGL2）时，走原生实例化（iOS 限制单批实例数 ≤32 起始档，见 §1 官方建议）。
    2. **`webgl1-cpu-expand`（WebGL1 默认兜底，必过路径）**：**不依赖 `ANGLE_instanced_arrays` 和 `OES_vertex_array_object`**。把 IR 保留态实例数据（每实例矩形 `[x,y,w,h]`、UV 矩形 `[u0,v0,w,h]`、颜色 RGBA8、旋转/变换矩阵、裁剪/层级参数）放在 CPU 侧预分配的 `Float32Array`/`Uint32Array` 实例表中；绘制批次提交时，CPU 展开器把本批 N 个实例展开成 **4 顶点/实例（`TRIANGLE_STRIP` 或索引四边形）或 6 顶点/实例（`TRIANGLES`）的普通顶点缓冲**，写入复用的预分配顶点 scratch，然后调用**普通 `gl.drawArrays`**（或带静态四边形索引缓冲 `gl.drawElements` 一次）提交整批！
       - 这样 WebGL1 下**一批依然只有 1 次 draw call**（避免 typora 逐 quad draw 上百次），完全绕开 `ANGLE_instanced_arrays` 兼容不确定性；代价是上传顶点字节数变为实例化方案的约 4×（4 顶点 × 属性 stride），【估算/推断】以典型 HUD/卡槽每批几十到几百实例计（200 实例 × 4 顶点 × 16 float × 4B ≈ 51KB/批）在移动端可接受，具体 CPU 展开耗时与 `drawMs` 在 M1/M3 真机实测（门禁按 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) 的 GL draw 上限与 `drawMs` 预算卡）。为降低 CPU 开销，只重填**本批实例中属性有变化的顶点段**或按实例增量 memcpy 预计算的实例模板展开片段。
    3. **`webgl1-angle-ext`（仅实验臂，默认关）**：若运行时 `gl.getExtension('ANGLE_instanced_arrays')` 与 `OES_vertex_array_object` 存在，可用 `ext.drawArraysInstancedANGLE`/`ext.vertexAttribDivisorANGLE` 做 A/B 实验臂——但必须证明在真实微信 WebGL1 设备上优于 `webgl1-cpu-expand` 才允许启用，绝不做无兜底的唯一路径。
  - **shader 双版本编译**：IR 所有 GL program 必须提供 **GLSL ES 1.00（`attribute`/`varying`/`texture2D`/`gl_FragColor`）与 GLSL ES 3.00（`#version 300 es`、`in`/`out`/`texture`）**两个源码变体，根据实际 context 版本选择编译；uniform 数量保持精简（官方 WebGL2.html 指出 iOS 上 uniform 过多会致实例绘制异常）。链接/编译失败时明确报错并计入诊断，不静默画空。

### 5.4 与 three 共用 GL 上下文：VAO、`ELEMENT_ARRAY_BUFFER` 与属性状态同步坑

直绘模式下（`compat/src/platform/wx.js:59` `directScreenCanvas: true`）three 与 UI **共用同一个上屏 WebGL context**（`wx.js:56-59` 注释与 `boot.js:1383-1385` `directIntent`），Three 的 `WebGLState` 和 `WebGLBindingStates` 用 JS 对象缓存 GL 状态，遇到未经它调用的原生 `gl.*` 状态修改就会「缓存认为已设、实际已被改」而跳过重设。历史真机两大事故与 `c8b2f04` 现状审计如下：

1. **深度/能力缓存脱同步（已修但依赖恢复目标初值正确）**：
   - 事故【真机实测·历史】（`docs/WX-PERFORMANCE.md:76`、`docs/WX-DIRECT-ICON-ISSUE.md:62`）：typora 画 UI 时把 `DEPTH_TEST` 关掉，three 的 `enabledCapabilities` 仍缓存为开，下一帧 three 跳过重开深度测试 → 地面侧壁盖住顶盖。
   - 现状【代码实证】：`boot.js:2652-2689` `resetGlStateToDefaults` 把状态对齐 three 构造初值（`DEPTH_TEST` 开、`LEQUAL` `:2663,2669`；`STENCIL_TEST` 关；`CULL_FACE` 开 `BACK` `CCW` `:2671-2673`；`blendFunc(ONE, ZERO)` `:2666` 等）。调度位置在 `boot.js:2696-2724` `wrappedRaf`：每帧游戏 rAF `cb(ts)` **执行前**恢复（`savedGlState` 非空走 `restoreGlState`，首帧 `savedGlState === null` 走 `resetGlStateToDefaults` 见 `:2702-2703`），游戏 `cb(ts)` **执行后** `savedGlState = saveGlState()` 快照 three 留下的状态，然后 `paintFrame(ts)` 画 UI（`:2720-2722`）。
2. **VAO 索引缓冲被快照 `null` 回写清空导致图标消失（已修真机案例，GL1 下另有隐患）**：
   - 事故【真机实测·历史】（`docs/WX-DIRECT-ICON-ISSUE.md:9,50-58,97-103`）：vivo V2445A / Android 15 / 基础库 3.18.2 上，three 帧末最后画透明图标（在图标 VAO 上），`saveGlState` 读 `ELEMENT_ARRAY_BUFFER_BINDING` 设备返回 **null**（`elementBuf#0`），旧恢复逻辑绑回该 VAO 后 `bindBuffer(ELEMENT_ARRAY_BUFFER, null)` 把该 VAO 的索引缓冲真清掉；three `WebGLBindingStates` 缓存以为索引已绑定不重绑 → `drawElements` 每帧照发（实测 18 次/帧）但图标静默不画（`docs/WX-DIRECT-ICON-ISSUE.md:21`）。修复后 `restoreGlState` 只在 `s.elementArrayBuffer` 非 null 时 `bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ...)`（`src/page/boot.js:2594-2598`），注释明确「设备 getParameter 会读回 null……若把 null 写回就会永久清掉 three 图标 VAO 的索引缓冲」。
   - 通则【真机实证】：**真机 `getParameter` 对 GL 对象返回的 `null` 不可信，不能把不可信的 `null` 当事实写回 GL**（`docs/WX-DIRECT-ICON-ISSUE.md:103`）。同理 `restoreGlState` 对纹理绑定在 `s.units[i] == null` 时也跳过（`boot.js:2610-2611`）。
3. **【代码实证】`c8b2f04` 仍存在的 WebGL1 共享上下文属性状态缺口（audit 重点规避）**：
   - 在 WebGL1 且没有原生 `createVertexArray` 时，`src/gl/renderer.js:2339` 的 `vao` 为 **`null`**——`renderer.js:2336-2337` 注释所说的「自有 VAO 隔离」在 WebGL1 根本不存在！此时 typora 绘制 quad/文字会直接在全**局默认顶点状态**上执行 `gl.enableVertexAttribArray` / `gl.vertexAttribPointer`（如 `renderer.js:2364-2365,2485-2486,2510-2511,2763-2764`），直接改默认状态里的属性数组开关与指针绑定。
   - 而 `boot.js` 的 `saveGlState`（`:2510-2582`）与 `restoreGlState`（`:2584-2651`）**只保存了 `ARRAY_BUFFER_BINDING`（`s.arrayBuffer`）、`ELEMENT_ARRAY_BUFFER_BINDING`（`s.elementArrayBuffer`）、program、FBO、纹理单元、blend/depth/stencil/scissor/viewport/pixelStorei**，**完全没有保存或恢复任何 `getVertexAttrib` 状态**（没有 `VERTEX_ATTRIB_ARRAY_ENABLED`、`VERTEX_ATTRIB_ARRAY_BUFFER_BINDING`、`VERTEX_ATTRIB_ARRAY_SIZE/STRIDE/OFFSET`、`VERTEX_ATTRIB_ARRAY_DIVISOR`），也没有调 `disableVertexAttribArray` 清理 typora 自己开过的额外属性 location！
   - 后果【估算/推断·基于代码与 three 缓存机制的推演，标【未证实待验】待 GL1 强制臂实测】：WebGL1 下下一帧 `:2702` 执行 `restoreGlState` 后，three 看到 `ARRAY_BUFFER` 绑定虽然恢复了，但其内部缓存的属性指针/stride/offset 仍指向 three 的 VBO，而 GL 实际 `VERTEX_ATTRIB_ARRAY_*` 指针已被 typora 改到 typora 的 quad buffer（或部分 three 未启用的 attribute location 仍开着指向 typora 的 quad buffer）——可能导致 three 网格顶点错乱、拉伸成条纹或绘制异常。此外 `boot.js:2676-2678` `resetGlStateToDefaults` 在 `bindVertexArray(null)`（GL1 无函数跳过）后直接 `bindBuffer(ELEMENT_ARRAY_BUFFER, null)` 解绑全局索引缓冲，只在首帧 `savedGlState` 为 null 时调用（此时 three 尚未画首帧），所以主要风险不是 `:2678` 每帧解绑，而是上面说的**属性指针状态未快照恢复**。
   - **audit 的强制规避策略**：
     - **首选隔离：IR 自身绝不与 three 共用同一批顶点状态而不清理。** IR 绘制结束时（离开 IR pass 前）**把 IR 自己开启的所有顶点 attrib location（通过 `gl.getProgramParameter`/`getActiveAttrib` 或预登记的固定 location 列表记录）逐一 `disableVertexAttribArray`，并把所有 `vertexAttribDivisor` 恢复为 0**（WebGL2 下恢复 divior 只影响自有 VAO，但若在 WebGL1 则必须恢复）。
     - **WebGL1 共享上下文完整属性快照**：若 audit 支持 WebGL1 直绘共用上下文，必须扩展 `saveGlState`/`restoreGlState`：枚举 `0 .. MAX_VERTEX_ATTRIBS-1`（`gl.getParameter(gl.MAX_VERTEX_ATTRIBS)`，通常 8–16），在 UI pass 开始前一次性记录每个 location 的 `enabled`（`getVertexAttrib(loc, VERTEX_ATTRIB_ARRAY_ENABLED)`）、`size`、`stride`、`offset`、`normalized`、`type` 与（在 GL 层 `getVertexAttrib` 支持时）绑定 buffer；UI pass 结束后恢复到进入 UI pass 前的**完整属性表**（而不只是 three 帧末快照的近似初值——注意保存点应放在 UI `paintFrame` 前，恢复放在 UI `paintFrame` 后或下一帧 three 前用同一份「UI 前状态」恢复，确保 three 帧末原状态被无损还原）。恢复 `vertexAttribPointer` 前必须先按记录的 `buffer` 绑定 `ARRAY_BUFFER`（WebGL1 下 `vertexAttribPointer` 捕获当前 `ARRAY_BUFFER` 绑定！恢复顺序：先恢复各 attrib 的 `ARRAY_BUFFER` → 逐个 `vertexAttribPointer` → 再恢复 `ELEMENT_ARRAY_BUFFER` → 最后恢复 `ARRAY_BUFFER` 原绑定与 enable/divisor 开关）。这比 typora 现在只恢复 `ARRAY_BUFFER` 顺序更严谨，避免 `vertexAttribPointer` 捕获到错误 buffer。
     - 若设备支持 `OES_vertex_array_object` 扩展，可在 WebGL1 用 `ext.createVertexArrayOES`/`ext.bindVertexArrayOES` 给 IR 独立 VAO（此时三属性指针存于 IR VAO，不污染默认 VAO，但仍须确保离开 IR pass 时 `bindVertexArrayOES` 切回 three 进入 UI 前的 VAO——若 VAO 查询也不可信则恢复为 three 帧末 VAO 或让 three 重绑）。audit 默认以「完整属性快照恢复」为不依赖扩展的可信兜底。
     - **验证门（M3 / GL1 强制臂必跑）**：在 WebGL1 强制模式 + 直绘共用上下文下，让一个真 three 场景在 UI 前后连续画多个不同 geometry（不同 stride/offset/index 的 mesh 和图标平面），对比 `directScreenCanvas` 开/关（或 IR 关/开）同帧像素——要求 three 区域像素与单独 three 渲染一致（`delta>4` 像素数在动态相位冻结后 =0 级，图标位置采样点颜色严格非背景），任何「three 图标消失/网格变形」都一票否决 GL1 直绘放行。

---

## 6. 纹理上传与图片加载的微信平台坑

### 6.1 `UNPACK_SKIP_PIXELS`/`ROWS` 真机被忽略 → CPU 拼连续条带一次 `texSubImage2D`

- **真机坑【真机实测·历史 + 代码实证】**：
  - `src/page/wx-entry.js:17-22` 原文注释：「微信真机 WebGL 不兑现 UNPACK_SKIP_PIXELS/UNPACK_SKIP_ROWS（传了被忽略），字形图集按脏矩形 texSubImage2D 时会把 glyph 写到错误偏移，表现为整页文字糊/串字（**桌面模拟器正常、真机必现**）」，因此 wx 入口设 `globalThis.__typoraDisableGlyphAtlasPartialUpload = true`（`scene.js:3955` 据此 `forceFull` 退整图上传，`tools/wx-smoke.mjs:237` 专门断言 `glyphAtlasFull === true`）。
  - typora 局部上传原实现 `src/gl/renderer.js:2720-2734` `updateTextureRegion`：`pixelStorei(UNPACK_SKIP_PIXELS, rect[0])`、`pixelStorei(UNPACK_SKIP_ROWS, rect[1])`，再 `texSubImage2D(TEXTURE_2D, 0, rect[0], rect[1], rect[2], rect[3], RGBA, UNSIGNED_BYTE, image)`（`image` 是源 canvas/Image 对象），最后把 SKIP 复位 0。当真机忽略 `UNPACK_SKIP_*` 时，GL 仍从源图像 `(0,0)` 起读，却把这块像素写到目标纹理偏移 `(rect[0], rect[1])`——源左上角（图集 (0,0) 的旧字形或空白）被盖到了新脏字形的目标位置，所以串字/糊字，且模拟器完全测不出。
  - `wx-entry` 退回整图 `updateTexture`（`renderer.js:2706-2715` 全量 `texImage2D`）虽然避开了偏移错，但每次新字形出现都重传整张图集（1024² RGBA8 = **4MB**，翻倍到 2048² 达 **16MB/次**【算术实证】），切屏新文本密集时会触发上传尖峰——这也是 IR 不能照搬「整图重传」逃避问题的原因。

- **audit 的标准局部上传规范（CPU 拼连续条带，目标偏移合法、源起点 0、同帧合并一次上传）**：
  1. **图集槽位分配支持连续行区间/行内紧凑打包**：IR 图集分配器把字形/图标纹理槽按行（row band）管理。每帧收集脏槽后，按 `(rowY, x)` 排序，把同一行内相邻（或间隙 ≤ 阈值 `mergeGapPx`，如 ≤4px，把间隙处的未变像素一并带上重传，视觉零变化）的脏槽**合并成连续的横向目标区间 `[xStart, xStart + runW)`**，行高度固定为该行高 `rowH`。这样每个合并后的区间在目标纹理上就是一个**连续矩形 `(dx = xStart, dy = rowY, runW, rowH)`**。
  2. **CPU 侧拼紧凑源（源起点恒 0）**：从图集 CPU 侧镜像缓冲（IR 维护一份 CPU 侧 `Uint8Array` RGBA 像素镜像，或直接在离屏 canvas 上用 `drawImage` 重排）把该目标区间对应的像素**连续紧凑**写进一个复用的上传 staging 缓冲 `stagingCanvas`（真实 wx 2D canvas，`width=runW, height=rowH`，绘制起点 `(0,0)`）或 `Uint8Array`（长度 `runW * rowH * 4`，无行填充空隙），**源数据的起点永远是偏移 0**。绝不在 GL 调用里设置非 0 的 `UNPACK_SKIP_PIXELS`/`UNPACK_SKIP_ROWS`（并显式 `pixelStorei(UNPACK_SKIP_PIXELS, 0)`、`pixelStorei(UNPACK_SKIP_ROWS, 0)`、`pixelStorei(UNPACK_FLIP_Y_WEBGL, false)`、`pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)`、`pixelStorei(UNPACK_ALIGNMENT, 1)`，不依赖 skip 被读取）。同时若传 `Uint8Array` 源，使用显式宽高的重载 `gl.texSubImage2D(gl.TEXTURE_2D, 0, dx, dy, runW, rowH, gl.RGBA, gl.UNSIGNED_BYTE, pixels)`，源像素数必须精确等于 `runW*rowH`；若传 canvas 源，传真实解包后的 wx 原生 canvas（`canvas.__raw || canvas`，且该原生 canvas 尺寸恰为 `runW×rowH`）。
  3. **目标偏移合法**：`(dx, dy)` 必须满足 `dx >= 0, dy >= 0, dx + runW <= atlasWidth, dy + rowH <= atlasHeight`（整数像素，非负且在纹理范围内），写前在 debug 断言检查；`UNPACK_FLIP_Y_WEBGL` 与 IR 的 UV v 方向约定保持一致并写单测。
  4. **同帧合并一次上传**：同一纹理图集在同一帧内**所有合并后剩余的目标连续区间统一在一次图集 flush 中提交**——通过分配器在帧内按行顺序 bump 分配新字形槽（使新字形天然排成连续段），让「全帧脏槽合并成一个连续条带一次 `texSubImage2D`」成为常态路径（例如把每帧更新的行内区间集中放到一个固定的「脏槽条带池」区域连续分配，写完一次上传）；只有在跨多行且无法合并为同一矩形时才按行各一次 `texSubImage2D`，并记录每帧 `atlasSubImageUploads` 次数与像素数指标（目标：字形稳态更新每帧 `atlasSubImageUploads ≤ 1`【设计目标，M1 校准】）。若某行脏像素总量超过图集宽（极端爆发），按行分块上传，严禁退化成整图 `texImage2D`。
  5. **验证门**：真机上构造「图集左上角放已知标志图案 A，右下偏移 `(dx,dy)` 放新字形 B」的最小用例，截图断言 `(dx,dy)` 处出现 B 且 `(0,0)` 处仍是 A（专门抓「源起点错读成 (0,0) 把 A 盖到 B 处」的真机回归）——模拟器过不算过，须真机用户亲验。

### 6.2 纹理源必须是真 canvas / 真 image，否则静默全透明

- 【代码实证】本地解包机制：
  - `src/page/wx-globals.js:9-10,268-277`：`wx.createCanvas()` 返回的原生画布没有 `style`，所以 `wrapCanvas` 返回普通 JS 包装对象 `{ __raw: raw, width, height, style: {...}, getContext: (type, attrs) => raw.getContext(type, attrs), ... }`。这个 JS 包装对象**不是微信原生 Canvas 对象**！
  - typora 靠两处解包避免把包装对象传给 GL：`src/gl/renderer.js:2666` `unwrapTextureSource`（在 `:2690,2707,2722` 上传前调用），以及 `compat/src/dom/canvas.js:61-64,114-120` 的 `SOURCE_LAST` 包装（在 `texImage2D/texSubImage2D` 等最后一个参数位置调 `unwrapSource` 解包 `__raw`）。若某个 GL context 没走 compat 的 `patchGlContext` 包装，或 IR 自己直接 `rawGl.texImage2D(..., wrappedCanvasObj)` 传了 JS 包装对象/普通 `{width,height}` 对象，就可能失败或静默上传全透明。
  - three 侧的同类坑【代码实证】：`docs/WX-MINIGAME.md:161-162` 记录 three 在 WebGL1 `sRGBToLinear` 靠 `image instanceof HTMLCanvasElement` 分流，不成立时看 `image.data`——compat 节点的 `data` 是状态对象 `{}`，被当像素数组调 `.slice()` 必炸；修复是把 `HTMLCanvasElement: UINode` 放进 `shim.js:1231` 别名表使 compat canvas 节点走 canvas 分支。反过来说，**普通 JS 对象 `{ data: {...} }` 混进 three 纹理管线既可能崩也可能当非法纹理**。
- **audit 规则**：
  1. 所有传给 GL `texImage2D`/`texSubImage2D` 的源**只能是以下三类之一**：① 真正的宿主原生 `wx` Canvas（`wxCanvas.__raw` 解包后的原生对象）；② `wx.createImage()` 创建的原生 Image（已完成 `onload` 解码，见 §6.3）；③ 带显式宽高的紧凑 `Uint8Array` RGBA 像素（用 9 参 `texSubImage2D` 重载）。绝不传 `wrapCanvas` 外壳对象、普通字面量 `{width,height}` 或普通 JS 数组。上传前写一个轻量 `assertTextureSource(src)` 守卫（开发/测试门开启，检查 `src` 为原生对象或 `Uint8Array` 且尺寸与声明匹配）。
  2. **静默全透明自检**：微信 GL 实现对非法/未就绪源有时不抛 JS 异常也不设非零 `getError`，而是采样全 `(0,0,0,0)`。所以 audit 在纹理首次创建后（测试门/调试探针）用一个已知非透明像素渲染 1×1 测试 quad 到小型离屏 FBO 读回（仅在初始化自检做，**严禁每帧 `readPixels`**——`d360c19` profile 的 `readPixels=0` 基线不能破坏，根仓 `.team/work/perf/draw-buildrun-collect-profile-d360c19.md:9`），或直接在里程碑像素对拍门里把图标纹理缺失（全透明）判红。`wx-smoke` 里 `Image` 是浏览器 `Image`（`tools/wx-smoke.mjs:91`），测不出真机源不兼容。

### 6.3 `wx.createImage` 分包相对路径 `RET_NOT_EXISTS`、SVG data URI 与 WebP

- **`RET_NOT_EXISTS` 与路径规则【代码实证】**：
  - `src/page/wx-globals.js:179-185` 注释与 `:732-735` 注释：`wx.createImage()` 的分包相对路径原生加载返回 **`RET_NOT_EXISTS`**；官方 `Image.html` 明确 `src` 从基础库 **v2.11.0 起支持 base64 Data URI**（官方 URL 见 §1）。
  - URL 编码的 SVG data URI（`data:image/svg+xml,%3Csvg...`）同样被原生加载器当成文件路径而报 `RET_NOT_EXISTS`（`wx-globals.js:180-181,189-195`）；`src/page/scene.js:414-416` 注释明确「`wx.createImage` 的原生加载链路明确支持 base64 Data URI；URL 编码的 SVG data URL 会被当成文件路径（RET_NOT_EXISTS），真机上所有内联 SVG 图标因此消失」，因此 scene 序列化 SVG 后走 `"data:image/svg+xml;base64," + utf8ToBase64(markup)`（`scene.js:416`）。
  - `resolveLocalImageSrc(wx, source, packageRoot)`（`wx-globals.js:186-229`）的处理链：非本地 `http(s):`/`data:`/`wxfile:` 原样透传（`:197`）；剥 `?`/`#` 后尝试 `[packageRoot/bare, bare, ./packageRoot/bare, ./bare]`（`:200-209`）用 FS `readFileSync` 读字节；**字节数 `< 524288`（512KB）**才转 `data:${imageMimeOf(clean)};base64,...`（`:212`），**≥512KB 直接返回文件路径字符串**（`:215`，若调用方 `image.src` 拿到不带前缀的相对路径仍可能 `RET_NOT_EXISTS`）；`.gz` 文件再尝试 `inflateGzip` 后 `<512KB` 转 base64（`:218-227`）。`imageMimeOf`（`:167-174`）支持 svg/png/jpg/webp/gif（**MIME 字符串能拼出来不代表解码器支持**，见下 WebP）。`ImageShim`（`wx-globals.js:730-763`）包装了原生 `img.src` 的 setter 调 `resolveLocalImageSrc`，并用 `current` 变量缓存已解析地址（因个别真机图片对象只有 setter 没有 getter 或 getter 返回空，`:743-746` 注释实证不缓存会导致 renderer 把 SVG 图传给 `texImage2D` 抛 TypeError）。
- **【代码实证】发现的本地旁路漏洞（audit 必须修补）**：`compat/src/platform/wx.js:223-244` 的 `platform.loadImage(src)`：
  - 先查 `getCanvasForDataUrl(src)` 画布缓存（`:226-233` 命中则直接返回 canvas，避免 `createImage` 解码）；
  - 未命中时 `:235` **直接调 `wx.createImage()` 并在 `:242` 执行 `image.src = String(src)`**——**完全没有调用 `resolveLocalImageSrc` 或 `globalThis.__typoraResolveImageSrc`**！而这条 `loadImage` 正是 `installDomShim` 给 `UINode` `<img>` 设置的加载桥（`compat/src/dom/shim.js:324-326` `setUiImgLoadBridge((url) => platform.loadImage(url))`），由 `tree.js:3889` `sharedImgLoadPromise(url)` 传入的是 `img.attrs.src` **原始相对 URL**。对比 `scene.js:269-270`（`textureForImage` 用了 `globalThis.__typoraResolveImageSrc` 转换 `loadSrc`），`<img>` DOM 读回/`load` 事件桥这条路径对分包相对 `src` 未做转换，会把相对路径直接交给 `wx.createImage` 触发 `RET_NOT_EXISTS`（其 `:241` `image.onerror = () => resolve(null)` 静默 resolve null → `tree.js:3906-3912` 置 `complete=true, naturalWidth=0` 并派发 `error` 事件，游戏若监听 `img.onload` 永远收不到 `load`）。audit 若复用或实现自己的 wx 图片加载桥，**所有进入 `wx.createImage` 的 `src` 必须统一经过 `resolveLocalImageSrc` 解析**（包括 `<img>` 桥、`background-image`、CSS mask `url()` 与 `Image` 构造器），不能只修场景贴图一条路径。

- **SVG / 图标统一规范（audit）**：SVG 与小型图标一律转成 `data:image/svg+xml;base64,...` 或 `data:image/png;base64,...`（base64 编码 ASCII 纯字符串用纯 JS base64 编码器生成——`wx-globals.js:15` 引入了 `./base64.js` 的 `utf8ToBase64`/`bytesToBase64`，不依赖 `btoa` 处理非 Latin1 字节）；位图小图在构建期转成调色板 PNG（如皇战图标 512→256 调色板 PNG 从 641KB 压到 131KB 的实际案例，`docs/WX-MINIGAME.md:365`）以保证远低于 512KB 阈值并控制包体；大图避免塞 base64（base64 体积膨胀 4/3 倍且字符串分配大），改用包内原生文件绝对/包根路径并实测可读（若路径仍报 `RET_NOT_EXISTS`，则经 FS `readFileSync` 写入 `wx.env.USER_DATA_PATH` 下临时文件拿绝对路径，【未证实待验】真机路径形态在 M3 验证）。

- **WebP 链路不认【真机实测·历史 + 官方核实】**：本地 `docs/WX-MINIGAME.md:366` 明确「**WebP 虽更小但 wx 图片链路不认，勿用**」；官方 `Image.html` 未给出 WebP 支持承诺（§1 已核实）。因此 **audit 规则：打进小游戏包和运行时动态加载的纹理图片禁用 `.webp`**（构建期资源扫描发现 `.webp` 引用在 wx 路径直接报错或构建期转码为 PNG——对 `background-image: url(...webp)` 或游戏内 `.webp` 资源在 IR 打包阶段统一离线转 PNG，不改游戏源码仓库，只改打包进包的资源副本并同步 IR/资源映射表，记录转码映射与包体增量）。`wx-globals.js:171` 的 `image/webp` MIME 分支只是兜底标签，不能作为支持依据。

### 6.4 图片异步解码与局部纹理槽更新（不失效全屏）

- **历史教训 1：解码晚到导致元素不可见与点牌假延迟**【真机实测·历史】：
  - `docs/WX-PERFORMANCE.md:58`：ghost `<img src=dataURL>` 在真机 `wx.createImage` 对 data URL 的异步解码迟迟不完成，**解码完成前元素不可见**（动画时钟本身健康：创建→首 tick 1–3ms、340ms 正常播完），造成「点牌约 500ms 才看到飞行动画」的第一段根因。修复是让 compat canvas `toDataURL` 登记产出画布（上限 64 条），`wx.js:226-233` `loadImage` 命中登记画布时直接返回该画布作纹理源，**跳过 `wx.createImage` 异步解码**。
  - `compat/src/platform/wx.js:224-225` 注释：真机 `wx.createImage` 解码「真机上可达数百毫秒，飞牌在解码完成前不可见」。
- **历史教训 2：为避免空白缓存而全清段缓存，误伤全屏无关段**【代码实证 + 归因实证】：
  - `docs/WX-MINIGAME.md:367-368`：图片解码完成必须触发重绘并清段缓存（`onImageReady`→`boot forceUi`），否则静态段在解码完成前把空白烘进缓存纹理、之后永远命中缓存（卡面空白真因）。
  - 但 `forceUi`/`redrawUi` 会触发 `clearRuns()`（`src/page/scene.js:224-237,4430`）**清空所有静态段纹理缓存**（`renderer.deleteTexture` 见 `:206-207,227,237`）——根仓 `docs/ARCHITECTURE-AND-VISION.md:195` 的切屏 `clearRuns` 根因实证指出：**图片 `onload`→`forceUi`→`redrawUi` 全清贡献了冷卡组 50% 的 builds、冷对战 1/3 的 builds**，把完全无关的底栏段也重画了（`draw-buildrun-collect-profile-d360c19.md` 亦实测 `deck-head` 151 items 单次 build 36.8ms 冷插桩、冷卡组切一次画两遍）。而后来试图用 R-IMG-1 局部失效救这个池子，又因基线 runCache 命中率已达 95–97.9% 无显著收益止损（见 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part B）——**说明在「静态段大纹理烘焙」架构里，图片晚到引发的连锁重烘根本解不干净**。

- **audit 的结构性解法（局部纹理槽更新，不失效全屏）**：
  1. **优先在构建期消灭运行时图片解码**：静态卡面/图标/SVG 在 IR 构建期预打包成图集（IR 初始纹理图集字节随分包分发，或构建为紧凑像素块），首帧挂载 IR 时纹理已在，不走 `wx.createImage` 异步解码——冷挂载/冷卡组就没有图片解码空窗期。
  2. **运行期动态图片走「纹理槽句柄 + L1 实例补丁」**：IR 渲染架构中图片不是烘进「包含它的整段静态大 FBO」，而是绑定在**独立的纹理槽（texture handle）**上。图片开始加载时实例引用一个已分配的占位纹理（或默认 1×1 透明/底色槽）；图片解码完成后：
     - **只更新该图片对应的纹理槽像素**（用 §6.1 的连续条带 `texSubImage2D` 局部上传，或更新单张独立小纹理），**不调用 `clearRuns`、不清全屏 FBO、不失效无关组件**；
     - 若纹理槽句柄不变（原地更新同一张纹理对象），引用它的实例连 `texture` 字段都不用改，只需在下一帧正常 present 时自然采样到新像素；若切换句柄，只对引用该句柄的**受影响实例**做 L1 槽位纹理引用补丁（`slotPatchTexture++`），随后只 flush 这些实例所在的合批 draw（或下一帧按纹理句柄分组时自然归批），`cascadeVisitedNodes=0`、`kernel_step=0`（与 M1 L1 精神一致）。
  3. **竞态与生命周期守卫**：每次槽位发起加载记录单调 `loadSeq`（参考 `tree.js:3877-3892` 的 `loadSeq` 与 `attrs.src === url` 双重核对），异步 decode 完成时核对：① `!bootToken.stopped`（代次未拆）；② 槽位当前 `loadSeq` 仍等于发起时序号（未换图/未销毁）；③ GL context 仍有效未丢（`!gl.isContextLost()` 守卫）。不满足则丢弃解码结果并回收临时纹理，绝不向已失效组件或上一代 boot 写纹理。
  4. **同包画布直传**：游戏/引擎内部刚生成的 canvas 图标直接以原生 canvas 作纹理源上传（跳过 `toDataURL` 与 `createImage`，见 §6.5），不绕 PNG 编解码一圈。

---

## 7. 字体与文本（JSVM 度量、字体加载、行高与数值稳定性）

### 7.1 `wx.loadFont` 全仓 0 调用、`@font-face` 跳过与 `document.fonts` 假壳

- **三处代码实证**（均已在 `c8b2f04` 核对）：
  1. **`wx.loadFont` 0 调用**：`grep -rn "loadFont" src/ compat/ tools/` 结果为 **0 匹配**。typo 在微信上从来没有调用过微信原生字体加载 API。
  2. **`@font-face` 编译期直接跳过**：`compat/src/css/compile.js:466` 在 at-rule 分支直接 `return; // font-face, page, layer ... intentionally skipped`——所以 CSS 里写的 `@font-face { font-family: MyFont; src: url(...) }` **根本没有进入运行时规则表**。
  3. **`document.fonts` 是写死的假壳**：
     - `compat/src/dom/shim.js:857-868`：`fonts: { status: 'loaded', ready: Promise.resolve([]), check: () => true, load: () => Promise.resolve([]), add() {}, delete() {}, clear() {}, forEach() {}, addEventListener() {}, removeEventListener() {} }`。安装 shim 后游戏和引擎看到的就是这个 `documentObject.fonts`。
     - `src/page/wx-globals.js:830` 在 `compat.boot` 之前的预装 `doc.fonts` 也只有 `{ ready: Promise.resolve() }`。
     - 后果链：① 游戏调用 `document.fonts.check('16px MyFont')` 恒返回 `true`，误以为字体已加载；② 游戏 `await document.fonts.load('16px MyFont')` 立即 resolve `[]` 且字体并未加载，画上去的是系统回退字体；③ `boot.js:1480-1494` 引擎自己在 `document.fonts` 上挂的 `fonts.addEventListener("loadingdone", ...)`（no-op）和 `fonts.ready.then(() => { if (!readyAtBoot) invalidateFonts("fonts-ready"); })` 因为 `readyAtBoot` 恒为 `true`（`fonts.status` 写死 `'loaded'`）**永远不会触发 `invalidateFonts`**！也就是说即便外层真的用 `wx.loadFont` 晚加载了一个字体，当前 `boot.js` 的字体失效监听在 shim `document.fonts` 上也**收不到通知**（`c8b2f04` 代码直接推论【代码实证】）。如果字体度量在加载前已经缓存，旧度量会继续留在缓存里（与 §7.5 的 `widthCache`/`cells` 键不含代次叠加放大问题）。

- **官方 API 接入规范（audit 必须实现真实的 wx 字体加载器）**【官方核实 + 设计】：
  - API 形式：`string wx.loadFont(string path)`（[wx.loadFont 官方文档](https://developers.weixin.qq.com/minigame/dev/api/render/font/wx.loadFont.html)），同步返回 `family` 字符串或 `null`（失败不抛异常，返回 `null` 是唯一失败信号，**必须显式判 `if (!family)`**）。
  - **支持的路径形态**（官方）：① **代码包路径**（如 `"fonts/subset.ttf"` 或分包内 `"games/clash-royale/fonts/ui.ttf"`——分包字体必须在 `wx.loadSubpackage` 成功之后加载，且基础库 <7.0.13 独立分包回退规则下路径要按实际启动包考虑）；② **本地路径**（`wx.downloadFile` 成功回调返回的 `res.tempFilePath` 或指定 `filePath`，或 `wx.getFileSystemManager()` 写入 `wx.env.USER_DATA_PATH` 的持久文件绝对路径）。
  - **子集字体策略（推荐，进包优先）**：
    - 字体文件体积是大头：完整 CJK TTF 常达数 MB～十几 MB，直接进主包会瞬间逼近/突破 4MB 主包硬限。因此必须在**构建期按各游戏实际用到的字符集做字体子集化**（收集该游戏 HTML/JS/i18n/关卡/模板文案的全部 Unicode 码点 + ASCII 可打印字符 + 常用标点），生成子集 `.ttf`（或 `.otf`；具体格式支持矩阵——TTF/OTF/WOFF/WOFF2——官方 `wx.loadFont` 页未列格式清单，**优先用兼容性最广的 TTF**，WOFF2 在小游戏 `loadFont` 的支持标【未证实待验】，统一用 TTF 最稳）。
    - 子集 TTF 放在**各自游戏分包根**下（不进主包），通过代码包路径调用 `wx.loadFont("games/<id>/fonts/<fontKey>.ttf")`（带包内相对路径，不带 `./` 或按官方示例形态在真机核对——官方只写「支持代码包路径」，通常直接写包内相对路径如 `"games/x/fonts/a.ttf"`，M3 在模拟器与真机各验一次无 `./` 与带 `./` 哪种稳妥并固定写法【未证实待验】）。
    - **同一字体文件必须与 IR 离线字体度量表同源生成**（构建期用同一份 TTF 字体二进制提取/测量字重对应 advance、kerning、字体盒 ascent/descent），返回的 `family` 字符串作为运行时 `ctx.font` 使用的字体族名（`ctx.font = "<weight> <size>px " + loadedFamily`），而 IR 样式里的 `fontFamily` 通过映射表映射到该 `loadedFamily`，保证「度量所用字体」与「屏幕渲染所用字体」完全一致。
    - 字体文件可能被原样打包（构建期压缩白名单把 `.ttf` 加入不压缩列表或确认 FS 可读；`docs/WX-MINIGAME.md:311` 记录 `.png/.jpg/.webp/.mp3` 不压，`.ttf` 是否被工具链 `.gz` 压缩需检查——若被压成 `.ttf.gz` 则 `wx.loadFont` 无法直接读 `.gz` 包内路径，必须在构建期保留 `.ttf` 原文件入包，或由 FS 读 `.gz` 解压写入 `wx.env.USER_DATA_PATH/...ttf` 本地文件再传给 `wx.loadFont`，本地 `.ttf` 路径不在官方拒绝列表）。**因此构建期最简单可靠做法：`.ttf` 原样入分包（不 `.gz`），代码包内路径直接喂 `wx.loadFont`**。
  - **远程字体路径**（仅对体积超大或动态文案字体使用）：
    1. `wx.downloadFile({ url: "https://<已备案CDN域名>/fonts/subset.ttf" })`（服务端配 `Content-Type: font/ttf` 或 `application/octet-stream`，域名加入小游戏后台 downloadFile 合法域名）；
    2. 在 `success` 回调里**先判 `res.statusCode === 200`**（官方示例特别强调响应进 success 不代表内容正确，可能是 404 错误页！）并核对 `tempFilePath` 非空；
    3. 调 `const family = wx.loadFont(res.tempFilePath)`（或传入的 `filePath` 本地路径）；返回非空 `family` 才算成功；
    4. 若需跨次启动免重复下载，用 `wx.getFileSystemManager().saveFile` 或写入 `wx.env.USER_DATA_PATH` 持久缓存并记录版本哈希（注意微信本地用户文件目录有容量与清理策略，缓存前判文件存在与大小一致）；
    5. 字体加载期间组件先用回退字体显示（保持挂载不阻塞首屏），字体 `loaded` 后递增该字体的 **`fontEpoch`（字体代次）**，只失效引用该 `fontFamily` 的文本度量缓存/图集槽，触发引用该字体的组件局部刷新——**绝不靠假的 `document.fonts` 假壳**。

### 7.2 行高与度量接口：`wx.getTextLineHeight` 评估、ascent 回退跳动与 `fontVariantNumeric` 失效

#### A. `wx.getTextLineHeight` 接入评估

- **官方参数与限制**（[wx.getTextLineHeight](https://developers.weixin.qq.com/minigame/dev/api/render/font/wx.getTextLineHeight.html)【官方核实】）：
  - 同步返回 `number`（不支持 Promise 风格调用），必填 `fontFamily`、`text`；可选 `fontSize`（默认 16）、`fontStyle`（仅 `'normal'|'italic'`）、`fontWeight`（**合法值仅 `'normal'|'bold'`**）。
  - **不接受的参数**：没有 `letterSpacing`、`wordSpacing`、`fontVariantNumeric`、`fontFeatureSettings`、`fontStretch`、`lineHeight` 参数；`fontWeight` 不接受数值字重（CSS 里 `font-weight: 600/700/800` 传进去超出官方合法枚举，必须先归一成 `bold` 或 `normal`——这会丢失细粒度字重行高差）。
- **本地现状【代码实证】**：`compat/src/platform/wx.js:81` `fontLineHeight() { return null; }`（`wx.js:13` 注释「小游戏没有 DOM 探针，`fontLineHeight()` 返回 null，度量退回 canvas」）；全仓 0 处调用 `wx.getTextLineHeight`。
- **audit 接入定位评估【估算/推断】**：
  - **能用在哪**：适合做**低频、非热路径的粗粒度行高校准样本**——例如字体 `loadFont` 成功后，对固定标准字符串（如 `'国'`/`'H'`）用 `wx.getTextLineHeight({ fontFamily: family, text: '国', fontSize: 100, fontWeight: 'normal' })` 测一次基准行高并缓存，用来核对离线字体表推算出的自然行高在真机原生文本引擎里没有系统性偏差（若偏差超阈值则记录校准系数或告警）。也可用于「纯系统默认字体（无自定义字体表）且 `letterSpacing=0`」的单行文本行高兜底参考。
  - **不能用在哪**：**不能放进逐文本/逐槽热路径**——每次调用都传 `text` 跨 native 桥同步执行（微信 `wx.*` 同步接口通常有序列化与原生桥调用成本，具体单次耗时官方未给指标，标【未证实待验】真机实测），且不反映 `letterSpacing`/`fontVariantNumeric`/精确字重；也不能提供 `ascent`（基线位置）或逐字 advance。
  - **工程结论**：IR 主路径行高/ascent 来自**离线字体度量表**（见 §7.3），`wx.getTextLineHeight` 只封装为 `wxLineHeightProbe` 可选校准函数，带 `typeof wx.getTextLineHeight === 'function'` 守卫与结果缓存（key=`fontFamily|fontWeight(normal/bold)|fontSize|text`），调用次数在测试期计入指标并设上限（如每次字体加载 ≤10 次）。

#### B. `fontBoundingBoxAscent` 缺失回 `actualBoundingBoxAscent` 导致行高随文案跳动

- 【代码实证】三处具体代码位置：
  1. **`src/text/measure.js:755-758`（对当前被测文案 `layoutText` 测量后回退）**：
     - `:755` `const m = ctx.measureText(layoutText || sampleFallback);`（测的就是游戏当前要画的文本本身）；
     - `:757` `const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);`
     - `:758` `const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);`
     当 wx 真机 `TextMetrics` **没有 `fontBoundingBoxAscent` 属性**（值为 `undefined`，`Number.isFinite(undefined)` 为 `false`）时，`ascent` 直接取**当前这句文案的 `actualBoundingBoxAscent`**（实际墨迹上沿），`descent` 取当前这句的 `actualBoundingBoxDescent`（墨迹下沿）！结果：纯英文大写 `"TIME"`、带小写下伸的 `"gy"`、纯汉字 `"圣水"`、纯数字 `"123"` 的墨迹上下沿完全不同 → **同字体同字号的 ascent/descent（乃至自然行高和基线）随文案内容跳动**。
  2. **`src/text/measure-surface.js:90-95`**：`readMetrics(text)` 对传入的任意 `text` 读 `metrics.fontBoundingBoxAscent` 并在非 finite 时回 `actualAscent`（`:94` `const ascent = Number.isFinite(fontAscentRaw) ? fontAscentRaw : actualAscent;`）——`measureMetrics(text)` 对外暴露时若调用方传入变化文本同样跳动（只有 `glyphs.js:489` 内部固定样本 `"Hg中"` 那条是相对稳定的样本，见 `glyphs.js:490` 也用了同样的 `isFinite(fontBoundingBoxAscent)` 回退逻辑）。
  3. **`compat/src/layout/js.js:636-646`（JS 后备布局路径）**：固定测 `'H'`（`:634`），当 `fontBoundingBoxAscent` 缺失回 `'H'` 的 `actualBoundingBoxAscent`（`:639`）——固定 `'H'` 不随文案跳，但 `'H'` 墨迹高低于完整字体盒高（不含字 accent 顶部余量与 CJK 顶高），与 Chrome 字体盒口径仍有系统偏差。
- **audit 修正策略**：wx 端 IR **永远不使用被测文案的 `actualBoundingBoxAscent` 当字体 ascent**：
  - **首选离线字体度量表**：直接解析字体二进制表（`head.unitsPerEm`、`hhea.ascent/descent`、`OS/2.sTypoAscender/sTypoDescender/usWinAscent/usWinDescent`）按 Chrome 同字体的 `fontBoundingBox` 口径算出每 em 的 `fontAscent/fontDescent` 常数，乘以字号即得，与文案完全无关。
  - **无表运行时兜底**：若必须用 canvas 补未知字体，只对**固定参考样本串**（如固定 `'Hgx中'`）调用 `measureText` 取 `actualBoundingBoxAscent` 并**按 `(fontFamily, fontSize, fontWeight)` 缓存一次**（参考 `glyphs.js:489` 的固定样本思路），任何文案共享同一 ascent/descent，文案变化只查各字 advance 宽度，不再重测 ascent/descent；同时缓存键纳入 **`fontEpoch`（字体代次）** 防止晚到字体复用旧度量。

#### C. `fontVariantNumeric` 假 style 对象无效

- 【代码实证】机制链：
  - `src/text/measure.js:50-55` 注释说明 Chrome 生效原理：Chrome 的 `ctx` 没有 `fontVariantNumeric` setter，要靠 **canvas 元素的 CSS `style.fontVariantNumeric` 在重设 `ctx.font` 时被吃进字体**（注释给出实测：Arial 40px `"111"` 宽 60.8 → tabular 66.74）。`applyVariantToCanvas`（`measure.js:73-81`）与 `src/text/measure-surface.js:18-33` `applyVariantToCanvasLocal` 都是先 `if ("fontVariantNumeric" in canvas.style) canvas.style.fontVariantNumeric = v.numeric;`（`measure.js:77`、`measure-surface.js:22`），再设 `ctx.fontKerning`/`ctx.fontVariantNumeric`（若 `'fontVariantNumeric' in ctx`）。
  - **wx 上的假 style 对象**：`src/page/wx-globals.js:268-277` `wrapCanvas` 第 **274** 行写死 `style: { width: '', height: '', display: '' }`——这是一个**普通 JS 对象字面量**。因此：
    1. `'fontVariantNumeric' in canvas.style` 对该普通对象初始就是 **false**（`in` 只检查已有属性/原型属性，不会因为是 CSS 合法属性名就为 true）→ **连 `canvas.style.fontVariantNumeric = ...` 赋值这行都不会执行**；
    2. 就算强写进去，这个 `style` 也不是微信原生 canvas 的 CSSStyleDeclaration，宿主 canvas 的 `ctx.font` 解析**根本不会读这个 JS 对象的属性**（`measure.js:79` catch 注释自己承认「shim 画布的 style 可能是普通对象属性袋，写了也无妨」——「写了也无妨」在浏览器 shim 不画像素时是事实，在度量端就是**完全无效**）。
    3. 同时 wx 原生 2D `ctx`（`wx-globals.js:275` `getContext: (type, attrs) => raw.getContext(type, attrs)` 直接返回未包装的宿主原生 ctx）若没有 `ctx.fontVariantNumeric`（`'fontVariantNumeric' in ctx` 为 false），`:30` / `:94` 分支同样跳过。
  - **结果**：`variantOf`（`measure.js:58-67`）把 `fontVariantNumeric: "tabular-nums"` 解析进了 `variant.key` 并拼进度量缓存键（**不同 variant 会存成不同缓存条目**），但在 wx 真机上这些不同 key 背后调的是**同一个不支持 tnum 的原生 `measureText`** → `tabular-nums`/`slashed-zero`/`fontFeatureSettings` 在 wx 字体度量上**名义有键、实际无效**（`font-variant-check` 在浏览器原生 canvas 上能过，在 wx 真机上静默失效；这与 Part A 第 6 组在 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) 互相呼应）。
- **audit 对策**：
  - 离线字体度量表直接从 TTF 的 `GPOS`/`GDEF` 特性或 `tnum` 字符映射（`cmap` 的 `0..9` 在 `tnum` feature 下对应字形）预提取 `tabular` advance；若无 `tnum` 特性，IR 对 `font-variant-numeric: tabular-nums` 采用**字位定宽布局兜底**（见下）。
  - **定宽数值 HUD 槽的通用结构解法（同时满足 M1 `measureText=0`）**：对计时器、圣水数、分数等定宽数值槽，在 IR 模板编译期把槽声明为 `fixedNumerals` 类型，宽度由离线测得的 `'0'..'9'` 最大 advance（加安全余量）× 固定位数（或按 maxDigits 固定宽度）确定；运行期更新数字文本时，只按字符把每个数字 glyph 的 UV/偏移写入该字位的**固定子槽坐标**（每个字位宽 `slotDigitW` 固定，不随 `'1'` 窄 `'8'` 宽改变笔位），从而**天然实现等宽数字对齐，既不需要 `fontVariantNumeric` 生效，也不需要任何 `measureText` 调用**。若某数字 glyph 宽度超过 `slotDigitW`（罕见超宽设计字体）则居中并允许不侵入相邻槽的缩放或回退——离线子集校验时确保 10 个数字 glyph 宽都 ≤ `slotDigitW`。

### 7.3 真机逐前缀 `measureText` 极慢、91 句中文 16–29ms 的准确出处与 `getImageData` 6ms

#### A. 逐前缀 `measureText` 的 O(L²) 字符测量成本

- 【代码实证】`src/text/measure-surface.js:157-166`：
  ```js
  measurePrefixWidths(text, chars = null, profiler = null) {
    const value = text == null ? '' : String(text);
    const units = Array.isArray(chars) ? chars : Array.from(value);
    const widths = [0];
    let prefix = '';
    for (const unit of units) {
      prefix += typeof unit === 'string' ? unit : String(unit);
      widths.push(surface.measureWidth(prefix, profiler));
    }
    return widths;
  }
  ```
  它对长度 `L` 的字符串循环 `L` 次，每次把**累积前缀字符串 `prefix`（长度 i）整体传给 `surface.measureWidth(prefix)`**（内部 `:153` 调 `readMetrics` → `:87` `rawMeasureText(text)` 即原生 `ctx.measureText(整串前缀)`）：
  - 调用原生 `measureText` 的次数 = **L 次**（不是 1 次！）；
  - 每次测量字符串长度递增 1..L，总被测字符量 = `L(L+1)/2` = **O(L²)**（即便底层引擎缓存了部分字形 advance，前缀串本身仍在 JS 里反复拼接分配 L 个字符串，并发起 L 次跨 canvas 桥调用）；
  - 调用方之一在 `src/text/glyphs.js:503-515` `cumulative`（`:511` `surface.measurePrefixWidths(text, chars)` 计算 `advance_i = W(前 i+1 字) - W(前 i 字)`，`:504` 注释自承此公式），其缓存键 `key = font + "|" + letterSpacing + "|" + v.key + "|" + text`（`:506`）**不含字体代次/metricsRev**。
  - 在浏览器/Skia 里 `ctx.measureText` 快掩盖了 O(L²)；**在 wx 真机 JSVM 上**（原生 JS→canvas 桥开销更高、字符串分配与 GC 更贵、字形整形更慢），逐前缀 `measureText` 长字符串会被急剧放大。`typo-wt-wx` 分析报告也指出无 DOM 时逐字符前缀度量最坏 O(L²)（根仓 `typora-wt-wx/docs/` 下 2026 年 12 月 16 日的 `PERF-ANALYSIS-AND-WORKTREE` 报告第 92 行记载「无 DOM 时 `advances()` 走逐字符前缀 `measureText`，最坏 O(L²)」——此为历史版本描述，`c8b2f04` 的 `measure.js` 主路径虽加入了 `shapingCache`/`segmentShapingRuns`/`computeRunRecord` 与 `advancesHostlessCached`（`measure.js:820`），但底层 `glyphs.js`/`measure-surface.js` 的前缀测量函数本身仍是 L 次整串 `measureText`）。

#### B. 「前 91 句中文 16–29ms」的准确归属（诚实标注，不冒称真机数字）

- 【代码实证·报告核对】原文出自 `docs/WX-PERFORMANCE.md:30`：
  > brick 启动窗口约 103 次唯一 (font,text) 缓存未命中（约 21 个 fontKey），每次约 1ms；微基准显示 **91 条中文句子单字体首次约 16–29ms**、预热 166 个唯一字形后再测仅 0.3–0.4ms。尝试按 font+spacing+variant 分画布池消除 `ctx.font` 切换，实测 `measure` 仍约 120ms、无净收益，已回退。因此首屏 build 的主要成本是 Chrome/Skia 首次字形整形……
- 同文档 `:23` 与 `:27` 明确这段数据是 **brick 浏览器 mock（Chrome/SwiftShader/Skia）**启动拆解与微基准读数。因此：
  - **16–29ms（91 句中文单字体首次整形）与预热后 0.3–0.4ms 是 Chrome/Skia 的字形整形微基准下限**，它说明「瓶颈不在 JS 循环，而在首次字形整形本身」；**它不是微信真机 JSVM 上的实测毫秒数**。
  - 在真机 JSVM（iOS JavaScriptCore / Android V8 非 JIT 模式）与原生 canvas 度量路径下，首次整形与逐前缀 `measureText` 的实际耗时**只会更难压，具体读数【未证实待验】**，必须由用户真机探针实测（列入 M3 真机度量探针清单）。
  - 同段记录的「分画布池消除 `ctx.font` 切换仍 ~120ms 无净收益已回退」是一条已证伪微优化，一并记入 [08-BASELINE-DIVERGENCES.md](08-BASELINE-DIVERGENCES.md) Part B 补充防回潮条目。

- **audit 消除逐前缀 `measureText` 的方案**：离线构建字体子集时，用同一字体在官方 Chrome 中一次性测好（或在 C++/Node 字体解析库中直接提取）**全子集字符的 `advance` 表与 kerning 对表**，以 `Uint16Array`（单位：1/64 像素或千分之一 em 定点，按 02 文档规格统一）编码进 IR 字体包；运行时 `measureAdvances(text)` 只做 TypedArray 查表累加（**O(L) 整数加法、0 次 `measureText`、0 次字符串拼接**）。遇到子集外生僻字时按单字符 `measureText(ch)`（测单个字符，不拼前缀串）惰性补进一张按 `fontEpoch` 隔离的运行时小 Map。这样 IR 的 L1 文本槽更新中：定宽槽 `measureText=0`，变宽槽若只改数字/已知字符也走查表 `measureText=0`。

#### C. 小 canvas `getImageData` 同步回读 6ms

- 【代码实证】`compat/src/dom/canvas.js:508-513` 注释与代码原文：
  - 注释（`:508-509`）：「小画布（图标/牌面）之后常被 `getImageData` 读回；默认加速画布会触发 GPU→CPU 同步（**实测 96×96 要 6ms**），`willReadFrequently` 让它走 CPU 后备。」
  - 代码（`:511-513`）：对 `width <= 256 && height <= 256` 传 `{ willReadFrequently: true }` 创建 2d context。
  - `toDataURL` 快路径（`:529-536`）在 `width<=256 && height<=256` 时直接 `context.getImageData(0, 0, width, height)`（`:534`）再 `fastPngDataUrl` 纯 JS 编码 PNG；`src/page/boot.js:2789` 注释亦指出「小画布图标第一次 `toDataURL` 会同时付 `getImageData`、PNG 编码的…」成本。
- **为什么 6ms 是红线数字**：60fps 一帧总预算 16.7ms；**单次 96×96 的小 canvas `getImageData` 同步回读就花 6ms**（约吃掉 36% 帧预算）。若一帧内有 4 个动态小 canvas 同时 `toDataURL`（例如卡槽图标或头像刷新），仅 GPU→CPU 回读就约 24ms，还不算 PNG 编码与后续解码上传，必然掉帧。并且 `willReadFrequently` 只是 Chrome 的 canvas 加速提示——微信真机原生 2D canvas 是否兑现该 hint 属宿主实现，不能假定有同样效果【未证实待验】。
- **audit 规则**：IR 运行期热路径**严禁出现 `canvas.getImageData` 与 `canvas.toDataURL`**：
  - 纹理直接上传用**原生 canvas 句柄**（零 CPU 回读）或直接用 IR 持有的 CPU `Uint8Array` 像素缓冲（像素本来就在 CPU 生成时，直接 `putImageData` 显示和把 `Uint8Array` 传 GL，两边都不需要 `getImageData`）；
  - 静态图标全部离线预烘图集进分包，运行期不生成 PNG data URL（也从根上绕开 §6.4 的 data URL 异步解码慢问题）。

### 7.4 DOM 探针真机 55–65ms/次 → `domProbes:false`，以及「行高差 6px」代价

- **DOM 探针 55–65ms/次与 175ms/文本【真机实测·历史 + 代码实证】**：
  - 来源：`docs/WX-PERFORMANCE.md:62-64` 与 `docs/WX-MINIGAME.md:207`。真机第二轮分段测量（6 次点牌一致）：命中测试仅 1–2ms，但整个 `touchStart` 分发 **504–668ms**；原因是每次点击 HUD 三个数字（剩余数、步数、进度）都变、度量缓存必然 miss，`measure()` 未命中时的 DOM 探针（`probe`/`probeLine`/`probeFontBox`/`layoutRun`）每读一次矩形都经 `flushLayout` 触发**整树同步排版（`full=true`）**，真机每次 **55–65ms**，一个文本 2–3 次探针合计约 **175ms/个**，三个数字 ≈ **525ms**（再加命中与分发 ≈ 525–668ms，与 504–668ms 区间吻合）。
  - 代码修复点【代码实证】：`src/page/boot.js:1438` `const measure = createTextMeasure({ domProbes: platform.name !== 'wx' });`（wx 平台传 `domProbes: false`）；`src/text/measure.js:152-155` 注释「`domProbes=false`（微信真机）：探针读矩形会触发整树同步排版且量不出更准的值，一次新文本度量要付 2–3 次全量排版（真机实测 ~175ms/个）。关掉后高度类指标回零，内核省略行盒字段、走 canvas 度量兜底」；关闭分支行号：`measure.js:332`（`probeFontBox`/`strut` 回零 `{ strutAscent: 0, natural: 0 }`）、`:402`、`:493`（`probe` 回 `{ ascent: 0, box: 0 }`）、`:563`、`:1177`（`layoutRun` `if (!domProbes) return null`）、`:1427`。
  - 关闭后的效果【真机/模拟器·历史】：模拟器点牌分发降到 6–9ms（`WX-PERFORMANCE.md:64`），真机点牌分发 6–17ms（首击约 40ms，`WX-PERFORMANCE.md:98`）。**教训总则（原文 `WX-PERFORMANCE.md:66`）**：「在没有真实 DOM 的宿主上，任何『量一下真实布局』的探针都是自我触发的同步排版。」

- **行高差 6px 事实【代码实证】**：
  - 出处 `src/text/measure.js:8` 文件头注释原文：「**CJK 走回退字体时只有它量得对（40px Cascadia 里的「打砖块」：canvas 46，布局 52）**」——同一个 40px 字号的中文字体在字体族串里走 CJK 回退字体（Cascadia 不含汉字，回退到系统中文字体）时，canvas `measureText` 给的高度是 **46**，而真实 DOM 布局的行高是 **52**，**行高差 = 52 − 46 = 6px**（约 12.5% 偏差）。
  - 机理说明（`docs/LAYOUT-KERNEL.md:236`，行号已核）：wx 平台传 `domProbes:false` 后，探针三件套与 `layoutRun` 直接回零/回退，`strutAscent/normalLineHeight` 用 **canvas 字体盒（ascent+descent）**，`lineAscent/lineBoxHeight` 回零并在请求中省略，内核按 ascent/descent 兜底，「**代价是 CJK 回退字体行盒高度近似**」。（注意 `measure.js:545` 还有另一个字号下的读数「96px 字号能差 6.8px」，那是 96px 字号上下文偏移差，与本条 40px 的 6px（46 vs 52）不是同一个测量点，引用时分开不混。）
  - 这条 6px 事实的意义：**`domProbes:false` 消除了真机 55–65ms 的探针灾难，但把文本行高换成了有系统误差的 canvas 近似**——在 wx 真机上 CJK 回退字体下约 6px 级行高偏差会让多行文本行距偏紧、垂直居中偏移、按钮文字贴边或行盒高度小于点击预期区域。这也是 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) 对 `wx` 像素/盒对拍绝不能直接套桌面 `domProbes:true` 结果的原因。

- **audit 的字体行高策略（既保持 0 次 DOM 探针，又消掉 6px 近似误差）**：
  1. 构建期在**官方 Chrome（桌面浏览器层）**用 DOM `line-height: normal` 真实探针离线测量字体子集在目标字体栈/回退链下的 `fontBoundingBoxAscent/Descent` 与 `line-height: normal` 自然行高比例，连同逐字 advance 一起写进 IR 字体度量表随包分发——**离线探针随便跑不花真机运行时一分钱**，运行时直接查表；
  2. 对 `@font-face` 自定义字体则把 TTF 字体盒参数从字体文件直接读出，配合离线 Chrome 标定校准到同一口径；
  3. wx 运行时**永远不创建 DOM 探针 wrapper、永远不调用 `getBoundingClientRect` 量文本**（audit IR 布局测量接口对 wx 平台硬断言 `domProbes === false` 且 DOM 探针调用计数为 0），所有行高基线取自上一条字体度量表（按 `fontSize` 等比缩放并按 `fontEpoch` 失效），只对离线表未覆盖的 fallback 字体临时用固定样本 canvas 字体盒并标注近似来源。

---

## 8. 显存、backdrop 性能与证据分层铁律

### 8.1 全屏 RGBA FBO 显存账与 `backdropBlur` 整帧快照教训

#### A. 390×844@DPR3 显存精确算术与 RSCALE 关系

- 【代码实证·算术】390×844 CSS 像素在 **DPR=3**（无降清缩放时物理背板）下：
  - 物理尺寸 `1170 × 2532` 像素 = **2,962,440 像素**；
  - 单张 `RGBA8`（4 字节/像素）纹理：**2,962,440 × 4 = 11,849,760 B ≈ 11.85 MB（十进制 MB）≈ 11.30 MiB** —— 即统一口径所说的 **~11.9 MB/张**（按十进制 1MB=10⁶B 保留一位小数为 11.85→11.9 MB；这里明确写出两种单位换算，避免把 11.30 MiB 和 11.9MB 当矛盾数字）。
- 若目标带 MSAA（`src/gl/renderer.js:3539-3566` `makeGroupTarget` 创建颜色 MSAA renderbuffer + `DEPTH24_STENCIL8` MSAA renderbuffer + 单采样 resolve texture + FBO）：
  - 按 4x MSAA 估算（实际 `msaaSamples` 取设备 `MAX_SAMPLES`，以驱动值为准）：颜色 MSAA `4 × 11.85MB ≈ 47.4MB` + 深度模板 MSAA（DEPTH24_STENCIL8 同样 4 字节/像素 × 4 样本）`≈ 47.4MB` + resolve RGBA8 纹理 `11.85MB` ≈ **单组离屏目标附件约 106.6MB**（非 MSAA 单组也要 resolve 纹理 11.85MB + stencil 非 MSAA `2.97MB` ≈ 14.8MB）。这些是按 4 字节/像素与 4 样本纯算术推导的【估算/推断·基于代码分配结构的算术】，驱动内部 tiling/压缩可能不同，但量级足以说明移动端全屏多 FBO 的显存风险。
- **RSCALE 2x 默认上限的关系（防混淆）**：当前 typora 默认 `maxRenderScale=2`、`maxRenderPixels=2,200,000`（根仓 `docs/ARCHITECTURE-AND-VISION.md:11`；`renderer.js:2289-2291` `PS = Math.min(3, ...)`、`PW=round(width*PS)`、`PH=round(height*PS)`）：在 2x 下 `PW×PH = 780×1688 = 1,316,640` 像素（<2.2M 像素预算），单张 RGBA8 为 `5,266,560 B ≈ 5.27MB`；只有物理倍率达到 3x 且未被像素预算 clamp 时才是上面的 1170×2532 / 11.85MB（~11.9MB）/张。**质量红线不变：不允许为了省显存去降 DPR/RSCALE 让画面发糊**（`docs/WX-PERFORMANCE.md:89` 明确 DPR1 发糊已被用户否决），只能从「减少全屏离屏目标数量、按内容区域分配、单采样离屏、及时释放」省显存。

#### B. 静态段全屏图层池与 `backdropBlur` 整帧快照的历史成本

- **全屏离屏池常驻问题【代码实证】**：`renderer.js:4173-4182` `beginLayer(slot)` 从 `layerPools[slot]` 取（没有就 `makeGroupTarget()` 全尺寸 `PW×PH`）并常驻缓存于 `layerPools` 数组；`renderer.js:3763-3766` `pushLevel` 按嵌套深度 `groupTargets[depth]` 缓存全尺寸目标，只增不减（没有按场景释放低深度目标的逻辑）；`renderer.js:2456-2458` 还有常驻 backdrop 半分辨率乒乓目标 `backdropA`/`backdropB`。小游戏 IR 渲染器**不得沿用「全视口多槽常驻 MSAA layerPools + 每深度 groupTargets」结构**：IR 主路径直接以保留态实例合批画主屏，除明确白名单的局部合成需求外不建全屏 FBO；任何离屏目标按脏区域尺寸桶分配、单采样（或仅主屏 MSAA），设显存硬预算池（建议初始 FBO 显存预算 ≤64MB，【估算/推断】参数在 M3 真机校准），超预算优先 LRU 释放最久未用离屏目标（调完整 `disposeGroupTarget` 同款的 `deleteFramebuffer/deleteRenderbuffer/deleteTexture`，而不是只丢 JS 引用）。

- **`backdropBlur` 整帧快照 130–170ms/帧【真机实测·历史 + 代码实证】**：
  - 出处 `docs/WX-MINIGAME.md:346-352`（2026-12-13 水果忍者实测）：合成层里 backdrop 项被强制每帧直绘，`backdropBlur` 按**整帧**快照+多趟模糊计价（与元素自身大小无关）。水果忍者 HUD **三块常驻 `blur(12px)` → 对局 `paint` 130–170ms/帧**（菜单仅 0.6ms），而同机游戏自身 `update+render` 仅 **0.7ms**；结束页全屏 `blur(5px)` 同样 **~260ms/帧**！
  - `src/gl/renderer.js:2455-2463` 代码注释直接印证了机制：注释记「水果忍者 HUD 三块同半径 backdrop-filter 每帧各做一遍整帧快照+7 趟模糊，实测 ~170ms/帧」，随后才加了同帧去重（`backdropSnapGen`、`backdropCache` 同半径链单条缓存，`:2460-2465`），半分辨率乒乓缓冲为 `width/2`、`height/2`（`:2456-2457`）。
  - **当前 `c8b2f04` 的结构性风险仍在**：① `scene.js` 分段逻辑把含 `blur(` 的 `backdropFilter` item 一律判为 live（`scene.js:4411` `hasBackdrop` 函数、`:4437` 与 `:4453` `isLive` 判定把 `hasBackdrop(item)` 算入 live，使 backdrop 每帧走 `segment.liveItem` 直接 `drawItem` 而不进静态段缓存）；② #254 backdrop 边缘修复（`0425afe`）为修复玻璃右缘采样把模糊 UV 按元素各自世界边框盒 clamp、**绕过共享整屏 blur 缓存按元素各自模糊链计算**（根仓 `docs/ARCHITECTURE-AND-VISION.md:273`）——也就是同帧多个 backdrop 元素又可能各自跑一遍模糊链，且 #254 之后尚未重测切屏/滚动成本。在真机上若每个 backdrop 元素还涉及屏幕输入快照，130–170ms 的灾难随时回归。

- **audit 对 backdrop 的平台规则**：
  - **Web 桌面 M1 门内保留实时 backdrop 预算**：保留 2 个实时 backdrop 时 GL 计数 ≤120、`drawMs` 实时 backdrop 滚动均值 ≤2.2ms（见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §2.3）。
  - **wx 端默认优先预烘/静态玻璃近似，实时 backdrop 白名单极严**：wx IR 编译时对有 `backdrop-filter: blur(...)` 的样式生成**预烘玻璃纹理/渐变等效底纹**作为默认可靠渲染（对应 M1 卡组滚动预烘 backdrop GL ≤45 / `drawMs` ≤1.0ms 路径）；只有明确声明开启实时 backdrop 且通过性能白名单的组件（数量受控、面积小）才走实时采样，且采样源**只取该元素边框盒外扩模糊半径所需的局部区域**（背景来自 IR 已绘制的局部 render target 或缓存层，绝不对整张屏幕上屏缓冲做全屏 `readPixels`/`copyTexImage2D` 全屏快照），模糊核按一次降采样 + 固定少量 ping-pong pass 合并绘制，同帧同参数结果缓存复用。任何 wx 实时 backdrop 未达到当次设定帧耗时门前**自动回退预烘玻璃**并在报告标注为「预烘玻璃近似」（不冒充实时毛玻璃与 Chrome 逐像素一致，像素差按 `vsChrome` 门如实判定是否可接受）。

### 8.2 证据分层铁律（四层不可僭越）

严格沿用根仓 `.team/README.md:95-99` 与根仓 `docs/ARCHITECTURE-AND-VISION.md:17` 的分层定义，并结合 `c8b2f04` 代码事实写明每一层**能证明什么、不能证明什么**：

| 层级（从低到高） | 运行载体与本地入口 | 能证明的结论 | **不能证明、严禁冒称的结论** |
|---|---|---|---|
| **L1 浏览器 mock**（最低层） | 桌面官方 Chrome 中加载 `build-wx.mjs` 产物，`wx` 对象是 JS mock（`node tools/wx-smoke.mjs <game>`，代码在 `tools/wx-smoke.mjs:45-100`） | ① 小游戏入口 `wx-entry.js` 在 shim 安装后语法/基本流程可跑；② IR/运行时包代码在浏览器 API 支撑下自洽、无立即抛错；③ 字形全图上传开关位（`:237`）等编译开关存在 | **不能证明任何微信运行时特性**：mock 的 `createCanvas` 是浏览器 canvas（WebGL2 恒可用，`:59,234,253`）、`createImage` 是浏览器 `new Image()`（`:91`，支持任意相对 HTTP 路径、SVG、WebP，无 `RET_NOT_EXISTS`）、`getFileSystemManager().readFileSync` 用**同步 XHR 读 HTTP 服务**（`:63-81`，能读 `.js` 且无 `permission denied`）、`getSystemInfoSync` 写死 `pixelRatio:1, platform:'devtools', benchmarkLevel:30`（`:61`）、无 `WXWebAssembly`（走 `boot.js` 字节 fallback 分支）。更具体：mock 里 `loadFont`/`getTextLineHeight`/`WXWebAssembly` 根本不存在于 mock `window.wx`（`:58-99` 全文未定义）——所以即使 typora 接入了 `wx.loadFont`，**在 `tools/wx-smoke.mjs` 的 mock 下也会因 `wx.loadFont` undefined 走到兼容分支或报错**！audit 若写自有 mock 测逻辑单测，只能标「mock 单测通过」 |
| **L2 插件 H5 近似预览** | MiniMax/开发者工具的 `wechat-preview` 插件编译的本地 H5 预览（`preview_open_project` 等，根仓 `.team/README.md:90-91`） | 快速看页面结构、初步报错日志、粗看布局能否出来 | 插件把项目近似编译成 H5 跑，**不是微信官方 JSVM/WebGL 运行时**；不能宣称微信运行时通过、不能测 JSVM 禁 `eval`、不能测真机 GL 纹理上传/行高 |
| **L3 微信开发者工具模拟器** | 本机微信开发者工具（`wechatide` CLI，固定参数 `-c dsh`、`--skill-version 0.4.2`，根仓 `HANDOVER-2026-12-24/06:91-110`）加载真实 `minigame-1` 或独立构建目录 | 官方模拟器环境（NW.js + JSVM 子上下文，基础库如 3.18.1）下的分包加载、JSVM 语法/模块兼容（禁 `Function`/`eval` 在模拟器 JSVM 下的表现注意 NW 差异，见下）、`RET_NOT_EXISTS`、字体 `loadFont` 是否执行、主路径截图与 console error 过滤 | ① **模拟器 ≠ 真机 JSVM**：模拟器 NW 环境自带 `TextEncoder`、`Path2D`、`Promise` 原生微任务、部分浏览器全局（`docs/WX-MINIGAME.md:150-151` 明确记录 `TextEncoder` 在模拟器/浏览器都有、真机 JSVM 才缺失；`Path2D` 同见 `wx-globals.js:374`）；② **模拟器 WebGL2/GL 驱动行为 ≠ 真机 GLES 驱动**：`UNPACK_SKIP_PIXELS` 在模拟器正常而真机被忽略（`wx-entry.js:19`「桌面模拟器正常、真机必现」），`ELEMENT_ARRAY_BUFFER` 在模拟器读回非空而真机读 null（`WX-DIRECT-ICON-ISSUE.md:50`），WebGL1 缺失场景模拟器也是 WebGL2；③ 模拟器自动化点击时间戳/性能数字抖动大（`docs/WX-PERFORMANCE.md:43,106-111` 模拟器切屏 frameMs 616ms、layoutMs 29–66ms 受宿主抖动影响，不可直接当真机性能结论） |
| **L4 真机用户亲验**（最高层） | 用户自己的手机微信「预览 / 真机调试」扫码运行（微信客户端版本、基础库版本、设备型号、iOS 或 Android、是否高性能模式全部记录） | 在该台已验设备 + 该微信版本 + 该基础库组合下，用户实际操作确认的渲染正确性、图标/文字/行高/点击/飞行表现与帧率日志 | ① 一台 Android 真机通过**不等于** iOS 真机通过（iOS JavaScriptCore Promise 微任务差异、iOS WebGL2 实例化官方已知 bug、iOS `WXWebAssembly.Global` 差异）；② 真机预览/体验版通过**不等于**已提审发布版通过（上传代码包压缩混淆/分包后台编译可能改变行为）；③ 单台旗舰机流畅**不等于**低端机/微信旧版流畅；④ 自动化 `automation_evaluate` / `automation_viewport_action` 连上后多数仍指向模拟器或探针 realm（`docs/WX-MINIGAME.md:202` 实测「自动化探针 realm ≠ 游戏 realm」：`WXWebAssembly` 在探针 realm 是 undefined 而游戏 realm 有；`docs/WX-PERFORMANCE.md:49` 实证自动化 remote 通道仍指向模拟器返回 devtools 机型）——**真机结论只能认游戏内日志输出与用户亲眼确认画面，不能认模拟器自动化探针返回值冒充** |

**汇报格式硬规定**：任何涉及微信的结论必须带 `[证据层级: L1-mock | L2-H5插件 | L3-模拟器 | L4-真机]` 前缀标签，并附：构建 SHA、基础库版本、微信客户端版本（L4）、设备型号与 OS 版本（L4）、截图/日志路径、console error 过滤串及结果、未验证项清单。违反分层把 L1/L3 写成「微信真机可用/流畅」的文档，评审一律打回（merge gate / QA 拒绝）。

> **2026-12-26 用户修订注记（正式验收环境与标签）**：正式验收环境改为**微信小游戏平台**——**L4 真机性能为准**（`[L4-真机]`），**L3 微信开发者工具模拟器**作功能/行为佐证且**模拟器数字不作性能门**（`[L3-模拟器]`）；保留 **L1 静态 / L3 / L4** 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签。本机 Windows Chrome 159 + AMD D3D11 改为**开发期参考/先行预检环境**，不再作最终正式门环境。本节四层表与汇报格式硬规定继续有效、历史口径不回改；性能门口径详见 §8.3.1 与 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §2.4.3、[DECISIONS.md](DECISIONS.md) ADR-025。

### 8.3 面向 audit M3 的微信平台必验清单（真机与模拟器操作项）

以下事项均为【未证实待验】，必须在对应层级实测闭环（本阶段不启动任何微信工具或浏览器）：

1. **包体与分包（构建脚本静态层 → L3 模拟器确认加载）**：audit 包体检查器对 9 款分包（排除规则与 `switch-lab` 工具页处理保持一致说明）跑 fail 级检查全过；主包实测字节落盘；分包 `game.js` `require("../../shared/...")` 在模拟器解析正常；开发者工具「预览 8M」不勾。
2. **JSVM 兼容性（L3 初筛 → L4 真机定论）**：游戏内日志确认 `Function`/`eval` 未被调用；`TextEncoder`/`TextDecoder`/`Path2D` 缺失时 IR 解码器与绘制路径零依赖这些原生全局（IR 用 `Uint16Array` UTF-16 码元表与纯 ArrayBuffer 视图直接读取，且全程不在 JS 主线程 `inflate`，详见 §3.4）；`Proxy` 在 IR 热路径为 0 使用；iOS 15 及以下真机（如有条件）或模拟环境验证 Promise 宏任务化不会打乱 IR 挂载/字体加载/分包切换顺序。
3. **wasm（L3 + L4）**：`.wasm.br` 在目标基础库经 `WXWebAssembly.instantiate("layout_kernel.wasm.br", ...)` 成功实例化；确认 `boot.js` 传入路径无 `?v=` 查询串、无前导 `./` 或 `/` 问题；不请求 http 远程 wasm、不发 `warm-manifest` 请求（`HANDOVER-2026-12-24/06:109` 的错误过滤串已含 `warm-manifest` 与 `RET_NOT_EXISTS`，audit 沿用并加 `loadFont`/`WXWebAssembly`/`only support file type`）。**2026-12-26 修订**：最终目标下主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏共享同一 JSVM 与同一内核实例，**不得每分包重复打包/实例化 wasm**；boot 阶段允许引擎级零模板内核编译预热（只触发 kernel 函数 Liftoff 编译、不接触任何模板/IR/被测数据），耗时单列 `bootPrewarmMs` 分项且不计入冷挂载门（见 §8.3.1）。
4. **WebGL 版本矩阵与实例化（L3 + L4，分 GL2 与强制 GL1 两臂）**：GL2 设备确认 iOS 单批实例数限批（起始 ≤32）无闪烁/消失；GL1（含模拟器强制 `__typoraForceWebGL1=true` + 真机 WebGL1 设备）确认 CPU 展开合批 draw call 数达标、画面与 GL2 版像素/盒对拍合格；GL 构造名补丁在真机 `gl.constructor.name`、`instanceof` 两口径同时正确；shared three 上下文直绘图标与深度顺序与单独 three 一致（重点回归 `ELEMENT_ARRAY_BUFFER` 非 null 恢复与 WebGL1 完整顶点属性快照恢复）。
5. **纹理上传与图片（L4 必验，模拟器测不出 SKIP 忽略）**：真机字形图集连续条带 `texSubImage2D` 局部更新后左上角标志像素与偏移目标字形像素同时正确（无串字/糊字/整图重传尖峰）；`wx.createImage` 分包路径/SVG base64 无 `RET_NOT_EXISTS`；无 WebP 资源混入包内；图片晚到只更新局部纹理槽（`tierCounts`/`slotPatchTexture` 与全屏重烘计数证明无关段零重烘）。
6. **字体与文本（L3 + L4 双对 Chrome 基准）**：`wx.loadFont` 真实返回非 null family 且画布渲染确为该字体（用子集字形像素特征验证，不只看返回值）；自定义字体 ready 后 `fontEpoch` 递增、受影响文本槽缓存精确失效；无 `fontBoundingBoxAscent` 时行高/ascent 不随文案内容跳动（同一字号切换「gy」「圣水」「123」测行高盒高，变化 = 0）；`tabular-nums`/定宽数字槽连续跳动时槽宽变化 = 0；行高与离线 Chrome DOM 对拍（盒 ≤0.5px 为 IR 目标；在 CJK 回退字体兜底场景如实记录实测行高差并与 §7.4 的 6px 基线对照说明改善）；DOM 探针调用计数在 wx 全程 = 0（无 55–65ms/次的整树 flush）；记录 `wx.getTextLineHeight` 真机单次耗时实测值与返回值，作为后续是否扩大校准使用的依据。

#### 8.3.1 2026-12-26 用户修订：最终目标（微信小游戏合集）与性能门要求

> 用户于 2026-12-26 明确最终产品面向微信小游戏平台，并确认 Liftoff 惰性编译等内核首次编译属引擎级 boot 成本、不同界面/分包游戏共用这一次耗时，应扣除后看冷挂载是否 <20ms。本条是 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §2.4.3 在微信平台约束文档中的对齐注记（单一事实源在 `06` §2.4.3 与 [DECISIONS.md](DECISIONS.md) ADR-025）；**以下均为口径要求，当前 wx 侧【未证实待验】，数值硬门不放宽**：

1. **最终目标 = 微信小游戏合集**：主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏**共享同一 JSVM 与同一内核实例**，**不得每分包重复打包/实例化 wasm**（模块缓存与分包生命周期约束见 §3.2–§3.3）。
2. **允许 boot 阶段引擎级、零模板数据的内核编译预热**：只触发 kernel 函数的 **Liftoff 编译**，不接触任何模板、IR 或被测数据；耗时单列 **`bootPrewarmMs`** 分项（至少拆分 **wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载**），**不计入**每款游戏的冷挂载 ≤20ms 门，但必须与冷挂载读数并列披露。M259 关于 inert/placeholder 预热禁止仅对「模板/被测数据相关」调用维持，引擎级零模板内核编译预热按新裁决允许。
3. **模板/组件级预热仍一律禁止**：`mountTree`、真实模板的 `audit_step` 工作、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas、模板布局/绘制/字形/纹理预热**都在门内**。
4. **冷挂载门计时与统计量**：boot 预热完成后**每款分包游戏首次挂载**的保守 **`max(frameMs, syncMs)` ≤20ms**；**若某游戏首次触发尚未编译的 kernel 函数，其增量编译计入该次挂载并披露**。
5. **正式验收环境 = 微信小游戏平台**：**L4 真机性能为准**（`[L4-真机]`），**L3 微信开发者工具模拟器**作功能/行为佐证且**模拟器数字不作性能门**（`[L3-模拟器]`）；保留 L1 静态 / L3 / L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签（§8.2 分层铁律继续有效）。本机 Windows Chrome 159 + AMD D3D11 改为**开发期参考 / 先行预检环境**，不再作最终正式门环境；历史报告口径不回改，只追加修订注记。

---

## 9. 纯数据 AIR1 落地与当前 wx 工程边界（2026-12-24）

### 9.1 `src/ir/` 纯数据层已落地与无 `TextEncoder`/`eval` 实测边界

- **已合入代码【代码实证】**：`audit/src/ir/`（M14）已合入 4 个模块：`bytes.mjs`（`ByteReader`/`ByteWriter`/`readU32`/`writeF32` 等纯字节读写、`encodeUtf8`/`decodeUtf8`/`encodeUtf16Units`/`decodeUtf16Units`/`encodeVarint5`/`decodeVarint5`）、`container.mjs`（AIR1 容器：`MAGIC='AIR1'`、`FORMAT_VERSION=1`、`FIXED_HEADER_SIZE=28`、`DIRECTORY_ENTRY_SIZE=20`、`buildContainer`/`openContainer`/`IrContainer` 零拷贝 `viewF32`/`viewU32`/`viewI32`/`viewU16`/`viewU8` 视图，以及 `buildStringsSection`/`encodeStringPool`/`decodeStringPool`/`readStringPoolFromContainer`/`getString` UTF-16 码元字符串池）、`slots.mjs`（`applySlotOps`/`mergeDirtyRanges`/`cloneInstanceBlock`，`SLOT_OPCODES` 1..5、`PATCH_VALUE_TYPES` = `{F32:1, U32:2, I32:3, U16:4, U8:5, I16:6}`）与 `lk2-patch.mjs`（`patchNodeIds` 5B varint NodeId 槽原位补丁、`patchFrameAndViewport`、LK2 头/typed-style 校验）。`audit/test/ir/` 单测 **32/32 通过**（本次刷新在 Node 只读复跑 `node --test test/ir/*.test.mjs` 核实通过）。
- **纯数据环境兼容性证据【代码实证 + Node 实测】**：
  - `test/ir/guards.test.mjs` 有专门的静态守卫测试，逐个扫描 `src/ir/*.mjs` 断言源码不包含 `eval(`、`new Function`、`TextEncoder`、`TextDecoder`（本次 grep 复核亦 0 命中）。
  - 字符串处理不依赖宿主文本编解码器：`bytes.mjs` 的 UTF-8 编解码用 `charCodeAt` 位运算与分块 `String.fromCharCode.apply` 纯 JS 实现；AIR1 字符串池直接存 **UTF-16 `u16` 码元数组**（`Uint16Array` 视图），按码元偏移切片，无需 UTF-8 往返，天然规避真机 JSVM 缺失 `TextEncoder` 导致 `boot.js` 黑屏的历史坑（见 §3.4）。
  - 容器与槽位读写只操作 `ArrayBuffer`/`Uint8Array`/TypedArray 零拷贝视图与纯 JS 数值/字符串，不依赖 DOM、`window`/`document`、`Proxy`、`Path2D`、`fetch` 或 `WebAssembly` 实例化；AIR1 数据按规范原样（未 gzip）读取，也不需要在 JS 主线程 `inflate`（§3.4）。
  - **证据边界（防越级）**：上述结论证明 `src/ir/` 具备在**无 `TextEncoder`/禁 `eval` 的纯数据 JS 环境**运行的代码与单测条件（当前实测载体为 Node + 静态源码守卫）。它**不等于** `audit` IR 已在微信开发者工具模拟器（L3）或真机 JSVM（L4）运行通过，甚至**尚未接入 L1 浏览器 `wx` mock 构建**；按 §8.2 分层铁律，当前 `audit` 独立 IR 在微信侧**没有任何 L1–L4 通过标签可标**。

### 9.2 AIR1 编译器与 loader 已统一的格式契约（冻结区段 + 补充/扩展区段）

截至早期 MS1 核对时点（`tower-base-20261224 = 58613f0`；现收口基点已推进至 `142a554`，M71/M73 亦已合入），离线 AIR1 编译器 **M37（`tools/compiler/`，已合入主干，merge `ac4458a`）** 与运行时 loader **M27（`src/ir-loader/`，已合入主干，merge `0e855d9`）** 的实现**均已合入同一主干树**，两边的**区段编号、步长与字段契约已统一**并经 45/45 模板装载互测通过，统一口径如下（跨文档总索引见 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md) §8.4 与 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)）：

> **实现合并状态声明（已更新）**：M27 与 M37 的实现代码**均已合入 `tower-base-20261224`**，同树 4 个 `.air1` 包 45/45 模板经 `openTemplatePackage` 装载 0 抛错。边界仍需如实说明：M37 初始 `reports/compiled-ir` 产物的槽偏移仍是 `synthetic-layout-v1` 合成占位、`SEC_DRAW_PLAN` 与 `statePatch` 为 0 记录（真实字段映射与状态补丁由后续已合入的 M49 `src/field-mapper`、M50 `tools/state-baker` 等分别提供）；`0x0011`–`0x0013` LK2 预烘段由已合入的 `tools/lk2-baker`（M51 批次）自研 `decodeLk2Sections` 解码，M27 loader 对这些段按未知扩展宽容忽略。`templateId` 字段的具体运行时语义以主干 M27 `load-template.mjs` 源码注释为准。

1. **冻结区段（严格对齐 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md) §8.4）**：

| `sectionType` | 常量名 | `elementStride`（字节）与视图 | 记录 / 内容约定 |
|---|---|---|---|
| `0x0001` | `SEC_ENV_BIND` | **32**（8×u32，`viewU32`/`viewF32`） | 环境绑定记录（DPR/`renderScale`/视口/`rootFontPx`/字体基线等，字段细节见 02 §8.5） |
| `0x0002` | `SEC_STRINGS` | **0**（`viewU8` + 池解码） | UTF-16 码元字符串池：必须用 `src/ir/container.mjs` 的 `buildStringsSection` 构建、`decodeStringPool`/`readStringPoolFromContainer`/`getString` 解码，不得按定长 stride 表读 |
| `0x0003` | `SEC_TEMPLATES` | **32**（8×u32，`viewU32`） | 模板目录项（`[templateSourceStrIdx, variantKeyStrIdx, variantOfTemplateId, nodeCount, firstNodeIndex, slotCount, firstSlotIndex, flags]`） |
| `0x0004` | `SEC_NODES` | **32**（8×u32，`viewU32`） | 模板内逻辑节点骨架扁平表（字段见 02 §8.4） |
| `0x0005` | `SEC_SLOTS` | **32**（8×u32，`viewU32`） | 槽位描述记录（`slotKind` 1..7、`slotFlags` bit0 `INTRINSIC_WIDTH_ISOLATION` 等见 02 §8.4） |
| `0x0006` | `SEC_DRAW_PLAN` | **16**（4×u32，`viewU32`） | 按 `localOrder` 离线排好序的原语发射计划项 |
| `0x0007` | `SEC_STATE_PATCH_DIR` | **16**（4×u32，`viewU32`） | `statePatch` 目录：`[entryByteOffsetInPatchOps, entryCount, dirtyClassMask, flagsAndTransitionSpec]` |
| `0x0008` | `SEC_STATE_PATCH_OPS` | **16**（16B 定长 entry，`viewU8`/`viewU32`） | entry 布局：`@0` u32 `slotByteOffsetInPool`、`@4` u32 `valueType`（**1..6**，对应 `PATCH_VALUE_TYPES`：1=F32、2=U32、3=I32、4=U16、5=U8、6=I16）、`@8` **8B 内联值**（`@12` 保留 0）。值内联在 entry 内，`0x0009 SEC_STATE_PATCH_VALUES` v1 预留不产出 |
| `0x000F` | `SEC_STYLE_POOL_F32` | **4**（`viewF32`） | 模板默认 f32 初值池（实例化按模板区间 `TypedArray.set` 拷入实例块） |
| `0x0010` | `SEC_STYLE_POOL_U32` | **4**（`viewU32`） | 模板默认 u32 初值池 |

> 注：`0x000A`–`0x000E`（变量扇出索引、属性映射、媒体变体表）与 `0x0011`–`0x0013`（LK2 预编码模板段）在 02 §8.4 中的既有编号与定义不变；上表列出的是本次 M27/M37 契约明确冻结对齐的核心区段子集。

2. **补充默认样式池区段（契约统一补充，stride 与视图固定）**：

| `sectionType` | 常量名 | `elementStride` 与视图 | 用途 |
|---|---|---|---|
| `0x0014` | `SEC_STYLE_POOL_U16` | **2**（`viewU16`） | u16 类型默认初值池（供 `targetTypeEnum=4` / `valueType=4(U16)` 槽位寻址） |
| `0x0015` | `SEC_STYLE_POOL_U8` | **1**（`viewU8`） | u8 类型默认初值池（供 `targetTypeEnum=5` / `valueType=5(U8)` 槽位寻址） |

3. **loader 扩展区段（`0x0020`–`0x0022`，全部定长 u32 记录，1:1 同序对齐）**：

| `sectionType` | 常量名 | stride / 字段布局 | 对齐与字段语义约束 |
|---|---|---|---|
| `0x0020` | `SEC_TEMPLATE_EXT` | **48B = 12×u32**：`[templateKeyU32, templateId, statePatchStart, statePatchCount, f32ByteOffset, f32ByteLength, u32ByteOffset, u32ByteLength, u16ByteOffset, u16ByteLength, u8ByteOffset, u8ByteLength]` | 与 `SEC_TEMPLATES` **1:1 同序**（条数相等、同下标对应同一模板）。8 个 `ByteOffset`/`ByteLength` 全部**相对各自对应的 `SEC_STYLE_POOL_*`（F32 / U32 / U16 / U8）区段字节起点**（不是文件绝对偏移，也不是跨池拼接偏移）；读取前须校验 `[offset, offset+length)` 不超出对应池的 `byteLength` 且按视图元素宽度对齐。`templateKeyU32` 为模板键 u32 标识；`templateId` 字段具体语义以 loader `load-template.mjs` 源码注释为准（M27 `format.mjs`/`load-template.mjs` 中作为 u32 模板标识原样读入 `templatesMeta` 并随模板描述透出；M37 编译器在未显式指定数值 `raw.templateId` 时默认填 `templateSourceStrIdx`）；`statePatchStart` 是 **`SEC_STATE_PATCH_DIR` 的目录项记录下标起点（不是字节偏移）**、`statePatchCount` 是该模板连续占用的 `SEC_STATE_PATCH_DIR` 目录项条数（满足 `statePatchStart + statePatchCount ≤ SEC_STATE_PATCH_DIR.elementCount`；每个目录项第 0 字段才是指向 `SEC_STATE_PATCH_OPS` 的字节偏移） |
| `0x0021` | `SEC_SLOT_META_EXT` | **20B = 5×u32**：`[nameStrIdx, targetTypeEnum, extFlags, minBits, maxBits]` | 与 `SEC_SLOTS` **1:1 同序**。`nameStrIdx` 指向 `SEC_STRINGS` 字符串索引；`targetTypeEnum` 取值 **1=f32、2=u32、4=u16、5=u8**（数值取自 `PATCH_VALUE_TYPES` 的对应子集：`SLOT_TARGET_TYPE = { f32:1, u32:2, u16:4, u8:5 }`；**只取这四项**，不包含 `I32=3`/`I16=6`，因为默认样式池只有 F32/U32/U16/U8 四个 TypedArray 池）；`extFlags` **bit0 = `HAS_MIN`（0x01）、bit1 = `HAS_MAX`（0x02）**（只允许这两个位，其它位非 0 loader 抛错），仅当对应位为 1 时 `minBits`/`maxBits` 才生效；`minBits`/`maxBits` **统一按 IEEE754 小端 f32 位型（`float32ToBits`/`bitsToFloat`）编码与解码**（与 `targetTypeEnum` 无关，即使 `targetTypeEnum` 是 u8/u16，min/max 也是以 f32 浮点数值形式给出的槽位数值上下限，整数范围由使用方/编译器保证落在目标类型可表示范围内）；对应标志位为 0 时 `min`/`max` 返回 `null`、对应 `*Bits` 字段编译器写 0 且 loader 忽略；解码结果若是 `NaN` 抛错，两者同时非 null 时要求 `min <= max` |
| `0x0022` | `SEC_STATE_META_EXT` | **8B = 2×u32**：`[stateId, reserved]` | 与 `SEC_STATE_PATCH_DIR` **1:1 同序**；`stateId` 为该状态补丁项的稳定状态标识，`reserved` **必须写 0**（读取方校验保留位或忽略但编译器固定产 0） |

4. **loader 校验与宽容边界（契约硬规则）**：
   - **对不认识的扩展/未来区段宽容忽略**：遇到不在已识别清单内的 `sectionType`，loader 跳过该区段继续加载其余已知区段（向前兼容），不得仅因未知 `sectionType` 拒载整包。
   - **对识别的区段严格校验**：凡属于已识别区段（上述冻结区段、`0x0014`/`0x0015` 补充池、`0x0020`–`0x0022` 扩展段，以及 02 §8.4 已启用段），必须严格校验：① 目录项 `byteOffset`/`byteLength` 与 `headerSize`、容器总 `byteLength` 不越界且 4 字节对齐（字符串池 `byteLength` 允许 2 倍数按 `viewU8` 处理）；② `elementStride` 等于规定值（`SEC_STRINGS` 为 0），`byteLength` 与 `elementStride`/`elementCount` 自洽；③ 声明 1:1 同序的表（`SEC_TEMPLATE_EXT`↔`SEC_TEMPLATES`、`SEC_SLOT_META_EXT`↔`SEC_SLOTS`、`SEC_STATE_META_EXT`↔`SEC_STATE_PATCH_DIR`）`elementCount` 必须相等；④ 扩展记录内引用的池字节区间、字符串池索引（`< stringCount`）、statePatch 区间不越界；⑤ 头部 `schemaHash`/`engineHash` 由上层 loader 显式与运行时预期常量比对（注意 M14 `openContainer` 只把哈希读出到 `IrContainer` 属性，**不自动比对**，见 02 §8.4），不匹配时按回退策略拒用 IR 包而不是带病解释。

### 9.3 当前 wx 工程边界：尚未接入 `build-wx` 链路与分包 fail 级体积门

> **核心事实（MS1 核对更新，必须原样传达，严禁写成已接入）**：当前 `audit` 独立引擎代码（`src/` 下已合入的 26 个模块目录，含 M27 `src/ir-loader`、M35 `prototypes/mountir` 原型，以及自有 Rust crate `crates/audit-font-shaper`（已合入，wasm 105,858 B）与 `crates/audit-layout-kernel`（M71，已合入主干 merge `142a554`，wasm **677,514 B**））**尚未接入 `build-wx` 打包链路与分包 fail 级体积门**。有利事实是：自有布局与字体 wasm 均为 **0 import** 的纯计算 wasm（字体 105,858 B、布局 677,514 B，合计 **783,372 B ≈ 765.0 KiB** 未压缩），JS 加载器（`loadFontShaper` 与 `createAuditKernelSession`）在浏览器/Node 层支持 `Uint8Array`/`ArrayBuffer` 经 `WebAssembly.instantiate` 实例化——但在微信小游戏真机/模拟器侧仍必须遵守下文 `WXWebAssembly.instantiate` 只接受代码包内 `.wasm`/`.wasm.br` 文件路径字符串、禁直接字节 instantiate 的平台规则（可在构建期把 `.wasm` 以包路径交给 `WXWebAssembly.instantiate`，数组字节 instantiate 仅作平台支持时的兜底，须真机验证）。

- **现有 wx 打包工具在 typora 仓、只面向 typora 运行时【代码实证】**：
  - `tools/build-wx.mjs`（typora 仓）打包的是 typora 自己的 Web 适配产物（`--out` 指向 typora 构建的 `site/typora/<game>`），用 esbuild 把 typora 入口/`wx-entry.js`/`startWxGame`、compat/runtime 包与 `layout_kernel.wasm(.br)`、three、游戏原脚本静态内联成 `runGame(scope)` 等（`build-wx.mjs:156,158,208,230,284,425`）。它的输入与启动链路**完全是 typora 运行时**，不认识 `audit` 的 AIR1 容器、`src/ir/` 或 `src/runtime/`，也不会替 `audit` 生成 IR 挂载入口。
  - `tools/build-collection.mjs` 同样面向 typora 合集（`shared/typora.js`、`games/<id>/` 分包 `require("../../shared/typora.js")`），且其包体检查存在 §2.2 已审计的两大缺陷：`mainBytes`（`:638`）漏算主包根配置和 `shared/` 其它文件，超 4MB/30MB 时（`:648-649`）**只 `console.warn`、退出码仍为 0**。
  - `tools/wx-smoke.mjs` 是 typora wx 产物的浏览器 mock 冒烟门（且 mock 只有 WebGL2、有原生 `TextEncoder`/`Image`，见 §8.2），同样**不是 `audit` IR 的 wx 门**。
- **audit 仓当前工具目录实况【代码实证】**：`audit/tools/` 下当前只有 `m0/`、`m0b/`、`m1/` 三个目录；`audit/package.json` 的 `scripts` 只有 `"test": "node --test"` 与 `"m0:template-scan": "node tools/m0/analyze.mjs"`（零 dependencies/devDependencies）。仓内**没有** `audit` 自己的 wx 构建脚本、`wx-entry`、AIR1 分包打包器、fail 级包体检查器或 wx 冒烟脚本。因此任何文档、汇报或看板都不得出现「audit 已打 wx 包」「audit wx-smoke 已通过」「audit 主包体积已达标」之类表述。

### 9.4 后续接 wx 的独立任务要求（准入条件与硬门）

把 `audit` 独立 IR 引擎接入微信小游戏必须作为**后续独立工程任务**立项执行（属于 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) M3 的前置建设；所需的 M27 loader、M37 编译器与 M35 `mountIR` 原型基础均已合入主干，但 wx 打包链路尚未接入），不能顺手改一下 typora 的 `build-wx.mjs` 参数就宣称接通。该独立任务的最低交付与硬门要求：

1. **audit 自有 wx 构建与打包链路**（代码放 `audit/tools/` 或 `audit/src/platform/wx/`，不改 `typora-wt-audit` 与 `games/*` 源码）：
   - 静态内联游戏启动代码（遵守 JSVM 禁 `eval`/`new Function`、包内 `.js` 不可 FS 读取的约束，见 §3.1），用 esbuild 编译到 `es2018`（消除 `?.`/`??` 触发开发者工具 ES5/SWC 校验报错，见 §2.3）。
   - AIR1 二进制以 `.bin`（或非 `.js` 且真机验证 `wx.getFileSystemManager().readFileSync` 可读）扩展名原样入各游戏**分包**（不 `.gz`、不在热路径 `inflate`/`JSON.parse`，见 §3.4）；主包只放共享 IR runtime 启动器、必要的共享 wasm（若仍依赖 `layout_kernel.wasm.br`，走 `WXWebAssembly.instantiate` 包路径字符串，路径**绝不带 `?v=` 查询串**、无前导 `./`/`/`，见 §4）与分包引导代码。**2026-12-26 修订（`06` §2.4.3 / ADR-025）**：最终目标为主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包游戏共享同一 JSVM 与同一内核实例，**不得每分包重复打包/实例化 wasm**；boot 阶段允许引擎级零模板数据的内核编译预热，耗时单列 `bootPrewarmMs` 分项且不计入每款分包游戏首次挂载的保守 `max(frameMs, syncMs)` ≤20ms 门。
   - 复用或重写 wx 平台 shim 时落实 §5.2 构造名补丁、§6.3 所有 `wx.createImage` 入口统一过 `resolveLocalImageSrc`（修 `platform/wx.js:242` 旁路）、禁 WebP、SVG 走 `;base64,`、§7 离线 advance/行高表与 `wx.loadFont` 真加载器、`bootToken` 代次守卫与 GL 资源账本（§3.3）。
2. **分包体积检查必须是 fail 级、绝不能是 warn**（实现独立于 typora `build-collection.mjs` 的 audit 自有检查器，规则即 §2.1–§2.2 的强制落地）：
   - 直接扫描最终构建产物目录的全部文件（解析产物 `game.json` 的 `subpackages` 与各 `root`/`independent`），按「不在任何分包 `root` 下的全部文件」精确计算主包真实字节（修掉 `:638` 只加 4 个文件 + `lobby/` 的漏算），同时计算每个分包与总和字节并输出 Top-20 最大文件清单。
   - **硬 fail（超限立即 `process.exitCode = 1`、非零退出，先完整打印报告再退出，绝不 `process.exit` 提前丢报告）**：主包 **>4MiB**（自检警戒线 ≤3.8MiB 同步告警/提示余量）、主包+分包总和 **>30MiB**、独立分包 **>4MiB** 均为 fail 级硬门；普通分包官方不限大小、本仓也不设单包上限（ADR-029 已移除旧 4 MiB 工程预算，仅计入 30 MiB 总包硬限）。开发者工具「预览时主包/分包上限调为 8M」必须保持不勾（§2.2）。
   - 构建脚本与体积检查器纳入 `audit` 自己的 `package.json` 脚本与 CI/验收命令，退出码非 0 即判任务失败；不允许「构建成功退出码 0 + 日志里一行 warn」交付。
3. **证据分层验收（对齐 §8.2、§8.3 与 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §8 M3 行）**：
   - 先做纯 Node 容器 round-trip（编译器 M37 产物 → loader M27 读取）与纯数据环境缺 `TextEncoder`/`TextDecoder` 模拟测试（临时屏蔽全局后跑 `src/ir/` 与 loader），再做 audit 自有 L1 浏览器 mock 冒烟（明确只标 `[证据层级: L1-mock]`），随后进 L3 微信开发者工具模拟器验分包加载、`WXWebAssembly`、`wx.loadFont`、纹理与强制 WebGL1 CPU 展开，最后交 **L4 用户真机亲验**。每一层只写该层已发生的结论，未验层一律标【未证实待验】。**2026-12-26 修订（`06` §2.4.3 / ADR-025）**：正式验收环境以微信小游戏平台为准——**L4 真机性能为准**，L3 模拟器作功能/行为佐证且**模拟器数字不作性能门**；保留 L1 静态/L3/L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签，本机 Windows Chrome 159 + AMD D3D11 仅作开发期参考/先行预检环境。

---

## 10. 快速查阅：平台红线一句话清单

- **最终目标与性能门（2026-12-26 修订）**：最终产品为**微信小游戏合集**——主包一份 audit 引擎与内核 wasm（`audit_layout_kernel.wasm` / `audit_font_shaper.wasm`），各分包共享同一 JSVM 与同一内核实例，不得每分包重复打包/实例化 wasm；boot 阶段允许**引擎级、零模板数据的内核编译预热**（仅触发 kernel 函数 Liftoff 编译、不接触模板/IR/被测数据；耗时单列 `bootPrewarmMs` 分项：wasm compile/instantiate、内核编译预热、FontShaper/字体、WebGL/shader、模块加载，不计入冷挂载门）；模板/组件级预热（`mountTree`、真实模板的 `audit_step` 工作、style/text 编码、`drawPlan` 构建、池预分配、glyph atlas、模板布局/绘制/字形/纹理预热）仍一律禁止、都在门内；boot 预热完成后每款分包游戏首次挂载的保守 `max(frameMs, syncMs)` ≤20ms（首次触发未编译 kernel 函数的增量编译计入该次挂载并披露）；正式验收环境为微信小游戏平台（L4 真机性能为准、L3 模拟器仅作功能/行为佐证且模拟器数字不作性能门；保留 L1 静态/L3/L4 分层证据与 `[L3-模拟器]`/`[L4-真机]` 标签），本机 Windows Chrome 159 + AMD D3D11 仅作开发期参考/先行预检环境（详见 06 §2.4.3、DECISIONS ADR-025）。
- **包体**：主包 ≤4MB、总包 ≤30MB、独立分包 ≤4MB 是官方硬限，必须 fail 退出码；普通分包官方不限大小、本仓不设单包上限（ADR-029 已移除旧 4 MiB 工程预算，仅计入总包 30MB 硬限）；主包字节按「排除分包目录后的全部文件」算，不学 `build-collection.mjs:638` 漏算根文件、不学 `:648-649` 只 `warn`。主包 ~1.17MB（1,169,575 B）是特定历史压缩基线，现测值每次重算。
- **代码执行**：JSVM 禁 `eval`/`new Function`，包内 `.js` FS 读 `permission denied`——一切代码构建期静态内联，IR 解析不拼 JS 函数。
- **AIR1 纯数据与 wx 工程边界（MS1 更新）**：`src/ir/` 已实测无 `TextEncoder`/`TextDecoder`/`eval`/`new Function` 依赖（UTF-16 码元池 + TypedArray 零拷贝），`src/` 26 个模块目录 `.mjs` 实测 **0 个 `node:` 导入**；编译器（M37）与 loader（M27）**均已合入主干**、区段契约已统一（冻结区段 + 补充池 `0x0014`/`0x0015` + 扩展 `0x0020`–`0x0022`）并互测通过；**`audit` 独立引擎尚未接入 `build-wx` 链路与分包 fail 级体积门**（typo 的 `build-wx.mjs` 只面向 typora 运行时），后续接 wx 须立独立任务，体积门超限必须 `exitCode=1` fail 而非 `warn`（详见 §9）。
- **分包生命周期**：分包 JS 与 CommonJS 模块缓存**常驻不可卸载**；切换游戏靠 `bootToken` 阻断全部旧回调 + 完整释放本代 GL/音频/缓冲资源，共享 three 模块全局状态要复位。
- **wasm**：只走 `WXWebAssembly.instantiate("包内路径.wasm" 或 ".wasm.br", imports)`，基础库 ≥2.13（`.br` ≥2.14）；禁字节 instantiate、禁远程 http wasm、禁路径带 `?` 查询串；不用 `Global` 导出与非基线 SIMD。
- **GL 版本**：`getContext('webgl2')` 官方最低基础库 **2.24.0**；Android 微信 8.0.24+、iOS 15+ 高性能（或高性能+ iOS 14+）才有 WebGL2；构造名补丁须同时让 `constructor.name` 与 `instanceof` 为真；iOS WebGL2 官方已知实例化不稳定须限批 + 备降级。
- **实例化**：typo `renderer.js:2339/2788/2909` 硬编码 WebGL2 实例化、0 处 ANGLE/OES 回退；audit WebGL1 默认走 **CPU 展开成普通顶点缓冲 + 一次 `drawArrays`/`drawElements`** 保住合批，shader 备 GLSL ES 1.00 与 3.00 双版。
- **共享 GL 上下文**：不可信 `getParameter` 的 `null` 绝不回写（尤其 `ELEMENT_ARRAY_BUFFER`，写回 null 会毁 three 图标 VAO）；WebGL1 无 VAO 隔离，必须完整恢复顶点 attrib 指针/enable/divisor；能力位恢复对齐 three JS 缓存初值；直绘 `preserveDrawingBuffer=false`。
- **纹理**：真机忽略 `UNPACK_SKIP_*`——audit 用 **CPU 拼连续条带、目标偏移合法、源起点 0、同帧合并一次 `texSubImage2D`**；源必须真 canvas/`wx.createImage` 原生对象或紧凑 `Uint8Array`，不用 JS 包装壳；SVG 一律 base64（非 URL 编码），小图 <512KB base64 data URI；禁 WebP；图片晚到只更新局部纹理槽，绝不 `forceUi` 清全屏缓存；所有图片路径进 `createImage` 前统一过 `resolveLocalImageSrc`（修掉 `platform/wx.js:242` 旁路）。
- **字体文本**：`wx.loadFont` 同步返回 family 或 null（判 null！），代码包或本地路径，子集 TTF 入分包、远程字体先 `downloadFile` 判 200 再 `loadFont`；不依赖假 `document.fonts`；不用文案的 `actualBoundingBoxAscent` 当行高；不依赖 wx 无效 `fontVariantNumeric`（定宽数字槽用固定字位格）；不用逐前缀整串 `measureText`（O(L²)），离线烘焙 advance/行高表；不用小 canvas `getImageData`（实测 6ms）/`toDataURL` 回读链；wx 恒 `domProbes:false`（避开 55–65ms/次整树排版），行高用离线字体表消掉 canvas 近似的 **6px（40px 下 46 vs 52）** CJK 行高差。
- **显存与 backdrop**：390×844@DPR3 单张全屏 RGBA8 为 11,849,760 B（~11.9MB 十进制 / 11.30MiB，RSCALE 2x 下 780×1688 约 5.27MB）；wx 不建多槽常驻全屏 MSAA FBO 池；backdrop 默认预烘玻璃，实时 backdrop 极小白名单 + 局部裁剪采样（真机历史整帧快照 130–170ms/帧、全屏 blur(5px) ~260ms/帧教训）。
- **证据分层**：mock < 插件 H5 < 开发者工具模拟器 < 真机用户亲验；任何一层不得冒称更高层结论，真机结论只认设备日志 + 用户亲眼验证。
