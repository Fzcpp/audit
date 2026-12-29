# Audit 适配页 renderedText 接口契约（主界面视觉门）

本文件是 `tools/visual-regression/main-screen-gate.mjs` 与 Audit 适配页运行时（`tools/browser-adapter/**`）之间的接口约定。视觉门对运行时的要求只有两件事：**boot 就绪信号**与**最终呈现文字清单 `renderedText`**。其余（怎么画、用什么画）视觉门不关心。

> **M155 修订（overlay 退役）**：旧 DOM overlay 模式（`kind` 缺省/`overlay`、DOM 文本降级链、UI 掩码截图、浮标点击门、DOM selector flow）已整体删除。唯一受支持 adapter 是 `kind === 'air1-webgl2'`；其余（含 `__auditAdapter` 缺失）一律归一为 `missing-adapter` 并 fail-closed，不回退任何旧口径。本文件第 2 节即唯一现行契约；第 1 节保留为退役沿革说明。

## 1. 旧 overlay 契约（已退役，仅作沿革）

退役前契约要点（M155 起不再实现、测试不再钉住）：`kind` 缺失/`overlay` 走 DOM 可见文字与 `drawnTexts` 降级链（`mergeAuditSnapshot` 级序）、隐藏原游戏 canvas 后的 UI 掩码截图（`computeMaskedPaintDiff` + 浮标掩码）、浮标可点击门、DOM selector 点击 flow（`runGameFlow`）。这些路径已从 `checks.mjs` / `air1.mjs` / `main-screen-gate.mjs` / `mutation-gate.mjs` 删除；引用旧字段（`paintRatio`/`blobMax`/`badgeClickable`/`flatTextCount`）的指标会被忽略，是否含 `adapterKind: 'air1'` 决定整门走向。

## 2. AIR1 终态适配页契约（唯一路径，`kind = 'air1-webgl2'`）

AIR1 浏览器适配页是终态形态：页面只有引擎创建的 `#air-canvas`（**零 DOM UI**），原游戏在虚拟文档中运行、UI+3D 全部画进同一张 canvas。浏览器适配构建器（`tools/browser-adapter/build-game-adapter.mjs`）只产出此 kind。门按 `window.__auditAdapter.kind === 'air1-webgl2'` 判定；`kind` 缺失或为其他值（含旧 `overlay`）一律 `missing-adapter` fail-closed（不猜测升级）。

### 2.1 boot 信号

```js
window.__auditAdapter = {
  schema: 'audit-air1-adapter/1',
  kind: 'air1-webgl2',
  ready: false,               // 首帧呈现后置 true
  renderedText: [],           // 见 §2.2
  error: null,                // 非空字符串 = 启动失败原因（硬 fail）
};
document.documentElement.dataset.auditAdapterState = 'ready'; // 失败为 'error'
```

门等待 `ready === true`（超时 `bootTimeoutMs=25000`），等待结束后同时核验 `dataset.auditAdapterState === 'ready'`、`schema === 'audit-air1-adapter/1'`、`__auditAdapter.error` 为空、`renderedText` 为数组。任一不符（包括 dataset 缺失、等待超时、error 非空、kind 非 `air1-webgl2`）→ `bootError` 写进报告并 fail-closed，不再做文本/像素判定（与 §1 旧精神一致，对白屏不算像素）。`snapshotLevel` 为 `renderedText` / `air1-renderedText-missing` / `air1-renderedText-empty`。

### 2.2 renderedText（唯一文本证据，禁止 DOM 降级）

- AIR1 页每次快照后覆盖写 `renderedText: [{ text, rect:[x,y,w,h], source:'webgl' }]`（视口 CSS 像素、DPR=1 口径）；AIR1 契约下每项 `source` 必为 `'webgl'`。
- 门**只接受** `renderedText`：不读 DOM 文本、不读 `drawnTexts`/`textRuns` 回退。`renderedText` 非数组或为空数组 → `degradedSnapshot=true` + `emptyRenderedText=true`，文本三硬门标 `unverified` 不计 pass，空文本恒 fail（零 DOM UI 无第二通道，不给 `--allow-degraded-snapshot` 放行口）。
- 判定口径不放宽：`recall ≥ 0.98`（文字相同且 rect 相交）、编造文本 = 0（AIR1 全部项以 `source:'webgl'` 纳入编造拦截，包括契约外自报 `source:'dom'` 的项——防借通道名躲拦截）、文字重叠 = 0、同一文字重复渲染 = 0。契约外 `source` 值计入 `unknownSourceCount` 留档。
- `rect` 非法（非数组/非有限数）的项从 recall 候选剔除并计入 `invalidRectCount`；不静默补造坐标。
- `occluded:true`（中心被无关不透明元素遮挡）仅豁免文字重叠几何假阳性，recall 仍照常要求其出现。

### 2.3 像素口径（整页帧对拍，禁止隐藏 canvas）

整页只有 `#air-canvas`（UI+3D 同画），隐藏它等于隐藏被测对象本身，故整页帧对拍为唯一像素口径：

- 时序对齐：同视口/DPR=1、同 `Math.random` 种子（`RANDOM_SEED=20261226`）、两边均等到 `performance.now() >= 3600` 再截图；原版截 `original.png`、Audit 截 `audit.png`，**两边都不执行 `visibility:hidden` 隐藏 canvas**。
- 指标用 `tools/air-visual-diff/diff.mjs` 的 `computeVisualDiff`（tol=24），报告写入 `metrics.adapterKind`、`metrics.air1PixelDiff.{diffRatio,diffPixels,totalPixels,inkMass,maxDelta,meanAbsDiff,tolerance,thresholds}`，并落盘 `air1-pixel-diff.json` 证据（整页两图仍留 `original.png`/`audit.png` 供人审与 compare-sheet）。
- **像素门阈值（初始值，见下方来源）**：`tol24 diffRatio ≤ 0.02` 且 `meanAbsDiff ≤ 4`。阈值在 `checks.mjs` 的 `DEFAULT_GATE_THRESHOLDS.air1Tolerance/air1DiffRatioMax/air1MeanAbsMax`，`resolveGateThresholds` 只准收紧（放宽请求被夹回并记 notes）；`air1Tolerance` 是度量口径常量，evaluator 只认 24（传其他值夹回 24 并在 `tolNote` 留痕，防借 tol 放水）。
- 可比面积：整帧对拍恒 `comparableRatio = 1`（无掩码）；`comparableAreaMinRatio` 默认 1、只准抬高，缺失/`<1` 一律 fail-closed（防缩帧空门）。

**阈值来源与局限（如实标注，非实测收敛值）**：tol=24 取 `tools/air-visual-diff/suite-gate.mjs` 的 `TOL24_THRESHOLD`；`diffRatioMax=0.02` 与 suite `DEFAULT_SUITE` 各游戏 boot 屏幕界 `tol24Max=0.02` 同值，`meanAbsMax=4` 同 suite boot 界 `meanAbsMax=4`。这组值能抓住白屏（diffRatio≈1）、整屏错位与严重渲染回归，但**不是 9 款真游戏在 AIR1 页上的实测收敛分布**——首次真机跑完 9 款后应按实测分布收紧（只准向下调）。`maxChannelDiff`（`maxDelta`）只留档不设门（单像素 AA 尖峰不构成整帧回归），整帧口径由 diffRatio+meanAbs 双限把关。

### 2.4 flow 口径（文案映射真实点击，无法映射如实 fail）

AIR1 页无 DOM UI，selector 点击必然落空。AIR1 flow（`runAir1GameFlow`）改为：

1. 按 `flow-cases.mjs` 每步的 `text` 字段在 `__auditAdapter.renderedText` 中找目标文案（去空白精确匹配优先、包含次之，取其 `rect` 中心），缺 `text` 时按 selector 启发式映射（`resolveFlowStepText`），仍无映射 → 该步 `notApplicable`；
2. 用真实鼠标 `page.mouse.click(center)` 点 canvas（不合成 DOM 事件、不直调游戏函数）；
3. 点击前后 `renderedText` 文本签名必须变化（签名不变 = 点击未生效，判 fail）；若用例定义了 `expectText`（后续应出现的文案），须在 15s 内出现；点击后新增 `pageerror` 必须为 0。`optional` 步找不到文案时跳过。

无法映射/未执行到目标一步即整条 flow 判红（`flowPass=false`，`metrics.air1FlowPass=null` 时以 `notApplicable` 记 fail-closed，绝不伪造通过）。**覆盖边界**：AIR1 flow 验证「文案 rect 可点击 + renderedText 状态迁移 + 后续文案出现」，**不验证虚拟文档内的 DOM 可见性细节**（那是 AIR1 引擎自身的虚拟 DOM 契约，浏览器适配页层面无真实 DOM 可测）。该边界同时写进 gate 报告的 `limitations`。

`summary.pass` 在 AIR1 case 上额外要求 `checks.air1BootPass && air1TextPass && air1PixelPass && air1FlowPass` 全真（`air1FlowPass=null` 不算真）。`--flow-only-original` 已退役：恒产出 `flowOnlyOriginal` fail-closed 条目（`missing-adapter`）且 `summary.pass=false`（exit 1），不跑任何 DOM flow。

阈值集中在 `checks.mjs` 的 `DEFAULT_GATE_THRESHOLDS`（由 `main-screen-gate.mjs` 重导出；recall ≥ 0.98、air1DiffRatioMax ≤ 0.02、air1MeanAbsMax ≤ 4、comparableRatio ≥ 1、重叠 = 0、编造文本 = 0），只准收紧，`--strict` 不放宽，收紧方向由单测钉住。

## 3. 报告字段对齐

门产出 `report.json`（schema `audit-main-screen-visual-gate/1`），每 case 含：

- `sourceTexts`：原版应覆盖文本（已按长度/中文口径筛出 required 子集供 recall 用，全量也留档；采样排除 `#floaters` 容器或 `.floater` 元素内的瞬时飘字文本）；
- `renderedTexts`：Audit 侧 `renderedText` 归一后条目（`snapshotLevel` 注明来源级别）；
- `metrics`：`adapterKind`（`air1` / `missing-adapter`）、`recall`、`missingTexts`、`fabricatedTexts`、`textOverlapCount`/`textOverlaps`、`duplicateRenderedCount`、`totalPixels`/`maskedPixels`（恒 0）/`comparablePixels`/`comparableRatio`（恒 1）、`paintDiffPixels`、`pixelSource`、`degradedSnapshot`、`emptyRenderedText`、`bootError`、`air1PixelDiff`、`flow` 与 `pageErrorsAfterClick`；
- 像素证据：每 case 落盘 `original.png`/`audit.png` 整页帧与 `air1-pixel-diff.json`；compare-sheet 左半画原版、右半画 Audit（每行最多 3 组）；
- `checks`：`recallPass`/`fabricatedPass`/`overlapPass`/`areaPass`/`duplicateTextPass`/`air1BootPass`/`air1TextPass`/`air1PixelPass`/`air1FlowPass` 与 `unverified` 列表；
- `flow`：1280x800 case 上的逐款 AIR1 点击流程结果 `{ flowPass, stepsRun, reason, failed }`（390x844 为 `null`）；`summary` 增加 `flowsTotal`/`flowsPassed` 并要求 `flowsPassed === flowsTotal` 才满足 `summary.pass`（`--games` 子集时 `flowsTotal` 为子集长度）；
- `summary.randomSeed` 口径：测试固定 `Math.random` 种子（20261226）——原版、Audit 与 flow 页面 context 均在 `goto` 前通过 `addInitScript` 注入同一个 mulberry32 PRNG（种子常量见 `main-screen-gate.mjs` 的 `RANDOM_SEED`）。

## 4. 与 AIR1 运行时（`tools/browser-adapter/**`）的对齐清单

- [ ] `window.__auditAdapter` 含 `schema='audit-air1-adapter/1'`、`kind='air1-webgl2'`，首帧呈现后置 `ready=true`，boot 失败时置 `error` 并令 `dataset.auditAdapterState='error'`（门据此判 bootError，不猜）；
- [ ] 每次快照后覆盖写 `renderedText`，条目含 `text`/`rect:[x,y,w,h]`/`source:'webgl'`；
- [ ] WebGL 层画出的每段文字都必须在 `renderedText` 以 `source:'webgl'` 登记（编造拦截只查自画文本）；
- [ ] 读取快照前若提供 `refresh()`，浏览器侧采集会先同步调用 `refresh()` 并重读被替换的 `__auditAdapter` 对象（`collectAir1SnapshotInPage`），保证快照与截图同帧；
- [ ] 不要把调试占位串（`label`/`value`/`cost` 等）进入任何绘制通道——历史事故（编造占位串上屏）正是被编造拦截硬门抓死的，契约合规后此门直接转绿。
