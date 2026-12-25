# M0b 锁定基线 `c8b2f04` 四块切屏干净窗重测报告

- **窗口判定**：**干净窗有效（windowValid=true）**（干净窗（windowValid=true））
- **测量 commit**：typora `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，含 #254 backdrop 边缘修复）；游戏 `clash-royale` commit `e75e363eb4ff01a8574707dbf6c0f57016a02f76`。
- **生成时间**：2026-12-25T07:42:35.358Z；运行标识 `attempt-5`。
- **采集环境**：视口 `390×844`、DPR=`1`、headless Chrome `159.0.8154.113`（`C:/Program Files/Google/Chrome/Application/chrome.exe`）。
  - WebGL vendor / renderer：`Google Inc. (AMD)` / `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`
  - 宿主 CPU / Node：`AMD Ryzen 7 5800H with Radeon Graphics         `（`16` 核），Node `v24.15.0`
- **基线只读核验**：`typora-wt-audit` HEAD 匹配=`true`、git 干净=`true`（锁内运行后复核见下节）、wasm sha256 匹配=`true`。

## 1. `outerMeta` 关键字段全文摘录

| 字段 | 实测值 | docs/06 §4.3 硬要求 |
|---|---:|---|
| `drainTimedOut` | `false` | false |
| `waitForQuietSec` | `5.581` | epoch 差值（非 [DateTime]::Parse 假值） |
| `slotsBeforeLock` | `0` | 0 |
| `preSlotsBeforeLock` | `0` | 0 |
| `postSlotsBeforeRelease` | `0` | 0 |
| `preChromeCount` | `0` | 0 |
| `postChromeCount` | `0` | 0（浏览器关闭后仍持锁测量，最多等 15s 归零） |
| `foreignChromeMax` | `0` | 0（OS Win32_Process 树排除本浏览器后代闭包） |
| `lockCreatedByWrapper` | `true` | true（wx 原子创建） |
| `lockHeldThroughout` | `true` | true（内层+外层 token/pid 检查） |
| `lockHeldThroughoutOuterRun` | `true` | true |
| `lockMissingDuringRunCount` | `0` | 0 |
| `outerLockMissingCount` | `0` | 0 |
| `lockReleased` | `true` | true（rename 释放） |
| `lockExistsAfterRelease` | `false` | false |
| `lockReleaseInfo.releasedFileName` | `chrome.lock.released-1798184555118` | chrome.lock.released-<ts> |
| `scriptExitCode` | `0` | 0（外层实测子进程退出码） |
| `pageErrorsTotal` | `0` | 0 |
| `contextsOpenAtEnd / openContextsAfterClose` | `0 / 0` | 0 / 0 |
| `contextLeakMax` | `0` | 0 |
| `probesPass` | `true` | true |
| `inLockPostDriftRatio（锁内 post/pre）` | `1.1346` | ∈ [0.75, 1.25] |
| `outerPostDriftRatio（锁外 CPU post/pre）` | `0.9891` | ∈ [0.75, 1.25] |
| `postDriftRatio（保守取偏离大者）` | `1.1346` | ∈ [0.75, 1.25] |
| `maxLoadPctObserved / allLoadsOk` | `8.47 / true` | < 60% / true |
| `functionalPass` | `true` | true |

`windowValidChecks` 逐项布尔结果：

```json
{
  "drainTimedOutFalse": true,
  "slotsBeforeLockZero": true,
  "preSlotsBeforeLockZero": true,
  "preChromeCountZero": true,
  "postChromeCountZero": true,
  "lockCreatedByWrapper": true,
  "lockHeldThroughout": true,
  "lockMissingDuringRunCountZero": true,
  "lockReleased": true,
  "lockExistsAfterReleaseFalse": true,
  "postSlotsBeforeReleaseZero": true,
  "contextsClosedCleanly": true,
  "foreignChromeMaxZero": true,
  "foreignAccountingConsistent": true,
  "scriptExitCodeZero": true,
  "pageErrorsTotalZero": true,
  "functionalPass": true,
  "probesPass": true,
  "preWindowProbeWithin25Pct": true,
  "postWindowProbeWithin25Pct": true,
  "preLockProbeWithinThreshold": true,
  "postDriftWithinThreshold": true,
  "allLoadsOk": true,
  "sampleCountsMeetMinimum": true
}
```

- 探针水位明细：锁外 pre-lock `maxDeviationPct=4.9%`；锁内 preWindow 相对冻结基线 `maxDeviationPct=5.6%` (方法=segmented-median-v2（K=9 段 × 每段 5 pass 段内中位→段间中位，预热 CV<3% 轮数区间 6..20，事先冻结不重跑）)（aggregate18Us=`14945.8`）；锁内 postWindow 相对冻结基线 `maxDeviationPct=8.4%` (方法=segmented-median-v2（K=9 段 × 每段 5 pass 段内中位→段间中位，预热 CV<3% 轮数区间 6..20，事先冻结不重跑）)（aggregate18Us=`16957.6`）。

## 2. 新鲜构建与 SHA-256 核验（防假绿陷阱 1）

- 构建方式：调用锁定基线 `typora-wt-audit/tools/build-game.mjs`（内部 esbuild 同时打出 `typora-runtime.js` 与 `typora-compat.js`），参数 `clash-royale --src <主仓>/games/clash-royale/site --out <临时目录> --viewport 390x844 --wasm ./layout_kernel.wasm`。
- **全部构建在锁外完成**；锁内 runner 仅按锁外构建 manifest 逐文件复核 sha256 一致后用内存快照 HTTP 伺服，绝不在锁内运行 esbuild 或写 `typora-wt-audit`。
- 构建输出目录（本地产物，不入 git）：`D:\Projects2027\lowpoly-game\.tower\worktrees\wt-232\audit\out\baseline-runs\attempt-5-formal\build\clash-royale`
- 构建新鲜度 mtime 通过=`true`、标记字符串检查通过=`true`、`bootUsesBundle`=`true`、`wasmUrl` 自包含=`true`（`./layout_kernel.wasm`）、构建目录 wasm 与基线 wasm 完全一致=`true`、锁内复用哈希与锁外完全一致=`true`。

| 产物 | 字节数 | SHA-256 | 新鲜/标记说明 |
|---|---:|---|---|
| `typora-runtime.js` | 1342761 | `d34f54b85f78c8db3d4b7f46d808795da670eb33be154cc4f0caa3cf1feccd22` | 标记 {"u_uvClamp":true,"__typoraEnableScrollLayerOffsetCache":true,"__typoraLayoutTrace":true} |
| `typora-compat.js` | 488363 | `20229a6f2916ccdac019d2575779dfabd0091d5a588c37b75a10ab50141ae9f0` | 标记 {"__typoraDisableDispatchFastPath":true,"__typoraDisableRefreshHoverFastPath":true,"mutationEpoch":true} |
| `typora-boot.js` | 359 | `e6eb2223a769c3364e8435e463354054cefcc102ae168d3bcd18bdfe4f8826b1` | compatBundle=./typora-compat.js |
| `layout_kernel.wasm` | 733959 | `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526` | 与 typora-baseline.json 期望 sha 一致=`true` |
| `compiled.json` | 546571 | `b7a25421c89dc3390a538ea771cedf79542fc5a41a23a39c1829d0cdb89a31eb` | 构建编译产物 |
| `game.iife.js` | 1281769 | `3c908257afad3c3ed4d7f6a6c32cad43e90fc161b9016975e42c628500561b35` | 游戏 bundle |

期望基线 wasm sha256（`audit/typora-baseline.json`）：`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。

## 3. 口径、轨迹与触发方法（裸跑主判定）

- **主判定在不开 `__typoraLayoutTrace` 裸跑下测**（页内 `traceFlagTruthy=false` 每次样本均核验记录）；`__typoraLayoutTrace=[]` 插桩轮单独放在最后独立 context 跑，明确标为「插桩诊断」。
- **四块定义与触发路径**（与历史 `eb90fb9` 四块账本同轨迹语义，但按要求改用真实鼠标 `page.mouse.click`）：
  - 冷首切卡组：新建独立 context 新页加载，等待 `#screen-title` 可见、`#loading` 隐藏并静置 1200ms，对标题页「开始对战」按钮 `[data-action="play"]` 中心坐标发真实 `page.mouse.click` → `#screen-deck`。
  - 冷首切对战：同一冷页完成冷首切卡组后静置 1200ms（与历史脚本 `phase1-ab-rebench.mjs:1005-1007` 完全一致），对卡组页 `#start-battle`（「开始对战」）中心坐标发真实 `page.mouse.click` → `#screen-battle`（新 context 直接停在标题页时 `#start-battle` 隐藏不可点）。
  - 稳态回切卡组：同页先完成一轮标题→卡组→对战并用真实鼠标点击 `#pause-btn` → `#quit-battle-btn` 回标题静置 700ms 后，测 `[data-action="play"]` → `#screen-deck`。
  - 稳态切对战：稳态卡组后静置 1000ms，测 `#start-battle` → `#screen-battle`，间隔 800ms 后回标题进入下一循环。
- **ABBA 交错与样本数**：
  - 冷块：以 A/B 两组交替槽位（`ABBA / BAAB` 超块，`coldPairs=8` 共 16 冷页/块）交错执行；每个样本独立 `browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:1})`，测完即 `ctx.close()`，全程任意时刻最多 1 个 context。A/B 对同一 `c8b2f04` 基线两组样本做一致性配对比（同基线自重复性检验）。
  - 稳块：`steadyPairs=8` 对（A/B 交替顺序奇偶换向），每页 `steadyCycles=2` 循环，每块共 **32** 个有效样本（远超任务下限 n≥16）。
- **指标精确定义**：
  - `frameMs / layoutMs / paintMs / collectMs / drawMs`：点击 t0 后采样窗内观测到的 `lastFrame` 引用变化各行（与引擎 `__typora.lastFrame` 同步）；取该窗内 `frameMs` 最大的一行作为峰值行（`peak`）。
  - `syncMs`：在目标按钮 shim `UINode.dispatchEvent` 上包装 `click` 分支，测 `click` 同步 handler 执行耗时（`performance.now()` 差值），对应历史账本「click `dispatchEvent` 同步耗时」。同时记录 `pointerUpSyncMs`（宿主 pointerup 同步派发）供对照。
  - `row.t`（`clickToPeakObservedMs`）：`t0` 取目标按钮 `click` 同步派发前 `performance.now()`（本页内时钟）；终点是 rAF 探针观测到 `lastFrame` 引用更新且该行为窗口内 `frameMs` 最大行时的 `performance.now()`，即 `row.t = peakRow.tPerf - t0`，**含 rAF 对齐与合成器调度间隙**。
  - `wallToSettled`（口径 B）：`t0` 同 `row.t`；终点需同时满足：① 业务断言 `assertState`（`#screen-deck` 可见且布局宽高 >0、`#deck-slots` 子节点 ≥8；`#screen-battle` 可见且布局宽高 >0、`#hand` 子节点 ≥4；`#screen-title`/`#pause-modal` 可见）为真；② 连续 **≥4 个 rAF tick** 无新增 layout（`app.stats.layouts` 增量为 0 且本帧 `lastFrame.layoutMs===0`）且 `runBuilds===0`（无新增 run/纹理重烘），且已观测到 ≥6 个绘制行；③ 在终点调用一次 `app.gl.finish()` 确认 GPU 提交完成后记录 `performance.now() - t0`（同时单独给出未调 `gl.finish` 的 `wallToSettledBeforeGlFinish`）。目标屏参考盒与终点盒差 `boxDeltaMax` 亦逐样本记录。注意对战界面 Three 场景本身有动态渲染，本门按任务指定的「目标屏可见 + 连续 4 帧无新增 layout/runBuild」稳定判据测量并同时披露 `postSettleHoldMs=120ms` 保留下限。
- **互斥五元组与裸跑下 K/Lp 的诚实说明【代码实证】**：
  - 逐帧严格互斥四项为 `layoutMs + C(collectMs) + D(paintMs-collectMs) + 余量(frameMs-paintMs-layoutMs) = frameMs`（`layoutMs` 本身含 K）。
  - 基线 `c8b2f04` 的 `lastFrame`（`src/page/boot.js:2041-2052`）**不含 `kernelMs` 字段**；`kernelMs` 仅在 `__typoraLayoutTrace` 真值分支（`src/layout/rust-backend.js:1910-1911,2033-2042` 的 `pushTrace`）写入。若在裸跑下开启 trace 取 K 就违反了「裸跑不开 trace」硬纪律。因此：
    - **裸跑主判定表**报告互斥四项 `layoutMs / C / D / 余量`（其中 `layoutMs` 是未扣 K 的布局总耗时，不冒称 `Lp`），并同时报 `drawMs`（D 的子集，不可再加）；
    - 另附 **插桩诊断轮**（明确标「插桩诊断」）的 `Lp=layoutMs-kernelMs`、`K=kernelMs`、`C`、`D`、余量与 `wasmMs`（K 的子集，不加），用于观察 K 量级与 #254 后结构占比，绝不把插桩 K 直接减进裸跑 `frameMs` 冒充裸跑 `Lp`。
- **样本剔除规则（事先声明，绝不按好坏挑样本）**：仅当 `assertOk!==true`、`targetVisibleEnd!==true`、`peak.frameMs` 非有限或 `loadPct>=60%` 时按规则剔除并全部列入 `excludedSamples` 留档；不按 `frameMs` 快慢剔除。

## 4. 四块实测结果（主判定：不开 trace 裸跑）

裸跑样本概况：输入 96 条，保留 96 条，按事先规则剔除 0 条。

### 4.1 峰值帧与互斥分解（median / p95 / min / max / n，ms）

| 指标 | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 frameMs | 55.75 / 70.35 / 52.80 / 70.50 (n=16) | 41.25 / 43.33 / 39.00 / 44.90 (n=16) | 20.50 / 24.00 / 17.70 / 26.00 (n=32) | 22.85 / 24.14 / 22.00 / 26.70 (n=32) |
| layoutMs（未扣 K，含 K） | 1.30 / 1.52 / 1.00 / 1.60 (n=16) | 15.95 / 17.25 / 15.30 / 18.00 (n=16) | 0.90 / 1.10 / 0.60 / 1.20 (n=32) | 13.60 / 14.09 / 12.90 / 14.60 (n=32) |
| C = collectMs | 32.20 / 39.92 / 29.00 / 43.60 (n=16) | 12.75 / 13.68 / 12.20 / 14.50 (n=16) | 11.50 / 14.14 / 10.10 / 15.40 (n=32) | 4.20 / 4.50 / 3.90 / 4.60 (n=32) |
| D = paintMs - collectMs | 21.80 / 27.20 / 20.40 / 30.20 (n=16) | 12.00 / 13.53 / 11.40 / 14.20 (n=16) | 7.40 / 10.19 / 6.50 / 10.70 (n=32) | 4.95 / 6.00 / 4.60 / 7.40 (n=32) |
| 余量 frameMs - layoutMs - paintMs | 0.40 / 0.50 / 0.30 / 0.50 (n=16) | 0.20 / 0.50 / 0.10 / 1.10 (n=16) | 0.30 / 0.30 / 0.20 / 0.40 (n=32) | 0.10 / 0.10 / 0.00 / 0.20 (n=32) |
| drawMs（D 内子项，不加） | 21.80 / 27.15 / 20.40 / 30.00 (n=16) | 12.00 / 13.50 / 11.40 / 14.10 (n=16) | 7.40 / 10.14 / 6.50 / 10.70 (n=32) | 4.90 / 5.89 / 4.60 / 7.20 (n=32) |
| paintMs（C+D 父项，不加） | 53.80 / 68.60 / 51.10 / 68.90 (n=16) | 24.65 / 27.13 / 23.60 / 27.80 (n=16) | 19.40 / 22.80 / 16.80 / 24.70 (n=32) | 9.20 / 10.28 / 8.80 / 12.00 (n=32) |
| diagBackdropMs | 0.20 / 0.30 / 0.10 / 0.30 (n=16) | 0.10 / 0.23 / 0.00 / 0.30 (n=16) | 0.10 / 0.20 / 0.00 / 0.20 (n=32) | 0.10 / 0.20 / 0.00 / 0.30 (n=32) |
| diagBackdropN（实时 backdrop 数） | 2 / 2 / 2 / 2 (n=16) | 2 / 2 / 2 / 2 (n=16) | 2 / 2 / 2 / 2 (n=32) | 2 / 2 / 2 / 2 (n=32) |
| gpuMs | 4.92 / 11.73 / 4.19 / 22.70 (n=16) | 2.84 / 11.73 / 1.79 / 22.70 (n=16) | 4.50 / 5.81 / 2.05 / 8.70 (n=32) | 2.10 / 4.24 / 1.76 / 4.31 (n=32) |

- **layoutMs vs Lp 口径**：裸跑未开 `__typoraLayoutTrace` 时 `lastFrame` 无 `kernelMs`，`blocks[b].layoutMs`（与 `blocks[b].exclusive.layoutMs` / `LpUpperBoundEqualsLayoutMs` 同值）是**未扣 K 的布局总耗时（含 K）**，不能冒称 `Lp`；精确 `Lp = layoutMs - kernelMs` 仅在 §6 插桩诊断轮给出，不与裸跑混算。

### 4.2 双口径时延：syncMs、pointerUpSyncMs、row.t、wallToSettled（median / p50 / p95 / min / max / mean / n，ms）

#### `syncMs`

| 场景 | median | p50 | p95 | min | max | mean | n |
|---|---:|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 9.95 | 9.95 | 11.53 | 9.20 | 11.60 | 10.10 | 16 |
| 冷首切对战（卡组→对战） | 8.65 | 8.65 | 9.95 | 7.80 | 10.10 | 8.85 | 16 |
| 稳态回切卡组（标题→卡组） | 6.40 | 6.40 | 7.20 | 5.10 | 7.50 | 6.22 | 32 |
| 稳态切对战（卡组→对战） | 5.20 | 5.20 | 5.95 | 4.60 | 6.20 | 5.25 | 32 |

#### `pointerUpSyncMs`

| 场景 | median | p50 | p95 | min | max | mean | n |
|---|---:|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 126.50 | 126.50 | 131.53 | 117.10 | 132.50 | 126.09 | 16 |
| 冷首切对战（卡组→对战） | 73.05 | 73.05 | 76.70 | 68.90 | 77.60 | 73.21 | 16 |
| 稳态回切卡组（标题→卡组） | 67.65 | 67.65 | 71.03 | 62.10 | 75.60 | 67.24 | 32 |
| 稳态切对战（卡组→对战） | 42.35 | 42.35 | 45.47 | 40.00 | 49.10 | 42.61 | 32 |

#### `row.t（rowT）`

| 场景 | median | p50 | p95 | min | max | mean | n |
|---|---:|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 186.55 | 186.55 | 197.57 | 180.40 | 202.30 | 188.02 | 16 |
| 冷首切对战（卡组→对战） | 126.65 | 126.65 | 130.82 | 118.40 | 134.50 | 126.39 | 16 |
| 稳态回切卡组（标题→卡组） | 94.15 | 94.15 | 100.14 | 84.30 | 108.60 | 93.65 | 32 |
| 稳态切对战（卡组→对战） | 74.10 | 74.10 | 78.29 | 70.90 | 84.50 | 74.41 | 32 |

#### `wallToSettled`

| 场景 | median | p50 | p95 | min | max | mean | n |
|---|---:|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 287.40 | 287.40 | 302.20 | 280.40 | 304.60 | 288.42 | 16 |
| 冷首切对战（卡组→对战） | 200.75 | 200.75 | 215.00 | 191.10 | 218.00 | 202.41 | 16 |
| 稳态回切卡组（标题→卡组） | 171.60 | 171.60 | 185.03 | 155.70 | 190.00 | 171.48 | 32 |
| 稳态切对战（卡组→对战） | 154.90 | 154.90 | 156.99 | 143.00 | 158.50 | 153.71 | 32 |

补充：`syncMs`（同步 click dispatch 耗时）与 `row.t` 之和中点近似对照——每块逐样本计算 `gapMs = row.t - frameMs - syncMs` 的中位数见下表（仅作结构参考，中位数不可精确相加）：

| 指标 | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| `median(t - frameMs - syncMs)`（ms） | 120.6 | 75.95 | 67.25 | 46.2 |

## 5. 与历史 `eb90fb9` 账本（97.5 / 48.6 / 72.0 / 34.2 ms）对比

> 历史来源：`eb90fb9` 干净窗（`windowValid=true`，390×844，DPR=1，`#254` 合入之前；冷 n=15、稳 n=30），触发方式为页内 `btn.dispatchEvent({type:"click"})`，不含真实鼠标 CDP 链路。本次为 `c8b2f04`（含 #254 及后续至 #284 的全部变更）、触发方式为真实鼠标 `page.mouse.click`。**跨窗口、跨触发方式的非配对比较只作趋势对照，不作单变量归因**，且#254 只是 `c8b2f04` 相对 `eb90fb9` 之间的一部分提交（不可把全部差值都归给 #254）。

| 指标（中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 历史 eb90fb9 峰值 frameMs | 97.5 | 48.6 | 72 | 34.2 |
| 本次 c8b2f04 裸跑 frameMs | 55.75 | 41.25 | 20.5 | 22.85 |
| 差值（本次 - eb90fb9）ms | -41.75 | -7.35 | -51.5 | -11.35 |
| 相对变化 % | -42.82 | -15.12 | -71.53 | -33.19 |
| 比值（本次 / eb90fb9） | 0.572 | 0.849 | 0.285 | 0.668 |
| 历史 syncMs | 10.9 | 9.3 | 6 | 5.7 |
| 本次裸跑 syncMs | 9.95 | 8.65 | 6.4 | 5.2 |
| 历史 row.t | 115.7 | 72.7 | 86.95 | 53.35 |
| 本次裸跑 row.t | 186.55 | 126.65 | 94.15 | 74.1 |
| 本次裸跑 wallToSettled | 287.4 | 200.75 | 171.6 | 154.9 |

四块几何平均比值（hostFactor 参考，跨窗非配对）：`0.5512`。

### 5.1 #254 后变化与插桩 Lp-K-C-D 对照（解读）

1. **峰值 `frameMs` 变化**：见上表逐项差值与百分比。`eb90fb9` 账本记录于 #254 合入之前；此后主线包含 #254 backdrop 逐元素模糊链修复以及多笔提交直到 `c8b2f04`（#284）。
2. **实时 backdrop 数与 `backdropMs`**：本次实测 `diagBackdropN` 与 `diagBackdropMs` 中位数见 §4.1。若 `diagBackdropN` 在卡组/对战界面非 0 且 `drawMs`/`D` 上升，与 #254 改为按元素各自模糊链（绕过共享整屏 blur 缓存）的机制方向一致；但严格归因 #254 需在 `c8b2f04` 上单独做 #254 开关/回退配对 A/B，本任务为单基线基线重测，不做超范围因果断言【估算/推断】。
3. **触发方式差异**：历史 `eb90fb9` 用页内 `dispatchEvent`（click 同步派发后立即进下一 rAF），本次用真实鼠标 `page.mouse.click`，包含 CDP 输入事件投递、浏览器 hit-test/`pointerup` 派发与合成器调度排队，因此 `row.t`（点击→观测到峰值帧）相对历史 `row.t` 的增量主要包含这部分外部调度间隙，而 `frameMs` 与 `syncMs` 更接近引擎内部工作本身。

## 6. 附：插桩诊断轮（开启 `__typoraLayoutTrace=[]`，明确标注「插桩诊断」，不与裸跑混算）

插桩诊断（__typoraLayoutTrace=[] 开启，走 kernelDetail 分支，含 prepMs/kernelMs/wasmMs/applyMs）：仅作结构与 Lp-K-C-D 参考，绝不与裸跑 frameMs 混算，也不作为口径 A 裁决数字。

| 指标（插桩诊断，ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 插桩峰值 frameMs | 55.05 / 56.35 / 53.60 / 56.50 (n=2) | 43.90 / 45.07 / 42.60 / 45.20 (n=2) | 23.60 / 23.78 / 23.40 / 23.80 (n=2) | 23.60 / 23.69 / 23.50 / 23.70 (n=2) |
| Lp = layoutMs - kernelMs（插桩） | -11.10 / -11.01 / -11.20 / -11.00 (n=2) | -15.30 / -15.12 / -15.50 / -15.10 (n=2) | -17.55 / -17.50 / -17.60 / -17.50 (n=2) | -10.80 / -10.62 / -11.00 / -10.60 (n=2) |
| K = kernelMs（插桩） | 12.85 / 13.16 / 12.50 / 13.20 (n=2) | 32.85 / 33.52 / 32.10 / 33.60 (n=2) | 18.45 / 18.50 / 18.40 / 18.50 (n=2) | 24.80 / 25.07 / 24.50 / 25.10 (n=2) |
| 　其中 wasmMs（K 子集，不加） | 5.60 / 5.78 / 5.40 / 5.80 (n=2) | 9.95 / 10.27 / 9.60 / 10.30 (n=2) | 6.20 / 6.29 / 6.10 / 6.30 (n=2) | 8.15 / 8.20 / 8.10 / 8.20 (n=2) |
| C = collectMs（插桩） | 30.45 / 30.86 / 30.00 / 30.90 (n=2) | 13.25 / 13.74 / 12.70 / 13.80 (n=2) | 14.45 / 14.59 / 14.30 / 14.60 (n=2) | 4.05 / 4.09 / 4.00 / 4.10 (n=2) |
| D = paintMs - collectMs（插桩） | 22.40 / 22.76 / 22.00 / 22.80 (n=2) | 12.90 / 13.08 / 12.70 / 13.10 (n=2) | 7.95 / 8.00 / 7.90 / 8.00 (n=2) | 5.45 / 5.50 / 5.40 / 5.50 (n=2) |
| 余量（插桩） | 0.45 / 0.58 / 0.30 / 0.60 (n=2) | 0.20 / 0.20 / 0.20 / 0.20 (n=2) | 0.30 / 0.30 / 0.30 / 0.30 (n=2) | 0.10 / 0.10 / 0.10 / 0.10 (n=2) |
| syncMs（插桩） | 10.30 / 10.39 / 10.20 / 10.40 (n=2) | 8.30 / 8.39 / 8.20 / 8.40 (n=2) | 6.50 / 6.77 / 6.20 / 6.80 (n=2) | 5.75 / 6.07 / 5.40 / 6.10 (n=2) |
| row.t（插桩） | 190.70 / 192.86 / 188.30 / 193.10 (n=2) | 129.65 / 131.85 / 127.20 / 132.10 (n=2) | 99.70 / 100.87 / 98.40 / 101.00 (n=2) | 76.80 / 77.34 / 76.20 / 77.40 (n=2) |
| wallToSettled（插桩） | 290.20 / 292.90 / 287.20 / 293.20 (n=2) | 213.10 / 213.46 / 212.70 / 213.50 (n=2) | 179.55 / 184.81 / 173.70 / 185.40 (n=2) | 155.05 / 156.81 / 153.10 / 157.00 (n=2) |

插桩诊断样本数：每块 `2 / 2 / 2 / 2`。
## 7. 可复现命令与产物

- 正式干净窗 wrapper：
  ```bash
  node audit/tools/bench-baseline/wrapper.mjs --run-tag attempt-5 --work-dir <workDir> --result-out <resultJson> --outer-meta-out <outerMetaJson>
  ```
- 纯 Node 单测：`cd audit && npm test`（纯 Node，不启动浏览器、不建真锁）。
- 完整原始 JSON（含逐样本记录 `bare.records` 与插桩诊断 `traceDiagnostic.records`）：`audit/reports/baseline/c8b2f04-four-blocks.json`。
- 运行后锁定目录复核：HEAD 匹配=`true`、git 干净=`true`、wasm sha 匹配=`true`。
