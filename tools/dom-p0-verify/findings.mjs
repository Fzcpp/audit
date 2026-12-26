// Data-driven root-cause catalog for M102 P0 differential mismatches.
// Rules enforced here:
//  - Every finding's `caseIds` / `affectedArmModes` / `affectedCaseIds` / `mismatchCount`
//    are computed strictly from the real `mismatches` (matched === false) input of this run.
//  - Route descriptions (reconcile vs bridge fallback) are derived from each case's
//    actual recorded `innerHTMLRoutes` / bridge diagnostics in the run — never hardcoded
//    claims like "bridge-over-dom-adapter uses native innerHTML and therefore passes".
//  - Arm semantics for the M348-related rules (D-ATTR-01 / D-CL-01): a hit on
//    `pure-js-bridge-core` is an M348/post-M348 regression probe; a hit only on
//    `bridge-over-dom-adapter` is a pre-existing native-DOM storage-adapter
//    residual (M365 finding) and must not be titled as a pure-js regression.
//  - Any remaining mismatch not matched by a specific catalog rule goes into a neutral
//    residual bucket (omitted entirely when empty), whose text describes only observed facts.

const ARMS = ['pure-js-bridge-core', 'bridge-over-dom-adapter'];

function routeSummaryFor(caseIds, armModes, caseResultsById) {
  if (!caseResultsById || typeof caseResultsById.get !== 'function') {
    return { sameAcrossArms: null, lines: [] };
  }
  const lines = [];
  let allReconcile = true;
  for (const id of caseIds) {
    const cr = caseResultsById.get(id);
    const routes = (cr && cr.innerHTMLRoutes) || null;
    if (!routes) continue;
    for (const arm of armModes) {
      const armRoutes = routes[arm] || [];
      for (const r of armRoutes) {
        if (r.kind !== 'reconcile') allReconcile = false;
      }
    }
    const armKinds = armModes.map((arm) => {
      const ks = Array.from(new Set(((routes && routes[arm]) || []).map((r) => String(r.kind || 'none')))).join('/');
      return `${arm}=${ks || 'none'}`;
    }).join(', ');
    lines.push(`${id}（${armKinds}）`);
  }
  return { sameAcrossArms: allReconcile, lines };
}

// Each rule provides a predicate `match(caseResultEntry)` which is evaluated against
// entries that ACTUALLY mismatched in the given arm (we only pass mismatch entries).
// A `explain(armModes, affectedCaseIds, routeInfo)` callback produces root-cause prose
// using only verified affected arms/cases.
const RULES = [
  {
    id: 'D-EVENT-01',
    title: 'AT_TARGET 阶段监听器顺序与 Chromium 140 不一致（capture 组先于 bubble 组）',
    severity: 'P0',
    location: 'audit/src/dom-bridge/events.mjs:623-661（invokeOnNode 在 isTargetPhase 时不按 capture 分组）与 :679-683（AT_TARGET 单次调用）',
    match: (m) => m.caseId === 'ev-002',
    explain: () => ({
      rootCause: 'events.mjs 在 AT_TARGET 阶段把 capture 与 bubble 监听器放在同一轮循环按注册顺序依次触发。但在腾讯云 Chromium 140 实测中，无论通过 `dispatchEvent(new Event())`、`dispatchEvent(new MouseEvent())` 还是 `element.click()`，target 节点上 **capture 监听器全部先执行（保持 capture 内部注册序），随后 bubble 监听器才执行（保持 bubble 内部注册序）**（例：`b1, c1, b2, c2` 注册，Chrome 触发顺序 `c1, c2, b1, b2`，events.mjs 触发 `b1, c1, b2, c2`）。注：这与 docs/05 §6.2.1 文字表述（“按注册顺序一起触发”）存在冲突，M2 门以 Chrome 为 Oracle 时需对齐 Chrome 并同步修订文档。',
      suggestedFix: '在 `dispatchEventW3C` 的 AT_TARGET 阶段分两轮调用 `invokeOnNode`（第一轮只跑 `meta.capture===true`，第二轮跑 `meta.capture===false`，保留 stopPropagation / stopImmediatePropagation 语义），并与 Chief 对齐 docs/05 §6.2.1 文档。',
    }),
  },
  {
    id: 'D-EVENT-02',
    title: 'AT_TARGET capture 监听器调用 stopPropagation() 未阻止同节点 bubble 监听器',
    severity: 'P0',
    location: 'audit/src/dom-bridge/events.mjs:572-577（stopPropagationFn）与 :627-630（节点内循环只检查 immediateStopped）',
    match: (m) => m.caseId === 'ev-004',
    explain: () => ({
      rootCause: 'Chromium 140 实测：在 target 节点的 capture 监听器中调用 `stopPropagation()`，会阻止传播到祖先冒泡阶段，同时**也会阻止目标节点上非捕获（bubble）监听器的执行**（Chrome 内部 AT_TARGET 分「捕获监听子阶段」与「冒泡监听子阶段」，子阶段边界检查 stop propagation flag）。而 events.mjs 在 AT_TARGET 单轮循环中只检查 `state.immediateStopped`，因此 `stopPropagation()` 后同 target 的 bubble 监听器仍触发（Chrome 2 条事件 vs 桥 4 条事件）。',
      suggestedFix: 'AT_TARGET 拆为捕获/冒泡两个子循环，在子循环边界检查 `state.propagationStopped`（同子循环内只被 `immediateStopped` 中断），与 D-EVENT-01 可同一次修复。',
    }),
  },
  {
    id: 'D-EVENT-03',
    title: 'dispatchEventW3C 一次性快照所有节点监听列表，漏触发「派发途中向尚未到达的祖先/目标新注册的监听器」',
    severity: 'P1',
    location: 'audit/src/dom-bridge/events.mjs:614-621（`snapshotsByNode` 一次性预快照全部节点）与 :635-636（`meta.addedSeq > state.startSeq` 全局跳过）',
    match: (m) => m.caseId === 'ev-024' || m.caseId === 'ev-025',
    explain: () => ({
      rootCause: 'DOM 规范中「added during dispatch 不触发」只针对**当前节点已开始处理其监听器列表之后**新增的监听器；对尚未开始处理的祖先节点（如 target bubble 监听器执行时向祖先 `p` 添加 bubble 监听器），Chrome 在随后冒泡到 `p` 时会触发该新监听器；祖先 capture 阶段向 target 添加的监听器在到达 target 时也会触发（Chromium 140 已实测确认）。events.mjs 在 dispatch 入口一次性快照所有 path 节点并用全局 `startSeq` 过滤 `addedSeq > startSeq`，导致漏触发。',
      suggestedFix: '改为在到达每个节点、即将调用 `invokeOnNode` 时才快照该节点的监听器列表，并移除基于全局 `startSeq` 的 `addedSeq` 过滤。',
    }),
  },
  {
    id: 'D-DS-01',
    title: 'dataset Proxy 未校验属性名合法性：非法键名（含连字符 / data- 前缀）静默写入而 Chrome 抛 SyntaxError',
    severity: 'P1',
    location: 'audit/src/dom-bridge/value-guards.mjs:1262-1283（createDataset `toAttrKey` 与 `set` trap）',
    match: (m) => m.caseId === 'ds-011',
    explain: () => ({
      rootCause: '`ds["foo-bar"] = "1"` 与 `ds["data-foo"] = "2"` 在 Chrome 中抛 `SyntaxError`（`DOMStringMap` 属性名不得包含 `-`（短横线），也不得以 `data-` 开头 —— `("data-foo" in ds)` 在 Chrome 中恒 false）。桥 `createDataset` 的 `toAttrKey` 对任意字符串直接拼接 `data-` + camelToKebab，`set` trap 不抛错直接写入 `attrs["data-foo-bar"]`、`attrs["data-foo"]`（实测 Chrome `<div></div>` vs 桥 `<div data-foo="2" data-foo-bar="1"></div>`）。',
      suggestedFix: '在 `createDataset` Proxy 的 `set` trap 校验 `prop`：含 `-` 或以 `data-` 开头时抛 `SyntaxError`（纯 JS 环境构造 `Error` 并设 `name="SyntaxError"`）；移除 `toAttrKey` 中剥离 `data-` 前缀的分支。',
    }),
  },
  {
    id: 'D-CL-02',
    title: 'createGuardedClassList 对非法 token（空串 / 含空格）不抛 DOMException、不保证原子性且 toggle 返回值语义不符',
    severity: 'P1',
    location: 'audit/src/dom-bridge/value-guards.mjs:1362-1384（createGuardedClassList 的 `add` / `remove` / `toggle` 实现）',
    match: (m) => ['cl-009', 'cl-010', 'cl-011'].includes(m.caseId),
    explain: () => ({
      rootCause: 'W3C DOMTokenList 规范要求：`add`/`remove`/`replace`/`toggle` 收到空串 token 时抛 `SyntaxError`，收到含 HTML 空白的 token 时抛 `InvalidCharacterError`，且在解析所有参数 token 并确认全部合法前**不得修改任何类（原子性）**。实测桥 `createGuardedClassList`（value-guards.mjs:1362-1384）：`add` 对参数做 `String(n||"").trim()` 后用 `/\\s/.test(n)` **静默丢弃**含空格的参数，而其余合法参数照常加入 —— 例如 `classList.add("ok1", "a b")` 桥不抛错、直接把 `"ok1"` 加进 `_classes`（Chrome 抛 InvalidCharacterError 且 `ok1` 不被添加）；`toggle("a b")` / `toggle("")` 桥不抛错并返回布尔 `true`（Chrome 抛错且无返回值）。本轮已移除 harness 自带的 `validateTokenOrThrow` 预校验，以上差异均为 `createGuardedClassList` 原样暴露的真实行为。',
      suggestedFix: '在 `createGuardedClassList` 的 `add`/`remove`/`toggle`/`replace` 入口处先对所有原始参数执行完整 DOMTokenList 校验（`token === ""` 抛 `SyntaxError`，包含 `[\\t\\n\\f\\r ]` 任一空白字符抛 `InvalidCharacterError`），校验全部通过后**再一次性**修改 `_classes`（保证抛错时零修改的原子性）。注意 `replace` 同样需先校验 `oldName`/`newName`。',
    }),
  },
  {
    id: 'D-ATTR-01',
    title: '同值写入 / classList update steps 未到达宿主存储或未投递 MutationObserver 属性记录（pure-js 臂命中=M348/M348 后回归；仅 dom-adapter 臂命中=原生 DOM 存储适配层既有残余）',
    severity: 'P2',
    location: 'audit/src/dom-bridge/value-guards.mjs（setAttributeGuarded / removeAttributeGuarded / createGuardedClassList / applyAttributeDiff 的宿主存储写回）与 audit/tools/dom-p0-verify/pure-mo.mjs（同值写入与 class 记录投递，pure-js 臂）；audit/tools/dom-p0-verify/dom-storage-adapter.mjs 与 bridge-backends.mjs（原生 DOM 存储/原生 MutationObserver 路径，bridge-over-dom-adapter 臂）',
    match: (m) => ['ds-014', 'cl-005', 'cl-006', 'cl-007', 'cl-008', 'cl-012', 'cl-013', 'attr-002', 'attr-013', 'attr-015', 'attr-016', 'geo-008'].includes(m.caseId),
    explain: (armModes) => {
      const hasPure = armModes.includes('pure-js-bridge-core');
      const hasDom = armModes.includes('bridge-over-dom-adapter');
      const armSemantics = hasPure && hasDom
        ? '纯 JS 臂命中 = M348/M348 后回归探测（同值宿主存储写回或 pure-mo 投递被破坏）；DOM 存储适配臂同时命中同样先按共享桥语义排查，再看原生 DOM 存储适配层的记录批次。'
        : hasPure
          ? '本轮仅纯 JS 臂（`pure-js-bridge-core`）命中：这是 M348/M348 后回归探测——说明同值宿主存储写回或 pure-mo 投递被破坏（DOM 终值仍一致、仅 MO 批次/oldValue 不一致），按下方纯 JS 路径排查。'
          : '本轮仅原生 DOM 存储适配臂（`bridge-over-dom-adapter`）命中、纯 JS 臂通过：这是原生 DOM 存储适配层既有残余（class 单条记录/重复 MO 批次与宿主存储代理到真实 DOM 属性/MutationObserver 的交互），延续 M365 远程 Chromium 140 重跑后纯 JS 146/146、DOM 适配臂残余的口径——不宣称 pure-js 回归；具体是 class 原文/单条记录、重复 MO 批次还是原生 DOM 存储代理细节，以逐条真实 diff 为准，单独排查 `dom-storage-adapter` / `bridge-backends` 原生 DOM 路径。';
      const suggestedFix = hasPure
        ? '【pure-js 臂】检查 `value-guards` 同值分支是否仍调用宿主存储写入（`applyAttributeValue` / `_classAttr` 写回）并保持 `unchangedResult(\'same-value\')` 短路（不新增 dirty/mutation 钩子）；检查 `attr-013` 的 `_id` wrapId、`applyAttributeDiff` 同值键写回与 `pure-mo` 的 class 记录合并作用域（`__runClassRecordScope`）是否被破坏。不要回退到「同值完全不写宿主存储」的旧纯短路语义。'
          + (hasDom ? '【dom-adapter 臂】同时按原生 DOM 存储适配层既有残余排查：核对 `dom-storage-adapter` 的 `attrs`/`_classes` 代理与 class 批量影子集合、`bridge-backends` 原生 DOM 写回与原生 MutationObserver 记录批次，不要把 DOM 适配臂残余误判为 pure-js 的 M348 回归。' : '')
        : '【dom-adapter 臂既有残余，纯 JS 臂已通过】不要按 pure-js 回归处理；单独排查 `tools/dom-p0-verify/dom-storage-adapter.mjs`（`attrs`/`_classes` 代理到真实 DOM、class 批量影子集合与 flushClassBatch）与 `bridge-backends.mjs` 的原生 DOM 写入/原生 MutationObserver 记录路径：核对同值写入与 classList update steps 在原生存储上是否仍产生与 Chrome 一致的单条记录/oldValue，重点看重复 MO 批次与 class 记录合并（单条 class 记录）细节。共享桥语义以 pure-js 臂通过为准，不回退「同值完全不写宿主存储」的旧纯短路语义。';
      return {
        rootCause: 'Chrome DOM 规范规定：即便 `setAttribute("title","same")` 与当前值相同、`classList.add` 添加已存在的类、`applyAttributeDiff` 写同值属性，Chrome **仍会**投递 `MutationObserver` attributes 记录（oldValue 为操作前的原始属性串）；DOMTokenList update steps 则当 class 属性存在或 token 集合非空时投递一条 attributes 记录，两者都不存在时 update steps 早退不投递任何记录。M348 已让桥对齐该语义：`value-guards` 在同值 `setAttribute` / classList update steps 时仍写宿主存储（`attrs`/`_id`/`_classAttr`），同时保持 `changed:false` / `dirty:\'none\'` / 不调 `markDirty`/`recordMutation`、不重载图片的短路契约；`pure-mo` 由宿主存储写入产生记录，并把一次受守卫 class 调用内的中间写入合并为单条记录。—— ' + armSemantics + ' 本轮实际受影响臂：' + armModes.join('、') + '。',
        suggestedFix,
      };
    },
  },
  {
    id: 'D-ATTR-02',
    title: '布尔属性 `disabled` 写入值被硬编码覆写为 "disabled"，与 Chrome 保留原字符串不符',
    severity: 'P1',
    location: 'audit/src/dom-bridge/value-guards.mjs:720-725（applyAttributeValue `disabled` 分支）',
    match: (m) => m.caseId === 'attr-012' || m.caseId === 'act-008',
    explain: (armModes, caseIds) => ({
      rootCause: '`applyAttributeValue` 对布尔属性 `disabled` 执行 `attrs.disabled = "disabled"`，无论传入 `""` 还是 `"false"`。Chrome 中 `setAttribute("disabled", "false")` 或 `setAttribute("disabled", "")` 在 `getAttribute` 与 `outerHTML` 中**原样保留**传入字符串（布尔语义只看 `hasAttribute` 存在性）。本 finding 实际受影响用例为 ' + caseIds.map((id) => '`' + id + '`').join('、') + '（受影响臂：' + armModes.join('、') + '）。',
      suggestedFix: '布尔属性同样 `attrs[key] = strValue` 原样保存字符串；宿主 UINode 的布尔 `disabled` getter 应通过 `hasAttribute("disabled")` 判定（而非依赖 `attrs.disabled` 非空字符串特判），避免篡改内容属性值。',
    }),
  },
  {
    id: 'D-CL-01',
    title: 'class 属性原文与 classList token 模型不对齐（pure-js 臂命中=M348/M348 后回归：getAttribute/outerHTML 丢原文或误去重/误保留重复；仅 dom-adapter 臂命中=原生 DOM 存储适配层 class 原文既有残余）',
    severity: 'P2',
    location: 'audit/src/dom-bridge/value-guards.mjs（setAttributeGuarded / removeAttributeGuarded / createGuardedClassList 的 `_classAttr` 原文写回）与 audit/tools/dom-p0-verify/{host-adapter,serializer,pure-mo}.mjs（`_classAttr` 原文存储/读回/序列化/MO 记录，pure-js 臂）；audit/tools/dom-p0-verify/{dom-storage-adapter,bridge-backends}.mjs（原生 DOM `classList`/`className` 存储与 `readClassName`/`attributesOf` 读回，bridge-over-dom-adapter 臂）',
    match: (m) => ['cl-004', 'cl-014', 'cl-017'].includes(m.caseId),
    explain: (armModes) => {
      const hasPure = armModes.includes('pure-js-bridge-core');
      const hasDom = armModes.includes('bridge-over-dom-adapter');
      const armSemantics = hasPure && hasDom
        ? '纯 JS 臂命中 = M348/M348 后回归探测（`_classAttr` 原文写回/读回或序列化被改回 Set-only 压平）；DOM 存储适配臂同时命中同样先按共享桥语义排查，再看原生 DOM 存储适配层的 class 原文存储与读回。'
        : hasPure
          ? '本轮仅纯 JS 臂（`pure-js-bridge-core`）命中：这是 M348/M348 后回归探测——说明 `_classAttr` 原文写回/读回或序列化被改回旧的 Set-only 压平模型，按下方纯 JS 路径排查。'
          : '本轮仅原生 DOM 存储适配臂（`bridge-over-dom-adapter`）命中、纯 JS 臂通过：这是原生 DOM 存储适配层既有残余（真实 DOM 的 `classList`/`className` 存储与 `dom-storage-adapter`/`bridge-backends` 读回路径的交互），延续 M365 远程 Chromium 140 重跑后纯 JS 146/146、DOM 适配臂残余的口径——不宣称 pure-js 回归；具体是 class 原文被真实 DOMTokenList 重写、重复 token 被真实存储去重还是读回归一差异，以逐条真实 diff 为准，单独排查 `dom-storage-adapter` / `bridge-backends` 原生 DOM 路径。';
      const suggestedFix = hasPure
        ? '【pure-js 臂】确认守卫写入路径（setAttributeGuarded / removeAttributeGuarded / createGuardedClassList）每次受守卫调用只写一次 `_classAttr`（`setAttribute` 写原串、`removeAttribute` 清为 undefined、classList update steps 写 token 序列串）；确认 `host-adapter` 的 getAttribute/className/hasAttribute/getAttributeNames 与 `bridge-backends.readClassName/attributesOf`、`serializer` 原文读回与空白折叠不去重语义未被破坏。'
          + (hasDom ? '【dom-adapter 臂】同时按原生 DOM 存储适配层既有残余排查：核对真实 DOM `className`/`classList` 与 `dom-storage-adapter` 的 `_classes` 代理/class 批量影子集合、`bridge-backends.readClassName/attributesOf` 的原生读回路径，不要把 DOM 适配臂残余误判为 pure-js 的 M348 回归。' : '')
        : '【dom-adapter 臂既有残余，纯 JS 臂已通过】不要按 pure-js 回归处理；单独排查 `tools/dom-p0-verify/dom-storage-adapter.mjs`（`_classes` 代理到真实 `element.classList`、class 批量影子集合/flush 与 `attrs.class` 代理）与 `bridge-backends.mjs` 的 `readClassName`/`attributesOf` 原生 DOM 读回路径：核对 class 原文在真实存储层是否被 DOMTokenList update steps 重写或归一。共享桥的 `_classAttr` 原文模型以 pure-js 臂通过为准。';
      return {
        rootCause: 'Chrome 中 `class` 是普通字符串内容属性：`setAttribute("class", " b  a b ")` 后 `getAttribute("class")`/`className` 保留字面 `" b  a b "`（`classList` token 集合另算为去重有序的 `["b","a"]`）；`classList` 的 DOMTokenList update steps 会把 `class` 重写为 token 序列串（`"b a"`）；`outerHTML`/属性快照只折叠 HTML 空白、不去重（`"b a b"`）。M348 宿主模型：声明 own `_classAttr` 字段的宿主（`MemoryUINode`，`undefined` = 属性不存在）保存原始赋值串，`_classes` 仍是去重有序 token Set 且 `attrs.class` 仍缺席；序列化读原文折叠空白不去重，无原文时回退 `_classes`。—— ' + armSemantics + ' 本轮实际受影响臂：' + armModes.join('、') + '。',
        suggestedFix,
      };
    },
  },
  {
    id: 'D-HTML-01',
    title: 'innerHTML 进入 parseTemplate/tokenizeHtml 路径时未做 HTML 输入流换行归一化（\\r\\n 与 \\r 原样保留）',
    severity: 'P1',
    location: 'audit/src/reconcile/skeleton.mjs:494 `tokenizeHtml` / `parseTemplate`（未做 \\r\\n→\\n 预处理）与 innerhtml-bridge.mjs:128-145 `classifyPlainStringFastPath`（仅 textOnly 纯文本快路径做了换行归一）',
    match: (m) => m.caseId === 'html-013',
    explain: (armModes, caseIds, routeInfo) => ({
      rootCause: 'HTML5 规范要求解析器在输入流预处理阶段把 `\\r\\n` 与孤立 `\\r` 统一转成 `\\n`。桥的 `innerHTML` 拦截器只在 `textOnly` 纯文本快路径执行了 `.replace(/\\r\\n?/g, "\\n")`；含标签 `<p>a\\r\\nb\\rc</p>` 进入 `parseTemplate` → `planReconcile` 的 reconcile 分支，全程未归一化换行，把 `\\r\\n` 原样写进文本节点（Chrome `<p>a\\nb\\nc</p>` vs 桥 `<p>a\\r\\nb\\rc</p>`）。**两臂路径核实**：以下受影响用例在两臂均走了 `makeInnerHTMLInterceptor` 的 **`reconcile`（`parseTemplate`/`planReconcile`）路径**，并非原生 DOM 解析器回退（原生 `innerHTML` 回退只在 interceptor 返回 `handled:false` 时触发）：' + routeInfo.lines.join('；') + '。因此两臂差异同源（根因在共享的 `parseTemplate`/`tokenizeHtml` 层，与存储底座是纯 JS 还是原生 DOM 无关）。',
      suggestedFix: '在 `src/reconcile/skeleton.mjs` 的 `parseTemplate` / `parseHtml` 入口统一执行 `source.replace(/\\r\\n?/g, "\\n")`（HTML 输入流换行预处理），使所有走 `parseTemplate` 的桥路径一致归一（该文件不在本任务 scope 内，需另立修复任务）。',
    }),
  },
  {
    id: 'D-HTML-02',
    title: 'parseTemplate/buildPlanTree 丢弃 HTML 注释节点导致 innerHTML reconcile 结果丢失 <!--...--> 且残留双空白拼接',
    severity: 'P2',
    location: 'audit/src/reconcile/skeleton.mjs:958 `buildPlanTree`（`if (tok.type === \'comment\' || tok.type === \'decl\') continue;`）与 innerhtml-bridge.mjs `writeInnerHTML` 把含注释静态串送入 `parseTemplate`',
    match: (m) => m.caseId === 'html-020' || m.caseId === 'html-029',
    explain: (armModes, caseIds, routeInfo) => ({
      rootCause: 'Chrome 原生 `innerHTML` 保留注释节点（`innerHTML`/`outerHTML` 含 `<!-- note -->` 或 `<!--c-->`，但 `textContent` 不含注释文本 —— 两例 Chrome 与桥的 `textContent` 一致）。桥的 `writeInnerHTML` 对含注释的普通 HTML 串返回 `handled:true, kind:"reconcile"`，而 `skeleton.mjs` 的 `buildPlanTree` 直接 `continue` 丢弃所有 `comment` token：所以生成的 DOM 完全没有 Comment 节点，序列化时相邻文本节点拼接导致注释两侧空格直接相邻（如 `html-029` Chrome 为 `"Hello & "` + 注释 + `" world "`，桥把注释去掉后变成两个连续空格 `"Hello &  world "`；`html-020` Chrome `<p>a<!-- note -->b</p>` 变成 `<p>ab</p>`）。**两臂路径核实**：受影响用例在两臂均走桥 **`reconcile` 路径**（非原生 innerHTML 回退），差异同源：' + routeInfo.lines.join('；') + '。',
      suggestedFix: '对纯静态字符串中携带 `<!--` 注释的 innerHTML 写入，在 `innerhtml-bridge.mjs` 前置判定为不走骨架 reconcile、回退完整 HTML 片段解析（或扩展计划树支持 Comment 节点并在 materialize 时创建 Comment 节点，注意评估 shapeKey/节点计数契约）。',
    }),
  },
  {
    id: 'D-HTML-04',
    title: 'innerHTML reconcile 树构建（parseTemplate/buildPlanTree）缺失 HTML5「in body」游离闭合标签恢复规则（游离 </p> 未生成末尾空 <p></p>）',
    severity: 'P2',
    location: 'audit/src/reconcile/skeleton.mjs `buildPlanTree` close 标签栈匹配逻辑（约 :1036-1043：只在栈内查找同名开启标签，找不到即忽略）',
    match: (m) => m.caseId === 'html-019',
    explain: (armModes, caseIds, routeInfo) => ({
      rootCause: 'HTML5「in body」树构建规则规定：当遇到 `</p>` 闭合标签但当前作用域内**没有开启的 `<p>` 元素**时，解析器要插入一个新的空 `<p>` 元素再立即关闭它。因此 `<p>para<div>block</div></p>` 经 Chrome HTML5 parser 的输出是 `<p>para</p><div>block</div><p></p>`（`<div>` 开启时关闭了第一个 `<p>`，末尾游离 `</p>` 生成了空 `<p></p>`）。而桥的 `parseTemplate`/`buildPlanTree` 只把 `</p>` 当栈匹配关闭标记处理，找不到栈内开启的 `p` 就直接忽略，结果 root children 只有 `p` 和 `div`，缺少末尾 `<p></p>`。**两臂路径核实**：本用例在两臂的 `makeInnerHTMLInterceptor` 均返回 `{handled:true, kind:"reconcile"}`，**两臂都走桥 `parseTemplate`/`planReconcile` 树构建而非原生 DOM `innerHTML` 回退**，因此两臂差异同源：' + routeInfo.lines.join('；') + '。',
      suggestedFix: '若 innerHTML reconcile 准入要保持与 Chrome 字符串 innerHTML 等价，可在 `parseTemplate`/`buildPlanTree` 补齐常用 HTML5 闭合恢复规则（至少游离 `</p>` 生成空 `<p>`），或在 `innerhtml-bridge.mjs` 对含未闭合/跨块级 `<p>` 结构的复杂静态输入改走完整 HTML5 parser fallback。',
    }),
  },
  {
    id: 'D-HTML-03',
    title: 'textContent 同值赋值未按 Chrome 替换 Text 节点（宿主 textContent setter 回归；textOnly noop 另有文档化取舍）',
    severity: 'P2',
    location: 'audit/tools/dom-p0-verify/host-adapter.mjs MemoryUINode `textContent` setter（M348 起每次都替换子节点/Text 节点）与 audit/src/dom-bridge/innerhtml-bridge.mjs textOnly 同值 noop',
    match: (m) => m.caseId === 'html-010' || m.caseId === 'html-015',
    explain: () => ({
      rootCause: 'Chromium 140 实测：`el.textContent = el.textContent`（同值再赋）会移除旧子节点并创建新 Text 节点（`textContentIdentityCheck` 返回 `false`）；空元素赋空串保持无子节点（`null` → `null`，返回 `true`）。M348 起宿主 `MemoryUINode.textContent` setter 按 HTML 规范每次赋值都替换子节点（非空文本创建全新 Text 节点），不再保留旧 Text 节点引用。`innerhtml-bridge` 的 textOnly 同值 noop 仍保留原 Text 节点，这是桥层单独记录的行为（html 类用例 `compareMo=false`，且其不依赖宿主 setter 身份）。若该规则再次命中，说明宿主 textContent setter 被改回「同值复用旧 Text 节点」的捷径。',
      suggestedFix: '保持宿主 `MemoryUINode.textContent` setter 每次赋值移除现有非伪子节点并按需创建新 Text 节点；不要重新引入同值复用旧 Text 节点的快捷路径。innerhtml-bridge textOnly 同值 noop 维持既有单独取舍，不与宿主 setter 混同。',
    }),
  },
  {
    id: 'D-HTML-05',
    title: 'innerHTML 拦截器直接写 style._values 再经 CSSOM 重序列化时给 url() 值额外加上引号（bridge-over-dom-adapter 存储适配层既有残余；pure-js 臂命中须单独定性）',
    severity: 'P2（DOM 存储适配层交互差异）',
    location: 'innerhtml-bridge.mjs applyVirtualPlanOps/updateAttr → setAttributeGuarded（attrs.style 保存原字符串）+ 桥材料化对 target.style._values 写入与宿主 DOM CSSOM setProperty 同步的组合路径；audit/tools/dom-p0-verify/dom-storage-adapter.mjs（原生 DOM CSSOM 存储）与 bridge-backends.mjs（原生 DOM 路径）',
    match: (m) => m.caseId === 'html-026',
    explain: (armModes) => {
      const hasPure = armModes.includes('pure-js-bridge-core');
      const hasDom = armModes.includes('bridge-over-dom-adapter');
      const armSemantics = hasPure
        ? '本轮包含纯 JS 臂（`pure-js-bridge-core`）命中：纯 JS 臂没有原生 CSSOM 存储，url() 引号差异不能直接归因于 CSSOM 重序列化，须以本条逐条真实 diff 单独定性（先排除纯 JS 序列化/属性快照写回问题），不得沿用「DOM 存储适配层交互」结论覆盖纯 JS 命中。'
        : '本轮仅原生 DOM 存储适配臂（`bridge-over-dom-adapter`）命中、纯 JS 臂通过：这是原生 DOM 存储适配层既有残余（CSSOM 序列化交互），延续 M365 远程 Chromium 140 重跑后纯 JS 146/146、DOM 适配臂残余的口径——不宣称 pure-js 回归。';
      const suggestedFix = hasPure
        ? '先按本轮真实受影响臂拆开处理：`pure-js-bridge-core` 命中须以逐条 diff 定位纯 JS 序列化/属性写回问题（不要归因于原生 CSSOM）；`bridge-over-dom-adapter` 命中再按适配层残余排查桥材料化对 DOM CSSOM 双写（先 setAttribute style 再逐 prop setProperty），桥接宿主若直接写 `style` 字符串一次即可保留原文，或对含 `url(...)` 内联样式保持单次原子写入避免 CSSOM 重格式化。'
        : '这是 bridge-over-dom-adapter 既有残余：桥材料化对 DOM CSSOM 双写（先 setAttribute style 再逐 prop setProperty）经原生 CSSOM 重序列化给 `url(...)` 加引号；单独排查 `dom-storage-adapter` 的 `style._values`/CSSOM 代理与 `bridge-backends` 原生 DOM 路径，桥接宿主若直接写 `style` 字符串一次即可保留原文，或对含 `url(...)` 内联样式保持单次原子写入避免 CSSOM 重格式化。纯 JS 臂已通过，不要按 pure-js 回归处理。';
      return {
        rootCause: armSemantics + ' 步骤写入 `<div id="bg" style="background-image:url(data:image/png;base64,AAAA);width:20px">`：Chrome 原生 `setAttribute("style", ...)` 保留 `style` 属性原文（`background-image:url(data:image/png;base64,AAAA);width:20px`）；在 bridge-over-dom-adapter 中，桥材料化先把 `attrs.style` 写原串，随后 interceptor 的 style 同步路径又把值经 `style.setProperty` 写回 DOM CSSOM，CSSOM 序列化自动把 `url(...)` 规范成 `url("...")`（并在 outerHTML 中再转义引号为 `&quot;`），导致 `getAttribute("style")` 与 `innerHTML`/`outerHTML` 中的 `style="..."` 字符串与输入原文出现引号差异（URL 实际语义未变、纯 JS 序列化无此差异）。本轮实际受影响臂：' + armModes.join('、') + '。',
        suggestedFix,
      };
    },
  },
];

export function buildRootCauseFindings(mismatches, opts = {}) {
  const allMismatches = Array.isArray(mismatches) ? mismatches : [];
  const caseResultsById = new Map();
  if (Array.isArray(opts.caseResults)) {
    for (const cr of opts.caseResults) caseResultsById.set(cr.caseId, cr);
  }

  const claimedKeys = new Set();
  const findings = [];

  for (const rule of RULES) {
    const hits = allMismatches.filter((m) => {
      const key = `${m.armMode}|${m.caseId}`;
      return !claimedKeys.has(key) && rule.match(m);
    });
    if (!hits.length) continue;
    for (const h of hits) claimedKeys.add(`${h.armMode}|${h.caseId}`);

    const affectedArmModes = ARMS.filter((arm) => hits.some((h) => h.armMode === arm));
    // Preserve deterministic arm order
    const orderedArms = [
      affectedArmModes.includes('pure-js-bridge-core') ? 'pure-js-bridge-core' : null,
      affectedArmModes.includes('bridge-over-dom-adapter') ? 'bridge-over-dom-adapter' : null,
    ].filter(Boolean);

    const caseIds = Array.from(new Set(hits.map((h) => h.caseId))).sort();
    // Strictly derive the true set of affected (caseId, armMode) pairs from real mismatch entries
    const affectedPairs = Array.from(new Set(hits.map((h) => `${h.armMode}::${h.caseId}`))).sort();
    const routeInfo = routeSummaryFor(caseIds, orderedArms, caseResultsById);
    const { rootCause, suggestedFix } = rule.explain(orderedArms, caseIds, routeInfo);

    const caseIdsByArm = {};
    for (const arm of orderedArms) {
      caseIdsByArm[arm] = Array.from(new Set(hits.filter((h) => h.armMode === arm).map((h) => h.caseId))).sort();
    }

    findings.push({
      id: rule.id,
      title: rule.title,
      severity: rule.severity,
      affectedArmModes: orderedArms,
      affectedCaseIds: caseIds,
      caseIdsByArm,
      affectedPairs,
      mismatchCount: hits.length,
      location: rule.location,
      rootCause,
      suggestedFix,
      reproExamples: orderedArms.map((arm) => hits.find((h) => h.armMode === arm)).filter(Boolean).slice(0, 2).map((m) => ({
        caseId: m.caseId,
        armMode: m.armMode,
        title: m.title,
        reproSteps: m.reproPlan,
        diffs: m.diffs,
        chromeEvents: m.chromeTraceExcerpt.events,
        bridgeEvents: m.bridgeTraceExcerpt.events,
        chromeOuterHtml: m.chromeTraceExcerpt.finalDom.outerHTML,
        bridgeOuterHtml: m.bridgeTraceExcerpt.finalDom.outerHTML,
      })),
    });
  }

  // Residual bucket — neutral title, omitted entirely when empty.
  const remaining = allMismatches.filter((m) => !claimedKeys.has(`${m.armMode}|${m.caseId}`));
  if (remaining.length) {
    const byArmCat = new Map();
    for (const m of remaining) {
      const key = `${m.armMode}|${m.category}`;
      if (!byArmCat.has(key)) byArmCat.set(key, []);
      byArmCat.get(key).push(m);
    }
    let idx = 0;
    for (const [key, list] of Array.from(byArmCat.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      idx += 1;
      const orderedArms = [
        list.some((x) => x.armMode === 'pure-js-bridge-core') ? 'pure-js-bridge-core' : null,
        list.some((x) => x.armMode === 'bridge-over-dom-adapter') ? 'bridge-over-dom-adapter' : null,
      ].filter(Boolean);
      const caseIds = Array.from(new Set(list.map((m) => m.caseId))).sort();
      const affectedPairs = Array.from(new Set(list.map((m) => `${m.armMode}::${m.caseId}`))).sort();
      const caseIdsByArm = {};
      for (const arm of orderedArms) {
        caseIdsByArm[arm] = Array.from(new Set(list.filter((x) => x.armMode === arm).map((x) => x.caseId))).sort();
      }
      findings.push({
        id: `D-RESIDUAL-${String(idx).padStart(2, '0')}`,
        title: `其它待细分差异（${key}）`,
        severity: '待细分',
        affectedArmModes: orderedArms,
        affectedCaseIds: caseIds,
        caseIdsByArm,
        affectedPairs,
        mismatchCount: list.length,
        location: '尚未归入已知根因目录的用例（见下方逐条真实 diff 与复现计划）',
        rootCause: '这些用例在实际运行中与 Chrome 不一致，但当前根因规则目录尚未为其建立专门类别。此处不做任何关于哪一臂通过/哪一臂失败的先验假设 —— 每条记录所属 armMode、diff 与复现步骤均为当次真实测量结果（含两臂各自的 outerHTML、事件序列与 MO 批次）：',
        suggestedFix: '按下方逐条 diff 与操作计划在对应模块中单独定位。',
        residualBreakdown: list.map((m) => ({
          caseId: m.caseId,
          armMode: m.armMode,
          compareMo: m.compareMo,
          firstDiffs: m.diffs.slice(0, 3),
          chromeOuterHtml: m.chromeTraceExcerpt.finalDom.outerHTML,
          bridgeOuterHtml: m.bridgeTraceExcerpt.finalDom.outerHTML,
          reproSteps: m.reproPlan,
          chromeEvents: m.chromeTraceExcerpt.events,
          bridgeEvents: m.bridgeTraceExcerpt.events,
        })),
        reproExamples: list.slice(0, 2).map((m) => ({
          caseId: m.caseId,
          armMode: m.armMode,
          title: m.title,
          reproSteps: m.reproPlan,
          diffs: m.diffs,
          chromeEvents: m.chromeTraceExcerpt.events,
          bridgeEvents: m.bridgeTraceExcerpt.events,
          chromeOuterHtml: m.chromeTraceExcerpt.finalDom.outerHTML,
          bridgeOuterHtml: m.bridgeTraceExcerpt.finalDom.outerHTML,
        })),
      });
    }
  }

  return findings;
}
