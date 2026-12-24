# M57 golden-compare 官方口径对齐与自检报告

> 证据标签遵循 `audit/AGENTS.md`：【代码实证】= 静态源码核实；【浏览器实测】= 腾讯云 Chromium 实测；【未证实待验】= 未在本任务覆盖的场景。
> 只读基线：`D:/Projects2027/lowpoly-game/typora-wt-audit`，commit `c8b2f0486828f30492b4a9345bcd1f486a4a868e`（`c8b2f04`）。
> 本任务没有修改任何 scope 外文件，没有修改 `typora-wt-audit` 或 `games/*`，没有在 Windows 本机启动任何浏览器。

## 1. 交付物清单

| 路径（相对 `audit/`） | 说明 |
|---|---|
| `tools/golden-compare/compare-metrics.mjs` | 纯 JS ESM 核心模块（零 `node:*` 导入、零外部包依赖、无 `eval(`/`new Function`、不修改输入原图）；导出 `computePaintBlob`、`computeInkShift`、`computeInkMass`（含 `inkMassOf`/`inkBackgroundOf`）、`compareBoxTree`、`evaluateGolden`、`resolveThresholds` 等 |
| `tools/golden-compare/run-golden-compare.mjs` | CLI：离线 `--reference --golden --candidate --boxes --out`；远端可选 `--capture-url --candidate-boxes-from-page`（支持 `--perturb`）。Windows 本机硬性拒绝启动浏览器（退出码 2） |
| `tools/golden-compare/remote-browser-suite.mjs` | 腾讯云远端 Chromium 自检套件（单 Chromium 实例、每个测试独立 `context` 用完即 `close()`、整轮结束 `browser.close()`） |
| `tools/golden-compare/run-remote-selftest.mjs` | 本机 ssh/scp 编排器（仅传文件、跑远端脚本、拉回证据，`finally` 中 `rm -rf` 远端临时目录并核查进程） |
| `tools/golden-compare/verify-against-official-cache.mjs` | 纯 Node 离线回放核验：把官方留存的 `render-golden` 真实产物与我们的纯函数逐项比对 |
| `test/golden-compare/compare-metrics.test.mjs` | 纯 Node 单测（注入真实 `pixelmatch` / `pngjs`，覆盖任务 ①②③④ + ink/inkMass/mode 口径） |
| `test/golden-compare/run-golden-compare.test.mjs` | CLI 参数、LF 契约、离线对拍与 Windows 禁浏览器护栏测试 |
| `reports/golden-selftest/` | 本报告、`official-cache-replay.json`（164 例逐条明细）、`remote-results.json`（远端原始结果）、`remote-run-status.json`、`remote-artifacts/`（参考图、正例与各负例 PNG/盒表/CLI 报告） |

## 2. 官方口径逐行对齐说明【代码实证】

### 2.1 `render-golden.mjs` 的计算顺序（关键：顺序错了结果就对不上）

官方 `tools/render-golden.mjs` 的执行顺序如下，`computePaintBlob` 严格按此顺序实现（且内部克隆像素，不改调用方数据）：

1. **先算 ink（剖面位移，`:245-267`）与 inkMass（墨重，`:279-338`）——此时图片尚未做任何遮罩**
   - 这就是为什么在 `evaluateGolden` 里我们先调用 `computeInkShift` / `computeInkMass`，再调用 `computePaintBlob`。
2. **`mask(actual); mask(expected)`（`:339-340`，函数体在 `:138-154`）——无条件执行**
   - 遍历 **`--golden` 参数传入文件的 `golden.nodes`**（即 `config.golden`，`:117` 传给渲染器的同一份 JSON），对每个 `node.textRects` 的 `[x,y,w,h]`：
     `Math.round` 四值，`pad = 1`，把 `[x-1, y-1]` 到 `[x+w+1, y+h+1)` 裁剪到 `[0,W)×[0,H)` 内的像素在两张图都涂成 `(255,255,255,255)`。
   - **关键事实 A**：`mask()` 不受 `config.text`（`--text` / `--no-text`）控制！即使 `--no-text`，只要 `--golden` 表带 `textRects`，文本像素照样被涂白。
   - **关键事实 B**：`shiftWorst` 的循环（`:250`）遍历的也是 **`--golden` 文件的 `nodes`**，不是 `golden/<case>.json`。而 `conformance-typora.mjs:117` 调用 `render-golden` 时传的是 `--golden out/runtime/<id>.json`——运行时表**没有 `textRects`**（实测 `typora/out/runtime` 167 个 JSON 里 `textRects` 非空的节点数为 **0**）。因此官方 `conformance-typora` 跑出来的 `shiftWorst` 恒为 0、`mask()` 恒不遮文字（已在主仓 164 份 `render-cache.json` 中实证 `shiftWorst === 0` 占 **164/164**）。详见 §5 的漏放实证与我们的 `mode` 设计。
3. **可选 `--mask <path>` 节点整盒涂白（`:343-360`）**
   - 在 `--golden` 表 `nodes` 里按 `node.path === maskPath` 找节点，对其 `node.rect` 做 `Math.round`、**无 pad** 涂白（两边都涂）。注意这里用 `rect`，而 `compareBoxes` 用 `layout`。
4. **强梯度边缘涂白 `edge`（`:362-393`）**
   - 在已完成上面涂白的 `expected` 上扫描每个 `(x,y)`，只检查**右邻 `(x+1,y)`** 和**下邻 `(x,y+1)`**（边界外不检查，无回绕）。
   - `delta = max(|dR|, |dG|, |dB|)`（仅 RGB 三通道，不看 alpha）。
   - **`delta > 8`（严格大于）**时，把当前像素和相邻像素**两个都**标 `edge[i]=1`。恰好 `8` 不涂白，`9` 涂白。
   - 全部标完后，把 `edge` 数组里所有为 1 的像素在 `actual` 和 `expected` **两边都涂白 `(255,255,255,255)`**。
   - `edgeMaskedCount` 是我们额外统计的 `edge` 中 1 的个数（官方没单独输出，但涂白像素数就是它）。
5. **`pixelmatch` 与 `ratio`（`:396-398`）**
   - `pixelmatch(actual.data, expected.data, diff.data, W, H, { threshold: 0.12 })`。
   - 只传 `{ threshold: 0.12 }`：pixelmatch 5.3.0 的 `includeAA` 默认是 `false`、`alpha` 默认 `0.1`（`pixelmatch/index.js:4-13`），所以 `diff.data` 里 AA 像素会被画成黄色 `(255,255,0)` 但**不计入**返回值 `changed`。
   - `diffPixels = changed`，`paint = ratio = changed / (W*H)`（未四舍五入的小数；官方 `conformance-typora.mjs:189` 展示时才 `round(...,4)`，判 `paintMax` 用未舍入值 `:176`）。
   - 返回的 `paint` 与 `ratio` 都是这个精确值。
6. **最大 4 连通块 `largest`（`:401-435`）**
   - `diffMask` 的构造在 **pixelmatch 之后**，但它**不看 `diff` 或 pixelmatch 结果**！
   - 它遍历涂白后的 `actual` 与 `expected`：若 `edge[i]` 非零直接跳过（保证 `largest` 绝不会把已涂白边缘连成大片）；否则算 `max(|aR-eR|, |aG-eG|, |aB-eB|) > blobDelta`（默认 32），严格大于才置 1。**差值恰好 32 不进 `diffMask`，33 进**。
   - 在 `diffMask` 上做 **4-邻域**（上下左右，非 8 连通）洪泛/栈式搜索，取最大连通块的像素数 `largest`。
7. **`render-golden.mjs` 的 `pass`（`:437-439`）**
   - `inkPass = !config.text || shiftWorst <= config.ink`（默认 `ink=0.5`）
   - `inkMassPass = !config.text || inkMassWorst <= config.inkMass`（默认 `inkMass=0.15`）
   - `pass = ratio <= threshold && largest <= blob && inkPass && inkMassPass && errors.length === 0`（默认 `threshold=0.005`、`blob=16`）

### 2.2 `ink-mass.mjs` 完整算法【代码实证】

`inkMassOf(png, rect)`（`tools/ink-mass.mjs:70-87`）与背景估计 `inkBackgroundOf`（`:12-68`）已在 `compare-metrics.mjs` 中完整等价抽取为纯函数：

- **矩形裁剪**：`rx,ry,rw,rh = rect.map(Math.round)`，裁剪到 `x0=max(0,rx), y0=max(0,ry), x1=min(W,rx+rw), y1=min(H,ry+rh)`；若空盒返回 `0`（`inkBackgroundOf` 返回 `[0,0,0]`）。
- **环带宽度 `ring`**：`Math.max(2, Math.min(8, Math.round(Math.min(rw, rh) / 4)))`。注意：官方这里用的 `rw/rh` 是 `Math.round` 后的局部变量（`rect.map(Math.round)` 解构出的 `rw, rh` 已经是取整后的值）。
- **外扩环带**：`ox0=max(0,x0-ring), oy0=max(0,y0-ring), ox1=min(W,x1+ring), oy1=min(H,y1+ring)`，环带像素满足在外扩盒内且不在内盒 `[x0,x1)×[y0,y1)` 内。
- **环带像素 `< 8` 回退**：取**内盒**所有像素 RGB（`(R<<16)|(G<<8)|B`）的众数作为 `bg`（并列时先出现者胜，`count > bgCount`）。
- **环带正常（像素数 ≥ 8）**：对环带内所有未访问像素做 **4-邻域连通域**划分（`seen` 为 `W*H` 的 `Uint8Array`；注意官方只对环带像素置 `seen`，所以内盒像素不会被推入栈——等价实现已保证只把 `inRing` 邻居入栈）。对每个连通域：
  - 统计该域内像素数 `size` 与该域内颜色众数计数 `domCount`、众数色 `domKey`；
  - 域间挑选：`size > bestSize || (size === bestSize && domCount > bestDom)`（即**最大连通域优先**，面积并列取域内众数更多者）；
  - 该域的 `domKey` 即为背景色 `bg`（RGB 三通道）。
- **墨迹质量累加**：遍历内盒像素，计算三通道平均偏差
  `delta = (|R-bgR| + |G-bgG| + |B-bgB|) / 3`。
  **`delta > 8`（严格大于）**时累加 `delta` 到 `mass`，否则不计（不是跳过阈值判断只数个数，而是把超过阈值的偏差量本身加总）。注释强调用三通道均值而非最大通道，是为了对 Windows LCD 亚像素抗锯齿与灰度抗锯齿都守恒（`render-golden.mjs:272-273`）。
- **行带生成与配对（`render-golden.mjs:282-338`）**：
  - **行带只来自持久化黄金 `golden/<case>.json`**（`:279-281` `goldenInk`），**不是** `--golden` 运行时表！
  - `size = parseFloat(style.fontSize || "16px") || 16`；
  - 遍历 `node.lines`：`width = Number(line.width)`、`baseline = Number(line.baseline)`，若 `!(width > 0) || !Number.isFinite(baseline)` 跳过；
  - `rect = [Number(line.x) - 1, baseline - size*1.1, width + 2, size*1.5]`；
  - 在**原始未遮罩图**上算 `want = inkMassOf(expected, rect)`、`have = inkMassOf(actual, rect)`；
  - **`want <= 2000` 直接跳过**（空白行/噪声太大，且**不进 `inkMassRows`**，`:319`）；
  - `ratio = have / want`，`delta = |ratio - 1|`；
  - **skip 规则**（`:322-324`）：
    - `Number.parseFloat(String(node.style.opacity ?? 1)) < 1` → `skip = "组透明度"`（只看该节点自身 `opacity` 字符串/数值，不看祖先累计 opacity）；
    - 否则查 `shapeScale.get(path + "\u0000" + fullText)`，若 `Number.isFinite(scale) && Math.abs(scale - 1) > 0.01` → `skip = "行宽差"`；
    - `fullText` 是完整 `line.text`（**不截断**），而展示用 `band.text` 是 `.slice(0, 24)`（截断到 24 字）。**这里有个隐藏陷阱**：官方 `--report` 落盘时把 `shape` 的 `text` 也截成了 24 字（`:485`），直接拿落盘报告的 `shape` 去查 `fullText` 会导致长行（>24 字）匹配不到 `scale`！我们在回放与纯函数中明确使用未截断 `fullText` 配对，并专门用 `text-decorations`（第一行 `"letter spacing 与 word spacing"`，内存 `shape.scale=1.128`，`inkMassSkippedWorst=0.072396…`）验证了这一点：还原全文后 164/164 完全一致。
  - `skip` 非空的行带不计入 `inkMassWorst`，只计入 `inkMassSkippedWorst`（纯报告，不判失败）；非 skip 行带的最大 `delta` 才是 `inkMassWorst`。

### 2.3 `computeInkShift`：墨迹剖面位移算法（`render-golden.mjs:197-267`）【代码实证】

已在 `compare-metrics.mjs` 中完整抽取 `centroidOf`、`profileOf`、`profileCost`、`bestShift` 纯函数：

- **`profileOf(png, rect, axis)`**：
  - `rect` 四值 `Math.round` 并裁剪到画布，空盒返回长度 0 的 `Float64Array`；
  - `axis === 'x'` 时输出长度 `x1-x0`（横剖面），否则长度 `y1-y0`（纵剖面）；
  - 每个像素贡献权重 `w = 255*3 - (R+G+B)`（越黑权重越大，白色背景权重为 0），累加到对应坐标列/行（`x - x0` 或 `y - y0`）；
  - **减去整个剖面的均值**：`mean = sum(out)/size`，每个元素 `out[i] -= mean`（只留墨迹起伏，背景亮度不参与）。
- **`profileCost(want, have, shift)`**：
  - 遍历 `want` 下标 `i`，对应 `have` 下标 `j = i + shift`（注意方向：`other = index + shift`，即 `want` 固定、`have` 偏移 `shift`）；
  - `j` 越界时按 `have` 值 `0` 计（因为已减均值，0 就是背景均值水平），**不缩短求和窗口**，最后除以 `want.length`；
  - 若 `want.length === 0` 返回 `Infinity`。
- **`bestShift(want, have)`**：
  - 任一剖面为空返回 `0`；
  - 整数位移搜索 **`shift = -4 … +4`**（共 9 个值），用严格 `<` 更新 `best` 与 `bestCost`（同代价保留更小的 `shift`）；
  - 抛物线亚像素精修：取 `left = cost(best-1)`、`right = cost(best+1)`、`curvature = left - 2*bestCost + right`；
    当 `curvature > 1e-9` 时 `refine = 0.5*(left - right)/curvature`，否则 `refine = 0`；
    最后返回 `best + clamp(refine, -0.5, 0.5)`。
- **每个 textRect 的汇总**（`:252-265`）：
  - `dx = bestShift(x剖面)`、`dy = bestShift(y剖面)`；
  - `centroidOf`（`:158-192`：矩形内 RGB 众数为底色，`max(|dR|,|dG|,|dB|) > 12` 的像素以 `delta` 为权重对 `px+0.5, py+0.5` 加权平均）算出 `centroidWorst` —— **只作参考报告，不参与 `pass`**（`:449` 注释明确「门槛看剖面位移，重心只作参考，它带着平台光栅化偏差」）；
  - `shiftWorst = max over all rects of max(|dx|, |dy|)`（所有 rect 的全局最大值），`shiftTotal = sum(|dx| + |dy|)`；
  - 仅当 `text: true`（官方 `config.text`）时启用；`text: false` 时 `shiftWorst=0` 但 `pass` 中 ink 恒过（`evaluateGolden` 里此时 `metrics.ink` 记为 `null`，与官方报告 `shiftWorst: config.text ? shiftWorst : null` 一致）。

### 2.4 `conformance-typora.mjs` 的盒比较与 `pass`【代码实证】

`tools/conformance-typora.mjs:39-44,61-89,173-184`：

- **硬阈值**：`paintMax = 0.005`、`blobMax = 16`、`inkMax = 0.5`、`inkMassMax = 0.15`。
- **`compareBoxes(golden, table)`（`:61-89`）**：
  - 先把 `table.nodes` 按 `node.path` 建 Map（重复 path 后者覆盖前者）；
  - 遍历 `golden.nodes`：**跳过** `node.path.includes("::")`（伪元素 `::before`/`::after`/`::marker`）或 `!Array.isArray(node.layout)` 的节点；把 `node.path` 加入 `want` Set；
  - 若候选表找不到同 path 节点或 `got.layout` 不是数组：`continue`（不计 `mismatches`，最后由 `onlyReference` 兜住）；
  - 否则 `compared += 1`，算 `delta = max_{i=0..3}(|golden.layout[i] - got.layout[i]|)`，`maxDelta = max(maxDelta, delta)`；`delta > tolerance` 时 `mismatches += 1`（官方 `tolerance = 3`，`:39`）；
  - 断行文本序列对比：`wantLines = (node.lines||[]).map(l => l.text).join("\u0000")` 与 `gotLines` 比较，不等则 `textMismatches += 1`（比整段 `text` 更敏感：断行位置变了但字符拼接一样也会被抓出来）；
  - `onlyReference = want.size - compared`；`onlyAdapted` = 候选表中满足非 `::` 且 `Array.isArray(layout)` 但不在 `want` 里的节点个数；
  - 返回的 `maxDelta` 经过 `round(maxDelta, 2)` 四舍五入（`maxDelta: round(maxDelta, 2)`），其余计数为整数。
- **官方 `pass` 判据（`:173-184`）**：
  - `ink = round(rendered.shiftWorst, 2)`、`inkMass = round(rendered.inkMassWorst, 4)`（**注意：官方 `conformance-typora` 是先四舍五入再比阈值**！比如 `inkMassWorst = 0.15001` 舍入成 `0.15` 会过官方，而 `0.14996` 舍入成 `0.15` 过、`0.15004` 舍入成 `0.15` 也过）；
  - reasons 标签依次为：`'paint'`（`ratio > paintMax`）、`'blob'`（`largest > blobMax`）、`'ink'`（`ink != null && ink > inkMax`）、`'ink-mass'`（`inkMass != null && inkMass > inkMassMax`）、`'render-errors'`、`'rects'`（`boxes.mismatches > 0`）、`'text'`（`boxes.textMismatches > 0`）、`'structure'`（`boxes.onlyReference + boxes.onlyAdapted > 0`）；
  - `pass = reasons.length === 0`。

### 2.5 audit 更严口径与官方口径的差异（刻意收紧，绝不放宽 H4）

| 项目 | 官方 `conformance-typora` / `render-golden` | 本模块 `evaluateGolden`（audit） | 理由 / 防洗绿 |
|---|---|---|---|
| 盒容差 | `tolerance = 3`（`delta > 3` 才 mismatch） | **固定 `tolerancePx = 0.5`**（`delta <= 0.5` pass） | `00` H4 / `06` §2.3 硬门；传 `>0.5` 直接抛 `RangeError` |
| `legacy3pxWouldPass` | 无 | 所有 `0.5 < delta <= 3` 的条目单独放进 `legacy3pxWouldPass` 数组 | 把「基线 3px 容差会洗绿」的项全部暴露出来 |
| `ink` / `inkMass` 判阈值 | 先 `toFixed(2)` / `toFixed(4)` 舍入再比阈值 | 用**未四舍五入原值**比阈值（同时在 `legacyExposure` 报告按官方舍入能否过） | 防止 `0.15004` 被舍成 `0.15` 洗绿 |
| `textRects` 来源 | `--golden`（`conformance-typora` 传 runtime 表，无 `textRects`，导致 `ink` 恒 0） | 默认 `mode: 'golden'`（取黄金 `golden.nodes` 的 `textRects`） | 实测证明官方默认链路会漏放 1.2px 文字位移（见 §5）；保留 `mode: 'conformance'` 精确复刻官方行为并输出 `warnings` |
| `candidateBoxes` 缺失 | 报「缺运行时表」fail | 默认 push `'missing-boxes'` 判 fail（只有显式 `requireBoxes: false` 才允许纯像素比较） | 防止漏传盒表时悄悄按纯像素放行 |
| `maxBoxDeltaPx` 与 `onlyReference` 类型 | `maxDelta` 四舍五入到 2 位；`onlyReference` 是数字计数 | 两者都提供：`metrics.maxBoxDeltaPx` 为 2 位舍入值（兼容看板），`metrics.maxDeltaExact` 为精确值；`compareBoxTree` 的 `onlyReference`/`onlyAdapted` 是数字计数，路径明细在 `onlyReferencePaths`/`onlyAdaptedPaths` | 与官方 `report.json` 字段类型兼容，同时保留精确明细 |
| 阈值覆盖 | CLI 参数可任意传大 | `paintMax/blobMax/inkMax/inkMassMax/boxTolerancePx` 以及像素参数 `blobDelta/edgeGradientDelta/pixelmatchThreshold` **只接受更严（或同等）值，传更宽松值一律抛 `RangeError`** | 防止调用方用参数偷偷放宽硬门 |

## 3. 纯 Node 离线核验结果

### 3.1 单元测试

- 运行命令（在 `wt-57/audit` 下）：
  `AUDIT_TYPORA_ROOT=D:/Projects2027/lowpoly-game/typora-wt-audit node --test test/golden-compare/*.test.mjs`
- 结果：**19 pass / 0 fail / 0 skipped**（真实 `pixelmatch@5.3.0` 与 `pngjs` 用例全部实际运行，非 skip；含 164 例官方真实留存产物回放测试）。
- 覆盖任务要求：
  - **①** `computePaintBlob` 与测试内独立照抄官方规则写的参考实现（`referenceOfficialPaintBlob`）在同一组合成 PNG 上 `ratio` / `largest` / `diffPixels` / `edgeMaskedCount` 逐项数值完全一致（12 组随机场景 + 平移/噪点/文字遮罩组合，注入真实 `pixelmatch`）。
  - **②** `blobDelta=32` 边界：差值恰好 32 → `largest=0`；差值 33 → 25 像素连通块，`largest=25`（触发 `blobMax=16` fail）。强梯度边缘 `delta > 8` 边界：差值恰好 8 → `edgeMaskedCount=0` 不涂白；差值 9 → 交界两侧像素涂白（垂直台阶 2 列 × 16 行 = 32px；孤立像素左右下三邻接共涂白 4px）。
  - **③** `compareBoxTree`：`0.49px` 过、`0.5px` 过、`0.51px` fail 且进入 `legacy3pxWouldPass`（`2.9px` 也进，`3.2px` 进 `mismatches` 但不进 `legacy3pxWouldPass`）；`onlyReference` / `onlyAdapted` / `textMismatches`（含「总字符相同但断行不同」）任一非零即 `pass=false`。`::` 伪元素和无 `layout` 节点跳过规则与官方一致。
  - **④** 阈值锁定：`paintMax=0.005`、`blobMax=16`、`inkMax=0.5`、`inkMassMax=0.15`、`boxTolerancePx=0.5` 锁定，传任何更宽松值（含别名 `threshold`/`blob`/`ink`/`inkMass`/`tolerancePx`/`tolerance` 及像素参数）均抛 `RangeError`；允许更严值。

### 3.2 全量 `npm test`

- 运行命令：在 `wt-57/audit` 下 `npm test`（即 `node --test`）。
- 结果：**550 pass / 0 fail / 0 skipped**（基线 531 + 新增 19），耗时约 9.4s。

### 3.3 官方真实产物离线回放（`verify-against-official-cache.mjs`）

- 运行命令：在 `wt-57/audit` 下 `node tools/golden-compare/verify-against-official-cache.mjs`。
- 数据来源（全部只读）：`D:/Projects2027/lowpoly-game/typora/verify-output/conformance-typora/<id>/`（含 `render-cache.json` 与 `adapted.png`）、`…/typora/verify-output/conformance/<id>/reference.png`、`…/typora/out/runtime/<id>.json`、`…/typora-wt-audit/golden/<id>.json`。
- 结果（`official-cache-replay.json`）：
  - **`exactMetricMatchCount: 164 / 164`**：`ratio`（严格 `===` 浮点相等）、`largest`（严格相等）、`diffPixels/changed`（严格相等）、`inkMassWorst`（误差 `< 1e-12`，实测全为 0 差）、`inkMassSkippedWorst`、`shiftWorst` 全部一致。
  - 这 164 例里覆盖了**非零真实残差**：`ratio > 0` 的有 **7** 例（如 `anonymous-inline-block` ratio=0.00000208/largest=1、`grid-gap` ratio=0.00000625/largest=3），`largest > 0` 的 **13** 例，`inkMassWorst > 0` 的 **93** 例，`inkMassSkippedWorst > 0` 的 **7** 例。说明我们不只是对全零样本能对上，非零 blob / 非零墨重 / 组透明度与行宽差 skip 全部逐位对得上。
  - 官方 PASS/FAIL verdict 重现：**164/164**（官方缓存 `report.json` 中 161 PASS / 3 FAIL：3 个 FAIL 全是 `ink-mass` 超 0.15）。
  - 补充事实：这 164 例里，官方 golden 与 runtime 表的盒差 `maxDelta` 最大都在 ≤0.5px 内（`auditBox05pxDiffersFromZeroMismatchCount = 0`，最大 `legacy3pxWouldPassCount = 0`）——也就是说基线 `conformance-typora` 的盒差在这批样本上本来就 <0.5px，3px 容差没有在现有样本里掩盖盒差，但我们仍坚持 0.5px 门以防未来退化。

## 4. 腾讯云真实 Chromium 自检（正负例 + CLI 端到端）

### 4.1 环境、样本与资源纪律【浏览器实测】

- 运行机：`ssh audit-tencent`（Ubuntu 24.04，Node `22.14.0` 于 `/usr/local/bin/node`，Playwright Chromium **`140.0.7339.16`**，`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`，`NODE_PATH=/opt/audit-runner-tools/node_modules`）。
- 全程只开 **1 个 Chromium** 实例跑完主套件（每次渲染独立 `browser.newContext()`，`finally` 中 `await context.close()`，套件末尾 `await browser.close()` 关闭后再串行跑 `runCompare` 的 `--capture-url` 端到端检查，每次 `runCompare` 内部自开自关单个 Chromium）；远端临时目录 `~/audit-work/m57-golden-cmp/` 已在 `finally` 中 `rm -rf` 清理，回查 `CLEANED`（服务器上存在的其他 `headless_shell` 进程经查 cwd 属于并行任务 `m58-text-batch` 等，非本任务启动，未触碰）。
- 选取的 3 个代表性 golden 用例（均为 `typora-wt-audit/golden/` 与 `conformance/cases/<id>/` 下的真实用例，含圆角/边框/文本）：
  1. `flex-button-zfill`：圆角渐变按钮、`::before` 伪元素渐变填充、嵌套图标与文本、卡片边框（同机采集 8 个可比盒节点）。
  2. `hud-topbar-row`：metro-dash HUD 顶栏，圆角边框半透明渐变卡片、多档字号中英文文本、`tabular-nums`、图标按钮（21 个可比盒节点）。
  3. `ui-controls`：按钮/开关/标签页/进度条/复选框/圆角徽标混合控件（29 个可比盒节点）。

- **关于 golden 参考来源的重要实证**（对应 `00` H3「golden 只能来自原版 Chrome 在同一环境生成」）：
  - `typora-wt-audit/golden/*.json` 与本地留存的 `typora/verify-output/conformance/<id>/reference.png` 是 **Windows Chrome 159.0.8154.58** 生成的；腾讯云是 **Linux Chromium 140**。
  - 实测两者原始像素差：即使没有任何扰动，Linux Chromium 140 重截原版 case 与 Windows Chrome 159 的 `reference.png` 相比，未遮罩 raw pixelmatch 差异就有 `flex-button-zfill` 0.473%、`hud-topbar-row` 0.144%、`ui-controls` 0.437%，盒宽最大差 **`flex-button-zfill` 7.97px、`hud-topbar-row` 3px、`ui-controls` 18px**（Linux 无 Windows 的 Microsoft YaHei/mono 同名字体，CJK/等宽字体回退不同）。把跨平台的旧 golden 拿来当参考会导致**正例因 `rects` 超 0.5px 被正确判 FAIL**（远端实测记录已保存在 `remote-results.json` 的 `positive.againstPersistedGoldenMetadata` 字段里，作为跨平台不可混用 golden 的直接证据）。
  - 因此正式自检遵循 H3：在腾讯云**同一次原生 Chromium 140** 上打开未改动的原始 case HTML（含 `style.css` 和 `case.js`）采集 `chrome-reference.png`（参考图）与 `chrome-golden.json`（含 `viewport/nodes/layout/rect/textRects/lines` 的参考盒表），并与原版 `reference.png` 的采集方式一致（冻结 animation/transition、等待 `document.fonts.ready` 与 2 帧 rAF）。参考图只来自原版 Chrome 原生页面，候选扰动页只作为被测对象，从不反哺 golden。
  - 每个测试采集到的参考图与正例 PNG 的 SHA-256 已记录在 `remote-results.json` 的 `cases[].artifacts.referenceSha256` / `positiveSha256`。

### 4.2 正例与负例实测结果【浏览器实测】

候选盒表与参考盒表都来自原生 DOM（`layout` 按 `golden.mjs` 规则在剥离 transform 的恒等变换窗口内测量，`rect` 为视觉盒，`textRects` 与 `lines` 用 Range + baseline 探针采集），比较使用 `mode: 'golden'`（`textRects` 取参考盒表，保证 ink 位移门生效），像素比较注入真实 `pixelmatch(threshold: 0.12)`。

| 用例 | 正例（原样全新 context 重渲染） | 正例指标（paint / blob / ink / inkMass / maxBoxDelta） |
|---|---|---|
| `flex-button-zfill` | **PASS**（CLI 退出码 0） | `0` / `0` / `0.0329px` / `0` / `0px` |
| `hud-topbar-row` | **PASS**（CLI 退出码 0） | `0` / `0` / `0.0426px` / `0` / `0px` |
| `ui-controls` | **PASS**（CLI 退出码 0） | `0` / `0` / `0.0530px` / `0` / `0px` |

三个正例重截像素 `diffPixels = 0`（paint = 0、blob = 0），`ink` 约 0.03–0.05px（远小于 0.5px），`inkMass` 比值为 1（差 0），盒差 0.00px。

负例共 **5 种扰动 × 3 用例 = 15 个负例**，全部被拒绝（**15/15 FAIL，拒绝率 100%**）且全部命中预期检查项：

| 负例扰动 | 预期命中的检查项 | 实测结果（3 个用例全部 FAIL） |
|---|---|---|
| **负例 1**：`transform: translateY(1.2px)`（视觉位移，`layout` 不变，`maxBoxDelta=0`） | `ink`（墨迹剖面位移 >0.5）或 `blob` | `flex-button-zfill`：`blob=238`、`ink=0.964`；`hud-topbar-row`：**`paint=0, blob=0`，单由 `ink=1.054` 抓住**；`ui-controls`：`blob=64`、`ink=0.989`。**3/3 全被 `ink` 命中（外加 2 例 `blob`）** |
| **负例 2**：`transform: translateX(4px)`（视觉位移，`layout` 不变） | `blob` / `ink`（或 `paint`） | 全部 FAIL：被 `blob`（72–124px）+ `ink`（3.99–4.01px）抓住，其中 `hud-topbar-row` 还同时触发 `ink-mass`（0.166 > 0.15）。**3/3 全拒绝** |
| **负例 2b（加测）**：`position:relative; left:4px`（布局盒位移 4px） | `rects`（盒差 >0.5px） | `maxBoxDeltaPx = 4.00px`，全部 FAIL 且 **`reasons` 必含 `rects`**（同时 `ink≈4px`、`blob` 72–124px）。**3/3 全拒绝且 100% 由盒门命中** |
| **负例 3a**：`display: none` 隐藏一个子元素（漏画） | `paint`/`blob`/`ink`/`ink-mass`/`rects` | 全部 FAIL：盒几何归零触发 `rects`（`maxBoxDelta` 194–260px）+ 断行/文本序列 `text` 不一致 + `ink=4px`、`ink-mass` 0.94–1.00 等。**3/3 全拒绝** |
| **负例 3b（加测）**：从 DOM 直接 `removeChild` 删除子元素（IR 漏节点） | **`structure` / `onlyReference` 非零** | 全部 FAIL：`onlyReference = 1`，**`reasons` 100% 包含 `structure`**。**3/3 全拒绝** |

- 所有 15 个负例的逐项数值、reasons、盒差、`onlyReference` 与产物路径见 `remote-results.json` 的 `cases[].negatives`；对应 PNG、盒表 JSON 在 `remote-artifacts/<caseId>/` 下。
- 每个用例的正例与负例 1 还用 `run-golden-compare.mjs` CLI 子进程做了真实命令行离线对拍（`--reference --golden --candidate --boxes --out`）：正例退出码全部为 **0**，负例退出码全部为 **1**（见 `remote-results.json` 的 `cliChecks` 和 `remote-artifacts/*/cli-*-report.json`）。

### 4.3 CLI `--capture-url` + `--candidate-boxes-from-page` 端到端实测【浏览器实测】

在远端主 Chromium 关闭后，调用 `runCompare({ captureUrl, candidateBoxesFromPage: true, boxesFromDom: true, mode: 'golden', perturb, ... })`（每次内部自开一个 Chromium，用完立即 `context.close()` 和 `browser.close()`）对 `flex-button-zfill` 实测：

- 正例（`perturb: { kind: 'none' }`）：**`pass: true`**，`paint=0, blob=0, ink=0.0329, inkMass=0, maxBoxDeltaPx=0`。
- 负例（`perturb: { kind: 'shiftChild', dx: 4, selector: '.fbtn#direct' }`）：**`pass: false`**，`reasons = ['blob', 'ink', 'rects']`，`maxBoxDeltaPx = 4`。
- 结果文件：`remote-artifacts/flex-button-zfill/cli-capture-positive.json` 与 `cli-capture-neg-shift.json`。

## 5. 重要发现：官方 `conformance-typora` 链路会漏放纯 transform 位移（有牙证据 + 我们的对策）

在远端实测中我们额外跑了一组「官方 `conformance-typora` 方式」的对照（`mode: 'conformance'`，模拟 `conformance-typora.mjs:117` 把无 `textRects` 的运行时表传给 `render-golden.mjs --golden`）：

| 场景 | audit 安全口径（`mode: 'golden'`，textRects 取自黄金表） | 官方 `conformance-typora` 方式（`--golden` 传 runtime 表，无 `textRects`） |
|---|---|---|
| `hud-topbar-row` 对 `.stat-main` 注入 `transform: translateY(1.2px)` | **`FAIL`，reasons = `['ink']`**（`paint=0`、`blob=0`，但 `ink=1.054px > 0.5`） | **`PASS`，reasons = `[]`**！实测该项 `paint=0`、`blob=0`、`ink=0`、`inkMass=0.0036` |

原因分析【代码实证 + 浏览器实测】：
1. `.stat-main` 里有数字文本和卡片边框，CSS `transform` 只改视觉位置不改 `layout`（`golden.mjs` 特意在恒等变换窗口里量 `layout`），所以 `compareBoxes` 的 `maxDelta = 0`。
2. 文字和圆角边框的轮廓位移像素基本落在「与邻居 RGB 差 > 8」的强梯度带上，被 `render-golden.mjs:364-393` 的 `edge` 涂白全部清掉 → `paint = 0`、`largest = 0`。
3. `inkMass` 行带是按 `baseline` 固定的，平移 1.2px 后笔画仍在原 `size*1.5` 行带高度内 → `inkMassWorst = 0.0036`，远小于 `0.15`。
4. 唯一能抓这种「纯视觉平移」的是 `ink`（剖面位移）！但官方 `conformance-typora.mjs:117` 把 `out/runtime/<id>.json`（无 `textRects`）作为 `--golden` 传给 `render-golden.mjs`，导致 `:250` 遍历的 `node.textRects` 为空 → `shiftWorst` 恒为 0 → `ink` 门形同虚设。我们在本机 `typora/verify-output/conformance-typora/` 留存的 **164/164** 份官方 `render-cache.json` 里验证了 `shiftWorst` **全部为 0**、`shiftTotal` 全部为 0。

我们的处理（既对齐官方数字，又保证 audit 的牙不被磨掉）：
- `computePaintBlob` / `computeInkShift` / `computeInkMass` 作为独立纯函数，给同样的输入表产出与官方**一模一样**的数值（164/164 已证）。传什么表算 `textRects`，就严格按官方规则算。
- 在汇总入口 `evaluateGolden` 与 CLI 中默认 `mode: 'golden'`（`textRects` 取黄金 `golden.nodes`），让 `ink` 真正生效。
- 若调用方显式指定 `mode: 'conformance'`（用于精确复刻官方 `conformance-typora` 结果），当 `textRects` 来源表为空时我们依然复刻 `ink = 0` 的官方数值，但同时返回非空 **`warnings`**（`ink-textrects-empty: ... shiftWorst 恒为 0`）提醒调用方该模式下文字位移门失效，绝不静默当安全结论用。

此发现属于 `typora/tools/conformance-typora.mjs`（不在本任务 scope 内），已按纪律不改动它，将通过 `tower.finding` 上报给 tower 供 Chief 决策。
