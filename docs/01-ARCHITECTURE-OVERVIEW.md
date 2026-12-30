# 01 · 架构总览（数据流、模块边界与核心不变量）

> 本文给出 audit「离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥」的端到端架构、数据流、模块目录与依赖方向、对 typora 底座的 adapter 调用边界以及关键不变量清单。愿景与不可让渡硬边界以 [`00-VISION-AND-BOUNDARIES.md`](00-VISION-AND-BOUNDARIES.md) 为准；当前任务进度与路线图见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)，工程环境/运维操作见 [`10-ENGINEERING-HANDBOOK.md`](10-ENGINEERING-HANDBOOK.md)，实测证据台账见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md)；各层协议与字段级规范以 [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md)、[`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)、[`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)、[`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md) 为准；硬门数字与验收方法以 [`06-QUALITY-GATES-AND-MILESTONES.md`](06-QUALITY-GATES-AND-MILESTONES.md) 为准；平台约束见 [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)；基线既有缺陷与防回潮见 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)；决策理由见 [`DECISIONS.md`](DECISIONS.md)。

**引用与证据约定**：本文未加 `audit/` 前缀的架构内部目录（如 `src/ir/`、`src/runtime/`、`prototypes/`、`tools/m0/`、`reports/`）相对 `audit/` 仓根；凡 `compat/`、`layout-kernel/`、`perf-cases/`、`conformance/` 开头以及指代底座实现的 `src/layout/`、`src/page/`、`src/gl/`、`src/text/` 开头的 `路径:行号` 均相对 typora 仓根，基线 commit = `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha **`c8b2f04`**，已在 `typora-wt-audit` 逐行打开核对）；`games/<id>/...:行号` 相对 `lowpoly-game` 根仓。论断标签统一为【代码实证】【估算/推断】【未证实待验】（定义见 `00` §0）。**阶段口径（2026-12-24 更新）**：早期「纯文档与契约冻结期、未运行任何浏览器」的描述已过时——M0b 已完成**原版 Chrome 游戏 DOM 功能采样**（非计时窗），M21 已完成 **WebGL2 批 A 单夹具原型实测**（未达 M1 像素与单槽 ≤0.05ms 硬门）；M0b 干净窗四块切屏计时重测已由 M34 跑完两次正式持锁窗并合入报告（merge `ae6102c`），但两次均 `windowValid=false`，故 `c8b2f04` 正式干净窗基线账本仍未产出，所有完整 M1/M2 性能与像素硬门结果仍为【未证实待验】，不在本文承诺达标或真机流畅。

> **【2026-12-29 架构口径分界说明（重要）】** 本文 §1～§2 及以下章节描述的「离线模板 IR + 保留态 `InstanceStore` 实例块 + L1/L2/L3 分级回退 + 按需实例化 `UINode` 桥视图 + 外部 LK2/`layout_kernel` adapter」是立项至 MS1 阶段（ADR-002 等）的**组件 IR / opt-in 路线架构**，当前保留作模块演进与存量代码地图参考，**不再是现行无妥协重建的终态定义**。现行终态架构单一事实源为 [`ARCHITECTURE-NO-COMPROMISE.md`](ARCHITECTURE-NO-COMPROMISE.md)（`docs/ARCHITECTURE-NO-COMPROMISE.md`）与 ADR-026 / ADR-027 / ADR-028：
> - **终态五唯一**：唯一 `VirtualDocument` 单树（非「IR 实例存储 + DOM 桥视图」两套表示；`doc-sync` 已删）；`air-style` 唯一解析器 + `StyleRecord v2`（128×u32）+ side 表（不是 `BoxExtras`/多 getter/多 parser）；唯一 Rust `audit-layout-kernel` ABI v2 持久布局内核（不是 `js-layout` 与 LK2 双引擎，运行期零 L1/L2/L3 引擎回退档）；唯一 WebGL2 场景 pass 图（不是三模式机/overlay/split）；唯一资源与字体管线（离线 FontAsset 而非多套 shaper 封装）。
> - **双端同核心**：浏览器与微信小游戏跑同一核心与同一份 Rust wasm，浏览器端也不用 DOM 显示；微信 `wx-entry`/打包入口已切到 `createWxAirBoot` 单栈（M1491），旧 `src/runtime`、`src/lk2`、`src/layout-l2`、`src/dom-bridge` 等模块仍在磁盘上作为历史/待退役模块或离线参考存在，不能当成新主链默认路径。
> - **路径口径**：本文所述仓内目录相对本仓（`Fzcpp/audit`）仓库根；早期文字里出现的 `audit/` 前缀是旧外层仓子目录视角，现行仓根即 `package.json` 所在层级（如 `src/air-runtime/runtime.mjs`）。当前哪些已合入 `main`、哪些仍是过渡件或仅在未合分支，以 `docs/ARCHITECTURE-NO-COMPROMISE.md` 顶部状态栏和 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) 顶部 §0 为准。
> - **wave3 同步（2026-12-29，PR #272–#290）**：上方「旧 `src/runtime`/`src/lk2`/`src/layout-l2`/`src/dom-bridge` 等仍在磁盘」已过时——Phase E（#274）与 Phase F F-0–F-7（#280–#290）已物理删除 `src/runtime`/`src/lk2`/`src/layout-l2*`/`src/dom-bridge`/`src/ir`/`src/ir-loader`/`src/font-shaper-rs`/`src/text-l1` 等（`kernel/` 亦删），wx-build 改用 `tools/wx-build/air1-container.mjs` 内联副本；wx 预烘焙/FontAsset 已默认 fail-closed（#282/#288）。当前 bundle 4,017,320 B / 93 modules、全量 13,776 pass / 0 fail / 15 skipped，现时状态见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1b 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §0.1d【代码实证】。

> - **重 Rust 轻 JS（ADR-030 终态愿景）**：计算与状态内核（样式/级联、布局、shaping、render-plan、几何/裁剪/批数据准备等）逐步全部收敛到 Rust→WebAssembly 持久核心，JS 仅保留 WebGL2/GLSL、canvas 文字栅格、`wx.*`/DOM/事件/网络/FS 桥与最小 VirtualDocument 对象层等宿主薄壳；新增计算逻辑默认 Rust crate + wasm，禁止在 JS 层重复实现。详见 ADR-030 与 `docs/00` §1.0。
>
> - **P6 统一核心增补（2026-12-29，M148 同步，合入尖 `a4e9bac0`（含 M136/M140/M146/M139/M141/M138 合入）/ as-of `73b42ed1`；r2/r4 时点尖为 `659e887d`，r5 rebase 至 `audit-tower-base=a4e9bac0`）**：四 kernel 已真链接为一份 [`13-P6-PERSISTENT-CORE.md`](13-P6-PERSISTENT-CORE.md) 契约下的持久核心——`crates/audit-core/dist/audit_core.wasm` **1,498,628 B / 112 exports（109 函数 + `memory`/`__data_end`/`__heap_base`）/ 0 imports / 单 `memory`**，`air_core_capabilities()=0x7e`（M115 `4f20dcd5`、M116 SST1 v2 + 字符串池）；四独立产物同步在树（布局 886,395 B / 37 exports、样式 544,935 B / 18（M141 rev1 emit 后）、渲染计划 122,163 B / 46、字体 188,478 B / 18，均 0 imports；另 `crates/audit-font-metrics` Rust crate（M139）已合入在树，无独立 dist wasm）【代码实证】。JS 侧核心库、加载器与四注入/opt-in 适配已落盘（见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1d），但**运行时默认仍走旧独立产物/纯 JS 路径**；ASV2/SST1/AIRS 三流未统一、共享 arena 未接线至运行链（M146 JS 协议已合入、M138 Rust `CoreArena` 模块已合入 `a4e9bac0`，但统一核心未接线）、字体度量权威未切默认（M139 Rust crate 已合入 `7c0167e1`、M140 JS codec 已合入；M143 text-layout 接线截至 base `a4e9bac0` 尚未合入（后续状态以 Tower 台账为准））。本文 §3.5 的 LK2/`kernel_step` 协议与 §4 目录表为立项/MS1 时点快照，保留作演进参考，现行运行链以 `ARCHITECTURE-NO-COMPROMISE.md` 状态栏与 `09` §0 为准。

> - **2026-12-30 终态收敛同步（as-of base `e6e223f7046bbb7ac16d58c109e559e8bb75ff78`，M216；supersede 上方 P6 增补中 `1,498,628 B` 等旧数字，历史行保留）**：`820de50b..e6e223f7` 共 31 个 merge 合入（M180–M211 + M209/M210 + M217，详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1j）：统一核心 v1 **1,585,210 B / 112 exports / ABI 1 / caps `0x7e`**（`.br` 433,649 B），ABI v2 `crates/audit-core/dist-v2/audit_core.wasm` **2,147,427 B / 157 exports / ABI 2 / caps `0xffe`**（`.br` 544,724 B，`abi-v2` feature 默认 off、v1 不变）；`crates/` **11 个 crate**（新增 `audit-hit-kernel`/`audit-svg-kernel`/`audit-anim-kernel`）；运行链默认：Web boot/assembly、browser-adapter、sample-runner/demo 走统一 `audit_core.wasm(.br)`（M183/M197/M198），wx 单 core 打包/加载（M186）；style kernel 仍 opt-in（M182 UST1 payload + M200 伪元素已落盘），render-plan 默认仍 JS（M206/M210 abi-v2 扩面已落盘），布局零拷贝 arena 借用输入已合入（M209）；在途 M212–M215、M220、M223–M229（style/font 零拷贝、svg/anim/hit 生产适配、tools/wx legacy 退役、UST1 gridTracks 消费方、core 重编、Web 预烘焙默认 fail-closed、layout UST1 消费方；M217 已合入 `e6e223f7`；M218/M219/M221/M222 survey 已 merged）。

> - **2026-12-30 终态收敛第三波次同步（as-of base `6ac5cc67909a46a1fcbf5b76b94f5fcea29971d7`，M263；supersede 上方 M246 同步中的产物数字与在途清单，历史行保留）**：`e415afee4..6ac5cc6` 共 17 个 merge + 20 个非 merge 提交合入（M240–M258，详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l）：统一核心 v1 **1,722,438 B / 112 exports / ABI 1 / caps `0x7e`**（`.br` 466,548 B，M257 重编），ABI v2 `dist-v2` **2,293,158 B / 159 exports / ABI 2 / caps `0xffe`**（`.br` 575,349 B），**ABI v3 `dist-v3` 2,315,944 B / 175 exports（172 函数 + 3 linker）/ ABI 3 / caps `0x1ffe`（`CAP_ARENA_HANDOFF 0x1000`）/ 7 `air_arena_*`**（`.br` 581,686 B），三 profile feature 默认 off、**Web/wx/tools 运行默认已切 `dist-v3`（M256）**；`crates/` 11 个 crate；运行链：ABI v3 handoff S5-0/S5-0b/S5-1（M245）/S5-2a（M242）/S5-2b（M247）/S5-3（M243）/S5-5（M251）/S5-6（M254）全合入（S5-7 稳定化待做）、BoxExtras Wave C（M240）、style AST1 media/state（M248）+ bridge gridTracks/5-pool + safe-area（M249）+ kernel-resolver facade stage1（M250）+ content/counters SCT1（M252）、word119 合同（M255）、render pseudo slice（M258）、render-plan cutover survey（M253，零 diff）；style kernel 与 render kernel 默认仍 JS（M259/M260 opt-in 在途待评），S5-7 删 AIRS/legacy core 路径未做；在途 M259/M260/M261（completed）、M262（active）。
>
> - **2026-12-30 终态收敛第二波次同步（as-of base `e415afee4049f9d4d10bab48379861694885ce62`，M246；已被上方 as-of `6ac5cc6` supersede，原文保留）**：`e6e223f7..e415afee4` 共 21 个 merge + 29 个非 merge 提交合入（M212–M241，详见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k）：统一核心 v1 **1,655,589 B / 112 exports / ABI 1 / caps `0x7e`**（`.br` 449,732 B，M239 重编），ABI v2 `crates/audit-core/dist-v2/audit_core.wasm` **2,197,205 B / 159 exports / ABI 2 / caps `0xffe`**（`.br` 558,910 B，M239 重编；`abi-v2` feature 默认 off，Web/wx 运行默认已切 `dist-v2` M232/M233）；`crates/` 11 个 crate；运行链：style/font 零拷贝（M212/M213）、svg/anim/hit 生产适配（M214/M225/M226）、layout 消费 UST1 side tables（M229 双读 + legacy AIRS 保留）、style gridTracks + `env()` safe-area（M236）、Web 预烘焙默认 fail-closed 并删运行期 CSS 文本编译（M228）、tools/wx 退役 standalone 加载器（M215/M223）、arena handoff registry + `publish_batch`（M230/M241）；style kernel 仍 opt-in（零生产 importer，M235 survey 已 merged），render-plan 默认仍 JS（M231 abi-v2 扩面；M243 在途）；在途 M240/M242/M243/M244/M245（详见 §0.1k）。

## 1. 设计总纲：把三种纠缠拆开

在 typora 现架构里，`UINode` DOM 树同时承担四个角色：游戏写入的接口对象、级联缓存宿主（`_computed`）、布局输入源（`rust-backend` 遍历建 `entries`）与每帧 `collect` 绘制收集源（`src/page/scene.js`）。这条耦合链从代码上解释了为什么单点优化难以奏效【代码实证】：

- 游戏一次 `innerHTML` 写入在 `compat/src/ui/tree.js:4461` 进入 setter：**先执行 `this.textContent = ''` 清空**（回退分支 `:4463`、主分支 `:4476`），触发 `textContent` setter 末尾的 `recordTextMutation`/`markDirty('paint')`/`invalidateComputed()`（`:4455-4457`）把 `_computed` 沿子树递归清空（`invalidateComputed` 在 `:5073-5078`）；**随后**才经 `parseFragment`（`:1110`）逐节点 `new UINode`（`:1121,1179`）并 `appendChild` 重建（`:4463-4464` 回退分支，或 `TREE_MUTATION_SUSPEND` 保护下的 `:4474-4477` 主分支），最后在主分支推送 `pushTreeMutation`（`:4481-4485` 的 remove/rebuild/text 记录；回退分支在 `:4465` 提前 return 不走该段）。
- 下一帧 `boot.js` 在 `:2002` 调 `runPendingLayout` → `compat.layout`（`compat/src/layout/index.js:93-104`）→ `rust-backend` 在 `passStarted`（`src/layout/rust-backend.js:2088`）到 `entriesBuilt`（`:2368`）之间重新取 `layoutStyleOf`（内部 `baseLayoutStyleOf` 在 `_computed` 已被清空时重跑 `resolveComputedStyle` 全级联，`tree.js:2837,3604`）并组装 `entries`；随后 `:2371` `kernel.layoutDelta` 花 `kernelMs`（其中纯 `wasmMs` 只占小头，见 `00` §5.1）。
- 布局后 `scene.paint`（`src/page/boot.js:2015`）重新 `collect` 生成新 item 对象，再拿新 item 引用去 `runCache` 比对 `it === segment.items[index]`（`src/page/scene.js:4514-4519`），引用不同则 `buildRun` 把整段重画进 FBO（`scene.js:4522-4525`；`drawItems` 占 `buildRun` 99.5%，`.team/work/perf/draw-buildrun-collect-profile-d360c19.md:52`【代码实证（报告原文）】）。

audit 的总纲是把这三件事彻底解耦：

1. **结构/样式可静态证明的部分 → 离线编译成纯数据 IR**：模板骨架、选择器/级联闭包、CSS 属性到实例字段偏移与脏级映射、伪元素展开序列、变量反向索引、`statePatch` 补丁表、字体指纹度量表，全部在开发期算好。运行期主路径不再做逐节点全规则级联和字符串拼键。
2. **动态变化的值 → 保留态 SoA 实例槽**：实例槽一经创建身份稳定，游戏更新只改槽位字段或局部盒，按 `LAYOUT`/`GEOM`/`FIELD` 三通道脏队列精确投递到受影响槽位；绘制直接读保留实例缓冲，不每帧遍历 DOM 重新 `collect` 对象。
3. **游戏对 DOM API 的依赖 → 按需真实化的桥视图**：只有游戏代码真正查询、监听或遍历某个节点时，才为它懒实例化一个真 `UINode`（共享字段与身份缓存），DOM 树是 IR 实例的**视图与事件桥**，而不是每帧渲染的数据源。超出 IR 能力闭包的局部通过 O(Δ) 探测精确落入 L2 或 L3，绝不靠每帧全树签名兜底。

## 2. 全景架构图与端到端数据流

### 2.1 全链路架构图（离线侧 / 运行主链 / 兼容与回退旁路）

```
┌──────────────────────────── 开发期 / 打包前（零进运行包） ────────────────────────────┐
│  games/<id>/ 只读源码与构建产物 + 锁定 typora 基线 c8b2f04（只读 AUDIT_TYPORA_ROOT）    │
│        │                                                                            │
│        ▼                                                                            │
│  compiler/（Compiler / Harvester）                                                  │
│   ├─ 创建点扫描与模板主键：源码模板字面量 / 创建函数调用点 ID（非 tag 骨架）            │
│   ├─ CSS 外部依赖闭包：继承/变量、祖先类与根状态类、nth-child、媒体断点变体            │
│   ├─ 伪元素展开为固定绘制序位的内建绘制子槽（不占 DOM children 下标）                  │
│   ├─ CSS 属性 → 实例字段偏移 + 脏级(LAYOUT/GEOM/FIELD) 映射；变量反向索引扇出表         │
│   ├─ statePatch 字段补丁表（Controller/Gear 式状态组合）与系统字体指纹 advance/kerning │
│   └─ 离线选择器/级联静态求值（经 src/adapters/ 调用锁定基线，不复制 fork）             │
│        │                                                                            │
│        ▼  编码（4 字节对齐、UTF-16 码元 Uint16Array、无 inflate、无 eval）              │
│  IR 纯数据二进制（定长 header：version / schemaHash / engineHash / wasmSha256 / 字体指纹│
│                  / metricsRev / DPR 绑定字段 + 各 typed array 块与码元块）             │
└────────────────────────┬────────────────────────────────────────────────────────────┘
                         │ 只读装载（ArrayBuffer 零拷贝视图映射；哈希不符拒载 → L3）
                         ▼
┌──────────────────────────── 运行期（Web / 微信小游戏同构） ────────────────────────────┐
│                                                                                      │
│  游戏 JS（不改源码）                                                                  │
│   │  innerHTML / createElement / classList / style / dataset / addEventListener / ... │
│   ▼                                                                                  │
│  bridge/（DOM 兼容桥 + L3 胶水）  ◄──── 游戏读 DOM（getElementById/querySelector/...） │
│   ├─ 懒实例化真 UINode 直字段工厂（Object.create(UINode.prototype)，身份 WeakMap）     │
│   ├─ innerHTML 骨架指纹 keyed reconcile（保 UINode 身份/监听/dataset；同帧合并有边界） │
│   ├─ 写操作 → 槽位/字段拦截器（O(变更槽数) 脏判定，不拼全树签名）                       │
│   └─ L3 子树接管：真 UINode 子树 + 隔离 tree_key 的旧 v2 管线会话                      │
│        │ 实例句柄 / 字段补丁（bridge → runtime 单向调用，runtime 不 import bridge）    │
│        ▼                                                                             │
│  runtime/ SoA 实例存储                                                                │
│   ├─ 实例槽表（SoA 列：模板ID、父槽、盒、变换、样式字段值、fontKeyId、clipSetId、脏位） │
│   ├─ 固定实例槽 VB（槽位地址稳定） + 顺序 IB / order（表达 CSS 发射序，重排只写顺序）   │
│   └─ 三通道脏队列：LAYOUT ｜ GEOM ｜ FIELD（位图/计数去重，O(Δ) 消费）                  │
│        │                                                                             │
│        ├─ FIELD / GEOM 通道 ───────────────────────────────┐（L1 主路径，不进内核）   │
│        ▼ LAYOUT 通道                                       │                          │
│  布局双层 G0 / L2                                          │                          │
│   ├─ G0 相对盒平移（SoA base+offset，键绑包含块宽高/字体代次/metricsRev/rootPx）         │
│   │     └─ 命中：同步更新实例盒 + 同步服务盒读回（不触发全树 flushLayout）              │
│   └─ L2 LK2 直写 kernel_step（固定有界 tree_key 池，90 键 typed StyleRecord，真实       │
│         TextBundle advances/width，LKO2 DataView 直写预分配 SoA；每次新 alloc 拷贝）     │
│   └─ 不可局部解（firstLine/transformCB/intrinsic 等）→ 局部 Full 或升 L3               │
│        │ 盒回写 SoA 后同样汇入 GEOM/绘制字段更新 ◄──────────┘                          │
│        ▼                                                                             │
│  runtime/ 实例批渲染                                                                  │
│   ├─ batchKey 分桶 + batchKey 内保序（CSS 两桶序/负 z textPass/nativeControl 序）       │
│   ├─ 矢量批 A（rect+单色环合一 ≤13 vec4；四边异色拆子实例；复杂渐变走参数纹理 texelFetch）│
│   ├─ 纹理/字形批 B（跨 item 公共图集 / 经验证的 TEXTURE_2D_ARRAY；不盲目 tint 烘色位图） │
│   ├─ 裁剪：M1 硬件 MSAA stencil + 数值 intern clipSetId（整数判等，非数组引用比较）     │
│   └─ 三个离屏 pass 岛（① opacity 组/mask/多子树 filter 池化 FBO；② backdrop bgEpoch     │
│         共享快照+局部 UV 模糊+边框盒 kClamp；③ background-clip:text / 高 blur boxShadow）│
│        │                                                                             │
│        ▼  呈现契约（directShared 直绘透明 UI 层 vs 纹理合成模式；WebGL1 CPU 展开兜底）   │
│  屏幕合成（UI 批次与 Three / 游戏 canvas 按契约叠放）                                   │
│                                                                                      │
│  三级回退与熔断横切层（bridge/ + runtime/ 协同）                                        │
│   L1 槽位直写/G0 ──(需局部样式依赖重算或布局)──► L2 反向索引局部重算 + LK2 局部布局      │
│        ▲                                                     │                       │
│        │(稳定回迁，未熔断时)                                   ▼ (超 IR 闭包/协议不支持) │
│        └────────────────────────────────────────────  L3 子树回退原 v2 管线（隔离     │
│   熔断：同组件 1 秒内 L3 回退 >5 次 → 钉在 L3 至离屏（禁回迁）    tree_key，按序合成）   │
│                                                                                      │
│  遥测与门禁（src/ + tools/）：tierCounts、槽补丁数、级联访问数、item 新建数(目标0)、     │
│  包装 context GL 计数（drawArrays*/useProgram/bindFramebuffer，剔除 Three）、双口径计时 │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

依赖铁律（防止分层腐烂）：`runtime/` **不 import** `bridge/`、`compiler/` 或 `src/adapters/`；`bridge/` 依赖 `runtime/` 的实例句柄与补丁接口（`bridge` → `runtime`）；`runtime/` 需要的盒读回、DOM 节点查询回调通过**注入的宿主接口（host hooks）**在装配时传入，而不是反向 import `bridge/`；`compiler/` 只共享 `runtime/` 的纯常量 IR 格式定义（`runtime/ir-format.js`，纯数据无依赖）并只被离线工具调用。详细目录分工见 §4。

### 2.2 冷启动与 `mountIR` 挂载数据流

| 步骤 | 处理 | 数据输入 → 输出 | 主要成本消除点与验证锚点 |
|---|---|---|---|
| 1 | 装载自有布局/字体 wasm（ADR-021）；仅 oracle 对拍时定位外部基线 | `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（**677,514 B**，M71 已合入主干 merge `142a554`）与 `crates/audit-font-shaper/dist/audit_font_shaper.wasm`（105,858 B，已合入）经 `Uint8Array`/`arrayBuffer` 或包内路径 `WebAssembly.instantiate` 实例化（0 import）；仅测试对拍/兼容 L3 时按 `typora-baseline.json` 四级解析外部 `layout_kernel.wasm`（733,959 B，sha256 `28cc01e7…c526`） | 运行期不再强依赖外部 `typora-wt-audit` 目录；自有 crate `dist/*.wasm` 已提交入库（clone 即可装载）；外部 oracle wasm 用于对拍时核 sha256 防拿错参照版本（H3/INV-03）【代码实证】 |
| 2 | 装载 IR 二进制头与视图 | `ArrayBuffer` → `DataView`/`Float32Array`/`Uint32Array`/`Uint16Array` 视图 | 校验 `version`/`schemaHash`/`engineHash`/字体指纹/DPR 绑定字段；**无 `JSON.parse` 大对象树、无 `inflate`、无 `eval`**【未证实待验：M1 冷装载实测】（格式见 `02`） |
| 3 | 分配 SoA 实例槽与缓冲 | 模板实例数 → SoA 列数组、固定实例槽 VB、初始顺序 IB | 预分配一次，避免运行期逐节点 `new UINode` + setter 副作用（对照 B4 setter 加速比 0.82–1.0× 教训）【估算/推断】 |
| 4 | 写入静态字段与字体度量引用 | IR 常量样式块 → SoA 列批量 `set`；`TextSlot` 直绑 `fontKeyId` | 跳过 `metaOf`/`styleCompactKeyOf`（`src/layout/text-batch.js:74-110`）与 `resolveComputedStyle`（`compat/src/ui/tree.js:3604`）【代码实证（旧路径成本）→ 未证实待验（新路径收益 M1）】 |
| 5 | 初始布局（按模板离线闭包选 G0 或 L2 Full） | 根容器宽高/视口/DPR + IR 静态样式表 → SoA 盒列 | L2 Full 用离线常量 `style_id`（Full body 自带 style/text 表，`layout-kernel/src/v2.rs:14`）直写 LK2，绕过 `buildRequest` 逐节点对象组装【未证实待验：M1 对比旧 v2 冷 Full `buildMs`】 |
| 6 | 建立 `clipSetId` intern 表与 batchKey 桶 | 裁剪链静态规范化 → 数值 `clipSetId`；实例 → batchKey 桶与顺序 IB | 消除 `clipChain` 数组引用比较 miss（`src/gl/renderer.js:4468`、`src/page/scene.js:1473`）【代码实证】 |
| 7 | 首次实例批提交 GL | 矢量批 A + 纹理/字形批 B + 必要 pass 岛 → 上屏 | 冷挂载峰值 `frameMs ≤ 20ms`（M1 硬门）【未证实待验（M1）】；同时报告从调用 `mountIR` 到首次完整上屏的总墙钟（双口径 H6） |
| 8 | DOM 视图按请求懒实例化 | 游戏首次 `querySelector`/事件/`getElementById` → `UINode` 实例 | 未查询的纯绘制内部节点不必在挂载帧就物化为 DOM 对象【估算/推断；M1 实测桥开销】 |

### 2.3 稳态增量更新数据流（L1 / L2 正常路径）

```
游戏写 style.textContent / classList / style.width / innerHTML / dataset / CSS 变量
   │
   ▼
[桥拦截 / 状态槽]  （不先清整棵子树 _computed，不立即 appendChild 触发 PAINT_SOURCES 风暴）
   │  查 02 反向索引 / 属性→偏移表：算出受影响实例槽集合 S（复杂度 O(|S|)，禁全树遍历）
   ▼
[脏分类]  按 02 映射表将受影响字段写入 LAYOUT / GEOM / FIELD 三个槽位脏集合（位图/稀疏数组去重）
   │
   ├─ FIELD：文本槽值 → 查字级 advance 缓存与字形批偏移表（fontKeyId 已知，不走 metaOf）；
   │         颜色/进度/scaleX 等 → 直接写实例绘制字段。→ 不进 G0/L2，不碰 kernel_step。
   │
   ├─ GEOM：opacity / transform / 圆角或绘制参数 / zIndex 顺序变化 / clip 引用变化 →
   │         只重算受影响实例的绘制实例参数与顺序 IB / clipSetId 引用，局部标 VB 上传区间。
   │
   └─ LAYOUT：影响盒求解的字段 → 先查 G0（相对盒平移）：
              ├─ G0 命中（固有宽不外溢、键匹配）→ 更新 SoA base+offset，盒读回同步可见 → 标 GEOM。
              └─ G0 未命中 → L2：构造 LK2 Delta（仅变更节点 Upsert 样式/文本或局部结构 op）
                  → kernel_step（隔离 tree_key）→ LKO2 直读 SoA → 回写受影响槽盒 → 标 GEOM。
              └─ LK2 无对应 Delta 表达能力（firstLine/transformCB/intrinsic 等）→ 局部 Full 或 L3。
   ▼
[渲染 flush]  在 rAF 绘制前对脏区间一次性执行实例批更新与 pass 岛按需合成；
              无脏槽时零实例重写、零内核调用、零 DOM collect（对照基线空闲不得重排原则）。
```

与基线帧循环的对照【代码实证】：基线在 `src/page/boot.js:1997-2015` 每帧先判断 `layoutDirty`，layout 后无条件执行 `scene.paint(root, ...)`，而 `scene.paint` 内还要 `takePaintSources`（`:2008`）并对变化源做局部重收或 `fullCollect`（`src/page/scene.js:1057-1093` 多处条件回退 `fullCollect`），`fullCollect` 直接调 `clearRuns()`（`:1067`）清空段缓存。audit 保留态路径在稳态无变更帧不生成 `paintSources` 列表、不重建 item 对象、不清任何段缓存，因为只有实例字段脏区间才会触发对应批缓冲更新【未证实待验：M1 帧预算与 `drawMs` 实测验证】。

### 2.4 现状成本桶 → audit 机制 → 硬门映射

下表把 `00` §5.1 的五元组逐项映射到负责的架构机制（收益量级为结构推断，最终以 M1/M2 硬门实测裁决）：

| 现状账本桶（`eb90fb9` off 臂中位，冷卡组 / 冷对战 / 稳卡组 / 稳对战，ms） | 负责消除它的 audit 机制 | 关键设计约束 | 验收门（硬数字） |
|---|---|---|---|
| `Lp` 47.9 / 25.9 / 39.65 / 22.25（`prepMs` 中位 42.6 / 23.1 / 35.3 / 19.05） | 离线预编译样式字段偏移与闭包；L1 槽位补丁直写跳级联；L2 LK2 直写跳 `buildRequest`/`styleFor`/`metaOf` | 变量扇出走精确反向索引而非全树失效；不在运行期拼 `styleCompactKeyOf`/`contentKey` | M1 冷挂载峰值 `frameMs ≤20ms`；M2 冷卡组峰值 `frameMs ≤20–25ms`；M1 L1 HUD 单槽 JS ≤0.05ms【未证实待验】 |
| `K` 9.9 / 4.2 / 9.2 / 2.4（纯 `wasmMs` 5.2 / 2.7 / 4.45 / 1.35） | L1 定宽文本更新 `kernel_step` 次数 = 0；L2 只对变更槽发 LK2；paint-only 字段（`opacity`/`visibility`/`zIndex`）不进内核 style Upsert；LKO2 `DataView` 直读预分配 SoA | 每次 `kernel_step` 输入独立 `alloc`（`from_raw_parts` 释放输入）；L2 与旧管线隔离 `tree_key` | M1 L1 HUD `kernel_step` 次数 = 0；M1/M2 峰值与总墙钟门【未证实待验】 |
| `C` 16.4 / 7.4 / 12.65 / 3.85 | 保留态 SoA 实例常驻，不逐帧 `collect` 新建 item；脏槽直接写实例列 | 内部绘制序由顺序 IB 维护，不靠重排 item 数组触发段缓存失效 | M1 卡组滚动 CPU `drawMs` 均值 ≤2.2ms（实时 backdrop）/ ≤1.0ms（预烘 backdrop）【未证实待验】 |
| `D`（`paintMs - collectMs`）22.8 / 11.0 / 8.95 / 4.8 | 矢量批 A + 跨 item 纹理/字形批 B + `clipSetId` 数值裁剪 + 三个离屏 pass 岛替代通用 `runCache` FBO | 不跨绘制屏障/裁剪上下文错误合批；pass 岛只在组内闭合后合成；backdrop 绝不跨前后 backdrop 合批 | M1 真实 GL 计数四组上限（40 / 120 / 45 / 100）+ 对 Chrome 像素/盒门与内部两臂 `delta>4=0`/`maxDelta≤2`【未证实待验】 |
| 帧外 `syncMs` 10.9 / 9.3 / 6.0 / 5.7 与间隙 ~6.8 / ~13.9 / ~10.45 / ~14.2 | `innerHTML` 骨架指纹 keyed reconcile 复用 `UINode`；同帧重复写合并（皇战 `openDeck` 双 `renderDeck` 压缩）；几何读同步走 G0/已解盒而非全树 `flushLayout` | 严禁跨 `void offsetWidth` 强排读（主游戏源码 9 处，见 §3.8）或 `focus` 边界合并；事件语义以 Chrome 为准 | M2 冷卡组点击→完整上屏总墙钟 ≤40–50ms（对照 `row.t` 115.7ms）且峰值 ≤20–25ms 同报【未证实待验】 |

## 3. 各层核心契约（总览级，字段级规范在专题文档）

### 3.1 离线 Compiler / Harvester（`compiler/`）

职责与关键规则：

- **模板主键 = 源码创建点 ID**（源码模板字面量位置或 `createElement`/`h()`/`BH.el()` 创建函数调用点的稳定文件+行列/AST 节点路径 ID），**不用 tag+子 tag 骨架做主键**。代码例证【代码实证】：皇战 `cardElement`（`games/clash-royale/src/main.ts:428-450`）固定产出 `<span class="cost">`、`<span class="art">`、`<span class="lvl">`、`<span class="name">` 等同类 `span`，但子 class、条件分支（`opts.hand` 决定 `.rarity` 与 `.key` 是否出现，`main.ts:443,447`）完全不同；而 `cardDetailMarkup`（`:343-377`）的 `.detail-stat` 条目由 `stats` 数组按 `card.kind` 与各可选属性动态 push（`:346-362`），DOM 子项长度随数据变化，且 `${...}` 模板插值（`:363-376`）产生动态文本/属性/颜色（`--detail-rarity:${rarityColor}` 在 `:364`）。tag 骨架会把这些结构混成一桶导致槽位歧义；源码创建点 ID 则能把同一个 `${card.cost}` 插值精确绑定到固定字段偏移。
- **外部依赖闭包（必须离线显式记录，不能只存模板内部样式）**：
  - 继承属性与 CSS 变量依赖（含 `--detail-rarity` 这类局部变量与 `:root` 全局变量）；
  - 祖先类与 `html`/`body` 根状态类（代码实证根状态类切换：`games/clash-royale/src/main.ts:222-223` `document.body.classList.toggle('in-battle', ...)`、`'menu-open'`）；
  - `:nth-child` 等同级位置伪类、媒体查询断点变体（如皇战 `window.matchMedia('(max-width: 720px)')` 同时存在于 JS `games/clash-royale/src/main.ts:384-386` 与 CSS 媒体查询，离线与运行期视口维度必须一致）；
  - 保守回退边界：对于无法静态枚举闭包的选择器依赖（系列规范口径：`+/~` 组合符与 `:has()` 在 4 款扫描游戏实测为 0，但规则声明一旦出现即走保守回退，不赌运行时碰巧没命中），凡闭包证明不了完整性的模板子树不强行进 L1，留待 M0a 覆盖率统计计入分母并决定路线（ADR-005）。
  - 前期静态审计统计口径（后代结构规则命中、根状态类 28 条、`nth-child` 15 条、媒体断点变体 40 个、伪元素规则 46 条等）：属【前期静态审计统计，未在本任务重跑普查脚本】，由 M0a `tools/m0/analyze.mjs` 按统一口径实测复核后写入正式 M0a 报告，详细展开在 [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md)。
- **伪元素离线展开**：`::before`/`::after` 离线展开为模板内建绘制子槽，分配**固定绘制序位**，但**不占 DOM `children` 下标**。代码原因【代码实证】：基线 `textContent` 显式过滤 `_pseudo` 子节点（`compat/src/ui/tree.js:4333-4335`），`syncPseudoElements`（`:2667`）动态创建伪元素节点并参与级联/布局，若把伪元素混进 DOM 下标会导致 `:nth-child` 与游戏 `children[i]` 错位；作为内建绘制子槽既保 CSS 绘制序又不污染 DOM 子节点索引（与 `03`/`02` 绘制序契约一致）。
- **属性→字段偏移与脏级映射 + 反向索引 + `statePatch`**：离线产出「CSS 属性/变量 → SoA/实例字段偏移 + 脏级（`LAYOUT`/`GEOM`/`FIELD`）」映射表、变量名 → 受影响槽位/字段列表的反向索引表（如 `--p` 直接扇出到某 `i::after` 的 `scaleX` 字段、`--rarity` 扇出到多属性偏移、`:root --accent` 扇出到精确引用它的槽位集合**禁全树失效**——`:root` 变量真实存在，如 `games/brick-breaker/styles.css:1-20` 定义 `--accent` 等 17 个变量在 `:2-20`【代码实证】）以及类 FairyGUI Controller/Gear 的 `statePatch` 状态补丁表（一组状态 ID 到字段值补丁表，状态切换 O(字段数) 直接打补丁）。规范细节见 `02`。

### 3.2 IR 纯数据二进制（契约摘要）

完整 wire 规范在 [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md)，总览只锁死以下架构级不变约束（理由与 wx 约束见 [`DECISIONS.md`](DECISIONS.md) 与 [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)）：

| 约束 | 规定 | 原因与依据 |
|---|---|---|
| 纯数据、零代码执行 | 二进制内只有数值、位标志、偏移、字符串码元与表记录；严禁内嵌或运行时生成 JS 源码串，禁用 `eval` / `new Function` | 微信 JSVM 禁 `Function`/`eval`（平台事实与官方文档核验见 `07`）；纯数据可安全跨 Web/wx 零审查加载 |
| 不依赖宿主文本编解码器 | 字符串以 UTF-16 码元存于 `Uint16Array` 块，JS 侧用码元循环/预分配比较读取，不强依赖原生 `TextEncoder`/`TextDecoder` | 微信 JSVM 缺原生 `TextEncoder`/`TextDecoder`（见 `07`）；避免运行期 polyfill 分配与 UTF-8 解码峰值 |
| 对齐与零拷贝视图 | 定长 header + 所有 typed array 块 **4 字节对齐**（`Float32Array`/`Uint32Array`/`Uint16Array`），直接以 `new Float32Array(arrayBuffer, byteOffset, length)` 映射 | `Float32Array`/`Uint32Array` 要求偏移为 4 的倍数（ECMAScript 规范【代码实证】）；零拷贝避免整表反序列化分配 |
| 自描述版本与底座绑定 | header 带 `version`、`schemaHash`、`engineHash`（含锁定 wasm sha256 `28cc01e7…c526` 与 90 键 schema_rev=2 摘要）、`fontFingerprint`/`fontGeneration` 绑定、`metricsRev` 基准与 DPR/视口策略标识 | 防止拿旧内核、旧 schema 或错误字体度量生成的 IR 硬跑导致静默错排；校验失败**拒载并回退**，绝不勉强渲染（INV-03） |
| 无运行期解压峰 | 采用未压缩（或分块可选压缩但默认直读）布局，**默认无 `inflate`** 直读 | 微信主线程 `inflate` 同步成本与内存峰值不可控（见 `07`）；Web/wx 包体上限核算见 `07`（包体门须 fail 级） |

### 3.3 SoA 实例存储与固定槽 VB + 顺序 IB

保留态实例数据按列（Structure of Arrays）组织，核心列组如下（精确列宽与字节布局见 `02`/`03`）：

| SoA 列组 | 内容示例 | 写入者 | 读取者 |
|---|---|---|---|
| 身份与结构列 | `instanceId`（槽号）、`generation`（槽复用代次防 ABA）、`templateId`（源码创建点 ID）、`parentSlot`、子序键 | 实例分配/回收器 | 桥、脏队列、L3 合成 |
| 几何盒列 | `baseX/baseY/baseW/baseH`（或 G0 相对坐标）、`offX/offY` 平移偏移、`layoutVersionStamp` | G0 平移器、L2 LK2 回写器、L3 盒同步器 | 绘制实例打包、`getBoundingClientRect` 桥读回 |
| 变换与合成列 | `transform` 矩阵/原点引用、`opacity`（累计与自身分离标记）、`zIndex`/层叠键 | `GEOM` 补丁器 | 矢量批 A / 批 B 实例打包、组 pass 岛调度 |
| 绘制参数列 | 填充色 RGBA、边框色/宽/圆角参数（或参数纹理行索引）、进度 `scaleX`、背景/图片纹理槽 ID | IR 装载器、`FIELD` 补丁器、`statePatch` | 矢量批 A、纹理批 B、参数数据纹理上传器 |
| 文本列 | `fontKeyId`（离线预注册）、`metricsRev` 快照、字符串码元区间引用、`glyphRunOffset/Count`、对齐/行高参数 | IR 装载器、`TextSlot` 补丁器 | 字形批 B、L2 `TextBundle` 编码器 |
| 裁剪与 pass 列 | `clipSetId`（数值 intern ID）、`passIslandKind`（无/opacity 组/mask/filter/backdrop/text-clip 等）、`bgEpoch` | IR 装载器、状态闭包重算器 | 裁剪集切换器、三个 pass 岛调度器 |
| 脏状态列 | `dirtyMask`（位：`DIRTY_FIELD`/`DIRTY_GEOM`/`DIRTY_LAYOUT`/`DIRTY_ORDER`/`DIRTY_TEXT` 等）、脏队列下标或位图字索引 | 桥拦截器、脏队列消费器 | flush 调度器（处理后清零） |

**固定实例槽 VB + 顺序 IB** 的含义与绘制序契约：

- **固定实例槽 VB**：实例的几何/样式 attribute 数据在其所属批缓冲（或共享大实例 VBO 的固定区间）中的**槽位地址只由 `instanceId` 决定**，实例属性变化只 `bufferSubData` 局部覆写该槽对应字节，不因兄弟增删或 `zIndex` 改变而搬动其他实例数据。
- **顺序 IB（或顺序 instance-index 列表）**：绘制顺序由独立的顺序缓冲表达，顺序变化（插入、删除、`zIndex`/排序键改变、`statePatch` 显隐）只重写顺序 IB，实现「数据不动、顺序动」。若 WebGL1 兜底把实例 CPU 展开成普通 VBO（见 §3.7），展开顺序严格按顺序 IB 顺序生成，保证两种后端像素序一致。
- **绘制序等价铁律**（详细规则见 [`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)）：
  1. 基线两桶顺序【代码实证】：`src/page/scene.js:4405-4407` 先放全部 `!positioned` 项、再放 `positioned` 项，其上方注释（`:4400-4404`）说明曾按「先全部块背景再全部文字」画导致羊了个羊标题透到关卡卡上，Chrome 是按树序逐个元素绘制的。audit 的 batchKey 排序键第一维度必须服从基线等价的两桶/树序规范，**严禁为追求实例 draw 数更少而跨树序屏障重排不透明/半透明交错图元**。
  2. 负 z 与 `_textPassOnly`：基线对 `item._textPassOnly === true` 做文字补画 pass（`src/page/scene.js:4064-4067` 注释明确「box/border/bitmap/backdrop 已在第一 pass 画完」，`:4067` 置 `skipBox` 于 `:4094`）。audit 把负 z 文字补画序位作为内建绘制序位编码进顺序 IB 生成规则，不依赖临时 `fullCollect`（基线遇 `_textPass` 子树常回退 `fullCollect`，见 `scene.js:1432`【代码实证】）。
  3. `nativeControl` 紧随序：原生 `<input>` 控件外观由 `nativeControlVisualFor` 投影（`src/page/scene.js:475-479` 生成 `item.nativeControl`，纯函数在 `src/page/range.js:724`），其绘制紧随对应原生控件盒；audit 将原生控件视觉作为一个受约束的内建绘制子槽绑定在对应元素槽之后，不随意跨元素合批插序【未证实待验：M1 控件像素门验证】。
  4. 不跨屏障重排：不同 `clipSetId` 需要不同 stencil 状态（M1 阶段）、不同 pass 岛、不同离屏目标、`backdrop` 前后采样关系或 `opacity` 组边界的位置，都是合批屏障；只有在同一屏障、同一 `batchKey` 且连续无遮挡顺序冲突的区间内才合并为一次实例 draw。

### 3.4 三通道脏队列（`LAYOUT` / `GEOM` / `FIELD`）

| 通道 | 覆盖变化类型（最终以 `02` 属性映射表为唯一依据） | 处理动作 | 是否调用 `kernel_step` | 是否触发文字测量 |
|---|---|---|---|---|
| `FIELD` | 纯字段补丁：颜色、进度 `scaleX`、显隐 alpha/visibility 标记、状态 `statePatch` 字段、`intrinsicWidthIsolation` 定宽封闭文本槽的字符串变化（笔宽在槽内不撑外盒）、纹理槽 ID 切换 | 写 SoA 绘制/文本列 → 更新对应矢量实例字段或字形 run 区间与顺序 IB 内可见标记 | **否**（L1 硬约束） | 定宽数值 HUD 槽：**0 次 `measureText`**（用预烘/缓存 advance 表） |
| `GEOM` | 不改 CSS 布局盒、但改变绘制几何/变换/裁剪/顺序：自身或累计 `opacity`、transform 矩阵/原点、`zIndex` 导致的顺序键变化、裁剪链等价类变化（`clipSetId` 重 intern）、子元素在父内纯平移（若 G0 定义为盒内偏移） | 重算受影响实例绘制矩阵/透明度/参数纹理行，更新 `clipSetId` 引用与顺序 IB；标局部 VB 上传区间 | **否**（纯绘制几何） | 否（除非同时伴随文本内容变更走文本缓存） |
| `LAYOUT` | 影响内核布局求解：显式宽高/min/max 非固定变化、`flex`/`grid` 布局相关属性、内边距/边框/外边距布局尺寸、换行未封闭的文本变化、子树结构增删影响流内位置 | 先过 G0 相对盒平移判定；命中则只改 SoA 盒偏移并回写盒读回缓存；未命中走 L2 反向索引局部依赖重算 + LK2 局部布局（或局部 Full），盒结果回写 SoA 并转入 `GEOM` 刷新绘制 | 定宽 L1 已分流不进此列；L2 路径会调用 | 仅文本固有宽/折行变化且未命中字级缓存时按字级查表；L2 打包 `TextBundle` 用已算 advances，不在内核里测 canvas |

脏队列实现铁律：

1. **复杂度 O(变更槽数)**：脏队列底层用「稀疏槽位索引数组 + SoA `dirtyMask` 位标记」或按位图字扫描**仅扫描已知非零位图字**，消费后清零 `dirtyMask` 与队列计数。严禁为了找脏槽每帧遍历整棵实例树（违反 O(Δ)），更严禁每帧拼全树 `innerHTML`/`textContent`/JSON 签名（ADR-012、统一口径第 4 条）。基线 `innerHTML` getter 本身就只是返回 `this.textContent`（`compat/src/ui/tree.js:4460`【代码实证】），任何想用 `innerHTML` 拼 DOM 结构签名的方案从根上就是错的。
2. **同源去重不丢副作用**：同一槽同一字段在一帧内写多次，字段值只保留最终值（last-write-wins）并只入队一次；但 CSS 变量反向索引扇出要取各源字段偏移的**并集**（不能用位或漏掉非位枚举的列表长度变化——实现上用固定偏移数组 + 槽位去重戳 `seenStamp[slot] === frameStamp` 做 O(k) 并集，零 Set 分配【估算/推断】）。
3. **绘制字段不进 LAYOUT 内核表**：`opacity`/`visibility`/`zIndex` 在基线内核中明确是 `changed_mask = 0` 的绘制层字段（`layout-kernel/src/style.rs:305-306`【代码实证】），而基线 `UpsertStyle` 即使 `changed_mask == 0` 仍执行 `journal.push(Undo::SetStyle)` 与写 `node.style_idx`（`layout-kernel/src/v2.rs:1963-1965`）再跳过标脏（`:1979`）。因此 audit 的 L2 编码器只对映射表标为 `LAYOUT` 的内核样式子集生成 `UpsertStyle`，`FIELD`/`GEOM` 字段绝不塞进内核 style 表空转。
4. **属性→脏级唯一归属**：同一 CSS 属性在不同 `boxSizing`/显示上下文下脏级若可能不同（如 `borderTopWidth` 既改布局外尺寸又改绘制边框），映射表必须给出**确定性的保守归属规则**（默认归 `LAYOUT` 并在布局回写后顺带重算绘制边框字段；只有静态证明 `box-sizing` 与外盒不变时才允许走更轻的通道），禁止运行时凭对象引用猜测而时序不一致【未证实待验：M1 以属性 fuzz 对拍验证无漏脏】。

### 3.5 布局双层：G0 相对盒平移与 L2 LK2 直写

详细协议与测试规范见 [`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)；总览锁定以下架构职责与协议铁律（除特别标注外均为基线 `c8b2f04`【代码实证】）。

#### G0 相对盒平移层

- **机制**：SoA 实例盒存为「基准盒（`base`）+ 槽级/祖级偏移（`offset`）」。当变化仅为整子树/槽位纯平移（如滚动偏移、纯位移 transform 中不涉及布局重排的分支、定宽槽内文字对齐位置微调）且未改变内部盒尺寸约束时，不重新求解 CSS 盒树，直接更新 SoA 偏移并同步绘制实例变换。
- **缓存键绑定维度**：G0 结果必须绑定**包含块宽高（containing block size）**、相关文本 `advances` 摘要/字级缓存代次、`metricsRev`（字体度量代次，基线 `boot.js:1448` 已有 `measure.getMetricsRev()`【代码实证】）与 `rootPx`（根字号 px）。任一维度变化即 G0 miss → 走 L2。
- **盒读回同步**：G0 命中后，游戏若立即读 `getBoundingClientRect()` 或 `clientLeft` 等几何属性，必须读到**平移后的新盒**。基线 `getBoundingClientRect`（`compat/src/ui/tree.js:5019-5025`）在 `!canSkipLayoutFlush(this)` 时先 `flushLayout()` 再返回 `visualRectOf(this)`（含祖先变换累计）【代码实证】。因此 G0 命中必须同步刷新桥侧盒缓存与布局版本同步戳（对照基线 `syncedLayoutVersion` 判定 `src/page/boot.js:1757-1758`），**严禁 G0 平移后一调 `getBoundingClientRect` 又触发全树 `flushLayout` 把收益吃光**【未证实待验：M1 几何读回一致性用例】。
- **精度原则**：G0 走 SoA 浮点加减，不强求与另一条求解路径跨路径 f32 逐 bit 完全一致；对外硬门是 **盒容差 ≤0.5px（对 Chrome）+ 内部两臂像素 `delta>4=0`/`maxDelta≤2`（停稳）**，不能用浮点精度当借口放过超 0.5px 的错位。

#### L2 直写 LK2（`kernel_step`）协议速查与铁律

LK2/LKO2 二进制线格式是锁定内核唯一高性能 ABI（`layout-kernel/src/lib.rs:40-45` `kernel_step`；`layout-kernel/src/v2.rs:12-25` 格式注释；`src/layout/wasm-kernel.js:5` 注释说明 `layout`/`layoutDelta` 统一经 `api.kernel_step`）【代码实证】。

| 主题 | 协议事实（基线 c8b2f04 行号实证） | L2 编码/解码规则 |
|---|---|---|
| 帧头布局 | `writeHeader` 在 `src/layout/wasm-kernel.js:3558-3568` 依次写：`"LK2\0"`(4B) + `version u16le=2`(2B) + `kind u8`(1B) + `flags u8`(1B) + `frame_id u32le`(4B) + `viewport{width,height,dpr}` 三个 `f32`(12B) + `w.str(treeKey)`。固定前缀 = **24 字节**，随后是变长 `tree_key`；`layout-kernel/src/v2.rs:12-13` 同构 | L2 用预分配 `Uint8Array`/`DataView` 自编码，不必走 `ByteWriter` 对象与方法调用链；固定前缀按小端直写，随后写 `tree_key` 的 varint 字节长 + UTF-8 字节（注意 `string()` 的长度前缀是 **UTF-8 字节数**，`v2.rs:496-501`） |
| kind 与 flags | `kind`：`0=Full`、`1=Delta`（`v2.rs:12`）；`flags` bit0 `0x01`=`FLAG_WARM_TEMPLATE`、bit1 `0x02`=`FLAG_DISABLE_TEMPLATE`、bit2 `0x04`=`FLAG_TYPED_STYLE`（`layout-kernel/src/v2.rs:12,57`；`src/layout/wasm-kernel.js:43` 及 `:5407` 组 flags） | audit L2 正常帧 **不发 warm flag（0x01）**，默认发 `FLAG_TYPED_STYLE`（0x04）；不开启已废弃模板缓存旗标语义 |
| typed `StyleRecord` | `marker u8 = 0xFF`、`schema_rev u8 = 2`、`font_metrics_id u32le`、字段记录与 extra 键值（`v2.rs:17-18`）；内核解码校验 `wire_font_metrics_id != style.font_metrics_id()` 时拒绝（例外空样式 `wire==0` 分支，`v2.rs:655-658,686-689`）；JS 侧 `font_metrics_id` 算法注释为 **FNV-1a32**（`src/layout/wasm-kernel.js:22,2845`） | `font_metrics_id` 必须与离线 `fontKeyId`/字体度量签名同源计算，且绑 `fontGeneration`/`metricsRev`；schema_rev 不等于 2 时禁止装载旧 IR（校验前置，不靠内核报错兜底） |
| 样式键集合 | LK2 `STYLE_FIELD_KEYS` 共 **90 键**（`src/layout/wasm-kernel.js:48`，Node 实测数组长度 90【代码实证】，含 `wordSpacing`/`fontStretch` 与 `opacity`/`visibility`/`zIndex`）；而旧 `styleFor` 的 `STYLE_KEYS` 只有 **84 键**（`src/layout/rust-backend.js:70-91` 实测 84，漏 `wordSpacing`/`fontStretch`），`styleFor` 只遍历 `STYLE_KEYS`（`:93-98`） | L2 **禁止复用 `styleFor`** 生成样式记录；按 `STYLE_FIELD_KEYS` 90 键索引编码 `field_index`（升序）+ `TaggedValue`（tag `u8`：`0=null,1=str,2=f64le,3=bool`，`v2.rs:18-19`）。绘制专用 `opacity`/`visibility`/`zIndex` 按 `00`/§3.4 规则不进内核 `LAYOUT` Upsert |
| `NodeRecord` | `node_id`、`parent_id`（root 哨兵 `0xFFFF_FFFF`）、`order`、`style_id`、`text_ref` 共 5 个 varint，随后 `tag str`、`col_span varint`、`row_span varint`、`flags u8`（bit0 `intrinsic`、bit1 `first_line`、bit2 `transform_cb`），再按 flag 带 `intrinsic_w/h` 与 `first_line_style_id`/`font_metrics`（`v2.rs:20-22`） | 注意「5 个 ID/order varint」之外还有 `col_span`/`row_span` 两个 varint，漏写会导致后续字节整体错位；`style_id`/`text_ref` 为 0 或不存在于会话表时内核拒绝（`v2.rs:1368`、`:1771`） |
| `TextBundle` 与折行 | `TextBundle` 字段为 `text str`、`inline opt`、`text_metrics opt`、`font_metrics opt`、`metrics_rev u32`（`v2.rs:23-24`）；内联排版只有 `advances` 非空列表存在时才进入 `push_text_units` 逐字排版（`layout-kernel/src/layout/inline.rs:894` `let units = advances.as_ref().filter(...)`、`:903-905` `match (text.as_deref(), units)`） | **L2 的 `TextBundle` 必须携带真实文本 `text_metrics`（含 width/advances）与 `font_metrics`**，否则内核缺少 `advances` 无法按真实字宽折行、退回非逐字单位路径导致换行错误【未证实待验：具体退化分支形态由 `04` 附 `inline.rs` 后续行与 M1 折行对拍确认】 |
| opcode 与状态码 | `OP_SET_VIEWPORT=0x01`、`OP_INSERT_NODE=0x02`、`OP_REMOVE_SUBTREE=0x03`、`OP_MOVE_NODE=0x04`、`OP_SET_STYLE=0x05`、`OP_SET_TEXT=0x06`、`OP_SET_CHILDREN_ORDER=0x07`、`OP_INVALIDATE=0x08`、`OP_UPSERT_STYLE=0x09`、`OP_UPSERT_TEXT=0x0A`、`OP_RESET=0x0B`（`src/layout/wasm-kernel.js:32-42`）；状态码 `STATUS_OK=0`、`STATUS_RESYNC=1`、`STATUS_PROTOCOL_ERROR=2`（`layout-kernel/src/v2.rs:69-71`） | L2 每次检查输出 `status` 与 `frame_id`（基线 `wasm-kernel.js:4954` 也校验 `decoded.frameId !== built.frameId` 抛错【代码实证】）；`status != 0`（含 `RESYNC`）绝不继续增量，触发该 `tree_key` 的隔离 Full 重建或升 L3 |

L2 协议与内存安全十条铁律（均有内核源码依据）：

1. **定宽 5 字节非最短 LEB128 槽原位回填 NodeId**：LK2 解码器 `varint()` 固定最多循环 5 字节，仅校验第 5 字节 `<= 0x0F`（同时保证 bit7=0 终止），**不要求最短编码**（`layout-kernel/src/v2.rs:480-489`【代码实证】）。因此 L2 可在预编码模板 NodeRecord 时给 `node_id`/`parent_id` 预留固定 5 字节槽，运行期原位写入 `[ (v&0x7f)|0x80, ((v>>7)&0x7f)|0x80, ((v>>14)&0x7f)|0x80, ((v>>21)&0x7f)|0x80, (v>>>28)&0x0f ]`，任何 u32 值都精确解码且缓冲字节长度不变、无需整体 `memmove`【代码实证（解码器逻辑）→ 未证实待验（编码器单测）】。
2. **`InsertNode` `id > high_water` 且升序、父先子后**：内核拒绝 `node.id <= session.high_water`（`v2.rs:1770`），插入后更新 `session.high_water = node_id`（`:1808`）；JS 侧参考实现亦按已分配 NodeId 升序 InsertNode（父先于子，`src/layout/wasm-kernel.js:6093` 注释）【代码实证】。L2 会话内 `NodeId` 单调分配；L3 回退共用 `tree_key` 绝不允许（见第 5 条隔离规则），固定 NodeId 段区间（如高位段给 IR L2，避免与任何外部 writer 交叉）。
3. **先注册后引用、同 ID 内容不可变**：`SetStyle`(`0x05`) 要求 `style_id` 已在 `session.style_ids` 中（未注册直接 `.get(&style_id).ok_or(())?` 返回 `Err(())`，`v2.rs:1955`）。`UpsertStyle`(`0x09`) / `UpsertText`(`0x0A`) 在 `style_id != 0` / `text_id != 0` 前提下，若 ID 已存在但内容不同**直接 `return Err(())`**（`v2.rs:2077-2088`，判等 `:2082`；`0x0A` `:2090-2107`，`text`/`metrics_rev`/`text_metrics`/`font_metrics`/`inline` 任一不同即拒）【代码实证】。因此**变更内容必须分配新 `style_id`/`text_id` 走 Upsert 注册，再用 `SetStyle`(`0x05`)/`SetText`(`0x06`) 绑定到节点**；同一内容重复引用同 ID 可幂等复用。
4. **Full/Reset 重建表与 Delta 表无淘汰风险**：Full 在 `build_session_from_full` 新建 `style_ids`/`texts` 表（`v2.rs:1347` 起，同帧重复 `style_id` 或 `style_id==0` 拒绝 `:1352,1368`）并生成新 session 替换 `SESSIONS` 中旧会话（`v2.rs:2266-2278`），所以 **Full 帧内 `style_id` 可直接用离线编译期常量**（从非零起始且帧内唯一）。而 Delta 会话中**已提交的 `style_ids`/`texts` 没有 GC/引用淘汰**——`remove` 只出现在事务回滚 `Undo::AddedStyle`/`Undo::AddedText` 分支（`v2.rs:1648-1651`），正常清空只发生在 `OP_RESET`（`:1694` 要求 `ops_count==1` 且为唯一 op，`:1696` `high_water=0`、`:1701-1702` 清表）【代码实证】。**推论（架构硬规则）**：L2 的 Delta `style_id`/`text_id` 若每次变更都分配新 ID，`session.styles`/`texts` 会随会话寿命单调增长；L2 必须为每个 `tree_key` 维护 ID 高水位计数，超过预设阈值（具体阈值由 `04` 定，如每会话 ≤4096 个 Delta 注册项）或 Full 重建前主动发一次隔离 Full 压缩会话表，**严禁无界分配**。`OP_RESET` 会同时把 `high_water` 清零（`:1696`），使用后必须视为全新会话重新 Full，不能接着用旧 NodeId。
5. **`SESSIONS` 无淘汰 → 固定有界 `tree_key` 池 + 严格隔离**：Rust `SESSIONS` 是 `thread_local! RefCell<HashMap<String, V2Session>>`（`layout-kernel/src/v2.rs:194`），全部引用仅为 Full/Delta 的 remove/insert/get_mut（`:2264,2278,2284,2293,2301,2307`），**没有任何容量上限或空闲会话淘汰**【代码实证】；Delta 遇到未知 `tree_key` 返回 `STATUS_RESYNC`（`:2295-2297`）。因此 audit 所有会话共用一个**预分配的固定有界 `tree_key` 池**（槽位数与命名前缀固定，槽位与 IR 实例树生命周期绑定复用，离屏销毁时发送显式清理/Reset 并按池回收），且 **IR 裸写 L2 会话与旧 v2 管线 `createWasmKernel`（L3 回退）绝不共用同一 `tree_key`**：两者使用不同前缀段（例如 `audit-ir-*` 与 `audit-legacy-*`），L3 接管子树时切到独立的 L3 会话 key，回迁时重新 Full 初始化对应 key，杜绝两套 NodeId/`high_water` 空间互相污染。
6. **`kernel_step` `from_raw_parts` 接管释放输入 → 每次新 `alloc` 拷贝**：Rust `kernel_step` 第一行即 `let input = unsafe { Vec::from_raw_parts(pointer, len, len) };`（`layout-kernel/src/lib.rs:42-44`），函数结束时 `input` 被 drop 释放；其对应 `alloc(len)` 用 `Vec::with_capacity` + `std::mem::forget`（`:33-38`）交出所有权【代码实证】。因此**严禁把同一块 wasm 内存指针重复传给 `kernel_step`**（二次释放 UB）；每次调用必须新 `api.alloc` 并拷贝（参考 `src/layout/wasm-kernel.js:4932-4934` 的 `alloc` + `Uint8Array.set` + `kernel_step`）。输出在 `result_ptr()`/`RESULT`（`lib.rs:25-29,48-53`），下次调用可能覆盖，故 **LKO2 必须在下一次 `kernel_step` 前解码完或拷出所需字段**，不得跨帧持有输出视图引用。
7. **LKO2 直读预分配 SoA 消对象分配**：旧 `layoutDelta` 在 `kernelMs` 内包含 `decodeMs` 与 `materializeMs`（`src/layout/rust-backend.js:1697-1701,2371-2378`）以及物化对账。L2 解码器用 `DataView`/typed array 直接按 LKO2 布局把盒字段写入**预分配的 SoA 列数组**，不为每个盒 `new Object`/`Array` 分配中间 JS 对象（LKO2 具体字节偏移表见 `04`，M1 实测 `materializeMs` 对比）。
8. **无 Delta 表达能力的属性路由 Full 或 L3**：`first_line`（`flags` bit1）与 `transform_cb`（bit2）与 `intrinsic`（bit0，`:21-22` 显示 `intrinsic` 尺寸只在 NodeRecord 携带 `[intrinsic_w, intrinsic_h]` 而协议 Delta op 表需逐项核对）等状态若缺少对应独立 Delta 修改 op，或变更导致脱流/containing block 上下文重构（如 `position:fixed` 归属变化、容器查询容器类型变化），L2 不得硬拼半套 Delta：小范围受影响可证明集合走该 `tree_key` 的 **Full**，范围超阈值或含动态伪类 `first-line` 规则重算等不可静态收敛情形直接升 **L3**。具体 op 可表达矩阵在 `04` 列表核对 `v2.rs` match 全部分支后冻结。
9. **绘制参数不进内核**：`opacity`/`visibility`/`zIndex` 映射 `changed_mask` 位为 0（`layout-kernel/src/style.rs:305-306`），`changed_mask==0` 时不触发任何布局标脏（`v2.rs:1979-1985` 只有 `changed_mask != 0` 才 `mark_dirty_*`）却仍写 `node.style_idx` 并 push Undo（`:1963-1965`）【代码实证】。所以 L2 遇到仅 `opacity` 变化时**一帧都不该进 L2**——在脏队列层就已归入 `GEOM`/`FIELD`。
10. **输入缓冲 UTF-8 编码不依赖 wx 原生 `TextEncoder`**：LK2 `str` 要求合法 UTF-8（`v2.rs:499-500` `String::from_utf8` 失败即协议错误）。离线 IR 里的静态 `tag`/类名/固定字符串在编译期预编码为 UTF-8 字节块直接 `set`；运行期动态字符串由 audit 自带纯 JS UTF-8 编码器（或字级编码缓存）写入 `alloc` 后缓冲，不假设微信 JSVM 有全局 `TextEncoder`（约束详见 `07`）。

### 3.6 文本管线：字体指纹、同源笔位与槽位直写

现状痛点（均已在基线 `c8b2f04` 核实【代码实证】）：

| 痛点 | 代码证据（基线 c8b2f04） | 后果 |
|---|---|---|
| 逐前缀 `slice` + canvas `measureText` | `prefixAdvancesOf`（`src/text/measure.js:652`）循环 `const prefix = drawn.slice(0, consumed)`（`:660`），miss 时 `ctx.measureText(prefix).width`（`:664`）再 `writePrefixWidth`（`:665`） | 一个长度为 N 的新字符串要建 N 个前缀子串并测 N 次前缀宽度（未命中字级缓存时 O(N²) 字符处理 + N 次原生调用）；颜色/字距/font 组合变化即多组前缀缓存 |
| `lineQuads` 二次测宽与拉伸补偿 | `src/text/glyphs.js:504` `cumulative` 前缀累计测宽；`lineQuads`（`:645`）内 `const widths = cumulative(font, letterSpacing, line.text, v)`（`:669`），并按比例 `s` 钳在 `Math.min(1.4, Math.max(0.7, s))`（`:735`） | 布局 advance 与绘制 quad 宽度若不同源，绘制侧用缩放系数硬凑宽度，既产生额外计算又让字形横向拉伸/压缩偏离原版 Chrome |
| 字形 cell 键含 `fill` 颜色 | `cellFor`（`src/text/glyphs.js:518`）把 `fill` 拼进缓存键 `const key = font + ... + fill + ... + ch + ...`（`:525-526`） | 同一字符换文字颜色就生成新的图集 cell（占图集面积并触发图集重光栅）；且已按 fill 着色的 RGBA 位图**不能被盲目 `tint` 成别的颜色**（通道相乘会把彩色位图染黑/串色） |
| `metaOf` 先算后查、长键拼装与 FSM-1 残留序列化 | `metaOf`（`src/layout/text-batch.js:74`）在 WeakMap `styleMetaCache.get(rawStyle)`（`:77`）miss 后先跑 `prepareStyle`（`:80`）、`computeSig`（`:81`）、`styleCompactKeyOf`（`:82`），再拼 `contentKey` 字符串（`:93`）查 `metaContentCache`（`:94`）；`request`（`:112`）每次拼 `dedupeKey`（`:124`）；FSM-1 `fontSignatureOfMemo` 命中查询前仍组 19 元数组并 `JSON.stringify(arr)`（`src/text/font-signature.js:754-779`） | 即便度量本身已缓存，为查缓存付出的样式转换与字符串序列化税照付不误（P-ENTRY 报告实测只缩键长 `prepMs` 纹丝不动，`.team/work/perf/pentry-ab-report-7bee893.md`） |
| 内核样式投影丢字段与字体代次隐患 | `styleFor` 的 `STYLE_KEYS` 84 键不含 `wordSpacing`/`fontStretch`（`src/layout/rust-backend.js:70-91`） | 带 `word-spacing`/`font-stretch` 的文本走旧 `styleFor` 路径进内核时丢失对应度量参数；字体晚到若缓存未按 `metricsRev`/`fontGeneration` 全量失效则字宽与图集错配（字体晚到缓存清理缺陷属静态审计清单，见 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md)，未在基线逐项动态复现） |
| DOM 探针同步布局成本 | `measure.js:152-155` `domProbes` 开关控制是否走 DOM 探针，多处 `if (!domProbes || ...) return ...`（`:332,402,493,563`） | DOM 探针读几何时触发浏览器同步布局（在 wx 真机尤甚，见 `07`）；M1 HUD 0 `measureText` 门与微信 `domProbes:false` 都不允许 L1 走 DOM 探针 |

audit 文本路线（契约见 [`04-LAYOUT-AND-TEXT-PIPELINE.md`](04-LAYOUT-AND-TEXT-PIPELINE.md)）：

1. **直绑 `fontKeyId` 跳过 `metaOf`**：`TextSlot` 在 IR 中存离线预注册的 `fontKeyId`（对 `(fontFamily, fontSize, fontWeight, fontStyle, fontStretch, letterSpacing, wordSpacing, variant, kerning, featureSettings, transform, direction)` 等完整文本度量指纹做离线 intern），运行期只拿整数 ID 查表，不跑 `cssStyleOf`/`computeSig`/`styleCompactKeyOf`/`metaOf`。
2. **系统字体指纹优先 + 离线 advance/kerning 表（ADR-004）**：离线按游戏真实 `font-family` 栈在当前宿主系统解析结果建字体指纹（如皇战 `"Bahnschrift", "DIN Alternate", ..., "Microsoft YaHei", sans-serif`，`games/clash-royale/ui/game.css:31-32`【代码实证】），预烘 `advance` 与 `kerning` 表并记录指纹哈希。运行期启动用**约 2ms 预算的小抽样校验**比对关键字符 advance 是否与离线表一致【估算/推断：2ms 为预算目标，须 M0b/M1 实测能否在 ≤2ms 内完成足够样本】：命中则 L1 路径 **0 次 `measureText`**；不命中（换机器/系统字体不同/wx 平台字体不同）则切换为**字级 `(fontKeyId, codePoint)` advance 缓存 + 必要字距对查询**（按需补测单字/字距对并缓存，**严禁逐前缀 `slice` 测量**），且首次切换会更新 `fontFingerprint`/`metricsRev` 代次，绑定旧指纹的 G0 缓存自动失效。
3. **布局与渲染笔位同源**：布局计算 `TextSlot` 行宽/advances 与渲染生成 `glyph` quad x 位置使用**同一份 advance/kerning 数值源**（同一张表或同一 `fontKeyId` 缓存项），不再让布局用一套宽度、绘制再用 `lineQuads` 的 `cumulative` + `[0.7,1.4]` 缩放去凑（对照 `src/text/glyphs.js:669,735`）【未证实待验：M1 对 Chrome 文本盒宽与 `paint`/`inkMass` 对拍验证同源后无拉伸误差；对 Chrome 仍如实报告字体 hinting/AA 残差】。
4. **所有缓存绑 `fontGeneration`/`metricsRev`**：advance 缓存、kerning 缓存、字形图集 cell 索引、G0 键全部携带 `fontGeneration`/`metricsRev` 代次字段；字体加载完成或度量变化时代次递增，旧代次条目整体隔离/回收，不允许只清部分 Map。
5. **常驻 `TextSlot` 进保留实例批，不进 `live` 拆段**：文本绘制作为常驻实例批的一部分由 SoA 文本列直接生成字形实例区间，不再放入基线那种随 `collect` 重建并触发 `dropRunsContaining(removedSet)`（`src/page/scene.js:243`）拆段重画大段纹理的 `live`/段缓存体系。注意：`dropRunsContaining` 在基线 `scene.js:243` 定义、`:1174` 调用【代码实证】，是段引用失效删纹理重画的机制之一，audit 保留实例批没有这套段纹理绑定。
6. **L1 准入须静态证明固有宽不外溢**：定宽数值 HUD 槽要进 L1 零布局更新，必须在 `02`/`04` 静态证明其满足 `intrinsicWidthIsolation`（如固定 `width` 且 `overflow` 不撑父、`flex-shrink:0`、子文本宽不超过槽内容宽或按槽内对齐/裁剪处理）；否则文本变长会把 flex/grid 父盒撑宽 → 一律走 L2 局部 layout，绝不在 L1 偷改文字后放任外盒错位。

### 3.7 渲染层：实例批、数值裁剪与三个 pass 岛

详细设计、shader attribute 布局与像素风险清单见 [`03-RENDERING-AND-BATCHING.md`](03-RENDERING-AND-BATCHING.md)；这里给出架构分层与已核实现状锚点。

#### 基线 GL 现状（解释为什么要重做实例批而不是继续调 `scene.js`）

- **14 个 shader program**【代码实证】：7 个 eager 定义在 `EAGER_PROGRAM_SPECS`（`src/gl/renderer.js:726-734`），7 个惰性创建（`program(gl, ...)` 调用点逐个核实）：

| 类别 | 程序用途（变量名/常量） | 位置（`src/gl/renderer.js`） |
|---|---|---|
| eager 1–7 | 矩形（`VERTEX, FRAGMENT`）、多边形（`POLY_*`）、内阴影/内嵌（`INSET_FRAGMENT`）、纹理（`TEXTURE_FRAGMENT`）、渐变（`GRADIENT_FRAGMENT`）、合成（`COMPOSITE_FRAGMENT`）、阴影 blit（`SHADOW_BLIT_*`） | `:726-734`（对应变量解构 `:2357-2359`） |
| lazy 8–14 | box 模糊（`BOX_FRAGMENT`，`:2412`）、backdrop 模糊（`BACKDROP_FRAGMENT`，`:2426`）、字形实例批（`GLYPH_BATCH_*`，`:2792`）、文字裁剪（`TEXTCLIP_FRAGMENT`，`:3081`）、组图层（`GROUP_FRAGMENT`，`:3526`）、mask（`MASK_FRAGMENT`，`:3615`）、颜色矩阵/effect（`EFFECT_FRAGMENT`，`:3678`） | 见各自行号 |

- **唯一实例化 draw 仅字形批，且按 item 内同色 `quads` 攒批**：`fillTextureQuads`（`src/gl/renderer.js:2835`）要求 `quads.length >= 2`（`:2843`），循环检查所有 `quad.color` 与首 quad `tint` 完全相等、否则 `drawFallback()` 逐 quad 走 `fillTexture`（`:2854-2861`、回退体 `:2838-2841`）；通过后每次调用都 `bufferSubData` 上传 scratch（`:2899`）、**无条件 `gl.useProgram(state.program)`（`:2900`，无 program 缓存去重）**、设 `u_tint`/`u_opacity` 等 uniform（`:2901-2905`）再 `gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads.length)`（`:2909`）。而调用方 `drawItem`（`src/page/scene.js:4058`）按 item 逐个执行 `renderer.setClip(item.clipChain)`（`:4083`）并绘制该 item【代码实证】。
- **`useProgram` 无状态去重**：全文件 `gl.useProgram(...)` 调用点（如 `src/gl/renderer.js:2376,2478,2501,2761,2900,2944,3106,3154,3462,3659,3733,3791,3865` 等【代码实证】）均为直接 GL 调用，外层没有统一的 `if (boundProgram !== next)` 去重。
- **前期渲染审计统计读数**（`Pass A` 冷卡组约 92.3 GL draw 中 setClip 模板占 35.9%、同批 116/157 次字形调用回退非实例路径、暖对战每帧 `copyTexSubImage2D` 2.04 / `framebufferTexture2D` 14.29 / `bindFramebuffer` 70.4 / `uniform2f` 202 等）：来自前期渲染审计口径【代码实证（对应代码机制如上）／未证实待验（这组特定 Pass A 计数值在本次刷新前未用包装计数器重测；M0b 已落盘的 DOM 写入采样不含此项标定）】，原始探针文件未定位到仓内独立报告，故在 `03` 引用为前期审计值并**强制在 M0b/M1 用包装 `context` 的 `drawArrays*`/`useProgram`/`bindFramebuffer` 计数器在 `c8b2f04` 重测标定**（M1 门本身就是用该包装计数判定，天然闭环）。

#### 矢量批 A 与纹理/字形批 B

- **矢量批 A（参数化实例化）**：把矩形填充 + 单色边框环统一为一种参数化实例（设计目标 **≤13 个 `vec4` attribute**，含位置/尺寸/圆角/颜色/边框参数等；WebGL2 规范保证 `MAX_VERTEX_ATTRIBS >= 16`【规范事实】，但 ≤13 还要扣掉共享位置 attribute 与保留余量，精确 attribute 表与打包偏移在 `03` 给出并做运行时 `getParameter(MAX_VERTEX_ATTRIBS)` 守卫）。
  - 四边异色边框拆为子实例（或边条参数槽），避免为四边颜色不同退回逐边独立 draw；
  - 渐变与复杂参数不塞进超宽 attribute：写入**参数数据纹理**（RGBA32F/字节纹理 + `texelFetch` 按实例参数行索引读取），实例 attribute 只带纹理行号/参数 key 整数；
  - **保留 round 吸附与 AA 规则**：坐标像素吸附与覆盖率 AA 行为对齐基线矩形片元覆盖率逻辑（`src/gl/renderer.js:17` 注释记录圆角解析覆盖、椭圆 8×8 采样等现状），不因实例化改掉边缘 AA 导致对 Chrome 像素残差扩大。
- **纹理/字形批 B（跨 item 攒批）**：
  - 打破单 item `quads` 限制，在同一连续可合批区间内**跨 item 累积字形与纹理实例**（顺序仍受顺序 IB 约束）；
  - 纹理来源用公共图集为主，WebGL2 `TEXTURE_2D_ARRAY` 作为减少图集切换的候选——**必须先过微信小游戏 WebGL2/真机纹理数组验证门**（见 `07` 与 `03`），未过验证平台默认 2D 图集；
  - **位图颜色不可盲目 `tint`**：基线 `cellFor` 把 `fill` 拼进 cell 键（`src/text/glyphs.js:525`【代码实证】），说明图集 cell 可能是带色 RGBA 光栅结果；M1 必须先用探针确认图集 cell 的 RGBA 通道语义（预乘/非预乘、alpha 是否独立、颜色是否烘进 RGB），按结果分流「预烘色位图直通采样」与「白色/alpha 字形片元 tint」两条模式，写进 `03` 的 M1 最小验证实验，严禁直接对带色位图乘非白 `tint`【未证实待验（M1）】。

#### 裁剪：M1 硬件 MSAA stencil + 数值 `clipSetId`

- **M1 保留硬件 MSAA stencil**：沿用基线 stencil 裁剪能保留圆角模板、层叠模板值与硬件 MSAA 覆盖行为，避免在 M1 同时引入「裁剪机制换算法 + 实例批换架构」两个像素变量。基线 `setClip`（`src/gl/renderer.js:4456`）含 stencil 状态与 MSAA 目标处理（段 FBO 建目标须带 `DEPTH_STENCIL` 否则 stencil 失效的教训记录在基线 `page-baseline.json:11`【代码实证】——audit 的离屏目标一律检查 stencil attachment 完整性）。
- **数值 intern `clipSetId` 替代数组引用判等**：基线 B5c `setClip` 快路径要求 `lastClips === clips`（`src/gl/renderer.js:4468`【代码实证】），但调用侧不断创建新数组/新元素对象：`scene.js:1473` `parentItem.clipChain.concat([ownClip])`、`renderer.js:2634` `savedClips.concat([ownClip])`、尤其 url/纹理背景平铺每次 `const clipStyle = { borderRadius: style.borderRadius }` + `setClip([{ rect, style: clipStyle, world: currentTransform.matrix }])`（`src/gl/renderer.js:4614-4618`）【代码实证】。audit 把规范化后的裁剪形状链（数值矩形/圆角/变换矩阵序列）做**内容 intern** 为单调整数 `clipSetId`（用内容键 Map 查表 intern，比较时纯整数 `a === b`）；实例 `batchKey` 携带 `clipSetId`，`clipSetId` 相等的连续批次可安全共享一次 stencil 状态，彻底消灭 `setClip` 新数组击穿快路径。
- **片元 SDF 多 clip 列后期默认 off**：把多个裁剪形状塞进片元 shader 循环做 SDF 求值属于后期可选增强，**默认关闭**（off），必须在 M1 之后单独过对 Chrome 像素门（含圆角、旋转、嵌套圆角交叉的边角覆盖）才可提议开启；M1 验收一律在硬件 stencil + 数值 `clipSetId` 模式下跑。

#### 三个离屏 pass 岛（取代通用 FBO 段缓存主路径）

只保留**语义上必须对一组已完成像素做后处理**的三个离屏 pass 岛，按包围盒池化 FBO，组内闭合才合成，绝不为普通静态容器/卡片壳分配整屏段纹理（通用段缓存被否决的证据见 ADR-006）：

| pass 岛 | 服务对象 | 核心规则与对基线缺陷的修正 | 关键代码依据与像素风险 |
|---|---|---|---|
| 岛 ①：组 `opacity` / `mask` / 多子树 `filter` | 组透明度、CSS `mask`（基线支持 mask 门）与多子树组合的 `filter` | 按**子树实际视觉包围盒**分配池化 FBO（非默认全屏）；**修正组内 alpha 被重复乘（`srcA²`）的混合偏差**：统一 FBO 内预乘存储与合成端预乘假设，保证组内图元在 FBO 内以预乘方式累积 RGB 并累加真实 alpha 覆盖率；**组内所有子项闭合后才合成**到父目标 | 基线片元着色器输出**非预乘 RGB**（如 `src/gl/renderer.js:82`：`outColor = vec4(u_color.rgb, u_color.a * a * u_opacity)`）；`pushLevel`（`:3763-3782`）自身虽不设 `layerMode = true`，但 `layerMode` 会被 `beginLayer`（`:4195`、`:4263`）和 effect 路径（`:4980`）置 `true`，且 `applyBlend`（`:2303`）在 `directPresent` 分支生效时也走 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`（`:2304`）。**仅当组内图元绘制时 `layerMode === false` 且非 `directPresent` 分支生效**才会落入 `:2306` 的 `blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)`（`blendFunc` 对 RGB 与 alpha 通道同因子生效），使写入 FBO 的 **alpha 通道**按 `srcA² + dstA(1-srcA)` 累积（如 `.72→.52`，基线注释 `:2293-2301` 明写「alpha 会被再乘一次 srcA」与「alpha 偏低、场景透出过多」）而 RGB 仅为单次 `srcA` 预乘，与组末/mask 合成 `blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)`（`:3657,3732,3789`）要求的预乘 alpha 不一致【代码实证】 → 症状为**半透明组 alpha 偏低、背景场景透出过多**（不是 RGB 重复乘方或颜色变深）。audit 岛 ① 固定 FBO 内预乘存储（含片元预乘 RGB 输出或等效预乘写入约定）+ 合成端 `ONE, ONE_MINUS_SRC_ALPHA` 并核对片元/shader 一致性，纳入 M1 半透明组像素门【未证实待验：M1 对 Chrome 像素验证】 |
| 岛 ②：实时 `backdrop-filter` | 玻璃拟态背景模糊（保留 0 / 2 个实时 backdrop 的 M1 场景） | 按 **`bgEpoch`**（背景内容版本号）共享已 resolve 的背景快照，不为每个 backdrop 重复抓屏；只按元素模糊核窗口 + 边缘余量做**局部 UV 窗口模糊**；采样 UV 按**元素世界边框盒 kClamp**（对齐 Chrome Skia 边框裁剪语义）；**绝不跨 backdrop 前后合批**（后一个 backdrop 可能采到前一个 backdrop 的结果） | `#254` 修复规则（`u_uvClamp` 已见于 `src/gl/renderer.js:2418`【代码实证】；其绕过共享整屏 blur 缓存的取舍见 `docs/ARCHITECTURE-AND-VISION.md:273`）与皇战卡组 backdrop 背景含 Three 画布（背景每帧变 → `bgEpoch` 必须随 Three 画布绘制版本递增，不能静态缓存不复用【估算/推断：`bgEpoch` 设计目标】）。风险：backdrop 采样区多算 1px 或漏掉前序 backdrop 合成会立刻产生边缘像素差 → M1 用对 Chrome 与内部两臂双重门验证 |
| 岛 ③：`background-clip:text` 与重参数高 blur `boxShadow` | 文字裁剪背景渐变/贴图、高模糊半径阴影（非普通单色外阴影） | 按**参数 key**（字号/字体度量代次/文本内容/背景参数，或阴影偏移/模糊 sigma/扩散/颜色/圆角尺寸参数）做参数 key 缓存与**纹理 reuse**，并推进图集化；参数未变直接复用纹理槽，不整段重光栅 | 普通阴影与 `boxShadow` margin 扩张必须精确解析颜色通道：基线 `src/page/scene.js:4134-4136` 用 `shadow.match(/-?\d+(?:\.\d+)?/g)` 把所有数字（含 `rgba(..., 255 分量)` 或 alpha 小数）全当偏移/模糊去加 margin【代码实证】，导致阴影段包围盒被撑到近全屏（`draw-buildrun-collect-profile-d360c19.md:35` `deck-head` `regionPx` 达 329,160px 即全屏 390×844 像素数【代码实证（算术：390×844=329,160）】）。audit 岛 ③ 在离线 IR 把阴影解析成结构化字段（offsetX/offsetY/blur/spread/color RGBA/inset），margin 只由 `blur + |offset| + spread` 公式算，**绝不跑正则抓数字** |

**单叶节点颜色矩阵 filter 与未支持 filter 的边界**：

- 单个叶子节点的颜色矩阵类 filter（如 `grayscale()`、`brightness()` 等基线颜色函数）在**片元内直接矩阵计算**，不开 FBO pass 岛（基线 `parseFilter` 支持颜色函数与 opacity，见 `src/gl/renderer.js:1629` 注释与 `:3678` `EFFECT_FRAGMENT` 程序【代码实证】；具体哪些 CSS 函数映射到哪组矩阵参数在 `03` 逐函数对齐基线 `parseFilter`）。
- 基线 **`filter` 中的 `blur()` / `drop-shadow()` / `url()` 不支持**（`src/gl/renderer.js:1629` 注释明确「blur/drop-shadow/url 暂不实现，记入 unsupported」，`:1661` 分支把 `blur`、`drop-shadow`、`url`、`backdrop-filter` 归入 unsupported【代码实证】），而皇战卡图真实使用了 `filter: drop-shadow(0 5px 6px rgba(0, 0, 0, .35))`（`games/clash-royale/ui/game.css:477`【代码实证】）！因此 audit **不能照抄基线的静默丢弃行为**（那会让卡图投影消失、对 Chrome `paint`/`blob` 出现结构性差异）：M1/M2 必须为 `drop-shadow` 给出明确实现路径（图像 alpha 阴影走岛 ③ 参数 key 纹理缓存或经 L3 回退处理并如实报告 L3 占比），`blur()` 同理（小半径盒式/高斯 pass 岛或明确标【未覆盖 → L3】并过像素门）【未证实待验：M1 卡图 `drop-shadow` 方案像素门验证】。这一点同时记入 [`08-BASELINE-DIVERGENCES.md`](08-BASELINE-DIVERGENCES.md) 交叉核对项。

#### 3D `<canvas>` 叠放契约与 WebGL1 兜底

- **两种互斥模式，编译期判定**：
  1. **`directShared` 直绘模式**：只有编译期能**证明所有可见 UI DOM 绘制项都位于 3D canvas 之上**（无 UI 元素被 3D canvas 遮挡、无 canvas 之上还压在其他 DOM 下面的夹层）时，才允许 UI 层以透明背景直接画到与游戏共享的上屏 canvas。代码语义依据【代码实证】：基线 `bitmapForCanvas` 对 `node.attrs.directShared` 直接返回 `null` 不叠画 canvas 纹理（`src/page/scene.js:282-283`），`drawItem` 在 `options.transparentClear && item.node === root` 时跳过根盒子背景以免盖住 Three 场景（`scene.js:4091-4094` 及注释）。
  2. **纹理合成模式**：只要存在 DOM 与 canvas 交错层叠、或无法静态证明全 UI 在 canvas 之上，就回退为把 3D `<canvas>` 当普通纹理 quad 合成（基线路径 `bitmapForCanvas` 在 `src/page/scene.js:281-299` 按 `canvas.__drawVersion()` 变化调 `renderer.updateTexture` 重传纹理【代码实证】；audit 优化点为按 `__drawVersion` 门控并在被不透明面板完全遮挡时评估纹理上传节流，但**不越权暂停游戏 Three 自身的 rAF**，H1 边界）。
- **微信直绘与保留实例批契合**：wx 直绘模式下 UI 每帧需重画到上屏缓冲时，audit 的保留态实例批只需按顺序 IB **重提实例 draw call**，不需要重新跑 DOM `collect` 或布局求解——这正是保留态架构相比「缓存离屏段纹理贴回」在直绘无段缓存场景的天然优势（对照基线 `__typoraNoLayer` 关图层缓存后 `drawCalls` 99→174 的教训，见 HANDOVER `02` §3）。
- **WebGL1 兜底（CPU 展开实例 → 动态 VBO `drawArrays`）**：基线字形批在无 `gl.drawArraysInstanced`/`vertexAttribDivisor`/VAO 时直接 `glyphBatchUnavailable = true` 并走逐 quad `fillTexture`（`src/gl/renderer.js:2788-2791,2846-2852`【代码实证】），并不查询 `ANGLE_instanced_arrays`。audit 不依赖 `ANGLE_instanced_arrays`：在 WebGL1（或缺 `drawArraysInstanced` 的宿主）下，用**纯 JS 按顺序 IB 把 SoA 实例字段 CPU 展开成动态 VBO**（每实例展开为对应四边形顶点流），调用普通 `gl.drawArrays`（`TRIANGLES` 或 `TRIANGLE_STRIP`）绘制。CPU 展开只在兜底后端执行，主流 WebGL2 路径仍是硬件实例化【未证实待验：WebGL1 兜底像素等价与 CPU 耗时在 M1/M2 专项门测，结果如实标注后端类型】。

#### 真实 GL 计数与 CPU `drawMs` 硬门（M1 统一口径）

包装被测引擎使用的 GL `context`（只统计 UI/引擎侧调用，**通过调用栈区间标记或独立 context/包裹实例明确剔除游戏 Three.js 自己的 `drawArrays*`/`useProgram`/`bindFramebuffer`**；只包默认 context 却不剔除 Three 会把 Three 几百次 draw 算进 UI 分母导致假红或假绿——所以包装器必须区分调用归属，规范见 `06`）。统计指标：`drawArrays` 与 `drawArraysInstanced` 分列及合计、`useProgram` 次数、`bindFramebuffer` 次数（附 `uniform*` 调用数作辅助观察）。

| M1 场景 | 真实 GL draw 计数硬门 | 其他同报硬指标 |
|---|---|---|
| 对战，无实时 backdrop | **`drawArrays*` ≤ 40** | 同报 `useProgram` / `bindFramebuffer` 实测值 |
| 对战，保留 2 个实时 backdrop | **`drawArrays*` ≤ 120** | 同报 `useProgram` / `bindFramebuffer` 实测值 |
| 卡组滚动，预烘 backdrop | **`drawArrays*` ≤ 45** | 同报 `gpuMs` 与帧间隔 p95；CPU `drawMs` 均值 **≤ 1.0ms** |
| 卡组滚动，实时 backdrop | **`drawArrays*` ≤ 100** | 同报 `gpuMs` 与帧间隔 p95；CPU `drawMs` 均值 **≤ 2.2ms** |

计数口径规定：四项 GL 门限数字（40 / 120 / 45 / 100）均按包装 context 捕获的 **`drawArrays` 与 `drawArraysInstanced` 合计绘制调用次数**判定（若宿主还提供其他 `drawArrays*` 绘制入口被调用，一并计入分子），绝不把 `useProgram` 或 `bindFramebuffer` 次数加进 draw 分子。`useProgram` 与 `bindFramebuffer` 次数为**强制采集并报告的伴随指标**，每次 M1 报告与 draw 数并列给出（基线 `useProgram` 零状态去重的现状正是靠这组指标检验 audit 是否消除）；除上述 draw 硬门数字外不擅自新增未经统一口径批准的阈值。所有门数值当前均为【未证实待验（M1）】。

### 3.8 DOM 兼容桥：懒实例化真 `UINode` 与 `innerHTML` reconcile

详细桥规范见 [`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md)；总览锁定以下架构决策与已核代码事实。

#### Oracle 原则与 shim 不可盲信之处

DOM 行为等价 Oracle 是**原版 Chrome 运行同一游戏源码与交互序列**（ADR-011）。基线 `compat` shim 存在多处与标准 DOM 不同的实现事实（以下静态代码事实均已核实【代码实证】，涉及浏览器端表现差异的标注「未在本阶段做 Chrome 动态复现」）：

| shim 位置（基线 c8b2f04） | 静态代码事实 | 与 Chrome 的差异后果 |
|---|---|---|
| `compat/src/ui/tree.js:4460` | `get innerHTML() { return this.textContent; }` | 读 `el.innerHTML` 得到纯文本而非 HTML 标记；若 audit 探测逻辑用 `innerHTML` getter 算签名或回读 DOM 会拿错数据（与 HANDOVER `05:15` 记录一致） |
| `compat/src/ui/tree.js:1057,1183` | 解析内联 style 用 `String(...).split(';')` | `style="background:url(data:image/svg+xml;base64,...)"` 或含 `;` 的 URL/字符串被从中间切开，声明解析损坏 |
| `compat/src/ui/tree.js:1110-1200` | `parseFragment` 文本直接 `pushText(source.slice(...))`（`:1119-1122,1129`）无 HTML 实体解码；`:1179` `new UINode(tag)` 而非 `document.createElement(tag)`（canvas/img 特殊初始化路径不同）；`:1191` `if (parsed.src) node.src = parsed.src` 在 `:1196` `append(node)` 之前执行，经 `set src`（`:4025-4032`）立即 `startImgLoad`（`:4031`） | 实体 `&amp;`/`&nbsp;` 原样显示；经 `parseFragment` 建的 canvas/img 可能缺 `document.createElement`（`compat/src/dom/shim.js:794-799` 对 `canvas` 走 `createCanvasNode`、对 `image` 走 `ShimImage`）的平台对象初始化；图片未挂载即开始加载/改状态时机不同于 Chrome（具体时序影响待 Chrome 动态复现） |
| `compat/src/ui/tree.js:4307-4328` | `dataset` 每次返回 `new Proxy({}, { get, set, has, ownKeys, getOwnPropertyDescriptor })`——**没有 `deleteProperty` 陷阱** | 按 ECMAScript Proxy 语义，`delete proxy.prop` 无陷阱时删除的是空 target `{}` 上的属性，`node.attrs['data-*']` 不变 → 皇战真实代码 `games/clash-royale/src/main.ts:575-576` `el.dataset.dragged = '1'; setTimeout(() => { delete el.dataset.dragged; }, 70)` 后，`:518` `if (el.dataset.dragged === '1') return` 会一直读到 `'1'`，导致拖拽后卡牌点击被永久屏蔽【代码实证（JS 规范语义可判定），浏览器双跑复现待 M0b/M2】 |
| `compat/src/ui/tree.js:4728-4747,4025-4032` | `setAttribute` 无同值短路（`:4733` 无条件写并 `markDirty('style')`+`markDirty('layout')` `:4744-4745`）；`src` setter 同样无同值短路直接 `markDirty('layout')` 并 `startImgLoad`（`:4030-4031`）；`LAYOUT_CLASSES`（`:2295-2314`）用正则 `/\.([A-Za-z0-9_-]+)/g` 把任何含布局属性规则的选择器里所有 class 名（`:2300-2302`）都加入全局集合，`ClassList.add/remove` 命中即 `markDirty('layout')`（`:872,878,884,890`） | 同值重复写属性或只影响非布局规则的类名（如纯 `z-index`/颜色状态类碰巧出现在某布局复合选择器中）也会误标 `layout` 脏，引发无谓重排与 L3 误回退；audit 回退探测必须按解析后的实际受影响属性判脏，废除全局 `LAYOUT_CLASSES` 误伤（详见 `05`） |
| `compat/src/dom/shim.js:500-520` | `getComputedStyle` 在 `element && element.style ? element : root`（`:501`）把**没有 `.style` 的假对象静默回退成根节点 `root`**；`:519` 调 `resolveComputedStyle(target, rules, variables)` 而非直接读缓存 `_computed` | 假普通对象外壳传进 `getComputedStyle` 不会报错而是返回根节点样式（错得更隐蔽）；`resolveComputedStyle` 每次新建 `{ ...INITIAL_STYLE }` 并全量匹配规则、末尾才与 `_computedStale` 比值（`tree.js:3605,3774-3783`），反复调用 `getComputedStyle` 全跑级联 |

#### 懒实例化真 `UINode`：直字段工厂 + 特殊标签初始化（ADR-008）

- **选用 `Object.create(UINode.prototype)` + 直写字段工厂**：产出对象原型就是真 `UINode.prototype`（`UINode` 定义于 `compat/src/ui/tree.js:3983`），`node instanceof UINode` 为真、`_listeners`（`:4003` 初始化为 `new Map()`）/`_classes`/原型 getter 方法全部可用；字段由工厂直接赋值，不走 `setAttribute`/`className`/`innerHTML` 等 setter 链（避开 setter 的 `markDirty`/`invalidateComputed`/`recordStyleMutation` 副作用；B4 实测 setter 克隆加速比仅 0.82–1.0×，`docs/ARCHITECTURE-AND-VISION.md:91`）。
- **为什么拒绝假普通对象外壳**：假 `{ style: ..., classList: ... }` 普通对象不仅过不了 `instanceof UINode`、缺 `_listeners`/`_classes` 内部槽（`tree.js:4003` 及事件分发对 `_listeners` 的读取 `tree.js:4848-4859`），还会在 `getComputedStyle` 里被 `shim.js:501` 因 `.style` 形状不符而**静默替换为 `root`**。假外壳在 DOM 游戏里埋雷太深。
- **特殊标签初始化铁律（直字段工厂必须处理的例外）**：不能对所有标签无脑只写几个公共字段——
  - **`<canvas>`**：基线 `document.createElement('canvas')` 走 `createCanvasNode`（`compat/src/dom/shim.js:796`），绘制依赖 `node.attrs.canvasRef`（`src/page/scene.js:284`【代码实证】）；工厂对 `canvas` 必须复用基线 canvas 节点创建器（或完整初始化其 `canvasRef`/context 字段）后挂接桥字段。
  - **`<img>`**：`complete` getter 读 `IMG_READBACK_STATE.get(this)`（`compat/src/ui/tree.js:4033-4035`【代码实证】），`src` 赋值触发 `startImgLoad`（`:3873,4031`）并管理加载完成回调；工厂对 `img` 必须初始化对应的读回状态条目，并保留正确的相对路径解析与 `complete`/`naturalWidth`/`naturalHeight`/`currentSrc` 等价语义（基线 PR #234 已补部分读回，见 `docs/ARCHITECTURE-AND-VISION.md:248`，audit 桥在其上补齐同值不重载与解析器顺序，不另造一套状态 WeakMap 脱离兼容）。
- **身份缓存与共享冻结 `_computed` 同形状**：实例槽 → `UINode` 用 `WeakMap`（或以 `UINode` 弱引用/双向登记在离屏销毁时清理的 Map，防桥对象循环持有导致实例槽永不释放）维护唯一身份：同一槽多次查询返回**同一个** `UINode` 对象，游戏挂在该对象上的闭包事件监听与 `dataset` 引用保持有效。静态样式可共享模板级**冻结 `_computed`**（不可变、不挂节点私有引用），但对象形状必须与基线 `_computed` 完全一致，包含非枚举/内部字段 `important`（`Set`，`tree.js:3623-3625` 与 `shim.js:521` `computed.important || new Set()` 实证）、`_vars`、`_inheritsColor`（`tree.js:2841` `style._inheritsColor === false` 实证）、`_currentColorRaw`（`05` 核对精确枚举属性描述符后冻结）【代码实证（部分字段）＋未证实待验（完整描述符一致性 M1 单测）】。
- **`attachCompiledSubtree` 直链挂接与脏源时机**：在基线 `TREE_MUTATION_SUSPEND`（声明 `compat/src/ui/tree.js:55`，记录器内检查 `:92`，`innerHTML` setter 使用范例 `:4474-4479`）大于 0 的保护下，直接把懒实例化的节点链入 `_children` 并设 `parentElement`（`UINode` 构造器完整自有字段清单见 `compat/src/ui/tree.js:3984-4017` 与 [`DECISIONS.md`](DECISIONS.md) ADR-008，包括绝不可漏的 `style = new Style(this)`（`tree.js:3992`）与 `classList = new ClassList(this)`（`:3993`）；`appendChild` 实现见 `:4529-4548`），绕过 `appendChild`（`:4529`）的逐项副作用（如 `APPEND_INVALIDATES_COMPUTED` 分支 `:4541-4542` 与 `_paintSource`/`PAINT_SOURCES` 登记 `tree.js:5194-5195`），避免离屏预建子树挂到 `root` 时被当成「新插入 DOM 源」触发整片重收。**时序铁律**：在 IR 实例首次渲染收集/实例批建立完成前，**不清**相关节点的 `_paintSource` / `PAINT_SOURCES` 标记（或提供等价首帧兜底全量同步），防止既没进首帧实例批又把 `_paintSource` 清掉造成「永远画不出来」；`syncPseudoElements`（`tree.js:2667`）与 `syncedLayoutVersion`（`boot.js:1758`）在桥接版本上保持同一代次协议。细节与四个必补钩子（`getComputedStyle` 干净直读 `_computed`、把 `:5073-5078` 递归清后代 `_computed` 改成按规则 rev + media/container 纪元 + 继承签名懒校验等）见 `05`。
- **`innerHTML` 桥：骨架指纹 keyed reconcile + 有边界的合并**：
  - 键 = **骨架指纹**（模板字符串中的插值 `${...}` 替换为占位符后的静态骨架哈希）+ **目标 tag** + **上下文指纹**（父模板 ID / 关键选择器上下文版本）。同键命中同模板时做 **keyed reconcile**：保留已有 `UINode` 身份、闭包事件监听与 `dataset`，只按槽位更新文本/属性/图片字段，不整段 `this.textContent = ''; parseFragment...`（对照基线 `:4463-4464,4470-4477` 清空重建模式）。
  - **同帧多次写合并的收益实证与边界**：皇战 `openDeck()`（`games/clash-royale/src/main.ts:242-245`）先调 `renderDeck()` 再调 `showScreen('deck')`，而 `showScreen` 在 `name === 'deck'` 分支又调 `renderDeck()`（`:229-230`）【代码实证：单次 `openDeck` 连续两次全量重建卡组 DOM】；「建 568 个元素」为按单次 `renderDeck` 静态结构推算 284 个元素 ×2 的静态推算值（见 `02` §1.3）【估算/推断，非浏览器插桩计数】。audit 桥可把这连续两次对同一容器的同步 `innerHTML` 写合并为最后一次提交。**但三条边界绝不可合并跨越**：
    1. **几何强排读边界**：主游戏源码共 **9 处** `void x.offsetWidth` 强制同步读（`games/clash-royale/src/main.ts:714`；`games/brick-breaker/src/main.ts:493,510`；`games/boxhead/ui/hud.js:49,190`；`games/crossy-road/src/main.ts:253`；`games/random-dice/src/ui/hud.ts:270`；`games/fruit-ninja/src/main.ts:255,319`）【代码实证；另有 `games/crossy-road/src/sound-test.ts:108,141` 2 处，合计全仓扫描 11 处】——游戏正是靠这行强制重启动画/重排，若跨它合并把前后两次 DOM 状态压成一次，动画触发与读盒全部失效。任何同步布局读（`offsetWidth`/`offsetHeight`/`clientWidth`/`getBoundingClientRect`/`getComputedStyle` 非缓存路径）到达时，桥必须先 flush 该次 DOM 状态并同步布局。
    2. **`focus` 边界**：两次写之间若发生 `focus()`/`blur()`，focus 事件序列与 `document.activeElement` 在 Chrome 中是同步可观察的，跨 focus 合并会丢 `focus`/`blur` 事件，禁止跨 focus 边界合并。
    3. **事件/副作用边界**：监听器回调同步观察 DOM（如 `MutationObserver` 记录语义——基线 shim 的 observer 实现与 Chrome 差异见 `05`/`08`）、`img` 加载事件顺序、自定义元素/脚本副作用（9 款游戏以普通 DOM 为主，具体 P0/P1/P2 API 面清单见 `05`）到达时不得跨越合并。

### 3.9 三级回退（L1 / L2 / L3）与熔断状态机

详细状态表、事件/DOM P0 契约与 `tierCounts` 字段规范见 [`05-DOM-BRIDGE-AND-FALLBACK.md`](05-DOM-BRIDGE-AND-FALLBACK.md)。

| 层级 | 名称与执行体 | 处理范围 | 进入条件（触发器） | 退出/迁移条件 | 复杂度与硬约束 |
|---|---|---|---|---|---|
| **L1** | **槽位直写**：`runtime/` SoA 字段补丁 + 字形 run 更新 + G0 相对盒平移（零内核调用、零 `metaOf`、零全树级联） | 模板已覆盖且变化命中预编译字段偏移/反向索引的槽位更新：颜色/进度/圆角/背景参数、定宽封闭（`intrinsicWidthIsolation`）文本槽值、状态 `statePatch` 切换、纯 transform/透明度、G0 键匹配的平移 | 初始 `mountIR` 默认态；脏槽经属性→字段映射表判定为 `FIELD`/`GEOM` 或 G0 可平移 `LAYOUT` | 遇到非封闭文本宽变化、G0 miss 的局部布局字段、`--var` 扇出引起局部布局重算 → 仅把受影响槽降 **L2**（同帧其余槽仍可留在 L1）；遇到超闭包变更 → 受影响子树升 **L3** | L1 定宽数值 HUD 硬门：`kernel_step` 次数 = 0、canvas `measureText` 次数 = 0、单槽 JS ≤0.05ms（M1） |
| **L2** | **反向索引局部依赖重算 + 局部 LK2 布局**：在 IR 会话独立 `tree_key` 上直写 LK2 给锁定 `kernel_step` | 结构骨架仍属已识别模板（或局部可映射），但出现变量扇出局部依赖重算、非定宽文本布局、局部 `LAYOUT` 样式变化、需 LK2 Delta 局部求解的变更 | L1 无法证明 G0/固有宽封闭命中；样式/变量变更落在离线变量反向索引与选择器闭包表内 | L2 盒结果回写 SoA 后槽位回到正常实例批（后续小改动重新走 L1）；遇到超闭包结构增删、未建模 CSS 规则/动态 `<style>`、`firstLine` 等无 Delta op 且局部 Full 不适用、L2 协议错误恢复失败 → 升 **L3** | 探测与扇出 O(变更槽数 + 反向索引扇出条目数)，禁全树重算/全树签名；`tree_key` 与 L3 完全隔离 |
| **L3** | **子树回退原 typora v2 管线**：由 `bridge/` 为该子树维持真实完整 `UINode` 子树与独立旧管线布局/collect/draw 会话 | 含运行时动态 `<style>`/未预编译选择器组合、模板外任意 DOM 结构重构、未支持 `filter`/伪类/布局特性，或被熔断钉住的组件子树 | L2 也无法闭合差异；IR 装载/哈希校验失败时的安全兜底；熔断触发后的强制归宿 | 子树**离屏**或离开交互主路径后可重置熔断计数；子树状态重新稳定且重新通过局部等价准入检查后才允许回迁（未熔断时） | **必须隔离 `tree_key` 会话**（独立 key 前缀池，绝不与 L2 共用）；L3 输出与同帧 IR 实例批**按 z-order / 绘制序正确合成**（L3 子树作为一段有序绘制片段插入顺序 IB，不跨越其上下兄弟乱序）；L3 子树内 DOM 读回/事件仍走真 `UINode` 契约 |

**回退探测与熔断铁律（M2 硬门）**：

1. **O(变更槽数) 探测**：每次 DOM/属性/class/style 写操作，桥只根据本次变更的键（属性名、class 名、变量名、标签、结构变更位置）查离线倒排/反向索引表得到候选受影响槽位集合，复杂度只与变更条数和该键的扇出列表长度成正比；**严禁**为探测「有没有超出 IR 闭包」而每帧遍历全树、比较全树序列化签名或读取 `innerHTML` getter（它返回 `textContent`，`tree.js:4460`）。探测不到闭包内确定的键（未知属性/动态属性名/未登记自定义变量名）按保守规则只标**对应子树**需检查，不因此升级全页面。
2. **熔断规则（精确口径）**：**同一个组件（以模板根实例槽 `instanceId` 界定）在滑动/固定 1 秒时间窗内发生 L3 回退次数 > 5 次（即第 6 次 L3 回退起）则触发熔断，将该组件钉在 L3 直至其离屏**【硬门数字：1 秒、>5 次（>5 即 ≥6 次）、钉至离屏】。熔断计时只由桥在「从 L1/L2 新降级到 L3 一次事件」时记一次（L3 状态持续存在不算每秒重复回退刷计数——规范细则 `tierCounts.l3Entries` 与持续帧数分列，避免计时器本身造出抖动回退，具体计数定义在 `05` 冻结并与 `06` 一致）。
3. **熔断期间**：禁止 L1/L2 回迁尝试覆盖该组件（防止在「模板频繁变动↔每次重试 IR 失败」之间每秒来回抖动造成双倍开销）；钉在 L3 后，L3 自身走原 v2 管线增量机制保证功能正确与 `pageerror=0`。
4. **遥测字段 `tierCounts`**：帧级/窗口级报告必须包含各层级实例/槽位计数（如 `tierCounts = { l1Slots, l2Slots, l3Slots, l1Patches, l2Steps, l3Subtrees, l3EntriesWindow, fuseTripped }` 与累计降级原因 Top-N），字段名与结构以 `05`/`06` 规范表为准。它是判断「M1/M2 达标到底是靠 IR 真跑还是偷偷全回退 L3 混过去的」的唯一防假证：M1/M2 性能门报告必须同时附 `tierCounts` 证明目标场景确实跑在 L1/L2 预算内【防假绿硬规则】。

## 4. 模块目录划分与单向依赖

### 4.1 目录职责表（含 2026-12-24 真实落盘状态）

截至 MS1 收口回填核对（`tower-base-20261224 = 142a554`，早期 M74 快照为 `58613f0`），`src/` 下**已有 26 个模块目录全部合入**（完整逐目录清单见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §2.1），`tools/` 下已有 **17 个工具目录**合入（含 M73 `tools/ms1`），自有 Rust 字体 crate `crates/audit-font-shaper`（M72）与布局内核 crate `crates/audit-layout-kernel`（M71，merge `142a554`）均已合入。注意**目录演进的双轨现状**：早期规范把运行期核心放在顶层 `runtime/`、DOM 桥放在顶层 `bridge/`、`src/` 仅作薄装配层；而实际代码全部落在 `src/<子模块>/`（`src/dom-bridge/` 已合入，顶层 `bridge/` 未建）。下表 A 列基础目录并汇总其余已合入目录（见表 A 补充），表 B 记录早期 `58613f0` 时点曾待合入、现均已合入主干的 MS1 收口项（M71 自有布局内核 crate、M73 MS1 harness 等），表 C 保留早期规划目标目录映射；最终合入状态以 `git ls-tree` 和 `git log` 为准。

#### 表 A：已落盘目录与文件（当前基线真实存在【代码实证】）

| 目录 / 入口 | 当前状态 | 核心职责与真实文件内容 | 严禁放入 / 边界注意 |
|---|---|---|---|
| `docs/` | 已建（白名单 **13 篇**） | 本目录 **13 篇**固定命名文档（`00`～`11` 与 `DECISIONS.md`；全项目另含根级 `README.md` 与 `AGENTS.md`，合计 15 个文档文件），非用户/Chief 明确批准不新增白名单外文档；只写中文正文 + 英文技术标识，论断标证据层级 | 不放生成报告、截图、trace JSON（正式报告放 `reports/`，临时产物写 gitignored 的 `verify-output/`/`out/`）；不建 `docs/02-ir.md` 之类别名文件 |
| `src/ir/`（M14） | **已落盘**（4 个 `.mjs`，32 个 IR 单测全绿） | 纯数据二进制与槽位基础库：`bytes.mjs`（纯 JS UTF-8/UTF-16、LEB128 与定长 `writeVarint5At`、`ByteReader`/`ByteWriter`、`readF32` 等顶层函数）；`container.mjs`（`AIR1` 容器 28B 固定头 + 20B 目录项 + 4B 对齐零填充、`buildContainer`/`openContainer`、零拷贝 `viewF32`/`viewU32`/`viewU16`/`viewU8` 等、UTF-16 字符串池 `buildStringsSection`/`decodeStringPool`/`getString`）；`slots.mjs`（`applySlotOps`、`mergeDirtyRanges`、`cloneInstanceBlock`，opcode `SET_F32=1`/`SET_U32=2`/`SET_I32=3`/`APPLY_STATE_PATCH=4`/`SET_VISIBLE=5`）；`lk2-patch.mjs`（90 键 `STYLE_FIELD_KEYS`、`patchNodeIds` 5B 槽原位补丁、`patchFrameAndViewport`、`validateLk2Header`/`validateTypedStyleRecord`） | 严禁 `eval`/`new Function`；不依赖原生 `TextEncoder`/`TextDecoder`；只读包内 `ArrayBuffer` 不得原地 patch（LK2 补丁须先拷入 wasm `alloc` 内存，见 `02` §8.5） |
| `src/lk2/`（M22） | **已落盘**（已合入主仓 `audit` HEAD `3d3929d`，4 个 `.mjs`） | L2 LK2/LKO2 直写与 wasm 会话：`frame.mjs`（LK2 头与 typed `StyleRecord` 90 键编码、Full/Delta 帧编码 `compileFullFrame`/`compileDeltaFrame`、NodeRecord/TextBundle 规范化与 varint5 槽模板）、`result.mjs`（LKO2 头 `peekLko2Header` 与盒结果直读预分配 SoA `readResultToSoA`/`createResultSoA`，状态码 OK/RESYNC/PROTOCOL_ERROR 处理）、`session.mjs`（`Lk2Session`/`createLk2Session`：固定有界 `tree_key` 池（默认 `DEFAULT_L2_POOL_SIZE=8`、前缀 `'ir:l2:'`）、每次 `alloc` 拷贝调用 `kernel_step`、样式/文本 ID 注册与 Full/Delta 管理、`tree_key` 隔离校验）、`style-font-id.mjs`（`font_metrics_id` FNV-1a32 / L2FS1 规范元组计算，与锁定基线同源） | 不 import 桥或 `compiler/`；在 `src/lk2` 面向外部基线 wasm 的路径中每次 `kernel_step` 新 `alloc` 拷贝（基线 `from_raw_parts` 释放输入；自有内核零拷贝 ABI 见 ADR-021）；不得与旧 v2 管线共用 `tree_key`（INV-11～INV-13）；已合入主干（含本 MS1 快照 `58613f0`） |
| `src/ir-loader/`（M27） | **已落盘**（已合入主仓 `audit` HEAD `db919d6`，5 个 `.mjs`） | AIR1 模板包构建与装载校验：`format.mjs`（`sectionType` 常量、stride/字段偏移、`EXPECTED_SCHEMA_HASH`/`SPEC_VERSION` 等）、`build-sections.mjs`（`buildTemplatePackage` 构建 AIR1 sections 并自检 round-trip；同时提供 `packDefaultFields`/`unpackDefaultFields`）、`load-template.mjs`（`validatePackage`/`isValidPackage`/`openTemplatePackage`/`openTemplateDescriptors`/`materializeStateOps`）、`patch-codec.mjs`（16B statePatch entry 编解码与 `decodeSlotMinMax` f32 解码）、`index.mjs`（统一导出） | **loader 内部不维护 `irStats`、不自行回退 L3**：校验失败抛异常或 `isValidPackage` 返回 `false`，由外层捕获回退并计数；当前已实现的校验子集与未校验字段（如 `SEC_ENV_BIND` stride/reserved）见 [`02-IR-SPEC-AND-SLOTS.md`](02-IR-SPEC-AND-SLOTS.md) §8.7.3；`templateId` 为不透明 u32 数值键 |
| `src/reconcile/`（M24） | **已落盘**（已合入主仓 `66bd6a1`，3 个 `.mjs`） | `innerHTML` keyed reconcile 纯函数规划与骨架解析（DOM 无关、零运行时 import）：① `skeleton.mjs`：纯 JS HTML fragment 分词/解析（`tokenizeHtml`/`parseHtml`/`parseTemplate`）、HTML 实体解码 `decodeHtmlEntities`、内联 style 按括号/引号安全切分（`splitCssDeclarations`/`parseInlineStyle`）、模板计划编译与 `shapeKeysOfPlan` 形态键、槽位数据求值与渲染辅助；② `reconcile.mjs`：`planReconcile(oldTree, template, slotData, options)` 产出不可变虚拟节点快照（稳定身份 `node.id`）与 diff ops（`reuse`/`updateText`/`updateAttr`/`updateClass`/`updateStyle`/`insertBefore`/`remove`/`moveBefore`/`replaceNode`/`fullReplace`，keyed 重排用 LIS 最小移动，不满足快速条件或拓扑变时显式 `fullReplace` 回退）、`coalesceWrites(queuedWrites)` 同帧合并（遇到 `barrier` 标记强制切断批次、绝不跨 barrier 合并）；③ `snapshot.mjs`：虚拟树辅助（`collectNodeRefs`/`indexNodesById`/`findNodeById`、`treeStats`、`treeFingerprint` 长度前缀无歧义指纹） | 当前为 DOM 无关的规划器与合并器，**不直接持有或修改 `UINode`**：把 ops 应用到真实 `UINode`、维护 `UINode` 身份/监听/`dataset` 与在几何读边界触发 flush 的执行适配由外层 DOM 桥（M36 `src/dom-bridge/`）实现；严禁跨 `offsetWidth`/`focus` 等 barrier 合并（INV-08） |
| `src/runtime/`（M20） | **已落盘**（7 个 `.mjs`，纯 Node 可测） | 保留态运行时核心（**7 文件真实职责**）：① `templates.mjs`：模板描述符规范化 `normalizeTemplateDescriptor`、5 个字段区（`f32`/`u32`/`i32`/`u16`/`u8`）默认值块与槽位/补丁操作数校验、`createTemplateRegistry` 注册表（字符串 `templateId`）；② `instances.mjs`：`InstanceStore` 实例记录池与空闲槽复用、按模板默认块初始化各 TypedArray `views`、句柄解析 `resolveHandleRecord` 与 `mountInstance`/`unmountInstance`；③ `dirty.mjs`：`DIRTY_LAYOUT=1`/`DIRTY_GEOM=2`/`DIRTY_FIELD=4` 通道位与 `DirtyTracker`（脏标记与 `mergeDirtyRanges` 区间汇总）；④ `geometry.mjs`：G0 相对盒服务（`relativeRect`/`absoluteRect`/`setOffset`/`getOffset`，guard 校验 `widthChanged`/`advancesChanged`/`metricsRev`/`rootPx` 的 `canUseG0`/`g0MissReason`/`resolveG0Route` 与 `hitTest`；逐步 `Math.fround`，验收按 ≤0.5px 盒容差，不承诺跨路径 f32 bit 相等）；⑤ `slots-update.mjs`：`createRuntime` 门面与槽更新入口——`updateTextSlot` 当前实现为**定宽同宽 L1**（要求 `intrinsicWidthIsolation===true` 且注入的 `advanceProvider` 返回宽度等于当前槽宽，才 intern 文本写 `contentFieldOffset`，否则返回 L2 原因码；同文本早退 `writes=0`），另有 `updateProgressSlot`/`updateVisibilitySlot`/`updateStateSlot`/`updateGeometryOffset`/`fallbackToL3`；⑥ `fallback.mjs`：`TierController` 记录各槽层级与 L3 回退时间戳环形缓冲（`L3_WINDOW_MS=1000`、`L3_PIN_THRESHOLD=5`，1 秒 >5 次熔断钉住）；⑦ `metrics.mjs`：`FALLBACK_REASON_CODES`（12 项）与 `createMetrics`（`tierCounts`、槽写入与回退计数） | 不 import 桥或 typora 源文件，底座/host 能力经构造参数注入；**注意边界**：当前 `updateTextSlot` 本身做定宽同宽 L1 准入与槽写入，字级 advance/kerning 缓存与 pen run 规划由**已合入的 M26 `src/text-l1/`**（merge `c4d6edf`）提供并经 `advanceProvider` 注入对接；G0 内核外局部布局与 VB 上传器也不在此目录闭环（分别由已合入的 M28/M48 与 M62/M65 等模块承担） |
| `prototypes/batch/`（M21） | **已落盘（原型，非正式运行包）** | WebGL2 矢量实例批 A 原型：`app.mjs`（WebGL2 实例绘制与 GL 计数包装主程序）、`instance-layout.mjs`（208B stride 布局与字段更新打包）、`instance-pool.mjs`、`param-table.mjs`（32×8 RGBA32F 参数纹理）、`clip-intern.mjs`（数值 `clipSetId` intern）、`shader-source.mjs`（含 `texelFetch` 渐变与圆角/环着色器）、`scene-spec.mjs` 与 `index.html`/`fixture.html`/`fixture.css` | 仅作批渲染机制原型验证；其实测（draw=6 达成原型目标，但单槽 JS 0.1060/0.1150ms、局部 `maxDelta` 186/166 未达 M1 门）不得冒称完整 M1 或产品 `mountIR` 达标 |
| `tools/` | **已落盘 17 个工具目录**（早期 16 个 + M73 `ms1`；最初三项为 `m0`、`m0b`、`m1`） | `tools/m0/`（`analyze.mjs` 即 `npm run m0:template-scan` 入口，及 `template-scanner.mjs`、`css-deps.mjs`、`skeleton.mjs`、`paths.mjs`）；`tools/m0b/`（`run-probe.mjs` 与 `lib/` 原版 Chrome DOM 写入采样探针）；`tools/m1/`（`run-batch-prototype.mjs` 批 A 原型执行与像素对比脚本）；其余 14 个已合入目录为 `harness`/`compiler`/`bench-baseline`/`mountir`/`repro`/`pixel-gates`/`golden-compare`/`state-baker`/`lk2-baker`/`font-baker`/`text-batch`/`aot-bundler`/`css-state-compiler`/`ms1`（逐项见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §2.2） | 不随游戏运行包分发；只写 `audit/reports/`（正式报告）或 gitignored `out/`/`verify-output/` 及自有临时目录，绝不写 `games/`、`typora-wt-audit/`；`.team/` 下仅按纪律创建/改名锁文件本身 |
| `reports/` | **已落盘 14 个报告目录** | 当前 `reports/` 下共 **14 个报告目录**：`m0a`（`M0A-REPORT.md`、`m0a-results.json`）、`m0b`（`M0B-RUNTIME-REPORT.md`、`runtime-clash-royale.json`、`runtime-boxhead.json`）、`m1`（`BATCH-PROTOTYPE-REPORT.md`、`batch-prototype.json`）、`compiled-ir`（M37）、`baseline`（M34，两次 `windowValid=false`）、`mountir`（M35）、`divergences`（M33）、`pixel-gates`（M47）、`golden-selftest`（M57）、`state-patches`（M50）、`lk2-prebake`（M51）、`font-bake`（M56）、`text-batch`（M58）、`ms1`（M73 正式六道闸报告，`ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`）（实时以 `ls reports/` 为准） | 引用报告数字必须连同口径与证据标签（M0a 为静态【估算】，M0b 为原版 Chrome DOM 功能采样非计时窗，M1 为单夹具原型实测，M34 `windowValid=false` 仅作参考，M35 为非独占参考窗，MS1 六道闸为纯 Node 自检非 M1/M2 硬门通过）；`audit-lab` 通过其 `tools/refresh.mjs` 收集本目录数据——**M38 多报告收集与 M46 `#/m0b`、`#/experiments` UI 均已合入**，当前 `audit-lab/data/report.json` 已含 **5 条 `experiments`**（m0b 采样、m1 批原型、m1-mountir 原型、divergences 差异、四块基线）与顶层 `m0b` 节点 |
| `test/` | 已建并随模块扩展（含 `kernel`/`font-shaper-rs`/`ms1` 等 44 个测试子目录） | 纯 Node `node --test` 测试：`smoke.test.mjs` 及 44 个功能测试子目录（含 `ir`、`runtime`、`lk2`、`ir-loader`、`reconcile`、`kernel`、`font-shaper-rs`、`ms1` 等）；MS1 收口实测全量 `npm test`（带 `AUDIT_TYPORA_ROOT`/`AUDIT_GAMES_ROOT`）**1214 pass / 0 fail / 0 skip**，`test/ms1` **10 pass / 0 fail / 0 skip** | 默认测试**不启动浏览器/Playwright**、不访问网络、不做 `npm install`；需要 `../typora-wt-audit` 或 `../games` 的集成测试在缺外部目录时明确 skip（不得让独立 clone 的基础 `npm test` 红）；跨平台文本比较统一规范化 LF（M39 `.gitattributes` 与 LF 测试修复已合入主仓） |
| 根文件与产物目录 | 已建 | 已建：`package.json`（`name=audit`, `type=module`, `private=true`（仅防误发 npm，GitHub 仓已按 ADR-022 公开为 `public`）, `license=PolyForm-Noncommercial-1.0.0`（与主仓 `LICENSE` 正文一致）, `engines.node>=20`, `scripts.test='node --test'`, `scripts['m0:template-scan']`）、`typora-baseline.json`、`.gitignore`、`README.md`、`AGENTS.md`、`LICENSE`。本地产物目录 `node_modules/`、`out/`、`verify-output/`、`.cache/`、`*.log` 由 `.gitignore` 忽略 | `.gitignore` 不得加 `docs/`、`*.md`、源码目录或离线 IR 数据资源扩展名；禁止 `git add -f` 把 gitignore 的产物塞进提交 |

#### 表 A 补充：MS1 快照 `58613f0` 已合入的其余 `src/` 模块（均已落盘【代码实证】）

> 下表所有目录在 `58613f0` 树内真实存在；运行时 `.mjs` 经扫描均为 **0 个 `node:` 导入**。完整 26 目录逐项清单与单文件职责见 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §2.1。

| 已合入目录（来源任务） | 核心职责 | 边界注意 |
|---|---|---|
| `src/text-l1/`（M26）、`src/text-pack/`（M53）、`src/font-shaper-rs/`（**M72 已合入**） | `text-l1`：`AdvanceCache`/`FontGenerationController`/`penRun` 与 `createTextAdvanceProvider`；`text-pack`：`TexInstance`（128B）打包与字形图集索引；`font-shaper-rs`：自有 Rust `audit_font_shaper.wasm` 的 `loadFontShaper`/`FontShaper`（advance/kern/`buildTextBundleAdvances`/对接 `AdvanceCache`） | `font-shaper-rs` 配套 `crates/audit-font-shaper/dist/audit_font_shaper.wasm`（105,858 B）已入库；仅支持直接双字形 pair kern/GPOS `kern`，复杂 shaping 需显式路由/回退 |
| `src/layout-l2/`（M48）、`src/lk2-pool/`（M69）、`src/layout-scheduler/`（M28，**已合入**，merge `80a7b2b`） | `layout-l2`：`createLk2LayoutBridge`（当前面向 `src/lk2` LK2 会话）；`lk2-pool`：`NodeIdAllocator` 与 `tree_key` 租约池安全；`layout-scheduler`：`LayoutScheduler`/`createLayoutScheduler` G0/L2 路由、同步几何读 flush | `layout-scheduler` 用等级编码 `DIRTY_FIELD/GEOM/LAYOUT`，与 `src/runtime/dirty.mjs` 位掩码之间须经 `src/contracts` 显式转换；自有 Rust 内核接入 L2 属下一阶段集成工作（ADR-021） |
| `src/dom-bridge/`（**M36 已合入**，merge `4340498`）、`src/reconcile-ir/`（M63）、`src/event-geometry/`（M54）、`src/scroll-controller/`（M60）、`src/template-matcher/`（M64） | `dom-bridge`：`innerhtml-bridge`/`value-guards`（含 `dataset` `deleteProperty` 修正）/`attach-subtree`（懒 `UINode` 身份缓存）/`computed-cache`/`events`；`reconcile-ir`：`classifyFragmentUpdate` 与 `commit-coalescer`；`event-geometry`：指针路由 `createPointerRouter` 与同步几何读守卫 `createSyncReadGuard`；`scroll-controller`：`ScrollCoordinator`；`template-matcher`：运行时模板形态匹配 | **M36 DOM 桥已合入主干**（早期「开发中」已过期）；纯 Node 单测已覆盖，但真游戏 Chrome P0 100% 行为对拍属 M2 未做项 |
| `src/field-mapper/`（M49）、`src/package-validator/`（M67）、`src/contracts/`（M61） | `field-mapper`：样式→字段/VecInstance 偏移映射、渐变参数行 `GradientParamTable`、`compileComputedFields`/`buildStatePatchTable`；`package-validator`：`validateAir1Bytes` 包与 manifest/schema 校验（含 `SYNTHETIC_SLOT_OFFSETS_MODE` 合成槽偏移警示）；`contracts`：脏掩码/等级互转与坐标系常量 | M37 初始 `reports/compiled-ir` 的 `synthetic-layout-v1` 产物仍须由校验器/消费者识别警示，不能把合成偏移当真实绘制偏移 |
| `src/render-plan/`（**M25 已合入**，merge `6fa2d4a`）、`src/scene-assembler/`（M62）、`src/gpu-uploader/`（M65）、`src/perf-gate/`（M68）、`src/fallback-policy/`、`src/transition/`（M52）、`src/viewport-env/`、`src/reconcile/`（M24） | `render-plan`：`batchKey`/`order`/`order-ib`/`visibility`（M25 评审中的矩形坐标约定混淆已修复并配回归测试）；`scene-assembler`：场景组装与脏字节批次合并；`gpu-uploader`：VBO 脏区间上传、`instrumentGL` 区分 UI 与 Three；`perf-gate`：`evaluateM1Gates`/`evaluateCleanWindow`/批摊薄计时；`fallback-policy`：L3 熔断诊断与冷却恢复；`transition`：状态过渡插值 | 全部已合入并有对应 `test/` 测试；M2 浏览器熔断与 M1 正式 `windowValid=true` 硬门仍待正式窗执行 |

#### 表 B：MS1 收口批次合入项（早期 `58613f0` 时点曾列待合入，**现均已合入 `tower-base-20261224`**）

> 早期列在「开发中/评审中」的 M22～M28、M33～M40、M46～M70 等模块**均已合入 `58613f0`**（M34/M35/M47/M50/M51/M57/M58 报告亦已落盘；注意 M34 报告结论是两次 `windowValid=false`）。M74 撰写时点仍在分支上的 M71、M73 以及后续 M74、M75 现均已合入主干（下表记录主干 merge 与实测状态，实时以 `git log` 与 `git ls-tree` 为准）：

| 规划/任务目录（相对 `audit/`） | 当前真实进度（收口回填） | 目标核心职责 | 红线 / 关联规范与实测边界 |
|---|---|---|---|
| `crates/audit-layout-kernel/`、`kernel/session.mjs`、`test/kernel/`（M71） | **已合入主干**：merge **`142a554`**，M71 分支最终提交 **`25fd181`**（`25fd1810a130f9a548fd27fa8f40b7ba6347e21a`；早期 R1 交付 tip `bedb1c7` 之上又合入 `62da6f9`/`2a99457`/`25fd181` 评审修复） | 按 ADR-021 把 `c8b2f04` 布局求解核心移植进 audit 自有 crate（保留 PolyForm 出处注释、不编译 `v2.rs`、不改算法语义），配自有零拷贝持久共享内存 ABI（`audit_session_free` 释放会话）与 browser-safe `createAuditKernelSession` 绑定 | `dist/audit_layout_kernel.wasm` **677,514 B**（sha256 `f43bf2e27a9c80e8f98d1bfa4ca1ae7265db5d663e570f9dce2a37c45e5bf7c6`）随库直接加载，`target/` 永不入库；`cargo test --offline` **45/45**，无外部变量 `test/kernel` **24 pass / 0 fail / 0 skip** |
| `tools/ms1/`、`test/ms1/`、`reports/ms1/`（M73） | **已合入主干**：merge **`7cc4dcb`**（分支头 `83b3d26`）；正式报告已由 `run-ms1-audit.mjs` 在主干生成落盘 | MS1 端到端组装胶水 `pipeline.mjs`（场景 A–D）、自有内核适配器 `rust-kernel-adapter.mjs` 与六道闸脚本 `run-ms1-audit.mjs`（产出 `ms1-audit-results.json` 与 `MS1-AUDIT-REPORT.md`） | 六道闸正式结论以 `reports/ms1/MS1-AUDIT-REPORT.md` 与 JSON 为准：闸 1/2/3/6 `pass`（闸 3 `l2Mode=real-lk2`、GL 为 mock；闸 6 `unexpected=0`）、闸 4 `evidence-collected-with-scope-limits`、闸 5 `open-items-documented`；`test/ms1` **10 pass / 0 fail / 0 skip**；纯 Node 运行，未启动浏览器，**不等于 M1/M2 硬门全过** |

#### 表 C：早期架构规范的目标目录（部分职能已迁移到 `src/` 下，其余待建）

| 目录 / 入口 | 阶段定位 | 核心职责（放什么） | 严禁放入 / 严禁依赖 |
|---|---|---|---|
| `compiler/` | 早期规划路径；离线扫描在 `tools/m0/`（已合入），离线 AIR1 编译器 M37 已合入在 `tools/compiler/` | **离线** Compiler / Harvester：源码创建点与模板变体扫描、CSS 选择器/外部依赖闭包静态求值、伪元素展开、属性→字段偏移与脏级映射生成、变量反向索引与 `statePatch` 生成、字体指纹与 advance/kerning 表预烘、AIR1 二进制编码 CLI | **严禁被任何运行时代码 import**；产物进包而本目录源码零进运行包（构建扫描门验证） |
| `runtime/` | 早期规范路径；当前运行时核心已落在 `src/runtime/`（见表 A） | 早期规划的保留态运行时核心全集（IR loader、SoA、固定 VB/IB、三通道脏队列、G0、L2 LK2 编解码、批 A/批 B/stencil 渲染、三个 pass 岛、`mountIR` 核心）。**当前已落盘子集在 `src/runtime/` 与 `src/ir/`**，LK2/render-plan/layout-scheduler 见表 B | 运行期核心（无论最终在 `runtime/` 还是 `src/runtime/`）**不 import 桥或 `compiler/`**，不直接读 `window`/`document` 全局，不直接 import typora 源文件（底座经注入 adapter） |
| `bridge/` | 早期规范路径；keyed reconcile 规划器 `src/reconcile/` 与 DOM 桥主体 `src/dom-bridge/`（M36）**均已合入 `src/` 下**（表 A 与表 A 补充），顶层 `bridge/` 目录本身未建 | **DOM 兼容桥与 L3 回退执行体**：`UINode` 懒实例化直字段工厂（含 `img`/`canvas` 专用初始化）、身份缓存、`attachCompiledSubtree`、Proxy 钩子与同值短路、精确脏判定、`getComputedStyle` 快路径、调用 `src/reconcile/` 的 ops 应用到 `UINode` 并守卫 barrier flush、事件 P0 契约修正、L3 隔离 `tree_key` 会话接管/回迁/按序合成 | 不修改 typora 源文件；不绕过运行时接口直接改 VB/GL 缓冲；不做每帧全树遍历探测；不把 shim 已知 bug（`innerHTML` getter 返回 `textContent`、`dataset` 无 `deleteProperty`）当正确行为复制 |
| `src/` 装配层与 `src/adapters/` | `src/` 下已有 26 个功能模块目录合入；统一公开入口 `src/index.js`、`src/adapters/` 目录、`src/web/`、`src/wx/` 仍待建；`mountIR` 页面级原型已合入在 `prototypes/mountir/`（`createMountIRPageApi` 暴露 `window.mountIR`，M35 已合入） | **薄装配层、内核与平台入口**：`src/index.js` 对外公开入口（导出产品化 `mountIR` 与实例生命周期接口，产品化装配待后续立项）；内核/字体直接由自有 crate 绑定（`kernel/session.mjs`、`src/font-shaper-rs/`）与窄接口注入，外部只读 oracle/兼容适配集中在窄 adapter（见 §5）；`src/web/` 与 `src/wx/` 平台入口 | 运行模块不得深层 import typora 内部实现路径（当前 `src/` 26 模块实测 0 个 `node:` 导入、不 import typora 源码）；装配层不重复实现槽位核心算法 |
| `benchmarks/` | M0b/M1 起建（规划，尚未落盘） | 可复现基准定义：场景描述与轨迹参数、固定交互脚本输入数据、预算阈值配置（标注 `confirmed` 状态与来源报告 sha）、正式基线原始统计摘要 JSON 与 `windowValid` 元数据留档 | 不放手改或无来源 PNG 充 golden；对 Chrome 的 golden 只读引用锁定基线官方 `golden/` 或按 `06` 采集并记录 sha256；大体积临时输出写 `verify-output/` |

### 4.2 单向依赖图（防环与零工具进包）

```
离线世界（不进入任何运行包/游戏 bundle）：
  tools/（已合入 16 个目录：m0/m0b/m1/harness/compiler/state-baker/lk2-baker/font-baker/
        aot-bundler/css-state-compiler/repro/golden-compare/pixel-gates/text-batch/bench-baseline/mountir）
     ──► tools/compiler/（M37 已合入）与 tools/state-baker/（M50）、tools/lk2-baker/（M51） ──► 共享 IR 常量/schema（src/ir/）

运行世界（Web / wx 共用核心；src/ 26 个模块目录均已落盘，自有内核 crate 按 ADR-021 归属 audit）：
  src/index.js（统一产品装配入口仍待建；页面级 mountIR 原型已合入在 prototypes/mountir/，M35）
     ├──► 自有布局内核 crate：crates/audit-layout-kernel/dist/audit_layout_kernel.wasm + kernel/session.mjs
     │    （M71 已合入主干 merge 142a554，wasm 677,514 B；ADR-021；不再强依赖外部 layout_kernel.wasm）
     ├──► 自有字体度量 crate：crates/audit-font-shaper/dist/audit_font_shaper.wasm（已合入）+ src/font-shaper-rs/
     │    （产出 TextBundle.advances 与 AdvanceCache resolver）
     ├──► 外部只读 oracle（仅测试对拍 / L3 兼容参照，不在主路径强依赖）：typora-wt-audit 的 layout_kernel.wasm
     │    （sha256 锁定）与 compat 参照（ADR-021 降级为只读参照物）
     ├──► 桥层（src/dom-bridge/ M36 已合入 + src/reconcile/ M24 + src/reconcile-ir/ M63，早期规范统称 bridge/）
     │        └──► 运行时核心（src/runtime/ + src/ir/ 已合入）
     └──► src/ir-loader/（M27）+ src/package-validator/（M67）+ src/lk2/（M22）+ src/layout-l2/（M48）
          + src/layout-scheduler/（M28 已合入） ──► src/ir/（bytes/container/slots/lk2-patch）

横切反向调用唯一合法形式：依赖注入（接口回调）
  运行时核心（src/runtime/）在构造时接收 hostHooks / provider（如 advanceProvider、
  queryDomHandle、syncRectReadback、enterLegacySubtree 等由装配层注入的实现），
  运行期核心源码中绝不 import 桥层、tools/ 或 typora 内部文件。
```

用静态 import 扫描脚本（已部分落于 `test/runtime/source-scan.test.mjs` 等纯 Node 测试，运行包级扫描纳入 M1 `tools/`）验证：对运行期核心目录（当前 `src/runtime/`、`src/ir/`，以及主工作树已合入的 `src/lk2/`、`src/ir-loader/` 等）与桥层源码做 import 解析，断言运行期核心无桥/`compiler/` import，且最终运行 bundle 源码中不含 `compiler/` 与 `tools/` 路径字符串（「Editor/Compiler 零进包」硬约束与根仓 `docs/ARCHITECTURE-AND-VISION.md:86` 原则一致）。注意：早期规范写「`runtime/` 不 import `src/`」是指不 import `src/` 下的**装配层/adapter/桥模块**；当前 `src/runtime/` 引用同级兄弟目录 `../ir/slots.mjs`（同属运行期纯数据核心）不违反该分层意图，但最终目录命名统一后须同步静态扫描规则。

## 5. 与 typora 底座的调用边界与 adapter 原则

### 5.1 五类 adapter 契约表

> **ADR-021 边界更新**：运行期布局内核与字体度量已收归 audit 自有 crate（`kernel/session.mjs` 的 `createAuditKernelSession` 与 `src/font-shaper-rs/index.mjs` 的 `loadFontShaper`），不再强依赖外部 typora 内核 ABI。下表五类接口契约中，`kernel-adapter` 的外部 wasm ABI 契约**降级为只读 oracle 对拍/未迁移兼容桥专用**；对仍引用外部 typora `compat/` 能力的 adapter（cascade/dom-node 等 L3 或离线参照用途），代码引用仍须集中于窄 adapter 并只读使用基线，不修改 `typora-wt-audit` 任何文件。

| adapter / 内核接口 | 消费的底层能力（自有 crate 或基线 c8b2f04 参照） | 调用阶段与调用方 | 严禁调用 / 严禁依赖 |
|---|---|---|---|
| 自有内核绑定 `kernel/session.mjs`（ADR-021 主路径；外部 oracle 对照用 `src/lk2/session.mjs`） | **主路径（自有）**：`crates/audit-layout-kernel/dist/audit_layout_kernel.wasm`（677,514 B，0 import）的 `audit_session_new`/`audit_session_free`/`audit_input_*`/`audit_style_*`/`audit_aux_*`/`audit_step`/`audit_output_ptr`/`audit_output_stride`；`mountTree`/`updateDelta`/`dispose`。**只读 oracle 对照（外部）**：`layout_kernel.wasm`（733,959 B，sha256 `28cc01e7…c526`）的 `alloc`/`kernel_step`/`result_ptr`（仅测试对拍或显式 L3/兼容会话） | 运行期 L2 布局：自有绑定内部执行 `ensure_capacity`→用最新 `memory.buffer` 建视图写入→`audit_step`→一次 `Float32Array.set` 拷入 SoA；`dispose` 显式调 `audit_session_free` 释放会话。外部基线 wasm 仅由测试或显式 L3 oracle 会话加载 | **自有 ABI**：禁止跨 `memory.grow` 缓存旧 `ArrayBuffer` 视图；禁止对共享缓冲指针调 `free`/`from_raw_parts`；禁止把 `opacity`/`visibility`/`zIndex` 送进布局样式 Upsert；移植 Rust 算法禁止手改语义凑像素。**外部 oracle ABI（仅对拍时）**：禁止重复传同一指针给 `kernel_step`（`lib.rs:43` `from_raw_parts` 二次释放 UB）、禁止跨帧持有 `result_ptr` 视图；wx 装载 `.wasm` 规则见 `07`（`WXWebAssembly.instantiate` 包内路径无 `?v=`，或 `arrayBuffer` instantiate 兜底） |
| `cascade-adapter.js`（规则与选择器） | 基线 CSS 规则解析产物（`compiled.rules` 等结构）、`resolveComputedStyle` 规则匹配语义（`compat/src/ui/tree.js:3604-3622`）、`candidateRulesForNode` 候选分桶逻辑（`:3615`）与 `matches` 语义 | **主要在离线 `compiler/`**：静态求值模板在指定伪状态/断点变体下的样式闭包与外部依赖集合；运行期仅 L3/桥内未建模局部经 `bridge/` 间接使用 | L1/L2 热路径禁止每槽调用 `resolveComputedStyle`（`tree.js:3604` 每次全量重算并在 `:3787` 调 `syncCssAnimations`）；禁止修改基线模块级 `ACTIVE_RULES`/`ACTIVE_VAR_DEFAULTS` 全局状态（若需隔离规则集用独立实例/编译器上下文，不污染游戏正在用的 shim 全局规则表） |
| `glyph-adapter.js`（位图字形与度量） | 位图字形光栅与图集 cell 基础能力（`src/text/glyphs.js:518` `cellFor` 光栅语义、`:645` `lineQuads` 的 quad 输出结构参考）、canvas `measureText` 度量上下文（`src/text/measure.js:652-677` 所在 ctx 与度量项） | 运行期字体指纹抽样校验（受控少量 `measureText`）与字形图集光栅补充；`TextSlot` 正常 L1 只查 `fontKeyId` 字级缓存 | 禁止在 L1 文本更新中调 `prefixAdvancesOf`（`measure.js:652` 逐前缀 `slice`+`measureText`）或 `metaOf`（`text-batch.js:74`）；禁止绕过 `fontGeneration`/`metricsRev` 代次键复用旧字体图集 cell |
| `gl-primitive-adapter.js`（GL 原语与像素语义） | 圆角/椭圆解析覆盖率与 AA 规则（`src/gl/renderer.js:17`）、混合状态语义（`:2298-2307` 的 `blendFuncSeparate`/`blendFunc` 分支语义与 `directPresent` 预乘处理经验）、`u_uvClamp` 边框盒 UV clamp 参数语义（`:2418`）、`nativeControlVisualFor` 原生控件视觉纯函数（`src/page/range.js:724`，供原生 input 子槽复用） | 运行期 `runtime/` 渲染器初始化 shader 或取共享原语函数时由 `src/` 注入 | 不调用 `renderer.draw(item, ...)` 的按 item uniform draw 主入口做矢量批 A（那是逐 item draw 来源）；不直接复用基线 `runCache`/`buildRun`/`clearRuns`；不改动与游戏 Three 共享的默认 VAO 或低纹理单元约定（独立 VAO 隔离参考 `renderer.js:2336-2340`） |
| `dom-node-adapter.js`（`UINode` 原型与结构底座） | `UINode` 类与原型 getter（`compat/src/ui/tree.js:3983`）、`ClassList`（`:867`）、`document.createElement` 特殊分支参考（`compat/src/dom/shim.js:794-799`）、`TREE_MUTATION_SUSPEND` 计数机制（`tree.js:55,92`）、`syncPseudoElements`（`:2667`）、`layoutVersion`（`:3406`）、img 加载/读回辅助（`:3873,4033-4035`） | `bridge/` 通过注入的该 adapter 懒实例化 `UINode`、读取/维护 `_children`/`parentElement`/`_computed` 等内部字段与伪元素同步 | 禁止调 `innerHTML` setter 做批量实例化（`tree.js:4461`）；禁止在桥热路径调 `invalidateComputed()` 全子树递归清缓存（`:5078`）；禁止依赖 `innerHTML` getter（`:4460` 返回 `textContent`）做读回校验；不得直接改基线全局 `LAYOUT_CLASSES` 集合（`:2290`）影响同页 L3 或其他引擎实例——桥内自建精确脏表 |

### 5.2 五条横切 adapter 原则

1. **接口窄化与可替换**：每个 adapter 只暴露 5–15 个明确方法，返回纯数据/数值缓冲/函数句柄，不向 `runtime/` 泄漏 typora 可变的全局缓存 Map 或内部 observer 实例引用。需要跨模块共享的对象（如 `UINode` 实例）按契约借用而非拥有，所有权注释写清。
2. **单一真值不双写**：`_computed`、规则版本、字体 `metricsRev` 等概念若在桥与基线之间共存，必须有**单一同步源与代次戳**（例如桥以 `metricsRev` + 自建 `ruleEpoch` 做键，不把自改 `_computed` 写回基线节点后指望基线不清理它）。基线 `resolveComputedStyle` 在 `tree.js:3783` 会覆写 `node._computed`——因此 audit 桥给 IR 模板缓存的冻结 `_computed` 若挂在 `UINode` 上，L3 接管该子树时必须显式失效/切换为该子树自有级联结果，不能混用模板共享引用（细则 `05`）。
3. **打包新鲜度与 sha256 核验**：如 adapter 需把基线 `compat/src/...` 源码经 esbuild 打成独立模块供浏览器/wx 装载，**每次构建都从锁定的 `typora-wt-audit` 源码现打**，记录输出 bundle 的 sha256，并在测试页加载前校验字符串特征（防 `template-gate.mjs` 式只打 runtime 不打 compat 的陈旧 bundle 假绿陷阱，`docs/ARCHITECTURE-AND-VISION.md:149`【代码实证（账本教训）】）。禁止直接读 `typora-wt-audit/out/` 下上次遗留的构建产物当作当前源码产物。
4. **不改基线源码与产物；自有 crate 重编纪律独立执行（ADR-021）**：任何 adapter/脚本绝不写 `typora-wt-audit/` 内任何文件，绝不在外部基线 `layout-kernel/` 里跑 `cargo build` 覆盖其入库 wasm（外部基线只锁定 sha256 作只读对拍参照）。自有 Rust crate 的构建只在 `audit/crates/<crate>/` 内执行（各 crate 带独立空 `[workspace]`），`cargo build --release --target wasm32-unknown-unknown` 后把产物拷回该 crate 自己的 `dist/` 提交；`target/` 与字体二进制绝不入库。如确需为探针生成临时 bundle，输出目录必须是 `audit/out/` 下带哈希子目录。
5. **显式失败优于静默降级**：adapter 在初始化时发现基线路径无 `kernel_step` 导出（如误指到未启用 v2 ABI 的旧 wasm）、`wasm.sha256` 与 `typora-baseline.json` 不符、或缺少必需原型方法时，**抛出带明确诊断的错误**；只有在明确的容错回退契约中（如 WebGL1 实例化不可用）才按预先设计好的后端降级路径切换，并记录降级标志到遥测，绝不静默退回一个性能差 10 倍还假装 IR 成功的路径。

## 6. 关键不变量清单（INV-01 ～ INV-20）

以下不变量贯穿全部模块，是代码评审、单测与里程碑门必须反复核对的红线：

| 编号 | 不变量陈述 | 违反时的直接后果 | 核验方式（单测 / 工具 / 门） |
|---|---|---|---|
| INV-01 | `games/` 下所有 tracked 文件与 submodule 指针零改动；`audit/` 之外的外部基线（`typora-wt-audit`、根 `typora/`、根 `docs/`、`.team/` 业务文件）零写入 | 破坏「不改游戏源码」与只读基线承诺；污染对照组 | 每次门与提交前 `git -C games/<id> status --porcelain` 为空、主根 `git submodule status` 对应 gitlink 无变动、`typora-wt-audit` `git status --porcelain` 为空 |
| INV-02 | IR 文件是纯数据二进制：不含 JS 可执行代码串、不使用 `eval`/`Function`，解码器只构造 typed array/DataView 视图 | 微信 JSVM 审核/运行失败；引入代码注入面 | IR 编码器单测扫描 payload 结构 + 运行 bundle 静态禁 `eval(`/`new Function` 正则门（允许误报白名单严格审查） |
| INV-03 | IR 装载前必验 `version`、`schemaHash`、`engineHash`（绑定布局内核构建哈希/ABI 版本——自有 crate 演进后以自有 wasm sha256 与 ABI 版本号登记，凡显式声明绑定外部 oracle `28cc01e7…c526` 的对拍包才校验该外部 sha256——与样式 schema_rev=2）、字体度量源/字体指纹（`fontHash`/`metricsRev`）基准与 DPR 策略字段；任一不匹配**拒载**该 IR 并走安全回退 | 用旧内核/旧字体度量/旧偏移解释新二进制 → 静默错排或越界读 | `test/` 构造篡改任一 header 字段的二进制，断言 loader/validator 全部拒绝且不抛未捕获异常、不产出半初始化实例（注意：自有内核 `dist/` 更新时必须同步核对 IR 包头/清单的内核哈希绑定策略，防止旧 IR 被新 ABI 误解码） |
| INV-04 | 实例槽位身份由 `(instanceId, generation)` 唯一确定；回收槽重用时递增 `generation`；SoA 槽位地址固定不随绘制顺序搬移 | 延迟回调/旧引用打到复用槽造成 ABA 串数据；重排时指针失效 | 槽位池单测覆盖回收复用与旧 generation 句柄拒绝；静态断言 VB 槽偏移仅由 `instanceId` 计算 |
| INV-05 | 绘制顺序严格等价 CSS 发射序：服从非定位/定位两桶与树序规则（`src/page/scene.js:4405-4407`）、负 z `_textPassOnly` 补画序（`scene.js:4064-4067`）、`nativeControl` 紧随序；不跨屏障（不同 `clipSetId` 上下文需切换 stencil 处、pass 岛边界、`opacity` 组边界、`backdrop` 前后）重排合批 | 出现「文字透到卡片上」「半透明叠错序」类渲染 bug（基线曾真实发生，`scene.js:4402-4404`） | 内部两臂停稳像素 `delta>4=0`/`maxDelta≤2` + 对 Chrome `paint`/`blob` 门；合成 `batchKey` 排序单测覆盖负 z/nativeControl/屏障交错 |
| INV-06 | 每个进入映射表的 CSS 属性在 `02` 映射表中有唯一确定的字段偏移与脏级（`LAYOUT`/`GEOM`/`FIELD`）；映射表未收录的属性/选择器特性一律保守按未建模处理（触发局部 L2/L3 检查），不得静默忽略 | 改了属性画面没刷新（脏漏报）或脏级偏低引发错盒 | `test/` 对 `STYLE_FIELD_KEYS` 90 键与样式表属性全集做映射完备性扫描；随机属性变更 fuzz 与旧管线停稳盒/像素对拍 |
| INV-07 | 脏队列消费复杂度 **O(变更槽数 + 实际扇出条目数)**；严禁每帧全树遍历找脏、严禁每帧拼全树字符串签名或调 `innerHTML` getter 读回比对 | 大 DOM 下回退探测本身吃掉 M1/M2 帧预算；`innerHTML` 返回 `textContent` 造成误判（`tree.js:4460`） | 构造 1 万槽树只改 1 槽，统计脏探测访问槽数 ≤ O(1) 常数上界（遥测计数断言）；源码扫描禁在帧循环调 `innerHTML` |
| INV-08 | 同一槽同一字段同帧多次写只应用最终值一次，但 `img.src` 真实加载、`focus`/`blur` 事件与跨几何读（`offsetWidth` 等）前的同步状态**绝不合并丢失或跨越重排** | 动画重启动画丢失（主游戏 9 处 `void offsetWidth`）、图片事件时序错、`focus` 状态错 | 单测模拟「写 A → 读 offsetWidth → 写 B」与「写 A → focus() → 写 B」，断言桥在两个边界各 flush 一次且事件顺序与 Chrome 一致（M1/M2 浏览器双跑复核） |
| INV-09 | 定宽封闭（`intrinsicWidthIsolation`）数值 HUD 槽的 L1 更新：`kernel_step` 调用次数 = 0、canvas `measureText` 调用次数 = 0、单槽 JS ≤ 0.05ms（M1 硬门） | 无法兑现 HUD 高频更新零布局零测量承诺 | 包装计数 `kernel_step` 与 canvas `measureText` 上下文方法 + 高精度计时单槽循环测量；M1 报告附原始样本分布（非只报均值掩盖尖刺） |
| INV-10 | `FIELD` 与纯绘制 `GEOM`（`opacity`、`zIndex` 顺序、颜色、圆角视觉参数）绝不进入布局内核的样式 Upsert（自有 `style_id` 样式池或旧 LK2 `OP_UPSERT_STYLE`）；只有映射为内核 `LAYOUT` 的样式字段才上传为布局样式记录（`transform` 等影响几何的变换字段按字段映射表规则区分处理，纯绘制态变更只写实例绘制层） | 对照基线 `style.rs:305-306` `changed_mask=0` 与 `v2.rs:1963-1965` 白写 style_idx/Undo 的空转税 | 样式编译/上传器单测：仅改 `opacity`/`visibility`/`zIndex` 时产生 **0 次**布局样式 Upsert 与 **0 次**布局 delta 调用（只更新实例绘制字段） |
| INV-11 | **布局会话输入合法性**：① 自有 ABI（ADR-021）：`node_id` 非 0 且 `<2^24`、`style_id` 先注册后引用、同 `style_id` 不同内容报错（协议错误返回 2 并置 `awaiting_full`，后续 Delta 返回 `RESYNC=1`，由 JS 用最新完整树限 1 次自动 Full 恢复）；② 旧 LK2 会话（仅外部 oracle/L3 兼容）：`NodeId` 满足 `id > high_water`、先 Upsert 后引用且 ID 非 0（基线 `v2.rs` 规则） | 触发协议错误（2）或 `RESYNC`（1），会话 `awaiting_full` 卡死或样式表无界膨胀 | 自有 `audit_step` 与 L2 编码器随机操作序列测试断言 `status===0`，RESYNC 注入验证限 1 次 Full 恢复不死循环 |
| INV-12 | **布局会话隔离与显式释放**：① 自有 ABI 用 `u32 session_id` 隔离会话树，组件销毁/页面退出必须调 `dispose`（内部调 `audit_session_free`）显式释放，不允许无淘汰永久驻留；② 若并存旧 LK2 兼容会话（`src/lk2`），仍须使用固定有界 `tree_key` 池且与 L3 旧管线 key 前缀永不共用 | 会话树驻留内存泄漏；IR 与 L3/外部 oracle 的节点 ID 命名空间互踩引发协议错误 | 循环挂载/`dispose` 1,000 次组件断言 `audit_session_count()` 回落不增长（M71 测试已覆盖 `session_free` 语义）；旧 LK2 会话保留 `tree_key` 池容量断言 |
| INV-13 | **wasm 内存与共享缓冲安全**：① 自有 ABI（ADR-021）：Rust 持久 `Vec` 持有输入/输出缓冲，**绝不 `from_raw_parts` 释放输入**；JS 每次写输入前先 `ensure_capacity` 并**基于最新 `memory.buffer` 新建 TypedArray 视图**（防 `memory.grow` 后旧 buffer detached）；输出在下一次 `audit_step` 前读完或拷入目标 SoA；② 仅外部基线 `kernel_step`（对拍 oracle 或 L3 兼容）遵循其 `from_raw_parts` 规则，每次独立新 `alloc` 并拷贝 | 缓存旧 `memory.buffer` 视图导致写 detached ArrayBuffer；错误释放共享指针导致 double free；跨步持视图读到串帧数据 | 多帧连续 `updateDelta` 压力单测（含超初始容量触发 `memory.grow` 场景）与 1000 次连续 delta 后输入 `capacity` 稳定断言（纯 `node --test` 即可跑，无需浏览器） |
| INV-14 | **文本度量同源与代次一致**：L1 文本布局 advance 与绘制 quad 笔位来自同一 advance/kerning 数据源；所有字宽/kerning/字形 cell/G0 缓存均绑 `fontGeneration`/`metricsRev`；指纹不命中时按字级 `(fontKeyId, codePoint)` 测量，禁逐前缀 `slice` | 布局宽与绘制宽不一致导致文字拉伸或重叠（对照 `glyphs.js:669,735`）；字体晚到后新旧字宽混用 | 单测模拟 `fontGeneration` 递增后旧缓存全部不可命中；对拍布局总 advance 与 `lineQuads` 同源 x 序列偏差 ≤0.5px 门 |
| INV-15 | **`clipSetId` 内容等价性**：`clipSetId` 为裁剪形状链规范化后的数值 intern ID；`clipSetIdA === clipSetIdB` 当且仅当两条链的矩形/圆角/变换数值序列等价（含边框半径各分量），intern 过程无哈希碰撞混桶（同桶做精确数值复核） | 把数值引用比较换成错误 intern 会造成 A 元素被 B 元素的裁剪框错误裁切 | intern 表单测覆盖同内容不同数组引用必同 ID、差 0.01px 圆角/半径必不同 ID（或精确 ID 区分规则明确）；绝不退回 `lastClips === clips` 数组引用判断 |
| INV-16 | **pass 岛闭合与合成语义**：三个 pass 岛外不创建通用段缓存纹理；岛 ① 内 FBO 内像素存储与合成混合模式严格匹配预乘约定（无 `srcA²`）、组内闭合才合成；岛 ② 严格按 `bgEpoch` 与元素边框盒 `u_uvClamp` 采样且不跨 backdrop 前后合批；离屏目标均带有效 `DEPTH_STENCIL` attachment | 半透明组 alpha 通道按 `srcA²` 偏低、背景场景透出过多（RGB 为单次 `srcA` 预乘，不是 RGB 重复乘方、也不是颜色变深）、backdrop 采样旧背景或串邻框颜色、stencil 裁剪静默失效（基线 `page-baseline.json:11` 教训） | 岛级像素单测场景（半透明多层叠加、相邻两 backdrop、圆角裁剪 backdrop）对 Chrome 全过 `paint`/`blob`/`inkMass`/≤0.5px 盒门 |
| INV-17 | **`UINode` 身份与类型真实性**：经桥查询得到的元素节点均为 `UINode.prototype` 实例（`instanceof UINode === true`），同一实例槽懒实例化返回同一对象引用；`_listeners`、`ClassList`、`dataset`（含 `deleteProperty` 陷阱修正）与 `style` 读写接口完整；`canvas`/`img` 特殊初始化不缺失 | 游戏 `instanceof` 判断失败、闭包监听丢失、`getComputedStyle` 静默读 `root`（`shim.js:501`）或 `delete dataset.x` 失效 | `test/` 桥工厂单测断言原型/身份缓存/`delete dataset` 后属性真消失（纯 Node 即可测 Proxy 与字段！）；M2 与 Chrome P0 行为对拍 100% |
| INV-18 | **Compiler 与工具零进运行包、无外部源码越界写**：运行包依赖图不含 `compiler/`、`tools/` 与开发期 Node 模块；运行包无 `warm-manifest` 网络请求；产物只写 `out/`/`verify-output/`/`.cache/` | 包体膨胀、微信 JSVM 报错（`FS permission denied` / `eval` 禁用）、污染外部只读目录 | 构建后静态扫描工具断言运行包 import 图不含 `compiler/`/`tools/`、源码字符串无 `warm-manifest`；包体字节检查 fail 级 |
| INV-19 | **回退与熔断确定性**：L3 切换同一子树同帧只切换一次并按 z-order 与 IR 批合成；同一组件 1 秒内 L3 回退 **>5 次**立即钉在 L3 至离屏，熔断期内不尝试 L1/L2 回迁；离屏后重置熔断 | 频繁抖动在 L1/L3 间乒乓导致比纯 L3 更慢且画面闪烁 | 状态机单测（纯 Node 注入虚拟时钟）精确测试 1 秒内第 5 次不熔断、第 6 次熔断、熔断后触发 L1 条件仍保持 L3、模拟离屏后解除熔断 |
| INV-20 | **双口径与证据诚实**：任何性能报告同时含峰值 `frameMs` 与点击→完整上屏总墙钟、实际 renderScale/DPR 回读、`windowValid` 原始字段、`tierCounts`（证明跑在 L1/L2 而非偷跑 L3）、GL 包装计数（标明剔除 Three 方式）；golden 全部溯源原版 Chrome | 用分片单帧假峰值或偷跑 L3 混出「达标」、用非 Chrome 参考图自证 | `06` 报告 schema 校验脚本检查必填字段齐全，缺任一必填字段或 `windowValid=false` 直接判非正式结果 |

## 7. 待 M0b 干净窗 / M1 实证的不确定点汇总（不在总览阶段承诺结果）

为保证诚实分层，以下架构假设虽已给出实现路径与代码依据（部分已有静态扫描、原版 DOM 功能采样或单夹具原型旁证），但在完整 M1/M2 硬门实测前均为【未证实待验】，由对应里程碑裁决（最新进度对照 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md)）：

1. **组件 IR 覆盖与模板归因的工程收敛（M0a/M0b 覆盖实证已完成，闭环条件更新）**：M0a 静态扫描已给出 4 款与合并池最保守 Top-50 `templateSourceId` 覆盖率 100%（组数 ≤50 有饱和，非饱和最保守 Top-10/Top-20 为 58.82%/76.47%【估算】），统一门静态预判 4 款均支持继续组件 IR；M0b 原版 Chrome 采样进一步给出运行时 innerHTML 形态归因 `componentMatched`（clash 占总捕获写入 89.84%（可解析写入内占 99.39%，即 327/364 与 327/329）/ 可解析节点权重 98.74%（1877/1901），boxhead 可解析写入与节点权重均 100%）且 `unmatched=0`。但 M0b 仍有 9.62%（clash 空串清空）与 59.70%（boxhead 空串/纯文本）不可解析写入、clash `componentExtension` 中条件插值多出同级元素等拓扑差异（200 次 insertions 类 + 13 次 detail-stat 展开），且 L1/L2/L3 比例仍是【估算】。因此「静态形态匹配高覆盖」能否转化为「真实 `mountIR` 下 L1 高命中、低回退」仍需继续闭环（M24 reconcile 本体已合入主仓，M37 编译器已提交（合入流程中），仍需 M35 `mountIR` 原型与 M36 DOM 桥完成桥接与端到端集成后用带 `tierCounts` 的 M1/M2 实验验证）（若届时组件路线不成立仍按 ADR-005 评估收缩）。
2. **M1 冷挂载峰值 `frameMs ≤20ms` 与自有内核 L2 接入实际收益（ADR-021）**：M71 自有布局内核已合入主干 merge `142a554`（`audit_abi.rs` 去掉了外部 `kernel_step` 的每次 `alloc` 拷贝与 LKO2 字节解码，早期分支微基准 1001 盒输出读取从 LKO2 `readResultToSoA` 0.2663ms/帧降到共享 Float32Array 直读 0.0236ms/帧、约 11.3x，12 组盒对拍误差 0px，详见 `11` §11），但**尚未接入 `mountIR` 浏览器端到端正式窗实测**（M73 已完成纯 Node 场景 A–D 组装验收，闸 3 `l2Mode=real-lk2` 走外部 LK2 wasm + M48 bridge）。现有基线 `wasmMs` 中位 5.2/2.7/4.45/1.35ms（`00` §5.1）说明大头在外层 `prepMs`/`collect`/`runCache`，因此自有内核必须和离线 IR、`layout-l2`/调度器与实例批在 `mountIR` 中真实组装后，在 `windowValid=true` 干净窗实测冷挂载、L1/L2 调用计数与帧耗时收益（不再走「向 typora 上游提 borrowed ABI PR」路线，ADR-021 已在自有 crate 内解决 ABI 拷贝问题）。
3. **L1 定宽数值 HUD 单槽 JS ≤0.05ms（50µs）**：要求单次槽更新（含字级 advance 查表、glyph run 参数写入与 VB 局部标记）稳定在 50µs 以内；V8 首次执行优化编译与 GC 尖刺可能拉高 p95/max，M1 门统计口径（中位/p95/max 如何报告）按 `06` 统一执行，目标不得靠删测量样本洗绿。
4. **跨 item 字形批 B 的图集颜色与 `u_tint` 关系**：`cellFor` 键含 `fill`（`src/text/glyphs.js:525`【代码实证】），M1 必须先探明图集像素是预烘色 RGBA 还是 alpha 掩码，再确定白位图 tint 与预烘色直通的分流方式，避免彩色文字相乘变黑。
5. **矢量批 A ≤13 `vec4` attribute 与渐变参数纹理精度**：在覆盖四边圆角独立值、多色渐变索引、transform、裁剪集、阴影参数时是否真能在 ≤13 `vec4` 内装下而不丢精度，需 `03` 字段打包表与 M1 shader 编译验证。
6. **懒实例化 `_computed` 冻结共享与基线 `resolveComputedStyle` 覆写的共存边界**：基线 L3/旧级联路径会在 `tree.js:3783` 写 `node._computed = computed`、在 `:5073-5078` 递归置 null；桥接钩子的失效纪元与 L3 接管切换是否完全无遗漏，须 M1 钩子单测 + M2 真游戏 P0 100% 双跑对 Chrome 验证（ADR-011）。
7. **M2 冷卡组双口径（峰值 ≤20–25ms、总墙钟 ≤40–50ms）**：需在 `#254` 之后的新基线干净窗重测账本（M34 已执行两次正式窗但均 `windowValid=false`，报告已合入 `reports/baseline/`，`windowValid=true` 的新基线账本仍未达成；M19 `reports/m0b/` 是原版游戏 DOM 功能采样而非 typora 切屏计时窗）出来后再校准相对提升倍率预期；在拿到正式 `windowValid=true` 的 `c8b2f04` 账本前，对照分母仍只能引用标注为历史参照的 `eb90fb9` 账本，不得拿 M34 无效窗参考中位数当基线（H6 双口径同时报告）。
8. **微信小游戏平台的 WebGL2 可用面、`TEXTURE_2D_ARRAY`、无 `TextEncoder`、字体度量与真机 DPR**：详见 [`07-WEIXIN-PLATFORM-CONSTRAINTS.md`](07-WEIXIN-PLATFORM-CONSTRAINTS.md)；在未完成模拟器与用户真机亲验前，任何文档不得外推真机流畅（H5）。
