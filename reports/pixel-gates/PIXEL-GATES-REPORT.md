# M47 批原型像素门专项报告（官方 `vsChrome` vs 内部 `irVsOld` + ADR-009 模板对齐）

- **任务**：M47（在全新目录中独立实现对 ADR-009 旧管线 stencil 模板语义对齐的 IR 批实例臂，并用真实基线 `src/gl/renderer.js` 作 `oldPipeline` 旧臂，给出官方 `vsChrome` 与内部 `irVsOld` 两套门的真实实测结论）。
- **证据分层标签**：本报告中的像素、盒、draw 计数、GL 参数、负对照结果均为【实测】（腾讯云 Linux `audit-tencent` 固定 Chromium 140 实测）；对基线代码与历史 M21 机制的解释引用均标注【代码实证】并附基线 commit **`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（`c8b2f04`）** 的文件行号；历史 M21 `maxDelta=186/166` 数字引用自 `reports/m1/BATCH-PROTOTYPE-REPORT.md`（当时 Windows Chrome 159 + AMD Radeon D3D11 实测）。
- **原始实测产物**：
  - base 状态（主报告输入）：`audit/reports/pixel-gates/pixel-gates-results.json`（采集时间 `2026-12-24T13:29:02.433Z` ～ `2026-12-24T13:29:13.664Z` UTC）及 `dpr1/`、`dpr2/` PNG。
  - updated 状态（补充复跑：`selectedCard: 2, progress: 0.78`）：`audit/reports/pixel-gates/updated/pixel-gates-results.json`（`2026-12-24T13:31:11.824Z` ～ `2026-12-24T13:31:22.825Z` UTC）及 `updated/dpr1/`、`updated/dpr2/` PNG。

---

## 0. 一句话结论

1. **【实测通过】对齐旧管线模板公式后的 IR 臂 `irAlignedTemplate` 在 DPR=1 与 DPR=2（base 与 updated 双状态）下，两套正式门全部 PASS**：
   - 官方 `vsChrome`：`paint = 0`（上限 `0.005`）、`blob = 0`（上限 `16`）、`maxBoxDelta = 0`（上限 `0.5px`，32/32 盒对拍，`onlyReference=0/onlyAdapted=0`）、`ink` / `inkMass` = `notApplicable`（本夹具无文本节点）。
   - 内部 `irVsOld`（IR vs 真实基线 `renderer.js` 同引擎 WebGL2 渲染）：`delta>4 = 0`、`maxDelta = 0`、`diffPixels = 0`——**停稳态逐像素 0 差**（比门要求的 `maxDelta≤2` 更严格地达到了全等）。
   - **GL draw 数零回退**：数据 draw 仍为 **3** 次 `drawArraysInstanced`（run 26/3/3），stencil 模板 draw 仍为 **3** 次（clipSet 切换才画），总 draw = **6**、`useProgram` = **1**、`bindFramebuffer` = **0**、每帧 `uniform` 调用 = **3**（与 M21 `irOriginal` 完全相同）。
2. **【实测未过（对照臂）】未改模板的原 M21 臂 `irOriginal` 对照结果揭示了真正的差异所在**：
   - 对 Chrome 的**官方** `vsChrome` 门，`irOriginal` 也是 **PASS**（`paint=0, blob=0, maxBoxDelta=0`）；
   - 但对内部 `irVsOld` 门，`irOriginal` 在 **DPR=2 FAIL**：`delta>4 = 24331`（updated 为 `24119`）、`maxDelta = 215`（基线要求 `0 / ≤2`），DPR=1 则勉强 PASS（`delta>4=0, maxDelta=1, diffPixels=1426`）。
   - 根因不是 `delta` 公式的圆角覆盖本身，而是 **M21 shader 把数据 SDF 尺寸乘了 `u_scale=dpr`（设备像素坐标），而基线 `renderer.js` 的 `v_pos`/`u_size`/`insetFill` 全部在 CSS 逻辑像素坐标下算 SDF**；DPR=1 时 `u_scale=1` 掩盖了这一坐标系差异，DPR=2 时 1 CSS px 覆盖带宽在 IR 里变成 2 物理像素，导致圆角、描边、ring 覆盖与旧臂出现整圈尖刺。
3. **【关键口径澄清】历史 `maxDelta=186/166` 是 IR 直接对 Chrome DOM 截图的「未涂白跨引擎原始像素差」，不是 `irVsOld` 同引擎两臂差，也不是官方 `vsChrome` 门的判据**：
   - 本次在腾讯云 SwiftShader 环境实测：**即使拿基线旧管线 `renderer.js`（`oldPipeline`）自己的输出直接对同机 Chrome `fixture.html` 截图，原始未涂白 `maxDelta` 也是 `215`（DPR1）/ `215`（DPR2）**（DPR1 `delta>4` 像素 1063 个，DPR2 为 24374 个）。`oldPipeline` 的官方 `vsChrome` 同样是 `paint=0, blob=0` PASS。
   - 原因是基线 `setClip` 用 4×MSAA stencil 写二值模板（`if (a<=0) discard` 后样本通过 `EQUAL` 测试，stencil 值只加 0 或 1），最终对片段的裁剪是 **1-bit 硬切**；而 Chrome（Skia）对 `overflow:hidden + border-radius` 用**连续解析覆盖率 AA**。在圆角弧边外被二值 stencil 放过或裁掉的像素上，两边一个画了高亮橙/绿/紫前景、一个是深色背景，产生 180~215 灰阶的原始差值。
   - 这些像素全部紧邻 Chrome 参考图的强梯度边缘（相邻像素 RGB 差 >8），按 `tools/render-golden.mjs:362-393` 在两张图上都涂白后，`pixelmatch(threshold:0.12)` 的 `changed = 0`（`paint=0`），非边缘最大通道差仅 **2（DPR1）/ 3（DPR2）**（远小于 `blobDelta=32`），所以最大连通块 `blob=0`。

---

## 1. 测试环境与纪律执行

| 项目 | 实测值 |
|---|---|
| 执行主机 | 腾讯云 `audit-tencent`（Ubuntu 24.04.4 LTS，kernel `6.8.0-138-generic`，x86_64） |
| 本机 Windows 浏览器纪律 | **本机从未启动任何 Chrome / Playwright 浏览器**；仅跑纯 Node `npm test`、文件读写与 `tar`/`ssh`/`scp` 传输 |
| 远端浏览器串行锁 | 每次远端浏览器运行均包在 `/usr/local/bin/audit-with-browser-lock timeout 240 ...` 内，一次只开 **1 个 Chromium**，进程内 `await browser.close()` 后释放锁 |
| Node / Playwright / Chromium | Node `v22.14.0` / Playwright `1.55.0` / Chromium `140.0.7339.16`（`PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright`） |
| pngjs / pixelmatch | `pngjs 7.0.0` / `pixelmatch 5.3.0`（`NODE_PATH=/opt/audit-runner-tools/node_modules`） |
| Chromium 启动参数 | `headless: true`, `args: ['--enable-unsafe-swiftshader']` |
| GPU / GL 后端 | `ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`（CPU 软件光栅化，非物理 GPU） |
| 上下文属性与 MSAA | `alpha:false, antialias:true, depth:false, stencil:true, premultipliedAlpha:false, preserveDrawingBuffer:true`；`gl.SAMPLES = 4`，`STENCIL_BITS = 8` |
| DPR 与 backing 尺寸 | DPR=1：`devicePixelRatio=1`，canvas `390×844`（backing `390×844`）；DPR=2：`devicePixelRatio=2`，canvas `780×1688`（backing `780×1688`）。两臂截图 PNG 尺寸严格相等才比对 |
| 旧臂缓存与引用快路径配置 | 直接调用基线 `createRectRenderer(gl, 390, 844, { directPresent:false, scale: min(2, dpr) })`；为保证每次裁剪切换确定重建模板且不受引用快路径影响，设置 `globalThis.__typoraDisableSetClipFastpath = true` 与 `globalThis.__typoraDisableDrawStyleCache = true`（与 ADR-009 批评基线 `lastClips === clips` 引用比较击穿对齐，且对 `oldPipeline` 像素结果无回退） |
| 渲染倍率（renderScale） | 按基线 `computeRenderScaleFor`（`boot.js:153-160` 公式 `min(2, max(1, dpr))`，390×844 未触像素预算）：DPR1 `scale=1`、DPR2 `scale=2`，未注入 `dprCap` 或降低渲染倍率 |
| 本地 `.team` 锁 / `typora-wt-audit` | 未在 Windows 创建 `.team` 锁或槽文件；`typora-wt-audit` 全程只读（`git status` 干净，远端仅用 `src/gl/renderer.js` + `src/background.js` 两个只读拷贝通过 HTTP 原生 ES module 提供，不依赖 esbuild 打包改写） |
| 页内错误 | 所有 DPR 与状态下 `pageErrors = []`，`consoleErrors = []`，外部网络请求被拦截为 0 |

---

## 2. 精读确认的基线事实【代码实证，基线 `c8b2f04`】

1. **旧管线 `setClip` 的真实模板语义**（`src/gl/renderer.js:4456-4523`）：
   - 非空 `clips` 经 `clipStencilShapes`（`:1877-1915`，`radiusOf` 走 `parseRadiusUncached` `:5192-5211`）展开为 `shapes`；清空 stencil 后循环 `gl.stencilFunc(gl.EQUAL, index, 0xff)` + `gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR)`，逐个调用 **`fill(shape.rect, [1,1,1], shape.radii, 1)`（`:4508`）**；结束后 `stencilFunc(EQUAL, shapes.length)`。
   - `fill`（`:3152-3192`）：使用 `FRAGMENT`（`:42-84`）的 `insideRounded`（`:60-73`）与 **`if (a <= 0.0) discard;`（`:79`）**；`axisAligned` 时非真圆走 `snapFrame`（`:3132-3135`，`round(x), round(y), round(x+w), round(y+h)`），真圆（某角 `rx >= min(w,h)/2 - 0.01` 且 `ry` 同条件）走 `round(left/top)+ceil(right/bottom)` 并在尺寸与 `ceil(diameter)` 不一致时回拉右下（`:3164-3179`）；`u_size` 传 **CSS 尺寸**（`isCircle ? [ceil(w),ceil(h)] : [box.w, box.h]`，`:3183`），`VERTEX` 中 `v_pos = (a_pos - 0.5) * u_size`（`:37`）也是 **CSS px**，不乘 DPR。
   - MSAA 默认：`createGLContext`（`src/gl/context.js:9-19`）`antialias:true, stencil:true`；`createRectRenderer` 创建 4×MSAA `mainTarget`（`renderer.js:3045-3066`）并在 `present()`（`:4813-4865`）以 `blitFramebuffer(..., NEAREST)` 贴回默认帧缓冲。
2. **旧管线画元素的接口与样式**：`scene.js:4083` 先 `renderer.setClip(item.clipChain)`，`:4098` 再 `renderer.draw(item.geometry, style, bitmap, content, transform, glyphs, extra)`（`renderer.js:4893-5143`）：
   - 实色背景 → `fill`（`:5005`）；渐变背景 → `drawBackgrounds` → `fillGradient`（`:2942-2977`，`GRADIENT_FRAGMENT :341-431`，线性投影 `t = dot(v_pos + u_tOrigin, u_dir) + u_len * 0.5` 在 **CSS px** 下计算）；四边等宽等色实线圆角边框 → `border`（`:3245-3256`，`snapFrame` 后 `insetFill`，注意 **`insetFill` 用 `frame(rect)` 不吸附**，`:3913`）；`rgba(...)` alpha 由 `parseColorAlpha` 经 `quantizeAlpha` 量化为 `round(alpha*255)/255`（`src/background.js:9-13`）。
3. **官方 `vsChrome` 像素门算法**（`tools/render-golden.mjs:29, 362-439`）：
   - 参考图（`expected`）每个像素与右邻 `(x+1,y)`、下邻 `(x,y+1)` 比较，若 `max(|dR|,|dG|,|dB|) > 8`，将**两个相邻像素索引**都标记进 `edge`（`:364-383`）；
   - 对所有 `edge[i]=1` 的位置，把 `actual` 与 `expected` **两边都涂成 `(255,255,255,255)`**（`:384-393`）；
   - `pixelmatch(actual, expected, diff, w, h, { threshold: 0.12 })`（默认 `includeAA: false`），`paint = changed / (w*h)`（`:397-398`）；
   - `blob`：在**非 `edge`** 像素中取 `max RGB 差 > blobDelta(32)` 的 **4-连通块**最大像素数（`:402-435`）；`diffPixels`（本次按 mission 定义记录未涂白像素 RGB 差 >0 的个数）与原始 `maxDelta` 仅作并列披露；
   - `ink` / `inkMass`：`render-golden.mjs:437-438` 为 `!config.text || ...`；`text` 默认来自 `process.env.TYPORA_TEXT === '1'`（`:29`）。**本纯矢量夹具无文本节点**，故 `ink`/`inkMass` 在官方非文本分支即为跳过判定（记 `null` / `notApplicable`），报告按此如实标注。**若后续给夹具加文本，必须开启 `TYPORA_TEXT=1` 并按 `inkMax=0.5`、`inkMassMax=0.15` 实测，不能沿用本夹具的 `notApplicable`。**

---

## 3. 三套臂的实现与差异【代码实证 + 实测】

测试页位于新目录 `audit/prototypes/pixel-gates/`（`index.html`、`app.mjs`、`shader-source.mjs`、`scene-items.mjs`、只读复制自 `batch` 的 `fixture.html`/`fixture.css`）。**未修改 `prototypes/batch/`、`tools/m1/`、`reports/m1/` 的任何文件**；M21 纯数据模块通过相对路径 `../batch/*.mjs` 只读 import，基线 `src/gl/renderer.js` 通过本地 HTTP 服务路由 `/__typora_src__/gl/renderer.js` 原生 `import()` 加载（它只依赖 `../background.js`）。

三臂在同一浏览器、同一 WebGL2 上下文（4×MSAA、8-bit stencil）中依次渲染并停稳 4 帧后截图：

| 臂 | 绘制方式 | stencil 模板 / SDF 坐标 | 半透明 alpha |
|---|---|---|---|
| `oldPipeline` | **真实基线** `createRectRenderer().clear / setClip / draw / present`（按 `fixture.html` 真实 DOM 绘制顺序画 32 个叶子盒，样式含 `backgroundColor`/`backgroundImage`/`border*`/`borderRadius`；32 个槽均带 `clipChain` 由基线 `setClip` 处理） | 基线 `setClip → fill`：`pack` 到基线 uniform 的 snapped rect、`snapFrame`、`insideRounded` CSS px、`if(a<=0) discard` | 基线 `parseColorAlpha` 量化 `round(a*255)/255` + 组 FBO 合成 |
| `irOriginal` | M21 `prototypes/batch/app.mjs` 原样结构（`InstancePool` + `ClipInterner` + `ParamTableBuilder` + `buildRuns` + `setInstanceOffset`），shader **逐字节 import** `../batch/shader-source.mjs` | 模板复用 `packFillInstance` 实例、`stencilFunc(EQUAL, i)`/`INCR`；但 `v_pos = (a_pos-0.5)*size*u_scale`（设备像素），模板用 `a_rect` snapped box，数据 `ring` 未做 alpha 量化 | `v_color.a` 原值（如 halo `0.55` 未量化成 `140/255`） |
| `irAlignedTemplate` | 同一实例批骨架、`orderSlots`（26/3/3）、`buildRuns`、`paramTable`、`ClipInterner` 完全不变，仅换对齐 shader | **模板直接复用同一 `packFillInstance` 数据**（`a_rect` 已是 `snapFillRect`/`snapFrame` 吸附后的 box，radii 为 CSS px），在 `PRIM_MODE.FILL` 分支执行与基线 `FRAGMENT` 逐字相同的 `insideRoundedFill` + `if (a<=0.0) discard`（CSS px 坐标，不乘 `u_scale`），`colorMask(false,false,false,false)` + `EQUAL/INCR` 写入 stencil；数据 SDF 与渐变投影同样统一回 CSS px（与基线 `VERTEX`/`GRADIENT_FRAGMENT` 一致） | `PRIM_MODE.RING` 的 `v_color.a` 先 `floor(a*255+0.5)/255` 量化（对齐基线 `background.js:9-13`） |

> 迭代过程留痕：第一次尝试在数据 SDF 中只去掉 `u_scale` 与模板改 CSS px（`maxDelta=1, diffPixels=1426/4174`），逐像素定位发现剩余 `delta=1` 像素 100% 集中在 `card1.halo` 半透明环内部（`0.55` vs 基线 `round(0.55*255)/255=140/255≈0.54902`），在 `RING` 分支补上基线 alpha 量化后立即达到 `diffPixels=0, maxDelta=0`。随后进一步把模板直接复用 `packFillInstance` 的 `PRIM_MODE.FILL` 路径，消除了单独 `u_isTemplate` uniform 分支，使帧内 `uniformCalls` 也保持与 M21 相同的 **3** 次。

---

## 4. 实测结果总表

### 4.1 base 状态（`selectedCard=1, progress=0.62`）

#### ① 官方 `vsChrome` 门（IR vs 同机原生 Chrome `fixture.html`）

硬门：`paint ≤ 0.005`、`blob ≤ 16`（`blobDelta=32`）、盒 `maxBoxDelta ≤ 0.5px`、`inkMass ≤ 0.15` / `ink ≤ 0.5`（仅文本夹具）。

| 臂 | DPR | `paint` | `changed`（pixelmatch 0.12） | `blob` 最大连通块 | `diffPixels`（非涂白像素 RGB 差>0） | `maxBoxDelta` (vs DOM `getBoundingClientRect`) | `ink` / `inkMass` | **官方门结论** | 参考性原始 `maxDelta`（未涂白） / 非边缘 `maxDelta` |
|---|---:|---:|---:|---:|---:|---:|---|---|---|
| `irOriginal` | 1 | **0** (0%) | 0 | **0** | 55918 | **0**（32/32 盒，0 缺失/多余） | `notApplicable` / `notApplicable` | **PASS** | 215 / 2 |
| `irOriginal` | 2 | **0** (0%) | 0 | **0** | 229322 | **0**（32/32 盒，0 缺失/多余） | `notApplicable` / `notApplicable` | **PASS** | 207 / 4 |
| `irAlignedTemplate` | 1 | **0** (0%) | 0 | **0** | 55463 | **0**（32/32 盒，0 缺失/多余） | `notApplicable` / `notApplicable` | **PASS** | 215 / 2 |
| `irAlignedTemplate` | 2 | **0** (0%) | 0 | **0** | 225483 | **0**（32/32 盒，0 缺失/多余） | `notApplicable` / `notApplicable` | **PASS** | 215 / 3 |
| `oldPipeline`（参照） | 1 | **0** (0%) | 0 | **0** | 55463 | **0**（vs DOM） | `notApplicable` / `notApplicable` | **PASS** | **215** / 2 |
| `oldPipeline`（参照） | 2 | **0** (0%) | 0 | **0** | 225483 | **0**（vs DOM） | `notApplicable` / `notApplicable` | **PASS** | **215** / 3 |

- 涂白边缘像素数：DPR1 为 `20631` / `329160`（6.27%），DPR2 为 `42023` / `1316640`（3.19%）。涂白后 `irAlignedTemplate` 的 `vsChrome-diff.png` 全为像素一致灰底（`changed=0`）。

#### ② 内部 `irVsOld` 门（IR vs 同引擎基线 `renderer.js` 旧臂）

硬门：停稳 **`delta>4 = 0` 且 `maxDelta ≤ 2`**（同时披露 `diffPixels` 与内部盒差）。

| 臂 | 状态 | DPR | `delta>4` 像素数 | `maxDelta` | `diffPixels`（任意非零差） | `maxBoxDelta`（IR 实例 rect vs 旧臂） | **内部 `irVsOld` 结论** |
|---|---|---:|---:|---:|---:|---:|---|
| `irOriginal` | base | 1 | **0** | 1 | 1426 | 0 | **PASS** |
| `irOriginal` | base | 2 | **24331** | **215** | 29685 | 0 | **FAIL** |
| `irAlignedTemplate` | base | 1 | **0** | **0** | **0** | 0 | **PASS** |
| `irAlignedTemplate` | base | 2 | **0** | **0** | **0** | 0 | **PASS** |
| `irOriginal` | updated | 1 | **0** | 1 | 1424 | 0 | **PASS** |
| `irOriginal` | updated | 2 | **24119** | **215** | 29453 | 0 | **FAIL** |
| `irAlignedTemplate` | updated | 1 | **0** | **0** | **0** | 0 | **PASS** |
| `irAlignedTemplate` | updated | 2 | **0** | **0** | **0** | 0 | **PASS** |

### 4.2 M21 历史原始指标（`run-batch-prototype.mjs` 未涂白口径）在本次环境中的复现对比

M21 历史驱动脚本 `tools/m1/run-batch-prototype.mjs:373-492` 的口径是：不涂白任何像素，直接对 IR 与 Chrome `fixture.html` 截图算 `max RGB abs diff`，统计 `diffAny`、">4 像素占比"、`maxDelta`、`delta>4` 4-连通块，并用 `pixelmatch({threshold:0.1, includeAA:true})` 计数。本报告在同一 JSON 中附上了 `m21LegacyRawVsChrome` 字段以便与 M21 历史数字直接对照：

| 对象 | DPR | M21 原始 `maxDelta` | 原始 `>4` 像素数（占比） | `pixelmatch(0.1, includeAA:true)` |
|---|---:|---:|---:|---:|
| M21 历史报告（Chrome 159 / AMD D3D11，仅历史留档） | 1 / 2 | **186 / 166** | 61（0.0185%）/ 87（0.0066%） | 26 / 53 |
| 本次 `irOriginal`（腾讯云 Chromium 140 / SwiftShader） | 1 / 2 | **215 / 207** | 1067（0.3242%）/ 2445（0.1857%） | 48 / 106 |
| 本次 `irAlignedTemplate`（腾讯云 Chromium 140 / SwiftShader） | 1 / 2 | **215 / 215** | 1063（0.3229%）/ 24374（1.8512%） | 48 / 3958 |
| 本次 **`oldPipeline`（基线自身对 Chrome）** | 1 / 2 | **215 / 215** | **1063（0.3229%）/ 24374（1.8512%）** | **48 / 3958** |

> 注意一个对理解机制极重要的事实：在 DPR=2 下，`irOriginal` 的原始 `>4` 像素数（2445）反而比 `oldPipeline`（24374）少——因为 `irOriginal` 错误地用了设备像素 SDF 坐标，恰好让部分圆角/环边界的二值模板形状往某个方向多偏了一点，歪打正着减少了与 Skia 抗锯齿硬切方向的差异；但它因此偏离了同引擎旧管线（`irVsOld` `delta>4=24331`）。这说明**跨引擎 `maxDelta` 和 `>4` 像素数绝不能用来衡量 IR 新路径相对旧管线的回归**，必须使用同引擎 `irVsOld` 门。

---

## 5. 专项拆解：差异坐标、逐像素根因与 `irOriginal` DPR2 失败归因

### 5.1 `maxDelta=186/166`（本次环境为 215/215）尖刺的逐像素归因

按 M21 历史报告给出的最大连通块 CSS 区域逐点核对本次 4 张图（`chrome-fixture.png` / `oldPipeline.png` / `irOriginal.png` / `irAlignedTemplate.png`）：

- **点 A：CSS `(31, 579)`（DPR1 物理像素 `(31, 579)`，DPR2 对应块 `bbox` 附近）**
  - 位置：`clip.outer` 外裁剪圆角（`rect=[16,410,190,170]`，圆角 `r=22`，左下圆心 `(38,558)`）与 `clip.outer.band`（`[30,540,150,64]`，左下圆角 `r=12`）交界弧边。
  - 像素几何：像素 `(31,579)` 中心 `(31.5,579.5)` 到 outer 圆角圆心 `(38,558)` 的距离为 `sqrt(6.5²+21.5²)=22.46px`，到圆弧边界距离 `d≈+0.46px`（`insideRounded` 覆盖 `a=clamp(0.5-d)` 很小；相邻的 `(32,579)` 中心 `(32.5,579.5)` 距圆弧 `d=0.19px`，`a≈0.31`）。
  - 实测像素值：Chrome `[15,20,32]`（底色）；`oldPipeline` 与 `irAlignedTemplate` **同为 `[230,115,68]`**（`band` 橙色），`irOriginal` 也是 `[230,115,68]`。原始 RGB 最大差 = `230-15 = 215`（历史 AMD D3D11 此处为 186 或 188 灰阶）。
  - 根因：4×MSAA 下模板片元 `insideRounded` 在样本位置计算 `a>0` 就写入 stencil（不乘连续 alpha），一个像素只要有 1 个样本落在形状内且 stencil 值等于 `chain.length`，片段绘制时就是整像素（4/4 MSAA 覆盖于 quad 内部）通过——外层子元素的不透明色以 100% 覆盖画上去，而 Chrome Skia 在此处对圆角裁剪给了低覆盖抗锯齿，近乎全暗。
- **点 B：CSS `(205, 425)`（DPR2 物理像素 `(410, 851)` 附近，历史最大连通块 `bbox=[393,828..408,847]` 对应 `bar` 上右圆角）**
  - 位置：`clip.outer.bar`（`[170,414,64,20]`，右边缘伸到 `x=234` 超出 `clip-outer` 右边界 `206`）在 outer 右上圆角 `r=22` 弧边处。
  - 实测：Chrome `[14,20,32]`，`oldPipeline` 与两 IR 臂均为 `[111,227,196]`（薄荷绿 `bar` 原色），`delta=207`。同样是 outer 裁剪 1-bit stencil 与 Skia 连续裁剪 AA 的交界像素。
- **点 C：CSS `(134, 525)`（DPR1 `circle` 底部外缘）**
  - 位置：`clip.inner.circle`（`[130,446,26,26]`）下方/内层 `bottom` 附近跨 `inner` 裁剪弧边处。Chrome `[23,33,54]`，`oldPipeline` 与两 IR 臂均为 `[176,110,240]`，`delta=186`——与 M21 历史 DPR1 `maxDelta=186` 数值相同、来源相同。
- **为什么官方 `vsChrome` 全部放行它们**：上述点全部紧邻 Chrome 参考图中的强梯度边界（相邻像素 RGB 差 `>8`），`render-golden.mjs:364-393` 把这些边界两侧像素在两张图中同时涂白；剩余非边缘区域最大差仅 2（DPR1）或 3（DPR2），小于 `blobDelta=32`，因此 `paint=0`、`blob=0`。这正是官方门的设计意图（`render-golden.mjs:24-28` 与 `:362-363` 注释：跨引擎抗锯齿允许差，结构性缺口/大片错色用 `paint` + `blob` 抓）。

### 5.2 对照臂 `irOriginal` 的 `irVsOld` 差异归因（DPR2 失败坐标与原因）

`irOriginal` 与 `irAlignedTemplate` 的互比（纯差验证）：DPR1 两者仅差 `1426` 个 `delta=1` 像素（halo `0.55` alpha 量化差），`delta>4=0`；**DPR2 两者差 `29685` 像素、`delta>4=24331`、`maxDelta=215`**，证明 DPR2 的 `irVsOld` 失败来自 IR 数据 SDF 与旧臂的坐标系差异。

`irOriginal` vs `oldPipeline`（DPR2，base）Top 差异样本坐标（物理像素与 CSS 坐标，完整 64 条见 JSON `perDpr.dpr2.arms.irOriginal.irVsOld.topDiffSamples`）：

| 物理像素 `(x,y)` | CSS 坐标 | `delta` | `irOriginal` RGB | `oldPipeline` RGB | 原因分类 |
|---|---|---|---|---|---|
| `(61,1158)` | `(30.5, 579.0)` | 215 | `[15,20,32]`（被裁掉） | `[230,115,68]`（橙色） | `clip.outer` 圆角模板：旧臂 `insideRounded` 在 CSS px `u_size` 下算覆盖，`irOriginal` 在 CSS rect 上把 `size/radii` 乘了 `u_scale=2` 却仍在 CSS 映射的片元位置 `v_pos` 上比较，覆盖判定阈值偏移 |
| `(62,1158)` | `(31.0, 579.0)` | 215 | `[15,20,32]` | `[230,115,68]` | 同上（模板边缘 1 个样本翻转即整像素反转，`maxDelta=215`） |
| `(64,1159)` | `(32.0, 579.5)` | 215 | `[15,20,32]` | `[230,114,69]` | 同上 |
| `(395,828)` | `(197.5, 414.0)` | 207 | `[15,20,32]` | `[111,227,196]` | `clip.outer.bar` 上沿圆角模板：旧臂 `setClip` 模板只画 `clip` 形状本身（`[16,410,190,170]` r=22），IR `packFillInstance` 与 `u_scale=2` SDF 在 r=22 圆弧处的二值边界与基线不一致 |
| `(396,829)` | `(198.0, 414.5)` | 207 | `[15,20,32]` | `[111,227,196]` | 同上 |

按 20 CSS px 高度分桶统计 `irOriginal` 对 `oldPipeline` 的 `delta>4` 像素（DPR2，base）：`y=0..20`（panel 顶圆角）`2034`，`y=120..140`（card 顶圆角）`2108`，`y=140..160` `2498`，`y=160..280` 每 20px 带约 `880`（三张卡左右直边/ring 边缘整列差异！），`y=280..300`（卡底圆角）`2764`，`y=300..380`（pill 与 progress 圆角）合计 `5569`，`y=410..560`（裁剪区）合计 `2269`。
- **直边环带（`y=160..280` 每 20px 固定 `880` 像素）的原因**：基线 `insetFill`（`renderer.js:3890-3936`）的 `frame(rect)` 未吸附、且 `INSET_FRAGMENT` 的 `rounded` 直边用 `clamp(0.5 - max(e.x,e.y), 0, 1)` 在 CSS px 下计算；而 `irOriginal` 把 `rect` 换成整数吸附后的 box 并把 `insets/radii/size` 乘 `u_scale=2` 后在 CSS 像素插值坐标上比较，使得环的内孔边界整体偏移 1 个 CSS px，形成贯穿整条边的 `delta>4` 像素列。
- **对齐后为何变成 0**：`irAlignedTemplate` 让 IR 的 `v_pos`/`v_size`/`v_r01`/`v_r23`/`v_insets` 全部回到 CSS 逻辑像素（与基线 `VERTEX` 完全一致），模板直接走 `packFillInstance` 产出的 snapped `a_rect` 与 `PRIM_MODE.FILL` 的 `insideRounded`（与基线 `fill` 共用同一数学公式），ring 颜色 alpha 按基线 `quantizeAlpha` 量化。三者叠加后，DPR1/2 下 `irVsOld` 每一像素 RGB 差均为 **0**（`diffPixels=0`），无需放宽任何阈值。

### 5.3 裁剪模板为什么不会增加数据 draw

`applyClipSet` 仍按 `clipSetId` 邻接分段只在切换时执行：外层 `clipSetId=1` 画 1 个模板 shape，内层 `clipSetId=2` 清 stencil 后按链画 2 个模板 shape，`clipSetId=0` 关 stencil 不画模板。模板 draw 合计 **3**，数据 `drawArraysInstanced` 合计 **3**（26+3+3 个实例），总 draw **6**。

---

## 6. 真实 GL 计数与包装器自检【实测】

### 6.1 每帧 GL 计数（`Object.defineProperty` 原地包装真实 `gl` 实例，保留原型链；无 Three 混入，本页无 Three）

| 指标 | `oldPipeline`（DPR1/2 相同） | `irOriginal`（DPR1/2 相同） | `irAlignedTemplate`（DPR1/2 相同） |
|---|---:|---:|---:|
| `drawArrays` / `drawArraysInstanced` | 38 / 0 | 0 / 6 | 0 / **6** |
| `drawCallsTotal`（总 draw） | 38 | 6 | **6** |
| `dataDrawCalls`（未标 `inTemplate` 的 draw） | 38（基线内部 stencil 模板 `fill` 也在此列，见下方精确分解） | 3 | **3** |
| `clipTemplateDraws`（IR 显式 `inTemplate` 区间 draw） | 0（基线内部模板 draw 未打 IR 标记，已含在总 draw 38 中） | 3 | **3** |
| `instancesDrawn`（实例化 draw 的实例总数） | 0 | 32 | **32** |
| `useProgram` / `programSwitches` | 38 / 24 | 1 / 1 | **1 / 1** |
| `bindFramebuffer` | 38 | 0 | **0** |
| `clear` / `stencilClear` 计数 | 7 / 13 | 3 / 6 | **3 / 6** |
| `uniform` 调用总数 | 594 | 3 | **3** |
| `blitFramebuffer`（MSAA resolve 到屏） | 1 | 0 | **0** |
| 稳态 `bufferSubData` / `texSubImage2D` | 0 / 0 | 0 / 0 | **0 / 0** |

- 基线 `oldPipeline` 的 **38 次 `drawArrays`** 精确分解（由基线调用条件逐项核实）：① 可见内容 draw **28** 次（32 个槽中 `card0.halo`/`card2.halo` 颜色 alpha=0 被 `isTransparent` 判为边框不 solid 而在 `renderer.js:3269` 跳过，`card0.indicator`/`card2.indicator` 颜色 alpha=0 在 `renderer.js:5004` `tint[3]>0` 处跳过，其余 28 个各画 1 次）；② `setClip` stencil 模板重画 **9** 次 `fill`（关闭快路径后：进入 `outer` 1 shape×1 次、`inner` 2 shapes×3 次元素、回到 `outer` 1 shape×2 次 bar/band，共 `1+6+2=9` 次）；③ `present()` 在 `alpha:false` 下走全屏四边形贴图 **1** 次 draw（`renderer.js:4854`，`directBlit=false`）外加 1 次 `blitFramebuffer` resolve。合计 `28+9+1 = 38` 次，与实测完全吻合。这是基线通用逐元素管线与矢量实例批在 draw 模型上的预期差异，也是 ADR-006/014 推实例批的原因。
- 对齐前后 `irOriginal` 与 `irAlignedTemplate` 的 **6 次 draw、3 次数据 draw、3 次模板 draw、1 次 `useProgram`、0 次 `bindFramebuffer`、3 次 `uniform` 调用逐项完全相等**，证明模板公式对齐零 draw 代价。
- **包装器无损自检（`docs/06` §5.4）**：对每臂分别关闭/开启包装器重画并截图对拍，`oldPipeline`、`irOriginal`、`irAlignedTemplate` 三臂 `wrapper ON vs OFF` 的 `delta>4`、`maxDelta`、`diffPixels` 均为 **0**（`pass=true`，DPR1/2 与 updated 均通过）。

### 6.2 负对照（证明门「有牙」，不接受全绿假象）【实测】

在 `base` 与 `updated`、DPR1/2 下均做了三类负对照（下表为 base 实测值，updated 同规律）：

| 负对照 | 注入内容 | 检出指标（DPR1 / DPR2） | 注入后门是否 FAIL | 结论 |
|---|---|---|---|---|
| IR 槽平移 2 CSS px | `irAlignedTemplate` 的 `panel.title` 槽 x 平移 `+2px` | `delta>4` = **88 / 360** 像素，`maxDelta` = **136 / 136** | **是**（0/>2 硬门立即失败） | 像素门有牙 |
| IR 槽颜色反转 | `panel.title` RGB 颜色反转 | `delta>4` = **2076 / 8292** 像素，`maxDelta` = **173 / 173** | **是** | 颜色门有牙 |
| 盒偏差注入 1 px | `panel.title` 候选盒 `x += 1px` 后对真实 DOM `getBoundingClientRect()` 比 | `maxBoxDelta` = **1 / 1**（`>0.5`），`rectDiffCount` = **1**，`maxBoxDeltaAt = 'panel.title'` | **是** | 盒门有牙 |
| 负对照后恢复干净 IR | 重新无参数 `renderArm('irAlignedTemplate')` | 与原干净 IR 截图 `delta>4=0, maxDelta=0` | 恢复 PASS | 无状态残留污染 |

---

## 7. 实测结论汇总

### 7.1 【实测通过项】

1. **对齐 ADR-009 模板公式后的 IR 臂 `irAlignedTemplate` 的两套正式像素/盒门全部 PASS**（腾讯云 Chromium 140 / SwiftShader / 4×MSAA，DPR=1 与 DPR=2，`base` 与 `updated` 两状态）：
   - 官方 `vsChrome`：`paint=0 ≤ 0.005`、`blob=0 ≤ 16`、盒 `maxBoxDelta=0 ≤ 0.5px`（32/32 盒，`onlyReference=0`、`onlyAdapted=0`）、`ink`/`inkMass` 按官方非文本分支为 `notApplicable`。
   - 内部 `irVsOld`（对真实基线 `renderer.js`）：`delta>4 = 0`、`maxDelta = 0 ≤ 2`、`diffPixels = 0`（逐像素全等）。
2. **对照臂 `irOriginal` 的官方 `vsChrome` 门通过**：`paint=0`、`blob=0`、盒 `≤0.5px`（DPR1/2）。
3. **GL draw 与上传计数无回退**：对齐模板不增加数据 draw（数据 draw=3、模板 draw=3、总 draw=6、`useProgram=1`、`bindFramebuffer=0`、帧内 `uniform`=3），与 M21 原型结构一致。
4. **门有效性验证通过**：2px 平移、颜色反转、盒 +1px 三类负对照均检出 FAIL；包装器 ON/OFF 无损自检三臂全 0 差通过；纯 Node 单测 14 项全过，`audit` 全量 `npm test` **534/534 pass、0 fail、0 skip**。

### 7.2 【仍未过项 / 未覆盖边界（如实声明）】

1. **对照臂 `irOriginal` 的内部 `irVsOld` 门在 DPR=2 仍未过**：base `delta>4=24331, maxDelta=215`（updated `24119, maxDelta=215`）；`irAlignedTemplate` 通过，说明是 M21 原 shader 的 `u_scale` 设备像素 SDF / `ring` alpha 量化偏差所致，但不能把 `irOriginal` 写成双 DPR `irVsOld` 达标。
2. **对 Chrome 原始未涂白 `maxDelta` 仍然很高（215/215），且 `oldPipeline` 基线自身也一样高**：硬件 stencil 二值裁剪与 Chrome Skia 连续圆角裁剪 AA 在圆角边界的差异**没有消除，也不会被对齐模板消除**；官方 `vsChrome` 门允许这类参考图强梯度边缘的 AA 差（涂白后 `paint=0/blob=0`），但若未来要求与 Chrome 原始像素 `maxDelta≤2`，硬件 stencil 裁剪本身做不到，需另开机制评估（ADR-009 第 4 条片元 SDF 后期默认 off 候选或 ADR-014 可推翻条件），本次不越权改裁剪算法。
3. **`ink` / `inkMass` 本夹具未测（`notApplicable`）**：本纯矢量夹具没有文本节点，按 `render-golden.mjs:437` 非文本分支跳过。**若后续夹具加入文本，必须设 `TYPORA_TEXT=1` 重跑，按 `ink ≤ 0.5` / `inkMass ≤ 0.15` 实测判定。**
4. **环境覆盖边界**：本次实测在腾讯云 Linux Chromium 140 + SwiftShader（CPU Vulkan 软件光栅，4×MSAA）上完成；历史 M21 的 `186/166` 来自 Windows Chrome 159 + AMD Radeon D3D11，未在本机 Windows 硬件 GPU 上重跑（遵守本机零 Chrome 铁律），不同 GPU 驱动的 MSAA 样本位置/解析度舍入可能使原始 `maxDelta` 数值不同（同一 `vsChrome` 涂白门与 `irVsOld` 同引擎两臂一致性预期不变，但在硬件 GPU 上重验仍列为后续验收项）。
5. **仅覆盖本 32 槽矢量夹具，不等于 M1 里程碑整体达标**：未覆盖真实游戏 `mountIR`、文字批 B、非轴对齐 `world` 变换的 `setClip`（本次三臂模板均为单位矩阵 `world`，IR 模板实例 `a_mat_linear` 为恒等）、`clip-path` 多边形、图片纹理、backdrop 组岛 FBO，也未测 M1 性能账本与 L1 单槽 `≤0.05ms` 硬门。基线 `setClip` 支持 `shape.world` 矩阵（`renderer.js:4507`），而 IR 模板实例当前按恒等矩阵打包，接入含旋转/缩放裁剪的场景时需要额外对齐。

---

## 8. 交付文件与复现命令

### 8.1 新增文件（全部在本 mission scope 内）

- 测试页 `audit/prototypes/pixel-gates/`：`index.html`、`app.mjs`、`shader-source.mjs`、`scene-items.mjs`、`fixture.html`、`fixture.css`（后两个为 `batch` 同内容拷贝，仅作独立目录自包含服务）。
- 工具 `audit/tools/pixel-gates/`：
  - `metrics.mjs`：官方 `paint`/`blob` 精确算法、`irVsOld`/`delta>4`/`maxDelta`、盒差、M21 原始口径、区域归因纯函数。
  - `run-pixel-gates.mjs`：CLI runner（支持 `--out <dir>`、`--typora-root <dir>`、`--samples N`、`--audit-root`、`--state base|updated`、`--executable-path`）。
  - `run-remote.mjs`：从 Windows/本机打包 scope 文件与基线只读 `renderer.js`/`background.js` 上传腾讯云，经 `audit-with-browser-lock` 串行执行、回收 JSON/PNG 并清理远端 `~/audit-work/m47-pixel-gates/`。
- 测试 `audit/test/pixel-gates/`：`metrics.mjs`（测试助手，含无 `node_modules` 时的纯 JS PNG/pixelmatch fallback 并与官方库交叉验证一致）、`vs-chrome-official.test.mjs`、`ir-vs-old-and-static.test.mjs`（Node 24 `node --test` 会把 `test/` 下该 helper `.mjs` 也列为 1 个文件级 pass，因此 `npm test` 总计为 534 pass = 519 原有 + 14 子测试 + 1 helper 文件级）。
- 报告与实测产物 `audit/reports/pixel-gates/`：`PIXEL-GATES-REPORT.md`、`pixel-gates-results.json`、`updated/pixel-gates-results.json`，以及 `dpr1/`、`dpr2/`、`updated/dpr1/`、`updated/dpr2/` 下关键臂与 Chrome 参考图 PNG 和 diff PNG（总计约 1.6MB）。

### 8.2 复现命令

```bash
# 1. 纯 Node 单测（本机可跑，绝不启 Chrome）
cd audit
node --test test/pixel-gates/*.test.mjs   # 14 pass / 0 fail / 0 skip
npm test                                  # 534 pass / 0 fail / 0 skip

# 2. 实测（推荐从本机通过 run-remote 上传到腾讯云执行并自动清理/回收）：
cd audit
node tools/pixel-gates/run-remote.mjs --out out/m47-pixel-gates-check --samples 64
# 或直接在腾讯云 audit-tencent 上（所有启动 Chromium 的命令必须经锁包装）：
PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright \
NODE_PATH=/opt/audit-runner-tools/node_modules \
AUDIT_NODE_MODULES_DIR=/opt/audit-runner-tools/node_modules \
/usr/local/bin/audit-with-browser-lock timeout 240 /usr/local/bin/node \
  tools/pixel-gates/run-pixel-gates.mjs --out out/pixel-gates --typora-root <typoraRoot> --samples 64
```
