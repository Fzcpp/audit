# M0a 组件模板源码静态审计报告

- 生成日期：`2026-12-26`（默认取运行本地日期 YYYY-MM-DD（同日重复运行 JSON 与 MD 字节完全一致；也可通过 --generated-at 固定））
- 分析游戏（4）：`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`
- 外部游戏根目录（只读解析，未写入游戏源码）：`D:/Projects2027/lowpoly-game/games`
- 方法：纯静态源码词法/模板扫描 + 容错 HTML 骨架解析 + 保守 CSS 规则匹配；仅使用 Node 内置模块，未运行浏览器、未使用动态代码执行、未访问网络

> 所有带 **【估算】** 的节点数、实例数与覆盖率均为静态源码权重外推，不是运行时实测节点数；统一门结论仅为静态预判，须由 M0b 运行时验证。

## 0. 各游戏源码入口、构建映射与版本（只读事实）

| 游戏 | lowpoly entry / HTML | 生产源码入口（映射后） | esbuild build 入口 -> 产物 | 扫描源码目录 / 文件数 | 生产 CSS | Git HEAD commit | 源码目录工作区状态 |
|---|---|---|---|---|---|---|---|
| `clash-royale` | `game.html`（HTML `game.html`；脚本：`demo/game.js?v=32`→`src/main.ts`） | `src/main.ts` | `src/main.ts` -> `demo/game.js` | `src`, `ui` / 9 | `ui/game.css` | `e75e363eb4ff01a8574707dbf6c0f57016a02f76` | 干净（等于 HEAD） |
| `boxhead` | `game.html`（HTML `game.html`；脚本：`ui/core.js?v=8`→`ui/core.js`；`ui/audio.js?v=2`→`ui/audio.js`；`ui/menu.js?v=8`→`ui/menu.js`；`ui/hud.js?v=6`→`ui/hud.js`；`demo/game-demo.js?v=78`→`src/demo/gameDemo.ts`；`ui/touch-controls.js?v=1`→`ui/touch-controls.js`） | `src/demo/gameDemo.ts` | `src/demo/gameDemo.ts` -> `demo/game-demo.js` | `src`, `ui` / 14 | `ui/game.css` | `069f3d250b396cad1d596550fae6286f900abd26` | 干净（等于 HEAD） |
| `brick-breaker` | `index.html`（HTML `index.html`；脚本：`game.js?v=30`→`src/main.ts`） | `src/main.ts` | `src/main.ts` -> `dist/game.js` | `src` / 7 | `styles.css` | `9ca408fc87f88ce580fbf07aa7659b68fa7bb3d6` | 干净（等于 HEAD） |
| `sheep-sheep` | `game.html`（HTML `game.html`；脚本：`game.js?v=648490067f`→`src/main.ts`） | `src/main.ts` | `src/main.ts` -> `dist/game.js` | `src` / 8 | `styles.css` | `df3e7e0db3ba557926805ba12a40b6fcbdcc28d7` | 干净（等于 HEAD） |

- **clash-royale 入口与目录说明**：
  - 顶层 demo/ 是 esbuild 打包输出目录（src/main.ts -> demo/game.js），已作为构建产物排除；生产源码入口为 src/main.ts。
- **boxhead 入口与目录说明**：
  - 顶层 demo/ 是 esbuild 打包输出目录（src/demo/gameDemo.ts -> demo/game-demo.js），已作为构建产物排除；生产源码入口为 src/demo/gameDemo.ts, ui/audio.js, ui/core.js, ui/hud.js, ui/menu.js, ui/touch-controls.js（其中 src/demo/gameDemo.ts 虽位于 src/demo/ 子目录但属于生产源码，予以保留）。

## 1. 生产 innerHTML 赋值点与可静态还原情况（①）

口径说明：只统计生产源码候选文件中的 `.innerHTML =` / `+=` 赋值点（不含读取比较）。恒等式：`总赋值点 = 空串清空 + 可静态还原 HTML 赋值点 + 非字面量无法静态还原赋值点`。`BH.el(tag, cls, html)` 这类在函数体内把形参写进 `innerHTML` 的辅助函数，其内部 sink 计为 1 处参数转发非字面量点，其调用处传入的 HTML 字符串另以 `html-helper` 提取模板（单列，不重复计入 innerHTML 赋值点总数）。

| 游戏 | innerHTML 赋值点总数 | 空串清空 | 非空赋值 | 可静态还原赋值点 | 非字面量无法静态还原 | 非字面量占非空比 | 提取 HTML 片段数（childTemplate） | BH.el 类 helper HTML 调用点 | 背景：createElement / 入口静态元素 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `clash-royale` | 14 | 6 | 8 | 8 | 0 | 0.00%（占总 0.00%） | 11（6） | 0 | 13 次 / 311 个 |
| `boxhead` | 18 | 8 | 10 | 9 | 1 | 10.00%（占总 5.56%） | 24（4） | 3 | 14 次 / 368 个 |
| `brick-breaker` | 11 | 5 | 6 | 6 | 0 | 0.00%（占总 0.00%） | 8（3） | 0 | 9 次 / 323 个 |
| `sheep-sheep` | 4 | 2 | 2 | 2 | 0 | 0.00%（占总 0.00%） | 2（1） | 0 | 7 次 / 156 个 |
| **合计** | **47** | **21** | **26** | **25** | **1** | **3.85%** | **45（14）** | — | — |

非字面量无法静态还原赋值点明细与背景解释：

- `clash-royale`：无非空非字面量未还原点（另有空串清空 6 处，静态上还原为 0 个子节点）。
- `boxhead`：共 1 处非字面量未直接还原点：
  - `ui/core.js:17:25` `e.innerHTML = html`
  - 已识别 HTML 辅助函数 `BH.el`（形参 `html` 第 3 参，定义于 `ui/core.js:14`，内部 innerHTML sink `ui/core.js:17:25`）；全项目调用 10 次，其中参数含静态 HTML 模板 3 处，已提取对应模板并标注 `html-helper`。
- `brick-breaker`：无非空非字面量未还原点（另有空串清空 5 处，静态上还原为 0 个子节点）。
- `sheep-sheep`：无非空非字面量未还原点（另有空串清空 2 处，静态上还原为 0 个子节点）。

静态循环长度（loopBound）可证情况：

- `clash-royale`：childTemplate 6 个，其中静态可证循环长度 5 个（如常量数组 length 或数值 for 上界，均附证据文件与行号），不可静态确定 1 个（`loopBoundEstimate=null`，给保守范围 `lower=1` 与可证上界或 null）。
- `boxhead`：childTemplate 4 个，其中静态可证循环长度 3 个（如常量数组 length 或数值 for 上界，均附证据文件与行号），不可静态确定 1 个（`loopBoundEstimate=null`，给保守范围 `lower=1` 与可证上界或 null）。
- `brick-breaker`：childTemplate 3 个，其中静态可证循环长度 1 个（如常量数组 length 或数值 for 上界，均附证据文件与行号），不可静态确定 2 个（`loopBoundEstimate=null`，给保守范围 `lower=1` 与可证上界或 null）。
- `sheep-sheep`：childTemplate 1 个，其中静态可证循环长度 1 个（如常量数组 length 或数值 for 上界，均附证据文件与行号），不可静态确定 0 个（`loopBoundEstimate=null`，给保守范围 `lower=1` 与可证上界或 null）。

## 2. 三种统计口径 × 三组权重的 Top-10/20/50 覆盖率（②，全部【估算】）

权重公式（骨架元素数 × 实例数；所有方案都是静态【估算】权重）：
- **主估算实例数权重【估算】**：`weight = skeletonElementCount × estimatedInstances；estimatedInstances = loopBoundEstimate !== null ? max(1, loopBoundEstimate) : staticOccurrenceCount`
- **静态出现次数（不加循环外推）【估算】**：`weight = skeletonElementCount × staticOccurrenceCount（每处静态 sink/引用出现计一次，不乘循环次数）`
- **保守循环下界=1【估算】**：`weight = skeletonElementCount × 1（每个源码模板片段只按 1 个实例计，循环下界保守取 1，不外推）`

`tagShapeKey` 只含 tag 序列、忽略静态 class，仅作旧口径虚高对照。实证例：皇战 `<span class="rarity">` 与 `<span class="key">` 的 `tagShapeKey` 都是 `root(span())`，而 `componentShapeKey` 不同（`span.rarity` vs `span.key`）；`<div class="detail-stat">` 与 `<div class="result-stat">` 同为 `root(div(span(),b()))`，`componentShapeKey` 也不同。

### `clash-royale` 三种口径覆盖率【估算】

| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |
|---|---:|---|---|---|
| `templateSourceId`（统一门口径） | 11 | 98.82% / 100.00% / **100.00%** | 98.00% / 100.00% / 100.00% | 96.97% / 100.00% / 100.00% |
| `componentShapeKey`（组件形态对照） | 10 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |
| `tagShapeKey`（旧口径虚高对照） | 7 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |

### `boxhead` 三种口径覆盖率【估算】

| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |
|---|---:|---|---|---|
| `templateSourceId`（统一门口径） | 24 | 87.29% / 96.61% / **100.00%** | 78.57% / 94.29% / 100.00% | 79.10% / 94.03% / 100.00% |
| `componentShapeKey`（组件形态对照） | 16 | 94.07% / 100.00% / **100.00%** | 90.00% / 100.00% / 100.00% | 89.55% / 100.00% / 100.00% |
| `tagShapeKey`（旧口径虚高对照） | 15 | 94.07% / 100.00% / **100.00%** | 90.00% / 100.00% / 100.00% | 89.55% / 100.00% / 100.00% |

### `brick-breaker` 三种口径覆盖率【估算】

| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |
|---|---:|---|---|---|
| `templateSourceId`（统一门口径） | 8 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |
| `componentShapeKey`（组件形态对照） | 4 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |
| `tagShapeKey`（旧口径虚高对照） | 4 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |

### `sheep-sheep` 三种口径覆盖率【估算】

| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |
|---|---:|---|---|---|
| `templateSourceId`（统一门口径） | 2 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |
| `componentShapeKey`（组件形态对照） | 2 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |
| `tagShapeKey`（旧口径虚高对照） | 2 | 100.00% / 100.00% / **100.00%** | 100.00% / 100.00% / 100.00% | 100.00% / 100.00% / 100.00% |

### 合并池（templateSourceId 跨游戏加 gameId 前缀）【估算】

| 统计口径 | 组数 | 主估算【估算】 Top-10 / Top-20 / Top-50 | 静态出现次数不加循环外推【估算】 Top-10 / Top-20 / Top-50 | 保守循环下界=1【估算】 Top-10 / Top-20 / Top-50 |
|---|---:|---|---|---|
| `templateSourceId`（统一门口径） | 45 | 70.04% / 86.92% / **100.00%** | 63.31% / 79.14% / 100.00% | 58.82% / 76.47% / 100.00% |
| `componentShapeKey`（组件形态对照） | 30 | 72.57% / 93.67% / **100.00%** | 67.63% / 89.93% / 100.00% | 65.55% / 88.24% / 100.00% |
| `tagShapeKey`（旧口径虚高对照） | 24 | 75.11% / 97.05% / **100.00%** | 72.66% / 94.96% / 100.00% | 70.59% / 94.12% / 100.00% |

### 非饱和集中度对照（避免 Top-50 组数不足时误读）

当某口径组数 ≤50 时，Top-50 覆盖率机械等于 100%。下表用保守下界权重【估算】展示 Top-1/Top-5 组占比与覆盖 60%/80% 权重所需的最少组数：

| 游戏 | 口径 | 组数 | Top-1 占比【估算】 | Top-5 占比【估算】 | 覆盖 60% 需组数【估算】 | 覆盖 80% 需组数【估算】 |
|---|---|---:|---:|---:|---:|---:|
| `clash-royale` | `templateSourceId` | 11 | 33.33% | 75.76% | 4 | 6 |
| `clash-royale` | `componentShapeKey` | 10 | 33.33% | 75.76% | 4 | 6 |
| `boxhead` | `templateSourceId` | 24 | 28.36% | 64.18% | 4 | 11 |
| `boxhead` | `componentShapeKey` | 16 | 28.36% | 73.13% | 3 | 7 |
| `brick-breaker` | `templateSourceId` | 8 | 21.43% | 78.57% | 4 | 6 |
| `brick-breaker` | `componentShapeKey` | 4 | 28.57% | 100.00% | 3 | 4 |
| `sheep-sheep` | `templateSourceId` | 2 | 80.00% | 100.00% | 1 | 1 |
| `sheep-sheep` | `componentShapeKey` | 2 | 80.00% | 100.00% | 1 | 1 |

## 3. CSS 外部依赖与回退规则实证

主口径：CSS 规则剥离注释（保留行号）并跳过 @keyframes 内部百分比帧；记录 @media mediaQuery。保守匹配按骨架内元素 tag/静态 class 可能匹配判断，并将已知宿主（createElement/className 或 BH.el tag/cls）作为父上下文。主口径排除仅含 * 或 *::before/*::after 的全局重置选择器（rawConservative 另给未排除值）。externalDepCount = externalAncestorClasses + rootStateClasses + nthChildSelectors + pseudoElements + cssVarsUsed 的项数之和。

| 游戏 | CSS 规则数（@media 内 / 总规则） | @keyframes 数（跳过帧块） | 平均外部依赖项数（主口径 / 原始含*重置） | 含伪元素占比（主口径 / 原始） | 含 nth-child 占比 | 含外部祖先类占比 | 含 body.*/html.* 根状态类占比 | 有保守匹配 CSS 规则占比 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `clash-royale` | 528（138） | 9（18 帧块） | 60.4545 / 61.7273 | 45.45% / 100.00% | 27.27% | 100.00% | 27.27% | 100.00% |
| `boxhead` | 353（58） | 16（34 帧块） | 28.75 / 30.6667 | 8.33% / 100.00% | 0.00% | 100.00% | 0.00% | 100.00% |
| `brick-breaker` | 204（36） | 7（15 帧块） | 30.625 / 33.5 | 12.50% / 100.00% | 0.00% | 100.00% | 0.00% | 100.00% |
| `sheep-sheep` | 156（29） | 10（25 帧块） | 14 / 16 | 0.00% / 100.00% | 0.00% | 100.00% | 0.00% | 100.00% |

`+`/`~` 兄弟选择器与 `:has(` 实证计数（基于剥离注释后的选择器解析；`2n+1` 与 `calc(100% + ...)` 不算兄弟组合器）：

| 游戏 | `+` 相邻兄弟组合器次数（规则数） | `~` 一般兄弟组合器次数（规则数） | `:has(` 出现次数（规则数 / 选择器数） | 实际例子 |
|---|---:|---:|---:|---|
| `clash-royale` | 0（0） | 0（0） | 0（0 / 0） | 无 |
| `boxhead` | 0（0） | 0（0） | 0（0 / 0） | 无 |
| `brick-breaker` | 0（0） | 0（0） | 0（0 / 0） | 无 |
| `sheep-sheep` | 0（0） | 0（0） | 0（0 / 0） | 无 |

回退规则含义：若组件 IR 采用单实例快照或拍平节点方案，`+`/`~` 兄弟组合器与 `:has()` 依赖节点间关系，不能简单靠单实例 class 还原。上述实证数字直接来自各游戏生产 CSS；即使计数为 0，也需结合 `:nth-child`、伪元素与外部祖先/状态类结论判断（注意：CSS 中部分 `:nth-child` 作用于宿主根 class，如 `.hand .card:nth-child(n)`，本报告通过 `hostContext` 做了保守纳入，但运行时是否真正命中仍须 M0b 验证）。外部祖先类占比在纯 tag 保守口径下偏高，原因是片段内部的裸 `<span>`/`<b>` 可匹配大量 `.外部容器 span` 后代选择器，属于「静态可能性上界」而非实际命中；实际外部祖先依赖应以 M0b 挂载点与 computed style 采样为准。

## 4. Top 源码模板 ID 清单（③，默认 Top-30，按 templateSourceId 主估算权重排序）

槽位缩写：`T`=TextSlot、`A`=AttrSlot、`C`=ClassSlot、`S`=StyleSlot、`F`=FragmentSlot。节点数与实例数均为【估算】；覆盖节点估算依次给出主估算 / 静态出现次数 / 保守循环下界=1 三档（对应敏感性区间）。

### `clash-royale`（共有 11 个源码 HTML 模板片段，本表列出 11 个，不足 30 全部列出）

| 排名 | templateSourceId（位置） | 骨架元素数 | 估算实例数与依据【估算】 | 覆盖节点估算【估算】（主 / 出现次数 / 下界=1） | 槽位数（T/A/C/S/F） | 外部依赖数（非基线） | 伪元素数 | loopBound 与来源（含证据行） |
|---:|---|---:|---|---|---:|---:|---:|---|
| 1 | `src/main.ts:363:10` | 11 | 2（staticOccurrenceCount=2（循环长度不可静态确定，回退静态出现次数）） | 22 / 22 / 11 | T6/A1/C0/S1/F1（共 9） | 66（规则 60） | 1 | null（不在静态循环体内） |
| 2 | `src/main.ts:212:22` | 2 | 8（loopBoundEstimate=8（静态循环长度，实例估算下限取 max(1, length)）） | 16 / 2 / 2 | T1/A1/C0/S0/F0（共 2） | 64（规则 44） | 1 | 8（源 `let i = 0; i < 8; i += 1`，证据 `src/main.ts:200`） |
| 3 | `src/main.ts:650:21` | 3 | 4（loopBoundEstimate=4（静态循环长度，实例估算下限取 max(1, length)）） | 12 / 3 / 3 | T2/A0/C0/S0/F0（共 2） | 65（规则 65） | 0 | 4（源 `[ ['出牌数', String(result.stats.cardsPlaye`，证据 `src/main.ts:645`） |
| 4 | `src/main.ts:303:21` | 2 | 5（loopBoundEstimate=5（静态循环长度，实例估算下限取 max(1, length)）） | 10 / 2 / 2 | T2/A0/C0/S0/F0（共 2） | 64（规则 67） | 0 | 5（源 `DECK_PRESETS`，证据 `src/core/cards.ts:224`） |
| 5 | `src/main.ts:374:39` | 3 | 2（staticOccurrenceCount=2（循环长度不可静态确定，回退静态出现次数）） | 6 / 6 / 3 | T2/A0/C0/S0/F0（共 2） | 65（规则 65） | 0 | null（源 `stats`，证据 `src/main.ts:345`） |
| 6 | `src/main.ts:618:19` | 3 | 2（staticOccurrenceCount=2（循环长度不可静态确定，回退静态出现次数）） | 6 / 6 / 3 | T0/A0/C0/S0/F0（共 0） | 40（规则 13） | 0 | null（不在静态循环体内） |
| 7 | `src/main.ts:441:19` | 5 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 5 / 5 / 5 | T2/A1/C0/S0/F2（共 5） | 69（规则 93） | 2 | null（不在静态循环体内） |
| 8 | `src/main.ts:624:39` | 1 | 3（loopBoundEstimate=3（静态循环长度，实例估算下限取 max(1, length)）） | 3 / 1 / 1 | T0/A0/C1/S0/F1（共 2） | 51（规则 26） | 0 | 3（源 `[0, 1, 2]`，证据 `src/main.ts:624`） |
| 9 | `src/main.ts:641:49` | 1 | 3（loopBoundEstimate=3（静态循环长度，实例估算下限取 max(1, length)）） | 3 / 1 / 1 | T0/A0/C1/S0/F1（共 2） | 51（规则 26） | 0 | 3（源 `[0, 1, 2]`，证据 `src/main.ts:641`） |
| 10 | `src/main.ts:443:24` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 65（规则 68） | 2 | null（不在静态循环体内） |
| 11 | `src/main.ts:447:19` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 65（规则 68） | 2 | null（不在静态循环体内） |

`clash-royale` 第 k 个实例间分化字段的静态证据示例：
- 形态 `root(b(),small())` 槽位 `preset.name`（TextSlot）：数组元素取样 `preset.name`：5/5 个元素含字面值，5 个不同值，样例 "均衡推进"、"巨人重推"、"野猪速转"、"防守控制"、"气球空袭"
- 形态 `root(b(),small())` 槽位 `preset.note`（TextSlot）：数组元素取样 `preset.note`：5/5 个元素含字面值，5 个不同值，样例 "新手推荐 · 攻守兼备"、"沉底巨人 · 后排跟进"、"快速循环 · 桥头施压"、"先守后攻 · 赚费反击"、"空中重锤 · 死亡炸弹"
- 形态 `root(span.cost(),span.art(img()),span.lvl(),span.name())` 槽位 `opts.hand ? '' : `<span class="rarity">${RARITY_LABEL[card.rarity]}</span>``（FragmentSlot）：内联字符串字面量（三元分支/默认值等）：""、"<span class=\"rarity\">${RARITY_LABEL[card.rarity]}</span>"
- 形态 `root(span.cost(),span.art(img()),span.lvl(),span.name())` 槽位 `opts.hand ? `<span class="key">${(opts.index ?? 0) + 1}</span>` : ''`（FragmentSlot）：内联字符串字面量（三元分支/默认值等）："<span class=\"key\">${(opts.index ?? 0) + 1}</span>"、""
- 形态 `root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),` 槽位 `deck.includes(card.id) ? '已加入当前卡组' : '未加入当前卡组'`（TextSlot）：内联字符串字面量（三元分支/默认值等）："已加入当前卡组"、"未加入当前卡组"
- 形态 `root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),` 槽位 `stats.map(([label, value]) => `<div class="detail-stat"><span>${label}</span><b>${value}</b></div>`).join('')`（FragmentSlot）：内联字符串字面量（三元分支/默认值等）："<div class=\"detail-stat\"><span>${label}</span><b>${value}</b></div>"、""

### `boxhead`（共有 24 个源码 HTML 模板片段，本表列出 24 个，不足 30 全部列出）

| 排名 | templateSourceId（位置） | 骨架元素数 | 估算实例数与依据【估算】 | 覆盖节点估算【估算】（主 / 出现次数 / 下界=1） | 槽位数（T/A/C/S/F） | 外部依赖数（非基线） | 伪元素数 | loopBound 与来源（含证据行） |
|---:|---|---:|---|---|---:|---:|---:|---|
| 1 | `ui/menu.js:94:9` | 2 | 18（loopBoundEstimate=18（静态循环长度，实例估算下限取 max(1, length)）） | 36 / 2 / 2 | T2/A0/C0/S0/F0（共 2） | 39（规则 30） | 1 | 18（源 `BH.LEVELS`，证据 `ui/core.js:53`） |
| 2 | `ui/hud.js:347:14` | 19 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 19 / 19 / 19 | T0/A0/C0/S0/F0（共 0） | 33（规则 13） | 0 | null（不在静态循环体内） |
| 3 | `ui/hud.js:355:12` | 16 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 16 / 16 / 16 | T0/A0/C0/S0/F0（共 0） | 42（规则 28） | 0 | null（不在静态循环体内） |
| 4 | `ui/menu.js:73:9` | 3 | 4（loopBoundEstimate=4（静态循环长度，实例估算下限取 max(1, length)）） | 12 / 3 / 3 | T2/A1/C0/S0/F0（共 3） | 41（规则 36） | 1 | 4（源 `BH.CHARS`，证据 `ui/core.js:46`） |
| 5 | `ui/core.js:122:14` | 1 | 7（loopBoundEstimate=7（静态循环长度，实例估算下限取 max(1, length)）） | 7 / 2 / 1 | T0/A4/C0/S0/F0（共 4） | 24（规则 4） | 0 | 7（源 `var i = 7; i >= 1; i--`，证据 `ui/core.js:121`） |
| 6 | `ui/core.js:124:12` | 2 | 2（staticOccurrenceCount=2（循环长度不可静态确定，回退静态出现次数）） | 4 / 4 / 2 | T0/A1/C0/S0/F1（共 2） | 30（规则 17） | 0 | null（不在静态循环体内） |
| 7 | `ui/hud.js:98:40` | 3 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 3 / 3 / 3 | T2/A0/C0/S0/F0（共 2） | 32（规则 19） | 0 | null（源 `p.weapons`，证据 `ui/hud.js:97`） |
| 8 | `ui/core.js:75:11` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 9 | `ui/core.js:77:11` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 10 | `ui/core.js:81:11` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 11 | `ui/menu.js:174:33` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T2/A0/C0/S0/F0（共 2） | 33（规则 13） | 0 | null（不在静态循环体内） |
| 12 | `ui/core.js:73:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 13 | `ui/core.js:74:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 14 | `ui/core.js:76:13` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 15 | `ui/core.js:78:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 16 | `ui/core.js:79:14` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 17 | `ui/core.js:80:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 24（规则 4） | 0 | null（不在静态循环体内） |
| 18 | `ui/core.js:84:12` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F1（共 1） | 30（规则 15） | 0 | null（不在静态循环体内） |
| 19 | `ui/hud.js:161:13` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T2/A0/C0/S0/F0（共 2） | 33（规则 13） | 0 | null（不在静态循环体内） |
| 20 | `ui/hud.js:188:16` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 24（规则 6） | 0 | null（不在静态循环体内） |
| 21 | `ui/hud.js:188:7` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F2（共 3） | 25（规则 7） | 0 | null（不在静态循环体内） |
| 22 | `ui/hud.js:189:54` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 26（规则 6） | 0 | null（不在静态循环体内） |
| 23 | `ui/menu.js:172:17` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 33（规则 13） | 0 | null（不在静态循环体内） |
| 24 | `ui/menu.js:333:38` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 29（规则 9） | 0 | null（不在静态循环体内） |

`boxhead` 第 k 个实例间分化字段的静态证据示例：
- 形态 `root(div.b-main())` 槽位 `(label ? '<div class="b-lbl">' + label + '</div>' : '')`（FragmentSlot）：内联字符串字面量（三元分支/默认值等）："<div class=\"b-lbl\">"、"</div>"、""
- 形态 `root(div.b-main())` 槽位 `(key != null ? '<kbd>' + key + '</kbd>' : '')`（FragmentSlot）：内联字符串字面量（三元分支/默认值等）："<kbd>"、"</kbd>"、""
- 形态 `root(b())` 槽位 `nu.name.replace(/（.*?）/g, '').replace(/^新武器[：:]/, '').replace('强化：', ' · ')`（TextSlot）：内联字符串字面量（三元分支/默认值等）：""、"强化："、" · "
- 形态 `root(path())` 槽位 `(i > 4 ? '#7a1511' : '#c22b22')`（AttrSlot）：内联字符串字面量（三元分支/默认值等）："#7a1511"、"#c22b22"
- 形态 `root(span.tag(),img(),span.nm())` 槽位 `(key === 'p1' ? 'P1' : 'P2')`（TextSlot）：内联字符串字面量（三元分支/默认值等）："p1"、"P1"、"P2"
- 形态 `root(span.tag(),img(),span.nm())` 槽位 `c.id`（AttrSlot）：数组元素取样 `c.id`：4/4 个元素含字面值，4 个不同值，样例 "swat"、"gijoe"、"bond"、"bambo"

### `brick-breaker`（共有 8 个源码 HTML 模板片段，本表列出 8 个，不足 30 全部列出）

| 排名 | templateSourceId（位置） | 骨架元素数 | 估算实例数与依据【估算】 | 覆盖节点估算【估算】（主 / 出现次数 / 下界=1） | 槽位数（T/A/C/S/F） | 外部依赖数（非基线） | 伪元素数 | loopBound 与来源（含证据行） |
|---:|---|---:|---|---|---:|---:|---:|---|
| 1 | `src/main.ts:531:24` | 3 | 2（loopBoundEstimate=2（静态循环长度，实例估算下限取 max(1, length)）） | 6 / 3 / 3 | T4/A0/C0/S0/F0（共 4） | 28（规则 24） | 1 | 2（源 `LEVELS`，证据 `src/levels.ts:57`） |
| 2 | `src/main.ts:333:26` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T3/A0/C0/S0/F0（共 3） | 41（规则 29） | 0 | null（源 `entries`，证据 `src/main.ts:327`） |
| 3 | `src/main.ts:340:26` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T1/A0/C0/S0/F0（共 1） | 41（规则 29） | 0 | null（不在静态循环体内） |
| 4 | `src/main.ts:457:23` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T0/A0/C0/S0/F0（共 0） | 36（规则 25） | 0 | null（不在静态循环体内） |
| 5 | `src/main.ts:464:21` | 2 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 2 / 2 / 2 | T3/A0/C0/S0/F0（共 3） | 36（规则 25） | 0 | null（源 `list`，证据 `src/main.ts:453`） |
| 6 | `src/main.ts:690:9` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 21（规则 6） | 0 | null（不在静态循环体内） |
| 7 | `src/main.ts:692:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 21（规则 6） | 0 | null（不在静态循环体内） |
| 8 | `src/main.ts:693:11` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T0/A0/C0/S0/F0（共 0） | 21（规则 6） | 0 | null（不在静态循环体内） |

`brick-breaker` 第 k 个实例间分化字段的静态证据示例：
- 形态 `root(span.level-num(),span.level-name(),span.level-stars())` 槽位 `String(index + 1).padStart(2, '0')`（TextSlot）：内联字符串字面量（三元分支/默认值等）："0"
- 形态 `root(span.level-num(),span.level-name(),span.level-stars())` 槽位 `level.name`（TextSlot）：数组元素取样 `level.name`：2/2 个元素含字面值，2 个不同值，样例 "霓虹序曲"、"全面过载"
- 形态 `root(span.level-num(),span.level-name(),span.level-stars())` 槽位 `'★'.repeat(stars)`（TextSlot）：内联字符串字面量（三元分支/默认值等）："★"
- 形态 `root(span.level-num(),span.level-name(),span.level-stars())` 槽位 `'☆'.repeat(3 - stars)`（TextSlot）：内联字符串字面量（三元分支/默认值等）："☆"
- 形态 `root(span(),b())` 槽位 `String(index + 1).padStart(2, '0')`（TextSlot）：内联字符串字面量（三元分支/默认值等）："0"
- 形态 `root(span(),b())` 槽位 `leaderTab === 'campaign' ? `第 ${entry.stage + 1} 关` : `第 ${entry.stage} 波``（TextSlot）：内联字符串字面量（三元分支/默认值等）："campaign"、"第 ${entry.stage + 1} 关"、"第 ${entry.stage} 波"

### `sheep-sheep`（共有 2 个源码 HTML 模板片段，本表列出 2 个，不足 30 全部列出）

| 排名 | templateSourceId（位置） | 骨架元素数 | 估算实例数与依据【估算】 | 覆盖节点估算【估算】（主 / 出现次数 / 下界=1） | 槽位数（T/A/C/S/F） | 外部依赖数（非基线） | 伪元素数 | loopBound 与来源（含证据行） |
|---:|---|---:|---|---|---:|---:|---:|---|
| 1 | `src/main.ts:117:22` | 4 | 4（loopBoundEstimate=4（静态循环长度，实例估算下限取 max(1, length)）） | 16 / 4 / 4 | T4/A0/C0/S0/F0（共 4） | 15（规则 21） | 0 | 4（源 `LEVELS`，证据 `src/config.ts:94`） |
| 2 | `src/main.ts:354:35` | 1 | 1（staticOccurrenceCount=1（循环长度不可静态确定，回退静态出现次数）） | 1 / 1 / 1 | T1/A0/C0/S0/F0（共 1） | 13（规则 5） | 0 | null（不在静态循环体内） |

`sheep-sheep` 第 k 个实例间分化字段的静态证据示例：
- 形态 `root(span.dot())` 槽位 `win ? '加入羊群' : '挑战失败'`（TextSlot）：内联字符串字面量（三元分支/默认值等）："加入羊群"、"挑战失败"
- 形态 `root(span.badge(),span.glyph(),strong(),small())` 槽位 `level.badge`（TextSlot）：数组元素取样 `level.badge`：4/4 个元素含字面值，4 个不同值，样例 "热身"、"地狱"、"噩梦"、"传说"
- 形态 `root(span.badge(),span.glyph(),strong(),small())` 槽位 `LEVEL_GLYPHS[index] \|\| '◆'`（TextSlot）：内联字符串字面量（三元分支/默认值等）："◆"
- 形态 `root(span.badge(),span.glyph(),strong(),small())` 槽位 `level.name`（TextSlot）：数组元素取样 `level.name`：4/4 个元素含字面值，4 个不同值，样例 "第一关 · 新手羊圈"、"第二关 · 羊群地狱"、"第三关 · 层层深渊"、"第四关 · 终极羊群"

## 5. M0a 静态预判结论（④，统一门）

统一门规则：**最保守权重口径**（三组权重方案中 Top-50 `templateSourceId` 覆盖率的最小值）**≥60%** 判 `静态支持继续组件 IR（待 M0b 运行时验证）`，**<50%** 判 `建议收缩为 reconcile+实例合批轻量路线`，**50–60%** 判 `灰区需权衡`。阈值判断使用未四舍五入比值。同时给出 `componentShapeKey` 口径对照。

| 游戏 / 范围 | Top-50 templateSourceId 三组权重覆盖率（主估算 / 出现次数 / 下界=1）【估算】 | 最保守 Top-50 覆盖率【估算】（达到最小的方案） | templateSourceId 统一门判定 | componentShapeKey 最保守 Top-50 对照【估算】（同阈值对照判定） |
|---|---|---|---|---|
| `clash-royale` | 100.00% / 100.00% / 100.00% | **100.00%**（`estimated`, `occurrence`, `lowerBound`） | **静态支持继续组件 IR（待 M0b 运行时验证）**（`continue-component-ir`） | 100.00%（静态支持继续组件 IR（待 M0b 运行时验证）） |
| `boxhead` | 100.00% / 100.00% / 100.00% | **100.00%**（`estimated`, `occurrence`, `lowerBound`） | **静态支持继续组件 IR（待 M0b 运行时验证）**（`continue-component-ir`） | 100.00%（静态支持继续组件 IR（待 M0b 运行时验证）） |
| `brick-breaker` | 100.00% / 100.00% / 100.00% | **100.00%**（`estimated`, `occurrence`, `lowerBound`） | **静态支持继续组件 IR（待 M0b 运行时验证）**（`continue-component-ir`） | 100.00%（静态支持继续组件 IR（待 M0b 运行时验证）） |
| `sheep-sheep` | 100.00% / 100.00% / 100.00% | **100.00%**（`estimated`, `occurrence`, `lowerBound`） | **静态支持继续组件 IR（待 M0b 运行时验证）**（`continue-component-ir`） | 100.00%（静态支持继续组件 IR（待 M0b 运行时验证）） |
| **合并池 overall** | 100.00% / 100.00% / 100.00% | **100.00%**（`estimated`, `occurrence`, `lowerBound`） | **静态支持继续组件 IR（待 M0b 运行时验证）**（`continue-component-ir`） | 100.00%（静态支持继续组件 IR（待 M0b 运行时验证）） |

### 诚实解读与逐游戏结论

- **`clash-royale`**：统一门机械判定为 **静态支持继续组件 IR（待 M0b 运行时验证）**（最保守 Top-50 `templateSourceId` 覆盖率 100.00%）。但必须注意：该游戏 `templateSourceId` 源码模板组数只有 11 个（≤50，Top-50 已囊括全部源码模板组，故 Top-50=100% 属于组数饱和而非运行集中）；非饱和对照下最保守 Top-10 / Top-20 覆盖率分别为 96.97% / 100.00%【估算】，保守下界权重下 Top-1/Top-5 组占比分别为 33.33% / 75.76%，覆盖 60% 权重最少需 4 个源码模板组、覆盖 80% 最少需 6 个。非空 innerHTML 中非字面量占比 0.00%，`createElement` 调用 13 处、入口 HTML 静态元素 311 个（后两者不在 innerHTML 分母内）。因此该机械判定**不构成单独推进组件 IR 的充分证据**，应与 Top-10/20、componentShapeKey 对照及 M0b 运行时全量 DOM 采样合并决策。
- **`boxhead`**：统一门机械判定为 **静态支持继续组件 IR（待 M0b 运行时验证）**（最保守 Top-50 `templateSourceId` 覆盖率 100.00%）。但必须注意：该游戏 `templateSourceId` 源码模板组数只有 24 个（≤50，Top-50 已囊括全部源码模板组，故 Top-50=100% 属于组数饱和而非运行集中）；非饱和对照下最保守 Top-10 / Top-20 覆盖率分别为 78.57% / 94.03%【估算】，保守下界权重下 Top-1/Top-5 组占比分别为 28.36% / 64.18%，覆盖 60% 权重最少需 4 个源码模板组、覆盖 80% 最少需 11 个。非空 innerHTML 中非字面量占比 10.00%，`createElement` 调用 14 处、入口 HTML 静态元素 368 个（后两者不在 innerHTML 分母内）。因此该机械判定**不构成单独推进组件 IR 的充分证据**，应与 Top-10/20、componentShapeKey 对照及 M0b 运行时全量 DOM 采样合并决策。
- **`brick-breaker`**：统一门机械判定为 **静态支持继续组件 IR（待 M0b 运行时验证）**（最保守 Top-50 `templateSourceId` 覆盖率 100.00%）。但必须注意：该游戏 `templateSourceId` 源码模板组数只有 8 个（≤50，Top-50 已囊括全部源码模板组，故 Top-50=100% 属于组数饱和而非运行集中）；非饱和对照下最保守 Top-10 / Top-20 覆盖率分别为 100.00% / 100.00%【估算】，保守下界权重下 Top-1/Top-5 组占比分别为 21.43% / 78.57%，覆盖 60% 权重最少需 4 个源码模板组、覆盖 80% 最少需 6 个。非空 innerHTML 中非字面量占比 0.00%，`createElement` 调用 9 处、入口 HTML 静态元素 323 个（后两者不在 innerHTML 分母内）。因此该机械判定**不构成单独推进组件 IR 的充分证据**，应与 Top-10/20、componentShapeKey 对照及 M0b 运行时全量 DOM 采样合并决策。
- **`sheep-sheep`**：统一门机械判定为 **静态支持继续组件 IR（待 M0b 运行时验证）**（最保守 Top-50 `templateSourceId` 覆盖率 100.00%）。但必须注意：该游戏 `templateSourceId` 源码模板组数只有 2 个（≤50，Top-50 已囊括全部源码模板组，故 Top-50=100% 属于组数饱和而非运行集中）；非饱和对照下最保守 Top-10 / Top-20 覆盖率分别为 100.00% / 100.00%【估算】，保守下界权重下 Top-1/Top-5 组占比分别为 80.00% / 100.00%，覆盖 60% 权重最少需 1 个源码模板组、覆盖 80% 最少需 1 个。非空 innerHTML 中非字面量占比 0.00%，`createElement` 调用 7 处、入口 HTML 静态元素 156 个（后两者不在 innerHTML 分母内）。因此该机械判定**不构成单独推进组件 IR 的充分证据**，应与 Top-10/20、componentShapeKey 对照及 M0b 运行时全量 DOM 采样合并决策。
- **总体合并池**：统一门机械判定为 **静态支持继续组件 IR（待 M0b 运行时验证）**（最保守 Top-50 `templateSourceId` 覆盖率 100.00%，组数 45）；非饱和最保守 Top-10 / Top-20 覆盖率分别为 58.82% / 76.47%【估算】；逐游戏分布：支持组件 IR 4 款、灰区 0 款、建议收缩 0 款。合并池同样存在 Top-50 组数饱和度，且各游戏 innerHTML 覆盖的 DOM 份额与非字面量比例差异很大，建议按游戏分别决策并以 M0b 实测为最终门禁。

## 6. 方法局限说明（必读）

- 静态解析不能替代 M0b 运行时 MutationObserver 与调用栈采样；源码静态出现次数不等于界面实际打开频次与驻留时长。
- Top-50 在组数 ≤50 时必然饱和为 100%，必须结合 Top-10/Top-20、Top-1/Top-5 与 nToCover60/80 以及非 innerHTML DOM 占比解读。
- innerHTML 仅覆盖 DOM 来源的一部分；大量界面由入口 HTML 静态元素或 createElement/className/textContent 构建（见各游戏 contextStats）。
- HTML 非字面量拼接或跨函数动态变量拼接占比高的游戏，静态还原存在盲区，须重点在 M0b 实测。
- CSS 匹配是保守可能匹配而非 computed-style 精确命中；动态 class、伪类状态与外部挂载链需运行时验证。
- **M0b 必测项**：用运行时 MutationObserver 记录真实插入/更新的 DOM 子树与节点数，用调用栈采样归因到源码模板位置（映射 sourcemap 或包装 innerHTML setter / insertAdjacentHTML / createElement），按界面真实路径（菜单、对局、结算、弹窗等）与多尺寸采样，得出真实实例数权重下的 Top-N 覆盖率；重点复核本报告标记的非字面量点（见第 1 节位置）与 `html-helper` 动态参数、跨文件 helper 模板复用（如一个卡片 innerHTML 模板同时服务手牌/收藏/卡组槽，静态未把各调用循环相乘而按静态出现次数保守计入）。
- **git 版本说明**：报告中的 commit 为只读 `git -C <gameDir> rev-parse HEAD` 输出；若「源码目录工作区状态」列显示有未提交改动，则分析源码包含工作区未提交内容，不完全等于该 SHA（本审计中 boxhead 若有 `M demo/game-demo.js` 属于已排除的打包产物，源码目录干净状态以表格列为准）。

