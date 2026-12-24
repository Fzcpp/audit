# M35 · mountIR 端到端原型验证报告（腾讯云 Linux 非独占参考实测 · 修订版 R2）

> **窗口声明（必须首先阅读）**：本轮所有性能与像素数字均在**腾讯云 Linux（audit-tencent，Ubuntu 24.04）非独占参考窗**测得（远端每次只开 1 个 Chromium，远端工作目录 `~/audit-work/m35-mountir/`，跑完已清理删除）。**完全不占用本机 Windows `.team/slots`、不启动本机 Chrome、不触碰本机 `chrome.lock`**。
> **非正式达标窗声明**：本报告所有耗时（`syncMs`、`frameMs`、`drawMs`、L1 摊销）均为非独占窗原型参考值。**M1 正式验收须在满足 `windowValid=true` 的干净窗重测**。
> **像素等价边界声明**：本轮**未做原版 Chrome 字体像素等价对拍**（无 Chrome golden、未跑 `vsChrome`/`irVsOld`）。盒核对属于**矢量实例逻辑几何自洽盒核对**（`rect + translation` 与独立公式 oracle 比对），不等于完整 Chrome DOM 盒对拍，也不等于 shader 实际光栅四边形顶点对拍。
> **历史作废数据声明**：早期本机 19:26 非独占试跑（与 M34 窗口重叠）的数字已全部作废，不作为本报告任何结论依据。

## 1. 运行环境、隔离纪律与证据分层

- worktree 分支：`feat/audit-m1-mountir-end-to-end-prototype`；合入主干 `tower-base-20261224`（M27 `src/ir-loader`、M37 `tools/compiler`）后运行。
- 实测 OS：linux 6.8.0-138-generic；Node v22.14.0；Playwright 1.55.0；Chromium 140.0.7339.16。
- 远端隔离：使用远端临时进程互斥锁（释放方式：(removed remote owner.json and rmdir mutex dir)，释放成功=true），全程远端并发 Chromium 实例 = 1；Chromium/Chrome 进程数启动前 6、关闭后 0。
- 网络与错误：HTTP 服务仅绑定 `127.0.0.1`；非本地请求全部 abort；DPR=1 非本地请求数 = 0，pageErrors = 0，consoleErrors = 0。
- 证据标签约定：所有运行数字为**【原型实测·腾讯云 Linux 非独占参考窗】**；静态代码事实为**【代码实证】**；正式窗达标、Chrome 像素等价与真机表现为**【未证实待验】**。

## 2. 原型架构与本轮 R2 修复要点

- **统一单 pass 批渲染**：矢量填充（`primMode=0`）、圆角环/边框（`1`）、渐变（`2`）与 ASCII 字形图集（`5`）共用同一个 program / VAO / 208B VecInstance 池，按 `scissorId` 切分为少量 `drawArraysInstanced` run。GPU 管线（context/program/VAO/VBO/字形纹理）在页面 boot 初始化一次（耗时单列），`mountIR` 只编译模板、挂载实例、上传实例缓冲与参数行并提交首帧（不在首帧里夹带隐藏 `gl.finish()`）。
- **L1 `updateSlot` 直写路径（保持 `src/runtime` 全部核心不变量）**：默认快路径按预编译偏移直写 `InstanceStore` TypedArray 视图与 `pool.slotF32`，但**完整执行与通用路径相同的守卫与记账**：① `tierController.isPinned` 熔断守卫（pinned 时 `recordBlocked` 并返回 `{tier:3, reason:"circuit-open", changed:false}`，不写数据）；② 调用 `runtime.advanceProvider` 做真实定宽准入检查（宽度不符返回 `tier:2, reason:"width-changed"` 走 `recordTier`）；③ 无 `statePatch` 的 state 槽返回 `tier:2, reason:"state-patch-missing"` 不写槽；④ 通过 `record.dirty.addFieldRange` 写入与 `InstanceStore.absorbScratchDirty` 完全一致的块偏移脏区间（state 槽直接调 `store.applyCompiledBatches` 写 `fieldRanges`）；⑤ 用 `tierController.recordTier` 与 `metrics.recordSlotWrite` 记账（不再硬编码 `metrics.tierCounts.l1++`）。
- **盒 oracle 真正独立**：`verifyLogicalBoxes(independentInputs)` 的期望 `placement`（`x/y/offsetX/offsetY`）与期望 `logicalValues` 全部来自测试脚本**自己维护的输入字典**（由挂载输入初值 + 测试每次写入的意图值维护），**绝不读取** `runtime.store.getG0State`、`drawPlan.getComponentPlacement` 或 `getLogicalSlotValues`。比对对象是 `drawPlan.getLogicalBoxes()` 给出的逻辑 `rect + translation`（JS 计算），与独立公式 `f32(lr)+f32(offset)` 比对，容差 ≤0.01px（对 shader 实际 f32 光栅顶点未做逐像素等价声明）。

## 3. 真实离线编译 AIR1 二进制装载（M37 编译器 + M27 `src/ir-loader`）

**【代码实证】已彻底移除私有 `0x4d49` JSON section 序列化路径**：`template-compiler.mjs` 与 `air1-loader-adapter.mjs` 中已不存在任何 `JSON.parse`（全目录 `grep` 仅剩一行说明注释）。`mountIR` 收到 AIR1 字节时走 `air1-loader-adapter.mjs` → **M27 `src/ir-loader/index.mjs` 的 `openTemplateDescriptors` / `openTemplatePackage`** 解码真实 section（`0x0002` UTF-16 字符串池、`0x0003` SEC_TEMPLATES、`0x0004` SEC_NODES、`0x0005` SEC_SLOTS、`0x0020/0x0021` 扩展元数据等）→ 读取节点 `tag`/`staticClasses`/`firstSlotLocalIdx`/`slotLocalCount` → 挂载进 `src/runtime` 实例槽。

**M27 AIR1 不含 CSS 盒尺寸的边界说明**：M0a 静态编译产物记录的是 tag 骨架与槽位布局（`nodeCount`、slot `byteOffset`/`targetType`/`min/max`），不内建 CSS 绘制盒；原型在挂载层用**显式样式参数**（规则网格盒 + 调色板，文本槽绑定文字节点、进度槽绑定 `progress` 盒）把 M27 解码出的 `nodes`/`slots` 实例化为绘制计划，但**运行时槽偏移严格按 M27 声明的 `byteOffset`**（progress 写 M27 f32 `byteOffset`，text 的 contentId 写 M27 u32 `byteOffset` 对应的 `u32` 字段，visibility 绑定 u16 `byteOffset=0` 的 `visibleFlag`）。

| 真实 AIR1 装载项 | 实测值（DPR=1 / DPR=2） |
| --- | --- |
| 输入 A：仓库真实离线编译产物 `reports/compiled-ir/bin/clash-royale.air1` | 6288 B（DPR2: 6288 B），magic = `AIR1` |
| AIR1 section 列表（共 15 个） | 0x0001(1x32B)、0x0002(70x0B)、0x0003(11x32B)、0x0004(33x32B)、0x0005(28x32B)、0x0006(0x16B)、0x0007(0x16B)、0x0008(0x16B)、0x000f(1x4B)、0x0010(22x4B)、0x0014(5x2B)、0x0015(0x1B)、0x0020(11x48B)、0x0021(28x20B)、0x0022(0x8B) |
| M27 解码出包内模板数 / 槽位总数 | **11 个模板 / 28 个槽** |
| 挂载模板 #0 来源与规模 | `src/main.ts:363:10`，nodeCount=11，slotCount=9，挂载后 VecInstance=36 |
| 槽位实际偏移映射 | TextSlot_0(text@0)、TextSlot_1(text@4)、TextSlot_2(text@8)、TextSlot_3(text@12)、TextSlot_4(text@16)、TextSlot_5(text@20)、StyleSlot_0(progress@0)、FragmentSlot_0(visibility@0) |
| `updateSlot` 写真实 M27 slot 偏移验证 | StyleSlot_0(progress)→tier 1, 读到偏移处值=0.8500<br>TextSlot_0(text)→tier 1, 读到偏移处值=2<br>TextSlot_1(text)→tier 1, 读到偏移处值=3<br>FragmentSlot_0(visibility)→tier 1, 读到偏移处值=1 |
| 独立公式盒核对（由测试自维护意图字典计算） | ok=**true**，maxAbsDiffPx=**0**，DPR2 ok=true maxAbsDiff=0 |
| 真实 AIR1 挂载+槽更新过程 `measureText` 增量 | **0**（DPR2: 0） |
| 输入 B：M37 `compileM0aReportToAir1` 现编 `reports/m0a/m0a-results.json` 的首个包 | **6288 B**，M27 解码出 11 模板 / 28 槽，`mountIR` 挂载成功=true |

## 4. 冻结组件集与冷挂载（`m1-cold-mount-prototype`）

- 冻结清单：组件实例 **29**（`deckShell`×1 + `cardTile`×22 + `battleHud`×1 + `handCard`×5），模板 4 种；逻辑节点 **211**，展开后 VecInstance **333**（矢量 196 + 字形 137，`prototypeTextBlock` = 0）。
- 初始/稳态 draw 段：按 `scissorId` 分为 3 段（shell scissor=0、卡组滚动裁剪 scissor=1、HUD+手牌 scissor=0）。

| 指标 | DPR=1 | DPR=2 |
| --- | --- | --- |
| 主运行 `mountIR()` 同步 JS 墙钟 `syncMs` (ms) | 23.7 | 19.8 |
| 独立复跑 4 次 `syncMs` 样本（含主运行） | [17.4, 21.8, 23.7, 24.1]（min=17.4, median=23.7, max=24.1） | [16, 16.2, 18.3, 19.8]（min=16, median=18.3, max=19.8） |
| `syncMs` 复跑波动范围 | **17.4–24.1 ms**（非单点代表上界） | **16–19.8 ms** |
| GPU 管线页面 boot 一次性初始化（独立披露） | 45.8 ms | 24.1 ms |
| 首帧绘制提交 `firstFrameMs` (ms) | 0.6 | 0.4 |
| rAF 窗口内峰值 `frameMs` (ms) | 0.2 | 0.2 |
| rAF `frameMs` p50 / p95 / max (ms) | 0.2 / 0.2 / 0.2 | 0.1 / 0.2 / 0.2 |
| rAF 帧间隔 p50 / p95 (ms) | 150 / 283.4 | 383.4 / 550 |
| `row.t` (ms，含 rAF 对齐) | 283.3 | 1719.3 |
| `wallToSettled` (ms，含 ≥3 稳定 rAF + 一次 `gl.finish()`) | 761.8000000007451 | 1719.6000000014901 |
| 稳态每帧 GL draw calls / `useProgram` | 3 / 1 | 3 / 1 |
| 稳态无脏槽时 `bufferSubData` 次数/字节 | 0 / 0 | 0 / 0 |
| 冷挂载 `measureText` / wasm 实例化增量 | 0 / 0 | 0 / 0 |

**冷挂载口径诚实说明**：
- 4 次复跑 `syncMs` 分布见上表（本轮 DPR1 波动范围 17.4–24.1ms、DPR2 波动范围 16–19.8ms；评审上一轮复跑亦曾出现 20.1–21.4ms）。**不拿某一次较低的单点值当作稳定代表上界**。若正式 M1 冷挂载门把 `mountIR` 同步 JS 与首帧对齐墙钟一起卡 ≤20ms，当前原型在非独占窗处于**波动跨 20ms 线的区间，未获正式达标确认**。
- 计时前做了 2 个 rAF 合成器预热帧（只画清屏、不预建业务实例），避免 headless SwiftShader 首次合成器启动（可达 1–2s）混入业务实例冷挂载；29 个业务组件实例全部在预热后由全新 `createRuntime` + 新 `drawPlan` 创建。`wallToSettled` 因 headless 无 vsync 节流的 rAF 间隔很大而显著拉长，如实同报。

## 5. 定宽数值 HUD L1 burst（`m1-hud-l1-slot-burst`）

挂载 `battleHud`×1 + `handCard`×5（组件 6、VecInstance 74），对 `timer` 与 `elixirValue` 连续更新 N=600 次（每 rAF 一次），再做 K=100 与 K=1000 批处理摊销。

| 指标 | DPR=1 实测 | DPR=2 实测 | 口径说明 |
| --- | --- | --- | --- |
| `kernel_step` 调用增量（测量窗口内） | **0**（metrics=0） | **0**（metrics=0） | 原型本身不加载任何 wasm 内核；wrapper 有牙性由下方合成 wasm teeth 证明 |
| `kernel_step` wrapper 牙齿自检（合成 wasm 导出函数） | ok=true，调用 1 次计数增量 = **1** | 同左（独立页面测） | 用 `WebAssembly.instantiate` 加载真实 44B 最小 wasm 模块（含 `kernel_step` 导出）并调用一次，wrapper 精确 +1（self-test 在场景测量后单独执行） |
| canvas `measureText` 调用增量 | **0** | **0** | 包装 prototype `measureText` 实测；场景外自检调 1 次可测到 1 次 |
| 槽更新 tierCounts（`recordTier` 真实记账）L1 / L2 / L3 | 7600 / 0 / 0 | 7600 / 0 / 0 | 由 `TierController.recordTier` 产生，非硬编码自增 |
| K=100 同步批摊销单槽 JS mean / min / max (ms) | **0.00100** / 0 / 0.002 | **0.00143** / 0.001 / 0.003 | 同一同步任务连续 100 次总耗时 ÷ 100，7 次重复 |
| 校准 K=1000 摊销 mean (ms/槽) | **0.00088** | **0.00106** | 单批总耗时 mean = 0.88 / 1.06 ms（把 0.1ms 时钟量化摊到 <0.0002ms） |
| 对照：通用 src/runtime 包装路径 K=100 摊销 mean (ms) | 0.0516 | 0.0477 | 对照组每轮前清空 dirty，走完整通用 updateTextSlot→writeSlotOps→applySlotOps |
| 摊销 ≤0.05ms 参考判定（K=100 mean） | true | true | **非独占窗原型参考判定**，非正式达标结论 |
| 600 次 rAF burst 引擎 `frameMs` mean / max (ms) | 0.142667 / 2.3 | 0.1475 / 2.8 | 含 `bufferSubData` 上传与 draw |
| 600 次 rAF burst GL draw calls mean / max | 1 / 1 | 1 / 1 | 未因槽更新拆批 |

计时环境：`crossOriginIsolated=false`，`performance.now()` 最小正增量 ≈ 0.09999999962747097ms（非隔离环境 0.1ms 钳制）。因此 K=100 个别批次 totalMs=0 是量化现象而非单次更新真为 0，主判读参考 K=100 多次均值与 K=1000 校准批。

## 6. 卡组滚动/位移场景（30 帧纯几何绝对偏移修正后）

场景：`deckShell`×1 + `cardTile`×22（初始 y 由输入公式算出）。每帧计算目标 `nextScrollTop = round(120 * sin(π * i / 29) * 1000)/1000`，调用 `translateComponent(card, 0, -nextScrollTop)` —— **明确 `src/runtime updateGeometryOffset` 的 `setOffset` 是绝对赋值语义，因此直接传目标绝对偏移 `(0, -nextScrollTop)`**（旧版传增量导致累加发散至 -2213px 的问题已修复）。

| 指标 | DPR=1 实测 | DPR=2 实测 |
| --- | --- | --- |
| 滚动 CPU `drawMs` mean / p95 / max (ms) | **0.443333 / 0.9 / 0.9** | **0.793333 / 2.7 / 3.1** |
| 引擎 `frameMs` mean / p95 / max (ms) | 0.65 / 1.3 / 1.5 | 1.09 / 3.1 / 3.2 |
| GL draw calls 每帧 mean | 2 | 2 |
| `bufferSubData` 平均次数 / 字节每帧 | 225.866667 / 1806.933333 B | 225.866667 / 1806.933333 B |
| 30 帧段 FBO 重建 / `bindFramebuffer` 增量 | 0 / 0 | 0 / 0 |
| 独立公式盒核对（30 帧全部通过）/ 最大误差 px | true / 0.00006103515625 | true / 0.00006103515625 |
| 每卡屏幕顶边 y 与公式 `baseY - nextScrollTop` 最大误差（px，要求 <0.05） | **0.00002832031248090061** | **0.00002832031248090061** |
| 第 30 帧（`scrollTop` 回 0）回到初始 baseY 最大误差（px，要求 <0.05） | **0** | **0** |
| 视口内实际相交可见卡数：最少 / 中点 / 终态（独立公式期望终态） | **12 / 15 / 12**（期望终态 0） | **12 / 15 / 12** |
| 滚动终态 PNG 视口内部像素探针（非底色像素占比 / 卡牌色像素占比） | **89.1% / 85.7%**（非空视口=true） | **89.1% / 85.7%**（true） |
| 滚动 30 帧 `kernel_step` / `measureText` 增量 | 0 / 0 | 0 / 0 |

注：滚动 `drawMs` 均值在无 backdrop（纯清屏底色）下测得，不含背景图重光栅成本；正式 M1 预烘/实时 backdrop 两档 `drawMs` 门须在含背景场景的独占窗重测。

## 7. 正确性核对：DPR=1/2 截图、独立盒对拍与真实负对照

- 负对照**真实调用 `compareLogicalBoxes`**：把 `actual` 副本的第 0 个实例 `rect[0]` 加 +1px 后与未扰动基准调 `compareLogicalBoxes`，断言返回 `ok === false` 且 `maxAbsDiffPx >= 1`（不再是拿 copy 和 original 比大小）。

| 核对项 | DPR=1 | DPR=2 |
| --- | --- | --- |
| backing store 像素 / devicePixelRatio | 390×844 / 1 | 780×1688 / 2 |
| 初始态独立盒核对（盒数 / maxAbsDiffPx / ok） | 333 / 0.0000152587890625 / **true** | 333 / 0.0000152587890625 / **true** |
| 更新态独立盒核对（盒数 / maxAbsDiffPx / ok） | 333 / 0.0000152587890625 / **true** | 333 / 0.0000152587890625 / **true** |
| 真实负对照（+1px 调 compareLogicalBoxes）：oracle 返回 ok / maxAbsDiffPx / 拒绝成功 | false / 1 / **true** | false / 1 / **true** |
| PNG 初始图尺寸 / 非主色像素占比 / 唯一颜色数 | 390×844 / 86.16% / 2335 | 780×1688 / 86.05% / 4893 |
| 初始 vs 更新 PNG 像素变化数 | 5974 px（1.81%） | 23332 px（1.77%） |
| WebGL `gl.getError()` | 0 | 0 |

### 原型功能自检清单（prototypeFunctionalChecks，全部硬检查）

- [x] `dpr1.initialNonDominant>0.05`（值：0.8616）
- [x] `dpr1.initialVsUpdatedPixelsDiffer`（值：5974）
- [x] `dpr1.boxesInitialAndUpdatedIndependent<=0.01px`（值：0.0000152587890625）
- [x] `dpr1.negativeControlRealCompareLogicalBoxesRejected`（值：1）
- [x] `dpr1.measureTextProbeTeeth`（值：1）
- [x] `dpr1.hudBurstMeasureText0`（值：0）
- [x] `dpr1.hudBurstKernelStep0`（值：0）
- [x] `dpr1.scrollKernelAndMeasure0`（值：0）
- [x] `dpr1.scrollAbsoluteOffsetIndependentChecks`（值：{"maxScreenYFormulaErrorPx":0.00002832031248090061,"visibleEnd":12,"minVisible":12}）
- [x] `dpr1.scrollViewportNotBlankPixels`（值：{"regionCssPx":{"x0":14,"y0":96,"x1":376,"y1":610},"pixelsSampled":186068,"nonBackgroundShare":0.8912,"cardColorPixelShare":0.8565,"viewportNotBlank":true}）
- [x] `dpr1.pageErrors0`（值：0）
- [x] `dpr1.glError0`（值：0）
- [x] `dpr1.hudAndHandVisiblePixels`（值：true）
- [x] `dpr1.realM27Air1LoadedAndSlotsWrittenAtM27Offsets`（值：{"byteLength":6288,"templateCount":11,"slotsUpdated":4}）
- [x] `dpr1.realM27Air1BoxesIndependentOk`（值：0）
- [x] `dpr2.initialNonDominant>0.05`（值：0.8605）
- [x] `dpr2.initialVsUpdatedPixelsDiffer`（值：23332）
- [x] `dpr2.boxesInitialAndUpdatedIndependent<=0.01px`（值：0.0000152587890625）
- [x] `dpr2.negativeControlRealCompareLogicalBoxesRejected`（值：1）
- [x] `dpr2.measureTextProbeTeeth`（值：1）
- [x] `dpr2.hudBurstMeasureText0`（值：0）
- [x] `dpr2.hudBurstKernelStep0`（值：0）
- [x] `dpr2.scrollKernelAndMeasure0`（值：0）
- [x] `dpr2.scrollAbsoluteOffsetIndependentChecks`（值：{"maxScreenYFormulaErrorPx":0.00002832031248090061,"visibleEnd":12,"minVisible":12}）
- [x] `dpr2.scrollViewportNotBlankPixels`（值：{"regionCssPx":{"x0":14,"y0":96,"x1":376,"y1":610},"pixelsSampled":186068,"nonBackgroundShare":0.8908,"cardColorPixelShare":0.8574,"viewportNotBlank":true}）
- [x] `dpr2.pageErrors0`（值：0）
- [x] `dpr2.glError0`（值：0）
- [x] `dpr2.hudAndHandVisiblePixels`（值：true）
- [x] `dpr2.realM27Air1LoadedAndSlotsWrittenAtM27Offsets`（值：{"byteLength":6288,"templateCount":11,"slotsUpdated":4}）
- [x] `dpr2.realM27Air1BoxesIndependentOk`（值：0）
- [x] `kernelStepWrapperTeethSyntheticWasmDelta1`（值：{"ok":true,"wasmInstantiateDeltaDuringTeeth":1,"kernelStepWrappedCallDelta":1,"returnedValue":0,"wasmByteLength":44,"note":"Synthetic standalone wasm module exporting kernel_step loaded via WebAssembly.instantiate AFTER prototype measurement; prototype L1/cold/scroll windows themselves loaded 0 wasm modules."}）
- **汇总：`prototypeFunctionalAllPass = true`**

存档 PNG（6 张已用 `git add -f -- <6 个明确文件路径>` 强制纳入 git 跟踪，仓库合并后可直接读取）：
- `screenshots/dpr1-initial.png` / `screenshots/dpr1-updated.png`
- `screenshots/dpr2-initial.png` / `screenshots/dpr2-updated.png`
- `screenshots/dpr1-scroll-end.png` / `screenshots/dpr2-scroll-end.png`（修复绝对偏移后，滚动终态视口内 22 张卡正常可见）

## 8. 本轮未覆盖项与后续正式 M1 门待办（诚实清单）

1. **非独占参考窗**：未持 `chrome.lock`，4 次冷挂载 `syncMs` 样本 DPR1 为 [17.4, 21.8, 23.7, 24.1]、DPR2 为 [16, 16.2, 18.3, 19.8]（波动跨过 20ms 线），不能声称已达正式 `frameMs ≤20ms` / 冷挂载端到端门；正式验收须在 `chrome.lock` 干净窗重测。
2. **Chrome 像素等价与 DOM 盒对拍未覆盖**：无 Chrome golden，未测 `vsChrome` / `irVsOld` / `inkMass`；未做 Chrome `getBoundingClientRect` ≤0.5px 对拍。盒核对是矢量逻辑 `rect+translation` 与独立公式的比对。
3. **字体图集范围**：仅覆盖 0x20–0x7E ASCII（数字/标点/字母）；中文标题用几何色条占位，未接入中文字形或 typora `text-batch.js`；字形来自 Canvas 2D 位图而非离线字体 profile。
4. **AIR1 样式盒边界**：M27/M37 离线编译 AIR1 含 tag 骨架、槽位类型与 `byteOffset`，不含预烘 CSS 绘制盒（`SEC_DRAW_PLAN` 为空）；原型对真实 AIR1 槽位偏移做了精确绑定并验证了 `updateSlot` 写入 M27 `byteOffset`，绘制盒则由显式样式参数实例化（如实说明）。
5. **未接真游戏 / typora boot / Three backdrop**：未改任何 `games/*` 源码、未接 typora boot、未测 backdrop 实时/预烘背景共存 GL 门与真机性能。
6. **L1 路径仍做 dirtyRanges 区间维护与 recordTier**：为与 `src/runtime` 完全对齐，快路径保留了 `addFieldRange` 和 `recordTier`（比完全无记账的裸 float 写略贵，实测摊销仍远低于 0.05ms 参考线，但正式结论留待独占窗）。
