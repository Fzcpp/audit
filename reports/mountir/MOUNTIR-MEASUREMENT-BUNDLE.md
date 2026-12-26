# M243 · mountIR own-rust 浏览器测量 bundle（非正式参考窗）

- generatedAt: `2026-12-26T06:16:09.263Z`
- schemaVersion: `audit-m1-measurement-bundle/1`（可被 M237 producer 读取；非正式窗声明使其被 fail-closed 拒绝）
- kernelMode: `prototype`
- 窗口声明：非 chrome.lock 独占窗的 M1 原型实测参考，非正式达标窗。
- windowValid=`false`、exclusiveWindow=`false`、chromeLockHeld=`false`、formalWindow=`false`

## 已测量段（非独占参考窗，非正式达标窗）

| 段 | 值 |
| --- | --- |
| coldMount.frameMs.max / samples | 30.1 ms（保守口径=max(raw render-only 0.5ms, syncMs 30.1ms)；samples=raw rAF + syncMs）/ [0.5000, 0.1000, 0.3000, 0.4000, 0.3000, 0.5000, 0.1000, 0.3000, 0.4000, 0.3000, 23.9000, 30.1000] |
| coldMount.rowT / wallToSettled / syncMs | 60.3 / 80.4 / 30.1 ms |
| hudL1.kernelStep / measureText | 0 / 0（kernelMode=prototype, kernelLoaded=false） |
| hudL1.slotJsMs median / max / samples | 0.002 / 0.003 / n=14 |
| disclosure.tierCounts | slotPatch=2400, componentLocal=0, domFallback=0, pinnedL3=0 |
| coldMount.perDpr.1.subSegments (M270) | mount total=0ms drawPlan=0ms expand=0ms bridge=0ms mirror=0ms poolSync=0ms(apply=0ms)； atlas total=6.7ms canvasInit=0ms ctx=0.1ms bake=5ms(measureText=4.4ms fillText=0.2ms) getImageDataMs=0ms(bake-path-never-reads-pixels,always-0) glyphs=11； timerOverhead=0ms/call |
| coldMount.perDpr.2.subSegments (M270) | mount total=0ms drawPlan=0ms expand=0ms bridge=0ms mirror=0ms poolSync=0ms(apply=0ms)； atlas total=6.5ms canvasInit=0.1ms ctx=0ms bake=4.7ms(measureText=4.2ms fillText=0.1ms) getImageDataMs=0ms(bake-path-never-reads-pixels,always-0) glyphs=11； timerOverhead=0ms/call |
| coldMount.perDpr.1.texSubImage2DCalls (M300) | cold=1, hudBurst=6, scroll=1, realAir1=3 |
| coldMount.perDpr.1.glyphAtlasLazy (M300) | coldTotal=0, coldLazyBakedGlyphCount=0, air1LazyTotal=3, air1LazyDelta=3, air1LazyBakedGlyphCount=3, accountingConsistent=true |
| coldMount.perDpr.2.texSubImage2DCalls (M300) | cold=1, hudBurst=21, scroll=1, realAir1=6 |
| coldMount.perDpr.2.glyphAtlasLazy (M300) | coldTotal=0, coldLazyBakedGlyphCount=0, air1LazyTotal=3, air1LazyDelta=3, air1LazyBakedGlyphCount=3, accountingConsistent=true |
| disclosure.dprReadback | DPR1 dpr=1 scale=1 backing=390x844; DPR2 dpr=2 scale=2 backing=780x1688 |
| glDraw.battleNoBackdrop (M336) | 1（DPR1=1, DPR2=1; threshold=40; max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0)） |
| glDraw 未测量档 (M336) | battleTwoBackdrops=null（not-measured：mountir-prototype-no-backdrop-pass）; scrollPrebakedBackdrop=null（not-measured：mountir-prototype-no-backdrop-pass）; scrollLiveBackdrop=null（not-measured：mountir-prototype-no-backdrop-pass） |
| disclosure.glCounting (M336) | source=m1-gl-counter-init (tools/gl-gate/gl-counter-init.mjs instance wrap) on mountIR prototype page (no Three.js renderer in page) + m1-evidence-adapter; threeExcluded=true; method=WebGL2 instance wrapper: drawArrays/drawElements/drawArraysInstanced/drawElementsInstanced inside uiPassDepth>0 are counted as glDrawCallsUi; draws at uiPassDepth==0 are counted in otherDrawCalls and excluded from the M1 GL gate (mountIR prototype page has no Three.js); gate statistic is max(mean, median) of glDrawCallsUi on UI-drawing frames |
| glDraw adapterStatus (M336) | DPR1=invalid/pass=false/formalWindow=false/realGameRun=false; DPR2=invalid/pass=false/formalWindow=false/realGameRun=false（reference window：windowValid=false、chromeLockHeld=false、realGameRun=false） |
| glDraw.scrollNoBackdrop (M336，非门披露) | formalGate=false；glDrawCallsUi value=2（DPR1=2, DPR2=2；max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0)） |
| scroll.measuredNoBackdrop（无 backdrop 卡组滚动，M336） | drawMsMean=0.33ms（DPR1=0.33, DPR2=0.3）; gpuMs=0; frameIntervalP95=20.1ms |
| scroll.liveBackdrop / prebakedBackdrop drawMsMean (M336) | liveBackdrop=n/a（mountir-prototype-no-backdrop-scroll）; prebakedBackdrop=n/a（mountir-prototype-no-backdrop-scroll） |
| disclosure.bootPrewarm | includedIn20msGate=false（不计入 20ms 冷挂载门）, excludedFrom20msGate=true, measured=true, bootPrewarmMs=489.4 ms（DPR1=489.4 ms / DPR2=112 ms） |

## 引擎级 boot prewarm 披露（单列，不计入 20ms 冷挂载门）

- 口径：Engine-level boot prewarm is allowed and disclosed separately (bootPrewarmMs); it is NOT counted toward the M1 cold-mount <=20ms gate. The cold-mount gate clock starts at the real mountIR invocation with cold template state and coldMount.frameMs remains the conservative max(raw frameMs samples, syncMs). Any prewarm of the measured template/components at boot is forbidden and fail-closed (target template compile, mountTree/audit_step, style/text encode, drawPlan/instance pool, glyph-atlas rasterization, target GL buffer/texture uploads); boot keeps only engine-static GL resources (VAO shell, static quad VBO, 1x1 blank placeholder textures) and the GPU instance buffer + instance VAO attributes + 32-row param table texture are allocated inside the timed first mountIR, where the glyph atlas is also built. Evidence completeness is fail-closed: missing or mistyped evidence keys, forbidden manifest or gate policy are boundary violations.
- `includedIn20msGate=false`、`excludedFrom20msGate=true`、冷挂载计时起点 `mountIR-invocation`；`coldMount.frameMs` 仍为保守 max：conservative max(raw rAF frameMs samples, reported per-DPR peak, cold syncMs max over DPR1/DPR2)
- allowed（引擎级 boot 预热允许项）：module-load, wasm-compile, wasm-instantiate, font-shaper-open, webgl-context-shader-compile-link, gl-pipeline-static-resources, engine-init
- forbidden（boot 严禁的被测模板/组件级预热）：template-compile-target-bundle, mount-tree-target-template, audit-step-target-template, style-text-encode-target-template, text-shaping-target-strings, draw-plan-target-template, instance-pool-target-instances, glyph-atlas-rasterize, gl-buffer-upload-target-data
- performed：module-load, webgl-context-shader-compile-link, gl-pipeline-static-resources, engine-init；measured bootPrewarmMs=489.4 ms（DPR1=489.4 / DPR2=112）
- boot GL 证据（DPR1）：glBufferDataCallsAtBoot=1、glBufferDataBytesAtBoot=32B（仅静态 quad VBO）、glInstanceBufferAllocatedAtBoot=false、glInstanceBufferBytesAtBoot=0B、glParamTextureAllocatedAtBoot=false、glTexImage2DLargeCallsAtBoot=0；GPU 实例缓冲与 32 行 param table 纹理在计时内首个 mountIR 分配
- style/text encode 探针（DPR1）：not-applicable:prototype-no-kernel-session，boot 期调用=0；moduleLoadStageMeasured=true（start=index-inline-pre-module-script）；evidenceComplete=true

## 未测量段（诚实 null，不造数）

- `box` = null：Chrome DOM getBoundingClientRect oracle not implemented in mountIR prototype (independent formula self-consistency checks stay in results.dprEvidence)
- `vsChrome` = null：no official-Chrome golden collected; paint/blob/ink/inkMass not measured
- `irVsOld` = null：old-pipeline arm not wired into the browser runner

## 部分可测臂的诚实 not-measured 字段（M336）

- `glDraw.battleTwoBackdrops` = null（not-measured：mountir-prototype-no-backdrop-pass）：mountIR 原型渲染器 backdropMode="none"，无实时 backdrop 绘制通路与两个实时 backdrop 场景，无法真实测量（not-measured，不伪造）
- `glDraw.scrollPrebakedBackdrop` = null（not-measured：mountir-prototype-no-backdrop-pass）：mountIR 原型渲染器无 backdrop 渲染（无预烘 backdrop 通路），无法真实测量（not-measured，不伪造）
- `glDraw.scrollLiveBackdrop` = null（not-measured：mountir-prototype-no-backdrop-pass）：mountIR 原型渲染器无 backdrop 渲染（无实时 backdrop 通路），无法真实测量（not-measured，不伪造）
- `scroll.liveBackdrop.drawMsMean` = null（not-measured：mountir-prototype-no-backdrop-scroll）：mountIR 原型滚动场景 backdropMode="none"（无实时 backdrop 渲染通路），liveBackdrop.drawMsMean 未测量（not-measured，不伪造）
- `scroll.prebakedBackdrop.drawMsMean` = null（not-measured：mountir-prototype-no-backdrop-scroll）：mountIR 原型滚动场景 backdropMode="none"（无预烘 backdrop 渲染通路），prebakedBackdrop.drawMsMean 未测量（not-measured，不伪造）

## 证据分层

- 【measured】[报告实测·非独占参考窗] coldMount (mountIR 1 deckShell + 22 cardTile + 1 battleHud + 5 handCard, 2 warmup rAF): DPR1: syncMs=23.9ms, rowT=60.3ms, wallToSettled=80.4ms, peakFrameMs=0.5ms, devicePixelRatio=1, renderScale=1; DPR2: syncMs=30.1ms, rowT=60.2ms, wallToSettled=80.3ms, peakFrameMs=0.5ms, devicePixelRatio=2, renderScale=2
- 【measured】[报告实测·非独占参考窗] HUD L1 burst 600 updates/DPR (timer + elixirValue per rAF): DPR1: kernelStep=0, measureText=0, slotJsMs(K=100) median=0.001ms max=0.003ms; DPR2: kernelStep=0, measureText=0, slotJsMs(K=100) median=0.002ms max=0.002ms
- 【measured】[报告实测·非独占参考窗] 600-burst tierCounts delta: DPR1: l1=1200, l2=0, l3=0, pinnedComponents=0, patchSlots=2398; DPR2: l1=1200, l2=0, l3=0, pinnedComponents=0, patchSlots=2398
- 【measured】[报告实测·非独占参考窗] Chromium 159.0.8154.113 headless; GPU unmaskedRenderer=ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)
- 【measured】[代码实证] prototype 页面未加载布局内核 wasm（kernel_step wrapper 0 次调用不代表 own kernel 路径）
- 【measured】[报告实测·非独占参考窗] engine-level boot prewarm（单列披露，不计入 20ms 冷挂载门；计时从 mountIR 调用开始）: DPR1=489.4ms, DPR2=112ms, performed=[module-load, webgl-context-shader-compile-link, gl-pipeline-static-resources, engine-init]; forbiddenPerformed=0, targetCallsAtBoot=0, forbiddenFlagsAtBoot=false, glBufferDataCallsAtBoot=1, glBufferDataBytesAtBoot=32, glInstanceBufferBytesAtBoot=0, glTexImage2DLargeCallsAtBoot=0
- 【measured】[报告实测·非独占参考窗] GL texSubImage2D 子上传次数（WebGL2 原型探针窗口增量）: coldMount DPR1=1, DPR2=1; hudBurst DPR1=6, DPR2=21; scroll DPR1=1, DPR2=1; real-AIR1 DPR1=3, DPR2=6（含 param 纹理与字形格子上传，共享同一 GL context 计数；逐格字形子上传次数为代码路径+本窗口计数）
- 【measured】[报告实测·非独占参考窗] glyph atlas 懒烘计数（real-AIR1 场景）: lazyBakeMeasureTextCallsTotal DPR1=3, DPR2=3; delta DPR1=3, DPR2=3; accountingConsistent DPR1=true, DPR2=true；懒烘字形数 glyphAtlasLazyBakedGlyphCount（页面 API window.__mountIR.glyphAtlasState.lazyBakedGlyphCount 窗口增量，缺失记 null 不反推）DPR1=3, DPR2=3
- 【measured】[报告实测] cold mount measureText excluding one-time glyph atlas bake: DPR1=0 (raw=11, glyph atlas bake=11, glyphAtlasBuiltThisMount=true); DPR2 excluding=0 — the ASCII glyph atlas is built lazily inside the timed first mountIR and its bake measureText calls are excluded from the runtime text-measurement count
- 【measured】[报告实测·非独占参考窗] M336 GL draw 归属计数（gl-counter-init uiPass instance wrapper + m1-evidence-adapter；mountIR hud preset: battleHud x1 + handCard x5, single instanced UI pass (renderer backdropMode=none)）：battleNoBackdrop=1（DPR1=1, DPR2=1; threshold=40; basis=max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0)）；battleTwoBackdrops/scrollPrebakedBackdrop/scrollLiveBackdrop 未测量（原型渲染器无 backdrop 通路，诚实 null/not-measured）
- 【measured】[报告实测·非独占参考窗] M336 卡组滚动（无 backdrop，非门披露）：glDrawCallsUi value=2（DPR1=2, DPR2=2；max(mean, median) of glDrawCallsUi on UI-drawing frames (glDrawCallsUi > 0)）；formalGate=false
- 【measured】[报告实测·非独占参考窗] M336 卡组滚动（无 backdrop，backdropMode=none）：drawMsMean=0.33ms（DPR1=0.33, DPR2=0.3）, gpuMs=0, frameIntervalP95=20.1ms；liveBackdrop/prebakedBackdrop drawMsMean 未测量（原型无 backdrop，诚实 null/not-measured）
- 【estimatedOrInference】[估算/推断] slotJsMs 为 K=100 同步连续更新批摊销单槽 JS 墙钟（批总耗时 ÷ 100，7 次重复/DPR）；非隔离页面 performance.now() 量化约 0.1ms，读数含量化噪声
- 【estimatedOrInference】[估算/推断] tierCounts 映射：slotPatch←runtime Metrics.tierCounts.l1、componentLocal←l2、domFallback←l3（mountIR 原型无 DOM 适配器，l3 为 circuit fallback）、pinnedL3←pinnedComponents；数值为 DPR1+DPR2 600-burst delta 之和，逐 DPR 原始值见 disclosure.tierCountsSemantics.rawPerDpr
- 【estimatedOrInference】[估算/推断] engine-level boot prewarm（wasm compile/instantiate、FontShaper/font open、WebGL2 context+shader compile/link、module load、engine init）单列为 bootPrewarmMs，不计入 20ms 冷挂载门；冷挂载门仍以 syncMs 与保守 coldMount.frameMs.max=max(raw rAF 样本, peak, syncMs) 为准
- 【estimatedOrInference】[估算/推断] M336 glDraw.battleNoBackdrop 取自 mountIR 原型页 battleHud×1+handCard×5 单 UI pass 场景的 max(mean, median) glDrawCallsUi（DPR1/DPR2 保守 max；adapter 强制 windowValid=false / chromeLockHeld=false / realGameRun=false，非真游戏正式门结论）；overhead 采样为 OFF/ON 页面逐帧 renderer drawMs（单页非隔离基准，含 rAF/合成噪声，仅作非正式参考，不单独归因包装器成本）
- 【estimatedOrInference】[估算/推断] M336 scroll.gpuMs / frameIntervalP95 / measuredNoBackdrop.drawMsMean 取自无 backdrop（backdropMode=none）卡组滚动场景的 DPR1/DPR2 保守 max；live/prebaked backdrop 分档 drawMsMean 不可测为 null，不代表 0
- 【unverified】[未证实待验] M1 正式窗（windowValid=true / exclusiveWindow=true）未取得：本轮为非独占参考窗，未持 .team/chrome.lock，未走 M1 干净窗协议；本 bundle 不构成正式门报告
- 【unverified】[未证实待验] coldMount.frameMs.max 采用保守口径 max(raw rAF frameMs 样本, syncMs)：本轮 raw render-only 峰 0.5ms，syncMs 30.1ms；rAF frameMs 只覆盖首帧提交/渲染、不含同步 mountIR 求解，M1 冷挂载 ≤20ms 门须以 syncMs 口径为准
- 【unverified】[未证实待验] box / vsChrome / irVsOld 未测量，字段诚实为 null：无 Chrome DOM getBoundingClientRect 盒对拍、无官方 Chrome golden、无旧管线臂
- 【unverified】[未证实待验] M1 靶子组件公开交互用例与 M2 真游戏接入未覆盖
- 【unverified】[未证实待验] M336 glDraw 四档硬门（≤40/≤120/≤45/≤100）未在真游戏正式窗测量：mountir 原型页 realGameRun=false、windowValid=false，仅 battleNoBackdrop（battleHud 场景）可测；battleTwoBackdrops/scrollPrebakedBackdrop/scrollLiveBackdrop 因原型渲染器无 backdrop 通路为 not-measured（诚实 null）
- 【unverified】[未证实待验] M336 scroll live/prebaked backdrop 分档 drawMsMean 未测量（mountir 原型滚动无 backdrop 渲染）；measuredNoBackdrop 仅为无 backdrop 卡组滚动的非正式参考值
- 【unverified】[未证实待验] 非 own-rust 模式：kernelStep=0 不能作为 own kernel L1 路径证据
