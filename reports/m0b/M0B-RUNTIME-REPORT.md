# M0b 运行时 DOM 采样与 M0a 模板覆盖复核报告

- 生成日期：`2026-12-24`
- 采样对象（原版站点构建，无 typora 注入）：`clash-royale`、`boxhead`
- 探针：`m0b-probe/1`（`page.addInitScript(installRuntimeProbe)`，在页面脚本前注入；见 `audit/tools/m0b/lib/probe-inject.mjs`）
- 数据源：`audit/reports/m0b/runtime-clash-royale.json`、`audit/reports/m0b/runtime-boxhead.json`；本报告所有数字均由这些 JSON 生成，可由 JSON + M0a `audit/reports/m0a/m0a-results.json` 复算
- 采样性质：**功能运行时 DOM 写入采样与 M0a 模板覆盖复核**；不是计时 benchmark，**未测 frameMs / FPS / GPU / wallToSettled**，不含 `windowValid` 计时窗口，不构成 M1/M2 性能结论；L1/L2/L3 归类均标 **【估算】**。
- 纪律：仅在主仓 `.team/slots/` 创建自有 slot 锁（结束时 rename 为 `released-...`），启动前检查 `.team/chrome.lock` 不存在与活跃 slot <2；同一时段只启动一个 headless Chrome 实例；浏览器库只从只读 `typora-wt-audit/node_modules` 解析（未 `npm install`）；采样期间不运行任何计时/性能门。
- 本次槽位记录：lockFile=`slot-audit-m0b-runtime-dom-sampling-probe-28088-20261224094854.lock`，获取前活跃 slot=slot-audit-lab-ui-12648.lock，创建后活跃 slot=slot-audit-lab-ui-12648.lock, slot-audit-m0b-runtime-dom-sampling-probe-28088-20261224094854.lock，等待 0 ms；释放后 `released-slot-audit-m0b-runtime-dom-sampling-probe-28088-20261224094854-1798105780733.lock`，lockExistsAfterRelease=`false`；全局 chrome.exe 进程数 前/后 = 0/8；释放后仍存在其他活跃 slot：slot-audit-lab-ui-1508.lock（全局 chrome.exe 计数可能包含其他 slot 的浏览器；本任务 browser.close() 已在计数前完成）。

> 标签约定：【代码实证】= 已打开游戏/源文件逐行核对；【实测】= 本次原版 Chrome 运行探针实测计数；【估算】= 由实测计数与 M0a 模板匹配推导的工程分类，非 IR 运行结果。

## 游戏：`clash-royale`

- 页面相对 URL：`/game.html`（站点相对路径 `games/clash-royale/site/game.html`，入口 `game.html`）
- 环境：chromium 159.0.8154.113（headless=`true`，executablePath=`C:\Program Files\Google\Chrome\Application\chrome.exe`，Playwright `1.65.2`），viewport 390×844，DPR 1
- GPU（WEBGL_debug_renderer_info）：`Google Inc. (AMD)` / `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`
- 采样时间：2026-12-24T09:48:54.789Z → 2026-12-24T09:49:20.896Z（时长 26107 ms）；步骤 18/18 PASS
- 错误记录：pageerror 0；console error 0
- 采样范围说明：标题→点击真实 [data-action=deck] 按钮进卡组→原生滚动容器滚轮/滚到底/滚回顶→hover 收藏卡触发详情重绘→移出一张/加回一张→筛选法术/全部→点预设→点 #start-battle 进对战（等倒计时结束）→选手牌/取消选择→稳态采样 10s→暂停/继续→暂停后返回标题

### 1. 步骤执行与探针增量

| 步骤 | 结果 | 时长 ms | 探针增量（调用/实际变化） | 细节摘要 |
|---|---|---:|---|---|
| `title-stable` | PASS | 635 | 0 writes | {"titleVisible":true,"loadingHidden":true,"mainMenuButtons":5,"titleDeckPreviewChildren":8,"buildTag":"BUILD 2026.12 · v17"} |
| `open-deck` | PASS | 263 | innerHTML=96; createElement=86; appendChild=86/86; textContent=12/2; classList=49/32; style=16/16(--p=0/0); setAttribute=68/64; mutEl+92/-54; mutAttr=18 | {"deckVisible":true,"titleHidden":true,"collectionCards":22,"deckSlotsChildren":8,"deckSlotCards":8,"presetButtons":5,"detailHero":true,"deckCountTex… |
| `deck-scroll-wheel` | PASS | 777 | 0 writes | {"selector":"#screen-deck","before":{"scrollTop":0,"scrollHeight":2393,"clientHeight":844,"maxScroll":1549,"overflowY":"auto"},"after":{"scrollTop":4… |
| `deck-scroll-bottom` | PASS | 394 | 0 writes | {"selector":"#screen-deck","assigned":{"scrollTop":1549,"maxScroll":1549,"scrollHeight":2393,"clientHeight":844},"after":{"scrollTop":1549,"scrollHei… |
| `deck-scroll-top` | PASS | 383 | 0 writes | {"selector":"#screen-deck","assigned":{"before":1549,"after":0},"after":{"scrollTop":0,"scrollHeight":2393,"clientHeight":844,"maxScroll":1549,"overf… |
| `hover-card` | PASS | 482 | innerHTML=1; mutEl+3/-3 | {"detailHero":true,"detailName":"骷髅兵","detailStatRows":8,"hoveredCardId":"skeletons"} |
| `remove-card` | PASS | 787 | innerHTML=48; createElement=43; appendChild=43/43; textContent=8/7; classList=21/14; style=7/7(--p=0/0); setAttribute=33/29; mutEl+52/-49; mutAttr=9 | {"before":{"deckCountText":"8/8","inDeckCards":8,"slotCards":8,"mobileDeck":true},"modal":{"visible":true,"actionText":"移出卡组","actionDisabled":false,… |
| `add-card` | PASS | 899 | innerHTML=51; createElement=43; appendChild=43/43; textContent=7/6; classList=23/16; style=8/8(--p=0/0); setAttribute=34/30; mutEl+55/-55; mutAttr=8 | {"modal":{"actionText":"加入卡组","actionDisabled":false},"modalHidden":true,"deckCountText":"8/8","inDeckCards":8,"slotCards":8,"emptySlots":0,"startDis… |
| `filter-spell` | PASS | 373 | innerHTML=29; createElement=24; appendChild=24/24; textContent=6/0; classList=17/12; style=8/8(--p=0/0); setAttribute=15/13; mutEl+27/-46; mutAttr=6 | {"visibleCards":3,"activeFilter":"spell","ariaSelected":"true"} |
| `filter-all` | PASS | 386 | innerHTML=48; createElement=43; appendChild=43/43; textContent=6/0; classList=23/18; style=8/8(--p=0/0); setAttribute=34/32; mutEl+46/-27; mutAttr=6 | {"visibleCards":22,"activeFilter":"all"} |
| `preset-click` | PASS | 374 | innerHTML=48; createElement=43; appendChild=43/43; textContent=6/0; classList=23/16; style=8/8(--p=0/0); setAttribute=34/30; mutEl+46/-46; mutAttr=4 | {"before":{"firstPreset":"均衡推进","deckCountText":"8/8"},"after":{"deckCountText":"8/8","slotCards":8,"detailHero":true,"detailName":"骷髅兵"}} |
| `start-battle` | PASS | 3284 | innerHTML=16; createElement=16; appendChild=10/10; textContent=731/7; classList=1334/10; style=1460/10(--p=1460/10); setAttribute=10/10; mutEl+16/-5; mutAttr=28 | {"battleVisible":true,"deckHidden":true,"handCards":4,"nextCardChildren":1,"timerText":"3:00","elixirCount":"5","elixirSegments":10,"countdownHidden"… |
| `battle-select-card` | PASS | 399 | textContent=64/0; classList=145/2; style=160/16(--p=160/16); mutAttr=36 | {"placing":true,"deployHintHidden":false,"selectedCards":1,"selectedBody":4} |
| `battle-clear-selection` | PASS | 340 | textContent=68/0; classList=154/2; style=170/16(--p=170/16); mutAttr=36 | {"placing":false,"deployHintHidden":true,"selectedCards":0,"pauseModalHidden":true} |
| `battle-steady-sample` | PASS | 10035 | createElement=2; textContent=2008/13; classList=4518/0; style=5020/505(--p=5020/505); mutAttr=1007 | {"requestedMs":10000,"before":{"timer":"3:00","elixir":"5","phase":"常规时间","handCards":4,"battleVisible":true},"after":{"timer":"2:50","elixir":"8","p… |
| `battle-pause` | PASS | 339 | textContent=68/0; classList=153/0; style=170/3(--p=170/3); mutAttr=21 | {"pauseVisible":true,"battleVisible":true,"resumeButton":true,"quitButton":true} |
| `battle-resume` | PASS | 367 | textContent=72/1; classList=162/0; style=180/15(--p=180/15); mutAttr=34 | {"pauseHidden":true,"battleVisible":true} |
| `return-title` | PASS | 476 | innerHTML=9; createElement=20; appendChild=8/8; textContent=25/1; classList=39/2; style=48/11(--p=40/3); mutEl+8/-8; mutAttr=21 | {"titleVisible":true,"battleHidden":true,"pauseHidden":true,"resultHidden":true} |

### 2. 运行时写入总览（页内探针计数）

| 写入 API | 调用 total | 实际值变化 changed | 备注 |
|---|---:|---:|---|
| `Element.innerHTML` setter | 364 | 328 | empty=35，truncated=0，textOmitted=0，bytes=69471 |
| `insertAdjacentHTML` | 0 | 0 | — |
| `createElement` / `createElementNS` | 357 / 0 | — | top tags: button×235, span×80, canvas×41, div×1 |
| `appendChild` | 316 | 316 | — |
| `insertBefore` | 0 | 0 | — |
| `removeChild` | 0 | 0 | — |
| `replaceChildren` | 0 | 0 | — |
| `textContent` setter | 3140 | 67 | unchanged=3073；top targets: b#timer 723/11, span#elixir-rate 723/0, span#phase-label 723/2, b#elixir-count 723/4, div#countdown 145/3, p.loading-note 28/28, b#title-avg 10/3, b#title-deck-count 10/2, b#deck-count 7/2, b#avg-cost 7/3 |
| `classList` add/remove/toggle/replace | 6699 | 126 | top targets: button.card.rarity-common 4344/2, button.card.rarity-rare 1448/0, div#battle-clock 723/0, button@#card-filters 21/2, button.active 16/2, button@#difficulty-picker 16/0, body.menu-open 4/2, body@html 2/1 |
| `style.setProperty` | 7309 | 650 | `--p`: 7230/571；byProp: --rarity 79/79, --p 7230/571 |
| `setAttribute` | 231 | 209 | byAttr: aria-label 200/200, aria-selected 28/8, aria-checked 2/0, data-engine 1/1 |
| `removeAttribute` | 0 | 0 | byAttr: — |

MutationObserver 累计（rAF 分桶 375 桶，0 覆写）：childList 新增节点 3552（元素 361 / 文本 3191），移除节点 3481（元素 301 / 文本 3180），attributes 1292，characterData 0；属性名 top：hidden=626, style=604, aria-selected=28, class=19, width=4, height=4, aria-checked=2, disabled=2, data-count=2, data-engine=1。

### 3. innerHTML / insertAdjacentHTML 运行时模板形态归因（对照 M0a）

- M0a 参照：`reports/m0a/m0a-results.json` / `clash-royale`（列出模板 11/11，component 组 10，tag 组 7，索引完整=`true`）
- 探针环形缓冲：capacity=20000，pushed=364，overwritten=0，textOmitted=0；markup 样本 364 条 vs 包装器 innerHTML+insertAdjacentHTML 调用 364 条（全部保留=`true`）
- 可解析写入 329（元素节点权重 1901）；无法解析写入 35（占全部捕获写入 9.62%；分项：emptyClear=35）

| 归因层（componentShapeKey / tagShapeKey 形态匹配） | 写入次数 | 写入占比 | 元素节点权重 | 节点权重占比 |
|---|---:|---:|---:|---:|
| `exactComponent` | 114 | 31.32% | 228 | 11.99% |
| `componentExtension` | 213 | 58.52% | 1649 | 86.74% |
| `exactTag` | 0 | 0.00% | 0 | 0.00% |
| `tagExtension` | 2 | 0.55% | 24 | 1.26% |
| `unmatched` | 0 | 0.00% | 0 | 0.00% |

- 公式：写入占比分母 = 捕获到的 markup 写入数；节点权重占比分母 = 可解析写入的元素节点总数（`parsedElementNodes (sum of parsed element counts of parseable markup writes)`）；无法解析写入按**写入数**单列，不计入节点权重分母。
- **覆盖率摘要【实测】**：精确 component 形态覆盖（exactComponent）写入 114（31.32%）/ 节点权重 11.99%；含嵌套片段展开（componentMatched = exact + componentExtension）写入 327（89.84%）/ 节点权重 **98.74%**；含 tag-only 扩展（anyTemplateMatched）写入 329（90.38%）/ 节点权重 100.00%；未匹配（unmatched）写入 0（0.00%）/ 节点权重 0.00%；无法解析写入 35（9.62%）。

运行时模板形态 Top（按节点权重）：

| # | componentShapeSignature | 实例 | 元素数 | 节点权重 | 匹配层分布 | 命中模板/形态 | 样例目标 |
|---:|---|---:|---:|---:|---|---|---|
| 1 | `root(span.cost(),span.rarity(),span.art(img()),span.lvl(),span.name())` | 192 | 6 | 1152 | componentExtension×192 | src/main.ts:441:19×192 | button.card.rarity-common×96, button.card.rarity-rare×66, button.card… |
| 2 | `root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),div.detail-name(h3(),i()),spa…` | 11 | 35 | 385 | componentExtension×11 | src/main.ts:363:10×11 | div#card-detail×9, div#card-info-content×2 |
| 3 | `root(img(),i())` | 79 | 2 | 158 | exactComponent×79 | src/main.ts:212:22×79 | span.mini-card.rarity-common×49, span.mini-card.rarity-rare×30 |
| 4 | `root(b(),small())` | 35 | 2 | 70 | exactComponent×35 | src/main.ts:303:21×35 | button.preset-btn×35 |
| 5 | `root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),div.detail-name(h3(),i()),spa…` | 2 | 32 | 64 | componentExtension×2 | src/main.ts:363:10×2 | div#card-detail×2 |
| 6 | `root(span.cost(),span.art(img()),span.lvl(),span.name(),span.key())` | 8 | 6 | 48 | componentExtension×8 | src/main.ts:441:19×8 | button.card.rarity-common×6, button.card.rarity-rare×2 |
| 7 | `root(span.crown(svg(path(),path())),span.crown(svg(path(),path())),span.crown(svg(path(),path())))` | 2 | 12 | 24 | tagExtension×2 | src/main.ts:443:24×2, src/main.ts:447:19×2, src/main.ts:624:39×2, src/main.ts:641:49×2 | div#enemy-crowns×1, div#player-crowns×1 |

M0a 模板组运行时命中（componentShapeKey 组，按命中节点权重）：

| componentShapeKey | 模板源码位置 | M0a 骨架元素数 | M0a 静态估算节点权重（estimated / occurrence / lowerBound） | 运行时实例 | 运行时节点权重 | 命中层级 |
|---|---|---:|---|---:|---:|---|
| `cs_2b5502d232e930c7` | src/main.ts:441:19 | 5 | 5 / 5 / 5 | 200 | 1200 | componentExtension×200 |
| `cs_5ada43ed49aec590` | src/main.ts:363:10 | 11 | 22 / 22 / 11 | 13 | 449 | componentExtension×13 |
| `cs_77d3b0bbad067c57` | src/main.ts:212:22 | 2 | 16 / 2 / 2 | 79 | 158 | exactComponent×79 |
| `cs_055327141c890956` | src/main.ts:303:21 | 2 | 10 / 2 / 2 | 35 | 70 | exactComponent×35 |
| `cs_731a2160174abbbf` | src/main.ts:650:21 | 3 | 12 / 3 / 3 | 0 | 0 | 0 |
| `cs_7afcf5eaefc57007` | src/main.ts:618:19 | 3 | 6 / 6 / 3 | 0 | 0 | 0 |
| `cs_a2088deef370b9aa` | src/main.ts:374:39 | 3 | 6 / 6 / 3 | 0 | 0 | 0 |
| `cs_db572e5b6f166c43` | src/main.ts:624:39, src/main.ts:641:49 | 1 | 6 / 2 / 2 | 0 | 0 | 0 |
| `cs_cb2126176685b0ef` | src/main.ts:443:24 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |
| `cs_eb072e7d2dcff243` | src/main.ts:447:19 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |

### 4. 运行时 L1 / L2 / L3 估算分类【估算】

规则版本 `m0b-tier-estimate/1`；按捕获到的每次 API 调用统计；`changed` 为探针实测值变化，合并同值短路；各层共享同一分母（全部包裹写入调用 18416 次 / 实际变化 2053 次）。

| 档位（估算） | 调用次数 | 调用占比 | 实际变化次数 | 变化占比 | 主要理由（调用数） |
|---|---:|---:|---:|---:|---|
| L1（可直写） | 10449 | 56.74% | 717 | 34.92% | customPropertySlotPatch 7309/650, directTextSlotLeaf 3140/67 |
| L2（需局部） | 7965 | 43.25% | 1334 | 64.98% | classStatePatch 6687/120, domElementAllocation 357/357, structureMutation 316/316, attributeStatePatch 231/209, templateFragmentExpansion 213/206, templateComponentRebuild 114/114, markupClearContainer 35/6, rootStateClassToggle 12/6 |
| L3（需回退） | 2 | 0.01% | 2 | 0.10% | markupUnsupportedFeature 2/2 |

守恒核对：wrappedCalls=18416 = L1+L2+L3+unclassified=18416（`true`）；changed 2053 vs 2053（`true`）。

MutationObserver 补充：`hidden` 属性变更 626、`class` 19、`style` 604、`data-*` 3；这些由属性反射/命名属性赋值产生，未混入上面的逐调用档位合计（见覆盖边界）。

### 5. 主流程证据对照（源码事实 + 运行时探针实测）

- **open-deck-double-render**（【代码实证】源码调用路径 + 【实测】探针计数（同一流程内）；步骤 `open-deck` PASS）
  - 源码依据：`games/clash-royale/src/main.ts:242-245`、`games/clash-royale/src/main.ts:218-230`；openDeck() 先直接调用 renderDeck()，随后 showScreen("deck") 再次调用 renderDeck()；同一次进入卡组会重复写入 deckSlots/cardCollection/presetList/cardDetail/titleDeckPreview 及卡牌子 innerHTML 两轮
  - 实测：`{"innerHTMLCalls":96,"innerHTMLChanged":90,"innerHTMLEmpty":8,"createElementCalls":86,"appendChildCalls":86,"textContentCalls":12,"textContentChanged":2}`
- **battle-hud-per-frame**（【代码实证】源码每帧路径 + 【实测】探针计数（battle-steady-sample 段）；步骤 `battle-steady-sample` PASS）
  - 源码依据：`games/clash-royale/src/main.ts:583-616`、`games/clash-royale/src/main.ts:497-533`、`games/clash-royale/src/main.ts:972-980`；updateHud() 每帧写 #timer/#elixir-rate/#phase-label/#elixir-count 文本（4 次 textContent）；#elixir-bar 的 10 个 <i> 各写一次 style.setProperty("--p", ...)（10 次）；updateHand() 在签名未变时对 4 张手牌各做 is-disabled/is-selected 两个 classList.toggle（8 次），updateHud() 另对 battleClock 做 1 次 toggle("urgent")（合计 9 次 classList.toggle）；countdown 文本只在倒计时阶段写，稳态常规/加时阶段不写
  - 实测：`{"textContentCalls":2008,"textContentChanged":13,"pCalls":5020,"pChanged":505,"customPropertyCalls":5020,"classListCalls":4518,"classListChanged":0,"probeFlushBuckets":251,"inferredGameFramesFromTenPWrites":502,"textContentPerInferredFrame":4,"pPerInferredFrame":10,"classListPerInferredFrame":9,"pPerSecond":500.25,"textContentPerSecond":200.1}`
- **battle-pause-toggle**（【代码实证】源码暂停路径 + 【实测】探针计数；步骤 `battle-pause` PASS）
  - 源码依据：`games/clash-royale/src/main.ts:475-486`、`games/clash-royale/src/main.ts:847-850`；点击 #pause-btn 置 pauseModal.hidden=false（hidden 属性变化）；#resume-btn 置 hidden=true
  - 实测：`{"hiddenAttrMutations":18,"textContentCalls":68}`

### 6. 一致性与覆盖边界

- 自检：ringCapturedAllMarkupCalls=`true`，markupSamples 364 vs 包装器计数 364（`true`）；attribution 解析写入守恒=`true`，节点守恒=`true`；tier 守恒=`true`/`true`；tierProblems=[]；probe wrapErrors=[]；nonFinitePaths=[]；dataQualityOk=`true`。
- 覆盖边界：
  - 单次运行、单 viewport 390x844 DPR=1、headless Chrome；非 60s 完整 14 轨迹采样。
  - 采样不涉及正式计时：不含 frameMs / FPS / wallToSettled / GPU 时延，不存在 windowValid 计时窗判定。
  - innerHTML/insertAdjacentHTML 写入保留在页内 ring（上限 20000 条、单串上限 65536 字符、文本预算 32M 字符），超出部分只计包装器计数器并标注 truncated/textOmitted。
  - el.style.<prop> = 命名属性赋值、el.hidden = 与直接改 className 属性反射不经 setProperty/setAttribute 包装器，只由 MutationObserver 的属性变更计数反映；MutationObserver 可能漏掉观察器挂载前的初始解析 DOM 构建。
  - textContent/classList/style.setProperty/setAttribute 按目标或属性名聚合，超 120 个 key 归入 __other__，仍计入层级总数守恒。
  - rAF 分桶（rafBuckets）由探针在 MutationObserver/写入待刷时调用 requestAnimationFrame 触发，可能把多个游戏 rAF 帧合并进同一桶；逐帧均值以总调用数除以按源码每帧 10 次 --p 反推的游戏帧数（inferredGameFramesFromTenPWrites）为准，不把桶数当帧数。
  - M0a 模板索引来自 audit/reports/m0a/m0a-results.json 的 topTemplates（clash-royale 11/11、boxhead 24/24 完整）；形态匹配只比较拓扑与静态 class，不证明计算样式/布局/像素等价。
  - L1/L2/L3 归类为基于来源栈与 API 语义的【估算】，不是 IR 实现运行结果；M1 需用显式 mountIR 原型实测 kernel_step/measureText/单槽耗时与盒/像素门。
  - 原版站点构建：games/<id>/site 为只读输入，未改游戏源码、未注入 typora 兼容层。

---

## 游戏：`boxhead`

- 页面相对 URL：`/game.html`（站点相对路径 `games/boxhead/site/game.html`，入口 `game.html`）
- 环境：chromium 159.0.8154.113（headless=`true`，executablePath=`C:\Program Files\Google\Chrome\Application\chrome.exe`，Playwright `1.65.2`），viewport 390×844，DPR 1
- GPU（WEBGL_debug_renderer_info）：`Google Inc. (AMD)` / `ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)`
- 采样时间：2026-12-24T09:49:21.043Z → 2026-12-24T09:49:40.404Z（时长 19361 ms）；步骤 15/15 PASS
- 错误记录：pageerror 0；console error 2；console samples: Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1:51178/favicon.ico:0 ; Failed to load resource: the server responded with a status of 404 (Not Found) @ http://127.0.0.1:51178/favicon.ico:0；server 404 2（/favicon.ico×2）
- 采样范围说明：标题菜单→打开/关闭 操作说明、设置（切游戏 tab）、排行榜弹层→点开始游戏进大厅→切高级选项开关→点 #start-btn 开局进 3D 场景→鼠标移动+点击射击并采样 HUD 10s→Esc 暂停→点击继续→Esc 暂停→退出并确认返回标题

### 1. 步骤执行与探针增量

| 步骤 | 结果 | 时长 ms | 探针增量（调用/实际变化） | 细节摘要 |
|---|---|---:|---|---|
| `title-stable` | PASS | 519 | 0 writes | {"titleActive":true,"titleVisible":true,"mainMenuButtons":6,"charCardsP1":4,"mapCards":18,"logoChildren":8,"loadingVisibility":"hidden","bhReady":tru… |
| `open-help-modal` | PASS | 326 | classList=1/0; mutAttr=2 | {"visible":true,"width":390,"height":844,"closeButtons":1,"helpCards":3} |
| `close-help-modal` | PASS | 262 | classList=1/0; mutAttr=2 | {"hidden":true,"menuOpen":true} |
| `open-settings-modal` | PASS | 341 | innerHTML=31; createElement=51; appendChild=51/51; classList=4/0; setAttribute=2/2; mutEl+7/-0; mutAttr=3 | {"visible":true,"tabs":3,"bodyRows":7,"firstTabSelected":"video"} |
| `settings-tab-game` | PASS | 335 | innerHTML=17; createElement=28; appendChild=28/28; classList=3/2; setAttribute=1/1; mutEl+4/-7; mutAttr=4 | {"selectedTab":"game","bodyRows":4,"bodyText":"地面血迹关开关闭后不再渲染血迹，重新开始后生效得分飘字关开击杀时在画面上飘出本次得分自动暂停关开切到别的窗口或标签页时自动暂停开局操作提示关开每局开始时在底部显示按键说明"} |
| `close-settings-modal` | PASS | 272 | classList=1/0; mutAttr=2 | {"hidden":true} |
| `open-scores-modal` | PASS | 310 | innerHTML=1; classList=4/0; mutAttr=4 | {"visible":true,"tableExists":true,"rows":0,"emptyVisible":true} |
| `close-scores-modal` | PASS | 259 | classList=1/0; mutAttr=2 | {"hidden":true} |
| `enter-lobby` | PASS | 387 | classList=3/2; mutAttr=3 | {"playActive":true,"modeButtons":3,"activeMode":"单人","diffButtons":4,"p1Chars":4,"mapCards":18,"startButton":true,"p2PanelHidden":true} |
| `lobby-toggle-adv` | PASS | 512 | setAttribute=2/2; mutAttr=5 | {"open":{"hidden":false,"expanded":"true"},"closed":{"hidden":true,"expanded":"false"}} |
| `start-game` | PASS | 2075 | innerHTML=17; createElement=27; appendChild=10/10; textContent=21/2; classList=21/6; style=4/1(--p=0/0); setAttribute=1/0; mutEl+20/-0; mutAttr=47 | {"inGame":true,"hudVisible":true,"gameExists":true,"scoreText":"0","timeText":"00:00","waveText":"1","zombiesText":"0","weaponText":"手枪","slotsChildr… |
| `in-game-sample` | PASS | 10043 | textContent=20/20; mutAttr=83 | {"requestedMs":10000,"pointerTicks":64,"before":{"score":"0","kills":"0","time":"00:00","wave":"1","zombies":"0","ammo":"∞","hp":"200","pauseHidden":… |
| `pause-game` | PASS | 443 | textContent=1/1; classList=2/2; mutAttr=4 | {"pauseVisible":true,"kicker":"03 · 角斗场 · 单人 · 入门","resumeButton":true,"menuOpen":true} |
| `resume-game` | PASS | 427 | createElement=1; textContent=1/1; classList=1/1; mutAttr=4 | {"pauseHidden":true,"inGame":true,"menuOpen":false} |
| `return-title` | PASS | 1065 | innerHTML=2; textContent=4/3; classList=9/4; style=2/1(--p=0/0); mutAttr=19 | {"inGame":false,"titleActive":true,"titleVisible":true,"gameCleared":true,"pauseHidden":true,"confirmHidden":true} |

### 2. 运行时写入总览（页内探针计数）

| 写入 API | 调用 total | 实际值变化 changed | 备注 |
|---|---:|---:|---|
| `Element.innerHTML` setter | 134 | 130 | empty=10，truncated=0，textOmitted=0，bytes=28426 |
| `insertAdjacentHTML` | 0 | 0 | — |
| `createElement` / `createElementNS` | 230 / 0 | — | top tags: div×71, button×69, canvas×67, img×18, li×3, input×1, span×1 |
| `appendChild` | 145 | 145 | — |
| `insertBefore` | 18 | 18 | — |
| `removeChild` | 0 | 0 | — |
| `replaceChildren` | 0 | 0 | — |
| `textContent` setter | 58 | 38 | unchanged=20；top targets: b#h-time 12/11, b#h-zombies 11/10, span.a 10/1, div#pause-kicker 2/1, span#p1-name 1/1, span#p2-name 1/1, h2#mode-title 1/1, p#mode-desc 1/1, span#plate-p1-name 1/1, small#plate-p1-desc 1/1 |
| `classList` add/remove/toggle/replace | 82 | 22 | top targets: button.map-card.cut 18/1, button.char-card.cut 8/2, html.menu-open.has-stage 7/0, html.has-stage.in-game 5/3, button@#set-tabs 4/1, section#scr-title 3/2, section#scr-play 3/2, button.sel 3/1 |
| `style.setProperty` | 11 | 5 | `--p`: 0/0；byProp: --ui-scale 1/1, --game-x 5/1, --game-y 5/3 |
| `setAttribute` | 60 | 58 | byAttr: aria-pressed 26/26, data-level 18/18, data-char 8/8, aria-expanded 4/2, data-tab 2/2, data-engine 1/1, aria-label 1/1 |
| `removeAttribute` | 0 | 0 | byAttr: — |

MutationObserver 累计（rAF 分桶 116 桶，0 覆写）：childList 新增节点 79（元素 35 / 文本 44），移除节点 42（元素 7 / 文本 35），attributes 225，characterData 2；属性名 top：style=90, hidden=50, class=33, src=29, width=9, height=9, aria-expanded=3, data-tab=2。

### 3. innerHTML / insertAdjacentHTML 运行时模板形态归因（对照 M0a）

- M0a 参照：`reports/m0a/m0a-results.json` / `boxhead`（列出模板 24/24，component 组 16，tag 组 15，索引完整=`true`）
- 探针环形缓冲：capacity=20000，pushed=134，overwritten=0，textOmitted=0；markup 样本 134 条 vs 包装器 innerHTML+insertAdjacentHTML 调用 134 条（全部保留=`true`）
- 可解析写入 54（元素节点权重 160）；无法解析写入 80（占全部捕获写入 59.70%；分项：emptyClear=10, textOnly=70）

| 归因层（componentShapeKey / tagShapeKey 形态匹配） | 写入次数 | 写入占比 | 元素节点权重 | 节点权重占比 |
|---|---:|---:|---:|---:|
| `exactComponent` | 47 | 35.07% | 128 | 80.00% |
| `componentExtension` | 7 | 5.22% | 32 | 20.00% |
| `exactTag` | 0 | 0.00% | 0 | 0.00% |
| `tagExtension` | 0 | 0.00% | 0 | 0.00% |
| `unmatched` | 0 | 0.00% | 0 | 0.00% |

- 公式：写入占比分母 = 捕获到的 markup 写入数；节点权重占比分母 = 可解析写入的元素节点总数（`parsedElementNodes (sum of parsed element counts of parseable markup writes)`）；无法解析写入按**写入数**单列，不计入节点权重分母。
- **覆盖率摘要【实测】**：精确 component 形态覆盖（exactComponent）写入 47（35.07%）/ 节点权重 80.00%；含嵌套片段展开（componentMatched = exact + componentExtension）写入 54（40.30%）/ 节点权重 **100.00%**；含 tag-only 扩展（anyTemplateMatched）写入 54（40.30%）/ 节点权重 100.00%；未匹配（unmatched）写入 0（0.00%）/ 节点权重 0.00%；无法解析写入 80（59.70%）。

运行时模板形态 Top（按节点权重）：

| # | componentShapeSignature | 实例 | 元素数 | 节点权重 | 匹配层分布 | 命中模板/形态 | 样例目标 |
|---:|---|---:|---:|---:|---|---|---|
| 1 | `root(span.no(),span.nm())` | 18 | 2 | 36 | exactComponent×18 | ui/menu.js:94:9×18 | button.map-card.cut×18 |
| 2 | `root(span.k(),span.n(),span.a())` | 10 | 3 | 30 | exactComponent×10 | ui/hud.js:98:40×10 | div.slot×10 |
| 3 | `root(span.tag(),img(),span.nm())` | 8 | 3 | 24 | exactComponent×8 | ui/menu.js:73:9×8 | button.char-card.cut×8 |
| 4 | `root(span(kbd(),kbd(),kbd(),kbd()),span(),span(kbd(),kbd()),span(kbd(),kbd(),kbd()),span(kbd(),kbd()),span(),…` | 1 | 19 | 19 | exactComponent×1 | ui/hud.js:347:14×1 | div#h-hints×1 |
| 5 | `root(svg(path(),path(),path(),path(),path(),path(),path(),path()))` | 2 | 9 | 18 | componentExtension×2 | ui/core.js:124:12×2 | div#logo×1, div#logo-load×1 |
| 6 | `root(svg(path()))` | 8 | 2 | 16 | exactComponent×8 | ui/core.js:124:12×8 | span@button.mi×7, span@#play-back×1 |
| 7 | `root(svg(rect(),path()))` | 2 | 3 | 6 | componentExtension×2 | ui/core.js:124:12×2 | span@button.mi×2 |
| 8 | `root(svg(circle(),path()))` | 2 | 3 | 6 | componentExtension×2 | ui/core.js:124:12×2 | span@button.mi×2 |
| 9 | `root(div.b-lbl(),div.b-main())` | 1 | 2 | 2 | componentExtension×1 | ui/hud.js:188:16×1 | div#h-banner×1 |
| 10 | `root(b(),b())` | 1 | 2 | 2 | exactComponent×1 | ui/menu.js:174:33×1 | span#diff-info×1 |
| 11 | `root(b())` | 1 | 1 | 1 | exactComponent×1 | ui/hud.js:161:13×1, ui/menu.js:172:17×1 | div#h-next×1 |

M0a 模板组运行时命中（componentShapeKey 组，按命中节点权重）：

| componentShapeKey | 模板源码位置 | M0a 骨架元素数 | M0a 静态估算节点权重（estimated / occurrence / lowerBound） | 运行时实例 | 运行时节点权重 | 命中层级 |
|---|---|---:|---|---:|---:|---|
| `cs_ca4d02f766d6d483` | ui/core.js:124:12 | 2 | 4 / 4 / 2 | 14 | 46 | exactComponent×8, componentExtension×6 |
| `cs_5626e810e2e90cc1` | ui/menu.js:94:9 | 2 | 36 / 2 / 2 | 18 | 36 | exactComponent×18 |
| `cs_103e38cd43cfd6ff` | ui/hud.js:98:40 | 3 | 3 / 3 / 3 | 10 | 30 | exactComponent×10 |
| `cs_efdbdd7fff9683c1` | ui/menu.js:73:9 | 3 | 12 / 3 / 3 | 8 | 24 | exactComponent×8 |
| `cs_a94a757abeb8c19f` | ui/hud.js:347:14 | 19 | 19 / 19 / 19 | 1 | 19 | exactComponent×1 |
| `cs_bb55bc87792c5aaa` | ui/menu.js:174:33 | 2 | 2 / 2 / 2 | 1 | 2 | exactComponent×1 |
| `cs_fea198b292e9cef9` | ui/hud.js:188:16 | 1 | 1 / 1 / 1 | 1 | 2 | componentExtension×1 |
| `cs_7e41f1a8639fd5a3` | ui/hud.js:161:13, ui/menu.js:172:17 | 1 | 2 / 2 / 2 | 1 | 1 | exactComponent×1 |
| `cs_1dfe74b406362711` | ui/hud.js:355:12 | 16 | 16 / 16 / 16 | 0 | 0 | 0 |
| `cs_933d1ffa55e866db` | ui/core.js:122:14, ui/core.js:73:11, ui/core.js:74:11, ui/core.js:76:13, ui/core.js:78:11, ui/core.js:79:14, ui/core.js:80:11 | 1 | 13 / 8 / 7 | 0 | 0 | 0 |
| `cs_bcc8c4408105a451` | ui/core.js:77:11, ui/core.js:81:11 | 2 | 4 / 4 / 4 | 0 | 0 | 0 |
| `cs_e827198a0f2d738a` | ui/core.js:75:11 | 2 | 2 / 2 / 2 | 0 | 0 | 0 |
| `cs_18e621982949b463` | ui/hud.js:188:7 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |
| `cs_6f23043e8dd2e640` | ui/core.js:84:12 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |
| `cs_92ed1ca94b71050b` | ui/hud.js:189:54 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |
| `cs_db572e5b6f166c43` | ui/menu.js:333:38 | 1 | 1 / 1 / 1 | 0 | 0 | 0 |

### 4. 运行时 L1 / L2 / L3 估算分类【估算】

规则版本 `m0b-tier-estimate/1`；按捕获到的每次 API 调用统计；`changed` 为探针实测值变化，合并同值短路；各层共享同一分母（全部包裹写入调用 738 次 / 实际变化 646 次）。

| 档位（估算） | 调用次数 | 调用占比 | 实际变化次数 | 变化占比 | 主要理由（调用数） |
|---|---:|---:|---:|---:|---|
| L1（可直写） | 69 | 9.35% | 43 | 6.66% | directTextSlotLeaf 58/38, customPropertySlotPatch 11/5 |
| L2（需局部） | 655 | 88.75% | 589 | 91.18% | domElementAllocation 230/230, structureMutation 163/163, markupTextOnlyReplace 70/70, attributeStatePatch 60/58, classStatePatch 57/12, templateComponentRebuild 39/39, rootStateClassToggle 25/10, markupClearContainer 10/6, templateFragmentExpansion 1/1 |
| L3（需回退） | 14 | 1.90% | 14 | 2.17% | markupUnsupportedFeature 14/14 |

守恒核对：wrappedCalls=738 = L1+L2+L3+unclassified=738（`true`）；changed 646 vs 646（`true`）。

MutationObserver 补充：`hidden` 属性变更 50、`class` 33、`style` 90、`data-*` 2；这些由属性反射/命名属性赋值产生，未混入上面的逐调用档位合计（见覆盖边界）。

### 5. 主流程证据对照（源码事实 + 运行时探针实测）

- **menu-dom-build**（【代码实证】源码菜单构建 + 【实测】探针计数（页面加载完成后、首个交互步骤前的累计）；步骤 `pre-flow:initialSnapshotLight` PASS）
  - 源码依据：`games/boxhead/ui/menu.js:30-33`、`games/boxhead/ui/menu.js:69-110`、`games/boxhead/ui/core.js:14-19`；menu.js 初始化用 innerHTML 填图标与 Logo；buildChars()/buildMaps() 用 BH.el(button, cls, html) + appendChild/insertBefore 填角色卡与地图卡；BH.seg 传入纯文本 HTML 走 text-only innerHTML；角色立绘与地图缩略图由 window.__bh 立绘/缩略图 offscreen 渲染后写 img.src
  - 实测：`{"innerHTMLCalls":66,"innerHTMLChanged":66,"createElementCalls":87,"appendChildCalls":56,"textContentCalls":11,"addedElements":4}`
- **settings-scores-modals**（【代码实证】源码弹层栈 + 【实测】探针计数（open-help/settings/tab/scores 步骤增量之和）；步骤 `open-help-modal+open-settings-modal+settings-tab-game+open-scores-modal` PASS）
  - 源码依据：`games/boxhead/ui/core.js:374-398`、`games/boxhead/ui/core.js:239-242`、`games/boxhead/ui/menu.js:284-315`、`games/boxhead/ui/core.js:196-237`；打开设置/排行榜/帮助弹层切换 #m-settings / #m-scores / #m-help 的 hidden 属性（BH.modal.open/close）；设置弹层 renderSettings() 重建 #set-body（BH.el/appendChild/BH.seg text-only innerHTML）；排行榜 renderScores() 按行 BH.el("tr"/"td") + textContent（当前无记录时仅清空 #score-rows 并显示空态）；帮助弹层为静态 HTML
  - 实测：`{"innerHTMLCalls":49,"createElementCalls":79,"appendChildCalls":79,"textContentCalls":0,"hiddenAttrMutations":5,"attrMutations":13}`
- **in-game-hud-and-pointer**（【代码实证】源码 HUD/输入路径 + 【实测】探针计数；步骤 `in-game-sample` PASS）
  - 源码依据：`games/boxhead/ui/hud.js:40-44`、`games/boxhead/ui/hud.js:59-110`、`games/boxhead/ui/hud.js:129-161`、`games/boxhead/ui/hud.js:379-405`、`games/boxhead/ui/hud.js:408-410`；HUD 每 rAF 读 getHud() 并用 set() 仅值变化时写 textContent（#h-score/#h-kills/#h-time/#h-wave/#h-zombies/#h-p1-hp/#h-p1-ammo 等）；pointermove 每事件写 el.cross.style.transform（命名属性写入，MutationObserver 记为 style 属性变更）；武器槽变化时重建 #h-slots.innerHTML 并写 span.a 文本
  - 实测：`{"textContentCalls":20,"textContentChanged":20,"classListCalls":0,"classListChanged":0,"styleAttributeMutations":64,"hiddenAttrMutations":19,"probeFlushBuckets":84,"textContentPerSecond":1.99,"styleAttrPerSecond":6.37}`

### 6. 一致性与覆盖边界

- 自检：ringCapturedAllMarkupCalls=`true`，markupSamples 134 vs 包装器计数 134（`true`）；attribution 解析写入守恒=`true`，节点守恒=`true`；tier 守恒=`true`/`true`；tierProblems=[]；probe wrapErrors=[]；nonFinitePaths=[]；dataQualityOk=`true`。
- 覆盖边界：
  - 单次运行、单 viewport 390x844 DPR=1、headless Chrome；非 60s 完整 14 轨迹采样。
  - 采样不涉及正式计时：不含 frameMs / FPS / wallToSettled / GPU 时延，不存在 windowValid 计时窗判定。
  - innerHTML/insertAdjacentHTML 写入保留在页内 ring（上限 20000 条、单串上限 65536 字符、文本预算 32M 字符），超出部分只计包装器计数器并标注 truncated/textOmitted。
  - el.style.<prop> = 命名属性赋值、el.hidden = 与直接改 className 属性反射不经 setProperty/setAttribute 包装器，只由 MutationObserver 的属性变更计数反映；MutationObserver 可能漏掉观察器挂载前的初始解析 DOM 构建。
  - textContent/classList/style.setProperty/setAttribute 按目标或属性名聚合，超 120 个 key 归入 __other__，仍计入层级总数守恒。
  - rAF 分桶（rafBuckets）由探针在 MutationObserver/写入待刷时调用 requestAnimationFrame 触发，可能把多个游戏 rAF 帧合并进同一桶；逐帧均值以总调用数除以按源码每帧 10 次 --p 反推的游戏帧数（inferredGameFramesFromTenPWrites）为准，不把桶数当帧数。
  - M0a 模板索引来自 audit/reports/m0a/m0a-results.json 的 topTemplates（clash-royale 11/11、boxhead 24/24 完整）；形态匹配只比较拓扑与静态 class，不证明计算样式/布局/像素等价。
  - L1/L2/L3 归类为基于来源栈与 API 语义的【估算】，不是 IR 实现运行结果；M1 需用显式 mountIR 原型实测 kernel_step/measureText/单槽耗时与盒/像素门。
  - 原版站点构建：games/<id>/site 为只读输入，未改游戏源码、未注入 typora 兼容层。

---

## 跨游戏结论与限制（诚实标注）

- `clash-royale`：捕获 markup 写入 364 条，可解析 329 条 / 节点权重 1901；精确 component 模板节点权重覆盖率 11.99%，含嵌套片段展开 98.74%，未匹配节点权重 0.00%，无法解析写入占比 9.62%；L1/L2/L3 估算调用占比 56.74% / 43.25% / 0.01%（【估算】）。
- `boxhead`：捕获 markup 写入 134 条，可解析 54 条 / 节点权重 160；精确 component 模板节点权重覆盖率 80.00%，含嵌套片段展开 100.00%，未匹配节点权重 0.00%，无法解析写入占比 59.70%；L1/L2/L3 估算调用占比 9.35% / 88.75% / 1.90%（【估算】）。
- M0a 静态结论（4 款静态覆盖率机械 100%、组数≤50 饱和）**不等于**运行时全覆盖；本报告按运行时实际 innerHTML 串做形态归因，未匹配/无法解析部分已单列，不夸大。
- 局限：单次运行、单一 viewport 390×844 DPR=1、headless Chrome；采样时长短（战斗/HUD 约 10s 稳态）；未覆盖全部游戏路径（例如未跑完整 3 分钟对战/结算/重赛、boxhead 未跑完整死亡结算与多地图）；探针仅记录 ring 中的 innerHTML/insertAdjacentHTML 写入文本，`el.style.<prop> =` 命名属性赋值与 `el.hidden =` 属性反射只通过 MutationObserver 属性计数体现；`canvas.measureText`/`kernel_step`/GL 计数不在本任务探针内。
- 后续：M1 需要在显式 `mountIR` 原型上实测 `kernel_step=0`/`measureText=0`/单槽 ≤0.05ms 与盒/像素门，本报告的 L1/L2/L3 估算不可当作 M1 证据；M2 需同游戏源码 P0 行为对拍与满足全部 `windowValid` 条件的干净窗 A/B。
