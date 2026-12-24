# M0b 锁定基线 `c8b2f04` 四块切屏干净窗重测报告（收卷：两次正式窗 `windowValid=false`）

- **最终判定**：**无效窗仅参考（`windowValid=false`）**。两次正式持锁窗（`formal-attempt-1`、`formal-attempt-2`）`windowValid` 均为 `false`；按任务约定连续两次 `windowValid=false` 后**停止重跑、未放宽任何 docs/06 §4.3 硬门**，下列所有性能数字**仅作非正式达标窗参考值，不作为 M0b 硬门通过证据**。
- **锁定基线**：typora `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（`c8b2f04`，含 #254 backdrop 边缘修复）；游戏 `clash-royale` commit `e75e363eb4ff01a8574707dbf6c0f57016a02f76`。
- **环境与视口**：`390×844`、DPR=`1`、headless Chrome 159（`C:/Program Files/Google/Chrome/Application/chrome.exe`），WebGL renderer `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11)`；AMD Ryzen 7 5800H（16 逻辑核），Windows 电源计划为「平衡」（`381b4222-f694-41f0-9685-ff5bb260df2e`，基准频率 3201MHz），Node `v24.15.0`。
- **种子与触发**：seed `1592594996`（`audit/docs/06` §2.1 默认 seed，LCG 1664525/1013904223）；真实鼠标 `page.mouse.click` 点击目标按钮中心坐标。
- **生成时间**：2026-12-24T12:05:48.411Z。

## 1. 两次正式窗 `outerMeta` 关键字段与 `windowValid` 判定

| 字段 | Attempt-1（`formal-attempt-1`） | Attempt-2（`formal-attempt-2`） | docs/06 §4.3 要求 |
|---|---:|---:|---|
| `windowValid` | `false` | `false` | true |
| `windowValidFailedChecks` | `probesPass, postWindowProbeWithin25Pct, postDriftWithinThreshold, allLoadsOk` | `probesPass, postWindowProbeWithin25Pct, postDriftWithinThreshold` | 空数组 |
| `drainTimedOut` | `false` | `false` | false |
| `waitForQuietSec` | `5.805` | `5.769` | epoch 差值 |
| `slotsBeforeLock / preSlotsBeforeLock` | `0 / 0` | `0 / 0` | 0 / 0 |
| `postSlotsBeforeRelease` | `0` | `0` | 0 |
| `preChromeCount` | `0` | `0` | 0 |
| `postChromeCount` | `0` | `0` | 0 |
| `foreignChromeMax` | `0` | `0` | 0 |
| `lockCreatedByWrapper` | `true` | `true` | true |
| `lockHeldThroughout` | `true` | `true` | true |
| `lockMissingDuringRunCount / outerLockMissingCount` | `0 / 0` | `0 / 0` | 0 / 0 |
| `lockReleased` | `true` | `true` | true（rename 释放） |
| `lockExistsAfterRelease` | `false` | `false` | false |
| `释放后锁文件名` | `chrome.lock.released-1798111584716` | `chrome.lock.released-1798113671815` | chrome.lock.released-<ts> |
| `scriptExitCode（外层实测）` | `0` | `0` | 0 |
| `pageErrorsTotal` | `0` | `0` | 0 |
| `contextsOpenAtEnd / openContextsAfterClose` | `0 / 0` | `0 / 0` | 0 / 0 |
| `contextLeakMax` | `0` | `0` | 0 |
| `functionalPass（功能断言与样本数）` | `true` | `true` | true |
| `maxLoadPctObserved / allLoadsOk` | `74.64% / false` | `34.77% / true` | <60% / true |
| `probesPass` | `false` | `false` | true |
| `inLockPostOverPreRatio（锁内 post/pre）` | `1.2552` | `1.2174` | ∈ [0.75, 1.25] |
| `outerPostOverPreCpuRatio（锁外纯 CPU post/pre）` | `0.9636` | `1.3069` | ∈ [0.75, 1.25] |
| `postDriftRatio（保守取偏离 1 大者）` | `1.2552` | `1.3069` | ∈ [0.75, 1.25] |

### 1.1 `windowValidChecks` 逐项布尔明细

| 检查项 | Attempt-1 | Attempt-2 |
|---|---|---|
| `drainTimedOutFalse` | true | true |
| `slotsBeforeLockZero` | true | true |
| `preSlotsBeforeLockZero` | true | true |
| `preChromeCountZero` | true | true |
| `postChromeCountZero` | true | true |
| `lockCreatedByWrapper` | true | true |
| `lockHeldThroughout` | true | true |
| `lockMissingDuringRunCountZero` | true | true |
| `lockReleased` | true | true |
| `lockExistsAfterReleaseFalse` | true | true |
| `postSlotsBeforeReleaseZero` | true | true |
| `contextsClosedCleanly` | true | true |
| `foreignChromeMaxZero` | true | true |
| `foreignAccountingConsistent` | true | true |
| `scriptExitCodeZero` | true | true |
| `pageErrorsTotalZero` | true | true |
| `functionalPass` | true | true |
| `probesPass` | false | false |
| `preWindowProbeWithin25Pct` | true | true |
| `postWindowProbeWithin25Pct` | false | false |
| `preLockProbeWithinThreshold` | true | true |
| `postDriftWithinThreshold` | false | false |
| `allLoadsOk` | false | true |
| `sampleCountsMeetMinimum` | true | true |

### 1.2 pre/post 探针比值明细

- **formal-attempt-1**：
  - 锁外 pre-lock 探针（6 指标比值）：`{"timer9MedUs":1.1846,"elixir3MedUs":1.1794,"idle16TotalUs":1.189,"deckUs":1.2079,"battleUs":1.2279,"aggregate18Us":1.2005}`，`maxDeviationPct=22.8%`（锁外预检阈值对齐 ±25%，披露见 §5）。
  - 锁内 preWindow（6 指标比值）：`{"timer9MedUs":1.1731,"elixir3MedUs":1.1639,"idle16TotalUs":1.1743,"deckUs":1.1771,"battleUs":1.1862,"aggregate18Us":1.1762}`，`maxDeviationPct=18.6%`，`aggregate18Us=18505.5`（pass=true）。
  - 锁内 postWindow（单次、事先冻结不重跑）：`{"timer9MedUs":1.5057,"elixir3MedUs":1.4564,"idle16TotalUs":1.4936,"deckUs":1.4519,"battleUs":1.494,"aggregate18Us":1.4763}`，`maxDeviationPct=50.6%`，`aggregate18Us=23227.5`（pass=false）。
  - 锁外纯 Node CPU 固定循环探针：pre=`82.453ms`，post=`79.451ms`，post/pre=`0.9636`。
- **formal-attempt-2**：
  - 锁外 pre-lock 探针（6 指标比值）：`{"timer9MedUs":1.1936,"elixir3MedUs":1.1921,"idle16TotalUs":1.1974,"deckUs":1.2033,"battleUs":1.2176,"aggregate18Us":1.2015}`，`maxDeviationPct=21.8%`（锁外预检阈值对齐 ±25%，披露见 §5）。
  - 锁内 preWindow（6 指标比值）：`{"timer9MedUs":1.1993,"elixir3MedUs":1.1965,"idle16TotalUs":1.1982,"deckUs":1.193,"battleUs":1.2389,"aggregate18Us":1.2003}`，`maxDeviationPct=23.9%`，`aggregate18Us=18885.6`（pass=true）。
  - 锁内 postWindow（单次、事先冻结不重跑）：`{"timer9MedUs":1.463,"elixir3MedUs":1.5124,"idle16TotalUs":1.4591,"deckUs":1.4624,"battleUs":1.4731,"aggregate18Us":1.4613}`，`maxDeviationPct=51.2%`，`aggregate18Us=22990.7`（pass=false）。
  - 锁外纯 Node CPU 固定循环探针：pre=`74.654ms`，post=`97.566ms`，post/pre=`1.3069`。

## 2. 四块切屏参考读数（非正式达标窗参考值，不作为 M0b 硬门通过证据）

### 2.1 Attempt-2 四块读数（`foreignChromeMax=0`、负载门全过、0 样本剔除、功能断言 100% 通过；仅探针/漂移门未过）

#### 全量功能有效样本（Attempt-2）

- **峰值 `frameMs`（median / p50 / p95 / min / max，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 76.85 | 76.85 | 108.28 | 66.50 | 140.30 | 16 |
| 冷首切对战（卡组→对战） | 54.50 | 54.50 | 78.65 | 48.90 | 110.60 | 16 |
| 稳态回切卡组（标题→卡组） | 29.65 | 29.65 | 36.65 | 24.30 | 38.20 | 32 |
| 稳态切对战（卡组→对战） | 31.25 | 31.25 | 37.83 | 28.40 | 44.90 | 32 |

- **`layoutMs`（未扣 K，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 1.70 | 1.70 | 2.98 | 1.40 | 3.20 | 16 |
| 冷首切对战（卡组→对战） | 21.15 | 21.15 | 30.85 | 18.60 | 39.40 | 16 |
| 稳态回切卡组（标题→卡组） | 1.30 | 1.30 | 2.10 | 0.90 | 2.30 | 32 |
| 稳态切对战（卡组→对战） | 18.15 | 18.15 | 22.38 | 16.80 | 24.60 | 32 |

- **`collectMs`（ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 42.40 | 42.40 | 55.15 | 36.50 | 78.10 | 16 |
| 冷首切对战（卡组→对战） | 16.90 | 16.90 | 27.80 | 15.40 | 38.90 | 16 |
| 稳态回切卡组（标题→卡组） | 15.90 | 15.90 | 18.89 | 13.20 | 20.20 | 32 |
| 稳态切对战（卡组→对战） | 5.55 | 5.55 | 6.64 | 4.90 | 9.60 | 32 |

- **`drawMs`（ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 31.95 | 31.95 | 50.70 | 26.20 | 58.20 | 16 |
| 冷首切对战（卡组→对战） | 16.60 | 16.60 | 25.52 | 14.40 | 31.90 | 16 |
| 稳态回切卡组（标题→卡组） | 11.10 | 11.10 | 15.89 | 8.80 | 17.40 | 32 |
| 稳态切对战（卡组→对战） | 7.05 | 7.05 | 9.62 | 6.10 | 10.40 | 32 |

- **`syncMs`（按钮 click dispatch 同步耗时，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 13.45 | 13.45 | 18.50 | 11.70 | 23.00 | 16 |
| 冷首切对战（卡组→对战） | 11.45 | 11.45 | 16.07 | 10.00 | 20.80 | 16 |
| 稳态回切卡组（标题→卡组） | 9.30 | 9.30 | 12.72 | 6.50 | 26.30 | 32 |
| 稳态切对战（卡组→对战） | 7.30 | 7.30 | 11.19 | 5.60 | 12.80 | 32 |

- **`pointerUpSyncMs`（整个宿主 pointerup 同步耗时，含 click 后 refreshHover→flushLayout，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 169.25 | 169.25 | 200.38 | 154.10 | 216.20 | 16 |
| 冷首切对战（卡组→对战） | 99.45 | 99.45 | 134.60 | 87.30 | 203.00 | 16 |
| 稳态回切卡组（标题→卡组） | 92.70 | 92.70 | 112.89 | 82.00 | 131.40 | 32 |
| 稳态切对战（卡组→对战） | 59.45 | 59.45 | 72.00 | 52.50 | 93.40 | 32 |

- **`row.t`（点击→观测到峰值帧墙钟，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 255.00 | 255.00 | 307.52 | 235.30 | 369.70 | 16 |
| 冷首切对战（卡组→对战） | 170.80 | 170.80 | 232.97 | 152.90 | 344.50 | 16 |
| 稳态回切卡组（标题→卡组） | 130.40 | 130.40 | 155.91 | 115.30 | 175.10 | 32 |
| 稳态切对战（卡组→对战） | 101.85 | 101.85 | 125.38 | 92.80 | 158.00 | 32 |

- **`wallToSettled`（点击→稳定并 gl.finish，ms）**

| 场景 | median | p50 | p95 | min | max | n |
|---|---:|---:|---:|---:|---:|---:|
| 冷首切卡组（标题→卡组） | 360.30 | 360.30 | 408.90 | 327.30 | 490.50 | 16 |
| 冷首切对战（卡组→对战） | 248.05 | 248.05 | 326.45 | 233.20 | 465.50 | 16 |
| 稳态回切卡组（标题→卡组） | 233.50 | 233.50 | 272.93 | 188.60 | 305.50 | 32 |
| 稳态切对战（卡组→对战） | 176.20 | 176.20 | 209.12 | 168.20 | 229.80 | 32 |

#### 仅负载检查通过子集（`loadPct < 60%` 且功能断言通过）

- Attempt-1：全量功能样本 96，负载通过子集 94（剔除 2 个 `loadPct=74.64%` 样本，且使稳态/负载门 `allLoadsOk` 因观测到 maxLoad=74.64% 判 false）；各块负载通过子集 `n` 与 `frameMs` 中位（p95）：

| 块 | Attempt-1 负载通过子集 n / frameMs 中位 (p95) | Attempt-2 负载通过子集 n / frameMs 中位 (p95) |
|---|---|---|
| 冷首切卡组（标题→卡组） | n=15，73.50（89.41）ms | n=16，76.85（108.28）ms |
| 冷首切对战（卡组→对战） | n=15，57.60（84.38）ms | n=16，54.50（78.65）ms |
| 稳态回切卡组（标题→卡组） | n=32，31.90（60.45）ms | n=32，29.65（36.65）ms |
| 稳态切对战（卡组→对战） | n=32，32.55（62.83）ms | n=32，31.25（37.83）ms |

### 2.2 Attempt-1 全量功能样本核心指标中位（含被 M35 外部 Chrome 干扰时段样本，仅作对照）

| 指标（ms，中位数） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 frameMs | 72.60 | 57.45 | 31.90 | 32.55 |
| layoutMs（裸跑未扣 K） | 1.60 | 22.10 | 1.35 | 18.95 |
| C = collectMs | 39.40 | 17.45 | 16.65 | 5.80 |
| D = paintMs - collectMs | 30.75 | 17.15 | 12.85 | 7.60 |
| 余量 remainderMs | 0.50 | 0.20 | 0.40 | 0.10 |
| drawMs（D 子集） | 30.65 | 17.15 | 12.75 | 7.55 |
| syncMs（click dispatch） | 12.75 | 11.75 | 9.70 | 7.75 |
| pointerUpSyncMs（整个 pointerup 同步） | 164.40 | 100.40 | 97.30 | 60.65 |
| row.t | 246.35 | 174.45 | 136.00 | 103.40 |
| wallToSettled | 341.75 | 253.25 | 248.25 | 175.55 |

## 3. 与历史 `eb90fb9` 账本（97.5 / 48.6 / 72.0 / 34.2 ms）对比（趋势参考）

| 口径（中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 历史 `eb90fb9`（`windowValid=true`，早于 #254，页内 dispatchEvent） | 97.5 | 48.6 | 72.0 | 34.2 |
| 本次 Attempt-2 裸跑 `frameMs`（**无效窗仅参考**） | 76.85 | 54.50 | 29.65 | 31.25 |
| 差值（Attempt-2 - eb90fb9） | -20.65 | 5.90 | -42.35 | -2.95 |
| 相对变化 % | -21.18 | 12.14 | -58.82 | -8.63 |
| 本次 Attempt-2 `row.t` | 255.00 | 170.80 | 130.40 | 101.85 |
| 本次 Attempt-2 `wallToSettled` | 360.30 | 248.05 | 233.50 | 176.20 |

## 4. 真实鼠标下裸跑 `layoutMs` 与 `pointerUpSyncMs` 的现象及边界（区分实测事实与未分离归因）

1. 历史 `eb90fb9` 报告使用页内 `btn.dispatchEvent({type:"click"})`（见历史脚本 `phase1-ab-page-hooks.mjs:242`），不经过真实鼠标的 `pointerdown/pointerup` 输入链路；其历史 `syncMs` 中位为 10.9 / 9.3 / 6.0 / 5.7ms（对应 click `dispatchEvent` 同步段）。
2. 【代码实证·源码路径】本任务按要求用真实鼠标 `page.mouse.click`：宿主 `pointerup` 处理（`compat/src/ui/events.js:494-521`）在 `:498-503` 派发 `pointerup`、满足条件时在 `:506` 派发 `click`，随后在 `:517` 调用 `refreshHover(hit, reuseHit)`；当 `mutationEpoch` 变化或存在 `layoutPending` 时 `reuseHit=false`，会走到 `events.js:340` 的 `flushLayout()`（同步布局宿主注册于 `src/page/boot.js:1866` `compat.setLayoutHost(() => runPendingLayout(false))`）。因此**代码上存在 click 之后、pointerup 返回之前同步调用 `flushLayout` 的路径**。
3. 【实测观察与未定论部分】实测事实是：Attempt-2 的 `pointerUpSyncMs`（宿主整个 `pointerup` 同步处理耗时）中位为 169.25 / 99.45 / 92.70 / 59.45ms，明显大于按钮 `click` 派发 `syncMs`（13.45 / 11.45 / 9.30 / 7.30ms）；而卡组块 rAF 峰值行 `layoutMs` 中位仅 **1.30–1.70ms**（非 0），说明按 `src/page/boot.js:1998-2005,2041` 的计时定义，峰值行所在的 rAF 帧内确实发生了一次 `layoutDirty` 布局（且 `boot.js:2004` 的 `layouts` 计数器只在此分支自增）。同时，`pointerUpSyncMs` 计时区间整体落在 `t0`（click 派发前）之后、`row.t` 终点（rAF 观测到峰值帧）之前，因此 pointerup 同步段耗时必然计入 `row.t` 与 `wallToSettled`，但不计入峰值行 `frameMs`。**未定论**：具体有多少布局工作（及多少毫秒）落在同步 `pointerup` 的 `flushLayout` 内、多少落在 rAF 峰值行内，本次不作归因定论——已落盘报告未聚合逐样本 `lastFrame.syncLayoutMs` / `layoutWho` 分布；并且按 `src/page/boot.js:2048` `lastFrame.syncLayoutMs = !layoutStart && lastSyncLayout ? lastSyncLayout.ms : 0` 的定义，凡是 `layoutMs>0`（`layoutStart` 非 0）的 rAF 行其 `syncLayoutMs` 恒为 `0`，需要用不依赖该字段的独立计时才能精确分离两段占比。
4. 互斥分解诚实说明：裸跑不开 `__typoraLayoutTrace` 时 `lastFrame` 无 `kernelMs`（`src/page/boot.js:2041-2052`），`kernelMs` 只在 trace 分支写出（`src/layout/rust-backend.js:1910-1911,2033-2042`）。所以裸跑报告互斥四项 `layoutMs + C(collectMs) + D(paintMs-collectMs) + 余量(frameMs-layoutMs-paintMs) = frameMs`（其中 `layoutMs` 含 K，未把它冒称 `Lp`），`drawMs` 为 `D` 的子集不另加。

## 5. 诚实分析：Attempt-2 在 `foreignChromeMax=0`、锁全程持有时为什么 `postWindow` 仍 `maxDev=51.2%`

1. **判 `false` 的具体代码逻辑（不是口径误伤，绝不粉饰）**：
   - `probesPass=false` 的直接原因是 `postWindow.pass === false`：`runKernelStepProbe` 把固定 `wasm-41fca03.wasm` 38 帧回放的 6 个指标中位耗时与冻结文件 `throughput-baseline-405bc22.json`（2026-12-20 正常窗 45× 预锁基线）相比，要求每个比值 ∈ `[0.75, 1.25]`（`maxDeviationPct ≤ 25%`）。Attempt-2 的 `postWindow` 6 个比值全部在 **1.459–1.512**（`maxDev=51.2%`），明确超出 ±25%，故 `postWindow.pass=false` → `probesPass=false`、`postWindowProbeWithin25Pct=false`。
   - 锁内 `post/pre`（`postWindow.primaryUs / preWindow.primaryUs`）= `1.2174`，单独看在 ±25% 内；但协议硬门还要求相对冻结基线的 `postWindow` 本身在 ±25% 内。同时 `outerPostDriftRatio`（释放锁后用纯 Node 整数固定循环测的 post/pre，与 Chrome 和 `kernel_step` 基线文件无关）为 **1.3069（慢 30.7%）**，独立触发 `postDriftWithinThreshold=false`。
2. **物理原因判定（有证据支持）**：
   - **非外来 Chrome/进程抢占**：`foreignChromeMax=0`（每次健康检查用 Win32_Process 父子树排除本浏览器进程闭包）、`lockHeldThroughout=true`、`pageErrorsTotal=0`、`maxLoadPctObserved=34.77%`（且最大值出现在开页前采样，非持续满载）、`allLoadsOk=true`。排除 Attempt-1 那种外来负载抬升时段（Attempt-1 外部负载来源见下段 P2-2 时间线更正说明，未完全定因）。

> **Attempt-1 时间线更正与干扰来源说明**：Attempt-1 第 7 对附近观测到开页前 2s 负载采样 >30（`maxLoadPctObserved=74.64%`，2 个冷样本按 `loadPct>=60%` 规则剔除）以及 `postWindow` 6 指标一致变慢 ~48%（`maxDev=50.6%`）。早前转述的「M35 `run-mountir` 干扰区间 19:26:27–19:30」取自其槽位文件 `acquiredAt`（19:26:27.626），而 Attempt-1 的 `postWindow` 运行于本地 **19:26:09.801–19:26:24.715**、`chrome.lock` 于 **19:26:24.716** 释放、`outerPostCpu` 于 19:26:24.717 开始并在 **19:26:25.198** 全部结束——「19:26:27–19:30」整段晚于 Attempt-1 结束，**不作为第 7 对或 `postWindow` 的干扰窗证据**。据 Chief 调度记录，M35 的 `run-mountir.mjs` 进程本身启动于 **19:22:56** 并先等待槽位锁 210s，其在等待期及 19:26:24 之前的具体子进程活动、与当时系统其他负载是否构成对第 7 对及 `postWindow` 的干扰，无法从现有落盘文件（入库 JSON 未含逐样本 `loadSamples` 与逐次 `foreignChecks` 明细）确证，如实记为**外部负载来源未完全定因**。
   - **锁外预检阈值口径不是根因**：锁外 `preLock` 我们预检阈值取 25%（本次 21.8% 通过建锁），这只决定「能否开始正式窗」，不影响 `postWindow` 的判定；把 preLock 降到 20% 只会更早拒绝建锁，不会把 Attempt-2 的 `postWindow=51.2%` 变成通过。
   - **基线 `preWindow` 已在高位（紧贴 1.25 上限）**：Attempt-2 `preWindow` 6 指标比值为 `1.193–1.2389`（`aggregate18Us=1.2003`，已比冻结基线慢 20%）。本机电源计划为「平衡」（非高性能），Ryzen 7 5800H 基准频率 3.2GHz、空闲/短时睿频更高：探针基线采集时的睿频水位与正式窗开跑前水位存在约 20% 频率差。
   - **7.5 分钟持续重载后的热节流 / 共享功耗预算回落**：锁内连续执行 32 次全新 context 加载 3D 场景（Three + WebGL2 + AMD 核显 D3D11）+ 4 块测量 + 2 轮 trace 诊断，持续约 7.5 分钟。笔记本 CPU 与核显共享封装功耗/温度预算，长时 GPU+CPU 混合负载后 CPU 单核睿频回落，单线程突发 `kernel_step` 回放对频率极敏感（6 个指标同步变慢 ~46%，呈整体频率缩放特征而非局部代码抖动）。
   - **独立旁证**：`postWindow` 跑完、释放 `chrome.lock` 之后，用**纯 Node 整数算术循环**（不跑 wasm、不开 Chrome、无 GPU）测得的 `outerPostCpu` 比锁前 `outerPreCpu` 也慢了 **30.7%**（1.3069）。这把原因锁定为**宿主 CPU 频率/热状态在 7.5 分钟计时窗内发生了真实漂移**，而不是探针程序自身改动、Chrome 泄漏或外来浏览器。按 docs/06 §4.3 协议「一旦超 25% 即判 `windowValid=false`，不得跑完看数据不好临时加跑探针或连跑挑绿」，本报告如实保留 `windowValid=false`，不补跑 post 探针、不改分母基线、不放宽阈值。

## 6. 插桩诊断轮（明确标注「插桩诊断」，不与裸跑混算）

- **formal-attempt-1 插桩诊断**（开启 `__typoraLayoutTrace=[]`，n=2/块，同样来自无效窗）：

| 指标（插桩诊断中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 frameMs（插桩） | 121.35 | 69.10 | 30.60 | 36.55 |
| layoutMs（插桩峰值行） | 2.65 | 26.85 | 1.25 | 21.55 |
| peakTraceSum.kernelMs（归并值） | 28.00 | 51.55 | 24.40 | 37.70 |
| peakTraceSum.prepMs（归并值） | 103.35 | 43.05 | 50.10 | 36.25 |
| C = collectMs | 70.15 | 20.45 | 17.55 | 6.30 |
| D = paintMs - collectMs | 47.55 | 21.60 | 11.45 | 8.50 |
| syncMs | 27.00 | 14.20 | 9.30 | 10.20 |
| row.t | 409.70 | 206.30 | 130.25 | 123.10 |
| wallToSettled | 527.45 | 294.45 | 241.65 | 204.95 |

- **formal-attempt-2 插桩诊断**（开启 `__typoraLayoutTrace=[]`，n=2/块，同样来自无效窗）：

| 指标（插桩诊断中位数 ms） | 冷首切卡组 | 冷首切对战 | 稳态回切卡组 | 稳态切对战 |
|---|---:|---:|---:|---:|
| 峰值 frameMs（插桩） | 79.25 | 59.20 | 30.45 | 43.95 |
| layoutMs（插桩峰值行） | 1.75 | 22.90 | 1.30 | 23.55 |
| peakTraceSum.kernelMs（归并值） | 18.65 | 44.60 | 25.00 | 39.20 |
| peakTraceSum.prepMs（归并值） | 69.60 | 36.80 | 53.70 | 38.55 |
| C = collectMs | 43.35 | 18.10 | 16.55 | 8.50 |
| D = paintMs - collectMs | 33.60 | 17.95 | 12.10 | 11.80 |
| syncMs | 14.65 | 12.40 | 10.70 | 9.10 |
| row.t | 272.65 | 178.20 | 136.55 | 134.60 |
| wallToSettled | 372.25 | 256.95 | 239.80 | 216.65 |

> **插桩 Lp 警告**：插桩诊断中若把 `peakTraceSum.kernelMs` 直接从峰值行 `layoutMs` 相减，会得到**负的 `Lp`**（例如 Attempt-2 冷卡组 `layoutMs` 中位与归并 `kernelMs` 不匹配）。原因：`drainTrace` 把两次 rAF tick 之间产生的**所有** trace（包括 click 后 pointerup 尾部同步 `flushLayout`、以及未更新 `lastFrame` 的局部布局调用）归到下一行，与「该行峰值 `layoutMs`」并非同一布局调用集合。因此本报告**不给出插桩 `Lp` 账本结论**，只如实披露归并 `kernelMs/prepMs` 原始参考值与该归并偏差，正式 `frameMs/syncMs/row.t/wallToSettled` 仍以不开 trace 的裸跑为准。

## 7. 构建产物 SHA-256 与只读基线核验

| 项 | Attempt-1 | Attempt-2 |
|---|---|---|
| typora-runtime.js sha256 | `d34f54b85f78c8db3d4b7f46d808795da670eb33be154cc4f0caa3cf1feccd22` | `d34f54b85f78c8db3d4b7f46d808795da670eb33be154cc4f0caa3cf1feccd22` |
| typora-compat.js sha256 | `20229a6f2916ccdac019d2575779dfabd0091d5a588c37b75a10ab50141ae9f0` | `20229a6f2916ccdac019d2575779dfabd0091d5a588c37b75a10ab50141ae9f0` |
| typora-boot.js sha256 | `e6eb2223a769c3364e8435e463354054cefcc102ae168d3bcd18bdfe4f8826b1` | `e6eb2223a769c3364e8435e463354054cefcc102ae168d3bcd18bdfe4f8826b1` |
| layout_kernel.wasm sha256 | `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526` | `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526` |
| compiled.json sha256 | `b7a25421c89dc3390a538ea771cedf79542fc5a41a23a39c1829d0cdb89a31eb` | `b7a25421c89dc3390a538ea771cedf79542fc5a41a23a39c1829d0cdb89a31eb` |
| game.iife.js sha256 | `3c908257afad3c3ed4d7f6a6c32cad43e90fc161b9016975e42c628500561b35` | `3c908257afad3c3ed4d7f6a6c32cad43e90fc161b9016975e42c628500561b35` |
| 构建新鲜度 mtime 通过 / 标记通过 / bundle 模式 / wasm 与基线完全一致 | true / true / true / true | true / true / true / true |

期望 wasm sha256（`audit/typora-baseline.json`）：`28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`。
两次运行前后只读核验：`typora-wt-audit` HEAD 均为 `c8b2f0486828f30492b4a9345bcd1f486a4a868e`、`git status --porcelain` 为空、wasm sha256 匹配；Attempt-2 运行后复核 `commitMatch=true`、`gitStatusClean=true`、`wasmSha256Match=true`。构建输出均在 worktree 内临时目录（`audit/out/baseline-runs/*/build/...`），内存快照伺服核对 sha，从未写入 `games/*` 或 `typora-wt-audit`。

## 8. 测量方法与样本规则

- 步骤 1：用 `typora-wt-audit/tools/build-game.mjs` 构建到 worktree 临时目录，参数 `clash-royale --src <主仓>/games/clash-royale/site --out <临时目录> --viewport 390x844 --wasm ./layout_kernel.wasm`，并在构建后把基线 `layout_kernel.wasm` 原字节复制到临时目录。esbuild 同时打出 `typora-runtime.js` 与 `typora-compat.js`（`bootUsesBundle=true`），核对 mtime、标记字符串（`u_uvClamp`、`__typoraEnableScrollLayerOffsetCache`、compat 开关属性）与 sha256。**所有构建在锁外完成**，锁内 runner 只读并按锁外 manifest 复核 sha256 一致后用内存快照 HTTP 服务（仅 `127.0.0.1`）下发。
- 步骤 2：外层 wrapper 严格排空（`.team/chrome.lock` 不存在、`.team/slots` 活跃非 released `.lock`=0、PowerShell `Get-Process chrome` 计数=0，连续 2 轮间隔 5s 确认，最长等 20min；另有建锁前 pre-lock 探针检查）后用 `fs.openSync(lockPath, "wx")` 原子建 `.team/chrome.lock`（含 `pid`、128bit `token`、`quiet:1`）。全程不另占普通 slot。`finally` 中先关闭全部 context、关闭 browser 并轮询至 `postChromeCount=0`（最多 15s），在仍持锁下跑完 postWindow 探针，核对锁文件 `pid+token` 匹配后用 `fs.renameSync` 改名为 `chrome.lock.released-<ts>`，验证 `chrome.lock` 已不存在后写 `outerMeta.json`。禁止 `Remove-Item` 删锁，绝不触碰外来锁。
- 步骤 3：
  - 冷首切卡组：新 context 新页加载，`#screen-title` 可见且 `#loading` 隐藏后静置 1200ms，点 `[data-action="play"]`（标题页「开始对战」，`main.ts:747` `case "play": openDeck()`）→ `#screen-deck`。
  - 冷首切对战：在同一冷页上，在 `measureOneClick(cold-deck)` 返回（其内部已等待 `isWindowDone`，即窗口达到 `settled` 后继续 `postSettleHoldMs=120ms` 收集窗才结束，外加 `waitForFunction` 与 `collectWindowResult` 的通信往返）之后固定 `page.waitForTimeout(1200)` 再点击 `#start-battle`（卡组页「开始对战」，`main.ts:833` listener → `startBattle()`）→ `#screen-battle`（若从全新标题页直接点 `#start-battle` 会因父屏隐藏而点不到）。历史脚本 `phase1-ab-rebench.mjs` 测量窗口自身的停稳规则与事件派发方式（页内 `dispatchEvent`）与本采集器不同，因此从点击冷卡组到点击冷对战的实际间隔与历史并不完全相同，不能称「与历史完全一致」。
  - 回标题导航（稳态循环用）：真实鼠标点 `#pause-btn`（`main.ts:847`）→ `#quit-battle-btn`（`main.ts:488,850` `quitBattleToMenu()`）→ `#screen-title`（`clickNavAndWait` 内部 `postSettleHoldMs=60ms`）。
  - 稳态回切卡组 / 稳态切对战（`runner.mjs:385-412`）：每个稳态 context 先执行一轮预热导航（冷卡组 → 等 1000ms → 冷对战 → 等 1000ms → `quitToTitle` → 等 700ms），随后进入 `c=0..steadyCycles-1` 循环：先测稳卡组，返回后等 1000ms 再测稳对战，再 `waitForTimeout(800)`；若还有下一循环（`c < steadyCycles-1`），执行 `quitToTitle` → 等 700ms 后进入下一轮稳卡组（最后一轮 `c=steadyCycles-1` 测完稳对战后不立即回标题，等待外层关闭 context）。
  - 样本与交错：冷块 A/B 两组按 ABBA/BAAB 超块交错（各 8 个独立 context，每块 16 样本）；稳块 8 对 ABBA/AB 交替、每页 2 循环（每块 32 样本，满足冷 ≥8、稳 ≥16）；任意时刻只开 1 个 context，测完即 `ctx.close()`。
  - 指标与 `wallToSettled`：t0 为目标按钮 `click` 同步派发前 `performance.now()`；`syncMs` 为按钮 `click` `dispatchEvent` 同步耗时；`row.t` 为 rAF 探针观测到 `lastFrame` 引用更新且为窗内 `frameMs` 最大行的时刻减 t0；`wallToSettled` 终点为 ① 目标屏业务断言为真（`deck` 可见且 `#deck-slots` 子节点 ≥8，`battle` 可见且 `#hand` 子节点 ≥4）② 连续 ≥4 个 rAF 满足 `stats.layouts` 增量=0、该帧 `layoutMs==0` 且 `runBuilds==0`（无新增 layout 与纹理/run 重烘）③ 调用一次 `gl.finish()` 后记录 `performance.now()-t0`。
  - 样本剔除规则（事先冻结）：只剔除 `assertOk!==true`、`targetVisibleEnd!==true`、`peak.frameMs` 非有限或 `loadPct>=60%` 的样本，绝不按快慢挑样本；同时 `windowValid` 还要求 `maxLoadPctObserved<60%`。

## 9. 未覆盖与复现说明

- 本任务仅完成 `clash-royale` 菜单切屏四块重测；M0b 其余硬门（滚动基线、DPR=2、真实 GL draw/program/fbo 计数、系统字体指纹抽样）不在本 mission 范围内，未执行。
- 复现工具位于 `audit/tools/bench-baseline/`（`wrapper.mjs` 正式锁 wrapper、`runner.mjs` 内层采集、`build-and-serve.mjs` 新鲜构建与 sha 核验、`probe.mjs` 探针、`stats.mjs`/`aggregate.mjs`/`lock-lib.mjs` 纯逻辑、`make-report.mjs` 单窗报告、`build-summary-report.mjs` 两轮收卷汇总）。
- 纯 Node 单测：`cd audit && npm test`（见汇报实测通过数）。
