# Audit 适配页 renderedText 接口契约（主界面视觉门）

本文件是 `tools/visual-regression/main-screen-gate.mjs` 与 Audit 适配页运行时（M492 并行实现 `tools/browser-adapter/**`）之间的最小接口约定。视觉门对运行时的要求只有两件事：**boot 就绪信号**与**最终呈现文字清单 `renderedText`**。其余（怎么画、用什么画）视觉门不关心。

## 1. boot 就绪信号（硬要求）

适配页加载后须在 `window.__auditAdapter` 暴露：

```js
window.__auditAdapter = {
  ready: false, // 初始化完成且首帧已呈现后置 true
  // ...其余字段自由
};
```

- 视觉门打开 Audit 页后等待 `window.__auditAdapter && ready === true`，超时 25s（`bootTimeoutMs`，阈值表内可查）。
- 超时、或 `ready === false` 且一直不置真、或页面直接白屏：该 case 直接判 fail（`bootError` 写进报告），不再做任何文本/像素判定（避免对着白屏算像素）。

> 依据：现有测试全部通过却漏过渲染事故，根因之一是没有「适配页是否真的起来了」的硬信号。此信号与 M492 当前实现保持兼容：没有它，门只能判 fail，不能判 pass。

## 2. renderedText（推荐契约：期望 M492 实现）

运行时在每次快照后（即一帧渲染完成、参数文如下）把**最终在画面上呈现出来的全部文字**汇总写到：

```js
window.__auditAdapter.renderedText = [
  { text: '皇室战争', rect: [x, y, w, h], source: 'dom' },
  { text: '开始游戏', rect: [x, y, w, h], source: 'webgl' },
  // ...
];
```

字段口径：

| 字段 | 含义 | 约定 |
| --- | --- | --- |
| `text` | 该段文字的原文（不含浏览器拼出的空白） | 与原版 DOM 文本节点口径一致即可；视觉门内部会折叠空白再比较 |
| `rect` | `[x, y, w, h]` | 视口 CSS 像素坐标（与 `getBoundingClientRect` 同一坐标系），DPR=1 口径（门以 deviceScaleFactor=1 采集，运行时按实际布局坐标上报即可，门不会再缩放） |
| `source` | 谁画的 | `'webgl'` = 适配层自己在 WebGL 画布上画的文字；`'dom'` = 留给浏览器原生 DOM 画的文字。两者都必须上报——门要区分「WebGL 自画文本是否编造」与「DOM 留画文本是否完整」 |
| `occluded` | 中心是否被无关不透明元素遮挡（可选） | `true` 表示该文字外接矩形虽与上方模态卡文字几何相交，但中心被覆盖层压住、屏幕像素并不重叠。门在 `countTextOverlaps` 中豁免 `occluded:true` 项参与的重叠对（任一项为 `true` 即跳过该对），**但 recall 仍照常要求其出现**（不许靠删掉文字躲重叠），recallMin=0.98 等阈值不放宽 |

上报时机：每次快照完成（布局+绘制落定）后覆盖写整个数组，不增量追加。粒度：一段连续文本一个条目即可（按视觉行/逻辑块均可）；同一文字被两个通道各画一遍时允许重复条目，门的重叠检查对「同文且 rect 几乎全等」去重。

M492 不需要为门做任何渲染让步：`renderedText` 只是把运行时**本来就知道**的「画了什么、在哪画」如实登记出来，供门做离线比对。

## 3. 门的降级回退（未实现契约时的行为）

M492 接入第 2 节契约之前，门会自动回退，口径在报告 `limitations` 与每 case 的 `degradedSnapshot` 中如实标注：

1. 级 1：`window.__auditAdapter.renderedText`（本契约）——严格判定；
2. 级 2a：`drawnTextRuns` / `textRuns` / `drawnTexts`（旧接口名，元素含 `text` 与 `rect` 或可推导）——与级 1 同等严格（`source==='webgl'` 的条目同样过编造拦截）；
3. 级 2b：文档中未隐藏的可见 DOM 文字 + `drawnTexts`（若有）合并——标记 `degradedSnapshot=true`；
4. 级 2c：只有 DOM 全量文字——`degradedSnapshot=true`。

`degradedSnapshot=true` 时：recall / 编造文本 / 重叠三项文本硬检查标 `unverified`，且默认**不**计为 pass（`summary.pass` 要求无降级 case，或运行者显式传 `--allow-degraded-snapshot` 单独放行并在报告留痕）。像素检查（掩码像素比对）照常严格执行——降级只降文本证据，不降像素证据。

## 4. 报告字段对齐

门产出 `report.json`（schema `audit-main-screen-visual-gate/1`），每 case 含：

- `sourceTexts`：原版应覆盖文本（已按长度/中文口径筛出 required 子集供 recall 用，全量也留档）；
- `renderedTexts`：Audit 侧实际采集到的最终呈现文本（ whatever 级别拿到的都原样留档，`snapshotLevel` 字段注明来源级别）；
- `metrics`：`recall`、`missingTexts`、`fabricatedTexts`、`textOverlapCount`/`textOverlaps`、`totalPixels`/`maskedPixels`/`comparablePixels`/`comparableRatio`（并列兼容字段 `comparableAreaRatio`）、`paintDiffPixels`/`paintRatio`/`blobMax`、`pixelSource`、`degradedSnapshot`、`bootError`、`flow` 与 `pageErrorsAfterClick`；
- 像素比对口径（M500 非空像素门）：每 case 保留带 3D 背景的完整截图 `original.png`/`audit.png`（供人审与 compare-sheet，compare-sheet 左半画 `pair.left` 原版、右半画 `pair.right` Audit，每行最多 3 组），另在两边 `performance.now() >= 3600` 对齐页面时间轴后，同法将原游戏 `<canvas>`（跳过 `zIndex >= 2147483000` 或 `id="audit-ui-canvas"` 的覆盖层 canvas）与 `#floaters, .floater` 临时设为 `visibility:hidden !important`（保留布局占位，不动 body/html 背景），截图存为 `original-ui.png`/`audit-ui.png` 后立即恢复原 `visibility`（原为空则 `removeProperty`）。像素差在 `original-ui.png` vs `audit-ui.png` 上计算，`maskRects` 仅含 Audit 页 `#audit-ui-badge` 的实际 `getBoundingClientRect`（不存在则为 `[]`）；`canvasMaskRects` 仅留档参考不再作为像素掩码。
- 可比面积硬门：导出常量 `MIN_COMPARABLE_AREA_RATIO = 0.5`，`evaluateCaseGate` 要求 `comparableRatio`（或兼容字段 `comparableAreaRatio`）有限且 `>= 0.5`（`DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio` 同步收紧为 0.5，只准调高不准调低；即使调用方传更低 `thresholds` 也压不破 0.5 硬地板），低于 0.5 直接 fail 并写 reason「可比像素面积占比 < 0.5（疑似全屏掩码空门）」，杜绝全屏 canvas 掩码 0 像素空过。
- `checks`：五项硬检查逐项 pass/fail 与 `unverified` 列表；
- `flow`：1280x800 case 上的逐款点击流程结果 `{ flowPass, stepsRun, reason, failed }`（390x844 为 `null`）；`summary` 增加 `flowsTotal`/`flowsPassed` 并要求 `flowsPassed === flowsTotal` 才满足 `summary.pass`（`--games` 子集时 `flowsTotal` 为子集长度）；每步点击前检查目标未 `disabled` 且不在 `[inert]` 内，候选点（几何中心 + 内缩 12% 的 3×3 网格点）经 `document.elementFromPoint` 只接受命中目标或其子孙的点（自动避开 Audit 徽标等局部覆盖层），全部被外部元素遮挡时该步 fail-closed 不点击并在 `reason` 写明 `blockedBy`；可见性断言沿 `parentElement` 祖先链检查 `hidden`/`display:none`/`visibility:hidden`（`ancestorHidden`）；
- `summary.randomSeed` 口径：测试固定 `Math.random` 种子（20261226）以消除开局随机数差异——原版、Audit 与 flow 页面 context 均在 `goto` 前通过 `addInitScript` 注入同一个 mulberry32 PRNG（种子常量见 `main-screen-gate.mjs` 的 `RANDOM_SEED`）。
- 瞬时飘字采样排除：与 3D canvas 背景一致，采样排除 `#floaters` 容器或 `.floater` 元素内的文本节点（`#floaters, .floater`，原因是 random-dice 主菜单背景实时 AI 对战飘字由 rAF 帧时间推进、约 780ms 存活期，两次独立采样时刻飘字内容不同属正常动画噪声而非渲染缺失）。此排除同样作用于原版 `sourceTexts` 与降级 DOM 文本采集；`recallMin=0.98`、像素、重叠等所有阈值保持不变。
- `--flow-only-original`：只对每款原版入口跑 `flow-cases.mjs` 的 `FLOW_CASES` 点击流程断言（跳过像素比对/截图），报告顶层写 `flowOnlyOriginal` 数组与 `summary.flowsTotal`/`flowsPassed`/`pass`，`flowsPassed === flowsTotal` 时退出码 0 否则 1（用于先在原版证明 flow 断言本身 9/9 成立）。

阈值集中在 `checks.mjs` 的 `DEFAULT_GATE_THRESHOLDS`（由 `main-screen-gate.mjs` 重导出；recall ≥ 0.98、paintRatio ≤ 0.08、blobMax ≤ 2500、comparableRatio ≥ 0.5、重叠 = 0、编造文本 = 0），只准收紧，`--strict` 不放宽，收紧方向由单测钉住。

## 5. 与 M492 的对齐清单（给实现者）

- [ ] `window.__auditAdapter.ready` 在首帧呈现后置 true，boot 失败时保持 false 或抛错（门据此判 bootError，不猜）；
- [ ] 每次快照后覆盖写 `renderedText`，条目含 `text`/`rect:[x,y,w,h]`/`source`（webgl/dom 二选一必填）；
- [ ] WebGL 层画出的每段文字都必须在 `renderedText` 以 `source:'webgl'` 登记（编造拦截只查 WebGL 自画文本，DOM 留画文本不在此列）；
- [ ] DOM 留画的文字在快照后从 live DOM 读回登记 `source:'dom'`（rect 用 `getBoundingClientRect`）；
- [ ] 不要把调试占位串（`label`/`value`/`cost` 等）进入任何绘制通道——历史事故（编造占位串上屏）正是被编造拦截硬门抓死的，契约合规后此门直接转绿。
