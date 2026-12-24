# DOM Bridge P0 差分验证报告（M102）

> **结论口径速读**：本报告测量 `audit` 自有 `src/dom-bridge/` 桥接逻辑与 **腾讯云原版 Chromium 140 真实 DOM** 的同输入差分行为。**不以 typora shim 当 Oracle**（规避 `docs/08` A1/A3/A4/A5 已证实的 shim 缺陷）。**本报告为非正式计时窗的正确性测量**，不作为 M1/M2 性能硬门或 `windowValid=true` 基线证据。

## 1. 关键结果与确定性自检

| 指标 | 结果 |
|---|---:|
| 独立 P0 用例总数（要求 ≥80） | **146** |
| `pure-js-bridge-core` 通过数 / 通过率（`bridgeCoreP0PassRate`） | **117/146（80.14%）** |
| `bridge-over-dom-adapter` 通过数 / 通过率 | **121/146（82.88%）** |
| 原生 Chrome 臂重跑 2 次 trace 完全一致（确定性自检） | **PASS** |
| `pure-js-bridge-core` 本机重跑 2 次一致 | **PASS** |
| `bridge-over-dom-adapter` 重跑 2 次一致 | **PASS** |
| 3 个故意注入错的负对照全部判为 mismatch | **PASS（3/3）** |

### 1.1 关于 MutationObserver（MO）比对口径的特别说明

MO 是本轮差异的重要来源之一，必须分层看：
- **同值短路差异（真实桥与 Chrome 差异，已计入 mismatch）**：`setAttribute` 同值、`classList` 无变化写入等，Chrome 会产生 MO 记录，而 audit `value-guards` 有意同值短路不产生记录（docs/05 §6.3.2 已声明的设计取舍）。
- **innerHTML / activation / coalesce 类的中间态 MO（这些用例 `compareMo=false` 不比对 MO 条数，DOM 终态与事件仍严格比对）**：桥 `makeInnerHTMLInterceptor` 是 keyed-reconcile 桥，内部 `TreeMutationObserver` 与 W3C `MutationObserver` 不是同一机制（docs/08 A4.8 指出 audit 尚未对外暴露标准 `MutationObserver` 构造器）。在 innerHTML / activation / coalesce 类用例上，桥臂 MO 来自 harness 宿主适配器对中间 reconcile DOM 操作的记录，而 Chrome 来自原生 `innerHTML` 解析器，中间态批次天然不同。**因此这些用例严格比对 Chrome 与桥的事件序列、DOM outerHTML/innerHTML/textContent、属性与 dataset 终态，不比对中间态 MO 条数**；即便如此，`innerHTML` 终态差异（注释丢失、CRLF 未归一、HTML5 闭合规则等）仍被如实抓出并计入 mismatch。

## 2. 三种 armMode 的精确代码覆盖边界（诚实披露，绝不混吹）

- **`chrome-native`（Oracle 臂）**：在腾讯云 Linux Chromium `140.0.7339.16`（`viewport=800×700, DPR=1`）页面真实 DOM 中通过 `page.evaluate` 执行同一份 JSON 计划，录制事件轨迹（`type` / 相对 `target` 路径 / 相对 `currentTarget` 路径 / `eventPhase` / `defaultPrevented` / `cancelable` / `cancelBubble`）、每步 DOM `outerHTML`/`innerHTML`/`textContent`/属性/`dataset`/`checked` 快照、原生 `MutationObserver` 回调批次、以及 `getBoundingClientRect`/`offset*` 数值。
- **`pure-js-bridge-core`（自研桥核心独立臂）**：在**无浏览器 DOM 的纯 JS 宿主模拟层**上执行计划（事件只经 `events.mjs` 的 `addEventListenerW3C`/`removeEventListenerW3C`/`dispatchEventW3C`/`setOnEventHandler`，**绝不调用宿主 `addEventListener`**；属性/class/dataset 走 `value-guards.mjs`；`innerHTML` 走 `describeInnerHTMLInput` + `makeInnerHTMLInterceptor` + `parseTemplate` + `planReconcile`；桥返回 `handled:false` 回退时由纯 JS 片段解析器（复用 `src/reconcile/skeleton.mjs` 的 `tokenizeHtml` 与 `decodeHtmlEntities`）解析为纯 JS 节点；`innerHTML`/`outerHTML` 由纯 JS 序列化器输出）。
  - **该臂内不由 bridge 模块提供、而由宿主契约/简化模型提供的部分（显式声明）**：① checkbox `checked` 翻转与 `preventDefault` 回滚、label 激活转发、`input`/`change` 触发条件属于 `docs/05 §6.2.1` 指定的宿主输入激活层（`tree.js:4888-4964` 合同层，bridge `events.mjs` 本身只负责派发），在本臂由宿主适配层实现并**通过 `dispatchEventW3C` 派发**；② `MutationObserver` 由 `pure-mo.mjs` 纯 JS 微任务批模型模拟；③ `getBoundingClientRect` 由纯 JS 受控样式盒模型近似计算；④ 完整 HTML5 树构建（table foster parenting、active formatting elements 重建等）在纯 JS 回退解析器中只做常用子集。
- **`bridge-over-dom-adapter`（原生 DOM 存储适配器臂）**：桥接守卫、事件注册表与 `dispatchEventW3C`、innerHTML 拦截桥跑在**同一套源码**上，但底层存储是包装了原生 DOM 属性的 UINode 适配器；`getBoundingClientRect`、原生 `MutationObserver`、innerHTML 回退解析与 DOM 序列化真值来自**原生 DOM**。
  - **边界红线**：该臂只能证明「桥守卫 / 事件监听注册与三阶段包装 / innerHTML reconcile 桥在原生 DOM 存储之上未破坏语义」，**绝不把它当成自研 HTML 解析器、自研序列化器或脱离原生 DOM 的全栈等价证明**。

### 2.1 coalesce 覆盖边界（harness 编排 vs 桥合并函数）

> **诚实披露**：【coalesce 覆盖边界诚实披露】8 个 coal-* 用例中的同帧写队列与屏障触发时机由 harness 在桥宿主适配层编排（非桥内部原生调度器自主批处理）：harness 收到 {coalesce:true} 写入时先推入 harness 自有的 ctx.coalesceQueue（此时未调用桥的 innerHTML 拦截器）；仅在显式 flushCoalescer / barrierFlush 步骤时才调用一次桥 innerhtml-bridge.mjs 导出的纯函数 coalesceSameFrameWrites 做按目标合并（保留每个目标最后一次写入）后逐条走 innerHTML 拦截器写回；查询（textContent/innerHTML/query）、几何（getBoundingClientRect）与事件（dispatchEvent）屏障由 harness 的 flushCoalesceBefore* 函数按作用域重叠判断触发（屏障命中时逐条 applyCoalesced 写回、不经合并压缩）。原生 Chrome 臂不识别 {coalesce:true}，而是立即按步骤顺序执行原生 innerHTML 写入，作为「最终可观察终态基准」。因此 8 个 coal-* 用例验证的是：harness 屏障编排 + 桥 coalesceSameFrameWrites 纯合并函数的结果与 Chrome 顺序执行终态的一致性；它们不构成「桥 innerHTML 自研同帧调度器与 Chrome 同帧语义 100% 等价」的证明。

## 3. 运行环境与纪律核验

- 远端环境：`tencent-cloud audit-tencent (Linux x86_64)`；Chromium 可执行文件：`/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome`；Playwright：`1.55.0`。
- Chromium 启动参数：`["--no-sandbox"]`；串行锁：`audit-with-browser-lock (AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900)`（`AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900`）。
- UA：`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36`。
- 远端临时目录：每次运行 `mktemp -d /tmp/dom-p0-verify-XXXXXX` 创建，跑完在 `finally` 中 `rm -rf` 清理；不驻留任何 Chromium 进程；不输出任何 token。
- 非正式计时声明：非正式计时窗：本报告为 DOM P0 行为差分正确性测量（腾讯云 audit-with-browser-lock 串行锁内执行），不测量帧预算/延迟，不作为 M1/M2 性能达标或正式 windowValid=true 基线证据。

## 4. 按覆盖类别分组统计

| 覆盖类别 | 用例数 | pure-js-bridge-core 通过 | bridge-over-dom-adapter 通过 |
|---|---:|---:|---:|
| dataset 与 data-* 属性同步（`dataset`） | 16 | 14/16 | 14/16 |
| classList / class token 语义（`classlist`） | 18 | 8/18 | 9/18 |
| setAttribute / removeAttribute 守卫（`attributes`） | 18 | 13/18 | 14/18 |
| innerHTML 解析 / 实体 / 序列化（`innerhtml`） | 30 | 24/30 | 25/30 |
| 同帧多次写入 coalesce 与屏障（`coalesce`） | 8 | 8/8 | 8/8 |
| W3C 事件捕获/冒泡/once/stop/passive（`events`） | 32 | 28/32 | 28/32 |
| checkbox / label / button 默认激活（`activation`） | 16 | 15/16 | 16/16 |
| 受控样式 getBoundingClientRect（`geometry`） | 8 | 7/8 | 7/8 |

## 5. 负对照（Negative Controls）与确定性自检明细

对 3 个已确认为 PASS 的原生 Chrome trace 分别注入 3 类已知错误，比较器必须 100% 判为 mismatch：

- 负对照 #1（用例 `ev-001`）：篡改事件顺序（交换前两条事件记录） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.events[0].currentTargetPath","expected":"$root/div0/section0","actual":"$root/div0/section0/div0"}`。
- 负对照 #2（用例 `ev-005`）：破坏 once 语义（注入额外一次 once 触发） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.events.length","expected":3,"actual":4}`。
- 负对照 #3（用例 `ds-003`）：破坏 dataset delete 同步（篡改属性删除结果与终态 outerHTML） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.finalDom.outerHTML","expected":"<div><div></div></div>","actual":"<div><div> data-corrupted=\"1\"></div></div>"}`。

## 6. 发现的差异与缺陷清单（如实记录，未修改 `src/dom-bridge/`）

下面按已核实的根因聚类列出全部差异（共 **54** 条「用例 × armMode」mismatch 记录，归为 **13** 个根因/分组条目）。所有 `src/dom-bridge/` 源码均保持只读未改。

### 6.1 根因总索引

| 编号 | 严重度 | 受影响臂 | 用例数 | 根因概述 | 主要修改位置 |
|---|---|---|---:|---|---|
| D-EVENT-01 | P0 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 1 | AT_TARGET 阶段监听器顺序与 Chromium 140 不一致（capture 组先于 bubble 组） | audit/src/dom-bridge/events.mjs:623-661（invokeOnNode 在 isTargetPhase 时不按 capture 分组）与 :679-683（AT_TARGET 单次调用） |
| D-EVENT-02 | P0 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 1 | AT_TARGET capture 监听器调用 stopPropagation() 未阻止同节点 bubble 监听器 | audit/src/dom-bridge/events.mjs:572-577（stopPropagationFn）与 :627-630（节点内循环只检查 immediateStopped） |
| D-EVENT-03 | P1 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 2 | dispatchEventW3C 一次性快照所有节点监听列表，漏触发「派发途中向尚未到达的祖先/目标新注册的监听器」 | audit/src/dom-bridge/events.mjs:614-621（`snapshotsByNode` 一次性预快照全部节点）与 :635-636（`meta.addedSeq > state.startSeq` 全局跳过） |
| D-DS-01 | P1 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 1 | dataset Proxy 未校验属性名合法性：非法键名（含连字符 / data- 前缀）静默写入而 Chrome 抛 SyntaxError | audit/src/dom-bridge/value-guards.mjs:1262-1283（createDataset `toAttrKey` 与 `set` trap） |
| D-CL-02 | P1 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 3 | createGuardedClassList 对非法 token（空串 / 含空格）不抛 DOMException、不保证原子性且 toggle 返回值语义不符 | audit/src/dom-bridge/value-guards.mjs:1362-1384（createGuardedClassList 的 `add` / `remove` / `toggle` 实现） |
| D-ATTR-01 | P2（设计取舍，需 M2 门口径裁决） | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 10 | 同值短路跳过 W3C MutationObserver 属性记录（与 Chrome MO 批次计数不一致） | audit/src/dom-bridge/value-guards.mjs:855-883（setAttributeGuarded 同值早退）、:1347-1359（createGuardedClassList 集合相等早退）、applyAttributeDiff 复用同值早退 |
| D-ATTR-02 | P1 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 2 | 布尔属性 `disabled` 写入值被硬编码覆写为 "disabled"，与 Chrome 保留原字符串不符 | audit/src/dom-bridge/value-guards.mjs:720-725（applyAttributeValue `disabled` 分支） |
| D-CL-01 | P2（宿主类模型设计差异） | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 3 | setAttribute("class", ...) 与 className setter 把 class 压平为去重 token 序列，丢失原始字符串空白/重复项/顺序语义 | audit/src/dom-bridge/value-guards.mjs:861-872（setAttributeGuarded class 分支）与 :962（`delete node.attrs.class`） |
| D-HTML-01 | P1 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 1 | innerHTML 进入 parseTemplate/tokenizeHtml 路径时未做 HTML 输入流换行归一化（\r\n 与 \r 原样保留） | audit/src/reconcile/skeleton.mjs:494 `tokenizeHtml` / `parseTemplate`（未做 \r\n→\n 预处理）与 innerhtml-bridge.mjs:128-145 `classifyPlainStringFastPath`（仅 textOnly 纯文本快路径做了换行归一） |
| D-HTML-02 | P2 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 2 | parseTemplate/buildPlanTree 丢弃 HTML 注释节点导致 innerHTML reconcile 结果丢失 <!--...--> 且残留双空白拼接 | audit/src/reconcile/skeleton.mjs:958 `buildPlanTree`（`if (tok.type === 'comment' // tok.type === 'decl') continue;`）与 innerhtml-bridge.mjs `writeInnerHTML` 把含注释静态串送入 `parseTemplate` |
| D-HTML-04 | P2 | `pure-js-bridge-core`, `bridge-over-dom-adapter` | 1 | innerHTML reconcile 树构建（parseTemplate/buildPlanTree）缺失 HTML5「in body」游离闭合标签恢复规则（游离 </p> 未生成末尾空 <p></p>） | audit/src/reconcile/skeleton.mjs `buildPlanTree` close 标签栈匹配逻辑（约 :1036-1043：只在栈内查找同名开启标签，找不到即忽略） |
| D-HTML-03 | P2（宿主 UINode 已知性能优化，与 Chrome DOM 不同） | `pure-js-bridge-core` | 2 | textContent 同值赋值后 Text 节点身份保留（UINode 同值短路设计）与 Chrome DOM 替换文本节点行为不同 | 宿主 UINode `textContent` setter 同值早退契约（typora tree.js:4339-4342 及 docs/05 §8.3 明确保留的同值短路）与 innerhtml-bridge textOnly 同值 noop |
| D-HTML-05 | P2（DOM 存储适配层交互差异） | `bridge-over-dom-adapter` | 1 | innerHTML 拦截器直接写 style._values 再经 CSSOM 重序列化时给 url() 值额外加上引号（bridge-over-dom-adapter 存储适配层交互） | innerhtml-bridge.mjs applyVirtualPlanOps/updateAttr → setAttributeGuarded（attrs.style 保存原字符串）+ 桥材料化对 target.style._values 写入与宿主 DOM CSSOM setProperty 同步的组合路径 |

### D-EVENT-01 · AT_TARGET 阶段监听器顺序与 Chromium 140 不一致（capture 组先于 bubble 组）（P0）

- **受影响用例（1）**：`ev-002`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`ev-002`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`ev-002`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::ev-002`、`pure-js-bridge-core::ev-002`
- **建议修改位置**：audit/src/dom-bridge/events.mjs:623-661（invokeOnNode 在 isTargetPhase 时不按 capture 分组）与 :679-683（AT_TARGET 单次调用）
- **根因分析**：events.mjs 在 AT_TARGET 阶段把 capture 与 bubble 监听器放在同一轮循环按注册顺序依次触发。但在腾讯云 Chromium 140 实测中，无论通过 `dispatchEvent(new Event())`、`dispatchEvent(new MouseEvent())` 还是 `element.click()`，target 节点上 **capture 监听器全部先执行（保持 capture 内部注册序），随后 bubble 监听器才执行（保持 bubble 内部注册序）**（例：`b1, c1, b2, c2` 注册，Chrome 触发顺序 `c1, c2, b1, b2`，events.mjs 触发 `b1, c1, b2, c2`）。注：这与 docs/05 §6.2.1 文字表述（“按注册顺序一起触发”）存在冲突，M2 门以 Chrome 为 Oracle 时需对齐 Chrome 并同步修订文档。
- **建议修复方案**：在 `dispatchEventW3C` 的 AT_TARGET 阶段分两轮调用 `invokeOnNode`（第一轮只跑 `meta.capture===true`，第二轮跑 `meta.capture===false`，保留 stopPropagation / stopImmediatePropagation 语义），并与 Chief 对齐 docs/05 §6.2.1 文档。

**精确复现示例**：`ev-002` — AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册）（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b1",
    "label": "bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c1",
    "label": "cap1",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b2",
    "label": "bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c2",
    "label": "cap2",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "host",
    "type": "t",
    "bubbles": true,
    "cancelable": true
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events[0].label` | `cap1` | `bub1` |
| `$.events[1].label` | `cap2` | `cap1` |
| `$.events[2].label` | `bub1` | `bub2` |
| `$.events[3].label` | `bub2` | `cap2` |

- Chrome 事件轨迹：`["cap1:t@2(dP=false)","cap2:t@2(dP=false)","bub1:t@2(dP=false)","bub2:t@2(dP=false)"]`
- 桥接事件轨迹：`["bub1:t@2(dP=false)","cap1:t@2(dP=false)","bub2:t@2(dP=false)","cap2:t@2(dP=false)"]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div></div></div>`

### D-EVENT-02 · AT_TARGET capture 监听器调用 stopPropagation() 未阻止同节点 bubble 监听器（P0）

- **受影响用例（1）**：`ev-004`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`ev-004`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`ev-004`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::ev-004`、`pure-js-bridge-core::ev-004`
- **建议修改位置**：audit/src/dom-bridge/events.mjs:572-577（stopPropagationFn）与 :627-630（节点内循环只检查 immediateStopped）
- **根因分析**：Chromium 140 实测：在 target 节点的 capture 监听器中调用 `stopPropagation()`，会阻止传播到祖先冒泡阶段，同时**也会阻止目标节点上非捕获（bubble）监听器的执行**（Chrome 内部 AT_TARGET 分「捕获监听子阶段」与「冒泡监听子阶段」，子阶段边界检查 stop propagation flag）。而 events.mjs 在 AT_TARGET 单轮循环中只检查 `state.immediateStopped`，因此 `stopPropagation()` 后同 target 的 bubble 监听器仍触发（Chrome 2 条事件 vs 桥 4 条事件）。
- **建议修复方案**：AT_TARGET 拆为捕获/冒泡两个子循环，在子循环边界检查 `state.propagationStopped`（同子循环内只被 `immediateStopped` 中断），与 D-EVENT-01 可同一次修复。

**精确复现示例**：`ev-004` — AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为）（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pc",
    "label": "p-cap",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cs",
    "label": "c-cap-stop",
    "options": true,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "stopPropagation"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb1",
    "label": "c-bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb2",
    "label": "c-bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pb",
    "label": "p-bub",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "u",
    "bubbles": true,
    "cancelable": true
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `2` | `4` |
| `$.events[2]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"cancelBubble"…` |
| `$.events[3]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"cancelBubble"…` |

- Chrome 事件轨迹：`["p-cap:u@1(dP=false)","c-cap-stop:u@2(dP=false)"]`
- 桥接事件轨迹：`["p-cap:u@1(dP=false)","c-cap-stop:u@2(dP=false)","c-bub1:u@2(dP=false)","c-bub2:u@2(dP=false)"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`

### D-EVENT-03 · dispatchEventW3C 一次性快照所有节点监听列表，漏触发「派发途中向尚未到达的祖先/目标新注册的监听器」（P1）

- **受影响用例（2）**：`ev-024`、`ev-025`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`ev-024`、`ev-025`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`ev-024`、`ev-025`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::ev-024`、`bridge-over-dom-adapter::ev-025`、`pure-js-bridge-core::ev-024`、`pure-js-bridge-core::ev-025`
- **建议修改位置**：audit/src/dom-bridge/events.mjs:614-621（`snapshotsByNode` 一次性预快照全部节点）与 :635-636（`meta.addedSeq > state.startSeq` 全局跳过）
- **根因分析**：DOM 规范中「added during dispatch 不触发」只针对**当前节点已开始处理其监听器列表之后**新增的监听器；对尚未开始处理的祖先节点（如 target bubble 监听器执行时向祖先 `p` 添加 bubble 监听器），Chrome 在随后冒泡到 `p` 时会触发该新监听器；祖先 capture 阶段向 target 添加的监听器在到达 target 时也会触发（Chromium 140 已实测确认）。events.mjs 在 dispatch 入口一次性快照所有 path 节点并用全局 `startSeq` 过滤 `addedSeq > startSeq`，导致漏触发。
- **建议修复方案**：改为在到达每个节点、即将调用 `invokeOnNode` 时才快照该节点的监听器列表，并移除基于全局 `startSeq` 的 `addedSeq` 过滤。

**精确复现示例**：`ev-024` — 目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测）（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "zz",
    "fnId": "pOld",
    "label": "p-existing",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "zz",
    "fnId": "cFirst",
    "label": "c-first",
    "options": false,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "addListener",
        "targetRef": "p",
        "type": "zz",
        "handlerFnId": "pAdded",
        "label": "p-added-in-bubble",
        "actions": [
          {
            "kind": "log"
          }
        ]
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "zz",
    "bubbles": true
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `3` | `2` |
| `$.events[2]` | `{"type":"zz","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0","eventPhase":3,"bubbles":true,"cancelable":true,"defaultPrevented":false,"cancelBubble":fals…` | `undefined` |

- Chrome 事件轨迹：`["c-first:zz@2(dP=false)","p-existing:zz@3(dP=false)","p-added-in-bubble:zz@3(dP=false)"]`
- 桥接事件轨迹：`["c-first:zz@2(dP=false)","p-existing:zz@3(dP=false)"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`

### D-DS-01 · dataset Proxy 未校验属性名合法性：非法键名（含连字符 / data- 前缀）静默写入而 Chrome 抛 SyntaxError（P1）

- **受影响用例（1）**：`ds-011`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`ds-011`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`ds-011`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::ds-011`、`pure-js-bridge-core::ds-011`
- **建议修改位置**：audit/src/dom-bridge/value-guards.mjs:1262-1283（createDataset `toAttrKey` 与 `set` trap）
- **根因分析**：`ds["foo-bar"] = "1"` 与 `ds["data-foo"] = "2"` 在 Chrome 中抛 `SyntaxError`（`DOMStringMap` 属性名不得包含 `-`（短横线），也不得以 `data-` 开头 —— `("data-foo" in ds)` 在 Chrome 中恒 false）。桥 `createDataset` 的 `toAttrKey` 对任意字符串直接拼接 `data-` + camelToKebab，`set` trap 不抛错直接写入 `attrs["data-foo-bar"]`、`attrs["data-foo"]`（实测 Chrome `<div></div>` vs 桥 `<div data-foo="2" data-foo-bar="1"></div>`）。
- **建议修复方案**：在 `createDataset` Proxy 的 `set` trap 校验 `prop`：含 `-` 或以 `data-` 开头时抛 `SyntaxError`（纯 JS 环境构造 `Error` 并设 `name="SyntaxError"`）；移除 `toAttrKey` 中剥离 `data-` 前缀的分支。

**精确复现示例**：`ds-011` — dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "foo-bar",
    "value": "1"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "data-foo",
    "value": "2"
  },
  {
    "checkpoint": false,
    "op": "datasetKeys",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "snapshot",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div></div>` | `<div data-foo="2" data-foo-bar="1"></div>` |
| `$.finalDom.outerHTML` | `<div><div></div></div>` | `<div><div data-foo="2" data-foo-bar="1"></div></div>` |
| `$.moBatchCount` | `1` | `3` |
| `$.moBatches.length` | `1` | `3` |
| `$.moBatches[1]` | `undefined` | `[{"addedCount":0,"attributeName":"data-foo-bar","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div data-foo="2" data-foo-bar="1"></div></div>`

### D-CL-02 · createGuardedClassList 对非法 token（空串 / 含空格）不抛 DOMException、不保证原子性且 toggle 返回值语义不符（P1）

- **受影响用例（3）**：`cl-009`、`cl-010`、`cl-011`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`cl-009`、`cl-010`、`cl-011`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`cl-009`、`cl-010`、`cl-011`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::cl-009`、`bridge-over-dom-adapter::cl-010`、`bridge-over-dom-adapter::cl-011`、`pure-js-bridge-core::cl-009`、`pure-js-bridge-core::cl-010`、`pure-js-bridge-core::cl-011`
- **建议修改位置**：audit/src/dom-bridge/value-guards.mjs:1362-1384（createGuardedClassList 的 `add` / `remove` / `toggle` 实现）
- **根因分析**：W3C DOMTokenList 规范要求：`add`/`remove`/`replace`/`toggle` 收到空串 token 时抛 `SyntaxError`，收到含 HTML 空白的 token 时抛 `InvalidCharacterError`，且在解析所有参数 token 并确认全部合法前**不得修改任何类（原子性）**。实测桥 `createGuardedClassList`（value-guards.mjs:1362-1384）：`add` 对参数做 `String(n||"").trim()` 后用 `/\s/.test(n)` **静默丢弃**含空格的参数，而其余合法参数照常加入 —— 例如 `classList.add("ok1", "a b")` 桥不抛错、直接把 `"ok1"` 加进 `_classes`（Chrome 抛 InvalidCharacterError 且 `ok1` 不被添加）；`toggle("a b")` / `toggle("")` 桥不抛错并返回布尔 `true`（Chrome 抛错且无返回值）。本轮已移除 harness 自带的 `validateTokenOrThrow` 预校验，以上差异均为 `createGuardedClassList` 原样暴露的真实行为。
- **建议修复方案**：在 `createGuardedClassList` 的 `add`/`remove`/`toggle`/`replace` 入口处先对所有原始参数执行完整 DOMTokenList 校验（`token === ""` 抛 `SyntaxError`，包含 `[\t\n\f\r ]` 任一空白字符抛 `InvalidCharacterError`），校验全部通过后**再一次性**修改 `_classes`（保证抛错时零修改的原子性）。注意 `replace` 同样需先校验 `oldName`/`newName`。

**精确复现示例**：`cl-009` — classList.add 含空格 token 抛 InvalidCharacterError 且不添加任何 token（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "ok1",
      "a b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "ok1"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "snapshot",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div></div>` | `<div class="ok1"></div>` |
| `$.finalDom.outerHTML` | `<div><div></div></div>` | `<div><div class="ok1"></div></div>` |
| `$.moBatchCount` | `1` | `2` |
| `$.moBatches.length` | `1` | `2` |
| `$.moBatches[1]` | `undefined` | `[{"addedCount":0,"attributeName":"class","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div class="ok1"></div></div>`

### D-ATTR-01 · 同值短路跳过 W3C MutationObserver 属性记录（与 Chrome MO 批次计数不一致）（P2（设计取舍，需 M2 门口径裁决））

- **受影响用例（10）**：`attr-002`、`attr-013`、`attr-015`、`attr-016`、`cl-005`、`cl-007`、`cl-012`、`cl-013`、`ds-014`、`geo-008`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`attr-002`、`attr-013`、`attr-015`、`attr-016`、`cl-005`、`cl-007`、`cl-012`、`cl-013`、`ds-014`、`geo-008`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`attr-002`、`attr-015`、`attr-016`、`cl-005`、`cl-012`、`cl-013`、`ds-014`、`geo-008`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::attr-002`、`bridge-over-dom-adapter::attr-015`、`bridge-over-dom-adapter::attr-016`、`bridge-over-dom-adapter::cl-005`、`bridge-over-dom-adapter::cl-012`、`bridge-over-dom-adapter::cl-013`、`bridge-over-dom-adapter::ds-014`、`bridge-over-dom-adapter::geo-008`、`pure-js-bridge-core::attr-002`、`pure-js-bridge-core::attr-013`、`pure-js-bridge-core::attr-015`、`pure-js-bridge-core::attr-016`、`pure-js-bridge-core::cl-005`、`pure-js-bridge-core::cl-007`、`pure-js-bridge-core::cl-012`、`pure-js-bridge-core::cl-013`、`pure-js-bridge-core::ds-014`、`pure-js-bridge-core::geo-008`
- **建议修改位置**：audit/src/dom-bridge/value-guards.mjs:855-883（setAttributeGuarded 同值早退）、:1347-1359（createGuardedClassList 集合相等早退）、applyAttributeDiff 复用同值早退
- **根因分析**：Chrome DOM 规范规定：即便 `setAttribute("title","same")` 与当前值相同、`classList.add` 添加已存在的类、`applyAttributeDiff` 写同值属性，Chrome **仍会**投递 `MutationObserver` 记录（但可不重算布局/样式）。桥 `value-guards` 做同值短路（`unchangedResult("same-value")`）跳过一切变更通知（`docs/05 §6.3.2` 已声明的性能取舍：9 款游戏 `new MutationObserver` 源码实测为 0）。因此 MO 维度（批次计数 / 批内属性记录条数与 `oldValue`）与 Chrome 不一致，而 DOM 最终属性值一致。注：在 pure-js-bridge-core、bridge-over-dom-adapter 臂上均观测到该差异。
- **建议修复方案**：保持引擎内部 layout/paint 短路不动；若 M2 门要求 W3C MutationObserver 严格一致，则在独立轻量 W3C `MutationObserver` 缓冲中补记同值 `attributes` 记录（与 layout 脏解耦），或明确 M2 P0 口径不含 MO 批次计数。

**精确复现示例**：`ds-014` — dataset 连写同值与改值对 data-* 属性与 MO 的影响（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 2
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-counter"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"data-counter","oldValue":"1","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |
| `$.steps[5].moBatchCountSoFar` | `3` | `2` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div data-counter="2"></div></div>`
- 桥 outerHTML：`<div><div data-counter="2"></div></div>`

### D-ATTR-02 · 布尔属性 `disabled` 写入值被硬编码覆写为 "disabled"，与 Chrome 保留原字符串不符（P1）

- **受影响用例（2）**：`act-008`、`attr-012`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`act-008`、`attr-012`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`attr-012`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::attr-012`、`pure-js-bridge-core::act-008`、`pure-js-bridge-core::attr-012`
- **建议修改位置**：audit/src/dom-bridge/value-guards.mjs:720-725（applyAttributeValue `disabled` 分支）
- **根因分析**：`applyAttributeValue` 对布尔属性 `disabled` 执行 `attrs.disabled = "disabled"`，无论传入 `""` 还是 `"false"`。Chrome 中 `setAttribute("disabled", "false")` 或 `setAttribute("disabled", "")` 在 `getAttribute` 与 `outerHTML` 中**原样保留**传入字符串（布尔语义只看 `hasAttribute` 存在性）。本 finding 实际受影响用例为 `act-008`、`attr-012`（受影响臂：pure-js-bridge-core、bridge-over-dom-adapter）。
- **建议修复方案**：布尔属性同样 `attrs[key] = strValue` 原样保存字符串；宿主 UINode 的布尔 `disabled` getter 应通过 `hasAttribute("disabled")` 判定（而非依赖 `attrs.disabled` 非空字符串特判），避免篡改内容属性值。

**精确复现示例**：`attr-012` — disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化）（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "disabled",
    "value": "false"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "disabled"
  },
  {
    "checkpoint": false,
    "op": "snapshot",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |
| `$.finalDom.outerHTML` | `<div><div disabled="false"></div></div>` | `<div><div disabled="disabled"></div></div>` |
| `$.steps[3].value` | `false` | `disabled` |
| `$.steps[4].snapshot.attributes.disabled` | `false` | `disabled` |
| `$.steps[4].snapshot.outerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div disabled="false"></div></div>`
- 桥 outerHTML：`<div><div disabled="disabled"></div></div>`

### D-CL-01 · setAttribute("class", ...) 与 className setter 把 class 压平为去重 token 序列，丢失原始字符串空白/重复项/顺序语义（P2（宿主类模型设计差异））

- **受影响用例（3）**：`cl-004`、`cl-014`、`cl-017`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`cl-004`、`cl-014`、`cl-017`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`cl-004`、`cl-014`、`cl-017`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::cl-004`、`bridge-over-dom-adapter::cl-014`、`bridge-over-dom-adapter::cl-017`、`pure-js-bridge-core::cl-004`、`pure-js-bridge-core::cl-014`、`pure-js-bridge-core::cl-017`
- **建议修改位置**：audit/src/dom-bridge/value-guards.mjs:861-872（setAttributeGuarded class 分支）与 :962（`delete node.attrs.class`）
- **根因分析**：Chrome 中 `class` 是普通字符串内容属性：`setAttribute("class", " b  a b ")` 后 `getAttribute("class")` 保留字面 `" b  a b "`（`classList` token 集合另算为 `["b","a"]`）；`"alpha beta"` 改为 `"beta alpha"` 会更新字符串顺序。桥 `setAttributeGuarded` 用 `parseClassTokens` 去重后只存 `_classes` Set 并 `delete node.attrs.class`，序列化时输出规范化 token 串（`"b a"`、`"alpha beta"`）。这是 `UINode` 以 Set 存类名的架构取舍。
- **建议修复方案**：若需严格对齐 `getAttribute("class")`/`outerHTML` 字符串，可在 `attrs.class` 额外缓存原始赋值字符串（`classList` 写操作时更新为 token 序列串）；若 M2 门只关心 token 集合语义，可声明为已知宿主模型差异。

**精确复现示例**：`cl-004` — setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "class",
    "value": " b  a b "
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "a"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "snapshot",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |
| `$.finalDom.outerHTML` | `<div><div class="b a b"></div></div>` | `<div><div class="b a"></div></div>` |
| `$.steps[5].value` | ` b  a b ` | `b a` |
| `$.steps[6].snapshot.attributes.class` | `b a b` | `b a` |
| `$.steps[6].snapshot.outerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div class="b a b"></div></div>`
- 桥 outerHTML：`<div><div class="b a"></div></div>`

### D-HTML-01 · innerHTML 进入 parseTemplate/tokenizeHtml 路径时未做 HTML 输入流换行归一化（\r\n 与 \r 原样保留）（P1）

- **受影响用例（1）**：`html-013`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`html-013`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`html-013`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::html-013`、`pure-js-bridge-core::html-013`
- **建议修改位置**：audit/src/reconcile/skeleton.mjs:494 `tokenizeHtml` / `parseTemplate`（未做 \r\n→\n 预处理）与 innerhtml-bridge.mjs:128-145 `classifyPlainStringFastPath`（仅 textOnly 纯文本快路径做了换行归一）
- **根因分析**：HTML5 规范要求解析器在输入流预处理阶段把 `\r\n` 与孤立 `\r` 统一转成 `\n`。桥的 `innerHTML` 拦截器只在 `textOnly` 纯文本快路径执行了 `.replace(/\r\n?/g, "\n")`；含标签 `<p>a\r\nb\rc</p>` 进入 `parseTemplate` → `planReconcile` 的 reconcile 分支，全程未归一化换行，把 `\r\n` 原样写进文本节点（Chrome `<p>a\nb\nc</p>` vs 桥 `<p>a\r\nb\rc</p>`）。**两臂路径核实**：以下受影响用例在两臂均走了 `makeInnerHTMLInterceptor` 的 **`reconcile`（`parseTemplate`/`planReconcile`）路径**，并非原生 DOM 解析器回退（原生 `innerHTML` 回退只在 interceptor 返回 `handled:false` 时触发）：html-013（pure-js-bridge-core=textOnly/reconcile, bridge-over-dom-adapter=textOnly/reconcile）。因此两臂差异同源（根因在共享的 `parseTemplate`/`tokenizeHtml` 层，与存储底座是纯 JS 还是原生 DOM 无关）。
- **建议修复方案**：在 `src/reconcile/skeleton.mjs` 的 `parseTemplate` / `parseHtml` 入口统一执行 `source.replace(/\r\n?/g, "\n")`（HTML 输入流换行预处理），使所有走 `parseTemplate` 的桥路径一致归一（该文件不在本任务 scope 内，需另立修复任务）。

**精确复现示例**：`html-013` — innerHTML 文本 \r\n 与 \r 归一化为 \n（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "line1\r\nline2\rend"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>a\r\nb\rc</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>a\nb\nc</p></div>` | `<div><p>a\nbc</p></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>a\nb\nc</p></div></div>` | `<div><div><p>a\nbc</p></div></div>` |
| `$.finalDom.textContent` | `a\nb\nc` | `a\nbc` |
| `$.steps[6].value` | `a\nb\nc` | `a\nbc` |
| `$.steps[7].value` | `<p>a\nb\nc</p>` | `<p>a\nbc</p>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div><p>a\nb\nc</p></div></div>`
- 桥 outerHTML：`<div><div><p>a\nbc</p></div></div>`

### D-HTML-02 · parseTemplate/buildPlanTree 丢弃 HTML 注释节点导致 innerHTML reconcile 结果丢失 <!--...--> 且残留双空白拼接（P2）

- **受影响用例（2）**：`html-020`、`html-029`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`html-020`、`html-029`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`html-020`、`html-029`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::html-020`、`bridge-over-dom-adapter::html-029`、`pure-js-bridge-core::html-020`、`pure-js-bridge-core::html-029`
- **建议修改位置**：audit/src/reconcile/skeleton.mjs:958 `buildPlanTree`（`if (tok.type === 'comment' || tok.type === 'decl') continue;`）与 innerhtml-bridge.mjs `writeInnerHTML` 把含注释静态串送入 `parseTemplate`
- **根因分析**：Chrome 原生 `innerHTML` 保留注释节点（`innerHTML`/`outerHTML` 含 `<!-- note -->` 或 `<!--c-->`，但 `textContent` 不含注释文本 —— 两例 Chrome 与桥的 `textContent` 一致）。桥的 `writeInnerHTML` 对含注释的普通 HTML 串返回 `handled:true, kind:"reconcile"`，而 `skeleton.mjs` 的 `buildPlanTree` 直接 `continue` 丢弃所有 `comment` token：所以生成的 DOM 完全没有 Comment 节点，序列化时相邻文本节点拼接导致注释两侧空格直接相邻（如 `html-029` Chrome 为 `"Hello & "` + 注释 + `" world "`，桥把注释去掉后变成两个连续空格 `"Hello &  world "`；`html-020` Chrome `<p>a<!-- note -->b</p>` 变成 `<p>ab</p>`）。**两臂路径核实**：受影响用例在两臂均走桥 **`reconcile` 路径**（非原生 innerHTML 回退），差异同源：html-020（pure-js-bridge-core=reconcile, bridge-over-dom-adapter=reconcile）；html-029（pure-js-bridge-core=reconcile, bridge-over-dom-adapter=reconcile）。
- **建议修复方案**：对纯静态字符串中携带 `<!--` 注释的 innerHTML 写入，在 `innerhtml-bridge.mjs` 前置判定为不走骨架 reconcile、回退完整 HTML 片段解析（或扩展计划树支持 Comment 节点并在 materialize 时创建 Comment 节点，注意评估 shapeKey/节点计数契约）。

**精确复现示例**：`html-020` — 注释节点在 innerHTML 序列化中保留但不进入 textContent（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>a<!-- note -->b</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>a<!-- note -->b</p></div>` | `<div><p>ab</p></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>a<!-- note -->b</p></div></div>` | `<div><div><p>ab</p></div></div>` |
| `$.steps[4].value` | `<p>a<!-- note -->b</p>` | `<p>ab</p>` |
| `$.steps[5].value` | `<div><p>a<!-- note -->b</p></div>` | `<div><p>ab</p></div>` |
| `$.steps[6].snapshot.innerHTML` | `<p>a<!-- note -->b</p>` | `<p>ab</p>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div><p>a<!-- note -->b</p></div></div>`
- 桥 outerHTML：`<div><div><p>ab</p></div></div>`

### D-HTML-04 · innerHTML reconcile 树构建（parseTemplate/buildPlanTree）缺失 HTML5「in body」游离闭合标签恢复规则（游离 </p> 未生成末尾空 <p></p>）（P2）

- **受影响用例（1）**：`html-019`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`、`bridge-over-dom-adapter`
- **臂 `pure-js-bridge-core` 实际失败用例**：`html-019`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`html-019`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::html-019`、`pure-js-bridge-core::html-019`
- **建议修改位置**：audit/src/reconcile/skeleton.mjs `buildPlanTree` close 标签栈匹配逻辑（约 :1036-1043：只在栈内查找同名开启标签，找不到即忽略）
- **根因分析**：HTML5「in body」树构建规则规定：当遇到 `</p>` 闭合标签但当前作用域内**没有开启的 `<p>` 元素**时，解析器要插入一个新的空 `<p>` 元素再立即关闭它。因此 `<p>para<div>block</div></p>` 经 Chrome HTML5 parser 的输出是 `<p>para</p><div>block</div><p></p>`（`<div>` 开启时关闭了第一个 `<p>`，末尾游离 `</p>` 生成了空 `<p></p>`）。而桥的 `parseTemplate`/`buildPlanTree` 只把 `</p>` 当栈匹配关闭标记处理，找不到栈内开启的 `p` 就直接忽略，结果 root children 只有 `p` 和 `div`，缺少末尾 `<p></p>`。**两臂路径核实**：本用例在两臂的 `makeInnerHTMLInterceptor` 均返回 `{handled:true, kind:"reconcile"}`，**两臂都走桥 `parseTemplate`/`planReconcile` 树构建而非原生 DOM `innerHTML` 回退**，因此两臂差异同源：html-019（pure-js-bridge-core=reconcile, bridge-over-dom-adapter=reconcile）。
- **建议修复方案**：若 innerHTML reconcile 准入要保持与 Chrome 字符串 innerHTML 等价，可在 `parseTemplate`/`buildPlanTree` 补齐常用 HTML5 闭合恢复规则（至少游离 `</p>` 生成空 `<p>`），或在 `innerhtml-bridge.mjs` 对含未闭合/跨块级 `<p>` 结构的复杂静态输入改走完整 HTML5 parser fallback。

**精确复现示例**：`html-019` — p 标签遇到块级 div 自动闭合（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>para<div>block</div></p>"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>para</p><div>block</div><p></p></div>` | `<div><p>para</p><div>block</div></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>para</p><div>block</div><p></p></div></div>` | `<div><div><p>para</p><div>block</div></div></div>` |
| `$.steps[3].value` | `<p>para</p><div>block</div><p></p>` | `<p>para</p><div>block</div>` |
| `$.steps[4].value` | `<div><p>para</p><div>block</div><p></p></div>` | `<div><p>para</p><div>block</div></div>` |
| `$.steps[6].snapshot.innerHTML` | `<p>para</p><div>block</div><p></p>` | `<p>para</p><div>block</div>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div><p>para</p><div>block</div><p></p></div></div>`
- 桥 outerHTML：`<div><div><p>para</p><div>block</div></div></div>`

### D-HTML-03 · textContent 同值赋值后 Text 节点身份保留（UINode 同值短路设计）与 Chrome DOM 替换文本节点行为不同（P2（宿主 UINode 已知性能优化，与 Chrome DOM 不同））

- **受影响用例（2）**：`html-010`、`html-015`
- **受影响臂（由当次真实 mismatch 计算）**：`pure-js-bridge-core`
- **臂 `pure-js-bridge-core` 实际失败用例**：`html-010`、`html-015`
- **实际失败（臂 × 用例）对**：`pure-js-bridge-core::html-010`、`pure-js-bridge-core::html-015`
- **建议修改位置**：宿主 UINode `textContent` setter 同值早退契约（typora tree.js:4339-4342 及 docs/05 §8.3 明确保留的同值短路）与 innerhtml-bridge textOnly 同值 noop
- **根因分析**：Chromium 140 实测：`el.textContent = el.textContent`（同值再赋）会替换旧 Text 节点（`firstChild` 引用变为新节点，`textContentIdentityCheck` 返回 `false`）。宿主 UINode / 桥 `textOnly` 同值短路保留原 Text 节点（返回 `true`）。这是 docs/05 §8.3 为消除 HUD 大量同值无效刷新而刻意设计的性能优化。
- **建议修复方案**：保持内部同值短路（不改变文本值与视觉结果）；若 M2 门不检查 Text 节点对象引用恒等性，建议在 P0 口径中显式豁免该引用同一性检查并记录为已知设计取舍。

**精确复现示例**：`html-010` — innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点（armMode=`pure-js-bridge-core`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<b>old</b>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.steps[7].value` | `false` | `true` |
| `$.steps[9].value` | `false` | `true` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div>纯文本 123</div></div>`
- 桥 outerHTML：`<div><div>纯文本 123</div></div>`

### D-HTML-05 · innerHTML 拦截器直接写 style._values 再经 CSSOM 重序列化时给 url() 值额外加上引号（bridge-over-dom-adapter 存储适配层交互）（P2（DOM 存储适配层交互差异））

- **受影响用例（1）**：`html-026`
- **受影响臂（由当次真实 mismatch 计算）**：`bridge-over-dom-adapter`
- **臂 `bridge-over-dom-adapter` 实际失败用例**：`html-026`
- **实际失败（臂 × 用例）对**：`bridge-over-dom-adapter::html-026`
- **建议修改位置**：innerhtml-bridge.mjs applyVirtualPlanOps/updateAttr → setAttributeGuarded（attrs.style 保存原字符串）+ 桥材料化对 target.style._values 写入与宿主 DOM CSSOM setProperty 同步的组合路径
- **根因分析**：本用例在 `bridge-over-dom-adapter` 臂失败、`pure-js-bridge-core` 臂通过（见上方受影响臂与对列表）。步骤写入 `<div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">`：Chrome 原生 `setAttribute("style", ...)` 保留 `style` 属性原文（`background-image:url(data:image/png;base64,AAAA);width:20px`）；而在 bridge-over-dom-adapter 中，桥材料化先把 `attrs.style` 写原串，随后 interceptor 的 style 同步路径又把值经 `style.setProperty` 写回 DOM CSSOM，CSSOM 序列化自动把 `url(...)` 规范成 `url("...")`（并在 outerHTML 中再转义引号为 `&quot;`），导致 `getAttribute("style")` 与 `innerHTML`/`outerHTML` 中的 `style="..."` 字符串与输入原文出现引号差异（URL 实际语义未变、纯 JS 序列化无此差异）。
- **建议修复方案**：这是 bridge-over-dom-adapter 材料化对 DOM CSSOM 双写（先 setAttribute style 再逐 prop setProperty）引起的适配层序列化差异；桥接宿主若直接写 `style` 字符串一次即可保留原文，或对含 `url(...)` 内联样式保持单次原子写入避免 CSSOM 重格式化。

**精确复现示例**：`html-026` — innerHTML 中 data URI 内联样式分号不截断且属性可读（armMode=`bridge-over-dom-adapter`）

操作计划（JSON steps，可直接喂给 `executePlanOnBackend`）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div id=\"bg\" style=\"background-image:url(data:image/png;base64,AAAA);width:20px\">x</div>"
  },
  {
    "checkpoint": false,
    "op": "queryFirst",
    "targetRef": "host",
    "selector": "#bg",
    "as": "bg"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "bg",
    "name": "style"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "bg",
    "name": "id"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "op": "snapshot",
    "targetRef": "host",
    "recordCheckpoint": false
  }
]
```
期望 vs 实际差异（字段级）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div></div>` | `<div><div id="bg" style="background-image:url(&quot;data:image/png;base64,AAAA&quot;);width:20px">x</div></div>` |
| `$.finalDom.outerHTML` | `<div><div><div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div></div></div>` | `<div><div><div id="bg" style="background-image:url(&quot;data:image/png;base64,AAAA&quot;);width:20px">x</div></div></div>` |
| `$.steps[4].value` | `background-image:url(data:image/png;base64,AAAA);width:20px` | `background-image: url("data:image/png;base64,AAAA"); width: 20px;` |
| `$.steps[6].value` | `<div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div>` | `<div id="bg" style="background-image:url(&quot;data:image/png;base64,AAAA&quot;);width:20px">x</div>` |
| `$.steps[7].snapshot.innerHTML` | `<div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div>` | `<div id="bg" style="background-image:url(&quot;data:image/png;base64,AAAA&quot;);width:20px">x</div>` |

- Chrome 事件轨迹：`[]`
- 桥接事件轨迹：`[]`
- Chrome outerHTML：`<div><div><div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">x</div></div></div>`
- 桥 outerHTML：`<div><div><div id="bg" style="background-image:url(&quot;data:image/png;base64,AAAA&quot;);width:20px">x</div></div></div>`

## 7. 全用例逐条结果总表

| 用例 ID | 类别 | 标题 | pure-js-bridge-core | bridge-over-dom-adapter | Chrome 2 次重跑一致 |
|---|---|---|---|---|---|
| `ds-001` | dataset | dataset 基本赋值映射到 data-* 属性并字符串化 | PASS | PASS | 是 |
| `ds-002` | dataset | dataset camelCase 属性映射 kebab-case data-* 与覆盖写 | PASS | PASS | 是 |
| `ds-003` | dataset | delete el.dataset.x 同步删除 getAttribute 与 hasAttribute (A1 防回潮) | PASS | PASS | 是 |
| `ds-004` | dataset | 删除不存在的 dataset 键幂等返回 true 且无 MO 属性回调 | PASS | PASS | 是 |
| `ds-005` | dataset | delete dataset 后重新赋值可再次写入并同步属性 | PASS | PASS | 是 |
| `ds-006` | dataset | 先 setAttribute 写 data-* 后通过 dataset 读取与删除 | PASS | PASS | 是 |
| `ds-007` | dataset | dataset 对象身份稳定 el.dataset === el.dataset | PASS | PASS | 是 |
| `ds-008` | dataset | Object.keys(dataset) 枚举多个键与删除后的键集合 | PASS | PASS | 是 |
| `ds-009` | dataset | dataset 值支持中文与空串与数字 0 与 false 字符串 | PASS | PASS | 是 |
| `ds-010` | dataset | dataset 键含下划线或连字符的映射规则 | PASS | PASS | 是 |
| `ds-011` | dataset | dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性 | MISMATCH | MISMATCH | 是 |
| `ds-012` | dataset | setAttribute 属性名大小写归一 DATA-Test 后 dataset.test 可读 | PASS | PASS | 是 |
| `ds-013` | dataset | classList 与 dataset 同元素交替写入互不干扰 | PASS | PASS | 是 |
| `ds-014` | dataset | dataset 连写同值与改值对 data-* 属性与 MO 的影响 | MISMATCH | MISMATCH | 是 |
| `ds-015` | dataset | removeAttribute(data-*) 后 dataset 读为 undefined / in 为 false | PASS | PASS | 是 |
| `ds-016` | dataset | 子元素 dataset 删除不影响父元素同名 data 属性 | PASS | PASS | 是 |
| `cl-001` | classlist | classList.add 单 token 与 contains/value | PASS | PASS | 是 |
| `cl-002` | classlist | classList 多 token 按插入顺序输出 classList.value 与 length | PASS | PASS | 是 |
| `cl-003` | classlist | classList.remove 删除部分类后剩余 token 保持原插入顺序 | PASS | PASS | 是 |
| `cl-004` | classlist | setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome | MISMATCH | MISMATCH | 是 |
| `cl-005` | classlist | classList.add 重复添加已有类不改变顺序也不新增重复项 | MISMATCH | MISMATCH | 是 |
| `cl-006` | classlist | classList.toggle 无 force 参数来回切换返回布尔值 | PASS | PASS | 是 |
| `cl-007` | classlist | classList.toggle 显式 force true/false 幂等返回当前状态 | MISMATCH | PASS | 是 |
| `cl-008` | classlist | classList.toggle(name, 0/""/null) 非布尔 force 值按布尔转换 | PASS | PASS | 是 |
| `cl-009` | classlist | classList.add 含空格 token 抛 InvalidCharacterError 且不添加任何 token | MISMATCH | MISMATCH | 是 |
| `cl-010` | classlist | classList.add 空字符串 token 抛 SyntaxError 且不产生 class 属性 | MISMATCH | MISMATCH | 是 |
| `cl-011` | classlist | classList.toggle 含空格或空串 token 抛异常且不改变现有类 | MISMATCH | MISMATCH | 是 |
| `cl-012` | classlist | classList.replace 正常替换与替换目标已存在时去重 | MISMATCH | MISMATCH | 是 |
| `cl-013` | classlist | classList.replace oldName 不存在或同名替换的返回值 | MISMATCH | MISMATCH | 是 |
| `cl-014` | classlist | classList.value setter 多空格字符串解析为 token 集合 | MISMATCH | MISMATCH | 是 |
| `cl-015` | classlist | removeAttribute(class) 清空所有类且不残留 token | PASS | PASS | 是 |
| `cl-016` | classlist | classList.item 按顺序取 token 越界返回 null 与 length | PASS | PASS | 是 |
| `cl-017` | classlist | 同集合不同空白的 class 重复写入对最终 token 序列一致 | MISMATCH | MISMATCH | 是 |
| `cl-018` | classlist | 连续 classList add/remove 后 getAttribute(class) 与 token 同步 | PASS | PASS | 是 |
| `attr-001` | attributes | setAttribute 首次写 title 产生一次 MO attributes 批次 | PASS | PASS | 是 |
| `attr-002` | attributes | setAttribute 同名同值连续写：bridge 同值短路对 MO 批次数 vs Chrome 行为 | MISMATCH | MISMATCH | 是 |
| `attr-003` | attributes | setAttribute 同名不同值依次写触发对应 MO 记录 | PASS | PASS | 是 |
| `attr-004` | attributes | 属性名大小写归一：DATA-Mode / ARIA-Label 存为小写属性名 | PASS | PASS | 是 |
| `attr-005` | attributes | 属性名大小写不同读取同一属性：removeAttribute(DATA-FOO) 删除小写存储 | PASS | PASS | 是 |
| `attr-006` | attributes | setAttribute 数字/布尔值统一转字符串存储 | PASS | PASS | 是 |
| `attr-007` | attributes | removeAttribute 删除不存在的属性不触发 MO 且保持幂等 | PASS | PASS | 是 |
| `attr-008` | attributes | removeAttribute 真实存在的属性触发一次 MO attributes 记录并清空值 | PASS | PASS | 是 |
| `attr-009` | attributes | toggleAttribute 无 force 切换存在性，带 force 幂等 | PASS | PASS | 是 |
| `attr-010` | attributes | 布尔属性 hidden 写入空串存在即隐藏，removeAttribute 恢复 | PASS | PASS | 是 |
| `attr-011` | attributes | button 布尔属性 disabled IDL 与属性存在性同步（disabled setter / setAttribute） | PASS | PASS | 是 |
| `attr-012` | attributes | disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化） | MISMATCH | MISMATCH | 是 |
| `attr-013` | attributes | id 属性 setAttribute 与 removeAttribute 后 IDL id 与 getAttribute 同步 | MISMATCH | PASS | 是 |
| `attr-014` | attributes | style 内联属性写入含 data URI 分号不被截断且序列化保留完整 url | PASS | PASS | 是 |
| `attr-015` | attributes | applyAttributeDiff 批量差异更新只写真正变化的属性 | MISMATCH | MISMATCH | 是 |
| `attr-016` | attributes | setAttribute 写入 src 相对字符串保留原值（不解析成绝对 URL） | MISMATCH | MISMATCH | 是 |
| `attr-017` | attributes | 多属性批量写入在同一微任务内合并为一个 MutationObserver 批次 | PASS | PASS | 是 |
| `attr-018` | attributes | aria-* 与 data-* 多值覆盖后属性快照与 outerHTML 一致 | PASS | PASS | 是 |
| `html-001` | innerhtml | innerHTML 解码常见实体 &amp; &lt; &gt; &quot; &#39; &nbsp; | PASS | PASS | 是 |
| `html-002` | innerhtml | innerHTML 属性值实体解码：title 与 href 中的 &amp; &quot; | PASS | PASS | 是 |
| `html-003` | innerhtml | 实体只解码一次：&amp;lt; 解码为字面 &lt; 不二次变成标签 | PASS | PASS | 是 |
| `html-004` | innerhtml | 数字字符引用十进制与十六进制（&#65; &#x41; &#0; 替换 U+FFFD） | PASS | PASS | 是 |
| `html-005` | innerhtml | innerHTML getter 序列化保留标签结构（区别于 typora 返回 textContent） | PASS | PASS | 是 |
| `html-006` | innerhtml | innerHTML 序列化 round-trip：读回 innerHTML 再写回不丢结构 | PASS | PASS | 是 |
| `html-007` | innerhtml | innerHTML 含 script 标签：脚本不执行且文本保留 | PASS | PASS | 是 |
| `html-008` | innerhtml | innerHTML 含 onerror 属性与 <img>：属性字符串保留但不执行业务脚本 | PASS | PASS | 是 |
| `html-009` | innerhtml | innerHTML 多层嵌套标签与文本混合查询 textContent 顺序 | PASS | PASS | 是 |
| `html-010` | innerhtml | innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点 | MISMATCH | PASS | 是 |
| `html-011` | innerhtml | innerHTML 赋纯空格 "   " 保留空白 Text 节点而不是清空 | PASS | PASS | 是 |
| `html-012` | innerhtml | innerHTML 赋空串清空子节点，再次赋空串为 noop | PASS | PASS | 是 |
| `html-013` | innerhtml | innerHTML 文本 \r\n 与 \r 归一化为 \n | MISMATCH | MISMATCH | 是 |
| `html-014` | innerhtml | textContent 写入不解析 < 与 & 标签与实体 | PASS | PASS | 是 |
| `html-015` | innerhtml | textContent 同值连续写入复用唯一 Text 节点且不破坏引用 | MISMATCH | PASS | 是 |
| `html-016` | innerhtml | void 元素 img/br/input 序列化不带闭合标签且保留属性 | PASS | PASS | 是 |
| `html-017` | innerhtml | HTML 属性名与标签名大写输入归一为小写序列化 | PASS | PASS | 是 |
| `html-018` | innerhtml | 未闭合 li 自动闭合与嵌套结构序列化 | PASS | PASS | 是 |
| `html-019` | innerhtml | p 标签遇到块级 div 自动闭合 | MISMATCH | MISMATCH | 是 |
| `html-020` | innerhtml | 注释节点在 innerHTML 序列化中保留但不进入 textContent | MISMATCH | MISMATCH | 是 |
| `html-021` | innerhtml | innerHTML 写 table>tr>td 自动补 tbody 的 Chrome HTML5 树构建规则 | PASS | PASS | 是 |
| `html-022` | innerhtml | innerHTML 连续多次结构化模板写入相同骨架：保结构且文本更新正确 | PASS | PASS | 是 |
| `html-023` | innerhtml | innerHTML 结构化模板切换标签形态后 DOM 终态与 Chrome 一致 | PASS | PASS | 是 |
| `html-024` | innerhtml | bridge 外部 textContent 修改后再走 innerHTML 结构化写入不残留旧文本 | PASS | PASS | 是 |
| `html-025` | innerhtml | innerHTML 同帧连续两次写不同骨架：后写覆盖先写终态一致 | PASS | PASS | 是 |
| `html-026` | innerhtml | innerHTML 中 data URI 内联样式分号不截断且属性可读 | PASS | MISMATCH | 是 |
| `html-027` | innerhtml | innerHTML 嵌套 input checkbox 后通过查询设置 checked 并读取状态 | PASS | PASS | 是 |
| `html-028` | innerhtml | innerHTML 删除旧子节点后对其旧引用监听器的派发不再影响新 DOM | PASS | PASS | 是 |
| `html-029` | innerhtml | innerHTML 文本含相邻文本节点合并：连续实体与普通文本连成单文本流 | MISMATCH | MISMATCH | 是 |
| `html-030` | innerhtml | innerHTML 子树 data-* 与 class 在多次同模板重写后属性快照正确 | PASS | PASS | 是 |
| `coal-001` | coalesce | 同帧两次 coalesce innerHTML 写入合并为最后一次写入的终态与顺序 | PASS | PASS | 是 |
| `coal-002` | coalesce | 同帧对两个不同目标各写两次 coalesce：各保留各自最后一次写 | PASS | PASS | 是 |
| `coal-003` | coalesce | coalesce 后读几何 getBoundingClientRect 必须先 flush 未落盘的 innerHTML | PASS | PASS | 是 |
| `coal-004` | coalesce | coalesce 后读 textContent 查询屏障先 flush 再返回文本 | PASS | PASS | 是 |
| `coal-005` | coalesce | coalesce 后同步 dispatchEvent 事件屏障先 flush 保证监听器读到新 DOM | PASS | PASS | 是 |
| `coal-006` | coalesce | coalesce 跨 barrierFlush 显式屏障后多次写顺序执行终态一致 | PASS | PASS | 是 |
| `coal-007` | coalesce | 同帧 coalesce 连续三次同骨架文本更新收敛到最终文本 | PASS | PASS | 是 |
| `coal-008` | coalesce | 非 coalesce 普通 innerHTML 顺序执行：中间态可被同步事件观察到时顺序一致 | PASS | PASS | 是 |
| `ev-001` | events | 事件捕获 outer->mid -> 目标 AT_TARGET -> 冒泡 mid->outer 精确顺序与 eventPhase | PASS | PASS | 是 |
| `ev-002` | events | AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册） | MISMATCH | MISMATCH | 是 |
| `ev-003` | events | bubbles:false 事件仍走祖先 capture 与 AT_TARGET，不走祖先 bubble | PASS | PASS | 是 |
| `ev-004` | events | AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为） | MISMATCH | MISMATCH | 是 |
| `ev-005` | events | once:true 监听器只触发一次，第二次 dispatch 不再调用 | PASS | PASS | 是 |
| `ev-006` | events | 捕获路径祖先 once:true 触发一次后移除不影响目标监听 | PASS | PASS | 是 |
| `ev-007` | events | 同节点多次 once:true 监听器在同一次派发中各自触发一次 | PASS | PASS | 是 |
| `ev-008` | events | stopPropagation 阻止后续祖先节点但不阻止同节点后续监听器 | PASS | PASS | 是 |
| `ev-009` | events | stopImmediatePropagation 阻止同节点后续监听器与祖先传播 | PASS | PASS | 是 |
| `ev-010` | events | 捕获阶段祖先调用 stopPropagation 阻止到达 target | PASS | PASS | 是 |
| `ev-011` | events | preventDefault 令 defaultPrevented=true 且 dispatchEvent 返回 false | PASS | PASS | 是 |
| `ev-012` | events | cancelable:false 事件调用 preventDefault 无效，dispatchEvent 返回 true | PASS | PASS | 是 |
| `ev-013` | events | passive:true 监听器内 preventDefault 无效且 defaultPrevented 保持 false | PASS | PASS | 是 |
| `ev-014` | events | passive:true 与后续非 passive 监听器隔离：passive 后非 passive 可以成功 preventDefault | PASS | PASS | 是 |
| `ev-015` | events | passive 祖先捕获监听中 preventDefault 无效而目标非 passive 有效 | PASS | PASS | 是 |
| `ev-016` | events | removeEventListener 必须 capture 匹配：只传默认 false 不移除 capture=true 监听 | PASS | PASS | 是 |
| `ev-017` | events | removeEventListener 传 {capture:true} 对象只删捕获监听保留冒泡监听 | PASS | PASS | 是 |
| `ev-018` | events | removeEventListener 第三参布尔 true 等价于 {capture:true} | PASS | PASS | 是 |
| `ev-019` | events | 相同 (type, callback, capture) 重复 addEventListener 去重只触发一次 | PASS | PASS | 是 |
| `ev-020` | events | 重复注册只匹配 (type, handler, capture) 三元组：先注册非 once 后续 once:true 被忽略 | PASS | PASS | 是 |
| `ev-021` | events | 同一 handler 以 capture true/false 注册共存且 target 处各触发一次 | PASS | PASS | 是 |
| `ev-022` | events | 派发期间移除后续监听器：被移除的监听器本次不再触发 | PASS | PASS | 是 |
| `ev-023` | events | 同节点派发期间新 addEventListener 监听器本次派发不触发，下次才触发 | PASS | PASS | 是 |
| `ev-024` | events | 目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测） | MISMATCH | MISMATCH | 是 |
| `ev-025` | events | 祖先捕获阶段向目标添加 bubble 监听器：到达 target 时新监听器触发（Chrome 实测） | MISMATCH | MISMATCH | 是 |
| `ev-026` | events | setOnEventHandler onclick 属性处理器与 addEventListener 按设置先后排序且不重复 | PASS | PASS | 是 |
| `ev-027` | events | 先 addEventListener 后赋 onclick：on* 处理器排在 addEventListener 之后 | PASS | PASS | 是 |
| `ev-028` | events | onclick 重复赋值替换原处理器保持原位置且旧函数不再触发 | PASS | PASS | 是 |
| `ev-029` | events | onclick 赋 null 移除处理器且不影响其他监听器 | PASS | PASS | 是 |
| `ev-030` | events | 复用同一事件对象跨两次 dispatch 不残留 propagation/defaultPrevented 状态 | PASS | PASS | 是 |
| `ev-031` | events | 在 stopPropagation 的同节点后续监听器中读取 event.cancelBubble 为 true | PASS | PASS | 是 |
| `ev-032` | events | 非冒泡自定义事件在祖先 bubble 监听器不触发而 capture 触发 | PASS | PASS | 是 |
| `act-001` | activation | connected checkbox 执行 click() 翻转 checked 并派发 click->input->change 顺序 | PASS | PASS | 是 |
| `act-002` | activation | checkbox click 被 preventDefault：checked 回滚、无 input/change、dispatchEvent 返回 false | PASS | PASS | 是 |
| `act-003` | activation | checkbox 监听器 stopPropagation 不阻止默认翻转与自身 input/change | PASS | PASS | 是 |
| `act-004` | activation | checkbox passive:true 监听器 preventDefault 无效：checked 正常翻转 | PASS | PASS | 是 |
| `act-005` | activation | checkbox 通过 dispatchEvent(new Event("click")) 非鼠标事件不触发激活翻转 | PASS | PASS | 是 |
| `act-006` | activation | checkbox 通过 dispatchEvent(new MouseEvent("click")) 触发默认翻转与回滚 | PASS | PASS | 是 |
| `act-007` | activation | checkbox 初始 checked 为 true 时 click 翻转为 false | PASS | PASS | 是 |
| `act-008` | activation | disabled checkbox 执行 click() 不派发 click 也不翻转 checked | MISMATCH | PASS | 是 |
| `act-009` | activation | checkbox input 事件 bubbles=true cancelable=false、change 事件 bubbles=true cancelable=false | PASS | PASS | 是 |
| `act-010` | activation | 嵌套 label 内点击 span 文本触发 label 关联 checkbox 的完整事件链与翻转 | PASS | PASS | 是 |
| `act-011` | activation | label for="id" 关联外部 checkbox：点击 label 翻转目标 input 且两次点击翻转两次 | PASS | PASS | 是 |
| `act-012` | activation | label click 监听器 preventDefault 阻止激活内部 checkbox | PASS | PASS | 是 |
| `act-013` | activation | detached（未挂载）checkbox click() 翻转 checked 但不派发 input/change（Chrome 实测） | PASS | PASS | 是 |
| `act-014` | activation | button 元素 click() 触发捕获/冒泡与默认派发返回值，无 checkbox 副作用 | PASS | PASS | 是 |
| `act-015` | activation | input 先 setValue 修改 value 属性再 setChecked 不混淆 value 与 checked | PASS | PASS | 是 |
| `act-016` | activation | 非 label 普通 div 内的 checkbox 点击只触发自身 click 不二次激活 | PASS | PASS | 是 |
| `geo-001` | geometry | 受控 absolute + content-box 盒模型 getBoundingClientRect 数值精确 | PASS | PASS | 是 |
| `geo-002` | geometry | 受控 absolute + border-box 盒模型 width/height 含 padding 与 border | PASS | PASS | 是 |
| `geo-003` | geometry | relative 父容器 + absolute 子元素含 margin 的 rect 与 offsetLeft/offsetTop | PASS | PASS | 是 |
| `geo-004` | geometry | 修改内联 width/height 后同步 getBoundingClientRect 立即反映新几何 | PASS | PASS | 是 |
| `geo-005` | geometry | 祖先 display:none 时子元素 getBoundingClientRect 与 offsetWidth 全为 0 | PASS | PASS | 是 |
| `geo-006` | geometry | 受控 relative 流内块元素含 margin/left/top 偏移的几何数值 | PASS | PASS | 是 |
| `geo-007` | geometry | document.body margin=0 下 absolute left/top 相对视口原点数值稳定 | PASS | PASS | 是 |
| `geo-008` | geometry | 写入宽高相同的 setAttribute 后 rect 保持不变且偏移量稳定 | MISMATCH | MISMATCH | 是 |
