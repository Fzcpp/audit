# MS1 里程碑六道闸端到端组装验收报告（M73）

> 本报告由 `node tools/ms1/run-ms1-audit.mjs` 自动生成，所有数字由脚本实时读取文件或运行真实管线计算填入。
> 本次验收**纯 Node 运行**（含 WebAssembly.instantiate 在 Node 内跑真实 LK2 wasm），未启动 Chrome / Playwright / 浏览器窗。
> 证据分层：代码路径与 Node 数据流结果标【代码实证】；推算比值标【估算/推断】；未在正式浏览器干净窗跑出的性能/像素指标一律标【未证实待验】。

## 六道闸总览

| 闸 | 名称 | 状态 | 关键结论 |
| --- | --- | --- | --- |
| 闸 1 | 独立自包含与运行时零 node: 导入 | pass | 运行时 src/ 扫描 83 个文件，真实 node: 导入 **0** 处；git ls-files 中 target/ **0** 个、字体二进制 **0** 个 |
| 闸 2 | 自有 Rust 内核与自有字体 shaping | pending-m71 | M71 自有布局内核 wasm=缺失、session.mjs=缺失；M72 字体 shaper wasm=缺失 |
| 闸 3 | 端到端组装真实数据流（场景 A–D，纯 Node） | pass | L2 模式 **real-lk2**；场景 A/B/C/D 通过：✓ / ✓ / ✓ / ✓ |
| 闸 4 | 像素与行为已合入证据汇总 | evidence-collected-with-scope-limits | pixel-gates=collected、divergences=collected、golden-selftest=collected；注意 DPR2 irOriginal.irVsOld 未过内部增强门（详见 4.1 与闸 5） |
| 闸 5 | 已知留门与未达标项清单 | open-items-documented | M34 windowValid 实际值 = **false**；已知未达标项 7 项；待正式浏览器窗清单 7 项 |
| 闸 6 | Git 卫生（audit/ 与 audit-lab/ 无意外未跟踪垃圾） | pass | git status（-uall）变更/未跟踪文件共 4 个，M73 范围内 4 个，范围外意外文件 **0** 个 |

## 闸 1：独立自包含与运行时 `node:` 导入核查

| 检查项 | 实测值 | 结论 |
| --- | --- | --- |
| src/ 扫描 .mjs/.js 文件数 | 83 | — |
| 真实 import node:* 语句数（排除注释） | 0 | 通过（0 个 node: 导入） |
| 本 checkout crates/ 下 .wasm 产物 | 0 个 | 当前 Tower 基线尚无 crates/ 产物 |
| git ls-files 跟踪 target/ 路径数 | 0 | 通过（无编译 target 入库） |
| git ls-files 跟踪字体二进制（ttf/otf/woff/woff2/ttc/eot）数 | 0 | 通过（无字体二进制入库，ADR-004 合规） |

## 闸 2：自有 Rust 布局内核（M71）与字体 Shaper（M72）

当前状态：**pending-m71**（缺失组件：m71-layout-kernel, m72-font-shaper）

| 组件 | crate 目录 | Cargo.toml | dist wasm | JS 绑定/入口 | 测试文件数 |
| --- | --- | --- | --- | --- | --- |
| audit-layout-kernel (M71) | 无 | 无 | 缺失 | 缺失 | 0 |
| audit-font-shaper (M72) | 无 | 无 | 缺失 | 缺失 | 0 |

### 2.1 各测试文件实测结果（逐文件独立 node --test 运行）

| 测试文件 | 已执行 | exitCode | tests | pass | fail | skipped | 文件级结论 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| — | false | — | — | — | — | — | 当前 checkout 无已合入的 M71/M72 测试可跑 |

汇总：执行文件 0 个，tests=0，pass=0，fail=0，skipped=0。闸 2 status 严格由组件存在性与上述测试 exitCode 共同决定（全部齐备且 exitCode 全为 0 → pass；测试非 0 → fail；只缺 M71 → pending-m71；只缺 M72 → pending-m72）。

- 条件测试补跑说明：`test/ms1/rust-kernel-integration.test.mjs` 已按真实 `session.mjs` 导出协议（`createAuditKernelSession` → `mountTree(treeKey, descriptor)` / `updateDelta(treeKey, patch)` / `dispose(treeKey)`，处理 `needsFull`/`status` 触发 `mountTree` 重建）实现；基线 `src/lk2/session.mjs` 每个 poolKey 在使用前先检查 `ownedTreeKeys()` 并按需 `acquireTreeKey(key)`。M71 未合入时该测试 `t.skip('M71 own Rust kernel not merged yet in this checkout')`。**待 M71 合入后由 Chief 在主工作树运行 `cd audit && AUDIT_TYPORA_ROOT=<typora-wt-audit路径> node --test test/ms1/rust-kernel-integration.test.mjs` 补跑**。严禁伪造 wasm。

## 闸 3：端到端组装真实数据流（纯 Node）

L2 运行模式：**real-lk2**（l2Bridge 挂载=true；real-lk2 为真实 LK2 wasm + M48 bridge，fallback-stub 为无外部 typora wasm 时的优雅回退）。

### 1) AIR1 包校验与装载 + 场景组装与 draw plan

| 包 / 指标 | 结果 |
| --- | --- |
| reports/compiled-ir/bin/clash-royale.air1 | M67 validateAir1Bytes ok=true，M27 装载 ok=true，字节=6288，模板=11，槽=28 |
| reports/lk2-prebake/bin/clash-royale.air1 | present=true，M67 ok=true，M27 装载 ok=true，字节=20292，模板=11，槽=28 |
| M50 state-baker → M37 compileAir1Package → M67/M27 状态补丁包 | validateAir1Bytes ok=true，字节=2256，状态补丁数=4 |
| 初始场景（5 手牌 + 计时器 HUD，含槽绑定与状态）draw plan | draw calls=1，instanced draw calls=1，实例数=6（scene-assembler 合并为共享批次） |

### 2) 场景 A：同帧 innerHTML 写合并与槽 patch 短路

| 子场景 | 合并前（逐次提交）DOM 提交次数 | 合并后（commit-coalescer）DOM 提交次数 | 合并次数 coalesced | DOM 提交次数比值（后/前） | DOM 工作量比值（后/前） | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| openDeck 连续 2 次 innerHTML（首次 5 张 + 仅 1 张选中/文本变化） | 2 | **1** | 1 | 0.50 | 5/7（0.71） | 首次空基线写入分类为 keyed-reconcile，第二次为 patch-slots；合并后按最终 intent 执行 1 次真实提交 |
| 已挂载列表同帧连续 5 次纯文本 innerHTML | 5 | **1** | 4 | 0.20 | **1/5**（文本槽写 1 次 vs 5 次） | 5 次分类均为 patch-slots（slot 类型 text），合并后 `reconcileCalls=0`，纯文本短路，`layoutDelta=0`，DOM `treeFingerprint` 与目标完全一致 |
| 对照：5 次含 class（稀有度/选中态）+ 文本变化的 innerHTML | 5 | **1** | 4 | 0.20 | 2/18 | 含 class 状态变化（非纯文本短路）：合并后走槽 patch（path=slot-patch），只提交最后一次选中的 class+text（2 次槽写），最终 DOM 包含最后一次文本=true |

> 口径说明【代码实证】：`classifyFragmentUpdate` 在同骨架 class+text 变化时同样返回 `patch-slots`（而非 `planReconcile`）；纯文本差异与含 class 状态差异在上面分别标注，没有混为一谈。
> 模板选择说明：胶水层在 `classifyFragmentUpdate` 中选择单动态 class 槽模板（`class="${cls}"`），只是为了显式确定走 `patch-slots` 还是 `keyed-reconcile` 分支；模块内 `matchesPartsPattern` 本身支持多 slot 分段匹配（多动态 class 槽同样返回 `patch-slots`），场景 A 结论与该模板选择无关。

### 3) 场景 B：L1 HUD 定宽数值槽更新（计时器 + 圣水共 600 次）

| 指标 | 实测值 | 硬门 / 期望 |
| --- | --- | --- |
| L1 槽更新总次数（计时器 300 + 圣水 300） | 600（L1 接受 600） | 600 次全走 L1 |
| L1 槽更新触发布局 sendDelta 次数 | **0**（含 L2 bridge deltaRequests 增量 0、scheduler kernelDelta 增量与 layoutDeltaCalls 字段增量 0） | 严格 0 |
| L1 槽更新触发 kernel_step 次数（lk2 session 包装计数） | **0** | 严格 0 |
| mock WebGL2 真实 bufferSubData 调用次数 / 上传字节 | 305 次 / **30480 B**（单次最大 256 B） | 仅上传脏字节区间 |
| pipeline 统计 uploadedBytes 增量 | 30480 B（与 mock GL 记录完全一致=true） | — |
| 增量上传总字节 / 每帧全量重传实例池基线（4096B × 600） | **1.2402%**（基线 2457600 B） | 远小于 100%（实测 <5%） |
| 纯 L1 槽更新 K=100 同同步任务批摊薄均摊耗时 | **0.01171 ms/次**（批中位数折算 0.01134 ms） | M1 单槽 JS ≤0.05 ms（Node 内数据流口径，非浏览器正式窗【未证实待验】） |
| 含 M53 text-pack 字形打包 + uploader staging 写入的管线 L1 路径均摊 | 0.43605 ms/次（K=100，20 批共 872.11 ms） | 如实列出，与纯 M20 槽更新分开 |
| M68 evaluateM1Gates 对 HUD L1 三项子集判定 | gateSubsetPass=true（passed 3/3，partial=true） | kernel-step / measureText / slotJsMs 按数值容差判定 |

> Timer 精度说明：Node v20+ performance.now() 实际分辨率约 1us (0.001ms)，此处 timerResolutionMs 取保守 0.001ms；纯 L1 槽更新路径为 runtime.updateTextSlot（M20 定宽隔离槽 SET_F32/SET_U32 + content 字符串驻留表），管线级路径另含 M53 text-pack 字形实例打包与 uploader staging 写入（不含 GL flush）。measureBatchLoop 固定写同值会触发 same-value 短路，仅作探针记录不作均摊依据。

### 4) 场景 C：G0 滚动平移与同步几何读守卫

| 阶段 | kernel delta / sendDelta 次数 | kernel_step 次数 | syncReadGuard.syncFlushCount | 读数 y（px） | 公式预期 y（px） | 误差（px） |
| --- | --- | --- | --- | --- | --- | --- |
| 初始干净几何读 | 0 | 0 | 0→0 | 420 | 420 | 0 |
| 纯滚动前 15 次（scrollTop 0→60） | **0** | **0** | 未增加 | — | — | — |
| 中途插入第 1 次 geometry-read（scrollTop=60） | 0（G0 origin 本地 flush） | 0 | **0→1**（增量 **+1**，立即 flush） | 360 | 360（相对盒 y0=420 平移后） | **0**（<0.01） |
| 继续纯滚动后 15 次（scrollTop 60→120） | **0** | **0** | 未增加 | — | — | — |
| 最终 geometry-read（scrollTop=120） | 0 | 0 | 1→2（仅本次 pending origin 触发 +1） | 300 | 300 | **0**（无重复叠加偏移） |

### 5) 场景 D：状态补丁幂等与过渡打断

- M50 `buildIdempotentStatePatches` 生成 4 个状态（normal / selected / disabled / selected-disabled），可变字段 `color`、`opacity`、`rarityCode`、`selectedFlag`、`transform`（含自定义 fieldDescriptors 映射的 `rarityCode` u32 与 `selectedFlag` u8 槽位），每个补丁覆盖 **13** 个字节写条目。
- 执行 **1000** 步随机状态切换 + M52 TransitionManager 颜色插值，其中前 **200** 步在过渡中点（35ms / 100ms，未停稳）立即被下一次状态/过渡打断，其余 **800** 步插值到停稳；另在独立块上执行 **1000** 步纯随机状态切换。
- 最终对 4 个目标状态分别应用 statePatch，全部通过真实 `src/ir/slots.mjs` 的 `applySlotOps`（opcode `APPLY_STATE_PATCH`）写入，并与「从初始基准块直接应用该状态补丁」逐字节比较：

| 最终目标状态 | 补丁条目数 | 与基准直应用 M14 逐字节相等 | 与基准直应用 baker 逐字节相等 | 跨任意前置状态顺序无关 |
| --- | --- | --- | --- | --- |
| normal | 13 | true | true | true |
| selected | 13 | true | true | true |
| disabled | 13 | true | true | true |
| selected-disabled | 13 | true | true | true |

- **负向对照验证**：链式差分只写 B 相对 A 改变的 opacity 字段，未回写从 A 到 B 恢复基准值的 color，M14 applySlotOps 应用后残留 A 的 color，blocksByteIdentical 返回 false；而幂等 statePatch 全量覆盖所有可变字段，任意序列后应用最终补丁均逐字节一致。本脚本实测 `negativeControlChainDiffDetectedResidual` **=true**（确认测试确实能抓出残留）。

## 闸 4：像素与行为已合入证据汇总（只读，不手改）

### 4.1 M47 pixel-gates（`reports/pixel-gates/pixel-gates-results.json`）

- 环境：Chromium 140.0.7339.16（linux x64）；**范围边界**：M47 纯矢量夹具（无文本节点，ink/inkMass 为 notApplicable）；非皇战真实页面集成像素门

| DPR | 对比臂 | vsChrome paint | vsChrome blob | vsChrome maxBoxDelta | vsChrome 是否过门 | irVsOld delta>4 | irVsOld maxDelta | irVsOld diffPixels | draw calls |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | irOriginal | 0 | 0 | 0 | true | **0** | 1 | 1426 | 6 |
| 1 | irAlignedTemplate | 0 | 0 | 0 | true | **0** | 0 | 0 | 6 |
| 1 | oldPipeline | 0 | 0 | 0 | true | **—** | — | — | 38 |
| 2 | irOriginal | 0 | 0 | 0 | true | **24331** | 215 | 29685 | 6 |
| 2 | irAlignedTemplate | 0 | 0 | 0 | true | **0** | 0 | 0 | 6 |
| 2 | oldPipeline | 0 | 0 | 0 | true | **—** | — | — | 38 |

核对结论【代码实证】：
- **vsChrome paint/blob**：全部门通过 = **true**（DPR1/DPR2 各臂 paint=0、blob=0、maxBoxDelta=0；ink/inkMass 因纯矢量夹具无文本节点为 notApplicable）。
- **irVsOld（内部增强门 delta>4=0 / maxDelta≤2）**：全部通过 = **false**。分组实测：
  - **irOriginal**：DPR1: delta>4=0, maxDelta=1, pass=true；DPR2: delta>4=24331, maxDelta=215, pass=false（全过=false）。
  - **irAlignedTemplate**：DPR1: delta>4=0, maxDelta=0, pass=true；DPR2: delta>4=0, maxDelta=0, pass=true（全过=true）。
- **未达标警示**：DPR2 的 irOriginal 未过内部 irVsOld 门（delta>4=24331，maxDelta=215）。对齐模板臂 `irAlignedTemplate` 在 DPR1/DPR2 均 `delta>4=0`、`maxDelta=0`，但未对齐的原版模板臂 `irOriginal` 在 DPR=2 下 `irVsOld` **未达标**（delta>4=24331）。本报告绝不把该残差写成全部通过。
- 口径区分：JSON 中的 `rawDiffGt4Pixels` 是未白化参考梯度的原始像素差，与官方白化参考梯度后的 `paint` 和内部 `delta>4` 口径不同，上表严格取官方 `paint`/`blob` 与 irVsOld `delta>4`。

### 4.2 M33 8 组差异 Chrome 实测（divergences）

| 指标 | 实测值（来自 `reports/divergences/results.json`） |
| --- | --- |
| Chrome 原生通过 / 总检查项 | **93 / 93**（chromeAllPass=true） |
| typora 原版通过 / 总检查项 | 41 / 93 |
| 用例总数 / confirmed / page 未复现 / overallConfirmed | 8 / 6 / 2 / 8 |
| 确认的分歧检查项 / 总检查项 | 52 / 93 |
| 独立探针确认分歧 / 独立探针总数 | 31 / 33 |
| 浏览器版本 | 140.0.7339.16 |

### 4.3 M57 golden-compare 正负例自测

- overallPass=**true**；正例通过 **3/3**；负例被正确拒绝 **15/15**（negativeAllRejected=true）；CLI 检查共 6 项（正例 exit=0 有 3 项，负例 exit≠0 拒绝有 3 项）。（来源 `reports/golden-selftest/remote-results.json`）

### 4.4 其它已合入证据文件状态

- state-patches 报告：collected（`reports/state-patches/state-patches-results.json`）。
- font-bake 报告：collected（`reports/font-bake/font-bake-results.json`）。
- 总体边界声明：以上证据均来自已合入的离线/合成夹具/远端 Chromium 报告；尚未完成 MS1 组装管线在正式浏览器窗对皇战真实手牌/HUD 的集成像素与行为对拍。

## 闸 5：已知留门与未达标项清单（诚实红线）

| 未达标 / 未测项 | 证据文件（相对 audit/） | 实测 / 当前值 | 影响 |
| --- | --- | --- | --- |
| M34 c8b2f04 干净窗四块切屏基线 windowValid=false | `reports/baseline/c8b2f04-four-blocks.json` | `{"windowValid":false,"status":"invalid-windows-reference-only","formalAttemptsExecuted":2,"formalAttemptsWindowValidTrue":0,"coldDeckFrameMsRefMedian":76.85,"coldBattleFrameMsRefMedian":54.5,"steadyDeckFrameMsRefMedian":29.65,"steadyBattleFrameMsRefMedian":31.25,"attempt1FailedChecks":["probesPass","postWindowProbeWithin25Pct","postDriftWithinThreshold","allLoadsOk"],"attempt2FailedChecks":["probesPass","postWindowProbeWithin25Pct","postDriftWithinThreshold"]}` | 四块切屏不能引用当前 c8b2f04 实测作为干净基线，仍只能标历史 eb90fb9 参照并注明待重测 |
| MS1 组装管线冷挂载正式窗与真实浏览器 L1/滚动/innerHTML 帧时序未达标/未测 | `reports/baseline/c8b2f04-four-blocks.json` | `{"status":"not-measured-in-formal-browser-window"}` | 纯 Node 数据流指标不能替代点击到完整上屏总墙钟 row.t / syncMs / frameMs 双口径 |
| 自有 Rust 内核（M71）未合入当前 checkout | `crates/audit-layout-kernel/dist/audit_layout_kernel.wasm` | `{"status":"pending-m71","wasmPresent":false,"sessionPresent":false}` | M71 条件测试 test/ms1/rust-kernel-integration.test.mjs 按设计 skip；需待 M71 合入后由 Chief 在主工作树补跑 |
| 自有字体 shaping crate（M72）未合入当前 checkout | `crates/audit-font-shaper/dist/audit_font_shaper.wasm` | `{"status":"missing-in-this-checkout","wasmPresent":false}` | 闸 2 如实标明缺少 M72（pending-m72 或 pending-m71），不借用相邻内层 git 仓产物冒充本分支已合入 |
| M47 像素门为纯矢量夹具（无文本节点，ink/inkMass 为 notApplicable），非 MS1 组装场景像素达标证据 | `reports/pixel-gates/pixel-gates-results.json` | `{"fixtureScope":"vector-only fixture"}` | 组装管线的文本、真实游戏 DOM 与多场景像素对拍仍待浏览器窗完成 |
| M33 8 组分歧中 6 组 confirmed、2 组在 pageChecks 下未复现，且 typora 仅通过 41/93（Chrome 通过 93/93） | `reports/divergences/results.json` | `{"status":"divergences-known-not-fixed-by-ms1-harness"}` | M33 证明分歧存在与 Chrome 原生行为基线，不代表 typora 已修复这些分歧 |
| pixel-gates dpr2 irOriginal.irVsOld 未通过内部停稳门（delta>4 / maxDelta 超标） | `reports/pixel-gates/pixel-gates-results.json` | `{"dpr":"dpr2","arm":"irOriginal","deltaGt4":24331,"maxDelta":215,"diffPixels":29685,"pass":false}` | 原版未对齐模板臂在 DPR2 存在像素级偏移；对齐模板臂 irAlignedTemplate 在 DPR1/DPR2 达到内部 delta>4=0 / maxDelta=0 |

### 待正式浏览器窗执行清单（本次未执行，附精确 CLI）

1. **MS1 组装管线皇战手牌/HUD 在 Chrome 原版 vs IR 适配版对拍（DPR 1 与 DPR 2，含文本 ink/inkMass）**
   - 工作目录：audit/ 根目录（在正式 Chrome 槽协议下执行）；锁/槽要求：确定性像素门占 1 个 .team/slots 槽（≤2），不占 chrome.lock（正式计时除外）
   - 未执行原因：当前环境按铁律禁止启动 Chrome/浏览器；M47 既有结果仅为纯矢量夹具（ink/inkMass=notApplicable），非组装管线对拍
   - CLI：
     ```bash
     node tools/pixel-gates/run-pixel-gates.mjs --out out/ms1-integrated-pixel --typora-root <typora-wt-audit路径> --audit-root <audit绝对路径> --samples 64
     # 远端替代命令：node tools/pixel-gates/run-remote.mjs --out out/ms1-pixel-remote --samples 64
     ```
2. **M34 c8b2f04 四块切屏干净持锁计时窗重测（必须 windowValid=true）**
   - 工作目录：主工作树根目录（wrapper 自动申请/释放独占 chrome.lock）；锁/槽要求：独占持 chrome.lock，排空 preSlots=0、preChromeCount=0、foreignChromeMax=0，post/pre 探针漂移在 ±25% 内
   - 未执行原因：当前 M34 报告 windowValid=false，所有读数仅作无效窗参考
   - CLI：
     ```bash
     node audit/tools/bench-baseline/wrapper.mjs --run-tag ms1-clean-attempt-1 --work-dir audit/out/ms1-bench-attempt1 --result-out audit/out/ms1-bench-attempt1/result.json --typora-root <typora-wt-audit路径> --games-root <games路径>
     ```
3. **MS1 冷挂载峰值 frameMs ≤20ms、点击总墙钟（row.t/syncMs）与 L1 单槽 JS ≤0.05ms 正式窗计时**
   - 工作目录：主工作树根目录（持独占 chrome.lock）；锁/槽要求：独占 chrome.lock，双口径同时报告 frameMs 与 row.t/syncMs，附 tierCounts
   - 未执行原因：Node 同步任务内 L1 槽更新与无头数据流测试不产生正式浏览器窗 frameMs / row.t / GPU 帧耗时
   - CLI：
     ```bash
     node audit/tools/bench-baseline/wrapper.mjs --run-tag ms1-cold-l1-formal --work-dir audit/out/ms1-cold-l1 --result-out audit/out/ms1-cold-l1/result.json --cold-pairs 8 --steady-pairs 8 --steady-cycles 2 --typora-root <typora-wt-audit路径> --games-root <games路径>
     ```
4. **把 tools/ms1/pipeline.mjs 的皇战 5 手牌 + HUD + 滚动 + innerHTML 场景接入真实浏览器页面（IR 保留态实例批 vs 原版 DOM）做正式像素/盒对拍**
   - 工作目录：audit/ 根目录；锁/槽要求：占 1 个 slot 做盒/像素对拍；计时部分另走 chrome.lock
   - 未执行原因：现有 mountIR 浏览器原型入口可跑浏览器挂载对拍；MS1 组装场景浏览器夹具入口待 Chief 在正式窗口接线后执行
   - CLI：
     ```bash
     node tools/mountir/run-mountir.mjs --out-dir out/ms1-mountir-browser
     ```
5. **M57 golden-compare 远端 Chrome 正负例自测重放（真实 Chrome golden 与负例拦截）**
   - 工作目录：腾讯云 audit-tencent（远端 Chromium 140，浏览器锁包装器）；锁/槽要求：远端使用浏览器锁包装器；本地需占 slot
   - 未执行原因：Node 验收只引用已合入的 remote-results.json；不重新启动浏览器
   - CLI：
     ```bash
     node audit/tools/golden-compare/run-remote-selftest.mjs
     ```
6. **8 组基线分歧正式 Chrome 复测（build-page 完整引擎 + shim-inject 交叉核对）**
   - 工作目录：腾讯云 audit-tencent（远端 /usr/local/bin/audit-with-browser-lock）；锁/槽要求：远端浏览器锁包装器
   - 未执行原因：只读引用既有 M33 报告；本任务不启动浏览器或 SSH 远端
   - CLI：
     ```bash
     node audit/tools/repro/run-live/run-all.mjs --remote-run --cases-dir /tmp/ms1-cases --typora-root /tmp/ms1-typ --esbuild-dir /tmp/ms1-esbuild --build-dir /tmp/ms1-build-main --out-dir /tmp/ms1-out-main --typora-method build-page
     ```
7. **离线字体 advance/kern 烘焙（Chromium canvas fontKerning 真实度量）**
   - 工作目录：腾讯云 audit-tencent（远端浏览器锁包装器）；锁/槽要求：远端 audit-with-browser-lock
   - 未执行原因：字体像素度量依赖浏览器 canvas，本任务纯 Node 不启动浏览器
   - CLI：
     ```bash
     node audit/tools/font-baker/run-font-bake.mjs --out audit/out/ms1-font-bake
     ```

## 闸 6：Git 卫生

- 检查范围：git status --short -uall 下 audit/ 与 audit-lab/（gitStatusAvailable=true）。
- 变更/未跟踪文件总数：4，其中属于 M73 scope（tools/ms1、test/ms1、reports/ms1）的文件：**4**，范围外意外文件：**0**。
- M73 范围文件清单：
  - ` M` audit/test/ms1/integration-assembly.test.mjs
  - ` M` audit/test/ms1/rust-kernel-integration.test.mjs
  - ` M` audit/tools/ms1/pipeline.mjs
  - ` M` audit/tools/ms1/run-ms1-audit.mjs

---

## 复跑与补跑说明

- 重新生成六道闸报告（纯 Node，默认写 `reports/ms1/`）：`cd audit && node tools/ms1/run-ms1-audit.mjs`（可传 `--out <dir>`，JSON 正文内不写机器绝对路径）。
- 运行本 harness 集成测试：`cd audit && node --test test/ms1/*.test.mjs`。
- 全量纯 Node 测试：`cd audit && npm test`（M71 未合入时 `rust-kernel-integration` 中的 1 项按预期 skip）。
