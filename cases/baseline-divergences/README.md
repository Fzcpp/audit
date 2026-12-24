# Baseline Divergences 离线复现夹具（docs/08 Part A）

本目录为 `audit/docs/08-BASELINE-DIVERGENCES.md` Part A 的 8 组基线（typora `c8b2f04`）疑似缺陷提供**自足、零外链资源、可独立在浏览器打开**的离线 HTML 夹具。配套运行器在 `audit/tools/repro/run-divergence-cases.mjs`。

## 纪律声明（重要）

- 本目录全部夹具在本任务中**未做浏览器动态复现**（任务纪律禁止启动 Chrome / Playwright / 浏览器；证据分层：HTML/CSSOM/DOM 断言依据 WHATWG DOM、HTML、CSSOM、CSS Text、CSS Font Loading、Pointer Events 规范与 Chromium 既定行为，标【规范/标准确定，未做浏览器动态复现】；typora 侧差异依据 `typora-wt-audit` `c8b2f04` 源码静态核对，标【代码实证】）。
- 每个 `index.html` 内联所有 `<style>` 与 `<script>`，图像用内联 SVG `data:` URI，不请求任何外部脚本、样式表、字体或图片。禁止 `eval` / `new Function`。
- 所有 `checks` 的 `expected` 均按 **Chrome 原生 DOM / CSSOM 标准行为**设计：在原生 Chrome 下应当全部 `pass === true`。typora shim/引擎跑同一夹具后，差集 `divergence = chromePass && !typoPass` 即严格可复现的 DOM 层差异。引擎内部不可从 DOM 直接观察的指标（段纹理 `region`/`__typoraBuildRunProbe`、`TemplateCache` `templateEntries`、真实输入通道转换结果、外部截图像素 ROI）放在 `evidence` / `expectedEvidence` / `window.__*ExternalProbe`，由外部 runner 采集到 `externalEvidence` 与 `externalChecks`，不硬写成导致 Chrome 假失败的 DOM 断言。

## 输出协议（每案一致）

每个页面执行完同步或异步检查后在页面脚本作用域写入：

- `window.__divergenceResult = result`（同时镜像到 `globalThis.__divergenceResult`，兼容 typora 把 shim `window` 挂到宿主全局的场景）
- `result` 结构：
  - `caseId`：与目录名完全一致（如 `01-dataset-delete-property`）
  - `title`：人类可读标题
  - `mode`：默认 `'chrome-native'`
  - `checks`：数组，每项 `{ id, claim, expected, actual, pass, detail }`（`expected`/`actual` 均为 JSON 安全值，不会丢键；`id` 在单例内唯一）
  - `evidence`：DOM 读回、时序采样或内部诊断快照（Chrome 与 typora 对照用）
  - `expectedEvidence`：外部证据/内部指标的采集口径说明（不参与假 DOM 必过断言）
  - `externalProbes`：外部 runner 可采集的探针名列表
  - `summary`：`{ passCount, total }`
- `document.title = 'DONE:' + CASE_ID + ':' + passCount + '/' + checks.length`（若外部 runner 预置了 `globalThis.__hostDocument`，也会同步更新宿主 `<title>` 与宿主 `<pre id="out">`）
- `<pre id="out">` 的 `textContent` 写入格式化 JSON，方便人直接双击 HTML 查看。

## 8 案清单、对应 docs/08 条目与 Chrome 预期依据

| # | 目录（`caseId`） | docs/08 Part A 条目（行号） | 基线 `c8b2f04` 代码锚点 | Chrome 原生 `pass` 预期与依据 |
|---|---|---|---|---|
| 1 | `01-dataset-delete-property` | A1（`08-BASELINE-DIVERGENCES.md:42-58`） | `compat/src/ui/tree.js:4307-4328`（Proxy 五个 trap 无 `deleteProperty`；`getOwnPropertyDescriptor` 恒返回无 value 描述符） | **全部 DOM 严格断言 pass**：HTML `dataset` 规范要求 `delete` 映射 `removeAttribute('data-…')`，`in` 为 false、`hasAttribute` 为 false、`Object.keys` 同步、`getOwnPropertyDescriptor` 存在键含 `value`、不存在键返回 `undefined`；另含 70ms 延迟删除后手牌点击守卫解除的业务模拟（对标 `games/clash-royale/src/main.ts:518,575-576`）。 |
| 2 | `02-filter-drop-shadow` | A2（`08-BASELINE-DIVERGENCES.md:62-94`） | `src/gl/renderer.js:1629,1661-1663,1670,1920-1924`；`test/css-effects.test.mjs:51-57` | **CSSOM 计算值 + 页内 2D canvas 探针 pass**：`getComputedStyle` 的 `filter` 保留 `drop-shadow(`/`blur(`；CSS Filter Effects 规定 filter 不改布局盒（60×40）；2D `ctx.filter` 的 drop-shadow 在偏移区产生非零 alpha、blur 在原锐利边缘外产生非零 alpha。**真实页面 CSS filter 渲染**由外部 runner 对纯白背景上的 `shadowRoi`/`blurEdgeRoi` 做 `page.screenshot` 像素采样（外部证据，见 `expectedEvidence.externalScreenshot`）。 |
| 3 | `03-attribute-value-dedup` | A3.1–A3.3（`08:98-138`） | `tree.js:4728-4746,4755-4776,2290-2314,872-926,616-646,4024-4032,3873-3915,4822-4830` | **DOM/HTML 标准断言 pass**：同值 `aria-pressed` 不改几何；`setAttribute` 把值转 DOMString、HTML 属性名 ASCII 小写、`style` 属性同步内联样式；缺失属性 `getAttribute === null`（严格 null）；color-only 类与 `z-index` 类切换恢复 computed 值；`img.src` 绝对 URL 反射而 `getAttribute('src')` 保持字面。同值 `setAttribute` 是否发 W3C `MutationRecord`、同值 `img.src=` 的 `load` 事件重发次数与 `cloneNode` 瞬态 `complete` 均放 `evidence` 由 Chrome 实测真值对照（按 `08:765-766` 要求不凭直觉硬编码）。 |
| 4 | `04-events-w3c-semantics` | A4.1–A4.9（`08:142-249`） | `tree.js:4842-4948,4994-5007`；`shim.js:47,60-67,283-312,377-378,465-476,786-872,1084-1128,1201-1235`；`events.js:182-184,218,378-503` | **W3C DOM 事件标准断言 pass**：capture 顺序 `win-cap → doc-cap → outer-cap → inner-cap → inner-bub`（target 上按注册顺序调用）；`removeEventListener` 按 capture 匹配；window `{once:true}` 只触发一次；`stopPropagation` 保留同节点后续监听而 `stopImmediatePropagation` 阻止；`PointerEvent` 构造字段透传；合成 `contextmenu` 可取消 `button=2`；`inert` IDL 反射布尔属性且阻断后代 `.focus()`；`ResizeObserver` 初报 content-box 200px、改宽 360px 再报、同值不重报；`window.MutationObserver` 可构造并投递 childList/attribute 记录；`document.baseURI` 为 http(s) URL 且可解析相对路径。**宿主右键、双指 touch、inert 坐标点击**由 runner 通过 CDP 输入采集（`externalChecks`）。 |
| 5 | `05-innerhtml-parser` | A5.1–A5.6（`08:253-316`） | `tree.js:4460,1098-1201,4017,3873-3930,4728-4746`；`shim.js:794-799,786-872,60-67` | **DOM/HTML/CSSOM 标准断言 pass**：`innerHTML` getter 返回序列化标签（非 `textContent`）且 round-trip 保留 `span`/`br`；文本与属性实体解码（`&amp;`、`&lt;`、`&nbsp;`、`&#65;`、`&#x42;`），`textContent=` 不解码实体（防过度修复对照）；内联 style 引号/括号内分号不切断 `url(data:…;…)`；`innerHTML` 里的 `<canvas>` 有 `getContext('2d')` 且可画出 `[255,0,0,255]`、宽高 IDL 为 64/48；`img.crossOrigin` 反射 `crossorigin`；完整 `parentNode` 父链（含文本节点父、`document.documentElement.parentNode === document`、`document.parentNode === null`、detached/移除后为严格 `null`）。图片加载时序与克隆读回放 `evidence`。 |
| 6 | `06-font-cache-generation` | A6.1–A6.4（`08:320-388`） | `src/text/glyphs.js:447-450,483-540,814-835`；`src/layout/rust-backend.js:70-95`；`src/page/boot.js:1480-1494`；`compat/src/css/compile.js:466`；`compat/src/dom/shim.js:857-868`；`src/page/wx-globals.js:274` | **DOM/CSSOM/FontFaceSet 标准断言 pass**：`style.wordSpacing`/`font-stretch` 内联反射与 computed `word-spacing`；`word-spacing: 24px` 在固定 140px 宽容器内比 0px 折行更高、动态改写触发重排（直接验证 `STYLE_KEYS` 是否把 `wordSpacing` 传给内核）；`fontVariantNumeric` computed；SVG `fill`/`stroke` computed 为 `rgb(...)`；`document.fonts.status`/`load()` Promise 数组/`add`+`has`+`delete`+`size` 集合语义/事件属性表面/`check()` 布尔返回。`glyphs.js` 内部 `widthCache`/`metricCache` 为不可从 DOM 直读的 Map，仅写 `evidence.internalCacheNote` 与外部探针说明。 |
| 7 | `07-shadow-margin-metrics` | A7.1–A7.4（`08:392-480`） | `src/page/scene.js:4134-4159,4175`；`src/gl/renderer.js:3539-3566,4173-4332,2293-2307,3763-3782`；`src/layout/wasm-kernel.js:705-733,1356`；`src/layout/rust-backend.js:71`；`layout-kernel/src/style.rs:305-306` | **DOM 几何与 2D 预乘合成标准断言 pass**：354×168 / 354×90 盒尺寸不被 `rgba(255,…)` 阴影放大、computed `box-shadow` 保留 `255` 通道；`z-index`/`opacity` 不改盒几何；离屏层 `alpha=0.8` 子层经组 `globalAlpha=0.5` 合成后为有效 alpha 0.4（约 `rgb(121,38,58)`）。**内部指标**（`__typoraBuildRunProbe.regionPixels/viewportPixels`、段 `entry.region`、GL `createTexture`/`blitFramebuffer` 计数、`opacityGroupCenter` 截图 ROI 与 Chrome 对照）全部由 runner 外部采集到 `externalEvidence`，不伪装成 Chrome DOM check。 |
| 8 | `08-template-cache-wiring` | A8（`08:484-513`） | `src/page/boot.js:405,556,1454-1473,1456,2173,2390`；`src/layout/wasm-kernel.js:5381-5399,5457-5500,5845,3829-3841`；`src/layout/rust-backend.js:2470-2493`；`layout-kernel/src/v2_template.rs:263-298`；`layout-kernel/src/layout/cache.rs:763` | **DOM 输出正确性断言 pass（预期 Chrome 与 typora 都 pass）**：A8 按 `08:505-506` 回退路径输出字节等价、不产生错误几何或像素，因此本夹具诚实断言 100 次 `textContent` 更新后文本与节点数正确、等长 monospace 数字盒宽不变、事件派发计数正确。死接线证据在 `evidence.typographyTrace` 与 `externalEvidence.templateTrace`（`__typoraLayoutTrace` 中 `templateEntries` 最大值、`templateHits` 最大值、`oneUpsertFrames`），预期基线 `templateEntries` 恒 0。 |

## 如何在未来获得浏览器授权的任务里运行

1. 先按 `audit/AGENTS.md` §5 检查浏览器槽位：确认主工作树根（`git rev-parse --path-format=absolute --git-common-dir` 取父目录）下 `.team/chrome.lock` 不存在；确定性对拍任务在 `.team/slots/` 建自己唯一的槽文件（`owner/task/start`），确认同目录活跃槽总数 ≤2 且同一执行者只占 1 个。释放锁/槽用 `Rename-Item` 改名（不要 `Remove-Item`）。`run-divergence-cases.mjs` 默认只做只读 `.team/chrome.lock` 预检，不代建槽文件；测试环境（如远端 Linux 专用 runner）可用 `--skip-lock-check`。
2. 准备好装有 `playwright` 与 `esbuild` 的只读 typora 基线（如 `D:/Projects2027/lowpoly-game/typora-wt-audit`，含 `layout-kernel/dist/layout_kernel.wasm`）。**不要**在 typora 目录内写任何构建产物——runner 的所有构建输入与产物只写入 `--out`（且 `--out` 强制校验在仓库内、非 `cases/`、非 `typoraRoot`、非源码目录）。
3. 运行示例（在本目录未运行过的命令仅为未来授权用法说明）：
   - 仅原生 Chrome 生成基准：`node audit/tools/repro/run-divergence-cases.mjs --mode chrome-only --out audit/out/divergence-chrome`
   - 原生 Chrome + typora 完整引擎页（`startTypora` + Rust wasm + WebGL2）对拍：`node audit/tools/repro/run-divergence-cases.mjs --mode both --typora-root D:/Projects2027/lowpoly-game/typora-wt-audit --out audit/out/divergence-both`
   - 原生 Chrome + typora 完整引擎整页构建模式（`--mode build-game` 为显式整页构建模式，语义同 `both`，最贴近真实 `startTypora` 管线）：`node audit/tools/repro/run-divergence-cases.mjs --mode build-game --typora-root <typora路径> --out audit/out/divergence-build`
   - 原生 Chrome + DOM shim 对比（`--mode audit-shim` 会先跑原生 Chrome 基线臂，再用 esbuild 在内存打包 `compat` 的 `installDomShim`/`compileCSS`/JS 布局后端经 `page.route` 注入夹具 HTML：按 DOM 节点克隆水合宿主 `<body>` 子树（跳过 `script`/`style`/`src`）、编译内联 `<style>` 生成 `rules` 传入级联、先装好 shim 全局再以普通 `<script>` 顺序执行原夹具脚本，与 Chrome 基线计算 `chromePass`/`typoPass`/`divergence`，跳过 wasm/WebGL2，适合 A1/A3/A4/A5/A6 DOM 快速复现）：`node audit/tools/repro/run-divergence-cases.mjs --mode audit-shim --typora-root <typora路径> --out audit/out/divergence-shim`
   - 自定义注入：`--typora-runtime <js路径>`（若脚本暴露 `globalThis.__installAuditShim` 则自动调用）或 `--shim-inject --shim-bundle <已打包bundle.js>`。
4. 产物（只写 `--out`）：
   - `divergence-report.json`：含两臂原始 `checks` / `evidence` / `externalEvidence` / `externalChecks` 与 `comparison` 汇总。
   - `divergence-report.md`：Markdown 表格逐条列出 `chromePass`、`typoPass`、`divergence = chromePass && !typoPass` 与状态（`divergence`、`both-fail`、`chrome-fail-only`、`missing-in-typo` 等）。

## 供外部 runner / M33 对接的字段约定

- 读取结果优先级：`globalThis.__divergenceResult` → `globalThis.__typora?.dom?.window?.__divergenceResult` → `window.__divergenceResult`（或宿主 `<pre id="out">` JSON）。
- 完成标志：`<pre id="out">` JSON 非空或 `__divergenceResult` 出现；标题约定 `'DONE:' + caseId + ':' + passCount + '/' + total`（shim 下宿主 `<title>` 若预置 `__hostDocument` 会同步，否则 shim `document.title` 承载）。
- 页面脚本挂在 `window` 上的外部协作钩子：
  - `03`：`__typoraExternalAttrProbe()`
  - `04`：`__contextMenuProbe`、`__touchProbe`、`__inertClickProbe`、`__inputProbeTargets()`、`__clearInputProbeInert()`；夹具内裸 `MutationObserver`/`ResizeObserver`/`Event`/`PointerEvent` 即游戏作用域视角（typo 下对应 scope 参数注入的 shim 构造器）。
  - `06`：`__fontCacheExternalProbe()`
  - `07`：`__typoraExternalProbe`（若启用）、`__opacityExternalProbe()`、`__zIndexToggleProbe()`，以及 ROI `evidence.rois`。
  - `08`：`__templateExternalProbe()` 与 `evidence.typographyTrace`。
