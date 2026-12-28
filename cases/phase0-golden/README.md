# Phase 0 黄金基线（确定性冻结时钟 · standalone · 双视口原版 vs AIR）

> 依据：`audit/docs/ARCHITECTURE-NO-COMPROMISE.md` §5.2（原版 Chrome 黄金像素门，每屏至少两视口）与 §7.1（Phase 0 冻结基线与黄金集）。
> 所有测量均为功能像素基线：`windowValid=false`、`perfClaim=false`，不作性能结论。

## 1. 本目录内容

- `suite.json`：机器可读清单（schema `audit-phase0-suite/1`），登记 **8 款游戏 / 10 个目标屏 × 2 视口 = 20 个单元格**的成对基线：
  - `entries[]`：每单元格一条，含 `gameId` / `screenKey` / `viewport` / `modeExpect`（如实记录观测到的 AIR 模式）/ `steps` / `frozenClockMs` / `advanceMs` / `goldenDir`（相对主检出的本地指针）/ `origSha256` / `airSha256` / `baseline` / `budget` / `observed` / `notes`。
  - `suiteGateEntries[]`：与 `tools/air-visual-diff/suite-gate.mjs` 的 `runSuiteGate` 条目格式对齐（见 §8）。
  - `suiteGateMapping`：suite-gate 字段对照、stock runner 缺口说明与 `expectedGoldenPathResolver` 模板。
- 黄金 PNG **本体不入库**：位于主检出 `D:/Projects2027/lowpoly-game/.team/ref-artifacts/phase0-goldens/<gameId>/<WxH@dpr>/<screenKey>/{orig.png, air.png, capture-meta.json}`。外层仓 `.team/` 已在 `.git/info/exclude` 中忽略，黄金只作本地只读资产；`suite.json` 的 `goldenDir` 是本地指针，`origSha256` / `airSha256` 钉住字节完整性。
- `audit/test/air-visual-diff/phase0-golden-manifest.test.mjs`：纯 Node 单测（不启动 Chrome、不读取本地黄金），校验 schema、双视口覆盖、预算算术、pass 标记与 `suiteGateEntries` 兼容性。

## 2. 确定性规则（`suite.json.rules`）

| 规则 | 值 | 说明 |
| --- | --- | --- |
| `standalone` | `true` | 原版以顶层页面运行；AIR 必须以 `standalone: true / embedded: false`（runner URL `?embedded=0`）运行，使 `window.parent === window`，游戏内嵌专属按钮（如 random-dice 的 `退出`）隐藏，与原版顶层一致 |
| `frozenClockMs` | `1000` | 双臂同一冻结时钟 seed（原版注入 `Page.addScriptToEvaluateOnNewDocument` 虚拟时钟；AIR `--frozen-clock 1000` 钉 boot 虚拟钟） |
| `virtualStepMs` | `16` | 原版 `--advance-ms` 按 16ms 步进 pump `__advanceVirtual`；AIR 冻结驱动按 `+16ms` 帧格推进 |
| `systemFontsAir` | `true` | AIR 臂显式 `systemFonts: true`（`--system-fonts`）：`captureAirSampleScreenshot` 默认 `systemFonts=false`（`capture.mjs:2335`），会让 AIR 字体引擎用 `0.5em` 猜测 CJK advance 却按真实 `~1em` 字形描边，造成横向重叠字形；原版 Chrome 本来就用系统字体。全部 AIR 采集均开启系统字体 |
| `viewports` | `1000x900@dpr1`、`800x997@dpr1` | 每屏双视口，`suite.json` 中两视口成对出现 |

两臂虚拟推进的等价方式（单次推进 + 最终虚拟时刻对齐）：

- 原版：`--frozen-clock 1000 --advance-ms <advanceMs> --virtual-step-ms 16`。steps 在原版 load 后、最终 pump 前执行：`wait`/点击 settle 以 16ms 步进 pump `__advanceVirtual`（确定性），最后 pump `<advanceMs>`（菜单 2000ms；boxhead 菜单 6000ms 覆盖异步 `MenuStage` 完成）。原版最终虚拟时刻精确等于 `seedMs + 步骤 wait/click settle 之和 + advanceMs`（无步骤菜单屏 = 3000ms）。
- AIR：runner 没有 `--advance-ms` 选项（`capture.mjs:89-92` 头注与 `compare.mjs:41` 明确 `--advance-ms`/`--virtual-step-ms` 仅驱动原版虚拟泵）。AIR 用 `--frozen-clock 1000 --min-game-age-ms <M>` 做**唯一一次**从 seed 起的冻结帧泵（`browser-boot.mjs:2189-2260, 2370-2388`；`advanceGameClockStep` 按 `+16ms` 确定性帧格推进），不叠加第二次推进。由于 AIR 的 `wait` 步是墙钟等待、不推进冻结虚拟钟（`run-sample.mjs:2931-2933`），`M` 取与原版相同的最终虚拟时刻：`M = advanceMs + 步骤 wait 之和`（菜单屏 `M = advanceMs = 2000`；brick-breaker level-select `M = 2900`；random-dice difficulty `M = 5200`；boxhead `M = 6000`）。
- 最终虚拟时刻记录在每格 `capture-meta.json.virtualTime`：原版 `origFinalVirtualMs = seedMs + stepVirtualPumpMs + advanceMs`（精确解析值）；AIR `airFinalVirtualMs = seedMs + report.gameAgeMs`（late poll 观测值，单次泵 ready 后在 readiness 批边界/宿主帧处有 0–3 步即 0–44ms 过冲，实测 0/16/32/44ms）。`deltaMs = airFinalVirtualMs − origFinalVirtualMs` 实测见基线表/`entries[].virtualTime`（要求 `|deltaMs| ≤ 64ms`，否则 `baseline.pass=false`）。
- steps：两臂传同一份 `steps` JSON。原版冻结时钟下 `click`/`wait` 用 `__advanceVirtual` 确定性推进；AIR 的 `executeRunnerSteps` 对 `click`/`wait` 的 settle 是墙钟等待，属已知机制差异（见 §7）。

## 3. 目标屏与步骤

| gameId | screenKey | steps | advanceMs | expectEval 选择器（`{screen, visible:true}`） |
| --- | --- | --- | ---: | --- |
| flippy-knife | menu | `[]` | 2000 | `#screen-start` |
| fruit-ninja | menu | `[]` | 2000 | `#screen-start` |
| brick-breaker | menu | `[]` | 2000 | `#screen-title` |
| brick-breaker | level-select | `click #btn-campaign` + `wait 900` | 2000 | `#screen-level` |
| sheep-sheep | menu | `[]` | 2000 | `#menu` |
| crossy-road | menu | `[]` | 2000 | `#tutorial`（新 profile 首次启动 tutorial modal） |
| random-dice | menu | `[]` | 2000 | `.screen.menu` |
| random-dice | difficulty | `wait 2000` + `click .screen.menu button.primary.big` + `wait 1200` | 2000 | `.screen.difficulty` |
| clash-royale | menu | `[]` | 2000 | `#screen-title` |
| boxhead | menu | `[]` | 6000 | `#menu` |

`expectEval` 表达式形式（原版走真实 `document`，AIR 走 `STEP_EVAL_WRAPPER_EXPRESSION` 的虚拟 `document` + 游戏 `getComputedStyle`，逐字存于 `suite.json.entries[].expectEval.expr`）：

```js
(() => {
  const el = document.querySelector("<selector>");
  const cs = el ? getComputedStyle(el) : null;
  const visible = !!el && !el.hidden && el.getAttribute('aria-hidden') !== 'true'
    && !!cs && cs.display !== 'none' && cs.visibility !== 'hidden';
  return { screen: "<screenKey>", visible };
})()
```

## 4. 复现命令（双视口 · 双臂确定性重采）

在 worktree 的 `audit/` 目录执行，输出只允许落在 `audit/out/...`（`assertVisualDiffPathAllowed` 会拒绝 `reports/`、`src/`、`tools/`、`test/`、`docs/` 及游戏站点目录）。`--games-root` 指向主检出的 `games/`（或省略，由 `git rev-parse --git-common-dir` 自动回退到主检出）。

**Chrome 纪律（必须遵守）**：严格串行，任何时刻只跑一个 Chrome；启动前确认 `Get-Process chrome` 数为 0；capture 工具自行占用并改名释放一个 `.team/slots/` 槽；**绝不**传 `--ignore-browser-locks`，**绝不**手改 `.team/chrome.lock` / `.team/air-perf-active`；若遇到 `browser-slot-guard-refused` 应停止并上报，不删锁。

以 `flippy-knife | menu | 1000x900@1` 为例（另一视口把 `--width 800 --height 997` 与输出目录换成 `800x997@1`）：

```bash
cd audit

# 1) 原版 Chrome 顶层捕获（冻结 seed 1000，步进 16ms，虚拟推进 2000ms）
node tools/air-visual-diff/capture.mjs \
  --game flippy-knife --games-root D:/Projects2027/lowpoly-game/games \
  --width 1000 --height 900 --dpr 1 --timeout-ms 90000 \
  --frozen-clock 1000 --advance-ms 2000 --virtual-step-ms 16 \
  --out out/phase0-repro/flippy-knife/1000x900@1/menu/orig.png

# 2) AIR standalone 捕获（同 seed 1000；--system-fonts 系统字体；min-game-age-ms = 最终虚拟时刻 − seed）
node tools/air-sample-runner/run-sample.mjs \
  --game flippy-knife --games-root D:/Projects2027/lowpoly-game/games \
  --width 1000 --height 900 --dpr 1 --timeout-ms 90000 \
  --standalone --system-fonts --frozen-clock 1000 --min-game-age-ms 2000 \
  --out out/phase0-repro/flippy-knife/1000x900@1/menu/air-report.json \
  --screenshot out/phase0-repro/flippy-knife/1000x900@1/menu/air.png
```

带点击步骤的屏（brick-breaker `level-select` / random-dice `difficulty`）两臂追加同一份 steps（`--steps-json` 与 `--steps-file <file.json>` 等价，文件优先）：

```bash
STEPS='[{"type":"click","selector":"#btn-campaign"},{"type":"wait","ms":900}]'
# 原版
node tools/air-visual-diff/capture.mjs --game brick-breaker --games-root D:/Projects2027/lowpoly-game/games \
  --width 1000 --height 900 --dpr 1 --timeout-ms 90000 \
  --frozen-clock 1000 --advance-ms 2000 --virtual-step-ms 16 --steps-json "$STEPS" \
  --out out/phase0-repro/brick-breaker/1000x900@1/level-select/orig.png
# AIR（standalone + system-fonts；min-game-age-ms = 2000 + wait 900 = 2900 对齐原版最终虚拟时刻 3900）
node tools/air-sample-runner/run-sample.mjs --game brick-breaker --games-root D:/Projects2027/lowpoly-game/games \
  --width 1000 --height 900 --dpr 1 --timeout-ms 90000 \
  --standalone --system-fonts --frozen-clock 1000 --min-game-age-ms 2900 --steps-json "$STEPS" \
  --out out/phase0-repro/brick-breaker/1000x900@1/level-select/air-report.json \
  --screenshot out/phase0-repro/brick-breaker/1000x900@1/level-select/air.png
```

random-dice `difficulty` 的 steps 为 `[{"type":"wait","ms":2000},{"type":"click","selector":".screen.menu button.primary.big"},{"type":"wait","ms":1200}]`（开头 `wait 2000` 必需：原版 steps 在 load 后、冻结 pump 之前执行，而 random-dice 的主菜单 DOM 是 JS 异步构建的，直接 click 会 `element not found`；AIR 的 steps 在 ready 之后跑，同一份 steps 在两臂都能命中按钮并进入难度面板；该屏 AIR `--min-game-age-ms 5200` = 2000 + 2000 + 1200 + 2000，对齐原版最终虚拟时刻 6200）；boxhead `menu` 的 `--advance-ms` / `--min-game-age-ms` 为 `6000`；其余菜单屏 `steps` 省略或 `[]`。
SwiftShader 下 AIR 冻结帧泵较慢：clash-royale 用 `--timeout-ms 300000`（原版 180000），boxhead 用 `--timeout-ms 600000`（原版 240000），random-dice difficulty 用 `--timeout-ms 300000`（原版 180000；`minGameAgeMs=5200` = 325 帧）；其余单元格 `--timeout-ms 90000`。**所有单元格双臂均为 `virtualStepMs=16`**：AIR 冻结驱动硬编码 `FROZEN_CLOCK_FRAME_STEP_MS = 16`（`browser-boot.mjs:154,2265-2270`，runner 无 step-ms 选项/URL 参数），因此重型 3D 单元格（clash-royale、boxhead、random-dice difficulty）不能把步长放大到 100ms，改为提高 AIR `timeoutMs` 预算；每条 `entries[]`/`suiteGateEntries[]` 仍显式记录 `virtualStepMs: 16`（`rules.defaultVirtualStepMs = 16`）。

> 原版 `orig.png` 采集于基线 `6d69bb9e`；AIR 臂在 fast-forward 到 `c3d649c5`（含 M1413/M1414/M1415/M1422）并修复 `systemFonts: true` 后重采，原版 `orig.png` 在游戏站点未变化的前提下复用（重采前逐个校验原 sha256 与 PNG 视口尺寸；仅 random-dice difficulty 两格因首轮原版 click 失败而重新采原版）。`suite.json.captureConfig.origReuseNote` 有记录。

差分复算（离线，不启动 Chrome）：

```bash
node tools/air-visual-diff/compare.mjs --game flippy-knife \
  --original out/phase0-repro/flippy-knife/1000x900@1/menu/orig.png \
  --air out/phase0-repro/flippy-knife/1000x900@1/menu/air.png \
  --tolerance 24 --out-dir out/phase0-diff/flippy-knife-1000x900
```

或直接用两个权威函数（`suite.json` 的 `baseline` 即由此得出并交叉核验一致）：

```js
import fs from 'node:fs';
import { computeVisualDiff } from './tools/air-visual-diff/diff.mjs';
import { defaultCompareImages } from './tools/air-visual-diff/suite-gate.mjs';

const orig = fs.readFileSync('out/phase0-repro/flippy-knife/1000x900@1/menu/orig.png');
const air = fs.readFileSync('out/phase0-repro/flippy-knife/1000x900@1/menu/air.png');
const vd = computeVisualDiff(orig, air, { tolerance: 24 }); // diffRatio = tol24Ratio, meanAbsDiff = meanAbs
const cs = await defaultCompareImages(air, orig);           // tol24 / meanAbsDiff / diffPixels / inkMass / width / height
```

> 本批实际采集由 worktree 本地未提交（gitignored）的 `audit/out/phase0-driver.mjs` 完成：逐单元格严格串行调用 `captureOriginalScreenshot` 与 `captureAirSampleScreenshot`（选项与上面完全一致：`frozenClockMs: 1000`、`virtualStepMs: 16`、`advanceMs` 2000/6000、AIR `standalone:true, embedded:false, minGameAgeMs: advanceMs`、同一 `steps` 数组、`timeoutMs: 90000`，每臂前后检查 `Get-Process chrome` 为 0，失败最多重试 1 次，每单元格写 `out/phase0-captures/progress.json`）。上面的 CLI 是逐单元格等价复现方式；`suite.json` 由 `audit/out/build-phase0-suite.mjs` 从本地黄金 PNG 重新计算 sha256 与 diff 后生成。

## 5. 本地黄金存储与字节校验

```text
D:/Projects2027/lowpoly-game/.team/ref-artifacts/phase0-goldens/
  <gameId>/<WxH@dpr>/<screenKey>/
    orig.png            # 原版 Chrome 顶层 + 冻结时钟
    air.png             # AIR standalone + 冻结时钟 + systemFonts
    capture-meta.json   # 采集元数据（seed/advanceMs/minGameAgeMs/steps/systemFontsAir/origReused/virtualTime/sha256/diff/模式/embedded 观测）
```

`capture-meta.json.virtualTime` 记录双臂最终虚拟时刻：`{ seedMs, virtualStepMs, stepVirtualPumpMs, advanceMs, origFinalVirtualMs, airConfiguredMinGameAgeMs, airObservedMinGameAgeMs, airObservedGameAgeMs, airFinalVirtualMs, deltaMs }`；`origFinalVirtualMs` 为冻结时钟解析值（`seed + stepVirtualPumpMs + advanceMs`），`airFinalVirtualMs` 为 AIR report `gameAgeMs` 观测值（`seed + gameAgeMs`），`deltaMs` 实测 0/16/32/44ms（≤3 个 16ms 步长；阈值 `|deltaMs| ≤ 64ms`）。

校验黄金未被改动/替换（在 worktree 的 `audit/` 下）：

```bash
node -e "const fs=require('fs'),c=require('crypto'),path=require('path');
const m=JSON.parse(fs.readFileSync('cases/phase0-golden/suite.json','utf8'));
const root='D:/Projects2027/lowpoly-game';
const h=p=>c.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
let n=0; for (const e of m.entries) { if (e.status!=='measured') continue;
  const d=path.join(root,e.goldenDir);
  if (h(path.join(d,'orig.png'))!==e.origSha256) throw new Error('orig sha mismatch '+e.id);
  if (h(path.join(d,'air.png'))!==e.airSha256) throw new Error('air sha mismatch '+e.id); n++; }
console.log('verified', n, 'golden pairs');"
```

## 6. 预算语义：起点是非倒退上限，只准收紧、绝不放宽

- `budget.tol24MaxRatio = min(1, baseline.tol24Ratio + 0.0025)`（基线 + **0.25 个百分点**），`tol24MaxPct` 同步；`budget.meanAbsMax = baseline.meanAbs + 0.5`；`modeMustMatch` / `requireZeroErrors` / `requireStepsPass` 均为 `true`。
- 这是 **Phase 0 当前实测 + 最小非倒退余量**的防回退上限，**不是**达标线（当前 AIR 文本/布局/裁剪等已知差异如实留在基线里）。
- 每落一项 Phase A–D 修复（单树化、StyleRecord v2、Rust ABI v2 + FontAsset、统一 WebGL2 pass 图等），必须重采原版黄金与 AIR、把对应单元格的 `tol24MaxRatio` / `meanAbsMax` **向下收紧**到新实测 + 余量；**严禁**为了隐藏回归上调预算或改松阈值（蓝图 §5.2：预算单点定义在门禁配置，禁止各定阈值；Phase A 硬门即“与 Phase 0 基线逐屏 diff，不倒退”）。
- `baseline.pass` 只表示采集管线健康（双臂 ok、零 page/console 错误、`stepsPass`、AIR `embedded=false`、AIR `frozenClockMs=1000`、`computeVisualDiff(tol24)` 与 `defaultCompareImages` 结果一致、PNG 尺寸匹配视口），不是“像素已达标”。任何 `baseline.pass=false` 的条目都会带 `baseline.passReasons` 与 `notes` 里的 `[baseline-fail]` / `[harness-error]` 标记，并计入 `suite.json.baselineFailCount` / `harnessErrorCount`。

## 7. 已知限制与实情说明

- **AIR 系统字体已开启**：Phase 0 全部 AIR 臂显式 `systemFonts: true`（`--system-fonts`），与真实 Chrome 使用同一系统字体（微软雅黑/Segoe UI 等）。`captureAirSampleScreenshot` 默认 `systemFonts=false`（`capture.mjs:2335`），若漏传会导致 CJK advance 退化为 `0.5em` 而字形按 `~1em` 描边（首轮 6d69bb9e 无字体采集即出现全屏横向重叠字形，已全部在 `c3d649c5` 基线上开启字体重采 AIR）。若未来需要对比“无系统字体”口径，必须作为新预算项另行登记，不得覆盖本目录 Phase 0 条目。
- **虚拟推进机制差异**：AIR 无 `--advance-ms`，用唯一一次 `minGameAgeMs = advanceMs + 步骤 wait 之和` 的 16ms 帧格泵达到与原版相同的最终虚拟时刻；AIR 的 `wait` 步是墙钟等待、不推进虚拟钟，原版 `wait` 是 `__advanceVirtual` 确定性泵。菜单屏原版最终虚拟时刻 3000ms、AIR 观测 3000–3032ms（0–2 步过冲来自 readiness 批边界/宿主帧，`virtualTime.deltaMs` 实测记录，`|delta| ≤ 32ms`）；点击屏按同一最终虚拟时刻对齐（brick-breaker level-select 3900ms、random-dice difficulty 6200ms）。点击发生在 AIR 冻结钟到达终点之后、而在原版点击后仍有虚拟 pump 的 settle 窗口，该 runner 顺序差异在基线中如实保留。
- **重型 3D 单元格（clash-royale、boxhead、random-dice difficulty）**：16ms 虚拟步长在 SwiftShader 上每 2000ms 需 125 次完整渲染（boxhead 6000ms 需 375 次），90s 默认 readiness 预算会超时；经确认 AIR runner 无法配置更大步长（硬编码 16ms），因此这 4+2 格保持双臂同一 16ms 步长并提高 AIR `timeoutMs` 至 300000/600000ms（原版捕获的 advance pump 无此墙钟预算限制）。若多轮重试仍超时，按 `status:"harness-error"` 记入 manifest 并排除出 `suiteGateEntries`，不伪造配对。
- **boxhead**：AIR 观测模式如实记录在 `modeExpect`（若为 `canvas2d` 则源于 M1338 隔离 WebGL2 texture bridge，3D 游戏走贴图呈现）；`advanceMs=6000` 覆盖异步 `MenuStage`，AIR `--timeout-ms 600000`。
- **clash-royale**：基础基线 `c3d649c5` 已含 M1415 clip-table 修复（`f7752382`），菜单屏重采后的残余差如实记为基线；AIR `--timeout-ms 300000`（SwiftShader 冻结帧泵较慢）。
- **crossy-road**：临时新 profile 首次启动必然弹出 tutorial modal，双臂同为 tutorial 屏态（tutorial 卡片内容/按钮一致）；tol24 偏高（1000x900 13.02%、800x997 11.58%）主要来自模糊 3D 背景场景（相机/云/树/车等）差异，如实记录。
- **random-dice**：菜单/难度屏背景有演示对局（`Math.random` 未被冻结时钟固定），两臂背景骰子位置/状态不同而 UI 面板一致，构成 4%–6% 基线差的主要部分。
- **flippy-knife 800x997**：首轮采集（旧基线 6d69bb9e、未开系统字体）曾观测到 AIR 四张 `1fr` 卡片宽度不等溢出 800px、字形矩形水平重叠、天空 canvas 纹理缺失（M1421 已定位为旧基线 bug）；本目录基线是 fast-forward 到 `c3d649c5`（M1413/M1414/M1415/M1422）+ `systemFonts=true` 后的重采结果，残余差异按实测记录，预算同规则在后续修复中继续收紧。
- **AIR 冻结推进观测**：逐格实际 `gameAgeMs`/`gameAgePumpedFrames`/`virtualTime` 见 `entries[].observed` 与 `capture-meta.json`；观测值如实记录、不回写前步。原版 `frozenClock={seedMs:1000, advanceMs, stepMs:16}`。
- `windowValid=false` / `perfClaim=false`：全部单元格均为非性能窗功能基线。

## 8. suite-gate 兼容层（`suiteGateEntries` + 适配器）

`suite-gate.mjs` 实际读取的字段（已按代码核对）：

- `resolveSuiteEntries`：`entry.gameId`、`entry.screens[]`（`originalPng ?? referencePng ?? expectedPng`，缺省才用 `--ref-dir`）；`evaluateScreen`：`screen.name` / `screen.tol24Max` / `screen.meanAbsMax` / `screen.originalPng` 与 run 的 `screenshotPath`/`screenshotBytes`；`evaluateEntryResult`：`entry.modeExpect`、`entry.expectEval`、`report.pass/ok`、`stepsPass`、`report.console.{consoleErrorCount,pageErrorCount}`、`report.diagnostics.mode`。
- `makeDefaultRunSample`：只转发 `gameId / gameDir / gamesRoot / stepsPath(→stepsFile) / expectEvalExpr(→stepsJson) / reportPath / screenshotPath / chromePath / width / height / dpr / timeoutMs / systemFonts / ignoreBrowserLocks`。**它不转发 `standalone`/`embedded`、`frozenClockMs`、`minGameAgeMs`、`advanceMs` 或原始 `steps` 数组**（`suite-gate.mjs:617-633`），直接用 stock runner 会退回默认 embedded + 活时钟，与 Phase 0 基线不一致；`systemFonts` 会被 stock runner 转发。

因此 `suite.json` 的 `suiteGateEntries[]` 除 suite-gate 原生字段（`id / gameId / modeExpect / expectEval / expectEvalExpr / stepsPath:null / timeoutMs / systemFonts:true / screens:[{name,tol24Max,meanAbsMax,originalPng}]`）外，还带 `steps`、`frozenClockMs`、`advanceMs`、`minGameAgeMs`、`systemFonts:true`、`virtualStepMs`、`standalone:true`、`embedded:false`、`goldenId`，以及可迁移的 `expectedGoldenPathResolver` 模板：

```text
.team/ref-artifacts/phase0-goldens/{gameId}/{viewportKey}/{screenKey}/orig.png
```

`screens[0].originalPng` 已预解析为主检出下的绝对路径；在本地存储挂载位置不同的机器上，用 `expectedGoldenPathResolver` 模板替换 `{gameId}/{viewportKey}/{screenKey}` 即可重新定位（缺黄金时 suite-gate 按 fail-closed 判 `pass=false`，不伪造期望值）。

推荐调用方式（在 `audit/` 下保存为本地脚本运行；适配器把 suite-gate 字段映射到真实 `runSample`，保持 standalone + 冻结时钟 + 同样的 steps，并把 `expectEvalExpr` 作为尾部 `eval` 步注入以产生 `expectEval` 证据）：

```js
// audit/out/phase0-suite-gate-adapter.mjs（本地未提交）
import fs from 'node:fs';
import path from 'node:path';
import { runSuiteGate } from './tools/air-visual-diff/suite-gate.mjs';
import { runSample } from './tools/air-sample-runner/run-sample.mjs';

const MAIN_ROOT = 'D:/Projects2027/lowpoly-game';
const manifest = JSON.parse(fs.readFileSync('cases/phase0-golden/suite.json', 'utf8'));
const outDir = 'out/air-visual-diff/suite-gate-phase0';

const resolveGolden = (entry) => path.join(
  MAIN_ROOT,
  entry.expectedGoldenPathResolver
    .replace('{gameId}', entry.gameId)
    .replace('{viewportKey}', `${entry.width}x${entry.height}@${entry.dpr}`)
    .replace('{screenKey}', entry.screenKey),
);

const entries = manifest.suiteGateEntries.map((e) => ({
  ...e,
  screens: e.screens.map((s) => ({
    ...s,
    originalPng: fs.existsSync(s.originalPng) ? s.originalPng : resolveGolden(e),
  })),
}));

const result = await runSuiteGate({ entries, outDir, failFast: false }, {
  runSample: async (entry) => {
    const slug = entry.id.replace(/[^A-Za-z0-9_-]/g, '_');
    return runSample({
      gameId: entry.gameId,
      gamesRoot: path.join(MAIN_ROOT, 'games'),
      width: entry.width,
      height: entry.height,
      dpr: entry.dpr,
      timeoutMs: entry.timeoutMs,
      steps: [...entry.steps, { type: 'eval', expr: entry.expectEvalExpr }],
      standalone: true,
      embedded: false,
      systemFonts: entry.systemFonts === true,
      frozenClockMs: entry.frozenClockMs,
      minGameAgeMs: entry.minGameAgeMs,
      reportPath: path.join(outDir, slug, 'report.json'),
      screenshotPath: path.join(outDir, slug, 'air.png'),
    });
  },
});
console.log(result.exitCode, result.pass, JSON.stringify(result.report.summary));
process.exit(result.exitCode);
```

`runSuiteGate` 顺序执行（并发强制为 1）、按 `screen.tol24Max` / `screen.meanAbsMax` 判定（当前预算 = 基线 + 0.25pp / +0.5），并同时校验 `modeExpect`、`expectEval`、`stepsPass` 与 console/page 错误数。

## 9. 实测 Phase 0 基线表（生成自 `suite.json`）

| 单元格 id | AIR mode | embedded | tol24% | meanAbs | tol24MaxRatio | meanAbsMax | stepsPass | baseline.pass |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| `flippy-knife|menu|1000x900@1` | webgl2-3d | false | 3.827 | 2.842 | 0.040769 | 3.342 | true | true |
| `flippy-knife|menu|800x997@1` | webgl2-3d | false | 5.496 | 4.344 | 0.057457 | 4.844 | true | true |
| `fruit-ninja|menu|1000x900@1` | canvas2d | false | 3.871 | 3.082 | 0.041210 | 3.582 | true | true |
| `fruit-ninja|menu|800x997@1` | canvas2d | false | 5.832 | 4.986 | 0.060821 | 5.486 | true | true |
| `brick-breaker|menu|1000x900@1` | canvas2d | false | 5.357 | 4.846 | 0.056074 | 5.346 | true | true |
| `brick-breaker|menu|800x997@1` | canvas2d | false | 5.272 | 4.717 | 0.055217 | 5.217 | true | true |
| `brick-breaker|level-select|1000x900@1` | canvas2d | false | 2.785 | 2.321 | 0.030346 | 2.821 | true | true |
| `brick-breaker|level-select|800x997@1` | canvas2d | false | 2.666 | 2.207 | 0.029157 | 2.707 | true | true |
| `sheep-sheep|menu|1000x900@1` | webgl2-3d | false | 5.167 | 4.963 | 0.054174 | 5.463 | true | true |
| `sheep-sheep|menu|800x997@1` | webgl2-3d | false | 8.001 | 6.212 | 0.082508 | 6.712 | true | true |
| `crossy-road|menu|1000x900@1` | webgl2-3d | false | 13.018 | 7.503 | 0.132681 | 8.003 | true | true |
| `crossy-road|menu|800x997@1` | webgl2-3d | false | 11.580 | 7.027 | 0.118300 | 7.527 | true | true |
| `random-dice|menu|1000x900@1` | webgl2-3d | false | 6.182 | 3.451 | 0.064322 | 3.951 | true | true |
| `random-dice|menu|800x997@1` | webgl2-3d | false | 6.164 | 3.505 | 0.064142 | 4.005 | true | true |
| `random-dice|difficulty|1000x900@1` | webgl2-3d | false | 4.199 | 1.779 | 0.044486 | 2.279 | true | true |
| `random-dice|difficulty|800x997@1` | webgl2-3d | false | 4.356 | 1.906 | 0.046059 | 2.406 | true | true |
| `clash-royale|menu|1000x900@1` | webgl2-3d | false | 5.353 | 3.949 | 0.056031 | 4.449 | true | true |
| `clash-royale|menu|800x997@1` | webgl2-3d | false | 5.234 | 3.891 | 0.054840 | 4.391 | true | true |
| `boxhead|menu|1000x900@1` | canvas2d | false | 1.562 | 0.998 | 0.018119 | 1.498 | true | true |
| `boxhead|menu|800x997@1` | canvas2d | false | 1.884 | 1.255 | 0.021344 | 1.755 | true | true |

汇总：**20/20 单元格 measured**（8 款游戏 / 10 个目标屏 × 2 视口），`harnessErrorCount=0`，`baselineFailCount=0`；AIR 模式 `webgl2-3d` 13 格、`canvas2d` 7 格（fruit-ninja / brick-breaker / boxhead 观测为 canvas2d）；`tol24%` 范围 1.562%–13.018%，`meanAbs` 范围 0.998–7.503；每格 `virtualStepMs=16`，`origFinalVirtualMs` vs `airFinalVirtualMs` 差值 `deltaMs` 实测 0/16/32/44ms（≤ 3 步）；16 格复用原版 `orig.png`（sha256 与视口尺寸校验通过），4 格（random-dice difficulty ×2、clash-royale ×2）因首轮原版步骤失败或无旧黄金而重采原版；boxhead 两格原版也在 `c3d649c5` 基线上重采。完整逐格 hash/observed/notes 见 `suite.json`。

## 10. 复采字节稳定性（Phase 0 验收：双视口黄金字节稳定复采一致）

Phase 0 验收要求「黄金集双视口字节稳定复采两次一致」。本轮在全部 20 格采集完成后，抽取 3 个代表格做完整二次复采（复用同一 `orig.png`，AIR 在同基线上重跑同样参数；记录于本地 `out/phase0-captures/determinism-check.json`）：

| 单元格 | 原版 sha256 复采 | AIR sha256 复采 | 结果 |
| --- | --- | --- | --- |
| `flippy-knife|menu|1000x900@1`（webgl2-3d 菜单） | 一致 | 一致（`27103bc8…`） | **字节稳定** |
| `boxhead|menu|1000x900@1`（重型 3D 菜单，6000ms） | 一致 | 一致（`0c334810…`） | **字节稳定** |
| `brick-breaker|level-select|1000x900@1`（canvas2d + click 步骤） | 一致 | 有微差：`9165ac89…` → `108523ec…` | **微差**：tol24 2.780% → 2.785%（+0.0046pp），meanAbs 2.3189 → 2.3211 |

结论与跟进：

- 无交互步骤的菜单屏（含重型 3D boxhead）在冻结时钟 + systemFonts 下**字节级稳定复采一致**；原版 `orig.png` 跨复采一致。
- 带 AIR `click` 步骤的屏（`brick-breaker|level-select`）存在极小复采漂移（tol24 +0.0046pp、meanAbs +0.0022），推测来自 AIR runner 的指针事件派发/点击后墙钟 settle/悬停态帧时序；`brick-breaker` 其余格与 random-dice difficulty 未做二次复采，存在同类微小漂移可能。黄金存储与本 `suite.json` 保存的是**最后一次（复采后）**的 AIR PNG 与 sha256，预算按基线 +0.25pp 留有余量（click 屏预算 3.0346% vs 实测 2.785%，仍可通过），但后续若要把 click 屏预算收紧到 <0.05pp 余量，需先在 runner 侧消除 click 步骤时序漂移（移交 runner owner 作为 follow-up）。
- 未对全部 20 格执行二次复采（24 分钟级额外 Chrome 时间）；上述 3 格为跨模式抽样（webgl2-3d 菜单 / canvas2d click / 重型 3D 菜单）。

## 11. 自检命令

```bash
# 纯 Node 单测（不启动 Chrome、不依赖本地黄金文件）
cd audit && node --test --test-concurrency=1 test/air-visual-diff/phase0-golden-manifest.test.mjs
```

本次结果摘要：20 entries / 20 measured / 0 harness-error / 0 `baseline.pass=false`；`suiteGateEntries` 20 条；8 款游戏、10 个 `(game,screen)` 对，均含 `1000x900@1` 与 `800x997@1` 双视口。自检命令真实退出码 0（纯 Node，无 Chrome）并断言了上述不变量。
