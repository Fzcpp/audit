# 04 · 布局与文本管线（计时边界、G0 平移、L2 LK2 直写与 TextSlot）

> 本文规定 `audit`（离线组件 UI 预编译 IR + 保留态实例批渲染 + DOM 兼容桥）在布局计时归因、G0 相对盒平移、L2 直写 `kernel_step`（LK2/LKO2）与文本槽（TextSlot）四条链路上的事实基线与硬协议。
>
> - **代码基线（统一）**：typora `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，`origin/main` PR #284），只读锁定工作树 `D:/Projects2027/lowpoly-game/typora-wt-audit`。除特别注明外，形如 `src/...:行号`、`compat/...:行号`、`layout-kernel/...:行号`、`perf-cases/...:行号` 均相对 typora 仓根，且全部已在上述 `c8b2f04` 文件上逐行打开核对。配置入口：环境变量 `AUDIT_TYPORA_ROOT`（默认解析到 audit 同级 `../typora-wt-audit`），锁定清单 `audit/typora-baseline.json`。
> - **游戏源码引用**：形如 `games/<id>/...:行号` 相对根仓（游戏根环境变量 `AUDIT_GAMES_ROOT`，默认 `../games`）。本文核对时的各游戏子仓 HEAD：clash-royale `e75e363`、boxhead `069f3d2`、brick-breaker `9ca408f`、sheep-sheep `df3e7e0`、crossy-road `ec2a5f6`、flippy-knife `a520d5b`、fruit-ninja `5d9b272`、metro-dash `ae025f3`、random-dice `127d783`。
> - **外部账本/报告引用**：`docs/ARCHITECTURE-AND-VISION.md`（截至 2026-12-24 09:36 的架构账本）、`HANDOVER-2026-12-24/`（02、03、05 等）与 `.team/work/...` 均为根仓/团队工作区只读资料路径，不是 typora 仓内文件；其中 `HANDOVER-2026-12-24/03` 关于 PR #279「待跑 A/B」的描述已过时，#279 正式干净窗 A/B 结论以 `ab-scroll-offset-cache.md` 裁决默认 OFF 为准（见 §2.4）。子仓 `typora-wt-audit/docs/` 文首 `136/192/198` 等旧判定集数字不作为本文依据。
> - **证据标签**：`【代码实证】` = 已在 `c8b2f04` 或指定游戏 HEAD 源码逐行核实；`【估算/推断】` = 基于代码机制与既有报告的设计推算，未在浏览器实测；`【未证实待验】` = 必须留待 M0/M1 实证闭环的不确定点。
> - **工程与仓库口径**：`audit` 目标仓为公开开源仓 `Fzcpp/audit`（`https://github.com/Fzcpp/audit.git`，**public**，ADR-022 由私有转公开），许可证 `PolyForm Noncommercial 1.0.0`（与主仓 `lowpoly-game` `LICENSE` 正文一致，`typora-wt-audit/LICENSE:1` 亦同源实证；`package.json` `private: true` 仅防误发 npm）。在 Tower 模式下作为本地集成分支 `tower-base-20261224` 的普通目录 `audit/**` 跟踪：不进根仓 `main`/`origin/main`、不改根仓 `.gitmodules`/`.gitignore`/gitlink、不触发 Pages CI；每次 Tower 合并后由 Chief 同步发布到 `Fzcpp/audit`（独立 git 历史），本地 `lowpoly-game/audit` 同时维护指向 `Fzcpp/audit` 的独立 `.git`。全程不改 `games/*` 源码。
> - **交叉阅读**：槽位与样式表见 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)，绘制合批与像素门见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)，DOM 读回/Oracle/三级回退见 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md)，里程碑硬门汇总见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md)，总体分层见 [01-ARCHITECTURE-OVERVIEW.md](01-ARCHITECTURE-OVERVIEW.md)；当前状态与路线图见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)，工程手册见 [10-ENGINEERING-HANDBOOK.md](10-ENGINEERING-HANDBOOK.md)，证据台账见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)（文档白名单共 13 篇 `docs/*.md`：`00`～`11` 与 `DECISIONS.md`，另含根级 `README.md` 与 `AGENTS.md`）。
> - **2026-12-30 状态指针（as-of base `6ac5cc6`，M263）**：当前运行链与产物以 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1l 为准（独立布局 dist **1,015,696 B / 37 exports**（M247 重建；M209 零拷贝 + M229 消费 UST1 side tables 双读 + M242/M247 abi-v3 handoff consumer/producer；abi-v2 40 / abi-v3 44 导出面）；统一核心 v1 1,722,438 B / 112 exports、ABI v2 `dist-v2` 2,293,158 B / 159 exports、**ABI v3 `dist-v3` 2,315,944 B / 175 exports（caps `0x1ffe`）**，Web/wx/tools 运行默认已切 `dist-v3`（M256）；布局字体 text-run authority M192 已合入）；下方 wave3 注记为 `91e94d153` 时点快照保留（上一轮 as-of `e415afee4` 快照见 §0.1k、`e6e223f7` 见 §0.1j）。
> - **2026-12-30 状态指针（上一轮，as-of base `e415afee4`，M246；已被上方 supersede，原文保留）**：当前运行链与产物以 [`09-CURRENT-STATUS-AND-ROADMAP.md`](09-CURRENT-STATUS-AND-ROADMAP.md) §0.1k 为准（独立布局 dist 1,015,999 B / 37 exports，M209 零拷贝 + M229 消费 UST1 side tables（双读 + legacy AIRS 保留）；统一核心 v1 1,655,589 B / 112 exports、ABI v2 `dist-v2` 2,197,205 B / 159 exports；布局字体 text-run authority M192 已合入）；下方 wave3 注记为 `91e94d153` 时点快照保留（上一轮 as-of `e6e223f7` 快照见 §0.1j）。
> - **现状对齐（wave3，2026-12-29）**：JS 布局（`js-layout.mjs`）与 LK2 JS 栈已物理删除（Phase E #274），运行链唯一 Rust ABI v2 布局内核（wasm 790,805 B / 37 exports，#273 flex 固有宽修复后）；wx FontAsset 已默认烘焙注入（#288）、Web boot FontAsset 选项归一化/转发已合入（#277/#278），FontAsset 字形栅格化仍走平台 canvas 族（Rsk-4）【未证实待验】。Chrome 复测（#273）fruit-ninja 菜单像素差已回落至 3.52%/3.24%（参考窗）。现时状态见 `docs/09` §0.1b / `docs/11` §0.1d【代码实证 + 报告实测，`windowValid=false`】。
> - **当前代码与实证增补**：`audit` 已合入 `src/ir/`（M14）、`src/runtime/`（M20）核心运行时与 M0b 原版 Chrome DOM 采样报告（M19），并继续合入了 `src/lk2/`（M22，外层 merge `abed457`）、`src/reconcile/`（M24，外层 merge `786bafd`）、`src/ir-loader/`（M27，外层 merge `0e855d9`）、`tools/compiler/`（M37，外层 merge `ac4458a`）与 `tools/harness/`（M23，外层 merge `fe3478a`），对应实现接口、M0b 文本/`--p` 实证与模块接口对接顺序见本文新增 **§8**（§7 保留原编号以兼容既有跨文档引用）。

---

## 1. 布局计时精确边界表

### 1.1 计时锚点与字段口径【代码实证】

v2 observer 主路径在 `src/layout/rust-backend.js:2087` 的 `runObserverPass(checkContainers, allowInitialFull)` 内。正常 Delta 趟的六个时钟采样点是：

- `passStarted`（`src/layout/rust-backend.js:2088`）→ `entriesBuilt`（`:2368`）→ `built`（`:2370`）→ `laid`（`:2378`）→ `applied`（`:2382`）→ `container` 回调结束（`:2385`），写入 `pushTrace`（`:2386-2401`）。
- 子计时映射在 `kernelTimingTraceFields`（`src/layout/rust-backend.js:1693-1701`）：`opsPrepMs`=`detail.opsPrepMs`、`encodeMs`=`detail.jsonEncodeMs`、`wasmMs`=`detail.wasmCallMs`、`decodeMs`=`detail.jsonParseMs`、`materializeMs`=`detail.materializeMs`，统一 `.toFixed(2)` 舍入（`:1695`，`pushTrace` 主字段舍入在 `:2035`）。

| 指标 | 精确起止与计算式 | 明确包含（代码锚点） | 明确不含 / 易混点 |
|---|---|---|---|
| `prepMs` | `entriesBuilt - passStarted`（`:2387`；Full 两路同式 `:2119,2157`） | ① `observer.takeInvalidations(root)` 与 records/overflow 读取（`:2089-2093`）、`viewportChanged` 比较（`:2094-2097`）；② 记录分类循环写入 `deepRoots/shallowTargets/structureParents/detachedRoots`（`:2178-2274`）、`deepList` 祖先去重与 `deepSet`/`insideDeepRoot`（`:2276-2301`）；③ `structureParents` 深度排序与 `buildDeep`（`buildRequest` 深建 `:1990-2004,2316,2338-2341`）/ `buildShallow`（`buildRequest` 浅建 `:1974-1989,2331,2335,2345`）、`seenEntryKeys` 路径去重（`:2304-2314`）、`detachedTop`/`removeList` 整理（`:2348-2361`）。`buildRequest` 内部含 `styleOf(node)`（`:600,1067`，注入自 `boot.js:1496` `compat.layoutStyleOf` 级联 + UA 补缺 + `_animatedStyle`/`inheritedAnimatedColorOf` 叠加，后者在 `compat/src/ui/tree.js:2944-2959` 可分配 `{...style}` 新对象）、`compactStyle`（`rust-backend.js:387-413`）与 `textBatch.request` 入队规范化（`deferBatch` `rust-backend.js:531` → `src/layout/text-batch.js:112-165`：`metaOf` 内 `cssStyleOf`/`fontSignatureOf`/`styleCompactKeyOf`、拼 `dedupeKey` 与 phase0 `lookupPreload` 查询 `:147-159`） | **不含 `passBatch.finalize()`**（`:2369`，计入 `textBatchMs`）；不含 `kernel.layoutDelta`（`:2371`）、`applyBoxes`（`:2381`）与 `afterLayout` 容器回调（`:2385`）。注意 phase0 `lookupPreload` 是在 `request()` 入队阶段调用的，故其拼键与查表成本落在 `prepMs`，不在 `textBatchMs` |
| `textBatchMs` | `built - entriesBuilt`（`:2388`；Full 两路 `:2120,2158`） | **仅** `passBatch.finalize()` 单次调用（`:2369`）：内部 phase0 预载结果分流（只消费 `request` 时已存入 `entry.preload` 的对象，`text-batch.js:175-193`）、phase1 `measure.beginMeasureBatch`（`text-batch.js:226`）、phase2 `measure.prefetchMeasureBatch`（`:245-246`，仅 miss 非空）、phase3 `measure.finalizeMeasureBatch`（`:255`，仅 miss 非空）、回填 `entry.result`（`:258-277`）与 phase4 执行 `applies` 回填闭包（`:286`） | 不含 `textBatch.request` 的规范化、`metaOf` 拼键与 `lookupPreload`（那些在 `prepMs`）；无 `passBatch`（未开 textBatch）时 `finalize` 不执行，`textBatchMs≈0` |
| `buildMs` | `built - passStarted`（`:2389`；Full 两路 `:2121,2159`） | `prepMs + textBatchMs`（同一组三点钟差值，数学上精确相加） | 不含 `kernelMs`、`applyMs`、`containerMs`。trace 三个字段各自四舍五入到 0.01ms（`:2038-2040`），打印值相加可能有 ≤0.01ms 舍入差 |
| `kernelMs` | `laid - built`（`:2390`；Full 两路 `:2122,2160`） | `built`（`:2370`）→ `kernel.layoutDelta`（`:2371-2377`，初始 Full `kernel.layout` `:2105-2109`、overflow Full `layoutDelta(reset:true)` `:2142-2148`）→ `laid`（`:2378`）的**完整 JS+wasm 包装全程**。在 `src/layout/wasm-kernel.js` 中 `layoutDeltaImpl`（`:6471-6483`）→ `layoutDeltaV2`（`:5810`）含：`opsPrep`（`:5849` 起，`opsPrepMs` 累计在 `:6353`，含 `createDeltaOpsPrepState`、remove 集合与 `deleteTopRemovalsBatch`、newNodes 循环 `prepareNodePayload`/`ensureStyleOp`/`ensureTextOp`（`:6121-6152`）、existing 循环 `extraKeyMatchesMeta`/`styleSignature`/`getOrCreateStyleId`/`SetText` 处理（`:6165-6349`））；`encode`（`buildDelta` `:6377-6434` 与 Full `buildFullFrame` 计入 `jsonEncodeMs`，`:6432,4920`）；`wasm`（`rawStep` 的 `wasmCallMs`，`:4931-4940`）；`decode`（`runStepBuilt` 中 `decodeOutputFrame` 计入 `jsonParseMs`，`:4951-4957`）；`materialize`（`decodedToResponseTimed` 计入 `materializeMs`，`:5334-5345`）；以及**残差**：`reconcileFullLiveNodes`（Full `:5353`、Delta reset/初始化 `:5830,5833`）、`treeFor`/`normalizeViewport`/`createDeltaOpsPrepState` 外层未单列部分、`sendV2` 自愈重试、`applyDeltaToLiveNodes`/`prep.commit`/`commitFull`（`:6443,5359`）、`needFull` 分支改发 Full（`:6356-6363`）与 `finally` 计数回写（`:6449-6453`） | `kernelMs` **不是纯 Rust 求解时间**：其内部仅 `wasmMs` 子项才进 wasm `kernel_step`，其余大量时间是 JS 的 `opsPrep/encode/decode/materialize` 包装。`applyMs`（`:2391`）不在 `kernelMs` 内（`B18-fixed-pipeline-audit.md:42-43` 亦核此边界）。残差计算式：`residual = kernelMs - (opsPrepMs + encodeMs + wasmMs + decodeMs + materializeMs)` |
| `applyMs` | `applied - laid`（`:2391`；Full 两路 `:2123,2161`） | 把内核输出盒/行写回 DOM 侧：`laid` → `applyBoxes`（`:2381`，入口 `rust-backend.js:1556-1560` 分流 `applySparseBoxes`/`applyFullBoxes`）→ `applied`。注意 **Delta 路径还包含 `syncLiveEntries(entries)`**（`:2380` 在 `laid` 与 `applied` 之间） | Full 路径的 `replaceLiveEntries`（`:2114`）与 overflow Full 的 `replaceLiveEntries`（`:2153`）在 `applied` **之后**，不计入 Full `applyMs`；两路径的 `removeLiveSubtrees`（`:2383`）与 `container` 回调（`runAfterLayout` `:2385`，单列 `containerMs`）均不计入 `applyMs` |
| `containerMs` | `container.ms`（`runAfterLayout` `:2070-2078`，`:2124,2162,2392`） | `options.afterLayout(root)` 回调（容器尺寸查询 `checkContainers`）自身耗时 | 回调若使计算样式失效，下一趟 `runObserverPass` 重跑 `build+kernel+apply` 的开销在**下一条独立 trace** 里，不在本趟 `containerMs` 内 |
| `boot.js` `lastFrame.layoutMs` | `paintStart - layoutStart`（`src/page/boot.js:2041`；`layoutStart` 在 `:2001` 调用 `runPendingLayout` 前赋值，`paintStart` 在 `:2012` 调 `scene.paint` 前赋值） | `runPendingLayout(forceLayout)`（`:1753-1865`）全程：① 早退检查 `pendingObserverInvalidations()`/`layoutVersion()`（`:1754-1758`）；② **scopes 规划**：`peekInvalidations`、`deriveHandCompositeCandidate`、`planV2DeltaLayoutScopes`（`:1774-1782`），或非 observer 分支 `layoutPlan`（`:1798`）；③ **`compat.layout` → `syncPseudoElements`**：`compat.layout`（`compat/src/layout/index.js:93-110`）第 `:95` 行先调 `syncPseudoElements(root)`（定义于 `compat/src/ui/tree.js:2667`），随后才 `backend.compute`（即上述 `rust-backend.js` 的 observer `runObserverPass` 1–3 趟或 Full `compute`，若抛错还可能走 `computeWithJs` 回退 `index.js:105-108`）；④ 布局源快照 `peekPaintSources` 与 `layoutSourceNodes` 收集（`boot.js:1842-1861`）、`clearLayoutSources`（`:1862`）；⑤ `runPendingLayout` 返回后到 `paintStart` 前的 `takePaintSources()`（`:2008`）与 `paintSources` 准备（`:2009-2011`） | **不含**输入回调里经 `flushLayout()` 同步执行的 `runPendingLayout`——那部分记 `lastSyncLayout.ms`（`boot.js:1836-1841`）与 `lastFrame.syncLayoutMs`（`:2048`，仅当本帧 rAF 内 `!layoutStart` 时非 0），对应 `syncMs` 口径；不含 rAF 前段的 `backgroundImages.scanDirty`（`:1991`，记 `scanMs` `:2047`）与 `scene.paint`（`paintMs`）。因此 `layoutMs ≠ prepMs + textBatchMs + kernelMs + applyMs`，也**远大于** `kernelMs` |
| `wasmMs`（`wasmCallMs`） | `finished - started`（`src/layout/wasm-kernel.js:4931-4935,4940`） | `api.alloc(frameBytes.length)`（`:4932`）+ 基于**新** `api.memory.buffer` 建 `Uint8Array` 并 `.set(frameBytes)` 拷入 wasm 线性内存（`:4933`）+ `api.kernel_step(pointer, frameBytes.length)`（`:4934`）整段。wasm 内部 `kernel_step`（`layout-kernel/src/lib.rs:42-45`）调 `v2::step`（`layout-kernel/src/v2.rs:2249-2312`）覆盖：LK2 解析与 typed StyleRecord 字符串 arena 分配（`v2.rs:662-663`）与 `decode_style_value_arena`、tag `String` 分配（`Reader::string` `String::from_utf8(bytes.to_vec())` `v2.rs:496-500`，`NodeRecord.tag` `r.string()` `:827` 并在 `NodeSlot`/`ParsedNode` 持有 `String`，如 `:803,1451,1800`）、事务 journal/回滚（`:2163-2176`）、布局求解与缓存/模板探测、`produce_output` 与 LKO2 `Writer` 编码（`:1214-1307`） | **不含** `api.result_ptr()` 与输出 `Uint8Array` 视图创建（`finished` 在 `:4935` 已取，视图在 `:4936` 建）；不含 `decodeOutputFrame`（那是 `decodeMs`）与 `materializeMs`。所以 `wasmMs` 含 **alloc+set 拷贝与 Rust 字符串 arena/tag String 分配**，不能当作「纯几何求解时间」（参照 `.team/work/perf/B18-wasm-fixedcost-split-50e8605.md:16`：deck 单帧 `step` 中 layout 求解约占 corr 49.6%，UpsertStyle 解码占 11.2%） |

补充精确事实【代码实证】：

1. **早退不推 trace**：`runObserverPass` 在 `!records.length && !viewportChanged`（`rust-backend.js:2173-2175`）和 `!entries.length && !removeList.length && !viewportChanged`（`:2363-2365`）直接 `return container.changed`，**不调用 `pushTrace`**。因此用 `__typoraLayoutTrace` 求和推 `layoutMs` 会漏掉空转/早退趟的开销。
2. **一帧多趟与外层包络**：observer 外层最多顺序跑 3 趟 `runObserverPass`（`rust-backend.js:2405-2407`：`changed` 容器查询变化触发第 2、3 趟），每趟独立推一条 trace；而 `boot.js` `layoutMs` 是整个 `runPendingLayout` 的单次总包络。反过来 `kernelMs` 也可能因 `layoutDeltaV2` 内部 `sendV2` 自愈重发或 `needFull` 回退 Full（`wasm-kernel.js:6356-6363`）包含多次 `kernel_step` 累计（`detail.kernelCalls` 计数在 `:4944`）。
3. **非 observer 路径 trace 字段少**：`rust-backend.js:2447-2498` 的非 observer 分支只推 `buildMs/kernelMs/applyMs`（无 `prepMs`/`textBatchMs`），且 `applyMs` 在 `:2474` 用 `performance.now() - laid` 现算（若容器两趟重排 `:2462-2467` 循环，这段窗口还跨过了中间所有重排的 `build` 与 `applyBoxes` 调用间隔）。做互斥归因只应使用 observer Delta 趟，不混非 observer 分支。
4. **绘制开销不在布局字段**：`frameMs = paintStart - frameStart` 内的 `tickMs`/`dirtyMs`/`scanMs`/`paintMs`（含 `collectMs`、`buildRunMs`/`drawMs`）在 `boot.js:2042-2047` 单列，均不含在上述 `prepMs/kernelMs` 内。

---

## 2. 统一互斥性能账本与验收门取舍

### 2.1 切屏峰值互斥五元组账本

统一账本口径【报告实证 + 统一口径】：**默认开 B5c+FSM-1，hflush1 off 臂 `eb90fb9`，`windowValid=true`，视口 390×844**。原始锚点见 `.team/work/perf/hflush1-ab-report-eb90fb9.md:8-18`（四块峰值 `frameMs` 中位 97.5/48.6/72.0/34.2ms，`syncMs` 10.9/9.3/6.0/5.7ms，`syncMs>16.7ms` 次数 0）。

| 指标（单位 ms） | 冷卡组 | 冷对战 | 稳卡组 | 稳对战 |
|---|---:|---:|---:|---:|
| 峰值帧 `frameMs` | 97.5 | 48.6 | 72.0 | 34.2 |
| `Lp = layoutMs - kernelMs` | 47.9 | 25.9 | 39.65 | 22.25 |
| `K = kernelMs` | 9.9 | 4.2 | 9.2 | 2.4 |
| 　其中纯 `wasmMs` | 5.2 | 2.7 | 4.45 | 1.35 |
| `C = collectMs` | 16.4 | 7.4 | 12.65 | 3.85 |
| `D = paintMs - collectMs` | 22.8 | 11.0 | 8.95 | 4.8 |
| 余量 | 0.6 | 0.2 | 0.6 | 0.1 |
| 峰值帧外 `syncMs` | 10.9 | 9.3 | 6.0 | 5.7 |
| rAF 对齐 / 观测间隙 | ~6.8 | ~13.9 | ~10.45 | ~14.2 |
| `row.t`（点击 → 见峰值帧） | 115.7 | 72.7 | 86.95 | 53.35 |

读账纪律【代码实证 + 统一口径】：

- **互斥关系**：`Lp + K` 对应 `layoutMs` 口径、`C + D` 对应 `paintMs` 口径，`K` 从 `layoutMs` 中拆出单列避免与外层 `layoutMs` 重复相加（旧审计已警告「不可把 `layoutMs` 与 `kernelMs` 相加」，`.team/work/perf/B18-fixed-pipeline-audit.md:13,49`）。
- **中位数不可严格逐项相加**：各分量在峰值帧样本上分别取中位并四舍五入，因此 `Lp+K+C+D+余量` 与 `frameMs` 中位、以及 `峰值 frameMs + syncMs + 间隙` 与 `row.t` 之间允许存在分位差与 0.01ms 舍入差（余量列已给出对应残差，纪律同 `B18-fixed-pipeline-audit.md:49,137`）。任何验收表必须同时列出原始中位分量与残差，禁止强行抹平后声称逐项恒等。
- **瓶颈归因结论**：四块场景里 `Lp`（级联 `layoutStyleOf`、text-batch `metaOf`/`styleCompactKeyOf`/`dedupeKey` 规范化、`apply`、scopes/伪元素等 JS 布局外围）全部大于纯 `wasmMs`（冷卡组 `Lp=47.9` vs `wasmMs=5.2`；稳卡组 `39.65` vs `4.45`）。`K` 里还有约 4.7ms（冷卡组 `9.9-5.2`）/4.75ms（稳卡组 `9.2-4.45`）是 JS 侧 `opsPrep/encode/decode/materialize` 包装而非 Rust 执行。这正是 `audit` 不走「继续微调 typora 样式键」而走「离线组件 IR 预编译样式与槽位 + 保留态实例批渲染」的原因（背景：8 组样式/段缓存微优化与 2 个原型共享探针在 `eb90fb9` 系均被正式 A/B 证伪，见 `docs/ARCHITECTURE-AND-VISION.md` §4 防回潮总结与 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md`）。
- **时点声明**：#254 `backdrop-filter` 右缘修复（squash `0425afe` 合入 `baae1cc`，默认开）后，**主线未重测这四块切屏四元组**；`eb90fb9` 账本只作立项前基线参照，**M0b 必须在锁定主线（含 `c8b2f04` 或 M0b 指定 sha）干净独占窗重测四块切屏后再当对照基线**（与 `06-QUALITY-GATES-AND-MILESTONES.md` 对齐）。
- **峰值与总墙钟严禁混用**（`docs/ARCHITECTURE-AND-VISION.md:103` 双口径诚实原则）：M2 真游戏 opt-in（clash-royale + boxhead 首选、brick-breaker 备选）硬门在 `windowValid=true` 下同时考核并同报两项——**冷卡组峰值 `frameMs` ≤ 20–25ms**，以及**冷卡组点击 → 完整上屏总墙钟 ≤ 40–50ms**（对照 `row.t` 115.7ms）。严禁用分片后单帧峰值冒充点击已即时上屏。M1 显式 `mountIR` 原型硬门则为冷挂载峰值 `frameMs` ≤ 20ms、定宽数值 HUD 槽 L1 更新 `kernel_step` 次数 = 0、`canvas measureText` 次数 = 0、单槽 JS ≤ 0.05ms、盒容差 ≤ 0.5px、`inkMassMax=0.15` 不放宽、DPR=1 与 DPR=2 双测、IR 新路径与旧路径同引擎停稳 `delta>4=0 / maxDelta≤2`（golden 只来自原版 Chrome）。

### 2.2 为什么 timer/elixir `kernelMs` 0.3/0.5 门不直接做 audit 验收门【报告实证 + 代码实证】

timer/elixir 0.3/0.5ms 门来自 B18 正式复跑协议（`.team/work/perf/B18-step2d-rerun-timing-report-d4c580b.md:9,17`：`timer p50` 门 0.3、`elixir p50` 门 0.5，原始/归一化 `0.37/0.75` FAIL）。**audit 不把它作为验收硬门**，理由五条均落到证据，不凭印象：

1. **测错层（计时域错位）**：门测的是 `kernelMs = laid - built`（`rust-backend.js:2390`），**不含级联 `prepMs`、不含 `textBatchMs`、不含 `applyMs`**，更不含 `collectMs`/`drawMs`。在 `ea49325` 审计中，timer/elixir 的 `kernelMs` 仅占对应事件帧均值（6.19 / 7.50ms）的 **5.3% / 8.5%**，大头是 `runPendingLayout` 内 trace 不可见 JS 缺口 **2.49 / 2.76ms**（37%–40%）与 scene `collect+draw` **2.74 / 3.52ms**（44%–47%）（`.team/work/perf/B18-fixed-pipeline-audit.md:10,12,49`）。把仅占事件帧 5%–9% 的内核调用耗时卡进 0.1ms 量级，即使压到 0 也动不了页面卡顿主池，与 audit 追求的 M1/M2 端到端墙钟目标不对齐。
2. **协议前提在 `c8b2f04` 已物理失效**：B18 正式协议硬性要求每轮 `prewarm status=done`、`budgetMs=5000/full/budgetExceeded=false`、**`763/763`**、`754 entries / 4,994,920 B / 7 states / 323 variants` 与 `warm-manifest.json` GET 200（`d4c580b.md:11,28,42-43`）。但主线 `c335c73` 已彻底删除 `src/page/prewarm.js` 与 `warm-manifest`（`docs/ARCHITECTURE-AND-VISION.md` §7 2026-12-24 `c335c73` 条目），当前基线无启动 warm 帧，上述 763/763 与 manifest 200 前置条件**不可能再满足**，旧协议整套判分链已失效，不能原封不动继承。
3. **分母不是原版 Chrome**：门采用归一化 `normalized = raw ÷ (probe current / 405bc22 baseline)`（`d4c580b.md:9-11`），分母锚点是历史 `405bc22` 的**固定帧吞吐探针**（38 帧/30 次中位、5 wasm 交错，`d4c580b.md:11`），既不是同游戏同交互的原版 Chrome 运行结果，也不是 Chrome 原生 DOM 更新耗时。`audit` 的等价与性能基准是原版 Chrome 跑同一游戏源码（见 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md)）以及自身在 `chrome.lock` 干净独占窗（`windowValid=true`）内的配对 A/B。
4. **timer 失败主因是 0.1ms 取整 + 小样本，信号低于量化噪声**：正式 trace `kernelMs`/`wasmMs` 打印按 0.01ms 舍入，而页面未开 crossOriginIsolated 时 Chrome `performance.now()` 有效分辨率约 0.1ms，`kernelMs` p50 呈 0.1ms 阶梯（`B18-fixed-pipeline-audit.md:137`；`d4c580b.md:21,201` 记载 timer 三臂 p50 恒 0.4 而 mean 均 0.43，`build/prep/取整` 抵消了 wasm mean 从 0.26 降到 0.21 的变化）。timer 的 wasm p50 仅 **0.2ms**（`d4c580b.md:88`），0.3ms 门只比它高 0.1ms，一次 ±0.1ms 量化跳动就翻转 PASS/FAIL；样本量也只有 `n=20`（每轮 180 帧仅约 5 次 timer 小事件，`d4c580b.md:62,88`）。
5. **elixir 失败主因是每轮只抓冷首跳变 5→6 且 n=5，不代表暖态能力**：正式 steady 每轮只采 **1 次** elixir 事件，5 轮合计 **`n=5`**（`d4c580b.md:62,89` 样本为 `0.7/0.8/0.8/0.8/0.8`）。这抓到的是每页 warmup/战斗后第一次计数跳变触发的冷态重复度量（`reflow=74`，`50e8605.md:14,38` raw p50 725µs），而**暖态 elixir 稳态的 Rust `step` raw p50 仅约 0.31ms**（`50e8605.md:13` raw p50 310µs / corr mean 293µs；`B18-layout-solve-split-9912cda.md:11` 暖 elixir layout corr 271.17µs）——暖态本身在 0.5ms 门内。此外 elixir 模板失配另有已证实的伪元素结构根因：live `buildRequest` 把 10 个 `position:absolute` 的 `i::after` 伪元素作为真实子树节点发送（`rust-backend.js` 现行代码在 `src/layout/rust-backend.js:795-798,1174-1176` 以 `path + '::' + child.pseudo` 将 `child.pseudo` 写入 `childPaths`/`walk`；旧根因报告 `.team/work/perf/B18-elixir-miss-rootcause.md:20-31` 记的 `mergeChildrenWithPseudo` 函数名在 `c8b2f04` 已内联/改名，不再按旧名引用），导致结构键多出 10 节点且子树含 out-of-flow 失去模板探测资格。这说明该门 FAIL 还混杂着已删除预热 manifest 的模板构造缺陷，不宜转成 audit 的内核验收指标。

替代验收口径【统一口径】：audit 的布局/文本验收门只用 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) 的 M1/M2 硬门（冷挂载峰值 ≤20ms、HUD L1 `kernel_step=0`/`measureText=0`/单槽 JS ≤0.05ms、盒 ≤0.5px、DPR=1/2 像素与盒门、M2 冷卡组峰值 ≤20–25ms 与总墙钟 ≤40–50ms 双报等）。timer/elixir 类小事件如保留观察，只记录确定性结构计数（`kernel_step` 调用次数、L1/L2/L3 命中次数与 `tierCounts`、文本 `measureText` 次数）与暖态多次采样的全链路墙钟分布，不用 `kernelMs` 0.3/0.5 归一化硬卡。

### 2.3 `perf-cases` v2/v3（#282/#283/#284）在 `c8b2f04` 的已修与未修边界

按纪律先核现行代码再评价，**已修的明确写已修，不拿旧缺陷冒充 `perf-cases` 现状**【代码实证】：

- **已修复/已强化（如实确认）**：
  - 官方指标对齐：`perf-cases/lib/metrics-adapter.mjs:143-159,204` 优先调用 `globalThis.__typoraMetrics`（`start`/`stop`），把官方槽位映射为标准帧并标 `metricSource='__typoraMetrics'`；存在但未 active 时回退 rAF/`lastFrame` 探针并明确标 `'lastFrame-rAF-probe'` 与 `present-but-inactive`（`:190`，契约说明 `perf-cases/README.md:98-103`），避免把假来源冒充官方数据。
  - `--exclusive` 锁与 `windowValid` 强化：`perf-cases/run.mjs:87-102` 在锁前循环等待活跃槽与 `chrome.exe` 进程归零（记录 `preSlotsBeforeLock`/`preChromeCount`），`:635-652` 计算 `windowValid`；判定函数 `perf-cases/lib/gate.mjs:187-197` 要求 `exclusiveRequested === true && !fatalError && preSlotsBeforeLock === 0 && preChromeCount === 0 && lockHeldThroughout && lockReleased && postChromeCount === 0 && openContextsAfterClose === 0` 全部为真。锁所有权与退出码纪律见 `perf-cases/README.md:81`（`gate.failed > 0` 或 fatal 时 `process.exitCode = 1`）。
  - `--gate` 只卡确定性预算与牙齿：`gate.mjs:199-217,242` 过滤 `confirmed === true` 的预算逐项评估，并检查负例拒绝与渲染牙齿（`budgets.json` 机制说明 `README.md:59-63`），日常非独占不硬卡墙钟毫秒。
- **现行仍存在的边界（但未与 audit 目标混淆）**：`perf-cases/budgets.json:5-28` 当前只有 `composed-scroll-layers` 的 `mutationsDelta.added <= 0` 一项 `confirmed: true`，`engine.avg.runBuilds <= 0.2` 与 `raf.p95 <= 25` 仍为 `confirmed: false`；`perf-cases/scenarios/` 目录现行只有 `boxhead-overlay`、`composed-scroll-layers`、`cr-deck-scroll`、`cr-help-scroll`、`rd-battle-hud` 五个场景，**不包含 timer/elixir 场景**。所以 timer/elixir 0.3/0.5 门不是 `perf-cases --gate` 的现行项，不能把 B18 旧复跑协议的缺陷说成 `perf-cases` 的现存 bug；同理 `perf-cases` 目前也尚未内置 audit M1 所需的 `kernel_step`/`measureText` 原型包装计数与「点击→完整上屏总墙钟」专用字段，这些由 audit 自建验收 harness 补齐（见 `06-QUALITY-GATES-AND-MILESTONES.md`）。

### 2.4 滚动基线数字统一引用（供 G0 与 TextSlot 使用）

【统一口径 + 报告实证】卡组滚动 26.1fps 出自**非干净窗**（`preChromeCount=16`），不作基线（归因报告 `.team/work/perf/clash-deck-scroll-fff015e.md` 与 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md:54-59,79` 均指出建锁前窗口被污染）。干净窗 OFF 基线为 touch **~49.03fps** / js **~50fps**（已顶本机 headless ~50Hz rAF 天花板，`frameMs ~8.4ms`、`drawMs ~5.3ms`、`buildRunMs ~4.5ms`）。PR #279（`__typoraEnableScrollLayerOffsetCache`）正式干净窗 A/B 已裁决**默认 OFF**（`.team/work/perf/ab-scroll-offset-cache.md`）：touch `buildRunMs` 4.55→0.64ms 但 FPS 比仅 **1.01**；js 粗跳轨迹层构建 **196 vs 102**、`drawMs` 比 **1.21**（慢 21%）、墙钟比 **1.09**。因此 G0 平移与 TextSlot 滚动收益不得拿「26.1→49fps」或「#279 默认开收益」当预期值；验收走 M1 卡组滚动硬门：CPU `drawMs` 均值实时 backdrop ≤ **2.2ms** / 预烘 backdrop ≤ **1.0ms**（同报 `gpuMs` 与帧间隔 p95），真实 GL 计数（包装 context 统计 `drawArrays*`/`useProgram`/`bindFramebuffer`，剔除 Three）卡组滚动预烘 backdrop ≤ **45** / 实时 backdrop ≤ **100**（对战无实时 backdrop ≤ **40**、保留 2 个实时 backdrop ≤ **120**）。

---

## 3. G0 相对盒平移（SoA `base + offset`）

### 3.1 现状痛点【代码实证】

当前 DOM 几何读取与命中测试都要绕「先 `flushLayout`、再沿 `parentElement` 链现算变换」的路径：

- `getBoundingClientRect()`（`compat/src/ui/tree.js:5019-5026`）只在 `canSkipLayoutFlush(this)`（`:3366-3380`，要求根不脏或满足 `positionedAncestorOf` 等局部条件）为真时跳过重排，否则调 `flushLayout()`；随后 `visualRectOf(this)`（`:536-556` 起）每次分配 `chain=[]` 沿 `parentElement` 收集再 `unshift`（`:546`），逐层 `layoutStyleOf(current)`（`:555`）并算 `transformMatrix`。
- `clientLeft`/`clientTop`（`:4218-4219`）、`offsetWidth`/`offsetHeight`（`:4220-4221`）、`clientWidth`/`clientHeight`（`:4201-4202,4211` 起）以及 `scrollLeft`/`scrollTop` setter（`:4227,4237`）和 `scrollWidth`/`scrollHeight`（`:4246,4250`）**一律先调 `flushLayout()`**。
- `flushLayout()`（`compat/src/ui/layout-host.js` 经 `boot.js:1866` `compat.setLayoutHost(() => runPendingLayout(false))` 挂接）一旦碰到 `dirty.layout` 或 `layoutVersion` 变化就会同步跑 `runPendingLayout`。9 款游戏里存在 **11 处 `void ...offsetWidth` 强制重排重启动画**（任务书旧口径写「9 处」漏了 `games/boxhead/ui/hud.js` 的 2 处，因为 boxhead 的主 UI 代码在 `ui/` 而不在 `src/`；按 `games/<id>/src/**` + `games/<id>/ui/**` 全量只读精确匹配共 **11 处**），逐行核实如下（【代码实证】）：

| 序号 | 游戏源码位置 | 语句 |
|---:|---|---|
| 1 | `games/clash-royale/src/main.ts:714` | `void flashEl.offsetWidth;` |
| 2 | `games/brick-breaker/src/main.ts:493` | `void toast.offsetWidth;` |
| 3 | `games/brick-breaker/src/main.ts:510` | `void banner.offsetWidth;` |
| 4 | `games/crossy-road/src/main.ts:253` | `void el.offsetWidth;` |
| 5 | `games/crossy-road/src/sound-test.ts:108` | `void button.offsetWidth;` |
| 6 | `games/crossy-road/src/sound-test.ts:141` | `void button.offsetWidth;` |
| 7 | `games/fruit-ninja/src/main.ts:255` | `void comboBanner.offsetWidth;` |
| 8 | `games/fruit-ninja/src/main.ts:319` | `void scoreEl.offsetWidth;` |
| 9 | `games/random-dice/src/ui/hud.ts:270` | `void el.offsetWidth;` |
| 10 | `games/boxhead/ui/hud.js:49` | `void node.offsetWidth;`（`restart(node, cls)` 删类后强制重排再 `classList.add`） |
| 11 | `games/boxhead/ui/hud.js:190` | `void el.banner.offsetWidth;`（`banner(...)` 写 `innerHTML` 后强制重排再 `classList.add('show')`） |

（9 款源码 `offsetWidth` 引用总计 13 处 = 上述 11 处 `void` + `games/random-dice/src/ui/hud.ts:348,350` 的两处条件真值判断 `this.leftPanel.offsetWidth ? ...` / `rightEl.offsetWidth ? ...`，后两处同样会经 `offsetWidth` getter 触发 `flushLayout()`。）

这些点大多是「删类 → 读 `offsetWidth` 强制重启 CSS 动画 → 再加类」的同步模式：浏览器 Chrome 中这是游戏作者刻意安排的动画重启边界；在 typora 里每次读都会同步触发 `runPendingLayout`。同时命中测试 `hitTestAt`（`compat/src/ui/events.js:126-148`）对访问到的每个节点调 `layoutStyleOf`（`:132` 读 `display/visibility/pointerEvents`）并在 `stackingKey`/`stackingPhase`（`:81,90`）重复读样式，`document.elementFromPoint`（`compat/src/dom/shim.js:757-763` 经 `compat/src/boot.js:8-11` hook）每次先 `flushLayout()` 再 `hitTestVisual`。

### 3.2 G0 SoA 数据结构与平移规则【估算/推断（设计规范），依赖接口已代码实证】

G0（Geometry Level 0）为「布局结果仍有效、仅包含块/滚动/祖先相对原点发生平移」的场景提供**不进 `kernel_step`、不触发全树 `layoutStyleOf`** 的相对盒服务：

- **SoA 列布局**（按 IR 实例/组件作用域预分配，跨帧复用，不每帧 `new`）：
  - `baseX: Float64Array`、`baseY: Float64Array`、`w: Float32Array`、`h: Float32Array`：相对所属包含块内容原点（或最近一次已提交布局根局部原点）的基准盒；
  - `borderLeft: Float32Array`、`borderTop: Float32Array`：缓存 `clientBorderInsets`（`clientLeft`/`clientTop` 的数据源）或 `_frame` 边框值，避免 `clientLeft` 回算级联；
  - `parentIdx: Int32Array`、`cbIdx: Int32Array`：父槽与包含块槽索引（替代每次 `parentElement` 链分配数组）；
  - `blockOffsetX: Float64Array`、`blockOffsetY: Float64Array`：按**平移作用域/包含块**存储的纯偏移增量（一次滚动或一次 `translate` 只改该块 2 个标量或一段连续块区间）；
  - `valid: Uint8Array` + `epoch` 校验字：标记该节点 G0 盒是否处于可直读状态。
- **坐标求值**：节点相对根基准坐标 `rx = baseX[i] + Σ offsetY/X`（沿 `parentIdx` 累加，或对已提交连续平移块预计算每块 `cumOffsetX/cumOffsetY` 后直接 `base + blockCumOffset`）。常规无中间局部重排时 `w/h` 不变；只有纯平移增量才走 `base + offset`，任何引起宽度、折行、换行数或 intrinsic 尺寸变化的改动一律清 `valid[i]` 走 L2 局部布局或 Full（见 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md) 三级状态机）。
- **纯滚动特判**：纯滚动帧沿用 `SCROLL-PAINT-1` 底座思路（`scrollTop` setter `tree.js:4226-4233` 标 paint 偏移脏而非 layout 脏），G0 仅更新滚动容器子树的 `blockOffsetY`，不递增 `LAYOUT_VERSION`（`tree.js:5179,5201`），也不清 `layout` 脏位以外的几何有效位。

### 3.3 G0 缓存键绑定维度（缺一项即不得命中）【设计规范】

G0 平移缓存的键与有效性字必须同时绑定下列全部维度；任何一维变化立即失效并转局部布局重算，**严禁只凭节点引用或旧 `box` 快照平移**（历史 #210 子树盒恢复因键缺外部约束与引用身份错配被正式否决，见 `docs/ARCHITECTURE-AND-VISION.md:107`）：

| 绑定维度 | 代码对应物与锚点 | 失效触发条件 |
|---|---|---|
| 包含块宽与高 `(cbW, cbH)` | 内核 `build_constraint_key` 的 `containing_width/containing_height`（`layout-kernel/src/v2_template.rs:816-829,860-861`） | 包含块内容宽/高改变（含 `width/height`、padding/border、父 flex/grid 分配、容器尺寸查询两趟 `:2373` 后的 `containerMs` 反馈）→ 使依赖该包含块的 G0 子树失效 |
| 文本 `advances`（内容与逐字步进版本） | `TextBundle` 的 `advances`/`text`/`metrics_rev`（`layout-kernel/src/v2.rs:23-24,782-794`；`v2.rs:1038-1040` `metrics_rev`） | 文本字符串、字符数、`text` 度量版本或任何改变折行/行宽的 advance 变化 → 该文本盒及其上游自动宽祖先 G0 失效 |
| `metricsRev` / `fontGeneration` | `measure.getMetricsRev()`（`boot.js:1442,1448`；字体失效钩子 `boot.js:1483-1493`） | 字体晚到、`metricsRev` 递增、字体加载状态变化 → **全局 G0 文本相关条目失效**并推进 `textMetricsEpoch`（见 §6） |
| 根字号 `rootPx` | `rootFontPx`（`rust-backend.js:1925-1931`，源自 `boot.js:1500` `rootFontSizeOf`；`rem`/`em` 解析链） | `rootPx` 或父级 `fontSize`（影响 `em`）变化 → 含 `rem/em` 尺寸依赖的 G0 条目失效 |
| 视口 `(w, h, dpr)` 与 `viewport_gen` | `viewport` 三元组（`wasm-kernel.js:3591-3596` `sameViewport`、`rust-backend.js:438-439` `viewport_gen` 注释；`v2.rs:2260` `note_viewport`） | `window.innerWidth/Height`、DPR、方向或媒体查询环境改变 → 全量 G0 失效并走 `Full` 重排（与 `viewport-adapt` 纪律一致） |

附加约束：当节点自身或祖先带 CSS `transform` 时，`transform` 矩阵本身不在 G0 `offset` 里近似——平移 `offset` 只描述布局坐标平移，绘制/视觉矩形仍按 `transformMatrix`（`tree.js:556`）在视觉盒出口统一右乘，保证 `getBoundingClientRect` 与 `visualRectOf` 同口径。

### 3.4 同步服务命中与 DOM 几何接口契约【设计规范】

G0 必须在游戏 JS 的同步调用栈内立即可用（Chrome 的 `offsetWidth`/`getBoundingClientRect` 同步语义不可变成「下帧才更新」）：

1. **命中时零重排**：只要查询节点的 `valid` 与全部键维度版本匹配，`getBoundingClientRect`（`tree.js:5019`）、`clientLeft`/`clientTop`（`:4218-4219`）、`offsetWidth`/`offsetHeight`/`clientWidth`/`clientHeight`（`:4205-4221`）**直接读 SoA 返回，绕过 `flushLayout()`**。注意保持既有返回口径：`offsetWidth/Height` 为 `Math.round(w/h)`，`clientLeft/Top` 为数值型 border 宽，根元素 `clientWidth/Height` 保留 `html` 视口特例（`tree.js:4205-4216`）。
2. **未命中兜底**：任一维度失效或 `valid=0` 时回退原路径 `flushLayout()` + `layout`/`visualRectOf` 并回填 G0 SoA，同时计一次 `g0MissReason`（按枚举整数计数，不拼字符串）。
3. **命中测试与 `elementFromPoint` 同源**：G0 维护 SoA 视觉盒与排序键缓存（对应 `events.js` 的 `stackingPhase`/`zIndex`/`order` `:79-106`、`display/visibility/pointerEvents` 字节旗标），命中遍历直接读 SoA 列而不在 DFS 内调 `layoutStyleOf`；`document.elementFromPoint`（`compat/src/boot.js:8-11` hook）在 G0 覆盖子树内直接调 G0 命中函数，不再每次强制全树 `flushLayout()`。`inert`（在 05 文档补齐后）与 `pointer-events:none` 的过滤口径以原版 Chrome Oracle 对拍为准，不沿用 shim 可能存在的怪癖。对带 transform 子树的视觉命中沿用 #256 视觉盒优先规则（`hitTestVisual`）（`events.js:57-71` `visualOnly`/`containsPoint` 防「幽灵命中盒」纪律），不因改 SoA 退回到未变换 `layout` 兜底抢命中。

### 3.5 精度口径：不强求跨路径 f32 逐 bit，守 ≤0.5px 盒门 + 像素门【统一口径 + 设计规范】

- **为什么不强求 f32 逐 bit**：G0 的 `base + offset` 在 JS 侧以不同加法结合顺序合成坐标，而内核 Rust 是一次性以 f32 算出绝对盒坐标；两者相加/相乘顺序不同会产生 ulp 级（约 2⁻¹³px 量级，历史 #210 已观测到 f32 加和顺序差，`docs/ARCHITECTURE-AND-VISION.md:107`）差异。G0 属于**跨路径（JS 平移合成 vs 内核 f32 求解）**比较，强行要求 `to_bits()` 逐 bit 相等会把数学上无害的浮点结合差误判成回归。
- **验收硬门（不放松）**：
  - **盒容差 ≤ 0.5px**：G0 服务的每个比对元素 `x/y/w/h`（含 `getBoundingClientRect` 读数）与原版 Chrome Oracle（及同引擎原布局路径）差值绝对值 ≤ 0.5px；
  - **像素门（分两类对拍对象严格区分）**：IR/G0 新路径与同引擎旧管线两臂停稳态对拍用内部增强门 `delta>4 = 0`、`maxDelta ≤ 2`；**对原版 Chrome golden / 实跑截图**沿用现有 `paint`/`inkMass`（`inkMassMax=0.15` 不放宽）/`blob` 判据并如实报告字形 AA / 亚像素相位差，不拿 `delta>4=0` 去硬套跨光栅器的 LCD/灰阶 AA。golden 只来自原版 Chrome；**DPR=1 与 DPR=2 双测**。
  - **超限回退**：任何节点 G0 读数超盒容差即置该子树 G0 失效并走 L2 局部布局/L3，同时记录 `g0BoxFallback` 计数。
- **待验点【未证实待验】**：G0 在真实卡组滚动、HUD 位移与 `void offsetWidth` 路径上的命中率、最大盒误差分布（能否稳定远小于 0.5px）与对 M1 滚动 `drawMs`（实时 backdrop ≤2.2ms / 预烘 ≤1.0ms）的净贡献，须在 M1 原型用 `windowValid=true` 实测，本文不预填收益毫秒数。

---

## 4. L2 布局接口规范（ADR-021 自有 `audit_abi` 主路径 + 外部基线 LK2/`kernel_step` 参照协议）

> **ADR-021 主路径更新（MS1 拍板，M71 已合入主干）**：audit 运行期 L2 布局内核已收归自有 crate `audit/crates/audit-layout-kernel`（M71，**已合入主干 merge `142a554`**，分支最终提交 `25fd181`，wasm **677,514 B**、sha256 `f43bf2e2…7c6`）与 JS 绑定 `kernel/session.mjs`（`createAuditKernelSession`）。**自有内核不再走 LK2 24B 头/varint `tree_key`/op 流编码与 LKO2 字节解码**（不编译 `v2.rs`），而是：持久共享输入/样式池/辅助缓冲（`audit_input_ensure_capacity` 等）+ 64B 定长节点记录携带 `u32 style_id`（样式上传一次存为 `CompiledStyle` 直查，增量不重传；文本用 `TextBundle` 编码里的 `advances` 数组）+ `audit_step(session_id, kind, node_count, w, h)`（`kind` 0=Full / 1=Delta）+ 共享 `f32` 输出缓冲（`audit_output_stride()=12`：`node_id,x,y,w,h,contentX,contentY,contentW,contentH,baselineY,boxFlags,lineCount`，一次 `Float32Array.set` 进 SoA）+ `audit_session_free(session_id)` 显式释放会话（消除 `SESSIONS` 无淘汰）。自有内核测试已对基线 12 组场景与 4 步增量序列达到最大盒误差 **0.000000px**（详见 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §11）。
> 本节 §4.1～§4.9.4 以下关于 **LK2 / LKO2 线格式、varint5 原位槽、外部 `kernel_step` 每次新 `alloc`、`SESSIONS` 无淘汰下的固定有界 `tree_key` 池与隔离**的规范，继续作为 **① 与锁定基线 `layout_kernel.wasm` 做逐盒/增量对拍的 oracle 协议（`src/lk2/session.mjs`）、② 尚未迁移到自有 ABI 的兼容 L2/L3 会话（如 `src/layout-l2` 当前实现与 `tools/lk2-baker` 的 `0x0011` 预烘帧）** 的精确规范保留；其中基于外部 `SESSIONS` 的池化隔离规则**不约束**自有 `audit_session_free` 会话（自有会话用完必须显式 `dispose`/`audit_session_free`），自有绑定层仍沿用「同 `style_id` 不改内容、样式先注册后引用、RESYNC 限 1 次自动 Full、绘制字段不进样式 Upsert」的思想。移植算法源码不改语义凑像素，每个移植文件保留 PolyForm 出处注释。

### 4.1 定位与硬约束来源【代码实证 + 设计规范；外部 LK2 协议适用范围见上方注记】

L2（局部依赖重算 + 局部布局层）的 IR 直写路径**不经过** `createWasmKernel` 的 `layoutDeltaV2`（避开 `wasm-kernel.js:5849-6355` 的 JS `opsPrep`、`styleSignature`/`getOrCreateStyleId` intern、`prepareNodePayload`/`buildTextBundle` 中间对象与 `ByteWriter` 循环编码），而是按 LK2 wire 直接把局部变更字节写入输入缓冲，调用 wasm `kernel_step`，再按 LKO2 wire 用 `DataView` 直读进预分配 SoA。以下字节格式、校验与状态机约束**全部逐行核自 `c8b2f04` Rust 代码**（主锚点 `layout-kernel/src/v2.rs`、`layout-kernel/src/lib.rs`），属于硬性协议而非建议。IR 样式槽位与组件实例表的组织见 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)。

### 4.2 LK2 Header（24 字节固定字段 + `tree_key`）【代码实证】

解析顺序见 `layout-kernel/src/v2.rs:2131-2143` `parse_header`，编码顺序见 `src/layout/wasm-kernel.js:3558-3568` `writeHeader`。小端（little-endian），varint 为无符号 LEB128（最多 5 字节，`v2.rs:480-489`），`str = varint 字节长度 + UTF-8 字节`（`v2.rs:10,496-511`）。

| 起始偏移（字节） | 长度 | 字段 | 类型与合法值 |
|---:|---:|---|---|
| 0 | 4 | `magic` | `4C 4B 32 00`（`"LK2\0"`，`v2.rs:53,2132-2133`），不等即 `protocol_error` |
| 4 | 2 | `version` | `u16le = 2`（`v2.rs:55,2134-2135`） |
| 6 | 1 | `kind` | `u8`：`0` = Full，`1` = Delta（`v2.rs:2136`，其他值报错） |
| 7 | 1 | `flags` | `u8`：只允许 `0x01`（warm）、`0x02`（disable_template）、`0x04`（typed_style），其余位非零报错（`v2.rs:57-59,2137-2138`） |
| 8 | 4 | `frame_id` | `u32le`（`v2.rs:2139`）；输出 LKO2 必须回相同 `frame_id`（JS 校验参照 `wasm-kernel.js:4954`） |
| 12 | 4 | `viewport.width` | `f32le`（`v2.rs:2140`） |
| 16 | 4 | `viewport.height` | `f32le` |
| 20 | 4 | `viewport.dpr` | `f32le`（必须真实传 DPR，DPR-only 变化也影响 `viewport_gen` 与重排，`rust-backend.js:436-439`） |
| 24 | 可变 | `tree_key` | `str`：`varint` 字节长 + UTF-8（`v2.rs:2141` `string_ref` 借用输入字节 `:506-511`） |

精确要点：

- **「24 字节头」指 `tree_key` 之前的固定前缀为 24 字节**；`tree_key` 的 varint 长度前缀与 UTF-8 字节从偏移 24 开始，body 偏移 = `24 + varintLen + utf8ByteLen`。IR 会话的 `tree_key` 固定不变，因此 **body 起始字节偏移离线即确定**。
- `flags` 生产建议值：IR 直写 typed 帧设 `flags = 0x04`；若 L2 确定不走 Rust 模板探测，可设 `flags = 0x06`（`0x04 | 0x02`，即 typed + `disable_template`，跳模板探测税属【估算/推断】，收益以 M1 实测与盒/像素门验证）。**IR live 帧严禁设 `0x01`（warm）**：`session.warm` 与帧 warm 标志不一致会直接 `protocol_error` 并置 `awaiting_full`（`v2.rs:1335-1336,2159-2162`）。
- `step` 每次入口都执行 `v2_template::note_viewport(width, height, dpr)`（`v2.rs:2260`），视口三元组改变会推进全局 `viewport_gen`（这也是 TemplateCache 键绑 `viewport_gen` 的来源之一）。

### 4.3 Full body 与表替换 / `high_water` 语义【代码实证】

Full body 字段顺序（`v2.rs:14-15,1338-1388` `build_session_from_full`）：

1. `root_count varint`，随后 `root_count` 个 `root_id varint`（每个非 0 且 ≠ `0xFFFFFFFF` `ROOT_SENTINEL`，`:1340-1343`；对应节点 `parent` 必须为 `None` `:1392-1393`，且 root 集合无重复 `:1390`）。
2. `style_count varint`，随后 `style_count` 个 `(style_id varint, StyleRecord)`：`style_id` 非 0 且**本帧内唯一**（`:1350-1352` 重复插入 `style_ids` 即报错）。
3. `text_count varint`，随后 `text_count` 个 `(text_id varint, TextBundle)`：`text_id` 非 0 且**本帧内唯一**（`:1358-1361`）。
4. `node_count varint`，随后 `node_count` 个 `NodeRecord`：`node_id` 不重复（`:1367`）；每个节点的 `style_id` 必须非 0 且在本帧 `style_ids` 中（`:1368`），`text_ref` 必须非 0 且在本帧 `texts` 中（`:1369`），若有 `first_line` 其 `style_id` 也必须在本帧 `style_ids` 中（`:1370-1372`）。
5. 仅 warm 帧在末尾还有 `marks` 段（`:1375-1387`）；IR 非 warm 帧**无 marks 段**。最后必须 `r.remaining() == 0`（`:1388`），多一个尾随字节即整帧报错。

**Full 表整体替换 ⇒ `style_id` 可离线常量**：

- Full 在 `step` 中先从 `SESSIONS` 移除旧 session（`v2.rs:2264`），用本帧全新解析出的 `styles: Vec<CompiledStyle>`、`style_ids: HashMap<u32, usize>`、`texts: HashMap<u32, TextBundle>` **整体新建 `V2Session` 的这些表**（`:1345-1362` 新建表、`:1489-1497` 装入新 session），成功后以同一 `tree_key` 重新 `insert` 覆盖 `SESSIONS`（`:2278`）。只有 `subtree_cache` 在 `cache_compatible`（要求 `slots/roots/styles/style_ids/texts/marks/viewport` 逐字段相等，`:1317-1331`）时才从旧 session 接管（`:2267-2271`）。
- 因此 **Full 之后，上一帧存在但本次 Full 未列出的所有 `style_id`/`text_id` 立即从会话表中消失**（后续 `SetStyle`/`SetText` 引用它们会在 `:1955`/`:1990` 报错）。对 IR Full 会话，这意味着 `style_id` 和 `text_id` 都可以是**离线编译期常量**（例如样式表槽位号 `k+1`、预置空文本 id `1`），只要每次 Full 都把这些常量 id 对应的 `StyleRecord`/`TextBundle` 一并放进 Full 表即可，不需要 JS 的 `getOrCreateStyleId` 跨帧映射。
- **但 NodeId 与 `high_water` 不随 Full 归零**：
  - Full 保留 `high_water = previous.high_water.max(max_id)`（`v2.rs:1423-1427`），且所有**新出现**（不在 `previous.id_to_slot`）的节点必须满足 `id > previous.high_water`（`:1418-1421`）；仍存活复用的旧 NodeId 允许 `id ≤ high_water`。
  - 墓碑/已删 NodeId 永不复用（`v2.rs:7`）。IR 的 NodeId 分配器对同一活跃 `tree_key` 会话**只增不减**，不能每次 Full 从 1 重新编号。只有在 `Reset`（`0x0B`）之后（`session.high_water = 0`，`v2.rs:1696`）或换全新隔离 `tree_key` 时才允许从低 id 重新编号。

### 4.4 NodeRecord 精确布局（5 前置 varint + `tag` + `col_span`/`row_span` + `flags` + 条件载荷）【代码实证】

解码代码 `layout-kernel/src/v2.rs:811-846`，格式注释 `v2.rs:20-22`。字段顺序：

| 顺序 | 字段 | 编码 | 硬校验 / 说明 |
|---:|---|---|---|
| 1 | `node_id` | varint | 非 0 且 ≠ `0xFFFFFFFF`（`v2.rs:812-813`）；JS 侧上限约定 `MAX_NODE_ID = 0xFFFFFFFE`（`wasm-kernel.js:28`） |
| 2 | `parent_id` | varint | `0xFFFFFFFF` 表示根（`ROOT_SENTINEL`）；`0` 报错（`v2.rs:814-819`） |
| 3 | `order` | varint | 兄弟排序键；Full 子列表按 `(order, id)` 排序（`v2.rs:1404-1409`），`root_ids` 列表项顺序覆盖 root `order`（`:1479-1484`） |
| 4 | `style_id` | varint | 非 0（`:823-824`），且必须已存在于会话 `style_ids`（Full `:1368`、InsertNode `:1771`） |
| 5 | `text_ref` | varint | 非 0（`:825-826`），且**必须已存在于会话 `texts`**（Full `:1369`、InsertNode `:1772`）——**即使非文本节点也不能填 0 或不存在的 id**；IR 规范：预置常量 `text_id = 1` 的空 `TextBundle`（`text=""`、`inline=None`、`text_metrics=None`、`font_metrics=None`、`metrics_rev=当前值`）供纯盒节点引用 |
| 6 | `tag` | `str` | `varint` 字节长 + UTF-8（`:827`）；存为 `String`（`v2.rs:803`），如 `"div"`/`"span"` |
| 7 | `col_span` | varint | 转为 `usize`（`:828`） |
| 8 | `row_span` | varint | 转为 `usize`（`:829`） |
| 9 | `flags` | `u8` | 仅允许低 3 位：`0x01` intrinsic、`0x02` first_line、`0x04` transform_cb；`flags & !0x07 != 0` 报错（`v2.rs:63-65,830-831`） |
| 10a | 若 `flags & 0x01` | 2×`f32le` | `intrinsic_w, intrinsic_h`（`v2.rs:832-834`） |
| 10b | 若 `flags & 0x02` | `style_id varint` + `font_metrics opt` | `first_line_style_id` 非 0（`:836-837`）且须存在于会话 `style_ids`（Full `:1371`、Insert `:1775`）；`font_metrics` 为 `opt`（`u8` 0/1，1 时接下方 FontMetrics 8 字段）（`:838-839`） |
| 10c | 若 `flags & 0x04` | **无附加字节** | 仅置布尔 `transform_containing_block = true`（`v2.rs:843`） |

`FontMetrics` 线格式固定 **8 个字段**（`decode_font_metrics`，`v2.rs:698-710`）：

| 序 | 字段 | 类型 |
|---:|---|---|
| 1 | `ascent` | `f32le` |
| 2 | `descent` | `f32le` |
| 3 | `strut_ascent` | `f32le` |
| 4 | `normal_line_height` | `opt_f32`（`u8` 0/1；为 1 时接 `f32le`，`v2.rs:493-495`） |
| 5 | `line_ascent` | `f32le` |
| 6 | `line_box_height` | `f32le` |
| 7 | `primary_normal_line_height` | `opt_f32` |
| 8 | `primary_line_ascent` | `opt_f32` |

### 4.5 typed StyleRecord（`0xFF`、`schema_rev=2`、`font_metrics_id` FNV-1a32）与 90 字段表【代码实证】

#### 4.5.1 整帧格式开关与字节结构

- 帧头 `flags & 0x04`（`FLAG_TYPED_STYLE`）决定**本帧所有 StyleRecord** 的解码分支（`v2.rs:694-696` `decode_style`）。**同一帧不得混用 typed 与 legacy key/value 两种格式**（`wasm-kernel.js:22-23` 亦明确约束）。typed 分支对 legacy 的 key 字符串逐个分配路径（`v2.rs:617-621`）做了优化，改用 `field_index` 与字符串 arena（`v2.rs:662-674`）。
- typed `StyleRecord` 字节布局（`v2.rs:17-19,625-692`）：
  1. `marker u8 = 0xFF`（`STYLE_TYPED_MARKER` `:62`，`:626` 不等即 `Err`）；
  2. `schema_rev u8 = 2`（`STYLE_SCHEMA_REV` `:61`，`:627` 不等即 `Err`）；
  3. `font_metrics_id u32le`（`:628`）；
  4. `known_count varint`（不得超过 `STYLE_FIELD_COUNT`，`:630`）；
  5. `known_count` 个 `(field_index varint, TaggedValue)`：**`field_index` 必须 `< 90` 且严格递增**（`:666-671` `index >= STYLE_FIELD_COUNT` 或 `index <= last` 均返回 `Err`——重复下标或乱序都是协议错误）；
  6. `extra_count varint`；
  7. `extra_count` 个 `(key str, TaggedValue)`：key **不得属于 90 个已知键**（`:680` `style_field_index(&key).is_some()` 报错）且 extra 内不得重复（`:681` `seen_extra` `HashSet` 判重）。

`TaggedValue` 编码（`v2.rs:19,578-597`，`WASM_BODY9_FAST` 热路径）：

| `tag u8` | 值类型 | 载荷与约束 |
|---:|---|---|
| 0 | null | 无载荷（`:581`） |
| 1 | str | `string_ref()`（`varint` 长 + 合法 UTF-8，`v2.rs:506-511`）；解码追加进 `arena: String` 存 `Span`（`v2.rs:583-586`） |
| 2 | f64 | `u64le` IEEE-754 bits 还原 `f64`；**`!number.is_finite()`（NaN/±Infinity）直接报错**（`v2.rs:588-591`） |
| 3 | bool | `bool_()` 仅接受字节 `0` 或 `1`，其他值报错（`v2.rs:466-468,594`） |

工程约束：typed 解码在 `extra_count > 0` 时仍要分配 `extras: Vec` 与 `seen_extra: HashSet<String>` 并为每个 extra key 分配 `String`（`v2.rs:676-683`）。因此 **audit 预编译样式一律只用 90 个 `known` 字段（`extra_count = 0`）**，避免 extras 哈希集合分配与 key `String` 分配。

#### 4.5.2 90 个 `STYLE_FIELD_KEYS`（下标 0..89）

JS 冻结表在 `src/layout/wasm-kernel.js:48`（`STYLE_FIELD_COUNT` 由 `layout-kernel/src/layout/compiled_style.rs:37,1067` 导出，`style_field_key` 取 `FIELD_SPECS` `:1070-1072`）。已用脚本提取 Rust `style_fields!` 宏 90 个键与 JS 数组逐项比对：**两侧均为 90 项，`index mismatches: 0`**（与 `compiled_style.rs:1074` 注释「JS/Rust 键表一致性由跨语言测试守护」一致）。`field_index` 按下表下标编码：

```text
 0 display,            1 position,          2 boxSizing,         3 width,
 4 height,             5 minWidth,          6 minHeight,        7 maxWidth,
 8 maxHeight,          9 marginTop,        10 marginRight,     11 marginBottom,
12 marginLeft,        13 paddingTop,       14 paddingRight,    15 paddingBottom,
16 paddingLeft,       17 borderTopWidth,   18 borderRightWidth,19 borderBottomWidth,
20 borderLeftWidth,   21 top,              22 right,           23 bottom,
24 left,              25 float,            26 clear,           27 overflow,
28 overflowX,         29 flexDirection,    30 flexWrap,        31 flexGrow,
32 flexShrink,        33 flexBasis,        34 justifyContent,  35 justifyItems,
36 alignItems,        37 alignSelf,        38 alignContent,    39 justifySelf,
40 order,             41 rowGap,           42 columnGap,       43 gap,
44 columnCount,       45 columnWidth,      46 columnFill,      47 columns,
48 gridTemplateColumns,49 gridTemplateRows,50 gridTemplateAreas,51 gridAutoFlow,
52 gridAutoColumns,   53 gridAutoRows,     54 gridColumnStart, 55 gridColumnEnd,
56 gridRowStart,      57 gridRowEnd,       58 gridArea,        59 gridColumn,
60 gridRow,           61 tableLayout,      62 borderCollapse,  63 borderSpacing,
64 captionSide,       65 containerType,    66 containerName,   67 aspectRatio,
68 webkitLineClamp,   69 fontSize,         70 lineHeight,      71 letterSpacing,
72 wordSpacing,       73 textTransform,    74 textAlign,       75 textIndent,
76 whiteSpace,        77 direction,        78 fontFamily,      79 fontWeight,
80 fontStyle,         81 fontStretch,      82 fontVariantNumeric,83 fontFeatureSettings,
84 fontKerning,       85 verticalAlign,    86 chWidth,         87 opacity,
88 visibility,        89 zIndex
```

注意：`STYLE_FIELD_KEYS` 90 键含 `wordSpacing`（下标 72）与 `fontStretch`（下标 81），而旧 `rust-backend.js` 的 `STYLE_KEYS` 只有 84 键漏了它们（见 §6.1），audit 直写 typed 协议层不受 84 键漏项限制，且应遵守 §5.2 把 `87 opacity / 88 visibility / 89 zIndex` 三个纯绘制键从内核布局样式记录中剔除（不入内核布局样式表）。

#### 4.5.3 `font_metrics_id` FNV-1a32 强校验规则【代码实证】

- **算法**：确定性 32 位 FNV-1a，空字节输入返回 `0`（保留给缺省）；非空时 `hash = 0x811c9dc5`，逐字节 `hash ^= byte; hash = wrapping_mul(0x01000193)`。Rust 实现 `layout-kernel/src/layout/compiled_style.rs:1077-1086`（`hash` 为 `u32` `wrapping_mul`），JS 同构实现 `src/text/font-signature.js:16-24`（`Math.imul` + `>>> 0`）。`font_metrics_id` 定义为 **canonical FontSignature key 字节串的 FNV-1a32**：`let font_metrics_id = fnv1a32(&signature.key)`（`compiled_style.rs:845`，亦见 `:1474,1478`），测试/辅助入口见 `layout-kernel/src/layout/mod.rs:100-107`（`font_metrics_id_of_style_json` / `font_metrics_id_of_key`）。
- **哪些字段影响 `font_metrics_id`**：由 canonical `FontSignature` key 决定。JS `keyTuple`（`src/text/font-signature.js:617-633`）含 `'L2FS1'`、`family`、`sizeRep`、`weightRep`、`styleRep`、`stretchRep`、`letterSpacingRep`、`wordSpacingRep`、`textTransformRep`、`variantRep`、`featureRep`、`kerningRep`、`directionRep`、`optionalFields.extra`、`optionalFields.optional`（15 项元组，`canonicalJsonValue` 序列化于 `:634`）。特别注意：**`lineHeight` 不属于 FontSignature**——`compiled_style.rs:1844-1846` 测试明确注释 `lineHeight 改变 → STYLE_FONT，但不属于 FontSignature，font_metrics_id 不变`；而 `fontStretch`、`wordSpacing` 都在 `FontSignature` 内（`font-signature.js:621,625`），改变它们会改变 `font_metrics_id`。
- **Rust 拒绝规则（强校验）**：`decode_style_typed` 构造出 `CompiledStyle` 后计算 `computed = style.font_metrics_id()`（`v2.rs:655` / 热路径 `:686`），比较 `wire_font_metrics_id != computed`：若不等，**只有当 `wire_font_metrics_id == 0 && style.is_empty()`（真正空样式）才容忍，其余一律 `return Err(())`**（`v2.rs:656-659` 与 `:687-689`）→ 整帧 Delta 回滚并进入 `awaiting_full`（Full 则返回 `status=2 protocol_error`）。测试 `layout-kernel/src/v2.rs:2425-2438` 专门断言了 `font_metrics_id` 失配必拒。
- **audit 工程规范**：
  - 离线 IR 预编译期按 Rust 完全一致的 canonical FontSignature key 生成规则产出 `font_metrics_id` 常量存入样式表（或直接取 `computeStyleFontMetricsId` 同源算法 `wasm-kernel.js:2845-2860` 的结果，并用 `layout-kernel/tests/font_signature.rs` 的跨语言向量离线对拍验证 0 失配）；
  - 运行期遇到预烘表之外的新字体样式组合且未经过预验证的 `font_metrics_id` 计算，**禁止猜测填 0**（非空样式填 0 必被 `:688` 拒绝）——应走预注册的合法样式兜底项，或将该子树切 L3 原管线计算样式，不得为图省事乱填 `font_metrics_id`。

### 4.6 TextBundle 线格式与真实度量强约束【代码实证】

#### 4.6.1 字节格式

`decode_text_bundle`（`layout-kernel/src/v2.rs:782-794`）与 `decode_inline_entry`（`:749-780`）、`decode_text_metrics`（`:713-726`）、`decode_opt_f32_array`（`:551-557`）、`decode_first_line_text`（`:728-747`）：

| 顺序 | 字段 | 编码 |
|---:|---|---|
| 1 | `text` | `str`（`varint` 长 + UTF-8，`:783`） |
| 2 | `inline` | `opt`：`u8` 0/1（`:784`）。为 1 时：`count varint` + `count` 个 `InlineEntry`；为 0 时 `inline = None` |
| 3 | `text_metrics` | `opt`：`u8` 0/1（`:790`）。为 1 时接 `TextMetrics` 8 字段（见下） |
| 4 | `font_metrics` | `opt`：`u8` 0/1（`:791`）。为 1 时接 `FontMetrics` 8 字段（见 §4.4） |
| 5 | `metrics_rev` | `u32le`（`:792`；bundle 级度量代次，空 bundle 也必写，`v2.rs:14` 注释与 `:792` 一致） |

`TextMetrics` 8 字段顺序（`v2.rs:713-726`）：`width f32le`、`ascent f32le`、`descent f32le`、`normal_line_height opt_f32`、`x_height f32le`、`strut_ascent f32le`、`line_ascent f32le`、`line_box_height f32le`（注意第 1 个就是 `width`，与 `FontMetrics` 不含 `width` 不同）。

`InlineEntry`（kind `u8` 先行，`:749-750`）：

- `kind = 0`（Text，`:752-772`）固定顺序：`width f32le` → `ascent f32le` → `descent f32le` → `normal_line_height opt_f32` → `trim_width opt_f32` → `strut_ascent f32le` → `text opt_string`（`u8` 0/1 + `str`）→ `text_offset opt_u32`（`u8` 0/1 + `varint`）→ `advances opt_f32_array`（`u8` 0/1；为 1 时 `count varint` + `count` 个 `f32le`，`v2.rs:551-556`）→ `line_ascent f32le` → `line_box_height f32le` → `advance_only bool u8(0/1)` → `natural_line_height opt_f32` → `first_line opt_first_line_text`（`u8` 0/1，为 1 时接 `FirstLineText`：`width,ascent,descent f32` + `normal_line_height,trim_width opt_f32` + `strut_ascent f32` + `natural_line_height opt_f32` + `line_ascent,line_box_height f32` + `advances opt_f32_array`，`v2.rs:728-742`）。
- `kind = 1`（Element，`:773-776`）：`node_id varint`（非 0 且 ≠ `0xFFFFFFFF`，解码后以 `n{id}` 路径记录 `:776` 配合 `parse_node_path` `:542-544` 反查 slot）。其它 `kind` 一律 `Err`（`:778`）。

#### 4.6.2 为什么必须带真实 `width` / `advances` / `fontMetrics`（否则当原子块不折行）

Rust 布局通过 `LayoutSource` 从 `session.texts` 读取这些字段：`text_metrics`（`v2.rs:1026-1029`）、`font_metrics`（`:1030-1033`）、`inline`（`:1034-1037`）。文本行内排版有两条路径，**缺真实度量都会退化为「单原子块、不按字符折行」**：

1. **`inline` 带 `Text` 条目但 `advances` 为 `None` 或空数组**：`layout-kernel/src/layout/inline.rs:894` `let units = advances.as_ref().filter(|list| !list.is_empty());` 得 `None` → `:903` `match (text.as_deref(), units)` 匹配不上 `(Some(value), Some(list)) if !value.is_empty()` → 落入 `:907-914` `_` 分支（注释 `:908`：**「没有逐字符步进：整段当原子项（断点由外面保证）。」**）→ `self.inline_text_item(*width, ...)` 生成**单个原子行内项**，宽度为该 entry 的 `width` 字段（`:753` 解码），**无逐字断点、不折行**。只有 `units` 非空且 `text` 非空时才调 `push_text_units`（`:904-905`）按逐字 advances 排布与折行。
2. **`inline = None`（opt 字节写 0）**：`inline_of`（`layout-kernel/src/layout/engine.rs:28-30`）对 `None` 返回 `&[]` → 走 `inline.rs:982-988` 非 entries 退路：`if let Some(metrics) = self.nodes.text_metrics(index).cloned()` 时直接 `inline_text_item(metrics.width, metrics.ascent, ...)` 推入**一个宽度为 `text_metrics.width` 的原子 `InlineItem`**（`:985`），同样没有逐字 advances 用于内部折行。
3. **`font_metrics` / `text_metrics` 缺失的连带影响**：`font_metrics` 缺失影响 strut/`normal_line_height` 与行高基准（`font_metrics` 在 `v2.rs:1030` 与 `inline.rs` strut 计算中读取），`text_metrics.x_height` 缺失或为 0 时 `x_height` 回退 `font_size * 0.5`（`inline.rs:848-851`），导致 `ex` 单位/基线/strut 偏移偏离真实字体度量；`metrics_rev` 也是 `LayoutSource::metrics_rev`（`v2.rs:1038-1040`）缓存键输入，必须传当前真实 `metricsRev` 而非恒 0（字体变时防陈旧缓存）。

**TextSlot / L2 写 `TextBundle` 硬规范**：对任何非空可见文本，`TextBundle` 必须同时提供：① `inline` 为 `Some`，内含真实分段 `Text` entry，每个 entry 带真实 `width` 与非空 `advances`（长度等于该段 Unicode 标量/code point 数，与 `measure.js:707-709` 的 `scalars`/`advances.length` 口径一致）及 `text`/`text_offset`；② 非空 `text_metrics`（含真实 `width` 与行高四项）与非空 `font_metrics`（真实 `ascent/descent/strut_ascent` 等）；③ 正确的 `metrics_rev`。空文本节点引用 §4.4 的共享空 bundle（`text=""`、`metrics_rev` 跟随当前代次），不参与文字折行。

### 4.7 LKO2 输出格式与 DataView 直读预分配 SoA【代码实证 + 设计规范】

#### 4.7.1 LKO2 线格式（以 `encode_output` 代码为准）

注意：`v2.rs:32-37` 文首注释只写了 `if full_snapshot: box_count...`，漏写 Delta 的 `removed` 段；**真实编码代码 `layout-kernel/src/v2.rs:1214-1307`** 与 JS 解码 `src/layout/wasm-kernel.js:3767-3809` 一致，以下按代码写准：

| 顺序 | 字段 | 编码与校验 |
|---:|---|---|
| 1 | `magic` | 4B `"LKO2"`（`4C 4B 4F 32`，`v2.rs:54`；`wasm-kernel.js:3771` 校验） |
| 2 | `version` | `u16le = 2`（`v2.rs:55,1235`） |
| 3 | `status` | `u8`：`0` = ok（`STATUS_OK`），`1` = resync_needed，`2` = protocol_error（`v2.rs:69-71,1236`） |
| 4 | `frame_id` | `u32le`（`v2.rs:1237`），必须等于本次请求 `frame_id` |
| 5 | `flags` | `u8`：bit0 `0x01` = `OUT_FLAG_FULL_SNAPSHOT`（Full 输出为 1，Delta 输出为 0）；其余位必须 0（`v2.rs:66,1238`，`wasm-kernel.js:3778-3779` 校验） |
| 6 | `stats` | **8 个 `varint`**，顺序固定（`v2.rs:1257-1264`）：`cache_hits`、`cache_misses`、`invalidated`、`reflow`、`template_hits`、`template_misses`、`template_entries`、`template_bytes`（与 `wasm-kernel.js:3780-3789` 读取顺序完全一致） |
| 7a | `status==0` 且 `full`（`flags & 1 == 1`） | `box_count varint` + `BoxDelta*` → `line_count varint` + `LineDelta*`（无 `removed` 段，`v2.rs:1291-1293`） |
| 7b | `status==0` 且非 `full`（`flags & 1 == 0`） | **先** `removed_count varint` + `removed_node_id[varint]`（`v2.rs:1295-1296`）→ **再** `box_count varint` + `BoxDelta*` → **再** `line_count varint` + `LineDelta*`（`:1297-1298`；JS `:3797-3802` 同序读） |
| 7c | `status != 0`（resync / protocol_error） | `output=None`：由 `encode_error` 走 `full_snapshot=true`（`v2.rs:1310-1312`）写 `flags=0x01` 与 2 个 `0` varint（box/line 空段 `:1301-1304`）。audit 直读规则：按 `flags & 1` 跳过对应的空段（`full` 则 2 个 `0` 计数，非 `full` 则 3 个 `0` 计数），校验 `removedCount/boxCount/lineCount` 均为 0，随后处理自愈状态机（§4.8） |

- `BoxDelta`（`v2.rs:36,1265-1273`）：`node_id varint` → `flags u8` → 固定 **32 字节** `rect[4] f32le`（x,y,w,h）+ `content[4] f32le`（content x,y,w,h）。flags 硬校验（`wasm-kernel.js:3677-3678` 与 `:3608-3610`）：`boxFlags & ~3` 报错；Full（`full=true`）要求 `boxFlags === 3`；Delta 要求 `boxFlags !== 0`（bit0 `RECT=1`、bit1 `CONTENT=2`，`v2.rs:67-68`）。
- `LineDelta`（`v2.rs:37,1274-1287`）：`node_id varint` → `lines_rev u32le`（固定 4 字节非 varint，注意 JS 用 `:3721` 手读 4 字节小端）→ `line_count varint` → 每行 `start varint`、`end varint`、`x f32le`、`width f32le`、`baseline f32le`。
- 尾部必须恰好消费完（无尾随字节，`wasm-kernel.js:3804`）。各 count 均限制 `≤ 1000000`（JS 防失控上限 `:3604,3620,3626`）。

#### 4.7.2 现状「三轮对象分配」实证

| 轮次 | 代码位置（`src/layout/wasm-kernel.js`） | 分配的 JS 对象 |
|---|---|---|
| 第 1 轮：LKO2 解码盒数组 | `decodeOutputFrame`（`:3780-3806`）与 `decodeOutputBoxesDeckOps6`（`:3659-3684`） | `stats` 对象、`boxes` 数组、`lines` 数组、`removedIds` 数组、外层返回对象 `{status,...}`（`:3805`），并且 **每个盒**仍新建 `{ id, flags, rect: [...], content: [...] }` + `rect` 数组 + `content` 数组 = **每盒 3 个对象/数组**（`:3680-3683`） |
| 第 2 轮：行与脏 ID 容器 | `decodeOutputLinesDeckOps6`（`:3705-3761`）与 `decodedToResponse`（`:5254-5298`） | 每节点行组 `items=[]`（`:3733`）、每行项 `{ start, end, x, width, baseline }`（`:3758`）、行组包装 `{ id, rev, lines }`（`:3760`）、`dirtyIds=[]`（`:5271,5290`）与 `removed` 数组（`:5254`） |
| 第 3 轮：materialize 响应节点对象 | `decodedToResponse` / fast 路径（`:5296-5329`，fast 入口 `:5250-5252`）→ `applyBoxes`（`rust-backend.js:1556-1560`） | `nodes` 数组（`:5296`）及**每个脏节点新对象** `{ path, key, rect, content, lines }`（`:5316-5322`）与 `response` 包装（`:5328`），随后 `applySparseBoxes` 再把里面的 `rect`/`lines` 拆读写回 `node.layout` |

#### 4.7.3 audit DataView 直读预分配 SoA 规范【设计规范 / 估算】

目标：消除上述三轮逐节点对象分配与 `Map` 字符串路径查找，L2 输出直接落进**跨帧复用的列式 SoA** 并服务 G0 与实例绘制。

- **解码原语**：在 `rawStep` 返回的 wasm `outputView`（在**下一次 `kernel_step` 之前**同步读完，不得跨帧持有指向 `RESULT` 缓冲的视图，见 §4.9 内存所有权）上用 `DataView`（`getFloat32(pos, true)` / `getUint32(pos, true)`）配局部 `pos` 游标与内联 varint 读取循环（参照 `wasm-kernel.js:3644-3687` 的局部 `data/view/pos` 与 `DECK6_VARINT_MULT` 写法），**不实例化 `ByteReader` 方法链、`stats` 对象或任何 `{rect}`/`{content}`/行项对象**。
- **槽位直映射**：IR 节点槽位 `slot ∈ [0, N)` 与 NodeId 分配保持紧凑单调时，用预分配 `idToSlot: Uint32Array`（长度按高水位容量预分配，值存 `slot + 1`，0 表示无映射）做 O(1) 数组直查，替代 `tree.idToPath`（`Map`）+ `tree.liveNodes`（`Map<string>`）两次哈希查找（替代 `wasm-kernel.js:5264-5268,5306-5308`）。遇到 `idToSlot` 越界或 `0`（未知/已删 NodeId）即抛 invariant 并触发自愈 Full（等价现状 `throw invariantError("decode_invariant", ...)` `:5265-5266,5277-5278`）。
- **预分配 SoA 字段（每 L2 会话一份，staging 双缓冲）**：
  - 盒列：`rectX/rectY/rectW/rectH` 与 `contentX/contentY/contentW/contentH`（`Float32Array(N)` 各一列，或 `boxRect: Float32Array(N*4)`/`boxContent: Float32Array(N*4)`）、`boxFlags: Uint8Array`（记录 RECT/CONTENT 有效位）、`boxDirtyStamp: Uint32Array`（写当前帧号标记本帧更新槽位，免每帧清零 `boxDirty` 数组）；
  - 行 SoA（仅含文本/行盒的槽使用）：扁平 `lineStart/lineEnd`（`Uint32Array`）、`lineX/lineW/lineBaseline`（`Float32Array`），节点行索引 `nodeLineOffset: Uint32Array` 与 `nodeLineCount: Uint32Array`、以及 `nodeLineRev: Uint32Array`（按 `lines_rev` 版本号只在增大时更新该行组，逻辑对齐 `:5280-5282`，比较用数值而非新建数组）；
  - 移除列表：`removedSlotIds: Uint32Array` + 标量 `removedCount`（直接把 `removedIds` 映射成 slot 序号，供后续清理槽位与实例映射使用）；
  - 摘要计数：8 个 `stats` varint 直接写进预分配的 8 槽 `Float64Array`/`Uint32Array`（仅取 `reflow`/`templateEntries` 等需要监控的项，不拼 stats 对象）。
- **事务提交语义（防半帧污染）**：解码先写 **staging SoA** 并在解码过程中只做 bounds 校验，解析完最后检查 `pos === byteLength`、`frameId` 匹配、`status === 0` 与所有 NodeId 映射合法；全部通过后再将脏槽位（`boxDirtyStamp === frameStamp`）一次性提交到活跃 SoA（或原子交换活跃/staging SoA 指针并拷贝有效区间）。解码中途任何异常丢弃 staging，不污染上一帧已提交盒，同时触发自愈 Full。
- **与绘制/DOM 读回的衔接**：IR 渲染层直接读活跃 SoA 计算实例盒与 z-order；G0 几何层（§3）把 SoA 盒作为 `base` 数据源直接服务 `getBoundingClientRect` 等读回，无需再生成 `response.nodes` 中间对象数组。对仍保留在 DOM 侧的 L3 子树，才走 `applyBoxes` 写 `node.layout`（见 `05-DOM-BRIDGE-AND-FALLBACK.md`）。
- **预期收益与边界**：【估算/推断】稳态输出解码与物化的逐节点对象分配降为 **0 次**（仅整数写入与 SoA 浮点写入，减少 V8 短生命周期垃圾与 GC），并省掉 `materialize` 阶段字符串 `path` 查找与中间对象展开；具体可省的 `decodeMs`/`materializeMs` 毫秒数**【未证实待验】**，须以 M1 原型在同负载下计时实测，不得预填承诺值。

### 4.8 Delta body、op 语义、顺序约束与事务状态机【代码实证】

Delta body 以 `ops_count varint` 开头（`Reader::count` `v2.rs:512-516` 校验 `count ≤ r.remaining()`，`ops_count == 0` 合法：`:1688-1690` 直接返回，若后面还有字节则报错）。

`apply_delta`（`v2.rs:1687-1741`）按 **op 在字节流中的先后顺序逐个同步执行**（`:1732` 先执行首 op，`:1733-1737` 循环执行其余 op，`:1738` 检查末尾无残留字节）。**不存在「先把整帧所有 Upsert 收集好再统一入库」的阶段**——每个 `InsertNode`/`SetStyle`/`SetText` 在它被 apply 的那一刻立即查 `session.style_ids`/`session.texts`。这一事实是「先 Upsert 后引用」硬约束的根源。

| Opcode | 名称与载荷（varint 均为 LEB128） | 逐条代码锚点与必须遵守的规则 |
|---|---|---|
| `0x01` | `SetViewport { w f32le, h f32le, dpr f32le }` | `v2.rs:26`、处理见 `v2.rs:1757-1761`（`0x01 =>` 于 `:1757`，`dpr` 在 `:1760` 读取）；视口变化随后触发 `viewport_changed` 标记全脏并清 `subtree_cache`（`v2.rs:2217-2226`） |
| `0x02` | `InsertNode NodeRecord` | `v2.rs:1762-1835`。① **`node.id` 必须 `> session.high_water`**（`:1770` 否则 `Err`），插入成功即 `session.high_water = node_id`（`:1808`）；② `style_id` 已存在于 `style_ids`（`:1771`）、`text_ref` 已存在于 `texts`（`:1772`）、`first_line.style_id` 已存在（`:1775`）——**引用当场检查**；③ 父节点（若非 `ROOT_SENTINEL`）必须**已存在**于 `id_to_slot` 且对应 slot 非空（`:1780-1787`） |
| `0x03` | `RemoveSubtree { node_id }` | `v2.rs:1836-1890`：整棵子树 slot 取出、`pending_removed` 记录（`:1861`）、清理缓存/脏/标记并向上标脏；`high_water` **不回退**（墓碑 id 不复用） |
| `0x04` | `MoveNode { node_id, new_parent, new_order }` | `v2.rs:1891-1950`：`new_parent` 为 `0xFFFFFFFF` 表示移到根列表、`0` 报错（`:1893-1899`）；防环检查祖先链（`:1912-1921`），调整后 `sort_children_of`/`sort_roots` |
| `0x05` | `SetStyle { node_id, style_id }` | `v2.rs:1951-1986`：`style_id` 非 0（`:1954`）且已在 `style_ids`（`:1955`）；立即算 `changed_mask`（`:1958`），`display:none` 切换特殊处理，否则仅当 `changed_mask != 0` 才标 dirty（`:1979-1985`） |
| `0x06` | `SetText { node_id, text_ref }` | `v2.rs:1987-1999`：`text_ref` 必须已存在于 `session.texts`（`:1990`），否则 `Err`；成功即改 `node.text_ref` 并 `mark_dirty_with_ancestors` |
| `0x07` | `SetChildrenOrder { parent_id, count, ids[] }` | `v2.rs:2000-2058`：`parent_id` 为 `0xFFFFFFFF` 表示 roots（`:2005`）；`ids` 必须与父当前子集合完全同集合（长度与成员校验，否则 `Err`） |
| `0x08` | `Invalidate { kind u8, has_node u8(0/1), [node_id varint] }` | `v2.rs:2059-2076`：`has_node` 用 `bool_()` 只收 0/1；`has_node=0` 且 `kind` 为 `0` 或 `8` 时 `subtree_cache` 清空（`:2070-2073`）；`has_node=1` 且 `kind` 为 `2` 或 `4` 走子树标脏，其余走祖先链标脏 |
| `0x09` | `UpsertStyle { style_id, StyleRecord }` | `v2.rs:2077-2089`：`style_id == 0` 报错（`:2079`）。若 `style_id` **已存在**且新解码 `CompiledStyle` 与旧值 `!=`（内容不完全相等）→ **直接 `return Err(())`**（`:2081-2082`）；完全相等则幂等跳过；不存在则追加 `styles.push` 并登记 `style_ids`（`:2084-2087`） |
| `0x0A` | `UpsertText { text_id, TextBundle }` | `v2.rs:2090-2107`：`text_id == 0` 报错（`:2092`）。若 `text_id` 已存在，`text`/`metrics_rev`/`text_metrics`/`font_metrics`/`inline` 任一字段不完全相等 → **`return Err(())`**（`:2095-2101`）；相等幂等跳过；不存在才插入（`:2104`） |
| `0x0B` | `Reset {}` | `v2.rs:1692-1715,1735`：**只能是本帧唯一 op**（`first_op == 0x0B` 时要求 `ops_count == 1 && r.remaining() == 0`，`:1695`；在后续循环位置出现 `0x0B` 直接 `Err` `:1735`）。执行后清空 slots/styles/texts 等全部表、**`high_water = 0`**（`:1696`）、**`awaiting_full = true`**（`:1713`）；下一帧必须发 Full（`:2189-2205` 注释与 `v2.rs:30`） |
| `0x0D` | warm 专用 `Mark { node_id, template_id }` | `v2.rs:2108-2118`：`if !warm { return Err(()); }`——非 warm 帧严禁发送 |
| 其他 | `0x0C` / `0x0E` 及未知 opcode | 一律 `_ => return Err(())`（`v2.rs:31,2119`） |

**UpsertStyle / UpsertText 铁律（由上述代码直接推出）**：

1. **同 id 不同内容必报错，绝不复用 id 改内容**：一旦触发 `:2082` 或 `:2101` 的 `Err`，整个 Delta 帧进入失败回滚分支。所以 IR 的 `style_id`/`text_id` 在其会话生命周期内必须是**内容不可变（immutable）句柄**：内容变了就分配**新 id** 并发 `Upsert`（新 id）+ `SetStyle`/`SetText` 指向新 id；或者走 Full 整体换表（Full 内重建 `style_id` 映射，见 §4.3）。这与 `style_id` 可离线常量并不矛盾：常量 `style_id` 对应固定不变的预编译样式内容；需要动态变化且想保留离线常量的场景走 Full。
2. **必须先 Upsert 后引用，且同帧也要排在引用 op 之前**：因为 `apply_delta` 按字节顺序逐 op apply（`v2.rs:1732-1736`），新 `style_id`/`text_id` 必须先由 `0x09`/`0x0A` 加入会话表之后，引用它的 `0x02 InsertNode`、`0x05 SetStyle`、`0x06 SetText`（含 NodeRecord 里的 `first_line_style_id`）才能被 apply。IR Delta 编码器顺序固定为：**`SetViewport`（若有）→ `UpsertStyle`/`UpsertText` 批次 → `RemoveSubtree`/`MoveNode`/`SetChildrenOrder` → `InsertNode`（按 NodeId 升序）/ `SetStyle` / `SetText`**（Remove 与 Insert 在同一父上同时发生时按子树拓扑保持父先子后，Remove 掉的子树不再被引用）。
3. **`InsertNode` 升序父先子后的唯一稳妥排序**：`v2.rs:1770` 要求 `id > high_water` 且每插一个更新 `high_water = node_id`（`:1808`），所以**同帧 `InsertNode` 必须严格按 `node_id` 升序发出**；同时 `:1782` 要求 `parent` 在插入时已存在，因此**新建父子链的 NodeId 必须满足父 NodeId < 子 NodeId**（或父是先前已在会话里的旧节点）。工程规范：**IR 新节点 NodeId 一律按 DFS 先序（preorder）分配器单调递增发放**，发 `InsertNode` 前按 `node_id` 数值升序排一次（与现状 JS 注释 `wasm-kernel.js:6093-6094` 和排序回退 `:6107-6115` 的 `ia - ib` 完全同构）；这样「`id` 严格升序且 > 上一帧 `high_water`」与「父先于子 Insert」自动同时成立。
4. **事务回滚与 `awaiting_full` 自愈铁律**：`delta_step_session` 中 `apply_delta` 返回 `Err` 时（`v2.rs:2183-2187`）执行 `rollback_delta` 用 journal 撤销本帧已做的部分修改、置 `session.awaiting_full = true`、返回 `status = 2 (protocol_error)`；引用复验 `validate_live_refs`/`validate_slot_refs` 失败（`:2207-2216`）与 `produce_output` 失败（`:2227-2233`）走同样回滚。之后**只要 `session.awaiting_full` 为真，再发任何 Delta 都在 `:2156-2157` 直接返回 `protocol_error`**，唯一出路是发 **Full 帧**（Full 新建 `V2Session` 时 `awaiting_full: false` 于 `:1498`，成功后覆盖 `SESSIONS`）。IR 裸写层绕过了 `createWasmKernel` 的 `sendV2` 自动 Full 自愈（`wasm-kernel.js:5-7,4949+`），所以 **audit 必须自己实现**：每帧检查 LKO2 `status`——`status == 0` 才提交 SoA；`status == 1`（resync）或 `status == 2` 或解码/不变量异常时，立即对**同一个 IR `tree_key`** 发一次**隔离的自愈 Full**（包含当前会话完整 live 节点与完整 `styles`/`texts` 表）；若自愈 Full 仍非 `status == 0`，将该组件直接切到 L3（见 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md) 回退状态机与熔断）。

**`firstLine` / `transformCB` / `intrinsic`（及 `tag`/`colSpan`/`rowSpan`）无 Delta op → 路由 Full / L3**：

- LK2 Delta opcode `0x01`–`0x0B` 里**没有**修改已存在节点 `intrinsic`、`firstLine`、`transform_containing_block` 的操作码（`v2.rs:26-31`）。这三个属性只能随 `NodeRecord` 的 `flags` bit0/1/2 在 **`InsertNode`（新节点）或 Full** 中传入（`v2.rs:20-22,830-843`）。同理 `tag`/`colSpan`/`rowSpan` 也只存在于 `NodeRecord` 中，Delta 没有 `SetTag`/`SetColSpan` op。
- 现行 `createWasmKernel` 也是这样处理的：`layoutDeltaV2` 对既有节点先跑 `extraKeyMatchesMeta`（`src/layout/wasm-kernel.js:3488-3555` 比对 tag、colSpan、rowSpan、`tcb`、intrinsic 两轴、`firstPresent`、firstLine 样式签名与 `fontMetrics`），失配时 `needFull = true`（`:6175-6178`，代码注释原文：`// 无对应 delta op（firstLine/transformCB 等）：收敛为同 tree_key Full 自愈。`），最后在 `:6356-6363` 改发 `Full` 帧。
- audit L2 规则：变更探测（O(变更槽数)，见 05）若发现上述任一 `extraKey` 字段（含 `firstLine` 样式命中/首行 `fontMetrics` 变化、自身或祖先 `transform` 导致 `transformContainingBlock` 变化、`intrinsic` 固有尺寸变化、`tag`/`colSpan`/`rowSpan` 变化）发生变化，**不得编码进普通 Delta**——在该 L2 隔离会话边界较小且局部完整时路由**隔离 Full**；若超出 L2 局部边界或 Full 后盒对拍不过，直接路由 **L3** 子树回退。

### 4.9 内存所有权、固定 5 字节非最短 LEB128 原位补槽与 `tree_key` 纪律

> **本节适用范围声明（ADR-021，MS1 更新）**：§4 中关于 LK2 二进制帧、`kernel_step(ptr, len)`、LKO2 输出帧与 `Vec::from_raw_parts` 释放输入的协议铁律，描述的是**外部 typora 基线 `layout_kernel.wasm` 的 ABI**——在 ADR-021 之后它只用于 ① 只读对拍 oracle（如 `src/lk2/session.mjs` 加载基线 wasm 与自有内核对拍）、② 尚未迁移的 L3/兼容 LK2 会话。audit **运行期主路径的布局内核已收归自有 crate `audit/crates/audit-layout-kernel`**（M71，合并后以 `git log` 为准）：它**不编译 `v2.rs`、不走 `kernel_step`/LKO2 字节协议**，改用 `audit_abi.rs` 的持久共享 `Vec` 缓冲（`audit_input_ensure_capacity` 等返回最新指针，绝不 `from_raw_parts` 释放输入）、`style_id` 整数直查预编译 `CompiledStyle` 池（64B 节点记录只带 `style_id`、增量不重传样式）、`audit_step` 直写 stride=12 的共享 `Float32Array` 盒输出（零 LKO2 解码）与 `audit_session_free` 显式释放会话；JS 绑定为 `kernel/session.mjs` 的 `createAuditKernelSession`（`mountTree`/`updateDelta`/`dispose`，每次写共享缓冲前基于最新 `memory.buffer` 新建视图防 `memory.grow` detach）。因此下文针对外部 `kernel_step` 的「每次必须新 `alloc`」规则**不适用于自有内核共享缓冲**（对自有内核反而严禁 `alloc`/`free` 共享缓冲指针），但在加载外部基线 wasm 做 oracle 或 L3 时**仍是内存安全铁律**。自有内核 ABI 完整定义与实测对拍数据见 [`DECISIONS.md`](DECISIONS.md) ADR-021 与 [`11-EVIDENCE-LEDGER.md`](11-EVIDENCE-LEDGER.md) §11。

#### 4.9.1 `kernel_step` 用 `from_raw_parts` 接管并释放输入【代码实证，针对外部基线 wasm ABI】

看 `layout-kernel/src/lib.rs:32-53` 的全部三行导出：

- `alloc(len)`（`:33-38`）：`Vec::<u8>::with_capacity(len)`，取 `as_mut_ptr()` 后 `std::mem::forget(buffer)`。返回的缓冲区 `capacity == len`，长度未初始化（内容未定义），**所有权已被 Rust 释放给调用者但没有任何后续 free 导出函数**。
- `kernel_step(pointer, len)`（`:42-45`）：第一行就是 `let input = unsafe { Vec::from_raw_parts(pointer, len, len) };`，随后 `finish(v2::step(&input))`。`Vec::from_raw_parts` **以 `(pointer, len, capacity=len)` 重建 Vec 并接管所有权**，当 `kernel_step` 函数返回时 `input` 离开作用域被 drop，**这块缓冲被 Rust allocator 自动释放（dealloc）**。
- `result_ptr()`（`:48-53`）与 `finish`（`:24-30`）：输出字节存放在静态全局 `RESULT: Mutex<Vec<u8>>` 内，返回其内部指针；下一次 `kernel_step` 或任何写 `RESULT` 的操作都可能重分配/覆盖它。

由上述代码直接得出三条**内存安全硬纪律**：

1. **每次 `kernel_step` 都必须新 `alloc` 再拷入字节，严禁复用同一输入指针调第二次 `kernel_step`**：第一次调用后指针指向的内存已被 `from_raw_parts` drop 释放，再次传入会造成 use-after-free / double-free（UB，可能直接破坏 wasm 堆）。`alloc` 也没有配套 `free` 导出，如果你 `alloc` 了却**不调 `kernel_step` 就丢弃该指针，这块内存就永久泄漏**——所以 `alloc` 后唯一合法归宿就是在本帧内用足 `len` 字节并调用一次 `kernel_step(ptr, len)`（中途异常丢弃已 `alloc` 未 `kernel_step` 的指针同样泄漏，应避免在 `alloc` 之后做任何可能抛错的操作：先准备好所有字节、算好 `len`，最后一步才 `alloc` → `set` → `kernel_step`）。
2. **顺序必须是 `alloc` → 基于最新 `api.memory.buffer` 建视图 → `.set` → `kernel_step`**：`api.alloc` 内部可能触发 wasm linear memory `grow` 导致 `api.memory.buffer` 换新（旧 ArrayBuffer 被 detach）。若先建 `Uint8Array` 视图再 `alloc`，`.set` 会写入已 detach 的旧缓冲（抛错或丢数据）。现状 `src/layout/wasm-kernel.js:4932-4933`（先 `:4932 alloc` 后 `:4933 new Uint8Array(api.memory.buffer, ...)`）顺序正确，IR 必须照此顺序。
3. **消除 `alloc + set` 拷贝的唯一合法路径是上游加 borrowed 导出**（`【估算/推断（工程改造提案）】`，上游未改前禁用）：
   - 上游新增 `#[no_mangle] pub extern "C" fn kernel_step_borrowed(pointer: *const u8, len: usize) -> usize { finish(v2::step(unsafe { core::slice::from_raw_parts(pointer, len) })) }`，用 `slice::from_raw_parts` **只读借用**而不接管释放，并配套显式 `alloc_borrowed` / `free_borrowed`（普通 `Vec` 显式 `Box::from_raw`/`dealloc` 配对）供宿主复用固定 scratch 缓冲；由于 `step` 只读输入且同步执行完、输出已拷入 `RESULT`，借用生命周期严格限制在一次同步调用内是安全的。
   - 在**外部基线 wasm** 未提供该导出时，任何加载外部 `layout_kernel.wasm` 的对拍 oracle / LK2 会话路径仍只允许 `每次新 api.alloc + Uint8Array.set`（不可复用指针调 `kernel_step`），输出在下次 `kernel_step` 前立即解码或拷入 SoA。**而 audit 自有内核（ADR-021）已在自有 crate 内直接实现持久共享输入缓冲**（`audit_input_ensure_capacity` 扩容并返回最新指针，JS 用最新 `memory.buffer` 建视图写入，绝不触发 `from_raw_parts` 释放）与直写 SoA 输出，不再需要等 typora 上游 borrowed 导出，也不对外部内核走这条 `alloc` 拷贝主路。

#### 4.9.2 固定 5 字节非最短 LEB128 槽原位补 NodeId【代码实证 + 设计规范】

- **为什么非最短编码能被 Rust 接受**：`Reader::varint`（`v2.rs:480-489`）循环 `for index in 0..5`，只检查 `index == 4 && byte > 0x0F`（第 5 字节最多 4 个有效位）并在 `byte & 0x80 == 0` 时返回累计值，**没有任何「最短编码」或「首字节低位非零」检查**。因此 5 字节非最短 LEB128 完全合法。JS 侧 `decodeOutputBoxesDeckOps6`（`wasm-kernel.js:3649-3655`）解码器同样只限 5 字节和第 5 字节 `≤0x0F`。
- **固定 5 字节槽编码公式**（对任意 `u32` 值 `v`，特别覆盖 `1..=0xFFFFFFFE` NodeId 与 `0xFFFFFFFF` 根哨兵 `parent_id`）：
  ```text
  slot[0] = ((v >>>  0) & 0x7F) | 0x80
  slot[1] = ((v >>>  7) & 0x7F) | 0x80
  slot[2] = ((v >>> 14) & 0x7F) | 0x80
  slot[3] = ((v >>> 21) & 0x7F) | 0x80
  slot[4] =  (v >>> 28) & 0x0F          // bit7=0，终止字节
  ```
  例：`v = 1` → `81 80 80 80 00`；`v = 0xFFFFFFFF` → `FF FF FF FF 0F`（恰好 5 字节，第 5 字节 `0x0F` 合法）。解码值与原值严格相等。
- **预编译模板 + 原位补槽规范**：
  - 离线把 Delta 帧拆成**不可变片段（segment）**：Header 固定前缀与固定 `tree_key` 段、`UpsertStyle` 常量样式字节段、`InsertNode` 模板段（`opcode 0x02` + 5 字节 `node_id` 槽 + 5 字节 `parent_id` 槽 + 预编码 `order/style_id/text_ref/tag/colSpan/rowSpan/flags` 等字节）等。每个片段内部记录需要运行期补丁的槽位**相对片段首的字节偏移**（`localSlotOffset`）与槽种类（`node_id` / `parent_id` / `style_id` / `text_ref`）。
  - 运行期拼帧到刚 `alloc` 出来的目标 `Uint8Array` 视图：按 op 发送顺序把各片段 `view.set(segBytes, cursor)` 拷贝到当前 `cursor`，随后对每片段的 `patchSlots` 用 `cursor + localSlotOffset` 定位并以 `Uint8Array` 写入上述 5 字节固定编码，再把 `cursor` 推进**固定的片段字节长**（因为每个 NodeId 槽恒为 5 字节，片段总长离线恒定，不受 NodeId 位数影响！）。
  - **长度/计数字段不要用 5 字节非最短槽**：`ops_count`、`str` 长度等若用 5 字节编码虽然 `varint()` 能解，但会改变片段长与尾部偏移、增大字节量，且 `InsertNode` 各变长可选字段（`intrinsic`/`first_line`）一旦开关不同片段长也会变。因此片段按 `flags` 组合预生成有限个静态变体（例如无 firstLine/无 intrinsic 的主片段 + 少量固定变体），`ops_count` 在组帧完成后用**最小 varint**写在预留位置（或预先把 `ops_count` 写在已知偏移、用最小 varint 编码保证不超预留宽度——注意最小 varint 宽度可变，所以推荐 `ops_count` 也写固定 5 字节槽并用非最短编码，因为它位于 Header `tree_key` 之后、第一个 op 之前，**后面还有 `ops_count` 个 op，只要 op 相对片段偏移正确就不影响 op 解析**；唯一要避开的是对 `count` 型字段本身误用字节数与元素数混算——`v2.rs:515` 校验的是解码后的数值 `count <= self.remaining()`，固定 5 字节编码不改变解码出的 `count` 数值，因此安全）。将这条写清可避免实现时把「偏移固定」和「非最短 varint 对 `remaining()` 的影响」混为一谈：`count()` 检查的是数值 `count` 与剩余字节数，与 varint 自身占 1 字节还是 5 字节无关，故 `ops_count` 用固定 5 字节槽完全安全且最简单。

#### 4.9.3 `SESSIONS` 无淘汰：固定有界 `tree_key` 池【代码实证 + 设计规范】

- Rust 会话表是 `thread_local!` 的 `static SESSIONS: RefCell<HashMap<String, V2Session>>`（`layout-kernel/src/v2.rs:194`）。全仓对 `SESSIONS` 的操作只有：Full 入口 `remove(tree_key)`（`:2264`）并在结果后 `insert`（`:2278` / 失败时放回旧 `prev` `:2284`）、Delta 原地 `get_mut`（`:2293-2298`）或 remove+insert（`:2301,2307`）。**没有任何按 LRU、容量或数量上限淘汰其它 `tree_key` 的逻辑，也没有导出清理任意 `tree_key` 的 API**；`0x0B Reset` 只清某个 session 内部向量（`:1697-1713`），并不从 `SESSIONS` 删除该 key。
- 每个 `V2Session` 持有 `slots`/`styles`/`texts`/`subtree_cache`/`last_boxes` 等大结构。因此 **IR 严禁生成无限递增的 `tree_key`**（如 `"l2:" + (++seq)`），否则 `SESSIONS` 会随时间无限增长直至 wasm 内存膨胀/OOM。
- **规范：固定有界 `tree_key` 池**：
  - L2 会话池大小离线固定（例如常量 `L2_POOL_SIZE = 8` 或按 M1 实测最大并发局部布局域确定的小整数），`tree_key` 只能从预分配的固定字符串池 `ir:l2:0 … ir:l2:(L2_POOL_SIZE-1)` 中取；L3 隔离会话另用一个独立的小固定池区间（或组件级固定 `tree_key`），池总键数有硬上限并写进遥测。
  - 池内槽位复用规则：一个池槽被释放给新组件复用时，若新组件想从低 NodeId 重新编号，**必须先在该 `tree_key` 上发 `0x0B Reset`（唯一 op），再发新 Full**（因为 Full 本身不重置 `high_water`，`v2.rs:1420` 会拒绝 `id ≤ previous.high_water` 的新 id；`Reset` 把 `high_water` 清 0 且置 `awaiting_full=true` 后恰好接 Full）。若不复位 NodeId，也可让 NodeId 在该 `tree_key` 上继续单调递增后直接 Full 覆盖（Full 对 `id > high_water` 的新 id 直接放行，`:1423-1427`）。推荐默认采用「池槽换主必 `Reset` → `Full`」，语义最干净。
  - 组件销毁/离屏且不再使用 L2 时，归还池槽（保留其在 `SESSIONS` 内的固定槽位供下次复用，而不是再申请新 `tree_key` 字符串），绝不无限开新 key。

#### 4.9.4 IR 裸写与 `createWasmKernel` 绝不共用 `tree_key`【代码实证 + 设计规范】

- `createWasmKernel` 在 JS 侧为每个 `tree.key` 维护影子状态对象 `tree`（`treeFor(treeKey)` 缓存于 `trees` Map，含 `highWater` `wasm-kernel.js:3893,3934-3936`、`pathToId`/`idToPath` `:3937-3938`、`liveNodes`/`meta`/`styles`/`styleById`/`texts`/`textById`/`boxStates`/`lastLines` 等，定义散见 `:3920-4160`）。Rust `SESSIONS[tree_key]` 只有一份。
- 若 IR 裸写（绕过 `createWasmKernel` 的 `tree` 更新函数）与 `createWasmKernel`（例如 L3 原 v2 管线调 `kernel.layoutDelta({ tree: treeKey, ... })`，其中 `request.tree` 字符串就是 `tree_key`，见 `wasm-kernel.js:5350,5823` 与 `rust-backend.js:2372` `tree: state.tree`）使用**同一个 `tree_key`**：
  - IR 改了 Rust 侧的 `high_water`/`styles`/`texts`/`slots`，JS `tree` 影子状态一无所知 → JS 下次 `allocateNodeId`（`wasm-kernel.js:3934-3936` 按 `tree.highWater+1` 发号）发出的 id 在 Rust 里 `≤ high_water` 触发 `v2.rs:1770` 拒绝；或两边各自 intern `style_id` 撞号但内容不同，触发 `v2.rs:2082` 拒绝；后果是持续 `protocol_error` → `awaiting_full` → 自愈 Full 风暴。
- **硬纪律**：
  - **永久不相交命名空间**：IR 裸写 LK2 使用的 `tree_key`（如 `ir:l2:*` 池键）与 `createWasmKernel` 使用的 `state.tree`/`request.tree` 字符串**绝不相同**，audit 启动时用断言在初始化时检查两个 key 集合交集为空。
  - **L2 回退到 L3 时切 key 或隔离 Full**：
    - **首选「回退切 key」**：L3 子树交给原 v2 管线在**自己的、未被 IR 裸写过的 `tree_key` 会话**上运行（例如 L3 组件专属的隔离 `tree_key`，或原 `state.tree` 会话——前提是该 `tree_key` 从未被 IR 裸写污染；若曾被污染则启用干净的备用 key 池槽）。切换时 L2 停止向旧 IR key 发送任何帧，把当前完整 live 子树一次性 Full 交给 L3 会话，做到冷启动式干净交接。
    - **「隔离 Full」的受限用法**：只有在独立子树验证/隔离会话里，才允许用一次隔离 Full 在专属 key 上重建状态；**不允许**在同一 `tree_key` 上让 IR 裸写 Delta 与 `createWasmKernel` Delta 交替/混合发送，也不允许 IR 裸写后直接把同一 key 交还给持有旧 JS 影子状态的 `createWasmKernel` 而不重建其 JS 侧状态（`createWasmKernel` 未导出按 key 清理 JS `trees` 条目的公开接口，`resetWarmTree` 仅服务 warm key 且删 `trees`，见 `wasm-kernel.js:6558-6575`，不可拿来当 live 清理接口）。因此工程落地默认一律走「切到 L3 干净 key 会话」。

---

## 5. 为什么弃用 Rust TemplateCache，以及如何修复 `styleSignature` 空转

### 5.1 弃用 Rust TemplateCache 的理由【代码实证 + 报告实证】

| 弃用原因 | 精确代码/证据锚点 | 机制后果 |
|---|---|---|
| **warm 控制器恒 `null` 死接线，启动模板预热链已断** | `src/page/boot.js:405` 定义 `createV2TemplateWarmController`，但全仓生产代码**无任何调用点**；`boot.js:1456` `let v2TemplateWarmController = null;` 初始化后再无赋值，只有 `:2173` `v2TemplateWarmController?.cancelPendingTemplateWarm?.("resize")` 与 `:2390` `v2TemplateWarmController.dispose(...)` 两处可选链/条件读取（恒空操作）。同样 `replayPendingTemplateWarmHook`/`cancelPendingTemplateWarmHook` 在 `boot.js:1454-1455` 初始化 `null`，全文件除 `typeof ... === "function"` 判断（`:1467,1471`）与置回 `null`（`:2393`）外**从无赋函数处**。且 `c335c73` 已删 `prewarm.js` 与 `warm-manifest` | 启动期不再有 warm 模板生成与预灌（模板相关代码虽留在内核与 `wasm-kernel.js:6523` `warmTemplateFrame` 等导出里，但生产主链不调它），依赖 warm 模板命中率的收益在现网等于零 |
| **资格拒收 grid 与脱流（含 absolute 伪元素）子树** | `layout-kernel/src/v2_template.rs:631-637`（`canonicalize_subtree`）：`style.is_out_of_flow()`（`WASM_BODY4_FAST` 分支）或 `position` 为 `absolute`/`fixed`（`:634`）→ `Err(TemplateUnusable)`，`subtree_is_grid`（`:596-614` 检查自身 `is_grid_container`/`display` 含 grid 及父级）→ `Err`（`:637`）；快指纹路径 `fast_structure_key` 同样拒绝（`:725-731`）。`is_out_of_flow` 定义 `compiled_style.rs:1600-1602`（`position` 为 `absolute`/`fixed`），`is_grid_container` 定义 `:1612-1613` | 现代卡牌 UI 大量 grid 容器、弹层/浮标/角标 `position:absolute/fixed` 子树直接**没有模板资格**。皇战 `elixir-row` 就因 10 个 `position:absolute` 的 `i::after` 伪元素被子树包含而连探测资格都被挡掉（`.team/work/perf/B18-elixir-miss-rootcause.md:6,29-31,59`） |
| **key 绑文本内容，改文本即换结构键** | `v2_template.rs:363-384`（`quick_mix_node_fields` 签名 `:369-379`：`hash :370`、`tag :371`、`text :372`、`metrics_rev :373`；`hash` 混入 `:381-383`：`tag :381`、`text :382`、`metrics_rev :383`）与 `:513-515`（`encode_canonical_bundle` `push_str(out, source.text(index))`）、`:754-758`（`fast_structure_key` 把 `source.text(index)` 混入 quick_key） | 模板 `structure` 摘要包含每个节点**完整文本字节**。数字/文案一变，`structureCanonicalBytes` 与 `structure_digest` 就变，旧文本对应的模板条目无法直接恢复新文本布局——`.team/work/perf/B18-fixed-pipeline-audit.md:160` 已明确结论「命中恢复不能替代被改文本的布局（模板键含文本）」。这与 TextSlot 高频改数字的目标正面冲突 |
| **key 绑 `viewport_gen`（及 `font_metrics_rev`、引擎/样式 rev）** | `build_constraint_key`（`v2_template.rs:816-880`）把 `viewport_gen` `push_u32` 进 constraintKey（`:866`），末尾还有 `TEMPLATE_ENGINE_REV`（`:876`）、`font_metrics_rev`（`:877`）、`TEMPLATE_STYLE_SCHEMA_REV`（`:878`）；`note_viewport` 在每次 `step` 头部执行（`v2.rs:2260`） | 任何视口宽高/DPR 改变（真实窗口 resize、移动端地址栏变化、DPR 切换）推进 `viewport_gen`，所有已存模板 constraintKey 立即失配；字体代次 `font_metrics_rev` 变同样全局失效。跨设备/跨会话离线预烘模板键也不通用（必须按当前环境重建 constraintKey） |
| **连带 DeckOps8 纯文本快路径 `entries>0` 恒不触发** | `src/layout/wasm-kernel.js:5381-5399` `eventFastPathTemplateReady()`：前面检查 `__typoraDisableTemplateCache === true`、`__typoraDisablePrewarm === true`、`__typoraPrewarmWarmAdvances === false` 及 `__typoraPrewarmDisabledStages` 含 `P3` 都直接 false，最后一句 **`:5398 return lastTemplateStats.entries > 0;`**。调用点在 `tryLayoutDeltaEventFastPath` 内 `:5500`（`if (!eventFastPathTemplateReady()) return null;`），外层在 `layoutDeltaV2` `:5844-5846` 只有该函数返回非 null 才走快路径。`lastTemplateStats.entries` 只由 `recordTemplateStats` 从内核回包 `template_entries` 更新（`wasm-kernel.js:4961`），而 `template_entries` 来自全局 `v2_template` 缓存条目数（`v2.rs:1250`） | 因为启动 warm 层已删除、生产不跑 warm 帧捕获模板，全局模板缓存无 warm 来源，**`lastTemplateStats.entries` 保持 0**，`eventFastPathTemplateReady()` **恒返回 false**。于是本为「1-upsert 纯文本事件」（即 HUD/timer/圣水文本更新）专门写的 DeckOps8 快路径在现网一次都不触发，全部退回通用 `layoutDeltaV2` `opsPrep` 路径（这也解释了 `d4c580b.md:268` 提到的 DeckOps8 fast path 后小事件仍受通用链成本限制的现场） |
| **缓存容量与内存税** | `v2_template.rs:5` 注释：容量 1536 条 / 50 MiB 硬顶 LRU | 即使预热灌满，条目维护、FNV 摘要/canonical 字节构建（`canonicalize_subtree` `:623` 预分配 `Vec` 容量可达 `64 + n*1400`）与 constraint 编码本身也吃 CPU 与内存，而最终只为「结构+文本完全不变、仅外部约束允许复用的子树」服务，性价比远低于离线预编译 IR 直接给布局几何/样式槽 |

**结论（决策规范）**：`audit` 的 L2/L3 不以 Rust TemplateCache 命中作为性能前提，不恢复 prewarm / warm-manifest / Live Self-Warm（防回潮见 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md:16-41`：Live Self-Warm 正式 A/B 揭幕慢 `+54.65ms` 且留 26,160 像素恒定差）。L2 直写帧建议默认带 `flags` 的 `0x02`（`disable_template`）位关闭内核模板探测，以消除每次 `cache_lookup` 里的 `fast_key`/`probe` 尝试（参照 `B18-layout-solve-split-9912cda.md:13` timer 模板相关占 step corr 16.9% 的观测），是否带 `0x02` 的最终开关默认态以 M1 `windowValid=true` A/B 与盒/像素等价门裁决（`【未证实待验】` 默认位定案留 M1）。IR 自身的「模板化」发生在**离线组件 IR 预编译**（预编译 DOM 骨架、样式表 id 与槽位绑定，与文本值解耦），由 audit 自己的保留态实例与 L1/L2 路径承接，不依赖 Rust TemplateCache。该决策同步登记到 [DECISIONS.md](DECISIONS.md)（由文档维护方汇总）。

### 5.2 `styleSignature` 含 `opacity`/`zIndex` 而 Rust `changed_mask=0` 的空转与修复【代码实证 + 设计规范】

#### 现状空转链（逐环实证）

1. **请求侧把绘制键打进样式对象**：`src/layout/rust-backend.js:70-91` 的 `STYLE_KEYS` 第 2 行（`:71`）包含 `'visibility', 'opacity', 'zIndex'`，经 `styleFor`（`:93-110`）与 `compactStyle`（`:387-413`）写入 `entry.style`。同时 `compactStyle` 内部 `COMPACT_STYLE_CACHE` 按源样式引用缓存，`styleObjectsLayoutEqual`（`:375-385`）也只比这 84 个键（包含 `opacity`/`visibility`/`zIndex`），把这三键当作「布局比较键」的一部分。
2. **JS `styleSignature` 也包含三键**：`STYLE_FIELD_KEYS`（`src/layout/wasm-kernel.js:48`）末尾三位正是 `"opacity", "visibility", "zIndex"`。`styleSignature`（`wasm-kernel.js:1356-1370`）及签名缓存 `STYLE_SIGNATURE_CACHE`（`:714,730,1348`）基于完整样式键值计算，所以 `opacity`/`zIndex`/`visibility` 任一变，`styleSig` 必变。
3. **Delta 因此发出真实 `kernel_step` 调用，绕过空 op 早退**：`layoutDeltaV2` 既有节点循环中 `newStyleSig !== oldMeta.styleSig`（`:6202`）成立 → `getOrCreateStyleId` 分配新 `styleId`（`:6203`，`tree.styles.set`/`tree.styleById.set` `:4410-4412`）→ push `OP_UPSERT_STYLE` 与 `OP_SET_STYLE`（`:6205-6206`）→ 使 `ops` 非空。代码原本在 `:6366-6374` 准备了「本帧只有 paint/no-op 变化（例如 class 切换后 CompiledStyle 未变）不调用 `kernel_step`」的早退（`:6368` `if (ops.length === 0)`），但因为 `opacity` 让 `CompiledStyle` 本身变了、`styleSig` 也变了，`ops` 里已被塞进两个 op，**`:6368` 早退完全拦不住** → 继续 `buildDelta` 编码 + `sendV2` 调 `kernel_step`（`:6436`）。
4. **Rust 端算出 `changed_mask = 0`，什么都不重排**：`SetStyle`（`0x05`）在 `layout-kernel/src/v2.rs:1958` 调 `session.styles[old_style_idx].changed_mask(&session.styles[new_style_idx])`（实现于 `layout-kernel/src/layout/compiled_style.rs:1794-1827`，逐字段查 `style::key_mask(key)` 于 `:1820`）。`style::key_mask`（`layout-kernel/src/style.rs:305-306`）与 `style_key_mask`（`v2.rs:868-869`）均明确：
   ```rust
   // 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）。
   "opacity" | "visibility" | "zIndex" => 0,
   ```
   `compiled_style.rs:1854-1857` 的单测也专门断言 paint-only 变化 `changed_mask == 0` 且 `font_metrics_id` 不变。回到 `v2.rs:1974-1985`：`old_display_none == new_display_none` 且 `changed_mask == 0` 时两个标脏分支都不进 → 布局不脏 → `produce_output` 输出空 `boxes`/`lines`（只回 `stats` 计数）。JS 收到后仍跑完 `decodeOutputFrame` 与 `decodedToResponseTimed`（产出空响应）和 `prep.commit()`。

结论：一个纯 `opacity`/`zIndex`/`visibility` 动画（或按钮透明度状态切换），在 typora 现网每帧都会白付 **`styleSignature` 重算/校验 + 新 `styleId` intern 与表插入 + `UpsertStyle`/`SetStyle` 二进制编码 + `api.alloc`/`set` 拷贝 + 一次完整 `kernel_step` wasm 往返（含 Rust 样式解码比较、`changed_mask` 逐键扫描、`V2Session` journal push）+ LKO2 解码**，而 Rust 最终 `changed_mask = 0` 不改任何盒。这是典型的「绘制参数误进布局内核」架构错配。

#### audit 修复规范：绘制参数不进内核

1. **内核布局样式记录剔除 3 个 `changed_mask=0` 键**：IR 预编译布局样式表只编码 `STYLE_FIELD_KEYS` 中 `key_mask != 0` 的 **87 个非零掩码键**（脚本核对结果：90 键中 `zero-mask` 精确等于 `['opacity', 'visibility', 'zIndex']`，其余 **87** 键掩码非零；其中 `overflowX`、`gridColumn`、`gridRow`、`chWidth` 这 4 键不在 `style::key_mask` 显式匹配列表中，命中 `_ => return None`（`style.rs:307`）→ `CompiledStyle::changed_mask` 的 `None => return style::MASK_ALL`（`compiled_style.rs:1822`）保守按全量失效处理——它们**必须保留**在内核样式记录里，不能当纯绘制键删掉！因此精确边界是：只剔除 `opacity`/`visibility`/`zIndex` 三键，保留其余 87 键，一个都不能多删）。
2. **`style_id` 与 `styleSignature` 对绘制参数天然免疫**：IR L2 样式表按离线样式槽位直接给固定 `style_id`（不再跑 JS `styleSignature`），编译期已把 `opacity`/`visibility`/`zIndex` 从该记录排除，所以这三个属性任意变化时 **`style_id` 不变、不生成 `UpsertStyle`/`SetStyle`、不调用 `kernel_step`**。
3. **三键改由绘制与命中层消费**：
   - `opacity`、`visibility`：写入 IR 保留态实例的绘制参数 SoA（如实例 `opacity`/`alpha`、`visibility` 标志位，供绘制批与 `painted` 判定 `tree.js:4521-4527` 使用），在绘制批内直接生效，不重排。
   - `zIndex`：不改变盒几何，但改变 **stacking order 与命中顺序**（`events.js:79-106` `stackingKey`/`stackingPhase`/`hitOrderChildren` 读 `layoutStyleOf().zIndex`）。在 IR 中 `zIndex` 变更只需更新 IR 实例的 z-order 排序键/桶（绘制顺序见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)，G0 命中排序见 §3.4），**依然不进布局内核**。若 IR 节点仍需通过 `layoutStyleOf` 被外部兼容代码读取 `zIndex`/`opacity`/`visibility`，由 `_computed`/IR 样式读回层（见 05 的 `_computed` 与 `getComputedStyle` 契约）提供完整含绘制属性的值，做到「DOM 读回全量、内核输入仅布局键」两端各取所需。
   - 伪类/规则级副作用检查：`opacity` 修改会不会间接触发 `will-change`/`transform` 之类的布局键？在 IR 编译期样式属性来自展开后的确定计算样式，编译期逐键映射到布局 87 键或绘制槽即可静态确定；运行时不得把 CSS 原始 `style` 串未经分离地整包塞给 L2 `SetStyle`。
4. **范围边界声明**：该修复作用于 audit 的 IR/L1/L2 路径（对这些路径硬门可要求纯绘制属性变更 `kernel_step` 次数 = 0，类似 L1 `kernel_step=0` 门）。对回退到 L3 原 typora v2 管线的子树，仍沿用 `wasm-kernel.js` 现状行为（不为了本优化去改 L3 基线行为或虚报收益）。

---

## 6. 文本管线：现状坑实证与 TextSlot 目标协议

### 6.1 现状文本管线七处实证缺陷【代码实证】

#### 6.1.1 advances 来自 canvas `measureText` 前缀差分（`measure.js:652`），DOM 探针只补行高四项

- **advances 真来源**：hostless（生产 UINode）文本 advances 走 `advancesHostlessCached`（`src/text/measure.js:820-909`）→ 分 run `computeRunRecord`（`:685-715`）→ `prefixAdvancesOf`（**`src/text/measure.js:652-671`**）：
  - `apply(meta.font, meta.spacing, meta.variant)` 设 canvas 字体与 `letterSpacing`（`:653`）；
  - 对每个 Unicode code point 字符 `ch`（`Array.from(drawn)` 在 `:658` 先分配字符数组），执行 `consumed += ch.length` 和 **`const prefix = drawn.slice(0, consumed)`（`:660` 每字切一个新字符串）**，先查 `readPrefixWidth` 缓存（`:662`），miss 则 **`ctx.measureText(prefix).width`**（`:664`），然后 **`out.push(width - previous)`** 相邻前缀差分得到该字 advance（`:667-668`）；最终总宽 `previous`（`:670`）。这是**canvas 前缀差分法**（借前缀差把 kerning 包含进去），不是 DOM 逐字宽度探针。
  - 附加验证与回退：分 run 拼装后还会用整串 `measureText`（`whole`）核对 `sumWidth` 与 `Math.fround` 是否相等（`measure.js:883-891`），不等则 `assemblyFallback` 回退整串 `prefixAdvancesOf`（`:897`）；多字 run 校准 `calibrateSplitSafety`（`ensureCalibration` `:673-683`）也可能判不安全走 fallback。
  - **DOM `layoutRun` 不服务生产 hostless 路径**：`layoutRun`（`measure.js:1170-1220` 用 `document.createRange()` 逐字 `range.getClientRects` 算 `lefts` 差分，`:1191-1214`）在 `:1177-1180` 明确 `if (!domProbes) return null;` 与 `|| !host || /[\r\n]/.test(value)) return null`——生产 UINode 没有 DOM `host`（`src/layout/text-batch.js:146-147` 注释「boot 运行期 UINode host 为空」、`measure.js:1141` 注释「生产 UINode 没有 DOM host，layoutRun 会返回 null」），因此 `width` 也用 `m.width`（canvas 整串 `measureText` `:755,790` 与 `:1147` `layoutWidth > 0 ? layoutWidth : m.width` 回退）。wx 真机 `domProbes=false`（`measure.js:152-155` 注释）更是纯 canvas。
- **DOM 探针只补行高四项**：非空非纯空白文本在 `measure.js:769-776` 调 `probePair`（或分离 `probe`/`probeLine`）拿到 `layoutProbe` 与 `lineProbe`，其结果里只有这 **4 个字段**来自 DOM 探针（对非 hostless 分支为 `:793-794,799-800`、对 hostless 组装为 `:1150-1151,1158-1159`）：
  1. `strutAscent`（取 `layoutProbe.strutAscent > 0 ? layoutProbe.strutAscent : boxAscent`）；
  2. `normalLineHeight`（取 `layoutProbe.natural > 0 ? layoutProbe.natural : boxAscent + boxDescent`）；
  3. `lineAscent`（`lineProbe.ascent`）；
  4. `lineBoxHeight`（`lineProbe.box`）。
  DOM 探针数值本身由 `marker.getBoundingClientRect().top` 与 wrapper 矩形差算出（`measure.js:477` `strutAscent`/`natural`、`:482` `line.ascent`/`line.box`）。而 `ascent`/`descent` 取自 canvas `m.fontBoundingBoxAscent/Descent`（`:757-758`），`xHeight`/`chWidth`/`spaceWidth` 取自 canvas `ensureFontMetrics`（`:641-647` 测 `"x"`/`" "`/`"0"`）。
- **行高四项不同源隐患**：空白/纯空白文本在 `:765-768` 直接不建 DOM 探针（`strutAscent:0, natural:0` 走 canvas 回退），`domProbes=false`（wx 真机）时也全部退回 `boxAscent`/`boxAscent+boxDescent`（canvas font box）。**不同平台/不同分支量出来的行高四项不是同一口径**：这正是 Live Self-Warm 预灌度量与按需度量不一致、产生 26,160 像素固定差并被正式 A/B 否决的同族机制（`HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md:33-41`）。

#### 6.1.2 `metaOf` 先算后查、`preloadEntries` 恒空仍拼 `preloadKey`、FSM-1 命中仍 `JSON.stringify` 19 元数组

1. **`metaOf` 先算后查（双层先后颠倒）**（`src/layout/text-batch.js`）：
   - 外层：`request` 在 `:114` 先执行 `const meta = metaOf(rawStyle)`，直到 `:124-125` 拼完 `dedupeKey` 才 `byKey.get(dedupeKey)` 做批内去重。一个批次里 20 个相同卡片标题请求，`metaOf` 会完整跑 20 次，事后去重只省了入队 `measure` 次数。
   - 内层：`metaOf`（`:74-110`）先 `styleMetaCache.get(rawStyle)`（WeakMap 按对象身份查，`:76-78`）——`innerHTML` 重建产生新 `_computed`/`cssStyle` 对象时必 miss；miss 后**在 `:80-82` 先执行 `prepareStyle(rawStyle)`（注入自 `boot.js:1451` 的 `cssStyleOf`）、`computeSig(cssStyle)`（`fontSignatureOf`）、`styleCompactKeyOf(cssStyle)`**，然后才在 `:94-95` 拼 `contentKey` 去查 512 条内容 LRU `metaContentCache`。也就是说 **`metaContentCache` 命中时，`cssStyleOf`、`fontSignatureOf`、`styleCompactKeyOf` 这三个最贵的步骤已经全部跑完了**，内容 LRU 命中只省了 `:100` 的 `fontStylePrefix` 拼串与复用 `meta` 对象！这与 profile 中「735–1,061 次 `JSON.stringify`、约 5,600 次 `Object.keys` 只为查缓存」的实测现象完全对上（`docs/ARCHITECTURE-AND-VISION.md` §3.3 `styleCompactKeyOf` `text-registry.js:75-103` 每次 `Object.keys` 排序再 `JSON.stringify(parts)`）。
2. **恒空 `preloadEntries` 仍拼 `preloadKey`**：
   - `preloadEntries = new Map()`（`src/layout/text-registry.js:212`）只被内部函数 `preload(entries)`（`:315` 起，写入在 `:354-387`）填充。全 `src/` 检索 `.preload(` / `preload(` 调用点：**生产代码没有任何调用 `textRegistry.preload` 的地方**（只有 `text-registry.js:315` 定义、`:521` 导出以及 `lookupPreload` 在 `text-batch.js:151` 被调）。启动 prewarm 层被 `c335c73` 删除后，`preloadEntries.size` 在生产中**恒为 0**。
   - 然而 `text-batch.js:147-159` 对每一条新 `dedupeKey` 请求（只要 `!(node && node.host)`，生产全部命中）都调 `textRegistry.lookupPreload({ fontKey, styleCompactKey, text, variant, viewportBits, metricsRev, options })` → `lookupPreload`（`text-registry.js:394-409`）先跑 `normalizePreloadFields`（分配规范化对象并 `String()` 转换字段，`:175-185`），做完 `metricsRev`/`viewportBits`/`fontKey` 三项检查（`:396-398` 都通过后）在 **`:399` 直接执行 `preloadEntries.get(preloadKeyOf(fields))`** —— **从不检查 `preloadEntries.size === 0`**，于是每条请求都白拼一次 9 段 `keyPart` 长字符串 `preloadKeyOf`（`:163-173`：fontKey、styleCompactKey、text、variant、viewportBits、metricsRev、sample、styleProbe、lineHeight 共 9 段 `len:text` 拼接），然后在空 Map 里 `get` 返回 `undefined`。
   - 此外即便真有 preload 命中，`lookupPreload` 返回时也执行 `cloneMetrics(entry.metrics)`（新建对象）与 `entry.advances.slice()`（新建数组）（`:404-405`）。audit 新文本层应彻底删掉这条空转的 phase0 preload 路径（或最低限度把 `if (preloadEntries.size === 0) return null;` 放在 `normalizePreloadFields` 之前——但 TextSlot 根本不调用 `lookupPreload`）。
3. **FSM-1 命中仍建 19 元数组并 `JSON.stringify`**：
   - FSM-1（字体签名纯函数 memo，默认开）入口 `fontSignatureOf`（`src/text/font-signature.js:795-799`）默认调 `fontSignatureOfMemo`（`:747-791`）。
   - 每次调用先做：外层读 `fontFamily`（`:751-752`）→ **`:754-759` 分配一个 19 元素数组 `arr`**（`usedFontFamily` 到 `synthesis` 共 19 个字段）→ `:761-765` 循环 19 项做原语类型与有限数校验 → 外层 Map 桶查找与二见惰性准入判断（`:766-778`）→ **`:779` 无条件 `const k = JSON.stringify(arr)`** → 内层 `inner.get(k)`（`:780`）→ 命中则 `:781` 返回缓存签名对象。
   - 所以**即便 FSM-1 完全命中**，每次仍付 19 次属性读取、1 个 19 元数组分配、19 次类型循环、一次 `JSON.stringify` 生成数组字符串、一次字符串哈希 `Map.get`；它省掉的只是 `computeFontSignatureOf` 的深层 `canonicalJsonValue` key/`keyBytes`/`fontString`/`fields` 对象构造（`:556-695`），而 `styleMetaCache`/`metaContentCache` miss 后 `fontSignatureOf` 仍每次进这里。对每帧更新数字的 TextSlot 而言，这层「纯函数签名序列化」本来就不该存在于热路径。

#### 6.1.3 `STYLE_KEYS` 84 键漏 `wordSpacing`/`fontStretch`（`rust-backend.js`）

- **实证差集**：`src/layout/rust-backend.js:70-91` 的 `STYLE_KEYS` 数组实测长度 **84**；`src/layout/wasm-kernel.js:48` 的 `STYLE_FIELD_KEYS` 长度 **90**。差集精确为 6 个键：**`overflowX`、`wordSpacing`、`fontStretch`、`gridColumn`、`gridRow`、`chWidth`**（脚本差集核对）。其中 `chWidth` 有专门补写逻辑（`rust-backend.js:870-871,996-997,1266-1268` 的 `entry.style = { ...style, chWidth: font.chWidth + 'px' }`），但 **`wordSpacing`、`fontStretch`（以及 `overflowX`、`gridColumn`、`gridRow`）在全 `rust-backend.js` 中没有补写路径**（全文 grep 这三个键除 CSS 字符串外无匹配——`wordSpacing`/`fontStretch` 在 `rust-backend.js` 中连出现都没有）。
- **影响链**：`styleFor`（`rust-backend.js:95` `for (const key of STYLE_KEYS)`）与 `styleObjectsLayoutEqual`（`:378` 只比 `STYLE_KEYS`）以及 `compactStyle`（`:400` 基于 `styleFor`）都会**丢弃 `wordSpacing` 和 `fontStretch`**。结果是：如果某元素设了 `word-spacing` 或 `font-stretch`：
  - 文本度量侧 `fontSignatureOf` 是**读取并计入 `wordSpacing`/`fontStretch`** 的（`src/text/font-signature.js:564-566` 读取、`:624-625` 进 `keyTuple`，`apply` 时也把 `wordSpacing` 写 canvas，`measure.js:614` `wordSpacing: record.wordSpacingCss`）→ 量出来的宽度/advances 带了 `word-spacing`；
  - 但送进内核的 `entry.style`（经 `compactStyle`）**不带 `wordSpacing`/`fontStretch`** → 内核 90 键 typed StyleRecord 本来支持这两键（`wasm-kernel.js:48` 下标 72/81、`style.rs:287-288` 把两者都列进 `MASK_FONT`、`v2.rs:850-851` 同）却收不到值，内核只能按默认 `normal`/`normal` 排版；同时 `styleObjectsLayoutEqual` 因不比这两键还可能把仅 `wordSpacing` 变化的更新判为布局相等而跳过重发。此外 `set src`/`Style` 写入的 `ACTIVE_LAYOUT_PROPS` 判定（如 `tree.js:1029` `markDirty(ACTIVE_LAYOUT_PROPS.has(key) ? 'layout' : 'paint')`）与 IR 属性脏收敛也应核对这两键（见 05 属性判脏规范）。
- **现网影响面如实标注**：【代码实证】对 9 款游戏当前源码（CSS/HTML/TS/JS，排除 `node_modules`/`site`/`decompiled`/打包产物）只读检索 `word-spacing` 与 `font-stretch` 声明，**9 款命中均为 0**，因此这两个键的缺失对 9 款现网属于**潜伏缺陷而非已观测到的线上错因**（【未证实待验】是否经外部样式表或 UA 间接引入未声明值——编译器 `IGNORED` 列表与规则编译产物另以 M0 扫描核实）。【设计规范】audit IR 预编译样式表直接按 90 键（剥离 3 个纯绘制键后的 87 个内核布局键）编码，`wordSpacing`/`fontStretch` 与其余 4 个差集键全部由 IR 样式编译器显式处理（`gridColumn`/`gridRow` 简写展开四长手按 IR 规则规范化，`chWidth` 在字体度量就绪后按槽位注入或随样式表一起预编），不再经过 84 键 `STYLE_KEYS` 漏斗。

#### 6.1.4 `glyphs.js` `lineQuads` 用 `cumulative` 二次测宽 + `scale`/`0.7–1.4` 拉伸补偿【代码实证】

- **二次测宽**：布局阶段 `measure.js` 已算过一次文本宽/advances 并经 `TextBundle` 送进内核排版，但绘制侧 `src/text/glyphs.js` 的 `lineQuads`（`glyphs.js:645-796`）在 `lineQuadCache` miss 后（`:653-668`），于 **`:669`** 调用 **`cumulative(font, letterSpacing, line.text, v)`** 再测一遍整行累计宽 `widths`（`cumulative` 定义 `:504-516`）。`cumulative` 维护的是**独立的一份 `widthCache`**（`:450,506-507`），键为 `font + "|" + letterSpacing + "|" + v.key + "|" + text`，与布局侧 `measure.js` 的 `shapingCache`/`widthCache` 前缀缓存完全不共享；miss 时调 `surface.measurePrefixWidths(text, chars)`（`:511`），其实现 `src/text/measure-surface.js:157-167` 用 `prefix += unit` 逐字拼前缀再逐个 `measureWidth(prefix)`（即逐次 `ctx.measureText(prefix)`，`:164`）——又是 O(n) 次前缀串拼接与 `measureText` 调用。此外 `lineQuads` 在 `lineQuadCache` 键中虽绑了 `glyphPlanMetricsRev()`（`glyphs.js:657`）和 `goldenRev`（`:657`），但底层 `cumulative`/`widthCache` 没有（见 §6.1.6 缓存漏洞）。
- **笔位与拉伸补偿链**（`glyphs.js:670-788`）：
  - `measured = widths[widths.length - 1]`，`scale = target / measured`（`:671-673`，`target` 为布局给的 `line.width`）；
  - 逐字目标步进 `steps` 优先取 `line.starts` 相邻差（`:678-686`），没有 `starts` 时调 `domAdvances(font, letterSpacing, line.text, v)`（**DOM 探针逐字推进**，`:687-690`）；若 `steps` 总和与 `target` 偏差超 5% 则弃用（`:691-699`），否则按 `fit = target/sum` 缩放 `steps`（`:695-697`）；
  - 再算每字 `raw = widths[i+1] - widths[i]`（`:716`）与 `ratios[i] = steps[i] / raw`（`:718`），按 `totalScale` 与中位数判 `kernLike`（`:726-731`），最后给每个字形算缩放系数 **`s`**：kernLike 时先钳到 `0.97–1.03`（`:734`），然后统一 **`s = Math.min(1.4, Math.max(0.7, s))`（`:735`）**，写入 `scales[i]`/`scalesY[i]`（`:736-737`；若与 1 差 <1% 则归 1）；
  - 绘制时笔位推进 `advance = steps ? steps[index] : rawStep * scale`（`:754`），`x += advance`（`:786`），而字形 quad 矩形宽高乘以 `scales[index]`/`scalesY[index]`（`:778-779`）把字形横向（非 kernLike 时也纵向）拉缩去贴合。
- **问题本质**：布局用内核 `advances` 折行、绘制用 `line.starts`/`domAdvances`/`cumulative` 另一套步进，再用 `scale` 与 `0.7–1.4`（即允许 ±30% 压缩到 +40% 拉伸！）去硬拉字形宽度弥合两套度量差。这让同一字符串在「布局盒」「行盒」与「字形笔位」上存在三套不完全一致的几何，也是字宽差（如交接中记录的 `#h-mult` 字宽 +8.36px 等 P2 残差）与形变失真的温床。

#### 6.1.5 颜色烘进 RGBA cell 键【代码实证】

- `cellFor(font, letterSpacing, ch, bucket, fillRaw, strokeRaw, variant, rasterScale)`（`src/text/glyphs.js:518-527`）的 `cells` 键（`:525-526`）由 `font + "|" + letterSpacing + "|" + v.key + "|" + fill + "|" + (stroke ? "s" + stroke.width + "|" + stroke.color : "") + "|" + ch + "|" + bucket + "|r" + boost` 拼成——**前景色 `fill` 与描边色 `stroke.color` 都进了键**。
- 光栅化时 `ctx.fillStyle = fill; ctx.fillText(ch, x, y)`（以及 `ctx.strokeStyle = stroke.color; ctx.strokeText(...)`，`:566-574`）直接把颜色画进图集 canvas 像素；输出 quad 的颜色恒为 `WHITE_TINT`（`:781`），不做顶点色 tint。
- 后果：同一字形换 10 种文字颜色（例如卡牌稀有度色、圣水/金币/血条数字颜色、hover/受击颜色动画）就要在图集里烘 10 份不同颜色的 cell——代码注释自己都写明「颜色进缓存键后 cell 数会成倍增长」（`:813`）与「颜色进缓存键后 cell 数会成倍增长，溢出后要有一次重新光栅化的机会」（`:813`）。颜色动画还会持续申请新 cell 推高 `cells.size`，加剧 `atlasOverflow`（而 `atlasOverflow` 在 `scene.js:435-437` 触发 `atlas.reset()` 整图集重开，进一步放大重建抖动）。

#### 6.1.6 字体晚到不清 `widthCache`/`cells` 的缓存漏洞【代码实证】

这是逐行追踪确认的真实一致性漏洞，完整链条如下：

1. **字体失效入口只清 `measure` 与 `metricsRev`**：`boot.js:1483-1493` 监听 `document.fonts` 的 `loadingdone` 与非 boot 即载完成的 `fonts.ready` → `invalidateFonts(reason)` → 调 `clearCompatMeasureCache()`（清 `compat/src/ui/text.js` 度量缓存）与 `measure.invalidateFontMetrics(reason)`（推进 `measure` 的 `metricsRev` 与 font metrics 代次）。`v2MetricsRevision` 控制器同步 `metricsRev`（`boot.js:1461-1475`）。
2. **上层 `lineQuadCache` 与 `scene` 字形计划缓存有 `metricsRev` 防护，确实会失效**：`glyphPlanMetricsRev()`（`src/text/glyphs.js:25-28` 从 `globalThis.__typoraV2MetricsRevision.metricsRev` 读）被放进 `lineQuadCache` 键（`glyphs.js:657`）、`scene.js` `glyphStyleCache` 版本字段（`src/page/scene.js:638-642`）和 glyph 计划键（`scene.js:832`）。字体代次变化后，`lineQuadCache` 查不到旧条目，会重新执行 `lineQuads` 函数体。
3. **但底层 `widthCache` 与 `cells` 不含 `metricsRev`，且字体变化时根本不清**：
   - `widthCache`（`glyphs.js:450`）：键（`:506`）只有 `font|letterSpacing|v.key|text`，**没有 `metricsRev`/`fontGeneration`**；全文件 `widthCache.clear()` 调用次数为 **0**——连 `reset()`（`:814-835`）里也只清 `lineQuadCache`（`:815`）、`cells`（`:824`）、`prepared`（`:825`），**不清 `widthCache`**（也不清 `metricCache`）！因此字体晚到后 `cumulative`（`:507`）命中旧键直接返回用旧回退字体测出的 `widths` 数组。
   - `cells`（`glyphs.js:447`）：键（`:525-526`）同样**没有 `metricsRev`**；`cells.clear()` 只在 `reset()`（`:824`）执行，而 `atlas.reset()` 在 `scene.js` 的唯一调用点是 **`atlasOverflow` 为真时**（`scene.js:435-437`）——字体 `loadingdone`/`metricsRev` 变化时 `boot.js` 和 `scene.js` **都不会调用 `atlas.reset()`**。于是 `cellFor`（`:527`）命中旧键直接返回用旧回退字体画好的字形贴图 UV 与 `advance`（`cell.advance` 存在 `:588`）。
4. **后果**：字体晚到后上层计划缓存虽然「正确地」重跑了 `lineQuads`，但重跑内部调用的 `cumulative` 和 `cellFor` 双双命中**回退字体时代的旧 `widths` 与旧像素 cell**，于是拿旧字宽摆位、贴旧字体字形——重排重绘都做了却画出错误结果（比单纯不重排更隐蔽，且 `atlasOverflow` 清掉 `cells` 后仍清不掉 `widthCache`）。修复铁律见 §6.2：所有字宽与图集缓存一律绑 `fontGeneration`/`metricsRev` 并在代次变化时主动清桶/重建图集，绝不依赖上层缓存挡脏。

#### 6.1.7 `TextSlot` 若进 `live` 会被 `dropRunsContaining` 拆段重烘【代码实证】

`src/page/scene.js` 的段切分与失效逻辑（【代码实证】行号按 `c8b2f04`）：

- **段切分**：`scene.js:4432-4447`（普通帧）与 `:4449-4488`（滚动偏移帧）：对每个绘制顺序项 `item`，计算 `isLive = (live && live.has(item)) || isCanvasItem(item) || hasBackdrop(item)`（`:4437` / `:4453`）。一旦 `isLive` 为真：
  ```js
  if (run) { segments.push(run); run = null; }
  segments.push({ liveItem: item });
  ```
  即**每个 live item 都会截断当前累积的静态 `run` 段、自己单独占一个 `{ liveItem: item }` 段**。之后执行段循环（`:4494-4499`）：`if (segment.liveItem) { drawItem(segment.liveItem); continue; }`，且静态段若 `segment.items.length < 4` 也不建离屏纹理直接逐个 `drawItem`（`:4496-4498`）。也就是说文字若进 `live`，会把一整块静态 UI（卡片背景、边框、装饰图、按钮底）在文字前后**切成多个碎段**，失去「一大块静态段 1 次 `drawLayer` 贴图」的收益，退化为大量逐 item 绘制。
- **删纹理重烘**：`dropRunsContaining(changed)`（`scene.js:243-254`）遍历整个 `runCache`（`[...runCache.entries()]` 先复制一遍 Map 条目数组 `:245`），对每个变体检查 `entry.items.some((item) => changed.has(item))`（`:248`），命中即 `dropRun(entry)` → **`renderer.deleteTexture(entry.texture)` 删除整张离屏纹理**（`:237`）并从 `runCache` 移除。`dropRunsContaining` 在增量刷新/局部失效路径被高频调用（`:1174,3180-3229` 中 `:3229` `if (!sameLive && incLive.size) dropRunsContaining(incLive)`、`:3921-3923` 对 `nextLive`/`live` 调 `dropRunsContaining`、`:3405` 等）。
- **结论**：把 TextSlot 对应的 item 放进 `scene` 的 `live` 集合（或每次文本更新都让 item 作为 changed 项触发含它的 run 被 `dropRunsContaining`），结果是**改一个 HUD 数字或倒计时文本就把包含它的整块静态大段纹理删掉重光栅**，同时还要承受 live 拆段带来的绘制碎片化。这正是 typora「FBO 段缓存整段重光栅」天花板在文本高频更新场景的微观机制。因此 TextSlot **必须常驻动态批、不进 `live`、不作为 `runCache` 静态段成员**（规范见 §6.2）。

### 6.2 TextSlot 目标协议【设计规范（基于上述代码实证）】

TextSlot 是 IR 组件里**有确定 `fontKeyId`、只改文本内容/颜色/可见性而不改样式骨架**的文本槽位，配合 L1（槽位直写）与 L2（局部布局）使用；组件 IR 与槽位定义衔接 [02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)，渲染合批接口衔接 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)。

#### 6.2.1 TextSlot 数据绑定：直接绑预注册 `fontKeyId`，跳过 `metaOf`

- 离线 IR 编译期为每个文本样式槽确定规范化后的完整字体样式（含 `fontFamily`/`fontSize`/`fontWeight`/`fontStyle`/`fontStretch`/`letterSpacing`/`wordSpacing`/`textTransform`/`fontVariantNumeric`/`fontFeatureSettings`/`fontKerning`/`direction` 等），预注册成字体签名表项，分配**稠密整数 `fontKeyId`**（与离线字体预烘表主键一致）。`fontKeyId` 对应的固定记录内含：`fontString`（canvas `ctx.font` 直接赋值串）、`letterSpacingCss`、`wordSpacingCss`、`variant`、`fontSigId`/`font_metrics_id`、预烘行高四项与预烘 advance/kerning 表索引。
- TextSlot 实例只存 `{ fontKeyId: u32, textOrHandle, color, ... }`，运行时更新文本**直接拿 `fontKeyId` 查数组（整数索引，无字符串键、无 `WeakMap`）**，**禁止调用** `metaOf`（不跑 `cssStyleOf`/`prepareStyle`、`styleCompactKeyOf`、`fontSignatureOf`、19 元数组 `JSON.stringify`、`metaContentCache` 拼键与 `lookupPreload`）。这从结构上消除了 §6.1.2 的全部键税，而不是给 `metaOf` 再打补丁。
- `style` 输入若来自 IR 离线预编译样式表，其 `compactStyle` 等阶段也一并被离线预计算替代（不再走 `rust-backend.js` 的 `COMPACT_STYLE_CACHE` 运行时规范化）。L1 热路径因此能满足 M1 单槽 JS ≤ **0.05ms** 的时间预算（该预算本身**【未证实待验】**，以 M1 实测为准；`kernel_step=0` 与 `measureText=0` 为确定性硬计数门，必须严格为 0）。

#### 6.2.2 字体指纹预烘 advance/kerning 表 + 启动 ~2ms 抽样校验

【设计规范】目标是让 L1 文本更新在命中环境下**彻底 0 次 `canvas measureText`**（M1 硬门 `canvas measureText 次数 = 0`），同时绝不拿离线字体度量盲信跨平台/跨字体版本差异：

1. **离线预烘表内容（按 `fontKeyId` 组织）**：
   - **advance 表**：对目标字符集（可打印 ASCII、数字/标点/百分号/货币/箭头符号，以及从 9 款游戏静态源码、文案 JSON 与 `lowpoly.json` 提取出的全部 CJK/字符集并集，外加少量余量常用字）预烘每个字符在该字体规范下的 advance（含 `letterSpacing` 后推进或拆分为 `advance0 + letterSpacing` 由运行时统一公式合成，避免重复存多份——公式必须与布局笔位公式一致，见 §6.2.3）。
   - **kerning 修正表**：因为 `measure.js:652` 的 `prefixAdvancesOf` 用「前缀宽差分」把相邻字 kerning 算进了步进，而孤立单字 `measureText(ch).width` **不含**与后邻字的 kern 对——所以对 `fontKerning` 生效且拉丁字距显著的字样，预烘表必须同时提供**常用相邻对 `(cpPrev, cpNext)` 的 kern 修正量表**（或针对 `font-kerning: none`/无显著 kern 字样式明确标记 `kerningFree: true` 才允许纯单字 advance 相加）。实现时若发现 kern 对表覆盖不足，宁可走字级缓存或局部度量，不可省略 kern 后声称逐像素等价（见下方校验口径）。
   - **行高四项与 FontMetrics**：预烘 `ascent/descent/strutAscent/normalLineHeight/lineAscent/lineBoxHeight/xHeight/chWidth/spaceWidth`，但**按宿主环境分桶**：Web 有 DOM 探针环境的行高四项（§6.1.1 来自 DOM `probePair` 的口径）与 `domProbes=false`（wx 真机 canvas font box 回退）环境的行高值分别记录，**严禁跨端混用**（呼应 Live Self-Warm 26,160px 教训）。
   - **字体指纹（font fingerprint）**：标识预烘表对应的字体真实身份。可读取字体二进制/字体文件哈希的环境用字体数据哈希 + `unitsPerEm`/关键 metrics 表摘要；Web 系统字体读不到字体文件字节时，用 `fontFamily` 解析后实际选用族 + 一组探针字符的精细度量指纹（如 8–16 个特征字符在 `fontSize=100px` 基准下的宽度与 `actualBoundingBox` 组合哈希）表示当前平台实际字体。
2. **启动抽样校验（预算目标 ~2ms）**【估算/推断，预算上限硬卡】：
   - 在启动初始化阶段（或 TextSlot 首次使用前一次性同步短任务，不进每帧循环）对每个实际启用的 `fontKeyId` 做抽样校验：
     - 先比字体指纹（若预烘字体指纹与当前环境指纹不匹配，直接判**不命中**，不再花更多校验时间）；
     - 指纹匹配时再抽固定小样本集（例如 32–48 个代表字符的单字 advance + 16–24 个常用 kerning pair 前缀差分 + 行高四项抽查）调 `canvas.measureText` 对照预烘值（偏差阈值按浮点安全值设定，例如 `≤ 1/64 px` 或 `Math.fround` 级一致——具体阈值在 M1 校准，但必须能区分真字体差异）。抽样本数固定且少，单次校验总耗时目标 **≤ ~2ms**（超过预算立即中止抽样，该 `fontKeyId` 判不命中并回退字级缓存，绝不为完成抽样占用长帧——与 `V2_P3_CURSOR` 超预算纪律同理）。
   - **命中（校验通过）**：该 `fontKeyId` 标记 `prebakedVerified = true`，后续 L1 TextSlot 的所有字宽/kerning/行高全部查预烘表，**`measureText` 次数 = 0**。
   - **不命中（指纹不符或抽样超差/超时）**：不使用预烘 advance 冒充真值，切换为该 `fontKeyId` 的**字级 `(fontKey, codePoint)` 缓存 + 按需测量**兜底（见下）。
   - **【未证实待验】**：~2ms 抽样校验在本机 headless Chrome 与微信环境下的真实耗时分布、抽样样本量能否稳定识别不同平台同名系统字体（如不同版本 Noto/苹方/微软雅黑度量差异）需在 M1 实证；若抽样识别力不足，宁可默认全部走字级缓存预热后 L1 0 `measureText`，也不冒错字宽风险。

#### 6.2.3 不命中字级 `(fontKey, codePoint)` 缓存（禁逐前缀 slice）与布局/渲染笔位同源

- **字级缓存兜底（严格禁前缀 slice）**：
  - 结构：外层 `Map<fontKeyId, Map<codePoint, advance>>`（`fontKeyId` 整数可再用数组套 `Float64Array`/稀疏表）+ 相邻 kern 修正缓存 `Map<pairKeyInt, kernDelta>`。查询键由 `(fontKeyId, codePoint)` 整数组成，**禁止**像 `measure.js:660` 那样对每个字符执行 `drawn.slice(0, consumed)` 构造整段前缀再调 `ctx.measureText(prefix)`（那在 O(n) 字符上造成 O(n²) 字符总测量与 O(n) 字符串分配）。
  - 测量方式：单字 advance 用 `ctx.measureText(ch).width`（`measure.js:628` `glyphAdvanceOf` 已经是这种字级缓存 `shapingCache.glyphAdvance.get(fontSigId, cp)` 的正确雏形，`:619-631`），相邻对 kern 差值仅在必要时按**一次局部两字符对测量**（如 `measureText(prevCh + ch).width - prevAdvance`）算一次并缓存进 `pairKern` 表，之后同样 0 测量。新增字符第一次 miss 量一次后即永久进缓存（直到 `fontGeneration`/`metricsRev` 变才清），同一字第二次起 **0 `measureText`**。
- **布局与渲染笔位同源（Single Source of Pen Positions）**：
  - 所有字宽/kerning 查询只经过一个函数 `advanceOf(fontKeyId, codePoint, prevCodePoint)`（或批量输出到预分配 `Float64Array advances` 的 `fillAdvances(fontKeyId, text, out)`），它内部先查已验证预烘表（命中分支），不命中查字级+kern 缓存。
  - **布局侧**折行/行宽/`TextBundle` 的 `width` 与 `advances` 用 `fillAdvances` 的输出累加得到（`pen[0]=0`、`pen[i+1] = pen[i] + adv[i]`，`line.width = pen[n]`）；送给 L2 内核的 `TextBundle` 也带这同一份 `advances` 和总 `width`（满足 §4.6.2 `inline.rs` 折行约束）。
  - **渲染侧** TextSlot 实例批的字形笔位推进直接消费**同一个 `pen`/`advances` 数组（或同一份行线快照缓存的 `pen` 前缀数组）**，不再像 `glyphs.js:669` 那样调 `cumulative` 二次测宽，也不再引入 `line.starts`/`domAdvances` 第三套步进和 `0.7–1.4` 拉伸补偿——普通文本字形缩放恒为 `1`（只允许盒级 CSS `transform: scale(...)` 对整块做矩阵变换，不逐字拉形）。每个字形实例的位置 = 行原点 `line.x` + `pen[index]`（按对齐方式加偏移），baseline 用同一 `FontMetrics`/`text_metrics` 的 baseline 值。
  - 效果【估算/推断，待 M1 像素门验证】：消除布局与绘制之间因 `measure.js` 分 run 拼装、`glyphs.js` `cumulative` 键串与 DOM 步进差异导致的字形重叠/空隙/超盒拉伸；像素正确性最终仍由 ≤0.5px 盒门、`inkMassMax=0.15` 与对 Chrome 的 `paint/blob` 门及同引擎 `delta>4=0/maxDelta≤2` 门共同裁决，不在纸面预先承诺像素差归零。

#### 6.2.4 所有字宽/图集缓存绑 `fontGeneration`/`metricsRev` 与 `TextSlot` 常驻动态批不进 `live`

- **统一文本度量代次 `textMetricsEpoch`**：
  - 维护单调递增整数 `fontGeneration`（字体集合/加载代次，对应 `font` 文件或字族可用性代次）与 `metricsRev`（对齐 `measure.getMetricsRev()` 的度量修订号），合成单一失效纪元 `textMetricsEpoch = (fontGeneration << 20) ^ metricsRev`（或用单调递增计数器在任一源变化时 `+1`，避免位运算溢出——**推荐单调递增 `u32` 计数器**，在 `boot.js:1483` 的 `invalidateFonts` 与 `metricsRev` bump 时统一 `+1`）。
  - **所有缓存强制绑定该纪元**：预烘 advance/kerning 校验状态字、字级 `advance` 缓存、pair kern 缓存、行高四项缓存、布局行盒 `linePlan` 缓存、G0 含文本条目（§3.3）、图集 `cells` 键与 `widthCache`/`metricCache` 键——要么键里显式含 `textMetricsEpoch` 整数段，要么在纪元切换时**整表替换/清空并重建图集**（双保险：纪元变化回调里同时清字宽 Map 与图集 `cells`/`widthCache` 并重建图集，修复 §6.1.6 `widthCache` 永不清与 `cells` 不在字体变时清的漏洞）。图集重建同时递增图集纹理版本号使引用旧图集的绘制项更新 UV（不再靠「碰巧 `atlasOverflow`」触发清理）。
  - 禁止「上层缓存带 `metricsRev`、底层子缓存不带」的分层漏检结构——任何缓存层只要缓存了与字体度量或字形像素有关的数据，就必须自身绑定 `textMetricsEpoch`。
- **`TextSlot` 常驻动态批、不进 `live`**：
  - TextSlot 产生的文字绘制项以**保留态动态实例批**形式存在（预分配实例缓冲按绘制顺序/z 桶常驻），**不作为 `scene` 的 `live` item 加入 `liveItemsThisFrame`/`live` 集合**（不触发 `scene.js:4437-4440` 的 `liveItem` 分段切割），也**不作为 `runCache` 静态段 `entry.items` 的成员**（因此 `dropRunsContaining` 在 `scene.js:248` 检查 `entry.items` 时永远碰不到 TextSlot 实例，含文字区域外的静态背景段纹理永不因改字被删）。
  - 文字内容/颜色变化只更新该 TextSlot 对应的实例数据（UV 指向共享 alpha/白形图集 cell + 实例 tint 颜色）与实例缓冲的脏区间（局部 `bufferSubData` 或对应批次重排，细节归 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)），静态段继续命中已有纹理。
  - **颜色不烘进普通字 cell**：普通单色文字字形图集存**白色字形/alpha 形状**（光栅化时固定白色填充，UV cell 键只含 `fontKeyId + ch + bucket + rasterBoost(textMetricsEpoch)`，不含文字颜色），文字颜色（含 `color` 动画、hover 变色）放在实例 tint/顶点属性里在绘制时乘色——同字形跨颜色只烘一份 cell，消除 `glyphs.js:525-526` 颜色键导致的 cell 膨胀与换色重光栅。仅在带 `-webkit-text-stroke` 且描边色与填充色无法用单次 tint 同时表达时，才为「描边组合样式键」单独分桶缓存对应 stencil/双层字形，普通文本零颜色键。**【未证实待验】**白形图集 + 实例 tint 对半透明边缘的 premultiplied alpha 混合结果与 Chrome 原图（直接以彩色文字光栅化进图集）是否存在边缘 RGB 舍入差（灰阶 1–2 差级），须在 M1 用同引擎像素门 `delta>4=0/maxDelta≤2` 及对 Chrome `inkMass/paint` 门实测验证；若边缘差超内部增强门，则对多色文本退回「按 `(fontKeyId, colorKey)` 分桶但仅限静态文本、TextSlot 动态字保留 tint」的折中方案并记录像素差实测值（届时须如实报告，不得私自放宽 `inkMassMax` 或对 Chrome 门判据）。

#### 6.2.5 L1 准入条件：静态证明固有宽不外溢，否则 L2 局部 layout【设计规范】

L1（槽位直写，更新仅改 TextSlot 实例与绘制缓冲）合法的前提是**文本变化不会改变任何盒的几何（宽高、位置、折行数、行高）**。必须**在变更前静态可判**地通过以下准入谓词，严禁「先写进去看看有没有撑开」：

| 准入检查项 | 通过的充分条件（须同时满足） | 任一不满足时的去向 |
|---|---|---|
| 槽位自身宽为定值 | 计算样式 `width` 为确定 px（或编译期证明不随内容变的定长表达式，且本次视口/包含块未变），**不是 `auto`/`fit-content`/`max-content`/`min-content`**；`min-width`/`max-width` 不与新文本固有宽冲突 | 转 L2 局部 layout |
| 槽位自身高为定值且不折行 | `height` 为确定 px（或固定行高单行固定盒且新文本证明不换行）；`white-space` 为 `nowrap`（或字符集/宽度证明行数不变且 `height` 固定），且行高四项不随文本变（同一 `fontKeyId` 下行高已固定） | 转 L2 局部 layout |
| 文本不外溢推挤兄弟/父链 | 满足其一：① 槽位有固定宽高且 `overflow` 为 `hidden`/`clip`/`scroll`/`auto`（内容超出只裁剪/滚动，不贡献外部 min-content 给祖先——但须确认槽位自身不参与按内容计算父宽的 flex/grid 项收缩）；② 槽位 `position: absolute`/`fixed` 脱流且其 containing block 尺寸不由其内容决定（注意 `left`+`right` 双约束拉宽时宽仍由包含块决定）；③ 从槽位向上到最近的**固定宽/固定高或脱流包含块**整条祖先链上，没有任何 `width: auto`/`flex-basis: auto`/`flex-grow/shrink` 内容分配/grid auto 轨道/min-content 贡献会被文本固有宽改变 | 转 L2 局部 layout |
| 固有宽上限已知（防 `auto` 父级间接受累） | 若父链存在任何按内容计算的容器（如 `display:flex` 父行、`width:auto` 块内联块）：必须能用预烘 advance 表在 O(字符数) 内算出**新文本固有宽上界**，并证明其与旧文本落在同一盒约束区间（例如都远小于固定上限、不触发任何断行/收缩/min-width/max-width 钳位点变化）；新文本含未预烘字符且字级缓存未暖、无法立即算出精确宽上界时，**视为证明不通过** | 字级缓存可同步补齐宽度且证明仍成立则可留 L1（但那样会触发 `measureText` 非 0，故 L1 `measureText=0` 硬门场景直接拒入 L1 走 L2）；否则转 L2 |
| 盒外副作用排除 | 无 `::first-line` 依赖文本内容变化首行样式（伪元素/firstLine 无 Delta op 见 §4.8）、无 `:empty`/`:has()` 因文本清空/填入翻转（`TEXT_CONTENT_INVALIDATES_COMPUTED` `tree.js:2338` 相关规则预扫）、不触发 `scrollHeight` 写回反馈循环 | 转 L2 或 L3 |

- **M1 定宽数值 HUD 槽典型 L1 白名单**：固定 px `width`/`height` + `overflow: hidden`（或定宽裁剪）+ 单一 `fontKeyId` 已验证预烘 + 字符集限定在纯数字/固定标点（`0-9` `.` `:` `%` `/` `-` 空格等全部在预烘表内）+ 不涉 `:has()`/`::first-line` → 可静态证明固有宽不外溢。此时更新只改 `fillAdvances`（查表求和）→ 改 TextSlot 实例字符串/advances/pen 缓存与 tint/UV，**不进 `kernel_step`（`kernel_step` 次数 = 0）、不调 `measureText`（次数 = 0）**。
- **拒绝 L1 后的去向**：转入 **L2 反向索引局部依赖重算 + 局部布局**（用字级/预烘 advances 生成合法 `TextBundle`，经局部 LK2 Delta `SetText`/`UpsertText` 或局部 `layout` 重排受影响包含块子树，见 `05-DOM-BRIDGE-AND-FALLBACK.md` 回退状态机 L2 节）；若 L2 范围不可局部化（如涉及全局容器查询/视口级 flex 重分配或触发 `firstLine`/`intrinsic`/`transformCB` 变化），再按状态机升 L3。每次层级迁移都计入 `tierCounts` 遥测（规范见 05）。

---

## 7. 待 M0/M1 实证的不确定点汇总【未证实待验】

为便于评审与里程碑验收追踪，本文显式声明以下事项**当前尚未在浏览器实测**，不作为已兑现承诺：

1. `#254` backdrop 边缘修复合入后，锁定基线 `c8b2f04`（或 M0b 指定 sha）的四块切屏干净窗 `windowValid=true` 新基线（现有 97.5/48.6/72.0/34.2ms 账本来自 `eb90fb9` hflush1 off 臂，M0b 必须重测替换）。
2. G0 相对盒平移在滚动、HUD 位移、`void offsetWidth` 路径上的命中率与最大盒误差（设计目标远小于 0.5px，且满足盒 ≤0.5px 与同引擎 `delta>4=0/maxDelta≤2` 像素门），以及 G0 命中后避免 `flushLayout` 对 `syncMs` 的实际削减量。
3. L2 局部布局（自有 `audit_abi` 共享缓冲与 SoA 直写，或外部 LK2 直写路径相对 `createWasmKernel.layoutDelta`）的端到端 `kernelMs`/`layoutMs` 缩减幅度：自有 ABI 在机制上同时消去了 JS `opsPrep` 对象组装、每次 `alloc`+拷贝（持久共享缓冲 + `ensure_capacity`）、`v2.rs` LK2 字节流反序列化与 LKO2 输出编码/解码（直写共享 `Float32Array`），但仍须在接入 `mountIR` 后用真实场景正式窗实测确认端到端收益（M71 的 11.3x 微基准只是输出解码/拷贝段对比）。
4. L2 默认带 `flags=0x02`（`disable_template`）跳过内核模板探测的净收益与对 `reflow` 计数/缓存路径的影响（功能与几何仍受盒 ≤0.5px 与像素门保护，但默认位须 M1 A/B 裁决）。
5. TextSlot 字体指纹预烘表的启动抽样校验能否在 **~2ms** 预算内稳定识别本机字体真实度量、以及 kern 修正表在拉丁字样上的覆盖充分性；若校验不足，回退字级 `(fontKey, codePoint)` 缓存策略在冷首帧之后的 `measureText=0` 达成时点。
6. 普通字白形图集 + 实例 tint 相对原「颜色烘进 RGBA cell」方案的半透边缘 premultiplied alpha 舍入差是否满足同引擎 `delta>4=0/maxDelta≤2` 与对 Chrome `inkMassMax=0.15` 判据；超限时的分桶折中方案与像素差实测报告。
7. 定宽数值 HUD 槽 L1 单槽 JS ≤ **0.05ms** 的真实 p50/p95 分布（含字符串更新与实例缓冲写入，不含任何 `measureText` 与 `kernel_step`）需 M1 微基准与真游戏内双重测量确认。

## 8. 当前运行时实现与 M0b 文本/进度实证（2026-12-24）

> **证据分层声明与合入状态总注（MS1 快照 `tower-base = 58613f0` 更新）**：本节区分两类已发生事实：① **已合入 `audit` 的代码接口**；② **M0b 原版 Chrome 运行时 DOM 写入采样实测**（M19，`reports/m0b/`，无 typora 注入、不是 IR 运行结果、不是计时 benchmark）。**模块合入状态总注（实时以 `git log --oneline tower-base-20261224` 与 `ls src/` 为准）**：截至 MS1 快照 `58613f0`，`audit/src/` 下 **26 个模块目录已全部合入主干**——除了早期的 M14 `src/ir/`、M20 `src/runtime/`、M22 `src/lk2/`、M24 `src/reconcile/`、M27 `src/ir-loader/` 外，**M26 `src/text-l1/`、M28 `src/layout-scheduler/`、M36 `src/dom-bridge/`、M25 `src/render-plan/`、M48 `src/layout-l2/`、M49 `src/field-mapper/`、M53 `src/text-pack/`、M63 `src/reconcile-ir/`、M54 `src/event-geometry/` 等均已合入**（下文表格中个别行保留的历史「尚未合入 / 分支提交 sha」状态列是该行撰写时点快照，**不再代表当前主干事实，请以本段总注与 `09` §2.1 为准**）；自有 Rust 字体度量 `src/font-shaper-rs/` + `crates/audit-font-shaper`（M72）已合入（wasm 105,858 B，`loadFontShaper` 提供 `buildTextBundleAdvances`/`toAdvanceResolver`/`createRuntimeAdvanceProvider`），自有 Rust 布局内核 `crates/audit-layout-kernel` + `kernel/session.mjs`（M71）**已合入主干**（merge `142a554`，分支最终提交 `25fd181`，wasm **677,514 B**，ADR-021）。M35 `mountIR` 页面级原型已合入 `prototypes/mountir/`（非独占参考窗，未接布局内核），M73 MS1 端到端组装 harness **已合入主干**（merge `7cc4dcb`），正式六道闸报告已生成于 `reports/ms1/`（纯 Node 闸 3 `pass`、`l2Mode=real-lk2`，不等于浏览器 M1 硬门通过）。跨报告证据索引见 [11-EVIDENCE-LEDGER.md](11-EVIDENCE-LEDGER.md)，模块与任务状态总览见 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md)。

### 8.1 已合入 `src/runtime/` 真实导出接口映射表【代码实证】

`src/runtime/` 共 **7 个模块**（`templates.mjs`、`instances.mjs`、`dirty.mjs`、`geometry.mjs`、`slots-update.mjs`、`fallback.mjs`、`metrics.mjs`），全部为纯 JS ESM、零 Node 内置模块依赖、不依赖 `TextEncoder`。下表「行号」对应当前主工作树 `audit/src/runtime/` 文件：

| 文件 | 真实导出符号（函数 / 类 / 常量） | 接口签名与核心行为（已逐行核对） | 与本文 §3/§6 设计协议的对应与当前差距 |
|---|---|---|---|
| `templates.mjs` | 常量：`FIELD_TYPES`（`['f32','u32','i32','u16','u8']`）、`FIELD_SIZES`（`4/4/4/2/1`）、`FIELD_ALIGN`、`REGION_ORDER`、`SLOT_TYPES`（`['text','image','progress','state','visibility']`）、`MAX_BLOCK_BYTES`（`65536`）<br>函数：`normalizePatchValueTypeName`（`:68`）、`validateFieldValue`（`:82`）、`resolveOpcodeCode`（`:120`）、`resolveByteOffsetOperand`（`:131`）、`resolveVisibilityOperand`（`:153`）、`parsePatchEntry`（`:188`）、`extractApplyStatePatchOperand`（`:230`）、`buildRegionTarget`（`:271`）、`normalizeTemplateDescriptor`（`:661`）、`createTemplateRegistry`（`:822`）、`registerTemplate`（`:858`）、`getTemplate`（`:862`）、`hasTemplate`（`:866`）、`listTemplates`（`:870`）、`clearTemplateRegistry`（`:874`） | 模板描述符按 5 个类型区（`f32/u32/i32/u16/u8`）组织定长实例块（block）；text 槽的主 `fieldName` 必须是 **`f32`**（`SLOT_EXPECTED_FIELD_TYPE.text = 'f32'`，`:19`，承载文本宽度），另配 `contentFieldName`（默认 `'content'`，必须是 **`u32`** 字段，`:742-756`）存文本 intern `contentId`；text 槽可选布尔 `intrinsicWidthIsolation`（`:705-714`）与 `statePatch`（`state` 槽编译态补丁批次，`compiledBatchesPerState`） | 模板描述符支持运行期 JS 对象注册（`normalizeTemplateDescriptor`）；**AIR1 二进制装载链现已合入主干**（M37 离线编译器 `tools/compiler/` `compileAir1Package`/`compileM0aReportToAir1` 于外层 merge `ac4458a` 合入，M27 loader `src/ir-loader/` `openTemplatePackage`/`openTemplateDescriptors`/`validatePackage`/`materializeStateOps` 于外层 merge `0e855d9` 合入），**但 loader 输出与 `normalizeTemplateDescriptor` 之间尚缺一层描述符适配**：实测 `openTemplateDescriptors` 产物的 `templateId` 是 `SEC_TEMPLATE_EXT` 的 **u32 数值**（非字符串），默认块在 `defaultBytes`（无 `defaults`/`fields` 键），槽位用 `byteOffset`/`fieldByteOffset` 且无 `componentShapeKey` 键，直接传给 `normalizeTemplateDescriptor` 会报 `templateId must be a non-empty string`——接入 `InstanceStore` 前需做字段映射适配（映射为字符串 `templateId`、展开 `fields`/`defaults`、补 `componentShapeKey`/`skeletonElementCount` 或扩展 `InstanceStore` 接受 loader 结构）；`intrinsicWidthIsolation` 在运行期与编解码链路已贯通（`src/runtime/templates.mjs` 校验布尔、`tools/compiler/compile-templates.mjs:681` 将输入 `s.intrinsicWidthIsolation === true` 写入 `SLOT_FLAG_INTRINSIC_WIDTH_ISOLATION = 0x01` 标志位、`src/ir-loader` 读写 `slotFlags & 0x01`）；M26 文本 L1（`src/text-l1/`）**已合入主干**（merge `c4d6edf`），`penRun`/`measureSlotText`/`createTextAdvanceProvider` 已消费 `slotSpec.intrinsicWidthIsolation` 做笔位与宽度计算；**尚未完备的是 §6.2.5 的通用编译期 CSS 静态证明器**——`tools/compiler` 当前透传输入描述符给定的布尔标志而不自动从 CSS/祖先链推导，M35 原型编译器（`prototypes/mountir/template-compiler.mjs`）则对其固定宽原型 text 槽显式置 `true` |
| `instances.mjs` | `InstanceStore`（`:60`，方法 `mountInstance`/`unmountInstance`/`getInstanceView`/`getTemplate`/`readField`/`readFieldByOffset`/`writeField`/`writeFieldByOffset`/`writeSlotOps`（`:294`）/`applyCompiledBatches`（`:387`）/`getDirty`/`takeDirty`/`clearDirty`）、`resolveHandleRecord`（`:427`）、`createInstanceStore`（`:434`）、`mountInstance`（`:438`）、`unmountInstance`（`:443`）、`getInstanceView`（`:448`）、`FIELD_SIZES`（再导出 `:453`） | 预分配并跨挂载复用 5 类 TypedArray `views`（`f32/u32/i32/u16/u8`）与 `slotText` 数组；`handle` 为冻结 `{ slotId, templateId, slotIndex, store }`；`writeSlotOps` 按 region 分组、校验字段声明与字节偏移后经 `applySlotOps`（`src/ir/slots.mjs`）写入并把 `scratchDirty` 合入 `DirtyTracker`（`dirtyRanges` 为实例块内字节半开区间 `[start, end)`，见右列核实） | `dirtyRanges` 的单位与原点经 `applySlotOps`（`src/ir/slots.mjs:114-118` `pushDirty(viewBasePoolOffset + byteOffset, byteSize)`）与 `buildRegionTarget`（`templates.mjs:271-278` 传入 `poolByteOffset = template.regions[region].base`）核实：是**实例块内字节偏移半开区间 `[start, end)`**（`field.offset` 为 region 内字节偏移、`field.blockOffset = region.base + field.offset` 为实例块内字节偏移，见 `templates.mjs:540-550,563-574`）。因此渲染层（M25 render-plan / 批打包器）上传时**不能直接把实例块内偏移当 GPU 打包缓冲偏移**——必须先按 `slotToPack[slotIndex]` 找到该实例在 GPU 实例缓冲中的槽位起点，再加上块内 `[start, end)` 偏移（注意跨实例多字段若区域类型不同已映射回各自块内偏移），映射后再合并相邻区间发 `bufferSubData`（M21 原型 7 个 16B 区间正是这种「实例基址 + 字段块内偏移」口径，见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) §13.2） |
| `dirty.mjs` | 常量：`DIRTY_LAYOUT=1`、`DIRTY_GEOM=2`、`DIRTY_FIELD=4`、`DIRTY_ALL=7`、`DIRTY_CHANNELS`（`{LAYOUT, GEOM, FIELD}`）<br>类/工厂：`DirtyTracker`（`:20`，`mark`/`markLayout`/`markGeom`/`markField`/`addFieldRange`/`addFieldRanges`/`has`/`snapshot`/`take`/`clear`）、`createDirtyTracker`（`:129`） | 三通道位掩码 `flags` + `fieldRanges` 列表，`snapshot()`/`take()` 经 `mergeDirtyRanges` 合并区间；`take()` 返回快照并清零 | 通道语义对应 `LAYOUT`（需 L2 局部布局/含块重算）/`GEOM`（仅相对盒偏移或实例几何/order 变化）/`FIELD`（纯字段槽位补丁，对应 L1 直写）；注意与 M28 `LayoutScheduler` 的 `DIRTY_CLEAN=0/DIRTY_FIELD=1/DIRTY_GEOM=2/DIRTY_LAYOUT=3` **数值编码不同**（本模块是位掩码 1/2/4，M28 是 0/1/2/3 等级枚举），对接时禁止直接互传裸数字 |
| `slots-update.mjs` | `updateTextSlot`（`:52`）、`updateProgressSlot`（`:184`）、`updateVisibilitySlot`（`:225`）、`updateStateSlot`（`:265`）、`updateGeometryOffset`（`:318`）、`fallbackToL3`（`:360`）、`createRuntime`（`:379`） | 全部遵循「先查 `tierController.isPinned(handle)` → 准入/同值检查 → `store.writeSlotOps` → `metrics.recordSlotWrite` → `tierController.recordTier`」流程；`createRuntime(options)` 组装 `{ registry, store, metrics, clock, tierController, advanceProvider, contentIntern, nextContentId, mounted, g0Defaults }`，并把 6 个更新函数绑到 `runtime` 实例上，另暴露 `mountInstance`/`unmountInstance`/`takeDirty`/`getInstanceView`/`readField`/`writeField`/`writeSlotOps`/`absoluteRect`/`relativeRect`/`setG0Guard`/`canUseG0`/`hitTest`/`snapshotMetrics` | 详见下方「L1 入口同值短路现状精确解剖」——`updateTextSlot` 已有 `previousText === text` 短路，**但位置在 `advanceProvider` 求宽与宽度比较之后**，需要前置调整（§8.2） |
| `geometry.mjs` | `relativeRect`（`:33`）、`absoluteRect`（`:50`）、`setOffset`（`:70`）、`getOffset`（`:83`）、`setG0Guard`（`:88`）、`invalidateG0`（`:101`）、`canUseG0`（`:120`）、`g0MissReason`（`:133`）、`resolveG0Route`（`:157`）、`hitTest`（`:164`） | 读写实例 `rect.x0/y0/x1/y1` 字段 + `record.g0.{offsetX,offsetY}`，每步加减均 `Math.fround`；`setOffset` 真变时 `dirty.mark(DIRTY_GEOM)`；`canUseG0(target, guard)` 要求 `guard.widthChanged === false && guard.advancesChanged === false` 且 `metricsRev`/`rootPx` 与 `state` 一致且 `state.valid !== false`；`hitTest(instances, x, y)` 按 paint order **倒序**扫描并跳过 `visibleFlag === 0` | 对应 §3.2–§3.4 G0 最小闭环（f32 步进舍入、守 ≤0.5px 盒门而非跨路径逐 bit）；当前 `g0` 守卫键只有 `widthChanged`/`advancesChanged`/`metricsRev`/`rootPx`/`valid`，**尚未把 §3.3 的 `(cbW, cbH)`、`viewport (w,h,dpr)`/`viewport_gen` 全维度纳入 `canUseG0`**（M28 `scheduler.mjs` **已合入主干**（merge `80a7b2b`），其 `canUseG0(instance, context, viewport)` 补了 viewport 维度，但 M20 与 M28 两处守卫尚未统一，对接时须统一并补齐包含块尺寸键） |
| `fallback.mjs` | 常量：`L3_WINDOW_MS=1000`、`L3_PIN_THRESHOLD=5`、`L3_RING_SIZE=6`；再导出 `FALLBACK_REASON_CODES`<br>类/函数：`TierController`（`:53`，`attach`/`isPinned`/`getState`/`recordTier`/`recordBlocked`/`detach`/`pinnedCount`）、`defaultClock`（再导出 `:201`） | `recordTier(handle, tier, reasonCode)`：`tier===3` 时把时间戳写入 6 槽 `Float64Array` 环形缓冲，统计 `now - ts ∈ [0, 1000)` 窗口内事件数，`eventsInWindow > L3_PIN_THRESHOLD`（即 **第 6 次 / >5 次**）置 `pinned=true` 并累加 `metrics.tierCounts.circuitOpened`/`pinnedComponents`；`detach(handle)`（实例卸载）清除状态并累加 `circuitResets` | 对应 §7.2 熔断规则与 `05` §7.2 滑动窗口；**当前差距**：`detach` 只在 `unmountInstance`（销毁卸载）时调用，而规范要求「**离屏（切屏隐藏/移出可见屏/detach）即解除钉住**」，M35 mountIR / M36 DOM 桥接入时必须把「组件离屏」事件显式接到 `tierController.detach`（或新增 `resetOnOffscreen`），否则切屏隐藏后 `pinned` 不会自动解除 |
| `metrics.mjs` | `FALLBACK_REASON_CODES`（`:1`，`OK=0`、`L1_ADMISSION_FAIL=1`、`EXTRA_KEY_CHANGE=2`、`CONTEXT_FINGERPRINT_MISS=3`、`FONT_NOT_VERIFIED_OR_CHAR_MISS=4`、`BOX_TOLERANCE_EXCEEDED=5`、`SELF_HEAL_FULL_FAILED=6`、`BRIDGE_REJECT=7`、`UNSUPPORTED_CSS_OR_TREE=8`、`GLOBAL_EPOCH_CHANGED=9`、`CIRCUIT_OPEN=10`、`OTHER=11`）、`FALLBACK_REASON_COUNT=12`、`FALLBACK_REASON_KEYS`、`createMetrics`（`:26`） | `tierCounts` 含 `l1/l2/l3`、`l1ToL2/l1ToL3/l2ToL1/l2ToL3/l3ToL1/l3ToL2`、`circuitOpened/pinnedComponents/circuitResets/fullTreeScans/kernelSteps/measureTextCalls/patchSlots/deepReads`；`recordSlotWrite`/`recordKernelStep`/`recordMeasureText`/`recordFallback`/`snapshot`/`reset` | 遥测字段骨架已就位（`fullTreeScans`/`kernelSteps`/`measureTextCalls` 计数器存在），但 **`slots-update.mjs` 内部目前没有主动调用 `recordKernelStep` 或 `recordMeasureText`**——它们依赖 L2 会话层（M22）和 advanceProvider（M26）在真实执行处显式上报 |

#### L1 入口同值短路现状精确解剖（`slots-update.mjs` 源码核对）【代码实证】

这是把 M0b「97.9% 无效写入」红利真正落到 IR 运行时的关键细节：

1. **`updateProgressSlot`（`:184-223`）、`updateVisibilitySlot`（`:225-263`）、`updateStateSlot`（`:265-316`）已做到「值比较在同值短路之后才写缓冲」，但 `updateProgressSlot`/`updateVisibilitySlot` 的短路是完整无副作用的**：以 `updateProgressSlot` 为例，`Math.fround(value) === current` 时立即返回 `{ tier: 1, reason: 'same-value', changed: false, writes: 0, ... }`，**不写 `store`、不产生脏区间、不触发 `applySlotOps`**（仅调用一次 `tierController.recordTier(handle, 1, 0)` 累加 `tierCounts.l1`——若高频同值短路连遥测 `tierCounts.l1` 都不想加，可另记 `sameValueSkips` 而非混入 `l1` 写入档计数，避免「`tierCounts.l1` 等于实际写入次数」的口径混淆）。
2. **`updateTextSlot`（`:52-182`）当前的执行顺序是：**
   - `:57` 查 `isPinned`；
   - `:59-68` 查 `slot.intrinsicWidthIsolation !== true` → 否则返回 `tier: 2, reason: 'text-slot-not-isolated'`；
   - `:70-120` **先调用 `provider(text, ...)`（`advanceProvider`）求宽并 `Math.fround`**（若 provider 未配置/抛错/返回非有限宽度，直接落 `tier: 2`）；
   - `:122-136` 比较 `width !== f32View[slot.fieldIndex]` → 宽度不等返回 `tier: 2, reason: 'width-changed'`；
   - **`:138-152` 才比较 `previousText === text`** → 同文本时返回 `{ tier: 1, reason: 'same-value', writes: 0 }`；
   - `:154-167` 文本真变时经 `runtime.contentIntern`（`Map<string, number>`）分配 `contentId`，发两条 slot op：`[SET_F32, slot.fieldOffset, width]` 与 `[SET_U32, slot.contentFieldOffset, contentId]`。
   - **两个直接后果**：① 即使本次文本与上次**完全相同**，只要 `advanceProvider` 未配置或抛错，它会在 `:73` 先落 L2，根本走不到 `:139` 的同值短路；② 即使 `advanceProvider` 配好（M26 `createTextAdvanceProvider`），每次同值文本仍会先跑一遍 `measureSlotText`/advance 查表求宽，白花字符扫描成本。**修正规范**：把 `const previousText = record.slotText[slot.index]; if (previousText === text) return sameValueResponse;` **前移到 `isPinned` 检查之后、`intrinsicWidthIsolation`/`advanceProvider` 调用之前**（只要槽位当前文本缓存已初始化；首挂载初始化 `slotText` 的问题见第 3 点）。同理，`classList`/`style.setProperty('--p')` 经 DOM 桥进入 IR 槽位前也应先比当前槽缓存值，同值直接吞掉。
3. **`slotText` 初始化缺口（接线必补）**：`InstanceStore._prepareRecord`（`instances.mjs:88-91`）在每次 `mountInstance` 时把 `record.slotText` 全部填成 **`null`**，即使调用方在 `initialSlotValues` 中传了 `content` 字段的初始 `contentId`，`slotText` 也不会自动回填字符串。因此：① 挂载后第一次调 `updateTextSlot` 时 `previousText` 为 `null` 不等于任何字符串，必走完整写路径（安全）；② **若调用方用 `runtime.writeField(handle, 'content', contentId)` 或 `writeSlotOps` 绕过 `updateTextSlot` 直写 `content` 字段，`record.slotText` 不会同步更新**，后续 `previousText === text` 可能误判！规范：所有文本写入必须收口经 `updateTextSlot`（或提供 `setTextSlotContentId(handle, slotName, contentId, text)` 同步维护 `slotText` 的内部接口），禁止外部裸写 text 槽的 `content` 字段而不同步 `slotText`。

### 8.2 M0b 文本、`--p` 与 classList 写入实证及 L1 论证【实测 + 代码实证】

数据来源：`audit/reports/m0b/M0B-RUNTIME-REPORT.md`（`clash-royale` 18/18 步骤 PASS、`boxhead` 15/15 步骤 PASS）。环境：原版 Chrome `159.0.8154.113`（无 typora）、viewport **390×844**、DPR 1、硬件 GPU ANGLE AMD Radeon D3D11。以下全部为**原版 Chrome 运行探针实测写入计数**（不是 IR 实测）。

#### 8.2.1 皇战稳态战斗 10s 窗与全程计数：「同值短路」红利压倒性【实测】

稳态窗 `battle-steady-sample` 实测时长 **10.035s**（`requestedMs=10000`），游戏计时器从 **3:00 → 2:50**、圣水 **5 → 8**，期间经「每帧 10 次 `--p` 写」反推游戏实际跑了约 **502 帧**（`inferredGameFramesFromTenPWrites = 502`，注意探针 `probeFlushBuckets=251` 是 rAF 合并桶数而非游戏帧数）：

| 写入通道 | 稳态 10s 窗调用 / 实际值变化 | 同值未变化调用（占比） | 按 502 游戏帧折算的每帧调用 / 每帧实际变化 | 对应源码每帧行为（`games/clash-royale/src/main.ts`） |
|---|---:|---:|---:|---|
| `textContent` | **2008 写 / 13 变** | **1995 次未变（99.35%）** | 4 写 / 0.026 变 | `updateHud()` 每帧写 `#timer`、`#elixir-rate`、`#phase-label`、`#elixir-count` 共 4 次；10s 内 timer 只在整秒跳变（约 10 次）+ elixir 变化（5→8 共 3 次）合计 13 次真变 |
| `style.setProperty('--p', ...)` | **5020 写 / 505 变**（全部 `style.setProperty` 也是 5020/505） | **4515 次未变（89.94%）** | 10 写 / 1.006 变 | `#elixir-bar` 的 10 个 `<i>` 每帧各写一次 `--p`（圣水槽分段进度）；多数圣水条在稳态为满格或空槽，写入值不变 |
| `classList`（add/remove/toggle/replace） | **4518 写 / 0 变**（`classList.toggle` 为主，报告细分 `classListCalls: 4518, classListChanged: 0`） | **4518 次未变（100%）** | **9 写 / 0 变** | `updateHand()` 对手牌签名未变的 4 张手牌各做 `is-disabled`/`is-selected` 两个 `classList.toggle`（8 次）+ `updateHud()` 对 `battleClock` 做 `toggle('urgent')`（1 次），稳态全部保持原状态 |

全程汇总（18 个步骤累计）同样高度无效：

- **`textContent` 全程 3140 写 / 67 变（unchanged 3073，97.87% 未变）**：四个主要 HUD 文本目标各被写 **723 次**——`b#timer` **723/11**、`span#elixir-rate` **723/0**（**全程 723 次写入 0 次变化**！该槽显示固定速率文案/常量，每帧照写不误）、`span#phase-label` **723/2**、`b#elixir-count` **723/4**（四者合计 **2892 写 / 17 变**，占全程 textContent 写入的 92.1%）。
- **`style.setProperty` 全程 7309 写 / 650 变**：其中 **`--p` 7230 写 / 571 变**（占 `setProperty` 总量的 **98.92%**，`--p` 自身 **92.10%** 写入未变），其余 `--rarity` 79/79；`#elixir-rate` 旁证了纯静态/固定文案节点被当作动态 HUD 每帧重写的现状。
- **`classList` 全程 6699 写 / 126 变（98.12% 未变）**：其中 `button.card.rarity-common` **4344/2**、`button.card.rarity-rare` **1448/0**（1448 次写 0 变化）、`div#battle-clock` **723/0**。
- **对照 `boxhead`**：`textContent` 全程 58 写 / 38 变（unchanged 20，34.48% 未变），`#h-time` 12/11、`#h-zombies` 11/10——boxhead 的 HUD 自己已经有「`set()` 仅在值变化时才写 `textContent`」的防护（`ui/hud.js:40-44`），所以 textContent 同值率远低于 clash；这反过来证明 **clash 的 97.87% 无效 `textContent` 写入是游戏侧缺少守卫造成的真实调用负担，IR/DOM 桥不能假设游戏已经做了同值过滤，必须在入口统一兜底**。

#### 8.2.2 论证：为什么「L1 入口前置同值短路」与「字级 advance 表 / 反向变量索引」是一组不可替代的组合

1. **L1 入口前置同值短路是第一道、也是收益最大的闸门**：
   - 以 clash 稳态 10s 为例，若桥/IR 在**任何 DOM 副作用、样式失效、`advanceProvider` 调用、`bufferSubData` 标记之前**做同值比较：1995 次 `textContent` 同值写、4515 次 `--p` 同值写、4518 次 `classList.toggle` 同值写会被直接吞掉——合计每 10s 吞掉 **11,028 次无效写入调用**（占稳态这三类总调用 `2008+5020+4518 = 11,546` 次的 **95.51%**）。
   - 在 DOM 侧，这直接避免基线 `Style` Proxy（含 `TRANSITION_ANIMATABLE` 豁免）、`classList.toggle`、`textContent` setter 触发的 `markDirty`/`invalidateComputed`/`PAINT_SOURCES` 链（§5.4、05 §6.3）；在 IR 侧，这保证 `writes=0`、不产生 `dirtyRanges`、不触发 GPU 上传，从结构上满足 M1「空闲不得重排/不重绘」与帧预算门（[03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) §0.3）。
   - 工程落点：① `updateTextSlot` 把 `previousText === text` 提到 `advanceProvider` 之前（§8.1 已核当前在 `:139` 偏后）；② `updateProgressSlot` 当前 `rounded === current` 已在写前（`:196`），保留并确保 `--p` CSS 变量到 progress 槽的映射先经 `Math.fround` 归一（避免字符串 `'0.6200000000000001'` vs `'0.62'` 造成假变化——**同值短路比较的是规范化后的槽位值，而不是未归一的原始字符串**）；③ classList 走 `changed.length === 0` 早退与 `is-disabled`/`is-selected` 状态槽布尔比较，不进 `kernel_step`。
2. **剩余真变写入要靠「字级 advance 表 / 预烘 advance + kern 对表」承接，才能做到 `measureText=0`**：
   - 短路后 clash 稳态 10s 只剩 **13 次真实文本变化**（平均每秒 1.3 次，但时间戳整秒跳变时同一帧可能同时变 `#timer` 等）与 **505 次真实 `--p` 变化**（平均每秒 50.25 次）。这些真变若走基线 `measure.js` 的 `prefixAdvancesOf`（`measure.js:660` 逐字 `drawn.slice(0, consumed)` 前缀串 + `ctx.measureText(prefix)`，§6.1.1）或 `metaOf`（先跑 `cssStyleOf`/`fontSignatureOf`/`styleCompactKeyOf` 再查缓存，§6.1.2），仍会在 HUD 整秒跳变帧产生不可控的 `measureText` 与字符串分配尖峰。
   - 字级 advance 表（§6.2.2 预烘表 + §6.2.3 `AdvanceCache` 字级/kern 缓存）按 `fontKeyId` 直接查 `(codePoint)` advance 与 `(prevCodePoint, codePoint)` kern 修正，**O(字符数) 整数索引、零前缀 `slice`、零 `measureText`**，输出同源 `pen` 笔位序列同时供布局行宽与批 B 字形实例位置使用（消除 `glyphs.js:669` `cumulative` 二次测宽与 `0.7–1.4` 拉伸，§6.1.4）。13 次真变中 `#timer` 是定宽数字/冒号串，若 `width` 不变则命中 `updateTextSlot` 的同宽 L1（只改 `contentId`，`kernel_step=0`）；`#phase-label`（`723/2`）文案切换若字宽变化或涉及祖先 `auto` 宽，则按准入规则落 L2 局部重排——M0b 数据说明不能把所有文本盲塞 L1。
3. **「反向变量索引」（CSS 自定义属性 `--p` 依赖索引）决定 `--p` 真变时能否只改实例而不重排**：
   - `--p` 在 10s 内真变 **505 次**（每秒约 50 次，高于文本真变频率近 40 倍），是稳态 L1 压力的最大来源。`--p` 本身只是 CSS 变量名：如果它喂给 `width: calc(var(--p) * 100%)`（进度条宽度，几何属性）就会触发盒宽变化与重排；如果喂给 `transform: scaleX(var(--p))` 或 `opacity`/自定义绘制进度（合成/绘制属性）则只改实例矩阵/绘制参数。
   - 因此必须离线建立 **CSS 变量 → 消费属性的反向索引**（`varConsumerIndex`：`--p` → 哪些组件槽位/哪些 CSS 属性引用它 → 这些属性属于布局 87 键还是绘制/变换槽，对应 §5.2 剔除 `opacity`/`visibility`/`zIndex` 与 `cssVarConsumerAffectsKernelLayout` 的精确判定）。对 `--p` 只驱动 `transform`/`opacity`/绘制进度的槽位，505 次真变全部映射为实例矩阵或 `progress` f32 字段的 L1 直写（`kernel_step=0`）；对 `--p` 驱动 `width`/`height` 的布局进度条，则必须在离线模板中把进度宽度展开为「满宽轨道盒 + `scaleX` 变换内盒」等价变换，或走 G0/L2 局部盒更新（盒容差 ≤0.5px 与像素门裁决），**不能笼统宣称所有 `--p` 写入都能 L1 零布局**。
   - 同理，`classList` 的 `is-disabled`/`is-selected`（稳态 4518 次写全未变，但选中切换步 `battle-select-card`/`battle-clear-selection` 各有 `classList` 变化）在选中变化时经 `updateStateSlot`（预编译 `statePatch.compiledBatchesPerState[stateId]`）一次性写入预编译字段补丁，避免运行期逐条解析 CSS 规则。

### 8.3 M22 / M26 / M28 等模块接口与对接顺序（注：截至 `58613f0` M22/M23/M24/M25/M26/M27/M28/M35/M36/M37 **均已合入主干**，接口签名按主干源码核对）【代码实证 + 设计规范】

以下模块接口最初于 `audit` HEAD `5d0d67d` 时只读核自各 Tower worktree 代码；**截至 MS1 快照 `58613f0`，下文涉及的 `src/`、`tools/`、`prototypes/` 模块均已合入 `audit` 主干**（实时以 `git log` 与 `ls` 为准）：M22 `src/lk2/`（外层 merge `abed457`）、M24 `src/reconcile/`（外层 merge `786bafd`）、M27 `src/ir-loader/`（外层 merge `0e855d9`）、M37 `tools/compiler/`（外层 merge `ac4458a`）、M23 `tools/harness/`（外层 merge `fe3478a`），以及 **M26 `src/text-l1/`（merge `c4d6edf`）、M28 `src/layout-scheduler/`（merge `80a7b2b`）、M36 `src/dom-bridge/`（merge `4340498`）、M25 `src/render-plan/`（早期 P1 坐标约定混淆已修复并回归测试，merge `6fa2d4a`）**；**M35 `mountIR` 原型亦已合入主干**（merge `3e4b481`，位于 `prototypes/mountir/` 与 `tools/mountir/`，属非独占参考窗原型且自身不实例化布局内核 wasm）。早期撰写时点关于 M26/M28/M36 未合入、M25 P1 返工中、M35 开发中的描述均已过期，表中保留的分支原始提交 sha 仅供追溯。跨模块纯 Node 端到端组装已由 **M73** 完成（merge `7cc4dcb`，正式报告在 `reports/ms1/`）；浏览器正式硬门验收仍未达标、待后续正式窗完成。完整任务状态以 [09-CURRENT-STATUS-AND-ROADMAP.md](09-CURRENT-STATUS-AND-ROADMAP.md) 为准。

#### 8.3.1 并行模块已核接口签名速查

（为避免文件后续合入或改动导致行号漂移，本节只写精确到文件的相对路径、导出函数名与方法名，不锁模块文件行号；`src/runtime/` 的行号见 §8.1。表中状态以本次更新核对时点为准。）

| 任务 / 模块（合入状态已标注） | 已核源文件与真实导出 | 关键签名 / 依赖契约 | 对接时的已知阻抗不匹配（必须显式适配，不可硬接） |
|---|---|---|---|
| **M22 LK2 直写**（**已合入主干**：`src/lk2/`，外层主干 merge 提交 `abed457`；分支原始提交 `f6eddfb`） | `frame.mjs`：`encodeLk2Header`、`encodeStyleRecord`、`encodeTextBundle`、`encodeNodeRecord`、`compileFullFrame`/`buildFullFrame`、`compileDeltaFrame`/`buildDeltaFrame`、`buildDeltaInsertTemplate`、`LK2_DEFAULT_FLAGS`（`FLAG_TYPED_STYLE`）等；`result.mjs`：`createResultSoA`、`readResultToSoA`、`decodeLko2`、`LKO2_STATUS_OK/RESYNC/PROTOCOL_ERROR`；`session.mjs`：`Lk2Session`（`acquireTreeKey`/`releaseTreeKey`/`rawStep`/`sendFull`/`sendDelta`/`sendReset`）、`createLk2Session`/`createLk2SessionFromWasm`、`DEFAULT_L2_POOL_SIZE=8`、`DEFAULT_L2_POOL_PREFIX='ir:l2:'`、`assertTreeKeyPoolDisjoint`；`style-font-id.mjs`：`computeFontMetricsKey`、`computeFontMetricsId` | `createLk2Session(api, options)`；`session.sendFull(payloadOrTreeDescriptor)` / `session.sendDelta(payloadOrOps)` 内部 `_transport` 执行 `api.alloc(len)` → 基于最新 `api.memory.buffer` 建 `Uint8Array` → `.set(frameBytes)` → `api.kernel_step` → `api.result_ptr()` → `readResultToSoA` 直读 SoA；`awaiting_full`/`reset` 状态下 `sendDelta` 抛 `AWAITING_FULL` 要求先 `sendFull` 自愈 | ① M22 的 `readResultToSoA` 产出的 SoA 是**内核布局结果 SoA**（盒 rect/content、行 lines、removed 等），而 M20 `InstanceStore` 的 `views` 是**组件模板实例字段池**（`f32/u32/...`），两者需一层「内核盒 SoA → 组件实例 rect 字段 / G0 base」的映射写回（由 M28 `onBoxesCommitted` 或专用 adapter 完成）；② 经核对已合入主干的 `src/lk2/session.mjs`，`Lk2Session` 实例**没有内置 `kernelStepCount` 计数属性**（`_transport` 在内部直接调 `api.kernel_step`，只维护 `_frameSeq`），因此必须在传入 `createLk2Session` 前包装 `api.kernel_step`（每次调用 `metrics.recordKernelStep(1)`）或在 `_transport` 外层统计，保证 M20 `tierCounts.kernelSteps` 不漏计 |
| **M26 Text L1**（**已合入主干**（merge `c4d6edf`）——本格状态已由 MS1 更新；括号内为历史快照：`src/text-l1/` 3 个 `.mjs` 均在主干） | `font-generation.mjs`：`FontGenerationController`、`createFontGenerationController`、`matchFontProfile`、`computeFontProfileHash`/`computeReferenceProbesHash`；`advance-cache.mjs`：`AdvanceCache`、`createAdvanceCache`、`kerningPairKey`/`callAdvanceResolver`/`readGlyphAdvanceFromSource`；`pen-run.mjs`：`penRun`（别名 `computePenRun`/`planPenRun`）、`diffPenPositions`（别名 `computePenDelta`/`diffGlyphPositions`）、`measureSlotText`、`createTextAdvanceProvider`、`PenRunPlanner` | **`createTextAdvanceProvider(slotSpecOrResolver, deps)` 直接返回 `(text, context) => number`（宽度 number 或失败 `NaN`）**，其形状**与 M20 `updateTextSlot` 的 `opts.advanceProvider` / `runtime.advanceProvider` 契约完全吻合**（`updateTextSlot` 接受 `number` 或 `{ width: number }`） | ① M26 返回 `NaN` 表示 L1 度量不通过，`updateTextSlot` 收到 `NaN` 后按既有逻辑走 `recordTier(handle, 2, FONT_NOT_VERIFIED_OR_CHAR_MISS)` 落 L2——符合预期，但 **L2 侧需要的完整 `pen`/`advances` 数组不在 `updateTextSlot` 返回值里**（`updateTextSlot` 在 L2 分支返回 `changed:false` 丢弃了 `measured`），所以 L2 路径应由调度器/反向索引直接调 M26 `measureSlotText`/`penRun` 拿完整 `pen` 生成 `TextBundle`，不要让 L2 再二次测宽；② `FontGenerationController` 代次变化须同步 bump M20 `runtime.g0Defaults.metricsRev` 并触发 `setG0Guard`/失效 `g0`，否则旧 advance 表宽度配旧 G0 缓存 |
| **M28 Layout Scheduler**（**已合入主干**（merge `80a7b2b`）——本格状态已由 MS1 更新；分支原始提交 `e97e78d`，`scheduler.mjs`） | `LayoutScheduler`、`createLayoutScheduler(deps)`、`DIRTY_CLEAN=0`/`DIRTY_FIELD=1`/`DIRTY_GEOM=2`/`DIRTY_LAYOUT=3`、`DIRTY_LEVEL`、`compareRects`、`canUseG0` | 构造函数强制要求 **`deps.session` 提供 `sendFull` 与 `sendDelta`**（否则抛 TypeError）；可选 `deps.geometryStore`、`deps.buildDeltaFn`、`deps.buildFullFn`、`deps.canUseG0`、`deps.onBoxesCommitted`、`deps.clock`、`maxFlushIterations`（默认 8）、`l3WindowMs`/`l3MaxFallbacks`（默认 1000/5）；对外方法：`registerInstance(s)`/`unregisterInstance`、`setParent`、`markStyleChange`/`markLayout`/`markField`/`markGeomChange`、`setOrigin`、`setViewport`/`setRootPx`/`setMetricsRev`、`canUseG0`、`beginBatch`/`endBatch`/`batch`/`flush(reason)`、`queueTransaction`/`beginTransaction`/`endTransaction` | ① **脏级别编码冲突**：M20 `dirty.mjs` 用位掩码 `LAYOUT=1/GEOM=2/FIELD=4`，M28 用等级枚举 `CLEAN=0/FIELD=1/GEOM=2/LAYOUT=3`——桥接层必须写显式转换函数（`FIELD→DIRTY_FIELD(1)`、`GEOM→DIRTY_GEOM(2)`、`LAYOUT→DIRTY_LAYOUT(3)`），禁止透传位值；② **熔断器双份状态**：M20 `TierController` 与 M28 内部的 `l3WindowMs`/`l3MaxFallbacks` 计数若各自为政会出现「一边 pin 了另一边还在发 Delta」。规范：**L1/L2 槽位写入与熔断判定以单一组件级状态源为准**（统一接到 M20 `TierController` 或明确约定 `LayoutScheduler` 为布局域熔断唯一权威并把结果同步回 `TierController`），测试断言两边 `pinned` 状态一致；③ M28 `canUseG0` 检查 context 包含块/viewport，M20 `geometry.mjs` `canUseG0` 只查 `widthChanged/advancesChanged/metricsRev/rootPx`——读回路径统一走 M28 的完整守卫 |
| **M24 keyed reconcile**（**已合入主干**：`src/reconcile/`，外层主干 merge 提交 `786bafd`；分支原始提交 `04d9566`） | `skeleton.mjs`：`tokenizeHtml`、`parseTemplate`、`parseHtml`、`decodeHtmlEntities`、`splitCssDeclarations`、`parseInlineStyle`、`shapeKeysOfPlan`、`sha256Hex`；`reconcile.mjs`：`planReconcile`、`coalesceWrites` | `planReconcile(oldTree, template, slotData, options)` 输出 `{ fullReplace, reason, ops, counters, tree, templateKey, shapeKey, tagShapeKey }`；op kinds：`reuse`/`updateText`/`updateAttr`/`updateClass`/`updateStyle`/`insertBefore`/`remove`/`moveBefore`/`replaceNode`/`fullReplace`（纯函数 planner，不直接改 `UINode`） | 纯 JS 虚拟树 planner，本身**不识别 textOnly 纯文本 innerHTML 特化短路，也不直接写 `UINode` 或 IR 槽位**——由 M36 桥适配层（把 `textOnly` 走专用文本节点更新、把结构/样式 op 映射到 `UINode` adapter 与 IR 槽位更新）承接，详见 [05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md) 新增小节 |
| **M36 DOM 桥**（**已合入主干**（merge `4340498`）——本格状态已由 MS1 更新，`src/dom-bridge/` 5 个 `.mjs` 均在主干） | `innerhtml-bridge.mjs`：`makeInnerHTMLInterceptor`、`applyBridgeOpsDefault`、`coalesceSameFrameWrites`、`encodeBridgeKey`/`skeletonFromParts`/`describeInnerHTMLInput`；`value-guards.mjs`：`setAttributeGuarded`/`removeAttributeGuarded`/`setSrcGuarded`/`createDataset`/`createGuardedClassList`/`applyAttributeDiff`/`classifyCssProperties`；`attach-subtree.mjs`：`createLazyNodeFactory`/`attachCompiledSubtree`/`linkChildDirect`；`computed-cache.mjs`：`getComputedStyleBridged`/`invalidateComputedSelf`/`invalidateComputedScoped`；`events.mjs`：`dispatchEventW3C` 等 | 纯 JS、无 `document`/`window` 全局硬编码，通过注入的 `adapter`（如 `adapter.suspend`、`adapter.recordMount`、`adapter.markParentDirty`、`applyOps` 等）挂到 typora `tree.js` 真实对象上 | DOM 桥同值短路（`value-guards`）只处理 DOM 侧 `setAttribute`/`classList`/`dataset`/`style`；若变更目标是已挂载的 IR 组件槽位，桥的 `adapter` 还要把变更路由到 M20 `runtime.update*Slot`（先经 IR 侧前置同值短路），避免「DOM `UINode` patch 一遍 + IR 实例又写一遍」双份副作用 |

#### 8.3.2 推荐接口对接顺序（自底向上、每层可独立测试，严禁跳层联调）

1. **第 0 步：先修 M20 已合入代码的两个前置小缺口（纯 Node 单测即可验证）**
   - `updateTextSlot` 将 `previousText === text` 短路前移到 `isPinned` 之后、`advanceProvider` 之前；同时明确 `recordTier(handle, 1, 0)` 在 `same-value` 与真写入间是否分开计数（建议同值短路计入独立 `sameValueSkips` 或不计 `patchSlots` 写入次数，保持 `l1` 与 `slotWrites` 语义清晰）。
   - 明确 `dirtyRanges` 坐标映射契约（`InstanceStore`/`applySlotOps` 产出的是**实例块内字节区间 `[start, end)`**，渲染上传器必须按 `slotToPack` 加上目标实例在 GPU 打包缓冲中的字节基址后再合并区间），补一条「多实例不同字段脏区间 → 打包缓冲字节区间映射正确且不越界」单测。这直接决定第 4 步渲染批上传是否正确。
2. **第 1 步：先接 M26 Text L1（已合入主干）→ M20 `updateTextSlot`（已合入，不依赖 M28 即可闭环 L1 文本）**
   - 用 M26 `createAdvanceCache` + `FontGenerationController` 校验字体指纹/代次，按 text 槽位离线生成 `slotSpec`（含 `fontKeyId`、字距、`intrinsicWidthIsolation` 准入所需定宽信息），经 `createTextAdvanceProvider(slotSpec, deps)` 注入 `createRuntime({ advanceProvider })`（或按槽覆盖 `options.advanceProvider`）。
   - 验收：`intrinsicWidthIsolation=true` 且 `width` 不变的文本真变走 `tier:1`（`contentId` 更新、`dirty.mark` 只含 FIELD）；同值文本 `advanceProvider` **调用次数为 0**；`measureSlotText` 命中已验证预烘/缓存时 `metrics.recordMeasureText` 增量为 **0**；字体代次变化时先更新 `FontGenerationController` → bump `runtime.g0Defaults.metricsRev` + `setG0Guard`，再允许后续文本写入（防旧 advance 配旧 G0）。
3. **第 2 步：接自有布局内核会话（ADR-021，M71 合并后以 `kernel/session.mjs` 为准；外部 LK2 会话仅作 oracle/兼容）→ M28 LayoutScheduler（已合入 `src/layout-scheduler/`）（打通 L2 局部布局链）**
   - **按 ADR-021 优先组装自有内核会话（M71 合入主干后）**：从 `kernel/session.mjs` 导入 `createAuditKernelSession`（读取 `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` 的 `Uint8Array` 或 `WebAssembly.Instance`），调用 `mountTree(treeKey, descriptor)` 建立基线、用 `updateDelta(treeKey, patch)` 发局部变更，直接拿返回的 `boxesSoA`（`Float32Array` 列视图，无 LKO2 解码）；会话销毁调 `dispose(treeKey)`（内部 `audit_session_free` 释放会话）。`style_id` 注册与样式规范化由 `createAuditKernelSession` 内部管理，`opacity`/`visibility`/`zIndex` 纯绘制变化不发给 `updateDelta`（只走实例字段更新）；文本 `TextBundle` 的 `advances` 由 M72 `FontShaper.buildTextBundleAdvances` 或 M26 `penRun` 同源提供。M28 `LayoutScheduler` 已合入主干（`src/layout-scheduler/scheduler.mjs`），构造要求 `deps.session` 暴露 `sendFull`/`sendDelta`——若把自有 `createAuditKernelSession` 接入 M28，需由窄 adapter 把 `mountTree`/`updateDelta` 适配成 `sendFull`/`sendDelta`（返回 M28 期望的盒数组/结构并做状态码映射，注意 M28 的脏级别是 `DIRTY_LEVEL` 枚举而非位掩码，用 `src/contracts` 转换）。
   - **外部 LK2 会话路径（仅 oracle 对拍与未迁移兼容段）**：用已合入 `src/lk2/session.mjs` 的 `createLk2Session`（`poolSize`/`poolPrefix`/`treeKeys`/`forbiddenTreeKeys`，默认 `DEFAULT_L2_POOL_PREFIX='ir:l2:'`），每次 `sendFull`/`sendDelta` 内部新 `alloc` 拷贝并包装 `api.kernel_step` 上报 `metrics.recordKernelStep`，`forbiddenTreeKeys` 校验与 `createWasmKernel` 不相交。`session.sendDelta` 遇 `status!=0`/`AWAITING_FULL` 由调度层触发隔离 `sendFull` 自愈。
   - 验收（Node 直接 `WebAssembly.instantiate` 即可测，无需浏览器）：自有内核局部变更只调 `updateDelta`（Full 仅初次或 RESYNC 恢复触发），输出 `boxesSoA` 与基线 `createLk2SessionFromWasm`（外部只读 oracle）对应盒最大误差 ≤0.05px（项目盒硬门 ≤0.5px）；`opacity`/`zIndex` 纯绘制变更 0 次内核调用；`dispose` 后 `audit_session_count` 不残留。
4. **第 3 步：统一 M20 `TierController` 与 M28 `LayoutScheduler` 的档位/熔断状态，并接 G0 读回**
   - 明确唯一熔断权威，约定：M28 `flush` 的 L3 回退回调必须调 `runtime.fallbackToL3(handle, reasonCode)`（或同一 `TierController.recordTier(handle, 3, code)`）写入共享熔断器，同时 M28 自身 `l3MaxFallbacks` 检查以该共享状态为准（或在 M28 构造 `deps` 中禁用其重复计数只读共享状态），保证「同组件 1s 内第 6 次 L3 必钉住、第 7 次不再尝试 L2」。
   - 把组件「切屏隐藏 / detach / 移出可见屏」事件同时接到 `TierController.detach`（或解钉接口）与 `LayoutScheduler.unregisterInstance`/停用，修复 M20 当前「只有卸载实例才解钉」的差距。
   - 几何读回统一走 `LayoutScheduler.canUseG0`（含 viewport/包含块/rootPx/metricsRev 守卫），G0 命中时 `getBoundingClientRect`/`offsetWidth` 直读 `base + offset`（f32 步进舍入）且不 `flushLayout`；M28 `setViewport`/`setMetricsRev`/`setRootPx` 触发时同步失效 M20 实例 `invalidateG0` 或更新 `setG0Guard`。
5. **第 4 步：接 M25 render-plan / 批 A/B 渲染器（消费 `dirtyRanges` 与 G0/L2 SoA）**
   - 文本 L1 更新只产出实例 `contentId`（及 glyph UV/pen 实例数据）的 `DIRTY_FIELD`，渲染器按 `order` 把受影响实例映射进批 B 常驻动态批并局部 `bufferSubData`（映射到 `slotToPack` 后的字节区间，不进 `live`、不拆静态段纹理，§6.2.4）。`zIndex`/结构变化走 GEOM 局部 `order` 更新（见 [03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md) §2.5、§12 待验项），并注意 M21 已暴露的像素尖刺须先按 03 §13.4 完成排查。
6. **第 5 步：接 M24 keyed reconcile（已合入 `src/reconcile/`）+ M36 DOM 桥（已合入 `src/dom-bridge/`，merge `4340498`）→ 上述 IR Runtime（最后接真实游戏 DOM 事件）**
   - M24 的 `parseTemplate`/`planReconcile` 与 M36 的 `value-guards`/`innerhtml-bridge`/`attach-subtree`/`events` 均已可直接从主干 `src/reconcile/`、`src/dom-bridge/` 导入使用。DOM 桥把游戏 `textContent`/`innerHTML`/`style.setProperty('--p')`/`classList` 调用先过 `value-guards` 同值短路，再路由到对应组件的 M20 `runtime.update*Slot` 或 M28 `markField`/`markStyleChange`/`setOrigin`；桥内部纯 DOM 树变更走 M24 `planReconcile` + M36 `applyBridgeOpsDefault`/`attachCompiledSubtree`，几何同步读触发 M28/M54 `sync-read-guard` 同步 `flush`，端到端组装数据流验收已由 **M73** MS1 harness（已合入 merge `7cc4dcb`，正式六道闸报告在 `reports/ms1/`，纯 Node 闸 3 `pass`）执行；M35 `prototypes/mountir` 原型已合入但属于未接布局内核的原型参考实现。
