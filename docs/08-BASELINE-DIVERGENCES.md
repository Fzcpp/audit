# 08 · 基线偏离：typora 存量缺陷静态审计与历史防回潮清单（08-BASELINE-DIVERGENCES）

> 本文分两部分：
> - **Part A**：对 typora 锁定基线 `c8b2f04` 的存量疑似缺陷静态审计 8 组全录（供 audit 在 DOM 桥接、IR、渲染与文本管线中规避或原生修正，并作为后续上游修复的候选清单）。
> - **Part B**：历史已证伪/止损优化路线的防回潮全表（17 项指定项全录 + 3 项活到默认开的正面对照），每条列实测数字证据、失败根因与 audit 未来若做相关机制时的准入前提。
>
> 关联文档：[00-VISION-AND-BOUNDARIES.md](00-VISION-AND-BOUNDARIES.md)、[01-ARCHITECTURE-OVERVIEW.md](01-ARCHITECTURE-OVERVIEW.md)、[02-IR-SPEC-AND-SLOTS.md](02-IR-SPEC-AND-SLOTS.md)、[03-RENDERING-AND-BATCHING.md](03-RENDERING-AND-BATCHING.md)、[04-LAYOUT-AND-TEXT-PIPELINE.md](04-LAYOUT-AND-TEXT-PIPELINE.md)、[05-DOM-BRIDGE-AND-FALLBACK.md](05-DOM-BRIDGE-AND-FALLBACK.md)、[06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md)、[07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md)、[DECISIONS.md](DECISIONS.md)。

---

## 0. 基线、引用与 Part A 铁律声明

- typora 基线：`c8b2f0486828f30492b4a9345bcd1f486a4a868e`（短 sha `c8b2f04`，PR #284），只读锁定于 `D:/Projects2027/lowpoly-game/typora-wt-audit`。下文所有 `路径:行号` 默认相对 **typora 仓根**、均在 `c8b2f04` 实际打开核对；游戏代码写 `games/<id>/...:行号`；根仓报告/文档加「根仓」前缀。
- 配置入口：`AUDIT_TYPORA_ROOT`（默认解析到 `audit/` 同级的 `../typora-wt-audit`），锁定清单 `audit/typora-baseline.json`；游戏根 `AUDIT_GAMES_ROOT`（默认 `../games`）。目标仓 `Fzcpp/audit`（private，`https://github.com/Fzcpp/audit.git`），许可证 PolyForm Noncommercial 1.0.0（与 typora PR #278 对齐）。

> **Part A 统一铁律声明（每条结论均适用）**
> 1. **Part A 全部为【静态审计待复现】（静态审计结论），尚未在 Chrome 做动态复现；下文 A1–A8 每组标题统一带此标签。** 本轮严格遵守「禁止启动 Chrome/Playwright/任何浏览器、禁止跑浏览器测试」的纪律，所有 Chrome 复现用例都是**设计稿（待执行）**。
> 2. 为减少纯阅读误读，其中部分纯 JavaScript 逻辑（`UINode`/`parseFragment`/`dataset`/`setAttribute`/`installDomShim`/事件派发/`ResizeObserver` 回调次数/`styleSignature` 键表与 `STYLE_KEYS` 长度）在本地用 **Node 直接 import 本地模块执行**做了逻辑层核对，文中标注「纯 Node 逻辑核对（非 Chrome）」——这验证了 JS 代码分支本身的行为，**不等同于 Chrome 真页面 DOM/排版/事件循环下的动态复现**；另有少量历史本地忽略区产物（PNG/`render-cache.json`）只读复算，也单独标明来源文件与 mtime，不冒充本轮新跑 Chrome 的结果。
> 3. **修进 typora 主线前必须先写 `conformance/pending/` 有牙用例验证**（用原版官方 Chrome 生成 golden，确认用例在修复前对 typora 稳定复现失败、修复后 PASS），本轮**不在 typora 仓动手改任何文件**。
> 4. `pending` 用例取号纪律：当前 `c8b2f04` 的 `conformance/cases.json` 为 **208 例、`next=221`、最大已用 `number=220`**（`next` 已领先最大已用号，说明存在预留号段如历史 `#211`/`#213` 一类占号差）。任何用例转正**不得自行挑号**，须向 Chief 申请当前 `next`、只追加且单调不回退，全仓同时最多 1 个改 `cases.json` 的 PR（根仓 `HANDOVER-2026-12-24/06-主机工具链操作与防踩坑手册.md:38-40,247`）。测试 `pending` 目录临时夹具时用 `git checkout -- conformance/cases.json` 还原临时登记并用 Node `fs.rmSync` 只删本次临时目录（根仓 `HANDOVER-2026-12-24/06:39`）。
> 5. 严重度初判（P0/P1/P2）全部为 **【估算/推断】**，是静态影响面初判：P0 = 直接破坏核心可玩性/崩溃/安全红线；P1 = 明确交互功能失效或显著性能/视觉缺陷、有真实游戏代码路径命中；P2 = 局部体验、边缘兼容或纯浪费开销。最终定级以 Chrome 动态复现与游戏实测影响为准。

---

## Part A · typora `c8b2f04` 存量疑似缺陷 8 组全录

### 总览索引

| 组 | 缺陷主题 | 核心代码位置（基线 `c8b2f04`） | 代表性受影响游戏/场景 | 严重度初判【估算/推断】 | 建议上游修复 |
|---|---|---|---|---|---|
| A1 | `dataset` Proxy 无 `deleteProperty` | `compat/src/ui/tree.js:4307-4328`；`games/clash-royale/src/main.ts:575-576,518` | clash-royale 手牌拖拽后点击选牌 | **P1** | 是（优先 P1） |
| A2 | `filter` 的 `drop-shadow()`/`blur()` 未实现且判定集同名用例假绿 | `src/gl/renderer.js:1629,1661-1663,1670,1920-1924`；`games/clash-royale/ui/game.css:477` 等；`test/css-effects.test.mjs:51-57` | clash 卡图/皇冠/结果徽章投影；判定集 `filter-drop-shadow` | **P1（视觉）+ 测试门失效** | 是（修渲染 + 修 golden/判定夹具同步） |
| A3 | `setAttribute` 无同值跳过；`LAYOUT_CLASSES` 全局类名误伤；`img.src` 同值重置 `complete` | `compat/src/ui/tree.js:4728-4746,2295-2302,872-925,4025-4031,3873-3882` | boxhead `aria-pressed`/`empty`、clash `is-selected`（z-index）、手牌图标 HUD | **P2（单项）/ P1 组合（叠加致多余重排）** | 是（拆小 PR，附 pending） |
| A4 | 事件系统九连缺陷（capture / 两种 stop / pointerType / pointerId / contextmenu / inert / ResizeObserver / MutationObserver / baseURI） | `tree.js:4842-4948`、`compat/src/dom/shim.js:47,60-67,284-312,465-476,786-872,1127-1128` 等、`compat/src/ui/events.js:184,218,378-503` | fruit-ninja、boxhead、clash、random-dice、crossy-road | **P1 为主（个别通用 API 缺口 P2）** | 是（按子项拆 PR，禁止一个大杂烩 PR） |
| A5 | `innerHTML` getter 返 textContent、解析器不解实体、`style` 按 `;` 切、`new UINode` 绕 createElement、未挂载先 `startImgLoad`、`parentNode` 未映射 | `compat/src/ui/tree.js:1098-1201,4460,3873-4031,4017,4822-4830` | 所有动态 `innerHTML` 富文本/内联 `data:` 背景图/`<canvas>` 节点/标准父链遍历 | **P1（canvas/实体/parentNode）/ P2（getter 序列化）** | 是（解析器与节点映射分开修） |
| A6 | 字体晚到不清 `widthCache`/`cells`、`STYLE_KEYS` 84 漏 `wordSpacing`/`fontStretch`、wx 字体加载与 variant 三缺口 | `src/text/glyphs.js:447-450,483-540,814-835`；`src/layout/rust-backend.js:70-95`；`compile.js:466`、`shim.js:857-868`、`wx-globals.js:274` | CJK 字距、自定义字体晚到换脸、`tabular-nums` 数值对齐 | **P1** | 是（字体度量缓存代次合并修；wx loadFont 需专项设计） |
| A7 | `buildRun` boxShadow 正则抓 rgba 255 撑满全屏、不传 `reuse` 全视口 MSAA、`pushLevel` 未开 layerMode 致 `srcA²`、`styleSignature` 含 opacity/zIndex 空转 | `src/page/scene.js:4134-4159`；`src/gl/renderer.js:3539-3566,3763-3782,4173-4332,2293-2307`；`src/layout/wasm-kernel.js:705-733`、`src/layout/rust-backend.js:71` | clash 卡组头部/卡片段缓存重烘、动态 opacity 组 alpha、z-index 切换误排 | **P1（boxShadow margin 与 srcA²）/ P2（reuse 与签名空转）** | 是（margin 正则与 layerMode 优先小 PR） |
| A8 | Rust `TemplateCache` 死接线连带 `DeckOps8` 纯文本快路径恒不触发（且死探测排在字段比对之后） | `src/page/boot.js:405,556,1454-1473,1456,2173,2390`；`src/layout/wasm-kernel.js:5381-5399,5457-5500,5845`；`layout-kernel/src/layout/cache.rs:763` | 全游戏 1-upsert 纯文本 delta 路径（timer/elixir/计数器） | **P2（死代码与探测开销，非错误输出）** | 是（清理死接线或重设计接线前先删死探测顺序，不建议恢复 warm） |

---

### A1 · `dataset` Proxy 缺 `deleteProperty` trap，`delete el.dataset.x` 静默失效 【静态审计待复现】

- **现象**：`UINode.prototype.dataset` getter 每次返回 `new Proxy({}, ...)`，代理陷阱只有 `get`、`set`、`has`、`ownKeys`、`getOwnPropertyDescriptor`，**没有实现 `deleteProperty`**。JavaScript 对代理执行 `delete el.dataset.dragged` 时回落到对代理目标（空普通对象 `{}`）的默认 `[[Delete]]`，删除的是空目标上并不存在的 `dragged` 属性并返回 `true`，**完全不触碰 `node.attrs['data-dragged']`**。结果代码看似删除成功、`'dragged' in el.dataset`（走 `has` trap）仍为 `true`、CSS `[data-dragged]` 选择器继续匹配。
- **证据 `文件:行号`【代码实证】**：
  - `compat/src/ui/tree.js:4307-4328`：`get dataset()` 与 Proxy 五个 trap（`get` 4310–4314、`set` 4315–4318、`has` 4319–4321、`ownKeys` 4322–4326、descriptor 4327）；对应属性写入走 `setAttribute('data-' + camelToKebab(...), value)`（`:4316`），而 `removeAttribute` 实现明明存在（`:4755-4776`）却没被 dataset 调用。
  - 游戏侧：`games/clash-royale/src/main.ts:575` `el.dataset.dragged = '1';`、`:576` `window.setTimeout(() => { delete el.dataset.dragged; }, 70);`、`:517-522` 手牌 `click` 监听器内 `:518` `if (el.dataset.dragged === '1') return;`。
  - 纯 Node 逻辑核对（非 Chrome）：执行 `el.setAttribute('data-dragged','1'); delete el.dataset.dragged;` 后 `el.getAttribute('data-dragged')` 实测仍返回 `'1'`。
- **受影响游戏与场景**：clash-royale 对战手牌交互——手指/鼠标拖动卡牌松手 `finish` 时设置 `data-dragged='1'` 用于在 70ms 内屏蔽拖拽结束紧随的那次合成 `click`（`:518` 防误触选牌）。在 typora 下 `70ms` 后的 `delete` 删不掉，`data-dragged` **永久停留在 `'1'`**（直到 `handSignature` 变化触发 `handEl.innerHTML=''`（`main.ts:512`）重建该 DOM 节点），导致这张手牌 DOM 元素后续点击事件在 `:518` 恒 `return`：`audio.unlock()`、`game.selectCard(i)`、点击音效都不再执行——**拖拽过一张手牌后，该手牌元素的「点击选牌」被长期废掉**（`el` 未重建期间一直如此）。
- **严重度初判**：**P1**（直接破坏核心出牌「点选卡牌」交互，有精确真实代码路径命中；若游戏主要靠拖拽出牌部分掩盖了点击选牌失效，仍未消除右键/点选手牌的预期操作缺口）。
- **建议最小 Chrome 复现用例设计**（建议 `pending` 名 `dataset-delete-property`，取号按 Chief 分配）：
  1. 页面上放一个 `<button id="b" data-state="idle">` 与状态显示文本；脚本绑定：按钮 click 计数器 `c++` 显示，并模拟 `el.dataset.dragged = '1'; setTimeout(() => delete el.dataset.dragged, 30)`，90ms 后再程序派发或真实点击按钮；
  2. 同用例内直接断言四件基本事实（先无定时器最小化）：`el.dataset.foo = 'bar'; delete el.dataset.foo;` 后 `el.getAttribute('data-foo') === null`、`'foo' in el.dataset === false`、`!el.hasAttribute('data-foo')`、再次 `el.dataset.foo = 'baz'` 后值更新为 `'baz'`；
  3. 原版 Chrome golden：显示 `removed=1 clicksAfter=2`，`paint=0` 预期；typo 现状预期 `getAttribute` 仍 `'bar'`、`has` 仍 true、删除后按钮点击仍被拦截（红）。
- **audit 侧规避/修正策略**：
  - audit 的 DOM 兼容桥（包括 L3 回退桥）中 `dataset` Proxy 必须实现完整六个 trap，**`deleteProperty(_t, prop)` 显式执行 `node.removeAttribute('data-' + camelToKebab(String(prop)))` 并 `return true`**（对不存在的属性同样返回 true 符合 WebIDL 反射语义）；`getOwnPropertyDescriptor` 只对实际存在的 `data-*` 属性返回 descriptor（现 `:4327` 对任意 key 恒返回 `{configurable:true, enumerable:true}` 会让 `Object.keys`/`for-in` 描述符不一致，顺手在 audit 桥修正）。
  - IR 内部槽位状态存取不经过 `dataset` 字符串属性袋，使用类型化槽位字段；仅在桥接层暴露 `dataset` 给未改写游戏脚本时映射到真实属性并以 `data-*` 属性版本号精确通知 IR 脏标记（值未变不标脏）。
- **是否建议后续独立上游修复**：**建议，P1 优先级独立小 PR**（改动面小：`tree.js` dataset Proxy 加 `deleteProperty` 1 个 trap + 修正 descriptor 存在性判断，配 pending 用例 `dataset-delete-property` 验证后转正，`npm test` 增单测；符合「先 pending 再修」流程）。

---

### A2 · `filter: drop-shadow()` / `blur()` 不支持，且 `filter-drop-shadow` 判定用例三重假绿 【静态审计待复现】

- **现象与代码实证**：
  - `src/gl/renderer.js:1629` 函数注释明写「解析 CSS filter 链（颜色函数 + opacity；**blur/drop-shadow/url 暂不实现，记入 unsupported**）」；`:1630` `parseCssFilterChain` 实现中 `:1661-1663` 把 `blur`、`drop-shadow`、`url`、`backdrop-filter` 四个名字直接 `unsupported.push(item.name); continue;` 跳过；`:1670` 返回 `active: steps.length > 0 || Math.abs(alpha - 1) > 1e-9`。
  - **纯 `drop-shadow` 或纯 `blur()` 链直接 `active=false`**：`steps` 为空且 `alpha===1` → `:1670` `active` 为 `false` → `renderer.js:1920-1924` 计算 `filterActive = !!(filter && filter.active)`，在 `!filterActive && !clipActive` 时 `:1924` 直接 `return null`（连效果 FBO 包装都不建）；混合链（如 `drop-shadow(...) grayscale(100%)`）虽 `active=true` 走颜色矩阵 FBO，但 `unsupported` 里的 `drop-shadow` **没有任何地方光栅化**（全 `src/` grep `drop-shadow` 仅 `:1629` 注释与 `:1661-1662` 入 unsupported 数组，无任何 drop-shadow 绘制代码；`src/page/scene.js` 内 `drop-shadow` grep 同样 0 匹配）。
  - **单元测试把未实现写死为预期**：`test/css-effects.test.mjs:51-57` 明确断言 `parseCssFilterChain("drop-shadow(0 4px 0 rgba(0, 0, 0, .22))").unsupported` `deepEqual ["drop-shadow"]`，混合链 `mixed.unsupported` 也 `deepEqual ["drop-shadow"]`——即使修好了 `drop-shadow` 若只改 renderer 不改这个单测，`npm test` 会红；修上游时必须同步更新该单测断言。

- **【代码实证·重磅】判定集 `filter-drop-shadow` 为什么在完全没实现 drop-shadow 的情况下还能 PASS**：
  我们在基线树与历史本地产物中做了完整的文件与像素只读核对（未跑浏览器）：
  1. 用例确实存在且已转正：`conformance/cases/filter-drop-shadow/`（`conformance/cases.json:407` 有 id `filter-drop-shadow`），其 `style.css` 两个 chip `.one`、`.two` 分别设了两层和一层 `drop-shadow`（`filter: drop-shadow(0 4px 0 rgba(0,0,0,.22)) drop-shadow(0 12px 26px rgba(0,0,0,.3))` 等），CSS 首行注释写着「`filter: drop-shadow` 按『可见形状』投影……**不实现就是完全没有立体感**」。
  2. **入库 tracked golden JSON 缺 `filter` 键**：扫描 `golden/` 全部 **208** 份 JSON，只有 **63** 份在节点 `style` 里含 `"filter"` 键，**145 份完全不含 `filter` 键**（含 `filter-drop-shadow`）；全 208 份中只有 3 份含非 `none` 的 `style.filter`（`clip-path-filter-chain` `grayscale(1) brightness(1.25)`、`filter-chain-clip` `brightness(1.8)`、`nested-layer-composite` `brightness(1.8)`），**没有任何一份 golden 的 `style.filter` 是非 `none` 的 `drop-shadow`**。对照现行 `tools/golden.mjs:68-84` 的 `STYLE_KEYS` 其实已含 `"filter"`（`:82-83`）——说明 145 份老 golden 生成于 `golden.mjs` 加 `"filter"` 之前、之后未重生成。
  3. **`runtime-layout.mjs` 主 `style` 不是全量重读 `getComputedStyle`，而是展开 `golden.style`**：`tools/runtime-layout.mjs:277` `const style = golden ? { ...golden.style } : {};`（`:278` 只额外补 `usedFontFamily`；全文件唯一键循环 `:348` 是伪元素的 `PSEUDO_STYLE_KEYS` 数组，主节点无 `STYLE_KEYS` 循环——`:303` 的 `getComputedStyle(element)` 只用于 transform/origin、range 变量等）。由于旧 `golden/filter-drop-shadow.json` 没有 `filter`，`out/runtime/filter-drop-shadow.json` 的 `node.style.filter` 也是 `undefined` → `render-golden.js` 交给 `renderer.draw` 的 `style.filter` 为 `undefined` → 判定出图根本没走 filter 解析！（交叉验证：用脚本检查 208 个用例 CSS/HTML/JS 文本，**CSS 含 `filter:` 但 golden 无 `filter` 键的用例全 208 例里只有 `filter-drop-shadow` 一例**；`backdrop-filter` 与 `clip-path` 的 CSS 使用与键缺失交集均为 0——已精确排除误伤其它用例。）
  4. **即便补了 `filter` 键，现有像素判据也会把这个近黑阴影漏掉**：`reference.mjs:84,96` 确认 `reference.png` 是官方 Chrome 对用例 HTML 的原生截图（截图里 Chrome 确实画了阴影），但我们只读复算了 `typora-wt-verify/verify-output/` 下历史留存的 `reference.png`（mtime `2026-12-24T03:18Z`）与 `adapted.png`（mtime `2026-12-16T18:55Z`，`render-cache.json` 记录 `pass:true, ratio:0, largest:0, changed:0`）：**两张图全图最大通道差只有 7，原始（未遮罩）通道差 >4 的像素仅 346 个**（画布 800×600 = 480,000 像素，346 占 **0.072%**）——Chrome 的 `rgba(0,0,0,.22)/.3` 阴影投在 `#0b0f14`（RGB 11,15,20）深背景上，本来就把像素压暗不到 10 个灰阶。再对照 `tools/render-golden.mjs` 与 `conformance-typora.mjs` 的三层判定参数：
     - `render-golden.mjs:397` `pixelmatch(..., { threshold: 0.12 })`：用基线自带 `pixelmatch` 包在 Node 直接实测，背景 `(11,15,20)` 上均匀通道差 **8、9、10、11 的像素 `changed` 全为 0，到差 12 才计 3/3 像素变化**——阴影最大差 7 被 `pixelmatch` 全部判为「相同」；
     - `render-golden.mjs:29` `blobDelta: 32` 与 `:401-411` 连通块门（通道差 `>32` 才计入连通块，`:41` `blobMax=16`）：阴影最大通道差 7 **永远 <32**，所以 `largest` 恒 0；
     - `render-golden.mjs:366-394` 边缘涂白（参考图相邻像素差 `>8` 即涂白两边）+ `conformance-typora.mjs:40` `paintMax = 0.005`（允许 0.5% 即 **2,400 个**像素差）：即便关掉 pixelmatch 阈值把所有 346 个 `chDelta>4` 像素全算上，346 也远低于 2,400。
     结论：`filter-drop-shadow` 这个用例同时被「陈旧 golden 缺 `filter` 键 + `runtime-layout` 抄 golden.style + 深底淡影撞上 pixelmatch 0.12 / blobDelta 32 / paintMax 0.5%」三重机制放绿，属于典型的**同名假绿用例**（不影响本结论标注：Chrome 动态全量重跑本轮未执行，`render-cache.json` 为历史本地缓存产物，其 mtime 已如实披露）。

- **受影响游戏与场景**：`games/clash-royale/ui/game.css` 大量使用 `drop-shadow` 且多为**纯 drop-shadow 链（`active=false` 整块跳过）**：
  - `:477` `.card .art img { ... filter: drop-shadow(0 5px 6px rgba(0, 0, 0, .35)); }`（卡组/手牌卡图投影——任务点名行，核实一致）；
  - `:153` `.loading-crown`（`drop-shadow(0 0 22px rgba(244,196,77,.35))`）、`:212` `.brand-crown`（`drop-shadow(0 6px 18px rgba(0,0,0,.5))`）、`:1065` `.mini-card img`、`:1229` `.detail-art img`、`:1322` `.crown svg`、`:1323` `.crown.filled`、`:1486`、`:1488`（结果卡片胜败图标/皇冠滤镜链）。
  - 卡图与皇冠失去投影与描边立体感（在浅底/彩色背景上对比更明显；在深色背景上部分浅投影本身对比低）。`filter: blur(...)`（非 `backdrop-filter`）：在 `games/*/ui/*.css` 与 `src` 中未检出独立的非 backdrop `filter: blur(` 规则【代码实证 grep】，主要影响通用网页兼容与含 blur 的第三方样式。
- **严重度初判**：**P1（视觉还原缺陷 + 判定门假绿使缺陷长期不可见）**。
- **建议最小 Chrome 复现用例设计**（两个独立 pending 用例 + 测试门自检，编号向 Chief 申请）：
  1. `filter-dropshadow-contrast`：背景用**纯白 `#ffffff` 或亮米黄**（坚决不用深底！），放 3 张圆角卡（`border-radius:12px`）：A 纯 `drop-shadow(0 8px 12px rgba(0,0,0,0.85))`、B `drop-shadow(0 3px 0 rgba(0,0,0,0.9)) grayscale(0%)`、C 无 filter 对照。原版 Chrome 生成 golden 与 `reference.png`：黑影落在白底上产生 100+ RGB 级差，typo 现状因 `active=false` 完全无影，`paint`/`blob`/`delta` 立刻大差判红；修复后 `paint`/`inkMass` 达标且区域像素均值误差在判据内。
  2. `filter-blur-alpha`：亮色文字/色块上设 `filter: blur(4px)`，白底高对比源，验证独立 `blur()` 链是否同样 `active=false` 被跳过。
  3. 夹具治理验证（上游修时必做）：重生成 `golden/filter-drop-shadow.json` 并核 `style.filter` 非 `none`（官方 Chrome `golden.mjs` 生成，不手改）；并给 `conformance` 增加「CSS 用例含非 none `filter` 时 `golden` 与 `out/runtime` 表 `style.filter` 必须非空一致」的静态/结构断言（防止以后再有键表升级导致老 golden 缺键而 `runtime-layout` 抄旧值静默丢效果）；同步更新 `test/css-effects.test.mjs:51-57` 把 drop-shadow 移出 `unsupported` 断言。

- **audit 侧规避/修正策略**：
  - audit IR 渲染器原生实现 `filter: drop-shadow(...)`（解析 `dx dy blur spread? color` 参数列表，支持多层阴影按序叠加）：基于元素自身 alpha/圆角轮廓离屏 alpha 掩码（或字形/图标图集 alpha）做一次局部膨胀/盒式模糊（裁剪到阴影外扩矩形 + 模糊半径，不做全屏快照）后按阴影色着色，再按 CSS filter 链顺序合成在原图下方；链中同时含颜色矩阵函数（brightness/grayscale/opacity 等）时按声明顺序串联合成。
  - wx/WebGL1 环境用 GLSL ES 1.00 兼容的局部离屏单采样 FBO（尺寸按元素局部外扩框而非全屏 `PW×PH`），避免在 backdrop/阴影上产生全屏 FBO 池；若某元素投影几何无法局部化，显式走 L2 局部离屏层并在 `tierCounts` 记录，不静默丢弃阴影。
  - audit 自有验收的对 Chrome 像素判据虽然沿用统一 `paint/inkMass/blob` 硬门（不放宽），但**额外加一道「关键效果区域 ROI 均值亮度/RGB 差上限」或「关键像素 `delta>4` 计数上限」辅助诊断指标**（只作加强不替代主门），防止深底淡影再次触发「全 0 假 PASS」；内部 `irVsOld` 增强门继续执行停稳 `delta>4=0/maxDelta≤2`（见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §2）。
- **是否建议后续独立上游修复**：**建议，拆两个独立上游 PR（先后或并行不冲突文件）**：① 判定夹具修复 PR（`runtime-layout` 主 `style` 改为从当前页面 `getComputedStyle(element)` 按完整 `STYLE_KEYS` 抽取而非抄 `golden.style`、重采受影响的旧 golden 中需要补键的项并走 QA 核语义、`filter-drop-shadow` 用例补高对比用例或新用例验证夹具有牙）——注意改 `runtime-layout` 键源会牵动多份 `out/runtime` 表，须独立 QA 全量对拍；② `drop-shadow`（及局部 `blur`）渲染实现 PR（`renderer.js` + `test/css-effects.test.mjs` 同步改断言 + pending 转正），两者分开避免把「夹具变红暴露旧 bug」与「渲染新功能」混在一个 PR 里难以归因。

---

### A3 · `setAttribute` 无同值跳过、`LAYOUT_CLASSES` 全局类名误伤、`img.src` 同值重赋重置 `complete` 【静态审计待复现】

#### A3.1 `setAttribute` 无同值跳过

- **现象与证据【代码实证】**：`compat/src/ui/tree.js:4728-4746`：`setAttribute(name, value)` 对非 `class`/`id` 键无条件执行 `this.attrs[key] = value`（`:4733`），没有 `node.attrs[key] !== undefined && String(node.attrs[key]) === String(value)` 早退；唯一早退在 `:4741` `if (key.startsWith('data-') && !ATTRIBUTE_NAMES.has(key)) return;`——其它所有属性（含 `aria-pressed`、`title`、`alt`、`type` 等）每次写入都执行 `notePseudoAttrChange`（`:4738`）、`recordStyleMutation`（`:4743`）与 **`this.markDirty('style')` + `this.markDirty('layout')`（`:4744-4745`）**，`src` 还在 `:4746` 无条件调 `startImgLoad`。`removeAttribute`（`:4755-4776`）同样未先判断 `hasAttribute`（不存在属性 `delete` 后仍走 `recordStyleMutation` 与 layout 标脏 `:4766-4775`）。纯 Node 核对：同值连写两次 `aria-pressed` 后 `dirty` 为 `{ layout: true, paint: true, style: true }`。
- **受影响游戏与场景**：任何每帧/每次 HUD 刷新重复写同值非 `data-*` 属性的代码都会把对应子树标 layout。典型实例：
  - `games/boxhead/ui/menu.js:114` `b.setAttribute('aria-pressed', on ? 'true' : 'false');`（菜单切换循环给按钮刷 `aria-pressed`）；
  - `games/brick-breaker/src/main.ts:391,398,426`、`games/flippy-knife/src/main.ts:97,201`、`games/fruit-ninja/src/main.ts:110,130,135,136` 均反复 `setAttribute('aria-pressed', ...)`；`games/clash-royale` 及其它 `class`/`id` 重复赋值也走 `setAttribute` 特殊分支（`:4730-4731`），其中 `className`  setter（`tree.js:4090-4091`）走 `ClassList.value`（`:913-926`）虽然对布局只按 `LAYOUT_CLASSES` 判，但仍每次 `recordStyleMutation` + `markDirty('style')`（`:923-924` 无 `changed.length` 早退——只有 `classList.toggle` 在 `:900` 有 `on === this.contains` 早退，`classList.value` setter 没有 `value` 相同整体早退！附带写出，行号已核 `:913-926`）。
- **严重度初判**：**P2**（高频 HUD/菜单重复写属性时放大为 P1 级多余 layout）。
- **建议最小 Chrome 复现用例设计**：节点挂到可见容器，初始 `aria-pressed="false"`，布局稳定后连续 10 次 `setAttribute('aria-pressed', 'false')`（同值）再 1 次改为 `'true'`；读取 `TreeMutationObserver`/布局计数（内部诊断）+ 业务可见计数；并在 `MutationObserver`（原生 Chrome 中由 W3C 观察）断言**同值 `setAttribute` 在 Chrome 其实会发 attribute MutationRecord（注意！Chrome 规范中同值 `setAttribute` 确实会触发 MutationObserver attribute 记录！）但不会产生新的 layout/reflow**——所以测试判据应区分：**DOM MutationObserver 语义**（若桥接暴露 W3C MutationObserver 仍可按规范记录）与**布局/样式失效计数**（同值属性写入触发 0 次几何 layout、`style` computed 不失效重算；用 `getBoundingClientRect` 前后一致 + layout 次数断言，不把「同值无 MutationRecord」写成错误 Chrome 期望）。这一点非常关键：最小 Chrome 用例的 Oracle 必须对准 Chrome 真行为（Chrome 对同值 `setAttribute` 仍会排队 attribute mutation record，但不会因此重排盒尺寸——测试用「同值 aria-pressed 不引起 layout 盒/行数变化且同值 `style` 属性不触发 CSS transition 重启」作为 Oracle，避免拿错误直觉写 golden）。设计用例时对比指标以「内部布局执行次数（IR 侧 `cascadeVisitedNodes`/`kernel_step` 或 Chrome CDP Layout 计数）」为准，不拿 `MutationObserver` 条数当几何重排 Oracle。
- **audit 策略**：IR 桥接 `setAttribute` 在写入前先规范化字符串值并与现值比较：相同字符串值时**不更新 IR 样式缓存、不标 layout/paint 脏、不重启 transition**；若未来支持 W3C MutationObserver 且规范要求发 attribute record，可把「观察者通知」与「引擎内部失效标脏」解耦（观察者记录发，内部 layout 标脏不发）；布尔属性（`hidden`/`disabled`/`checked` 等）与 `src` 按其专用反射规则处理（`src` 同值早退见 A3.3）。
- **上游建议**：**建议修（P2 小 PR，附精确 Oracle 用例）**：在 `setAttribute` 对普通非布尔属性加同值跳过内部 `markDirty`/`recordStyleMutation`（保留必要的属性存储幂等），注意核对现有依赖同值 setAttribute 刷新脏标记的单测；`ClassList.value` setter 在 `changed.length === 0` 时也直接早退（`:915-926` 已算出 `changed` 数组却未用来早退，加一行 `if (!changed.length) return;` 即可）。

#### A3.2 `LAYOUT_CLASSES` 全局类名误伤（含 `is-selected`/`empty` 与 `zIndex`）

- **现象与证据【代码实证】**：
  - `tree.js:2290` 定义模块级全局 `let LAYOUT_CLASSES = new Set()`；`rebuildLayoutClasses`（`:2295-2314`）在 `:2300` 只要某条规则的 `style` 含任一 `ACTIVE_LAYOUT_PROPS` 键，`:2301-2302` 就用 `String(rule.selector).matchAll(/\.([A-Za-z0-9_-]+)/g)` 从**整条选择器字符串**里抽取所有类名放入同一个全局 `Set`——**既不区分该类名是不是选择器右端目标元素自身的类**（祖先后代 `.scores .empty` 中的 `.empty`、父级 `.card` 全被收进），也**不区分该选择器里类名出现的上下文**（如 `:not(.disabled)` 内的类）。
  - `ClassList.add`/`remove`/`value` 在 `:872`、`:884`、`:919` 检查 `LAYOUT_CLASSES.has(name)`，为 true 就分别在 `:878`、`:890`、`:925` 调用 `markDirty('layout')`（即使切换该类在同元素命中的规则里只改 `color`）。
  - 为什么 `is-selected`（z-index）和 `empty` 会进表：`LEGACY_LAYOUT_PROPS`（`tree.js:610-617`）第 616 行包含 `'zIndex'` 和 `'hidden'`（`'hidden'` 是 HTML 属性名而非 CSS `display` 键，放进 CSS 属性 Set 也是误配，附带指出），`zIndex` 属于 `LEGACY_LAYOUT_PROPS` 从而进入 `ACTIVE_LAYOUT_PROPS`（`:621,646`）——尽管 **Rust 内核在 `layout-kernel/src/style.rs:305-306` 明确写着 `// 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）`，把 `"opacity" | "visibility" | "zIndex"` 映射为 `0`**（`v2.rs:869` 同表）！
- **受影响游戏与场景（真实 CSS/JS 闭环）**：
  1. **clash `is-selected`（z-index 触发 layout）**：`games/clash-royale/ui/game.css:1434-1438` 规则 `.hand .card.is-selected { transform: translateY(-13px) rotate(0) scale(1.045); border-color: ...; box-shadow: ...; z-index: 5; }`——`:1437` 的 `z-index: 5` 使该规则命中 `ACTIVE_LAYOUT_PROPS`（含 `zIndex`），`:2301` 正则把选择器里的 `hand`、`card`、`is-selected` 三个类名全部塞进 `LAYOUT_CLASSES`；而 `.card` 在该规则里的变化（`transform`、`border-color`、`box-shadow`、`z-index`）**没有一个是几何盒尺寸/位置属性**（`transform` 绘制变换、`z-index` 堆叠）。游戏 `games/clash-royale/src/main.ts:434,506,516` 每次手牌选中/取消选中执行 `el.classList.toggle('is-selected', ...)` → 命中 `LAYOUT_CLASSES.has('is-selected')` → 触发 `markDirty('layout')` → 引起 layout 标脏与后续布局扫描/重排请求，最终即便内核 `zIndex` `changed_mask=0`，JS 级联、`buildRequest`、collect 刷新的成本已经付出（且其它类如 `hand`/`card` 上任何颜色-only 类切换若与这些类名重叠也会误标 layout）。
  2. **boxhead `empty`（跨选择器上下文污染）**：`games/boxhead/ui/hud.js:90` `e.ammo.classList.toggle('empty', v)` 切换弹药显示元素的 `empty` 类；`games/boxhead/ui/game.css:770` `.pl-ammo.empty { color: var(--danger); }` **只改文字颜色（纯 paint）**，本不该 layout；但同文件 `ui/game.css:595` `.scores .empty { padding: 2.4rem 0; ... }` 选择器里的 `.empty` 出现在后代组合中且有 `padding`（layout 属性），被 `:2301` 正则把 `empty` 收进全局 `LAYOUT_CLASSES`——于是 `.pl-ammo` 弹药颜色变红也触发 `markDirty('layout')`。另有 `:796` `.slot.empty .a` 同理。这与真实字体/文本变宽重排叠加时会触发 scope 扫描。
  3. **boxhead `aria-pressed`**（与 A3.1 联动）：`games/boxhead/ui/menu.js:114` `setAttribute('aria-pressed', ...)` 在 A3.1 下直接标 layout；此外 `rebuildLayoutClasses` `:2303-2308` 把选择器 `[attr]` 收进 `ATTRIBUTE_NAMES` 影响属性失效——`aria-pressed` 非 `data-*` 不走早退，直接 layout。
- **严重度初判**：**P2**（单项一次切换仅多一次局部 layout 标脏；在与「切屏已多次 collect」或高频手牌切换叠加时增加 prep/layout 负担）。
- **建议最小 Chrome 复现用例设计**：白盒夹具带两条 CSS：`.a .shared { padding: 4px; }`（有 layout 属性、`.shared` 在后代位置）与 `.btn.shared { color: red; }`（只改颜色）。按钮 `class="btn"` 初始无 `shared`，在原版 Chrome 里用 CDP `Performance` 域 `Layout` 事件计数（或 `PerformanceObserver` 无法直接计 Layout 时用 CDP tracing/`devtools.timeline` 的 `Layout` 事件）记录连续 `classList.toggle('shared')` 20 次的 Layout 次数与 `getBoundingClientRect()`：Chrome 期望 **Layout 次数 = 0**（按钮 rect 完全不变，颜色变化不重排）。同理测试 z-index-only 规则 `.z.selected { z-index: 3; }` 切换 `selected` 时 Chrome **Layout = 0**。
- **audit 策略**：
  - IR 编译期按**完整选择器结构**离线分析规则：只对「选择器右端复合选择器（target compound）中明确声明且会改变盒几何的属性」建立「元素标签/类 → 几何属性掩码」索引（后代/子代左侧祖先类不放进右端元素的几何键；`:not()` 参数单独处理）。
  - `transform`、`opacity`、`box-shadow`、`color`、`border-color` 与堆叠层 `z-index` 在 IR 里分别映射为**变换/绘制槽位（paint slot）或纯堆叠序调整**（`z-index` 调整实例绘制顺序或批次内层级值，**不触发 `kernel_step`、不触发级联节点访问**）；A 类布局属性表对齐真实内核 `changed_mask`（把 `zIndex` 移出几何 layout 触发集）。
- **上游建议**：**建议修（P2 小 PR）**：① 把 `zIndex` 从 `LEGACY_LAYOUT_PROPS`/`ACTIVE_LAYOUT_PROPS` 几何集合中移出（改归绘制/堆叠标脏，内核 `style.rs:305-306` 已证明 `zIndex` `changed_mask=0`；需核 `position:fixed/sticky` 或层叠影响代码是否有特殊依赖 `zIndex` 的地方并跑全量判定）；② `rebuildLayoutClasses` 的正则改为**只提取选择器最右侧复合段的类名**（按逗号拆选择器列表后取最后一个组合符右侧片段里的 `.cls`，排除 `:not(...)` 内嵌参数，或做简单括号深度过滤），消除祖先生成类名污染全局表，并配上面的 CDP Layout 计数用例验证无漏标（先跑 208 判定集 + 动态布局门证明不漏真 layout）。

#### A3.3 `img.src` 同值重赋重置 `complete`（及重复 `load`、解析顺序）

- **现象与证据【代码实证】**：
  - `tree.js:4024` `get src()`、`:4025-4032` `set src(value)`：无条件 `this.attrs.src = String(...)`，执行 `notePseudoAttrChange`、`recordStyleMutation`、 **`this.markDirty('layout')`**（`:4030`）与 **`startImgLoad(this, this.attrs.src)`**（`:4031`）——没有 `String(value) === this.attrs.src` 同值判断！
  - `startImgLoad`（`tree.js:3873` 默认参数 `force = true`）：`:3876` 只在 `!force` 时检查 `st.loadingSrc === url` 早退；`:3879-3882` 无条件把 `st.complete = false`、`st.naturalWidth = 0`、`st.naturalHeight = 0`、`st.currentSrc = ''`。虽然底层 Promise 经 `sharedImgLoadPromise(url)`（`:3889,3852-3870` `IMG_URL_PROMISE_CACHE`）按 URL 缓存复用，但缓存 Promise 已 resolve 时 `.then` 回调在微任务再次执行 `:3893-3905`：把 `complete` 设回 `true` 并 **`node.dispatchEvent({ type: 'load', bubbles: false })`（`:3905`）再次派发 `load` 事件**！
  - `setAttribute('src', ...)` 也在 `tree.js:4746` 无条件 `startImgLoad`（`force=true`）。另外 `UINode` 构造器 `:4017` 对 `this.attrs.src` 非空立即 `startImgLoad`，`cloneNode`（`:4822-4830`）把 `attrs: { ...this.attrs }` 传进 `new UINode` → **克隆一个已经 `complete=true` 的 `<img>` 时，克隆体 `complete` 立刻被重置为 `false` 并稍后再次异步触发 `load`**（Chrome 中克隆同 src 已就绪 `<img>` 立即具备缓存图像，`complete` 保持 `true`）。
- **受影响游戏与场景**：HUD/图标刷新函数无条件重复赋 `img.src`：如 `games/random-dice/src/ui/glyphs.ts:623` `img.src = glyphUrl(id, color);`、`games/random-dice/src/ui/icons.ts:289` `img.src = iconUrl(name, color, size);`——若外层状态同步每次重绘都调一次而不判 URL 是否变化，同一张图标会被反复重置 `complete=false`、重新标 `layout` 并在微任务重发 `load`；若游戏有 `img.onload = ...` 或 `addEventListener('load')` 做淡入或尺寸适配，会重复执行甚至造成「赋 src → load → 状态更新 → 再赋同值 src」的**微任务循环**（【估算/推断】风险链，Chrome 复现确认）。
- **严重度初判**：**P2**（一旦游戏在 `load` 回调里重赋 `src` 可升级为 P1 循环风暴；一般场景表现为多余 layout 标脏、`complete` 瞬态 false 与多余 `load` 回调）。
- **建议最小 Chrome 复现用例设计**：用一张内置 data URI PNG 或本地小图设 `<img id="im">`，待首次 `load` 完成后记录 `complete1 = im.complete`、`nw1 = im.naturalWidth`、`loadCount = 1`；随后同步执行 `im.src = im.src; im.setAttribute('src', im.src);`，在**同步语句结束立即读 `im.complete` 与 `naturalWidth`**，再 `setTimeout(..., 50)` 读 `loadCount`。原版 Chrome 期望：同 URL 重赋后同步 `complete` 保持 `true`、`naturalWidth` 不归零、不重复触发完整重新加载风暴（具体 Chrome 对同值 `src` setter 是否重发一次 `load` 的规范行为**必须以本次官方 Chrome 实测 golden 记录为准，不预设**——用例先跑原版 Chrome 记录 `completeSync`、`naturalWidthSync` 与 `loadEventsAfter50ms` 真值，再让 typo 对同一序列逐值比对，确保 100% 符合「golden 只来自原版 Chrome」纪律）。同时测 `im.cloneNode(false).complete` 在已加载克隆时是否立即为 `true`（同样由 Chrome golden 定真值）。
- **audit 策略**：IR 桥接 `img.src` setter / `setAttribute('src')`：若规范化后 URL 与当前已解析源相同，则**不重置 `complete`/`naturalWidth`、不标几何 layout、不重发加载流程**（图像固有尺寸已在几何缓存中）；新 URL 才分配新 `loadSeq`（沿用 `tree.js:3877-3892` 防竞态思想）并异步加载；`cloneNode` 复制图像读回状态快照（已 `complete` 的共享同一底层纹理句柄与 `complete=true` 状态，克隆体不重新触发网络/解码，仅在插入文档后按需派发语义要求的事件）；`parseFragment` 创建 `<img>` 时先收集所有属性再一次性提交 `src`（`srcset`/`sizes`/`crossorigin`/`referrerpolicy` 先于 `src` 就位，修复下条 A5.5 的顺序问题）。
- **上游建议**：**建议修（P2 小 PR，与 A5.5 `startImgLoad` 时序合并一个 img 加载语义 PR）**：`set src` 与 `setAttribute('src')` 加同值早退（保留初次加载/空 src 清空语义），`cloneNode` 复制 `IMG_READBACK_STATE` 已有完成状态而非构造器触发 `startImgLoad`，`parseFragment` 把 `src` 赋值移到其它属性（含 `crossorigin`/`referrerpolicy`）之后；全部以官方 Chrome golden 记录的同值赋 src/克隆读回行为为准。

---

### A4 · 事件系统九组缺陷 【静态审计待复现】

#### A4.1 丢 `capture`（元素与 document/window 全链）

- **现象与证据【代码实证】**：
  - `compat/src/ui/tree.js:4842-4851` `addEventListener(type, handler, options)`：只读 `options.signal`（`:4844`）与 `options.once`（`:4849`），`record = { handler, once }`（`:4850`）不记录 `capture`；当第三参直接传布尔 `true`（W3C 允许的 `useCapture` 简写）时，`typeof options === 'object'` 为 false，`once`/`signal` 全丢，`capture` 当然也丢。`removeEventListener`（`:4858-4864`）只按 `record.handler === handler` 删除，不区分 capture/bubble 两个不同注册项（浏览器中同 handler 以 capture=true 与 false 分别注册是两个独立监听器，`removeEventListener` 按 capture 匹配删除——这里会被一并删光）。
  - `compat/src/dom/shim.js:465-476` document/window `addListener`：同样只读 `signal`，`store.get(type).add(handler)`（`:470`）直接存裸函数——**连 `once` 都没实现**（`dispatchTo`/`dispatchBubblePhase` 不删除 once handler，额外附带发现【代码实证】）。
  - 派发路径只有冒泡：`tree.js:4875-4948` 从 `node = this`（`:4903`）开始沿 `parentElement` 向上走（`:4915,4941`），随后 `:4946-4948` 调 `eventBubbleTail`；`shim.js:1183-1189` 尾部只按 `documentListeners` → `windowListeners` 顺序做冒泡（`dispatchBubblePhase` `:1172-1182`），**完全没有 `window → document → 祖先 → target` 的捕获阶段**。
- **受影响游戏与场景**：`games/fruit-ninja/src/main.ts:442` `window.addEventListener('pointerdown', () => void audio.ensure(), { capture: true });`——游戏显式要求捕获阶段在 window 最先触发解锁音频。在 shim 下它退化为 window **冒泡尾**监听：只要目标按钮或祖先的 `pointerdown` 处理器调用了 `stopPropagation()`（`tree.js:4929,4946` 阻断向上冒泡，`shim.js:1187` 也检查 `cancelBubble/propagationStopped`），`audio.ensure()` 就**收不到调用**，在 iOS/浏览器自动播放策略下导致音效解锁失败或延迟到下一次无拦截点击。其它使用 `addEventListener(..., true)` 做外层手势拦截/防穿透的外层组件也会失效。
- **严重度初判**：**P1**（fruit-ninja 音频解锁有具体路径受 `stopPropagation` 阻断；capture 语义整体缺失）。
- **建议最小 Chrome 复现用例设计**：构造 `outer > inner` 两层 div，`inner` 在 bubble 阶段监听 `pointerdown` 调 `stopPropagation()`；`window`、`outer`、`inner` 分别注册 `capture: true` 与 `capture: false`（或 `true` 布尔简写）记录调用顺序数组 `log`；`inner.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))` 后读取 `log`。原版 Chrome 期望：`window-capture`、`outer-capture`、`inner-capture` 先按捕获顺序触发，然后 `inner-bubble` 触发并 stop，故 `outer-bubble`/`window-bubble` 不触发，完整 `log` 精确为 `["wc","oc","ic","ib"]`；typo 现状缺 `wc/oc` 且顺序从 target 起。再测同 handler 以 capture true/false 分别注册后 `removeEventListener(type, fn, true)` 只移除捕获监听。
- **audit 策略**：IR/DOM 桥接节点监听器记录统一存 `{ handler, capture: !!(options === true || options?.capture), once: !!..., signal }`；`removeEventListener` 按 `handler + capture` 二元组匹配删除；派发按标准三阶段：**捕获路径（root/window → document → 祖先链逆序 → target 捕获监听）→ 目标非捕获监听 → 冒泡（祖先正序 → document → window）**；`stopPropagation` 在当前阶段剩余同节点监听执行完后阻断后续阶段/节点，`stopImmediatePropagation` 立即停止当前节点剩余监听。热路径优化（如无监听器节点跳过数组分配）保持三阶段顺序不变。
- **上游建议**：**建议修（独立 P1 PR）**：在 `tree.js` 与 `shim.js` 同步实现 capture 记录/匹配删除与捕获路径（含 window/document 捕获入口在元素链之前），顺手补 `shim.js` `addListener` 的 `once` 支持（单独立项小 PR 亦可，避免回归面过大）；配 pending 用例覆盖布尔 `true` 与 `{capture:true}` 及 `stopPropagation` 交互。

#### A4.2 混同 `stopPropagation` 与 `stopImmediatePropagation`（且纯对象事件缺 `stopImmediatePropagation` 方法）

- **现象与证据【代码实证 + 纯 Node 逻辑核对】**：
  - `tree.js:4898-4900`：只在 `evt.stopPropagation` 不存在时补 `stopPropagation = function () { evt.cancelBubble = true; evt.propagationStopped = true; }`，**从不补 `evt.stopImmediatePropagation`**。`events.js` 派发的 `pointerdown/pointermove/pointerup/pointercancel` 全是普通对象字面量（`events.js:378-392,427-431,458-462,498-503`）而非 `ShimEvent` 实例，所以游戏在这些事件回调里调用 `e.stopImmediatePropagation()` 会抛 `TypeError: e.stopImmediatePropagation is not a function` 中断当前监听器（纯 Node 核对报错原文为 `e.stopImmediatePropagation is not a function`）。
  - 若事件对象有 `stopPropagation`（`ShimEvent` 在 `shim.js:377-378` 两类方法都有），进入 `tree.js` 派发循环后：`:4929` `if (evt.cancelBubble || evt.propagationStopped) { stopped = true; break; }`（`:4920` `onHandler` 后同查、`:4936` 同查）——`stopPropagation()` 会把 `cancelBubble` 和 `propagationStopped` 都设为 true，导致**当前节点上的其余监听器也被立刻 `break` 跳过**（这本应是 `stopImmediatePropagation` 的行为）。纯 Node 核对：同节点注册两个 listener，第一个调 `stopPropagation()`，结果第二个 listener 也没执行（`sameNodeSecondRan = false`）。
  - **同一仓库两套代码标准互相矛盾**：`shim.js:481-483` 定义了正确的 `isImmediateStopped`（区分 `immediatePropagationStopped === true` 或 `propagationStopped && cancelBubble !== true`），并在 document/window 监听循环 `dispatchTo`（`shim.js:486`）与 `dispatchBubblePhase`（`shim.js:1177`）用 `shouldBreakImmediate` 只按立即停止中断同节点循环——所以**在 shim 的 document/window 上 `stopPropagation` 不误杀同节点其它监听，在 `UINode` 元素链上却误杀**。
  - 反向问题：`dispatchEvent` 在元素链上只查 `evt.cancelBubble || evt.propagationStopped`，不查 `immediatePropagationStopped`——如果某事件方法只设 `immediatePropagationStopped`（不置 `propagationStopped`），元素链反而不停。
- **受影响游戏与场景**：`games/boxhead/ui/core.js:477` 与 `:518` 直接调用 `e.stopImmediatePropagation()`；`games/boxhead/ui/touch-controls.js:58` 甚至自己给事件对象补了 `stopImmediatePropagation: function () {}`（**空函数补丁**）——说明盒子头兼容代码早已踩到环境缺该方法的坑并写了空兜底，结果是在 boxhead 触摸控制里调用它变成**完全 no-op**：本应阻止其它监听/默认处理继续执行的事件没有被拦住（且因为游戏自建空 stub 使 `typeof e.stopImmediatePropagation === 'function'` 为 true，任何外部兼容补丁若只判「不存在才补」都不会覆盖它——audit 注意游戏自己带空 stub 时靠属性名存在性检测无效！）。其它游戏同节点挂多个监听器（如通用 UI 按钮类 + 业务回调）且任一调 `stopPropagation` 时后续回调被误杀。
- **严重度初判**：**P1**（boxhead 已有 `stopImmediatePropagation` 调用点与空 stub 失效路径；同节点 stop 混同普遍影响监听器顺序语义）。
- **建议最小 Chrome 复现用例设计**：① 元素注册 3 个 click 监听器 A、B、C：A 调 `e.stopPropagation()`，期望 Chrome 触发 A 和 **B、C**（同节点继续），不触发父元素监听器；② 第二组 A、B、C 中 A 调 `e.stopImmediatePropagation()`，期望 Chrome **只触发 A**（B、C 和父元素都不触发）；③ 用 `UINode` 式普通对象 `el.dispatchEvent({ type:'x', bubbles:true })` 形态对比平台真实派发事件（`click()` 或真实鼠标点击 canvas）回调里的 `e.stopImmediatePropagation` 可用性与返回值一致性，避免只测 `new Event()`（`ShimEvent`）漏掉纯对象路径。用事件记录数组画成文字显示，Chrome golden 比对。
- **audit 策略**：IR/桥接所有合成事件对象统一携带规范方法集（`preventDefault`（按 `cancelable` 判）、`stopPropagation`（设 `propagationStopped=true`，**不置** `cancelBubble` 混用标志或内部单独用 `_immediateStop` 标志）、`stopImmediatePropagation`（设 `_immediateStop=true` 并调 `stopPropagation`）、`composedPath()` 返回真实路径快照）；派发循环只在节点循环边界检查 `propagationStopped`（决定是否继续下一个节点），在节点内监听循环只检查 `immediatePropagationStopped`（或 `propagationStopped && !fromStopPropagation` 兼容平台原生标记）决定是否 break 同节点。桥接层以**事件派发器规范标志位**为准，不依赖游戏往事件对象上写的自定义空方法是否存在——对游戏自带 `stopImmediatePropagation: function(){}` 纯对象输入的事件，桥接在入口处规范化包装/补齐有效实现（仅当检测到该方法不修改任何内部停止标志的 no-op 包装，或不改写事件自有属性而是在派发器闭包里提供规范 stop API——更稳妥做法是在派发器开始把回调收到的事件统一包装为桥接自己的事件视图，避免游戏 stub 干扰桥接派发器语义）。
- **上游建议**：**建议修（P1 独立 PR）**：`tree.js` 元素链引入与 `shim.js:481-483` 一致的 `isImmediateStopped` 判定（节点内循环查 immediate、节点间循环查 propagationStopped），并在 `:4898-4900` 处同时为缺方法的合成对象补齐 `stopImmediatePropagation`（注意游戏 `touch-controls.js:58` 自带空函数的情况：上游只补 `typeof !== 'function'` 不会覆盖游戏自己的空 stub，上游修复也要明确派发器内部按内部标志而不是事件方法行为判断，或文档提示该游戏 stub 已知问题）。

#### A4.3 `pointerType` 恒为 `'mouse'`（连触摸路径也是 mouse）

- **现象与证据【代码实证】**：`compat/src/ui/events.js` 的触摸输入通道（`platform.onTouchStart` 回调起）向 UI 树派发合成 pointer 事件时硬编码 `pointerType: 'mouse'`：
  - `:386-387`（`pointerdown`）：`pointerId: POINTER_ID, pointerType: 'mouse'`
  - `:429`（`pointercancel`）：`pointerId: POINTER_ID, pointerType: 'mouse'`
  - `:460`（`pointermove`）：`pointerId: POINTER_ID, pointerType: 'mouse'`
  - `:500`（`pointerup`）：`pointerId: POINTER_ID, pointerType: 'mouse'`
  同时 `events.js:389-390,430,461,502` 把这些 pointer 事件的 `touches` / `changedTouches` 原样带上（一个 `pointerType:'mouse'` 的事件却带着非空 `touches` 列表，在 Chrome 中鼠标 pointer 事件的 `touches` 概念根本不存在——`PointerEvent` 没有标准 `touches` 属性，touch 事件才有；这里混装字段是 shim 折中）。`ShimPointerEvent`（`shim.js:401-410`）虽然 `constructor` 默认 `pointerType = init.pointerType || 'touch'`（`:405`），但这些调用根本不走 `new PointerEvent` 类构造，而是传普通对象字面量绕过默认 `'touch'`。
- **受影响游戏与场景**：游戏按 `e.pointerType === 'touch'` 做触屏专属逻辑（例如触摸时禁用 hover 提示、显示触屏虚拟摇杆/按钮、调整拖拽灵敏度、跳过桌面 tooltip）：在微信小游戏（`coarsePointer` 为 true）与浏览器触摸模拟下，派发出去的事件却告诉游戏「这是鼠标」——触屏 UI 分支不生效，桌面 hover 分支反而按 coarsePointer 跳过而两边不靠。受影响面为所有读取 `pointerType` 的游戏分支（具体各游戏内 `pointerType` 使用点可在 M0 用 `grep -rn "pointerType" games/*` 盘点，这里不编造未 grep 出的行号）。
- **严重度初判**：**P1/P2**（若游戏以 `pointerType === 'touch'` 决定核心控制方式则 P1；初判 P2 偏高——标 **P2（交互体验分支误判，具体升 P1 待查 `pointerType` 消费点）**）。为严谨起见严重度写 **P2（若游戏用其切换核心触控方案则升 P1）**。
- **建议最小 Chrome 复现用例设计**：页内按钮监听 `pointerdown` 把 `e.pointerType` 显示到 DOM 文本；用 Playwright CDP `Input.dispatchTouchEvent`（`type:'touchStart'`，`touchPoints:[{x,y}]`）在真实 Chrome 与 Typora 页分别触摸按钮中心 → Chrome 期望文本为 `'touch'`；Typora 走 `platform.onTouchStart` → 预期显示 `'mouse'`（红）。另对比鼠标 `page.mouse.click` 时 Chrome 为 `'mouse'`。
- **audit 策略**：桥接输入层从**来源通道**判定真实 `pointerType`：触摸事件通道（`wx.onTouch*` / 浏览器 `touch*`）合成的 pointer 事件一律 `pointerType: 'touch'`；鼠标来源为 `'mouse'`；触控笔来源（若平台提供）为 `'pen'`。合成 `PointerEvent` 实例（或标准字段对象）不混塞非标准 `touches` 到 pointer 事件上（TouchEvent 另走 TouchEvent 通道），保持属性语义干净。
- **上游建议**：**建议修（P1/P2 小 PR）**：`events.js` 触摸通道 4 处 `'mouse'` 改为 `'touch'`（可用 `__typoraDisableTouchPointerTypeFix` 默认开式回退开关），同步检查 `events.js` 是否有鼠标路径合成 pointer 处需保持 `'mouse'`，跑 `dynamic-input-check` 与触摸相关门。

#### A4.4 `pointerId` 恒 1 合并多指

- **现象与证据【代码实证】**：`events.js:182-184` 注释说明「合成指针事件共用一个 pointerId……缺字段会让松手链静默失效（PAT-32）」，设 `const POINTER_ID = 1`；`events.js:218` `toLocal` 只取 `event.changedTouches?.[0] || event.touches?.[0]`（**永远取触点数组第 0 个，不遍历 `changedTouches` 里的全部触点**）；所有派发的 pointer 事件 `pointerId` 均为 `POINTER_ID`（`:386,429,460,500`），`isPrimary` 恒 `true`（`:388,429,460,500`）。
- **受影响游戏与场景**：多点触控场景（双指同时按两个按钮、一边移动摇杆一边点击技能键、双指缩放/旋转视角，或 3D 游戏两指并行操作）：第二根手指按下时 `pressed` 被覆盖为新命中目标，两指 `pointerId` 都是 1，游戏用 `Map<pointerId, state>` 记录多指状态时两根手指互相覆盖；任一手指抬起触发 `pointerup`（id=1）就让另一根仍按住的手指逻辑提前结束（例如松开左手方向键导致右手开火键松掉，或反之）。`isPrimary` 对非首指也恒 true。
- **严重度初判**：**P1（多指玩法阻断）/ 单指游戏无感**——初判 **P1（多指游戏与多键并行触控）**。
- **建议最小 Chrome 复现用例设计**：页内放一个 div 监听 `pointerdown/move/up/cancel` 把每次 `(type, pointerId, isPrimary)` 追加到日志区；通过 CDP `Input.dispatchTouchEvent` 发送两个触点 `id:1`（左半屏）和 `id:2`（右半屏）：先 touchStart `[pt1]`，再 touchStart `[pt1, pt2]`（Chrome 为第 2 指触发 `pointerdown`，`pointerId` 与第 1 指**不同**且 `isPrimary=false`），然后 touchEnd 抬起第 1 指（仅触发第 1 指的 pointerup，第 2 指仍在按压状态），最后 touchEnd 抬起第 2 指。记录事件序列与同时处于 pressed 的 pointerId 集合大小（应出现 2 个不同 id 同时存活）。Chrome golden 断言最大并存 active pointerId 数 = 2；typo 现状最大 = 1。
- **audit 策略**：IR/桥接输入层维护 `activePointers: Map<platformTouchIdentifier, { pointerId, target, isPrimary, ... }>`：用平台触点自带标识（wx touch 对象的 `identifier` 字段或浏览器 Touch `identifier`）映射到递增分配的合成 `pointerId`（首个触点 `isPrimary: true` 且 pointerId 固定分配如 1，后续触点依次分配新 id）；对每个 `changedTouches` 中的触点分别派发生命周期（touchStart 新增触点派 `pointerdown`，已按下触点随 move 派 `pointermove`，touchEnd 按 `changedTouches` 只结束对应触点），不再只取 `[0]`；抬起某指不清理其它仍活跃 pointerId 的按压态。
- **上游建议**：**建议修（P1 专项 PR）**：在 `events.js` 引入触点 identifier → pointerId 映射表并遍历 `changedTouches` 逐指派发，保留「同触点 down/move/up id 一致」这一 PAT-32 已有保证（这次升级是扩展为「每根手指各自 id 一致」）；需回归 touch 滚动 slop/fling 手势状态机（`scrollGesture` 当前是单手势标量，多指时建议仍按第一根主滚动指驱动滚动、其余指只派发 pointer 事件，避免双指把列表拉飞，回归 `touch-scroll-check`）。

#### A4.5 `contextmenu` 不派发

- **现象与证据【代码实证】**：全 `compat/src/` 目录 grep `contextmenu` 为 **0 匹配**（无任何代码生成或派发 `contextmenu` 事件）。鼠标通道方面：`compat/src/platform/browser.js:260-262` 只在宿主 `win` 上监听 `mousemove`、`mousedown`、`mouseup` 三个类型；`compat/src/dom/shim.js:1123-1125` 也只调用 `platform.onMouseMove/onMouseDown/onMouseUp` 经 `dispatchMouseChannel`（`:1118-1122`）派发 `mousemove`/`mousedown`/`mouseup` 到 `documentListeners`/`windowListeners`；`events.js` 触摸通道同样无 `contextmenu`。宿主右键按下时原生浏览器仍会在 `<canvas>` 上触发真实 `contextmenu` 并弹默认浏览器菜单，但游戏注册在 shim 节点/shim window 上的 `contextmenu` 处理器完全收不到，`preventDefault()` 也不会执行（浏览器真 `contextmenu` 没被游戏 preventDefault）。
  - 附带同函数关联问题：`shim.js:1084-1105` `normalizeMouseEvent` 把 `target` 写死为 `activeElement || documentObject`（`:1105`），导致 document 级 `mousedown` 的 `target` 是焦点元素而不是鼠标实际命中的元素（根仓 `HANDOVER-2026-12-24/05-缺陷Backlog与未修事项清单.md:15` 已列为 P2-OBS 已知残差，互相印证不重复当新发现）。
- **受影响游戏与场景（5 款游戏真实代码）**：
  - `games/clash-royale/src/game/game.ts:160`：`canvas.addEventListener('contextmenu', (e) => { e.preventDefault(); this.clearSelection(); });`——**右键清空已选中的卡牌选择**：Typora 下完全失效（桌面右键不能取消选牌，还会弹浏览器右键菜单）。
  - `games/random-dice/src/ui/hud.ts:235-238`：`canvas.addEventListener('contextmenu', (ev) => { ev.preventDefault(); if (this.sel >= 0 || this.drag) this.cancel(); });`——**右键取消已选骰子/拖拽（`this.cancel()`）**：同样完全失效。
  - `games/boxhead/src/game/Game.ts:851`：`addEventListener('contextmenu', e => e.preventDefault(), { signal })`——禁右键默认菜单失效（在 Web 浏览器直开 Typora 页右键弹菜单破坏操作；在 iframe 内还可能触发总站上文菜单干扰）。
  - `games/crossy-road/src/main.ts:840`、`games/fruit-ninja/src/main.ts:439`：`canvas.addEventListener('contextmenu', (event) => event.preventDefault());`——同上防右键菜单失效。
- **严重度初判**：**P1**（clash 与 random-dice 的「右键取消选择/拖拽」游戏功能缺失，另三款防右键菜单失效）。
- **建议最小 Chrome 复现用例设计**：在真实 `<canvas>`（或 shim 可见按钮）上注册 `contextmenu` 监听：记录 `e.type`、`e.button`、`e.cancelable`、`e.preventDefault()` 后 `defaultPrevented`；在官方 Chrome 用 Playwright `page.mouse.click(x, y, { button: 'right' })` 点击，对比事件是否触发、`defaultPrevented` 是否为 true、右键模拟器上下文菜单是否被阻止（自动化层用 `contextmenu` 的 `defaultPrevented` 判断即可，无需截图系统菜单）；再模拟一个「右键时 clearSelection」计数器断言状态从选中变未选中。
- **audit 策略**：
  - Web 端桥接平台输入层监听宿主真实 `contextmenu`（canvas 元素上 `{ passive: false }` 捕获/监听），转换为桥接 `contextmenu` 事件（`bubbles: true, cancelable: true, button: 2, clientX/Y` 取真实客户区坐标做 `hitTestVisual` 命中）派发到目标节点并按命中链冒泡到 document/window；若游戏监听器调用 `e.preventDefault()`（或桥接默认策略为防浏览器菜单吞噬游戏右键交互，对游戏画布区域默认 prevent 宿主默认行为并允许游戏逻辑照常执行），同步 `hostEvent.preventDefault()` 阻止浏览器原生菜单。
  - wx 端无右键鼠标：长按不默认映射为 `contextmenu`（避免与长按拖拽/连发冲突），仅在连接鼠标/外接键盘触发宿主右键事件时派发；游戏若靠右键取消选择，触屏替代路径由游戏原有 UI（取消按钮/再点取消）负责，不擅改游戏逻辑。
- **上游建议**：**建议修（P1 独立小 PR）**：`compat/src/platform/browser.js` 增加 `contextmenu` 监听、`shim.js` `dispatchMouseChannel` 或 `tree.js` 元素级鼠标事件通道接入 `contextmenu`（注意 mouse 通道当前 `target` 用 `activeElement` 的问题在右键路径不要照搬，右键应按视觉命中 `hitTestVisual` 找真实目标元素派发），保证 `bubbles:true, cancelable:true`，配 pending 用例验证 `clearSelection`/`cancel` 行为与 preventDefault。

#### A4.6 `inert` 属性未实现（且反被误标 layout）

- **现象与证据【代码实证】**：全 `compat/src/` 中 `inert` 只出现在 `compat/src/ui/events.js:164` 一行英文注释文字里（"Disabled controls stay inert, as in a browser"），**没有任何 `inert` 属性/IDL 实现**。游戏 `setAttribute('inert', '')` 时走普通属性逻辑 `tree.js:4733`（存入 `attrs.inert`），随后 `:4743-4745` 标 `recordStyleMutation` + `markDirty('style')` + `markDirty('layout')`（无 CSS 引用 `inert` 也照样 layout）；事件命中与交互过滤（`events.js:164-176` `nearestInteractive` 及 hitTest 路径）不检查 `inert`，焦点函数 `focus()` 也不检查 `inert`。
- **受影响游戏与场景（强实证）**：`games/crossy-road/src/main.ts:333-344` `openModal` 与 `:347-355` `closeModal`（以及 `:541`）：
  - `openModal` 只设了 `shopEl.hidden = which !== 'shop'`、`recordsEl.hidden = ...`、`tutorialEl.hidden = ...`（`:336-338`），**没有把 `menuEl.hidden` 设为 true**——而是执行 `:340` **`menuEl.setAttribute('inert', '')`**！随后 `:342` `window.setTimeout(() => target?.focus(), 30)` 把焦点移到模态框内第一个可聚焦元素。
  - 在 Chrome 里，`menuEl` 依然显示在背景里（视觉层级可能在模态下层），但 `inert` 使它的所有子按钮**不可点击、不可聚焦、不响应命中**。在 Typora 里 `inert` 被忽略 → **打开商店/记录/教程模态时，背景主菜单按钮仍然能被点击命中和 `focus()` 聚焦**：若模态有透明/半透明边距或尺寸小于背景菜单，用户点到背景主菜单露出的按钮（如 Play/开始按钮区域）会直接触发主菜单动作（开始游戏或叠开面板），键盘导航也可能 Tab 回背景菜单；同时 `:340`/`:352` 设置与移除 `inert` 还白送两次 `layout` 标脏。
- **严重度初判**：**P1**（模态框背景菜单未隔离，存在误触开始游戏/破坏模态状态机的真实路径）。
- **建议最小 Chrome 复现用例设计**：DOM 结构 `div#menu > button#bgBtn` 与 `div#modal[hidden] > button#okBtn`；点击 `#open` 后 `modal.hidden = false; menu.setAttribute('inert', '')`；对 `#bgBtn` 中心坐标执行真实鼠标点击（CDP 坐标点击而非 DOM `.click()`，因为 Chrome 中 inert 同时抑制命中与部分激活行为——为严格起见同时测 ① 坐标点击计数 `bgClicks` ② `bgBtn.focus()` 后 `document.activeElement === bgBtn`）。原版 Chrome 期望：背景按钮坐标点击 `bgClicks` 增量为 0（inert 子树不成为命中目标，事件落到其下层非 inert 祖先/遮罩）、`document.activeElement` 不变成 `bgBtn`；移除 `inert` 后两者恢复正常。断言布局计数 0（无样式表引用 inert 时）。
- **audit 策略**：IR/DOM 桥完整实现 `inert` 属性与 `HTMLElement.inert` IDL 反射（boolean）：① 命中测试把 `inert` 节点及其后代视为不可命中（沿命中链跳过该子树，或把 `inert` 子树加入阻断节点名单——注意 Chrome inert 元素本身 `pointer-events` 表现是子树命中穿透给非 inert 祖先，按 Chrome 用例实测校准：命中测试跳过 inert 节点继续向其父链/下方命中而非完全挡住背景遮罩）；② 交互过滤 `nearestInteractive`、`focus()` 目标检查、键盘焦点顺序均跳过带 `inert` 祖先的节点；③ `inert` 本身仅作为交互状态位缓存（无 CSS `[inert]` 规则引用时不标 layout，仅必要时标 paint/hit 缓存失效）。回退熔断与 DOM 事件桥共用同一 `inert` 判定函数，保证 IR 快路径与 L3 回退行为一致。
- **上游建议**：**建议修（P1 独立 PR）**：在 `tree.js`/`events.js`/`shim.js` 实现 `inert`（`setAttribute`/`removeAttribute`/IDL 同步 `this._inert` 状态，在 `hitTestVisual`/`containsPoint`/`nearestInteractive` 与 `focus()` 入口检查祖先 `inert`，仅在 CSS 引用 `[inert]` 时做样式失效，默认不标 layout），先以 crossy-road 最小 `openModal` 场景建 pending 用例。

#### A4.7 `ResizeObserver` 只在 `observe` 时报一次

- **现象与证据【代码实证 + 纯 Node 核对】**：`compat/src/dom/shim.js:283-312` `ShimResizeObserver`：注释 `:283`「emits one deferred entry per observed node」。`observe(target)`（`:289-293`）把 target 加进 `this.targets` 后只执行一次 `Promise.resolve().then(() => this.report([target]))`；此后没有任何代码再调用该实例的 `report`——`setViewport`（`:1268-1292`）与窗口 `resize` 派发（`:1291`）没有关联所有 `ShimResizeObserver` 实例，元素布局变化后也无尺寸对比通知；`unobserve`/`disconnect` 只清集合（`:310-311`）。另外 `:301-306` 构造的 `contentRect` 是把 `getBoundingClientRect()` 的 `{x,y,top,left,width,height}` 展开后再填 `width,height`——`getBoundingClientRect` 是 border-box 尺寸，**没有扣除 padding/border**，并不是 CSS `contentRect`（content-box）定义。纯 Node 核对：`observe` 后 `await` 两个微任务，回调调用次数 = **1**，后续触发 `window.resize`/`report` 外部不调用即无第二次回调。
- **受影响游戏与场景**：`games/fruit-ninja/src/main.ts:584` `new ResizeObserver(scheduleResize).observe(app);`——fruit-ninja 明确用 `ResizeObserver` 观察根容器 `app` 来调度画布/视图尺寸重算（`scheduleResize` 回调），而 `ShimResizeObserver` 只在初始挂载后报一次：窗口尺寸改变、容器尺寸因布局/侧栏/全屏切换改变时 `scheduleResize` **不再被调用**，画布/渲染尺寸停留在初始尺寸（注意 `setViewport` 虽然会给 window 派发 `resize` 事件（`shim.js:1291`），但若游戏只靠 `ResizeObserver` 而没另绑 `window.resize` 就会漏掉；若游戏另绑了 `window.resize` 则窗口级 resize 可被 `window.resize` 部分掩盖，**元素自身尺寸变化仍完全漏报**）。全游戏源码 grep `new ResizeObserver` 仅检出 `fruit-ninja/src/main.ts:584` 这一处业务调用（另 `tools`/运行时内部未用 W3C RO）。
- **严重度初判**：**P1（fruit-ninja 容器尺寸自适应风险）**——若实测确认 `window.resize` 有补偿处理可降为 P2，标初判 P1 待动态复现验证。
- **建议最小 Chrome 复现用例设计**：页面放一个初始宽 200px 高的 `#box`（宽高用内联 px），脚本 `let records = 0; new ResizeObserver((es) => { records++; document.getElementById('out').textContent = 'records=' + records + ' w=' + es[0].contentRect.width; }).observe(box)`；稳定后通过按钮把 `box.style.width` 改成 `360px`，再点一次改成 `360px`（同值不应触发第三次），再触发窗口 resize（viewport 宽不变 box 宽不变时不应触发；另设百分比宽 `50%` 改 viewport 宽验证随容器变宽触发）。记录每次回调的 `contentRect.width` 序列。原版 Chrome golden：宽度变一次触发一次（含初次观察共 2 次回调，且 `contentRect.width` 等于 CSS content box 宽——测试设 `padding:10px` 验证 `contentRect.width` 为内容宽而非 border-box 宽）；同值不改宽度不重复触发。
- **audit 策略**：IR/桥接实现真实生命周期的 `ResizeObserver` 注册表（模块级 `Set`）：每次桥接布局求解完成（layout apply 结束）后，仅对已 observe 的目标集合比对「上次记录的 content-box 宽/高（减去解析后的 padding/border 或直接用布局 content 尺寸字段，O(1) 直读已算好的盒数据，**不调用 `getBoundingClientRect` 触发额外 flush**）」；尺寸确实变化的收集进当前批 MutationObserver/ResizeObserver 通知队列在微任务统一回调，回调内再改尺寸产生的下一轮变化留到下一帧通知（防同步死循环，遵守 RO 规范循环保护）。`contentRect` 用真实 content-box 宽高，附带 `contentBoxSize`/`borderBoxSize` 正确区分。`observe` 初次也按规范投递一次当前尺寸。
- **上游建议**：**建议修（P1/P2 独立 PR）**：在 `ShimResizeObserver` 加实例注册表与「上次 width/height」记录，在布局完成后及 `setViewport` resize 后扫描注册目标比较尺寸变化触发回调（同时修正 `contentRect` 扣 padding/border 口径），`observe` 时清理同名旧 target 避免重复（`:291` 用 Set 已去重目标但重复 `observe` 同 target 不应重置或重复报——按 Chrome 行为核），用 pending `resize-observer-content-box` 用例验证。

#### A4.8 W3C `MutationObserver` 未映射，`strictProxy` 读取抛错

- **现象与证据【代码实证 + 纯 Node 逻辑核对】**：
  - `compat/src/dom/shim.js:47` `BROWSER_WINDOW_APIS` 白名单数组中包含 `'MutationObserver'`（与 `'IntersectionObserver', 'MutationObserver', 'ResizeObserver'` 并列）；但 `windowObject` 的构造与 `aliases`（`:1201-1235`）**没有把 `MutationObserver` 放进去**（全 `compat/src` grep `MutationObserver` 仅 `:47` 一处列表字符串及 `tree.js` 内部 `TreeMutationObserver` 注释/代码）。
  - `strictProxy`（`shim.js:60-67`）的 `get` 逻辑：`if (property in object) return object[property]; if (knownApis && !knownApis.has(String(property))) return undefined; throw new Error('[strict-dom] ... is not mapped by the adapter')`。对于 `window`（`:1128` `strictProxy(windowObject, 'window', BROWSER_WINDOW_APIS)`，`knownApis` 为 `BROWSER_WINDOW_APIS`）：`property` 在 `BROWSER_WINDOW_APIS` 里（`:65` `!knownApis.has(...)` 为 false）却又不在 `windowObject` 上时 → **走到 `:66` 直接 `throw`**（注意：这个分支设计是「不在已知浏览器 API 表里的陌生自定义属性返回 undefined，已知浏览器 API 但适配层没实现的抛错」）。
  - 纯 Node `installDomShim` 实测（`installGlobals:false`）：`window.MutationObserver` 抛错原文 `[strict-dom] window.MutationObserver is not mapped by the adapter`；`document.defaultView.MutationObserver` 抛同样的错（`documentObject.defaultView = windowValue` 于 `:1131`）。
  - 裸全局路径：`aliases`（`:1201-1235`）未含 `MutationObserver`，打包 scope 注入名单 `GAME_SCOPE_NAMES`（`tools/build-collection.mjs:61-79`）与单包构建 scope 表也不含 `MutationObserver`——所以游戏代码写裸 `new MutationObserver(...)`：在 wx 真机 JSVM 无原生此全局时抛 `ReferenceError: MutationObserver is not defined`；在浏览器主 realm 若拿到宿主原生 `MutationObserver`，它只认识原生 DOM `Node` 而观察不了内存里的 `UINode` 树（对 `UINode` 调 `observe` 会因参数非原生 Node 抛 WebIDL 类型错误——此分支标注为逻辑推断【未证实待验】以 Chrome 实测为准）。
  - 引擎内部的 `TreeMutationObserver`（`compat/src/ui/tree.js:39-64,379`）是布局/样式失效的内部增量批记录器，不实现 W3C `MutationObserver` 的 `constructor(callback)`/`observe(target, options)`/`disconnect()`/`takeRecords()` 对外接口，不能直接暴露给游戏当 W3C API 用。
- **受影响游戏与场景**：9 款游戏业务源码 `src/`/`ui/` 中直接 `grep MutationObserver` 为 **0 匹配**（已执行 grep 核对）——所以它不是已证实的现有游戏直接崩溃点，严重度定为 **P2（标准 DOM API 兼容缺口）**：风险在第三方 UI/工具库（虚拟列表库、动画/绑定库、尺寸/可访问性 polyfill）或游戏内嵌脚本片段使用 `window.MutationObserver`/`defaultView.MutationObserver` 时直接抛错中断初始化。同时 `perf-cases` 等外部测试脚本若在错误 realm 里用 `window.MutationObserver` 会踩 strictProxy 抛错（`perf-cases/run.mjs:170` 用 `try/catch` 包着所以没崩，但其 `MutationObserver` 具体观察的是哪个 realm 的 `document` 属环境 realm 问题，本文不作无证据断言）。
- **严重度初判**：**P2**（通用 W3C API 缺口，业务游戏代码当前 0 直接调用）。
- **建议最小 Chrome 复现用例设计**：夹具页面一个列表 `#list`，脚本通过游戏脚本同样的作用域读取 `window.MutationObserver`（和裸标识符 `typeof MutationObserver`）并 `new window.MutationObserver(cb).observe(list, { childList: true, attributes: true })`，随后执行 `list.appendChild(document.createElement('span'))`、`item.setAttribute('data-k','1')`、`list.removeChild(span)`，稍后读取回调收到的 `records` 序列（`type`、`addedNodes.length`、`removedNodes.length`、`attributeName`）与 `observer.takeRecords()` 清空语义；原版 Chrome golden 记录各条 MutationRecord 类型/字段与触发顺序。Typora 现状在第 1 步读 `window.MutationObserver` 即抛 `[strict-dom]` 异常（测试页捕获异常并把错误文本写入 DOM 以便对拍 diff 显形）。
- **audit 策略**：IR/DOM 桥的桥接 `MutationObserver` **原生映射到 IR 变更事件流**：在桥接 `appendChild/removeChild/insertBefore`（childList）、`setAttribute/removeAttribute`（attributes，含 `attributeName`/`attributeNamespace`/`oldValue` 当 `attributeOldValue:true` 时）、文本节点 `data`/`textContent` 写入（characterData）处，直接向当前文档注册的观察者列表投递轻量 `MutationRecord` 对象（预分配或对象池复用，但 `takeRecords` 返回后清队列），按规范在微任务检查点统一批量回调；支持 `subtree`/`childList`/`attributes`/`characterData`/`attributeFilter`/`attributeOldValue`/`characterDataOldValue` 与 `disconnect`/`takeRecords`。桥接 `window.MutationObserver` 与裸 `MutationObserver` 作用域全局必须**同时映射**同一个构造器（同时在 `BROWSER_WINDOW_APIS` 映射处实际提供实现，strictProxy 读到即为函数而非抛错）。高频率 innerHTML 事务可借鉴 `tree.js` `TREE_MUTATION_SUSPEND` 的合并思想减少临时中间节点记录，但对外回调给出的净记录序列须与 Chrome 关键语义一致（对 `innerHTML` 赋值 Chrome 通常表现为移除旧子节点 + 插入新子节点的 childList 记录序列，夹具对拍核准确切序列）。
- **上游建议**：**建议后续独立上游实现（P2 排期）**：先写 pending 用例钉住 Chrome 对 append/remove/attr/text/innerHTML 的 `MutationRecord` 序列，再基于现有 `pushTreeMutation`/`TreeMutationObserver` 的内部结构事件扩展一层 W3C 适配器（注意 `tree.js` 内部记录为布局失效定制，`innerHTML` 批量 rebuild 被压缩成 `op:'rebuild'`，对 W3C `MutationObserver` 不能直接暴露 `op:'rebuild'` 私有记录，需在 W3C 层映射为标准 childList 记录或调整 innerHTML 记录策略），属中等工作量独立特性而非 5 行补丁。

#### A4.9 `document.baseURI` 未映射，`strictProxy` 读取抛错

- **现象与证据【代码实证 + 纯 Node 核对】**：`documentObject`（`shim.js:786-872`）字面量键中**没有 `baseURI`**（也没有 `URL`/`documentURI`——`URL` 未查不写，只写已核的 `baseURI`）。`documentValue = strictProxy(documentObject, 'document')`（`:1127`，调用时**未传第 4 参 `knownApis`**，因此 `knownApis === undefined`）：`strictProxy` `:65` `if (knownApis && !knownApis.has(...)) return undefined` 因 `knownApis` 为 undefined 不生效 → 任何不在 `documentObject` 上的字符串属性都直接抛 `:66` 错误！纯 Node `installDomShim` 实测：`document.baseURI` 抛 `[strict-dom] document.baseURI is not mapped by the adapter`。注意区分：`src/page/wx-globals.js:826` 预装的临时 `doc` 有 `baseURI: 'wx://game/'`，但那是引擎启动前 `installWxGlobals` 的宿主壳对象，**`compat.boot` → `installDomShim` 后游戏拿到的是 `strictProxy` 包着的 `documentObject`**，`baseURI` 反而没有了（`docs/WX-MINIGAME.md:95,108-109` 记录的是预装层 `baseURI` 为 undefined 的问题，而 `installDomShim` 之后 strictProxy 直接抛错）。
- **受影响游戏与场景**：`boot.js` 自己用 `resolveAgainstBase`（容错失败原样返回相对地址）规避了 `document.baseURI`，所以引擎自身启动不抛；但游戏脚本或第三方库一旦写 `new URL('./assets/x.png', document.baseURI)`、`new URL(href, document.baseURI).href`、SVG `<use href>` 解析或基于文档基址拼接相对资源/iframe 地址时，读 `document.baseURI` 就直接抛错。9 款业务源码直接 `grep baseURI` 为 **0 匹配**（已 grep 核对）——故非当前已证实游戏直调崩溃点，属通用 DOM 兼容缺口（风险同样在第三方加载器/URL 解析工具）。游戏代码读取 `document.URL`/`location.href` 场景较多但不在本条行号内，不混写。
- **严重度初判**：**P2**（通用 API 缺口，业务直调 0 处，第三方库解析 URL 时易触发）。
- **建议最小 Chrome 复现用例设计**：页内脚本读取 `document.baseURI`（包在 try/catch 里记录 `ok:<值>` 或 `err:<message>`），并用 `new URL('assets/icon.png', document.baseURI).href` 生成绝对地址显示到 DOM；原版 Chrome 在 `http://127.0.0.1:<port>/case/index.html` 下应得到 `ok:http://127.0.0.1:<port>/case/index.html` 与 `.../case/assets/icon.png`；Typora 现状得到 `err:[strict-dom] document.baseURI is not mapped by the adapter`（像素/文本 diff 明显判红）。
- **audit 策略**：桥接 `documentObject` 增加 `baseURI` 属性（普通自有属性，strictProxy `:64` `property in object` 为 true 直接返回）：Web 平台返回真实宿主页面 URL（若游戏在 iframe 内为当前 iframe 文档 URL；无 `location` 时由平台注入基准 origin + 当前路径）；wx 小游戏无 URL 文档基址语义时返回合法占位基址（如 `wx-globals.js:826` 已采用的 `'wx://game/'` 或与 `location.href` 保持一致的 `'wx://game/'`），并在 `resolveAgainstBase` 层确保把相对资源路径解析成 wx FS 可读包路径（不被 `new URL` 把 `wx:` 协议路径转成奇怪字符串——IR 桥接内部资源解析仍走显式 `packageRoot` 拼接，`baseURI` 主要满足标准 DOM 属性可读与 `new URL(rel, base)` 不抛错）。若 `location.href` 在 wx 为 `'wx://game/'`（`wx-globals.js:722`），保持 `document.baseURI` 与 `location.href` 一致可避免 URL 解析不一致。
- **上游建议**：**建议修（P2 极小 PR）**：`shim.js` `documentObject` 补 `baseURI`（及同步核对 `location.href` 一致性）+ 单测断言 `document.baseURI` 可读不抛错；附带检查 `strictProxy` 对 `knownApis === undefined`（document 侧）与有 `knownApis`（window 侧）的返回策略是否符合预期（陌生未映射属性抛错是 strict-dom 刻意设计，本条只要求补上标准属性本身，不要求改掉 strict 抛错设计）。

---

### A5 · `innerHTML`、HTML 解析器与节点映射六组缺陷 【静态审计待复现】

#### A5.1 `innerHTML` getter 返回 `textContent`

- **现象与证据【代码实证 + 纯 Node 核对】**：`compat/src/ui/tree.js:4460` `get innerHTML() { return this.textContent; }`（setter 在 `:4461` 正常走 `parseFragment`）。另 `:4488-4489` `innerText` getter/setter 也直接等于 `textContent`（`innerText` 在 Chrome 会保留 `<br>` 换行、块级换行、排除隐藏文本等渲染感知规则，与 `textContent` 不同——附带指出，不另立组）。纯 Node 核对：`host.innerHTML = '<b>x</b>'` 后 `host.innerHTML` 返回 **`"x"`**（不含 `<b>` 标签）。
- **受影响游戏与场景**：业务代码直接读 `innerHTML` getter 的点在 9 款游戏 `src/`/`ui/` 中未检出集中用法（大多是 `el.innerHTML = ...` 写入）；但通用代码模式 `container.innerHTML = container.innerHTML.replace(...)`、富文本回显、模板克隆后序列化调试/存档会把原本带标签的 HTML **退化成纯文本**再写回，抹掉所有子标签结构。
- **严重度初判**：**P2**（getter 回读保真缺陷，现有游戏直读少见；round-trip 模式破坏结构严重）。
- **建议最小 Chrome 复现用例设计**：`host.innerHTML = '<div class="a">A<span>B</span><br>C</div>'`；读取 `host.innerHTML` 字符串并与标准 HTML 序列化特征比对（包含 `<div`、`class="a"`、`<span>B</span>`、`<br>`）；再执行 `const saved = host.innerHTML; host.innerHTML = saved;` round-trip 后断言 `host.querySelectorAll('span').length === 1`、`host.textContent` 仍为 `ABC`（或含换行语义字符按 Chrome 实测）、像素截图与初始一致。
- **audit 策略**：桥接节点实现真正的 HTML 序列化器（serialize fragment algorithm）：遍历子节点按标签名（小写）、转义属性值（`&`→`&amp;`、`"`→`&quot;`）、按规则转义文本内容（文本节点中 `&` `<` `>` 转义）、void 元素（`img/br/input` 等）不输出闭合标签、非 void 元素输出 `</tag>`，伪元素（`_pseudo` 内部生成盒）**不输出进 `innerHTML`**（与 `textContent` 在 `:4335` 过滤 `_pseudo` 的思想一致）。对 `innerText` 单独按渲染文本规则处理或显式标注桥接近似范围。
- **上游建议**：**建议修（P2 独立小 PR）**：实现 `serializeInnerHTML(node)` 并替换 `:4460` getter（先写 pending 覆盖嵌套标签、属性转义、void 标签、忽略内部伪元素盒），`innerText` 若要一起修建议另开 PR（计算样式 `display:none` 过滤与块级换行规则复杂，不与 innerHTML 捆绑）。

#### A5.2 `innerHTML` 解析器不解析 HTML 实体（文本与属性值）

- **现象与证据【代码实证 + 纯 Node 核对】**：`tree.js:1098-1108` `parseHtmlAttributes` 直接用正则捕获值存入 `out[name]`（`:1105`），未做任何字符引用（character reference）解码；`parseFragment` 文本处理 `pushText(text)`（`:1119-1124`）直接 `node.textContent = text`（注意 `node.textContent = text` 的 setter `:4339+` 创建文本节点直接存字符串，也不解码 HTML 实体——DOM `textContent` API 本身在浏览器里就不该解码实体，但 **`innerHTML` 的 HTML parser 必须解码实体**，当前把 HTML 源串直接当纯文本塞进去了！）；主循环 `:1128-1129` 原样 `pushText(source.slice(...))`。全 `tree.js` grep `&amp;`/`decodeEnt` 无实体解码函数（仅 `src/page/svg-markup.js:59-61` 有反向转义函数，不在解析器）。纯 Node 核对：`parseFragment('<div>a &amp; b</div>')[0].textContent` 为 **`"a &amp; b"`**（正确应为 `"a & b"`）。
- **受影响游戏与场景**：任何通过 `innerHTML` 拼接的富文本——尤其「先对文案做 HTML 转义再塞 `innerHTML`」的安全写法（`name.replace(/&/g,'&amp;').replace(/</g,'&lt;')`）：在 Chrome 里 `&amp;` 显示为 `&`、`&lt;` 显示为 `<`，在 Typora 里玩家会**看到字面量 `&amp;`、`&lt;`**；含 `&nbsp;` 的排版占位显示成 6 个字母 `&nbsp;`；属性里的 `&amp;`（如带多参数 URL `?a=1&amp;b=2` 或 data URI）不解码导致属性值多字符串/URL 错误。中文与 & 连写的分数/经验/属性组合文本（如 `HP & MP`、`A &amp; B`）都直接受影响。
- **严重度初判**：**P1**（HTML 解析基础规则缺失，凡 innerHTML 含转义实体即产生可见乱码文本）。
- **建议最小 Chrome 复现用例设计**：容器 `innerHTML = '<p id="t">A &amp; B &lt;3&nbsp;end</p><a id="l" title="Tom &amp; Jerry" href="/x?a=1&amp;b=2">go</a>'`；断言 `t.textContent` 包含 `&`、`<3`、不间断空格 `\u00a0`（且不含字面 `&amp;`），`l.title === 'Tom & Jerry'`、`l.getAttribute('href') === '/x?a=1&b=2'`；同时加纯数字字符引用（如 `&#65;` → `A`）与伪元素 `::before` 排除检查，用 `textContent` + 页面像素对拍验证。
- **audit 策略**：IR 桥接 HTML 片段解析器实现实体解码表与数值字符引用解码器：在 `pushText` 与属性值收值后统一过 `decodeHtmlEntities(str)`（至少覆盖 `amp` `lt` `gt` `quot` `apos` `nbsp` 及常用命名实体 + `&#数字;`/`&#x十六进制;` 按 Unicode code point `String.fromCodePoint` 输出并对非法码点替换 U+FFFD，命名实体查预编译 Map，解码在纯 JS 内完成无 DOM 依赖、wx 可用）；注意**文本只解码一次**（不要把解码结果再次当 HTML 解析，防 `&lt;script&gt;` 二次注入），属性名保持原样小写规范化（HTML 属性名大小写不敏感，`parseHtmlAttributes` `:1103` 未 `toLowerCase()`，附带指出大写属性名如 `viewBox` 在 SVG 中另论、HTML `DATA-X` 大小写归一在 IR 解析器内规范处理）。`parseFragment` 若处理 SVG 命名空间片段注意保持 `viewBox` 等大小写（当前解析器 `tagName` 统一大写、`parseHtmlAttributes` 保留原 key 大小写——不要为修实体顺手破坏 SVG `viewBox`）。
- **上游建议**：**建议修（P1 独立 PR）**：在 `tree.js` 的 tiny HTML parser 中加无 DOM 依赖的 `decodeEntities`（命名实体高频子集 + 数字实体），同时覆盖文本节点与 `parseHtmlAttributes` 属性值；先写 pending 用例覆盖 `&amp;`/`&lt;`/`&gt;`/`&quot;`/`&nbsp;`/`&#x...;` 与属性 URL，跑全量判定与 `innerHTML` 相关单测防回归（现有游戏若依赖了错误行为需巡检确认——按规则引擎向 Chrome 对齐，游戏对 Chrome 正确则修后更对）。

#### A5.3 内联 `style` 属性按 `;` 硬切分

- **现象与证据【代码实证 + 纯 Node 核对】**：`tree.js:1182-1189` 解析 `style="..."` 属性：`for (const decl of String(parsed.style).split(';')) { const colon = decl.indexOf(':'); ... }`。用 `split(';')` 朴素切分**不考虑引号与括号嵌套**——只要 CSS 值内部含有 `;` 就会被拦腰切断。
  - 纯 Node 核对实测：`parseFragment('<div style="background-image:url(data:image/png;base64,AAAA)">x</div>')` 后 `style.backgroundImage` 结果为 **`"url(data:image/png"`**（到第一个分号处截断，`base64,AAAA)` 后半段因没有 `:` 被丢弃）——值残缺且引号/括号不闭合，背景图 100% 失效！
- **受影响游戏与场景**：所有在 `innerHTML` 内联 `style` 里写 `url(data:image/png;base64,...)`、`data:image/svg+xml;...` 或值内含分号的组件（例如运行时把 canvas 生成的 `toDataURL()` 拼成 `style="background-image:url(${dataUrl})"`——**这正是把 canvas data URL 塞进 innerHTML 背景图标的标准写法**，含 `data:image/png;base64,` 必含 `;base64,` 分号！）。而 CSS 的其它选择器/级联（`css.js`）若另有解析器处理外部样式表 `url(...)` 不受影响，只有 `parseFragment` 的 `innerHTML` style 解析走这个 `split(';')` 中招。游戏源码中直接 grep `data:image` 拼接 innerHTML 的具体处可在 M0 用正则扫 `innerHTML` 模板确认；机制本身 100% 确定。
- **严重度初判**：**P1**（data URI 内联样式背景图必坏，导致图标/装饰图缺失）。
- **建议最小 Chrome 复现用例设计**：一张小 data URI PNG（固定 base64 串含 `data:image/png;base64,`），用 `div.innerHTML = '<div id="c" style="background-image:url(' + dataUrl + ');width:32px;height:32px;background-color:rgb(10,20,30)"></div>'` 插入；断言 `getComputedStyle(c).backgroundImage` 以 `url(` 开头且包含完整 base64 尾部、`c.style.backgroundImage` 不含截断，再用像素对拍确认 32×32 区域画出了 PNG 图像而非纯色背景。
- **audit 策略**：IR 桥接解析内联 `style` 字符串时写**引号/括号状态机扫描器**（类似 `splitSelectorList` `tree.js:1209-1224` 已有的 `quote` 与 `depth` 跟踪思路）：跟踪单双引号 `'`/`"` 与圆括号嵌套深度 `(...)`，只在**引号外且括号深度为 0** 的分号 `;` 处切分声明；每个声明按第一个在引号外且不在括号内的冒号切 key/value（或取第一个冒号——标准 CSS 声明中属性名不含冒号，第一个冒号切分安全）；随后经桥接现有 `stylePropKey` 规范化并解析值（`url(...)` 内带分号完整保留）。同时桥接 `style.cssText` setter（如有）复用同一状态机解析器，避免两套切分逻辑。
- **上游建议**：**建议修（P1 小 PR）**：把 `:1183` `split(';')` 替换为状态机 `splitStyleDeclarations`（引号 + paren 深度扫描，约 20 行纯函数），配 `data:image/png;base64,` 与含分号 `content` 字符串两个单测 + pending 像素用例；复用 `tree.js` 里已有的括号/引号扫描写法保持代码风格一致。

#### A5.4 `parseFragment` 用 `new UINode` 而非 `createElement`（`canvas`/`image` 特殊节点能力丢失）

- **现象与证据【代码实证】**：
  - `tree.js:1179` `parseFragment` 创建元素节点：`const node = new UINode(tag);`（文本节点 `:1121` `new UINode('#text')`），**完全绕过 `documentObject.createElement`**。
  - `documentObject.createElement`（`compat/src/dom/shim.js:794-799`）有特判：`if (name === 'canvas') return createCanvasNode(platform, {});`（`:796`）、`if (name === 'image') return new ShimImage();`（`:797`），其它才 `return new UINode(name)`。
  - `createCanvasNode`（`compat/src/dom/canvas.js:367`）内部也是 `new UINode('canvas')`，但随后在 `:412` 设置 `node.attrs.canvasRef = canvasRef`、在 `:453` 给实例挂上 `node.getContext = (type, contextOptions) => {...}`（实现 2D/WebGL 上下文创建、drawVersion 计数、`willReadFrequently` 与 context 包装）；`isCanvasNode`（`canvas.js:564-566`）判定 `node.tagName === 'CANVAS' && typeof node.getContext === 'function'`。而 `UINode` 原型上**没有 `getContext`**（grep `getContext` 在 `compat/src/ui/tree.js` 为 **0 匹配**，纯 `UINode('canvas')` 的 `typeof node.getContext === 'undefined'`）。`createCanvasNode` 还设置了 `toDataURL`/`width`/`height` 尺寸状态与样式/绘制属性（`canvas.js` 367–562）。
- **受影响游戏与场景**：任何通过 `innerHTML` 动态插入 `<canvas>` 标签的游戏代码或三方 UI 组件：解析出来的是裸 `UINode('canvas')`——① 游戏随后调用 `container.querySelector('canvas').getContext('webgl2')` 或 `'2d'` 会直接抛 **`TypeError: ...getContext is not a function`**；② 即便游戏在外面自己创建 canvas 再 append 替代绘制，这个 `innerHTML` 出的节点 `attrs.canvasRef` 为空，`scene.js` 中 `isCanvasItem`（`scene.js` 分段 `isCanvasItem` 判 `item.node.attrs.canvasRef`）返回 false，场景不会把它当 canvas 图像项上传/绘制，整块区域空白。同理 `parseFragment` 中 `<image>`（SVG image 标签）也不会走 `shim.js:797` 的 `ShimImage` 分支（`<img>` 标签名是 `'img'` 不在 `shim.js:797` 的 `'image'` 分支，所以 `<img>` 仍走普通 UINode 路径；`<image>` SVG 标签在 `parseFragment` 里 `tagName` 是 `'IMAGE'` 同样与 SVG `<image>` 处理不一致——重点写已完全闭环的 `<canvas>` 与 `createElement` 初始化钩子被绕过）。此外若未来 `createElement` 增加自定义元素升级、`ownerDocument` 绑定（现 `ownerDocument` getter 在 `tree.js:4053-4058` 沿父链 `_ownerDocument` 查，未挂载节点为 `null`）或角色默认行为钩子，`new UINode` 都会绕过。
- **严重度初判**：**P1**（动态 `innerHTML` 含 `<canvas>` 时 `getContext` 缺失抛 TypeError 或完全不绘制）。
- **建议最小 Chrome 复现用例设计**：宿主 `div.innerHTML = '<canvas id="c" width="64" height="64"></canvas>'`；随后执行 `const c = div.querySelector('#c'); const ok = typeof c.getContext === 'function'; const ctx = ok ? c.getContext('2d') : null;` 记录 `typeof c.getContext`、`ctx !== null`、`c.width`/`c.height`（在 Chrome 中 `width` 属性反射 IDL 应为 64 数值）；若 ctx 非空用 `ctx.fillStyle='rgb(255,0,0)'; ctx.fillRect(0,0,64,64)` 后截图检查画布是否显示红色方块。Typora 现状 `typeof c.getContext` 为 `'undefined'`、`c.getContext` 调用抛 TypeError，用例立即显红。
- **audit 策略**：IR 桥接 `parseFragment` 接受一个 `createElementFn`（或闭包引用桥接 `document.createElement`）作为节点工厂：所有元素节点创建统一走 `createElementFn(tag)`（内部按标签路由 `canvas` → 桥接 canvas 节点（含 `getContext`、canvas 尺寸 IDL 与 `canvasRef`）、`img` → 桥接图像节点、普通标签 → 基础节点），并把节点创建与属性设置分两步（先建空节点 → 设置全部属性（`src`/`style` 顺序按 A3.3/A5.5 修正）→ 插入父节点或片段根），确保 `parseFragment` 产出的每个节点与 `document.createElement` 出来的节点**原型与能力完全同源**；桥接解析器函数在模块级不直接 `new` 具体构造器类（或用注册工厂注入），避免循环依赖。
- **上游建议**：**建议修（P1 小 PR）**：`parseFragment` 增加可选 `doc`/`factory` 参数（默认使用当前 shim 注册的文档工厂，或让 `innerHTML` setter `:4464,4477` 把 `createElement` 函数传进 `parseFragment(html, createElement)`），使 `<canvas>` 走 `createCanvasNode` 同一路径；补 pending 用例（`<canvas>` innerHTML 后 `getContext('2d')` 可画、像素可见）与 `test/tree-mutation-v2`/`npm test` 回归。

#### A5.5 未挂载即 `startImgLoad`（且 `src` 先于其它属性启动加载）

- **现象与证据【代码实证】**：
  - `tree.js:1191` 在 `parseFragment` 里先执行 `if (parsed.src) node.src = parsed.src;`，**然后** `:1192-1195` 的循环才 `node.setAttribute(key, value)` 设置 `srcset`、`sizes`、`crossorigin`、`referrerpolicy`、`loading` 等其余属性（`src` 在跳过名单里），最后 `:1196` 才 `append(node)` 挂到片段父节点、由 `innerHTML` setter（`:4464` 或 `:4477`）随后 append 到宿主。`node.src = ...` 走 setter `:4031` 立即 `startImgLoad`（`:3874` 检查 `uiImgLoadBridge` 存在即启动）——此时节点**尚未挂载到目标宿主/文档**，且其它影响图片请求与选图的属性（`crossorigin`、`referrerpolicy`、`srcset`）**还没写进 `attrs`**。
  - `UINode` 构造器 `:4017` 也在 `this.attrs.src` 非空时立即 `startImgLoad`；`cloneNode`（`:4822-4830`）把原节点 `attrs` 传入构造器 → 克隆体尚未 append 到任何地方就启动图片加载并把 `complete` 置 `false`。虽然 `sharedImgLoadPromise` 缓存 Promise 不重复拉网络，但每次微任务 settle 回调仍会对该节点 `dispatchEvent({ type: 'load' })` 或 `'error'`（`:3905,3912`），即使节点最终根本没插入文档（如被下一轮 innerHTML 覆盖丢弃）事件也已经发出。`installDomShim` 在 `:324-326` 桥装好后再调 `hydrateImgLoadsUnder(root)`（`tree.js:3917-3930`）补扫已挂载节点（`:3926` 有 `loadingSrc` 防重判断）。
- **受影响游戏与场景**：动态 innerHTML 模板里带 `<img src="..." crossorigin="anonymous">`（跨源卡面贴图若带 CORS 属性，加载在 `crossorigin` 属性写入前发起——虽然 `platform.loadImage` 桥本身只按 `url` 字符串加载（`shim.js:325` 桥签名只传 `url` 不带 `crossorigin` 参数，这是桥签名简化的另一个事实【代码实证】：`setUiImgLoadBridge((url) => platform.loadImage(url))` 只传了 url！），但 `srcset`/`sizes` 若存在也在 `src` 之后写入完全没被用于选源）；`cloneNode` 大量克隆卡片列表时产生一堆未挂载就触发异步 `load` 回调的孤儿 `<img>`（游戏若在回调里按已挂载节点处理容易读错父节点）；`parseFragment` 解析 `<img>` 还触发 `recordStyleMutation`/`markDirty` 在未挂载节点上无意义执行。
- **严重度初判**：**P2**（异步加载提前与孤儿事件噪声，配合 A3.3 重复 `load` 放大）。
- **建议最小 Chrome 复现用例设计**：① `const img = document.createElement('img'); img.src = url;`（已加载完成 `complete===true` 后）执行 `const c = img.cloneNode(false);` 同步读取 `c.complete` 与 `c.parentNode`（原版 Chrome 由 golden 记录 `c.complete` 与随后 50ms 内 `c` 是否收到新 `load` 事件——把 Chrome 真值写进断言，不预设浏览器内部细节）；② `innerHTML` 写入带 `<img src="..." loading="lazy">` 的片段并断言加载次数（`loading="lazy"` 在视口外是否延迟加载由 Chrome golden 行为记录对照，typo 若一律立即加载则记录差异——lazy 未实现属于独立特性，主用例仍聚焦 ① 克隆状态与 `parseFragment` 属性先后顺序：`parseFragment` 内部 `src` 赋值时 `crossorigin` 尚未在 `attrs` 的纯 JS 顺序可用 Node 单测直接断言属性写入顺序）。
- **audit 策略**：桥接 `<img>` 加载生命周期遵循「插入文档/连接到受管根节点（或显式 `src` 已设且文档激活）统一调度加载任务」：节点未连接时不发桥接加载 Promise；`parseFragment` 先把全部属性按序写入 `attrs`（`srcset`/`sizes`/`crossorigin` 等先于最终 `src` 提交，或者统一在元素解析完所有属性后再统一调一次 `commitImgSrc(node)`），`cloneNode` 复制图像状态与底层共享纹理/图像缓存引用（已加载完成时 `complete` 直接为 true，无需重走加载状态机）；加载完成回调统一校验 `loadSeq`、当前 `src` 匹配、代次 `bootToken` 未停止。对真实 Chrome 是否允许 detached `img.src=` 启动加载的差异，用上面的 Chrome golden 用例对齐（不盲猜规范细节）。
- **上游建议**：**建议与 A3.3 合并为一个 img 加载语义小 PR 修复**：`parseFragment` 把 `node.src = parsed.src` 移到 `:1195` 属性循环之后（确保 `srcset`/`crossorigin` 先就位）、`cloneNode` 拷贝图像状态不重新 `startImgLoad`；注意 `platform.loadImage` 桥签名只收 `url` 的现状若扩展参数需保持向后兼容（多余参数可选对象 `{ crossOrigin, srcset }` 仅桥实现支持时消费）。

#### A5.6 `parentNode` 未映射（原型无 `parentNode` 属性）

- **现象与证据【代码实证 + 纯 Node 核对】**：`UINode` 构造函数里父子指针字段是 **`this.parentElement = null`**（`compat/src/ui/tree.js:3998`）；`appendChild`（`tree.js:4529-4532`）、`insertBefore`（`:4554`）、`removeChild`（`:4581`）与 innerHTML/textContent 清理处（`:4419,4438`）**只维护 `parentElement`**。`tree.js` 中 `parentNode` 字样只出现在 `:2539-2554` 的局部变量名，**`UINode.prototype` 上没有 `get parentNode()`**！`shim.js` 中也无 `parentNode` 映射（grep 为 0）。纯 Node 核对：`Object.getOwnPropertyNames(Object.getPrototypeOf(el)).filter(k => /parent/i.test(k))` 返回 **`[]`**，`child.parentElement === el` 为 true 而 **`child.parentNode` 为 `undefined`**。此外 `documentObject` 上也没声明 `parentNode`（`shim.js:786-872`），对 `document.parentNode` 在 Chrome 中标准值是 `null`，在 shim strictProxy（`shim.js:60-67,1127` `knownApis` undefined）下读取会走 `:66` 抛 `[strict-dom] document.parentNode is not mapped by the adapter`（逻辑链与已实测的 `document.baseURI` 完全同源）。
- **受影响游戏与场景**：标准 DOM 遍历代码里最高频的两种写法直接失效：
  1. `while (n && n.parentNode) { n = n.parentNode; ... }` 或向上找祖先（事件委托、找滚动容器、自定义命中、`composedPath` 替代实现）：第一轮循环就因为 `n.parentNode === undefined` 而**立刻退出**（表现为只能处理自身/直接逻辑，祖先委托完全找不到目标）；
  2. `if (!node.parentNode) { /* 认为节点是 detached 孤儿 */ }` 或 `const isConnected = !!el.parentNode`：对已挂在页面上的所有 UINode 都返回 true（误判为未挂载！）——这会让「只在节点挂载后才执行初始化/绘制/测量」的组件初始化函数**对所有节点都跳过执行**。
  文本节点在 Chrome 中 `parentNode` 指向父元素且 `parentElement` 也指向父元素（元素子节点 `parentNode === parentElement`），而 shim 中文本节点/元素节点都只有 `parentElement`。业务游戏代码直接 grep `parentNode` 在 `games/*/src`/`ui` 中为 0 匹配（已 grep 核对）——但任何遵循 W3C DOM 写的三方组件、递归工具函数或内部测试夹具都会踩中。
- **严重度初判**：**P1**（DOM 最基本关系属性之一缺失，`!node.parentNode` 与父链遍历两种惯用模式 100% 失效，触发面广）。
- **建议最小 Chrome 复现用例设计**：构建 `ul > li > span(文本 'hi')`；读取并断言：`li.parentNode === ul`、`span.parentNode === li`、`span.firstChild.parentNode === span`（文本节点的 `parentNode`！）、`ul.parentNode` 链一直到 `document.documentElement` 的父节点是 `document`、`document.parentNode === null`；再测 `document.createElement('div')` 未插入时 `detached.parentNode === null` 且 `detached.parentElement === null`（Chrome 未挂载元素 `parentNode` 也是 `null` **而不是 `undefined`**——注意这点：JS 里 `undefined` 与 `null` 在 `===` 严格比较下不同，夹具必须同时断言 `parentNode === null` 对 detached 成立，Typora 返回 `undefined` 直接挂 `=== null`！）。移除节点 `li.remove()` 后断言 `li.parentNode === null`。
- **audit 策略**：IR 桥接节点模型增加统一的父节点指针（内部可只存 `parentNode` 主字段，同时提供 `get parentElement()`（当 `parentNode && parentNode.nodeType === 1` 时返回它否则返回 `null`）与 `get parentNode()`（直接返回内部父节点指针，无父时为 **`null` 而不是 `undefined`**）——两个 getter 指向同一事实源，杜绝两处字段不同步；`document` 节点本身 `nodeType === 9`、`parentNode` 恒 `null`；`appendChild`/`insertBefore`/`removeChild`/`replaceChildren` 统一只改内部父指针并在移除时把父指针清为 `null`）。若桥接节点直接复用/兼容 `UINode` 结构，则在 `UINode` 原型或桥接原型上补 `get parentNode() { return this.parentElement || null; }`（注意元素节点的父若可能是文档碎片/文档节点时 `parentElement` 返回 null 而 `parentNode` 应返回该节点——完整桥接实现存独立内部 `parentNode` 引用最稳妥）。`documentObject` 补 `parentNode: null` 属性（防 strictProxy 抛错）。
- **上游建议**：**建议修（P1 极小高价值 PR）**：在 `UINode.prototype` 加 `get parentNode() { return this.parentElement || null; }`（同时确认移除/文本节点情况下 `parentElement` 对文本节点也是父元素——`tree.js:4532` `child.parentElement = this` 对文本 child 也设了 `parentElement`，所以 `this.parentElement || null` 同时修复元素与文本节点返回 `null` 而非 `undefined`），并在 `shim.js` `documentObject` 加 `parentNode: null`；加单测断言 `el.parentNode === parent`、`textNode.parentNode === el`、`detached.parentNode === null`（`=== null` 非 `==`），风险极低收益极高，强烈建议优先上游化。

---

### A6 · 字体度量缓存、样式键表与 wx 字体加载五组缺陷 【静态审计待复现】

#### A6.1 字体晚到不清 `glyphs` 的 `widthCache` / `cells`（`metricCache` 也不清）

- **现象与证据【代码实证】**：
  - `src/text/glyphs.js:447-450` 在图集闭包内持有 4 个缓存 Map：`cells`（`:447`）、`lineQuadCache`（`:449`）、`metricCache`（`:448`）、`widthCache`（`:450`）。
  - **缓存键全部不含字体代次 / `metricsRev` / 字体加载序号**：
    - `metrics` 键（`:485`）：`font + "|" + (letterSpacing || "") + "|" + v.key`（存 `metricCache`，`:486` 读、`:499` 写）；
    - `cumulative` 前缀宽键（`:506`）：`font + "|" + letterSpacing + "|" + v.key + "|" + text`（存 `widthCache`，`:507` 读、`:514` 写，底层调 `surface.measurePrefixWidths` `:511`）；
    - `cellFor` 字形图集槽键（`:525-526`）：`font + "|" + letterSpacing + "|" + v.key + "|" + fill + "|" + stroke... + "|" + ch + "|" + bucket + "|r" + boost`（存 `cells`，`:527` 读）。
  - **清除函数漏清两个 Map**：`reset()`（`:814-835`）只清 `lineQuadCache`（`:815`）、`cells`（`:824`）、`prepared`（`:825`）——**全文没有 `widthCache.clear()` 或 `metricCache.clear()` 调用**（grep `widthCache` 仅 `:450,507,514`，`metricCache` 仅 `:448,486,499`），`reset()` 的唯一业务调用点是图集溢出（`src/page/scene.js:434-439` `if (atlasOverflow) { atlas.reset(); ... }`），而即便溢出 reset 了也仍然不清 `widthCache`/`metricCache`！
  - **上游字体失效通知链在 wx/shim 下断掉**：`src/page/boot.js:1480-1494` 字体失效监听绑在 `document.fonts` 上，而 `compat/src/dom/shim.js:857-868` 的 `document.fonts` 是写死假壳（`status: 'loaded'` 恒真 → `readyAtBoot = true`，`fonts.ready.then(() => { if (!readyAtBoot) invalidateFonts(...) })` 永不执行；`addEventListener` 为空函数）；即便手动调用 `measure.invalidateFontMetrics(reason)`（`src/text/measure.js:1679-1683`），它也只清 `measure.js` 自己的 `cache`、`shapingCache`、`fontMetricsCache`、`probeClassStates`，**完全不触碰 `glyphs.js` 里的 `widthCache`/`metricCache`/`cells`**（`boot.js:1485-1486` 也只调 `clearCompatMeasureCache()` 和 `measure.invalidateFontMetrics`，无 `atlas` 缓存清理调用）。
- **受影响游戏与场景**：任何「字体族字符串先解析为回退字体、字体文件晚到就绪但样式 `font` 字符串不变」的场景——典型如 `fontFamily: '"MyGameFont", sans-serif'` 在字体文件加载前后计算出的 `font` shorthand 字符串**完全一样**（因为 `ctx.font` 里写的还是 `"16px MyGameFont, sans-serif"`，变的只是浏览器/平台内部该族名指向的真实字体文件已就位）：字体晚到后 `cumulative`（`widthCache`）与 `cellFor`（`cells`）与 `metricCache` 仍按旧 `font` 字符串键命中**回退字体时代的宽度、字体盒高与旧位图字形 cell**，导致已画字形仍是旧字体或新度量配旧位图造成字符重叠/间距异常/切字；另外若接入 `wx.loadFont` 后把族名换成返回的新 family（`font` 字符串变了），旧键条目不会错命中但**旧 `widthCache`/`metricCache` 条目永久滞留 Map 不释放**（`widthCache` 没有任何容量淘汰上限逻辑——`glyphs.js` 里 `metricCache`/`widthCache` 只增不清，长会话内存单调增长）。
- **严重度初判**：**P1**（字体切换/晚到场景度量与字形缓存陈旧，且 wx 字体加载接入后会立刻踩中）。
- **建议最小 Chrome 复现用例设计**：用一个本地字体文件（项目内带 `ttf`/`woff2`）配 `FontFace('LateFont', 'url(...woff2)')` 延迟加载：页面初始用未加载的 `font-family: LateFont, sans-serif`（或两个度量差异明显不同的字体文件 A/B 先后赋给同一个 `@font-face` family 名）渲染固定文本并记录首字盒宽/行高/截图；随后加载字体完成（此时 `font` 字符串保持不变）再强制重排重绘同一文本，对拍字体加载前后的宽度与截图变化在 IR/引擎中是否与 Chrome 同步变化（Chrome golden 记录字体 ready 后的真实宽度与行高，以及 ready 后文字截图）。同用例在 wx 模拟器用 `wx.loadFont` 真实加载字体后断言度量缓存已失效（不能只验 Web FontFace）。为了确定性，也可在测试中注入两个不同字形的自定义字体（如 A 数字宽、B 数字宽差 50%）确保差值远超 0.5px。
- **audit 策略**：
  1. IR 文本度量与字形缓存统一引入显式 **`fontEpoch`（全局字体代次）+ 每字体 `familyEpoch[family]`（字体族代次）** 作为缓存键一级前缀（`familyEpoch` 单调整数直接放进 TypedArray 哈希桶键或嵌套 Map 首层整数键，不拼字符串长 key）；
  2. `wx.loadFont` / Web FontFace 加载成功或切换字体文件时：递增对应 `familyEpoch`（及全局 `metricsRev`），使该字体的 advance 缓存、字体盒 ascent/descent 缓存、kerning 缓存、glyph 图集 cell 索引**一次性逻辑失效（换代 O(1) 旧代懒释放，或清对应 family 子表）**；
  3. 图集 `reset()` 清理时**同时清 `widthCache`/`metricCache`**（audit 自有图集实现保证无孤儿 Map），且字体换代后引用旧 `familyEpoch` 的 L1 文本槽触发一次局部文本重排/纹理重映射，不扩散到不含该字体的组件。
- **上游建议**：**建议修（P1 独立 PR）**：① `glyphs.js` 缓存键加入字体度量代次（可从 `measure.getMetricsRev` 或 atlas 接收的 `fontEpoch` getter 读取）或在 atlas 增加 `invalidateFontCaches()` 同时清 `cells`/`metricCache`/`widthCache`/`lineQuadCache`；② 把该清理接入字体失效统一入口（`boot.js` `invalidateFonts` 与 `measure.invalidateFontMetrics` 回调处，并处理 wx 非 DOM 字体加载显式通知）；③ 给 `widthCache`/`metricCache` 设容量上限淘汰防只增不减。附 Web FontFace 与 wx `loadFont` 双路径测试设计。

#### A6.2 `STYLE_KEYS` 84 键漏 `wordSpacing` 与 `fontStretch`（内核认识、JS 不传）

- **现象与证据【代码实证 + Node 计数】**：
  - `src/layout/rust-backend.js:70-91` 定义 `const STYLE_KEYS = [...]`（Node 脚本提取单引号字符串计数实测 **`STYLE_KEYS.length = 84`**，且 `includes('wordSpacing') === false`、`includes('fontStretch') === false`）；`styleFor(style)`（`:93-96`）只遍历 `STYLE_KEYS` 拷贝进 `out`，没列在里面的键**一律不写入传给内核的请求样式表**。
  - 具体漏项：`:77` 有 `'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing'`，唯独漏了排在 `letterSpacing` 旁边的 **`wordSpacing`**；`:78` 有 `'fontVariantNumeric'...`，`:77` 的 font 系键里也漏了 **`fontStretch`**。
  - **内核和兼容层本来都支持这两个键，纯粹卡在 JS 白名单**：
    - 兼容层 `LAYOUT_PROPS`（`compat/src/ui/tree.js:623-624`）明确把 `'fontStretch'`（`:623`）和 `'wordSpacing'`（`:624`）列为影响布局的属性（改它们会标 layout 脏）；`src/text/measure.js:251` 的 `METRIC_LONGHANDS` 也含 `"fontStretch"` 与 `"wordSpacing"`；
    - **Rust 内核直接读取 `wordSpacing` 与 `fontStretch`**：`layout-kernel/src/style.rs:287-288` 与 `layout-kernel/src/v2.rs:850-851` 的键分类表明确列出 `"wordSpacing"` 与 `"fontStretch"`（归 `MASK_FONT` 字体度量掩码），`layout-kernel/src/layout/compiled_style.rs:123` `WordSpacing => "wordSpacing"`、`:132` `FontStretch => "fontStretch"`（`:880` 解析 `fs_parse_spacing(style.get(Field::WordSpacing))`、`:221-222` 存 `word_spacing_bits` 等字段）——**内核具备接收和解析这两个字段的完整逻辑，但 JS `styleFor` 把它们过滤掉了，内核收到的是 `undefined` 永远走默认值 0 / normal**！
- **受影响游戏与场景**：
  - CSS `word-spacing`（词间距/中文分词字距微调）：因为 `LAYOUT_PROPS` 含 `wordSpacing` 标了 layout 脏触发布局请求，但 `styleFor` 没传 `wordSpacing` 给内核 → 内核布局盒宽按 **wordSpacing=0** 排版，若文本度量层 `measure.js` 用了 `wordSpacing` 量宽（`measure.js:211` 缓存键含 `meta.wordSpacing`），就出现**文本实际绘制宽度与内核分到的行宽不一致（提前换行或溢出）**。游戏 CSS 直接 grep `word-spacing` 在 `games/*/ui/*.css` 与 `src` 中未检出（0 匹配，已 grep 核对），因此业务触发面主要在含 word-spacing 的动态内联样式或通用兼容场景——诚实写明 0 直接 CSS 命中。
  - CSS `font-stretch`（压缩/宽体字形选择，如 `'condensed'`/`'expanded'`/`'75%'`/`'125%'`）：同样业务 CSS grep 0 直接 `font-stretch` 命中；`styleFor` 不传 `fontStretch` 导致内核按 normal 字体宽排版，而度量层若带 stretch 参数测宽则宽度错配。
- **严重度初判**：**P2（业务 CSS 直写 0 命中，但内核/测量能力因 JS 键表残缺而失效，修复极易）**——因为用户脚本动态 `el.style.wordSpacing = '2px'` 同样触发 layout（在 `LAYOUT_PROPS`）却不生效，机制上属真实功能缺陷，可评 **P2（动态样式写入时升 P1 感知）**。
- **建议最小 Chrome 复现用例设计**：两个并排 `<p>` 各含相同多单词文本（如 `'alpha beta gamma delta epsilon'` 固定宽度 180px 容器），一个设 `style="word-spacing:0px"`、另一个设 `style="word-spacing:12px"`，字体固定 20px；读取两者 `getBoundingClientRect().height`（折行后高度应因 12px word-spacing 显著增加，或行数增加）与各行 `Range` 宽度；再测运行时 `el.style.wordSpacing = '16px'` 动态改写前后 `height` 是否变化（验证「标了 layout 脏但内核没收到值」的断裂）。原版 Chrome golden 记录 height 数值（例如从 2 行变 3 行 height 翻倍），typo 现状预期两种 word-spacing 下内核 height 相同（若文本绘制行宽与内核行宽分离，会出现视觉溢出与盒高矛盾，一并截图比对）。
- **audit 策略**：IR 样式模型把 `wordSpacing` 与 `fontStretch` 作为**一等公民字段**纳入完整样式快照与文本布局输入（与 `letterSpacing` 同级），样式键集合用一张**由字段 schema 单一来源自动生成的映射表**（布局/文本/绘制共用同一份字段定义源，避免手写 84 键白名单漏项）；字体度量签名把 `wordSpacing`/`fontStretch` 纳入 advance/kerning 查询参数，保证内核/布局行宽与文本绘制宽度使用同一组间距参数。
- **上游建议**：**建议修（极小高价值 PR）**：`src/layout/rust-backend.js:77` 的 font 键列表补上 `'wordSpacing'` 与 `'fontStretch'`（Rust 已支持 `style.rs:287-288,compiled_style.rs:123,132`），补 `styleFor` 单测与 `word-spacing` pending 对拍用例；注意 Rust typed compiled style 若 `CompiledStyle` 键表也有固定数组映射需同步核对 `typed-compiled-style` 路径（`compiled_style.rs:123,132` 显示枚举已含此二字段，风险低，QA 跑逐字节/逐 bit 布局等价确认无副作用——补键只影响原本显式设置了 `wordSpacing`/`fontStretch` 的节点，其它页面应零差异）。

#### A6.3 wx `wx.loadFont` 全仓 0 调用、`@font-face` 跳过、`document.fonts` 假壳

- **现象与证据【代码实证】**（详细机制见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §7.1，此处汇总行号与缺陷后果）：
  - `grep -rn "loadFont" src/ compat/ tools/` 在 `c8b2f04` 为 **0 匹配**——`wx.loadFont` 从未被调用。
  - `compat/src/css/compile.js:466`：`return; // font-face, page, layer ... intentionally skipped` —— `@font-face` 规则在 CSS 编译期被直接丢弃，不进 `compiled.rules`、运行期也完全不解析其 `src` 字体文件地址。
  - `compat/src/dom/shim.js:857-868`：`document.fonts` 假对象 `status:'loaded'` 恒定、`ready: Promise.resolve([])`、`check: () => true`、`load: () => Promise.resolve([])`、`add/delete/clear/forEach/addEventListener/removeEventListener` 全空操作；`src/page/wx-globals.js:830` 预装壳 `doc.fonts` 只有 `{ ready: Promise.resolve() }`，shim 安装后替换为上述假壳。`src/page/boot.js:1480-1494` 依赖 `document.fonts` 的 `loadingdone`/`fonts.ready` 做字体失效与重放缓存，因假壳 `status` 恒 `'loaded'` 而 `readyAtBoot=true` 永远不会触发 `invalidateFonts`。
- **受影响游戏与场景**：凡 CSS 声明了 `@font-face` 或 JS 调用 `document.fonts.load(...)` 期望使用自定义字体的场景（游戏字体族名若只是系统字体别名则表现是回退系统字体，不报错但字形/字重与原版 Chrome 下载字体不同）；wx 真机上自定义字体 100% 不加载（`wx.loadFont` 官方接口存在而引擎从未调用），游戏若 `await document.fonts.load('700 20px MyFont')` 会立刻 resolve 空数组假装成功，随后 `ctx.font` 指定 `MyFont` 在 canvas 静默回退系统字体，字宽/品牌字形全部偏差。
- **严重度初判**：**P1（wx 自定义字体场景与 `@font-face` 依赖场景）**；若某款游戏纯系统字体则无感（M0 静态扫描 9 款游戏 CSS/JS 中 `@font-face` 声明统计可在 M0 直接完成，写报告时附实测命中游戏名单）。
- **建议最小 Chrome 复现用例设计**（在 Web Chrome 复现 `@font-face` 跳过与 `document.fonts` 假壳；wx 层用 `wx.loadFont` 模拟器+真机夹具验证）：
  - 用例页 `@font-face { font-family: "TestWebFont"; src: url("./fixture-font.woff2") format("woff2"); }`（fixture-font 使用一个宽体测试字体，与系统默认字体在同一字符串 `'Hello 123'` 上宽度差 >20%）；CSS `#t { font: 32px TestWebFont, sans-serif; }`，页面脚本 `document.fonts.load('32px TestWebFont').then(() => ...)` 记录 `loadedCount`（数组长度）与 `document.fonts.check('32px TestWebFont')` 前后值，待字体完成后读 `#t` 盒宽与文本截图。
  - 原版 Chrome golden：`loaded.length >= 1`、`check` 为 true、`#t` 宽度为 TestWebFont 真实宽度；Typora 现状：`@font-face` 被编译丢弃（`TestWebFont` 未注册到任何字体加载器）、`document.fonts.load` 立即返回 `[]`（length 0）、`check` 恒 true、实际用 sans-serif 画字（宽度不一致、截图字形不同）。
  - wx 平台补充验证：检查 `wx.loadFont` 被以代码包 `.ttf` 路径调用且返回非 null family，画布 `ctx.font` 使用该 family 后文本截图匹配子集字体字形（证据层级标 L3 模拟器与 L4 真机分开）。
- **audit 策略**：audit 自带**字体加载管理器**（不依赖 shim 假 `document.fonts`）：
  - 离线构建扫描输入 CSS 的 `@font-face` 规则（audit 自有构建期分析器直接读源 CSS，不去改 `typora-wt-audit/compile.js`）提取 `font-family`、`src` url 列表、`font-weight`、`font-style`、`font-stretch` 描述符与 unicode-range，编入 IR 字体描述表；
  - wx 端把字体文件离线子集化为 TTF 放分包，运行期通过 `wx.loadFont(代码包路径或本地路径)` 加载并记录返回的真实 `family` 名与状态机（`loading/loaded/error`），Web 端用原生 `FontFace` + 真实 `FontFaceSet`（或桥接自研但状态真实的 FontFaceSet）加载；
  - 向游戏暴露真实的桥接 `document.fonts` 对象：`load()` 返回真实加载的 FontFace 数组 Promise、`check()` 按真实已加载状态返回布尔值、`status` 动态反映 `'loading'|'loaded'`、触发 `loading`/`loadingdone`/`loadingerror` 事件；字体状态变化时递增对应 `familyEpoch` 并按 A6.1 精确失效度量与字形缓存。
- **上游建议**：**建议分两步上游推进**：① 小步先做「诚实 `document.fonts` 状态 + Web FontFace 桥」（Web 端加载真实字体、修 `fonts` 假壳使 `boot.js` `fonts.ready` 失效链真正工作）；② wx 端 `wx.loadFont` 接入单独专项 PR（涉及字体包路径/子集化/TTF 打包不压缩/字体度量缓存代次，需微信平台专项 QA 与真机亲验，不与 Web FontFace 混一个 PR）。`compile.js` 放行 `@font-face` 前需确认 `IGNORED`/`compile` 对 font-face 的编译数据格式并同步运行时字体注册表（建议先把 `fontFaceRules` 作为独立元数据数组编入 `compiled.json` 而不混进普通选择器规则表，避免级联匹配误把 font-face 当普通规则）。

#### A6.4 `fontVariantNumeric` 在 wx 因假 style 对象与 `'in'` 守卫完全无效

- **现象与证据【代码实证】**：
  - 原理代码：`src/text/measure.js:50-55` 注释说明 Chrome 上 `ctx` 无 `fontVariantNumeric` setter，靠写 **canvas 元素的 `style.fontVariantNumeric` 并重设 `ctx.font`** 生效；`applyVariantToCanvas`（`measure.js:73-81`）`:77` 写 `if ("fontVariantNumeric" in canvas.style) canvas.style.fontVariantNumeric = v.numeric;`，`src/text/measure-surface.js:18-25` `applyVariantToCanvasLocal` 在 `:22` 同样写 `if ('fontVariantNumeric' in canvas.style) canvas.style.fontVariantNumeric = v.numeric;`（catch 注释 `:24`「fake canvas style 可能是普通对象」）；ctx 侧 `:94` / `measure-surface.js:30` `if ('fontVariantNumeric' in ctx)` 同理。
  - wx 假 style 对象：`src/page/wx-globals.js:268-277` `wrapCanvas` 返回的普通 JS 包装对象 `:274` 写死 `style: { width: '', height: '', display: '' }`——是普通对象字面量！`'fontVariantNumeric' in canvas.style` 对这三个键的普通对象为 **`false`**（`'fontVariantNumeric' in` 不会因为它是合法 CSS 属性名就为 true）→ **赋值语句根本不执行**；即使写进这个普通 JS `style` 袋，宿主原生 canvas 的字体解析也不会读取它（`measure.js:79` 注释自己承认「shim 画布的 style 可能是普通对象属性袋，写了也无妨」）。而 `wx-globals.js:275` `getContext` 直接返回宿主原生 `ctx`，若宿主 ctx 上无 `fontVariantNumeric`/`fontKerning` 属性，`in ctx` 也为 false。
  - **缓存键却区分了 variant**：`variantOf(style)`（`measure.js:58-68`）把 `numeric`/`features`/`kerning` 拼进 `variant.key`（`:67`），进入度量缓存键（如 `glyphs.js:485,506,525` 都拼了 `v.key`）——结果 wx 上出现「不同 `fontVariantNumeric` 对应不同缓存条目，但所有条目缓存的都是同一个普通比例字体 `measureText` 宽度」的假区分（Web 浏览器上有效，wx 真机上失效；`tools/font-variant-check.mjs` 是浏览器原生 canvas 门，测不到 wx 失效）。
- **受影响游戏与场景**（已 grep 到真实游戏行号）：
  - `games/boxhead/ui/game.css:642` `font-variant-numeric: tabular-nums;`（boxhead 某 HUD 数字区域用 tabular-nums 保证数字等宽对齐）；
  - `games/random-dice/src/render/fx/floater.ts:68` `el.style.fontVariantNumeric = 'tabular-nums';`（random-dice 飘字/数值浮动效果显式设置 tabular-nums）；
  - 其它含数字 HUD 依赖 tabular 等宽对齐的场景（如计时器/圣水数值跳动若 CSS 开了 tabular-nums）在 wx 真机上数字位宽随 `1`（窄）/`8`（宽）变化而左右抖动、浮字错位。
- **严重度初判**：**P2（视觉对齐抖动，不崩不挡交互）**。
- **建议最小 Chrome 复现用例设计**（浏览器端先验证对照，wx 端需模拟器/真机跑同夹具对比）：用支持 `tnum` 的字体（如 Arial）测 `'1111'` 与 `'8888'` 在 `fontVariantNumeric: 'normal'` vs `'tabular-nums'` 下的 `canvas.measureText` 宽度与元素宽度：Chrome 桌面期望 normal 下 `1111 < 8888`，tabular 下 `宽('1111') === 宽('8888')`；wx 真机若 `measureText` 在无 CSS 下量不到 tnum，typo 现状即使设了 tabular 键两宽度仍不等（判定脚本必须在 **wx 画布 2d context** 上实测，不能在开发者工具浏览器控制台的原生 canvas 上测——`docs/WX-MINIGAME.md:202` 提醒探针 realm 差异）。判定用例用真实 `wx.createCanvas()` 的 2d ctx 测量并把宽度写日志/截图文本。
- **audit 策略**：见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §7.2C 的完整对策：① 离线字体度量表直接从 TTF `tnum` GPOS feature / 字形 advance 提取 tabular 宽度；② 定宽数字 HUD 槽（计时器、分数、圣水、弹药数）采用**固定字位格（fixed numeral cells）**布局——每个数字字符放在固定 `slotDigitW` 槽内按对齐方式放置，槽宽与间距恒定，**完全不依赖宿主 canvas 是否支持 `fontVariantNumeric`**；③ 非定宽普通文本若遇到宿主确实不支持 variant 的情况，如实记录残差而不是靠 `'in'` 写假 style 假装已生效（计数指标 `variantUnsupportedHits` 记录变体请求但平台未支持次数）。
- **上游建议**：**建议修（P2）但按平台分治**：在 `measure.js`/`measure-surface.js` 检测 `variant` 非 normal 时验证平台是否真正支持（自检一次 `'111'` vs `'888'` 宽度差是否变化作为 feature-detect 结果缓存，而不是只看 `'in'` 属性存在），不支持时走字位补偿宽度算法（把 tnum 期望 advance 设为 `max('0'..'9' 各 advance)` 用于布局 advance，绘制时按原字形 draw 居中字位）——这是软件层实现 tabular 对齐，不依赖 canvas CSS，Web/wx 通用；上游 PR 需附 `font-variant-check` 与 wx 专项验证（注意若改了 `measureText` 返回值口径要区分「布局 advance 补偿」与「原生 canvas 读数」，避免污染其它宽度消费者）。

---

### A7 · 场景收集、段缓存 FBO 与合成/布局签名的四组性能与像素缺陷 【静态审计待复现】

#### A7.1 `buildRun` boxShadow margin 正则抓 `rgba` 255，把段包围盒撑满全屏

- **现象与证据【代码实证 + 报告交叉印证】**：
  - `src/page/scene.js:4134-4136`（`buildRun` 内包围盒外扩 margin 计算）：
    ```js
    const shadow = String(item.style.boxShadow || "");
    const numbers = shadow.match(/-?\d+(?:\.\d+)?/g);
    if (numbers) for (const raw of numbers) margin = Math.max(margin, Math.abs(Number(raw)) + 8);
    ```
    正则 `/-?\d+(?:\.\d+)?/g` **抓取字符串里出现的所有数字字面量**，不区分它是水平偏移 `x`、垂直偏移 `y`、模糊半径 `blur`、扩散半径 `spread`，还是 **`rgba(r, g, b, a)` 颜色通道值（如 `255`）或 `inset` 阴影参数**；取所有数字绝对值最大者 `+ 8` 作为四边统一外扩 margin。后面 `:4138-4141`：
    `bx = Math.max(0, Math.floor(x0 - margin))`、`by = Math.max(0, Math.floor(y0 - margin))`、`bw = Math.min(viewport.width, Math.ceil(x1 + margin)) - bx`、`bh = Math.min(viewport.height, Math.ceil(y1 + margin)) - by`——一旦 `margin` 大到 ≥150–260px，四边包围盒被外扩后直接 clamp 成**全视口 `390×844` 区域**（`bx=0, by=0, bw=390, bh=844`）。
  - **游戏 CSS 里白色 inset 高光把 255 塞进去是常态**：`games/clash-royale/ui/game.css:442` `.card` 的 `box-shadow: 0 6px 16px rgba(0, 0, 0, .35), inset 0 1px 0 rgba(255, 255, 255, .08);` —— 第二个阴影层 `inset` 高光里的 `rgba(255, 255, 255, .08)` 三个通道值都是 **255**，被正则抓出 `255` → `margin = 255 + 8 = 263px`！同样 `:1014`（`rgba(255, 255, 255, .7)`）、`:1063`（`rgba(255, 255, 255, .06)`）、`:1148` 以及 `:509`（`rgba(244, 196, 77, .35)` → 抓 `244` → `margin = 252px`）都会把 margin 撑到 252–263px！哪怕这张卡片本身只有约 `100×150px`，外扩 252px 后 `x1+margin` 轻松超过 390 宽、`y1+margin` 超 844 高的部分被 clamp 成近全屏甚至全屏。
  - **报告交叉实证（为什么 `deck-head` 会拿到 390×844 区域）**：根仓 `.team/work/perf/draw-buildrun-collect-profile-d360c19.md` 报告（Q1.2 表）实测最大钉子户段 `HEADER.screen-head.deck-head` **内容尺寸只有 `354×168`**，但分配出的离屏纹理 `regionWH` 却是 **`390×844`（1.31MB）**，`regionPx` 报告值为 **`329,160`**（精确等于 `390 × 844 = 329,160` 全视口像素数！），单次 build 插桩耗时 **36.78ms（冷）/ 27.98ms（稳）**，冷切画两遍（该报告 Q1.1/TL;DR）——segment 内容仅 `354×168` 而 region 达满屏 `329,160` 像素，margin 外扩正则把颜色通道数字算进外扩值正是造成 bbox 膨胀至全屏的直接源码级机制【代码实证 + 报告数据吻合；具体 `deck-head` 段内哪一个 item 的 `boxShadow` 串贡献了最大数字，属于待 M0b 探针回读打印确认的子归因（标【未证实待验】具体贡献 item），正则机制本身与区域结果已闭环】。
- **受影响游戏与场景**：所有使用静态段缓存 `runCache`（段内 item 数 `segment.items.length >= 4` 才走段缓存，见 `scene.js` 分段循环 `segment.items.length < 4` 跳过逻辑）且段内含带 `box-shadow` 的元素的页面：
  - clash 卡组 `deck-head` 段（含 `.card` 或面板 inset 高光阴影时 margin 飙到 252–263px）→ 段纹理变全屏 `390×844`（DPR/RSCALE=2 时按 `PS` 放大像素 `780×1688` 离屏层！），每次 `clearRuns`（`redrawUi`、图片 onload、图集溢出等，见 Part B R-IMG-1 / `ARCHITECTURE-AND-VISION:195`）或段成员变化重烘时，要为一个小头部内容清全屏层、画 151 个 item、做全屏 MSAA resolve 与拷贝区域贴图；离屏段纹理显存/CPU 字节数 `bytes = bw * bh * 4`（`scene.js:4144`）按全屏算（390×844×4 ≈ 1.32MB/段，像素倍率层附件另算），快速消耗 `RUN_BUDGET`（`:4145`）提前触发预算 `clearRuns()` 再次全清——形成「margin 撑大 → 显存占用虚高 → 更容易撞 `RUN_BUDGET` 全清 → 又重画全屏段」的恶性循环【代码实证于 `:4144-4148` 预算清零逻辑】。
  - 其它含阴影卡片的游戏（boxhead、brick-breaker、sheep-sheep 等带 `rgba(255` 阴影 CSS 的页面）同机制受影响。
- **严重度初判**：**P1**（段离屏纹理与重烘面积放大一个数量级，切屏 `buildRun` 36.8ms 与冷/稳卡组 `paintMs` 高位的直接贡献者之一）。
- **建议最小 Chrome 复现用例设计**（确定性像素门 + 插桩结构计数双验证）：
  - 夹具页面 390×844，放一个位于页面左上角的 `200×60px` 小 header 容器，内含 6 个文字 chip（保证静态段 item 数 ≥4 进入段缓存），header 自身或子项设 `box-shadow: 0 4px 12px rgba(0,0,0,0.3), inset 0 1px 0 rgba(255,255,255,0.08);`，页面其余部分放纯色/不同颜色背景（如底部 `rgb(40,120,80)` 色块或复杂渐变条纹便于一眼发现层贴回错误）；固定文字与动画静止后截图。
  - **双断言**：① 正确性门：开启段缓存（默认开）与 `__typoraNoLayer = true`（直绘无段缓存对照）截图必须逐像素一致（`irVsOld` 思路——当前若 margin 撑全屏但 `captureLayer` 截取正确不越界，像素可能碰巧相等，所以单靠像素对拍抓不到面积浪费！必须加 ②）；② **结构/资源计数门**：读取 `lastFrame.diagBuildRunMs` 不够，必须读取内部 `__typoraBuildRunProbe` 或段 entry `region`（`buildRun` 返回的 `entry.region = [bx,by,bw,bh]`，`scene.js:4175`）——通过页面暴露的 scene debug 钩子或测试专用 getter 断言段 `entry.region` 的宽高与真实内容外扩框相近（如 `bw ≤ 220`、`bh ≤ 90`，远小于视口 390×844，且 `region` 面积不超过合理上限如内容 bbox 的 2 倍）；原版 Chrome 无此内部 API，结构计数作为**内部单元/原型断言**，对 Chrome 像素断言保证收敛后像素一致（不拿内部 region 数值去对 Chrome golden）。同时跑真页切屏 `buildRunMs` A/B 量化修复后峰值收益。
- **audit 侧规避/修正策略**：
  - audit IR 不把「含阴影组件的大段 UI」烘成全视口段纹理（保留态实例直接绘制阴影实例本身），从架构上绕开 `runCache` 段包围盒问题；若局部组件确需离屏缓存（如 backdrop 玻璃底纹预烘）：
    1. **CSS `box-shadow` 解析用已有的规范解析器/正则分层匹配**：先按阴影层括号配对拆分每个阴影层（顶层逗号分割，不在 `rgba(...)`/`rgb(...)`/`calc(...)` 括号内拆逗号），对单层阴影单独用 token 扫描跳过颜色函数整体（把 `rgba(...)`/`rgb(...)`/`hsl(...)`/`oklch(...)` 等颜色函数整体匹配成 `<color>` token 或先剥离颜色函数再抽数值 token），只解析阴影几何参数 `offsetX, offsetY, blurRadius, spreadRadius`；外扩 margin 按 **`spreadRadius + blurSigma * 3`（或 CSS blur 标准差保守 `blurRadius + spread`）+ 少量抗锯齿余量（如 4px）** 计算，**负 spread 收缩取下界**、多层阴影取各层包络最大值；`inset` 阴影不向外扩盒外（或按规范只向内，对段外包围盒外扩贡献为 0）；颜色 alpha 越大不需要更大 blur 外扩（外扩与 alpha 无关），绝不把颜色通道 `r/g/b/a` 数值当像素长度！
    2. 离屏目标尺寸按内容实际 bbox + 正确几何外扩后 clamp 到内容所需范围并向上取桶（桶粒度 32px），带严格显存预算审计（记录每次离屏分配面积与实测内容面积比，比值 >2 报警）。
- **是否建议后续独立上游修复**：**强烈建议优先修（P1 小切口、代码改动极小）**：在 `scene.js:4134-4136` 把全串数字正则换成「剥离/跳过颜色函数与 `inset` 关键字后按 shadow 层解析 x/y/blur/spread」的纯函数 `boxShadowOuterMargin(boxShadowStr)`（抽到可单测的纯函数，`test/box-shadow-color-function.test.mjs` 已有同类测试文件可参考扩展），配含 `inset ... rgba(255,255,255,.08)` 与 `rgba(244,196,77,.35)` 的单元测试断言 `margin < 50`（例如 blur 12 → margin ~24），再跑干净窗单变量 A/B 实测四块切屏 `paintMs`/`buildRunMs`/`frameMs` 改善与像素对拍（`layer-check`、`page-diff` 两尺寸、`irVsOld` 停稳 `delta>4` 验证阴影边缘不被裁切）。**这是 Part A 中最值得优先上游修的性能项之一**（预期直接缩小 `deck-head` 151 item 段的全屏重烘面积）。

#### A7.2 `buildRun` 不传 `reuse` 且走全视口 MSAA 图层（`beginLayer` 本身无 `reuse` 参数）

- **现象与证据【代码实证】**：
  - `src/page/scene.js:4153-4159`（`buildRun` 内）：
    - `:4153` `renderer.beginLayer(0);`
    - `:4155` 循环 `drawItem(item)` 画段内全部 item；
    - `:4157` `renderer.captureLayer([bx, by, bw, bh]);`（只传 1 个参数 `region`，**没传第 2 个参数 `reuse`**）；
    - `:4159` `renderer.endLayer();`
  - `src/gl/renderer.js` 对应实现：
    - `beginLayer` 定义在 `:4173` `const beginLayer = (slot = 0) => {`——签名里**根本没有 `reuse` 参数**（只有 `slot`）；`:4180` `layerTarget = layerPools[slot] || (layerPools[slot] = makeGroupTarget());`（默认尺寸 `makeGroupTarget(targetW = PW, targetH = PH)` 全视口），`:4181-4188` 绑定全尺寸 FBO、`gl.viewport(0, 0, PW, PH)`（`:4182`）、关闭 scissor/stencil 后 **`gl.clear(COLOR_BUFFER_BIT | STENCIL_BUFFER_BIT)` 清整块全视口 `PW×PH`**（`:4188`）。`makeGroupTarget`（`:3539-3566`）在 WebGL2 且 MSAA 开启时分配全视口 `msaaSamples` 颜色 renderbuffer + `DEPTH24_STENCIL8` 深度模板 MSAA renderbuffer + 同尺寸 resolve texture + 两个 FBO（`:3554-3566`）。
    - `captureLayer`（`:4304` `const captureLayer = (region, reuse) => {`）：`:4316` `let texture = reuse || null;`、`:4318` `if (!texture || texture.__w !== Math.round(w * PS) || texture.__h !== Math.round(h * PS))` → 因为 `buildRun` 传进来的 `reuse` 恒为 `undefined`，`:4318` 条件恒为 true → 每次 buildRun 都走 `:4319` `if (texture) gl.deleteTexture(texture)`（texture 此时为 null 不执行）→ **`:4320` `texture = gl.createTexture()` + `:4323` `gl.texImage2D(...)` 新分配一张 RGBA 纹理对象**，并复写 `texture.__w/__h`（`:4329-4330`），不能复用被替换掉的旧段纹理对象容量。
    - resolve 阶段：`captureLayer` 在 `:4338` 调 `resolveGroupTarget(layerTarget)`（`:3578-3586` 按目标全宽 `tw = target._tw || PW`、全高 `th = target._th || PH` 做 `blitFramebuffer(0, 0, tw, th, ...)` 全视口 MSAA resolve），而调用方只需要 `[bx,by,bw,bh]` 那一小块区域；`endLayer`（`:4286`）靠 B5c 的 `resolvedSerials` 去重跳过无新写的二次 resolve（这是已修的 B5c 红利，如实说明 `endLayer` 不重复 resolve）。
    - 渲染器另有区域尺寸池 `beginRunLayer`（`:4212`，按 32px 桶分配小尺寸 `allocW×allocH` 池并 LRU 淘汰最多 8 桶），但普通 `buildRun` **没有用它**（只 `scene.js:4224` `buildOffsetRun` 用了 `beginRunLayer`）。
- **受影响游戏与场景与代价边界（诚实拆分机制与耗时实测，不夸大）**：
  - 每次段重烘（`buildRun`）都新建一张目标纹理并 `texImage2D` 分配显存、旧段纹理稍后由 `dropRun`/`clearRuns`（`scene.js:206-237`）`renderer.deleteTexture` 删除——同尺寸段纹理不原地复用，造成 GL 纹理对象频繁创建/删除抖动（无池化复用纹理句柄）。
  - 图层离屏缓冲是**全视口 `PW×PH`**，每次先清整块全视口颜色+模板、画完做全视口 MSAA resolve blit（即便 capture 只拷 `[bx,by,bw,bh]` 小区域），段内 item 外扩阴影等又画进全视口 FBO。
  - **必须如实标注的 profile 事实**：根仓 `.team/work/perf/draw-buildrun-collect-profile-d360c19.md`（TL;DR 第 2 条）零/低插桩实测显示 **`buildRun` 耗时 99% 以上在 `drawItems`（把段画进离屏层的光栅绘制）**，`begin ≈ 0ms`（池命中后）、`capture` 仅 **0.05–0.15ms（<0.5%）**、`end ≈ 0–0.03ms`（B5c 之后 end resolve 去重生效）。所以**不要错误宣称「FBO/纹理创建或 capture 拷贝是 buildRun 时间大头」**——`beginLayer` 全屏 clear 与全屏 MSAA resolve 的**GPU 带宽/填充率消耗**在 CPU `drawMs` 计时里未必完整体现（异步 GPU 工作体现在 `gpuMs` 或后续帧阻塞），而 `buildRunMs` CPU 时间大头是 `drawItems` 光栅 CPU 提交，它的面积和 item 数又被 A7.1 的全屏 bbox 膨胀放大。A7.2 本身主要是**资源分配效率/纹理句柄不复用与全视口附件绑定**问题。
- **严重度初判**：**P2**（纹理对象每次新建与全屏层绑定/resolve 带宽开销；在 A7.1 margin 撑大叠加下共同放大重烘代价，CPU 单段 `capture` 时间本身小）。
- **建议最小 Chrome 复现用例设计**：包装 `gl.createTexture`/`gl.deleteTexture`/`gl.texImage2D` 与 `gl.blitFramebuffer` 计数（非计时功能探针）：固定页面稳定后交替触发两次同一段重烘（例如改变段内一个不引起 bbox 变化的文本颜色再改回、或使用显式 `redrawUi` 触发同尺寸段重建），统计两次同尺寸段重烘之间 `createTexture` 调用次数是否等于段数（若 `reuse` 未传则每次新建 N 个 texture 而非复用旧句柄）、`bindTexture`/`texImage2D` 全量分配次数、`blitFramebuffer` 的源矩形宽高是否等于全视口 `PW×PH` 而非段 `bw×bh`。Chrome 原版无 `runCache` 段纹理概念，因此这是**引擎内部结构测试（不对 Chrome 比内部计数）**，像素正确性对照用 `layer-check`（段纹理与直接绘制逐像素门）与停稳截图像素 0 差。
- **audit 策略**：IR 主路径直接以保留态实例画主屏（不靠 `buildRun` 段纹理）；若预烘静态 backdrop 或组件静态底需要离屏纹理：① 离屏 target 尺寸严格按目标内容矩形（如 A7.1 修正后的 bbox）分配或按桶池化；② 建立**纹理对象池**（按尺寸桶维护空闲 `WebGLTexture` 列表，段销毁时回收进池而不是立刻 `deleteTexture`，重烘同尺寸时从池里弹出复用 `texSubImage2D`/FBO attachment 重画），或直接把目标 FBO 的内容区域像素用一次小矩形 blit 拷贝到池化纹理；③ 不做全屏 MSAA 离屏层（小尺寸局部预烘用单采样 target + 预乘纹理采样，需要抗锯齿的矢量边在实例绘制时已经抗锯齿或适度 super-sample 局部区域）。所有池化对象计入显存账本并在换代/`stop` 时全量释放。
- **上游建议**：**建议修（P2 小 PR，排在 A7.1 margin 修复之后单独做）**：让 `captureLayer(region, reuse)` 在 `buildRun` 调用点传入该段被替换前的旧纹理句柄（`buildRun` 需要拿到同 key 的旧 entry.texture，或在 `scene.js` 重建段时复用旧 entry 的 `texture` 字段，尺寸不符时 `captureLayer` 现有的 `:4318-4331` 已会自动 delete 旧纹理并重建新尺寸——代码逻辑现成只缺传参！）；同时评估普通 `buildRun` 对 bbox 显著小于视口的段走尺寸桶化的局部层（类似 `beginRunLayer` 但注意 `_layerShift` 负偏移 viewport 坐标映射对普通静态段裁剪语义的影响，先读透 `renderer.js:4193-4265` 与测试覆盖再改）。预期以**减少纹理创建抖动与离屏显存驻留**为验收指标（GL 包装器计数 `createTexture` 次数、`bytes` 分配量与像素 `delta` 零回归），不要虚报它单独砍多少 CPU `frameMs`（因 profile 已证 capture 只占 <0.5% CPU 时间）。

#### A7.3 `pushLevel` 未开 `layerMode` / 未调 `applyBlend()`，组内 alpha 被算成 `srcA²`

- **现象与证据【代码实证】**：
  - `src/gl/renderer.js:2293-2307` 注释与混合函数设置逻辑写得非常清楚：
    - 注释（`:2293-2295`）：「图层模式下颜色按预乘累积、alpha 必须用独立因子 `(ONE, 1-srcA)`。很多绘制分支会中途重设 blendFunc（阴影、组合成、裁剪），所以统一走这个 setter，否则图层的 alpha 会被再乘一次 srcA（**`.72` 变成 `.52`**，贴回后整片偏亮）。」——数学核对：`0.72 × 0.72 = 0.5184 ≈ 0.52`，正是 `SRC_ALPHA` 同时乘到 RGB 和 alpha 上（普通非预乘混合 `gl.blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)` 对 alpha 通道的默认因子也是 `(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`，故新 alpha = `srcA * srcA + dstA * (1 - srcA)`）！
    - `let layerMode = false;`（`:2296`）；`applyBlend`（`:2297-2308`）只在 **`if (layerMode || (directPresent && globalThis.__typoraDisableDirectPremultBlend !== true))`**（`:2303`）时设 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`（alpha 因子 `ONE, 1-srcA` 正确累加真实覆盖率），否则设普通 `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`（`:2306`，alpha 被乘成 `srcA²`）。
  - `pushLevel`（`renderer.js:3763-3782`）：把 `groups` 深度对应的 `makeGroupTarget()` 绑定为当前 FBO（`:3765-3766`）、清 `(0,0,0,0)`（`:3768-3770`）、计算相对 opacity `level.alpha`（`:3773-3778`）、push 进栈并 **`drawTarget = target`（`:3781`）**——**整个函数没有任何 `layerMode = true` 或 `applyBlend()` 调用**！（对比 `beginLayer` `:4195-4196` 有 `layerMode = true; applyBlend();`，`beginRunLayer` `:4263-4264` 也有！）
  - 组弹栈合成 `popLevel`（`:3812-3819`）：非 mask 组调 `compositeGroup(level.target.texture, level.alpha)`，而 `compositeGroup` 在 `:3657` 用的是 **`gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)`（按预乘 alpha 纹理一次性乘 `level.alpha` 贴回目标）**。也就是说：组 FBO 里像素**本应累积为预乘 RGB + 真实 alpha**（供 `compositeGroup` 以 `(ONE, 1-srcA)` 贴回），但 `pushLevel` 没开 `layerMode`，组内直接子项绘制时如果没人中途调 `applyBlend`，alpha 就按 `srcA²` 累积（颜色 RGB 按 `SRC_ALPHA` 乘了一次、alpha 却乘了两次 `srcA`，RGBA 预乘比例失真）；即使组内某个分支自己调了 `applyBlend`，由于 `layerMode` 仍为 false（在非 `beginLayer`、非 `directPresent` 时），调 `applyBlend()` 也只会设回 `srcA²` 的普通混合！
- **受影响游戏与场景**：`syncChain`（`renderer.js:3820-3825`）按场景 `groupChain`（`scene.js:862` 等把 `ownOpacity < 1` 的节点压入 `{ kind: 'opacity', ... }` 组链）开 opacity 组：
  - 在 `beginLayer`（静态段内）或 `directPresent`（直绘模式）下，`layerMode`/`directPresent` 让 `applyBlend` 条件为 true，掩盖了 `pushLevel` 的漏设置（所以静态段测试与直绘 sheep/fruit 不容易暴露）；
  - **在非 `directPresent`（普通 Web 合成模式 `directPresent=false`）且不在 `beginLayer` 内的动态/live 绘制路径**（`layerMode` 在 `endLayer` `:4271` 被重置为 false 后，直接对 `liveItem` 调 `drawItem`——`scene.js` 分段循环 `if (segment.liveItem) { drawItem(segment.liveItem); continue; }` 就是直接画动态项，若动态项自身带 `opacity < 1` 或子树有 `opacity < 1` 组链就会触发 `syncChain` → `pushLevel`）：例如定时器/圣水条动画容器 `opacity` 过渡（或皇战 `.crt` 扫描线壳 `opacity 0.25` 独立 live 层等），组内半透明子元素画进组 FBO 时 alpha 被算成 `srcA²`，贴回主缓冲后透明度偏低/边缘与背景叠色错误（半透明背景叠出双重暗化或色偏）。
- **严重度初判**：**P1（非直绘非段内独立 opacity 组的透明度/颜色失真）**——需 Chrome 动态像素复现确认具体触发页面占比。
- **建议最小 Chrome 复现用例设计**：必须构造「**不走 beginLayer 静态段**」的独立 opacity 组：`directPresent` 默认在 Web 页面为 false（用默认 Web 构建页确认 `directPresent` 为 false、不注入 `__typora` 直绘开关）；放一个动态项（例如带动画或频繁 `textContent` 变化的容器，或 `backdrop-filter`/canvas 相邻强制切成 `liveItem` 的兄弟使其处于 live 分支——确保段长 `<4` 使 `layerAllowed` 下 `segment.items.length < 4` 不建段直接 `drawItem`！这是最简单的触发方法：**让容器子项总数 <4 个 item，这样不进入 `buildRun` 段缓存，直接逐 item `drawItem`，`layerMode` 保持 false**！）在白色/纯色已知背景 `#204060` 上放一个 `opacity: 0.5` 的 wrapper，里面放一个 `background: rgba(255, 0, 0, 0.8)`（或直接不透明红块 alpha 1 对照与 alpha 0.8 两组）的 100×100 方块。用 CDP 截图读方块中心像素 RGB 与原版 Chrome 同像素对比：
  - Chrome 合成期望：alpha 1 子块在 opacity 0.5 下为 `(255*0.5 + 32*0.5, 0+64*0.5, 64*0.5)` ≈ `(144, 32, 32)`；alpha 0.8 子块先在自己组内与透明底按预乘累积后相对透明度仍正确反映 `0.8`（不会把 alpha 降成 `0.64` 再乘 0.5 使红色变淡发灰）；
  - typo 现状在 `layerMode=false` 下若组内子块 alpha=0.8：组纹理 alpha 变成 `0.8² = 0.64`（RGB 通道按 0.8 加权红 255，预乘比例被破），贴回后与 Chrome 产生显著红/背景混合色偏差（像素 delta 远超 4）。
- **audit 策略**：IR 合成器的**每个离屏目标类型在绑定 FBO 切换的瞬间就绑定对应的预乘混合状态**（`targetIsPremultiplied = true` → 强制设置并校验 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`），不允许用一个全局可漂移的 `layerMode` 布尔位决定 alpha 公式；混合状态由当前绑定目标对象元数据驱动（`bindTarget(target)` 函数内同时设置 framebuffer、viewport 和 blend 模式，局部不可绕过），每个绘制分支禁止裸调 `blendFunc`（统一走 `setBlendMode(mode)` 并把 alpha 因子与当前目标 premultiplied 属性绑定）。静态组/opacity 组弹栈合成明确知道组纹理是预乘纹理，统一 `blendFunc(ONE, ONE_MINUS_SRC_ALPHA)` 乘组透明度。
- **上游建议**：**建议修（P1 独立小 PR，渲染线重点）**：在 `pushLevel`（`renderer.js:3781` 附近）设置 `drawTarget = target` 前/后补 `layerMode = true; applyBlend();`；并在 `popLevel`（`:3815` `drawTarget = ...` 后）与所有直接切换 `drawTarget` 的位置**统一恢复 `layerMode` 为「当前目标是否为图层/组离屏预乘目标」的正确布尔值并调 `applyBlend()`**（特别检查 `popLevel` 弹回 `baseTarget` 后：若弹回主目标 `mainTarget` 且非 directPresent，应把 `layerMode` 置回 `false` 并 `applyBlend()`，不能弹栈后还留着 `layerMode=true` 污染主屏普通混合！`beginLayer`/`endLayer`/`beginRunLayer`/`compositeMask`/`compositeGroup` 切换 FBO 的每个点都要审计 `layerMode` 对称性——这很可能是 `pushLevel` 原作者只在 FBO 局部设状态却漏了在 push/pop 对称维护 `layerMode` 的原因）。修复后用上面的 pending `opacity-group-alpha-srca` 夹具（多嵌套组、组内外 alpha=0.5/0.8 混合）+ 现有 `renderer-layer-groups.test.mjs`、`#65`/`#128` 类 opacity 叠层用例、`layer-check` 全量像素对拍验证（先在 pending 复现红再修复转绿）。

#### A7.4 `styleSignature` 与布局样式键包含 `opacity` / `zIndex`（内核明确 `changed_mask=0` 忽略的字段）造成空转

- **现象与证据【代码实证】**：
  - **JS 布局样式序列化白名单含纯绘制键**：`src/layout/rust-backend.js:71` `STYLE_KEYS` 第一行就包含 `'opacity'`（还有 `'visibility'`）与 `'zIndex'`；`styleFor`（`:93-96`）把它们拷进发给内核的 `style` 对象（`zIndex` 若在样式里非 `''` 非 null 就会写入 `out.zIndex`）。
  - **JS `styleSignature` 对所有键拼签名**：`src/layout/wasm-kernel.js:1356` `styleSignature(style, detail, scope)`（`createWasmKernel` 内部闭包函数名/导出见 `:1356` `export function styleSignature` 顶层函数，布局内部经封装调用；其中 `styleSignatureBaseline` `:705-733` 在 `:711` `Object.keys(source).filter(key => source[key] !== undefined).sort()`、`:719-729` 把每一对 `[key, encodedValue]` 收集进 `pairs` 后 `JSON.stringify(pairs)` 生成签名串并缓存进 `STYLE_SIGNATURE_CACHE` WeakMap（`:702`））；快路径 `styleSignatureNew`（`:1051` 起）与 `styleSignatureExistingFast`（`:1287` 起）按相同样式键值集合计算签名——**只要 `source` 里有 `opacity` 或 `zIndex`，它们的值就参与布局 `styleSig`**，值一变签名就变，delta diff 判为样式变化节点并发送样式更新/upsert 到内核。
  - **Rust 内核自己明确定义这三个键「不影响布局盒、内核忽略」**：`layout-kernel/src/style.rs:305-306`（键 → `changed_mask` 位映射函数 `key_mask`）注释原文：**`// 仅绘制层字段：不影响布局盒，变化时 changed_mask=0（内核忽略）。`**，紧接代码 **`"opacity" | "visibility" | "zIndex" => 0,`**；`layout-kernel/src/v2.rs:869` 同一映射表同样把 `"opacity" | "visibility" | "zIndex"` 映射为 `0`！
  - **上游标脏层也把 `zIndex` 当布局属性**：`compat/src/ui/tree.js:616` `LEGACY_LAYOUT_PROPS` 含 `'zIndex'`，进而 `LAYOUT_PROPS`（`:621`）/`ACTIVE_LAYOUT_PROPS`（`:646`）含 `zIndex`，`LAYOUT_CLASSES`（`:2300`）因含 `zIndex` 的规则把 `is-selected` 等类名纳入 layout 类表（即 A3.2 的 `z-index` 链）。
- **空转机理（把整条链路串起来看，每一环都有行号）**：以 clash 手牌切换 `is-selected`（`main.ts:506,516` `classList.toggle` → CSS `.hand .card.is-selected` 改 `z-index: 5`（`game.css:1437`））为例：
  1. `zIndex` 在 `LEGACY_LAYOUT_PROPS`（`tree.js:616`）且 `is-selected` 进了 `LAYOUT_CLASSES`（`:2301`）→ `classList.toggle` 标 `markDirty('layout')`（`:878`）→ 触发一次真实布局 pass（级联查询 `layoutStyleOf`、`buildRequest` 构造、opsPrep 比对）；
  2. 在布局请求 `styleFor` 与 `styleSignature` 中，`zIndex`/`opacity` 参与 style map/签名构造 → 节点 `styleSig` 变化被计为 upsert/style 变更发给内核（携带 `opacity`/`zIndex` 字段的 style 编码字节）；
  3. **到了 Rust 内核 `key_mask("zIndex")` 返回 `0`**（`style.rs:306, v2.rs:869`）——内核判定这个键的变化 `changed_mask = 0`、**不影响布局盒、内核直接忽略**！
  结果：前端 JS 级联、序列化、签名拼接、wire op 编码与内核 op 解码全部跑了一遍，**只为得到一次 `changed_mask = 0` 的几何无变化**。同理 `opacity` 纯淡入淡出变化若节点因其它原因进入 upsert 或被误标 layout，也会白白改 `styleSig` 触发上述序列化与传递（注意：`opacity` 本身不在 `tree.js` `LAYOUT_PROPS` 中所以纯 `style.opacity` 写入不会单独标 layout 脏——这一点如实写，避免夸大为「opacity 每帧必重排」；`opacity` 的问题是参与 `styleSignature` 使合并进布局请求时多触发样式 upsert，而 **`zIndex` 则双重触发「额外标 layout 脏 + 参与 styleSignature」**，空转最严重的是 `zIndex`）。
- **受影响游戏与场景**：clash 手牌 `is-selected`（`z-index:5` 切换，`game.css:1434-1438`）、手牌 hover `z-index:4`（`game.css:1433` `.hand .card:hover, .hand .card:focus-visible { ... z-index: 4; }`——**鼠标在卡组/手牌上每移动经过一个卡片就会切换 hover 的 `z-index`，触发 layout 标脏和样式签名 diff，最后内核 `changed_mask=0`**！hover 在桌面频繁移动时这是持续性的布局空转源）、任何切 `z-index` 做层叠的菜单/卡牌/浮层。`opacity`/`visibility` 参与 `styleFor` 与签名编码增加编码键数与字节数（`visibility` 在 `style.rs:306` 同样 `changed_mask=0`，但注意 `visibility` 是否在布局中用于跳过盒显示？按 `style.rs` 注释与 `key_mask` 代码它在内核该表中归 0；上游改 `visibility` 前须单独验证隐藏元素占位语义——**`visibility:hidden` 占位保留、`display:none` 才不占位**，所以 `visibility` 在 `LAYOUT_PROPS` 里本来就没列（检查 `LAYOUT_PROPS` `tree.js:620-642` 无 `visibility`），`styleFor` 传 `visibility` 只是多传字段，不要顺手删 `visibility` 以免隐藏后内核意外忽略别的联动——上游聚焦 `zIndex` 与 `opacity` 布局签名过滤，稳妥第一）。
- **严重度初判**：**P2（`zIndex` 链含 hover 高频触发时叠加为可观 layout 空转；单项 `styleSignature` 字段开销 P2）**。
- **建议最小 Chrome 复现用例设计**：页面两个同级卡片 `.a`、`.b`（`position:relative`），鼠标在两张卡之间反复 `mouse.move` 20 次（或直接 `b.style.zIndex = String(i%2+1)` 循环改 zIndex），统计：① 原版 Chrome 通过 CDP tracing `devtools.timeline` 记录 Layout 事件次数（期望纯 `z-index` 改变引起 0 次 Layout，只触发 Paint/Composite 或 stacking 更新，盒 rect 全部不变）；② Typora 页面内记录 `app.stats.layouts` 增量、`lastFrame.layoutMs > 0` 的帧数（期望修后与 Chrome 一致接近 0 layout 帧；现状 `zIndex` 标 layout 导致 `layouts` 显著增长但盒 `layout` 不变——典型「layout 计数 >0 而所有盒 rect 零变化」空转铁证）。夹具同时断言改 `z-index` 后重叠卡片的**视觉覆盖顺序（上层像素颜色）确实切换正确**（防把 z-index 从 paint 也误删了）。
- **audit 策略**：
  - IR 布局样式与绘制样式**彻底分表**：布局求解器输入快照只包含影响几何的字段（对齐内核 `key_mask` 非零集合，去除 `zIndex`/`opacity` 等 paint-only 键）；`zIndex` 只存在于绘制/堆叠槽（决定实例绘制顺序键或渲染队列排序，更新 `zIndex` 只做实例列表局部重排或批次 order 键更新，**0 次 `kernel_step`、0 次级联访问**）；`opacity` 只作为实例绘制属性槽值（L1 颜色/透明度补丁直接改实例 `opacity` 字段，不碰布局签名、不碰级联）。
  - 样式变更检测对布局键与 paint 键分开做位掩码脏标记（`layoutDirtyMask` 与 `paintDirtyMask`），只有 `layoutDirtyMask !== 0` 才进入布局求解，且求解范围只限受影响的布局 scope。
- **上游建议**：**建议修（P2/P1 高性价比小 PR，与 A3.2 的 `LAYOUT_CLASSES` 修复协同但独立成 commit）**：
  1. `style.rs`/`v2.rs` 的 `key_mask` 注释已经证明 `zIndex` `changed_mask=0`——据此把 `'zIndex'` 从 `tree.js:616` `LEGACY_LAYOUT_PROPS` 移除（改由样式变化分类标 `paint` 脏，z-index 堆叠视觉由 paint/scene 排序更新），用 Chrome `Layout` 计数 pending 用例验证 `z-index` 切换 0 layout 且像素遮挡顺序正确；
  2. `styleFor`/`styleSignature` 的布局签名键集过滤掉纯绘制键（至少过滤 `opacity` 与 `zIndex`，由布局样式专用键白名单生成而非直接用全部 84 键——注意若 `styleFor` 输出还要供其它消费者复用，保持 `styleFor` 输出对象不变而**只让布局 `styleSignature` 跳过 paint-only 键**，避免改动 wire payload 引起协议字节变化！这一点非常重要：B18 协议对 wire 字节等价极敏感，上游改 `styleFor` 会改 wire bytes；只改 JS 端用于「是否需要发 SetStyle / upsert 判断」的 `styleSignature` 键过滤（或确认内核忽略该键差异不改变 `reflow`/`cacheHits` 等硬统计后再动 wire）——若过滤 `styleSignature` 键会导致本应发的 SetStyle 被跳过从而使 wire 字节不同但内核结果相同，则必须先评估对 `v2` 协议 frame 内 stats 硬计数（如 `cacheHits`/`reflow`）的影响，所以上游实施须先做 Node `layout-replay`/`v2-template-stats` 等价核对，本文把「保持 wire 不变只减少上游触发」作为安全路径）。本轮为静态审计，上游实施细节以 Chrome/wire 对拍实验为准。

---

### A8 · Rust `TemplateCache` 死接线连带 `DeckOps8` 纯文本快路径恒不触发（且死探测排在字段比对之后） 【静态审计待复现】

- **现象与证据【代码实证】（每条均在 `c8b2f04` grep 与逐行阅读闭环）**：
  1. **生产 `boot.js` 中控制器变量永远为 `null`**：
     - `src/page/boot.js:1456` 只有声明 `let v2TemplateWarmController = null;`；全 `boot.js` grep `v2TemplateWarmController` 只出现在 **4 处**：`:1456` 声明置 `null`、`:2173` `v2TemplateWarmController?.cancelPendingTemplateWarm?.("resize")`（可选链空调用）、`:2390` `if (v2TemplateWarmController && typeof v2TemplateWarmController.dispose === "function") v2TemplateWarmController.dispose("boot-stop")`（`if` 永假不执行）——**没有任何一处执行 `v2TemplateWarmController = createV2TemplateWarmController(...)` 赋值**！
     - 同处 `:1454-1455` `let replayPendingTemplateWarmHook = null; let cancelPendingTemplateWarmHook = null;` 也**从未被赋为非 null 函数**——全 `boot.js` grep 这两个名字只有 `:1454,1455` 初始 null、`:1467`（`cancelPendingTemplateWarm` 回调里 `if (typeof cancelPendingTemplateWarmHook === "function") return ...; return undefined`）与 `:1471`（`replayPendingTemplateWarm` 同理）、`:2393`（`stopBoot` 里把两个 hook 再置为 `null`）。这两个 hook 被传进 `createV2MetricsRevisionController`（`:1461-1474`）作为字体 metricsRev 变化时的模板 warm 取消与重放回调——因为恒 null，字体 metricsRev 变化时「重放 pending 模板 warm」永远返回 `undefined`（无重放发生）。
  2. **`createV2TemplateWarmController` 只在单测里被实例化**：
     - 函数定义在 `src/page/boot.js:405`（`export function createV2TemplateWarmController(options = {})`），内部真正调用 `kernel.warmTemplateFrame` 的位置在 `boot.js:556`（以及游标内 `:585,639` 检查与变体 warm `:856`）；
     - 在 `src/` 全目录 grep `createV2TemplateWarmController` 与 `warmTemplateFrame`：`warmTemplateFrame` 在 `src/` 只有 `src/layout/wasm-kernel.js:6523`（函数定义 `function warmTemplateFrame(request = {})`）与 `:6607`（导出对象属性 `warmTemplateFrame`），**`src/` 中除 `createV2TemplateWarmController` 内部外没有任何调用点**；而 `createV2TemplateWarmController` 的外部 import 只在 `test/template-warm.test.mjs:3`（Node 单测）！
     - 由于 `package.json` `scripts.test` 包含 `test/template-warm.test.mjs`，`npm test` 会跑这个控制器的测试且可以全绿——**「单测绿」验证的是生产从未实例化的孤儿控制器**（测试假安全感，不是控制器本身代码有单测错）。
  3. **Rust `TemplateCache` 没有 warm 来源时 `has_entries()` 为 false，live 探测整段被短路**：
     - `layout-kernel/src/v2_template.rs:128` 定义 `struct TemplateCache`，`:263` 模块级线程局部 `static TEMPLATE_CACHE: RefCell<TemplateCache> = RefCell::new(TemplateCache::new());`，`:296-298` `pub(crate) fn has_entries() -> bool { TEMPLATE_CACHE.with(|cache| !cache.borrow().entries.is_empty()) }`（`:263-267` 缓存初始 `entries` 为空）。
     - live 布局模板探测入口在 `layout-kernel/src/layout/cache.rs:763`：`if relative && is_live && !disabled && v2_template::has_entries() {`——`has_entries()` 为 false 时整个 live 模板探测分支**根本不进入**（连 canonical/fast_key 探测都不跑，`templateHits` 恒 0；`cache_store` 捕获只在 warm 模式标记 `warm_mark` 路径写模板 entries，无 warm 就不会产生 entries——结合 `v2_template.rs:263` 空初始化与 `cache.rs:763` 门槛可确认运行期 live 不自行填充模板缓存）。
     - JS 侧 `src/layout/wasm-kernel.js:3829-3841` 维护 `lastTemplateStats = { hits: 0, misses: 0, entries: 0, bytes: 0 }`（初始全 0），由内核返回的 stats `templateEntries` 更新（`runStepBuilt` `:4958-4961` `detail.templateEntries = Number(stats.templateEntries) || 0` 等处同步到 `lastTemplateStats`——`:3829` 声明，统计同步函数 `:3838-3840` 写 `entries`）；无 warm 帧执行时 `entries` 恒为 0。
  4. **`DeckOps8` 纯文本事件 JS 内核快路径被 `entries > 0` 门永久拦截，且该判断排在约 40 行字段比对之后（死探测税）**：
     - `wasm-kernel.js:5379-5380` 注释：「DeckOps8：`layoutDeltaV2` 内 1-upsert 纯文本事件 JS 内核路径快路径。仅当模板/预热可用且已有模板条目时启用；wire/op/stats/状态与通用 Delta 完全一致。」
     - 门函数 `eventFastPathTemplateReady()`（`:5381-5399`）在检查完 `__typoraDisableTemplateCache`（`:5384`）、`__typoraDisablePrewarm`（`:5385`）、`__typoraPrewarmWarmAdvances === false`（`:5386`）、`__typoraPrewarmDisabledStages` 含 `"P3"`（`:5387-5396`）之后，最后一行 **`:5398` `return lastTemplateStats.entries > 0;`**——因为 `lastTemplateStats.entries` 恒 0，此函数**恒返回 false**！
     - 调用方 `tryLayoutDeltaEventFastPath`（`:5457` 起）：在 `:5458-5499` 先连续检查 `frameFlags`、opsPrep 标志、`delta.reset`/`initialized`/`remove`/`upserts.length !== 1`、viewport 一致、`node.path`、`textRegistry.internBundle`、`oldNode`/`oldMeta` 存在、`oldParentPath`/`oldOrder`、`oldMeta.styleSig`、`styleRef` 引用或 `eventStyleObjectsEqual` 深比较、`firstLine`、`tag`、`colSpan`、`rowSpan`、`transformContainingBlock`、`intrinsic` 数组两项 `f32KeyNumber` 比对——**直到第 `:5500` 行才执行 `if (!eventFastPathTemplateReady()) return null;`**！
     - 因此每次出现一个 1-upsert 纯文本事件（正是 timer/elixir/数值计数器最频繁的 delta 场景），程序都会**先把 `:5457–5499` 这四十多行属性与元数据比对全部跑完**，然后在 `:5500` 因 `entries > 0` 为 false 返回 `null` 回退到通用 Delta 路径（`:5845-5847` `const eventResponse = tryLayoutDeltaEventFastPath(...); if (eventResponse !== null) return eventResponse;` 未命中继续往下走通用 opsPrep）。也就是**快路径一次都没走上，但它的前置候选探测检查每次照跑不误**！
     - 历史契约印证这是「按冻结契约的必然结果」而非偶然笔误：根仓 `.team/work/perf/B18-deckops8-event-fastpath-freeze.md:11` 写明 DeckOps8 冻结规则「**TemplateCache/prewarm disabled or template missing => fast path must not trigger**, fall back to normal Delta/Full」。随后 PR #249（`c335c73`）把加载 prewarm 层、`warm-manifest`、manifest 发射器与 `template-gate` 删除，却没有同步清理 `boot.js` 里的孤儿 warm 控制器/hook 和 `wasm-kernel.js` 里依赖 `entries > 0` 的 `DeckOps8` 死探测——**删上游生产者时留下了下游消费者半截死代码**。
- **受影响游戏与场景**：所有运行 v2 Rust 布局 session 的游戏的 **1-upsert 纯文本 delta 事件**（典型：clash 的 timer 倒计时 `header.battle-top` 每秒更新（`upserts` 常为 1–4 小值，其中 1-upsert 事件）、elixir 数字变动（`#elixir-count` 单文本 upsert）、各游戏 HUD 单数值文本变化）：
  - 性能上：期待的「1-upsert 纯文本 JS 内核快路径」（`B18-deckops8` 设计目标省 opsPrep/encode/decode/materialize 约 0.12–0.20ms，见 `B18-deckops8-event-fastpath-freeze.md:9`）**100% 未生效**；同时每次候选事件还多白跑了 `tryLayoutDeltaEventFastPath` 前 43 行的字段比对。注意不要把这夸大为「它导致了 timer/elixir 门失败的主因」——`0.12–0.20ms` 量级在 `kernelMs` 里相对小，timer/elixir 门失败主因已定性为取整/小样本与冷首跳 `reflow=74`（见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §1.2），本缺陷属于**死代码/断线架构债与无效探测开销**，不产生错误几何或像素（未命中回退到通用 Delta 是正确且字节等价的，契约要求保证正确性——`B18-deckops8` 验收标准 1 即要求 wire 与状态完全一致）。
- **严重度初判**：**P2**（死接线与每候选事件白付探测 CPU；无正确性输出错误——回退路径本身是对的）。`npm test` 里孤儿控制器单测给出虚假覆盖感属测试治理问题。
- **建议最小 Chrome 复现用例设计**（证明「死接线、快路径恒未触发、wire/输出仍等价」）：
  - 页内注入 `__typoraLayoutTrace = []`（或监听布局事件）并包装 `globalThis.__typoraDisableEventFastPath` 开关做两臂对照：进入 clash 对战页，固定 seed 跑 3.2s 稳态窗口记录 trace 中每帧的 `templateEntries`/`templateHits`（trace 字段在 `rust-backend.js:2490-2493` 当 `kernelDetail.templateEntries != null` 时写入，或从 `kernel.stats` 读取）与布局增量 `upserts`；对 `upserts === 1` 的帧计数 `oneUpsertFrames`，并检查内核/JS 侧是否产生过任何 `warmTemplateFrame` 调用（可在页面前置包装 `WebAssembly.Instance` exports 的 warm 导出或统计 `warmTemplateFrame` 暴露点——`warmTemplateFrame` 是 `createWasmKernel` 返回对象方法（`wasm-kernel.js:6607`），`boot.js` 内部 `kernel` 对象不可直接从全局改，但可以通过 `Page.addInitScript` 在模块加载前用 ES module 加载钩子/或包装 WebAssembly 导出帧头 `FRAME_WARM_TEMPLATE` 计数——更简单的纯黑盒指标：**统计 `__typoraLayoutTrace` 所有记录中的 `templateEntries` 最大值**！若无 warm，`templateEntries` 全程恒 0，同时 `warm` 帧数为 0）。
  - 同时做 **纯 Node 单测**（非 Chrome）断言接线事实：`import * as fs from 'node:fs'` 或直接静态检查/依赖注入测试验证在标准 `startTypora` 构造的依赖容器里没有创建模板 warm 控制器（推荐用行为断言而非脆弱源码字符串匹配：在测试环境拦截 `createV2TemplateWarmController` 工厂计数——因它是同模块内局部引用不易从外部替换，可在上游重构为可注入工厂参数后断言生产路径 `factoryCalls === 0`，作为修复前的红灯测试！）。
  - 复现结论应明确写成「**`templateEntries` 全程 0、`DeckOps8` 事件快路径 0 次命中**」，而不是「`templateHits` 低」——强调是**完全死接线**。
- **audit 侧规避/修正策略**：
  - audit **不走**「warm manifest → TemplateCache warm → 门控 JS 事件快路径」这套链：① 组件/文本槽位更新不依赖 `TemplateCache.entries > 0` 作为准入前提——IR 槽位补丁本身按 IR 模板槽描述直写，无需先判断一个外部 warm 缓存是否有条目；② 若 audit 内某个快路径有「前置条件门」，**把最便宜、最常失败的布尔/计数门放在函数第一行**（先查 `state.enabled && activeCacheCount > 0` 再做任何字段比对），严禁把廉价早退条件放在 40 行深比较之后；③ 删除任何在生产启动路径中不可能被赋值的对象引用与回调 hook（不为 `null` 控制器保留可选链调用点），同时**保证单测测的是生产实际接线工厂返回的对象**（集成测试从生产 `createEngine` 入口构建实例并断言能力开启状态，而不是只 import 单个孤儿工厂单测）；④ 纯文本数值 HUD 变化走 IR L1 定宽/文本槽更新（`kernel_step=0`），比 typora 的 JS Delta 快路径更彻底。
- **是否建议后续独立上游修复**：**建议做「清理死代码与死探测」小 PR，不建议为了激活它而恢复 warm/TemplateCache**（理由：恢复 warm 就是走 Part B 第 13、17 条已被否决的 prewarm/TemplateCache 回潮路线，成本高且预热路线已被用户裁决止损删除）。上游最小合理清理方向（供独立 PR 评估）：① 把 `tryLayoutDeltaEventFastPath` 中 `:5500` 的 `if (!eventFastPathTemplateReady()) return null;` **移到函数最开头（或提前在 `layoutDeltaV2` `:5845` 调用前合并检查）**——一行顺序调整立即消除每次 1-upsert 事件白跑的 40 行比对，行为 100% 等价（返回 null 的结果完全相同，只是早返回）；② 单独清理或重新评估 `boot.js:1454-1456` 恒 null 的 `v2TemplateWarmController`/`replayPendingTemplateWarmHook`/`cancelPendingTemplateWarmHook` 与 `test/template-warm.test.mjs` 去留（若保留纯函数工具供测试/未来复用则明确标注未接线，删除生产 `boot` 内不会执行的 hook 调用空壳与可选链死分支，减少阅读误导）；③ 若上游决定移除整个无 warm 源的 `DeckOps8` 死路径，须先跑 wire/stats 逐字节等价（因为按契约它本来就恒返回 null，删除调用点行为不变）并更新对应测试。**绝不通过「伪造 `lastTemplateStats.entries = 1`」让 `DeckOps8` 在 TemplateCache 实际为空时强行触发**——那将违背 `B18-deckops8` 的冻结前提，可能改变内核模板统计或行为等价性。

---

## Part B · 历史防回潮清单全表（17 项指定项全录 + 正面对照）

### B0. 阅读说明与数据来源

- 本表把根仓 `docs/ARCHITECTURE-AND-VISION.md`（截至 12-24 09:36 及后续段落的演进账）、根仓 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md`、根仓 `.team/work/perf/` 与 `.team/work/probe/` 报告原文中**已实测否决/证伪/保持默认关止损**的历史机制逐条固化。凡历史报告窗口本身 `windowValid=false`（如 PR #210 `305418b` 轮 post 探针 37.1% 漂移）或窗口 `windowValid=true` 的，均逐条注明，不混用口径。
- **现行代码状态核对（【代码实证】基于 `c8b2f04`）**：
  - `c335c73`（PR #249）已从主线删除：`src/page/prewarm.js`（1243 行）、`tools/emit-warm-manifest.mjs`（616 行）、`tools/warm-manifests/clash-royale.json`、`tools/template-gate.mjs`（1111 行），以及 CCC、CASC-1、B5a、CSM-1、R-IMG-1、HFLUSH-1 的已证伪默认 off 实验代码（`package.json` 删 `check:template-gate`，保留 `--prebake`/`--no-prebake` CLI no-op）。
  - PR #252（squash `ec200e9`）另彻底删除了 B1/B1b 预烘样式键表/加载器/工具死代码（13 文件 +13/−2372，根仓 `docs/ARCHITECTURE-AND-VISION.md` 12-24 01:26 条目记录，`build-game.mjs:33` 与 `build-collection.mjs:38` 的 `--prebake` no-op 已实证）。
  - 因此在 `c8b2f04` 的 `src/` 里 grep `__typoraEnableComputedContentCache`/`CascadeRuleFastpath`/`RunCacheStable`/`CssStyleValueMemo`/`ImageAwareRunInvalidation`/`DeferHoverFlush`/`PrebakeTable` 均为 **0 匹配**（已实测 grep 核对），保留在 `src/` 的相关开关仅剩 **B5c**（`__typoraDisableSetClipFastpath` 等，`renderer.js:4462-4466`）、**FSM-1**（`__typoraEnableFontSigMemo`/`__typoraDisableFontSigMemo` 默认开，`src/text/font-signature.js:794-796`）、**SCROLL-PAINT-1**、**`__typoraEnableScrollLayerOffsetCache`（#279，默认 false，`scene.js:53`）**，以及若干 layout DeckOps 阶段回退开关。PR #210（#Phase1 pipelineReuse）、P-ENTRY（#231）、R-COL-1（#232）、Live Self-Warm（#248）、B4 预研均未合入主线。引用这些机制时**绝不可对着 `c8b2f04` 找不到旧开关源码就说「从没做过」**——它们是历史上跑过正式 A/B 后证伪删净的，证据在报告原文里。

### B1. 17 项防回潮全表（每条：实测数字证据 → 失败根因 → audit 准入前提）

#### B1-01 · B4 innerHTML 骨架模板克隆与 setter 动态槽填充（2026-12-23 预研否决关闭）

- **实测数字证据**：预研骨架等价汇总对拍 **142,400 次 0 失配**（证明骨架方案理论上等价可行）；但真实每按钮调用形态下原 `parseFragment` 整屏 `innerHTML` 字符串解析仅 **~1.3ms**；骨架克隆走 `UINode` setter 填充的加速比为 **0.82–1.0×**（比原解析路径更慢或最多打平），折算峰值最多只能省 **~1.23ms**（根仓 `docs/ARCHITECTURE-AND-VISION.md:91`）。有价值副发现：切屏 `syncMs`（约 **10–13ms**）大头在 `createElement`/`classList`/`dataset`/`setAttribute`/`addEventListener` 等外层 DOM 组装与失效标记，不在 `innerHTML` 解析（根仓 `docs/EDITOR-PREBAKE-ROADMAP.md` 快照条 `:80` 与根仓 `ARCHITECTURE-AND-VISION.md:91` 副发现一致）。B4 于 2026-12-23 关闭不立项，架构理论上限评估由 94 回调到 **92 分**。
- **失败根因**：把「HTML 字符串解析慢」错当 `syncMs` 主因——实测 `innerHTML` 解析本身只要 ~1.3ms，真正贵的是解析后生成 `UINode`、逐个 `setAttribute`/写 `style` Proxy/`classList` 触发的属性变更记录、`recordStyleMutation`、脏标记传播与图片 `startImgLoad` 等 setter 副作用；骨架 cloneNode 仍要建同样多的节点对象并走 setter 回填动态属性，把原本紧凑的 `parseFragment` 循环拆成大量独立 setter 调用，速度不增反降（0.82×）。
- **audit 未来若做相关机制的准入前提（也是 audit 为什么模板克隆不走 setter）**：
  1. **audit 的模板实例化不走 DOM setter 路径**：离线组件 IR 已经把「骨架结构」编译为只读 IR 模板表（节点类型/子节点关系/初始样式 ID/槽位偏移表），运行期 `mountIR` 只是分配保留态实例槽并**批量按列写入 TypedArray/固定槽位字段**，实例化路径中**禁止调用 `setAttribute`、禁止触发 `Style` Proxy setter、禁止为初始化调用 `innerHTML`/`parseFragment`**——初始属性在分配实例结构体时一次成型，脏标记在实例化收尾统一设置一次而非每个字段写一次。
  2. 若走 M0a `<50%` 收缩路线的「`innerHTML` reconcile 池化」，复用的是**已建好的组件 DOM/UINode 池节点身份**（原地对变化槽做文本/属性差量更新），而不是「每次克隆骨架再逐个 setter 写一遍」；节点池复用前必须做「残留属性/事件/图片状态清零清单」对拍（Chrome 行为 100% 对拍）防跨实例污染。
  3. 立项前先 profile 证明同步段瓶颈确实落在被优化对象上（对 clone/reconcile 做「同步段分解计时」）；凡离线/微基准等价 fuzz 通过（如 14 万次 0 失配）但**同步段实测加速比 <1.2× 或绝对节省 <2ms** 的方案，直接按本先例止损不立项（正确性 PASS 从来不是性能立项的充分条件）。

#### B1-02 · B1 / B1b 静态样式键与度量 meta 预烘表（曾合入后于 PR #252 删除死代码）

- **实测数字证据**：
  - B1 v1（`35046cd` PR #217）：468 条表，gzip **36.8KB**，parse+index **~6.8ms**，20 万对碰撞 0；离线微基准省 `styleCompactKeyOf` 与前缀拼串约 **2ms/229 键**（根仓 `docs/ARCHITECTURE-AND-VISION.md:110`）。
  - B1b v2（`7606368` PR #218）：紧凑字符串表 v2 raw **636.7KB（636,687 B）** 较 v1 降 **55.85%**、gzip **25.1KB（25,076 B）**，查表零拼串无退化（根仓 `docs/ARCHITECTURE-AND-VISION.md:113`）。
  - PREBAKE-2 组合 A/B（`7b50d46`，与 B5a 同开混测，`windowValid=true`，报告根仓 `.team/work/perf/prebake2-combined-ab-report.md`）：on 臂 `prebakeReady` 15/15 `ready`、冷/稳卡组 **100% 命中**（313 hits / 0 miss 每窗），但**对战命中率只有 30%–34%**；峰值 `frameMs` 冷卡组 100.7→98.7ms（−2.0%）、稳卡组 75.25→73.2ms（−2.7%），**冷对战 48.4→50.0ms（慢 3.3%）、稳对战 33.15→35.4ms（慢 6.8%）**（根仓 `ARCHITECTURE-AND-VISION.md:118`）。
  - **结局**：裁决 B1/B1b 维持默认 off；随后 **PR #252（squash `ec200e9`）把 B1/B1b 预烘表加载器/构建工具/死代码整体删除（13 文件 +13/−2372）**（`--prebake`/`--no-prebake` 参数保留兼容 no-op，于 `c8b2f04` `tools/build-game.mjs:33` 与 `tools/build-collection.mjs:38` 实证）。
- **失败根因**：B1 表预烘的只覆盖规范化末端（`styleCompactKeyOf` 字符串表），而 `cssStyleOf` 值转换、`computeSig`/`fontSignatureOf` 在运行期照样要算（根仓 `ARCHITECTURE-AND-VISION.md:118`）；查表入口仍需先算双哈希桶定位，冷卡组虽 100% 命中但单条省的钱太薄（微基准 ~2ms 级别），对战命中率只有 30–34%，未命中查询和表装载（首页 fetch + 解析索引）成为纯负担——「把最后一步拼串预烘成表」没有消掉「每次还是要跑前面的级联/样式值规范化」本质工作。
- **audit 准入前提（IR 为什么不运行时拼长串键再查预烘表）**：
  - **离线预烘焙产物必须是「直接消费的最终结构化数据」，绝不能是「用来加速运行期拼 key 查表的中间 key 表」**：IR 模板编译期就把静态子树的选择器匹配、`var()` 解析、属性展开、样式规范化结果全部算完，输出按 `styleId` 整数索引的只读样式列（TypedArray/紧凑记录数组），运行期实例只存一个 `Uint16`/`Uint32` `styleId`，查样式就是**数组下标 `table[styleId]` O(1) 直读**，运行期没有 `cssStyleOf`、`fontSignatureOf`、`styleCompactKeyOf`、`JSON.stringify` 或哈希桶计算这条链。
  - 动态部分只走「显式声明的动态槽位」：组件模板里只有被标记为动态（或静态分析确认会运行期变化）的属性留作槽位，其余全静态锁定；严禁把整个 `_computed` 的几十个键运行时拼成字符串当查询条件。
  - 预烘表版本与运行时环境必须绑定强校验：`fontEpoch`/`metricsRev`/DPR/根字号/选择器规则摘要任一不符即拒绝使用（B1 的表头 7 字段校验思路可借鉴用于 IR 元数据头校验），但回退路径是正常 IR 局部计算而非跑一遍完整字符串拼键热路径；装载成本必须在冷启动预算内实测（不能在 loading 幕里藏 +N 百 ms 表解析换取「切屏微降」）。

#### B1-03 · CCC 运行时 `_computed` 内容寻址共享快照缓存（批二 v1/v2/v3，已合入后删除代码清零）

- **实测数字证据**（根仓 `docs/ARCHITECTURE-AND-VISION.md:75-82,47-50` 及 `.team/work/perf/ccc-v3-ab-report-f4795a1.md`）：
  - **v1**（`d360c19` on vs off，窗后探针漂移注记）：冷卡组 **123.3→169.1ms（回退）**、冷对战 **61.9→99.6ms（回退）**，稳卡组 **94.9→45.0ms（−52.6%）**、稳对战 **42.75→31.1ms**；20/20 canonical 逐 bit PASS；冷首切 miss **13,935 次**、`keyMs` 90 窗口累计 **859ms**（均值 **9.55ms/窗口**、单次约 **21µs/次** 复杂长键），GC 后堆 **+7.87MiB**。
  - **v2**（`147f2f9`，64KB Bloom 二次准入 + netstring + 候选规则 `childPos` 门控）：冷卡组 off 133.9 → on **139.3ms**、冷对战 63.4 → **74.2ms**（冷切仍回退）；稳态 C1/C2 双峰（C1 卡组 127.3ms 慢、C2 42.3ms 快；`f4795a1` v3 表对比稳 C1 79.2→20.0 类数据见原文 v2 行），`size` 峰值 ~995（v1 ~1,718/~1976 不同记录口径）。
  - **v3**（`f4795a1` 去深拷贝/freeze/Bloom，首见即写原生引用缓存，容量 2048 FIFO，干净窗 **`windowValid=true`**，canonical **20/20 逐 bit PASS**，预热 763/763）：冷卡组 **116.8→129.9ms（+11.22%）**、冷对战 **57.2→63.7ms（+11.36%）**（15/15 对冷卡组 on 全慢于 off，配对比 1.0665/1.1136）；稳卡组 **89.65→38.6ms（−57%，C1/C2 为 40.4/35.4ms）**、稳对战 **38.95→23.1ms（−41%，C1/C2 为 26.1/20.0ms）**，但**冷首切命中率仅 15.33%（卡组，437 次非旁路查询仅 67 hit / 370 miss）/ 16.99%（对战）**，冷 `keyMs` 均值 **13.56ms/窗** 的建键+写入成本 > 15% 命中省下的 computeMs（20.65ms/窗），导致峰值 `prepMs` 冷卡组 56.0→66.1ms（**+10.1ms**）、冷对战 27.9→36.3ms（**+8.4ms**）；cycle 1 起命中率才 100%/`misses=0`。堆增量已降到 +0.49MiB、size 峰值 1415。Chief 裁决：不切默认、保持 off；后于 `c335c73` 代码清零。
- **失败根因**：Clash 切屏 `innerHTML` 重建约 **311 个新 DOM 节点**（根仓 `ARCHITECTURE-AND-VISION.md:71`），以**对象身份引用为入口**的 WeakMap 缓存（`STYLE_CACHE`/`COMPACT_STYLE_CACHE`）在新树上必然全 miss（`cssStyle`/`sceneStyle` miss 100% 是 `newObjMiss`、`repeatObjMiss=0`，`ARCHITECTURE-AND-VISION.md:98`）；CCC 想跨新节点对象共享 `_computed` 引用，就必须在运行期构造「内容等价键」——而构造这个内容键本身就要拿到/匹配部分样式规则、处理 `parentSummary`/`childPos`/环境维度并编码字符串，冷首切内容第一次出现时（或键域 parentSummary/env 与后续不完全一致时）命中率只有 15% 左右，**100% 的节点都先付了建键税，85% 的键本次窗口内再也没被用过**，等于纯交税。
- **audit 准入前提**：**不做运行期「内容字符串键寻址 `_computed` 共享」缓存**。audit 的共享发生在**编译期/离线**：IR 编译器离线对模板静态部分跑完整级联并把相同样式结果去重成一张**只读样式快照表**（数组下标 `styleId` 整数索引），同一模板的所有实例在内存里直接持有同一个只读样式快照指针/`styleId` 整数——**不拼 key、不哈希字符串、不需要运行时命中判断**；实例间差异只用「显式声明的少量覆盖槽（override slots）」表达，不走全量 `_computed` 复制/深冻结；只有运行期出现的未预见动态样式组合（由 DOM 桥写入非 IR 受管样式）才走局部正常计算并做小规模按引用缓存，绝不为它们建全局内容长键表。准入任何运行时共享机制的前提都必须包含：**冷首切命中率在真实页面实测 ≥85% 且建键成本实测低于命中节省**，而不仅看稳态 cycle 1 的 100% 命中。

#### B1-04 · CASC-1 级联规则快路径（候选位图去重/静态规则 `var(` 粗筛/选择器列表分段）

- **实测数字证据**：PR #222 合入 `9b273aa`（曾默认开，回退开关 `__typoraDisableCascadeRuleFastpath`）：作者离线微基准候选合并 **3.75×**、`resolveComputedStyle` **1.22×**；QA 702/702、默认/Enable/强制关三臂 192/192；真实页安全巡检 9 款 35 场景归因 CASC-1 的 P0/P1/P2 差 **= 0**（安全 A 级，根仓 `ARCHITECTURE-AND-VISION.md:168,173`）。**两轮正式持锁单变量 A/B（`417f46c`，根仓 `.team/work/perf/casc1-ab-report-rerun.md`）均未取得 `windowValid=true`**：
  - 第 1 轮：外部 `npm test` 与 cargo 编译污染，off 2 页负载 95.87%/89.09% 超 60%，`windowValid=false`；
  - 第 2 轮：无外部测试/编译并行，`timingSamplesValid=true`、max loadAvg 18.91%、15/15 冷与 30/30 稳满样本，但 **post 探针单次 `maxDev=37.1% > 25%` FAIL**，`windowValid=false`（`pre maxDev 19.3% pass`，pre/post 漂移 15.58%，hostFactor 1.27）；满样本实测稳对战 off **39.75ms → on 42.4ms（慢 6.67%，配对比 1.05）**，冷卡组中位 119.5→115.8ms 但配对比回到 **1.01**，冷对战配对比 0.99、稳卡组配对比 1.00（四块配对比 1.01 / 0.99 / 1.00 / 1.05），归一化参考稳对战同样 31.37→33.46ms 更慢。
  - **结局**：PR #227 改默认关（仅 `__typoraDisableCascadeRuleFastpath === false` 显式开启，默认开回到 B5c + FSM-1），随后 `c335c73` 将 CASC-1 实验代码清零（根仓 `ARCHITECTURE-AND-VISION.md:184-185,193-194`）。
- **失败根因**：离线 3.75×/1.22× 听起来漂亮，但真页 profile 证明 CASC-1 优化的候选规则合并/收集部分只占冷 prep/collect 的 **3.3%–7.2%**（`casc1-ab-report-rerun.md` 末段归因），按 1.22× 折算到整帧理论上限只有 **~1–2ms**；而 `resolveComputedStyle` 内 `applyEntries`/`Object.keys` 展开、变量与样式序列化等其它大头原封未动，微优化在端到端噪声和稳对战判断分支额外开销面前不成立（无正收益且有稳定反向 6.67% 迹象即止损）。
- **audit 准入前提**：不做「加速运行期 CSS 选择器匹配循环」的微优化补丁路线作为级联突破手段；IR 的级联成本削减必须是**离线消去**——编译期把模板用到的静态规则预先匹配到模板节点（或编译为针对模板特化的位掩码/整数桶查表），运行期 `cascadeVisitedNodes` 在静态模板上为 **0**（或仅访问显式动态变体节点）。任何重启运行期级联微优化的提案，前置硬门：① 真页零插桩 CDP profile 证明目标子步骤占峰值 `frameMs` ≥10–15%；② 干净窗（严格排空、`windowValid=true` 含 pre/post 探针 ±25% 门与 `scriptExitCode=0`）单变量配对 A/B 证明四块无回退且目标主块有 ≥5% 稳定正收益（跨 >5% 噪声带），只跑离线微基准或安全巡检 PASS 不作为性能准入。

#### B1-05 · B5a 段缓存稳定 `__typoraEnableRunCacheStable`（跨 `fullCollect` 段认领 + 桶式小离屏目标）

- **实测数字证据**：B5a（PR #219 分支 `b2cce92`，合入 `7b50d46`）曾定位 `clearRuns` 由 `redrawUi`（`forceUi`）触发（开发期数据 `clearRuns` 1–2→0、`regionPixels` −72.4%），但与 B1 混测从未单测；首次独立单变量正式 A/B（HEAD `e164cb3`，根仓 `.team/work/perf/b5a-ab-report-e164cb3.md`）取得 **`windowValid=true`**、`allCorrectnessAndSafetyPass=true`（canonical 20/20 逐 bit、763/763、flag 全过）：四块峰值 `frameMs` **全部回退**——冷卡组 **100.5→103.6ms（−3.08%）**、冷对战 **51→53.3ms（−4.51%）**、稳卡组 **74.3→77.65ms（−4.51%）**、稳对战 **34.8→36.4ms（−4.6%）**，配对比 **1.03–1.05**；分段上 `prepMs`/`collectMs` 反升而 `buildRun` 没省（根仓 `docs/ARCHITECTURE-AND-VISION.md:202-204`）。裁决 B5a 保持默认 off 不再考虑切默认；代码后于 `c335c73` 删除开关与实验路径（`c8b2f04` `src/` grep `RunCacheStable` 为 0 已实证）。
- **失败根因**：B5a 为了「跨 `fullCollect` 认领同一个段身份」必须给段算/比对签名来匹配新旧段成员，而全量 `collect` 每次新建 item 对象（根仓 `draw-buildrun-collect-profile-d360c19.md` 指出 `items = []` 全换引用），引用匹配失效后只能用内容/位置签名匹配——签名核验本身每切都要遍历段内上百个 item 付成本，结果 `prepMs`/`collectMs` 反升；同时真正固定 `runBuilds` 的源头（`redrawUi` 图片 onload 全清、图集溢出 `atlasOverflow` 全清、`deltaScopeGuardNeedsFull` 守卫回退，见根仓 `ARCHITECTURE-AND-VISION.md:195`）与「段 bbox 被阴影撑满全屏」的重画成本没被消掉，`buildRun` 没有实质减少——**省下的重画次数抵不上为省它而新增的签名税**。
- **audit 准入前提**：IR **不用「静态大段 FBO 纹理 + 段成员签名认领」架构**（见 Part A A7.1/A7.2 的全屏段缓存病灶）；渲染复用基于**保留态实例本身的持久身份（instanceId 槽位固定）**，实例位置/颜色/透明度变化只改实例数据字段，图像/文字图集内容只在对应资源版本变化时更新对应局部纹理槽；不存在「为认领缓存段而每帧比对 150 个 item 签名」的环节。若未来对个别重绘制静态组件做离屏位图缓存，准入前提是：① 以**组件实例身份**（整数 instanceId）作 key 无需成员签名匹配；② 失效由精确脏事件（该组件属性/图片版本号）驱动，探测复杂度 **O(变更组件数)**，无每帧全段扫描；③ 证明 `buildRun`/局部重烘耗时不被签名核验吃回（同报 `collectMs`/`prepMs` 不反升）。

#### B1-06 · CSM-1 `cssStyleOf` 值级规范化共享 + `styleCompactKeyOf` 引用缓存（已合入后删除代码清零）

- **实测数字证据**：CSM-1（PR #224，squash `5ac599e`，默认 off 开关 `__typoraEnableCssStyleValueMemo`）QA PASS：704/704、默认 off / Enable=true / 强制关三臂 192/192、跨臂 **384/384 表逐字节全等**；离线微基准 **HIT 10.15×、全唯一 miss +7.94%**。正式单变量持锁 A/B（HEAD `e164cb3`，`windowValid=true`、`allCorrectnessAndSafetyPass=true`，报告根仓 `.team/work/perf/csm1-ab-report-e164cb3.md`）：四块峰值**全负收益**——冷卡组 **−4.1%**、冷对战 **−7.79%**、稳卡组 **−10.49%**、稳对战 **−11.52%**（配对比 **1.06–1.13**）；分段反差揭示机理：**`prepMs` 省 7.8ms（42.4→34.6ms），但 `collectMs` 暴涨 14.6ms（16.3→30.9ms）**（根仓 `docs/ARCHITECTURE-AND-VISION.md:207-210`）。默认 off 维持不切默认，代码后于 `c335c73` 清零（`c8b2f04` `src/` grep `CssStyleValueMemo` 为 0）。
- **失败根因**：基线的 `STYLE_CACHE` 是**按输入样式对象引用 O(1) 查找的 WeakMap**——`collect` 阶段对同一个样式对象引用多次查 `cssStyleOf` 时，一次 WeakMap get 就返回了。CSM-1 的 `cssStyleOfValueMemo` 按「规范化后的字符串值」建 Map 做内容共享，结果**绕过了按输入引用 O(1) 命中的 `STYLE_CACHE`**，把 `collect` 里同引用多次查询退化成「每次对规范化字符串做哈希 + 桶查找」；`prepMs` 阶段确实少做了一些值规范化省 7.8ms，但 `collectMs` 被哈希查找倒退吃回去还多亏 6.8ms，净慢 10%+。这也是「离线 HIT 10.15× 不能外推真页」的教科书案例。
- **audit 准入前提**：
  - **严禁在热路径用「字符串/值内容哈希 Map」替代原本存在的「引用 WeakMap O(1) 缓存」**；任何缓存层级改动必须同时画出旧/新缓存查找路径图并证明新路径在**最高频调用点**的比较/哈希成本不高于旧路径（TypedArray 整数 `styleId` 下标访问天然优于任何字符串 Map，这是 IR 选择整数句柄的原因）。
  - **分段独立裁决纪律**：`prepMs` 变好、`collectMs` 或 `drawMs` 同步恶化时，以**整帧 `frameMs` 与端到端总墙钟**裁决，禁止只拿单段 `prepMs` 改善写收益报告（CSM-1 若只看 prep −7.8ms 就会误判为成功）；任何优化合并前正式 A/B 必须同时报 `prepMs`/`kernelMs`/`collectMs`/`drawMs`/`paintMs` 全套分段与配对比。

#### B1-07 · R-IMG-1 图片 ready 按版本局部失效含图段（`__typoraEnableImageAwareRunInvalidation`）

- **实测数字证据**：R-IMG-1（PR #229）与 HFLUSH-1（PR #230）于 `eb90fb9` 合入，默认 off（根仓 `docs/ARCHITECTURE-AND-VISION.md:214-215`）。R-IMG-1 正式单变量 A/B（`rimg1-eb90fb9-20261223-064304`，报告根仓 `.team/work/perf/rimg1-ab-report-eb90fb9.md`）：**`windowValid=true`**、`allCorrectnessAndSafetyPass=true`（canonical 20/20、预热 763/763、post 单次 `maxDev=12.9%`、负载峰值 9.3%，`hostFactor=1.08`）：
  - 峰值 `frameMs`：冷卡组 **99→97.7ms**（−1.3ms / 1.31%，配对比 0.99）、冷对战 **48.9→49.7ms**（+0.8ms / −1.64% 回退，配对比 1.01）、稳卡组 **72.85→70.75ms**（−2.1ms / 2.88%，配对比 0.98）、稳对战 **34.2→33.95ms**（−0.25ms，配对比 1.00）；`pre/post hostFactor=1.08` 归一化后冷卡组仅省 **~1.2ms**（噪声量级）。
  - 命中率与池子证据：off 基线段缓存命中率本来就高达 **95.0%–97.9%**，on 臂并未进一步提升命中（95.0%–96.5% / 97.5% / 97.92%）；稳卡组 `drawMs` 总池只有 **8.8ms**（`buildRun` 7.6ms），主要耗时在 `layoutMs` **50.5ms**（其中 `prepMs` **36.25ms**）（根仓 `ARCHITECTURE-AND-VISION.md:218-221`）。
  - 裁决：局部失效正确性 20/20 逐 bit 全过，但收益不显著且有冷对战回退 → **维持默认 off、不提切默认 PR**；代码后于 `c335c73` 清零（`src/` grep `ImageAwareRunInvalidation` 为 0）。
- **失败根因**：局部失效机制修的是「图片 onload `forceUi` 全清误伤无关段」——方向逻辑上很合理，**但在真实运行剖面里这个池子太小**（基线 runCache 命中率已经 95–97.9%，稳卡组绘制总池才 8.8ms），而冷/稳切屏 35–50ms 的真正大头在 `layoutMs/prepMs`（级联 prep）而不是被图片误清的那 1ms 级段重画。正确性通过的局部优化，只要目标池子占总预算 <5%，就无法撼动整帧指标，反而背上版本号维护与图像段映射成本。
- **audit 准入前提**：立项「修复 X 浪费」前**先用零插桩 profile 量出 X 在目标帧的真实时间池大小（ms 与占比）**，凡池子 <目标峰值帧 10–15% 的局部修补默认不予立项（除非改动 <20 行纯删减且零风险）；对图片 ready 场景，audit 在架构上**直接取消「图片属于静态段大 FBO」这一前提**（图片用独立纹理槽/图集局部槽 + 实例纹理句柄引用，图片晚到只更新局部纹理槽像素，不失效任何段缓存、不清任何全屏层，见 [07-WEIXIN-PLATFORM-CONSTRAINTS.md](07-WEIXIN-PLATFORM-CONSTRAINTS.md) §6.4），静态卡图/图标离线预烘进图集进一步让冷切屏根本不等异步图片解码。

#### B1-08 · HFLUSH-1 点击后 hover 重评估延后到 rAF（`__typoraEnableDeferHoverFlush`）——统一性能账本 off 臂来源

- **实测数字证据**：HFLUSH-1（PR #230，合入 `eb90fb9`）正式单变量 A/B（`hflush1-eb90fb9-20261223-065441`，报告根仓 `.team/work/perf/hflush1-ab-report-eb90fb9.md`）：**`windowValid=true`**、`correctnessPass=true`（canonical 20/20）、预热 763/763、`armProofPass=true`；pre `maxDev=8.1%`、post 单次 `maxDev=14.3%` PASS（pre/post 漂移 5.17%，`hostFactor=1.1`），max loadAvg 8.79%。
  - 峰值 `frameMs`（off → on）：冷卡组 **97.5→97.6ms**（配对比 **1.00**）、冷对战 **48.6→48.9ms**（+0.3ms，配对比 1.01）、稳卡组 **72→70.75ms**（−1.25ms，配对比 0.99，归一化 65.25→64.12 属噪声）、稳对战 **34.2→34.2ms**（配对比 1.00）——**这里的 off 臂 97.5 / 48.6 / 72.0 / 34.2 ms 正是本系列统一性能账本的四块切屏基线**（见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §1.1）。
  - `syncMs`（点击同步 handler）：off 为 **10.9 / 9.3 / 6.0 / 5.7 ms**，on 仅让稳态少 **0.05–0.15ms**（10.9→11.1、9.3→9.3、6→5.95、5.7→5.55）；`layoutMs`/`prepMs` 总量未减少（稳卡组 `layoutMs` 49.35→48.9，`prepMs` 35.3→35.35 不动；冷卡组 `prepMs` 42.6→42.6）。`syncMs >16.7ms` 次数两臂均 0。
  - 裁决：维持默认 off（保留开关），不提切默认 PR；代码后于 `c335c73` 清零（`src/` grep `DeferHoverFlush` 为 0）。根仓 `docs/ARCHITECTURE-AND-VISION.md:223-226`。
- **失败根因**：它试图把点击输入回调里的 hover 同步 flush 推迟到 rAF 合并，但实测点击 `syncMs` 中位本来只有 **6–11ms** 且主要花在游戏自身的 DOM 同步重建上，hover `refreshHover` 的同步 layout 根本不是大头；把 hover 挪到 rAF 只是把工作从帧外挪到帧内（`layoutMs` 总量不变），**总工作量一点没少、端到端时延自然不变**。再次印证「挪动执行时机 ≠ 消除工作」。
- **audit 准入前提**：区分「削减总工作量」与「改变工作发生时刻」两类提案：分片/延后类提案必须用**点击→完整上屏总墙钟（`wallToSettled`）与峰值 `frameMs` 双口径同时报告**（根仓 `ARCHITECTURE-AND-VISION.md:103` 双口径诚实原则），禁止只报其中更好看的一个；纯调度重排只有在被推迟任务占总墙钟显著比例（实测占比 ≥15–20% 且能合并掉重复执行）时才值得做，若推迟后总工作量不降、总时延不降，直接止损不进入默认开关讨论。

#### B1-09 · P-ENTRY layout prep 快路径（PR #231，`7bee893`，未合并关闭）

- **实测数字证据**：PR #231（head `7bee893`，独立 QA PASS；v2 已撤掉负收益的 `styleCompactKeyOf` 手拼，只保留 `sid` 短键 byKey 查找 + 单遍原地删 live + shallow 免 `childPaths` 三项，回退开关 `__typoraDisableLayoutPrepFastpath`）合并前正式单变量 A/B（`pentry-7bee893-20261223-075458`，摘要根仓 `.team/work/perf/pentry-ab-report-7bee893.md`）：**`windowValid=true`**、全安全正确性 PASS（canonical 20/20、763/763、post 单次 12.3% 过）：
  - `prepMs` 几乎零变化：冷卡组 **42.6→43.0ms**（反升 0.4ms）、稳卡组 **34.95→34.9ms**；
  - 峰值 `frameMs`：冷卡组 97.4→96.8ms（配对比 1.00）、**冷对战 48.9→49.6ms（+0.7ms，配对比 1.03 回退）**、稳卡组 71.3→70.75ms（配对比 1.01）、稳对战 34.1→33.1ms（配对比 1.00）。
  - 裁决：**关闭 PR #231 不合并、远端/本地分支均删净**，从未进入主线（根仓 `docs/ARCHITECTURE-AND-VISION.md:227,229-232`）。
- **失败根因**：Node 离线微基准里把键换成 `sid` 短键确实能省 **~1.4ms** 的 Map 键哈希/比较微开销；但在真实页面里，text-batch 入队的 `metaOf` 对**新 `innerHTML` 节点**仍然每节点必跑 `cssStyleOf` 值转换与 `styleCompactKeyOf` 序列化（按引用 WeakMap 缓存对新对象是冷的），而且 `entry.key` 依然保留原长键拼串——只改末端 Map 的 key 形式不减少上游每节点序列化，微基准省的 1.4ms 被真实路径吃光并多出分支开销。profile 已指出 `prepMs` 真主池是 `layoutStyleOf` 级联计算本身（冷 ~53%/稳 ~49%，约 22/16ms，根仓 `ARCHITECTURE-AND-VISION.md:232`）。
- **audit 准入前提**：**禁止再提「缩短键长度 / Map 键哈希微优化降 prepMs」类提案**（根仓 16:07 明确「键长/短化优化能降 prepMs 证伪，不再在此层迭代」）。对 audit 而言原则更彻底：**IR 运行期根本不构造 `metaOf`/`styleCompactKeyOf` 这类样式描述键**——文本槽位的字体签名/度量键在离线字体表中预编译为整数 `fontId`/度量记录句柄，运行期文本槽只携带 `fontId` 与字符串内容句柄查整数索引表（`Uint32Array`/`Map<number, ...>`），不做逐节点字符串序列化。准入任何 prep 优化的唯一证据是**真页 `layoutStyleOf`/`cascadeVisitedNodes` 级联节点访问数与工作量的结构性下降**，外加 `windowValid=true` 合并前 A/B 四块不回退。

#### B1-10 · R-COL-1 `scene.js` `collect` 局部透传与等价削减（PR #232，`13dbd615`，未合并关闭）——第 8 次连续证伪收官项

- **实测数字证据**：PR #232（head `13dbd615`，QA PASS；内容为 `scene.js` preStyle 透传 + 局部去重 + 角点/`boxOf`/`order` 等价削减）合并前正式 A/B（`rcol1-13dbd61-20261223-083035`，摘要根仓 `.team/work/perf/rcol1-ab-report-13dbd615.md`）：**`windowValid=true`**、全安全正确性 PASS（pre 探针 2.6%、post 13.8%、`hostFactor` 1.07）：
  - 峰值 `frameMs`：冷卡组 95.5→95.1ms（配对比 **1.01**）、冷对战 47.4→48.4ms（+1.0ms，**1.01**）、稳卡组 68.5→69.15ms（+0.65ms，**1.00**）、稳对战 33.6→33.55ms（**1.00**）；`collectMs` 16.3→16.1 / 11.9→12.25ms 基本未动（甚至部分窗口反升）。
  - 裁决：**关闭 PR #232 不合并、远端/本地分支删净**，从未进入主线。它与前面 7 个缓存/微优化（CCC/CASC-1/B5a/CSM-1/R-IMG-1/HFLUSH-1/P-ENTRY）及 Auto-Prefab、Style Sharing 两个探针共同构成 **8+2 连续证伪**（根仓 `docs/ARCHITECTURE-AND-VISION.md:238-242`）。
- **失败根因**：父层向子函数透传 `preStyle`（预先取好的样式）省的只是「缓存命中后的一次 WeakMap/函数查询」，而不是样式重算本身；角点计算、`boxOf` 与顺序去重削减动的是已经做过缓存的局部算术，占 `collect` 总账比例极小。作者当时的总结一针见血（根仓 `ARCHITECTURE-AND-VISION.md:242`）：**基线引用缓存命中率已极高，Clash `innerHTML` 重建的新节点首次级联与光栅化是主要本质工作量，局部对象/数组/键分配削减只动皮毛**。并立下规则：「不再批准无新数量级 trace 证据的样式键、WeakMap 键长、collect 局部透传、跨节点原型/共享缓存类优化提案」。
- **audit 准入前提**：遵守根仓同一条禁令在 audit 语境下的对应版：**不批准无真页 trace 量级证据的「实例收集局部透传 / 少建几个临时对象 / 参数少查一次表」式优化提案**；audit 削减 `collect` 的方式是**结构替代**——用保留态 IR 实例树（持久化节点对象 + 脏槽局部补丁）直接取代「每帧从 DOM 树遍历重新 `collect` 生成 item 数组」，目标是让稳定态 `collect` 这整个 pass 在 L1 槽位更新时**根本不执行（或仅处理 O(变更槽数) 的脏实例）**，并在报告中给出 `collectItemAllocs`（新建收集项对象数）和 `collectMs`（IR 等效收集阶段耗时）双双趋近 0 的实测数据，而不是在旧 collect 里抠几个局部算术调用。

#### B1-11 · PR #279 滚动段纹理偏移缓存（`__typoraEnableScrollLayerOffsetCache`，明确区别于 B5a）

- **机制定位**：B5a 是「跨 `fullCollect` 段身份认领 + 桶尺寸目标」，而 **#279 是「纯滚动帧对段内 item 做原地引用复用 + 把段缓存纹理沿纯垂直偏移平移贴回（`offsetRunCache`）」**（避免 `recollectOneScrollScope` 替换 item 后触发 `dropRunsContaining` 删段纹理重画），两者机制不同，必须单独记账、不可混称为 B5a。
- **实测数字证据**（PR #279 squash `1df773d` 合入主线**默认 OFF**；正式干净窗 A/B 报告根仓 `.team/work/perf/ab-scroll-offset-cache.md`，锁窗 2026-12-24 14:23:25–14:28:23，`windowValid=true`：外层 7/7（`drainTimedOut=false`、`preChromeCount=0`、`postChromeCount=0`、`lockCreatedByWrapper=true`、`lockHeldThroughout=true`、`lockExistsAfterRelease=false`、`scriptExitCode=0`）+ raw 4/4（`lockMissingDuringRunCount=0`（49 次检查）、`foreignChromeMax=0`、`contextsOpenAtEnd=0`、`pageErrorsTotal=0`）；n=8 对/轨迹 ABBA，全新 context，390×844）：
  - **正确性**：`engaged.ok=true`（OFF 16/16 flag=false 且 offsetHits=0；ON 16/16 flag=true 且 `offsetHits>0`），停稳像素 **8/8 对 `delta>4=0`、`maxDelta≤2`（1–2）、`rectDelta=0`**，`scrollTop`/`items`/`texts` 终态相等；`layoutDelta` 8/8 全 0（纯滚动确实 0 layout）。
  - **touch 轨迹（3s 定长驱动）**：`buildRunMs` **4.55→0.64ms**、legacy buildRun **244→35.5**（比 0.14，`beginLayer` 同比例降）、`drawMs` 比 **0.75**（5.27→3.88ms）、`drawCalls` 142.77→82.58、`runBuilds` 1.59→0.60；`offsetHits` 中位 **421.5/run**、`offsetBuilds` 58/run、无失效（inval 0）；但 **`collectMs` 3.03→3.50ms（比 1.13，反升 13%）**；FPS 比仅 **1.01** [0.980,1.041]（ON 胜 5/8）、墙钟比 **1.00**（3s 定长无信息量）；长步 `>25ms` 合计 25→9（−16）、`>40ms` 7→1（−6）。
  - **js 粗跳轨迹（64 点半正弦 `scrollTop=30+1070*sin(πs/63)`，行程精确 2139.34px）**：层构建总数（legacy + offset 构建）**ON 约 196 vs OFF 102**（ON `offsetBuilds` 中位 **171** + legacy 25，`offHits` 仅 **11/run**，`offsetEntryInvalidated` **88–91**）；`drawMs` 比 **1.21（慢 21%，0/8 对更低）**、`frameMs` 比 **1.13**（0/8 对更低）、`collectMs` 比 **1.03**、FPS 比 **0.99**（0.99 [0.947,1.025]，ON 胜 2/8）、墙钟比 **1.09（慢约 9%）**、`>25ms` 合计 **4→11（+7）**。
  - **参考与天花板限制**：干净窗 OFF 基线已达本机 headless ~50Hz rAF 上限（OFF touch **49.03fps**、OFF js **50fps**、native touch 50fps，p95 20.1ms，OFF `frameMs` 8.40/8.53ms 远低于 20ms 调度间隔）；native js 参考臂 **8/8 被 0.2px travel 容差剔除**（原生 `scrollTop` 取整 2140 vs 期望 2139.34，`nNativeAdjacent=0`），故 js 段无有效 native 配对参考。报告也证实当年「26.11fps」来自非干净窗（`preChromeCount=16`）不可作基线。
  - 历史实现曾踩过的坑（均已留档防复犯）：① 初版只保 item 引用不平移纹理会贴在旧屏幕坐标错画（`entry.region` 是烘焙时屏幕坐标，`drawLayer` 不自动随滚动平移，根仓 `HANDOVER-2026-12-24/02:78`）；② 测试脚本 `page.evaluate(fn, arg)` 参数解构写错导致行程只走 2 步 `travel=12`（`ab-scroll-offset-cache.md:91`）；③ touch 停稳截图前残余 fling 未停覆写 `scrollTop` 造成 25 万像素假差（`:92`）；④ CDP `SystemInfo.getProcessInfo` 漏 `crashpad-handler` 把自家进程误计为外来 Chrome（`:93`）。
  - **最终裁决**：按「主场景 FPS ≥1.10 或墙钟降 ≥8–10% 且另一轨迹不反向劣化」判据，收益 <5% 且 js 轨迹反向劣化 → **保持默认 OFF，不实现切默认 PR，记档止损**（代码与开关保留在 `c8b2f04` `src/page/scene.js:53`，默认 false）。
- **失败根因**：① 在「段缓存大 FBO 纹理」框架内做滚动复用，每次复用前要重新 collect 滚动子树到独立缓冲并逐项校验快照/样式/transform/clip 再 splice 替换，省下的 `buildRun` 在细滑时被 `collectMs +13%` 抵消一部分，且因 rAF 天花板看不到 FPS 转化；② 粗跳轨迹步幅大（~78px/步）时，偏移缓存里基于「细粒度连续平移」假设的条目大量失效，失效重建的 `offsetBuilds`（171）远超省下的 legacy build，「平移复用」退化成「更贵的重建 + 快照校验」，导致 drawMs 反慢 21%。
- **audit 准入前提**：
  - **滚动在 IR 中的本质是「视口/滚动容器变换偏移下的实例重定位与可见裁剪」，不是「静态段大纹理重烘/平移」**：保留态实例的位置本来就在实例数据里，容器滚动只改滚动容器的 viewport 偏移（视图矩阵或批次 uniform/实例相对偏移字段）+ 可见范围裁剪集更新；已驻留的可见实例**不需要重新 `collect`、不需要逐 item 快照比对、不需要重光栅任何段纹理**（未入视口的新实例按增量槽位补齐即可，入/出视口裁剪交给 draw 裁剪或实例批次裁剪）。这样 `collectMs` 不会因为滚动复用校验而 +13% 反升。
  - 若未来有人提「滚动 FBO 层平移缓存」或任何「段纹理偏移复用」变体，**准入前提**：① 先消除背景 `collect`/校验税（证明纯滚动期 `collectItemAllocs≈0`、无逐 item 快照比对）；② 必须**同时**跑细滑 touch 与粗跳（多档步幅 20/78/160px）轨迹，任何一档出现重建数反升 >20% 即判机制对步长敏感不合格；③ 在超过 20ms rAF 预算的负载或 GPU 真机上验证端到端 `drawMs`/帧间隔 p95 改善（不被 50Hz 天花板钳住），`windowValid=true` 且 native 等样本（native 轨迹取整规则事先对齐避免 0 样本剔除），两者轨迹均净正收益才准入。

#### B1-12 · Live Self-Warm 加载幕内真实 DOM 自采样预热（PR #248，未合并且止损）

- **实测数字证据**（报告原文根仓 `.team/work/perf/ab-live-self-warm-775fd09.md`，数据文件 `lsw-ab-result.json`/`lsw-ab-outer-meta.json`；汇总亦见根仓 `HANDOVER-2026-12-24/02-性能与质量历史定论防回潮档案.md:16-41`）：
  - 候选 commit `775fd09fe19f45b3cf7bb32454b6567e5b74fbf0`，实测合并树 `5ec10bc`（merge `e6b3f4f`），替代旧静态 `warm-manifest`：在 loading 幕撤除前用**当前设备真实字体与视口**对真实 DOM 自采样，预热文本度量（advances）、字形图集与 GL program，设分片预算（正式配置预算 **1200ms**）。正确性独立 QA 曾 **PASS**（npm 656/656、判定集 199/199、三臂 E2E 门禁时序合规——QA 报告明确只验正确性/静态门未跑计时）。
  - **正式计时 A/B 窗口完全有效**：`windowValid=true`，`lockCreatedByWrapper=true`、`lockHeldThroughoutOuterRun=true`、`lockExistsAfterRelease=false`（释放后不存在）、`scriptExitCode=0`、`preChromeCount=0`、`postChromeCount=0`，正式 **n=16 对 ABBA 交错样本**（`warmFirst` 8 true / 8 false 平衡），每对全新 `browser.newContext()` 用完即 `ctx.close()`，`pageErrors` 全 0。Engaged：16/16 开臂 `prewarm status=done`、`textMeasured=56`、`glyphCalls=4`、`glProgramsWarmed=7`、`budgetExceeded=false`；关臂全 0/disabled。
  - **实测四项负结果**：
    1. **揭幕净变慢**：`loadingRemovedAt` 中位 **524.6ms（开）vs 460.35ms（关）**，逐对配对多耗中位 **`+54.65ms`**（16 对中 15 对开臂更晚；剔两端离群后其余 14 对全部慢 +27.5~+96.4ms）；幕内预热自身耗时中位 **347.9ms**。
    2. **撤幕后滚动更卡**（40 步共滚 400px burst）：`burstElapsedMs` 配对中位比 **1.021（慢 2.10%，开臂胜率仅 12.5%，2/16）**；`stepIntervalDtP95Ms` 配对比 **1.03501（慢 3.50%，胜率 6.25%，1/16）**；`dtMax` 中位 **26.9ms vs 20.15ms**；**`>25ms` 长步合计开臂 14 次 vs 关臂 0 次**（关臂 16 个 burst `dtMax` 全在 18.4–21.6ms，开臂 14/16 个 burst 出现 25.4–29.2ms 长步）；`lastFrame` 中位 2.85 vs 2.65ms；**`dLayouts` 开臂 16/16 对恒为 1，关臂 16/16 对恒为 0**（基线有 `SCROLL-PAINT-1` 纯滚动 0 layout，开臂每次 burst 恒多 1 次 layout）。
    3. **确定性像素差**：加静置 4 tick 后，**16/16 对 `pixelDiff` 精确恒等于 26,160 像素**（min=max=26160，占 390×844 画布 329,160 像素的 **7.95%**），与 AB/BA 顺序、burst 耗时无关（注：报告诚实注明未存两臂 PNG/`maxDelta`，具体是亚像素相位还是字形边缘参数差属机制推断未拆像素实锤，但 16/16 恒定像素差本身是实锤测量值）。
  - **处理**：PR #248 按铁律关闭未合并；PR #249 把旧 warm-manifest 和整个加载 prewarm 层一并删除。
- **失败根因**（三条完整闭环，根仓 `02:36-39`）：
  1. **预算只防单帧卡死不省总工作量**：把同样多的预热工作切片摊到多帧，总 CPU 活一点没少（还额外做了 56 条全量 DFS 预采含非首屏急需项）；揭幕门禁要等预热收尾，故揭幕净晚 +54.65ms（预热本身耗 347.9ms，重叠 loading 最小展示窗口后仍净慢 54.65ms）。
  2. **暖的不一定用得上 + 预灌改变共享缓存状态**：滚动 400px 新入视野的卡片大部分不在前 56 条 DFS 样本里，滚动时照样现场度量；同时 `textRegistry.preload` 预灌 `advances` 与 `scene.warmGlyphs` 预烘图集改变了共享缓存状态，导致 burst 首次读取恒多 1 次补 layout（`dLayouts` 16/16=1）并伴生 14 次 >25ms 长步（基线关臂 `SCROLL-PAINT-1` 下是 0 layout、0 长步）。
  3. **预热产物与按需产物不等价**：恒 26,160 像素差与 `dLayouts` 恒 1 相互印证预灌度量/行高或预热字形参数与正式按需路径存在固定细微差异；而 QA 用的是 `inkMass=0.15` 容差与 DOM/状态断言，**没做开/关两臂同场景停稳逐像素对拍**，所以「QA PASS」与「恒定 26,160 像素差」不冲突——这是「质量 QA 过 ≠ 性能不反噬 ≠ 像素零副作用」的经典案例。
- **audit 准入前提（防回潮三铁律，任何启动期预热提案必须同时满足才可立项）**：
  1. **逐像素一致性先行**：预灌度量/字形/样式产物与按需路径产物在同一构建、同一设备字体/视口下做停稳内部两臂逐像素对拍，必须达 `delta>4=0 / maxDelta≤2`（且几何盒差 ≤0.5px、`kernel_step` 计数与缓存状态增量可解释），**严禁仅凭 `inkMass≤0.15` 容差门放行预热**；
  2. **只暖首帧确定必需的极小精确集合**：按 IR 首帧挂载清单（具体 `styleId`/`glyphId`/`fontId` 集合）精确列举暖集，禁止「DFS 前 N 个节点」盲采；若预热不减少后续按需 miss（用缓存 miss 增量证明），直接否决；
  3. **干净窗证明「揭幕/可用总时刻」净减少且撤幕后零副作用**：在 `windowValid=true`（满足 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §4.3 全套）下配对比较「用户点击可用/loading 撤除时刻」净减少（而不是只看 loading 幕内完成率或 `budgetExceeded=false`），且撤幕后首个 burst `dLayouts` 增量必须为 0、`>25ms` 长步不得多于基线、滚动 `dtP95` 配对比 ≤1.0。三条任一不过 → 一律不立项。**audit 默认架构（离线 IR + 预编译字体度量表 + 首帧按需图集）本身就不依赖加载期自采样预热**。

#### B1-13 · 旧静态 `warm-manifest` 与加载期 prewarm 层（`763/763` 预热协议前提已失效）

- **实测数字证据与删除事实**：
  - 旧 `warm-manifest`（如 `clash-royale.json` 曾达 **658,761 B**（`B18-elixir-miss-rootcause.md:5`）至 **655,982 B**（`B18-step2d-rerun-timing-report-d4c580b.md:7`，754 entries / 4,994,920 B / 7 states / 323 variants）），启动 prewarm 计划项 **763/763**（7 warm 请求 + 变体 warm 合计 763 项口径），预算经历 1200/2500 后提到 **5000ms full**（`B18-step2d...d4c580b.md:11,42`）。
  - 正式 B18 报告中 prewarm 实测耗时：precheck **2392.2ms**，transition 各轮 **2128–2486.7ms**，steady 各轮 **1790.8–2809.1ms**（`B18-step2d...d4c580b.md:42-47`）；根仓 `docs/ARCHITECTURE-AND-VISION.md:90` 早期记录运行期预热需 **3.2–4.7s**。`V2_P3_CURSOR_MAX_MS` 若从 100ms 压到 5ms 会使预热掉 `763→759` 撞爆 5000ms 预算（typo `docs/PERFORMANCE.md:16`）——说明预热工作量对预算硬顶高度敏感。
  - 平台副作用：静态 manifest 与真机字体/视口绑定不匹配；在微信小游戏真机上按相对 URL 请求 `warm-manifest.json` 走 `wx.request` 报 **`invalid url`** 请求报错（根仓 `docs/ARCHITECTURE-AND-VISION.md:267`「真机 `invalid url` 根因代码根除」与 `06:109` console 过滤串含 `warm-manifest` 实证）；elixir-row 变体在 manifest 预热后 live 仍 0 hits/10 misses（见 B1-17 伪元素不一致）。
  - **删除实证（【代码实证】`git show --stat c335c73` 核对）**：2026-12-24 PR #249（squash `c335c73`）**彻底删除加载期 prewarm 层与 warm-manifest 路线**：`src/page/prewarm.js`（删 1243 行）、`tools/emit-warm-manifest.mjs`（删 616 行）、`tools/warm-manifests/clash-royale.json`、`tools/template-gate.mjs`（删 1111 行），连带删除 `test/prewarm.test.mjs`、`test/p0-prewarm-style-context.test.mjs`、`test/computed-content-cache.test.mjs` 与 6 组已证伪默认 off 实验代码（CCC/CASC-1/B5a/CSM-1/R-IMG-1/HFLUSH-1），web 与微信启动均 **0 个 `warm-manifest` 网络请求**（根仓 `ARCHITECTURE-AND-VISION.md:265-267`）。`package.json` 的 `check:template-gate` script 同步删除（当前 `package.json` scripts 无该项已核）。
  - **协议前提失效结论**：B18 旧计时门协议中硬要求的「**prewarm `status=done`、预算 ≤5000ms、`budgetExceeded=false`、`prewarm 763/763`、763/763、`template-gate` 23 项/预算门**」在 `c8b2f04` 上**已无对应实现与文件，原协议前提已彻底失效**——未来若跑 B18 类门而直接把「763/763 PASS」写进验收条件，会因永远拿不到 763 而卡死或被人为伪造 mock 值洗绿；必须显式废止该前提（audit 自有 harness 不用它）。
- **失败根因**：把「特定机器、特定视口、特定字体下离线采集的静态 DOM 模板清单」硬塞给「每台真实设备、不同视口、不同字体状态」的运行期：跨设备命中不一致（还要维护 655KB manifest 下载/解析与秒级预计算），且预热与按需路径在伪元素、样式上下文等细节上容易错位；即使 763/763 全 warm 完，实测冷首切缓存命中率依然低（CCC 冷命中 15%，模板 live 命中也受结构与资格门限制），投入产出比为负。
- **audit 准入前提（为什么不恢复 prewarm / manifest 预热 / TemplateCache）**：
  - **不恢复任何形式的启动期 `warm-manifest`、prewarm 分片控制器（P0–P4 stage）、`warmTemplateFrame` 批量预热游标、`763/763` 或 `template-gate` 式预热数量硬门**。audit 把「预热」严格限定为**加载离线预生成的声明式数据**（读取分包内 IR 二进制/字体度量表字节并建立 TypedArray 视图映射），这个过程**不跑布局求解 `kernel_step`、不执行 `measureText` 批量测量、不预光栅字形位图**，因此不存在「预热数量完成率」「预热预算超限截断」这类概念。
  - 离线烘焙数据进包必须是**纯声明式 schema**（模板记录、整数样式表、字符串池、字体 advance 定点表）并带 `irFormatVersion` + `fontDataHash` + `engineHash` 头校验，**严禁 dump 带 NodeId/wasm 内存指针的快照硬灌**（根仓 `ARCHITECTURE-AND-VISION.md:90` B3 红线）；加载时版本不符直接拒表并按按需路径计算（不崩溃、不盲用旧表）。
  - 运行时字形位图与纹理遵循「按需光栅 + 有界 LRU + 图集局部条带上传」，不为「追求预热完成率」在首屏前预烘几千个可能用不到的字形——LSW 的 26,160 像素差和 dLayouts=1 已证明盲灌缓存会破坏按需路径不变量。

#### B1-14 · PR #210 子树 canonical 长串 + NodeId 转移/旧盒恢复 + L3 collect replay（`305418b`，未合并关闭）

- **实测数字证据**（报告原文根仓 `.team/work/perf/phase1-ab-report-305418b.md`；总结亦见根仓 `docs/ARCHITECTURE-AND-VISION.md:106-107`）：
  - 候选 `305418b1b46bbd6ede5801fc298bc3c718b4df2a`（基点 `48bcfdc`），开关 `__typoraEnablePipelineReuse`；窗口 `--cold-runs 15 --steady-target 30 --interleave pair`。
  - **窗口有效性诚实标注**：该轮 `windowValid=false`（唯一失败项为 `post-window` 吞吐探针 `maxDev=37.1% > 25%`，`probesPass=false`；pre-lock 经 1 次重试后 17.1% PASS，锁内 preWindow 21.4% PASS，负载全 `<60%`（最大 22.31%），样本全满冷 15/15、稳 30/30、零剔除，`scriptExitCode=1` 因正确性/性能门 FAIL）。即它是「**非干净有效窗但失败幅度极大且方向一致 + 独立正确性逐 bit FAIL**」的否决案例，引用时必须注明 `windowValid=false` 而非冒充有效窗。
  - **性能读数（on vs off）**：四块峰值中位全部大幅变慢——冷卡组 **133.4→199.7ms（慢 49.7%）**、冷对战 **64.1→81.9ms（慢 27.8%）**、稳卡组 **108.4→116.75ms（慢 7.7%）**、稳对战 **45.75→63.9ms（慢 39.7%）**；50/33/16.7 设计目标全未达。
  - **缓存命中与正确性**：L1 命中率仅 **3.77%**（`parentSig` 读写时点错位导致算出键对不上）；独立正确性对拍 **20 个 checkpoint 中 18 个逐字节相等、2 个 `deck-c3`（第 3 次回环卡组）出现确定性 `≤0.0001220703125px`（`2⁻¹³` px，f32 ULP 级）盒/行浮点差异**，按逐 bit 契约判 `correctnessPass=false`；缓存活动证明 on 确实执行了（stores 2865 / hits 1710，非假开关）。
  - **结局**：关闭不合并、未合入主线；明确立规「禁止再走每次拼接整子树 JSON/canonical 长串做键或 JS 重放 collect 列表替代直接 collect 路线」（根仓 `ARCHITECTURE-AND-VISION.md:107`）。
- **失败根因**：
  1. **键比工作还贵**：为判断子树能否复用，每次都要对整棵子树拼 canonical/JSON 长串，键序列化本身的开销甚至超过重排子树；
  2. **键时点错位与键域不全**：`parentSig` 读写时点错位使 L1 命中只有 3.77%，且键未完整包含父/祖先外部约束（存在 P1 错误复用其它约束子树的风险）；
  3. **replay 重绑成本倒挂与浮点顺序改变**：复用路径要把旧节点 NodeId 转移映射、恢复旧盒快照、再用 JS 重放 collect 列表重建绘制项，重绑开销比直接 `collect` 更高（`collectMs` 因 canonical 与重绑倒挂上升），且绕开原管线改变了浮点计算/加和顺序，引入 `2⁻¹³`px 的 f32 ULP 差，撞碎「与 Full oracle 逐 bit 一致」铁律。
- **audit 准入前提**：
  - **IR 永不以「整子树 canonical/JSON 长串」作为缓存或复用键**，也**绝不用「JS 重放旧 collect 列表」生成绘制数据**。IR 模板复用的合法性由**离线编译期证明**：同一个 `templateId` 的所有实例具有**完全相同的节点拓扑、静态样式与布局参数结构**，实例间只有编译期声明的槽位值不同——运行期判断两个实例能否共用模板只需比较一个**整数 `templateId`（`Uint32`）**，O(1) 一次整数比较，零字符串键。
  - 若某实例存在「父/祖先动态外部约束」（如父容器宽度、根字号、主题变量、媒体查询环境）影响几何，IR 把这些约束显式列为模板的**受管上下文槽参数**（编译期已知维度），复用时只比较这几个上下文整数/定点参数是否相等；凡含未建模的外部选择器约束（`:has()` 跨子树感知等）的组件**不进入纯几何模板复用**（显式标动态槽或走局部求解），不靠运行期补拼长签名防错命中。
  - 几何盒必须由布局求解器按**确定性统一顺序**直接求解输出，禁止「恢复历史旧盒快照」绕过求解造成浮点路径分叉；与 Full 参考的一致性检验用显式测试（增量 vs Full 同 session 或同 IR 全量 oracle 对拍，允许严格一致的浮点计算顺序保证逐 bit/精确相等），不在生产路径为绕过求解而恢复旧盒。

#### B1-15 · Auto-Prefab 运行期原型内容缓存（未立项，探针实证止损）

- **实测数字证据**（报告原文根仓 `.team/work/probe/prefab-coverage-empirical.md`，基线 `09bf7c3`；结论同步根仓 `docs/ARCHITECTURE-AND-VISION.md:198-199`）：
  - 非计时安全过滤实证（Clash 卡组可见节点 **266 个**，游戏 CSS 文本选择器 570 条做 `el.matches()`）：命中含后代/子代/兄弟组合符规则（combo）的节点 **215 个（80.8%）**；`dyn`（hover/active/focus 等）1 个（0.4%）、`inlineVar`（inline 非空或 `--var`）31 个（11.7%）、`struct/attr/pseudo/overlay` 均 0；去重后 **7 条全过安全节点只有 42 个，占 15.8%**（247 条排除项去重后共排除 224 个节点）。
  - 折算级联收益池：当时级联基数约冷 18–20ms、稳 14–16ms，42 个安全节点多为便宜叶子（cost/name 等），按节点数上限折算 `15.8% × 18–20ms ≈ ≤3.2ms`，按叶子权重折减后现实约 **1–2ms**（稳 1–2.5ms），远低于 **10ms** 立项门槛。
  - 双键命中率模拟：**键 A**（父 computed 引用为外层键）在 DOM `innerHTML` 全清重建后父引用全换新，**命中率 = 0%**；**键 B**（父继承签名 + tagClass + inlineKey + 环境整数）稳态命中虽可近 100%，但组合符规则证明必须把「祖先链类集 + 兄弟序位 + 属性集」纳入签名才能安全 → 回到长键拼串税（参照 metaOf 8ms/229 条量级），而池子仍只有 15.8%，**净收益为负**。
  - 报告限制诚实记录：boxhead 两臂因构建页 boot 相对路径服务根未对齐未就绪（原版臂仅 3 可见节点），未计入主表；耗时权重是节点数上限 + 叶子折减的静态折算（非逐节点计时），但 15.8% vs 80.8% 的节点结构比稳健支持止损结论。
- **失败根因**：原静态设想以为「纯 class 无 inline 就能覆盖 70–85% 节点」，实测忽略了**后代组合选择器**（`.card .cost` 这类规则使卡内几乎所有子节点都依赖祖先类与结构）：子节点的最终样式依赖父链类名/层级/兄弟位置，按单个节点局部信息建安全键要么漏维错命中（风险），要么把祖先信息拼进键（回到长键成本），最后只剩 15.8% 本就便宜的叶子可缓存。
- **audit 准入前提**：**不做运行期「原型节点内容筛选缓存」**。audit 的对应能力是**离线编译期组件模板预编译**，两者有本质区别、不要混淆：
  - 离线编译期可以**不受运行期耗时约束地完整解析后代/兄弟选择器**：在离线完整样本 DOM/组件实例树（或离线规则推导器）上算出模板中每个节点在**给定模板上下文类**下的确定样式，把「组合符规则影响」在编译期展开进模板的局部样式规则/变体表——不需要在运行期靠 7 条排除规则筛出 15.8% 的小池子。
  - 前提与准入：① 离线预计算只覆盖「选择器依赖闭包在编译期可证明闭合」的样式；凡命中 `:has()`、运行时动态祖先 class、跨组件兄弟组合等无法离线证明闭合的选择器，该属性/节点显式标为**动态槽或桥接动态样式依赖**（运行期按依赖图精确失效，不靠七条猜测性排除凑安全）；② 离线预计算结果以整数样式表 ID 索引（无运行期键拼串）；③ 离线编译规则闭包的正确性用「真实页面动态切换类/状态对拍 Chrome computed style 与像素」验证，发现未覆盖选择器即把对应选择器列入依赖追踪，不靠运行期缓存命中率事后兜底。

#### B1-16 · Style Sharing Cache（按命中规则序列 + 父 computed 共享 + 内联共享深冻结 `_computed` 引用）

- **实测数字证据**（报告原文根仓 `.team/work/probe/style-share/style-share-report.md`，基线 `eb90fb9`，仓外插桩内存 serve，served sha256 与仓外文件核对一致；结论同步根仓 `docs/ARCHITECTURE-AND-VISION.md:234-236`）：
  - 键设计：一级键 = 父 computed 身份 id（WeakMap 自增，无父=0）+ `ACTIVE_RULES_VERSION` + `FIRST_LINE_RULES_VERSION` + 内联确定性小串；命中后二级精验 = 有序命中规则 `cascadeOrder` position 序列（含 important 标记，跳过媒体/容器不匹配项）全等才共享；精验不等记 bypass 走全量 `resolveComputedStyleBase`；共享值**递归 `Object.freeze` 深冻结**后写入 `node._computed`。
  - **命中率与 bypass（三 rep 逐字一致）**：
    - 冷首切 标题→卡组：**493 calls → hits 80 / misses 205 / bypass 208，命中率 16.2%**（bypass 占 42.2%）；
    - 冷切 卡组→对战：**497 calls → hits 199 / misses 74 / bypass 224，命中率 40.0%**（bypass 占 45.1%）；
    - 稳态两窗（对战→卡组、卡组→对战）：**未测得**——原因是探针脚本点击 `#quit-battle-btn` 时该按钮在战斗中不可见、点击落空，快照实为对战续帧（`delta=0`）。报告明确这是**脚本可达性缺口，不是机制结论**，不能拿未测到的稳态命中率当高或当低。
  - **等价与安全性正面数据**：双臂五窗三 rep 布局盒 **`boxesHash` 15/15 全等**（四舍五入千分位序列）；标题窗像素 `diffPixels=0`；卡组冷窗 OFF/ON 差 672–758px（0.20–0.23%，maxDiff=1）与臂内自差（507–765px）同量级；深冻结共享 0 写入异常、双臂三 rep `pageerror` 全 0。
  - **计时缺失（诚实声明）**：冻结时钟下 `lastFrame.prepMs` 恒 null / `layoutMs` 恒 0，**本轮无 `prepMs` 计时读数**，不冒充有计时收益；但 calls 代理已显示 493 次调用中 80 次命中还要付每 call 键构建 + 精验重扫（`candidateRules + matches + cascadeOrder`）和逾 42% bypass 全量成本，池子不值正式立项。
  - 裁决：与 Auto-Prefab 一并列入止损防回潮清单，不做运行期跨节点 `_computed` 内容共享实验（根仓 `ARCHITECTURE-AND-VISION.md:235-236`）。
- **失败根因**：① 一级键只用「父 computed 身份 + 内联串」区分度太粗，把规则命中集不同的兄弟/同父异类节点聚进同一桶，精验后 **42–45% 被 bypass**；② 建一级键和做二级精验仍然要跑 `candidateRules`/`matches` 并构造有序 `cascadeOrder` 序列——**级联最耗时的「找候选 + 匹配选择器」已经做掉了**，共享命中后只跳过最后的 `applyEntries` 展开一段，省的是小头、付的是全键与精验成本；③ 父 computed 身份在重算换引用时也换 id，稳态原地更新场景命中率更脆弱（恰未测到）。
- **audit 准入前提**：
  - **不做运行期「有序命中规则序列精验 + 共享 `_computed`」缓存**。同时吸收该探针给出的**正面安全结论**：「深冻结/不可变的共享样式快照引用本身在布局与渲染下游是安全的（boxesHash 15/15 全等、0 写入异常）」——audit 借鉴这个结论，但把共享对象从「运行期现算后 freeze 的 JS `_computed` 对象」改为**编译期生成的只读列式样式表（TypedArray/整数常量池，天然不可变无需运行时 freeze）**，实例按整数 `styleId` 引用它。
  - 样式变化的动态部分用**实例级覆盖层**（在实例数据区存少量覆盖属性值/覆盖槽索引，布局/绘制读取时「先看实例覆盖槽有没有值、无值直接读共享只读样式表对应偏移」——O(1) 两个整数读，无需深拷贝/深冻结 `_computed`，也无需跑规则序列精验）；覆盖槽越界或组合爆炸时直接回退为该实例单独建一份紧凑样式记录，不建跨实例内容哈希大 Map。准入任何新的运行期样式共享机制的前提与 B1-03 CCC 相同：先证明建键+精验成本占总成本 <10% 且冷命中 ≥85%、干净窗 `windowValid=true` 端到端净收益为正。

#### B1-17 · Rust warm TemplateCache（跨会话内核布局模板缓存与 warm 管线）——为何已死接线且不再恢复

- **实测数字证据与代码现状**（综合 B18 报告与 `c8b2f04` 代码审计，Part A A8 已逐项列行号）：
  1. **规模、预热耗时与固定成本**：模板 warm 规模达 **754 entries / 4,994,920 B（约 5MB）/ 7 states / 323 variants**（B18 正式报告 `B18-step2d-rerun-timing-report-d4c580b.md:53`），加载期 prewarm 总体实测 **1.8–2.8s**（同报告 `:42-47`）且必须靠 `V2_P3_CURSOR_MAX_MS=100` 分片游标保 5000ms 预算（压到 5ms 掉 763→759，`docs/PERFORMANCE.md:16`）。即使 `prewarm` 做到 **763/763**、模板 entries 全暖，冷首切命中模板后依旧「整屏重建」（见下收益上限）。
  2. **warm 与 live 结构不对齐导致整类模板 0 命中**（`B18-elixir-miss-rootcause.md`）：manifest 构建模板树显式跳过 `_pseudo` 伪元素节点，live `buildRequest` 却把 10 个 `i::after` 伪元素作为真实子树节点发给内核（子树根节点数 **95 vs 105**）；且这 10 个伪元素 `position:absolute` 属于 out-of-flow，使 live `.elixir-row` 的 `subtree_has_out_of_flow` 为 true，`cache_lookup` 的 relative 资格门（报告引旧版 `cache.rs:433-453,531`；`c8b2f04` 现行 live 模板探测 `if relative && is_live && !disabled && v2_template::has_entries()` 在 **`layout-kernel/src/layout/cache.rs:763`** 已核对）把 `relative=false` 的 live 子树**直接挡在模板探测之外** → elixir-row 稳态事件实测 **0 hits / 10 misses（`reflow=84`）**；仅把探测根改到无伪元素的 `.elixir-orb`（`rootIndex 36→37`）后真实 Chrome 复验变为 **3 hits / 0 misses（`reflow=74`）**——证明根选错一个伪元素/脱流后代就全军覆没。
  3. **命中收益上限已被正式裁决降为「观察指标」**：用户 2026-12-22 校准裁决（根仓 `.team/work/perf/B18-gate-threshold-recalibration-20261222.md:10`）将模板命中 trace（deck/battle ≤4ms）**降为观察指标、不作 PASS/FAIL**，原因是「命中仍走整屏重建，仅 wasm 6.4ms（归一化 **5.22ms**）已大于门 4，现架构下不可达」；`d4c580b` 报告实测 deck 命中帧纯 wasm 归一化仍 **4.99ms > 4ms**（`B18-step2d...d4c580b.md:17`）。Rust 内部插桩（`B18-wasm-fixedcost-split-50e8605.md:15-16`）进一步显示 deck 320-upsert 帧 wasm 内部最大头是 **layout 求解（49.6%）与 ops 解码/应用（36.6%）**，template 查找/恢复只占 ~7.4%（`fast_key 200µs + probe 89µs + restore 164µs`）——模板命中只是省一部分重复求解，**插/删节点事务应用、ops 解码与整屏输出重建一点没省**，所以「模板命中率高」不等于「切屏 frameMs 低」。
  4. **当前 `c8b2f04` 已死接线**（Part A A8 完整行号链）：`c335c73` 删掉 `src/page/prewarm.js` 与 manifest 后，`boot.js:1456` `v2TemplateWarmController` 恒为 `null` 从未实例化（`createV2TemplateWarmController` 在 `boot.js:405` 定义但只被 `test/template-warm.test.mjs:3` 引用），`boot.js:1454-1455` 两个 replay/cancel hook 恒 null → 生产从不调用 `kernel.warmTemplateFrame`（`wasm-kernel.js:6523`）→ Rust `TEMPLATE_CACHE`（`v2_template.rs:263`）`entries` 恒空、`has_entries()`（`v2_template.rs:296-298`）恒 false → `cache.rs:763` live 探测被短路（`templateHits=0`）→ `lastTemplateStats.entries` 恒 0 → `DeckOps8` `eventFastPathTemplateReady()`（`wasm-kernel.js:5398`）恒 false，`tryLayoutDeltaEventFastPath`（`:5500`）恒返回 `null` 回退通用 Delta，且 `:5457-5499` 的 40 余行字段比对排在 `:5500` 死门之前每次白跑。

- **失败根因总结**：① warm 树与 live 树生成规则不一致（伪元素跳过 vs 保留、out-of-flow 使 `relative` 资格失效）导致模板缓存的「键域」在编译/预热端与运行端分裂；② 命中模板的收益被「ops 事务解码应用 + 整屏输出重建」封顶（连纯 wasm 都超过 4ms），不值得为它做秒级预热与 5MB 内存驻留；③ 当外部产品方向否决启动期 prewarm 并删除 prewarm 层后，TemplateCache 失去了唯一 warm 生产者，却还残留着消费者与单测——形成典型的**上游机制被砍、下游死接线未清理**架构腐化。
- **audit 准入前提（明确：不恢复 Rust warm TemplateCache / `warmTemplateFrame` 管线）**：
  - **不恢复 Rust `TemplateCache` 的 warm 预热（不重新引入 `warmTemplateFrame`、`warm-manifest`、P3 模板游标、`763` 预热门或 `template-gate`）**，也不以「预热完成率/模板命中率」作为任何 audit 里程碑的性能硬门（命中率仅作诊断计数，硬门只看整帧耗时、总墙钟与真实工作量计数）。若未来「组件模板复用」在 audit 自己的 IR 布局层实现，也必须满足以下四条**结构前提**，否则不做：
    1. **同一 IR 树模型生成离线模板与运行实例，绝不搞两套结构构造器**（杜绝「manifest 跳伪元素、live 带伪元素」这类根源不一致）：IR 中的伪元素若是显式布局节点就两边同样编入 IR 模板（或两边都不编，由绘制层伪元素实例槽处理）；模板资格判定只依赖 IR 自身明确的布局属性（如不含 out-of-flow 后代、固定宽度/受管约束），离线编译与运行时实例使用**同一个资格函数**计算，并用单元测试对随机模板 fuzz 断言「离线认为 eligible ⇔ 运行时认为 eligible 100% 一致」。
    2. **离线预解析模板参数，不做启动期 wasm warm 跑布局**：IR 模板的几何骨架在离线阶段（Editor 预编译期）算好并作为**只读几何表**写进 IR 数据（或只写模板结构整数表运行期首次挂载求解一次后驻留于 IR 实例布局缓存），加载时不为填充缓存而对 754 个虚拟树反复调 wasm `kernel_step` 求 warm。
    3. **复用必须减少整屏/整块输出工作，而不只是减少某个子树求解**：命中模板时直接产出该组件已知的实例几何写入实例变换/槽位字段（或局部槽位偏移），避免「命中后仍对全屏 409 boxes 重走一遍物化输出」把收益吃光；每条复用路径实现时**第一行就放最便宜的总开关/可用性计数门**，严禁把死门放在字段深比较之后（吸取 `wasm-kernel.js:5457-5500` 教训），无 warm/未命中快速回退且每次路径切换有计数可审计。
    4. **严格等价与干净窗 A/B 双门**：增量/模板路径与 IR 自身 Full 参考 oracle 在固定输入序列下几何逐值一致（跨管线对 Chrome 按 ≤0.5px 盒与像素门），并在 `windowValid=true` 干净窗单变量 A/B 证明冷、稳切屏 `frameMs` 与 `wallToSettled` 均净正收益（至少 ≥5% 且无冷块回退）；连续两轮不达标则**连同其单测专用孤儿代码与生产死调用分支一起删净**——不留「生产永不触发、单测还在绿」的僵尸模块。

---

### B2. 补充防回潮项（本轮核对中确认但未列入上面 17 个主项的小项）

以下小项同样已有实测否决记录，列出防止后续误入：

| 小项 | 实测证据与出处 | 否决根因 | audit 规避口径 |
|---|---|---|---|
| 字体度量按 `font+spacing+variant` 分 2D 画布池消除 `ctx.font` 切换 | `docs/WX-PERFORMANCE.md:30`：为消除 `ctx.font` 切换尝试分画布池，实测 `measure` 仍 **约 120ms、无净收益，已回退**（同一上下文背景为 brick 启动 measure ~100–118ms） | 首屏文本度量贵在每个唯一 `(font,text)` 首次字形整形本身（Skia/字体栅格化首次整形），不在 JS 切 `ctx.font` 字符串赋值 | 不从「建一堆 measure canvas 分池」入手省度量；用离线 advance 表 + 首次单字整形缓存消除逐句 `measureText` 调用次数 |
| 手写 `styleCompactKeyOf` 字符串拼接替代原生 `JSON.stringify`（批一 #211 内实证） | 根仓 `docs/ARCHITECTURE-AND-VISION.md:62`：批一明确 `styleCompactKeyOf` 单趟收集 + **原生 stringify**（**V8 手工拼串实测更慢已弃用**） | V8 对原生 `JSON.stringify` 有 C++ 内部优化，JS 层循环 `+=` 拼长字符串产生 ConsString 链与多次内存分配，反而更慢 | IR 不在运行期拼样式键字符串，从根上不存在 `JSON.stringify` 与手工拼串之争 |
| 启动「下一个界面预烘」（早期 `__typoraDisableNextScreenWarmup` 设想/SDF 混合预热） | `docs/PERFORMANCE.md:341` 把「新文本度量 + 新字图集烘焙移出首帧」列为下一切口预估（SDF 已于 `d4c580b` 删除，位图为唯一路径，`PERFORMANCE.md:9`）且 Live Self-Warm 已用干净窗实证启动/加载预灌负收益 | 字形 SDF 混合原型在 24–96px 单字烘光栅 1.8–19.5ms/字（`PERFORMANCE.md:88,318`），同步首帧烘新字必出毛刺；**SDF 已被彻底删除无回退死代码，严禁复活** | **audit 字形只用位图路径（与画质铁律一致）**，不做 SDF 回退、不做启动批量字形预烘；冷挂载新字用局部图集条带增量上传 + 首帧最小必需字集控制峰值 |

---

### B3. 正面对照：为什么只有 B5c、FSM-1、SCROLL-PAINT-1 活下来并默认开启

对比 17 个失败/止损项，理解**少数成功的默认开优化**为什么成功，是防止 audit 走错路的最有效指南。当前 `c8b2f04` 默认开启的底座是 **B5c + FSM-1 + SCROLL-PAINT-1**（根仓 `docs/ARCHITECTURE-AND-VISION.md:265-267`）：

| 成功项（默认开） | 做法与作用机制 | 正式 A/B 实测收益（`windowValid=true`） | 成功共性（与失败项的本质区别） |
|---|---|---|---|
| **B5c**（`#216` squash `40fe8ea`，`renderer.js` 绘制快切口） | `setClip` 无变化时快路径跳过重画圆角 stencil 遮罩 + `endLayer` 无新写时跳过冗余全屏 MSAA resolve（`src/gl/renderer.js:4462-4466` 与 `:4281-4291` 代码可见，回退开关 `__typoraDisableSetClipFastpath` / `__typoraDisableEndLayerResolveDedup` 默认开保留） | B5c 单变量正式 A/B（`windowValid=true`，根仓 `docs/ARCHITECTURE-AND-VISION.md:120`）：冷卡组 **−2.06%（配对比 0.98）**、稳卡组 **−2.88%（0.97）**、冷对战 0.994、稳对战 0.9956，四块峰值 `drawMs` **全部下降**（−1.5/−0.9/−0.6/−0.35ms），**heap 差 0 MiB**、canonical 20/20 逐 bit PASS | **纯消除重复执行的 GPU/状态副作用，不引入任何新的缓存键、哈希表或对象分配**；每次检查只是比较引用/整数 serial，省下的却是实打实的 GL draw/resolve pass |
| **FSM-1**（`#221` squash `690371c`，`fontSignatureOf` 纯函数记忆化） | 纯函数 `fontSignatureOf` 分层 Map 零长键记忆化：外层原始 `fontFamily` 字符串 Map（零拼串）、内层 19 个原语/有限数守卫字段编码、二见惰性准入与容量上限、**不缓存会话 `id`**（`src/text/font-signature.js:794-796` 默认开可见） | FSM-1 正式单变量 A/B（`windowValid=true`，根仓 `ARCHITECTURE-AND-VISION.md:124`）：冷卡组 **101.9→93.5ms（−8.24%，配对比 0.92）**、冷对战 **49.3→46.4ms（−5.88%，0.95）**、稳卡组 **77.4→66.6ms（−13.95%，0.88 全部 30 对 <1）**、稳对战 **33.8→32.1ms（−5.03%，达 ≤33ms 目标）**；冷 `row.t` −8.2ms、稳卡组 −9.35ms，heap 仅 +0.04MiB | 缓存对象是**纯函数有限参数输入**（`fontFamily` 与固定字段，域天然小而稳定、跨 innerHTML 重建不变），不依赖新 DOM 节点对象身份，也不是每个节点内容千变万化的长样式对象；准入有界（二见准入 + 上限）防一次性输入污染缓存 |
| **SCROLL-PAINT-1**（`#246` squash `84a212b`） | `scrollTop`/`scrollLeft` 纯偏移 setter 默认从 `markDirty('layout')` 改 `markDirty('paint')`（保留 setter 前置 `flushLayout()` 钳位与回退开关）——**纯滚动不改变容器内容尺寸，本来就不该触发几何布局** | 干净持锁 A/B（两臂对称 40 步各 40 paint，`layout` **40→0**，根仓 `ARCHITECTURE-AND-VISION.md:263`）：plain 滚动帧中位 **1.50→1.05ms（配对比 0.714，胜率 100%）**、sticky **1.60→1.10ms（0.706，胜率 100%）**，idle 不回退、像素 `diffPixels=0` | **语义级消工**：直接从根上取消了一类本来就不必要的完整管线 pass（几何 layout），不是加缓存复用旧结果，也没有新增任何签名计算；改动前后像素 `diffPixels=0` 铁证无副作用 |

**三条成功共性提炼成 audit 架构的「少踩坑定律」**：
1. **最优收益来自「消除整类本不该发生的工作」，其次才是「无拼串纯函数小域缓存」**——audit 的三大架构主张（离线组件 IR 消掉运行期级联 `prepMs`、保留态实例消掉逐帧 `collect` item 重建与校验、直接实例批绘制消掉 FBO 段缓存整段重光栅）正好全部属于「消除整类工作」这一最高杠杆类别，方向与历史唯一成功的三项完全一致。
2. **失败项几乎全在「用运行期内容键/签名/预热去换复用」**（CCC、CASC-1、B1/B5a/CSM-1、P-ENTRY、#210 canonical、Auto-Prefab、Style Sharing、TemplateCache/prewarm、#279 偏移缓存校验、LSW）——它们的共同死法是：建键/校验/预灌的成本要吃掉甚至超过复用省下的成本，而 innerHTML 新节点身份或冷首切低频命中使命中率撑不起成本。因此 audit 给未来的**统一准入底线**定为：
   - **无运行期长串键**：任何新缓存的键必须是整数句柄或预编译 ID（或纯函数小域参数如 FSM-1），禁止每帧/每节点拼 `JSON.stringify`/netstring/canonical 长串；
   - **无运行期全树/整段签名比对**：复用决策基于持久实例身份 + 事件驱动脏标记（O(变更槽数)），禁止每帧遍历 item/子树做快照签名核验；
   - **池子先定量、无新开销预算不立项**：先用零插桩 trace 量出被优化池子占峰值/总墙钟的实测占比，机制自身新增 CPU/内存成本必须单列测量（新成本必须显著小于目标池收益，预估净收益 ≥5% 或绝对 ≥5ms 才值得跑正式 A/B）；
   - **正确性门与等价口径双前置**：与 Full/按需路径几何一致、对 Chrome 像素按 `inkMassMax=0.15`/paint/blob 不放宽；内部新路径对旧路径必须过停稳 `delta>4=0/maxDelta≤2`（特别是预热/缓存类，禁止只过 `inkMass` 容差——LSW 教训）；B18 逐 bit 纪律适用于任何声称「与 Full 完全等价」的内核布局路径；
   - **必须 `windowValid=true` 且冷/稳/对战全场景不反向劣化才切默认**：任何单变量正式 A/B 只有在满足 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §4 全部 `windowValid` 硬条件（含排空、`scriptExitCode=0`、锁释放核验、pre/post 探针门、`native` 等样本原则）下测得净正收益、且另一轨迹/另一冷块没有反向劣化时才允许进入默认开启讨论；否则一律保持默认关或删代码止损，**不留「默认 off 僵尸分支 + 孤儿单测」在主线上**（TemplateCache/B5a/CCC 等死后清理的经验与 `c8b2f04` 残留孤儿控制器的现状就是最直接的理由）。

---

## 附：本文关键未决验证事项清单（移交 M0/M1 执行）

1. **Part A 全部 8 组（50 余子项）尚未 Chrome 动态复现**：必须在获准启动浏览器后按每组「最小 Chrome 复现设计」先写 pending 用例跑原版 Chrome 生成 golden 并记录 typo `c8b2f04` 实际输出（A2 的 `filter-drop-shadow` 与 A8 的 `templateEntries=0` 已分别通过本地产物/代码链验证，仍须补一次新鲜 Chrome 全量复核确认现行缓存未被重采覆盖）。
2. **A3.1 与 A3.3 的 Chrome 真值细节**：同值 `setAttribute` 在 Chrome 中是否发 MutationRecord（规范倾向发）与不重排盒的边界、同值 `img.src=` 在 Chrome 中 `complete`/`load` 事件的确切行为，必须以实测 golden 为准写断言，不能凭文字预期硬编码。
3. **A7.1 `deck-head` 全屏 margin 的具体贡献 item**：正则抓颜色通道 255/244 的机制已实证，具体该 151-item 段里哪一个 item 的 boxShadow 把 margin 推到最大（以及其在 2x 离屏像素下的确切分配尺寸）建议用一次非计时 `__typoraBuildRunProbe`/段 `entry.region` 探针打印确认，再评估上游修复 A/B 收益。
4. **A7.3 `pushLevel` `srcA²` 的实际触发页与像素幅度**：代码链成立，但是否在非直绘动态 opacity 组的真实页面产生可见超门像素差，需上述 `<4` item 直接绘制分支夹具 Chrome 复现定量。
5. **Part B 各历史 A/B 数字均为已发生窗口的留档读数**：其中 `eb90fb9` 四块账本早于 #254 backdrop 边缘修复（`0425afe`），当前基线 `c8b2f04` 的四块切屏与滚动干净基线必须由 **M0b** 按统一干净窗协议重测刷新（见 [06-QUALITY-GATES-AND-MILESTONES.md](06-QUALITY-GATES-AND-MILESTONES.md) §1.1 与 §8 M0b 硬门）；本轮未重跑任何历史窗口，也不宣称它们代表 `c8b2f04` 未重测的现值。
